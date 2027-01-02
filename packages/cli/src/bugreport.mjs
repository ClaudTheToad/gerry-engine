import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GERRY_ABI_LAYOUT_HASH_HEX,
  SIM_CAP_DETERMINISTIC,
} from './abi-constants.generated.mjs';
import {
  EXPECTED_ABI_VERSION,
  EXPECTED_ABI_VERSION_MAJOR,
  EXPECTED_DSP_ABI_VERSION,
  EXPECTED_DSP_ABI_VERSION_MAJOR,
  EXIT_ERROR,
  EXIT_OK,
  formatAbiVersionHex,
} from './constants.mjs';
import { runDoctor } from './doctor.mjs';
import { assertNoPrototypePollution, atomicWriteFile, findProjectRoot } from './fs-utils.mjs';
import { printCliJsonEnvelope, toPosixPath } from './json-envelope.mjs';
import { loadLockFile, parseAbiVersionWord } from './lock.mjs';
import { isPathWithinRoot, loadSchema, validateAgainstSchema } from './scene-validator.mjs';
import { computeTruthManifest } from './truth-index.mjs';
import { getWasmStatus } from './wasm.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const CLI_PKG = require('../package.json');

const SENSITIVE_KEY_RE =
  /^(token|access_?token|refresh_?token|secret|password|passwd|authorization|auth_?header|api_?key|cookie|credentials|private_?key|env|user(name)?|hostname|homedir|home)$/i;

