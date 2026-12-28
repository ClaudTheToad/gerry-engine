import {
  COHORT_ARCHETYPE_BYTE_OFFSETS,
  COHORT_ARCHETYPE_BYTES,
  COHORT_FLAG_NO_SHADOW,
  DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS,
  DYNAMIC_SHAPE_SPEC_BYTES,
  DynamicShapeKind,
  GAME_CMD_CAPACITY,
  GAME_CMD_MAGIC,
  GAME_COMMAND_BUFFER_BYTE_OFFSETS,
  GAME_COMMAND_BYTE_OFFSETS,
  GAME_COMMAND_BYTES,
  GAME_COMMAND_U32_WORDS,
  GAME_EVENT_BUFFER_BYTE_OFFSETS,
  GAME_EVENT_BYTE_OFFSETS,
  GAME_EVENT_BYTES,
  GAME_EVENT_MAGIC,
  GAME_EVENT_U32_WORDS,
  GCOL_BOX_BYTE_OFFSETS,
  GCOL_BOX_BYTES,
  GCOL_HEADER_BYTE_OFFSETS,
  GCOL_HEADER_BYTES,
  GCOL_MAGIC,
  GCOL_MATERIAL_BYTE_OFFSETS,
  GCOL_MATERIAL_BYTES,
  GCOL_SECTION_ENTRY_BYTE_OFFSETS,
  GCOL_SECTION_ENTRY_BYTES,
  GCOL_SHAPE_BYTE_OFFSETS,
  GCOL_SHAPE_BYTES,
  GCOL_SHAPE_FLAG_ACOUSTIC,
  GCOL_SHAPE_FLAG_AXIS_ALIGNED,
  GCOL_SHAPE_FLAG_PHYS,
  GCOL_VERSION_MAJOR,
  GCOL_VERSION_MINOR,
  GERRY_ABI_VERSION,
  GameOpcode,
  GameWorldMode,
  GcolSectionTag,
  GcolShapeKind,
  SPAWN_FLAG_COLLISION_EVENTS,
  SPAWN_FLAG_RENDERABLE,
  AI_COMMAND_BYTE_OFFSETS,
  AI_CONFIGURE_APPLY_PRESET,
  AiLodTier,
  COHORT_AI_FLAG_ENABLED,
  COHORT_AI_FLAG_NAV,
  COHORT_AI_FLAG_TARGETABLE,
  COHORT_ARCHETYPE_AI_WORD_BYTE_OFFSET,
  SPAWN_FLAG_TIER_B,
  WORLD_BUILD_TABLES_BYTE_OFFSETS,
  WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS,
  WORLD_CONFIG_BYTE_OFFSETS,
  WORLD_CONFIG_BYTES,
  WORLD_FLAG_AI_ENABLED,
  WORLD_FLAG_BUILTIN_PLAYER,
  WORLD_FLAG_NAV_ENABLED,
  WORLD_FLAG_STRESS_DEMO,
  packAiAgentWord,
  packAudioBusAndFlags,
  packCohortAiWord,
} from '@gerry-engine/abi';
import { aiQualityTierToEnum, resolveAiBudgetPreset } from '@gerry-engine/runtime';
import type { ResolvedManifestTables } from './manifest';
import type { Entity, GameManifest, StaticBoxDesc } from './types';
import type { WasmMemoryViews } from './views';

function clampSnorm16(val: number): number {
  const scaled = Math.round(Math.max(-1, Math.min(1, val)) * 32767);
  return scaled < -32767 ? -32767 : scaled > 32767 ? 32767 : scaled;
}

/**
 * Zero-GC encoder writing `GameCommand` (32 B) directly into Wasm linear memory
 * using exclusively `@gerry-engine/abi` generated offsets.
 */
export class GameCommandRingEncoder {
  private views: WasmMemoryViews | null = null;
  private bufByteOffset = 0;
  private capacity: number = GAME_CMD_CAPACITY;
  private localDropped = 0;

