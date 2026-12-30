import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, relative, resolve } from 'node:path';
import {
  canonicalizeJson,
  computeTruthManifest,
  patchSceneFile,
  type ScenePatchOperation,
  validateSceneDocument,
} from '@gerry-engine/cli';
import {
  assertMutableAllowed,
  assertNoPrototypePollution,
  redactSecretsInValue,
  resolveSafeArtifactPath,
  WorkspaceRootRegistry,
} from '../security/sandbox.js';
import { atomicWriteFileSync, resolveMcpDataDir } from '../session/reaper.js';

export const DEFAULT_RSI_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

export interface RsiIncidentInput {
  readonly category: string;
  readonly errorCode: string;
  readonly signature: string;
  readonly message: string;
  readonly repro?: {
    readonly scenePath?: string;
    readonly entryPath?: string;
    readonly ticks?: number;
    readonly seed?: number;
    readonly dim?: 2 | 3;
    readonly expectedErrorCode?: string;
  };
  readonly evidence?: Record<string, unknown>;
  readonly truthHash?: string;
  readonly ttlMs?: number;
}

export interface RsiIncidentRecord {
  readonly schema: 'gerry.rsi-incident/1';
  readonly sha256: string;
  readonly category: string;
  readonly errorCode: string;
  readonly signature: string;
  readonly message: string;
  readonly repro: NonNullable<RsiIncidentInput['repro']>;
  readonly evidence: Record<string, unknown>;
  readonly truthHash: string | null;
  readonly createdAtMs: number;
  readonly ttlMs: number;
  readonly occurrences: number;
}

export interface CounterfactualEvidenceInput {
  readonly errorsBefore: number;
  readonly errorsAfter: number;
  readonly oracleErrorsBefore?: number;
  readonly oracleErrorsAfter?: number;
  readonly errorCodesBefore?: readonly string[];
  readonly errorCodesAfter?: readonly string[];
  readonly visualVerdictBefore?: 'PASS' | 'FAIL' | 'INSUFFICIENT_EVIDENCE';
  readonly visualVerdictAfter?: 'PASS' | 'FAIL' | 'INSUFFICIENT_EVIDENCE';
  readonly ssim?: number;
}

export interface CounterfactualValidationResult {
  readonly improved: boolean;
  readonly zeroRegressions: boolean;
  readonly errorsDelta: number;
  readonly oracleErrorsDelta: number;
  readonly newErrorCodes: readonly string[];
  readonly reasons: readonly string[];
}

export interface WitnessFixCandidate {
  readonly sceneRelativePath?: string;
  readonly patchOps?: readonly ScenePatchOperation[];
  readonly fileReplacements?: Readonly<Record<string, string>>;
  readonly customVerifier?: (sandboxDir: string) => Promise<{
    readonly ok: boolean;
    readonly errorCodes: readonly string[];
    readonly details?: Record<string, unknown>;
  }>;
}

export interface WitnessVerificationResult {
  readonly schema: 'gerry.rsi-witness/1';
  readonly incidentSha256: string;
  readonly verdict: 'VERIFIED' | 'REJECTED_NO_REPRO' | 'REJECTED_FIX_FAILED' | 'REJECTED_REGRESSION';
  readonly negativeReproduced: boolean;
  readonly positivePassed: boolean;
  readonly beforeErrorCodes: readonly string[];
  readonly afterErrorCodes: readonly string[];
  readonly counterfactual: CounterfactualValidationResult;
  readonly reasons: readonly string[];
}

export interface RsiKnowledgeCard {
  readonly schema: 'gerry.rsi-card/1';
  readonly cardId: string;
  readonly title: string;
  readonly errorCodes: readonly string[];
  readonly rule: string;
  readonly fixRecipe: string;
  readonly verifyCmd: string;
  readonly truthHash: string | null;
  readonly witnessIncidentSha256: string;
  readonly referencedSymbols: readonly {
    readonly file: string;
    readonly symbol: string;
  }[];
  readonly createdAtMs: number;
  readonly ttlMs: number;
  readonly status: 'staged' | 'promoted' | 'stale';
  readonly staleReason?: string;
}

