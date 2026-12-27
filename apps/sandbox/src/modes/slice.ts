import {
  GAME_UI_SLOTS,
  GERRY_ABI_VERSION,
  GameEventKind,
  GameWorldMode,
  INPUT_FRAME_STATE_BYTES,
  InputAction,
  RENDER_FRAME_HEADER_BYTES,
  SLICE_STATE_HEADER_BYTES,
  SlicePhase,
  WORLD_CONFIG_BYTE_OFFSETS,
  WORLD_CONFIG_BYTES,
  WORLD_FLAG_BUILTIN_PLAYER,
} from '@gerry-engine/abi';
import { resolveManifestTables } from '@gerry-engine/gameplay/unstable';
import { TouchInputController } from '@gerry-engine/platform-input';
import {
  type EngineBootstrapHandle,
  type SimWasmExports,
  bootstrapEngine,
} from '@gerry-engine/runtime';
import {
  type CaptionScale,
  CaptionBox,
  EndCard,
  GameHud,
  SLICE_STRINGS,
  type SliceDifficulty,
  SoundRadar,
  TitleCard,
  TouchControls,
} from '@gerry-engine/ui-layer';
import type { StartModeOptions } from './quickstart';
import { SANDBOX_TAP_SLOTS } from './sandbox-tap';
import {
  SLICE_CTL_CHANNEL,
  SLICE_UI_SLOTS,
  createSliceGameDefinition,
  createSliceGameHost,
  difficultyPresetToSliceValues,
} from './slice-host';

const SLICE_BEST_SCORE_KEY = 'gerry-engine:slice:best-score';

export interface SliceRuntimeState {
  readonly magic: number;
  readonly tick: number;
  readonly phase: number;
  readonly hp: number;
  readonly hpMax: number;
  readonly score: number;
  readonly kills: number;
  readonly bulletsAlive: number;
  readonly wave: number;
  readonly bossHp: number;
  readonly bossHpMax: number;
  readonly pulseCdS: number;
  readonly dashCdS: number;
  readonly doorProgress: number;
  readonly flags: number;
  readonly enemiesAlive: number;
  readonly wasmSliceSupported: boolean;
}

export interface SliceReplayResult {
  readonly ticks: number;
  readonly seed: number;
  readonly hashRunA: number;
  readonly hashRunB: number;
  readonly deterministicMatch: boolean;
  readonly p50SimStepMs: number;
  readonly p95SimStepMs: number;
}

export interface SliceTestApi {
  getState(): Promise<{
    readonly hostMode: string;
    readonly backend: string;
    readonly crossOriginIsolated: boolean;
    readonly slice: SliceRuntimeState;
    readonly titleOpen: boolean;
    readonly endOpen: boolean;
    readonly touchVisible: boolean;
    readonly bestScore: number;
  }>;
  getAudioTap(): Promise<{
    readonly latestOcclusion: number;
    readonly maxOcclusion: number;
    readonly minOcclusion: number;
    readonly totalVoicePackets: number;
  }>;
  play(): void;
  openDoor(): void;
  setTouchVisible(visible: boolean): void;
  runDeterministicReplay(ticks?: number, seed?: number): Promise<SliceReplayResult>;
}

declare global {
  interface Window {
    __SLICE_TEST__?: SliceTestApi;
  }
}

