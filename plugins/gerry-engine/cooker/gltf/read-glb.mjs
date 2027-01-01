/**
 * Zero-dependency glTF 2.0 Binary (GLB) reader shared by the GCOL collision cooker
 * and the VAT animation cooker (`tools/asset-cooker`).
 *
 * Supports:
 * - GLB v2 header/JSON/BIN parsing with strict bounds & chunk alignment validation
 * - Accessors (component types 5120..5126, normalized integers, custom byteStride)
 * - Node hierarchy (TRS + 4x4 matrix in float64) + node `extras`
 * - Mesh primitives (mode 4 TRIANGLES + mode 5 TRIANGLE_STRIP + mode 6 TRIANGLE_FAN)
 * - `KHR_mesh_quantization` and `EXT_meshopt_compression` (via repo `meshoptimizer`)
 * - Skins (`JOINTS_0`, `WEIGHTS_0`, `inverseBindMatrices`) and animations (`LINEAR`, `STEP`)
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
function resolveMeshoptimizerPath() {
  try {
    if (typeof import.meta.resolve === 'function') {
      const resolvedUrl = import.meta.resolve('meshoptimizer');
      if (resolvedUrl && resolvedUrl.startsWith('file:')) {
        return fileURLToPath(resolvedUrl);
      }
    }
  } catch {
    // try next resolver
  }
  const reqCandidates = [];
  try {
    reqCandidates.push(createRequire(import.meta.url));
  } catch {
    // ignore
  }
  let cur = resolve(process.cwd());
  while (true) {
    for (const rel of [
      'package.json',
      'node_modules/@gerry-engine/renderer-webgpu/package.json',
      'node_modules/meshoptimizer/package.json',
    ]) {
      const p = resolve(cur, rel);
      if (existsSync(p)) {
        try {
          reqCandidates.push(createRequire(p));
        } catch {
          // ignore
        }
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const monoRendererPkg = resolve(__dirname, '../../../packages/renderer-webgpu/package.json');
  if (existsSync(monoRendererPkg)) {
    try {
      reqCandidates.push(createRequire(monoRendererPkg));
    } catch {
      // ignore
    }
  }
  for (const req of reqCandidates) {
    try {
      return req.resolve('meshoptimizer');
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    "Could not resolve 'meshoptimizer'. Install '@gerry-engine/renderer-webgpu' or 'meshoptimizer' in your project.",
  );
}

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_CHUNK_JSON = 0x4e4f534a; // "JSON"
const GLB_CHUNK_BIN = 0x004e4942; // "BIN\0"
const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;

export const GLTF_COMPONENT_TYPES = Object.freeze({
  BYTE: 5120,
  UNSIGNED_BYTE: 5121,
  SHORT: 5122,
  UNSIGNED_SHORT: 5123,
  UNSIGNED_INT: 5125,
  FLOAT: 5126,
});

const COMPONENT_BYTE_SIZES = new Map([
  [5120, 1],
  [5121, 1],
  [5122, 2],
  [5123, 2],
  [5125, 4],
  [5126, 4],
]);

export const GLTF_TYPE_COUNTS = Object.freeze({
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
});

export const GLTF_PRIMITIVE_MODES = Object.freeze({
  POINTS: 0,
  LINES: 1,
  LINE_LOOP: 2,
  LINE_STRIP: 3,
  TRIANGLES: 4,
  TRIANGLE_STRIP: 5,
  TRIANGLE_FAN: 6,
});

const SUPPORTED_REQUIRED_EXTENSIONS = new Set([
  'KHR_mesh_quantization',
  'EXT_meshopt_compression',
  'KHR_materials_unlit',
]);

const VALID_MESHOPT_MODES = new Set(['ATTRIBUTES', 'TRIANGLES', 'INDICES']);
const VALID_MESHOPT_FILTERS = new Set([
  'NONE',
  'OCTAHEDRAL',
  'QUATERNION',
  'EXPONENTIAL',
  'COLOR',
]);

let cachedMeshoptPromise = null;

/** Lazily loads and initializes `MeshoptDecoder` and `MeshoptEncoder` from `packages/renderer-webgpu`. */
export async function loadMeshoptimizer() {
  if (!cachedMeshoptPromise) {
    cachedMeshoptPromise = (async () => {
      const meshoptPath = resolveMeshoptimizerPath();
      const mod = await import(pathToFileURL(meshoptPath).href);
      await Promise.all([
        mod.MeshoptDecoder.ready,
        mod.MeshoptEncoder.ready,
        mod.MeshoptSimplifier.ready,
      ]);
      return mod;
    })().catch((err) => {
      cachedMeshoptPromise = null;
      const detail = err instanceof Error ? err.message : String(err);
      if (
        (err && typeof err === 'object' && err.code === 'MODULE_NOT_FOUND') ||
        /meshoptimizer/i.test(detail)
      ) {
        throw new Error(
          `Could not resolve 'meshoptimizer' needed to decode EXT_meshopt_compression GLB data. Install '@gerry-engine/renderer-webgpu' or 'meshoptimizer' in your project (or run 'pnpm install' in the monorepo). Note: 'gerry inspect' extracts GLB bounds without requiring 'meshoptimizer'. Original error: ${detail}`,
        );
      }
      throw err;
    });
  }
  return cachedMeshoptPromise;
}

function toUint8Array(input) {
  if (input instanceof Uint8Array) {
    return input;
  }
  if (input instanceof ArrayBuffer) {
    return new Uint8Array(input);
  }
  if (ArrayBuffer.isView(input)) {
    return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  }
  throw new TypeError('Expected Uint8Array, ArrayBuffer, or ArrayBufferView for GLB bytes.');
}

function decodeDataUriBuffer(uri, expectedByteLength, maxBufferBytes, bufferIndex) {
  const match = /^data:([^;,]+)?(;base64)?,(.*)$/i.exec(uri);
  if (!match || !match[2]) {
    throw new Error(`Unsupported buffer[${bufferIndex}] data URI format (base64 required).`);
  }
  const mime = (match[1] ?? '').toLowerCase();
  if (mime !== 'application/octet-stream' && mime !== 'application/gltf-buffer' && mime !== '') {
    throw new Error(`Unsupported buffer[${bufferIndex}] data URI MIME type '${mime}'.`);
  }
  const b64 = match[3];
  const estBytes = Math.ceil((b64.length * 3) / 4);
  if (estBytes > maxBufferBytes) {
    throw new Error(
      `GLB buffer[${bufferIndex}] data URI exceeds maximum buffer size (${estBytes} > ${maxBufferBytes} B).`,
    );
  }
  const decoded = new Uint8Array(Buffer.from(b64, 'base64'));
  if (decoded.byteLength > maxBufferBytes) {
    throw new Error(
      `GLB buffer[${bufferIndex}] decoded data URI exceeds max buffer size (${decoded.byteLength} > ${maxBufferBytes} B).`,
    );
  }
  if (decoded.byteLength < expectedByteLength) {
    throw new Error(
      `GLB buffer[${bufferIndex}] data URI truncated (${decoded.byteLength} < ${expectedByteLength} B).`,
    );
  }
  return decoded.subarray(0, expectedByteLength);
}

