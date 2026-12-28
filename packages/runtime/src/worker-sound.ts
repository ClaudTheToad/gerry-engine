import type {
  EngineAudioUploadRequest,
  WorkerIncomingMessage,
  WorkerOutgoingMessage,
} from './types';

export interface WorkerScopePortLike {
  postMessage(message: WorkerOutgoingMessage, transfer?: Transferable[]): void;
}

export interface WorkerSoundUploaderBridge {
  handleMessage(msg: WorkerIncomingMessage): boolean;
  uploadSounds(requests: readonly EngineAudioUploadRequest[]): Promise<void>;
  abortAll(err?: Error): void;
}

/**
 * Worker-side `UPLOAD_SOUNDS` <-> `SOUNDS_UPLOADED` RPC bridge.
 * Must process `SOUNDS_UPLOADED` directly inside `onmessage` BEFORE serialized message
 * queue chaining so `INIT` (`onBeforeInit`/`onInit`) can `await uploadSounds(...)` without deadlock.
 */
export function createWorkerSoundUploader(
  workerSelf: WorkerScopePortLike,
): WorkerSoundUploaderBridge {
  let nextReqId = 1;
  const pending = new Map<
    number,
    { resolve: () => void; reject: (err: Error) => void }
  >();

  return {
    handleMessage(msg: WorkerIncomingMessage): boolean {
      if (msg.type !== 'SOUNDS_UPLOADED') return false;
      const waiter = pending.get(msg.requestId);
      if (waiter) {
        pending.delete(msg.requestId);
        if (msg.ok) {
          waiter.resolve();
        } else {
          waiter.reject(new Error(msg.error ?? 'Worker sound upload rejected by Main Thread'));
        }
      }
      return true;
    },
    uploadSounds(requests: readonly EngineAudioUploadRequest[]): Promise<void> {
      if (requests.length === 0) return Promise.resolve();
      const requestId = nextReqId++;
      return new Promise<void>((resolve, reject) => {
        pending.set(requestId, { resolve, reject });
        workerSelf.postMessage({
          type: 'UPLOAD_SOUNDS',
          requestId,
          requests,
        });
      });
    },
    abortAll(err = new Error('Engine worker disposed before audio upload completed')): void {
      for (const [, waiter] of pending) {
        waiter.reject(err);
      }
      pending.clear();
    },
  };
}
