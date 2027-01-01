/**
 * @gerry-engine/asset-cooker — Binary Scene Container (`gerry.gscene.bin/1` / `.gscnb`)
 *
 * Portable zero-dependency binary container format shared by the cooker/CLI
 * and runtime (`@gerry-engine/gameplay`) for single-request scene loading.
 *
 * Container layout (all integers Little-Endian, all sections 16-byte aligned):
 *
 * Header (32 bytes, offset 0..32):
 *   0x00 u32  magic       = 0x4e435347 ("GSCN" ASCII bytes 47 53 43 4e)
 *   0x04 u32  version     = 1 (`gerry.gscene.bin/1`)
 *   0x08 u32  flags       = bitmask (`GSCNB_FLAG_*`)
 *   0x0c u32  entryCount  = number of TOC entries (>= 1)
 *   0x10 u32  tocBytes    = total TOC + UTF-8 path string table bytes (% 16 == 0)
 *   0x14 u32  totalBytes  = total `.gscnb` container size (% 16 == 0)
 *   0x18 u64  fnv1a64     = FNV-1a 64-bit integrity checksum over [0..totalBytes]
 *                           with bytes [0x18..0x20] zeroed during calculation
 *
 * TOC Table (entryCount * 32 bytes starting at offset 0x20):
 *   +0x00 u32 pathOffset  = UTF-8 byte offset within the string table
 *   +0x04 u32 pathBytes   = UTF-8 byte length of canonical POSIX path (>= 1)
 *   +0x08 u32 dataOffset  = payload byte offset from start of file (% 16 == 0)
 *   +0x0c u32 dataBytes   = exact unpadded byte length of payload
 *   +0x10 u32 roleCode    = `GSCNB_ROLE` enum value
 *   +0x14 u32 entryFlags  = per-entry bitmask (`GSCNB_ENTRY_FLAG_*`)
 *   +0x18 u32 fnv1a32     = FNV-1a 32-bit integrity checksum of payload bytes
 *   +0x1c u32 reserved    = 0
 *
 * Path String Table (32 + entryCount * 32 .. 32 + tocBytes):
 *   UTF-8 canonical POSIX relative paths sorted strictly ascending by raw UTF-8
 *   byte order, zero-padded to a 16-byte boundary.
 *
 * Payloads (32 + tocBytes .. totalBytes):
 *   Each payload begins at a 16-byte-aligned offset (`dataOffset % 16 === 0`) and
 *   is zero-padded to the next 16-byte boundary, guaranteeing zero-copy safety
 *   for `Float32Array` / `Uint32Array` views when the container buffer is aligned.
 */

export const GSCNB_SCHEMA = 'gerry.gscene.bin/1';
export const GSCNB_MAGIC_STR = 'GSCN';
export const GSCNB_MAGIC = 0x4e435347; // "GSCN" LE
export const GSCNB_VERSION = 1;
export const GSCNB_HEADER_BYTES = 32;
export const GSCNB_TOC_ENTRY_BYTES = 32;
export const GSCNB_ALIGNMENT = 16;
export const GSCNB_MANIFEST_PATH = 'scene.gscene.json';
export const DEFAULT_GSCNB_MAX_TOTAL_BYTES = 256 * 1024 * 1024;
export const DEFAULT_GSCNB_MAX_ENTRY_COUNT = 16_384;
const GSCNB_U32_MAX = 0xffff_ffff;

export function assertNoPrototypePollution(value, label = 'JSON') {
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
      throw new Error(`Invalid ${label}: non-plain object prototype.`);
    }
    for (const key of Object.getOwnPropertyNames(cur)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new Error(`Invalid ${label}: forbidden prototype-pollution key '${key}'.`);
      }
      stack.push(cur[key]);
    }
  }
}

function resolveBundleCaps(options = {}) {
  const maxTotalBytes =
    options.maxTotalBytes === undefined ? DEFAULT_GSCNB_MAX_TOTAL_BYTES : options.maxTotalBytes;
  const maxEntryCount =
    options.maxEntryCount === undefined ? DEFAULT_GSCNB_MAX_ENTRY_COUNT : options.maxEntryCount;
  if (
    typeof maxTotalBytes !== 'number' ||
    !Number.isInteger(maxTotalBytes) ||
    maxTotalBytes < GSCNB_HEADER_BYTES ||
    maxTotalBytes > GSCNB_U32_MAX
  ) {
    throw new RangeError(
      `Invalid maxTotalBytes (${String(maxTotalBytes)}): expected integer in [${GSCNB_HEADER_BYTES}, ${GSCNB_U32_MAX}].`,
    );
  }
  if (
    typeof maxEntryCount !== 'number' ||
    !Number.isInteger(maxEntryCount) ||
    maxEntryCount < 1
  ) {
    throw new RangeError(
      `Invalid maxEntryCount (${String(maxEntryCount)}): expected positive integer.`,
    );
  }
  return { maxTotalBytes, maxEntryCount };
}

