#!/usr/bin/env node
/**
 * Generates and verifies canonical release size claims between `<!-- claims:start -->` and
 * `<!-- claims:end -->` markers from `release-manifest.json` (and optional `size-report.json`).
 *
 * Usage:
 *   node scripts/gen-claims.mjs --manifest release-dist/release-manifest.json [--sizes size-report.json] [--targets README.md] [--check] [--require-markers] [--allow-wasm-drift] [--dry-run]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = resolve(__filename, '..');
const DEFAULT_REPO_ROOT = resolve(__dirname, '..');

export const CLAIMS_START_MARKER = '<!-- claims:start -->';
export const CLAIMS_END_MARKER = '<!-- claims:end -->';

const WASM_EMBEDDING_PACKAGES = new Set(['`@gerry-engine/audio-host`']);

function parseKb(str) {
  const m = /^(\d+(?:\.\d+)?)\s+KB$/.exec(str);
  return m ? Number(m[1]) : null;
}

function kbWithinDriftTolerance(existingStr, expectedStr) {
  if (existingStr === expectedStr) return true;
  const existingKb = parseKb(existingStr);
  const expectedKb = parseKb(expectedStr);
  if (existingKb === null || expectedKb === null || existingKb <= 0 || expectedKb <= 0) {
    return false;
  }
  const toleranceKb = Math.max(5.0, Math.max(existingKb, expectedKb) * 0.25);
  return Math.abs(existingKb - expectedKb) <= toleranceKb;
}

function parseMarkdownRow(line) {
  if (!line.startsWith('|') || !line.endsWith('|')) return null;
  return line
    .split('|')
    .slice(1, -1)
    .map((cell) => cell.trim());
}

/**
 * Compares existing vs freshly rendered claims blocks while tolerating cross-OS /
 * compiler-induced compressed `.wasm` size deltas (and `@gerry-engine/audio-host`, which
 * embeds the compiled `.wasm` files). Markers, header tag, SHA-256 prefixes, `.wasm` raw
 * sizes from `release-manifest.json`, and all pure-JS package sizes must still match verbatim.
 */
function claimsMatchWithWasmDrift(existingBlock, expectedBlock) {
  const existingLines = existingBlock.replace(/\r\n/g, '\n').split('\n');
  const expectedLines = expectedBlock.replace(/\r\n/g, '\n').split('\n');
  if (existingLines.length !== expectedLines.length) return false;

  for (let i = 0; i < expectedLines.length; i++) {
    const actualLine = existingLines[i];
    const expectedLine = expectedLines[i];
    if (actualLine === expectedLine) continue;

    if (actualLine.startsWith('| :---')) return false;
    const actualCells = parseMarkdownRow(actualLine);
    const expectedCells = parseMarkdownRow(expectedLine);
    if (!actualCells || !expectedCells || actualCells.length !== expectedCells.length) {
      return false;
    }

    if (
      expectedCells.length === 5 &&
      /^`[^`]+\.wasm`$/.test(expectedCells[0]) &&
      actualCells[0] === expectedCells[0] &&
      actualCells[1] === expectedCells[1] &&
      actualCells[4] === expectedCells[4]
    ) {
      if (
        !kbWithinDriftTolerance(actualCells[2], expectedCells[2]) ||
        !kbWithinDriftTolerance(actualCells[3], expectedCells[3])
      ) {
        return false;
      }
      continue;
    }

    if (
      expectedCells.length === 4 &&
      actualCells[0] === expectedCells[0] &&
      WASM_EMBEDDING_PACKAGES.has(expectedCells[0])
    ) {
      if (
        !kbWithinDriftTolerance(actualCells[1], expectedCells[1]) ||
        !kbWithinDriftTolerance(actualCells[2], expectedCells[2]) ||
        !kbWithinDriftTolerance(actualCells[3], expectedCells[3])
      ) {
        return false;
      }
      continue;
    }

    return false;
  }

  return true;
}

function formatKb(bytes) {
  if (!bytes || typeof bytes !== 'number') return '0.0 KB';
  return `${(bytes / 1000).toFixed(1)} KB`;
}

export function renderClaimsMarkdown(manifest, sizeReport = null) {
  const lines = [
    CLAIMS_START_MARKER,
    `<!-- Generated from release-manifest.json (${manifest.tag}) — do not edit by hand -->`,
    '',
    '| Artifact | Raw | Gzip-9 | Brotli-11 | SHA-256 (prefix) |',
    '| :--- | ---: | ---: | ---: | :--- |',
  ];

  for (const file of manifest.files ?? []) {
    const rawStr = formatKb(file.bytes);
    const gzStr = formatKb(file.gzip9Bytes ?? sizeReport?.wasm?.[file.name]?.gzip9 ?? 0);
    const brStr = formatKb(file.brotli11Bytes ?? sizeReport?.wasm?.[file.name]?.brotli11 ?? 0);
    const shaStr = file.sha256 ? `\`${file.sha256.slice(0, 12)}...\`` : '`pending`';
    lines.push(`| \`${file.name}\` | ${rawStr} | ${gzStr} | ${brStr} | ${shaStr} |`);
  }

  if (sizeReport?.packages && Object.keys(sizeReport.packages).length > 0) {
    lines.push('');
    lines.push('| Package (`dist/`) | Raw | Gzip-9 | Brotli-11 |');
    lines.push('| :--- | ---: | ---: | ---: |');
    for (const [pkgName, data] of Object.entries(sizeReport.packages)) {
      lines.push(
        `| \`@gerry-engine/${pkgName}\` | ${formatKb(data.total.raw)} | ${formatKb(data.total.gzip9)} | ${formatKb(data.total.brotli11)} |`,
      );
    }
  }

  lines.push(CLAIMS_END_MARKER);
  return lines.join('\n');
}

