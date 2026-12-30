import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { findProjectRoot } from './fs-utils.mjs';
import {
  getCliResourceCandidates,
  loadSchema,
  resolveCanonicalPath,
  resolveEnvCliRoot,
} from './scene-validator.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

const HOLDOUT_PATH_RE = /(?:^|\/)scripts\/eval\/holdout(?:\/|$)/i;
const SKIP_DIR_NAMES = new Set([
  '.git',
  '.pnpm-store',
  '.venv',
  'node_modules',
  'dist',
  'target',
  'build',
  'coverage',
  'playwright-report',
  'test-results',
  'holdout',
]);

const PHASE_PRECEDENCE = new Map([
  ['ref', 0],
  ['schema', 0],
  ['boot', 1],
  ['setup', 1],
  ['scene', 1],
  ['lock', 2],
  ['wasm', 2],
  ['cook', 2],
  ['inspect', 3],
  ['init', 3],
  ['world', 4],
  ['commands', 4],
  ['audio', 4],
  ['ai', 4],
  ['sim', 5],
  ['runtime', 5],
  ['doctor', 6],
  ['preflight', 6],
  ['cli', 7],
]);

const GENERIC_WRAPPER_CODES = new Set([
  'GE_CLI_ERROR',
  'GE_CLI_ARGS',
  'GE_SIM_ERROR',
  'GE_COOK_SCENE_ERROR',
  'GE_COOK_BUNDLE_ERROR',
  'GE_COOK_ERROR',
  'GE_INSPECT_ERROR',
  'GE_E010',
]);

const SEVERITY_RANK = { error: 0, warn: 1, info: 2 };

function isHoldoutPath(relPosix) {
  return HOLDOUT_PATH_RE.test(String(relPosix).replace(/\\/g, '/'));
}

function resolveLibraryCliBridge(env = process.env) {
  const explicitCli = env?.GERRY_TECH_LIBRARY_CLI;
  if (typeof explicitCli === 'string' && explicitCli.trim().length > 0) {
    const absCli = resolve(explicitCli.trim());
    if (existsSync(absCli) && statSync(absCli).isFile()) {
      return { kind: 'cli', cliPath: absCli };
    }
  }
  const libDir = env?.AGENT_LIBRARY_DIR;
  if (typeof libDir === 'string' && libDir.trim().length > 0) {
    const absDir = resolve(libDir.trim());
    const scriptPath = resolve(absDir, 'scripts/library_cli.py');
    if (existsSync(scriptPath) && statSync(scriptPath).isFile()) {
      const pyCandidates = [
        resolve(absDir, '.venv/Scripts/python.exe'),
        resolve(absDir, '.venv/bin/python'),
        'python3',
        'python',
      ];
      const pyBin = pyCandidates.find((p) => !p.includes('/') && !p.includes('\\') ? true : existsSync(p)) ?? 'python';
      return { kind: 'python', pythonBin: pyBin, scriptPath };
    }
  }
  return null;
}

/**
 * Env-var gated optional bridge to an external local technical library CLI
 * (`GERRY_TECH_LIBRARY_CLI` or `AGENT_LIBRARY_DIR`). Never uses hardcoded local paths.
 */
export function queryDeepTheoryBridge(query, options = {}) {
  const bridge = resolveLibraryCliBridge(options.env ?? process.env);
  if (!bridge) {
    return {
      available: false,
      reason: 'No local tech library configured',
    };
  }
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 5;
  const spawn = options.spawnSync ?? spawnSync;
  const cmd = bridge.kind === 'cli' ? bridge.cliPath : bridge.pythonBin;
  const args =
    bridge.kind === 'cli'
      ? ['search', String(query), '--limit', String(limit), '--json']
      : [bridge.scriptPath, 'search', String(query), '--limit', String(limit), '--json'];

  const proc = spawn(cmd, args, {
    encoding: 'utf8',
    shell: false,
    stdio: 'pipe',
    timeout: options.timeoutMs ?? 10_000,
  });
  if (proc?.error || proc?.status !== 0) {
    return {
      available: false,
      reason: proc?.error?.message ?? `Library CLI exited with status ${String(proc?.status ?? 1)}`,
    };
  }
  try {
    const parsed = JSON.parse(String(proc.stdout ?? '{}'));
    return {
      available: true,
      results: parsed,
    };
  } catch {
    return {
      available: false,
      reason: 'Local tech library returned invalid JSON.',
    };
  }
}

