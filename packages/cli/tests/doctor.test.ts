import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build as viteBuild } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXPECTED_ABI_VERSION, MODE_A_ENTRY_MAX_BYTES } from '../src/constants.mjs';
import { runCli, runDoctor, sha256Buffer } from '../src/index.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const LIVE_SIM_WASM = resolve(REPO_ROOT, 'packages/abi/wasm/gerry_sim_simd128.wasm');
const LIVE_SIM_2D_WASM = resolve(REPO_ROOT, 'packages/abi/wasm/gerry_sim_2d_simd128.wasm');
const LIVE_DSP_WASM = resolve(REPO_ROOT, 'packages/abi/wasm/gerry_audio_dsp.wasm');
const HAS_LIVE_WASM =
  existsSync(LIVE_SIM_WASM) && existsSync(LIVE_SIM_2D_WASM) && existsSync(LIVE_DSP_WASM);

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function encodeSignedLeb128(value: number): number[] {
  const out: number[] = [];
  let val = value | 0;
  while (true) {
    const byte = val & 0x7f;
    val >>= 7;
    const signBit = (byte & 0x40) !== 0;
    if ((val === 0 && !signBit) || (val === -1 && signBit)) {
      out.push(byte);
      break;
    }
    out.push(byte | 0x80);
  }
  return out;
}

function encodeUnsignedLeb128(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

/**
 * Builds a minimal 0-import Wasm exporting `sim_abi_version() -> i32` and optionally `polish_snapshot_ptr() -> i32`.
 */
function makeSyntheticSimWasm(abiVersion: number, withPolishExport: boolean): Buffer {
  const exportsList: Array<{ name: string; val: number }> = [
    { name: 'sim_abi_version', val: abiVersion },
  ];
  if (withPolishExport) {
    exportsList.push({ name: 'polish_snapshot_ptr', val: 1024 });
  }

  // Type section: 1 type () -> i32
  const typeSection = [0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f];

  // Function section: N funcs of type 0
  const funcBody = [exportsList.length, ...exportsList.map(() => 0x00)];
  const funcSection = [0x03, ...encodeUnsignedLeb128(funcBody.length), ...funcBody];

  // Export section
  const exportPayload: number[] = [exportsList.length];
  exportsList.forEach((exp, idx) => {
    const nameBytes = Buffer.from(exp.name, 'utf8');
    exportPayload.push(nameBytes.length, ...nameBytes, 0x00, idx);
  });
  const exportSection = [0x07, ...encodeUnsignedLeb128(exportPayload.length), ...exportPayload];

  // Code section
  const codePayload: number[] = [exportsList.length];
  for (const exp of exportsList) {
    const body = [0x00, 0x41, ...encodeSignedLeb128(exp.val), 0x0b];
    codePayload.push(...encodeUnsignedLeb128(body.length), ...body);
  }
  const codeSection = [0x0a, ...encodeUnsignedLeb128(codePayload.length), ...codePayload];

  return Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSection,
    ...funcSection,
    ...exportSection,
    ...codeSection,
  ]);
}

