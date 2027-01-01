import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, statSync } from 'node:fs';
import { open as openFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ALLOWED_DOWNLOAD_HOSTS,
  DEFAULT_ATTESTATION_BUNDLE_MAX_BYTES,
  DEFAULT_FALLBACK_MAX_BYTES,
  DEFAULT_MAX_RETRIES,
  DEFAULT_TIMEOUT_MS,
  DOWNLOAD_SIZE_HEADROOM,
  EXIT_ERROR,
  EXIT_INTEGRITY_MISMATCH,
  EXIT_OFFLINE,
  MAX_REDIRECTS,
  SHA256_HEX_RE,
} from './constants.mjs';
import {
  findProjectRoot,
  renameWithWinRetry,
  resolveSafeArtifactPath,
  safeUnlink,
  sha256File,
} from './fs-utils.mjs';
import {
  LOCK_TAG_RE,
  loadGerryConfig,
  loadLockFile,
  readVerifiedStamp,
  resolveWasmCacheDir,
  writeVerifiedStamp,
} from './lock.mjs';

export class WasmIntegrityError extends Error {
  constructor(fileName, expectedSha256, actualSha256, message) {
    super(
      message ??
        `SHA-256 mismatch for '${fileName}': expected ${expectedSha256}, got ${actualSha256}. Refusing corrupted artifact.`,
    );
    this.name = 'WasmIntegrityError';
    this.exitCode = EXIT_INTEGRITY_MISMATCH;
    this.fileName = fileName;
    this.expectedSha256 = expectedSha256;
    this.actualSha256 = actualSha256;
  }
}

export class WasmOfflineError extends Error {
  constructor(missingFiles, message) {
    super(
      message ??
        `Offline mode (GERRY_OFFLINE=1) prevents downloading missing Wasm binaries (${missingFiles.join(', ')}). Connect once and run 'gerry wasm ensure', set GERRY_WASM_MIRROR=<local-dir>, or set GERRY_WASM_DIR=<dir>.`,
    );
    this.name = 'WasmOfflineError';
    this.exitCode = EXIT_OFFLINE;
    this.missingFiles = missingFiles;
  }
}

export class WasmDownloadError extends Error {
  constructor(message, exitCode = EXIT_ERROR) {
    super(message);
    this.name = 'WasmDownloadError';
    this.exitCode = exitCode;
  }
}

/**
 * Validates that `rawUrl` uses `https:`, has no embedded credentials,
 * and targets an allow-listed host (GitHub release hosts plus optional explicit HTTPS mirror host).
 */
export function validateDownloadUrl(rawUrl, extraAllowedHosts = []) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new WasmDownloadError(`Invalid download URL '${rawUrl}'.`);
  }
  if (parsed.protocol !== 'https:') {
    throw new WasmDownloadError(
      `Refusing non-HTTPS URL '${rawUrl}' (protocol '${parsed.protocol}' is forbidden).`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new WasmDownloadError(`Refusing URL with embedded credentials '${rawUrl}'.`);
  }
  const host = parsed.hostname.toLowerCase();
  const extraSet = new Set(extraAllowedHosts.map((h) => h.toLowerCase()));
  if (!ALLOWED_DOWNLOAD_HOSTS.has(host) && !extraSet.has(host)) {
    throw new WasmDownloadError(
      `Refusing untrusted download host '${host}' in '${rawUrl}'. Allowed hosts: ${[...ALLOWED_DOWNLOAD_HOSTS, ...extraSet].join(', ')}.`,
    );
  }
  return parsed.toString();
}

export function resolveMirrorSource(rawMirror, projectRoot = process.cwd()) {
  if (!rawMirror || typeof rawMirror !== 'string' || rawMirror.trim().length === 0) {
    return null;
  }
  const trimmed = rawMirror.trim();
  if (/^https?:\/\//i.test(trimmed)) {
    const validated = validateDownloadUrl(trimmed, [new URL(trimmed).hostname]);
    return {
      kind: 'url',
      baseUrl: validated.replace(/\/+$/, ''),
      host: new URL(validated).hostname.toLowerCase(),
    };
  }
  if (/^file:\/\//i.test(trimmed)) {
    const localPath = fileURLToPath(trimmed);
    return { kind: 'dir', dirPath: resolve(localPath) };
  }
  return { kind: 'dir', dirPath: resolve(projectRoot, trimmed) };
}

