import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import {
  AUDIO_DSP_WASM_ROLES,
  EXPECTED_ABI_VERSION,
  MODE_A_ENTRY_MAX_BYTES,
  RELAXED_SIMD_ROLES,
  SEMVER_RE,
} from './constants.mjs';
import { findProjectRoot, resolveSafeArtifactPath, sha256File } from './fs-utils.mjs';
import { loadGerryConfig, loadLockFile, parseAbiVersionWord, resolveWasmCacheDir } from './lock.mjs';

export function resolveExpectedAbiForRole(role, expectedSimAbi, expectedDspAbi) {
  if (AUDIO_DSP_WASM_ROLES.has(role)) {
    return expectedDspAbi;
  }
  return expectedSimAbi;
}

const EAGER_THREE_BUNDLE_PATTERNS = [
  { label: '__THREE__ global marker', re: /\b__THREE__\b/ },
  { label: 'THREE.REVISION marker', re: /\bTHREE\.REVISION\b/ },
  {
    label: 'Three.js renderer symbol',
    re: /\b(?:WebGPURenderer|WebGLBackend|MeshStandardNodeMaterial)\b/,
  },
  { label: 'node_modules/three path', re: /node_modules[\\/]three[\\/]/ },
];

const THREE_SPECIFIER_RE =
  /(?:^three(?:$|[/.@-])|node_modules[\\/]three(?:[\\/]|$)|(?:^|\/)three(?:[._-][^/]*\.m?js)?$)/i;

const REGEX_PREFIX_KEYWORDS = new Set([
  'return',
  'throw',
  'case',
  'typeof',
  'void',
  'delete',
  'in',
  'instanceof',
  'new',
  'await',
  'yield',
  'else',
  'do',
]);

function isIdentStart(ch) {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36
  );
}

