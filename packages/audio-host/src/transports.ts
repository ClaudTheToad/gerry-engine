import {
  AUDIO_BUS_MASTER,
  AUDIO_COMMAND_PACKET_BYTES,
  AUDIO_COMMAND_PACKET_U32_WORDS,
  AUDIO_HOST_FLAG_SUSPENDED,
  AUDIO_SPSC_CAPACITY,
  AUDIO_SPSC_MAGIC,
  AUDIO_SPSC_MASK,
  AUDIO_SPSC_TOTAL_BYTES,
  AUDIO_SPSC_U32_INDEX,
  AUDIO_TRANSFER_ABI_MAJOR_MASK,
  AUDIO_TRANSFER_ABI_MAJOR_SHIFT,
  AUDIO_TRANSFER_BATCH_BYTE_OFFSETS,
  AUDIO_TRANSFER_BATCH_CAPACITY,
  AUDIO_TRANSFER_BATCH_TOTAL_BYTES,
  AUDIO_TRANSFER_FLAG_REVERB_ACTIVE,
  AUDIO_TRANSFER_FLAG_TELEMETRY_PROBE,
  AUDIO_TRANSFER_POOL_BUFFERS,
  AUDIO_VOICE_ENDED_RING_CAPACITY,
  AUDIO_VOICE_ENDED_RING_MASK,
  AudioOpcode,
  DSP_ABI_LAYOUT_HASH_HI,
  DSP_ABI_LAYOUT_HASH_LO,
  DSP_ABI_VERSION,
  DSP_ABI_VERSION_MAJOR,
  isAudioFlagLooping,
  unpackAudioBusId,
  unpackAudioPriorityTier,
} from './abi.generated';

const MODE_B_ABI_HEADER_FLAGS =
  ((DSP_ABI_VERSION_MAJOR & 0xff) << AUDIO_TRANSFER_ABI_MAJOR_SHIFT) >>> 0;

export interface VoiceEndedRangeResult {
  seq: number;
  ids: Uint16Array;
}

const EMPTY_VOICE_ENDED_IDS = new Uint16Array(0);

export interface AudioTelemetrySnapshot {
  activeVoices: number;
  quantumUs: number;
  peakL: number;
  peakR: number;
  underrunCount: number;
  streamRefillMask: number;
  droppedPackets: number;
  voiceEndedSeq: number;
  lastEndedVoiceId: number;
  stolenVoicesCount: number;
  overrunCount: number;
  limiterGrQ16: number;
  limiterGrDb: number;
  dspDroppedPackets: number;
  reverbActiveFlag: number;
}

export function createEmptyAudioTelemetry(): AudioTelemetrySnapshot {
  return {
    activeVoices: 0,
    quantumUs: 0,
    peakL: 0,
    peakR: 0,
    underrunCount: 0,
    streamRefillMask: 0,
    droppedPackets: 0,
    voiceEndedSeq: 0,
    lastEndedVoiceId: 0,
    stolenVoicesCount: 0,
    overrunCount: 0,
    limiterGrQ16: 0,
    limiterGrDb: 0,
    dspDroppedPackets: 0,
    reverbActiveFlag: 0,
  };
}

const F32_CONVERT_BUF = new ArrayBuffer(4);
const F32_CONVERT_U32 = new Uint32Array(F32_CONVERT_BUF);
const F32_CONVERT_F32 = new Float32Array(F32_CONVERT_BUF);

export function u32BitsToF32(bits: number): number {
  F32_CONVERT_U32[0] = bits >>> 0;
  return F32_CONVERT_F32[0]!;
}

export function f32ToU32Bits(val: number): number {
  F32_CONVERT_F32[0] = val;
  return F32_CONVERT_U32[0]!;
}

/**
 * Lock-free read-only telemetry reader for Mode A `AudioSpscRingBuffer` `SharedArrayBuffer`.
 * Allows the Main Thread (`AudioEngineHost.readTelemetry()`) to inspect AudioWorklet metrics
 * without touching producer `head`/`tail` indices (preserving strict SPSC single-producer ownership).
 */
export function readSabAudioTelemetry(
  sabU32: Uint32Array,
  out: AudioTelemetrySnapshot = createEmptyAudioTelemetry(),
): AudioTelemetrySnapshot {
  out.activeVoices = Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.activeVoices) >>> 0;
  out.quantumUs = (Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.quantumUsQ8) >>> 0) / 256;
  out.peakL = u32BitsToF32(Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.peakLBits) >>> 0);
  out.peakR = u32BitsToF32(Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.peakRBits) >>> 0);
  out.underrunCount = Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.underrunCount) >>> 0;
  out.streamRefillMask = Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.streamRefillMask) >>> 0;
  out.droppedPackets = Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.droppedPackets) >>> 0;
  out.voiceEndedSeq = Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.voiceEndedSeq) >>> 0;
  out.lastEndedVoiceId = Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.lastEndedVoiceId) >>> 0;
  out.stolenVoicesCount = Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.stolenVoicesCount) >>> 0;
  out.overrunCount = Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.overrunCount) >>> 0;
  const grQ16 = Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.limiterGrQ16) >>> 0;
  out.limiterGrQ16 = grQ16;
  out.limiterGrDb = grQ16 / 65_536;
  out.dspDroppedPackets = Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.dspDroppedPackets) >>> 0;
  out.reverbActiveFlag = Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.reverbActiveFlag) >>> 0;
  return out;
}

/**
 * Lock-free reader for the 32-entry packed `voice_ended_ring_packed` inside Mode A SAB.
 * Drains `0..min(delta, 32)` chronologically ordered voice IDs since `lastSeq` using
 * `Atomics.load` with a ring-lap consistency check.
 */
export function readSabVoiceEndedRange(
  sabU32: Uint32Array,
  lastSeq: number,
  scratchIds?: Uint16Array,
  out: VoiceEndedRangeResult = { seq: 0, ids: EMPTY_VOICE_ENDED_IDS },
): VoiceEndedRangeResult {
  const prevSeq = lastSeq >>> 0;
  const ringBase = AUDIO_SPSC_U32_INDEX.voiceEndedRingPackedBase;

  for (let attempt = 0; attempt < 4; attempt++) {
    const seq1 = Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.voiceEndedSeq) >>> 0;
    const delta = (seq1 - prevSeq) >>> 0;
    if (delta === 0) {
      out.seq = seq1;
      out.ids = EMPTY_VOICE_ENDED_IDS;
      return out;
    }
    const count =
      delta > AUDIO_VOICE_ENDED_RING_CAPACITY ? AUDIO_VOICE_ENDED_RING_CAPACITY : delta;
    const startSeq = (seq1 - count) >>> 0;
    const ids =
      scratchIds && scratchIds.length >= count
        ? scratchIds.subarray(0, count)
        : new Uint16Array(count);

    for (let i = 0; i < count; i++) {
      const slot = (startSeq + i) & AUDIO_VOICE_ENDED_RING_MASK;
      const word = Atomics.load(sabU32, ringBase + (slot >>> 1)) >>> 0;
      ids[i] = (word >>> ((slot & 1) << 4)) & 0xffff;
    }

    const seq2 = Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.voiceEndedSeq) >>> 0;
    if (((seq2 - startSeq) >>> 0) <= AUDIO_VOICE_ENDED_RING_CAPACITY) {
      out.seq = seq1;
      out.ids = ids;
      return out;
    }
  }

  const seqFinal = Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.voiceEndedSeq) >>> 0;
  const deltaFinal = (seqFinal - prevSeq) >>> 0;
  const countFinal =
    deltaFinal > AUDIO_VOICE_ENDED_RING_CAPACITY ? AUDIO_VOICE_ENDED_RING_CAPACITY : deltaFinal;
  const startFinal = (seqFinal - countFinal) >>> 0;
  const idsFinal =
    countFinal === 0
      ? EMPTY_VOICE_ENDED_IDS
      : scratchIds && scratchIds.length >= countFinal
        ? scratchIds.subarray(0, countFinal)
        : new Uint16Array(countFinal);

  for (let i = 0; i < countFinal; i++) {
    const slot = (startFinal + i) & AUDIO_VOICE_ENDED_RING_MASK;
    const word = Atomics.load(sabU32, ringBase + (slot >>> 1)) >>> 0;
    idsFinal[i] = (word >>> ((slot & 1) << 4)) & 0xffff;
  }
  out.seq = seqFinal;
  out.ids = idsFinal;
  return out;
}

