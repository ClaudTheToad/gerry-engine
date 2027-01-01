import {
  AI_AGENT_FLAG_ALERTS_SQUAD,
  AI_AGENT_FLAG_NAV,
  AI_AGENT_FLAG_TARGETABLE,
  AI_AGENT_FLAG_USES_ATTACK_TOKENS,
  AiLodTier,
  PQ_FLAG_DYNAMIC_ONLY,
  PQ_FLAG_SOLID,
} from '@gerry-engine/abi';
import { computeDopplerPitch, createDefaultDopplerSettings } from '@gerry-engine/audio';
import {
  AiBrainKind,
  NONE_ENTITY,
  defineGame,
  type AiRole,
  type Entity,
  type RayHit,
} from '@gerry-engine/gameplay';
import { SECTOR2D_MANIFEST } from './sector2d.manifest';

const ARENA_MIN_X = 0;
const ARENA_MAX_X = 32;
const ARENA_MIN_Y = -20;
const ARENA_MAX_Y = 0;

const TOKEN_CYCLE: readonly number[] = [3, 4, 5, 6, 7, 8, 1, 2];
const BREACHER_ROLES: readonly AiRole[] = ['vanguard', 'flanker', 'suppressor', 'scout'];
const DEFENDER_ROLES: readonly AiRole[] = ['guard', 'suppressor', 'guard', 'flanker'];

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

