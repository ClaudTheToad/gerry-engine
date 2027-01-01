/**
 * Zero-dependency GLB spatial bounds extractor (`tools/asset-cooker/gltf/glb-bounds.mjs`).
 *
 * Parses ONLY the 20-byte GLB header + uncompressed JSON chunk (never reads BIN or
 * loads `meshoptimizer`), reading glTF 2.0 `POSITION` accessor `min`/`max`
 * (including `KHR_mesh_quantization` `normalized: true` integers) and accumulating
 * node hierarchy transforms (`composeTrsMat4F64`, `mulMat4F64`).
 */
import { composeTrsMat4F64, mulMat4F64, normalizeComponentValue } from './read-glb.mjs';

const GLB_MAGIC = 0x46546c67; // "glTF"
const GLB_CHUNK_JSON = 0x4e4f534a; // "JSON"
const DEFAULT_MAX_FILE_BYTES = 64 * 1024 * 1024;
const TRIANGLE_MODES = new Set([4, 5, 6]);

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

function cleanZero(n) {
  return n === 0 ? 0 : n;
}

function transformAabbByMat4(localMin, localMax, m) {
  const wMin = [m[12], m[13], m[14]];
  const wMax = [m[12], m[13], m[14]];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      const entry = m[j * 4 + i];
      const a = entry * localMin[j];
      const b = entry * localMax[j];
      if (a < b) {
        wMin[i] += a;
        wMax[i] += b;
      } else {
        wMin[i] += b;
        wMax[i] += a;
      }
    }
  }
  return {
    worldAabbMin: [cleanZero(wMin[0]), cleanZero(wMin[1]), cleanZero(wMin[2])],
    worldAabbMax: [cleanZero(wMax[0]), cleanZero(wMax[1]), cleanZero(wMax[2])],
  };
}

/**
 * Extracts per-node/primitive world AABBs and OBBs strictly from the GLB header + JSON chunk.
 * Runs in `< 2 ms` even on `EXT_meshopt_compression` GLBs with zero `meshoptimizer` dependency.
 */
