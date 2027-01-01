import { spawnSync } from 'node:child_process';
import {
  cpSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildErrorGraph,
  ERROR_GRAPH_DOMAINS,
  ERROR_GRAPH_REL_PATH,
  runGenErrorGraph,
  serializeCanonicalJson,
} from '../gen-error-graph.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function collectStringLiteralCodes(dir: string, ext: string): string[] {
  const found = new Set<string>();
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(ext)) continue;
    const text = readFileSync(join(dir, file), 'utf8');
    for (const m of text.matchAll(/(['"])(GE_[A-Z0-9_]+)\1/g)) {
      const idx = m.index ?? 0;
      const before = text.slice(Math.max(0, idx - 20), idx);
      if (/\.startsWith\s*\(\s*$/.test(before)) continue;
      found.add(m[2]!);
    }
  }
  return [...found].sort();
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Gerry Engine Canonical Error Graph (scripts/gen-error-graph.mjs)', () => {
  it('verifies packages/cli/schemas/gerry-error-graph.v1.json parity, hygiene, and canonical key ordering', () => {
    const res = runGenErrorGraph({ repoRoot: REPO_ROOT, check: true });
    expect(res.ok).toBe(true);
    expect(res.errors).toEqual([]);

    const graphPath = resolve(REPO_ROOT, ERROR_GRAPH_REL_PATH);
    const raw = readFileSync(graphPath, 'utf8');
    expect(raw.includes('\r\n')).toBe(false);
    expect(/\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(raw)).toBe(false);
    expect(/\b(?:Generated at|Last updated)\b/i.test(raw)).toBe(false);
    expect(/[A-Za-z]:\\/.test(raw)).toBe(false);

    const parsed = JSON.parse(raw);
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.schema).toBe('gerry.error-graph/1');
    expect(parsed.domains).toEqual([...ERROR_GRAPH_DOMAINS]);
    expect(parsed.nodeCount).toBe(parsed.nodes.length);
    expect(raw).toBe(serializeCanonicalJson(parsed));

    let domainTotal = 0;
    for (const d of ERROR_GRAPH_DOMAINS) {
      expect(parsed.domainCounts[d]).toBeGreaterThan(0);
      domainTotal += parsed.domainCounts[d];
    }
    expect(domainTotal).toBe(parsed.nodeCount);
  });

  it('guarantees 100% completeness across all 6 domains with zero orphan GE_* codes or GE_DOCTOR_ artifacts', () => {
    const graphPath = resolve(REPO_ROOT, ERROR_GRAPH_REL_PATH);
    const parsed = JSON.parse(readFileSync(graphPath, 'utf8'));
    const byCode = new Map<string, Record<string, unknown>>(
      parsed.nodes.map((n: Record<string, unknown>) => [String(n.code), n]),
    );

    // Zero GE_DOCTOR_ or GE_SIM_SPATIAL_ scraping artifacts
    expect(byCode.has('GE_DOCTOR_')).toBe(false);
    expect(byCode.has('GE_SIM_SPATIAL_')).toBe(false);
    const errorsDoc = readFileSync(resolve(REPO_ROOT, 'docs/agent/errors.md'), 'utf8');
    expect(errorsDoc).not.toContain('`GE_DOCTOR_`');
    expect(errorsDoc).not.toContain('`GE_SIM_SPATIAL_`');

    // 1. Zero orphan GE_* codes in packages/gameplay/src/*.ts
    const gameplayLiterals = collectStringLiteralCodes(resolve(REPO_ROOT, 'packages/gameplay/src'), '.ts');
    for (const code of gameplayLiterals) {
      expect(byCode.has(code), `Orphan gameplay code '${code}'`).toBe(true);
    }
    for (let i = 1; i <= 12; i++) {
      expect(byCode.has(`GE_E${String(i).padStart(3, '0')}`)).toBe(true);
    }

    // 2. Zero orphan GE_* codes in packages/cli/src/*.mjs
    const cliLiterals = collectStringLiteralCodes(resolve(REPO_ROOT, 'packages/cli/src'), '.mjs');
    for (const code of cliLiterals) {
      expect(byCode.has(code), `Orphan CLI code '${code}'`).toBe(true);
    }
    for (const requiredCli of [
      'GE_SIM_SPATIAL',
      'GE_COOK_ERROR',
      'GE_COOK_WARN',
      'GE_COOK_SPAWN_ERROR',
      'GE_DOCTOR_NODE_VERSION',
      'GE_DOCTOR_BUNDLE_ENTRY_SIZE',
      'GE_DOCTOR_BUNDLE_NO_THREE',
      'GE_DOCTOR_ABI_VERSION',
      'GE_WASM_INTEGRITY',
      'GE_WASM_OFFLINE',
      'GE_ROOT_TRAVERSAL',
    ]) {
      expect(byCode.has(requiredCli), `Missing CLI code '${requiredCli}'`).toBe(true);
    }

    // 3. All 7 SpatialOracle categories + corresponding GE_SIM_SPATIAL_*
    const oracleCats = [
      'SPAWN_ON_NAV_WALL',
      'SPAWN_IN_SOLID',
      'SPAWN_IN_VOID',
      'NAV_DISCONNECTED',
      'SETTLE_DRIFT',
      'PENETRATION',
      'RAYCAST_SELF_HIT',
    ];
    for (const cat of oracleCats) {
      expect(byCode.has(`GE_ORACLE_${cat}`)).toBe(true);
      expect(byCode.has(`GE_SIM_SPATIAL_${cat}`)).toBe(true);
    }

    // 4. Preflight & Eval codes
    expect(byCode.has('GE_PREFLIGHT_ARGS')).toBe(true);
    expect(byCode.has('GE_PREFLIGHT_TYPECHECK')).toBe(true);
    expect(byCode.has('GE_PREFLIGHT_GEN_AGENT_CONTEXT_CHECK')).toBe(true);
    expect(byCode.has('GE_EVAL_ARGS')).toBe(true);
    expect(byCode.has('GE_EVAL_T1_EAGER_IMPORT')).toBe(true);
    expect(byCode.has('GE_EVAL_T5_PS51_CHAINING')).toBe(true);

    // 5. Runtime / Wasm / GPU / Audio faults
    for (const rtCode of [
      'GE_RUNTIME_COOP_COEP',
      'GE_RUNTIME_MODE_A_BUDGET',
      'GE_RUNTIME_EAGER_THREE',
      'GE_RUNTIME_WEBGPU_DEVICE_LOST',
      'GE_RUNTIME_SHADER_ERROR',
      'GE_RUNTIME_AUDIO_SUSPENDED',
      'GE_RUNTIME_AUDIO_SILENT_FALLBACK',
      'GE_WASM_AIWORLD_CAP',
      'GE_WASM_RELAXED_SIMD',
    ]) {
      expect(byCode.has(rtCode), `Missing runtime/wasm code '${rtCode}'`).toBe(true);
    }

    // 6. Cross-platform shell/harness traps
    expect(byCode.has('GE_ENV_PS51_CHAINING')).toBe(true);
    expect(byCode.has('GE_ENV_PNPM_DOUBLE_DASH')).toBe(true);

    // Validate every gerry.error-node/1 schema field and specific non-generic remedies
    for (const node of parsed.nodes) {
      expect(node.schema).toBe('gerry.error-node/1');
      expect(typeof node.code).toBe('string');
      expect(String(node.code).endsWith('_')).toBe(false);
      expect(ERROR_GRAPH_DOMAINS).toContain(node.domain);
      expect(typeof node.severity).toBe('string');
      expect(node.severity.length).toBeGreaterThan(0);
      expect(typeof node.phase).toBe('string');
      expect(node.phase.length).toBeGreaterThan(0);
      expect(typeof node.source).toBe('string');
      expect(node.source.length).toBeGreaterThan(0);
      expect(typeof node.invariantViolated).toBe('string');
      expect(node.invariantViolated.length).toBeGreaterThan(10);
      expect(typeof node.canonicalCause).toBe('string');
      expect(node.canonicalCause.length).toBeGreaterThan(5);
      expect(typeof node.minimalRepro).toBe('string');
      expect(node.minimalRepro.length).toBeGreaterThan(3);
      expect(Array.isArray(node.fixRecipe)).toBe(true);
      expect(node.fixRecipe.length).toBeGreaterThan(0);
      expect(typeof node.verifyCmd).toBe('string');
      expect(node.verifyCmd.length).toBeGreaterThan(3);
      expect(Array.isArray(node.relatedCodes)).toBe(true);
      for (const rel of node.relatedCodes) {
        expect(byCode.has(rel), `Unknown relatedCode '${rel}' on '${node.code}'`).toBe(true);
      }
      expect(Array.isArray(node.schemaPointers)).toBe(true);
      expect(node.fixRecipe.join(' ')).not.toContain('Fix referenced field/cross-reference');
      expect(node.fixRecipe.join(' ')).not.toContain('Conform JSON at reported pointer');
    }
  });

  it('detects drift in --check, repairs with --write, and rejects orphan codes', () => {
    const root = makeTempDir('gerry-error-graph-');
    cpSync(resolve(REPO_ROOT, 'packages/gameplay/src'), join(root, 'packages/gameplay/src'), {
      recursive: true,
    });
    cpSync(resolve(REPO_ROOT, 'packages/cli/src'), join(root, 'packages/cli/src'), {
      recursive: true,
    });
    cpSync(
      resolve(REPO_ROOT, ERROR_GRAPH_REL_PATH),
      join(root, ERROR_GRAPH_REL_PATH),
    );

    const checkOk = spawnSync(
      process.execPath,
      ['scripts/gen-error-graph.mjs', '--check', '--root', root],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false },
    );
    expect(checkOk.status).toBe(0);

    // Corrupt generated graph -> --check fails -> --write repairs
    writeFileSync(join(root, ERROR_GRAPH_REL_PATH), '{"schemaVersion":1}\n', 'utf8');
    const checkDrift = runGenErrorGraph({ repoRoot: root, check: true });
    expect(checkDrift.ok).toBe(false);

    const writeRepair = runGenErrorGraph({ repoRoot: root, check: false });
    expect(writeRepair.ok).toBe(true);

    // Inject an unextracted orphan code into CLI source -> buildErrorGraph throws
    writeFileSync(
      join(root, 'packages/cli/src/orphan-test.mjs'),
      "export const ORPHAN = 'GE_ORPHAN_UNREGISTERED_TEST';\n",
      'utf8',
    );
    expect(() => buildErrorGraph(root)).toThrow(/GE_ORPHAN_UNREGISTERED_TEST/);
  });
});