export interface RsiGcResult {
  readonly checkedCards: number;
  readonly keptCards: number;
  readonly prunedCards: number;
  readonly prunedIncidents: number;
  readonly staleDetails: ReadonlyArray<{
    readonly cardId: string;
    readonly reason: string;
  }>;
}

function getIncidentsDir(dataDir: string): string {
  return resolve(dataDir, 'rsi', 'incidents');
}

function getCardsDir(dataDir: string): string {
  return resolve(dataDir, 'rsi', 'cards');
}

export function computeIncidentSha256(
  category: string,
  errorCode: string,
  signature: string,
): string {
  const payload = JSON.stringify({
    category: category.trim(),
    errorCode: errorCode.trim().toUpperCase(),
    signature: signature.trim(),
  });
  return createHash('sha256').update(payload).digest('hex');
}

/**
 * Validates counterfactual ΔI: measurable error/visual improvement with zero new regressions.
 */
export function validateCounterfactualDelta(
  input: CounterfactualEvidenceInput,
): CounterfactualValidationResult {
  const errorsDelta = input.errorsAfter - input.errorsBefore;
  const oracleErrorsDelta =
    (input.oracleErrorsAfter ?? 0) - (input.oracleErrorsBefore ?? 0);

  const beforeSet = new Set(input.errorCodesBefore ?? []);
  const newErrorCodes = (input.errorCodesAfter ?? []).filter((c) => !beforeSet.has(c));

  const visualImproved =
    input.visualVerdictBefore === 'FAIL' && input.visualVerdictAfter === 'PASS';
  const improved =
    errorsDelta < 0 || oracleErrorsDelta < 0 || visualImproved;
  const zeroRegressions =
    newErrorCodes.length === 0 &&
    input.errorsAfter <= input.errorsBefore &&
    (input.oracleErrorsAfter ?? 0) <= (input.oracleErrorsBefore ?? 0);

  const reasons: string[] = [];
  if (!improved) {
    reasons.push('No measurable counterfactual improvement (ΔI <= 0).');
  }
  if (newErrorCodes.length > 0) {
    reasons.push(`Fix introduced new error code(s): ${newErrorCodes.join(', ')}`);
  }
  if (!zeroRegressions && newErrorCodes.length === 0) {
    reasons.push('Error count increased after candidate fix.');
  }

  return {
    improved,
    zeroRegressions,
    errorsDelta,
    oracleErrorsDelta,
    newErrorCodes,
    reasons,
  };
}

const RSI_COPY_SKIP_DIRS = new Set(['node_modules', '.git', 'target', '.gerry']);

export class RsiEngine {
  private readonly fixedWorkspaceDir: string;
  private readonly workspaceDirProvider?: () => string;
  public readonly dataDir: string;
  public readonly readOnly: boolean;
  private readonly sandbox: WorkspaceRootRegistry;

  public constructor(options: {
    readonly workspaceDir: string;
    readonly workspaceDirProvider?: () => string;
    readonly dataDir?: string;
    readonly readOnly?: boolean;
    readonly sandbox?: WorkspaceRootRegistry;
  }) {
    this.sandbox =
      options.sandbox ?? new WorkspaceRootRegistry({ workspaces: [options.workspaceDir] });
    this.fixedWorkspaceDir = this.sandbox.resolvePath(options.workspaceDir, {
      label: 'workspaceDir',
    });
    this.workspaceDirProvider = options.workspaceDirProvider;
    this.readOnly = Boolean(options.readOnly);
    this.dataDir = resolveMcpDataDir({
      dataDir: options.dataDir,
      workspaceDir: this.fixedWorkspaceDir,
    });
  }

  public get workspaceDir(): string {
    return this.workspaceDirProvider ? this.workspaceDirProvider() : this.fixedWorkspaceDir;
  }

