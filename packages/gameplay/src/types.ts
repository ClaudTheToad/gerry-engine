import type { GAME_UI_SLOTS } from '@gerry-engine/abi';
import type {
  AdaptiveTriggerEffect,
  GamepadButtonInput,
  InputTransport,
  MouseButtonInput,
} from '@gerry-engine/platform-input';
import type {
  AnimFxMode,
  AntiTilingMode,
  DynamicLightDesc,
  NavDebugLayerOptions,
  ProceduralMaterialPresetName,
  ProjectedDecalDesc,
  QualityPreset,
  RenderBackendKind,
  ShadowAtlasResolution,
  VfxBlendMode,
  VfxBurstOptions,
  VfxColorLike,
  VfxEmitterOptions,
  VfxPresetName,
  VfxStats,
  VfxTrailOptions,
  VfxVec3Like,
} from '@gerry-engine/renderer-webgpu';
export type {
  AnimFxMode,
  AntiTilingMode,
  ProceduralMaterialPresetName,
  VfxBlendMode,
  VfxBurstOptions,
  VfxColorLike,
  VfxEmitterOptions,
  VfxPresetName,
  VfxStats,
  VfxTrailOptions,
  VfxVec3Like,
};
import type {
  LookAaMode,
  LookBloomMode,
  LookColorInput,
  LookContactShadowsPatch,
  LookDevConfig,
  LookDevPatch,
  LookFogPatch,
  LookGiPatch,
  LookHemispherePatch,
  LookIblPatch,
  LookPostPatch,
  LookPresetName,
  LookProbesPatch,
  LookSkyPatch,
  LookSsaoPatch,
  LookSsrPatch,
  LookSsilvbPatch,
  LookSunPatch,
  LookTaaPatch,
} from '@gerry-engine/renderer-webgpu/look';
import type {
  AiQualityTierName,
  BootProgressInfo,
  EngineAiBridgeApi,
  EngineAiFlightRecord,
  EngineAiInfoSnapshot,
  EngineAiSnapshot,
  EngineAiStatsSnapshot,
  EngineGameHost,
  EngineInspectorController,
  EngineNavApi,
  EngineNavSnapshot,
  EngineRuntimeMetrics,
  EngineStateProbe,
  LoadingScreenOptions,
  PolishBootPhaseName,
  PolishBoundClassification,
  PolishConfig,
  PolishGovernorConfig,
  PolishGovernorModeName,
} from '@gerry-engine/runtime';
export type {
  BootProgressInfo,
  EngineRuntimeMetrics,
  LoadingScreenOptions,
  PolishBootPhaseName,
  PolishBoundClassification,
  PolishConfig,
  PolishGovernorConfig,
  PolishGovernorModeName,
};
import type { EngineUiOverlay, TouchControls } from '@gerry-engine/ui-layer';

import type {
  GerryDiagnostic,
  GerryDiagnosticCode,
  GerryDiagnosticSeverity,
  StrictMode,
} from './diagnostics';

export type {
  GerryDiagnostic,
  GerryDiagnosticCode,
  GerryDiagnosticSeverity,
  StrictMode,
};

declare const brand: unique symbol;
type Brand<T, B extends string> = T & { readonly [brand]: B };

declare const cmdBrand: unique symbol;

export interface CommandDef<TPayload = void, TResult = void> {
  readonly [cmdBrand]?: {
    readonly payload: TPayload;
    readonly result: TResult;
  };
}

export type CommandPayloadOf<C> = C extends CommandDef<infer P, any> ? P : unknown;
export type CommandResultOf<C> = C extends CommandDef<any, infer R> ? R : void;
export type CommandMapOf<M extends GameManifest> = M extends {
  readonly commands: infer C extends Readonly<Record<string, CommandDef<any, any>>>;
}
  ? C
  : Readonly<Record<string, CommandDef<any, any>>>;

export type CommandSendArgs<P> = [P] extends [void]
  ? []
  : undefined extends P
    ? [payload?: P]
    : [payload: P];

export type CommandCallArgs<P> = [P] extends [void]
  ? [payload?: undefined, opts?: { readonly timeoutMs?: number }]
  : undefined extends P
    ? [payload?: P, opts?: { readonly timeoutMs?: number }]
    : [payload: P, opts?: { readonly timeoutMs?: number }];

export interface CommandsFacade<M extends GameManifest = GameManifest> {
  on<K extends keyof CommandMapOf<M> & string>(
    name: K,
    handler: (
      payload: CommandPayloadOf<CommandMapOf<M>[K]>,
    ) =>
      | CommandResultOf<CommandMapOf<M>[K]>
      | Promise<CommandResultOf<CommandMapOf<M>[K]>>,
  ): () => void;
  on<TPayload = unknown, TResult = unknown>(
    name: string,
    handler: (payload: TPayload) => TResult | Promise<TResult>,
  ): () => void;
}

/** Generation-checked handle: `(gen16 << 16) | index16`. `NONE_ENTITY = 0xffffffff`. */
export type Entity = Brand<number, 'Entity'>;
export type SoundId = Brand<number, 'SoundId'>;
export type ShapeId = Brand<number, 'ShapeId'>;
export type ActionId = Brand<number, 'ActionId'>;
export type VoiceId = Brand<number, 'VoiceId'>;
export type EmitterHandle = Brand<number, 'EmitterHandle'>;
export type TrailHandle = Brand<number, 'TrailHandle'>;

export interface VfxEntityTrailOptions extends VfxTrailOptions {
  readonly localOffset?: readonly [number, number, number];
}

export interface VfxFacade {
  burst(opts?: VfxBurstOptions): number;
  spawnEmitter(opts?: VfxEmitterOptions): EmitterHandle;
  setEmitterPosition(handle: EmitterHandle, x: number, y: number, z: number): boolean;
  stopEmitter(handle: EmitterHandle): boolean;
  attachTrail(entity: Entity, opts?: VfxEntityTrailOptions): TrailHandle;
  spawnTrail(opts?: VfxTrailOptions): TrailHandle;
  pushTrailPoint(handle: TrailHandle, x: number, y: number, z: number): boolean;
  detachTrail(handle: TrailHandle): boolean;
  clear(): void;
}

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

export type CollisionGroupSpec =
  | number
  | { readonly membership: number; readonly filter: number };

