import {
  GAME_UI_SLOTS,
  GameWorldMode,
  WORLD_CONFIG_BYTE_OFFSETS,
  WORLD_CONFIG_BYTES,
  WORLD_FLAG_BUILTIN_PLAYER,
} from '@gerry-engine/abi';
import { defineGame, shapes } from '@gerry-engine/gameplay';
import { createGameplayHost } from '@gerry-engine/gameplay/unstable';
import type { EngineGameHost, EngineGameHostContext } from '@gerry-engine/runtime';
import { AudioOutboxTap, wrapSandboxGameHost } from './sandbox-tap';
import {
  type LoadedCookedVatHero,
  loadCookedVatAndHeroAsset,
  resolveAssetsRootFromWasmBase,
} from './vat-loader';

export const HORDE_PILLARS: readonly { x: number; z: number; r: number; h: number }[] = [
  { x: -16, z: -12, r: 2.0, h: 4.5 },
  { x: 16, z: -12, r: 2.0, h: 4.5 },
  { x: -16, z: 12, r: 2.0, h: 4.5 },
  { x: 16, z: 12, r: 2.0, h: 4.5 },
  { x: 0, z: -26, r: 2.4, h: 5.0 },
  { x: 0, z: 26, r: 2.4, h: 5.0 },
];

export const HORDE_UI_SLOTS = {
  vatLoaded: 0,
  heroLoaded: 1,
  vatClipCount: 2,
  heroClipCount: 3,
  navConfigured: 4,
} as const;

export function createHordeGameDefinition(seed = 2026) {
  return defineGame(
    {
      actions: {
        pulse: { keys: ['KeyQ'] },
        retarget: { keys: ['KeyR'] },
      },
      shapes: {
        swarmUnit: shapes.capsule(0.55, 0.25, {
          material: {
            color: 0x38bdf8,
            roughness: 0.45,
            metalness: 0.15,
          },
        }),
        beacon: shapes.light({
          material: {
            color: 0xf59e0b,
            emissive: 0xf59e0b,
            emissiveIntensity: 1.8,
          },
        }),
      },
      ui: {
        vatLoaded: 0,
        heroLoaded: 1,
        vatClipCount: 2,
        heroClipCount: 3,
        navConfigured: 4,
      },
      world: {
        bodyCapacity: 40_000,
        lightCapacity: 128,
        builtinPlayer: true,
        stressDemo: false,
        seed,
        difficulty: 2,
      },
    },
    (g) => {
      // Static obstacle geometry synced to both Rapier/GCOL physics and flow-field nav stamps
      g.world.addStaticBox({ x: 0, y: -0.5, z: 0, hx: 96, hy: 0.5, hz: 96, absorption: 0.55 });
      for (const p of HORDE_PILLARS) {
        g.world.addStaticBox({ x: p.x, y: p.h, z: p.z, hx: p.r, hy: p.h, hz: p.r, absorption: 0.85 });
      }
      let goalFlip = false;
      g.behavior('hordeGoalDirector', {
        start() {
          g.camera.useBuiltinFps(true);
        },
        update() {
          if (g.input.pressed(g.actions.retarget)) {
            goalFlip = !goalFlip;
            g.audio.play3d(g.audio.builtin.ping, goalFlip ? 18 : -18, 1.5, 0);
          }
        },
      });
    },
  );
}

export function createHordeGameHost(opts: {
  readonly wasmBaseUrl?: string;
  readonly seed?: number;
  readonly onUiEvent?: (kind: number | string, payload?: unknown) => void;
}): EngineGameHost {
  const game = createHordeGameDefinition(opts.seed);
  const inner = createGameplayHost(game, { onUiEvent: opts.onUiEvent });
  const tap = new AudioOutboxTap();
  let loadedVatHero: LoadedCookedVatHero | null = null;
  let navConfiguredFlag = 0;

  return wrapSandboxGameHost(inner, {
    tap,
    async onBeforeInit(ctx: EngineGameHostContext): Promise<void> {
      const assetsBase = `${resolveAssetsRootFromWasmBase(opts.wasmBaseUrl)}assets/`;
      loadedVatHero = await loadCookedVatAndHeroAsset(
        ctx.renderer,
        assetsBase,
        'horde-worm',
        true,
      );

      // Register cooked VAT crowd cohorts on primary Wasm render buckets (`mesh 0..3`, `mat 0..1`)
      for (let m = 0; m < 4; m++) {
        ctx.renderer.registerVatCohort(
          m,
          0,
          loadedVatHero.vatGeometry,
          {
            name: `HordeWormVAT_m${m}`,
            color: m === 0 ? 0x38bdf8 : m === 1 ? 0x22d3ee : m === 2 ? 0xa78bfa : 0xf472b6,
            roughness: 0.42,
            metalness: 0.18,
            castShadow: true,
            receiveShadow: true,
          },
          loadedVatHero.vatBinding,
        );
      }

      if (loadedVatHero.heroSource) {
        ctx.renderer.registerHeroArchetype({
          archetypeId: 0,
          source: loadedVatHero.heroSource,
          clips: loadedVatHero.heroClips,
          maxPoolSize: 32,
          castShadow: true,
          receiveShadow: true,
        });
      }
    },
    onInit(ctx: EngineGameHostContext): void {
      const cfgPtr =
        typeof ctx.sim.sim_config_ptr === 'function' ? ctx.sim.sim_config_ptr() : 0;
      if (cfgPtr > 0 && cfgPtr + WORLD_CONFIG_BYTES <= ctx.sim.memory.buffer.byteLength) {
        const dv = new DataView(ctx.sim.memory.buffer, cfgPtr, WORLD_CONFIG_BYTES);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.mode, GameWorldMode.Horde, true);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.flags, WORLD_FLAG_BUILTIN_PLAYER, true);
        dv.setUint32(WORLD_CONFIG_BYTE_OFFSETS.bodyCapacity, 40_000, true);
      }

      // Configure deterministic flow field (`128x128 @ 1.0m`) + stamp circular obstacles
      if (typeof ctx.sim.sim_nav_configure === 'function') {
        ctx.sim.sim_nav_configure(-64, -64, 1.0, 128, 128);
        for (let i = 0; i < HORDE_PILLARS.length; i++) {
          const p = HORDE_PILLARS[i]!;
          ctx.sim.sim_nav_stamp_circle?.(i + 1, p.x, p.z, p.r + 0.5, 255);
        }
        ctx.sim.sim_nav_set_goal?.(0, 0, 0, 0);
        ctx.sim.sim_nav_set_avoidance?.(38, 4096, 1);
        navConfiguredFlag = 1;
      }
    },
    readUiState(_ctx: EngineGameHostContext, outSlots: Float32Array): void {
      if (outSlots.length < GAME_UI_SLOTS) return;
      outSlots[HORDE_UI_SLOTS.vatLoaded] = loadedVatHero ? 1 : 0;
      outSlots[HORDE_UI_SLOTS.heroLoaded] = loadedVatHero?.heroSource ? 1 : 0;
      outSlots[HORDE_UI_SLOTS.vatClipCount] = loadedVatHero?.metadata.clips.length ?? 0;
      outSlots[HORDE_UI_SLOTS.heroClipCount] = loadedVatHero?.heroClips.length ?? 0;
      outSlots[HORDE_UI_SLOTS.navConfigured] = navConfiguredFlag;
    },
    dispose(): void {
      loadedVatHero?.dispose();
      loadedVatHero = null;
    },
  });
}