function makePartPath(destPath) {
  return `${destPath}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.part`;
}

function computeSizeCap(expectedBytes, fallbackMaxBytes = DEFAULT_FALLBACK_MAX_BYTES) {
  if (typeof expectedBytes === 'number' && expectedBytes > 0) {
    return Math.ceil(expectedBytes * DOWNLOAD_SIZE_HEADROOM);
  }
  return fallbackMaxBytes;
}

/**
 * Copies and verifies an artifact from a local mirror directory via atomic `.part` -> SHA-256 -> rename.
 */
export async function copyVerifiedMirrorFile({
  mirrorDir,
  fileName,
  destPath,
  expectedSha256,
  expectedBytes = 0,
}) {
  const safeSrc = resolveSafeArtifactPath(mirrorDir, fileName);
  if (!safeSrc) {
    throw new WasmDownloadError(`Unsafe mirror artifact filename '${fileName}'.`);
  }
  if (!existsSync(safeSrc)) {
    throw new WasmDownloadError(`Mirror is missing artifact '${fileName}' at '${safeSrc}'.`);
  }
  if (!expectedSha256 || !SHA256_HEX_RE.test(expectedSha256)) {
    throw new WasmDownloadError(
      `Lockfile entry '${fileName}' has no valid pinned SHA-256 checksum.`,
    );
  }

  const st = statSync(safeSrc);
  const maxBytes = computeSizeCap(expectedBytes);
  if (st.size > maxBytes) {
    throw new WasmDownloadError(
      `Mirror file '${fileName}' size ${st.size} bytes exceeds cap ${maxBytes} bytes.`,
    );
  }

  mkdirSync(resolve(destPath, '..'), { recursive: true });
  const partPath = makePartPath(destPath);
  const fh = await openFile(partPath, 'w');
  let closed = false;
  try {
    const hash = createHash('sha256');
    let written = 0;
    const rs = createReadStream(safeSrc);
    try {
      for await (const chunk of rs) {
        const buf = Buffer.from(chunk);
        written += buf.byteLength;
        if (written > maxBytes) {
          throw new WasmDownloadError(
            `Mirror file '${fileName}' exceeded byte cap (${written} > ${maxBytes}).`,
          );
        }
        hash.update(buf);
        await fh.write(buf);
      }
    } finally {
      rs.destroy();
    }
    await fh.close();
    closed = true;

    const actualSha256 = hash.digest('hex');
    if (actualSha256 !== expectedSha256) {
      throw new WasmIntegrityError(fileName, expectedSha256, actualSha256);
    }
    renameWithWinRetry(partPath, destPath);
    return { destPath, sha256: actualSha256, bytes: written, source: 'mirror-dir' };
  } catch (err) {
    if (!closed) {
      await fh.close().catch(() => {});
    }
    safeUnlink(partPath);
    throw err;
  }
}