function unescapeJsonPointerSegment(seg) {
  return seg.replace(/~1/g, '/').replace(/~0/g, '~');
}

function collectLocalSchemaRefs(node, rootSchema, acc = {}, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 4) return acc;
  if (Array.isArray(node)) {
    for (const item of node) {
      collectLocalSchemaRefs(item, rootSchema, acc, depth + 1);
    }
    return acc;
  }
  if (typeof node.$ref === 'string' && node.$ref.startsWith('#/$defs/')) {
    const defName = unescapeJsonPointerSegment(node.$ref.slice('#/$defs/'.length).split('/')[0] ?? '');
    if (defName && !Object.prototype.hasOwnProperty.call(acc, defName) && rootSchema?.$defs?.[defName]) {
      acc[defName] = rootSchema.$defs[defName];
      collectLocalSchemaRefs(rootSchema.$defs[defName], rootSchema, acc, depth + 1);
    }
  }
  for (const [k, v] of Object.entries(node)) {
    if (k !== '$ref' && v && typeof v === 'object') {
      collectLocalSchemaRefs(v, rootSchema, acc, depth + 1);
    }
  }
  return acc;
}

/**
 * Slices a JSON Pointer from a Gerry JSON Schema (e.g. `gerry-scene.v1.schema.json#/$defs/SceneEntitySpec`).
 */
export function querySchemaPointer(pointerOrRef, options = {}) {
  if (typeof pointerOrRef !== 'string' || pointerOrRef.trim().length === 0) {
    throw new Error('Missing schema pointer or reference.');
  }
  const cwd = resolve(options.cwd ?? process.cwd());
  const rootDir = resolveCanonicalPath(
    options.root ? resolve(cwd, options.root) : findProjectRoot(cwd),
  );

  let schemaName = options.schema ?? 'gerry-scene.v1.schema.json';
  let pointer = pointerOrRef.trim();

  const hashIdx = pointer.indexOf('#');
  if (hashIdx >= 0) {
    const filePart = pointer.slice(0, hashIdx).trim();
    pointer = pointer.slice(hashIdx + 1).trim();
    if (filePart.length > 0) {
      schemaName = filePart;
    }
  } else if (pointer.endsWith('.json') && !pointer.startsWith('/')) {
    schemaName = pointer;
    pointer = '';
  }

  if (schemaName.includes('..') || schemaName.includes('/') || schemaName.includes('\\')) {
    throw new Error(`Invalid schema filename '${schemaName}': expected bundled schema name.`);
  }
  if (!schemaName.endsWith('.json')) {
    schemaName = schemaName.endsWith('.v1') ? `${schemaName}.schema.json` : `${schemaName}.v1.schema.json`;
  }

  const schemaObj = loadSchema(schemaName, {
    rootDir,
    cwd: options.cwd,
    env: options.env,
  });

  const normalizedPointer =
    pointer === '' || pointer === '/' ? '' : pointer.startsWith('/') ? pointer : `/${pointer}`;
  const segments = normalizedPointer
    ? normalizedPointer.slice(1).split('/').map(unescapeJsonPointerSegment)
    : [];

  let current = schemaObj;
  for (const seg of segments) {
    if (current && typeof current === 'object' && Object.prototype.hasOwnProperty.call(current, seg)) {
      current = current[seg];
    } else {
      const availableKeys =
        current && typeof current === 'object' ? Object.keys(current).sort().slice(0, 40) : [];
      return {
        ok: false,
        found: false,
        schema: schemaName,
        pointer: normalizedPointer || '/',
        value: null,
        availableKeys,
        error: `JSON Pointer '${normalizedPointer || '/'}' not found in '${schemaName}'.`,
      };
    }
  }

  const referencedDefs =
    options.resolveRefs === false ? {} : collectLocalSchemaRefs(current, schemaObj);

  return {
    ok: true,
    found: true,
    schema: schemaName,
    pointer: normalizedPointer || '/',
    value: current,
    ...(Object.keys(referencedDefs).length > 0 ? { $defs: referencedDefs } : {}),
  };
}

