import type { GAME_UI_SLOTS } from '@gerry-engine/abi';
import type { NavDebugLayerOptions } from '@gerry-engine/renderer-webgpu';
import type {
  AiQualityTierName,
  EngineAiBridgeApi,
  EngineAiFlightRecord,
  EngineAiInfoSnapshot,
  EngineAiStatsSnapshot,
  EngineNavApi,
  EngineNavSnapshot,
  EngineAiSnapshot,
} from '@gerry-engine/runtime';

declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

/** Generation-checked handle: `(gen16 << 16) | index16`. `NONE_ENTITY = 0xffffffff`. */
export type Entity = Brand<number, 'Entity'>;
export type SoundId = Brand<number, 'SoundId'>;
export type ShapeId = Brand<number, 'ShapeId'>;
export type ActionId = Brand<number, 'ActionId'>;
export type VoiceId = Brand<number, 'VoiceId'>;

export type BusName = 'dialogue' | 'critical' | 'combat' | 'music' | 'ambience';
export type Axis = 'moveX' | 'moveY' | 'lookX' | 'lookY' | 'triggerL' | 'triggerR';

export interface ShapeAiSpec {
  readonly enabled?: boolean;
  readonly targetable?: boolean;
  readonly nav?: boolean;
  readonly brain?: number;
  readonly faction?: number;
  readonly archetype?: number;
  readonly lod?: number;
}

export interface ShapeSpec {
  readonly kind: 'box' | 'sphere' | 'capsule' | 'light';
  readonly dims: readonly [number, number, number];
  readonly density?: number;
  readonly friction?: number;
  readonly restitution?: number;
  readonly mesh?: string;
  readonly material?: {
    readonly color?: number;
    readonly roughness?: number;
    readonly metalness?: number;
    readonly emissive?: number;
    readonly emissiveIntensity?: number;
  };
  readonly ai?: ShapeAiSpec;
}

export interface ActionSpec {
  readonly keys?: readonly string[];
  readonly mouse?: 0 | 1 | 2;
  readonly pad?: 'South' | 'East' | 'West' | 'North' | 'LB' | 'RB';
}

export type SoundSource =
  | string
  | {
      readonly url: string;
      readonly loop?: boolean;
      readonly bus?: BusName;
      readonly gain?: number;
    };

export interface AiBudgetOverrides {
  readonly qualityTier?: AiQualityTierName | number;
  readonly losRaysPerTick?: number;
  readonly aiThinkPerTick?: number;
  readonly astarExpansionsPerTick?: number;
  readonly navSliceCells?: number;
  readonly avoidMaxNear?: number;
  readonly avoidKCand?: number;
  readonly maxAgents?: number;
  readonly noiseEventsPerTick?: number;
  readonly attackTokens?: number;
  readonly lodFullRadiusM?: number;
  readonly lodReducedRadiusM?: number;
  readonly lodCrowdRadiusM?: number;
  readonly debugMask?: number;
}

export interface WorldOptions {
  readonly gravity?: readonly [number, number, number];
  readonly bodyCapacity?: number;
  readonly lightCapacity?: number;
  readonly builtinPlayer?: boolean;
  readonly stressDemo?: boolean;
  readonly seed?: number;
  readonly difficulty?: number;
  readonly nav?: boolean;
  readonly ai?: boolean;
  readonly quality?: AiQualityTierName;
}

export interface BudgetOptions {
  readonly gameplayMs?: number;
  readonly warnCooldownMs?: number;
  readonly ai?: AiBudgetOverrides;
}

export interface GameManifest {
  readonly sounds?: Readonly<Record<string, SoundSource>>;
  readonly actions?: Readonly<Record<string, ActionSpec>>;
  readonly shapes?: Readonly<Record<string, ShapeSpec>>;
  readonly ui?: Readonly<Record<string, number>>;
  readonly world?: WorldOptions;
  readonly budget?: BudgetOptions;
}

export type IdsOf<R, Id> = R extends Readonly<Record<string, unknown>>
  ? { readonly [K in keyof R]: Id }
  : {};

export type UiStateRecord<M extends GameManifest> = M extends {
  readonly ui: infer U extends Readonly<Record<string, number>>;
}
  ? { -readonly [K in keyof U]: number }
  : Record<string, number>;

