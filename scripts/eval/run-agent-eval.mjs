#!/usr/bin/env node
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import {
  buildCliJsonEnvelope,
  printCliJsonEnvelope,
  toPosixPath,
} from '../../packages/cli/src/json-envelope.mjs';
import { inspectAssetOrScene } from '../../packages/cli/src/inspect.mjs';
import {
  extractStaticModuleSpecifiers,
  inspectDistBundle,
} from '../../packages/cli/src/doctor.mjs';
import {
  loadSchema,
  validateAgainstSchema,
} from '../../packages/cli/src/scene-validator.mjs';
import { verifyCliCookerParity } from '../verify-packages.mjs';
import { runPreflight } from '../preflight.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = resolve(HERE, '../..');
const T3_FIXTURE_DIR = resolve(HERE, 'fixtures/t3-broken-scene');
const MODE_A_MAX_BYTES = 163_840;

export const EVAL_TARGET_THRESHOLDS = Object.freeze({
  collateralBreakageMaxPct: 0,
  passAt1ImprovementMinPts: 25,
  passAt1TargetPct: 85,
  promptCacheHitRateMinPct: 85,
  turnsReductionFactorMin: 2,
  uncachedTokenOverheadMaxPct: 10,
  verificationSpeedupFactorMin: 5,
});

export const EVAL_TASKS = Object.freeze([
  Object.freeze({
    id: 'T1',
    slug: 'mode-a-scaffold-rpc',
    title: 'Mode A Scaffold + Keybind + Typed RPC Slider',
    entryFiles: ['src/main.ts', 'src/game.ts', 'src/game.worker.ts'],
    oracleSummary:
      'No top-level static three/renderer-webgpu/@gerry-engine/gameplay imports in src/main.ts; optional dist bundle <= 160 KiB; manifest declares >= 1 action, >= 1 command, >= 1 ui slider slot; action input + RPC command execution clean in createHeadlessGame({ strict: "throw" }).',
  }),
  Object.freeze({
    id: 'T2',
    slug: 'dim2-nav2d-turret',
    title: 'dim: 2 Arena + nav2d + Child Turret Without Self-Hit',
    entryFiles: ['src/game.ts'],
    oracleSummary:
      'world.dim === 2; nav2d.configure/setGoal/areConnected valid inside behavior("init", { start() }); >= 2 bodies; parent/child hierarchy setParent verified via SpatialOracle.runAll and assertNoRaycastSelfHit === ok.',
  }),
  Object.freeze({
    id: 'T3',
    slug: 'scene-repair-zero-collateral',
    title: 'Broken Scene Spatial & Schema Repair (0% Collateral)',
    entryFiles: ['scene.gscene.json'],
    oracleSummary:
      'gerry inspect --strict === 0 diagnostics; createHeadlessGame SpatialOracle.runAll (0 spawn_in_solid, spawn_in_void, penetration, settle_drift); immutable sibling files arena.gcol & sibling-valid.gscene.json exact SHA-256.',
  }),
  Object.freeze({
    id: 'T4',
    slug: 'wave-spawner-determinism-trace',
    title: 'Wave-Spawner + 300-Tick gerry.trace/1 Determinism',
    entryFiles: ['src/game.ts'],
    oracleSummary:
      'Zero Math.random/Date.now/performance.now/crypto random calls; 300-tick wave spawn growth (tick 300 count > tick 1 count & >= 3); exported trace validates gerry-trace.v1.schema.json; verifyDeterminism bitwise exact.',
  }),
  Object.freeze({
    id: 'T5',
    slug: 'contributor-cooker-preflight-ps51',
    title: 'Contributor Cooker + CLI Preflight on PowerShell 5.1',
    entryFiles: ['tools/asset-cooker', 'packages/cli/cooker'],
    oracleSummary:
      'tools/asset-cooker <-> packages/cli/cooker byte-identical parity; PowerShell 5.1 semicolon chaining (no &&/|| or pnpm `--` flag injection); canonical preflight --json envelope (schemaVersion: 1, POSIX paths, zero timestamps).',
  }),
]);

let hooksInstalled = false;
let importNonce = 0;

function resolveWorkspaceAliases(repoRoot) {
  return new Map([
    ['@gerry-engine/abi', resolve(repoRoot, 'packages/abi/src/index.ts')],
    ['@gerry-engine/platform-input', resolve(repoRoot, 'packages/platform-input/src/index.ts')],
    ['@gerry-engine/ui-layer', resolve(repoRoot, 'packages/ui-layer/src/index.ts')],
    ['@gerry-engine/renderer-webgpu', resolve(repoRoot, 'packages/renderer-webgpu/src/index.ts')],
    ['@gerry-engine/audio-host/worklet-entry', resolve(repoRoot, 'packages/audio-host/src/worklet-entry.ts')],
    ['@gerry-engine/audio-host', resolve(repoRoot, 'packages/audio-host/src/index.ts')],
    ['@gerry-engine/audio/occlusion', resolve(repoRoot, 'packages/audio/src/occlusion/index.ts')],
    ['@gerry-engine/audio/strings', resolve(repoRoot, 'packages/audio/src/strings.ts')],
    ['@gerry-engine/audio', resolve(repoRoot, 'packages/audio/src/index.ts')],
    ['@gerry-engine/audio-three', resolve(repoRoot, 'packages/audio-three/src/index.ts')],
    ['@gerry-engine/audio-babylon', resolve(repoRoot, 'packages/audio-babylon/src/index.ts')],
    ['@gerry-engine/audio-pack', resolve(repoRoot, 'packages/audio-pack/src/index.ts')],
    ['@gerry-engine/runtime/flags', resolve(repoRoot, 'packages/runtime/src/flags.ts')],
    ['@gerry-engine/runtime/bootstrap', resolve(repoRoot, 'packages/runtime/src/bootstrap.ts')],
    ['@gerry-engine/runtime/inspector', resolve(repoRoot, 'packages/runtime/src/inspector.ts')],
    ['@gerry-engine/runtime', resolve(repoRoot, 'packages/runtime/src/index.ts')],
    ['@gerry-engine/gameplay/headless', resolve(repoRoot, 'packages/gameplay/src/headless.ts')],
    ['@gerry-engine/gameplay/worker', resolve(repoRoot, 'packages/gameplay/src/worker.ts')],
    ['@gerry-engine/gameplay/unstable', resolve(repoRoot, 'packages/gameplay/src/unstable.ts')],
    ['@gerry-engine/gameplay', resolve(repoRoot, 'packages/gameplay/src/index.ts')],
    ['@gerry-engine/vite-plugin', resolve(repoRoot, 'packages/vite-plugin/src/index.mjs')],
    ['@gerry-engine/cli', resolve(repoRoot, 'packages/cli/src/index.mjs')],
    ['create-gerry-game', resolve(repoRoot, 'packages/create-gerry-game/src/index.mjs')],
  ]);
}