  public bind(views: WasmMemoryViews, cmdBufByteOffset: number): void {
    this.views = views;
    this.bufByteOffset = cmdBufByteOffset;
    if (!views.isBound() || cmdBufByteOffset <= 0 && views.u8.byteLength === 0) return;

    const hdrWord = cmdBufByteOffset >>> 2;
    const u32 = views.u32;
    if (u32[hdrWord + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.magic >>> 2)] !== GAME_CMD_MAGIC) {
      u32[hdrWord + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.magic >>> 2)] = GAME_CMD_MAGIC;
    }
    u32[hdrWord + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.abiVersion >>> 2)] = GERRY_ABI_VERSION;
    const existingCap = u32[hdrWord + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.capacity >>> 2)] ?? 0;
    this.capacity = existingCap > 0 ? existingCap : GAME_CMD_CAPACITY;
    if (existingCap === 0) {
      u32[hdrWord + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.capacity >>> 2)] = this.capacity;
    }
  }

  public get droppedCommands(): number {
    if (this.views && this.views.isBound() && this.bufByteOffset >= 0) {
      const hdrWord = this.bufByteOffset >>> 2;
      return (
        this.views.u32[hdrWord + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.dropped >>> 2)] ?? 0
      ) + this.localDropped;
    }
    return this.localDropped;
  }

  public beginFrame(frameEpoch: number, frameDtSeconds: number): void {
    if (!this.views || !this.views.isBound()) return;
    const hdrWord = this.bufByteOffset >>> 2;
    this.views.u32[hdrWord + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.count >>> 2)] = 0;
    this.views.u32[hdrWord + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.frameEpoch >>> 2)] =
      frameEpoch >>> 0;
    this.views.f32[hdrWord + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.frameDtBits >>> 2)] =
      frameDtSeconds;
  }

  private allocSlot(opcode: number, flags: number, aux16: number, target: number): number {
    const views = this.views;
    if (!views || !views.isBound()) {
      this.localDropped += 1;
      return -1;
    }
    const hdrWord = this.bufByteOffset >>> 2;
    const countWord = hdrWord + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.count >>> 2);
    const idx = views.u32[countWord] ?? 0;
    if (idx >= this.capacity) {
      views.u32[hdrWord + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.dropped >>> 2)] =
        (views.u32[hdrWord + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.dropped >>> 2)] ?? 0) + 1;
      return -1;
    }
    views.u32[countWord] = idx + 1;

    const cmdByteOffset =
      this.bufByteOffset + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + idx * GAME_COMMAND_BYTES;
    const w = cmdByteOffset >>> 2;
    views.u32[w] =
      (opcode & 0xff) | ((flags & 0xff) << 8) | ((aux16 & 0xffff) << 16);
    views.u32[w + (GAME_COMMAND_BYTE_OFFSETS.target >>> 2)] = target >>> 0;
    return cmdByteOffset;
  }

  public encodeSpawnBody(
    target: Entity,
    shapeId: number,
    x: number,
    y: number,
    z: number,
    scale: number,
    tags: number,
    cohortBucket: number,
    physMaterial: number,
    spawnFlags: number,
    tickIndex = 0,
  ): boolean {
    const base = this.allocSlot(GameOpcode.SpawnBody, tickIndex & 0xff, shapeId, target);
    if (base < 0) return false;
    const views = this.views!;
    const f32 = views.f32;
    const u32 = views.u32;
    const u8 = views.u8;
    const u16 = views.u16;

    const posWord = (base + GAME_COMMAND_BYTE_OFFSETS.spawnPos) >>> 2;
    f32[posWord] = x;
    f32[posWord + 1] = y;
    f32[posWord + 2] = z;
    f32[(base + GAME_COMMAND_BYTE_OFFSETS.spawnScale) >>> 2] = scale;
    u32[(base + GAME_COMMAND_BYTE_OFFSETS.spawnTags) >>> 2] = tags >>> 0;
    u8[base + GAME_COMMAND_BYTE_OFFSETS.spawnCohortBucket] = cohortBucket & 0xff;
    u8[base + GAME_COMMAND_BYTE_OFFSETS.spawnPhysMaterial] = physMaterial & 0xff;
    u16[(base + GAME_COMMAND_BYTE_OFFSETS.spawnFlags) >>> 1] = spawnFlags & 0xffff;
    return true;
  }

  public encodeSpawnLight(
    target: Entity,
    lightKind: number,
    x: number,
    y: number,
    z: number,
    vx: number,
    vy: number,
    vz: number,
    tickIndex = 0,
  ): boolean {
    const spawned = this.encodeSpawnBody(
      target,
      lightKind,
      x,
      y,
      z,
      1.0,
      0,
      lightKind & 0xff,
      0,
      SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_TIER_B,
      tickIndex,
    );
    if (!spawned) return false;
    // Wait: override opcode on the just-allocated slot to SpawnLight cleanly!
    const views = this.views!;
    const hdrWord = this.bufByteOffset >>> 2;
    const prevIdx = (views.u32[hdrWord + (GAME_COMMAND_BUFFER_BYTE_OFFSETS.count >>> 2)] ?? 1) - 1;
    const lastCmdByte =
      this.bufByteOffset + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + prevIdx * GAME_COMMAND_BYTES;
    views.u8[lastCmdByte + GAME_COMMAND_BYTE_OFFSETS.opcode] = GameOpcode.SpawnLight;
    if (vx !== 0 || vy !== 0 || vz !== 0) {
      this.encodeSetVelocity(target, vx, vy, vz, tickIndex);
    }
    return true;
  }

  public encodeDespawn(target: Entity, tickIndex = 0): boolean {
    const base = this.allocSlot(GameOpcode.Despawn, tickIndex & 0xff, 0, target);
    if (base < 0) return false;
    const w = (base + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2;
    const u32 = this.views!.u32;
    u32[w] = 0;
    u32[w + 1] = 0;
    u32[w + 2] = 0;
    u32[w + 3] = 0;
    u32[w + 4] = 0;
    u32[w + 5] = 0;
    return true;
  }

  public encodeTeleport(
    target: Entity,
    x: number,
    y: number,
    z: number,
    qx = 0,
    qy = 0,
    qz = 0,
    qw = 1,
    preserveOrientation = true,
    tickIndex = 0,
  ): boolean {
    const flags = (tickIndex & 0x3f) | (preserveOrientation ? 0x80 : 0);
    const base = this.allocSlot(GameOpcode.Teleport, flags, 0, target);
    if (base < 0) return false;
    const views = this.views!;
    const posW = (base + GAME_COMMAND_BYTE_OFFSETS.posePos) >>> 2;
    views.f32[posW] = x;
    views.f32[posW + 1] = y;
    views.f32[posW + 2] = z;
    const qOff = (base + GAME_COMMAND_BYTE_OFFSETS.poseQuatSnorm16) >>> 1;
    views.i16[qOff] = clampSnorm16(qx);
    views.i16[qOff + 1] = clampSnorm16(qy);
    views.i16[qOff + 2] = clampSnorm16(qz);
    views.i16[qOff + 3] = clampSnorm16(qw);
    views.u32[(base >>> 2) + GAME_COMMAND_U32_WORDS - 1] = 0;
    return true;
  }

  public encodeSetVelocity(
    target: Entity,
    vx: number,
    vy: number,
    vz: number,
    tickIndex = 0,
  ): boolean {
    const base = this.allocSlot(GameOpcode.SetLinVel, tickIndex & 0xff, 0, target);
    if (base < 0) return false;
    const f32 = this.views!.f32;
    const vw = (base + GAME_COMMAND_BYTE_OFFSETS.vec3V) >>> 2;
    f32[vw] = vx;
    f32[vw + 1] = vy;
    f32[vw + 2] = vz;
    const pw = (base + GAME_COMMAND_BYTE_OFFSETS.vec3P) >>> 2;
    f32[pw] = 0;
    f32[pw + 1] = 0;
    f32[pw + 2] = 0;
    return true;
  }

  public encodeApplyImpulse(
    target: Entity,
    ix: number,
    iy: number,
    iz: number,
    px = 0,
    py = 0,
    pz = 0,
    tickIndex = 0,
  ): boolean {
    const base = this.allocSlot(GameOpcode.ApplyImpulse, tickIndex & 0xff, 0, target);
    if (base < 0) return false;
    const f32 = this.views!.f32;
    const vw = (base + GAME_COMMAND_BYTE_OFFSETS.vec3V) >>> 2;
    f32[vw] = ix;
    f32[vw + 1] = iy;
    f32[vw + 2] = iz;
    const pw = (base + GAME_COMMAND_BYTE_OFFSETS.vec3P) >>> 2;
    f32[pw] = px;
    f32[pw + 1] = py;
    f32[pw + 2] = pz;
    return true;
  }

  public encodePlaySound3D(
    voiceId: number,
    soundId: number,
    x: number,
    y: number,
    z: number,
    gain: number,
    pitch: number,
    durationTicks: number,
    fadeMs: number,
    attachEntity: number,
    busId: number,
    priority: number,
    looping: boolean,
  ): boolean {
    const busFlags = packAudioBusAndFlags(busId, priority, looping, true);
    const base = this.allocSlot(GameOpcode.PlaySound3D, busFlags, soundId, voiceId);
    if (base < 0) return false;
    const views = this.views!;
    const posW = (base + GAME_COMMAND_BYTE_OFFSETS.soundPos) >>> 2;
    views.f32[posW] = x;
    views.f32[posW + 1] = y;
    views.f32[posW + 2] = z;

    views.u16[(base + GAME_COMMAND_BYTE_OFFSETS.soundGainUnorm16) >>> 1] = Math.round(
      Math.max(0, Math.min(1, gain)) * 65535,
    );
    const clampedPitch = Math.max(0.125, Math.min(4, pitch));
    views.u16[(base + GAME_COMMAND_BYTE_OFFSETS.soundPitchQ8_8) >>> 1] = Math.round(
      clampedPitch * 256,
    );
    views.u16[(base + GAME_COMMAND_BYTE_OFFSETS.soundDurationTicks) >>> 1] =
      looping ? 0 : Math.max(1, Math.min(65535, Math.round(durationTicks)));
    views.u16[(base + GAME_COMMAND_BYTE_OFFSETS.soundFadeMs) >>> 1] = Math.max(
      0,
      Math.min(65535, Math.round(fadeMs)),
    );
    views.u32[(base + GAME_COMMAND_BYTE_OFFSETS.soundAttachEntity) >>> 2] =
      attachEntity >>> 0;
    return true;
  }

  public encodeSetCameraPose(
    x: number,
    y: number,
    z: number,
    qx: number,
    qy: number,
    qz: number,
    qw: number,
  ): boolean {
    const base = this.allocSlot(GameOpcode.SetCameraPose, 0, 0, 0);
    if (base < 0) return false;
    const views = this.views!;
    const posW = (base + GAME_COMMAND_BYTE_OFFSETS.posePos) >>> 2;
    views.f32[posW] = x;
    views.f32[posW + 1] = y;
    views.f32[posW + 2] = z;
    const qOff = (base + GAME_COMMAND_BYTE_OFFSETS.poseQuatSnorm16) >>> 1;
    views.i16[qOff] = clampSnorm16(qx);
    views.i16[qOff + 1] = clampSnorm16(qy);
    views.i16[qOff + 2] = clampSnorm16(qz);
    views.i16[qOff + 3] = clampSnorm16(qw);
    return true;
  }

  public encodeSetCameraMode(builtinFps: boolean): boolean {
    const base = this.allocSlot(
      GameOpcode.SetCameraMode,
      builtinFps ? 1 : 0,
      0,
      0,
    );
    if (base < 0) return false;
    const u32 = this.views!.u32;
    const w = (base + GAME_COMMAND_BYTE_OFFSETS.flagsSetMask) >>> 2;
    u32[w] = builtinFps ? 1 : 0;
    u32[w + 1] = 0;
    return true;
  }

  public encodeSetAngVel(
    target: Entity,
    wx: number,
    wy: number,
    wz: number,
    tickIndex = 0,
  ): boolean {
    const base = this.allocSlot(GameOpcode.SetAngVel, tickIndex & 0xff, 0, target);
    if (base < 0) return false;
    const f32 = this.views!.f32;
    const vw = (base + GAME_COMMAND_BYTE_OFFSETS.vec3V) >>> 2;
    f32[vw] = wx;
    f32[vw + 1] = wy;
    f32[vw + 2] = wz;
    const pw = (base + GAME_COMMAND_BYTE_OFFSETS.vec3P) >>> 2;
    f32[pw] = 0;
    f32[pw + 1] = 0;
    f32[pw + 2] = 0;
    return true;
  }

  public encodeStopVoice(voiceTokenOrTarget: number, auxToken?: number): boolean {
    const targetVal = voiceTokenOrTarget >>> 0;
    const aux = (auxToken ?? voiceTokenOrTarget) & 0xffff;
    const base = this.allocSlot(GameOpcode.StopVoice, 0, aux, targetVal);
    if (base < 0) return false;
    const u32 = this.views!.u32;
    const w = (base + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2;
    u32[w] = 0;
    u32[w + 1] = 0;
    u32[w + 2] = 0;
    u32[w + 3] = 0;
    u32[w + 4] = 0;
    u32[w + 5] = 0;
    return true;
  }

  public encodeSetEntityFlags(
    target: Entity,
    setMask: number,
    clearMask = 0,
  ): boolean {
    const base = this.allocSlot(GameOpcode.SetEntityFlags, 0, 0, target);
    if (base < 0) return false;
    const u32 = this.views!.u32;
    const w = (base + GAME_COMMAND_BYTE_OFFSETS.flagsSetMask) >>> 2;
    u32[w] = setMask >>> 0;
    u32[w + 1] = clearMask >>> 0;
    return true;
  }

  public encodeSetGravity(gx: number, gy: number, gz: number): boolean {
    const base = this.allocSlot(GameOpcode.SetGravity, 0, 0, 0);
    if (base < 0) return false;
    const f32 = this.views!.f32;
    const vw = (base + GAME_COMMAND_BYTE_OFFSETS.vec3V) >>> 2;
    f32[vw] = gx;
    f32[vw + 1] = gy;
    f32[vw + 2] = gz;
    const pw = (base + GAME_COMMAND_BYTE_OFFSETS.vec3P) >>> 2;
    f32[pw] = 0;
    f32[pw + 1] = 0;
    f32[pw + 2] = 0;
    return true;
  }

  public encodeSetAnimClip(
    target: Entity,
    clipA: number,
    clipB = 0,
    opts?: {
      readonly rate?: number;
      readonly phase?: number;
      readonly blend?: number;
      readonly variation?: number;
      readonly archetype?: number;
      readonly loop?: boolean;
      readonly hero?: boolean;
      readonly emitEvents?: boolean;
    },
  ): boolean {
    const aux16 = (clipA & 0xff) | ((clipB & 0xff) << 8);
    const useBlend = opts?.blend !== undefined;
    // Mirror `crates/gerry-sim/src/anim.rs`: LOOP=1, HERO=4, PLAYING=8, EMIT_EVENTS=16, BIT7=blend
    const flags =
      (opts?.loop !== false ? 1 : 0) |
      (opts?.hero ? 4 : 0) |
      8 |
      (opts?.emitEvents ? 16 : 0) |
      (useBlend ? 0x80 : 0);
    const base = this.allocSlot(GameOpcode.SetAnimClip, flags, aux16, target);
    if (base < 0) return false;
    const views = this.views!;
    const pw = (base + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2;
    views.f32[pw] = opts?.rate ?? 1;
    views.f32[pw + 1] = useBlend ? (opts?.blend ?? 0) : (opts?.phase ?? 0);
    views.u32[pw + 2] = (opts?.variation ?? 0) >>> 0;
    views.u32[pw + 3] = (opts?.archetype ?? 0) & 0xff;
    views.u32[pw + 4] = 0;
    views.u32[pw + 5] = 0;
    return true;
  }

  public encodeSceneGroupSet(groupId: number, enabled: boolean, gainQ8 = 255): boolean {
    const flagBit = enabled ? 1 : 0;
    const base = this.allocSlot(
      GameOpcode.SceneGroupSet,
      flagBit,
      flagBit,
      groupId & 0xffff,
    );
    if (base < 0) return false;
    const u32 = this.views!.u32;
    const w = (base + GAME_COMMAND_BYTE_OFFSETS.flagsSetMask) >>> 2;
    u32[w] = Math.max(0, Math.min(255, gainQ8 | 0));
    u32[w + 1] = 0;
    return true;
  }

  public encodeNavConfigure(
    originX: number,
    originZ: number,
    cellM: number,
    w: number,
    h: number,
  ): boolean {
    const base = this.allocSlot(GameOpcode.NavConfigure, 0, 0, 0);
    if (base < 0) return false;
    const views = this.views!;
    const cw = (base + GAME_COMMAND_BYTE_OFFSETS.navCoords) >>> 2;
    views.f32[cw] = originX;
    views.f32[cw + 1] = originZ;
    views.f32[cw + 2] = cellM;
    views.f32[cw + 3] = 0;
    views.u32[(base + GAME_COMMAND_BYTE_OFFSETS.navArg0) >>> 2] = w >>> 0;
    views.u32[(base + GAME_COMMAND_BYTE_OFFSETS.navArg1) >>> 2] = h >>> 0;
    return true;
  }

  public encodeNavSetGoal(slot: number, x: number, z: number, flags = 0): boolean {
    const base = this.allocSlot(GameOpcode.NavSetGoal, 0, 0, slot & 0xff);
    if (base < 0) return false;
    const views = this.views!;
    const cw = (base + GAME_COMMAND_BYTE_OFFSETS.navCoords) >>> 2;
    views.f32[cw] = x;
    views.f32[cw + 1] = z;
    views.f32[cw + 2] = 0;
    views.f32[cw + 3] = 0;
    views.u32[(base + GAME_COMMAND_BYTE_OFFSETS.navArg0) >>> 2] = flags >>> 0;
    views.u32[(base + GAME_COMMAND_BYTE_OFFSETS.navArg1) >>> 2] = 0;
    return true;
  }

  public encodeNavGoalAdd(slot: number, x: number, z: number): boolean {
    const base = this.allocSlot(GameOpcode.NavGoalAdd, 0, 0, slot & 0xff);
    if (base < 0) return false;
    const views = this.views!;
    const cw = (base + GAME_COMMAND_BYTE_OFFSETS.navCoords) >>> 2;
    views.f32[cw] = x;
    views.f32[cw + 1] = z;
    views.f32[cw + 2] = 0;
    views.f32[cw + 3] = 0;
    views.u32[(base + GAME_COMMAND_BYTE_OFFSETS.navArg0) >>> 2] = 0;
    views.u32[(base + GAME_COMMAND_BYTE_OFFSETS.navArg1) >>> 2] = 0;
    return true;
  }

  public encodeNavRelease(slot: number): boolean {
    const base = this.allocSlot(GameOpcode.NavRelease, 0, 0, slot & 0xff);
    if (base < 0) return false;
    const w = (base + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2;
    const u32 = this.views!.u32;
    u32[w] = 0;
    u32[w + 1] = 0;
    u32[w + 2] = 0;
    u32[w + 3] = 0;
    u32[w + 4] = 0;
    u32[w + 5] = 0;
    return true;
  }

  public encodeNavAssign(target: Entity, slot: number, speed: number): boolean {
    const base = this.allocSlot(GameOpcode.NavAssign, 0, 0, target);
    if (base < 0) return false;
    const views = this.views!;
    const cw = (base + GAME_COMMAND_BYTE_OFFSETS.navCoords) >>> 2;
    views.f32[cw] = 0;
    views.f32[cw + 1] = 0;
    views.f32[cw + 2] = 0;
    views.f32[cw + 3] = speed;
    views.u32[(base + GAME_COMMAND_BYTE_OFFSETS.navArg0) >>> 2] = slot & 0xff;
    views.u32[(base + GAME_COMMAND_BYTE_OFFSETS.navArg1) >>> 2] = 0;
    return true;
  }

  public encodeNavStampCircle(
    stampId: number,
    x: number,
    z: number,
    radius: number,
    cost: number,
  ): boolean {
    const base = this.allocSlot(GameOpcode.NavStampCircle, 0, 0, stampId >>> 0);
    if (base < 0) return false;
    const views = this.views!;
    const cw = (base + GAME_COMMAND_BYTE_OFFSETS.navCoords) >>> 2;
    views.f32[cw] = x;
    views.f32[cw + 1] = z;
    views.f32[cw + 2] = radius;
    views.f32[cw + 3] = 0;
    views.u32[(base + GAME_COMMAND_BYTE_OFFSETS.navArg0) >>> 2] = cost & 0xff;
    views.u32[(base + GAME_COMMAND_BYTE_OFFSETS.navArg1) >>> 2] = 0;
    return true;
  }

  public encodeNavUnstamp(stampId: number): boolean {
    const base = this.allocSlot(GameOpcode.NavUnstamp, 0, 0, stampId >>> 0);
    if (base < 0) return false;
    const w = (base + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2;
    const u32 = this.views!.u32;
    u32[w] = 0;
    u32[w + 1] = 0;
    u32[w + 2] = 0;
    u32[w + 3] = 0;
    u32[w + 4] = 0;
    u32[w + 5] = 0;
    return true;
  }

  public encodeNavSetAvoidance(
    enabled: boolean,
    focusX = 0,
    focusZ = 0,
    radius = 38,
    maxNear = 4096,
  ): boolean {
    const base = this.allocSlot(GameOpcode.NavSetAvoidance, enabled ? 1 : 0, 0, 0);
    if (base < 0) return false;
    const views = this.views!;
    const cw = (base + GAME_COMMAND_BYTE_OFFSETS.navCoords) >>> 2;
    views.f32[cw] = focusX;
    views.f32[cw + 1] = focusZ;
    views.f32[cw + 2] = radius;
    views.f32[cw + 3] = 0;
    views.u32[(base + GAME_COMMAND_BYTE_OFFSETS.navArg0) >>> 2] = maxNear >>> 0;
    views.u32[(base + GAME_COMMAND_BYTE_OFFSETS.navArg1) >>> 2] = enabled ? 1 : 0;
    return true;
  }

  public encodeAiConfigureWord(budgetWordIndex: number, valueBits: number): boolean {
    const base = this.allocSlot(GameOpcode.AiConfigure, 0, budgetWordIndex & 0xffff, 0);
    if (base < 0) return false;
    const views = this.views!;
    const pw = (base + AI_COMMAND_BYTE_OFFSETS.pos) >>> 2;
    views.u32[pw] = 0;
    views.u32[pw + 1] = 0;
    views.u32[pw + 2] = 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.scalar) >>> 2] = 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2] = valueBits >>> 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2] = 0;
    return true;
  }

  public encodeAiConfigureFloatWord(budgetWordIndex: number, valueF32: number): boolean {
    const base = this.allocSlot(GameOpcode.AiConfigure, 0, budgetWordIndex & 0xffff, 0);
    if (base < 0) return false;
    const views = this.views!;
    const pw = (base + AI_COMMAND_BYTE_OFFSETS.pos) >>> 2;
    views.u32[pw] = 0;
    views.u32[pw + 1] = 0;
    views.u32[pw + 2] = 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.scalar) >>> 2] = 0;
    views.f32[(base + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2] = valueF32;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2] = 0;
    return true;
  }

  public encodeAiApplyPreset(qualityTier: number): boolean {
    return this.encodeAiConfigureWord(AI_CONFIGURE_APPLY_PRESET, qualityTier >>> 0);
  }

  public encodeAiAgentSet(
    agent: Entity,
    archetypeId: number,
    brain: number,
    faction: number,
    lod: number,
    flags: number,
    homeX = 0,
    homeY = 0,
    homeZ = 0,
    leashRadiusM = 0,
  ): boolean {
    const base = this.allocSlot(GameOpcode.AiAgentSet, 0, archetypeId & 0xffff, agent);
    if (base < 0) return false;
    const views = this.views!;
    const pw = (base + AI_COMMAND_BYTE_OFFSETS.pos) >>> 2;
    views.f32[pw] = homeX;
    views.f32[pw + 1] = homeY;
    views.f32[pw + 2] = homeZ;
    views.f32[(base + AI_COMMAND_BYTE_OFFSETS.scalar) >>> 2] = leashRadiusM;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2] = packAiAgentWord(
      brain,
      faction,
      lod,
      flags,
    );
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2] = 0;
    return true;
  }

  public encodeAiAgentRemove(agent: Entity): boolean {
    const base = this.allocSlot(GameOpcode.AiAgentRemove, 0, 0, agent);
    if (base < 0) return false;
    const u32 = this.views!.u32;
    const w = (base + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2;
    u32[w] = 0;
    u32[w + 1] = 0;
    u32[w + 2] = 0;
    u32[w + 3] = 0;
    u32[w + 4] = 0;
    u32[w + 5] = 0;
    return true;
  }

  public encodeAiFactionRelation(
    factionA: number,
    factionB: number,
    relation: number,
    symmetric = true,
  ): boolean {
    const base = this.allocSlot(
      GameOpcode.AiFactionRelation,
      symmetric ? 1 : 0,
      factionA & 0x3f,
      0,
    );
    if (base < 0) return false;
    const views = this.views!;
    const pw = (base + AI_COMMAND_BYTE_OFFSETS.pos) >>> 2;
    views.u32[pw] = 0;
    views.u32[pw + 1] = 0;
    views.u32[pw + 2] = 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.scalar) >>> 2] = 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2] = factionB & 0x3f;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2] = relation >>> 0;
    return true;
  }

  public encodeAiSetTarget(
    agent: Entity,
    targetEntity: number,
    priority = 0,
    fallbackX = 0,
    fallbackY = 0,
    fallbackZ = 0,
  ): boolean {
    const base = this.allocSlot(GameOpcode.AiSetTarget, 0, priority & 0xffff, agent);
    if (base < 0) return false;
    const views = this.views!;
    const pw = (base + AI_COMMAND_BYTE_OFFSETS.pos) >>> 2;
    views.f32[pw] = fallbackX;
    views.f32[pw + 1] = fallbackY;
    views.f32[pw + 2] = fallbackZ;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.scalar) >>> 2] = 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2] = targetEntity >>> 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2] = 0;
    return true;
  }

  public encodeAiMarkTargetable(
    entity: Entity,
    faction: number,
    targetable: boolean,
    threatWeight = 1.0,
  ): boolean {
    const base = this.allocSlot(
      GameOpcode.AiMarkTargetable,
      0,
      faction & 0x3f,
      entity,
    );
    if (base < 0) return false;
    const views = this.views!;
    const pw = (base + AI_COMMAND_BYTE_OFFSETS.pos) >>> 2;
    views.u32[pw] = 0;
    views.u32[pw + 1] = 0;
    views.u32[pw + 2] = 0;
    views.f32[(base + AI_COMMAND_BYTE_OFFSETS.scalar) >>> 2] = threatWeight;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2] = targetable ? 1 : 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2] = 0;
    return true;
  }

  public encodeAiEmitNoise(
    sourceEntity: number,
    faction: number,
    x: number,
    y: number,
    z: number,
    loudnessM: number,
    noiseKind = 0,
  ): boolean {
    const base = this.allocSlot(
      GameOpcode.AiEmitNoise,
      0,
      faction & 0x3f,
      sourceEntity >>> 0,
    );
    if (base < 0) return false;
    const views = this.views!;
    const pw = (base + AI_COMMAND_BYTE_OFFSETS.pos) >>> 2;
    views.f32[pw] = x;
    views.f32[pw + 1] = y;
    views.f32[pw + 2] = z;
    views.f32[(base + AI_COMMAND_BYTE_OFFSETS.scalar) >>> 2] = loudnessM;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2] = noiseKind >>> 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2] = 0;
    return true;
  }

  public encodeAiTacticalQuery(
    agent: Entity,
    queryKind: number,
    threatX: number,
    threatY: number,
    threatZ: number,
    searchRadiusM: number,
    requestId: number,
  ): boolean {
    const base = this.allocSlot(
      GameOpcode.AiTacticalQuery,
      0,
      queryKind & 0xffff,
      agent,
    );
    if (base < 0) return false;
    const views = this.views!;
    const pw = (base + AI_COMMAND_BYTE_OFFSETS.pos) >>> 2;
    views.f32[pw] = threatX;
    views.f32[pw + 1] = threatY;
    views.f32[pw + 2] = threatZ;
    views.f32[(base + AI_COMMAND_BYTE_OFFSETS.scalar) >>> 2] = searchRadiusM;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2] = requestId >>> 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2] = 0;
    return true;
  }

  public encodeAiSetDebugMask(debugMask: number, agentFilter: number): boolean {
    const base = this.allocSlot(GameOpcode.AiSetDebugMask, 0, 0, 0);
    if (base < 0) return false;
    const views = this.views!;
    const pw = (base + AI_COMMAND_BYTE_OFFSETS.pos) >>> 2;
    views.u32[pw] = 0;
    views.u32[pw + 1] = 0;
    views.u32[pw + 2] = 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.scalar) >>> 2] = 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2] = debugMask >>> 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2] = agentFilter >>> 0;
    return true;
  }

  public encodeAiDefSetU32(
    archetypeId: number,
    fieldId: number,
    valueU32: number,
  ): boolean {
    const base = this.allocSlot(GameOpcode.AiDefSet, 0, archetypeId & 0xffff, 0);
    if (base < 0) return false;
    const views = this.views!;
    const pw = (base + AI_COMMAND_BYTE_OFFSETS.pos) >>> 2;
    views.u32[pw] = 0;
    views.u32[pw + 1] = 0;
    views.u32[pw + 2] = 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.scalar) >>> 2] = 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2] = fieldId >>> 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2] = valueU32 >>> 0;
    return true;
  }

  public encodeAiDefSetF32(
    archetypeId: number,
    fieldId: number,
    valueF32: number,
  ): boolean {
    const base = this.allocSlot(GameOpcode.AiDefSet, 0, archetypeId & 0xffff, 0);
    if (base < 0) return false;
    const views = this.views!;
    const pw = (base + AI_COMMAND_BYTE_OFFSETS.pos) >>> 2;
    views.u32[pw] = 0;
    views.u32[pw + 1] = 0;
    views.u32[pw + 2] = 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.scalar) >>> 2] = 0;
    views.u32[(base + AI_COMMAND_BYTE_OFFSETS.arg0) >>> 2] = fieldId >>> 0;
    views.f32[(base + AI_COMMAND_BYTE_OFFSETS.arg1) >>> 2] = valueF32;
    return true;
  }

  public encodeAiSetLodTier(agent: Entity, lodTier: number): boolean {
    const base = this.allocSlot(GameOpcode.AiSetLodTier, 0, lodTier & 0xffff, agent);
    if (base < 0) return false;
    const u32 = this.views!.u32;
    const w = (base + GAME_COMMAND_BYTE_OFFSETS.payload) >>> 2;
    u32[w] = 0;
    u32[w + 1] = 0;
    u32[w + 2] = 0;
    u32[w + 3] = 0;
    u32[w + 4] = 0;
    u32[w + 5] = 0;
    return true;
  }
}

