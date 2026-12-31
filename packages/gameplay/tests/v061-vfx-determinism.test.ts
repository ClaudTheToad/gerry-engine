import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import type { EngineGameHostContext } from '@gerry-engine/runtime';
import {
  NONE_ENTITY,
  cmd,
  defineGame,
  shapes,
  type EmitterHandle,
  type Entity,
  type TrailHandle,
} from '../src/index';
import { createHeadlessGame, verifyDeterminism } from '../src/headless';
import { GameplayVfx, type GameplayVfxWorldReader } from '../src/vfx';
import foundryGame from '../../../apps/sandbox/src/showcase/foundry.game';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(HERE, '../../..');

function collectStaticValueImportsFromTs(
  srcDir: string,
  entryRel: string,
): { readonly visited: Set<string>; readonly externalValueImports: Set<string> } {
  const queue = [entryRel];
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

  return { visited, externalValueImports };
}

function collectRuntimeSpecifiersFromDist(distDir: string, entryJs: string): Set<string> {
  const queue = [entryJs];
  const visited = new Set<string>();
  const externalImports = new Set<string>();

  while (queue.length > 0) {
    const rel = queue.pop()!;
    if (visited.has(rel)) continue;
    visited.add(rel);

    const abs = path.join(distDir, rel);
    if (!existsSync(abs)) continue;
    const code = readFileSync(abs, 'utf8');
    const sf = ts.createSourceFile(rel, code, ts.ScriptTarget.ESNext, true);
    for (const stmt of sf.statements) {
      let modSpec: ts.Expression | undefined;
      if (ts.isImportDeclaration(stmt)) {
        modSpec = stmt.moduleSpecifier;
      } else if (ts.isExportDeclaration(stmt)) {
        modSpec = stmt.moduleSpecifier;
      }
      if (!modSpec || !ts.isStringLiteral(modSpec)) continue;
      const target = modSpec.text;
      if (target.startsWith('.')) {
        const nextRel = path.normalize(path.join(path.dirname(rel), target));
        queue.push(nextRel);
      } else {
        externalImports.add(target);
      }
    }
  }

  return externalImports;
}