function parseErrorsMarkdownFallback(mdText) {
  const nodes = [];
  for (const rawLine of mdText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('| `GE_')) continue;
    const cols = line
      .split('|')
      .slice(1, -1)
      .map((c) => c.trim().replace(/^`|`$/g, ''));
    if (cols.length < 5) continue;
    const [code, severity, phaseOrSource, trigger, fix] = cols;
    const domain = code.startsWith('GE_E')
      ? 'gameplay'
      : code.startsWith('GE_SCENE_') || code.startsWith('GE_SCHEMA_')
        ? 'scene'
        : code.startsWith('GE_INSPECT_')
          ? 'inspect'
          : code.startsWith('GE_SIM_')
            ? 'sim'
            : code.startsWith('GE_COOK_')
              ? 'cook'
              : code.startsWith('GE_WASM_')
                ? 'wasm'
                : 'cli';
    nodes.push({
      schema: 'gerry.error-node/1',
      code,
      domain,
      severity: severity || 'error',
      phase: phaseOrSource || domain,
      source: phaseOrSource || 'docs/agent/errors.md',
      invariantViolated: trigger || '',
      canonicalCause: trigger || '',
      minimalRepro: '',
      fixRecipe: fix || '',
      verifyCmd: 'gerry doctor --json',
      relatedCodes: [],
      schemaPointers: [],
    });
  }
  return {
    schemaVersion: 1,
    schema: 'gerry.error-graph/1',
    source: 'errors-md-fallback',
    nodes: nodes.sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0)),
  };
}

function loadErrorGraph(rootDir, options = {}) {
  const candidates = getCliResourceCandidates('schemas', 'gerry-error-graph.v1.json', {
    rootDir,
    cwd: options.cwd,
    env: options.env,
  });
  for (const p of candidates) {
    if (existsSync(p) && statSync(p).isFile()) {
      const parsed = JSON.parse(readFileSync(p, 'utf8'));
      if (parsed && Array.isArray(parsed.nodes)) {
        return { source: 'error-graph', nodes: parsed.nodes };
      }
    }
  }
  const mdCandidates = getCliResourceCandidates('docs-agent', 'errors.md', {
    rootDir,
    cwd: options.cwd,
    env: options.env,
  });
  for (const p of mdCandidates) {
    if (existsSync(p) && statSync(p).isFile()) {
      const fallback = parseErrorsMarkdownFallback(readFileSync(p, 'utf8'));
      return { source: 'errors-md-fallback', nodes: fallback.nodes };
    }
  }
  return { source: 'empty', nodes: [] };
}

function inferNodePhaseRank(node) {
  const phaseLower = String(node.phase ?? '').toLowerCase();
  const domainLower = String(node.domain ?? '').toLowerCase();
  const code = String(node.code ?? '');

  if (code.startsWith('GE_REF_') || code === 'GE_ROOT_TRAVERSAL' || code === 'GE_MISSING_FILE') return 0;
  if (code.startsWith('GE_SCHEMA_')) return 0;
  if (code.startsWith('GE_SCENE_')) return 1;
  if (code === 'GE_E001' || code === 'GE_E002' || code === 'GE_E003' || code === 'GE_E004' || code === 'GE_E012') return 1;
  if (code.startsWith('GE_WASM_')) return 2;
  if (code.startsWith('GE_INSPECT_')) return 3;
  if (code === 'GE_E006' || code === 'GE_E007' || code === 'GE_E008' || code === 'GE_E009' || code === 'GE_E011') return 3;
  if (code.startsWith('GE_SIM_SPATIAL_')) return 4;
  if (code === 'GE_SIM_NONDETERMINISTIC' || code === 'GE_SIM_CHECKPOINT_MISMATCH') return 4;
  if (GENERIC_WRAPPER_CODES.has(code)) return 8;

  for (const [key, rank] of PHASE_PRECEDENCE.entries()) {
    if (phaseLower.includes(key) || domainLower.includes(key)) {
      return rank;
    }
  }
  return 5;
}

/**
 * Diagnoses a Gerry Engine error code, log snippet, or diagnostic array using
 * `gerry-error-graph.v1.json` (with graceful fallback to `docs/agent/errors.md`)
 * and causal root-cause sorting.
 */
