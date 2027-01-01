import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CONTEXT_LIMITS, runGenAgentContext } from '../gen-agent-context.mjs';
import {
  buildPreflightPlan,
  parseGitPorcelainPaths,
  runPreflight,
  scheduleChecksForFiles,
} from '../preflight.mjs';
import { EVAL_TARGET_THRESHOLDS, EVAL_TASKS } from '../eval/run-agent-eval.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('Gerry v0.5.0 Anti-Bloat Agent Context & gen-agent-context.mjs', () => {
  it('enforces line ceilings, zero-timestamp/LF/POSIX hygiene, llms.txt parity, and package.json wiring', () => {
    const check = runGenAgentContext({ repoRoot: REPO_ROOT, check: true });
    expect(check.ok).toBe(true);
    expect(check.errors).toEqual([]);

    for (const [relPath, maxLines] of Object.entries(CONTEXT_LIMITS)) {
      const content = readFileSync(resolve(REPO_ROOT, relPath), 'utf8');
      const lines = content.replace(/\n$/, '').split('\n');
      expect(lines.length).toBeLessThanOrEqual(maxLines);
      expect(content.includes('\r\n')).toBe(false);
      expect(/\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(content)).toBe(false);
      expect(/[A-Za-z]:\\/.test(content)).toBe(false);
    }

    const rootLlms = readFileSync(resolve(REPO_ROOT, 'llms.txt'), 'utf8');
    expect(readFileSync(resolve(REPO_ROOT, 'packages/gameplay/llms.txt'), 'utf8')).toBe(rootLlms);
    expect(readFileSync(resolve(REPO_ROOT, 'packages/cli/llms.txt'), 'utf8')).toBe(rootLlms);

    const rootPkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'package.json'), 'utf8'));
    expect(rootPkg.scripts?.preflight).toBe('node scripts/preflight.mjs');
    expect(rootPkg.scripts?.['gen:schemas']).toBe('node scripts/gen-schemas.mjs');
    expect(rootPkg.scripts?.['gen:agent-context']).toBe('node scripts/gen-agent-context.mjs');

    const cliPkg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'packages/cli/package.json'), 'utf8'));
    const gameplayPkg = JSON.parse(
      readFileSync(resolve(REPO_ROOT, 'packages/gameplay/package.json'), 'utf8'),
    );
    expect(cliPkg.files).toContain('llms.txt');
    expect(gameplayPkg.files).toContain('llms.txt');

    const errorsDoc = readFileSync(resolve(REPO_ROOT, 'docs/agent/errors.md'), 'utf8');
    for (let codeNum = 1; codeNum <= 12; codeNum++) {
      const code = `GE_E${String(codeNum).padStart(3, '0')}`;
      expect(errorsDoc).toContain(code);
    }
    expect(errorsDoc).toContain('GE_SCENE_');
    expect(errorsDoc).toContain('GE_INSPECT_');
    expect(errorsDoc).toContain('GE_SIM_');
    expect(errorsDoc).toContain('GE_SIM_SPATIAL');
    expect(errorsDoc).toContain('GE_COOK_ERROR');
    expect(errorsDoc).toContain('GE_ORACLE_SPAWN_IN_SOLID');
    expect(errorsDoc).not.toContain('`GE_DOCTOR_`');
  }, 20_000);

  it('detects context drift and ceiling violations in --check mode and repairs drift with --write', () => {
    const root = makeTempDir('gerry-context-drift-');
    cpSync(resolve(REPO_ROOT, 'AGENTS.md'), join(root, 'AGENTS.md'));
    cpSync(resolve(REPO_ROOT, 'llms.txt'), join(root, 'llms.txt'));
    cpSync(resolve(REPO_ROOT, 'docs/agent'), join(root, 'docs/agent'), { recursive: true });
    cpSync(resolve(REPO_ROOT, 'packages/gameplay/src'), join(root, 'packages/gameplay/src'), {
      recursive: true,
    });
    cpSync(resolve(REPO_ROOT, 'packages/cli/src'), join(root, 'packages/cli/src'), {
      recursive: true,
    });
    cpSync(
      resolve(REPO_ROOT, 'packages/cli/schemas/gerry-error-graph.v1.json'),
      join(root, 'packages/cli/schemas/gerry-error-graph.v1.json'),
    );
    cpSync(resolve(REPO_ROOT, 'packages/gameplay/llms.txt'), join(root, 'packages/gameplay/llms.txt'));
    cpSync(resolve(REPO_ROOT, 'packages/cli/llms.txt'), join(root, 'packages/cli/llms.txt'));

    const baseline = runGenAgentContext({ repoRoot: root, check: true });
    expect(baseline.ok).toBe(true);

    // 1. Corrupt generated doc & error graph -> --check fails -> --write repairs both
    writeFileSync(join(root, 'docs/agent/api-cheatsheet.md'), '# stale\n', 'utf8');
    writeFileSync(join(root, 'packages/cli/schemas/gerry-error-graph.v1.json'), '{}\n', 'utf8');
    const drifted = runGenAgentContext({ repoRoot: root, check: true });
    expect(drifted.ok).toBe(false);
    expect(drifted.errors.some((e) => e.includes('api-cheatsheet.md'))).toBe(true);
    expect(drifted.errors.some((e) => e.includes('gerry-error-graph.v1.json'))).toBe(true);

    const repaired = runGenAgentContext({ repoRoot: root, check: false });
    expect(repaired.ok).toBe(true);

    // 2. Exceed AGENTS.md 110-line budget -> --check fails
    writeFileSync(
      join(root, 'AGENTS.md'),
      Array.from({ length: 112 }, (_, i) => `- rule ${i}`).join('\n') + '\n',
      'utf8',
    );
    const overBudget = runGenAgentContext({ repoRoot: root, check: true });
    expect(overBudget.ok).toBe(false);
    expect(
      overBudget.errors.some((e) => e.includes('AGENTS.md') && e.includes('exceeding hard ceiling')),
    ).toBe(true);
  }, 20_000);
});

