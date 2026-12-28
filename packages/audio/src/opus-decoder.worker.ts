export interface OpusWorkerInitMsg {
  type: 'INIT';
  sampleRate: number;
  channels: 1 | 2;
  description?: ArrayBuffer;
}

export interface OpusWorkerDecodeMsg {
  type: 'DECODE';
  seq: number;
  packet: ArrayBuffer;
  timestampUs: number;
  durationUs?: number;
  isKey?: boolean;
}

export interface OpusWorkerFlushMsg {
  type: 'FLUSH';
  reqId: number;
}

export interface OpusWorkerCloseMsg {
  type: 'CLOSE';
}

export type OpusWorkerInbound =
  | OpusWorkerInitMsg
  | OpusWorkerDecodeMsg
  | OpusWorkerFlushMsg
  | OpusWorkerCloseMsg;

export interface OpusWorkerDecodedReply {
  type: 'PCM_I16';
  seq: number;
  pcmBuffer: ArrayBuffer;
  sampleFrames: number;
  channels: 1 | 2;
  sampleRate: number;
}

export interface OpusWorkerErrorReply {
  type: 'ERROR';
  message: string;
}

export interface OpusWorkerFlushedReply {
  type: 'FLUSHED';
  reqId: number;
}

interface AudioDataLike {
  readonly numberOfFrames: number;
  readonly numberOfChannels: number;
  readonly sampleRate: number;
  readonly format?: string | null;
  allocationSize?(options: { planeIndex: number; format?: string }): number;
  copyTo(destination: AllowSharedBufferSource, options: { planeIndex: number; format?: string }): void;
  close(): void;
}

interface AudioDecoderLike {
  readonly state: string;
  configure(config: {
    codec: string;
    sampleRate: number;
    numberOfChannels: number;
    description?: AllowSharedBufferSource;
  }): void;
  decode(chunk: unknown): void;
  flush(): Promise<void>;
  close(): void;
}

/**
 * Quantizes any WebCodecs `AudioData` frame to interleaved `Int16Array` (`PCM_I16`).
 */
export function quantizeAudioDataToInt16(data: AudioDataLike): {
  pcm: Int16Array;
  sampleFrames: number;
  channels: 1 | 2;
  sampleRate: number;
} {
  const frames = data.numberOfFrames;
  const ch: 1 | 2 = data.numberOfChannels >= 2 ? 2 : 1;
  const srcCh = data.numberOfChannels;
  const out = new Int16Array(frames * ch);

  // Fast path: WebCodecs native s16 interleaved copy when supported
  if (data.format === 's16' || data.format === undefined || data.format === null) {
    try {
      const tmp = srcCh === ch ? out : new Int16Array(frames * srcCh);
      data.copyTo(tmp, { planeIndex: 0, format: 's16' });
      if (srcCh !== ch) {
        for (let f = 0; f < frames; f++) {
          out[f * 2] = tmp[f * srcCh]!;
          out[f * 2 + 1] = tmp[f * srcCh + 1]!;
        }
      }
      return { pcm: out, sampleFrames: frames, channels: ch, sampleRate: data.sampleRate };
    } catch {
      // Fall through to f32-planar / f32 quantization
    }
  }

  const fmt = data.format ?? 'f32-planar';
  if (fmt === 'f32-planar' || fmt === 's16-planar') {
    const ch0 = new Float32Array(frames);
    data.copyTo(ch0, { planeIndex: 0, format: 'f32-planar' });
    if (ch === 1) {
      for (let f = 0; f < frames; f++) {
        const s = ch0[f]!;
        const c = s < -1 ? -1 : s > 1 ? 1 : s;
        out[f] = Math.round(c * 32767);
      }
    } else {
      const ch1 = new Float32Array(frames);
      data.copyTo(ch1, { planeIndex: 1, format: 'f32-planar' });
      for (let f = 0; f < frames; f++) {
        const l = ch0[f]!;
        const r = ch1[f]!;
        out[f * 2] = Math.round((l < -1 ? -1 : l > 1 ? 1 : l) * 32767);
        out[f * 2 + 1] = Math.round((r < -1 ? -1 : r > 1 ? 1 : r) * 32767);
      }
    }
    return { pcm: out, sampleFrames: frames, channels: ch, sampleRate: data.sampleRate };
  }

  // Generic interleaved f32 fallback
  const f32 = new Float32Array(frames * srcCh);
  data.copyTo(f32, { planeIndex: 0, format: 'f32' });
  for (let f = 0; f < frames; f++) {
    for (let c = 0; c < ch; c++) {
      const s = f32[f * srcCh + c]!;
      out[f * ch + c] = Math.round((s < -1 ? -1 : s > 1 ? 1 : s) * 32767);
    }
  }
  return { pcm: out, sampleFrames: frames, channels: ch, sampleRate: data.sampleRate };
}

/**
 * In-worker WebCodecs Opus -> PCM_I16 decoding session (reusable in Node/Vitest fallback too).
 */