export function diagnoseError(input, options = {}) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const rootDir = resolveCanonicalPath(
    options.root ? resolve(cwd, options.root) : findProjectRoot(cwd),
  );
  const { source, nodes } = loadErrorGraph(rootDir, options);

  let queryText = '';
  const explicitCodes = new Set();
  if (typeof input === 'string') {
    queryText = input;
  } else if (Array.isArray(input)) {
    queryText = input
      .map((item) => (typeof item === 'string' ? item : `${item?.code ?? ''} ${item?.message ?? ''}`))
      .join('\n');
    for (const item of input) {
      if (item && typeof item === 'object' && typeof item.code === 'string') {
        explicitCodes.add(item.code.trim().toUpperCase());
      }
    }
  } else if (input && typeof input === 'object') {
    if (typeof input.code === 'string') explicitCodes.add(input.code.trim().toUpperCase());
    if (Array.isArray(input.diagnostics)) {
      for (const d of input.diagnostics) {
        if (d && typeof d.code === 'string') explicitCodes.add(d.code.trim().toUpperCase());
      }
    }
    queryText = [
      input.code ?? '',
      input.message ?? '',
      input.stderr ?? '',
      input.logs ?? '',
      Array.isArray(input.diagnostics)
        ? input.diagnostics.map((d) => `${d?.code ?? ''} ${d?.message ?? ''}`).join('\n')
        : '',
    ]
      .filter(Boolean)
      .join('\n');
  }

  for (const m of queryText.matchAll(/\b(GE_[A-Z0-9_]+)\b/g)) {
    explicitCodes.add(m[1]);
  }

  const tokens = queryText
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length >= 3);

  const matched = [];
  const matchedByCode = new Map();

  for (const node of nodes) {
    let score = 0;
    const isExactCode = explicitCodes.has(node.code);
    if (isExactCode) {
      score += 1000;
    } else if (tokens.length > 0) {
      const haystack = [
        node.code,
        node.domain,
        node.phase,
        node.canonicalCause,
        node.invariantViolated,
        node.fixRecipe,
      ]
        .join(' ')
        .toLowerCase();
      for (const tok of tokens) {
        if (haystack.includes(tok)) {
          score += tok === node.code.toLowerCase() ? 500 : 20;
        }
      }
    }
    if (score > 0) {
      const entry = { ...node, _matchScore: score, _exactCode: isExactCode };
      matched.push(entry);
      matchedByCode.set(node.code, entry);
    }
  }

  // Boost nodes that are referenced as causes by matched wrapper/downstream nodes
  for (const m of matched) {
    if (Array.isArray(m.relatedCodes)) {
      for (const relCode of m.relatedCodes) {
        const target = matchedByCode.get(relCode);
        if (target && GENERIC_WRAPPER_CODES.has(m.code) && !GENERIC_WRAPPER_CODES.has(target.code)) {
          target._causalBoost = (target._causalBoost ?? 0) + 1;
        }
      }
    }
  }

  // Causal root-cause sorting: upstream phase first, non-wrappers before wrappers, errors before warnings, higher match score
  matched.sort((a, b) => {
    const aWrap = GENERIC_WRAPPER_CODES.has(a.code) ? 1 : 0;
    const bWrap = GENERIC_WRAPPER_CODES.has(b.code) ? 1 : 0;
    if (aWrap !== bWrap) return aWrap - bWrap;

    const aPhase = inferNodePhaseRank(a);
    const bPhase = inferNodePhaseRank(b);
    if (aPhase !== bPhase) return aPhase - bPhase;

    const boostDiff = (b._causalBoost ?? 0) - (a._causalBoost ?? 0);
    if (boostDiff !== 0) return boostDiff;

    if (a._exactCode !== b._exactCode) return a._exactCode ? -1 : 1;

    const sevDiff = (SEVERITY_RANK[a.severity] ?? 2) - (SEVERITY_RANK[b.severity] ?? 2);
    if (sevDiff !== 0) return sevDiff;

    if (b._matchScore !== a._matchScore) return b._matchScore - a._matchScore;
    return a.code < b.code ? -1 : a.code > b.code ? 1 : 0;
  });

  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 15;
  const cleanedMatches = matched.slice(0, limit).map(({ _matchScore, _exactCode, _causalBoost, ...rest }) => ({
    ...rest,
    causalRank: inferNodePhaseRank(rest),
    isWrapper: GENERIC_WRAPPER_CODES.has(rest.code),
  }));

  const deepTheory = options.deepTheory
    ? queryDeepTheoryBridge(queryText || [...explicitCodes].join(' '), options)
    : undefined;

  return {
    ok: true,
    source,
    query: queryText.trim(),
    matchedCodes: [...explicitCodes].sort(),
    rootCause: cleanedMatches[0] ?? null,
    matches: cleanedMatches,
    ...(deepTheory !== undefined ? { deepTheory } : {}),
  };
}