function hashWasmSimState(sim: SimWasmExports): number {
  let h = 2166136261 >>> 0;
  const mix = (v: number): void => {
    h ^= v >>> 0;
    h = Math.imul(h, 16777619) >>> 0;
  };
  mix(sim.sim_tick_count());
  mix(sim.sim_total_entity_count());
  mix(sim.sim_awake_body_count());
  mix(sim.sim_visible_instance_count());
  mix(sim.sim_audio_outbox_len());

  const hdrPtr = sim.sim_render_header_ptr() >>> 0;
  if (hdrPtr > 0 && hdrPtr + RENDER_FRAME_HEADER_BYTES <= sim.memory.buffer.byteLength) {
    const u32 = new Uint32Array(sim.memory.buffer, hdrPtr, RENDER_FRAME_HEADER_BYTES >>> 2);
    for (let i = 0; i < u32.length; i++) {
      mix(u32[i] ?? 0);
    }
  }
  if (typeof sim.sim_slice_state_ptr === 'function') {
    const sPtr = sim.sim_slice_state_ptr() >>> 0;
    if (sPtr > 0 && sPtr + SLICE_STATE_HEADER_BYTES <= sim.memory.buffer.byteLength) {
      const u32 = new Uint32Array(sim.memory.buffer, sPtr, SLICE_STATE_HEADER_BYTES >>> 2);
      for (let i = 0; i < u32.length; i++) {
        mix(u32[i] ?? 0);
      }
    }
  }
  return h >>> 0;
}

function percentile(sorted: Float64Array, p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx] ?? 0;
}

async function executeIsolatedReplay(
  wasmBaseUrl: string,
  ticks: number,
  seed: number,
): Promise<SliceReplayResult> {
  const cleanBase = wasmBaseUrl.replace(/\/+$/, '');
  const resp = await fetch(`${cleanBase}/gerry_sim_simd128.wasm`);
  if (!resp.ok) {
    throw new Error(`Replay probe failed fetching Wasm: HTTP ${resp.status}`);
  }
  const wasmBytes = await resp.arrayBuffer();
  const compiled = await WebAssembly.compile(wasmBytes);

  const stepLatencies = new Float64Array(ticks);

  const runOnce = async (recordTiming: boolean): Promise<number> => {
    const instance = await WebAssembly.instantiate(compiled, {});
    const sim = instance.exports as unknown as SimWasmExports;
    if (typeof sim.sim_config_ptr === 'function' && typeof sim.sim_init_configured === 'function') {
      const cfgPtr = sim.sim_config_ptr() >>> 0;
      if (cfgPtr > 0 && cfgPtr + WORLD_CONFIG_BYTES <= sim.memory.buffer.byteLength) {
        new Uint8Array(sim.memory.buffer, cfgPtr, WORLD_CONFIG_BYTES).fill(0);
        const dv = new DataView(sim.memory.buffer, cfgPtr, WORLD_CONFIG_BYTES);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.mode, GameWorldMode.Slice, true);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.flags, WORLD_FLAG_BUILTIN_PLAYER, true);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.bodyCapacity, 12_000, true);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.seed, seed >>> 0, true);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.difficulty, 1, true);
        dv.setFloat32(WORLD_CONFIG_BYTE_OFFSETS.cameraQuat + 12, 1.0, true);
      }
      sim.sim_init_configured();
    } else {
      sim.sim_init();
    }
    sim.sim_set_camera_projection(Math.PI / 3, 16 / 9, 0.1, 450);

    const inputPtr = sim.sim_input_ptr() >>> 0;
    const inputWords = new Uint32Array(
      sim.memory.buffer,
      inputPtr,
      INPUT_FRAME_STATE_BYTES >>> 2,
    );
    const dt = 1 / 60;
    for (let t = 0; t < ticks; t++) {
      // Deterministic scripted input schedule (move forward, toggle fire/pulse)
      let maskLo = 1 << InputAction.MoveForward;
      if ((t & 31) < 8) maskLo |= 1 << InputAction.PrimaryFire;
      inputWords[0] = maskLo;
      inputWords[2] = t % 240 === 120 ? 1 << InputAction.Ability1 : 0;
      inputWords[15] = t;

      const t0 = performance.now();
      sim.sim_step(dt);
      if (recordTiming) {
        stepLatencies[t] = performance.now() - t0;
      }

      if ((t & 2047) === 2047) {
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    return hashWasmSimState(sim);
  };

  const hashRunA = await runOnce(true);
  const hashRunB = await runOnce(false);
  stepLatencies.sort();

  return {
    ticks,
    seed,
    hashRunA,
    hashRunB,
    deterministicMatch: hashRunA === hashRunB,
    p50SimStepMs: percentile(stepLatencies, 0.5),
    p95SimStepMs: percentile(stepLatencies, 0.95),
  };
}