export interface ShapeMaterialSpec {
  readonly color?: number | string;
  readonly roughness?: number;
  readonly metalness?: number;
  readonly diffuseRoughness?: number;
  readonly emissive?: number | string;
  readonly emissiveIntensity?: number;
  readonly albedoMapUrl?: string;
  readonly normalMapUrl?: string;
  readonly ormMapUrl?: string;
  readonly emissiveMapUrl?: string;
  readonly normalScale?: number;
  readonly materialPreset?: ProceduralMaterialPresetName;
  readonly antiTiling?: AntiTilingMode;
  readonly specularAa?: boolean;
  readonly microDetail?: boolean;
  readonly microDetailScale?: number;
  readonly microDetailStrength?: number;
  readonly curvatureWear?: boolean;
  readonly curvatureWearStrength?: number;
  readonly cavityAoStrength?: number;
  readonly macroBreakup?: boolean;
  readonly fxMode?: AnimFxMode;
  readonly dissolveScale?: number;
  readonly unlit?: boolean;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
}

export interface ShapeSpec {
  readonly kind: 'box' | 'sphere' | 'capsule' | 'light';
  /**
   * Physics collider half-extents `[hx, hy, hz]` (in meters) at `BodyDesc.scale = 1`.
   * When `mesh` is provided, `bakeNormalizedCohortMesh` normalizes the visual GLTF geometry
   * to fit within these half-extents. Note that `BodyDesc.scale` scales the rendered instance
   * transform without rescaling the Rapier collider, so size `dims` for `scale = 1`.
   */
  readonly dims: readonly [number, number, number];
  readonly density?: number;
  readonly friction?: number;
  readonly restitution?: number;
  readonly physMaterial?: number;
  readonly ccd?: boolean;
  readonly sensor?: boolean;
  readonly kinematic?: boolean | 'position' | 'velocity';
  readonly lockRot?: boolean | readonly [boolean, boolean, boolean];
  readonly lockTransY?: boolean;
  readonly collisionGroups?: CollisionGroupSpec;
  readonly animated?: boolean;
  readonly cohortBucket?: number;
  readonly meshId?: number;
  readonly materialId?: number;
  readonly mesh?: string;
  readonly material?: ShapeMaterialSpec;
  readonly ai?: ShapeAiSpec;
  readonly allowVisualScaleMismatch?: boolean;
}

export interface ActionSpec {
  readonly keys?: readonly string[];
  readonly mouse?: MouseButtonInput | readonly MouseButtonInput[];
  readonly pad?: GamepadButtonInput | readonly GamepadButtonInput[];
}

export type SoundSource =
  | string
  | {
      readonly url: string;
      readonly loop?: boolean;
      readonly bus?: BusName;
      readonly gain?: number;
      readonly loopStartFrame?: number;
      readonly loopEndFrame?: number;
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
  readonly dim?: 2 | 3;
  readonly preset2d?: 'platformer' | 'topdown';
  readonly gravity?: readonly [number, number, number];
  readonly bodyCapacity?: number;
  readonly lightCapacity?: number;
  readonly builtinPlayer?: boolean;
  readonly stressDemo?: boolean;
  readonly seed?: number;
  readonly difficulty?: number;
  readonly nav?: boolean;
  readonly ai?: boolean;
  readonly hierarchy?: boolean;
  readonly tiledNav?: boolean;
  readonly anim?: boolean;
  readonly animCohortFirst?: number;
  readonly animCohortCount?: number;
  readonly animChunkBase?: number;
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
  readonly commands?: Readonly<Record<string, CommandDef<any, any>>>;
  readonly ui?: Readonly<Record<string, number>>;
  readonly world?: WorldOptions;
  readonly budget?: BudgetOptions;
  readonly polish?: PolishConfig;
  readonly vfx?:
    | boolean
    | number
    | ReadonlyArray<unknown>
    | Readonly<Record<string, unknown>>;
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
  readonly qx?: number;
  readonly qy?: number;
  readonly qz?: number;
  readonly qw?: number;
  /** Visual instance scale (`posScale.w` in `RenderInstanceRecord`). Does not rescale the shape's Rapier collider `dims`. */
  readonly scale?: number;
  readonly allowVisualScaleMismatch?: boolean;
  readonly tags?: number;
  readonly collisionEvents?: boolean;
  readonly sleeping?: boolean;
  readonly renderable?: boolean;
  readonly ccd?: boolean;
  readonly sensor?: boolean;
  readonly kinematic?: boolean | 'position' | 'velocity';
  readonly lockRot?: boolean | readonly [boolean, boolean, boolean];
  readonly lockTransY?: boolean;
  readonly linearDamping?: number;
  readonly angularDamping?: number;
  readonly gravityScale?: number;
  readonly collisionGroups?: CollisionGroupSpec;
}

export interface BodyConfigOptions {
  readonly ccd?: boolean;
  readonly sensor?: boolean;
  readonly kinematic?: boolean | 'position' | 'velocity';
  readonly dynamic?: boolean;
  readonly lockRot?: boolean | readonly [boolean, boolean, boolean];
  readonly lockTransY?: boolean;
  readonly linearDamping?: number;
  readonly angularDamping?: number;
  readonly gravityScale?: number;
  readonly collisionGroups?: CollisionGroupSpec;
  readonly wake?: boolean;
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
  staticShapeIdx?: number;
  flags?: number;
  px?: number;
  py?: number;
  pz?: number;
  materialId?: number;
}

export interface PhysicsQueryOptions {
  readonly flags?: number;
  readonly exclude?: Entity | number;
  readonly groups?: CollisionGroupSpec;
}

export type ShapeCastShape =
  | { readonly kind: 'sphere'; readonly radius: number }
  | { readonly kind: 'capsule'; readonly radius: number; readonly halfHeight: number }
  | {
      readonly kind: 'box';
      readonly halfX: number;
      readonly halfY?: number;
      readonly halfZ?: number;
      readonly quat?: readonly [number, number, number, number];
    };

export interface CharacterOptions {
  readonly shape: ShapeId;
  readonly autostepMaxHeight?: number;
  readonly autostepMinWidth?: number;
  readonly maxSlopeRad?: number;
  readonly snapDistance?: number;
  readonly offsetM?: number;
  readonly excludeDynamicBodies?: boolean;
  readonly disableSlide?: boolean;
}

export interface CharacterState {
  posX: number;
  posY: number;
  posZ: number;
  transX: number;
  transY: number;
  transZ: number;
  grounded: boolean;
  sliding: boolean;
}

export type JointKindName = 'fixed' | 'revolute' | 'spherical' | 'prismatic' | 'spring';

export interface JointMotorOptions {
  readonly targetPos?: number;
  readonly targetVel?: number;
  readonly stiffness?: number;
  readonly damping?: number;
  readonly maxForce?: number;
  readonly forceBased?: boolean;
  readonly limits?: readonly [number, number];
  readonly anchorB?: readonly [number, number, number];
}

