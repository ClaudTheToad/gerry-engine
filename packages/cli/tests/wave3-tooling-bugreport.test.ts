import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXPECTED_ABI_VERSION,
  EXPECTED_ABI_VERSION_MAJOR,
  EXPECTED_DSP_ABI_VERSION,
} from '../src/constants.mjs';
import {
  GERRY_ABI_LAYOUT_HASH_HEX,
  GERRY_ABI_VERSION,
  DSP_ABI_VERSION,
  FEATURE_POLISH_ID,
  POLISH_MAGIC,
  POLISH_EXPORT_SYMBOLS,
} from '../src/abi-constants.generated.mjs';
import { buildBugReportV1 } from '@gerry-engine/runtime/bugreport';
import {
  inspectHeadersFile,
  inspectLiveUrlHeaders,
  readInstalledAbiPackageVersions,
  runDoctor,
} from '../src/doctor.mjs';
import { generateBugReport, redactBugReportData, validateBugReport } from '../src/bugreport.mjs';
import { inspectAssetOrScene } from '../src/inspect.mjs';
import { cookScene } from '../src/cook.mjs';
import { validateSceneDocument } from '../src/scene-validator.mjs';
import { runSim, runSimCommand } from '../src/sim.mjs';
import { upgradeProject } from '../src/upgrade.mjs';
import { runCli } from '../src/index.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '../../..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = join(
    tmpdir(),
    `${prefix}${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  mkdirSync(dir, { recursive: true });
  tempDirs.push(dir);
  return dir;
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function makeSyntheticAbiWasm(exportName: string, versionWord: number, capsWord?: number): Buffer {
  const makeI32Body = (val: number) => {
    const leb: number[] = [];
    let v = val | 0;
    while (true) {
      const byte = v & 0x7f;
      v >>= 7;
      const done = (v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0);
      if (done) {
        leb.push(byte);
        break;
      }
      leb.push(byte | 0x80);
    }
    return [0x00, 0x41, ...leb, 0x0b];
  };

  const encodeU = (n: number) => {
    const out: number[] = [];
    let x = n >>> 0;
    do {
      let b = x & 0x7f;
      x >>>= 7;
      if (x !== 0) b |= 0x80;
      out.push(b);
    } while (x !== 0);
    return out;
  };

  const funcs: Array<{ name: string; val: number }> = [{ name: exportName, val: versionWord }];
  if (capsWord !== undefined) {
    funcs.push({ name: 'sim_build_caps', val: capsWord });
  }

  const funcTypes = funcs.map(() => 0x00);
  const funcSection = [0x03, ...encodeU(1 + funcTypes.length), funcs.length, ...funcTypes];

  const exportItems: number[] = [];
  funcs.forEach((f, idx) => {
    const nb = Buffer.from(f.name, 'utf8');
    exportItems.push(...encodeU(nb.length), ...nb, 0x00, idx);
  });
  const exportPayload = [funcs.length, ...exportItems];
  const exportSection = [0x07, ...encodeU(exportPayload.length), ...exportPayload];

  const codeItems: number[] = [];
  for (const f of funcs) {
    const body = makeI32Body(f.val);
    codeItems.push(...encodeU(body.length), ...body);
  }
  const codePayload = [funcs.length, ...codeItems];
  const codeSection = [0x0a, ...encodeU(codePayload.length), ...codePayload];

  return Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f,
    ...funcSection,
    ...exportSection,
    ...codeSection,
  ]);
}

function writeHardenedHeaders(projectRoot: string): void {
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
    const dir = tempDirs.pop()!;
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Wave 3: ABI v4 constants, --allow-custom-repo, doctor & upgrade --migrate-abi', () => {
  it('consumes abi-constants.generated.mjs single source of truth for ABI v4 and Polish exports', () => {
    expect(EXPECTED_ABI_VERSION).toBe(GERRY_ABI_VERSION);
    expect(EXPECTED_ABI_VERSION).toBe(0x00040000);
    expect(EXPECTED_ABI_VERSION_MAJOR).toBe(4);
    expect(EXPECTED_DSP_ABI_VERSION).toBe(DSP_ABI_VERSION);
    expect(FEATURE_POLISH_ID).toBe(12);
    expect(POLISH_MAGIC).toBe(0x504f4c49);
    expect(POLISH_EXPORT_SYMBOLS).toContain('polish_snapshot_ptr');
  });

  it('wires --allow-custom-repo into gerry wasm status CLI', async () => {
    const root = makeTempDir('gerry-custom-repo-');
    const dsp = makeSyntheticAbiWasm('dsp_abi_version', 0x00040000);
    writeFileSync(
      join(root, 'gerry.lock.json'),
      JSON.stringify({
        schemaVersion: 1,
        engine: '0.6.6',
        tag: 'v0.6.6',
        repo: 'custom-org/custom-gerry',
        signerWorkflow: 'custom-org/custom-gerry/.github/workflows/release.yml',
        abiVersion: '0x00040000',
        dspAbiVersion: '0x00040000',
        files: [
          {
            role: 'audio-dsp',
            name: 'gerry_audio_dsp.wasm',
            sha256: sha256Buffer(dsp),
            bytes: dsp.byteLength,
          },
        ],
      }),
      'utf8',
    );

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));

    const blockedCode = await runCli(['wasm', 'status', '--json'], { projectRoot: root, env: {} });
    expect(blockedCode).toBe(1);
    const blockedEnv = JSON.parse(logs.at(-1)!);
    expect(blockedEnv.ok).toBe(false);
    expect(blockedEnv.diagnostics[0]?.message).toMatch(/untrusted|repo/i);

    const allowedCode = await runCli(['wasm', 'status', '--allow-custom-repo', '--json'], {
      projectRoot: root,
      env: {},
    });
    expect(allowedCode).toBe(0);
    const allowedEnv = JSON.parse(logs.at(-1)!);
    expect(allowedEnv.ok).toBe(true);
    expect(allowedEnv.summary.repo).toBe('custom-org/custom-gerry');
  });

  it('detects GE_ABI_MAJOR_MISMATCH across gerry.lock.json, @gerry-engine/abi package, and Wasm binaries', async () => {
    const root = makeTempDir('gerry-doctor-abi-mismatch-');
    writeHardenedHeaders(root);
    const v3Sim = makeSyntheticAbiWasm('sim_abi_version', 0x00030000);
    const v3Dsp = makeSyntheticAbiWasm('dsp_abi_version', 0x00030000);
    const cacheDir = join(root, 'node_modules/.cache/gerry-engine/wasm/0.5.0');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'gerry_sim_simd128.wasm'), v3Sim);
    writeFileSync(join(cacheDir, 'gerry_audio_dsp.wasm'), v3Dsp);

    const abiPkgDir = join(root, 'node_modules/@gerry-engine/abi');
    mkdirSync(join(abiPkgDir, 'dist'), { recursive: true });
    writeFileSync(
      join(abiPkgDir, 'package.json'),
      JSON.stringify({ name: '@gerry-engine/abi', version: '0.5.0' }),
    );
    writeFileSync(
      join(abiPkgDir, 'dist/index.js'),
      'export const GERRY_ABI_VERSION = 0x00030000;\nexport const DSP_ABI_VERSION = 0x00030000;\n',
    );
    expect(readInstalledAbiPackageVersions(root)).toMatchObject({
      found: true,
      abiMajor: 3,
      dspAbiMajor: 3,
    });

    writeFileSync(
      join(root, 'gerry.lock.json'),
      JSON.stringify({
        schemaVersion: 1,
        engine: '0.5.0',
        tag: 'v0.5.0',
        repo: 'ClaudTheToad/gerry-engine',
        signerWorkflow: 'ClaudTheToad/gerry-engine/.github/workflows/release.yml',
        abiVersion: '0x00030000',
        dspAbiVersion: '0x00030000',
        files: [
          {
            role: 'sim-simd128',
            name: 'gerry_sim_simd128.wasm',
            sha256: sha256Buffer(v3Sim),
            bytes: v3Sim.byteLength,
          },
          {
            role: 'audio-dsp',
            name: 'gerry_audio_dsp.wasm',
            sha256: sha256Buffer(v3Dsp),
            bytes: v3Dsp.byteLength,
          },
        ],
      }),
    );

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));
    const code = await runCli(['doctor', '--json'], {
      projectRoot: root,
      nodeVersion: '24.15.0',
      env: {},
    });
    expect(code).toBe(1);
    const env = JSON.parse(logs.at(-1)!);
    expect(env.ok).toBe(false);
    const mismatchDiags = env.diagnostics.filter(
      (d: { code: string }) => d.code === 'GE_ABI_MAJOR_MISMATCH',
    );
    expect(mismatchDiags.length).toBeGreaterThanOrEqual(1);
    expect(mismatchDiags[0].hint).toContain('gerry upgrade --migrate-abi');
  });

  it('hardens inspectHeadersFile and inspectLiveUrlHeaders for CSP, CORP, Basis worker, and .gscnb MIME', async () => {
    const root = makeTempDir('gerry-headers-harden-');
    writeHardenedHeaders(root);
    const goodRes = inspectHeadersFile(join(root, 'public/_headers'));
    expect(goodRes.ok).toBe(true);
    expect(goodRes.hasExplicitCsp).toBe(true);
    expect(goodRes.hasGscnbMimeRule).toBe(true);
    expect(goodRes.hasCloudflareOverrideBang).toBe(false);

    // Checked-in template, lookdev-showcase, sandbox & bench-harness _headers must pass hardened checks
    expect(
      inspectHeadersFile(resolve(REPO_ROOT, 'packages/create-gerry-game/template/public/_headers')).ok,
    ).toBe(true);
    expect(
      inspectHeadersFile(resolve(REPO_ROOT, 'examples/lookdev-showcase/public/_headers')).ok,
    ).toBe(true);
    expect(
      inspectHeadersFile(resolve(REPO_ROOT, 'apps/sandbox/public/_headers')).ok,
    ).toBe(true);
    expect(
      inspectHeadersFile(resolve(REPO_ROOT, 'apps/bench-harness/public/_headers')).ok,
    ).toBe(true);

    // Rejects 'unsafe-inline', blob: worker, and Cloudflare ! Content-Security-Policy
    writeFileSync(
      join(root, 'public/_headers'),
      [
        '/*',
        '  Cross-Origin-Opener-Policy: same-origin',
        '  Cross-Origin-Embedder-Policy: require-corp',
        "  Content-Security-Policy: default-src 'self'; script-src 'self' 'unsafe-inline'; worker-src blob:",
        '/assets/basis-transcoder.worker*',
        '  ! Content-Security-Policy',
      ].join('\n'),
      'utf8',
    );
    const badRes = inspectHeadersFile(join(root, 'public/_headers'));
    expect(badRes.ok).toBe(false);
    expect(badRes.hasUnsafeInline).toBe(true);
    expect(badRes.hasBlobWorker).toBe(true);
    expect(badRes.hasCloudflareOverrideBang).toBe(true);

    // Live HTTP server probe verifying doc, /assets/basis-transcoder.worker.js, and /scenes/main.gscnb
    let gscnbMime = 'application/octet-stream';
    let docCsp = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self';";
    const srv = createServer((req, res) => {
      res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
      res.setHeader('Cross-Origin-Embedder-Policy', 'require-corp');
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      if (req.url === '/assets/basis-transcoder.worker.js') {
        res.setHeader('Content-Type', 'application/javascript');
        res.setHeader(
          'Content-Security-Policy',
          "default-src 'self'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; worker-src 'self';",
        );
        res.end('');
        return;
      }
      if (req.url === '/scenes/main.gscnb') {
        res.setHeader('Content-Type', gscnbMime);
        res.end('');
        return;
      }
      res.setHeader('Content-Security-Policy', docCsp);
      res.end('ok');
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const addr = srv.address();
    const baseUrl =
      typeof addr === 'object' && addr ? `http://127.0.0.1:${addr.port}` : 'http://127.0.0.1';
    try {
      const liveOk = await inspectLiveUrlHeaders(baseUrl);
      expect(liveOk.ok).toBe(true);
      expect(liveOk.workerProbe.found).toBe(true);
      expect(liveOk.gscnbProbe.checked.length).toBe(1);

      gscnbMime = 'text/html';
      docCsp = "default-src 'self'; script-src 'self' 'unsafe-inline'; worker-src blob:;";
      const liveBad = await inspectLiveUrlHeaders(baseUrl);
      expect(liveBad.ok).toBe(false);
      expect(liveBad.issues.some((i: string) => i.includes('application/octet-stream'))).toBe(true);
      expect(liveBad.issues.some((i: string) => i.includes("'unsafe-inline'"))).toBe(true);
      expect(liveBad.issues.some((i: string) => i.includes('blob:'))).toBe(true);
    } finally {
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it('requires --migrate-abi when upgrading 3 -> 4, scans src/ and .gscnb, and supports --dry-run --json', async () => {
    const root = makeTempDir('gerry-upgrade-migrate-abi-');
    mkdirSync(join(root, 'src'), { recursive: true });
    mkdirSync(join(root, 'public/scenes'), { recursive: true });
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ name: 'v3-game', version: '0.1.0', dependencies: { '@gerry-engine/gameplay': '0.5.0' } }),
    );
    writeFileSync(
      join(root, 'gerry.lock.json'),
      JSON.stringify({
        schemaVersion: 1,
        engine: '0.5.0',
        tag: 'v0.5.0',
        repo: 'ClaudTheToad/gerry-engine',
        signerWorkflow: 'ClaudTheToad/gerry-engine/.github/workflows/release.yml',
        abiVersion: '0x00030000',
        dspAbiVersion: '0x00030000',
        files: [
          {
            role: 'sim-simd128',
            name: 'gerry_sim_simd128.wasm',
            sha256: 'a'.repeat(64),
            bytes: 10,
          },
        ],
      }),
    );
    writeFileSync(
      join(root, 'src/main.ts'),
      "import * as THREE from 'three';\nconsole.log(renderer.info.render.calls, 0x00030000);\n",
    );
    writeFileSync(join(root, 'public/scenes/arena.gscnb'), Buffer.from('GSCNB_FAKE'));

    const v4Manifest = {
      schemaVersion: 1,
      engine: '0.6.6',
      tag: 'v0.6.6',
      repo: 'ClaudTheToad/gerry-engine',
      signerWorkflow: 'ClaudTheToad/gerry-engine/.github/workflows/release.yml',
      abiVersion: '0x00040000',
      dspAbiVersion: '0x00040000',
      files: [],
    };

    // Dry-run succeeds without --migrate-abi and outputs ABI migration checklist + src/gscnb scan
    const dryRes = await upgradeProject({
      projectRoot: root,
      to: '0.6.6',
      manifest: v4Manifest,
      dryRun: true,
      noFetch: true,
      quiet: true,
    });
    expect(dryRes.abiMigration.required).toBe(true);
    expect(dryRes.abiMigration.fromAbiMajor).toBe(3);
    expect(dryRes.abiMigration.toAbiMajor).toBe(4);
    expect(dryRes.abiMigration.checklist.length).toBeGreaterThanOrEqual(3);
    expect(dryRes.abiMigration.srcFindings.some((f: { rule: string }) => f.rule === 'renderer-cumulative-calls')).toBe(true);
    expect(dryRes.abiMigration.srcFindings.some((f: { rule: string }) => f.rule === 'hardcoded-abi-v3-word')).toBe(true);
    expect(dryRes.abiMigration.staleBundles.some((b: { file: string }) => b.file.endsWith('arena.gscnb'))).toBe(true);

    // Non-dry-run without --migrate-abi rejects with GE_ABI_MAJOR_MISMATCH
    await expect(
      upgradeProject({
        projectRoot: root,
        to: '0.6.6',
        manifest: v4Manifest,
        noFetch: true,
        quiet: true,
      }),
    ).rejects.toMatchObject({ code: 'GE_ABI_MAJOR_MISMATCH' });

    // CLI dry-run JSON exposes abiMigration cleanly
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));
    const cliDryExit = await runCli(['upgrade', '--dry-run', '--no-fetch', '--json'], {
      projectRoot: root,
      env: {},
    });
    expect(cliDryExit).toBe(0);
    const cliDryEnv = JSON.parse(logs.at(-1)!);
    expect(cliDryEnv.summary.abiMigration.required).toBe(true);

    // With --migrate-abi upgrades lockfile to 0x00040000
    const migCode = await runCli(['upgrade', '--migrate-abi', '--no-fetch', '--json'], {
      projectRoot: root,
      env: {},
    });
    expect(migCode).toBe(0);
    const nextLock = JSON.parse(readFileSync(join(root, 'gerry.lock.json'), 'utf8'));
    expect(nextLock.abiVersion).toBe('0x00040000');
  });
});

