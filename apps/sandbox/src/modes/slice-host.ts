import * as THREE from 'three';
import {
  COHORT_ARCHETYPE_BYTE_OFFSETS,
  COHORT_ARCHETYPE_BYTES,
  GAME_COMMAND_BUFFER_BYTE_OFFSETS,
  GAME_COMMAND_BYTE_OFFSETS,
  GAME_COMMAND_BYTES,
  GAME_UI_SLOTS,
  GERRY_ABI_VERSION,
  GameEventKind,
  GameOpcode,
  GameWorldMode,
  SLICE_FLAG_DOOR_OPEN,
  SLICE_FLAG_DOOR_OPENING,
  SLICE_STATE_HEADER_BYTE_OFFSETS,
  SLICE_STATE_HEADER_BYTES,
  SLICE_STATE_MAGIC,
  SlicePhase,
  WORLD_BUILD_TABLES_BYTE_OFFSETS,
  WORLD_BUILD_TABLES_BYTES,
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

export const SLICE_BUCKET_DOOR = 25;
export const SLICE_BUCKET_ENEMY = 26;
export const SLICE_BUCKET_TURRET = 27;
export const SLICE_BUCKET_BOSS = 28;
export const SLICE_BUCKET_PICKUP = 29;
export const SLICE_BUCKET_BULLET = 30;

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
  let doorOpenedSent = false;
  let doorOpenStartTick = 0;
  let pendingDifficulty = opts.difficultyCode ?? 1;
  let pendingAutoFire = 0;
  let pendingAimAssist = 0;
  let pendingDoorOpen = false;
  let ctlChannel: BroadcastChannel | null = null;

  const bulletPreset = createLowPolyBulletPreset(0.16, 0x38bdf8, 1.7);
  const doorPreset = createDynamicDoorCohortPreset(1.2, 3.4, 3.0);
  const enemyGeom = new THREE.CapsuleGeometry(0.45, 0.7, 4, 8);
  const turretGeom = new THREE.CylinderGeometry(0.45, 0.55, 1.0, 10);
  const bossGeom = new THREE.BoxGeometry(1.4, 1.8, 1.4);
  const pickupGeom = new THREE.OctahedronGeometry(0.55, 0);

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

  const sendSliceBreachDoor = (sim: SimWasmExports): void => {
    const cmdPtr = typeof sim.sim_cmd_ptr === 'function' ? sim.sim_cmd_ptr() >>> 0 : 0;
    if (cmdPtr === 0 || cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + GAME_COMMAND_BYTES > sim.memory.buffer.byteLength) {
      return;
    }
    const u32 = new Uint32Array(sim.memory.buffer, cmdPtr, 16);
    const cap = u32[GAME_COMMAND_BUFFER_BYTE_OFFSETS.capacity >>> 2] ?? 0;
    const count = u32[GAME_COMMAND_BUFFER_BYTE_OFFSETS.count >>> 2] ?? 0;
    if (cap === 0 || count >= cap) return;
    const slotOff = cmdPtr + GAME_COMMAND_BUFFER_BYTE_OFFSETS.slots + count * GAME_COMMAND_BYTES;
    if (slotOff + GAME_COMMAND_BYTES > sim.memory.buffer.byteLength) return;
    new Uint8Array(sim.memory.buffer, slotOff, GAME_COMMAND_BYTES).fill(0);
    new DataView(sim.memory.buffer, slotOff, GAME_COMMAND_BYTES).setUint8(
      GAME_COMMAND_BYTE_OFFSETS.opcode,
      GameOpcode.SliceBreachDoor,
    );
    u32[GAME_COMMAND_BUFFER_BYTE_OFFSETS.count >>> 2] = count + 1;
  };

  return wrapSandboxGameHost(inner, {
    tap,
    onBeforeInit(ctx: EngineGameHostContext): void {
      const cfgPtr =
        typeof ctx.sim.sim_config_ptr === 'function' ? ctx.sim.sim_config_ptr() >>> 0 : 0;
      if (cfgPtr > 0 && cfgPtr + WORLD_CONFIG_BYTES <= ctx.sim.memory.buffer.byteLength) {
        const dv = new DataView(ctx.sim.memory.buffer, cfgPtr, WORLD_CONFIG_BYTES);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.mode, GameWorldMode.Slice, true);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.flags, WORLD_FLAG_BUILTIN_PLAYER, true);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.bodyCapacity, 12_000, true);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.cohortCount, 31, true);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.seed, (opts.seed ?? 1337) >>> 0, true);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.difficulty, pendingDifficulty >>> 0, true);
      }

      const tblPtr =
        typeof ctx.sim.sim_build_tables_ptr === 'function'
          ? ctx.sim.sim_build_tables_ptr() >>> 0
          : 0;
      if (tblPtr > 0 && tblPtr + WORLD_BUILD_TABLES_BYTES <= ctx.sim.memory.buffer.byteLength) {
        const dv = new DataView(ctx.sim.memory.buffer, tblPtr, WORLD_BUILD_TABLES_BYTES);
        for (const bucket of [
          SLICE_BUCKET_DOOR,
          SLICE_BUCKET_ENEMY,
          SLICE_BUCKET_TURRET,
          SLICE_BUCKET_BOSS,
          SLICE_BUCKET_PICKUP,
          SLICE_BUCKET_BULLET,
        ]) {
          const cOff = WORLD_BUILD_TABLES_BYTE_OFFSETS.cohorts + bucket * COHORT_ARCHETYPE_BYTES;
          dv.setUint32(cOff + COHORT_ARCHETYPE_BYTE_OFFSETS.meshId, bucket, true);
          dv.setUint32(cOff + COHORT_ARCHETYPE_BYTE_OFFSETS.materialId, bucket, true);
          dv.setUint32(cOff + COHORT_ARCHETYPE_BYTE_OFFSETS.flags, 0, true);
        }
      }

      // Bind dedicated non-overlapping geometries/materials for all Slice buckets (25..30)
      ctx.renderer.registerCohortGeometry(SLICE_BUCKET_DOOR, doorPreset.geometry);
      ctx.renderer.registerCohortMaterial(SLICE_BUCKET_DOOR, doorPreset.material);

      ctx.renderer.registerCohortGeometry(SLICE_BUCKET_ENEMY, enemyGeom);
      ctx.renderer.registerCohortMaterial(SLICE_BUCKET_ENEMY, {
        name: 'SliceHuskPBR',
        color: 0xf43f5e,
        roughness: 0.48,
        metalness: 0.2,
      });

      ctx.renderer.registerCohortGeometry(SLICE_BUCKET_TURRET, turretGeom);
      ctx.renderer.registerCohortMaterial(SLICE_BUCKET_TURRET, {
        name: 'SliceTurretPBR',
        color: 0xf59e0b,
        roughness: 0.35,
        metalness: 0.75,
      });

      ctx.renderer.registerCohortGeometry(SLICE_BUCKET_BOSS, bossGeom);
      ctx.renderer.registerCohortMaterial(SLICE_BUCKET_BOSS, {
        name: 'SliceBossWardenPBR',
        color: 0xc084fc,
        emissive: 0xa855f7,
        emissiveIntensity: 0.85,
        roughness: 0.3,
        metalness: 0.8,
      });

      ctx.renderer.registerCohortGeometry(SLICE_BUCKET_PICKUP, pickupGeom);
      ctx.renderer.registerCohortMaterial(SLICE_BUCKET_PICKUP, {
        name: 'SlicePickupPBR',
        color: 0x34d399,
        emissive: 0x10b981,
        emissiveIntensity: 1.2,
        roughness: 0.3,
        metalness: 0.25,
      });

      ctx.renderer.registerCohortGeometry(SLICE_BUCKET_BULLET, bulletPreset.geometry);
      ctx.renderer.registerCohortMaterial(SLICE_BUCKET_BULLET, bulletPreset.material);
    },
    beforeStep(_dtSeconds: number, ctx: EngineGameHostContext): void {
      if (pendingDoorOpen && !doorOpenedSent) {
        doorOpenedSent = true;
        doorOpenStartTick = ctx.sim.sim_tick_count();
        sendSliceBreachDoor(ctx.sim);
      }
    },
    afterStep(_dtSeconds: number, _ctx: EngineGameHostContext): void {},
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
      bulletPreset.geometry.dispose();
      doorPreset.geometry.dispose();
      enemyGeom.dispose();
      turretGeom.dispose();
      bossGeom.dispose();
      pickupGeom.dispose();
    },
  });
}