function isIdentPart(ch) {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

/**
 * Extracts ONLY static ESM `import` / `export ... from` module specifiers from built JS,
 * skipping comments, strings, templates, regexes, and ignoring dynamic `import(...)`.
 */
export function extractStaticModuleSpecifiers(code) {
  const tokens = [];
  const len = code.length;
  let i = 0;
  let canStartRegex = true;
  const templateBraceDepths = [];

  const scanString = (quote) => {
    const start = i + 1;
    i++;
    while (i < len) {
      const c = code[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === quote) {
        const value = code.slice(start, i);
        i++;
        return value;
      }
      i++;
    }
    return code.slice(start);
  };

  const scanTemplateSegment = () => {
    i++; // skip opening ` or closing } resuming template
    while (i < len) {
      const c = code[i];
      if (c === '\\') {
        i += 2;
        continue;
      }
      if (c === '`') {
        i++;
        tokens.push({ type: 'string', value: '' });
        canStartRegex = false;
        return;
      }
      if (c === '$' && code[i + 1] === '{') {
        i += 2;
        templateBraceDepths.push(1);
        canStartRegex = true;
        return;
      }
      i++;
    }
  };

  while (i < len) {
    const ch = code[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i++;
      continue;
    }

    // Comments
    if (ch === '/' && code[i + 1] === '/') {
      i += 2;
      while (i < len && code[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && code[i + 1] === '*') {
      const end = code.indexOf('*/', i + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    // Regex literal when preceded by expression-prefix position
    if (ch === '/' && canStartRegex) {
      i++;
      let inClass = false;
      while (i < len) {
        const rc = code[i];
        if (rc === '\\') {
          i += 2;
          continue;
        }
        if (rc === '[') {
          inClass = true;
        } else if (rc === ']') {
          inClass = false;
        } else if (rc === '/' && !inClass) {
          i++;
          while (i < len && isIdentStart(code[i])) i++;
          break;
        } else if (rc === '\n' || rc === '\r') {
          break;
        }
        i++;
      }
      tokens.push({ type: 'punct', value: 'regex' });
      canStartRegex = false;
      continue;
    }

    // Strings
    if (ch === "'" || ch === '"') {
      const value = scanString(ch);
      tokens.push({ type: 'string', value });
      canStartRegex = false;
      continue;
    }

    // Template literals
    if (ch === '`') {
      scanTemplateSegment();
      continue;
    }

    // Template interpolation braces
    if (templateBraceDepths.length > 0) {
      if (ch === '{') {
        templateBraceDepths[templateBraceDepths.length - 1]++;
      } else if (ch === '}') {
        templateBraceDepths[templateBraceDepths.length - 1]--;
        if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
          templateBraceDepths.pop();
          scanTemplateSegment();
          continue;
        }
      }
    }

    // Numbers
    if (ch >= '0' && ch <= '9') {
      i++;
      while (i < len && (isIdentPart(code[i]) || code[i] === '.')) i++;
      tokens.push({ type: 'number', value: '' });
      canStartRegex = false;
      continue;
    }

    // Identifiers / keywords
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(code[i])) i++;
      const value = code.slice(start, i);
      tokens.push({ type: 'ident', value });
      canStartRegex = REGEX_PREFIX_KEYWORDS.has(value);
      continue;
    }

    // Punctuation
    tokens.push({ type: 'punct', value: ch });
    canStartRegex = ch !== ')' && ch !== ']';
    i++;
  }

  const specifiers = [];
  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t];
    const prev = t > 0 ? tokens[t - 1] : null;
    if (prev && prev.type === 'punct' && prev.value === '.') {
      continue;
    }

    if (tok.type === 'ident' && tok.value === 'import') {
      const next = tokens[t + 1];
      if (!next) continue;
      if (next.type === 'punct' && (next.value === '(' || next.value === '.')) {
        continue;
      }
      if (next.type === 'string') {
        specifiers.push(next.value);
        t += 1;
        continue;
      }
      let j = t + 1;
      let braceDepth = 0;
      while (j < tokens.length) {
        const cur = tokens[j];
        if (cur.type === 'punct' && cur.value === '{') braceDepth++;
        else if (cur.type === 'punct' && cur.value === '}' && braceDepth > 0) braceDepth--;
        else if (cur.type === 'punct' && cur.value === ';' && braceDepth === 0) break;
        else if (
          braceDepth === 0 &&
          cur.type === 'ident' &&
          cur.value === 'from' &&
          tokens[j + 1]?.type === 'string'
        ) {
          specifiers.push(tokens[j + 1].value);
          t = j + 1;
          break;
        } else if (
          braceDepth === 0 &&
          cur.type === 'ident' &&
          (cur.value === 'import' || cur.value === 'export' || cur.value === 'function' || cur.value === 'class')
        ) {
          break;
        }
        j++;
      }
      continue;
    }

    if (tok.type === 'ident' && tok.value === 'export') {
      const next = tokens[t + 1];
      if (!next || next.type !== 'punct') continue;
      if (next.value === '*') {
        let j = t + 2;
        if (tokens[j]?.type === 'ident' && tokens[j].value === 'as' && tokens[j + 1]?.type === 'ident') {
          j += 2;
        }
        if (tokens[j]?.type === 'ident' && tokens[j].value === 'from' && tokens[j + 1]?.type === 'string') {
          specifiers.push(tokens[j + 1].value);
          t = j + 1;
        }
      } else if (next.value === '{') {
        let j = t + 2;
        let braceDepth = 1;
        while (j < tokens.length && braceDepth > 0) {
          if (tokens[j].type === 'punct' && tokens[j].value === '{') braceDepth++;
          else if (tokens[j].type === 'punct' && tokens[j].value === '}') braceDepth--;
          j++;
        }
        if (
          braceDepth === 0 &&
          tokens[j]?.type === 'ident' &&
          tokens[j].value === 'from' &&
          tokens[j + 1]?.type === 'string'
        ) {
          specifiers.push(tokens[j + 1].value);
          t = j + 1;
        }
      }
    }
  }

  return specifiers;
}

function isPathInsideDir(candidate, rootDir) {
  const normRoot = process.platform === 'win32' ? resolve(rootDir).toLowerCase() : resolve(rootDir);
  const normCand =
    process.platform === 'win32' ? resolve(candidate).toLowerCase() : resolve(candidate);
  const prefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCand === normRoot || normCand.startsWith(prefix);
}

