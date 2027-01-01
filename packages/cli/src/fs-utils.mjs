import { createHash } from 'node:crypto';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, resolve, sep } from 'node:path';
import { SAFE_FILENAME_RE, WINDOWS_RESERVED_BASENAMES } from './constants.mjs';

/**
 * Validates that an artifact filename is strictly safe across POSIX and Windows filesystems.
 * Rejects path separators, drive prefixes (`C:`), `..`, leading `-`, NUL/control characters,
 * and Windows reserved device names (`CON`, `NUL`, etc.).
 */
export function resolveSafeArtifactName(fileName) {
  if (typeof fileName !== 'string' || fileName.length === 0) {
    return null;
  }
  for (let i = 0; i < fileName.length; i++) {
    if (fileName.charCodeAt(i) < 32) {
      return null;
    }
  }
  if (
    fileName.startsWith('-') ||
    fileName === '.' ||
    fileName === '..' ||
    fileName.includes('..') ||
    fileName.includes(':') ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    !SAFE_FILENAME_RE.test(fileName)
  ) {
    return null;
  }
  const stem = (fileName.split('.')[0] ?? '').toUpperCase();
  if (WINDOWS_RESERVED_BASENAMES.has(stem)) {
    return null;
  }
  return fileName;
}

/**
 * Resolves `fileName` inside `baseDir`, guaranteeing strict directory containment.
 * Returns `null` if `fileName` is unsafe or escapes `baseDir`.
 */
export function resolveSafeArtifactPath(baseDir, fileName) {
  const safeName = resolveSafeArtifactName(fileName);
  if (!safeName || typeof baseDir !== 'string' || baseDir.length === 0) {
    return null;
  }
  const normalizedBase = resolve(baseDir);
  const candidate = resolve(normalizedBase, safeName);
  const basePrefix = normalizedBase.endsWith(sep) ? normalizedBase : `${normalizedBase}${sep}`;
  if (process.platform === 'win32') {
    if (!candidate.toLowerCase().startsWith(basePrefix.toLowerCase())) {
      return null;
    }
  } else if (!candidate.startsWith(basePrefix)) {
    return null;
  }
  return candidate;
}

export function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

export function renameWithWinRetry(srcPath, destPath) {
  let lastErr = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      renameSync(srcPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      const code = err && typeof err === 'object' ? err.code : '';
      if (
        process.platform === 'win32' &&
        (code === 'EPERM' || code === 'EACCES' || code === 'EBUSY')
      ) {
        const until = Date.now() + 25 * (attempt + 1);
        while (Date.now() < until) {
          // synchronous backoff for transient Windows AV / indexer locks
        }
        continue;
      }
      break;
    }
  }
  throw lastErr;
}

export function atomicWriteFile(absPath, content) {
  const dir = dirname(absPath);
  mkdirSync(dir, { recursive: true });
  const name = basename(absPath);
  const tmpPath = resolve(
    dir,
    `.${name}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.part`,
  );
  writeFileSync(tmpPath, content);
  try {
    renameWithWinRetry(tmpPath, absPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export function safeUnlink(absPath) {
  try {
    if (existsSync(absPath)) {
      unlinkSync(absPath);
    }
  } catch {
    // ignore cleanup errors
  }
}

export function findProjectRoot(startDir = process.cwd(), markerFiles = ['gerry.lock.json', 'package.json']) {
  let current = resolve(startDir);
  while (true) {
    for (const marker of markerFiles) {
      if (existsSync(resolve(current, marker))) {
        return current;
      }
    }
    const parent = dirname(current);
    if (parent === current) {
      return resolve(startDir);
    }
    current = parent;
  }
}

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * Recursively rejects `__proto__`, `constructor`, and `prototype` own/custom-proto keys
 * to prevent prototype pollution from untrusted agent or JSON payloads.
 */
export function assertNoPrototypePollution(value, ptr = '/') {
  if (value === null || typeof value !== 'object') {
    return;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoPrototypePollution(value[i], `${ptr}/${i}`);
    }
    return;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new Error(`Refusing non-plain object prototype at '${ptr}' (prototype pollution guard).`);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      throw new Error(`Refusing forbidden property '${key}' at '${ptr}' (prototype pollution guard).`);
    }
    assertNoPrototypePollution(value[key], `${ptr === '/' ? '' : ptr}/${key}`);
  }
}

export function readJsonIfExists(absPath) {
  if (!existsSync(absPath)) {
    return null;
  }
  const st = statSync(absPath);
  if (!st.isFile()) {
    throw new Error(`Expected file at '${absPath}', found non-file.`);
  }
  const parsed = JSON.parse(readFileSync(absPath, 'utf8'));
  assertNoPrototypePollution(parsed, '/');
  return parsed;
}
