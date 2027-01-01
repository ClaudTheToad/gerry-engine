import { resolveLookDev } from './look';
import type { EngineRuntimeCore } from './runtime-core';
import type {
  EngineGameHost,
  EngineRuntimeCoreOptions,
  WorkerIncomingMessage,
  WorkerManifestActionMeta,
  WorkerManifestMeta,
  WorkerNavCommandMessage,
  WorkerOutgoingMessage,
} from './types';
import { createWorkerSoundUploader } from './worker-sound';

export function sanitizeManifestMeta(raw?: WorkerManifestMeta): WorkerManifestMeta | undefined {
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

export interface WorkerInitContext {
  readonly postMessage: (message: WorkerOutgoingMessage, transfer?: Transferable[]) => void;
}

export interface WorkerSessionHooks {
  readonly createGameHost?: (
    ctx: WorkerInitContext,
  ) => EngineGameHost | Promise<EngineGameHost>;
  readonly onInitMessage?: (
    msg: Extract<WorkerIncomingMessage, { readonly type: 'INIT' }>,
    host: EngineGameHost | undefined,
  ) => Partial<EngineRuntimeCoreOptions> | Promise<Partial<EngineRuntimeCoreOptions> | void> | void;
  readonly workerLabel?: string;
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
      nav.setGoal(msg.x, msg.z, msg.slot ?? 0, msg.flags ?? 0);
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
    default: {
      const exhaustive: never = msg;
      throw new Error(
        `Unhandled worker NAV_COMMAND op: ${String((exhaustive as { op?: unknown })?.op ?? exhaustive)}`,
      );
    }
  }
}

function getRpcRequestId(msg: WorkerIncomingMessage): number | undefined {
  switch (msg.type) {
    case 'REQUEST_METRICS':
    case 'REQUEST_NAV_SNAPSHOT':
    case 'REQUEST_AI_SNAPSHOT':
    case 'PROBE_ASSET_STREAMING':
    case 'PROBE_VOICE_OCCLUSION':
    case 'PROBE_ENTITY_POSES':
    case 'REQUEST_WORLD_STATE_HASH':
    case 'STEP_TICKS':
    case 'INSPECT_SIM_QUERY':
    case 'PROJECT_WORLD_AABB':
    case 'FLUSH_GPU_WORK':
    case 'SET_VISUAL_DEBUG_MODE':
    case 'SET_LOOK':
    case 'GET_LOOK':
    case 'EXPORT_BUG_REPORT':
      return msg.requestId;
    default:
      return undefined;
  }
}

/**
 * Installs the shared Mode A Dedicated Worker session handling all engine/gameplay RPCs,
 * SAB input/audio transport wiring, ABI v4 validation, device-lost telemetry, and bug-report capture.
 */