describe('Gerry v0.5.0 Unified Contributor Preflight (scripts/preflight.mjs)', () => {
  it('routes changed files topologically and builds deterministic mode plans', () => {
    expect(scheduleChecksForFiles([], REPO_ROOT)).toEqual([]);

    const abiIds = scheduleChecksForFiles(['crates/gerry-abi/src/game.rs'], REPO_ROOT).map((s) => s.id);
    expect(abiIds).toContain('codegen-abi-check');
    expect(abiIds).toContain('fmt-rust-check');
    expect(abiIds).toContain('lint-rust');
    expect(abiIds).toContain('test-rust');
    expect(abiIds).toContain('gen-schemas-check');

    const simIds = scheduleChecksForFiles(['crates/gerry-sim/src/ai/mod.rs'], REPO_ROOT).map((s) => s.id);
    expect(simIds).toContain('test-rust-dim2');
    expect(simIds).toContain('test-rust-deterministic');
    expect(simIds).not.toContain('codegen-abi-check');

    const cookerIds = scheduleChecksForFiles(['tools/asset-cooker/cli.mjs'], REPO_ROOT).map((s) => s.id);
    expect(cookerIds).toContain('cooker-parity');
    expect(cookerIds).toContain('cook-asset-self-test');
    expect(cookerIds).toContain('vitest-tools');

    const gameplayIds = scheduleChecksForFiles(['packages/gameplay/src/world.ts'], REPO_ROOT).map(
      (s) => s.id,
    );
    expect(gameplayIds).toContain('gen-agent-context-check');
    expect(gameplayIds).toContain('typecheck');
    expect(gameplayIds).toContain('vitest-pkg-gameplay');
    expect(gameplayIds).not.toContain('lint-rust');

    const docsIds = scheduleChecksForFiles(['docs/agent/recipe-3d.md'], REPO_ROOT).map((s) => s.id);
    expect(docsIds).toEqual(['gen-agent-context-check', 'check-names']);

    expect(buildPreflightPlan({ mode: 'fast', repoRoot: REPO_ROOT }).map((s) => s.id)).toEqual([
      'codegen-abi-check',
      'gen-schemas-check',
      'gen-agent-context-check',
      'check-names',
      'typecheck',
      'vitest-unit-parallel',
    ]);
    expect(buildPreflightPlan({ mode: 'e2e', repoRoot: REPO_ROOT }).map((s) => s.id)).toEqual(['e2e-ci']);
    expect(buildPreflightPlan({ mode: 'full', repoRoot: REPO_ROOT }).map((s) => s.id)).toContain(
      'verify-packages-strict',
    );
  });

  it('parses git status porcelain paths cleanly across renames and Windows separators', () => {
    const sample = [
      ' M docs\\agent\\recipe-3d.md',
      'R  old/path.ts -> packages/gameplay/src/new-path.ts',
      '?? "scripts/eval/run-agent-eval.mjs"',
    ].join('\r\n');
    expect(parseGitPorcelainPaths(sample)).toEqual([
      'docs/agent/recipe-3d.md',
      'packages/gameplay/src/new-path.ts',
      'scripts/eval/run-agent-eval.mjs',
    ]);
  });

  it('emits canonical timestamp-free JSON with exact fix hints on failed steps', () => {
    const res = runPreflight(
      { mode: 'fast', repoRoot: REPO_ROOT, timing: false },
      {
        execStep: (step: { id: string }) =>
          step.id === 'typecheck'
            ? { ok: false, exitCode: 2, outputTail: 'TS2322 type mismatch' }
            : { ok: true, exitCode: 0, outputTail: '' },
      },
    );
    expect(res.ok).toBe(false);
    expect(res.diagnostics).toHaveLength(1);
    expect(res.diagnostics[0]?.code).toBe('GE_PREFLIGHT_TYPECHECK');
    expect(res.diagnostics[0]?.hint).toBe('pnpm typecheck');

    const cli = spawnSync(
      process.execPath,
      ['scripts/preflight.mjs', '--changed', '--files', 'docs/agent/recipe-3d.md', '--dry-run', '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false },
    );
    expect(cli.status).toBe(0);
    const parsed = JSON.parse(cli.stdout);
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.command).toBe('preflight');
    expect(parsed.ok).toBe(true);
    expect(parsed.summary.scheduledChecks).toEqual(['gen-agent-context-check', 'check-names']);
    expect(cli.stdout.includes('durationMs')).toBe(false);
  });
});

