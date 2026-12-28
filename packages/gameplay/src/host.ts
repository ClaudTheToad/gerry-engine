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
import type {
  EngineGameHost,
  EngineGameHostContext,
  SimWasmExports,
} from '@gerry-engine/runtime';
import { GameplayAi } from './ai';
import { GameplayAudio } from './audio';
import { GameplayCamera } from './camera';
import {
  GameCommandRingEncoder,
  buildGcolBlobFromStaticBoxes,
  drainGameEvents,
  writeWorldConfigAndTables,
} from './commands';
import { GameplayInput } from './input';
import { resolveManifestTables } from './manifest';
import type {
  AnimMarkerEvent,
  AnimMarkerListener,
  BehaviorFactory,
  BehaviorHooks,
  GameContext,
  GameDefinition,
  GameManifest,
  ShapeSpec,
} from './types';
import { GameplayUi, type UiEventEmitter } from './ui';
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

    const elapsed = performance.now() - t0;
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
    return ticks;
  }

  public stopAll(): void {
    if (!this.started) return;
    this.started = false;
    for (let i = 0; i < this.entries.length; i++) {
      this.entries[i]!.hooks.stop?.();
    }
    this.accumulatorS = 0;
  }
}

function registerManifestCohortMeshes(
  ctx: EngineGameHostContext,
  shapeList: ReadonlyArray<{ readonly id: number; readonly spec: ShapeSpec }>,
): void {
  // Dynamically construct procedural cohort geometries ONLY when renderer.registerCohortGeometry exists
  const reg = ctx.renderer;
  if (!reg || typeof reg.registerCohortMaterial !== 'function') return;
  for (let i = 0; i < shapeList.length; i++) {
    const { id, spec } = shapeList[i]!;
    if (spec.material) {
      reg.registerCohortMaterial(id, {
        name: `GameShape_${id}`,
        color: spec.material.color ?? 0x94a3b8,
        roughness: spec.material.roughness ?? 0.45,
        metalness: spec.material.metalness ?? 0.25,
        emissive: spec.material.emissive,
        emissiveIntensity: spec.material.emissiveIntensity,
        ...(spec.kind === 'light'
          ? { unlit: true, castShadow: false, receiveShadow: false }
          : {}),
      });
    } else if (spec.kind === 'light') {
      reg.registerCohortShadowPolicy(id, { castShadow: false, receiveShadow: false });
    }
  }
}

export interface CreateGameplayHostOptions {
  readonly onUiEvent?: UiEventEmitter;
  readonly onAnimMarker?: AnimMarkerListener;
  readonly onBudgetExceeded?: (ms: number, budgetMs: number) => void;
}

/**
 * Adapts a declarative `defineGame()` definition to `EngineRuntimeCore`'s `EngineGameHost` lifecycle
 * cleanly across both Mode A Dedicated Workers and Mode B Main Thread execution.
 */
export function createGameplayHost<M extends GameManifest>(
  game: GameDefinition<M>,
  opts?: CreateGameplayHostOptions,
): EngineGameHost {
  const views = new WasmMemoryViews();
  const encoder = new GameCommandRingEncoder();
  const resolved = resolveManifestTables(game.manifest);
  const bodyCap = game.manifest.world?.bodyCapacity ?? 512;

  const world = new GameplayWorld(encoder, views, bodyCap);
  const audio = new GameplayAudio(encoder, null);
  const input = new GameplayInput(views, 0);
  const camera = new GameplayCamera(encoder, views);
  const ui = new GameplayUi<M>(views, resolved.uiSlots, opts?.onUiEvent);
  const ai = new GameplayAi(encoder, views);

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
    world,
    audio,
    input,
    camera,
    time,
    ui,
    ai,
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

  return {
    onBeforeInit(ctx: EngineGameHostContext): void {
      boundSim = ctx.sim;
      views.refresh(ctx.sim.memory);
      ai.bindContext(ctx);
      audio.bindTransport(ctx.audioTransport);

      const cfgPtr =
        typeof ctx.sim.sim_config_ptr === 'function' ? ctx.sim.sim_config_ptr() : 0;
      const tblPtr =
        typeof ctx.sim.sim_build_tables_ptr === 'function'
          ? ctx.sim.sim_build_tables_ptr()
          : 0;
      writeWorldConfigAndTables(views, cfgPtr, tblPtr, game.manifest, resolved);

      registerManifestCohortMeshes(ctx, resolved.shapeList);

      world.setSetupPhase(true);
      if (!setupCompleted) {
        setupCompleted = true;
        game.setup(gameContext);
      }

      // Stage and commit any static boxes defined in setup() before sim_init_configured()
      const staticBoxes = world.drainStaticBoxes();
      if (
        staticBoxes.length > 0 &&
        typeof ctx.sim.sim_scene_stage_alloc === 'function' &&
        typeof ctx.sim.sim_scene_commit === 'function'
      ) {
        const gcol = buildGcolBlobFromStaticBoxes(staticBoxes);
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
    },

    onInit(ctx: EngineGameHostContext): void {
      boundSim = ctx.sim;
      ai.bindContext(ctx);
      bindPointers(ctx.sim);
      world.setSetupPhase(false);
      scheduler.startAll();
      world.syncStats();
    },

    beforeStep(dtSeconds: number, ctx: EngineGameHostContext): void {
      boundSim = ctx.sim;
      ai.bindContext(ctx);
      bindPointers(ctx.sim);
      flushEvents(ctx.sim);

      frameEpoch = (frameEpoch + 1) >>> 0;
      time.dt = dtSeconds;
      time.tick = ctx.sim.sim_tick_count();
      time.frame = frameEpoch;

      input.snapshotFrame();
      camera.syncFromRenderHeader();
      encoder.beginFrame(frameEpoch, dtSeconds);
      world.setCurrentTickIndex(0);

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
    },

    readUiState(_ctx: EngineGameHostContext, outSlots: Float32Array): boolean {
      if (outSlots.length < GAME_UI_SLOTS) return false;
      return ui.copySnapshot(outSlots);
    },

    dispose(): void {
      scheduler.stopAll();
      ai.bindContext(null);
      if (boundSim) {
        world.bindSim(null);
        audio.bindSim(null);
        boundSim = null;
      }
    },
  };
}
