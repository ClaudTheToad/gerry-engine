#!/usr/bin/env node
/**
 * Deterministic, reproducible release bundler for Gerry Engine (`scripts/build-engine-bundle.mjs`).
 *
 * Outputs clean, engine-only distribution archives under `release-dist/` (strictly excluding
 * unallowlisted root directories, `.git/`, `target/`, `node_modules/` outside plugin meshoptimizer,
 * `test-results/`, `playwright-report/`, `.gerry/`):
 *   - `gerry-engine-sdk-v<ver>.{zip,tar.gz}`          Full standalone offline SDK + deps + Wasm + plugin + template
 *   - `gerry-engine-wasm-v<ver>.{zip,tar.gz}`         Zero-glue Wasm core + release-manifest.json + notices
 *   - `gerry-engine-plugin-v<ver>.{zip,tar.gz}`       Portable multi-harness AI/MCP plugin + notices
 *   - `gerry-engine-source-v<ver>.{zip,tar.gz}`       Clean engine-only repository source
 *   - `bundle-manifest.json`, `release-manifest.json`, `SHA256SUMS.txt`
 *
 * Usage:
 *   node scripts/build-engine-bundle.mjs [--out-dir release-dist] [--version 0.6.6] [--tag v0.6.6] [--only sdk,wasm,plugin,source] [--check] [--json]
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
  atomicWriteFile,
  buildReleaseManifest,
  CANONICAL_WASM_ARTIFACTS,
  OPTIONAL_WASM_ARTIFACTS,
  readWorkspaceVersionAndAbi,
} from './gen-release-manifest.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_REPO_ROOT = resolve(__dirname, '..');

// Deterministic archive timestamp: 2026-01-01T00:00:00Z
const FIXED_UNIX_MTIME = 1767225600;
const FIXED_DOS_TIME = 0x0000;
const FIXED_DOS_DATE = 0x5c21; // (2026 - 1980) << 9 | (1 << 5) | 1

const ALL_TARGETS = new Set(['sdk', 'wasm', 'plugin', 'source']);

export const VENDOR_RUNTIME_DEPS = Object.freeze([
  'three',
  'meshoptimizer',
  'zod',
  '@modelcontextprotocol/ext-apps',
  '@modelcontextprotocol/node',
  '@modelcontextprotocol/server',
  '@modelcontextprotocol/core',
  '@standard-schema/spec',
  '@opentelemetry/api',
  'hono',
  '@hono/node-server',
  'playwright-core',
]);

export const VENDOR_TOOLCHAIN_PURE_DEPS = Object.freeze([
  'typescript',
  '@webgpu/types',
  '@types/three',
  '@dimforge/rapier3d-compat',
  '@tweenjs/tween.js',
  '@types/stats.js',
  '@types/webxr',
  'fflate',
  'meshoptimizer',
  '@types/node',
  'undici-types',
  'vite',
  'rolldown',
  '@oxc-project/types',
  '@rolldown/pluginutils',
  'lightningcss',
  'detect-libc',
  'postcss',
  'nanoid',
  'picocolors',
  'source-map-js',
  'tinyglobby',
  'fdir',
  'picomatch',
]);

export const VENDOR_TOOLCHAIN_WIN32_X64_DEPS = Object.freeze([
  '@rolldown/binding-win32-x64-msvc',
  'lightningcss-win32-x64-msvc',
  'napi-windows-process-start-time',
]);

const SOURCE_TOP_DIRS = [
  '.cargo',
  '.github',
  'apps',
  'assets',
  'crates',
  'docs',
  'examples',
  'packages',
  'plugins',
  'scripts',
  'tools',
];

const SOURCE_ROOT_FILES = [
  '.editorconfig',
  '.gitattributes',
  '.gitignore',
  '.nvmrc',
  'AGENTS.md',
  'CHANGELOG.md',
  'CODE_OF_CONDUCT.md',
  'CONTRIBUTING.md',
  'Cargo.lock',
  'Cargo.toml',
  'LICENSE',
  'README.md',
  'SECURITY.md',
  'THIRD_PARTY_NOTICES.md',
  'llms.txt',
  'package.json',
  'playwright.config.ts',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'rust-toolchain.toml',
  'tsconfig.base.json',
  'tsconfig.json',
  'tsconfig.test.json',
  'vitest.config.ts',
];

const SOURCE_EXCLUDED_DIR_NAMES = new Set([
  '.git',
  '.gerry',
  '.pnpm-store',
  '.venv',
  'blob-report',
  'build',
  'coverage',
  'dist',
  'playwright-report',
  'release-dist',
  'stage-sandbox',
  'stage-template',
  'stage-wasm',
  'target',
  'test-results',
]);

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function crc32(buf) {
  if (typeof zlib.crc32 === 'function') {
    return zlib.crc32(buf) >>> 0;
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function sha256Hex(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function normalizePosixArchivePath(relPath) {
  const clean = String(relPath).replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!clean || clean.includes('\0') || clean.split('/').some((seg) => seg === '..' || seg === '.')) {
    throw new Error(`Unsafe archive entry path '${relPath}'.`);
  }
  return clean;
}

function inferFileMode(relPath, data, explicitMode) {
  if (typeof explicitMode === 'number') return explicitMode & 0o777;
  if (
    relPath.includes('/bin/') ||
    relPath.startsWith('bin/') ||
    relPath.endsWith('.sh') ||
    (data.byteLength >= 2 && data[0] === 0x23 && data[1] === 0x21) // #!
  ) {
    return 0o755;
  }
  return 0o644;
}

function sortAndDedupeEntries(entries) {
  const byPath = new Map();
  for (const raw of entries) {
    const cleanPath = normalizePosixArchivePath(raw.path);
    const data = Buffer.isBuffer(raw.data) ? raw.data : Buffer.from(raw.data);
    const mode = inferFileMode(cleanPath, data, raw.mode);
    byPath.set(cleanPath, { path: cleanPath, data, mode });
  }
  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function writeOctalField(buf, offset, length, value) {
  const maxVal = 8 ** (length - 1) - 1;
  const clamped = Math.max(0, Math.min(value, maxVal));
  const s = clamped.toString(8).padStart(length - 1, '0') + '\0';
  buf.write(s, offset, length, 'ascii');
}

function splitUstarPath(relPath) {
  const totalBytes = Buffer.byteLength(relPath, 'utf8');
  if (totalBytes <= 100) {
    return { name: relPath, prefix: '' };
  }
  const slashIdx = relPath.lastIndexOf('/');
  if (slashIdx > 0) {
    let idx = slashIdx;
    while (idx > 0) {
      const prefix = relPath.slice(0, idx);
      const name = relPath.slice(idx + 1);
      if (
        Buffer.byteLength(prefix, 'utf8') <= 155 &&
        Buffer.byteLength(name, 'utf8') <= 100
      ) {
        return { name, prefix };
      }
      idx = relPath.lastIndexOf('/', idx - 1);
    }
  }
  return null;
}

function buildPaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  let len = bodyBytes + String(bodyBytes).length;
  while (true) {
    const candidate = `${len}${body}`;
    const candidateBytes = Buffer.byteLength(candidate, 'utf8');
    if (candidateBytes === len) {
      return Buffer.from(candidate, 'utf8');
    }
    len = candidateBytes;
  }
}

function buildTarHeaderBlock({ name, prefix = '', size, mode, typeflag = '0', mtime = FIXED_UNIX_MTIME }) {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, 'utf8');
  writeOctalField(h, 100, 8, mode);
  writeOctalField(h, 108, 8, 0);
  writeOctalField(h, 116, 8, 0);
  writeOctalField(h, 124, 12, size);
  writeOctalField(h, 136, 12, mtime);
  h.fill(0x20, 148, 156);
  h.write(typeflag, 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  if (prefix) {
    h.write(prefix, 345, 155, 'utf8');
  }
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return h;
}

/**
 * Builds a deterministic USTAR+PAX `.tar.gz` archive (fixed mtime, uid=0, gid=0, sorted entries,
 * normalized gzip header MTIME=0 and OS=Unix).
 */