  /**
   * Atomically stages an incident record at `${dataDir}/rsi/incidents/<sha256>.json`.
   */
  public async captureIncident(
    rawInput: RsiIncidentInput,
    options: { readonly nowMs?: number } = {},
  ): Promise<{ readonly path: string; readonly record: RsiIncidentRecord }> {
    assertMutableAllowed(this.readOnly, 'rsi_capture');
    assertNoPrototypePollution(rawInput);
    const input = redactSecretsInValue(rawInput);
    const sha256 = computeIncidentSha256(input.category, input.errorCode, input.signature);
    const dir = getIncidentsDir(this.dataDir);
    mkdirSync(dir, { recursive: true });
    const absPath = resolveSafeArtifactPath(dir, `${sha256}.json`);
    if (!absPath) {
      throw new Error(`Invalid RSI incident filename for sha256 '${sha256}'.`);
    }

    let existingOccurrences = 0;
    let existingCreatedAtMs: number | undefined;
    if (existsSync(absPath)) {
      try {
        const prev = JSON.parse(readFileSync(absPath, 'utf8')) as RsiIncidentRecord;
        existingOccurrences = Number(prev.occurrences ?? 0);
        existingCreatedAtMs = Number(prev.createdAtMs);
      } catch {
        // ignore corrupt prior
      }
    }

    let truthHash = input.truthHash ?? null;
    if (!truthHash) {
      try {
        const manifest = await computeTruthManifest({
          root: this.workspaceDir,
          verifyParity: false,
          fast: true,
        });
        truthHash = manifest.truthHash;
      } catch {
        truthHash = null;
      }
    }

    const nowMs = options.nowMs ?? Date.now();
    const record: RsiIncidentRecord = canonicalizeJson({
      schema: 'gerry.rsi-incident/1',
      sha256,
      category: input.category,
      errorCode: input.errorCode,
      signature: input.signature,
      message: input.message,
      repro: input.repro ?? {},
      evidence: input.evidence ?? {},
      truthHash,
      createdAtMs: existingCreatedAtMs ?? nowMs,
      ttlMs: input.ttlMs ?? DEFAULT_RSI_TTL_MS,
      occurrences: existingOccurrences + 1,
    });

    atomicWriteFileSync(absPath, `${JSON.stringify(record, null, 2)}\n`);
    return { path: absPath, record };
  }

  public getIncident(sha256: string): RsiIncidentRecord | null {
    const dir = getIncidentsDir(this.dataDir);
    const abs = resolveSafeArtifactPath(dir, `${sha256}.json`);
    if (!abs || !existsSync(abs)) return null;
    return JSON.parse(readFileSync(abs, 'utf8')) as RsiIncidentRecord;
  }

