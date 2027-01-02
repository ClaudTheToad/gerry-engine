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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildErrorGraph,
  ERROR_GRAPH_REL_PATH,
  runGenErrorGraph,
} from './gen-error-graph.mjs';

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
  const vfx = extractInterfaceMembers(ts, typesSf, typesText, 'VfxFacade');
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
  const sceneEnv = extractInterfaceMembers(ts, typesSf, typesText, 'SceneEnvironmentSpec');
  const shapeMat = extractInterfaceMembers(ts, typesSf, typesText, 'ShapeMaterialSpec');
  const staticChunk = extractInterfaceMembers(ts, typesSf, typesText, 'SceneStaticChunkSpec');

  const formatFieldNames = (info) =>
    [...info.fields.map((f) => f.name), ...[...info.subObjects.keys()]].sort().join(', ');

  const lines = [
    '# Gerry Engine v0.6.6 API Cheatsheet',
    '',
    'Generated mechanically from `packages/gameplay/src/types.ts` and `packages/cli/src/index.mjs`. Do not edit by hand.',
    '',
    '## Package Entrypoints & Exports',
    '',
    `- \`@gerry-engine/gameplay\`: \`${pkgExports.join('`, `')}\``,
    `- \`@gerry-engine/gameplay/worker\`: \`hostGameWorker\``,
    `- \`@gerry-engine/gameplay/headless\`: \`${headlessExports.join('`, `')}\``,
    '- `@gerry-engine/runtime/{flags,bootstrap,inspector,look,bugreport,errors}`, `@gerry-engine/renderer-webgpu/look`, `@gerry-engine/ui-layer/{loading-curtain,error-banner}`, `@gerry-engine/audio-host/{host,uploader,gate,worklet-entry}`',
    '',
    '## Manifest & Scene Descriptor Fields',
    '',
    `- \`GameManifest\`: ${formatFieldNames(manifest)}`,
    `- \`WorldOptions\`: ${formatFieldNames(worldOpts)}`,
    `- \`ShapeSpec\`: ${formatFieldNames(shapeSpec)}`,
    `- \`ShapeMaterialSpec\`: ${formatFieldNames(shapeMat)} (\`materialPreset\`, \`antiTiling\`, \`specularAa\`)`,
    `- \`BodyDesc\`: ${formatFieldNames(bodyDesc)} *(note: \`scale\` is visual-only; does NOT scale collider \`dims\`)*`,
    `- \`BodyConfigOptions\`: ${formatFieldNames(bodyCfg)}`,
    `- \`CreateGameOptions\`: ${formatFieldNames(createOpts)}`,
    `- \`HeadlessGameOptions\`: ${formatFieldNames(headlessOpts)}`,
    `- \`GerrySceneV1\`: ${formatFieldNames(sceneV1)}`,
    `- \`SceneEnvironmentSpec\`: ${formatFieldNames(sceneEnv)} (\`LookPresetName\`: \`foundry-breach | golden-hour | alpine-daylight | overcast-noir | neon-cyber | studio-clean\`)`,
    `- \`SceneStaticChunkSpec\`: ${formatFieldNames(staticChunk)}`,
    '- `PolishConfig` (`polish?`): enabled?, governorMode? (`off|auto-mobile-only|auto-all`), governor?, targetFps?, isMobile?, vfxPrewarm?, declaredVfxCount?, declaredCohorts?, warmupBudgetMs?, subpixelCull?, subpixelMinPx?, perEntityLod?, hysteresisRatio?, minDwellFrames?, lockCull?, maxInFlightUploads?',
    '- `LoadingScreenOptions` / `BootProgressInfo` (`loadingScreen?`, `onBootProgress?`): enabled?, title?, label?; `{ phase, phaseCode, progressBps, label?, curtainDropped? }`',
    '- `EngineRuntimeMetrics` (`getMetrics()` / `requestMetrics()`): `frameP50Ms`, `frameP95Ms`, `frameP99Ms`, `frameMaxMs`, `gpuP95Ms`, `hitchCount`, `directDrawCalls`, `indirectDrawCalls`, `totalDrawCalls`, `ttffMs`, `ttiMs`, `warmupMs`, `compileDrawMiss`, `polishGovernorTier`, `polishRenderScale`, `polishLodBias`, `polishVfxBudgetScale`, `polishBoundClassification`, `polishVramUsedKiB`, `polishVramBudgetKiB`, `polishEvictions`, `polishSubpixelCulled`',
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
    '// scene, vfx, commands, ui',
    ...compactMethodGroup(
      [
        ...scene.methods.map((m) => `scene.${m.sig}`),
        ...vfx.methods.map((m) => `vfx.${m.sig}`),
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

function formatSourceCell(sourceStr) {
  return String(sourceStr)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => `\`${s}\``)
    .join(', ');
}

export function formatErrorsDocFromGraph(graph) {
  const sanitizeCell = (s) =>
    collapseWs(String(s)).replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
  const formatFixCell = (node) => {
    const steps = Array.isArray(node.fixRecipe) ? node.fixRecipe.join(' ') : String(node.fixRecipe ?? '');
    return node.verifyCmd ? `${steps} (verify: \`${node.verifyCmd}\`)` : steps;
  };
  const renderSection = (title, nodes) => {
    const sectionLines = [
      '',
      `## ${title}`,
      '',
      '| Code | Severity | Phase / Source | Canonical Cause | Fix |',
      '| :--- | :--- | :--- | :--- | :--- |',
    ];
    for (const node of nodes) {
      const phaseSrc = `${node.phase} (${formatSourceCell(node.source)})`;
      sectionLines.push(
        `| \`${node.code}\` | ${node.severity} | ${sanitizeCell(phaseSrc)} | ${sanitizeCell(node.canonicalCause)} | ${sanitizeCell(formatFixCell(node))} |`,
      );
    }
    return sectionLines;
  };

  const byDomain = new Map();
  for (const node of graph.nodes) {
    if (!byDomain.has(node.domain)) byDomain.set(node.domain, []);
    byDomain.get(node.domain).push(node);
  }

  const lines = [
    '# Gerry Engine Diagnostic & Error Reference',
    '',
    'Generated mechanically from `packages/gameplay/src/`, `packages/cli/src/`, and `scripts/gen-error-graph.mjs` (`packages/cli/schemas/gerry-error-graph.v1.json`). Do not edit by hand.',
    ...renderSection('Gameplay SDK Diagnostics (`GE_E001..GE_E012`)', byDomain.get('gameplay') ?? []),
    ...renderSection(
      'CLI, Scene, Schema, Inspect, Cook, Doctor & Sim Diagnostics',
      byDomain.get('cli') ?? [],
    ),
    ...renderSection('SpatialOracle Categories (`GE_ORACLE_*`)', byDomain.get('spatial-oracle') ?? []),
    ...renderSection('Runtime, Wasm, WebGPU & Audio Faults', byDomain.get('runtime-wasm') ?? []),
    ...renderSection('Preflight, Eval & Environment Diagnostics', [
      ...(byDomain.get('preflight-eval') ?? []),
      ...(byDomain.get('environment') ?? []),
    ].sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0))),
  ];

  return normalizeLf(lines.join('\n'));
}

