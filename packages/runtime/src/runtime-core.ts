import {
  AI_ABI_VERSION,
  AI_BUDGET_CONFIG_BYTE_OFFSETS,
  AI_DEBUG_MAGIC,
  AI_FLIGHT_RECORD_BYTE_OFFSETS,
  AI_FLIGHT_RECORD_BYTES,
  AI_FLIGHT_RECORD_CAPACITY,
  AI_INFO_BYTE_OFFSETS,
  AI_INFO_BYTES,
  AI_INFO_MAGIC,
  AI_STATS_BYTE_OFFSETS,
  AI_STATS_BYTES,
  AiFlightRecordKind,
  DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS,
  DEBUG_DRAW_BUFFER_HEADER_BYTES,
  DEBUG_MASK_ALL,
  GAME_UI_SLOTS,
  GERRY_ABI_VERSION,
  GcolStatus,
  INPUT_FRAME_STATE_BYTES,
  NAV_INFO_BYTE_OFFSETS,
  NAV_INFO_BYTES,
  NAV_INFO_MAGIC,
  NAV_STATS_BYTE_OFFSETS,
  NAV_STATS_BYTES,
  NAV_STATS_EXT_BYTE_OFFSETS,
  NavDebugLayer,
  RENDER_ANIM_HEADER_BYTE_OFFSETS,
  RENDER_ANIM_HEADER_BYTES,
  RENDER_ANIM_MAGIC,
  SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS,
  SIM_FEATURE_TABLE_ENTRY_BYTES,
  SIM_FEATURE_TABLE_MAX_ENTRIES,
  SLICE_STATE_HEADER_BYTE_OFFSETS,
  SLICE_STATE_HEADER_BYTES,
  SLICE_STATE_MAGIC,
  SimFeatureId,
  supportsWasmRelaxedSimd,
  supportsWasmSimd128,
} from '@gerry-engine/abi';
import {
  type AudioCommandTransport,
  AudioPacketScratchEncoder,
  createEmptyAudioTelemetry,
} from '@gerry-engine/audio-host';
import type { InputTransport } from '@gerry-engine/platform-input';
import {
  type DecalAtlasConfig,
  type DynamicLightDesc,
  EngineRenderer,
  type HudTelemetrySnapshot,
  type NavDebugLayerOptions,
  type NavInfoSnapshot,
  type ProjectedDecalDesc,
  type QualityPreset,
  type RenderBackendKind,
  type StaticWorldChunkHandle,
  type StaticWorldChunkOptions,
} from '@gerry-engine/renderer-webgpu';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import type * as THREE from 'three';
import type {
  AssetStreamingProbeRequest,
  AssetStreamingProbeResult,
  EngineAiBridgeApi,
  EngineAiBudgetSnapshot,
  EngineAiFlightRecord,
  EngineAiInfoSnapshot,
  EngineAiSnapshot,
  EngineAiStatsSnapshot,
  EngineEntityPoseRecord,
  EngineGameBridgeApi,
  EngineGameHostContext,
  EngineHostMode,
  EngineNavApi,
  EngineNavSnapshot,
  EngineNavStatsSnapshot,
  EngineRuntimeCoreOptions,
  EngineRuntimeMetrics,
  EngineSimdTier,
  EngineSliceStateSnapshot,
  SimFeatureEntry,
  SimWasmExports,
} from './types';
import {
  hasGcolMagic,
  hasGscnbMagic,
  isGscnbUrl,
  unpackRuntimeSceneBundle,
} from './scene-bundle';
import { loadSimWasmModule } from './wasm-loader';

const SAMPLE_RING_CAPACITY = 512;
const CORE_STAMP_ID_NAMESPACE = 0xc000_0000;
const FIXED_STEP_DT = 1 / 60;
const MAX_FIXED_TICKS_PER_FRAME = 3;

function computePercentileFromRing(
  ring: Float32Array,
  validCount: number,
  percentile: number,
): number {
  const n = Math.min(validCount, ring.length);
  if (n <= 0) return 0;
  const sorted = Array.from(ring.subarray(0, n)).sort((a, b) => a - b);
  const idx = Math.min(n - 1, Math.max(0, Math.floor(percentile * (n - 1))));
  return sorted[idx] ?? 0;
}

function resolveRuntimeAssetUrl(relOrAbs: string, baseUrl?: string): string {
  if (/^(?:data:|blob:|https?:)/i.test(relOrAbs)) {
    return relOrAbs;
  }
  const locHref =
    typeof globalThis.location === 'object' &&
    typeof globalThis.location?.href === 'string' &&
    /^https?:/i.test(globalThis.location.href)
      ? globalThis.location.href
      : undefined;
  if (baseUrl) {
    try {
      const absBase = /^(?:data:|blob:|https?:)/i.test(baseUrl)
        ? baseUrl
        : locHref
          ? new URL(baseUrl, locHref).href
          : new URL(baseUrl, 'http://__rel__/').href;
      const resolved = new URL(relOrAbs, absBase);
      if (
        !locHref &&
        !/^(?:data:|blob:|https?:)/i.test(baseUrl) &&
        resolved.origin === 'http://__rel__'
      ) {
        return `${resolved.pathname}${resolved.search}${resolved.hash}`;
      }
      return resolved.href;
    } catch {
      return relOrAbs;
    }
  }
  if (locHref) {
    try {
      return new URL(relOrAbs, locHref).href;
    } catch {
      return relOrAbs;
    }
  }
  return relOrAbs;
}

/**
 * Isometric Engine Execution Core (`EngineRuntimeCore`).
 *
 * ZERO `window` or `document` dependencies: runs identically inside `engine.worker.ts` on an
 * `OffscreenCanvas` (Mode A `crossOriginIsolated === true`) AND directly on the Main Thread
 * `HTMLCanvasElement` (Mode B fallback when `SharedArrayBuffer` / COOP-COEP is absent).
 */
export class EngineRuntimeCore {
  public readonly renderer: EngineRenderer;
  public readonly inputTransport: InputTransport;
  public readonly audioTransport: AudioCommandTransport;
  public readonly hostMode: EngineHostMode;
  private _simdTier: EngineSimdTier;

  private readonly options: EngineRuntimeCoreOptions;
  private readonly audioEncoder = new AudioPacketScratchEncoder();
  private readonly audioTelemetry = createEmptyAudioTelemetry();

  private simExports: SimWasmExports | null = null;
  private abiVersion = GERRY_ABI_VERSION;
  private readonly featureTable = new Map<number, SimFeatureEntry>();
  private gameContext: EngineGameHostContext | null = null;
  private readonly uiStateScratch = new Float32Array(GAME_UI_SLOTS);
  private lastUiEmitMs = -1;
  private lastNavEmitMs = -1;
  private lastAiEmitMs = -1;
  private navDebugSlot = 0;
  private navDebugLayer: number = NavDebugLayer.Flow;
  private debugDrawMask: number = DEBUG_MASK_ALL;
  private lastWasmBuffer: ArrayBufferLike | null = null;
  private lastWasmBytes = 0;
  private cachedMagicBuffer: ArrayBufferLike | null = null;
  private cachedMagicDv: DataView | null = null;
  private memoryGrowCount = 0;

  private rafHandle: number | null = null;
  private loopTickFn: ((nowMs: number) => void) | null = null;
  private running = false;
  private paused = false;
  private hidden = false;
  private hudEnabled = true;
  private needsStaticRenderWhilePaused = false;
  private needsPausedFrustumRecull = false;
  private pendingResize: { width: number; height: number; pixelRatio: number } | null = null;
  private lastFrameTimestampMs: number | null = null;
  private hasFpsSample = false;
  private smoothedFps = 60;
  private lastFrameTimeMs = 16.67;
  private lastSimStepMs = 0;
  private lastGpuEncodeMs = 0;
  private lastInputDrainUs = 0;
  private lastGameplayUs = 0;
  private lastSimStepUs = 0;
  private lastAudioFlushUs = 0;
  private lastGpuSyncUs = 0;
  private lastGpuEncodeUs = 0;
  private lastVoiceProbeId = 0;
  private lastVoiceOcclusion = 0;
  private fixedAccumulatorS = 0;
  private lastUploadBytes = 0;
  private emittedAudioPacketsTotal = 0;
  private renderedFrameCount = 0;
  private nextNavStampId = 1;

  // Pre-allocated zero-GC telemetry rings for odd (60Hz tick+cull) and even (interp+cull) frames
  private readonly oddSimStepRing = new Float32Array(SAMPLE_RING_CAPACITY);
  private oddSimStepCount = 0;
  private readonly evenInterpRing = new Float32Array(SAMPLE_RING_CAPACITY);
  private evenInterpCount = 0;

  // Pre-allocated HUD telemetry object mutated in-place every frame (0 heap allocations)
  private readonly hudTelemetry: HudTelemetrySnapshot;
  private lastCameraPos: [number, number, number] = [0, 7.5, 30];
  private lastCameraQuat: [number, number, number, number] = [0, 0, 0, 1];

