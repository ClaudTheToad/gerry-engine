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

export function validateLockFile(lock, lockPath = 'gerry.lock.json') {
  if (!lock || typeof lock !== 'object') {
    throw new Error(`Invalid lockfile '${lockPath}': expected JSON object.`);
  }
  if (lock.schemaVersion !== 1) {
    throw new Error(
      `Unsupported gerry.lock.json schemaVersion '${String(lock.schemaVersion)}' in '${lockPath}'. Expected 1.`,
    );
  }
  if (typeof lock.engine !== 'string' || lock.engine.length === 0) {
    throw new Error(`Invalid lockfile '${lockPath}': missing 'engine' version.`);
  }
  if (typeof lock.tag !== 'string' || lock.tag.length === 0) {
    throw new Error(`Invalid lockfile '${lockPath}': missing 'tag'.`);
  }
  if (typeof lock.repo !== 'string' || !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(lock.repo)) {
    throw new Error(`Invalid lockfile '${lockPath}': invalid 'repo' slug '${String(lock.repo)}'.`);
  }
  if (
    typeof lock.signerWorkflow !== 'string' ||
    !lock.signerWorkflow.startsWith(`${lock.repo}/`)
  ) {
    throw new Error(
      `Invalid lockfile '${lockPath}': invalid 'signerWorkflow' '${String(lock.signerWorkflow)}'.`,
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

export function loadLockFile(projectRoot, explicitLockPath) {
  const lockPath = explicitLockPath
    ? resolve(projectRoot, explicitLockPath)
    : resolve(projectRoot, 'gerry.lock.json');
  if (!existsSync(lockPath)) {
    throw new Error(
      `Missing gerry.lock.json at '${lockPath}'. Run 'npx create-gerry-game' or create gerry.lock.json first.`,
    );
  }
  const parsed = JSON.parse(readFileSync(lockPath, 'utf8'));
  return { lock: validateLockFile(parsed, lockPath), lockPath };
}

export function loadGerryConfig(projectRoot, explicitConfigPath) {
  const configPath = explicitConfigPath
    ? resolve(projectRoot, explicitConfigPath)
    : resolve(projectRoot, 'gerry.config.json');
  const parsed = readJsonIfExists(configPath);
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
  if (stamp.engine !== lock.engine || stamp.tag !== lock.tag) return null;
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
