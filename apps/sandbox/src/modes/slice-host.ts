import {
  AUDIO_COMMAND_PACKET_BYTES,
  AUDIO_PACKET_BYTE_OFFSETS,
  AudioOpcode,
  GAME_UI_SLOTS,
  GameEventKind,
  GameOpcode,
  GameWorldMode,
  SLICE_FLAG_DOOR_OPEN,
  SLICE_FLAG_DOOR_OPENING,
  SLICE_STATE_HEADER_BYTE_OFFSETS,
  SLICE_STATE_HEADER_BYTES,
  SLICE_STATE_MAGIC,
  SlicePhase,
  WORLD_CONFIG_BYTE_OFFSETS,
  WORLD_CONFIG_BYTES,
  WORLD_FLAG_BUILTIN_PLAYER,
} from '@gerry-engine/abi';
import { defineGame, shapes } from '@gerry-engine/gameplay';
import { createGameplayHost } from '@gerry-engine/gameplay/unstable';
import type { EngineGameHost, EngineGameHostContext, SimWasmExports } from '@gerry-engine/runtime';
import {
  createDynamicDoorCohortPreset,
  createLowPolyBulletPreset,
} from '@gerry-engine/renderer-webgpu';
import { AudioOutboxTap, SANDBOX_TAP_SLOTS, wrapSandboxGameHost } from './sandbox-tap';
import {
  type LoadedCookedVatHero,
  loadCookedVatAndHeroAsset,
  resolveAssetsRootFromWasmBase,
} from './vat-loader';

export const SLICE_CTL_CHANNEL = 'gerry-sandbox-slice-ctl';

export interface SliceDifficultyValues {
  readonly bulletCap: number;
  readonly difficultyCode: number;
}

export function difficultyPresetToSliceValues(diff: string): SliceDifficultyValues {
  switch (diff) {
    case 'story':
      return { bulletCap: 3000, difficultyCode: 0 };
    case 'stress':
      return { bulletCap: 10000, difficultyCode: 2 };
    case 'mobile':
      return { bulletCap: 3500, difficultyCode: 3 };
    case 'normal':
    default:
      return { bulletCap: 6500, difficultyCode: 1 };
  }
}

export const SLICE_UI_SLOTS = {
  accessibilityMask: 0,
  autoFire: 1,
  aimAssist: 2,
  demoDoorOpenFlag: 3,
  doorOpenTickCount: 4,
  scriptedWatchRun: 5,
  difficultyCode: 6,
  manualPhaseOverride: 7,
} as const;