export function updateClaimsInContent(content, renderedBlock) {
  const startIdx = content.indexOf(CLAIMS_START_MARKER);
  const endIdx = content.indexOf(CLAIMS_END_MARKER);
  if (startIdx === -1 || endIdx === -1 || endIdx < startIdx) {
    return { found: false, changed: false, updated: content };
  }
  const eol = content.includes('\r\n') ? '\r\n' : '\n';
  const normalizedBlock = renderedBlock.replace(/\n/g, eol);
  const updated =
    content.slice(0, startIdx) + normalizedBlock + content.slice(endIdx + CLAIMS_END_MARKER.length);
  return { found: true, changed: updated !== content, updated };
}

export function runGenClaims({
  repoRoot = DEFAULT_REPO_ROOT,
  manifestPath,
  sizesPath,
  targets = ['README.md'],
  check = false,
  dryRun = false,
  requireMarkers = false,
  allowWasmDrift = false,
} = {}) {
  const resolvedManifest = resolve(repoRoot, manifestPath || 'packages/cli/release-manifest.json');
  if (!existsSync(resolvedManifest)) {
    throw new Error(`Missing release-manifest.json at '${resolvedManifest}'.`);
  }
  const manifest = JSON.parse(readFileSync(resolvedManifest, 'utf8'));
  const sizeReport =
    sizesPath && existsSync(resolve(repoRoot, sizesPath))
      ? JSON.parse(readFileSync(resolve(repoRoot, sizesPath), 'utf8'))
      : null;

  const block = renderClaimsMarkdown(manifest, sizeReport);
  const mismatches = [];
  const updatedFiles = [];
  const driftedFiles = [];

  for (const relTarget of targets) {
    const absTarget = resolve(repoRoot, relTarget);
    if (!existsSync(absTarget)) {
      if (requireMarkers) {
        mismatches.push(`${relTarget}: file missing`);
      }
      continue;
    }
    const raw = readFileSync(absTarget, 'utf8');
    const res = updateClaimsInContent(raw, block);
    if (!res.found) {
      if (requireMarkers) {
        mismatches.push(`${relTarget}: missing ${CLAIMS_START_MARKER}/${CLAIMS_END_MARKER} markers`);
      }
      continue;
    }
    if (res.changed) {
      if (check && allowWasmDrift) {
        const startIdx = raw.indexOf(CLAIMS_START_MARKER);
        const endIdx = raw.indexOf(CLAIMS_END_MARKER);
        const existingBlock = raw.slice(startIdx, endIdx + CLAIMS_END_MARKER.length);
        if (claimsMatchWithWasmDrift(existingBlock, block)) {
          driftedFiles.push(relTarget);
          continue;
        }
      }
      mismatches.push(relTarget);
      if (!check && !dryRun) {
        writeFileSync(absTarget, res.updated, 'utf8');
        updatedFiles.push(relTarget);
      }
    }
  }

  return {
    ok: !check || mismatches.length === 0,
    mismatches,
    updatedFiles,
    driftedFiles,
    block,
  };
}

export function parseArgs(argv) {
  const opts = {
    root: DEFAULT_REPO_ROOT,
    manifest: '',
    sizes: '',
    targets: ['README.md'],
    check: false,
    dryRun: false,
    requireMarkers: false,
    allowWasmDrift: false,
    help: false,
  };
  let i = argv[0] === '--' ? 1 : 0;
  for (; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') opts.help = true;
    else if (raw === '--check') opts.check = true;
    else if (raw === '--dry-run') opts.dryRun = true;
    else if (raw === '--require-markers') opts.requireMarkers = true;
    else if (raw === '--allow-wasm-drift') opts.allowWasmDrift = true;
    else if (raw === '--root' || raw.startsWith('--root=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val) throw new Error('Missing value for --root');
      opts.root = resolve(val);
    } else if (raw === '--manifest' || raw.startsWith('--manifest=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val) throw new Error('Missing value for --manifest');
      opts.manifest = val;
    } else if (raw === '--sizes' || raw.startsWith('--sizes=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val) throw new Error('Missing value for --sizes');
      opts.sizes = val;
    } else if (raw === '--targets' || raw.startsWith('--targets=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val) throw new Error('Missing value for --targets');
      opts.targets = val.split(',').map((s) => s.trim()).filter(Boolean);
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
      console.log(
        'Usage: node scripts/gen-claims.mjs [--manifest <path>] [--sizes <path>] [--targets README.md] [--check] [--require-markers] [--allow-wasm-drift] [--dry-run]',
      );
      process.exit(0);
    }
    const res = runGenClaims({
      repoRoot: opts.root,
      manifestPath: opts.manifest || undefined,
      sizesPath: opts.sizes || undefined,
      targets: opts.targets,
      check: opts.check,
      dryRun: opts.dryRun,
      requireMarkers: opts.requireMarkers,
      allowWasmDrift: opts.allowWasmDrift,
    });
    if (opts.check) {
      if (!res.ok) {
        console.error(`[gen-claims] Out-of-date claims in: ${res.mismatches.join(', ')}`);
        process.exit(1);
      }
      if (res.driftedFiles.length > 0) {
        console.log(
          '[gen-claims] OK: generated claims are up to date (cross-platform .wasm drift within tolerance).',
        );
      } else {
        console.log('[gen-claims] OK: generated claims are up to date.');
      }
    } else if (opts.dryRun) {
      console.log(res.block);
    } else {
      console.log(`[gen-claims] Updated ${res.updatedFiles.length} file(s).`);
    }
  } catch (err) {
    console.error(`[gen-claims] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
