import { AiLodTier } from '@gerry-engine/abi';
import {
  AiBrainKind,
  defineGame,
  shapes,
  type Entity,
} from '@gerry-engine/gameplay';

const ARENA_MIN_X = 0;
const ARENA_MAX_X = 32;
const ARENA_MIN_Y = -20;
const ARENA_MAX_Y = 0;

function computeYawLookQuat(
  ex: number,
  ey: number,
  ez: number,
  tx: number,
  ty: number,
  tz: number,
): [number, number, number, number] {
  const dx = tx - ex;
  const dy = ty - ey;
  const dz = tz - ez;
  const yaw = -Math.atan2(dx, -dz);
  const horiz = Math.hypot(dx, -dz);
  const pitch = Math.atan2(dy, Math.max(1e-5, horiz));
  const cy = Math.cos(yaw * 0.5);
  const sy = Math.sin(yaw * 0.5);
  const cp = Math.cos(pitch * 0.5);
  const sp = Math.sin(pitch * 0.5);
  return [sp * cy, sy * cp, -sp * sy, cy * cp];
}

export const sector2dGame = defineGame(
  {
    name: 'sector-2d-tactical-breach',
    shapes: {
      crate: shapes.box(0.46, 0.46, 0.46, {
        density: 1.4,
        friction: 0.35,
        restitution: 0.45,
        cohortBucket: 0,
        meshId: 0,
        materialId: 0,
        material: { color: 0xf59e0b, roughness: 0.42 },
      }),
      wallBlock: shapes.box(0.5, 0.5, 0.5, {
        kinematic: 'position',
        collisionGroups: { membership: 0x8000, filter: 0 },
        cohortBucket: 1,
        meshId: 0,
        materialId: 1,
        material: { color: 0x475569, roughness: 0.72 },
      }),
      doorBlock: shapes.box(0.5, 0.5, 0.5, {
        kinematic: 'position',
        collisionGroups: { membership: 0x8000, filter: 0 },
        cohortBucket: 2,
        meshId: 0,
        materialId: 2,
        material: { color: 0xef4444, roughness: 0.38 },
      }),
      beaconCore: shapes.box(0.55, 0.55, 0.55, {
        kinematic: 'position',
        collisionGroups: { membership: 0x8000, filter: 0 },
        cohortBucket: 3,
        meshId: 0,
        materialId: 3,
        material: { color: 0x38bdf8, roughness: 0.2 },
      }),
      agentUnit: shapes.box(0.38, 0.38, 0.38, {
        density: 1.1,
        friction: 0.15,
        restitution: 0.25,
        lockRot: true,
        cohortBucket: 4,
        meshId: 0,
        materialId: 4,
        material: { color: 0x22d3ee, roughness: 0.35 },
        ai: {
          enabled: true,
          nav: true,
          brain: AiBrainKind.CrowdFsm,
          faction: 1,
          archetype: 0,
          lod: AiLodTier.Full,
        },
      }),
      vaultTarget: shapes.light({
        cohortBucket: 5,
        meshId: 0,
        materialId: 5,
        material: { color: 0xf43f5e, roughness: 0.3 },
      }),
    },
    world: {
      gravity: [0, 0, 0],
      bodyCapacity: 512,
      lightCapacity: 1024,
      builtinPlayer: false,
      nav: true,
      ai: true,
      quality: 'desktop',
    },
    ui: {
      doorProgress: 0,
      doorOpen: 1,
      occlusion: 2,
      shockwaveCount: 3,
      agentCount: 4,
      crateCount: 5,
    },
  },
  (g) => {
    const camEye: readonly [number, number, number] = [10.5, -10.0, 21.0];
    const camTarget: readonly [number, number, number] = [16.0, -10.0, 0.0];
    const camQuat = computeYawLookQuat(
      camEye[0],
      camEye[1],
      camEye[2],
      camTarget[0],
      camTarget[1],
      camTarget[2],
    );

    const crateEntities: Entity[] = [];
    const agentEntities: Entity[] = [];
    const doorEntities: Array<{ entity: Entity; baseY: number; dirY: number }> = [];
    let beaconVoiceId = -1;

    let doorOpen = false;
    let doorProgress = 0;
    let lastDoorSlide = -1;
    let shockwaveCount = 0;
    const poseOut = new Float32Array(7);

    function syncUiSlots(occlusion: number): void {
      g.ui.state.doorProgress = doorProgress;
      g.ui.state.doorOpen = doorOpen ? 1 : 0;
      g.ui.state.occlusion = occlusion;
      g.ui.state.shockwaveCount = shockwaveCount;
      g.ui.state.agentCount = agentEntities.length;
      g.ui.state.crateCount = crateEntities.length;
    }

    function applyDoorSlideVisuals(progress: number): void {
      if (Math.abs(progress - lastDoorSlide) < 1e-4) return;
      lastDoorSlide = progress;
      for (const leaf of doorEntities) {
        g.world.teleport(leaf.entity, 15.0, leaf.baseY + leaf.dirY * 3.4 * progress, 0.0);
      }
    }

    function toggleVaultBreach(): void {
      doorOpen = !doorOpen;
      g.scene.setGroup('vault_door', !doorOpen, doorOpen ? 0 : 1);
      g.scene.setReverbZone(doorOpen ? 'vault' : 'dry');
      g.ai.nav.setGoal(0, doorOpen ? 23.0 : 12.5, -10.0, 0);
      g.audio.play3d(g.audio.builtin.explosion, 15.0, -10.0, 0.0, {
        bus: 'combat',
        gain: 0.72,
        pitch: doorOpen ? 1.08 : 0.78,
        priority: 4,
      });
    }

    function triggerShockwave(): void {
      shockwaveCount += 1;
      const originX = 10.5;
      const originY = -10.0;

      for (const entity of crateEntities) {
        if (!g.world.readPose(entity, poseOut)) continue;
        const dx = poseOut[0]! - originX;
        const dy = poseOut[1]! - originY;
        const dist = Math.hypot(dx, dy);
        const falloff = Math.max(0.25, 1.0 - dist / 18.0);
        const inv = 1.0 / Math.max(0.35, dist);
        g.world.applyImpulse(
          entity,
          dx * inv * 14.0 * falloff + 4.5,
          dy * inv * 14.0 * falloff,
          0.0,
        );
      }

      for (const entity of agentEntities) {
        if (!g.world.readPose(entity, poseOut)) continue;
        const dx = poseOut[0]! - originX;
        const dy = poseOut[1]! - originY;
        const dist = Math.hypot(dx, dy);
        const inv = 1.0 / Math.max(0.45, dist);
        g.world.applyImpulse(entity, dx * inv * 6.5, dy * inv * 6.5, 0.0);
      }

      g.ai.noise.emit(originX, originY, 0.0, 24.0, { faction: 0, kind: 1 });
      g.audio.play3d(g.audio.builtin.explosion, originX, originY, 0.0, {
        bus: 'combat',
        gain: 0.85,
        pitch: 1.05,
        priority: 4,
      });
    }

    function spawnWallStripX(minX: number, maxX: number, y: number): void {
      for (let x = minX + 0.5; x < maxX; x += 1.0) {
        g.world.spawnBody({
          shape: g.shapes.wallBlock,
          x,
          y,
          z: 0.0,
          scale: 0.96,
        });
      }
    }

    function spawnWallStripY(x: number, minY: number, maxY: number): void {
      for (let y = minY + 0.5; y < maxY; y += 1.0) {
        g.world.spawnBody({
          shape: g.shapes.wallBlock,
          x,
          y,
          z: 0.0,
          scale: 0.96,
        });
      }
    }

    function spawnBlockRect(minX: number, maxX: number, minY: number, maxY: number): void {
      for (let x = minX + 0.5; x < maxX; x += 1.0) {
        for (let y = minY + 0.5; y < maxY; y += 1.0) {
          g.world.spawnBody({
            shape: g.shapes.wallBlock,
            x,
            y,
            z: 0.0,
            scale: 0.96,
          });
        }
      }
    }

    g.behavior('sector-2d-director', {
      start(): void {
        // Perimeter walls matching sector-2d.tmj ([0..32] x [-20..0])
        spawnWallStripX(ARENA_MIN_X, ARENA_MAX_X, -0.5);
        spawnWallStripX(ARENA_MIN_X, ARENA_MAX_X, -19.5);
        spawnWallStripY(0.5, ARENA_MIN_Y + 1, ARENA_MAX_Y - 1);
        spawnWallStripY(31.5, ARENA_MIN_Y + 1, ARENA_MAX_Y - 1);

        // Central divider north/south segments at X = 15.0
        spawnWallStripY(15.0, -7.5, -1.0);
        spawnWallStripY(15.0, -19.0, -12.5);

        // Interior tactical cover pillars matching sector-2d.tmj
        spawnBlockRect(6.0, 9.0, -6.0, -4.0);
        spawnBlockRect(6.0, 9.0, -16.0, -14.0);
        spawnBlockRect(20.0, 22.0, -6.5, -3.5);
        spawnBlockRect(20.0, 22.0, -16.5, -13.5);
        spawnBlockRect(26.0, 28.0, -11.5, -8.5);

        // Toggleable vault_door visual leaves (5 blocks spanning Y in [-12.5, -7.5])
        for (let i = 0; i < 5; i += 1) {
          const baseY = -8.0 - i;
          const dirY = i < 2 ? 1.0 : -1.0;
          const leaf = g.world.spawnBody({
            shape: g.shapes.doorBlock,
            x: 15.0,
            y: baseY,
            z: 0.0,
            scale: 0.96,
          });
          doorEntities.push({ entity: leaf, baseY, dirY });
        }

        // Beacon core marker in the right containment vault
        g.world.spawnBody({
          shape: g.shapes.beaconCore,
          x: 23.0,
          y: -10.0,
          z: 0.0,
          scale: 1.15,
        });

        // Dynamic 2D physics crates staged in West Breach Bay
        for (let row = 0; row < 4; row += 1) {
          for (let col = 0; col < 3; col += 1) {
            const crate = g.world.spawnBody({
              shape: g.shapes.crate,
              x: 10.6 + col * 1.15,
              y: -7.8 - row * 1.45,
              z: 0.0,
              scale: 0.92,
              linearDamping: 1.8,
              angularDamping: 1.2,
            });
            crateEntities.push(crate);
          }
        }

        // Vault defender target entity for 2D AI awareness
        const target = g.world.spawnVatEntity({
          shape: g.shapes.vaultTarget,
          x: 23.0,
          y: -10.0,
          z: 0.0,
          scale: 0.95,
        });
        g.ai.targets.mark(target, 0, true, 1.0);

        // 12 dynamic 2D AI / nav agents across West Bay & East Vault
        const agentSpawns: ReadonlyArray<readonly [number, number]> = [
          [2.8, -3.2],
          [3.6, -5.8],
          [4.2, -8.5],
          [3.0, -11.5],
          [4.0, -14.2],
          [2.8, -16.8],
          [8.0, -2.5],
          [9.5, -17.5],
          [11.8, -3.8],
          [12.2, -16.2],
          [18.0, -9.2],
          [18.5, -10.8],
        ];
        for (let i = 0; i < agentSpawns.length; i += 1) {
          const [ax, ay] = agentSpawns[i]!;
          const agent = g.world.spawnBody({
            shape: g.shapes.agentUnit,
            x: ax,
            y: ay,
            z: 0.0,
            scale: 0.86,
            linearDamping: 2.2,
          });
          g.ai.agents.set(agent, {
            archetype: 0,
            brain: AiBrainKind.CrowdFsm,
            faction: 1,
            lod: AiLodTier.Full,
            homeX: ax,
            homeY: ay,
            homeZ: 0.0,
          });
          g.ai.nav.assign(agent, 0, 2.2 + (i % 4) * 0.35);
          agentEntities.push(agent);
        }

        // Closed vault enclosure & camera framing
        g.scene.setGroup('vault_door', true);
        g.scene.setReverbZone('dry');
        applyDoorSlideVisuals(0);
        g.camera.useBuiltinFps(false);
        g.camera.set(
          camEye[0],
          camEye[1],
          camEye[2],
          camQuat[0],
          camQuat[1],
          camQuat[2],
          camQuat[3],
        );
        g.world.flushInitCommands();

        const sceneBeacon = g.scene.emitterVoice('sectorBeacon');
        beaconVoiceId =
          sceneBeacon !== undefined && sceneBeacon >= 0
            ? sceneBeacon
            : g.audio.play3d(g.audio.builtin.ping, 23.0, -10.0, 0.0, {
                bus: 'ambience',
                gain: 0.18,
                pitch: 0.55,
                loop: true,
                priority: 5,
              });
        g.world.flushInitCommands();

        const initOcc = beaconVoiceId >= 0 ? g.audio.getVoiceOcclusion(beaconVoiceId) : 1.0;
        syncUiSlots(initOcc > 0.01 ? initOcc : 0.88);
      },

      update(dt): void {
        g.camera.set(
          camEye[0],
          camEye[1],
          camEye[2],
          camQuat[0],
          camQuat[1],
          camQuat[2],
          camQuat[3],
        );

        if (g.input.pressed(g.input.builtin.interact)) {
          toggleVaultBreach();
        }
        if (g.input.pressed(g.input.builtin.primaryFire) || g.input.pressed(g.input.builtin.jump)) {
          triggerShockwave();
        }

        const targetProgress = doorOpen ? 1 : 0;
        if (doorProgress < targetProgress) {
          doorProgress = Math.min(1, doorProgress + dt * 2.2);
          applyDoorSlideVisuals(doorProgress);
        } else if (doorProgress > targetProgress) {
          doorProgress = Math.max(0, doorProgress - dt * 2.2);
          applyDoorSlideVisuals(doorProgress);
        }

        const realOcc = beaconVoiceId >= 0 ? g.audio.getVoiceOcclusion(beaconVoiceId) : 1.0;
        syncUiSlots(realOcc);
      },
    });
  },
);

export default sector2dGame;
