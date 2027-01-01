import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_REPO,
  DEFAULT_SIGNER_WORKFLOW,
  EXIT_INTEGRITY_MISMATCH,
} from '../src/constants.mjs';
import { sha256Buffer } from '../src/fs-utils.mjs';
import {
  loadGerryConfig,
  loadLockFile,
  readVerifiedStamp,
  validateLockFile,
  writeVerifiedStamp,
} from '../src/lock.mjs';
import {
  WasmIntegrityError,
  buildGhAttestationArgs,
  ensureWasm,
  verifyWasm,
} from '../src/wasm.mjs';
import { stageCliCooker } from '../../../scripts/build-packages.mjs';
import { installPluginFromSdk } from '../../../scripts/sdk-bootstrap/setup-offline.mjs';
import { verifyCliCookerParity } from '../../../scripts/verify-packages.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeWasm(tagByte = 0): Buffer {
  return Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, tagByte]);
}

function makeValidLock(
  filesByName: Record<string, Buffer>,
  overrides: Record<string, unknown> = {},
) {
  return {
    schemaVersion: 1,
    engine: '0.6.6',
    tag: 'v0.6.6',
    repo: DEFAULT_REPO,
    signerWorkflow: DEFAULT_SIGNER_WORKFLOW,
    abiVersion: '0x00030000',
    dspAbiVersion: '0x00030000',
    attestationBundle: 'attestation.sigstore.json',
    files: Object.entries(filesByName).map(([name, buf]) => ({
      role: name.includes('audio') ? 'audio-dsp' : 'sim-simd128',
      name,
      sha256: sha256Buffer(buf),
      bytes: buf.byteLength,
    })),
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Wave 2 security hardening: gerry.lock.json trust anchor & wasm integrity', () => {
  it('pins DEFAULT_REPO and DEFAULT_SIGNER_WORKFLOW unless allowCustomRepo or gerry.config.json trust allowlist is configured', () => {
    const dsp = makeFakeWasm(1);
    const spoofedRepoLock = makeValidLock(
      { 'gerry_audio_dsp.wasm': dsp },
      {
        repo: 'attacker/evil-fork',
        signerWorkflow: 'attacker/evil-fork/.github/workflows/release.yml',
      },
    );

    expect(() => validateLockFile(spoofedRepoLock, 'gerry.lock.json')).toThrow(
      /Untrusted lockfile.*repo.*attacker\/evil-fork/i,
    );

    const spoofedWorkflowLock = makeValidLock(
      { 'gerry_audio_dsp.wasm': dsp },
      {
        signerWorkflow: `${DEFAULT_REPO}/.github/workflows/pr-untrusted.yml`,
      },
    );
    expect(() => validateLockFile(spoofedWorkflowLock, 'gerry.lock.json')).toThrow(
      /Untrusted lockfile.*signerWorkflow/i,
    );

    // Explicit allowCustomRepo option permits custom fork
    expect(
      validateLockFile(spoofedRepoLock, 'gerry.lock.json', { allowCustomRepo: true }).repo,
    ).toBe('attacker/evil-fork');

    // gerry.config.json explicit trust allowlist permits matching custom repo + signerWorkflow
    const proj = makeTempDir('gerry-sec-allowlist-');
    writeFileSync(join(proj, 'gerry.lock.json'), JSON.stringify(spoofedRepoLock), 'utf8');
    expect(() => loadLockFile(proj)).toThrow(/Untrusted lockfile/i);

    writeFileSync(
      join(proj, 'gerry.config.json'),
      JSON.stringify({
        schemaVersion: 1,
        wasm: {
          allowedRepos: ['attacker/evil-fork'],
          allowedSignerWorkflows: ['attacker/evil-fork/.github/workflows/release.yml'],
        },
      }),
      'utf8',
    );
    const loaded = loadLockFile(proj);
    expect(loaded.lock.repo).toBe('attacker/evil-fork');

    // Allowlist does NOT permit an unlisted workflow on the custom repo
    const rogueWorkflowLock = makeValidLock(
      { 'gerry_audio_dsp.wasm': dsp },
      {
        repo: 'attacker/evil-fork',
        signerWorkflow: 'attacker/evil-fork/.github/workflows/rogue.yml',
      },
    );
    writeFileSync(join(proj, 'gerry.lock.json'), JSON.stringify(rogueWorkflowLock), 'utf8');
    expect(() => loadLockFile(proj)).toThrow(/Untrusted lockfile.*signerWorkflow/i);
  });

  it('rejects lock.tag path traversal, leading-dash gh flag injection, and prototype pollution', () => {
    const dsp = makeFakeWasm(2);
    for (const badTag of [
      '../evil',
      'v0.6.6/../../evil',
      '-evil-flag',
      '--repo=attacker/fork',
      'v0.6',
      '0.6.6',
      'v0.6.6-..',
      'v0.6.6;rm -rf /',
    ]) {
      const lock = makeValidLock({ 'gerry_audio_dsp.wasm': dsp }, { tag: badTag });
      expect(() => validateLockFile(lock), `tag=${badTag}`).toThrow(/invalid 'tag'/i);
      expect(() =>
        buildGhAttestationArgs({ filePath: '/tmp/a.wasm', lock }),
      ).toThrow(/unsafe lockfile tag/i);
    }

    const prerelease = makeValidLock(
      { 'gerry_audio_dsp.wasm': dsp },
      { tag: 'v0.6.6-rc.1' },
    );
    expect(validateLockFile(prerelease).tag).toBe('v0.6.6-rc.1');

    // Prototype pollution via raw JSON string
    const protoJson = JSON.parse(
      `{"__proto__":{"polluted":true},${JSON.stringify(prerelease).slice(1)}`,
    );
    expect(() => validateLockFile(protoJson)).toThrow(/forbidden property '__proto__'/i);

    const cfgDir = makeTempDir('gerry-sec-cfg-proto-');
    writeFileSync(
      join(cfgDir, 'gerry.config.json'),
      '{"schemaVersion":1,"constructor":{"prototype":{"x":1}}}',
      'utf8',
    );
    expect(() => loadGerryConfig(cfgDir)).toThrow(/forbidden property 'constructor'/i);
  });

  it('verifies repo and signerWorkflow inside readVerifiedStamp()', () => {
    const proj = makeTempDir('gerry-sec-stamp-');
    const dsp = makeFakeWasm(3);
    const lock = makeValidLock({ 'gerry_audio_dsp.wasm': dsp });
    writeVerifiedStamp(proj, lock, 'gh-api');
    expect(readVerifiedStamp(proj, lock)).not.toBeNull();

    // Tampered stamp repo/signerWorkflow must invalidate cached attestation stamp
    const tamperedRepoLock = { ...lock, repo: 'other/fork' };
    expect(readVerifiedStamp(proj, tamperedRepoLock)).toBeNull();

    const tamperedWfLock = {
      ...lock,
      signerWorkflow: `${DEFAULT_REPO}/.github/workflows/other.yml`,
    };
    expect(readVerifiedStamp(proj, tamperedWfLock)).toBeNull();

    const stampPath = join(proj, '.gerry', 'verified.json');
    const rawStamp = JSON.parse(readFileSync(stampPath, 'utf8'));
    delete rawStamp.signerWorkflow;
    writeFileSync(stampPath, JSON.stringify(rawStamp), 'utf8');
    expect(readVerifiedStamp(proj, lock)).toBeNull();
  });

  it('enforces Sigstore attestation and SHA-256 under GERRY_STRICT=1 even when GERRY_WASM_DIR is set', async () => {
    const proj = makeTempDir('gerry-sec-envdir-');
    const wasmDir = makeTempDir('gerry-sec-envdir-bins-');
    const dsp = makeFakeWasm(4);
    writeFileSync(join(wasmDir, 'gerry_audio_dsp.wasm'), dsp);
    const lock = makeValidLock({ 'gerry_audio_dsp.wasm': dsp });
    writeFileSync(join(proj, 'gerry.lock.json'), JSON.stringify(lock), 'utf8');

    const failGh = vi.fn(() => ({ status: 1, stdout: '', stderr: 'attestation missing' }));
    await expect(
      ensureWasm({
        projectRoot: proj,
        env: { GERRY_STRICT: '1', GERRY_WASM_DIR: wasmDir },
        spawnSync: failGh,
        quiet: true,
      }),
    ).rejects.toThrow(/Sigstore attestation verification failed/i);
    expect(failGh).toHaveBeenCalledTimes(1);

    const passGh = vi.fn(() => ({ status: 0, stdout: 'Verified\n', stderr: '' }));
    const okRes = await ensureWasm({
      projectRoot: proj,
      env: { GERRY_STRICT: '1', GERRY_WASM_DIR: wasmDir },
      spawnSync: passGh,
      quiet: true,
    });
    expect(okRes.source).toBe('env:GERRY_WASM_DIR');
    expect(okRes.attested).toBe(true);

    // Null sha256 in lockfile must fail under GERRY_STRICT=1 even with GERRY_WASM_DIR
    const unpinnedLock = makeValidLock({ 'gerry_audio_dsp.wasm': dsp });
    unpinnedLock.files[0]!.sha256 = null as unknown as string;
    writeFileSync(join(proj, 'gerry.lock.json'), JSON.stringify(unpinnedLock), 'utf8');
    await expect(
      ensureWasm({
        projectRoot: proj,
        env: { GERRY_STRICT: '1', GERRY_WASM_DIR: wasmDir, GERRY_WASM_ALLOW_UNATTESTED: '1' },
        quiet: true,
      }),
    ).rejects.toThrow(/no pinned sha256 checksum/i);
  });

  it('raises WasmIntegrityError on tampered cache entries unless --force is explicitly passed', async () => {
    const proj = makeTempDir('gerry-sec-cache-tamper-');
    const goodBytes = makeFakeWasm(5);
    const badBytes = makeFakeWasm(99);
    const lock = makeValidLock({ 'gerry_audio_dsp.wasm': goodBytes });
    writeFileSync(join(proj, 'gerry.lock.json'), JSON.stringify(lock), 'utf8');

    const cacheDir = join(proj, 'node_modules/.cache/gerry-engine/wasm/0.6.6');
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(join(cacheDir, 'gerry_audio_dsp.wasm'), badBytes);

    const fetchSpy = vi.fn(async (_url?: RequestInfo | URL) => new Response(goodBytes, { status: 200 }));

    // Without --force: must fail loudly instead of silently overwriting tampered cache
    await expect(
      ensureWasm({
        projectRoot: proj,
        env: {},
        fetch: fetchSpy as unknown as typeof fetch,
        quiet: true,
      }),
    ).rejects.toMatchObject({
      name: 'WasmIntegrityError',
      exitCode: EXIT_INTEGRITY_MISMATCH,
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Explicit --force re-fetches, verifies SHA-256, and heals cache
    const healed = await ensureWasm({
      projectRoot: proj,
      env: {},
      force: true,
      fetch: fetchSpy as unknown as typeof fetch,
      quiet: true,
    });
    expect(healed.cacheHit).toBe(false);
    const wasmFetches = fetchSpy.mock.calls.filter(([url]) => String(url).endsWith('.wasm'));
    expect(wasmFetches).toHaveLength(1);
    expect(readFileSync(join(cacheDir, 'gerry_audio_dsp.wasm'))).toEqual(goodBytes);

    // verifyWasm also honors custom allowlist via config
    await expect(verifyWasm({ projectRoot: proj, env: {} })).resolves.toMatchObject({ ok: true });
  });

  it('verifies asset-cooker-core.js source SHA-256 banner in verifyCliCookerParity()', async () => {
    const fakeRepo = makeTempDir('gerry-sec-cooker-parity-');
    mkdirSync(join(fakeRepo, 'tools/asset-cooker'), { recursive: true });
    mkdirSync(join(fakeRepo, 'assets'), { recursive: true });
    mkdirSync(join(fakeRepo, 'packages/cli'), { recursive: true });
    mkdirSync(join(fakeRepo, 'packages/renderer-webgpu/src'), { recursive: true });

    cpSync(join(REPO_ROOT, 'tools/asset-cooker'), join(fakeRepo, 'tools/asset-cooker'), {
      recursive: true,
    });
    cpSync(
      join(REPO_ROOT, 'assets/collision-materials.json'),
      join(fakeRepo, 'assets/collision-materials.json'),
    );
    cpSync(
      join(REPO_ROOT, 'packages/renderer-webgpu/src/asset-cooker-core.ts'),
      join(fakeRepo, 'packages/renderer-webgpu/src/asset-cooker-core.ts'),
    );

    const stagedOk = await stageCliCooker(fakeRepo, join(fakeRepo, 'packages/cli'));
    expect(stagedOk).toBe(true);
    expect(verifyCliCookerParity(fakeRepo).ok).toBe(true);

    // Stripping or corrupting banner must fail parity verification
    const stagedCorePath = join(fakeRepo, 'packages/cli/cooker/gltf/asset-cooker-core.js');
    const originalBannered = readFileSync(stagedCorePath, 'utf8');
    expect(originalBannered).toMatch(/^\/\/ gerry-cooker-core-source-sha256: [0-9a-f]{64}\n/);

    writeFileSync(stagedCorePath, originalBannered.replace(/^\/\/.*\n/, ''), 'utf8');
    const missingBanner = verifyCliCookerParity(fakeRepo);
    expect(missingBanner.ok).toBe(false);
    expect(missingBanner.errors.some((e) => /Missing source SHA-256 banner/i.test(e))).toBe(true);

    // Mutating source asset-cooker-core.ts without re-syncing detects stale banner
    writeFileSync(stagedCorePath, originalBannered, 'utf8');
    const srcTsPath = join(fakeRepo, 'packages/renderer-webgpu/src/asset-cooker-core.ts');
    writeFileSync(srcTsPath, `${readFileSync(srcTsPath, 'utf8')}\n// stale change\n`, 'utf8');
    const staleBanner = verifyCliCookerParity(fakeRepo);
    expect(staleBanner.ok).toBe(false);
    expect(staleBanner.errors.some((e) => /Stale.*banner SHA-256/i.test(e))).toBe(true);
  }, 30_000);

  it('guards setup-offline installPluginFromSdk() against deleting non-plugin, repo, or symlink targets', () => {
    const tmp = makeTempDir('gerry-sec-plugin-guard-');
    const sdkRoot = join(tmp, 'sdk');
    mkdirSync(join(sdkRoot, 'plugin/gerry-engine'), { recursive: true });
    writeFileSync(
      join(sdkRoot, 'plugin/gerry-engine/plugin.json'),
      JSON.stringify({ name: 'gerry-engine', version: '0.6.6' }),
      'utf8',
    );

    // Non-empty non-plugin directory must NEVER be deleted
    const victimDocs = join(tmp, 'important-docs');
    mkdirSync(victimDocs, { recursive: true });
    writeFileSync(join(victimDocs, 'notes.txt'), 'do not delete me', 'utf8');
    expect(() => installPluginFromSdk(sdkRoot, victimDocs)).toThrow(
      /non-empty non-plugin directory/i,
    );
    expect(readFileSync(join(victimDocs, 'notes.txt'), 'utf8')).toBe('do not delete me');

    // Directory with .git / Cargo.toml must NEVER be deleted even if plugin.json exists
    const fakeRepo = join(tmp, 'fake-repo');
    mkdirSync(fakeRepo, { recursive: true });
    writeFileSync(join(fakeRepo, 'Cargo.toml'), '[package]\nname="x"\n', 'utf8');
    writeFileSync(
      join(fakeRepo, 'plugin.json'),
      JSON.stringify({ name: 'gerry-engine' }),
      'utf8',
    );
    expect(() => installPluginFromSdk(sdkRoot, fakeRepo)).toThrow(/repository\/workspace/i);

    // SDK root itself refused
    expect(() => installPluginFromSdk(sdkRoot, sdkRoot)).toThrow(/SDK root/i);

    // Symlink/junction target refused
    const realTarget = join(tmp, 'real-dir');
    const linkTarget = join(tmp, 'linked-plugin');
    mkdirSync(realTarget, { recursive: true });
    symlinkSync(realTarget, linkTarget, process.platform === 'win32' ? 'junction' : 'dir');
    expect(() => installPluginFromSdk(sdkRoot, linkTarget)).toThrow(/symlink/i);

    // Valid fresh install and re-install over existing plugin.json succeed cleanly
    const goodInstallDir = join(tmp, 'installed', 'gerry-engine');
    expect(installPluginFromSdk(sdkRoot, goodInstallDir)).toBe(goodInstallDir);
    expect(installPluginFromSdk(sdkRoot, goodInstallDir)).toBe(goodInstallDir);
  });
});