export interface UiStateView<M extends GameManifest = GameManifest> {
  readonly raw: Float32Array;
  get(slot: number): number;
  set(slot: number, value: number): void;
}

export interface UiFacade<M extends GameManifest = GameManifest> {
  readonly state: UiStateRecord<M> & UiStateView<M>;
  emit(kind: number | string, payload?: unknown): void;
}

export interface BodyDesc {
  readonly shape: ShapeId;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly vx?: number;
  readonly vy?: number;
  readonly vz?: number;
  readonly scale?: number;
  readonly tags?: number;
  readonly collisionEvents?: boolean;
}

export interface StaticBoxDesc {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly hx: number;
  readonly hy: number;
  readonly hz: number;
  readonly absorption?: number;
  readonly materialTag?: number;
}

export interface RayHit {
  entity: Entity;
  toi: number;
  nx: number;
  ny: number;
  nz: number;
}

export interface CollisionEvent {
  readonly a: Entity;
  readonly b: Entity;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly impulse: number;
}

export interface WorldStats {
  readonly bodies: number;
  readonly bodyCapacity: number;
  readonly droppedCommands: number;
}

export interface World {
  spawnBody(desc: BodyDesc): Entity;
  spawnBodyAt(
    shape: ShapeId,
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
  ): Entity;
  spawnLight(
    kind: 'ballistic' | 'orbit',
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
  ): Entity;
  despawn(e: Entity): void;
  isAlive(e: Entity): boolean;
  teleport(e: Entity, x: number, y: number, z: number): void;
  setVelocity(e: Entity, vx: number, vy: number, vz: number): void;
  applyImpulse(e: Entity, ix: number, iy: number, iz: number): void;
  readPose(e: Entity, out: Float32Array): boolean;
  addStaticBox(b: StaticBoxDesc): void;
  forEachTagged(mask: number, fn: (e: Entity) => void): void;
  raycast(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxDist: number,
    out: RayHit,
  ): boolean;
  onCollision(fn: (ev: CollisionEvent) => void): () => void;
  readonly stats: WorldStats;
}

export interface Play3DOptions {
  readonly bus?: BusName;
  readonly gain?: number;
  readonly pitch?: number;
  readonly loop?: boolean;
  readonly priority?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7;
  readonly attach?: Entity;
  readonly durationTicks?: number;
  readonly fadeMs?: number;
}

export interface Audio {
  play3d(sound: SoundId, x: number, y: number, z: number, opts?: Play3DOptions): VoiceId;
  play2d(sound: SoundId, opts?: Omit<Play3DOptions, 'attach'>): VoiceId;
  stop(v: VoiceId, fadeMs?: number): void;
  setBusGain(bus: BusName | 'master', gain: number): void;
  readonly builtin: {
    readonly rifleShot: SoundId;
    readonly ricochet: SoundId;
    readonly footstep: SoundId;
    readonly explosion: SoundId;
    readonly ping: SoundId;
  };
}

export interface Input {
  down(a: ActionId): boolean;
  pressed(a: ActionId): boolean;
  released(a: ActionId): boolean;
  axis(a: Axis): number;
  readonly mouse: { readonly dx: number; readonly dy: number; readonly wheel: number };
  readonly pointerLocked: boolean;
  readonly builtin: {
    readonly jump: ActionId;
    readonly primaryFire: ActionId;
    readonly interact: ActionId;
    readonly sprint: ActionId;
  };
}

export interface CameraPose {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly fx: number;
  readonly fy: number;
  readonly fz: number;
  readonly qx: number;
  readonly qy: number;
  readonly qz: number;
  readonly qw: number;
}

export interface Camera {
  readonly pose: CameraPose;
  set(
    x: number,
    y: number,
    z: number,
    qx: number,
    qy: number,
    qz: number,
    qw: number,
  ): void;
  useBuiltinFps(enabled: boolean): void;
}

export interface NavSampleResult {
  readonly status: number;
  readonly dx: number;
  readonly dz: number;
  readonly dir: readonly [number, number];
}

export interface AiAgentOptions {
  readonly archetype?: number;
  readonly brain?: number;
  readonly faction?: number;
  readonly lod?: number;
  readonly flags?: number;
  readonly homeX?: number;
  readonly homeY?: number;
  readonly homeZ?: number;
  readonly leashRadiusM?: number;
}