export const GSCNB_FLAG_SORTED_PATHS = 1 << 0;
export const GSCNB_FLAG_NORMALIZED_MANIFEST = 1 << 1;

export const GSCNB_ENTRY_FLAG_UTF8 = 1 << 0;
export const GSCNB_ENTRY_FLAG_JSON = 1 << 1;

export const GSCNB_ROLE = Object.freeze({
  ASSET: 0,
  SCENE_MANIFEST: 1,
  COLLISION: 2,
  MESH: 3,
  VAT_JSON: 4,
  TEXTURE: 5,
  ENVIRONMENT: 6,
  AUDIO: 7,
});

const ROLE_CODE_TO_NAME = Object.freeze([
  'asset',
  'scene-manifest',
  'collision',
  'mesh',
  'vat-json',
  'texture',
  'environment',
  'audio',
]);

const ROLE_NAME_TO_CODE = Object.freeze({
  asset: GSCNB_ROLE.ASSET,
  'scene-manifest': GSCNB_ROLE.SCENE_MANIFEST,
  manifest: GSCNB_ROLE.SCENE_MANIFEST,
  collision: GSCNB_ROLE.COLLISION,
  mesh: GSCNB_ROLE.MESH,
  'vat-json': GSCNB_ROLE.VAT_JSON,
  vat: GSCNB_ROLE.VAT_JSON,
  texture: GSCNB_ROLE.TEXTURE,
  environment: GSCNB_ROLE.ENVIRONMENT,
  audio: GSCNB_ROLE.AUDIO,
});

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8', { fatal: true });

const FNV1A32_OFFSET = 0x811c9dc5;
const FNV1A32_PRIME = 0x01000193;
const FNV1A64_OFFSET = 0xcbf29ce484222325n;
const FNV1A64_PRIME = 0x100000001b3n;
const U64_MASK = 0xffffffffffffffffn;

/**
 * Align a non-negative integer size up to `GSCNB_ALIGNMENT` (16 bytes).
 * @param {number} value
 * @returns {number}
 */
export function align16(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`align16 expected non-negative safe integer, got ${String(value)}.`);
  }
  const aligned = Math.ceil(value / GSCNB_ALIGNMENT) * GSCNB_ALIGNMENT;
  if (!Number.isSafeInteger(aligned)) {
    throw new RangeError(`align16 overflowed safe integer range for ${String(value)}.`);
  }
  return aligned;
}

/**
 * Compare two UTF-8 byte arrays in deterministic unsigned byte order.
 * @param {Uint8Array} a
 * @param {Uint8Array} b
 * @returns {number}
 */
function compareUtf8Bytes(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) {
      return a[i] < b[i] ? -1 : 1;
    }
  }
  if (a.length === b.length) return 0;
  return a.length < b.length ? -1 : 1;
}

/**
 * Compute unsigned 32-bit FNV-1a digest.
 * @param {Uint8Array} bytes
 * @returns {number}
 */
export function computeFnv1a32(bytes) {
  let hash = FNV1A32_OFFSET;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, FNV1A32_PRIME) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Compute 64-bit FNV-1a digest over `bytes`, optionally treating `[skipStart, skipEnd)` as zero bytes.
 * @param {Uint8Array} bytes
 * @param {number} [skipStart=-1]
 * @param {number} [skipEnd=-1]
 * @returns {bigint}
 */
export function computeFnv1a64(bytes, skipStart = -1, skipEnd = -1) {
  let hash = FNV1A64_OFFSET;
  for (let i = 0; i < bytes.length; i++) {
    const b = i >= skipStart && i < skipEnd ? 0n : BigInt(bytes[i]);
    hash = ((hash ^ b) * FNV1A64_PRIME) & U64_MASK;
  }
  return hash;
}

/**
 * Convert raw input (ArrayBuffer or ArrayBufferView) to a Uint8Array without copying.
 * @param {ArrayBuffer | ArrayBufferView} input
 * @returns {Uint8Array}
 */
