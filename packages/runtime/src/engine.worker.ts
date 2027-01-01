import type { EngineRuntimeCore } from './runtime-core';
import type {
  EngineGameHost,
  WorkerIncomingMessage,
  WorkerManifestActionMeta,
  WorkerManifestMeta,
  WorkerNavCommandMessage,
  WorkerOutgoingMessage,
} from './types';
import { createWorkerSoundUploader } from './worker-sound';
import { resolveLookDev } from './look';

function sanitizeManifestMeta(raw?: WorkerManifestMeta): WorkerManifestMeta | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const outActions: Record<string, WorkerManifestActionMeta> = {};
  let hasActions = false;
  if (raw.actions && typeof raw.actions === 'object') {
    for (const [name, entry] of Object.entries(raw.actions)) {
      if (!entry || typeof entry !== 'object') continue;
      hasActions = true;
      outActions[name] = {
        ...(Array.isArray(entry.keys)
          ? { keys: entry.keys.filter((k): k is string => typeof k === 'string') }
          : {}),
        ...(Array.isArray(entry.mouse)
          ? { mouse: entry.mouse.filter((m): m is number => typeof m === 'number') }
          : {}),
        ...(Array.isArray(entry.pad)
          ? { pad: entry.pad.filter((p): p is number => typeof p === 'number') }
          : {}),
        ...(entry.axis && typeof entry.axis === 'object' && typeof entry.axis.index === 'number'
          ? {
              axis: {
                index: entry.axis.index,
                ...(typeof entry.axis.threshold === 'number'
                  ? { threshold: entry.axis.threshold }
                  : {}),
              },
            }
          : {}),
      };
    }
  }
  const outWorld =
    raw.world && typeof raw.world === 'object'
      ? {
          ...(raw.world.dim === 2 || raw.world.dim === 3 ? { dim: raw.world.dim } : {}),
          ...(typeof raw.world.seed === 'number' ? { seed: raw.world.seed } : {}),
          ...(typeof raw.world.quality === 'string' ? { quality: raw.world.quality } : {}),
        }
      : undefined;
  if (!hasActions && !outWorld) return undefined;
  return {
    ...(hasActions ? { actions: outActions } : {}),
    ...(outWorld ? { world: outWorld } : {}),
  };
}

export interface WorkerSessionHooks {
  readonly createGameHost?: () => EngineGameHost | Promise<EngineGameHost>;
}

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<WorkerIncomingMessage>) => void) | null;
  postMessage(message: WorkerOutgoingMessage, transfer?: Transferable[]): void;
}

export function dispatchNavCommand(
  activeCore: EngineRuntimeCore,
  msg: WorkerNavCommandMessage,
): void {
  const nav = activeCore.getNavApi();
  switch (msg.op) {
    case 'configure':
      nav.configure(msg.originX, msg.originZ, msg.cellM, msg.w, msg.h);
      break;
    case 'setGoal':
      nav.setGoal(msg.x, msg.z, msg.slot, msg.flags);
      break;
    case 'addGoal':
      nav.addGoal(msg.slot, msg.x, msg.z);
      break;
    case 'releaseGoal':
      nav.releaseGoal(msg.slot);
      break;
    case 'stampCircle':
      nav.stampCircle(msg.cx, msg.cz, msg.r, msg.cost, msg.id);
      break;
    case 'unstamp':
      nav.unstamp(msg.id);
      break;
    case 'setAvoidance':
      nav.setAvoidance(msg.enabled, msg.nearRadius, msg.maxAgents);
      break;
  }
}