export async function startSliceMode(
  opts: StartModeOptions,
): Promise<EngineBootstrapHandle> {
  const latestSlots = new Float32Array(GAME_UI_SLOTS);
  let activeDifficulty: SliceDifficulty = opts.flags.difficulty;
  const diffValues = difficultyPresetToSliceValues(activeDifficulty);
  const seed = opts.flags.seed ?? 1337;
  const navDebugEnabled = opts.flags.navdebug || opts.flags.nav;
  const collisionDebugEnabled = opts.flags.debug === 'collision';

  const manifestDef = createSliceGameDefinition({
    seed,
    difficultyCode: diffValues.difficultyCode,
  });

  const ctlChannel =
    typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(SLICE_CTL_CHANNEL) : null;

  let hud: GameHud | null = null;
  let captionBox: CaptionBox | null = null;
  let soundRadar: SoundRadar | null = null;
  let titleCard: TitleCard | null = null;
  let endCard: EndCard | null = null;
  let touchCtrl: TouchInputController | null = null;
  let touchControls: TouchControls | null = null;

  let runStartTimeMs = performance.now();
  let lastPhaseSeen = -1;
  let lastHpSeen = 100;
  let endShown = false;
  let bestScoreLocal = 0;
  try {
    const raw = window.localStorage.getItem(SLICE_BEST_SCORE_KEY);
    if (raw) {
      const n = Number(raw);
      if (Number.isFinite(n)) bestScoreLocal = n;
    }
  } catch {
    bestScoreLocal = 0;
  }

  const readCurrentSliceState = (handle: EngineBootstrapHandle): SliceRuntimeState => {
    const direct = handle.game.readSliceState();
    const s = handle.game.readUiState(new Float32Array(GAME_UI_SLOTS));
    const slots =
      (s[SANDBOX_TAP_SLOTS.sliceTick] ?? 0) >= (latestSlots[SANDBOX_TAP_SLOTS.sliceTick] ?? 0)
        ? s
        : latestSlots;

    if (direct && (slots[SANDBOX_TAP_SLOTS.sliceMagicOk] ?? 0) > 0.5) {
      return { ...direct, wasmSliceSupported: true };
    }
    if ((slots[SANDBOX_TAP_SLOTS.sliceMagicOk] ?? 0) > 0.5) {
      return {
        magic: 0x45434c53,
        tick: slots[SANDBOX_TAP_SLOTS.sliceTick] ?? 0,
        phase: slots[SANDBOX_TAP_SLOTS.slicePhase] ?? SlicePhase.Tutorial,
        hp: slots[SANDBOX_TAP_SLOTS.sliceHp] ?? 100,
        hpMax: slots[SANDBOX_TAP_SLOTS.sliceHpMax] ?? 100,
        score: slots[SANDBOX_TAP_SLOTS.sliceScore] ?? 0,
        kills: slots[SANDBOX_TAP_SLOTS.sliceKills] ?? 0,
        bulletsAlive: slots[SANDBOX_TAP_SLOTS.sliceBulletsAlive] ?? 0,
        wave: slots[SANDBOX_TAP_SLOTS.sliceWave] ?? 0,
        bossHp: slots[SANDBOX_TAP_SLOTS.sliceBossHp] ?? 0,
        bossHpMax: slots[SANDBOX_TAP_SLOTS.sliceBossHpMax] ?? 0,
        pulseCdS: slots[SANDBOX_TAP_SLOTS.slicePulseCdS] ?? 0,
        dashCdS: slots[SANDBOX_TAP_SLOTS.sliceDashCdS] ?? 0,
        doorProgress: slots[SANDBOX_TAP_SLOTS.sliceDoorProgress] ?? 0,
        flags: slots[SANDBOX_TAP_SLOTS.sliceFlags] ?? 0,
        enemiesAlive: slots[SANDBOX_TAP_SLOTS.sliceEnemiesAlive] ?? 0,
        wasmSliceSupported: true,
      };
    }
    return {
      magic: 0,
      tick: slots[SANDBOX_TAP_SLOTS.sliceTick] ?? 0,
      phase: slots[SANDBOX_TAP_SLOTS.slicePhase] ?? SlicePhase.Corridor,
      hp: slots[SANDBOX_TAP_SLOTS.sliceHp] ?? 100,
      hpMax: slots[SANDBOX_TAP_SLOTS.sliceHpMax] ?? 100,
      score: slots[SANDBOX_TAP_SLOTS.sliceScore] ?? 0,
      kills: slots[SANDBOX_TAP_SLOTS.sliceKills] ?? 0,
      bulletsAlive: slots[SANDBOX_TAP_SLOTS.sliceBulletsAlive] ?? 0,
      wave: slots[SANDBOX_TAP_SLOTS.sliceWave] ?? 0,
      bossHp: slots[SANDBOX_TAP_SLOTS.sliceBossHp] ?? 0,
      bossHpMax: slots[SANDBOX_TAP_SLOTS.sliceBossHpMax] ?? 0,
      pulseCdS: slots[SANDBOX_TAP_SLOTS.slicePulseCdS] ?? 0,
      dashCdS: slots[SANDBOX_TAP_SLOTS.sliceDashCdS] ?? 0,
      doorProgress: slots[SANDBOX_TAP_SLOTS.sliceDoorProgress] ?? 0,
      flags: slots[SANDBOX_TAP_SLOTS.sliceFlags] ?? 0,
      enemiesAlive: slots[SANDBOX_TAP_SLOTS.sliceEnemiesAlive] ?? 0,
      wasmSliceSupported: false,
    };
  };

  let uiSyncTimer = 0;

  const handle = await bootstrapEngine({
    canvas: opts.canvas,
    uiMount: opts.uiMount,
    wasmBaseUrl: opts.wasmBaseUrl,
    forceWebGL: opts.flags.forceWebGL,
    forceModeB: opts.flags.forceModeB,
    forceSimd128: opts.flags.forceSimd128,
    quality: opts.flags.quality,
    enablePostProcessing: !opts.flags.disablePostProcessing,
    enableHud: !opts.flags.disableHud,
    useConfiguredInit: true,
    collisionDebug: collisionDebugEnabled,
    navDebug: navDebugEnabled,
    workerFactory: opts.flags.forceModeB
      ? undefined
      : () =>
          new Worker(new URL('./slice.worker.ts', import.meta.url), {
            type: 'module',
            name: 'gerry-sandbox-slice-worker',
          }),
    gameHost: createSliceGameHost({
      wasmBaseUrl: opts.wasmBaseUrl,
      seed,
      difficultyCode: diffValues.difficultyCode,
      listenBroadcast: true,
    }),
    onUiState: (slots) => {
      latestSlots.set(slots.subarray(0, GAME_UI_SLOTS));
    },
    onRuntimeError: opts.onRuntimeError,
  });

  resolveManifestTables(manifestDef.manifest, handle.keybinds);

  // Mount Tier-1 Slice HUD, Sound Radar, Captions, Touch Controls, Title Card & End Card
  hud = new GameHud({ mountNode: opts.uiMount });
  captionBox = new CaptionBox({ mountNode: opts.uiMount, initialScale: 'md' });
  soundRadar = new SoundRadar({ mountNode: opts.uiMount, enabled: true });

  const isCoarsePointer =
    typeof window.matchMedia === 'function' &&
    (window.matchMedia('(pointer: coarse)').matches ||
      activeDifficulty === 'mobile' ||
      navigator.maxTouchPoints > 0);

  touchCtrl = new TouchInputController({
    transport: handle.inputTransport,
    onPauseToggleRequested: () => handle.uiOverlay.togglePause(),
  });
  touchCtrl.attachSurface(opts.canvas, window);

  touchControls = new TouchControls({
    mountNode: opts.uiMount,
    controller: touchCtrl,
    initialVisible: isCoarsePointer,
  });

  const beginRun = (difficulty: SliceDifficulty): void => {
    activeDifficulty = difficulty;
    const mapped = difficultyPresetToSliceValues(difficulty);
    ctlChannel?.postMessage({
      type: 'SLICE_SET_DIFFICULTY',
      difficultyCode: mapped.difficultyCode,
    });
    endShown = false;
    runStartTimeMs = performance.now();
    lastPhaseSeen = -1;
    endCard?.close();
    handle.setPaused(false);
    void handle.resumeAudio();
    captionBox?.show(SLICE_STRINGS.phases[SlicePhase.Corridor], 2600);
    hud?.setVisible(true);
  };

  endCard = new EndCard({
    mountNode: opts.uiMount,
    storageKey: SLICE_BEST_SCORE_KEY,
    onRestart: () => {
      window.location.reload();
    },
  });

  const showTitleImmediately = !opts.flags.e2e && !opts.flags.replay;
  titleCard = new TitleCard({
    mountNode: opts.uiMount,
    initialDifficulty: activeDifficulty,
    initialOpen: showTitleImmediately,
    onPlay: (diff) => beginRun(diff),
    onWatchRun: () => {
      beginRun(activeDifficulty);
      ctlChannel?.postMessage({ type: 'SLICE_OPEN_DOOR' });
    },
    onOpenStressArena: () => {
      const next = new URL(window.location.href);
      next.searchParams.set('mode', 'stress');
      window.location.assign(next.toString());
    },
    onOpenSettings: () => {
      handle.uiOverlay.pause();
    },
    onDifficultyChange: (diff) => {
      activeDifficulty = diff;
    },
  });

  if (showTitleImmediately) {
    handle.setPaused(true);
    hud.setVisible(false);
  } else {
    beginRun(activeDifficulty);
  }

  // Wire EngineUiOverlay accessibility / restart callbacks (if exposed on uiOverlay)
  const overlayAny = handle.uiOverlay as unknown as {
    setAccessibilityCallbacks?: (cb: {
      onRestart?: () => void;
      onDifficultyChange?: (d: SliceDifficulty) => void;
      onReduceEffectsChange?: (v: boolean) => void;
      onAutoFireChange?: (v: boolean) => void;
      onAimAssistChange?: (v: boolean) => void;
      onCaptionScaleChange?: (s: CaptionScale) => void;
    }) => void;
  };
  overlayAny.setAccessibilityCallbacks?.({
    onRestart: () => window.location.reload(),
    onDifficultyChange: (d) => beginRun(d),
    onReduceEffectsChange: (v) => hud?.setReduceEffects(v),
    onCaptionScaleChange: (s) => captionBox?.setScale(s),
    onAutoFireChange: (v) =>
      ctlChannel?.postMessage({ type: 'SLICE_SET_ACCESSIBILITY', autoFire: v }),
    onAimAssistChange: (v) =>
      ctlChannel?.postMessage({ type: 'SLICE_SET_ACCESSIBILITY', aimAssist: v }),
  });

  const syncUiFromLatestState = (): void => {
    const st = readCurrentSliceState(handle);
    const objectiveText =
      SLICE_STRINGS.phases[st.phase as keyof typeof SLICE_STRINGS.phases] ??
      SLICE_STRINGS.phases[0];

    hud?.update({
      phase: st.phase,
      hp: st.hp,
      hpMax: st.hpMax,
      score: st.score,
      bulletsAlive: st.bulletsAlive,
      pulseCdS: st.pulseCdS,
      dashCdS: st.dashCdS,
      bossHp: st.bossHp,
      bossHpMax: st.bossHpMax,
      flags: st.flags,
      objectiveText,
    });

    if (st.phase !== lastPhaseSeen) {
      lastPhaseSeen = st.phase;
      captionBox?.show(objectiveText, 2600);
    }
    if (st.hp < lastHpSeen) {
      hud?.triggerDamageFromDelta(0, -1);
    }
    lastHpSeen = st.hp;

    // Update 8-sector SoundRadar front occlusion cue directly from live acoustic tap
    const occ = latestSlots[SANDBOX_TAP_SLOTS.latestOcclusion] ?? 0;
    const radarLevel: 0 | 1 | 2 | 3 =
      (latestSlots[SANDBOX_TAP_SLOTS.totalVoicePackets] ?? 0) === 0
        ? 0
        : occ >= 0.65
          ? 1
          : occ >= 0.2
            ? 2
            : 3;
    soundRadar?.setAzimuthCue(0, radarLevel);

    if (!endShown && (st.phase === SlicePhase.Win || st.phase === SlicePhase.Lose)) {
      endShown = true;
      const elapsedS = Math.max(0.1, (performance.now() - runStartTimeMs) * 0.001);
      endCard?.show({
        outcome: st.phase === SlicePhase.Win ? 'win' : 'lose',
        elapsedSeconds: elapsedS,
        score: st.score,
        kills: st.kills,
        bulletsCancelled: 0,
      });
      if (st.score > bestScoreLocal) bestScoreLocal = st.score;
      handle.setPaused(true);
    }
  };

  uiSyncTimer = window.setInterval(syncUiFromLatestState, 100);

  const onKeyDown = (ev: KeyboardEvent): void => {
    if (ev.code === 'KeyR' && endCard?.isOpen()) {
      window.location.reload();
    } else if (ev.code === 'KeyE') {
      ctlChannel?.postMessage({ type: 'SLICE_OPEN_DOOR' });
    }
  };
  window.addEventListener('keydown', onKeyDown);

  const originalDispose = handle.dispose.bind(handle);
  const disposeAll = async (): Promise<void> => {
    window.clearInterval(uiSyncTimer);
    window.removeEventListener('keydown', onKeyDown);
    ctlChannel?.close();
    touchControls?.dispose();
    touchCtrl?.detachSurface();
    hud?.dispose();
    captionBox?.dispose();
    soundRadar?.dispose();
    titleCard?.dispose();
    endCard?.dispose();
    await originalDispose();
  };

  window.__SLICE_TEST__ = {
    async getState() {
      const m = await handle.requestMetrics();
      return {
        hostMode: m.hostMode,
        backend: m.backend,
        crossOriginIsolated: handle.crossOriginIsolated,
        slice: readCurrentSliceState(handle),
        titleOpen: titleCard?.isOpen() ?? false,
        endOpen: endCard?.isOpen() ?? false,
        touchVisible:
          opts.uiMount.querySelector('.ge-touch-controls')?.getAttribute('data-visible') ===
          'true',
        bestScore: bestScoreLocal,
      };
    },
    async getAudioTap() {
      const s = handle.game.readUiState(new Float32Array(GAME_UI_SLOTS));
      const slots =
        (s[SANDBOX_TAP_SLOTS.totalVoicePackets] ?? 0) >=
        (latestSlots[SANDBOX_TAP_SLOTS.totalVoicePackets] ?? 0)
          ? s
          : latestSlots;
      return {
        latestOcclusion: slots[SANDBOX_TAP_SLOTS.latestOcclusion] ?? 0,
        maxOcclusion: slots[SANDBOX_TAP_SLOTS.maxOcclusion] ?? 0,
        minOcclusion: slots[SANDBOX_TAP_SLOTS.minOcclusion] ?? 1,
        totalVoicePackets: slots[SANDBOX_TAP_SLOTS.totalVoicePackets] ?? 0,
      };
    },
    play(): void {
      if (titleCard?.isOpen()) {
        titleCard.close();
      }
      beginRun(activeDifficulty);
    },
    openDoor(): void {
      ctlChannel?.postMessage({ type: 'SLICE_OPEN_DOOR' });
    },
    setTouchVisible(visible: boolean): void {
      touchControls?.setVisible(visible);
    },
    runDeterministicReplay(ticks = 10_800, replaySeed = 1337): Promise<SliceReplayResult> {
      return executeIsolatedReplay(opts.wasmBaseUrl, ticks, replaySeed);
    },
  };

  void GameEventKind;
  return {
    ...handle,
    dispose: disposeAll,
  };
}
