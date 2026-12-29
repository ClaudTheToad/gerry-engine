import { EXIT_ERROR, EXIT_INTEGRITY_MISMATCH, EXIT_OFFLINE, EXIT_OK } from './constants.mjs';
import {
  buildCookerArgs,
  cookBundle,
  cookScene,
  resolveAssetCookerPath,
  runCookCommand,
  validateSceneManifest,
} from './cook.mjs';
import {
  extractStaticModuleSpecifiers,
  inspectDistBundle,
  resolveExpectedAbiForRole,
  runDoctor,
} from './doctor.mjs';
import { resolveSafeArtifactName, resolveSafeArtifactPath, sha256Buffer, sha256File } from './fs-utils.mjs';
import {
  EMBEDDED_MANIFEST_PATH,
  buildLockFromManifest,
  loadEmbeddedReleaseManifest,
  loadGerryConfig,
  loadLockFile,
  resolveWasmCacheDir,
  selectFilesForMode,
  validateLockFile,
} from './lock.mjs';
import { upgradeProject } from './upgrade.mjs';
import {
  WasmDownloadError,
  WasmIntegrityError,
  WasmOfflineError,
  buildGhAttestationArgs,
  copyVerifiedMirrorFile,
  downloadVerifiedFile,
  ensureWasm,
  fetchWasm,
  getWasmStatus,
  resolveMirrorSource,
  validateDownloadUrl,
  verifyAttestation,
  verifyWasm,
} from './wasm.mjs';

export {
  EMBEDDED_MANIFEST_PATH,
  EXIT_ERROR,
  EXIT_INTEGRITY_MISMATCH,
  EXIT_OFFLINE,
  EXIT_OK,
  WasmDownloadError,
  WasmIntegrityError,
  WasmOfflineError,
  buildCookerArgs,
  buildGhAttestationArgs,
  buildLockFromManifest,
  cookBundle,
  cookScene,
  copyVerifiedMirrorFile,
  downloadVerifiedFile,
  ensureWasm,
  extractStaticModuleSpecifiers,
  fetchWasm,
  getWasmStatus,
  inspectDistBundle,
  loadEmbeddedReleaseManifest,
  loadGerryConfig,
  loadLockFile,
  resolveAssetCookerPath,
  resolveExpectedAbiForRole,
  resolveMirrorSource,
  resolveSafeArtifactName,
  resolveSafeArtifactPath,
  resolveWasmCacheDir,
  runCookCommand,
  runDoctor,
  selectFilesForMode,
  sha256Buffer,
  sha256File,
  upgradeProject,
  validateDownloadUrl,
  validateLockFile,
  validateSceneManifest,
  verifyAttestation,
  verifyWasm,
};

function printHelp() {
  console.log(`Gerry Engine CLI (gerry)

Usage:
  gerry wasm ensure [options]      Ensure pinned Wasm binaries exist in local cache (fetch if missing)
  gerry wasm fetch [options]       Force re-download and SHA-256 verification of pinned Wasm binaries
  gerry wasm verify [options]      Verify local Wasm SHA-256 hashes (and Sigstore attestation with --attestation)
  gerry wasm status [options]      Show gerry.lock.json, cache dir, mirror/offline env, and file checksums
  gerry cook scene <scene.gscene.json> [--root <dir>] [--bundle [<out.gscnb>]] [--json]  Validate (and optionally pack) gerry.scene/1
  gerry cook bundle <scene.gscene.json> [--out <out.gscnb>] [--root <dir>] [--json]     Pack gerry.scene/1 + assets into .gscnb
  gerry cook <collision|vat|mesh> <in> <out> [options]          Run offline asset cooker pipeline
  gerry upgrade [--to <X.Y.Z>]     Upgrade @gerry-engine/* pins and gerry.lock.json in lockstep
  gerry doctor [--url <http://...>] [--bundle <distDir>] [--max-entry-bytes <N>]  Check Node, headers, lock, ABI & Mode A bundle

Options:
  --lock <path>           Path to gerry.lock.json
  --cache-dir <dir>       Override Wasm cache directory
  --mirror <url|dir>      Override GERRY_WASM_MIRROR
  --bundle <path|dir>     Sigstore bundle (.sigstore.json) for 'wasm', or dist dir for 'doctor'
  --max-entry-bytes <N>   Override Mode A eager startup JS byte budget (default 163840) for 'doctor --bundle'
  --attestation           Require Sigstore provenance verification via gh attestation verify
  --allow-unattested      Skip mandatory attestation in strict/CI mode
  --offline               Forbid network requests (equivalent to GERRY_OFFLINE=1)
  --strict                Enforce strict attestation & HTTPS verification (equivalent to GERRY_STRICT=1)
  --to <X.Y.Z>            Target version for 'gerry upgrade'
  --no-fetch              Skip downloading Wasm during 'gerry upgrade'
  --force                 Force re-download or cross-minor upgrade
  --json                  Emit machine-readable JSON output
  --quiet                 Suppress informational logs
  -h, --help              Show this help message`);
}

