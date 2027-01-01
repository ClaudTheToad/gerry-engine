import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { NavSampleStatus } from '@gerry-engine/abi';
import { cmd, defineGame, shapes, type Entity } from '../src/index';
import {
  createHeadlessGame,
  normalizeReplayTrace,
  verifyDeterminism,
} from '../src/headless';
import foundryGame from '../../../apps/sandbox/src/showcase/foundry.game';
import sector2dGame from '../../../apps/sandbox/src/showcase/sector2d.game';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(HERE, '../../..');

describe('Gerry v0.5.0 WS-3: Headless Runtime, Deterministic Replay, Spatial Oracle & Showcase Validation', () => {
  it('enforces zero static transitive imports of three, renderer-webgpu, or @gerry-engine/runtime values in @gerry-engine/gameplay/headless', () => {
    const srcDir = path.resolve(HERE, '../src');
    const queue = ['headless.ts'];
    const visited = new Set<string>();
    const externalValueImports = new Set<string>();

    while (queue.length > 0) {
      const rel = queue.pop()!;
      if (visited.has(rel)) continue;
      visited.add(rel);
      const code = readFileSync(path.join(srcDir, rel), 'utf8');
      const transpiled = ts.transpileModule(code, {
        compilerOptions: {
          module: ts.ModuleKind.ESNext,
          target: ts.ScriptTarget.ESNext,
          verbatimModuleSyntax: false,
        },
      }).outputText;

      const sf = ts.createSourceFile(rel, transpiled, ts.ScriptTarget.ESNext, true);
      for (const stmt of sf.statements) {
        let modSpec: ts.Expression | undefined;
        if (ts.isImportDeclaration(stmt) && !stmt.importClause?.isTypeOnly) {
          modSpec = stmt.moduleSpecifier;
        } else if (ts.isExportDeclaration(stmt) && !stmt.isTypeOnly) {
          modSpec = stmt.moduleSpecifier;
        }
        if (!modSpec || !ts.isStringLiteral(modSpec)) continue;
        const target = modSpec.text;
        if (target.startsWith('.')) {
          const nextFile = path.normalize(path.join(path.dirname(rel), `${target}.ts`));
          if (existsSync(path.join(srcDir, nextFile))) {
            queue.push(nextFile);
          }
        } else {
          externalValueImports.add(target);
        }
      }
    }

    expect(visited.has('assets.ts')).toBe(false);
    expect([...externalValueImports]).not.toContain('three');
    expect([...externalValueImports]).not.toContain('@gerry-engine/renderer-webgpu');
    expect([...externalValueImports]).not.toContain('@gerry-engine/runtime');
  });

  it('runs a real 3D game headlessly in Node with RPC, audio recording, trace recording, and bitwise determinism verification', async () => {
    const testGame = defineGame(
      {
        actions: {
          boost: { keys: ['Space'] },
        },
        shapes: {
          crate: shapes.box(0.5, 0.5, 0.5),
          ball: shapes.sphere(0.35),
        },
        commands: {
          addImpulse: cmd<{ z: number }>(),
          readCount: cmd<void, number>(),
        },
        world: {
          dim: 3,
          builtinPlayer: false,
          gravity: [0, -9.81, 0],
          bodyCapacity: 64,
        },
      },
      (g) => {
        g.world.addStaticBox({ x: 0, y: -0.5, z: 0, hx: 20, hy: 0.5, hz: 20 });
        let cube: ReturnType<typeof g.world.spawnBody> | null = null;
        let rpcHits = 0;

        g.commands.on('addImpulse', (p) => {
          if (cube !== null) {
            g.world.applyImpulse(cube, 0, 2, p.z);
          }
          rpcHits += 1;
        });
        g.commands.on('readCount', () => rpcHits);

        g.behavior('init', {
          start() {
            cube = g.world.spawnBody({ shape: g.shapes.crate, x: 0, y: 0.55, z: 0 });
            g.world.spawnBody({ shape: g.shapes.ball, x: 4, y: 0.4, z: 0 });
            g.audio.play3d(g.audio.builtin.rifleShot, 0, 1, 0, { gain: 0.8 });
          },
          fixedUpdate() {
            if (cube !== null && g.input.down(g.actions.boost)) {
              g.world.applyImpulse(cube, 0.1, 0, 0);
            }
          },
        });
      },
    );

    const session = await createHeadlessGame({
      game: testGame,
      rootDir: ROOT_DIR,
      seed: 101,
      recordTrace: true,
      checkpointIntervalTicks: 30,
    });

    try {
      expect(session.audioEvents.some((e) => e.kind === 'play3d')).toBe(true);
      session.step(10);
      session.setInput({ actions: ['boost'], axes: { moveX: 0.5, moveY: 1 } });
      session.send('addImpulse', { z: 1.5 });
      session.step(30);
      expect(await session.call('readCount')).toBe(1);

      const entities = session.game.world.inspectLiveEntities();
      expect(entities.length).toBe(2);
      expect(entities[0]!.shapeKind).toBe('box');
      expect(entities[1]!.shapeKind).toBe('sphere');

      const trace = session.exportTrace();
      expect(trace.schema).toBe('gerry.trace/1');
      expect(trace.ticks).toHaveLength(40);
      expect(() => normalizeReplayTrace(trace)).not.toThrow();

      const det = await verifyDeterminism({ game: testGame, rootDir: ROOT_DIR }, trace);
      expect(det.ok).toBe(true);
      expect(det.firstDivergentTick).toBeNull();
      expect(det.entityPoseDiffs).toEqual([]);
      expect(det.expectedHash).toBe(det.actualHash);
      expect(det.warnings.length).toBeGreaterThan(0);

      // Tampering a trace checkpoint detects exact firstDivergentTick
      const tampered = {
        ...trace,
        checkpoints: trace.checkpoints.map((cp, i) =>
          i === 0 ? { ...cp, stateHash: '0xdeadbeefdeadbeef' } : cp,
        ),
      };
      const tamperedDet = await verifyDeterminism({ game: testGame, rootDir: ROOT_DIR }, tampered);
      expect(tamperedDet.ok).toBe(false);
      expect(tamperedDet.firstDivergentTick).toBe(trace.checkpoints[0]!.tick);
    } finally {
      await session.dispose();
    }
  });

  it('runs a 2D dim2 game with preset2d, box2d, circle, nav2d, and moveY axis sign in headless mode', async () => {
    const game2d = defineGame(
      {
        shapes: {
          unit: shapes.circle(0.4, { ai: { nav: true, enabled: true } }),
          crate: shapes.box2d(0.5, 0.5),
        },
        world: {
          dim: 2,
          preset2d: 'topdown',
          nav: true,
          ai: true,
          bodyCapacity: 32,
        },
      },
      (g) => {
        let player: ReturnType<typeof g.world.spawnBody> | null = null;
        g.behavior('init', {
          start() {
            g.ai.nav2d.configure(-8, -8, 1.0, 16, 16);
            g.ai.nav2d.setGoal(6, 6);
            player = g.world.spawnBody({ shape: g.shapes.unit, x: 0, y: 0, z: 0 });
            g.world.spawnBody({ shape: g.shapes.crate, x: 3, y: 0, z: 0 });
          },
          fixedUpdate(dt) {
            if (player !== null) {
              const mx = g.input.axis('moveX');
              const my = g.input.axis('moveY');
              if (mx !== 0 || my !== 0) {
                g.world.setVelocity(player, mx * 4, my * 4, 0);
              }
            }
          },
        });
      },
    );

    const session = await createHeadlessGame({
      game: game2d,
      rootDir: ROOT_DIR,
      dim: 2,
      seed: 9,
    });

    try {
      session.setInput({ axes: { moveX: 0, moveY: 1 } });
      session.step(20);
      const live = session.game.world.inspectLiveEntities();
      expect(live).toHaveLength(2);
      // moveY = +1 moves entity toward +Y in 2D
      expect(live[0]!.y).toBeGreaterThan(0.5);

      const flow = session.game.ai.nav2d.sample(0, 0, 0);
      expect(flow).not.toBeNull();
      expect(flow!.status).not.toBe(NavSampleStatus.Wall);
      expect(session.game.ai.nav2d.areConnected(0, 0, 6, 6)).toBe(true);

      const oracleReport = session.oracle().runAll({
        navPairs: [[0, 0, 6, 6]],
        spawns: {},
        penetrations: {},
      });
      expect(oracleReport.ok).toBe(true);
    } finally {
      await session.dispose();
    }
  });

  it('detects all SpatialOracle categories (spawn_in_solid, spawn_in_void, spawn_on_nav_wall, nav_disconnected, penetration, settle_drift, raycast_self_hit)', async () => {
    // 1. spawn_in_solid + spawn_in_void + penetration + spawn_on_nav_wall + nav_disconnected
    const brokenGame = defineGame(
      {
        shapes: {
          crate: shapes.box(0.5, 0.5, 0.5),
          agent: shapes.capsule(0.3, 0.25, { ai: { nav: true, enabled: true } }),
        },
        world: {
          dim: 3,
          builtinPlayer: false,
          nav: true,
          ai: true,
          hierarchy: true,
          gravity: [0, -9.81, 0],
        },
      },
      (g) => {
        // Static floor only covers [-5..5] in X/Z
        g.world.addStaticBox({ x: 0, y: -0.5, z: 0, hx: 5, hy: 0.5, hz: 5 });
        // Solid wall box inside floor at (2, 0.5, 0)
        g.world.addStaticBox({ x: 2, y: 0.5, z: 0, hx: 0.8, hy: 0.8, hz: 0.8 });

        g.behavior('init', {
          start() {
            g.ai.nav.configure(-10, -10, 1.0, 20, 20);
            g.ai.nav.setGoal(0, 4, 4);
            // Solid wall dividing X=0 from X=3 vertically
            g.ai.nav.stampCircle(-3, 0, 2.5, 255);

            // A: spawned directly inside static wall at (2, 0.5, 0) -> spawn_in_solid + penetration
            g.world.spawnBody({ shape: g.shapes.crate, x: 2, y: 0.5, z: 0 });
            // B: spawned in the void far beyond floor (-40, 2, -40) -> spawn_in_void
            g.world.spawnBody({ shape: g.shapes.crate, x: -40, y: 2, z: -40 });
            // C & D: overlapping pair on valid floor -> penetration
            g.world.spawnBody({ shape: g.shapes.crate, x: -1, y: 0.52, z: 2 });
            g.world.spawnBody({ shape: g.shapes.crate, x: -0.9, y: 0.52, z: 2 });
            // E: nav AI entity spawned on NAV_WALL stamp at (-3, 0) -> spawn_on_nav_wall
            const onWall = g.world.spawnBody({ shape: g.shapes.agent, x: -3, y: 0.6, z: 0 });
            g.ai.agents.set(onWall, { navSlot: 0 });
          },
        });
      },
    );

    const session = await createHeadlessGame({ game: brokenGame, rootDir: ROOT_DIR });
    try {
      const oracle = session.oracle();
      const spawns = oracle.checkSpawns();
      expect(spawns.some((f) => f.category === 'spawn_in_solid')).toBe(true);
      expect(spawns.some((f) => f.category === 'spawn_in_void')).toBe(true);
      expect(spawns.some((f) => f.category === 'spawn_on_nav_wall')).toBe(true);

      const pens = oracle.checkPenetrations();
      expect(pens.some((f) => f.category === 'penetration')).toBe(true);

      const navFails = oracle.checkNavConnectivity([[4, 4, -3, 0]]);
      expect(navFails.some((f) => f.category === 'nav_disconnected')).toBe(true);

      const report = oracle.runAll({
        navPairs: [[4, 4, -3, 0]],
        settle: { ticks: 20, maxDriftM: 0.2 },
      });
      expect(report.ok).toBe(false);
      expect(report.findings.some((f) => f.category === 'settle_drift')).toBe(true);
      expect((report as unknown as Record<string, unknown>).timestamp).toBeUndefined();
    } finally {
      await session.dispose();
    }

    // 2. Hierarchy raycast self-hit exclusion check
    let parentEnt: Entity = 0 as Entity;
    const hierarchyGame = defineGame(
      {
        shapes: { box: shapes.box(0.5, 0.5, 0.5) },
        world: { builtinPlayer: false, hierarchy: true, gravity: [0, 0, 0] },
      },
      (g) => {
        g.world.addStaticBox({ x: 0, y: -1, z: 0, hx: 10, hy: 0.5, hz: 10 });
        g.behavior('init', {
          start() {
            parentEnt = g.world.spawnBody({ shape: g.shapes.box, x: 0, y: 1, z: 0, kinematic: true });
            const child = g.world.spawnBody({ shape: g.shapes.box, x: 0, y: 1, z: -0.6, kinematic: true });
            g.world.setParent(child, parentEnt, { keepWorldPose: true });
          },
        });
      },
    );
    const hSession = await createHeadlessGame({ game: hierarchyGame, rootDir: ROOT_DIR });
    try {
      const selfRes = hSession.oracle().assertNoRaycastSelfHit(parentEnt, [0, 0, -1], 10);
      expect(selfRes.ok).toBe(true);
    } finally {
      await hSession.dispose();
    }
  });

  it('rejects path traversal outside confined rootDir in headless readAssetBytes', async () => {
    const simpleGame = defineGame({}, () => {});
    await expect(
      createHeadlessGame({
        game: simpleGame,
        rootDir: path.join(ROOT_DIR, 'packages', 'gameplay'),
        scenePath: '../../apps/sandbox/public/assets/sector-2d.gscene.json',
      }),
    ).rejects.toThrow(/escapes rootDir/i);
  });

  it('boots real Foundry 3D showcase headlessly for 300 ticks with exact cross-run determinism and passes SpatialOracle', async () => {
    const trace = await (async () => {
      const s = await createHeadlessGame({
        game: foundryGame,
        scenePath: 'apps/sandbox/public/assets/foundry-breach.gscnb',
        rootDir: ROOT_DIR,
        dim: 3,
        seed: 1337,
        recordTrace: true,
        checkpointIntervalTicks: 100,
      });
      try {
        s.step(300);
        const live = s.game.world.inspectLiveEntities();
        expect(live.length).toBeGreaterThan(100);

        const spawns = s.oracle().checkSpawns({ maxFloorDropM: 40 });
        expect(spawns.filter((f) => f.category === 'spawn_in_solid')).toEqual([]);
        expect(spawns.filter((f) => f.category === 'spawn_in_void')).toEqual([]);

        return s.exportTrace();
      } finally {
        await s.dispose();
      }
    })();

    const det = await verifyDeterminism(
      {
        game: foundryGame,
        scenePath: 'apps/sandbox/public/assets/foundry-breach.gscnb',
        rootDir: ROOT_DIR,
        dim: 3,
        seed: 1337,
      },
      trace,
    );
    expect(det.ok).toBe(true);
    expect(det.firstDivergentTick).toBeNull();
    expect(det.entityPoseDiffs).toEqual([]);
  }, 60_000);

  it('boots real Sector2D showcase headlessly for 300 ticks with exact cross-run determinism and passes SpatialOracle', async () => {
    const trace = await (async () => {
      const s = await createHeadlessGame({
        game: sector2dGame,
        scenePath: 'apps/sandbox/public/assets/sector-2d.gscnb',
        rootDir: ROOT_DIR,
        dim: 2,
        seed: 2026,
        recordTrace: true,
        checkpointIntervalTicks: 100,
      });
      try {
        s.step(300);
        const live = s.game.world.inspectLiveEntities();
        expect(live.length).toBeGreaterThan(10);

        const spawns = s.oracle().checkSpawns();
        expect(spawns.filter((f) => f.category === 'spawn_in_solid')).toEqual([]);

        return s.exportTrace();
      } finally {
        await s.dispose();
      }
    })();

    const det = await verifyDeterminism(
      {
        game: sector2dGame,
        scenePath: 'apps/sandbox/public/assets/sector-2d.gscnb',
        rootDir: ROOT_DIR,
        dim: 2,
        seed: 2026,
      },
      trace,
    );
    expect(det.ok).toBe(true);
    expect(det.firstDivergentTick).toBeNull();
    expect(det.entityPoseDiffs).toEqual([]);
  }, 60_000);
});