export function setSabHostSuspendedFlag(sabU32: Uint32Array, suspended: boolean): void {
  if (suspended) {
    Atomics.or(sabU32, AUDIO_SPSC_U32_INDEX.hostFlags, AUDIO_HOST_FLAG_SUSPENDED);
  } else {
    Atomics.and(sabU32, AUDIO_SPSC_U32_INDEX.hostFlags, ~AUDIO_HOST_FLAG_SUSPENDED);
  }
}

export function isSabHostSuspended(sabU32: Uint32Array): boolean {
  return (
    ((Atomics.load(sabU32, AUDIO_SPSC_U32_INDEX.hostFlags) >>> 0) & AUDIO_HOST_FLAG_SUSPENDED) !== 0
  );
}

/**
 * Validates an existing `AudioSpscRingBuffer` `SharedArrayBuffer` header (`byteLength`, `magic`,
 * and `capacityMask`) so mismatched or uninitialized buffers fail fast instead of reading OOB.
 */
export function validateAudioSpscRingSab(sab: SharedArrayBuffer): Uint32Array {
  if (sab.byteLength < AUDIO_SPSC_TOTAL_BYTES) {
    throw new RangeError(
      `AudioSpscRingBuffer requires ${AUDIO_SPSC_TOTAL_BYTES} B, got ${sab.byteLength} B`,
    );
  }
  const u32 = new Uint32Array(sab);
  const magic = Atomics.load(u32, AUDIO_SPSC_U32_INDEX.magic) >>> 0;
  if (magic !== AUDIO_SPSC_MAGIC) {
    throw new RangeError(
      `Invalid AudioSpscRingBuffer magic: expected 0x${AUDIO_SPSC_MAGIC.toString(16)}, got 0x${magic.toString(16)}`,
    );
  }
  const mask = Atomics.load(u32, AUDIO_SPSC_U32_INDEX.capacityMask) >>> 0;
  if (mask !== AUDIO_SPSC_MASK) {
    throw new RangeError(
      `Invalid AudioSpscRingBuffer capacityMask: expected ${AUDIO_SPSC_MASK}, got ${mask}`,
    );
  }
  const abiVersion = Atomics.load(u32, AUDIO_SPSC_U32_INDEX.dspAbiVersion) >>> 0;
  if (abiVersion !== DSP_ABI_VERSION) {
    throw new RangeError(
      `GE_ABI_MISMATCH: AudioSpscRingBuffer ABI version mismatch: expected 0x${DSP_ABI_VERSION.toString(16)}, got 0x${abiVersion.toString(16)}`,
    );
  }
  const hashLo = Atomics.load(u32, AUDIO_SPSC_U32_INDEX.layoutHashLo) >>> 0;
  const hashHi = Atomics.load(u32, AUDIO_SPSC_U32_INDEX.layoutHashHi) >>> 0;
  if (hashLo !== (DSP_ABI_LAYOUT_HASH_LO >>> 0) || hashHi !== (DSP_ABI_LAYOUT_HASH_HI >>> 0)) {
    throw new RangeError(
      `GE_ABI_MISMATCH: AudioSpscRingBuffer layout hash mismatch: expected 0x${(DSP_ABI_LAYOUT_HASH_HI >>> 0).toString(16).padStart(8, '0')}${(DSP_ABI_LAYOUT_HASH_LO >>> 0).toString(16).padStart(8, '0')}, got 0x${hashHi.toString(16).padStart(8, '0')}${hashLo.toString(16).padStart(8, '0')}`,
    );
  }
  return u32;
}

/**
 * Zero-GC coalescing scratch state held while `AudioContext.state !== 'running'` (autoplay suspended).
 * Drops transient one-shot `PlayVoice` / `UpdateVoiceSpatial` commands while coalescing the latest
 * `SetListenerPos`, `SetListenerRot`, per-bus/Master `SetBusGain`, bounded `StopVoice` IDs (so
 * suspended pauses never flood the ring/inbox and non-looping retriggers cancel pre-suspend loops),
 * and active looping `PlayVoice` states to replay cleanly with backpressure retry on resume.
 */
const SUSPENDED_BUS_SLOTS = AUDIO_BUS_MASTER + 1; // 0..=4 + Master (5)
const MAX_COALESCED_LOOPING_VOICES = 64;
const MAX_COALESCED_STOP_VOICES = 64;
const MODE_B_FLAG_TELEMETRY_PROBE = 1 as const;
const DEFAULT_MODE_B_HEARTBEAT_INTERVAL_FLUSHES = 15 as const;

class SuspendedStateCoalescer {
  private readonly listenerPos = new Uint32Array(AUDIO_COMMAND_PACKET_U32_WORDS);
  private readonly listenerRot = new Uint32Array(AUDIO_COMMAND_PACKET_U32_WORDS);
  private readonly busGains = new Uint32Array(SUSPENDED_BUS_SLOTS * AUDIO_COMMAND_PACKET_U32_WORDS);
  private readonly stopVoiceIds = new Uint16Array(MAX_COALESCED_STOP_VOICES);
  private readonly stopVoicePackets = new Uint32Array(
    MAX_COALESCED_STOP_VOICES * AUDIO_COMMAND_PACKET_U32_WORDS,
  );
  private readonly loopingVoiceIds = new Uint16Array(MAX_COALESCED_LOOPING_VOICES);
  private readonly loopingVoicePackets = new Uint32Array(
    MAX_COALESCED_LOOPING_VOICES * AUDIO_COMMAND_PACKET_U32_WORDS,
  );
  // 8 KiB exact zero-GC bitset tracking all 65,536 u16 voice IDs currently sent as looping voices
  // while running, so transient non-looping PlayVoice floods while suspended never create spurious
  // synthetic StopVoice entries or evict legitimate StopVoice commands.
  private readonly knownLoopingBits = new Uint32Array(2048);
  private hasListenerPos = false;
  private hasListenerRot = false;
  private busGainMask = 0;
  private stopVoiceCount = 0;
  private stopReplaceCursor = 0;
  private loopingVoiceCount = 0;

  public observeSentPacket(packetWords8: Uint32Array, wordOffset: number): void {
    const word0 = packetWords8[wordOffset]! >>> 0;
    const opcode = word0 & 0xff;
    if (opcode === AudioOpcode.PlayVoice) {
      const voiceId = (word0 >>> 16) & 0xffff;
      const idx = voiceId >>> 5;
      const bit = 1 << (voiceId & 31);
      if (isAudioFlagLooping((word0 >>> 8) & 0xff)) {
        this.knownLoopingBits[idx] = (this.knownLoopingBits[idx]! | bit) >>> 0;
      } else {
        this.knownLoopingBits[idx] = (this.knownLoopingBits[idx]! & ~bit) >>> 0;
      }
    } else if (opcode === AudioOpcode.StopVoice) {
      const voiceId = (word0 >>> 16) & 0xffff;
      const idx = voiceId >>> 5;
      const bit = 1 << (voiceId & 31);
      this.knownLoopingBits[idx] = (this.knownLoopingBits[idx]! & ~bit) >>> 0;
    }
  }

