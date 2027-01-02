/**
 * Native zero-external-binary `.glb` mesh cooker (`tools/asset-cooker/gltf/cook-mesh.mjs`).
 *
 * Uses `cookMeshWithMeshopt` + `generateMeshLodChain([1.0, 0.5, 0.25])` from
 * `packages/renderer-webgpu/src/asset-cooker-core.ts` and Khronos `EXT_meshopt_compression` +
 * `KHR_mesh_quantization` to produce deterministic multi-material 3-tier LOD `.glb` assets
 * (`extras.gerryLods`) with ZERO external `gltfpack` dependency.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  cookMeshWithMeshopt,
  generateMeshLodChain,
} from '../../../packages/renderer-webgpu/src/asset-cooker-core.ts';
import { loadMeshoptimizer, parseGlb } from './read-glb.mjs';

const GLB_MAGIC = 0x46546c67;
const GLB_CHUNK_JSON = 0x4e4f534a;
const GLB_CHUNK_BIN = 0x004e4942;

function align4(n) {
  return (n + 3) & ~3;
}

function cleanF32(v) {
  const r = Math.fround(v);
  return r === 0 ? 0 : r;
}

function formatPositiveMetric(val) {
  if (!Number.isFinite(val) || val <= 0) return 1e-5;
  if (val >= 1e-4) return Number(val.toFixed(6));
  return Number(val.toPrecision(6));
}

function computeWorldBoundRadius(positionsF32List, center, worldMatrices) {
  const [cx, cy, cz] = center;
  const matrices = worldMatrices && worldMatrices.length > 0 ? worldMatrices : [null];
  let maxR2 = 0;

  for (let mIdx = 0; mIdx < matrices.length; mIdx++) {
    const m = matrices[mIdx];
    for (let pIdx = 0; pIdx < positionsF32List.length; pIdx++) {
      const pos = positionsF32List[pIdx];
      const vCount = Math.floor(pos.length / 3);
      for (let i = 0; i < vCount; i++) {
        const dx = pos[i * 3] - cx;
        const dy = pos[i * 3 + 1] - cy;
        const dz = pos[i * 3 + 2] - cz;
        let r2;
        if (m) {
          const wx = m[0] * dx + m[4] * dy + m[8] * dz;
          const wy = m[1] * dx + m[5] * dy + m[9] * dz;
          const wz = m[2] * dx + m[6] * dy + m[10] * dz;
          r2 = wx * wx + wy * wy + wz * wz;
        } else {
          r2 = dx * dx + dy * dy + dz * dz;
        }
        if (r2 > maxR2) maxR2 = r2;
      }
    }
  }
  return formatPositiveMetric(Math.sqrt(maxR2));
}

function extractRawGlbChunks(bytes) {
  if (bytes.byteLength < 20) {
    throw new Error('Invalid GLB: container too short.');
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (dv.getUint32(0, true) !== GLB_MAGIC || dv.getUint32(4, true) !== 2) {
    throw new Error('Invalid GLB: bad magic or unsupported glTF version.');
  }
  const jsonLen = dv.getUint32(12, true);
  const jsonType = dv.getUint32(16, true);
  if (jsonType !== GLB_CHUNK_JSON || 20 + jsonLen > bytes.byteLength) {
    throw new Error('Invalid GLB: corrupted JSON chunk.');
  }
  const jsonText = new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen));
  const json = JSON.parse(jsonText);

  let bin = new Uint8Array(0);
  const binOff = 20 + align4(jsonLen);
  if (binOff + 8 <= bytes.byteLength) {
    const binLen = dv.getUint32(binOff, true);
    const binType = dv.getUint32(binOff + 4, true);
    if (binType === GLB_CHUNK_BIN && binOff + 8 + binLen <= bytes.byteLength) {
      bin = bytes.subarray(binOff + 8, binOff + 8 + binLen);
    }
  }
  return { json, bin };
}

function computeSmoothNormals(positions, indices, vertexCount) {
  const out = new Float32Array(vertexCount * 3);
  for (let t = 0; t < indices.length; t += 3) {
    const a = indices[t];
    const b = indices[t + 1];
    const c = indices[t + 2];
    const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
    const bx = positions[b * 3], by = positions[b * 3 + 1], bz = positions[b * 3 + 2];
    const cx = positions[c * 3], cy = positions[c * 3 + 1], cz = positions[c * 3 + 2];
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    out[a * 3] += nx; out[a * 3 + 1] += ny; out[a * 3 + 2] += nz;
    out[b * 3] += nx; out[b * 3 + 1] += ny; out[b * 3 + 2] += nz;
    out[c * 3] += nx; out[c * 3 + 1] += ny; out[c * 3 + 2] += nz;
  }
  for (let i = 0; i < vertexCount; i++) {
    const x = out[i * 3], y = out[i * 3 + 1], z = out[i * 3 + 2];
    const len = Math.hypot(x, y, z);
    if (len > 1e-12) {
      out[i * 3] = x / len;
      out[i * 3 + 1] = y / len;
      out[i * 3 + 2] = z / len;
    } else {
      out[i * 3] = 0;
      out[i * 3 + 1] = 1;
      out[i * 3 + 2] = 0;
    }
  }
  return out;
}

export function parseLodRatiosOption(raw) {
  if (raw === undefined) return [1.0, 0.5, 0.25];
  const parts = String(raw)
    .split(',')
    .map((s) => Number(s.trim()));
  if (parts.length === 0) {
    throw new Error('Invalid --lods: expected comma-separated ratios (e.g. 1.0,0.5,0.25).');
  }
  for (let i = 0; i < parts.length; i++) {
    const v = parts[i];
    if (!Number.isFinite(v) || v <= 0 || v > 1) {
      throw new Error(`Invalid --lods ratio '${v}'; expected numbers in (0, 1].`);
    }
  }
  return parts;
}

/**
 * Cooks an input `.glb` into an `EXT_meshopt_compression` + `KHR_mesh_quantization` `.glb`
 * with 3-tier LOD index cascades (`extras.gerryLods`) and preserves scene hierarchy & PBR materials.
 */
