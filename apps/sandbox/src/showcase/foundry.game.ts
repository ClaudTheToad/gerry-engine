import {
  AI_AGENT_FLAG_ALERTS_SQUAD,
  AI_AGENT_FLAG_NAV,
  AI_AGENT_FLAG_TARGETABLE,
  AI_AGENT_FLAG_USES_ATTACK_TOKENS,
  AiLodTier,
  InputAction,
  PQ_FLAG_SOLID,
} from '@gerry-engine/abi';
import { computeDopplerPitch, createDefaultDopplerSettings } from '@gerry-engine/audio';
import {
  AiBrainKind,
  NONE_ENTITY,
  defineGame,
  type ActionId,
  type AiRole,
  type CharacterState,
  type EmitterHandle,
  type Entity,
  type RayHit,
  type SceneDynamicLightSpec,
  type SceneProjectedDecalSpec,
  type SoundId,
  type TrailHandle,
} from '@gerry-engine/gameplay';
import { FOUNDRY_MANIFEST } from './foundry.manifest';

const MAX_WAYPOINTS = 4;
const DOOR_SLIDE_DISTANCE_M = 2.65;
const DOOR_SPEED_PER_SEC = 1.6;
const TOUR_TRANSITION_S = 1.4;
const DEFAULT_TOUR_DWELL_S = 14.0;
const TOKEN_CYCLE: readonly number[] = [3, 4, 5, 6, 7, 8, 1, 2];
const DRONE_ROLES: readonly AiRole[] = ['vanguard', 'flanker', 'suppressor', 'scout', 'guard'];

const ACTION_ABILITY1 = InputAction.Ability1 as ActionId;
const ACTION_ABILITY2 = InputAction.Ability2 as ActionId;

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function cubicEaseInOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) * 0.5;
}

function hash01(idx: number, seed: number): number {
  let x = (Math.imul(idx + 1, 0x9e3779b1) ^ seed) >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x ^= x >>> 16;
  return (x >>> 0) / 4294967296;
}

const FOUNDRY_PILLARS: ReadonlyArray<readonly [number, number]> = [
  [-11.5, 8.0],
  [11.5, 8.0],
  [-11.5, -4.0],
  [11.5, -4.0],
  [-11.5, -15.0],
  [11.5, -15.0],
  [-25.5, 4.0],
  [25.5, 4.0],
];

const FOUNDRY_BAY_FALLBACKS: ReadonlyArray<ReadonlyArray<readonly [number, number]>> = [
  [
    [-15.5, 9.5],
    [-15.5, -1.5],
    [-23.5, -8.5],
    [-15.5, -18.5],
  ],
  [
    [15.5, 9.5],
    [15.5, -1.5],
    [23.5, -8.5],
    [15.5, -18.5],
  ],
  [
    [-15.5, -21.5],
    [-8.5, -21.5],
    [-23.5, -21.5],
    [-15.5, -14.5],
  ],
  [
    [15.5, -21.5],
    [8.5, -21.5],
    [23.5, -21.5],
    [15.5, -14.5],
  ],
];

function isValidFoundryDroneSpawn(x: number, z: number): boolean {
  // Hall interior excluding perimeter walls + pilasters (`X in [-28.2, 28.2], Z in [-28.2, 16.0]`)
  if (x < -28.2 || x > 28.2 || z < -28.2 || z > 16.0) return false;
  // Central foreground prospect aisle (keeps SECTOR 01, oil puddle, hazard strip, secBot & Dais step readable)
  if (Math.abs(x) < 6.5 && z > -8.0 && z < 16.0) return false;
  // Dais_Center + Teleporter_Pad
  if (x >= -6.8 && x <= 6.8 && z >= -10.8 && z <= 2.8) return false;
  // Arch_Dais_Step_S
  if (x >= -3.8 && x <= 3.8 && z >= 1.5 && z <= 4.4) return false;
  // All 8 Hall Pillars (`1.45 m` plinth + `0.45 m` NavGrid inflate + cell snap clearance)
  for (let p = 0; p < FOUNDRY_PILLARS.length; p++) {
    const [px, pz] = FOUNDRY_PILLARS[p]!;
    if (Math.abs(x - px) < 2.35 && Math.abs(z - pz) < 2.35) return false;
  }
  // Catwalk Ramp ground hulls (`y <= 2.2`) & support columns
  const absX = Math.abs(x);
  if (absX >= 17.3 && absX <= 22.7 && z >= 1.8 && z <= 8.8) return false;
  if (
    absX >= 17.2 &&
    absX <= 22.8 &&
    ((z >= -20.6 && z <= -18.4) || (z >= -12.6 && z <= -10.4) || (z >= -4.3 && z <= -2.1))
  ) {
    return false;
  }
  // Prop_Airlock_Generator (guarded even outside airlock bounds)
  if (x >= -4.8 && x <= -2.4 && z >= 22.8 && z <= 25.2) return false;
  // secBot (`[-1.0, 0.0, 7.6]`, `3.33x3.18 m`) & Kinetic Rig / sleeping barrel stack zone
  if (x >= -2.9 && x <= 0.9 && z >= 5.7 && z <= 9.5) return false;
  if (x >= -8.6 && x <= -1.9 && z >= 3.8 && z <= 7.8) return false;
  return true;
}

function sampleValidFoundrySpawn(idx: number, seed: number): [number, number] {
  // Vanguard Squad Commanders (0..3) lead outer wing bays (clear catwalk rail + +/-12m pillars + center aisle)
  if (idx < 4) {
    const west = (idx & 1) === 0;
    const minX = west ? -18.5 : 15.8;
    const spanX = 2.7;
    for (let attempt = 0; attempt < 24; attempt++) {
      const hBase = idx + attempt * 104_729;
      const x = minX + hash01(hBase, seed) * spanX;
      const z = 7.0 + hash01(hBase + 17_389, seed) * 4.8;
      if (isValidFoundryDroneSpawn(x, z)) {
        return [x, z];
      }
    }
    const cx = west ? -17.0 : 17.0;
    if (isValidFoundryDroneSpawn(cx, 9.2)) return [cx, 9.2];
  }

  // Distribute remaining swarm evenly across 4 wing/perimeter staging bays (0=West, 1=East, 2=NW Reactor, 3=NE Reactor)
  const bay = idx & 3;
  const minX = bay === 0 ? -27.5 : bay === 1 ? 7.8 : bay === 2 ? -27.5 : 4.5;
  const maxX = bay === 0 ? -7.8 : bay === 1 ? 27.5 : bay === 2 ? -4.5 : 27.5;
  const minZ = bay < 2 ? -24.0 : -27.5;
  const maxZ = bay < 2 ? 13.0 : -12.0;
  const spanX = maxX - minX;
  const spanZ = maxZ - minZ;

  for (let attempt = 0; attempt < 24; attempt++) {
    const hBase = idx + attempt * 104_729;
    const u = hash01(hBase, seed);
    const v = hash01(hBase + 17_389, seed);
    const x = minX + u * spanX;
    const z = minZ + v * spanZ;
    if (isValidFoundryDroneSpawn(x, z)) {
      return [x, z];
    }
  }
  const bayFallbacks = FOUNDRY_BAY_FALLBACKS[bay]!;
  const lane = bayFallbacks[(idx >> 2) % bayFallbacks.length]!;
  const jx = (hash01(idx + 50_021, seed) - 0.5) * 1.2;
  const jz = (hash01(idx + 99_991, seed) - 0.5) * 1.2;
  const fx = lane[0] + jx;
  const fz = lane[1] + jz;
  return isValidFoundryDroneSpawn(fx, fz) ? [fx, fz] : [lane[0], lane[1]];
}

function computeLookAtQuatInto(
  px: number,
  py: number,
  pz: number,
  tx: number,
  ty: number,
  tz: number,
  out: Float64Array,
): void {
  let fx = tx - px;
  let fy = ty - py;
  let fz = tz - pz;
  const fLen = Math.hypot(fx, fy, fz);
  if (fLen <= 1e-6) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    out[3] = 1;
    return;
  }
  fx /= fLen;
  fy /= fLen;
  fz /= fLen;

  const zx = -fx;
  const zy = -fy;
  const zz = -fz;

  let rx = zz;
  let ry = 0;
  let rz = -zx;
  const rLen = Math.hypot(rx, ry, rz);
  if (rLen > 1e-6) {
    rx /= rLen;
    ry /= rLen;
    rz /= rLen;
  } else {
    rx = 1;
    ry = 0;
    rz = 0;
  }

  const ux = zy * rz - zz * ry;
  const uy = zz * rx - zx * rz;
  const uz = zx * ry - zy * rx;

  let qx: number;
  let qy: number;
  let qz: number;
  let qw: number;
  const trace = rx + uy + zz;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    qw = 0.25 / s;
    qx = (uz - zy) * s;
    qy = (zx - rz) * s;
    qz = (ry - ux) * s;
  } else if (rx > uy && rx > zz) {
    const s = 2.0 * Math.sqrt(1.0 + rx - uy - zz);
    qw = (uz - zy) / s;
    qx = 0.25 * s;
    qy = (ux + ry) / s;
    qz = (zx + rz) / s;
  } else if (uy > zz) {
    const s = 2.0 * Math.sqrt(1.0 + uy - rx - zz);
    qw = (zx - rz) / s;
    qx = (ux + ry) / s;
    qy = 0.25 * s;
    qz = (zy + uz) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + zz - rx - uy);
    qw = (ry - ux) / s;
    qx = (zx + rz) / s;
    qy = (zy + uz) / s;
    qz = 0.25 * s;
  }

  const qLen = Math.hypot(qx, qy, qz, qw);
  if (qLen > 1e-8) {
    qx /= qLen;
    qy /= qLen;
    qz /= qLen;
    qw /= qLen;
  }
  out[0] = qx;
  out[1] = qy;
  out[2] = qz;
  out[3] = qw;
}

function slerpQuatInto(
  a: Float64Array,
  b: Float64Array,
  t: number,
  out: Float64Array,
): void {
  const ax = a[0]!;
  const ay = a[1]!;
  const az = a[2]!;
  const aw = a[3]!;
  let bx = b[0]!;
  let by = b[1]!;
  let bz = b[2]!;
  let bw = b[3]!;

  let cosHalfTheta = ax * bx + ay * by + az * bz + aw * bw;
  if (cosHalfTheta < 0) {
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
    cosHalfTheta = -cosHalfTheta;
  }

  let wa: number;
  let wb: number;
  if (cosHalfTheta >= 0.9995) {
    wa = 1 - t;
    wb = t;
  } else {
    const sinHalfTheta = Math.sqrt(Math.max(0, 1 - cosHalfTheta * cosHalfTheta));
    if (sinHalfTheta < 1e-5) {
      wa = 1 - t;
      wb = t;
    } else {
      const halfTheta = Math.atan2(sinHalfTheta, cosHalfTheta);
      wa = Math.sin((1 - t) * halfTheta) / sinHalfTheta;
      wb = Math.sin(t * halfTheta) / sinHalfTheta;
    }
  }

  let ox = wa * ax + wb * bx;
  let oy = wa * ay + wb * by;
  let oz = wa * az + wb * bz;
  let ow = wa * aw + wb * bw;
  const len = Math.hypot(ox, oy, oz, ow);
  if (len > 1e-8) {
    ox /= len;
    oy /= len;
    oz /= len;
    ow /= len;
  }
  out[0] = ox;
  out[1] = oy;
  out[2] = oz;
  out[3] = ow;
}

function yawPitchToQuat(yawRad: number, pitchRad: number): [number, number, number, number] {
  const cy = Math.cos(yawRad * 0.5);
  const sy = Math.sin(yawRad * 0.5);
  const cp = Math.cos(pitchRad * 0.5);
  const sp = Math.sin(pitchRad * 0.5);
  return [sp * cy, sy * cp, -sp * sy, cy * cp];
}

