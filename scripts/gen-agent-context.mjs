#!/usr/bin/env node
/**
 * Deterministic, timestamp-free Agent Context Generator & Hygiene Guard (`scripts/gen-agent-context.mjs`).
 *
 * Mechanically generates:
 *   1. `docs/agent/api-cheatsheet.md` (<= 200 lines) from `packages/gameplay/src/types.ts`,
 *      `packages/gameplay/src/index.ts`, `packages/gameplay/src/headless.ts`, and `packages/cli/src/index.mjs`.
 *   2. `docs/agent/errors.md` from `packages/gameplay/src/diagnostics.ts` (`GE_E001..GE_E012`),
 *      `packages/gameplay/src/*.ts`, and `packages/cli/src/*.mjs` (`GE_S*`/`GE_INSPECT_*`/`GE_SIM_*`/etc.).
 *   3. Syncs root `llms.txt` -> `packages/gameplay/llms.txt` & `packages/cli/llms.txt`.
 *
 * Also verifies line ceilings & hygiene (`AGENTS.md <= 110`, `llms.txt <= 75`,
 * `docs/agent/api-cheatsheet.md <= 200`, `docs/agent/recipe-3d.md <= 60`,
 * `docs/agent/recipe-2d.md <= 60`, LF-only, zero timestamps, POSIX `/` paths).
 *
 * Usage:
 *   node scripts/gen-agent-context.mjs [--write | --check] [--root <dir>]
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_REPO_ROOT = resolve(__dirname, '..');

export const CONTEXT_LIMITS = Object.freeze({
  'AGENTS.md': 110,
  'llms.txt': 75,
  'docs/agent/api-cheatsheet.md': 200,
  'docs/agent/recipe-3d.md': 60,
  'docs/agent/recipe-2d.md': 60,
});

const TIMESTAMP_PATTERNS = [
  /\b20\d{2}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/,
  /\bGenerated at\b/i,
  /\bLast updated\b/i,
];

const WIN_PATH_PATTERN = /\b(?:packages|docs|scripts|crates|tools|apps)\\[A-Za-z0-9_.-]+/;

function loadTypeScript(repoRoot) {
  const roots = [repoRoot, DEFAULT_REPO_ROOT];
  for (const r of roots) {
    const pkgJson = resolve(r, 'package.json');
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

function normalizeLf(text) {
  return `${text.replace(/\r\n/g, '\n').replace(/\n*$/, '')}\n`;
}

function countLines(text) {
  if (!text) return 0;
  const normalized = text.replace(/\r\n/g, '\n');
  const trimmedEnd = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  if (trimmedEnd.length === 0) return 0;
  return trimmedEnd.split('\n').length;
}

function collapseWs(str) {
  return str.replace(/\s+/g, ' ').replace(/\(\s+/g, '(').replace(/\s+\)/g, ')').trim();
}

function formatParam(ts, sourceText, param) {
  const name = param.name.getText();
  const dotDotDot = param.dotDotDotToken ? '...' : '';
  const opt = param.questionToken ? '?' : '';
  const typeText = param.type
    ? collapseWs(sourceText.slice(param.type.pos, param.type.end))
        .replace(/\breadonly\s+/g, '')
        .replace(/\s*\|\s*undefined\b/g, '')
    : 'unknown';
  const shortType = typeText.length > 42 ? `${typeText.slice(0, 39)}...` : typeText;
  return `${dotDotDot}${name}${opt}: ${shortType}`;
}

function extractInterfaceMembers(ts, sf, sourceText, ifaceName) {
  let target = null;
  ts.forEachChild(sf, (node) => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === ifaceName) {
      target = node;
    }
  });
  if (!target) return { methods: [], fields: [], subObjects: new Map() };

  const methods = [];
  const fields = [];
  const subObjects = new Map();

  for (const member of target.members) {
    if (ts.isMethodSignature(member) && member.name) {
      const mName = member.name.getText(sf);
      const params = member.parameters.map((p) => formatParam(ts, sourceText, p)).join(', ');
      const ret = member.type
        ? collapseWs(sourceText.slice(member.type.pos, member.type.end)).replace(/\breadonly\s+/g, '')
        : 'void';
      methods.push({ name: mName, sig: `${mName}(${params}): ${ret}` });
    } else if (ts.isPropertySignature(member) && member.name) {
      const pName = member.name.getText(sf);
      const opt = member.questionToken ? '?' : '';
      if (member.type && ts.isTypeLiteralNode(member.type)) {
        const subMethods = [];
        for (const sub of member.type.members) {
          if (ts.isMethodSignature(sub) && sub.name) {
            const sName = sub.name.getText(sf);
            const params = sub.parameters.map((p) => formatParam(ts, sourceText, p)).join(', ');
            const ret = sub.type
              ? collapseWs(sourceText.slice(sub.type.pos, sub.type.end)).replace(/\breadonly\s+/g, '')
              : 'void';
            subMethods.push(`${sName}(${params}): ${ret}`);
          } else if (ts.isPropertySignature(sub) && sub.name) {
            subMethods.push(sub.name.getText(sf));
          }
        }
        subObjects.set(pName, subMethods);
      } else {
        const rawType = member.type
          ? collapseWs(sourceText.slice(member.type.pos, member.type.end))
          : 'unknown';
        fields.push({ name: `${pName}${opt}`, type: rawType });
      }
    }
  }
  return { methods, fields, subObjects };
}

function extractValueExports(ts, sf) {
  const names = [];
  ts.forEachChild(sf, (node) => {
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.exportClause && ts.isNamedExports(node.exportClause)) {
      for (const spec of node.exportClause.elements) {
        names.push(spec.name.text);
      }
    } else if (
      (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) &&
      node.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) &&
      node.name
    ) {
      names.push(node.name.text);
    }
  });
  return [...new Set(names)].sort();
}

function compactMethodGroup(methods, maxLineChars = 115) {
  const lines = [];
  let cur = '';
  for (const sig of methods) {
    const piece = cur ? `${cur}; ${sig}` : sig;
    if (piece.length > maxLineChars && cur) {
      lines.push(cur);
      cur = sig;
    } else {
      cur = piece;
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

function extractCliReference(cliIndexText) {
  const usageLines = [];
  const helpMatch = /function\s+printHelp\s*\(\)\s*\{[\s\S]*?console\.log\(`([\s\S]*?)`\);/.exec(
    cliIndexText,
  );
  if (helpMatch) {
    const block = helpMatch[1];
    let inUsage = false;
    for (const line of block.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed === 'Usage:') {
        inUsage = true;
        continue;
      }
      if (trimmed === 'Options:') break;
      if (inUsage && trimmed.startsWith('gerry ')) {
        usageLines.push(trimmed);
      }
    }
  }

  const exports = [];
  const expMatch = /export\s*\{([\s\S]*?)\};/.exec(cliIndexText);
  if (expMatch) {
    for (const part of expMatch[1].split(',')) {
      const clean = part.trim();
      if (clean && !clean.startsWith('//')) exports.push(clean);
    }
  }
  return { usageLines, exports: exports.sort() };
}

export function generateApiCheatsheet(repoRoot) {
  const ts = loadTypeScript(repoRoot);
  const typesPath = resolve(repoRoot, 'packages/gameplay/src/types.ts');
  const indexPath = resolve(repoRoot, 'packages/gameplay/src/index.ts');
  const headlessPath = resolve(repoRoot, 'packages/gameplay/src/headless.ts');
  const cliIndexPath = resolve(repoRoot, 'packages/cli/src/index.mjs');

  const typesText = readFileSync(typesPath, 'utf8');
  const indexText = readFileSync(indexPath, 'utf8');
  const headlessText = readFileSync(headlessPath, 'utf8');
  const cliText = readFileSync(cliIndexPath, 'utf8');

  const typesSf = ts.createSourceFile(typesPath, typesText, ts.ScriptTarget.ES2022, true);
  const indexSf = ts.createSourceFile(indexPath, indexText, ts.ScriptTarget.ES2022, true);
  const headlessSf = ts.createSourceFile(headlessPath, headlessText, ts.ScriptTarget.ES2022, true);

  const pkgExports = extractValueExports(ts, indexSf);
  const headlessExports = extractValueExports(ts, headlessSf);
  const cliRef = extractCliReference(cliText);

  const world = extractInterfaceMembers(ts, typesSf, typesText, 'World');
  const audio = extractInterfaceMembers(ts, typesSf, typesText, 'Audio');
  const input = extractInterfaceMembers(ts, typesSf, typesText, 'Input');
  const camera = extractInterfaceMembers(ts, typesSf, typesText, 'Camera');
  const scene = extractInterfaceMembers(ts, typesSf, typesText, 'SceneFacade');
  const commands = extractInterfaceMembers(ts, typesSf, typesText, 'CommandsFacade');
  const ui = extractInterfaceMembers(ts, typesSf, typesText, 'UiFacade');
  const ai = extractInterfaceMembers(ts, typesSf, typesText, 'AiFacade');
  const gameHandle = extractInterfaceMembers(ts, typesSf, typesText, 'GameHandle');
  const headlessSession = extractInterfaceMembers(ts, typesSf, typesText, 'HeadlessGameSession');
  const spatialOracle = extractInterfaceMembers(ts, typesSf, typesText, 'SpatialOracle');

  const manifest = extractInterfaceMembers(ts, typesSf, typesText, 'GameManifest');
  const worldOpts = extractInterfaceMembers(ts, typesSf, typesText, 'WorldOptions');
  const shapeSpec = extractInterfaceMembers(ts, typesSf, typesText, 'ShapeSpec');
  const bodyDesc = extractInterfaceMembers(ts, typesSf, typesText, 'BodyDesc');
  const bodyCfg = extractInterfaceMembers(ts, typesSf, typesText, 'BodyConfigOptions');
  const createOpts = extractInterfaceMembers(ts, typesSf, typesText, 'CreateGameOptions');
  const headlessOpts = extractInterfaceMembers(ts, typesSf, typesText, 'HeadlessGameOptions');
  const sceneV1 = extractInterfaceMembers(ts, typesSf, typesText, 'GerrySceneV1');

  const formatFieldNames = (info) =>
    [...info.fields.map((f) => f.name), ...[...info.subObjects.keys()]].sort().join(', ');

  const lines = [
    '# Gerry Engine v0.5.0 API Cheatsheet',
    '',
    'Generated mechanically from `packages/gameplay/src/types.ts` and `packages/cli/src/index.mjs`. Do not edit by hand.',
    '',
    '## Package Entrypoints & Exports',
    '',
    `- \`@gerry-engine/gameplay\`: \`${pkgExports.join('`, `')}\``,
    `- \`@gerry-engine/gameplay/worker\`: \`hostGameWorker\``,
    `- \`@gerry-engine/gameplay/headless\`: \`${headlessExports.join('`, `')}\``,
    '- `@gerry-engine/runtime/{flags,bootstrap,inspector}`, `@gerry-engine/audio-host/{uploader,gate,worklet-entry}`',
    '',
    '## Manifest & Scene Descriptor Fields',
    '',
    `- \`GameManifest\`: ${formatFieldNames(manifest)}`,
    `- \`WorldOptions\`: ${formatFieldNames(worldOpts)}`,
    `- \`ShapeSpec\`: ${formatFieldNames(shapeSpec)}`,
    `- \`BodyDesc\`: ${formatFieldNames(bodyDesc)} *(note: \`scale\` is visual-only; does NOT scale collider \`dims\`)*`,
    `- \`BodyConfigOptions\`: ${formatFieldNames(bodyCfg)}`,
    `- \`CreateGameOptions\`: ${formatFieldNames(createOpts)}`,
    `- \`HeadlessGameOptions\`: ${formatFieldNames(headlessOpts)}`,
    `- \`GerrySceneV1\`: ${formatFieldNames(sceneV1)}`,
    '',
    '## `GameContext` (`setup(g)` & `g.behavior(name, { start, update, fixedUpdate, stop })`)',
    '',
    '```ts',
    '// world (addStaticBox in setup(); spawns/mutations inside behavior start/update/fixedUpdate)',
    ...compactMethodGroup(world.methods.map((m) => m.sig), 120),
    ...world.fields.map((f) => `readonly ${f.name}: ${f.type}`),
    '// audio',
    ...compactMethodGroup(audio.methods.map((m) => m.sig), 120),
    `builtin: { ${[...(audio.subObjects.get('builtin') ?? [])].join(', ')} }`,
    '// input & camera',
    ...compactMethodGroup(
      [
        ...input.methods.map((m) => `input.${m.sig}`),
        `input.builtin: { ${[...(input.subObjects.get('builtin') ?? [])].join(', ')} }`,
        ...camera.methods.map((m) => `camera.${m.sig}`),
        'camera.pose: { x,y,z, fx,fy,fz, qx,qy,qz,qw }',
      ],
      120,
    ),
    '// scene, commands, ui',
    ...compactMethodGroup(
      [
        ...scene.methods.map((m) => `scene.${m.sig}`),
        ...commands.methods.map((m) => `commands.${m.sig}`),
        ...ui.methods.map((m) => `ui.${m.sig}`),
        'ui.state[slotName]',
      ],
      120,
    ),
    '```',
    '',
    '## `g.ai` Subsystems',
    '',
    '```ts',
  ];

  for (const subName of [...ai.subObjects.keys()].sort()) {
    const methods = ai.subObjects.get(subName) ?? [];
    lines.push(`ai.${subName}: ${methods.join('; ')}`);
  }

  lines.push(
    '```',
    '',
    '## `GameHandle`, `HeadlessGameSession` & `SpatialOracle`',
    '',
    '```ts',
    '// GameHandle (Main Thread)',
    ...compactMethodGroup(gameHandle.methods.map((m) => m.sig), 120),
    '// HeadlessGameSession (@gerry-engine/gameplay/headless)',
    ...compactMethodGroup(headlessSession.methods.map((m) => m.sig), 120),
    '// SpatialOracle (session.oracle())',
    ...compactMethodGroup(spatialOracle.methods.map((m) => m.sig), 120),
    '```',
    '',
    '## `gerry` CLI (`packages/cli/src/index.mjs`)',
    '',
    '```powershell',
    ...cliRef.usageLines,
    '```',
    '',
    `- Programmatic API exports: \`${cliRef.exports.join('`, `')}\``,
  );

  return normalizeLf(lines.join('\n'));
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

function getPropertyStringText(ts, objLit, keyName) {
  for (const prop of objLit.properties) {
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.text === keyName) {
      return null;
    }
    if (!ts.isPropertyAssignment(prop)) continue;
    const name = ts.isIdentifier(prop.name) || ts.isStringLiteral(prop.name) ? prop.name.text : '';
    if (name !== keyName) continue;
    return exprToReadableText(ts, prop.initializer);
  }
  return null;
}

function extractDeclaredDiagnosticCodes(ts, diagnosticsPath) {
  const text = readFileSync(diagnosticsPath, 'utf8');
  const sf = ts.createSourceFile(diagnosticsPath, text, ts.ScriptTarget.ES2022, true);
  const codes = [];
  ts.forEachChild(sf, (node) => {
    if (ts.isTypeAliasDeclaration(node) && node.name.text === 'GerryDiagnosticCode') {
      if (ts.isUnionTypeNode(node.type)) {
        for (const t of node.type.types) {
          if (ts.isLiteralTypeNode(t) && ts.isStringLiteral(t.literal)) {
            codes.push(t.literal.text);
          }
        }
      }
    }
  });
  return codes.sort();
}

function extractGameplayDiagnostics(ts, repoRoot) {
  const srcDir = resolve(repoRoot, 'packages/gameplay/src');
  const declared = extractDeclaredDiagnosticCodes(ts, resolve(srcDir, 'diagnostics.ts'));
  const byCode = new Map();

  const files = readdirSync(srcDir)
    .filter((f) => f.endsWith('.ts'))
    .sort();
  for (const file of files) {
    const abs = resolve(srcDir, file);
    const text = readFileSync(abs, 'utf8');
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.ES2022, true);
    const rel = `packages/gameplay/src/${file}`;

    const pushItem = (code, severity, phase, message, fix) => {
      if (!byCode.has(code)) {
        byCode.set(code, []);
      }
      byCode.get(code).push({ code, severity, phase, message, fix, file: rel });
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
        const msg = exprToReadableText(ts, node.arguments[0]);
        const fix = exprToReadableText(ts, node.arguments[1]);
        pushItem('GE_E007', 'error', 'scene', msg, fix);
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
  }

  for (const code of declared) {
    if (!byCode.has(code)) {
      throw new Error(`Declared GerryDiagnosticCode '${code}' has no diagnostic emitter in packages/gameplay/src/*.ts`);
    }
  }

  return { declared, byCode };
}

const CLI_FIX_BY_EXACT_CODE = Object.freeze({
  GE_CLI_ARGS: 'Check CLI flag syntax (`gerry --help`) and pass non-empty values without leading `-`.',
  GE_CLI_ERROR: 'Inspect stderr/message, verify `gerry.lock.json` and file paths, then retry.',
  GE_WASM_INTEGRITY: 'Re-fetch verified Wasm binaries via `gerry wasm fetch` (never bypass SHA-256 mismatch).',
  GE_WASM_OFFLINE: 'Connect once and run `gerry wasm ensure`, or set `GERRY_WASM_MIRROR` / `GERRY_WASM_DIR`.',
  GE_COOK_SUBCOMMAND: 'Use a valid target: `gerry cook <scene|bundle|collision|vat|mesh> ...`.',
  GE_COOK_ARGS: 'Pass `<input> <output>` (plus `--clips` for `vat`) with supported flags only.',
  GE_COOK_SCENE_ERROR: 'Fix reported `/path` errors in `*.gscene.json` and rerun `gerry cook scene --strict --json`.',
  GE_COOK_BUNDLE_ERROR: 'Ensure all referenced scene assets exist under `--root` and rerun `gerry cook bundle`.',
  GE_COOK_SPAWN_ERROR: 'Verify `tools/asset-cooker/cli.mjs` or `packages/cli/cooker/cli.mjs` exists (`--sync-cooker-only`).',
  GE_INSPECT_ERROR: 'Pass a single valid `.gscene.json`, `.gscnb`, `.glb`, or `.gcol` file inside `--root`.',
  GE_INSPECT_GLB_BOUNDS: 'Ensure every mesh primitive in the GLB has finite `POSITION` accessor min/max bounds.',
  GE_INSPECT_UNCOVERED_MESH: 'Bake into `.gcol`, add to `excludeNodes`/`dynamicNodes`, or mark chunk `collision: "visual-only"`.',
  GE_INSPECT_ENTITY_SCALE_COLLIDER: 'Size `ShapeSpec.dims` for `scale: 1` or bake mesh at unit scale (collider does not scale).',
  GE_INSPECT_ENTITY_GCOL_OVERLAP: 'Move entity spawn outside solid `.gcol` geometry or set `collision: "none"`.',
  GE_INSPECT_GHOST_COLLIDER: 'Remove stale `.gcol` box or mark sensor/door `startDisabled`; align visual chunk.',
  GE_INSPECT_STATIC_OVERLAP: 'Separate overlapping `.gcol` boxes or static entities beyond `0.05 m` / `10%` volume.',
  GE_SIM_CHECKPOINT_MISMATCH: 'Re-record trace with matching ABI/seed/deterministic Wasm (`--assert-determinism`) or fix nondeterministic logic.',
  GE_SIM_NONDETERMINISTIC: 'Remove `Math.random()` / `Date.now()` / unordered iteration and rerun with `--deterministic`.',
  GE_SIM_SPATIAL: 'Fix reported `SpatialOracle` finding (`spawn_in_solid`, `spawn_in_void`, `nav_disconnected`, `penetration`, `raycast_self_hit`).',
  GE_SIM_ERROR: 'Check `<entry.ts|mjs>` uses erasable TS syntax and exports `default`, `game`, or `createGame`.',
  GE_INFO: 'Informational diagnostic fallback.',
});

function inferCliFix(code, hint) {
  if (hint) return hint;
  if (CLI_FIX_BY_EXACT_CODE[code]) return CLI_FIX_BY_EXACT_CODE[code];
  if (code.startsWith('GE_DOCTOR_')) {
    return 'Resolve failed check in `gerry doctor --json` (Node version, `_headers`, `gerry wasm ensure`, `<= 160 KiB` bundle, zero eager `three`).';
  }
  if (code.startsWith('GE_SCHEMA_')) {
    return 'Conform JSON at reported pointer to `packages/cli/schemas/gerry-*.v1.schema.json`.';
  }
  if (code.startsWith('GE_REF_') || code === 'GE_ROOT_TRAVERSAL' || code === 'GE_MISSING_FILE' || code === 'GE_NOT_A_FILE') {
    return 'Use a relative POSIX path to an existing regular file strictly inside `--root`.';
  }
  if (code.startsWith('GE_VAT_')) {
    return 'Re-cook VAT asset via `gerry cook vat` and verify `schema: "gerry.vat/1"` and referenced `.mesh.glb`/`.ktx2`.';
  }
  if (code === 'GE_COLLISION_MODE') {
    return 'Set `collision` to `"solid"`, `"visual-only"`, or `"none"`.';
  }
  if (code === 'GE_STATIC_CHUNK_TYPE') {
    return 'Provide a valid object `{ url, ... }` in `staticChunks[]`.';
  }
  if (code.startsWith('GE_SCENE_')) {
    return 'Fix referenced field/cross-reference in `.gscene.json` (ensure parent-before-child order, valid asset/shape/sound/entity IDs).';
  }
  return 'Inspect diagnostic `path` and `message`, fix input manifest, and re-run CLI `--strict --json`.';
}

function extractCliDiagnostics(ts, repoRoot) {
  const cliSrcDir = resolve(repoRoot, 'packages/cli/src');
  const files = readdirSync(cliSrcDir)
    .filter((f) => f.endsWith('.mjs'))
    .sort();
  const byCode = new Map();

  const pushEntry = (code, severity, file, trigger, hint) => {
    if (!byCode.has(code)) {
      byCode.set(code, {
        code,
        severities: new Set(),
        files: new Set(),
        triggers: new Set(),
        hints: new Set(),
      });
    }
    const item = byCode.get(code);
    if (severity) item.severities.add(severity);
    item.files.add(`packages/cli/src/${file}`);
    if (trigger) item.triggers.add(collapseWs(trigger));
    if (hint) item.hints.add(collapseWs(hint));
  };

  for (const file of files) {
    const abs = resolve(cliSrcDir, file);
    const text = readFileSync(abs, 'utf8');
    const sf = ts.createSourceFile(abs, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.JS);

    const visit = (node) => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'pushDiag' && node.arguments.length >= 4) {
        const sev = exprToReadableText(ts, node.arguments[0]);
        const code = exprToReadableText(ts, node.arguments[1]);
        const msg = exprToReadableText(ts, node.arguments[3]);
        const hint = node.arguments.length >= 5 ? exprToReadableText(ts, node.arguments[4]) : '';
        if (/^GE_[A-Z0-9_]+$/.test(code)) {
          pushEntry(code, sev === 'error' || sev === 'warn' || sev === 'info' ? sev : 'error', file, msg, hint);
        }
      } else if (ts.isObjectLiteralExpression(node)) {
        const codeProp = getPropertyStringText(ts, node, 'code');
        if (codeProp && /^GE_[A-Z0-9_]+$/.test(codeProp)) {
          const sevRaw = getPropertyStringText(ts, node, 'severity') ?? 'error';
          const sev = sevRaw === 'error' || sevRaw === 'warn' || sevRaw === 'info' ? sevRaw : 'error|warn';
          const msg = getPropertyStringText(ts, node, 'message') ?? '';
          const hint = getPropertyStringText(ts, node, 'hint') ?? '';
          pushEntry(codeProp, sev, file, msg, hint);
        } else if (codeProp && codeProp.includes('GE_')) {
          const litCodes = codeProp.match(/GE_[A-Z0-9_]+/g) ?? [];
          const msg = getPropertyStringText(ts, node, 'message') ?? '';
          for (const lc of litCodes) {
            pushEntry(lc, 'error|warn', file, msg, '');
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);

    if (file === 'index.mjs' && text.includes('GE_DOCTOR_')) {
      pushEntry(
        'GE_DOCTOR_<CHECK>',
        'error|warn',
        file,
        '`gerry doctor` check failure/warning (`NODE_VERSION`, `HEADERS_FILE`, `LIVE_HEADERS`, `BUNDLE_ENTRY_SIZE`, `BUNDLE_NO_THREE`, `LOCK_FILE`, `LOCK_PARITY`, `WASM_CACHE`, `ABI_VERSION`)',
        '',
      );
    }
  }

  return byCode;
}

export function generateErrorsDoc(repoRoot) {
  const ts = loadTypeScript(repoRoot);
  const gameplay = extractGameplayDiagnostics(ts, repoRoot);
  const cliByCode = extractCliDiagnostics(ts, repoRoot);

  const lines = [
    '# Gerry Engine Diagnostic & Error Reference',
    '',
    'Generated mechanically from `packages/gameplay/src/` and `packages/cli/src/`. Do not edit by hand.',
    '',
    '## Gameplay SDK Diagnostics (`GE_E001..GE_E012`)',
    '',
    '| Code | Severity | Phase / Source | Trigger | Fix |',
    '| :--- | :--- | :--- | :--- | :--- |',
  ];

  const sanitizeCell = (s) => collapseWs(String(s)).replace(/\|/g, '\\|');

  for (const code of gameplay.declared) {
    const entries = gameplay.byCode.get(code) ?? [];
    const severities = [...new Set(entries.map((e) => e.severity))].sort().join('/');
    const sources = [...new Set(entries.map((e) => `${e.phase} (\`${e.file}\`)`))].sort().join(', ');
    const triggers = [...new Set(entries.map((e) => e.message))].sort().join(' / ');
    const fixes = [...new Set(entries.map((e) => e.fix))].sort().join(' / ');
    lines.push(
      `| \`${code}\` | ${severities} | ${sources} | ${sanitizeCell(triggers)} | ${sanitizeCell(fixes)} |`,
    );
  }

  lines.push(
    '',
    '## CLI, Schema, Inspect & Sim Diagnostics (`packages/cli/src/`)',
    '',
    '| Code | Severity | Source | Trigger | Fix |',
    '| :--- | :--- | :--- | :--- | :--- |',
  );

  for (const code of [...cliByCode.keys()].sort()) {
    const item = cliByCode.get(code);
    const sev = [...item.severities].sort().join('/') || 'error';
    const src = [...item.files].sort().map((f) => `\`${f}\``).join(', ');
    const trigger =
      item.triggers.size > 0 ? [...item.triggers].sort().join(' / ') : `Emitted by ${src}`;
    const hint = [...item.hints].sort().join(' / ');
    const fix = inferCliFix(code, hint);
    lines.push(
      `| \`${code}\` | ${sev} | ${src} | ${sanitizeCell(trigger)} | ${sanitizeCell(fix)} |`,
    );
  }

  return normalizeLf(lines.join('\n'));
}

export function checkHygiene(repoRoot, generatedMap) {
  const errors = [];

  for (const [relPath, maxLines] of Object.entries(CONTEXT_LIMITS)) {
    const absPath = resolve(repoRoot, relPath);
    if (!existsSync(absPath)) {
      errors.push(`Missing required agent context file '${relPath}'.`);
      continue;
    }
    const raw = readFileSync(absPath, 'utf8');
    if (raw.includes('\r\n')) {
      errors.push(`'${relPath}' contains CRLF line endings (expected LF-only).`);
    }
    const lineCount = countLines(raw);
    if (lineCount > maxLines) {
      errors.push(`'${relPath}' has ${lineCount} lines, exceeding hard ceiling of ${maxLines} lines.`);
    }
    for (const pat of TIMESTAMP_PATTERNS) {
      if (pat.test(raw)) {
        errors.push(`'${relPath}' contains forbidden timestamp pattern ${pat}.`);
      }
    }
    if (WIN_PATH_PATTERN.test(raw)) {
      errors.push(`'${relPath}' contains Windows backslash path separator (use POSIX '/').`);
    }
  }

  for (const [relPath, expectedContent] of generatedMap.entries()) {
    const absPath = resolve(repoRoot, relPath);
    if (!existsSync(absPath)) {
      errors.push(`Missing generated context file '${relPath}'. Run 'node scripts/gen-agent-context.mjs --write'.`);
      continue;
    }
    const actual = readFileSync(absPath, 'utf8');
    if (actual.includes('\r\n')) {
      errors.push(`'${relPath}' contains CRLF line endings (expected LF-only).`);
    }
    if (actual !== expectedContent) {
      errors.push(`Drifted generated file '${relPath}'. Run 'node scripts/gen-agent-context.mjs --write'.`);
    }
    for (const pat of TIMESTAMP_PATTERNS) {
      if (pat.test(actual)) {
        errors.push(`'${relPath}' contains forbidden timestamp pattern ${pat}.`);
      }
    }
    if (WIN_PATH_PATTERN.test(actual)) {
      errors.push(`'${relPath}' contains Windows backslash path separator (use POSIX '/').`);
    }
  }

  return errors;
}

export function runGenAgentContext({ repoRoot = DEFAULT_REPO_ROOT, check = false } = {}) {
  const resolvedRoot = resolve(repoRoot);
  const rootLlmsPath = resolve(resolvedRoot, 'llms.txt');
  if (!existsSync(rootLlmsPath)) {
    throw new Error(`Missing root 'llms.txt' at '${rootLlmsPath}'.`);
  }
  const llmsNormalized = normalizeLf(readFileSync(rootLlmsPath, 'utf8'));
  const cheatsheet = generateApiCheatsheet(resolvedRoot);
  const errorsDoc = generateErrorsDoc(resolvedRoot);

  const generatedMap = new Map([
    ['docs/agent/api-cheatsheet.md', cheatsheet],
    ['docs/agent/errors.md', errorsDoc],
    ['packages/gameplay/llms.txt', llmsNormalized],
    ['packages/cli/llms.txt', llmsNormalized],
  ]);

  const written = [];
  if (!check) {
    if (readFileSync(rootLlmsPath, 'utf8') !== llmsNormalized) {
      writeFileSync(rootLlmsPath, llmsNormalized, 'utf8');
      written.push('llms.txt');
    }
    for (const [relPath, content] of generatedMap.entries()) {
      const absPath = resolve(resolvedRoot, relPath);
      mkdirSync(dirname(absPath), { recursive: true });
      const prev = existsSync(absPath) ? readFileSync(absPath, 'utf8') : null;
      if (prev !== content) {
        writeFileSync(absPath, content, 'utf8');
        written.push(relPath);
      }
    }
  }

  const errors = checkHygiene(resolvedRoot, generatedMap);
  const lineCounts = {};
  for (const relPath of [...Object.keys(CONTEXT_LIMITS), 'docs/agent/errors.md']) {
    const absPath = resolve(resolvedRoot, relPath);
    lineCounts[relPath] = existsSync(absPath) ? countLines(readFileSync(absPath, 'utf8')) : 0;
  }

  return {
    ok: errors.length === 0,
    check,
    written,
    errors,
    lineCounts,
    files: [...generatedMap.keys()],
  };
}

function parseArgs(argv) {
  let check = true;
  let explicitMode = false;
  let root = DEFAULT_REPO_ROOT;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--write') {
      check = false;
      explicitMode = true;
    } else if (arg === '--check') {
      check = true;
      explicitMode = true;
    } else if (arg === '--root' || arg.startsWith('--root=')) {
      const val = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!val) throw new Error('Missing value for --root');
      root = resolve(val);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/gen-agent-context.mjs [--write | --check] [--root <dir>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown flag '${arg}'.`);
    }
  }
  return { check, explicitMode, root };
}

const isMain =
  Boolean(process.argv[1]) &&
  (process.platform === 'win32'
    ? resolve(process.argv[1]).toLowerCase() === resolve(__filename).toLowerCase()
    : resolve(process.argv[1]) === resolve(__filename));

if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const res = runGenAgentContext({ repoRoot: opts.root, check: opts.check });
    if (!res.ok) {
      for (const err of res.errors) {
        console.error(`[gen-agent-context] FAIL: ${err}`);
      }
      process.exit(1);
    }
    if (opts.check) {
      console.log(
        `[gen-agent-context] OK: line budgets & parity verified (${JSON.stringify(res.lineCounts)}).`,
      );
    } else {
      console.log(
        `[gen-agent-context] Generated & verified (${res.written.length} updated): ${res.files.join(', ')} (${JSON.stringify(res.lineCounts)}).`,
      );
    }
  } catch (err) {
    console.error(`[gen-agent-context] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
