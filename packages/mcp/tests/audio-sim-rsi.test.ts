import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { GerryMcpContext } from '../src/context.js';
import {
  encodeStereoPcm16Wav,
  evaluateLiveAudioProof,
  runHeadlessAudioProof,
} from '../src/core/audio-proof.js';
import {
  RsiEngine,
  validateCounterfactualDelta,
} from '../src/core/rsi-engine.js';
import { SimSessionPool } from '../src/core/sim-session.js';
import { WorkspaceRootRegistry } from '../src/security/sandbox.js';
import { ProcessReaper } from '../src/session/reaper.js';
import { handleEvalRsi, handleSim } from '../src/tools/handlers-core.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 15; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        lastErr = undefined;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        lastErr = err;
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY') {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (lastErr) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

describe('Audio Proof, Sim Session IPC Pool & Documentary RSI Engine', () => {
  it('encodes stereo PCM16 WAV headers cleanly and evaluates headless & live audio proof gates', async () => {
    const wav = encodeStereoPcm16Wav([0.5, -0.5, 0], [0.25, -0.25, 0], 48_000);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    expect(wav.readUInt32LE(24)).toBe(48_000);
    expect(wav.readUInt16LE(22)).toBe(2);
    expect(wav.byteLength).toBe(44 + 3 * 4);

    const ws = makeTempDir('gerry-mcp-audio-');
    writeFileSync(join(ws, 'game.mjs'), 'export default { manifest: { id: "t" }, setup() {} };\n');

    const passRes = await runHeadlessAudioProof(
      {
        entryPath: 'game.mjs',
        workspaceDir: ws,
        ticks: 10,
        outWavPath: 'out/proof.wav',
        requireNonSilent: true,
        requireStereo: true,
      },
      {
        createHeadlessGame: async () => ({
          audioEvents: [{ kind: 'play2d', tick: 0 }],
          send() {},
          step() {},
          audioProof() {
            return {
              enabled: true,
              telemetry: { activeVoices: 1, underruns: 0, droppedPackets: 0, peakL: 0.4, peakR: 0.2 },
              metrics: {
                peakL: 0.4,
                peakR: 0.2,
                rmsL: 0.15,
                rmsR: 0.08,
                stereoDiffEnergy: 0.04,
                clippedSamples: 0,
                nonFiniteSamples: 0,
                totalFrames: 4800,
              },
              wavBase64: wav.toString('base64'),
            };
          },
          async dispose() {},
        }),
      },
    );
    expect(passRes.verdict).toBe('PASS');
    expect(readFileSync(join(ws, 'out/proof.wav')).toString('ascii', 0, 4)).toBe('RIFF');

    const liveSilentFail = evaluateLiveAudioProof({
      available: false,
      contextState: 'unavailable',
      telemetry: null,
    });
    expect(liveSilentFail.verdict).toBe('FAIL');

    const liveSuspended = evaluateLiveAudioProof({
      available: true,
      contextState: 'suspended',
      telemetry: { activeVoices: 0, underrunCount: 0, droppedPackets: 0, peakL: 0, peakR: 0 },
    });
    expect(liveSuspended.verdict).toBe('INSUFFICIENT_EVIDENCE');
  });

  it('spawns isolated sim worker child process over IPC and cleans up cleanly', async () => {
    const ws = makeTempDir('gerry-mcp-sim-');
    const dataDir = makeTempDir('gerry-mcp-sim-data-');
    const gamePath = join(ws, 'mini-game.mjs');
    writeFileSync(
      gamePath,
      `export default {
  manifest: {
    id: 'ipc-mini',
    version: '1.0.0',
    world: { dim: 3, seed: 42 },
    commands: { ping: {} }
  },
  setup(g) {
    let count = 0;
    g.commands.on('ping', () => { count++; return { pong: count }; });
    g.behavior('tick', {
      fixedUpdate() {}
    });
  }
};\n`,
    );

    const sandbox = new WorkspaceRootRegistry({ workspaces: [ws, process.cwd()] });
    const reaper = new ProcessReaper(dataDir);
    const pool = new SimSessionPool({ sandbox, reaper });

    try {
      // Only run full Wasm spawn if repo packages/abi/wasm exists
      const repoWasmDir = join(process.cwd(), 'packages/abi/wasm');
      const session = await pool.spawnSession({
        sessionId: 'sim-ipc-1',
        workspaceDir: ws,
        entryPath: 'mini-game.mjs',
        wasmDir: repoWasmDir,
        dim: 3,
        seed: 42,
        deterministicWasm: true,
        recordTrace: true,
        audioDsp: true,
      });

      const stepRes = await session.step(5);
      expect(stepRes.tick).toBe(5);
      expect(stepRes.stateHash).toMatch(/^0x[0-9a-f]{16}$/i);

      const rpcRes = await session.call<{ pong: number }>('ping');
      expect(rpcRes.pong).toBe(1);

      const oracleRes = await session.oracle();
      expect(typeof oracleRes.ok).toBe('boolean');

      const audioRes = await session.audioProof({ captureWav: false });
      expect(audioRes.enabled).toBe(true);

      const trace = await session.exportTrace();
      expect(trace.schema).toBe('gerry.trace/1');

      await pool.stopAll();
      expect(pool.list()).toHaveLength(0);
      expect(reaper.activeSessionCount).toBe(0);
    } finally {
      await pool.stopAll().catch(() => {});
      reaper.dispose();
    }
  });

  it('stages atomic RSI incidents, runs negative-to-positive witness verification, and GCs stale/AST-drifted cards', async () => {
    const ws = makeTempDir('gerry-mcp-rsi-');
    const dataDir = makeTempDir('gerry-mcp-rsi-data-');
    mkdirSync(join(ws, 'src'), { recursive: true });
    writeFileSync(join(ws, 'src/api.ts'), 'export function activeSymbol() { return 1; }\n');

    const brokenScene = {
      schema: 'gerry.scene/1',
      dim: 3,
      entities: [
        {
          id: 'player',
          kind: 'dynamic',
          position: [0, 1, 0],
          // intentional missing required fields or invalid negative schema for repro test
        },
      ],
    };
    writeFileSync(join(ws, 'scene.gscene.json'), JSON.stringify(brokenScene, null, 2));

    const rsi = new RsiEngine({ workspaceDir: ws, dataDir });
    const { path: incPath, record: inc } = await rsi.captureIncident({
      category: 'scene-validation',
      errorCode: 'GE_SCENE_ENTITY_SHAPE',
      signature: 'broken-scene-fixture',
      message: 'Scene fixture failed validation',
      repro: { scenePath: 'scene.gscene.json', expectedErrorCode: 'GE_CUSTOM_BROKEN' },
      truthHash: 'hash-v1',
    });
    expect(incPath.endsWith(`${inc.sha256}.json`)).toBe(true);

    // Witness verification in temp sandbox: rejects if negative does not reproduce
    const noRepro = await rsi.verifyWitnessFix(inc, {
      customVerifier: async () => ({ ok: true, errorCodes: [] }),
    });
    expect(noRepro.verdict).toBe('REJECTED_NO_REPRO');

    // Witness verification succeeds when negative reproduces and positive fix removes error with zero regressions
    const verified = await rsi.verifyWitnessFix(inc, {
      fileReplacements: { 'scene.gscene.json': JSON.stringify({ fixed: true }, null, 2) },
      customVerifier: async (sandboxDir) => {
        const text = readFileSync(join(sandboxDir, 'scene.gscene.json'), 'utf8');
        if (text.includes('"fixed": true')) {
          return { ok: true, errorCodes: [] };
        }
        return { ok: false, errorCodes: ['GE_CUSTOM_BROKEN'] };
      },
    });
    expect(verified.verdict).toBe('VERIFIED');
    expect(verified.counterfactual.improved).toBe(true);
    expect(verified.counterfactual.zeroRegressions).toBe(true);

    // Verify user workspace file was NOT mutated by temp sandbox witness
    expect(readFileSync(join(ws, 'scene.gscene.json'), 'utf8')).not.toContain('"fixed": true');

    // Counterfactual regression rejection
    const cfRegress = validateCounterfactualDelta({
      errorsBefore: 1,
      errorsAfter: 1,
      errorCodesBefore: ['GE_A'],
      errorCodesAfter: ['GE_B'],
    });
    expect(cfRegress.zeroRegressions).toBe(false);

    // Knowledge Card TTL + AST symbol staleness GC
    rsi.stageKnowledgeCard({
      cardId: 'card-keep',
      title: 'Valid symbol rule',
      errorCodes: ['GE_A'],
      rule: 'Keep activeSymbol',
      fixRecipe: 'Use activeSymbol()',
      verifyCmd: 'pnpm typecheck',
      truthHash: 'hash-v1',
      witnessIncidentSha256: inc.sha256,
      referencedSymbols: [{ file: 'src/api.ts', symbol: 'activeSymbol' }],
      nowMs: 10_000,
      ttlMs: 100_000,
    });
    rsi.stageKnowledgeCard({
      cardId: 'card-ast-stale',
      title: 'Removed symbol rule',
      errorCodes: ['GE_B'],
      rule: 'Old symbol',
      fixRecipe: 'Use deletedSymbol()',
      verifyCmd: 'pnpm typecheck',
      truthHash: 'hash-v1',
      witnessIncidentSha256: inc.sha256,
      referencedSymbols: [{ file: 'src/api.ts', symbol: 'deletedSymbol' }],
      nowMs: 10_000,
      ttlMs: 100_000,
    });
    rsi.stageKnowledgeCard({
      cardId: 'card-ttl-expired',
      title: 'Expired TTL rule',
      errorCodes: ['GE_C'],
      rule: 'Old rule',
      fixRecipe: 'Fix',
      verifyCmd: 'pnpm typecheck',
      truthHash: 'hash-v1',
      witnessIncidentSha256: inc.sha256,
      referencedSymbols: [],
      nowMs: 10_000,
      ttlMs: 1000,
    });

    const gc = await rsi.gcKnowledgeCards({
      nowMs: 20_000,
      checkTruthHash: true,
      currentTruthHash: 'hash-v1',
    });
    expect(gc.checkedCards).toBe(3);
    expect(gc.keptCards).toBe(1);
    expect(gc.prunedCards).toBe(2);
    expect(gc.staleDetails.map((d) => d.cardId).sort()).toEqual([
      'card-ast-stale',
      'card-ttl-expired',
    ]);

    // readOnly GC never unlinks cards or incidents
    const roDataDir = makeTempDir('gerry-mcp-rsi-ro-');
    const mutableRsi = new RsiEngine({ workspaceDir: ws, dataDir: roDataDir });
    const { path: roIncPath, record: roInc } = await mutableRsi.captureIncident(
      {
        category: 'scene-validation',
        errorCode: 'GE_TEST',
        signature: 'ro-gc',
        message: 'ro test',
        ttlMs: 10,
      },
      { nowMs: 1000 },
    );
    const { path: roCardPath } = mutableRsi.stageKnowledgeCard({
      cardId: 'ro-stale',
      title: 'Expired under readOnly',
      errorCodes: ['GE_TEST'],
      rule: 'r',
      fixRecipe: 'f',
      verifyCmd: 'pnpm typecheck',
      truthHash: 'h',
      witnessIncidentSha256: roInc.sha256,
      referencedSymbols: [],
      nowMs: 1000,
      ttlMs: 10,
    });
    const roRsi = new RsiEngine({ workspaceDir: ws, dataDir: roDataDir, readOnly: true });
    const roGc = await roRsi.gcKnowledgeCards({ nowMs: 50_000, readOnly: true });
    expect(roGc.prunedCards).toBe(0);
    expect(roGc.prunedIncidents).toBe(0);
    expect(roGc.staleDetails.map((d) => d.cardId)).toEqual(['ro-stale']);
    expect(existsSync(roCardPath)).toBe(true);
    expect(existsSync(roIncPath)).toBe(true);
  });

  it('enforces unified DSP gates and outWavPath export on gerry_sim(op="audio_prove", sessionId=...)', async () => {
    const ws = makeTempDir('gerry-mcp-audio-sess-');
    const dataDir = makeTempDir('gerry-mcp-audio-sess-data-');
    const silentGame = join(ws, 'silent-game.mjs');
    writeFileSync(
      silentGame,
      `export default {
  manifest: { id: 'silent', version: '1.0.0', world: { dim: 3, seed: 1 } },
  setup(g) { g.behavior('tick', { fixedUpdate() {} }); }
};\n`,
    );
    const audibleGame = join(ws, 'audible-game.mjs');
    writeFileSync(
      audibleGame,
      `export default {
  manifest: { id: 'audible', version: '1.0.0', world: { dim: 3, seed: 1 } },
  setup(g) {
    g.behavior('beep', {
      start() { g.audio.play2d(g.audio.builtin.ping, { gain: 0.45 }); }
    });
  }
};\n`,
    );

    const ctx = new GerryMcpContext({ workspaces: [ws, process.cwd()], cwd: ws, dataDir });
    try {
      const openSilent = await handleSim(ctx, {
        op: 'open',
        sessionId: 'sess-silent',
        entry: 'silent-game.mjs',
        audioDsp: true,
      });
      expect(openSilent.isError).toBeUndefined();
      await handleSim(ctx, { op: 'step', sessionId: 'sess-silent', ticks: 8 });

      const silentFail = await handleSim(ctx, {
        op: 'audio_prove',
        sessionId: 'sess-silent',
        requireNonSilent: true,
      });
      expect(silentFail.isError).toBe(true);
      const silentSc = silentFail.structuredContent as {
        ok: boolean;
        summary: { verdict: string; reasons: string[]; sessionId?: string };
        diagnostics: Array<{ code: string }>;
      };
      expect(silentSc.ok).toBe(false);
      expect(silentSc.summary.verdict).toBe('FAIL');
      expect(silentSc.diagnostics[0]?.code).toBe('GE_AUDIO_PROOF_FAIL');

      const openAudible = await handleSim(ctx, {
        op: 'open',
        sessionId: 'sess-audible',
        entry: 'audible-game.mjs',
        audioDsp: true,
        outWavPath: 'audio-out/proof.wav',
      });
      expect(openAudible.isError).toBeUndefined();
      await handleSim(ctx, { op: 'step', sessionId: 'sess-audible', ticks: 12 });

      const audiblePass = await handleSim(ctx, {
        op: 'audio_prove',
        sessionId: 'sess-audible',
        requireNonSilent: true,
        outWavPath: 'audio-out/proof.wav',
        includeAudio: true,
      });
      expect(audiblePass.isError).toBeUndefined();
      const audSc = audiblePass.structuredContent as {
        ok: boolean;
        summary: { verdict: string; wavPath?: string; artifactId?: string };
      };
      expect(audSc.ok).toBe(true);
      expect(audSc.summary.verdict).toBe('PASS');
      expect(audSc.summary.artifactId).toBeTruthy();
      expect(readFileSync(join(ws, 'audio-out/proof.wav')).toString('ascii', 0, 4)).toBe('RIFF');
    } finally {
      await ctx.dispose();
    }
  }, 20_000);

  it('returns structured error envelope when handleEvalRsi receives malformed JSON from eval runner', async () => {
    const ws = makeTempDir('gerry-mcp-eval-badjson-');
    const dataDir = makeTempDir('gerry-mcp-eval-badjson-data-');
    mkdirSync(join(ws, 'packages/cli'), { recursive: true });
    mkdirSync(join(ws, 'scripts/eval'), { recursive: true });
    writeFileSync(join(ws, 'packages/cli/package.json'), '{}');
    writeFileSync(join(ws, 'scripts/preflight.mjs'), '');
    writeFileSync(join(ws, 'scripts/eval/run-agent-eval.mjs'), 'console.log("{not-valid-json");\n');

    const ctx = new GerryMcpContext({ workspaces: [ws], cwd: ws, dataDir });
    try {
      const res = await handleEvalRsi(ctx, { op: 'eval_list', workspace: ws });
      expect(res.isError).toBe(true);
      const env = res.structuredContent as {
        ok: boolean;
        diagnostics: Array<{ message: string }>;
      };
      expect(env.ok).toBe(false);
      expect(env.diagnostics[0]?.message).toMatch(/malformed JSON/i);
    } finally {
      await ctx.dispose();
    }
  });
});