function writeMinimalHeaders(projectRoot: string): void {
  mkdirSync(join(projectRoot, 'public'), { recursive: true });
  writeFileSync(
    join(projectRoot, 'public/_headers'),
    [
      '/*',
      '  Cross-Origin-Opener-Policy: same-origin',
      '  Cross-Origin-Embedder-Policy: require-corp',
      '  Cross-Origin-Resource-Policy: same-origin',
      '',
      '/',
      "  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self';",
      '',
      '/index.html',
      "  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self';",
      '',
      '/assets/basis-transcoder.worker*',
      '  Content-Type: application/javascript; charset=utf-8',
      '  Cross-Origin-Embedder-Policy: require-corp',
      '  Cross-Origin-Resource-Policy: same-origin',
      "  Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; worker-src 'self';",
      '',
      '/scenes/*',
      '  Content-Type: application/octet-stream',
      '  Cross-Origin-Resource-Policy: same-origin',
      '',
    ].join('\n'),
    'utf8',
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('gerry doctor Polish detection & Mode A loading-curtain bundle budget', () => {
  it.skipIf(!HAS_LIVE_WASM)(
    'detects FEATURE_POLISH / polish_snapshot_ptr on live sim Wasm in doctor --bundle --json while preserving ABI v3 and lock parity',
    async () => {
      const root = makeTempDir('gerry-doctor-polish-live-');
      const distDir = join(root, 'dist');
      const distWasmDir = join(distDir, 'wasm');
      const distAssetsDir = join(distDir, 'assets');
      mkdirSync(distWasmDir, { recursive: true });
      mkdirSync(distAssetsDir, { recursive: true });
      writeMinimalHeaders(root);

      copyFileSync(LIVE_SIM_WASM, join(distWasmDir, 'gerry_sim_simd128.wasm'));
      copyFileSync(LIVE_SIM_2D_WASM, join(distWasmDir, 'gerry_sim_2d_simd128.wasm'));
      copyFileSync(LIVE_DSP_WASM, join(distWasmDir, 'gerry_audio_dsp.wasm'));

      writeFileSync(
        join(distDir, 'index.html'),
        '<!doctype html><html><body><script type="module" src="./assets/index-main.js"></script></body></html>',
        'utf8',
      );
      writeFileSync(
        join(distAssetsDir, 'index-main.js'),
        'export const boot = () => new Worker("./engine.worker.js");',
        'utf8',
      );

      // 1. Lockless bundle check (`doctor --bundle <dist> --json`) detects polish-capability + ABI v3
      const logs: string[] = [];
      vi.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));
      const exitBundleOnly = await runCli(
        ['doctor', '--bundle', distDir, '--json'],
        { projectRoot: root, nodeVersion: '24.15.0', env: {} },
      );
      expect(exitBundleOnly).toBe(0);
      const bundleEnv = JSON.parse(logs.at(-1)!);
      expect(bundleEnv.ok).toBe(true);

      const polishCheck = bundleEnv.summary.checks.find(
        (c: { name: string }) => c.name === 'polish-capability',
      );
      expect(polishCheck).toBeDefined();
      expect(polishCheck.status).toBe('pass');
      expect(polishCheck.data).toMatchObject({
        supported: true,
        featureId: 12,
        symbol: 'polish_snapshot_ptr',
        polishAbiVersion: '0x00010000',
        probedCount: 2,
        supportedCount: 2,
      });

      const abiCheck = bundleEnv.summary.checks.find(
        (c: { name: string }) => c.name === 'abi-version',
      );
      expect(abiCheck?.status).toBe('pass');

      // 2. With gerry.lock.json + package.json parity, preserves lock-parity + EXPECTED_ABI_VERSION + polish-capability
      const simBytes = readFileSync(LIVE_SIM_WASM);
      const dspBytes = readFileSync(LIVE_DSP_WASM);
      const cacheDir = join(root, 'node_modules/.cache/gerry-engine/wasm/0.6.4');
      mkdirSync(cacheDir, { recursive: true });
      writeFileSync(join(cacheDir, 'gerry_sim_simd128.wasm'), simBytes);
      writeFileSync(join(cacheDir, 'gerry_audio_dsp.wasm'), dspBytes);
      writeFileSync(
        join(root, 'package.json'),
        JSON.stringify({ name: 'polish-game', version: '0.1.0', dependencies: { '@gerry-engine/gameplay': '0.6.4' } }),
        'utf8',
      );
      const gpPkgDir = join(root, 'node_modules/@gerry-engine/gameplay');
      mkdirSync(gpPkgDir, { recursive: true });
      writeFileSync(
        join(gpPkgDir, 'package.json'),
        JSON.stringify({ name: '@gerry-engine/gameplay', version: '0.6.4' }),
        'utf8',
      );
      writeFileSync(
        join(root, 'gerry.lock.json'),
        JSON.stringify({
          schemaVersion: 1,
          engine: '0.6.4',
          tag: 'v0.6.4',
          repo: 'ClaudTheToad/gerry-engine',
          signerWorkflow: 'ClaudTheToad/gerry-engine/.github/workflows/release.yml',
          abiVersion: `0x${EXPECTED_ABI_VERSION.toString(16).padStart(8, '0')}`,
          dspAbiVersion: `0x${EXPECTED_ABI_VERSION.toString(16).padStart(8, '0')}`,
          files: [
            { role: 'sim-simd128', name: 'gerry_sim_simd128.wasm', sha256: sha256Buffer(simBytes), bytes: simBytes.byteLength },
            { role: 'audio-dsp', name: 'gerry_audio_dsp.wasm', sha256: sha256Buffer(dspBytes), bytes: dspBytes.byteLength },
          ],
        }),
        'utf8',
      );

      const lockDoc = await runDoctor({
        projectRoot: root,
        bundleDir: distDir,
        nodeVersion: '24.15.0',
        env: {},
      });
      expect(lockDoc.ok).toBe(true);
      expect(lockDoc.checks.find((c) => c.name === 'lock-parity')?.status).toBe('pass');
      expect(lockDoc.checks.find((c) => c.name === 'abi-version')?.status).toBe('pass');
      expect(lockDoc.checks.find((c) => c.name === 'polish-capability')?.status).toBe('pass');
    },
  );

  it('treats missing polish_snapshot_ptr as non-breaking warn and passes when present on synthetic Wasm', async () => {
    const root = makeTempDir('gerry-doctor-polish-synth-');
    const distDir = join(root, 'dist');
    const distWasmDir = join(distDir, 'wasm');
    const distAssetsDir = join(distDir, 'assets');
    mkdirSync(distWasmDir, { recursive: true });
    mkdirSync(distAssetsDir, { recursive: true });
    writeMinimalHeaders(root);
    writeFileSync(
      join(distDir, 'index.html'),
      '<!doctype html><html><body><script type="module" src="./assets/index.js"></script></body></html>',
      'utf8',
    );
    writeFileSync(join(distAssetsDir, 'index.js'), 'export const x = 1;', 'utf8');

    // Legacy v3 Wasm without polish_snapshot_ptr -> warn, doctor.ok remains true
    writeFileSync(
      join(distWasmDir, 'gerry_sim_simd128.wasm'),
      makeSyntheticSimWasm(EXPECTED_ABI_VERSION, false),
    );
    const noPolishDoc = await runDoctor({
      projectRoot: root,
      bundleDir: distDir,
      nodeVersion: '24.15.0',
      env: {},
    });
    expect(noPolishDoc.ok).toBe(true);
    const warnCheck = noPolishDoc.checks.find((c) => c.name === 'polish-capability');
    expect(warnCheck?.status).toBe('warn');
    expect(warnCheck?.data?.supported).toBe(false);
    expect(warnCheck?.data?.featureId).toBe(12);

    // Upgraded Wasm with polish_snapshot_ptr -> pass
    writeFileSync(
      join(distWasmDir, 'gerry_sim_simd128.wasm'),
      makeSyntheticSimWasm(EXPECTED_ABI_VERSION, true),
    );
    const withPolishDoc = await runDoctor({
      projectRoot: root,
      bundleDir: distDir,
      nodeVersion: '24.15.0',
      env: {},
    });
    expect(withPolishDoc.ok).toBe(true);
    const passCheck = withPolishDoc.checks.find((c) => c.name === 'polish-capability');
    expect(passCheck?.status).toBe('pass');
    expect(passCheck?.data?.supported).toBe(true);
  });

  it('verifies <= 160 KiB Mode A bundle with @gerry-engine/ui-layer/loading-curtain subpath and 0 eager Three', async () => {
    const work = makeTempDir('gerry-doctor-loading-curtain-');
    const distDir = join(work, 'dist');
    const htmlEntry = join(work, 'index.html');
    const mainTs = join(work, 'main.ts');
    writeMinimalHeaders(work);

    writeFileSync(
      htmlEntry,
      '<!doctype html><html><body><div id="ui"></div><script type="module" src="./main.ts"></script></body></html>',
      'utf8',
    );
    writeFileSync(
      mainTs,
      [
        "import { createLoadingCurtain } from '@gerry-engine/ui-layer/loading-curtain';",
        "import { parseEngineUrlFlags } from '@gerry-engine/runtime/flags';",
        "const flags = parseEngineUrlFlags(window.location.search);",
        "const curtain = createLoadingCurtain({ title: 'Doctor Budget Check' });",
        "curtain.setProgress('bootstrap', 500, String(flags.polish));",
        'if (flags.forceModeB) {',
        "  void import('@gerry-engine/runtime/bootstrap');",
        '}',
      ].join('\n'),
      'utf8',
    );

    await viteBuild({
      root: work,
      logLevel: 'silent',
      resolve: {
        alias: {
          '@gerry-engine/abi': resolve(REPO_ROOT, 'packages/abi/src/index.ts'),
          '@gerry-engine/platform-input': resolve(REPO_ROOT, 'packages/platform-input/src/index.ts'),
          '@gerry-engine/ui-layer/loading-curtain': resolve(
            REPO_ROOT,
            'packages/ui-layer/src/loading-curtain.ts',
          ),
          '@gerry-engine/ui-layer/error-banner': resolve(
            REPO_ROOT,
            'packages/ui-layer/src/error-banner.ts',
          ),
          '@gerry-engine/ui-layer': resolve(REPO_ROOT, 'packages/ui-layer/src/index.ts'),
          '@gerry-engine/renderer-webgpu/look': resolve(
            REPO_ROOT,
            'packages/renderer-webgpu/src/look.ts',
          ),
          '@gerry-engine/renderer-webgpu': resolve(
            REPO_ROOT,
            'packages/renderer-webgpu/src/index.ts',
          ),
          '@gerry-engine/audio-host/host': resolve(
            REPO_ROOT,
            'packages/audio-host/src/host.ts',
          ),
          '@gerry-engine/audio-host/worklet-entry': resolve(
            REPO_ROOT,
            'packages/audio-host/src/worklet-entry.ts',
          ),
          '@gerry-engine/audio-host': resolve(REPO_ROOT, 'packages/audio-host/src/index.ts'),
          '@gerry-engine/runtime/flags': resolve(REPO_ROOT, 'packages/runtime/src/flags.ts'),
          '@gerry-engine/runtime/bootstrap': resolve(
            REPO_ROOT,
            'packages/runtime/src/bootstrap.ts',
          ),
          '@gerry-engine/runtime/inspector': resolve(
            REPO_ROOT,
            'packages/runtime/src/inspector.ts',
          ),
          '@gerry-engine/runtime/look': resolve(REPO_ROOT, 'packages/runtime/src/look.ts'),
          '@gerry-engine/runtime/bugreport': resolve(
            REPO_ROOT,
            'packages/runtime/src/bugreport.ts',
          ),
          '@gerry-engine/runtime/errors': resolve(
            REPO_ROOT,
            'packages/runtime/src/errors.ts',
          ),
          '@gerry-engine/runtime': resolve(REPO_ROOT, 'packages/runtime/src/index.ts'),
        },
      },
      build: {
        outDir: distDir,
        emptyOutDir: true,
      },
    });

    if (HAS_LIVE_WASM) {
      mkdirSync(join(distDir, 'wasm'), { recursive: true });
      copyFileSync(LIVE_SIM_WASM, join(distDir, 'wasm/gerry_sim_simd128.wasm'));
    }

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));
    const exitCode = await runCli(
      ['doctor', '--bundle', distDir, '--json'],
      { projectRoot: work, nodeVersion: '24.15.0', env: {} },
    );
    expect(exitCode).toBe(0);
    const report = JSON.parse(logs.at(-1)!);
    expect(report.ok).toBe(true);

    const sizeCheck = report.summary.checks.find(
      (c: { name: string }) => c.name === 'bundle-entry-size',
    );
    const noThreeCheck = report.summary.checks.find(
      (c: { name: string }) => c.name === 'bundle-no-three',
    );
    const polishCheck = report.summary.checks.find(
      (c: { name: string }) => c.name === 'polish-capability',
    );

    expect(sizeCheck?.status).toBe('pass');
    expect(sizeCheck?.data?.totalEntryBytes).toBeGreaterThan(0);
    expect(sizeCheck?.data?.totalEntryBytes).toBeLessThanOrEqual(MODE_A_ENTRY_MAX_BYTES);
    expect(noThreeCheck?.status).toBe('pass');
    if (HAS_LIVE_WASM) {
      expect(polishCheck?.status).toBe('pass');
      expect(polishCheck?.data?.supported).toBe(true);
    }
  });
});
