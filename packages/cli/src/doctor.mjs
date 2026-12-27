import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { EXPECTED_ABI_VERSION, SEMVER_RE } from './constants.mjs';
import { findProjectRoot, resolveSafeArtifactPath, sha256File } from './fs-utils.mjs';
import { loadGerryConfig, loadLockFile, parseAbiVersionWord, resolveWasmCacheDir } from './lock.mjs';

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

  // 3. Lockfile & package.json parity
  let lock = null;
  let lockPath = null;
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

    for (const file of lock.files) {
      const filePath = resolveSafeArtifactPath(wasmDir, file.name);
      if (!filePath || !existsSync(filePath)) {
        missingFiles.push(file.name);
        continue;
      }
      if (file.sha256) {
        const actualSha = await sha256File(filePath);
        if (actualSha !== file.sha256) {
          hashMismatches.push(`${file.name} (${actualSha.slice(0, 8)} != ${file.sha256.slice(0, 8)})`);
          continue;
        }
      }
      const expectedAbi = file.role === 'audio-dsp' ? expectedDspAbi : expectedSimAbi;
      try {
        const abiRes = await inspectWasmAbiExport(filePath, expectedAbi);
        if (!abiRes.ok) {
          abiFailures.push(
            `${file.name}: ${abiRes.symbol ?? 'missing'} = ${abiRes.actual !== null ? `0x${abiRes.actual.toString(16)}` : 'null'} != 0x${expectedAbi.toString(16)}`,
          );
        }
      } catch (err) {
        // Relaxed-SIMD modules may fail WebAssembly.Module compilation on non-relaxed-simd hosts/flags
        if (file.role === 'sim-relaxed') {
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
        detail: `All ${lock.files.length} Wasm binaries present in '${wasmDir}'.`,
      });
    }

    if (abiFailures.length > 0) {
      checks.push({
        name: 'abi-version',
        status: 'fail',
        detail: `ABI handshake mismatch: ${abiFailures.join('; ')}`,
      });
    } else if (missingFiles.length < lock.files.length) {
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
