import {
  AUDIO_COMMAND_PACKET_BYTES,
  AUDIO_PACKET_BYTE_OFFSETS,
  AudioOpcode,
  GAME_UI_SLOTS,
  NAV_INFO_BYTE_OFFSETS,
  NAV_INFO_BYTES,
  NAV_INFO_MAGIC,
  NAV_STATS_BYTE_OFFSETS,
  NAV_STATS_BYTES,
  SLICE_STATE_HEADER_BYTE_OFFSETS,
  SLICE_STATE_HEADER_BYTES,
  SLICE_STATE_MAGIC,
} from '@gerry-engine/abi';
import type { EngineGameHost, EngineGameHostContext, SimWasmExports } from '@gerry-engine/runtime';

/**
 * Reserved high UI slots (`44..63`) used internally by sandbox showcase modes so Mode A
 * Worker threads cleanly stream live acoustic tap, Nav stats, and Slice state snapshots to the
 * Main Thread over the existing bounded `UI_STATE` (`Float32Array(64)`) bridge.
 */
export const SANDBOX_TAP_SLOTS = {
  sliceMagicOk: 44,
  sliceTick: 45,
  slicePhase: 46,
  sliceHp: 47,
  sliceHpMax: 48,
  sliceScore: 49,
  sliceKills: 50,
  sliceBulletsAlive: 51,
  sliceWave: 52,
  sliceBossHp: 53,
  sliceBossHpMax: 54,
  slicePulseCdS: 55,
  sliceDashCdS: 56,
  sliceDoorProgress: 57,
  sliceFlags: 58,
  sliceEnemiesAlive: 59,

  latestOcclusion: 60,
  maxOcclusion: 61,
  minOcclusion: 62,
  totalVoicePackets: 63,
} as const;

export const SANDBOX_NAV_TAP_SLOTS = {
  navCellsExpanded: 36,
  navFlowCells: 37,
  navNearAgents: 38,
  navHashCandidates: 39,
  navSlotsLive: 40,
  latestObstruction: 41,
  lastVoiceId: 42,
  lastVoicePosX: 43,
} as const;

export interface AudioOutboxTapSnapshot {
  latestOcclusion: number;
  maxOcclusion: number;
  minOcclusion: number;
  latestObstruction: number;
  lastVoiceId: number;
  lastVoicePosX: number;
  lastVoicePosZ: number;
  totalVoicePackets: number;
}

/**
 * Zero-allocation reader inspecting Wasm's `sim_audio_outbox_ptr()` + `sim_audio_outbox_len()`
 * after each simulation frame so showcase tests can verify physical acoustic occlusion.
 */
export class AudioOutboxTap {
  public latestOcclusion = 0;
  public maxOcclusion = 0;
  public minOcclusion = 1;
  public latestObstruction = 0;
  public lastVoiceId = 0;
  public lastVoicePosX = 0;
  public lastVoicePosZ = 0;
  public totalVoicePackets = 0;
  private hasObservedVoice = false;

  public reset(): void {
    this.latestOcclusion = 0;
    this.maxOcclusion = 0;
    this.minOcclusion = 1;
    this.latestObstruction = 0;
    this.lastVoiceId = 0;
    this.lastVoicePosX = 0;
    this.lastVoicePosZ = 0;
    this.totalVoicePackets = 0;
    this.hasObservedVoice = false;
  }

  public sampleFromSim(sim: SimWasmExports): void {
    const count = Math.min(256, sim.sim_audio_outbox_len() >>> 0);
    if (count === 0) return;
    const ptr = sim.sim_audio_outbox_ptr() >>> 0;
    const buf = sim.memory.buffer;
    if (ptr === 0 || ptr + count * AUDIO_COMMAND_PACKET_BYTES > buf.byteLength) return;

    const dv = new DataView(buf, ptr, count * AUDIO_COMMAND_PACKET_BYTES);
    for (let i = 0; i < count; i++) {
      const base = i * AUDIO_COMMAND_PACKET_BYTES;
      const opcode = dv.getUint8(base + AUDIO_PACKET_BYTE_OFFSETS.opcode);
      if (opcode !== AudioOpcode.PlayVoice && opcode !== AudioOpcode.UpdateVoiceSpatial) {
        continue;
      }
      const occ = dv.getUint16(base + AUDIO_PACKET_BYTE_OFFSETS.voiceOcclusionUnorm16, true) / 65535;
      const obs = dv.getUint16(base + AUDIO_PACKET_BYTE_OFFSETS.voiceObstructionUnorm16, true) / 65535;
      const voiceId = dv.getUint16(base + AUDIO_PACKET_BYTE_OFFSETS.voiceId, true);
      const posX = dv.getFloat32(base + AUDIO_PACKET_BYTE_OFFSETS.voicePosXyz, true);
      const posZ = dv.getFloat32(base + AUDIO_PACKET_BYTE_OFFSETS.voicePosXyz + 8, true);

      this.latestOcclusion = occ;
      this.latestObstruction = obs;
      this.lastVoiceId = voiceId;
      this.lastVoicePosX = posX;
      this.lastVoicePosZ = posZ;
      this.totalVoicePackets += 1;
      if (!this.hasObservedVoice) {
        this.hasObservedVoice = true;
        this.maxOcclusion = occ;
        this.minOcclusion = occ;
      } else {
        if (occ > this.maxOcclusion) this.maxOcclusion = occ;
        if (occ < this.minOcclusion) this.minOcclusion = occ;
      }
    }
  }