/** Multiplies two column-major 4x4 float64 matrices: `out = a * b`. */
export function mulMat4F64(a, b, out = new Float64Array(16)) {
  const a00 = a[0], a01 = a[4], a02 = a[8], a03 = a[12];
  const a10 = a[1], a11 = a[5], a12 = a[9], a13 = a[13];
  const a20 = a[2], a21 = a[6], a22 = a[10], a23 = a[14];
  const a30 = a[3], a31 = a[7], a32 = a[11], a33 = a[15];

  for (let col = 0; col < 4; col++) {
    const o = col * 4;
    const b0 = b[o], b1 = b[o + 1], b2 = b[o + 2], b3 = b[o + 3];
    out[o] = a00 * b0 + a01 * b1 + a02 * b2 + a03 * b3;
    out[o + 1] = a10 * b0 + a11 * b1 + a12 * b2 + a13 * b3;
    out[o + 2] = a20 * b0 + a21 * b1 + a22 * b2 + a23 * b3;
    out[o + 3] = a30 * b0 + a31 * b1 + a32 * b2 + a33 * b3;
  }
  return out;
}

/** Builds a column-major 4x4 float64 TRS matrix (`T * R * S`). */
export function composeTrsMat4F64(t, q, s, out = new Float64Array(16)) {
  const qx = q[0], qy = q[1], qz = q[2], qw = q[3];
  const len = Math.hypot(qx, qy, qz, qw);
  if (!(len > 0) || !Number.isFinite(len)) {
    throw new Error('Non-finite or zero-length quaternion in node TRS.');
  }
  const invLen = 1 / len;
  const x = qx * invLen, y = qy * invLen, z = qz * invLen, w = qw * invLen;

  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;

  const sx = s[0], sy = s[1], sz = s[2];
  out[0] = (1 - (yy + zz)) * sx;
  out[1] = (xy + wz) * sx;
  out[2] = (xz - wy) * sx;
  out[3] = 0;

  out[4] = (xy - wz) * sy;
  out[5] = (1 - (xx + zz)) * sy;
  out[6] = (yz + wx) * sy;
  out[7] = 0;

  out[8] = (xz + wy) * sz;
  out[9] = (yz - wx) * sz;
  out[10] = (1 - (xx + yy)) * sz;
  out[11] = 0;

  out[12] = t[0];
  out[13] = t[1];
  out[14] = t[2];
  out[15] = 1;
  return out;
}

/** Decomposes a column-major 4x4 affine matrix into `[translation, quaternion, scale]`. */
function decomposeMat4F64(m) {
  const tx = m[12], ty = m[13], tz = m[14];
  let sx = Math.hypot(m[0], m[1], m[2]);
  let sy = Math.hypot(m[4], m[5], m[6]);
  let sz = Math.hypot(m[8], m[9], m[10]);

  const det =
    m[0] * (m[5] * m[10] - m[6] * m[9]) -
    m[4] * (m[1] * m[10] - m[2] * m[9]) +
    m[8] * (m[1] * m[6] - m[2] * m[5]);
  if (det < 0) sx = -sx;

  const invSx = Math.abs(sx) > 1e-12 ? 1 / sx : 0;
  const invSy = Math.abs(sy) > 1e-12 ? 1 / sy : 0;
  const invSz = Math.abs(sz) > 1e-12 ? 1 / sz : 0;

  const r00 = m[0] * invSx, r10 = m[1] * invSx, r20 = m[2] * invSx;
  const r01 = m[4] * invSy, r11 = m[5] * invSy, r21 = m[6] * invSy;
  const r02 = m[8] * invSz, r12 = m[9] * invSz, r22 = m[10] * invSz;

  const trace = r00 + r11 + r22;
  let qx, qy, qz, qw;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    qw = 0.25 / s;
    qx = (r21 - r12) * s;
    qy = (r02 - r20) * s;
    qz = (r10 - r01) * s;
  } else if (r00 > r11 && r00 > r22) {
    const s = 2 * Math.sqrt(Math.max(0, 1 + r00 - r11 - r22));
    qw = (r21 - r12) / s;
    qx = 0.25 * s;
    qy = (r01 + r10) / s;
    qz = (r02 + r20) / s;
  } else if (r11 > r22) {
    const s = 2 * Math.sqrt(Math.max(0, 1 + r11 - r00 - r22));
    qw = (r02 - r20) / s;
    qx = (r01 + r10) / s;
    qy = 0.25 * s;
    qz = (r12 + r21) / s;
  } else {
    const s = 2 * Math.sqrt(Math.max(0, 1 + r22 - r00 - r11));
    qw = (r10 - r01) / s;
    qx = (r02 + r20) / s;
    qy = (r12 + r21) / s;
    qz = 0.25 * s;
  }
  const qLen = Math.hypot(qx, qy, qz, qw) || 1;
  return {
    translation: [tx, ty, tz],
    rotation: [qx / qLen, qy / qLen, qz / qLen, qw / qLen],
    scale: [sx, sy, sz],
  };
}

export function normalizeComponentValue(raw, componentType, normalized) {
  if (componentType === 5126) {
    if (!Number.isFinite(raw)) {
      throw new Error(`Non-finite float (${raw}) inside GLB accessor.`);
    }
    return raw;
  }
  if (!normalized) {
    return raw;
  }
  switch (componentType) {
    case 5120:
      return Math.max(raw / 127, -1.0);
    case 5121:
      return raw / 255;
    case 5122:
      return Math.max(raw / 32767, -1.0);
    case 5123:
      return raw / 65535;
    case 5125:
      return raw / 4294967295;
    default:
      throw new Error(`Unsupported glTF componentType ${componentType}`);
  }
}