function toUint8Array(input) {
  if (input instanceof Uint8Array) {
    // Unwrap Node Buffer (which subclasses Uint8Array) to a standard Uint8Array view without copying
    if (Object.getPrototypeOf(input) !== Uint8Array.prototype) {
      return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
    }
    return input;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('Scene bundle input must be an ArrayBuffer or ArrayBufferView');
}

/**
 * Convert binary payload input (Uint8Array / ArrayBuffer / Buffer / string) to Uint8Array.
 * @param {ArrayBuffer | ArrayBufferView | string} data
 * @returns {Uint8Array}
 */
function coerceEntryBytes(data) {
  if (typeof data === 'string') {
    return textEncoder.encode(data);
  }
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  throw new TypeError('Bundle entry data must be a string, ArrayBuffer, or ArrayBufferView');
}

/**
 * Format 64-bit unsigned bigint or 32-bit number as lowercase fixed-width hex.
 * @param {bigint | number} value
 * @param {number} digits
 * @returns {string}
 */
function toHex(value, digits) {
  return value.toString(16).padStart(digits, '0');
}

/**
 * Split an asset reference string into its clean path part and trailing `?query#fragment` suffix.
 * Example: `"props/crate.glb#Lid"` -> `{ refPath: "props/crate.glb", suffix: "#Lid", fragment: "#Lid" }`.
 * @param {string} rawRef
 * @returns {{ refPath: string, suffix: string, query: string, fragment: string }}
 */
export function splitAssetRef(rawRef) {
  if (typeof rawRef !== 'string') {
    throw new TypeError('Asset reference must be a string');
  }
  const trimmed = rawRef.trim();
  const hashIdx = trimmed.indexOf('#');
  const beforeHash = hashIdx >= 0 ? trimmed.slice(0, hashIdx) : trimmed;
  const fragment = hashIdx >= 0 ? trimmed.slice(hashIdx) : '';
  const queryIdx = beforeHash.indexOf('?');
  const refPath = (queryIdx >= 0 ? beforeHash.slice(0, queryIdx) : beforeHash).trim();
  const query = queryIdx >= 0 ? beforeHash.slice(queryIdx) : '';
  return {
    refPath,
    suffix: `${query}${fragment}`,
    query,
    fragment,
  };
}

/**
 * Strip `?query` and `#fragment` from an asset ref and return just the normalized file ref.
 * @param {string} rawRef
 * @returns {string}
 */
export function stripAssetRefFragment(rawRef) {
  return splitAssetRef(rawRef).refPath;
}

/**
 * Detect whether an asset reference is a built-in engine token (never packed as a file).
 * @param {string} ref
 * @returns {boolean}
 */
export function isBuiltinAssetRef(ref) {
  return typeof ref === 'string' && ref.trim().toLowerCase().startsWith('builtin:');
}

/**
 * Validate and normalize a canonical relative POSIX path inside a `.gscnb` container.
 * Rejects empty paths, leading slashes, Windows drive letters, UNC paths, schemes,
 * control characters, `?`, `#`, empty segments, `.`, and `..` traversal segments.
 *
 * @param {string} rawPath
 * @returns {string}
 */
export function normalizeBundlePath(rawPath) {
  if (typeof rawPath !== 'string') {
    throw new TypeError('Bundle entry path must be a string');
  }
  if (rawPath.length === 0) {
    throw new Error('Bundle entry path must not be empty');
  }
  for (let i = 0; i < rawPath.length; i++) {
    const code = rawPath.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      throw new Error(`Invalid control character in bundle path: ${JSON.stringify(rawPath)}`);
    }
  }
  const slashNormalized = rawPath.replace(/\\/g, '/').trim();
  if (!slashNormalized) {
    throw new Error('Bundle entry path must not be blank');
  }
  if (slashNormalized.startsWith('/')) {
    throw new Error(`Bundle entry path must be relative (no leading "/"): ${rawPath}`);
  }
  if (/^[a-zA-Z]:/.test(slashNormalized)) {
    throw new Error(`Windows drive paths are forbidden in bundle paths: ${rawPath}`);
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(slashNormalized)) {
    throw new Error(`URI scheme is forbidden in bundle paths: ${rawPath}`);
  }
  if (slashNormalized.includes('#') || slashNormalized.includes('?')) {
    throw new Error(`Query/fragment suffixes must be stripped before bundle path key normalization: ${rawPath}`);
  }

  const segments = slashNormalized.split('/');
  const clean = [];
  for (const seg of segments) {
    if (!seg || seg === '.') {
      throw new Error(`Bundle entry path must be canonical without empty or "." segments: ${rawPath}`);
    }
    if (seg === '..') {
      throw new Error(`Path traversal ("..") is forbidden in bundle paths: ${rawPath}`);
    }
    clean.push(seg);
  }
  return clean.join('/');
}

/**
 * Resolve a bundle-internal asset reference (stripping `#NodeName` fragment and optional `./` or `/`).
 * Rejects traversal (`..`) and URL schemes.
 * @param {string} rawRef
 * @returns {{ path: string, suffix: string, fragment: string }}
 */
export function resolveBundleLookupRef(rawRef) {
  const { refPath, suffix, fragment } = splitAssetRef(rawRef);
  let trimmed = refPath.replace(/\\/g, '/');
  if (trimmed.startsWith('./')) {
    trimmed = trimmed.slice(2);
  } else if (trimmed.startsWith('/')) {
    trimmed = trimmed.slice(1);
  }
  return {
    path: normalizeBundlePath(trimmed),
    suffix,
    fragment,
  };
}