export function attachEngineWorkerSession(hooks?: WorkerSessionHooks): void {
  const workerSelf = globalThis as unknown as WorkerScopeLike;
  let core: EngineRuntimeCore | null = null;
  let sessionGeneration = 0;
  let messageQueue: Promise<void> = Promise.resolve();
  const soundUploader = createWorkerSoundUploader(workerSelf);

  const postNavSnapshot = (activeCore: EngineRuntimeCore, requestId?: number): void => {
    const snap = activeCore.getNavSnapshot();
    workerSelf.postMessage({
      type: 'NAV_SNAPSHOT',
      ...(requestId !== undefined ? { requestId } : {}),
      info: snap.info,
      stats: snap.stats,
    });
  };

  const postAiSnapshot = (activeCore: EngineRuntimeCore, requestId?: number): void => {
    const snap = activeCore.getAiSnapshot();
    workerSelf.postMessage({
      type: 'AI_SNAPSHOT',
      ...(requestId !== undefined ? { requestId } : {}),
      info: snap.info,
      stats: snap.stats,
      flightRecords: snap.flightRecords,
    });
  };

  async function handleWorkerMessage(
    msg: WorkerIncomingMessage,
    enqueuedGeneration: number,
  ): Promise<void> {
    try {
      switch (msg.type) {
        case 'INIT': {
          if (enqueuedGeneration !== sessionGeneration) {
            return;
          }
          if (core) {
            await core.dispose();
            core = null;
          }
          const [
            { SabAtomicInputTransport },
            { SabSpscAudioTransport },
            { EngineRuntimeCore },
            gameHost,
          ] = await Promise.all([
            import('@gerry-engine/platform-input'),
            import('@gerry-engine/audio-host'),
            import('./runtime-core'),
            hooks?.createGameHost ? Promise.resolve(hooks.createGameHost()) : Promise.resolve(undefined),
          ]);
          const inputTransport = new SabAtomicInputTransport(msg.inputSab);
          const audioTransport = new SabSpscAudioTransport(msg.audioRingSab ?? undefined);

          const nextCore = new EngineRuntimeCore({
            canvas: msg.canvas,
            width: msg.width,
            height: msg.height,
            pixelRatio: msg.pixelRatio,
            inputTransport,
            audioTransport,
            hostMode: 'worker-sab',
            dim: msg.dim,
            audioSampleRateHz: msg.audioSampleRateHz,
            simWasmBaseUrl: msg.simWasmBaseUrl,
            forceSimd128: msg.forceSimd128,
            forceWebGL: msg.forceWebGL,
            quality: msg.quality,
            maxTextureVramBytes: msg.maxTextureVramBytes,
            aiQuality: msg.aiQuality,
            seed: msg.seed,
            tour: msg.tour,
            enablePostProcessing: msg.enablePostProcessing,
            enableHud: msg.enableHud,
            audioSuspended: msg.audioSuspended,
            sceneUrl: msg.sceneUrl,
            sceneGcolBytes: msg.sceneGcolBytes,
            sceneData: msg.sceneData,
            sceneBundleEntries: msg.sceneBundleEntries,
            useConfiguredInit: msg.useConfiguredInit,
            collisionDebug: msg.collisionDebug,
            navDebug: msg.navDebug,
            navDebugSlot: msg.navDebugSlot,
            navDebugLayer: msg.navDebugLayer,
            navDebugYOffset: msg.navDebugYOffset,
            debugDraw: msg.debugDraw,
            debugDrawMask: msg.debugDrawMask,
            skipDefaultStaticArchitectureMesh: msg.skipDefaultStaticArchitectureMesh,
            enableIndirectCulling: msg.enableIndirectCulling,
            indirectCullingMinInstances: msg.indirectCullingMinInstances,
            visualProofMode: msg.visualProofMode,
            visualProofOptions: msg.visualProofOptions,
            polish: msg.polish,
            lockCull: msg.lockCull,
            replay: msg.replay,
            deterministic: msg.deterministic,
            gameHost,
            uploadSounds: (requests) => soundUploader.uploadSounds(requests),
            onBootProgress: (progress) => {
              workerSelf.postMessage({ type: 'BOOT_PROGRESS', progress });
            },
            onUiStateSnapshot: (slots) => {
              workerSelf.postMessage({ type: 'UI_STATE', slots }, [slots.buffer]);
            },
            onNavSnapshot: (snap) => {
              workerSelf.postMessage({
                type: 'NAV_SNAPSHOT',
                info: snap.info,
                stats: snap.stats,
              });
            },
            onAiSnapshot: (snap) => {
              workerSelf.postMessage({
                type: 'AI_SNAPSHOT',
                info: snap.info,
                stats: snap.stats,
                flightRecords: snap.flightRecords,
              });
            },
            onRuntimeError: (err) => {
              const message =
                err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
              workerSelf.postMessage({ type: 'ERROR', message });
            },
          });

          const backend = await nextCore.init();
          if (enqueuedGeneration !== sessionGeneration) {
            await nextCore.dispose();
            return;
          }

          core = nextCore;
          core.startLoop();

          const manifestMeta = sanitizeManifestMeta(gameHost?.getManifestMeta?.());
          workerSelf.postMessage({
            type: 'READY',
            backend,
            simdTier: core.simdTier,
            hostMode: 'worker-sab',
            metrics: core.getMetricsSnapshot(),
            nav: core.getNavSnapshot(),
            ai: core.getAiSnapshot(),
            look: core.getLook(),
            ...(manifestMeta !== undefined ? { manifestMeta } : {}),
          });
          break;
        }

        case 'AUDIO_SUSPENDED':
          core?.setAudioSuspended(msg.suspended);
          break;

        case 'RESIZE':
          core?.resize(msg.width, msg.height, msg.pixelRatio);
          break;

        case 'PAUSE':
          core?.setPaused(msg.paused);
          break;

        case 'VISIBILITY':
          core?.setVisibilityHidden(msg.hidden);
          break;

        case 'SET_BUS_GAIN':
          core?.setBusGain(msg.busId, msg.linearGain);
          break;

        case 'SET_COLLISION_DEBUG':
          core?.setCollisionDebug(msg.enabled);
          break;

        case 'SET_NAV_DEBUG':
          core?.setNavDebug({
            enabled: msg.enabled,
            ...(msg.slot !== undefined ? { slot: msg.slot } : {}),
            ...(msg.layer !== undefined ? { layer: msg.layer } : {}),
            ...(msg.yOffset !== undefined ? { yOffset: msg.yOffset } : {}),
          });
          if (core) postNavSnapshot(core);
          break;

        case 'SET_DEBUG_DRAW':
          core?.setDebugDraw(msg.enabled, msg.categoryMask);
          break;

        case 'NAV_COMMAND':
          if (core) {
            dispatchNavCommand(core, msg);
            postNavSnapshot(core);
          }
          break;

        case 'TOGGLE_HUD': {
          if (core) {
            if (msg.enabled === undefined) {
              core.toggleHud();
            } else {
              core.setHudEnabled(msg.enabled);
            }
          }
          break;
        }

        case 'REQUEST_METRICS': {
          if (core) {
            workerSelf.postMessage({
              type: 'METRICS',
              requestId: msg.requestId,
              metrics: core.getMetricsSnapshot(),
            });
          } else {
            workerSelf.postMessage({
              type: 'ERROR',
              requestId: msg.requestId,
              message: 'Engine worker runtime core is not initialized or already disposed',
            });
          }
          break;
        }

        case 'REQUEST_NAV_SNAPSHOT': {
          if (core) {
            postNavSnapshot(core, msg.requestId);
          } else {
            workerSelf.postMessage({
              type: 'ERROR',
              requestId: msg.requestId,
              message: 'Engine worker runtime core is not initialized or already disposed',
            });
          }
          break;
        }

        case 'REQUEST_AI_SNAPSHOT': {
          if (core) {
            postAiSnapshot(core, msg.requestId);
          } else {
            workerSelf.postMessage({
              type: 'ERROR',
              requestId: msg.requestId,
              message: 'Engine worker runtime core is not initialized or already disposed',
            });
          }
          break;
        }

        case 'PROBE_ASSET_STREAMING': {
          if (enqueuedGeneration !== sessionGeneration) return;
          if (!core) {
            workerSelf.postMessage({
              type: 'ERROR',
              requestId: msg.requestId,
              message: 'Engine worker runtime core is not initialized or already disposed',
            });
            break;
          }
          const result = await core.probeAssetStreaming(msg.request);
          if (enqueuedGeneration !== sessionGeneration) return;
          workerSelf.postMessage({
            type: 'ASSET_STREAMING_PROBE',
            requestId: msg.requestId,
            result,
          });
          break;
        }

        case 'PROBE_VOICE_OCCLUSION': {
          if (!core) {
            workerSelf.postMessage({
              type: 'ERROR',
              requestId: msg.requestId,
              message: 'Engine worker runtime core is not initialized or already disposed',
            });
            break;
          }
          workerSelf.postMessage({
            type: 'VOICE_OCCLUSION',
            requestId: msg.requestId,
            occlusion: core.readVoiceOcclusion(msg.voiceId),
          });
          break;
        }

        case 'PROBE_ENTITY_POSES': {
          if (!core) {
            workerSelf.postMessage({
              type: 'ERROR',
              requestId: msg.requestId,
              message: 'Engine worker runtime core is not initialized or already disposed',
            });
            break;
          }
          workerSelf.postMessage({
            type: 'ENTITY_POSES',
            requestId: msg.requestId,
            poses: core.readEntityPoses(msg.entityIds),
          });
          break;
        }

        case 'SET_GTAO_ENABLED':
          if (enqueuedGeneration !== sessionGeneration) return;
          if (core) {
            await core.setGtaoEnabled(msg.enabled);
            if (enqueuedGeneration !== sessionGeneration) return;
            workerSelf.postMessage({
              type: 'LOOK_STATE',
              config: core.getLook(),
            });
          }
          break;

        case 'SET_LOOK': {
          if (enqueuedGeneration !== sessionGeneration) return;
          if (core) {
            const config = await core.setLook(msg.patch);
            if (enqueuedGeneration !== sessionGeneration) return;
            workerSelf.postMessage({
              type: 'LOOK_STATE',
              ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
              config,
            });
          } else if (msg.requestId !== undefined) {
            workerSelf.postMessage({
              type: 'ERROR',
              requestId: msg.requestId,
              message: 'Engine worker runtime core is not initialized or already disposed',
            });
          }
          break;
        }

        case 'GET_LOOK': {
          const config = core ? core.getLook() : resolveLookDev({ preset: 'foundry-breach' });
          workerSelf.postMessage({
            type: 'LOOK_STATE',
            requestId: msg.requestId,
            config,
          });
          break;
        }

        case 'SET_DYNAMIC_LIGHTS':
          core?.setDynamicLights(msg.lights);
          break;

        case 'SET_PROJECTED_DECALS':
          core?.setProjectedDecals(msg.decals);
          break;

        case 'REQUEST_WORLD_STATE_HASH': {
          if (!core) {
            workerSelf.postMessage({
              type: 'ERROR',
              requestId: msg.requestId,
              message: 'Engine worker runtime core is not initialized or already disposed',
            });
            break;
          }
          workerSelf.postMessage({
            type: 'WORLD_STATE_HASH',
            requestId: msg.requestId,
            hash: core.readWorldStateHash(),
          });
          break;
        }

        case 'GAME_CMD':
          core?.enqueueGameCommand(msg.name, msg.payload);
          break;

        case 'GAME_RPC_REQ': {
          if (enqueuedGeneration !== sessionGeneration) return;
          if (!core) {
            workerSelf.postMessage({
              type: 'GAME_RPC_RES',
              requestId: msg.requestId,
              ok: false,
              error: 'Engine worker runtime core is not initialized or already disposed',
            });
            break;
          }
          try {
            const result = await core.handleGameRpc(msg.name, msg.payload);
            if (enqueuedGeneration !== sessionGeneration) return;
            workerSelf.postMessage({
              type: 'GAME_RPC_RES',
              requestId: msg.requestId,
              ok: true,
              ...(result !== undefined ? { result } : {}),
            });
          } catch (rpcErr) {
            if (enqueuedGeneration !== sessionGeneration) return;
            workerSelf.postMessage({
              type: 'GAME_RPC_RES',
              requestId: msg.requestId,
              ok: false,
              error: rpcErr instanceof Error ? rpcErr.message : String(rpcErr),
            });
          }
          break;
        }

        case 'STEP_TICKS': {
          if (enqueuedGeneration !== sessionGeneration) return;
          if (!core) {
            workerSelf.postMessage({
              type: 'ERROR',
              requestId: msg.requestId,
              message: 'Engine worker runtime core is not initialized or already disposed',
            });
            break;
          }
          const stepped = await core.stepTicks(msg.ticks);
          if (enqueuedGeneration !== sessionGeneration) return;
          workerSelf.postMessage({
            type: 'STEP_TICKS_DONE',
            requestId: msg.requestId,
            tickCount: stepped.tickCount,
            metrics: stepped.metrics,
          });
          break;
        }

        case 'INJECT_INPUT':
          core?.injectInput(msg.frame);
          break;

        case 'SET_CAMERA_POSE':
          core?.setCameraPoseOverride(msg.pos, msg.targetOrQuat);
          break;

        case 'SET_OVERLAYS_VISIBLE':
          core?.setOverlaysVisible({
            ...(msg.hud !== undefined ? { hud: msg.hud } : {}),
            ...(msg.debug !== undefined ? { debug: msg.debug } : {}),
          });
          break;

        case 'INSPECT_SIM_QUERY': {
          if (!core) {
            workerSelf.postMessage({
              type: 'ERROR',
              requestId: msg.requestId,
              message: 'Engine worker runtime core is not initialized or already disposed',
            });
            break;
          }
          workerSelf.postMessage({
            type: 'INSPECT_SIM_RESULT',
            requestId: msg.requestId,
            data: core.executeInspectQuery(msg.query),
          });
          break;
        }

        case 'PROJECT_WORLD_AABB': {
          if (!core) {
            workerSelf.postMessage({
              type: 'ERROR',
              requestId: msg.requestId,
              message: 'Engine worker runtime core is not initialized or already disposed',
            });
            break;
          }
          workerSelf.postMessage({
            type: 'PROJECT_WORLD_AABB_RESULT',
            requestId: msg.requestId,
            result: core.projectWorldAabb(msg.min, msg.max),
          });
          break;
        }

        case 'SET_CAMERA_PROJECTION':
          core?.setCameraProjection(msg.mode, msg.options);
          break;

        case 'SET_LOCK_CULL':
          core?.setLockCull(msg.locked);
          break;

        case 'SET_POLISH_GOVERNOR_MODE':
          core?.setPolishGovernorMode(msg.mode);
          break;

        case 'FLUSH_GPU_WORK': {
          if (enqueuedGeneration !== sessionGeneration) return;
          if (!core) {
            workerSelf.postMessage({
              type: 'ERROR',
              requestId: msg.requestId,
              message: 'Engine worker runtime core is not initialized or already disposed',
            });
            break;
          }
          await core.flushGpuWork();
          if (enqueuedGeneration !== sessionGeneration) return;
          workerSelf.postMessage({
            type: 'GPU_WORK_FLUSHED',
            requestId: msg.requestId,
          });
          break;
        }

        case 'SET_VISUAL_DEBUG_MODE': {
          if (enqueuedGeneration !== sessionGeneration) return;
          if (!core) {
            workerSelf.postMessage({
              type: 'ERROR',
              requestId: msg.requestId,
              message: 'Engine worker runtime core is not initialized or already disposed',
            });
            break;
          }
          const result = await core.setVisualDebugMode(msg.mode, msg.options);
          if (enqueuedGeneration !== sessionGeneration) return;
          workerSelf.postMessage({
            type: 'VISUAL_DEBUG_MODE_RESULT',
            requestId: msg.requestId,
            result,
          });
          break;
        }

        case 'DISPOSE': {
          soundUploader.abortAll();
          if (core) {
            await core.dispose();
            core = null;
          }
          workerSelf.postMessage({ type: 'DISPOSED' });
          break;
        }

        case 'SOUNDS_UPLOADED':
          // Handled synchronously via soundUploader.handleMessage(msg) in onmessage.
          break;

        default: {
          const exhaustive: never = msg;
          throw new Error(
            `Unhandled engine worker incoming message: ${String(
              (exhaustive as { type?: unknown })?.type ?? exhaustive,
            )}`,
          );
        }
      }
    } catch (err) {
      const message = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
      const requestId =
        msg.type === 'REQUEST_METRICS' ||
        msg.type === 'REQUEST_NAV_SNAPSHOT' ||
        msg.type === 'REQUEST_AI_SNAPSHOT' ||
        msg.type === 'PROBE_ASSET_STREAMING' ||
        msg.type === 'PROBE_VOICE_OCCLUSION' ||
        msg.type === 'PROBE_ENTITY_POSES' ||
        msg.type === 'REQUEST_WORLD_STATE_HASH' ||
        msg.type === 'STEP_TICKS' ||
        msg.type === 'INSPECT_SIM_QUERY' ||
        msg.type === 'PROJECT_WORLD_AABB' ||
        msg.type === 'FLUSH_GPU_WORK' ||
        msg.type === 'SET_VISUAL_DEBUG_MODE' ||
        msg.type === 'SET_LOOK' ||
        msg.type === 'GET_LOOK'
          ? msg.requestId
          : undefined;
      workerSelf.postMessage(
        requestId !== undefined ? { type: 'ERROR', requestId, message } : { type: 'ERROR', message },
      );
    }
  }

  workerSelf.onmessage = (event: MessageEvent<WorkerIncomingMessage>): void => {
    const msg = event.data;
    if (soundUploader.handleMessage(msg)) {
      return;
    }
    if (msg.type === 'INIT' || msg.type === 'DISPOSE') {
      sessionGeneration += 1;
      soundUploader.abortAll(new Error('Engine worker session superseded before audio upload completed'));
    }
    const gen = sessionGeneration;
    messageQueue = messageQueue.then(() => handleWorkerMessage(msg, gen));
  };
}

if (!(globalThis as { __GERRY_DEFER_WORKER_ATTACH?: boolean }).__GERRY_DEFER_WORKER_ATTACH) {
  attachEngineWorkerSession();
}
