import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXIT_INTEGRITY_MISMATCH,
  EXIT_OFFLINE,
  WasmIntegrityError,
  WasmOfflineError,
  buildCookerArgs,
  buildGhAttestationArgs,
  cookBundle,
  cookScene,
  downloadVerifiedFile,
  ensureWasm,
  extractStaticModuleSpecifiers,
  inspectAssetOrScene,
  inspectDistBundle,
  loadSchema,
  resolveAssetCookerPath,
  resolveExpectedAbiForRole,
  resolveSafeArtifactPath,
  runCli,
  runDoctor,
  runSim,
  sha256Buffer,
  upgradeProject,
  validateAgainstSchema,
  validateDownloadUrl,
  validateSceneDocument,
  verifyWasm,
} from '../src/index.mjs';
import { buildGcolArtifacts } from '../../../tools/asset-cooker/gcol/write-gcol.mjs';
import { loadCollisionMaterials } from '../../../tools/asset-cooker/gcol/materials.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const CLI_BIN = resolve(REPO_ROOT, 'packages/cli/bin/gerry.mjs');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * Builds a minimal valid 0-import WebAssembly binary exporting `sim_abi_version() -> i32`
 * (or `dsp_abi_version() -> i32`) returning the supplied 32-bit version word.
 */
function makeSyntheticAbiWasm(exportName: 'sim_abi_version' | 'dsp_abi_version', versionWord: number): Buffer {
  // Encode signed LEB128 for i32.const
  const leb = [];
  let val = versionWord | 0;
  while (true) {
    let byte = val & 0x7f;
    val >>= 7;
    const signBit = (byte & 0x40) !== 0;
    if ((val === 0 && !signBit) || (val === -1 && signBit)) {
      leb.push(byte);
      break;
    }
    leb.push(byte | 0x80);
  }
  const codeBody = [0x00, 0x41, ...leb, 0x0b]; // 0 locals, i32.const <v>, end
  const nameBytes = Buffer.from(exportName, 'utf8');
  const exportSection = [0x01, nameBytes.length, ...nameBytes, 0x00, 0x00];
  return Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    // Type section: 1 type () -> i32
    0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f,
    // Function section: 1 func of type 0
    0x03, 0x02, 0x01, 0x00,
    // Export section
    0x07, exportSection.length, ...exportSection,
    // Code section
    0x0a, codeBody.length + 2, 0x01, codeBody.length, ...codeBody,
  ]);
}