  public hasPendingReplay(): boolean {
    return (
      this.hasListenerPos ||
      this.hasListenerRot ||
      this.busGainMask !== 0 ||
      this.stopVoiceCount > 0 ||
      this.loopingVoiceCount > 0
    );
  }

  private findLoopingVoiceSlot(voiceId: number): number {
    const ids = this.loopingVoiceIds;
    const count = this.loopingVoiceCount;
    for (let i = 0; i < count; i++) {
      if (ids[i] === voiceId) return i;
    }
    return -1;
  }

  private removeLoopingVoiceSlot(slot: number): void {
    const last = this.loopingVoiceCount - 1;
    if (slot < 0 || slot > last) return;
    if (slot !== last) {
      this.loopingVoiceIds[slot] = this.loopingVoiceIds[last]!;
      const dst = slot * AUDIO_COMMAND_PACKET_U32_WORDS;
      const src = last * AUDIO_COMMAND_PACKET_U32_WORDS;
      for (let w = 0; w < AUDIO_COMMAND_PACKET_U32_WORDS; w++) {
        this.loopingVoicePackets[dst + w] = this.loopingVoicePackets[src + w]!;
      }
    }
    this.loopingVoiceCount = last;
  }

  private findStopVoiceSlot(voiceId: number): number {
    const ids = this.stopVoiceIds;
    const count = this.stopVoiceCount;
    for (let i = 0; i < count; i++) {
      if (ids[i] === voiceId) return i;
    }
    return -1;
  }

  private removeStopVoiceSlot(slot: number): void {
    const last = this.stopVoiceCount - 1;
    if (slot < 0 || slot > last) return;
    if (slot !== last) {
      this.stopVoiceIds[slot] = this.stopVoiceIds[last]!;
      const dst = slot * AUDIO_COMMAND_PACKET_U32_WORDS;
      const src = last * AUDIO_COMMAND_PACKET_U32_WORDS;
      for (let w = 0; w < AUDIO_COMMAND_PACKET_U32_WORDS; w++) {
        this.stopVoicePackets[dst + w] = this.stopVoicePackets[src + w]!;
      }
    }
    this.stopVoiceCount = last;
  }

  private upsertStopVoiceWords(
    voiceId: number,
    packetWords8: Uint32Array,
    wordOffset: number,
  ): void {
    const cleanId = voiceId & 0xffff;
    let slot = this.findStopVoiceSlot(cleanId);
    if (slot < 0) {
      if (this.stopVoiceCount < MAX_COALESCED_STOP_VOICES) {
        slot = this.stopVoiceCount++;
      } else {
        slot = this.stopReplaceCursor % MAX_COALESCED_STOP_VOICES;
        this.stopReplaceCursor = (slot + 1) % MAX_COALESCED_STOP_VOICES;
      }
    }
    this.stopVoiceIds[slot] = cleanId;
    const dst = slot * AUDIO_COMMAND_PACKET_U32_WORDS;
    for (let w = 0; w < AUDIO_COMMAND_PACKET_U32_WORDS; w++) {
      this.stopVoicePackets[dst + w] = packetWords8[wordOffset + w]!;
    }
  }

  private upsertSyntheticStopVoice(voiceId: number): void {
    const cleanId = voiceId & 0xffff;
    let slot = this.findStopVoiceSlot(cleanId);
    if (slot < 0) {
      if (this.stopVoiceCount < MAX_COALESCED_STOP_VOICES) {
        slot = this.stopVoiceCount++;
      } else {
        slot = this.stopReplaceCursor % MAX_COALESCED_STOP_VOICES;
        this.stopReplaceCursor = (slot + 1) % MAX_COALESCED_STOP_VOICES;
      }
    }
    this.stopVoiceIds[slot] = cleanId;
    const dst = slot * AUDIO_COMMAND_PACKET_U32_WORDS;
    this.stopVoicePackets[dst] = (AudioOpcode.StopVoice | (cleanId << 16)) >>> 0;
    for (let w = 1; w < AUDIO_COMMAND_PACKET_U32_WORDS; w++) {
      this.stopVoicePackets[dst + w] = 0;
    }
  }

  private upsertLoopingVoice(
    voiceId: number,
    packetWords8: Uint32Array,
    wordOffset: number,
  ): void {
    let slot = this.findLoopingVoiceSlot(voiceId);
    if (slot < 0) {
      if (this.loopingVoiceCount < MAX_COALESCED_LOOPING_VOICES) {
        slot = this.loopingVoiceCount++;
      } else {
        // Evict the lowest priority tier entry if incoming priority >= lowest
        const incomingPri = unpackAudioPriorityTier((packetWords8[wordOffset]! >>> 8) & 0xff);
        let victim = -1;
        let lowestPri = 8;
        for (let i = 0; i < MAX_COALESCED_LOOPING_VOICES; i++) {
          const pri = unpackAudioPriorityTier(
            (this.loopingVoicePackets[i * AUDIO_COMMAND_PACKET_U32_WORDS]! >>> 8) & 0xff,
          );
          if (pri < lowestPri) {
            lowestPri = pri;
            victim = i;
          }
        }
        if (victim < 0 || incomingPri < lowestPri) {
          return;
        }
        slot = victim;
      }
    }
    this.loopingVoiceIds[slot] = voiceId & 0xffff;
    const dst = slot * AUDIO_COMMAND_PACKET_U32_WORDS;
    for (let w = 0; w < AUDIO_COMMAND_PACKET_U32_WORDS; w++) {
      this.loopingVoicePackets[dst + w] = packetWords8[wordOffset + w]!;
    }
  }

