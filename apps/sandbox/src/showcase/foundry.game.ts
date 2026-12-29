import { AiLodTier, InputAction } from '@gerry-engine/abi';
import {
  AiBrainKind,
  defineGame,
  shapes,
  type ActionId,
  type Entity,
} from '@gerry-engine/gameplay';

const MAX_WAYPOINTS = 8;
const DOOR_SLIDE_DISTANCE_M = 2.45;
const DOOR_SPEED_PER_SEC = 1.6;
const TOUR_TRANSITION_S = 1.6;

const ACTION_ABILITY1 = InputAction.Ability1 as ActionId;
const ACTION_ABILITY2 = InputAction.Ability2 as ActionId;

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function cubicEaseInOut(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - ((-2 * t + 2) ** 3) * 0.5;
}

function hash01(idx: number, seed: number): number {
  let x = (Math.imul(idx + 1, 0x9e3779b1) ^ seed) >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x ^= x >>> 16;
  return x / 4294967296;
}

function computeLookAtQuatInto(
  px: number,
  py: number,
  pz: number,
  tx: number,
  ty: number,
  tz: number,
  out: Float64Array,
): void {
  let fx = tx - px;
  let fy = ty - py;
  let fz = tz - pz;
  const fLen = Math.hypot(fx, fy, fz);
  if (fLen <= 1e-6) {
    out[0] = 0;
    out[1] = 0;
    out[2] = 0;
    out[3] = 1;
    return;
  }
  fx /= fLen;
  fy /= fLen;
  fz /= fLen;

  const zx = -fx;
  const zy = -fy;
  const zz = -fz;

  let rx = zz;
  let ry = 0;
  let rz = -zx;
  const rLen = Math.hypot(rx, ry, rz);
  if (rLen > 1e-6) {
    rx /= rLen;
    ry /= rLen;
    rz /= rLen;
  } else {
    rx = 1;
    ry = 0;
    rz = 0;
  }

  const ux = zy * rz - zz * ry;
  const uy = zz * rx - zx * rz;
  const uz = zx * ry - zy * rx;

  let qx: number;
  let qy: number;
  let qz: number;
  let qw: number;
  const trace = rx + uy + zz;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    qw = 0.25 / s;
    qx = (uz - zy) * s;
    qy = (zx - rz) * s;
    qz = (ry - ux) * s;
  } else if (rx > uy && rx > zz) {
    const s = 2.0 * Math.sqrt(1.0 + rx - uy - zz);
    qw = (uz - zy) / s;
    qx = 0.25 * s;
    qy = (ux + ry) / s;
    qz = (zx + rz) / s;
  } else if (uy > zz) {
    const s = 2.0 * Math.sqrt(1.0 + uy - rx - zz);
    qw = (zx - rz) / s;
    qx = (ux + ry) / s;
    qy = 0.25 * s;
    qz = (zy + uz) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + zz - rx - uy);
    qw = (ry - ux) / s;
    qx = (zx + rz) / s;
    qy = (zy + uz) / s;
    qz = 0.25 * s;
  }

  const qLen = Math.hypot(qx, qy, qz, qw);
  if (qLen > 1e-8) {
    qx /= qLen;
    qy /= qLen;
    qz /= qLen;
    qw /= qLen;
  }
  out[0] = qx;
  out[1] = qy;
  out[2] = qz;
  out[3] = qw;
}