describe('Wave 3: Security prototype pollution & Object.hasOwn + W3-2 gerry.bugreport/1', () => {
  it('blocks prototype pollution across cook, inspect, and scene-validator', async () => {
    const root = makeTempDir('gerry-sec-scene-');
    const maliciousPath = join(root, 'evil.gscene.json');
    writeFileSync(
      maliciousPath,
      '{"schema":"gerry.scene/1","dim":3,"__proto__":{"polluted":true},"entities":[{"id":"a","prefab":"toString","shape":"constructor"}]}',
      'utf8',
    );
    expect(() => cookScene(maliciousPath, { rootDir: root, cwd: root })).toThrow(/forbidden property/i);
    await expect(inspectAssetOrScene(maliciousPath, { rootDir: root, cwd: root })).rejects.toThrow(
      /forbidden property/i,
    );

    const parsedEvil = JSON.parse(readFileSync(maliciousPath, 'utf8'));
    expect(() => validateSceneDocument(parsedEvil, { rootDir: root })).toThrow(/forbidden property/i);

    // Object.hasOwn prevents inheriting Object.prototype keys like 'toString' or 'valueOf' for prefabs/shapes
    const cleanInheritedCheckPath = join(root, 'proto-lookup.gscene.json');
    writeFileSync(
      cleanInheritedCheckPath,
      JSON.stringify({
        schema: 'gerry.scene/1',
        dim: 3,
        prefabs: {},
        assets: { shapes: {} },
        entities: [{ id: 'e1', prefab: 'toString', shape: 'valueOf' }],
      }),
      'utf8',
    );
    const inspectRes = await inspectAssetOrScene(cleanInheritedCheckPath, { root, cwd: root });
    expect(inspectRes.summary.kind).toBe('gscene');
  });

  it('generates, redacts, validates gerry.bugreport/1 and replays via 1-command gerry sim --trace with cap warning', async () => {
    const root = makeTempDir('gerry-bugreport-repro-');
    writeHardenedHeaders(root);

    const wasmDir = join(root, 'wasm');
    mkdirSync(wasmDir, { recursive: true });
    // Wasm build with deterministic cap OFF (0x71)
    writeFileSync(
      join(wasmDir, 'gerry_sim_simd128.wasm'),
      makeSyntheticAbiWasm('sim_abi_version', 0x00040000, 0x71),
    );
    // Deterministic Wasm build with SIM_CAP_DETERMINISTIC ON (0x75)
    writeFileSync(
      join(wasmDir, 'gerry_sim_deterministic.wasm'),
      makeSyntheticAbiWasm('sim_abi_version', 0x00040000, 0x75),
    );

    mkdirSync(join(root, 'src'), { recursive: true });
    const entryPath = join(root, 'src/game.mjs');
    writeFileSync(
      entryPath,
      'export default { manifest: { id: "bugreport-test", world: { dim: 3 } }, setup() {} };\n',
      'utf8',
    );

    const tracePath = join(root, 'repro-trace.json');
    writeFileSync(
      tracePath,
      JSON.stringify({
        schema: 'gerry.trace/1',
        abiVersion: 0x00040000,
        dim: 3,
        seed: 7,
        sceneHash: null,
        deterministicWasm: false,
        ticks: [{ tick: 0, dt: 1 / 60 }],
        checkpoints: [{ tick: 1, stateHash: '0x1234567890abcdef' }],
      }),
      'utf8',
    );

    // Check secret/path redaction helper directly
    const redactedSample = redactBugReportData(
      {
        token: 'ghp_1234567890abcdef123456',
        userEmail: 'alice@example.com',
        path: 'C:\\Users\\alice\\secret\\token=xyz123',
        notes: 'Authorization: Bearer secretToken1234567890',
      },
      { projectRoot: root },
    );
    expect(redactedSample.token).toBe('[REDACTED]');
    expect(redactedSample.userEmail).toBe('<EMAIL>');
    expect(redactedSample.path).toContain('<HOME>');
    expect(redactedSample.notes).toContain('[REDACTED]');

    // Regression: projectRoot / cwd redaction handles trailing slashes & adversarial '/' runs linearly
    const slashFlood = '/'.repeat(50_000) + 'a';
    const rootRedacted = redactBugReportData(
      {
        winPath: `${root.toUpperCase()}\\src\\main.ts`,
        posixPath: `${root.replaceAll('\\', '/')}/src/main.ts`,
        flood: slashFlood,
      },
      { projectRoot: `${slashFlood}///`, cwd: `${root}///` },
    );
    expect(rootRedacted.winPath).toBe('.\\src\\main.ts');
    expect(rootRedacted.posixPath).toBe('./src/main.ts');
    expect(rootRedacted.flood).toBe('.');

    const outBundlePath = join(root, 'bug-bundle.json');
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));

    const bugExit = await runCli(
      [
        'bugreport',
        '--root',
        root,
        '--wasm-dir',
        wasmDir,
        '--trace',
        tracePath,
        '--entry',
        'src/game.mjs',
        '--notes',
        'Contact C:\\Users\\dev\\repo bob@example.org Bearer abcdefgh12345678',
        '--out',
        outBundlePath,
        '--json',
      ],
      { cwd: root, projectRoot: root, nodeVersion: '24.15.0', env: {} },
    );
    expect(bugExit).toBe(0);
    const cliBugEnv = JSON.parse(logs.at(-1)!);
    expect(cliBugEnv.command).toBe('bugreport');
    expect(cliBugEnv.summary.redacted).toBe(true);
    expect(cliBugEnv.summary.hasTrace).toBe(true);

    const writtenBundle = JSON.parse(readFileSync(outBundlePath, 'utf8'));
    expect(writtenBundle.schema).toBe('gerry.bugreport/1');
    expect(writtenBundle.redacted).toBe(true);
    expect(writtenBundle.notes).not.toContain('bob@example.org');
    expect(writtenBundle.notes).not.toContain('abcdefgh12345678');
    expect(writtenBundle.notes).not.toContain('\\Users\\dev');
    expect(writtenBundle.abi.abiVersion).toBe(0x00040000);
    expect(writtenBundle.abi.deterministicWasm).toBe(false);
    expect(validateBugReport(writtenBundle, { rootDir: root }).ok).toBe(true);

    // 1-command repro unwraps bundle.trace + auto-resolves src/game.mjs + warns on deterministicWasm mismatch
    const mockCreateHeadlessGame = vi.fn(async (opts: { deterministicWasm?: boolean }) => ({
      dim: 3,
      seed: 7,
      tick: 1,
      deterministicWasm: Boolean(opts.deterministicWasm),
      step() {},
      async stepTicks() {},
      exportTrace: () => writtenBundle.trace,
      stateHash: () => '0x1234567890abcdef',
      drainAudioEvents: () => [],
      spatialOracle: () => ({ ok: true, categories: {}, diagnostics: [] }),
      async dispose() {},
    }));

    const simExit = await runSimCommand(
      [
        '--trace',
        outBundlePath,
        '--root',
        root,
        '--wasm-dir',
        wasmDir,
        '--assert-determinism',
        '--spatial-check',
        '--json',
      ],
      { cwd: root, createHeadlessGame: mockCreateHeadlessGame },
    );
    expect(simExit).toBe(0);
    const simEnv = JSON.parse(logs.at(-1)!);
    expect(simEnv.command).toBe('sim');
    expect(simEnv.ok).toBe(true);
    expect(simEnv.summary.bugReport.recordedDeterministicWasm).toBe(false);
    expect(simEnv.summary.bugReport.currentWasmDeterministic).toBe(true);
    expect(
      simEnv.diagnostics.some(
        (d: { code: string; severity: string }) =>
          d.code === 'GE_SIM_BUGREPORT_DETERMINISTIC_MISMATCH' && d.severity === 'warn',
      ),
    ).toBe(true);

    // Direct runSim call also unwraps bundle without needing positional in runSimCommand
    const directSim = await runSim(
      { entry: entryPath, cwd: root, root, trace: outBundlePath, wasmDir, deterministic: true },
      { createHeadlessGame: mockCreateHeadlessGame },
    );
    expect(directSim.ok).toBe(true);
    expect(directSim.summary.bugReport?.schema).toBe('gerry.bugreport/1');
  });

  it('round-trips a browser runtime buildBugReportV1() bundle through validateBugReport and gerry sim --trace', async () => {
    const root = makeTempDir('gerry-runtime-bugreport-roundtrip-');
    const wasmDir = join(root, 'public/wasm');
    mkdirSync(wasmDir, { recursive: true });
    writeFileSync(
      join(wasmDir, 'gerry_sim_simd128.wasm'),
      makeSyntheticAbiWasm('sim_abi_version', GERRY_ABI_VERSION, 0x00),
    );
    writeFileSync(
      join(wasmDir, 'gerry_sim_deterministic.wasm'),
      makeSyntheticAbiWasm('sim_abi_version', GERRY_ABI_VERSION, 0x75),
    );

    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(
      join(root, 'src/game.mjs'),
      'export default { manifest: { id: "runtime-bugreport-rt", world: { dim: 3 } }, setup() {} };\n',
      'utf8',
    );

    const browserBundle = await buildBugReportV1({
      createdAt: '2027-01-01T00:00:00.000Z',
      crossOriginIsolated: true,
      userAgent: 'Mozilla/5.0 GerryTest/1.0',
      viewport: { width: 1280, height: 720, pixelRatio: 1 },
      dspAbiVersion: DSP_ABI_VERSION,
      cspViolations: [
        {
          blockedUri: 'https://evil.example/payload.js?token=secret123',
          violatedDirective: 'script-src-elem',
          effectiveDirective: 'script-src-elem',
          timestampMs: 123,
        },
      ],
      capture: {
        engineVersion: '0.6.6',
        abiVersion: GERRY_ABI_VERSION,
        layoutHash: GERRY_ABI_LAYOUT_HASH_HEX,
        buildCaps: 0x03,
        deterministicWasm: true,
        dim: 3,
        seed: 42,
        sceneHash: null,
        backend: 'webgpu',
        rendererInfo: 'Three.js r188 WebGPURenderer',
        hostMode: 'worker-sab',
        simUrl: 'http://localhost:5173/wasm/gerry_sim_simd128.wasm?token=abc',
        simSha256: 'deadbeefcafebabe',
        simDiagnostics: null,
        polish: null,
        truthHash: '0x1122334455667788',
        errors: ['Failed C:\\Users\\alice\\game.mjs for bob@example.org'],
        deviceLostEvents: [],
        ticks: [
          {
            tick: 0,
            dt: 1 / 60,
            actions: ['jump'],
            axes: { moveX: 0, moveY: 1, lookX: 0, lookY: 0, triggerL: 0, triggerR: 0 },
          },
        ],
        checkpoints: [{ tick: 1, stateHash: '0x1122334455667788' }],
      },
    });

    expect(browserBundle.schema).toBe('gerry.bugreport/1');
    expect(browserBundle.redacted).toBe(true);
    expect(browserBundle.environment.engineVersion).toBe('0.6.6');
    expect(browserBundle.environment.cliVersion).toBeNull();
    expect(browserBundle.environment.nodeVersion).toBeNull();
    expect(browserBundle.abi.abiVersion).toBe(GERRY_ABI_VERSION);
    expect(browserBundle.abi.dspAbiVersion).toBe(DSP_ABI_VERSION);
    expect(browserBundle.diagnostics.errorCount).toBe(1);
    expect(browserBundle.diagnostics.warningCount).toBe(1);
    expect(browserBundle.diagnostics.errors[0]).not.toContain('bob@example.org');
    expect(browserBundle.diagnostics.errors[0]).not.toContain('alice');
    expect(validateBugReport(browserBundle, { rootDir: root })).toEqual({ ok: true, diagnostics: [] });

    const bundlePath = join(root, 'browser-bug-bundle.json');
    writeFileSync(bundlePath, JSON.stringify(browserBundle, null, 2), 'utf8');

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));

    const simExit = await runSimCommand(
      ['--trace', bundlePath, '--root', root, '--wasm-dir', wasmDir, '--assert-determinism', '--json'],
      {
        cwd: root,
        createHeadlessGame: vi.fn(async (opts: { deterministicWasm?: boolean }) => ({
          dim: 3,
          seed: 42,
          tick: 1,
          deterministicWasm: Boolean(opts.deterministicWasm),
          step() {},
          async stepTicks() {},
          exportTrace: () => browserBundle.trace,
          stateHash: () => '0x1122334455667788',
          drainAudioEvents: () => [],
          spatialOracle: () => ({ ok: true, categories: {}, diagnostics: [] }),
          async dispose() {},
        })),
      },
    );
    expect(simExit).toBe(0);
    const env = JSON.parse(logs.at(-1)!);
    expect(env.ok).toBe(true);
    expect(env.summary.bugReport.schema).toBe('gerry.bugreport/1');
    expect(env.summary.bugReport.recordedDeterministicWasm).toBe(true);
    expect(env.summary.bugReport.currentWasmDeterministic).toBe(true);
  });
});