  /**
   * Returns `true` if the packet was absorbed (dropped or coalesced) while suspended,
   * or `false` if the packet must pass through immediately (e.g. `CommitAsset`).
   */
  public absorbWhileSuspended(packetWords8: Uint32Array, wordOffset: number): boolean {
    const word0 = packetWords8[wordOffset]! >>> 0;
    const opcode = word0 & 0xff;
    switch (opcode) {
      case AudioOpcode.PlayVoice: {
        const busAndFlags = (word0 >>> 8) & 0xff;
        const looping = isAudioFlagLooping(busAndFlags);
        const voiceId = (word0 >>> 16) & 0xffff;
        if (looping) {
          // Re-triggering a looping voice supersedes any earlier StopVoice for the same ID.
          const stopSlot = this.findStopVoiceSlot(voiceId);
          if (stopSlot >= 0) {
            this.removeStopVoiceSlot(stopSlot);
          }
          this.upsertLoopingVoice(voiceId, packetWords8, wordOffset);
        } else {
          const existing = this.findLoopingVoiceSlot(voiceId);
          if (existing >= 0) {
            this.removeLoopingVoiceSlot(existing);
          }
          // Only record a synthetic StopVoice if `voiceId` was actually sent as a looping voice
          // before suspension — prevents pre-suspend zombie loops without letting transient one-shot
          // floods pollute or evict genuine StopVoice entries.
          const idx = voiceId >>> 5;
          const bit = 1 << (voiceId & 31);
          if (((this.knownLoopingBits[idx]! & bit) >>> 0) !== 0) {
            this.knownLoopingBits[idx] = (this.knownLoopingBits[idx]! & ~bit) >>> 0;
            this.upsertSyntheticStopVoice(voiceId);
          }
        }
        return true;
      }
      case AudioOpcode.UpdateVoiceSpatial: {
        const voiceId = (word0 >>> 16) & 0xffff;
        const slot = this.findLoopingVoiceSlot(voiceId);
        if (slot >= 0) {
          const dst = slot * AUDIO_COMMAND_PACKET_U32_WORDS;
          // Update posX/Y/Z (words 2..4), gain/pitch (word 5), obs/occ (word 6), reverbSend (word 7 lo16)
          this.loopingVoicePackets[dst + 2] = packetWords8[wordOffset + 2]!;
          this.loopingVoicePackets[dst + 3] = packetWords8[wordOffset + 3]!;
          this.loopingVoicePackets[dst + 4] = packetWords8[wordOffset + 4]!;
          const w5 = packetWords8[wordOffset + 5]! >>> 0;
          if ((w5 >>> 16) !== 0) {
            this.loopingVoicePackets[dst + 5] = w5;
          } else {
            this.loopingVoicePackets[dst + 5] =
              ((this.loopingVoicePackets[dst + 5]! & 0xffff_0000) | (w5 & 0xffff)) >>> 0;
          }
          this.loopingVoicePackets[dst + 6] = packetWords8[wordOffset + 6]!;
          const w7 = packetWords8[wordOffset + 7]! >>> 0;
          this.loopingVoicePackets[dst + 7] =
            ((this.loopingVoicePackets[dst + 7]! & 0xffff_0000) | (w7 & 0xffff)) >>> 0;
        }
        return true;
      }
      case AudioOpcode.Nop:
        return true;
      case AudioOpcode.StopVoice: {
        const voiceId = (word0 >>> 16) & 0xffff;
        const slot = this.findLoopingVoiceSlot(voiceId);
        if (slot >= 0) {
          this.removeLoopingVoiceSlot(slot);
        }
        const idx = voiceId >>> 5;
        this.knownLoopingBits[idx] = (this.knownLoopingBits[idx]! & ~(1 << (voiceId & 31))) >>> 0;
        // Coalesce StopVoice into a bounded fixed table so suspended pauses never flood the ring/inbox.
        this.upsertStopVoiceWords(voiceId, packetWords8, wordOffset);
        return true;
      }
      case AudioOpcode.SetListenerPos:
        for (let w = 0; w < AUDIO_COMMAND_PACKET_U32_WORDS; w++) {
          this.listenerPos[w] = packetWords8[wordOffset + w]!;
        }
        this.hasListenerPos = true;
        return true;
      case AudioOpcode.SetListenerRot:
        for (let w = 0; w < AUDIO_COMMAND_PACKET_U32_WORDS; w++) {
          this.listenerRot[w] = packetWords8[wordOffset + w]!;
        }
        this.hasListenerRot = true;
        return true;
      case AudioOpcode.SetBusGain: {
        const busId = unpackAudioBusId((word0 >>> 8) & 0xff);
        if (busId < SUSPENDED_BUS_SLOTS) {
          const base = busId * AUDIO_COMMAND_PACKET_U32_WORDS;
          for (let w = 0; w < AUDIO_COMMAND_PACKET_U32_WORDS; w++) {
            this.busGains[base + w] = packetWords8[wordOffset + w]!;
          }
          this.busGainMask |= 1 << busId;
        }
        return true;
      }
      default:
        // `CommitAsset` (7) always passes through immediately.
        return false;
    }
  }

  /**
   * Replays all coalesced state in deterministic order (`ListenerPos`, `ListenerRot`, `BusGains`,
   * `StopVoices`, `LoopingVoices`). Respects backpressure: if `enqueueFn` returns `false`, retains
   * the rejected entry and all remaining entries so the next `flush()` / buffer recycle retries.
   * Returns `true` when every coalesced entry has been accepted.
   */
  public replayTo(enqueueFn: (words: Uint32Array, offset?: number) => boolean): boolean {
    if (this.hasListenerPos) {
      if (!enqueueFn(this.listenerPos, 0)) return false;
      this.hasListenerPos = false;
    }
    if (this.hasListenerRot) {
      if (!enqueueFn(this.listenerRot, 0)) return false;
      this.hasListenerRot = false;
    }
    if (this.busGainMask !== 0) {
      for (let b = 0; b < SUSPENDED_BUS_SLOTS; b++) {
        if ((this.busGainMask & (1 << b)) !== 0) {
          if (!enqueueFn(this.busGains, b * AUDIO_COMMAND_PACKET_U32_WORDS)) {
            return false;
          }
          this.busGainMask &= ~(1 << b);
        }
      }
    }
    while (this.stopVoiceCount > 0) {
      const idx = this.stopVoiceCount - 1;
      if (!enqueueFn(this.stopVoicePackets, idx * AUDIO_COMMAND_PACKET_U32_WORDS)) {
        return false;
      }
      this.stopVoiceCount = idx;
    }
    while (this.loopingVoiceCount > 0) {
      const idx = this.loopingVoiceCount - 1;
      if (!enqueueFn(this.loopingVoicePackets, idx * AUDIO_COMMAND_PACKET_U32_WORDS)) {
        return false;
      }
      this.loopingVoiceCount = idx;
    }
    return true;
  }
}

/** Minimal duck-typed `MessagePort` compatible with Browser `MessagePort` and Node `worker_threads.MessagePort`. */
export interface TransferableMessagePortLike {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  onmessage?: ((ev: { data: unknown }) => void) | null;
  on?(event: 'message', listener: (value: unknown) => void): unknown;
  off?(event: 'message', listener: (value: unknown) => void): unknown;
  close?(): void;
}

export interface AudioCommandTransport {
  readonly mode: 'sab-spsc' | 'transferable-pool';
  readonly sharedRingBuffer: SharedArrayBuffer | null;
  enqueuePacketWords(packetWords8: Uint32Array, wordOffset?: number): boolean;
  enqueueBatchFromWasmMemory(
    wasmMemoryBuffer: ArrayBufferLike,
    outboxByteOffset: number,
    packetCount: number,
  ): number;
  flush(simTick?: number): number;
  readTelemetry(out?: AudioTelemetrySnapshot): AudioTelemetrySnapshot;
  readVoiceEndedRange?(
    lastSeq: number,
    scratchIds?: Uint16Array,
    out?: VoiceEndedRangeResult,
  ): VoiceEndedRangeResult;
  setSuspended?(suspended: boolean): void;
  dispose?(): void;
}

/**
 * Mode A (`crossOriginIsolated === true`) Lock-Free SPSC Ring Buffer Transport (`66,048 B`,
 * 128 B Apple Silicon isolated `SpscHostControlLine` for `AUDIO_HOST_FLAG_SUSPENDED`).
 *
 * - Producer (`Sim` / `EngineWorker`): Caches `cachedTail` privately (Lamport/Rigtorp optimization),
 *   executing `Atomics.load(u32, tail)` ONLY when `(localHead - cachedTail) === 2048`.
 *   Publishes batch writes with a single `Atomics.store(u32, head, localHead)` (`SeqCst >= Release`).
 * - Single-writer `AUDIO_HOST_FLAG_SUSPENDED` authority: ONLY the SAB-creating host instance
 *   (`ownsHostFlags === true`, Main Thread `AudioEngineHost`) mutates `hostFlags`. Worker-attached
 *   instances (`new SabSpscAudioTransport(existingSab)`) treat atomic `isSabHostSuspended(u32)` as
 *   sole truth (polled once per batch/flush) and NEVER overwrite `hostFlags` with stale state.
 */