function readOptionValue(argv, index, flagName, inlineValue) {
  const val = inlineValue !== undefined ? inlineValue : argv[index + 1];
  if (val === undefined || val === '' || val.startsWith('-')) {
    throw new Error(`Missing or invalid value for ${flagName}`);
  }
  return { val, consumedNext: inlineValue === undefined };
}

export function parseCliArgs(argv) {
  const opts = {
    positionals: [],
    lockPath: undefined,
    cacheDir: undefined,
    mirror: undefined,
    bundlePath: undefined,
    maxEntryBytes: undefined,
    url: undefined,
    to: undefined,
    manifestPath: undefined,
    attestation: false,
    allowUnattested: false,
    offline: false,
    strict: false,
    force: false,
    noFetch: false,
    dryRun: false,
    json: false,
    quiet: false,
    help: false,
    version: false,
  };

  let i = argv[0] === '--' ? 1 : 0;
  for (; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
      continue;
    }
    if (raw === '--version' || raw === '-v') {
      opts.version = true;
      continue;
    }
    if (raw === '--attestation') {
      opts.attestation = true;
      continue;
    }
    if (raw === '--allow-unattested') {
      opts.allowUnattested = true;
      continue;
    }
    if (raw === '--offline') {
      opts.offline = true;
      continue;
    }
    if (raw === '--strict') {
      opts.strict = true;
      continue;
    }
    if (raw === '--force') {
      opts.force = true;
      continue;
    }
    if (raw === '--no-fetch') {
      opts.noFetch = true;
      continue;
    }
    if (raw === '--dry-run') {
      opts.dryRun = true;
      continue;
    }
    if (raw === '--json') {
      opts.json = true;
      continue;
    }
    if (raw === '--quiet' || raw === '-q') {
      opts.quiet = true;
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 ? raw.slice(0, eqIdx) : raw;
    const inlineValue = eqIdx > 0 ? raw.slice(eqIdx + 1) : undefined;

    const assign = (key) => {
      const { val, consumedNext } = readOptionValue(argv, i, flag, inlineValue);
      opts[key] = val;
      if (consumedNext) i++;
    };

    if (flag === '--lock') assign('lockPath');
    else if (flag === '--cache-dir') assign('cacheDir');
    else if (flag === '--mirror') assign('mirror');
    else if (flag === '--bundle') assign('bundlePath');
    else if (flag === '--max-entry-bytes') {
      const { val, consumedNext } = readOptionValue(argv, i, flag, inlineValue);
      if (!/^[1-9]\d*$/.test(val)) {
        throw new Error(`Invalid integer value for --max-entry-bytes: '${val}'. Expected positive integer.`);
      }
      opts.maxEntryBytes = Number(val);
      if (consumedNext) i++;
    } else if (flag === '--url') assign('url');
    else if (flag === '--to') assign('to');
    else if (flag === '--manifest') assign('manifestPath');
    else if (raw.startsWith('-')) {
      throw new Error(`Unknown CLI flag '${raw}'.`);
    } else {
      opts.positionals.push(raw);
    }
  }
  return opts;
}