function safeIsFile(filePath) {
  try {
    return Boolean(filePath) && existsSync(filePath) && statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function replaceCaseInsensitiveLiteral(text, needle, replacement) {
  if (!needle || text.length < needle.length) return text;
  const lowerText = text.toLowerCase();
  const lowerNeedle = needle.toLowerCase();
  if (lowerText.length !== text.length) {
    let out = text;
    let idx = out.toLowerCase().indexOf(lowerNeedle);
    while (idx !== -1) {
      out = `${out.slice(0, idx)}${replacement}${out.slice(idx + needle.length)}`;
      idx = out.toLowerCase().indexOf(lowerNeedle, idx + replacement.length);
    }
    return out;
  }
  let pos = 0;
  let idx = lowerText.indexOf(lowerNeedle, pos);
  if (idx === -1) return text;
  let out = '';
  while (idx !== -1) {
    out += text.slice(pos, idx) + replacement;
    pos = idx + needle.length;
    idx = lowerText.indexOf(lowerNeedle, pos);
  }
  return out + text.slice(pos);
}

export function redactSensitiveString(input, options = {}) {
  if (typeof input !== 'string' || input.length === 0) return input;
  let out = input;

  for (const base of [options.projectRoot, options.cwd]) {
    if (!base || typeof base !== 'string') continue;
    const slashNorm = base.replaceAll('\\', '/');
    let end = slashNorm.length;
    while (end > 0 && slashNorm.charCodeAt(end - 1) === 47) {
      end--;
    }
    const normBase = slashNorm.slice(0, end);
    if (normBase.length >= 3) {
      out = replaceCaseInsensitiveLiteral(out, normBase, '.');
      const backBase = normBase.replaceAll('/', '\\');
      if (backBase !== normBase) {
        out = replaceCaseInsensitiveLiteral(out, backBase, '.');
      }
    }
  }

  out = out.replace(/([A-Za-z]:)?[\\/]Users[\\/][^\\/\s"'`]+/g, '<HOME>');
  out = out.replace(/\/home\/[^/\s"'`]+/g, '<HOME>');
  out = out.replace(/\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{10,}\b/g, '[REDACTED]');
  out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, '[REDACTED]');
  out = out.replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]');
  out = out.replace(
    /\b(token|secret|password|passwd|api_?key|authorization)\s*[:=]\s*(['"]?)[^\s"',;]+(\2)/gi,
    '$1=$2[REDACTED]$2',
  );
  out = out.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, '<EMAIL>');
  return out;
}

export function redactBugReportData(value, options = {}) {
  const seen = new WeakSet();
  const visit = (node) => {
    if (typeof node === 'string') {
      return redactSensitiveString(node, options);
    }
    if (node === null || typeof node !== 'object') {
      return node;
    }
    if (seen.has(node)) {
      return '[CIRCULAR]';
    }
    seen.add(node);
    if (Array.isArray(node)) {
      return node.map((item) => visit(item));
    }
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = v === null || v === undefined ? null : '[REDACTED]';
      } else {
        out[k] = visit(v);
      }
    }
    return out;
  };
  return visit(value);
}

export async function inspectSimWasmBuildInfo(wasmDirs = []) {
  const candidates = [];
  for (const dir of wasmDirs) {
    if (!dir || typeof dir !== 'string') continue;
    for (const fileName of [
      'gerry_sim_deterministic.wasm',
      'gerry_sim_baseline.wasm',
      'gerry_sim_simd128.wasm',
    ]) {
      const cand = resolve(dir, fileName);
      if (safeIsFile(cand)) candidates.push({ cand, fileName });
    }
  }

  for (const { cand, fileName } of candidates) {
    try {
      const bytes = readFileSync(cand);
      const mod = await WebAssembly.compile(bytes);
      const inst = await WebAssembly.instantiate(mod, {});
      const ex = inst.exports;
      const abiVersion =
        typeof ex.sim_abi_version === 'function' ? Number(ex.sim_abi_version()) >>> 0 : null;
      const buildCaps =
        typeof ex.sim_build_caps === 'function' ? Number(ex.sim_build_caps()) >>> 0 : null;
      const lo =
        typeof ex.sim_abi_layout_hash_lo === 'function'
          ? Number(ex.sim_abi_layout_hash_lo()) >>> 0
          : null;
      const hi =
        typeof ex.sim_abi_layout_hash_hi === 'function'
          ? Number(ex.sim_abi_layout_hash_hi()) >>> 0
          : null;
      const abiLayoutHash =
        lo !== null && hi !== null
          ? `0x${hi.toString(16).padStart(8, '0')}${lo.toString(16).padStart(8, '0')}`
          : GERRY_ABI_LAYOUT_HASH_HEX;
      const deterministicWasm =
        buildCaps !== null
          ? (buildCaps & SIM_CAP_DETERMINISTIC) !== 0
          : fileName.includes('deterministic');
      return {
        found: true,
        file: fileName,
        wasmPath: cand,
        abiVersion: abiVersion ?? EXPECTED_ABI_VERSION,
        abiLayoutHash,
        buildCaps,
        deterministicWasm,
      };
    } catch {
      // try next candidate
    }
  }

  return {
    found: false,
    file: null,
    wasmPath: null,
    abiVersion: EXPECTED_ABI_VERSION,
    abiLayoutHash: GERRY_ABI_LAYOUT_HASH_HEX,
    buildCaps: null,
    deterministicWasm: false,
  };
}

export function validateBugReport(report, options = {}) {
  assertNoPrototypePollution(report, '/');
  const schema = loadSchema('gerry-bugreport.v1.schema.json', options);
  const res = validateAgainstSchema(report, schema, {
    unknownPropertySeverity: 'error',
  });
  const diagnostics = [...res.diagnostics];
  if (report?.redacted !== true) {
    diagnostics.push({
      code: 'GE_BUGREPORT_UNREDACTED',
      severity: 'error',
      path: '/redacted',
      message: 'gerry.bugreport/1 requires redacted === true.',
      hint: 'Generate bug reports via `gerry bugreport` or redact all user paths and credentials before sharing.',
    });
  }
  return {
    ok: diagnostics.every((d) => d.severity !== 'error'),
    diagnostics,
  };
}

function toSafeRelPath(targetPath, rootDir) {
  if (!targetPath || typeof targetPath !== 'string') return null;
  const abs = resolve(rootDir, targetPath);
  if (isPathWithinRoot(abs, rootDir)) {
    const rel = toPosixPath(relative(rootDir, abs));
    return rel || '.';
  }
  return redactSensitiveString(toPosixPath(abs), { projectRoot: rootDir });
}

export async function generateBugReport(options = {}, deps = {}) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const projectRoot = resolve(options.root ?? options.projectRoot ?? findProjectRoot(cwd));

  let lock = null;
  let lockPathResolved = null;
  try {
    const loaded = loadLockFile(projectRoot, options.lockPath, {
      allowCustomRepo: options.allowCustomRepo,
    });
    lock = loaded.lock;
    lockPathResolved = loaded.lockPath;
  } catch {
    // Missing or invalid lockfile will still be captured in doctor checks
  }

  const doctorResult =
    deps.doctorResult ??
    (await runDoctor({
      cwd,
      projectRoot,
      lockPath: options.lockPath,
      cacheDir: options.cacheDir,
      wasmDir: options.wasmDir,
      mirror: options.mirror,
      bundle: options.bundle,
      url: options.url,
      allowUnattested: options.allowUnattested,
      allowCustomRepo: options.allowCustomRepo,
      offline: options.offline,
      nodeVersion: options.nodeVersion,
      quiet: true,
      env: options.env,
    }));

  const truthResult =
    deps.truthResult ??
    (await computeTruthManifest({
      cwd,
      root: projectRoot,
      wasmDir: options.wasmDir,
      verifyParity: false,
      runCargo: false,
    }));

  let wasmStatus = null;
  try {
    wasmStatus =
      deps.wasmStatus ??
      (await getWasmStatus({
        cwd,
        projectRoot,
        lockPath: options.lockPath,
        cacheDir: options.cacheDir,
        wasmDir: options.wasmDir,
        allowCustomRepo: options.allowCustomRepo,
        quiet: true,
      }));
  } catch {
    wasmStatus = null;
  }

  const candidateWasmDirs = [
    options.wasmDir ? resolve(cwd, options.wasmDir) : null,
    wasmStatus?.cacheDir ?? null,
    options.bundle ? resolve(cwd, options.bundle, 'wasm') : null,
    resolve(projectRoot, 'node_modules/@gerry-engine/abi/wasm'),
    resolve(projectRoot, 'packages/abi/wasm'),
    resolve(__dirname, '../../abi/wasm'),
  ].filter(Boolean);

  const simWasmInfo = deps.simWasmInfo ?? (await inspectSimWasmBuildInfo(candidateWasmDirs));

  let embeddedTrace = null;
  if (options.trace) {
    const absTrace = resolve(cwd, options.trace);
    if (!safeIsFile(absTrace)) {
      throw new Error(`Trace file not found for bugreport: '${absTrace}'.`);
    }
    const rawTrace = JSON.parse(readFileSync(absTrace, 'utf8'));
    assertNoPrototypePollution(rawTrace, absTrace);
    const unwrapped = rawTrace?.schema === 'gerry.bugreport/1' ? rawTrace.trace : rawTrace;
    if (!unwrapped || typeof unwrapped !== 'object') {
      throw new Error(`Trace file '${absTrace}' does not contain a valid gerry.trace/1 payload.`);
    }
    const traceSchema = loadSchema('gerry-trace.v1.schema.json', { rootDir: projectRoot, cwd });
    const traceCheck = validateAgainstSchema(unwrapped, traceSchema, {
      unknownPropertySeverity: 'error',
    });
    if (!traceCheck.ok) {
      throw new Error(
        `Invalid gerry.trace/1 trace in '${absTrace}': ${traceCheck.diagnostics.map((d) => `${d.path}: ${d.message}`).join('; ')}`,
      );
    }
    embeddedTrace = unwrapped;
  }

  const lockSimAbi = lock
    ? parseAbiVersionWord(lock.abiVersion, EXPECTED_ABI_VERSION)
    : simWasmInfo.abiVersion ?? EXPECTED_ABI_VERSION;
  const lockDspAbi = lock
    ? parseAbiVersionWord(lock.dspAbiVersion, EXPECTED_DSP_ABI_VERSION)
    : EXPECTED_DSP_ABI_VERSION;

  const deterministicWasm = Boolean(
    options.deterministicWasm ??
      embeddedTrace?.deterministicWasm ??
      simWasmInfo.deterministicWasm ??
      false,
  );

  const bundleCheck = doctorResult.checks.find((c) => c.name === 'bundle-mode-a');
  const checks = doctorResult.checks.map((c) => ({
    name: String(c.name ?? 'check'),
    status: c.status === 'pass' || c.status === 'warn' || c.status === 'fail' ? c.status : 'warn',
    ...(typeof c.code === 'string' ? { code: c.code } : {}),
    ...(typeof c.detail === 'string' ? { detail: c.detail } : {}),
    ...(typeof c.message === 'string' ? { message: c.message } : {}),
    ...(typeof c.hint === 'string' ? { hint: c.hint } : {}),
  }));

  const errorCount = checks.filter((c) => c.status === 'fail').length;
  const warningCount = checks.filter((c) => c.status === 'warn').length;

  const rawReport = {
    schema: 'gerry.bugreport/1',
    createdAt: new Date().toISOString(),
    redacted: true,
    truthHash: truthResult?.truthHash ?? null,
    ...(options.notes ? { notes: String(options.notes) } : {}),
    abi: {
      abiVersion: lockSimAbi,
      abiVersionHex: formatAbiVersionHex(lockSimAbi),
      abiMajor: (lockSimAbi >>> 16) & 0xffff,
      abiLayoutHash: simWasmInfo.abiLayoutHash ?? GERRY_ABI_LAYOUT_HASH_HEX,
      dspAbiVersion: lockDspAbi,
      dspAbiVersionHex: formatAbiVersionHex(lockDspAbi),
      dspAbiMajor: (lockDspAbi >>> 16) & 0xffff,
      deterministicWasm,
    },
    environment: {
      cliVersion: CLI_PKG.version,
      engineVersion: lock?.engine ?? null,
      nodeVersion: process.version,
      platform: os.platform(),
      arch: os.arch(),
      osRelease: typeof os.release === 'function' ? os.release() : null,
      hostMode: bundleCheck?.hostMode ?? null,
      rootDir: '.',
      lockPath: lockPathResolved ? toSafeRelPath(lockPathResolved, projectRoot) : null,
      bundleDir: options.bundle ? toSafeRelPath(options.bundle, projectRoot) : null,
      entryPath: options.entry ? toSafeRelPath(options.entry, projectRoot) : null,
      scenePath: options.scene ? toSafeRelPath(options.scene, projectRoot) : null,
      crossOriginIsolated: null,
    },
    wasm: {
      wasmDir: wasmStatus?.cacheDir ? toSafeRelPath(wasmStatus.cacheDir, projectRoot) : null,
      statusOk: Boolean(wasmStatus ? wasmStatus.ok : simWasmInfo.found),
      roles: lock?.files
        ? Object.fromEntries(lock.files.map((f) => [f.role, f.name]))
        : undefined,
      missing: wasmStatus?.missing ?? [],
      hashMismatches: wasmStatus?.mismatched ?? [],
      buildCaps: simWasmInfo.buildCaps ?? null,
    },
    diagnostics: {
      ok: Boolean(doctorResult.ok),
      truthOk: typeof truthResult?.ok === 'boolean' ? truthResult.ok : null,
      doctorOk: Boolean(doctorResult.ok),
      errorCount,
      warningCount,
      checks,
    },
    ...(embeddedTrace ? { trace: embeddedTrace } : {}),
  };

  const report = redactBugReportData(rawReport, { projectRoot, cwd });
  report.redacted = true;

  const validation = validateBugReport(report, { rootDir: projectRoot, cwd });
  if (!validation.ok) {
    throw new Error(
      `Generated bugreport failed schema validation: ${validation.diagnostics.map((d) => `${d.path}: ${d.message}`).join('; ')}`,
    );
  }

  let outPath = null;
  if (options.out) {
    outPath = resolve(cwd, options.out);
    atomicWriteFile(outPath, `${JSON.stringify(report, null, 2)}\n`);
  }

  return {
    ok: validation.ok,
    outPath,
    rootDir: projectRoot,
    report,
    diagnostics: validation.diagnostics,
  };
}

export function parseBugReportArgs(argv) {
  let out;
  let bundle;
  let trace;
  let root;
  let lockPath;
  let cacheDir;
  let wasmDir;
  let mirror;
  let url;
  let entry;
  let scene;
  let notes;
  let allowUnattested = false;
  let allowCustomRepo = false;
  let offline = false;
  let json = false;
  let timing = false;
  let quiet = false;
  let help = false;
  const positionals = [];

  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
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
    if (raw === '--quiet' || raw === '-q') {
      quiet = true;
      continue;
    }
    if (raw === '--allow-unattested') {
      allowUnattested = true;
      continue;
    }
    if (raw === '--allow-custom-repo') {
      allowCustomRepo = true;
      continue;
    }
    if (raw === '--offline') {
      offline = true;
      continue;
    }
    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 && raw.startsWith('--') ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx > 0 && raw.startsWith('--') ? raw.slice(eqIdx + 1) : undefined;
    const readVal = (name) => {
      const val = inlineVal !== undefined ? inlineVal : argv[++i];
      if (val === undefined || val === '' || val.startsWith('-')) {
        throw new Error(`Missing or invalid value for ${name}.`);
      }
      return val;
    };

    if (flag === '--out') out = readVal('--out');
    else if (flag === '--bundle') bundle = readVal('--bundle');
    else if (flag === '--trace') trace = readVal('--trace');
    else if (flag === '--root') root = readVal('--root');
    else if (flag === '--lock') lockPath = readVal('--lock');
    else if (flag === '--cache-dir') cacheDir = readVal('--cache-dir');
    else if (flag === '--wasm-dir') wasmDir = readVal('--wasm-dir');
    else if (flag === '--mirror') mirror = readVal('--mirror');
    else if (flag === '--url') url = readVal('--url');
    else if (flag === '--entry') entry = readVal('--entry');
    else if (flag === '--scene') scene = readVal('--scene');
    else if (flag === '--notes') notes = readVal('--notes');
    else if (raw.startsWith('-')) throw new Error(`Unknown flag '${raw}' for 'gerry bugreport'.`);
    else positionals.push(raw);
  }

  return {
    out,
    bundle,
    trace,
    root,
    lockPath,
    cacheDir,
    wasmDir,
    mirror,
    url,
    entry,
    scene,
    notes,
    allowUnattested,
    allowCustomRepo,
    offline,
    json,
    timing,
    quiet,
    help,
    positionals,
  };
}