export interface JointOptions {
  readonly kind: JointKindName | number;
  readonly entityA: Entity;
  readonly entityB?: Entity;
  readonly slot?: number;
  readonly anchorA?: readonly [number, number, number];
  readonly anchorB?: readonly [number, number, number];
  readonly axis?: readonly [number, number, number];
  readonly worldAnchor?: boolean;
  readonly contactsEnabled?: boolean;
  readonly wakeBodies?: boolean;
  readonly breakable?: boolean;
  readonly limits?: readonly [number, number];
  readonly motor?: JointMotorOptions;
}

export interface ParentOptions {
  readonly keepWorldPose?: boolean;
  readonly inheritRotation?: boolean;
  readonly inheritScale?: boolean;
}

export interface LocalPoseOptions {
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly qx?: number;
  readonly qy?: number;
  readonly qz?: number;
  readonly qw?: number;
  /** Visual instance scale (`posScale.w` in `RenderInstanceRecord`). Does not rescale the shape's Rapier collider `dims`. */
  readonly scale?: number;
}

export interface AnimClipOptions {
  readonly clipA?: number;
  readonly clipB?: number;
  readonly rate?: number;
  readonly phase?: number;
  readonly blend?: number;
  readonly variation?: number;
  readonly archetype?: number;
  readonly loop?: boolean;
  readonly hero?: boolean;
  readonly emitEvents?: boolean;
  /** Normalized `[0..1]` scalar effect intensity (`RenderAnimRecord.fx` hit flash / dissolve). */
  readonly fx?: number;
  /** When `true`, updates only `fx` without resetting active `clipA`/`clipB`/`phase`/`rate`/`variation`. */
  readonly fxOnly?: boolean;
}

export interface VatEntityDesc {
  readonly shape?: ShapeId;
  readonly cohortBucket?: number;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly vx?: number;
  readonly vy?: number;
  readonly vz?: number;
  readonly qx?: number;
  readonly qy?: number;
  readonly qz?: number;
  readonly qw?: number;
  /** Visual instance scale (`posScale.w` in `RenderInstanceRecord`). Does not rescale the shape's Rapier collider `dims`. */
  readonly scale?: number;
  readonly tags?: number;
  readonly anim?: AnimClipOptions;
}

export interface VatCrowdBatchOptions {
  readonly shape?: ShapeId;
  readonly cohortBucket?: number;
  readonly count: number;
  readonly originX: number;
  readonly originY: number;
  readonly originZ: number;
  readonly strideX?: number;
  readonly strideZ?: number;
  readonly columns?: number;
  readonly scale?: number;
  readonly tags?: number;
  readonly clipA?: number;
  readonly clipB?: number;
  readonly rate?: number;
  readonly phase?: number;
  readonly phaseJitter?: number;
  readonly rateJitter?: number;
  readonly variationStride?: number;
  readonly loop?: boolean;
  readonly hero?: boolean;
  readonly emitEvents?: boolean;
  readonly navSlot?: number;
  readonly navSpeed?: number;
}

export interface CrowdBatchOptions {
  readonly shape: ShapeId;
  readonly count: number;
  readonly originX: number;
  readonly originY: number;
  readonly originZ: number;
  readonly strideX?: number;
  readonly strideZ?: number;
  readonly columns?: number;
  readonly scale?: number;
  readonly allowVisualScaleMismatch?: boolean;
  readonly tags?: number;
  readonly collisionEvents?: boolean;
  readonly navSlot?: number;
  readonly navSpeed?: number;
}

export interface AudioReverbParams {
  readonly rt60Dc?: number;
  readonly rt60Hf?: number;
  readonly damping?: number;
  readonly returnGain?: number;
  readonly preDelayMs?: number;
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
  spawnCrowdBatch(opts: CrowdBatchOptions, outEntities?: Entity[]): Entity[];
  spawnVatEntity(desc: VatEntityDesc): Entity;
  spawnVatCrowdBatch(opts: VatCrowdBatchOptions, outEntities?: Entity[]): Entity[];
  setAnimClip(e: Entity, opts: AnimClipOptions): boolean;
  flushInitCommands(): boolean;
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
  setBodyConfig(e: Entity, cfg: BodyConfigOptions): boolean;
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
    opts?: PhysicsQueryOptions,
  ): boolean;
  shapecast(
    shape: ShapeCastShape,
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxDist: number,
    out: RayHit,
    opts?: PhysicsQueryOptions,
  ): boolean;
  overlapSphere(
    x: number,
    y: number,
    z: number,
    radius: number,
    outHits: RayHit[],
    maxHits?: number,
    opts?: PhysicsQueryOptions,
  ): number;
  createCharacter(e: Entity, opts: CharacterOptions): boolean;
  moveCharacter(e: Entity, dx: number, dy: number, dz: number): boolean;
  readCharacterState(e: Entity, out?: CharacterState): CharacterState | null;
  removeCharacter(e: Entity): boolean;
  createJoint(opts: JointOptions): number;
  setJointMotor(jointSlot: number, opts: JointMotorOptions): boolean;
  removeJoint(jointSlot: number): boolean;
  setParent(child: Entity, parent: Entity | number, opts?: ParentOptions): boolean;
  setLocalPose(child: Entity, pose: LocalPoseOptions): boolean;
  onCollision(fn: (ev: CollisionEvent) => void): () => void;
  inspectLiveEntities(): LiveEntityRecord[];
  readonly stats: WorldStats;
}