/**
 * Resolve a role string or numeric code to a valid `GSCNB_ROLE` code and canonical role name.
 * @param {string | number | undefined} role
 * @returns {{ roleCode: number, roleName: string }}
 */
export function normalizeBundleRole(role) {
  if (role === undefined || role === null) {
    return { roleCode: GSCNB_ROLE.ASSET, roleName: 'asset' };
  }
  if (typeof role === 'number') {
    if (!Number.isInteger(role) || role < 0 || role >= ROLE_CODE_TO_NAME.length) {
      throw new RangeError(`Unknown .gscnb roleCode: ${role}`);
    }
    return { roleCode: role, roleName: ROLE_CODE_TO_NAME[role] };
  }
  if (typeof role === 'string') {
    const key = role.trim().toLowerCase();
    const code = ROLE_NAME_TO_CODE[key];
    if (code === undefined) {
      throw new Error(`Unknown .gscnb role: ${role}`);
    }
    return { roleCode: code, roleName: ROLE_CODE_TO_NAME[code] };
  }
  throw new TypeError(`Invalid .gscnb role type: ${typeof role}`);
}

/**
 * Build a deterministic, 16-byte-aligned `.gscnb` binary scene bundle container.
 *
 * Accepts either:
 * - `{ manifest, entries, flags? }` where `manifest` is serialized cleanly to `"scene.gscene.json"`, OR
 * - `{ entries, flags? }` where `entries` already includes `{ path: "scene.gscene.json", role: "scene-manifest", data }`.
 *
 * Duplicate entries with the exact same normalized canonical POSIX path are rejected
 * unless identical deduplication was already performed upstream, OR pass `deduplicate: true`
 * to allow idempotent identical-path deduplication (rejecting conflicting payloads for the same path).
 *
 * @param {{
 *   manifest?: Record<string, unknown> | string | ArrayBuffer | ArrayBufferView,
 *   manifestPath?: string,
 *   entries?: Array<{
 *     path: string,
 *     data: ArrayBuffer | ArrayBufferView | string,
 *     role?: string | number,
 *     flags?: number,
 *   }>,
 *   flags?: number,
 *   deduplicate?: boolean,
 * }} options
 * @returns {Uint8Array}
 */