function writeTestLockProject(
  root: string,
  bytesByName: Record<string, Buffer>,
  abiHex = '0x00040000',
) {
  const roleByName: Record<string, string> = {
    'gerry_sim_simd128.wasm': 'sim-simd128',
    'gerry_sim_relaxed.wasm': 'sim-relaxed',
    'gerry_sim_2d_simd128.wasm': 'sim-2d-simd128',
    'gerry_sim_2d_relaxed.wasm': 'sim-2d-relaxed',
    'gerry_audio_dsp.wasm': 'audio-dsp',
    'gerry_audio_dsp.lite.wasm': 'audio-dsp-lite',
  };
  const files = Object.entries(bytesByName).map(([name, buf]) => ({
    role: roleByName[name] ?? 'audio-dsp',
    name,
    sha256: sha256Buffer(buf),
    bytes: buf.byteLength,
  }));
  const lock = {
    schemaVersion: 1 as const,
    engine: '0.2.0',
    tag: 'v0.2.0',
    repo: 'ClaudTheToad/gerry-engine',
    signerWorkflow: 'ClaudTheToad/gerry-engine/.github/workflows/release.yml',
    abiVersion: abiHex,
    dspAbiVersion: abiHex,
    attestationBundle: 'attestation.sigstore.json',
    files,
  };
  writeFileSync(join(root, 'gerry.lock.json'), JSON.stringify(lock, null, 2), 'utf8');
  return lock;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('@gerry-engine/cli', () => {
  it('hits local cache with zero network requests when all locked Wasm files match SHA-256', async () => {
    const projectRoot = makeTempDir('gerry-cli-cache-');
    const simBytes = makeSyntheticAbiWasm('sim_abi_version', 0x00020000);
    const relBytes = makeSyntheticAbiWasm('sim_abi_version', 0x00020000);
    const dspBytes = makeSyntheticAbiWasm('dsp_abi_version', 0x00020000);

    writeTestLockProject(projectRoot, {
      'gerry_sim_simd128.wasm': simBytes,
      'gerry_sim_relaxed.wasm': relBytes,
      'gerry_audio_dsp.wasm': dspBytes,
    });

    const cacheDir = join(projectRoot, 'node_modules/.cache/gerry-engine/wasm/0.2.0');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'gerry_sim_simd128.wasm'), simBytes);
    writeFileSync(join(cacheDir, 'gerry_sim_relaxed.wasm'), relBytes);
    writeFileSync(join(cacheDir, 'gerry_audio_dsp.wasm'), dspBytes);

    const fetchSpy = vi.fn(async () => {
      throw new Error('Network should never be called on cache hit');
    });

    const res = await ensureWasm({
      projectRoot,
      env: {},
      fetch: fetchSpy as unknown as typeof fetch,
      quiet: true,
    });

    expect(res.cacheHit).toBe(true);
    expect(res.source).toBe('cache');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rejects SHA-256 mismatch with exit code 2 and leaves no partial/corrupt files in cache', async () => {
    const projectRoot = makeTempDir('gerry-cli-mismatch-');
    const goodBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]);
    const badBytes = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0xff, 0xff, 0xff, 0xff]);
    writeTestLockProject(projectRoot, {
      'gerry_audio_dsp.wasm': goodBytes,
    });

    const fetchMock = vi.fn(async () => {
      return new Response(badBytes, {
        status: 200,
        headers: { 'content-length': String(badBytes.byteLength) },
      });
    });

    await expect(
      ensureWasm({
        projectRoot,
        env: {},
        fetch: fetchMock as unknown as typeof fetch,
        quiet: true,
      }),
    ).rejects.toMatchObject({
      name: 'WasmIntegrityError',
      exitCode: EXIT_INTEGRITY_MISMATCH,
    });

    const cacheDir = join(projectRoot, 'node_modules/.cache/gerry-engine/wasm/0.2.0');
    expect(existsSync(join(cacheDir, 'gerry_audio_dsp.wasm'))).toBe(false);
    const leftovers = existsSync(cacheDir) ? readdirSync(cacheDir) : [];
    expect(leftovers).toEqual([]);

    // CLI subprocess exit code 2 on local tampered wasm verify
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'gerry_audio_dsp.wasm'), badBytes);
    const proc = spawnSync(
      process.execPath,
      [CLI_BIN, 'wasm', 'verify', '--lock', join(projectRoot, 'gerry.lock.json'), '--cache-dir', cacheDir],
      { encoding: 'utf8' },
    );
    expect(proc.status).toBe(2);
    expect(proc.stderr).toMatch(/INTEGRITY ERROR|mismatch/i);
  });

  it('enforces HTTPS-only, host allow-list, <=3 redirects, and bytes*1.01 size cap', async () => {
    const tmp = makeTempDir('gerry-cli-net-');
    const dest = join(tmp, 'gerry_audio_dsp.wasm');
    const payload = Buffer.alloc(100, 0x42);
    const expectedSha = sha256Buffer(payload);

    // Non-HTTPS and non-allowlist URLs rejected immediately
    expect(() => validateDownloadUrl('http://github.com/ClaudTheToad/gerry-engine/releases/download/v0.2.0/a.wasm')).toThrow(/non-HTTPS/i);
    expect(() => validateDownloadUrl('https://evil.example.com/a.wasm')).toThrow(/untrusted download host/i);
    expect(() => validateDownloadUrl('https://user:pass@github.com/a.wasm')).toThrow(/embedded credentials/i);

    // Redirect to untrusted host rejected
    const badRedirectFetch = vi.fn(async (url: string) => {
      if (url.startsWith('https://github.com/')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://evil.example.com/payload.wasm' },
        });
      }
      return new Response(payload, { status: 200 });
    });
    await expect(
      downloadVerifiedFile({
        url: 'https://github.com/ClaudTheToad/gerry-engine/releases/download/v0.2.0/gerry_audio_dsp.wasm',
        fileName: 'gerry_audio_dsp.wasm',
        destPath: dest,
        expectedSha256: expectedSha,
        expectedBytes: payload.byteLength,
        fetchImpl: badRedirectFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/untrusted download host/i);

    // > 3 redirects rejected
    let hops = 0;
    const loopRedirectFetch = vi.fn(async () => {
      hops++;
      return new Response(null, {
        status: 302,
        headers: { location: `https://objects.githubusercontent.com/hop-${hops}.wasm` },
      });
    });
    await expect(
      downloadVerifiedFile({
        url: 'https://github.com/ClaudTheToad/gerry-engine/releases/download/v0.2.0/gerry_audio_dsp.wasm',
        fileName: 'gerry_audio_dsp.wasm',
        destPath: dest,
        expectedSha256: expectedSha,
        expectedBytes: payload.byteLength,
        fetchImpl: loopRedirectFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/Exceeded maximum redirect hops/i);

    // 3 valid redirects across GitHub allow-list hosts succeed + atomic write
    let validHop = 0;
    const okRedirectFetch = vi.fn(async () => {
      validHop++;
      if (validHop === 1) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/step1' },
        });
      }
      if (validHop === 2) {
        return new Response(null, {
          status: 307,
          headers: { location: 'https://release-assets.githubusercontent.com/step2' },
        });
      }
      if (validHop === 3) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://objects.githubusercontent.com/final.wasm' },
        });
      }
      return new Response(payload, { status: 200 });
    });
    const okRes = await downloadVerifiedFile({
      url: 'https://github.com/ClaudTheToad/gerry-engine/releases/download/v0.2.0/gerry_audio_dsp.wasm',
      fileName: 'gerry_audio_dsp.wasm',
      destPath: dest,
      expectedSha256: expectedSha,
      expectedBytes: payload.byteLength,
      fetchImpl: okRedirectFetch as unknown as typeof fetch,
    });
    expect(okRes.sha256).toBe(expectedSha);
    expect(readFileSync(dest)).toEqual(payload);

    // Size cap (> bytes * 1.01) rejected even when streamed without Content-Length
    const oversized = Buffer.alloc(105, 0x42);
    const oversizedFetch = vi.fn(async () => {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(oversized);
          controller.close();
        },
      });
      return new Response(stream, { status: 200 });
    });
    await expect(
      downloadVerifiedFile({
        url: 'https://github.com/ClaudTheToad/gerry-engine/releases/download/v0.2.0/gerry_audio_dsp.wasm',
        fileName: 'gerry_audio_dsp.wasm',
        destPath: join(tmp, 'oversized.wasm'),
        expectedSha256: sha256Buffer(oversized),
        expectedBytes: 100,
        fetchImpl: oversizedFetch as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/exceeded byte cap/i);
  });

  it('fails cleanly in GERRY_OFFLINE=1 mode with remediation and copies verified files from GERRY_WASM_MIRROR', async () => {
    const projectRoot = makeTempDir('gerry-cli-offline-');
    const mirrorDir = makeTempDir('gerry-cli-mirror-');
    const dspBytes = makeSyntheticAbiWasm('dsp_abi_version', 0x00020000);
    writeTestLockProject(projectRoot, { 'gerry_audio_dsp.wasm': dspBytes });

    // Offline cache miss -> WasmOfflineError (exit 3) with exact remediation text
    await expect(
      ensureWasm({
        projectRoot,
        env: { GERRY_OFFLINE: '1' },
        quiet: true,
      }),
    ).rejects.toThrow(/GERRY_OFFLINE=1.*GERRY_WASM_MIRROR.*GERRY_WASM_DIR/i);

    try {
      await ensureWasm({ projectRoot, env: { GERRY_OFFLINE: '1' }, quiet: true });
    } catch (err) {
      expect(err).toBeInstanceOf(WasmOfflineError);
      expect((err as { exitCode: number }).exitCode).toBe(EXIT_OFFLINE);
    }

    // Tampered mirror file -> WasmIntegrityError (exit 2)
    writeFileSync(join(mirrorDir, 'gerry_audio_dsp.wasm'), Buffer.from('corrupt-wasm'));
    await expect(
      ensureWasm({
        projectRoot,
        env: { GERRY_OFFLINE: '1', GERRY_WASM_MIRROR: mirrorDir },
        quiet: true,
      }),
    ).rejects.toBeInstanceOf(WasmIntegrityError);

    // Valid local mirror dir (and file:// URL) succeeds even with GERRY_OFFLINE=1!
    writeFileSync(join(mirrorDir, 'gerry_audio_dsp.wasm'), dspBytes);
    const mirrorUrl = pathToFileURL(mirrorDir).href;
    const mirrorRes = await ensureWasm({
      projectRoot,
      env: { GERRY_OFFLINE: '1', GERRY_WASM_MIRROR: mirrorUrl },
      quiet: true,
    });
    expect(mirrorRes.source).toBe('mirror:dir');
    expect(existsSync(join(mirrorRes.wasmDir, 'gerry_audio_dsp.wasm'))).toBe(true);
  });

  it('rejects Windows/POSIX path traversal and reserved device names safely', () => {
    const base = makeTempDir('gerry-cli-paths-');
    expect(resolveSafeArtifactPath(base, 'gerry_sim_simd128.wasm')).toBe(
      resolve(base, 'gerry_sim_simd128.wasm'),
    );
    for (const unsafe of [
      '',
      '../secret.wasm',
      '..\\secret.wasm',
      'sub/a.wasm',
      'sub\\a.wasm',
      'C:evil.wasm',
      'a\0b.wasm',
      '-flag.wasm',
      'CON.wasm',
      'nul.wasm',
      'LPT1.wasm',
    ]) {
      expect(resolveSafeArtifactPath(base, unsafe), `Should reject '${unsafe}'`).toBeNull();
    }
  });

  it('constructs strict gh attestation verify args with ClaudTheToad/gerry-engine and --bundle offline support', async () => {
    const projectRoot = makeTempDir('gerry-cli-attest-');
    const dspBytes = makeSyntheticAbiWasm('dsp_abi_version', 0x00020000);
    const lock = writeTestLockProject(projectRoot, { 'gerry_audio_dsp.wasm': dspBytes });
    const cacheDir = join(projectRoot, 'node_modules/.cache/gerry-engine/wasm/0.2.0');
    mkdirSync(cacheDir, { recursive: true });
    const wasmFile = join(cacheDir, 'gerry_audio_dsp.wasm');
    const bundleFile = join(cacheDir, 'attestation.sigstore.json');
    writeFileSync(wasmFile, dspBytes);
    writeFileSync(bundleFile, '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json"}');

    const argsWithBundle = buildGhAttestationArgs({
      filePath: wasmFile,
      lock,
      bundlePath: bundleFile,
    });
    expect(argsWithBundle).toEqual([
      'attestation',
      'verify',
      wasmFile,
      '--repo',
      'ClaudTheToad/gerry-engine',
      '--signer-workflow',
      'ClaudTheToad/gerry-engine/.github/workflows/release.yml',
      '--source-ref',
      'refs/tags/v0.2.0',
      '--deny-self-hosted-runners',
      '--bundle',
      bundleFile,
    ]);

    const spawnCalls: Array<{ cmd: string; args: string[] }> = [];
    const spawnSpy = vi.fn((cmd: string, args: string[]) => {
      spawnCalls.push({ cmd, args });
      return { status: 0, stdout: 'Verified!\n', stderr: '' };
    });

    const verified = await verifyWasm({
      projectRoot,
      env: { GERRY_STRICT: '1' },
      spawnSync: spawnSpy,
    });
    expect(verified.attested).toBe(true);
    expect(spawnCalls).toHaveLength(1);
    expect(spawnCalls[0]!.cmd).toBe('gh');
    expect(spawnCalls[0]!.args).toContain('--bundle');
    expect(existsSync(join(projectRoot, '.gerry/verified.json'))).toBe(true);
  });

  it('enforces CI attestation by default and permits unattested ensureWasm ONLY when GERRY_WASM_ALLOW_UNATTESTED === "1"', async () => {
    const projectRoot = makeTempDir('gerry-cli-ci-attest-');
    const dspBytes = makeSyntheticAbiWasm('dsp_abi_version', 0x00020000);
    writeTestLockProject(projectRoot, { 'gerry_audio_dsp.wasm': dspBytes });
    const cacheDir = join(projectRoot, 'node_modules/.cache/gerry-engine/wasm/0.2.0');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'gerry_audio_dsp.wasm'), dspBytes);

    const failSpawn = vi.fn(() => ({
      status: 1,
      stdout: '',
      stderr: 'no attestation found for artifact',
    }));

    // Real user projects under CI=true MUST still fail without GERRY_WASM_ALLOW_UNATTESTED=1
    await expect(
      ensureWasm({
        projectRoot,
        env: { CI: 'true' },
        spawnSync: failSpawn,
        quiet: true,
      }),
    ).rejects.toThrow(/Sigstore attestation verification failed/i);
    expect(failSpawn).toHaveBeenCalledTimes(1);

    // Non-"1" truthy values must NOT bypass CI attestation
    await expect(
      ensureWasm({
        projectRoot,
        env: { CI: 'true', GERRY_WASM_ALLOW_UNATTESTED: 'true' },
        spawnSync: failSpawn,
        quiet: true,
      }),
    ).rejects.toThrow(/Sigstore attestation verification failed/i);
    expect(failSpawn).toHaveBeenCalledTimes(2);

    // Explicit opt-in GERRY_WASM_ALLOW_UNATTESTED === '1' skips gh attestation verify in ensureWasm
    const allowed = await ensureWasm({
      projectRoot,
      env: { CI: 'true', GERRY_WASM_ALLOW_UNATTESTED: '1' },
      spawnSync: failSpawn,
      quiet: true,
    });
    expect(allowed.cacheHit).toBe(true);
    expect(allowed.attested).toBe(false);
    expect(failSpawn).toHaveBeenCalledTimes(2);
    expect(existsSync(join(projectRoot, '.gerry/verified.json'))).toBe(false);

    // Explicit verifyWasm({ attestation: true }) remains strict even if GERRY_WASM_ALLOW_UNATTESTED === '1'
    await expect(
      verifyWasm({
        projectRoot,
        env: { GERRY_WASM_ALLOW_UNATTESTED: '1' },
        attestation: true,
        spawnSync: failSpawn,
      }),
    ).rejects.toThrow(/Sigstore attestation verification failed/i);
  });

  it('runs gerry doctor (Node, headers, lock parity, ABI v4 + dim2 export) and gerry upgrade', async () => {
    const projectRoot = makeTempDir('gerry-cli-doctor-');
    const simBytes = makeSyntheticAbiWasm('sim_abi_version', 0x00040000);
    const sim2dBytes = makeSyntheticAbiWasm('sim_abi_version', 0x00040000);
    const dspBytes = makeSyntheticAbiWasm('dsp_abi_version', 0x00040000);
    writeTestLockProject(projectRoot, {
      'gerry_sim_simd128.wasm': simBytes,
      'gerry_sim_2d_simd128.wasm': sim2dBytes,
      'gerry_audio_dsp.wasm': dspBytes,
    });

    writeFileSync(
      join(projectRoot, 'package.json'),
      JSON.stringify(
        {
          name: 'my-test-game',
          version: '0.1.0',
          dependencies: { '@gerry-engine/gameplay': '0.1.0' },
          devDependencies: { '@gerry-engine/cli': '0.1.0' },
        },
        null,
        2,
      ),
      'utf8',
    );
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

    const cacheDir = join(projectRoot, 'node_modules/.cache/gerry-engine/wasm/0.2.0');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'gerry_sim_simd128.wasm'), simBytes);
    writeFileSync(join(cacheDir, 'gerry_sim_2d_simd128.wasm'), sim2dBytes);
    writeFileSync(join(cacheDir, 'gerry_audio_dsp.wasm'), dspBytes);

    // Before upgrade, lock parity should fail (0.1.0 != 0.2.0)
    const docBefore = await runDoctor({ projectRoot, env: {}, nodeVersion: '24.15.0' });
    expect(docBefore.ok).toBe(false);
    expect(docBefore.checks.find((c) => c.name === 'lock-parity')?.status).toBe('fail');
    expect(docBefore.checks.find((c) => c.name === 'abi-version')?.status).toBe('pass');

    // Incompatible ABI major version (v2 -> v3) refused by upgradeProject
    await expect(
      upgradeProject({
        projectRoot,
        to: '0.2.0',
        manifest: {
          schemaVersion: 1,
          engine: '0.2.0',
          tag: 'v0.2.0',
          abiVersion: '0x00020000',
          dspAbiVersion: '0x00020000',
          files: [],
        },
        noFetch: true,
        quiet: true,
      }),
    ).rejects.toThrow(/incompatible ABI major version/i);

    // Upgrade aligns package.json to 0.2.0 and preserves manifest checksums (ABI v4 + dim2)
    const customManifest = {
      schemaVersion: 1,
      engine: '0.2.0',
      tag: 'v0.2.0',
      repo: 'ClaudTheToad/gerry-engine',
      signerWorkflow: 'ClaudTheToad/gerry-engine/.github/workflows/release.yml',
      abiVersion: '0x00040000',
      dspAbiVersion: '0x00040000',
      files: [
        { role: 'sim-simd128', name: 'gerry_sim_simd128.wasm', sha256: sha256Buffer(simBytes), bytes: simBytes.byteLength },
        { role: 'sim-2d-simd128', name: 'gerry_sim_2d_simd128.wasm', sha256: sha256Buffer(sim2dBytes), bytes: sim2dBytes.byteLength },
        { role: 'audio-dsp', name: 'gerry_audio_dsp.wasm', sha256: sha256Buffer(dspBytes), bytes: dspBytes.byteLength },
      ],
    };
    const upRes = await upgradeProject({
      projectRoot,
      to: '0.2.0',
      manifest: customManifest,
      noFetch: true,
      quiet: true,
    });
    expect(upRes.updatedPackages).toEqual([
      '@gerry-engine/gameplay@0.2.0',
      '@gerry-engine/cli@0.2.0',
    ]);

    const docAfter = await runDoctor({ projectRoot, env: {}, nodeVersion: '24.15.0' });
    expect(docAfter.ok).toBe(true);

    // Offline local file:...tgz tarball installs satisfy lock-parity when installed version matches
    const filePkgDir = join(projectRoot, 'node_modules/@gerry-engine/gameplay');
    mkdirSync(filePkgDir, { recursive: true });
    writeFileSync(
      join(filePkgDir, 'package.json'),
      JSON.stringify({ name: '@gerry-engine/gameplay', version: '0.2.0' }),
      'utf8',
    );
    const cliPkgDir = join(projectRoot, 'node_modules/@gerry-engine/cli');
    mkdirSync(cliPkgDir, { recursive: true });
    writeFileSync(
      join(cliPkgDir, 'package.json'),
      JSON.stringify({ name: '@gerry-engine/cli', version: '0.2.0' }),
      'utf8',
    );
    const savedPkgJson = readFileSync(join(projectRoot, 'package.json'), 'utf8');
    writeFileSync(
      join(projectRoot, 'package.json'),
      JSON.stringify({
        name: 'my-game',
        dependencies: { '@gerry-engine/gameplay': 'file:../sdk/npm/gerry-engine-gameplay-0.2.0.tgz' },
        devDependencies: { '@gerry-engine/cli': 'file:../sdk/npm/gerry-engine-cli-0.2.0.tgz' },
      }),
      'utf8',
    );
    const docLocalFileOk = await runDoctor({ projectRoot, env: {}, nodeVersion: '24.15.0' });
    expect(docLocalFileOk.ok).toBe(true);
    expect(docLocalFileOk.checks.find((c) => c.name === 'lock-parity')?.status).toBe('pass');

    writeFileSync(
      join(projectRoot, 'package.json'),
      JSON.stringify({
        name: 'my-game',
        dependencies: { '@gerry-engine/gameplay': 'file:../sdk/npm/gerry-engine-gameplay-0.1.0.tgz' },
        devDependencies: { '@gerry-engine/cli': '0.2.0' },
      }),
      'utf8',
    );
    const docLocalFileBad = await runDoctor({ projectRoot, env: {}, nodeVersion: '24.15.0' });
    expect(docLocalFileBad.checks.find((c) => c.name === 'lock-parity')?.status).toBe('fail');
    writeFileSync(join(projectRoot, 'package.json'), savedPkgJson, 'utf8');

    // Role -> expected ABI mapping covers dim3, dim2, audio-dsp, and audio-dsp-lite
    expect(resolveExpectedAbiForRole('sim-2d-simd128', 0x00030000, 0x00030001)).toBe(0x00030000);
    expect(resolveExpectedAbiForRole('sim-2d-relaxed', 0x00030000, 0x00030001)).toBe(0x00030000);
    expect(resolveExpectedAbiForRole('audio-dsp', 0x00030000, 0x00030001)).toBe(0x00030001);
    expect(resolveExpectedAbiForRole('audio-dsp-lite', 0x00030000, 0x00030001)).toBe(0x00030001);

    // Invalid wasm bytes under sim-2d-relaxed degrade cleanly to warn (host lacks relaxed-simd)
    const invalidRelaxed2d = Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x01]);
    writeTestLockProject(projectRoot, {
      'gerry_sim_2d_simd128.wasm': sim2dBytes,
      'gerry_sim_2d_relaxed.wasm': invalidRelaxed2d,
      'gerry_audio_dsp.wasm': dspBytes,
    });
    writeFileSync(join(cacheDir, 'gerry_sim_2d_relaxed.wasm'), invalidRelaxed2d);
    const docRelaxed2d = await runDoctor({ projectRoot, env: {}, nodeVersion: '24.15.0' });
    expect(docRelaxed2d.ok).toBe(true);
    expect(docRelaxed2d.checks.find((c) => c.name === 'abi-sim-2d-relaxed')?.status).toBe('warn');

    // Unsupported Node.js version fails doctor cleanly
    const docBadNode = await runDoctor({ projectRoot, env: {}, nodeVersion: '20.11.0' });
    expect(docBadNode.ok).toBe(false);
    expect(docBadNode.checks.find((c) => c.name === 'node-version')?.status).toBe('fail');

    // Wrong ABI version in binary fails doctor (including dim2)
    const badAbiBytes = makeSyntheticAbiWasm('sim_abi_version', 0x00020000);
    writeTestLockProject(projectRoot, { 'gerry_sim_2d_simd128.wasm': badAbiBytes });
    writeFileSync(join(cacheDir, 'gerry_sim_2d_simd128.wasm'), badAbiBytes);
    const docBadAbi = await runDoctor({ projectRoot, env: {}, nodeVersion: '24.15.0' });
    expect(docBadAbi.ok).toBe(false);
    expect(docBadAbi.checks.find((c) => c.name === 'abi-version')?.status).toBe('fail');

    // runCli --help exits 0
    vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runCli(['--help'])).toBe(0);
  });

  it('validates Mode A eager startup graph via gerry doctor --bundle <distDir> (ignores lazy Mode B import(), catches split eager three chunks)', async () => {
    const distDir = makeTempDir('gerry-cli-bundle-');
    mkdirSync(join(distDir, 'assets'), { recursive: true });
    writeFileSync(
      join(distDir, 'index.html'),
      '<!doctype html><html><head><link rel="modulepreload" href="./assets/runtime-boot-111.js"></head><body><script type="module" crossorigin src="./assets/index-ok123.js"></script></body></html>',
      'utf8',
    );
    // Eager entry + modulepreload chunk stay <= 160 KiB and contain ONLY lazy dynamic import() to Mode B / Three.js
    writeFileSync(
      join(distDir, 'assets/index-ok123.js'),
      'import{boot}from"./runtime-boot-111.js";const m="import x from \'three\'";export async function start(modeB){if(modeB)return import("./assets/three-lazy999.js");return boot(m);}',
      'utf8',
    );
    writeFileSync(
      join(distDir, 'assets/runtime-boot-111.js'),
      'export function boot(s){return new Worker("./engine.worker.js",{name:s});}',
      'utf8',
    );
    // Lazy chunk exists on disk and contains Three.js — MUST NOT be flagged in Mode A eager check!
    writeFileSync(
      join(distDir, 'assets/three-lazy999.js'),
      `export const r="__THREE__";${'z'.repeat(200_000)}`,
      'utf8',
    );

    expect(
      extractStaticModuleSpecifiers(
        'import{a}from"./a.js";export*from"./b.js";const c="import z from \'three\'";const d=await import("./assets/three-lazy.js");',
      ),
    ).toEqual(['./a.js', './b.js']);

    const okChecks = inspectDistBundle(distDir);
    expect(okChecks.every((c) => c.status === 'pass')).toBe(true);

    const okDoctor = await runDoctor({
      projectRoot: distDir,
      bundleDir: distDir,
      nodeVersion: '24.15.0',
    });
    expect(okDoctor.ok).toBe(true);
    expect(okDoctor.checks.find((c) => c.name === 'bundle-entry-size')?.status).toBe('pass');
    expect(okDoctor.checks.find((c) => c.name === 'bundle-no-three')?.status).toBe('pass');

    // Eager split non-three-named vendor chunk pushing eager total > 163_840 B OR containing Three.js MUST fail!
    writeFileSync(
      join(distDir, 'assets/runtime-boot-111.js'),
      'import{R}from"./vendor-xyz.js";export function boot(){return R;}',
      'utf8',
    );
    writeFileSync(
      join(distDir, 'assets/vendor-xyz.js'),
      `export const R="WebGPURenderer";${'a'.repeat(170_000)}`,
      'utf8',
    );
    const leakedSplitChunk = await runDoctor({
      projectRoot: distDir,
      bundleDir: distDir,
      nodeVersion: '24.15.0',
    });
    expect(leakedSplitChunk.ok).toBe(false);
    expect(leakedSplitChunk.checks.find((c) => c.name === 'bundle-entry-size')?.status).toBe('fail');
    expect(leakedSplitChunk.checks.find((c) => c.name === 'bundle-no-three')?.status).toBe('fail');

    // Clean vendor-xyz.js, but modulepreload pulls in oversized chunk -> fails bundle-entry-size
    writeFileSync(join(distDir, 'assets/vendor-xyz.js'), 'export const R="ok";', 'utf8');
    writeFileSync(
      join(distDir, 'index.html'),
      '<!doctype html><html><head><link rel="modulepreload" href="./assets/preload-big.js"></head><body><script type="module" crossorigin src="./assets/index-ok123.js"></script></body></html>',
      'utf8',
    );
    writeFileSync(join(distDir, 'assets/preload-big.js'), 'x'.repeat(164_000), 'utf8');
    const bigPreload = await runDoctor({
      projectRoot: distDir,
      bundleDir: distDir,
      nodeVersion: '24.15.0',
    });
    expect(bigPreload.ok).toBe(false);
    expect(bigPreload.checks.find((c) => c.name === 'bundle-entry-size')?.status).toBe('fail');
    expect(bigPreload.checks.find((c) => c.name === 'bundle-no-three')?.status).toBe('pass');

    // Static import to three or three-*.js in entry fails bundle-no-three
    writeFileSync(
      join(distDir, 'index.html'),
      '<!doctype html><html><body><script type="module" crossorigin src="./assets/index-ok123.js"></script></body></html>',
      'utf8',
    );
    writeFileSync(
      join(distDir, 'assets/index-ok123.js'),
      'import * as THREE from "three"; console.log(THREE.REVISION);',
      'utf8',
    );
    const hasThree = await runDoctor({
      projectRoot: distDir,
      bundleDir: distDir,
      nodeVersion: '24.15.0',
    });
    expect(hasThree.ok).toBe(false);
    expect(hasThree.checks.find((c) => c.name === 'bundle-no-three')?.status).toBe('fail');
  });

  it('validates gerry cook scene manifests (schema, dim, --root containment, topological parents, gcol/vat/groups/audio)', async () => {
    const root = makeTempDir('gerry-cli-scene-');
    const outside = makeTempDir('gerry-cli-scene-outside-');
    mkdirSync(join(root, 'scenes'), { recursive: true });
    mkdirSync(join(root, 'assets/vats'), { recursive: true });
    mkdirSync(join(root, 'assets/audio'), { recursive: true });

    writeFileSync(join(root, 'assets/arena.gcol'), Buffer.from('GCOL'));
    writeFileSync(join(root, 'assets/crate.glb'), Buffer.from('glTF'));
    writeFileSync(join(root, 'assets/audio/alarm.gab'), Buffer.from('GAB1'));
    writeFileSync(join(root, 'assets/vats/drone.mesh.glb'), Buffer.from('glTF'));
    writeFileSync(join(root, 'assets/vats/drone.vat.pos.ktx2'), Buffer.from('KTX2'));
    writeFileSync(join(root, 'assets/vats/drone.vat.nrm.ktx2'), Buffer.from('KTX2'));
    writeFileSync(
      join(root, 'assets/vats/drone.vat.json'),
      JSON.stringify({
        schema: 'gerry.vat/1',
        mesh: { file: 'drone.mesh.glb' },
        textures: {
          position: { file: 'drone.vat.pos.ktx2' },
          normal: { file: 'drone.vat.nrm.ktx2' },
        },
      }),
      'utf8',
    );
    writeFileSync(join(outside, 'secret.gcol'), Buffer.from('GCOL'));

    const validScene = {
      schema: 'gerry.scene/1',
      dim: 3,
      assets: {
        crateMesh: { mesh: '/assets/crate.glb' },
        droneVat: { vat: '/assets/vats/drone.vat.json' },
        alarmSound: '/assets/audio/alarm.gab',
      },
      collision: {
        gcol: '/assets/arena.gcol',
        groups: {
          door_main: { toggleable: true, startDisabled: false },
        },
      },
      entities: [
        { id: 'room_root', asset: 'crateMesh', collisionGroup: 'door_main' },
        { id: 'drone_1', parent: 'room_root', vat: 'droneVat' },
      ],
      audio: {
        emitters: [
          { id: 'alarm_1', asset: 'alarmSound', entity: 'room_root', bus: 'critical' },
        ],
      },
    };
    const scenePath = join(root, 'scenes/arena.gscene.json');
    writeFileSync(scenePath, JSON.stringify(validScene, null, 2), 'utf8');

    const res = cookScene(scenePath, { root });
    expect(res).toMatchObject({
      status: 'ok',
      schema: 'gerry.scene/1',
      dim: 3,
      assetCount: 3,
      entityCount: 2,
      collisionGroupCount: 1,
      audioEmitterCount: 1,
    });
    expect(res.gcolFiles).toHaveLength(1);
    expect(res.vatFiles).toHaveLength(1);

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await runCli(['cook', 'scene', scenePath, '--root', root, '--json'])).toBe(0);
    const cookEnvelope = JSON.parse(String(logSpy.mock.calls.at(-1)?.[0]));
    expect(cookEnvelope.schemaVersion).toBe(1);
    expect(cookEnvelope.command).toBe('cook scene');
    expect(cookEnvelope.ok).toBe(true);
    expect(cookEnvelope.summary.status).toBe('ok');
    expect(cookEnvelope.timing).toBeUndefined();

    // Reject wrong schema & dim
    const badSchemaPath = join(root, 'scenes/bad-schema.gscene.json');
    writeFileSync(badSchemaPath, JSON.stringify({ ...validScene, schema: 'gerry.scene/99' }), 'utf8');
    expect(() => cookScene(badSchemaPath, { root })).toThrow(/Unsupported scene schema/i);

    const badDimPath = join(root, 'scenes/bad-dim.gscene.json');
    writeFileSync(badDimPath, JSON.stringify({ ...validScene, dim: 4 }), 'utf8');
    expect(() => cookScene(badDimPath, { root })).toThrow(/Invalid scene 'dim'/i);

    // Reject path traversal outside --root
    const traversalPath = join(root, 'scenes/traversal.gscene.json');
    writeFileSync(
      traversalPath,
      JSON.stringify({
        ...validScene,
        collision: { gcol: `../../${basename(outside)}/secret.gcol` },
      }),
      'utf8',
    );
    expect(() => cookScene(traversalPath, { root })).toThrow(/escaping --root boundary/i);

    // Reject missing .gcol and missing .vat.json
    const missingGcolPath = join(root, 'scenes/missing-gcol.gscene.json');
    writeFileSync(
      missingGcolPath,
      JSON.stringify({ ...validScene, collision: { gcol: '/assets/missing.gcol' } }),
      'utf8',
    );
    expect(() => cookScene(missingGcolPath, { root })).toThrow(/Missing collision\.gcol/i);

    const missingVatPath = join(root, 'scenes/missing-vat.gscene.json');
    writeFileSync(
      missingVatPath,
      JSON.stringify({
        ...validScene,
        entities: [{ id: 'd', vat: '/assets/vats/missing.vat.json' }],
        audio: undefined,
        collision: { gcol: '/assets/arena.gcol' },
      }),
      'utf8',
    );
    expect(() => cookScene(missingVatPath, { root })).toThrow(/Missing entity 'd\.vat'/i);

    // Reject parent cycle and non-topological order (child before parent)
    const cyclePath = join(root, 'scenes/cycle.gscene.json');
    writeFileSync(
      cyclePath,
      JSON.stringify({
        ...validScene,
        audio: undefined,
        collision: undefined,
        entities: [
          { id: 'a', parent: 'b' },
          { id: 'b', parent: 'a' },
        ],
      }),
      'utf8',
    );
    expect(() => cookScene(cyclePath, { root })).toThrow(/cycle detected/i);

    const outOfOrderPath = join(root, 'scenes/order.gscene.json');
    writeFileSync(
      outOfOrderPath,
      JSON.stringify({
        ...validScene,
        audio: undefined,
        collision: undefined,
        entities: [
          { id: 'child', parent: 'parent' },
          { id: 'parent' },
        ],
      }),
      'utf8',
    );
    expect(() => cookScene(outOfOrderPath, { root })).toThrow(/topologically ordered/i);

    // Reject invalid collisionGroup & audio emitter refs
    const badGroupPath = join(root, 'scenes/bad-group.gscene.json');
    writeFileSync(
      badGroupPath,
      JSON.stringify({
        ...validScene,
        entities: [{ id: 'room_root', collisionGroup: 'nonexistent_group' }],
        audio: undefined,
      }),
      'utf8',
    );
    expect(() => cookScene(badGroupPath, { root })).toThrow(/unknown collision group/i);

    const badEmitterPath = join(root, 'scenes/bad-emitter.gscene.json');
    writeFileSync(
      badEmitterPath,
      JSON.stringify({
        ...validScene,
        audio: { emitters: [{ id: 'e1', asset: 'missing_sound' }] },
      }),
      'utf8',
    );
    expect(() => cookScene(badEmitterPath, { root })).toThrow(/unknown asset/i);

    // Accept GameplayScene nested assets.{shapes, vatArchetypes, heroArchetypes, sounds} & #NodeFragment mesh refs
    writeFileSync(join(root, 'assets/env.glb'), Buffer.from('glTF'));
    writeFileSync(join(root, 'assets/heroes.glb'), Buffer.from('glTF'));
    writeFileSync(join(root, 'assets/ibl.f16z'), Buffer.from('F16Z'));
    writeFileSync(join(root, 'assets/albedo.png'), Buffer.from('PNG'));
    const nestedScenePath = join(root, 'scenes/nested-foundry.gscene.json');
    writeFileSync(
      nestedScenePath,
      JSON.stringify({
        schema: 'gerry.scene/1',
        dim: 3,
        environment: { iblUrl: '/assets/ibl.f16z' },
        staticChunks: [{ id: 'env', url: '/assets/env.glb', excludeNodes: ['Door_L'] }],
        assets: {
          shapes: {
            crate: { mesh: '/assets/crate.glb#Phys_Crate_0', kind: 'box', dims: [0.5, 0.5, 0.5] },
          },
          vatArchetypes: [
            {
              shape: 'drone',
              meshUrl: '/assets/vats/drone.mesh.glb',
              vatJsonUrl: '/assets/vats/drone.vat.json',
              posKtx2Url: '/assets/vats/drone.vat.pos.ktx2',
              nrmKtx2Url: '/assets/vats/drone.vat.nrm.ktx2',
              albedoUrl: '/assets/albedo.png',
            },
          ],
          heroArchetypes: [{ meshId: 10, url: '/assets/heroes.glb', nodeName: 'Hero_Bot' }],
          sounds: {
            alarm: '/assets/audio/alarm.gab',
          },
        },
        collision: { gcol: '/assets/arena.gcol' },
        entities: [{ id: 'box_1', mesh: '/assets/crate.glb#Phys_Crate_0' }],
        audio: {
          emitters: [{ id: 'alarm_em', asset: 'alarm', position: [0, 2, 0], bus: 'ambience' }],
        },
      }),
      'utf8',
    );
    const nestedRes = cookScene(nestedScenePath, { root });
    expect(nestedRes.status).toBe('ok');
    expect(nestedRes.vatFiles).toHaveLength(1);
    expect(nestedRes.audioEmitterCount).toBe(1);
  });

  it('resolves asset-cooker and translates gerry cook <collision|vat|mesh> arguments cleanly', async () => {
    const cookerPath = resolveAssetCookerPath({ projectRoot: REPO_ROOT });
    expect(cookerPath).toBe(resolve(REPO_ROOT, 'tools/asset-cooker/cli.mjs'));

    expect(
      buildCookerArgs('collision', ['level.tmj', 'level.gcol', '--dim', '2', '--check']),
    ).toMatchObject({
      cookerArgs: ['--cook-collision', 'level.tmj', 'level.gcol', '--dim', '2', '--check'],
    });
    expect(
      buildCookerArgs('vat', ['enemy.glb', 'out/enemy', '--clips', 'idle:loop', '--fps', '30']),
    ).toMatchObject({
      cookerArgs: ['--cook-vat', 'enemy.glb', 'out/enemy', '--clips', 'idle:loop', '--fps', '30'],
    });
    expect(
      buildCookerArgs('mesh', ['prop.glb', 'out/prop.glb', '--lods', '1.0,0.5,0.25', '--check']),
    ).toMatchObject({
      cookerArgs: ['--cook-mesh', 'prop.glb', 'out/prop.glb', '--lods', '1.0,0.5,0.25', '--check'],
    });

    expect(() => buildCookerArgs('vat', ['enemy.glb', 'out/enemy'])).toThrow(/--clips/i);
    expect(() => buildCookerArgs('mesh', ['only-one.glb'])).toThrow(/requires exactly 2/i);
    expect(() => buildCookerArgs('collision', ['a.glb', 'b.gcol', '--bogus'])).toThrow(
      /Unsupported flag/i,
    );

    // Real end-to-end 2D Tiled .tmj -> .gcol cook via `gerry cook collision`
    const workDir = makeTempDir('gerry-cli-cook-2d-');
    const tmjPath = join(workDir, 'arena.tmj');
    const gcolPath = join(workDir, 'arena.gcol');
    writeFileSync(
      tmjPath,
      JSON.stringify({
        type: 'map',
        tiledversion: '1.10.2',
        width: 4,
        height: 4,
        tilewidth: 32,
        tileheight: 32,
        layers: [
          {
            type: 'objectgroup',
            name: 'collision',
            objects: [
              { id: 1, name: 'floor', x: 0, y: 96, width: 128, height: 32 },
              { id: 2, name: 'wall', x: 0, y: 0, width: 32, height: 96 },
            ],
          },
        ],
      }),
      'utf8',
    );
    const proc = spawnSync(
      process.execPath,
      [CLI_BIN, 'cook', 'collision', tmjPath, gcolPath, '--dim', '2', '--ppm', '32', '--root', workDir],
      { encoding: 'utf8' },
    );
    expect(proc.status).toBe(0);
    expect(existsSync(gcolPath)).toBe(true);
    expect(existsSync(`${gcolPath}.json`)).toBe(true);

    // Forward --json cleanly for cook collision
    const jsonCookProc = spawnSync(
      process.execPath,
      [CLI_BIN, 'cook', 'collision', tmjPath, gcolPath, '--dim', '2', '--ppm', '32', '--root', workDir, '--json'],
      { encoding: 'utf8' },
    );
    expect(jsonCookProc.status).toBe(0);
    const cookColEnv = JSON.parse(jsonCookProc.stdout);
    expect(cookColEnv.schemaVersion).toBe(1);
    expect(cookColEnv.command).toBe('cook collision');
    expect(cookColEnv.ok).toBe(true);
    expect(cookColEnv.timing).toBeUndefined();
  });

  it('supports v0.5.0 optional dim, inline ent.emitter/ent.audio, --manifest, --strict, and semantic collision checks', () => {
    const root = makeTempDir('gerry-cli-v05-scene-');
    mkdirSync(join(root, 'assets'), { recursive: true });
    mkdirSync(join(root, 'scenes'), { recursive: true });
    writeFileSync(join(root, 'assets/beep.gab'), Buffer.from('GAB'));
    writeFileSync(join(root, 'assets/crate.glb'), Buffer.from('glTF'));
    writeFileSync(
      join(root, 'assets/game-manifest.ts'),
      `export const manifest = {\n  shapes: {\n    crateFromTs: { kind: 'box', dims: [0.5, 0.5, 0.5] },\n  },\n};\n`,
      'utf8',
    );

    const compatScene = {
      schema: 'gerry.scene/1',
      // dim intentionally omitted (v0.4.0 backwards compatibility -> defaults to 3 + warn)
      customLegacyFlag: true,
      assets: {
        sounds: {
          beep: '/assets/beep.gab',
        },
      },
      prefabs: {
        cratePrefab: { shape: 'crateFromTs' },
      },
      entities: [
        {
          id: 'alarm_box',
          prefab: 'cratePrefab',
          emitter: { sound: 'beep', bus: 'critical', gain: 0.75, pitch: 1.0, loop: true },
          audio: { sound: 'beep', bus: 'combat' },
        },
        {
          id: 'unmatched_prop',
          shape: 'missingExternalShape',
        },
      ],
      lights: [{ id: 'key', type: 'point', color: '#ffffff', intensity: 2.0, radius: 8.0, position: [0, 3, 0] }],
      decals: { items: [{ position: [0, 0, 1], halfExtents: [0.5, 0.5, 0.5] }] },
      nav: { originX: -4, originZ: -4, cellM: 1, w: 8, h: 8, goals: [{ slot: 0, x: 1, z: 2 }] },
      ai: { archetypes: [{ id: 0, spec: { brainKind: 1, moveSpeed: 3.5 } }] },
      cameras: { main: { position: [0, 2, 5], lookAt: [0, 1, 0], fov: 60 } },
    };

    const scenePath = join(root, 'scenes/compat.gscene.json');
    writeFileSync(scenePath, JSON.stringify(compatScene, null, 2), 'utf8');

    // Non-strict passes with warnings (omitted dim, legacy unknown key, unresolved external shape)
    const nonStrict = cookScene(scenePath, { root, manifest: 'assets/game-manifest.ts' });
    expect(nonStrict.dim).toBe(3);
    expect(nonStrict.warnings?.length).toBeGreaterThanOrEqual(2);
    expect(nonStrict.diagnostics?.some((d) => d.code === 'GE_SCENE_DIM_OMITTED')).toBe(true);
    expect(nonStrict.diagnostics?.some((d) => d.code === 'GE_SCENE_UNRESOLVED_SHAPE')).toBe(true);

    // cookBundle also validates scenes when `dim` is omitted (fixes cook.mjs:962 skip)
    const bundleOut = join(root, 'compat.gscnb');
    const bundleSummary = cookBundle(scenePath, bundleOut, { root });
    expect(bundleSummary.entryCount).toBeGreaterThanOrEqual(1);

    // --strict promotes warnings to errors
    expect(() => cookScene(scenePath, { root, strict: true })).toThrow();

    // Malformed inline emitter fails even in non-strict mode
    const badInline = validateSceneDocument(
      {
        schema: 'gerry.scene/1',
        dim: 3,
        entities: [{ id: 'bad', emitter: { bus: 'critical' } }],
      },
      { rootDir: root },
    );
    expect(badInline.ok).toBe(false);
    expect(badInline.diagnostics.some((d) => d.code === 'GE_SCENE_INLINE_EMITTER_SOUND')).toBe(true);

    // Duplicate meshId & cohortBucket collision detection + unknown prefab + duplicate nav slot
    const collisionCheck = validateSceneDocument(
      {
        schema: 'gerry.scene/1',
        dim: 3,
        assets: {
          shapes: {
            a: { kind: 'box', dims: [1, 1, 1], meshId: 5, cohortBucket: 2 },
            b: { kind: 'sphere', dims: [1, 1, 1], meshId: 5, cohortBucket: 2 },
          },
        },
        entities: [{ id: 'e1', prefab: 'noSuchPrefab' }],
        nav: { goals: [{ slot: 1, x: 0, z: 0 }, { slot: 1, x: 2, z: 2 }] },
      },
      { rootDir: root },
    );
    expect(collisionCheck.ok).toBe(false);
    expect(collisionCheck.diagnostics.some((d) => d.code === 'GE_SCENE_DUPLICATE_MESH_ID')).toBe(true);
    expect(collisionCheck.diagnostics.some((d) => d.code === 'GE_SCENE_COHORT_BUCKET_COLLISION')).toBe(true);
    expect(collisionCheck.diagnostics.some((d) => d.code === 'GE_SCENE_UNKNOWN_PREFAB')).toBe(true);
    expect(collisionCheck.diagnostics.some((d) => d.code === 'GE_SCENE_NAV_DUPLICATE_SLOT')).toBe(true);
  });

  it('emits canonical sorted --json envelopes without timestamps unless --timing across wasm, doctor, and upgrade', async () => {
    const projectDir = makeTempDir('gerry-cli-json-env-');
    writeFileSync(
      join(projectDir, 'package.json'),
      JSON.stringify({ name: 'json-test', version: '1.0.0', dependencies: { '@gerry-engine/abi': '0.4.0' } }),
    );
    writeFileSync(
      join(projectDir, 'gerry.lock.json'),
      JSON.stringify({
        schemaVersion: 1,
        engine: '0.4.0',
        tag: 'v0.4.0',
        repo: 'ClaudTheToad/gerry-engine',
        signerWorkflow: 'ClaudTheToad/gerry-engine/.github/workflows/release.yml',
        abiVersion: '0x00030000',
        files: [
          { role: 'sim-simd128', name: 'gerry_sim_simd128.wasm', sha256: 'a'.repeat(64), bytes: 10 },
        ],
      }),
    );

    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((msg) => logs.push(String(msg)));

    const assertCanonical = (obj: Record<string, unknown>, expectTiming: boolean) => {
      expect(obj.schemaVersion).toBe(1);
      expect(typeof obj.command).toBe('string');
      expect(typeof obj.ok).toBe('boolean');
      expect(Array.isArray(obj.diagnostics)).toBe(true);
      const raw = JSON.stringify(obj);
      const summaryObj = (obj.summary ?? {}) as Record<string, unknown>;
      for (const pathKey of ['lockPath', 'projectRoot', 'wasmDir', 'rootDir', 'scenePath']) {
        if (typeof summaryObj[pathKey] === 'string') {
          expect(summaryObj[pathKey]).not.toMatch(/\\/);
        }
      }
      if (!expectTiming) {
        expect(obj.timing).toBeUndefined();
        expect(raw).not.toMatch(/timestampMs|durationMs|verifiedAt/);
      } else {
        expect(typeof (obj.timing as { durationMs?: number })?.durationMs).toBe('number');
      }
      const keys = Object.keys(obj);
      expect(keys).toEqual([...keys].sort());
    };

    expect(await runCli(['wasm', 'status', '--json'], { projectRoot: projectDir, env: {} })).toBe(0);
    assertCanonical(JSON.parse(logs.at(-1)!), false);

    expect(await runCli(['wasm', 'status', '--json', '--timing'], { projectRoot: projectDir, env: {} })).toBe(0);
    assertCanonical(JSON.parse(logs.at(-1)!), true);

    await runCli(['doctor', '--json'], { projectRoot: projectDir, nodeVersion: '24.15.0', env: {} });
    const docEnv = JSON.parse(logs.at(-1)!);
    assertCanonical(docEnv, false);
    expect(docEnv.command).toBe('doctor');
    expect(Array.isArray(docEnv.summary.checks)).toBe(true);

    const embeddedManifestEngine = JSON.parse(
      readFileSync(join(REPO_ROOT, 'packages/cli/release-manifest.json'), 'utf8'),
    ).engine as string;

    expect(
      await runCli(['upgrade', '--dry-run', '--no-fetch', '--to', embeddedManifestEngine, '--json'], {
        projectRoot: projectDir,
        env: {},
      }),
    ).toBe(0);
    assertCanonical(JSON.parse(logs.at(-1)!), false);
  });

  it('runs gerry inspect passive spatial oracle on .glb, .gcol, .gscene.json, .gscnb, and foundry-breach', async () => {
    const root = makeTempDir('gerry-cli-inspect-');
    const outside = makeTempDir('gerry-cli-inspect-outside-');
    mkdirSync(join(root, 'assets'), { recursive: true });
    mkdirSync(join(root, 'scenes'), { recursive: true });

    const buildGlb = (gltfJson: Record<string, unknown>) => {
      const jsonBytes = new TextEncoder().encode(JSON.stringify(gltfJson));
      const jsonPad = (jsonBytes.byteLength + 3) & ~3;
      const binPad = 4;
      const total = 12 + 8 + jsonPad + 8 + binPad;
      const buf = new Uint8Array(total);
      const dv = new DataView(buf.buffer);
      dv.setUint32(0, 0x46546c67, true);
      dv.setUint32(4, 2, true);
      dv.setUint32(8, total, true);
      dv.setUint32(12, jsonPad, true);
      dv.setUint32(16, 0x4e4f534a, true);
      buf.set(jsonBytes, 20);
      for (let i = jsonBytes.byteLength; i < jsonPad; i++) buf[20 + i] = 0x20;
      const binOff = 20 + jsonPad;
      dv.setUint32(binOff, binPad, true);
      dv.setUint32(binOff + 4, 0x004e4942, true);
      return buf;
    };

    const envGlb = buildGlb({
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0, 1, 2] }],
      nodes: [
        { name: 'CoveredWall', mesh: 0 },
        { name: 'UncoveredRamp', mesh: 1 },
        { name: 'ExcludedTrim', mesh: 2 },
      ],
      meshes: [
        { name: 'Wall', primitives: [{ attributes: { POSITION: 0 } }] },
        { name: 'Ramp', primitives: [{ attributes: { POSITION: 1 } }] },
        { name: 'Trim', primitives: [{ attributes: { POSITION: 2 } }] },
      ],
      accessors: [
        { componentType: 5126, count: 8, type: 'VEC3', min: [0, 0, 0], max: [4, 2, 1] },
        { componentType: 5126, count: 8, type: 'VEC3', min: [20, 0, 0], max: [24, 2, 2] },
        { componentType: 5126, count: 8, type: 'VEC3', min: [40, 0, 0], max: [44, 2, 2] },
      ],
    });
    writeFileSync(join(root, 'assets/env.glb'), envGlb);
    writeFileSync(join(outside, 'secret.glb'), envGlb);

    const matTable = loadCollisionMaterials();
    const { blob: gcolBlob, manifest: gcolManifest } = buildGcolArtifacts(
      [
        {
          kind: 1, // Box
          name: 'WallBox',
          materialName: 'concrete',
          flags: 1,
          aabbMin: [0, 0, 0],
          aabbMax: [4, 2, 1],
          box: { center: [2, 1, 0.5], halfExtents: [2, 1, 0.5], quatXyzw: [0, 0, 0, 1] },
        },
        {
          kind: 1, // Ghost Box nowhere near visual geometry
          name: 'GhostBox',
          materialName: 'concrete',
          flags: 1,
          aabbMin: [-30, 0, -30],
          aabbMax: [-26, 2, -26],
          box: { center: [-28, 1, -28], halfExtents: [2, 1, 2], quatXyzw: [0, 0, 0, 1] },
        },
        {
          kind: 1, // Overlapping box inside WallBox
          name: 'OverlapBox',
          materialName: 'concrete',
          flags: 1,
          aabbMin: [0.5, 0, 0],
          aabbMax: [3.5, 2, 1],
          box: { center: [2, 1, 0.5], halfExtents: [1.5, 1, 0.5], quatXyzw: [0, 0, 0, 1] },
        },
      ],
      matTable,
      { dim: 3 },
    );
    writeFileSync(join(root, 'assets/level.gcol'), gcolBlob);
    writeFileSync(join(root, 'assets/level.gcol.json'), JSON.stringify(gcolManifest, null, 2));

    const sceneObj = {
      schema: 'gerry.scene/1',
      dim: 3,
      staticChunks: [
        { id: 'main', url: '/assets/env.glb', excludeNodes: ['ExcludedTrim'] },
      ],
      assets: {
        shapes: {
          crate: { kind: 'box', dims: [0.5, 0.5, 0.5] },
        },
      },
      collision: { gcol: '/assets/level.gcol' },
      entities: [
        { id: 'crate_scaled', shape: 'crate', position: [2, 1, 0.5], scale: 2 },
      ],
    };
    const scenePath = join(root, 'scenes/arena.gscene.json');
    writeFileSync(scenePath, JSON.stringify(sceneObj, null, 2));

    const inspected = await inspectAssetOrScene(scenePath, { root });
    expect(inspected.ok).toBe(true); // warnings only in non-strict mode
    const codes = new Set(inspected.diagnostics.map((d) => d.code));
    expect(codes.has('GE_INSPECT_UNCOVERED_MESH')).toBe(true);
    expect(codes.has('GE_INSPECT_GHOST_COLLIDER')).toBe(true);
    expect(codes.has('GE_INSPECT_STATIC_OVERLAP')).toBe(true);
    expect(codes.has('GE_INSPECT_ENTITY_SCALE_COLLIDER')).toBe(true);
    expect(codes.has('GE_INSPECT_ENTITY_GCOL_OVERLAP')).toBe(true);
    // ExcludedTrim must NOT trigger uncovered mesh warning
    const uncoveredMsgs = inspected.diagnostics
      .filter((d) => d.code === 'GE_INSPECT_UNCOVERED_MESH')
      .map((d) => d.message);
    expect(uncoveredMsgs.some((m) => m.includes('ExcludedTrim'))).toBe(false);
    expect(uncoveredMsgs.some((m) => m.includes('UncoveredRamp'))).toBe(true);
    // Canonical sorted `ot` table
    const otIds = inspected.summary.ot.map((o) => o.id);
    expect(otIds).toEqual([...otIds].sort());
    expect(inspected.summary.ot.length).toBeGreaterThanOrEqual(5);

    // Inspect packed .gscnb bundle passively
    const gscnbPath = join(root, 'scenes/arena.gscnb');
    cookBundle(scenePath, gscnbPath, { root });
    const inspectedBundle = await inspectAssetOrScene(gscnbPath, { root });
    expect(inspectedBundle.summary.kind).toBe('gscnb');
    expect(inspectedBundle.summary.ot.length).toBe(inspected.summary.ot.length);

    // Inspect .glb and .gcol directly & enforce --root traversal check
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((m) => logs.push(String(m)));
    expect(await runCli(['inspect', join(root, 'assets/env.glb'), '--root', root, '--json'])).toBe(0);
    expect(JSON.parse(logs.at(-1)!).summary.kind).toBe('glb');
    expect(await runCli(['inspect', join(root, 'assets/level.gcol'), '--root', root, '--json'])).toBe(0);
    expect(JSON.parse(logs.at(-1)!).summary.kind).toBe('gcol');
    expect(await runCli(['inspect', scenePath, '--root', root, '--strict', '--json'])).toBe(1);
    await expect(inspectAssetOrScene(join(outside, 'secret.glb'), { root })).rejects.toThrow(/escaping --root/i);

    // Real foundry-breach.gscene.json passive inspect works cleanly
    const foundryScene = resolve(REPO_ROOT, 'assets/foundry/foundry-breach.gscene.json');
    if (existsSync(foundryScene)) {
      const foundryReport = await inspectAssetOrScene(foundryScene, {
        root: resolve(REPO_ROOT, 'assets/foundry'),
      });
      expect(foundryReport.ok).toBe(true);
      expect(foundryReport.summary.ot.length).toBeGreaterThan(20);
    }
  });

  it('executes gerry sim wrapper with injected createHeadlessGame, trace validation/recording, and determinism assertions', async () => {
    const dir = makeTempDir('gerry-cli-sim-');
    const entryPath = join(dir, 'game.mjs');
    writeFileSync(
      entryPath,
      `export default { step() {}, reset() {} };\n`,
      'utf8',
    );
    const traceOutPath = join(dir, 'recorded.trace.json');

    let counter = 0;
    const deterministicFactory = async ({ seed, dim, deterministicWasm }: Record<string, unknown>) => {
      let tick = 0;
      const recorded: unknown[] = [];
      return {
        dim,
        seed,
        async step(n = 1) {
          tick += n;
        },
        setInput(frame: unknown) {
          recorded.push(frame);
        },
        stateHash() {
          return `hash_dim${dim}_seed${seed}_t${tick}_det${deterministicWasm ? 1 : 0}`;
        },
        exportTrace() {
          return {
            schema: 'gerry.trace/1',
            abiVersion: 3,
            dim,
            seed,
            sceneHash: null,
            deterministicWasm: Boolean(deterministicWasm),
            ticks: recorded,
            checkpoints: [{ tick, stateHash: `hash_dim${dim}_seed${seed}_t${tick}_det${deterministicWasm ? 1 : 0}` }],
          };
        },
        oracle() {
          return { ok: true, diagnostics: [] };
        },
        dispose() {},
      };
    };

    const simRes = await runSim(
      {
        entry: entryPath,
        cwd: dir,
        ticks: 15,
        seed: 42,
        dim: 3,
        record: traceOutPath,
        assertDeterminism: true,
        spatialCheck: true,
      },
      { createHeadlessGame: deterministicFactory },
    );
    expect(simRes.ok).toBe(true);
    expect(simRes.summary.determinismPassed).toBe(true);
    expect(simRes.summary.ticks).toBe(15);
    expect(existsSync(traceOutPath)).toBe(true);

    // Recorded trace passes gerry-trace.v1.schema.json validation and replays via CLI
    const traceSchema = loadSchema('gerry-trace.v1.schema.json');
    const savedTrace = JSON.parse(readFileSync(traceOutPath, 'utf8'));
    expect(validateAgainstSchema(savedTrace, traceSchema).ok).toBe(true);

    const nonDetFactory = async ({ dim, seed }: Record<string, unknown>) => {
      const id = ++counter;
      return {
        dim,
        seed,
        step() {},
        stateHash: () => `nondet_${id}`,
        dispose() {},
      };
    };
    const failSim = await runSim(
      { entry: entryPath, cwd: dir, ticks: 5, assertDeterminism: true },
      { createHeadlessGame: nonDetFactory },
    );
    expect(failSim.ok).toBe(false);
    expect(failSim.summary.determinismPassed).toBe(false);
    expect(failSim.diagnostics.some((d) => d.code === 'GE_SIM_NONDETERMINISTIC')).toBe(true);
  });

  it('executes real extensionless TypeScript games via Node registerHooks (sibling TS, workspace packages, #export/--export, foundry & sector2d)', () => {
    const dir = makeTempDir('gerry-cli-sim-ts-');
    mkdirSync(join(dir, 'sub'), { recursive: true });
    mkdirSync(join(dir, 'packages/test-custom-ws/src'), { recursive: true });

    // Workspace package whose exports point to unbuilt dist/index.js -> resolves to src/index.ts
    writeFileSync(
      join(dir, 'packages/test-custom-ws/package.json'),
      JSON.stringify({
        name: '@gerry-engine/test-custom-ws',
        type: 'module',
        exports: { '.': './dist/index.js' },
      }),
      'utf8',
    );
    writeFileSync(
      join(dir, 'packages/test-custom-ws/src/index.ts'),
      `export const CUSTOM_SEED_OFFSET = 7;\n`,
      'utf8',
    );

    writeFileSync(
      join(dir, 'sub/helper.ts'),
      `export const SPAWN_Y: number = 2.0;\n`,
      'utf8',
    );
    writeFileSync(
      join(dir, 'sub/index.ts'),
      `export { SPAWN_Y } from './helper';\n`,
      'utf8',
    );
    writeFileSync(
      join(dir, 'shared.manifest.ts'),
      [
        `import { shapes, type GameManifest } from '@gerry-engine/gameplay';`,
        `export const TEST_MANIFEST = {`,
        `  actions: {},`,
        `  shapes: {`,
        `    crate: shapes.box(0.5, 0.5, 0.5, { density: 1.0 }),`,
        `  },`,
        `} satisfies GameManifest;`,
        ``,
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(dir, 'multi.game.ts'),
      [
        `import { createDefaultDopplerSettings } from '@gerry-engine/audio';`,
        `import { defineGame } from '@gerry-engine/gameplay';`,
        `import { CUSTOM_SEED_OFFSET } from '@gerry-engine/test-custom-ws';`,
        `import { TEST_MANIFEST } from './shared.manifest';`,
        `import { SPAWN_Y } from './sub';`,
        ``,
        `const doppler = createDefaultDopplerSettings();`,
        ``,
        `export const betaGame = defineGame(TEST_MANIFEST, (g) => {`,
        `  g.behavior('beta', {`,
        `    start() {`,
        `      g.world.spawnBody({ shape: g.shapes.crate, x: doppler.enabled ? 2 : 1, y: SPAWN_Y, z: 0 });`,
        `    },`,
        `  });`,
        `});`,
        ``,
        `export const alphaGame = defineGame(TEST_MANIFEST, (g) => {`,
        `  g.behavior('alpha', {`,
        `    start() {`,
        `      g.world.spawnBody({ shape: g.shapes.crate, x: 0, y: SPAWN_Y + CUSTOM_SEED_OFFSET * 0.1, z: 0 });`,
        `    },`,
        `  });`,
        `});`,
        ``,
      ].join('\n'),
      'utf8',
    );

    // 1. Default sorted named export selection (alphaGame < betaGame) with --assert-determinism
    const alphaProc = spawnSync(
      process.execPath,
      [CLI_BIN, 'sim', 'multi.game.ts', '--root', '.', '--ticks', '10', '--assert-determinism', '--json'],
      { cwd: dir, encoding: 'utf8' },
    );
    expect(alphaProc.status).toBe(0);
    const alphaEnv = JSON.parse(alphaProc.stdout);
    expect(alphaEnv.schemaVersion).toBe(1);
    expect(alphaEnv.command).toBe('sim');
    expect(alphaEnv.ok).toBe(true);
    expect(alphaEnv.summary.ticks).toBe(10);
    expect(alphaEnv.summary.determinismPassed).toBe(true);
    expect(alphaEnv.summary.entryPath).toBe('multi.game.ts');
    expect(alphaEnv.summary.entryPath).not.toMatch(/\\/);

    // 2. Explicit #betaGame export fragment & --export betaGame match each other and differ from alphaGame
    const fragProc = spawnSync(
      process.execPath,
      [CLI_BIN, 'sim', 'multi.game.ts#betaGame', '--root', '.', '--ticks', '10', '--json'],
      { cwd: dir, encoding: 'utf8' },
    );
    expect(fragProc.status).toBe(0);
    const fragEnv = JSON.parse(fragProc.stdout);
    expect(fragEnv.ok).toBe(true);
    expect(fragEnv.summary.stateHash).not.toBe(alphaEnv.summary.stateHash);

    const flagProc = spawnSync(
      process.execPath,
      [CLI_BIN, 'sim', 'multi.game.ts', '--export', 'betaGame', '--root', '.', '--ticks', '10', '--json'],
      { cwd: dir, encoding: 'utf8' },
    );
    expect(flagProc.status).toBe(0);
    const flagEnv = JSON.parse(flagProc.stdout);
    expect(flagEnv.summary.stateHash).toBe(fragEnv.summary.stateHash);

    // Missing --export fails cleanly with structured JSON error
    const missingExportProc = spawnSync(
      process.execPath,
      [CLI_BIN, 'sim', 'multi.game.ts', '--export', 'noSuchExport', '--root', '.', '--ticks', '5', '--json'],
      { cwd: dir, encoding: 'utf8' },
    );
    expect(missingExportProc.status).toBe(1);
    const missingEnv = JSON.parse(missingExportProc.stdout);
    expect(missingEnv.ok).toBe(false);
    expect(missingEnv.diagnostics[0]?.message).toMatch(/noSuchExport/);

    // 3. Real Foundry 3D & Sector 2D TypeScript showcase entries execute deterministically end-to-end
    const foundryProc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'sim',
        'apps/sandbox/src/showcase/foundry.game.ts',
        '--root',
        '.',
        '--scene',
        'assets/foundry/foundry-breach.gscene.json',
        '--ticks',
        '60',
        '--assert-determinism',
        '--spatial-check',
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    expect(foundryProc.status).toBe(0);
    const foundryEnv = JSON.parse(foundryProc.stdout);
    expect(foundryEnv.ok).toBe(true);
    expect(foundryEnv.summary.dim).toBe(3);
    expect(foundryEnv.summary.ticks).toBe(60);
    expect(foundryEnv.summary.determinismPassed).toBe(true);
    expect(foundryEnv.summary.entryPath).toBe('apps/sandbox/src/showcase/foundry.game.ts');
    expect(foundryEnv.summary.scenePath).toBe('assets/foundry/foundry-breach.gscene.json');

    const sector2dProc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'sim',
        'apps/sandbox/src/showcase/sector2d.game.ts',
        '--root',
        '.',
        '--scene',
        'apps/sandbox/public/assets/sector-2d.gscene.json',
        '--ticks',
        '60',
        '--assert-determinism',
        '--spatial-check',
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    expect(sector2dProc.status).toBe(0);
    const sector2dEnv = JSON.parse(sector2dProc.stdout);
    expect(sector2dEnv.ok).toBe(true);
    expect(sector2dEnv.summary.dim).toBe(2);
    expect(sector2dEnv.summary.ticks).toBe(60);
    expect(sector2dEnv.summary.determinismPassed).toBe(true);
    expect(sector2dEnv.summary.entryPath).toBe('apps/sandbox/src/showcase/sector2d.game.ts');
    expect(sector2dEnv.summary.scenePath).toBe('apps/sandbox/public/assets/sector-2d.gscene.json');
  }, 20_000);

  it('bounds gerry inspect ot output with default --max-bounds 50, --max-bounds <N>, --compact, --all-bounds, and POSIX targetPath', async () => {
    const root = makeTempDir('gerry-cli-inspect-bounds-');
    mkdirSync(join(root, 'scenes'), { recursive: true });

    const entities = Array.from({ length: 65 }, (_, idx) => ({
      id: `crate_${String(idx).padStart(3, '0')}`,
      shape: 'crate',
      position: [idx * 2, 0.5, 0],
    }));
    const scenePath = join(root, 'scenes/many-crates.gscene.json');
    writeFileSync(
      scenePath,
      JSON.stringify({
        schema: 'gerry.scene/1',
        dim: 3,
        assets: {
          shapes: {
            crate: { kind: 'box', dims: [0.5, 0.5, 0.5] },
          },
        },
        entities,
      }),
      'utf8',
    );

    // Default JSON mode caps ot at 50 and reports otTotalCount + otTruncated
    const defProc = spawnSync(
      process.execPath,
      [CLI_BIN, 'inspect', scenePath, '--root', root, '--json'],
      { encoding: 'utf8' },
    );
    expect(defProc.status).toBe(0);
    const defEnv = JSON.parse(defProc.stdout);
    expect(defEnv.summary.ot).toHaveLength(50);
    expect(defEnv.summary.otTotalCount).toBe(65);
    expect(defEnv.summary.otTruncated).toBe(true);
    expect(defEnv.summary.targetPath).toBe('scenes/many-crates.gscene.json');
    expect(defEnv.summary.targetPath).not.toMatch(/\\/);

    // Explicit --max-bounds 12
    const maxProc = spawnSync(
      process.execPath,
      [CLI_BIN, 'inspect', scenePath, '--root', root, '--max-bounds', '12', '--json'],
      { encoding: 'utf8' },
    );
    expect(maxProc.status).toBe(0);
    const maxEnv = JSON.parse(maxProc.stdout);
    expect(maxEnv.summary.ot).toHaveLength(12);
    expect(maxEnv.summary.otTotalCount).toBe(65);
    expect(maxEnv.summary.otTruncated).toBe(true);
    expect(maxEnv.summary.ot.map((o: { id: string }) => o.id)).toEqual(
      defEnv.summary.ot.slice(0, 12).map((o: { id: string }) => o.id),
    );

    // --all-bounds returns all 65 sorted entries with otTruncated=false
    const allProc = spawnSync(
      process.execPath,
      [CLI_BIN, 'inspect', scenePath, '--root', root, '--all-bounds', '--json'],
      { encoding: 'utf8' },
    );
    expect(allProc.status).toBe(0);
    const allEnv = JSON.parse(allProc.stdout);
    expect(allEnv.summary.ot).toHaveLength(65);
    expect(allEnv.summary.otTotalCount).toBe(65);
    expect(allEnv.summary.otTruncated).toBe(false);

    // --compact omits ot while preserving summary counts and full diagnostics
    const cmpProc = spawnSync(
      process.execPath,
      [CLI_BIN, 'inspect', scenePath, '--root', root, '--compact', '--json'],
      { encoding: 'utf8' },
    );
    expect(cmpProc.status).toBe(0);
    const cmpEnv = JSON.parse(cmpProc.stdout);
    expect('ot' in cmpEnv.summary).toBe(false);
    expect(cmpEnv.summary.otTotalCount).toBe(65);
    expect(cmpEnv.summary.otTruncated).toBe(true);
    expect(cmpEnv.summary.entityCount).toBe(65);
    expect(cmpEnv.diagnostics).toEqual(allEnv.diagnostics);

    // Programmatic API honors compact / maxBounds / allBounds and reports otTruncated=false when 0 bounds
    const zeroScenePath = join(root, 'scenes/empty.gscene.json');
    writeFileSync(zeroScenePath, JSON.stringify({ schema: 'gerry.scene/1', dim: 3, entities: [] }), 'utf8');
    const zeroCompact = await inspectAssetOrScene(zeroScenePath, { root, compact: true });
    expect(zeroCompact.summary.ot).toBeUndefined();
    expect(zeroCompact.summary.otTotalCount).toBe(0);
    expect(zeroCompact.summary.otTruncated).toBe(false);

    // Real foundry-breach.gscene.json token-budget verification
    const foundryScene = resolve(REPO_ROOT, 'assets/foundry/foundry-breach.gscene.json');
    if (existsSync(foundryScene)) {
      const fDefault = spawnSync(
        process.execPath,
        [CLI_BIN, 'inspect', foundryScene, '--root', '.', '--json'],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      const fCompact = spawnSync(
        process.execPath,
        [CLI_BIN, 'inspect', foundryScene, '--root', '.', '--compact', '--json'],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      const fAll = spawnSync(
        process.execPath,
        [CLI_BIN, 'inspect', foundryScene, '--root', '.', '--all-bounds', '--json'],
        { cwd: REPO_ROOT, encoding: 'utf8' },
      );
      expect(fDefault.status).toBe(0);
      expect(fCompact.status).toBe(0);
      expect(fAll.status).toBe(0);

      const fDefaultEnv = JSON.parse(fDefault.stdout);
      const fCompactEnv = JSON.parse(fCompact.stdout);
      const fAllEnv = JSON.parse(fAll.stdout);

      expect(fDefaultEnv.summary.ot).toHaveLength(50);
      expect(fDefaultEnv.summary.otTotalCount).toBe(fAllEnv.summary.ot.length);
      expect(fDefaultEnv.summary.otTruncated).toBe(true);
      expect(fDefaultEnv.summary.targetPath).toBe('assets/foundry/foundry-breach.gscene.json');
      expect(fCompactEnv.summary.ot).toBeUndefined();
      expect(fCompactEnv.summary.otTotalCount).toBe(fAllEnv.summary.ot.length);
      expect(fCompactEnv.summary.otTruncated).toBe(true);
      expect(fCompactEnv.diagnostics).toEqual(fAllEnv.diagnostics);
      expect(fAllEnv.summary.otTruncated).toBe(false);
      expect(fCompact.stdout.length).toBeLessThan(fAll.stdout.length * 0.5);
    }
  }, 15_000);

  it('passes scripts/gen-schemas.mjs --check cleanly against committed packages/cli/schemas/*', () => {
    const res = spawnSync(process.execPath, [resolve(REPO_ROOT, 'scripts/gen-schemas.mjs'), '--check'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
    });
    expect(res.status).toBe(0);
    expect(res.stdout).toContain('OK: 6 schemas up-to-date');
  }, 20_000);

  it('auto-detects dim=2 from .gscnb and runs pre-step spawn + post-step penetration oracles for sector2d', () => {
    const sectorEntry = resolve(REPO_ROOT, 'apps/sandbox/src/showcase/sector2d.game.ts');
    const sectorGscnb = resolve(REPO_ROOT, 'apps/sandbox/public/assets/sector-2d.gscnb');
    const res = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'sim',
        sectorEntry,
        '--root',
        '.',
        '--scene',
        sectorGscnb,
        '--ticks',
        '300',
        '--assert-determinism',
        '--spatial-check',
        '--json',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.summary.dim).toBe(2);
    expect(parsed.summary.determinismPassed).toBe(true);
    expect(parsed.summary.oracle.summary.errors).toBe(0);
  }, 30_000);
});
