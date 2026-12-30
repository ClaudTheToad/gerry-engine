import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as zlib from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertNoPrototypePollution,
  buildCookerArgs,
  computeTruthManifest,
  cookBundle,
  cookScene,
  diagnoseError,
  diffTraces,
  inspectAssetOrScene,
  loadEmbeddedReleaseManifest,
  loadSchema,
  lookupDocs,
  patchSceneFile,
  queryDeepTheoryBridge,
  querySchemaPointer,
  resolveAssetCookerPath,
  runCli,
  runCookCommand,
  runCookProgrammatic,
  runSim,
  runSimCommand,
} from '../src/index.mjs';
import { resolveEmbeddedManifestPath } from '../src/lock.mjs';
import { buildGcolArtifacts } from '../../../tools/asset-cooker/gcol/write-gcol.mjs';
import { loadCollisionMaterials } from '../../../tools/asset-cooker/gcol/materials.mjs';
import { buildProceduralCapsuleWormGlb } from '../../../tools/asset-cooker/gltf/synth-fixtures.mjs';
import { cookVat } from '../../../tools/asset-cooker/vat/bake.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const CLI_BIN = resolve(REPO_ROOT, 'packages/cli/bin/gerry.mjs');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeSyntheticKtx2(width = 256, height = 128, mipLevels = 2, scheme = 2): Buffer {
  const minBytes = 80 + mipLevels * 24;
  const buf = Buffer.alloc(minBytes + 32, 0);
  const magic = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < magic.length; i++) buf[i] = magic[i]!;
  buf.writeUInt32LE(4, 16); // typeSize
  buf.writeUInt32LE(width, 20);
  buf.writeUInt32LE(height, 24);
  buf.writeUInt32LE(1, 32); // layers
  buf.writeUInt32LE(1, 36); // faces
  buf.writeUInt32LE(mipLevels, 40);
  buf.writeUInt32LE(scheme, 44);
  return buf;
}

