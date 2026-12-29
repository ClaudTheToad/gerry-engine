import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MODE_A_ENTRY_MAX_BYTES } from '../src/constants.mjs';
import {
  cookBundle,
  cookScene,
  inspectDistBundle,
  parseCliArgs,
  runCli,
  runCookCommand,
  runDoctor,
} from '../src/index.mjs';
import {
  GSCNB_ALIGNMENT,
  GSCNB_MAGIC_STR,
  GSCNB_SCHEMA,
  inspectSceneBundle,
  parseSceneBundle,
  unpackSceneBundle,
} from '../../../tools/asset-cooker/bundle/scene-bundle.mjs';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('CLI binary scene bundle (.gscnb) & doctor chunk breakdown', () => {
  it('packs & round-trips gerry.scene/1 via gerry cook bundle and gerry cook scene --bundle with deduplication, #NodeName fragments, and 16B alignment', async () => {
    const root = makeTempDir('gerry-cli-gscnb-');
    const scenesDir = join(root, 'scenes');
    const assetsDir = join(root, 'assets');
    const vatsDir = join(assetsDir, 'vats');
    mkdirSync(scenesDir, { recursive: true });
    mkdirSync(vatsDir, { recursive: true });

    // Non-multiple-of-16 lengths to verify padding & alignment guarantees
    const gcolBytes = new Uint8Array([0x47, 0x43, 0x4f, 0x4c, 0x01, 0x00, 0x00, 0x00, 0x2a]);
    writeFileSync(join(assetsDir, 'arena.gcol'), gcolBytes);

    const propsBytes = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00, 0x11, 0x22, 0x33]);
    writeFileSync(join(assetsDir, 'props.glb'), propsBytes);

    const f32Arr = new Float32Array([1.25, -4.5, 9.75, 16.0]);
    writeFileSync(join(assetsDir, 'probe.bin'), new Uint8Array(f32Arr.buffer));

    writeFileSync(join(assetsDir, 'sky.f16z'), new Uint8Array([0x46, 0x31, 0x36, 0x5a, 0x01]));
    writeFileSync(join(assetsDir, 'decal-albedo.png'), new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]));
    writeFileSync(join(assetsDir, 'hero.glb'), new Uint8Array([0x67, 0x6c, 0x54, 0x46, 0x01, 0x02, 0x03]));
    writeFileSync(join(assetsDir, 'ambience.ogg'), new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x01]));

    writeFileSync(join(vatsDir, 'imp.mesh.glb'), new Uint8Array([0x67, 0x6c, 0x54, 0x46, 0x03]));
    writeFileSync(join(vatsDir, 'imp.pos.ktx2'), new Uint8Array([0xab, 0x4b, 0x54, 0x58, 0x01, 0x02]));
    writeFileSync(join(vatsDir, 'imp.nrm.ktx2'), new Uint8Array([0xab, 0x4b, 0x54, 0x58, 0x03, 0x04]));
    writeFileSync(
      join(vatsDir, 'imp.vat.json'),
      JSON.stringify({
        schema: 'gerry.vat/1',
        mesh: { file: 'imp.mesh.glb' },
        textures: {
          position: { file: 'imp.pos.ktx2' },
          normal: { file: 'imp.nrm.ktx2' },
        },
      }),
    );

    const scenePath = join(scenesDir, 'foundry.gscene.json');
    writeFileSync(
      scenePath,
      JSON.stringify({
        schema: 'gerry.scene/1',
        dim: 3,
        collision: {
          gcol: '../assets/arena.gcol',
          groups: { gate: { id: 'gate' } },
        },
        environment: { iblUrl: '/assets/sky.f16z' },
        staticChunks: [
          {
            id: 'floor',
            url: '../assets/props.glb#FloorMesh',
            lodUrls: ['/assets/props.glb#FloorLod1'],
          },
        ],
        decals: {
          atlas: {
            albedoUrl: '/assets/decal-albedo.png',
          },
        },
        assets: {
          shapes: {
            crateA: { mesh: '../assets/props.glb#CrateA' },
            crateB: { mesh: '/assets/props.glb#CrateB' },
            probeWeights: { mesh: '../assets/probe.bin' },
          },
          vatArchetypes: {
            imp: {
              vatJsonUrl: '/assets/vats/imp.vat.json',
              posKtx2Url: '../assets/vats/imp.pos.ktx2',
            },
          },
          heroArchetypes: {
            player: { url: '../assets/hero.glb' },
          },
          sounds: {
            forge: '../assets/ambience.ogg',
          },
        },
        entities: [
          { id: 'crate_1', mesh: 'crateA', collisionGroup: 'gate' },
          { id: 'crate_2', mesh: '../assets/props.glb#CrateC' },
        ],
        audio: {
          emitters: [{ id: 'hum', clip: 'forge', url: '/assets/ambience.ogg', bus: 'ambience' }],
        },
      }),
    );

    // 1. Direct cookBundle + unpackSceneBundle round-trip
    const directOut = join(root, 'dist', 'direct.gscnb');
    const summary = cookBundle(scenePath, directOut, { root });
    expect(summary.schema).toBe(GSCNB_SCHEMA);
    expect(summary.magic).toBe(GSCNB_MAGIC_STR);
    expect(summary.assetCount).toBe(11); // deduplicated binary assets
    expect(summary.entryCount).toBe(12); // 11 assets + scene.gscene.json
    expect(summary.deduplicatedRefs).toBeGreaterThanOrEqual(6);

    const rawBytes = readFileSync(directOut);
    const parsed = parseSceneBundle(rawBytes);
    expect(parsed.totalBytes % GSCNB_ALIGNMENT).toBe(0);
    expect(parsed.tocBytes % GSCNB_ALIGNMENT).toBe(0);
    for (const entry of parsed.entries) {
      expect(entry.dataOffset % GSCNB_ALIGNMENT).toBe(0);
    }

    const unpacked = unpackSceneBundle<{
      environment: { iblUrl: string };
      staticChunks: Array<{ url: string; lodUrls: string[] }>;
      assets: { shapes: Record<string, { mesh: string }> };
    }>(rawBytes);
    expect(unpacked.manifest.environment.iblUrl).toBe('assets/sky.f16z');
    expect(unpacked.manifest.staticChunks[0]?.url).toBe('assets/props.glb#FloorMesh');
    expect(unpacked.manifest.staticChunks[0]?.lodUrls[0]).toBe('assets/props.glb#FloorLod1');
    expect(unpacked.manifest.assets.shapes.crateA?.mesh).toBe('assets/props.glb#CrateA');
    expect(unpacked.manifest.assets.shapes.crateB?.mesh).toBe('assets/props.glb#CrateB');
    expect(unpacked.getBytes('assets/props.glb#CrateA')).toEqual(propsBytes);
    expect(unpacked.getBytes('assets/props.glb#CrateB')).toEqual(propsBytes);
    expect(unpacked.getFloat32View('assets/probe.bin')).toEqual(f32Arr);

    // 2. CLI: gerry cook bundle <scene> --out <out.gscnb> --root <dir> --json
    const cliOut = join(root, 'dist', 'via-cli.gscnb');
    const exitBundle = await runCookCommand(
      ['bundle', scenePath, '--out', cliOut, '--root', root, '--quiet'],
      {},
    );
    expect(exitBundle).toBe(0);
    expect(readFileSync(cliOut)).toEqual(rawBytes); // 100% byte-deterministic!

    // 3. CLI: gerry cook scene <scene> --root <dir> --bundle [<out.gscnb>]
    const sceneBundleOut = join(root, 'dist', 'from-scene.gscnb');
    const exitSceneBundle = await runCookCommand(
      ['scene', scenePath, '--root', root, '--bundle', sceneBundleOut, '--quiet'],
      {},
    );
    expect(exitSceneBundle).toBe(0);
    expect(inspectSceneBundle(readFileSync(sceneBundleOut)).fnv1a64Hex).toBe(summary.fnv1a64Hex);

    // Default --bundle output path when omitted (<sceneDir>/<stem>.gscnb)
    const sceneSyncRes = cookScene(scenePath, { root, bundle: true });
    expect(sceneSyncRes.bundle?.outPath).toBe(join(scenesDir, 'foundry.gscnb'));
    expect(existsSync(join(scenesDir, 'foundry.gscnb'))).toBe(true);

    // Traversal rejection
    const evilScene = join(scenesDir, 'evil.gscene.json');
    writeFileSync(
      evilScene,
      JSON.stringify({
        schema: 'gerry.scene/1',
        dim: 3,
        collision: { gcol: '../../outside/secret.gcol' },
      }),
    );
    expect(() => cookBundle(evilScene, join(root, 'evil.gscnb'), { root })).toThrow(
      /traversal|outside|escaping/i,
    );
  });

  it('surfaces sorted per-chunk entries [{file, bytes, percent}] and respects --max-entry-bytes in gerry doctor --bundle', async () => {
    const distDir = makeTempDir('gerry-cli-doctor-chunks-');
    const assetsDir = join(distDir, 'assets');
    mkdirSync(assetsDir, { recursive: true });

    writeFileSync(
      join(distDir, 'index.html'),
      `<!doctype html><html><head><script type="module" src="/assets/entry-main.js"></script></head><body></body></html>`,
    );
    writeFileSync(
      join(assetsDir, 'entry-main.js'),
      `import { boot } from './boot-core.js';\n// ${'a'.repeat(500)}\nconsole.log(boot);`,
    );
    writeFileSync(
      join(assetsDir, 'boot-core.js'),
      `import { tiny } from './tiny-helper.js';\nexport const boot = '${'b'.repeat(2400)}' + tiny;`,
    );
    writeFileSync(join(assetsDir, 'tiny-helper.js'), `export const tiny = 'ok';`);

    const checks = inspectDistBundle(distDir);
    const sizeCheck = checks.find((c) => c.name === 'bundle-entry-size');
    expect(sizeCheck?.status).toBe('pass');
    expect(sizeCheck?.data?.maxEntryBytes).toBe(MODE_A_ENTRY_MAX_BYTES);

    const entries = sizeCheck?.data?.entries ?? [];
    expect(entries.map((e) => e.file)).toEqual([
      'assets/boot-core.js',
      'assets/entry-main.js',
      'assets/tiny-helper.js',
    ]);
    expect(entries[0]!.bytes).toBeGreaterThan(entries[1]!.bytes);
    expect(entries[1]!.bytes).toBeGreaterThan(entries[2]!.bytes);
    for (const entry of entries) {
      expect(typeof entry.percent).toBe('number');
      expect(entry.percent).toBeGreaterThan(0);
    }
    expect(entries.reduce((acc, e) => acc + e.percent, 0)).toBeCloseTo(100, 0);

    // Custom --max-entry-bytes enforcement via parseCliArgs & runDoctor / runCli
    const parsedArgs = parseCliArgs(['doctor', '--bundle', distDir, '--max-entry-bytes', '2048', '--json']);
    expect(parsedArgs.maxEntryBytes).toBe(2048);

    const strictDoctor = await runDoctor({
      projectRoot: distDir,
      bundleDir: distDir,
      maxEntryBytes: 2048,
      nodeVersion: '24.15.0',
      env: {},
    });
    const tightCheck = strictDoctor.checks.find((c) => c.name === 'bundle-entry-size');
    expect(tightCheck?.status).toBe('fail');
    expect(tightCheck?.data?.maxEntryBytes).toBe(2048);
    expect(tightCheck?.detail).toContain('assets/boot-core.js');

    const failExit = await runCli(
      ['doctor', '--bundle', distDir, '--max-entry-bytes', '2048'],
      { projectRoot: distDir, nodeVersion: '24.15.0', env: {} },
    );
    expect(failExit).toBe(1);

    const passExit = await runCli(
      ['doctor', '--bundle', distDir, '--max-entry-bytes', '65536'],
      { projectRoot: distDir, nodeVersion: '24.15.0', env: {} },
    );
    expect(passExit).toBe(0);

    expect(() => parseCliArgs(['doctor', '--max-entry-bytes', '0'])).toThrow(/positive integer/i);
  });

  it('catches Three.js leaks via Vite __vite__mapDeps or top-level dynamic import while ignoring worker files', async () => {
    const distDir = makeTempDir('gerry-cli-mapdeps-');
    const assetsDir = join(distDir, 'assets');
    mkdirSync(assetsDir, { recursive: true });

    // 1. Clean entry whose __vite__mapDeps lists worker chunk containing Three.js -> PASS (workers ignored)
    writeFileSync(
      join(distDir, 'index.html'),
      '<!doctype html><html><body><script type="module" src="./assets/index-abc.js"></script></body></html>',
      'utf8',
    );
    writeFileSync(
      join(assetsDir, 'engine.worker-w1.js'),
      'export const __THREE__ = "r188"; export function render(){ return "WebGPURenderer"; }',
      'utf8',
    );
    writeFileSync(
      join(assetsDir, 'clean-boot-111.js'),
      'export function boot(){ return "ok"; }',
      'utf8',
    );
    writeFileSync(
      join(assetsDir, 'index-abc.js'),
      'const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/clean-boot-111.js","assets/engine.worker-w1.js"])))=>i.map(i=>d[i]);await import("./clean-boot-111.js");export{__vite__mapDeps};',
      'utf8',
    );

    const workerOk = inspectDistBundle(distDir);
    expect(workerOk.find((c) => c.name === 'bundle-no-three')?.status).toBe('pass');

    // 2. Barrel regression putting a Three-bearing chunk in main entry __vite__mapDeps -> FAIL
    writeFileSync(
      join(assetsDir, 'leaked-vendor-999.js'),
      'export const R = "WebGPURenderer"; export const rev = "__THREE__";',
      'utf8',
    );
    writeFileSync(
      join(assetsDir, 'index-abc.js'),
      'const __vite__mapDeps=(i,m=__vite__mapDeps,d=(m.f||(m.f=["assets/clean-boot-111.js","assets/leaked-vendor-999.js"])))=>i.map(i=>d[i]);export{__vite__mapDeps};',
      'utf8',
    );
    const mapDepsFail = inspectDistBundle(distDir);
    expect(mapDepsFail.find((c) => c.name === 'bundle-no-three')?.status).toBe('fail');

    // 3. Top-level unconditional dynamic import('three-*.js') without __vite__mapDeps -> FAIL
    writeFileSync(
      join(assetsDir, 'three-barrel-888.js'),
      'export const THREE = { REVISION: 188 };',
      'utf8',
    );
    writeFileSync(
      join(assetsDir, 'index-abc.js'),
      'const m = await import("./three-barrel-888.js"); export { m };',
      'utf8',
    );
    const topDynFail = inspectDistBundle(distDir);
    expect(topDynFail.find((c) => c.name === 'bundle-no-three')?.status).toBe('fail');
  });
});