  public writeToUiSlots(sim: SimWasmExports, out: Float32Array): void {
    if (out.length < GAME_UI_SLOTS) return;
    out[SANDBOX_TAP_SLOTS.latestOcclusion] = this.latestOcclusion;
    out[SANDBOX_TAP_SLOTS.maxOcclusion] = this.maxOcclusion;
    out[SANDBOX_TAP_SLOTS.minOcclusion] = this.hasObservedVoice ? this.minOcclusion : 1;
    out[SANDBOX_TAP_SLOTS.totalVoicePackets] = this.totalVoicePackets;
    out[SANDBOX_NAV_TAP_SLOTS.latestObstruction] = this.latestObstruction;
    out[SANDBOX_NAV_TAP_SLOTS.lastVoiceId] = this.lastVoiceId;
    out[SANDBOX_NAV_TAP_SLOTS.lastVoicePosX] = this.lastVoicePosX;

    if (typeof sim.sim_slice_state_ptr === 'function') {
      const sPtr = sim.sim_slice_state_ptr() >>> 0;
      if (sPtr > 0 && sPtr + SLICE_STATE_HEADER_BYTES <= sim.memory.buffer.byteLength) {
        const u32 = new Uint32Array(sim.memory.buffer, sPtr, SLICE_STATE_HEADER_BYTES >>> 2);
        const f32 = new Float32Array(sim.memory.buffer, sPtr, SLICE_STATE_HEADER_BYTES >>> 2);
        const magic = u32[SLICE_STATE_HEADER_BYTE_OFFSETS.magic >>> 2] ?? 0;
        if (magic === SLICE_STATE_MAGIC) {
          out[SANDBOX_TAP_SLOTS.sliceMagicOk] = 1;
          out[SANDBOX_TAP_SLOTS.sliceTick] = u32[SLICE_STATE_HEADER_BYTE_OFFSETS.tick >>> 2] ?? 0;
          out[SANDBOX_TAP_SLOTS.slicePhase] = u32[SLICE_STATE_HEADER_BYTE_OFFSETS.phase >>> 2] ?? 0;
          out[SANDBOX_TAP_SLOTS.sliceHp] = f32[SLICE_STATE_HEADER_BYTE_OFFSETS.hp >>> 2] ?? 0;
          out[SANDBOX_TAP_SLOTS.sliceHpMax] = f32[SLICE_STATE_HEADER_BYTE_OFFSETS.hpMax >>> 2] ?? 100;
          out[SANDBOX_TAP_SLOTS.sliceScore] = u32[SLICE_STATE_HEADER_BYTE_OFFSETS.score >>> 2] ?? 0;
          out[SANDBOX_TAP_SLOTS.sliceKills] = u32[SLICE_STATE_HEADER_BYTE_OFFSETS.kills >>> 2] ?? 0;
          out[SANDBOX_TAP_SLOTS.sliceBulletsAlive] =
            u32[SLICE_STATE_HEADER_BYTE_OFFSETS.bulletsAlive >>> 2] ?? 0;
          out[SANDBOX_TAP_SLOTS.sliceWave] = u32[SLICE_STATE_HEADER_BYTE_OFFSETS.wave >>> 2] ?? 0;
          out[SANDBOX_TAP_SLOTS.sliceBossHp] = f32[SLICE_STATE_HEADER_BYTE_OFFSETS.bossHp >>> 2] ?? 0;
          out[SANDBOX_TAP_SLOTS.sliceBossHpMax] =
            f32[SLICE_STATE_HEADER_BYTE_OFFSETS.bossHpMax >>> 2] ?? 0;
          out[SANDBOX_TAP_SLOTS.slicePulseCdS] =
            f32[SLICE_STATE_HEADER_BYTE_OFFSETS.pulseCdS >>> 2] ?? 0;
          out[SANDBOX_TAP_SLOTS.sliceDashCdS] =
            f32[SLICE_STATE_HEADER_BYTE_OFFSETS.dashCdS >>> 2] ?? 0;
          out[SANDBOX_TAP_SLOTS.sliceDoorProgress] =
            f32[SLICE_STATE_HEADER_BYTE_OFFSETS.doorProgress >>> 2] ?? 0;
          out[SANDBOX_TAP_SLOTS.sliceFlags] = u32[SLICE_STATE_HEADER_BYTE_OFFSETS.flags >>> 2] ?? 0;
          out[SANDBOX_TAP_SLOTS.sliceEnemiesAlive] =
            u32[SLICE_STATE_HEADER_BYTE_OFFSETS.enemiesAlive >>> 2] ?? 0;
        }
      }
    }

    if (typeof sim.sim_nav_stats_ptr === 'function') {
      const nPtr = sim.sim_nav_stats_ptr() >>> 0;
      if (nPtr > 0 && nPtr + NAV_STATS_BYTES <= sim.memory.buffer.byteLength) {
        const u32 = new Uint32Array(sim.memory.buffer, nPtr, NAV_STATS_BYTES >>> 2);
        out[SANDBOX_NAV_TAP_SLOTS.navCellsExpanded] =
          u32[NAV_STATS_BYTE_OFFSETS.cellsExpanded >>> 2] ?? 0;
        out[SANDBOX_NAV_TAP_SLOTS.navFlowCells] =
          u32[NAV_STATS_BYTE_OFFSETS.flowCells >>> 2] ?? 0;
        out[SANDBOX_NAV_TAP_SLOTS.navNearAgents] =
          u32[NAV_STATS_BYTE_OFFSETS.nearAgents >>> 2] ?? 0;
        out[SANDBOX_NAV_TAP_SLOTS.navHashCandidates] =
          u32[NAV_STATS_BYTE_OFFSETS.hashCandidates >>> 2] ?? 0;
      }
    }
    if (typeof sim.sim_nav_info_ptr === 'function') {
      const iPtr = sim.sim_nav_info_ptr() >>> 0;
      if (iPtr > 0 && iPtr + NAV_INFO_BYTES <= sim.memory.buffer.byteLength) {
        const u32 = new Uint32Array(sim.memory.buffer, iPtr, NAV_INFO_BYTES >>> 2);
        if ((u32[NAV_INFO_BYTE_OFFSETS.magic >>> 2] ?? 0) === NAV_INFO_MAGIC) {
          out[SANDBOX_NAV_TAP_SLOTS.navSlotsLive] =
            u32[NAV_INFO_BYTE_OFFSETS.slotsLive >>> 2] ?? 0;
        }
      }
    }
  }
}