describe('@gerry-engine/gameplay v0.6.1 VFX Facade, Determinism & Zero-Three Boundary', () => {
  it('enforces zero runtime three and @gerry-engine/renderer-webgpu value imports in index & headless (src and built dist)', () => {
    const srcDir = path.resolve(HERE, '../src');

    const indexGraph = collectStaticValueImportsFromTs(srcDir, 'index.ts');
    expect([...indexGraph.externalValueImports]).not.toContain('three');
    expect([...indexGraph.externalValueImports]).not.toContain('@gerry-engine/renderer-webgpu');

    const headlessGraph = collectStaticValueImportsFromTs(srcDir, 'headless.ts');
    expect(headlessGraph.visited.has('vfx.ts')).toBe(true);
    expect([...headlessGraph.externalValueImports]).not.toContain('three');
    expect([...headlessGraph.externalValueImports]).not.toContain('@gerry-engine/renderer-webgpu');
    expect([...headlessGraph.externalValueImports]).not.toContain('@gerry-engine/runtime');

    const distDir = path.resolve(HERE, '../dist');
    if (existsSync(path.join(distDir, 'index.js')) && existsSync(path.join(distDir, 'headless.js'))) {
      const distIndexImports = collectRuntimeSpecifiersFromDist(distDir, 'index.js');
      expect([...distIndexImports]).not.toContain('three');
      expect([...distIndexImports]).not.toContain('@gerry-engine/renderer-webgpu');

      const distHeadlessImports = collectRuntimeSpecifiersFromDist(distDir, 'headless.js');
      expect([...distHeadlessImports]).not.toContain('three');
      expect([...distHeadlessImports]).not.toContain('@gerry-engine/renderer-webgpu');
      expect([...distHeadlessImports]).not.toContain('@gerry-engine/runtime');
    }
  });

  it('keeps headlessGame determinism identical with active g.vfx.* calls vs zero g.vfx.* calls', async () => {
    const buildTestGame = (enableVfx: boolean) =>
      defineGame(
        {
          shapes: {
            crate: shapes.box(0.5, 0.5, 0.5),
            orb: shapes.sphere(0.4),
          },
          commands: {
            fireVfx: cmd<void, { emitter: EmitterHandle; trail: TrailHandle } | null>(),
          },
          world: {
            dim: 3,
            builtinPlayer: false,
            gravity: [0, -9.81, 0],
            bodyCapacity: 32,
          },
        },
        (g) => {
          g.world.addStaticBox({ x: 0, y: -0.5, z: 0, hx: 16, hy: 0.5, hz: 16 });
          let boxEnt: Entity = NONE_ENTITY;
          let emitter: EmitterHandle = 0 as EmitterHandle;
          let trail: TrailHandle = 0 as TrailHandle;
          let manualTrail: TrailHandle = 0 as TrailHandle;

          g.commands.on('fireVfx', () => {
            if (!enableVfx) return null;
            g.vfx.burst({ preset: 'shockwave', position: [0, 1, 0], count: 8 });
            return { emitter, trail };
          });

          g.behavior('vfx-det', {
            start() {
              boxEnt = g.world.spawnBody({
                shape: g.shapes.crate,
                x: 0,
                y: 2.5,
                z: 0,
                vx: 1.5,
              });
              g.world.spawnBody({ shape: g.shapes.orb, x: -2, y: 1.2, z: 1 });
              if (enableVfx) {
                expect(g.vfx.burst({ preset: 'spark', position: [0, 1, 0] })).toBe(24);
                expect(g.vfx.burst({ preset: 'spark', count: 0 })).toBe(0);
                emitter = g.vfx.spawnEmitter({
                  preset: 'flame',
                  position: [0, 1.5, 0],
                  rate: 30,
                  burstOnStart: 12,
                });
                expect(emitter as number).toBe(1);
                trail = g.vfx.attachTrail(boxEnt, {
                  preset: 'flame',
                  blend: 'additive',
                  localOffset: [0, 0.5, 0],
                });
                expect(trail as number).toBe(1);
                manualTrail = g.vfx.spawnTrail({ preset: 'spark', blend: 'additive' });
                expect(manualTrail as number).toBe(2);
              }
            },
            fixedUpdate(_dt, _tick) {
              if (!enableVfx) return;
              const tick = g.time.tick;
              if (tick % 10 === 0) {
                g.vfx.setEmitterPosition(emitter, tick * 0.01, 1.5, 0);
                g.vfx.pushTrailPoint(manualTrail, tick * 0.02, 1.0, 0);
              }
              if (tick === 45) {
                expect(g.vfx.stopEmitter(emitter)).toBe(true);
                expect(g.vfx.stopEmitter(emitter)).toBe(false);
                expect(g.vfx.detachTrail(manualTrail)).toBe(true);
                expect(g.vfx.detachTrail(manualTrail)).toBe(false);
              }
              if (tick === 90) {
                g.vfx.clear();
                expect(g.vfx.setEmitterPosition(emitter, 0, 0, 0)).toBe(false);
                expect(g.vfx.pushTrailPoint(trail, 0, 0, 0)).toBe(false);
              }
            },
          });
        },
      );

    const vfxGameA = buildTestGame(true);
    const vfxGameB = buildTestGame(true);
    const baselineGame = buildTestGame(false);

    const runSession = async (game: ReturnType<typeof buildTestGame>, recordTrace: boolean) => {
      const s = await createHeadlessGame({
        game,
        rootDir: ROOT_DIR,
        seed: 777,
        recordTrace,
        checkpointIntervalTicks: 30,
      });
      try {
        s.step(30);
        await s.call('fireVfx');
        s.step(90);
        return {
          hash: s.stateHash(),
          trace: recordTrace ? s.exportTrace() : null,
        };
      } finally {
        await s.dispose();
      }
    };

    const resA = await runSession(vfxGameA, true);
    const resB = await runSession(vfxGameB, false);
    const resBase = await runSession(baselineGame, false);

    expect(resA.hash).toBe(resB.hash);
    expect(resA.hash).toBe(resBase.hash);

    const det = await verifyDeterminism({ game: vfxGameA, rootDir: ROOT_DIR }, resA.trace!);
    expect(det.ok).toBe(true);
    expect(det.firstDivergentTick).toBeNull();
    expect(det.entityPoseDiffs).toEqual([]);
  });

  it('keeps Foundry headless determinism identical across runs with triggerVfxDemo, shockwave, and clearVfxDemo', async () => {
    const runFoundryVfx = async () => {
      const s = await createHeadlessGame({
        game: foundryGame,
        scenePath: 'apps/sandbox/public/assets/foundry-breach.gscnb',
        rootDir: ROOT_DIR,
        dim: 3,
        seed: 1337,
      });
      try {
        s.step(20);
        const demo = await s.call('triggerVfxDemo');
        expect(demo.emitterId).toBeGreaterThanOrEqual(1);
        expect(demo.trailId).toBeGreaterThanOrEqual(1);
        s.setInput({ actions: ['shockwave'] });
        s.step(20);
        s.setInput({ actions: [] });
        s.step(20);
        expect(await s.call('clearVfxDemo')).toBe(true);
        s.step(20);
        return s.stateHash();
      } finally {
        await s.dispose();
      }
    };

    const hashA = await runFoundryVfx();
    const hashB = await runFoundryVfx();
    expect(hashA).toBe(hashB);
  }, 60_000);

  it('rotates attachTrail localOffset by entity quaternion [qx, qy, qz, qw] without THREE allocations and detaches when entity dies', () => {
    const vfx = new GameplayVfx();
    const mockVfxSystem = {
      burst: vi.fn((_opts?: unknown) => 10),
      spawnEmitterWithId: vi.fn((id: number, _opts?: unknown) => id),
      setEmitterPosition: vi.fn((_id: number, _x: number, _y: number, _z: number) => true),
      stopEmitter: vi.fn((_id: number) => true),
      spawnTrailWithId: vi.fn((id: number, _opts?: unknown) => id),
      pushTrailPoint: vi.fn((_id: number, _x: number, _y: number, _z: number) => true),
      detachTrail: vi.fn((_id: number) => true),
      clear: vi.fn(() => {}),
    };

    const ctx = {
      headless: false,
      renderer: {
        getVfxSystem: () => mockVfxSystem,
      },
    } as unknown as EngineGameHostContext;

    const entityA = (((1 << 16) | 10) >>> 0) as Entity;
    const entityB = (((1 << 16) | 11) >>> 0) as Entity;

    let entityAAlive = true;
    const poseMap = new Map<number, readonly [number, number, number, number, number, number, number]>([
      // 90 deg rotation around +Y: localOffset [1, 0, 0] -> world delta [0, 0, -1]
      [entityA, [10, 2, -5, 0, Math.SQRT1_2, 0, Math.SQRT1_2]],
      // 90 deg rotation around +Z: localOffset [1, 0, 0] -> world delta [0, 1, 0]
      [entityB, [-3, 4, 7, 0, 0, Math.SQRT1_2, Math.SQRT1_2]],
    ]);

    const mockWorld: GameplayVfxWorldReader = {
      readPose: vi.fn((e: Entity, out: Float32Array) => {
        if (e === entityA && !entityAAlive) return false;
        const p = poseMap.get(e);
        if (!p) return false;
        out.set(p);
        return true;
      }),
    };

    vfx.bindContext(ctx);
    const e1 = vfx.spawnEmitter({ preset: 'flame', position: { x: 1, y: 2, z: 3 } as never });
    expect(vfx.setEmitterPosition(e1, 4, 5, 6)).toBe(true);
    const tA = vfx.attachTrail(entityA, { preset: 'spark', localOffset: [1, 0, 0] });
    const tB = vfx.attachTrail(entityB, { preset: 'flame', localOffset: [1, 0, 0] });
    expect(vfx.burst({ preset: 'shockwave', position: [0, 0.9, 4] })).toBe(3);

    // First flush: drains queued commands + transforms localOffsets by entity quaternions
    vfx.flush(ctx, mockWorld);
    expect(mockVfxSystem.spawnEmitterWithId).toHaveBeenCalledWith(
      e1,
      expect.objectContaining({ preset: 'flame', position: [1, 2, 3] }),
    );
    expect(mockVfxSystem.setEmitterPosition).toHaveBeenCalledWith(e1, 4, 5, 6);
    expect(mockVfxSystem.burst).toHaveBeenCalledWith(
      expect.objectContaining({ preset: 'shockwave', position: [0, 0.9, 4], count: 3 }),
    );
    expect(mockVfxSystem.spawnTrailWithId).toHaveBeenCalledTimes(2);

    expect(mockVfxSystem.pushTrailPoint).toHaveBeenCalledTimes(2);
    const callA = mockVfxSystem.pushTrailPoint.mock.calls[0]!;
    expect(callA[0]).toBe(tA);
    expect(callA[1]).toBeCloseTo(10, 5);
    expect(callA[2]).toBeCloseTo(2, 5);
    expect(callA[3]).toBeCloseTo(-6, 5);

    const callB = mockVfxSystem.pushTrailPoint.mock.calls[1]!;
    expect(callB[0]).toBe(tB);
    expect(callB[1]).toBeCloseTo(-3, 5);
    expect(callB[2]).toBeCloseTo(5, 5);
    expect(callB[3]).toBeCloseTo(7, 5);

    // Entity A dies -> readPose returns false -> detachTrail(tA) called cleanly
    mockVfxSystem.pushTrailPoint.mockClear();
    entityAAlive = false;
    vfx.flush(ctx, mockWorld);

    expect(mockVfxSystem.detachTrail).toHaveBeenCalledTimes(1);
    expect(mockVfxSystem.detachTrail).toHaveBeenCalledWith(tA);
    expect(mockVfxSystem.pushTrailPoint).toHaveBeenCalledTimes(1);
    expect(mockVfxSystem.pushTrailPoint).toHaveBeenCalledWith(tB, expect.closeTo(-3, 5), expect.closeTo(5, 5), expect.closeTo(7, 5));

    // Subsequent flush does not re-detach tA
    mockVfxSystem.detachTrail.mockClear();
    mockVfxSystem.pushTrailPoint.mockClear();
    vfx.flush(ctx, mockWorld);
    expect(mockVfxSystem.detachTrail).not.toHaveBeenCalled();
    expect(mockVfxSystem.pushTrailPoint).toHaveBeenCalledTimes(1);

    // Dispose clears active renderer VFX system cleanly
    vfx.dispose();
    expect(mockVfxSystem.clear).toHaveBeenCalledTimes(1);
  });
});