export class SabSpscAudioTransport implements AudioCommandTransport {
  public readonly mode = 'sab-spsc' as const;
  public readonly sharedRingBuffer: SharedArrayBuffer;
  private readonly u32: Uint32Array;
  private readonly coalescer = new SuspendedStateCoalescer();
  private readonly ownsHostFlags: boolean;
  private localHead = 0;
  private cachedTail = 0;
  private unflushedCount = 0;
  private observedSuspended = false;
  private producerDetached = false;

  private cachedSrcBuffer: ArrayBufferLike | null = null;
  private cachedSrcU32: Uint32Array | null = null;

  public constructor(existingSab?: SharedArrayBuffer, sampleRateHz = 48_000) {
    if (!existingSab) {
      this.ownsHostFlags = true;
      this.sharedRingBuffer = new SharedArrayBuffer(AUDIO_SPSC_TOTAL_BYTES);
      this.u32 = new Uint32Array(this.sharedRingBuffer);
      Atomics.store(this.u32, AUDIO_SPSC_U32_INDEX.capacityMask, AUDIO_SPSC_MASK);
      Atomics.store(this.u32, AUDIO_SPSC_U32_INDEX.magic, AUDIO_SPSC_MAGIC);
      Atomics.store(this.u32, AUDIO_SPSC_U32_INDEX.dspAbiVersion, DSP_ABI_VERSION);
      Atomics.store(this.u32, AUDIO_SPSC_U32_INDEX.layoutHashLo, DSP_ABI_LAYOUT_HASH_LO >>> 0);
      Atomics.store(this.u32, AUDIO_SPSC_U32_INDEX.layoutHashHi, DSP_ABI_LAYOUT_HASH_HI >>> 0);
      Atomics.store(
        this.u32,
        AUDIO_SPSC_U32_INDEX.sampleRateHz,
        Number.isFinite(sampleRateHz) && sampleRateHz > 0 ? Math.round(sampleRateHz) >>> 0 : 48_000,
      );
      Atomics.store(this.u32, AUDIO_SPSC_U32_INDEX.head, 0);
      Atomics.store(this.u32, AUDIO_SPSC_U32_INDEX.tail, 0);
      Atomics.store(this.u32, AUDIO_SPSC_U32_INDEX.droppedPackets, 0);
      Atomics.store(this.u32, AUDIO_SPSC_U32_INDEX.hostFlags, 0);
      this.observedSuspended = false;
    } else {
      this.ownsHostFlags = false;
      this.sharedRingBuffer = existingSab;
      this.u32 = validateAudioSpscRingSab(existingSab);
      this.localHead = Atomics.load(this.u32, AUDIO_SPSC_U32_INDEX.head) >>> 0;
      this.cachedTail = Atomics.load(this.u32, AUDIO_SPSC_U32_INDEX.tail) >>> 0;
      this.observedSuspended = isSabHostSuspended(this.u32);
    }
  }

  public setSampleRateHz(sampleRateHz: number): void {
    if (this.ownsHostFlags && !this.producerDetached && Number.isFinite(sampleRateHz) && sampleRateHz > 0) {
      Atomics.store(this.u32, AUDIO_SPSC_U32_INDEX.sampleRateHz, Math.round(sampleRateHz) >>> 0);
    }
  }

  public get isProducerDetached(): boolean {
    return this.producerDetached;
  }

  /**
   * Relinquishes producer write rights on this instance (e.g. after Main Thread hands
   * `sharedRingBuffer` to `engine.worker.ts`) while keeping lock-free `readTelemetry()` intact.
   */
  public detachProducer(): void {
    this.producerDetached = true;
  }

  private syncObservedSuspendedState(): boolean {
    const effectiveSuspended = isSabHostSuspended(this.u32);
    if (!effectiveSuspended && (this.observedSuspended || this.coalescer.hasPendingReplay())) {
      this.observedSuspended = false;
      this.coalescer.replayTo((words, off = 0) => this.enqueueRawPacketWords(words, off, false));
    } else if (!this.observedSuspended && effectiveSuspended) {
      this.observedSuspended = true;
    }
    return effectiveSuspended;
  }

  public setSuspended(suspended: boolean): void {
    // Strictly enforce single-writer ownership of `AUDIO_HOST_FLAG_SUSPENDED` in SAB:
    // ONLY the Main Thread host instance (`ownsHostFlags === true`) writes `hostFlags`.
    // Worker-attached instances never clobber `hostFlags` with stale async messages!
    if (this.ownsHostFlags) {
      setSabHostSuspendedFlag(this.u32, suspended);
    }
    if (this.producerDetached) {
      this.observedSuspended = isSabHostSuspended(this.u32);
      return;
    }
    const stillSuspended = this.syncObservedSuspendedState();
    if (!stillSuspended && this.unflushedCount > 0) {
      this.flush();
    }
  }

  private assertProducerOwned(): void {
    if (this.producerDetached) {
      throw new Error(
        'SabSpscAudioTransport producer ownership was detached to another thread (SPSC violation)',
      );
    }
  }

  private enqueueRawPacketWords(
    packetWords8: Uint32Array,
    wordOffset = 0,
    countDropOnFull = true,
  ): boolean {
    const u32 = this.u32;
    const nextHead = this.localHead >>> 0;
    if (((nextHead - this.cachedTail) >>> 0) >= AUDIO_SPSC_CAPACITY) {
      this.cachedTail = Atomics.load(u32, AUDIO_SPSC_U32_INDEX.tail) >>> 0;
      if (((nextHead - this.cachedTail) >>> 0) >= AUDIO_SPSC_CAPACITY) {
        if (countDropOnFull) {
          Atomics.add(u32, AUDIO_SPSC_U32_INDEX.droppedPackets, 1);
        }
        return false;
      }
    }

    const dst =
      AUDIO_SPSC_U32_INDEX.slotsBase +
      ((nextHead & AUDIO_SPSC_MASK) * AUDIO_COMMAND_PACKET_U32_WORDS);
    u32[dst] = packetWords8[wordOffset]!;
    u32[dst + 1] = packetWords8[wordOffset + 1]!;
    u32[dst + 2] = packetWords8[wordOffset + 2]!;
    u32[dst + 3] = packetWords8[wordOffset + 3]!;
    u32[dst + 4] = packetWords8[wordOffset + 4]!;
    u32[dst + 5] = packetWords8[wordOffset + 5]!;
    u32[dst + 6] = packetWords8[wordOffset + 6]!;
    u32[dst + 7] = packetWords8[wordOffset + 7]!;

    this.localHead = (nextHead + 1) >>> 0;
    this.unflushedCount++;
    this.coalescer.observeSentPacket(packetWords8, wordOffset);
    return true;
  }

  public enqueuePacketWords(packetWords8: Uint32Array, wordOffset = 0): boolean {
    this.assertProducerOwned();
    if (
      this.syncObservedSuspendedState() &&
      this.coalescer.absorbWhileSuspended(packetWords8, wordOffset)
    ) {
      return false;
    }
    return this.enqueueRawPacketWords(packetWords8, wordOffset);
  }