export function extractGlbBoundsZeroDep(rawInput, options = {}) {
  const bytes = toUint8Array(rawInput);
  const maxFileBytes = options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;

  if (bytes.byteLength < 20) {
    throw new Error(`Invalid GLB: file too small (${bytes.byteLength} < 20 bytes).`);
  }
  if (bytes.byteLength > maxFileBytes) {
    throw new Error(`Invalid GLB: file exceeds size limit (${bytes.byteLength} > ${maxFileBytes} B).`);
  }

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== GLB_MAGIC) {
    throw new Error(`Invalid GLB magic: expected 0x46546c67 ("glTF"), got 0x${magic.toString(16)}.`);
  }
  const version = dv.getUint32(4, true);
  if (version !== 2) {
    throw new Error(`Unsupported GLB version ${version}; expected glTF 2.0.`);
  }
  const totalLength = dv.getUint32(8, true);
  if (totalLength !== bytes.byteLength || totalLength < 20) {
    throw new Error(
      `Invalid GLB length field (${totalLength}) vs actual buffer size (${bytes.byteLength}).`,
    );
  }

  const jsonChunkLen = dv.getUint32(12, true);
  const jsonChunkType = dv.getUint32(16, true);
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
    throw new Error(
      `Failed to parse GLB JSON chunk: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!json || typeof json !== 'object' || Array.isArray(json)) {
    throw new Error('Invalid GLB JSON root: expected object.');
  }
  const gltfVersion = json.asset?.version;
  if (typeof gltfVersion !== 'string' || (!gltfVersion.startsWith('2.') && gltfVersion !== '2')) {
    throw new Error(`Unsupported glTF asset.version '${String(gltfVersion)}'; expected 2.x.`);
  }

  const diagnostics = [];
  const warnings = [];
  const pushWarn = (code, path, message) => {
    diagnostics.push({ code, severity: 'warn', path, message });
    warnings.push(message);
  };

  const rawAccessors = Array.isArray(json.accessors) ? json.accessors : [];
  const rawMeshes = Array.isArray(json.meshes) ? json.meshes : [];
  const meshes = [];

  for (let mIdx = 0; mIdx < rawMeshes.length; mIdx++) {
    const meshDef = rawMeshes[mIdx];
    const meshName = typeof meshDef?.name === 'string' && meshDef.name.length > 0
      ? meshDef.name
      : `mesh_${mIdx}`;
    const primDefs = Array.isArray(meshDef?.primitives) ? meshDef.primitives : [];
    const primitives = [];

    for (let pIdx = 0; pIdx < primDefs.length; pIdx++) {
      const prim = primDefs[pIdx];
      const mode = prim?.mode ?? 4;
      if (!TRIANGLE_MODES.has(mode)) {
        pushWarn(
          'GE_GLB_NON_TRIANGLE_MODE',
          `meshes[${mIdx}].primitives[${pIdx}]`,
          `Skipping ${meshName} primitive[${pIdx}] with non-triangle mode ${mode}.`,
        );
        continue;
      }

      const posAccIdx = prim?.attributes?.POSITION;
      if (!Number.isInteger(posAccIdx) || posAccIdx < 0 || posAccIdx >= rawAccessors.length) {
        pushWarn(
          'GE_GLB_MISSING_POSITION',
          `meshes[${mIdx}].primitives[${pIdx}]`,
          `${meshName} primitive[${pIdx}] is missing valid POSITION accessor.`,
        );
        continue;
      }

      const acc = rawAccessors[posAccIdx];
      if (!acc || acc.type !== 'VEC3') {
        pushWarn(
          'GE_GLB_INVALID_POSITION_TYPE',
          `accessors[${posAccIdx}]`,
          `${meshName} primitive[${pIdx}] POSITION accessor must be VEC3.`,
        );
        continue;
      }

      if (
        !Array.isArray(acc.min) ||
        acc.min.length !== 3 ||
        !Array.isArray(acc.max) ||
        acc.max.length !== 3
      ) {
        pushWarn(
          'GE_GLB_MISSING_BOUNDS',
          `meshes[${mIdx}].primitives[${pIdx}]`,
          `${meshName} primitive[${pIdx}] omits POSITION accessor min/max bounds.`,
        );
        continue;
      }

      const normalized = Boolean(acc.normalized);
      let validBounds = true;
      const localMin = [0, 0, 0];
      const localMax = [0, 0, 0];
      for (let k = 0; k < 3; k++) {
        const rawMin = acc.min[k];
        const rawMax = acc.max[k];
        if (
          typeof rawMin !== 'number' ||
          !Number.isFinite(rawMin) ||
          typeof rawMax !== 'number' ||
          !Number.isFinite(rawMax)
        ) {
          validBounds = false;
          break;
        }
        const nMin = normalizeComponentValue(rawMin, acc.componentType, normalized);
        const nMax = normalizeComponentValue(rawMax, acc.componentType, normalized);
        if (!Number.isFinite(nMin) || !Number.isFinite(nMax)) {
          validBounds = false;
          break;
        }
        localMin[k] = cleanZero(Math.min(nMin, nMax));
        localMax[k] = cleanZero(Math.max(nMin, nMax));
      }

      if (!validBounds) {
        pushWarn(
          'GE_GLB_NONFINITE_BOUNDS',
          `meshes[${mIdx}].primitives[${pIdx}]`,
          `${meshName} primitive[${pIdx}] has non-finite POSITION min/max bounds.`,
        );
        continue;
      }

      primitives.push({
        index: pIdx,
        mode,
        positionAccessor: posAccIdx,
        localMin,
        localMax,
        materialIndex: prim.material ?? null,
        extras: prim.extras ?? null,
      });
    }

    meshes.push({
      index: mIdx,
      name: meshName,
      extras: meshDef?.extras ?? null,
      primitives,
    });
  }

  // Validate node hierarchy and compute world matrices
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

  const visitState = new Uint8Array(rawNodes.length);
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
    } else {
      const translation = n.translation ? [...n.translation] : [0, 0, 0];
      const rotation = n.rotation ? [...n.rotation] : [0, 0, 0, 1];
      const scale = n.scale ? [...n.scale] : [1, 1, 1];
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

    return {
      index: i,
      name: typeof n.name === 'string' && n.name.length > 0 ? n.name : `node_${i}`,
      parentIndex: parentOf[i],
      children: Array.isArray(n.children) ? [...n.children] : [],
      mesh: n.mesh ?? null,
      extras: n.extras ?? null,
      localMatrix,
      worldMatrix: new Float64Array(16),
    };
  });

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
  if (activeScene && Array.isArray(activeScene.nodes)) {
    for (const rootIdx of activeScene.nodes) {
      if (!Number.isInteger(rootIdx) || rootIdx < 0 || rootIdx >= nodes.length) {
        throw new Error(`scene[${defaultSceneIdx}] node index ${rootIdx} out of bounds.`);
      }
      propagateWorld(rootIdx, identMat);
    }
  }
  for (let i = 0; i < nodes.length; i++) {
    if (!worldDone[i] && parentOf[i] === -1) {
      propagateWorld(i, identMat);
    }
  }

  const boxes = [];
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  for (const node of nodes) {
    if (node.mesh === null) continue;
    const mesh = meshes[node.mesh];
    if (!mesh) continue;
    const worldMat4 = Array.from(node.worldMatrix, (v) => cleanZero(v));

    for (const prim of mesh.primitives) {
      const { worldAabbMin, worldAabbMax } = transformAabbByMat4(
        prim.localMin,
        prim.localMax,
        node.worldMatrix,
      );
      const center = [
        cleanZero((worldAabbMin[0] + worldAabbMax[0]) * 0.5),
        cleanZero((worldAabbMin[1] + worldAabbMax[1]) * 0.5),
        cleanZero((worldAabbMin[2] + worldAabbMax[2]) * 0.5),
      ];
      const extents = [
        cleanZero(worldAabbMax[0] - worldAabbMin[0]),
        cleanZero(worldAabbMax[1] - worldAabbMin[1]),
        cleanZero(worldAabbMax[2] - worldAabbMin[2]),
      ];

      if (worldAabbMin[0] < minX) minX = worldAabbMin[0];
      if (worldAabbMin[1] < minY) minY = worldAabbMin[1];
      if (worldAabbMin[2] < minZ) minZ = worldAabbMin[2];
      if (worldAabbMax[0] > maxX) maxX = worldAabbMax[0];
      if (worldAabbMax[1] > maxY) maxY = worldAabbMax[1];
      if (worldAabbMax[2] > maxZ) maxZ = worldAabbMax[2];

      const boxName = mesh.primitives.length > 1 ? `${node.name}#prim${prim.index}` : node.name;
      boxes.push({
        name: boxName,
        nodeName: node.name,
        nodeIndex: node.index,
        meshIndex: mesh.index,
        meshName: mesh.name,
        primitiveIndex: prim.index,
        worldAabbMin,
        worldAabbMax,
        center,
        extents,
        obb: {
          localMin: [...prim.localMin],
          localMax: [...prim.localMax],
          worldMat4,
        },
      });
    }
  }

  const overallAabbMin = boxes.length > 0 ? [minX, minY, minZ] : [0, 0, 0];
  const overallAabbMax = boxes.length > 0 ? [maxX, maxY, maxZ] : [0, 0, 0];

  return {
    asset: json.asset,
    nodes,
    meshes,
    overallAabbMin,
    overallAabbMax,
    boxes,
    diagnostics,
    warnings,
  };
}