export function buildSceneBundle(options) {
  if (!options || typeof options !== 'object') {
    throw new TypeError('buildSceneBundle(options) requires an options object');
  }

  const inputEntries = Array.isArray(options.entries) ? options.entries : [];
  const { maxTotalBytes, maxEntryCount } = resolveBundleCaps(options);
  const manifestPath = normalizeBundlePath(options.manifestPath ?? GSCNB_MANIFEST_PATH);
  const allowDedup = options.deduplicate === true;
  let flags = ((options.flags ?? 0) >>> 0) | GSCNB_FLAG_SORTED_PATHS;

  /** @type {Map<string, { path: string, pathBytes: Uint8Array, bytes: Uint8Array, roleCode: number, entryFlags: number, fnv1a32: number }>} */
  const preparedMap = new Map();

  const registerEntry = (rawPath, rawData, rawRole, rawEntryFlags = 0) => {
    const path = normalizeBundlePath(rawPath);
    const bytes = coerceEntryBytes(rawData);
    const { roleCode } = normalizeBundleRole(rawRole);
    const fnv1a32 = computeFnv1a32(bytes);
    const entryFlags = (rawEntryFlags >>> 0);

    const existing = preparedMap.get(path);
    if (existing) {
      if (!allowDedup) {
        throw new Error(`Duplicate .gscnb bundle path: ${path}`);
      }
      if (existing.bytes.byteLength !== bytes.byteLength || existing.fnv1a32 !== fnv1a32) {
        throw new Error(`Conflicting duplicate payload for .gscnb bundle path: ${path}`);
      }
      return;
    }

    if (preparedMap.size >= maxEntryCount) {
      throw new Error(
        `Bundle entry count exceeds maxEntryCount (${preparedMap.size + 1} > ${maxEntryCount}).`,
      );
    }

    preparedMap.set(path, {
      path,
      pathBytes: textEncoder.encode(path),
      bytes,
      roleCode,
      entryFlags,
      fnv1a32,
    });
  };

  if (options.manifest !== undefined && options.manifest !== null) {
    flags |= GSCNB_FLAG_NORMALIZED_MANIFEST;
    let manifestBytes;
    if (typeof options.manifest === 'string') {
      manifestBytes = textEncoder.encode(options.manifest);
    } else if (options.manifest instanceof Uint8Array || options.manifest instanceof ArrayBuffer || ArrayBuffer.isView(options.manifest)) {
      manifestBytes = coerceEntryBytes(options.manifest);
    } else {
      assertNoPrototypePollution(options.manifest, 'scene bundle manifest');
      manifestBytes = textEncoder.encode(`${JSON.stringify(options.manifest, null, 2)}\n`);
    }
    registerEntry(
      manifestPath,
      manifestBytes,
      GSCNB_ROLE.SCENE_MANIFEST,
      GSCNB_ENTRY_FLAG_UTF8 | GSCNB_ENTRY_FLAG_JSON,
    );
  }

  for (const item of inputEntries) {
    if (!item || typeof item !== 'object') {
      throw new TypeError('Each bundle entry must be an object { path, data, role?, flags? }');
    }
    const inferredRole =
      item.role !== undefined
        ? item.role
        : item.path === manifestPath
          ? GSCNB_ROLE.SCENE_MANIFEST
          : GSCNB_ROLE.ASSET;
    let entryFlags = item.flags ?? 0;
    if (inferredRole === GSCNB_ROLE.SCENE_MANIFEST || inferredRole === 'scene-manifest') {
      entryFlags |= GSCNB_ENTRY_FLAG_UTF8 | GSCNB_ENTRY_FLAG_JSON;
    } else if (typeof item.data === 'string') {
      entryFlags |= GSCNB_ENTRY_FLAG_UTF8;
      if (item.path.toLowerCase().endsWith('.json')) {
        entryFlags |= GSCNB_ENTRY_FLAG_JSON;
      }
    }
    registerEntry(item.path, item.data, inferredRole, entryFlags);
  }

  if (preparedMap.size === 0) {
    throw new Error('Cannot build an empty .gscnb bundle (at least one manifest entry is required)');
  }

  const sortedEntries = Array.from(preparedMap.values()).sort((a, b) =>
    compareUtf8Bytes(a.pathBytes, b.pathBytes),
  );

  const hasManifest = sortedEntries.some((entry) => entry.roleCode === GSCNB_ROLE.SCENE_MANIFEST);
  if (!hasManifest) {
    throw new Error('Cannot build a .gscnb bundle without a scene-manifest entry');
  }

  const entryCount = sortedEntries.length;
  const tocRecordsBytes = entryCount * GSCNB_TOC_ENTRY_BYTES;

  let rawStringBytes = 0;
  for (const entry of sortedEntries) {
    rawStringBytes += entry.pathBytes.byteLength;
  }

  const tocBytes = align16(tocRecordsBytes + rawStringBytes);
  const payloadStart = GSCNB_HEADER_BYTES + tocBytes;

  let payloadCursor = payloadStart;
  const layout = sortedEntries.map((entry) => {
    const dataOffset = payloadCursor;
    const dataBytes = entry.bytes.byteLength;
    const alignedSpan = align16(dataBytes);
    payloadCursor += alignedSpan;
    if (payloadCursor > maxTotalBytes || payloadCursor > GSCNB_U32_MAX) {
      throw new Error(
        `Bundle totalBytes exceeds limit (${payloadCursor} > ${Math.min(maxTotalBytes, GSCNB_U32_MAX)} B).`,
      );
    }
    return {
      ...entry,
      dataOffset,
      dataBytes,
    };
  });

  const totalBytes = align16(payloadCursor);
  if (totalBytes > maxTotalBytes || totalBytes > GSCNB_U32_MAX) {
    throw new Error(
      `Bundle totalBytes exceeds limit (${totalBytes} > ${Math.min(maxTotalBytes, GSCNB_U32_MAX)} B).`,
    );
  }
  const buffer = new ArrayBuffer(totalBytes);
  const out = new Uint8Array(buffer);
  const dv = new DataView(buffer);

  // Header (32 bytes)
  dv.setUint32(0, GSCNB_MAGIC, true);
  dv.setUint32(4, GSCNB_VERSION, true);
  dv.setUint32(8, flags >>> 0, true);
  dv.setUint32(12, entryCount >>> 0, true);
  dv.setUint32(16, tocBytes >>> 0, true);
  dv.setUint32(20, totalBytes >>> 0, true);
  dv.setBigUint64(24, 0n, true); // Placeholder for whole-container FNV-1a-64

  const stringTableStart = GSCNB_HEADER_BYTES + tocRecordsBytes;
  let stringCursor = 0;

  for (let i = 0; i < layout.length; i++) {
    const entry = layout[i];
    const tocOffset = GSCNB_HEADER_BYTES + i * GSCNB_TOC_ENTRY_BYTES;

    dv.setUint32(tocOffset + 0, stringCursor >>> 0, true);
    dv.setUint32(tocOffset + 4, entry.pathBytes.byteLength >>> 0, true);
    dv.setUint32(tocOffset + 8, entry.dataOffset >>> 0, true);
    dv.setUint32(tocOffset + 12, entry.dataBytes >>> 0, true);
    dv.setUint32(tocOffset + 16, entry.roleCode >>> 0, true);
    dv.setUint32(tocOffset + 20, entry.entryFlags >>> 0, true);
    dv.setUint32(tocOffset + 24, entry.fnv1a32 >>> 0, true);
    dv.setUint32(tocOffset + 28, 0, true);

    out.set(entry.pathBytes, stringTableStart + stringCursor);
    stringCursor += entry.pathBytes.byteLength;

    if (entry.dataBytes > 0) {
      out.set(entry.bytes, entry.dataOffset);
    }
  }

  const fnv1a64 = computeFnv1a64(out, 24, 32);
  dv.setBigUint64(24, fnv1a64, true);

  return out;
}