  public enqueueBatchFromWasmMemory(
    wasmMemoryBuffer: ArrayBufferLike,
    outboxByteOffset: number,
    packetCount: number,
  ): number {
    this.assertProducerOwned();
    if (!Number.isSafeInteger(packetCount) || packetCount <= 0) return 0;
    if (
      !Number.isSafeInteger(outboxByteOffset) ||
      outboxByteOffset < 0 ||
      (outboxByteOffset & 3) !== 0
    ) {
      throw new RangeError(
        `Audio outboxByteOffset (${outboxByteOffset}) must be a non-negative 4-byte aligned integer`,
      );
    }
    const requiredEndByte = outboxByteOffset + packetCount * AUDIO_COMMAND_PACKET_BYTES;
    if (requiredEndByte > wasmMemoryBuffer.byteLength) {
      throw new RangeError(
        `Audio outbox range [${outboxByteOffset}..${requiredEndByte}) exceeds Wasm memory byteLength (${wasmMemoryBuffer.byteLength})`,
      );
    }
    if (this.cachedSrcU32 === null || this.cachedSrcBuffer !== wasmMemoryBuffer) {
      this.cachedSrcBuffer = wasmMemoryBuffer;
      this.cachedSrcU32 = new Uint32Array(wasmMemoryBuffer);
    }
    const isSuspended = this.syncObservedSuspendedState();
    const srcU32 = this.cachedSrcU32;
    let srcWord = outboxByteOffset >>> 2;
    let written = 0;
    for (let i = 0; i < packetCount; i++) {
      if (isSuspended && this.coalescer.absorbWhileSuspended(srcU32, srcWord)) {
        srcWord += AUDIO_COMMAND_PACKET_U32_WORDS;
        continue;
      }
      if (this.enqueueRawPacketWords(srcU32, srcWord)) {
        written++;
      }
      srcWord += AUDIO_COMMAND_PACKET_U32_WORDS;
    }
    return written;
  }

  public flush(_simTick = 0): number {
    this.assertProducerOwned();
    this.syncObservedSuspendedState();
    const flushed = this.unflushedCount;
    if (flushed > 0) {
      // Single Sequentially-Consistent (`>= Release`) store publishes entire batch to AudioWorklet!
      Atomics.store(this.u32, AUDIO_SPSC_U32_INDEX.head, this.localHead);
      this.unflushedCount = 0;
    }
    return flushed;
  }

  public readTelemetry(
    out: AudioTelemetrySnapshot = createEmptyAudioTelemetry(),
  ): AudioTelemetrySnapshot {
    return readSabAudioTelemetry(this.u32, out);
  }

  public readVoiceEndedRange(
    lastSeq: number,
    scratchIds?: Uint16Array,
    out?: VoiceEndedRangeResult,
  ): VoiceEndedRangeResult {
    return readSabVoiceEndedRange(this.u32, lastSeq, scratchIds, out);
  }
}

/**
 * Mode B (`crossOriginIsolated === false`) Zero-GC Ping-Pong Pool of `4 × 4,224 B`
 * Transferable `ArrayBuffer`s over `MessagePort`.
 *
 * - Never sends JS object graphs (`postMessage(buf, [buf])` transfers raw pointer ownership in $O(1)$).
 * - Sends **0 messages** on quiet frames (`stagedCount === 0`).
 * - Never allocates a 5th `ArrayBuffer`: if all 4 buffers are momentarily in flight, holds up to 128
 *   packets in a fixed local staging slab and automatically drains them the instant any buffer recycles.
 * - Coalesces listener/bus state and drops transient `PlayVoice` bursts while `AudioContext` is suspended.
 */
export class TransferablePoolAudioTransport implements AudioCommandTransport {
  public readonly mode = 'transferable-pool' as const;
  public readonly sharedRingBuffer = null;

  private readonly port: TransferableMessagePortLike;
  private readonly freePool: Array<ArrayBuffer | null>;
  private readonly freePoolViews: Array<Uint32Array | null>;
  private freeTop: number;
  private readonly onNonBatchMessage?: (payload: unknown) => void;
  private readonly boundMessageHandler: (payload: unknown) => void;
  private readonly coalescer = new SuspendedStateCoalescer();
  private readonly heartbeatIntervalFlushes: number;

  private readonly localStagingBuf: ArrayBuffer;
  private readonly localStagingU32: Uint32Array;
  private stagedCount = 0;
  private lastSimTick = 0;
  private droppedPackets = 0;
  private suspended = false;
  private quietFlushesSinceSend = 0;
  private needsTelemetryHeartbeat = false;

  private lastActiveVoices = 0;
  private lastQuantumUsQ8 = 0;
  private lastPeakLBits = 0;
  private lastPeakRBits = 0;
  private lastUnderrunCount = 0;
  private lastStreamRefillMask = 0;
  private lastVoiceEndedSeq = 0;
  private lastEndedVoiceId = 0;
  private lastStolenVoicesCount = 0;
  private lastOverrunCount = 0;
  private lastLimiterGrQ16 = 0;
  private lastDspDroppedPackets = 0;
  private lastReverbActiveFlag = 0;
  private readonly lastVoiceEndedRingPacked = new Uint32Array(16);

  private cachedSrcBuffer: ArrayBufferLike | null = null;
  private cachedSrcU32: Uint32Array | null = null;

  public constructor(
    port: TransferableMessagePortLike,
    onNonBatchMessage?: (payload: unknown) => void,
    heartbeatIntervalFlushes: number = DEFAULT_MODE_B_HEARTBEAT_INTERVAL_FLUSHES,
  ) {
    this.port = port;
    this.onNonBatchMessage = onNonBatchMessage;
    this.heartbeatIntervalFlushes =
      Number.isInteger(heartbeatIntervalFlushes) && heartbeatIntervalFlushes > 0
        ? heartbeatIntervalFlushes
        : DEFAULT_MODE_B_HEARTBEAT_INTERVAL_FLUSHES;
    this.freePool = new Array<ArrayBuffer | null>(AUDIO_TRANSFER_POOL_BUFFERS);
    this.freePoolViews = new Array<Uint32Array | null>(AUDIO_TRANSFER_POOL_BUFFERS);
    for (let i = 0; i < AUDIO_TRANSFER_POOL_BUFFERS; i++) {
      const buf = new ArrayBuffer(AUDIO_TRANSFER_BATCH_TOTAL_BYTES);
      this.freePool[i] = buf;
      this.freePoolViews[i] = new Uint32Array(buf);
    }
    this.freeTop = AUDIO_TRANSFER_POOL_BUFFERS;

    this.localStagingBuf = new ArrayBuffer(AUDIO_TRANSFER_BATCH_TOTAL_BYTES);
    this.localStagingU32 = new Uint32Array(this.localStagingBuf);

    this.boundMessageHandler = (payload: unknown): void => {
      if (
        payload instanceof ArrayBuffer &&
        payload.byteLength === AUDIO_TRANSFER_BATCH_TOTAL_BYTES
      ) {
        this.recycleReturnedBuffer(payload);
      } else {
        this.onNonBatchMessage?.(payload);
      }
    };

    if (typeof port.on === 'function') {
      port.on('message', this.boundMessageHandler);
    } else {
      port.onmessage = (ev: { data: unknown }) => this.boundMessageHandler(ev.data);
    }
  }

  public get availableBuffers(): number {
    return this.freeTop;
  }

  public get pendingStagedCount(): number {
    return this.stagedCount;
  }

  public setSuspended(suspended: boolean): void {
    const wasSuspended = this.suspended;
    this.suspended = suspended;
    if (wasSuspended && !suspended) {
      this.coalescer.replayTo((words, off = 0) => this.enqueueRawPacketWords(words, off, false));
      this.flush(this.lastSimTick);
    }
  }

