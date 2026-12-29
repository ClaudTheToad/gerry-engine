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
  cookScene,
  downloadVerifiedFile,
  ensureWasm,
  extractStaticModuleSpecifiers,
  inspectDistBundle,
  resolveAssetCookerPath,
  resolveExpectedAbiForRole,
  resolveSafeArtifactPath,
  runCli,
  runDoctor,
  sha256Buffer,
  upgradeProject,
  validateDownloadUrl,
  verifyWasm,
} from '../src/index.mjs';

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
  abiHex = '0x00030000',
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
    repo: 'alexandrecoutu82-source/gerry-engine',
    signerWorkflow: 'alexandrecoutu82-source/gerry-engine/.github/workflows/release.yml',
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
    expect(() => validateDownloadUrl('http://github.com/alexandrecoutu82-source/gerry-engine/releases/download/v0.2.0/a.wasm')).toThrow(/non-HTTPS/i);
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
        url: 'https://github.com/alexandrecoutu82-source/gerry-engine/releases/download/v0.2.0/gerry_audio_dsp.wasm',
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
        url: 'https://github.com/alexandrecoutu82-source/gerry-engine/releases/download/v0.2.0/gerry_audio_dsp.wasm',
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
      url: 'https://github.com/alexandrecoutu82-source/gerry-engine/releases/download/v0.2.0/gerry_audio_dsp.wasm',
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
        url: 'https://github.com/alexandrecoutu82-source/gerry-engine/releases/download/v0.2.0/gerry_audio_dsp.wasm',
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

  it('constructs strict gh attestation verify args with alexandrecoutu82-source/gerry-engine and --bundle offline support', async () => {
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
      'alexandrecoutu82-source/gerry-engine',
      '--signer-workflow',
      'alexandrecoutu82-source/gerry-engine/.github/workflows/release.yml',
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

  it('runs gerry doctor (Node, headers, lock parity, ABI v3 + dim2 export) and gerry upgrade', async () => {
    const projectRoot = makeTempDir('gerry-cli-doctor-');
    const simBytes = makeSyntheticAbiWasm('sim_abi_version', 0x00030000);
    const sim2dBytes = makeSyntheticAbiWasm('sim_abi_version', 0x00030000);
    const dspBytes = makeSyntheticAbiWasm('dsp_abi_version', 0x00030000);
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
        "  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'",
        '',
        '/assets/basis-transcoder.worker*',
        '  ! Content-Security-Policy',
        "  Content-Security-Policy: default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; worker-src 'none'",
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

    // Upgrade aligns package.json to 0.2.0 and preserves manifest checksums (ABI v3 + dim2)
    const customManifest = {
      schemaVersion: 1,
      engine: '0.2.0',
      tag: 'v0.2.0',
      repo: 'alexandrecoutu82-source/gerry-engine',
      signerWorkflow: 'alexandrecoutu82-source/gerry-engine/.github/workflows/release.yml',
      abiVersion: '0x00030000',
      dspAbiVersion: '0x00030000',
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
    expect(JSON.parse(String(logSpy.mock.calls.at(-1)?.[0])).status).toBe('ok');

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
  });
});