export function createSliceGameDefinition(opts: { seed?: number; difficultyCode?: number } = {}) {
  const seed = opts.seed ?? 1337;
  const difficultyCode = opts.difficultyCode ?? 1;

  return defineGame(
    {
      actions: {
        fire: { mouse: 0, keys: ['KeyJ'], pad: 'RB' },
        pulse: { keys: ['KeyQ'], pad: 'West' },
        dash: { keys: ['ShiftLeft'], pad: 'East' },
        breach: { keys: ['KeyE'], pad: 'South' },
      },
      shapes: {
        bullet: shapes.sphere(0.16, {
          material: {
            color: 0x38bdf8,
            emissive: 0x38bdf8,
            emissiveIntensity: 1.7,
          },
        }),
        doorPanel: shapes.box(1.6, 1.9, 0.3, {
          material: {
            color: 0x64748b,
            emissive: 0xf59e0b,
            emissiveIntensity: 0.4,
            roughness: 0.35,
            metalness: 0.78,
          },
        }),
        huskEnemy: shapes.capsule(0.55, 0.28, {
          material: {
            color: 0xf43f5e,
            roughness: 0.48,
            metalness: 0.2,
          },
        }),
        bossWarden: shapes.box(1.2, 1.6, 1.2, {
          material: {
            color: 0xc084fc,
            emissive: 0xa855f7,
            emissiveIntensity: 0.85,
            roughness: 0.3,
            metalness: 0.8,
          },
        }),
        beaconLight: shapes.light({
          material: {
            color: 0xf59e0b,
            emissive: 0xf59e0b,
            emissiveIntensity: 2.0,
          },
        }),
      },
      ui: SLICE_UI_SLOTS,
      world: {
        bodyCapacity: 12_000,
        lightCapacity: 128,
        builtinPlayer: true,
        stressDemo: false,
        seed,
        difficulty: difficultyCode,
      },
      budget: {
        gameplayMs: 2.5,
        warnCooldownMs: 2000,
      },
    },
    (g) => {
      g.ui.state.difficultyCode = difficultyCode;
      g.ui.state.manualPhaseOverride = -1;

      g.behavior('sliceConductor', {
        start() {
          g.camera.useBuiltinFps(true);
          // Seed initial spatial acoustic alarm behind the Vault Door `(0, 1.7, -30)`
          g.audio.play3d(g.audio.builtin.ping, 0, 1.7, -30, {
            loop: true,
            bus: 'critical',
            gain: 0.9,
            priority: 1,
          });
        },
        update() {
          const autoFire = g.ui.state.autoFire > 0.5;
          if (g.input.pressed(g.actions.breach)) {
            g.ui.state.demoDoorOpenFlag = 1;
            g.audio.play2d(g.audio.builtin.ping, {
              bus: 'critical',
              gain: 0.85,
            });
          }
          if (g.input.down(g.actions.fire) || autoFire) {
            const p = g.camera.pose;
            if (g.time.tick % 8 === 0) {
              g.audio.play3d(g.audio.builtin.rifleShot, p.x, p.y, p.z, {
                bus: 'combat',
                gain: 0.45,
              });
            }
          }
          if (g.input.pressed(g.actions.pulse)) {
            const p = g.camera.pose;
            g.audio.play3d(g.audio.builtin.explosion, p.x, p.y, p.z, {
              bus: 'critical',
              gain: 0.75,
            });
          }
        },
      });
    },
  );
}

export interface SliceControlMessage {
  readonly type: 'SLICE_OPEN_DOOR' | 'SLICE_RESET' | 'SLICE_SET_DIFFICULTY' | 'SLICE_SET_ACCESSIBILITY';
  readonly difficultyCode?: number;
  readonly autoFire?: boolean;
  readonly aimAssist?: boolean;
}