export interface AiArchetypeDefSpec {
  readonly brainKind?: number;
  readonly moveSpeed?: number;
  readonly sightRange?: number;
  readonly sightFovCos?: number;
  readonly hearingRange?: number;
  readonly attackRange?: number;
  readonly attackCooldownTicks?: number;
  readonly maxHp?: number;
  readonly preferredRange?: number;
  readonly flags?: number;
}

export interface AiEvent {
  readonly kind: number;
  readonly flags: number;
  readonly aux16: number;
  readonly a: number;
  readonly b: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly magnitude: number;
  readonly tick: number;
}

export type AiEventListener = (ev: AiEvent) => void;

export interface AnimMarkerEvent {
  readonly kind: number;
  readonly flags: number;
  readonly aux16: number;
  readonly entity: number;
  readonly markerOrClip: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly magnitude: number;
  readonly tick: number;
}

export type AnimMarkerListener = (ev: AnimMarkerEvent) => void;

export interface AiFacade {
  readonly nav: {
    configure(originX: number, originZ: number, cellM: number, w: number, h: number): boolean;
    setGoal(slot: number, x: number, z: number, flags?: number): boolean;
    addGoal(slot: number, x: number, z: number): boolean;
    releaseGoal(slot: number): boolean;
    assign(entity: Entity, slot: number, speed: number): boolean;
    stampCircle(x: number, z: number, radius: number, cost: number, id?: number): number;
    unstamp(id: number): boolean;
    setAvoidance(
      enabled: boolean,
      focusX?: number,
      focusZ?: number,
      radius?: number,
      maxNear?: number,
    ): boolean;
    sample(slot: number, x: number, z: number): NavSampleResult | null;
  };
  readonly factions: {
    setRelation(
      factionA: number,
      factionB: number,
      relation: number,
      symmetric?: boolean,
    ): boolean;
    hostile(factionA: number, factionB: number, symmetric?: boolean): boolean;
    friendly(factionA: number, factionB: number, symmetric?: boolean): boolean;
    neutral(factionA: number, factionB: number, symmetric?: boolean): boolean;
  };
  readonly targets: {
    mark(
      entity: Entity,
      faction?: number,
      targetable?: boolean,
      threatWeight?: number,
    ): boolean;
    unmark(entity: Entity, faction?: number): boolean;
    setTarget(
      agent: Entity,
      target: Entity | number,
      priority?: number,
      fallbackX?: number,
      fallbackY?: number,
      fallbackZ?: number,
    ): boolean;
    clearTarget(agent: Entity): boolean;
  };
  readonly agents: {
    set(agent: Entity, opts?: AiAgentOptions): boolean;
    remove(agent: Entity): boolean;
    setLod(agent: Entity, lod: number | 'auto'): boolean;
  };
  readonly defs: {
    setField(archetypeId: number, fieldId: number, value: number, isFloat?: boolean): boolean;
    configure(archetypeId: number, spec: AiArchetypeDefSpec): boolean;
  };
  readonly noise: {
    emit(
      x: number,
      y: number,
      z: number,
      loudnessM: number,
      opts?: { readonly source?: Entity | number; readonly faction?: number; readonly kind?: number },
    ): boolean;
  };
  readonly tactical: {
    query(
      agent: Entity,
      queryKind: number,
      threatX: number,
      threatY: number,
      threatZ: number,
      searchRadiusM: number,
      requestId?: number,
    ): number;
    cover(
      agent: Entity,
      threatX: number,
      threatY: number,
      threatZ: number,
      searchRadiusM: number,
      requestId?: number,
    ): number;
    flank(
      agent: Entity,
      threatX: number,
      threatY: number,
      threatZ: number,
      searchRadiusM: number,
      requestId?: number,
    ): number;
    retreat(
      agent: Entity,
      threatX: number,
      threatY: number,
      threatZ: number,
      searchRadiusM: number,
      requestId?: number,
    ): number;
    ambush(
      agent: Entity,
      threatX: number,
      threatY: number,
      threatZ: number,
      searchRadiusM: number,
      requestId?: number,
    ): number;
  };
  readonly budget: {
    applyPreset(tier: AiQualityTierName): boolean;
    setWord(wordIndex: number, valueBits: number, isFloat?: boolean): boolean;
    setLimits(overrides: AiBudgetOverrides): boolean;
    readInfo(): EngineAiInfoSnapshot | null;
    readStats(): EngineAiStatsSnapshot | null;
  };
  readonly debug: {
    setMask(mask: number, agentFilter?: Entity | number): boolean;
    enable(mask?: number, agentFilter?: Entity | number): boolean;
    disable(): boolean;
    readFlightRecords(out?: EngineAiFlightRecord[]): EngineAiFlightRecord[];
  };
  readonly events: {
    on(kind: number, listener: AiEventListener): () => void;
    onAny(listener: AiEventListener): () => void;
    onTargetAcquired(listener: AiEventListener): () => void;
    onTargetLost(listener: AiEventListener): () => void;
    onStateChanged(listener: AiEventListener): () => void;
    onAttackStarted(listener: AiEventListener): () => void;
    onDamaged(listener: AiEventListener): () => void;
    onKilled(listener: AiEventListener): () => void;
    onNoiseHeard(listener: AiEventListener): () => void;
    onTacticalResult(listener: AiEventListener): () => void;
  };
}