  public constructor(options: EngineRuntimeCoreOptions) {
    this.options = options;
    this.inputTransport = options.inputTransport;
    this.audioTransport = options.audioTransport;
    this.hostMode = options.hostMode;
    this.hudEnabled = options.enableHud ?? true;
    if (options.audioSuspended !== undefined) {
      this.audioTransport.setSuspended?.(options.audioSuspended);
    }

    const useRelaxed = !options.forceSimd128 && supportsWasmRelaxedSimd();
    this._simdTier = useRelaxed ? 'relaxed-simd' : 'simd128';

    const effectiveQuality = options.quality ?? 'competitive-120hz';
    const effectiveMaxTextureVramBytes =
      options.maxTextureVramBytes ??
      (effectiveQuality === 'mobile-balanced' ? 256 * 1024 * 1024 : 512 * 1024 * 1024);

    this.renderer = new EngineRenderer({
      canvas: options.canvas,
      width: options.width,
      height: options.height,
      pixelRatio: options.pixelRatio ?? 1,
      dim: options.dim ?? 3,
      forceWebGL: options.forceWebGL ?? false,
      quality: effectiveQuality,
      maxTextureVramBytes: effectiveMaxTextureVramBytes,
      enablePostProcessing: options.enablePostProcessing ?? true,
      enableHud: options.enableHud ?? true,
      buildDefaultStaticArena: false, // Built directly from Wasm static collider table below!
      ...(options.enableIndirectCulling !== undefined
        ? { enableIndirectCulling: options.enableIndirectCulling }
        : {}),
      ...(options.indirectCullingMinInstances !== undefined
        ? { indirectCullingMinInstances: options.indirectCullingMinInstances }
        : {}),
      onDeviceLost: (info) => {
        this.stopLoop();
        const recoveryHint = info.recoverable
          ? ' — reload to re-initialize GPU context'
          : ' — GPU device destroyed';
        this.reportRuntimeError(
          new Error(
            `GPU device lost (${info.api}): ${info.message}${info.reason ? ` [reason: ${info.reason}]` : ''}${recoveryHint}`,
          ),
        );
      },
      onContextRestored: (info) => {
        if (info.requiresReinit) {
          this.stopLoop();
          this.reportRuntimeError(
            new Error(
              `GPU context restored (${info.api}) — reload to re-initialize rendering pipeline`,
            ),
          );
        }
      },
      onError: (info) => {
        this.reportRuntimeError(
          new Error(`Uncaptured GPU ${info.type} (${info.api}): ${info.message}`),
        );
      },
    });

    this.hudTelemetry = {
      fps: 60,
      frameTimeMs: 16.67,
      simTimeMs: 0,
      gpuEncodeMs: 0,
      backend: 'webgpu',
      runtimeMode: options.hostMode,
      totalEntities: 0,
      visibleInstances: 0,
      activeBuckets: 0,
      awakeBodies: 0,
      activeAudioVoices: 0,
      audioQuantumUs: 0,
      uploadBytesPerFrame: 0,
      vramTexturesBytes: 0,
    };
  }

  public get simdTier(): EngineSimdTier {
    return this._simdTier;
  }

  public get backend(): RenderBackendKind {
    return this.renderer.backend;
  }