describe('Gerry v0.6.0 10-Task Empirical Agent Eval Harness (scripts/eval/run-agent-eval.mjs)', () => {
  it('lists 10 canonical tasks and target thresholds cleanly in --list --json', () => {
    const proc = spawnSync(
      process.execPath,
      ['scripts/eval/run-agent-eval.mjs', '--list', '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false },
    );
    expect(proc.status).toBe(0);
    const parsed = JSON.parse(proc.stdout);
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.command).toBe('eval');
    expect(parsed.ok).toBe(true);
    expect(parsed.summary.taskCount).toBe(10);
    expect(parsed.summary.tasks.map((t: { id: string }) => t.id)).toEqual(
      EVAL_TASKS.map((t) => t.id),
    );
    expect(parsed.summary.thresholds).toEqual(EVAL_TARGET_THRESHOLDS);
    expect(proc.stdout.includes('durationMs')).toBe(false);
  });

  it('passes all 10 reference tasks and catches all 10 negative, collateral & counterfactual fixtures in --self-test --json', () => {
    expect(existsSync(resolve(REPO_ROOT, 'packages/abi/wasm/gerry_sim_simd128.wasm'))).toBe(true);
    const proc = spawnSync(
      process.execPath,
      ['scripts/eval/run-agent-eval.mjs', '--self-test', '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false, timeout: 60_000 },
    );
    expect(proc.status).toBe(0);
    const parsed = JSON.parse(proc.stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.summary.passedReferenceCount).toBe(10);
    expect(parsed.summary.rejectedNegativeCount).toBe(10);
    expect(parsed.summary.collateralGuardVerified).toBe(true);
    expect(parsed.summary.counterfactualPass).toBe(true);
    expect(parsed.summary.counterfactualPassCount).toBe(5);
  }, 60_000);
});
