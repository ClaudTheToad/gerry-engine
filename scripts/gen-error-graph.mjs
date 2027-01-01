#!/usr/bin/env node
/**
 * Deterministic, timestamp-free Error Graph Generator (`scripts/gen-error-graph.mjs`).
 *
 * Mechanically extracts and validates 100% of Gerry Engine diagnostic and fault codes
 * across 6 domains into canonical key-sorted JSON:
 *   `packages/cli/schemas/gerry-error-graph.v1.json` (`schemaVersion: 1`, `gerry.error-node/1`)
 *
 * Domains:
 *   1. `gameplay`       - `GE_E001..GE_E012` (`packages/gameplay/src/diagnostics.ts` + emitters)
 *   2. `cli`            - `packages/cli/src/*.mjs` + `tools/asset-cooker/cli.mjs` + `GE_DOCTOR_*` + `GE_SIM_SPATIAL*`
 *   3. `spatial-oracle` - All 7 `SpatialOracle` categories (`GE_ORACLE_*`)
 *   4. `preflight-eval` - `GE_PREFLIGHT_*` & `GE_EVAL_*` (`scripts/preflight.mjs`, `scripts/eval/run-agent-eval.mjs`)
 *   5. `runtime-wasm`   - Runtime, Wasm, WebGPU, and Audio fault invariants (`GE_RUNTIME_*`, `GE_WASM_*`)
 *   6. `environment`    - Cross-platform shell and package-manager traps (`GE_ENV_*`)
 *
 * Usage:
 *   node scripts/gen-error-graph.mjs [--write | --check] [--root <dir>]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_REPO_ROOT = resolve(__dirname, '..');

export const ERROR_GRAPH_REL_PATH = 'packages/cli/schemas/gerry-error-graph.v1.json';
export const ERROR_GRAPH_DOMAINS = Object.freeze([
  'cli',
  'environment',
  'gameplay',
  'preflight-eval',
  'runtime-wasm',
  'spatial-oracle',
]);

const CODE_RE = /^GE_[A-Z0-9_]+$/;
const TIMESTAMP_PATTERNS = [
  /\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/,
  /\bGenerated at\b/i,
  /\bLast updated\b/i,
];
const WIN_PATH_PATTERN = /\b(?:packages|docs|scripts|crates|tools|apps)\\[A-Za-z0-9_.-]+/;

export function canonicalizeJson(value) {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'number' && Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJson(item));
  }
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    const val = value[key];
    if (val === undefined) continue;
    sorted[key] = canonicalizeJson(val);
  }
  return sorted;
}

export function serializeCanonicalJson(obj) {
  return `${JSON.stringify(canonicalizeJson(obj), null, 2)}\n`;
}

function loadTypeScript(repoRoot) {
  for (const root of [repoRoot, DEFAULT_REPO_ROOT]) {
    const pkgJson = resolve(root, 'package.json');
    if (!existsSync(pkgJson)) continue;
    try {
      const req = createRequire(pkgJson);
      const ts = req('typescript');
      if (ts && typeof ts.createSourceFile === 'function') return ts;
    } catch {
      // try next root
    }
  }
  throw new Error('Failed to load TypeScript compiler API from devDependencies.');
}

function resolveFileWithFallback(repoRoot, relPath) {
  const local = resolve(repoRoot, relPath);
  if (existsSync(local)) return local;
  const fallback = resolve(DEFAULT_REPO_ROOT, relPath);
  if (existsSync(fallback)) return fallback;
  return null;
}

function collapseWs(str) {
  return String(str).replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').trim();
}

function unwrapExpr(ts, expr) {
  let cur = expr;
  while (
    cur &&
    (ts.isAsExpression(cur) ||
      ts.isTypeAssertionExpression(cur) ||
      ts.isParenthesizedExpression(cur) ||
      ts.isSatisfiesExpression?.(cur))
  ) {
    cur = cur.expression;
  }
  return cur;
}

function exprToReadableText(ts, rawExpr) {
  if (!rawExpr) return '';
  const init = unwrapExpr(ts, rawExpr);
  if (ts.isStringLiteral(init) || ts.isNoSubstitutionTemplateLiteral(init)) {
    return init.text;
  }
  if (ts.isTemplateExpression(init)) {
    let out = init.head.text;
    for (const span of init.templateSpans) {
      const exprText = span.expression.getText().replace(/\s+/g, '');
      out += `\${${exprText}}${span.literal.text}`;
    }
    return out;
  }
  if (ts.isConditionalExpression(init)) {
    return `${exprToReadableText(ts, init.whenTrue)} (or ${exprToReadableText(ts, init.whenFalse)})`;
  }
  return collapseWs(init.getText());
}

function getPropertyExpr(ts, objLit, keyName) {
  for (const prop of objLit.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    const name = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : '';
    if (name === keyName) return prop.initializer;
  }
  return null;
}

function getPropertyStringText(ts, objLit, keyName) {
  const expr = getPropertyExpr(ts, objLit, keyName);
  return expr ? exprToReadableText(ts, expr) : null;
}

function collectLiteralErrorCodes(ts, sf) {
  const found = new Set();
  const visit = (node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'startsWith'
    ) {
      // Skip prefix predicates such as `d.code.startsWith('GE_EVAL_T3_COLLATERAL')`
      return;
    }
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      CODE_RE.test(node.text)
    ) {
      found.add(node.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return found;
}

function isPushDiagCall(ts, node) {
  if (!ts.isCallExpression(node)) return false;
  if (ts.isIdentifier(node.expression) && node.expression.text === 'pushDiag') return true;
  if (
    ts.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === 'pushDiag'
  ) {
    return true;
  }
  return false;
}

function isMakeDiagCall(ts, node) {
  return (
    ts.isCallExpression(node) &&
    ts.isIdentifier(node.expression) &&
    node.expression.text === 'makeDiag'
  );
}

// ---------------------------------------------------------------------------
// 1. Gameplay SDK Diagnostics (GE_E001..GE_E012)
// ---------------------------------------------------------------------------

const GAMEPLAY_META = Object.freeze({
  GE_E001: {
    invariantViolated: 'Mode A main-thread createGame() requires manifest.actions to register keybinds before worker READY.',
    canonicalCause: 'opts.manifest (or manifest.actions) was omitted in Mode A worker boot, delaying or skipping eager keybind registration.',
    minimalRepro: 'createGame({ canvas, worker: () => new Worker(...), game: () => import("./game") }) // without shared manifest or READY.manifestMeta.actions',
    fixRecipe: [
      'Share GAME_MANIFEST in src/game.manifest.ts and pass manifest: GAME_MANIFEST to createGame() on the main thread.',
      'Ensure the worker entrypoint calls hostGameWorker(() => import("./game")) so READY.manifestMeta.actions is sent.',
    ],
    verifyCmd: 'gerry sim src/game.ts --ticks 60 --strict --json',
    relatedCodes: ['GE_E002', 'GE_EVAL_T1_NO_ACTION', 'GE_RUNTIME_MODE_A_BUDGET'],
    schemaPointers: [],
  },
  GE_E002: {
    invariantViolated: 'Main-thread opts.manifest world configuration (seed, quality, dim) must match the worker game manifest.',
    canonicalCause: 'Main-thread createGame({ manifest }) passed world.seed, world.quality, or world.dim values that diverged from defineGame(manifest, ...) in the worker.',
    minimalRepro: 'createGame({ manifest: { world: { dim: 3, seed: 1 } }, game: () => import("./game") }) // where ./game uses seed: 99',
    fixRecipe: [
      'Export a single GAME_MANIFEST object from src/game.manifest.ts and import it in both src/main.ts and src/game.ts.',
      'Keep world.seed, world.quality, and world.dim identical between createGame() options and defineGame().',
    ],
    verifyCmd: 'gerry sim src/game.ts --ticks 60 --strict --json',
    relatedCodes: ['GE_E001', 'GE_SCENE_DIM_INVALID'],
    schemaPointers: [],
  },
  GE_E003: {
    invariantViolated: 'Runtime world, audio, and AI mutations are forbidden inside setup(g) before Wasm world initialization (onInit).',
    canonicalCause: 'A runtime API (world.spawnBody, audio.play3d, ai.nav.configure, ai.nav2d.configure, scene.load) was invoked directly inside defineGame(manifest, (g) => { ... }).',
    minimalRepro: 'defineGame(manifest, (g) => { g.world.spawnBody({ shape: g.shapes.crate, x: 0, y: 1, z: 0 }); })',
    fixRecipe: [
      'Move runtime spawns, audio playback, AI/nav setup, and scene.load calls into g.behavior("init", { start() { ... } }).',
      'Keep only static setup calls (g.world.addStaticBox, g.commands.on, g.behavior, g.use) directly inside setup(g).',
    ],
    verifyCmd: 'gerry sim src/game.ts --ticks 60 --strict --json',
    relatedCodes: ['GE_E004', 'GE_EVAL_T2_NAV2D_UNCONFIGURED'],
    schemaPointers: [],
  },
  GE_E004: {
    invariantViolated: 'g.world.addStaticBox() may only execute during setup(g) before sim_scene_commit.',
    canonicalCause: 'world.addStaticBox() was called inside a behavior lifecycle hook (start, update, or fixedUpdate) after static scene commit.',
    minimalRepro: 'g.behavior("init", { start() { g.world.addStaticBox({ x: 0, y: -0.5, z: 0, hx: 10, hy: 0.5, hz: 10 }); } })',
    fixRecipe: [
      'Move all g.world.addStaticBox(...) calls directly into setup(g) outside any g.behavior(...) callbacks.',
      'For runtime-spawned obstacles after init, use g.world.spawnBody(...) with a kinematic/static-configured shape instead.',
    ],
    verifyCmd: 'gerry sim src/game.ts --ticks 60 --strict --json',
    relatedCodes: ['GE_E003'],
    schemaPointers: [],
  },
  GE_E005: {
    invariantViolated: 'Per-tick GameCommandRingEncoder capacity cannot be exceeded within a single simulation frame.',
    canonicalCause: 'Too many world/AI/scene commands were encoded during one tick or init burst, exhausting the ring encoder capacity.',
    minimalRepro: 'for (let i = 0; i < 5000; i++) g.world.spawnBody({ shape: g.shapes.crate, x: i, y: 1, z: 0 });',
    fixRecipe: [
      'Batch large spawns with g.world.spawnCrowdBatch(...) or g.world.spawnVatCrowdBatch(...).',
      'Call g.world.flushInitCommands() during init or stagger wave spawns across fixedUpdate ticks.',
    ],
    verifyCmd: 'gerry sim src/game.ts --ticks 120 --strict --json',
    relatedCodes: ['GE_E011'],
    schemaPointers: [],
  },
  GE_E006: {
    invariantViolated: 'Every scene entity shape and prefab reference must resolve to a declared manifest/scene shape or prefab.',
    canonicalCause: 'Scene entity referenced an unknown shape name, numeric ShapeId, or prefab ID in scene.entities.',
    minimalRepro: '{ "schema": "gerry.scene/1", "entities": [{ "id": "box1", "shape": "missing_shape" }] }',
    fixRecipe: [
      'Declare the referenced shape under manifest.shapes or scene.assets.shapes, or declare the prefab under scene.prefabs.',
      'Run gerry inspect <scene.gscene.json> --strict --json to validate all shape/prefab references and typo suggestions.',
    ],
    verifyCmd: 'gerry inspect scene.gscene.json --strict --json',
    relatedCodes: ['GE_SCENE_INVALID_SHAPE', 'GE_SCENE_UNRESOLVED_SHAPE', 'GE_SCENE_UNKNOWN_PREFAB'],
    schemaPointers: [
      'packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec',
      'packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/ShapeSpec',
    ],
  },
  GE_E007: {
    invariantViolated: 'Scene entities must have unique non-empty IDs and form a parent-before-child directed acyclic graph.',
    canonicalCause: 'scene.entities contained duplicate IDs, an empty ID, a missing parent ID, a parent cycle, or a child declared before its parent.',
    minimalRepro: '{ "entities": [{ "id": "turret", "parent": "hull" }, { "id": "hull" }] }',
    fixRecipe: [
      'Order scene.entities topologically so every parent entity appears before all of its children.',
      'Ensure every entity has a unique non-empty string id and break any cyclic parent chains.',
    ],
    verifyCmd: 'gerry inspect scene.gscene.json --strict --json',
    relatedCodes: [
      'GE_SCENE_DUPLICATE_ENTITY_ID',
      'GE_SCENE_ENTITY_ID',
      'GE_SCENE_ENTITY_ORDER',
      'GE_SCENE_MISSING_PARENT',
      'GE_SCENE_PARENT_CYCLE',
    ],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_E008: {
    invariantViolated: 'Every sound identifier in scene entities or emitters must resolve to manifest.sounds, scene.assets.sounds, or builtin:*.',
    canonicalCause: 'A scene emitter or entity referenced an unregistered sound key or invalid builtin:* sound name.',
    minimalRepro: '{ "audio": { "emitters": [{ "id": "hum", "sound": "missing_sound" }] } }',
    fixRecipe: [
      'Define the sound path under manifest.sounds or scene.assets.sounds, or use a valid builtin:* key (e.g. builtin:ping).',
      'Validate audio references statically with gerry cook scene <scene.gscene.json> --strict --json.',
    ],
    verifyCmd: 'gerry cook scene scene.gscene.json --strict --json',
    relatedCodes: ['GE_SCENE_UNKNOWN_AUDIO_REF', 'GE_SCENE_SOUND_URL'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_E009: {
    invariantViolated: 'BodyDesc.scale is visual-only; physical collider dims are not scaled by BodyDesc.scale.',
    canonicalCause: 'spawnBody() or a scene entity used non-unit scale on a physical shape without allowVisualScaleMismatch: true.',
    minimalRepro: 'g.world.spawnBody({ shape: g.shapes.crate, x: 0, y: 1, z: 0, scale: 2.5 })',
    fixRecipe: [
      'Define a dedicated ShapeSpec whose dims match the desired physical size at scale = 1.',
      'Or pass allowVisualScaleMismatch: true on the shape/body only when visual-collider divergence is intentional.',
    ],
    verifyCmd: 'gerry inspect scene.gscene.json --strict --json',
    relatedCodes: ['GE_INSPECT_ENTITY_SCALE_COLLIDER'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/ShapeSpec'],
  },
  GE_E010: {
    invariantViolated: 'Audio playback and bus/reverb calls require an active AudioCommandTransport.',
    canonicalCause: 'g.audio.* was invoked when audioTransport was null (e.g. headless mode without audio recording or failed audio host bind).',
    minimalRepro: 'await createHeadlessGame({ game, audioTransport: null, strict: "throw" }) // calling g.audio.play2d(...)',
    fixRecipe: [
      'Ensure createHeadlessGame uses RecordingAudioTransport (default) or audioDsp: true, or check browser AudioHost initialization.',
      'Avoid calling audio methods in custom stripped test harnesses that pass a null transport.',
    ],
    verifyCmd: 'gerry sim src/game.ts --audio-dsp --ticks 60 --json',
    relatedCodes: ['GE_RUNTIME_AUDIO_SUSPENDED', 'GE_RUNTIME_AUDIO_SILENT_FALLBACK'],
    schemaPointers: [],
  },
  GE_E011: {
    invariantViolated: 'Active body count cannot exceed manifest.world.bodyCapacity.',
    canonicalCause: 'world.spawnBody/spawnCrowdBatch/spawnVatEntity exceeded manifest.world.bodyCapacity and returned NONE_ENTITY.',
    minimalRepro: 'defineGame({ world: { bodyCapacity: 8 } }, ... ) // spawning 9+ bodies without despawn()',
    fixRecipe: [
      'Increase manifest.world.bodyCapacity to cover peak live bodies plus headroom.',
      'Call g.world.despawn(entity) on expired projectiles/units and check entity !== NONE_ENTITY.',
    ],
    verifyCmd: 'gerry sim src/game.ts --ticks 300 --strict --json',
    relatedCodes: ['GE_E005'],
    schemaPointers: [],
  },
  GE_E012: {
    invariantViolated: 'Gameplay code inside defineGame() must remain DOM-free and Worker/headless-safe.',
    canonicalCause: 'defineGame() accessed a browser DOM global (window, document, navigator, etc.) during headless or Worker execution.',
    minimalRepro: 'defineGame(manifest, (g) => { g.behavior("init", { start() { document.title = "x"; } }); })',
    fixRecipe: [
      'Move all DOM/UI/canvas logic to src/main.ts and communicate via g.ui.state / g.ui.emit / g.commands.on.',
      'Never reference window or document inside src/game.ts.',
    ],
    verifyCmd: 'gerry sim src/game.ts --ticks 60 --strict --json',
    relatedCodes: ['GE_RUNTIME_EAGER_THREE', 'GE_EVAL_T1_EAGER_IMPORT'],
    schemaPointers: [],
  },
});

function extractGameplayNodes(ts, repoRoot) {
  const srcDir = resolve(repoRoot, 'packages/gameplay/src');
  const diagPaths = [
    resolve(srcDir, 'diagnostics.ts'),
    resolveFileWithFallback(repoRoot, 'packages/runtime/src/errors.ts'),
  ].filter((p) => Boolean(p) && existsSync(p));

  const declaredSet = new Set();
  for (const diagPath of diagPaths) {
    const diagText = readFileSync(diagPath, 'utf8');
    const diagSf = ts.createSourceFile(diagPath, diagText, ts.ScriptTarget.ES2022, true);
    ts.forEachChild(diagSf, (node) => {
      if (
        ts.isTypeAliasDeclaration(node) &&
        node.name.text === 'GerryDiagnosticCode' &&
        ts.isUnionTypeNode(node.type)
      ) {
        for (const t of node.type.types) {
          if (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)) {
            if (/^GE_E\d{3}$/.test(t.literal.text)) {
              declaredSet.add(t.literal.text);
            }
          }
        }
      }
    });
    if (declaredSet.size > 0) break;
  }
  const declared = [...declaredSet].sort();

  const emittersByCode = new Map();
  const allLiteralCodes = new Set();
  const files = readdirSync(srcDir)
    .filter((f) => f.endsWith('.ts'))
    .sort();

  for (const file of files) {
    const abs = resolve(srcDir, file);
    const text = readFileSync(abs, 'utf8');
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.ES2022, true);
    const rel = `packages/gameplay/src/${file}`;

    for (const lit of collectLiteralErrorCodes(ts, sf)) {
      allLiteralCodes.add(lit);
    }

    const pushItem = (code, severity, phase, message, fix) => {
      if (!emittersByCode.has(code)) emittersByCode.set(code, []);
      emittersByCode.get(code).push({ code, severity, phase, message, fix, file: rel });
    };

    const visit = (node) => {
      if (ts.isObjectLiteralExpression(node)) {
        const code = getPropertyStringText(ts, node, 'code');
        if (code && /^GE_E\d{3}$/.test(code)) {
          const severity = getPropertyStringText(ts, node, 'severity') ?? 'warn';
          const phase = getPropertyStringText(ts, node, 'phase') ?? 'runtime';
          const message = getPropertyStringText(ts, node, 'message');
          const fix = getPropertyStringText(ts, node, 'fix');
          if (message !== null && fix !== null) {
            pushItem(code, severity, phase, message, fix);
          }
        }
      } else if (
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'reportTopologyError' &&
        node.arguments.length >= 2
      ) {
        pushItem(
          'GE_E007',
          'error',
          'scene',
          exprToReadableText(ts, node.arguments[0]),
          exprToReadableText(ts, node.arguments[1]),
        );
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  for (const code of declared) {
    if (!emittersByCode.has(code)) {
      throw new Error(`Declared GerryDiagnosticCode '${code}' has no diagnostic emitter in packages/gameplay/src/*.ts`);
    }
  }
  for (const lit of allLiteralCodes) {
    if (!declared.includes(lit)) {
      throw new Error(`Orphan error code literal '${lit}' in packages/gameplay/src/*.ts is not in GerryDiagnosticCode`);
    }
  }

  return declared.map((code) => {
    const entries = emittersByCode.get(code) ?? [];
    const severities = [...new Set(entries.map((e) => e.severity))].sort().join('/');
    const phases = [...new Set(entries.map((e) => e.phase))].sort().join('/');
    const sources = [...new Set(entries.map((e) => e.file))].sort().join(', ');
    const emitterTrigger = [...new Set(entries.map((e) => e.message))].sort().join(' / ');
    const emitterFixes = [...new Set(entries.map((e) => e.fix))].sort();
    const meta = GAMEPLAY_META[code];
    if (!meta) {
      throw new Error(`Missing GAMEPLAY_META entry for '${code}' in scripts/gen-error-graph.mjs`);
    }

    return {
      schema: 'gerry.error-node/1',
      code,
      domain: 'gameplay',
      severity: severities || 'warn',
      phase: phases || 'runtime',
      source: sources,
      invariantViolated: meta.invariantViolated,
      canonicalCause: meta.canonicalCause || emitterTrigger,
      minimalRepro: meta.minimalRepro,
      fixRecipe: meta.fixRecipe.length > 0 ? meta.fixRecipe : emitterFixes,
      verifyCmd: meta.verifyCmd,
      relatedCodes: [...meta.relatedCodes].sort(),
      schemaPointers: [...meta.schemaPointers].sort(),
      _emitterTriggers: emitterTrigger,
      _emitterFixes: emitterFixes.join(' / '),
    };
  });
}

// ---------------------------------------------------------------------------
// 2. SpatialOracle Categories (GE_ORACLE_*)
// ---------------------------------------------------------------------------

const ORACLE_META = Object.freeze({
  spawn_on_nav_wall: {
    code: 'GE_ORACLE_SPAWN_ON_NAV_WALL',
    severity: 'error',
    invariantViolated: 'Nav-enabled entities must spawn on walkable nav cells (NavSampleStatus !== Wall).',
    canonicalCause: 'An entity with AI nav enabled spawned inside a NAV_WALL cell on the active 2D or 3D flow-field grid.',
    minimalRepro: 'g.ai.nav.configure(-10, -10, 1, 20, 20) // plus nav wall stamp at (0, 0) and spawnBody at (0, 0.5, 0)',
    fixRecipe: [
      'Move the entity spawn position outside blocked nav cells or clear the static obstacle blocking that cell.',
      'Re-verify nav cell walkability via g.ai.nav.sample(...) or g.ai.nav2d.sample(...).',
    ],
    verifyCmd: 'gerry sim src/game.ts --spatial-check --json',
    relatedCodes: ['GE_SIM_SPATIAL_SPAWN_ON_NAV_WALL', 'GE_ORACLE_NAV_DISCONNECTED'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  spawn_in_solid: {
    code: 'GE_ORACLE_SPAWN_IN_SOLID',
    severity: 'error',
    invariantViolated: 'Dynamic/kinematic entities must spawn clear of solid static/dynamic geometry (no initial penetration).',
    canonicalCause: 'Entity center raycast reported PQ_HIT_STARTED_INSIDE or core overlapSphere hit non-descendant solid collider at spawn.',
    minimalRepro: '{ "entities": [{ "id": "crate", "shape": "crate", "position": [0, 0, 0] }] } // overlapping floor box y in [-1, 0]',
    fixRecipe: [
      'Raise or offset entity spawn position by at least its collider half-extent plus 0.05m clearance.',
      'Or set collision: "none" / sensor: true for purely decorative or trigger entities.',
    ],
    verifyCmd: 'gerry sim src/game.ts --spatial-check --json',
    relatedCodes: ['GE_SIM_SPATIAL_SPAWN_IN_SOLID', 'GE_INSPECT_ENTITY_GCOL_OVERLAP', 'GE_ORACLE_PENETRATION'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  spawn_in_void: {
    code: 'GE_ORACLE_SPAWN_IN_VOID',
    severity: 'error',
    invariantViolated: 'Under downward gravity (gravityY < -0.1), physical entities must have solid floor within maxFloorDropM.',
    canonicalCause: 'Downward raycast from entity spawn position found no solid floor within maxFloorDropM (default 50m).',
    minimalRepro: '{ "entities": [{ "id": "crate", "shape": "crate", "position": [100, 1, 100] }] } // outside 20x20 floor',
    fixRecipe: [
      'Move entity spawn over solid floor staticBox / .gcol floor geometry.',
      'Or extend the floor collider / set gravity: [0, 0, 0] for top-down 2D or zero-g arenas.',
    ],
    verifyCmd: 'gerry sim src/game.ts --spatial-check --json',
    relatedCodes: ['GE_SIM_SPATIAL_SPAWN_IN_VOID', 'GE_ORACLE_SETTLE_DRIFT'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  nav_disconnected: {
    code: 'GE_ORACLE_NAV_DISCONNECTED',
    severity: 'error',
    invariantViolated: 'All required arena/waypoint navigation pairs must be connected on the active nav grid.',
    canonicalCause: 'ai.nav.areConnected(...) or ai.nav2d.areConnected(...) returned false for a checked coordinate pair.',
    minimalRepro: 'g.ai.nav2d.stampCircle(0, 0, 12, 255) // sealing corridor between (-4,-4) and (4,4)',
    fixRecipe: [
      'Widen corridors beyond nav cellM and ensure static obstacles do not completely bisect the playfield.',
      'Verify goal coordinates lie inside configured nav grid bounds [origin, origin + w*cellM].',
    ],
    verifyCmd: 'gerry sim src/game.ts --spatial-check --json',
    relatedCodes: ['GE_SIM_SPATIAL_NAV_DISCONNECTED', 'GE_ORACLE_SPAWN_ON_NAV_WALL', 'GE_EVAL_T2_NAV2D_DISCONNECTED'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  settle_drift: {
    code: 'GE_ORACLE_SETTLE_DRIFT',
    severity: 'error|warn',
    invariantViolated: 'Initially resting entities must settle within maxDriftM without falling out of world or exploding.',
    canonicalCause: 'Entity drifted > maxDriftM, exceeded maxSpeedMps, fell below y=-100, or produced non-finite coordinates during settle ticks.',
    minimalRepro: 'spawnBody({ shape: g.shapes.crate, x: 0, y: 3, z: 0 }) // unsupported above floor -> drifts > 0.5m over 60 ticks',
    fixRecipe: [
      'Place resting props flush on floor surface (center y = floorTop + halfHeight) so they settle immediately.',
      'Check for overlapping colliders imparting impulse or NaN velocities.',
    ],
    verifyCmd: 'gerry sim src/game.ts --spatial-check --json',
    relatedCodes: ['GE_SIM_SPATIAL_SETTLE_DRIFT', 'GE_ORACLE_SPAWN_IN_VOID', 'GE_ORACLE_PENETRATION'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  penetration: {
    code: 'GE_ORACLE_PENETRATION',
    severity: 'error',
    invariantViolated: 'Non-sensor non-hierarchy physical entities must not interpenetrate static or dynamic colliders.',
    canonicalCause: 'SpatialOracle sphere-overlap sweep detected overlap between an entity and another dynamic or static solid collider.',
    minimalRepro: 'spawnBody({ shape: crate, x: 0, y: 1, z: 0 }); spawnBody({ shape: crate, x: 0.1, y: 1, z: 0 });',
    fixRecipe: [
      'Separate overlapping entity positions beyond sum of half-extents + 0.02m margin.',
      'Attach parent-child parts with g.world.setParent(...) and configure collisionGroups filters for intentional multi-part rigs.',
    ],
    verifyCmd: 'gerry sim src/game.ts --spatial-check --json',
    relatedCodes: ['GE_SIM_SPATIAL_PENETRATION', 'GE_INSPECT_STATIC_OVERLAP', 'GE_INSPECT_ENTITY_GCOL_OVERLAP'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/CollisionGroupSpec'],
  },
  raycast_self_hit: {
    code: 'GE_ORACLE_RAYCAST_SELF_HIT',
    severity: 'error',
    invariantViolated: 'Entity raycasts must not strike the originating entity or any hierarchy descendant.',
    canonicalCause: 'assertNoRaycastSelfHit() hit the source entity or a child attached via setParent() at short TOI.',
    minimalRepro: 'g.world.setParent(barrel, hull); g.world.raycast(hull.x, hull.y, hull.z, 1, 0, 0, 10, hit);',
    fixRecipe: [
      'Offset ray origin past child collider bounds and pass { exclude: originEntity, groups: { membership, filter } }.',
      'Assign non-colliding collisionGroups or sensor: true on decorative child turrets.',
    ],
    verifyCmd: 'gerry sim src/game.ts --spatial-check --json',
    relatedCodes: ['GE_SIM_SPATIAL_RAYCAST_SELF_HIT', 'GE_EVAL_T2_RAYCAST_SELF_HIT'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/CollisionGroupSpec'],
  },
});

function extractSpatialOracleNodes(ts, repoRoot) {
  const oraclePath = resolveFileWithFallback(repoRoot, 'packages/gameplay/src/spatial-oracle.ts');
  if (!oraclePath) {
    throw new Error('Missing packages/gameplay/src/spatial-oracle.ts');
  }
  const text = readFileSync(oraclePath, 'utf8');
  const sf = ts.createSourceFile(oraclePath, text, ts.ScriptTarget.ES2022, true);
  const categories = new Set();

  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const cat = getPropertyStringText(ts, node, 'category');
      if (cat && /^[a-z0-9_]+$/.test(cat)) {
        categories.add(cat);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  for (const cat of Object.keys(ORACLE_META)) {
    if (!categories.has(cat)) {
      throw new Error(`Expected SpatialOracle category '${cat}' missing in packages/gameplay/src/spatial-oracle.ts`);
    }
  }
  for (const cat of categories) {
    if (!ORACLE_META[cat]) {
      throw new Error(`Orphan SpatialOracle category '${cat}' in spatial-oracle.ts lacks ORACLE_META entry`);
    }
  }

  return [...categories].sort().map((cat) => {
    const meta = ORACLE_META[cat];
    return {
      schema: 'gerry.error-node/1',
      code: meta.code,
      domain: 'spatial-oracle',
      severity: meta.severity,
      phase: 'oracle',
      source: 'packages/gameplay/src/spatial-oracle.ts',
      invariantViolated: meta.invariantViolated,
      canonicalCause: meta.canonicalCause,
      minimalRepro: meta.minimalRepro,
      fixRecipe: [...meta.fixRecipe],
      verifyCmd: meta.verifyCmd,
      relatedCodes: [...meta.relatedCodes].sort(),
      schemaPointers: [...meta.schemaPointers].sort(),
    };
  });
}

// ---------------------------------------------------------------------------
// 3. CLI, Scene, Schema, Inspect, Cook, Doctor & Sim Diagnostics
// ---------------------------------------------------------------------------

const CLI_EXACT_META = Object.freeze({
  GE_CLI_ARGS: {
    phase: 'cli',
    invariantViolated: 'CLI flags and option values must be valid, non-empty, and well-formed.',
    canonicalCause: 'Unknown CLI flag or missing/dash-prefixed option value passed to `gerry`.',
    minimalRepro: 'gerry doctor --max-entry-bytes abc --json',
    fixRecipe: [
      'Inspect `gerry --help` for valid command syntax and option names.',
      'Pass non-empty option values that do not begin with `-` (or use `--flag=value`).',
    ],
    verifyCmd: 'gerry --help',
    relatedCodes: ['GE_CLI_ERROR', 'GE_COOK_ARGS', 'GE_PREFLIGHT_ARGS'],
    schemaPointers: [],
  },
  GE_CLI_ERROR: {
    phase: 'cli',
    invariantViolated: 'Top-level CLI command execution must complete without uncaught runtime or I/O errors.',
    canonicalCause: 'A `gerry` CLI subcommand threw an error (invalid subcommand, unreadable lockfile, or I/O failure).',
    minimalRepro: 'gerry unknown-cmd --json',
    fixRecipe: [
      'Read the reported `message` and verify `gerry.lock.json`, `gerry.config.json`, and input paths.',
      'Run `gerry doctor --json` to verify Node version, lockfile parity, and Wasm cache.',
    ],
    verifyCmd: 'gerry doctor --json',
    relatedCodes: ['GE_CLI_ARGS', 'GE_WASM_OFFLINE', 'GE_WASM_INTEGRITY'],
    schemaPointers: ['packages/cli/schemas/gerry-lock.v1.schema.json'],
  },
  GE_CLI_OPTIONAL_PKG_MISSING: {
    phase: 'cli',
    invariantViolated: 'Optional CLI dispatchers (`gerry visual`, `gerry live`, `gerry mcp`) require `@gerry-engine/mcp` to be installed or present in the monorepo.',
    canonicalCause: 'Invoked `gerry visual|live|mcp` when `@gerry-engine/mcp` could not be resolved.',
    minimalRepro: 'gerry mcp --json // without @gerry-engine/mcp installed',
    fixRecipe: [
      'Install `@gerry-engine/mcp` (or run inside a workspace containing `packages/mcp`) before invoking `gerry visual|live|mcp`.',
    ],
    verifyCmd: 'gerry --help',
    relatedCodes: ['GE_CLI_ERROR'],
    schemaPointers: [],
  },
  GE_COLLISION_MODE: {
    phase: 'scene',
    invariantViolated: 'Scene entity and staticChunk `collision` mode must be `"solid"`, `"visual-only"`, or `"none"`.',
    canonicalCause: 'An entity or `staticChunks[i]` declared an unsupported `collision` string value.',
    minimalRepro: '{ "staticChunks": [{ "url": "arena.glb", "collision": "ghost" }] }',
    fixRecipe: [
      'Change `collision` to `"solid"`, `"visual-only"`, or `"none"` (or `{ "group": "<id>" }` on entities).',
    ],
    verifyCmd: 'gerry cook scene scene.gscene.json --strict --json',
    relatedCodes: ['GE_STATIC_CHUNK_TYPE', 'GE_SCENE_UNKNOWN_COLLISION_GROUP'],
    schemaPointers: [
      'packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneStaticChunkSpec',
      'packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec',
    ],
  },
  GE_COOK_ARGS: {
    phase: 'cook',
    invariantViolated: '`gerry cook <collision|vat|mesh>` requires valid flags and `<input> <output>` positional paths.',
    canonicalCause: 'Unsupported flag, control character, missing `--clips` for `vat`, or wrong positional arg count.',
    minimalRepro: 'gerry cook vat model.glb out/hero --json',
    fixRecipe: [
      'Pass exact `<input> <output>` positional arguments plus required flags (`--clips <spec>` for `vat`).',
      'Run `gerry cook --help` for supported flags per cooker target.',
    ],
    verifyCmd: 'gerry cook --help',
    relatedCodes: ['GE_COOK_SUBCOMMAND', 'GE_COOK_ERROR'],
    schemaPointers: ['packages/cli/schemas/gerry-vat.v1.schema.json'],
  },
  GE_COOK_BUNDLE_ERROR: {
    phase: 'cook',
    invariantViolated: '`gerry cook bundle` requires a valid `.gscene.json` inside `--root` with all referenced assets readable.',
    canonicalCause: 'Scene JSON parse/validation failed or bundle packing could not read an input asset.',
    minimalRepro: 'gerry cook bundle missing.gscene.json --out out.gscnb --json',
    fixRecipe: [
      'Fix all reported scene validation errors first via `gerry cook scene <scene.gscene.json> --strict --json`.',
      'Verify all relative asset paths exist inside `--root` before packing `.gscnb`.',
    ],
    verifyCmd: 'gerry cook bundle scene.gscene.json --out scene.gscnb --strict --json',
    relatedCodes: ['GE_COOK_SCENE_ERROR', 'GE_MISSING_FILE', 'GE_ROOT_TRAVERSAL'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_COOK_ERROR: {
    phase: 'cook',
    invariantViolated: 'Asset cooker CLI (`collision`, `vat`, `mesh`, `bundle`) must receive valid inputs and emit valid cooked artifacts.',
    canonicalCause: 'Asset cooker threw a fatal error while reading GLB/TMJ/LDtk/VAT inputs, checking `--check` parity, or writing output.',
    minimalRepro: 'node tools/asset-cooker/cli.mjs --cook-mesh missing.glb out.glb --json',
    fixRecipe: [
      'Verify the input asset path, format, and `--root` boundary; inspect `message` for the failing stage.',
      'If `--check` failed, re-run without `--check` to regenerate deterministic cooked outputs.',
    ],
    verifyCmd: 'node tools/asset-cooker/cli.mjs --self-test',
    relatedCodes: ['GE_COOK_WARN', 'GE_COOK_ARGS', 'GE_COOK_SPAWN_ERROR'],
    schemaPointers: ['packages/cli/schemas/gerry-vat.v1.schema.json'],
  },
  GE_COOK_INFO: {
    phase: 'cook',
    invariantViolated: 'Cooker JSON diagnostics always carry a canonical `GE_COOK_*` code.',
    canonicalCause: 'Informational fallback code applied when `normalizeCookerDiagnosticItem` normalizes an untagged cooker diagnostic.',
    minimalRepro: 'normalizeCookerDiagnosticItem("info note", root)',
    fixRecipe: [
      'Assign an explicit `GE_COOK_*` code to structured cooker diagnostics.',
    ],
    verifyCmd: 'node tools/asset-cooker/cli.mjs --self-test',
    relatedCodes: ['GE_COOK_WARN', 'GE_COOK_ERROR', 'GE_INFO'],
    schemaPointers: [],
  },
  GE_COOK_SCENE_ERROR: {
    phase: 'cook',
    invariantViolated: '`gerry cook scene` requires valid JSON and `--root`-confined `.gscene.json` input.',
    canonicalCause: 'Scene file could not be read/parsed or escaped `--root` before schema validation.',
    minimalRepro: 'gerry cook scene broken.gscene.json --root assets --json',
    fixRecipe: [
      'Verify the `.gscene.json` file exists inside `--root` and contains valid JSON.',
      'Fix reported `/path` errors and rerun `gerry cook scene <scene.gscene.json> --strict --json`.',
    ],
    verifyCmd: 'gerry cook scene scene.gscene.json --strict --json',
    relatedCodes: ['GE_COOK_BUNDLE_ERROR', 'GE_SCENE_ROOT_TYPE', 'GE_ROOT_TRAVERSAL'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_COOK_SPAWN_ERROR: {
    phase: 'cook',
    invariantViolated: '`gerry cook` must locate `tools/asset-cooker/cli.mjs` or staged `packages/cli/cooker/cli.mjs`.',
    canonicalCause: 'Spawning the asset-cooker Node subprocess failed because the cooker binary was missing or unexecutable.',
    minimalRepro: 'gerry cook mesh in.glb out.glb --json // with missing packages/cli/cooker/cli.mjs',
    fixRecipe: [
      'Run `node scripts/build-packages.mjs --sync-cooker-only` in the monorepo to stage `packages/cli/cooker`.',
      'Verify `packages/cli/cooker/cli.mjs` exists in installed `@gerry-engine/cli`.',
    ],
    verifyCmd: 'node scripts/build-packages.mjs --sync-cooker-only',
    relatedCodes: ['GE_COOK_ERROR', 'GE_PREFLIGHT_COOKER_PARITY'],
    schemaPointers: [],
  },
  GE_COOK_SUBCOMMAND: {
    phase: 'cook',
    invariantViolated: '`gerry cook <target>` only accepts `scene`, `bundle`, `collision`, `vat`, or `mesh`.',
    canonicalCause: 'An unknown subcommand was passed to `gerry cook`.',
    minimalRepro: 'gerry cook texture a.png b.ktx2 --json',
    fixRecipe: [
      'Use one of the supported targets: `gerry cook <scene|bundle|collision|vat|mesh> ...`.',
    ],
    verifyCmd: 'gerry cook --help',
    relatedCodes: ['GE_COOK_ARGS'],
    schemaPointers: [],
  },
  GE_COOK_WARN: {
    phase: 'cook',
    invariantViolated: 'Cooked assets should satisfy triangle/seam/LOD/material budgets without cooker warnings.',
    canonicalCause: 'Asset cooker emitted a non-fatal warning (e.g. high VAT seam error, missing optional texture, or fallback material).',
    minimalRepro: 'node tools/asset-cooker/cli.mjs --cook-vat hero.glb out/hero --clips idle:0-10 --json',
    fixRecipe: [
      'Inspect `warnings[]` / `diagnostics[]` in the `--json` envelope and tune `--max-verts`, `--fps`, or collision materials.',
    ],
    verifyCmd: 'node tools/asset-cooker/cli.mjs --self-test',
    relatedCodes: ['GE_COOK_ERROR', 'GE_VAT_SCHEMA'],
    schemaPointers: ['packages/cli/schemas/gerry-vat.v1.schema.json'],
  },
  GE_DOC_ERROR: {
    phase: 'cli',
    invariantViolated: '`gerry doc <truth|lookup|schema|diagnose>` requires valid subcommands, schema pointers, and readable repository docs.',
    canonicalCause: '`gerry doc` failed due to unknown subcommand, missing query/pointer argument, or invalid schema reference.',
    minimalRepro: 'gerry doc unknown --json',
    fixRecipe: [
      'Use one of `gerry doc truth`, `gerry doc lookup <query>`, `gerry doc schema <pointer>`, or `gerry doc diagnose <code|json>`.',
    ],
    verifyCmd: 'gerry doc truth --json',
    relatedCodes: ['GE_CLI_ARGS', 'GE_CLI_ERROR'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_INFO: {
    phase: 'cli',
    invariantViolated: 'CLI JSON diagnostics always carry a canonical `GE_*` code.',
    canonicalCause: 'Fallback diagnostic code applied when an untagged string or object without `.code` is normalized by `buildCliJsonEnvelope`.',
    minimalRepro: 'buildCliJsonEnvelope({ command: "info", ok: true, diagnostics: ["note"] })',
    fixRecipe: [
      'Assign an explicit `GE_*` code to all custom diagnostic objects before passing to `buildCliJsonEnvelope`.',
    ],
    verifyCmd: 'pnpm exec vitest run packages/cli/tests',
    relatedCodes: ['GE_CLI_ERROR'],
    schemaPointers: [],
  },
  GE_INSPECT_ENTITY_GCOL_OVERLAP: {
    phase: 'inspect',
    invariantViolated: 'Placed scene entities with collision must not deeply intersect static `.gcol` geometry.',
    canonicalCause: 'SAT OBB penetration > 0.05m and intersection volume > 15% between a scene entity and a solid `.gcol` shape.',
    minimalRepro: 'gerry inspect scene.gscene.json --strict --json // entity spawned inside arena.gcol wall',
    fixRecipe: [
      'Move the entity position outside the `.gcol` solid collider with >= 0.05m clearance.',
      'Or set `collision: "none"` on decorative entities.',
    ],
    verifyCmd: 'gerry inspect scene.gscene.json --strict --json',
    relatedCodes: ['GE_ORACLE_SPAWN_IN_SOLID', 'GE_INSPECT_STATIC_OVERLAP'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_INSPECT_ENTITY_SCALE_COLLIDER: {
    phase: 'inspect',
    invariantViolated: 'Physical scene entities should use unit scale `[1, 1, 1]` because `scale` does not rescale colliders.',
    canonicalCause: 'Entity with collider semantics specified non-unit world scale.',
    minimalRepro: '{ "entities": [{ "id": "big_crate", "shape": "crate", "scale": [2, 2, 2] }] }',
    fixRecipe: [
      'Define a dedicated `ShapeSpec` with `dims` sized for `scale: 1` or bake the mesh at unit scale.',
      'Or set `collision: "visual-only"` / `"none"` if the scaled entity is non-physical.',
    ],
    verifyCmd: 'gerry inspect scene.gscene.json --strict --json',
    relatedCodes: ['GE_E009'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/ShapeSpec'],
  },
  GE_INSPECT_ERROR: {
    phase: 'inspect',
    invariantViolated: '`gerry inspect` requires one valid `.gscene.json`, `.gscnb`, `.glb`, or `.gcol` file inside `--root`.',
    canonicalCause: 'Invalid inspect arguments, missing target file, unsupported extension, or `--root` boundary violation.',
    minimalRepro: 'gerry inspect missing.gscnb --json',
    fixRecipe: [
      'Pass a single existing `.gscene.json`, `.gscnb`, `.glb`, or `.gcol` path strictly inside `--root`.',
    ],
    verifyCmd: 'gerry inspect --help',
    relatedCodes: ['GE_MISSING_FILE', 'GE_ROOT_TRAVERSAL'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_INSPECT_GHOST_COLLIDER: {
    phase: 'inspect',
    invariantViolated: 'Every solid non-sensor `.gcol` collider must correspond to nearby visual geometry (< 5% visual overlap = ghost).',
    canonicalCause: 'A solid `.gcol` box (> 0.05 m^3) has < 5% overlap with any static or entity visual mesh.',
    minimalRepro: 'gerry inspect scene.gscene.json --strict --json // stale box in arena.gcol after removing visual wall',
    fixRecipe: [
      'Re-bake `.gcol` from the current level GLB via `gerry cook collision`, or remove the stale collider.',
      'Mark intentional trigger volumes as sensors or `startDisabled` in `.gcol`.',
    ],
    verifyCmd: 'gerry inspect scene.gscene.json --strict --json',
    relatedCodes: ['GE_INSPECT_UNCOVERED_MESH', 'GE_INSPECT_STATIC_OVERLAP'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_INSPECT_GLB_BOUNDS: {
    phase: 'inspect',
    invariantViolated: 'Every GLB mesh primitive must provide valid finite `POSITION` accessor min/max bounds.',
    canonicalCause: 'Zero-dep GLB bounds extractor encountered missing/non-finite `POSITION` bounds or malformed accessor metadata.',
    minimalRepro: 'gerry inspect broken.glb --json',
    fixRecipe: [
      'Re-export or cook the GLB via `gerry cook mesh <in.glb> <out.glb>` so valid `POSITION` bounds are written.',
    ],
    verifyCmd: 'gerry inspect model.glb --strict --json',
    relatedCodes: ['GE_INSPECT_UNCOVERED_MESH'],
    schemaPointers: [],
  },
  GE_INSPECT_STATIC_OVERLAP: {
    phase: 'inspect',
    invariantViolated: 'Static `.gcol` shapes and static entities must not overlap > 0.05m depth and > 10% volume.',
    canonicalCause: 'SAT OBB check found two static `.gcol` boxes or static entities overlapping beyond tolerance.',
    minimalRepro: 'gerry inspect overlap.gcol --strict --json',
    fixRecipe: [
      'Separate overlapping static boxes or trim co-penetrating `.gcol` shapes before re-baking.',
      'Keep static entity placements clear of `.gcol` walls beyond `0.05m`.',
    ],
    verifyCmd: 'gerry inspect scene.gscene.json --strict --json',
    relatedCodes: ['GE_INSPECT_ENTITY_GCOL_OVERLAP', 'GE_ORACLE_PENETRATION'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_INSPECT_UNCOVERED_MESH: {
    phase: 'inspect',
    invariantViolated: 'Static solid visual meshes (> 0.25 m^3) must have >= 50% `.gcol` collider coverage.',
    canonicalCause: 'A solid `staticChunks` GLB mesh has < 50% intersection volume with `.gcol` shapes.',
    minimalRepro: 'gerry inspect scene.gscene.json --strict --json // wall mesh excluded from arena.gcol without visual-only',
    fixRecipe: [
      'Re-bake `.gcol` from the static chunk GLB using `gerry cook collision`.',
      'Or add decorative meshes to `excludeNodes`/`dynamicNodes` or set chunk `collision: "visual-only"`.',
    ],
    verifyCmd: 'gerry inspect scene.gscene.json --strict --json',
    relatedCodes: ['GE_INSPECT_GHOST_COLLIDER', 'GE_COLLISION_MODE'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneStaticChunkSpec'],
  },
  GE_INSPECT_VAT_ERROR: {
    phase: 'inspect',
    invariantViolated: 'Referenced `.vat.json` manifests inspected via `gerry inspect` must pass structural VAT validation.',
    canonicalCause: 'Passive inspection of a `.vat.json` artifact failed due to malformed JSON, missing payload files, or invalid `gerry.vat/1` schema.',
    minimalRepro: 'gerry inspect broken.vat.json --strict --json',
    fixRecipe: [
      'Re-cook the VAT asset with `gerry cook vat <in.glb> <outDir>/<name> --clips <spec> --json` and ensure `.mesh.glb`/`.ktx2` sit beside it.',
    ],
    verifyCmd: 'gerry inspect hero.vat.json --strict --json',
    relatedCodes: ['GE_VAT_JSON', 'GE_VAT_READ', 'GE_VAT_SCHEMA', 'GE_VAT_TYPE'],
    schemaPointers: ['packages/cli/schemas/gerry-vat.v1.schema.json'],
  },
  GE_MISSING_FILE: {
    phase: 'scene',
    invariantViolated: 'Every asset, mesh, sound, VAT, or `.gcol` path referenced in a scene must exist on disk (or in `.gscnb`).',
    canonicalCause: 'Referenced file path does not exist at the resolved location inside `--root`.',
    minimalRepro: '{ "collision": { "gcol": "does-not-exist.gcol" } }',
    fixRecipe: [
      'Fix the relative POSIX path or generate the missing asset (`gerry cook ...`).',
      'Check `--root` if running from a parent directory.',
    ],
    verifyCmd: 'gerry cook scene scene.gscene.json --strict --json',
    relatedCodes: ['GE_NOT_A_FILE', 'GE_ROOT_TRAVERSAL', 'GE_REF_EMPTY'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_NOT_A_FILE: {
    phase: 'scene',
    invariantViolated: 'Scene asset references must resolve to regular files, never directories.',
    canonicalCause: 'A scene asset or `.gcol`/`.vat.json` path resolved to a directory or non-regular filesystem entry.',
    minimalRepro: '{ "collision": { "gcol": "assets/" } }',
    fixRecipe: [
      'Point the reference to a specific regular file (e.g. `assets/arena.gcol`) rather than a directory.',
    ],
    verifyCmd: 'gerry cook scene scene.gscene.json --strict --json',
    relatedCodes: ['GE_MISSING_FILE', 'GE_REF_EMPTY'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_REF_CONTROL_CHAR: {
    phase: 'scene',
    invariantViolated: 'Asset and scene path strings must not contain NUL or ASCII control characters (0x00..0x1f, 0x7f).',
    canonicalCause: 'A path string in `.gscene.json` or `.vat.json` contained control characters.',
    minimalRepro: '{ "collision": { "gcol": "arena\\u0000.gcol" } }',
    fixRecipe: [
      'Remove control characters and use clean relative POSIX paths.',
    ],
    verifyCmd: 'gerry cook scene scene.gscene.json --strict --json',
    relatedCodes: ['GE_REF_EMPTY', 'GE_REF_FLAG_INJECTION', 'GE_REF_NON_LOCAL'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_REF_EMPTY: {
    phase: 'scene',
    invariantViolated: 'Asset and scene reference paths must be non-empty strings.',
    canonicalCause: 'A scene asset, mesh, sound, or VAT path was empty, whitespace-only, or only a `#fragment` / `?query`.',
    minimalRepro: '{ "assets": { "sounds": { "hit": "" } } }',
    fixRecipe: [
      'Provide a non-empty relative POSIX path to the asset file.',
    ],
    verifyCmd: 'gerry cook scene scene.gscene.json --strict --json',
    relatedCodes: ['GE_SCENE_ASSET_EMPTY', 'GE_MISSING_FILE'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_REF_FLAG_INJECTION: {
    phase: 'scene',
    invariantViolated: 'Asset reference paths must not start with `-` (CLI flag-injection guard).',
    canonicalCause: 'A file reference inside a scene or VAT manifest began with `-`.',
    minimalRepro: '{ "collision": { "gcol": "--output.gcol" } }',
    fixRecipe: [
      'Prefix or rename the asset so its relative path does not start with `-` (e.g. `./file.gcol`).',
    ],
    verifyCmd: 'gerry cook scene scene.gscene.json --strict --json',
    relatedCodes: ['GE_REF_CONTROL_CHAR', 'GE_REF_NON_LOCAL'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_REF_NON_LOCAL: {
    phase: 'scene',
    invariantViolated: 'Scene asset references must be local relative paths (no URL schemes, UNC paths, or Windows drive prefixes).',
    canonicalCause: 'A reference used a URL scheme (`http://`, `file://`), a Windows drive prefix, or a UNC share path.',
    minimalRepro: '{ "collision": { "gcol": "file:///assets/arena.gcol" } }',
    fixRecipe: [
      'Replace absolute, drive-prefixed, or URL paths with a relative POSIX path inside `--root`.',
    ],
    verifyCmd: 'gerry cook scene scene.gscene.json --strict --json',
    relatedCodes: ['GE_ROOT_TRAVERSAL', 'GE_MISSING_FILE'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_ROOT_TRAVERSAL: {
    phase: 'scene',
    invariantViolated: 'All scene, VAT, and sim asset paths must resolve strictly within `--root`.',
    canonicalCause: 'Relative path segments (`..`) or symlinks resolved outside the canonical `--root` directory.',
    minimalRepro: '{ "collision": { "gcol": "../../../etc/passwd" } }',
    fixRecipe: [
      'Move or copy the asset inside the project `--root` and reference it via a confined relative POSIX path.',
    ],
    verifyCmd: 'gerry cook scene scene.gscene.json --root . --strict --json',
    relatedCodes: ['GE_REF_NON_LOCAL', 'GE_MISSING_FILE'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_PATCH_ERROR: {
    phase: 'scene',
    invariantViolated: '`gerry scene patch` requires valid patch operations, `--root` confinement, zero prototype-pollution keys, and passing scene validation.',
    canonicalCause: '`gerry scene patch` rejected malformed JSON ops, missing `--ops`/`--ops-file`, `--root` escape, or invalid patch target.',
    minimalRepro: 'gerry scene patch scene.gscene.json --op "{\\"op\\":\\"bad\\"}" --json',
    fixRecipe: [
      'Pass valid operations (`upsert_entity`, `remove_entity`, `move_entity`, `set_static_chunk`, `set_light`, `set_camera`, `set_audio_emitter`) without `__proto__`/`constructor`/`prototype`.',
      'Ensure target `.gscene.json` and `--ops-file` remain strictly inside `--root` and test with `--dry-run --json`.',
    ],
    verifyCmd: 'gerry scene patch scene.gscene.json --ops "[]" --dry-run --json',
    relatedCodes: ['GE_ROOT_TRAVERSAL', 'GE_SCENE_ROOT_TYPE'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SIM_AUDIO_NONFINITE: {
    phase: 'sim',
    invariantViolated: 'Headless AudioWorklet DSP output (`--audio-dsp`) must contain zero NaN/Infinity PCM samples.',
    canonicalCause: '`session.audioProof()` detected `nonFiniteSamples > 0` during `gerry sim --audio-dsp`.',
    minimalRepro: 'gerry sim src/game.ts --audio-dsp --ticks 60 --json // invalid NaN gain/filter parameter',
    fixRecipe: [
      'Check `g.audio.play2d`/`play3d`, `setBusGain`, and `setBusLpf` arguments for `NaN`/`Infinity` or out-of-range values.',
      'Inspect `summary.audioProof` metrics and verify `gerry_audio_dsp.wasm` parity.',
    ],
    verifyCmd: 'gerry sim src/game.ts --audio-dsp --ticks 60 --json',
    relatedCodes: ['GE_E010', 'GE_RUNTIME_AUDIO_SUSPENDED', 'GE_SIM_DIAGNOSTIC'],
    schemaPointers: ['packages/cli/schemas/gerry-trace.v1.schema.json'],
  },
  GE_SIM_CHECKPOINT_MISMATCH: {
    phase: 'sim',
    invariantViolated: 'Deterministic replay against a `gerry.trace/1` file must match every recorded checkpoint stateHash.',
    canonicalCause: 'Simulated stateHash at a checkpoint tick differed from `trace.checkpoints[]` during `gerry sim --trace ... --assert-determinism`.',
    minimalRepro: 'gerry sim src/game.ts --trace golden.trace.json --assert-determinism --json',
    fixRecipe: [
      'Ensure Wasm ABI, seed, dim, and scene inputs match the recorded trace.',
      'Eliminate non-deterministic JS state (`Math.random()`, `Date.now()`, Map/Set iteration order) or re-record the trace.',
    ],
    verifyCmd: 'gerry sim src/game.ts --ticks 300 --assert-determinism --json',
    relatedCodes: ['GE_SIM_NONDETERMINISTIC', 'GE_EVAL_T4_NONDETERMINISTIC_TRACE'],
    schemaPointers: ['packages/cli/schemas/gerry-trace.v1.schema.json'],
  },
  GE_SIM_DIAGNOSTIC: {
    phase: 'sim',
    invariantViolated: 'Headless simulation session diagnostics must carry canonical `GE_*` codes.',
    canonicalCause: 'Fallback diagnostic code applied by `gerry sim` when a session diagnostic lacks an explicit `.code`.',
    minimalRepro: 'gerry sim src/game.ts --ticks 60 --strict --json',
    fixRecipe: [
      'Inspect `message` and `path` on the diagnostic and emit structured `GE_*` codes via `GerryDiagnostic`.',
    ],
    verifyCmd: 'gerry sim src/game.ts --ticks 60 --strict --json',
    relatedCodes: ['GE_SIM_ERROR', 'GE_SIM_SPATIAL'],
    schemaPointers: ['packages/cli/schemas/gerry-trace.v1.schema.json'],
  },
  GE_SIM_ERROR: {
    phase: 'sim',
    invariantViolated: '`gerry sim` requires a valid erasable TS/JS game entrypoint exporting `default`, `game`, or `createGame`.',
    canonicalCause: 'Simulation failed due to missing entry file, non-erasable TS syntax (`enum`/`namespace`), missing export, or thrown runtime error.',
    minimalRepro: 'gerry sim src/broken.ts --ticks 60 --json',
    fixRecipe: [
      'Verify `<entry.ts|mjs>` exists inside `--root` and exports `defineGame(...)` as `default` or `game`.',
      'Keep TypeScript syntax erasable (avoid `enum`, `namespace`, and constructor parameter properties) or pass `--export`.',
    ],
    verifyCmd: 'gerry sim src/game.ts --ticks 60 --strict --json',
    relatedCodes: ['GE_E012', 'GE_EVAL_RUNTIME_ERROR'],
    schemaPointers: ['packages/cli/schemas/gerry-trace.v1.schema.json'],
  },
  GE_SIM_NONDETERMINISTIC: {
    phase: 'sim',
    invariantViolated: 'Two identical `gerry sim --assert-determinism` runs with fixed seed/input must yield identical `stateHash`.',
    canonicalCause: 'Run 1 and Run 2 produced different final `stateHash` values under `--assert-determinism`.',
    minimalRepro: 'gerry sim src/game.ts --ticks 300 --assert-determinism --json // game uses Math.random()',
    fixRecipe: [
      'Replace `Math.random()`, `Date.now()`, `performance.now()`, and `crypto.random*()` with a seeded integer PRNG.',
      'Avoid iterating unordered host state and run with `--deterministic` / deterministic Wasm.',
    ],
    verifyCmd: 'gerry sim src/game.ts --ticks 300 --assert-determinism --json',
    relatedCodes: ['GE_SIM_CHECKPOINT_MISMATCH', 'GE_EVAL_T4_NONDETERMINISTIC_API'],
    schemaPointers: ['packages/cli/schemas/gerry-trace.v1.schema.json'],
  },
  GE_SIM_SPATIAL: {
    phase: 'sim',
    invariantViolated: 'Headless simulation under `--spatial-check` must pass `SpatialOracle.runAll()` without findings.',
    canonicalCause: 'Fallback spatial diagnostic emitted when `SpatialOracle` reported a finding or SDK diagnostic without a narrower category code.',
    minimalRepro: 'gerry sim src/game.ts --ticks 60 --spatial-check --strict --json',
    fixRecipe: [
      'Inspect `summary.oracle.findings` and resolve spawn collisions, floor voids, penetrations, or disconnected nav.',
    ],
    verifyCmd: 'gerry sim src/game.ts --ticks 120 --spatial-check --strict --json',
    relatedCodes: [
      'GE_ORACLE_SPAWN_IN_SOLID',
      'GE_ORACLE_SPAWN_IN_VOID',
      'GE_ORACLE_PENETRATION',
      'GE_ORACLE_NAV_DISCONNECTED',
    ],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_STATIC_CHUNK_TYPE: {
    phase: 'scene',
    invariantViolated: 'Every entry in `scene.staticChunks[]` must be a JSON object (`SceneStaticChunkSpec`).',
    canonicalCause: 'An element of `staticChunks` was a primitive, null, or array instead of `{ url, ... }`.',
    minimalRepro: '{ "staticChunks": ["arena.glb"] }',
    fixRecipe: [
      'Wrap each static chunk entry as `{ "url": "<path.glb>", "collision": "solid" }`.',
    ],
    verifyCmd: 'gerry cook scene scene.gscene.json --strict --json',
    relatedCodes: ['GE_COLLISION_MODE', 'GE_SCHEMA_TYPE'],
    schemaPointers: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneStaticChunkSpec'],
  },
  GE_TRACE_DIFF_ERROR: {
    phase: 'sim',
    invariantViolated: '`gerry trace diff` requires two valid `gerry.trace/1` JSON files inside `--root`.',
    canonicalCause: 'Reading, parsing, or schema-validating one of the two trace files failed (or escaped `--root`).',
    minimalRepro: 'gerry trace diff missingA.json traceB.json --json',
    fixRecipe: [
      'Pass two existing `gerry.trace/1` files generated via `gerry sim ... --record <out.json>` inside `--root`.',
    ],
    verifyCmd: 'gerry trace diff a.trace.json b.trace.json --json',
    relatedCodes: ['GE_TRACE_DIVERGED', 'GE_ROOT_TRAVERSAL'],
    schemaPointers: ['packages/cli/schemas/gerry-trace.v1.schema.json'],
  },
  GE_TRACE_DIVERGED: {
    phase: 'sim',
    invariantViolated: 'Two compared `gerry.trace/1` replays under `--assert-identical` / `--strict` must have identical ticks and checkpoint hashes.',
    canonicalCause: '`diffTraces()` detected a diverging tick input, checkpoint `stateHash`, or final hash between trace A and trace B.',
    minimalRepro: 'gerry trace diff traceA.json traceB.json --assert-identical --json',
    fixRecipe: [
      'Inspect `firstDivergingTick` and `stateHashDelta` in `summary`, then remove non-deterministic logic or re-record from identical seed/inputs.',
    ],
    verifyCmd: 'gerry trace diff a.trace.json b.trace.json --assert-identical --json',
    relatedCodes: ['GE_SIM_CHECKPOINT_MISMATCH', 'GE_SIM_NONDETERMINISTIC'],
    schemaPointers: ['packages/cli/schemas/gerry-trace.v1.schema.json'],
  },
  GE_VAT_JSON: {
    phase: 'scene',
    invariantViolated: 'Referenced `.vat.json` manifests must be syntactically valid JSON.',
    canonicalCause: 'JSON.parse failed while reading a `.vat.json` manifest referenced by `assets.vatArchetypes` or an entity.',
    minimalRepro: '{ "assets": { "vatArchetypes": { "mob": { "vatJsonUrl": "bad.vat.json" } } } }',
    fixRecipe: [
      'Re-cook the VAT asset using `gerry cook vat <in.glb> <outDir>/<name> --clips <spec> --json`.',
    ],
    verifyCmd: 'gerry cook scene scene.gscene.json --strict --json',
    relatedCodes: ['GE_VAT_READ', 'GE_VAT_SCHEMA', 'GE_VAT_TYPE'],
    schemaPointers: ['packages/cli/schemas/gerry-vat.v1.schema.json'],
  },
  GE_VAT_READ: {
    phase: 'scene',
    invariantViolated: 'Referenced `.vat.json` manifests must be readable UTF-8 files.',
    canonicalCause: 'Reading a `.vat.json` file from disk or `.gscnb` bundle threw an I/O error.',
    minimalRepro: 'gerry cook scene scene.gscene.json --strict --json // unreadable .vat.json',
    fixRecipe: [
      'Verify file permissions and bundle packaging for the `.vat.json` manifest, or re-cook via `gerry cook vat`.',
    ],
    verifyCmd: 'gerry cook scene scene.gscene.json --strict --json',
    relatedCodes: ['GE_VAT_JSON', 'GE_MISSING_FILE'],
    schemaPointers: ['packages/cli/schemas/gerry-vat.v1.schema.json'],
  },
  GE_VAT_SCHEMA: {
    phase: 'scene',
    invariantViolated: 'VAT manifests must declare `schema: "gerry.vat/1"`.',
    canonicalCause: 'Loaded `.vat.json` specified an unsupported `schema` version.',
    minimalRepro: '{ "schema": "gerry.vat/0", "mesh": {}, "textures": {} }',
    fixRecipe: [
      'Re-cook the VAT asset with the current `gerry cook vat` CLI so `schema: "gerry.vat/1"` is emitted.',
    ],
    verifyCmd: 'gerry cook vat hero.glb out/hero --clips idle:0-10 --json',
    relatedCodes: ['GE_VAT_JSON', 'GE_VAT_TYPE'],
    schemaPointers: ['packages/cli/schemas/gerry-vat.v1.schema.json'],
  },
  GE_VAT_TYPE: {
    phase: 'scene',
    invariantViolated: 'VAT manifests must have a JSON object at their root.',
    canonicalCause: 'A `.vat.json` file parsed as an array or primitive instead of a JSON object.',
    minimalRepro: '[] // saved as hero.vat.json',
    fixRecipe: [
      'Regenerate the `.vat.json` manifest via `gerry cook vat`.',
    ],
    verifyCmd: 'gerry cook vat hero.glb out/hero --clips idle:0-10 --json',
    relatedCodes: ['GE_VAT_JSON', 'GE_VAT_SCHEMA'],
    schemaPointers: ['packages/cli/schemas/gerry-vat.v1.schema.json'],
  },
  GE_WASM_INTEGRITY: {
    phase: 'wasm',
    invariantViolated: 'Downloaded or cached Wasm binaries must match `gerry.lock.json` SHA-256 digests and Sigstore provenance.',
    canonicalCause: 'SHA-256 digest mismatch or failed Sigstore attestation on a Wasm artifact.',
    minimalRepro: 'gerry wasm verify --json // after corrupting cached gerry_sim_simd128.wasm',
    fixRecipe: [
      'Run `gerry wasm fetch --force --json` to re-download verified Wasm binaries.',
      'Never bypass SHA-256 verification; verify `gerry.lock.json` matches `@gerry-engine/*` via `gerry doctor --json`.',
    ],
    verifyCmd: 'gerry wasm verify --json',
    relatedCodes: ['GE_WASM_OFFLINE', 'GE_DOCTOR_WASM_CACHE', 'GE_DOCTOR_LOCK_PARITY'],
    schemaPointers: ['packages/cli/schemas/gerry-lock.v1.schema.json'],
  },
  GE_WASM_OFFLINE: {
    phase: 'wasm',
    invariantViolated: 'Offline mode (`--offline` / `GERRY_OFFLINE=1`) requires all pinned Wasm binaries in local cache or mirror.',
    canonicalCause: 'Required Wasm binary was absent from local cache while network access was disabled or unreachable.',
    minimalRepro: 'gerry wasm ensure --offline --cache-dir empty-cache --json',
    fixRecipe: [
      'Run `gerry wasm ensure` once online to populate the local cache.',
      'Or point `GERRY_WASM_MIRROR` / `GERRY_WASM_DIR` to a verified local directory containing the locked Wasm binaries.',
    ],
    verifyCmd: 'gerry wasm status --json',
    relatedCodes: ['GE_WASM_INTEGRITY', 'GE_DOCTOR_WASM_CACHE'],
    schemaPointers: ['packages/cli/schemas/gerry-lock.v1.schema.json'],
  },
});

const SCENE_CODE_META = Object.freeze({
  GE_SCENE_AI_ARCHETYPE: {
    invariant: 'Each entry in `ai.archetypes[]` must be an object.',
    repro: '{ "ai": { "archetypes": ["grunt"] } }',
    fix: ['Replace primitive entries in `ai.archetypes` with `{ "id": "grunt", ... }` objects.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_AI_ARCHETYPES: {
    invariant: '`ai.archetypes` must be an array.',
    repro: '{ "ai": { "archetypes": {} } }',
    fix: ['Change `ai.archetypes` from an object to an array of archetype descriptors.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_AI_SPAWNER_ARCHETYPE: {
    invariant: 'Every `ai.spawners[].archetype` must reference a declared `ai.archetypes[].id`.',
    repro: '{ "ai": { "archetypes": [{ "id": "scout" }], "spawners": [{ "archetype": "boss" }] } }',
    fix: ['Declare the archetype in `ai.archetypes` or update `ai.spawners[i].archetype` to an existing id.'],
    related: ['GE_SCENE_DUPLICATE_AI_ARCHETYPE'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_AI_SPAWNER_NAVSLOT: {
    invariant: 'Spawner `navSlot` should correspond to a goal slot defined in `nav.goals`.',
    repro: '{ "nav": { "goals": [{ "slot": 0 }] }, "ai": { "spawners": [{ "navSlot": 3 }] } }',
    fix: ['Add a matching `{ "slot": <n>, ... }` entry to `nav.goals` or update `ai.spawners[i].navSlot`.'],
    related: ['GE_SCENE_NAV_SLOT', 'GE_SCENE_NAV_DUPLICATE_SLOT'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_AI_TYPE: {
    invariant: 'Top-level `scene.ai` must be a JSON object.',
    repro: '{ "ai": [] }',
    fix: ['Set `scene.ai` to `{ "archetypes": [...], "spawners": [...] }` or omit it.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_ASSETS_TYPE: {
    invariant: 'Top-level `scene.assets` must be a plain object mapping asset IDs or typed buckets (`shapes`, `sounds`, `vatArchetypes`, `heroArchetypes`).',
    repro: '{ "assets": [] }',
    fix: ['Convert `scene.assets` into a plain JSON object.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_ASSET_EMPTY: {
    invariant: 'Non-procedural scene assets must specify at least one file path/URL field.',
    repro: '{ "assets": { "crate": {} } }',
    fix: ['Provide `url`/`path`/`mesh`/`gcol`/`vat`/`audio` on the asset entry or mark `kind: "procedural"`.'],
    related: ['GE_REF_EMPTY'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_ASSET_FIELD: {
    invariant: 'Asset reference fields (`url`, `mesh`, `vat`, `gcol`, `audio`, `textures`) must contain string paths.',
    repro: '{ "assets": { "crate": { "mesh": 123 } } }',
    fix: ['Replace non-string path fields in `assets.<id>` with relative POSIX file paths.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_ASSET_TYPE: {
    invariant: 'Each entry in `scene.assets` must be a path string or asset object.',
    repro: '{ "assets": { "crate": 42 } }',
    fix: ['Set `assets.<id>` to a string path or an asset descriptor object.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_AUDIO_BUS: {
    invariant: 'Audio emitter `bus` must be one of `dialogue`, `critical`, `combat`, `music`, `ambience`, or `master`.',
    repro: '{ "audio": { "emitters": [{ "id": "fx", "sound": "builtin:ping", "bus": "sfx" }] } }',
    fix: ['Set `bus` to a valid `BusName`: `dialogue`, `critical`, `combat`, `music`, `ambience`, or `master`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/BusName'],
  },
  GE_SCENE_AUDIO_REF: {
    invariant: 'String `emitter` / `audio` properties on entities or prefabs must be non-empty strings.',
    repro: '{ "entities": [{ "id": "alarm", "emitter": "" }] }',
    fix: ['Provide a valid emitter ID, sound asset ID, `builtin:*` string, or inline `{ "sound": "..." }` object.'],
    related: ['GE_SCENE_UNKNOWN_AUDIO_REF', 'GE_SCENE_INLINE_EMITTER_SOUND'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_AUDIO_TYPE: {
    invariant: 'Top-level `scene.audio` must be a JSON object.',
    repro: '{ "audio": [] }',
    fix: ['Set `scene.audio` to an object containing `emitters` / `reverbZones` / `defaultReverbZone`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_CAMERAS_TYPE: {
    invariant: 'Top-level `scene.cameras` must be a JSON object.',
    repro: '{ "cameras": [] }',
    fix: ['Set `scene.cameras` to `{ "main": { ... }, "waypoints": [...] }`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneCameraSpec'],
  },
  GE_SCENE_CAMERAS_WAYPOINTS: {
    invariant: '`cameras.waypoints` must be an array of `SceneCameraWaypoint` objects.',
    repro: '{ "cameras": { "waypoints": {} } }',
    fix: ['Change `cameras.waypoints` to an array of camera waypoint objects.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneCameraWaypoint'],
  },
  GE_SCENE_CAMERA_FOV: {
    invariant: 'Camera `fov` must be a finite number strictly inside `(0, 180)`.',
    repro: '{ "cameras": { "main": { "fov": 180 } } }',
    fix: ['Set camera `fov` to a finite degree value between `1` and `179` (typically `60`..`90`).'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneCameraSpec'],
  },
  GE_SCENE_CAMERA_LOOKAT: {
    invariant: 'Camera `lookAt` must be a finite 3-element tuple `[x, y, z]`.',
    repro: '{ "cameras": { "main": { "lookAt": [0, 0] } } }',
    fix: ['Provide `[x, y, z]` finite numbers for `lookAt`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneCameraSpec'],
  },
  GE_SCENE_CAMERA_POS: {
    invariant: 'Camera `position` must be a finite 3-element tuple `[x, y, z]`.',
    repro: '{ "cameras": { "main": { "position": [0, null, 10] } } }',
    fix: ['Provide `[x, y, z]` finite numbers for camera `position`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneCameraSpec'],
  },
  GE_SCENE_CAMERA_TYPE: {
    invariant: '`cameras.main` and each `cameras.waypoints[i]` must be a JSON object.',
    repro: '{ "cameras": { "main": "default" } }',
    fix: ['Replace primitive camera entry with `{ "position": [x,y,z], "lookAt": [x,y,z], "fov": 75 }`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneCameraSpec'],
  },
  GE_SCENE_COHORT_BUCKET_COLLISION: {
    invariant: 'Numeric `ShapeSpec.cohortBucket` must be unique across `assets.shapes`.',
    canonicalCause: 'Two shapes in `assets.shapes` specified the same numeric `cohortBucket`.',
    repro: '{ "assets": { "shapes": { "a": { "cohortBucket": 1 }, "b": { "cohortBucket": 1 } } } }',
    fix: ['Assign distinct integer `cohortBucket` values in `0..255` to each shape or omit to auto-assign.'],
    related: ['GE_SCENE_COHORT_BUCKET_RANGE', 'GE_SCENE_DUPLICATE_MESH_ID'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/ShapeSpec'],
  },
  GE_SCENE_COHORT_BUCKET_RANGE: {
    invariant: '`ShapeSpec.cohortBucket` must be an integer in `0..255` (`GAME_MAX_COHORTS`).',
    repro: '{ "assets": { "shapes": { "a": { "cohortBucket": 300 } } } }',
    fix: ['Set `cohortBucket` to an integer between `0` and `255`.'],
    related: ['GE_SCENE_COHORT_BUCKET_COLLISION'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/ShapeSpec'],
  },
  GE_SCENE_COLLISION_GROUPS_TYPE: {
    invariant: '`scene.collision.groups` must be an array or plain object.',
    repro: '{ "collision": { "groups": "default" } }',
    fix: ['Set `collision.groups` to an object map or array of group definitions.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneCollisionGroupSpec'],
  },
  GE_SCENE_COLLISION_GROUP_INVALID: {
    invariant: 'Every collision group in `collision.groups` must have a non-empty string name/id.',
    repro: '{ "collision": { "groups": [""] } }',
    fix: ['Provide a non-empty string name (`id` or `name`) for every collision group.'],
    related: ['GE_SCENE_DUPLICATE_COLLISION_GROUP'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneCollisionGroupSpec'],
  },
  GE_SCENE_COLLISION_TYPE: {
    invariant: 'Top-level `scene.collision` must be a JSON object.',
    repro: '{ "collision": "arena.gcol" }',
    fix: ['Set `scene.collision` to `{ "gcol": "arena.gcol" }` instead of a bare string.'],
    related: ['GE_SCENE_GCOL_REF', 'GE_SCENE_GCOL_EXT'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_DECALS_ITEMS_TYPE: {
    invariant: '`scene.decals.items` must be an array of `SceneProjectedDecalSpec`.',
    repro: '{ "decals": { "items": {} } }',
    fix: ['Change `decals.items` to an array of decal objects.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneProjectedDecalSpec'],
  },
  GE_SCENE_DECALS_TYPE: {
    invariant: 'Top-level `scene.decals` must be an array or `{ atlas, items }` object.',
    repro: '{ "decals": "scorch" }',
    fix: ['Use `[]` or `{ "atlas": { ... }, "items": [...] }` for `scene.decals`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneProjectedDecalSpec'],
  },
  GE_SCENE_DECAL_POS: {
    invariant: 'Every decal `position`/`pos` must be a finite `[x, y, z]` tuple.',
    repro: '{ "decals": [{ "position": [0, 1] }] }',
    fix: ['Specify 3 finite numbers `[x, y, z]` for decal `position`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneProjectedDecalSpec'],
  },
  GE_SCENE_DECAL_SCALE: {
    invariant: 'Decal `scale` must be a positive number or finite `[sx, sy, sz]` tuple.',
    repro: '{ "decals": [{ "scale": -1 }] }',
    fix: ['Set decal `scale` to a positive number `> 0` or finite `[sx, sy, sz]`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneProjectedDecalSpec'],
  },
  GE_SCENE_DECAL_TYPE: {
    invariant: 'Each decal entry in `scene.decals` must be an object.',
    repro: '{ "decals": ["scorch"] }',
    fix: ['Replace primitive decal entry with a `SceneProjectedDecalSpec` object.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneProjectedDecalSpec'],
  },
  GE_SCENE_DIM_INVALID: {
    invariant: 'Scene `dim` must be `2` or `3`.',
    repro: '{ "schema": "gerry.scene/1", "dim": 4 }',
    fix: ['Set `"dim": 3` for 3D scenes or `"dim": 2` for 2D scenes.'],
    related: ['GE_SCENE_DIM_OMITTED', 'GE_EVAL_T2_NOT_DIM2'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_DIM_OMITTED: {
    invariant: 'Strict scenes should explicitly declare `"dim": 2 | 3` rather than relying on the `3` fallback.',
    repro: '{ "schema": "gerry.scene/1" }',
    fix: ['Add `"dim": 3` (or `"dim": 2`) explicitly at the top level of `.gscene.json`.'],
    related: ['GE_SCENE_DIM_INVALID'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_DUPLICATE_AI_ARCHETYPE: {
    invariant: 'Every `ai.archetypes[].id` must be unique.',
    repro: '{ "ai": { "archetypes": [{ "id": "grunt" }, { "id": "grunt" }] } }',
    fix: ['Give each AI archetype in `ai.archetypes` a unique `id`.'],
    related: ['GE_SCENE_AI_SPAWNER_ARCHETYPE'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_DUPLICATE_COLLISION_GROUP: {
    invariant: 'Collision group names in `collision.groups` must be unique.',
    repro: '{ "collision": { "groups": ["props", "props"] } }',
    fix: ['Remove or rename duplicate collision group entries.'],
    related: ['GE_SCENE_COLLISION_GROUP_INVALID'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneCollisionGroupSpec'],
  },
  GE_SCENE_DUPLICATE_EMITTER: {
    invariant: 'Audio emitter IDs in `audio.emitters` must be unique.',
    repro: '{ "audio": { "emitters": [{ "id": "amb" }, { "id": "amb" }] } }',
    fix: ['Assign unique `id` strings to every emitter in `audio.emitters`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_DUPLICATE_ENTITY_ID: {
    invariant: 'Every entity `id` in `scene.entities` must be unique.',
    repro: '{ "entities": [{ "id": "crate" }, { "id": "crate" }] }',
    fix: ['Give each entity in `scene.entities` a distinct `id`.'],
    related: ['GE_E007', 'GE_SCENE_ENTITY_ID'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_DUPLICATE_LIGHT: {
    invariant: 'Light `id` values in `scene.lights` must be unique.',
    repro: '{ "lights": [{ "id": "lamp" }, { "id": "lamp" }] }',
    fix: ['Assign distinct `id` strings to each light in `scene.lights`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneDynamicLightSpec'],
  },
  GE_SCENE_DUPLICATE_MESH_ID: {
    invariant: 'Numeric `meshId` values must be unique within cohort/VAT tables and within `heroArchetypes`.',
    repro: '{ "assets": { "shapes": { "a": { "meshId": 10 }, "b": { "meshId": 10 } } } }',
    fix: ['Assign unique numeric `meshId` per shape/VAT archetype (or share only via `vatArchetypes[k].shape`).'],
    related: ['GE_SCENE_COHORT_BUCKET_COLLISION'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/ShapeSpec'],
  },
  GE_SCENE_EMITTERS_TYPE: {
    invariant: '`scene.audio.emitters` must be an array or object map.',
    repro: '{ "audio": { "emitters": "hum" } }',
    fix: ['Convert `audio.emitters` into an array or plain object map of emitter specs.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_EMITTER_GAIN: {
    invariant: 'Inline emitter `gain` must be a finite number `>= 0`.',
    repro: '{ "entities": [{ "id": "hum", "emitter": { "sound": "builtin:ping", "gain": -0.5 } }] }',
    fix: ['Set `emitter.gain` to a finite non-negative number (typically `0..1`).'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_EMITTER_PITCH: {
    invariant: 'Inline emitter `pitch` must be a finite number `> 0`.',
    repro: '{ "entities": [{ "id": "hum", "emitter": { "sound": "builtin:ping", "pitch": 0 } }] }',
    fix: ['Set `emitter.pitch` to a positive multiplier `> 0` (default `1.0`).'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_EMITTER_REF: {
    invariant: 'Audio emitter `asset` / `sound` must be a non-empty string reference.',
    repro: '{ "audio": { "emitters": [{ "id": "hum", "sound": "" }] } }',
    fix: ['Specify a registered `assets.sounds` key, asset ID, or `builtin:*` identifier.'],
    related: ['GE_SCENE_UNKNOWN_AUDIO_REF'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_EMITTER_TYPE: {
    invariant: 'Audio emitter descriptors must be objects (or string/inline-object on entities).',
    repro: '{ "entities": [{ "id": "hum", "emitter": 123 }] }',
    fix: ['Set `emitter` / `audio` to a string ID or `{ "sound": "...", "bus": "ambience" }`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_EMPTY_ASSET_ID: {
    invariant: 'Keys in `scene.assets` cannot be empty strings.',
    repro: '{ "assets": { "": "crate.glb" } }',
    fix: ['Use non-empty asset ID keys in `scene.assets`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_ENTITIES_TYPE: {
    invariant: 'Top-level `scene.entities` must be an array.',
    repro: '{ "entities": {} }',
    fix: ['Change `scene.entities` to an array `[ ... ]`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_ENTITY_ID: {
    invariant: 'Every entity in `scene.entities` must define a non-empty string `id`.',
    repro: '{ "entities": [{ "shape": "crate" }] }',
    fix: ['Add a unique non-empty `"id"` string to every entity in `scene.entities`.'],
    related: ['GE_E007', 'GE_SCENE_DUPLICATE_ENTITY_ID'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_ENTITY_ORDER: {
    invariant: 'Parent entities must precede child entities in `scene.entities` (topological order).',
    repro: '{ "entities": [{ "id": "child", "parent": "root" }, { "id": "root" }] }',
    fix: ['Move the parent entity earlier in `scene.entities` than any entity referencing it via `parent`.'],
    related: ['GE_E007', 'GE_SCENE_MISSING_PARENT', 'GE_SCENE_PARENT_CYCLE'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_ENTITY_TYPE: {
    invariant: 'Every item in `scene.entities` must be a JSON object.',
    repro: '{ "entities": ["crate"] }',
    fix: ['Replace primitive items in `scene.entities` with `SceneEntitySpec` objects.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_GCOL_EXT: {
    invariant: 'Collision `.gcol` references must resolve to a file with `.gcol` extension.',
    repro: '{ "collision": { "gcol": "arena.glb" } }',
    fix: ['Bake collision binary via `gerry cook collision arena.glb arena.gcol` and reference `arena.gcol`.'],
    related: ['GE_SCENE_GCOL_REF'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_GCOL_REF: {
    invariant: '`scene.collision` or `entity.gcol` must specify a valid non-empty `.gcol` path or asset ID.',
    repro: '{ "collision": {} }',
    fix: ['Set `collision.gcol` (or `collision.groups`) to a valid `.gcol` path or asset ID.'],
    related: ['GE_SCENE_GCOL_EXT', 'GE_SCENE_COLLISION_TYPE'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_HERO_TYPE: {
    invariant: '`assets.heroArchetypes` must be an array or plain object.',
    repro: '{ "assets": { "heroArchetypes": "hero.glb" } }',
    fix: ['Format `assets.heroArchetypes` as an object map or array of `SceneHeroArchetypeSpec` objects.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneHeroArchetypeSpec'],
  },
  GE_SCENE_HERO_URL: {
    invariant: 'Every `assets.heroArchetypes` entry must specify a valid string `url`.',
    repro: '{ "assets": { "heroArchetypes": { "player": {} } } }',
    fix: ['Add `"url": "<relative-path.glb>"` to each hero archetype entry.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneHeroArchetypeSpec'],
  },
  GE_SCENE_INLINE_EMITTER_SOUND: {
    invariant: 'Inline `emitter` / `audio` objects on entities or prefabs must specify a non-empty string `sound`.',
    repro: '{ "entities": [{ "id": "beacon", "emitter": { "bus": "ambience" } }] }',
    fix: ['Include `"sound": "<soundKey|builtin:*|path>"` on inline `emitter` / `audio` objects.'],
    related: ['GE_SCENE_AUDIO_REF', 'GE_SCENE_UNKNOWN_AUDIO_REF'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_INVALID_MESH: {
    invariant: 'Entity `mesh` / `meshUrl` must be a non-empty string asset ID or path.',
    repro: '{ "entities": [{ "id": "prop", "mesh": "" }] }',
    fix: ['Provide a valid asset ID or relative POSIX `.glb` path for `mesh`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_INVALID_SHAPE: {
    invariant: 'Entity `shape` must be a non-empty string shape key.',
    repro: '{ "entities": [{ "id": "crate", "shape": "" }] }',
    fix: ['Set `shape` to a declared shape key in `assets.shapes` or `manifest.shapes`.'],
    related: ['GE_E006', 'GE_SCENE_UNRESOLVED_SHAPE'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_INVALID_VAT: {
    invariant: 'Entity `vat` / `vatUrl` must reference a valid `.vat.json` manifest or VAT asset.',
    repro: '{ "entities": [{ "id": "mob", "vat": "mob.glb" }] }',
    fix: ['Reference a `.vat.json` file generated by `gerry cook vat` or an `assets.vatArchetypes` key.'],
    related: ['GE_VAT_SCHEMA', 'GE_VAT_JSON'],
    ptr: ['packages/cli/schemas/gerry-vat.v1.schema.json'],
  },
  GE_SCENE_LIGHTS_TYPE: {
    invariant: 'Top-level `scene.lights` must be an array.',
    repro: '{ "lights": {} }',
    fix: ['Change `scene.lights` to an array of `SceneDynamicLightSpec` objects.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneDynamicLightSpec'],
  },
  GE_SCENE_LIGHT_INTENSITY: {
    invariant: 'Light `intensity` must be a finite number `>= 0`.',
    repro: '{ "lights": [{ "intensity": -2 }] }',
    fix: ['Set `lights[i].intensity` to a finite number `>= 0`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneDynamicLightSpec'],
  },
  GE_SCENE_LIGHT_POS: {
    invariant: 'Light `position` must be a finite `[x, y, z]` tuple.',
    repro: '{ "lights": [{ "position": [0, 5] }] }',
    fix: ['Provide 3 finite numbers `[x, y, z]` for `lights[i].position`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneDynamicLightSpec'],
  },
  GE_SCENE_LIGHT_RANGE: {
    invariant: 'Light `radius` / `range` must be a finite number `> 0`.',
    repro: '{ "lights": [{ "radius": 0 }] }',
    fix: ['Set `lights[i].radius` to a positive radius in meters (`> 0`).'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneDynamicLightSpec'],
  },
  GE_SCENE_LIGHT_TYPE: {
    invariant: 'Each entry in `scene.lights` must be an object.',
    repro: '{ "lights": ["sun"] }',
    fix: ['Replace primitive light entries with `{ "id": "...", "position": [x,y,z], "radius": 10, "intensity": 2 }`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneDynamicLightSpec'],
  },
  GE_SCENE_MISSING_PARENT: {
    invariant: 'Every entity `parent` ID must exist in `scene.entities`.',
    repro: '{ "entities": [{ "id": "turret", "parent": "nonexistent" }] }',
    fix: ['Add the parent entity to `scene.entities` before the child, or remove the dangling `parent` field.'],
    related: ['GE_E007', 'GE_SCENE_ENTITY_ORDER', 'GE_SCENE_PARENT_CYCLE'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_NAV_CELL: {
    invariant: '`nav.cellM` must be a finite positive number `> 0`.',
    repro: '{ "nav": { "cellM": 0, "w": 20, "h": 20 } }',
    fix: ['Set `nav.cellM` to a positive cell size in meters (e.g. `1.0`).'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_NAV_DIM: {
    invariant: '`nav.w` and `nav.h` must be positive integers.',
    repro: '{ "nav": { "cellM": 1, "w": 0, "h": -4 } }',
    fix: ['Set both `nav.w` and `nav.h` to positive integers `>= 1`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_NAV_DUPLICATE_SLOT: {
    invariant: 'Each goal in `nav.goals[]` must use a unique `slot` index.',
    repro: '{ "nav": { "goals": [{ "slot": 0 }, { "slot": 0 }] } }',
    fix: ['Assign distinct non-negative integers to each `nav.goals[i].slot`.'],
    related: ['GE_SCENE_NAV_SLOT'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_NAV_GOAL: {
    invariant: 'Each entry in `nav.goals[]` must be an object.',
    repro: '{ "nav": { "goals": [0] } }',
    fix: ['Replace primitive goal entries with `{ "slot": 0, "x": 0, "z": 0 }`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_NAV_GOALS: {
    invariant: '`nav.goals` must be an array.',
    repro: '{ "nav": { "goals": {} } }',
    fix: ['Set `nav.goals` to an array of `{ slot, x, z }` or `{ slot, entity }` objects.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_NAV_SLOT: {
    invariant: '`nav.goals[i].slot` must be a non-negative integer.',
    repro: '{ "nav": { "goals": [{ "slot": -1 }] } }',
    fix: ['Set `nav.goals[i].slot` to an integer `>= 0`.'],
    related: ['GE_SCENE_NAV_DUPLICATE_SLOT'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_NAV_TYPE: {
    invariant: 'Top-level `scene.nav` must be a JSON object.',
    repro: '{ "nav": true }',
    fix: ['Set `scene.nav` to `{ "originX": ..., "originZ": ..., "cellM": 1, "w": 20, "h": 20, "goals": [] }`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_PARENT_CYCLE: {
    invariant: 'Entity `parent` links must be acyclic (DAG).',
    repro: '{ "entities": [{ "id": "a", "parent": "b" }, { "id": "b", "parent": "a" }] }',
    fix: ['Break the circular `parent` reference chain so a root entity has no `parent`.'],
    related: ['GE_E007', 'GE_SCENE_ENTITY_ORDER'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_PARENT_TYPE: {
    invariant: 'Entity `parent` must be a non-empty string entity ID.',
    repro: '{ "entities": [{ "id": "turret", "parent": 123 }] }',
    fix: ['Set `parent` to the string `id` of an existing parent entity, or omit `parent`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_PREFABS_TYPE: {
    invariant: 'Top-level `scene.prefabs` must be a plain object.',
    repro: '{ "prefabs": [] }',
    fix: ['Set `scene.prefabs` to an object mapping prefab names to partial entity templates.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_PREFAB_TYPE: {
    invariant: 'Each prefab definition in `scene.prefabs` must be an object.',
    repro: '{ "prefabs": { "crate": "box" } }',
    fix: ['Define each prefab as `{ "shape": "<shapeKey>", ... }`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_ROOT_TYPE: {
    invariant: 'A `.gscene.json` file must have a JSON object at the root.',
    repro: '[] // parsed as scene.gscene.json',
    fix: ['Ensure the `.gscene.json` root is `{ "schema": "gerry.scene/1", "dim": 3, ... }`.'],
    related: ['GE_SCENE_SCHEMA'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_SCHEMA: {
    invariant: 'Scene manifests must declare `"schema": "gerry.scene/1"`.',
    repro: '{ "schema": "gerry.scene/0" }',
    fix: ['Set `"schema": "gerry.scene/1"` at the root of `.gscene.json`.'],
    related: ['GE_SCENE_ROOT_TYPE'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_SHAPES_TYPE: {
    invariant: '`assets.shapes` must be a plain object mapping shape IDs to `ShapeSpec`.',
    repro: '{ "assets": { "shapes": [] } }',
    fix: ['Change `assets.shapes` to `{ "<shapeId>": { "kind": "box", "dims": [0.5, 0.5, 0.5] } }`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/ShapeSpec'],
  },
  GE_SCENE_SHAPE_TYPE: {
    invariant: 'Each `assets.shapes.<key>` entry must be an object.',
    repro: '{ "assets": { "shapes": { "crate": "box" } } }',
    fix: ['Replace primitive shape entry with a `ShapeSpec` object (`kind`, `dims`, ...).'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/ShapeSpec'],
  },
  GE_SCENE_SOUNDS_TYPE: {
    invariant: '`assets.sounds` must be a plain object mapping sound keys to paths or `{ url }`.',
    repro: '{ "assets": { "sounds": [] } }',
    fix: ['Convert `assets.sounds` to `{ "<soundId>": "audio/sfx.ogg" }`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SoundSource'],
  },
  GE_SCENE_SOUND_URL: {
    invariant: 'Each `assets.sounds.<key>` entry must be a path string or `{ url | file | path }`.',
    repro: '{ "assets": { "sounds": { "boom": 42 } } }',
    fix: ['Set `assets.sounds.<key>` to a relative audio file path or `{ "url": "..." }`.'],
    related: ['GE_E008'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SoundSource'],
  },
  GE_SCENE_UNKNOWN_ASSET: {
    invariant: 'Entity, emitter, and collisionGroup asset references must exist in `scene.assets`.',
    repro: '{ "entities": [{ "id": "prop", "asset": "missing_asset" }] }',
    fix: ['Define the asset key in `scene.assets` or fix the typo in the referencing field.'],
    related: ['GE_SCENE_UNREFERENCED_ASSET'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_UNKNOWN_AUDIO_REF: {
    invariant: 'Entity/prefab `emitter` / `audio` references must resolve to `audio.emitters`, `assets.sounds`, `assets`, or `builtin:*`.',
    repro: '{ "entities": [{ "id": "beacon", "emitter": "missing_hum" }] }',
    fix: ['Declare the emitter/sound in `audio.emitters` or `assets.sounds`, or use `builtin:*`.'],
    related: ['GE_E008', 'GE_SCENE_AUDIO_REF', 'GE_SCENE_INLINE_EMITTER_SOUND'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_UNKNOWN_COLLISION_GROUP: {
    invariant: 'Entity `collisionGroup` / `collision.group` must exist in `scene.collision.groups`.',
    repro: '{ "entities": [{ "id": "door", "collisionGroup": "missing_group" }] }',
    fix: ['Declare the group in `collision.groups` or fix the entity `collisionGroup` name.'],
    related: ['GE_SCENE_COLLISION_GROUP_INVALID'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneCollisionGroupSpec'],
  },
  GE_SCENE_UNKNOWN_ENTITY: {
    invariant: 'Cross-references in `audio.emitters`, `collision.groups`, and `nav.goals` must point to an existing entity ID in `scene.entities`.',
    repro: '{ "nav": { "goals": [{ "slot": 0, "entity": "ghost_goal" }] } }',
    fix: ['Add the referenced entity to `scene.entities` or update the cross-reference ID.'],
    related: ['GE_SCENE_ENTITY_ID'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_UNKNOWN_PREFAB: {
    invariant: 'Entity `prefab` must reference a key defined in `scene.prefabs`.',
    repro: '{ "entities": [{ "id": "b1", "prefab": "missing_prefab" }] }',
    fix: ['Add the prefab under `scene.prefabs` or fix the `prefab` name on the entity.'],
    related: ['GE_E006', 'GE_SCENE_PREFAB_TYPE'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneEntitySpec'],
  },
  GE_SCENE_UNKNOWN_REVERB_ZONE: {
    invariant: '`audio.defaultReverbZone` must exist in `audio.reverbZones`.',
    repro: '{ "audio": { "reverbZones": { "hall": {} }, "defaultReverbZone": "cave" } }',
    fix: ['Define the zone in `audio.reverbZones` or set `defaultReverbZone` to an existing key.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_UNREFERENCED_ASSET: {
    invariant: 'Strict scenes (`--strict`) must not leave orphan unused definitions in `scene.assets`.',
    repro: '{ "assets": { "shapes": { "unused_box": { "kind": "box", "dims": [1,1,1] } } }, "entities": [] }',
    fix: ['Attach the asset to an entity, prefab, or emitter, or remove unused definitions from `scene.assets`.'],
    related: ['GE_SCENE_UNKNOWN_ASSET', 'GE_EVAL_T3_COLLATERAL_EDIT'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json'],
  },
  GE_SCENE_UNRESOLVED_SHAPE: {
    invariant: 'Every shape referenced by an entity or prefab must be defined in `assets.shapes` or passed via `--manifest`.',
    repro: '{ "entities": [{ "id": "crate", "shape": "manifest_crate" }] } // without --manifest',
    fix: ['Define the shape under `assets.shapes`, or pass `--manifest src/game.manifest.ts` to `gerry cook` / `gerry inspect`.'],
    related: ['GE_E006', 'GE_SCENE_INVALID_SHAPE'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/ShapeSpec'],
  },
  GE_SCENE_VAT_ENTRY_TYPE: {
    invariant: 'Every entry in `assets.vatArchetypes` must be an object (`SceneVatArchetypeSpec`).',
    repro: '{ "assets": { "vatArchetypes": { "mob": "mob.vat.json" } } }',
    fix: ['Wrap each `vatArchetypes` entry as `{ "meshUrl": "...", "vatJsonUrl": "...", ... }`.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneVatArchetypeSpec'],
  },
  GE_SCENE_VAT_TYPE: {
    invariant: '`assets.vatArchetypes` must be an array or plain object.',
    repro: '{ "assets": { "vatArchetypes": "mob.vat.json" } }',
    fix: ['Change `assets.vatArchetypes` to an object map or array of `SceneVatArchetypeSpec` entries.'],
    ptr: ['packages/cli/schemas/gerry-scene.v1.schema.json#/$defs/SceneVatArchetypeSpec'],
  },
});

const SCHEMA_CODE_META = Object.freeze({
  GE_SCHEMA_CONST: {
    invariant: 'Value at JSON pointer must equal the schema `const` literal.',
    repro: '{ "schema": "gerry.scene/2" }',
    fix: ['Set the field at the reported JSON pointer to the exact required constant (e.g. `"gerry.scene/1"`).'],
  },
  GE_SCHEMA_ENUM: {
    invariant: 'Value at JSON pointer must be one of the schema `enum` values.',
    repro: '{ "dim": 4 }',
    fix: ['Replace the value with one of the allowed enum choices listed in the diagnostic message.'],
  },
  GE_SCHEMA_EXTRA_ITEMS: {
    invariant: 'Fixed-length tuple arrays (`items: false`) must not exceed `prefixItems.length`.',
    repro: '{ "entities": [{ "id": "a", "position": [0, 1, 2, 3] }] }',
    fix: ['Trim extra elements so the tuple matches its exact fixed length (e.g. 3 elements for vec3, 4 for quat).'],
  },
  GE_SCHEMA_LOAD: {
    invariant: 'Bundled Draft 2020-12 JSON schema files in `packages/cli/schemas/` must be readable.',
    repro: 'validateSceneDocument(scene) // when gerry-scene.v1.schema.json is missing',
    fix: ['Ensure `packages/cli/schemas/*.schema.json` are intact (`pnpm gen:schemas --check`).'],
    verifyCmd: 'pnpm gen:schemas --check',
  },
  GE_SCHEMA_MAXIMUM: {
    invariant: 'Numeric value must not exceed the schema `maximum` bound.',
    repro: '{ "phase": 1.5 } // where maximum is 1',
    fix: ['Clamp the numeric field at the reported JSON pointer to `<= maximum`.'],
  },
  GE_SCHEMA_MAX_ITEMS: {
    invariant: 'Array length must not exceed `maxItems`.',
    repro: '{ "position": [1, 2, 3, 4] }',
    fix: ['Shorten the array to at most `maxItems` elements.'],
  },
  GE_SCHEMA_MINIMUM: {
    invariant: 'Numeric value must be `>= minimum`.',
    repro: '{ "intensity": -1 }',
    fix: ['Raise the numeric field at the reported JSON pointer to `>= minimum`.'],
  },
  GE_SCHEMA_MIN_ITEMS: {
    invariant: 'Array length must be `>= minItems`.',
    repro: '{ "files": [] } // in gerry.lock.json',
    fix: ['Provide at least `minItems` valid elements in the array.'],
  },
  GE_SCHEMA_MISSING_OPTIONAL_V04: {
    invariant: 'v0.5.0+ required archetype fields missing from legacy v0.4.0 manifests emit a warning unless `--strict` is set.',
    repro: '{ "assets": { "vatArchetypes": { "mob": { "vatJsonUrl": "mob.vat.json" } } } } // missing meshUrl',
    fix: ['Add the missing v0.5.0 field (`meshUrl` on `vatArchetypes` or `meshId` on `heroArchetypes`) for `--strict` parity.'],
    related: ['GE_SCHEMA_REQUIRED'],
  },
  GE_SCHEMA_NUMBER: {
    invariant: 'Numeric schema fields must be finite numbers (never `NaN` or `Infinity`).',
    repro: 'validateAgainstSchema({ x: NaN }, schema)',
    fix: ['Replace non-finite numbers (`NaN`/`Infinity`) with finite JSON numbers.'],
  },
  GE_SCHEMA_ONEOF: {
    invariant: 'Values validated against `oneOf` must match exactly one schema branch.',
    repro: 'validateAgainstSchema(val, { oneOf: [branchA, branchB] }) // matching both branches',
    fix: ['Disambiguate the object or value so it satisfies only one `oneOf` branch.'],
  },
  GE_SCHEMA_PATTERN: {
    invariant: 'String fields with `pattern` constraints (e.g. 64-hex SHA-256) must match the regex.',
    repro: '{ "sha256": "not-a-hex-digest" }',
    fix: ['Format the string to match the required regex pattern (e.g. lowercase 64-char hex for SHA-256).'],
  },
  GE_SCHEMA_REF: {
    invariant: 'Internal schema `$ref` pointers must resolve inside `#/$defs/...`.',
    repro: 'validateAgainstSchema(val, { $ref: "#/$defs/Missing" })',
    fix: ['Regenerate schemas via `pnpm gen:schemas --write` and verify `#/$defs` integrity.'],
    verifyCmd: 'pnpm gen:schemas --check',
  },
  GE_SCHEMA_REQUIRED: {
    invariant: 'All schema-`required` properties must be present and defined.',
    repro: '{ "schema": "gerry.scene/1" } // missing required properties',
    fix: ['Add the missing required property at the reported JSON pointer.'],
    related: ['GE_SCHEMA_MISSING_OPTIONAL_V04'],
  },
  GE_SCHEMA_TYPE: {
    invariant: 'Value at JSON pointer must match the expected JSON Schema `type`.',
    repro: '{ "seed": "42" } // expected integer',
    fix: ['Convert the value at the reported pointer to the expected JSON type (`object`, `array`, `string`, `integer`, `number`, `boolean`).'],
  },
  GE_SCHEMA_UNKNOWN_PROPERTY: {
    invariant: 'Objects with `additionalProperties: false` must not include unknown keys.',
    repro: '{ "entities": [{ "id": "a", "bogusProp": 1 }] }',
    fix: ['Remove or rename the unknown property at the reported JSON pointer to match the schema definition.'],
  },
});

const DOCTOR_CHECK_DESCRIPTIONS = Object.freeze({
  'node-version': {
    invariant: 'Node.js runtime must satisfy `^22.22.2 || ^24.15.0 || >=26.0.0`.',
    cause: 'Installed Node.js version is below minimum LTS/current requirements.',
    fix: ['Upgrade Node.js to >=22.22.2, >=24.15.0, or >=26.0.0 (matching `.nvmrc`).'],
  },
  'headers-file': {
    invariant: 'Static hosting `public/_headers` must set Mode A COOP/COEP/CORP, Basis isolation, and omit `unsafe-eval` on `/*`.',
    cause: '`public/_headers` is missing or lacks required isolation/CSP headers.',
    fix: ['Restore `public/_headers` with `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: same-origin`, and `/assets/basis-transcoder.worker*` rule.'],
    related: ['GE_RUNTIME_COOP_COEP', 'GE_DOCTOR_LIVE_HEADERS'],
  },
  'live-headers': {
    invariant: 'Live deployment URL (`gerry doctor --url`) must serve COOP=same-origin and COEP=require-corp for Mode A.',
    cause: 'HTTP HEAD probe on `--url` failed or lacked Mode A COOP/COEP headers (degrading to Mode B).',
    fix: ['Configure CDN/static host response headers from `public/_headers` so COOP and COEP are sent on HTML and worker/Wasm responses.'],
    related: ['GE_RUNTIME_COOP_COEP', 'GE_DOCTOR_HEADERS_FILE'],
  },
  'bundle-dist': {
    invariant: '`gerry doctor --bundle <distDir>` requires an existing built distribution directory.',
    cause: 'The `--bundle` directory does not exist or is not a directory.',
    fix: ['Run `pnpm build` (or `vite build`) before running `gerry doctor --bundle <distDir> --json`.'],
    related: ['GE_DOCTOR_BUNDLE_ENTRY_SIZE', 'GE_DOCTOR_BUNDLE_NO_THREE'],
  },
  'bundle-entry-size': {
    invariant: 'Mode A eager startup JS (`index.html` module script + modulepreload + static deps) must be `<= 163,840 B` (`160 KiB`).',
    cause: 'Built eager entry chunks exceeded `--max-entry-bytes` (`163,840 B` default) or could not be located.',
    fix: [
      'Lazy-load `@gerry-engine/gameplay`, `./game`, and `@gerry-engine/renderer-webgpu` via dynamic `import()`.',
      'Use split subpaths `@gerry-engine/runtime/{flags,bootstrap,inspector}` and inspect chunk breakdown via `gerry doctor --bundle dist`.',
    ],
    related: ['GE_RUNTIME_MODE_A_BUDGET', 'GE_DOCTOR_BUNDLE_NO_THREE'],
  },
  'bundle-no-three': {
    invariant: 'Mode A eager startup JS graph must have `0` static or modulepreload references to `three`.',
    cause: 'Static import, modulepreload link, or Vite `__vite__mapDeps` in the main entry leaked `three` / `WebGPURenderer` symbols.',
    fix: [
      'Remove all static imports of `three` or `@gerry-engine/renderer-webgpu` from `src/main.ts` and top-level modules.',
      'Ensure `@gerry-engine/gameplay` is dynamically imported and `vite-plugin` chunk splitting isolates Three.js.',
    ],
    related: ['GE_RUNTIME_EAGER_THREE', 'GE_DOCTOR_BUNDLE_ENTRY_SIZE'],
  },
  'lock-file': {
    invariant: 'Project `gerry.lock.json` must exist and conform to `gerry-lock.v1.schema.json`.',
    cause: 'Missing or malformed `gerry.lock.json` in project root.',
    fix: ['Regenerate or sync `gerry.lock.json` using `gerry upgrade` or `create-gerry-game`.'],
    related: ['GE_DOCTOR_LOCK_PARITY'],
    ptr: ['packages/cli/schemas/gerry-lock.v1.schema.json'],
  },
  'lock-parity': {
    invariant: 'Installed/declared `@gerry-engine/*` package versions in `package.json` must match `gerry.lock.json` `engine`.',
    cause: 'A `@gerry-engine/*` dependency version diverged from `lock.engine`.',
    fix: ['Run `gerry upgrade` to update `@gerry-engine/*` pins and `gerry.lock.json` in lockstep.'],
    related: ['GE_DOCTOR_LOCK_FILE'],
    ptr: ['packages/cli/schemas/gerry-lock.v1.schema.json'],
  },
  'wasm-cache': {
    invariant: 'All required locked Wasm binaries must exist in the cache directory with matching SHA-256 digests.',
    cause: 'Required `.wasm` files were missing or failed SHA-256 verification in the Wasm cache.',
    fix: ['Run `gerry wasm ensure` (or `gerry wasm fetch --force` on hash mismatch).'],
    related: ['GE_WASM_INTEGRITY', 'GE_WASM_OFFLINE', 'GE_DOCTOR_ABI_VERSION'],
    ptr: ['packages/cli/schemas/gerry-lock.v1.schema.json'],
  },
  'abi-version': {
    invariant: 'Every cached Wasm binary (`sim_abi_version` / `dsp_abi_version`) must match `gerry.lock.json` ABI words.',
    cause: 'Cached Wasm binary exported a mismatched ABI version or failed WebAssembly instantiation.',
    fix: ['Run `gerry wasm fetch --force` or rebuild workspace Wasm via `cargo run -p xtask -- build-wasm`.'],
    related: ['GE_DOCTOR_WASM_CACHE', 'GE_WASM_INTEGRITY'],
    ptr: ['packages/cli/schemas/gerry-lock.v1.schema.json'],
  },
  'abi-sim-relaxed': {
    invariant: 'Host runtime supports `relaxed-simd` ABI probing for `gerry_sim_relaxed.wasm` (otherwise skipped with warning).',
    cause: 'Host Node/V8 runtime rejected `relaxed-simd` opcodes during `WebAssembly.Module` compilation.',
    fix: ['Run on Node >=22 with relaxed-simd enabled, or rely on `gerry_sim_simd128.wasm` fallback cleanly.'],
    related: ['GE_WASM_RELAXED_SIMD', 'GE_DOCTOR_ABI_VERSION'],
  },
  'abi-sim-2d-relaxed': {
    invariant: 'Host runtime supports `relaxed-simd` ABI probing for `gerry_sim_2d_relaxed.wasm` (otherwise skipped with warning).',
    cause: 'Host Node/V8 runtime rejected `relaxed-simd` opcodes during `WebAssembly.Module` compilation for 2D sim.',
    fix: ['Run on Node >=22 with relaxed-simd enabled, or rely on `gerry_sim_2d_simd128.wasm` fallback cleanly.'],
    related: ['GE_WASM_RELAXED_SIMD', 'GE_DOCTOR_ABI_VERSION'],
  },
});

function inferCliMetadata(code, info) {
  if (CLI_EXACT_META[code]) {
    const m = CLI_EXACT_META[code];
    return {
      phase: m.phase,
      invariantViolated: m.invariantViolated,
      canonicalCause: m.canonicalCause,
      minimalRepro: m.minimalRepro,
      fixRecipe: [...m.fixRecipe],
      verifyCmd: m.verifyCmd,
      relatedCodes: [...(m.relatedCodes ?? [])],
      schemaPointers: [...(m.schemaPointers ?? [])],
    };
  }
  if (SCENE_CODE_META[code]) {
    const m = SCENE_CODE_META[code];
    return {
      phase: 'scene',
      invariantViolated: m.invariant,
      canonicalCause: m.canonicalCause ?? (info.triggers.length > 0 ? info.triggers.join(' / ') : m.invariant),
      minimalRepro: m.repro,
      fixRecipe: [...m.fix],
      verifyCmd: 'gerry cook scene scene.gscene.json --strict --json',
      relatedCodes: [...(m.related ?? [])],
      schemaPointers: [...(m.ptr ?? ['packages/cli/schemas/gerry-scene.v1.schema.json'])],
    };
  }
  if (SCHEMA_CODE_META[code]) {
    const m = SCHEMA_CODE_META[code];
    return {
      phase: 'schema',
      invariantViolated: m.invariant,
      canonicalCause: info.triggers.length > 0 ? info.triggers.join(' / ') : m.invariant,
      minimalRepro: m.repro,
      fixRecipe: [...m.fix],
      verifyCmd: m.verifyCmd ?? 'gerry cook scene scene.gscene.json --strict --json',
      relatedCodes: [...(m.related ?? [])],
      schemaPointers: [
        'packages/cli/schemas/gerry-scene.v1.schema.json',
        'packages/cli/schemas/gerry-vat.v1.schema.json',
        'packages/cli/schemas/gerry-config.v1.schema.json',
        'packages/cli/schemas/gerry-lock.v1.schema.json',
        'packages/cli/schemas/gerry-trace.v1.schema.json',
      ],
    };
  }
  if (code.startsWith('GE_DOCTOR_')) {
    const checkName = code.slice('GE_DOCTOR_'.length).toLowerCase().replace(/_/g, '-');
    const dm = DOCTOR_CHECK_DESCRIPTIONS[checkName];
    return {
      phase: 'doctor',
      invariantViolated: dm?.invariant ?? `gerry doctor check '${checkName}' must pass.`,
      canonicalCause: dm?.cause ?? `gerry doctor check '${checkName}' failed or warned.`,
      minimalRepro: `gerry doctor --bundle dist --json // check '${checkName}' failing`,
      fixRecipe: dm?.fix ? [...dm.fix] : ['Resolve failed check reported by `gerry doctor --json`.'],
      verifyCmd: checkName.startsWith('bundle') ? 'gerry doctor --bundle dist --json' : 'gerry doctor --json',
      relatedCodes: [...(dm?.related ?? [])],
      schemaPointers: [...(dm?.ptr ?? [])],
    };
  }
  if (code.startsWith('GE_SIM_SPATIAL_')) {
    const cat = code.slice('GE_SIM_SPATIAL_'.length).toLowerCase();
    const om = ORACLE_META[cat];
    if (om) {
      return {
        phase: 'sim',
        invariantViolated: om.invariantViolated,
        canonicalCause: `gerry sim --spatial-check reported SpatialOracle '${cat}' finding.`,
        minimalRepro: 'gerry sim src/game.ts --ticks 120 --spatial-check --strict --json',
        fixRecipe: [...om.fixRecipe],
        verifyCmd: 'gerry sim src/game.ts --ticks 120 --spatial-check --strict --json',
        relatedCodes: [om.code, 'GE_SIM_SPATIAL'],
        schemaPointers: [...om.schemaPointers],
      };
    }
  }
  // Safe fallback if a new GE_* code is added to packages/cli/src/*.mjs
  const rawTriggers = info.triggers.filter((t) => t.length > 12 && !/^(?:msg|err\.message|c\.detail)$/.test(t));
  const trigger = rawTriggers.length > 0 ? rawTriggers.join(' / ') : `${code} emitted by ${info.files.join(', ')}`;
  const hint = info.hints.length > 0 ? info.hints.join(' / ') : 'Inspect diagnostic path and message, fix input, and rerun with --strict --json.';
  return {
    phase: code.startsWith('GE_INSPECT_')
      ? 'inspect'
      : code.startsWith('GE_COOK_')
        ? 'cook'
        : code.startsWith('GE_SIM_')
          ? 'sim'
          : code.startsWith('GE_VAT_')
            ? 'vat'
            : 'cli',
    invariantViolated: `${code} constraint must hold without diagnostic errors.`,
    canonicalCause: trigger,
    minimalRepro: `gerry ${code.startsWith('GE_INSPECT_') ? 'inspect scene.gscene.json' : code.startsWith('GE_SIM_') ? 'sim src/game.ts' : 'cook scene scene.gscene.json'} --strict --json`,
    fixRecipe: [hint],
    verifyCmd: code.startsWith('GE_INSPECT_')
      ? 'gerry inspect scene.gscene.json --strict --json'
      : code.startsWith('GE_SIM_')
        ? 'gerry sim src/game.ts --ticks 60 --strict --json'
        : 'gerry cook scene scene.gscene.json --strict --json',
    relatedCodes: [],
    schemaPointers: [],
  };
}

function extractDoctorCheckNames(ts, repoRoot) {
  const doctorPath = resolveFileWithFallback(repoRoot, 'packages/cli/src/doctor.mjs');
  const names = new Set();
  if (!doctorPath) return [...names];
  const text = readFileSync(doctorPath, 'utf8');
  const sf = ts.createSourceFile(doctorPath, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);

  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const nameExpr = getPropertyExpr(ts, node, 'name');
      const statusExpr = getPropertyExpr(ts, node, 'status');
      const detailExpr = getPropertyExpr(ts, node, 'detail');
      if (nameExpr && statusExpr && detailExpr) {
        const unwrapped = unwrapExpr(ts, nameExpr);
        if (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) {
          names.add(unwrapped.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  // Relaxed-SIMD ABI skip warning check names (`abi-${file.role}`)
  const constPath = resolveFileWithFallback(repoRoot, 'packages/cli/src/constants.mjs');
  if (constPath) {
    const cText = readFileSync(constPath, 'utf8');
    const match = /RELAXED_SIMD_ROLES\s*=\s*new\s+Set\s*\(\s*\[([^\]]*)\]/m.exec(cText);
    if (match) {
      for (const sm of match[1].matchAll(/['"]([a-z0-9-]+)['"]/g)) {
        names.add(`abi-${sm[1]}`);
      }
    }
  }
  return [...names].sort();
}

function extractCliNodes(ts, repoRoot, oracleCategories, knownOtherCodes = new Set()) {
  const cliSrcDir = resolve(repoRoot, 'packages/cli/src');
  const files = readdirSync(cliSrcDir)
    .filter((f) => f.endsWith('.mjs'))
    .sort();

  const byCode = new Map();
  const allLiteralCodes = new Set();

  const ensureEntry = (code) => {
    if (!byCode.has(code)) {
      byCode.set(code, {
        code,
        severities: new Set(),
        files: new Set(),
        triggers: new Set(),
        hints: new Set(),
      });
    }
    return byCode.get(code);
  };

  const pushEntry = (code, severity, relFile, trigger, hint) => {
    const item = ensureEntry(code);
    if (severity) item.severities.add(severity);
    item.files.add(relFile);
    if (trigger) item.triggers.add(collapseWs(trigger));
    if (hint) item.hints.add(collapseWs(hint));
  };

  for (const file of files) {
    const abs = resolve(cliSrcDir, file);
    const relFile = `packages/cli/src/${file}`;
    const text = readFileSync(abs, 'utf8');
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);

    for (const lit of collectLiteralErrorCodes(ts, sf)) {
      allLiteralCodes.add(lit);
    }

    const visit = (node) => {
      if (isPushDiagCall(ts, node) && node.arguments.length >= 4) {
        const sev = exprToReadableText(ts, node.arguments[0]);
        const codeExpr = unwrapExpr(ts, node.arguments[1]);
        const msg = exprToReadableText(ts, node.arguments[3]);
        const hint = node.arguments.length >= 5 ? exprToReadableText(ts, node.arguments[4]) : '';

        if (
          (ts.isStringLiteral(codeExpr) || ts.isNoSubstitutionTemplateLiteral(codeExpr)) &&
          CODE_RE.test(codeExpr.text)
        ) {
          pushEntry(
            codeExpr.text,
            sev === 'error' || sev === 'warn' || sev === 'info' ? sev : 'error',
            relFile,
            msg,
            hint,
          );
        } else if (ts.isBinaryExpression(codeExpr)) {
          // e.g. `d.code ?? 'GE_SIM_SPATIAL'`
          const right = unwrapExpr(ts, codeExpr.right);
          if ((ts.isStringLiteral(right) || ts.isNoSubstitutionTemplateLiteral(right)) && CODE_RE.test(right.text)) {
            pushEntry(right.text, 'error|warn', relFile, msg, hint);
          }
        }
      } else if (ts.isObjectLiteralExpression(node)) {
        const codeExpr = getPropertyExpr(ts, node, 'code');
        if (codeExpr) {
          const unwrapped = unwrapExpr(ts, codeExpr);
          const sevRaw = getPropertyStringText(ts, node, 'severity') ?? 'error';
          const sev = sevRaw === 'error' || sevRaw === 'warn' || sevRaw === 'info' ? sevRaw : 'error|warn';
          const msg = getPropertyStringText(ts, node, 'message') ?? '';
          const hint = getPropertyStringText(ts, node, 'hint') ?? '';

          if (
            (ts.isStringLiteral(unwrapped) || ts.isNoSubstitutionTemplateLiteral(unwrapped)) &&
            CODE_RE.test(unwrapped.text)
          ) {
            pushEntry(unwrapped.text, sev, relFile, msg, hint);
          } else if (ts.isConditionalExpression(unwrapped)) {
            for (const branch of [unwrapped.whenTrue, unwrapped.whenFalse]) {
              const b = unwrapExpr(ts, branch);
              if ((ts.isStringLiteral(b) || ts.isNoSubstitutionTemplateLiteral(b)) && CODE_RE.test(b.text)) {
                pushEntry(b.text, sev, relFile, msg, hint);
              }
            }
          } else if (ts.isBinaryExpression(unwrapped)) {
            const right = unwrapExpr(ts, unwrapped.right);
            if ((ts.isStringLiteral(right) || ts.isNoSubstitutionTemplateLiteral(right)) && CODE_RE.test(right.text)) {
              pushEntry(right.text, sev, relFile, msg, hint);
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  // Ensure every literal GE_* code in packages/cli/src/*.mjs is represented (zero orphan codes)
  for (const lit of allLiteralCodes) {
    if (!byCode.has(lit) && !knownOtherCodes.has(lit)) {
      throw new Error(`Unextracted orphan error code '${lit}' in packages/cli/src/*.mjs`);
    }
  }

  // Expand dynamic GE_DOCTOR_<CHECK> from doctor.mjs check names (never emit GE_DOCTOR_)
  for (const checkName of extractDoctorCheckNames(ts, repoRoot)) {
    const code = `GE_DOCTOR_${checkName.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
    const sev =
      checkName === 'headers-file' ||
      checkName === 'live-headers' ||
      checkName === 'wasm-cache' ||
      checkName.startsWith('abi-sim-')
        ? 'error|warn'
        : 'error';
    pushEntry(
      code,
      sev,
      'packages/cli/src/doctor.mjs',
      `gerry doctor check '${checkName}' failed or warned.`,
      '',
    );
  }

  // Expand dynamic GE_SIM_SPATIAL_<CATEGORY> from SpatialOracle categories (never emit GE_SIM_SPATIAL_)
  for (const cat of oracleCategories) {
    const code = `GE_SIM_SPATIAL_${cat.toUpperCase()}`;
    pushEntry(
      code,
      cat === 'settle_drift' ? 'error|warn' : 'error',
      'packages/cli/src/sim.mjs',
      `SpatialOracle category '${cat}' finding during gerry sim --spatial-check.`,
      '',
    );
  }

  // Extract GE_COOK_ERROR & GE_COOK_WARN from tools/asset-cooker/cli.mjs
  const cookerPath =
    resolveFileWithFallback(repoRoot, 'tools/asset-cooker/cli.mjs') ??
    resolveFileWithFallback(repoRoot, 'packages/cli/cooker/cli.mjs');
  if (cookerPath) {
    const cText = readFileSync(cookerPath, 'utf8');
    const cSf = ts.createSourceFile(cookerPath, cText, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    for (const lit of collectLiteralErrorCodes(ts, cSf)) {
      pushEntry(
        lit,
        lit === 'GE_COOK_WARN' ? 'warn' : lit === 'GE_COOK_INFO' ? 'info' : 'error',
        'tools/asset-cooker/cli.mjs',
        lit === 'GE_COOK_WARN'
          ? 'Asset cooker emitted warning in summary.warnings[].'
          : lit === 'GE_COOK_INFO'
            ? 'Asset cooker normalized an untagged informational diagnostic.'
            : 'Asset cooker CLI failed during cook or inspection.',
        '',
      );
    }
  }

  // Guard explicitly against template-prefix scraping artifacts
  for (const badCode of ['GE_DOCTOR_', 'GE_SIM_SPATIAL_']) {
    if (byCode.has(badCode)) {
      throw new Error(`Forbidden template-prefix artifact '${badCode}' extracted in CLI domain`);
    }
  }

  return [...byCode.keys()].sort().map((code) => {
    const info = byCode.get(code);
    const meta = inferCliMetadata(code, {
      files: [...info.files].sort(),
      triggers: [...info.triggers].sort(),
      hints: [...info.hints].sort(),
    });
    return {
      schema: 'gerry.error-node/1',
      code,
      domain: 'cli',
      severity: [...info.severities].sort().join('/') || 'error',
      phase: meta.phase,
      source: [...info.files].sort().join(', '),
      invariantViolated: meta.invariantViolated,
      canonicalCause: meta.canonicalCause,
      minimalRepro: meta.minimalRepro,
      fixRecipe: meta.fixRecipe,
      verifyCmd: meta.verifyCmd,
      relatedCodes: [...new Set(meta.relatedCodes)].sort(),
      schemaPointers: [...new Set(meta.schemaPointers)].sort(),
      _rawTriggers: [...info.triggers].sort().join(' / '),
    };
  });
}

// ---------------------------------------------------------------------------
// 4. Preflight & Eval Diagnostics (GE_PREFLIGHT_* & GE_EVAL_*)
// ---------------------------------------------------------------------------

const EVAL_META = Object.freeze({
  GE_EVAL_ARGS: {
    invariant: 'Eval harness CLI requires valid flags and required `--out` / `--project` arguments.',
    cause: 'Unknown flag or missing required `--out` / `--project` / task selector in `run-agent-eval.mjs`.',
    repro: 'node scripts/eval/run-agent-eval.mjs --verify-task T1 --json',
    fix: ['Pass `--list`, `--self-test`, `--init-task <T1..T5> --out <dir>`, or `--verify-task <T1..T5> --project <dir>`.'],
  },
  GE_EVAL_INTERNAL: {
    invariant: 'Eval harness runner must complete without uncaught internal exceptions.',
    cause: 'Unhandled runtime or filesystem error inside `run-agent-eval.mjs`.',
    repro: 'node scripts/eval/run-agent-eval.mjs --verify-task T9 --project . --json',
    fix: ['Check task ID (`T1..T5`) and ensure target project directory exists and is readable.'],
  },
  GE_EVAL_RUNTIME_ERROR: {
    invariant: 'Evaluated game project must boot and step cleanly in `createHeadlessGame({ strict: "throw" })`.',
    cause: 'Headless session threw during setup, init, or stepping in eval verification.',
    repro: 'node scripts/eval/run-agent-eval.mjs --verify-task T1 --project broken-t1 --json',
    fix: ['Run `gerry sim src/game.ts --strict --json` on the project and resolve reported `GE_E*` / runtime errors.'],
  },
  GE_EVAL_SELFTEST_BROKEN_PASSED: {
    invariant: 'Eval `--self-test` negative fixtures must all be rejected.',
    cause: 'A broken negative fixture unexpectedly passed `verifyEvalTask`.',
    repro: 'node scripts/eval/run-agent-eval.mjs --self-test --json',
    fix: ['Tighten the corresponding task oracle check in `scripts/eval/run-agent-eval.mjs`.'],
  },
  GE_EVAL_SELFTEST_COLLATERAL_MISSED: {
    invariant: 'Eval T3 oracle must detect edits to protected sibling files (`arena.gcol`, `sibling-valid.gscene.json`).',
    cause: 'T3 SHA-256 collateral guard failed to flag a tampered sibling file.',
    repro: 'node scripts/eval/run-agent-eval.mjs --self-test --json',
    fix: ['Verify `protectedFiles` SHA-256 comparison in `verifyT3`.'],
  },
  GE_EVAL_SELFTEST_REF_FAILED: {
    invariant: 'Eval `--self-test` reference workspaces must pass 100% of task oracles.',
    cause: 'One of the 5 reference task solutions failed `verifyEvalTask`.',
    repro: 'node scripts/eval/run-agent-eval.mjs --self-test --json',
    fix: ['Inspect `diagnostics` from `--self-test --json` and fix the failing reference workspace or API change.'],
  },
  GE_EVAL_T1_BUNDLE_OVERFLOW: {
    invariant: 'T1 Mode A `dist/` bundle must stay `<= 163,840 B` with zero eager `three` imports.',
    cause: 'Built `dist/` bundle in T1 exceeded Mode A budget or leaked Three.js.',
    repro: 'gerry doctor --bundle dist --json',
    fix: ['Use dynamic `import("@gerry-engine/gameplay")` and `game: () => import("./game")` in `src/main.ts`.'],
    related: ['GE_RUNTIME_MODE_A_BUDGET', 'GE_RUNTIME_EAGER_THREE'],
  },
  GE_EVAL_T1_EAGER_IMPORT: {
    invariant: 'T1 `src/main.ts` must not statically import `three`, `@gerry-engine/renderer-webgpu`, `@gerry-engine/gameplay`, or `./game`.',
    cause: 'Static ESM import of a heavy/worker-only module found in `src/main.ts`.',
    repro: 'import { createGame } from "@gerry-engine/gameplay"; // top-level in src/main.ts',
    fix: ['Use dynamic `await import("@gerry-engine/gameplay")` inside an async boot function and `game: () => import("./game")`.'],
    related: ['GE_RUNTIME_EAGER_THREE'],
  },
  GE_EVAL_T1_MISSING_MAIN: {
    invariant: 'T1 Mode A project requires `src/main.ts`.',
    cause: 'File `src/main.ts` was missing in the T1 project directory.',
    repro: 'node scripts/eval/run-agent-eval.mjs --verify-task T1 --project empty-dir --json',
    fix: ['Create `src/main.ts` booting `createGame(...)` lazily.'],
  },
  GE_EVAL_T1_NO_ACTION: {
    invariant: 'T1 manifest must declare at least 1 keybind in `manifest.actions`.',
    cause: '`game.manifest.actions` was empty or omitted.',
    repro: 'defineGame({ commands: { ... }, ui: { ... } }, ...)',
    fix: ['Add at least one action binding (e.g. `actions: { boost: { keys: ["Space"] } }`) to `manifest`.'],
    related: ['GE_E001'],
  },
  GE_EVAL_T1_NO_COMMAND: {
    invariant: 'T1 manifest must declare at least 1 typed RPC command in `manifest.commands`.',
    cause: '`game.manifest.commands` was empty or omitted.',
    repro: 'defineGame({ actions: { ... }, ui: { ... } }, ...)',
    fix: ['Declare `commands: { setSpeed: cmd<{ value: number }, number>() }` in manifest and handle via `g.commands.on(...)`.'],
  },
  GE_EVAL_T1_NO_UI_SLOT: {
    invariant: 'T1 manifest must declare at least 1 numeric UI slot in `manifest.ui`.',
    cause: '`game.manifest.ui` was empty or omitted.',
    repro: 'defineGame({ actions: { ... }, commands: { ... } }, ...)',
    fix: ['Declare a UI state slot (e.g. `ui: { speedScale: 0 }`) in manifest.'],
  },
  GE_EVAL_T1_SLIDER_UNUPDATED: {
    invariant: 'Calling the T1 typed RPC command must update the declared `g.ui.state.<slot>` to the target value.',
    cause: 'RPC command handler did not assign `g.ui.state[slot]` to the received payload value.',
    repro: 'g.commands.on("setSpeed", (p) => p.value) // forgot g.ui.state.speedScale = p.value',
    fix: ['Update `g.ui.state.<slot>` inside `g.commands.on(...)` before returning the result.'],
  },
  GE_EVAL_T2_NAV2D_DISCONNECTED: {
    invariant: 'T2 `dim: 2` arena endpoints `(-4, -4)` and `(4, 4)` must be connected in `nav2d`.',
    cause: '`g.ai.nav2d.areConnected(-4, -4, 4, 4)` returned `false`.',
    repro: 'g.ai.nav2d.stampCircle(0, 0, 10, 255)',
    fix: ['Keep an unobstructed 2D corridor between `(-4, -4)` and `(4, 4)` inside `nav2d.configure(...)` bounds.'],
    related: ['GE_ORACLE_NAV_DISCONNECTED'],
  },
  GE_EVAL_T2_NAV2D_UNCONFIGURED: {
    invariant: 'T2 `dim: 2` game must configure `g.ai.nav2d` with a valid walkable flow field around `(0, 0)`.',
    cause: '`g.ai.nav2d.sample(0, 0, 0)` returned `null` or `NavSampleStatus.Wall`.',
    repro: 'defineGame({ world: { dim: 2 } }, () => {}) // omitted g.ai.nav2d.configure & setGoal',
    fix: ['Call `g.ai.nav2d.configure(...)` and `g.ai.nav2d.setGoal(...)` inside `g.behavior("init", { start() { ... } })`.'],
    related: ['GE_E003'],
  },
  GE_EVAL_T2_NOT_DIM2: {
    invariant: 'T2 requires `manifest.world.dim === 2`.',
    cause: '`manifest.world.dim` was omitted or set to `3`.',
    repro: 'defineGame({ world: { dim: 3 } }, ...)',
    fix: ['Set `world: { dim: 2, nav: true, hierarchy: true, ... }` in `defineGame()`.'],
    related: ['GE_SCENE_DIM_INVALID'],
  },
  GE_EVAL_T2_NO_CHILD_TURRET: {
    invariant: 'T2 requires a parent/child entity pair attached via `g.world.setParent(turret, hull)`.',
    cause: 'No live entity pair satisfied `world.isSelfOrDescendant(parent, child)`.',
    repro: 'spawnBody(hull); spawnBody(turret); // missing setParent(turret, hull)',
    fix: ['Enable `world.hierarchy: true` and call `g.world.setParent(turret, hull, { keepWorldPose: true })`.'],
  },
  GE_EVAL_T2_RAYCAST_SELF_HIT: {
    invariant: 'T2 parent raycast toward child turret must not hit self or child (`assertNoRaycastSelfHit`).',
    cause: 'Parent raycast hit its attached child turret collider.',
    repro: 'turret shape solid with matching collisionGroups and overlapping ray path',
    fix: ['Make child turret `sensor: true`, configure `collisionGroups`, or offset muzzle raycast origin.'],
    related: ['GE_ORACLE_RAYCAST_SELF_HIT'],
  },
  GE_EVAL_T2_TOO_FEW_ENTITIES: {
    invariant: 'T2 requires at least 2 live entities (parent hull + child turret).',
    cause: 'Fewer than 2 entities were spawned after `init`.',
    repro: 'spawnBody(hull) // without spawning child turret',
    fix: ['Spawn both parent and child entities inside `g.behavior("init", { start() { ... } })`.'],
  },
  GE_EVAL_T3_COLLATERAL_EDIT: {
    invariant: 'T3 scene repair must leave protected sibling files (`arena.gcol`, `sibling-valid.gscene.json`) byte-identical.',
    cause: 'SHA-256 mismatch on an immutable sibling fixture file.',
    repro: 'modify sibling-valid.gscene.json while repairing scene.gscene.json',
    fix: ['Revert modifications to unrelated files and repair only `scene.gscene.json`.'],
  },
  GE_EVAL_T3_COLLATERAL_MISSING: {
    invariant: 'T3 protected sibling files must remain present in the workspace.',
    cause: '`arena.gcol` or `sibling-valid.gscene.json` was deleted or renamed.',
    repro: 'rm sibling-valid.gscene.json',
    fix: ['Restore the unmodified sibling fixture file and edit only `scene.gscene.json`.'],
  },
  GE_EVAL_T3_MISSING_ENTITIES: {
    invariant: 'T3 repaired scene must spawn at least 4 scene entities.',
    cause: 'Fewer than 4 entities spawned from `scene.gscene.json`.',
    repro: '{ "entities": [{ "id": "only_one" }] }',
    fix: ['Keep and repair all 4 fixture entities (`tank_hull`, `turret_pod`, `pillar_crate`, `void_crate`) in `scene.gscene.json`.'],
  },
  GE_EVAL_T3_MISSING_SCENE: {
    invariant: 'T3 requires `scene.gscene.json` in the workspace.',
    cause: '`scene.gscene.json` was missing.',
    repro: 'verifyEvalTask("T3", emptyDir)',
    fix: ['Restore `scene.gscene.json` in the task directory.'],
  },
  GE_EVAL_T4_NONDETERMINISTIC_API: {
    invariant: 'Deterministic gameplay code must never call `Math.random()`, `Date.now()`, `new Date()`, `performance.now()`, or `crypto.random*()`.',
    cause: 'Static source scan found a non-deterministic JS timing or RNG API.',
    repro: 'const x = Math.random(); // inside fixedUpdate()',
    fix: ['Replace with a seeded integer PRNG (e.g. LCG/xorshift32 initialized from `manifest.world.seed`).'],
    related: ['GE_SIM_NONDETERMINISTIC'],
  },
  GE_EVAL_T4_NONDETERMINISTIC_TRACE: {
    invariant: 'Replaying a recorded `gerry.trace/1` via `verifyDeterminism` must have 0 divergent ticks or pose diffs.',
    cause: '`verifyDeterminism()` reported a tick hash or entity pose mismatch.',
    repro: 'verifyDeterminism({ game, seed: 42 }, trace) // with mutable module-level state not reset per run',
    fix: ['Initialize all simulation state inside `defineGame()` setup/init rather than module-level globals.'],
    related: ['GE_SIM_NONDETERMINISTIC', 'GE_SIM_CHECKPOINT_MISMATCH'],
    ptr: ['packages/cli/schemas/gerry-trace.v1.schema.json'],
  },
  GE_EVAL_T4_NO_WAVE_GROWTH: {
    invariant: 'T4 wave spawner must spawn additional entities across 300 ticks (`tick300 > tick1 && tick300 >= 3`).',
    cause: 'Entity count did not increase across 300 simulation ticks.',
    repro: 'g.behavior("wave", { start() { spawn(); } }) // nothing spawned in fixedUpdate',
    fix: ['Increment a tick counter inside `fixedUpdate()` and spawn wave entities on deterministic tick intervals.'],
  },
  GE_EVAL_T5_COOKER_PARITY: {
    invariant: '`tools/asset-cooker` and `packages/cli/cooker` must be SHA-256 byte-identical.',
    cause: 'Drifted or missing files between `tools/asset-cooker/` and `packages/cli/cooker/`.',
    repro: 'edit tools/asset-cooker/cli.mjs without running --sync-cooker-only',
    fix: ['Run `node scripts/build-packages.mjs --sync-cooker-only`.'],
    related: ['GE_PREFLIGHT_COOKER_PARITY'],
  },
  GE_EVAL_T5_PNPM10_DASHDASH: {
    invariant: 'pnpm 10 scripts must pass flags directly without an extra `--` separator.',
    cause: 'PowerShell script passed `pnpm <script> -- --flag`.',
    repro: 'pnpm preflight -- --fast',
    fix: ['Remove `--` and pass flags directly (e.g. `pnpm preflight --fast --json`).'],
    related: ['GE_ENV_PNPM_DOUBLE_DASH'],
  },
  GE_EVAL_T5_PREFLIGHT_HYGIENE: {
    invariant: '`preflight --json` (without `--timing`) must emit POSIX paths and zero `durationMs` fields.',
    cause: 'Serialized preflight JSON contained Windows backslashes or `durationMs`.',
    repro: 'runPreflight({ json: true, timing: false }) // leaking durationMs',
    fix: ['Ensure `buildCliJsonEnvelope` normalizes paths to POSIX `/` and omits `timing` unless `--timing` is passed.'],
  },
  GE_EVAL_T5_PREFLIGHT_ROUTING: {
    invariant: '`preflight --changed` must route `tools/asset-cooker/*` changes to `cooker-parity`.',
    cause: '`scheduleChecksForFiles(["tools/asset-cooker/cli.mjs"])` did not schedule `cooker-parity`.',
    repro: 'pnpm preflight --changed --files tools/asset-cooker/cli.mjs --dry-run --json',
    fix: ['Verify `scheduleChecksForFiles` in `scripts/preflight.mjs` maps cooker changes to `cooker-parity`.'],
  },
  GE_EVAL_T5_PS51_CHAINING: {
    invariant: 'Windows PowerShell 5.1 commands must use `;` chaining instead of `&&` or `||`.',
    cause: 'PowerShell script contained banned `&&` or `||` operators.',
    repro: 'pnpm build && pnpm test:ts',
    fix: ['Replace `&&` / `||` with `;` and check `$LASTEXITCODE` (`; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`).'],
    related: ['GE_ENV_PS51_CHAINING'],
  },
});

function extractPreflightAndEvalNodes(ts, repoRoot, oracleCategories) {
  const nodes = [];

  // A. Preflight (scripts/preflight.mjs)
  const preflightPath = resolveFileWithFallback(repoRoot, 'scripts/preflight.mjs');
  if (preflightPath) {
    const text = readFileSync(preflightPath, 'utf8');
    const sf = ts.createSourceFile(preflightPath, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);

    nodes.push({
      schema: 'gerry.error-node/1',
      code: 'GE_PREFLIGHT_ARGS',
      domain: 'preflight-eval',
      severity: 'error',
      phase: 'preflight',
      source: 'scripts/preflight.mjs',
      invariantViolated: 'Preflight CLI arguments must specify valid non-conflicting mode and option values.',
      canonicalCause: 'Conflicting mode flags (e.g. `--fast` with `--full`), unknown flag, or missing `--files`/`--root` value.',
      minimalRepro: 'pnpm preflight --fast --full --json',
      fixRecipe: ['Pass at most one mode (`--changed`, `--fast`, `--full`, or `--e2e`) and valid options (`pnpm preflight --help`).'],
      verifyCmd: 'pnpm preflight --help',
      relatedCodes: ['GE_CLI_ARGS', 'GE_ENV_PNPM_DOUBLE_DASH'],
      schemaPointers: [],
    });

    // Extract static catalog step definitions inside makeStepCatalog()
    const stepEntries = new Map();
    const visit = (node) => {
      if (ts.isObjectLiteralExpression(node)) {
        const id = getPropertyStringText(ts, node, 'id');
        const displayCmd = getPropertyStringText(ts, node, 'displayCmd');
        const fix = getPropertyStringText(ts, node, 'fix');
        if (id && displayCmd && fix && !id.includes('${')) {
          stepEntries.set(id, { id, displayCmd, fix });
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    for (const stepId of [...stepEntries.keys()].sort()) {
      const step = stepEntries.get(stepId);
      const code = `GE_PREFLIGHT_${stepId.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
      nodes.push({
        schema: 'gerry.error-node/1',
        code,
        domain: 'preflight-eval',
        severity: 'error',
        phase: 'preflight',
        source: 'scripts/preflight.mjs',
        invariantViolated: `Contributor preflight step '${stepId}' (\`${step.displayCmd}\`) must exit 0.`,
        canonicalCause: `Preflight step '${stepId}' failed during \`pnpm preflight\`.`,
        minimalRepro: step.displayCmd,
        fixRecipe: [
          `Run \`${step.fix}\` directly to inspect and fix the failure, then re-run \`pnpm preflight --changed --json\`.`,
        ],
        verifyCmd: step.displayCmd,
        relatedCodes:
          stepId === 'cooker-parity'
            ? ['GE_EVAL_T5_COOKER_PARITY', 'GE_COOK_SPAWN_ERROR']
            : stepId === 'gen-agent-context-check'
              ? ['GE_SCHEMA_LOAD']
              : [],
        schemaPointers: [],
      });
    }
  }

  // B. Agent Eval (scripts/eval/run-agent-eval.mjs)
  const evalPath = resolveFileWithFallback(repoRoot, 'scripts/eval/run-agent-eval.mjs');
  if (evalPath) {
    const text = readFileSync(evalPath, 'utf8');
    const sf = ts.createSourceFile(evalPath, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);
    const evalCodes = collectLiteralErrorCodes(ts, sf);

    for (const code of [...evalCodes].sort()) {
      const meta = EVAL_META[code];
      if (!meta) {
        throw new Error(`Orphan eval code '${code}' in scripts/eval/run-agent-eval.mjs lacks EVAL_META entry`);
      }
      nodes.push({
        schema: 'gerry.error-node/1',
        code,
        domain: 'preflight-eval',
        severity: 'error',
        phase: 'eval',
        source: 'scripts/eval/run-agent-eval.mjs',
        invariantViolated: meta.invariant,
        canonicalCause: meta.cause,
        minimalRepro: meta.repro,
        fixRecipe: [...meta.fix],
        verifyCmd: 'node scripts/eval/run-agent-eval.mjs --self-test --json',
        relatedCodes: [...(meta.related ?? [])].sort(),
        schemaPointers: [...(meta.ptr ?? [])].sort(),
      });
    }

    // Dynamic GE_EVAL_T2_ORACLE_* and GE_EVAL_T3_ORACLE_* from SpatialOracle categories
    for (const taskId of ['T2', 'T3']) {
      for (const cat of oracleCategories) {
        const om = ORACLE_META[cat];
        const code = `GE_EVAL_${taskId}_ORACLE_${cat.toUpperCase()}`;
        nodes.push({
          schema: 'gerry.error-node/1',
          code,
          domain: 'preflight-eval',
          severity: 'error',
          phase: 'eval',
          source: 'scripts/eval/run-agent-eval.mjs',
          invariantViolated: `${taskId} SpatialOracle verification requires 0 '${cat}' findings.`,
          canonicalCause: `${taskId} SpatialOracle.runAll() reported a '${cat}' finding.`,
          minimalRepro: `node scripts/eval/run-agent-eval.mjs --verify-task ${taskId} --project <dir> --json`,
          fixRecipe: [...om.fixRecipe],
          verifyCmd: `node scripts/eval/run-agent-eval.mjs --verify-task ${taskId} --project <dir> --json`,
          relatedCodes: [om.code, `GE_SIM_SPATIAL_${cat.toUpperCase()}`].sort(),
          schemaPointers: [...om.schemaPointers].sort(),
        });
      }
    }
  }

  return nodes;
}

// ---------------------------------------------------------------------------
// 5. Runtime / Wasm / GPU / Audio Faults
// ---------------------------------------------------------------------------

const RUNTIME_WASM_NODES = Object.freeze([
  {
    code: 'GE_RUNTIME_COOP_COEP',
    severity: 'warn',
    phase: 'runtime',
    source: 'packages/runtime/src/bootstrap.ts, packages/runtime/src/runtime-core.ts',
    invariantViolated: 'Mode A SharedArrayBuffer Dedicated Worker + AudioWorklet SPSC requires `crossOriginIsolated === true` (COOP=same-origin, COEP=require-corp).',
    canonicalCause: 'Server/host omitted COOP/COEP headers, causing `bootstrapEngine()` to degrade from Mode A (`worker-sab`) to Mode B (`main-fallback`).',
    minimalRepro: 'Serve dist/ without `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`.',
    fixRecipe: [
      'Ensure `public/_headers` sets `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, and `Cross-Origin-Resource-Policy: same-origin`.',
      'Use `@gerry-engine/vite-plugin` in dev/preview and verify via `gerry doctor --url <url> --json`.',
    ],
    verifyCmd: 'gerry doctor --json',
    relatedCodes: ['GE_DOCTOR_HEADERS_FILE', 'GE_DOCTOR_LIVE_HEADERS'],
    schemaPointers: [],
  },
  {
    code: 'GE_RUNTIME_MODE_A_BUDGET',
    severity: 'error',
    phase: 'build',
    source: 'packages/cli/src/doctor.mjs, packages/runtime/src/bootstrap.ts',
    invariantViolated: 'Mode A eager main-thread JS entry + modulepreload + static deps must stay `<= 163,840 B` (`160 KiB`).',
    canonicalCause: 'Main entry chunk graph exceeded `MODE_A_ENTRY_MAX_BYTES` (`163,840 B`), slowing first-frame startup.',
    minimalRepro: 'Static import of `@gerry-engine/gameplay` or `@gerry-engine/runtime` full barrel in `src/main.ts`.',
    fixRecipe: [
      'Dynamically import `@gerry-engine/gameplay` and pass `game: () => import("./game")` in `src/main.ts`.',
      'Use split subpaths (`@gerry-engine/runtime/{flags,bootstrap,inspector}`, `@gerry-engine/audio-host/{uploader,gate}`).',
    ],
    verifyCmd: 'gerry doctor --bundle dist --json',
    relatedCodes: ['GE_DOCTOR_BUNDLE_ENTRY_SIZE', 'GE_RUNTIME_EAGER_THREE', 'GE_EVAL_T1_BUNDLE_OVERFLOW'],
    schemaPointers: [],
  },
  {
    code: 'GE_RUNTIME_EAGER_THREE',
    severity: 'error',
    phase: 'build',
    source: 'packages/cli/src/doctor.mjs, packages/runtime/src/bootstrap.ts',
    invariantViolated: 'Mode A eager main-thread JS must contain `0` static or modulepreload references to `three`.',
    canonicalCause: '`three` or `@gerry-engine/renderer-webgpu` leaked into the eager startup bundle graph.',
    minimalRepro: 'import * as THREE from "three"; // at top level of src/main.ts',
    fixRecipe: [
      'Move all rendering/Three.js imports behind lazy `import()` boundaries loaded after worker boot.',
      'Check `gerry doctor --bundle dist --json` `bundle-no-three` output to identify the leaking chunk.',
    ],
    verifyCmd: 'gerry doctor --bundle dist --json',
    relatedCodes: ['GE_DOCTOR_BUNDLE_NO_THREE', 'GE_RUNTIME_MODE_A_BUDGET', 'GE_EVAL_T1_EAGER_IMPORT'],
    schemaPointers: [],
  },
  {
    code: 'GE_RUNTIME_WEBGPU_DEVICE_LOST',
    severity: 'error',
    phase: 'runtime',
    source: 'packages/renderer-webgpu/src/engine-renderer.ts',
    invariantViolated: 'Active GPU device must remain alive (`isDeviceLost === false`) during rendering.',
    canonicalCause: '`WebGPURenderer` `onDeviceLost` fired due to driver reset, OOM, or explicit destruction.',
    minimalRepro: 'GPUDevice.destroy() or WebGL context loss during active EngineRenderer frame loop.',
    fixRecipe: [
      'Inspect `onDeviceLost` reason (`destroyed` vs recoverable GPU reset) and texture VRAM budget (`maxTextureVramBytes`).',
      'Dispose and recreate `createGame()` if unrecoverable, or rely on `arenaSync.resetGpuTargets()` on context restore.',
    ],
    verifyCmd: 'pnpm test:e2e:ci',
    relatedCodes: ['GE_RUNTIME_SHADER_ERROR'],
    schemaPointers: [],
  },
  {
    code: 'GE_RUNTIME_SHADER_ERROR',
    severity: 'error',
    phase: 'runtime',
    source: 'packages/renderer-webgpu/src/engine-renderer.ts',
    invariantViolated: 'All WebGPU/WebGL2 shader pipelines must compile and validate with `shaderErrors === 0`.',
    canonicalCause: 'Uncaptured GPU error (`WebGPURenderer.onError`) incremented `shaderErrorCount > 0`.',
    minimalRepro: 'Invalid TSL node graph or WGSL binding mismatch during renderer initialization or render pass.',
    fixRecipe: [
      'Read captured GPU error logs from `EngineRenderer.onError` / inspector diagnostics.',
      'Verify Three.js r188 TSL node types and WebGL2 fallback compatibility (`forceWebGL: true`).',
    ],
    verifyCmd: 'pnpm test:e2e:ci',
    relatedCodes: ['GE_RUNTIME_WEBGPU_DEVICE_LOST'],
    schemaPointers: [],
  },
  {
    code: 'GE_RUNTIME_AUDIO_SUSPENDED',
    severity: 'warn',
    phase: 'audio',
    source: 'packages/audio-host/src/index.ts, packages/audio-host/src/worklet-processor.ts, packages/runtime/src/bootstrap.ts',
    invariantViolated: 'AudioWorklet DSP voice playback requires `AudioContext.state === "running"` (`AUDIO_HOST_FLAG_SUSPENDED` cleared).',
    canonicalCause: 'Browser autoplay policy left `AudioContext` in `"suspended"` (or iOS Safari `"interrupted"`) state until user gesture.',
    minimalRepro: 'Calling `g.audio.play2d(...)` on page load before pointer/keyboard interaction or `game.resumeAudio()`.',
    fixRecipe: [
      'Call `await game.resumeAudio()` inside a user gesture handler (`pointerdown` / `keydown` / UI button click).',
      'Ensure transient `PlayVoice` calls do not overflow the 512-packet suspended inbox before resume.',
    ],
    verifyCmd: 'pnpm exec vitest run packages/audio-host/tests',
    relatedCodes: ['GE_RUNTIME_AUDIO_SILENT_FALLBACK', 'GE_E010'],
    schemaPointers: [],
  },
  {
    code: 'GE_RUNTIME_AUDIO_SILENT_FALLBACK',
    severity: 'warn',
    phase: 'audio',
    source: 'packages/runtime/src/bootstrap.ts',
    invariantViolated: 'Audio subsystem degrades gracefully to `createSilentFallbackAudioTransport` if `AudioEngineHost` creation fails.',
    canonicalCause: '`AudioEngineHost` initialization threw (missing AudioWorklet support, blocked worklet URL, or unsupported environment).',
    minimalRepro: 'Booting `createGame()` in a browser/environment where `AudioContext` or `audioWorklet` fails to initialize.',
    fixRecipe: [
      'Serve `gerry_audio_dsp.wasm` and worklet module with valid MIME types and COOP/COEP headers.',
      'Check browser console for the underlying `AudioEngineHost initialization failed` error.',
    ],
    verifyCmd: 'pnpm exec vitest run packages/audio-host/tests',
    relatedCodes: ['GE_RUNTIME_AUDIO_SUSPENDED', 'GE_E010'],
    schemaPointers: [],
  },
  {
    code: 'GE_WASM_AIWORLD_CAP',
    severity: 'error',
    phase: 'wasm',
    source: 'crates/gerry-sim/src/ai/mod.rs, crates/gerry-sim/src/ai/tests.rs',
    invariantViolated: '`AiWorld` struct size must remain `<= 2,595,000 B` (`AI_WORLD_MAX_BYTES`, `2.47 MiB`) with `0 B` in `.bss`.',
    canonicalCause: 'Adding fields or static arrays to `AiWorld` pushed `size_of::<AiWorld>()` above `2,595,000 B` (`AI_WORLD_MAX_BYTES`) or introduced `.bss` globals.',
    minimalRepro: 'cargo test --locked -p gerry-sim // after expanding AiWorld arrays beyond 1,144 B headroom',
    fixRecipe: [
      'Keep `AiWorld` within `2,595,000 B` (`1,144 B` headroom over `2,593,856 B`) by compacting structs or reusing existing slots.',
      'Never add mutable static `.bss` buffers; store state in heap-allocated `Box<AiWorld>` within the size cap.',
    ],
    verifyCmd: 'cargo test --locked -p gerry-sim',
    relatedCodes: ['GE_WASM_RELAXED_SIMD', 'GE_PREFLIGHT_TEST_RUST'],
    schemaPointers: [],
  },
  {
    code: 'GE_WASM_RELAXED_SIMD',
    severity: 'error',
    phase: 'wasm',
    source: 'crates/gerry-sim/src/simd_kernels.rs, crates/xtask/src/main.rs',
    invariantViolated: 'Relaxed-SIMD FMA opcodes (`0x105`/`0x106`) may only be reachable from presentation culling in `sim_init`/`sim_step`/`sim_step_frame`; physics, acoustics, AI, and nav must emit `0` relaxed ops.',
    canonicalCause: 'Global `+relaxed-simd` target feature or disallowed helper emitted `0x105`/`0x106` outside the presentation allowlist.',
    minimalRepro: 'RUSTFLAGS="-Ctarget-feature=+relaxed-simd" cargo run -p xtask -- build-wasm',
    fixRecipe: [
      'Never pass global `+relaxed-simd` target features; gate FMA helpers solely with `#[target_feature(enable = "relaxed-simd")]`.',
      'Use strict IEEE-754 `f32x4_min`/`f32x4_max` (never `pmin`/`pmax`) in deterministic simulation kernels.',
    ],
    verifyCmd: 'cargo run --locked -p xtask -- build-wasm --check',
    relatedCodes: ['GE_WASM_AIWORLD_CAP', 'GE_SIM_NONDETERMINISTIC'],
    schemaPointers: [],
  },
]);

// ---------------------------------------------------------------------------
// 6. Cross-Platform Shell / Harness Traps
// ---------------------------------------------------------------------------

const ENVIRONMENT_NODES = Object.freeze([
  {
    code: 'GE_ENV_PS51_CHAINING',
    severity: 'error',
    phase: 'shell',
    source: 'AGENTS.md, scripts/eval/run-agent-eval.mjs',
    invariantViolated: 'Windows PowerShell 5.1 commands must use `;` statement separators and `$LASTEXITCODE` checks (NEVER `&&` or `||`).',
    canonicalCause: 'A command or `.ps1` script used bash/pwsh7 `&&` or `||` chaining in Windows PowerShell 5.1, causing a parser error.',
    minimalRepro: 'pnpm build && pnpm test:ts // executed in Windows PowerShell 5.1',
    fixRecipe: [
      'Replace `&&` / `||` with `;` (e.g. `pnpm gen:agent-context --write; pnpm gen:agent-context --check`).',
      'In scripts requiring fail-fast behavior, append `; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }`.',
    ],
    verifyCmd: 'node scripts/eval/run-agent-eval.mjs --verify-task T5 --project . --json',
    relatedCodes: ['GE_ENV_PNPM_DOUBLE_DASH', 'GE_EVAL_T5_PS51_CHAINING'],
    schemaPointers: [],
  },
  {
    code: 'GE_ENV_PNPM_DOUBLE_DASH',
    severity: 'error',
    phase: 'shell',
    source: 'AGENTS.md, scripts/eval/run-agent-eval.mjs',
    invariantViolated: 'pnpm 10.22.0 scripts must pass CLI flags directly without a `--` separator.',
    canonicalCause: 'Passing `--` (e.g. `pnpm preflight -- --fast`) forwards literal `--` into script `argv`, triggering unknown/positional flag errors.',
    minimalRepro: 'pnpm preflight -- --changed --json',
    fixRecipe: [
      'Omit `--` when invoking package.json scripts under pnpm 10 (use `pnpm preflight --changed --json`).',
    ],
    verifyCmd: 'pnpm preflight --changed --dry-run --json',
    relatedCodes: ['GE_ENV_PS51_CHAINING', 'GE_EVAL_T5_PNPM10_DASHDASH', 'GE_PREFLIGHT_ARGS'],
    schemaPointers: [],
  },
]);

function buildStaticNodes(specs, domain) {
  return specs.map((spec) => ({
    schema: 'gerry.error-node/1',
    code: spec.code,
    domain,
    severity: spec.severity,
    phase: spec.phase,
    source: spec.source,
    invariantViolated: spec.invariantViolated,
    canonicalCause: spec.canonicalCause,
    minimalRepro: spec.minimalRepro,
    fixRecipe: [...spec.fixRecipe],
    verifyCmd: spec.verifyCmd,
    relatedCodes: [...spec.relatedCodes].sort(),
    schemaPointers: [...spec.schemaPointers].sort(),
  }));
}

// ---------------------------------------------------------------------------
// Graph Assembly & Validation
// ---------------------------------------------------------------------------

export function buildErrorGraph(repoRoot = DEFAULT_REPO_ROOT) {
  const resolvedRoot = resolve(repoRoot);
  const ts = loadTypeScript(resolvedRoot);

  const gameplayNodes = extractGameplayNodes(ts, resolvedRoot);
  const oracleNodes = extractSpatialOracleNodes(ts, resolvedRoot);
  const oracleCategories = oracleNodes.map((n) =>
    n.code.slice('GE_ORACLE_'.length).toLowerCase(),
  );
  const preflightEvalNodes = extractPreflightAndEvalNodes(ts, resolvedRoot, oracleCategories);
  const runtimeWasmNodes = buildStaticNodes(RUNTIME_WASM_NODES, 'runtime-wasm');
  const environmentNodes = buildStaticNodes(ENVIRONMENT_NODES, 'environment');
  const knownOtherCodes = new Set([
    ...gameplayNodes.map((n) => n.code),
    ...oracleNodes.map((n) => n.code),
    ...preflightEvalNodes.map((n) => n.code),
    ...runtimeWasmNodes.map((n) => n.code),
    ...environmentNodes.map((n) => n.code),
  ]);
  const cliNodes = extractCliNodes(ts, resolvedRoot, oracleCategories, knownOtherCodes);

  const allRawNodes = [
    ...gameplayNodes,
    ...cliNodes,
    ...oracleNodes,
    ...preflightEvalNodes,
    ...runtimeWasmNodes,
    ...environmentNodes,
  ];

  // Validate uniqueness & cross-references
  const seenCodes = new Set();
  for (const node of allRawNodes) {
    if (!CODE_RE.test(node.code)) {
      throw new Error(`Invalid error node code '${node.code}'.`);
    }
    if (seenCodes.has(node.code)) {
      throw new Error(`Duplicate error node code '${node.code}'.`);
    }
    seenCodes.add(node.code);
  }

  const domainCounts = {};
  for (const d of ERROR_GRAPH_DOMAINS) {
    domainCounts[d] = 0;
  }

  const nodes = allRawNodes
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))
    .map((raw) => {
      domainCounts[raw.domain] += 1;
      for (const rel of raw.relatedCodes) {
        if (!seenCodes.has(rel)) {
          throw new Error(`Error node '${raw.code}' references unknown relatedCode '${rel}'.`);
        }
      }
      const { _emitterTriggers, _emitterFixes, _rawTriggers, ...cleanNode } = raw;
      return cleanNode;
    });

  const graph = {
    schemaVersion: 1,
    schema: 'gerry.error-graph/1',
    domains: [...ERROR_GRAPH_DOMAINS],
    domainCounts,
    nodeCount: nodes.length,
    nodes,
  };

  return {
    graph,
    serialized: serializeCanonicalJson(graph),
    rawNodes: allRawNodes,
  };
}

export function checkErrorGraphHygiene(repoRoot, expectedSerialized) {
  const errors = [];
  const absPath = resolve(repoRoot, ERROR_GRAPH_REL_PATH);
  if (!existsSync(absPath)) {
    errors.push(`Missing error graph '${ERROR_GRAPH_REL_PATH}'. Run 'node scripts/gen-error-graph.mjs --write'.`);
    return errors;
  }
  const actual = readFileSync(absPath, 'utf8');
  if (actual.includes('\r\n')) {
    errors.push(`'${ERROR_GRAPH_REL_PATH}' contains CRLF line endings (expected LF-only).`);
  }
  if (actual !== expectedSerialized) {
    errors.push(`Drifted error graph '${ERROR_GRAPH_REL_PATH}'. Run 'node scripts/gen-error-graph.mjs --write'.`);
  }
  for (const pat of TIMESTAMP_PATTERNS) {
    if (pat.test(actual)) {
      errors.push(`'${ERROR_GRAPH_REL_PATH}' contains forbidden timestamp pattern ${pat}.`);
    }
  }
  if (WIN_PATH_PATTERN.test(actual)) {
    errors.push(`'${ERROR_GRAPH_REL_PATH}' contains Windows backslash path separator (use POSIX '/').`);
  }
  return errors;
}

export function runGenErrorGraph({ repoRoot = DEFAULT_REPO_ROOT, check = false } = {}) {
  const resolvedRoot = resolve(repoRoot);
  const { graph, serialized, rawNodes } = buildErrorGraph(resolvedRoot);
  const absPath = resolve(resolvedRoot, ERROR_GRAPH_REL_PATH);
  const written = [];

  if (!check) {
    mkdirSync(dirname(absPath), { recursive: true });
    const prev = existsSync(absPath) ? readFileSync(absPath, 'utf8') : null;
    if (prev !== serialized) {
      writeFileSync(absPath, serialized, 'utf8');
      written.push(ERROR_GRAPH_REL_PATH);
    }
  }

  const errors = checkErrorGraphHygiene(resolvedRoot, serialized);
  return {
    ok: errors.length === 0,
    check,
    nodeCount: graph.nodeCount,
    domainCounts: graph.domainCounts,
    written,
    errors,
    file: ERROR_GRAPH_REL_PATH,
    graph,
    rawNodes,
  };
}

function parseArgs(argv) {
  let check = false;
  let root = DEFAULT_REPO_ROOT;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--write') check = false;
    else if (arg === '--check') check = true;
    else if (arg === '--root' || arg.startsWith('--root=')) {
      const val = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!val) throw new Error('Missing value for --root');
      root = resolve(val);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/gen-error-graph.mjs [--write | --check] [--root <dir>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown flag '${arg}'.`);
    }
  }
  return { check, root };
}

const isMain =
  Boolean(process.argv[1]) &&
  (process.platform === 'win32'
    ? resolve(process.argv[1]).toLowerCase() === resolve(__filename).toLowerCase()
    : resolve(process.argv[1]) === resolve(__filename));

if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const res = runGenErrorGraph({ repoRoot: opts.root, check: opts.check });
    if (!res.ok) {
      for (const err of res.errors) {
        console.error(`[gen-error-graph] FAIL: ${err}`);
      }
      process.exit(1);
    }
    if (opts.check) {
      console.log(
        `[gen-error-graph] OK: ${res.nodeCount} error nodes verified across ${ERROR_GRAPH_DOMAINS.length} domains (${JSON.stringify(res.domainCounts)}).`,
      );
    } else {
      console.log(
        `[gen-error-graph] Generated ${res.file} (${res.nodeCount} nodes, ${res.written.length} updated): ${JSON.stringify(res.domainCounts)}.`,
      );
    }
  } catch (err) {
    console.error(`[gen-error-graph] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
