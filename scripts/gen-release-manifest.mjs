#!/usr/bin/env node
/**
 * Generates and verifies deterministic `release-manifest.json` for Gerry Engine.
 *
 * Usage:
 *   node scripts/gen-release-manifest.mjs [--version 0.6.6] [--tag v0.6.6] [--wasm-dir packages/abi/wasm] [--release-dir release-dist] [--out release-dist/release-manifest.json] [--sync-cli] [--check <path>] [--cli]
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_REPO_ROOT = resolve(__dirname, '..');

export const DEFAULT_REPO_SLUG = 'ClaudTheToad/gerry-engine';
export const DEFAULT_SIGNER_WORKFLOW =
  'ClaudTheToad/gerry-engine/.github/workflows/release.yml';

export const CANONICAL_WASM_ARTIFACTS = Object.freeze([
  { role: 'sim-simd128', name: 'gerry_sim_simd128.wasm' },
  { role: 'sim-relaxed', name: 'gerry_sim_relaxed.wasm' },
  { role: 'sim-2d-simd128', name: 'gerry_sim_2d_simd128.wasm' },
  { role: 'sim-2d-relaxed', name: 'gerry_sim_2d_relaxed.wasm' },
  { role: 'audio-dsp', name: 'gerry_audio_dsp.wasm' },
]);

export const OPTIONAL_WASM_ARTIFACTS = Object.freeze([
  { role: 'audio-dsp-lite', name: 'gerry_audio_dsp.lite.wasm', optional: true },
]);

export function measureBuffer(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return {
    bytes: b.byteLength,
    sha256: createHash('sha256').update(b).digest('hex'),
    gzip9Bytes: zlib.gzipSync(b, { level: 9 }).byteLength,
    brotli11Bytes: zlib.brotliCompressSync(b, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
    }).byteLength,
  };
}

export function atomicWriteFile(absPath, content) {
  mkdirSync(dirname(absPath), { recursive: true });
  const tmpPath = resolve(
    dirname(absPath),
    `.${basename(absPath)}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  writeFileSync(tmpPath, content, 'utf8');
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      renameSync(tmpPath, absPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = err && typeof err === 'object' ? err.code : '';
      if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')) {
        const until = Date.now() + 25 * (attempt + 1);
        while (Date.now() < until) {
          // Windows indexer/AV retry backoff
        }
        continue;
      }
      break;
    }
  }
  try {
    unlinkSync(tmpPath);
  } catch {
    // ignore cleanup error
  }
  throw lastErr;
}

export function readWorkspaceVersionAndAbi(repoRoot) {
  const cargoTomlPath = resolve(repoRoot, 'Cargo.toml');
  let engine = '0.6.6';
  if (existsSync(cargoTomlPath)) {
    const cargo = readFileSync(cargoTomlPath, 'utf8');
    const match = /\[workspace\.package\][\s\S]*?^\s*version\s*=\s*"([^"]+)"/m.exec(cargo);
    if (match) engine = match[1];
  }

  let abiVersion = '0x00040000';
  let dspAbiVersion = '0x00040000';
  const abiTsPath = resolve(repoRoot, 'packages/abi/src/index.ts');
  if (existsSync(abiTsPath)) {
    const abiTs = readFileSync(abiTsPath, 'utf8');
    const gerryMatch = /export const GERRY_ABI_VERSION = (0x[0-9a-fA-F]+)/.exec(abiTs);
    const dspMatch = /export const DSP_ABI_VERSION = (0x[0-9a-fA-F]+)/.exec(abiTs);
    if (gerryMatch) abiVersion = gerryMatch[1].toLowerCase();
    if (dspMatch) dspAbiVersion = dspMatch[1].toLowerCase();
  }
  const genConstsPath = resolve(repoRoot, 'packages/cli/src/abi-constants.generated.mjs');
  if (existsSync(genConstsPath)) {
    const genSrc = readFileSync(genConstsPath, 'utf8');
    const simM = /GERRY_ABI_VERSION\s*=\s*(0x[0-9a-fA-F_]+)/.exec(genSrc);
    const dspM = /DSP_ABI_VERSION\s*=\s*(0x[0-9a-fA-F_]+)/.exec(genSrc);
    if (simM) abiVersion = `0x${parseInt(simM[1].replace(/_/g, ''), 16).toString(16).padStart(8, '0')}`;
    if (dspM) dspAbiVersion = `0x${parseInt(dspM[1].replace(/_/g, ''), 16).toString(16).padStart(8, '0')}`;
  }

  return { engine, abiVersion, dspAbiVersion };
}

export function buildReleaseManifest({
  repoRoot = DEFAULT_REPO_ROOT,
  version,
  tag,
  wasmDir,
  releaseDir,
  repo = DEFAULT_REPO_SLUG,
  signerWorkflow = DEFAULT_SIGNER_WORKFLOW,
  allowMissingWasm = false,
  includeDim2 = true,
  includeOptional = true,
} = {}) {
  const meta = readWorkspaceVersionAndAbi(repoRoot);
  const rawVer = (version || meta.engine).replace(/^v/, '');
  const resolvedTag = tag || (version?.startsWith('v') ? version : `v${rawVer}`);
  const effectiveEngine = rawVer.split('-')[0] || meta.engine;
  const resolvedWasmDir = resolve(repoRoot, wasmDir || releaseDir || 'packages/abi/wasm');
  const resolvedReleaseDir = releaseDir ? resolve(repoRoot, releaseDir) : resolvedWasmDir;

  const artifacts = includeDim2
    ? CANONICAL_WASM_ARTIFACTS
    : CANONICAL_WASM_ARTIFACTS.filter(
        (spec) => spec.role !== 'sim-2d-simd128' && spec.role !== 'sim-2d-relaxed',
      );

  const files = [];
  for (const spec of artifacts) {
    const filePath = resolve(resolvedWasmDir, spec.name);
    if (!existsSync(filePath)) {
      if (!allowMissingWasm) {
        throw new Error(`Missing Wasm binary '${spec.name}' at '${filePath}'.`);
      }
      files.push({
        role: spec.role,
        name: spec.name,
        sha256: null,
        bytes: 0,
        gzip9Bytes: 0,
        brotli11Bytes: 0,
      });
      continue;
    }
    const stats = measureBuffer(readFileSync(filePath));
    files.push({
      role: spec.role,
      name: spec.name,
      ...stats,
    });
  }

  if (includeOptional) {
    for (const spec of OPTIONAL_WASM_ARTIFACTS) {
      const filePath = resolve(resolvedWasmDir, spec.name);
      if (!existsSync(filePath)) {
        continue;
      }
      const stats = measureBuffer(readFileSync(filePath));
      files.push({
        role: spec.role,
        name: spec.name,
        optional: true,
        ...stats,
      });
    }
  }

  const tarballNames = [
    { role: 'wasm-bundle', name: `gerry-engine-wasm-${resolvedTag}.tar.gz` },
    { role: 'sandbox-bundle', name: `gerry-engine-sandbox-${resolvedTag}.tar.gz` },
    { role: 'template-bundle', name: `gerry-engine-template-${resolvedTag}.tar.gz` },
    { role: 'plugin-bundle', name: `gerry-engine-plugin-${resolvedTag}.tar.gz` },
  ];
  const tarballs = [];
  for (const tb of tarballNames) {
    const tbPath = resolve(resolvedReleaseDir, tb.name);
    if (!existsSync(tbPath)) continue;
    const buf = readFileSync(tbPath);
    tarballs.push({
      role: tb.role,
      name: tb.name,
      bytes: buf.byteLength,
      sha256: createHash('sha256').update(buf).digest('hex'),
    });
  }

  return {
    schemaVersion: 1,
    engine: effectiveEngine,
    tag: resolvedTag,
    repo,
    signerWorkflow,
    abiVersion: meta.abiVersion,
    dspAbiVersion: meta.dspAbiVersion,
    attestationBundle: 'attestation.sigstore.json',
    files,
    tarballs,
  };
}

function readOptVal(argv, index, flag, inlineValue) {
  const val = inlineValue !== undefined ? inlineValue : argv[index + 1];
  if (val === undefined || val === '' || val.startsWith('-')) {
    throw new Error(`Missing value for ${flag}`);
  }
  return { val, consumedNext: inlineValue === undefined };
}

export function buildCliReleaseManifest(manifest) {
  return {
    schemaVersion: manifest.schemaVersion,
    engine: manifest.engine,
    tag: manifest.tag,
    repo: manifest.repo,
    signerWorkflow: manifest.signerWorkflow,
    abiVersion: manifest.abiVersion,
    dspAbiVersion: manifest.dspAbiVersion,
    attestationBundle: manifest.attestationBundle,
    files: (manifest.files ?? []).map((f) => ({
      role: f.role,
      name: f.name,
      sha256: f.sha256,
      bytes: f.bytes,
      ...(f.optional === true ? { optional: true } : {}),
    })),
  };
}

export function isCliReleaseManifestPath(targetPath) {
  const posix = String(targetPath ?? '').replace(/\\/g, '/');
  return (
    posix === 'packages/cli/release-manifest.json' ||
    posix === 'packages/create-gerry-game/release-manifest.json' ||
    posix === 'plugins/gerry-engine/release-manifest.json' ||
    posix.endsWith('/packages/cli/release-manifest.json') ||
    posix.endsWith('/packages/create-gerry-game/release-manifest.json') ||
    posix.endsWith('/plugins/gerry-engine/release-manifest.json')
  );
}

export function parseArgs(argv) {
  const opts = {
    root: DEFAULT_REPO_ROOT,
    version: '',
    tag: '',
    wasmDir: '',
    releaseDir: '',
    out: '',
    check: '',
    cli: false,
    syncCli: false,
    allowMissingWasm: false,
    help: false,
  };

  let i = argv[0] === '--' ? 1 : 0;
  for (; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
      continue;
    }
    if (raw === '--cli' || raw === '--check-cli') {
      opts.cli = true;
      continue;
    }
    if (raw === '--sync-cli') {
      opts.syncCli = true;
      continue;
    }
    if (raw === '--allow-missing-wasm') {
      opts.allowMissingWasm = true;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const inlineValue = eqIdx > 0 ? raw.slice(eqIdx + 1) : undefined;
    const assign = (key) => {
      const { val, consumedNext } = readOptVal(argv, i, flag, inlineValue);
      opts[key] = val;
      if (consumedNext) i++;
    };

    if (flag === '--root') assign('root');
    else if (flag === '--version') assign('version');
    else if (flag === '--tag') assign('tag');
    else if (flag === '--wasm-dir') assign('wasmDir');
    else if (flag === '--release-dir') assign('releaseDir');
    else if (flag === '--out') assign('out');
    else if (flag === '--check') assign('check');
    else throw new Error(`Unknown argument '${raw}'.`);
  }
  return opts;
}

export function runGenReleaseManifest(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(
      'Usage: node scripts/gen-release-manifest.mjs [--version 0.6.6] [--tag v0.6.6] [--wasm-dir <dir>] [--release-dir <dir>] [--out <path>] [--sync-cli] [--check <path>] [--cli]',
    );
    return 0;
  }

  const repoRoot = resolve(opts.root);
  const manifest = buildReleaseManifest({
    repoRoot,
    version: opts.version || undefined,
    tag: opts.tag || undefined,
    wasmDir: opts.wasmDir || undefined,
    releaseDir: opts.releaseDir || undefined,
    allowMissingWasm: opts.allowMissingWasm,
  });
  const serialized = `${JSON.stringify(manifest, null, 2)}\n`;

  if (opts.check) {
    const checkPath = resolve(repoRoot, opts.check);
    if (!existsSync(checkPath)) {
      console.error(`[gen-release-manifest] Missing manifest at '${checkPath}'.`);
      return 1;
    }
    const actual = readFileSync(checkPath, 'utf8').replace(/\r\n/g, '\n');
    const checkAsCli =
      opts.cli || isCliReleaseManifestPath(opts.check) || isCliReleaseManifestPath(checkPath);
    const expectedSerialized = checkAsCli
      ? `${JSON.stringify(buildCliReleaseManifest(manifest), null, 2)}\n`
      : serialized;
    if (actual !== expectedSerialized) {
      console.error(`[gen-release-manifest] Manifest drift detected at '${checkPath}'.`);
      return 1;
    }
    console.log(`[gen-release-manifest] OK: '${checkPath}' matches generated manifest.`);
    return 0;
  }

  if (opts.out) {
    const outPath = resolve(repoRoot, opts.out);
    atomicWriteFile(outPath, serialized);
    console.log(`[gen-release-manifest] Wrote '${outPath}'.`);
  } else if (!opts.syncCli) {
    process.stdout.write(serialized);
  }

  if (opts.syncCli) {
    const cliManifest = buildCliReleaseManifest(manifest);
    const cliText = `${JSON.stringify(cliManifest, null, 2)}\n`;
    for (const rel of [
      'packages/cli/release-manifest.json',
      'packages/create-gerry-game/release-manifest.json',
      'plugins/gerry-engine/release-manifest.json',
    ]) {
      const target = resolve(repoRoot, rel);
      if (existsSync(dirname(target))) {
        atomicWriteFile(target, cliText);
        console.log(`[gen-release-manifest] Synced '${target}'.`);
      }
    }
  }
  return 0;
}

const isMain =
  Boolean(process.argv[1]) &&
  (process.platform === 'win32'
    ? resolve(process.argv[1]).toLowerCase() === resolve(__filename).toLowerCase()
    : resolve(process.argv[1]) === resolve(__filename));

if (isMain) {
  try {
    process.exit(runGenReleaseManifest(process.argv.slice(2)));
  } catch (err) {
    console.error(`[gen-release-manifest] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