/** Writes `WorldConfig` (128 B) and `WorldBuildTables` (1536 B) into Wasm before `sim_init_configured()`. */
export function writeWorldConfigAndTables(
  views: WasmMemoryViews,
  configByteOffset: number,
  tablesByteOffset: number,
  manifest: GameManifest,
  resolved: ResolvedManifestTables,
): void {
  const world = manifest.world ?? {};
  const u32 = views.u32;
  const f32 = views.f32;
  const u8 = views.u8;

  if (configByteOffset > 0 && configByteOffset + WORLD_CONFIG_BYTES <= u8.byteLength) {
    u8.fill(0, configByteOffset, configByteOffset + WORLD_CONFIG_BYTES);
    const cw = configByteOffset >>> 2;
    u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.abiVersion >>> 2)] = GERRY_ABI_VERSION;
    u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.mode >>> 2)] = world.stressDemo
      ? GameWorldMode.Stress
      : GameWorldMode.Empty;

    let flags = 0;
    if (world.stressDemo) flags |= WORLD_FLAG_STRESS_DEMO;
    if (world.builtinPlayer !== false) flags |= WORLD_FLAG_BUILTIN_PLAYER;
    if (world.nav) flags |= WORLD_FLAG_NAV_ENABLED;
    if (world.ai) flags |= WORLD_FLAG_AI_ENABLED;
    u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.flags >>> 2)] = flags;
    u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.bodyCapacity >>> 2)] = world.bodyCapacity ?? 512;
    u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.lightCapacity >>> 2)] = world.lightCapacity ?? 8192;

    const g = world.gravity ?? [0, -9.81, 0];
    const gw = (configByteOffset + WORLD_CONFIG_BYTE_OFFSETS.gravity) >>> 2;
    f32[gw] = g[0];
    f32[gw + 1] = g[1];
    f32[gw + 2] = g[2];

    u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.dynamicShapeCount >>> 2)] = resolved.shapeList.length;
    u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.cohortCount >>> 2)] = resolved.shapeList.length;
    u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.seed >>> 2)] = world.seed ?? 1;
    u32[cw + (WORLD_CONFIG_BYTE_OFFSETS.difficulty >>> 2)] = world.difficulty ?? 1;

    const qW = (configByteOffset + WORLD_CONFIG_BYTE_OFFSETS.cameraQuat) >>> 2;
    f32[qW + 3] = 1.0;

    // Optional deterministic AI/Nav work-unit budgets (`0` leaves Rust preset defaults intact)
    const aiBudget = manifest.budget?.ai;
    let tierWord = 0;
    if (aiBudget?.qualityTier !== undefined) {
      tierWord =
        typeof aiBudget.qualityTier === 'string'
          ? aiQualityTierToEnum(aiBudget.qualityTier)
          : aiBudget.qualityTier >>> 0;
    } else if (world.quality !== undefined) {
      tierWord =
        world.quality === 'auto'
          ? resolveAiBudgetPreset('auto').qualityTier
          : aiQualityTierToEnum(world.quality);
    }
    if (tierWord !== 0) {
      u32[cw + (WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS.qualityTier >>> 2)] = tierWord;
    }
    if (aiBudget) {
      if (aiBudget.aiThinkPerTick !== undefined) {
        u32[cw + (WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS.aiThinkPerTick >>> 2)] =
          aiBudget.aiThinkPerTick >>> 0;
      }
      if (aiBudget.losRaysPerTick !== undefined) {
        u32[cw + (WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS.losRaysPerTick >>> 2)] =
          aiBudget.losRaysPerTick >>> 0;
      }
      if (aiBudget.navSliceCells !== undefined) {
        u32[cw + (WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS.navSliceCells >>> 2)] =
          aiBudget.navSliceCells >>> 0;
      }
      if (aiBudget.astarExpansionsPerTick !== undefined) {
        u32[cw + (WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS.astarExpansionsPerTick >>> 2)] =
          aiBudget.astarExpansionsPerTick >>> 0;
      }
      if (aiBudget.avoidMaxNear !== undefined) {
        u32[cw + (WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS.avoidMaxNear >>> 2)] =
          aiBudget.avoidMaxNear >>> 0;
      }
      if (aiBudget.maxAgents !== undefined) {
        u32[cw + (WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS.aiMaxAgents >>> 2)] =
          aiBudget.maxAgents >>> 0;
      }
      if (aiBudget.debugMask !== undefined) {
        u32[cw + (WORLD_CONFIG_AI_BUDGET_BYTE_OFFSETS.aiDebugMask >>> 2)] =
          aiBudget.debugMask >>> 0;
      }
    }
  }

  if (tablesByteOffset > 0 && tablesByteOffset + 1536 <= u8.byteLength) {
    for (let i = 0; i < resolved.shapeList.length; i++) {
      const { id, spec } = resolved.shapeList[i]!;
      const sOff =
        tablesByteOffset +
        WORLD_BUILD_TABLES_BYTE_OFFSETS.shapes +
        i * DYNAMIC_SHAPE_SPEC_BYTES;
      const kind =
        spec.kind === 'box'
          ? DynamicShapeKind.Box
          : spec.kind === 'capsule'
            ? DynamicShapeKind.Capsule
            : DynamicShapeKind.Sphere;
      u8[sOff + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.kind] = kind;
      u8[sOff + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.physMaterial] = 0;
      u8[sOff + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.cohortBucket] = id & 0xff;
      u8[sOff + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.flags] = SPAWN_FLAG_RENDERABLE | SPAWN_FLAG_COLLISION_EVENTS;
      const hw = (sOff + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.halfExtents) >>> 2;
      f32[hw] = spec.dims[0];
      f32[hw + 1] = spec.dims[1];
      f32[hw + 2] = spec.dims[2];
      f32[(sOff + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.density) >>> 2] = spec.density ?? 1.0;
      f32[(sOff + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.friction) >>> 2] = spec.friction ?? 0.5;
      f32[(sOff + DYNAMIC_SHAPE_SPEC_BYTE_OFFSETS.restitution) >>> 2] = spec.restitution ?? 0.1;

      const cOff =
        tablesByteOffset +
        WORLD_BUILD_TABLES_BYTE_OFFSETS.cohorts +
        i * COHORT_ARCHETYPE_BYTES;
      u32[(cOff + COHORT_ARCHETYPE_BYTE_OFFSETS.meshId) >>> 2] = id;
      u32[(cOff + COHORT_ARCHETYPE_BYTE_OFFSETS.materialId) >>> 2] = id;
      u32[(cOff + COHORT_ARCHETYPE_BYTE_OFFSETS.flags) >>> 2] =
        spec.kind === 'light' ? COHORT_FLAG_NO_SHADOW : 0;
      let cohortAiWord = 0;
      if (spec.ai) {
        let aiFlags = 0;
        if (spec.ai.enabled ?? true) aiFlags |= COHORT_AI_FLAG_ENABLED;
        if (spec.ai.targetable) aiFlags |= COHORT_AI_FLAG_TARGETABLE;
        if (spec.ai.nav ?? true) aiFlags |= COHORT_AI_FLAG_NAV;
        cohortAiWord = packCohortAiWord(
          aiFlags,
          spec.ai.brain ?? 0,
          spec.ai.faction ?? 0,
          spec.ai.archetype ?? 0,
          spec.ai.lod ?? AiLodTier.Full,
        );
      }
      u32[(cOff + COHORT_ARCHETYPE_AI_WORD_BYTE_OFFSET) >>> 2] = cohortAiWord;
    }
  }
}

