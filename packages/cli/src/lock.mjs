import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_REPO,
  DEFAULT_SIGNER_WORKFLOW,
  EXPECTED_ABI_VERSION,
  EXPECTED_DSP_ABI_VERSION,
  SHA256_HEX_RE,
} from './constants.mjs';
import { atomicWriteFile, readJsonIfExists, resolveSafeArtifactName } from './fs-utils.mjs';
import { getCliResourceCandidates } from './scene-validator.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));

export function resolveEmbeddedManifestPath(options = {}) {
  const candidates = getCliResourceCandidates('release-manifest', '', options);
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return candidate;
    }
  }
  return resolve(__dirname, '..', 'release-manifest.json');
}

export const EMBEDDED_MANIFEST_PATH = resolveEmbeddedManifestPath();

export function loadEmbeddedReleaseManifest(manifestPath, options = {}) {
  const resolvedPath = manifestPath ?? resolveEmbeddedManifestPath(options);
  const raw = readFileSync(resolvedPath, 'utf8');
  return JSON.parse(raw);
}

export function parseAbiVersionWord(value, fallback = EXPECTED_ABI_VERSION) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
    return value >>> 0;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^0x[0-9a-fA-F]+$/.test(trimmed)) {
      return Number.parseInt(trimmed, 16) >>> 0;
    }
    if (/^[0-9]+$/.test(trimmed)) {
      return Number.parseInt(trimmed, 10) >>> 0;
    }
  }
  return fallback >>> 0;
}

export function selectFilesForMode(files, mode) {
  const list = Array.isArray(files) ? files : [];
  if (mode === '2d') {
    const has2d = list.some(
      (entry) => entry?.role === 'sim-2d-simd128' || entry?.role === 'sim-2d-relaxed',
    );
    if (has2d) {
      return list.filter(
        (entry) => entry?.role !== 'sim-simd128' && entry?.role !== 'sim-relaxed',
      );
    }
    return list;
  }
  if (mode === '3d') {
    const has3d = list.some(
      (entry) => entry?.role === 'sim-simd128' || entry?.role === 'sim-relaxed',
    );
    if (has3d) {
      return list.filter(
        (entry) => entry?.role !== 'sim-2d-simd128' && entry?.role !== 'sim-2d-relaxed',
      );
    }
    return list;
  }
  return list;
}

export function buildLockFromManifest(manifest, extra = {}) {
  const selectedFiles = selectFilesForMode(manifest.files ?? [], extra?.mode);
  return {
    schemaVersion: 1,
    engine: manifest.engine,
    tag: manifest.tag ?? `v${manifest.engine}`,
    repo: manifest.repo ?? DEFAULT_REPO,
    signerWorkflow: manifest.signerWorkflow ?? DEFAULT_SIGNER_WORKFLOW,
    abiVersion: manifest.abiVersion ?? `0x${EXPECTED_ABI_VERSION.toString(16).padStart(8, '0')}`,
    dspAbiVersion:
      manifest.dspAbiVersion ?? `0x${EXPECTED_DSP_ABI_VERSION.toString(16).padStart(8, '0')}`,
    attestationBundle: manifest.attestationBundle ?? 'attestation.sigstore.json',
    files: selectedFiles.map((entry) => ({
      role: entry.role,
      name: entry.name,
      sha256: entry.sha256 ?? null,
      bytes: Number(entry.bytes ?? 0),
      ...(entry.optional === true ? { optional: true } : {}),
    })),
    ...extra,
  };
}

const REPO_SLUG_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
export const LOCK_TAG_RE = /^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.-]+)?$/;

function assertNoProtoPollutionKeys(value, label) {
  const seen = new Set();
  const stack = [value];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item);
      continue;
    }
    const proto = Object.getPrototypeOf(cur);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`Invalid lockfile/config '${label}': non-plain prototype.`);
    }
    for (const key of Object.getOwnPropertyNames(cur)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new Error(`Invalid lockfile/config '${label}': forbidden property '${key}'.`);
      }
      stack.push(cur[key]);
    }
  }
}