export async function runBugReportCommand(argv, options = {}) {
  const startedAt = performance.now();
  const wantsJsonFallback = argv.includes('--json') || Boolean(options.json);
  const wantsTimingFallback = argv.includes('--timing') || Boolean(options.timing);

  let parsed;
  try {
    parsed = parseBugReportArgs(argv);
    if (parsed.help) {
      if (!options.quiet && !parsed.json) {
        console.log(
          'Usage: gerry bugreport [--out <path>] [--bundle <distDir>] [--trace <trace.json>] [--entry <entry.ts|mjs>] [--scene <scene.gscene.json>] [--root <dir>] [--lock <path>] [--wasm-dir <dir>] [--url <url>] [--allow-custom-repo] [--timing] [--json]',
        );
      }
      return EXIT_OK;
    }

    const res = await generateBugReport({
      cwd: options.cwd,
      root: parsed.root ?? options.root,
      lockPath: parsed.lockPath ?? options.lockPath,
      cacheDir: parsed.cacheDir ?? options.cacheDir,
      wasmDir: parsed.wasmDir ?? options.wasmDir,
      mirror: parsed.mirror ?? options.mirror,
      bundle: parsed.bundle ?? options.bundle,
      url: parsed.url ?? options.url,
      trace: parsed.trace,
      entry: parsed.entry,
      scene: parsed.scene,
      notes: parsed.notes,
      out: parsed.out,
      allowUnattested: parsed.allowUnattested || options.allowUnattested,
      allowCustomRepo: parsed.allowCustomRepo || options.allowCustomRepo,
      offline: parsed.offline || options.offline,
      nodeVersion: options.nodeVersion,
      env: options.env,
    });

    const summary = {
      schema: res.report.schema,
      redacted: res.report.redacted,
      truthHash: res.report.truthHash,
      abiVersionHex: res.report.abi.abiVersionHex,
      deterministicWasm: res.report.abi.deterministicWasm,
      doctorOk: res.report.diagnostics.doctorOk,
      hasTrace: Boolean(res.report.trace),
      outPath: res.outPath ? toPosixPath(res.outPath, res.rootDir) : null,
      report: res.report,
    };

    if (parsed.json || options.json) {
      printCliJsonEnvelope({
        command: 'bugreport',
        ok: res.ok,
        summary,
        diagnostics: res.diagnostics,
        timing: Boolean(parsed.timing || options.timing),
        durationMs: performance.now() - startedAt,
        baseDir: res.rootDir,
      });
    } else if (!parsed.quiet && !options.quiet) {
      console.log(
        `[gerry] Bug report generated (schema=${res.report.schema}, truthHash=${res.report.truthHash ?? 'null'}, doctorOk=${res.report.diagnostics.doctorOk}, trace=${Boolean(res.report.trace)})${res.outPath ? ` -> ${res.outPath}` : ''}.`,
      );
      if (res.outPath) {
        console.log(
          `[gerry] 1-command deterministic repro: gerry sim --trace ${res.outPath} --assert-determinism --spatial-check --json`,
        );
      }
    }
    return res.ok ? EXIT_OK : EXIT_ERROR;
  } catch (err) {
    if (parsed?.json || wantsJsonFallback) {
      printCliJsonEnvelope({
        command: 'bugreport',
        ok: false,
        summary: null,
        diagnostics: [
          {
            code: 'GE_BUGREPORT_ERROR',
            severity: 'error',
            path: '/',
            message: err instanceof Error ? err.message : String(err),
          },
        ],
        timing: Boolean(parsed?.timing || wantsTimingFallback),
        durationMs: performance.now() - startedAt,
        baseDir: parsed?.root ? resolve(options.cwd ?? process.cwd(), parsed.root) : options.cwd ?? process.cwd(),
      });
      return EXIT_ERROR;
    }
    throw err;
  }
}