export async function cookMeshGlbBuffer(inBytes, options = {}) {
  const lodRatios = Array.isArray(options.lods)
    ? options.lods
    : parseLodRatiosOption(options.lods);
  const check = Boolean(options.check);
  const specularAa = Boolean(options.specularAa);

  const { MeshoptEncoder, MeshoptDecoder, MeshoptSimplifier } = await loadMeshoptimizer();
  const { json: rawJson, bin: rawBin } = extractRawGlbChunks(inBytes);
  const parsed = await parseGlb(inBytes);

  const binChunks = [];
  let binCursor = 0;
  const pushBinChunk = (chunkBytes) => {
    const offset = binCursor;
    binChunks.push(chunkBytes);
    binCursor = align4(binCursor + chunkBytes.byteLength);
    return offset;
  };

  const bufferViews = [];
  const accessors = [];
  let maxFallbackBytes = 0;

  // Preserve embedded GLB images & helpers for remapping raw bufferViews/accessors (skins & animations)
  const images = [];
  const origBufferViews = Array.isArray(rawJson.bufferViews) ? rawJson.bufferViews : [];
  const origAccessors = Array.isArray(rawJson.accessors) ? rawJson.accessors : [];
  const origImages = Array.isArray(rawJson.images) ? rawJson.images : [];
  const remappedOrigBufferViews = new Map();
  const remappedOrigAccessors = new Map();

  const copyOriginalBufferView = (origBvIdx) => {
    if (!Number.isInteger(origBvIdx) || origBvIdx < 0 || origBvIdx >= origBufferViews.length) {
      throw new Error(`--cook-mesh: bufferView index ${origBvIdx} out of bounds.`);
    }
    const cached = remappedOrigBufferViews.get(origBvIdx);
    if (cached !== undefined) return cached;

    const origBv = origBufferViews[origBvIdx];
    const extMeshopt = origBv?.extensions?.EXT_meshopt_compression;
    const newBvIdx = bufferViews.length;

    if (extMeshopt) {
      const srcOff = extMeshopt.byteOffset ?? 0;
      const srcLen = extMeshopt.byteLength ?? 0;
      const slice = rawBin.slice(srcOff, srcOff + srcLen);
      const newOffset = pushBinChunk(slice);
      const rawByteLength =
        origBv.byteLength ?? (extMeshopt.count ?? 0) * (extMeshopt.byteStride ?? 0);
      maxFallbackBytes = Math.max(maxFallbackBytes, rawByteLength);
      bufferViews.push({
        buffer: 1,
        byteOffset: origBv.byteOffset ?? 0,
        byteLength: rawByteLength,
        ...(origBv.byteStride !== undefined ? { byteStride: origBv.byteStride } : {}),
        ...(origBv.target !== undefined ? { target: origBv.target } : {}),
        ...(origBv.name ? { name: origBv.name } : {}),
        ...(origBv.extras !== undefined ? { extras: origBv.extras } : {}),
        extensions: {
          ...origBv.extensions,
          EXT_meshopt_compression: {
            ...extMeshopt,
            buffer: 0,
            byteOffset: newOffset,
            byteLength: slice.byteLength,
          },
        },
      });
    } else {
      const bvOff = origBv.byteOffset ?? 0;
      const bvLen = origBv.byteLength ?? 0;
      const slice = rawBin.slice(bvOff, bvOff + bvLen);
      const newOffset = pushBinChunk(slice);
      bufferViews.push({
        buffer: 0,
        byteOffset: newOffset,
        byteLength: slice.byteLength,
        ...(origBv.byteStride !== undefined ? { byteStride: origBv.byteStride } : {}),
        ...(origBv.target !== undefined ? { target: origBv.target } : {}),
        ...(origBv.name ? { name: origBv.name } : {}),
        ...(origBv.extras !== undefined ? { extras: origBv.extras } : {}),
        ...(origBv.extensions ? { extensions: origBv.extensions } : {}),
      });
    }

    remappedOrigBufferViews.set(origBvIdx, newBvIdx);
    return newBvIdx;
  };

  const copyOriginalAccessor = (origAccIdx) => {
    if (!Number.isInteger(origAccIdx) || origAccIdx < 0 || origAccIdx >= origAccessors.length) {
      throw new Error(`--cook-mesh: accessor index ${origAccIdx} out of bounds.`);
    }
    const cached = remappedOrigAccessors.get(origAccIdx);
    if (cached !== undefined) return cached;

    const origAcc = origAccessors[origAccIdx];
    const cloned = { ...origAcc };
    if (origAcc.bufferView !== undefined) {
      cloned.bufferView = copyOriginalBufferView(origAcc.bufferView);
    }
    if (origAcc.sparse && typeof origAcc.sparse === 'object') {
      cloned.sparse = {
        ...origAcc.sparse,
        ...(origAcc.sparse.indices
          ? {
              indices: {
                ...origAcc.sparse.indices,
                bufferView: copyOriginalBufferView(origAcc.sparse.indices.bufferView),
              },
            }
          : {}),
        ...(origAcc.sparse.values
          ? {
              values: {
                ...origAcc.sparse.values,
                bufferView: copyOriginalBufferView(origAcc.sparse.values.bufferView),
              },
            }
          : {}),
      };
    }

    const newAccIdx = accessors.length;
    accessors.push(cloned);
    remappedOrigAccessors.set(origAccIdx, newAccIdx);
    return newAccIdx;
  };

  for (const img of origImages) {
    const copyImg = { ...img };
    if (
      Number.isInteger(img.bufferView) &&
      img.bufferView >= 0 &&
      img.bufferView < origBufferViews.length
    ) {
      copyImg.bufferView = copyOriginalBufferView(img.bufferView);
    }
    images.push(copyImg);
  }

  const outMeshes = [];
  let totalVertices = 0;
  let totalLod0Tris = 0;
  let totalLod1Tris = 0;
  let totalLod2Tris = 0;
  let totalRawMeshBytes = 0;
  let totalCompressedMeshBytes = 0;

  for (let mIdx = 0; mIdx < parsed.meshes.length; mIdx++) {
    const srcMesh = parsed.meshes[mIdx];
    const origMeshDef = rawJson.meshes?.[mIdx] ?? {};
    const meshWorldMatrices = parsed.nodes
      .filter((n) => n.mesh === mIdx && n.worldMatrix)
      .map((n) => n.worldMatrix);
    const meshDecPositions = [];
    let meshMinX = Infinity, meshMinY = Infinity, meshMinZ = Infinity;
    let meshMaxX = -Infinity, meshMaxY = -Infinity, meshMaxZ = -Infinity;
    let lastPrimSimplifyScale = 1e-5;
    let lastPrimBoundRadius = 1e-5;
    const outPrims = [];

    for (let pIdx = 0; pIdx < srcMesh.primitives.length; pIdx++) {
      const prim = srcMesh.primitives[pIdx];
      const origPrimDef = origMeshDef.primitives?.[pIdx] ?? {};
      const srcV = prim.vertexCount;
      const posF32 = new Float32Array(prim.positions);
      const idxU32 = new Uint32Array(prim.indices);
      const nrmF32 = prim.normals
        ? new Float32Array(prim.normals)
        : computeSmoothNormals(posF32, idxU32, srcV);
      const uvF32 = prim.uvs ? new Float32Array(prim.uvs) : new Float32Array(srcV * 2);

      // Compute meshopt vertex cache/fetch reorder & LOD chain via asset-cooker-core
      const cookedCore = await cookMeshWithMeshopt({
        positions: posF32,
        normals: nrmF32,
        uvs: uvF32,
        indices: idxU32,
      });
      totalRawMeshBytes += cookedCore.rawBytes;
      totalCompressedMeshBytes += cookedCore.compressedBytes;

      const uniqueV = cookedCore.vertexCount;
      const remappedPos = cookedCore.remappedPositions;
      const lod0Indices = cookedCore.reorderIndices;

      // Align normals & UVs via exact same deterministic reorderMesh permutation
      const scratchReorder = new Uint32Array(idxU32);
      const [remap] = MeshoptEncoder.reorderMesh(scratchReorder, true, true);
      const hasJoints = prim.joints && prim.joints.length >= srcV * 4;
      const hasWeights = prim.weights && prim.weights.length >= srcV * 4;
      const nrm4F32 = new Float32Array(uniqueV * 4);
      const orderedUvs = new Float32Array(uniqueV * 2);
      const orderedJointsF64 = hasJoints ? new Uint16Array(uniqueV * 4) : null;
      const orderedWeights = hasWeights ? new Float32Array(uniqueV * 4) : null;
      const filled = new Uint8Array(uniqueV);
      let maxJointIndex = 0;

      for (let s = 0; s < srcV; s++) {
        const d = remap[s];
        if (d === undefined || d >= uniqueV || filled[d]) continue;
        filled[d] = 1;
        const nx = nrmF32[s * 3] ?? 0;
        const ny = nrmF32[s * 3 + 1] ?? 1;
        const nz = nrmF32[s * 3 + 2] ?? 0;
        const nLen = Math.hypot(nx, ny, nz) || 1;
        nrm4F32[d * 4] = cleanF32(nx / nLen);
        nrm4F32[d * 4 + 1] = cleanF32(ny / nLen);
        nrm4F32[d * 4 + 2] = cleanF32(nz / nLen);
        nrm4F32[d * 4 + 3] = 0;
        orderedUvs[d * 2] = cleanF32(uvF32[s * 2] ?? 0);
        orderedUvs[d * 2 + 1] = cleanF32(uvF32[s * 2 + 1] ?? 0);
        if (orderedJointsF64 && prim.joints) {
          for (let c = 0; c < 4; c++) {
            const jVal = prim.joints[s * 4 + c] ?? 0;
            if (jVal > maxJointIndex) maxJointIndex = jVal;
            orderedJointsF64[d * 4 + c] = jVal;
          }
        }
        if (orderedWeights && prim.weights) {
          for (let c = 0; c < 4; c++) {
            orderedWeights[d * 4 + c] = cleanF32(prim.weights[s * 4 + c] ?? 0);
          }
        }
      }

      // 1. POSITION (f32 + EXPONENTIAL filter + meshopt ATTRIBUTES)
      const cleanPos = new Float32Array(uniqueV * 3);
      for (let i = 0; i < cleanPos.length; i++) cleanPos[i] = cleanF32(remappedPos[i]);
      const filteredPosBytes = MeshoptEncoder.encodeFilterExp(
        cleanPos,
        uniqueV,
        12,
        16,
        'SharedVector',
      );
      const encPos = MeshoptEncoder.encodeGltfBuffer(filteredPosBytes, uniqueV, 12, 'ATTRIBUTES');
      const decPosBytes = new Uint8Array(uniqueV * 12);
      MeshoptDecoder.decodeGltfBuffer(
        decPosBytes,
        uniqueV,
        12,
        encPos,
        'ATTRIBUTES',
        'EXPONENTIAL',
      );
      const decPosF32 = new Float32Array(decPosBytes.buffer, decPosBytes.byteOffset, uniqueV * 3);

      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (let i = 0; i < uniqueV; i++) {
        const x = decPosF32[i * 3];
        const y = decPosF32[i * 3 + 1];
        const z = decPosF32[i * 3 + 2];
        if (x < minX) minX = x;
        if (y < minY) minY = y;
        if (z < minZ) minZ = z;
        if (x > maxX) maxX = x;
        if (y > maxY) maxY = y;
        if (z > maxZ) maxZ = z;
      }

      if (minX < meshMinX) meshMinX = minX;
      if (minY < meshMinY) meshMinY = minY;
      if (minZ < meshMinZ) meshMinZ = minZ;
      if (maxX > meshMaxX) meshMaxX = maxX;
      if (maxY > meshMaxY) meshMaxY = maxY;
      if (maxZ > meshMaxZ) meshMaxZ = maxZ;
      meshDecPositions.push(decPosF32);

      const rawPrimScale = MeshoptSimplifier.getScale(decPosF32, 3);
      const primExtent = Math.max(maxX - minX, maxY - minY, maxZ - minZ);
      const primSimplifyScale = formatPositiveMetric(
        Number.isFinite(rawPrimScale) && rawPrimScale > 0 ? rawPrimScale : primExtent,
      );
      const primLocalCenter = [
        (minX + maxX) * 0.5,
        (minY + maxY) * 0.5,
        (minZ + maxZ) * 0.5,
      ];
      const primBoundRadius = computeWorldBoundRadius(
        [decPosF32],
        primLocalCenter,
        meshWorldMatrices,
      );
      lastPrimSimplifyScale = primSimplifyScale;
      lastPrimBoundRadius = primBoundRadius;

      // 2. NORMAL (oct8 BYTE normalized + OCTAHEDRAL filter + meshopt ATTRIBUTES)
      const filteredNrmBytes = MeshoptEncoder.encodeFilterOct(nrm4F32, uniqueV, 4, 8);
      const encNrm = MeshoptEncoder.encodeGltfBuffer(filteredNrmBytes, uniqueV, 4, 'ATTRIBUTES');

      // 3. TEXCOORD_0 (u16 normalized if in [0, 1], else f32)
      let inUnitSquare = true;
      for (let i = 0; i < orderedUvs.length; i++) {
        if (orderedUvs[i] < 0 || orderedUvs[i] > 1) {
          inUnitSquare = false;
          break;
        }
      }
      let encUv;
      let uvComponentType;
      let uvNormalized = false;
      let uvStride;
      if (inUnitSquare) {
        uvComponentType = 5123;
        uvNormalized = true;
        uvStride = 4;
        const uvU16 = new Uint16Array(uniqueV * 2);
        for (let i = 0; i < orderedUvs.length; i++) {
          uvU16[i] = Math.max(0, Math.min(65535, Math.round(orderedUvs[i] * 65535)));
        }
        encUv = MeshoptEncoder.encodeGltfBuffer(
          new Uint8Array(uvU16.buffer),
          uniqueV,
          4,
          'ATTRIBUTES',
        );
      } else {
        uvComponentType = 5126;
        uvStride = 8;
        encUv = MeshoptEncoder.encodeGltfBuffer(
          new Uint8Array(orderedUvs.buffer),
          uniqueV,
          8,
          'ATTRIBUTES',
        );
      }

      // Push vertex attribute bufferViews & accessors
      const posOff = pushBinChunk(encPos);
      const posBvIdx = bufferViews.length;
      bufferViews.push({
        buffer: 1,
        byteOffset: 0,
        byteLength: uniqueV * 12,
        byteStride: 12,
        target: 34962,
        extensions: {
          EXT_meshopt_compression: {
            buffer: 0,
            byteOffset: posOff,
            byteLength: encPos.byteLength,
            byteStride: 12,
            count: uniqueV,
            mode: 'ATTRIBUTES',
            filter: 'EXPONENTIAL',
          },
        },
      });
      maxFallbackBytes = Math.max(maxFallbackBytes, uniqueV * 12);
      const posAccIdx = accessors.length;
      accessors.push({
        bufferView: posBvIdx,
        byteOffset: 0,
        componentType: 5126,
        count: uniqueV,
        type: 'VEC3',
        min: [cleanF32(minX), cleanF32(minY), cleanF32(minZ)],
        max: [cleanF32(maxX), cleanF32(maxY), cleanF32(maxZ)],
      });

      const nrmOff = pushBinChunk(encNrm);
      const nrmBvIdx = bufferViews.length;
      bufferViews.push({
        buffer: 1,
        byteOffset: 0,
        byteLength: uniqueV * 4,
        byteStride: 4,
        target: 34962,
        extensions: {
          EXT_meshopt_compression: {
            buffer: 0,
            byteOffset: nrmOff,
            byteLength: encNrm.byteLength,
            byteStride: 4,
            count: uniqueV,
            mode: 'ATTRIBUTES',
            filter: 'OCTAHEDRAL',
          },
        },
      });
      maxFallbackBytes = Math.max(maxFallbackBytes, uniqueV * 4);
      const nrmAccIdx = accessors.length;
      accessors.push({
        bufferView: nrmBvIdx,
        byteOffset: 0,
        componentType: 5120,
        normalized: true,
        count: uniqueV,
        type: 'VEC3',
      });

      const uvOff = pushBinChunk(encUv);
      const uvBvIdx = bufferViews.length;
      bufferViews.push({
        buffer: 1,
        byteOffset: 0,
        byteLength: uniqueV * uvStride,
        byteStride: uvStride,
        target: 34962,
        extensions: {
          EXT_meshopt_compression: {
            buffer: 0,
            byteOffset: uvOff,
            byteLength: encUv.byteLength,
            byteStride: uvStride,
            count: uniqueV,
            mode: 'ATTRIBUTES',
          },
        },
      });
      maxFallbackBytes = Math.max(maxFallbackBytes, uniqueV * uvStride);
      const uvAccIdx = accessors.length;
      accessors.push({
        bufferView: uvBvIdx,
        byteOffset: 0,
        componentType: uvComponentType,
        ...(uvNormalized ? { normalized: true } : {}),
        count: uniqueV,
        type: 'VEC2',
      });

      // 4. Generate 3-tier LOD index cascades & encode each as compressed TRIANGLES bufferView
      const lodChain = await generateMeshLodChain(decPosF32, lod0Indices, lodRatios);
      const useU32 = uniqueV > 65_535;
      const idxComponentType = useU32 ? 5125 : 5123;
      const idxStride = useU32 ? 4 : 2;
      const gerryLods = [];

      for (let lIdx = 0; lIdx < lodChain.length; lIdx++) {
        const lod = lodChain[lIdx];
        const idxTyped = useU32
          ? new Uint32Array(lod.indices)
          : new Uint16Array(lod.indices);
        const encIdx = MeshoptEncoder.encodeGltfBuffer(
          new Uint8Array(idxTyped.buffer),
          idxTyped.length,
          idxStride,
          'TRIANGLES',
        );
        const idxOff = pushBinChunk(encIdx);
        const idxBvIdx = bufferViews.length;
        bufferViews.push({
          buffer: 1,
          byteOffset: 0,
          byteLength: idxTyped.byteLength,
          target: 34963,
          extensions: {
            EXT_meshopt_compression: {
              buffer: 0,
              byteOffset: idxOff,
              byteLength: encIdx.byteLength,
              byteStride: idxStride,
              count: idxTyped.length,
              mode: 'TRIANGLES',
            },
          },
        });
        maxFallbackBytes = Math.max(maxFallbackBytes, idxTyped.byteLength);
        const idxAccIdx = accessors.length;
        accessors.push({
          bufferView: idxBvIdx,
          byteOffset: 0,
          componentType: idxComponentType,
          count: idxTyped.length,
          type: 'SCALAR',
        });

        gerryLods.push({
          lodIndex: lod.lodIndex,
          ratio: lod.targetRatio,
          indexCount: lod.indices.length,
          maxError: Number(lod.relativeError.toFixed(6)),
          simplifyScale: primSimplifyScale,
          boundRadius: primBoundRadius,
          accessor: idxAccIdx,
        });
      }

      let jointsAccIdx;
      if (orderedJointsF64) {
        const useU8Joints = maxJointIndex <= 255;
        const jointComponentType = useU8Joints ? 5121 : 5123;
        const jointStride = useU8Joints ? 4 : 8;
        const jointTyped = useU8Joints
          ? Uint8Array.from(orderedJointsF64)
          : orderedJointsF64;
        const encJoints = MeshoptEncoder.encodeGltfBuffer(
          new Uint8Array(jointTyped.buffer, jointTyped.byteOffset, jointTyped.byteLength),
          uniqueV,
          jointStride,
          'ATTRIBUTES',
        );
        const jointsOff = pushBinChunk(encJoints);
        const jointsBvIdx = bufferViews.length;
        bufferViews.push({
          buffer: 1,
          byteOffset: 0,
          byteLength: uniqueV * jointStride,
          byteStride: jointStride,
          target: 34962,
          extensions: {
            EXT_meshopt_compression: {
              buffer: 0,
              byteOffset: jointsOff,
              byteLength: encJoints.byteLength,
              byteStride: jointStride,
              count: uniqueV,
              mode: 'ATTRIBUTES',
            },
          },
        });
        maxFallbackBytes = Math.max(maxFallbackBytes, uniqueV * jointStride);
        jointsAccIdx = accessors.length;
        accessors.push({
          bufferView: jointsBvIdx,
          byteOffset: 0,
          componentType: jointComponentType,
          count: uniqueV,
          type: 'VEC4',
        });
      }

      let weightsAccIdx;
      if (orderedWeights) {
        const encWeights = MeshoptEncoder.encodeGltfBuffer(
          new Uint8Array(orderedWeights.buffer, orderedWeights.byteOffset, orderedWeights.byteLength),
          uniqueV,
          16,
          'ATTRIBUTES',
        );
        const weightsOff = pushBinChunk(encWeights);
        const weightsBvIdx = bufferViews.length;
        bufferViews.push({
          buffer: 1,
          byteOffset: 0,
          byteLength: uniqueV * 16,
          byteStride: 16,
          target: 34962,
          extensions: {
            EXT_meshopt_compression: {
              buffer: 0,
              byteOffset: weightsOff,
              byteLength: encWeights.byteLength,
              byteStride: 16,
              count: uniqueV,
              mode: 'ATTRIBUTES',
            },
          },
        });
        maxFallbackBytes = Math.max(maxFallbackBytes, uniqueV * 16);
        weightsAccIdx = accessors.length;
        accessors.push({
          bufferView: weightsBvIdx,
          byteOffset: 0,
          componentType: 5126,
          count: uniqueV,
          type: 'VEC4',
        });
      }

      totalVertices += uniqueV;
      totalLod0Tris += Math.floor((lodChain[0]?.indices.length ?? 0) / 3);
      totalLod1Tris += Math.floor((lodChain[1]?.indices.length ?? 0) / 3);
      totalLod2Tris += Math.floor((lodChain[2]?.indices.length ?? 0) / 3);

      const outPrim = {
        attributes: {
          POSITION: posAccIdx,
          NORMAL: nrmAccIdx,
          TEXCOORD_0: uvAccIdx,
          ...(jointsAccIdx !== undefined ? { JOINTS_0: jointsAccIdx } : {}),
          ...(weightsAccIdx !== undefined ? { WEIGHTS_0: weightsAccIdx } : {}),
        },
        indices: gerryLods[0].accessor,
        mode: 4,
        ...(prim.materialIndex !== null ? { material: prim.materialIndex } : {}),
        extras: {
          ...(origPrimDef.extras ?? {}),
          gerryLods,
        },
      };
      outPrims.push(outPrim);
    }

    let meshSimplifyScale = lastPrimSimplifyScale;
    let meshBoundRadius = lastPrimBoundRadius;
    if (meshDecPositions.length > 1) {
      let totalFloats = 0;
      for (const pos of meshDecPositions) totalFloats += pos.length;
      const combinedPos = new Float32Array(totalFloats);
      let posCursor = 0;
      for (const pos of meshDecPositions) {
        combinedPos.set(pos, posCursor);
        posCursor += pos.length;
      }
      const rawMeshScale = MeshoptSimplifier.getScale(combinedPos, 3);
      const meshExtent = Math.max(meshMaxX - meshMinX, meshMaxY - meshMinY, meshMaxZ - meshMinZ);
      meshSimplifyScale = formatPositiveMetric(
        Number.isFinite(rawMeshScale) && rawMeshScale > 0 ? rawMeshScale : meshExtent,
      );
      const meshLocalCenter = [
        (meshMinX + meshMaxX) * 0.5,
        (meshMinY + meshMaxY) * 0.5,
        (meshMinZ + meshMaxZ) * 0.5,
      ];
      meshBoundRadius = computeWorldBoundRadius(
        meshDecPositions,
        meshLocalCenter,
        meshWorldMatrices,
      );
    }

    const meshExtras =
      outPrims.length === 1 && outPrims[0].extras?.gerryLods
        ? {
            ...(origMeshDef.extras ?? {}),
            gerryLods: outPrims[0].extras.gerryLods,
            gerryBounds: {
              boundRadius: meshBoundRadius,
              simplifyScale: meshSimplifyScale,
            },
          }
        : meshDecPositions.length > 0
          ? {
              ...(origMeshDef.extras ?? {}),
              gerryBounds: {
                boundRadius: meshBoundRadius,
                simplifyScale: meshSimplifyScale,
              },
            }
          : origMeshDef.extras;

    outMeshes.push({
      ...(origMeshDef.name ? { name: origMeshDef.name } : {}),
      primitives: outPrims,
      ...(meshExtras ? { extras: meshExtras } : {}),
    });
  }

  const outSkins = Array.isArray(rawJson.skins)
    ? rawJson.skins.map((skin) => ({
        ...skin,
        ...(skin.inverseBindMatrices !== undefined
          ? { inverseBindMatrices: copyOriginalAccessor(skin.inverseBindMatrices) }
          : {}),
      }))
    : [];

  const outAnimations = Array.isArray(rawJson.animations)
    ? rawJson.animations.map((anim) => ({
        ...anim,
        samplers: Array.isArray(anim.samplers)
          ? anim.samplers.map((smp) => ({
              ...smp,
              input: copyOriginalAccessor(smp.input),
              output: copyOriginalAccessor(smp.output),
            }))
          : [],
      }))
    : [];

  const binChunk = new Uint8Array(binCursor);
  for (let i = 0, cur = 0; i < binChunks.length; i++) {
    binChunk.set(binChunks[i], cur);
    cur = align4(cur + binChunks[i].byteLength);
  }

  const extUsedSet = new Set([
    ...(Array.isArray(rawJson.extensionsUsed) ? rawJson.extensionsUsed : []),
    'KHR_mesh_quantization',
    'EXT_meshopt_compression',
  ]);
  const extReqSet = new Set([
    ...(Array.isArray(rawJson.extensionsRequired) ? rawJson.extensionsRequired : []),
    'KHR_mesh_quantization',
    'EXT_meshopt_compression',
  ]);

  let outMaterials = rawJson.materials;
  if (specularAa && Array.isArray(rawJson.materials)) {
    outMaterials = rawJson.materials.map((mat) => {
      if (!mat || typeof mat !== 'object') return mat;
      const hasNormalMap = mat.normalTexture !== undefined && mat.normalTexture !== null;
      const clonedMat = {
        ...mat,
        extras: {
          ...(mat.extras && typeof mat.extras === 'object' ? mat.extras : {}),
          gerrySpecularAa: true,
        },
      };
      if (
        hasNormalMap &&
        mat.pbrMetallicRoughness &&
        typeof mat.pbrMetallicRoughness === 'object'
      ) {
        const curRough = mat.pbrMetallicRoughness.roughnessFactor;
        const nextRough =
          typeof curRough === 'number' && curRough < 0.08 ? 0.08 : curRough;
        clonedMat.pbrMetallicRoughness = {
          ...mat.pbrMetallicRoughness,
          ...(nextRough !== undefined ? { roughnessFactor: nextRough } : {}),
        };
      }
      return clonedMat;
    });
  }

  const outExtras = specularAa
    ? {
        ...(rawJson.extras && typeof rawJson.extras === 'object' ? rawJson.extras : {}),
        gerrySpecularAa: true,
      }
    : rawJson.extras;

  const outJson = {
    asset: {
      ...(rawJson.asset && typeof rawJson.asset === 'object' ? rawJson.asset : {}),
      version: '2.0',
      generator: 'gerry-asset-cooker/0.4.0',
    },
    extensionsUsed: [...extUsedSet],
    extensionsRequired: [...extReqSet],
    ...(outExtras !== undefined ? { extras: outExtras } : {}),
    ...(rawJson.scene !== undefined ? { scene: rawJson.scene } : { scene: 0 }),
    ...(Array.isArray(rawJson.scenes) ? { scenes: rawJson.scenes } : {}),
    ...(Array.isArray(rawJson.nodes) ? { nodes: rawJson.nodes } : {}),
    ...(Array.isArray(outMaterials) ? { materials: outMaterials } : {}),
    ...(Array.isArray(rawJson.textures) ? { textures: rawJson.textures } : {}),
    ...(Array.isArray(rawJson.samplers) ? { samplers: rawJson.samplers } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(outSkins.length > 0 ? { skins: outSkins } : {}),
    ...(outAnimations.length > 0 ? { animations: outAnimations } : {}),
    meshes: outMeshes,
    buffers: [
      { byteLength: binChunk.byteLength },
      { byteLength: Math.max(16, maxFallbackBytes) },
    ],
    bufferViews,
    accessors,
  };

  const rawJsonBytes = new TextEncoder().encode(JSON.stringify(outJson));
  const jsonPaddedLen = align4(rawJsonBytes.byteLength);
  const totalLen = 12 + 8 + jsonPaddedLen + 8 + binChunk.byteLength;
  const glbBytes = new Uint8Array(totalLen);
  const dv = new DataView(glbBytes.buffer);

  dv.setUint32(0, GLB_MAGIC, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonPaddedLen, true);
  dv.setUint32(16, GLB_CHUNK_JSON, true);
  glbBytes.set(rawJsonBytes, 20);
  for (let i = rawJsonBytes.byteLength; i < jsonPaddedLen; i++) {
    glbBytes[20 + i] = 0x20;
  }

  const binHdrOff = 20 + jsonPaddedLen;
  dv.setUint32(binHdrOff, binChunk.byteLength, true);
  dv.setUint32(binHdrOff + 4, GLB_CHUNK_BIN, true);
  glbBytes.set(binChunk, binHdrOff + 8);

  if (check) {
    const verify = await parseGlb(glbBytes);
    if (verify.meshes.length !== outMeshes.length) {
      throw new Error(`--cook-mesh check failed: mesh count mismatch.`);
    }
    if (verify.skins.length !== outSkins.length) {
      throw new Error(`--cook-mesh check failed: skin count mismatch.`);
    }
    if (verify.animations.length !== outAnimations.length) {
      throw new Error(`--cook-mesh check failed: animation count mismatch.`);
    }
    // Decode every LOD accessor directly via MeshoptDecoder to guarantee binary soundness
    const { json: vJson, bin: vBin } = extractRawGlbChunks(glbBytes);
    if (specularAa) {
      if (vJson.extras?.gerrySpecularAa !== true) {
        throw new Error('--cook-mesh check failed: missing root extras.gerrySpecularAa.');
      }
      for (const m of vJson.materials ?? []) {
        if (m?.extras?.gerrySpecularAa !== true) {
          throw new Error('--cook-mesh check failed: material missing extras.gerrySpecularAa.');
        }
        if (
          m.normalTexture &&
          m.pbrMetallicRoughness &&
          typeof m.pbrMetallicRoughness.roughnessFactor === 'number' &&
          m.pbrMetallicRoughness.roughnessFactor < 0.08
        ) {
          throw new Error('--cook-mesh check failed: material roughnessFactor below 0.08 floor.');
        }
      }
    }
    for (const m of vJson.meshes ?? []) {
      if (
        (m.primitives?.length ?? 0) > 0 &&
        !(
          typeof m.extras?.gerryBounds?.simplifyScale === 'number' &&
          Number.isFinite(m.extras.gerryBounds.simplifyScale) &&
          m.extras.gerryBounds.simplifyScale > 0 &&
          typeof m.extras?.gerryBounds?.boundRadius === 'number' &&
          Number.isFinite(m.extras.gerryBounds.boundRadius) &&
          m.extras.gerryBounds.boundRadius > 0
        )
      ) {
        throw new Error('--cook-mesh check failed: mesh missing positive extras.gerryBounds.');
      }
      for (const p of m.primitives ?? []) {
        const lods = p.extras?.gerryLods;
        if (!Array.isArray(lods) || lods.length !== lodRatios.length) {
          throw new Error('--cook-mesh check failed: missing extras.gerryLods.');
        }
        for (const lod of lods) {
          if (
            !(
              typeof lod.simplifyScale === 'number' &&
              Number.isFinite(lod.simplifyScale) &&
              lod.simplifyScale > 0
            ) ||
            !(
              typeof lod.boundRadius === 'number' &&
              Number.isFinite(lod.boundRadius) &&
              lod.boundRadius > 0
            )
          ) {
            throw new Error(
              '--cook-mesh check failed: LOD missing positive simplifyScale/boundRadius.',
            );
          }
          const acc = vJson.accessors[lod.accessor];
          const bv = vJson.bufferViews[acc.bufferView];
          const ext = bv.extensions?.EXT_meshopt_compression;
          if (!ext) throw new Error('--cook-mesh check failed: LOD missing EXT_meshopt_compression.');
          const dst = new Uint8Array(ext.count * ext.byteStride);
          const src = vBin.subarray(ext.byteOffset ?? 0, (ext.byteOffset ?? 0) + ext.byteLength);
          MeshoptDecoder.decodeGltfBuffer(
            dst,
            ext.count,
            ext.byteStride,
            src,
            ext.mode,
            ext.filter ?? 'NONE',
          );
        }
      }
    }
  }

  return {
    glbBytes,
    sha256: createHash('sha256').update(glbBytes).digest('hex'),
    summary: {
      meshes: outMeshes.length,
      materials: Array.isArray(outMaterials) ? outMaterials.length : 0,
      skins: outSkins.length,
      animations: outAnimations.length,
      vertices: totalVertices,
      lodRatios,
      lod0Triangles: totalLod0Tris,
      lod1Triangles: totalLod1Tris,
      lod2Triangles: totalLod2Tris,
      rawMeshBytes: totalRawMeshBytes,
      compressedMeshBytes: totalCompressedMeshBytes,
      specularAa,
      outBytes: glbBytes.byteLength,
    },
  };
}

export async function cookMeshFile(inGlbPath, outGlbPath, options = {}) {
  const inBytes = readFileSync(inGlbPath);
  const cooked = await cookMeshGlbBuffer(inBytes, options);
  mkdirSync(dirname(outGlbPath), { recursive: true });
  writeFileSync(outGlbPath, cooked.glbBytes);
  return {
    status: 'ok',
    checked: Boolean(options.check),
    outPath: outGlbPath,
    sha256: cooked.sha256,
    ...cooked.summary,
  };
}
