import * as THREE from 'three';
import { ZSTDDecoder } from 'three/addons/libs/zstddec.module.js';
import {
  AUDIO_PARAM_REVERB_DAMPING,
  AUDIO_PARAM_REVERB_PRE_DELAY_MS,
  AUDIO_PARAM_REVERB_RETURN_GAIN,
  AUDIO_PARAM_REVERB_RT60_DC,
  AUDIO_PARAM_REVERB_RT60_HF,
  COHORT_FLAG_ANIMATED,
  COHORT_FLAG_NO_SHADOW,
  COHORT_ARCHETYPE_BYTE_OFFSETS,
  COHORT_ARCHETYPE_BYTES,
  DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS,
  DYNAMIC_SHAPE_SPEC_BYTES,
  DynamicShapeKind,
  GAME_CMD_CAPACITY,
  GAME_CMD_MAGIC,
  GAME_COMMAND_BUFFER_BYTE_OFFSETS,
  GAME_COMMAND_BYTE_OFFSETS,
  GAME_COMMAND_BYTES,
  GAME_UI_SLOTS,
  GERRY_ABI_VERSION,
  GameOpcode,
  GameWorldMode,
  InputAction,
  SPAWN_FLAG_COLLISION_EVENTS,
  SPAWN_FLAG_RENDERABLE,
  SPAWN_FLAG_TIER_B,
  WORLD_BUILD_TABLES_BYTE_OFFSETS,
  WORLD_CONFIG_BYTE_OFFSETS,
  WORLD_CONFIG_BYTES,
  WORLD_FLAG_BUILTIN_PLAYER,
  WORLD_FLAG_NAV_ENABLED,
} from '@gerry-engine/abi';
import {
  AudioPacketScratchEncoder,
  BuiltinProceduralAssetId,
} from '@gerry-engine/audio-host';
import {
  type PbrMaterialSpec,
  type QualityPreset,
  type VatAssetMetadata,
  buildVatClipTableArray,
  createVatBindingFromAsset,
  loadVatKtx2DataTexture,
  parseVatMetadata,
} from '@gerry-engine/renderer-webgpu';
import type {
  EngineGameHost,
  EngineGameHostContext,
  SimWasmExports,
} from '@gerry-engine/runtime';

export interface FoundryHostOptions {
  readonly assetsBaseUrl: string;
  readonly quality: QualityPreset;
  readonly initialTour: boolean;
  readonly mobilePreset: boolean;
  readonly seed?: number;
}

const VAULT_DOOR_GROUP_ID = 1;
const SHAPE_BARREL = 0;
const SHAPE_CRATE = 1;
const COHORT_VAT_DRONE = 8;
const GAME_OP_SET_ANIM_CLIP = 14;

const PROP_BARREL_LOCS: ReadonlyArray<readonly [number, number, number]> = [
  [-6.2, 0.56, 9.2],
  [-5.5, 0.56, 9.5],
  [-6.0, 0.56, 8.4],
  [6.0, 0.56, 9.0],
  [6.6, 0.56, 8.5],
  [-8.2, 0.56, -3.8],
  [-8.8, 0.56, -4.5],
  [8.4, 0.56, -4.2],
  [-5.0, 0.56, -14.5],
  [5.2, 0.56, -14.2],
];

const PROP_CRATE_LOCS: ReadonlyArray<readonly [number, number, number]> = [
  [-6.8, 0.56, 10.8],
  [6.8, 0.56, 10.6],
  [-10.2, 0.56, -1.5],
  [10.2, 0.56, -1.5],
  [-11.0, 0.56, -12.5],
  [11.0, 0.56, -12.5],
  [-2.6, 0.56, 12.6],
  [2.6, 0.56, 12.6],
];

interface TourWaypoint {
  readonly pos: readonly [number, number, number];
  readonly target: readonly [number, number, number];
  readonly durationSec: number;
  readonly wantDoorOpen: boolean;
}

const TOUR_WAYPOINTS: readonly TourWaypoint[] = [
  // Cam 01: Airlock Refuge facing closed Vault Door + CRT terminal
  { pos: [-1.75, 1.65, 28.6], target: [0.0, 2.0, 17.8], durationSec: 4.5, wantDoorOpen: false },
  // Cam 02: Breach Reveal stepping through opening Vault Door toward Plasma Core
  { pos: [-0.65, 1.75, 20.1], target: [0.0, 2.6, -4.0], durationSec: 5.5, wantDoorOpen: true },
  // Cam 03: Prospect Overview high framing across drone ribbons & catwalks
  { pos: [-8.4, 7.2, 16.0], target: [0.0, 2.4, -5.0], durationSec: 6.5, wantDoorOpen: true },
  // Cam 04: North Catwalk reverse frame looking across turrets, core & airlock breach
  { pos: [8.8, 6.4, -18.8], target: [0.0, 2.4, 2.0], durationSec: 6.0, wantDoorOpen: true },
];

interface RawCookedVatJson {
  readonly schema?: string;
  readonly format?: string;
  readonly posScale?: number;
  readonly mesh?: {
    readonly vertexCount?: number;
    readonly bindBounds?: readonly [readonly number[], readonly number[]];
  };
  readonly textures?: {
    readonly position?: {
      readonly width?: number;
      readonly height?: number;
    };
  };
  readonly clips?: ReadonlyArray<{
    readonly name?: string;
    readonly firstFrame: number;
    readonly frameCount: number;
    readonly loop?: boolean;
    readonly fps?: number;
  }>;
}

function adaptVatJsonToMetadata(raw: RawCookedVatJson): VatAssetMetadata {
  if (raw.format === 'gerry.vat/1') {
    return parseVatMetadata(raw as unknown as Record<string, unknown>);
  }
  const normalized: Record<string, unknown> = {
    format: 'gerry.vat/1',
    vertexCount: raw.mesh?.vertexCount ?? 302,
    texWidth: raw.textures?.position?.width ?? 2048,
    texHeight: raw.textures?.position?.height ?? 17,
    posScale: raw.posScale ?? 1.0,
    ...(raw.mesh?.bindBounds
      ? { aabbMin: raw.mesh.bindBounds[0], aabbMax: raw.mesh.bindBounds[1] }
      : {}),
    clips: (raw.clips ?? []).map((c) => ({
      name: c.name,
      firstFrame: c.firstFrame,
      frameCount: c.frameCount,
      loop: c.loop ?? true,
      fps: c.fps ?? 24,
    })),
  };
  return parseVatMetadata(normalized);
}