  private recycleReturnedBuffer(buf: ArrayBuffer): void {
    const view = new Uint32Array(buf);
    if (view[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.magic >>> 2] === AUDIO_SPSC_MAGIC) {
      const flags = view[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.flags >>> 2]! >>> 0;
      const abiMajor = (flags & AUDIO_TRANSFER_ABI_MAJOR_MASK) >>> AUDIO_TRANSFER_ABI_MAJOR_SHIFT;
      if (abiMajor !== 0 && abiMajor !== DSP_ABI_VERSION_MAJOR) {
        throw new RangeError(
          `GE_ABI_MISMATCH: Mode B AudioTransferBatchHeader ABI major mismatch: expected ${DSP_ABI_VERSION_MAJOR}, got ${abiMajor}`,
        );
      }
      this.lastActiveVoices = view[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.activeVoices >>> 2]!;
      this.lastQuantumUsQ8 = view[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.quantumUsQ8 >>> 2]!;
      this.lastPeakLBits = view[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.peakLBits >>> 2]!;
      this.lastPeakRBits = view[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.peakRBits >>> 2]!;
      this.lastUnderrunCount = view[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.underrunCount >>> 2]!;
      this.lastStreamRefillMask = view[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.streamRefillMask >>> 2]!;
      this.lastVoiceEndedSeq = view[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.voiceEndedSeq >>> 2]! >>> 0;
      this.lastEndedVoiceId = view[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.lastEndedVoiceId >>> 2]! >>> 0;
      this.lastStolenVoicesCount =
        view[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.stolenVoicesCount >>> 2]! >>> 0;
      this.lastOverrunCount = view[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.overrunCount >>> 2]! >>> 0;
      this.lastLimiterGrQ16 = view[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.limiterGrQ16 >>> 2]! >>> 0;
      this.lastDspDroppedPackets =
        view[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.dspDroppedPackets >>> 2]! >>> 0;
      this.lastReverbActiveFlag = (flags & AUDIO_TRANSFER_FLAG_REVERB_ACTIVE) !== 0 ? 1 : 0;
      const ringSrcBase = AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.voiceEndedRingPacked >>> 2;
      for (let i = 0; i < 16; i++) {
        this.lastVoiceEndedRingPacked[i] = view[ringSrcBase + i]! >>> 0;
      }
      const peakL = u32BitsToF32(this.lastPeakLBits);
      const peakR = u32BitsToF32(this.lastPeakRBits);
      // Keep quiet-frame telemetry heartbeat active while FDN reverb tails decay so Mode B
      // VU meters never freeze at a non-zero reading after voices stop!
      if (
        this.lastActiveVoices > 0 ||
        this.lastStreamRefillMask !== 0 ||
        this.lastReverbActiveFlag !== 0 ||
        Math.max(Math.abs(peakL), Math.abs(peakR)) > 1e-4
      ) {
        this.needsTelemetryHeartbeat = true;
      } else if ((flags & AUDIO_TRANSFER_FLAG_TELEMETRY_PROBE) !== 0) {
        this.needsTelemetryHeartbeat = false;
      }
    }
    if (this.freeTop < AUDIO_TRANSFER_POOL_BUFFERS) {
      this.freePool[this.freeTop] = buf;
      this.freePoolViews[this.freeTop] = view;
      this.freeTop++;
    }
    // Retry any backpressured suspended-state replay first, then drain staged packets immediately!
    if (!this.suspended && this.coalescer.hasPendingReplay()) {
      this.coalescer.replayTo((words, off = 0) => this.enqueueRawPacketWords(words, off, false));
    }
    if (this.stagedCount > 0 && this.freeTop > 0) {
      this.flushStagedBatch(this.lastSimTick);
    }
  }