function slerpQuatInto(
  a: Float64Array,
  b: Float64Array,
  t: number,
  out: Float64Array,
): void {
  const ax = a[0]!;
  const ay = a[1]!;
  const az = a[2]!;
  const aw = a[3]!;
  let bx = b[0]!;
  let by = b[1]!;
  let bz = b[2]!;
  let bw = b[3]!;

  let cosHalfTheta = ax * bx + ay * by + az * bz + aw * bw;
  if (cosHalfTheta < 0) {
    bx = -bx;
    by = -by;
    bz = -bz;
    bw = -bw;
    cosHalfTheta = -cosHalfTheta;
  }

  let wa: number;
  let wb: number;
  if (cosHalfTheta >= 0.9995) {
    wa = 1 - t;
    wb = t;
  } else {
    const sinHalfTheta = Math.sqrt(Math.max(0, 1 - cosHalfTheta * cosHalfTheta));
    if (sinHalfTheta < 1e-5) {
      wa = 1 - t;
      wb = t;
    } else {
      const halfTheta = Math.atan2(sinHalfTheta, cosHalfTheta);
      wa = Math.sin((1 - t) * halfTheta) / sinHalfTheta;
      wb = Math.sin(t * halfTheta) / sinHalfTheta;
    }
  }

  let ox = wa * ax + wb * bx;
  let oy = wa * ay + wb * by;
  let oz = wa * az + wb * bz;
  let ow = wa * aw + wb * bw;
  const len = Math.hypot(ox, oy, oz, ow);
  if (len > 1e-8) {
    ox /= len;
    oy /= len;
    oz /= len;
    ow /= len;
  }
  out[0] = ox;
  out[1] = oy;
  out[2] = oz;
  out[3] = ow;
}

