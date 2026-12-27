import type { GAME_UI_SLOTS } from '@gerry-engine/abi';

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

export interface WorldOptions {
  readonly gravity?: readonly [number, number, number];
  readonly bodyCapacity?: number;
  readonly lightCapacity?: number;
  readonly builtinPlayer?: boolean;
  readonly stressDemo?: boolean;
  readonly seed?: number;
  readonly difficulty?: number;
}

export interface BudgetOptions {
  readonly gameplayMs?: number;
  readonly warnCooldownMs?: number;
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
  readonly sounds: M extends { readonly sounds: infer S } ? IdsOf<S, SoundId> : {};
  readonly actions: M extends { readonly actions: infer A } ? IdsOf<A, ActionId> : {};
  readonly shapes: M extends { readonly shapes: infer S } ? IdsOf<S, ShapeId> : {};
  behavior(name: string, hooks: BehaviorHooks): void;
  use(b: BehaviorFactory<M>): void;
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
  readonly sceneUrl?: string;
  readonly sceneGcolBytes?: Uint8Array;
  readonly onUiState?: (slots: Float32Array) => void;
  readonly onUiEvent?: (kind: number | string, payload?: unknown) => void;
  readonly onRuntimeError?: (err: Error) => void;
}

export interface GameHandle {
  readonly hostMode: 'worker-sab' | 'main-fallback';
  readonly ready: Promise<void>;
  readUiState(out?: Float32Array): Float32Array;
  setPaused(paused: boolean): void;
  dispose(): Promise<void>;
}

export type UiSlotCount = typeof GAME_UI_SLOTS;
