import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  generateBugReport,
  redactBugReportData,
  runBugReportCommand,
  validateBugReport,
} from './bugreport.mjs';
import { EXIT_ERROR, EXIT_INTEGRITY_MISMATCH, EXIT_OFFLINE, EXIT_OK } from './constants.mjs';
import {
  buildCookerArgs,
  cookBundle,
  cookScene,
  resolveAssetCookerPath,
  runCookCommand,
  runCookProgrammatic,
  validateSceneManifest,
} from './cook.mjs';
import {
  diagnoseError,
  lookupDocs,
  queryDeepTheoryBridge,
  querySchemaPointer,
} from './docs-lookup.mjs';
import {
  extractStaticModuleSpecifiers,
  inspectDistBundle,
  resolveExpectedAbiForRole,
  runDoctor,
} from './doctor.mjs';
import { findProjectRoot, resolveSafeArtifactName, resolveSafeArtifactPath, sha256Buffer, sha256File } from './fs-utils.mjs';
import { inspectAssetOrScene, inspectSceneObject, runInspectCommand } from './inspect.mjs';
import {
  buildCliJsonEnvelope,
  canonicalizeJson,
  normalizeSummaryPaths,
  printCliJsonEnvelope,
  toPosixPath,
} from './json-envelope.mjs';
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
import { assertNoPrototypePollution, patchSceneFile } from './scene-patch.mjs';
import {
  isPathWithinRoot,
  loadManifestShapeNamesPassive,
  loadSchema,
  resolveCanonicalPath,
  validateAgainstSchema,
  validateSceneDocument,
} from './scene-validator.mjs';
import {
  parseSimArgs,
  resolveHeadlessGameplayModule,
  runSim,
  runSimCommand,
} from './sim.mjs';
import { diffTraces } from './trace-diff.mjs';
import { computeTruthManifest } from './truth-index.mjs';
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

const __dirname = dirname(fileURLToPath(import.meta.url));