export class OpusDecoderSession {
  private decoder: AudioDecoderLike | null = null;
  private outSeq = 0;
  private closed = false;

  public constructor(
    private readonly onOutput: (reply: OpusWorkerDecodedReply) => void,
    private readonly onError: (err: Error) => void,
  ) {}

  public init(sampleRate: number, channels: 1 | 2, description?: ArrayBuffer): void {
    const g = globalThis as {
      AudioDecoder?: new (init: {
        output: (data: AudioDataLike) => void;
        error: (err: unknown) => void;
      }) => AudioDecoderLike;
    };
    if (typeof g.AudioDecoder !== 'function') {
      throw new Error('WebCodecs AudioDecoder is unavailable in this environment');
    }
    this.decoder = new g.AudioDecoder({
      output: (data: AudioDataLike) => {
        try {
          const q = quantizeAudioDataToInt16(data);
          const buf = q.pcm.buffer as ArrayBuffer;
          this.onOutput({
            type: 'PCM_I16',
            seq: this.outSeq++,
            pcmBuffer: buf,
            sampleFrames: q.sampleFrames,
            channels: q.channels,
            sampleRate: q.sampleRate,
          });
        } finally {
          data.close();
        }
      },
      error: (err: unknown) => {
        this.onError(err instanceof Error ? err : new Error(String(err)));
      },
    });
    const cfg: {
      codec: string;
      sampleRate: number;
      numberOfChannels: number;
      description?: AllowSharedBufferSource;
    } = {
      codec: 'opus',
      sampleRate,
      numberOfChannels: channels,
    };
    if (description) {
      cfg.description = description;
    }
    this.decoder.configure(cfg);
  }

  public decodePacket(
    packet: ArrayBuffer | Uint8Array,
    timestampUs: number,
    durationUs?: number,
    isKey = true,
  ): void {
    if (this.closed || !this.decoder) return;
    const g = globalThis as {
      EncodedAudioChunk?: new (init: {
        type: 'key' | 'delta';
        timestamp: number;
        duration?: number;
        data: AllowSharedBufferSource;
      }) => unknown;
    };
    if (typeof g.EncodedAudioChunk !== 'function') {
      throw new Error('WebCodecs EncodedAudioChunk is unavailable in this environment');
    }
    const chunk = new g.EncodedAudioChunk({
      type: isKey ? 'key' : 'delta',
      timestamp: timestampUs,
      duration: durationUs,
      data: packet,
    });
    this.decoder.decode(chunk);
  }

  public async flush(): Promise<void> {
    if (this.closed || !this.decoder) return;
    await this.decoder.flush();
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (this.decoder && this.decoder.state !== 'closed') {
        this.decoder.close();
      }
    } catch {
      // ignore
    }
    this.decoder = null;
  }
}

// Worker bootstrap when executing inside a DedicatedWorkerGlobalScope
const workerScope = globalThis as unknown as {
  postMessage?: (msg: unknown, transfer?: Transferable[]) => void;
  onmessage?: ((ev: { data: OpusWorkerInbound }) => void) | null;
  AudioWorkletProcessor?: unknown;
};

if (
  typeof workerScope.postMessage === 'function' &&
  typeof workerScope.AudioWorkletProcessor === 'undefined' &&
  typeof window === 'undefined'
) {
  const session = new OpusDecoderSession(
    (reply) => {
      workerScope.postMessage?.(reply, [reply.pcmBuffer]);
    },
    (err) => {
      const msg: OpusWorkerErrorReply = { type: 'ERROR', message: err.message };
      workerScope.postMessage?.(msg);
    },
  );

  workerScope.onmessage = (ev: { data: OpusWorkerInbound }) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'INIT') {
      try {
        session.init(msg.sampleRate, msg.channels, msg.description);
      } catch (err) {
        workerScope.postMessage?.({
          type: 'ERROR',
          message: err instanceof Error ? err.message : String(err),
        } satisfies OpusWorkerErrorReply);
      }
    } else if (msg.type === 'DECODE') {
      try {
        session.decodePacket(msg.packet, msg.timestampUs, msg.durationUs, msg.isKey ?? true);
      } catch (err) {
        workerScope.postMessage?.({
          type: 'ERROR',
          message: err instanceof Error ? err.message : String(err),
        } satisfies OpusWorkerErrorReply);
      }
    } else if (msg.type === 'FLUSH') {
      void session
        .flush()
        .then(() => {
          workerScope.postMessage?.({ type: 'FLUSHED', reqId: msg.reqId } satisfies OpusWorkerFlushedReply);
        })
        .catch((err) => {
          workerScope.postMessage?.({
            type: 'ERROR',
            message: err instanceof Error ? err.message : String(err),
          } satisfies OpusWorkerErrorReply);
        });
    } else if (msg.type === 'CLOSE') {
      session.close();
    }
  };
}