export function attachEngineWorkerSession(hooks?: WorkerSessionHooks): void {
  const workerSelf = globalThis as unknown as WorkerScopeLike;
  const label = hooks?.workerLabel ?? 'Engine worker';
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

  const postUninitialized = (requestId: number): void => {
    workerSelf.postMessage({
      type: 'ERROR',
      requestId,
      message: `${label} runtime core is not initialized or already disposed`,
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
            import('@gerry-engine/audio-host/host'),
            import('./runtime-core'),
            hooks?.createGameHost
              ? Promise.resolve(
                  hooks.createGameHost({
                    postMessage: (outMsg, transfer) => workerSelf.postMessage(outMsg, transfer),
                  }),
                )
              : Promise.resolve(undefined),
          ]);
          if (enqueuedGeneration !== sessionGeneration) {
            await gameHost?.dispose?.();
            return;
          }

          const initOverrides =
            (await hooks?.onInitMessage?.(msg, gameHost)) ?? undefined;
          if (enqueuedGeneration !== sessionGeneration) {
            await gameHost?.dispose?.();
            return;
          }

          const inputTransport = new SabAtomicInputTransport(msg.inputSab);
          const audioTransport = new SabSpscAudioTransport(msg.audioRingSab ?? undefined);
          const manifestMeta = sanitizeManifestMeta(gameHost?.getManifestMeta?.());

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
            ...(initOverrides ?? {}),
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
            onDeviceLost: (event) => {
              workerSelf.postMessage({ type: 'DEVICE_LOST_EVENT', event });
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

          workerSelf.postMessage({
            type: 'READY',
            backend,
            simdTier: core.simdTier,
            hostMode: 'worker-sab',
            metrics: core.getMetricsSnapshot(),
            nav: core.getNavSnapshot(),
            ai: core.getAiSnapshot(),
            look: core.getLook(),
            ...(manifestMeta ? { manifestMeta } : {}),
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
        case 'TOGGLE_HUD':
          if (core) {
            if (msg.enabled === undefined) {
              core.toggleHud();
            } else {
              core.setHudEnabled(msg.enabled);
            }
          }
          break;
        case 'REQUEST_METRICS':
          if (!core) {
            postUninitialized(msg.requestId);
            break;
          }
          workerSelf.postMessage({
            type: 'METRICS',
            requestId: msg.requestId,
            metrics: core.getMetricsSnapshot(),
          });
          break;
        case 'REQUEST_NAV_SNAPSHOT':
          if (!core) {
            postUninitialized(msg.requestId);
            break;
          }
          postNavSnapshot(core, msg.requestId);
          break;
        case 'REQUEST_AI_SNAPSHOT':
          if (!core) {
            postUninitialized(msg.requestId);
            break;
          }
          postAiSnapshot(core, msg.requestId);
          break;
        case 'PROBE_ASSET_STREAMING': {
          if (enqueuedGeneration !== sessionGeneration) return;
          if (!core) {
            postUninitialized(msg.requestId);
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
        case 'PROBE_VOICE_OCCLUSION':
          if (!core) {
            postUninitialized(msg.requestId);
            break;
          }
          workerSelf.postMessage({
            type: 'VOICE_OCCLUSION',
            requestId: msg.requestId,
            occlusion: core.readVoiceOcclusion(msg.voiceId),
          });
          break;
        case 'PROBE_ENTITY_POSES':
          if (!core) {
            postUninitialized(msg.requestId);
            break;
          }
          workerSelf.postMessage({
            type: 'ENTITY_POSES',
            requestId: msg.requestId,
            poses: core.readEntityPoses(msg.entityIds),
          });
          break;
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
            postUninitialized(msg.requestId);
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
        case 'REQUEST_WORLD_STATE_HASH':
          if (!core) {
            postUninitialized(msg.requestId);
            break;
          }
          workerSelf.postMessage({
            type: 'WORLD_STATE_HASH',
            requestId: msg.requestId,
            hash: core.readWorldStateHash(),
          });
          break;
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
              error: `${label} runtime core is not initialized or already disposed`,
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
            postUninitialized(msg.requestId);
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
        case 'INSPECT_SIM_QUERY':
          if (!core) {
            postUninitialized(msg.requestId);
            break;
          }
          workerSelf.postMessage({
            type: 'INSPECT_SIM_RESULT',
            requestId: msg.requestId,
            data: core.executeInspectQuery(msg.query),
          });
          break;
        case 'PROJECT_WORLD_AABB':
          if (!core) {
            postUninitialized(msg.requestId);
            break;
          }
          workerSelf.postMessage({
            type: 'PROJECT_WORLD_AABB_RESULT',
            requestId: msg.requestId,
            result: core.projectWorldAabb(msg.min, msg.max),
          });
          break;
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
            postUninitialized(msg.requestId);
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
            postUninitialized(msg.requestId);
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
        case 'EXPORT_BUG_REPORT': {
          if (!core) {
            postUninitialized(msg.requestId);
            break;
          }
          workerSelf.postMessage({
            type: 'BUG_REPORT_CAPTURE',
            requestId: msg.requestId,
            capture: core.captureBugReportData(),
          });
          break;
        }
        case 'DISPOSE':
          soundUploader.abortAll();
          if (core) {
            await core.dispose();
            core = null;
          }
          workerSelf.postMessage({ type: 'DISPOSED' });
          break;
        case 'SOUNDS_UPLOADED':
          // Handled synchronously via soundUploader.handleMessage(msg) in onmessage.
          break;
        default: {
          const exhaustive: never = msg;
          throw new Error(
            `Unhandled worker incoming message: ${String(
              (exhaustive as { type?: unknown })?.type ?? exhaustive,
            )}`,
          );
        }
      }
    } catch (err) {
      const message = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
      const requestId = getRpcRequestId(msg);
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
      soundUploader.abortAll(
        new Error(`${label} session superseded before audio upload completed`),
      );
    }
    const gen = sessionGeneration;
    messageQueue = messageQueue.then(() => handleWorkerMessage(msg, gen));
  };
}