export interface LiveEntityRecord {
  readonly entity: Entity;
  readonly index: number;
  readonly shapeId: number;
  readonly shapeKey?: string;
  readonly sceneId?: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly qx: number;
  readonly qy: number;
  readonly qz: number;
  readonly qw: number;
  readonly vx: number;
  readonly vy: number;
  readonly vz: number;
  readonly scale: number;
  readonly dims: readonly [number, number, number];
  readonly shapeKind: 'box' | 'sphere' | 'capsule' | 'light' | 'unknown';
  readonly tags: number;
  readonly stringTags: readonly string[];
  readonly sensor: boolean;
  readonly kinematic: boolean;
  readonly collisionGroupMembership: number;
  readonly collisionGroupFilter: number;
  readonly isCharacter: boolean;
  readonly grounded: boolean;
  readonly hasNavAi: boolean;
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
  setBusLpf(bus: BusName, cutoffHz: number, smoothMs?: number): void;
  getVoiceOcclusion(v: VoiceId | number): number;
  setReverbParams(params: AudioReverbParams): void;
  readonly builtin: {
    readonly rifleShot: SoundId;
    readonly ricochet: SoundId;
    readonly footstep: SoundId;
    readonly explosion: SoundId;
    readonly ping: SoundId;
    readonly dialogue: SoundId;
    readonly music: SoundId;
    readonly ambience: SoundId;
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

export interface Nav2dSampleResult {
  readonly status: number;
  readonly dx: number;
  readonly dy: number;
  readonly dir: readonly [number, number];
}

export type AiRole = 'auto' | 'vanguard' | 'flanker' | 'suppressor' | 'scout' | 'guard';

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
  /** Optional explicit flow-field nav slot (`0..3`). Defaults to slot `0` when `AI_AGENT_FLAG_NAV` is set. */
  readonly navSlot?: number;
  /** Optional `NavTileCache` goal ID (`0..30`, or `null` / `31` for none). */
  readonly tiledGoalId?: number | null;
  /** Tactical role override (`'auto' | 'vanguard' | 'flanker' | 'suppressor' | 'scout' | 'guard'` or `0..7`). */
  readonly role?: AiRole | number;
  /** Behavior tree selector (`0` TacticalStandard, `1` AggressiveFlanker, `2` OverwatchSuppressor). */
  readonly btTreeId?: number;
  /** Personality skew bucket (`0..15`; `0` auto, `1..5` bold, `6..10` cautious, `11..15` flanker). */
  readonly personalityBias?: number;
}

export interface AiAgentTuneOptions {
  /** Flow-field nav slot (`0..3`), or `null` to clear the slot assignment. */
  readonly navSlot?: number | null;
  /** `NavTileCache` goal ID (`0..30`), or `null` to clear the tiled goal. */
  readonly tiledGoalId?: number | null;
  /** Tactical role (`'auto' | 'vanguard' | 'flanker' | 'suppressor' | 'scout' | 'guard'` or `0..7`). */
  readonly role?: AiRole | number;
  /** Behavior tree selector (`0..2`). */
  readonly btTreeId?: number;
  /** Personality skew bucket (`0..15`). */
  readonly personalityBias?: number;
  /** Per-agent ORCA lookahead horizon in seconds (clamped to `[0.25..3.0]` in sim). */
  readonly orcaHorizonS?: number;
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
  readonly attackTokenCost?: number;
  readonly strafeWeight?: number;
  readonly separationRadius?: number;
  readonly tacticalCooldownTicks?: number;
  readonly forgetTtlTicks?: number;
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
    setTiledGoal(goalId: number, x: number, z: number): boolean;
    areConnected(x0: number, z0: number, x1: number, z1: number): boolean;
    sampleTiled(
      goalId: number,
      gx: number,
      gz: number,
      ax: number,
      az: number,
    ): NavSampleResult | null;
  };
  readonly nav2d: {
    configure(originX: number, originY: number, cellM: number, w: number, h: number): boolean;
    setGoal(x: number, y: number, slot?: number, flags?: number): boolean;
    addGoal(slot: number, x: number, y: number): boolean;
    releaseGoal(slot: number): boolean;
    assign(entity: Entity, slot: number, speed: number): boolean;
    stampCircle(cx: number, cy: number, r: number, cost: number, id?: number): number;
    unstamp(id: number): boolean;
    setAvoidance(
      enabled: boolean,
      focusX?: number,
      focusY?: number,
      nearRadius?: number,
      maxAgents?: number,
    ): boolean;
    areConnected(x0: number, y0: number, x1: number, y1: number): boolean;
    sample(slot: number, x: number, y: number): Nav2dSampleResult | null;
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
    tune(agent: Entity, opts: AiAgentTuneOptions): boolean;
    remove(agent: Entity): boolean;
    setLod(agent: Entity, lod: number | 'auto'): boolean;
  };
  readonly influence: {
    stamp(
      layer: number,
      x: number,
      y: number,
      z: number,
      radius: number,
      strength?: number,
    ): boolean;
    stampDanger(
      x: number,
      y: number,
      z: number,
      radius: number,
      strength?: number,
    ): boolean;
    stampThreat(
      x: number,
      y: number,
      z: number,
      radius: number,
      strength?: number,
    ): boolean;
    stampAlly(
      x: number,
      y: number,
      z: number,
      radius: number,
      strength?: number,
    ): boolean;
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

export interface SceneEnvironmentFogSpec extends LookFogPatch {
  readonly type?: 'exp2' | 'linear';
}

export interface SceneEnvironmentSpec {
  readonly preset?: LookPresetName;
  readonly sky?: LookSkyPatch;
  readonly sun?: LookSunPatch;
  readonly hemisphere?: LookHemispherePatch;
  readonly ibl?: LookIblPatch;
  readonly iblUrl?: string;
  readonly envIntensity?: number;
  readonly applyBackground?: boolean;
  readonly backgroundColor?: LookColorInput;
  readonly fog?: SceneEnvironmentFogSpec;
  readonly post?: LookPostPatch;
  readonly probes?: LookProbesPatch;
  readonly ambient?: {
    readonly hemisphereIntensity?: number;
    readonly sunIntensity?: number;
  };
}

export interface SceneCollisionGroupSpec {
  readonly id?: string;
  readonly name?: string;
  readonly groupId?: number;
  readonly index?: number;
  readonly enabled?: boolean;
  readonly gain?: number;
  readonly entity?: string;
  readonly asset?: string;
}

export interface SceneStaticChunkSpec {
  readonly id?: string;
  readonly url: string;
  readonly lodUrls?: readonly string[];
  readonly preloadAllLods?: boolean;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
  readonly materialPreset?: ProceduralMaterialPresetName;
  readonly antiTiling?: AntiTilingMode;
  readonly specularAa?: boolean;
  readonly diffuseRoughness?: number;
  readonly microDetail?: boolean;
  readonly microDetailScale?: number;
  readonly microDetailStrength?: number;
  readonly curvatureWear?: boolean;
  readonly curvatureWearStrength?: number;
  readonly cavityAoStrength?: number;
  readonly macroBreakup?: boolean;
  readonly excludeNodes?: readonly string[];
  readonly excludePrefixes?: readonly string[];
  readonly dynamicNodes?: readonly string[];
  readonly dynamicPrefixes?: readonly string[];
  readonly animations?: boolean | readonly string[];
  readonly materialOverrides?: Readonly<
    Record<
      string,
      {
        readonly color?: number | string;
        readonly roughness?: number;
        readonly metalness?: number;
        readonly diffuseRoughness?: number;
        readonly emissive?: number | string;
        readonly emissiveIntensity?: number;
        readonly transparent?: boolean;
        readonly alphaTest?: number;
        readonly depthWrite?: boolean;
        readonly depthTest?: boolean;
        readonly polygonOffset?: boolean;
        readonly polygonOffsetFactor?: number;
        readonly polygonOffsetUnits?: number;
        readonly toneMapped?: boolean;
        readonly opacity?: number;
        readonly materialPreset?: ProceduralMaterialPresetName;
        readonly antiTiling?: AntiTilingMode;
        readonly specularAa?: boolean;
        readonly microDetail?: boolean;
        readonly microDetailScale?: number;
        readonly microDetailStrength?: number;
        readonly curvatureWear?: boolean;
        readonly curvatureWearStrength?: number;
        readonly cavityAoStrength?: number;
        readonly macroBreakup?: boolean;
        readonly fxMode?: AnimFxMode;
        readonly dissolveScale?: number;
      }
    >
  >;
}

export interface SceneDynamicLightSpec {
  readonly type: 'point' | 'spot';
  readonly position: readonly [number, number, number];
  readonly color: number | string | readonly [number, number, number];
  readonly intensity: number;
  readonly radius: number;
  readonly direction?: readonly [number, number, number];
  readonly angle?: number;
  readonly penumbra?: number;
  readonly innerCos?: number;
  readonly outerCos?: number;
  readonly castShadow?: boolean;
  readonly shadowResolution?: ShadowAtlasResolution;
  readonly shadowBias?: number;
  readonly shadowNormalBias?: number;
}

export interface SceneProjectedDecalSpec {
  readonly position: readonly [number, number, number];
  readonly rotationQuat?: readonly [number, number, number, number];
  readonly halfExtents: readonly [number, number, number];
  readonly atlasRect?: readonly [number, number, number, number];
  readonly tint?: number | string | readonly [number, number, number];
  readonly opacity?: number;
  readonly roughness?: number;
  readonly metalness?: number;
  readonly normalStrength?: number;
  readonly blendAlbedo?: boolean;
  readonly blendNormal?: boolean;
  readonly blendOrm?: boolean;
}

export interface SceneVatArchetypeSpec {
  readonly meshId?: number;
  readonly materialId?: number;
  readonly shape?: string;
  readonly meshUrl: string;
  readonly vatJsonUrl: string;
  readonly posKtx2Url: string;
  readonly nrmKtx2Url?: string;
  readonly albedoUrl?: string;
  readonly normalUrl?: string;
  readonly ormUrl?: string;
  readonly emissiveUrl?: string;
  readonly materialPreset?: ProceduralMaterialPresetName;
  readonly antiTiling?: AntiTilingMode;
  readonly specularAa?: boolean;
  readonly diffuseRoughness?: number;
  readonly microDetail?: boolean;
  readonly microDetailScale?: number;
  readonly microDetailStrength?: number;
  readonly curvatureWear?: boolean;
  readonly curvatureWearStrength?: number;
  readonly cavityAoStrength?: number;
  readonly macroBreakup?: boolean;
  readonly fxMode?: AnimFxMode;
  readonly dissolveScale?: number;
  readonly material?: ShapeMaterialSpec;
}

export interface SceneHeroArchetypeSpec {
  readonly meshId: number;
  readonly url: string;
  readonly nodeName?: string;
  readonly maxBones?: number;
  readonly maxInstances?: number;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
}

export interface SceneEntitySpec {
  readonly id: string;
  readonly prefab?: string;
  readonly parent?: string;
  readonly shape?: string | number;
  readonly asset?: string;
  readonly assetId?: string;
  readonly mesh?: string;
  readonly meshUrl?: string;
  readonly vat?: string;
  readonly vatUrl?: string;
  readonly gcol?: string;
  readonly position?: readonly [number, number, number];
  readonly rotation?: readonly [number, number, number, number];
  readonly scale?: number;
  readonly localPose?: LocalPoseOptions;
  readonly inheritRotation?: boolean;
  readonly inheritScale?: boolean;
  readonly keepWorldPose?: boolean;
  readonly tags?: number | readonly (string | number)[];
  readonly collisionEvents?: boolean;
  readonly collisionGroup?: string;
  readonly group?: string;
  readonly collision?: 'solid' | 'visual-only' | 'none' | { readonly group?: string };
  readonly allowVisualScaleMismatch?: boolean;
  readonly bodyConfig?: BodyConfigOptions;
  readonly ai?: AiAgentOptions & { readonly autoTarget?: boolean; readonly faction?: number; readonly threatWeight?: number };
  readonly anim?: {
    readonly clipA?: number;
    readonly clipB?: number;
    readonly rate?: number;
    readonly phase?: number;
    readonly blend?: number;
    readonly variation?: number;
    readonly archetype?: number;
    readonly loop?: boolean;
    readonly hero?: boolean;
    readonly emitEvents?: boolean;
  };
  readonly emitter?:
    | string
    | {
        readonly sound: string;
        readonly bus?: BusName;
        readonly gain?: number;
        readonly pitch?: number;
        readonly loop?: boolean;
        readonly durationTicks?: number;
      };
  readonly audio?:
    | string
    | {
        readonly sound: string;
        readonly bus?: BusName;
        readonly gain?: number;
        readonly pitch?: number;
        readonly loop?: boolean;
        readonly durationTicks?: number;
      };
}

export interface SceneCameraSpec {
  readonly position: readonly [number, number, number];
  readonly rotation?: readonly [number, number, number, number];
  readonly lookAt?: readonly [number, number, number];
  readonly fov?: number;
}

export interface SceneCameraWaypoint extends SceneCameraSpec {
  readonly name?: string;
  readonly dwellSeconds?: number;
}

export interface GerrySceneV1 {
  readonly schema: 'gerry.scene/1';
  readonly dim?: 2 | 3;
  readonly gcol?: string;
  readonly preloadAllLods?: boolean;
  readonly vfx?: ReadonlyArray<unknown> | Readonly<Record<string, unknown>>;
  readonly emitters?: ReadonlyArray<unknown>;
  readonly environment?: SceneEnvironmentSpec;
  readonly collision?: {
    readonly gcolUrl?: string;
    readonly gcol?: string;
    readonly url?: string;
    readonly path?: string;
    readonly file?: string;
    readonly groups?:
      | Readonly<Record<string, number | SceneCollisionGroupSpec>>
      | ReadonlyArray<string | SceneCollisionGroupSpec>;
  };
  readonly staticChunks?: ReadonlyArray<SceneStaticChunkSpec>;
  readonly lights?: ReadonlyArray<SceneDynamicLightSpec>;
  readonly decals?:
    | ReadonlyArray<SceneProjectedDecalSpec>
    | {
        readonly atlas?: {
          readonly albedoUrl: string;
          readonly normalUrl?: string;
          readonly ormUrl?: string;
        };
        readonly items?: ReadonlyArray<SceneProjectedDecalSpec>;
      };
  readonly assets?: Readonly<Record<string, unknown>> & {
    readonly shapes?: Readonly<Record<string, ShapeSpec>>;
    readonly vatArchetypes?: Readonly<Record<string, SceneVatArchetypeSpec>> | ReadonlyArray<SceneVatArchetypeSpec>;
    readonly heroArchetypes?: Readonly<Record<string, SceneHeroArchetypeSpec>> | ReadonlyArray<SceneHeroArchetypeSpec>;
    readonly sounds?: Readonly<Record<string, SoundSource>>;
  };
  readonly nav?: {
    readonly originX: number;
    readonly originZ: number;
    readonly cellM: number;
    readonly w: number;
    readonly h: number;
    readonly avoidance?: {
      readonly enabled: boolean;
      readonly focusX?: number;
      readonly focusZ?: number;
      readonly radius?: number;
      readonly maxNear?: number;
    };
    readonly goals?: ReadonlyArray<{
      readonly slot?: number;
      readonly x: number;
      readonly z: number;
      readonly flags?: number;
    }>;
    readonly stamps?: ReadonlyArray<{
      readonly x: number;
      readonly z: number;
      readonly radius: number;
      readonly cost: number;
      readonly id?: number;
    }>;
  };
  readonly ai?: {
    readonly qualityTier?: AiQualityTierName | number;
    readonly budget?: AiBudgetOverrides;
    readonly debugMask?: number;
    readonly factions?: ReadonlyArray<{
      readonly a: number;
      readonly b: number;
      readonly relation: number;
      readonly symmetric?: boolean;
    }>;
    readonly archetypes?: ReadonlyArray<{
      readonly id: number;
      readonly spec: AiArchetypeDefSpec;
    }>;
  };
  readonly audio?: {
    readonly reverbZones?:
      | Readonly<Record<string, AudioReverbParams>>
      | ReadonlyArray<AudioReverbParams & { readonly name: string }>;
    readonly defaultReverbZone?: string;
    readonly emitters?:
      | Readonly<
          Record<
            string,
            {
              readonly id?: string;
              readonly sound?: string;
              readonly asset?: string;
              readonly url?: string;
              readonly path?: string;
              readonly file?: string;
              readonly builtin?: boolean | string;
              readonly position?: readonly [number, number, number];
              readonly entity?: string;
              readonly attach?: string;
              readonly bus?: BusName;
              readonly gain?: number;
              readonly pitch?: number;
              readonly loop?: boolean;
              readonly durationTicks?: number;
            }
          >
        >
      | ReadonlyArray<{
          readonly id?: string;
          readonly sound?: string;
          readonly asset?: string;
          readonly url?: string;
          readonly path?: string;
          readonly file?: string;
          readonly builtin?: boolean | string;
          readonly position?: readonly [number, number, number];
          readonly entity?: string;
          readonly attach?: string;
          readonly bus?: BusName;
          readonly gain?: number;
          readonly pitch?: number;
          readonly loop?: boolean;
          readonly durationTicks?: number;
        }>;
  };
  readonly prefabs?: Readonly<Record<string, Partial<SceneEntitySpec>>>;
  readonly entities?: ReadonlyArray<SceneEntitySpec>;
  readonly cameras?: {
    readonly main?: SceneCameraSpec;
    readonly waypoints?: ReadonlyArray<SceneCameraWaypoint>;
    readonly [name: string]: unknown;
  };
}

export interface SceneFacade {
  load(urlOrData: string | GerrySceneV1 | ArrayBuffer | Uint8Array): Promise<GerrySceneV1>;
  setGroup(nameOrId: string | number, enabled: boolean, gain?: number): boolean;
  setReverbZone(name: string): boolean;
  emitterVoice(id: string): VoiceId | undefined;
  setLights(lights: readonly SceneDynamicLightSpec[]): void;
  setDecals(decals: readonly SceneProjectedDecalSpec[]): void;
  setNodePose(
    name: string,
    x: number,
    y: number,
    z: number,
    qx?: number,
    qy?: number,
    qz?: number,
    qw?: number,
    scale?: number,
  ): boolean;
  setNodeOffset(
    name: string,
    dx: number,
    dy: number,
    dz: number,
    qx?: number,
    qy?: number,
    qz?: number,
    qw?: number,
    scale?: number,
  ): boolean;
  entity(id: string): Entity | undefined;
  entitiesByTag(tagOrName: string | number): readonly Entity[];
  setLook(patch: LookDevPatch): void;
  applyLookPreset(preset: LookPresetName): void;
  getLook(): LookDevConfig;
  getChunkLodUrls?(chunkId: string): readonly string[] | undefined;
  streamChunkLod?(
    chunkId: string,
    lodIndex?: number,
    opts?: { readonly swap?: boolean },
  ): Promise<boolean>;
  readonly cameras: Readonly<Record<string, SceneCameraSpec>>;
  readonly waypoints: readonly SceneCameraWaypoint[];
  readonly data: GerrySceneV1 | null;
}

export interface GameplayEngineHost extends EngineGameHost {
  setLook(patch: LookDevPatch | LookPresetName): LookDevConfig;
  applyLookPreset(preset: LookPresetName): LookDevConfig;
  getLook(): LookDevConfig;
}

export interface GameConfig {
  readonly hostMode: 'worker-sab' | 'main-fallback';
  readonly dim: 2 | 3;
  readonly quality: QualityPreset;
  readonly aiQuality: AiQualityTierName;
  readonly mobilePreset: boolean;
  readonly seed: number;
  readonly tour: boolean;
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
  readonly config: GameConfig;
  readonly rendering?: {
    readonly enableIndirectCulling?: boolean;
    readonly indirectCullingMinInstances?: number;
  };
  readonly world: World;
  readonly audio: Audio;
  readonly input: Input;
  readonly camera: Camera;
  readonly time: Time;
  readonly ui: UiFacade<M>;
  readonly ai: AiFacade;
  readonly scene: SceneFacade;
  readonly vfx: VfxFacade;
  readonly commands: CommandsFacade<M>;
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
  readonly setup: (g: GameContext<M>) => void | Promise<void>;
}

export type LazyGameLoader<M extends GameManifest = GameManifest> = () => Promise<
  GameDefinition<M> | { readonly default: GameDefinition<M> }
>;

export interface CreateGameOptions<M extends GameManifest = GameManifest> {
  readonly canvas: HTMLCanvasElement;
  readonly game: GameDefinition<M> | LazyGameLoader<M>;
  readonly manifest?: M;
  readonly worker?: () => Worker;
  readonly wasmBaseUrl?: string;
  readonly uiMount?: HTMLElement;
  readonly dim?: 2 | 3;
  readonly probe?: boolean;
  readonly inspector?: boolean;
  readonly quality?: QualityPreset;
  readonly aiQuality?: AiQualityTierName;
  readonly seed?: number;
  readonly tour?: boolean;
  readonly skipDefaultStaticArchitectureMesh?: boolean;
  readonly enableIndirectCulling?: boolean;
  readonly indirectCullingMinInstances?: number;
  readonly autoLockOnCanvasClick?: boolean;
  readonly polish?: PolishConfig;
  readonly lockCull?: boolean;
  readonly loadingScreen?: LoadingScreenOptions | boolean;
  readonly onBootProgress?: (info: BootProgressInfo) => void;
  readonly sceneUrl?: string;
  readonly sceneGcolBytes?: Uint8Array;
  readonly sceneBundleBytes?: ArrayBuffer | Uint8Array;
  readonly navDebugSlot?: number;
  readonly navDebugLayer?: number;
  readonly onUiState?: (slots: Float32Array) => void;
  readonly onUiEvent?: (kind: number | string, payload?: unknown) => void;
  readonly onAnimMarker?: AnimMarkerListener;
  readonly onRuntimeError?: (err: Error) => void;
  readonly strict?: StrictMode;
  readonly onDiagnostic?: (diag: GerryDiagnostic) => void;
}

export type DualSenseTriggerConfig =
  | AdaptiveTriggerEffect
  | {
      readonly left?: AdaptiveTriggerEffect;
      readonly right?: AdaptiveTriggerEffect;
    };

export interface GameHandle<M extends GameManifest = GameManifest> {
  readonly hostMode: 'worker-sab' | 'main-fallback';
  readonly backend: RenderBackendKind;
  readonly inputTransport: InputTransport;
  readonly uiOverlay: EngineUiOverlay;
  readonly touchControls: TouchControls;
  readonly ready: Promise<void>;
  readonly nav: EngineNavApi;
  readonly ai: EngineAiBridgeApi;
  readonly probe: EngineStateProbe;
  readonly inspector?: EngineInspectorController;
  send<K extends keyof CommandMapOf<M> & string>(
    name: K,
    ...args: CommandSendArgs<CommandPayloadOf<CommandMapOf<M>[K]>>
  ): void;
  call<K extends keyof CommandMapOf<M> & string>(
    name: K,
    ...args: CommandCallArgs<CommandPayloadOf<CommandMapOf<M>[K]>>
  ): Promise<CommandResultOf<CommandMapOf<M>[K]>>;
  readUiState(out?: Float32Array): Float32Array;
  getMetrics(): EngineRuntimeMetrics;
  requestMetrics(timeoutMs?: number): Promise<EngineRuntimeMetrics>;
  requestNavSnapshot(timeoutMs?: number): Promise<EngineNavSnapshot>;
  requestAiSnapshot(timeoutMs?: number): Promise<EngineAiSnapshot>;
  readWorldStateHash(timeoutMs?: number): string | Promise<string>;
  resumeAudio(): Promise<void>;
  toggleHud(): void;
  setNavDebug(config: boolean | NavDebugLayerOptions): void;
  setDebugDraw(enabled: boolean, categoryMask?: number): void;
  setPaused(paused: boolean): void;
  setAutoLockOnCanvasClick(enabled: boolean): void;
  setLockCull(locked: boolean): void;
  getLockCull(): boolean;
  setGtaoEnabled(enabled: boolean): void;
  setLook(patch: LookDevPatch | LookPresetName): LookDevConfig;
  applyLookPreset(preset: LookPresetName): LookDevConfig;
  getLook(): LookDevConfig;
  setDynamicLights(lights: readonly DynamicLightDesc[]): void;
  setProjectedDecals(decals: readonly ProjectedDecalDesc[]): void;
  triggerDualRumble(strong: number, weak: number, durationMs?: number): Promise<boolean>;
  setDualSenseTriggers(cfg: DualSenseTriggerConfig): Promise<boolean>;
  dispose(): Promise<void>;
}

export type UiSlotCount = typeof GAME_UI_SLOTS;

export interface GerryReplayAxisInput {
  readonly moveX?: number;
  readonly moveY?: number;
  readonly lookX?: number;
  readonly lookY?: number;
  readonly triggerL?: number;
  readonly triggerR?: number;
}

export interface GerryReplayCommandEntry {
  readonly name: string;
  readonly payload?: unknown;
}

export interface GerryReplayTick {
  readonly tick: number;
  readonly dt?: number;
  readonly actions?: readonly string[];
  readonly axes?: GerryReplayAxisInput;
  readonly lookDelta?: readonly [number, number];
  readonly commands?: readonly GerryReplayCommandEntry[];
}

export interface GerryReplayCheckpoint {
  readonly tick: number;
  readonly stateHash: string;
  readonly entityCount?: number;
  readonly awakeBodies?: number;
}

export interface GerryReplayTraceV1 {
  readonly schema: 'gerry.trace/1';
  readonly abiVersion: number | string;
  readonly dim: 2 | 3;
  readonly seed: number;
  readonly sceneHash: string | null;
  readonly deterministicWasm: boolean;
  readonly ticks: readonly GerryReplayTick[];
  readonly checkpoints: readonly GerryReplayCheckpoint[];
}

export interface EntityPoseDiff {
  readonly entity: Entity;
  readonly index: number;
  readonly sceneId?: string;
  readonly expected: readonly [number, number, number];
  readonly actual: readonly [number, number, number];
  readonly deltaM: number;
}

export interface DeterminismVerificationResult {
  readonly ok: boolean;
  readonly deterministicWasm: boolean;
  readonly abiVersion: number | string;
  readonly dim: 2 | 3;
  readonly seed: number;
  readonly expectedHash: string;
  readonly actualHash: string;
  readonly firstDivergentTick: number | null;
  readonly entityPoseDiffs: readonly EntityPoseDiff[];
  readonly warnings: readonly string[];
}

export interface RecordedAudioEvent {
  readonly kind: 'play3d' | 'play2d' | 'stop' | 'busGain' | 'busLpf' | 'reverb';
  readonly tick: number;
  readonly voiceId?: VoiceId;
  readonly soundId?: SoundId;
  readonly bus?: BusName | 'master';
  readonly gain?: number;
  readonly pitch?: number;
  readonly loop?: boolean;
  readonly x?: number;
  readonly y?: number;
  readonly z?: number;
  readonly attach?: Entity;
  readonly fadeMs?: number;
  readonly paramId?: number;
  readonly valueF32?: number;
  readonly smoothMs?: number;
}

export interface HeadlessInputFrame {
  readonly actions?: readonly string[];
  readonly axes?: GerryReplayAxisInput;
  readonly lookDelta?: readonly [number, number];
}

export interface HeadlessGameOptions<M extends GameManifest = GameManifest> {
  readonly game: GameDefinition<M> | LazyGameLoader<M>;
  readonly manifest?: M;
  readonly dim?: 2 | 3;
  readonly seed?: number;
  readonly quality?: QualityPreset;
  readonly aiQuality?: AiQualityTierName;
  readonly wasmBytes?: Uint8Array | ArrayBuffer;
  readonly wasmDir?: string;
  readonly rootDir?: string;
  readonly deterministicWasm?: boolean;
  readonly recordTrace?: boolean;
  readonly checkpointIntervalTicks?: number;
  readonly scenePath?: string;
  readonly sceneUrl?: string;
  readonly sceneData?: GerrySceneV1;
  readonly sceneGcolBytes?: Uint8Array;
  readonly sceneBundleBytes?: ArrayBuffer | Uint8Array;
  readonly audioDsp?: boolean;
  readonly recordAudioPcm?: boolean;
  readonly strict?: StrictMode;
  readonly onDiagnostic?: (diag: GerryDiagnostic) => void;
  readonly onUiState?: (slots: Float32Array) => void;
  readonly onUiEvent?: (kind: number | string, payload?: unknown) => void;
  readonly onAnimMarker?: AnimMarkerListener;
  readonly onRuntimeError?: (err: Error) => void;
}

export interface HeadlessSnapshot {
  readonly tick: number;
  readonly frame: number;
  readonly dim: 2 | 3;
  readonly seed: number;
  readonly abiVersion: number;
  readonly stateHash: string;
  readonly stats: WorldStats;
  readonly uiState: Float32Array;
  readonly entities: readonly LiveEntityRecord[];
  readonly audioEvents: readonly RecordedAudioEvent[];
  readonly diagnostics: readonly GerryDiagnostic[];
}

export type SpatialOracleCategory =
  | 'spawn_in_solid'
  | 'spawn_in_void'
  | 'spawn_on_nav_wall'
  | 'nav_disconnected'
  | 'settle_drift'
  | 'penetration'
  | 'raycast_self_hit';

export type SpatialOracleSeverity = 'error' | 'warn';

export interface SpatialOracleFinding {
  readonly category: SpatialOracleCategory;
  readonly severity: SpatialOracleSeverity;
  readonly entity?: Entity;
  readonly index?: number;
  readonly sceneId?: string;
  readonly otherEntity?: Entity;
  readonly otherSceneId?: string;
  readonly message: string;
  readonly position?: readonly [number, number, number];
  readonly value?: number;
}

export interface CheckSpawnsOptions {
  readonly maxFloorDropM?: number;
  readonly ignoreIds?: readonly string[];
}

export interface CheckSettleStabilityOptions {
  readonly ticks?: number;
  readonly maxDriftM?: number;
  readonly maxSpeedMps?: number;
  readonly ignoreIds?: readonly string[];
}

export interface CheckPenetrationsOptions {
  readonly marginM?: number;
  readonly maxHitsPerEntity?: number;
  readonly ignoreIds?: readonly string[];
}

export interface RaycastSelfHitResult {
  readonly ok: boolean;
  readonly hit: boolean;
  readonly toi?: number;
  readonly hitEntity?: Entity;
  readonly message?: string;
}

export interface SpatialOracleRunAllOptions {
  readonly spawns?: CheckSpawnsOptions;
  readonly navPairs?: ReadonlyArray<
    | readonly [number, number, number, number]
    | { readonly x0: number; readonly z0: number; readonly x1: number; readonly z1: number }
  >;
  readonly settle?: CheckSettleStabilityOptions;
  readonly penetrations?: CheckPenetrationsOptions;
  readonly raycastSelfHitChecks?: ReadonlyArray<{
    readonly originEntity: Entity;
    readonly direction: readonly [number, number, number];
    readonly maxToi?: number;
  }>;
}

export interface SpatialOracleReport {
  readonly ok: boolean;
  readonly summary: {
    readonly total: number;
    readonly errors: number;
    readonly warnings: number;
    readonly checkedEntities: number;
  };
  readonly findings: readonly SpatialOracleFinding[];
  readonly diagnostics: readonly GerryDiagnostic[];
}

export interface SpatialOracle {
  checkSpawns(opts?: CheckSpawnsOptions): SpatialOracleFinding[];
  checkNavConnectivity(
    pairs: ReadonlyArray<
      | readonly [number, number, number, number]
      | { readonly x0: number; readonly z0: number; readonly x1: number; readonly z1: number }
    >,
  ): SpatialOracleFinding[];
  checkSettleStability(opts?: CheckSettleStabilityOptions): SpatialOracleFinding[];
  checkPenetrations(opts?: CheckPenetrationsOptions): SpatialOracleFinding[];
  assertNoRaycastSelfHit(
    originEntity: Entity,
    direction: readonly [number, number, number],
    maxToi?: number,
  ): RaycastSelfHitResult;
  runAll(opts?: SpatialOracleRunAllOptions): SpatialOracleReport;
}

export interface AudioProofOptions {
  readonly captureWav?: boolean;
}

export interface AudioProofTelemetry {
  readonly activeVoices: number;
  readonly underruns: number;
  readonly droppedPackets: number;
  readonly peakL: number;
  readonly peakR: number;
}

export interface AudioProofMetrics {
  readonly peakL: number;
  readonly peakR: number;
  readonly rmsL: number;
  readonly rmsR: number;
  readonly stereoDiffEnergy: number;
  readonly clippedSamples: number;
  readonly nonFiniteSamples: number;
  readonly totalFrames: number;
}

export interface AudioProofReport {
  readonly enabled: boolean;
  readonly telemetry: AudioProofTelemetry;
  readonly metrics: AudioProofMetrics;
  readonly wavBase64?: string;
}

export interface HeadlessGameSession<M extends GameManifest = GameManifest> {
  readonly hostMode: 'headless';
  readonly dim: 2 | 3;
  readonly seed: number;
  readonly abiVersion: number;
  readonly deterministicWasm: boolean;
  readonly game: GameContext<M>;
  readonly audioEvents: readonly RecordedAudioEvent[];
  readonly diagnostics: readonly GerryDiagnostic[];
  setInput(frame: HeadlessInputFrame): void;
  send<K extends keyof CommandMapOf<M> & string>(
    name: K,
    ...args: CommandSendArgs<CommandPayloadOf<CommandMapOf<M>[K]>>
  ): void;
  call<K extends keyof CommandMapOf<M> & string>(
    name: K,
    ...args: CommandCallArgs<CommandPayloadOf<CommandMapOf<M>[K]>>
  ): Promise<CommandResultOf<CommandMapOf<M>[K]>>;
  step(ticks?: number, dtSeconds?: number): void;
  runTrace(trace: GerryReplayTraceV1): Promise<GerryReplayTraceV1>;
  exportTrace(): GerryReplayTraceV1;
  stateHash(): string;
  snapshot(): HeadlessSnapshot;
  audioProof(opts?: AudioProofOptions): AudioProofReport;
  oracle(): SpatialOracle;
  setLook(patch: LookDevPatch | LookPresetName): LookDevConfig;
  applyLookPreset(preset: LookPresetName): LookDevConfig;
  getLook(): LookDevConfig;
  dispose(): Promise<void>;
}
