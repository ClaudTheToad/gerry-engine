import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  assertEntriesClean,
  buildDeterministicTarGzBuffer,
  buildDeterministicZipBuffer,
  buildEngineBundles,
  crc32,
  extractFilesFromTarGzBuffer,
  packVendorDependencyGroups,
  parseArgs,
  sha256Hex,
  verifyBundleOutputs,
} from '../build-engine-bundle.mjs';
import {
  configureProjectOffline,
  createOfflineGame,
  parseArgs as parseCreateGameArgs,
  sanitizePackageName,
  seedVerifiedWasmCache,
} from '../sdk-bootstrap/create-game.mjs';
import { installPluginFromSdk, verifySdkChecksums } from '../sdk-bootstrap/setup-offline.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const BUNDLE_SCRIPT = resolve(REPO_ROOT, 'scripts/build-engine-bundle.mjs');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function parseZipBuffer(zipBuf: Buffer): Array<{ path: string; data: Buffer }> {
  let eocdOff = -1;
  const minOff = Math.max(0, zipBuf.byteLength - 65557);
  for (let i = zipBuf.byteLength - 22; i >= minOff; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOff = i;
      break;
    }
  }
  if (eocdOff === -1) {
    throw new Error('Missing ZIP End of Central Directory signature.');
  }
  const totalEntries = zipBuf.readUInt16LE(eocdOff + 10);
  const cdSize = zipBuf.readUInt32LE(eocdOff + 12);
  const cdOffset = zipBuf.readUInt32LE(eocdOff + 16);
  const cdEnd = cdOffset + cdSize;
  if (cdEnd > eocdOff) {
    throw new Error('ZIP Central Directory extends past EOCD.');
  }

  const out: Array<{ path: string; data: Buffer }> = [];
  let pos = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > cdEnd || zipBuf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error(`Invalid ZIP Central Directory header at offset ${pos}.`);
    }
    const flags = zipBuf.readUInt16LE(pos + 8);
    const method = zipBuf.readUInt16LE(pos + 10);
    const expectedCrc = zipBuf.readUInt32LE(pos + 16);
    const compressedSize = zipBuf.readUInt32LE(pos + 20);
    const uncompressedSize = zipBuf.readUInt32LE(pos + 24);
    const nameLen = zipBuf.readUInt16LE(pos + 28);
    const extraLen = zipBuf.readUInt16LE(pos + 30);
    const commentLen = zipBuf.readUInt16LE(pos + 32);
    const localOffset = zipBuf.readUInt32LE(pos + 42);
    const rawName = zipBuf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if ((flags & 0x0001) !== 0) {
      throw new Error(`Encrypted ZIP entries are unsupported (${rawName}).`);
    }
    if (localOffset + 30 > cdOffset || zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP Local File Header for '${rawName}' at ${localOffset}.`);
    }
    const lfhNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const lfhExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      throw new Error(`ZIP payload out of bounds for '${rawName}'.`);
    }
    const payload = zipBuf.subarray(dataStart, dataEnd);
    const normPath = rawName.replace(/\\/g, '/').replace(/^\.\//, '');
    if (normPath.endsWith('/')) continue;

    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(payload);
    } else if (method === 8) {
      data = inflateRawSync(payload);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for '${rawName}'.`);
    }
    if (data.byteLength !== uncompressedSize) {
      throw new Error(
        `ZIP size mismatch for '${rawName}': expected ${uncompressedSize}, got ${data.byteLength}.`,
      );
    }
    const actualCrc = crc32(data);
    if (actualCrc !== expectedCrc) {
      throw new Error(
        `ZIP CRC-32 mismatch for '${rawName}': expected ${expectedCrc.toString(16)}, got ${actualCrc.toString(16)}.`,
      );
    }
    out.push({ path: normPath, data });
  }
  return out;
}

function extractZipBufferToDir(zipBuf: Buffer, outDir: string): void {
  const rootAbs = resolve(outDir);
  for (const entry of parseZipBuffer(zipBuf)) {
    const dest = resolve(rootAbs, entry.path);
    if (!dest.startsWith(`${rootAbs}${sep}`)) {
      throw new Error(`Unsafe ZIP entry path '${entry.path}'.`);
    }
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, entry.data);
  }
}