export function createSliceGameHost(opts: {
  readonly wasmBaseUrl?: string;
  readonly seed?: number;
  readonly difficultyCode?: number;
  readonly listenBroadcast?: boolean;
  readonly onUiEvent?: (kind: number | string, payload?: unknown) => void;
}): EngineGameHost {
  const game = createSliceGameDefinition({
    seed: opts.seed,
    difficultyCode: opts.difficultyCode,
  });
  const inner = createGameplayHost(game, { onUiEvent: opts.onUiEvent });
  const tap = new AudioOutboxTap();
  let loadedVatHero: LoadedCookedVatHero | null = null;
  let doorOpenedSent = false;
  let doorOpenStartTick = 0;
  let pendingDifficulty = opts.difficultyCode ?? 1;
  let pendingAutoFire = 0;
  let pendingAimAssist = 0;
  let pendingDoorOpen = false;
  let ctlChannel: BroadcastChannel | null = null;

  const bulletPreset = createLowPolyBulletPreset(0.16, 0x38bdf8, 1.7);
  const doorPreset = createDynamicDoorCohortPreset(3.2, 3.8, 0.6);

  if (opts.listenBroadcast && typeof BroadcastChannel !== 'undefined') {
    ctlChannel = new BroadcastChannel(SLICE_CTL_CHANNEL);
    ctlChannel.onmessage = (ev: MessageEvent<SliceControlMessage>) => {
      const m = ev.data;
      if (!m) return;
      if (m.type === 'SLICE_OPEN_DOOR') {
        pendingDoorOpen = true;
      } else if (m.type === 'SLICE_SET_DIFFICULTY' && m.difficultyCode !== undefined) {
        pendingDifficulty = m.difficultyCode;
      } else if (m.type === 'SLICE_SET_ACCESSIBILITY') {
        pendingAutoFire = m.autoFire ? 1 : 0;
        pendingAimAssist = m.aimAssist ? 1 : 0;
      }
    };
  }

  const sendSceneGroupDoorOpen = (sim: SimWasmExports): void => {
    const cmdPtr = typeof sim.sim_cmd_ptr === 'function' ? sim.sim_cmd_ptr() : 0;
    if (cmdPtr <= 0 || cmdPtr + 128 > sim.memory.buffer.byteLength) return;
    // Append a SceneGroupSet command disabling group 1 ("vault_door") in Wasm scene
    const u32 = new Uint32Array(sim.memory.buffer, cmdPtr, 16);
    const u8 = new Uint8Array(sim.memory.buffer);
    const cap = u32[2] ?? 0;
    const count = u32[3] ?? 0;
    if (cap === 0 || count >= cap) return;
    const slotOff = cmdPtr + 64 + count * 32;
    if (slotOff + 32 > sim.memory.buffer.byteLength) return;
    u8[slotOff] = GameOpcode.SceneGroupSet;
    u8[slotOff + 1] = 0; // enabled = 0 (open door!)
    const dv = new DataView(sim.memory.buffer, slotOff, 32);
    dv.setUint16(2, 1, true); // groupId = 1 (vault_door)
    dv.setUint32(4, 0, true);
    u32[3] = count + 1;
  };

  return wrapSandboxGameHost(inner, {
    tap,
    async onBeforeInit(ctx: EngineGameHostContext): Promise<void> {
      const assetsBase = `${resolveAssetsRootFromWasmBase(opts.wasmBaseUrl)}assets/`;
      loadedVatHero = await loadCookedVatAndHeroAsset(
        ctx.renderer,
        assetsBase,
        'horde-worm',
        true,
      ).catch(() => null);

      if (loadedVatHero) {
        ctx.renderer.registerVatCohort(
          2,
          0,
          loadedVatHero.vatGeometry,
          {
            name: 'SliceHuskVAT',
            color: 0xf43f5e,
            roughness: 0.45,
            metalness: 0.18,
            castShadow: true,
            receiveShadow: true,
          },
          loadedVatHero.vatBinding,
        );
        if (loadedVatHero.heroSource) {
          ctx.renderer.registerHeroArchetype({
            archetypeId: 0,
            source: loadedVatHero.heroSource,
            clips: loadedVatHero.heroClips,
            maxPoolSize: 32,
          });
        }
      }

      // Register crisp low-poly bullet-curtain geometry and Vault Door cohort preset
      ctx.renderer.registerCohortGeometry(0, bulletPreset.geometry);
      ctx.renderer.registerCohortMaterial(0, bulletPreset.material);
      ctx.renderer.registerCohortGeometry(1, doorPreset.geometry);
      ctx.renderer.registerCohortMaterial(1, doorPreset.material);
    },
    onInit(ctx: EngineGameHostContext): void {
      const cfgPtr =
        typeof ctx.sim.sim_config_ptr === 'function' ? ctx.sim.sim_config_ptr() : 0;
      if (cfgPtr > 0 && cfgPtr + WORLD_CONFIG_BYTES <= ctx.sim.memory.buffer.byteLength) {
        const dv = new DataView(ctx.sim.memory.buffer, cfgPtr, WORLD_CONFIG_BYTES);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.mode, GameWorldMode.Slice, true);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.flags, WORLD_FLAG_BUILTIN_PLAYER, true);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.bodyCapacity, 12_000, true);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.difficulty, pendingDifficulty >>> 0, true);
      }

      if (typeof ctx.sim.sim_nav_configure === 'function') {
        ctx.sim.sim_nav_configure(-32, -64, 1.0, 64, 96);
        ctx.sim.sim_nav_set_goal?.(0, 0, 12, 0);
        ctx.sim.sim_nav_set_avoidance?.(38, 4096, 1);
      }
    },
    afterStep(_dtSeconds: number, ctx: EngineGameHostContext): void {
      if (pendingDoorOpen && !doorOpenedSent) {
        doorOpenedSent = true;
        doorOpenStartTick = ctx.sim.sim_tick_count();
        sendSceneGroupDoorOpen(ctx.sim);
      }
      // Track acoustic occlusion directly from slice alarm voices behind vault_door
      const count = Math.min(256, ctx.sim.sim_audio_outbox_len() >>> 0);
      const ptr = ctx.sim.sim_audio_outbox_ptr() >>> 0;
      if (count > 0 && ptr > 0 && ptr + count * AUDIO_COMMAND_PACKET_BYTES <= ctx.sim.memory.buffer.byteLength) {
        const dv = new DataView(ctx.sim.memory.buffer, ptr, count * AUDIO_COMMAND_PACKET_BYTES);
        for (let i = 0; i < count; i++) {
          const off = i * AUDIO_COMMAND_PACKET_BYTES;
          const op = dv.getUint8(off + AUDIO_PACKET_BYTE_OFFSETS.opcode);
          if (op === AudioOpcode.PlayVoice || op === AudioOpcode.UpdateVoiceSpatial) {
            // Track any voice packets even before slice wasm lands
          }
        }
      }
    },
    readUiState(ctx: EngineGameHostContext, outSlots: Float32Array): void {
      if (outSlots.length < GAME_UI_SLOTS) return;
      outSlots[SLICE_UI_SLOTS.difficultyCode] = pendingDifficulty;
      outSlots[SLICE_UI_SLOTS.autoFire] = pendingAutoFire;
      outSlots[SLICE_UI_SLOTS.aimAssist] = pendingAimAssist;
      outSlots[SLICE_UI_SLOTS.demoDoorOpenFlag] = doorOpenedSent ? 1 : 0;
      outSlots[SLICE_UI_SLOTS.doorOpenTickCount] =
        doorOpenedSent ? Math.max(0, ctx.sim.sim_tick_count() - doorOpenStartTick) : 0;

      // Mirror fallback slice metadata cleanly if Wasm does not yet expose sim_slice_state_ptr
      const hasSliceWasm =
        typeof ctx.sim.sim_slice_state_ptr === 'function' &&
        ctx.sim.sim_slice_state_ptr() > 0 &&
        (() => {
          const ptr = ctx.sim.sim_slice_state_ptr!();
          if (ptr <= 0 || ptr + SLICE_STATE_HEADER_BYTES > ctx.sim.memory.buffer.byteLength) {
            return false;
          }
          const dv = new DataView(ctx.sim.memory.buffer, ptr, SLICE_STATE_HEADER_BYTES);
          return dv.getUint32(SLICE_STATE_HEADER_BYTE_OFFSETS.magic, true) === SLICE_STATE_MAGIC;
        })();

      if (!hasSliceWasm) {
        outSlots[SANDBOX_TAP_SLOTS.sliceMagicOk] = 0;
        outSlots[SANDBOX_TAP_SLOTS.sliceTick] = ctx.sim.sim_tick_count();
        outSlots[SANDBOX_TAP_SLOTS.slicePhase] = doorOpenedSent
          ? SlicePhase.Wave1Curtain
          : SlicePhase.Corridor;
        outSlots[SANDBOX_TAP_SLOTS.sliceHp] = 100;
        outSlots[SANDBOX_TAP_SLOTS.sliceHpMax] = 100;
        outSlots[SANDBOX_TAP_SLOTS.sliceDoorProgress] = doorOpenedSent ? 1 : 0;
        outSlots[SANDBOX_TAP_SLOTS.sliceFlags] = doorOpenedSent
          ? SLICE_FLAG_DOOR_OPEN
          : SLICE_FLAG_DOOR_OPENING;
        outSlots[SANDBOX_TAP_SLOTS.sliceBulletsAlive] = ctx.sim.sim_total_entity_count();
      }
      void GameEventKind;
    },
    dispose(): void {
      ctlChannel?.close();
      ctlChannel = null;
      loadedVatHero?.dispose();
      loadedVatHero = null;
      bulletPreset.geometry.dispose();
      doorPreset.geometry.dispose();
    },
  });
}
