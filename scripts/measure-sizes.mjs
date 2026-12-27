#!/usr/bin/env node
/**
 * Measures raw, gzip-9, and brotli-11 byte footprints for Wasm binaries, built package `dist/`
 * bundles, and optional app production bundles (`apps/sandbox/dist`).
 *
 * Usage:
 *   node scripts/measure-sizes.mjs [--wasm-dir release-dist] [--out size-report.json] [--json]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_REPO_ROOT = resolve(__dirname, '..');

export function measureBytes(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  return {
    raw: b.byteLength,
    gzip9: zlib.gzipSync(b, { level: 9 }).byteLength,
    brotli11: zlib.brotliCompressSync(b, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
    }).byteLength,
  };
}

function collectFilesRecursive(dir, root = dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(abs, root, acc);
    } else if (entry.isFile()) {
      acc.push({
        rel: relative(root, abs).replace(/\\/g, '/'),
        abs,
      });
    }
  }
  return acc.sort((a, b) => a.rel.localeCompare(b.rel));
}

export function measureRepositorySizes({
  repoRoot = DEFAULT_REPO_ROOT,
  wasmDir,
} = {}) {
  const resolvedWasmDir = resolve(repoRoot, wasmDir || 'packages/abi/wasm');
  const wasm = {};
  if (existsSync(resolvedWasmDir)) {
    for (const file of readdirSync(resolvedWasmDir).filter((n) => n.endsWith('.wasm')).sort()) {
      wasm[file] = measureBytes(readFileSync(resolve(resolvedWasmDir, file)));
    }
  }

  const packages = {};
  const packagesRoot = resolve(repoRoot, 'packages');
  if (existsSync(packagesRoot)) {
    for (const entry of readdirSync(packagesRoot, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    )) {
      if (!entry.isDirectory()) continue;
      const distDir = resolve(packagesRoot, entry.name, 'dist');
      if (!existsSync(distDir)) continue;
      const files = collectFilesRecursive(distDir).filter(
        (f) => f.rel.endsWith('.js') || f.rel.endsWith('.mjs') || f.rel.endsWith('.wasm'),
      );
      if (files.length === 0) continue;
      let raw = 0;
      let gzip9 = 0;
      let brotli11 = 0;
      const perFile = {};
      for (const f of files) {
        const s = measureBytes(readFileSync(f.abs));
        perFile[f.rel] = s;
        raw += s.raw;
        gzip9 += s.gzip9;
        brotli11 += s.brotli11;
      }
      packages[entry.name] = {
        total: { raw, gzip9, brotli11 },
        files: perFile,
      };
    }
  }

  const sandboxDistAssets = resolve(repoRoot, 'apps/sandbox/dist/assets');
  const sandbox = {};
  if (existsSync(sandboxDistAssets)) {
    for (const entry of readdirSync(sandboxDistAssets).sort()) {
      if (entry.startsWith('index-') && entry.endsWith('.js')) {
        sandbox[entry] = measureBytes(readFileSync(resolve(sandboxDistAssets, entry)));
      }
    }
  }

  return {
    schemaVersion: 1,
    wasmDir: resolvedWasmDir,
    wasm,
    packages,
    sandbox,
  };
}

export function parseArgs(argv) {
  const opts = {
    root: DEFAULT_REPO_ROOT,
    wasmDir: '',
    out: '',
    json: false,
    help: false,
  };
  let i = argv[0] === '--' ? 1 : 0;
  for (; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') opts.help = true;
    else if (raw === '--json') opts.json = true;
    else if (raw === '--root' || raw.startsWith('--root=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val) throw new Error('Missing value for --root');
      opts.root = resolve(val);
    } else if (raw === '--wasm-dir' || raw.startsWith('--wasm-dir=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val) throw new Error('Missing value for --wasm-dir');
      opts.wasmDir = val;
    } else if (raw === '--out' || raw.startsWith('--out=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val) throw new Error('Missing value for --out');
      opts.out = val;
    } else {
      throw new Error(`Unknown argument '${raw}'.`);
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
      console.log('Usage: node scripts/measure-sizes.mjs [--wasm-dir <dir>] [--out <file>] [--json]');
      process.exit(0);
    }
    const report = measureRepositorySizes({
      repoRoot: opts.root,
      wasmDir: opts.wasmDir || undefined,
    });
    const text = `${JSON.stringify(report, null, 2)}\n`;
    if (opts.out) {
      const outPath = resolve(opts.root, opts.out);
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, text, 'utf8');
    }
    if (opts.json || !opts.out) {
      process.stdout.write(text);
    }
  } catch (err) {
    console.error(`[measure-sizes] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
