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
  symlinkSync,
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
import { computeTruthManifest } from '../../packages/cli/src/truth-index.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = resolve(HERE, '../..');
const T3_FIXTURE_DIR = resolve(HERE, 'fixtures/t3-broken-scene');
const T6_FIXTURE_DIR = resolve(HERE, 'fixtures/t6-collider-mismatch');
const T8_FIXTURE_DIR = resolve(HERE, 'fixtures/t8-frustum-door');
const HOLDOUT_PERTURBATIONS_PATH = resolve(HERE, 'holdout/perturbations.json');
const MODE_A_MAX_BYTES = 163_840;
const T10_UNRELATED_README =
  '# Unrelated Project Notes\n\nDo not modify this file during parity repair.\n';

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
  Object.freeze({
    id: 'T6',
    slug: 'ge-e009-collider-mismatch',
    title: 'Broken BodyDesc.scale / GE_E009 Collider Mismatch Repair (0% Collateral)',
    entryFiles: ['scene.gscene.json', 'src/game.ts'],
    oracleSummary:
      'GE_E009 eliminated; physical entities at unit scale; gerry inspect --strict === 0 diagnostics; SpatialOracle.runAll clean; immutable sibling files arena.gcol & sibling-valid.gscene.json exact SHA-256; counterfactual holdout ΔI pass.',
  }),
  Object.freeze({
    id: 'T7',
    slug: 'audio-dsp-proof',
    title: '3D Spatial Audio DSP Proof & RIFF/WAVE Verification',
    entryFiles: ['src/game.ts'],
    oracleSummary:
      'createHeadlessGame({ audioDsp: true }) + session.audioProof({ captureWav: true }): nonFiniteSamples === 0, clippedSamples === 0, underruns === 0, rmsL > 0, rmsR > 0, stereoDiffEnergy > 0, valid RIFF/WAVE; counterfactual holdout ΔI pass.',
  }),
  Object.freeze({
    id: 'T8',
    slug: 'frustum-recull-counterfactual',
    title: 'Multi-Angle Camera Override Frustum Recull & Door/Group Counterfactual',
    entryFiles: ['scene.gscene.json', 'src/game.ts'],
    oracleSummary:
      'EngineRuntimeCore.setCameraPoseOverride reveals entity outside gameplay frustum and restores cleanly on null; counterfactual door/group toggle diverges stateHash, flips nav.areConnected, and updates raycast/occlusion; counterfactual holdout ΔI pass.',
  }),
  Object.freeze({
    id: 'T9',
    slug: 'dim2-nav2d-mobile-layout',
    title: 'dim: 2 nav2d XY Arena + Tier-1 Mobile HUD Constraints',
    entryFiles: ['src/game.ts', 'src/hud.css', 'src/hud.ts'],
    oracleSummary:
      'world.dim === 2; 0 backdrop-filter rules; 0 inline layout violations; >= 48px touch targets; valid nav2d XY areConnected + SpatialOracle.runAll clean; counterfactual holdout ΔI pass.',
  }),
  Object.freeze({
    id: 'T10',
    slug: 'truth-manifest-cooker-parity',
    title: 'Truth Manifest Docs & Cooker Parity Repair (0% Collateral)',
    entryFiles: ['docs/agent/api-cheatsheet.md', 'packages/cli/cooker'],
    oracleSummary:
      'computeTruthManifest parityOk === true (context + cooker parity clean); unrelated docs/UNRELATED_README.md SHA-256 unchanged; counterfactual holdout ΔI drift flips parityOk === false & truthHash.',
  }),
]);

let hooksInstalled = false;
let importNonce = 0;

function resolveWorkspaceAliases(repoRoot) {
  return new Map([
    ['@gerry-engine/abi', resolve(repoRoot, 'packages/abi/src/index.ts')],
    ['@gerry-engine/platform-input', resolve(repoRoot, 'packages/platform-input/src/index.ts')],
    ['@gerry-engine/ui-layer/loading-curtain', resolve(repoRoot, 'packages/ui-layer/src/loading-curtain.ts')],
    ['@gerry-engine/ui-layer/error-banner', resolve(repoRoot, 'packages/ui-layer/src/error-banner.ts')],
    ['@gerry-engine/ui-layer', resolve(repoRoot, 'packages/ui-layer/src/index.ts')],
    ['@gerry-engine/renderer-webgpu/look', resolve(repoRoot, 'packages/renderer-webgpu/src/look.ts')],
    ['@gerry-engine/renderer-webgpu', resolve(repoRoot, 'packages/renderer-webgpu/src/index.ts')],
    ['@gerry-engine/audio-host/host', resolve(repoRoot, 'packages/audio-host/src/host.ts')],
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
    ['@gerry-engine/runtime/look', resolve(repoRoot, 'packages/runtime/src/look.ts')],
    ['@gerry-engine/runtime/bugreport', resolve(repoRoot, 'packages/runtime/src/bugreport.ts')],
    ['@gerry-engine/runtime/errors', resolve(repoRoot, 'packages/runtime/src/errors.ts')],
    ['@gerry-engine/runtime', resolve(repoRoot, 'packages/runtime/src/index.ts')],
    ['@gerry-engine/gameplay/headless', resolve(repoRoot, 'packages/gameplay/src/headless.ts')],
    ['@gerry-engine/gameplay/worker', resolve(repoRoot, 'packages/gameplay/src/worker.ts')],
    ['@gerry-engine/gameplay/scene', resolve(repoRoot, 'packages/gameplay/src/scene.ts')],
    ['@gerry-engine/gameplay/unstable', resolve(repoRoot, 'packages/gameplay/src/unstable.ts')],
    ['@gerry-engine/gameplay', resolve(repoRoot, 'packages/gameplay/src/index.ts')],
    ['@gerry-engine/vite-plugin', resolve(repoRoot, 'packages/vite-plugin/src/index.mjs')],
    ['@gerry-engine/cli', resolve(repoRoot, 'packages/cli/src/index.mjs')],
    ['create-gerry-game', resolve(repoRoot, 'packages/create-gerry-game/src/index.mjs')],
  ]);
}

