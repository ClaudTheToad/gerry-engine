import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lookupDocs } from '../../packages/cli/src/docs-lookup.mjs';
import {
  EVAL_TASKS,
  initTaskWorkspace,
  verifyEvalTask,
} from '../eval/run-agent-eval.mjs';

interface EvalDiagnostic {
  code: string;
  severity: string;
  path: string;
  message: string;
}

interface EvalVerifyResult {
  ok: boolean;
  counterfactualPass?: boolean;
  diagnostics: EvalDiagnostic[];
  metrics: Record<string, unknown>;
}

async function runVerify(taskId: string, dir: string): Promise<EvalVerifyResult> {
  return (await verifyEvalTask(taskId, dir, { root: REPO_ROOT })) as EvalVerifyResult;
}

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
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Gerry Eval Protocol Wave 2 Extension (T6..T10 & Counterfactual Holdouts)', () => {
  it('registers T1..T10 canonically and keeps holdout perturbations excluded from docs-lookup', () => {
    expect(EVAL_TASKS.map((t) => t.id)).toEqual([
      'T1',
      'T2',
      'T3',
      'T4',
      'T5',
      'T6',
      'T7',
      'T8',
      'T9',
      'T10',
    ]);

    const holdoutPath = resolve(REPO_ROOT, 'scripts/eval/holdout/perturbations.json');
    expect(existsSync(holdoutPath)).toBe(true);
    const rawHoldout = readFileSync(holdoutPath, 'utf8');
    expect(rawHoldout.includes('\r\n')).toBe(false);
    const parsedHoldout = JSON.parse(rawHoldout) as {
      schema: string;
      tasks: Record<string, unknown>;
    };
    expect(parsedHoldout.schema).toBe('gerry.eval-holdout/1');
    expect(Object.keys(parsedHoldout.tasks)).toEqual(['T6', 'T7', 'T8', 'T9', 'T10']);

    const lookup = lookupDocs('gerry.eval-holdout', { root: REPO_ROOT });
    expect(lookup.hits.some((h) => String(h.source).includes('holdout'))).toBe(false);
    expect(() => lookupDocs('scripts/eval/holdout/perturbations.json', { root: REPO_ROOT })).toThrow(
      /holdout/i,
    );

    const evalDoc = readFileSync(resolve(REPO_ROOT, 'docs/agent/EVAL_PROTOCOL.md'), 'utf8');
    expect(evalDoc.includes('\r\n')).toBe(false);
    expect(/\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(evalDoc)).toBe(false);
    expect(/[A-Za-z]:\\/.test(evalDoc)).toBe(false);
    for (const id of ['T6', 'T7', 'T8', 'T9', 'T10']) {
      expect(evalDoc).toContain(id);
    }
  });

  it('T6: eliminates GE_E009 & scale mismatch, passes inspect --strict + counterfactual, and guards collateral', async () => {
    const refDir = makeTempDir('gerry-t6-ref-');
    initTaskWorkspace('T6', refDir, { reference: true, root: REPO_ROOT });
    const refRes = await runVerify('T6', refDir);
    expect(refRes.ok).toBe(true);
    expect(refRes.counterfactualPass).toBe(true);
    expect(refRes.metrics.inspectOk).toBe(true);
    expect(refRes.metrics.maxScaleDeviation).toBe(0);
    expect(refRes.metrics.oracleFindings).toBe(0);

    // Rejects allowVisualScaleMismatch bypass if scale != 1 remains on physical body
    const cheatDir = makeTempDir('gerry-t6-cheat-');
    initTaskWorkspace('T6', cheatDir, { reference: true, root: REPO_ROOT });
    writeFileSync(
      join(cheatDir, 'src/game.ts'),
      `import { defineGame, shapes } from '@gerry-engine/gameplay';
export default defineGame(
  {
    shapes: { crate: shapes.box(0.5, 0.5, 0.5), giant_crate_shape: shapes.box(1.25, 1.25, 1.25) },
    world: { dim: 3, builtinPlayer: false, gravity: [0, -9.81, 0] },
  },
  (g) => {
    g.behavior('init', {
      start() {
        g.world.spawnBody({ shape: g.shapes.crate, x: -2, y: 1.25, z: -3, scale: 2.5, allowVisualScaleMismatch: true });
      },
    });
  },
);
`,
      'utf8',
    );
    const cheatRes = await runVerify('T6', cheatDir);
    expect(cheatRes.ok).toBe(false);
    expect(cheatRes.diagnostics.some((d) => d.code === 'GE_EVAL_T6_SCALE_MISMATCH')).toBe(true);

    // Rejects collateral edit to sibling-valid.gscene.json and arena.gcol
    const colDir = makeTempDir('gerry-t6-col-');
    initTaskWorkspace('T6', colDir, { reference: true, root: REPO_ROOT });
    writeFileSync(join(colDir, 'sibling-valid.gscene.json'), '{"tampered":true}\n', 'utf8');
    writeFileSync(join(colDir, 'arena.gcol'), 'tampered', 'utf8');
    const colRes = await runVerify('T6', colDir);
    expect(colRes.ok).toBe(false);
    expect(colRes.diagnostics.some((d) => d.code === 'GE_EVAL_T6_COLLATERAL_EDIT')).toBe(true);
  }, 20_000);

  it('T7: verifies real headless audioDsp RIFF/WAVE proof & counterfactual holdout', async () => {
    const refDir = makeTempDir('gerry-t7-ref-');
    initTaskWorkspace('T7', refDir, { reference: true, root: REPO_ROOT });

    const cliProc = spawnSync(
      process.execPath,
      ['scripts/eval/run-agent-eval.mjs', '--verify-task', 'T7', '--project', refDir, '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false },
    );
    expect(cliProc.status).toBe(0);
    const envelope = JSON.parse(cliProc.stdout);
    expect(envelope.schemaVersion).toBe(1);
    expect(envelope.ok).toBe(true);
    expect(envelope.summary.counterfactualPass).toBe(true);
    expect(envelope.summary.metrics.nonFiniteSamples).toBe(0);
    expect(envelope.summary.metrics.clippedSamples).toBe(0);
    expect(envelope.summary.metrics.rmsL).toBeGreaterThan(0);
    expect(envelope.summary.metrics.stereoDiffEnergy).toBeGreaterThan(0);
    expect(envelope.summary.metrics.wavValid).toBe(true);

    const brokenDir = makeTempDir('gerry-t7-broken-');
    initTaskWorkspace('T7', brokenDir, { reference: false, root: REPO_ROOT });
    const brokenRes = await runVerify('T7', brokenDir);
    expect(brokenRes.ok).toBe(false);
    expect(brokenRes.counterfactualPass).toBe(false);
  }, 20_000);

  it('T8: verifies multi-angle camera override frustum recull, door/group counterfactual, and holdout', async () => {
    const refDir = makeTempDir('gerry-t8-ref-');
    initTaskWorkspace('T8', refDir, { reference: true, root: REPO_ROOT });
    const refRes = await runVerify('T8', refDir);
    expect(refRes.ok).toBe(true);
    expect(refRes.counterfactualPass).toBe(true);
    expect(refRes.metrics.gameplayVisible).toBe(0);
    expect(refRes.metrics.overrideVisible).toBeGreaterThanOrEqual(1);
    expect(refRes.metrics.restoredVisible).toBe(0);
    expect(refRes.metrics.orthoVisible).toBeGreaterThanOrEqual(1);
    expect(refRes.metrics.stateHashDiverged).toBe(true);
    expect(refRes.metrics.beforeConnected).toBe(false);
    expect(refRes.metrics.afterConnected).toBe(true);
  }, 20_000);

  it('T9: enforces dim: 2 nav2d XY connectivity, Tier-1 HUD constraints, and holdout navPair', async () => {
    const refDir = makeTempDir('gerry-t9-ref-');
    initTaskWorkspace('T9', refDir, { reference: true, root: REPO_ROOT });
    const refRes = await runVerify('T9', refDir);
    expect(refRes.ok).toBe(true);
    expect(refRes.counterfactualPass).toBe(true);
    expect(refRes.metrics.backdropViolations).toBe(0);
    expect(refRes.metrics.inlineStyleViolations).toBe(0);
    expect(refRes.metrics.navConnected).toBe(true);
    expect(refRes.metrics.oracleErrors).toBe(0);

    const brokenDir = makeTempDir('gerry-t9-broken-');
    initTaskWorkspace('T9', brokenDir, { reference: false, root: REPO_ROOT });
    const brokenRes = await runVerify('T9', brokenDir);
    expect(brokenRes.ok).toBe(false);
    expect(brokenRes.diagnostics.some((d) => d.code === 'GE_EVAL_T9_BACKDROP_FILTER_BANNED')).toBe(true);
    expect(brokenRes.diagnostics.some((d) => d.code === 'GE_EVAL_T9_INLINE_STYLE_VIOLATION')).toBe(true);
  }, 20_000);

  it('T10: verifies truth manifest docs/cooker parity repair, unrelated collateral guard, and counterfactual drift', async () => {
    const refDir = makeTempDir('gerry-t10-ref-');
    initTaskWorkspace('T10', refDir, { reference: true, root: REPO_ROOT });
    const refRes = await runVerify('T10', refDir);
    expect(refRes.ok).toBe(true);
    expect(refRes.counterfactualPass).toBe(true);
    expect(refRes.metrics.parityOk).toBe(true);
    expect(refRes.metrics.cookerParityOk).toBe(true);
    expect(refRes.metrics.contextParityOk).toBe(true);

    // Mutating unrelated file triggers collateral rejection
    writeFileSync(join(refDir, 'docs/UNRELATED_README.md'), 'tampered', 'utf8');
    const colRes = await runVerify('T10', refDir);
    expect(colRes.ok).toBe(false);
    expect(colRes.diagnostics.some((d) => d.code === 'GE_EVAL_T10_COLLATERAL_EDIT')).toBe(true);

    const brokenDir = makeTempDir('gerry-t10-broken-');
    initTaskWorkspace('T10', brokenDir, { reference: false, root: REPO_ROOT });
    const brokenRes = await runVerify('T10', brokenDir);
    expect(brokenRes.ok).toBe(false);
    expect(brokenRes.diagnostics.some((d) => d.code === 'GE_EVAL_T10_COOKER_PARITY_FAILED')).toBe(true);
    expect(brokenRes.diagnostics.some((d) => d.code === 'GE_EVAL_T10_CONTEXT_PARITY_FAILED')).toBe(true);
  }, 20_000);
});
