import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build as viteBuild } from 'vite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LOOK_DEV_PRESETS,
  LOOK_PRESET_NAMES,
  clampSunElevationDeg,
  normalizeLookColorHex,
  resolveLookDev,
  serializeLookDevToGSceneEnvironment,
  type LookDevConfig,
  type LookDevPatch,
} from '@gerry-engine/runtime/look';
import { discoverBuildInputs } from '../../../scripts/build-packages.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const RENDERER_LOOK_SRC = resolve(REPO_ROOT, 'packages/renderer-webgpu/src/look.ts');
const RUNTIME_LOOK_SRC = resolve(REPO_ROOT, 'packages/runtime/src/look.ts');
const RENDERER_PKG_JSON = resolve(REPO_ROOT, 'packages/renderer-webgpu/package.json');
const RUNTIME_PKG_JSON = resolve(REPO_ROOT, 'packages/runtime/package.json');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function assertNoKeyRecursive(obj: unknown, forbiddenKey: string): void {
  if (obj === null || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      assertNoKeyRecursive(item, forbiddenKey);
    }
    return;
  }
  for (const [key, val] of Object.entries(obj)) {
    expect(key).not.toBe(forbiddenKey);
    assertNoKeyRecursive(val, forbiddenKey);
  }
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('@gerry-engine/runtime/look zero-Three & zero-DOM subpath contract', () => {
  it('contains zero three imports and zero window/document references in source and built bundles', async () => {
    const rendererSrc = readFileSync(RENDERER_LOOK_SRC, 'utf8');
    const runtimeSrc = readFileSync(RUNTIME_LOOK_SRC, 'utf8');

    expect(rendererSrc).not.toMatch(/\bfrom\s+['"]three(?:\/[^'"]*)?['"]/);
    expect(rendererSrc).not.toMatch(/\brequire\(\s*['"]three(?:\/[^'"]*)?['"]\s*\)/);
    expect(rendererSrc).not.toMatch(/\bimport\s*\(/);
    expect(rendererSrc).not.toMatch(/\b(?:window|document)\b/);

    expect(runtimeSrc).not.toMatch(/\bfrom\s+['"]three(?:\/[^'"]*)?['"]/);
    expect(runtimeSrc).not.toMatch(/\b(?:window|document)\b/);
    expect(runtimeSrc).toContain('@gerry-engine/renderer-webgpu/look');

    // Verify package.json exports and build-packages entry discovery
    const rendererPkg = JSON.parse(readFileSync(RENDERER_PKG_JSON, 'utf8')) as {
      exports: Record<string, unknown>;
      publishConfig: { exports: Record<string, unknown> };
    };
    const runtimePkg = JSON.parse(readFileSync(RUNTIME_PKG_JSON, 'utf8')) as {
      exports: Record<string, unknown>;
      publishConfig: { exports: Record<string, unknown> };
    };
    expect(rendererPkg.exports['./look']).toBe('./src/look.ts');
    expect(rendererPkg.publishConfig.exports['./look']).toEqual({
      types: './dist/look.d.ts',
      import: './dist/look.js',
    });
    expect(runtimePkg.exports['./look']).toBe('./src/look.ts');
    expect(runtimePkg.publishConfig.exports['./look']).toEqual({
      types: './dist/look.d.ts',
      import: './dist/look.js',
    });

    const rendererInputs = discoverBuildInputs(
      resolve(REPO_ROOT, 'packages/renderer-webgpu'),
      rendererPkg,
    );
    const runtimeInputs = discoverBuildInputs(
      resolve(REPO_ROOT, 'packages/runtime'),
      runtimePkg,
    );
    expect(rendererInputs.look).toBe(RENDERER_LOOK_SRC);
    expect(runtimeInputs.look).toBe(RUNTIME_LOOK_SRC);

    // Build @gerry-engine/runtime/look with Vite/Rolldown into an isolated temp directory (unminified)
    const workDir = makeTempDir('gerry-look-subpath-');
    const entryFile = join(workDir, 'entry.ts');
    const outDir = join(workDir, 'dist');
    writeFileSync(
      entryFile,
      [
        "import { LOOK_DEV_PRESETS, LOOK_PRESET_NAMES, clampSunElevationDeg, normalizeLookColorHex, resolveLookDev, serializeLookDevToGSceneEnvironment } from '@gerry-engine/runtime/look';",
        'export { LOOK_DEV_PRESETS, LOOK_PRESET_NAMES, clampSunElevationDeg, normalizeLookColorHex, resolveLookDev, serializeLookDevToGSceneEnvironment };',
      ].join('\n'),
      'utf8',
    );

    await viteBuild({
      logLevel: 'silent',
      resolve: {
        alias: {
          '@gerry-engine/renderer-webgpu/look': RENDERER_LOOK_SRC,
          '@gerry-engine/renderer-webgpu': resolve(
            REPO_ROOT,
            'packages/renderer-webgpu/src/index.ts',
          ),
          '@gerry-engine/runtime/look': RUNTIME_LOOK_SRC,
          '@gerry-engine/runtime': resolve(REPO_ROOT, 'packages/runtime/src/index.ts'),
        },
      },
      build: {
        outDir,
        emptyOutDir: true,
        minify: false,
        lib: {
          entry: entryFile,
          formats: ['es'],
          fileName: () => 'look-bundle.js',
        },
      },
    });

    const builtBundlePath = join(outDir, 'look-bundle.js');
    const builtCode = readFileSync(builtBundlePath, 'utf8');
    expect(builtCode.length).toBeGreaterThan(500);
    expect(Buffer.byteLength(builtCode, 'utf8')).toBeLessThan(32_768);
    expect(builtCode).not.toMatch(/\bthree\b/i);
    expect(builtCode).not.toMatch(/\b(?:window|document)\b/);
    expect(builtCode).not.toContain('turbidity');

    // Also inspect pre-built dist/look.js artifacts when present
    for (const distPath of [
      resolve(REPO_ROOT, 'packages/renderer-webgpu/dist/look.js'),
      resolve(REPO_ROOT, 'packages/runtime/dist/look.js'),
    ]) {
      if (existsSync(distPath)) {
        const distCode = readFileSync(distPath, 'utf8');
        expect(distCode).not.toMatch(/\bthree\b/i);
        expect(distCode).not.toMatch(/\b(?:window|document)\b/);
        expect(distCode).not.toContain('turbidity');
      }
    }
  });

  it('resolves all 6 curated presets cleanly with strong defaults and zero turbidity', () => {
    expect(LOOK_PRESET_NAMES).toEqual([
      'foundry-breach',
      'golden-hour',
      'alpine-daylight',
      'overcast-noir',
      'neon-cyber',
      'studio-clean',
    ]);

    for (const name of LOOK_PRESET_NAMES) {
      const presetCfg = LOOK_DEV_PRESETS[name];
      expect(Object.isFrozen(presetCfg)).toBe(true);
      expect(Object.isFrozen(presetCfg.sky)).toBe(true);
      expect(Object.isFrozen(presetCfg.post.grade.slope)).toBe(true);
      expect(presetCfg.preset).toBe(name);
      expect(presetCfg.sky.sunElevationDeg).toBeGreaterThanOrEqual(-5);
      expect(presetCfg.sky.sunElevationDeg).toBeLessThanOrEqual(85);
      expect(presetCfg.sun.color).toMatch(/^#[0-9a-f]{6}$/);
      expect(presetCfg.hemisphere.skyColor).toMatch(/^#[0-9a-f]{6}$/);
      expect(presetCfg.hemisphere.groundColor).toMatch(/^#[0-9a-f]{6}$/);
      expect(presetCfg.fog.color).toMatch(/^#[0-9a-f]{6}$/);
      expect(presetCfg.fog.inscatterColor).toMatch(/^#[0-9a-f]{6}$/);
      assertNoKeyRecursive(presetCfg, 'turbidity');

      const resolved = resolveLookDev({ preset: name });
      expect(resolved).toEqual(presetCfg);
    }

    expect(LOOK_DEV_PRESETS['golden-hour'].sky.sunElevationDeg).toBe(14);
    expect(LOOK_DEV_PRESETS['alpine-daylight'].sky.sunElevationDeg).toBe(46);
    expect(LOOK_DEV_PRESETS['overcast-noir'].sky.cloudCoverage).toBeGreaterThan(0.7);
    expect(LOOK_DEV_PRESETS['neon-cyber'].post.toneMapping).toBe('aces');
    expect(LOOK_DEV_PRESETS['studio-clean'].post.toneMapping).toBe('neutral');
    expect(LOOK_DEV_PRESETS['foundry-breach'].post.toneMapping).toBe('agx');
  });

  it('clamps sunElevationDeg to [-5, 85], normalizes hex colors, and strips legacy turbidity', () => {
    expect(clampSunElevationDeg(90)).toBe(85);
    expect(clampSunElevationDeg(-20)).toBe(-5);
    expect(clampSunElevationDeg(Number.POSITIVE_INFINITY)).toBe(85);
    expect(clampSunElevationDeg(Number.NEGATIVE_INFINITY)).toBe(-5);
    expect(clampSunElevationDeg(Number.NaN)).toBe(0);
    expect(clampSunElevationDeg(14)).toBe(14);

    const highSun = resolveLookDev({ sky: { sunElevationDeg: 90 } });
    const lowSun = resolveLookDev({ sky: { sunElevationDeg: -20 } });
    expect(highSun.sky.sunElevationDeg).toBe(85);
    expect(lowSun.sky.sunElevationDeg).toBe(-5);

    expect(normalizeLookColorHex('#FF8800')).toBe('#ff8800');
    expect(normalizeLookColorHex('#f80')).toBe('#ff8800');
    expect(normalizeLookColorHex(0x050911)).toBe('#050911');
    expect(normalizeLookColorHex('0x0B1622')).toBe('#0b1622');
    expect(normalizeLookColorHex([1, 0.5, 0])).toBe('#ff8000');
    expect(normalizeLookColorHex(undefined, '#112233')).toBe('#112233');
    expect(normalizeLookColorHex('not-a-color', '#abc')).toBe('#aabbcc');
    expect(normalizeLookColorHex(Number.NaN, '#224466')).toBe('#224466');

    const pollutedPatch = {
      preset: 'golden-hour',
      sky: {
        turbidity: 6.5,
        sunElevationDeg: 90,
        mieDirectionalG: 1.5,
      },
      fog: {
        near: 80,
        far: 20,
        color: [0.25, 0.5, 1],
      },
      post: {
        exposure: -4,
        bloom: { radius: 4, smoothWidth: 0 },
      },
    } as unknown as LookDevPatch;

    const resolved = resolveLookDev(pollutedPatch);
    assertNoKeyRecursive(resolved, 'turbidity');
    expect(resolved.sky.sunElevationDeg).toBe(85);
    expect(resolved.sky.mieDirectionalG).toBe(0.999);
    expect(resolved.fog.near).toBe(80);
    expect(resolved.fog.far).toBeCloseTo(80.01, 5);
    expect(resolved.fog.color).toBe('#4080ff');
    expect(resolved.post.exposure).toBe(0.05);
    expect(resolved.post.bloom.radius).toBe(1);
    expect(resolved.post.bloom.smoothWidth).toBe(0.001);
  });

  it('deep-merges patches onto base and round-trips JSON via serializeLookDevToGSceneEnvironment', () => {
    const base = LOOK_DEV_PRESETS['golden-hour'];
    const merged = resolveLookDev(
      {
        sun: { color: 0xffaa44, intensity: 4.2 },
        post: {
          exposure: 1.25,
          bloom: { strength: 0.48 },
          grade: { saturation: 1.18, lutUrl: '/luts/filmic.cube', lutIntensity: 0.65 },
        },
      },
      base,
    );

    expect(merged.preset).toBe('golden-hour');
    expect(merged.sun.color).toBe('#ffaa44');
    expect(merged.sun.intensity).toBe(4.2);
    expect(merged.sun.shadowBias).toBe(base.sun.shadowBias);
    expect(merged.sky).toEqual(base.sky);
    expect(merged.fog).toEqual(base.fog);
    expect(merged.post.exposure).toBe(1.25);
    expect(merged.post.toneMapping).toBe(base.post.toneMapping);
    expect(merged.post.bloom.strength).toBe(0.48);
    expect(merged.post.bloom.radius).toBe(base.post.bloom.radius);
    expect(merged.post.grade.saturation).toBe(1.18);
    expect(merged.post.grade.slope).toEqual(base.post.grade.slope);
    expect(merged.post.grade.lutUrl).toBe('/luts/filmic.cube');
    expect(merged.post.grade.lutIntensity).toBe(0.65);

    // Null/undefined patch yields base or default foundry-breach
    expect(resolveLookDev(null)).toEqual(LOOK_DEV_PRESETS['foundry-breach']);
    expect(resolveLookDev(undefined, base)).toEqual(base);

    // Switching preset replaces base before applying overrides
    const switched = resolveLookDev(
      { preset: 'neon-cyber', ibl: { applyBackground: false } },
      merged,
    );
    expect(switched.preset).toBe('neon-cyber');
    expect(switched.post.toneMapping).toBe('aces');
    expect(switched.ibl.applyBackground).toBe(false);
    expect(switched.ibl.backgroundColor).toBe(LOOK_DEV_PRESETS['neon-cyber'].ibl.backgroundColor);

    // Round-trip every preset and custom merged config through serializeLookDevToGSceneEnvironment
    const candidates: LookDevConfig[] = [
      ...LOOK_PRESET_NAMES.map((n) => LOOK_DEV_PRESETS[n]),
      merged,
      switched,
    ];
    for (const cfg of candidates) {
      const envObj = serializeLookDevToGSceneEnvironment(cfg);
      assertNoKeyRecursive(envObj, 'turbidity');
      const jsonRoundTrip = JSON.parse(JSON.stringify(envObj)) as LookDevPatch;
      expect(jsonRoundTrip).toEqual(envObj);
      const rehydrated = resolveLookDev(jsonRoundTrip);
      expect(rehydrated).toEqual(cfg);
    }
  });
});
