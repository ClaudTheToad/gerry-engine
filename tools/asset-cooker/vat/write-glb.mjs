/**
 * Deterministic static mesh `.mesh.glb` writer for VAT output (`tools/asset-cooker/vat`).
 *
 * - Optimizes vertex cache & fetch via `MeshoptEncoder.reorderMesh`
 * - Strips skinning attributes (`JOINTS_0`, `WEIGHTS_0`) and skins/animations
 * - Compresses `POSITION` (f32 EXPONENTIAL), `NORMAL` (oct8 BYTE normalized),
 *   `TEXCOORD_0` (u16 normalized or f32), and `INDICES` (u16) via `EXT_meshopt_compression`
 * - Exposes `dequantisedBindPos` decoded directly from the shipped compressed buffer
 *   so VAT position deltas have zero double-rounding error.
 */
import { loadMeshoptimizer } from '../gltf/read-glb.mjs';

function computeSmoothNormals(positions, indices, vertexCount) {
  const out = new Float64Array(vertexCount * 3);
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

function cleanF32(v) {
  const r = Math.fround(v);
  return r === 0 ? 0 : r;
}

function align4(n) {
  return (n + 3) & ~3;
}

/**
 * Reorders, quantizes, and packs a static VAT mesh into a `.mesh.glb` binary.
 *
 * @param {object} input
 * @param {Float64Array} input.positions `3 * V` bind positions (model space)
 * @param {Float64Array|null} input.normals `3 * V` bind normals
 * @param {Float64Array|null} input.uvs `2 * V` UVs
 * @param {Uint32Array} input.joints `4 * V` joint indices
 * @param {Float64Array} input.weights `4 * V` skin weights
 * @param {Uint32Array} input.indices `3 * T` triangle indices
 * @param {string} [input.meshName='vat_mesh']
 */
export async function finalizeAndWriteVatMeshGlb(input) {
  const { MeshoptEncoder, MeshoptDecoder } = await loadMeshoptimizer();
  const srcV = input.positions.length / 3;
  const reorderedIndices = new Uint32Array(input.indices);
  const [remap, uniqueV] = MeshoptEncoder.reorderMesh(reorderedIndices, true, true);

  if (uniqueV <= 0 || uniqueV > 65_535) {
    throw new Error(
      `VAT mesh vertex count after reorder (${uniqueV}) must be within [1, 65535].`,
    );
  }
  if (reorderedIndices.length === 0 || reorderedIndices.length % 3 !== 0) {
    throw new Error('VAT mesh must have non-empty triangle indices.');
  }

  const dstToSrc = new Uint32Array(uniqueV).fill(0xffff_ffff);
  for (let srcIdx = 0; srcIdx < srcV; srcIdx++) {
    const dstIdx = remap[srcIdx];
    if (dstIdx < uniqueV && dstToSrc[dstIdx] === 0xffff_ffff) {
      dstToSrc[dstIdx] = srcIdx;
    }
  }
  for (let d = 0; d < uniqueV; d++) {
    if (dstToSrc[d] === 0xffff_ffff) {
      throw new Error(`Meshopt reorder produced unmapped destination vertex ${d}.`);
    }
  }

  const srcNormals =
    input.normals ?? computeSmoothNormals(input.positions, input.indices, srcV);

  const orderedBindPositions = new Float64Array(uniqueV * 3);
  const orderedBindNormals = new Float64Array(uniqueV * 3);
  const orderedJoints = new Uint32Array(uniqueV * 4);
  const orderedWeights = new Float64Array(uniqueV * 4);
  const orderedUvs = input.uvs ? new Float64Array(uniqueV * 2) : null;

  const posF32 = new Float32Array(uniqueV * 3);
  const nrm4F32 = new Float32Array(uniqueV * 4);

  for (let d = 0; d < uniqueV; d++) {
    const s = dstToSrc[d];
    const px = input.positions[s * 3];
    const py = input.positions[s * 3 + 1];
    const pz = input.positions[s * 3 + 2];
    orderedBindPositions[d * 3] = px;
    orderedBindPositions[d * 3 + 1] = py;
    orderedBindPositions[d * 3 + 2] = pz;
    posF32[d * 3] = cleanF32(px);
    posF32[d * 3 + 1] = cleanF32(py);
    posF32[d * 3 + 2] = cleanF32(pz);

    const nx = srcNormals[s * 3];
    const ny = srcNormals[s * 3 + 1];
    const nz = srcNormals[s * 3 + 2];
    const nLen = Math.hypot(nx, ny, nz) || 1;
    const unx = nx / nLen, uny = ny / nLen, unz = nz / nLen;
    orderedBindNormals[d * 3] = unx;
    orderedBindNormals[d * 3 + 1] = uny;
    orderedBindNormals[d * 3 + 2] = unz;
    nrm4F32[d * 4] = cleanF32(unx);
    nrm4F32[d * 4 + 1] = cleanF32(uny);
    nrm4F32[d * 4 + 2] = cleanF32(unz);
    nrm4F32[d * 4 + 3] = 0;

    for (let k = 0; k < 4; k++) {
      orderedJoints[d * 4 + k] = input.joints[s * 4 + k];
      orderedWeights[d * 4 + k] = input.weights[s * 4 + k];
    }
    if (orderedUvs && input.uvs) {
      orderedUvs[d * 2] = input.uvs[s * 2];
      orderedUvs[d * 2 + 1] = input.uvs[s * 2 + 1];
    }
  }

  // 1. Encode POSITION (f32 + EXPONENTIAL filter + meshopt ATTRIBUTES)
  const filteredPosBytes = MeshoptEncoder.encodeFilterExp(posF32, uniqueV, 12, 16, 'SharedVector');
  const encPos = MeshoptEncoder.encodeGltfBuffer(filteredPosBytes, uniqueV, 12, 'ATTRIBUTES');

  // Decode exact shipped dequantised bind positions so delta coding has zero double-rounding
  const decPosBytes = new Uint8Array(uniqueV * 12);
  MeshoptDecoder.decodeGltfBuffer(decPosBytes, uniqueV, 12, encPos, 'ATTRIBUTES', 'EXPONENTIAL');
  const dequantisedBindPos = new Float32Array(
    decPosBytes.buffer,
    decPosBytes.byteOffset,
    uniqueV * 3,
  );

  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < uniqueV; i++) {
    const x = dequantisedBindPos[i * 3];
    const y = dequantisedBindPos[i * 3 + 1];
    const z = dequantisedBindPos[i * 3 + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }

  // 2. Encode NORMAL (oct8 BYTE normalized + meshopt ATTRIBUTES)
  const filteredNrmBytes = MeshoptEncoder.encodeFilterOct(nrm4F32, uniqueV, 4, 8);
  const encNrm = MeshoptEncoder.encodeGltfBuffer(filteredNrmBytes, uniqueV, 4, 'ATTRIBUTES');

  // 3. Encode TEXCOORD_0 (u16 normalized if in [0, 1], else f32)
  let encUv = null;
  let uvComponentType = 5126;
  let uvNormalized = false;
  let uvStride = 8;
  if (orderedUvs) {
    let inUnitSquare = true;
    for (let i = 0; i < orderedUvs.length; i++) {
      if (orderedUvs[i] < 0 || orderedUvs[i] > 1) {
        inUnitSquare = false;
        break;
      }
    }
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
      const uvF32 = new Float32Array(uniqueV * 2);
      for (let i = 0; i < orderedUvs.length; i++) uvF32[i] = cleanF32(orderedUvs[i]);
      encUv = MeshoptEncoder.encodeGltfBuffer(
        new Uint8Array(uvF32.buffer),
        uniqueV,
        8,
        'ATTRIBUTES',
      );
    }
  }

  // 4. Encode INDICES (u16 TRIANGLES)
  const idxU16 = new Uint16Array(reorderedIndices.length);
  for (let i = 0; i < reorderedIndices.length; i++) {
    idxU16[i] = reorderedIndices[i];
  }
  const encIdx = MeshoptEncoder.encodeGltfBuffer(
    new Uint8Array(idxU16.buffer),
    idxU16.length,
    2,
    'TRIANGLES',
  );

  // Assemble BIN payload (4-byte aligned chunks)
  const chunks = [encPos, encNrm];
  if (encUv) chunks.push(encUv);
  chunks.push(encIdx);

  const offsets = [];
  let binCursor = 0;
  for (const ch of chunks) {
    offsets.push(binCursor);
    binCursor = align4(binCursor + ch.byteLength);
  }
  const binChunk = new Uint8Array(binCursor);
  for (let i = 0; i < chunks.length; i++) {
    binChunk.set(chunks[i], offsets[i]);
  }

  const bufferViews = [
    {
      buffer: 1,
      byteOffset: 0,
      byteLength: uniqueV * 12,
      byteStride: 12,
      target: 34962,
      extensions: {
        EXT_meshopt_compression: {
          buffer: 0,
          byteOffset: offsets[0],
          byteLength: encPos.byteLength,
          byteStride: 12,
          count: uniqueV,
          mode: 'ATTRIBUTES',
          filter: 'EXPONENTIAL',
        },
      },
    },
    {
      buffer: 1,
      byteOffset: 0,
      byteLength: uniqueV * 4,
      byteStride: 4,
      target: 34962,
      extensions: {
        EXT_meshopt_compression: {
          buffer: 0,
          byteOffset: offsets[1],
          byteLength: encNrm.byteLength,
          byteStride: 4,
          count: uniqueV,
          mode: 'ATTRIBUTES',
          filter: 'OCTAHEDRAL',
        },
      },
    },
  ];

  const accessors = [
    {
      bufferView: 0,
      byteOffset: 0,
      componentType: 5126,
      count: uniqueV,
      type: 'VEC3',
      min: [cleanF32(minX), cleanF32(minY), cleanF32(minZ)],
      max: [cleanF32(maxX), cleanF32(maxY), cleanF32(maxZ)],
    },
    {
      bufferView: 1,
      byteOffset: 0,
      componentType: 5120,
      normalized: true,
      count: uniqueV,
      type: 'VEC3',
    },
  ];

  const attributes = {
    POSITION: 0,
    NORMAL: 1,
  };

  let nextChunkIdx = 2;
  if (encUv) {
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
          byteOffset: offsets[nextChunkIdx],
          byteLength: encUv.byteLength,
          byteStride: uvStride,
          count: uniqueV,
          mode: 'ATTRIBUTES',
        },
      },
    });
    const uvAccIdx = accessors.length;
    accessors.push({
      bufferView: uvBvIdx,
      byteOffset: 0,
      componentType: uvComponentType,
      normalized: uvNormalized ? true : undefined,
      count: uniqueV,
      type: 'VEC2',
    });
    attributes.TEXCOORD_0 = uvAccIdx;
    nextChunkIdx++;
  }

  const idxBvIdx = bufferViews.length;
  bufferViews.push({
    buffer: 1,
    byteOffset: 0,
    byteLength: idxU16.byteLength,
    target: 34963,
    extensions: {
      EXT_meshopt_compression: {
        buffer: 0,
        byteOffset: offsets[nextChunkIdx],
        byteLength: encIdx.byteLength,
        byteStride: 2,
        count: idxU16.length,
        mode: 'TRIANGLES',
      },
    },
  });
  const idxAccIdx = accessors.length;
  accessors.push({
    bufferView: idxBvIdx,
    byteOffset: 0,
    componentType: 5123,
    count: idxU16.length,
    type: 'SCALAR',
  });

  const maxFallbackBytes = Math.max(uniqueV * 12, idxU16.byteLength);
  const meshName = input.meshName ?? 'vat_mesh';
  const gltfJson = {
    asset: { version: '2.0', generator: 'gerry-asset-cooker/1' },
    extensionsUsed: ['KHR_mesh_quantization', 'EXT_meshopt_compression'],
    extensionsRequired: ['KHR_mesh_quantization', 'EXT_meshopt_compression'],
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: meshName, mesh: 0 }],
    meshes: [
      {
        name: meshName,
        primitives: [
          {
            attributes,
            indices: idxAccIdx,
            mode: 4,
          },
        ],
      },
    ],
    buffers: [{ byteLength: binChunk.byteLength }, { byteLength: maxFallbackBytes }],
    bufferViews,
    accessors,
  };

  const rawJsonBytes = new TextEncoder().encode(JSON.stringify(gltfJson));
  const jsonPaddedLen = align4(rawJsonBytes.byteLength);
  const totalLen = 12 + 8 + jsonPaddedLen + 8 + binChunk.byteLength;
  const glbBytes = new Uint8Array(totalLen);
  const dv = new DataView(glbBytes.buffer);

  dv.setUint32(0, 0x46546c67, true); // glTF
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);

  dv.setUint32(12, jsonPaddedLen, true);
  dv.setUint32(16, 0x4e4f534a, true); // JSON
  glbBytes.set(rawJsonBytes, 20);
  for (let i = rawJsonBytes.byteLength; i < jsonPaddedLen; i++) {
    glbBytes[20 + i] = 0x20; // space pad per glTF 2.0 spec
  }

  const binHdrOff = 20 + jsonPaddedLen;
  dv.setUint32(binHdrOff, binChunk.byteLength, true);
  dv.setUint32(binHdrOff + 4, 0x004e4942, true); // BIN\0
  glbBytes.set(binChunk, binHdrOff + 8);

  return {
    glbBytes,
    vertexCount: uniqueV,
    triangleCount: idxU16.length / 3,
    indices: idxU16,
    dequantisedBindPos,
    orderedBindPositions,
    orderedBindNormals,
    orderedJoints,
    orderedWeights,
    bindBounds: [
      [cleanF32(minX), cleanF32(minY), cleanF32(minZ)],
      [cleanF32(maxX), cleanF32(maxY), cleanF32(maxZ)],
    ],
  };
}