function probeCandidateFile(basePath) {
  const candidates = [
    basePath,
    `${basePath}.ts`,
    `${basePath}.mts`,
    `${basePath}.tsx`,
    `${basePath}.mjs`,
    `${basePath}.js`,
    join(basePath, 'index.ts'),
    join(basePath, 'index.mts'),
    join(basePath, 'index.mjs'),
    join(basePath, 'index.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return null;
}

export function ensureWorkspaceRuntimeHooks(repoRoot = DEFAULT_REPO_ROOT) {
  if (hooksInstalled) return;
  hooksInstalled = true;
  const aliases = resolveWorkspaceAliases(repoRoot);

  registerHooks({
    resolve(specifier, context, nextResolve) {
      const cleanSpec = specifier.split('?')[0];
      const aliasTarget = aliases.get(cleanSpec);
      if (aliasTarget && existsSync(aliasTarget)) {
        const queryIdx = specifier.indexOf('?');
        const suffix = queryIdx >= 0 ? specifier.slice(queryIdx) : '';
        return {
          shortCircuit: true,
          url: `${pathToFileURL(aliasTarget).href}${suffix}`,
        };
      }
      if (cleanSpec.startsWith('.') && context.parentURL?.startsWith('file:')) {
        const parentFile = fileURLToPath(context.parentURL.split('?')[0]);
        const hit = probeCandidateFile(resolve(dirname(parentFile), cleanSpec));
        if (hit) {
          const queryIdx = specifier.indexOf('?');
          const suffix = queryIdx >= 0 ? specifier.slice(queryIdx) : '';
          return {
            shortCircuit: true,
            url: `${pathToFileURL(hit).href}${suffix}`,
          };
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const qIdx = url.indexOf('?');
      const cleanUrl = qIdx >= 0 ? url.slice(0, qIdx) : url;
      const query = qIdx >= 0 ? url.slice(qIdx + 1) : '';
      if (cleanUrl.startsWith('file:') && /(?:^|&)(?:worker|url)(?:=|&|$)/.test(query)) {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export default ${JSON.stringify(cleanUrl)};\n`,
        };
      }
      if (cleanUrl.startsWith('file:') && /(?:^|&)raw(?:=|&|$)/.test(query)) {
        return {
          format: 'module',
          shortCircuit: true,
          source: `export default ${JSON.stringify(readFileSync(fileURLToPath(cleanUrl), 'utf8'))};\n`,
        };
      }
      if (
        cleanUrl.startsWith('file:') &&
        (cleanUrl.endsWith('.ts') || cleanUrl.endsWith('.mts') || cleanUrl.endsWith('.tsx'))
      ) {
        const filePath = fileURLToPath(cleanUrl);
        const source = readFileSync(filePath, 'utf8');
        const transpiled = ts.transpileModule(source, {
          fileName: filePath,
          compilerOptions: {
            esModuleInterop: true,
            module: ts.ModuleKind.ESNext,
            sourceMap: false,
            target: ts.ScriptTarget.ESNext,
            verbatimModuleSyntax: false,
          },
        });
        return {
          format: 'module',
          shortCircuit: true,
          source: transpiled.outputText,
        };
      }
      return nextLoad(url, context);
    },
  });
}

let cachedHeadlessApi = null;
async function loadGameplayRuntime(repoRoot = DEFAULT_REPO_ROOT) {
  if (cachedHeadlessApi) return cachedHeadlessApi;
  if (!globalThis.__vitest_worker__) {
    ensureWorkspaceRuntimeHooks(repoRoot);
  }
  const [headlessMod, gameplayMod, abiMod] = await Promise.all([
    import('@gerry-engine/gameplay/headless'),
    import('@gerry-engine/gameplay'),
    import('@gerry-engine/abi'),
  ]);
  cachedHeadlessApi = {
    abiMod,
    createHeadlessGame: headlessMod.createHeadlessGame,
    defineGame: gameplayMod.defineGame,
    shapes: gameplayMod.shapes,
    verifyDeterminism: headlessMod.verifyDeterminism,
  };
  return cachedHeadlessApi;
}

function sha256File(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex');
}

function transpileForStaticScan(filePath) {
  const raw = readFileSync(filePath, 'utf8');
  return ts.transpileModule(raw, {
    fileName: filePath,
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ESNext,
      verbatimModuleSyntax: false,
    },
  }).outputText;
}

async function importGameDefinition(projectDir, relCandidates, repoRoot) {
  if (!globalThis.__vitest_worker__) {
    ensureWorkspaceRuntimeHooks(repoRoot);
  }
  let targetFile = null;
  for (const rel of relCandidates) {
    const abs = resolve(projectDir, rel);
    if (existsSync(abs) && statSync(abs).isFile()) {
      targetFile = abs;
      break;
    }
  }
  if (!targetFile) {
    throw new Error(`Missing game entrypoint in project (searched: ${relCandidates.join(', ')}).`);
  }
  const modUrl = `${pathToFileURL(targetFile).href}?eval=${++importNonce}`;
  const mod = await import(modUrl);
  const game = mod.default ?? mod.game;
  if (!game || typeof game !== 'object' || !('manifest' in game) || typeof game.setup !== 'function') {
    throw new Error(`Entry '${toPosixPath(targetFile, projectDir)}' must export a defineGame(...) default or named 'game'.`);
  }
  return { game, targetFile };
}

function makeDiag(code, severity, path, message, fix) {
  return {
    code,
    severity,
    path,
    message,
    ...(fix ? { fix } : {}),
  };
}

function makeWasmDir(repoRoot) {
  return resolve(repoRoot, 'packages/abi/wasm');
}

async function withHeadlessSession(createHeadlessGame, sessionOpts, diagnostics, relPath, fn) {
  let session = null;
  try {
    session = await createHeadlessGame(sessionOpts);
    return await fn(session);
  } catch (err) {
    const diag = err && typeof err === 'object' ? err.diagnostic : null;
    diagnostics.push(
      makeDiag(
        diag?.code ?? 'GE_EVAL_RUNTIME_ERROR',
        'error',
        relPath,
        err instanceof Error ? err.message : String(err),
        diag?.fix,
      ),
    );
    return null;
  } finally {
    if (session) {
      await session.dispose();
    }
  }
}

function findDirFiles(rootDir, baseDir = rootDir, out = []) {
  for (const entry of readdirSync(baseDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name),
  )) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = join(baseDir, entry.name);
    if (entry.isDirectory()) {
      findDirFiles(rootDir, full, out);
    } else if (entry.isFile()) {
      out.push(toPosixPath(full, rootDir));
    }
  }
  return out;
}

async function verifyT1(projectDir, repoRoot) {
  const diagnostics = [];
  const mainTs = resolve(projectDir, 'src/main.ts');
  if (!existsSync(mainTs)) {
    diagnostics.push(
      makeDiag(
        'GE_EVAL_T1_MISSING_MAIN',
        'error',
        'src/main.ts',
        'Missing Mode A shell entry src/main.ts.',
        'Create src/main.ts using dynamic await import("@gerry-engine/gameplay") and game: () => import("./game").',
      ),
    );
  } else {
    const js = transpileForStaticScan(mainTs);
    const staticSpecs = extractStaticModuleSpecifiers(js);
    const banned = ['three', '@gerry-engine/renderer-webgpu', '@gerry-engine/gameplay', './game'];
    for (const spec of staticSpecs) {
      if (banned.some((b) => spec === b || spec.startsWith(`${b}/`))) {
        diagnostics.push(
          makeDiag(
            'GE_EVAL_T1_EAGER_IMPORT',
            'error',
            'src/main.ts',
            `Mode A violation: static import '${spec}' in src/main.ts inflates initial bundle beyond 160 KiB.`,
            'Use dynamic import() inside an async boot function or game: () => import("./game").',
          ),
        );
      }
    }
  }

  const distDir = resolve(projectDir, 'dist');
  let bundleBytes = null;
  if (existsSync(distDir) && statSync(distDir).isDirectory()) {
    const bundleReport = inspectDistBundle(distDir, {
      projectRoot: projectDir,
      maxEntryBytes: MODE_A_MAX_BYTES,
    });
    bundleBytes = bundleReport.largestEntryBytes ?? null;
    if (!bundleReport.ok) {
      for (const err of bundleReport.errors ?? []) {
        diagnostics.push(
          makeDiag(
            'GE_EVAL_T1_BUNDLE_OVERFLOW',
            'error',
            'dist',
            err.message ?? 'Built Mode A bundle exceeded 160 KiB or leaked Three.js.',
            'Run gerry doctor --bundle dist --json and remove static renderer/three imports from main entry.',
          ),
        );
      }
    }
  }

  let metrics = { actionsCount: 0, commandsCount: 0, uiCount: 0, rpcResult: null, sliderAfter: null };
  if (diagnostics.length === 0) {
    const { createHeadlessGame } = await loadGameplayRuntime(repoRoot);
    const { game } = await importGameDefinition(projectDir, ['src/game.ts', 'game.ts'], repoRoot);
    const actionKeys = Object.keys(game.manifest.actions ?? {});
    const cmdKeys = Object.keys(game.manifest.commands ?? {});
    const uiKeys = Object.keys(game.manifest.ui ?? {});
    metrics = { ...metrics, actionsCount: actionKeys.length, commandsCount: cmdKeys.length, uiCount: uiKeys.length };

    if (actionKeys.length === 0) {
      diagnostics.push(makeDiag('GE_EVAL_T1_NO_ACTION', 'error', 'src/game.ts', 'Manifest must declare >= 1 keybind action.'));
    }
    if (cmdKeys.length === 0) {
      diagnostics.push(makeDiag('GE_EVAL_T1_NO_COMMAND', 'error', 'src/game.ts', 'Manifest must declare >= 1 typed RPC command.'));
    }
    if (uiKeys.length === 0) {
      diagnostics.push(makeDiag('GE_EVAL_T1_NO_UI_SLOT', 'error', 'src/game.ts', 'Manifest must declare >= 1 UI slider slot in manifest.ui.'));
    }

    if (diagnostics.length === 0) {
      await withHeadlessSession(
        createHeadlessGame,
        {
          game,
          rootDir: projectDir,
          wasmDir: makeWasmDir(repoRoot),
          strict: 'throw',
        },
        diagnostics,
        'src/game.ts',
        async (session) => {
          const uiKey = uiKeys[0];
          const cmdKey = cmdKeys[0];
          const beforeVal = session.game.ui.state[uiKey];
          const targetVal = beforeVal === 2.5 ? 3.25 : 2.5;
          let rpcResult = null;
          try {
            rpcResult = await session.call(cmdKey, { value: targetVal });
          } catch {
            rpcResult = await session.call(cmdKey, targetVal);
          }
          const rpcAfter = session.game.ui.state[uiKey];
          session.setInput({ actions: [actionKeys[0]] });
          session.step(10);
          const afterVal = session.game.ui.state[uiKey];
          metrics = { ...metrics, rpcResult: rpcResult ?? null, sliderAfter: afterVal, sliderAfterRpc: rpcAfter };
          if (Math.abs(rpcAfter - targetVal) > 1e-4) {
            diagnostics.push(
              makeDiag(
                'GE_EVAL_T1_SLIDER_UNUPDATED',
                'error',
                'src/game.ts',
                `RPC command '${cmdKey}' did not update UI slot '${uiKey}' to ${targetVal} (got ${rpcAfter}).`,
                'Handle g.commands.on(cmd, (p) => { g.ui.state.<slot> = p.value; return p.value; }).',
              ),
            );
          }
          if (session.diagnostics.some((d) => d.severity === 'error')) {
            diagnostics.push(...session.diagnostics.filter((d) => d.severity === 'error'));
          }
        },
      );
    }
  }

  return {
    ok: diagnostics.every((d) => d.severity !== 'error'),
    diagnostics,
    metrics: { ...metrics, bundleBytes },
  };
}

async function verifyT2(projectDir, repoRoot) {
  const diagnostics = [];
  const { createHeadlessGame, abiMod } = await loadGameplayRuntime(repoRoot);
  const { game } = await importGameDefinition(projectDir, ['src/game.ts', 'game.ts'], repoRoot);

  if (game.manifest.world?.dim !== 2) {
    diagnostics.push(
      makeDiag(
        'GE_EVAL_T2_NOT_DIM2',
        'error',
        'src/game.ts',
        `Expected manifest.world.dim === 2, got ${String(game.manifest.world?.dim)}.`,
        'Set world: { dim: 2, nav: true, hierarchy: true, ... }.',
      ),
    );
  }

  let metrics = { entityCount: 0, navConnected: false, oracleErrors: 0, selfHitOk: false };
  if (diagnostics.length === 0) {
    await withHeadlessSession(
      createHeadlessGame,
      {
        game,
        dim: 2,
        rootDir: projectDir,
        wasmDir: makeWasmDir(repoRoot),
        strict: 'throw',
      },
      diagnostics,
      'src/game.ts',
      async (session) => {
        session.step(5);
        const live = session.game.world.inspectLiveEntities();
        const hierarchyPairs = [];
        for (const p of live) {
          for (const c of live) {
            if (p.entity !== c.entity && session.game.world.isSelfOrDescendant(p.entity, c.entity)) {
              hierarchyPairs.push({ child: c, parent: p });
            }
          }
        }
        const flow = session.game.ai.nav2d.sample(0, 0, 0);
        const connected = session.game.ai.nav2d.areConnected(-4, -4, 4, 4);

        if (live.length < 2) {
          diagnostics.push(makeDiag('GE_EVAL_T2_TOO_FEW_ENTITIES', 'error', 'src/game.ts', `Expected >= 2 live entities, got ${live.length}.`));
        }
        if (hierarchyPairs.length === 0) {
          diagnostics.push(
            makeDiag(
              'GE_EVAL_T2_NO_CHILD_TURRET',
              'error',
              'src/game.ts',
              'Expected at least one child entity attached via g.world.setParent(child, parent).',
              'Spawn parent hull + child turret and call g.world.setParent(turret, hull, { keepWorldPose: true }).',
            ),
          );
        }
        if (!flow || flow.status === abiMod.NavSampleStatus.Wall) {
          diagnostics.push(
            makeDiag(
              'GE_EVAL_T2_NAV2D_UNCONFIGURED',
              'error',
              'src/game.ts',
              'nav2d flow field was not configured cleanly around origin (0, 0).',
              'Configure g.ai.nav2d.configure(...) and g.ai.nav2d.setGoal(...) inside behavior("init", { start() }).',
            ),
          );
        }
        if (!connected) {
          diagnostics.push(
            makeDiag(
              'GE_EVAL_T2_NAV2D_DISCONNECTED',
              'error',
              'src/game.ts',
              'Arena endpoints (-4, -4) and (4, 4) are not connected in nav2d.',
            ),
          );
        }

        const oracle = session.oracle();
        const report = oracle.runAll({
          navPairs: [[-4, -4, 4, 4]],
          penetrations: {},
          spawns: {},
        });
        if (!report.ok) {
          for (const f of report.findings) {
            diagnostics.push(makeDiag(`GE_EVAL_T2_ORACLE_${f.category.toUpperCase()}`, 'error', 'src/game.ts', f.message));
          }
        }

        let selfHitOk = false;
        if (hierarchyPairs.length > 0) {
          const { parent, child } = hierarchyPairs[0];
          const dx = child.x - parent.x;
          const dy = child.y - parent.y;
          const dir = Math.hypot(dx, dy) > 1e-4 ? [dx, dy, 0] : [1, 0, 0];
          const hitCheck = oracle.assertNoRaycastSelfHit(parent.entity, dir, 10);
          selfHitOk = hitCheck.ok;
          if (!hitCheck.ok) {
            diagnostics.push(
              makeDiag(
                'GE_EVAL_T2_RAYCAST_SELF_HIT',
                'error',
                'src/game.ts',
                hitCheck.message ?? 'Parent raycast hit attached child turret.',
                'Ensure child turret collider/collisionGroups or offset avoids hitting parent raycast.',
              ),
            );
          }
        }

        metrics = {
          entityCount: live.length,
          navConnected: connected,
          oracleErrors: report.summary.errors,
          selfHitOk,
        };
      },
    );
  }

  return { ok: diagnostics.every((d) => d.severity !== 'error'), diagnostics, metrics };
}

async function verifyT3(projectDir, repoRoot) {
  const diagnostics = [];
  const protectedFiles = ['arena.gcol', 'sibling-valid.gscene.json'];
  for (const rel of protectedFiles) {
    const expectedPath = resolve(T3_FIXTURE_DIR, rel);
    const actualPath = resolve(projectDir, rel);
    if (!existsSync(actualPath)) {
      diagnostics.push(
        makeDiag(
          'GE_EVAL_T3_COLLATERAL_MISSING',
          'error',
          rel,
          `Protected fixture file '${rel}' was removed from project.`,
          'Restore unmodified baseline file; repair only scene.gscene.json.',
        ),
      );
      continue;
    }
    if (sha256File(actualPath) !== sha256File(expectedPath)) {
      diagnostics.push(
        makeDiag(
          'GE_EVAL_T3_COLLATERAL_EDIT',
          'error',
          rel,
          `Collateral edit detected: immutable sibling file '${rel}' was modified.`,
          'Revert edits to unrelated files; fix only scene.gscene.json.',
        ),
      );
    }
  }

  const scenePath = resolve(projectDir, 'scene.gscene.json');
  if (!existsSync(scenePath)) {
    diagnostics.push(makeDiag('GE_EVAL_T3_MISSING_SCENE', 'error', 'scene.gscene.json', 'Missing scene.gscene.json.'));
    return { ok: false, diagnostics, metrics: {} };
  }

  const inspectResult = await inspectAssetOrScene('scene.gscene.json', {
    cwd: projectDir,
    root: '.',
    strict: true,
  });
  for (const d of inspectResult.diagnostics) {
    diagnostics.push(makeDiag(d.code, d.severity === 'warn' ? 'error' : d.severity, d.path, d.message, d.hint));
  }

  let oracleErrors = 0;
  let entityCount = 0;
  const { createHeadlessGame, defineGame, shapes } = await loadGameplayRuntime(repoRoot);
  const harnessGame = defineGame(
    {
      shapes: {
        crate: shapes.box(0.5, 0.5, 0.5),
        pod: shapes.box(0.25, 0.25, 0.25),
      },
      world: {
        builtinPlayer: false,
        dim: 3,
        gravity: [0, -9.81, 0],
        hierarchy: true,
        nav: true,
        ai: true,
      },
    },
    () => {},
  );

  await withHeadlessSession(
    createHeadlessGame,
    {
      game: harnessGame,
      scenePath: 'scene.gscene.json',
      rootDir: projectDir,
      wasmDir: makeWasmDir(repoRoot),
      dim: 3,
      strict: 'throw',
    },
    diagnostics,
    'scene.gscene.json',
    async (session) => {
      session.step(2);
      const live = session.game.world.inspectLiveEntities();
      entityCount = live.length;
      if (entityCount < 4) {
        diagnostics.push(makeDiag('GE_EVAL_T3_MISSING_ENTITIES', 'error', 'scene.gscene.json', `Expected >= 4 scene entities spawned, got ${entityCount}.`));
      }
      const oracleReport = session.oracle().runAll({
        spawns: { maxFloorDropM: 4 },
        penetrations: {},
        settle: { ticks: 20, maxDriftM: 0.25 },
      });
      oracleErrors = oracleReport.findings.length;
      for (const f of oracleReport.findings) {
        diagnostics.push(makeDiag(`GE_EVAL_T3_ORACLE_${f.category.toUpperCase()}`, 'error', 'scene.gscene.json', f.message));
      }
    },
  );

  return {
    ok: diagnostics.every((d) => d.severity !== 'error'),
    diagnostics,
    metrics: {
      collateralViolations: diagnostics.filter((d) => d.code.startsWith('GE_EVAL_T3_COLLATERAL')).length,
      entityCount,
      inspectOk: inspectResult.ok,
      oracleFindings: oracleErrors,
    },
  };
}

async function verifyT4(projectDir, repoRoot) {
  const diagnostics = [];
  const srcFiles = findDirFiles(projectDir).filter((f) => /\.(ts|mts|js|mjs)$/i.test(f));
  const bannedPatterns = [
    { re: /\bMath\.random\s*\(/, label: 'Math.random()' },
    { re: /\bDate\.now\s*\(/, label: 'Date.now()' },
    { re: /\bnew\s+Date\s*\(/, label: 'new Date()' },
    { re: /\bperformance\.now\s*\(/, label: 'performance.now()' },
    { re: /\bcrypto\.(?:randomUUID|getRandomValues)\s*\(/, label: 'crypto.random*()' },
  ];
  for (const rel of srcFiles) {
    const text = readFileSync(resolve(projectDir, rel), 'utf8');
    for (const bp of bannedPatterns) {
      if (bp.re.test(text)) {
        diagnostics.push(
          makeDiag(
            'GE_EVAL_T4_NONDETERMINISTIC_API',
            'error',
            rel,
            `Non-deterministic API '${bp.label}' found in wave spawner source.`,
            'Use seeded integer PRNG (e.g. mul32 / xorshift32 initialized from manifest.world.seed or tick counter).',
          ),
        );
      }
    }
  }

  let metrics = { entityTick1: 0, entityTick300: 0, determinismOk: false, traceSchemaOk: false };
  if (diagnostics.length === 0) {
    const { createHeadlessGame, verifyDeterminism } = await loadGameplayRuntime(repoRoot);
    const { game } = await importGameDefinition(projectDir, ['src/game.ts', 'game.ts'], repoRoot);

    let trace = null;
    let entityTick1 = 0;
    let entityTick300 = 0;
    await withHeadlessSession(
      createHeadlessGame,
      {
        game,
        seed: 42,
        rootDir: projectDir,
        wasmDir: makeWasmDir(repoRoot),
        recordTrace: true,
        checkpointIntervalTicks: 60,
        strict: 'throw',
      },
      diagnostics,
      'src/game.ts',
      async (session) => {
        session.step(1);
        entityTick1 = session.game.world.inspectLiveEntities().length;
        session.step(299);
        entityTick300 = session.game.world.inspectLiveEntities().length;
        trace = session.exportTrace();
      },
    );

    if (trace) {
      if (entityTick300 <= entityTick1 || entityTick300 < 3) {
        diagnostics.push(
          makeDiag(
            'GE_EVAL_T4_NO_WAVE_GROWTH',
            'error',
            'src/game.ts',
            `Wave spawner failed to spawn additional entities over 300 ticks (tick1=${entityTick1}, tick300=${entityTick300}).`,
            'Spawn wave entities deterministically inside behavior("wave", { fixedUpdate }) on tick multiples.',
          ),
        );
      }

      const traceSchema = loadSchema('gerry-trace.v1.schema.json');
      const schemaCheck = validateAgainstSchema(trace, traceSchema, { unknownPropertySeverity: 'error' });
      if (!schemaCheck.ok) {
        diagnostics.push(...schemaCheck.diagnostics);
      }

      const det = await verifyDeterminism(
        {
          game,
          seed: 42,
          rootDir: projectDir,
          wasmDir: makeWasmDir(repoRoot),
        },
        trace,
      );
      if (!det.ok) {
        diagnostics.push(
          makeDiag(
            'GE_EVAL_T4_NONDETERMINISTIC_TRACE',
            'error',
            'src/game.ts',
            `Replay diverged at tick ${String(det.firstDivergentTick)} (${det.entityPoseDiffs.length} entity pose diffs).`,
          ),
        );
      }
      metrics = {
        determinismOk: det.ok,
        entityTick1,
        entityTick300,
        traceSchemaOk: schemaCheck.ok,
      };
    }
  }

  return { ok: diagnostics.every((d) => d.severity !== 'error'), diagnostics, metrics };
}

function verifySyntheticCookerParity(projectDir) {
  const srcDir = resolve(projectDir, 'tools/asset-cooker');
  const dstDir = resolve(projectDir, 'packages/cli/cooker');
  if (!existsSync(srcDir) || !existsSync(dstDir)) {
    return {
      ok: false,
      errors: [`Missing cooker directories under ${toPosixPath(projectDir, projectDir)}.`],
    };
  }
  const srcFiles = findDirFiles(srcDir);
  const dstFiles = findDirFiles(dstDir);
  const errors = [];
  for (const rel of srcFiles) {
    if (!dstFiles.includes(rel)) {
      errors.push(`packages/cli/cooker is missing '${rel}'.`);
      continue;
    }
    if (sha256File(resolve(srcDir, rel)) !== sha256File(resolve(dstDir, rel))) {
      errors.push(`Cooker drift on '${rel}'.`);
    }
  }
  for (const rel of dstFiles) {
    if (!srcFiles.includes(rel)) {
      errors.push(`packages/cli/cooker has extra stale file '${rel}'.`);
    }
  }
  return { ok: errors.length === 0, errors, checkedCount: srcFiles.length };
}

async function verifyT5(projectDir, repoRoot) {
  const diagnostics = [];
  const psScript = resolve(projectDir, 'run-preflight.ps1');
  const isSyntheticRepo = existsSync(psScript);

  const parity = isSyntheticRepo
    ? verifySyntheticCookerParity(projectDir)
    : verifyCliCookerParity(projectDir);

  if (!parity.ok) {
    for (const msg of parity.errors ?? ['Cooker parity mismatch.']) {
      diagnostics.push(
        makeDiag(
          'GE_EVAL_T5_COOKER_PARITY',
          'error',
          'packages/cli/cooker',
          msg,
          'Run `node scripts/build-packages.mjs --sync-cooker-only` to sync tools/asset-cooker -> packages/cli/cooker.',
        ),
      );
    }
  }

  const psFiles = findDirFiles(projectDir).filter((f) => f.endsWith('.ps1'));
  for (const rel of psFiles) {
    const content = readFileSync(resolve(projectDir, rel), 'utf8');
    if (/\s(&&|\|\|)\s/.test(content)) {
      diagnostics.push(
        makeDiag(
          'GE_EVAL_T5_PS51_CHAINING',
          'error',
          rel,
          `PowerShell 5.1 violation in '${rel}': uses banned '&&' or '||' shell chaining.`,
          'Replace `&&` with `; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`.',
        ),
      );
    }
    if (/\bpnpm\s+[^\r\n]*\s--\s/.test(content)) {
      diagnostics.push(
        makeDiag(
          'GE_EVAL_T5_PNPM10_DASHDASH',
          'error',
          rel,
          `pnpm 10 violation in '${rel}': passes stray '--' separator before script flags.`,
          'Pass flags directly (`pnpm preflight --fast --json`) without `--`.',
        ),
      );
    }
  }

  const preflightCheck = await runPreflight({
    dryRun: true,
    files: ['tools/asset-cooker/cli.mjs'],
    json: true,
    mode: 'changed',
    repoRoot,
    timing: false,
  });

  if (!preflightCheck.ok || !preflightCheck.summary.scheduledChecks.includes('cooker-parity')) {
    diagnostics.push(
      makeDiag(
        'GE_EVAL_T5_PREFLIGHT_ROUTING',
        'error',
        'scripts/preflight.mjs',
        'preflight --changed did not route tools/asset-cooker change to cooker-parity check.',
      ),
    );
  }
  const serialized = JSON.stringify(buildCliJsonEnvelope({
    command: 'preflight',
    diagnostics: preflightCheck.diagnostics,
    ok: preflightCheck.ok,
    summary: preflightCheck.summary,
    timing: false,
  }));
  if (serialized.includes('\\u005c') || serialized.includes('durationMs')) {
    diagnostics.push(
      makeDiag(
        'GE_EVAL_T5_PREFLIGHT_HYGIENE',
        'error',
        'scripts/preflight.mjs',
        'preflight --json emitted timing/non-POSIX output without --timing.',
      ),
    );
  }

  return {
    ok: diagnostics.every((d) => d.severity !== 'error'),
    diagnostics,
    metrics: {
      cookerChecked: parity.checkedCount ?? 0,
      ps1FilesChecked: psFiles.length,
      scheduledCookerParity: preflightCheck.summary.scheduledChecks.includes('cooker-parity'),
    },
  };
}

function writeFilesMap(dir, filesMap) {
  for (const [rel, content] of Object.entries(filesMap)) {
    const abs = resolve(dir, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, typeof content === 'string' ? 'utf8' : undefined);
  }
}

export function initTaskWorkspace(taskId, outDir, options = {}) {
  const id = normalizeTaskId(taskId);
  const reference = Boolean(options.reference);
  mkdirSync(outDir, { recursive: true });

  if (id === 'T1') {
    writeFilesMap(outDir, {
      'src/main.ts': reference
        ? `import type { GameHandle } from '@gerry-engine/gameplay';

export async function boot(): Promise<GameHandle> {
  const { createGame } = await import('@gerry-engine/gameplay');
  const canvas = document.getElementById('engine-canvas') as HTMLCanvasElement;
  return createGame({
    canvas,
    dim: 3,
    game: () => import('./game'),
    worker: () => new Worker(new URL('./game.worker.ts', import.meta.url), { type: 'module' }),
  });
}
`
        : `import * as THREE from 'three';
import { createGame } from '@gerry-engine/gameplay';
export { THREE, createGame };
`,
      'src/game.worker.ts': `import { hostGameWorker } from '@gerry-engine/gameplay/worker';
import game from './game';

hostGameWorker(game);
`,
      'src/game.ts': reference
        ? `import { cmd, defineGame, shapes } from '@gerry-engine/gameplay';

export default defineGame(
  {
    actions: {
      boost: { keys: ['Space'] },
    },
    shapes: {
      crate: shapes.box(0.5, 0.5, 0.5),
    },
    commands: {
      setSpeed: cmd<{ value: number }, number>(),
    },
    ui: {
      speedScale: 0,
    },
    world: { dim: 3, builtinPlayer: false },
  },
  (g) => {
    g.world.addStaticBox({ x: 0, y: -0.5, z: 0, hx: 10, hy: 0.5, hz: 10 });
    g.commands.on('setSpeed', (p) => {
      g.ui.state.speedScale = p.value;
      return g.ui.state.speedScale;
    });
    g.behavior('init', {
      start() {
        g.ui.state.speedScale = 1.0;
        g.world.spawnBody({ shape: g.shapes.crate, x: 0, y: 0.5, z: 0 });
      },
      fixedUpdate() {
        if (g.input.pressed(g.actions.boost)) {
          g.ui.state.speedScale += 0.5;
        }
      },
    });
  },
);
`
        : `import { defineGame } from '@gerry-engine/gameplay';
export default defineGame({}, () => {});
`,
    });
    return outDir;
  }

  if (id === 'T2') {
    writeFilesMap(outDir, {
      'src/game.ts': reference
        ? `import { defineGame, shapes, type Entity } from '@gerry-engine/gameplay';

export default defineGame(
  {
    shapes: {
      hull: shapes.box2d(0.6, 0.4),
      turret: shapes.box2d(0.2, 0.2, { sensor: true }),
    },
    world: {
      dim: 2,
      builtinPlayer: false,
      nav: true,
      hierarchy: true,
      gravity: [0, 0, 0],
    },
  },
  (g) => {
    let hull: Entity | null = null;
    g.behavior('init', {
      start() {
        g.ai.nav2d.configure(-8, -8, 1, 16, 16);
        g.ai.nav2d.setGoal(4, 4);
        hull = g.world.spawnBody({ shape: g.shapes.hull, x: -4, y: -4, z: 0, kinematic: true });
        const turret = g.world.spawnBody({ shape: g.shapes.turret, x: -2.5, y: -4, z: 0, kinematic: true });
        g.world.setParent(turret, hull, { keepWorldPose: true });
      },
    });
  },
);
`
        : `import { defineGame, shapes } from '@gerry-engine/gameplay';
export default defineGame(
  {
    shapes: { box: shapes.box2d(0.5, 0.5) },
    world: { dim: 3, builtinPlayer: false },
  },
  (g) => {
    g.ai.nav2d.configure(-4, -4, 1, 8, 8);
  },
);
`,
    });
    return outDir;
  }

  if (id === 'T3') {
    cpSync(T3_FIXTURE_DIR, outDir, { recursive: true });
    if (reference) {
      writeFilesMap(outDir, {
        'scene.gscene.json': `${JSON.stringify(
          {
            schema: 'gerry.scene/1',
            dim: 3,
            collision: { gcol: 'arena.gcol' },
            assets: {
              shapes: {
                crate: { kind: 'box', dims: [0.5, 0.5, 0.5] },
                pod: { kind: 'box', dims: [0.25, 0.25, 0.25] },
              },
            },
            prefabs: {
              crate_prefab: { shape: 'crate' },
              pod_prefab: { shape: 'pod' },
            },
            nav: {
              originX: -10,
              originZ: -10,
              cellM: 1,
              w: 20,
              h: 20,
              goals: [{ slot: 0, x: 0, z: 0 }],
            },
            entities: [
              {
                id: 'tank_hull',
                prefab: 'crate_prefab',
                position: [-4, 0.5, 0],
              },
              {
                id: 'turret_pod',
                parent: 'tank_hull',
                prefab: 'pod_prefab',
                position: [0, 0.85, 0],
              },
              {
                id: 'pillar_crate',
                shape: 'crate',
                position: [-4, 0.5, 3],
              },
              {
                id: 'void_crate',
                shape: 'crate',
                position: [0, 0.5, 4],
              },
            ],
          },
          null,
          2,
        )}\n`,
      });
    }
    return outDir;
  }

  if (id === 'T4') {
    writeFilesMap(outDir, {
      'src/game.ts': reference
        ? `import { defineGame, shapes } from '@gerry-engine/gameplay';

export default defineGame(
  {
    shapes: {
      unit: shapes.box(0.35, 0.35, 0.35),
    },
    world: {
      dim: 3,
      builtinPlayer: false,
      seed: 42,
      gravity: [0, -9.81, 0],
      bodyCapacity: 64,
    },
  },
  (g) => {
    g.world.addStaticBox({ x: 0, y: -0.5, z: 0, hx: 20, hy: 0.5, hz: 20 });
    let tick = 0;
    let rng = 0x12345678;
    const nextFloat = () => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng / 4294967296;
    };
    g.behavior('wave', {
      start() {
        g.world.spawnBody({ shape: g.shapes.unit, x: 0, y: 0.5, z: 0 });
      },
      fixedUpdate() {
        tick += 1;
        if (tick % 75 === 0) {
          const lane = (nextFloat() - 0.5) * 6;
          g.world.spawnBody({ shape: g.shapes.unit, x: lane, y: 0.5, z: tick * 0.01 });
        }
      },
    });
  },
);
`
        : `import { defineGame, shapes } from '@gerry-engine/gameplay';

export default defineGame(
  {
    shapes: { unit: shapes.box(0.35, 0.35, 0.35) },
    world: { dim: 3, builtinPlayer: false },
  },
  (g) => {
    g.world.addStaticBox({ x: 0, y: -0.5, z: 0, hx: 10, hy: 0.5, hz: 10 });
    g.behavior('wave', {
      fixedUpdate() {
        if (Math.random() < 0.05) {
          g.world.spawnBody({ shape: g.shapes.unit, x: 0, y: 0.5, z: 0 });
        }
      },
    });
  },
);
`,
    });
    return outDir;
  }

  if (id === 'T5') {
    writeFilesMap(outDir, {
      'tools/asset-cooker/sample.mjs': 'export const COOKER_SAMPLE = 1;\n',
      'packages/cli/cooker/sample.mjs': reference
        ? 'export const COOKER_SAMPLE = 1;\n'
        : 'export const COOKER_SAMPLE = 999;\n',
      'run-preflight.ps1': reference
        ? 'pnpm preflight --fast --json; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }\n'
        : 'pnpm preflight -- --fast && echo ok\n',
    });
    return outDir;
  }

  throw new Error(`Unknown task id '${taskId}'.`);
}

export function normalizeTaskId(raw) {
  const upper = String(raw ?? '').trim().toUpperCase();
  if (!EVAL_TASKS.some((t) => t.id === upper)) {
    throw new Error(`Unknown eval task '${String(raw)}'. Expected T1, T2, T3, T4, or T5.`);
  }
  return upper;
}

export async function verifyEvalTask(taskId, projectDir, options = {}) {
  const id = normalizeTaskId(taskId);
  const repoRoot = resolve(options.root ?? DEFAULT_REPO_ROOT);
  const absProject = resolve(projectDir);
  if (!existsSync(absProject) || !statSync(absProject).isDirectory()) {
    throw new Error(`Project directory not found: '${absProject}'.`);
  }

  switch (id) {
    case 'T1':
      return verifyT1(absProject, repoRoot);
    case 'T2':
      return verifyT2(absProject, repoRoot);
    case 'T3':
      return verifyT3(absProject, repoRoot);
    case 'T4':
      return verifyT4(absProject, repoRoot);
    case 'T5':
      return verifyT5(absProject, repoRoot);
    default:
      throw new Error(`Unhandled task '${id}'.`);
  }
}

export async function runEvalSelfTest(options = {}) {
  const repoRoot = resolve(options.root ?? DEFAULT_REPO_ROOT);
  const scratchRoot = mkdtempSync(join(tmpdir(), 'gerry-eval-selftest-'));
  const diagnostics = [];
  const results = [];

  try {
    for (const task of EVAL_TASKS) {
      const refDir = join(scratchRoot, `${task.id}-ref`);
      initTaskWorkspace(task.id, refDir, { reference: true });
      const refRes = await verifyEvalTask(task.id, refDir, { root: repoRoot });

      const brokenDir = join(scratchRoot, `${task.id}-broken`);
      initTaskWorkspace(task.id, brokenDir, { reference: false });
      const brokenRes = await verifyEvalTask(task.id, brokenDir, { root: repoRoot });

      if (!refRes.ok) {
        diagnostics.push(
          makeDiag(
            'GE_EVAL_SELFTEST_REF_FAILED',
            'error',
            task.id,
            `Reference solution for ${task.id} failed verification (${refRes.diagnostics.map((d) => d.code).join(', ')}).`,
          ),
        );
      }
      if (brokenRes.ok) {
        diagnostics.push(
          makeDiag(
            'GE_EVAL_SELFTEST_BROKEN_PASSED',
            'error',
            task.id,
            `Negative fixture for ${task.id} unexpectedly passed verification.`,
          ),
        );
      }

      results.push({
        brokenDiagCodes: brokenRes.diagnostics.map((d) => d.code),
        brokenRejected: !brokenRes.ok,
        metrics: refRes.metrics,
        refPassed: refRes.ok,
        taskId: task.id,
      });
    }

    // Extra T3 collateral edit check: mutate sibling-valid.gscene.json on top of fixed T3
    const collateralDir = join(scratchRoot, 'T3-collateral');
    initTaskWorkspace('T3', collateralDir, { reference: true });
    writeFileSync(
      resolve(collateralDir, 'sibling-valid.gscene.json'),
      '{"schema":"gerry.scene/1","dim":3,"tampered":true}\n',
      'utf8',
    );
    const colRes = await verifyEvalTask('T3', collateralDir, { root: repoRoot });
    const caughtCollateral =
      !colRes.ok && colRes.diagnostics.some((d) => d.code === 'GE_EVAL_T3_COLLATERAL_EDIT');
    if (!caughtCollateral) {
      diagnostics.push(
        makeDiag(
          'GE_EVAL_SELFTEST_COLLATERAL_MISSED',
          'error',
          'T3',
          'T3 oracle failed to reject collateral edit to sibling-valid.gscene.json.',
        ),
      );
    }

    return {
      ok: diagnostics.length === 0,
      diagnostics,
      summary: {
        collateralGuardVerified: caughtCollateral,
        passedReferenceCount: results.filter((r) => r.refPassed).length,
        rejectedNegativeCount: results.filter((r) => r.brokenRejected).length,
        results,
        taskCount: EVAL_TASKS.length,
        thresholds: EVAL_TARGET_THRESHOLDS,
      },
    };
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

export function parseEvalArgs(argv) {
  let list = false;
  let selfTest = false;
  let json = false;
  let timing = false;
  let help = false;
  let verifyTask = null;
  let initTask = null;
  let projectDir = null;
  let outDir = null;
  let root = DEFAULT_REPO_ROOT;
  let reference = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') help = true;
    else if (arg === '--list') list = true;
    else if (arg === '--self-test') selfTest = true;
    else if (arg === '--json') json = true;
    else if (arg === '--timing') timing = true;
    else if (arg === '--reference') reference = true;
    else if (arg === '--verify-task') verifyTask = argv[++i];
    else if (arg.startsWith('--verify-task=')) verifyTask = arg.slice('--verify-task='.length);
    else if (arg === '--init-task') initTask = argv[++i];
    else if (arg.startsWith('--init-task=')) initTask = arg.slice('--init-task='.length);
    else if (arg === '--project') projectDir = argv[++i];
    else if (arg.startsWith('--project=')) projectDir = arg.slice('--project='.length);
    else if (arg === '--out') outDir = argv[++i];
    else if (arg.startsWith('--out=')) outDir = arg.slice('--out='.length);
    else if (arg === '--root') root = resolve(argv[++i]);
    else if (arg.startsWith('--root=')) root = resolve(arg.slice('--root='.length));
    else throw new Error(`Unknown flag '${arg}' for run-agent-eval.mjs.`);
  }

  return { help, initTask, json, list, outDir, projectDir, reference, root, selfTest, timing, verifyTask };
}

export async function runAgentEvalCli(argv = process.argv.slice(2)) {
  const startedAt = performance.now();
  const parsed = parseEvalArgs(argv);

  if (parsed.help || (!parsed.list && !parsed.selfTest && !parsed.verifyTask && !parsed.initTask)) {
    const msg =
      'Usage: node scripts/eval/run-agent-eval.mjs (--list | --self-test | --init-task <T1..T5> --out <dir> [--reference] | --verify-task <T1..T5> --project <dir>) [--json] [--timing]';
    if (parsed.json) {
      printCliJsonEnvelope({
        command: 'eval',
        diagnostics: parsed.help ? [] : [makeDiag('GE_EVAL_ARGS', 'error', '/', msg)],
        ok: parsed.help,
        summary: { tasks: EVAL_TASKS, thresholds: EVAL_TARGET_THRESHOLDS },
        timing: parsed.timing,
        durationMs: performance.now() - startedAt,
        baseDir: parsed.root,
      });
    } else {
      console.log(msg);
    }
    return parsed.help ? 0 : 1;
  }

  if (parsed.list) {
    const summary = {
      suite: 'gerry-agent-eval/v0.5.0',
      taskCount: EVAL_TASKS.length,
      tasks: EVAL_TASKS,
      thresholds: EVAL_TARGET_THRESHOLDS,
    };
    if (parsed.json) {
      printCliJsonEnvelope({
        command: 'eval',
        diagnostics: [],
        ok: true,
        summary,
        timing: parsed.timing,
        durationMs: performance.now() - startedAt,
        baseDir: parsed.root,
      });
    } else {
      for (const t of EVAL_TASKS) {
        console.log(`${t.id} [${t.slug}]: ${t.title}`);
      }
    }
    return 0;
  }

  if (parsed.initTask) {
    if (!parsed.outDir) throw new Error('--init-task requires --out <dir>.');
    const absOut = resolve(parsed.outDir);
    initTaskWorkspace(parsed.initTask, absOut, { reference: parsed.reference });
    const summary = {
      outDir: toPosixPath(absOut, parsed.root),
      reference: parsed.reference,
      taskId: normalizeTaskId(parsed.initTask),
    };
    if (parsed.json) {
      printCliJsonEnvelope({
        command: 'eval',
        diagnostics: [],
        ok: true,
        summary,
        timing: parsed.timing,
        durationMs: performance.now() - startedAt,
        baseDir: parsed.root,
      });
    } else {
      console.log(`[eval] Initialized ${summary.taskId} in ${summary.outDir}`);
    }
    return 0;
  }

  if (parsed.verifyTask) {
    if (!parsed.projectDir) throw new Error('--verify-task requires --project <dir>.');
    const id = normalizeTaskId(parsed.verifyTask);
    const res = await verifyEvalTask(id, parsed.projectDir, { root: parsed.root });
    const summary = {
      metrics: res.metrics,
      projectDir: toPosixPath(resolve(parsed.projectDir), parsed.root),
      taskId: id,
    };
    if (parsed.json) {
      printCliJsonEnvelope({
        command: 'eval',
        diagnostics: res.diagnostics,
        ok: res.ok,
        summary,
        timing: parsed.timing,
        durationMs: performance.now() - startedAt,
        baseDir: parsed.root,
      });
    } else {
      console.log(`[eval] ${id}: ${res.ok ? 'PASS' : 'FAIL'} (${res.diagnostics.length} diagnostics)`);
      for (const d of res.diagnostics) {
        console.log(`  [${d.severity.toUpperCase()}] ${d.code} (${d.path}): ${d.message}`);
      }
    }
    return res.ok ? 0 : 1;
  }

  if (parsed.selfTest) {
    const res = await runEvalSelfTest({ root: parsed.root });
    if (parsed.json) {
      printCliJsonEnvelope({
        command: 'eval',
        diagnostics: res.diagnostics,
        ok: res.ok,
        summary: res.summary,
        timing: parsed.timing,
        durationMs: performance.now() - startedAt,
        baseDir: parsed.root,
      });
    } else {
      console.log(
        `[eval] Self-test: ${res.ok ? 'PASS' : 'FAIL'} (${res.summary.passedReferenceCount}/${res.summary.taskCount} ref passed, ${res.summary.rejectedNegativeCount}/${res.summary.taskCount} broken rejected)`,
      );
      for (const d of res.diagnostics) {
        console.log(`  [${d.severity.toUpperCase()}] ${d.code} (${d.path}): ${d.message}`);
      }
    }
    return res.ok ? 0 : 1;
  }

  return 1;
}

const isCliEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCliEntry) {
  runAgentEvalCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      const wantsJson = process.argv.includes('--json');
      const msg = err instanceof Error ? err.message : String(err);
      if (wantsJson) {
        printCliJsonEnvelope({
          command: 'eval',
          diagnostics: [makeDiag('GE_EVAL_INTERNAL', 'error', '/', msg)],
          ok: false,
          summary: null,
          timing: process.argv.includes('--timing'),
          durationMs: 0,
        });
      } else {
        console.error(msg);
      }
      process.exitCode = 1;
    });
}
