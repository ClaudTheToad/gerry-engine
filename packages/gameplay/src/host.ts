import {
  GAME_EVENT_RANGE_AI_MAX,
  GAME_EVENT_RANGE_AI_MIN,
  GAME_EVENT_RANGE_ANIM_MAX,
  GAME_EVENT_RANGE_ANIM_MIN,
  GAME_EVENT_RANGE_SLICE_MAX,
  GAME_EVENT_RANGE_SLICE_MIN,
  GAME_UI_SLOTS,
  GcolStatus,
  GameEventKind,
} from '@gerry-engine/abi';
import {
  GAMEPAD_BUTTON_NAME_TO_INDEX,
  MOUSE_BUTTON_NAME_TO_INDEX,
} from '@gerry-engine/platform-input';
import type {
  LookDevConfig,
  LookDevPatch,
  LookPresetName,
} from '@gerry-engine/renderer-webgpu/look';
import type {
  AiQualityTierName,
  EngineGameHostContext,
  SimWasmExports,
  WorkerManifestActionMeta,
  WorkerManifestMeta,
} from '@gerry-engine/runtime';
import {
  type DisposableHandle,
  pickSurfaceAndFxMaterialFields,
  uploadManifestSounds,
} from './asset-utils';
import { GameplayAi } from './ai';
import { GameplayAudio } from './audio';
import { GameplayCamera } from './camera';
import {
  GameCommandRingEncoder,
  buildGcolBlobFromStaticBoxes,
  drainGameEvents,
  mergeStaticBoxesIntoGcol,
  writeWorldConfigAndTables,
} from './commands';
import {
  createDiagnosticState,
  type DiagnosticState,
  type GerryDiagnostic,
  type StrictMode,
} from './diagnostics';
import { GameplayInput } from './input';
import { resolveManifestTables, resolveManifestVfxCount } from './manifest';
import { GameplayScene } from './scene';
import type {
  ActionId,
  AnimMarkerEvent,
  AnimMarkerListener,
  BehaviorFactory,
  BehaviorHooks,
  GameContext,
  GameDefinition,
  GameManifest,
  GameplayEngineHost,
  GerrySceneV1,
  ShapeId,
  ShapeSpec,
  SoundId,
} from './types';
import { GameplayUi, type UiEventEmitter } from './ui';
import { GameplayVfx } from './vfx';
import { WasmMemoryViews } from './views';
import { GameplayWorld } from './world';

const FIXED_STEP_DT = 1 / 60;
const MAX_FIXED_TICKS_PER_FRAME = 3;
const DEFAULT_GAMEPLAY_BUDGET_MS = 2.5;
const DEFAULT_WARN_COOLDOWN_MS = 2000;

export interface GameplaySchedulerEntry {
  readonly name: string;
  readonly hooks: BehaviorHooks;
}

/**
 * Deterministic behavior scheduler (`start` / `update` / 0..3x `fixedUpdate` / `stop`)
 * with zero-alloc frame-time measurement (`gameplayMs`) and rate-limited over-budget warnings.
 */
export class GameplayScheduler {
  private readonly entries: GameplaySchedulerEntry[] = [];
  private accumulatorS = 0;
  private started = false;
  private lastWarnMs = -Infinity;
  private frameGameplayAccMs = 0;

  public lastGameplayMs = 0;
  public maxGameplayMs = 0;
  public overBudgetCount = 0;

  private readonly budgetMs: number;
  private readonly warnCooldownMs: number;
  private readonly onBudgetExceeded?: (ms: number, budgetMs: number) => void;

  constructor(opts?: {
    budgetMs?: number;
    warnCooldownMs?: number;
    onBudgetExceeded?: (ms: number, budgetMs: number) => void;
  }) {
    this.budgetMs = opts?.budgetMs ?? DEFAULT_GAMEPLAY_BUDGET_MS;
    this.warnCooldownMs = opts?.warnCooldownMs ?? DEFAULT_WARN_COOLDOWN_MS;
    this.onBudgetExceeded = opts?.onBudgetExceeded;
  }

  public add(name: string, hooks: BehaviorHooks): void {
    this.entries.push({ name, hooks });
    if (this.started) {
      hooks.start?.();
    }
  }

  public startAll(): void {
    if (this.started) return;
    this.started = true;
    for (let i = 0; i < this.entries.length; i++) {
      this.entries[i]!.hooks.start?.();
    }
  }

  public stepUpdate(dtSeconds: number): void {
    const t0 = performance.now();
    const clampedDt = dtSeconds > 0.1 ? 0.1 : dtSeconds < 0 ? 0 : dtSeconds;
    for (let i = 0; i < this.entries.length; i++) {
      this.entries[i]!.hooks.update?.(clampedDt);
    }
    this.frameGameplayAccMs = performance.now() - t0;
  }