function makeTrace(overrides: Record<string, unknown> = {}) {
  return {
    schema: 'gerry.trace/1',
    abiVersion: 3,
    dim: 3,
    seed: 101,
    sceneHash: '0x0000000000000001',
    deterministicWasm: true,
    ticks: [
      { tick: 0, actions: ['MoveForward'] },
      { tick: 1, actions: ['MoveForward'], axes: { moveX: 0, moveY: 1 } },
      { tick: 2, axes: { moveX: 0.5, moveY: 0 } },
    ],
    checkpoints: [
      { tick: 1, stateHash: '0x00000000000000aa', entityCount: 4, awakeBodies: 2 },
      { tick: 3, stateHash: '0x00000000000000bb', entityCount: 4, awakeBodies: 2 },
    ],
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Phase 1 CLI modules & Phase 0 CLI/cooker fixes', () => {
  it('computes 5-way truth manifest in monorepo and safely degrades monorepo checks outside monorepo', async () => {
    const monoTruth = await computeTruthManifest({ root: REPO_ROOT, runCargo: false });
    expect(monoTruth.schema).toBe('gerry.truth-manifest/1');
    expect(monoTruth.isMonorepo).toBe(true);
    expect(monoTruth.abiHash).toMatch(/^[0-9a-f]{64}$/);
    expect(monoTruth.schemaHash).toMatch(/^[0-9a-f]{64}$/);
    expect(monoTruth.contextHash).toMatch(/^[0-9a-f]{64}$/);
    expect(monoTruth.cookerHash).toMatch(/^[0-9a-f]{64}$/);
    expect(monoTruth.truthHash).toMatch(/^[0-9a-f]{64}$/);
    expect(monoTruth.parity.cooker.applicable).toBe(true);
    expect(monoTruth.parity.cooker.ok).toBe(true);
    expect(monoTruth.parity.schemas.applicable).toBe(true);
    expect(monoTruth.parity.schemas.ok).toBe(true);

    // Simulated missing cargo never throws or marks truth manifest failed
    const noCargoTruth = await computeTruthManifest({
      root: REPO_ROOT,
      spawnSync: () => ({ error: new Error('ENOENT'), status: null }),
    });
    expect(noCargoTruth.parity.abi.applicable).toBe(false);
    expect(noCargoTruth.parity.abi.ok).toBeNull();
    expect(noCargoTruth.ok).toBe(true);

    // Consumer game project outside monorepo reports applicable: false for monorepo checks
    const consumer = makeTempDir('gerry-consumer-truth-');
    writeFileSync(join(consumer, 'package.json'), JSON.stringify({ name: 'my-game', version: '1.0.0' }), 'utf8');
    writeFileSync(join(consumer, 'AGENTS.md'), '# My Game\n', 'utf8');
    const consumerTruth = await computeTruthManifest({ root: consumer });
    expect(consumerTruth.isMonorepo).toBe(false);
    expect(consumerTruth.ok).toBe(true);
    expect(consumerTruth.parity.abi.applicable).toBe(false);
    expect(consumerTruth.parity.schemas.applicable).toBe(false);
    expect(consumerTruth.parity.context.applicable).toBe(false);
    expect(consumerTruth.parity.cooker.applicable).toBe(false);
    expect(consumerTruth.schemaHash).toMatch(/^[0-9a-f]{64}$/);

    // CLI `gerry doc truth --no-cargo --json`
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));
    expect(await runCli(['doc', 'truth', '--root', consumer, '--no-cargo', '--json'])).toBe(0);
    const env = JSON.parse(logs.at(-1)!);
    expect(env.schemaVersion).toBe(1);
    expect(env.command).toBe('doc truth');
    expect(env.ok).toBe(true);
  }, 20_000);

  it('supports lookupDocs (excluding holdout), querySchemaPointer, diagnoseError (root-cause sort + md fallback), and env-gated deepTheory', () => {
    // 1. JSON Pointer sub-schema slicer
    const sliced = querySchemaPointer('gerry-scene.v1.schema.json#/$defs/SceneEntitySpec', {
      root: REPO_ROOT,
    });
    expect(sliced.ok).toBe(true);
    expect(sliced.found).toBe(true);
    expect(sliced.schema).toBe('gerry-scene.v1.schema.json');
    expect(sliced.pointer).toBe('/$defs/SceneEntitySpec');
    expect(sliced.value).toBeTruthy();

    const missingPtr = querySchemaPointer('gerry-scene.v1.schema.json#/$defs/DoesNotExist', {
      root: REPO_ROOT,
    });
    expect(missingPtr.ok).toBe(false);
    expect(missingPtr.found).toBe(false);
    expect(Array.isArray(missingPtr.availableKeys)).toBe(true);

    // 2. Causal root-cause sorting in diagnoseError (with docs/agent/errors.md fallback in temp root)
    const fallbackRoot = makeTempDir('gerry-diag-fallback-');
    mkdirSync(join(fallbackRoot, 'docs/agent'), { recursive: true });
    writeFileSync(
      join(fallbackRoot, 'docs/agent/errors.md'),
      readFileSync(resolve(REPO_ROOT, 'docs/agent/errors.md'), 'utf8'),
      'utf8',
    );
    const diagRes = diagnoseError(
      ['GE_CLI_ERROR', 'GE_SIM_ERROR', 'GE_E009', 'GE_REF_NON_LOCAL'],
      { root: fallbackRoot },
    );
    expect(diagRes.ok).toBe(true);
    expect(['error-graph', 'errors-md-fallback']).toContain(diagRes.source);
    const orderedCodes = diagRes.matches.map((m) => (m as { code: string }).code);
    expect(orderedCodes.indexOf('GE_REF_NON_LOCAL')).toBeLessThan(orderedCodes.indexOf('GE_SIM_ERROR'));
    expect(orderedCodes.indexOf('GE_E009')).toBeLessThan(orderedCodes.indexOf('GE_CLI_ERROR'));

    // 3. Strict exclusion of scripts/eval/holdout/
    const holdoutProj = makeTempDir('gerry-holdout-guard-');
    mkdirSync(join(holdoutProj, 'scripts/eval/holdout'), { recursive: true });
    mkdirSync(join(holdoutProj, 'packages/demo/src'), { recursive: true });
    writeFileSync(
      join(holdoutProj, 'scripts/eval/holdout/secret-task.ts'),
      'export function holdoutSecretTokenXYZ() { return 42; }\n',
      'utf8',
    );
    writeFileSync(
      join(holdoutProj, 'packages/demo/src/public.ts'),
      'export function publicHelperXYZ() { return 1; }\n',
      'utf8',
    );
    const lookupRes = lookupDocs('XYZ', { root: holdoutProj });
    expect(lookupRes.hits.some((h) => String(h.heading).includes('publicHelperXYZ'))).toBe(true);
    expect(lookupRes.hits.some((h) => String(h.source).includes('holdout'))).toBe(false);
    expect(lookupRes.hits.some((h) => String(h.heading).includes('holdoutSecretTokenXYZ'))).toBe(false);
    expect(() => lookupDocs('scripts/eval/holdout/secret', { root: holdoutProj })).toThrow(/holdout/i);

    // 4. Env-var gated deepTheory bridge
    const noLib = queryDeepTheoryBridge('BVH', { env: {} });
    expect(noLib).toEqual({ available: false, reason: 'No local tech library configured' });

    const fakeCliDir = makeTempDir('gerry-fake-lib-');
    const fakeCli = join(fakeCliDir, 'lib-cli.mjs');
    writeFileSync(fakeCli, 'console.log("ok");', 'utf8');
    const withLib = queryDeepTheoryBridge('spatial', {
      env: { GERRY_TECH_LIBRARY_CLI: fakeCli },
      spawnSync: () => ({
        status: 0,
        stdout: JSON.stringify({ results: [{ book_id: 'ericson', title: 'RTCD' }] }),
      }),
    });
    expect(withLib.available).toBe(true);
    expect(withLib.results).toEqual({ results: [{ book_id: 'ericson', title: 'RTCD' }] });
  }, 20_000);

  it('atomically patches .gscene.json via patchSceneFile with prototype-pollution, --root, SAT overlap, and dryRun guards', async () => {
    const root = makeTempDir('gerry-scene-patch-');
    const outside = makeTempDir('gerry-scene-patch-outside-');
    mkdirSync(join(root, 'assets'), { recursive: true });
    mkdirSync(join(root, 'scenes'), { recursive: true });

    const matTable = loadCollisionMaterials();
    const { blob: gcolBlob } = buildGcolArtifacts(
      [
        {
          kind: 1,
          name: 'Wall',
          materialName: 'concrete',
          flags: 1,
          aabbMin: [10, 0, 10],
          aabbMax: [14, 4, 14],
          box: { center: [12, 2, 12], halfExtents: [2, 2, 2], quatXyzw: [0, 0, 0, 1] },
        },
      ],
      matTable,
      { dim: 3 },
    );
    writeFileSync(join(root, 'assets/arena.gcol'), gcolBlob);
    writeFileSync(join(root, 'assets/hum.gab'), Buffer.from('GAB'));
    writeFileSync(join(root, 'assets/env.glb'), buildProceduralCapsuleWormGlb());

    const scenePath = join(root, 'scenes/level.gscene.json');
    const initialScene = {
      schema: 'gerry.scene/1',
      dim: 3,
      collision: { gcol: '/assets/arena.gcol' },
      assets: {
        shapes: {
          crate: { kind: 'box', dims: [0.5, 0.5, 0.5] },
        },
        sounds: {
          hum: '/assets/hum.gab',
        },
      },
      entities: [{ id: 'crate_a', shape: 'crate', position: [0, 0.5, 0] }],
      lights: [{ id: 'key', type: 'point', color: '#ffffff', intensity: 2, radius: 8, position: [0, 4, 0] }],
      cameras: { main: { position: [0, 3, 8], lookAt: [0, 1, 0], fov: 60 } },
      audio: { emitters: [{ id: 'ambient_hum', sound: 'hum', bus: 'ambience' }] },
    };
    writeFileSync(scenePath, JSON.stringify(initialScene, null, 2), 'utf8');
    writeFileSync(join(outside, 'outside.gscene.json'), JSON.stringify(initialScene), 'utf8');

    // Prototype pollution payloads rejected cleanly without modifying file
    const pollutedParsed = JSON.parse('{"op":"upsert_entity","entity":{"id":"bad","__proto__":{"polluted":true}}}');
    expect(() => assertNoPrototypePollution(pollutedParsed)).toThrow(/prototype pollution/i);
    await expect(
      patchSceneFile(scenePath, pollutedParsed, { root }),
    ).rejects.toThrow(/prototype pollution/i);
    await expect(
      patchSceneFile(scenePath, { op: 'upsert_entity', entity: { id: 'constructor', shape: 'crate' } }, { root }),
    ).rejects.toThrow(/prototype pollution/i);

    // Path traversal outside --root rejected
    await expect(
      patchSceneFile(join(outside, 'outside.gscene.json'), { op: 'remove_entity', id: 'crate_a' }, { root }),
    ).rejects.toThrow(/escaping --root/i);

    // Dry-run does not modify file
    const dryRes = await patchSceneFile(
      scenePath,
      { op: 'move_entity', id: 'crate_a', position: [2, 0.5, 0] },
      { root, dryRun: true },
    );
    expect(dryRes.ok).toBe(true);
    expect(dryRes.dryRun).toBe(true);
    expect(dryRes.wroteFile).toBe(false);
    expect(dryRes.changed).toBe(true);
    expect(JSON.parse(readFileSync(scenePath, 'utf8')).entities[0].position).toEqual([0, 0.5, 0]);

    // SAT overlap check blocks overlapping entity when rejectOverlaps/strict is enabled
    const overlapRes = await patchSceneFile(
      scenePath,
      { op: 'upsert_entity', entity: { id: 'inside_wall', shape: 'crate', position: [12, 2, 12] } },
      { root, rejectOverlaps: true },
    );
    expect(overlapRes.ok).toBe(false);
    expect(overlapRes.wroteFile).toBe(false);
    expect(overlapRes.diagnostics.some((d) => d.code === 'GE_INSPECT_ENTITY_GCOL_OVERLAP')).toBe(true);
    expect(JSON.parse(readFileSync(scenePath, 'utf8')).entities).toHaveLength(1);

    // Valid multi-op patch across all 7 operation kinds
    const applied = await patchSceneFile(
      scenePath,
      [
        { op: 'upsert_entity', entity: { id: 'crate_b', shape: 'crate', position: [-3, 0.5, 0] } },
        { op: 'move_entity', id: 'crate_a', delta: [1, 0, 0] },
        { op: 'set_static_chunk', chunk: { id: 'chunk0', url: '/assets/env.glb', collision: 'none' } },
        { op: 'set_light', light: { id: 'fill', type: 'point', color: '#88ccff', intensity: 4, radius: 10, position: [2, 3, 2] } },
        { op: 'set_camera', target: 'main', camera: { position: [0, 4, 10], lookAt: [0, 1, 0], fov: 55 } },
        { op: 'set_audio_emitter', emitter: { id: 'ambient_hum', sound: 'hum', bus: 'ambience', gain: 0.4 } },
        { op: 'remove_entity', id: 'crate_b' },
      ],
      { root },
    );
    expect(applied.ok).toBe(true);
    expect(applied.wroteFile).toBe(true);
    const updated = JSON.parse(readFileSync(scenePath, 'utf8'));
    expect(updated.entities.map((e: { id: string }) => e.id)).toEqual(['crate_a']);
    expect(updated.entities[0].position).toEqual([1, 0.5, 0]);
    expect(updated.lights).toHaveLength(2);
    expect(updated.cameras.main.fov).toBe(55);
  }, 20_000);

  it('diffs two gerry.trace/1 files deterministically via diffTraces and CLI', async () => {
    const dir = makeTempDir('gerry-trace-diff-');
    const aPath = join(dir, 'a.trace.json');
    const bPath = join(dir, 'b.trace.json');
    const traceA = makeTrace();
    const traceB = makeTrace({
      ticks: [
        { tick: 0, actions: ['MoveForward'] },
        { tick: 1, actions: ['Jump'], axes: { moveX: 0, moveY: 1 } },
        { tick: 2, axes: { moveX: 0.5, moveY: 0 } },
      ],
      checkpoints: [
        { tick: 1, stateHash: '0x00000000000000aa', entityCount: 4, awakeBodies: 2 },
        { tick: 3, stateHash: '0x00000000000000ff', entityCount: 5, awakeBodies: 3 },
      ],
    });
    writeFileSync(aPath, JSON.stringify(traceA), 'utf8');
    writeFileSync(bPath, JSON.stringify(traceB), 'utf8');

    const same = diffTraces(aPath, aPath, { root: dir });
    expect(same.identical).toBe(true);
    expect(same.firstDivergingTick).toBeNull();

    const diff = diffTraces(aPath, bPath, {
      root: dir,
      entitiesA: [{ entity: 1, sceneId: 'hero', x: 0, y: 1, z: 0 }],
      entitiesB: [{ entity: 1, sceneId: 'hero', x: 2.5, y: 1, z: 0 }],
      oracleA: { findings: [] },
      oracleB: { findings: [{ category: 'penetration', severity: 'error', sceneId: 'hero', message: 'hit' }] },
    });
    expect(diff.identical).toBe(false);
    expect(diff.firstInputDivergenceTick).toBe(1);
    expect(diff.firstCheckpointDivergenceTick).toBe(3);
    expect(diff.firstDivergingTick).toBe(1);
    expect(diff.stateHashDelta.finalEqual).toBe(false);
    expect(diff.entityPoseDeltas[0]?.deltaM).toBeCloseTo(2.5, 4);
    expect(diff.oracleDelta?.onlyInB).toHaveLength(1);

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));
    expect(await runCli(['trace', 'diff', aPath, bPath, '--root', dir, '--assert-identical', '--json'])).toBe(1);
    const env = JSON.parse(logs.at(-1)!);
    expect(env.ok).toBe(false);
    expect(env.diagnostics[0]?.code).toBe('GE_TRACE_DIVERGED');
  }, 20_000);

  it('uses stdio: pipe in cook.mjs, exports runCookProgrammatic & ktx2/gltf/self-test, and aligns formatCookerEnvelope', async () => {
    // 1. cook.mjs never uses stdio: 'inherit'
    const capturedCalls: Array<Record<string, unknown>> = [];
    const mockSpawn = (_cmd: string, _args: string[], opts: Record<string, unknown>) => {
      capturedCalls.push(opts);
      return {
        status: 0,
        stdout: JSON.stringify({ schemaVersion: 1, command: 'self-test', ok: true, diagnostics: [], summary: { status: 'ok' } }),
        stderr: '',
      };
    };
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));

    const cliExit = await runCookCommand(['self-test', '--json'], { spawnSync: mockSpawn });
    expect(cliExit).toBe(0);
    expect(capturedCalls[0]?.stdio).toBe('pipe');

    // Programmatic silent wrapper never writes to console.log
    const prevLen = logs.length;
    const progEnv = await runCookProgrammatic(['self-test'], { spawnSync: mockSpawn });
    expect(progEnv.ok).toBe(true);
    expect(logs.length).toBe(prevLen);

    // 2. buildCookerArgs supports ktx2, gltf, self-test
    expect(buildCookerArgs('ktx2', ['a.png', 'a.ktx2', '--mode', 'etc1s', '--normal-map', '--colorspace', 'linear']).cookerArgs).toEqual([
      '--cook-ktx2',
      'a.png',
      'a.ktx2',
      '--mode',
      'etc1s',
      '--normal-map',
      '--colorspace',
      'linear',
    ]);
    expect(buildCookerArgs('gltf', ['a.glb', 'b.glb']).cookerArgs).toEqual(['--cook-gltf', 'a.glb', 'b.glb']);
    expect(buildCookerArgs('self-test', []).cookerArgs).toEqual(['--self-test']);

    // 3. formatCookerEnvelope includes path on GE_COOK_WARN/GE_COOK_ERROR, sorts diagnostics, normalizes POSIX paths
    const cookerCliMod = (await import('../../../tools/asset-cooker/cli.mjs')) as unknown as {
      formatCookerEnvelope: (opts: Record<string, unknown>) => {
        summary: { outPath: string };
        diagnostics: Array<{ code: string; path: string }>;
      };
    };
    const workDir = makeTempDir('gerry-cooker-env-align-');
    const envOut = cookerCliMod.formatCookerEnvelope({
      command: 'cook collision',
      ok: false,
      baseDir: workDir,
      summary: {
        outPath: join(workDir, 'sub', 'out.gcol'),
        warnings: ['Mesh warning A'],
      },
      diagnostics: [
        { code: 'GE_COOK_INFO', severity: 'info', path: join(workDir, 'a.glb'), message: 'info msg' },
        { code: 'GE_COOK_ERROR', severity: 'error', message: 'fatal error' },
      ],
    });
    expect(envOut.summary.outPath).toBe('sub/out.gcol');
    expect(envOut.diagnostics.map((d: { code: string }) => d.code)).toEqual([
      'GE_COOK_ERROR',
      'GE_COOK_WARN',
      'GE_COOK_INFO',
    ]);
    expect(envOut.diagnostics[0]?.path).toBe('/');
    expect(envOut.diagnostics[1]?.path).toBe('/');
    expect(envOut.diagnostics[2]?.path).toBe('a.glb');
  }, 20_000);

  it('inspects .ktx2 and .vat.json passively and filters scene ot via --entity, --kind, and --aabb', async () => {
    const dir = makeTempDir('gerry-inspect-ext-');
    mkdirSync(join(dir, 'assets'), { recursive: true });
    mkdirSync(join(dir, 'vat'), { recursive: true });

    // 1. .ktx2 inspect
    const ktx2Path = join(dir, 'assets/albedo.ktx2');
    writeFileSync(ktx2Path, makeSyntheticKtx2(512, 256, 3, 2));
    const ktx2Res = await inspectAssetOrScene(ktx2Path, { root: dir });
    expect(ktx2Res.ok).toBe(true);
    expect(ktx2Res.summary.kind).toBe('ktx2');
    expect(ktx2Res.summary.width).toBe(512);
    expect(ktx2Res.summary.height).toBe(256);

    // 2. .vat.json inspect
    const wormGlb = join(dir, 'vat/worm.glb');
    writeFileSync(wormGlb, buildProceduralCapsuleWormGlb());
    const scMode = typeof zlib.zstdCompressSync === 'function' ? 'zstd' : 'none';
    const vatRes = await cookVat(wormGlb, join(dir, 'vat/worm_cooked'), {
      clips: 'idle:loop,walk:loop',
      fps: '30',
      budget: 'desktop',
      normals: 'oct8',
      precision: 'f16',
      supercompression: scMode,
      rootMotion: 'strip-xz',
    });
    const inspectedVat = await inspectAssetOrScene(vatRes.jsonPath, { root: dir });
    expect(inspectedVat.ok).toBe(true);
    expect(inspectedVat.summary.kind).toBe('vat');
    expect(inspectedVat.summary.clipTableHash).toMatch(/^0x[0-9a-f]{8}$/);

    // 3. Targeted filters on 65-entity scene
    const entities = Array.from({ length: 65 }, (_, idx) => ({
      id: `crate_${String(idx).padStart(3, '0')}`,
      shape: 'crate',
      position: [idx * 4 - 20, 0.5, 0],
    }));
    const scenePath = join(dir, 'many.gscene.json');
    writeFileSync(
      scenePath,
      JSON.stringify({
        schema: 'gerry.scene/1',
        dim: 3,
        assets: { shapes: { crate: { kind: 'box', dims: [0.5, 0.5, 0.5] } } },
        entities,
      }),
      'utf8',
    );

    const byEntity = await inspectAssetOrScene(scenePath, { root: dir, entity: 'crate_062' });
    expect(byEntity.summary.ot).toHaveLength(1);
    expect(byEntity.summary.ot[0]?.id).toBe('entity:crate_062');
    expect(byEntity.summary.otTotalCount).toBe(65);
    expect(byEntity.summary.otTruncated).toBe(false);

    const byKind = await inspectAssetOrScene(scenePath, { root: dir, kind: 'gcol-shape' });
    expect(byKind.summary.ot).toHaveLength(0);

    // Negative coordinate AABB filter via CLI args
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));
    expect(
      await runCli([
        'inspect',
        scenePath,
        '--root',
        dir,
        '--kind',
        'entity',
        '--aabb',
        '-22,-2,-2,-10,2,2',
        '--json',
      ]),
    ).toBe(0);
    const aabbEnv = JSON.parse(logs.at(-1)!);
    expect(aabbEnv.summary.ot.length).toBeGreaterThan(0);
    expect(aabbEnv.summary.ot.length).toBeLessThan(10);
  }, 20_000);

  it('runs full SpatialOracle.runAll, snapshot summary, audioEvents, --audio-dsp, and lazy MCP dispatchers', async () => {
    const dir = makeTempDir('gerry-sim-phase0-');
    const entry = join(dir, 'game.mjs');
    writeFileSync(entry, 'export default { step() {} };', 'utf8');

    const observedOpts: Array<Record<string, unknown>> = [];
    const richFactory = async (opts: Record<string, unknown>) => {
      observedOpts.push(opts);
      return {
        dim: opts.dim,
        seed: opts.seed,
        audioEvents: [{ kind: 'play2d', tick: 0, voiceId: 1, soundId: 2, bus: 'combat', gain: 0.8, pitch: 1, loop: false }],
        step() {},
        stateHash: () => '0x1234',
        snapshot: () => ({
          tick: 10,
          frame: 11,
          entities: [
            { entity: 1, index: 0, sceneId: 'player', shapeKind: 'capsule', x: 0, y: 1, z: 0, vx: 0, vy: 0, vz: 0, scale: 1, sensor: false, kinematic: false },
          ],
          audioEvents: [{ kind: 'play2d', tick: 0, voiceId: 1, soundId: 2, bus: 'combat', gain: 0.8, pitch: 1, loop: false }],
          stats: { bodies: 1, bodyCapacity: 64, droppedCommands: 0 },
          diagnostics: [],
        }),
        audioProof: () => ({
          enabled: Boolean(opts.audioDsp),
          telemetry: { activeVoices: 1, underruns: 0, droppedPackets: 0, peakL: 0.4, peakR: 0.4 },
          metrics: { peakL: 0.4, peakR: 0.4, rmsL: 0.2, rmsR: 0.2, stereoDiffEnergy: 0.05, clippedSamples: 0, nonFiniteSamples: 0, totalFrames: 768 },
        }),
        oracle: () => ({
          checkSpawns: () => [],
          runAll: () => ({
            ok: false,
            summary: { total: 5, errors: 4, warnings: 1, checkedEntities: 1 },
            findings: [
              { category: 'spawn_in_solid', severity: 'error', sceneId: 'a', message: 'in solid' },
              { category: 'nav_disconnected', severity: 'error', index: 0, message: 'nav split' },
              { category: 'settle_drift', severity: 'warn', sceneId: 'b', message: 'drifted' },
              { category: 'penetration', severity: 'error', sceneId: 'c', message: 'penetrated' },
              { category: 'raycast_self_hit', severity: 'error', sceneId: 'd', message: 'self hit' },
            ],
            diagnostics: [{ code: 'GE_E009', severity: 'warn', phase: 'world', message: 'scale mismatch' }],
          }),
        }),
        dispose() {},
      };
    };

    const simRes = await runSim(
      {
        entry,
        cwd: dir,
        ticks: 10,
        spatialCheck: true,
        audioDsp: true,
        settleTicks: 15,
        navPairs: [[0, 0, 5, 5]],
      },
      { createHeadlessGame: richFactory },
    );

    expect(observedOpts[0]?.audioDsp).toBe(true);
    expect(simRes.ok).toBe(false);
    expect(simRes.summary.snapshot).toMatchObject({ entityCount: 1, tick: 10 });
    expect(simRes.summary.audioEvents).toHaveLength(1);
    expect(simRes.summary.audioProof).toMatchObject({ enabled: true });
    const oracleObj = simRes.summary.oracle as { findings: Array<{ category: string }> };
    const oracleCategories = oracleObj.findings.map((f) => f.category);
    expect(oracleCategories).toEqual([
      'spawn_in_solid',
      'nav_disconnected',
      'settle_drift',
      'penetration',
      'raycast_self_hit',
    ]);
    expect(simRes.diagnostics.some((d) => d.code === 'GE_SIM_SPATIAL_RAYCAST_SELF_HIT')).toBe(true);
    expect(simRes.diagnostics.some((d) => d.code === 'GE_SIM_SPATIAL_NAV_DISCONNECTED')).toBe(true);
    expect(simRes.diagnostics.some((d) => d.code === 'GE_E009')).toBe(true);

    // CLI --audio-dsp flag parsing
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));
    const exitSim = await runSimCommand(
      [entry, '--ticks', '5', '--audio-dsp', '--spatial-check', '--json'],
      { cwd: dir, createHeadlessGame: richFactory },
    );
    expect(exitSim).toBe(1);
    const simEnv = JSON.parse(logs.at(-1)!);
    expect(simEnv.summary.audioProof.enabled).toBe(true);

    // Optional visual/live/mcp dispatchers report GE_CLI_OPTIONAL_PKG_MISSING cleanly when absent, or delegate when present
    expect(await runCli(['visual', '--json'], { cwd: dir, loadMcpModule: () => null })).toBe(1);
    expect(JSON.parse(logs.at(-1)!).diagnostics[0]?.code).toBe('GE_CLI_OPTIONAL_PKG_MISSING');

    const delegated = await runCli(['mcp', '--stdio'], {
      cwd: dir,
      loadMcpModule: async () => ({
        runCliSubcommand: async (cmd: string) => (cmd === 'mcp' ? 0 : 1),
      }),
    });
    expect(delegated).toBe(0);

    // Keep CLI bin help smoke check working
    const helpProc = spawnSync(process.execPath, [CLI_BIN, '--help'], { encoding: 'utf8' });
    expect(helpProc.status).toBe(0);
    expect(helpProc.stdout).toContain('gerry doc <truth|lookup|schema|diagnose>');
    expect(helpProc.stdout).toContain('gerry scene patch');
    expect(helpProc.stdout).toContain('gerry trace diff');
  }, 20_000);

  it('resolves CLI schemas, cooker, release-manifest, and docs standalone via workspace node_modules and GERRY_CLI_ROOT', async () => {
    const ws = makeTempDir('gerry-cli-standalone-ws-');
    const customCliRoot = makeTempDir('gerry-cli-env-root-');
    const wsCliDir = join(ws, 'node_modules/@gerry-engine/cli');
    mkdirSync(join(wsCliDir, 'schemas'), { recursive: true });
    mkdirSync(join(wsCliDir, 'cooker'), { recursive: true });
    mkdirSync(join(wsCliDir, 'docs/agent'), { recursive: true });
    writeFileSync(
      join(wsCliDir, 'schemas/custom.v1.schema.json'),
      JSON.stringify({ type: 'object', $defs: { WsWidget: { type: 'string' } } }),
      'utf8',
    );
    writeFileSync(
      join(wsCliDir, 'release-manifest.json'),
      JSON.stringify({ engine: '0.4.0-ws', files: [] }),
      'utf8',
    );
    writeFileSync(join(wsCliDir, 'cooker/cli.mjs'), 'export function main() {}\n', 'utf8');
    writeFileSync(
      join(wsCliDir, 'docs/agent/errors.md'),
      '| `GE_WS_TEST` | error | sim | workspace error | fix ws |\n',
      'utf8',
    );
    writeFileSync(join(wsCliDir, 'docs/agent/recipe-3d.md'), '# WS Recipe3DMarkerToken\n', 'utf8');

    expect(querySchemaPointer('custom.v1.schema.json#/$defs/WsWidget', { root: ws }).found).toBe(true);
    expect(resolveEmbeddedManifestPath({ rootDir: ws })).toBe(join(wsCliDir, 'release-manifest.json'));
    expect(loadEmbeddedReleaseManifest(resolveEmbeddedManifestPath({ rootDir: ws })).engine).toBe('0.4.0-ws');
    expect(resolveAssetCookerPath({ projectRoot: ws })).toBe(join(wsCliDir, 'cooker/cli.mjs'));
    expect(lookupDocs('Recipe3DMarkerToken', { root: ws }).hits.length).toBeGreaterThan(0);

    mkdirSync(join(customCliRoot, 'schemas'), { recursive: true });
    mkdirSync(join(customCliRoot, 'cooker'), { recursive: true });
    writeFileSync(
      join(customCliRoot, 'schemas/env.v1.schema.json'),
      JSON.stringify({ type: 'object', $defs: { EnvToken: { type: 'number' } } }),
      'utf8',
    );
    writeFileSync(
      join(customCliRoot, 'release-manifest.json'),
      JSON.stringify({ engine: '0.4.0-env', files: [] }),
      'utf8',
    );
    writeFileSync(join(customCliRoot, 'cooker/cli.mjs'), 'export function main() {}\n', 'utf8');

    const emptyWs = makeTempDir('gerry-cli-empty-ws-');
    const prevCliRoot = process.env.GERRY_CLI_ROOT;
    process.env.GERRY_CLI_ROOT = customCliRoot;
    try {
      expect((loadSchema('env.v1.schema.json') as { $defs: Record<string, unknown> }).$defs).toHaveProperty('EnvToken');
      expect(resolveEmbeddedManifestPath()).toBe(join(customCliRoot, 'release-manifest.json'));
      expect(loadEmbeddedReleaseManifest().engine).toBe('0.4.0-env');
      expect(resolveAssetCookerPath({ projectRoot: emptyWs })).toBe(join(customCliRoot, 'cooker/cli.mjs'));
    } finally {
      if (prevCliRoot === undefined) {
        delete process.env.GERRY_CLI_ROOT;
      } else {
        process.env.GERRY_CLI_ROOT = prevCliRoot;
      }
    }
  });

  it('resolves scene.collision.gcol via scene.assets keys and enforces --root bounds in cook, sim, cooker, and truth-index', async () => {
    const root = makeTempDir('gerry-sec-root-');
    const outside = makeTempDir('gerry-sec-outside-');
    mkdirSync(join(root, 'assets'), { recursive: true });
    mkdirSync(join(root, 'scenes'), { recursive: true });

    // 1. scene.collision.gcol referencing a key inside scene.assets
    const matTable = loadCollisionMaterials();
    const { blob: gcolBlob } = buildGcolArtifacts(
      [
        {
          kind: 1,
          name: 'Floor',
          materialName: 'concrete',
          flags: 1,
          aabbMin: [-5, -1, -5],
          aabbMax: [5, 0, 5],
          box: { center: [0, -0.5, 0], halfExtents: [5, 0.5, 5], quatXyzw: [0, 0, 0, 1] },
        },
      ],
      matTable,
      { dim: 3 },
    );
    writeFileSync(join(root, 'assets/level.gcol'), gcolBlob);
    const scenePath = join(root, 'scenes/keyed.gscene.json');
    writeFileSync(
      scenePath,
      JSON.stringify({
        schema: 'gerry.scene/1',
        dim: 3,
        collision: { gcol: 'arenaGcol' },
        assets: {
          arenaGcol: { url: '/assets/level.gcol' },
          shapes: { crate: { kind: 'box', dims: [0.5, 0.5, 0.5] } },
        },
        entities: [{ id: 'c1', shape: 'crate', position: [0, 0.5, 0] }],
      }),
      'utf8',
    );
    const inspected = await inspectAssetOrScene(scenePath, { root });
    expect(inspected.ok).toBe(true);
    expect(inspected.summary.ot.some((e: { kind: string }) => e.kind === 'gcol-shape')).toBe(true);

    // 2. cookScene & cookBundle refuse outputs escaping --root
    expect(() =>
      cookScene(scenePath, { root, bundle: true, bundleOut: join(outside, 'escape.gscnb') }),
    ).toThrow(/outside --root boundary/i);
    expect(() =>
      cookBundle(scenePath, join(outside, 'escape2.gscnb'), { root }),
    ).toThrow(/outside --root boundary/i);

    // 3. sim.mjs refuses --trace and --wasm-dir escaping --root
    const gameEntry = join(root, 'game.mjs');
    writeFileSync(gameEntry, 'export default { step() {} };', 'utf8');
    const outsideTrace = join(outside, 'out.trace.json');
    writeFileSync(outsideTrace, JSON.stringify(makeTrace()), 'utf8');
    const outsideWasm = join(outside, 'wasm');
    mkdirSync(outsideWasm, { recursive: true });
    await expect(runSim({ entry: gameEntry, root, trace: outsideTrace })).rejects.toThrow(/escaping --root/i);
    await expect(runSim({ entry: gameEntry, root, wasmDir: outsideWasm })).rejects.toThrow(/escaping --root/i);

    // 4. truth-index refuses untrusted dynamic import of <rootDir>/scripts/gen-*.mjs
    const untrustedRepo = makeTempDir('gerry-untrusted-scripts-');
    const markerFile = join(untrustedRepo, 'pwned.txt');
    mkdirSync(join(untrustedRepo, 'scripts'), { recursive: true });
    mkdirSync(join(untrustedRepo, 'tools/asset-cooker'), { recursive: true });
    writeFileSync(join(untrustedRepo, 'tools/asset-cooker/cli.mjs'), '// spoof\n', 'utf8');
    writeFileSync(
      join(untrustedRepo, 'scripts/gen-schemas.mjs'),
      `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(markerFile)}, 'executed'); export function runGenSchemas() { return { ok: true, count: 0 }; }\n`,
      'utf8',
    );
    const untrustedTruth = await computeTruthManifest({ root: untrustedRepo, runCargo: false });
    expect(existsSync(markerFile)).toBe(false);
    expect(untrustedTruth.parity.schemas.applicable).toBe(false);

    // 5. Copied isolated cooker with zero meshoptimizer runs non-meshopt commands cleanly and enforces --root on --cook-bundle --out
    const isolatedCookerDir = join(root, 'standalone-cooker');
    cpSync(resolve(REPO_ROOT, 'packages/cli/cooker'), isolatedCookerDir, { recursive: true });
    const cookerCliBin = join(isolatedCookerDir, 'cli.mjs');
    const ktx2Path = join(root, 'assets/tex.ktx2');
    writeFileSync(ktx2Path, makeSyntheticKtx2(128, 64, 1, 2));
    const ktxProc = spawnSync(
      process.execPath,
      [cookerCliBin, '--inspect-ktx2', ktx2Path, '--root', root, '--json'],
      { encoding: 'utf8', cwd: root },
    );
    expect(ktxProc.status).toBe(0);
    expect(JSON.parse(ktxProc.stdout).summary.width).toBe(128);

    const isolatedBundleProc = spawnSync(
      process.execPath,
      [cookerCliBin, '--cook-bundle', scenePath, '--out', join(root, 'assets/keyed.gscnb'), '--root', root, '--json'],
      { encoding: 'utf8', cwd: root },
    );
    expect(isolatedBundleProc.status).toBe(0);

    const bundleEscProc = spawnSync(
      process.execPath,
      [cookerCliBin, '--cook-bundle', scenePath, '--out', join(outside, 'esc.gscnb'), '--root', root, '--json'],
      { encoding: 'utf8' },
    );
    expect(bundleEscProc.status).toBe(1);
    expect(bundleEscProc.stdout).toMatch(/outside allowed --root boundary/i);
  }, 20_000);
});