/** Reads `GameEvent` entries emitted during the last `sim_step_frame` without heap allocations. */
export function drainGameEvents(
  views: WasmMemoryViews,
  eventBufByteOffset: number,
  onEvent: (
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
  ) => void,
): number {
  if (!views.isBound() || eventBufByteOffset <= 0) return 0;
  const u32 = views.u32;
  const f32 = views.f32;
  const u8 = views.u8;
  const u16 = views.u16;
  const hdrW = eventBufByteOffset >>> 2;
  if ((u32[hdrW + (GAME_EVENT_BUFFER_BYTE_OFFSETS.magic >>> 2)] ?? 0) !== GAME_EVENT_MAGIC) {
    return 0;
  }
  const count = Math.min(
    u32[hdrW + (GAME_EVENT_BUFFER_BYTE_OFFSETS.count >>> 2)] ?? 0,
    u32[hdrW + (GAME_EVENT_BUFFER_BYTE_OFFSETS.capacity >>> 2)] ?? 512,
  );
  for (let i = 0; i < count; i++) {
    const eBase =
      eventBufByteOffset + GAME_EVENT_BUFFER_BYTE_OFFSETS.slots + i * GAME_EVENT_BYTES;
    const ew = eBase >>> 2;
    const kind = u8[eBase + GAME_EVENT_BYTE_OFFSETS.kind] ?? 0;
    const flags = u8[eBase + GAME_EVENT_BYTE_OFFSETS.flags] ?? 0;
    const aux16 = u16[(eBase + GAME_EVENT_BYTE_OFFSETS.aux16) >>> 1] ?? 0;
    const a = u32[ew + (GAME_EVENT_BYTE_OFFSETS.a >>> 2)] ?? 0;
    const b = u32[ew + (GAME_EVENT_BYTE_OFFSETS.b >>> 2)] ?? 0;
    const posW = ew + (GAME_EVENT_BYTE_OFFSETS.pos >>> 2);
    const x = f32[posW] ?? 0;
    const y = f32[posW + 1] ?? 0;
    const z = f32[posW + 2] ?? 0;
    const magnitude = f32[ew + (GAME_EVENT_BYTE_OFFSETS.magnitude >>> 2)] ?? 0;
    const tick = u32[ew + (GAME_EVENT_BYTE_OFFSETS.tick >>> 2)] ?? 0;
    onEvent(kind, flags, aux16, a, b, x, y, z, magnitude, tick);
  }
  void GAME_EVENT_U32_WORDS;
  return count;
}