  public stepFixedTick(fixedDtSeconds: number, tickIndex: number): void {
    const t0 = performance.now();
    for (let i = 0; i < this.entries.length; i++) {
      this.entries[i]!.hooks.fixedUpdate?.(fixedDtSeconds, tickIndex);
    }
    this.frameGameplayAccMs += performance.now() - t0;
  }

  public commitLockstepFrameBudget(): void {
    this.recordFrameElapsed(this.frameGameplayAccMs);
    this.frameGameplayAccMs = 0;
  }

  public stepFrame(
    dtSeconds: number,
    onBeforeFixedTick?: (tickIndex: number) => void,
  ): number {
    const t0 = performance.now();
    const clampedDt = dtSeconds > 0.1 ? 0.1 : dtSeconds < 0 ? 0 : dtSeconds;

    for (let i = 0; i < this.entries.length; i++) {
      this.entries[i]!.hooks.update?.(clampedDt);
    }

    this.accumulatorS += clampedDt;
    let ticks = 0;
    while (this.accumulatorS >= FIXED_STEP_DT && ticks < MAX_FIXED_TICKS_PER_FRAME) {
      onBeforeFixedTick?.(ticks);
      for (let i = 0; i < this.entries.length; i++) {
        this.entries[i]!.hooks.fixedUpdate?.(FIXED_STEP_DT, ticks);
      }
      this.accumulatorS -= FIXED_STEP_DT;
      ticks += 1;
    }
    if (this.accumulatorS > FIXED_STEP_DT * MAX_FIXED_TICKS_PER_FRAME) {
      this.accumulatorS = 0;
    }

    this.recordFrameElapsed(performance.now() - t0);
    return ticks;
  }

  private recordFrameElapsed(elapsed: number): void {
    this.lastGameplayMs = elapsed;
    if (elapsed > this.maxGameplayMs) {
      this.maxGameplayMs = elapsed;
    }
    if (elapsed > this.budgetMs) {
      this.overBudgetCount += 1;
      const now = performance.now();
      if (now - this.lastWarnMs >= this.warnCooldownMs) {
        this.lastWarnMs = now;
        if (this.onBudgetExceeded) {
          this.onBudgetExceeded(elapsed, this.budgetMs);
        } else {
          console.warn(
            `[@gerry-engine/gameplay] Frame gameplayMs (${elapsed.toFixed(2)}ms) exceeded budget (${this.budgetMs.toFixed(2)}ms)`,
          );
        }
      }
    }
  }

  public stopAll(): void {
    if (!this.started) return;
    this.started = false;
    for (let i = 0; i < this.entries.length; i++) {
      this.entries[i]!.hooks.stop?.();
    }
    this.accumulatorS = 0;
    this.frameGameplayAccMs = 0;
  }
}

function registerSimpleCohortMaterials(
  ctx: EngineGameHostContext,
  shapeList: ReadonlyArray<{ readonly id: number; readonly spec: ShapeSpec }>,
): void {
  const reg = ctx.renderer;
  if (!reg || typeof reg.registerCohortMaterial !== 'function') return;
  for (let i = 0; i < shapeList.length; i++) {
    const { id, spec } = shapeList[i]!;
    const matId = spec.materialId ?? id;
    const meshOrBucketId = spec.meshId ?? spec.cohortBucket ?? id;
    if (
      spec.material &&
      !spec.mesh &&
      !spec.material.albedoMapUrl &&
      !spec.material.normalMapUrl &&
      !spec.material.ormMapUrl
    ) {
      reg.registerCohortMaterial(matId, {
        name: `GameShape_${matId}`,
        color:
          typeof spec.material.color === 'number'
            ? spec.material.color
            : spec.material.materialPreset
              ? undefined
              : 0x94a3b8,
        roughness:
          spec.material.roughness ??
          (spec.material.materialPreset ? undefined : 0.45),
        metalness:
          spec.material.metalness ??
          (spec.material.materialPreset ? undefined : 0.25),
        emissive:
          typeof spec.material.emissive === 'number'
            ? spec.material.emissive
            : undefined,
        emissiveIntensity: spec.material.emissiveIntensity,
        ...pickSurfaceAndFxMaterialFields(spec.material),
        unlit: spec.material.unlit,
        castShadow: spec.material.castShadow,
        receiveShadow: spec.material.receiveShadow,
        ...(spec.kind === 'light'
          ? { unlit: true, castShadow: false, receiveShadow: false }
          : {}),
      });
    } else if (spec.kind === 'light' && !spec.mesh) {
      reg.registerCohortShadowPolicy?.(meshOrBucketId, {
        castShadow: false,
        receiveShadow: false,
      });
    }
  }
}

