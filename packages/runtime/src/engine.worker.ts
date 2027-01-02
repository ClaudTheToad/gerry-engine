import {
  attachEngineWorkerSession,
  dispatchNavCommand,
  sanitizeManifestMeta,
  type WorkerInitContext,
  type WorkerSessionHooks,
} from './worker-session';

export {
  attachEngineWorkerSession,
  dispatchNavCommand,
  sanitizeManifestMeta,
  type WorkerInitContext,
  type WorkerSessionHooks,
};

if (!(globalThis as { __GERRY_DEFER_WORKER_ATTACH?: boolean }).__GERRY_DEFER_WORKER_ATTACH) {
  attachEngineWorkerSession();
}