export interface WrapSandboxHostOptions {
  readonly tap?: AudioOutboxTap;
  readonly onBeforeInit?: (ctx: EngineGameHostContext) => void | Promise<void>;
  readonly onInit?: (ctx: EngineGameHostContext) => void | Promise<void>;
  readonly beforeStep?: (dtSeconds: number, ctx: EngineGameHostContext) => void;
  readonly afterStep?: (dtSeconds: number, ctx: EngineGameHostContext) => void;
  readonly readUiState?: (ctx: EngineGameHostContext, outSlots: Float32Array) => void;
  readonly dispose?: () => void | Promise<void>;
}

export function wrapSandboxGameHost(
  inner: EngineGameHost,
  opts: WrapSandboxHostOptions = {},
): EngineGameHost {
  const tap = opts.tap ?? new AudioOutboxTap();
  return {
    async onBeforeInit(ctx: EngineGameHostContext): Promise<void> {
      await inner.onBeforeInit?.(ctx);
      await opts.onBeforeInit?.(ctx);
    },
    async onInit(ctx: EngineGameHostContext): Promise<void> {
      await inner.onInit?.(ctx);
      await opts.onInit?.(ctx);
      tap.reset();
      tap.sampleFromSim(ctx.sim);
    },
    beforeStep(dtSeconds: number, ctx: EngineGameHostContext): void {
      inner.beforeStep?.(dtSeconds, ctx);
      opts.beforeStep?.(dtSeconds, ctx);
    },
    afterStep(dtSeconds: number, ctx: EngineGameHostContext): void {
      inner.afterStep?.(dtSeconds, ctx);
      tap.sampleFromSim(ctx.sim);
      opts.afterStep?.(dtSeconds, ctx);
    },
    readUiState(ctx: EngineGameHostContext, outSlots: Float32Array): boolean {
      const handled = inner.readUiState?.(ctx, outSlots) ?? false;
      tap.writeToUiSlots(ctx.sim, outSlots);
      opts.readUiState?.(ctx, outSlots);
      return handled || outSlots.length >= GAME_UI_SLOTS;
    },
    async dispose(): Promise<void> {
      await opts.dispose?.();
      await inner.dispose?.();
    },
  };
}