export {
  EMBEDDED_MANIFEST_PATH,
  EXIT_ERROR,
  EXIT_INTEGRITY_MISMATCH,
  EXIT_OFFLINE,
  EXIT_OK,
  WasmDownloadError,
  WasmIntegrityError,
  WasmOfflineError,
  assertNoPrototypePollution,
  buildCliJsonEnvelope,
  buildCookerArgs,
  buildGhAttestationArgs,
  buildLockFromManifest,
  canonicalizeJson,
  computeTruthManifest,
  cookBundle,
  cookScene,
  copyVerifiedMirrorFile,
  diagnoseError,
  diffTraces,
  downloadVerifiedFile,
  ensureWasm,
  extractStaticModuleSpecifiers,
  fetchWasm,
  generateBugReport,
  getWasmStatus,
  inspectAssetOrScene,
  inspectDistBundle,
  inspectSceneObject,
  loadEmbeddedReleaseManifest,
  loadGerryConfig,
  loadLockFile,
  loadManifestShapeNamesPassive,
  loadSchema,
  lookupDocs,
  normalizeSummaryPaths,
  parseSimArgs,
  patchSceneFile,
  printCliJsonEnvelope,
  queryDeepTheoryBridge,
  querySchemaPointer,
  redactBugReportData,
  resolveAssetCookerPath,
  resolveExpectedAbiForRole,
  resolveHeadlessGameplayModule,
  resolveMirrorSource,
  resolveSafeArtifactName,
  resolveSafeArtifactPath,
  resolveWasmCacheDir,
  runBugReportCommand,
  runCookCommand,
  runCookProgrammatic,
  runDocCommand,
  runDoctor,
  runInspectCommand,
  runSceneCommand,
  runSim,
  runSimCommand,
  runTraceCommand,
  selectFilesForMode,
  sha256Buffer,
  sha256File,
  toPosixPath,
  upgradeProject,
  validateAgainstSchema,
  validateBugReport,
  validateDownloadUrl,
  validateLockFile,
  validateSceneDocument,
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
  gerry cook scene <scene.gscene.json> [--root <dir>] [--bundle [<out.gscnb>]] [--manifest <path>] [--strict] [--timing] [--json]
  gerry cook bundle <scene.gscene.json> [--out <out.gscnb>] [--root <dir>] [--manifest <path>] [--strict] [--timing] [--json]
  gerry cook <collision|vat|mesh|ktx2|gltf> <in> <out> [options] [--timing] [--json]
  gerry cook self-test [--timing] [--json]
  gerry inspect <scene.gscene.json|.gscnb|.glb|.gcol|.ktx2|.vat.json> [--root <dir>] [--entity <id>] [--kind <k>] [--aabb <minX,minY,minZ,maxX,maxY,maxZ>] [--strict] [--timing] [--json]
  gerry sim <entry.ts|mjs> [--scene <path>] [--ticks <N>] [--seed <N>] [--dim <2|3>] [--trace <in>] [--record <out>] [--assert-determinism] [--spatial-check] [--audio-dsp] [--strict] [--timing] [--json]
  gerry doc <truth|lookup|schema|diagnose> [args] [--root <dir>] [--timing] [--json]
  gerry scene patch <scene.gscene.json> (--op <json> | --ops <json> | --ops-file <path>) [--root <dir>] [--dry-run] [--strict] [--timing] [--json]
  gerry trace diff <traceA.json> <traceB.json> [--root <dir>] [--assert-identical] [--strict] [--timing] [--json]
  gerry visual|live|mcp [args]     Optional @gerry-engine/mcp dispatchers (lazy-loaded if installed)
  gerry upgrade [--to <X.Y.Z>] [--migrate-abi] [--dry-run]  Upgrade @gerry-engine/* pins and gerry.lock.json in lockstep
  gerry doctor [--url <http://...>] [--bundle <distDir>] [--max-entry-bytes <N>] [--timing] [--json]
  gerry bugreport [--out <path>] [--bundle <distDir>] [--trace <trace.json>] [--timing] [--json]

Options:
  --lock <path>           Path to gerry.lock.json
  --cache-dir <dir>       Override Wasm cache directory
  --mirror <url|dir>      Override GERRY_WASM_MIRROR
  --bundle <path|dir>     Sigstore bundle (.sigstore.json) for 'wasm', or dist dir for 'doctor'
  --max-entry-bytes <N>   Override Mode A eager startup JS byte budget (default 163840) for 'doctor --bundle'
  --attestation           Require Sigstore provenance verification via gh attestation verify
  --allow-unattested      Skip mandatory attestation in strict/CI mode
  --allow-custom-repo     Allow custom Wasm release repo URLs in gerry.lock.json (disabled by default)
  --migrate-abi           Confirm crossing an ABI major version boundary in 'gerry upgrade'
  --offline               Forbid network requests (equivalent to GERRY_OFFLINE=1)
  --strict                Enforce strict verification / promote scene & spatial warnings to errors
  --to <X.Y.Z>            Target version for 'gerry upgrade'
  --no-fetch              Skip downloading Wasm during 'gerry upgrade'
  --force                 Force re-download or cross-minor upgrade
  --timing                Include wall-clock timing metrics in --json output
  --json                  Emit canonical machine-readable JSON output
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
    allowCustomRepo: false,
    migrateAbi: false,
    offline: false,
    strict: false,
    force: false,
    noFetch: false,
    dryRun: false,
    timing: false,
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
    if (raw === '--allow-custom-repo') {
      opts.allowCustomRepo = true;
      continue;
    }
    if (raw === '--migrate-abi') {
      opts.migrateAbi = true;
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
    if (raw === '--timing') {
      opts.timing = true;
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

function readSubcmdFlagValue(args, idx, flag, inlineVal) {
  const val = inlineVal !== undefined ? inlineVal : args[idx + 1];
  if (val === undefined || val === '' || (inlineVal === undefined && val.startsWith('--'))) {
    throw new Error(`Missing or invalid value for ${flag}.`);
  }
  return { val, consumedNext: inlineVal === undefined };
}

async function runDocCommand(argv, options = {}) {
  const startedAt = performance.now();
  const [sub, ...rest] = argv;
  const wantsJson = rest.includes('--json') || Boolean(options.json);
  const wantsTiming = rest.includes('--timing') || Boolean(options.timing);
  const cwd = resolve(options.cwd ?? process.cwd());

  if (!sub || sub === '--help' || sub === '-h') {
    if (!options.quiet && !wantsJson) {
      console.log(`Usage:
  gerry doc truth [--root <dir>] [--no-cargo] [--fast] [--timing] [--json]
  gerry doc lookup <query> [--root <dir>] [--limit <N>] [--deep-theory] [--no-ast] [--timing] [--json]
  gerry doc schema <pointerOrRef> [--schema <name>] [--root <dir>] [--no-refs] [--timing] [--json]
  gerry doc diagnose <codeOrMessage> [--root <dir>] [--limit <N>] [--deep-theory] [--timing] [--json]`);
    }
    return EXIT_OK;
  }

  let root;
  let schema;
  let limit;
  let noCargo = false;
  let fast = false;
  let deepTheory = false;
  let noAst = false;
  let noRefs = false;
  let json = Boolean(options.json);
  let timing = Boolean(options.timing);
  let quiet = Boolean(options.quiet);
  let help = false;
  const positionals = [];

  try {
    let afterDoubleDash = false;
    for (let i = 0; i < rest.length; i++) {
      const raw = rest[i];
      if (!afterDoubleDash && raw === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (afterDoubleDash) {
        positionals.push(raw);
        continue;
      }
      if (raw === '--help' || raw === '-h') {
        help = true;
        continue;
      }
      if (raw === '--json') { json = true; continue; }
      if (raw === '--timing') { timing = true; continue; }
      if (raw === '--quiet' || raw === '-q') { quiet = true; continue; }
      if (raw === '--no-cargo') { noCargo = true; continue; }
      if (raw === '--fast') { fast = true; continue; }
      if (raw === '--deep-theory') { deepTheory = true; continue; }
      if (raw === '--no-ast') { noAst = true; continue; }
      if (raw === '--no-refs') { noRefs = true; continue; }

      const eqIdx = raw.indexOf('=');
      const flag = eqIdx > 0 && raw.startsWith('--') ? raw.slice(0, eqIdx) : raw;
      const inlineVal = eqIdx > 0 && raw.startsWith('--') ? raw.slice(eqIdx + 1) : undefined;
      if (flag === '--root') {
        const r = readSubcmdFlagValue(rest, i, flag, inlineVal);
        root = r.val;
        if (r.consumedNext) i++;
      } else if (flag === '--schema') {
        const r = readSubcmdFlagValue(rest, i, flag, inlineVal);
        schema = r.val;
        if (r.consumedNext) i++;
      } else if (flag === '--limit') {
        const r = readSubcmdFlagValue(rest, i, flag, inlineVal);
        if (!/^[1-9]\d*$/.test(r.val)) {
          throw new Error(`Invalid positive integer for --limit: '${r.val}'.`);
        }
        limit = Number(r.val);
        if (r.consumedNext) i++;
      } else if (raw.startsWith('-')) {
        throw new Error(`Unknown flag '${raw}' for 'gerry doc ${sub}'.`);
      } else {
        positionals.push(raw);
      }
    }

    if (help) {
      if (!quiet && !json) {
        console.log(`Usage: gerry doc ${sub} ... [--root <dir>] [--timing] [--json]`);
      }
      return EXIT_OK;
    }

    const baseDir = root ? resolve(cwd, root) : findProjectRoot(cwd);

    if (sub === 'truth') {
      if (positionals.length > 0) {
        throw new Error(`'gerry doc truth' does not accept positional arguments.`);
      }
      const res = await computeTruthManifest({
        cwd,
        root,
        runCargo: !noCargo,
        fast,
      });
      const diags = [];
      for (const [name, check] of Object.entries(res.parity)) {
        if (check.applicable && check.ok === false) {
          diags.push({
            code: `GE_TRUTH_PARITY_${name.toUpperCase()}`,
            severity: 'error',
            path: '/',
            message: check.reason ?? `Truth parity check '${name}' failed.`,
            ...(check.fix ? { hint: check.fix } : {}),
          });
        }
      }
      if (json) {
        printCliJsonEnvelope({
          command: 'doc truth',
          ok: res.ok,
          summary: res,
          diagnostics: diags,
          timing,
          durationMs: performance.now() - startedAt,
          baseDir: res.rootDir,
        });
      } else if (!quiet) {
        console.log(`[gerry] Truth manifest ok=${res.ok} truthHash=${res.truthHash}`);
      }
      return res.ok ? EXIT_OK : EXIT_ERROR;
    }

    if (sub === 'lookup') {
      if (positionals.length === 0) {
        throw new Error(`Missing query for 'gerry doc lookup <query>'.`);
      }
      const query = positionals.join(' ');
      const res = lookupDocs(query, {
        cwd,
        root,
        limit,
        deepTheory,
        includeAst: !noAst,
      });
      if (json) {
        printCliJsonEnvelope({
          command: 'doc lookup',
          ok: true,
          summary: res,
          diagnostics: [],
          timing,
          durationMs: performance.now() - startedAt,
          baseDir: res.rootDir,
        });
      } else if (!quiet) {
        console.log(`[gerry] Found ${res.hits.length}/${res.totalHits} doc hit(s) for '${query}'.`);
        for (const h of res.hits) {
          console.log(`  [${h.kind}] ${h.source} :: ${h.heading}`);
        }
      }
      return EXIT_OK;
    }

    if (sub === 'schema') {
      if (positionals.length !== 1) {
        throw new Error(`'gerry doc schema' expects 1 <pointerOrRef> argument.`);
      }
      const res = querySchemaPointer(positionals[0], {
        cwd,
        root,
        schema,
        resolveRefs: !noRefs,
      });
      const diags = res.ok
        ? []
        : [
            {
              code: 'GE_SCHEMA_POINTER_NOT_FOUND',
              severity: 'error',
              path: res.pointer,
              message: res.error ?? `Schema pointer '${res.pointer}' not found.`,
            },
          ];
      if (json) {
        printCliJsonEnvelope({
          command: 'doc schema',
          ok: res.ok,
          summary: res,
          diagnostics: diags,
          timing,
          durationMs: performance.now() - startedAt,
          baseDir,
        });
      } else if (!quiet) {
        console.log(JSON.stringify(res, null, 2));
      }
      return res.ok ? EXIT_OK : EXIT_ERROR;
    }

    if (sub === 'diagnose') {
      if (positionals.length === 0) {
        throw new Error(`Missing error code or message for 'gerry doc diagnose <codeOrMessage>'.`);
      }
      const query = positionals.join(' ');
      const res = diagnoseError(query, { cwd, root, limit, deepTheory });
      if (json) {
        printCliJsonEnvelope({
          command: 'doc diagnose',
          ok: true,
          summary: res,
          diagnostics: [],
          timing,
          durationMs: performance.now() - startedAt,
          baseDir,
        });
      } else if (!quiet) {
        console.log(`[gerry] Diagnosed ${res.matches.length} error node(s) (source=${res.source}).`);
        for (const m of res.matches) {
          console.log(`  ${m.code} [${m.severity}]: ${m.fixRecipe}`);
        }
      }
      return EXIT_OK;
    }

    throw new Error(`Unknown 'gerry doc' subcommand '${sub}'. Expected truth|lookup|schema|diagnose.`);
  } catch (err) {
    if (wantsJson) {
      printCliJsonEnvelope({
        command: sub ? `doc ${sub}` : 'doc',
        ok: false,
        summary: null,
        diagnostics: [
          {
            code: 'GE_DOC_ERROR',
            severity: 'error',
            path: '/',
            message: err instanceof Error ? err.message : String(err),
          },
        ],
        timing: wantsTiming,
        durationMs: performance.now() - startedAt,
        baseDir: root ? resolve(cwd, root) : cwd,
      });
      return EXIT_ERROR;
    }
    throw err;
  }
}

async function runSceneCommand(argv, options = {}) {
  const startedAt = performance.now();
  const [sub, ...rest] = argv;
  const wantsJson = rest.includes('--json') || Boolean(options.json);
  const wantsTiming = rest.includes('--timing') || Boolean(options.timing);
  const cwd = resolve(options.cwd ?? process.cwd());

  if (!sub || sub === '--help' || sub === '-h') {
    if (!options.quiet && !wantsJson) {
      console.log(
        'Usage: gerry scene patch <scene.gscene.json> (--op <json> | --ops <json> | --ops-file <path>) [--root <dir>] [--manifest <path>] [--dry-run] [--strict] [--reject-overlaps] [--timing] [--json]',
      );
    }
    return EXIT_OK;
  }

  let root;
  try {
    if (sub !== 'patch') {
      throw new Error(`Unknown 'gerry scene' subcommand '${sub}'. Expected 'patch'.`);
    }
    let manifest;
    let opsFile;
    let dryRun = false;
    let strict = Boolean(options.strict);
    let rejectOverlaps = false;
    let json = Boolean(options.json);
    let timing = Boolean(options.timing);
    let quiet = Boolean(options.quiet);
    let help = false;
    const ops = [];
    const positionals = [];
    let afterDoubleDash = false;

    for (let i = 0; i < rest.length; i++) {
      const raw = rest[i];
      if (!afterDoubleDash && raw === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (afterDoubleDash) {
        positionals.push(raw);
        continue;
      }
      if (raw === '--help' || raw === '-h') { help = true; continue; }
      if (raw === '--json') { json = true; continue; }
      if (raw === '--timing') { timing = true; continue; }
      if (raw === '--quiet' || raw === '-q') { quiet = true; continue; }
      if (raw === '--dry-run') { dryRun = true; continue; }
      if (raw === '--strict') { strict = true; continue; }
      if (raw === '--reject-overlaps') { rejectOverlaps = true; continue; }

      const eqIdx = raw.indexOf('=');
      const flag = eqIdx > 0 && raw.startsWith('--') ? raw.slice(0, eqIdx) : raw;
      const inlineVal = eqIdx > 0 && raw.startsWith('--') ? raw.slice(eqIdx + 1) : undefined;
      if (flag === '--root') {
        const r = readSubcmdFlagValue(rest, i, flag, inlineVal);
        root = r.val;
        if (r.consumedNext) i++;
      } else if (flag === '--manifest') {
        const r = readSubcmdFlagValue(rest, i, flag, inlineVal);
        manifest = r.val;
        if (r.consumedNext) i++;
      } else if (flag === '--ops-file') {
        const r = readSubcmdFlagValue(rest, i, flag, inlineVal);
        opsFile = r.val;
        if (r.consumedNext) i++;
      } else if (flag === '--op') {
        const r = readSubcmdFlagValue(rest, i, flag, inlineVal);
        ops.push(JSON.parse(r.val));
        if (r.consumedNext) i++;
      } else if (flag === '--ops') {
        const r = readSubcmdFlagValue(rest, i, flag, inlineVal);
        const parsedOps = JSON.parse(r.val);
        if (Array.isArray(parsedOps)) ops.push(...parsedOps);
        else ops.push(parsedOps);
        if (r.consumedNext) i++;
      } else if (raw.startsWith('-')) {
        throw new Error(`Unknown flag '${raw}' for 'gerry scene patch'.`);
      } else {
        positionals.push(raw);
      }
    }

    if (help) {
      if (!quiet && !json) {
        console.log(
          'Usage: gerry scene patch <scene.gscene.json> (--op <json> | --ops <json> | --ops-file <path>) [--root <dir>] [--manifest <path>] [--dry-run] [--strict] [--reject-overlaps] [--timing] [--json]',
        );
      }
      return EXIT_OK;
    }

    if (positionals.length !== 1) {
      throw new Error(`'gerry scene patch' expects 1 <scene.gscene.json> path, got ${positionals.length}.`);
    }

    if (opsFile) {
      const absOpsFile = resolve(cwd, opsFile);
      if (root) {
        const rootDir = resolveCanonicalPath(resolve(cwd, root));
        if (!isPathWithinRoot(absOpsFile, rootDir)) {
          throw new Error(`Refusing --ops-file outside --root boundary (${rootDir}): ${absOpsFile}`);
        }
      }
      if (!existsSync(absOpsFile) || !statSync(absOpsFile).isFile()) {
        throw new Error(`Operations file not found: '${absOpsFile}'.`);
      }
      const parsedFile = JSON.parse(readFileSync(absOpsFile, 'utf8'));
      if (Array.isArray(parsedFile)) ops.push(...parsedFile);
      else ops.push(parsedFile);
    }

    const res = await patchSceneFile(positionals[0], ops, {
      cwd,
      root,
      manifest,
      dryRun,
      strict,
      rejectOverlaps,
    });

    if (json) {
      const { diagnostics: resDiags, ...restSummary } = res;
      printCliJsonEnvelope({
        command: 'scene patch',
        ok: res.ok,
        summary: restSummary,
        diagnostics: resDiags,
        timing,
        durationMs: performance.now() - startedAt,
        baseDir: res.rootDir,
      });
    } else if (!quiet) {
      console.log(
        `[gerry] Scene patch ${res.wroteFile ? 'applied' : res.dryRun ? 'dry-run' : 'rejected'} (${res.appliedOps.length} op(s), errors=${res.errorCount}, warnings=${res.warningCount}).`,
      );
    }
    return res.ok ? EXIT_OK : EXIT_ERROR;
  } catch (err) {
    if (wantsJson) {
      printCliJsonEnvelope({
        command: 'scene patch',
        ok: false,
        summary: null,
        diagnostics: [
          {
            code: 'GE_SCENE_PATCH_ERROR',
            severity: 'error',
            path: '/',
            message: err instanceof Error ? err.message : String(err),
          },
        ],
        timing: wantsTiming,
        durationMs: performance.now() - startedAt,
        baseDir: root ? resolve(cwd, root) : cwd,
      });
      return EXIT_ERROR;
    }
    throw err;
  }
}

async function runTraceCommand(argv, options = {}) {
  const startedAt = performance.now();
  const [sub, ...rest] = argv;
  const wantsJson = rest.includes('--json') || Boolean(options.json);
  const wantsTiming = rest.includes('--timing') || Boolean(options.timing);
  const cwd = resolve(options.cwd ?? process.cwd());

  if (!sub || sub === '--help' || sub === '-h') {
    if (!options.quiet && !wantsJson) {
      console.log(
        'Usage: gerry trace diff <traceA.json> <traceB.json> [--root <dir>] [--assert-identical] [--strict] [--timing] [--json]',
      );
    }
    return EXIT_OK;
  }

  let root;
  try {
    if (sub !== 'diff') {
      throw new Error(`Unknown 'gerry trace' subcommand '${sub}'. Expected 'diff'.`);
    }
    let assertIdentical = false;
    let strict = Boolean(options.strict);
    let json = Boolean(options.json);
    let timing = Boolean(options.timing);
    let quiet = Boolean(options.quiet);
    let help = false;
    const positionals = [];
    let afterDoubleDash = false;

    for (let i = 0; i < rest.length; i++) {
      const raw = rest[i];
      if (!afterDoubleDash && raw === '--') {
        afterDoubleDash = true;
        continue;
      }
      if (afterDoubleDash) {
        positionals.push(raw);
        continue;
      }
      if (raw === '--help' || raw === '-h') { help = true; continue; }
      if (raw === '--json') { json = true; continue; }
      if (raw === '--timing') { timing = true; continue; }
      if (raw === '--quiet' || raw === '-q') { quiet = true; continue; }
      if (raw === '--assert-identical') { assertIdentical = true; continue; }
      if (raw === '--strict') { strict = true; continue; }

      const eqIdx = raw.indexOf('=');
      const flag = eqIdx > 0 && raw.startsWith('--') ? raw.slice(0, eqIdx) : raw;
      const inlineVal = eqIdx > 0 && raw.startsWith('--') ? raw.slice(eqIdx + 1) : undefined;
      if (flag === '--root') {
        const r = readSubcmdFlagValue(rest, i, flag, inlineVal);
        root = r.val;
        if (r.consumedNext) i++;
      } else if (raw.startsWith('-')) {
        throw new Error(`Unknown flag '${raw}' for 'gerry trace diff'.`);
      } else {
        positionals.push(raw);
      }
    }

    if (help) {
      if (!quiet && !json) {
        console.log(
          'Usage: gerry trace diff <traceA.json> <traceB.json> [--root <dir>] [--assert-identical] [--strict] [--timing] [--json]',
        );
      }
      return EXIT_OK;
    }

    if (positionals.length !== 2) {
      throw new Error(`'gerry trace diff' expects 2 trace file paths, got ${positionals.length}.`);
    }

    const res = diffTraces(positionals[0], positionals[1], { cwd, root });
    const mustMatch = assertIdentical || strict;
    const ok = mustMatch ? res.identical : true;
    const diagnostics =
      mustMatch && !res.identical
        ? [
            {
              code: 'GE_TRACE_DIVERGED',
              severity: 'error',
              path: res.firstDivergingTick !== null ? `/ticks/${res.firstDivergingTick}` : '/',
              message: `Traces diverged (firstDivergingTick=${String(res.firstDivergingTick)}, finalHashA=${String(res.stateHashDelta.finalHashA)}, finalHashB=${String(res.stateHashDelta.finalHashB)}).`,
            },
          ]
        : [];

    if (json) {
      printCliJsonEnvelope({
        command: 'trace diff',
        ok,
        summary: res,
        diagnostics,
        timing,
        durationMs: performance.now() - startedAt,
        baseDir: root ? resolve(cwd, root) : cwd,
      });
    } else if (!quiet) {
      console.log(
        `[gerry] Trace diff identical=${res.identical} firstDivergingTick=${String(res.firstDivergingTick)}`,
      );
    }
    return ok ? EXIT_OK : EXIT_ERROR;
  } catch (err) {
    if (wantsJson) {
      printCliJsonEnvelope({
        command: 'trace diff',
        ok: false,
        summary: null,
        diagnostics: Array.isArray(err?.diagnostics)
          ? err.diagnostics
          : [
              {
                code: 'GE_TRACE_DIFF_ERROR',
                severity: 'error',
                path: '/',
                message: err instanceof Error ? err.message : String(err),
              },
            ],
        timing: wantsTiming,
        durationMs: performance.now() - startedAt,
        baseDir: root ? resolve(cwd, root) : cwd,
      });
      return EXIT_ERROR;
    }
    throw err;
  }
}

async function resolveOptionalMcpModule(deps = {}) {
  if (typeof deps.loadMcpModule === 'function') {
    return await deps.loadMcpModule();
  }
  const cwd = resolve(deps.cwd ?? process.cwd());
  const projectRoot = resolve(deps.projectRoot ?? findProjectRoot(cwd));
  const reqBases = [
    resolve(cwd, 'package.json'),
    resolve(projectRoot, 'package.json'),
    resolve(__dirname, '../package.json'),
  ];
  for (const base of reqBases) {
    try {
      const req = createRequire(base);
      const resolved = req.resolve('@gerry-engine/mcp');
      return await import(pathToFileURL(resolved).href);
    } catch {
      // try next candidate
    }
  }
  try {
    return await import('@gerry-engine/mcp');
  } catch {
    // try monorepo relative source
  }
  const monoCandidates = [
    resolve(projectRoot, 'packages/mcp/dist/index.js'),
    resolve(projectRoot, 'packages/mcp/src/index.mjs'),
    resolve(__dirname, '../../../packages/mcp/src/index.mjs'),
  ];
  for (const candidate of monoCandidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return await import(pathToFileURL(candidate).href);
    }
  }
  return null;
}

async function runOptionalMcpSubcommand(cmd, rest, deps = {}) {
  const startedAt = performance.now();
  const wantsJson = rest.includes('--json') || Boolean(deps.json);
  const wantsTiming = rest.includes('--timing') || Boolean(deps.timing);
  const baseDir = deps.projectRoot ?? deps.cwd ?? process.cwd();

  const mcpMod = await resolveOptionalMcpModule(deps);
  if (!mcpMod) {
    const msg = `Optional package '@gerry-engine/mcp' is not installed. Install '@gerry-engine/mcp' to run 'gerry ${cmd}'.`;
    if (wantsJson) {
      printCliJsonEnvelope({
        command: cmd,
        ok: false,
        summary: null,
        diagnostics: [
          {
            code: 'GE_CLI_OPTIONAL_PKG_MISSING',
            severity: 'error',
            path: '/',
            message: msg,
          },
        ],
        timing: wantsTiming,
        durationMs: performance.now() - startedAt,
        baseDir,
      });
    } else {
      console.error(`[gerry] ${msg}`);
    }
    return EXIT_ERROR;
  }

  if (typeof mcpMod.runCliSubcommand === 'function') {
    return await mcpMod.runCliSubcommand(cmd, rest, deps);
  }
  if (cmd === 'mcp' && typeof mcpMod.startMcpServer === 'function') {
    return await mcpMod.startMcpServer(rest, deps);
  }
  if (cmd === 'visual' && typeof mcpMod.runVisualCommand === 'function') {
    return await mcpMod.runVisualCommand(rest, deps);
  }
  if (cmd === 'live' && typeof mcpMod.runLiveCommand === 'function') {
    return await mcpMod.runLiveCommand(rest, deps);
  }
  throw new Error(`Installed '@gerry-engine/mcp' does not expose a handler for 'gerry ${cmd}'.`);
}

export async function runCli(argv, deps = {}) {
  const startedAt = performance.now();
  const startIdx = argv[0] === '--' ? 1 : 0;
  const topCmd = argv[startIdx];
  if (topCmd === 'cook') {
    try {
      return await runCookCommand(argv.slice(startIdx + 1), deps);
    } catch (err) {
      const exitCode =
        err && typeof err === 'object' && 'exitCode' in err && typeof err.exitCode === 'number'
          ? err.exitCode
          : EXIT_ERROR;
      if (!argv.includes('--json')) {
        console.error(`[gerry] ${err instanceof Error ? err.message : String(err)}`);
      }
      return exitCode;
    }
  }
  if (topCmd === 'inspect') {
    try {
      return await runInspectCommand(argv.slice(startIdx + 1), deps);
    } catch (err) {
      const exitCode =
        err && typeof err === 'object' && 'exitCode' in err && typeof err.exitCode === 'number'
          ? err.exitCode
          : EXIT_ERROR;
      if (!argv.includes('--json')) {
        console.error(`[gerry] ${err instanceof Error ? err.message : String(err)}`);
      }
      return exitCode;
    }
  }
  if (topCmd === 'sim') {
    try {
      return await runSimCommand(argv.slice(startIdx + 1), deps);
    } catch (err) {
      const exitCode =
        err && typeof err === 'object' && 'exitCode' in err && typeof err.exitCode === 'number'
          ? err.exitCode
          : EXIT_ERROR;
      if (!argv.includes('--json')) {
        console.error(`[gerry] ${err instanceof Error ? err.message : String(err)}`);
      }
      return exitCode;
    }
  }
  if (topCmd === 'doc') {
    try {
      return await runDocCommand(argv.slice(startIdx + 1), deps);
    } catch (err) {
      const exitCode =
        err && typeof err === 'object' && 'exitCode' in err && typeof err.exitCode === 'number'
          ? err.exitCode
          : EXIT_ERROR;
      if (!argv.includes('--json')) {
        console.error(`[gerry] ${err instanceof Error ? err.message : String(err)}`);
      }
      return exitCode;
    }
  }
  if (topCmd === 'scene') {
    try {
      return await runSceneCommand(argv.slice(startIdx + 1), deps);
    } catch (err) {
      const exitCode =
        err && typeof err === 'object' && 'exitCode' in err && typeof err.exitCode === 'number'
          ? err.exitCode
          : EXIT_ERROR;
      if (!argv.includes('--json')) {
        console.error(`[gerry] ${err instanceof Error ? err.message : String(err)}`);
      }
      return exitCode;
    }
  }
  if (topCmd === 'trace') {
    try {
      return await runTraceCommand(argv.slice(startIdx + 1), deps);
    } catch (err) {
      const exitCode =
        err && typeof err === 'object' && 'exitCode' in err && typeof err.exitCode === 'number'
          ? err.exitCode
          : EXIT_ERROR;
      if (!argv.includes('--json')) {
        console.error(`[gerry] ${err instanceof Error ? err.message : String(err)}`);
      }
      return exitCode;
    }
  }
  if (topCmd === 'bugreport') {
    try {
      return await runBugReportCommand(argv.slice(startIdx + 1), deps);
    } catch (err) {
      const exitCode =
        err && typeof err === 'object' && 'exitCode' in err && typeof err.exitCode === 'number'
          ? err.exitCode
          : EXIT_ERROR;
      if (!argv.includes('--json')) {
        console.error(`[gerry] ${err instanceof Error ? err.message : String(err)}`);
      }
      return exitCode;
    }
  }
  if (topCmd === 'visual' || topCmd === 'live' || topCmd === 'mcp') {
    try {
      return await runOptionalMcpSubcommand(topCmd, argv.slice(startIdx + 1), deps);
    } catch (err) {
      const exitCode =
        err && typeof err === 'object' && 'exitCode' in err && typeof err.exitCode === 'number'
          ? err.exitCode
          : EXIT_ERROR;
      if (!argv.includes('--json')) {
        console.error(`[gerry] ${err instanceof Error ? err.message : String(err)}`);
      }
      return exitCode;
    }
  }

  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    if (argv.includes('--json')) {
      printCliJsonEnvelope({
        command: 'gerry',
        ok: false,
        summary: null,
        diagnostics: [
          {
            code: 'GE_CLI_ARGS',
            severity: 'error',
            path: '/',
            message: err instanceof Error ? err.message : String(err),
          },
        ],
        timing: argv.includes('--timing'),
        durationMs: performance.now() - startedAt,
        baseDir: deps.projectRoot ?? deps.cwd ?? process.cwd(),
      });
    } else {
      console.error(`[gerry] ${err instanceof Error ? err.message : String(err)}`);
    }
    return EXIT_ERROR;
  }

  if (opts.version) {
    const manifest = loadEmbeddedReleaseManifest();
    if (opts.json) {
      printCliJsonEnvelope({
        command: 'version',
        ok: true,
        summary: { engine: manifest.engine },
        diagnostics: [],
        timing: opts.timing,
        durationMs: performance.now() - startedAt,
        baseDir: deps.projectRoot ?? deps.cwd ?? process.cwd(),
      });
    } else {
      console.log(manifest.engine);
    }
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
    allowCustomRepo: opts.allowCustomRepo,
    offline: opts.offline,
    strict: opts.strict,
    force: opts.force,
    quiet: opts.quiet || opts.json,
  };
  const envelopeBaseDir =
    ctxOpts.projectRoot ?? findProjectRoot(ctxOpts.cwd ?? process.cwd());

  try {
    if (cmd === 'wasm') {
      if (sub === 'ensure') {
        const res = await ensureWasm(ctxOpts);
        if (opts.json) {
          printCliJsonEnvelope({
            command: 'wasm ensure',
            ok: true,
            summary: res,
            diagnostics: [],
            timing: opts.timing,
            durationMs: performance.now() - startedAt,
            baseDir: res.lockPath ? dirname(resolve(res.lockPath)) : envelopeBaseDir,
          });
        }
        return EXIT_OK;
      }
      if (sub === 'fetch') {
        const res = await fetchWasm(ctxOpts);
        if (opts.json) {
          printCliJsonEnvelope({
            command: 'wasm fetch',
            ok: true,
            summary: res,
            diagnostics: [],
            timing: opts.timing,
            durationMs: performance.now() - startedAt,
            baseDir: res.lockPath ? dirname(resolve(res.lockPath)) : envelopeBaseDir,
          });
        }
        return EXIT_OK;
      }
      if (sub === 'verify') {
        const res = await verifyWasm(ctxOpts);
        if (opts.json) {
          printCliJsonEnvelope({
            command: 'wasm verify',
            ok: Boolean(res.ok),
            summary: res,
            diagnostics: [],
            timing: opts.timing,
            durationMs: performance.now() - startedAt,
            baseDir: res.lockPath ? dirname(resolve(res.lockPath)) : envelopeBaseDir,
          });
        } else if (!opts.quiet) {
          console.log(`[gerry] Verified ${res.files.length} Wasm binary SHA-256 hashes in '${res.wasmDir}'.`);
        }
        return EXIT_OK;
      }
      if (sub === 'status') {
        const status = await getWasmStatus(ctxOpts);
        if (opts.json) {
          printCliJsonEnvelope({
            command: 'wasm status',
            ok: true,
            summary: status,
            diagnostics: [],
            timing: opts.timing,
            durationMs: performance.now() - startedAt,
            baseDir: status.lockPath ? dirname(resolve(status.lockPath)) : envelopeBaseDir,
          });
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
        migrateAbi: opts.migrateAbi,
        json: opts.json,
      });
      if (opts.json) {
        printCliJsonEnvelope({
          command: 'upgrade',
          ok: true,
          summary: res,
          diagnostics: Array.isArray(res.diagnostics) ? res.diagnostics : [],
          timing: opts.timing,
          durationMs: performance.now() - startedAt,
          baseDir: res.lockPath ? dirname(resolve(res.lockPath)) : envelopeBaseDir,
        });
      }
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
        const diags = res.checks
          .filter((c) => c.status !== 'pass')
          .map((c) => ({
            code: c.code ?? `GE_DOCTOR_${c.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`,
            severity: c.status === 'fail' ? 'error' : 'warn',
            path: '/',
            message: c.detail,
            ...(c.hint ? { hint: c.hint } : {}),
          }));
        printCliJsonEnvelope({
          command: 'doctor',
          ok: res.ok,
          summary: {
            projectRoot: res.projectRoot,
            lockPath: res.lockPath,
            checks: res.checks,
          },
          diagnostics: diags,
          timing: opts.timing,
          durationMs: performance.now() - startedAt,
          baseDir: res.projectRoot ?? envelopeBaseDir,
        });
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
      if (opts.json) {
        printCliJsonEnvelope({
          command: sub ? `${cmd} ${sub}` : cmd,
          ok: false,
          summary: null,
          diagnostics: [{ code: 'GE_WASM_INTEGRITY', severity: 'error', path: '/', message: err.message }],
          timing: opts.timing,
          durationMs: performance.now() - startedAt,
          baseDir: envelopeBaseDir,
        });
      } else {
        console.error(`[gerry] INTEGRITY ERROR: ${err.message}`);
      }
      return EXIT_INTEGRITY_MISMATCH;
    }
    if (err instanceof WasmOfflineError) {
      if (opts.json) {
        printCliJsonEnvelope({
          command: sub ? `${cmd} ${sub}` : cmd,
          ok: false,
          summary: null,
          diagnostics: [{ code: 'GE_WASM_OFFLINE', severity: 'error', path: '/', message: err.message }],
          timing: opts.timing,
          durationMs: performance.now() - startedAt,
          baseDir: envelopeBaseDir,
        });
      } else {
        console.error(`[gerry] OFFLINE ERROR: ${err.message}`);
      }
      return EXIT_OFFLINE;
    }
    const exitCode =
      err && typeof err === 'object' && 'exitCode' in err && typeof err.exitCode === 'number'
        ? err.exitCode
        : EXIT_ERROR;
    if (opts.json) {
      printCliJsonEnvelope({
        command: sub ? `${cmd} ${sub}` : cmd,
        ok: false,
        summary: null,
        diagnostics: [
          {
            code:
              err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
                ? err.code
                : 'GE_CLI_ERROR',
            severity: 'error',
            path: '/',
            message: err instanceof Error ? err.message : String(err),
            ...(err && typeof err === 'object' && 'hint' in err && typeof err.hint === 'string'
              ? { hint: err.hint }
              : {}),
          },
        ],
        timing: opts.timing,
        durationMs: performance.now() - startedAt,
        baseDir: envelopeBaseDir,
      });
    } else {
      console.error(`[gerry] ${err instanceof Error ? err.message : String(err)}`);
    }
    return exitCode;
  }
}