export async function runCli(argv, deps = {}) {
  const startIdx = argv[0] === '--' ? 1 : 0;
  if (argv[startIdx] === 'cook') {
    try {
      return await runCookCommand(argv.slice(startIdx + 1), deps);
    } catch (err) {
      const exitCode =
        err && typeof err === 'object' && 'exitCode' in err && typeof err.exitCode === 'number'
          ? err.exitCode
          : EXIT_ERROR;
      console.error(`[gerry] ${err instanceof Error ? err.message : String(err)}`);
      return exitCode;
    }
  }

  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    console.error(`[gerry] ${err instanceof Error ? err.message : String(err)}`);
    return EXIT_ERROR;
  }

  if (opts.version) {
    const manifest = loadEmbeddedReleaseManifest();
    console.log(manifest.engine);
    return EXIT_OK;
  }

  if (opts.help || opts.positionals.length === 0) {
    printHelp();
    return EXIT_OK;
  }

  const [cmd, sub] = opts.positionals;
  const ctxOpts = {
    ...deps,
    lockPath: opts.lockPath,
    cacheDir: opts.cacheDir,
    mirror: opts.mirror,
    bundlePath: opts.bundlePath,
    attestation: opts.attestation,
    allowUnattested: opts.allowUnattested,
    offline: opts.offline,
    strict: opts.strict,
    force: opts.force,
    quiet: opts.quiet || opts.json,
  };

  try {
    if (cmd === 'wasm') {
      if (sub === 'ensure') {
        const res = await ensureWasm(ctxOpts);
        if (opts.json) console.log(JSON.stringify(res, null, 2));
        return EXIT_OK;
      }
      if (sub === 'fetch') {
        const res = await fetchWasm(ctxOpts);
        if (opts.json) console.log(JSON.stringify(res, null, 2));
        return EXIT_OK;
      }
      if (sub === 'verify') {
        const res = await verifyWasm(ctxOpts);
        if (opts.json) {
          console.log(JSON.stringify(res, null, 2));
        } else if (!opts.quiet) {
          console.log(`[gerry] Verified ${res.files.length} Wasm binary SHA-256 hashes in '${res.wasmDir}'.`);
        }
        return EXIT_OK;
      }
      if (sub === 'status') {
        const status = await getWasmStatus(ctxOpts);
        if (opts.json) {
          console.log(JSON.stringify(status, null, 2));
        } else {
          console.log(`Engine: ${status.engine} (${status.tag}) [${status.repo}]`);
          console.log(`Wasm Dir: ${status.wasmDir}`);
          for (const f of status.files) {
            const mark = f.present ? (f.shaMatch ? 'OK' : 'MISMATCH') : 'MISSING';
            console.log(`  - ${f.name} [${f.role}]: ${mark} (${f.actualBytes} B)`);
          }
        }
        return EXIT_OK;
      }
      throw new Error(`Unknown 'gerry wasm' subcommand '${sub ?? ''}'. Expected ensure|fetch|verify|status.`);
    }

    if (cmd === 'upgrade') {
      const res = await upgradeProject({
        ...ctxOpts,
        to: opts.to,
        manifestPath: opts.manifestPath,
        noFetch: opts.noFetch,
        dryRun: opts.dryRun,
      });
      if (opts.json) console.log(JSON.stringify(res, null, 2));
      return EXIT_OK;
    }

    if (cmd === 'doctor') {
      const res = await runDoctor({
        ...ctxOpts,
        url: opts.url,
        bundleDir: opts.bundlePath,
        maxEntryBytes: opts.maxEntryBytes,
      });
      if (opts.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        for (const c of res.checks) {
          console.log(`[${c.status.toUpperCase()}] ${c.name}: ${c.detail}`);
          if (c.name === 'bundle-entry-size' && Array.isArray(c.data?.entries) && c.data.entries.length > 0) {
            console.log(`  Top eager chunks (${c.data.totalEntryBytes} B / ${c.data.maxEntryBytes} B):`);
            for (const entry of c.data.entries.slice(0, 15)) {
              console.log(`    - ${entry.file}: ${entry.bytes} B (${Number(entry.percent).toFixed(1)}%)`);
            }
          }
        }
      }
      return res.ok ? EXIT_OK : EXIT_ERROR;
    }

    throw new Error(`Unknown command '${cmd}'. Run 'gerry --help' for usage.`);
  } catch (err) {
    if (err instanceof WasmIntegrityError) {
      console.error(`[gerry] INTEGRITY ERROR: ${err.message}`);
      return EXIT_INTEGRITY_MISMATCH;
    }
    if (err instanceof WasmOfflineError) {
      console.error(`[gerry] OFFLINE ERROR: ${err.message}`);
      return EXIT_OFFLINE;
    }
    const exitCode =
      err && typeof err === 'object' && 'exitCode' in err && typeof err.exitCode === 'number'
        ? err.exitCode
        : EXIT_ERROR;
    console.error(`[gerry] ${err instanceof Error ? err.message : String(err)}`);
    return exitCode;
  }
}
