import { SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { SabAtomicInputTransport } from '@gerry-engine/platform-input';
import {
  EngineRuntimeCore,
  type WorkerIncomingMessage,
  type WorkerManifestActionMeta,
  type WorkerManifestMeta,
  type WorkerOutgoingMessage,
  createWorkerSoundUploader,
  dispatchNavCommand,
} from '@gerry-engine/runtime';
import { resolveLookDev } from '@gerry-engine/runtime/look';
import { createGameplayHost } from './host';
import { mergePolishConfigs } from './manifest';
import type { GameDefinition, GameManifest, LazyGameLoader } from './types';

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

interface WorkerScopeLike {
  onmessage: ((event: MessageEvent<WorkerIncomingMessage>) => void) | null;
  postMessage(message: WorkerOutgoingMessage, transfer?: Transferable[]): void;
}

const UNINITIALIZED_CORE_MSG =
  'Gameplay worker runtime core is not initialized or already disposed';

function postMissingCoreError(workerSelf: WorkerScopeLike, requestId: number): void {
  workerSelf.postMessage({
    type: 'ERROR',
    requestId,
    message: UNINITIALIZED_CORE_MSG,
  });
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
      return msg.requestId;
    default:
      return undefined;
  }
}

async function resolveWorkerGame<M extends GameManifest>(
  gameOrLoader: GameDefinition<M> | LazyGameLoader<M>,
): Promise<GameDefinition<M>> {
  if (typeof gameOrLoader !== 'function') {
    return gameOrLoader;
  }
  const loaded = await gameOrLoader();
  return 'default' in loaded ? loaded.default : loaded;
}

/**
 * Installs the Mode A Dedicated Engine Worker message loop and hosts `game.setup` + per-frame
 * behaviors directly on the sim worker thread with zero-copy Wasm linear memory access.
 */
export function hostGameWorker<M extends GameManifest>(
  game: GameDefinition<M> | LazyGameLoader<M>,
): void {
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

  const handleMessage = async (
    msg: WorkerIncomingMessage,
    enqueuedGeneration: number,
  ): Promise<void> => {
    try {
      switch (msg.type) {
        case 'INIT': {
          if (enqueuedGeneration !== sessionGeneration) return;
          if (core) {
            await core.dispose();
            core = null;
          }

          const resolvedGame = await resolveWorkerGame(game);
          if (enqueuedGeneration !== sessionGeneration) return;

          const inputTransport = new SabAtomicInputTransport(msg.inputSab);
          const audioTransport = new SabSpscAudioTransport(msg.audioRingSab ?? undefined);
          const gameHost = createGameplayHost(resolvedGame, {
            onUiEvent: (kind, payload) => {
              workerSelf.postMessage({
                type: 'UI_EVENT',
                kind,
                payload: payload ?? {
                  a: 0,
                  b: 0,
                  x: 0,
                  y: 0,
                  z: 0,
                  magnitude: 0,
                },
              });
            },
            onAnimMarker: (marker) => {
              workerSelf.postMessage({
                type: 'ANIM_MARKER',
                marker: {
                  entity: marker.entity,
                  clip: marker.aux16 & 0xff,
                  marker: marker.markerOrClip,
                  aux16: marker.aux16,
                  flags: marker.flags,
                  x: marker.x,
                  y: marker.y,
                  z: marker.z,
                  magnitude: marker.magnitude,
                  tick: marker.tick,
                },
              });
            },
          });

          const manifestMeta = sanitizeManifestMeta(gameHost.getManifestMeta?.());
          const resolvedPolish = mergePolishConfigs(
            resolvedGame.manifest,
            msg.polish,
            msg.lockCull,
          );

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
            useConfiguredInit: msg.useConfiguredInit ?? true,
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
            ...(resolvedPolish !== undefined ? { polish: resolvedPolish } : {}),
            ...(msg.lockCull !== undefined ? { lockCull: msg.lockCull } : {}),
            ...(msg.replay !== undefined ? { replay: msg.replay } : {}),
            ...(msg.deterministic !== undefined ? { deterministic: msg.deterministic } : {}),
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
            if (msg.enabled === undefined) core.toggleHud();
            else core.setHudEnabled(msg.enabled);
          }
          break;
        case 'REQUEST_METRICS':
          if (!core) {
            postMissingCoreError(workerSelf, msg.requestId);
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
            postMissingCoreError(workerSelf, msg.requestId);
            break;
          }
          postNavSnapshot(core, msg.requestId);
          break;
        case 'REQUEST_AI_SNAPSHOT':
          if (!core) {
            postMissingCoreError(workerSelf, msg.requestId);
            break;
          }
          postAiSnapshot(core, msg.requestId);
          break;
        case 'PROBE_ASSET_STREAMING': {
          if (enqueuedGeneration !== sessionGeneration) return;
          if (!core) {
            postMissingCoreError(workerSelf, msg.requestId);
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
            postMissingCoreError(workerSelf, msg.requestId);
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
            postMissingCoreError(workerSelf, msg.requestId);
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
            postMissingCoreError(workerSelf, msg.requestId);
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
            postMissingCoreError(workerSelf, msg.requestId);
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
              error: UNINITIALIZED_CORE_MSG,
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
            postMissingCoreError(workerSelf, msg.requestId);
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
            postMissingCoreError(workerSelf, msg.requestId);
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
            postMissingCoreError(workerSelf, msg.requestId);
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
            postMissingCoreError(workerSelf, msg.requestId);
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
            postMissingCoreError(workerSelf, msg.requestId);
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
            `Unhandled gameplay worker incoming message: ${String(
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
  };

  workerSelf.onmessage = (event: MessageEvent<WorkerIncomingMessage>): void => {
    const msg = event.data;
    if (soundUploader.handleMessage(msg)) {
      return;
    }
    if (msg.type === 'INIT' || msg.type === 'DISPOSE') {
      sessionGeneration += 1;
      soundUploader.abortAll(
        new Error('Gameplay worker session superseded before audio upload completed'),
      );
    }
    const gen = sessionGeneration;
    messageQueue = messageQueue.then(() => handleMessage(msg, gen));
  };
}