function buildBaselineLightRig(mobilePreset: boolean): SceneDynamicLightSpec[] {
  const lights: SceneDynamicLightSpec[] = [
    // [0] Sweeping Gantry Searchlight (Shadowed 512px)
    {
      type: 'spot',
      position: [0.0, 12.4, 2.5],
      direction: [0.0, -0.82, -0.56],
      color: '#7dd3fc',
      intensity: 145.0,
      radius: 38.0,
      angle: 0.58,
      penumbra: 0.35,
      castShadow: true,
      shadowResolution: 512,
      shadowBias: -0.0005,
      shadowNormalBias: 0.025,
    },
    // [1] Airlock warm sconces + threshold pool
    { type: 'point', position: [0.0, 4.2, 29.0], color: '#ffb469', intensity: 36.0, radius: 18.0 },
    { type: 'point', position: [0.0, 4.2, 24.0], color: '#ffb469', intensity: 34.0, radius: 18.0 },
    { type: 'point', position: [0.0, 4.2, 19.6], color: '#fdba74', intensity: 32.0, radius: 16.0 },
    { type: 'point', position: [1.9, 1.65, 19.3], color: '#fb7185', intensity: 8.5, radius: 7.0 },
    // [5] Central Reactor Core + North Gantry
    { type: 'point', position: [0.0, 3.2, -4.0], color: '#22d3ee', intensity: 92.0, radius: 36.0 },
    { type: 'point', position: [0.0, 10.5, -22.5], color: '#38bdf8', intensity: 56.0, radius: 40.0 },
    // [7] Kinetic Rig & Turret Bay Lighting
    { type: 'point', position: [-5.2, 5.2, 4.8], color: '#f59e0b', intensity: 32.0, radius: 18.0 },
    { type: 'point', position: [4.2, 3.2, 1.4], color: '#38bdf8', intensity: 28.0, radius: 16.0 },
    // [9..14] Pillar Rune Accents
    { type: 'point', position: [-11.5, 4.2, 8.0], color: '#38bdf8', intensity: 22.0, radius: 15.0 },
    { type: 'point', position: [11.5, 4.2, 8.0], color: '#38bdf8', intensity: 22.0, radius: 15.0 },
    { type: 'point', position: [-11.5, 4.2, -4.0], color: '#f59e0b', intensity: 24.0, radius: 15.0 },
    { type: 'point', position: [11.5, 4.2, -4.0], color: '#f59e0b', intensity: 24.0, radius: 15.0 },
    { type: 'point', position: [-19.8, 5.8, -11.0], color: '#60a5fa', intensity: 26.0, radius: 18.0 },
    { type: 'point', position: [19.8, 5.8, -11.0], color: '#60a5fa', intensity: 26.0, radius: 18.0 },
  ];

  if (!mobilePreset) {
    // 2 additional 512px shadowed spotlights + 4 extra fill lights = 21 baseline desktop lights
    lights.push(
      {
        type: 'spot',
        position: [0.0, 5.0, 22.8],
        direction: [0.0, -0.58, -0.81],
        color: '#fdba74',
        intensity: 88.0,
        radius: 26.0,
        angle: 0.64,
        penumbra: 0.4,
        castShadow: true,
        shadowResolution: 512,
        shadowBias: -0.0005,
        shadowNormalBias: 0.02,
      },
      {
        type: 'spot',
        position: [-7.6, 10.6, 7.2],
        direction: [0.24, -0.88, -0.41],
        color: '#fbbf24',
        intensity: 95.0,
        radius: 28.0,
        angle: 0.56,
        penumbra: 0.35,
        castShadow: true,
        shadowResolution: 512,
        shadowBias: -0.0005,
        shadowNormalBias: 0.025,
      },
      { type: 'point', position: [-11.5, 4.2, -15.0], color: '#38bdf8', intensity: 22.0, radius: 15.0 },
      { type: 'point', position: [11.5, 4.2, -15.0], color: '#38bdf8', intensity: 22.0, radius: 15.0 },
      { type: 'point', position: [-4.2, 2.2, 26.5], color: '#fb923c', intensity: 14.0, radius: 10.0 },
      { type: 'point', position: [4.2, 2.2, 26.5], color: '#fb923c', intensity: 14.0, radius: 10.0 },
    );
  }
  return lights;
}

function buildSurgeLightRig(
  baseLights: readonly SceneDynamicLightSpec[],
  targetCount: number,
  seed: number,
): SceneDynamicLightSpec[] {
  const out = baseLights.map((l) => ({ ...l }));
  const palette = ['#22d3ee', '#f59e0b', '#fb7185', '#34d399', '#a78bfa', '#38bdf8'] as const;
  let i = 0;
  while (out.length < targetCount) {
    const rx = (hash01(i, seed) - 0.5) * 48.0;
    const rz = -25.0 + hash01(i + 9_973, seed) * 41.0;
    const ry = 1.6 + hash01(i + 31_337, seed) * 7.5;
    const color = palette[i % palette.length]!;
    out.push({
      type: 'point',
      position: [rx, ry, rz],
      color,
      intensity: 14.0 + (i % 4) * 4.5,
      radius: 10.5,
    });
    i += 1;
  }
  return out;
}

