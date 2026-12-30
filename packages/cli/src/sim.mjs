import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXIT_ERROR, EXIT_OK } from './constants.mjs';
import { atomicWriteFile, findProjectRoot } from './fs-utils.mjs';
import { printCliJsonEnvelope } from './json-envelope.mjs';
import {
  isPathWithinRoot,
  loadSchema,
  resolveCanonicalPath,
  validateAgainstSchema,
} from './scene-validator.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Parses CLI flags for `gerry sim <entry.ts|mjs> ...`.
 */
export function parseSimArgs(args) {
  let scene;
  let root;
  let ticks;
  let seed;
  let dim;
  let trace;
  let record;
  let wasmDir;
  let assertDeterminism = false;
  let deterministic = false;
  let spatialCheck = false;
  let strict = false;
  let timing = false;
  let json = false;
  let quiet = false;
  let help = false;
  const positionals = [];
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (!afterDoubleDash && raw === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (afterDoubleDash) {
      positionals.push(raw);
      continue;
    }
    if (raw === '--help' || raw === '-h') {
      help = true;
      continue;
    }
    if (raw === '--json') {
      json = true;
      continue;
    }
    if (raw === '--timing') {
      timing = true;
      continue;
    }
    if (raw === '--strict') {
      strict = true;
      continue;
    }
    if (raw === '--assert-determinism') {
      assertDeterminism = true;
      deterministic = true;
      continue;
    }
    if (raw === '--deterministic') {
      deterministic = true;
      continue;
    }
    if (raw === '--spatial-check') {
      spatialCheck = true;
      continue;
    }
    if (raw === '--quiet' || raw === '-q') {
      quiet = true;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 && raw.startsWith('--') ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx > 0 && raw.startsWith('--') ? raw.slice(eqIdx + 1) : undefined;
    const readVal = (name) => {
      const val = inlineVal !== undefined ? inlineVal : args[++i];
      if (val === undefined || val === '' || val.startsWith('-')) {
        throw new Error(`Missing or invalid value for ${name}.`);
      }
      return val;
    };

    if (flag === '--scene') {
      scene = readVal('--scene');
    } else if (flag === '--root') {
      root = readVal('--root');
    } else if (flag === '--trace') {
      trace = readVal('--trace');
    } else if (flag === '--record') {
      record = readVal('--record');
    } else if (flag === '--wasm-dir') {
      wasmDir = readVal('--wasm-dir');
    } else if (flag === '--ticks') {
      const v = readVal('--ticks');
      if (!/^\d+$/.test(v)) {
        throw new Error(`Invalid integer value for --ticks: '${v}'.`);
      }
      ticks = Number(v);
    } else if (flag === '--seed') {
      const val = inlineVal !== undefined ? inlineVal : args[++i];
      if (val === undefined || !/^-?\d+$/.test(val)) {
        throw new Error(`Invalid integer value for --seed: '${String(val)}'.`);
      }
      seed = Number(val);
    } else if (flag === '--dim') {
      const v = readVal('--dim');
      if (v !== '2' && v !== '3') {
        throw new Error(`Invalid value for --dim: '${v}'. Expected 2 or 3.`);
      }
      dim = Number(v);
    } else if (raw.startsWith('-')) {
      throw new Error(`Unknown flag '${raw}' for 'gerry sim'.`);
    } else {
      positionals.push(raw);
    }
  }

  return {
    scene,
    root,
    ticks,
    seed,
    dim,
    trace,
    record,
    wasmDir,
    assertDeterminism,
    deterministic,
    spatialCheck,
    strict,
    timing,
    json,
    quiet,
    help,
    positionals,
  };
}

/**
 * Dynamically resolves `@gerry-engine/gameplay/headless` from project `node_modules`,
 * package exports, or monorepo `packages/gameplay/src/headless.ts`.
 */
export async function resolveHeadlessGameplayModule(entryAbsPath, cwd, deps = {}) {
  if (typeof deps.createHeadlessGame === 'function') {
    return {
      createHeadlessGame: deps.createHeadlessGame,
      source: 'injected',
    };
  }

  const probeBases = [
    entryAbsPath,
    resolve(cwd, 'package.json'),
    resolve(__dirname, '../package.json'),
  ];

  for (const base of probeBases) {
    try {
      const req = createRequire(base);
      const resolvedPath = req.resolve('@gerry-engine/gameplay/headless');
      const loaded = await import(pathToFileURL(resolvedPath).href);
      if (typeof loaded?.createHeadlessGame === 'function') {
        return {
          createHeadlessGame: loaded.createHeadlessGame,
          source: resolvedPath,
        };
      }
    } catch {
      // continue searching candidates
    }
  }

  try {
    const direct = await import('@gerry-engine/gameplay/headless');
    if (typeof direct?.createHeadlessGame === 'function') {
      return {
        createHeadlessGame: direct.createHeadlessGame,
        source: '@gerry-engine/gameplay/headless',
      };
    }
  } catch {
    // continue searching monorepo paths
  }

  const searchRoots = [
    findProjectRoot(dirname(entryAbsPath)),
    findProjectRoot(cwd),
    resolve(__dirname, '../../..'),
  ];
  const relCandidates = [
    'packages/gameplay/dist/headless.js',
    'packages/gameplay/src/headless.ts',
    'node_modules/@gerry-engine/gameplay/dist/headless.js',
  ];

  for (const root of searchRoots) {
    for (const rel of relCandidates) {
      const candidate = resolve(root, rel);
      if (existsSync(candidate) && statSync(candidate).isFile()) {
        const loaded = await import(pathToFileURL(candidate).href);
        if (typeof loaded?.createHeadlessGame === 'function') {
          return {
            createHeadlessGame: loaded.createHeadlessGame,
            source: candidate,
          };
        }
      }
    }
  }

  throw new Error(
    "Could not resolve '@gerry-engine/gameplay/headless' (`createHeadlessGame`). Ensure `@gerry-engine/gameplay` v0.5.0+ is installed or built in the workspace.",
  );
}

async function importUserEntryModule(absEntryPath) {
  try {
    return await import(pathToFileURL(absEntryPath).href);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const code = err && typeof err === 'object' ? err.code : undefined;
    if (
      code === 'ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX' ||
      /TypeScript|enums|parameter properties|namespace/i.test(msg)
    ) {
      throw new Error(
        `Failed to load TypeScript entry '${absEntryPath}' with Node native type-stripping (${msg}). Keep entry syntax erasable (no enum/namespace/parameter properties) or pass a built .mjs/.js entry.`,
      );
    }
    throw new Error(`Failed to import sim entry '${absEntryPath}': ${msg}`);
  }
}

function extractGameHooks(mod, contextOpts) {
  if (!mod || typeof mod !== 'object') {
    throw new Error('Sim entry module did not export a game object or factory.');
  }
  if (typeof mod.createGame === 'function') {
    return mod.createGame(contextOpts);
  }
  const candidate = mod.default ?? mod.game ?? mod;
  if (typeof candidate === 'function') {
    return candidate(contextOpts);
  }
  if (!isPlainObject(candidate)) {
    throw new Error(
      'Sim entry module must export `default`, `game`, or `createGame` providing Gerry game hooks.',
    );
  }
  return candidate;
}

async function executeSessionRun({
  createHeadlessGame,
  game,
  wasmDir,
  dim,
  seed,
  scenePath,
  sceneData,
  deterministicWasm,
  recordTrace,
  rootDir,
  ticks,
  traceData,
}) {
  const session = await createHeadlessGame({
    game,
    ...(wasmDir ? { wasmDir } : {}),
    dim,
    seed,
    ...(scenePath ? { scenePath } : {}),
    ...(sceneData ? { sceneData } : {}),
    deterministicWasm,
    recordTrace,
    rootDir,
  });

  try {
    let executedTicks = 0;
    const checkpoints = [];

    if (traceData && Array.isArray(traceData.ticks)) {
      if (typeof session.runTrace === 'function') {
        await session.runTrace(traceData);
        executedTicks = traceData.ticks.length;
      } else {
        for (const frame of traceData.ticks) {
          if (typeof session.setInput === 'function') {
            session.setInput(frame);
          }
          await session.step(1);
          executedTicks++;
        }
      }
      if (typeof ticks === 'number' && ticks > executedTicks) {
        const extra = ticks - executedTicks;
        await session.step(extra);
        executedTicks += extra;
      }
    } else {
      const targetTicks = typeof ticks === 'number' ? ticks : 60;
      if (targetTicks > 0) {
        await session.step(targetTicks);
      }
      executedTicks = targetTicks;
    }

    const stateHash =
      typeof session.stateHash === 'function' ? await session.stateHash() : session.stateHash ?? null;
    const exportedTrace =
      recordTrace && typeof session.exportTrace === 'function' ? await session.exportTrace() : null;
    const oracleRes =
      typeof session.oracle === 'function' ? await session.oracle() : null;
    const oracleReport =
      oracleRes && typeof oracleRes.runAll === 'function'
        ? await oracleRes.runAll()
        : oracleRes;

    if (exportedTrace && Array.isArray(exportedTrace.checkpoints)) {
      checkpoints.push(...exportedTrace.checkpoints);
    }

    return {
      executedTicks,
      stateHash,
      checkpoints,
      exportedTrace,
      oracleReport,
      dim: session.dim ?? dim,
      seed: session.seed ?? seed,
    };
  } finally {
    if (typeof session.dispose === 'function') {
      await session.dispose();
    }
  }
}

/**
 * Runs an active headless simulation against a project entry module (`<entry.ts|mjs>`).
 * NOTE: Unlike `inspect` and `cook`, `sim` intentionally executes project JS/TS.
 */
export async function runSim(options = {}, deps = {}) {
  const entryRaw = options.entry;
  if (typeof entryRaw !== 'string' || entryRaw.trim().length === 0) {
    throw new Error('Missing simulation entry file (<entry.ts|mjs>).');
  }
  if (CONTROL_CHAR_RE.test(entryRaw) || entryRaw.startsWith('-')) {
    throw new Error(`Invalid simulation entry path '${entryRaw}'.`);
  }

  const cwd = resolve(options.cwd ?? process.cwd());
  const absEntry = resolve(cwd, entryRaw);
  const rootDir = resolveCanonicalPath(
    options.root ? resolve(cwd, options.root) : findProjectRoot(dirname(absEntry)),
  );

  if (options.root && !isPathWithinRoot(absEntry, rootDir)) {
    throw new Error(`Refusing sim entry outside --root boundary (${rootDir}): ${absEntry}`);
  }
  if (!existsSync(absEntry) || !statSync(absEntry).isFile()) {
    throw new Error(`Simulation entry file not found: '${absEntry}'.`);
  }

  const diagnostics = [];
  const pushDiag = (severity, code, path, message) => {
    diagnostics.push({ code, severity, path: path || '/', message });
  };

  let scenePath = null;
  let sceneData = null;
  if (options.scene) {
    if (CONTROL_CHAR_RE.test(options.scene) || options.scene.startsWith('-')) {
      throw new Error(`Invalid --scene path '${options.scene}'.`);
    }
    scenePath = resolve(cwd, options.scene);
    if (!isPathWithinRoot(scenePath, rootDir)) {
      throw new Error(`Refusing --scene escaping --root boundary (${rootDir}): ${scenePath}`);
    }
    if (!existsSync(scenePath) || !statSync(scenePath).isFile()) {
      throw new Error(`Scene file not found: '${scenePath}'.`);
    }
    if (!scenePath.toLowerCase().endsWith('.gscnb')) {
      sceneData = JSON.parse(readFileSync(scenePath, 'utf8'));
    }
  }

  let traceData = null;
  if (options.trace) {
    if (CONTROL_CHAR_RE.test(options.trace) || options.trace.startsWith('-')) {
      throw new Error(`Invalid --trace path '${options.trace}'.`);
    }
    const traceAbs = resolve(cwd, options.trace);
    if (!existsSync(traceAbs) || !statSync(traceAbs).isFile()) {
      throw new Error(`Trace file not found: '${traceAbs}'.`);
    }
    traceData = JSON.parse(readFileSync(traceAbs, 'utf8'));
    const traceSchema = loadSchema('gerry-trace.v1.schema.json');
    const traceRes = validateAgainstSchema(traceData, traceSchema, {
      unknownPropertySeverity: 'error',
    });
    if (!traceRes.ok) {
      for (const d of traceRes.diagnostics) {
        diagnostics.push(d);
      }
      const err = new Error(traceRes.diagnostics[0]?.message ?? 'Invalid trace file.');
      err.diagnostics = diagnostics;
      throw err;
    }
  }

  const effectiveDim = options.dim ?? traceData?.dim ?? sceneData?.dim ?? 3;
  const effectiveSeed = options.seed ?? traceData?.seed ?? 1;
  const effectiveDeterministic = Boolean(
    options.assertDeterminism || options.deterministic || traceData?.deterministicWasm,
  );
  const wasmDir = options.wasmDir ? resolve(cwd, options.wasmDir) : undefined;

  const { createHeadlessGame, source: gameplaySource } = await resolveHeadlessGameplayModule(
    absEntry,
    cwd,
    deps,
  );

  const entryModule = await importUserEntryModule(absEntry);
  const game = await extractGameHooks(entryModule, {
    dim: effectiveDim,
    seed: effectiveSeed,
    scenePath,
    sceneData,
  });

  const needsRecord = Boolean(options.record || options.assertDeterminism);
  const run1 = await executeSessionRun({
    createHeadlessGame,
    game,
    wasmDir,
    dim: effectiveDim,
    seed: effectiveSeed,
    scenePath,
    sceneData,
    deterministicWasm: effectiveDeterministic,
    recordTrace: needsRecord,
    rootDir,
    ticks: options.ticks,
    traceData,
  });

  let determinismPassed = null;
  if (options.assertDeterminism) {
    const game2 = await extractGameHooks(entryModule, {
      dim: effectiveDim,
      seed: effectiveSeed,
      scenePath,
      sceneData,
    });
    const run2 = await executeSessionRun({
      createHeadlessGame,
      game: game2,
      wasmDir,
      dim: effectiveDim,
      seed: effectiveSeed,
      scenePath,
      sceneData,
      deterministicWasm: true,
      recordTrace: false,
      rootDir,
      ticks: options.ticks,
      traceData,
    });

    const hashMatch = run1.stateHash !== null && run1.stateHash === run2.stateHash;
    let checkpointMatch = true;
    if (traceData && Array.isArray(traceData.checkpoints) && traceData.checkpoints.length > 0 && run1.checkpoints.length > 0) {
      const byTick = new Map(run1.checkpoints.map((c) => [c.tick, c.stateHash ?? c.hash]));
      for (const cp of traceData.checkpoints) {
        const expectedHash = cp.stateHash ?? cp.hash;
        if (byTick.has(cp.tick) && byTick.get(cp.tick) !== expectedHash) {
          checkpointMatch = false;
          pushDiag(
            'error',
            'GE_SIM_CHECKPOINT_MISMATCH',
            `/checkpoints/${cp.tick}`,
            `Replay checkpoint mismatch at tick ${cp.tick}: expected ${expectedHash}, got ${byTick.get(cp.tick)}.`,
          );
        }
      }
    }
    determinismPassed = hashMatch && checkpointMatch;
    if (!hashMatch) {
      pushDiag(
        'error',
        'GE_SIM_NONDETERMINISTIC',
        '/',
        `Headless simulation failed determinism assertion: run1=${String(run1.stateHash)}, run2=${String(run2.stateHash)}.`,
      );
    }
  }

  let oracleSummary = null;
  if (options.spatialCheck) {
    if (run1.oracleReport && isPlainObject(run1.oracleReport)) {
      oracleSummary = run1.oracleReport;
      if (Array.isArray(run1.oracleReport.diagnostics)) {
        for (const d of run1.oracleReport.diagnostics) {
          pushDiag(d.severity ?? 'warn', d.code ?? 'GE_SIM_SPATIAL', d.path ?? '/', d.message ?? 'Spatial oracle finding');
        }
      }
    } else if (Array.isArray(run1.oracleReport)) {
      oracleSummary = { findings: run1.oracleReport };
      for (const item of run1.oracleReport) {
        pushDiag(
          item?.severity ?? 'warn',
          item?.code ?? 'GE_SIM_SPATIAL',
          item?.path ?? '/',
          item?.message ?? String(item),
        );
      }
    }
  }

  let recordOutPath = null;
  if (options.record) {
    if (CONTROL_CHAR_RE.test(options.record) || options.record.startsWith('-')) {
      throw new Error(`Invalid --record path '${options.record}'.`);
    }
    recordOutPath = resolve(cwd, options.record);
    if (options.root && !isPathWithinRoot(recordOutPath, rootDir)) {
      throw new Error(`Refusing --record outside --root boundary (${rootDir}): ${recordOutPath}`);
    }
    const traceOut = run1.exportedTrace ?? {
      schema: 'gerry.trace/1',
      dim: run1.dim,
      seed: run1.seed,
      sceneHash: null,
      deterministicWasm: effectiveDeterministic,
      ticks: Array.isArray(traceData?.ticks) ? traceData.ticks : [],
      checkpoints:
        run1.stateHash !== null ? [{ tick: run1.executedTicks, stateHash: String(run1.stateHash) }] : [],
    };
    atomicWriteFile(recordOutPath, `${JSON.stringify(traceOut, null, 2)}\n`);
  }

  const strict = Boolean(options.strict);
  const finalDiags = diagnostics.map((d) =>
    strict && d.severity === 'warn' ? { ...d, severity: 'error', promotedFromWarn: true } : d,
  );
  const ok = !finalDiags.some((d) => d.severity === 'error');

  return {
    ok,
    diagnostics: finalDiags,
    rootDir,
    summary: {
      dim: run1.dim,
      seed: run1.seed,
      ticks: run1.executedTicks,
      stateHash: run1.stateHash,
      deterministicWasm: effectiveDeterministic,
      determinismPassed,
      gameplaySource: isAbsolute(gameplaySource) ? resolveCanonicalPath(gameplaySource) : gameplaySource,
      entryPath: absEntry,
      ...(scenePath ? { scenePath } : {}),
      ...(recordOutPath ? { recordPath: recordOutPath } : {}),
      ...(oracleSummary ? { oracle: oracleSummary } : {}),
    },
  };
}

export async function runSimCommand(argv, options = {}) {
  const startedAt = performance.now();
  const wantsJsonFallback = argv.includes('--json') || Boolean(options.json);
  const wantsTimingFallback = argv.includes('--timing') || Boolean(options.timing);

  let parsed;
  try {
    parsed = parseSimArgs(argv);
    if (parsed.help || parsed.positionals.length === 0) {
      if (!options.quiet && !parsed.json) {
        console.log(
          'Usage: gerry sim <entry.ts|mjs> [--scene <path>] [--ticks <N>] [--seed <N>] [--dim <2|3>] [--trace <in>] [--record <out>] [--assert-determinism] [--spatial-check] [--strict] [--timing] [--json]',
        );
      }
      if (parsed.help) return EXIT_OK;
      throw new Error('Missing simulation entry file (<entry.ts|mjs>).');
    }
    if (parsed.positionals.length !== 1) {
      throw new Error(`'gerry sim' expects 1 <entry.ts|mjs> file, got ${parsed.positionals.length}.`);
    }

    const res = await runSim(
      {
        entry: parsed.positionals[0],
        cwd: options.cwd,
        root: parsed.root,
        scene: parsed.scene,
        ticks: parsed.ticks,
        seed: parsed.seed,
        dim: parsed.dim,
        trace: parsed.trace,
        record: parsed.record,
        wasmDir: parsed.wasmDir,
        assertDeterminism: parsed.assertDeterminism,
        deterministic: parsed.deterministic,
        spatialCheck: parsed.spatialCheck,
        strict: parsed.strict || options.strict,
      },
      options,
    );

    if (parsed.json || options.json) {
      printCliJsonEnvelope({
        command: 'sim',
        ok: res.ok,
        summary: res.summary,
        diagnostics: res.diagnostics,
        timing: Boolean(parsed.timing || options.timing),
        durationMs: performance.now() - startedAt,
        baseDir: res.rootDir,
      });
    } else if (!parsed.quiet && !options.quiet) {
      console.log(
        `[gerry] Simulated ${res.summary.ticks} tick(s) (dim=${res.summary.dim}, seed=${res.summary.seed}, stateHash=${String(res.summary.stateHash)}, ok=${res.ok}).`,
      );
      for (const d of res.diagnostics) {
        console.log(`  [${d.severity.toUpperCase()}] ${d.code}: ${d.message}`);
      }
    }
    return res.ok ? EXIT_OK : EXIT_ERROR;
  } catch (err) {
    if (parsed?.json || wantsJsonFallback) {
      printCliJsonEnvelope({
        command: 'sim',
        ok: false,
        summary: null,
        diagnostics: Array.isArray(err?.diagnostics)
          ? err.diagnostics
          : [
              {
                code: 'GE_SIM_ERROR',
                severity: 'error',
                path: '/',
                message: err instanceof Error ? err.message : String(err),
              },
            ],
        timing: Boolean(parsed?.timing || wantsTimingFallback),
        durationMs: performance.now() - startedAt,
        baseDir: options.cwd ?? process.cwd(),
      });
      return EXIT_ERROR;
    }
    throw err;
  }
}