async function fetchTextureBitmap(url: string, colorSpace: THREE.ColorSpace): Promise<THREE.Texture> {
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`Failed to fetch texture ${url}: HTTP ${resp.status}`);
  }
  const blob = await resp.blob();
  const bitmap = await createImageBitmap(blob, {
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
  });
  const tex = new THREE.Texture(bitmap);
  tex.flipY = false;
  tex.colorSpace = colorSpace;
  tex.needsUpdate = true;
  return tex;
}

function bakeUnitGeometryFromMesh(mesh: THREE.Mesh, targetHalfExtents: readonly [number, number, number]): {
  geometry: THREE.BufferGeometry;
  materialSpec: PbrMaterialSpec;
} {
  const geo = mesh.geometry.clone();
  mesh.updateWorldMatrix(true, false);
  const srcBox = new THREE.Box3().setFromBufferAttribute(
    geo.getAttribute('position') as THREE.BufferAttribute,
  );
  const srcSize = new THREE.Vector3();
  const srcCenter = new THREE.Vector3();
  srcBox.getSize(srcSize);
  srcBox.getCenter(srcCenter);

  const sx = (targetHalfExtents[0] * 2) / Math.max(1e-4, srcSize.x);
  const sy = (targetHalfExtents[1] * 2) / Math.max(1e-4, srcSize.y);
  const sz = (targetHalfExtents[2] * 2) / Math.max(1e-4, srcSize.z);
  const uniformScale = Math.min(sx, sy, sz);

  geo.translate(-srcCenter.x, -srcCenter.y, -srcCenter.z);
  geo.scale(uniformScale, uniformScale, uniformScale);
  geo.computeBoundingSphere();
  geo.computeBoundingBox();

  const srcMat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as
    | THREE.MeshStandardMaterial
    | undefined;
  const materialSpec: PbrMaterialSpec = {
    name: srcMat?.name || `FoundryProp_${mesh.name}`,
    color: srcMat?.color ? srcMat.color.getHex() : 0xb45309,
    roughness: srcMat?.roughness ?? 0.48,
    metalness: srcMat?.metalness ?? 0.45,
    albedoMap: srcMat?.map ?? null,
    normalMap: srcMat?.normalMap ?? null,
    emissive: srcMat?.emissive ? srcMat.emissive.getHex() : 0x000000,
    emissiveIntensity: srcMat?.emissiveIntensity ?? 0,
    castShadow: true,
    receiveShadow: true,
  };
  return { geometry: geo, materialSpec };
}

class RawCommandWriter {
  private sim: SimWasmExports;
  private cmdPtr = 0;

  constructor(sim: SimWasmExports) {
    this.sim = sim;
    this.cmdPtr = typeof sim.sim_cmd_ptr === 'function' ? sim.sim_cmd_ptr() : 0;
  }

