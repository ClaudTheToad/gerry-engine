import { MeshoptDecoder, MeshoptEncoder, MeshoptSimplifier } from 'meshoptimizer';

/** Official Khronos KTX 2.0 12-byte file identifier (`«KTX 20»\r\n\x1A\n`). */
export const KTX2_IDENTIFIER = new Uint8Array([
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export const Ktx2Supercompression = {
  None: 0,
  BasisLZ_ETC1S: 1,
  Zstandard: 2,
  ZLIB: 3,
} as const;

export interface Ktx2HeaderSummary {
  readonly vkFormat: number;
  readonly typeSize: number;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly pixelDepth: number;
  readonly layerCount: number;
  readonly faceCount: number;
  readonly levelCount: number;
  readonly supercompressionScheme: number;
}

export interface CookedMeshoptPayload {
  readonly vertexCount: number;
  readonly indexCount: number;
  /** Interleaved `16-byte` quantized vertex buffer (`pos_snorm16x4` 8B + `oct_normal_snorm16x2` 4B + `uv_unorm16x2` 4B = `16 B/vertex`, *RTR4* §16.6). */
  readonly quantizedVerticesBytes: Uint8Array;
  readonly remappedPositions: Float32Array;
  readonly reorderIndices: Uint32Array;
  readonly compressedVertices: Uint8Array;
  readonly compressedIndices: Uint8Array;
  readonly rawBytes: number;
  readonly compressedBytes: number;
  readonly compressionRatio: number;
  readonly aabbMin: readonly [number, number, number];
  readonly aabbMax: readonly [number, number, number];
  /**
   * Uniform isotropic quantization half-extent (`max(1e-5, (maxX-minX)/2, (maxY-minY)/2, (maxZ-minZ)/2)`).
   * Dequantize `pos_snorm16x4` via `center + (snorm16 / 32767) * positionHalfExtent`.
   */
  readonly positionHalfExtent: number;
  /** UV quantization bounds `(uMin, vMin)` -> `(uMax, vMax)` preserving tiled/repeating UVs outside `[0, 1]`. */
  readonly uvMin: readonly [number, number];
  readonly uvMax: readonly [number, number];
}

export interface CookedMeshLodLevel {
  readonly lodIndex: number;
  readonly targetRatio: number;
  readonly indices: Uint32Array;
  readonly relativeError: number;
}

/**
 * Octahedral unit-vector projection (`[-1..1]^3` -> `[-1..1]^2` -> `snorm16x2`, *RTR4* §16.6).
 */
export function encodeOctahedralNormalSnorm16(
  nx: number,
  ny: number,
  nz: number,
): [number, number] {
  const invL1 = 1 / Math.max(1e-8, Math.abs(nx) + Math.abs(ny) + Math.abs(nz));
  let ox = nx * invL1;
  let oy = ny * invL1;
  if (nz < 0) {
    const tx = (1 - Math.abs(oy)) * (ox >= 0 ? 1 : -1);
    const ty = (1 - Math.abs(ox)) * (oy >= 0 ? 1 : -1);
    ox = tx;
    oy = ty;
  }
  const qx = Math.max(-32767, Math.min(32767, Math.round(ox * 32767)));
  const qy = Math.max(-32767, Math.min(32767, Math.round(oy * 32767)));
  return [qx, qy];
}

export function decodeOctahedralNormalSnorm16(
  qx: number,
  qy: number,
): [number, number, number] {
  const ox = qx / 32767;
  const oy = qy / 32767;
  const nz = 1 - Math.abs(ox) - Math.abs(oy);
  const t = Math.max(0, -nz);
  const nx = ox + (ox >= 0 ? -t : t);
  const ny = oy + (oy >= 0 ? -t : t);
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

/**
 * Packs a mesh into a 16-byte quantized vertex layout (`KHR_mesh_quantization` + octahedral normals,
 * cutting 32-48 B/vtx down to **16 B/vtx**) and compresses both VBO & IBO via Wasm `MeshoptEncoder`
 * (`EXT_meshopt_compression`).
 */
export async function cookMeshWithMeshopt(input: {
  positions: Float32Array; // 3 * V
  normals: Float32Array; // 3 * V
  uvs: Float32Array; // 2 * V
  indices: Uint32Array; // 3 * T
}): Promise<CookedMeshoptPayload> {
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);

  const srcVertexCount = Math.floor(input.positions.length / 3);
  if (
    srcVertexCount === 0 ||
    input.positions.length % 3 !== 0 ||
    input.indices.length === 0 ||
    input.indices.length % 3 !== 0
  ) {
    throw new Error('cookMeshWithMeshopt requires non-empty triangle mesh inputs');
  }
  if (input.normals.length < srcVertexCount * 3) {
    throw new RangeError(
      `cookMeshWithMeshopt normals length (${input.normals.length}) is smaller than 3 * vertexCount (${srcVertexCount * 3})`,
    );
  }
  if (input.uvs.length < srcVertexCount * 2) {
    throw new RangeError(
      `cookMeshWithMeshopt uvs length (${input.uvs.length}) is smaller than 2 * vertexCount (${srcVertexCount * 2})`,
    );
  }
  for (let i = 0; i < input.indices.length; i++) {
    const idx = input.indices[i]!;
    if (idx >= srcVertexCount) {
      throw new RangeError(
        `cookMeshWithMeshopt index[${i}] (${idx}) out of bounds for vertexCount ${srcVertexCount}`,
      );
    }
  }

  // Validate finiteness across positions, normals, and UVs before quantization / Wasm reorder
  for (let i = 0; i < srcVertexCount * 3; i++) {
    if (!Number.isFinite(input.positions[i])) {
      throw new RangeError(`cookMeshWithMeshopt non-finite position scalar at index ${i}`);
    }
    if (!Number.isFinite(input.normals[i])) {
      throw new RangeError(`cookMeshWithMeshopt non-finite normal scalar at index ${i}`);
    }
  }
  for (let i = 0; i < srcVertexCount * 2; i++) {
    if (!Number.isFinite(input.uvs[i])) {
      throw new RangeError(`cookMeshWithMeshopt non-finite UV scalar at index ${i}`);
    }
  }

  // 1. Vertex-cache & vertex-fetch reorder via meshoptimizer:
  // `reorderMesh` mutates `reorderedIndices` in-place and returns `[remap, uniqueVertexCount]`.
  const reorderedIndices = new Uint32Array(input.indices);
  const [remap, uniqueVertexCount] = MeshoptEncoder.reorderMesh(
    reorderedIndices,
    true,
    true,
  );

  // 2. Compute AABB for normalized SNORM16 position quantization and UV bounds for tiled UNORM16 UVs,
  //    strictly over referenced vertices (`remap[i] < uniqueVertexCount`) so orphan vertices never inflate bounds.
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  let minU = Infinity;
  let minV = Infinity;
  let maxU = -Infinity;
  let maxV = -Infinity;
  for (let i = 0; i < srcVertexCount; i++) {
    const dst = remap[i] ?? 0xffffffff;
    if (dst >= uniqueVertexCount) continue;

    const px = input.positions[i * 3] ?? 0;
    const py = input.positions[i * 3 + 1] ?? 0;
    const pz = input.positions[i * 3 + 2] ?? 0;
    if (px < minX) minX = px;
    if (py < minY) minY = py;
    if (pz < minZ) minZ = pz;
    if (px > maxX) maxX = px;
    if (py > maxY) maxY = py;
    if (pz > maxZ) maxZ = pz;

    const uRaw = input.uvs[i * 2] ?? 0;
    const vRaw = input.uvs[i * 2 + 1] ?? 0;
    if (uRaw < minU) minU = uRaw;
    if (vRaw < minV) minV = vRaw;
    if (uRaw > maxU) maxU = uRaw;
    if (vRaw > maxV) maxV = vRaw;
  }

  // Keep canonical [0, 1] UV range when all UVs fit within unit square; otherwise preserve tiled bounds
  const uvMinU = minU >= 0 && maxU <= 1 ? 0 : minU;
  const uvMaxU = minU >= 0 && maxU <= 1 ? 1 : maxU;
  const uvMinV = minV >= 0 && maxV <= 1 ? 0 : minV;
  const uvMaxV = minV >= 0 && maxV <= 1 ? 1 : maxV;
  const invUvSpanU = 1 / Math.max(1e-5, uvMaxU - uvMinU);
  const invUvSpanV = 1 / Math.max(1e-5, uvMaxV - uvMinV);

  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const halfExtent = Math.max(
    1e-5,
    (maxX - minX) * 0.5,
    (maxY - minY) * 0.5,
    (maxZ - minZ) * 0.5,
  );
  const invHalf = 1 / halfExtent;

  // 3. Scatter vertices via `remap[oldIdx] -> dstIdx` into 16-byte interleaved vertex layout:
  // [0..8]: pos_snorm16x4 (x, y, z, 32767)
  // [8..12]: oct_normal_snorm16x2 (ox, oy)
  // [12..16]: uv_unorm16x2 (u, v)
  const strideBytes = 16;
  const rawVertBuf = new ArrayBuffer(uniqueVertexCount * strideBytes);
  const vI16 = new Int16Array(rawVertBuf);
  const vU16 = new Uint16Array(rawVertBuf);
  const remappedPositions = new Float32Array(uniqueVertexCount * 3);

  for (let i = 0; i < srcVertexCount; i++) {
    const dst = remap[i] ?? 0xffffffff;
    if (dst >= uniqueVertexCount) continue;

    const rawPx = input.positions[i * 3] ?? 0;
    const rawPy = input.positions[i * 3 + 1] ?? 0;
    const rawPz = input.positions[i * 3 + 2] ?? 0;
    remappedPositions[dst * 3] = rawPx;
    remappedPositions[dst * 3 + 1] = rawPy;
    remappedPositions[dst * 3 + 2] = rawPz;

    const i8 = dst * 8;
    const px = (rawPx - cx) * invHalf;
    const py = (rawPy - cy) * invHalf;
    const pz = (rawPz - cz) * invHalf;

    vI16[i8] = Math.max(-32767, Math.min(32767, Math.round(px * 32767)));
    vI16[i8 + 1] = Math.max(-32767, Math.min(32767, Math.round(py * 32767)));
    vI16[i8 + 2] = Math.max(-32767, Math.min(32767, Math.round(pz * 32767)));
    vI16[i8 + 3] = 32767;

    const [ox, oy] = encodeOctahedralNormalSnorm16(
      input.normals[i * 3] ?? 0,
      input.normals[i * 3 + 1] ?? 1,
      input.normals[i * 3 + 2] ?? 0,
    );
    vI16[i8 + 4] = ox;
    vI16[i8 + 5] = oy;

    const uNorm = Math.max(0, Math.min(1, ((input.uvs[i * 2] ?? 0) - uvMinU) * invUvSpanU));
    const vNorm = Math.max(0, Math.min(1, ((input.uvs[i * 2 + 1] ?? 0) - uvMinV) * invUvSpanV));
    vU16[i8 + 6] = Math.round(uNorm * 65535);
    vU16[i8 + 7] = Math.round(vNorm * 65535);
  }

  const quantizedVerticesBytes = new Uint8Array(rawVertBuf);
  const indexBytes = new Uint8Array(
    reorderedIndices.buffer,
    reorderedIndices.byteOffset,
    reorderedIndices.byteLength,
  );

  // 4. EXT_meshopt_compression encoding
  const compressedVertices = MeshoptEncoder.encodeVertexBuffer(
    quantizedVerticesBytes,
    uniqueVertexCount,
    strideBytes,
  );
  const compressedIndices = MeshoptEncoder.encodeIndexBuffer(
    indexBytes,
    reorderedIndices.length,
    4,
  );

  const rawBytes =
    input.positions.byteLength +
    input.normals.byteLength +
    input.uvs.byteLength +
    input.indices.byteLength;
  const compressedBytes = compressedVertices.byteLength + compressedIndices.byteLength;

  return {
    vertexCount: uniqueVertexCount,
    indexCount: reorderedIndices.length,
    quantizedVerticesBytes,
    remappedPositions,
    reorderIndices: reorderedIndices,
    compressedVertices,
    compressedIndices,
    rawBytes,
    compressedBytes,
    compressionRatio: rawBytes / Math.max(1, compressedBytes),
    aabbMin: [minX, minY, minZ],
    aabbMax: [maxX, maxY, maxZ],
    positionHalfExtent: halfExtent,
    uvMin: [uvMinU, uvMinV],
    uvMax: [uvMaxU, uvMaxV],
  };
}

/**
 * Decodes an `EXT_meshopt_compression` payload back into contiguous vertex & index buffers
 * via `MeshoptDecoder` Wasm SIMD.
 */
export async function decodeCookedMeshopt(payload: {
  vertexCount: number;
  indexCount: number;
  compressedVertices: Uint8Array;
  compressedIndices: Uint8Array;
  vertexStrideBytes?: number;
}): Promise<{ vertices: Uint8Array; indices: Uint32Array }> {
  const stride = payload.vertexStrideBytes ?? 16;
  if (!Number.isInteger(payload.vertexCount) || payload.vertexCount <= 0) {
    throw new RangeError(
      `decodeCookedMeshopt vertexCount (${payload.vertexCount}) must be a positive integer`,
    );
  }
  if (
    !Number.isInteger(payload.indexCount) ||
    payload.indexCount <= 0 ||
    payload.indexCount % 3 !== 0
  ) {
    throw new RangeError(
      `decodeCookedMeshopt indexCount (${payload.indexCount}) must be a positive multiple of 3`,
    );
  }
  if (!Number.isInteger(stride) || stride < 4 || stride > 256 || stride % 4 !== 0) {
    throw new RangeError(
      `decodeCookedMeshopt vertexStrideBytes (${stride}) must be a multiple of 4 within [4, 256]`,
    );
  }
  if (payload.compressedVertices.byteLength === 0) {
    throw new RangeError('decodeCookedMeshopt compressedVertices must be non-empty');
  }
  if (payload.compressedIndices.byteLength === 0) {
    throw new RangeError('decodeCookedMeshopt compressedIndices must be non-empty');
  }

  await MeshoptDecoder.ready;
  const vertices = new Uint8Array(payload.vertexCount * stride);
  const indexBuf = new Uint8Array(payload.indexCount * 4);

  MeshoptDecoder.decodeVertexBuffer(
    vertices,
    payload.vertexCount,
    stride,
    payload.compressedVertices,
  );
  MeshoptDecoder.decodeIndexBuffer(
    indexBuf,
    payload.indexCount,
    4,
    payload.compressedIndices,
  );

  return {
    vertices,
    indices: new Uint32Array(indexBuf.buffer),
  };
}

/**
 * Generates discrete LOD index cascades (`LOD0=100%`, `LOD1=50%`, `LOD2=25%`) via `MeshoptSimplifier`.
 */
export async function generateMeshLodChain(
  positions: Float32Array,
  indices: Uint32Array,
  ratios: readonly number[] = [1.0, 0.5, 0.25],
): Promise<CookedMeshLodLevel[]> {
  if (indices.length === 0 || indices.length % 3 !== 0) {
    throw new RangeError(
      `generateMeshLodChain requires non-empty triangle indices divisible by 3 (got ${indices.length})`,
    );
  }
  if (positions.length === 0 || positions.length % 3 !== 0) {
    throw new RangeError(
      `generateMeshLodChain requires non-empty 3D vertex positions (got ${positions.length} floats)`,
    );
  }
  const vertexCount = positions.length / 3;
  for (let i = 0; i < indices.length; i++) {
    const idx = indices[i]!;
    if (idx >= vertexCount) {
      throw new RangeError(
        `generateMeshLodChain index[${i}] (${idx}) out of bounds for vertexCount ${vertexCount}`,
      );
    }
  }
  await Promise.all([MeshoptSimplifier.ready, MeshoptEncoder.ready]);
  const chain: CookedMeshLodLevel[] = [];

  for (let i = 0; i < ratios.length; i++) {
    const ratio = ratios[i]!;
    if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 1) {
      throw new RangeError(
        `generateMeshLodChain ratio[${i}] (${ratio}) must be finite and within (0, 1]`,
      );
    }
    if (ratio >= 0.999) {
      chain.push({
        lodIndex: i,
        targetRatio: 1.0,
        indices: new Uint32Array(indices),
        relativeError: 0,
      });
      continue;
    }

    const floorCount = Math.min(indices.length, 12);
    const targetCount = Math.min(
      indices.length,
      Math.max(floorCount, Math.floor((indices.length * ratio) / 3) * 3),
    );
    const [simplified, err] = MeshoptSimplifier.simplify(
      indices,
      positions,
      3,
      targetCount,
      0.05,
      ['LockBorder'],
    );
    // Optimize post-transform vertex cache locality for simplified LOD triangles while
    // mapping remapped vertex IDs back to the shared LOD0 vertex buffer indices.
    const optimizedIndices = new Uint32Array(simplified);
    if (optimizedIndices.length >= 3) {
      const [remap, uniqueCount] = MeshoptEncoder.reorderMesh(optimizedIndices, true, false);
      const invRemap = new Uint32Array(uniqueCount);
      for (let oldIdx = 0; oldIdx < remap.length; oldIdx++) {
        const newIdx = remap[oldIdx]!;
        if (newIdx < uniqueCount) {
          invRemap[newIdx] = oldIdx;
        }
      }
      for (let k = 0; k < optimizedIndices.length; k++) {
        optimizedIndices[k] = invRemap[optimizedIndices[k]!]!;
      }
    }
    chain.push({
      lodIndex: i,
      targetRatio: ratio,
      indices: optimizedIndices,
      relativeError: err,
    });
  }

  return chain;
}

/**
 * Parses & validates a Khronos KTX 2.0 container header (80 bytes) to inspect
 * dimensions, mip levels, and BasisLZ (ETC1S) vs Zstandard (UASTC) supercompression.
 */
export function parseKtx2Header(bytes: Uint8Array): Ktx2HeaderSummary {
  if (bytes.byteLength < 80) {
    throw new RangeError(`KTX2 container too short (${bytes.byteLength} < 80 bytes)`);
  }
  for (let i = 0; i < 12; i++) {
    if (bytes[i] !== KTX2_IDENTIFIER[i]) {
      throw new Error('Invalid KTX2 magic file identifier');
    }
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vkFormat = dv.getUint32(12, true);
  const typeSize = dv.getUint32(16, true);
  const pixelWidth = dv.getUint32(20, true);
  const pixelHeight = dv.getUint32(24, true);
  const pixelDepth = dv.getUint32(28, true);
  const layerCount = dv.getUint32(32, true);
  const faceCount = dv.getUint32(36, true);
  const levelCount = dv.getUint32(40, true);
  const supercompressionScheme = dv.getUint32(44, true);

  if (pixelWidth === 0) {
    throw new RangeError('Invalid KTX2 header: pixelWidth must be > 0');
  }
  if (faceCount !== 1 && faceCount !== 6) {
    throw new RangeError(`Invalid KTX2 header: faceCount (${faceCount}) must be 1 or 6`);
  }
  if (typeSize === 0) {
    throw new RangeError('Invalid KTX2 header: typeSize must be > 0');
  }
  // Khronos KTX 2.0 spec §3.1: Level Index follows the 80-byte header with max(1, levelCount) x 24-byte entries.
  const effectiveLevels = Math.max(1, levelCount);
  const minContainerBytes = 80 + effectiveLevels * 24;
  if (bytes.byteLength < minContainerBytes) {
    throw new RangeError(
      `Truncated KTX2 container: need at least ${minContainerBytes} B for ${effectiveLevels} level index entries (got ${bytes.byteLength} B)`,
    );
  }

  return {
    vkFormat,
    typeSize,
    pixelWidth,
    pixelHeight,
    pixelDepth,
    layerCount,
    faceCount,
    levelCount,
    supercompressionScheme,
  };
}