function listArchivePaths(archivePath: string): string[] {
  if (archivePath.endsWith('.zip')) {
    const paths = parseZipBuffer(readFileSync(archivePath))
      .map((entry) => entry.path)
      .sort();
    if (process.platform === 'win32' || process.platform === 'darwin') {
      const tarRes = spawnSync('tar', ['-tf', archivePath], { encoding: 'utf8', shell: false });
      expect(tarRes.status, tarRes.stderr).toBe(0);
      const tarPaths = tarRes.stdout
        .split(/\r?\n/)
        .map((l) => l.trim().replace(/^\.\//, ''))
        .filter(Boolean)
        .sort();
      expect(tarPaths).toEqual(paths);
    } else {
      const unzipRes = spawnSync('unzip', ['-Z1', archivePath], { encoding: 'utf8', shell: false });
      if (unzipRes.status === 0) {
        const unzipPaths = unzipRes.stdout
          .split(/\r?\n/)
          .map((l) => l.trim().replace(/^\.\//, ''))
          .filter(Boolean)
          .sort();
        expect(unzipPaths).toEqual(paths);
      }
    }
    return paths;
  }

  const res = spawnSync('tar', ['-tf', archivePath], { encoding: 'utf8', shell: false });
  expect(res.status, res.stderr).toBe(0);
  return res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim().replace(/^\.\//, ''))
    .filter(Boolean)
    .sort();
}

function extractZip(zipPath: string, outDir: string): void {
  const zipBuf = readFileSync(zipPath);
  parseZipBuffer(zipBuf);
  if (process.platform === 'win32' || process.platform === 'darwin') {
    const res = spawnSync('tar', ['-xf', zipPath, '-C', outDir], {
      encoding: 'utf8',
      shell: false,
    });
    expect(res.status, res.stderr).toBe(0);
    return;
  }
  const unzipRes = spawnSync('unzip', ['-o', '-qq', zipPath, '-d', outDir], {
    encoding: 'utf8',
    shell: false,
  });
  if ((unzipRes.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    extractZipBufferToDir(zipBuf, outDir);
    return;
  }
  expect(unzipRes.status, unzipRes.stderr).toBe(0);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

describe('scripts/build-engine-bundle.mjs deterministic archives & guards', () => {
  it('parses CLI flags and rejects invalid arguments', () => {
    expect(
      parseArgs([
        '--',
        '--out-dir=custom-dist',
        '--version',
        '0.6.1',
        '--tag=v0.6.1',
        '--only',
        'wasm,plugin',
        '--json',
      ]),
    ).toMatchObject({
      outDir: 'custom-dist',
      version: '0.6.1',
      tag: 'v0.6.1',
      only: ['wasm', 'plugin'],
      json: true,
      check: false,
    });

    expect(() => parseArgs(['--unknown'])).toThrow(/Unknown argument/);
    expect(() => parseArgs(['--only'])).toThrow(/Missing value/);
  });

  it('produces byte-for-byte deterministic ZIP and TAR.GZ archives and handles long PAX paths', () => {
    const longUstarPath = `packages/some-really-long-subpackage-name/dist/nested/directory/module-entry-${'a'.repeat(40)}.js`;
    const paxSingleSegPath = `deep/${'pax_name_'.repeat(12)}end.txt`;
    const superLongPaxPath = `deep/${'segment_with_many_characters_'.repeat(9)}final_file_name_longer_than_100_bytes_${'x'.repeat(60)}.txt`;

    const entriesA = [
      { path: 'z-last.txt', data: Buffer.from('last-content\n') },
      { path: 'bin/cli.mjs', data: Buffer.from('#!/usr/bin/env node\nconsole.log(1);\n') },
      { path: longUstarPath, data: Buffer.from('export const ok = true;\n') },
      { path: paxSingleSegPath, data: Buffer.from('pax-extract-ok\n') },
      { path: superLongPaxPath, data: Buffer.from('pax-payload-ok\n') },
    ];
    const entriesB = [...entriesA].reverse();

    const zip1 = buildDeterministicZipBuffer(entriesA);
    const zip2 = buildDeterministicZipBuffer(entriesB);
    expect(sha256Hex(zip1)).toBe(sha256Hex(zip2));

    const tgz1 = buildDeterministicTarGzBuffer(entriesA);
    const tgz2 = buildDeterministicTarGzBuffer(entriesB);
    expect(sha256Hex(tgz1)).toBe(sha256Hex(tgz2));

    const parsed = extractFilesFromTarGzBuffer(tgz1);
    expect(parsed.map((f) => f.path)).toEqual([
      'bin/cli.mjs',
      paxSingleSegPath,
      superLongPaxPath,
      longUstarPath,
      'z-last.txt',
    ]);
    expect(parsed.find((f) => f.path === 'bin/cli.mjs')?.mode).toBe(0o755);
    expect(parsed.find((f) => f.path === 'z-last.txt')?.mode).toBe(0o644);
    expect(parsed.find((f) => f.path === superLongPaxPath)?.data.toString('utf8')).toBe(
      'pax-payload-ok\n',
    );

    // Real tar extraction check on both .tar.gz and .zip (staying within Windows NTFS 255-char component limit)
    const tmp = makeTempDir('gerry-archive-rt-');
    const paxExtractEntries = entriesA.filter((e) => e.path !== superLongPaxPath);
    const tgzPath = join(tmp, 'test.tar.gz');
    const zipPath = join(tmp, 'test.zip');
    writeFileSync(tgzPath, buildDeterministicTarGzBuffer(paxExtractEntries));
    writeFileSync(zipPath, buildDeterministicZipBuffer(paxExtractEntries));

    const outTgz = join(tmp, 'out-tgz');
    const outZip = join(tmp, 'out-zip');
    const outZipNode = join(tmp, 'out-zip-node');
    mkdirSync(outTgz, { recursive: true });
    mkdirSync(outZip, { recursive: true });
    mkdirSync(outZipNode, { recursive: true });
    expect(spawnSync('tar', ['-xf', tgzPath, '-C', outTgz], { shell: false }).status).toBe(0);
    extractZip(zipPath, outZip);
    extractZipBufferToDir(readFileSync(zipPath), outZipNode);
    expect(readFileSync(join(outTgz, paxSingleSegPath), 'utf8')).toBe('pax-extract-ok\n');
    expect(readFileSync(join(outZip, longUstarPath), 'utf8')).toBe('export const ok = true;\n');
    expect(readFileSync(join(outZipNode, paxSingleSegPath), 'utf8')).toBe('pax-extract-ok\n');
    expect(readFileSync(join(outZipNode, longUstarPath), 'utf8')).toBe('export const ok = true;\n');
  });

  it('rejects unallowlisted top-level entries, .git, target, node_modules, and secret leaks via assertEntriesClean', () => {
    expect(() =>
      assertEntriesClean([{ path: 'private-game/package.json', data: Buffer.from('{}') }], 'source', {
        allowedTopLevelNames: new Set(['crates', 'packages', 'Cargo.toml']),
      }),
    ).toThrow(/Unallowlisted top-level entry/);

    expect(() =>
      assertEntriesClean([{ path: '.git/HEAD', data: Buffer.from('ref: refs/heads/main') }], 'source'),
    ).toThrow(/\.git/);

    expect(() =>
      assertEntriesClean([{ path: 'target/release/lib.rlib', data: Buffer.from('x') }], 'source'),
    ).toThrow(/target/);

    expect(() =>
      assertEntriesClean([{ path: 'node_modules/three/index.js', data: Buffer.from('x') }], 'source'),
    ).toThrow(/node_modules/);

    expect(() =>
      assertEntriesClean([{ path: '.env.local', data: Buffer.from('SECRET=1') }], 'source'),
    ).toThrow(/\.env/);

    // Allowlisted plugin meshoptimizer path is permitted
    expect(() =>
      assertEntriesClean(
        [
          {
            path: 'plugins/gerry-engine/node_modules/meshoptimizer/package.json',
            data: Buffer.from('{}'),
          },
        ],
        'source',
        { allowNodeModulesPrefix: 'plugins/gerry-engine/node_modules/meshoptimizer/' },
      ),
    ).not.toThrow();
  });
});

describe('scripts/build-engine-bundle.mjs archive generation & source exclusion', () => {
  it('excludes unallowlisted root directories, non-engine workspace lines, node_modules, target, and .git in synthetic source archive', () => {
    const fakeRepo = makeTempDir('gerry-source-repo-');
    const outDir = makeTempDir('gerry-source-out-');

    mkdirSync(join(fakeRepo, 'crates/gerry-abi/src'), { recursive: true });
    mkdirSync(join(fakeRepo, 'packages/abi/src'), { recursive: true });
    mkdirSync(join(fakeRepo, 'packages/abi/wasm'), { recursive: true });
    mkdirSync(join(fakeRepo, 'plugins/gerry-engine/node_modules/meshoptimizer'), {
      recursive: true,
    });
    mkdirSync(join(fakeRepo, 'private-game/src'), { recursive: true });
    mkdirSync(join(fakeRepo, 'node_modules/three'), { recursive: true });
    mkdirSync(join(fakeRepo, 'target/debug'), { recursive: true });
    mkdirSync(join(fakeRepo, 'test-results'), { recursive: true });
    mkdirSync(join(fakeRepo, 'playwright-report'), { recursive: true });
    mkdirSync(join(fakeRepo, '.gerry'), { recursive: true });
    mkdirSync(join(fakeRepo, '.git/objects'), { recursive: true });

    writeFileSync(join(fakeRepo, 'Cargo.toml'), '[workspace.package]\nversion = "0.6.4"\n');
    writeFileSync(join(fakeRepo, 'package.json'), '{"name":"gerry-engine-monorepo","version":"0.6.4"}\n');
    writeFileSync(join(fakeRepo, 'LICENSE'), 'MIT License\n');
    writeFileSync(join(fakeRepo, 'THIRD_PARTY_NOTICES.md'), 'Notices\n');
    writeFileSync(join(fakeRepo, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n');
    writeFileSync(join(fakeRepo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n');
    writeFileSync(join(fakeRepo, 'crates/gerry-abi/src/lib.rs'), 'pub const V: u32 = 1;\n');
    writeFileSync(
      join(fakeRepo, 'packages/abi/src/index.ts'),
      'export const GERRY_ABI_VERSION = 0x00030000;\nexport const DSP_ABI_VERSION = 0x00030000;\n',
    );
    for (const wasmName of [
      'gerry_sim_simd128.wasm',
      'gerry_sim_relaxed.wasm',
      'gerry_sim_2d_simd128.wasm',
      'gerry_sim_2d_relaxed.wasm',
      'gerry_audio_dsp.wasm',
    ]) {
      writeFileSync(join(fakeRepo, 'packages/abi/wasm', wasmName), Buffer.from([0, 97, 115, 109]));
    }
    writeFileSync(
      join(fakeRepo, 'plugins/gerry-engine/node_modules/meshoptimizer/package.json'),
      '{"name":"meshoptimizer","version":"1.3.0"}\n',
    );

    // Contamination files that MUST be excluded
    writeFileSync(join(fakeRepo, 'private-game/package.json'), '{"name":"private-game"}\n');
    writeFileSync(join(fakeRepo, 'private-game/src/main.ts'), 'export {};\n');
    writeFileSync(join(fakeRepo, 'node_modules/three/three.js'), 'export {};\n');
    writeFileSync(join(fakeRepo, 'target/debug/x.exe'), 'bin\n');
    writeFileSync(join(fakeRepo, 'test-results/out.txt'), 'res\n');
    writeFileSync(join(fakeRepo, 'playwright-report/index.html'), '<html/>\n');
    writeFileSync(join(fakeRepo, '.gerry/state.json'), '{}\n');
    writeFileSync(join(fakeRepo, '.git/HEAD'), 'ref: refs/heads/main\n');
    writeFileSync(join(fakeRepo, '.env'), 'API_KEY=secret\n');

    const res = buildEngineBundles({
      repoRoot: fakeRepo,
      outDir,
      only: ['wasm', 'source'],
    });
    expect(res.ok).toBe(true);
    expect(res.archives.map((a) => a.name).sort()).toEqual([
      'gerry-engine-source-v0.6.4.tar.gz',
      'gerry-engine-source-v0.6.4.zip',
      'gerry-engine-wasm-v0.6.4.tar.gz',
      'gerry-engine-wasm-v0.6.4.zip',
    ]);

    const sourceFiles = listArchivePaths(join(outDir, 'gerry-engine-source-v0.6.4.zip'));
    expect(sourceFiles).toContain('crates/gerry-abi/src/lib.rs');
    expect(sourceFiles).toContain('LICENSE');
    expect(sourceFiles).toContain('plugins/gerry-engine/node_modules/meshoptimizer/package.json');
    expect(sourceFiles.some((p) => p.startsWith('private-game/'))).toBe(false);
    expect(sourceFiles.some((p) => p.startsWith('target/'))).toBe(false);
    expect(sourceFiles.some((p) => p.startsWith('test-results/'))).toBe(false);
    expect(sourceFiles.some((p) => p.startsWith('playwright-report/'))).toBe(false);
    expect(sourceFiles.some((p) => p.startsWith('.gerry/'))).toBe(false);
    expect(sourceFiles.some((p) => p.startsWith('.git/'))).toBe(false);
    expect(sourceFiles.some((p) => p.startsWith('node_modules/'))).toBe(false);
    expect(sourceFiles.some((p) => p.endsWith('.wasm'))).toBe(false);
    expect(sourceFiles).not.toContain('.env');

    expect(verifyBundleOutputs({ repoRoot: fakeRepo, outDir }).ok).toBe(true);

    // Tampering an archive or leaving a demo showcase-web archive fails verifyBundleOutputs
    writeFileSync(join(outDir, 'gerry-engine-wasm-v0.6.4.zip'), Buffer.from('corrupt'));
    writeFileSync(join(outDir, 'gerry-engine-showcase-web-v0.6.4.zip'), Buffer.from('stale-demo'));
    const failedVerify = verifyBundleOutputs({ repoRoot: fakeRepo, outDir });
    expect(failedVerify.ok).toBe(false);
    expect(failedVerify.errors.some((e) => e.includes('gerry-engine-wasm-v0.6.4.zip'))).toBe(true);
    expect(failedVerify.errors.some((e) => e.includes('gerry-engine-showcase-web-v0.6.4.zip'))).toBe(true);
  });

  it('builds real wasm and plugin archives cleanly with deterministic checksums and rejects web target', () => {
    expect(() =>
      buildEngineBundles({
        repoRoot: REPO_ROOT,
        outDir: makeTempDir('gerry-reject-web-'),
        only: ['web'],
      }),
    ).toThrow(/Unknown bundle target 'web'/);

    const outDir1 = makeTempDir('gerry-real-bundle-1-');
    const outDir2 = makeTempDir('gerry-real-bundle-2-');

    const res1 = buildEngineBundles({
      repoRoot: REPO_ROOT,
      outDir: outDir1,
      only: ['wasm', 'plugin'],
    });
    const res2 = buildEngineBundles({
      repoRoot: REPO_ROOT,
      outDir: outDir2,
      only: ['wasm', 'plugin'],
    });

    expect(res1.ok).toBe(true);
    expect(res1.archives.map((a) => a.name).sort()).toEqual([
      'gerry-engine-plugin-v0.6.6.tar.gz',
      'gerry-engine-plugin-v0.6.6.zip',
      'gerry-engine-wasm-v0.6.6.tar.gz',
      'gerry-engine-wasm-v0.6.6.zip',
    ]);
    expect(res1.archives.map((a) => a.sha256)).toEqual(res2.archives.map((a) => a.sha256));
    expect(existsSync(join(outDir1, 'gerry-engine-showcase-web-v0.6.6.zip'))).toBe(false);

    const checkProc = spawnSync(
      process.execPath,
      [BUNDLE_SCRIPT, '--check', '--out-dir', outDir1, '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false },
    );
    expect(checkProc.status).toBe(0);
    expect(JSON.parse(checkProc.stdout).ok).toBe(true);

    const wasmEntries = listArchivePaths(join(outDir1, 'gerry-engine-wasm-v0.6.6.zip'));
    expect(wasmEntries).toContain('gerry_sim_simd128.wasm');
    expect(wasmEntries).toContain('release-manifest.json');
    expect(wasmEntries).toContain('LICENSE');
    expect(wasmEntries).toContain('SHA256SUMS.txt');

    const pluginEntries = listArchivePaths(join(outDir1, 'gerry-engine-plugin-v0.6.6.zip'));
    expect(pluginEntries).toContain('plugin.json');
    expect(pluginEntries).toContain('bin/gerry-mcp.bundle.mjs');
    expect(pluginEntries).toContain('node_modules/meshoptimizer/package.json');
    expect(pluginEntries).toContain('LICENSE');
    expect(pluginEntries).toContain('THIRD_PARTY_NOTICES.md');

    const pluginTgzEntries = listArchivePaths(join(outDir1, 'gerry-engine-plugin-v0.6.6.tar.gz'));
    expect(pluginTgzEntries).toEqual(pluginEntries);
  }, 120_000);
});

describe('scripts/sdk-bootstrap create-game.mjs & setup-offline.mjs', () => {
  it('parses CLI flags, configures offline pnpm/npm overrides, verifies checksums, and scaffolds 3D/2D games', () => {
    expect(
      parseCreateGameArgs(['--', 'my-game', '--mode=2d', '--pm', 'npm', '--no-install', '--no-git']),
    ).toMatchObject({
      projectDir: 'my-game',
      mode: '2d',
      pm: 'npm',
      noInstall: true,
      noGit: true,
    });
    expect(sanitizePackageName('Super Gerry! 3D')).toBe('super-gerry-3d');

    const root = makeTempDir('gerry-sdk-sim-');
    const sdkDir = join(root, 'sdk');
    mkdirSync(join(sdkDir, 'wasm'), { recursive: true });
    mkdirSync(join(sdkDir, 'npm'), { recursive: true });
    mkdirSync(join(sdkDir, 'vendor/toolchain'), { recursive: true });
    mkdirSync(join(sdkDir, 'plugin/gerry-engine'), { recursive: true });

    cpSync(resolve(REPO_ROOT, 'packages/create-gerry-game/template'), join(sdkDir, 'template'), {
      recursive: true,
    });
    cpSync(resolve(REPO_ROOT, 'packages/abi/wasm'), join(sdkDir, 'wasm'), { recursive: true });
    const releaseManifest = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'packages/cli/release-manifest.json'), 'utf8'),
    );
    releaseManifest.files = (releaseManifest.files ?? []).map(
      (entry: { name: string; sha256?: string; bytes?: number }) => {
        const wasmFile = join(sdkDir, 'wasm', entry.name);
        if (!existsSync(wasmFile)) return entry;
        const buf = readFileSync(wasmFile);
        return {
          ...entry,
          sha256: createHash('sha256').update(buf).digest('hex'),
          bytes: buf.byteLength,
        };
      },
    );
    writeFileSync(
      join(sdkDir, 'wasm/release-manifest.json'),
      `${JSON.stringify(releaseManifest, null, 2)}\n`,
      'utf8',
    );
    writeFileSync(join(sdkDir, 'plugin/gerry-engine/plugin.json'), '{"name":"gerry-engine"}\n');

    const engineVer = String(releaseManifest.engine ?? '0.6.4');
    const sdkManifest = {
      schemaVersion: 1,
      engine: engineVer,
      tag: `v${engineVer}`,
      npmPackages: [
        { name: '@gerry-engine/abi', version: engineVer, path: `npm/gerry-engine-abi-${engineVer}.tgz` },
        {
          name: '@gerry-engine/gameplay',
          version: engineVer,
          path: `npm/gerry-engine-gameplay-${engineVer}.tgz`,
        },
        { name: '@gerry-engine/cli', version: engineVer, path: `npm/gerry-engine-cli-${engineVer}.tgz` },
      ],
      vendorRuntime: [{ name: 'three', version: '0.188.0', path: 'vendor/three-0.188.0.tgz' }],
      vendorToolchain: [
        { name: 'vite', version: '8.4.6', path: 'vendor/toolchain/vite-8.4.6.tgz' },
        {
          name: 'meshoptimizer',
          version: '1.1.1',
          path: 'vendor/toolchain/meshoptimizer-1.1.1.tgz',
        },
      ],
      vendorToolchainWin32X64: [],
    };
    const manifestStr = `${JSON.stringify(sdkManifest, null, 2)}\n`;
    writeFileSync(join(sdkDir, 'bundle-manifest.json'), manifestStr);
    const manifestSha = createHash('sha256').update(manifestStr).digest('hex');
    writeFileSync(join(sdkDir, 'SHA256SUMS.txt'), `${manifestSha}  bundle-manifest.json\n`);

    expect(verifySdkChecksums(sdkDir)).toMatchObject({ ok: true, checkedFiles: 1 });

    // Tampering fails verifySdkChecksums
    writeFileSync(join(sdkDir, 'bundle-manifest.json'), '{}\n');
    expect(verifySdkChecksums(sdkDir).ok).toBe(false);
    writeFileSync(join(sdkDir, 'bundle-manifest.json'), manifestStr);

    // Scaffold 3D (pnpm) offline without install
    const res3d = createOfflineGame({
      sdkRoot: sdkDir,
      cwd: root,
      projectDir: 'app-3d',
      mode: '3d',
      pm: 'pnpm',
      noInstall: true,
      noGit: true,
    });
    expect(res3d.ok).toBe(true);
    expect(res3d.wasmFiles).toContain('gerry_sim_simd128.wasm');
    const levelScene3d = readFileSync(join(res3d.targetDir, 'assets/level.gscene.json'), 'utf8');
    expect(levelScene3d).toContain('"preset": "golden-hour"');
    expect(levelScene3d).not.toMatch(/\{\{[A-Z0-9_]+\}\}/);
    const pkg3d = JSON.parse(readFileSync(join(res3d.targetDir, 'package.json'), 'utf8'));
    expect(pkg3d.dependencies['@gerry-engine/gameplay']).toBe(engineVer);
    expect(pkg3d.devDependencies['@playwright/test']).toBeUndefined();
    expect(pkg3d.pnpm.overrides['@gerry-engine/gameplay']).toContain(`npm/gerry-engine-gameplay-${engineVer}.tgz`);
    expect(pkg3d.pnpm.overrides.three).toContain('vendor/three-0.188.0.tgz');
    expect(
      existsSync(join(res3d.targetDir, `node_modules/.cache/gerry-engine/wasm/${engineVer}/gerry_sim_simd128.wasm`)),
    ).toBe(true);

    // Scaffold 2D (npm) offline without install
    const res2d = createOfflineGame({
      sdkRoot: sdkDir,
      cwd: root,
      projectDir: 'app-2d',
      mode: '2d',
      pm: 'npm',
      noInstall: true,
      noGit: true,
    });
    expect(res2d.wasmFiles).toContain('gerry_sim_2d_simd128.wasm');
    const levelScene2d = readFileSync(join(res2d.targetDir, 'assets/level.gscene.json'), 'utf8');
    expect(levelScene2d).toContain('"preset": "studio-clean"');
    const pkg2d = JSON.parse(readFileSync(join(res2d.targetDir, 'package.json'), 'utf8'));
    expect(pkg2d.dependencies['@gerry-engine/gameplay']).toContain(`npm/gerry-engine-gameplay-${engineVer}.tgz`);
    expect(pkg2d.overrides['@gerry-engine/gameplay']).toBe('$@gerry-engine/gameplay');
    expect(readFileSync(join(res2d.targetDir, 'src/game.ts'), 'utf8')).toContain('dim: 2');

    // configureProjectOffline preserves relative option and plugin installer works
    configureProjectOffline(res3d.targetDir, sdkDir, { pm: 'pnpm', relativePaths: true });
    const pkgRel = JSON.parse(readFileSync(join(res3d.targetDir, 'package.json'), 'utf8'));
    expect(pkgRel.pnpm.overrides.three).toBe('file:../sdk/vendor/three-0.188.0.tgz');

    const pluginDest = join(root, 'installed-plugin');
    expect(installPluginFromSdk(sdkDir, pluginDest)).toBe(pluginDest);
    expect(existsSync(join(pluginDest, 'plugin.json'))).toBe(true);

    // Wasm checksum verification rejects corruption
    writeFileSync(join(sdkDir, 'wasm/gerry_sim_simd128.wasm'), Buffer.from('tampered'));
    expect(() => seedVerifiedWasmCache(res3d.targetDir, sdkDir)).toThrow(/checksum mismatch/);
  });

  it('wires package.json build:bundle cleanly without breaking hygiene guards', () => {
    const rootPkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8'));
    expect(rootPkg.scripts?.['build:bundle']).toBe('node scripts/build-engine-bundle.mjs');
  });

  it('resolves vendor versions dynamically from pnpm-lock.yaml and handles missing win32 bindings optionally', () => {
    const root = mkdtempSync(join(tmpdir(), 'gerry-bundle-lock-dyn-'));
    tempDirs.push(root);

    const reqPkgs: ReadonlyArray<readonly [string, string]> = [
      ['three', '0.199.0'],
      ['meshoptimizer', '1.3.0'],
      ['meshoptimizer', '1.1.1'],
      ['zod', '3.25.0'],
      ['@modelcontextprotocol/ext-apps', '1.0.0'],
      ['@modelcontextprotocol/node', '1.0.0'],
      ['@modelcontextprotocol/server', '1.0.0'],
      ['@modelcontextprotocol/core', '1.0.0'],
      ['@standard-schema/spec', '1.0.0'],
      ['@opentelemetry/api', '1.9.0'],
      ['hono', '4.7.0'],
      ['@hono/node-server', '1.13.0'],
      ['playwright-core', '1.66.1'],
      ['typescript', '5.8.3'],
      ['@webgpu/types', '0.1.74'],
      ['@types/three', '0.199.0'],
      ['@dimforge/rapier3d-compat', '0.14.0'],
      ['@tweenjs/tween.js', '25.0.0'],
      ['@types/stats.js', '0.17.3'],
      ['@types/webxr', '0.5.21'],
      ['fflate', '0.8.2'],
      ['@types/node', '22.0.0'],
      ['undici-types', '6.20.0'],
      ['vite', '8.4.6'],
      ['rolldown', '1.0.0'],
      ['@oxc-project/types', '0.60.0'],
      ['@rolldown/pluginutils', '1.0.0'],
      ['lightningcss', '1.29.0'],
      ['detect-libc', '2.0.3'],
      ['postcss', '8.5.0'],
      ['nanoid', '5.1.0'],
      ['picocolors', '1.1.1'],
      ['source-map-js', '1.2.1'],
      ['tinyglobby', '0.2.12'],
      ['fdir', '6.4.3'],
      ['picomatch', '4.0.2'],
    ];

    const lockLines = ['lockfileVersion: 9.0', '', 'packages:'];
    for (const [name, ver] of reqPkgs) {
      const storeId = `${name.replace('/', '+')}@${ver}`;
      const pkgDir = join(root, 'node_modules/.pnpm', storeId, 'node_modules', name);
      mkdirSync(pkgDir, { recursive: true });
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version: ver }), 'utf8');
      writeFileSync(join(pkgDir, 'index.js'), `export const v = "${ver}";\n`, 'utf8');
      lockLines.push(`  '${name}@${ver}': {}`);
    }
    writeFileSync(join(root, 'pnpm-lock.yaml'), `${lockLines.join('\n')}\n`, 'utf8');

    const packed = packVendorDependencyGroups(root, { optionalWin32: true });
    expect(packed.runtime.find((p: { name: string }) => p.name === 'three')?.version).toBe('0.199.0');
    expect(packed.toolchain.find((p: { name: string }) => p.name === '@types/three')?.version).toBe('0.199.0');
    expect(packed.toolchainWin32X64).toEqual([]);
  });
});