/**
 * Parse and strictly validate a `.gscnb` binary scene bundle container.
 * Returns zero-copy `Uint8Array` views over the source buffer.
 *
 * @param {ArrayBuffer | ArrayBufferView} input
 * @param {{ verifyChecksums?: boolean, requireManifest?: boolean }} [options]
 * @returns {{
 *   schema: string,
 *   magic: string,
 *   version: number,
 *   flags: number,
 *   entryCount: number,
 *   headerBytes: number,
 *   tocBytes: number,
 *   totalBytes: number,
 *   fnv1a64: bigint,
 *   fnv1a64Hex: string,
 *   entries: Array<{
 *     index: number,
 *     path: string,
 *     roleCode: number,
 *     role: string,
 *     entryFlags: number,
 *     dataOffset: number,
 *     dataBytes: number,
 *     fnv1a32: number,
 *     fnv1a32Hex: string,
 *     data: Uint8Array,
 *   }>,
 *   byPath: Map<string, any>,
 *   manifestEntry: any,
 * }}
 */
export function parseSceneBundle(input, options = {}) {
  const bytes = toUint8Array(input);
  const { maxTotalBytes, maxEntryCount } = resolveBundleCaps(options);
  const verifyChecksums = options.verifyChecksums !== false;
  const requireManifest = options.requireManifest !== false;

  if (bytes.byteLength < GSCNB_HEADER_BYTES) {
    throw new Error(`Invalid .gscnb bundle: buffer truncated (${bytes.byteLength} bytes < ${GSCNB_HEADER_BYTES})`);
  }
  if (bytes.byteLength > maxTotalBytes) {
    throw new Error(
      `Invalid .gscnb bundle: size ${bytes.byteLength} B exceeds maxTotalBytes (${maxTotalBytes} B).`,
    );
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== GSCNB_MAGIC) {
    throw new Error(
      `Invalid .gscnb magic: expected 0x${toHex(GSCNB_MAGIC, 8)} ("GSCN"), got 0x${toHex(magic >>> 0, 8)}`,
    );
  }

  const version = dv.getUint32(4, true);
  if (version !== GSCNB_VERSION) {
    throw new Error(`Unsupported .gscnb version: expected ${GSCNB_VERSION}, got ${version}`);
  }

  const flags = dv.getUint32(8, true);
  const entryCount = dv.getUint32(12, true);
  const tocBytes = dv.getUint32(16, true);
  const totalBytes = dv.getUint32(20, true);
  const fnv1a64 = dv.getBigUint64(24, true);

  if (totalBytes > maxTotalBytes) {
    throw new Error(
      `Invalid .gscnb totalBytes: header=${totalBytes} exceeds maxTotalBytes (${maxTotalBytes} B).`,
    );
  }
  if (totalBytes !== bytes.byteLength) {
    throw new Error(`Invalid .gscnb totalBytes: header=${totalBytes}, actual=${bytes.byteLength}`);
  }
  if ((totalBytes % GSCNB_ALIGNMENT) !== 0) {
    throw new Error(`Invalid .gscnb alignment: totalBytes (${totalBytes}) is not 16-byte aligned`);
  }
  if ((tocBytes % GSCNB_ALIGNMENT) !== 0) {
    throw new Error(`Invalid .gscnb alignment: tocBytes (${tocBytes}) is not 16-byte aligned`);
  }
  if (entryCount === 0 || entryCount > maxEntryCount) {
    throw new Error(
      `Invalid .gscnb bundle: entryCount (${entryCount}) exceeds maxEntryCount [1, ${maxEntryCount}].`,
    );
  }

  const tocRecordsBytes = entryCount * GSCNB_TOC_ENTRY_BYTES;
  if (tocRecordsBytes > tocBytes || GSCNB_HEADER_BYTES + tocBytes > totalBytes) {
    throw new Error(
      `Invalid .gscnb section bounds: entryCount=${entryCount}, tocBytes=${tocBytes}, totalBytes=${totalBytes}`,
    );
  }

  if (verifyChecksums) {
    const actualBlobHash = computeFnv1a64(bytes, 24, 32);
    if (actualBlobHash !== fnv1a64) {
      throw new Error(
        `Corrupt .gscnb container: FNV-1a-64 mismatch (expected 0x${toHex(fnv1a64, 16)}, got 0x${toHex(actualBlobHash, 16)})`,
      );
    }
  }

  const stringTableStart = GSCNB_HEADER_BYTES + tocRecordsBytes;
  const stringTableMaxBytes = tocBytes - tocRecordsBytes;
  const payloadStart = GSCNB_HEADER_BYTES + tocBytes;

  const entries = [];
  const byPath = new Map();
  let manifestEntry = null;
  let prevPathBytes = null;
  let expectedMinDataOffset = payloadStart;

  for (let i = 0; i < entryCount; i++) {
    const tocOffset = GSCNB_HEADER_BYTES + i * GSCNB_TOC_ENTRY_BYTES;
    const pathOffset = dv.getUint32(tocOffset + 0, true);
    const pathBytesLen = dv.getUint32(tocOffset + 4, true);
    const dataOffset = dv.getUint32(tocOffset + 8, true);
    const dataBytes = dv.getUint32(tocOffset + 12, true);
    const roleCode = dv.getUint32(tocOffset + 16, true);
    const entryFlags = dv.getUint32(tocOffset + 20, true);
    const fnv1a32 = dv.getUint32(tocOffset + 24, true);

    if (pathBytesLen === 0 || pathOffset + pathBytesLen > stringTableMaxBytes) {
      throw new Error(`Invalid .gscnb path slice in TOC entry #${i}`);
    }

    const rawPathBytes = bytes.subarray(stringTableStart + pathOffset, stringTableStart + pathOffset + pathBytesLen);
    if (prevPathBytes && compareUtf8Bytes(prevPathBytes, rawPathBytes) >= 0) {
      throw new Error(`Invalid .gscnb TOC ordering or duplicate path at entry #${i}`);
    }
    prevPathBytes = rawPathBytes;

    const decodedPath = textDecoder.decode(rawPathBytes);
    const normalizedPath = normalizeBundlePath(decodedPath);
    if (normalizedPath !== decodedPath) {
      throw new Error(`Non-canonical .gscnb path at entry #${i}: ${decodedPath}`);
    }
    if (byPath.has(normalizedPath)) {
      throw new Error(`Duplicate .gscnb entry path: ${normalizedPath}`);
    }

    if ((dataOffset % GSCNB_ALIGNMENT) !== 0) {
      throw new Error(`Unaligned .gscnb payload at ${normalizedPath}: offset=${dataOffset}`);
    }
    if (dataOffset < expectedMinDataOffset || dataOffset + dataBytes > totalBytes) {
      throw new Error(
        `Invalid .gscnb payload bounds at ${normalizedPath}: offset=${dataOffset}, bytes=${dataBytes}`,
      );
    }
    expectedMinDataOffset = dataOffset + align16(dataBytes);

    const data = bytes.subarray(dataOffset, dataOffset + dataBytes);
    if (verifyChecksums) {
      const actualEntryHash = computeFnv1a32(data);
      if (actualEntryHash !== fnv1a32) {
        throw new Error(
          `Corrupt .gscnb entry ${normalizedPath}: FNV-1a-32 mismatch (expected 0x${toHex(fnv1a32, 8)}, got 0x${toHex(actualEntryHash, 8)})`,
        );
      }
    }

    const roleName =
      roleCode >= 0 && roleCode < ROLE_CODE_TO_NAME.length ? ROLE_CODE_TO_NAME[roleCode] : 'asset';

    const entry = {
      index: i,
      path: normalizedPath,
      roleCode,
      role: roleName,
      entryFlags,
      dataOffset,
      dataBytes,
      fnv1a32,
      fnv1a32Hex: toHex(fnv1a32, 8),
      data,
    };

    entries.push(entry);
    byPath.set(normalizedPath, entry);
    if (roleCode === GSCNB_ROLE.SCENE_MANIFEST && !manifestEntry) {
      manifestEntry = entry;
    }
  }

  if (requireManifest && !manifestEntry) {
    throw new Error('Invalid .gscnb bundle: missing scene-manifest entry');
  }

  return {
    schema: GSCNB_SCHEMA,
    magic: GSCNB_MAGIC_STR,
    version,
    flags,
    entryCount,
    headerBytes: GSCNB_HEADER_BYTES,
    tocBytes,
    totalBytes,
    fnv1a64,
    fnv1a64Hex: toHex(fnv1a64, 16),
    entries,
    byPath,
    manifestEntry,
  };
}