/**
 * Serializes `world.addStaticBox(...)` calls into a canonical `GCOL v1` binary blob
 * with valid FNV-1a-64 payload hash (`bytes @48..56` zeroed).
 */
export function buildGcolBlobFromStaticBoxes(boxes: readonly StaticBoxDesc[]): Uint8Array {
  const count = boxes.length;
  const sectionCount = 3; // MATL + SHAP + BOXS
  const dirOffset = GCOL_HEADER_BYTES;
  const matlOffset = dirOffset + sectionCount * GCOL_SECTION_ENTRY_BYTES;
  const shapOffset = matlOffset + Math.max(1, count) * GCOL_MATERIAL_BYTES;
  const boxsOffset = shapOffset + count * GCOL_SHAPE_BYTES;
  const totalBytes = boxsOffset + count * GCOL_BOX_BYTES;

  const blob = new Uint8Array(totalBytes);
  const dv = new DataView(blob.buffer);

  dv.setUint32(GCOL_HEADER_BYTE_OFFSETS.magic, GCOL_MAGIC, true);
  dv.setUint16(GCOL_HEADER_BYTE_OFFSETS.versionMajor, GCOL_VERSION_MAJOR, true);
  dv.setUint16(GCOL_HEADER_BYTE_OFFSETS.versionMinor, GCOL_VERSION_MINOR, true);
  dv.setUint32(GCOL_HEADER_BYTE_OFFSETS.flags, 0, true);
  dv.setUint16(GCOL_HEADER_BYTE_OFFSETS.sectionCount, sectionCount, true);
  dv.setUint16(GCOL_HEADER_BYTE_OFFSETS.headerBytes, GCOL_HEADER_BYTES, true);
  dv.setUint32(GCOL_HEADER_BYTE_OFFSETS.totalBytes, totalBytes, true);
  dv.setUint32(GCOL_HEADER_BYTE_OFFSETS.shapeCount, count, true);

  let minX = count > 0 ? Infinity : 0;
  let minY = count > 0 ? Infinity : 0;
  let minZ = count > 0 ? Infinity : 0;
  let maxX = count > 0 ? -Infinity : 0;
  let maxY = count > 0 ? -Infinity : 0;
  let maxZ = count > 0 ? -Infinity : 0;

  for (let i = 0; i < count; i++) {
    const b = boxes[i]!;
    if (b.x - b.hx < minX) minX = b.x - b.hx;
    if (b.y - b.hy < minY) minY = b.y - b.hy;
    if (b.z - b.hz < minZ) minZ = b.z - b.hz;
    if (b.x + b.hx > maxX) maxX = b.x + b.hx;
    if (b.y + b.hy > maxY) maxY = b.y + b.hy;
    if (b.z + b.hz > maxZ) maxZ = b.z + b.hz;

    // Material entry i
    const mo = matlOffset + i * GCOL_MATERIAL_BYTES;
    const absU16 = Math.round(Math.max(0, Math.min(1, b.absorption ?? 0.5)) * 65535);
    dv.setUint16(mo + GCOL_MATERIAL_BYTE_OFFSETS.absorptionU16, absU16, true);
    dv.setUint16(mo + GCOL_MATERIAL_BYTE_OFFSETS.tauMm, 250, true);
    dv.setUint8(mo + GCOL_MATERIAL_BYTE_OFFSETS.frictionU8, 128);
    dv.setUint8(mo + GCOL_MATERIAL_BYTE_OFFSETS.restitutionU8, 25);
    dv.setUint8(mo + GCOL_MATERIAL_BYTE_OFFSETS.surfaceClass, 0);
    dv.setUint8(mo + GCOL_MATERIAL_BYTE_OFFSETS.matFlags, 0);
    dv.setUint32(mo + GCOL_MATERIAL_BYTE_OFFSETS.nameHash, (i + 1) >>> 0, true);

    // Shape entry i
    const so = shapOffset + i * GCOL_SHAPE_BYTES;
    dv.setUint32(so + GCOL_SHAPE_BYTE_OFFSETS.nameHash, (i + 1) >>> 0, true);
    dv.setUint8(so + GCOL_SHAPE_BYTE_OFFSETS.kind, GcolShapeKind.Box);
    dv.setUint8(so + GCOL_SHAPE_BYTE_OFFSETS.materialId, i & 0xff);
    dv.setUint16(
      so + GCOL_SHAPE_BYTE_OFFSETS.flags,
      GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_ACOUSTIC | GCOL_SHAPE_FLAG_AXIS_ALIGNED,
      true,
    );
    dv.setFloat32(so + GCOL_SHAPE_BYTE_OFFSETS.aabbMin, b.x - b.hx, true);
    dv.setFloat32(so + GCOL_SHAPE_BYTE_OFFSETS.aabbMin + 4, b.y - b.hy, true);
    dv.setFloat32(so + GCOL_SHAPE_BYTE_OFFSETS.aabbMin + 8, b.z - b.hz, true);
    dv.setFloat32(so + GCOL_SHAPE_BYTE_OFFSETS.aabbMax, b.x + b.hx, true);
    dv.setFloat32(so + GCOL_SHAPE_BYTE_OFFSETS.aabbMax + 4, b.y + b.hy, true);
    dv.setFloat32(so + GCOL_SHAPE_BYTE_OFFSETS.aabbMax + 8, b.z + b.hz, true);
    dv.setUint32(so + GCOL_SHAPE_BYTE_OFFSETS.boxRef, i, true);

    // Box entry i
    const bo = boxsOffset + i * GCOL_BOX_BYTES;
    dv.setFloat32(bo + GCOL_BOX_BYTE_OFFSETS.center, b.x, true);
    dv.setFloat32(bo + GCOL_BOX_BYTE_OFFSETS.center + 4, b.y, true);
    dv.setFloat32(bo + GCOL_BOX_BYTE_OFFSETS.center + 8, b.z, true);
    dv.setFloat32(bo + GCOL_BOX_BYTE_OFFSETS.halfExtents, b.hx, true);
    dv.setFloat32(bo + GCOL_BOX_BYTE_OFFSETS.halfExtents + 4, b.hy, true);
    dv.setFloat32(bo + GCOL_BOX_BYTE_OFFSETS.halfExtents + 8, b.hz, true);
    dv.setFloat32(bo + GCOL_BOX_BYTE_OFFSETS.quatXyzw + 12, 1.0, true);
  }

  dv.setFloat32(GCOL_HEADER_BYTE_OFFSETS.worldAabbMin, minX, true);
  dv.setFloat32(GCOL_HEADER_BYTE_OFFSETS.worldAabbMin + 4, minY, true);
  dv.setFloat32(GCOL_HEADER_BYTE_OFFSETS.worldAabbMin + 8, minZ, true);
  dv.setFloat32(GCOL_HEADER_BYTE_OFFSETS.worldAabbMax, maxX, true);
  dv.setFloat32(GCOL_HEADER_BYTE_OFFSETS.worldAabbMax + 4, maxY, true);
  dv.setFloat32(GCOL_HEADER_BYTE_OFFSETS.worldAabbMax + 8, maxZ, true);

  const writeDir = (idx: number, tag: number, offset: number, size: number, cnt: number) => {
    const o = dirOffset + idx * GCOL_SECTION_ENTRY_BYTES;
    dv.setUint32(o + GCOL_SECTION_ENTRY_BYTE_OFFSETS.tag, tag, true);
    dv.setUint32(o + GCOL_SECTION_ENTRY_BYTE_OFFSETS.offset, offset, true);
    dv.setUint32(o + GCOL_SECTION_ENTRY_BYTE_OFFSETS.size, size, true);
    dv.setUint32(o + GCOL_SECTION_ENTRY_BYTE_OFFSETS.count, cnt, true);
  };
  writeDir(0, GcolSectionTag.Matl, matlOffset, Math.max(1, count) * GCOL_MATERIAL_BYTES, Math.max(1, count));
  writeDir(1, GcolSectionTag.Shap, shapOffset, count * GCOL_SHAPE_BYTES, count);
  writeDir(2, GcolSectionTag.Boxs, boxsOffset, count * GCOL_BOX_BYTES, count);

  // Setup-only canonical FNV-1a-64 over [0..totalBytes) treating @48..56 as 0
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask64 = 0xffffffffffffffffn;
  for (let i = 0; i < totalBytes; i++) {
    const byte = i >= 48 && i < 56 ? 0n : BigInt(blob[i]!);
    hash = ((hash ^ byte) * prime) & mask64;
  }
  dv.setBigUint64(GCOL_HEADER_BYTE_OFFSETS.payloadHash, hash, true);

  return blob;
}
