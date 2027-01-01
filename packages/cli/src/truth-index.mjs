import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  EXPECTED_ABI_VERSION,
  EXPECTED_ABI_VERSION_MAJOR,
  EXPECTED_DSP_ABI_VERSION,
  EXPECTED_DSP_ABI_VERSION_MAJOR,
  formatAbiVersionHex,
} from './constants.mjs';
import { findProjectRoot, sha256Buffer } from './fs-utils.mjs';
import { canonicalizeJson, toPosixPath } from './json-envelope.mjs';
import { loadLockFile, parseAbiVersionWord, resolveWasmCacheDir } from './lock.mjs';
import {
  getCliResourceCandidates,
  isPathWithinRoot,
  resolveCanonicalPath,
  resolveEnvCliRoot,
} from './scene-validator.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TRUSTED_MONOREPO_ROOT = resolveCanonicalPath(resolve(__dirname, '../../..'));

function normalizeScriptTextBytes(filePath) {
  return Buffer.from(readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n'), 'utf8');
}

function isTrustedMonorepoScript(rootDir, scriptRel, extraDeps = [], options = {}) {
  const scriptPath = resolve(rootDir, scriptRel);
  if (!isPathWithinRoot(scriptPath, rootDir)) {
    return false;
  }
  if (options.trustRepoScripts === true) {
    return true;
  }
  if (resolveCanonicalPath(rootDir) === TRUSTED_MONOREPO_ROOT) {
    return true;
  }
  // Allow cloned monorepo verification sandboxes ONLY when the script and its sibling
  // script dependencies match the trusted monorepo scripts byte-for-byte (LF-normalized).
  const matchesTrustedCopy = (rel, required) => {
    const candidate = resolve(rootDir, rel);
    if (!existsSync(candidate)) {
      return !required;
    }
    if (!isPathWithinRoot(candidate, rootDir) || !statSync(candidate).isFile()) {
      return false;
    }
    const trusted = resolve(TRUSTED_MONOREPO_ROOT, rel);
    if (!existsSync(trusted) || !statSync(trusted).isFile()) {
      return false;
    }
    return (
      sha256Buffer(normalizeScriptTextBytes(candidate)) ===
      sha256Buffer(normalizeScriptTextBytes(trusted))
    );
  };
  if (!matchesTrustedCopy(scriptRel, true)) {
    return false;
  }
  for (const depRel of extraDeps) {
    if (!matchesTrustedCopy(depRel, false)) {
      return false;
    }
  }
  return true;
}

function collectSortedFiles(dirPath, rootDir, predicate = () => true, acc = []) {
  if (!existsSync(dirPath) || !statSync(dirPath).isDirectory()) {
    return acc;
  }
  const entries = readdirSync(dirPath, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  for (const entry of entries) {
    const abs = resolve(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'target' || entry.name === '.git' || entry.name === 'dist') {
        continue;
      }
      collectSortedFiles(abs, rootDir, predicate, acc);
    } else if (entry.isFile()) {
      const rel = relative(rootDir, abs).replace(/\\/g, '/');
      if (predicate(rel, abs)) {
        acc.push({ rel, abs });
      }
    }
  }
  return acc;
}

function hashFileList(entries, normalizeText = true) {
  if (!entries || entries.length === 0) {
    return null;
  }
  const sorted = [...entries].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = createHash('sha256');
  for (const { rel, abs } of sorted) {
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    let buf = readFileSync(abs);
    if (normalizeText && !rel.endsWith('.wasm') && !rel.endsWith('.ktx2') && !rel.endsWith('.glb') && !rel.endsWith('.gcol')) {
      const str = buf.toString('utf8').replace(/\r\n/g, '\n');
      buf = Buffer.from(str, 'utf8');
    }
    hash.update(rel);
    hash.update('\0');
    hash.update(sha256Buffer(buf));
    hash.update('\n');
  }
  return hash.digest('hex');
}

function computeAbiHash(rootDir) {
  const files = [];
  const rustAbiDir = resolve(rootDir, 'crates/gerry-abi/src');
  if (existsSync(rustAbiDir)) {
    collectSortedFiles(rustAbiDir, rootDir, (rel) => rel.endsWith('.rs'), files);
  }
  const candidates = [
    'packages/abi/src/index.ts',
    'packages/audio-host/src/abi.generated.ts',
    'node_modules/@gerry-engine/abi/dist/index.d.ts',
    'node_modules/@gerry-engine/abi/package.json',
  ];
  for (const rel of candidates) {
    const abs = resolve(rootDir, rel);
    if (existsSync(abs) && statSync(abs).isFile()) {
      files.push({ rel, abs });
    }
  }
  return hashFileList(files, true);
}

function computeSchemaHash(rootDir, options = {}) {
  const schemaCandidates = getCliResourceCandidates('schemas', '', {
    rootDir,
    cwd: options.cwd,
    env: options.env,
  });
  const schemasDir = schemaCandidates.find((d) => existsSync(d) && statSync(d).isDirectory());
  if (!schemasDir) {
    return { hash: null, source: 'missing', fileCount: 0 };
  }
  const repoSchemasDir = resolve(rootDir, 'packages/cli/schemas');
  const isWorkspace = schemasDir === repoSchemasDir;
  const baseRoot = isWorkspace ? rootDir : dirname(schemasDir);
  const files = collectSortedFiles(schemasDir, baseRoot, (rel) => rel.endsWith('.json'));
  return {
    hash: hashFileList(files, true),
    source: isWorkspace ? 'workspace' : 'bundled',
    fileCount: files.length,
  };
}

function computeContextHash(rootDir, options = {}) {
  const candidates = [
    'AGENTS.md',
    'llms.txt',
    'docs/agent/api-cheatsheet.md',
    'docs/agent/errors.md',
    'docs/agent/recipe-3d.md',
    'docs/agent/recipe-2d.md',
    'packages/gameplay/llms.txt',
    'packages/cli/llms.txt',
    'node_modules/@gerry-engine/cli/llms.txt',
    'node_modules/@gerry-engine/gameplay/llms.txt',
  ];
  const files = [];
  const seenAbs = new Set();
  for (const rel of candidates) {
    const abs = resolve(rootDir, rel);
    if (existsSync(abs) && statSync(abs).isFile() && !seenAbs.has(abs)) {
      seenAbs.add(abs);
      files.push({ rel, abs });
    }
  }
  for (const docName of ['api-cheatsheet.md', 'errors.md', 'recipe-3d.md', 'recipe-2d.md']) {
    const wsDoc = resolve(rootDir, 'docs/agent', docName);
    if (seenAbs.has(wsDoc)) continue;
    const found = getCliResourceCandidates('docs-agent', docName, {
      rootDir,
      cwd: options.cwd,
      env: options.env,
    }).find((p) => existsSync(p) && statSync(p).isFile());
    if (found && !seenAbs.has(found)) {
      seenAbs.add(found);
      files.push({ rel: `docs/agent/${docName}`, abs: found });
    }
  }
  return {
    hash: hashFileList(files, true),
    fileCount: files.length,
  };
}

function computeCookerHash(rootDir, options = {}) {
  const files = [];
  const toolsCookerDir = resolve(rootDir, 'tools/asset-cooker');
  const cliCookerDir = resolve(rootDir, 'packages/cli/cooker');
  if (existsSync(toolsCookerDir)) {
    collectSortedFiles(toolsCookerDir, rootDir, (rel) => /\.(?:m?js|d\.mts|json)$/.test(rel), files);
  }
  const matFile = resolve(rootDir, 'assets/collision-materials.json');
  if (existsSync(matFile) && statSync(matFile).isFile()) {
    files.push({ rel: 'assets/collision-materials.json', abs: matFile });
  }
  if (existsSync(cliCookerDir)) {
    collectSortedFiles(cliCookerDir, rootDir, (rel) => /\.(?:m?js|d\.mts|json)$/.test(rel), files);
  }
  if (files.length === 0) {
    const envCliRoot = resolveEnvCliRoot(options);
    const cookerDirs = getCliResourceCandidates('cooker', '', {
      rootDir,
      cwd: options.cwd,
      env: options.env,
    });
    const fallbackCooker = cookerDirs.find((d) => existsSync(d) && statSync(d).isDirectory());
    if (fallbackCooker) {
      collectSortedFiles(
        fallbackCooker,
        envCliRoot && fallbackCooker.startsWith(envCliRoot) ? envCliRoot : dirname(fallbackCooker),
        (rel) => /\.(?:m?js|d\.mts|json)$/.test(rel),
        files,
      );
    }
  }
  return {
    hash: hashFileList(files, true),
    fileCount: files.length,
  };
}

function computeWasmHash(rootDir, options = {}) {
  const files = [];
  const candidateDirs = [];
  if (options.wasmDir) {
    candidateDirs.push(resolve(rootDir, options.wasmDir));
  }
  const lockPath = resolve(rootDir, 'gerry.lock.json');
  if (existsSync(lockPath)) {
    try {
      const { lock } = loadLockFile(rootDir, lockPath);
      const cacheDir = resolveWasmCacheDir(rootDir, lock, options);
      candidateDirs.push(cacheDir);
    } catch {
      // ignore invalid lock when scanning wasm dirs
    }
  }
  candidateDirs.push(
    resolve(rootDir, 'packages/abi/wasm'),
    resolve(rootDir, 'node_modules/@gerry-engine/abi/wasm'),
  );

  let selectedDir = null;
  for (const dir of candidateDirs) {
    if (!existsSync(dir) || !statSync(dir).isDirectory()) continue;
    const found = readdirSync(dir)
      .filter((n) => n.endsWith('.wasm'))
      .sort()
      .map((name) => ({ rel: name, abs: resolve(dir, name) }));
    if (found.length > 0) {
      files.push(...found);
      selectedDir = dir;
      break;
    }
  }

  return {
    hash: hashFileList(files, false),
    wasmDir: selectedDir ? toPosixPath(selectedDir, rootDir) : null,
    fileCount: files.length,
  };
}

async function checkAbiParity(rootDir, options = {}) {
  const hasRustAbi = existsSync(resolve(rootDir, 'crates/gerry-abi/src'));
  const hasXtask = existsSync(resolve(rootDir, 'crates/xtask/src/main.rs'));
  if (!hasRustAbi || !hasXtask) {
    return {
      applicable: false,
      ok: null,
      reason: 'Monorepo Rust crates (crates/gerry-abi, crates/xtask) not present.',
    };
  }
  if (options.runCargo === false || options.fast === true) {
    return {
      applicable: true,
      ok: null,
      skipped: true,
      reason: 'Cargo codegen-abi check skipped in fast/no-cargo mode.',
    };
  }

  const spawn = options.spawnSync ?? spawnSync;
  const cargoProbe = spawn('cargo', ['--version'], {
    cwd: rootDir,
    encoding: 'utf8',
    shell: false,
    stdio: 'pipe',
  });
  if (cargoProbe?.error || cargoProbe?.status !== 0) {
    return {
      applicable: false,
      ok: null,
      reason: 'Optional cargo toolchain is unavailable on PATH.',
    };
  }

  const checkProc = spawn('cargo', ['run', '--locked', '-p', 'xtask', '--', 'codegen-abi', '--check'], {
    cwd: rootDir,
    encoding: 'utf8',
    shell: false,
    stdio: 'pipe',
    timeout: options.cargoTimeoutMs ?? 30_000,
  });
  const ok = !checkProc?.error && checkProc?.status === 0;
  return {
    applicable: true,
    ok,
    ...(ok
      ? {}
      : {
          reason:
            (checkProc?.stderr || checkProc?.stdout || checkProc?.error?.message || 'ABI codegen drift detected.')
              .toString()
              .trim()
              .split(/\r?\n/)[0],
          fix: 'cargo run -p xtask -- codegen-abi',
        }),
  };
}

async function checkSchemasParity(rootDir, options = {}) {
  const scriptPath = resolve(rootDir, 'scripts/gen-schemas.mjs');
  if (!existsSync(scriptPath)) {
    return {
      applicable: false,
      ok: null,
      reason: 'Monorepo scripts/gen-schemas.mjs not present.',
    };
  }
  if (!isTrustedMonorepoScript(rootDir, 'scripts/gen-schemas.mjs', [], options)) {
    return {
      applicable: false,
      ok: null,
      reason: 'Skipped executing workspace parity script outside trusted monorepo runtime.',
    };
  }
  try {
    const mod = await import(pathToFileURL(scriptPath).href);
    if (typeof mod.runGenSchemas !== 'function') {
      return {
        applicable: false,
        ok: null,
        reason: 'scripts/gen-schemas.mjs does not export runGenSchemas.',
      };
    }
    const res = mod.runGenSchemas({ repoRoot: rootDir, check: true });
    return {
      applicable: true,
      ok: Boolean(res.ok),
      count: res.count,
      ...(res.ok ? {} : { drifted: res.drifted, fix: 'node scripts/gen-schemas.mjs --write' }),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/Failed to load TypeScript|Cannot find module 'typescript'/i.test(msg)) {
      return {
        applicable: false,
        ok: null,
        reason: 'TypeScript compiler API unavailable for schema generation check.',
      };
    }
    return {
      applicable: true,
      ok: false,
      reason: msg,
      fix: 'node scripts/gen-schemas.mjs --write',
    };
  }
}

async function checkContextParity(rootDir, options = {}) {
  const scriptPath = resolve(rootDir, 'scripts/gen-agent-context.mjs');
  if (!existsSync(scriptPath) || !existsSync(resolve(rootDir, 'llms.txt'))) {
    return {
      applicable: false,
      ok: null,
      reason: 'Monorepo scripts/gen-agent-context.mjs or root llms.txt not present.',
    };
  }
  if (
    !isTrustedMonorepoScript(
      rootDir,
      'scripts/gen-agent-context.mjs',
      ['scripts/gen-error-graph.mjs'],
      options,
    )
  ) {
    return {
      applicable: false,
      ok: null,
      reason: 'Skipped executing workspace parity script outside trusted monorepo runtime.',
    };
  }
  try {
    const mod = await import(pathToFileURL(scriptPath).href);
    if (typeof mod.runGenAgentContext !== 'function') {
      return {
        applicable: false,
        ok: null,
        reason: 'scripts/gen-agent-context.mjs does not export runGenAgentContext.',
      };
    }
    const res = mod.runGenAgentContext({ repoRoot: rootDir, check: true });
    return {
      applicable: true,
      ok: Boolean(res.ok),
      lineCounts: res.lineCounts,
      ...(res.ok ? {} : { errors: res.errors, fix: 'node scripts/gen-agent-context.mjs --write' }),
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/Failed to load TypeScript|Cannot find module 'typescript'/i.test(msg)) {
      return {
        applicable: false,
        ok: null,
        reason: 'TypeScript compiler API unavailable for agent context parity check.',
      };
    }
    return {
      applicable: true,
      ok: false,
      reason: msg,
      fix: 'node scripts/gen-agent-context.mjs --write',
    };
  }
}

async function checkCookerParity(rootDir, options = {}) {
  const verifyPath = resolve(rootDir, 'scripts/verify-packages.mjs');
  const toolsCli = resolve(rootDir, 'tools/asset-cooker/cli.mjs');
  if (!existsSync(verifyPath) || !existsSync(toolsCli)) {
    return {
      applicable: false,
      ok: null,
      reason: 'Monorepo tools/asset-cooker or scripts/verify-packages.mjs not present.',
    };
  }
  if (
    !isTrustedMonorepoScript(
      rootDir,
      'scripts/verify-packages.mjs',
      ['scripts/build-packages.mjs'],
      options,
    )
  ) {
    return {
      applicable: false,
      ok: null,
      reason: 'Skipped executing workspace parity script outside trusted monorepo runtime.',
    };
  }
  try {
    const mod = await import(pathToFileURL(verifyPath).href);
    if (typeof mod.verifyCliCookerParity !== 'function') {
      return {
        applicable: false,
        ok: null,
        reason: 'scripts/verify-packages.mjs does not export verifyCliCookerParity.',
      };
    }
    const res = mod.verifyCliCookerParity(rootDir);
    return {
      applicable: true,
      ok: Boolean(res.ok),
      checkedCount: res.checkedCount,
      ...(res.ok ? {} : { errors: res.errors, fix: 'node scripts/build-packages.mjs --sync-cooker-only' }),
    };
  } catch (err) {
    return {
      applicable: false,
      ok: null,
      reason: err instanceof Error ? err.message : String(err),
    };
  }
}

export const ABI_MAJOR_MISMATCH_REMEDIATION = Object.freeze({
  code: 'GE_ABI_MAJOR_MISMATCH',
  severity: 'error',
  path: '/',
  message: `ABI major version mismatch between project gerry.lock.json/Wasm and Gerry Engine ABI v${EXPECTED_ABI_VERSION_MAJOR} (expected ${formatAbiVersionHex(EXPECTED_ABI_VERSION)}).`,
  hint: 'Run `gerry upgrade --migrate-abi` to migrate gerry.lock.json and scan for v3->v4 changes, then run `gerry wasm ensure` (or `gerry wasm fetch --force`).',
});

function checkWasmLockParity(rootDir, wasmInfo) {
  const lockPath = resolve(rootDir, 'gerry.lock.json');
  if (!existsSync(lockPath)) {
    return {
      applicable: false,
      ok: null,
      reason: 'No gerry.lock.json present in project root.',
    };
  }
  try {
    const { lock } = loadLockFile(rootDir, lockPath);
    const lockSimAbi = parseAbiVersionWord(lock.abiVersion, EXPECTED_ABI_VERSION);
    const lockDspAbi = parseAbiVersionWord(lock.dspAbiVersion, EXPECTED_DSP_ABI_VERSION);
    const simMajor = (lockSimAbi >>> 16) & 0xffff;
    const dspMajor = (lockDspAbi >>> 16) & 0xffff;
    if (simMajor !== EXPECTED_ABI_VERSION_MAJOR || dspMajor !== EXPECTED_DSP_ABI_VERSION_MAJOR) {
      return {
        applicable: true,
        ok: false,
        code: 'GE_ABI_MAJOR_MISMATCH',
        reason: `gerry.lock.json ABI major mismatch: sim=${formatAbiVersionHex(lockSimAbi)} (major ${simMajor} !== expected ${EXPECTED_ABI_VERSION_MAJOR}), dsp=${formatAbiVersionHex(lockDspAbi)} (major ${dspMajor} !== expected ${EXPECTED_DSP_ABI_VERSION_MAJOR}).`,
        fix: ABI_MAJOR_MISMATCH_REMEDIATION.hint,
        engine: lock.engine,
        abiVersion: lock.abiVersion,
        dspAbiVersion: lock.dspAbiVersion,
        expectedAbiVersion: formatAbiVersionHex(EXPECTED_ABI_VERSION),
        expectedDspAbiVersion: formatAbiVersionHex(EXPECTED_DSP_ABI_VERSION),
        fileCount: lock.files.length,
        wasmPresent: Boolean(wasmInfo.hash),
      };
    }
    return {
      applicable: true,
      ok: Boolean(wasmInfo.hash) || lock.files.length > 0,
      engine: lock.engine,
      abiVersion: lock.abiVersion,
      dspAbiVersion: lock.dspAbiVersion,
      expectedAbiVersion: formatAbiVersionHex(EXPECTED_ABI_VERSION),
      expectedDspAbiVersion: formatAbiVersionHex(EXPECTED_DSP_ABI_VERSION),
      fileCount: lock.files.length,
      wasmPresent: Boolean(wasmInfo.hash),
    };
  } catch (err) {
    return {
      applicable: true,
      ok: false,
      reason: err instanceof Error ? err.message : String(err),
      fix: 'gerry wasm ensure',
    };
  }
}

/**
 * Computes the deterministic 5-way SHA-256 truth manifest (`abiHash`, `schemaHash`,
 * `contextHash`, `cookerHash`, `wasmHash`) and runs applicable in-process parity checks.
 * Never fails if optional Rust/Cargo or monorepo scripts are absent outside a monorepo.
 */
export async function computeTruthManifest(options = {}) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const rootDir = resolveCanonicalPath(
    options.root ? resolve(cwd, options.root) : findProjectRoot(cwd),
  );

  const isMonorepo =
    existsSync(resolve(rootDir, 'crates/gerry-abi/src')) ||
    existsSync(resolve(rootDir, 'scripts/gen-schemas.mjs')) ||
    existsSync(resolve(rootDir, 'tools/asset-cooker/cli.mjs'));

  const abiHash = computeAbiHash(rootDir);
  const schemaInfo = computeSchemaHash(rootDir, options);
  const contextInfo = computeContextHash(rootDir, options);
  const cookerInfo = computeCookerHash(rootDir, options);
  const wasmInfo = computeWasmHash(rootDir, options);

  const verifyParity = options.verifyParity !== false;
  const parity = verifyParity
    ? {
        abi: await checkAbiParity(rootDir, options),
        schemas: await checkSchemasParity(rootDir, options),
        context: await checkContextParity(rootDir, options),
        cooker: await checkCookerParity(rootDir, options),
        wasm: checkWasmLockParity(rootDir, wasmInfo),
      }
    : {
        abi: { applicable: false, ok: null, reason: 'Parity verification disabled.' },
        schemas: { applicable: false, ok: null, reason: 'Parity verification disabled.' },
        context: { applicable: false, ok: null, reason: 'Parity verification disabled.' },
        cooker: { applicable: false, ok: null, reason: 'Parity verification disabled.' },
        wasm: { applicable: false, ok: null, reason: 'Parity verification disabled.' },
      };

  const hashes = {
    abiHash,
    schemaHash: schemaInfo.hash,
    contextHash: contextInfo.hash,
    cookerHash: cookerInfo.hash,
    wasmHash: wasmInfo.hash,
  };
  const truthHash = sha256Buffer(Buffer.from(JSON.stringify(canonicalizeJson(hashes)), 'utf8'));

  const ok = Object.values(parity).every((check) => !check.applicable || check.ok !== false);

  return {
    ok,
    schema: 'gerry.truth-manifest/1',
    rootDir,
    isMonorepo,
    truthHash,
    ...hashes,
    sources: {
      schemaSource: schemaInfo.source,
      schemaFileCount: schemaInfo.fileCount,
      contextFileCount: contextInfo.fileCount,
      cookerFileCount: cookerInfo.fileCount,
      wasmFileCount: wasmInfo.fileCount,
      wasmDir: wasmInfo.wasmDir,
    },
    parity,
  };
}