/**
 * Unpack a `.gscnb` container and parse its `gerry.scene/1` JSON manifest,
 * providing helpers for zero-copy entry byte lookup and typed array slicing.
 *
 * @param {ArrayBuffer | ArrayBufferView} input
 * @param {{ verifyChecksums?: boolean }} [options]
 */
export function unpackSceneBundle(input, options = {}) {
  const parsed = parseSceneBundle(input, { ...options, requireManifest: true });
  const manifestText = textDecoder.decode(parsed.manifestEntry.data);
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
    assertNoPrototypePollution(manifest, `.gscnb manifest (${parsed.manifestEntry.path})`);
  } catch (err) {
    throw new Error(
      `Invalid JSON in .gscnb manifest (${parsed.manifestEntry.path}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const getEntry = (ref) => {
    const { path } = resolveBundleLookupRef(ref);
    return parsed.byPath.get(path) ?? null;
  };

  const requireEntry = (ref) => {
    const entry = getEntry(ref);
    if (!entry) {
      throw new Error(`Asset not found inside .gscnb bundle: ${ref}`);
    }
    return entry;
  };

  const getBytes = (ref) => requireEntry(ref).data;
  const getText = (ref) => textDecoder.decode(requireEntry(ref).data);
  const getJson = (ref) => {
    const parsedJson = JSON.parse(getText(ref));
    assertNoPrototypePollution(parsedJson, `.gscnb JSON entry (${String(ref)})`);
    return parsedJson;
  };

  /**
   * Create a zero-copy TypedArray view when the entry's backing memory offset is aligned to `Ctor.BYTES_PER_ELEMENT`
   * (guaranteed for standalone `.gscnb` buffers since every `dataOffset % 16 === 0`).
   * @template {Float32Array | Uint32Array | Int32Array | Uint16Array} T
   * @param {string} ref
   * @param {new (buffer: ArrayBufferLike, byteOffset: number, length: number) => T} TypedArrayCtor
   * @returns {T}
   */
  const getTypedView = (ref, TypedArrayCtor) => {
    const entry = requireEntry(ref);
    const elemBytes = TypedArrayCtor.BYTES_PER_ELEMENT;
    if ((entry.data.byteLength % elemBytes) !== 0) {
      throw new Error(
        `Entry ${entry.path} (${entry.data.byteLength} B) is not a multiple of ${elemBytes} bytes`,
      );
    }
    // Container guarantees `(dataOffset % 16) === 0`; if the caller's outer view also preserves alignment,
    // construct a zero-copy view directly over the backing buffer (else clone into an aligned buffer).
    if ((entry.data.byteOffset % elemBytes) === 0) {
      return new TypedArrayCtor(
        entry.data.buffer,
        entry.data.byteOffset,
        entry.data.byteLength / elemBytes,
      );
    }
    const alignedCopy = entry.data.slice();
    return new TypedArrayCtor(
      alignedCopy.buffer,
      alignedCopy.byteOffset,
      alignedCopy.byteLength / elemBytes,
    );
  };

  return {
    schema: parsed.schema,
    header: {
      magic: parsed.magic,
      version: parsed.version,
      flags: parsed.flags,
      entryCount: parsed.entryCount,
      headerBytes: parsed.headerBytes,
      tocBytes: parsed.tocBytes,
      totalBytes: parsed.totalBytes,
      fnv1a64: parsed.fnv1a64,
      fnv1a64Hex: parsed.fnv1a64Hex,
    },
    manifest,
    manifestPath: parsed.manifestEntry.path,
    entries: parsed.entries,
    byPath: parsed.byPath,
    hasEntry: (ref) => getEntry(ref) !== null,
    getEntry,
    getBytes,
    getText,
    getJson,
    getFloat32View: (ref) => getTypedView(ref, Float32Array),
    getUint32View: (ref) => getTypedView(ref, Uint32Array),
  };
}

/**
 * Inspect a `.gscnb` container and return a JSON-serializable summary without materializing payload buffers.
 *
 * @param {ArrayBuffer | ArrayBufferView} input
 * @param {{ verifyChecksums?: boolean }} [options]
 */
export function inspectSceneBundle(input, options = {}) {
  const parsed = parseSceneBundle(input, { ...options, requireManifest: false });
  return {
    schema: parsed.schema,
    magic: parsed.magic,
    version: parsed.version,
    flags: parsed.flags,
    entryCount: parsed.entryCount,
    headerBytes: parsed.headerBytes,
    tocBytes: parsed.tocBytes,
    totalBytes: parsed.totalBytes,
    fnv1a64Hex: parsed.fnv1a64Hex,
    manifestPath: parsed.manifestEntry?.path ?? null,
    entries: parsed.entries.map((entry) => ({
      path: entry.path,
      role: entry.role,
      roleCode: entry.roleCode,
      entryFlags: entry.entryFlags,
      dataOffset: entry.dataOffset,
      dataBytes: entry.dataBytes,
      aligned16: (entry.dataOffset % GSCNB_ALIGNMENT) === 0,
      fnv1a32Hex: entry.fnv1a32Hex,
    })),
  };
}