function readScalarAt(dv, bytePos, componentType) {
  switch (componentType) {
    case 5120:
      return dv.getInt8(bytePos);
    case 5121:
      return dv.getUint8(bytePos);
    case 5122:
      return dv.getInt16(bytePos, true);
    case 5123:
      return dv.getUint16(bytePos, true);
    case 5125:
      return dv.getUint32(bytePos, true);
    case 5126:
      return dv.getFloat32(bytePos, true);
    default:
      throw new Error(`Unsupported glTF componentType ${componentType}`);
  }
}

function convertPrimitiveToTriangles(rawIndices, mode) {
  if (mode === GLTF_PRIMITIVE_MODES.TRIANGLES) {
    if (rawIndices.length % 3 !== 0) {
      throw new Error(
        `GLB TRIANGLES primitive index count (${rawIndices.length}) is not a multiple of 3.`,
      );
    }
    return rawIndices instanceof Uint32Array ? rawIndices : Uint32Array.from(rawIndices);
  }
  if (mode === GLTF_PRIMITIVE_MODES.TRIANGLE_STRIP) {
    if (rawIndices.length < 3) {
      throw new Error(
        `GLB TRIANGLE_STRIP primitive needs at least 3 indices (got ${rawIndices.length}).`,
      );
    }
    const triCount = rawIndices.length - 2;
    const out = new Uint32Array(triCount * 3);
    for (let i = 0; i < triCount; i++) {
      const a = rawIndices[i];
      const b = rawIndices[i + 1];
      const c = rawIndices[i + 2];
      if ((i & 1) === 0) {
        out[i * 3] = a;
        out[i * 3 + 1] = b;
        out[i * 3 + 2] = c;
      } else {
        out[i * 3] = b;
        out[i * 3 + 1] = a;
        out[i * 3 + 2] = c;
      }
    }
    return out;
  }
  if (mode === GLTF_PRIMITIVE_MODES.TRIANGLE_FAN) {
    if (rawIndices.length < 3) {
      throw new Error(
        `GLB TRIANGLE_FAN primitive needs at least 3 indices (got ${rawIndices.length}).`,
      );
    }
    const triCount = rawIndices.length - 2;
    const out = new Uint32Array(triCount * 3);
    const root = rawIndices[0];
    for (let i = 0; i < triCount; i++) {
      out[i * 3] = root;
      out[i * 3 + 1] = rawIndices[i + 1];
      out[i * 3 + 2] = rawIndices[i + 2];
    }
    return out;
  }
  return null;
}