function normalizeTrustAllowlist(options = {}) {
  const configWasm = options.config?.wasm && typeof options.config.wasm === 'object'
    ? options.config.wasm
    : null;
  const allowCustomRepo = Boolean(options.allowCustomRepo || configWasm?.allowCustomRepo);
  const allowedRepos = new Set([DEFAULT_REPO]);
  const allowedSignerWorkflows = new Set([DEFAULT_SIGNER_WORKFLOW]);
  let hasExplicitCustomWorkflowAllowlist = false;

  const addRepoList = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (typeof item === 'string' && REPO_SLUG_RE.test(item.trim())) {
        allowedRepos.add(item.trim());
      } else if (item && typeof item === 'object') {
        if (typeof item.repo === 'string' && REPO_SLUG_RE.test(item.repo.trim())) {
          allowedRepos.add(item.repo.trim());
        }
        if (typeof item.signerWorkflow === 'string' && item.signerWorkflow.trim().length > 0) {
          allowedSignerWorkflows.add(item.signerWorkflow.trim());
          hasExplicitCustomWorkflowAllowlist = true;
        }
      }
    }
  };
  const addWorkflowList = (list) => {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (typeof item === 'string' && item.trim().length > 0) {
        allowedSignerWorkflows.add(item.trim());
        hasExplicitCustomWorkflowAllowlist = true;
      }
    }
  };

  addRepoList(options.allowedRepos);
  addRepoList(configWasm?.allowedRepos);
  addRepoList(configWasm?.trustedRepos);
  addWorkflowList(options.allowedSignerWorkflows);
  addWorkflowList(configWasm?.allowedSignerWorkflows);
  addWorkflowList(configWasm?.trustedSignerWorkflows);
  if (typeof configWasm?.signerWorkflow === 'string' && configWasm.signerWorkflow.trim().length > 0) {
    allowedSignerWorkflows.add(configWasm.signerWorkflow.trim());
    hasExplicitCustomWorkflowAllowlist = true;
  }

  return {
    allowCustomRepo,
    allowedRepos,
    allowedSignerWorkflows,
    hasExplicitCustomWorkflowAllowlist,
  };
}

export function validateLockFile(lock, lockPath = 'gerry.lock.json', options = {}) {
  if (!lock || typeof lock !== 'object') {
    throw new Error(`Invalid lockfile '${lockPath}': expected JSON object.`);
  }
  assertNoProtoPollutionKeys(lock, lockPath);
  if (lock.schemaVersion !== 1) {
    throw new Error(
      `Unsupported gerry.lock.json schemaVersion '${String(lock.schemaVersion)}' in '${lockPath}'. Expected 1.`,
    );
  }
  if (typeof lock.engine !== 'string' || lock.engine.length === 0) {
    throw new Error(`Invalid lockfile '${lockPath}': missing 'engine' version.`);
  }
  if (
    typeof lock.tag !== 'string' ||
    !LOCK_TAG_RE.test(lock.tag) ||
    lock.tag.includes('..')
  ) {
    throw new Error(
      `Invalid lockfile '${lockPath}': invalid 'tag' '${String(lock.tag)}'. Expected strict semver tag matching ${LOCK_TAG_RE.source}.`,
    );
  }
  if (typeof lock.repo !== 'string' || !REPO_SLUG_RE.test(lock.repo) || lock.repo.includes('..')) {
    throw new Error(`Invalid lockfile '${lockPath}': invalid 'repo' slug '${String(lock.repo)}'.`);
  }
  if (
    typeof lock.signerWorkflow !== 'string' ||
    !lock.signerWorkflow.startsWith(`${lock.repo}/`) ||
    lock.signerWorkflow.startsWith('-') ||
    lock.signerWorkflow.includes('..') ||
    /\s/.test(lock.signerWorkflow)
  ) {
    throw new Error(
      `Invalid lockfile '${lockPath}': invalid 'signerWorkflow' '${String(lock.signerWorkflow)}'.`,
    );
  }
  const trust = normalizeTrustAllowlist(options);
  if (!trust.allowCustomRepo && !trust.allowedRepos.has(lock.repo)) {
    throw new Error(
      `Untrusted lockfile '${lockPath}': repo '${lock.repo}' is not allowed (pinned to '${DEFAULT_REPO}'). Pass --allow-custom-repo or add it to gerry.config.json wasm.allowedRepos.`,
    );
  }
  const signerMustMatchAllowlist = !trust.allowCustomRepo || trust.hasExplicitCustomWorkflowAllowlist;
  if (signerMustMatchAllowlist && !trust.allowedSignerWorkflows.has(lock.signerWorkflow)) {
    throw new Error(
      `Untrusted lockfile '${lockPath}': signerWorkflow '${lock.signerWorkflow}' is not trusted (expected '${DEFAULT_SIGNER_WORKFLOW}' or explicit allowlist in gerry.config.json).`,
    );
  }
  if (!Array.isArray(lock.files) || lock.files.length === 0) {
    throw new Error(`Invalid lockfile '${lockPath}': 'files' must be a non-empty array.`);
  }
  if (lock.mode !== undefined && lock.mode !== '2d' && lock.mode !== '3d') {
    throw new Error(
      `Invalid lockfile '${lockPath}': unsupported mode '${String(lock.mode)}'. Expected '2d' or '3d'.`,
    );
  }

  for (const entry of lock.files) {
    if (!entry || typeof entry !== 'object') {
      throw new Error(`Invalid lockfile '${lockPath}': file entry must be an object.`);
    }
    if (typeof entry.role !== 'string' || entry.role.length === 0) {
      throw new Error(`Invalid lockfile '${lockPath}': file entry missing non-empty 'role'.`);
    }
    if (!resolveSafeArtifactName(entry.name) || !entry.name.endsWith('.wasm')) {
      throw new Error(
        `Invalid lockfile '${lockPath}': unsafe or non-wasm artifact name '${String(entry.name)}'.`,
      );
    }
    if (entry.sha256 !== null && (typeof entry.sha256 !== 'string' || !SHA256_HEX_RE.test(entry.sha256))) {
      throw new Error(
        `Invalid lockfile '${lockPath}': invalid sha256 for '${entry.name}'. Expected 64 lowercase hex chars or null.`,
      );
    }
    if (typeof entry.bytes !== 'number' || !Number.isInteger(entry.bytes) || entry.bytes < 0) {
      throw new Error(`Invalid lockfile '${lockPath}': invalid byte count for '${entry.name}'.`);
    }
    if (entry.optional !== undefined && typeof entry.optional !== 'boolean') {
      throw new Error(`Invalid lockfile '${lockPath}': invalid optional flag for '${entry.name}'.`);
    }
  }

  if (lock.attestationBundle !== undefined && lock.attestationBundle !== null) {
    if (!resolveSafeArtifactName(lock.attestationBundle)) {
      throw new Error(
        `Invalid lockfile '${lockPath}': unsafe attestationBundle filename '${String(lock.attestationBundle)}'.`,
      );
    }
  }

  return lock;
}