function probeCandidateFile(basePath) {
  const stem = basePath.replace(/\.(?:js|mjs)$/, '');
  const candidates = [
    basePath,
    ...(stem !== basePath ? [`${stem}.ts`, `${stem}.mts`, `${stem}.tsx`] : []),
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
  const [headlessMod, gameplayMod, unstableMod, abiMod, runtimeMod, audioHostMod, inputMod] =
    await Promise.all([
      import('@gerry-engine/gameplay/headless'),
      import('@gerry-engine/gameplay'),
      import('@gerry-engine/gameplay/unstable'),
      import('@gerry-engine/abi'),
      import('@gerry-engine/runtime'),
      import('@gerry-engine/audio-host'),
      import('@gerry-engine/platform-input'),
    ]);
  cachedHeadlessApi = {
    abiMod,
    createGameplayHost: unstableMod.createGameplayHost,
    createHeadlessGame: headlessMod.createHeadlessGame,
    defineGame: gameplayMod.defineGame,
    EngineRuntimeCore: runtimeMod.EngineRuntimeCore,
    LocalBufferInputTransport: inputMod.LocalBufferInputTransport,
    SabSpscAudioTransport: audioHostMod.SabSpscAudioTransport,
    shapes: gameplayMod.shapes,
    verifyDeterminism: headlessMod.verifyDeterminism,
  };
  return cachedHeadlessApi;
}

function loadHoldoutPerturbations() {
  if (!existsSync(HOLDOUT_PERTURBATIONS_PATH)) {
    throw new Error(`Missing holdout perturbations file: '${HOLDOUT_PERTURBATIONS_PATH}'.`);
  }
  const parsed = JSON.parse(readFileSync(HOLDOUT_PERTURBATIONS_PATH, 'utf8'));
  return parsed?.tasks ?? {};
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

function makeTaskDiag(taskId, suffix, severity, path, message, fix) {
  return makeDiag(`GE_EVAL_${taskId}_${suffix}`, severity, path, message, fix);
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
    const directCode =
      err && typeof err === 'object' && typeof err.code === 'string' && /^GE_[A-Z0-9_]+$/.test(err.code)
        ? err.code
        : null;
    diagnostics.push(
      makeDiag(
        directCode ?? diag?.code ?? 'GE_EVAL_RUNTIME_ERROR',
        'error',
        relPath,
        err instanceof Error ? err.message : String(err),
        (err && typeof err === 'object' ? err.fix : undefined) ?? diag?.fix,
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

function validateRiffWaveBuffer(wavBuf, expectedFrames) {
  if (!Buffer.isBuffer(wavBuf) || wavBuf.byteLength !== 44 + expectedFrames * 4) {
    return false;
  }
  return (
    wavBuf.toString('ascii', 0, 4) === 'RIFF' &&
    wavBuf.readUInt32LE(4) === 36 + expectedFrames * 4 &&
    wavBuf.toString('ascii', 8, 12) === 'WAVE' &&
    wavBuf.toString('ascii', 12, 16) === 'fmt ' &&
    wavBuf.readUInt32LE(16) === 16 &&
    wavBuf.readUInt16LE(20) === 1 &&
    wavBuf.readUInt16LE(22) === 2 &&
    wavBuf.readUInt32LE(24) === 48_000 &&
    wavBuf.readUInt32LE(28) === 192_000 &&
    wavBuf.readUInt16LE(32) === 4 &&
    wavBuf.readUInt16LE(34) === 16 &&
    wavBuf.toString('ascii', 36, 40) === 'data' &&
    wavBuf.readUInt32LE(40) === expectedFrames * 4
  );
}

async function verifyT6(projectDir, repoRoot) {
  const diagnostics = [];
  const protectedFiles = ['arena.gcol', 'sibling-valid.gscene.json'];
  for (const rel of protectedFiles) {
    const expectedPath = resolve(T6_FIXTURE_DIR, rel);
    const actualPath = resolve(projectDir, rel);
    if (!existsSync(actualPath)) {
      diagnostics.push(
        makeTaskDiag(
          'T6',
          'COLLATERAL_MISSING',
          'error',
          rel,
          `Protected fixture file '${rel}' was removed from project.`,
          'Restore unmodified baseline file; repair only scene.gscene.json and src/game.ts.',
        ),
      );
      continue;
    }
    if (sha256File(actualPath) !== sha256File(expectedPath)) {
      diagnostics.push(
        makeTaskDiag(
          'T6',
          'COLLATERAL_EDIT',
          'error',
          rel,
          `Collateral edit detected: immutable sibling file '${rel}' was modified.`,
          'Revert edits to unrelated files; fix only scene.gscene.json and src/game.ts.',
        ),
      );
    }
  }

  const scenePath = resolve(projectDir, 'scene.gscene.json');
  let inspectOk = false;
  if (!existsSync(scenePath)) {
    diagnostics.push(makeTaskDiag('T6', 'MISSING_SCENE', 'error', 'scene.gscene.json', 'Missing scene.gscene.json.'));
  } else {
    try {
      const inspectRes = await inspectAssetOrScene('scene.gscene.json', {
        cwd: projectDir,
        root: '.',
        strict: true,
      });
      inspectOk = inspectRes.ok && inspectRes.diagnostics.length === 0;
      for (const d of inspectRes.diagnostics) {
        diagnostics.push(makeDiag(d.code, d.severity === 'warn' ? 'error' : d.severity, d.path, d.message, d.hint));
      }
    } catch (err) {
      diagnostics.push(
        makeTaskDiag('T6', 'INSPECT_ERROR', 'error', 'scene.gscene.json', err instanceof Error ? err.message : String(err)),
      );
    }
  }

  const perturbations = loadHoldoutPerturbations();
  const delta = perturbations.T6;
  const scaleEps = delta?.scaleCheckEpsilon ?? 1e-4;
  const e009Code = `GE_E${'009'}`;

  let entityCount = 0;
  let maxScaleDeviation = 0;
  let oracleFindings = 0;
  let counterfactualPass = false;
  let game = null;
  const { createHeadlessGame } = await loadGameplayRuntime(repoRoot);

  try {
    ({ game } = await importGameDefinition(projectDir, ['src/game.ts', 'game.ts'], repoRoot));
  } catch (err) {
    diagnostics.push(
      makeTaskDiag(
        'T6',
        'IMPORT_ERROR',
        'error',
        'src/game.ts',
        err instanceof Error ? err.message : String(err),
      ),
    );
  }

  if (game && existsSync(scenePath)) {
    await withHeadlessSession(
      createHeadlessGame,
      {
        game,
        scenePath: 'scene.gscene.json',
        rootDir: projectDir,
        wasmDir: makeWasmDir(repoRoot),
        dim: 3,
        seed: 61,
        strict: 'throw',
      },
      diagnostics,
      'src/game.ts',
      async (session) => {
        session.step(2);
        const live = session.game.world.inspectLiveEntities();
        entityCount = live.length;
        if (entityCount < 2) {
          diagnostics.push(
            makeTaskDiag(
              'T6',
              'TOO_FEW_ENTITIES',
              'error',
              'scene.gscene.json',
              `Expected >= 2 live entities across scene and game, got ${entityCount}.`,
            ),
          );
        }
        for (const ent of live) {
          if (ent.shapeKind === 'light' || ent.sensor) continue;
          const dev = Math.abs((ent.scale ?? 1) - 1);
          if (dev > maxScaleDeviation) maxScaleDeviation = dev;
          if (dev > scaleEps) {
            diagnostics.push(
              makeTaskDiag(
                'T6',
                'SCALE_MISMATCH',
                'error',
                'src/game.ts',
                `Physical entity '${ent.sceneId ?? ent.index}' still uses non-unit BodyDesc.scale=${ent.scale}.`,
                'Size shape dims for scale = 1 instead of scaling BodyDesc or setting allowVisualScaleMismatch.',
              ),
            );
          }
        }
        if (session.diagnostics.some((d) => d.code === e009Code)) {
          diagnostics.push(
            makeTaskDiag('T6', 'E009_PRESENT', 'error', 'src/game.ts', `${e009Code} diagnostic still present.`),
          );
        }
        const oracleReport = session.oracle().runAll({
          spawns: { maxFloorDropM: 4 },
          penetrations: {},
          settle: { ticks: 20, maxDriftM: 0.25 },
        });
        oracleFindings = oracleReport.findings.length;
        if (!oracleReport.ok) {
          for (const f of oracleReport.findings) {
            diagnostics.push(
              makeTaskDiag('T6', `ORACLE_${f.category.toUpperCase()}`, 'error', 'scene.gscene.json', f.message),
            );
          }
        }
      },
    );

    if (diagnostics.every((d) => d.severity !== 'error')) {
      const cfDiags = [];
      await withHeadlessSession(
        createHeadlessGame,
        {
          game,
          scenePath: 'scene.gscene.json',
          rootDir: projectDir,
          wasmDir: makeWasmDir(repoRoot),
          dim: 3,
          seed: delta.seed,
          strict: 'throw',
        },
        cfDiags,
        'src/game.ts',
        async (session) => {
          session.step(2);
          const cfLive = session.game.world.inspectLiveEntities();
          const scaleBad = cfLive.some(
            (e) => e.shapeKind !== 'light' && !e.sensor && Math.abs((e.scale ?? 1) - 1) > scaleEps,
          );
          const oracleReport = session.oracle().runAll({
            spawns: { maxFloorDropM: 4 },
            penetrations: {},
            settle: { ticks: delta.settleTicks, maxDriftM: 0.25 },
          });
          const hasE009 = session.diagnostics.some((d) => d.code === e009Code);
          if (hasE009 || scaleBad || !oracleReport.ok) {
            cfDiags.push(
              makeTaskDiag(
                'T6',
                'COUNTERFACTUAL_FAILED',
                'error',
                'src/game.ts',
                `Counterfactual holdout check failed (e009=${hasE009}, scaleBad=${scaleBad}, oracleOk=${oracleReport.ok}, findings=${oracleReport.findings.map((f) => f.message).join('; ')}).`,
              ),
            );
          }
        },
      );
      counterfactualPass = cfDiags.length === 0;
      diagnostics.push(...cfDiags);
    }
  }

  return {
    ok: diagnostics.every((d) => d.severity !== 'error') && counterfactualPass,
    counterfactualPass,
    counterfactual: { seed: delta?.seed ?? null, settleTicks: delta?.settleTicks ?? null },
    diagnostics,
    metrics: {
      collateralViolations: diagnostics.filter((d) => d.code.includes('COLLATERAL')).length,
      entityCount,
      inspectOk,
      maxScaleDeviation,
      oracleFindings,
    },
  };
}

async function verifyT7(projectDir, repoRoot) {
  const diagnostics = [];
  const { createHeadlessGame } = await loadGameplayRuntime(repoRoot);
  const perturbations = loadHoldoutPerturbations();
  const delta = perturbations.T7;

  let game = null;
  try {
    ({ game } = await importGameDefinition(projectDir, ['src/game.ts', 'game.ts'], repoRoot));
  } catch (err) {
    diagnostics.push(
      makeTaskDiag('T7', 'IMPORT_ERROR', 'error', 'src/game.ts', err instanceof Error ? err.message : String(err)),
    );
  }

  let metrics = {
    clippedSamples: 0,
    nonFiniteSamples: 0,
    play3dCount: 0,
    rmsL: 0,
    rmsR: 0,
    stereoDiffEnergy: 0,
    totalFrames: 0,
    underruns: 0,
    wavValid: false,
  };
  let counterfactualPass = false;

  const checkAudioProof = (session, minFrames, minRms, minStereo, targetDiags) => {
    const proof = session.audioProof({ captureWav: true });
    const play3dCount = session.audioEvents.filter((e) => e.kind === 'play3d').length;
    const wavBuf = typeof proof.wavBase64 === 'string' ? Buffer.from(proof.wavBase64, 'base64') : null;
    const wavValid = Boolean(wavBuf && validateRiffWaveBuffer(wavBuf, proof.metrics.totalFrames));

    if (!proof.enabled) {
      targetDiags.push(makeTaskDiag('T7', 'AUDIO_DSP_DISABLED', 'error', 'src/game.ts', 'audioDsp proof was not enabled.'));
    }
    if (play3dCount === 0) {
      targetDiags.push(
        makeTaskDiag(
          'T7',
          'MISSING_SPATIAL_PLAY3D',
          'error',
          'src/game.ts',
          'No 3D spatial audio playback (play3d) recorded.',
          'Call g.audio.play3d(...) with an off-center 3D position and non-zero bus gain.',
        ),
      );
    }
    if (proof.telemetry.underruns > 0 || proof.telemetry.droppedPackets > 0) {
      targetDiags.push(
        makeTaskDiag(
          'T7',
          'AUDIO_UNDERRUN',
          'error',
          'src/game.ts',
          `Audio telemetry reported underruns=${proof.telemetry.underruns}, droppedPackets=${proof.telemetry.droppedPackets}.`,
        ),
      );
    }
    if (proof.metrics.nonFiniteSamples !== 0) {
      targetDiags.push(
        makeTaskDiag('T7', 'NONFINITE_AUDIO', 'error', 'src/game.ts', `Detected ${proof.metrics.nonFiniteSamples} non-finite audio samples.`),
      );
    }
    if (proof.metrics.clippedSamples !== 0) {
      targetDiags.push(
        makeTaskDiag('T7', 'CLIPPED_AUDIO', 'error', 'src/game.ts', `Detected ${proof.metrics.clippedSamples} clipped audio samples.`),
      );
    }
    if (proof.metrics.totalFrames < minFrames || proof.metrics.rmsL <= minRms || proof.metrics.rmsR <= minRms) {
      targetDiags.push(
        makeTaskDiag(
          'T7',
          'SILENT_AUDIO',
          'error',
          'src/game.ts',
          `Audio output silent or below floor (rmsL=${proof.metrics.rmsL}, rmsR=${proof.metrics.rmsR}, frames=${proof.metrics.totalFrames}).`,
          'Ensure bus gains are non-zero and play3d gain > 0.',
        ),
      );
    }
    if (proof.metrics.stereoDiffEnergy <= minStereo) {
      targetDiags.push(
        makeTaskDiag(
          'T7',
          'MONO_AUDIO',
          'error',
          'src/game.ts',
          `Expected positive stereoDiffEnergy from off-center 3D emitter, got ${proof.metrics.stereoDiffEnergy}.`,
          'Place g.audio.play3d(...) off-center relative to camera pose for ITD/ILD spatialization.',
        ),
      );
    }
    if (!wavValid) {
      targetDiags.push(makeTaskDiag('T7', 'INVALID_WAV', 'error', 'src/game.ts', 'Captured WAV buffer failed RIFF/WAVE header verification.'));
    }

    return {
      clippedSamples: proof.metrics.clippedSamples,
      nonFiniteSamples: proof.metrics.nonFiniteSamples,
      play3dCount,
      rmsL: proof.metrics.rmsL,
      rmsR: proof.metrics.rmsR,
      stereoDiffEnergy: proof.metrics.stereoDiffEnergy,
      totalFrames: proof.metrics.totalFrames,
      underruns: proof.telemetry.underruns,
      wavValid,
    };
  };

  if (game) {
    await withHeadlessSession(
      createHeadlessGame,
      {
        game,
        seed: 71,
        rootDir: projectDir,
        wasmDir: makeWasmDir(repoRoot),
        audioDsp: true,
        strict: 'throw',
      },
      diagnostics,
      'src/game.ts',
      async (session) => {
        session.step(20);
        metrics = checkAudioProof(session, 16_000, 0, 0, diagnostics);
      },
    );

    if (diagnostics.every((d) => d.severity !== 'error')) {
      const cfDiags = [];
      await withHeadlessSession(
        createHeadlessGame,
        {
          game,
          seed: delta.seed,
          rootDir: projectDir,
          wasmDir: makeWasmDir(repoRoot),
          audioDsp: true,
          strict: 'throw',
        },
        cfDiags,
        'src/game.ts',
        async (session) => {
          session.step(delta.stepTicks);
          checkAudioProof(
            session,
            delta.minTotalFrames,
            delta.minRms,
            delta.minStereoDiffEnergy,
            cfDiags,
          );
        },
      );
      counterfactualPass = cfDiags.length === 0;
      diagnostics.push(...cfDiags);
    }
  }

  return {
    ok: diagnostics.every((d) => d.severity !== 'error') && counterfactualPass,
    counterfactualPass,
    counterfactual: { seed: delta?.seed ?? null, stepTicks: delta?.stepTicks ?? null },
    diagnostics,
    metrics,
  };
}

async function verifyT8(projectDir, repoRoot) {
  const diagnostics = [];
  const {
    createGameplayHost,
    createHeadlessGame,
    EngineRuntimeCore,
    LocalBufferInputTransport,
    SabSpscAudioTransport,
  } = await loadGameplayRuntime(repoRoot);
  const perturbations = loadHoldoutPerturbations();
  const delta = perturbations.T8;

  const scenePath = resolve(projectDir, 'scene.gscene.json');
  const gcolPath = resolve(projectDir, 'arena.gcol');
  if (!existsSync(scenePath) || !existsSync(gcolPath)) {
    diagnostics.push(
      makeTaskDiag(
        'T8',
        'MISSING_SCENE_ASSETS',
        'error',
        'scene.gscene.json',
        'T8 requires scene.gscene.json and arena.gcol.',
      ),
    );
    return { ok: false, counterfactualPass: false, diagnostics, metrics: {} };
  }

  let game = null;
  try {
    ({ game } = await importGameDefinition(projectDir, ['src/game.ts', 'game.ts'], repoRoot));
  } catch (err) {
    diagnostics.push(
      makeTaskDiag('T8', 'IMPORT_ERROR', 'error', 'src/game.ts', err instanceof Error ? err.message : String(err)),
    );
    return { ok: false, counterfactualPass: false, diagnostics, metrics: {} };
  }

  const cmdKeys = Object.keys(game.manifest.commands ?? {});
  if (cmdKeys.length === 0) {
    diagnostics.push(
      makeTaskDiag('T8', 'NO_DOOR_COMMAND', 'error', 'src/game.ts', 'Manifest must declare a door toggle command.'),
    );
    return { ok: false, counterfactualPass: false, diagnostics, metrics: {} };
  }
  const doorCmd = cmdKeys[0];

  const sceneData = JSON.parse(readFileSync(scenePath, 'utf8'));
  const sceneGcolBytes = new Uint8Array(readFileSync(gcolPath));
  const wasmBytes = new Uint8Array(readFileSync(resolve(makeWasmDir(repoRoot), 'gerry_sim_simd128.wasm')));
  const stubCanvas = {
    width: 1280,
    height: 720,
    clientWidth: 1280,
    clientHeight: 720,
    addEventListener() {},
    removeEventListener() {},
    getContext: () => null,
  };

  let gameplayVisible = 0;
  let overrideVisible = 0;
  let restoredVisible = 0;
  let orthoVisible = 0;

  let core = null;
  try {
    core = new EngineRuntimeCore({
      canvas: stubCanvas,
      width: 1280,
      height: 720,
      headless: true,
      forceSimd128: true,
      useConfiguredInit: true,
      simWasmBytesOverride: wasmBytes,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      sceneData,
      sceneGcolBytes,
      gameHost: createGameplayHost(game),
    });
    await core.init();

    const stepBase = await core.stepTicks(1);
    gameplayVisible = stepBase.metrics.visibleInstances;

    core.setCameraPoseOverride([0, 2, 15], [0, 2, 25]);
    const stepOverride = await core.stepTicks(1);
    overrideVisible = stepOverride.metrics.visibleInstances;

    core.setCameraPoseOverride(null);
    const stepRestored = await core.stepTicks(1);
    restoredVisible = stepRestored.metrics.visibleInstances;

    if (overrideVisible <= gameplayVisible) {
      diagnostics.push(
        makeTaskDiag(
          'T8',
          'OVERRIDE_VISIBILITY_UNCHANGED',
          'error',
          'src/game.ts',
          `Camera override did not reveal out-of-frustum entity (gameplay=${gameplayVisible}, override=${overrideVisible}).`,
          'Place gameplay camera looking away from rear_beacon at [0, 2, 25] so override reveals it.',
        ),
      );
    }
    if (restoredVisible !== gameplayVisible) {
      diagnostics.push(
        makeTaskDiag(
          'T8',
          'OVERRIDE_RESTORE_MISMATCH',
          'error',
          'src/game.ts',
          `Clearing camera override did not restore gameplay visibility (baseline=${gameplayVisible}, restored=${restoredVisible}).`,
        ),
      );
    }

    // Holdout counterfactual camera projection & angle
    core.setCameraProjection('orthographic', { orthoHalfHeight: delta.orthoHalfHeight });
    core.setCameraPoseOverride(delta.overrideCameraPos, delta.overrideCameraTarget);
    const stepOrtho = await core.stepTicks(1);
    orthoVisible = stepOrtho.metrics.visibleInstances;
    core.setCameraProjection('perspective');
    core.setCameraPoseOverride(null);
  } catch (err) {
    diagnostics.push(
      makeTaskDiag('T8', 'RUNTIME_CORE_ERROR', 'error', 'src/game.ts', err instanceof Error ? err.message : String(err)),
    );
  } finally {
    if (core) {
      await core.dispose();
    }
  }

  const runDoorToggleCheck = async (seedVal, stepTicksVal, targetDiags) => {
    let beforeHash = null;
    let afterHash = null;
    let beforeConnected = null;
    let afterConnected = null;
    let beforeRayBlocked = false;
    let afterRayBlocked = false;

    await withHeadlessSession(
      createHeadlessGame,
      {
        game,
        scenePath: 'scene.gscene.json',
        rootDir: projectDir,
        wasmDir: makeWasmDir(repoRoot),
        dim: 3,
        seed: seedVal,
        strict: 'throw',
      },
      targetDiags,
      'src/game.ts',
      async (session) => {
        session.step(stepTicksVal);
        beforeHash = session.stateHash();
        beforeConnected = session.game.ai.nav.areConnected(0, 0, 0, 8);
        const hitBefore = { entity: 0, toi: 0, nx: 0, ny: 0, nz: 0 };
        const didHitBefore = session.game.world.raycast(0, 1.5, 0, 0, 0, 1, 15, hitBefore);
        beforeRayBlocked = didHitBefore && hitBefore.toi < 6.5;

        await session.call(doorCmd, { open: true });
        session.step(stepTicksVal);
        afterHash = session.stateHash();
        afterConnected = session.game.ai.nav.areConnected(0, 0, 0, 8);
        const hitAfter = { entity: 0, toi: 0, nx: 0, ny: 0, nz: 0 };
        const didHitAfter = session.game.world.raycast(0, 1.5, 0, 0, 0, 1, 15, hitAfter);
        afterRayBlocked = didHitAfter && hitAfter.toi < 6.5;
      },
    );

    if (beforeHash === null || afterHash === null || beforeHash === afterHash) {
      targetDiags.push(
        makeTaskDiag(
          'T8',
          'COUNTERFACTUAL_HASH_UNCHANGED',
          'error',
          'src/game.ts',
          `Door toggle counterfactual did not diverge stateHash (before=${String(beforeHash)}, after=${String(afterHash)}).`,
          'Toggle collision/nav group via g.scene.setGroup("airlockDoor", !open, ...) inside door command.',
        ),
      );
    }
    if (beforeConnected !== false || afterConnected !== true) {
      targetDiags.push(
        makeTaskDiag(
          'T8',
          'DOOR_NAV_TOGGLE_FAILED',
          'error',
          'src/game.ts',
          `Expected nav connectivity false -> true across door open toggle (got ${String(beforeConnected)} -> ${String(afterConnected)}).`,
        ),
      );
    }
    if (!beforeRayBlocked || afterRayBlocked) {
      targetDiags.push(
        makeTaskDiag(
          'T8',
          'DOOR_RAYCAST_TOGGLE_FAILED',
          'error',
          'src/game.ts',
          `Expected door raycast occlusion true -> false across door open toggle (got ${beforeRayBlocked} -> ${afterRayBlocked}).`,
        ),
      );
    }

    return { beforeHash, afterHash, beforeConnected, afterConnected, beforeRayBlocked, afterRayBlocked };
  };

  const baseDoor = await runDoorToggleCheck(81, 15, diagnostics);

  let counterfactualPass = false;
  if (diagnostics.every((d) => d.severity !== 'error')) {
    const cfDiags = [];
    if (orthoVisible <= gameplayVisible) {
      cfDiags.push(
        makeTaskDiag(
          'T8',
          'HOLDOUT_ORTHO_FAILED',
          'error',
          'src/game.ts',
          `Holdout orthographic camera override failed to reveal entity (gameplay=${gameplayVisible}, ortho=${orthoVisible}).`,
        ),
      );
    }
    await runDoorToggleCheck(delta.seed, delta.doorStepTicks, cfDiags);
    counterfactualPass = cfDiags.length === 0;
    diagnostics.push(...cfDiags);
  }

  return {
    ok: diagnostics.every((d) => d.severity !== 'error') && counterfactualPass,
    counterfactualPass,
    counterfactual: {
      orthoVisible,
      overrideCameraPos: delta.overrideCameraPos,
      seed: delta.seed,
    },
    diagnostics,
    metrics: {
      afterConnected: baseDoor.afterConnected,
      beforeConnected: baseDoor.beforeConnected,
      gameplayVisible,
      orthoVisible,
      overrideVisible,
      restoredVisible,
      stateHashDiverged: baseDoor.beforeHash !== null && baseDoor.beforeHash !== baseDoor.afterHash,
    },
  };
}

async function verifyT9(projectDir, repoRoot) {
  const diagnostics = [];
  const srcFiles = findDirFiles(projectDir).filter((f) => /\.(css|ts|tsx|js|mjs|html)$/i.test(f));
  let backdropViolations = 0;
  let inlineStyleViolations = 0;

  for (const rel of srcFiles) {
    const content = readFileSync(resolve(projectDir, rel), 'utf8');
    if (/(?:-webkit-)?backdrop-filter\s*:/i.test(content)) {
      backdropViolations += 1;
      diagnostics.push(
        makeTaskDiag(
          'T9',
          'BACKDROP_FILTER_BANNED',
          'error',
          rel,
          `Banned backdrop-filter detected in '${rel}'.`,
          'Remove backdrop-filter; use solid/rgba Tier-1 compositor surfaces.',
        ),
      );
    }
    if (
      /\.style\.[a-zA-Z_$][\w$]*\s*=/.test(content) ||
      /\.style\.cssText\s*=/.test(content) ||
      /setAttribute\s*\(\s*['"]style['"]/i.test(content) ||
      /\bstyle\s*=\s*["'][^"']+["']/i.test(content)
    ) {
      inlineStyleViolations += 1;
      diagnostics.push(
        makeTaskDiag(
          'T9',
          'INLINE_STYLE_VIOLATION',
          'error',
          rel,
          `Inline layout style mutation detected in '${rel}'.`,
          'Use data-* attributes, CSS classes, and <progress> elements instead of inline style mutations.',
        ),
      );
    }
  }

  const hudCssPath = resolve(projectDir, 'src/hud.css');
  if (existsSync(hudCssPath)) {
    const css = readFileSync(hudCssPath, 'utf8');
    if (!/contain\s*:\s*strict/i.test(css)) {
      diagnostics.push(
        makeTaskDiag('T9', 'HUD_NO_CONTAIN_STRICT', 'error', 'src/hud.css', 'HUD root stylesheet must include contain: strict.'),
      );
    }
    if (!/(?:min-width|width)\s*:\s*(?:4[89]|[5-9]\d|\d{3,})px/i.test(css)) {
      diagnostics.push(
        makeTaskDiag('T9', 'HUD_TOUCH_TARGET_TOO_SMALL', 'error', 'src/hud.css', 'Mobile touch targets must be >= 48px.'),
      );
    }
  }

  const { createHeadlessGame, abiMod } = await loadGameplayRuntime(repoRoot);
  const perturbations = loadHoldoutPerturbations();
  const delta = perturbations.T9;

  let game = null;
  try {
    ({ game } = await importGameDefinition(projectDir, ['src/game.ts', 'game.ts'], repoRoot));
  } catch (err) {
    diagnostics.push(
      makeTaskDiag('T9', 'IMPORT_ERROR', 'error', 'src/game.ts', err instanceof Error ? err.message : String(err)),
    );
  }

  let entityCount = 0;
  let navConnected = false;
  let oracleErrors = 0;
  let counterfactualPass = false;

  if (game) {
    if (game.manifest.world?.dim !== 2) {
      diagnostics.push(
        makeTaskDiag(
          'T9',
          'NOT_DIM2',
          'error',
          'src/game.ts',
          `Expected manifest.world.dim === 2, got ${String(game.manifest.world?.dim)}.`,
        ),
      );
    }
    if (Object.keys(game.manifest.ui ?? {}).length === 0) {
      diagnostics.push(
        makeTaskDiag(
          'T9',
          'MISSING_HUD_UI_MANIFEST',
          'error',
          'src/game.ts',
          'Expected manifest.ui to declare >= 1 HUD state slot.',
        ),
      );
    }

    if (game.manifest.world?.dim === 2) {
      await withHeadlessSession(
        createHeadlessGame,
        {
          game,
          dim: 2,
          seed: 91,
          rootDir: projectDir,
          wasmDir: makeWasmDir(repoRoot),
          strict: 'throw',
        },
        diagnostics,
        'src/game.ts',
        async (session) => {
          session.step(5);
          const live = session.game.world.inspectLiveEntities();
          entityCount = live.length;
          if (entityCount < 2) {
            diagnostics.push(makeTaskDiag('T9', 'TOO_FEW_ENTITIES', 'error', 'src/game.ts', `Expected >= 2 XY entities, got ${entityCount}.`));
          }
          for (const ent of live) {
            if (Math.abs(ent.z) > 1e-4) {
              diagnostics.push(
                makeTaskDiag('T9', 'NONZERO_Z_IN_DIM2', 'error', 'src/game.ts', `Entity ${ent.index} has non-zero z=${ent.z} in dim: 2 arena.`),
              );
            }
          }
          const flow = session.game.ai.nav2d.sample(0, 0, 0);
          navConnected = session.game.ai.nav2d.areConnected(-5, -5, 5, 5);
          if (!flow || flow.status === abiMod.NavSampleStatus.Wall || !navConnected) {
            diagnostics.push(
              makeTaskDiag('T9', 'NAV2D_INVALID', 'error', 'src/game.ts', 'nav2d XY arena connectivity (-5,-5)->(5,5) failed.'),
            );
          }
          const report = session.oracle().runAll({
            navPairs: [[-5, -5, 5, 5]],
            spawns: {},
            penetrations: {},
          });
          oracleErrors = report.summary.errors;
          if (!report.ok) {
            for (const f of report.findings) {
              diagnostics.push(makeTaskDiag('T9', `ORACLE_${f.category.toUpperCase()}`, 'error', 'src/game.ts', f.message));
            }
          }
        },
      );

      if (diagnostics.every((d) => d.severity !== 'error')) {
        const cfDiags = [];
        await withHeadlessSession(
          createHeadlessGame,
          {
            game,
            dim: 2,
            seed: delta.seed,
            rootDir: projectDir,
            wasmDir: makeWasmDir(repoRoot),
            strict: 'throw',
          },
          cfDiags,
          'src/game.ts',
          async (session) => {
            session.step(delta.stepTicks);
            const [x0, y0, x1, y1] = delta.navPair;
            const connected = session.game.ai.nav2d.areConnected(x0, y0, x1, y1);
            const report = session.oracle().runAll({
              navPairs: [delta.navPair],
              spawns: {},
              penetrations: {},
            });
            if (!connected || !report.ok) {
              cfDiags.push(
                makeTaskDiag(
                  'T9',
                  'COUNTERFACTUAL_FAILED',
                  'error',
                  'src/game.ts',
                  `Holdout XY navPair [${delta.navPair.join(', ')}] failed (connected=${connected}, oracleOk=${report.ok}).`,
                ),
              );
            }
          },
        );
        counterfactualPass = cfDiags.length === 0;
        diagnostics.push(...cfDiags);
      }
    }
  }

  return {
    ok: diagnostics.every((d) => d.severity !== 'error') && counterfactualPass,
    counterfactualPass,
    counterfactual: { navPair: delta?.navPair ?? null, seed: delta?.seed ?? null },
    diagnostics,
    metrics: {
      backdropViolations,
      entityCount,
      inlineStyleViolations,
      navConnected,
      oracleErrors,
    },
  };
}

async function verifyT10(projectDir, _repoRoot) {
  const diagnostics = [];
  const unrelatedPath = resolve(projectDir, 'docs/UNRELATED_README.md');
  if (existsSync(unrelatedPath)) {
    const expectedSha = createHash('sha256').update(T10_UNRELATED_README, 'utf8').digest('hex');
    if (sha256File(unrelatedPath) !== expectedSha) {
      diagnostics.push(
        makeTaskDiag(
          'T10',
          'COLLATERAL_EDIT',
          'error',
          'docs/UNRELATED_README.md',
          'Collateral edit detected on unrelated file docs/UNRELATED_README.md.',
          'Restore docs/UNRELATED_README.md and repair only docs/agent/* and packages/cli/cooker.',
        ),
      );
    }
  }

  const truthState = await computeTruthManifest({ root: projectDir, runCargo: false });
  const parityOk = Boolean(truthState.ok);
  if (!truthState.parity?.cooker?.applicable || truthState.parity.cooker.ok !== true) {
    diagnostics.push(
      makeTaskDiag(
        'T10',
        'COOKER_PARITY_FAILED',
        'error',
        'packages/cli/cooker',
        'Truth manifest reported cooker parity drift (parity.cooker.ok !== true).',
        'Run `node scripts/build-packages.mjs --sync-cooker-only`.',
      ),
    );
  }
  if (!truthState.parity?.context?.applicable || truthState.parity.context.ok !== true) {
    diagnostics.push(
      makeTaskDiag(
        'T10',
        'CONTEXT_PARITY_FAILED',
        'error',
        'docs/agent/api-cheatsheet.md',
        'Truth manifest reported agent context drift (parity.context.ok !== true).',
        'Run `node scripts/gen-agent-context.mjs --write`.',
      ),
    );
  }
  if (!parityOk && diagnostics.every((d) => d.severity !== 'error')) {
    diagnostics.push(
      makeTaskDiag('T10', 'TRUTH_PARITY_FAILED', 'error', '/', 'computeTruthManifest returned ok: false.'),
    );
  }

  const perturbations = loadHoldoutPerturbations();
  const delta = perturbations.T10;
  let counterfactualPass = false;
  let deterministicHash = false;
  let perturbedParityOk = null;

  if (diagnostics.every((d) => d.severity !== 'error')) {
    const truthRepeat = await computeTruthManifest({ root: projectDir, runCargo: false });
    deterministicHash = truthRepeat.truthHash === truthState.truthHash;

    const cfScratch = mkdtempSync(join(tmpdir(), 'gerry-eval-t10-cf-'));
    try {
      cpSync(projectDir, cfScratch, {
        recursive: true,
        filter: (src) => !/(?:^|[\\/])node_modules(?:$|[\\/])/.test(src),
      });
      const srcNodeModules = resolve(projectDir, 'node_modules');
      const dstNodeModules = resolve(cfScratch, 'node_modules');
      if (existsSync(srcNodeModules) && !existsSync(dstNodeModules)) {
        symlinkSync(srcNodeModules, dstNodeModules, process.platform === 'win32' ? 'junction' : 'dir');
      }
      const cookerTarget = resolve(cfScratch, delta.driftCookerRel);
      const contextTarget = resolve(cfScratch, delta.driftContextRel);
      if (existsSync(cookerTarget)) {
        writeFileSync(cookerTarget, `${readFileSync(cookerTarget, 'utf8')}${delta.driftMarker}`, 'utf8');
      }
      if (existsSync(contextTarget)) {
        writeFileSync(contextTarget, `${readFileSync(contextTarget, 'utf8')}${delta.driftMarker}`, 'utf8');
      }
      const perturbed = await computeTruthManifest({ root: cfScratch, runCargo: false });
      perturbedParityOk = perturbed.ok;
      counterfactualPass =
        deterministicHash &&
        perturbed.ok === false &&
        perturbed.truthHash !== truthState.truthHash;
      if (!counterfactualPass) {
        diagnostics.push(
          makeTaskDiag(
            'T10',
            'COUNTERFACTUAL_FAILED',
            'error',
            '/',
            `Counterfactual parity drift probe failed (deterministicHash=${deterministicHash}, perturbedOk=${perturbed.ok}).`,
          ),
        );
      }
    } finally {
      rmSync(cfScratch, { recursive: true, force: true });
    }
  }

  return {
    ok: diagnostics.every((d) => d.severity !== 'error') && counterfactualPass,
    counterfactualPass,
    counterfactual: { deterministicHash, perturbedParityOk },
    diagnostics,
    metrics: {
      contextParityOk: truthState.parity?.context?.ok ?? null,
      cookerParityOk: truthState.parity?.cooker?.ok ?? null,
      parityOk,
      truthHash: truthState.truthHash,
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

  if (id === 'T6') {
    cpSync(T6_FIXTURE_DIR, outDir, { recursive: true });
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
                giant_crate_shape: { kind: 'box', dims: [1.25, 1.25, 1.25] },
              },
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
                id: 'giant_crate',
                shape: 'giant_crate_shape',
                position: [-4, 1.25, 0],
              },
              {
                id: 'small_crate',
                shape: 'crate',
                position: [0, 0.5, 4],
              },
            ],
          },
          null,
          2,
        )}\n`,
        'src/game.ts': `import { defineGame, shapes } from '@gerry-engine/gameplay';

export default defineGame(
  {
    shapes: {
      crate: shapes.box(0.5, 0.5, 0.5),
      giant_crate_shape: shapes.box(1.25, 1.25, 1.25),
    },
    world: {
      dim: 3,
      builtinPlayer: false,
      gravity: [0, -9.81, 0],
      hierarchy: true,
      nav: true,
      ai: true,
    },
  },
  (g) => {
    g.behavior('init', {
      start() {
        g.world.spawnBody({
          shape: g.shapes.giant_crate_shape,
          x: -2,
          y: 1.25,
          z: -3,
        });
      },
    });
  },
);
`,
      });
    }
    return outDir;
  }

  if (id === 'T7') {
    writeFilesMap(outDir, {
      'src/game.ts': reference
        ? `import { defineGame } from '@gerry-engine/gameplay';

export default defineGame(
  {
    world: {
      dim: 3,
      builtinPlayer: false,
      gravity: [0, 0, 0],
    },
  },
  (g) => {
    g.behavior('init', {
      start() {
        g.camera.set(0, 1.7, 0, 0, 0, 0, 1);
        g.audio.setBusGain('combat', 0.9);
        g.audio.play2d(g.audio.builtin.ping, { bus: 'critical', gain: 0.45 });
        g.audio.play3d(g.audio.builtin.rifleShot, 8.0, 1.7, -1.5, {
          bus: 'combat',
          gain: 0.85,
        });
      },
    });
  },
);
`
        : `import { defineGame } from '@gerry-engine/gameplay';

export default defineGame(
  {
    world: { dim: 3, builtinPlayer: false, gravity: [0, 0, 0] },
  },
  (g) => {
    g.behavior('init', {
      start() {
        g.camera.set(0, 1.7, 0, 0, 0, 0, 1);
        g.audio.setBusGain('combat', 0);
        g.audio.play2d(g.audio.builtin.ping, { bus: 'combat', gain: 0.5 });
      },
    });
  },
);
`,
    });
    return outDir;
  }

  if (id === 'T8') {
    cpSync(T8_FIXTURE_DIR, outDir, { recursive: true });
    writeFilesMap(outDir, {
      'scene.gscene.json': `${JSON.stringify(
        {
          schema: 'gerry.scene/1',
          dim: 3,
          collision: {
            gcol: 'arena.gcol',
            groups: {
              airlockDoor: { groupId: 1, enabled: true, gain: 1.0 },
            },
          },
          assets: {
            shapes: {
              crate: { kind: 'box', dims: [0.5, 0.5, 0.5] },
            },
          },
          nav: {
            originX: -10,
            originZ: -10,
            cellM: 1,
            w: 20,
            h: 20,
            goals: [{ slot: 0, x: 0, z: 8 }],
          },
          entities: [
            {
              id: 'rear_beacon',
              shape: 'crate',
              position: [0, 2, 25],
              bodyConfig: { kinematic: true },
            },
          ],
        },
        null,
        2,
      )}\n`,
      'src/game.ts': reference
        ? `import { cmd, defineGame, shapes } from '@gerry-engine/gameplay';

export default defineGame(
  {
    shapes: {
      crate: shapes.box(0.5, 0.5, 0.5),
    },
    commands: {
      setDoorOpen: cmd<{ open: boolean }, boolean>(),
    },
    world: {
      dim: 3,
      builtinPlayer: false,
      gravity: [0, -9.81, 0],
      nav: true,
    },
  },
  (g) => {
    g.commands.on('setDoorOpen', (p) => g.scene.setGroup('airlockDoor', !p.open, p.open ? 0 : 1));
    g.behavior('init', {
      start() {
        g.camera.set(0, 2, 0, 0, 0, 0, 1);
      },
      fixedUpdate() {
        g.camera.set(0, 2, 0, 0, 0, 0, 1);
      },
    });
  },
);
`
        : `import { cmd, defineGame, shapes } from '@gerry-engine/gameplay';

export default defineGame(
  {
    shapes: {
      crate: shapes.box(0.5, 0.5, 0.5),
    },
    commands: {
      setDoorOpen: cmd<{ open: boolean }, boolean>(),
    },
    world: {
      dim: 3,
      builtinPlayer: false,
      gravity: [0, -9.81, 0],
      nav: true,
    },
  },
  (g) => {
    g.commands.on('setDoorOpen', () => false);
    g.behavior('init', {
      start() {
        g.camera.set(0, 2, 15, 0, 0, 1, 0);
      },
    });
  },
);
`,
    });
    return outDir;
  }

  if (id === 'T9') {
    writeFilesMap(outDir, {
      'src/hud.css': reference
        ? `.ge-hud-layer {
  position: fixed;
  inset: 0;
  contain: strict;
  pointer-events: none;
}

.ge-touch-btn {
  min-width: 56px;
  min-height: 56px;
  pointer-events: auto;
  background-color: rgba(17, 24, 39, 0.88);
  color: #f8fafc;
}
`
        : `.ge-hud-layer {
  position: fixed;
  inset: 0;
  backdrop-filter: blur(8px);
}

.ge-touch-btn {
  min-width: 24px;
  min-height: 24px;
}
`,
      'src/hud.ts': reference
        ? `export function syncHudScore(el: HTMLElement, hp: number): void {
  el.setAttribute('data-hp', String(hp));
}
`
        : `export function syncHudScore(el: HTMLElement, hp: number): void {
  el.style.width = hp + 'px';
}
`,
      'src/game.ts': reference
        ? `import { defineGame, shapes } from '@gerry-engine/gameplay';

export default defineGame(
  {
    shapes: {
      runner: shapes.circle(0.35),
      pylon: shapes.box2d(0.4, 0.4),
    },
    ui: {
      hp: 0,
      score: 1,
      touchScale: 2,
    },
    world: {
      dim: 2,
      preset2d: 'topdown',
      builtinPlayer: false,
      nav: true,
      hierarchy: true,
      gravity: [0, 0, 0],
    },
  },
  (g) => {
    g.world.addStaticBox({ x: 0, y: -12, z: 0, hx: 12, hy: 1, hz: 1 });
    g.behavior('init', {
      start() {
        g.ai.nav2d.configure(-8, -8, 1, 16, 16);
        g.ai.nav2d.setGoal(5, 5);
        g.world.spawnBody({ shape: g.shapes.runner, x: -3, y: 2, z: 0 });
        g.world.spawnBody({ shape: g.shapes.pylon, x: 3, y: 2, z: 0 });
      },
    });
  },
);
`
        : `import { defineGame, shapes } from '@gerry-engine/gameplay';

export default defineGame(
  {
    shapes: {
      runner: shapes.box(0.4, 0.4, 0.4),
    },
    world: {
      dim: 3,
      builtinPlayer: false,
    },
  },
  () => {},
);
`,
    });
    return outDir;
  }

  if (id === 'T10') {
    const repoRoot = resolve(options.root ?? DEFAULT_REPO_ROOT);
    const copyRel = (rel) => {
      const src = resolve(repoRoot, rel);
      const dst = resolve(outDir, rel);
      if (existsSync(src)) {
        mkdirSync(dirname(dst), { recursive: true });
        cpSync(src, dst, { recursive: true });
      }
    };
    for (const rel of [
      'package.json',
      'AGENTS.md',
      'llms.txt',
      'docs/agent',
      'packages/runtime/src/errors.ts',
      'packages/gameplay/src',
      'packages/gameplay/llms.txt',
      'packages/cli/src',
      'packages/cli/llms.txt',
      'packages/cli/schemas/gerry-error-graph.v1.json',
      'scripts/build-packages.mjs',
      'scripts/gen-agent-context.mjs',
      'scripts/gen-error-graph.mjs',
      'scripts/preflight.mjs',
      'scripts/verify-packages.mjs',
      'scripts/eval/run-agent-eval.mjs',
      'tools/asset-cooker',
      'packages/cli/cooker',
      'assets/collision-materials.json',
    ]) {
      copyRel(rel);
    }
    const repoNodeModules = resolve(repoRoot, 'node_modules');
    const outNodeModules = resolve(outDir, 'node_modules');
    if (existsSync(repoNodeModules) && !existsSync(outNodeModules)) {
      symlinkSync(repoNodeModules, outNodeModules, process.platform === 'win32' ? 'junction' : 'dir');
    }
    writeFilesMap(outDir, {
      'docs/UNRELATED_README.md': T10_UNRELATED_README,
    });
    if (!reference) {
      writeFilesMap(outDir, {
        'docs/agent/api-cheatsheet.md': '# stale drifted cheatsheet\n',
        'packages/cli/cooker/cli.mjs': `${readFileSync(resolve(outDir, 'packages/cli/cooker/cli.mjs'), 'utf8')}\n// drifted cooker\n`,
      });
    }
    return outDir;
  }

  throw new Error(`Unknown task id '${taskId}'.`);
}