function splitMarkdownSections(mdText) {
  const lines = mdText.split(/\r?\n/);
  const sections = [];
  let currentHeading = 'Overview';
  let startLine = 1;
  let buf = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^#{1,3}\s+/.test(line)) {
      if (buf.length > 0) {
        sections.push({
          heading: currentHeading,
          lineStart: startLine,
          lineEnd: i,
          text: buf.join('\n').trim(),
        });
      }
      currentHeading = line.replace(/^#{1,3}\s+/, '').trim();
      startLine = i + 1;
      buf = [line];
    } else {
      buf.push(line);
    }
  }
  if (buf.length > 0) {
    sections.push({
      heading: currentHeading,
      lineStart: startLine,
      lineEnd: lines.length,
      text: buf.join('\n').trim(),
    });
  }
  return sections;
}

function extractTsExportSymbols(text) {
  const hits = [];
  const lines = text.split(/\r?\n/);
  const declRe = /^export\s+(?:async\s+)?(?:function|class|interface|type|const|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/;
  for (let i = 0; i < lines.length; i++) {
    const m = declRe.exec(lines[i]);
    if (!m) continue;
    const symbol = m[1];
    const start = Math.max(0, i - 2);
    const end = Math.min(lines.length, i + 4);
    hits.push({
      symbol,
      lineStart: i + 1,
      lineEnd: end,
      excerpt: lines.slice(start, end).join('\n').trim(),
    });
  }
  return hits;
}

function scoreTextMatch(haystack, tokens, exactQuery) {
  const lower = haystack.toLowerCase();
  let score = 0;
  if (exactQuery && lower.includes(exactQuery)) {
    score += 120;
  }
  for (const tok of tokens) {
    if (lower.includes(tok)) {
      score += 20;
    }
  }
  return score;
}

function collectSafeTsFiles(baseDir, rootDir, acc = []) {
  if (!existsSync(baseDir) || !statSync(baseDir).isDirectory()) return acc;
  for (const entry of readdirSync(baseDir, { withFileTypes: true })) {
    if (SKIP_DIR_NAMES.has(entry.name)) continue;
    const abs = resolve(baseDir, entry.name);
    const rel = relative(rootDir, abs).replace(/\\/g, '/');
    if (isHoldoutPath(rel)) continue;
    if (entry.isDirectory()) {
      collectSafeTsFiles(abs, rootDir, acc);
    } else if (entry.isFile() && /\.(?:ts|mts|mjs)$/.test(entry.name) && !entry.name.endsWith('.test.ts')) {
      acc.push({ rel, abs });
    }
  }
  return acc;
}

/**
 * Targeted documentation, schema, error-graph, and AST-symbol lookup.
 * Strictly excludes `scripts/eval/holdout/` and gates `deepTheory` strictly on env vars.
 */
export function lookupDocs(query, options = {}) {
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw new Error('Missing non-empty lookup query.');
  }
  if (/scripts[\\/]eval[\\/]holdout/i.test(query)) {
    throw new Error('Refusing lookup targeting excluded holdout directory.');
  }

  const cwd = resolve(options.cwd ?? process.cwd());
  const rootDir = resolveCanonicalPath(
    options.root ? resolve(cwd, options.root) : findProjectRoot(cwd),
  );
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : 10;
  const exactQuery = query.trim().toLowerCase();
  const tokens = exactQuery.split(/[^a-z0-9_]+/).filter((t) => t.length >= 2);
  const results = [];

  // 1. Markdown agent docs
  const docFiles = [
    'llms.txt',
    'AGENTS.md',
    'docs/agent/api-cheatsheet.md',
    'docs/agent/recipe-3d.md',
    'docs/agent/recipe-2d.md',
    'docs/agent/errors.md',
    'docs/agent/EVAL_PROTOCOL.md',
    'packages/cli/llms.txt',
    'packages/gameplay/llms.txt',
  ];
  const envCliRoot = resolveEnvCliRoot(options);
  for (const rel of docFiles) {
    if (isHoldoutPath(rel)) continue;
    const candidates = [resolve(rootDir, rel)];
    if (rel.startsWith('docs/agent/')) {
      candidates.push(
        ...getCliResourceCandidates('docs-agent', basename(rel), {
          rootDir,
          cwd: options.cwd,
          env: options.env,
        }),
      );
    } else if (rel === 'packages/cli/llms.txt') {
      if (envCliRoot) candidates.push(resolve(envCliRoot, 'llms.txt'));
      candidates.push(
        resolve(rootDir, 'node_modules/@gerry-engine/cli/llms.txt'),
        resolve(__dirname, '../llms.txt'),
        resolve(__dirname, '../../cli/llms.txt'),
      );
    } else if (rel === 'packages/gameplay/llms.txt') {
      candidates.push(
        resolve(rootDir, 'node_modules/@gerry-engine/gameplay/llms.txt'),
        resolve(__dirname, '../../gameplay/llms.txt'),
      );
    }
    const abs = candidates.find((c) => existsSync(c) && statSync(c).isFile());
    if (!abs) continue;
    const content = readFileSync(abs, 'utf8');
    for (const sec of splitMarkdownSections(content)) {
      const score = scoreTextMatch(`${sec.heading}\n${sec.text}`, tokens, exactQuery);
      if (score > 0) {
        results.push({
          kind: 'doc',
          source: rel,
          heading: sec.heading,
          lineStart: sec.lineStart,
          lineEnd: sec.lineEnd,
          score: score + (sec.heading.toLowerCase().includes(exactQuery) ? 60 : 0),
          excerpt: sec.text.slice(0, 600),
        });
      }
    }
  }

  // 2. Error graph nodes
  const { nodes } = loadErrorGraph(rootDir, options);
  for (const node of nodes) {
    const combined = `${node.code} ${node.domain} ${node.phase} ${node.canonicalCause} ${node.invariantViolated} ${node.fixRecipe}`;
    const score = scoreTextMatch(combined, tokens, exactQuery);
    if (score > 0) {
      results.push({
        kind: 'error',
        source: 'packages/cli/schemas/gerry-error-graph.v1.json',
        heading: node.code,
        score: score + (node.code.toLowerCase() === exactQuery ? 300 : 0),
        excerpt: `${node.code} (${node.severity}, ${node.phase}): ${node.canonicalCause} | Fix: ${node.fixRecipe}`,
      });
    }
  }

  // 3. Schema $defs
  const schemasDir = getCliResourceCandidates('schemas', '', {
    rootDir,
    cwd: options.cwd,
    env: options.env,
  }).find((dir) => existsSync(dir) && statSync(dir).isDirectory());
  if (schemasDir) {
    for (const file of readdirSync(schemasDir).filter((f) => f.endsWith('.schema.json')).sort()) {
      const schemaObj = JSON.parse(readFileSync(resolve(schemasDir, file), 'utf8'));
      const defs = schemaObj?.$defs ?? {};
      for (const [defName, defBody] of Object.entries(defs)) {
        const text = `${defName} ${JSON.stringify(defBody)}`;
        const score = scoreTextMatch(text, tokens, exactQuery);
        if (score > 0) {
          results.push({
            kind: 'schema',
            source: `packages/cli/schemas/${file}#/$defs/${defName}`,
            heading: defName,
            score: score + (defName.toLowerCase().includes(exactQuery) ? 80 : 0),
            excerpt: JSON.stringify(defBody).slice(0, 500),
          });
        }
      }
    }
  }

  // 4. Optional AST/export symbol scan across packages/*/src (never scripts/eval/holdout/)
  if (options.includeAst !== false) {
    const pkgsDir = resolve(rootDir, 'packages');
    if (existsSync(pkgsDir)) {
      const srcFiles = collectSafeTsFiles(pkgsDir, rootDir);
      for (const { rel, abs } of srcFiles) {
        if (isHoldoutPath(rel)) continue;
        const text = readFileSync(abs, 'utf8');
        for (const sym of extractTsExportSymbols(text)) {
          const score = scoreTextMatch(`${sym.symbol}\n${sym.excerpt}`, tokens, exactQuery);
          if (score > 0) {
            results.push({
              kind: 'symbol',
              source: rel,
              heading: sym.symbol,
              lineStart: sym.lineStart,
              lineEnd: sym.lineEnd,
              score: score + (sym.symbol.toLowerCase() === exactQuery ? 150 : 0),
              excerpt: sym.excerpt,
            });
          }
        }
      }
    }
  }

  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.source !== b.source) return a.source < b.source ? -1 : 1;
    return (a.heading ?? '').localeCompare(b.heading ?? '');
  });

  const sliced = results.slice(0, limit);
  const deepTheory = options.deepTheory ? queryDeepTheoryBridge(query, options) : undefined;

  return {
    ok: true,
    query,
    rootDir,
    totalHits: results.length,
    hits: sliced,
    ...(deepTheory !== undefined ? { deepTheory } : {}),
  };
}