function resolveBundleAssetRef(distDir, rawRef) {
  if (!rawRef || typeof rawRef !== 'string') return null;
  const cleaned = rawRef.split('?')[0].split('#')[0].trim();
  if (
    !cleaned ||
    /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/.test(cleaned) ||
    cleaned.includes('\0')
  ) {
    return null;
  }
  const relCandidate = cleaned.replace(/^\.\//, '').replace(/^\/+/, '');
  const direct = resolve(distDir, relCandidate);
  if (isPathInsideDir(direct, distDir) && existsSync(direct) && statSync(direct).isFile()) {
    return direct;
  }
  const assetsIdx = cleaned.indexOf('/assets/');
  if (assetsIdx !== -1) {
    const assetRel = `assets/${cleaned.slice(assetsIdx + '/assets/'.length)}`;
    const subpathResolved = resolve(distDir, assetRel);
    if (
      isPathInsideDir(subpathResolved, distDir) &&
      existsSync(subpathResolved) &&
      statSync(subpathResolved).isFile()
    ) {
      return subpathResolved;
    }
  }
  return null;
}

function resolveStaticImportPath(distDir, importerPath, specifier) {
  const cleaned = specifier.split('?')[0].split('#')[0].trim();
  if (!cleaned || cleaned.includes('\0')) return null;
  if (cleaned.startsWith('./') || cleaned.startsWith('../')) {
    const candidate = resolve(dirname(importerPath), cleaned);
    if (isPathInsideDir(candidate, distDir) && existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
    return null;
  }
  if (cleaned.startsWith('/')) {
    return resolveBundleAssetRef(distDir, cleaned);
  }
  return null;
}

function collectEagerStartupRoots(distDir) {
  const entries = [];
  const preloadFiles = [];
  const preloadThreeRefs = [];
  const indexHtmlPath = resolve(distDir, 'index.html');

  if (existsSync(indexHtmlPath) && statSync(indexHtmlPath).isFile()) {
    const html = readFileSync(indexHtmlPath, 'utf8');
    const scriptRe = /<script\b([^>]*)>/gi;
    let m;
    while ((m = scriptRe.exec(html)) !== null) {
      const attrs = m[1] ?? '';
      const isModule = /\btype\s*=\s*["']module["']/i.test(attrs);
      const srcMatch = /\bsrc\s*=\s*["']([^"']+)["']/i.exec(attrs);
      if (!isModule || !srcMatch) continue;
      const resolved = resolveBundleAssetRef(distDir, srcMatch[1]);
      if (resolved && /\.(?:m?js)$/.test(resolved) && !entries.includes(resolved)) {
        entries.push(resolved);
      }
    }

    const linkRe = /<link\b([^>]*)>/gi;
    while ((m = linkRe.exec(html)) !== null) {
      const attrs = m[1] ?? '';
      if (!/\brel\s*=\s*["']modulepreload["']/i.test(attrs)) continue;
      const hrefMatch = /\bhref\s*=\s*["']([^"']+)["']/i.exec(attrs);
      if (!hrefMatch) continue;
      const href = hrefMatch[1].split('?')[0].split('#')[0];
      if (THREE_SPECIFIER_RE.test(href)) {
        preloadThreeRefs.push(href);
      }
      const resolved = resolveBundleAssetRef(distDir, href);
      if (
        resolved &&
        /\.(?:m?js)$/.test(resolved) &&
        !entries.includes(resolved) &&
        !preloadFiles.includes(resolved)
      ) {
        preloadFiles.push(resolved);
      }
    }
  }

  if (entries.length === 0) {
    const searchDirs = [resolve(distDir, 'assets'), distDir];
    for (const dir of searchDirs) {
      if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
      for (const name of readdirSync(dir).sort()) {
        if (
          /^(?:index|main)(?:-[A-Za-z0-9_-]+)?\.m?js$/.test(name) &&
          !name.includes('worker') &&
          !name.includes('worklet')
        ) {
          const abs = resolve(dir, name);
          if (statSync(abs).isFile() && !entries.includes(abs)) {
            entries.push(abs);
          }
        }
      }
      if (entries.length > 0) break;
    }
  }

  return { roots: [...entries, ...preloadFiles], entryCount: entries.length, preloadThreeRefs };
}

export function inspectDistBundle(bundleDir, options = {}) {
  const projectRoot = resolve(options.projectRoot ?? process.cwd());
  const rawMaxBytes = options.maxEntryBytes;
  const maxEntryBytes = rawMaxBytes === undefined ? MODE_A_ENTRY_MAX_BYTES : rawMaxBytes;
  if (!Number.isInteger(maxEntryBytes) || maxEntryBytes <= 0) {
    throw new Error(
      `Invalid --max-entry-bytes '${String(maxEntryBytes)}'. Expected a positive integer byte limit.`,
    );
  }
  const absDist = resolve(projectRoot, bundleDir);

  if (!existsSync(absDist) || !statSync(absDist).isDirectory()) {
    return [
      {
        name: 'bundle-dist',
        status: 'fail',
        detail: `Bundle directory not found or is not a directory: '${absDist}'.`,
      },
    ];
  }

  const { roots, preloadThreeRefs } = collectEagerStartupRoots(absDist);
  if (roots.length === 0) {
    return [
      {
        name: 'bundle-entry-size',
        status: 'fail',
        detail: `Could not locate Mode A main-thread entry JS inside '${absDist}'.`,
      },
    ];
  }

  // BFS traversal of ONLY the eager startup module graph (static import/export + modulepreload; ignores dynamic import())
  const queue = [...roots];
  const visited = new Set();
  let totalEagerBytes = 0;
  const eagerMetrics = [];
  const threeViolations = [];

  for (const href of preloadThreeRefs) {
    threeViolations.push(`index.html modulepreload references '${href}'`);
  }

  while (queue.length > 0) {
    const filePath = queue.shift();
    if (!filePath || visited.has(filePath)) continue;
    visited.add(filePath);

    const buf = readFileSync(filePath);
    const rel = relative(absDist, filePath).replace(/\\/g, '/');
    totalEagerBytes += buf.byteLength;
    eagerMetrics.push({ file: rel, bytes: buf.byteLength });

    const text = buf.toString('utf8');
    if (THREE_SPECIFIER_RE.test(rel)) {
      threeViolations.push(`${rel}: eager Three.js module`);
    }
    for (const pattern of EAGER_THREE_BUNDLE_PATTERNS) {
      if (pattern.re.test(text)) {
        threeViolations.push(`${rel}: ${pattern.label}`);
      }
    }

    const staticSpecifiers = extractStaticModuleSpecifiers(text);
    for (const spec of staticSpecifiers) {
      const cleanSpec = spec.split('?')[0].split('#')[0].trim();
      if (THREE_SPECIFIER_RE.test(cleanSpec)) {
        threeViolations.push(`${rel}: static import '${spec}'`);
      }
      const depPath = resolveStaticImportPath(absDist, filePath, spec);
      if (depPath && /\.(?:m?js)$/.test(depPath) && !visited.has(depPath)) {
        queue.push(depPath);
      }
    }
  }

  const sortedMetrics = [...eagerMetrics]
    .sort((a, b) => {
      if (b.bytes !== a.bytes) return b.bytes - a.bytes;
      return a.file < b.file ? -1 : a.file > b.file ? 1 : 0;
    })
    .map((m) => ({
      file: m.file,
      bytes: m.bytes,
      percent: totalEagerBytes > 0 ? Number(((m.bytes / totalEagerBytes) * 100).toFixed(1)) : 0,
    }));

  const entryLabel = sortedMetrics
    .map((e) => `${e.file} (${e.bytes} B, ${e.percent.toFixed(1)}%)`)
    .join(', ');
  const sizeOk = totalEagerBytes <= maxEntryBytes;
  const threeOk = threeViolations.length === 0;
  const limitLabel =
    maxEntryBytes === MODE_A_ENTRY_MAX_BYTES
      ? `${maxEntryBytes} B / 160 KiB`
      : `${maxEntryBytes} B (${(maxEntryBytes / 1024).toFixed(1)} KiB)`;

  return [
    {
      name: 'bundle-entry-size',
      status: sizeOk ? 'pass' : 'fail',
      detail: sizeOk
        ? `Mode A eager startup JS [${entryLabel}] totals ${totalEagerBytes} B (<= ${limitLabel} limit).`
        : `Mode A eager startup JS [${entryLabel}] totals ${totalEagerBytes} B, exceeding ${limitLabel} limit.`,
      data: {
        distDir: absDist,
        totalEntryBytes: totalEagerBytes,
        maxEntryBytes,
        entries: sortedMetrics,
      },
    },
    {
      name: 'bundle-no-three',
      status: threeOk ? 'pass' : 'fail',
      detail: threeOk
        ? `Mode A eager startup JS (${sortedMetrics.map((e) => e.file).join(', ')}) has zero Three.js references.`
        : `Mode A eager startup JS leaked Three.js references: ${threeViolations.join('; ')}.`,
      data: { distDir: absDist, violations: threeViolations },
    },
  ];
}

export function checkNodeVersionCompatibility(nodeVersion = process.versions.node) {
  const m = SEMVER_RE.exec(nodeVersion);
  if (!m) {
    return { ok: false, nodeVersion, reason: `Unparseable Node.js version '${nodeVersion}'.` };
  }
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);

  const gte = (minMajor, minMinor, minPatch) =>
    major > minMajor ||
    (major === minMajor && (minor > minMinor || (minor === minMinor && patch >= minPatch)));

  const supported =
    (major === 22 && gte(22, 22, 2)) ||
    (major === 24 && gte(24, 15, 0)) ||
    major >= 26;

  return {
    ok: supported,
    nodeVersion,
    expected: '^22.22.2 || ^24.15.0 || >=26.0.0',
    reason: supported
      ? `Node.js ${nodeVersion} satisfies engine constraint.`
      : `Node.js ${nodeVersion} does not satisfy ^22.22.2 || ^24.15.0 || >=26.0.0.`,
  };
}

export function inspectHeadersFile(headersPath) {
  if (!existsSync(headersPath)) {
    return {
      ok: false,
      status: 'warn',
      message: `No public/_headers file at '${headersPath}' (Mode A requires COOP/COEP headers on static hosts; dev server injects them via @gerry-engine/vite-plugin).`,
    };
  }
  const text = readFileSync(headersPath, 'utf8');
  const hasCoop = /Cross-Origin-Opener-Policy:\s*same-origin/i.test(text);
  const hasCoep = /Cross-Origin-Embedder-Policy:\s*require-corp/i.test(text);
  const hasCorp = /Cross-Origin-Resource-Policy:\s*same-origin/i.test(text);
  const hasBasisRule = /\/assets\/basis-transcoder\.worker\*/.test(text);

  // Verify root /* block never grants unsafe-eval
  const lines = text.split(/\r?\n/);
  const rootIdx = lines.findIndex((l) => l.trim() === '/*');
  let rootHasUnsafeEval = false;
  if (rootIdx !== -1) {
    const nextRule = lines.findIndex((l, i) => i > rootIdx && l.trim().startsWith('/'));
    const rootBlock = lines.slice(rootIdx, nextRule === -1 ? lines.length : nextRule).join('\n');
    rootHasUnsafeEval = rootBlock.includes("'unsafe-eval'");
  }

  const ok = hasCoop && hasCoep && hasCorp && hasBasisRule && !rootHasUnsafeEval;
  return {
    ok,
    status: ok ? 'pass' : 'fail',
    hasCoop,
    hasCoep,
    hasCorp,
    hasBasisRule,
    rootHasUnsafeEval,
    message: ok
      ? 'public/_headers enforces Mode A COOP/COEP/CORP and isolated Basis CSP.'
      : 'public/_headers is missing COOP/COEP/CORP, Basis isolation rule, or leaks unsafe-eval on /*.',
  };
}

export async function inspectLiveUrlHeaders(rawUrl, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(rawUrl, { method: 'HEAD' });
  const coop = res.headers.get('cross-origin-opener-policy');
  const coep = res.headers.get('cross-origin-embedder-policy');
  const csp = res.headers.get('content-security-policy');
  const modeA = coop === 'same-origin' && coep === 'require-corp';
  return {
    ok: modeA,
    status: modeA ? 'pass' : 'warn',
    url: rawUrl,
    coop,
    coep,
    csp,
    message: modeA
      ? `Live headers at ${rawUrl} enable Mode A (COOP=same-origin, COEP=require-corp).`
      : `Live headers at ${rawUrl} lack COOP/COEP isolation (will degrade to Mode B).`,
  };
}

export async function inspectWasmAbiExport(wasmPath, expectedAbiVersion) {
  const bytes = readFileSync(wasmPath);
  const mod = new WebAssembly.Module(bytes);
  const inst = new WebAssembly.Instance(mod, {});
  const exports = inst.exports;
  const simFn = exports.sim_abi_version;
  const dspFn = exports.dsp_abi_version;

  if (typeof simFn === 'function') {
    const actual = Number(simFn()) >>> 0;
    return {
      symbol: 'sim_abi_version',
      actual,
      expected: expectedAbiVersion,
      ok: actual === expectedAbiVersion,
    };
  }
  if (typeof dspFn === 'function') {
    const actual = Number(dspFn()) >>> 0;
    return {
      symbol: 'dsp_abi_version',
      actual,
      expected: expectedAbiVersion,
      ok: actual === expectedAbiVersion,
    };
  }
  return {
    symbol: null,
    actual: null,
    expected: expectedAbiVersion,
    ok: false,
    reason: 'Missing sim_abi_version / dsp_abi_version export.',
  };
}

export async function runDoctor(options = {}) {
  const env = options.env ?? process.env;
  const projectRoot = resolve(options.projectRoot ?? findProjectRoot(options.cwd ?? process.cwd()));
  const checks = [];

  const bundleDir = options.bundleDir ?? options.bundle;

  // 1. Node version
  const nodeCheck = checkNodeVersionCompatibility(options.nodeVersion);
  checks.push({
    name: 'node-version',
    status: nodeCheck.ok ? 'pass' : 'fail',
    detail: nodeCheck.reason,
    data: nodeCheck,
  });

  // 2. Headers check
  const headersCheck = inspectHeadersFile(resolve(projectRoot, 'public', '_headers'));
  checks.push({
    name: 'headers-file',
    status: headersCheck.status,
    detail: headersCheck.message,
    data: headersCheck,
  });

  if (options.url) {
    try {
      const liveCheck = await inspectLiveUrlHeaders(options.url, options.fetch ?? globalThis.fetch);
      checks.push({
        name: 'live-headers',
        status: liveCheck.status,
        detail: liveCheck.message,
        data: liveCheck,
      });
    } catch (err) {
      checks.push({
        name: 'live-headers',
        status: 'fail',
        detail: `Failed to query live URL '${options.url}': ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  // 2b. Optional Mode A dist bundle verification (`gerry doctor --bundle <distDir>`)
  if (bundleDir) {
    const bundleChecks = inspectDistBundle(bundleDir, {
      projectRoot,
      maxEntryBytes: options.maxEntryBytes,
    });
    checks.push(...bundleChecks);
  }

  // 3. Lockfile & package.json parity
  let lock = null;
  let lockPath = null;
  const defaultLockCandidate = resolve(projectRoot, 'gerry.lock.json');
  const shouldCheckLock = Boolean(options.lockPath) || !bundleDir || existsSync(defaultLockCandidate);
  if (shouldCheckLock) {
    try {
      const loaded = loadLockFile(projectRoot, options.lockPath);
      lock = loaded.lock;
      lockPath = loaded.lockPath;
      checks.push({
        name: 'lock-file',
        status: 'pass',
        detail: `gerry.lock.json valid (${lock.engine}, tag ${lock.tag}, ${lock.files.length} artifacts).`,
      });
    } catch (err) {
      checks.push({
        name: 'lock-file',
        status: 'fail',
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const pkgPath = resolve(projectRoot, 'package.json');
  if (lock && existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
    const mismatches = [];
    for (const section of ['dependencies', 'devDependencies']) {
      const deps = pkg[section];
      if (!deps || typeof deps !== 'object') continue;
      for (const [depName, depRange] of Object.entries(deps)) {
        if (!depName.startsWith('@gerry-engine/')) continue;
        if (depRange !== lock.engine && depRange !== 'workspace:*') {
          mismatches.push(`${depName}: declared '${depRange}' != lock '${lock.engine}'`);
        }
        const installedPkg = resolve(projectRoot, 'node_modules', depName, 'package.json');
        if (existsSync(installedPkg)) {
          const installedVer = JSON.parse(readFileSync(installedPkg, 'utf8')).version;
          if (installedVer !== lock.engine) {
            mismatches.push(`${depName}: installed '${installedVer}' != lock '${lock.engine}'`);
          }
        }
      }
    }
    checks.push({
      name: 'lock-parity',
      status: mismatches.length === 0 ? 'pass' : 'fail',
      detail:
        mismatches.length === 0
          ? `All @gerry-engine/* packages match lock engine ${lock.engine}.`
          : `Lock parity mismatch: ${mismatches.join('; ')}`,
    });
  }

  // 4. Wasm cache & ABI version handshake
  if (lock) {
    const { config } = loadGerryConfig(projectRoot, options.configPath);
    const wasmDir =
      options.wasmDir ??
      (env.GERRY_WASM_DIR?.trim()
        ? resolve(projectRoot, env.GERRY_WASM_DIR.trim())
        : resolveWasmCacheDir(projectRoot, lock, options, config));

    const expectedSimAbi = parseAbiVersionWord(lock.abiVersion ?? EXPECTED_ABI_VERSION);
    const expectedDspAbi = parseAbiVersionWord(lock.dspAbiVersion ?? lock.abiVersion ?? EXPECTED_ABI_VERSION);

    const abiFailures = [];
    const missingFiles = [];
    const hashMismatches = [];
    let probedCount = 0;

    for (const file of lock.files) {
      const filePath = resolveSafeArtifactPath(wasmDir, file.name);
      if (!filePath || !existsSync(filePath)) {
        if (!file.optional) {
          missingFiles.push(file.name);
        }
        continue;
      }
      if (file.sha256) {
        const actualSha = await sha256File(filePath);
        if (actualSha !== file.sha256) {
          hashMismatches.push(`${file.name} (${actualSha.slice(0, 8)} != ${file.sha256.slice(0, 8)})`);
          continue;
        }
      }
      const expectedAbi = resolveExpectedAbiForRole(file.role, expectedSimAbi, expectedDspAbi);
      try {
        probedCount++;
        const abiRes = await inspectWasmAbiExport(filePath, expectedAbi);
        if (!abiRes.ok) {
          abiFailures.push(
            `${file.name}: ${abiRes.symbol ?? 'missing'} = ${abiRes.actual !== null ? `0x${abiRes.actual.toString(16)}` : 'null'} != 0x${expectedAbi.toString(16)}`,
          );
        }
      } catch (err) {
        // Relaxed-SIMD modules (dim3 & dim2) may fail WebAssembly.Module compilation on non-relaxed-simd hosts/flags
        if (RELAXED_SIMD_ROLES.has(file.role)) {
          checks.push({
            name: `abi-${file.role}`,
            status: 'warn',
            detail: `Skipped ABI probe on ${file.name} (host runtime rejected relaxed-simd opcode: ${err instanceof Error ? err.message : String(err)}).`,
          });
        } else {
          abiFailures.push(
            `${file.name}: Wasm instantiation failed (${err instanceof Error ? err.message : String(err)})`,
          );
        }
      }
    }

    if (missingFiles.length > 0) {
      checks.push({
        name: 'wasm-cache',
        status: 'warn',
        detail: `Missing Wasm binaries in '${wasmDir}': ${missingFiles.join(', ')}. Run 'gerry wasm ensure'.`,
      });
    } else if (hashMismatches.length > 0) {
      checks.push({
        name: 'wasm-cache',
        status: 'fail',
        detail: `Wasm hash mismatch in '${wasmDir}': ${hashMismatches.join('; ')}`,
      });
    } else {
      checks.push({
        name: 'wasm-cache',
        status: 'pass',
        detail: `All ${lock.files.filter((f) => !f.optional).length} required Wasm binaries present in '${wasmDir}'.`,
      });
    }

    if (abiFailures.length > 0) {
      checks.push({
        name: 'abi-version',
        status: 'fail',
        detail: `ABI handshake mismatch: ${abiFailures.join('; ')}`,
      });
    } else if (probedCount > 0) {
      checks.push({
        name: 'abi-version',
        status: 'pass',
        detail: `Wasm ABI version matches lock (0x${expectedSimAbi.toString(16).padStart(8, '0')}).`,
      });
    }
  }

  const ok = !checks.some((c) => c.status === 'fail');
  return { ok, projectRoot, lockPath, checks };
}