export function generateErrorsDoc(repoRoot) {
  const { graph } = buildErrorGraph(repoRoot);
  return formatErrorsDocFromGraph(graph);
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
  const errorGraphRes = runGenErrorGraph({ repoRoot: resolvedRoot, check });
  const errorsDoc = formatErrorsDocFromGraph(errorGraphRes.graph);

  const generatedMap = new Map([
    ['docs/agent/api-cheatsheet.md', cheatsheet],
    ['docs/agent/errors.md', errorsDoc],
    ['packages/gameplay/llms.txt', llmsNormalized],
    ['packages/cli/llms.txt', llmsNormalized],
  ]);

  const written = [...errorGraphRes.written];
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

  const errors = [...checkHygiene(resolvedRoot, generatedMap), ...errorGraphRes.errors];
  const lineCounts = {};
  for (const relPath of [...Object.keys(CONTEXT_LIMITS), 'docs/agent/errors.md', ERROR_GRAPH_REL_PATH]) {
    const absPath = resolve(resolvedRoot, relPath);
    lineCounts[relPath] = existsSync(absPath) ? countLines(readFileSync(absPath, 'utf8')) : 0;
  }

  return {
    ok: errors.length === 0,
    check,
    written: written.sort(),
    errors,
    lineCounts,
    errorGraphNodeCount: errorGraphRes.nodeCount,
    files: [...generatedMap.keys(), ERROR_GRAPH_REL_PATH],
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