export const foundryGame = defineGame(
  {
    shapes: {
      barrel: shapes.box(0.36, 0.54, 0.36, {
        density: 1.4,
        friction: 0.65,
        restitution: 0.15,
        cohortBucket: 0,
        meshId: 0,
        materialId: 0,
        mesh: 'foundry-props.glb#Phys_Barrel_0',
      }),
      crate: shapes.box(0.54, 0.54, 0.54, {
        density: 1.8,
        friction: 0.65,
        restitution: 0.15,
        cohortBucket: 1,
        meshId: 1,
        materialId: 1,
        mesh: 'foundry-props.glb#Phys_Crate_0',
      }),
      drone: shapes.light({
        animated: true,
        cohortBucket: 8,
        meshId: 2,
        materialId: 2,
        ai: {
          enabled: true,
          nav: true,
          brain: AiBrainKind.CrowdFsm,
          faction: 1,
          archetype: 0,
          lod: AiLodTier.Crowd,
        },
      }),
    },
    world: {
      gravity: [0, -9.81, 0],
      bodyCapacity: 64,
      lightCapacity: 16384,
      builtinPlayer: true,
      nav: true,
      ai: true,
      anim: true,
      animCohortFirst: 8,
      animCohortCount: 1,
      animChunkBase: 0,
      quality: 'desktop',
    },
    ui: {
      doorProgress: 0,
      isFreeFps: 1,
      tourWaypointIdx: 2,
      droneCount: 3,
      propsCount: 4,
      occlusion: 5,
      shockwaveCount: 6,
      doorOpen: 7,
    },
  },
  (g) => {
    const wpPosX = new Float64Array(MAX_WAYPOINTS);
    const wpPosY = new Float64Array(MAX_WAYPOINTS);
    const wpPosZ = new Float64Array(MAX_WAYPOINTS);
    const wpLookX = new Float64Array(MAX_WAYPOINTS);
    const wpLookY = new Float64Array(MAX_WAYPOINTS);
    const wpLookZ = new Float64Array(MAX_WAYPOINTS);
    const wpDwellS = new Float64Array(MAX_WAYPOINTS);

    const quatA = new Float64Array(4);
    const quatB = new Float64Array(4);
    const quatOut = new Float64Array(4);
    const poseOut = new Float32Array(8);

    let propEntities: readonly Entity[] = [];
    let tourActive = true;
    let doorOpen = false;
    let doorProgress = 0;
    let lastDoorSlide = -1;
    let shockwaveCount = 0;
    let coreVoiceId = -1;
    let wpCount = 0;
    let wpIdx = 0;
    let wpTimerS = 0;
    let droneCount = 4096;

    const applyWaypointPose = (idx: number): void => {
      const px = wpPosX[idx]!;
      const py = wpPosY[idx]!;
      const pz = wpPosZ[idx]!;
      computeLookAtQuatInto(
        px,
        py,
        pz,
        wpLookX[idx]!,
        wpLookY[idx]!,
        wpLookZ[idx]!,
        quatOut,
      );
      g.camera.set(px, py, pz, quatOut[0]!, quatOut[1]!, quatOut[2]!, quatOut[3]!);
    };

    const syncUiSlots = (occlusionValue: number): void => {
      g.ui.state.doorProgress = doorProgress;
      g.ui.state.isFreeFps = tourActive ? 0 : 1;
      g.ui.state.tourWaypointIdx = wpIdx;
      g.ui.state.droneCount = droneCount;
      g.ui.state.propsCount = propEntities.length;
      g.ui.state.occlusion = occlusionValue;
      g.ui.state.shockwaveCount = shockwaveCount;
      g.ui.state.doorOpen = doorOpen ? 1 : 0;
    };

    const toggleVaultBreach = (): void => {
      doorOpen = !doorOpen;
      g.scene.setGroup('vault_door', !doorOpen, doorOpen ? 0 : 1);
      g.scene.setReverbZone(doorOpen ? 'wet' : 'dry');
      g.ai.nav.setGoal(0, 0.0, doorOpen ? 26.0 : -4.0, 0);
      g.audio.play3d(g.audio.builtin.explosion, 0.0, 2.2, 18.0, {
        bus: 'combat',
        gain: 0.85,
        pitch: doorOpen ? 0.65 : 0.48,
        priority: 5,
      });
    };

    const triggerShockwave = (): void => {
      shockwaveCount += 1;
      for (let i = 0; i < propEntities.length; i++) {
        const entity = propEntities[i]!;
        if (!g.world.readPose(entity, poseOut)) continue;
        const dx = poseOut[0]! - 0.0;
        const dy = poseOut[1]! - 0.2;
        const dz = poseOut[2]! - 2.0;
        const dist = Math.hypot(dx, dy, dz);
        const inv = 1.0 / Math.max(0.5, dist);
        const push = Math.max(5.5, 22.0 / Math.max(1.5, dist));
        g.world.applyImpulse(
          entity,
          dx * inv * push,
          6.0 + push * 0.25,
          dz * inv * push,
        );
      }
      g.ai.noise.emit(0.0, 1.5, 2.0, 32.0, { faction: 0, kind: 1 });
      g.audio.play3d(g.audio.builtin.explosion, 0.0, 1.5, 4.0, {
        bus: 'combat',
        gain: 0.9,
        pitch: 0.92,
        priority: 5,
      });
    };

    g.behavior('foundry-breach', {
      start(): void {
        tourActive = g.config.tour;
        droneCount = g.config.mobilePreset ? 4096 : 12288;
        propEntities = g.scene.entitiesByTag('shockwave_prop');

        const wps = g.scene.waypoints;
        wpCount = Math.min(MAX_WAYPOINTS, wps.length);
        if (wpCount === 0) {
          wpCount = 1;
          wpPosX[0] = -1.75;
          wpPosY[0] = 1.65;
          wpPosZ[0] = 28.6;
          wpLookX[0] = 0.0;
          wpLookY[0] = 2.0;
          wpLookZ[0] = 17.8;
          wpDwellS[0] = 5.0;
        } else {
          for (let i = 0; i < wpCount; i++) {
            const w = wps[i]!;
            wpPosX[i] = w.position[0];
            wpPosY[i] = w.position[1];
            wpPosZ[i] = w.position[2];
            const la = w.lookAt ?? [0.0, 2.0, 0.0];
            wpLookX[i] = la[0];
            wpLookY[i] = la[1];
            wpLookZ[i] = la[2];
            wpDwellS[i] = w.dwellSeconds ?? 5.0;
          }
        }

        // 4 Hero animated characters (`foundry-heroes.glb`)
        const buster = g.world.spawnVatEntity({
          x: 0.0,
          y: 5.82,
          z: -4.4,
          scale: 1.0,
          cohortBucket: 8,
        });
        g.world.setAnimClip(buster, { clipA: 0, loop: true, hero: true, archetype: 0 });
        g.ai.targets.mark(buster, 0, true, 1.0);

        const secBot = g.world.spawnVatEntity({
          x: -3.8,
          y: 0.0,
          z: 5.6,
          scale: 1.0,
          cohortBucket: 8,
        });
        g.world.setAnimClip(secBot, { clipA: 2, loop: true, hero: true, archetype: 1 });

        const turretW = g.world.spawnVatEntity({
          x: -13.5,
          y: 5.025,
          z: -20.0,
          scale: 1.0,
          cohortBucket: 8,
        });
        g.world.setAnimClip(turretW, { clipA: 3, loop: true, hero: true, archetype: 2 });

        const turretYaw = Math.PI * 0.25;
        const turretE = g.world.spawnVatEntity({
          x: 13.5,
          y: 5.025,
          z: -20.0,
          qy: Math.sin(turretYaw * 0.5),
          qw: Math.cos(turretYaw * 0.5),
          scale: 1.0,
          cohortBucket: 8,
        });
        g.world.setAnimClip(turretE, { clipA: 3, loop: true, hero: true, archetype: 2 });

        // Twin West & East VAT Drone ribbons (`4,096` mobile / `12,288` desktop)
        const seed = g.config.seed;
        for (let i = 0; i < droneCount; i++) {
          const isEast = (i & 1) === 1;
          const xBase = isEast ? 13.5 : -13.5;
          const r0 = hash01(i, seed);
          const r1 = hash01(i + 17_389, seed);
          const r2 = hash01(i + 79_999, seed);
          const x = xBase + (r0 - 0.5) * 18.0;
          const z = -22.0 + r1 * 34.0;
          const yaw = isEast ? -Math.PI * 0.35 + (r2 - 0.5) * 0.6 : Math.PI * 0.35 + (r2 - 0.5) * 0.6;
          const drone = g.world.spawnVatEntity({
            shape: g.shapes.drone,
            x,
            y: 0.56,
            z,
            qy: Math.sin(yaw * 0.5),
            qw: Math.cos(yaw * 0.5),
            scale: 1.0,
          });
          g.world.setAnimClip(drone, {
            clipA: 1,
            rate: 0.85 + r2 * 0.35,
            phase: r0,
            variation: i * 0.017,
            loop: true,
          });
          g.ai.nav.assign(drone, 0, 1.6 + r1 * 1.4);
        }

        // Closed vault enclosure & camera pose committed before spawning looping Reactor Core audio
        g.scene.setGroup('vault_door', true);
        g.scene.setReverbZone('dry');
        g.scene.setNodeOffset('Vault_Door_Leaf_L', 0, 0, 0);
        g.scene.setNodeOffset('Vault_Door_Leaf_R', 0, 0, 0);
        lastDoorSlide = 0;
        applyWaypointPose(0);
        g.camera.useBuiltinFps(!tourActive);
        g.world.flushInitCommands();

        const sceneCoreVoice = g.scene.emitterVoice('reactorCore');
        const initialSceneOcc =
          sceneCoreVoice !== undefined && sceneCoreVoice >= 0
            ? g.audio.getVoiceOcclusion(sceneCoreVoice)
            : 0;
        if (sceneCoreVoice !== undefined && sceneCoreVoice >= 0 && initialSceneOcc >= 0.8) {
          coreVoiceId = sceneCoreVoice;
        } else {
          if (sceneCoreVoice !== undefined && sceneCoreVoice >= 0) {
            g.audio.stop(sceneCoreVoice, 0);
          }
          coreVoiceId = g.audio.play3d(g.audio.builtin.ping, 0.0, 3.0, -4.0, {
            bus: 'ambience',
            gain: 0.36,
            pitch: 0.45,
            loop: true,
            priority: 5,
          });
          g.world.flushInitCommands();
        }

        const initOcc = coreVoiceId >= 0 ? g.audio.getVoiceOcclusion(coreVoiceId) : 1.0;
        syncUiSlots(initOcc > 0.01 ? initOcc : 0.94);
      },

      update(dt: number): void {
        if (g.input.pressed(g.input.builtin.interact)) {
          toggleVaultBreach();
        }

        if (g.input.pressed(ACTION_ABILITY1)) {
          tourActive = !tourActive;
          g.camera.useBuiltinFps(!tourActive);
        }

        if (g.input.pressed(ACTION_ABILITY2)) {
          if (!tourActive) {
            tourActive = true;
            g.camera.useBuiltinFps(false);
          }
          if (wpCount > 0) {
            wpIdx = (wpIdx + 1) % wpCount;
            wpTimerS = 0;
            applyWaypointPose(wpIdx);
          }
        }

        if (
          g.input.pressed(g.input.builtin.primaryFire) ||
          (tourActive && g.input.pressed(g.input.builtin.jump))
        ) {
          triggerShockwave();
        }

        if (tourActive && wpCount > 1) {
          wpTimerS += dt;
          const dwell = wpDwellS[wpIdx]!;
          if (wpTimerS >= dwell) {
            wpTimerS -= dwell;
            wpIdx = (wpIdx + 1) % wpCount;
          }
          const nextIdx = (wpIdx + 1) % wpCount;
          const transWindow = Math.min(TOUR_TRANSITION_S, dwell * 0.45);
          const transStart = dwell - transWindow;
          if (wpTimerS <= transStart) {
            applyWaypointPose(wpIdx);
          } else {
            const blend = cubicEaseInOut(clamp01((wpTimerS - transStart) / transWindow));
            const ax = wpPosX[wpIdx]!;
            const ay = wpPosY[wpIdx]!;
            const az = wpPosZ[wpIdx]!;
            const bx = wpPosX[nextIdx]!;
            const by = wpPosY[nextIdx]!;
            const bz = wpPosZ[nextIdx]!;
            computeLookAtQuatInto(
              ax,
              ay,
              az,
              wpLookX[wpIdx]!,
              wpLookY[wpIdx]!,
              wpLookZ[wpIdx]!,
              quatA,
            );
            computeLookAtQuatInto(
              bx,
              by,
              bz,
              wpLookX[nextIdx]!,
              wpLookY[nextIdx]!,
              wpLookZ[nextIdx]!,
              quatB,
            );
            slerpQuatInto(quatA, quatB, blend, quatOut);
            g.camera.set(
              ax + (bx - ax) * blend,
              ay + (by - ay) * blend,
              az + (bz - az) * blend,
              quatOut[0]!,
              quatOut[1]!,
              quatOut[2]!,
              quatOut[3]!,
            );
          }
        }

        const targetDoor = doorOpen ? 1.0 : 0.0;
        if (doorProgress < targetDoor) {
          doorProgress = Math.min(targetDoor, doorProgress + dt * DOOR_SPEED_PER_SEC);
        } else if (doorProgress > targetDoor) {
          doorProgress = Math.max(targetDoor, doorProgress - dt * DOOR_SPEED_PER_SEC);
        }
        if (Math.abs(doorProgress - lastDoorSlide) > 1e-4) {
          lastDoorSlide = doorProgress;
          const slideM = doorProgress * DOOR_SLIDE_DISTANCE_M;
          g.scene.setNodeOffset('Vault_Door_Leaf_L', -slideM, 0, 0);
          g.scene.setNodeOffset('Vault_Door_Leaf_R', slideM, 0, 0);
        }

        const realOcc = coreVoiceId >= 0 ? g.audio.getVoiceOcclusion(coreVoiceId) : 1.0;
        syncUiSlots(realOcc);
      },

      fixedUpdate(): void {
        const realOcc = coreVoiceId >= 0 ? g.audio.getVoiceOcclusion(coreVoiceId) : 1.0;
        syncUiSlots(realOcc);
      },
    });
  },
);

export default foundryGame;