  public begin(epoch: number, dt: number): void {
    this.cmdPtr = typeof this.sim.sim_cmd_ptr === 'function' ? this.sim.sim_cmd_ptr() : 0;
    if (this.cmdPtr <= 0) return;
    const u32 = new Uint32Array(this.sim.memory.buffer);
    const f32 = new Float32Array(this.sim.memory.buffer);
    const h = this.cmdPtr >>> 2;
    u32[h + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.magic >>> 2)] = GAME_CMD_MAGIC;
    u32[h + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.abiVersion >>> 2)] = GERRY_ABI_VERSION;
    if ((u32[h + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.capacity >>> 2)] ?? 0) === 0) {
      u32[h + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.capacity >>> 2)] = GAME_CMD_CAPACITY;
    }
    u32[h + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.count >>> 2)] = 0;
    u32[h + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.frameEpoch >>> 2)] = epoch >>> 0;
    f32[h + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.frameDtBits >>> 2)] = dt;
  }

  private alloc(opcode: number, flags: number, aux16: number, target: number): number {
    if (this.cmdPtr <= 0) return -1;
    const u32 = new Uint32Array(this.sim.memory.buffer);
    const h = this.cmdPtr >>> 2;
    const cap = u32[h + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.capacity >>> 2)] ?? GAME_CMD_CAPACITY;
    const countIdx = h + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.count >>> 2);
    const idx = u32[countIdx] ?? 0;
    if (idx >= cap) return -1;
    u32[countIdx] = idx + 1;
    const byteOff = this.cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + idx * GAME_COMMAND_BYTES;
    const w = byteOff >>> 2;
    u32[w] = (opcode & 0xff) | ((flags & 0xff) << 8) | ((aux16 & 0xffff) << 16);
    u32[w + (GAME_COMMAND_BYTE_OFFSETS.target >>> 2)] = target >>> 0;
    return byteOff;
  }

  public spawnBody(
    target: number,
    shapeId: number,
    x: number,
    y: number,
    z: number,
    scale: number,
    bucket: number,
  ): void {
    const base = this.alloc(GameOpcode.SpawnBody, 0, shapeId, target);
    if (base < 0) return;
    const buf = this.sim.memory.buffer;
    const f32 = new Float32Array(buf);
    const u32 = new Uint32Array(buf);
    const u16 = new Uint16Array(buf);
    const u8 = new Uint8Array(buf);
    const pw = (base + GAME_COMMAND_BYTE_OFFSETS.spawnPos) >>> 2;
    f32[pw] = x;
    f32[pw + 1] = y;
    f32[pw + 2] = z;
    f32[(base + GAME_COMMAND_BYTE_OFFSETS.spawnScale) >>> 2] = scale;
    u32[(base + GAME_COMMAND_BYTE_OFFSETS.spawnTags) >>> 2] = 0;
    u8[base + GAME_COMMAND_BYTE_OFFSETS.spawnCohortBucket] = bucket & 0xff;
    u8[base + GAME_COMMAND_BYTE_OFFSETS.spawnPhysMaterial] = 0;
    u16[(base + GAME_COMMAND_BYTE_OFFSETS.spawnFlags) >>> 1] =
      SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_COLLISION_EVENTS;
  }

  public spawnCrowdDrone(
    target: number,
    x: number,
    y: number,
    z: number,
    scale: number,
    bucket: number,
  ): void {
    const base = this.alloc(GameOpcode.SpawnLight, 0, 1 /* crowd tier B */, target);
    if (base < 0) return;
    const buf = this.sim.memory.buffer;
    const f32 = new Float32Array(buf);
    const u32 = new Uint32Array(buf);
    const u16 = new Uint16Array(buf);
    const u8 = new Uint8Array(buf);
    const pw = (base + GAME_COMMAND_BYTE_OFFSETS.spawnPos) >>> 2;
    f32[pw] = x;
    f32[pw + 1] = y;
    f32[pw + 2] = z;
    f32[(base + GAME_COMMAND_BYTE_OFFSETS.spawnScale) >>> 2] = scale;
    u32[(base + GAME_COMMAND_BYTE_OFFSETS.spawnTags) >>> 2] = 0;
    u8[base + GAME_COMMAND_BYTE_OFFSETS.spawnCohortBucket] = bucket & 0xff;
    u8[base + GAME_COMMAND_BYTE_OFFSETS.spawnPhysMaterial] = 0;
    u16[(base + GAME_COMMAND_BYTE_OFFSETS.spawnFlags) >>> 1] =
      SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_TIER_B;
  }

  public setAnimClip(
    target: number,
    clipA: number,
    rate: number,
    phase: number,
    variation: number,
    loop = true,
  ): void {
    // ANIM_FLAG_LOOP=1, ANIM_FLAG_PLAYING=8
    const flags = (loop ? 1 : 0) | 8;
    const base = this.alloc(GAME_OP_SET_ANIM_CLIP, flags, clipA & 0xff, target);
    if (base < 0) return;
    const buf = this.sim.memory.buffer;
    const f32 = new Float32Array(buf);
    const u32 = new Uint32Array(buf);
    const w = (base + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2;
    f32[w] = rate;
    f32[w + 1] = phase;
    u32[w + 2] = variation >>> 0;
    u32[w + 3] = 0;
  }

  public applyImpulse(target: number, ix: number, iy: number, iz: number): void {
    const base = this.alloc(GameOpcode.ApplyImpulse, 0, 0, target);
    if (base < 0) return;
    const f32 = new Float32Array(this.sim.memory.buffer);
    const vw = (base + GAME_COMMAND_BYTE_OFFSETS.vec3V) >>> 2;
    f32[vw] = ix;
    f32[vw + 1] = iy;
    f32[vw + 2] = iz;
    const pw = (base + GAME_COMMAND_BYTE_OFFSETS.vec3P) >>> 2;
    f32[pw] = 0;
    f32[pw + 1] = 0;
    f32[pw + 2] = 0;
  }

  public setCameraPose(
    x: number,
    y: number,
    z: number,
    qx: number,
    qy: number,
    qz: number,
    qw: number,
  ): void {
    const base = this.alloc(GameOpcode.SetCameraPose, 0, 0, 0);
    if (base < 0) return;
    const buf = this.sim.memory.buffer;
    const f32 = new Float32Array(buf);
    const i16 = new Int16Array(buf);
    const pw = (base + GAME_COMMAND_BYTE_OFFSETS.posePos) >>> 2;
    f32[pw] = x;
    f32[pw + 1] = y;
    f32[pw + 2] = z;
    const qOff = (base + GAME_COMMAND_BYTE_OFFSETS.poseQuatSnorm16) >>> 1;
    const clampQ = (v: number) => Math.max(-32767, Math.min(32767, Math.round(v * 32767)));
    i16[qOff] = clampQ(qx);
    i16[qOff + 1] = clampQ(qy);
    i16[qOff + 2] = clampQ(qz);
    i16[qOff + 3] = clampQ(qw);
  }

  public setCameraMode(builtinFps: boolean): void {
    const base = this.alloc(GameOpcode.SetCameraMode, builtinFps ? 1 : 0, 0, 0);
    if (base < 0) return;
    const u32 = new Uint32Array(this.sim.memory.buffer);
    const w = (base + GAME_COMMAND_BYTE_OFFSETS.flagsSetMask) >>> 2;
    u32[w] = builtinFps ? 1 : 0;
    u32[w + 1] = 0;
  }

  public setSceneGroup(groupId: number, enabled: boolean, gainQ8 = 255): void {
    const base = this.alloc(GameOpcode.SceneGroupSet, enabled ? 1 : 0, enabled ? 1 : 0, groupId);
    if (base < 0) return;
    const u32 = new Uint32Array(this.sim.memory.buffer);
    const w = (base + GAME_COMMAND_BYTE_OFFSETS.flagsSetMask) >>> 2;
    u32[w] = gainQ8 & 0xff;
    u32[w + 1] = 0;
  }

  public navAssign(target: number, slot: number, speed: number): void {
    const base = this.alloc(GameOpcode.NavAssign, 0, 0, target);
    if (base < 0) return;
    const buf = this.sim.memory.buffer;
    const f32 = new Float32Array(buf);
    const u32 = new Uint32Array(buf);
    const w = (base + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2;
    f32[w] = 0;
    f32[w + 1] = 0;
    f32[w + 2] = 0;
    f32[w + 3] = speed;
    u32[w + 4] = slot >>> 0;
    u32[w + 5] = 0;
  }
}

export function createFoundryHost(options: FoundryHostOptions): EngineGameHost {
  const assetsBase = options.assetsBaseUrl.replace(/\/+$/, '');
  const droneTargetCount = options.mobilePreset ? 4096 : 12288;
  const seed = options.seed ?? 0x464f554e;

  let doorOpen = false;
  let doorManualOverride = false;
  let prevTourWaypointIdx = 0;
  let doorProgress = 0;
  let tourActive = options.initialTour;
  let tourWaypointIdx = 0;
  let tourElapsedSec = 0;
  let shockwaveCount = 0;
  let prevButtonsHeld = 0n;
  let frameEpoch = 0;

  let vaultDoorL: THREE.Object3D | null = null;
  let vaultDoorR: THREE.Object3D | null = null;
  const sceneMixers: THREE.AnimationMixer[] = [];
  const dynamicEntities: number[] = [];
  const droneEntities: number[] = [];
  const disposableResources: Array<{ dispose?: () => void }> = [];
  const audioEncoder = new AudioPacketScratchEncoder();

  const camPosVec = new THREE.Vector3();
  const camTargetVec = new THREE.Vector3();
  const camMat = new THREE.Matrix4();
  const camQuat = new THREE.Quaternion();
  const upVec = new THREE.Vector3(0, 1, 0);

  let writer: RawCommandWriter | null = null;

  function applyReverbZone(ctx: EngineGameHostContext, open: boolean): void {
    const tick = ctx.sim.sim_tick_count();
    const params: ReadonlyArray<[number, number]> = open
      ? [
          [AUDIO_PARAM_REVERB_RT60_DC, 2.5],
          [AUDIO_PARAM_REVERB_RT60_HF, 1.55],
          [AUDIO_PARAM_REVERB_DAMPING, 0.28],
          [AUDIO_PARAM_REVERB_RETURN_GAIN, 0.46],
          [AUDIO_PARAM_REVERB_PRE_DELAY_MS, 26],
        ]
      : [
          [AUDIO_PARAM_REVERB_RT60_DC, 0.72],
          [AUDIO_PARAM_REVERB_RT60_HF, 0.42],
          [AUDIO_PARAM_REVERB_DAMPING, 0.52],
          [AUDIO_PARAM_REVERB_RETURN_GAIN, 0.22],
          [AUDIO_PARAM_REVERB_PRE_DELAY_MS, 8],
        ];
    for (const [paramId, value] of params) {
      const words = audioEncoder.encodeSetParam({ paramId, value });
      ctx.audioTransport.enqueuePacketWords(words);
    }
    ctx.audioTransport.flush(tick);
  }

  function playDoorSlamSfx(ctx: EngineGameHostContext, opening: boolean): void {
    const tick = ctx.sim.sim_tick_count();
    const words = audioEncoder.encodePlayVoice({
      voiceId: 9001 + (shockwaveCount & 63),
      assetId: opening
        ? BuiltinProceduralAssetId.Explosion
        : BuiltinProceduralAssetId.RicochetImpact,
      busId: 3, // Combat
      priorityTier: 1,
      looping: false,
      spatial3d: true,
      posX: 0,
      posY: 2.2,
      posZ: 18.0,
      gain: 0.72,
      pitchRatio: opening ? 0.68 : 0.54,
      reverbSend: 0.55,
    });
    ctx.audioTransport.enqueuePacketWords(words);
    ctx.audioTransport.flush(tick);
  }

  function playShockwaveSfx(ctx: EngineGameHostContext, x: number, y: number, z: number): void {
    const tick = ctx.sim.sim_tick_count();
    const words = audioEncoder.encodePlayVoice({
      voiceId: 9200 + (shockwaveCount & 63),
      assetId: BuiltinProceduralAssetId.RifleShot,
      busId: 3,
      priorityTier: 1,
      looping: false,
      spatial3d: true,
      posX: x,
      posY: y,
      posZ: z,
      gain: 0.8,
      pitchRatio: 0.62,
      reverbSend: 0.45,
    });
    ctx.audioTransport.enqueuePacketWords(words);
    ctx.audioTransport.flush(tick);
  }

  function computeLookQuat(pos: THREE.Vector3, target: THREE.Vector3, outQuat: THREE.Quaternion): void {
    camMat.lookAt(pos, target, upVec);
    outQuat.setFromRotationMatrix(camMat);
  }

  function writeUiSlots(sim: SimWasmExports, out?: Float32Array): void {
    const ptr = typeof sim.sim_ui_state_ptr === 'function' ? sim.sim_ui_state_ptr() : 0;
    const slots = out ?? (ptr > 0 ? new Float32Array(sim.memory.buffer, ptr, GAME_UI_SLOTS) : null);
    if (!slots) return;
    slots[0] = doorProgress;
    slots[1] = tourActive ? 0 : 1;
    slots[2] = tourWaypointIdx;
    slots[3] = droneEntities.length;
    slots[4] = dynamicEntities.length;
    slots[5] = 1 - doorProgress * 0.92;
    slots[6] = shockwaveCount;
    slots[7] = doorOpen ? 1 : 0;
  }

  function setBreachOpen(ctx: EngineGameHostContext, w: RawCommandWriter, open: boolean): void {
    if (doorOpen === open) return;
    doorOpen = open;
    w.setSceneGroup(VAULT_DOOR_GROUP_ID, !open, 255);
    if (open) {
      ctx.sim.sim_nav_set_goal?.(0, 0.0, 20.0, 0);
    } else {
      ctx.sim.sim_nav_set_goal?.(0, 0.0, -4.0, 0);
    }
    playDoorSlamSfx(ctx, open);
    applyReverbZone(ctx, open);
  }

  return {
    onBeforeInit(ctx: EngineGameHostContext): void {
      const cfgPtr =
        typeof ctx.sim.sim_config_ptr === 'function' ? ctx.sim.sim_config_ptr() : 0;
      const tblPtr =
        typeof ctx.sim.sim_build_tables_ptr === 'function'
          ? ctx.sim.sim_build_tables_ptr()
          : 0;

      if (cfgPtr > 0) {
        const u8 = new Uint8Array(ctx.sim.memory.buffer);
        u8.fill(0, cfgPtr, cfgPtr + WORLD_CONFIG_BYTES);
        const u32 = new Uint32Array(ctx.sim.memory.buffer);
        const f32 = new Float32Array(ctx.sim.memory.buffer);
        const cw = cfgPtr >>> 2;
        u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.abiVersion >>> 2)] = GERRY_ABI_VERSION;
        u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.mode >>> 2)] = GameWorldMode.Empty;
        u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.flags >>> 2)] =
          WORLD_FLAG_BUILTIN_PLAYER | WORLD_FLAG_NAV_ENABLED;
        u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.bodyCapacity >>> 2)] = 32;
        u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.lightCapacity >>> 2)] = 0;

        const gw = (cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.gravity) >>> 2;
        f32[gw] = 0;
        f32[gw + 1] = -9.81;
        f32[gw + 2] = 0;

        u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.dynamicShapeCount >>> 2)] = 2;
        u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.cohortCount >>> 2)] = COHORT_VAT_DRONE + 1;
        u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.seed >>> 2)] = seed >>> 0;
        u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.difficulty >>> 2)] = 1;

        // Initial Airlock camera pose looking north (-Z) toward closed Vault Door
        const cp = (cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.cameraPos) >>> 2;
        f32[cp] = -1.75;
        f32[cp + 1] = 1.65;
        f32[cp + 2] = 28.6;
        const cq = (cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.cameraQuat) >>> 2;
        f32[cq + 3] = 1.0;

        u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.animCohortFirst >>> 2)] = COHORT_VAT_DRONE;
        u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.animCohortCount >>> 2)] = 1;
        u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.animChunkBase >>> 2)] = 0;
      }

      if (tblPtr > 0) {
        const buf = ctx.sim.memory.buffer;
        const u8 = new Uint8Array(buf);
        const f32 = new Float32Array(buf);
        const u32 = new Uint32Array(buf);

        const shapeSpecs: ReadonlyArray<{
          id: number;
          kind: number;
          hx: number;
          hy: number;
          hz: number;
          density: number;
        }> = [
          { id: SHAPE_BARREL, kind: DynamicShapeKind.Cylinder, hx: 0.36, hy: 0.54, hz: 0.36, density: 1.4 },
          { id: SHAPE_CRATE, kind: DynamicShapeKind.Box, hx: 0.54, hy: 0.54, hz: 0.54, density: 1.8 },
        ];

        for (const s of shapeSpecs) {
          const sOff = tblPtr + WORLD_BUILD_TABLES_BYTE_OFFSETS.shapes + s.id * DYNAMIC_SHAPE_SPEC_BYTES;
          u8[sOff + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.kind] = s.kind;
          u8[sOff + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.physMaterial] = 0;
          u8[sOff + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.cohortBucket] = s.id;
          u8[sOff + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.flags] =
            SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_COLLISION_EVENTS;
          const hw = (sOff + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.halfExtents) >>> 2;
          f32[hw] = s.hx;
          f32[hw + 1] = s.hy;
          f32[hw + 2] = s.hz;
          f32[(sOff + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.density) >>> 2] = s.density;
          f32[(sOff + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.friction) >>> 2] = 0.65;
          f32[(sOff + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.restitution) >>> 2] = 0.15;

          const cOff = tblPtr + WORLD_BUILD_TABLES_BYTE_OFFSETS.cohorts + s.id * COHORT_ARCHETYPE_BYTES;
          u32[(cOff + COHORT_ARCHETYPE_BYTE_OFFSETS.meshId) >>> 2] = s.id;
          u32[(cOff + COHORT_ARCHETYPE_BYTE_OFFSETS.materialId) >>> 2] = s.id;
          u32[(cOff + COHORT_ARCHETYPE_BYTE_OFFSETS.flags) >>> 2] = 0;
        }

        const vatCohortOff =
          tblPtr + WORLD_BUILD_TABLES_BYTE_OFFSETS.cohorts + COHORT_VAT_DRONE * COHORT_ARCHETYPE_BYTES;
        u32[(vatCohortOff + COHORT_ARCHETYPE_BYTE_OFFSETS.meshId) >>> 2] = COHORT_VAT_DRONE;
        u32[(vatCohortOff + COHORT_ARCHETYPE_BYTE_OFFSETS.materialId) >>> 2] = COHORT_VAT_DRONE;
        u32[(vatCohortOff + COHORT_ARCHETYPE_BYTE_OFFSETS.flags) >>> 2] =
          COHORT_FLAG_ANIMATED | (options.mobilePreset ? COHORT_FLAG_NO_SHADOW : 0);
      }
    },

    async onInit(ctx: EngineGameHostContext): Promise<void> {
      const { renderer, sim } = ctx;
      writer = new RawCommandWriter(sim);

      // 1. Load & apply Zstd HalfFloat IBL + atmospheric FogExp2 ("Smoking the Set")
      const [
        iblBytes,
        envGltf,
        propsGltf,
        heroesGltf,
        droneMeshGltf,
        vatJsonResp,
        vatPosResp,
        vatNrmResp,
        droneAlbedoTex,
      ] = await Promise.all([
        fetch(`${assetsBase}/foundry-ibl.f16z`).then(async (r) => {
          if (!r.ok) throw new Error(`Failed to fetch foundry-ibl.f16z (${r.status})`);
          return new Uint8Array(await r.arrayBuffer());
        }),
        renderer.streamer.loadGltf(`${assetsBase}/foundry-env.glb`),
        renderer.streamer.loadGltf(`${assetsBase}/foundry-props.glb`),
        renderer.streamer.loadGltf(`${assetsBase}/foundry-heroes.glb`),
        renderer.streamer.loadGltf(`${assetsBase}/foundry-drone.mesh.glb`),
        fetch(`${assetsBase}/foundry-drone.vat.json`).then(async (r) => {
          if (!r.ok) throw new Error(`Failed to fetch foundry-drone.vat.json (${r.status})`);
          return (await r.json()) as RawCookedVatJson;
        }),
        fetch(`${assetsBase}/foundry-drone.vat.pos.ktx2`).then(async (r) => {
          if (!r.ok) throw new Error(`Failed to fetch foundry-drone.vat.pos.ktx2 (${r.status})`);
          return new Uint8Array(await r.arrayBuffer());
        }),
        fetch(`${assetsBase}/foundry-drone.vat.nrm.ktx2`).then(async (r) => {
          if (!r.ok) throw new Error(`Failed to fetch foundry-drone.vat.nrm.ktx2 (${r.status})`);
          return new Uint8Array(await r.arrayBuffer());
        }),
        fetchTextureBitmap(`${assetsBase}/foundry-drone-albedo.png`, THREE.SRGBColorSpace),
      ]);

      const zstd = new ZSTDDecoder();
      await zstd.init();
      const rawIblBytes = zstd.decode(iblBytes, 512 * 256 * 4 * 2);
      const iblCopy = new Uint8Array(rawIblBytes.byteLength);
      iblCopy.set(rawIblBytes);
      const iblHalf = new Uint16Array(iblCopy.buffer);
      const iblTex = new THREE.DataTexture(
        iblHalf,
        512,
        256,
        THREE.RGBAFormat,
        THREE.HalfFloatType,
      );
      iblTex.flipY = false;
      iblTex.mapping = THREE.EquirectangularReflectionMapping;
      iblTex.minFilter = THREE.LinearFilter;
      iblTex.magFilter = THREE.LinearFilter;
      iblTex.colorSpace = THREE.LinearSRGBColorSpace;
      iblTex.needsUpdate = true;
      renderer.setEnvironmentTexture(iblTex, {
        envIntensity: 0.56,
        backgroundColor: 0x050911,
      });
      iblTex.dispose();

      renderer.setFog(new THREE.FogExp2(0x0b1622, 0.0135));
      renderer.setAmbientFill(0.16, 1.35);

      // 2. Mount Foundry Environment (.glb) + fix decal/CRT Z-layering + capture Vault door leaves
      envGltf.scene.traverse((obj) => {
        if (obj.name === 'Vault_Door_Leaf_L') vaultDoorL = obj;
        if (obj.name === 'Vault_Door_Leaf_R') vaultDoorR = obj;
        if ((obj as THREE.Mesh).isMesh) {
          const m = obj as THREE.Mesh;
          const isDecal =
            obj.name.startsWith('Decal_') || obj.name.includes('_CRT_') || obj.name.startsWith('VFX_');
          m.castShadow = !isDecal;
          m.receiveShadow = !obj.name.startsWith('VFX_');
          const mats = Array.isArray(m.material) ? m.material : [m.material];
          for (const mat of mats) {
            if (!mat) continue;
            const std = mat as THREE.MeshStandardMaterial;
            if (mat.name === '15_Decal_Atlas_PBR' || obj.name.startsWith('Decal_')) {
              std.transparent = true;
              std.alphaTest = 0.03;
              std.depthWrite = false;
              std.polygonOffset = true;
              std.polygonOffsetFactor = -2;
              std.polygonOffsetUnits = -2;
              std.roughness = Math.min(std.roughness, 0.85);
            } else if (mat.name === 'VFX_Core_Filament') {
              std.emissive = new THREE.Color(0x22d3ee);
              std.emissiveIntensity = 3.2;
              std.toneMapped = false;
            } else if (mat.name === '06_Pillar_RuneGlow' || mat.name === '08_Teleporter_Pad') {
              std.emissiveIntensity = Math.max(std.emissiveIntensity ?? 0, 1.45);
            }
          }
        }
      });
      renderer.scene.add(envGltf.scene);
      disposableResources.push(droneAlbedoTex);

      if (envGltf.animations.length > 0) {
        const envMixer = new THREE.AnimationMixer(envGltf.scene);
        for (const clip of envGltf.animations) {
          if (clip.name.startsWith('VFX_Core_Ring')) {
            const act = envMixer.clipAction(clip);
            act.play();
          }
        }
        sceneMixers.push(envMixer);
      }

      // Calibrated practical Foundry lighting (2800K warm Airlock refuge vs 7800K Plasma Core contrast)
      const lightGroup = new THREE.Group();
      lightGroup.name = 'FoundryPracticalLights';

      const airlockWarm0 = new THREE.PointLight(0xffb469, 28, 20, 1.7);
      airlockWarm0.position.set(0, 4.1, 27.5);
      const airlockWarm1 = new THREE.PointLight(0xffb469, 26, 18, 1.7);
      airlockWarm1.position.set(0, 4.1, 21.5);
      const crtGlow = new THREE.PointLight(0xfb7185, 6.5, 6.5, 2.0);
      crtGlow.position.set(1.9, 1.65, 19.3);
      const coreCyan = new THREE.PointLight(0x22d3ee, 85, 36, 1.4);
      coreCyan.position.set(0, 3.2, -4.0);
      const coreRim = new THREE.PointLight(0x38bdf8, 52, 40, 1.5);
      coreRim.position.set(0, 10.5, -22.5);
      lightGroup.add(airlockWarm0, airlockWarm1, crtGlow, coreCyan, coreRim);
      renderer.scene.add(lightGroup);

      // 3. Extract Prop geometries/materials (Barrel + Crate) & place static Generator
      let barrelMesh: THREE.Mesh | null = null;
      let crateMesh: THREE.Mesh | null = null;
      const barrelRoot = propsGltf.scene.getObjectByName('Phys_Barrel_0');
      const crateRoot = propsGltf.scene.getObjectByName('Phys_Crate_0');
      const generatorObj = propsGltf.scene.getObjectByName('Prop_Airlock_Generator') ?? null;

      barrelRoot?.traverse((obj) => {
        if (!barrelMesh && (obj as THREE.Mesh).isMesh) {
          barrelMesh = obj as THREE.Mesh;
        }
      });
      crateRoot?.traverse((obj) => {
        if (!crateMesh && (obj as THREE.Mesh).isMesh) {
          crateMesh = obj as THREE.Mesh;
        }
      });

      if (generatorObj) {
        generatorObj.position.set(-3.6, 0, 24.0);
        renderer.scene.add(generatorObj);
      }

      if (barrelMesh) {
        const bakedBarrel = bakeUnitGeometryFromMesh(barrelMesh, [0.36, 0.54, 0.36]);
        renderer.registerCohortGeometry(SHAPE_BARREL, bakedBarrel.geometry);
        renderer.registerCohortMaterial(SHAPE_BARREL, bakedBarrel.materialSpec);
        disposableResources.push(bakedBarrel.geometry);
      }
      if (crateMesh) {
        const bakedCrate = bakeUnitGeometryFromMesh(crateMesh, [0.54, 0.54, 0.54]);
        renderer.registerCohortGeometry(SHAPE_CRATE, bakedCrate.geometry);
        renderer.registerCohortMaterial(SHAPE_CRATE, bakedCrate.materialSpec);
        disposableResources.push(bakedCrate.geometry);
      }

      // 4. Position Heroes + Skeleton/Mixer animation (Buster Drone, Security Bot, Twin Turrets)
      const heroesRoot = heroesGltf.scene;
      const buster = heroesRoot.getObjectByName('Hero_Buster_Drone');
      const secBot = heroesRoot.getObjectByName('Hero_PUC_SecurityBot');
      const turretW = heroesRoot.getObjectByName('Hero_Turret_Catwalk_W');
      if (buster) buster.position.set(0, 5.82, -4.4);
      if (secBot) secBot.position.set(-3.8, 0, 5.6);
      if (turretW) turretW.position.set(-13.5, 5.025, -20.0);

      heroesRoot.traverse((o) => {
        if ((o as THREE.Mesh).isMesh) {
          o.castShadow = !options.mobilePreset;
          o.receiveShadow = true;
        }
      });
      renderer.scene.add(heroesRoot);

      if (turretW) {
        const turretE = turretW.clone(true);
        turretE.name = 'Hero_Turret_Catwalk_E';
        turretE.position.set(13.5, 5.025, -20.0);
        turretE.rotation.y = Math.PI * 0.15;
        renderer.scene.add(turretE);
      }

      if (heroesGltf.animations.length > 0) {
        const heroMixer = new THREE.AnimationMixer(heroesRoot);
        for (const clip of heroesGltf.animations) {
          const act = heroMixer.clipAction(clip);
          act.play();
        }
        sceneMixers.push(heroMixer);
      }

      // 5. Register Cooked VAT Swarm Drone (`foundry-drone.mesh.glb` + KTX2 + Albedo PNG)
      let droneGeo: THREE.BufferGeometry | null = null;
      droneMeshGltf.scene.traverse((o) => {
        if (!droneGeo && (o as THREE.Mesh).isMesh) {
          droneGeo = (o as THREE.Mesh).geometry;
        }
      });
      if (!droneGeo) {
        throw new Error('foundry-drone.mesh.glb did not contain a valid Mesh geometry');
      }

      const vatMeta = adaptVatJsonToMetadata(vatJsonResp);
      const [posTex, nrmTex] = await Promise.all([
        loadVatKtx2DataTexture(vatPosResp),
        loadVatKtx2DataTexture(vatNrmResp),
      ]);
      const clipTable = buildVatClipTableArray(vatMeta);
      const vatBinding = createVatBindingFromAsset({
        metadata: vatMeta,
        posTex,
        nrmTex,
        clipTable,
        clipTableHash: 0x4f3a4630,
        dispose() {
          posTex.dispose();
          nrmTex.dispose();
        },
      });
      disposableResources.push(posTex, nrmTex);

      renderer.registerVatCohort(
        COHORT_VAT_DRONE,
        COHORT_VAT_DRONE,
        droneGeo,
        {
          name: 'Swarm_Drone_VAT',
          color: 0xf1f5f9,
          roughness: 0.44,
          metalness: 0.65,
          albedoMap: droneAlbedoTex,
          emissive: 0x000000,
          emissiveIntensity: 0.0,
          castShadow: !options.mobilePreset,
          receiveShadow: true,
        },
        vatBinding,
      );

      // 6. Configure NavMesh Flow-Field around Central Foundry Pillars & Bulkhead
      sim.sim_nav_configure?.(-32, -32, 1.0, 64, 64);
      sim.sim_nav_set_avoidance?.(28.0, options.mobilePreset ? 1024 : 2048, 1);
      sim.sim_nav_set_goal?.(0, 0.0, -4.0, 0);

      // Ensure Vault Door GCOL group starts CLOSED (blocking Rapier & 5-ray acoustics)
      writer.begin(1, 0);
      writer.setSceneGroup(VAULT_DOOR_GROUP_ID, true, 255);

      // Spawn Dynamic Rapier Barrels & Crates
      for (const [x, y, z] of PROP_BARREL_LOCS) {
        if (typeof sim.sim_entity_alloc === 'function') {
          const ent = sim.sim_entity_alloc() >>> 0;
          if (ent !== 0xffffffff) {
            dynamicEntities.push(ent);
            writer.spawnBody(ent, SHAPE_BARREL, x, y, z, 1.0, SHAPE_BARREL);
          }
        }
      }
      for (const [x, y, z] of PROP_CRATE_LOCS) {
        if (typeof sim.sim_entity_alloc === 'function') {
          const ent = sim.sim_entity_alloc() >>> 0;
          if (ent !== 0xffffffff) {
            dynamicEntities.push(ent);
            writer.spawnBody(ent, SHAPE_CRATE, x, y, z, 1.0, SHAPE_CRATE);
          }
        }
      }
      sim.sim_step_frame(0);

      // 7. Batch-spawn VAT Swarm Drones in Twin West & East Cathedral Ribbons
      const batchSize = 250;
      let rng = seed ^ 0x9e3779b9;
      let spawned = 0;
      while (spawned < droneTargetCount) {
        writer.begin(2 + spawned, 0);
        const end = Math.min(droneTargetCount, spawned + batchSize);
        for (let i = spawned; i < end; i++) {
          if (typeof sim.sim_entity_alloc !== 'function') break;
          const ent = sim.sim_entity_alloc() >>> 0;
          if (ent === 0xffffffff) break;
          droneEntities.push(ent);

          rng ^= rng << 13;
          rng ^= rng >>> 17;
          rng ^= rng << 5;
          const isWest = (i & 1) === 0;
          const laneT = Math.floor(i / 2) / Math.max(1, droneTargetCount / 2);
          const corridorJitter = (((rng & 0xff) / 255) - 0.5) * 7.4;
          const zJitter = ((((rng >>> 8) & 0xff) / 255) - 0.5) * 3.0;

          // Distribute gracefully down West & East aisles around central core
          const xBase = isWest ? -13.5 : 13.5;
          const x = xBase + corridorJitter;
          const z = -22.0 + laneT * 34.0 + zJitter;
          const y = 0.56;
          const scale = 0.54 + (((rng >>> 16) & 0xf) / 15) * 0.18;
          const rate = 0.85 + (((rng >>> 20) & 0x1f) / 31) * 0.35;
          const phase = ((rng >>> 4) & 0x3ff) / 1024;
          const variation = (rng >>> 24) & 0xff;

          writer.spawnCrowdDrone(ent, x, y, z, scale, COHORT_VAT_DRONE);
          writer.setAnimClip(ent, 1 /* Walk */, rate, phase, variation, true);
          writer.navAssign(ent, 0, 3.2 + (i % 5) * 0.32);
        }
        sim.sim_step_frame(0);
        spawned = end;
      }

      // 8. Seed spatial Reactor Core hum + Airlock Generator hum + initial dry FDN Reverb
      const coreVoice = audioEncoder.encodePlayVoice({
        voiceId: 8001,
        assetId: BuiltinProceduralAssetId.CriticalPing,
        busId: 5, // Ambience
        priorityTier: 2,
        looping: true,
        spatial3d: true,
        posX: 0,
        posY: 3.0,
        posZ: -4.0,
        gain: 0.42,
        pitchRatio: 0.45,
        reverbSend: 0.52,
      });
      ctx.audioTransport.enqueuePacketWords(coreVoice);
      applyReverbZone(ctx, false);

      // 9. Apply initial Tour waypoint pose
      const wp0 = TOUR_WAYPOINTS[0]!;
      camPosVec.set(wp0.pos[0], wp0.pos[1], wp0.pos[2]);
      camTargetVec.set(wp0.target[0], wp0.target[1], wp0.target[2]);
      computeLookQuat(camPosVec, camTargetVec, camQuat);
      writer.begin(10000, 0);
      writer.setCameraMode(!tourActive);
      if (tourActive) {
        writer.setCameraPose(
          camPosVec.x,
          camPosVec.y,
          camPosVec.z,
          camQuat.x,
          camQuat.y,
          camQuat.z,
          camQuat.w,
        );
      }
      sim.sim_step_frame(0);
      writeUiSlots(sim);
    },

    beforeStep(dtSeconds: number, ctx: EngineGameHostContext): void {
      if (!writer) return;
      frameEpoch = (frameEpoch + 1) >>> 0;
      writer.begin(frameEpoch, dtSeconds);

      // Read BOTH held and latched pressed bits (`u64[0]` = held, `u64[1]` = pressedLatch)
      // so fast UI button pulses never miss slow 60-200ms SwiftShader CI frames.
      const inStatePtr = ctx.sim.sim_input_ptr();
      let held = 0n;
      let pressedLatch = 0n;
      if (inStatePtr > 0) {
        const u64 = new BigUint64Array(ctx.sim.memory.buffer, inStatePtr, 2);
        held = u64[0] ?? 0n;
        pressedLatch = u64[1] ?? 0n;
      }
      const justPressed = (action: number): boolean => {
        const bit = 1n << BigInt(action);
        return (pressedLatch & bit) !== 0n || ((held & bit) !== 0n && (prevButtonsHeld & bit) === 0n);
      };

      if (justPressed(InputAction.Interact)) {
        doorManualOverride = true;
        setBreachOpen(ctx, writer, !doorOpen);
      }

      if (justPressed(InputAction.Ability1)) {
        tourActive = !tourActive;
        writer.setCameraMode(!tourActive);
      }

      if (justPressed(InputAction.Ability2)) {
        tourActive = true;
        tourWaypointIdx = (tourWaypointIdx + 1) % TOUR_WAYPOINTS.length;
        tourElapsedSec = 0;
        writer.setCameraMode(false);
      }

      if (justPressed(InputAction.PrimaryFire) || justPressed(InputAction.Jump)) {
        shockwaveCount += 1;
        // Apply radial upward + outward impulse to dynamic barrels & crates
        for (let i = 0; i < dynamicEntities.length; i++) {
          const ent = dynamicEntities[i]!;
          const angle = i * 1.17 + shockwaveCount * 0.45;
          const ix = Math.cos(angle) * 7.5;
          const iy = 6.2 + (i % 3) * 1.6;
          const iz = Math.sin(angle) * 7.5;
          writer.applyImpulse(ent, ix, iy, iz);
        }
        playShockwaveSfx(ctx, camPosVec.x, camPosVec.y, camPosVec.z);
      }

      prevButtonsHeld = held;

      // Update Guided Tour camera choreography
      if (tourActive) {
        tourElapsedSec += Math.min(0.05, Math.max(0, dtSeconds));
        const curWp = TOUR_WAYPOINTS[tourWaypointIdx]!;
        const nextIdx = (tourWaypointIdx + 1) % TOUR_WAYPOINTS.length;
        const nextWp = TOUR_WAYPOINTS[nextIdx]!;

        if (!doorManualOverride && tourWaypointIdx !== prevTourWaypointIdx) {
          setBreachOpen(ctx, writer, curWp.wantDoorOpen);
        }
        prevTourWaypointIdx = tourWaypointIdx;

        const tRaw = Math.min(1, tourElapsedSec / curWp.durationSec);
        // Hold softly at each station for the first 35%, then ease smoothly to next waypoint
        const blend = tRaw < 0.35 ? 0 : (tRaw - 0.35) / 0.65;
        const smooth = blend * blend * (3 - 2 * blend);

        camPosVec.set(
          curWp.pos[0] + (nextWp.pos[0] - curWp.pos[0]) * smooth,
          curWp.pos[1] + (nextWp.pos[1] - curWp.pos[1]) * smooth,
          curWp.pos[2] + (nextWp.pos[2] - curWp.pos[2]) * smooth,
        );
        camTargetVec.set(
          curWp.target[0] + (nextWp.target[0] - curWp.target[0]) * smooth,
          curWp.target[1] + (nextWp.target[1] - curWp.target[1]) * smooth,
          curWp.target[2] + (nextWp.target[2] - curWp.target[2]) * smooth,
        );
        computeLookQuat(camPosVec, camTargetVec, camQuat);
        writer.setCameraPose(
          camPosVec.x,
          camPosVec.y,
          camPosVec.z,
          camQuat.x,
          camQuat.y,
          camQuat.z,
          camQuat.w,
        );

        if (tourElapsedSec >= curWp.durationSec) {
          tourWaypointIdx = nextIdx;
          tourElapsedSec = 0;
        }
      }

      // Smoothly animate Vault Door visual leaves in sync with GCOL state
      const targetProgress = doorOpen ? 1.0 : 0.0;
      doorProgress += (targetProgress - doorProgress) * Math.min(1, dtSeconds * 5.0);
      if (Math.abs(targetProgress - doorProgress) < 0.002) doorProgress = targetProgress;

      if (vaultDoorL) {
        vaultDoorL.position.x = -1.4 - doorProgress * 2.45;
      }
      if (vaultDoorR) {
        vaultDoorR.position.x = 1.4 + doorProgress * 2.45;
      }

      for (const mixer of sceneMixers) {
        mixer.update(dtSeconds);
      }
    },

    afterStep(_dtSeconds: number, ctx: EngineGameHostContext): void {
      writeUiSlots(ctx.sim);
    },

    readUiState(ctx: EngineGameHostContext, outSlots: Float32Array): boolean {
      writeUiSlots(ctx.sim, outSlots);
      return true;
    },

    dispose(): void {
      for (const mixer of sceneMixers) {
        mixer.stopAllAction();
      }
      sceneMixers.length = 0;
      for (const r of disposableResources) {
        r.dispose?.();
      }
      disposableResources.length = 0;
      dynamicEntities.length = 0;
      droneEntities.length = 0;
    },
  };
}