export function buildDeterministicTarGzBuffer(entries) {
  const sorted = sortAndDedupeEntries(entries);
  const chunks = [];

  for (const entry of sorted) {
    const split = splitUstarPath(entry.path);
    if (split) {
      chunks.push(
        buildTarHeaderBlock({
          name: split.name,
          prefix: split.prefix,
          size: entry.data.byteLength,
          mode: entry.mode,
          typeflag: '0',
        }),
      );
    } else {
      const paxPayload = buildPaxRecord('path', entry.path);
      const paxName = `PaxHeader/${basename(entry.path)}`.slice(0, 96);
      chunks.push(
        buildTarHeaderBlock({
          name: paxName,
          size: paxPayload.byteLength,
          mode: 0o644,
          typeflag: 'x',
        }),
      );
      chunks.push(paxPayload);
      const paxRem = paxPayload.byteLength % 512;
      if (paxRem !== 0) chunks.push(Buffer.alloc(512 - paxRem, 0));

      const truncatedName = Buffer.from(entry.path, 'utf8').subarray(0, 99).toString('utf8');
      chunks.push(
        buildTarHeaderBlock({
          name: truncatedName,
          size: entry.data.byteLength,
          mode: entry.mode,
          typeflag: '0',
        }),
      );
    }

    if (entry.data.byteLength > 0) {
      chunks.push(entry.data);
      const rem = entry.data.byteLength % 512;
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
    }
  }

  chunks.push(Buffer.alloc(1024, 0));
  const tarBuf = Buffer.concat(chunks);
  const gz = zlib.gzipSync(tarBuf, { level: 9 });
  gz[4] = 0;
  gz[5] = 0;
  gz[6] = 0;
  gz[7] = 0;
  gz[9] = 3;
  return gz;
}

export function writeDeterministicTarGz(entries, outPath) {
  const buf = buildDeterministicTarGzBuffer(entries);
  atomicWriteFile(outPath, buf);
  return { path: outPath, bytes: buf.byteLength, sha256: sha256Hex(buf) };
}

/**
 * Parses a `.tgz` buffer (USTAR / PAX / GNU longname) and returns regular file entries.
 */
export function extractFilesFromTarGzBuffer(tgzBuffer) {
  const tarBuf = zlib.gunzipSync(tgzBuffer);
  const files = [];
  let offset = 0;
  let globalPax = {};
  let nextPax = null;
  let nextLongName = null;

  const parsePax = (buf) => {
    const out = {};
    let idx = 0;
    while (idx < buf.byteLength) {
      const sp = buf.indexOf(0x20, idx);
      if (sp === -1) break;
      const len = Number(buf.subarray(idx, sp).toString('ascii'));
      if (!Number.isInteger(len) || len <= 0 || idx + len > buf.byteLength) break;
      const rec = buf.subarray(sp + 1, idx + len).toString('utf8').replace(/\n$/, '');
      const eq = rec.indexOf('=');
      if (eq !== -1) {
        out[rec.slice(0, eq)] = rec.slice(eq + 1);
      }
      idx += len;
    }
    return out;
  };

  while (offset + 512 <= tarBuf.byteLength) {
    const hdr = tarBuf.subarray(offset, offset + 512);
    offset += 512;
    let isZero = true;
    for (let i = 0; i < 512; i++) {
      if (hdr[i] !== 0) {
        isZero = false;
        break;
      }
    }
    if (isZero) break;

    const readCstr = (start, len) => {
      const slice = hdr.subarray(start, start + len);
      const nul = slice.indexOf(0);
      return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
    };
    const readOct = (start, len) => {
      const raw = readCstr(start, len).trim();
      return raw ? Number.parseInt(raw, 8) : 0;
    };

    const name = readCstr(0, 100);
    const mode = readOct(100, 8) || 0o644;
    const size = readOct(124, 12);
    const typeflag = String.fromCharCode(hdr[156] || 0x30);
    const prefix = readCstr(345, 155);
    const ustarPath = prefix ? `${prefix}/${name}` : name;
    const data = tarBuf.subarray(offset, offset + size);
    const padded = Math.ceil(size / 512) * 512;
    offset += padded;

    if (typeflag === 'x') {
      nextPax = parsePax(data);
      continue;
    }
    if (typeflag === 'g') {
      globalPax = { ...globalPax, ...parsePax(data) };
      continue;
    }
    if (typeflag === 'L') {
      nextLongName = data.toString('utf8').replace(/\0+$/, '');
      continue;
    }
    if (typeflag === '0' || typeflag === '\0') {
      const finalPath = nextPax?.path ?? nextLongName ?? globalPax.path ?? ustarPath;
      files.push({
        path: finalPath.replace(/^\.\//, ''),
        data: Buffer.from(data),
        mode: mode & 0o777,
      });
    }
    nextPax = null;
    nextLongName = null;
  }

  return files;
}

/**
 * Builds a deterministic standard ZIP archive (Deflate/Store, UTF-8 filenames, fixed DOS timestamp,
 * POSIX mode attributes, sorted entries).
 */
export function buildDeterministicZipBuffer(entries) {
  const sorted = sortAndDedupeEntries(entries);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.path, 'utf8');
    const rawCrc = crc32(entry.data);
    const uncompressedSize = entry.data.byteLength;
    const deflated =
      uncompressedSize > 0 ? zlib.deflateRawSync(entry.data, { level: 9 }) : Buffer.alloc(0);
    const useDeflate = uncompressedSize > 0 && deflated.byteLength < uncompressedSize;
    const payload = useDeflate ? deflated : entry.data;
    const method = useDeflate ? 8 : 0;
    const compressedSize = payload.byteLength;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4); // version needed to extract (2.0)
    lfh.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt16LE(FIXED_DOS_TIME, 10);
    lfh.writeUInt16LE(FIXED_DOS_DATE, 12);
    lfh.writeUInt32LE(rawCrc, 14);
    lfh.writeUInt32LE(compressedSize, 18);
    lfh.writeUInt32LE(uncompressedSize, 22);
    lfh.writeUInt16LE(nameBuf.byteLength, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, payload);

    const extAttr = ((0o100000 | (entry.mode & 0o777)) << 16) >>> 0;
    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(0x031e, 4); // Unix + ZIP 3.0
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt16LE(FIXED_DOS_TIME, 12);
    cdh.writeUInt16LE(FIXED_DOS_DATE, 14);
    cdh.writeUInt32LE(rawCrc, 16);
    cdh.writeUInt32LE(compressedSize, 20);
    cdh.writeUInt32LE(uncompressedSize, 24);
    cdh.writeUInt16LE(nameBuf.byteLength, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(extAttr, 38);
    cdh.writeUInt32LE(offset, 42);

    centralParts.push(cdh, nameBuf);
    offset += 30 + nameBuf.byteLength + compressedSize;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(sorted.length, 8);
  eocd.writeUInt16LE(sorted.length, 10);
  eocd.writeUInt32LE(centralBuf.byteLength, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

export function writeDeterministicZip(entries, outPath) {
  const buf = buildDeterministicZipBuffer(entries);
  atomicWriteFile(outPath, buf);
  return { path: outPath, bytes: buf.byteLength, sha256: sha256Hex(buf) };
}

function resolveWindowsPnpmInvocation() {
  const npmExec = process.env.npm_execpath;
  if (npmExec && /\bpnpm\.(?:c?js|mjs)$/i.test(basename(npmExec)) && existsSync(npmExec)) {
    return { command: process.execPath, prefixArgs: [npmExec] };
  }

  const pathDirs = (process.env.PATH || process.env.Path || '')
    .split(delimiter)
    .map((p) => p.trim())
    .filter(Boolean);

  for (const dir of pathDirs) {
    const exeCandidate = resolve(dir, 'pnpm.exe');
    if (existsSync(exeCandidate)) {
      return { command: exeCandidate, prefixArgs: [] };
    }
    const cjsCandidate = resolve(dir, 'pnpm.cjs');
    if (existsSync(cjsCandidate)) {
      return { command: process.execPath, prefixArgs: [cjsCandidate] };
    }
    const pnpmCmd = resolve(dir, 'pnpm.cmd');
    if (existsSync(pnpmCmd)) {
      const siblingCandidates = [
        resolve(dir, 'node_modules/pnpm/bin/pnpm.cjs'),
        resolve(dir, 'node_modules/corepack/dist/pnpm.js'),
      ];
      for (const scriptPath of siblingCandidates) {
        if (existsSync(scriptPath)) {
          return { command: process.execPath, prefixArgs: [scriptPath] };
        }
      }
      const cmdText = readFileSync(pnpmCmd, 'utf8');
      const jsMatch = /"%~dp0\\([^"\r\n]+?\.(?:c?js|mjs))"/i.exec(cmdText);
      if (jsMatch?.[1]) {
        const scriptPath = resolve(dir, jsMatch[1]);
        if (existsSync(scriptPath)) {
          return { command: process.execPath, prefixArgs: [scriptPath] };
        }
      }
      const exeMatch = /"%~dp0\\([^"\r\n]+?\.exe)"/i.exec(cmdText);
      if (exeMatch?.[1]) {
        const binPath = resolve(dir, exeMatch[1]);
        if (existsSync(binPath)) {
          return { command: binPath, prefixArgs: [] };
        }
      }
    }
  }
  return null;
}