  public get wasmExports(): SimWasmExports | null {
    return this.simExports;
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public isHudEnabled(): boolean {
    return this.renderer.telemetryHud ? this.renderer.telemetryHud.enabled : this.hudEnabled;
  }

  public setHudEnabled(enabled: boolean): void {
    const prev = this.isHudEnabled();
    this.hudEnabled = enabled;
    const hud = this.renderer.telemetryHud;
    if (hud) {
      hud.enabled = enabled;
      hud.syncEnabledUniform();
    }
    if (prev !== enabled && this.paused) {
      this.needsStaticRenderWhilePaused = true;
      this.ensureLoopScheduled();
    }
  }

  public toggleHud(): boolean {
    const next = !this.isHudEnabled();
    this.setHudEnabled(next);
    return next;
  }

  public setAudioSuspended(suspended: boolean): void {
    this.audioTransport.setSuspended?.(suspended);
  }

  public async init(): Promise<RenderBackendKind> {
    if (!supportsWasmSimd128()) {
      throw new Error(
        'WebAssembly Fixed-Width SIMD128 is required by Gerry Engine simulation Wasm but is not supported by this browser/runtime. Upgrade to a browser with WebAssembly SIMD128 enabled.',
      );
    }

    const loadSimWasm = async (): Promise<SimWasmExports> => {
      const loaded = await loadSimWasmModule({
        simWasmBaseUrl: this.options.simWasmBaseUrl,
        simWasmBytesOverride: this.options.simWasmBytesOverride,
        dim: this.options.dim ?? 3,
        simdTier: this._simdTier,
      });
      this._simdTier = loaded.simdTier;
      return loaded.sim;
    };

    const [simOutcome, rendererOutcome] = await Promise.allSettled([
      loadSimWasm(),
      this.renderer.init(),
    ]);
    if (simOutcome.status === 'rejected' || rendererOutcome.status === 'rejected') {
      await this.dispose().catch(() => {});
      throw simOutcome.status === 'rejected'
        ? simOutcome.reason
        : rendererOutcome.status === 'rejected'
          ? rendererOutcome.reason
          : new Error('EngineRuntimeCore initialization failed');
    }

    const simExports = simOutcome.value;
    const backend = rendererOutcome.value;

    try {
      if (this.renderer.telemetryHud) {
        this.renderer.telemetryHud.enabled = this.hudEnabled;
        this.renderer.telemetryHud.syncEnabledUniform();
      }

      this.simExports = simExports;
      this.featureTable.clear();
      this.abiVersion = GERRY_ABI_VERSION;

      if (typeof simExports.sim_abi_version === 'function') {
        const reportedAbi = simExports.sim_abi_version() >>> 0;
        if (reportedAbi !== GERRY_ABI_VERSION) {
          throw new Error(
            `Wasm ABI version mismatch: runtime expects 0x${GERRY_ABI_VERSION.toString(16)}, Wasm reported 0x${reportedAbi.toString(16)}`,
          );
        }
        this.abiVersion = reportedAbi;
      }

      this.refreshFeatureTable(simExports);

      this.lastWasmBuffer = simExports.memory.buffer;
      this.lastWasmBytes = simExports.memory.buffer.byteLength;
      this.memoryGrowCount = 0;

      // Load optional GCOL, `.gscene.json`, or `.gscnb` container BEFORE `onBeforeInit`,
      // and defer `sim_scene_commit` until AFTER `onBeforeInit` so `addStaticBox()` never silently
      // overwrites `sceneUrl`/`sceneGcolBytes`.
      let gcolBytes = this.options.sceneGcolBytes;
      let sceneData: unknown = this.options.sceneData;
      let sceneBundleEntries = this.options.sceneBundleEntries;
      const resolvedSceneUrl = this.options.sceneUrl
        ? resolveRuntimeAssetUrl(this.options.sceneUrl)
        : undefined;
      if (resolvedSceneUrl && !sceneBundleEntries && sceneData === undefined) {
        const cleanPath = resolvedSceneUrl.split(/[?#]/)[0]?.toLowerCase() ?? '';
        const applyUnpackedBundle = (rawBuf: ArrayBuffer): void => {
          const unpacked = unpackRuntimeSceneBundle(rawBuf);
          sceneData = unpacked.manifest;
          sceneBundleEntries = unpacked.entries;
          if (!gcolBytes && unpacked.gcolBytes) {
            gcolBytes = unpacked.gcolBytes;
          }
        };

        if (isGscnbUrl(resolvedSceneUrl)) {
          const bundleResp = await fetch(resolvedSceneUrl);
          if (!bundleResp.ok) {
            throw new Error(
              `Failed to fetch scene bundle ${resolvedSceneUrl}: HTTP ${bundleResp.status}`,
            );
          }
          applyUnpackedBundle(await bundleResp.arrayBuffer());
        } else if (cleanPath.endsWith('.gcol')) {
          if (!gcolBytes) {
            const resp = await fetch(resolvedSceneUrl);
            if (!resp.ok) {
              throw new Error(`Failed to fetch GCOL scene ${resolvedSceneUrl}: HTTP ${resp.status}`);
            }
            gcolBytes = new Uint8Array(await resp.arrayBuffer());
          }
        } else {
          const resp = await fetch(resolvedSceneUrl);
          if (!resp.ok) {
            throw new Error(`Failed to fetch scene ${resolvedSceneUrl}: HTTP ${resp.status}`);
          }
          interface ParsedBootSceneJson {
            collision?: {
              gcolUrl?: string;
              gcol?: string;
              url?: string;
              path?: string;
              file?: string;
            };
            gcol?: string;
          }
          let parsedJson: ParsedBootSceneJson | null = null;
          if (typeof resp.arrayBuffer === 'function') {
            const rawBuf = await resp.arrayBuffer();
            if (hasGscnbMagic(rawBuf)) {
              applyUnpackedBundle(rawBuf);
            } else if (!cleanPath.endsWith('.gscene.json') && !gcolBytes && hasGcolMagic(rawBuf)) {
              gcolBytes = new Uint8Array(rawBuf);
            } else {
              const text = new TextDecoder('utf-8', { fatal: true }).decode(rawBuf);
              if (cleanPath.endsWith('.gscene.json') || text.trimStart().startsWith('{')) {
                parsedJson = JSON.parse(text) as ParsedBootSceneJson;
                sceneData = parsedJson;
              } else if (!gcolBytes) {
                gcolBytes = new Uint8Array(rawBuf);
              }
            }
          } else if (typeof resp.json === 'function') {
            parsedJson = (await resp.json()) as ParsedBootSceneJson;
            sceneData = parsedJson;
          }
          if (parsedJson && !gcolBytes) {
            const gcolRef =
              parsedJson.collision?.gcolUrl ??
              parsedJson.collision?.gcol ??
              parsedJson.collision?.url ??
              parsedJson.collision?.path ??
              parsedJson.collision?.file ??
              parsedJson.gcol;
            if (typeof gcolRef === 'string' && gcolRef.length > 0) {
              const resolvedGcolUrl = resolveRuntimeAssetUrl(gcolRef, resolvedSceneUrl);
              const gcolResp = await fetch(resolvedGcolUrl);
              if (!gcolResp.ok) {
                throw new Error(
                  `Failed to fetch GCOL scene ${resolvedGcolUrl}: HTTP ${gcolResp.status}`,
                );
              }
              gcolBytes = new Uint8Array(await gcolResp.arrayBuffer());
            }
          }
        }
      }

      let stagedGcolBytes: Uint8Array | undefined = gcolBytes;
      let initAudioOutboxDrained = false;
      let initAudioOutboxDrainedCount = 0;
      this.gameContext = {
        sim: simExports,
        renderer: this.renderer,
        inputTransport: this.inputTransport,
        audioTransport: this.audioTransport,
        hostMode: this.hostMode,
        abiVersion: this.abiVersion,
        features: this.featureTable,
        dim: this.options.dim ?? 3,
        quality: this.options.quality ?? 'competitive-120hz',
        seed: this.options.seed,
        tour: this.options.tour,
        audioSampleRateHz: this.options.audioSampleRateHz ?? 48_000,
        sceneUrl: resolvedSceneUrl,
        sceneGcolBytes: gcolBytes,
        sceneData,
        sceneBundleEntries,
        enableIndirectCulling: this.options.enableIndirectCulling,
        indirectCullingMinInstances: this.options.indirectCullingMinInstances,
        setStagedSceneGcolBytes: (bytes: Uint8Array | undefined) => {
          stagedGcolBytes = bytes;
        },
        markInitAudioOutboxDrained: (count: number) => {
          initAudioOutboxDrained = true;
          initAudioOutboxDrainedCount += Math.max(0, count | 0);
        },
        uploadSounds: this.options.uploadSounds,
      };

      await this.options.gameHost?.onBeforeInit?.(this.gameContext);

      if (
        stagedGcolBytes &&
        stagedGcolBytes.byteLength > 0 &&
        typeof simExports.sim_scene_stage_alloc === 'function' &&
        typeof simExports.sim_scene_commit === 'function'
      ) {
        const stagePtr = simExports.sim_scene_stage_alloc(stagedGcolBytes.byteLength);
        if (stagePtr === 0) {
          throw new Error(`sim_scene_stage_alloc(${stagedGcolBytes.byteLength}) failed`);
        }
        new Uint8Array(simExports.memory.buffer, stagePtr, stagedGcolBytes.byteLength).set(
          stagedGcolBytes,
        );
        const commitStatus = simExports.sim_scene_commit(stagedGcolBytes.byteLength);
        if (commitStatus !== GcolStatus.Ok) {
          throw new Error(`sim_scene_commit rejected GCOL scene (status=${commitStatus})`);
        }
        this.checkWasmMemoryGrowth(simExports);
        gcolBytes = stagedGcolBytes;
      }

      // 1. Initialize world (`sim_init_configured` when game/scene configured and exported, else back-compatible `sim_init`)
      if (
        typeof simExports.sim_init_configured === 'function' &&
        (this.options.useConfiguredInit || stagedGcolBytes !== undefined || this.options.gameHost !== undefined)
      ) {
        simExports.sim_init_configured();
      } else {
        simExports.sim_init();
      }
      this.checkWasmMemoryGrowth(simExports);
      this.refreshFeatureTable(simExports);

      await this.options.gameHost?.onInit?.(this.gameContext);

      // 2. Build static `BatchedMesh` architecture directly from Wasm's static box colliders
      const staticCount = simExports.sim_static_collider_count();
      if (staticCount > 0 && !this.options.skipDefaultStaticArchitectureMesh) {
        const staticBatch = this.renderer.staticArchitecture.buildFromWasmBoxes(
          simExports.memory,
          simExports.sim_static_collider_ptr(),
          staticCount,
          8,
        );
        this.renderer.scene.add(staticBatch);
      }

      if (this.options.collisionDebug) {
        if (gcolBytes) {
          this.renderer.setCollisionDebug(true, gcolBytes);
        } else {
          if (staticCount > 0) {
            this.renderer.collisionDebug.buildFromWasmBoxes(
              simExports.memory,
              simExports.sim_static_collider_ptr(),
              staticCount,
              8,
            );
          }
          this.renderer.setCollisionDebug(true);
        }
      }
      if (
        this.options.navDebug ||
        this.options.navDebugSlot !== undefined ||
        this.options.navDebugLayer !== undefined ||
        this.options.navDebugYOffset !== undefined
      ) {
        this.setNavDebug({
          enabled: this.options.navDebug ?? false,
          ...(this.options.navDebugSlot !== undefined ? { slot: this.options.navDebugSlot } : {}),
          ...(this.options.navDebugLayer !== undefined
            ? { layer: this.options.navDebugLayer }
            : {}),
          ...(this.options.navDebugYOffset !== undefined
            ? { yOffset: this.options.navDebugYOffset }
            : {}),
        });
      }
      if (this.options.debugDraw || this.options.debugDrawMask !== undefined) {
        this.setDebugDraw(this.options.debugDraw ?? false, this.options.debugDrawMask);
      }

      // 3. Apply any resize that arrived during async init, then sync camera frustum to Wasm
      const effectiveW = this.pendingResize ? this.pendingResize.width : this.options.width;
      const effectiveH = this.pendingResize ? this.pendingResize.height : this.options.height;
      if (this.pendingResize) {
        const pr = this.pendingResize;
        this.pendingResize = null;
        this.renderer.resize(pr.width, pr.height, pr.pixelRatio);
      }
      this.syncCameraProjectionToWasm(effectiveW, effectiveH);

      // Warm up WebGL 2 shader pipelines after onInit + static chunks/decals/lights registration
      await this.renderer.warmupScenePipelinesAsync?.();

      // 4. Forward Frame-0 seeded spatial audio emitter `PlayVoice` packets to AudioWorklet
      //    (skip re-reading Wasm outbox when flushInitCommands() already drained during onInit())
      if (initAudioOutboxDrained) {
        if (initAudioOutboxDrainedCount > 0) {
          this.audioTransport.flush(0);
          this.emittedAudioPacketsTotal += initAudioOutboxDrainedCount;
        }
      } else {
        const seedAudioPackets = simExports.sim_audio_outbox_len();
        if (seedAudioPackets > 0) {
          this.audioTransport.enqueueBatchFromWasmMemory(
            simExports.memory.buffer,
            simExports.sim_audio_outbox_ptr(),
            seedAudioPackets,
          );
          this.audioTransport.flush(0);
          this.emittedAudioPacketsTotal += seedAudioPackets;
        }
      }

      // 5. Render initial Frame 0 immediately so canvas swapchain is populated before rAF tick 1
      this.stepSingleFrame(0);
      return backend;
    } catch (err) {
      await this.dispose().catch(() => {});
      throw err;
    }
  }

  public startLoop(): void {
    if (this.running) return;
    this.running = true;
    // Seed frame clock from the first `rAF(nowMs)` callback to avoid `performance.now()` vs
    // document/worker rAF timeline skew on the first frame after boot, resume, or tab unhide.
    this.lastFrameTimestampMs = null;

    const tick = (nowMs: number): void => {
      this.rafHandle = null;
      if (!this.running) return;
      const rawDtMs =
        this.lastFrameTimestampMs === null ? 0 : Math.max(0, nowMs - this.lastFrameTimestampMs);
      this.lastFrameTimestampMs = nowMs;

      if (this.hidden) {
        // Suspend timer/rAF scheduling completely while tab is hidden (zero busy spin)
        return;
      }

      if (this.paused) {
        if (this.needsStaticRenderWhilePaused) {
          this.needsStaticRenderWhilePaused = false;
          const doRecull = this.needsPausedFrustumRecull;
          this.needsPausedFrustumRecull = false;
          try {
            if (doRecull && this.simExports) {
              // Zero stale Wasm `InputFrameState` before paused `dt = 0` recull so pre-pause
              // analog triggers / held latches can never re-trigger during viewport resize.
              const inputPtr = this.simExports.sim_input_ptr();
              const memBuf = this.simExports.memory.buffer;
              if (inputPtr >= 0 && inputPtr + INPUT_FRAME_STATE_BYTES <= memBuf.byteLength) {
                new Uint8Array(memBuf, inputPtr, INPUT_FRAME_STATE_BYTES).fill(0);
              }
              this.simExports.sim_step_frame(0);
              this.checkWasmMemoryGrowth(this.simExports);
              this.hudTelemetry.visibleInstances = this.simExports.sim_visible_instance_count();
              this.hudTelemetry.activeBuckets = this.simExports.sim_active_bucket_count();
              const animHeaderByteOffset = this.getValidAnimHeaderOffset(this.simExports);
              const navOffsets = this.getValidNavDebugOffsets(this.simExports);
              const debugDrawByteOffset = this.getValidDebugDrawOffset(this.simExports);
              const syncRes = this.renderer.renderFromWasm(
                this.simExports.memory,
                this.simExports.sim_render_header_ptr(),
                {
                  syncCamera: true,
                  telemetry: this.hudTelemetry,
                  ...(animHeaderByteOffset !== undefined ? { animHeaderByteOffset } : {}),
                  ...(navOffsets ?? {}),
                  ...(debugDrawByteOffset !== undefined
                    ? { debugDrawByteOffset, debugCategoryMask: this.debugDrawMask }
                    : {}),
                },
              );
              this.lastUploadBytes = syncRes.uploadedBytes;
            } else {
              this.renderer.renderCurrentScene(this.hudTelemetry);
            }
          } catch (err) {
            this.running = false;
            this.reportRuntimeError(err);
            return;
          }
        }
        // Suspend scheduling while paused until resumed, resized, or HUD toggled
        return;
      }

      if (rawDtMs > 0.1) {
        const clampedFrameMs = Math.min(250, rawDtMs);
        this.lastFrameTimeMs = clampedFrameMs;
        const instFps = 1000 / clampedFrameMs;
        if (!this.hasFpsSample) {
          this.smoothedFps = instFps;
          this.hasFpsSample = true;
        } else {
          this.smoothedFps = this.smoothedFps * 0.9 + instFps * 0.1;
        }
      }

      const dtSeconds = Math.min(0.1, rawDtMs * 0.001);
      try {
        this.options.onBeforeFrame?.();
        this.stepSingleFrame(dtSeconds);
      } catch (err) {
        this.running = false;
        this.reportRuntimeError(err);
        return;
      }
      this.ensureLoopScheduled();
    };

    this.loopTickFn = tick;
    this.ensureLoopScheduled();
  }

  public stopLoop(): void {
    this.running = false;
    this.loopTickFn = null;
    if (this.rafHandle !== null) {
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(this.rafHandle);
      } else {
        clearTimeout(this.rafHandle);
      }
      this.rafHandle = null;
    }
  }

  private ensureLoopScheduled(): void {
    if (
      !this.running ||
      this.rafHandle !== null ||
      this.loopTickFn === null ||
      this.hidden ||
      (this.paused && !this.needsStaticRenderWhilePaused)
    ) {
      return;
    }
    this.scheduleNextFrame(this.loopTickFn);
  }

  private checkWasmMemoryGrowth(sim: SimWasmExports): void {
    const currentBuf = sim.memory.buffer;
    if (
      this.lastWasmBuffer !== null &&
      (currentBuf !== this.lastWasmBuffer || currentBuf.byteLength !== this.lastWasmBytes)
    ) {
      this.memoryGrowCount += 1;
      this.lastWasmBuffer = currentBuf;
      this.lastWasmBytes = currentBuf.byteLength;
    }
  }

  /**
   * Executes one deterministic zero-GC engine frame:
   * Input 64B Drain -> Wasm `sim_step_frame` -> Audio SPSC/Pool Enqueue -> WebGPU/WebGL2 Render + HUD.
   */
  public stepSingleFrame(dtSeconds: number): void {
    const sim = this.simExports;
    if (!sim) return;

    // Detect any unexpected Wasm linear memory growth / ArrayBuffer detachment before stepping
    this.checkWasmMemoryGrowth(sim);

    // 1. Atomically drain 64-byte `InputFrameState` into `gerry-sim.wasm`
    const tInputStart = performance.now();
    this.inputTransport.drainIntoWasm(sim.memory.buffer, sim.sim_input_ptr());
    this.lastInputDrainUs = Math.max(0, Math.round((performance.now() - tInputStart) * 1000));

    // 2. Pre-step TS gameplay hook + Wasm sim step (lockstep canonical accumulator OR legacy `sim_step_frame(dt)`)
    const prevTickCount = sim.sim_tick_count();
    const gameHost = this.options.gameHost;
    const fixedHook = gameHost?.onBeforeFixedTick ?? gameHost?.stepFixedTick ?? gameHost?.fixedUpdate;
    const useLockstep = Boolean(
      fixedHook &&
        this.gameContext &&
        typeof sim.sim_step_ticks === 'function',
    );

    let gameplayMsAcc = 0;
    let simMsAcc = 0;
    let audioMsAcc = 0;
    let emittedAudioPackets = 0;

    if (!this.paused && this.gameContext) {
      if (useLockstep && fixedHook) {
        const tFramePre = performance.now();
        if (gameHost?.onBeforeFrame) {
          gameHost.onBeforeFrame(dtSeconds, this.gameContext);
        } else {
          gameHost?.beforeStep?.(dtSeconds, this.gameContext);
        }
        gameplayMsAcc += performance.now() - tFramePre;

        const clampedDt = dtSeconds > 0.1 ? 0.1 : dtSeconds < 0 ? 0 : dtSeconds;
        this.fixedAccumulatorS += clampedDt;
        let ticksTaken = 0;

        while (
          this.fixedAccumulatorS >= FIXED_STEP_DT &&
          ticksTaken < MAX_FIXED_TICKS_PER_FRAME
        ) {
          const tGp = performance.now();
          fixedHook(FIXED_STEP_DT, ticksTaken, this.gameContext);
          gameplayMsAcc += performance.now() - tGp;

          const tSim = performance.now();
          sim.sim_step_ticks!(1);
          simMsAcc += performance.now() - tSim;
          this.checkWasmMemoryGrowth(sim);

          const tAud = performance.now();
          const tickAudioCount = sim.sim_audio_outbox_len();
          if (tickAudioCount > 0) {
            this.audioTransport.enqueueBatchFromWasmMemory(
              sim.memory.buffer,
              sim.sim_audio_outbox_ptr(),
              tickAudioCount,
            );
            emittedAudioPackets += tickAudioCount;
            this.emittedAudioPacketsTotal += tickAudioCount;
          }
          audioMsAcc += performance.now() - tAud;

          if (gameHost?.onAfterFixedTick) {
            const tPostTick = performance.now();
            gameHost.onAfterFixedTick(FIXED_STEP_DT, ticksTaken, this.gameContext);
            gameplayMsAcc += performance.now() - tPostTick;
          }

          this.fixedAccumulatorS -= FIXED_STEP_DT;
          ticksTaken += 1;
        }
        if (ticksTaken === MAX_FIXED_TICKS_PER_FRAME && this.fixedAccumulatorS >= FIXED_STEP_DT) {
          this.fixedAccumulatorS = 0;
        }

        const tPresSim = performance.now();
        const presAudioCount = sim.sim_step_frame(0);
        simMsAcc += performance.now() - tPresSim;
        this.checkWasmMemoryGrowth(sim);

        const tPresAud = performance.now();
        if (presAudioCount > 0) {
          this.audioTransport.enqueueBatchFromWasmMemory(
            sim.memory.buffer,
            sim.sim_audio_outbox_ptr(),
            presAudioCount,
          );
          emittedAudioPackets += presAudioCount;
          this.emittedAudioPacketsTotal += presAudioCount;
        }
        this.audioTransport.flush(sim.sim_tick_count());
        audioMsAcc += performance.now() - tPresAud;

        const tFramePost = performance.now();
        if (gameHost?.onAfterFrame) {
          gameHost.onAfterFrame(dtSeconds, ticksTaken, this.gameContext);
        } else {
          gameHost?.afterStep?.(dtSeconds, this.gameContext);
        }
        gameplayMsAcc += performance.now() - tFramePost;
      } else {
        const tGpBefore = performance.now();
        gameHost?.beforeStep?.(dtSeconds, this.gameContext);
        gameplayMsAcc += performance.now() - tGpBefore;

        const tSim = performance.now();
        emittedAudioPackets = sim.sim_step_frame(dtSeconds);
        simMsAcc += performance.now() - tSim;
        this.checkWasmMemoryGrowth(sim);

        const tGpAfter = performance.now();
        gameHost?.afterStep?.(dtSeconds, this.gameContext);
        gameplayMsAcc += performance.now() - tGpAfter;

        const tAud = performance.now();
        if (emittedAudioPackets > 0) {
          this.audioTransport.enqueueBatchFromWasmMemory(
            sim.memory.buffer,
            sim.sim_audio_outbox_ptr(),
            emittedAudioPackets,
          );
          this.emittedAudioPacketsTotal += emittedAudioPackets;
        }
        this.audioTransport.flush(sim.sim_tick_count());
        audioMsAcc += performance.now() - tAud;
      }
    } else if (!this.paused) {
      const tSim = performance.now();
      emittedAudioPackets = sim.sim_step_frame(dtSeconds);
      simMsAcc += performance.now() - tSim;
      this.checkWasmMemoryGrowth(sim);

      const tAud = performance.now();
      if (emittedAudioPackets > 0) {
        this.audioTransport.enqueueBatchFromWasmMemory(
          sim.memory.buffer,
          sim.sim_audio_outbox_ptr(),
          emittedAudioPackets,
        );
        this.emittedAudioPacketsTotal += emittedAudioPackets;
      }
      this.audioTransport.flush(sim.sim_tick_count());
      audioMsAcc += performance.now() - tAud;
    } else {
      const tAud = performance.now();
      this.audioTransport.flush(prevTickCount);
      audioMsAcc += performance.now() - tAud;
    }

    const simStepMs = gameplayMsAcc + simMsAcc;
    this.lastSimStepMs = simStepMs;
    this.lastGameplayUs = Math.max(0, Math.round(gameplayMsAcc * 1000));
    this.lastSimStepUs = Math.max(0, Math.round(simMsAcc * 1000));
    this.lastAudioFlushUs = Math.max(0, Math.round(audioMsAcc * 1000));

    const newTickCount = sim.sim_tick_count();
    // Skip cold startup pipeline-compile frames (`renderedFrameCount < 6`) and normalize multi-tick
    // catch-up frames by `ticksExecuted` so `p95SimStepMs` tracks steady-state single-tick cost.
    if (!this.paused && dtSeconds > 0 && this.renderedFrameCount >= 6) {
      const ticksExecuted = (newTickCount - prevTickCount) >>> 0;
      if (ticksExecuted > 0) {
        this.oddSimStepRing[this.oddSimStepCount % SAMPLE_RING_CAPACITY] =
          simStepMs / ticksExecuted;
        this.oddSimStepCount += 1;
      } else {
        this.evenInterpRing[this.evenInterpCount % SAMPLE_RING_CAPACITY] = simStepMs;
        this.evenInterpCount += 1;
      }
    }

    // 4. Sample lock-free AudioWorklet telemetry & update Zero-GC HUD snapshot in-place
    this.audioTransport.readTelemetry(this.audioTelemetry);

    const hud = this.hudTelemetry;
    hud.fps = this.smoothedFps;
    hud.frameTimeMs = this.lastFrameTimeMs;
    hud.simTimeMs = simStepMs;
    hud.gpuEncodeMs = this.lastGpuEncodeMs;
    hud.backend = this.renderer.backend;
    hud.runtimeMode = this.hostMode;
    hud.totalEntities = sim.sim_total_entity_count();
    hud.visibleInstances = sim.sim_visible_instance_count();
    hud.activeBuckets = sim.sim_active_bucket_count();
    hud.awakeBodies = sim.sim_awake_body_count();
    hud.activeAudioVoices = this.audioTelemetry.activeVoices;
    hud.audioQuantumUs = this.audioTelemetry.quantumUs;
    hud.uploadBytesPerFrame = this.lastUploadBytes;
    hud.vramTexturesBytes = this.renderer.streamer.vramUsedBytes;

    // 5. Execute zero-copy Wasm arena sync + VAT/Hero sync + WebGPU/WebGL2 draw + Debug overlays + Tier-2 HUD pass
    if (!this.paused) {
      this.renderer.staticWorld?.updateAnimations?.(dtSeconds);
    }
    const tGpuSyncStart = performance.now();
    const animHeaderByteOffset = this.getValidAnimHeaderOffset(sim);
    const navOffsets = this.getValidNavDebugOffsets(sim);
    const debugDrawByteOffset = this.getValidDebugDrawOffset(sim);
    const tGpuEncodeStart = performance.now();
    const syncRes = this.renderer.renderFromWasm(
      sim.memory,
      sim.sim_render_header_ptr(),
      {
        syncCamera: true,
        telemetry: hud,
        ...(animHeaderByteOffset !== undefined ? { animHeaderByteOffset } : {}),
        ...(navOffsets ?? {}),
        ...(debugDrawByteOffset !== undefined
          ? { debugDrawByteOffset, debugCategoryMask: this.debugDrawMask }
          : {}),
      },
    );
    const tGpuEnd = performance.now();
    this.lastGpuSyncUs = Math.max(0, Math.round((tGpuEncodeStart - tGpuSyncStart) * 1000));
    this.lastGpuEncodeUs = Math.max(0, Math.round((tGpuEnd - tGpuEncodeStart) * 1000));
    this.lastGpuEncodeMs = tGpuEnd - tGpuEncodeStart;
    this.lastUploadBytes = syncRes.uploadedBytes;
    this.lastCameraPos[0] = syncRes.cameraPosition[0];
    this.lastCameraPos[1] = syncRes.cameraPosition[1];
    this.lastCameraPos[2] = syncRes.cameraPosition[2];
    this.lastCameraQuat[0] = syncRes.cameraQuat[0];
    this.lastCameraQuat[1] = syncRes.cameraQuat[1];
    this.lastCameraQuat[2] = syncRes.cameraQuat[2];
    this.lastCameraQuat[3] = syncRes.cameraQuat[3];
    this.renderedFrameCount += 1;

    // 6. Optional <=30 Hz UI state & <=15 Hz Nav/AI snapshot emissions (Mode A worker bridge / host callbacks)
    if (this.options.onUiStateSnapshot || this.options.onNavSnapshot || this.options.onAiSnapshot) {
      const nowMs = performance.now();
      if (
        this.options.onUiStateSnapshot &&
        (this.lastUiEmitMs < 0 || nowMs - this.lastUiEmitMs >= 33.3)
      ) {
        this.lastUiEmitMs = nowMs;
        this.readUiStateInto(this.uiStateScratch);
        this.options.onUiStateSnapshot(new Float32Array(this.uiStateScratch));
      }
      if (
        this.options.onNavSnapshot &&
        (this.lastNavEmitMs < 0 || nowMs - this.lastNavEmitMs >= 66.7)
      ) {
        this.lastNavEmitMs = nowMs;
        const navSnap = this.getNavSnapshot();
        if (navSnap.info !== null || navSnap.stats !== null) {
          this.options.onNavSnapshot(navSnap);
        }
      }
      if (
        this.options.onAiSnapshot &&
        (this.lastAiEmitMs < 0 || nowMs - this.lastAiEmitMs >= 66.7)
      ) {
        this.lastAiEmitMs = nowMs;
        const aiSnap = this.getAiSnapshot();
        if (aiSnap.info !== null || aiSnap.stats !== null) {
          this.options.onAiSnapshot(aiSnap);
        }
      }
    }
  }

  public setCollisionDebug(enabled: boolean): void {
    if (enabled && this.simExports && this.renderer.collisionDebug.lineSegmentCount === 0) {
      const count = this.simExports.sim_static_collider_count();
      if (count > 0) {
        this.renderer.collisionDebug.buildFromWasmBoxes(
          this.simExports.memory,
          this.simExports.sim_static_collider_ptr(),
          count,
          8,
        );
      }
    }
    this.renderer.setCollisionDebug(enabled);
  }

  public setNavDebug(config: boolean | NavDebugLayerOptions): void {
    if (typeof config !== 'boolean') {
      if (config.slot !== undefined) {
        this.navDebugSlot = Math.max(0, Math.min(3, config.slot | 0));
      }
      if (config.layer !== undefined) {
        this.navDebugLayer = Math.max(
          NavDebugLayer.Cost,
          Math.min(NavDebugLayer.Overlay, config.layer | 0),
        );
      }
    }
    this.renderer.setNavDebug(config);
  }

  public setDebugDraw(enabled: boolean, categoryMask?: number): void {
    if (categoryMask !== undefined) {
      this.debugDrawMask = categoryMask >>> 0;
    }
    this.renderer.setDebugDraw(enabled, categoryMask);
  }

  public readUiStateInto(out: Float32Array = new Float32Array(GAME_UI_SLOTS)): Float32Array {
    if (
      this.gameContext &&
      this.options.gameHost?.readUiState?.(this.gameContext, out) === true
    ) {
      return out;
    }
    const sim = this.simExports;
    if (!sim) return out;
    let uiPtr = typeof sim.sim_ui_state_ptr === 'function' ? sim.sim_ui_state_ptr() : 0;
    if (uiPtr === 0) {
      uiPtr = this.featureTable.get(SimFeatureId.Game)?.ptr ?? 0;
    }
    if (uiPtr > 0 && uiPtr + GAME_UI_SLOTS * 4 <= sim.memory.buffer.byteLength) {
      out.set(new Float32Array(sim.memory.buffer, uiPtr, GAME_UI_SLOTS));
    }
    return out;
  }

  private readAiBudgetAt(dv: DataView, budgetOff: number): EngineAiBudgetSnapshot {
    const pOff = budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.lodPeriodTicks;
    return {
      qualityTier: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.qualityTier, true),
      losRaysPerTick: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.losRaysPerTick, true),
      aiThinkPerTick: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.aiThinkPerTick, true),
      astarExpansionsPerTick: dv.getUint32(
        budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.astarExpansionsPerTick,
        true,
      ),
      navSliceCells: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.navSliceCells, true),
      avoidMaxNear: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.avoidMaxNear, true),
      avoidKCand: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.avoidKCand, true),
      maxAgents: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.maxAgents, true),
      noiseEventsPerTick: dv.getUint32(
        budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.noiseEventsPerTick,
        true,
      ),
      attackTokens: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.attackTokens, true),
      lodFullRadiusM: dv.getFloat32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.lodFullRadiusM, true),
      lodReducedRadiusM: dv.getFloat32(
        budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.lodReducedRadiusM,
        true,
      ),
      lodCrowdRadiusM: dv.getFloat32(
        budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.lodCrowdRadiusM,
        true,
      ),
      lodPeriodTicks: [
        dv.getUint8(pOff),
        dv.getUint8(pOff + 1),
        dv.getUint8(pOff + 2),
        dv.getUint8(pOff + 3),
      ],
      debugMask: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.debugMask, true),
    };
  }

  private readAiStatsAt(dv: DataView, statsOff: number): EngineAiStatsSnapshot {
    const lOff = statsOff + AI_STATS_BYTE_OFFSETS.lodCounts;
    return {
      activeAgents: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.activeAgents, true),
      targetableEntities: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.targetableEntities, true),
      thinksThisTick: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.thinksThisTick, true),
      losRaysThisTick: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.losRaysThisTick, true),
      noiseEventsThisTick: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.noiseEventsThisTick, true),
      astarExpansionsThisTick: dv.getUint32(
        statsOff + AI_STATS_BYTE_OFFSETS.astarExpansionsThisTick,
        true,
      ),
      attackTokensActive: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.attackTokensActive, true),
      tick: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.tick, true),
      lodCounts: [
        dv.getUint32(lOff, true),
        dv.getUint32(lOff + 4, true),
        dv.getUint32(lOff + 8, true),
        dv.getUint32(lOff + 12, true),
      ],
      flightRecordCursor: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.flightRecordCursor, true),
      debugPrimitivesWritten: dv.getUint32(
        statsOff + AI_STATS_BYTE_OFFSETS.debugPrimitivesWritten,
        true,
      ),
      thinksDeferred: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.thinksDeferred, true),
    };
  }

  private resolveAiInfoPtr(sim: SimWasmExports): number {
    const directPtr = typeof sim.sim_ai_info_ptr === 'function' ? sim.sim_ai_info_ptr() >>> 0 : 0;
    if (directPtr > 0) return directPtr;
    return this.featureTable.get(SimFeatureId.Ai)?.ptr ?? 0;
  }

  public readAiInfo(): EngineAiInfoSnapshot | null {
    const sim = this.simExports;
    if (!sim) return null;
    const ptr = this.resolveAiInfoPtr(sim);
    const memBuf = sim.memory.buffer;
    if (ptr <= 0 || ptr + AI_INFO_BYTES > memBuf.byteLength) return null;
    const dv = this.getMemoryDataView(memBuf);
    const magic = dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.magic, true);
    const version = dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.version, true);
    if (magic !== AI_INFO_MAGIC || version !== AI_ABI_VERSION) return null;
    return {
      magic,
      version,
      flags: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.flags, true),
      agentCapacity: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.agentCapacity, true),
      factionCount: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.factionCount, true),
      archetypeCount: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.archetypeCount, true),
      debugMask: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.debugMask, true),
      flightRecordCapacity: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.flightRecordCapacity, true),
      budget: this.readAiBudgetAt(dv, ptr + AI_INFO_BYTE_OFFSETS.budget),
      stats: this.readAiStatsAt(dv, ptr + AI_INFO_BYTE_OFFSETS.stats),
    };
  }

  public readAiStats(): EngineAiStatsSnapshot | null {
    const sim = this.simExports;
    if (!sim) return null;
    const memBuf = sim.memory.buffer;
    const directStatsPtr =
      typeof sim.sim_ai_stats_ptr === 'function' ? sim.sim_ai_stats_ptr() >>> 0 : 0;
    if (directStatsPtr > 0 && directStatsPtr + AI_STATS_BYTES <= memBuf.byteLength) {
      return this.readAiStatsAt(this.getMemoryDataView(memBuf), directStatsPtr);
    }
    const info = this.readAiInfo();
    return info ? info.stats : null;
  }

  public readFlightRecords(out: EngineAiFlightRecord[] = []): EngineAiFlightRecord[] {
    out.length = 0;
    const sim = this.simExports;
    if (!sim) return out;
    const memBuf = sim.memory.buffer;
    const aiInfo = this.readAiInfo();
    const aiStats = aiInfo?.stats ?? this.readAiStats();

    let ringPtr = typeof sim.sim_ai_flight_ptr === 'function' ? sim.sim_ai_flight_ptr() >>> 0 : 0;
    let ringCap = Math.min(
      aiInfo && aiInfo.flightRecordCapacity > 0
        ? aiInfo.flightRecordCapacity
        : AI_FLIGHT_RECORD_CAPACITY,
      AI_FLIGHT_RECORD_CAPACITY,
    );

    if (ringPtr === 0) {
      const feature = this.featureTable.get(SimFeatureId.Ai);
      if (
        feature &&
        feature.ptr > 0 &&
        feature.len >= AI_INFO_BYTES + AI_FLIGHT_RECORD_BYTES
      ) {
        ringPtr = feature.ptr + AI_INFO_BYTES;
        ringCap = Math.min(
          ringCap,
          Math.floor((feature.len - AI_INFO_BYTES) / AI_FLIGHT_RECORD_BYTES),
        );
      }
    }

    if (ringPtr <= 0 || ringCap <= 0 || ringPtr + ringCap * AI_FLIGHT_RECORD_BYTES > memBuf.byteLength) {
      return out;
    }

    const dv = this.getMemoryDataView(memBuf);
    const cursor = aiStats ? aiStats.flightRecordCursor >>> 0 : ringCap;
    const validCount = Math.min(cursor, ringCap);
    const startIdx = cursor - validCount;

    for (let i = 0; i < validCount; i++) {
      const slot = (startIdx + i) % ringCap;
      const off = ringPtr + slot * AI_FLIGHT_RECORD_BYTES;
      const kind = dv.getUint8(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.kind);
      if (kind === AiFlightRecordKind.None) continue;
      const posOff = off + AI_FLIGHT_RECORD_BYTE_OFFSETS.pos;
      out.push({
        tick: dv.getUint32(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.tick, true),
        entity: dv.getUint32(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.entity, true),
        kind,
        brainKind: dv.getUint8(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.brainKind),
        fromState: dv.getUint8(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.fromState),
        toState: dv.getUint8(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.toState),
        target: dv.getUint32(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.target, true),
        pos: [
          dv.getFloat32(posOff, true),
          dv.getFloat32(posOff + 4, true),
          dv.getFloat32(posOff + 8, true),
        ],
        value: dv.getFloat32(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.value, true),
      });
    }
    return out;
  }

  public getAiSnapshot(): EngineAiSnapshot {
    const info = this.readAiInfo();
    const stats = info?.stats ?? this.readAiStats();
    const flightRecords = stats !== null ? this.readFlightRecords() : [];
    return { info, stats, flightRecords };
  }

  public getAiApi(): EngineAiBridgeApi {
    return {
      readInfo: () => this.readAiInfo(),
      readStats: () => this.readAiStats(),
      readFlightRecords: (out) => this.readFlightRecords(out),
    };
  }

  public getNavSnapshot(): EngineNavSnapshot {
    const nav = this.getNavApi();
    return {
      info: nav.readInfo(),
      stats: nav.readStats(),
    };
  }

  public getGameBridgeApi(): EngineGameBridgeApi {
    return {
      sim: this.simExports,
      abiVersion: this.abiVersion,
      features: this.featureTable,
      readUiState: (out) => this.readUiStateInto(out),
      readAiInfo: () => this.readAiInfo(),
      readAiStats: () => this.readAiStats(),
      readFlightRecords: (out) => this.readFlightRecords(out),
      readSliceState: (): EngineSliceStateSnapshot | null => {
        const sim = this.simExports;
        if (!sim || typeof sim.sim_slice_state_ptr !== 'function') return null;
        const ptr = sim.sim_slice_state_ptr();
        if (ptr <= 0 || ptr + SLICE_STATE_HEADER_BYTES > sim.memory.buffer.byteLength) {
          return null;
        }
        const u32 = new Uint32Array(sim.memory.buffer, ptr, SLICE_STATE_HEADER_BYTES >>> 2);
        const f32 = new Float32Array(sim.memory.buffer, ptr, SLICE_STATE_HEADER_BYTES >>> 2);
        const magic = u32[SLICE_STATE_HEADER_BYTE_OFFSETS.magic >>> 2] ?? 0;
        if (magic !== SLICE_STATE_MAGIC) return null;
        return {
          magic,
          tick: u32[SLICE_STATE_HEADER_BYTE_OFFSETS.tick >>> 2] ?? 0,
          phase: u32[SLICE_STATE_HEADER_BYTE_OFFSETS.phase >>> 2] ?? 0,
          hp: f32[SLICE_STATE_HEADER_BYTE_OFFSETS.hp >>> 2] ?? 0,
          hpMax: f32[SLICE_STATE_HEADER_BYTE_OFFSETS.hpMax >>> 2] ?? 0,
          score: u32[SLICE_STATE_HEADER_BYTE_OFFSETS.score >>> 2] ?? 0,
          kills: u32[SLICE_STATE_HEADER_BYTE_OFFSETS.kills >>> 2] ?? 0,
          bulletsAlive: u32[SLICE_STATE_HEADER_BYTE_OFFSETS.bulletsAlive >>> 2] ?? 0,
          wave: u32[SLICE_STATE_HEADER_BYTE_OFFSETS.wave >>> 2] ?? 0,
          bossHp: f32[SLICE_STATE_HEADER_BYTE_OFFSETS.bossHp >>> 2] ?? 0,
          bossHpMax: f32[SLICE_STATE_HEADER_BYTE_OFFSETS.bossHpMax >>> 2] ?? 0,
          pulseCdS: f32[SLICE_STATE_HEADER_BYTE_OFFSETS.pulseCdS >>> 2] ?? 0,
          dashCdS: f32[SLICE_STATE_HEADER_BYTE_OFFSETS.dashCdS >>> 2] ?? 0,
          doorProgress: f32[SLICE_STATE_HEADER_BYTE_OFFSETS.doorProgress >>> 2] ?? 0,
          flags: u32[SLICE_STATE_HEADER_BYTE_OFFSETS.flags >>> 2] ?? 0,
          enemiesAlive: u32[SLICE_STATE_HEADER_BYTE_OFFSETS.enemiesAlive >>> 2] ?? 0,
        };
      },
    };
  }

  public getNavApi(): EngineNavApi {
    return {
      configure: (originX, originZ, cellM, w, h) =>
        this.simExports?.sim_nav_configure?.(originX, originZ, cellM, w, h) ?? 0,
      setGoal: (x, z, slot = 0, flags = 0) =>
        this.simExports?.sim_nav_set_goal?.(slot, x, z, flags) ?? 0,
      addGoal: (slot, x, z) =>
        this.simExports?.sim_nav_goal_add?.(slot, x, z) ?? 0,
      releaseGoal: (slot) => {
        this.simExports?.sim_nav_release?.(slot);
      },
      stampCircle: (cx, cz, r, cost, id): number => {
        let stampId: number;
        if (id !== undefined) {
          stampId = id >>> 0;
        } else {
          const seq = this.nextNavStampId;
          this.nextNavStampId = seq >= 0x3fff_ffff ? 1 : seq + 1;
          stampId = (CORE_STAMP_ID_NAMESPACE | seq) >>> 0;
        }
        this.simExports?.sim_nav_stamp_circle?.(stampId, cx, cz, r, cost);
        return stampId;
      },
      unstamp: (id) => {
        this.simExports?.sim_nav_unstamp?.(id);
      },
      setAvoidance: (enabled, nearRadius = 38, maxAgents = 4096) => {
        this.simExports?.sim_nav_set_avoidance?.(
          nearRadius,
          enabled ? maxAgents : 0,
          enabled ? 1 : 0,
        );
      },
      readInfo: (): NavInfoSnapshot | null => {
        const sim = this.simExports;
        if (!sim) return null;
        const ptr =
          (typeof sim.sim_nav_info_ptr === 'function' ? sim.sim_nav_info_ptr() >>> 0 : 0) ||
          (this.featureTable.get(SimFeatureId.Nav)?.ptr ?? 0);
        if (ptr <= 0 || ptr + NAV_INFO_BYTES > sim.memory.buffer.byteLength) return null;
        const dv = this.getMemoryDataView(sim.memory.buffer);
        const magic = dv.getUint32(ptr + NAV_INFO_BYTE_OFFSETS.magic, true);
        const version = dv.getUint32(ptr + NAV_INFO_BYTE_OFFSETS.version, true);
        if (magic !== NAV_INFO_MAGIC || version !== GERRY_ABI_VERSION) return null;
        return {
          width: dv.getUint32(ptr + NAV_INFO_BYTE_OFFSETS.w, true),
          height: dv.getUint32(ptr + NAV_INFO_BYTE_OFFSETS.h, true),
          cellMeters: dv.getFloat32(ptr + NAV_INFO_BYTE_OFFSETS.cellM, true),
          originX: dv.getFloat32(ptr + NAV_INFO_BYTE_OFFSETS.originX, true),
          originZ: dv.getFloat32(ptr + NAV_INFO_BYTE_OFFSETS.originZ, true),
          slotsLive: dv.getUint32(ptr + NAV_INFO_BYTE_OFFSETS.slotsLive, true),
          flags: dv.getUint32(ptr + NAV_INFO_BYTE_OFFSETS.flags, true),
          version,
          gridHashLo: dv.getUint32(ptr + NAV_INFO_BYTE_OFFSETS.gridHashLo, true),
          gridHashHi: dv.getUint32(ptr + NAV_INFO_BYTE_OFFSETS.gridHashHi, true),
        };
      },
      readStats: (): EngineNavStatsSnapshot | null => {
        const sim = this.simExports;
        if (!sim || typeof sim.sim_nav_stats_ptr !== 'function') return null;
        const ptr = sim.sim_nav_stats_ptr() >>> 0;
        if (ptr <= 0 || ptr + NAV_STATS_BYTES > sim.memory.buffer.byteLength) return null;
        const dv = this.getMemoryDataView(sim.memory.buffer);
        const slicesBase = ptr + NAV_STATS_BYTE_OFFSETS.slicesPending;
        const slicesPendingAll: readonly [number, number, number, number] = [
          dv.getUint32(slicesBase, true),
          dv.getUint32(slicesBase + 4, true),
          dv.getUint32(slicesBase + 8, true),
          dv.getUint32(slicesBase + 12, true),
        ];
        return {
          cellsExpanded: dv.getUint32(ptr + NAV_STATS_BYTE_OFFSETS.cellsExpanded, true),
          flowCells: dv.getUint32(ptr + NAV_STATS_BYTE_OFFSETS.flowCells, true),
          slicesPending: slicesPendingAll[0],
          slicesPendingAll,
          nearAgents: dv.getUint32(ptr + NAV_STATS_BYTE_OFFSETS.nearAgents, true),
          hashCandidates: dv.getUint32(ptr + NAV_STATS_BYTE_OFFSETS.hashCandidates, true),
          arenaPeakBytes: dv.getUint32(ptr + NAV_STATS_BYTE_OFFSETS.arenaPeakBytes, true),
          tick: dv.getUint32(ptr + NAV_STATS_BYTE_OFFSETS.tick, true),
          ringOverflowDropped: dv.getUint32(
            ptr + NAV_STATS_EXT_BYTE_OFFSETS.ringOverflowDropped,
            true,
          ),
          cmdQueueDropped: dv.getUint32(ptr + NAV_STATS_EXT_BYTE_OFFSETS.cmdQueueDropped, true),
        };
      },
    };
  }

  public setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      this.needsStaticRenderWhilePaused = true;
    } else {
      this.needsStaticRenderWhilePaused = false;
      this.needsPausedFrustumRecull = false;
      this.lastFrameTimestampMs = null;
    }
    this.ensureLoopScheduled();
  }

  public setVisibilityHidden(hidden: boolean): void {
    this.hidden = hidden;
    if (!hidden) {
      this.lastFrameTimestampMs = null;
      if (this.paused) {
        this.needsStaticRenderWhilePaused = true;
      }
      this.ensureLoopScheduled();
    }
  }

  /** Sole-producer audio bus gain dispatch (preserves SPSC single-writer invariant). */
  public setBusGain(busId: number, linearGain: number): void {
    const words = this.audioEncoder.encodeSetBusGain(busId, linearGain);
    this.audioTransport.enqueuePacketWords(words, 0);
    const tick = this.simExports ? this.simExports.sim_tick_count() : 0;
    this.audioTransport.flush(tick);
  }

  public resize(width: number, height: number, pixelRatio = 1): void {
    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);
    if (!this.renderer.isInitialized || !this.simExports) {
      this.pendingResize = { width: safeW, height: safeH, pixelRatio };
    }
    this.renderer.resize(safeW, safeH, pixelRatio);
    this.syncCameraProjectionToWasm(safeW, safeH);
    if (this.paused) {
      if (this.simExports) {
        this.needsPausedFrustumRecull = true;
      }
      this.needsStaticRenderWhilePaused = true;
      this.ensureLoopScheduled();
    }
  }

  public getMetricsSnapshot(): EngineRuntimeMetrics {
    const sim = this.simExports;
    this.audioTransport.readTelemetry(this.audioTelemetry);
    const simHeapUsedBytes =
      sim && typeof sim.sim_heap_used_bytes === 'function'
        ? sim.sim_heap_used_bytes() >>> 0
        : 0;
    if (sim && typeof sim.sim_voice_occlusion === 'function') {
      const sampled = sim.sim_voice_occlusion(this.lastVoiceProbeId);
      if (Number.isFinite(sampled)) {
        this.lastVoiceOcclusion = sampled;
      }
    }
    return {
      fps: this.smoothedFps,
      frameTimeMs: this.lastFrameTimeMs,
      simStepMs: this.lastSimStepMs,
      gpuEncodeMs: this.lastGpuEncodeMs,
      inputDrainUs: this.lastInputDrainUs,
      gameplayUs: this.lastGameplayUs,
      simStepUs: this.lastSimStepUs,
      audioFlushUs: this.lastAudioFlushUs,
      gpuSyncUs: this.lastGpuSyncUs,
      gpuEncodeUs: this.lastGpuEncodeUs,
      p50SimStepMs: computePercentileFromRing(this.oddSimStepRing, this.oddSimStepCount, 0.5),
      p95SimStepMs: computePercentileFromRing(this.oddSimStepRing, this.oddSimStepCount, 0.95),
      oddTickSampleCount: this.oddSimStepCount,
      evenInterpSampleCount: this.evenInterpCount,
      p95EvenInterpMs: computePercentileFromRing(this.evenInterpRing, this.evenInterpCount, 0.95),
      frameIndex: this.renderedFrameCount,
      simTickCount: sim ? sim.sim_tick_count() : 0,
      totalEntities: sim ? sim.sim_total_entity_count() : 0,
      visibleInstances: sim ? sim.sim_visible_instance_count() : 0,
      activeBuckets: sim ? sim.sim_active_bucket_count() : 0,
      awakeBodies: sim ? sim.sim_awake_body_count() : 0,
      frameArenaUsedBytes: sim ? sim.sim_frame_arena_used_bytes() : 0,
      simHeapUsedBytes,
      lastAcousticRaysCast: sim ? sim.sim_last_acoustic_rays_cast() : 0,
      lastVoiceOcclusion: this.lastVoiceOcclusion,
      wasmMemoryBytes: sim ? sim.memory.buffer.byteLength : 0,
      memoryGrowCount: this.memoryGrowCount,
      emittedAudioPacketsTotal: this.emittedAudioPacketsTotal,
      activeAudioVoices: this.audioTelemetry.activeVoices,
      audioQuantumUs: this.audioTelemetry.quantumUs,
      audioUnderruns: this.audioTelemetry.underrunCount,
      uploadBytesPerFrame: this.lastUploadBytes,
      vramTexturesBytes: this.renderer.streamer.vramUsedBytes,
      cameraPosition: [...this.lastCameraPos],
      cameraQuat: [...this.lastCameraQuat],
      backend: this.renderer.backend,
      simdTier: this.simdTier,
      hostMode: this.hostMode,
      paused: this.paused,
    };
  }

  public getRenderer(): EngineRenderer {
    return this.renderer;
  }

  public setDynamicLights(lights: readonly DynamicLightDesc[]): void {
    this.renderer.setDynamicLights(lights);
  }

  public setProjectedDecals(decals: readonly ProjectedDecalDesc[]): void {
    this.renderer.setProjectedDecals(decals);
  }

  public setGtaoEnabled(enabled: boolean): Promise<void> {
    return this.renderer.setGtaoEnabled(enabled);
  }

  public readWorldStateHash(): string {
    const sim = this.simExports;
    if (
      !sim ||
      typeof sim.sim_state_hash_lo !== 'function' ||
      typeof sim.sim_state_hash_hi !== 'function'
    ) {
      return '0x0000000000000000';
    }
    const hi = (sim.sim_state_hash_hi() >>> 0).toString(16).padStart(8, '0');
    const lo = (sim.sim_state_hash_lo() >>> 0).toString(16).padStart(8, '0');
    return `0x${hi}${lo}`;
  }

  public registerDecalAtlas(atlas: DecalAtlasConfig): void {
    this.renderer.registerDecalAtlas(atlas);
  }

  public addStaticWorldChunk(
    source: THREE.Object3D | GLTF,
    options?: StaticWorldChunkOptions,
  ): StaticWorldChunkHandle {
    return this.renderer.addStaticWorldChunk(source, options);
  }

  public loadStaticWorldChunk(
    url: string,
    options?: StaticWorldChunkOptions,
  ): Promise<StaticWorldChunkHandle> {
    return this.renderer.loadStaticWorldChunk(url, options);
  }

  public readVoiceOcclusion(voiceId: number): number {
    const id = voiceId >>> 0;
    this.lastVoiceProbeId = id;
    const sim = this.simExports;
    if (!sim || typeof sim.sim_voice_occlusion !== 'function') {
      return 0;
    }
    const occ = sim.sim_voice_occlusion(id);
    const safe = Number.isFinite(occ) ? occ : 0;
    this.lastVoiceOcclusion = safe;
    return safe;
  }

  public readEntityPoses(entityIds: readonly number[]): EngineEntityPoseRecord[] {
    const sim = this.simExports;
    const out: EngineEntityPoseRecord[] = [];
    if (
      !sim ||
      typeof sim.sim_entity_pose !== 'function' ||
      typeof sim.sim_scratch_ptr !== 'function'
    ) {
      for (let i = 0; i < entityIds.length; i++) {
        out.push({
          entity: entityIds[i]! >>> 0,
          alive: false,
          x: 0,
          y: 0,
          z: 0,
          qx: 0,
          qy: 0,
          qz: 0,
          qw: 1,
        });
      }
      return out;
    }
    const scratchPtr = sim.sim_scratch_ptr() >>> 0;
    const dv = scratchPtr > 0 ? this.getMemoryDataView(sim.memory.buffer) : null;
    for (let i = 0; i < entityIds.length; i++) {
      const id = entityIds[i]! >>> 0;
      const ok = dv !== null ? sim.sim_entity_pose(id, scratchPtr) !== 0 : false;
      if (!ok || dv === null) {
        out.push({
          entity: id,
          alive: false,
          x: 0,
          y: 0,
          z: 0,
          qx: 0,
          qy: 0,
          qz: 0,
          qw: 1,
        });
      } else {
        out.push({
          entity: id,
          alive: true,
          x: dv.getFloat32(scratchPtr, true),
          y: dv.getFloat32(scratchPtr + 4, true),
          z: dv.getFloat32(scratchPtr + 8, true),
          qx: dv.getFloat32(scratchPtr + 12, true),
          qy: dv.getFloat32(scratchPtr + 16, true),
          qz: dv.getFloat32(scratchPtr + 20, true),
          qw: dv.getFloat32(scratchPtr + 24, true),
        });
      }
    }
    return out;
  }

  /**
   * Exercises the real CSP-safe KTX2 (`CspSafeKTX2Loader` + `basis-transcoder.worker.ts`)
   * and embedded-image GLB (`GLTFLoader` + `registerCspSafeGlbImagePlugin`) streaming paths
   * on the active renderer backend without leaking temporary GLTF GPU resources.
   */
  public async probeAssetStreaming(
    req: AssetStreamingProbeRequest,
  ): Promise<AssetStreamingProbeResult> {
    let ktx2Result: AssetStreamingProbeResult['ktx2'];
    let glbResult: AssetStreamingProbeResult['glb'];

    if (req.ktx2Bytes || req.ktx2Url) {
      const key = req.ktx2Key ?? req.ktx2Url ?? '__probe_ktx2__';
      const tex = req.ktx2Bytes
        ? await this.renderer.streamer.parseKtx2Buffer(key, req.ktx2Bytes)
        : await this.renderer.streamer.enqueueKtx2Stream({
            key,
            url: req.ktx2Url!,
            boundingRadius: 1,
            distanceSq: 1,
          });
      const img = tex.image as { width?: number; height?: number } | undefined;
      const mipmaps = (tex as { mipmaps?: Array<{ width?: number; height?: number }> }).mipmaps;
      const mip0 = Array.isArray(mipmaps) ? mipmaps[0] : undefined;
      ktx2Result = {
        width: img?.width ?? mip0?.width ?? 0,
        height: img?.height ?? mip0?.height ?? 0,
        format: Number(tex.format),
        mipLevels: Array.isArray(mipmaps) ? mipmaps.length : 0,
        streamedVramBytes: this.renderer.streamer.streamedVramBytes,
      };
    }

    if (req.glbBytes || req.glbUrl) {
      const gltf = req.glbBytes
        ? await this.renderer.streamer.parseGltf(req.glbBytes, '', { cache: false })
        : await this.renderer.streamer.loadGltf(req.glbUrl!, { cache: false });
      let meshCount = 0;
      let textureWidth = 0;
      let textureHeight = 0;
      let hasImageBitmap = false;
      const disposedTextures = new Set<object>();

      gltf.scene?.traverse((obj) => {
        const mesh = obj as {
          isMesh?: boolean;
          geometry?: { dispose?: () => void };
          material?: unknown;
        };
        if (mesh.isMesh) {
          meshCount += 1;
        }
        const mats = Array.isArray(mesh.material)
          ? mesh.material
          : mesh.material
            ? [mesh.material]
            : [];
        for (const mat of mats) {
          if (!mat || typeof mat !== 'object') continue;
          const rec = mat as Record<string, unknown>;
          const primaryMap = rec.map as
            | { image?: { width?: number; height?: number } }
            | undefined;
          if (textureWidth === 0 && primaryMap?.image) {
            textureWidth = primaryMap.image.width ?? 0;
            textureHeight = primaryMap.image.height ?? 0;
            hasImageBitmap =
              typeof ImageBitmap !== 'undefined' && primaryMap.image instanceof ImageBitmap;
          }
          for (const val of Object.values(rec)) {
            if (val && typeof val === 'object' && (val as { isTexture?: boolean }).isTexture) {
              if (!disposedTextures.has(val)) {
                disposedTextures.add(val);
                const texObj = val as {
                  image?: { close?: () => void };
                  dispose?: () => void;
                };
                texObj.dispose?.();
                if (typeof texObj.image?.close === 'function') {
                  texObj.image.close();
                }
              }
            }
          }
          (mat as { dispose?: () => void }).dispose?.();
        }
        mesh.geometry?.dispose?.();
      });

      glbResult = {
        meshCount,
        textureWidth,
        textureHeight,
        hasImageBitmap,
      };
    }

    return {
      loadersInitialized: this.renderer.streamer.isLoadersInitialized,
      ...(ktx2Result ? { ktx2: ktx2Result } : {}),
      ...(glbResult ? { glb: glbResult } : {}),
    };
  }

  public async dispose(): Promise<void> {
    this.stopLoop();
    await this.options.gameHost?.dispose?.();
    this.gameContext = null;
    await this.renderer.dispose();
    this.simExports = null;
  }

  private refreshFeatureTable(simExports: SimWasmExports): void {
    this.featureTable.clear();
    if (
      typeof simExports.sim_feature_table_ptr !== 'function' ||
      typeof simExports.sim_feature_table_len !== 'function'
    ) {
      return;
    }
    const tablePtr = simExports.sim_feature_table_ptr() >>> 0;
    const tableLen = Math.min(
      SIM_FEATURE_TABLE_MAX_ENTRIES,
      simExports.sim_feature_table_len() >>> 0,
    );
    const memBuf = simExports.memory.buffer;
    if (
      tablePtr > 0 &&
      tableLen > 0 &&
      tablePtr + tableLen * SIM_FEATURE_TABLE_ENTRY_BYTES <= memBuf.byteLength
    ) {
      const dv = this.getMemoryDataView(memBuf);
      for (let i = 0; i < tableLen; i++) {
        const base = tablePtr + i * SIM_FEATURE_TABLE_ENTRY_BYTES;
        const featureId = dv.getUint32(
          base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.featureId,
          true,
        );
        const version = dv.getUint32(
          base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.version,
          true,
        );
        const ptr = dv.getUint32(base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.ptr, true);
        const len = dv.getUint32(base + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.len, true);
        this.featureTable.set(featureId, { featureId, version, ptr, len });
      }
    }
  }

  private getMemoryDataView(memBuf: ArrayBufferLike): DataView {
    if (this.cachedMagicBuffer !== memBuf || this.cachedMagicDv === null) {
      this.cachedMagicBuffer = memBuf;
      this.cachedMagicDv = new DataView(memBuf);
    }
    return this.cachedMagicDv;
  }

  private getValidAnimHeaderOffset(sim: SimWasmExports): number | undefined {
    if (typeof sim.sim_anim_header_ptr !== 'function') return undefined;
    const ptr = sim.sim_anim_header_ptr() >>> 0;
    const memBuf = sim.memory.buffer;
    if (ptr === 0 || ptr + RENDER_ANIM_HEADER_BYTES > memBuf.byteLength) {
      return undefined;
    }
    const magic = this.getMemoryDataView(memBuf).getUint32(
      ptr + RENDER_ANIM_HEADER_BYTE_OFFSETS.magic,
      true,
    );
    return magic === RENDER_ANIM_MAGIC ? ptr : undefined;
  }

  private getValidNavDebugOffsets(
    sim: SimWasmExports,
  ):
    | {
        navInfoByteOffset: number;
        navLayerByteOffset: number;
        navSlot: number;
        navLayer: number;
      }
    | undefined {
    if (typeof sim.sim_nav_debug_layer_ptr !== 'function') {
      return undefined;
    }
    const navInfoPtr =
      (typeof sim.sim_nav_info_ptr === 'function' ? sim.sim_nav_info_ptr() >>> 0 : 0) ||
      (this.featureTable.get(SimFeatureId.Nav)?.ptr ?? 0);
    const memBuf = sim.memory.buffer;
    if (navInfoPtr === 0 || navInfoPtr + NAV_INFO_BYTES > memBuf.byteLength) {
      return undefined;
    }
    const dv = this.getMemoryDataView(memBuf);
    const magic = dv.getUint32(navInfoPtr + NAV_INFO_BYTE_OFFSETS.magic, true);
    const version = dv.getUint32(navInfoPtr + NAV_INFO_BYTE_OFFSETS.version, true);
    if (magic !== NAV_INFO_MAGIC || version !== GERRY_ABI_VERSION) {
      return undefined;
    }
    const navLayerPtr = sim.sim_nav_debug_layer_ptr(this.navDebugSlot, this.navDebugLayer) >>> 0;
    if (navLayerPtr === 0 || navLayerPtr >= memBuf.byteLength) {
      return undefined;
    }
    return {
      navInfoByteOffset: navInfoPtr,
      navLayerByteOffset: navLayerPtr,
      navSlot: this.navDebugSlot,
      navLayer: this.navDebugLayer,
    };
  }

  private getValidDebugDrawOffset(sim: SimWasmExports): number | undefined {
    const ptr =
      (typeof sim.sim_debug_draw_ptr === 'function' ? sim.sim_debug_draw_ptr() >>> 0 : 0) ||
      (this.featureTable.get(SimFeatureId.DebugDraw)?.ptr ?? 0);
    const memBuf = sim.memory.buffer;
    if (ptr === 0 || ptr + DEBUG_DRAW_BUFFER_HEADER_BYTES > memBuf.byteLength) {
      return undefined;
    }
    const dv = this.getMemoryDataView(memBuf);
    const magic = dv.getUint32(
      ptr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.magic,
      true,
    );
    const version = dv.getUint32(
      ptr + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.version,
      true,
    );
    return magic === AI_DEBUG_MAGIC && version === AI_ABI_VERSION ? ptr : undefined;
  }

  private reportRuntimeError(err: unknown): void {
    const errorObj = err instanceof Error ? err : new Error(String(err));
    if (this.options.onRuntimeError) {
      this.options.onRuntimeError(errorObj);
    } else {
      console.error('[EngineRuntimeCore runtime error]', errorObj);
    }
  }

  private syncCameraProjectionToWasm(width: number, height: number): void {
    if (!this.simExports) return;
    const aspect = Math.max(0.1, width / Math.max(1, height));
    const fovRad = (this.renderer.camera.fov * Math.PI) / 180;
    this.simExports.sim_set_camera_projection(
      fovRad,
      aspect,
      this.renderer.camera.near,
      this.renderer.camera.far,
    );
  }

  private scheduleNextFrame(cb: (nowMs: number) => void): void {
    if (typeof globalThis.requestAnimationFrame === 'function') {
      this.rafHandle = globalThis.requestAnimationFrame(cb);
    } else {
      this.rafHandle = setTimeout(() => cb(performance.now()), 8) as unknown as number;
    }
  }
}