export interface Time {
  readonly dt: number;
  readonly fixedDt: number;
  readonly tick: number;
  readonly frame: number;
  readonly gameplayMs: number;
}

export interface BehaviorHooks {
  start?(): void;
  update?(dt: number): void;
  fixedUpdate?(dt: number, tickIndex: number): void;
  stop?(): void;
}

export interface GameContext<M extends GameManifest = GameManifest> {
  readonly world: World;
  readonly audio: Audio;
  readonly input: Input;
  readonly camera: Camera;
  readonly time: Time;
  readonly ui: UiFacade<M>;
  readonly ai: AiFacade;
  readonly sounds: M extends { readonly sounds: infer S } ? IdsOf<S, SoundId> : {};
  readonly actions: M extends { readonly actions: infer A } ? IdsOf<A, ActionId> : {};
  readonly shapes: M extends { readonly shapes: infer S } ? IdsOf<S, ShapeId> : {};
  behavior(name: string, hooks: BehaviorHooks): void;
  use(b: BehaviorFactory<M>): void;
  onAnimMarker(fn: AnimMarkerListener): () => void;
}

export type BehaviorFactory<M extends GameManifest = GameManifest> = ((
  g: GameContext<M>,
) => BehaviorHooks) & { behaviorName?: string };

export interface GameDefinition<M extends GameManifest = GameManifest> {
  readonly manifest: M;
  readonly setup: (g: GameContext<M>) => void;
}

export interface CreateGameOptions<M extends GameManifest = GameManifest> {
  readonly canvas: HTMLCanvasElement;
  readonly game: GameDefinition<M>;
  readonly worker?: () => Worker;
  readonly wasmBaseUrl?: string;
  readonly uiMount?: HTMLElement;
  readonly aiQuality?: AiQualityTierName;
  readonly sceneUrl?: string;
  readonly sceneGcolBytes?: Uint8Array;
  readonly navDebugSlot?: number;
  readonly navDebugLayer?: number;
  readonly onUiState?: (slots: Float32Array) => void;
  readonly onUiEvent?: (kind: number | string, payload?: unknown) => void;
  readonly onAnimMarker?: AnimMarkerListener;
  readonly onRuntimeError?: (err: Error) => void;
}

export interface GameHandle {
  readonly hostMode: 'worker-sab' | 'main-fallback';
  readonly ready: Promise<void>;
  readonly nav: EngineNavApi;
  readonly ai: EngineAiBridgeApi;
  readUiState(out?: Float32Array): Float32Array;
  requestNavSnapshot(timeoutMs?: number): Promise<EngineNavSnapshot>;
  requestAiSnapshot(timeoutMs?: number): Promise<EngineAiSnapshot>;
  setNavDebug(config: boolean | NavDebugLayerOptions): void;
  setDebugDraw(enabled: boolean, categoryMask?: number): void;
  setPaused(paused: boolean): void;
  dispose(): Promise<void>;
}

export type UiSlotCount = typeof GAME_UI_SLOTS;