function runPnpmCommand(args, cwd) {
  if (process.platform === 'win32') {
    const resolved = resolveWindowsPnpmInvocation();
    if (!resolved) {
      return {
        status: 1,
        stdout: '',
        stderr: 'Unable to locate pnpm executable or pnpm.cjs on PATH without shell.',
        error: new Error('Unable to locate pnpm on Windows PATH'),
      };
    }
    return spawnSync(resolved.command, [...resolved.prefixArgs, ...args], {
      cwd,
      encoding: 'utf8',
      shell: false,
    });
  }
  return spawnSync('pnpm', args, { cwd, encoding: 'utf8', shell: false });
}

function collectDirectoryEntries(srcDir, archivePrefix = '', options = {}) {
  const acc = [];
  if (!existsSync(srcDir)) return acc;
  const skipNames = options.skipNames ?? new Set(['.DS_Store', 'Thumbs.db', '.git']);
  const skipNodeModules = options.skipNodeModules !== false;
  const filterFn = options.filter;

  const stack = [srcDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    for (const name of readdirSync(cur).sort()) {
      if (skipNames.has(name)) continue;
      if (skipNodeModules && name === 'node_modules') continue;
      const abs = resolve(cur, name);
      const st = statSync(abs);
      const rel = relative(srcDir, abs).replace(/\\/g, '/');
      const arcPath = archivePrefix ? posix.join(archivePrefix, rel) : rel;
      if (filterFn && !filterFn(arcPath, abs, st)) continue;
      if (st.isDirectory()) {
        stack.push(abs);
      } else if (st.isFile()) {
        acc.push({ path: arcPath, data: readFileSync(abs) });
      }
    }
  }
  return acc;
}

export function resolvePackageInPnpmStore(repoRoot, pkgName, expectedVersion = null) {
  const pnpmDir = resolve(repoRoot, 'node_modules/.pnpm');
  if (!existsSync(pnpmDir)) {
    throw new Error(`Missing pnpm virtual store at '${pnpmDir}'. Run 'pnpm install' first.`);
  }
  const matches = [];
  for (const entryName of readdirSync(pnpmDir).sort()) {
    const pkgDir = resolve(pnpmDir, entryName, 'node_modules', pkgName);
    const pkgJsonPath = resolve(pkgDir, 'package.json');
    if (!existsSync(pkgJsonPath)) continue;
    try {
      if (lstatSync(pkgDir).isSymbolicLink()) continue;
    } catch {
      continue;
    }
    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    if (expectedVersion && pkg.version !== expectedVersion) continue;
    matches.push({ dir: pkgDir, pkg });
  }
  if (matches.length === 0) {
    throw new Error(
      `Could not resolve '${pkgName}${expectedVersion ? `@${expectedVersion}` : ''}' inside '${pnpmDir}'.`,
    );
  }
  // Prefer canonical un-peered directory name if multiple peer variants exist
  matches.sort((a, b) => a.dir.length - b.dir.length || a.dir.localeCompare(b.dir));
  return matches[0];
}