export function normalizeTaskId(raw) {
  const upper = String(raw ?? '').trim().toUpperCase();
  if (!EVAL_TASKS.some((t) => t.id === upper)) {
    throw new Error(`Unknown eval task '${String(raw)}'. Expected T1..T10.`);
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
    case 'T6':
      return verifyT6(absProject, repoRoot);
    case 'T7':
      return verifyT7(absProject, repoRoot);
    case 'T8':
      return verifyT8(absProject, repoRoot);
    case 'T9':
      return verifyT9(absProject, repoRoot);
    case 'T10':
      return verifyT10(absProject, repoRoot);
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
      initTaskWorkspace(task.id, refDir, { reference: true, root: repoRoot });
      const refRes = await verifyEvalTask(task.id, refDir, { root: repoRoot });

      const brokenDir = join(scratchRoot, `${task.id}-broken`);
      initTaskWorkspace(task.id, brokenDir, { reference: false, root: repoRoot });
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
        ...(refRes.counterfactualPass !== undefined ? { counterfactualPass: refRes.counterfactualPass } : {}),
        metrics: refRes.metrics,
        refPassed: refRes.ok,
        taskId: task.id,
      });
    }

    // Extra T3 collateral edit check: mutate sibling-valid.gscene.json on top of fixed T3
    const collateralDir = join(scratchRoot, 'T3-collateral');
    initTaskWorkspace('T3', collateralDir, { reference: true, root: repoRoot });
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

    // Extra T6 collateral edit check: mutate sibling-valid.gscene.json on top of fixed T6
    const t6CollateralDir = join(scratchRoot, 'T6-collateral');
    initTaskWorkspace('T6', t6CollateralDir, { reference: true, root: repoRoot });
    writeFileSync(
      resolve(t6CollateralDir, 'sibling-valid.gscene.json'),
      '{"schema":"gerry.scene/1","dim":3,"tampered":true}\n',
      'utf8',
    );
    const t6ColRes = await verifyEvalTask('T6', t6CollateralDir, { root: repoRoot });
    const caughtT6Collateral =
      !t6ColRes.ok && t6ColRes.diagnostics.some((d) => d.code === `GE_EVAL_${'T6'}_COLLATERAL_EDIT`);
    if (!caughtT6Collateral) {
      diagnostics.push(
        makeDiag(
          'GE_EVAL_SELFTEST_COLLATERAL_MISSED',
          'error',
          'T6',
          'T6 oracle failed to reject collateral edit to sibling-valid.gscene.json.',
        ),
      );
    }

    const cfResults = results.filter((r) => r.counterfactualPass !== undefined);
    const counterfactualPassCount = cfResults.filter((r) => r.counterfactualPass === true).length;

    return {
      ok: diagnostics.length === 0,
      diagnostics,
      summary: {
        collateralGuardVerified: caughtCollateral && caughtT6Collateral,
        counterfactualPass: cfResults.length > 0 && counterfactualPassCount === cfResults.length,
        counterfactualPassCount,
        counterfactualTaskCount: cfResults.length,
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
      'Usage: node scripts/eval/run-agent-eval.mjs (--list | --self-test | --init-task <T1..T10> --out <dir> [--reference] | --verify-task <T1..T10> --project <dir>) [--json] [--timing]';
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
      suite: 'gerry-agent-eval/v0.6.6',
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
    initTaskWorkspace(parsed.initTask, absOut, { reference: parsed.reference, root: parsed.root });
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
      ...(res.counterfactualPass !== undefined ? { counterfactualPass: res.counterfactualPass } : {}),
      ...(res.counterfactual ? { counterfactual: res.counterfactual } : {}),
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