/** Parses an in-memory GLB binary buffer into unpacked nodes, meshes, skins, and animations. */
export async function parseGlb(rawInput, options = {}) {
  const bytes = toUint8Array(rawInput);
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;

  if (bytes.byteLength < 20) {
    throw new Error(`Invalid GLB: file too small (${bytes.byteLength} < 20 bytes).`);
  }
  if (bytes.byteLength > maxFileBytes) {
    throw new Error(`Invalid GLB: file exceeds size limit (${bytes.byteLength} > ${maxFileBytes} B).`);
  }

  const headerDv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = headerDv.getUint32(0, true);
  if (magic !== GLB_MAGIC) {
    throw new Error(`Invalid GLB magic: expected 0x46546c67 ("glTF"), got 0x${magic.toString(16)}.`);
  }
  const version = headerDv.getUint32(4, true);
  if (version !== 2) {
    throw new Error(`Unsupported GLB version ${version}; expected glTF 2.0.`);
  }
  const totalLength = headerDv.getUint32(8, true);
  if (totalLength !== bytes.byteLength || totalLength < 20) {
    throw new Error(
      `Invalid GLB length field (${totalLength}) vs actual buffer size (${bytes.byteLength}).`,
    );
  }

  // Chunk 0 must be JSON
  const jsonChunkLen = headerDv.getUint32(12, true);
  const jsonChunkType = headerDv.getUint32(16, true);
  if (jsonChunkType !== GLB_CHUNK_JSON) {
    throw new Error(`Invalid GLB chunk 0 type 0x${jsonChunkType.toString(16)}; expected JSON.`);
  }
  if (jsonChunkLen === 0 || jsonChunkLen % 4 !== 0 || 20 + jsonChunkLen > totalLength) {
    throw new Error(`Invalid GLB JSON chunk length (${jsonChunkLen}) for file size ${totalLength}.`);
  }

  let json;
  try {
    const jsonText = new TextDecoder('utf-8', { fatal: true }).decode(
      bytes.subarray(20, 20 + jsonChunkLen),
    );
    json = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`Failed to parse GLB JSON chunk: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error('Invalid GLB JSON root: expected object.');
  }
  const seenJson = new Set();
  const stackJson = [json];
  while (stackJson.length > 0) {
    const cur = stackJson.pop();
    if (!cur || typeof cur !== 'object' || seenJson.has(cur)) continue;
    seenJson.add(cur);
    if (Array.isArray(cur)) {
      for (const item of cur) stackJson.push(item);
      continue;
    }
    const proto = Object.getPrototypeOf(cur);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error('Invalid GLB JSON: non-plain object prototype.');
    }
    for (const key of Object.getOwnPropertyNames(cur)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new Error(`Invalid GLB JSON: forbidden prototype-pollution key '${key}'.`);
      }
      stackJson.push(cur[key]);
    }
  }
  const gltfVersion = json.asset?.version;
  if (typeof gltfVersion !== 'string' || (!gltfVersion.startsWith('2.') && gltfVersion !== '2')) {
    throw new Error(`Unsupported glTF asset.version '${String(gltfVersion)}'; expected 2.x.`);
  }

  let binChunk = null;
  let offset = 20 + jsonChunkLen;
  while (offset < totalLength) {
    if (offset + 8 > totalLength) {
      throw new Error(`Truncated GLB chunk header at offset ${offset}.`);
    }
    const chunkLen = headerDv.getUint32(offset, true);
    const chunkType = headerDv.getUint32(offset + 4, true);
    if (chunkLen % 4 !== 0 || offset + 8 + chunkLen > totalLength) {
      throw new Error(
        `Invalid GLB chunk at offset ${offset}: length ${chunkLen} exceeds total length ${totalLength}.`,
      );
    }
    if (chunkType === GLB_CHUNK_BIN) {
      if (binChunk !== null) {
        throw new Error('Invalid GLB: duplicate BIN chunk.');
      }
      binChunk = bytes.subarray(offset + 8, offset + 8 + chunkLen);
    }
    offset += 8 + chunkLen;
  }

  if (Array.isArray(json.extensionsRequired)) {
    for (const ext of json.extensionsRequired) {
      if (ext === 'KHR_draco_mesh_compression') {
        throw new Error('KHR_draco_mesh_compression is not supported.');
      }
      if (!SUPPORTED_REQUIRED_EXTENSIONS.has(ext)) {
        throw new Error(`Unsupported required glTF extension '${ext}'.`);
      }
    }
  }

  const rawBuffers = Array.isArray(json.buffers) ? json.buffers : [];
  const buffers = [];
  for (let i = 0; i < rawBuffers.length; i++) {
    const bufDef = rawBuffers[i];
    if (!bufDef || typeof bufDef.byteLength !== 'number' || !Number.isInteger(bufDef.byteLength) || bufDef.byteLength < 0) {
      throw new Error(`Invalid buffer[${i}] byteLength.`);
    }
    if (bufDef.byteLength > maxBufferBytes) {
      throw new Error(
        `GLB buffer[${i}] exceeds max buffer size (${bufDef.byteLength} > ${maxBufferBytes} B).`,
      );
    }
    if (typeof bufDef.uri === 'string') {
      if (bufDef.uri.startsWith('data:')) {
        buffers.push(decodeDataUriBuffer(bufDef.uri, bufDef.byteLength, maxBufferBytes, i));
      } else {
        throw new Error(
          `External buffer URI '${bufDef.uri}' in buffer[${i}] is not supported; use embedded GLB binary.`,
        );
      }
    } else if (i === 0) {
      if (!binChunk) {
        throw new Error('GLB buffer[0] references BIN chunk, but no BIN chunk is present.');
      }
      if (binChunk.byteLength < bufDef.byteLength) {
        throw new Error(
          `GLB BIN chunk (${binChunk.byteLength} B) smaller than buffer[0].byteLength (${bufDef.byteLength} B).`,
        );
      }
      buffers.push(binChunk.subarray(0, bufDef.byteLength));
    } else {
      // Allowed strictly as dummy fallback target for EXT_meshopt_compression bufferViews
      buffers.push(null);
    }
  }

  const rawBufferViews = Array.isArray(json.bufferViews) ? json.bufferViews : [];
  let meshoptDecoder = null;
  const needsMeshopt = rawBufferViews.some(
    (bv) => bv?.extensions && Object.prototype.hasOwnProperty.call(bv.extensions, 'EXT_meshopt_compression'),
  );
  if (needsMeshopt) {
    const mod = await loadMeshoptimizer();
    meshoptDecoder = mod.MeshoptDecoder;
  }

  const bufferViews = [];
  let cumulativeDecodedMeshoptBytes = 0;
  for (let i = 0; i < rawBufferViews.length; i++) {
    const bv = rawBufferViews[i];
    if (!bv || typeof bv !== 'object') {
      throw new Error(`Invalid bufferView[${i}].`);
    }
    const byteStride = bv.byteStride ?? 0;
    if (bv.byteStride !== undefined) {
      if (!Number.isInteger(byteStride) || byteStride < 4 || byteStride > 255 || byteStride % 4 !== 0) {
        throw new Error(`Invalid bufferView[${i}].byteStride (${byteStride}).`);
      }
    }

    const meshoptExt = bv.extensions?.EXT_meshopt_compression;
    if (meshoptExt) {
      const srcIdx = meshoptExt.buffer;
      if (!Number.isInteger(srcIdx) || srcIdx < 0 || srcIdx >= buffers.length || !buffers[srcIdx]) {
        throw new Error(`Invalid EXT_meshopt_compression.buffer (${srcIdx}) in bufferView[${i}].`);
      }
      const srcBuf = buffers[srcIdx];
      const extOffset = meshoptExt.byteOffset ?? 0;
      const extLength = meshoptExt.byteLength;
      const extStride = meshoptExt.byteStride;
      const extCount = meshoptExt.count;
      const extMode = meshoptExt.mode;
      const extFilter = meshoptExt.filter ?? 'NONE';

      if (
        !Number.isInteger(extOffset) ||
        extOffset < 0 ||
        !Number.isInteger(extLength) ||
        extLength <= 0 ||
        extOffset + extLength > srcBuf.byteLength
      ) {
        throw new Error(`EXT_meshopt_compression byte range out of bounds in bufferView[${i}].`);
      }
      if (!Number.isInteger(extStride) || extStride <= 0 || extStride > 256) {
        throw new Error(`Invalid EXT_meshopt_compression.byteStride (${extStride}) in bufferView[${i}].`);
      }
      const decodedBytes = extCount * extStride;
      if (
        !Number.isInteger(extCount) ||
        extCount <= 0 ||
        !Number.isSafeInteger(decodedBytes) ||
        decodedBytes > maxBufferBytes
      ) {
        throw new Error(`Invalid EXT_meshopt_compression.count (${extCount}) in bufferView[${i}].`);
      }
      if (cumulativeDecodedMeshoptBytes + decodedBytes > maxBufferBytes) {
        throw new Error(
          `Cumulative EXT_meshopt_compression decoded bytes exceed limit (${cumulativeDecodedMeshoptBytes + decodedBytes} > ${maxBufferBytes} B) at bufferView[${i}].`,
        );
      }
      if (!VALID_MESHOPT_MODES.has(extMode)) {
        throw new Error(`Invalid EXT_meshopt_compression.mode '${extMode}' in bufferView[${i}].`);
      }
      if (!VALID_MESHOPT_FILTERS.has(extFilter)) {
        throw new Error(`Invalid EXT_meshopt_compression.filter '${extFilter}' in bufferView[${i}].`);
      }

      const decoded = new Uint8Array(decodedBytes);
      const srcSlice = srcBuf.subarray(extOffset, extOffset + extLength);
      meshoptDecoder.decodeGltfBuffer(decoded, extCount, extStride, srcSlice, extMode, extFilter);
      cumulativeDecodedMeshoptBytes += decodedBytes;
      bufferViews.push({ bytes: decoded, byteStride });
      continue;
    }

    const bufIdx = bv.buffer;
    if (!Number.isInteger(bufIdx) || bufIdx < 0 || bufIdx >= buffers.length || !buffers[bufIdx]) {
      throw new Error(`Invalid bufferView[${i}].buffer (${bufIdx}) with no binary backing.`);
    }
    const srcBuf = buffers[bufIdx];
    const bvOffset = bv.byteOffset ?? 0;
    const bvLength = bv.byteLength;
    if (
      !Number.isInteger(bvOffset) ||
      bvOffset < 0 ||
      !Number.isInteger(bvLength) ||
      bvLength < 0 ||
      bvOffset + bvLength > srcBuf.byteLength
    ) {
      throw new Error(`bufferView[${i}] byte range [${bvOffset}, ${bvOffset + bvLength}) out of bounds.`);
    }
    bufferViews.push({
      bytes: srcBuf.subarray(bvOffset, bvOffset + bvLength),
      byteStride,
    });
  }

  const rawAccessors = Array.isArray(json.accessors) ? json.accessors : [];
  // Upfront DoS guard across unbacked (zero-bufferView) accessors before typed-array allocation
  let declaredZeroBufferViewBytes = 0;
  for (let i = 0; i < rawAccessors.length; i++) {
    const acc = rawAccessors[i];
    if (acc && typeof acc === 'object' && acc.bufferView === undefined) {
      const compSize = COMPONENT_BYTE_SIZES.get(acc.componentType) ?? 8;
      const numComp = GLTF_TYPE_COUNTS[acc.type] ?? 16;
      const cnt = Number.isInteger(acc.count) && acc.count >= 0 ? acc.count : 0;
      const elemBytes = cnt * numComp * Math.max(compSize, 8);
      if (!Number.isSafeInteger(elemBytes) || elemBytes > maxBufferBytes) {
        throw new Error(
          `Zero-bufferView accessor[${i}] exceeds max buffer size (${elemBytes} > ${maxBufferBytes} B).`,
        );
      }
      declaredZeroBufferViewBytes += elemBytes;
      if (declaredZeroBufferViewBytes > maxBufferBytes) {
        throw new Error(
          `Cumulative zero-bufferView accessor size exceeds limit (${declaredZeroBufferViewBytes} > ${maxBufferBytes} B).`,
        );
      }
    }
  }

  let allocatedZeroBufferViewBytes = 0;
  function readAccessor(accIdx, opts = {}) {
    if (!Number.isInteger(accIdx) || accIdx < 0 || accIdx >= rawAccessors.length) {
      throw new Error(`Accessor index ${accIdx} out of bounds (count=${rawAccessors.length}).`);
    }
    const acc = rawAccessors[accIdx];
    if (!acc || typeof acc !== 'object') {
      throw new Error(`Invalid accessor[${accIdx}].`);
    }
    if (acc.sparse !== undefined) {
      throw new Error(`Sparse accessor[${accIdx}] is not supported.`);
    }
    const compSize = COMPONENT_BYTE_SIZES.get(acc.componentType);
    if (!compSize) {
      throw new Error(`Unsupported componentType ${acc.componentType} in accessor[${accIdx}].`);
    }
    const numComp = GLTF_TYPE_COUNTS[acc.type];
    if (!numComp) {
      throw new Error(`Unsupported accessor type '${acc.type}' in accessor[${accIdx}].`);
    }
    const count = acc.count;
    if (!Number.isInteger(count) || count < 0) {
      throw new Error(`Invalid count (${count}) in accessor[${accIdx}].`);
    }
    const normalized = Boolean(acc.normalized);
    if (normalized && (acc.componentType === 5126 || acc.componentType === 5125)) {
      throw new Error(`Invalid normalized=true for componentType ${acc.componentType} in accessor[${accIdx}].`);
    }

    const totalElems = count * numComp;
    if (!Number.isSafeInteger(totalElems)) {
      throw new Error(`Accessor[${accIdx}] element count overflows safe integer.`);
    }
    if (acc.bufferView === undefined) {
      const elemStride = opts.integer ? Uint32Array.BYTES_PER_ELEMENT : Float64Array.BYTES_PER_ELEMENT;
      const allocBytes = totalElems * elemStride;
      if (
        !Number.isSafeInteger(allocBytes) ||
        allocBytes > maxBufferBytes ||
        allocatedZeroBufferViewBytes + allocBytes > maxBufferBytes
      ) {
        throw new Error(
          `Zero-bufferView accessor[${accIdx}] exceeds ${maxBufferBytes} B cap (${allocatedZeroBufferViewBytes + allocBytes} B).`,
        );
      }
      allocatedZeroBufferViewBytes += allocBytes;
      return opts.integer ? new Uint32Array(totalElems) : new Float64Array(totalElems);
    }

    const bvIdx = acc.bufferView;
    if (!Number.isInteger(bvIdx) || bvIdx < 0 || bvIdx >= bufferViews.length) {
      throw new Error(`accessor[${accIdx}].bufferView (${bvIdx}) out of bounds.`);
    }
    const bv = bufferViews[bvIdx];
    const accOffset = acc.byteOffset ?? 0;
    if (!Number.isInteger(accOffset) || accOffset < 0) {
      throw new Error(`Invalid byteOffset (${accOffset}) in accessor[${accIdx}].`);
    }

    // glTF 2.0 spec §3.6.2.4: MAT2/MAT3 with 1-byte/2-byte components pad columns to 4 bytes
    let elemByteSize = compSize * numComp;
    let colPadStride = compSize;
    let matRows = 0;
    if (acc.type === 'MAT2' && compSize === 1) {
      matRows = 2;
      colPadStride = 4;
      elemByteSize = 8;
    } else if (acc.type === 'MAT3' && compSize < 4) {
      matRows = 3;
      colPadStride = compSize === 1 ? 4 : 8;
      elemByteSize = colPadStride * 3;
    }

    const stride = bv.byteStride > 0 ? bv.byteStride : elemByteSize;
    if (stride < elemByteSize) {
      throw new Error(
        `bufferView[${bvIdx}].byteStride (${stride}) smaller than element size (${elemByteSize}) for accessor[${accIdx}].`,
      );
    }
    if (count > 0) {
      const requiredEnd = accOffset + (count - 1) * stride + elemByteSize;
      if (requiredEnd > bv.bytes.byteLength) {
        throw new Error(
          `accessor[${accIdx}] overflows bufferView[${bvIdx}] (${requiredEnd} > ${bv.bytes.byteLength} B).`,
        );
      }
    }

    const dv = new DataView(bv.bytes.buffer, bv.bytes.byteOffset, bv.bytes.byteLength);
    const out = opts.integer ? new Uint32Array(totalElems) : new Float64Array(totalElems);

    for (let i = 0; i < count; i++) {
      const base = accOffset + i * stride;
      if (matRows === 0) {
        for (let c = 0; c < numComp; c++) {
          const raw = readScalarAt(dv, base + c * compSize, acc.componentType);
          const val = normalizeComponentValue(raw, acc.componentType, normalized);
          if (opts.integer) {
            if (!Number.isInteger(val) || val < 0) {
              throw new Error(`Expected non-negative integer at accessor[${accIdx}][${i}][${c}], got ${val}.`);
            }
            out[i * numComp + c] = val;
          } else {
            out[i * numComp + c] = val;
          }
        }
      } else {
        for (let col = 0; col < matRows; col++) {
          for (let row = 0; row < matRows; row++) {
            const raw = readScalarAt(
              dv,
              base + col * colPadStride + row * compSize,
              acc.componentType,
            );
            const val = normalizeComponentValue(raw, acc.componentType, normalized);
            out[i * numComp + col * matRows + row] = val;
          }
        }
      }
    }

    return out;
  }

  const warnings = [];
  const rawMaterials = Array.isArray(json.materials) ? json.materials : [];
  const materials = rawMaterials.map((m, idx) => ({
    index: idx,
    name: typeof m?.name === 'string' ? m.name : null,
    extras: m?.extras ?? null,
  }));

  // Parse meshes
  const rawMeshes = Array.isArray(json.meshes) ? json.meshes : [];
  const meshes = [];
  for (let mIdx = 0; mIdx < rawMeshes.length; mIdx++) {
    const meshDef = rawMeshes[mIdx];
    const primDefs = Array.isArray(meshDef?.primitives) ? meshDef.primitives : [];
    const primitives = [];

    for (let pIdx = 0; pIdx < primDefs.length; pIdx++) {
      const prim = primDefs[pIdx];
      if (prim.extensions?.KHR_draco_mesh_compression) {
        throw new Error(
          `mesh[${mIdx}].primitive[${pIdx}] uses unsupported KHR_draco_mesh_compression.`,
        );
      }
      const mode = prim.mode ?? GLTF_PRIMITIVE_MODES.TRIANGLES;
      if (
        mode !== GLTF_PRIMITIVE_MODES.TRIANGLES &&
        mode !== GLTF_PRIMITIVE_MODES.TRIANGLE_STRIP &&
        mode !== GLTF_PRIMITIVE_MODES.TRIANGLE_FAN
      ) {
        warnings.push(
          `Skipping mesh[${mIdx}].primitive[${pIdx}] with non-triangle primitive mode ${mode}.`,
        );
        continue;
      }

      const attrs = prim.attributes ?? {};
      if (attrs.POSITION === undefined) {
        throw new Error(`mesh[${mIdx}].primitive[${pIdx}] is missing required POSITION attribute.`);
      }
      const posAcc = rawAccessors[attrs.POSITION];
      if (!posAcc || posAcc.type !== 'VEC3') {
        throw new Error(`mesh[${mIdx}].primitive[${pIdx}] POSITION must be VEC3.`);
      }
      const positions = readAccessor(attrs.POSITION);
      const vertexCount = positions.length / 3;

      let normals = null;
      if (attrs.NORMAL !== undefined) {
        if (rawAccessors[attrs.NORMAL]?.type !== 'VEC3') {
          throw new Error(`mesh[${mIdx}].primitive[${pIdx}] NORMAL must be VEC3.`);
        }
        normals = readAccessor(attrs.NORMAL);
        if (normals.length !== vertexCount * 3) {
          throw new Error(`mesh[${mIdx}].primitive[${pIdx}] NORMAL count mismatch.`);
        }
      }

      let uvs = null;
      if (attrs.TEXCOORD_0 !== undefined) {
        if (rawAccessors[attrs.TEXCOORD_0]?.type !== 'VEC2') {
          throw new Error(`mesh[${mIdx}].primitive[${pIdx}] TEXCOORD_0 must be VEC2.`);
        }
        uvs = readAccessor(attrs.TEXCOORD_0);
        if (uvs.length !== vertexCount * 2) {
          throw new Error(`mesh[${mIdx}].primitive[${pIdx}] TEXCOORD_0 count mismatch.`);
        }
      }

      let joints = null;
      if (attrs.JOINTS_0 !== undefined) {
        if (rawAccessors[attrs.JOINTS_0]?.type !== 'VEC4') {
          throw new Error(`mesh[${mIdx}].primitive[${pIdx}] JOINTS_0 must be VEC4.`);
        }
        joints = readAccessor(attrs.JOINTS_0, { integer: true });
        if (joints.length !== vertexCount * 4) {
          throw new Error(`mesh[${mIdx}].primitive[${pIdx}] JOINTS_0 count mismatch.`);
        }
      }

      let weights = null;
      if (attrs.WEIGHTS_0 !== undefined) {
        if (rawAccessors[attrs.WEIGHTS_0]?.type !== 'VEC4') {
          throw new Error(`mesh[${mIdx}].primitive[${pIdx}] WEIGHTS_0 must be VEC4.`);
        }
        weights = readAccessor(attrs.WEIGHTS_0);
        if (weights.length !== vertexCount * 4) {
          throw new Error(`mesh[${mIdx}].primitive[${pIdx}] WEIGHTS_0 count mismatch.`);
        }
      }
      if (attrs.JOINTS_1 !== undefined || attrs.WEIGHTS_1 !== undefined) {
        warnings.push(
          `mesh[${mIdx}].primitive[${pIdx}] defines >4 skin influences (JOINTS_1/WEIGHTS_1); only 4 influences are supported.`,
        );
      }

      const hasIndices = prim.indices !== undefined;
      let rawIndices;
      if (hasIndices) {
        const idxAcc = rawAccessors[prim.indices];
        if (!idxAcc || idxAcc.type !== 'SCALAR') {
          throw new Error(`mesh[${mIdx}].primitive[${pIdx}] indices must be SCALAR.`);
        }
        rawIndices = readAccessor(prim.indices, { integer: true });
        for (let k = 0; k < rawIndices.length; k++) {
          if (rawIndices[k] >= vertexCount) {
            throw new Error(
              `mesh[${mIdx}].primitive[${pIdx}] index[${k}] (${rawIndices[k]}) >= vertexCount (${vertexCount}).`,
            );
          }
        }
      } else {
        rawIndices = new Uint32Array(vertexCount);
        for (let k = 0; k < vertexCount; k++) rawIndices[k] = k;
      }

      const indices = convertPrimitiveToTriangles(rawIndices, mode);
      const materialIndex = prim.material ?? null;
      if (materialIndex !== null && (materialIndex < 0 || materialIndex >= materials.length)) {
        throw new Error(`mesh[${mIdx}].primitive[${pIdx}] material ${materialIndex} out of bounds.`);
      }

      primitives.push({
        mode,
        hasIndices,
        vertexCount,
        positions,
        normals,
        uvs,
        joints,
        weights,
        indices,
        materialIndex,
        materialName: materialIndex !== null ? materials[materialIndex].name : null,
        materialExtras: materialIndex !== null ? materials[materialIndex].extras : null,
        extras: prim.extras ?? null,
      });
    }

    meshes.push({
      index: mIdx,
      name: typeof meshDef?.name === 'string' ? meshDef.name : `mesh_${mIdx}`,
      extras: meshDef?.extras ?? null,
      primitives,
    });
  }

  // Parse nodes and validate hierarchy (no cycles, no invalid child indices, no multi-parent)
  const rawNodes = Array.isArray(json.nodes) ? json.nodes : [];
  const parentOf = new Int32Array(rawNodes.length).fill(-1);
  for (let i = 0; i < rawNodes.length; i++) {
    const children = rawNodes[i]?.children;
    if (children === undefined) continue;
    if (!Array.isArray(children)) {
      throw new Error(`node[${i}].children must be an array.`);
    }
    for (const cIdx of children) {
      if (!Number.isInteger(cIdx) || cIdx < 0 || cIdx >= rawNodes.length) {
        throw new Error(`node[${i}] child index ${cIdx} out of bounds.`);
      }
      if (cIdx === i) {
        throw new Error(`node[${i}] lists itself as a child (cycle).`);
      }
      if (parentOf[cIdx] !== -1) {
        throw new Error(`node[${cIdx}] has multiple parents (${parentOf[cIdx]} and ${i}).`);
      }
      parentOf[cIdx] = i;
    }
  }

  // Cycle detection across all nodes
  const visitState = new Uint8Array(rawNodes.length); // 0=unvisited, 1=visiting, 2=done
  function checkCycle(nIdx) {
    if (visitState[nIdx] === 2) return;
    if (visitState[nIdx] === 1) {
      throw new Error(`Cycle detected in glTF node hierarchy at node[${nIdx}].`);
    }
    visitState[nIdx] = 1;
    const children = rawNodes[nIdx]?.children ?? [];
    for (const c of children) checkCycle(c);
    visitState[nIdx] = 2;
  }
  for (let i = 0; i < rawNodes.length; i++) {
    if (visitState[i] === 0) checkCycle(i);
  }

  const nodes = rawNodes.map((n, i) => {
    if (!n || typeof n !== 'object') {
      throw new Error(`Invalid node[${i}].`);
    }
    const hasMatrix = n.matrix !== undefined;
    const hasTrs = n.translation !== undefined || n.rotation !== undefined || n.scale !== undefined;
    if (hasMatrix && hasTrs) {
      throw new Error(`node[${i}] defines both 'matrix' and TRS properties.`);
    }
    let localMatrix;
    let translation;
    let rotation;
    let scale;
    if (hasMatrix) {
      if (!Array.isArray(n.matrix) || n.matrix.length !== 16) {
        throw new Error(`node[${i}].matrix must have 16 numbers.`);
      }
      for (let k = 0; k < 16; k++) {
        if (typeof n.matrix[k] !== 'number' || !Number.isFinite(n.matrix[k])) {
          throw new Error(`node[${i}].matrix[${k}] is non-finite.`);
        }
      }
      localMatrix = Float64Array.from(n.matrix);
      ({ translation, rotation, scale } = decomposeMat4F64(localMatrix));
    } else {
      translation = n.translation ? [...n.translation] : [0, 0, 0];
      rotation = n.rotation ? [...n.rotation] : [0, 0, 0, 1];
      scale = n.scale ? [...n.scale] : [1, 1, 1];
      if (translation.length !== 3 || rotation.length !== 4 || scale.length !== 3) {
        throw new Error(`Invalid TRS vector length in node[${i}].`);
      }
      for (const v of [...translation, ...rotation, ...scale]) {
        if (typeof v !== 'number' || !Number.isFinite(v)) {
          throw new Error(`Non-finite TRS value in node[${i}].`);
        }
      }
      localMatrix = composeTrsMat4F64(translation, rotation, scale);
    }

    if (n.mesh !== undefined && (!Number.isInteger(n.mesh) || n.mesh < 0 || n.mesh >= meshes.length)) {
      throw new Error(`node[${i}].mesh (${n.mesh}) out of bounds.`);
    }
    if (n.skin !== undefined && (!Number.isInteger(n.skin) || n.skin < 0 || n.skin >= (json.skins?.length ?? 0))) {
      throw new Error(`node[${i}].skin (${n.skin}) out of bounds.`);
    }

    return {
      index: i,
      name: typeof n.name === 'string' ? n.name : `node_${i}`,
      parentIndex: parentOf[i],
      children: Array.isArray(n.children) ? [...n.children] : [],
      mesh: n.mesh ?? null,
      skin: n.skin ?? null,
      extras: n.extras ?? null,
      translation,
      rotation,
      scale,
      localMatrix,
      worldMatrix: new Float64Array(16),
    };
  });

  // Compute world matrices for all roots (scene roots + any unparented joint roots)
  const worldDone = new Uint8Array(nodes.length);
  const identMat = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  function propagateWorld(nIdx, parentWorld) {
    const node = nodes[nIdx];
    mulMat4F64(parentWorld, node.localMatrix, node.worldMatrix);
    worldDone[nIdx] = 1;
    for (const cIdx of node.children) {
      propagateWorld(cIdx, node.worldMatrix);
    }
  }

  const sceneDefs = Array.isArray(json.scenes) ? json.scenes : [];
  const defaultSceneIdx = json.scene ?? 0;
  const activeScene = sceneDefs[defaultSceneIdx];
  const sceneNodeIndices = [];
  if (activeScene && Array.isArray(activeScene.nodes)) {
    for (const rootIdx of activeScene.nodes) {
      if (!Number.isInteger(rootIdx) || rootIdx < 0 || rootIdx >= nodes.length) {
        throw new Error(`scene[${defaultSceneIdx}] node index ${rootIdx} out of bounds.`);
      }
      sceneNodeIndices.push(rootIdx);
      propagateWorld(rootIdx, identMat);
    }
  }
  for (let i = 0; i < nodes.length; i++) {
    if (!worldDone[i] && parentOf[i] === -1) {
      propagateWorld(i, identMat);
    }
  }

  // Parse skins
  const rawSkins = Array.isArray(json.skins) ? json.skins : [];
  const skins = rawSkins.map((skinDef, sIdx) => {
    if (!Array.isArray(skinDef?.joints) || skinDef.joints.length === 0) {
      throw new Error(`skin[${sIdx}] must define a non-empty joints array.`);
    }
    for (const jIdx of skinDef.joints) {
      if (!Number.isInteger(jIdx) || jIdx < 0 || jIdx >= nodes.length) {
        throw new Error(`skin[${sIdx}] joint index ${jIdx} out of bounds.`);
      }
    }
    let inverseBindMatrices;
    if (skinDef.inverseBindMatrices !== undefined) {
      const ibmAcc = rawAccessors[skinDef.inverseBindMatrices];
      if (!ibmAcc || ibmAcc.type !== 'MAT4' || ibmAcc.componentType !== 5126) {
        throw new Error(`skin[${sIdx}].inverseBindMatrices must be FLOAT MAT4.`);
      }
      inverseBindMatrices = readAccessor(skinDef.inverseBindMatrices);
      if (inverseBindMatrices.length !== skinDef.joints.length * 16) {
        throw new Error(
          `skin[${sIdx}].inverseBindMatrices count (${inverseBindMatrices.length / 16}) != joints.length (${skinDef.joints.length}).`,
        );
      }
    } else {
      inverseBindMatrices = new Float64Array(skinDef.joints.length * 16);
      for (let j = 0; j < skinDef.joints.length; j++) {
        inverseBindMatrices[j * 16] = 1;
        inverseBindMatrices[j * 16 + 5] = 1;
        inverseBindMatrices[j * 16 + 10] = 1;
        inverseBindMatrices[j * 16 + 15] = 1;
      }
    }
    const skeleton = skinDef.skeleton ?? null;
    if (skeleton !== null && (!Number.isInteger(skeleton) || skeleton < 0 || skeleton >= nodes.length)) {
      throw new Error(`skin[${sIdx}].skeleton (${skeleton}) out of bounds.`);
    }
    return {
      index: sIdx,
      name: typeof skinDef.name === 'string' ? skinDef.name : `skin_${sIdx}`,
      joints: [...skinDef.joints],
      skeleton,
      inverseBindMatrices,
    };
  });

  // Parse animations (LINEAR / STEP only)
  const rawAnims = Array.isArray(json.animations) ? json.animations : [];
  const animations = rawAnims.map((animDef, aIdx) => {
    const rawSamplers = Array.isArray(animDef?.samplers) ? animDef.samplers : [];
    const samplers = rawSamplers.map((smp, smIdx) => {
      const interpolation = smp?.interpolation ?? 'LINEAR';
      if (interpolation === 'CUBICSPLINE') {
        throw new Error(
          `animation[${aIdx}].sampler[${smIdx}] uses CUBICSPLINE interpolation, which is not supported in v1.`,
        );
      }
      if (interpolation !== 'LINEAR' && interpolation !== 'STEP') {
        throw new Error(
          `animation[${aIdx}].sampler[${smIdx}] has unsupported interpolation '${interpolation}'.`,
        );
      }
      const inAcc = rawAccessors[smp.input];
      if (!inAcc || inAcc.type !== 'SCALAR' || inAcc.componentType !== 5126) {
        throw new Error(`animation[${aIdx}].sampler[${smIdx}].input must be FLOAT SCALAR.`);
      }
      const input = readAccessor(smp.input);
      if (input.length === 0) {
        throw new Error(`animation[${aIdx}].sampler[${smIdx}].input must be non-empty.`);
      }
      for (let k = 1; k < input.length; k++) {
        if (input[k] < input[k - 1]) {
          throw new Error(
            `animation[${aIdx}].sampler[${smIdx}].input keyframe times must be monotonically non-decreasing.`,
          );
        }
      }
      const outAcc = rawAccessors[smp.output];
      if (!outAcc) {
        throw new Error(`animation[${aIdx}].sampler[${smIdx}].output accessor missing.`);
      }
      const outCompCount = GLTF_TYPE_COUNTS[outAcc.type];
      if (!outCompCount) {
        throw new Error(`Unsupported output type in animation[${aIdx}].sampler[${smIdx}].`);
      }
      const output = readAccessor(smp.output);
      if (output.length !== input.length * outCompCount) {
        throw new Error(
          `animation[${aIdx}].sampler[${smIdx}] output length (${output.length}) != input.length * ${outCompCount}.`,
        );
      }
      return {
        interpolation,
        input,
        output,
        componentCount: outCompCount,
      };
    });

    const rawChannels = Array.isArray(animDef?.channels) ? animDef.channels : [];
    const channels = [];
    for (let cIdx = 0; cIdx < rawChannels.length; cIdx++) {
      const ch = rawChannels[cIdx];
      if (!Number.isInteger(ch?.sampler) || ch.sampler < 0 || ch.sampler >= samplers.length) {
        throw new Error(`animation[${aIdx}].channel[${cIdx}] invalid sampler index.`);
      }
      const targetNode = ch.target?.node;
      if (targetNode === undefined) {
        continue; // per glTF spec, channels without target.node are ignored
      }
      if (!Number.isInteger(targetNode) || targetNode < 0 || targetNode >= nodes.length) {
        throw new Error(`animation[${aIdx}].channel[${cIdx}] target node ${targetNode} out of bounds.`);
      }
      const path = ch.target?.path;
      if (path !== 'translation' && path !== 'rotation' && path !== 'scale' && path !== 'weights') {
        throw new Error(`animation[${aIdx}].channel[${cIdx}] invalid path '${path}'.`);
      }
      channels.push({
        targetNode,
        path,
        samplerIndex: ch.sampler,
      });
    }

    return {
      index: aIdx,
      name: typeof animDef?.name === 'string' ? animDef.name : `animation_${aIdx}`,
      samplers,
      channels,
    };
  });

  return {
    asset: json.asset,
    sceneNodeIndices,
    nodes,
    meshes,
    materials,
    skins,
    animations,
    warnings,
  };
}

/** Reads and parses a `.glb` file from disk with size bounds validation. */
export async function readGlbFile(filePath, options = {}) {
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const st = statSync(filePath);
  if (!st.isFile()) {
    throw new Error(`GLB path is not a regular file: ${filePath}`);
  }
  if (st.size > maxFileBytes) {
    throw new Error(`GLB file exceeds size limit (${st.size} > ${maxFileBytes} B): ${filePath}`);
  }
  const buf = readFileSync(filePath);
  return parseGlb(buf, options);
}