export const sector2dGame = defineGame(SECTOR2D_MANIFEST, (g) => {
  const camEye: readonly [number, number, number] = [12.5, -10.0, 19.5];
  const camTarget: readonly [number, number, number] = [15.8, -10.0, 0.0];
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
  const overlapHits: RayHit[] = [];
  const rayHitOut: RayHit = { entity: NONE_ENTITY, toi: 0, nx: 0, ny: 0, nz: 0 };
  const poseOut = new Float32Array(8);
  const dopplerSettings = createDefaultDopplerSettings();
  const agentStateByHandle = new Map<number, number>();

  let aiStateMask = 1;
  let aiCombatActive = 0;
  let aiStateTransitions = 0;

  let beaconVoiceId = -1;
  let playerEntity: Entity = NONE_ENTITY;
  let pistonEntity: Entity = NONE_ENTITY;
  let pistonJointSlot = -1;
  let turretBase: Entity = NONE_ENTITY;
  let turretPivot: Entity = NONE_ENTITY;
  let turretBarrel: Entity = NONE_ENTITY;
  let laserBeamEntity: Entity = NONE_ENTITY;
  let hazardMarkerEntity: Entity = NONE_ENTITY;

  let doorOpen = false;
  let doorProgress = 0;
  let lastDoorSlide = -1;
  let shockwaveCount = 0;
  let hazardStampId = 0;
  let hazardActive = false;
  let tokenCycleIdx = 0;
  let attackTokens = 3;
  let audioMixMode = 0;
  let turretEjected = false;
  let rayHitDistM = 0;
  let laserTimerS = 0;
  let elapsedS = 0;
  let pistonToggle = false;
  let stressQueueRemaining = 0;
  let dopplerActive = false;
  let activeReverbZone = 'dry';
  let charMoveX = 0;
  let charMoveY = 0;

  function syncUiSlots(occlusion: number): void {
    const connected = g.ai.nav.areConnected(10.5, -10.0, 23.0, -10.0);
    let px = 4.5;
    let py = -10.0;
    let grounded = 1;
    if (playerEntity !== NONE_ENTITY && g.world.readPose(playerEntity, poseOut)) {
      px = poseOut[0]!;
      py = poseOut[1]!;
    }
    const charSt = playerEntity !== NONE_ENTITY ? g.world.readCharacterState(playerEntity) : null;
    if (charSt) {
      grounded = charSt.grounded ? 1 : 0;
    }

    const beaconX = 23.0;
    const beaconY = -10.0 + (dopplerActive ? Math.sin(elapsedS * 2.4) * 4.5 : 0);
    const beaconAzimuthRad = Math.atan2(beaconX - px, beaconY - py);

    g.ui.state.doorProgress = doorProgress;
    g.ui.state.doorOpen = doorOpen ? 1 : 0;
    g.ui.state.occlusion = occlusion;
    g.ui.state.shockwaveCount = shockwaveCount;
    g.ui.state.agentCount = agentEntities.length;
    g.ui.state.crateCount = crateEntities.length;
    g.ui.state.navConnected = connected ? 1 : 0;
    g.ui.state.hazardActive = hazardActive ? 1 : 0;
    g.ui.state.attackTokens = attackTokens;
    g.ui.state.rayHitDistM = rayHitDistM;
    g.ui.state.turretEjected = turretEjected ? 1 : 0;
    g.ui.state.audioMixMode = audioMixMode;
    g.ui.state.beaconAzimuthRad = beaconAzimuthRad;
    g.ui.state.charGrounded = grounded;
    g.ui.state.dopplerActive = dopplerActive ? 1 : 0;
    g.ui.state.richAiCount = agentEntities.length;
    g.ui.state.aiStateMask = aiStateMask;
    g.ui.state.aiCombatActive = aiCombatActive;
    g.ui.state.aiStateTransitions = aiStateTransitions;
    g.ui.state.aiDistinctRolesCount = 5;
  }

  function syncSectorNavGoals(isOpen: boolean): void {
    // Faction 1 Breachers: slot 0 central breach, slot 1 North/South flank corridors
    g.ai.nav.setGoal(0, isOpen ? 23.0 : 12.5, -10.0, 0);
    g.ai.nav.setGoal(1, isOpen ? 17.0 : 13.0, -3.5, 1);
    g.ai.nav.addGoal(1, isOpen ? 17.0 : 13.0, -16.5);
    // Faction 0 Defenders: slot 2 Reactor core + East cover points (separated from Breachers!)
    g.ai.nav.setGoal(2, 23.0, -10.0, 1);
    g.ai.nav.addGoal(2, 18.8, -5.0);
    g.ai.nav.addGoal(2, 18.8, -15.0);

    g.ai.nav.setTiledGoal(0, isOpen ? 23.0 : 12.5, -10.0);
    g.ai.nav.setTiledGoal(1, isOpen ? 17.0 : 13.0, -3.5);
    g.ai.nav.setTiledGoal(2, isOpen ? 17.0 : 13.0, -16.5);
    g.ai.nav.setTiledGoal(3, 23.0, -10.0);
    g.ai.nav.setTiledGoal(4, 18.8, -5.0);
    g.ai.nav.setTiledGoal(5, 18.8, -15.0);
  }

  function applyDoorSlideVisuals(progress: number): void {
    if (Math.abs(progress - lastDoorSlide) < 1e-4) return;
    lastDoorSlide = progress;
    for (const leaf of doorEntities) {
      g.world.teleport(leaf.entity, 15.0, leaf.baseY + leaf.dirY * 3.4 * progress, 0.0);
    }
  }

  function updateReverbZoneByPosition(): void {
    let targetZone = 'dry';
    if (doorOpen) {
      targetZone = 'vault';
      if (playerEntity !== NONE_ENTITY && g.world.readPose(playerEntity, poseOut)) {
        const px = poseOut[0]!;
        if (px >= 24.5) targetZone = 'shaft';
        else if (px < 14.5) targetZone = 'dry';
      }
    }
    if (targetZone !== activeReverbZone) {
      activeReverbZone = targetZone;
      g.scene.setReverbZone(targetZone);
    }
  }

  function toggleVaultBreach(): void {
    doorOpen = !doorOpen;
    g.scene.setGroup('vault_door', !doorOpen, doorOpen ? 0 : 1);
    updateReverbZoneByPosition();
    syncSectorNavGoals(doorOpen);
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

    const hitCount = g.world.overlapSphere(originX, originY, 0, 9.5, overlapHits, 48, {
      flags: PQ_FLAG_DYNAMIC_ONLY,
      groups: { membership: 0x0001, filter: 0x7fff },
    });

    for (let i = 0; i < hitCount; i++) {
      const hit = overlapHits[i]!;
      if (hit.entity === NONE_ENTITY || !g.world.isAlive(hit.entity)) continue;
      if (!g.world.readPose(hit.entity, poseOut)) continue;
      const dx = poseOut[0]! - originX;
      const dy = poseOut[1]! - originY;
      const dist = Math.hypot(dx, dy);
      const falloff = Math.max(0.3, 1.0 - dist / 14.0);
      const inv = 1.0 / Math.max(0.35, dist);
      g.world.applyImpulse(
        hit.entity,
        dx * inv * 13.5 * falloff + 2.5,
        dy * inv * 13.5 * falloff,
        0.0,
      );
    }

    g.ai.noise.emit(originX, originY, 0.0, 24.0, { faction: 0, kind: 1 });
    g.ai.influence.stampDanger(originX, originY, 0.0, 8.5, 16.0);
    g.audio.play3d(g.audio.builtin.explosion, originX, originY, 0.0, {
      bus: 'combat',
      gain: 0.85,
      pitch: 1.05,
      priority: 4,
    });
  }

  function toggleHazardBarricade(): void {
    if (!hazardActive) {
      hazardStampId = g.ai.nav.stampCircle(15.0, -10.0, 2.4, 255);
      hazardActive = true;
      if (hazardMarkerEntity !== NONE_ENTITY) {
        g.world.teleport(hazardMarkerEntity, 15.0, -10.0, 0.25);
      }
      g.audio.play3d(g.audio.builtin.ping, 15.0, -10.0, 0.0, {
        bus: 'critical',
        gain: 0.35,
        pitch: 0.72,
        priority: 3,
      });
    } else {
      if (hazardStampId !== 0) {
        g.ai.nav.unstamp(hazardStampId);
        hazardStampId = 0;
      }
      hazardActive = false;
      if (hazardMarkerEntity !== NONE_ENTITY) {
        g.world.teleport(hazardMarkerEntity, -200.0, -200.0, 0.0);
      }
    }
  }

  function cycleAttackTokens(): void {
    tokenCycleIdx = (tokenCycleIdx + 1) % TOKEN_CYCLE.length;
    attackTokens = TOKEN_CYCLE[tokenCycleIdx]!;
    g.ai.budget.setLimits({ attackTokens });
  }

  g.commands.on('setAttackTokens', (rawCount) => {
    const n = Number(rawCount);
    const clamped = Number.isFinite(n)
      ? Math.max(1, Math.min(8, Math.round(n)))
      : attackTokens;
    attackTokens = clamped;
    const foundIdx = TOKEN_CYCLE.indexOf(attackTokens);
    if (foundIdx >= 0) tokenCycleIdx = foundIdx;
    g.ai.budget.setLimits({ attackTokens });
    g.ui.state.attackTokens = attackTokens;
    return attackTokens;
  });

  function cycleMixPreset(): void {
    audioMixMode = (audioMixMode + 1) % 3;
    if (audioMixMode === 0) {
      g.audio.setBusGain('ambience', 0.9);
      g.audio.setBusGain('music', 0.42);
      g.audio.setBusGain('combat', 0.88);
      g.audio.setBusGain('dialogue', 0.85);
      g.audio.setBusLpf('ambience', 20000, 120);
      g.audio.setBusLpf('music', 20000, 120);
      g.audio.setBusLpf('combat', 20000, 120);
      g.audio.setBusLpf('dialogue', 20000, 120);
    } else if (audioMixMode === 1) {
      g.audio.setBusLpf('ambience', 20000, 120);
      g.audio.setBusLpf('music', 20000, 120);
      g.audio.setBusLpf('combat', 20000, 120);
      g.audio.setBusLpf('dialogue', 20000, 120);
      g.audio.setBusGain('ambience', 0.45);
      g.audio.setBusGain('music', 0.65);
      g.audio.setBusGain('combat', 0.92);
      g.audio.setBusGain('dialogue', 1.0);
      g.audio.play2d(g.audio.builtin.dialogue, {
        bus: 'dialogue',
        gain: 0.9,
        priority: 1,
        durationTicks: 180,
      });
      g.audio.play2d(g.audio.builtin.music, {
        bus: 'music',
        gain: 0.36,
        priority: 4,
        durationTicks: 240,
      });
    } else {
      g.audio.setBusLpf('ambience', 500, 120);
      g.audio.setBusLpf('music', 480, 120);
      g.audio.setBusLpf('combat', 520, 120);
      g.audio.setBusLpf('dialogue', 1800, 120);
      g.audio.play2d(g.audio.builtin.ping, {
        bus: 'critical',
        gain: 0.3,
        pitch: 0.6,
        durationTicks: 30,
      });
    }
  }

  function fireRaycastLaser(): void {
    const aimAngle = Math.sin(elapsedS * 1.4) * 0.45;
    const dx = Math.cos(aimAngle);
    const dy = Math.sin(aimAngle);
    const ox = 7.5 + dx * 1.25;
    const oy = -10.0 + dy * 1.25;

    const hit = g.world.raycast(ox, oy, 0.0, dx, dy, 0.0, 26.0, rayHitOut, {
      flags: PQ_FLAG_SOLID,
      groups: { membership: 0x0001, filter: 0x7fff },
      exclude: turretBase,
    });
    const dist = hit ? Math.max(0.25, rayHitOut.toi) : 14.0;
    rayHitDistM = dist;
    laserTimerS = 0.22;

    if (laserBeamEntity !== NONE_ENTITY) {
      g.world.teleport(laserBeamEntity, ox + dx * (dist * 0.5), oy + dy * (dist * 0.5), 0.15);
    }

    if (hit && rayHitOut.entity !== NONE_ENTITY && g.world.isAlive(rayHitOut.entity)) {
      g.world.applyImpulse(rayHitOut.entity, dx * 12.0, dy * 12.0, 0.0);
    }

    const hx = ox + dx * dist;
    const hy = oy + dy * dist;
    g.ai.noise.emit(hx, hy, 0.0, 20.0, { faction: 0, kind: 1 });
    g.ai.influence.stampDanger(hx, hy, 0.0, 5.0, 12.0);
    g.audio.play3d(g.audio.builtin.rifleShot, ox, oy, 0.0, {
      bus: 'combat',
      gain: 0.65,
      pitch: 1.05,
      priority: 3,
    });
    if (hit) {
      g.audio.play3d(g.audio.builtin.ricochet, hx, hy, 0.0, {
        bus: 'combat',
        gain: 0.55,
        pitch: 1.15,
        priority: 4,
      });
    }
  }

  function toggleTurretEject(): void {
    if (turretBarrel === NONE_ENTITY) return;
    if (!turretEjected) {
      turretEjected = true;
      g.world.setParent(turretBarrel, NONE_ENTITY, { keepWorldPose: true });
      if (g.world.readPose(turretBarrel, poseOut)) {
        g.world.teleport(turretBarrel, poseOut[0]!, poseOut[1]!, 0.0);
      }
      g.world.setBodyConfig(turretBarrel, {
        dynamic: true,
        wake: true,
        collisionGroups: { membership: 0xffff, filter: 0xffff },
      });
      g.world.applyImpulse(turretBarrel, 10.5, 4.2, 0.0);
      g.audio.play3d(g.audio.builtin.explosion, 8.0, -10.0, 0.0, {
        bus: 'combat',
        gain: 0.6,
        pitch: 1.25,
        priority: 3,
      });
    } else {
      turretEjected = false;
      g.world.setBodyConfig(turretBarrel, {
        kinematic: 'position',
        collisionGroups: { membership: 0x8000, filter: 0 },
      });
      g.world.setParent(turretBarrel, turretPivot, { inheritRotation: true });
      g.world.setLocalPose(turretBarrel, {
        x: 0.55,
        y: 0.0,
        z: 0.08,
        qz: -Math.SQRT1_2,
        qw: Math.SQRT1_2,
      });
    }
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
        scale: 1.25,
      });

      // Dynamic 2D physics crates staged in West Breach Bay (`scale: 1.0` matches 0.46 m collider)
      for (let row = 0; row < 4; row += 1) {
        for (let col = 0; col < 3; col += 1) {
          const crate = g.world.spawnBody({
            shape: g.shapes.crate,
            x: 10.6 + col * 1.15,
            y: -7.8 - row * 1.45,
            z: 0.0,
            scale: 1.0,
            linearDamping: 1.8,
            angularDamping: 1.2,
          });
          crateEntities.push(crate);
        }
      }

      // 2D Joint Rig bodies (Revolute boom gate anchored at X=12.0 clearing Divider_North X=14.5)
      const boomArm = g.world.spawnBody({
        shape: g.shapes.rigPart,
        x: 12.0,
        y: -5.8,
        z: 0.0,
        scale: 0.92,
        linearDamping: 0.6,
        angularDamping: 0.8,
      });
      pistonEntity = g.world.spawnBody({
        shape: g.shapes.rigPart,
        x: 11.2,
        y: -4.0,
        z: 0.0,
        scale: 0.92,
        linearDamping: 1.2,
      });
      const springBumper = g.world.spawnBody({
        shape: g.shapes.rigPart,
        x: 11.2,
        y: -16.0,
        z: 0.0,
        scale: 0.95,
        linearDamping: 0.9,
      });

      // Depth-2 TransformHierarchy Turret (Base -> Pivot -> Barrel) + Visual helpers
      turretBase = g.world.spawnBody({
        shape: g.shapes.turretBase,
        x: 7.5,
        y: -10.0,
        z: 0.0,
        scale: 0.9,
      });
      turretPivot = g.world.spawnBody({
        shape: g.shapes.turretBase,
        x: 7.5,
        y: -10.0,
        z: 0.12,
        scale: 0.55,
      });
      turretBarrel = g.world.spawnBody({
        shape: g.shapes.turretBarrel,
        x: 8.05,
        y: -10.0,
        z: 0.2,
        scale: 0.8,
      });
      laserBeamEntity = g.world.spawnBody({
        shape: g.shapes.laserBeam,
        x: -200.0,
        y: -200.0,
        z: 0.0,
        scale: 0.9,
      });
      hazardMarkerEntity = g.world.spawnBody({
        shape: g.shapes.hazardMarker,
        x: -200.0,
        y: -200.0,
        z: 0.0,
        scale: 1.35,
      });

      // Playable WASD 2D KinematicCharacterController Operator
      playerEntity = g.world.spawnBody({
        shape: g.shapes.playerAgent,
        x: 4.5,
        y: -10.0,
        z: 0.0,
        scale: 1.0,
      });

      // Vault defender target entity + Hostile Faction Matrix + Multi-Brain Archetypes
      g.ai.factions.hostile(0, 1, true);
      g.ai.defs.configure(0, {
        brainKind: AiBrainKind.Fsm,
        moveSpeed: 3.6,
        sightRange: 24.0,
        sightFovCos: -0.2,
        hearingRange: 28.0,
        attackRange: 2.2,
        attackCooldownTicks: 38,
        maxHp: 120,
        preferredRange: 1.8,
        flags: 0x1f,
        attackTokenCost: 1,
        strafeWeight: 0.25,
        separationRadius: 0.85,
        tacticalCooldownTicks: 36,
        forgetTtlTicks: 240,
      });
      g.ai.defs.configure(1, {
        brainKind: AiBrainKind.Utility,
        moveSpeed: 4.0,
        sightRange: 28.0,
        sightFovCos: -0.3,
        hearingRange: 30.0,
        attackRange: 8.5,
        attackCooldownTicks: 44,
        maxHp: 110,
        preferredRange: 5.2,
        flags: 0x1f,
        attackTokenCost: 1,
        strafeWeight: 0.85,
        separationRadius: 0.95,
        tacticalCooldownTicks: 28,
        forgetTtlTicks: 360,
      });
      g.ai.defs.configure(2, {
        brainKind: AiBrainKind.BehaviorTree,
        moveSpeed: 3.8,
        sightRange: 30.0,
        sightFovCos: -0.4,
        hearingRange: 32.0,
        attackRange: 7.5,
        attackCooldownTicks: 42,
        maxHp: 180,
        preferredRange: 4.8,
        flags: 0x1f,
        attackTokenCost: 2,
        strafeWeight: 0.5,
        separationRadius: 0.9,
        tacticalCooldownTicks: 32,
        forgetTtlTicks: 400,
      });

      const target = g.world.spawnVatEntity({
        shape: g.shapes.vaultTarget,
        x: 23.0,
        y: -10.0,
        z: 0.0,
        scale: 0.95,
      });
      g.ai.targets.mark(target, 0, true, 1.0);
      g.ai.targets.mark(playerEntity, 0, true, 1.2);

      // 12 Faction 1 Breachers split across slot 0 (central breach) & slot 1 (flank corridors)
      const breacherSpawns: ReadonlyArray<readonly [number, number]> = [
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
      const richFlags =
        AI_AGENT_FLAG_TARGETABLE |
        AI_AGENT_FLAG_NAV |
        AI_AGENT_FLAG_USES_ATTACK_TOKENS |
        AI_AGENT_FLAG_ALERTS_SQUAD;
      for (let i = 0; i < breacherSpawns.length; i += 1) {
        const [ax, ay] = breacherSpawns[i]!;
        const brain =
          i % 3 === 0
            ? AiBrainKind.BehaviorTree
            : i % 3 === 1
              ? AiBrainKind.Utility
              : AiBrainKind.Fsm;
        const archetype = i % 3 === 0 ? 2 : i % 3 === 1 ? 1 : 0;
        const navSlot = i % 2 === 0 ? 0 : 1;
        const tiledGoalId = navSlot === 0 ? 0 : i % 4 === 1 ? 1 : 2;
        const role = BREACHER_ROLES[i % BREACHER_ROLES.length]!;
        const btTreeId = i % 3;
        const bias = ((i * 5 + 3) % 15) + 1;
        const orcaHorizonS = 0.65 + (i % 5) * 0.25;
        const agent = g.world.spawnBody({
          shape: g.shapes.agentUnit,
          x: ax,
          y: ay,
          z: 0.0,
          scale: 0.86,
          linearDamping: 2.2,
        });
        g.ai.agents.set(agent, {
          archetype,
          brain,
          faction: 1,
          lod: AiLodTier.Full,
          flags: richFlags,
          homeX: ax,
          homeY: ay,
          homeZ: 0.0,
          navSlot,
          tiledGoalId,
          role,
          btTreeId,
          personalityBias: bias,
        });
        g.ai.agents.tune(agent, { orcaHorizonS });
        g.ai.nav.assign(agent, navSlot, 2.0 + (i % 4) * 0.45);
        agentEntities.push(agent);
      }

      // 4 Faction 0 East Vault Defenders assigned to slot 2 (Reactor perimeter + East cover)
      const defenderSpawns: ReadonlyArray<readonly [number, number]> = [
        [23.5, -6.2],
        [23.5, -13.8],
        [24.8, -8.5],
        [24.8, -11.5],
      ];
      for (let i = 0; i < defenderSpawns.length; i += 1) {
        const [dx, dy] = defenderSpawns[i]!;
        const defAgent = g.world.spawnBody({
          shape: g.shapes.defenderUnit,
          x: dx,
          y: dy,
          z: 0.0,
          scale: 0.88,
          linearDamping: 2.2,
        });
        g.ai.agents.set(defAgent, {
          archetype: i % 2 === 0 ? 1 : 2,
          brain: i % 2 === 0 ? AiBrainKind.Utility : AiBrainKind.BehaviorTree,
          faction: 0,
          lod: AiLodTier.Full,
          flags: richFlags,
          homeX: dx,
          homeY: dy,
          homeZ: 0.0,
          navSlot: 2,
          tiledGoalId: i === 0 ? 4 : i === 1 ? 5 : 3,
          role: DEFENDER_ROLES[i % DEFENDER_ROLES.length]!,
          btTreeId: i % 3,
          personalityBias: ((i * 4 + 5) % 15) + 1,
        });
        g.ai.agents.tune(defAgent, { orcaHorizonS: 0.85 + i * 0.22 });
        g.ai.nav.assign(defAgent, 2, 2.2 + i * 0.25);
        agentEntities.push(defAgent);
      }

      // Flush spawned bodies before creating 2D joints, char controller, and hierarchy parents
      g.world.flushInitCommands();

      g.world.createJoint({
        kind: 'revolute',
        entityA: boomArm,
        anchorA: [12.0, -6.8, 0.0],
        worldAnchor: true,
        limits: [-1.1, 1.1],
        motor: { targetPos: 0.35, stiffness: 35, damping: 6 },
      });
      pistonJointSlot = g.world.createJoint({
        kind: 'prismatic',
        entityA: pistonEntity,
        anchorA: [10.2, -4.0, 0.0],
        axis: [1, 0, 0],
        worldAnchor: true,
        limits: [-0.8, 1.8],
        motor: { targetPos: 1.0, stiffness: 65, damping: 10 },
      });
      g.world.createJoint({
        kind: 'spring',
        entityA: springBumper,
        anchorA: [10.2, -16.0, 0.0],
        worldAnchor: true,
        motor: { targetPos: 0.0, stiffness: 90, damping: 6 },
      });

      g.world.createCharacter(playerEntity, {
        shape: g.shapes.playerAgent,
        autostepMaxHeight: 0,
        autostepMinWidth: 0,
        snapDistance: 0,
        maxSlopeRad: Math.PI * 0.99,
      });

      g.world.setParent(turretPivot, turretBase, { inheritRotation: true });
      g.world.setLocalPose(turretPivot, { x: 0.0, y: 0.0, z: 0.12 });
      g.world.setParent(turretBarrel, turretPivot, { inheritRotation: true });
      g.world.setLocalPose(turretBarrel, {
        x: 0.55,
        y: 0.0,
        z: 0.08,
        qz: -Math.SQRT1_2,
        qw: Math.SQRT1_2,
      });

      syncSectorNavGoals(false);
      g.ai.budget.setLimits({ attackTokens });

      g.ai.events.onStateChanged((ev) => {
        const nextState = ev.aux16 & 0xff;
        aiStateMask |= 1 << nextState;
        aiStateTransitions += 1;
        const prev = agentStateByHandle.get(ev.a) ?? 0;
        const wasCombat = prev >= 2 && prev <= 7;
        const isCombat = nextState >= 2 && nextState <= 7;
        if (!wasCombat && isCombat) aiCombatActive += 1;
        else if (wasCombat && !isCombat && aiCombatActive > 0) aiCombatActive -= 1;
        agentStateByHandle.set(ev.a, nextState);
      });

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
          : g.audio.play3d(g.audio.builtin.ambience, 23.0, -10.0, 0.0, {
              bus: 'ambience',
              gain: 0.28,
              pitch: 0.85,
              loop: true,
              priority: 5,
            });
      g.world.flushInitCommands();

      const initOcc = beaconVoiceId >= 0 ? g.audio.getVoiceOcclusion(beaconVoiceId) : 1.0;
      syncUiSlots(initOcc > 0.01 ? initOcc : 0.88);
    },

    update(dt): void {
      elapsedS += dt;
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
      if (
        g.input.pressed(g.actions.shockwave) ||
        g.input.pressed(g.input.builtin.jump) ||
        g.input.pressed(g.input.builtin.primaryFire)
      ) {
        triggerShockwave();
      }
      if (g.input.pressed(g.actions.raycastFire)) {
        fireRaycastLaser();
      }
      if (g.input.pressed(g.actions.dropHazard)) {
        toggleHazardBarricade();
      }
      if (g.input.pressed(g.actions.cycleMix)) {
        cycleMixPreset();
      }
      if (g.input.pressed(g.actions.audioImpulse)) {
        g.audio.play3d(g.audio.builtin.ricochet, 15.0, -10.0, 0.0, {
          bus: 'critical',
          gain: 0.72,
          pitch: 0.9,
          priority: 2,
        });
      }
      if (g.input.pressed(g.actions.audioStress)) {
        stressQueueRemaining = 80;
      }
      if (g.input.pressed(g.actions.ejectTurret)) {
        toggleTurretEject();
      }
      if (g.input.pressed(g.actions.cycleTokens)) {
        cycleAttackTokens();
      }
      if (g.input.pressed(g.actions.pulseRig)) {
        pistonToggle = !pistonToggle;
        if (pistonJointSlot >= 0) {
          g.world.setJointMotor(pistonJointSlot, {
            targetPos: pistonToggle ? -0.6 : 1.6,
            stiffness: 85,
            damping: 8,
          });
        }
      }
      if (g.input.pressed(g.actions.toggleDoppler)) {
        dopplerActive = !dopplerActive;
        dopplerSettings.enabled = dopplerActive;
      }

      // Track WASD inputs continuously for fixedUpdate CharacterController
      charMoveX = g.input.axis('moveX');
      charMoveY = g.input.axis('moveY');

      // Rotate Depth-2 turret pivot smoothly toward breach / agents
      if (turretPivot !== NONE_ENTITY) {
        const aimAngle = Math.sin(elapsedS * 1.4) * 0.45;
        g.world.setLocalPose(turretPivot, {
          x: 0.0,
          y: 0.0,
          z: 0.12,
          qz: Math.sin(aimAngle * 0.5),
          qw: Math.cos(aimAngle * 0.5),
        });
      }

      if (laserTimerS > 0) {
        laserTimerS -= dt;
        if (laserTimerS <= 0 && laserBeamEntity !== NONE_ENTITY) {
          g.world.teleport(laserBeamEntity, -200.0, -200.0, 0.0);
        }
      }

      const targetProgress = doorOpen ? 1 : 0;
      if (doorProgress < targetProgress) {
        doorProgress = Math.min(1, doorProgress + dt * 2.2);
        applyDoorSlideVisuals(doorProgress);
      } else if (doorProgress > targetProgress) {
        doorProgress = Math.max(0, doorProgress - dt * 2.2);
        applyDoorSlideVisuals(doorProgress);
      }

      updateReverbZoneByPosition();
      const realOcc = beaconVoiceId >= 0 ? g.audio.getVoiceOcclusion(beaconVoiceId) : 1.0;
      syncUiSlots(realOcc);
    },

    fixedUpdate(fixedDt): void {
      if (playerEntity !== NONE_ENTITY && (Math.abs(charMoveX) > 0.01 || Math.abs(charMoveY) > 0.01)) {
        g.world.moveCharacter(
          playerEntity,
          charMoveX * 6.5 * fixedDt,
          charMoveY * 6.5 * fixedDt,
          0.0,
        );
      }

      if (pistonJointSlot >= 0) {
        const target = pistonToggle ? -0.55 : 0.7 + Math.sin(elapsedS * 2.0) * 0.85;
        g.world.setJointMotor(pistonJointSlot, {
          targetPos: target,
          stiffness: 65,
          damping: 10,
        });
      }

      // Staggered 80-voice stress cascade (2 voices/tick over 40 ticks -> 64+8 steal-fade)
      if (stressQueueRemaining > 0) {
        const batch = Math.min(2, stressQueueRemaining);
        for (let i = 0; i < batch; i++) {
          const idx = 80 - stressQueueRemaining;
          stressQueueRemaining -= 1;
          const sx = 9.0 + ((idx * 7) % 14);
          const sy = -3.0 - ((idx * 5) % 14);
          const sound = idx % 2 === 0 ? g.audio.builtin.ricochet : g.audio.builtin.footstep;
          g.audio.play3d(sound, sx, sy, 0.0, {
            bus: 'combat',
            gain: 0.16,
            pitch: 0.75 + (idx % 9) * 0.09,
            durationTicks: 150,
            priority: 6,
          });
        }
      }

      if (dopplerActive) {
        const vy = Math.cos(elapsedS * 2.4) * 10.8;
        const py = -10.0 + Math.sin(elapsedS * 2.4) * 4.5;
        const pitch = computeDopplerPitch(
          camEye[0],
          camEye[1],
          0,
          0,
          0,
          0,
          23.0,
          py,
          0,
          0,
          vy,
          0,
          1.0,
          dopplerSettings,
        );
        if ((g.time.tick % 12) === 0) {
          g.audio.play3d(g.audio.builtin.ping, 23.0, py, 0.0, {
            bus: 'ambience',
            gain: 0.16,
            pitch,
            durationTicks: 18,
            priority: 5,
          });
        }
      }

      const realOcc = beaconVoiceId >= 0 ? g.audio.getVoiceOcclusion(beaconVoiceId) : 1.0;
      syncUiSlots(realOcc);
    },
  });
});

export default sector2dGame;