export function loadLockFile(projectRoot, explicitLockPath, options = {}) {
  const lockPath = explicitLockPath
    ? resolve(projectRoot, explicitLockPath)
    : resolve(projectRoot, 'gerry.lock.json');
  if (!existsSync(lockPath)) {
    throw new Error(
      `Missing gerry.lock.json at '${lockPath}'. Run 'npx create-gerry-game' or create gerry.lock.json first.`,
    );
  }
  const parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
  const resolvedConfig =
    options.config !== undefined
      ? options.config
      : loadGerryConfig(projectRoot, options.configPath).config;
  return {
    lock: validateLockFile(parsed, lockPath, { ...options, config: resolvedConfig }),
    lockPath,
  };
}

export function loadGerryConfig(projectRoot, explicitConfigPath) {
  const configPath = explicitConfigPath
    ? resolve(projectRoot, explicitConfigPath)
    : resolve(projectRoot, 'gerry.config.json');
  const parsed = readJsonIfExists(configPath);
  if (parsed !== null && typeof parsed === 'object') {
    assertNoProtoPollutionKeys(parsed, configPath);
  }
  return { config: parsed, configPath };
}

export function resolveWasmCacheDir(projectRoot, lock, options = {}, config = null) {
  const configuredCacheDir = options.cacheDir ?? config?.wasm?.cacheDir;
  if (typeof configuredCacheDir === 'string' && configuredCacheDir.trim().length > 0) {
    return resolve(projectRoot, configuredCacheDir.trim());
  }
  const safeEngine = lock.engine.replace(/[^A-Za-z0-9._-]/g, '_');
  return resolve(projectRoot, 'node_modules', '.cache', 'gerry-engine', 'wasm', safeEngine);
}

export function getVerifiedStampPath(projectRoot) {
  return resolve(projectRoot, '.gerry', 'verified.json');
}

export function readVerifiedStamp(projectRoot, lock) {
  const stampPath = getVerifiedStampPath(projectRoot);
  const stamp = readJsonIfExists(stampPath);
  if (!stamp || typeof stamp !== 'object') return null;
  if (
    stamp.engine !== lock.engine ||
    stamp.tag !== lock.tag ||
    stamp.repo !== lock.repo ||
    stamp.signerWorkflow !== lock.signerWorkflow
  ) {
    return null;
  }
  if (!stamp.sha256s || typeof stamp.sha256s !== 'object') return null;
  for (const file of lock.files) {
    if (file.optional && !file.sha256) {
      continue;
    }
    if (!file.sha256 || stamp.sha256s[file.name] !== file.sha256) {
      return null;
    }
  }
  return stamp;
}

export function writeVerifiedStamp(projectRoot, lock, method) {
  const sha256s = {};
  for (const file of lock.files) {
    if (file.sha256) {
      sha256s[file.name] = file.sha256;
    }
  }
  const payload = {
    schemaVersion: 1,
    engine: lock.engine,
    tag: lock.tag,
    repo: lock.repo,
    signerWorkflow: lock.signerWorkflow,
    method,
    verifiedAt: new Date().toISOString(),
    sha256s,
  };
  atomicWriteFile(getVerifiedStampPath(projectRoot), `${JSON.stringify(payload, null, 2)}\n`);
  return payload;
}