  private flushStagedBatch(simTick: number): number {
    if (this.freeTop === 0 || this.stagedCount === 0) {
      return 0;
    }
    this.freeTop--;
    const buf = this.freePool[this.freeTop]!;
    const outU32 = this.freePoolViews[this.freeTop]!;
    this.freePool[this.freeTop] = null;
    this.freePoolViews[this.freeTop] = null;

    const count = this.stagedCount;
    outU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.packetCount >>> 2] = count;
    outU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.magic >>> 2] = AUDIO_SPSC_MAGIC;
    outU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.simTick >>> 2] = simTick >>> 0;
    outU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.flags >>> 2] = MODE_B_ABI_HEADER_FLAGS;

    const pktWordStart = AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.packets >>> 2;
    const totalWords = count * AUDIO_COMMAND_PACKET_U32_WORDS;
    const src = this.localStagingU32;
    for (let w = 0; w < totalWords; w++) {
      outU32[pktWordStart + w] = src[pktWordStart + w]!;
    }

    try {
      this.port.postMessage(buf, [buf]);
      this.stagedCount = 0;
      this.quietFlushesSinceSend = 0;
      this.needsTelemetryHeartbeat = true;
      return count;
    } catch {
      // Restore non-detached buffer to the pool so closed/failing ports never shrink capacity
      if (
        buf.byteLength === AUDIO_TRANSFER_BATCH_TOTAL_BYTES &&
        this.freeTop < AUDIO_TRANSFER_POOL_BUFFERS
      ) {
        this.freePool[this.freeTop] = buf;
        this.freePoolViews[this.freeTop] = outU32;
        this.freeTop++;
      }
      return 0;
    }
  }

  private enqueueRawPacketWords(
    packetWords8: Uint32Array,
    wordOffset = 0,
    countDropOnFull = true,
  ): boolean {
    if (this.stagedCount >= AUDIO_TRANSFER_BATCH_CAPACITY) {
      // Attempt immediate mid-frame flush preserving `lastSimTick` without re-entering `replayTo`
      if (this.freeTop > 0) {
        this.flushStagedBatch(this.lastSimTick);
      }
      if (this.stagedCount >= AUDIO_TRANSFER_BATCH_CAPACITY) {
        if (countDropOnFull) {
          this.droppedPackets++;
        }
        return false;
      }
    }

    const dstBase =
      (AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.packets >>> 2) +
      this.stagedCount * AUDIO_COMMAND_PACKET_U32_WORDS;
    const dst = this.localStagingU32;
    dst[dstBase] = packetWords8[wordOffset]!;
    dst[dstBase + 1] = packetWords8[wordOffset + 1]!;
    dst[dstBase + 2] = packetWords8[wordOffset + 2]!;
    dst[dstBase + 3] = packetWords8[wordOffset + 3]!;
    dst[dstBase + 4] = packetWords8[wordOffset + 4]!;
    dst[dstBase + 5] = packetWords8[wordOffset + 5]!;
    dst[dstBase + 6] = packetWords8[wordOffset + 6]!;
    dst[dstBase + 7] = packetWords8[wordOffset + 7]!;
    this.stagedCount++;
    this.coalescer.observeSentPacket(packetWords8, wordOffset);
    return true;
  }

  public enqueuePacketWords(packetWords8: Uint32Array, wordOffset = 0): boolean {
    if (this.suspended && this.coalescer.absorbWhileSuspended(packetWords8, wordOffset)) {
      return false;
    }
    return this.enqueueRawPacketWords(packetWords8, wordOffset);
  }

  public enqueueBatchFromWasmMemory(
    wasmMemoryBuffer: ArrayBufferLike,
    outboxByteOffset: number,
    packetCount: number,
  ): number {
    if (!Number.isSafeInteger(packetCount) || packetCount <= 0) return 0;
    if (
      !Number.isSafeInteger(outboxByteOffset) ||
      outboxByteOffset < 0 ||
      (outboxByteOffset & 3) !== 0
    ) {
      throw new RangeError(
        `Audio outboxByteOffset (${outboxByteOffset}) must be a non-negative 4-byte aligned integer`,
      );
    }
    const requiredEndByte = outboxByteOffset + packetCount * AUDIO_COMMAND_PACKET_BYTES;
    if (requiredEndByte > wasmMemoryBuffer.byteLength) {
      throw new RangeError(
        `Audio outbox range [${outboxByteOffset}..${requiredEndByte}) exceeds Wasm memory byteLength (${wasmMemoryBuffer.byteLength})`,
      );
    }
    if (this.cachedSrcU32 === null || this.cachedSrcBuffer !== wasmMemoryBuffer) {
      this.cachedSrcBuffer = wasmMemoryBuffer;
      this.cachedSrcU32 = new Uint32Array(wasmMemoryBuffer);
    }
    const srcU32 = this.cachedSrcU32;
    let srcWord = outboxByteOffset >>> 2;
    let written = 0;
    for (let i = 0; i < packetCount; i++) {
      if (this.enqueuePacketWords(srcU32, srcWord)) {
        written++;
      }
      srcWord += AUDIO_COMMAND_PACKET_U32_WORDS;
    }
    return written;
  }

  public flush(simTick = this.lastSimTick): number {
    this.lastSimTick = simTick >>> 0;
    let replayAutoFlushed = 0;
    if (!this.suspended && this.coalescer.hasPendingReplay()) {
      const prevStaged = this.stagedCount;
      this.coalescer.replayTo((words, off = 0) => {
        if (this.stagedCount >= AUDIO_TRANSFER_BATCH_CAPACITY && this.freeTop > 0) {
          replayAutoFlushed += this.flushStagedBatch(this.lastSimTick);
        }
        return this.enqueueRawPacketWords(words, off, false);
      });
      void prevStaged;
    }
    if (this.freeTop === 0) {
      return replayAutoFlushed;
    }
    if (this.stagedCount === 0) {
      if (replayAutoFlushed > 0) {
        return replayAutoFlushed;
      }
      // During quiet passages while voices/streams are active, periodically recycle a 0-packet
      // probe buffer (~4 Hz at 60 Hz sim tick) so telemetry and streamRefillMask stay live.
      if (this.suspended || !this.needsTelemetryHeartbeat) {
        return 0;
      }
      this.quietFlushesSinceSend++;
      if (this.quietFlushesSinceSend < this.heartbeatIntervalFlushes) {
        return 0;
      }
      this.quietFlushesSinceSend = 0;
      this.freeTop--;
      const probeBuf = this.freePool[this.freeTop]!;
      const probeU32 = this.freePoolViews[this.freeTop]!;
      this.freePool[this.freeTop] = null;
      this.freePoolViews[this.freeTop] = null;
      probeU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.packetCount >>> 2] = 0;
      probeU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.magic >>> 2] = AUDIO_SPSC_MAGIC;
      probeU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.simTick >>> 2] = this.lastSimTick;
      probeU32[AUDIO_TRANSFER_BATCH_BYTE_OFFSETS.flags >>> 2] =
        (MODE_B_ABI_HEADER_FLAGS | AUDIO_TRANSFER_FLAG_TELEMETRY_PROBE) >>> 0;
      try {
        this.port.postMessage(probeBuf, [probeBuf]);
      } catch {
        if (
          probeBuf.byteLength === AUDIO_TRANSFER_BATCH_TOTAL_BYTES &&
          this.freeTop < AUDIO_TRANSFER_POOL_BUFFERS
        ) {
          this.freePool[this.freeTop] = probeBuf;
          this.freePoolViews[this.freeTop] = probeU32;
          this.freeTop++;
        }
      }
      return 0;
    }
    return replayAutoFlushed + this.flushStagedBatch(this.lastSimTick);
  }

  public readTelemetry(
    out: AudioTelemetrySnapshot = createEmptyAudioTelemetry(),
  ): AudioTelemetrySnapshot {
    out.activeVoices = this.lastActiveVoices;
    out.quantumUs = this.lastQuantumUsQ8 / 256;
    out.peakL = u32BitsToF32(this.lastPeakLBits);
    out.peakR = u32BitsToF32(this.lastPeakRBits);
    out.underrunCount = this.lastUnderrunCount;
    out.streamRefillMask = this.lastStreamRefillMask;
    out.droppedPackets = this.droppedPackets;
    out.voiceEndedSeq = this.lastVoiceEndedSeq;
    out.lastEndedVoiceId = this.lastEndedVoiceId;
    out.stolenVoicesCount = this.lastStolenVoicesCount;
    out.overrunCount = this.lastOverrunCount;
    out.limiterGrQ16 = this.lastLimiterGrQ16;
    out.limiterGrDb = this.lastLimiterGrQ16 / 65_536;
    out.dspDroppedPackets = this.lastDspDroppedPackets;
    out.reverbActiveFlag = this.lastReverbActiveFlag;
    return out;
  }

  public readVoiceEndedRange(
    lastSeq: number,
    scratchIds?: Uint16Array,
    out: VoiceEndedRangeResult = { seq: 0, ids: EMPTY_VOICE_ENDED_IDS },
  ): VoiceEndedRangeResult {
    const seq = this.lastVoiceEndedSeq >>> 0;
    const prevSeq = lastSeq >>> 0;
    const delta = (seq - prevSeq) >>> 0;
    if (delta === 0) {
      out.seq = seq;
      out.ids = EMPTY_VOICE_ENDED_IDS;
      return out;
    }
    const count =
      delta > AUDIO_VOICE_ENDED_RING_CAPACITY ? AUDIO_VOICE_ENDED_RING_CAPACITY : delta;
    const startSeq = (seq - count) >>> 0;
    const ids =
      scratchIds && scratchIds.length >= count
        ? scratchIds.subarray(0, count)
        : new Uint16Array(count);

    for (let i = 0; i < count; i++) {
      const slot = (startSeq + i) & AUDIO_VOICE_ENDED_RING_MASK;
      const word = this.lastVoiceEndedRingPacked[slot >>> 1]! >>> 0;
      ids[i] = (word >>> ((slot & 1) << 4)) & 0xffff;
    }
    out.seq = seq;
    out.ids = ids;
    return out;
  }

  public dispose(): void {
    if (typeof this.port.off === 'function') {
      this.port.off('message', this.boundMessageHandler);
    } else {
      this.port.onmessage = null;
    }
  }
}

export function createOptimalAudioTransport(options: {
  crossOriginIsolated?: boolean;
  sampleRateHz?: number;
  fallbackPort?: TransferableMessagePortLike;
  existingSab?: SharedArrayBuffer;
  onNonBatchMessage?: (payload: unknown) => void;
}): AudioCommandTransport {
  const canUseSab =
    (options.crossOriginIsolated ??
      Boolean(
        (globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated &&
          typeof SharedArrayBuffer !== 'undefined',
      )) &&
    typeof SharedArrayBuffer !== 'undefined';

  if (canUseSab) {
    return new SabSpscAudioTransport(options.existingSab, options.sampleRateHz);
  }
  if (!options.fallbackPort) {
    throw new Error(
      'Mode B TransferablePoolAudioTransport requires a MessagePort when SharedArrayBuffer is unavailable',
    );
  }
  return new TransferablePoolAudioTransport(options.fallbackPort, options.onNonBatchMessage);
}
