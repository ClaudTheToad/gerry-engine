#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { extractWorkspaceRoot, readStdinJson } from './_shared.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = resolve(__dirname, '..');

function isGerryWorkspaceDir(cur) {
  if (existsSync(resolve(cur, 'packages/cli/src/truth-index.mjs'))) return true;
  if (existsSync(resolve(cur, 'gerry.lock.json')) || existsSync(resolve(cur, 'gerry.config.json'))) return true;
  if (existsSync(resolve(cur, 'node_modules/@gerry-engine/cli/src/truth-index.mjs'))) return true;
  if (existsSync(resolve(cur, 'package.json'))) {
    try {
      const pkg = JSON.parse(readFileSync(resolve(cur, 'package.json'), 'utf8'));
      const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.optionalDependencies };
      if (pkg.name === 'gerry-engine-monorepo' || Object.keys(deps).some((k) => k.startsWith('@gerry-engine/'))) {
        return true;
      }
    } catch {
      // ignore invalid package.json
    }
  }
  return false;
}

function findWorkspaceRoot(startDir) {
  const candidates = [];
  let cur = resolve(startDir);
  for (let i = 0; i < 8; i++) {
    if (existsSync(resolve(cur, 'packages/cli/src/truth-index.mjs'))) {
      // Always prefer the monorepo root when inside a workspace package directory
      return cur;
    }
    if (isGerryWorkspaceDir(cur)) {
      candidates.push(cur);
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return candidates[0] ?? null;
}

function countWasmFiles(workspaceRoot) {
  const dirs = [
    resolve(workspaceRoot, 'packages/abi/wasm'),
    resolve(workspaceRoot, 'node_modules/@gerry-engine/abi/wasm'),
    resolve(workspaceRoot, 'public/wasm'),
    resolve(workspaceRoot, 'wasm'),
    resolve(workspaceRoot, '.gerry/wasm'),
    resolve(workspaceRoot, 'assets/wasm'),
  ];
  const appsDir = resolve(workspaceRoot, 'apps');
  if (existsSync(appsDir)) {
    try {
      for (const entry of readdirSync(appsDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          dirs.push(join(appsDir, entry.name, 'public/wasm'));
        }
      }
    } catch {
      // ignore
    }
  }
  let count = 0;
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.wasm')) count++;
      }
    } catch {
      // ignore
    }
  }
  return count;
}

async function runTruthCheck(workspaceRoot) {
  const localTruthMod = resolve(workspaceRoot, 'packages/cli/src/truth-index.mjs');
  if (existsSync(localTruthMod)) {
    const mod = await import(pathToFileURL(localTruthMod).href);
    if (typeof mod.computeTruthManifest === 'function') {
      return await mod.computeTruthManifest({ root: workspaceRoot, fast: true, runCargo: false });
    }
  }

  const nmTruthMod = resolve(workspaceRoot, 'node_modules/@gerry-engine/cli/src/truth-index.mjs');
  if (existsSync(nmTruthMod)) {
    const mod = await import(pathToFileURL(nmTruthMod).href);
    if (typeof mod.computeTruthManifest === 'function') {
      return await mod.computeTruthManifest({ root: workspaceRoot, fast: true, runCargo: false });
    }
  }

  const cliBins = [
    resolve(workspaceRoot, 'packages/cli/bin/gerry.mjs'),
    resolve(workspaceRoot, 'node_modules/@gerry-engine/cli/bin/gerry.mjs'),
  ];
  for (const gerryBin of cliBins) {
    if (!existsSync(gerryBin)) continue;
    const out = execFileSync(
      process.execPath,
      [gerryBin, 'doc', 'truth', '--fast', '--json', '--root', workspaceRoot],
      {
        cwd: workspaceRoot,
        encoding: 'utf8',
        timeout: 8000,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const parsed = JSON.parse(out);
    return parsed.summary ?? parsed;
  }

  // Fallback inside monorepo checkout
  const pluginMonorepoTruth = resolve(__dirname, '../../../packages/cli/src/truth-index.mjs');
  if (existsSync(pluginMonorepoTruth)) {
    const mod = await import(pathToFileURL(pluginMonorepoTruth).href);
    if (typeof mod.computeTruthManifest === 'function') {
      return await mod.computeTruthManifest({ root: workspaceRoot, fast: true, runCargo: false });
    }
  }

  // Standalone plugin fallback when workspace lacks local @gerry-engine/cli
  const hasPluginSchemas = existsSync(resolve(PLUGIN_ROOT, 'schemas/gerry-scene.v1.schema.json'));
  const hasPluginDocs = existsSync(resolve(PLUGIN_ROOT, 'docs/agent/api-cheatsheet.md'));
  return {
    isMonorepo: false,
    sources: {
      wasmFileCount: countWasmFiles(workspaceRoot),
      pluginSchemasPresent: hasPluginSchemas,
      pluginDocsPresent: hasPluginDocs,
    },
    parity: {},
  };
}

function summarizeIssues(truth, workspaceRoot) {
  const issues = [];
  if (!truth) return issues;

  if (truth.parity && typeof truth.parity === 'object') {
    for (const [name, check] of Object.entries(truth.parity)) {
      if (check?.applicable && check.ok === false) {
        const fix = check.fix ? ` (fix: ${check.fix})` : '';
        issues.push(`${name}: ${check.reason || 'drift detected'}${fix}`);
      }
    }
  }

  const wasmCount = truth.sources?.wasmFileCount ?? 0;
  const expectsWasm = Boolean(truth.isMonorepo) || existsSync(resolve(workspaceRoot, 'gerry.lock.json'));
  if (expectsWasm && wasmCount === 0) {
    issues.push('wasm: 0 .wasm binaries found (fix: gerry wasm ensure or pnpm build:wasm)');
  }

  return issues;
}

async function main() {
  try {
    const input = await readStdinJson();
    const candidateDir = extractWorkspaceRoot(input);

    const workspaceRoot = findWorkspaceRoot(candidateDir);
    if (!workspaceRoot) {
      process.stdout.write('{}\n');
      return;
    }

    const truth = await runTruthCheck(workspaceRoot);
    const issues = summarizeIssues(truth, workspaceRoot);
    if (issues.length === 0) {
      process.stdout.write('{}\n');
      return;
    }

    const message = `[gerry-engine] Session truth check: ${issues.join('; ')}`;
    process.stdout.write(
      JSON.stringify({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: message,
            },
          },
        ],
      }) + '\n',
    );
  } catch {
    process.stdout.write('{}\n');
  }
}

await main();