function resolveDependencyVersionMap(repoRoot) {
  const lockPath = resolve(repoRoot, 'pnpm-lock.yaml');
  const resolved = new Map();
  if (existsSync(lockPath)) {
    const lockText = readFileSync(lockPath, 'utf8');
    // Match lockfile package header keys such as `  three@0.188.0:` or `  '@modelcontextprotocol/core@2.6.0':`
    const keyRe = /^  ['"]?((?:@[^/'":\s]+\/)?[^@'":\s]+)@([0-9]+\.[0-9]+\.[0-9]+(?:-[^('":\s]+)?)(?:\([^)]*\))?['"]?:/gm;
    let m;
    while ((m = keyRe.exec(lockText)) !== null) {
      const name = m[1];
      const ver = m[2];
      if (!resolved.has(name)) resolved.set(name, new Set());
      resolved.get(name).add(ver);
    }
  }
  return resolved;
}

function pickPackageTarballFilename(name, version) {
  const safeName = name.replace(/^@/, '').replace('/', '-');
  return `${safeName}-${version}.tgz`;
}

export function packWorkspacePackagesToTarballs(repoRoot, stagingRoot) {
  const packagesDir = resolve(repoRoot, 'packages');
  const tmpPackDir = resolve(stagingRoot, '_pnpm_pack');
  mkdirSync(tmpPackDir, { recursive: true });

  const dirs = readdirSync(packagesDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(resolve(packagesDir, d.name, 'package.json')))
    .map((d) => d.name)
    .sort();

  const packed = [];
  for (const dirName of dirs) {
    const pkgDir = resolve(packagesDir, dirName);
    const pkgJson = JSON.parse(readFileSync(resolve(pkgDir, 'package.json'), 'utf8'));
    if (pkgJson.private === true) continue;

    const res = runPnpmCommand(['pack', '--pack-destination', tmpPackDir], pkgDir);
    if (res.status !== 0) {
      throw new Error(
        `pnpm pack failed for '${pkgJson.name}':\n${res.stdout ?? ''}\n${res.stderr ?? ''}`,
      );
    }
    const expectedFilename = pickPackageTarballFilename(pkgJson.name, pkgJson.version);
    const rawTgzPath = resolve(tmpPackDir, expectedFilename);
    if (!existsSync(rawTgzPath)) {
      throw new Error(`Expected packed tarball '${rawTgzPath}' was not produced by pnpm pack.`);
    }
    const rawEntries = extractFilesFromTarGzBuffer(readFileSync(rawTgzPath));
    const deterministicBuf = buildDeterministicTarGzBuffer(rawEntries);
    packed.push({
      name: pkgJson.name,
      dirName,
      version: pkgJson.version,
      filename: expectedFilename,
      path: `npm/${expectedFilename}`,
      data: deterministicBuf,
      bytes: deterministicBuf.byteLength,
      sha256: sha256Hex(deterministicBuf),
    });
  }

  return packed.sort((a, b) => a.name.localeCompare(b.name));
}

export function packVendorDependencyGroups(repoRoot, options = {}) {
  const lockVerMap = resolveDependencyVersionMap(repoRoot);
  const pickVer = (name, preferred = null) => {
    const set = lockVerMap.get(name);
    if (set && set.size === 1) return [...set][0];
    if (preferred && (!set || set.has(preferred))) return preferred;
    if (set && set.size > 0) return [...set].sort().at(-1);
    return preferred;
  };
  const pickMinVer = (name, preferred = null) => {
    const set = lockVerMap.get(name);
    if (set && set.size === 1) return [...set][0];
    if (preferred && (!set || set.has(preferred))) return preferred;
    if (set && set.size > 0) return [...set].sort()[0];
    return preferred;
  };

  // Resolve versions dynamically from pnpm-lock.yaml (selecting highest/lowest when dual-versioned like meshoptimizer)
  const runtimeSpecs = [
    ['three', pickVer('three', '0.188.0')],
    ['meshoptimizer', pickVer('meshoptimizer', '1.3.0')],
    ['zod', pickVer('zod')],
    ['@modelcontextprotocol/ext-apps', pickVer('@modelcontextprotocol/ext-apps')],
    ['@modelcontextprotocol/node', pickVer('@modelcontextprotocol/node')],
    ['@modelcontextprotocol/server', pickVer('@modelcontextprotocol/server')],
    ['@modelcontextprotocol/core', pickVer('@modelcontextprotocol/core')],
    ['@standard-schema/spec', pickVer('@standard-schema/spec')],
    ['@opentelemetry/api', pickVer('@opentelemetry/api')],
    ['hono', pickVer('hono')],
    ['@hono/node-server', pickVer('@hono/node-server')],
    ['playwright-core', pickVer('playwright-core')],
  ];

  const toolchainPureSpecs = [
    ['typescript', pickVer('typescript')],
    ['@webgpu/types', pickVer('@webgpu/types')],
    ['@types/three', pickVer('@types/three', '0.188.0')],
    ['@dimforge/rapier3d-compat', pickVer('@dimforge/rapier3d-compat')],
    ['@tweenjs/tween.js', pickVer('@tweenjs/tween.js')],
    ['@types/stats.js', pickVer('@types/stats.js')],
    ['@types/webxr', pickVer('@types/webxr')],
    ['fflate', pickVer('fflate')],
    ['meshoptimizer', pickMinVer('meshoptimizer', '1.1.1')],
    ['@types/node', pickVer('@types/node')],
    ['undici-types', pickVer('undici-types')],
    ['vite', pickVer('vite')],
    ['rolldown', pickVer('rolldown')],
    ['@oxc-project/types', pickVer('@oxc-project/types')],
    ['@rolldown/pluginutils', pickVer('@rolldown/pluginutils')],
    ['lightningcss', pickVer('lightningcss')],
    ['detect-libc', pickVer('detect-libc')],
    ['postcss', pickVer('postcss')],
    ['nanoid', pickVer('nanoid')],
    ['picocolors', pickVer('picocolors')],
    ['source-map-js', pickVer('source-map-js')],
    ['tinyglobby', pickVer('tinyglobby')],
    ['fdir', pickVer('fdir')],
    ['picomatch', pickVer('picomatch')],
  ];

  const toolchainWin32Specs = [
    ['@rolldown/binding-win32-x64-msvc', pickVer('@rolldown/binding-win32-x64-msvc')],
    ['lightningcss-win32-x64-msvc', pickVer('lightningcss-win32-x64-msvc')],
    ['napi-windows-process-start-time', pickVer('napi-windows-process-start-time')],
  ];

  const packGroup = (specs, subPrefix, allowNativeBinaries, { optionalMissing = false } = {}) => {
    const out = [];
    for (const [name, expectedVer] of specs) {
      let resolved;
      try {
        resolved = resolvePackageInPnpmStore(repoRoot, name, expectedVer);
      } catch (err) {
        if (optionalMissing) continue;
        throw err;
      }
      const pkgEntries = collectDirectoryEntries(resolved.dir, 'package', {
        skipNodeModules: true,
      });
      if (!allowNativeBinaries) {
        const nativeHits = pkgEntries.filter((e) => /\.(?:node|dll|exe|so|dylib)$/i.test(e.path));
        if (nativeHits.length > 0) {
          throw new Error(
            `Pure-JS/Wasm vendor package '${name}@${resolved.pkg.version}' unexpectedly contains native binary '${nativeHits[0].path}'.`,
          );
        }
      }
      const filename = pickPackageTarballFilename(resolved.pkg.name, resolved.pkg.version);
      const tgzBuf = buildDeterministicTarGzBuffer(pkgEntries);
      out.push({
        name: resolved.pkg.name,
        version: resolved.pkg.version,
        filename,
        path: `${subPrefix}/${filename}`,
        data: tgzBuf,
        bytes: tgzBuf.byteLength,
        sha256: sha256Hex(tgzBuf),
      });
    }
    return out.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  };

  const optionalWin32 = options.optionalWin32 ?? process.platform !== 'win32';
  return {
    runtime: packGroup(runtimeSpecs, 'vendor', false),
    toolchain: packGroup(toolchainPureSpecs, 'vendor/toolchain', false),
    toolchainWin32X64: packGroup(toolchainWin32Specs, 'vendor/toolchain-win32-x64', true, {
      optionalMissing: optionalWin32,
    }),
  };
}

export function assertEntriesClean(entries, label, options = {}) {
  const allowNodeModules = options.allowNodeModulesPrefix ?? null;
  const allowedTopLevelNames = options.allowedTopLevelNames ?? null;
  for (const entry of entries) {
    const p = entry.path;
    if (allowedTopLevelNames) {
      const top = p.split('/')[0];
      if (!allowedTopLevelNames.has(top)) {
        throw new Error(`[${label}] Unallowlisted top-level entry '${p}'.`);
      }
    }
    if (p === '.git' || p.startsWith('.git/') || p.includes('/.git/')) {
      throw new Error(`[${label}] Forbidden .git entry '${p}'.`);
    }
    if (
      p.startsWith('test-results/') ||
      p.startsWith('playwright-report/') ||
      p.startsWith('blob-report/') ||
      p.startsWith('release-dist/') ||
      p.startsWith('.gerry/') ||
      p.startsWith('target/') ||
      p.includes('/target/')
    ) {
      throw new Error(`[${label}] Forbidden build/test directory entry '${p}'.`);
    }
    if (!options.allowAnyNodeModules) {
      const hasNm = p === 'node_modules' || p.startsWith('node_modules/') || p.includes('/node_modules/');
      if (hasNm) {
        if (!allowNodeModules || !p.startsWith(allowNodeModules)) {
          throw new Error(`[${label}] Forbidden node_modules entry '${p}'.`);
        }
      }
    }
    if (options.forbidSecrets !== false) {
      const base = basename(p).toLowerCase();
      if ((base === '.env' || base.startsWith('.env.')) && base !== '.env.example') {
        throw new Error(`[${label}] Forbidden .env file '${p}'.`);
      }
      if (/\.(?:pem|key|p12|pfx)$/i.test(base)) {
        throw new Error(`[${label}] Forbidden key/cert file '${p}'.`);
      }
    }
  }
}

function buildSha256SumsText(entries) {
  const sorted = sortAndDedupeEntries(entries);
  return (
    sorted.map((e) => `${sha256Hex(e.data)}  ${e.path}`).join('\n') + '\n'
  );
}

function formatPkgPin(list, name, fallbackLabel = name) {
  const hit = Array.isArray(list) ? list.find((p) => p?.name === name && p?.version) : null;
  return hit ? `${name}@${hit.version}` : fallbackLabel;
}

function buildSdkReadmeEn({ version, tag, manifest, bundleSummary }) {
  const threePin = formatPkgPin(bundleSummary.vendorRuntime, 'three');
  const meshoptPin = formatPkgPin(bundleSummary.vendorRuntime, 'meshoptimizer');
  const vitePin = formatPkgPin(bundleSummary.vendorToolchain, 'vite');
  const tsPin = formatPkgPin(bundleSummary.vendorToolchain, 'typescript');
  const typesThreePin = formatPkgPin(bundleSummary.vendorToolchain, '@types/three');
  return `# Gerry Engine SDK ${tag} (Standalone Offline Bundle)

Self-contained SDK distribution for **Gerry Engine v${version}** — WebGPU + WebGL 2 + Zero-Glue Rust/Wasm SIMD128 3D/2D Engine & 3D Psychoacoustic Audio DSP.

## Bundle Contents

- \`npm/\` — All **${bundleSummary.npmPackages.length}** publishable \`@gerry-engine/*\` + \`create-gerry-game\` packages packed via \`pnpm pack\` (\`.tgz\`).
- \`vendor/\` — **${bundleSummary.vendorRuntime.length}** cross-platform pure-JS/Wasm external runtime dependencies (\`${threePin}\`, \`${meshoptPin}\`, \`zod\`, \`@modelcontextprotocol/{ext-apps,node,server,core}\`, \`@standard-schema/spec\`, \`@opentelemetry/api\`, \`hono\`, \`@hono/node-server\`, \`playwright-core\`).
- \`vendor/toolchain/\` — **${bundleSummary.vendorToolchain.length}** cross-platform pure-JS/Wasm build & TypeScript packages (\`${vitePin}\`, \`${tsPin}\`, \`${typesThreePin}\`, \`@webgpu/types\`, \`@types/node\`, \`rolldown\`, \`lightningcss\`, etc.).
- \`vendor/toolchain-win32-x64/\` — **${bundleSummary.vendorToolchainWin32X64.length}** optional Windows x64 native Vite bindings (\`@rolldown/binding-win32-x64-msvc\`, \`lightningcss-win32-x64-msvc\`, \`napi-windows-process-start-time\`).
- \`wasm/\` — All **${manifest.files.length}** verified zero-glue \`.wasm\` binaries (\`dim3\` simd128/relaxed, \`dim2\` simd128/relaxed, \`gerry_audio_dsp.wasm\` & \`.lite.wasm\`) + \`release-manifest.json\` (ABI \`${manifest.abiVersion}\`, DSP ABI \`${manifest.dspAbiVersion}\`).
- \`plugin/gerry-engine/\` — Portable multi-harness AI/MCP plugin (\`bin/gerry-mcp.bundle.mjs\`, \`ui/inspector.html\`, staged \`cooker/\`, \`schemas/\`, \`docs/agent/\`, \`harnesses/\`, \`hooks/\`, \`skills/\`, \`agents/\`).
- \`template/\` — Clean 3D & 2D game starter template.
- \`schemas/\` & \`docs/agent/\` + \`llms.txt\` — Draft 2020-12 JSON Schemas, API cheatsheet, error reference, and 3D/2D recipes.
- \`create-game.mjs\` & \`setup-offline.mjs\` — Zero-dependency Node.js bootstrap scripts (\`Node ^22.22.2 || ^24.15.0 || >=26.0.0\`).
- \`bundle-manifest.json\`, \`SHA256SUMS.txt\`, \`LICENSE\`, \`THIRD_PARTY_NOTICES.md\`.

## Offline Quickstart

\`\`\`powershell
# 1. Verify every file in the extracted SDK against SHA256SUMS.txt
node setup-offline.mjs --verify

# 2. Scaffold & install a 3D or 2D game using local tarballs + local Wasm cache
node create-game.mjs my-3d-game --mode 3d --pm pnpm
node create-game.mjs my-2d-game --mode 2d --pm pnpm

# 3. Build, check Mode A bundle budget (<= 160 KiB, 0 eager three), and run headless sim
cd my-3d-game
pnpm build
pnpm exec gerry doctor --bundle dist
pnpm exec gerry sim src/game.ts --ticks 60 --spatial-check --json
\`\`\`

- **Using \`npm\` instead of \`pnpm\`**: Pass \`--pm npm\` to \`create-game.mjs\` or \`setup-offline.mjs\`.
- **Non-Windows (Linux / macOS) & Pure-JS Fallback**:
  - All engine packages, Wasm binaries, CLI (\`gerry cook bundle\` / \`gerry sim\`), and MCP plugin are 100% cross-platform pure JS/Wasm; Win32 optional bindings in \`vendor/toolchain-win32-x64/\` are NOT required on Linux/macOS.
  - On Linux or macOS, pass \`--online-toolchain\` to \`create-game.mjs\` (or run \`pnpm install --ignore-optional\` / \`npm install\` + \`npx @gerry-engine/cli doctor --bundle dist\`) so Vite installs your host native \`@rolldown/binding-*\` / \`lightningcss-*\` package or uses pure-JS CSS/JS bundling without failing on Win32 binaries.
- **Install Portable MCP Plugin**: Run \`node setup-offline.mjs --install-plugin\` (installs to \`~/.gemini/config/plugins/gerry-engine\`, or pass a custom path).

## License

Licensed under the [MIT License](./LICENSE). See \`LICENSE\` and \`THIRD_PARTY_NOTICES.md\`.
`;
}

function buildSdkGuideFr({ version, tag, manifest, bundleSummary }) {
  const threePin = formatPkgPin(bundleSummary.vendorRuntime, 'three');
  const meshoptPin = formatPkgPin(bundleSummary.vendorRuntime, 'meshoptimizer');
  const vitePin = formatPkgPin(bundleSummary.vendorToolchain, 'vite');
  const tsPin = formatPkgPin(bundleSummary.vendorToolchain, 'typescript');
  const typesThreePin = formatPkgPin(bundleSummary.vendorToolchain, '@types/three');
  return `# Gerry Engine SDK ${tag} — Guide de démarrage rapide (Hors-ligne)

Archive autonome complète du moteur **Gerry Engine v${version}** — Moteur 3D/2D WebGPU + repli WebGL 2, cœur Rust/Wasm SIMD128 sans glu JS et moteur audio psychoacoustique 3D (\`AudioWorklet\`).

## Contenu de l'archive

- \`npm/\` — Les **${bundleSummary.npmPackages.length}** paquets publiables \`@gerry-engine/*\` + \`create-gerry-game\` empaquetés via \`pnpm pack\` (\`.tgz\`).
- \`vendor/\` — **${bundleSummary.vendorRuntime.length}** dépendances d'exécution JS/Wasm multiplateformes (\`${threePin}\`, \`${meshoptPin}\`, \`zod\`, \`@modelcontextprotocol/{ext-apps,node,server,core}\`, \`@standard-schema/spec\`, \`@opentelemetry/api\`, \`hono\`, \`@hono/node-server\`, \`playwright-core\`).
- \`vendor/toolchain/\` — **${bundleSummary.vendorToolchain.length}** dépendances de compilation TypeScript/Vite multiplateformes (\`${vitePin}\`, \`${tsPin}\`, \`${typesThreePin}\`, \`@webgpu/types\`, \`@types/node\`, \`rolldown\`, \`lightningcss\`, etc.).
- \`vendor/toolchain-win32-x64/\` — **${bundleSummary.vendorToolchainWin32X64.length}** liaisons natives optionnelles Vite pour Windows x64 (\`@rolldown/binding-win32-x64-msvc\`, \`lightningcss-win32-x64-msvc\`, \`napi-windows-process-start-time\`).
- \`wasm/\` — Les **${manifest.files.length}** binaires \`.wasm\` vérifiés (\`dim3\` simd128/relaxed, \`dim2\` simd128/relaxed, \`gerry_audio_dsp.wasm\` et \`.lite.wasm\`) + \`release-manifest.json\` (ABI \`${manifest.abiVersion}\`, DSP ABI \`${manifest.dspAbiVersion}\`).
- \`plugin/gerry-engine/\` — Plugin MCP/IA portable multi-harnais (\`bin/gerry-mcp.bundle.mjs\`, \`ui/inspector.html\`, \`cooker/\`, \`schemas/\`, \`docs/agent/\`, \`harnesses/\`, \`hooks/\`, \`skills/\`, \`agents/\`).
- \`template/\` — Gabarit de projet de démarrage 3D et 2D.
- \`schemas/\`, \`docs/agent/\` et \`llms.txt\` — Schémas JSON Draft 2020-12, antisèche API, diagnostics \`GE_*\` et recettes 3D/2D.
- \`create-game.mjs\` & \`setup-offline.mjs\` — Scripts Node.js sans dépendance externe (\`Node ^22.22.2 || ^24.15.0 || >=26.0.0\`).
- \`bundle-manifest.json\`, \`SHA256SUMS.txt\`, \`LICENSE\`, \`THIRD_PARTY_NOTICES.md\`.

## Démarrage rapide hors-ligne

\`\`\`powershell
# 1. Vérifier l'intégrité complète de l'archive SDK
node setup-offline.mjs --verify

# 2. Créer et installer un nouveau jeu 3D ou 2D avec les tarballs locaux et le cache Wasm vérifié
node create-game.mjs mon-jeu-3d --mode 3d --pm pnpm
node create-game.mjs mon-jeu-2d --mode 2d --pm pnpm

# 3. Compiler, vérifier le budget Mode A (<= 160 KiB, 0 import Three.js initial) et simuler sans tête
cd mon-jeu-3d
pnpm build
pnpm exec gerry doctor --bundle dist
pnpm exec gerry sim src/game.ts --ticks 60 --spatial-check --json
\`\`\`

- **Avec \`npm\` plutôt que \`pnpm\`** : Passez \`--pm npm\` à \`create-game.mjs\` ou \`setup-offline.mjs\`.
- **Repli pur-JS et systèmes non-Windows (Linux / macOS)** :
  - Tous les paquets moteur, binaires Wasm, outils CLI (\`gerry cook bundle\`, \`gerry sim\`) et le plugin MCP sont 100 % portables en JS/Wasm pur ; les liaisons Win32 (\`vendor/toolchain-win32-x64/\`) sont optionnelles et ignorées hors Windows.
  - Sous Linux ou macOS, passez \`--online-toolchain\` à \`create-game.mjs\` (ou \`pnpm install --ignore-optional\`) pour installer la liaison native de votre OS ou utiliser le repli pur-JS.
- **Installer le plugin MCP** : Exécutez \`node setup-offline.mjs --install-plugin\`.

## Licence

Sous licence [MIT](./LICENSE). Voir \`LICENSE\` et \`THIRD_PARTY_NOTICES.md\`.
`;
}

function hasNonEngineWorkspaceEntries(workspaceYamlText) {
  let inPackages = false;
  for (const rawLine of workspaceYamlText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (/^packages\s*:/.test(trimmed)) {
      inPackages = true;
      continue;
    }
    if (inPackages && !rawLine.startsWith(' ') && !rawLine.startsWith('\t') && !trimmed.startsWith('-')) {
      inPackages = false;
    }
    if (inPackages && trimmed.startsWith('-')) {
      const entry = trimmed.slice(1).trim().replace(/^['"]|['"]$/g, '');
      if (
        entry &&
        !entry.startsWith('packages/') &&
        !entry.startsWith('apps/') &&
        !entry.startsWith('examples/')
      ) {
        return true;
      }
    }
  }
  return false;
}

function collectCleanSourceEntries(repoRoot) {
  const entries = [];
  const readGitCleanFile = (relPath) => {
    const res = spawnSync('git', ['show', `HEAD:${relPath}`], {
      cwd: repoRoot,
      encoding: null,
      shell: false,
    });
    if (res.status === 0 && res.stdout) {
      if (relPath === 'pnpm-workspace.yaml' && hasNonEngineWorkspaceEntries(res.stdout.toString('utf8'))) {
        return null;
      }
      return Buffer.from(res.stdout);
    }
    return null;
  };

  const workspacePath = resolve(repoRoot, 'pnpm-workspace.yaml');
  const workspaceNeedsSanitize =
    existsSync(workspacePath) && hasNonEngineWorkspaceEntries(readFileSync(workspacePath, 'utf8'));

  for (const rootFile of SOURCE_ROOT_FILES) {
    const abs = resolve(repoRoot, rootFile);
    if (!existsSync(abs)) continue;
    if (workspaceNeedsSanitize && (rootFile === 'pnpm-workspace.yaml' || rootFile === 'pnpm-lock.yaml')) {
      const cleanHead = readGitCleanFile(rootFile);
      if (cleanHead) {
        entries.push({ path: rootFile, data: cleanHead });
        continue;
      }
      throw new Error(
        `Cannot sanitize '${rootFile}' because git HEAD is unavailable and on-disk pnpm-workspace.yaml contains non-engine workspace entries.`,
      );
    }
    entries.push({ path: rootFile, data: readFileSync(abs) });
  }

  for (const topDir of SOURCE_TOP_DIRS) {
    const dirAbs = resolve(repoRoot, topDir);
    if (!existsSync(dirAbs)) continue;

    const stack = [dirAbs];
    while (stack.length > 0) {
      const cur = stack.pop();
      for (const name of readdirSync(cur).sort()) {
        if (name === '.DS_Store' || name === 'Thumbs.db') continue;
        const abs = resolve(cur, name);
        const relPosix = relative(repoRoot, abs).replace(/\\/g, '/');

        if (SOURCE_EXCLUDED_DIR_NAMES.has(name)) continue;
        if (relPosix === 'playwright/.cache' || relPosix === 'packages/cli/cooker') continue;

        if (name === 'node_modules') {
          if (relPosix === 'plugins/gerry-engine/node_modules') {
            const meshoptAbs = resolve(abs, 'meshoptimizer');
            if (existsSync(meshoptAbs)) {
              entries.push(
                ...collectDirectoryEntries(meshoptAbs, 'plugins/gerry-engine/node_modules/meshoptimizer'),
              );
            }
          }
          continue;
        }

        if (relPosix.startsWith('.vscode/')) {
          if (relPosix !== '.vscode/settings.json' && relPosix !== '.vscode/extensions.json') {
            continue;
          }
        }

        const st = statSync(abs);
        if (st.isDirectory()) {
          stack.push(abs);
          continue;
        }
        if (!st.isFile()) continue;

        if (
          name.endsWith('.tsbuildinfo') ||
          name.endsWith('.rs.bk') ||
          name.endsWith('.log')
        ) {
          continue;
        }
        if (
          (relPosix.startsWith('packages/abi/wasm/') || /^apps\/[^/]+\/public\/wasm\//.test(relPosix)) &&
          name.endsWith('.wasm')
        ) {
          continue;
        }
        if (/^packages\/[^/]+\/(?:LICENSE-CC-BY-4\.0|THIRD_PARTY_NOTICES\.md)$/.test(relPosix)) {
          // Keep tracked notice/license files in packages/*
        }
        if (/^\.env(?:\.|$)/i.test(name) && name !== '.env.example') continue;
        if (/\.(?:pem|key|p12|pfx)$/i.test(name)) continue;

        entries.push({ path: relPosix, data: readFileSync(abs) });
      }
    }
  }

  return sortAndDedupeEntries(entries);
}

export function buildEngineBundles(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? DEFAULT_REPO_ROOT);
  const meta = readWorkspaceVersionAndAbi(repoRoot);
  const version = (options.version || meta.engine).replace(/^v/, '');
  const tag = options.tag || `v${version}`;
  const outDir = resolve(repoRoot, options.outDir || 'release-dist');
  const wasmDir = resolve(repoRoot, options.wasmDir || 'packages/abi/wasm');
  const targets =
    options.only && options.only.length > 0 ? new Set(options.only) : new Set(ALL_TARGETS);

  for (const t of targets) {
    if (!ALL_TARGETS.has(t)) {
      throw new Error(`Unknown bundle target '${t}'. Expected one of: sdk, wasm, plugin, source.`);
    }
  }

  mkdirSync(outDir, { recursive: true });
  const stagingRoot = mkdtempSync(resolve(tmpdir(), 'gerry-bundle-stage-'));
  const producedArchives = [];

  try {
    const noticeEntries = ['LICENSE', 'THIRD_PARTY_NOTICES.md'].map(
      (name) => {
        const abs = resolve(repoRoot, name);
        if (!existsSync(abs)) {
          throw new Error(`Missing required root license/notice file '${abs}'.`);
        }
        return { path: name, data: readFileSync(abs) };
      },
    );

    const wasmManifest = buildReleaseManifest({
      repoRoot,
      version,
      tag,
      wasmDir: relative(repoRoot, wasmDir) || 'packages/abi/wasm',
      allowMissingWasm: false,
      includeDim2: true,
      includeOptional: true,
    });
    const wasmManifestBuf = Buffer.from(`${JSON.stringify(wasmManifest, null, 2)}\n`, 'utf8');

    const wasmEntries = [];
    for (const spec of [...CANONICAL_WASM_ARTIFACTS, ...OPTIONAL_WASM_ARTIFACTS]) {
      const abs = resolve(wasmDir, spec.name);
      if (!existsSync(abs)) {
        if (spec.optional) continue;
        throw new Error(`Missing required Wasm binary '${abs}'.`);
      }
      wasmEntries.push({ path: spec.name, data: readFileSync(abs) });
    }

    // 1. Wasm archive (`gerry-engine-wasm-v<ver>.{zip,tar.gz}`)
    if (targets.has('wasm')) {
      const baseEntries = [
        ...wasmEntries,
        { path: 'release-manifest.json', data: wasmManifestBuf },
        ...noticeEntries,
      ];
      const sums = Buffer.from(buildSha256SumsText(baseEntries), 'utf8');
      const allWasmEntries = [...baseEntries, { path: 'SHA256SUMS.txt', data: sums }];
      assertEntriesClean(allWasmEntries, 'wasm');
      const zipRes = writeDeterministicZip(
        allWasmEntries,
        resolve(outDir, `gerry-engine-wasm-${tag}.zip`),
      );
      const tgzRes = writeDeterministicTarGz(
        allWasmEntries,
        resolve(outDir, `gerry-engine-wasm-${tag}.tar.gz`),
      );
      producedArchives.push(
        { id: 'wasm-zip', channel: 'wasm-core', format: 'zip', name: basename(zipRes.path), ...zipRes },
        { id: 'wasm-tgz', channel: 'wasm-core', format: 'tar.gz', name: basename(tgzRes.path), ...tgzRes },
      );
    }

    // 2. Portable multi-harness plugin archive (`gerry-engine-plugin-v<ver>.{zip,tar.gz}`)
    const pluginDir = resolve(repoRoot, 'plugins/gerry-engine');
    const pluginRawEntries = collectDirectoryEntries(pluginDir, '', {
      skipNodeModules: false,
      filter: (arcPath, _abs, st) => {
        if (arcPath === 'node_modules') return true;
        if (st.isDirectory() && arcPath === 'node_modules/meshoptimizer') return true;
        return !arcPath.startsWith('node_modules/') || arcPath.startsWith('node_modules/meshoptimizer/');
      },
    });
    if (targets.has('plugin')) {
      if (pluginRawEntries.length === 0) {
        throw new Error(`Plugin directory '${pluginDir}' is empty or missing.`);
      }
      const pluginWithNotices = [...pluginRawEntries, ...noticeEntries];
      const pluginSums = Buffer.from(buildSha256SumsText(pluginWithNotices), 'utf8');
      const allPluginEntries = [
        ...pluginWithNotices,
        { path: 'SHA256SUMS.txt', data: pluginSums },
      ];
      assertEntriesClean(allPluginEntries, 'plugin', {
        allowNodeModulesPrefix: 'node_modules/meshoptimizer/',
      });
      const zipRes = writeDeterministicZip(
        allPluginEntries,
        resolve(outDir, `gerry-engine-plugin-${tag}.zip`),
      );
      const tgzRes = writeDeterministicTarGz(
        allPluginEntries,
        resolve(outDir, `gerry-engine-plugin-${tag}.tar.gz`),
      );
      producedArchives.push(
        {
          id: 'plugin-zip',
          channel: 'plugin-ai',
          format: 'zip',
          name: basename(zipRes.path),
          ...zipRes,
        },
        {
          id: 'plugin-tgz',
          channel: 'plugin-ai',
          format: 'tar.gz',
          name: basename(tgzRes.path),
          ...tgzRes,
        },
      );
    }

    // 3. Clean engine-only source archive (`gerry-engine-source-v<ver>.{zip,tar.gz}`)
    if (targets.has('source')) {
      const sourceEntries = collectCleanSourceEntries(repoRoot);
      assertEntriesClean(sourceEntries, 'source', {
        allowNodeModulesPrefix: 'plugins/gerry-engine/node_modules/meshoptimizer/',
        allowedTopLevelNames: new Set([...SOURCE_TOP_DIRS, ...SOURCE_ROOT_FILES]),
      });
      const zipRes = writeDeterministicZip(
        sourceEntries,
        resolve(outDir, `gerry-engine-source-${tag}.zip`),
      );
      const tgzRes = writeDeterministicTarGz(
        sourceEntries,
        resolve(outDir, `gerry-engine-source-${tag}.tar.gz`),
      );
      producedArchives.push(
        { id: 'source-zip', channel: 'source', format: 'zip', name: basename(zipRes.path), ...zipRes },
        { id: 'source-tgz', channel: 'source', format: 'tar.gz', name: basename(tgzRes.path), ...tgzRes },
      );
    }

    // 4. Complete standalone SDK bundle (`gerry-engine-sdk-v<ver>.{zip,tar.gz}`)
    let sdkSummary = null;
    if (targets.has('sdk')) {
      const npmPacked = packWorkspacePackagesToTarballs(repoRoot, stagingRoot);
      const vendor = packVendorDependencyGroups(repoRoot);

      sdkSummary = {
        schemaVersion: 1,
        engine: version,
        tag,
        abiVersion: wasmManifest.abiVersion,
        dspAbiVersion: wasmManifest.dspAbiVersion,
        npmPackages: npmPacked.map((p) => ({
          name: p.name,
          version: p.version,
          path: p.path,
          bytes: p.bytes,
          sha256: p.sha256,
        })),
        vendorRuntime: vendor.runtime.map((v) => ({
          name: v.name,
          version: v.version,
          path: v.path,
          bytes: v.bytes,
          sha256: v.sha256,
        })),
        vendorToolchain: vendor.toolchain.map((v) => ({
          name: v.name,
          version: v.version,
          path: v.path,
          bytes: v.bytes,
          sha256: v.sha256,
        })),
        vendorToolchainWin32X64: vendor.toolchainWin32X64.map((v) => ({
          name: v.name,
          version: v.version,
          path: v.path,
          bytes: v.bytes,
          sha256: v.sha256,
        })),
        wasmFiles: wasmManifest.files.map((f) => ({
          role: f.role,
          name: f.name,
          path: `wasm/${f.name}`,
          bytes: f.bytes,
          sha256: f.sha256,
        })),
      };

      const sdkManifestBuf = Buffer.from(`${JSON.stringify(sdkSummary, null, 2)}\n`, 'utf8');
      const templateEntries = collectDirectoryEntries(
        resolve(repoRoot, 'packages/create-gerry-game/template'),
        'template',
      );
      const schemasEntries = collectDirectoryEntries(
        resolve(repoRoot, 'packages/cli/schemas'),
        'schemas',
      );
      const docsAgentEntries = collectDirectoryEntries(
        resolve(repoRoot, 'docs/agent'),
        'docs/agent',
      );
      const pluginInSdkEntries = pluginRawEntries.map((e) => ({
        path: `plugin/gerry-engine/${e.path}`,
        data: e.data,
      }));
      const llmsEntry = { path: 'llms.txt', data: readFileSync(resolve(repoRoot, 'llms.txt')) };
      const bootstrapCreate = {
        path: 'create-game.mjs',
        data: readFileSync(resolve(repoRoot, 'scripts/sdk-bootstrap/create-game.mjs')),
        mode: 0o755,
      };
      const bootstrapSetup = {
        path: 'setup-offline.mjs',
        data: readFileSync(resolve(repoRoot, 'scripts/sdk-bootstrap/setup-offline.mjs')),
        mode: 0o755,
      };
      const readmeEn = {
        path: 'README.md',
        data: Buffer.from(
          buildSdkReadmeEn({ version, tag, manifest: wasmManifest, bundleSummary: sdkSummary }),
          'utf8',
        ),
      };
      const guideFr = {
        path: 'GUIDE_DEMARRAGE.md',
        data: Buffer.from(
          buildSdkGuideFr({ version, tag, manifest: wasmManifest, bundleSummary: sdkSummary }),
          'utf8',
        ),
      };

      const sdkContentEntries = [
        ...npmPacked.map((p) => ({ path: p.path, data: p.data })),
        ...vendor.runtime.map((v) => ({ path: v.path, data: v.data })),
        ...vendor.toolchain.map((v) => ({ path: v.path, data: v.data })),
        ...vendor.toolchainWin32X64.map((v) => ({ path: v.path, data: v.data })),
        ...wasmEntries.map((w) => ({ path: `wasm/${w.path}`, data: w.data })),
        { path: 'wasm/release-manifest.json', data: wasmManifestBuf },
        ...pluginInSdkEntries,
        ...templateEntries,
        ...schemasEntries,
        ...docsAgentEntries,
        llmsEntry,
        ...noticeEntries,
        readmeEn,
        guideFr,
        bootstrapCreate,
        bootstrapSetup,
        { path: 'bundle-manifest.json', data: sdkManifestBuf },
      ];
      const sdkSums = Buffer.from(buildSha256SumsText(sdkContentEntries), 'utf8');
      const allSdkEntries = [...sdkContentEntries, { path: 'SHA256SUMS.txt', data: sdkSums }];
      assertEntriesClean(allSdkEntries, 'sdk', {
        allowNodeModulesPrefix: 'plugin/gerry-engine/node_modules/meshoptimizer/',
      });

      const zipRes = writeDeterministicZip(
        allSdkEntries,
        resolve(outDir, `gerry-engine-sdk-${tag}.zip`),
      );
      const tgzRes = writeDeterministicTarGz(
        allSdkEntries,
        resolve(outDir, `gerry-engine-sdk-${tag}.tar.gz`),
      );
      producedArchives.push(
        { id: 'sdk-zip', channel: 'sdk-bundle', format: 'zip', name: basename(zipRes.path), ...zipRes },
        { id: 'sdk-tgz', channel: 'sdk-bundle', format: 'tar.gz', name: basename(tgzRes.path), ...tgzRes },
      );
    }

    // Write root release-manifest.json, bundle-manifest.json & SHA256SUMS.txt inside outDir
    const outReleaseManifestPath = resolve(outDir, 'release-manifest.json');
    atomicWriteFile(outReleaseManifestPath, wasmManifestBuf);

    const rootBundleManifest = {
      schemaVersion: 1,
      engine: version,
      tag,
      abiVersion: wasmManifest.abiVersion,
      dspAbiVersion: wasmManifest.dspAbiVersion,
      archives: producedArchives
        .map((a) => ({
          id: a.id,
          channel: a.channel,
          format: a.format,
          name: a.name,
          bytes: a.bytes,
          sha256: a.sha256,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      wasm: wasmManifest.files,
      ...(sdkSummary
        ? {
            sdkInventory: {
              npmPackages: sdkSummary.npmPackages,
              vendorRuntime: sdkSummary.vendorRuntime,
              vendorToolchain: sdkSummary.vendorToolchain,
              vendorToolchainWin32X64: sdkSummary.vendorToolchainWin32X64,
            },
          }
        : {}),
    };
    const rootBundleManifestBuf = Buffer.from(
      `${JSON.stringify(rootBundleManifest, null, 2)}\n`,
      'utf8',
    );
    const outBundleManifestPath = resolve(outDir, 'bundle-manifest.json');
    atomicWriteFile(outBundleManifestPath, rootBundleManifestBuf);

    const sumItems = [
      ...producedArchives.map((a) => ({ path: a.name, sha256: a.sha256 })),
      { path: 'bundle-manifest.json', sha256: sha256Hex(rootBundleManifestBuf) },
      { path: 'release-manifest.json', sha256: sha256Hex(wasmManifestBuf) },
    ].sort((a, b) => a.path.localeCompare(b.path));
    const sumsText = sumItems.map((item) => `${item.sha256}  ${item.path}`).join('\n') + '\n';
    const sumsPath = resolve(outDir, 'SHA256SUMS.txt');
    atomicWriteFile(sumsPath, sumsText);

    return {
      ok: true,
      engine: version,
      tag,
      outDir,
      archives: rootBundleManifest.archives,
      releaseManifestPath: outReleaseManifestPath,
      bundleManifestPath: outBundleManifestPath,
      sha256SumsPath: sumsPath,
    };
  } finally {
    rmSync(stagingRoot, { recursive: true, force: true });
  }
}

export function verifyBundleOutputs({ repoRoot = DEFAULT_REPO_ROOT, outDir = 'release-dist' } = {}) {
  const resolvedOutDir = resolve(repoRoot, outDir);
  const errors = [];
  const sumsPath = resolve(resolvedOutDir, 'SHA256SUMS.txt');
  const manifestPath = resolve(resolvedOutDir, 'bundle-manifest.json');

  if (!existsSync(sumsPath)) {
    return { ok: false, errors: [`Missing '${sumsPath}'`] };
  }
  if (!existsSync(manifestPath)) {
    return { ok: false, errors: [`Missing '${manifestPath}'`] };
  }

  const lines = readFileSync(sumsPath, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  let checked = 0;
  for (const line of lines) {
    const m = /^([0-9a-f]{64})\s{2}(.+)$/.exec(line);
    if (!m) {
      errors.push(`Malformed SHA256SUMS.txt line: '${line}'`);
      continue;
    }
    const [, expectedSha, rel] = m;
    const abs = resolve(resolvedOutDir, rel);
    if (!existsSync(abs)) {
      errors.push(`Missing archive listed in SHA256SUMS.txt: '${rel}'`);
      continue;
    }
    const actualSha = sha256Hex(readFileSync(abs));
    if (actualSha !== expectedSha) {
      errors.push(`SHA-256 mismatch for '${rel}': expected ${expectedSha}, got ${actualSha}`);
    }
    checked++;
  }

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  for (const arch of manifest.archives ?? []) {
    const abs = resolve(resolvedOutDir, arch.name);
    if (!existsSync(abs)) {
      errors.push(`Missing archive '${arch.name}' listed in bundle-manifest.json`);
      continue;
    }
    const buf = readFileSync(abs);
    if (buf.byteLength !== arch.bytes || sha256Hex(buf) !== arch.sha256) {
      errors.push(`Archive metadata mismatch for '${arch.name}' in bundle-manifest.json`);
    }
  }

  for (const name of readdirSync(resolvedOutDir)) {
    if (/^gerry-engine-showcase-web-/i.test(name)) {
      errors.push(`Unexpected demo archive '${name}' present in '${resolvedOutDir}'.`);
    }
  }

  return { ok: errors.length === 0, checked, outDir: resolvedOutDir, errors };
}

export function parseArgs(argv) {
  const opts = {
    root: DEFAULT_REPO_ROOT,
    outDir: 'release-dist',
    wasmDir: 'packages/abi/wasm',
    version: '',
    tag: '',
    only: [],
    check: false,
    json: false,
    help: false,
  };

  let i = argv[0] === '--' ? 1 : 0;
  for (; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') opts.help = true;
    else if (raw === '--check') opts.check = true;
    else if (raw === '--json') opts.json = true;
    else {
      const eqIdx = raw.indexOf('=');
      const flag = eqIdx > 0 && raw.startsWith('--') ? raw.slice(0, eqIdx) : raw;
      const inlineVal = eqIdx > 0 && raw.startsWith('--') ? raw.slice(eqIdx + 1) : undefined;
      const readVal = () => {
        const val = inlineVal !== undefined ? inlineVal : argv[++i];
        if (!val || val.startsWith('-')) throw new Error(`Missing value for ${flag}`);
        return val;
      };
      if (flag === '--root') opts.root = resolve(readVal());
      else if (flag === '--out-dir') opts.outDir = readVal();
      else if (flag === '--wasm-dir') opts.wasmDir = readVal();
      else if (flag === '--version') opts.version = readVal();
      else if (flag === '--tag') opts.tag = readVal();
      else if (flag === '--only') {
        opts.only.push(...readVal().split(',').map((s) => s.trim()).filter(Boolean));
      } else {
        throw new Error(`Unknown argument '${raw}'.`);
      }
    }
  }
  return opts;
}

const isMain =
  Boolean(process.argv[1]) &&
  (process.platform === 'win32'
    ? resolve(process.argv[1]).toLowerCase() === resolve(__filename).toLowerCase()
    : resolve(process.argv[1]) === resolve(__filename));

if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(
        'Usage: node scripts/build-engine-bundle.mjs [--out-dir release-dist] [--version 0.6.6] [--tag v0.6.6] [--only sdk,wasm,plugin,source] [--check] [--json]',
      );
      process.exit(0);
    }
    if (opts.check) {
      const res = verifyBundleOutputs({ repoRoot: opts.root, outDir: opts.outDir });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.ok) {
        console.log(`[build-engine-bundle] OK: verified ${res.checked} entries in '${res.outDir}'.`);
      } else {
        for (const err of res.errors) console.error(`[build-engine-bundle] ERROR: ${err}`);
      }
      process.exit(res.ok ? 0 : 1);
    }
    const result = buildEngineBundles({
      repoRoot: opts.root,
      outDir: opts.outDir,
      wasmDir: opts.wasmDir,
      version: opts.version || undefined,
      tag: opts.tag || undefined,
      only: opts.only.length > 0 ? opts.only : undefined,
    });
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`[build-engine-bundle] Generated ${result.archives.length} archive(s) in '${result.outDir}':`);
      for (const a of result.archives) {
        console.log(`  - ${a.name} (${a.bytes} B, sha256=${a.sha256.slice(0, 12)}...)`);
      }
    }
  } catch (err) {
    console.error(`[build-engine-bundle] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