  public listIncidents(): RsiIncidentRecord[] {
    const dir = getIncidentsDir(this.dataDir);
    if (!existsSync(dir)) return [];
    const out: RsiIncidentRecord[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(readFileSync(resolve(dir, entry.name), 'utf8')) as RsiIncidentRecord;
        if (parsed?.schema === 'gerry.rsi-incident/1') out.push(parsed);
      } catch {
        // ignore corrupt
      }
    }
    return out.sort((a, b) => a.sha256.localeCompare(b.sha256));
  }

  /**
   * Executes negative-to-positive witness verification inside an isolated temp sandbox:
   * 1. Negative phase: verifies the incident reproduces BEFORE the fix.
   * 2. Positive phase: applies candidate fix inside temp sandbox and verifies zero errors/regressions.
   * 3. Counterfactual ΔI gate: rejects if no measurable improvement or any new error code appears.
   */
  public async verifyWitnessFix(
    incidentOrSha: RsiIncidentRecord | string,
    fix: WitnessFixCandidate,
  ): Promise<WitnessVerificationResult> {
    assertNoPrototypePollution(fix);
    const incident =
      typeof incidentOrSha === 'string' ? this.getIncident(incidentOrSha) : incidentOrSha;
    if (!incident) {
      throw new Error(`RSI incident '${String(incidentOrSha)}' not found.`);
    }

    const tempSandbox = mkdtempSync(resolve(tmpdir(), 'gerry-rsi-witness-'));
    try {
      const targetRel =
        fix.sceneRelativePath ?? incident.repro.scenePath ?? 'scene.gscene.json';
      const srcSceneAbs = this.sandbox.resolvePath(targetRel, {
        baseDir: this.workspaceDir,
        label: 'sceneRelativePath',
      });

      const runSceneCheck = (sandboxDir: string): { ok: boolean; errorCodes: string[] } => {
        const rel = relative(this.workspaceDir, srcSceneAbs);
        const targetInSandbox = resolve(sandboxDir, rel);
        const parsed = JSON.parse(readFileSync(targetInSandbox, 'utf8'));
        const res = validateSceneDocument(parsed, {
          rootDir: sandboxDir,
          sceneDir: dirname(targetInSandbox),
          strict: true,
        });
        const codes = res.diagnostics
          .filter((d) => d.severity === 'error' || d.severity === 'warn')
          .map((d) => d.code);
        return { ok: res.ok && codes.length === 0, errorCodes: codes };
      };

      // Copy workspace files needed into temp sandbox without mutating user workspace
      const relTarget = relative(this.workspaceDir, srcSceneAbs);
      const sandboxSceneAbs = resolve(tempSandbox, relTarget);
      mkdirSync(dirname(sandboxSceneAbs), { recursive: true });
      const srcCopyRoot = dirname(srcSceneAbs);
      if (existsSync(srcSceneAbs)) {
        cpSync(srcCopyRoot, dirname(sandboxSceneAbs), {
          recursive: true,
          filter: (srcPath) => {
            const relFromCopyRoot = relative(srcCopyRoot, srcPath);
            if (!relFromCopyRoot) return true;
            const segs = relFromCopyRoot.split(/[\\/]+/);
            for (const seg of segs) {
              if (RSI_COPY_SKIP_DIRS.has(seg)) return false;
            }
            return true;
          },
        });
      }
      if (fix.fileReplacements) {
        for (const relFile of Object.keys(fix.fileReplacements)) {
          const srcFile = this.sandbox.resolvePath(relFile, {
            baseDir: this.workspaceDir,
            label: 'fileReplacement',
          });
          const dstFile = resolve(tempSandbox, relative(this.workspaceDir, srcFile));
          if (existsSync(srcFile) && !existsSync(dstFile)) {
            mkdirSync(dirname(dstFile), { recursive: true });
            cpSync(srcFile, dstFile);
          }
        }
      }

      // 1. Negative phase (before fix)
      const beforeCheck = fix.customVerifier
        ? await fix.customVerifier(tempSandbox)
        : runSceneCheck(tempSandbox);
      const expectedCode = incident.repro.expectedErrorCode ?? incident.errorCode;
      const negativeReproduced =
        !beforeCheck.ok &&
        (beforeCheck.errorCodes.includes(expectedCode) || beforeCheck.errorCodes.length > 0);

      if (!negativeReproduced) {
        return {
          schema: 'gerry.rsi-witness/1',
          incidentSha256: incident.sha256,
          verdict: 'REJECTED_NO_REPRO',
          negativeReproduced: false,
          positivePassed: false,
          beforeErrorCodes: beforeCheck.errorCodes,
          afterErrorCodes: beforeCheck.errorCodes,
          counterfactual: validateCounterfactualDelta({
            errorsBefore: beforeCheck.errorCodes.length,
            errorsAfter: beforeCheck.errorCodes.length,
            errorCodesBefore: beforeCheck.errorCodes,
            errorCodesAfter: beforeCheck.errorCodes,
          }),
          reasons: [
            `Negative witness failed to reproduce '${expectedCode}' before applying fix.`,
          ],
        };
      }

      // 2. Apply candidate fix in temp sandbox ONLY
      if (fix.fileReplacements) {
        for (const [relFile, content] of Object.entries(fix.fileReplacements)) {
          const sandboxRegistry = new WorkspaceRootRegistry({ workspaces: [tempSandbox] });
          const dst = sandboxRegistry.resolvePath(relFile, {
            baseDir: tempSandbox,
            label: 'sandboxReplacement',
          });
          atomicWriteFileSync(dst, content);
        }
      }
      if (fix.patchOps && fix.patchOps.length > 0) {
        await patchSceneFile(relTarget, fix.patchOps, {
          root: tempSandbox,
          cwd: tempSandbox,
          strict: true,
        });
      }

      // 3. Positive phase (after fix)
      const afterCheck = fix.customVerifier
        ? await fix.customVerifier(tempSandbox)
        : runSceneCheck(tempSandbox);
      const counterfactual = validateCounterfactualDelta({
        errorsBefore: beforeCheck.errorCodes.length,
        errorsAfter: afterCheck.errorCodes.length,
        errorCodesBefore: beforeCheck.errorCodes,
        errorCodesAfter: afterCheck.errorCodes,
      });

      const verdict = !afterCheck.ok
        ? 'REJECTED_FIX_FAILED'
        : !counterfactual.zeroRegressions || !counterfactual.improved
          ? 'REJECTED_REGRESSION'
          : 'VERIFIED';

      return {
        schema: 'gerry.rsi-witness/1',
        incidentSha256: incident.sha256,
        verdict,
        negativeReproduced: true,
        positivePassed: afterCheck.ok,
        beforeErrorCodes: beforeCheck.errorCodes,
        afterErrorCodes: afterCheck.errorCodes,
        counterfactual,
        reasons:
          verdict === 'VERIFIED'
            ? []
            : [
                ...(afterCheck.ok ? [] : [`Post-fix check failed: ${afterCheck.errorCodes.join(', ')}`]),
                ...counterfactual.reasons,
              ],
      };
    } finally {
      rmSync(tempSandbox, { recursive: true, force: true });
    }
  }

  public stageKnowledgeCard(
    card: Omit<RsiKnowledgeCard, 'schema' | 'createdAtMs' | 'ttlMs' | 'status'> & {
      readonly ttlMs?: number;
      readonly status?: 'staged' | 'promoted';
      readonly nowMs?: number;
    },
  ): { readonly path: string; readonly card: RsiKnowledgeCard } {
    assertMutableAllowed(this.readOnly, 'rsi_stage_card');
    assertNoPrototypePollution(card);
    const cardsDir = getCardsDir(this.dataDir);
    mkdirSync(cardsDir, { recursive: true });
    const absPath = resolveSafeArtifactPath(cardsDir, `${card.cardId}.json`);
    if (!absPath) {
      throw new Error(`Unsafe Knowledge Card id '${card.cardId}'.`);
    }
    const cleanCard: RsiKnowledgeCard = canonicalizeJson({
      schema: 'gerry.rsi-card/1',
      cardId: card.cardId,
      title: card.title,
      errorCodes: [...card.errorCodes],
      rule: card.rule,
      fixRecipe: card.fixRecipe,
      verifyCmd: card.verifyCmd,
      truthHash: card.truthHash,
      witnessIncidentSha256: card.witnessIncidentSha256,
      referencedSymbols: card.referencedSymbols.map((s) => ({ ...s })),
      createdAtMs: card.nowMs ?? Date.now(),
      ttlMs: card.ttlMs ?? DEFAULT_RSI_TTL_MS,
      status: card.status ?? 'staged',
    });
    atomicWriteFileSync(absPath, `${JSON.stringify(cleanCard, null, 2)}\n`);
    return { path: absPath, card: cleanCard };
  }

  public listKnowledgeCards(): RsiKnowledgeCard[] {
    const dir = getCardsDir(this.dataDir);
    if (!existsSync(dir)) return [];
    const out: RsiKnowledgeCard[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(readFileSync(resolve(dir, entry.name), 'utf8')) as RsiKnowledgeCard;
        if (parsed?.schema === 'gerry.rsi-card/1') out.push(parsed);
      } catch {
        // ignore corrupt
      }
    }
    return out.sort((a, b) => a.cardId.localeCompare(b.cardId));
  }

  /**
   * Knowledge Card TTL / truth-hash / AST symbol staleness garbage collector.
   */
  public async gcKnowledgeCards(
    options: {
      readonly nowMs?: number;
      readonly checkTruthHash?: boolean;
      readonly currentTruthHash?: string | null;
      readonly pruneExpiredIncidents?: boolean;
      readonly readOnly?: boolean;
    } = {},
  ): Promise<RsiGcResult> {
    const isReadOnly = options.readOnly ?? this.readOnly;
    const nowMs = options.nowMs ?? Date.now();
    let activeTruthHash = options.currentTruthHash ?? null;
    if (options.checkTruthHash && !activeTruthHash) {
      try {
        const manifest = await computeTruthManifest({
          root: this.workspaceDir,
          verifyParity: false,
          fast: true,
        });
        activeTruthHash = manifest.truthHash;
      } catch {
        activeTruthHash = null;
      }
    }

    const cards = this.listKnowledgeCards();
    const staleDetails: Array<{ cardId: string; reason: string }> = [];
    let keptCards = 0;
    let prunedCards = 0;

    for (const card of cards) {
      let staleReason: string | null = null;
      if (nowMs - card.createdAtMs > card.ttlMs) {
        staleReason = `ttl-expired (ageMs=${nowMs - card.createdAtMs} > ttlMs=${card.ttlMs})`;
      } else if (
        options.checkTruthHash &&
        activeTruthHash &&
        card.truthHash &&
        card.truthHash !== activeTruthHash
      ) {
        staleReason = `truth-hash-drift (card=${card.truthHash.slice(0, 12)} != current=${activeTruthHash.slice(0, 12)})`;
      } else {
        for (const ref of card.referencedSymbols) {
          let absFile: string;
          try {
            absFile = this.sandbox.resolvePath(ref.file, {
              baseDir: this.workspaceDir,
              label: 'referencedSymbolFile',
            });
          } catch {
            staleReason = `ast-file-invalid (${ref.file})`;
            break;
          }
          if (!existsSync(absFile) || !statSync(absFile).isFile()) {
            staleReason = `ast-file-missing (${ref.file})`;
            break;
          }
          const src = readFileSync(absFile, 'utf8');
          const symEscaped = ref.symbol.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const symbolRe = new RegExp(`\\b${symEscaped}\\b`);
          if (!symbolRe.test(src)) {
            staleReason = `ast-symbol-missing (${ref.file}#${ref.symbol})`;
            break;
          }
        }
      }

      if (staleReason) {
        if (!isReadOnly) {
          const cardPath = resolveSafeArtifactPath(getCardsDir(this.dataDir), `${card.cardId}.json`);
          if (cardPath && existsSync(cardPath)) {
            unlinkSync(cardPath);
          }
          prunedCards += 1;
        }
        staleDetails.push({ cardId: card.cardId, reason: staleReason });
      } else {
        keptCards += 1;
      }
    }

    let prunedIncidents = 0;
    if (!isReadOnly && options.pruneExpiredIncidents !== false) {
      for (const inc of this.listIncidents()) {
        if (nowMs - inc.createdAtMs > inc.ttlMs) {
          const p = resolveSafeArtifactPath(getIncidentsDir(this.dataDir), `${inc.sha256}.json`);
          if (p && existsSync(p)) {
            unlinkSync(p);
            prunedIncidents += 1;
          }
        }
      }
    }

    return {
      checkedCards: cards.length,
      keptCards,
      prunedCards,
      prunedIncidents,
      staleDetails,
    };
  }
}
