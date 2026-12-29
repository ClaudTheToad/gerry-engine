import {
  OpusDecoderSession,
  type OpusWorkerErrorReply,
  type OpusWorkerFlushedReply,
  type OpusWorkerInbound,
} from './opus-session';

export * from './opus-session';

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