export const foundryGame = defineGame(FOUNDRY_MANIFEST, (g) => {
  const wpPosX = new Float64Array(MAX_WAYPOINTS);
  const wpPosY = new Float64Array(MAX_WAYPOINTS);
  const wpPosZ = new Float64Array(MAX_WAYPOINTS);
  const wpLookX = new Float64Array(MAX_WAYPOINTS);
  const wpLookY = new Float64Array(MAX_WAYPOINTS);
  const wpLookZ = new Float64Array(MAX_WAYPOINTS);
  const wpDwellS = new Float64Array(MAX_WAYPOINTS);

  const quatA = new Float64Array(4);
  const quatB = new Float64Array(4);
  const quatOut = new Float64Array(4);
  const poseOut = new Float32Array(8);
  const charStateOut: CharacterState = {
    posX: 0,
    posY: 0,
    posZ: 0,
    transX: 0,
    transY: 0,
    transZ: 0,
    grounded: false,
    sliding: false,
  };
  const overlapHits: RayHit[] = [];
  const rayHitOut: RayHit = { entity: NONE_ENTITY, toi: 0, nx: 0, ny: 0, nz: 0 };
  const dopplerSettings = createDefaultDopplerSettings();

  let propEntities: readonly Entity[] = [];
  const droneEntities: Entity[] = [];
  const eliteDrones: Entity[] = [];
  const sleepingStack: Entity[] = [];
  let baseLights: SceneDynamicLightSpec[] = [];
  let surgeLights: SceneDynamicLightSpec[] = [];
  let activeDecals: SceneProjectedDecalSpec[] = [];

  let droneClipState = new Uint8Array(0);
  let droneRates = new Float32Array(0);
  let dronePhaseOffsets = new Float32Array(0);
  let droneLastX = new Float32Array(0);
  let droneLastZ = new Float32Array(0);
  const droneIndexByHandle = new Map<number, number>();
  const agentStateByHandle = new Map<number, number>();

  let playerEntity: Entity = NONE_ENTITY;
  let busterEntity: Entity = NONE_ENTITY;
  let secBotEntity: Entity = NONE_ENTITY;
  let turretWEntity: Entity = NONE_ENTITY;
  let turretEEntity: Entity = NONE_ENTITY;
  let busterCombatAnim = false;
  let secBotCombatAnim = false;
  let turretWCombatAnim = false;
  let turretECombatAnim = false;
  let busterCombatUntilS = -1;
  let secBotCombatUntilS = -1;
  let turretWCombatUntilS = -1;
  let turretECombatUntilS = -1;
  let desiredHeroCombatBits = 0;
  let appliedHeroCombatBits = 0;
  const pendingDroneClipQueue = new Int32Array(256);
  let pendingDroneClipCount = 0;
  const FX_COHORT_MAX = 96;
  const fxEntities = new Int32Array(FX_COHORT_MAX);
  const fxLevels = new Float32Array(FX_COHORT_MAX);
  const fxLastByte = new Uint16Array(FX_COHORT_MAX);
  let fxActiveCount = 0;
  let hasPendingCollisionFx = false;
  let pendingColX = 0;
  let pendingColY = 0;
  let pendingColZ = 0;
  let pendingColDanger = 0;
  let pendingColGain = 0;
  let pendingColPitch = 1;
  let busterState = 0;

  let craneTrolley: Entity = NONE_ENTITY;
  let craneJointSlot = -1;
  let turretBase: Entity = NONE_ENTITY;
  let turretYaw: Entity = NONE_ENTITY;
  let turretPitch: Entity = NONE_ENTITY;
  let turretBarrel: Entity = NONE_ENTITY;
  let beaconEntity: Entity = NONE_ENTITY;
  let laserPulseEntity: Entity = NONE_ENTITY;
  let hazardBarricadeEntity: Entity = NONE_ENTITY;
  let vfxDemoEmitterId: EmitterHandle | null = null;
  let vfxDemoTrailId: TrailHandle | null = null;

  let tourActive = true;
  let doorOpen = false;
  let flankSweepPhase = 0;
  let doorProgress = 0;
  let lastDoorSlide = -1;
  let shockwaveCount = 0;
  let coreVoiceId = -1;
  let wpCount = 0;
  let wpIdx = 0;
  let wpTimerS = 0;
  let droneCount = 4096;
  let richAiCount = 4;

  let hazardStampId = 0;
  let hazardActive = false;
  let tokenCycleIdx = 0;
  let attackTokens = 3;
  let audioMixMode = 0;
  let lightSurgeActive = false;
  let reverbZoneIdx = 0;
  let activeReverbName = 'dry';
  let turretEjected = false;
  let craneDropped = false;
  let charGrounded = true;
  let charSliding = false;
  let rayHitDistM = 0;
  let dopplerActive = false;

  let elapsedS = 0;
  let laserTimerS = 0;
  let footstepTimerS = 0;
  let lastCollisionAudioS = -1;
  let stressQueueRemaining = 0;
  let vatWalkSweepCursor = 0;
  let vatWalkingCount = 0;
  let aiStateMask = 1;
  let aiCombatActive = 0;
  let aiStateTransitions = 0;
  let tickVatClipBudget = 0;

  let fpsYaw = 0;
  let fpsPitch = -0.05;
  let fpsVertVel = 0;
  let moveAxisX = 0;
  let moveAxisY = 0;
  let sprintHeld = false;
  let jumpQueued = false;

  const soundsMap = g.sounds as Readonly<Record<string, SoundId | undefined>>;
  const soundOr = (key: string, fallback: SoundId): SoundId => soundsMap[key] ?? fallback;

  const applyWaypointPose = (idx: number): void => {
    const px = wpPosX[idx]!;
    const py = wpPosY[idx]!;
    const pz = wpPosZ[idx]!;
    computeLookAtQuatInto(
      px,
      py,
      pz,
      wpLookX[idx]!,
      wpLookY[idx]!,
      wpLookZ[idx]!,
      quatOut,
    );
    g.camera.set(px, py, pz, quatOut[0]!, quatOut[1]!, quatOut[2]!, quatOut[3]!);
  };

  const jumpToTourStop = (idx: number): void => {
    const clamped = Math.max(0, Math.min(Math.max(0, wpCount - 1), idx));
    tourActive = true;
    g.camera.useBuiltinFps(false);
    wpIdx = clamped;
    wpTimerS = 0;
    applyWaypointPose(clamped);
  };

  const enterFreeFpsMode = (): void => {
    tourActive = false;
    g.camera.useBuiltinFps(false);
    const cam = g.camera.pose;
    fpsYaw = Math.atan2(-cam.fx, -cam.fz);
    fpsPitch = Math.max(-1.35, Math.min(1.35, Math.asin(Math.max(-0.99, Math.min(0.99, cam.fy)))));
    fpsVertVel = 0;
    if (playerEntity !== NONE_ENTITY) {
      const startY = Math.max(0.9, Math.min(6.0, cam.y - 0.65));
      g.world.teleport(playerEntity, cam.x, startY, cam.z);
    }
  };

  const computeBeaconOrbit = (tS: number): {
    x: number;
    y: number;
    z: number;
    vx: number;
    vy: number;
    vz: number;
  } => {
    const angle = tS * 0.65;
    const radius = 6.2;
    const x = Math.cos(angle) * radius;
    const z = -4.0 + Math.sin(angle) * radius;
    const elevWave = Math.sin(tS * 0.42);
    const y = 5.2 + elevWave * 4.4;
    const vx = -Math.sin(angle) * radius * 0.65;
    const vz = Math.cos(angle) * radius * 0.65;
    const vy = Math.cos(tS * 0.42) * 4.4 * 0.42;
    return { x, y, z, vx, vy, vz };
  };

  const syncUiSlots = (occlusionValue: number): void => {
    const navConnected = g.ai.nav.areConnected(0.0, 24.0, 0.0, 8.0);
    const orb = computeBeaconOrbit(elapsedS);
    const cam = g.camera.pose;
    const dx = orb.x - cam.x;
    const dy = orb.y - cam.y;
    const dz = orb.z - cam.z;
    const horizDist = Math.max(1e-4, Math.hypot(dx, dz));
    const fwdDot = dx * cam.fx + dz * cam.fz;
    const rightDot = dx * -cam.fz + dz * cam.fx;
    const beaconAzimuthRad = Math.atan2(rightDot, fwdDot);
    const beaconElevationDeg = Math.atan2(dy, horizDist) * (180 / Math.PI);

    g.ui.state.doorProgress = doorProgress;
    g.ui.state.isFreeFps = tourActive ? 0 : 1;
    g.ui.state.tourWaypointIdx = wpIdx;
    g.ui.state.droneCount = droneCount;
    g.ui.state.propsCount = propEntities.length;
    g.ui.state.occlusion = occlusionValue;
    g.ui.state.shockwaveCount = shockwaveCount;
    g.ui.state.doorOpen = doorOpen ? 1 : 0;
    g.ui.state.navConnected = navConnected ? 1 : 0;
    g.ui.state.hazardActive = hazardActive ? 1 : 0;
    g.ui.state.attackTokens = attackTokens;
    g.ui.state.audioMixMode = audioMixMode;
    g.ui.state.lightSurgeActive = lightSurgeActive ? 1 : 0;
    g.ui.state.reverbZoneIdx = reverbZoneIdx;
    g.ui.state.beaconAzimuthRad = beaconAzimuthRad;
    g.ui.state.beaconElevationDeg = beaconElevationDeg;
    g.ui.state.turretEjected = turretEjected ? 1 : 0;
    g.ui.state.craneDropped = craneDropped ? 1 : 0;
    g.ui.state.charGrounded = charGrounded ? 1 : 0;
    g.ui.state.charSliding = charSliding ? 1 : 0;
    g.ui.state.rayHitDistM = rayHitDistM;
    g.ui.state.activeLightsCount = lightSurgeActive ? surgeLights.length : baseLights.length;
    g.ui.state.activeDecalsCount = activeDecals.length;
    g.ui.state.dopplerActive = dopplerActive ? 1 : 0;
    g.ui.state.richAiCount = richAiCount;
    g.ui.state.aiStateMask = aiStateMask;
    g.ui.state.aiCombatActive = aiCombatActive;
    g.ui.state.aiVatWalkingCount = vatWalkingCount;
    g.ui.state.aiDistinctRolesCount = DRONE_ROLES.length;
  };

  const syncFoundryNavGoals = (isOpen: boolean, sweepPhase = flankSweepPhase): void => {
    // All 4 NavFieldSolver slots (goal coordinates verified passable on Foundry NavGrid)
    // Slot 0 (Vanguard Breachers, 25%): North Airlock threshold when open, North Dais perimeter when closed
    const eastFlankZ = ((sweepPhase ^ (isOpen ? 1 : 0)) & 1) === 0 ? 6.0 : -18.0;
    const westFlankZ = ((sweepPhase ^ (isOpen ? 0 : 1)) & 1) === 0 ? 6.0 : -18.0;
    g.ai.nav.setGoal(0, 0.0, isOpen ? 14.0 : -13.0, 0);
    g.ai.nav.setGoal(1, 15.5, eastFlankZ, 0);
    g.ai.nav.setGoal(2, -15.5, westFlankZ, 0);
    g.ai.nav.setGoal(3, -11.0, -21.0, 1);
    g.ai.nav.addGoal(3, 11.0, -21.0);
    // 6 distinct NavTileCache tactical rally goals
    g.ai.nav.setTiledGoal(0, 0.0, isOpen ? 14.0 : -13.0);
    g.ai.nav.setTiledGoal(1, 15.5, eastFlankZ);
    g.ai.nav.setTiledGoal(2, -15.5, westFlankZ);
    g.ai.nav.setTiledGoal(3, -11.0, -21.0);
    g.ai.nav.setTiledGoal(4, 11.0, -21.0);
    g.ai.nav.setTiledGoal(5, 0.0, -13.0);
  };

  const setDroneVatClip = (idx: number, walking: boolean): boolean => {
    const nextState = walking ? 1 : 0;
    if (droneClipState[idx] === nextState) return false;
    droneClipState[idx] = nextState;
    vatWalkingCount += walking ? 1 : -1;
    const rate = droneRates[idx] ?? 1.0;
    const phase = ((dronePhaseOffsets[idx] ?? 0.0) + elapsedS * rate) % 1.0;
    g.world.setAnimClip(droneEntities[idx]!, {
      clipA: nextState,
      clipB: nextState,
      rate,
      phase,
      variation: (idx * 37) & 255,
      loop: true,
    });
    return true;
  };

  const updateReverbZoneFromContext = (): void => {
    const cam = g.camera.pose;
    let nextName = 'dry';
    let nextIdx = 0;
    if (doorOpen || cam.z < 18.0) {
      if (cam.y >= 4.2 || cam.z <= -16.0) {
        nextName = 'shaft';
        nextIdx = 2;
      } else {
        nextName = 'wet';
        nextIdx = 1;
      }
    }
    if (nextName !== activeReverbName) {
      activeReverbName = nextName;
      reverbZoneIdx = nextIdx;
      if (!g.scene.setReverbZone(nextName)) {
        g.scene.setReverbZone(nextIdx === 0 ? 'dry' : 'wet');
      }
    }
  };

  const queueEntityFxPulse = (entity: Entity, intensity: number): void => {
    if (entity === NONE_ENTITY || !g.world.isAlive(entity)) return;
    const clamped = clamp01(intensity);
    if (clamped <= 0) return;
    for (let i = 0; i < fxActiveCount; i++) {
      if (fxEntities[i] === entity) {
        if (clamped > fxLevels[i]!) fxLevels[i] = clamped;
        return;
      }
    }
    if (fxActiveCount >= FX_COHORT_MAX) return;
    const slot = fxActiveCount++;
    fxEntities[slot] = entity;
    fxLevels[slot] = clamped;
    fxLastByte[slot] = 0xffff;
  };

  const toggleVaultBreach = (): void => {
    doorOpen = !doorOpen;
    g.scene.setGroup('vault_door', !doorOpen, doorOpen ? 0 : 1);
    updateReverbZoneFromContext();
    syncFoundryNavGoals(doorOpen);
    if (doorOpen) {
      queueEntityFxPulse(secBotEntity, 0.95);
      queueEntityFxPulse(busterEntity, 0.75);
      for (let i = 0; i < eliteDrones.length && i < 8; i++) {
        queueEntityFxPulse(eliteDrones[i]!, 0.85);
      }
      const scanLimit = Math.min(droneEntities.length, 384);
      let flashed = 0;
      for (let i = 0; i < scanLimit && flashed < 24; i++) {
        const d = droneEntities[i]!;
        if (g.world.readPose(d, poseOut) && poseOut[2]! >= 2.0) {
          queueEntityFxPulse(d, 0.8);
          flashed += 1;
        }
      }
    }
    g.audio.play3d(
      soundOr('vault_hydraulic', g.audio.builtin.explosion),
      0.0,
      2.2,
      18.0,
      {
        bus: 'combat',
        gain: 0.85,
        pitch: doorOpen ? 0.85 : 0.65,
        priority: 5,
      },
    );
  };

  const triggerShockwave = (): void => {
    shockwaveCount += 1;
    const ox = 0.0;
    const oy = 0.4;
    const oz = 4.0;
    const hitCount = g.world.overlapSphere(ox, oy, oz, 22.0, overlapHits, 64, {
      groups: { membership: 0x0001, filter: 0x7fff },
    });

    for (let i = 0; i < hitCount; i++) {
      const hit = overlapHits[i]!;
      if (hit.entity === NONE_ENTITY || hit.entity === playerEntity || !g.world.isAlive(hit.entity)) {
        continue;
      }
      if (!g.world.readPose(hit.entity, poseOut)) continue;
      const dx = poseOut[0]! - ox;
      const dy = poseOut[1]! - 0.2;
      const dz = poseOut[2]! - oz;
      const dist = Math.hypot(dx, dy, dz);
      const inv = 1.0 / Math.max(0.5, dist);
      const push = Math.max(6.0, 24.0 / Math.max(1.5, dist));
      g.world.applyImpulse(
        hit.entity,
        dx * inv * push,
        6.5 + push * 0.25,
        dz * inv * push,
      );
    }

    g.ai.noise.emit(0.0, 1.5, 2.0, 32.0, { faction: 0, kind: 1 });
    g.ai.influence.stampDanger(ox, 1.0, oz, 16.0, 18.0);
    queueEntityFxPulse(secBotEntity, 1.0);
    queueEntityFxPulse(busterEntity, 0.85);
    for (let i = 0; i < eliteDrones.length; i++) {
      const d = eliteDrones[i]!;
      if (i % 2 === 0) g.ai.tactical.cover(d, 0.0, 1.5, 2.0, 18.0);
      else g.ai.tactical.flank(d, 0.0, 1.5, 2.0, 18.0);
      const dist = g.world.readPose(d, poseOut)
        ? Math.hypot(poseOut[0]! - ox, poseOut[2]! - oz)
        : 12.0;
      queueEntityFxPulse(d, Math.max(0.6, 1.0 - dist / 28.0));
    }
    const stride = Math.max(1, Math.floor(droneEntities.length / 256));
    let shockFlashed = 0;
    for (let i = 0; i < droneEntities.length && shockFlashed < 48; i += stride) {
      const d = droneEntities[i]!;
      if (!g.world.readPose(d, poseOut)) continue;
      const dist = Math.hypot(poseOut[0]! - ox, poseOut[2]! - oz);
      if (dist <= 22.0) {
        queueEntityFxPulse(d, Math.max(0.5, 1.0 - dist / 24.0));
        shockFlashed += 1;
      }
    }

    g.vfx.burst({ preset: 'shockwave', position: [ox, oy + 0.5, oz] });
    g.vfx.burst({ preset: 'spark', position: [ox, oy + 0.5, oz], count: 48 });

    g.audio.play3d(g.audio.builtin.explosion, 0.0, 1.5, 4.0, {
      bus: 'combat',
      gain: 0.9,
      pitch: 0.92,
      priority: 5,
    });
  };

  const toggleHazardBarricade = (): void => {
    if (!hazardActive) {
      hazardStampId = g.ai.nav.stampCircle(0.0, 18.0, 2.8, 255);
      hazardActive = true;
      if (hazardBarricadeEntity !== NONE_ENTITY) {
        g.world.teleport(hazardBarricadeEntity, 0.0, 0.7, 18.0);
      }
      g.audio.play3d(g.audio.builtin.ping, 0.0, 1.0, 18.0, {
        bus: 'critical',
        gain: 0.35,
        pitch: 0.7,
        priority: 3,
      });
    } else {
      if (hazardStampId !== 0) {
        g.ai.nav.unstamp(hazardStampId);
        hazardStampId = 0;
      }
      hazardActive = false;
      if (hazardBarricadeEntity !== NONE_ENTITY) {
        g.world.teleport(hazardBarricadeEntity, 0.0, -50.0, 18.0);
      }
    }
  };

  const toggleLightSurge = (): void => {
    lightSurgeActive = !lightSurgeActive;
    g.scene.setLights(lightSurgeActive ? surgeLights : baseLights);
  };

  const cycleMixPreset = (): void => {
    audioMixMode = (audioMixMode + 1) % 3;
    if (audioMixMode === 0) {
      g.audio.setBusGain('ambience', 0.9);
      g.audio.setBusGain('music', 0.45);
      g.audio.setBusGain('combat', 0.88);
      g.audio.setBusGain('dialogue', 0.85);
      g.audio.setBusLpf('ambience', 20000, 120);
      g.audio.setBusLpf('music', 20000, 120);
      g.audio.setBusLpf('combat', 20000, 120);
      g.audio.setBusLpf('dialogue', 20000, 120);
    } else if (audioMixMode === 1) {
      g.audio.setBusLpf('ambience', 20000, 120);
      g.audio.setBusLpf('music', 20000, 120);
      g.audio.setBusLpf('combat', 20000, 120);
      g.audio.setBusLpf('dialogue', 20000, 120);
      g.audio.setBusGain('ambience', 0.42);
      g.audio.setBusGain('music', 0.65);
      g.audio.setBusGain('combat', 0.92);
      g.audio.setBusGain('dialogue', 1.0);
      g.audio.play2d(g.audio.builtin.dialogue, {
        bus: 'dialogue',
        gain: 0.92,
        priority: 1,
        durationTicks: 180,
      });
      g.audio.play2d(g.audio.builtin.music, {
        bus: 'music',
        gain: 0.36,
        priority: 4,
        durationTicks: 240,
      });
    } else {
      g.audio.setBusLpf('ambience', 500, 120);
      g.audio.setBusLpf('music', 480, 120);
      g.audio.setBusLpf('combat', 520, 120);
      g.audio.setBusLpf('dialogue', 1800, 120);
      g.audio.play2d(g.audio.builtin.ping, {
        bus: 'critical',
        gain: 0.3,
        pitch: 0.6,
        durationTicks: 30,
      });
    }
  };

  const fireRaycastLaser = (): void => {
    const cam = g.camera.pose;
    const ox = cam.x + cam.fx * 0.5;
    const oy = cam.y + cam.fy * 0.5 - 0.1;
    const oz = cam.z + cam.fz * 0.5;
    const hit = g.world.raycast(
      ox,
      oy,
      oz,
      cam.fx,
      cam.fy,
      cam.fz,
      64.0,
      rayHitOut,
      {
        flags: PQ_FLAG_SOLID,
        groups: { membership: 0x0001, filter: 0x7fff },
        exclude: playerEntity,
      },
    );
    const dist = hit ? Math.max(0.4, rayHitOut.toi) : 24.0;
    rayHitDistM = dist;
    laserTimerS = 0.25;

    if (laserPulseEntity !== NONE_ENTITY) {
      g.world.teleport(
        laserPulseEntity,
        ox + cam.fx * (dist * 0.5),
        oy + cam.fy * (dist * 0.5),
        oz + cam.fz * (dist * 0.5),
      );
    }

    if (hit && rayHitOut.entity !== NONE_ENTITY && g.world.isAlive(rayHitOut.entity)) {
      g.world.applyImpulse(
        rayHitOut.entity,
        cam.fx * 18.0,
        3.2 + cam.fy * 8.0,
        cam.fz * 18.0,
      );
    }

    const hx = ox + cam.fx * dist;
    const hy = oy + cam.fy * dist;
    const hz = oz + cam.fz * dist;
    g.ai.noise.emit(hx, hy, hz, 28.0, { faction: 0, kind: 1 });
    g.ai.influence.stampDanger(hx, hy, hz, 8.0, 14.0);
    g.audio.play3d(g.audio.builtin.rifleShot, ox, oy, oz, {
      bus: 'combat',
      gain: 0.72,
      pitch: 1.0,
      priority: 3,
    });
    if (hit) {
      g.audio.play3d(g.audio.builtin.ricochet, hx, hy, hz, {
        bus: 'combat',
        gain: 0.62,
        pitch: 1.12,
        priority: 4,
      });
    }
  };

  const toggleCraneDrop = (): void => {
    craneDropped = !craneDropped;
    if (craneJointSlot >= 0) {
      g.world.setJointMotor(craneJointSlot, {
        targetPos: craneDropped ? -3.65 : 0.0,
        stiffness: craneDropped ? 28 : 260,
        damping: craneDropped ? 2.5 : 22,
      });
    }
    if (craneDropped && craneTrolley !== NONE_ENTITY) {
      g.world.applyImpulse(craneTrolley, 0.0, -14.0, 0.0);
      for (const b of sleepingStack) {
        g.world.setBodyConfig(b, { wake: true });
      }
      g.ai.noise.emit(-5.2, 1.5, 4.8, 30.0, { faction: 0, kind: 1 });
      g.ai.influence.stampDanger(-5.2, 1.5, 4.8, 10.0, 14.0);
    }
  };

  const toggleTurretEject = (): void => {
    if (turretBarrel === NONE_ENTITY) return;
    if (!turretEjected) {
      turretEjected = true;
      g.world.setParent(turretBarrel, NONE_ENTITY, { keepWorldPose: true });
      if (g.world.readPose(turretBarrel, poseOut)) {
        g.world.teleport(turretBarrel, poseOut[0]!, poseOut[1]!, poseOut[2]!);
      }
      g.world.setBodyConfig(turretBarrel, {
        dynamic: true,
        wake: true,
        collisionGroups: { membership: 0xffff, filter: 0xffff },
      });
      g.world.applyImpulse(turretBarrel, 5.5, 6.2, 4.5);
      g.audio.play3d(g.audio.builtin.explosion, 3.8, 1.6, 1.4, {
        bus: 'combat',
        gain: 0.65,
        pitch: 1.25,
        priority: 3,
      });
    } else {
      turretEjected = false;
      g.world.setBodyConfig(turretBarrel, {
        kinematic: 'position',
        collisionGroups: { membership: 0x8000, filter: 0 },
      });
      g.world.setParent(turretBarrel, turretPitch, { inheritRotation: true });
      g.world.setLocalPose(turretBarrel, {
        x: 0.0,
        y: 0.0,
        z: -0.52,
        qx: Math.SQRT1_2,
        qw: Math.SQRT1_2,
      });
    }
  };

  const stampRuntimeDecal = (): void => {
    if (activeDecals.length >= 64) {
      activeDecals.shift();
    }
    const cam = g.camera.pose;
    const hit = g.world.raycast(
      cam.x,
      cam.y,
      cam.z,
      cam.fx,
      cam.fy,
      cam.fz,
      36.0,
      rayHitOut,
      {
        flags: PQ_FLAG_SOLID,
        groups: { membership: 0x0001, filter: 0x7fff },
        exclude: playerEntity,
      },
    );
    const sx = hit ? rayHitOut.px ?? cam.x + cam.fx * 4.0 : cam.x + cam.fx * 4.0;
    const sz = hit ? rayHitOut.pz ?? cam.z + cam.fz * 4.0 : cam.z + cam.fz * 4.0;
    const sy = hit ? Math.max(0.02, Math.min(5.1, rayHitOut.py ?? 0.02)) : 0.02;
    const quad = activeDecals.length % 4;
    const u0 = (quad % 2) * 0.5;
    const v0 = Math.floor(quad / 2) * 0.5;
    activeDecals.push({
      position: [sx, sy, sz],
      rotationQuat: [Math.SQRT1_2, 0, 0, Math.SQRT1_2],
      halfExtents: [0.95, 0.95, 0.35],
      atlasRect: [u0, v0, 0.5, 0.5],
      tint: '#ffffff',
      opacity: 0.92,
      roughness: quad === 2 ? 1.0 : 0.85,
      metalness: 0.25,
      blendAlbedo: true,
      blendOrm: true,
    });
    g.scene.setDecals(activeDecals);
  };

  const cycleAttackTokens = (): void => {
    tokenCycleIdx = (tokenCycleIdx + 1) % TOKEN_CYCLE.length;
    attackTokens = TOKEN_CYCLE[tokenCycleIdx]!;
    g.ai.budget.setLimits({ attackTokens });
  };

  g.commands.on('setAttackTokens', (rawCount) => {
    const n = Number(rawCount);
    const clamped = Number.isFinite(n)
      ? Math.max(1, Math.min(8, Math.round(n)))
      : attackTokens;
    attackTokens = clamped;
    const foundIdx = TOKEN_CYCLE.indexOf(attackTokens);
    if (foundIdx >= 0) tokenCycleIdx = foundIdx;
    g.ai.budget.setLimits({ attackTokens });
    g.ui.state.attackTokens = attackTokens;
    return attackTokens;
  });

  g.commands.on('triggerVfxDemo', () => {
    if (vfxDemoEmitterId !== null) {
      g.vfx.stopEmitter(vfxDemoEmitterId);
      vfxDemoEmitterId = null;
    }
    if (vfxDemoTrailId !== null) {
      g.vfx.detachTrail(vfxDemoTrailId);
      vfxDemoTrailId = null;
    }

    const emitterId = g.vfx.spawnEmitter({
      preset: 'flame',
      blend: 'additive',
      position: [0, 1.8, 4.0],
      rate: 48,
      burstOnStart: 24,
      sizeStart: 0.48,
      sizeEnd: 0.85,
      speedMin: 2.2,
      speedMax: 4.8,
      colorStart: 0xffe484,
      colorEnd: 0xff4800,
      alphaStart: 0.95,
      alphaEnd: 0.0,
      softness: 0.35,
    });
    g.vfx.burst({
      preset: 'shockwave',
      blend: 'additive',
      position: [0, 1.8, 4.0],
      count: 6,
      sizeStart: 0.7,
      sizeEnd: 3.4,
      colorStart: 0xb8f3ff,
      colorEnd: 0x38bdf8,
      alphaStart: 0.95,
      alphaEnd: 0.0,
    });
    g.vfx.burst({
      preset: 'spark',
      blend: 'additive',
      position: [0, 1.8, 4.0],
      count: 48,
      sizeStart: 0.22,
      sizeEnd: 0.06,
      colorStart: 0xfff6b8,
      colorEnd: 0xff6b1a,
      alphaStart: 1.0,
      alphaEnd: 0.0,
    });

    const trailTarget =
      secBotEntity !== NONE_ENTITY && g.world.isAlive(secBotEntity)
        ? secBotEntity
        : eliteDrones[0] ?? droneEntities[0] ?? busterEntity;
    const trailId =
      trailTarget !== undefined && trailTarget !== NONE_ENTITY
        ? g.vfx.attachTrail(trailTarget, {
            preset: 'flame',
            blend: 'additive',
            colorStart: 0x7dd3fc,
            colorEnd: 0xf59e0b,
            alphaStart: 0.95,
            alphaEnd: 0.0,
            widthStart: 0.36,
            widthEnd: 0.04,
            lifetime: 0.85,
            minVertexDistance: 0.05,
            localOffset: [0, 1.1, 0],
          })
        : g.vfx.spawnTrail({
            preset: 'flame',
            blend: 'additive',
            colorStart: 0x7dd3fc,
            colorEnd: 0xf59e0b,
            alphaStart: 0.95,
            alphaEnd: 0.0,
            widthStart: 0.36,
            widthEnd: 0.04,
            lifetime: 0.85,
          });

    vfxDemoEmitterId = emitterId;
    vfxDemoTrailId = trailId;
    return { emitterId, trailId };
  });

  g.commands.on('clearVfxDemo', () => {
    if (vfxDemoEmitterId !== null) {
      g.vfx.stopEmitter(vfxDemoEmitterId);
      vfxDemoEmitterId = null;
    }
    if (vfxDemoTrailId !== null) {
      g.vfx.detachTrail(vfxDemoTrailId);
      vfxDemoTrailId = null;
    }
    g.vfx.clear();
    return true;
  });

  const setHeroCombatDesired = (hero: number, combat: boolean): void => {
    if (hero === busterEntity) {
      busterCombatUntilS = combat ? elapsedS + 2.4 : -1;
      if (combat) {
        if ((desiredHeroCombatBits & 1) === 0) queueEntityFxPulse(busterEntity, 0.72);
        desiredHeroCombatBits |= 1;
      } else {
        desiredHeroCombatBits &= ~1;
      }
      return;
    }
    if (hero === secBotEntity) {
      secBotCombatUntilS = combat ? elapsedS + 2.4 : -1;
      if (combat) {
        if ((desiredHeroCombatBits & 2) === 0) queueEntityFxPulse(secBotEntity, 0.72);
        desiredHeroCombatBits |= 2;
      } else {
        desiredHeroCombatBits &= ~2;
      }
      return;
    }
    if (hero === turretWEntity) {
      turretWCombatUntilS = combat ? elapsedS + 2.4 : -1;
      if (combat) {
        if ((desiredHeroCombatBits & 4) === 0) queueEntityFxPulse(turretWEntity, 0.72);
        desiredHeroCombatBits |= 4;
      } else {
        desiredHeroCombatBits &= ~4;
      }
      return;
    }
    if (hero === turretEEntity) {
      turretECombatUntilS = combat ? elapsedS + 2.4 : -1;
      if (combat) {
        if ((desiredHeroCombatBits & 8) === 0) queueEntityFxPulse(turretEEntity, 0.72);
        desiredHeroCombatBits |= 8;
      } else {
        desiredHeroCombatBits &= ~8;
      }
    }
  };

  const applyHeroCombatClip = (hero: Entity, slotBit: number, combat: boolean): void => {
    if (slotBit === 1) {
      busterCombatAnim = combat;
      g.world.setAnimClip(
        hero,
        combat
          ? {
              clipA: 1,
              clipB: 1,
              blend: 0.0,
              rate: 1.4,
              loop: true,
              hero: true,
              archetype: 0,
            }
          : {
              clipA: 0,
              clipB: 1,
              blend: 0.15,
              rate: 0.9,
              loop: true,
              hero: true,
              archetype: 0,
            },
      );
    } else if (slotBit === 2) {
      secBotCombatAnim = combat;
      g.world.setAnimClip(
        hero,
        combat
          ? {
              clipA: 2,
              clipB: 2,
              blend: 0.0,
              rate: 1.65,
              loop: true,
              hero: true,
              archetype: 1,
            }
          : {
              clipA: 2,
              clipB: 0,
              blend: 0.35,
              rate: 0.85,
              loop: true,
              hero: true,
              archetype: 1,
            },
      );
    } else if (slotBit === 4 || slotBit === 8) {
      if (slotBit === 4) turretWCombatAnim = combat;
      else turretECombatAnim = combat;
      g.world.setAnimClip(
        hero,
        combat
          ? {
              clipA: 3,
              clipB: 3,
              blend: 0.0,
              rate: 1.8,
              loop: true,
              hero: true,
              archetype: 2,
            }
          : {
              clipA: 3,
              clipB: 0,
              blend: 0.45,
              rate: 0.7,
              loop: true,
              hero: true,
              archetype: 2,
            },
      );
    }
  };

  g.behavior('foundry-breach', {
    start(): void {
      tourActive = g.config.tour;
      droneCount = g.config.mobilePreset ? 4096 : 12288;
      propEntities = g.scene.entitiesByTag('shockwave_prop');

      baseLights = buildBaselineLightRig(g.config.mobilePreset);
      surgeLights = buildSurgeLightRig(
        baseLights,
        g.config.mobilePreset ? 64 : 128,
        g.config.seed,
      );
      g.scene.setLights(baseLights);

      const rawDecals = g.scene.data?.decals;
      if (Array.isArray(rawDecals)) {
        activeDecals = [...rawDecals];
      } else if (rawDecals && 'items' in rawDecals && Array.isArray(rawDecals.items)) {
        activeDecals = [...rawDecals.items];
      }

      const wps = g.scene.waypoints;
      wpCount = Math.min(MAX_WAYPOINTS, wps.length);
      if (wpCount === 0) {
        wpCount = 1;
        wpPosX[0] = -1.55;
        wpPosY[0] = 1.85;
        wpPosZ[0] = 27.6;
        wpLookX[0] = 0.0;
        wpLookY[0] = 2.2;
        wpLookZ[0] = 14.0;
        wpDwellS[0] = DEFAULT_TOUR_DWELL_S;
      } else {
        for (let i = 0; i < wpCount; i++) {
          const w = wps[i]!;
          wpPosX[i] = w.position[0];
          wpPosY[i] = w.position[1];
          wpPosZ[i] = w.position[2];
          const la = w.lookAt ?? [0.0, 2.2, -4.0];
          wpLookX[i] = la[0];
          wpLookY[i] = la[1];
          wpLookZ[i] = la[2];
          wpDwellS[i] = w.dwellSeconds ?? DEFAULT_TOUR_DWELL_S;
        }
      }

      // Configure hostile factions & distinct AI archetypes (0=AssaultSwarm, 1=FlankerDrone, 2=ReconScout, 3=CatwalkSentry)
      g.ai.factions.hostile(0, 1, true);
      g.ai.defs.configure(0, {
        brainKind: AiBrainKind.CrowdFsm,
        moveSpeed: 3.8,
        sightRange: 28.0,
        sightFovCos: -0.2,
        hearingRange: 32.0,
        attackRange: 2.6,
        attackCooldownTicks: 42,
        maxHp: 100.0,
        preferredRange: 1.8,
        flags: 0x1f,
        attackTokenCost: 1,
        strafeWeight: 0.2,
        separationRadius: 1.25,
        tacticalCooldownTicks: 48,
        forgetTtlTicks: 240,
      });
      g.ai.defs.configure(1, {
        brainKind: AiBrainKind.Utility,
        moveSpeed: 4.5,
        sightRange: 34.0,
        sightFovCos: -0.35,
        hearingRange: 34.0,
        attackRange: 14.0,
        attackCooldownTicks: 38,
        maxHp: 140.0,
        preferredRange: 8.5,
        flags: 0x1f,
        attackTokenCost: 1,
        strafeWeight: 0.85,
        separationRadius: 1.45,
        tacticalCooldownTicks: 30,
        forgetTtlTicks: 360,
      });
      g.ai.defs.configure(2, {
        brainKind: AiBrainKind.BehaviorTree,
        moveSpeed: 4.2,
        sightRange: 38.0,
        sightFovCos: -0.45,
        hearingRange: 36.0,
        attackRange: 12.0,
        attackCooldownTicks: 36,
        maxHp: 210.0,
        preferredRange: 7.5,
        flags: 0x1f,
        attackTokenCost: 2,
        strafeWeight: 0.5,
        separationRadius: 1.35,
        tacticalCooldownTicks: 36,
        forgetTtlTicks: 420,
      });
      g.ai.defs.configure(3, {
        brainKind: AiBrainKind.BehaviorTree,
        moveSpeed: 0.0,
        sightRange: 48.0,
        sightFovCos: -0.9,
        hearingRange: 38.0,
        attackRange: 34.0,
        attackCooldownTicks: 34,
        maxHp: 320.0,
        preferredRange: 2.0,
        flags: 0x18,
        attackTokenCost: 1,
        strafeWeight: 0.0,
        separationRadius: 1.4,
        tacticalCooldownTicks: 40,
        forgetTtlTicks: 480,
      });

      // 4 Hero animated characters (`foundry-heroes.glb`)
      const richFlags =
        AI_AGENT_FLAG_TARGETABLE |
        AI_AGENT_FLAG_NAV |
        AI_AGENT_FLAG_USES_ATTACK_TOKENS |
        AI_AGENT_FLAG_ALERTS_SQUAD;
      const sentryFlags =
        AI_AGENT_FLAG_TARGETABLE |
        AI_AGENT_FLAG_USES_ATTACK_TOKENS |
        AI_AGENT_FLAG_ALERTS_SQUAD;

      busterEntity = g.world.spawnVatEntity({
        x: 0.0,
        y: 5.82,
        z: -4.4,
        scale: 1.0,
        cohortBucket: 8,
      });
      g.world.setAnimClip(busterEntity, {
        clipA: 0,
        clipB: 1,
        blend: 0.15,
        rate: 0.9,
        loop: true,
        hero: true,
        archetype: 0,
      });
      g.ai.agents.set(busterEntity, {
        archetype: 2,
        brain: AiBrainKind.BehaviorTree,
        faction: 0,
        lod: AiLodTier.Full,
        flags: sentryFlags,
        homeX: 0.0,
        homeY: 5.82,
        homeZ: -4.4,
        leashRadiusM: 6.5,
        role: 'guard',
        btTreeId: 0,
        personalityBias: 3,
      });
      g.ai.targets.mark(busterEntity, 0, true, 1.0);

      secBotEntity = g.world.spawnVatEntity({
        x: -1.0,
        y: 0.0,
        z: 7.6,
        scale: 1.0,
        cohortBucket: 8,
      });
      g.world.setAnimClip(secBotEntity, {
        clipA: 2,
        clipB: 0,
        blend: 0.35,
        rate: 0.85,
        loop: true,
        hero: true,
        archetype: 1,
      });
      g.ai.agents.set(secBotEntity, {
        archetype: 1,
        brain: AiBrainKind.Utility,
        faction: 0,
        lod: AiLodTier.Full,
        flags: richFlags,
        homeX: -1.0,
        homeY: 0.0,
        homeZ: 7.6,
        leashRadiusM: 12.0,
        navSlot: 0,
        role: 'guard',
        personalityBias: 6,
      });

      const turretWYawInit = Math.atan2(-13.5, -18.0);
      turretWEntity = g.world.spawnVatEntity({
        x: -13.5,
        y: 5.025,
        z: -20.0,
        qy: Math.sin(turretWYawInit * 0.5),
        qw: Math.cos(turretWYawInit * 0.5),
        scale: 1.0,
        cohortBucket: 8,
      });
      g.world.setAnimClip(turretWEntity, {
        clipA: 3,
        clipB: 0,
        blend: 0.45,
        rate: 0.7,
        loop: true,
        hero: true,
        archetype: 2,
      });
      g.ai.agents.set(turretWEntity, {
        archetype: 3,
        brain: AiBrainKind.BehaviorTree,
        faction: 0,
        lod: AiLodTier.Full,
        flags: sentryFlags,
        homeX: -13.5,
        homeY: 5.025,
        homeZ: -20.0,
        role: 'guard',
        btTreeId: 2,
        personalityBias: 8,
      });

      const turretEYawInit = Math.atan2(13.5, -18.0);
      turretEEntity = g.world.spawnVatEntity({
        x: 13.5,
        y: 5.025,
        z: -20.0,
        qy: Math.sin(turretEYawInit * 0.5),
        qw: Math.cos(turretEYawInit * 0.5),
        scale: 1.0,
        cohortBucket: 8,
      });
      g.world.setAnimClip(turretEEntity, {
        clipA: 3,
        clipB: 0,
        blend: 0.45,
        rate: 0.7,
        loop: true,
        hero: true,
        archetype: 2,
      });
      g.ai.agents.set(turretEEntity, {
        archetype: 3,
        brain: AiBrainKind.BehaviorTree,
        faction: 0,
        lod: AiLodTier.Full,
        flags: sentryFlags,
        homeX: 13.5,
        homeY: 5.025,
        homeZ: -20.0,
        role: 'guard',
        btTreeId: 2,
        personalityBias: 9,
      });

      // Validated Hall VAT Drones (`4,096` mobile / `12,288` desktop):
      // `16` (`8` mobile) Full-LOD elites + `48` (`24` mobile) Reduced-LOD squad leaders + CrowdFsm swarm
      const eliteLimit = g.config.mobilePreset ? 8 : 16;
      const leaderLimit = g.config.mobilePreset ? 24 : 48;
      richAiCount = 4 + eliteLimit + leaderLimit;
      droneClipState = new Uint8Array(droneCount);
      droneRates = new Float32Array(droneCount);
      dronePhaseOffsets = new Float32Array(droneCount);
      droneLastX = new Float32Array(droneCount);
      droneLastZ = new Float32Array(droneCount);
      droneIndexByHandle.clear();
      agentStateByHandle.clear();

      const seed = g.config.seed;
      for (let i = 0; i < droneCount; i++) {
        if (i > 0 && i % 160 === 0) {
          g.world.flushInitCommands();
        }
        const [x, z] = sampleValidFoundrySpawn(i, seed);
        const isEast = x >= 0.0;
        const r0 = hash01(i, seed);
        const r1 = hash01(i + 17_389, seed);
        const r2 = hash01(i + 79_999, seed);
        const r3 = hash01(i + 131_071, seed);
        const yaw = isEast
          ? -Math.PI * 0.35 + (r2 - 0.5) * 0.6
          : Math.PI * 0.35 + (r2 - 0.5) * 0.6;
        const rate = 0.85 + r2 * 0.35;
        const drone = g.world.spawnVatEntity({
          shape: g.shapes.drone,
          x,
          y: 0.56,
          z,
          qy: Math.sin(yaw * 0.5),
          qw: Math.cos(yaw * 0.5),
          scale: 1.0,
        });
        droneEntities.push(drone);
        droneIndexByHandle.set(drone, i);
        droneRates[i] = rate;
        dronePhaseOffsets[i] = r0;
        droneLastX[i] = x;
        droneLastZ[i] = z;

        g.world.setAnimClip(drone, {
          clipA: 0,
          clipB: 0,
          rate,
          phase: r0,
          variation: (i * 37) & 255,
          loop: true,
        });

        // Partition evenly (~25% each) across 4 moving squad corridors matching their staging bays
        const bay = i & 3;
        let navSlot = 0;
        let tiledGoalId: number | null = null;
        let role: AiRole = 'vanguard';
        let crowdArch = 0;
        if (bay === 0) {
          navSlot = 2;
          tiledGoalId = i % 3 === 0 ? 2 : null;
          role = i % 5 === 4 ? 'scout' : 'flanker';
          crowdArch = i % 5 === 4 ? 2 : 1;
        } else if (bay === 1) {
          navSlot = 1;
          tiledGoalId = i % 3 === 0 ? 1 : null;
          role = i % 5 === 4 ? 'suppressor' : 'flanker';
          crowdArch = 1;
        } else if (((i >> 2) & 1) === 0) {
          navSlot = 0;
          tiledGoalId = (i & 1) === 0 ? 0 : 5;
          role = i % 5 === 4 ? 'scout' : 'vanguard';
          crowdArch = i % 5 === 4 ? 2 : 0;
        } else {
          navSlot = 3;
          tiledGoalId = (i & 1) === 0 ? 3 : 4;
          role = i % 5 === 4 ? 'suppressor' : 'guard';
          crowdArch = i % 5 === 4 ? 1 : 0;
        }

        const speed = 1.5 + r3 * 2.2;
        const bias = ((i * 7 + Math.floor(r1 * 16)) % 15) + 1;
        g.ai.nav.assign(drone, navSlot, speed);

        if (i < eliteLimit + leaderLimit) {
          const isFull = i < eliteLimit;
          const brain =
            i % 3 === 0
              ? AiBrainKind.BehaviorTree
              : i % 3 === 1
                ? AiBrainKind.Utility
                : AiBrainKind.Fsm;
          const archetype = i % 3 === 0 ? 2 : i % 3 === 1 ? 1 : 0;
          const btTreeId = i % 3;
          const eliteRole = DRONE_ROLES[i % DRONE_ROLES.length]!;
          const orcaHorizonS = 0.65 + (i % 7) * 0.2;
          g.ai.agents.set(drone, {
            archetype,
            brain,
            faction: 1,
            lod: isFull ? AiLodTier.Full : AiLodTier.Reduced,
            flags: richFlags,
            homeX: x,
            homeY: 0.56,
            homeZ: z,
            navSlot,
            tiledGoalId: i % 6,
            role: eliteRole,
            btTreeId,
            personalityBias: bias,
          });
          g.ai.agents.tune(drone, { orcaHorizonS });
          if (i < 4) {
            g.ai.targets.mark(drone, 1, true, 2500.0);
          }
          if (isFull) eliteDrones.push(drone);
        } else {
          const crowdFlags =
            i % 4 === 0
              ? AI_AGENT_FLAG_TARGETABLE |
                AI_AGENT_FLAG_NAV |
                AI_AGENT_FLAG_USES_ATTACK_TOKENS |
                AI_AGENT_FLAG_ALERTS_SQUAD
              : AI_AGENT_FLAG_TARGETABLE | AI_AGENT_FLAG_NAV;
          g.ai.agents.set(drone, {
            archetype: crowdArch,
            brain: AiBrainKind.CrowdFsm,
            faction: 1,
            lod: AiLodTier.Crowd,
            flags: crowdFlags,
            homeX: x,
            homeY: 0.56,
            homeZ: z,
            navSlot,
            tiledGoalId,
            role,
            personalityBias: bias,
          });
        }
      }

      // Sleeping Barrel Stack (5 barrels, sleeping: true, NO shockwave_prop tag so propsCount === 18)
      const stackCoords: ReadonlyArray<readonly [number, number, number]> = [
        [-5.2, 0.54, 4.8],
        [-4.45, 0.54, 4.8],
        [-5.95, 0.54, 4.8],
        [-4.82, 1.62, 4.8],
        [-5.58, 1.62, 4.8],
      ];
      for (const [bx, by, bz] of stackCoords) {
        const b = g.world.spawnBody({
          shape: g.shapes.barrel,
          x: bx,
          y: by,
          z: bz,
          sleeping: true,
          collisionEvents: true,
          linearDamping: 0.45,
          angularDamping: 0.55,
        });
        sleepingStack.push(b);
      }

      // Foundry Kinetic Rig (Prismatic, Spherical, Revolute, Spring, Fixed)
      g.world.spawnBody({ shape: g.shapes.rigAnchor, x: -5.2, y: 6.8, z: 4.8 });
      craneTrolley = g.world.spawnBody({
        shape: g.shapes.rigPayload,
        x: -5.2,
        y: 5.8,
        z: 4.8,
        collisionEvents: true,
      });
      const cranePendulum = g.world.spawnBody({
        shape: g.shapes.rigLink,
        x: -4.1,
        y: 4.6,
        z: 4.8,
        linearDamping: 0.25,
      });
      const swingBoom = g.world.spawnBody({
        shape: g.shapes.rigPayload,
        x: -7.4,
        y: 2.8,
        z: 4.8,
        linearDamping: 0.2,
      });
      const springPylon = g.world.spawnBody({
        shape: g.shapes.rigPayload,
        x: -2.8,
        y: 1.8,
        z: 5.4,
        linearDamping: 0.35,
      });
      const fixedBase = g.world.spawnBody({
        shape: g.shapes.rigPayload,
        x: -7.4,
        y: 0.6,
        z: 6.6,
      });
      const fixedTop = g.world.spawnBody({
        shape: g.shapes.rigLink,
        x: -7.4,
        y: 1.4,
        z: 6.6,
      });

      // Depth-3 TransformHierarchy Tracking Turret (Base -> Yaw -> Pitch -> Barrel)
      turretBase = g.world.spawnBody({
        shape: g.shapes.turretBase,
        x: 3.8,
        y: 0.95,
        z: 1.4,
        scale: 0.95,
      });
      turretYaw = g.world.spawnBody({
        shape: g.shapes.turretBase,
        x: 3.8,
        y: 1.43,
        z: 1.4,
        scale: 0.72,
      });
      turretPitch = g.world.spawnBody({
        shape: g.shapes.rigLink,
        x: 3.8,
        y: 1.71,
        z: 1.4,
        scale: 0.62,
      });
      turretBarrel = g.world.spawnBody({
        shape: g.shapes.turretBarrel,
        x: 3.8,
        y: 1.71,
        z: 0.88,
        scale: 0.8,
      });

      // Orbiting Helical Telemetry Drone + FPS Player Capsule + Raycast Laser + Hazard Barricade
      const orb0 = computeBeaconOrbit(0);
      beaconEntity = g.world.spawnBody({
        shape: g.shapes.beaconDrone,
        x: orb0.x,
        y: orb0.y,
        z: orb0.z,
        scale: 1.1,
      });
      playerEntity = g.world.spawnBody({
        shape: g.shapes.playerCapsule,
        x: -1.55,
        y: 1.0,
        z: 27.6,
        renderable: false,
      });
      laserPulseEntity = g.world.spawnBody({
        shape: g.shapes.laserPulse,
        x: 0.0,
        y: -50.0,
        z: 0.0,
      });
      hazardBarricadeEntity = g.world.spawnBody({
        shape: g.shapes.hazardBarricade,
        x: 0.0,
        y: -50.0,
        z: 18.0,
      });

      // Flush init commands so pooled bodies exist before joints, char controller, and hierarchy
      g.world.flushInitCommands();

      craneJointSlot = g.world.createJoint({
        kind: 'prismatic',
        entityA: craneTrolley,
        anchorA: [-5.2, 6.8, 4.8],
        axis: [0, 1, 0],
        worldAnchor: true,
        limits: [-4.4, 0.25],
        motor: { targetPos: 0.0, stiffness: 260, damping: 22 },
      });
      g.world.createJoint({
        kind: 'spherical',
        entityA: cranePendulum,
        entityB: craneTrolley,
        anchorA: [-5.2, 5.2, 4.8],
        worldAnchor: true,
      });
      g.world.createJoint({
        kind: 'revolute',
        entityA: swingBoom,
        anchorA: [-7.4, 2.8, 4.8],
        axis: [0, 1, 0],
        worldAnchor: true,
        motor: { targetVel: 1.1, stiffness: 12, damping: 1.5 },
      });
      g.world.createJoint({
        kind: 'spring',
        entityA: springPylon,
        anchorA: [-2.8, 3.2, 5.4],
        worldAnchor: true,
      });
      g.world.createJoint({
        kind: 'fixed',
        entityA: fixedTop,
        entityB: fixedBase,
        anchorA: [-7.4, 1.0, 6.6],
        worldAnchor: true,
      });

      g.world.createCharacter(playerEntity, {
        shape: g.shapes.playerCapsule,
        autostepMaxHeight: 0.35,
        autostepMinWidth: 0.25,
        maxSlopeRad: 0.9,
        snapDistance: 0.2,
      });
      g.ai.targets.mark(playerEntity, 0, true, 1.2);

      g.world.setParent(turretYaw, turretBase, { inheritRotation: true });
      g.world.setLocalPose(turretYaw, { y: 0.48, scale: 0.72 });
      g.world.setParent(turretPitch, turretYaw, { inheritRotation: true });
      g.world.setLocalPose(turretPitch, { y: 0.28, scale: 0.62 });
      g.world.setParent(turretBarrel, turretPitch, { inheritRotation: true });
      g.world.setLocalPose(turretBarrel, {
        x: 0.0,
        y: 0.0,
        z: -0.52,
        qx: Math.SQRT1_2,
        qw: Math.SQRT1_2,
      });

      syncFoundryNavGoals(false);
      g.ai.budget.setLimits({ attackTokens });

      const isHeroHandle = (h: number): boolean =>
        h === busterEntity || h === secBotEntity || h === turretWEntity || h === turretEEntity;

      g.ai.events.onStateChanged((ev) => {
        const nextState = ev.aux16 & 0xff;
        aiStateMask |= 1 << nextState;
        aiStateTransitions += 1;

        const prev = agentStateByHandle.get(ev.a) ?? 0;
        const wasCombat = prev >= 2 && prev <= 7;
        const isCombat = nextState >= 2 && nextState <= 7;
        if (!wasCombat && isCombat) aiCombatActive += 1;
        else if (wasCombat && !isCombat && aiCombatActive > 0) aiCombatActive -= 1;
        agentStateByHandle.set(ev.a, nextState);

        if (isHeroHandle(ev.a)) {
          if (ev.a === busterEntity) busterState = nextState;
          if (isCombat) {
            setHeroCombatDesired(ev.a, true);
          } else if (nextState <= 1 || nextState >= 8) {
            setHeroCombatDesired(ev.a, false);
          }
          return;
        }

        const droneIdx = droneIndexByHandle.get(ev.a);
        if (droneIdx !== undefined && pendingDroneClipCount < pendingDroneClipQueue.length) {
          const walking = nextState !== 0 && nextState !== 9;
          pendingDroneClipQueue[pendingDroneClipCount++] = droneIdx | (walking ? 0x100000 : 0);
        }
      });

      g.ai.events.onTargetAcquired((ev) => {
        if (!isHeroHandle(ev.a)) return;
        setHeroCombatDesired(ev.a, true);
      });

      g.ai.events.onAttackStarted((ev) => {
        if (!isHeroHandle(ev.a)) return;
        if (ev.a === busterEntity) busterState = 4;
        setHeroCombatDesired(ev.a, true);
      });

      g.ai.events.onTargetLost((ev) => {
        if (!isHeroHandle(ev.a)) return;
        if (ev.a === busterEntity) busterState = 0;
        setHeroCombatDesired(ev.a, false);
      });

      g.world.onCollision((ev) => {
        if (ev.impulse < 1.2) return;
        if (elapsedS - lastCollisionAudioS < 0.14) return;
        lastCollisionAudioS = elapsedS;
        hasPendingCollisionFx = true;
        pendingColX = ev.x;
        pendingColY = ev.y;
        pendingColZ = ev.z;
        pendingColDanger = ev.impulse >= 4.0 ? Math.min(16.0, ev.impulse * 1.5) : 0;
        pendingColGain = Math.min(0.75, 0.18 + ev.impulse * 0.05);
        pendingColPitch = 0.75 + (ev.impulse % 0.45);
      });

      // Closed vault enclosure & camera pose committed before spawning looping Reactor Core audio
      g.scene.setGroup('vault_door', true);
      g.scene.setReverbZone('dry');
      g.scene.setNodeOffset('Vault_Door_Leaf_L', 0, 0, 0);
      g.scene.setNodeOffset('Vault_Door_Leaf_R', 0, 0, 0);
      lastDoorSlide = 0;
      if (tourActive) {
        applyWaypointPose(0);
        g.camera.useBuiltinFps(false);
      } else {
        applyWaypointPose(0);
        g.camera.useBuiltinFps(false);
        const dx0 = wpLookX[0]! - wpPosX[0]!;
        const dy0 = wpLookY[0]! - wpPosY[0]!;
        const dz0 = wpLookZ[0]! - wpPosZ[0]!;
        const len0 = Math.max(1e-5, Math.hypot(dx0, dy0, dz0));
        fpsYaw = Math.atan2(-dx0 / len0, -dz0 / len0);
        fpsPitch = Math.max(-1.35, Math.min(1.35, Math.asin(Math.max(-0.99, Math.min(0.99, dy0 / len0)))));
      }
      g.world.flushInitCommands();

      const sceneCoreVoice = g.scene.emitterVoice('reactorCore');
      const initialSceneOcc =
        sceneCoreVoice !== undefined && sceneCoreVoice >= 0
          ? g.audio.getVoiceOcclusion(sceneCoreVoice)
          : 0;
      if (sceneCoreVoice !== undefined && sceneCoreVoice >= 0 && initialSceneOcc >= 0.8) {
        coreVoiceId = sceneCoreVoice;
      } else {
        if (sceneCoreVoice !== undefined && sceneCoreVoice >= 0) {
          g.audio.stop(sceneCoreVoice, 0);
        }
        coreVoiceId = g.audio.play3d(
          soundOr('reactor_turbine', g.audio.builtin.ambience),
          0.0,
          3.0,
          -4.0,
          {
            bus: 'ambience',
            gain: 0.42,
            pitch: 0.82,
            loop: true,
            priority: 5,
          },
        );
        g.world.flushInitCommands();
      }

      // Attach orbiting Helical Telemetry Drone voice
      g.audio.play3d(
        soundOr('beacon_pulse', g.audio.builtin.ping),
        orb0.x,
        orb0.y,
        orb0.z,
        {
          attach: beaconEntity,
          bus: 'ambience',
          gain: 0.24,
          pitch: 0.92,
          loop: true,
          priority: 4,
        },
      );

      const initOcc = coreVoiceId >= 0 ? g.audio.getVoiceOcclusion(coreVoiceId) : 1.0;
      syncUiSlots(initOcc > 0.01 ? initOcc : 0.94);
    },

    update(dt: number): void {
      elapsedS += dt;

      if (g.input.pressed(g.input.builtin.interact)) {
        toggleVaultBreach();
      }

      if (g.input.pressed(g.actions.toggleCamera) || g.input.pressed(ACTION_ABILITY1)) {
        if (tourActive) {
          enterFreeFpsMode();
        } else {
          jumpToTourStop(wpIdx);
        }
      }

      if (g.input.pressed(g.actions.nextWaypoint) || g.input.pressed(ACTION_ABILITY2)) {
        jumpToTourStop((wpIdx + 1) % Math.max(1, wpCount));
      }

      if (g.input.pressed(g.actions.stop1)) jumpToTourStop(0);
      if (g.input.pressed(g.actions.stop2)) jumpToTourStop(1);
      if (g.input.pressed(g.actions.stop3)) jumpToTourStop(2);
      if (g.input.pressed(g.actions.stop4)) jumpToTourStop(3);

      // DO NOT trigger Shockwave on primaryFire (LMB drag-look)!
      if (
        g.input.pressed(g.actions.shockwave) ||
        (tourActive && g.input.pressed(g.input.builtin.jump))
      ) {
        triggerShockwave();
      }

      if (g.input.pressed(g.actions.raycastFire)) fireRaycastLaser();
      if (g.input.pressed(g.actions.dropHazard)) toggleHazardBarricade();
      if (g.input.pressed(g.actions.lightSurge)) toggleLightSurge();
      if (g.input.pressed(g.actions.cycleMix)) cycleMixPreset();
      if (g.input.pressed(g.actions.audioImpulse)) {
        g.audio.play3d(
          soundOr('anvil_clap', g.audio.builtin.explosion),
          0.0,
          2.0,
          4.0,
          {
            bus: 'critical',
            gain: 0.78,
            pitch: 1.0,
            priority: 2,
          },
        );
      }
      if (g.input.pressed(g.actions.audioStress)) {
        stressQueueRemaining = 80;
      }
      if (g.input.pressed(g.actions.dropCrane)) toggleCraneDrop();
      if (g.input.pressed(g.actions.ejectTurret)) toggleTurretEject();
      if (g.input.pressed(g.actions.cycleTokens)) cycleAttackTokens();
      if (g.input.pressed(g.actions.stampDecal)) stampRuntimeDecal();
      if (g.input.pressed(g.actions.toggleDoppler)) {
        dopplerActive = !dopplerActive;
        dopplerSettings.enabled = dopplerActive;
      }

      // Free FPS Look + Input Capture for KinematicCharacterController
      if (!tourActive) {
        const sensitivity = 0.0024;
        fpsYaw -= g.input.mouse.dx * sensitivity + g.input.axis('lookX') * 2.2 * dt;
        fpsPitch -= g.input.mouse.dy * sensitivity + g.input.axis('lookY') * 1.8 * dt;
        if (fpsPitch < -1.35) fpsPitch = -1.35;
        if (fpsPitch > 1.35) fpsPitch = 1.35;

        moveAxisX = g.input.axis('moveX');
        moveAxisY = g.input.axis('moveY');
        sprintHeld = g.input.down(g.input.builtin.sprint);
        if (g.input.pressed(g.input.builtin.jump)) {
          jumpQueued = true;
        }

        const [qx, qy, qz, qw] = yawPitchToQuat(fpsYaw, fpsPitch);
        const charOk =
          playerEntity !== NONE_ENTITY && g.world.readPose(playerEntity, poseOut);
        const eyeX = charOk ? poseOut[0]! : -1.55;
        const eyeY = (charOk ? poseOut[1]! : 1.0) + 0.65;
        const eyeZ = charOk ? poseOut[2]! : 27.6;
        g.camera.set(eyeX, eyeY, eyeZ, qx, qy, qz, qw);
      } else if (wpCount > 1) {
        wpTimerS += dt;
        const dwell = wpDwellS[wpIdx]!;
        if (wpTimerS >= dwell) {
          wpTimerS -= dwell;
          wpIdx = (wpIdx + 1) % wpCount;
        }
        const nextIdx = (wpIdx + 1) % wpCount;
        const transWindow = Math.min(TOUR_TRANSITION_S, dwell * 0.35);
        const transStart = dwell - transWindow;
        if (wpTimerS <= transStart) {
          applyWaypointPose(wpIdx);
        } else {
          const blend = cubicEaseInOut(clamp01((wpTimerS - transStart) / transWindow));
          const ax = wpPosX[wpIdx]!;
          const ay = wpPosY[wpIdx]!;
          const az = wpPosZ[wpIdx]!;
          const bx = wpPosX[nextIdx]!;
          const by = wpPosY[nextIdx]!;
          const bz = wpPosZ[nextIdx]!;
          computeLookAtQuatInto(
            ax,
            ay,
            az,
            wpLookX[wpIdx]!,
            wpLookY[wpIdx]!,
            wpLookZ[wpIdx]!,
            quatA,
          );
          computeLookAtQuatInto(
            bx,
            by,
            bz,
            wpLookX[nextIdx]!,
            wpLookY[nextIdx]!,
            wpLookZ[nextIdx]!,
            quatB,
          );
          slerpQuatInto(quatA, quatB, blend, quatOut);
          g.camera.set(
            ax + (bx - ax) * blend,
            ay + (by - ay) * blend,
            az + (bz - az) * blend,
            quatOut[0]!,
            quatOut[1]!,
            quatOut[2]!,
            quatOut[3]!,
          );
        }
      }

      // Orbit Helical Telemetry Drone
      if (beaconEntity !== NONE_ENTITY) {
        const orb = computeBeaconOrbit(elapsedS);
        g.world.teleport(beaconEntity, orb.x, orb.y, orb.z);
      }

      // Track Depth-3 TransformHierarchy Turret toward nearest elite drone / patrol arc
      if (turretYaw !== NONE_ENTITY && turretPitch !== NONE_ENTITY) {
        let tgtX = Math.cos(elapsedS * 0.7) * 9.0;
        let tgtZ = -6.0 + Math.sin(elapsedS * 0.7) * 7.0;
        let tgtY = 1.4;
        if (eliteDrones.length > 0 && g.world.readPose(eliteDrones[0]!, poseOut)) {
          tgtX = poseOut[0]!;
          tgtY = poseOut[1]! + 0.7;
          tgtZ = poseOut[2]!;
        }
        const dx = tgtX - 3.8;
        const dy = tgtY - 1.71;
        const dz = tgtZ - 1.4;
        const yawAngle = Math.atan2(-dx, -dz);
        const pitchAngle = Math.max(-0.45, Math.min(0.65, Math.atan2(dy, Math.hypot(dx, dz))));
        g.world.setLocalPose(turretYaw, {
          y: 0.48,
          qy: Math.sin(yawAngle * 0.5),
          qw: Math.cos(yawAngle * 0.5),
          scale: 0.72,
        });
        g.world.setLocalPose(turretPitch, {
          y: 0.28,
          qx: Math.sin(pitchAngle * 0.5),
          qw: Math.cos(pitchAngle * 0.5),
          scale: 0.62,
        });
      }

      if (laserTimerS > 0) {
        laserTimerS -= dt;
        if (laserTimerS <= 0 && laserPulseEntity !== NONE_ENTITY) {
          g.world.teleport(laserPulseEntity, 0.0, -50.0, 0.0);
        }
      }

      const targetDoor = doorOpen ? 1.0 : 0.0;
      if (doorProgress < targetDoor) {
        doorProgress = Math.min(targetDoor, doorProgress + dt * DOOR_SPEED_PER_SEC);
      } else if (doorProgress > targetDoor) {
        doorProgress = Math.max(targetDoor, doorProgress - dt * DOOR_SPEED_PER_SEC);
      }
      if (Math.abs(doorProgress - lastDoorSlide) > 1e-4) {
        lastDoorSlide = doorProgress;
        const slideM = doorProgress * DOOR_SLIDE_DISTANCE_M;
        g.scene.setNodeOffset('Vault_Door_Leaf_L', -slideM, 0, 0);
        g.scene.setNodeOffset('Vault_Door_Leaf_R', slideM, 0, 0);
      }

      const nextFlankSweep = Math.floor(elapsedS / 10.0) & 1;
      if (nextFlankSweep !== flankSweepPhase) {
        flankSweepPhase = nextFlankSweep;
        syncFoundryNavGoals(doorOpen, flankSweepPhase);
      }

      updateReverbZoneFromContext();
      const realOcc = coreVoiceId >= 0 ? g.audio.getVoiceOcclusion(coreVoiceId) : 1.0;
      syncUiSlots(realOcc);
    },

    fixedUpdate(fixedDt: number): void {
      tickVatClipBudget = 0;

      // Flush deferred event-listener commands inside fixedUpdate so beginFrame() never clears them
      if (hasPendingCollisionFx) {
        hasPendingCollisionFx = false;
        if (pendingColDanger > 0) {
          g.ai.influence.stampDanger(pendingColX, pendingColY, pendingColZ, 6.0, pendingColDanger);
        }
        g.audio.play3d(g.audio.builtin.ricochet, pendingColX, pendingColY, pendingColZ, {
          bus: 'combat',
          gain: pendingColGain,
          pitch: pendingColPitch,
          priority: 5,
        });
      }
      if (pendingDroneClipCount > 0) {
        const flushCount = Math.min(128, pendingDroneClipCount);
        for (let k = 0; k < flushCount; k++) {
          const packed = pendingDroneClipQueue[k]!;
          const dIdx = packed & 0xfffff;
          const walking = (packed & 0x100000) !== 0;
          if (setDroneVatClip(dIdx, walking)) {
            tickVatClipBudget += 1;
          }
        }
        pendingDroneClipCount = 0;
      }

      if (busterCombatAnim && busterCombatUntilS >= 0 && elapsedS > busterCombatUntilS) {
        busterState = 0;
        setHeroCombatDesired(busterEntity, false);
      }
      if (secBotCombatAnim && secBotCombatUntilS >= 0 && elapsedS > secBotCombatUntilS) {
        setHeroCombatDesired(secBotEntity, false);
      }
      if (turretWCombatAnim && turretWCombatUntilS >= 0 && elapsedS > turretWCombatUntilS) {
        setHeroCombatDesired(turretWEntity, false);
      }
      if (turretECombatAnim && turretECombatUntilS >= 0 && elapsedS > turretECombatUntilS) {
        setHeroCombatDesired(turretEEntity, false);
      }
      const heroMaskDiff = desiredHeroCombatBits ^ appliedHeroCombatBits;
      if (heroMaskDiff !== 0) {
        if ((heroMaskDiff & 1) !== 0 && busterEntity !== NONE_ENTITY) {
          applyHeroCombatClip(busterEntity, 1, (desiredHeroCombatBits & 1) !== 0);
        }
        if ((heroMaskDiff & 2) !== 0 && secBotEntity !== NONE_ENTITY) {
          applyHeroCombatClip(secBotEntity, 2, (desiredHeroCombatBits & 2) !== 0);
        }
        if ((heroMaskDiff & 4) !== 0 && turretWEntity !== NONE_ENTITY) {
          applyHeroCombatClip(turretWEntity, 4, (desiredHeroCombatBits & 4) !== 0);
        }
        if ((heroMaskDiff & 8) !== 0 && turretEEntity !== NONE_ENTITY) {
          applyHeroCombatClip(turretEEntity, 8, (desiredHeroCombatBits & 8) !== 0);
        }
        appliedHeroCombatBits = desiredHeroCombatBits;
      }

      // 0. Constrain buster aerial patrol safely inside central open volume (`Y=5.5..6.8`, `r <= 6.5 m`)
      if (busterEntity !== NONE_ENTITY) {
        const bx = Math.sin(elapsedS * 0.42) * 3.4;
        const bz = -4.4 + Math.cos(elapsedS * 0.42) * 3.0;
        const by = 6.05 + Math.sin(elapsedS * 0.95) * 0.45;
        if (busterState === 4 && g.world.readPose(busterEntity, poseOut)) {
          let px = poseOut[0]!;
          let pz = poseOut[2]!;
          const dx = px;
          const dz = pz + 4.4;
          const d = Math.hypot(dx, dz);
          if (d > 6.2) {
            const s = 6.2 / d;
            px = dx * s;
            pz = -4.4 + dz * s;
          }
          g.world.teleport(busterEntity, px, by, pz);
        } else {
          g.world.teleport(busterEntity, bx, by, bz);
        }
      }

      // 1. Free FPS KinematicCharacterController step
      if (!tourActive && playerEntity !== NONE_ENTITY) {
        const speed = sprintHeld ? 9.5 : 6.4;
        const fwdX = -Math.sin(fpsYaw);
        const fwdZ = -Math.cos(fpsYaw);
        const rightX = Math.cos(fpsYaw);
        const rightZ = -Math.sin(fpsYaw);
        const wishX = (rightX * moveAxisX + fwdX * moveAxisY) * speed;
        const wishZ = (rightZ * moveAxisX + fwdZ * moveAxisY) * speed;

        if (jumpQueued && charGrounded) {
          fpsVertVel = 6.6;
        }
        jumpQueued = false;
        fpsVertVel -= 18.0 * fixedDt;

        g.world.moveCharacter(playerEntity, wishX * fixedDt, fpsVertVel * fixedDt, wishZ * fixedDt);
        const st = g.world.readCharacterState(playerEntity, charStateOut);
        if (st) {
          charGrounded = st.grounded;
          charSliding = st.sliding;
          if (st.grounded && fpsVertVel < 0) {
            fpsVertVel = -0.5;
          }
          const moving = Math.hypot(wishX, wishZ) > 0.5;
          if (st.grounded && moving) {
            footstepTimerS += fixedDt;
            if (footstepTimerS >= 0.38) {
              footstepTimerS = 0;
              g.audio.play3d(g.audio.builtin.footstep, st.posX, st.posY, st.posZ, {
                bus: 'combat',
                gain: 0.28,
                pitch: 0.92 + ((g.time.tick % 5) * 0.04),
                priority: 6,
              });
            }
          }
        }
      }

      // 2. Smoothly sweep Gantry Searchlight at 15 Hz (`tick % 4 === 0`)
      if ((g.time.tick % 4) === 0 && baseLights.length > 0) {
        const activeRig = lightSurgeActive ? surgeLights : baseLights;
        const sweepX = Math.sin(elapsedS * 0.85) * 0.38;
        const nextSpot = {
          ...activeRig[0]!,
          direction: [sweepX, -0.82, -0.45] as const,
        };
        activeRig[0] = nextSpot;
        g.scene.setLights(activeRig);
      }

      // 3. Per-drone staggered VAT Idle<->Walk reconciliation (keeps phase offsets intact & handles event cap)
      if (droneEntities.length > 0 && g.time.tick >= 4) {
        const sweepCount = Math.min(128, droneEntities.length);
        for (let k = 0; k < sweepCount; k++) {
          const idx = (vatWalkSweepCursor + k) % droneEntities.length;
          const entity = droneEntities[idx]!;
          if (!g.world.readPose(entity, poseOut)) continue;
          const px = poseOut[0]!;
          const pz = poseOut[2]!;
          const dx = px - (droneLastX[idx] ?? px);
          const dz = pz - (droneLastZ[idx] ?? pz);
          droneLastX[idx] = px;
          droneLastZ[idx] = pz;
          const movedSq = dx * dx + dz * dz;
          if (movedSq > 0.0025 && droneClipState[idx] === 0) {
            setDroneVatClip(idx, true);
          } else if (movedSq < 0.0004 && droneClipState[idx] === 1) {
            setDroneVatClip(idx, false);
          }
        }
        vatWalkSweepCursor = (vatWalkSweepCursor + sweepCount) % droneEntities.length;
      }

      // 3b. Deterministic RenderAnimRecord.fx hit-flash / shockwave pulse decay back to 0
      for (let i = 0; i < fxActiveCount; i++) {
        const entity = fxEntities[i]! as Entity;
        const level = fxLevels[i]!;
        const qByte = Math.round(clamp01(level) * 255) & 0xff;
        if (qByte !== fxLastByte[i]!) {
          g.world.setAnimClip(entity, { fx: qByte / 255, fxOnly: true });
          fxLastByte[i] = qByte;
        }
        if (qByte === 0) {
          const last = fxActiveCount - 1;
          fxEntities[i] = fxEntities[last]!;
          fxLevels[i] = fxLevels[last]!;
          fxLastByte[i] = fxLastByte[last]!;
          fxActiveCount = last;
          i -= 1;
        } else {
          const next = level - fixedDt * 2.4;
          fxLevels[i] = next > 0 ? next : 0;
        }
      }

      // 4. Staggered 80-voice debris cascade (2 voices/tick over 40 ticks -> 64+8 steal-fade)
      if (stressQueueRemaining > 0) {
        const batch = Math.min(2, stressQueueRemaining);
        for (let i = 0; i < batch; i++) {
          const idx = 80 - stressQueueRemaining;
          stressQueueRemaining -= 1;
          const ang = idx * 0.45;
          const rad = 3.0 + (idx % 7) * 1.4;
          const sx = Math.cos(ang) * rad;
          const sz = -2.0 + Math.sin(ang) * rad;
          const sy = 0.6 + (idx % 4) * 0.8;
          const snd = idx % 2 === 0 ? g.audio.builtin.ricochet : g.audio.builtin.footstep;
          g.audio.play3d(snd, sx, sy, sz, {
            bus: 'combat',
            gain: 0.16,
            pitch: 0.72 + (idx % 9) * 0.09,
            durationTicks: 150,
            priority: 6,
          });
        }
      }

      // 5. Optional Live Doppler Shift Chirp on Helical Telemetry Drone (`[P]`)
      if (dopplerActive && (g.time.tick % 12) === 0) {
        const orb = computeBeaconOrbit(elapsedS);
        const cam = g.camera.pose;
        const pitch = computeDopplerPitch(
          cam.x,
          cam.y,
          cam.z,
          0,
          0,
          0,
          orb.x,
          orb.y,
          orb.z,
          orb.vx * 3.5,
          orb.vy * 3.5,
          orb.vz * 3.5,
          1.0,
          dopplerSettings,
        );
        g.audio.play3d(soundOr('beacon_pulse', g.audio.builtin.ping), orb.x, orb.y, orb.z, {
          bus: 'ambience',
          gain: 0.2,
          pitch,
          durationTicks: 18,
          priority: 5,
        });
      }

      const realOcc = coreVoiceId >= 0 ? g.audio.getVoiceOcclusion(coreVoiceId) : 1.0;
      syncUiSlots(realOcc);
    },
  });
});

export default foundryGame;