function requiresAsyncAssetInit<M extends GameManifest>(
  ctx: EngineGameHostContext,
  manifest: M,
  shapeList: ReadonlyArray<{ readonly spec: ShapeSpec }>,
): boolean {
  if (manifest.sounds && Object.keys(manifest.sounds).length > 0 && ctx.uploadSounds) {
    return true;
  }
  if (!ctx.headless && ctx.renderer !== null) {
    for (let i = 0; i < shapeList.length; i++) {
      const s = shapeList[i]!.spec;
      if (
        s.mesh ||
        s.material?.albedoMapUrl ||
        s.material?.normalMapUrl ||
        s.material?.ormMapUrl
      ) {
        return true;
      }
    }
  }
  if (
    ctx.sceneData &&
    typeof ctx.sceneData === 'object' &&
    (ctx.sceneData as { schema?: unknown }).schema === 'gerry.scene/1'
  ) {
    return true;
  }
  if (ctx.sceneBundleEntries) {
    return true;
  }
  if (
    ctx.sceneUrl &&
    (ctx.sceneUrl.split(/[?#]/)[0]?.toLowerCase().endsWith('.gscene.json') ||
      ctx.sceneUrl.split(/[?#]/)[0]?.toLowerCase().endsWith('.gscnb'))
  ) {
    return true;
  }
  return false;
}

export interface CreateGameplayHostOptions {
  readonly onUiEvent?: UiEventEmitter;
  readonly onAnimMarker?: AnimMarkerListener;
  readonly onBudgetExceeded?: (ms: number, budgetMs: number) => void;
  readonly strict?: StrictMode;
  readonly onDiagnostic?: (diag: GerryDiagnostic) => void;
}

export interface GameplayHostBundle<M extends GameManifest = GameManifest> {
  readonly host: GameplayEngineHost;
  readonly gameContext: GameContext<M>;
  readonly world: GameplayWorld;
  readonly ai: GameplayAi;
  readonly audio: GameplayAudio;
  readonly scene: GameplayScene;
  readonly views: WasmMemoryViews;
  readonly encoder: GameCommandRingEncoder;
  readonly uiSlots: Readonly<Record<string, number>>;
  readonly actionIds: Readonly<Record<string, ActionId>>;
  readonly soundIds: Readonly<Record<string, SoundId>>;
  readonly scheduler: GameplayScheduler;
  readonly getDiagnostics?: () => readonly GerryDiagnostic[];
}

/**
 * Adapts a declarative `defineGame()` definition to `EngineRuntimeCore`'s `EngineGameHost` lifecycle
 * cleanly across both Mode A Dedicated Workers and Mode B Main Thread execution.
 */
export function createGameplayHost<M extends GameManifest>(
  game: GameDefinition<M>,
  opts?: CreateGameplayHostOptions,
): GameplayEngineHost {
  return createGameplayHostWithInternals(game, opts).host;
}

export function createGameplayHostWithInternals<M extends GameManifest>(
  game: GameDefinition<M>,
  opts?: CreateGameplayHostOptions,
): GameplayHostBundle<M> {
  const views = new WasmMemoryViews();
  const encoder = new GameCommandRingEncoder();
  const resolved = resolveManifestTables(game.manifest);
  const bodyCap = game.manifest.world?.bodyCapacity ?? 512;

  const diagState: DiagnosticState = createDiagnosticState(opts?.strict, opts?.onDiagnostic);
  encoder.setDiagnosticState(diagState);

  const world = new GameplayWorld(encoder, views, bodyCap);
  world.setDiagnosticState(diagState);
  world.registerShapeSpecs(resolved.shapeList);
  const shapeSpecsMap = new Map<number, ShapeSpec>();
  for (let i = 0; i < resolved.shapeList.length; i++) {
    shapeSpecsMap.set((resolved.shapeList[i]!.id as number) >>> 0, resolved.shapeList[i]!.spec);
  }
  const audio = new GameplayAudio(encoder, null, 48_000, diagState);
  const input = new GameplayInput(views, 0);
  const camera = new GameplayCamera(encoder, views);
  const ui = new GameplayUi<M>(views, resolved.uiSlots, opts?.onUiEvent);
  const ai = new GameplayAi(encoder, views);
  ai.setDiagnosticState(diagState);
  ai.setAgentNavMetaCallback((entity, hasNavAi) => world.setEntityAiNav(entity, hasNavAi));
  ai.setTiledNavEnabled(Boolean(game.manifest.world?.tiledNav));
  const disposables: DisposableHandle[] = [];
  const scene = new GameplayScene({
    encoder,
    world,
    audio,
    camera,
    ai,
    shapeIds: resolved.shapeIds as Record<string, ShapeId>,
    shapeSpecs: shapeSpecsMap,
    soundIds: resolved.soundIds as Record<string, SoundId>,
    disposables,
    diagState,
  });
  const vfx = new GameplayVfx();

  const commandHandlers = new Map<string, (payload: unknown) => unknown | Promise<unknown>>();
  const queuedCmdNames: string[] = [];
  const queuedCmdPayloads: unknown[] = [];
  let queuedCmdCount = 0;

  const drainQueuedCommands = (): void => {
    if (queuedCmdCount === 0) return;
    const count = queuedCmdCount;
    queuedCmdCount = 0;
    for (let i = 0; i < count; i++) {
      const name = queuedCmdNames[i]!;
      const payload = queuedCmdPayloads[i];
      queuedCmdNames[i] = '';
      queuedCmdPayloads[i] = undefined;
      const handler = commandHandlers.get(name);
      if (handler) {
        try {
          const out = handler(payload);
          if (out && typeof (out as PromiseLike<unknown>).then === 'function') {
            void Promise.resolve(out).catch(() => {});
          }
        } catch {
          // Swallow isolated async/fire-and-forget command handler throws or route cleanly
        }
      }
    }
  };

  const buildManifestMeta = (): WorkerManifestMeta | undefined => {
    const actionsMeta: Record<string, WorkerManifestActionMeta> = {};
    let hasActions = false;
    if (game.manifest.actions) {
      hasActions = true;
      for (const [name, spec] of Object.entries(game.manifest.actions)) {
        if (!spec) continue;
        const keys = Array.isArray(spec.keys)
          ? spec.keys.filter((k): k is string => typeof k === 'string')
          : undefined;
        const mouseNums: number[] = [];
        if (spec.mouse !== undefined) {
          const list = Array.isArray(spec.mouse) ? spec.mouse : [spec.mouse];
          for (const m of list) {
            if (typeof m === 'number' && Number.isFinite(m)) {
              mouseNums.push(m | 0);
            } else if (typeof m === 'string' && m in MOUSE_BUTTON_NAME_TO_INDEX) {
              mouseNums.push(
                MOUSE_BUTTON_NAME_TO_INDEX[m as keyof typeof MOUSE_BUTTON_NAME_TO_INDEX],
              );
            }
          }
        }
        const padNums: number[] = [];
        if (spec.pad !== undefined) {
          const list = Array.isArray(spec.pad) ? spec.pad : [spec.pad];
          for (const p of list) {
            if (typeof p === 'number' && Number.isFinite(p)) {
              padNums.push(p | 0);
            } else if (typeof p === 'string' && p in GAMEPAD_BUTTON_NAME_TO_INDEX) {
              padNums.push(
                GAMEPAD_BUTTON_NAME_TO_INDEX[p as keyof typeof GAMEPAD_BUTTON_NAME_TO_INDEX],
              );
            }
          }
        }
        actionsMeta[name] = {
          ...(keys && keys.length > 0 ? { keys } : {}),
          ...(mouseNums.length > 0 ? { mouse: mouseNums } : {}),
          ...(padNums.length > 0 ? { pad: padNums } : {}),
        };
      }
    }
    const w = game.manifest.world;
    const explicitDim = w?.dim ?? (w?.preset2d ? 2 : undefined);
    const hasWorldMeta =
      explicitDim !== undefined || w?.seed !== undefined || w?.quality !== undefined;
    if (!hasActions && !hasWorldMeta) return undefined;
    return {
      ...(hasActions ? { actions: actionsMeta } : {}),
      ...(hasWorldMeta
        ? {
            world: {
              ...(explicitDim !== undefined ? { dim: explicitDim } : {}),
              ...(w?.seed !== undefined ? { seed: w.seed } : {}),
              ...(w?.quality !== undefined ? { quality: w.quality } : {}),
            },
          }
        : {}),
    };
  };

  const runtimeConfig: {
    hostMode: 'worker-sab' | 'main-fallback';
    dim: 2 | 3;
    quality: 'competitive-120hz' | 'high-60hz' | 'mobile-balanced';
    aiQuality: AiQualityTierName;
    mobilePreset: boolean;
    seed: number;
    tour: boolean;
  } = {
    hostMode: 'main-fallback',
    dim: game.manifest.world?.dim ?? (game.manifest.world?.preset2d ? 2 : 3),
    quality: 'competitive-120hz',
    aiQuality: game.manifest.world?.quality ?? 'auto',
    mobilePreset: false,
    seed: game.manifest.world?.seed ?? 1,
    tour: true,
  };

  const renderConfig: {
    enableIndirectCulling?: boolean;
    indirectCullingMinInstances?: number;
  } = {};

  const syncRuntimeConfig = (ctx: EngineGameHostContext): void => {
    runtimeConfig.hostMode = ctx.hostMode;
    runtimeConfig.dim = ctx.dim === 2 ? 2 : 3;
    runtimeConfig.quality = ctx.quality ?? 'competitive-120hz';
    const manifestQuality = game.manifest.world?.quality;
    runtimeConfig.aiQuality =
      manifestQuality !== undefined && manifestQuality !== 'auto'
        ? manifestQuality
        : runtimeConfig.quality === 'mobile-balanced'
          ? 'mobile'
          : 'auto';
    runtimeConfig.mobilePreset = runtimeConfig.quality === 'mobile-balanced';
    runtimeConfig.seed = game.manifest.world?.seed ?? ctx.seed ?? 1;
    runtimeConfig.tour = ctx.tour ?? true;
    renderConfig.enableIndirectCulling = ctx.enableIndirectCulling;
    renderConfig.indirectCullingMinInstances = ctx.indirectCullingMinInstances;
  };

  const animMarkerListeners: AnimMarkerListener[] = [];
  const scratchAnimMarker: {
    kind: number;
    flags: number;
    aux16: number;
    entity: number;
    markerOrClip: number;
    x: number;
    y: number;
    z: number;
    magnitude: number;
    tick: number;
  } = {
    kind: 0,
    flags: 0,
    aux16: 0,
    entity: 0,
    markerOrClip: 0,
    x: 0,
    y: 0,
    z: 0,
    magnitude: 0,
    tick: 0,
  };

  const time = {
    dt: 0,
    fixedDt: FIXED_STEP_DT,
    tick: 0,
    frame: 0,
    gameplayMs: 0,
  };

  const scheduler = new GameplayScheduler({
    budgetMs: game.manifest.budget?.gameplayMs,
    warnCooldownMs: game.manifest.budget?.warnCooldownMs,
    onBudgetExceeded: opts?.onBudgetExceeded,
  });

  const gameContext: GameContext<M> = {
    config: runtimeConfig,
    rendering: renderConfig,
    world,
    audio,
    input,
    camera,
    time,
    ui,
    ai,
    scene,
    vfx,
    commands: {
      on(name: string, handler: (payload: any) => any): () => void {
        commandHandlers.set(name, handler as (payload: unknown) => unknown | Promise<unknown>);
        return () => {
          if (commandHandlers.get(name) === handler) {
            commandHandlers.delete(name);
          }
        };
      },
    },
    sounds: resolved.soundIds as GameContext<M>['sounds'],
    actions: resolved.actionIds as GameContext<M>['actions'],
    shapes: resolved.shapeIds as GameContext<M>['shapes'],
    behavior(name: string, hooks: BehaviorHooks): void {
      scheduler.add(name, hooks);
    },
    use(factory: BehaviorFactory<M>): void {
      const hooks = factory(gameContext);
      scheduler.add(factory.behaviorName ?? factory.name ?? 'behavior', hooks);
    },
    onAnimMarker(fn: AnimMarkerListener): () => void {
      animMarkerListeners.push(fn);
      return () => {
        const idx = animMarkerListeners.indexOf(fn);
        if (idx >= 0) animMarkerListeners.splice(idx, 1);
      };
    },
  };

  let frameEpoch = 0;
  let boundSim: SimWasmExports | null = null;
  let setupCompleted = false;
  let preserveStartupCmds = false;

  const bindPointers = (sim: SimWasmExports): void => {
    views.refresh(sim.memory);
    world.bindSim(sim);
    audio.bindSim(sim);
    ai.bindSim(sim);
    input.bind(sim.sim_input_ptr());
    camera.bind(sim.sim_render_header_ptr());
    if (typeof sim.sim_cmd_ptr === 'function') {
      const ptr = sim.sim_cmd_ptr();
      if (ptr > 0) encoder.bind(views, ptr);
    }
    if (typeof sim.sim_ui_state_ptr === 'function') {
      const uiPtr = sim.sim_ui_state_ptr();
      if (uiPtr > 0) ui.bind(uiPtr);
    }
  };

  const dispatchAnimMarker = (
    kind: number,
    flags: number,
    aux16: number,
    a: number,
    b: number,
    x: number,
    y: number,
    z: number,
    magnitude: number,
    tick: number,
  ): void => {
    if (animMarkerListeners.length === 0 && !opts?.onAnimMarker) return;
    const ev = scratchAnimMarker;
    ev.kind = kind;
    ev.flags = flags;
    ev.aux16 = aux16;
    ev.entity = a;
    ev.markerOrClip = b;
    ev.x = x;
    ev.y = y;
    ev.z = z;
    ev.magnitude = magnitude;
    ev.tick = tick;
    const roEv: AnimMarkerEvent = ev;
    opts?.onAnimMarker?.(roEv);
    for (let i = 0; i < animMarkerListeners.length; i++) {
      animMarkerListeners[i]!(roEv);
    }
  };

  const flushEvents = (sim: SimWasmExports): void => {
    if (typeof sim.sim_event_ptr !== 'function') return;
    const evPtr = sim.sim_event_ptr();
    if (evPtr <= 0) return;
    drainGameEvents(
      views,
      evPtr,
      (kind, flags, aux16, a, b, x, y, z, magnitude, tick) => {
        if (kind === GameEventKind.CollisionStart) {
          world.emitCollisionEvent(a, b, x, y, z, magnitude);
        } else if (
          kind >= GAME_EVENT_RANGE_SLICE_MIN &&
          kind <= GAME_EVENT_RANGE_SLICE_MAX
        ) {
          ui.emit(kind, { a, b, x, y, z, magnitude, flags, aux16, tick });
        } else if (
          kind >= GAME_EVENT_RANGE_ANIM_MIN &&
          kind <= GAME_EVENT_RANGE_ANIM_MAX
        ) {
          dispatchAnimMarker(kind, flags, aux16, a, b, x, y, z, magnitude, tick);
        } else if (
          kind >= GAME_EVENT_RANGE_AI_MIN &&
          kind <= GAME_EVENT_RANGE_AI_MAX
        ) {
          ai.dispatchEvent(kind, flags, aux16, a, b, x, y, z, magnitude, tick);
        }
      },
    );
  };

  const finalizeBeforeInit = (ctx: EngineGameHostContext): void => {
    const staticBoxes = world.drainStaticBoxes();
    if (staticBoxes.length > 0) {
      const gcol =
        ctx.sceneGcolBytes && ctx.sceneGcolBytes.byteLength > 0
          ? mergeStaticBoxesIntoGcol(ctx.sceneGcolBytes, staticBoxes)
          : buildGcolBlobFromStaticBoxes(staticBoxes);
      if (ctx.setStagedSceneGcolBytes) {
        ctx.setStagedSceneGcolBytes(gcol);
      } else if (
        typeof ctx.sim.sim_scene_stage_alloc === 'function' &&
        typeof ctx.sim.sim_scene_commit === 'function'
      ) {
        const stagePtr = ctx.sim.sim_scene_stage_alloc(gcol.byteLength);
        if (stagePtr > 0) {
          views.refresh(ctx.sim.memory);
          views.u8.set(gcol, stagePtr);
          const status = ctx.sim.sim_scene_commit(gcol.byteLength);
          if (status !== GcolStatus.Ok) {
            throw new Error(`setup() addStaticBox GCOL commit failed (status=${status})`);
          }
        }
      }
    }
  };

  const prepareFrameInputAndBind = (dtSeconds: number, ctx: EngineGameHostContext): void => {
    boundSim = ctx.sim;
    world.bindContext(ctx);
    ai.bindContext(ctx);
    scene.bindContext(ctx);
    bindPointers(ctx.sim);
    flushEvents(ctx.sim);

    frameEpoch = (frameEpoch + 1) >>> 0;
    time.dt = dtSeconds;
    time.tick = ctx.sim.sim_tick_count();
    time.frame = frameEpoch;

    input.snapshotFrame();
    ai.syncTiledIfPending();
    camera.syncFromRenderHeader();
    if (preserveStartupCmds) {
      preserveStartupCmds = false;
    } else {
      encoder.beginFrame(frameEpoch, dtSeconds);
    }
    world.setCurrentTickIndex(0);
    drainQueuedCommands();
  };

  const maybePrewarmAutoVfx = (ctx: EngineGameHostContext): void => {
    if (ctx.headless || ctx.renderer === null) return;
    if (ctx.polish?.enabled === false) return;
    if (ctx.polish?.vfxPrewarm === false || game.manifest.polish?.vfxPrewarm === false) return;
    const manifestVfxUsed =
      resolveManifestVfxCount(game.manifest.vfx) > 0 ||
      game.manifest.polish?.vfxPrewarm === true;
    const sceneVfxUsed = scene.hasDeclaredVfx();
    if (!manifestVfxUsed && !sceneVfxUsed) return;
    const rendererAny = ctx.renderer as unknown as {
      getVfxStats?: () => { readonly initialized?: boolean } | null;
      getVfxSystem?: () => { prewarm?: () => boolean } | null;
    };
    if (rendererAny.getVfxStats?.()?.initialized) return;
    const alreadySeenByRuntime =
      (ctx.polish?.declaredVfxCount ?? 0) > 0 ||
      ctx.polish?.vfxPrewarm === true ||
      (ctx.sceneData &&
        typeof ctx.sceneData === 'object' &&
        (Array.isArray((ctx.sceneData as { vfx?: unknown }).vfx) ||
          Array.isArray((ctx.sceneData as { emitters?: unknown }).emitters)) &&
        ctx.sceneData === scene.data);
    if (alreadySeenByRuntime) return;
    rendererAny.getVfxSystem?.()?.prewarm?.();
  };

  const host: GameplayEngineHost = {
    getManifestMeta(): WorkerManifestMeta | undefined {
      return buildManifestMeta();
    },

    setLook(patch: LookDevPatch | LookPresetName): LookDevConfig {
      const patchObj: LookDevPatch = typeof patch === 'string' ? { preset: patch } : patch;
      scene.setLook(patchObj);
      return scene.getLook();
    },

    applyLookPreset(preset: LookPresetName): LookDevConfig {
      scene.applyLookPreset(preset);
      return scene.getLook();
    },

    getLook(): LookDevConfig {
      return scene.getLook();
    },

    enqueueCommand(name: string, payload?: unknown): void {
      queuedCmdNames[queuedCmdCount] = name;
      queuedCmdPayloads[queuedCmdCount] = payload;
      queuedCmdCount += 1;
    },

    handleRpc(name: string, payload?: unknown): unknown | Promise<unknown> {
      const handler = commandHandlers.get(name);
      if (!handler) {
        throw new Error(`No command handler registered for "${name}"`);
      }
      return handler(payload);
    },

    onBeforeInit(ctx: EngineGameHostContext): void | Promise<void> {
      boundSim = ctx.sim;
      views.refresh(ctx.sim.memory);
      syncRuntimeConfig(ctx);
      world.bindContext(ctx);
      ai.bindContext(ctx);
      scene.bindContext(ctx);
      vfx.bindContext(ctx);
      audio.bindTransport(ctx.audioTransport);
      if (ctx.audioSampleRateHz !== undefined) {
        audio.setSampleRateHz(ctx.audioSampleRateHz);
      }

      const cfgPtr =
        typeof ctx.sim.sim_config_ptr === 'function' ? ctx.sim.sim_config_ptr() : 0;
      const tblPtr =
        typeof ctx.sim.sim_build_tables_ptr === 'function'
          ? ctx.sim.sim_build_tables_ptr()
          : 0;
      writeWorldConfigAndTables(
        views,
        cfgPtr,
        tblPtr,
        game.manifest,
        resolved,
        runtimeConfig.seed,
        runtimeConfig.aiQuality,
      );

      world.setSetupPhase(true);
      if (!setupCompleted) {
        setupCompleted = true;
        world.setGameSetupPhase(true);
        ai.setGameSetupPhase(true);
        audio.setGameSetupPhase(true);
        let setupResult: void | Promise<void>;
        try {
          setupResult = game.setup(gameContext);
        } catch (err) {
          world.setGameSetupPhase(false);
          ai.setGameSetupPhase(false);
          audio.setGameSetupPhase(false);
          throw err;
        }
        if (
          setupResult &&
          typeof (setupResult as PromiseLike<void>).then === 'function'
        ) {
          return (setupResult as Promise<void>).then(
            () => {
              world.setGameSetupPhase(false);
              ai.setGameSetupPhase(false);
              audio.setGameSetupPhase(false);
              finalizeBeforeInit(ctx);
            },
            (err) => {
              world.setGameSetupPhase(false);
              ai.setGameSetupPhase(false);
              audio.setGameSetupPhase(false);
              throw err;
            },
          );
        }
        world.setGameSetupPhase(false);
        ai.setGameSetupPhase(false);
        audio.setGameSetupPhase(false);
      }
      finalizeBeforeInit(ctx);
    },

    onInit(ctx: EngineGameHostContext): void | Promise<void> {
      boundSim = ctx.sim;
      syncRuntimeConfig(ctx);
      world.bindContext(ctx);
      ai.bindContext(ctx);
      scene.bindContext(ctx);
      vfx.bindContext(ctx);
      if (ctx.audioSampleRateHz !== undefined) {
        audio.setSampleRateHz(ctx.audioSampleRateHz);
      }
      bindPointers(ctx.sim);
      encoder.beginFrame(0, 0);
      world.resetInitOutboxTracking();
      world.setSetupPhase(false);
      world.setInitPhase(true);
      scene.setBundleEntries(ctx.sceneBundleEntries, ctx.sceneUrl);

      if (!requiresAsyncAssetInit(ctx, game.manifest, resolved.shapeList)) {
        try {
          registerSimpleCohortMaterials(ctx, resolved.shapeList);
          scheduler.startAll();
          ai.syncTiledIfPending();
          preserveStartupCmds = encoder.hasPendingCommands();
          world.syncStats();
          vfx.flush(ctx, world, true);
          maybePrewarmAutoVfx(ctx);
        } finally {
          world.setInitPhase(false);
        }
        return;
      }

      return (async () => {
        try {
          const activeBundle = scene.getBundleResolver();
          if (!ctx.headless && ctx.renderer !== null) {
            const { registerManifestAssets } = await import('./assets');
            await registerManifestAssets(
              ctx,
              resolved.shapeList,
              ctx.sceneUrl,
              disposables,
              activeBundle,
            );
          }
          await uploadManifestSounds(
            ctx,
            game.manifest,
            resolved,
            ctx.sceneUrl,
            activeBundle,
          );

          const hasPrecommittedGcol = Boolean(
            ctx.sceneGcolBytes && ctx.sceneGcolBytes.byteLength > 0,
          );
          if (
            ctx.sceneData &&
            typeof ctx.sceneData === 'object' &&
            (ctx.sceneData as { schema?: unknown }).schema === 'gerry.scene/1'
          ) {
            scene.markPrecommittedBootScene(ctx.sceneUrl, hasPrecommittedGcol);
            await scene.load(ctx.sceneData as GerrySceneV1);
          } else if (
            ctx.sceneUrl &&
            (ctx.sceneUrl.split(/[?#]/)[0]?.toLowerCase().endsWith('.gscene.json') ||
              ctx.sceneUrl.split(/[?#]/)[0]?.toLowerCase().endsWith('.gscnb'))
          ) {
            scene.markPrecommittedBootScene(ctx.sceneUrl, hasPrecommittedGcol);
            await scene.load(ctx.sceneUrl);
          }

          scheduler.startAll();
          ai.syncTiledIfPending();
          preserveStartupCmds = encoder.hasPendingCommands();
          world.syncStats();
          vfx.flush(ctx, world, true);
          maybePrewarmAutoVfx(ctx);
        } finally {
          world.setInitPhase(false);
        }
      })();
    },

    onBeforeFrame(dtSeconds: number, ctx: EngineGameHostContext): void {
      prepareFrameInputAndBind(dtSeconds, ctx);
      scheduler.stepUpdate(dtSeconds);
    },

    stepFixedTick(fixedDtSeconds: number, tickIndex: number, _ctx: EngineGameHostContext): void {
      if (tickIndex > 0) {
        encoder.beginFrame(frameEpoch, fixedDtSeconds);
      }
      world.setCurrentTickIndex(tickIndex);
      scheduler.stepFixedTick(fixedDtSeconds, tickIndex);
    },

    onAfterFixedTick(_fixedDtSeconds: number, _tickIndex: number, ctx: EngineGameHostContext): void {
      views.refresh(ctx.sim.memory);
      flushEvents(ctx.sim);
      ai.syncTiledIfPending();
    },

    onAfterFrame(_dtSeconds: number, _ticksExecuted: number, ctx: EngineGameHostContext): void {
      scheduler.commitLockstepFrameBudget();
      time.gameplayMs = scheduler.lastGameplayMs;
      camera.syncFromRenderHeader();
      world.syncStats();
      vfx.flush(ctx, world);
    },

    beforeStep(dtSeconds: number, ctx: EngineGameHostContext): void {
      prepareFrameInputAndBind(dtSeconds, ctx);

      scheduler.stepFrame(dtSeconds, (tickIdx) => {
        world.setCurrentTickIndex(tickIdx);
      });

      time.gameplayMs = scheduler.lastGameplayMs;
      world.syncStats();
    },

    afterStep(_dtSeconds: number, ctx: EngineGameHostContext): void {
      views.refresh(ctx.sim.memory);
      flushEvents(ctx.sim);
      camera.syncFromRenderHeader();
      world.syncStats();
      vfx.flush(ctx, world);
    },

    readUiState(_ctx: EngineGameHostContext, outSlots: Float32Array): boolean {
      if (outSlots.length < GAME_UI_SLOTS) return false;
      return ui.copySnapshot(outSlots);
    },

    streamChunkLod(
      chunkId: string,
      lodIndex: number,
      opts?: { readonly swap?: boolean },
    ): Promise<boolean> {
      return scene.streamChunkLod(chunkId, lodIndex, opts);
    },

    dispose(): void {
      scheduler.stopAll();
      vfx.dispose();
      world.setInitPhase(false);
      world.bindContext(null);
      ai.bindContext(null);
      scene.bindContext(null);
      for (let i = disposables.length - 1; i >= 0; i--) {
        try {
          disposables[i]?.dispose?.();
        } catch {
          // Ignore disposal failures on already-freed GPU handles
        }
      }
      disposables.length = 0;
      if (boundSim) {
        world.bindSim(null);
        audio.bindSim(null);
        boundSim = null;
      }
    },
  };

  return {
    host,
    gameContext,
    world,
    ai,
    audio,
    scene,
    views,
    encoder,
    uiSlots: resolved.uiSlots,
    actionIds: resolved.actionIds,
    soundIds: resolved.soundIds,
    scheduler,
  };
}