function isRedirectStatus(status) {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function isRetryableStatus(status) {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

async function fetchWithValidatedRedirects({
  url,
  extraAllowedHosts,
  fetchImpl,
  timeoutMs,
  userAgent,
}) {
  let currentUrl = validateDownloadUrl(url, extraAllowedHosts);
  let redirects = 0;

  while (true) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
    let response;
    try {
      response = await fetchImpl(currentUrl, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': userAgent },
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    if (isRedirectStatus(response.status)) {
      if (redirects >= MAX_REDIRECTS) {
        throw new WasmDownloadError(
          `Exceeded maximum redirect hops (${MAX_REDIRECTS}) while fetching '${url}'.`,
        );
      }
      const location = response.headers?.get?.('location');
      if (!location) {
        throw new WasmDownloadError(
          `Redirect status ${response.status} missing Location header for '${currentUrl}'.`,
        );
      }
      const nextUrl = new URL(location, currentUrl).toString();
      currentUrl = validateDownloadUrl(nextUrl, extraAllowedHosts);
      redirects++;
      continue;
    }

    return { response, finalUrl: currentUrl, redirects };
  }
}

/**
 * Downloads a release asset with strict HTTPS + host allow-list + redirect cap + byte cap,
 * streaming atomically to `.part` -> SHA-256 verify -> rename. Throws `WasmIntegrityError` (exit 2) on mismatch.
 */
export async function downloadVerifiedFile({
  url,
  fileName,
  destPath,
  expectedSha256 = null,
  expectedBytes = 0,
  requireSha256 = true,
  extraAllowedHosts = [],
  fetchImpl = globalThis.fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  fallbackMaxBytes = DEFAULT_FALLBACK_MAX_BYTES,
  userAgent = 'gerry-cli/0.6.6',
}) {
  if (typeof fetchImpl !== 'function') {
    throw new WasmDownloadError('No fetch implementation available.');
  }
  if (requireSha256 && (!expectedSha256 || !SHA256_HEX_RE.test(expectedSha256))) {
    throw new WasmDownloadError(
      `Lockfile entry '${fileName}' has no valid pinned SHA-256 checksum. Cannot verify download integrity.`,
    );
  }

  const maxBytes = computeSizeCap(expectedBytes, fallbackMaxBytes);
  let lastTransientErr = null;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const partPath = makePartPath(destPath);
    try {
      const { response } = await fetchWithValidatedRedirects({
        url,
        extraAllowedHosts,
        fetchImpl,
        timeoutMs,
        userAgent,
      });

      if (!response.ok) {
        if (isRetryableStatus(response.status) && attempt < maxRetries) {
          lastTransientErr = new WasmDownloadError(
            `HTTP ${response.status} fetching '${url}' (attempt ${attempt}/${maxRetries}).`,
          );
          await new Promise((r) => setTimeout(r, Math.min(1000, 100 * 2 ** (attempt - 1))));
          continue;
        }
        throw new WasmDownloadError(`HTTP ${response.status} fetching '${url}'.`);
      }

      const contentLengthRaw = response.headers?.get?.('content-length');
      if (contentLengthRaw !== null && contentLengthRaw !== undefined && contentLengthRaw !== '') {
        const contentLength = Number(contentLengthRaw);
        if (Number.isFinite(contentLength) && contentLength > maxBytes) {
          throw new WasmDownloadError(
            `Remote asset '${fileName}' Content-Length ${contentLength} bytes exceeds cap ${maxBytes} bytes.`,
          );
        }
      }

      mkdirSync(resolve(destPath, '..'), { recursive: true });
      const hash = createHash('sha256');
      let receivedBytes = 0;

      const fh = await openFile(partPath, 'w');
      let closed = false;
      try {
        if (response.body && typeof response.body.getReader === 'function') {
          const reader = response.body.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const buf = Buffer.from(value);
            receivedBytes += buf.byteLength;
            if (receivedBytes > maxBytes) {
              await reader.cancel().catch(() => {});
              throw new WasmDownloadError(
                `Remote asset '${fileName}' exceeded byte cap (${receivedBytes} > ${maxBytes}).`,
              );
            }
            hash.update(buf);
            await fh.write(buf);
          }
        } else {
          const buf = Buffer.from(await response.arrayBuffer());
          receivedBytes = buf.byteLength;
          if (receivedBytes > maxBytes) {
            throw new WasmDownloadError(
              `Remote asset '${fileName}' exceeded byte cap (${receivedBytes} > ${maxBytes}).`,
            );
          }
          hash.update(buf);
          await fh.write(buf);
        }
        await fh.close();
        closed = true;
      } catch (streamErr) {
        if (!closed) {
          await fh.close().catch(() => {});
        }
        throw streamErr;
      }

      const actualSha256 = hash.digest('hex');
      if (requireSha256 && actualSha256 !== expectedSha256) {
        throw new WasmIntegrityError(fileName, expectedSha256, actualSha256);
      }

      renameWithWinRetry(partPath, destPath);
      return { destPath, sha256: actualSha256, bytes: receivedBytes, source: 'https' };
    } catch (err) {
      safeUnlink(partPath);
      if (err instanceof WasmIntegrityError) {
        throw err;
      }
      if (err instanceof WasmDownloadError) {
        // Only retry HTTP 429/5xx already handled above, not validation/allowlist/cap errors
        if (!/HTTP (?:429|5\d\d)/.test(err.message)) {
          throw err;
        }
        lastTransientErr = err;
        continue;
      }
      lastTransientErr = err;
      if (attempt < maxRetries) {
        await new Promise((r) => setTimeout(r, Math.min(1000, 100 * 2 ** (attempt - 1))));
        continue;
      }
      throw new WasmDownloadError(
        `Failed to fetch '${fileName}' from '${url}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  throw lastTransientErr ?? new WasmDownloadError(`Failed to fetch '${fileName}' from '${url}'.`);
}

export function buildGhAttestationArgs({ filePath, lock, bundlePath = null }) {
  if (!lock || typeof lock !== 'object') {
    throw new WasmDownloadError('Invalid lockfile metadata passed to buildGhAttestationArgs.');
  }
  if (typeof lock.tag !== 'string' || !LOCK_TAG_RE.test(lock.tag) || lock.tag.includes('..')) {
    throw new WasmDownloadError(`Refusing unsafe lockfile tag '${String(lock.tag)}' in gh attestation args.`);
  }
  if (
    typeof lock.repo !== 'string' ||
    !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(lock.repo) ||
    lock.repo.includes('..')
  ) {
    throw new WasmDownloadError(`Refusing unsafe lockfile repo '${String(lock.repo)}' in gh attestation args.`);
  }
  if (
    typeof lock.signerWorkflow !== 'string' ||
    !lock.signerWorkflow.startsWith(`${lock.repo}/`) ||
    lock.signerWorkflow.startsWith('-') ||
    lock.signerWorkflow.includes('..') ||
    /\s/.test(lock.signerWorkflow)
  ) {
    throw new WasmDownloadError(
      `Refusing unsafe signerWorkflow '${String(lock.signerWorkflow)}' in gh attestation args.`,
    );
  }
  const args = [
    'attestation',
    'verify',
    filePath,
    '--repo',
    lock.repo,
    '--signer-workflow',
    lock.signerWorkflow,
    '--source-ref',
    `refs/tags/${lock.tag}`,
    '--deny-self-hosted-runners',
  ];
  if (bundlePath && existsSync(bundlePath)) {
    args.push('--bundle', bundlePath);
  }
  return args;
}

export function verifyAttestation({
  filePaths,
  lock,
  bundlePath = null,
  spawnImpl = spawnSync,
  cwd = process.cwd(),
}) {
  const results = [];
  for (const filePath of filePaths) {
    const args = buildGhAttestationArgs({ filePath, lock, bundlePath });
    const proc = spawnImpl('gh', args, { cwd, encoding: 'utf8' });
    if (proc.error) {
      throw new Error(
        `Failed to execute 'gh ${args.join(' ')}': ${proc.error.message}. Install GitHub CLI (gh) or pass --allow-unattested in local dev.`,
      );
    }
    if (proc.status !== 0) {
      const detail = (proc.stderr || proc.stdout || '').trim();
      throw new Error(
        `Sigstore attestation verification failed for '${filePath}' (exit ${proc.status}): ${detail || 'unknown error'}`,
      );
    }
    results.push({ filePath, args, stdout: proc.stdout ?? '' });
  }
  return results;
}

function isTruthyFlag(val) {
  return val === '1' || val === 'true' || val === 'yes';
}

export async function ensureWasm(options = {}) {
  const env = options.env ?? process.env;
  const projectRoot = resolve(options.projectRoot ?? findProjectRoot(options.cwd ?? process.cwd()));
  const { config } = loadGerryConfig(projectRoot, options.configPath);
  const allowCustomRepo = Boolean(
    options.allowCustomRepo || isTruthyFlag(env.GERRY_ALLOW_CUSTOM_REPO),
  );
  const { lock, lockPath } = loadLockFile(projectRoot, options.lockPath, {
    config,
    allowCustomRepo,
    allowedRepos: options.allowedRepos,
    allowedSignerWorkflows: options.allowedSignerWorkflows,
  });

  const offline = Boolean(options.offline || isTruthyFlag(env.GERRY_OFFLINE));
  const strict = Boolean(
    options.strict ||
      config?.wasm?.strict ||
      isTruthyFlag(env.GERRY_STRICT) ||
      isTruthyFlag(env.CI),
  );
  const allowUnattested = Boolean(
    options.allowUnattested || env.GERRY_WASM_ALLOW_UNATTESTED === '1',
  );
  const requireAttestation = Boolean(options.attestation || (strict && !allowUnattested));
  const forceDownload = Boolean(options.force);
  const quiet = Boolean(options.quiet);
  const cacheDir = resolveWasmCacheDir(projectRoot, lock, options, config);
  const mirror = resolveMirrorSource(options.mirror ?? env.GERRY_WASM_MIRROR, projectRoot);
  const log = typeof options.log === 'function' ? options.log : (msg) => {
    if (!quiet) console.log(msg);
  };

  // Check if GERRY_WASM_DIR override points to an explicit directory containing all required files
  const explicitWasmDir = env.GERRY_WASM_DIR?.trim();
  if (explicitWasmDir && !options.ignoreEnvWasmDir) {
    const resolvedEnvDir = resolve(projectRoot, explicitWasmDir);
    const verifiedFiles = [];
    let allPresentAndValid = true;
    for (const file of lock.files) {
      const target = resolveSafeArtifactPath(resolvedEnvDir, file.name);
      if (!target || !existsSync(target)) {
        if (file.optional) {
          continue;
        }
        allPresentAndValid = false;
        break;
      }
      if (file.sha256) {
        if (!SHA256_HEX_RE.test(file.sha256)) {
          throw new WasmDownloadError(
            `gerry.lock.json entry '${file.name}' has invalid sha256 checksum.`,
          );
        }
        const actual = await sha256File(target);
        if (actual !== file.sha256) {
          throw new WasmIntegrityError(file.name, file.sha256, actual);
        }
      } else if (strict || requireAttestation) {
        throw new WasmDownloadError(
          `gerry.lock.json entry '${file.name}' has no pinned sha256 checksum (required in strict mode when using GERRY_WASM_DIR).`,
        );
      }
      verifiedFiles.push(target);
    }
    const requiredCount = lock.files.filter((f) => !f.optional).length;
    if (allPresentAndValid && verifiedFiles.length >= requiredCount) {
      let attested = false;
      if (requireAttestation) {
        const stamp = readVerifiedStamp(projectRoot, lock);
        if (stamp) {
          attested = true;
        } else {
          const bundlePath =
            options.bundlePath ??
            (lock.attestationBundle
              ? resolveSafeArtifactPath(resolvedEnvDir, lock.attestationBundle)
              : null);
          verifyAttestation({
            filePaths: verifiedFiles,
            lock,
            bundlePath,
            spawnImpl: options.spawnSync ?? spawnSync,
            cwd: projectRoot,
          });
          writeVerifiedStamp(
            projectRoot,
            lock,
            bundlePath && existsSync(bundlePath) ? 'gh-bundle' : 'gh-api',
          );
          attested = true;
        }
      }
      return {
        wasmDir: resolvedEnvDir,
        cacheHit: true,
        source: 'env:GERRY_WASM_DIR',
        files: verifiedFiles,
        attested,
        lockPath,
      };
    }
  }

  // 1. Check cache hit
  const missingOrStale = [];
  const cachedPaths = [];
  for (const file of lock.files) {
    const destPath = resolveSafeArtifactPath(cacheDir, file.name);
    if (!destPath) {
      throw new WasmDownloadError(`Unsafe artifact filename '${file.name}'.`);
    }
    if (file.optional && (!file.sha256 || !SHA256_HEX_RE.test(file.sha256))) {
      continue;
    }
    if (forceDownload || !existsSync(destPath)) {
      missingOrStale.push({ file, destPath });
      cachedPaths.push(destPath);
      continue;
    }
    if (!file.sha256) {
      missingOrStale.push({ file, destPath });
      cachedPaths.push(destPath);
      continue;
    }
    const actualSha = await sha256File(destPath);
    if (actualSha !== file.sha256) {
      if (!forceDownload) {
        // Tampered or mismatched cached binary must fail loudly unless --force is explicitly passed.
        throw new WasmIntegrityError(file.name, file.sha256, actualSha);
      }
    }
    cachedPaths.push(destPath);
  }

  if (missingOrStale.length === 0) {
    let attested = Boolean(readVerifiedStamp(projectRoot, lock));
    if (requireAttestation && !attested) {
      const bundlePath =
        options.bundlePath ??
        (lock.attestationBundle
          ? resolveSafeArtifactPath(cacheDir, lock.attestationBundle)
          : null);
      verifyAttestation({
        filePaths: cachedPaths,
        lock,
        bundlePath,
        spawnImpl: options.spawnSync ?? spawnSync,
        cwd: projectRoot,
      });
      writeVerifiedStamp(projectRoot, lock, bundlePath && existsSync(bundlePath) ? 'gh-bundle' : 'gh-api');
      attested = true;
    }
    return {
      wasmDir: cacheDir,
      cacheHit: true,
      source: 'cache',
      files: cachedPaths,
      attested,
      lockPath,
    };
  }

  // Ensure every missing/stale file actually has a pinned SHA-256 before attempting download/copy
  for (const item of missingOrStale) {
    if (!item.file.sha256 || !SHA256_HEX_RE.test(item.file.sha256)) {
      throw new WasmDownloadError(
        `gerry.lock.json entry '${item.file.name}' has no pinned sha256 checksum yet (unreleased manifest). Set GERRY_WASM_DIR or generate a signed release-manifest.json.`,
      );
    }
  }

  // 2. Offline check (local dir mirror IS offline-capable; remote HTTPS is NOT)
  if (offline && (!mirror || mirror.kind !== 'dir')) {
    throw new WasmOfflineError(missingOrStale.map((m) => m.file.name));
  }

  // 3. Populate cache from local mirror or verified HTTPS GitHub Release assets
  mkdirSync(cacheDir, { recursive: true });
  for (const { file, destPath } of missingOrStale) {
    if (mirror?.kind === 'dir') {
      const mirrorCandidate = resolveSafeArtifactPath(mirror.dirPath, file.name);
      if (file.optional && (!mirrorCandidate || !existsSync(mirrorCandidate))) {
        const idx = cachedPaths.indexOf(destPath);
        if (idx !== -1) cachedPaths.splice(idx, 1);
        continue;
      }
      await copyVerifiedMirrorFile({
        mirrorDir: mirror.dirPath,
        fileName: file.name,
        destPath,
        expectedSha256: file.sha256,
        expectedBytes: file.bytes,
      });
      log(`[gerry] Verified ${file.name} from local mirror`);
    } else {
      const downloadUrl =
        mirror?.kind === 'url'
          ? `${mirror.baseUrl}/${file.name}`
          : `https://github.com/${lock.repo}/releases/download/${lock.tag}/${file.name}`;
      try {
        await downloadVerifiedFile({
          url: downloadUrl,
          fileName: file.name,
          destPath,
          expectedSha256: file.sha256,
          expectedBytes: file.bytes,
          requireSha256: true,
          extraAllowedHosts: mirror?.kind === 'url' ? [mirror.host] : [],
          fetchImpl: options.fetch ?? globalThis.fetch,
          timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
          maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
        });
        log(`[gerry] Downloaded & verified ${file.name} (${file.sha256.slice(0, 12)}...)`);
      } catch (err) {
        if (file.optional && err instanceof WasmDownloadError && /HTTP 404\b/.test(err.message)) {
          const idx = cachedPaths.indexOf(destPath);
          if (idx !== -1) cachedPaths.splice(idx, 1);
          continue;
        }
        throw err;
      }
    }
  }

  // 4. Optional/strict attestation bundle + gh attestation verify
  let bundlePath = options.bundlePath ?? null;
  if (!bundlePath && lock.attestationBundle) {
    const candidateBundle = resolveSafeArtifactPath(cacheDir, lock.attestationBundle);
    if (candidateBundle) {
      if (mirror?.kind === 'dir') {
        const mirrorBundle = resolveSafeArtifactPath(mirror.dirPath, lock.attestationBundle);
        if (mirrorBundle && existsSync(mirrorBundle)) {
          bundlePath = mirrorBundle;
        }
      } else if (!offline && !existsSync(candidateBundle)) {
        const bundleUrl =
          mirror?.kind === 'url'
            ? `${mirror.baseUrl}/${lock.attestationBundle}`
            : `https://github.com/${lock.repo}/releases/download/${lock.tag}/${lock.attestationBundle}`;
        try {
          await downloadVerifiedFile({
            url: bundleUrl,
            fileName: lock.attestationBundle,
            destPath: candidateBundle,
            requireSha256: false,
            extraAllowedHosts: mirror?.kind === 'url' ? [mirror.host] : [],
            fetchImpl: options.fetch ?? globalThis.fetch,
            timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
            maxRetries: 1,
            fallbackMaxBytes: DEFAULT_ATTESTATION_BUNDLE_MAX_BYTES,
          });
          bundlePath = candidateBundle;
        } catch {
          // Attestation bundle download is best-effort unless strict attestation fails below.
        }
      } else if (existsSync(candidateBundle)) {
        bundlePath = candidateBundle;
      }
    }
  }

  let attested = false;
  if (requireAttestation) {
    verifyAttestation({
      filePaths: cachedPaths,
      lock,
      bundlePath,
      spawnImpl: options.spawnSync ?? spawnSync,
      cwd: projectRoot,
    });
    writeVerifiedStamp(
      projectRoot,
      lock,
      bundlePath && existsSync(bundlePath) ? 'gh-bundle' : 'gh-api',
    );
    attested = true;
    log(`[gerry] Sigstore provenance verified for ${lock.tag}`);
  } else if (!quiet) {
    log(
      `[gerry] Tip: run 'gerry wasm verify --attestation' (or set GERRY_STRICT=1) to verify Sigstore build provenance.`,
    );
  }

  return {
    wasmDir: cacheDir,
    cacheHit: false,
    source: mirror ? `mirror:${mirror.kind}` : 'github-release',
    files: cachedPaths,
    attested,
    lockPath,
  };
}

export async function fetchWasm(options = {}) {
  return ensureWasm({ ...options, force: true });
}

export async function verifyWasm(options = {}) {
  const env = options.env ?? process.env;
  const projectRoot = resolve(options.projectRoot ?? findProjectRoot(options.cwd ?? process.cwd()));
  const { config } = loadGerryConfig(projectRoot, options.configPath);
  const allowCustomRepo = Boolean(
    options.allowCustomRepo || isTruthyFlag(env.GERRY_ALLOW_CUSTOM_REPO),
  );
  const { lock, lockPath } = loadLockFile(projectRoot, options.lockPath, {
    config,
    allowCustomRepo,
    allowedRepos: options.allowedRepos,
    allowedSignerWorkflows: options.allowedSignerWorkflows,
  });
  const wasmDir =
    options.wasmDir ??
    (env.GERRY_WASM_DIR?.trim()
      ? resolve(projectRoot, env.GERRY_WASM_DIR.trim())
      : resolveWasmCacheDir(projectRoot, lock, options, config));

  const verifiedPaths = [];
  for (const file of lock.files) {
    const filePath = resolveSafeArtifactPath(wasmDir, file.name);
    if (!filePath || !existsSync(filePath)) {
      if (file.optional) {
        continue;
      }
      throw new WasmDownloadError(
        `Missing Wasm binary '${file.name}' in '${wasmDir}'. Run 'gerry wasm ensure' first.`,
      );
    }
    if (!file.sha256 || !SHA256_HEX_RE.test(file.sha256)) {
      throw new WasmDownloadError(
        `gerry.lock.json entry '${file.name}' has no pinned sha256 checksum.`,
      );
    }
    const actualSha = await sha256File(filePath);
    if (actualSha !== file.sha256) {
      throw new WasmIntegrityError(file.name, file.sha256, actualSha);
    }
    verifiedPaths.push(filePath);
  }

  const strict = Boolean(options.strict || isTruthyFlag(env.GERRY_STRICT));
  const checkAttestation = Boolean(options.attestation || strict) && !options.allowUnattested;
  let attested = false;
  if (checkAttestation) {
    const bundlePath =
      options.bundlePath ??
      (lock.attestationBundle ? resolveSafeArtifactPath(wasmDir, lock.attestationBundle) : null);
    verifyAttestation({
      filePaths: verifiedPaths,
      lock,
      bundlePath,
      spawnImpl: options.spawnSync ?? spawnSync,
      cwd: projectRoot,
    });
    writeVerifiedStamp(
      projectRoot,
      lock,
      bundlePath && existsSync(bundlePath) ? 'gh-bundle' : 'gh-api',
    );
    attested = true;
  }

  return {
    ok: true,
    wasmDir,
    lockPath,
    files: verifiedPaths,
    attested,
  };
}

export async function getWasmStatus(options = {}) {
  const env = options.env ?? process.env;
  const projectRoot = resolve(options.projectRoot ?? findProjectRoot(options.cwd ?? process.cwd()));
  const { config } = loadGerryConfig(projectRoot, options.configPath);
  const allowCustomRepo = Boolean(
    options.allowCustomRepo || isTruthyFlag(env.GERRY_ALLOW_CUSTOM_REPO),
  );
  const { lock, lockPath } = loadLockFile(projectRoot, options.lockPath, {
    config,
    allowCustomRepo,
    allowedRepos: options.allowedRepos,
    allowedSignerWorkflows: options.allowedSignerWorkflows,
  });
  const cacheDir = resolveWasmCacheDir(projectRoot, lock, options, config);
  const activeDir = env.GERRY_WASM_DIR?.trim()
    ? resolve(projectRoot, env.GERRY_WASM_DIR.trim())
    : cacheDir;

  const files = [];
  let allPresent = true;
  let allValid = true;
  for (const file of lock.files) {
    const filePath = resolveSafeArtifactPath(activeDir, file.name);
    const present = Boolean(filePath && existsSync(filePath));
    let actualSha256 = null;
    let actualBytes = 0;
    let shaMatch = false;
    if (present && filePath) {
      actualBytes = statSync(filePath).size;
      actualSha256 = await sha256File(filePath);
      shaMatch = Boolean(file.sha256 && actualSha256 === file.sha256);
    } else if (!file.optional) {
      allPresent = false;
    }
    if (!shaMatch && (!file.optional || present)) {
      allValid = false;
    }
    files.push({
      role: file.role,
      name: file.name,
      optional: Boolean(file.optional),
      path: filePath,
      present,
      expectedBytes: file.bytes,
      actualBytes,
      expectedSha256: file.sha256,
      actualSha256,
      shaMatch,
    });
  }

  const stamp = readVerifiedStamp(projectRoot, lock);
  return {
    projectRoot,
    lockPath,
    engine: lock.engine,
    tag: lock.tag,
    repo: lock.repo,
    wasmDir: activeDir,
    envOverride: env.GERRY_WASM_DIR?.trim() || null,
    mirror: env.GERRY_WASM_MIRROR?.trim() || null,
    offline: isTruthyFlag(env.GERRY_OFFLINE),
    strict: isTruthyFlag(env.GERRY_STRICT),
    allPresent,
    allValid,
    attestedStamp: stamp,
    files,
  };
}
