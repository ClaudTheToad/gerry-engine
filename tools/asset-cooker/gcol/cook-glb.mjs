/**
 * 3D GLB static collision extractor, vertex welder, topology/Euler validator,
 * QuickHull builder, and spatial-median auto-splitter.
 */
import {
  GCOL_MAX_COORD_ABS,
  GCOL_MAX_TRIS_PER_SHAPE,
  GCOL_MAX_VERTS_PER_SHAPE,
  GCOL_SHAPE_FLAG_ACOUSTIC,
  GCOL_SHAPE_FLAG_AXIS_ALIGNED,
  GCOL_SHAPE_FLAG_CLOSED,
  GCOL_SHAPE_FLAG_ONE_WAY,
  GCOL_SHAPE_FLAG_PHYS,
  GCOL_SHAPE_FLAG_SENSOR,
  GCOL_SHAPE_FLAG_SMOOTH,
  GCOL_SHAPE_FLAG_START_DISABLED,
  GCOL_SHAPE_FLAG_THIN_SHELL,
  GCOL_SHAPE_FLAG_TOGGLEABLE,
  GcolShapeKind,
  froundClean,
} from './constants.mjs';
import { computeConvexHull3D } from './quickhull.mjs';

const WELD_GRID_SCALE = 10_000; // 0.1 mm integer grid

const NODE_PREFIX_RULES = [
  { prefix: 'COL_BOX_', kind: GcolShapeKind.Box, flags: GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_ACOUSTIC },
  { prefix: 'COL_HULL_', kind: GcolShapeKind.Hull, flags: GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_ACOUSTIC },
  { prefix: 'COL_TRI_', kind: GcolShapeKind.Trimesh, flags: GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_ACOUSTIC },
  { prefix: 'COL_ACU_', kind: GcolShapeKind.Trimesh, flags: GCOL_SHAPE_FLAG_ACOUSTIC },
  { prefix: 'COL_PHYS_', kind: GcolShapeKind.Trimesh, flags: GCOL_SHAPE_FLAG_PHYS },
  { prefix: 'COL_SENS_', kind: GcolShapeKind.Box, flags: GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_SENSOR },
];

function parseExtrasGcol(extras, nodeName) {
  if (!extras || typeof extras !== 'object') return null;
  const raw = extras.gcol;
  if (raw === undefined || raw === null) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Expected JSON object');
      }
      return parsed;
    } catch (err) {
      throw new Error(
        `Invalid extras.gcol JSON string on node '${nodeName}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    return raw;
  }
  throw new Error(`Invalid extras.gcol value on node '${nodeName}': expected object or JSON string.`);
}

function parseKindName(kindStr, nodeName) {
  switch (String(kindStr).toLowerCase()) {
    case 'box':
      return GcolShapeKind.Box;
    case 'hull':
      return GcolShapeKind.Hull;
    case 'tri':
    case 'trimesh':
      return GcolShapeKind.Trimesh;
    default:
      throw new Error(
        `Unknown collision shape kind '${kindStr}' on node '${nodeName}' (expected box, hull, or tri).`,
      );
  }
}

function parseFlagsList(flagsArr, nodeName) {
  if (!Array.isArray(flagsArr)) {
    throw new Error(`extras.gcol.flags on node '${nodeName}' must be an array of strings.`);
  }
  let mask = 0;
  for (const rawFlag of flagsArr) {
    switch (String(rawFlag).toLowerCase()) {
      case 'phys':
        mask |= GCOL_SHAPE_FLAG_PHYS;
        break;
      case 'acoustic':
        mask |= GCOL_SHAPE_FLAG_ACOUSTIC;
        break;
      case 'sensor':
        mask |= GCOL_SHAPE_FLAG_SENSOR | GCOL_SHAPE_FLAG_PHYS;
        break;
      case 'toggle':
      case 'toggleable':
        mask |= GCOL_SHAPE_FLAG_TOGGLEABLE;
        break;
      case 'start_disabled':
        mask |= GCOL_SHAPE_FLAG_START_DISABLED | GCOL_SHAPE_FLAG_TOGGLEABLE;
        break;
      case 'smooth':
        mask |= GCOL_SHAPE_FLAG_SMOOTH;
        break;
      case 'thin':
      case 'thin_shell':
        mask |= GCOL_SHAPE_FLAG_THIN_SHELL;
        break;
      case 'oneway':
      case 'one_way':
        mask |= GCOL_SHAPE_FLAG_ONE_WAY;
        break;
      default:
        throw new Error(`Unknown GCOL flag '${rawFlag}' on node '${nodeName}'.`);
    }
  }
  return mask;
}

function transformPointMat4(m, x, y, z) {
  return [
    m[0] * x + m[4] * y + m[8] * z + m[12],
    m[1] * x + m[5] * y + m[9] * z + m[13],
    m[2] * x + m[6] * y + m[10] * z + m[14],
  ];
}

function upper3x3Det(m) {
  return (
    m[0] * (m[5] * m[10] - m[6] * m[9]) -
    m[4] * (m[1] * m[10] - m[2] * m[9]) +
    m[8] * (m[1] * m[6] - m[2] * m[5])
  );
}

function assertCoordRange(pt, nodeName) {
  for (let a = 0; a < 3; a++) {
    if (!Number.isFinite(pt[a]) || Math.abs(pt[a]) > GCOL_MAX_COORD_ABS) {
      throw new Error(
        `Coordinate out of bounds (${pt[a]}) on node '${nodeName}'; must be finite and |c| <= ${GCOL_MAX_COORD_ABS}.`,
      );
    }
  }
}

function rotMatrixToQuatF64(u0, u1, u2) {
  // Columns u0, u1, u2 form orthonormal right-handed 3x3 rotation matrix R
  const r00 = u0[0], r10 = u0[1], r20 = u0[2];
  const r01 = u1[0], r11 = u1[1], r21 = u1[2];
  const r02 = u2[0], r12 = u2[1], r22 = u2[2];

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

  const len = Math.hypot(qx, qy, qz, qw) || 1;
  qx /= len;
  qy /= len;
  qz /= len;
  qw /= len;

  // Canonical sign: qw >= 0 (or first non-zero component positive) for determinism
  if (qw < -1e-7 || (Math.abs(qw) <= 1e-7 && (qx < -1e-7 || (Math.abs(qx) <= 1e-7 && (qy < -1e-7 || (Math.abs(qy) <= 1e-7 && qz < 0)))))) {
    qx = -qx;
    qy = -qy;
    qz = -qz;
    qw = -qw;
  }
  return [qx, qy, qz, qw];
}

function bakeBoxFromPrimitives(primitives, worldMatrix, nodeName, warnings) {
  let lMinX = Infinity, lMinY = Infinity, lMinZ = Infinity;
  let lMaxX = -Infinity, lMaxY = -Infinity, lMaxZ = -Infinity;
  let vertCount = 0;

  for (const prim of primitives) {
    const pos = prim.positions;
    for (let i = 0; i < prim.vertexCount; i++) {
      const x = pos[i * 3];
      const y = pos[i * 3 + 1];
      const z = pos[i * 3 + 2];
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        throw new Error(`Non-finite vertex in COL_BOX '${nodeName}'.`);
      }
      if (x < lMinX) lMinX = x;
      if (y < lMinY) lMinY = y;
      if (z < lMinZ) lMinZ = z;
      if (x > lMaxX) lMaxX = x;
      if (y > lMaxY) lMaxY = y;
      if (z > lMaxZ) lMaxZ = z;
      vertCount++;
    }
  }
  if (vertCount === 0) {
    throw new Error(`COL_BOX '${nodeName}' has no vertices.`);
  }

  const lcx = (lMinX + lMaxX) * 0.5;
  const lcy = (lMinY + lMaxY) * 0.5;
  const lcz = (lMinZ + lMaxZ) * 0.5;
  const lhx = (lMaxX - lMinX) * 0.5;
  const lhy = (lMaxY - lMinY) * 0.5;
  const lhz = (lMaxZ - lMinZ) * 0.5;
  if (lhx < 1e-5 || lhy < 1e-5 || lhz < 1e-5) {
    throw new Error(
      `Degenerate COL_BOX '${nodeName}': local half-extents [${lhx}, ${lhy}, ${lhz}] contain zero-thickness axis.`,
    );
  }

  const m = worldMatrix;
  const c0 = [m[0], m[1], m[2]];
  const c1 = [m[4], m[5], m[6]];
  const c2 = [m[8], m[9], m[10]];
  const sx = Math.hypot(c0[0], c0[1], c0[2]);
  const sy = Math.hypot(c1[0], c1[1], c1[2]);
  const sz = Math.hypot(c2[0], c2[1], c2[2]);
  if (sx < 1e-6 || sy < 1e-6 || sz < 1e-6) {
    throw new Error(`Degenerate zero-scale transform on COL_BOX '${nodeName}'.`);
  }

  const u0 = [c0[0] / sx, c0[1] / sx, c0[2] / sx];
  const u1 = [c1[0] / sy, c1[1] / sy, c1[2] / sy];
  let u2 = [c2[0] / sz, c2[1] / sz, c2[2] / sz];

  const d01 = u0[0] * u1[0] + u0[1] * u1[1] + u0[2] * u1[2];
  const d12 = u1[0] * u2[0] + u1[1] * u2[1] + u1[2] * u2[2];
  const d02 = u0[0] * u2[0] + u0[1] * u2[1] + u0[2] * u2[2];
  if (Math.abs(d01) > 1e-4 || Math.abs(d12) > 1e-4 || Math.abs(d02) > 1e-4) {
    throw new Error(
      `Non-orthogonal sheared transform rejected on COL_BOX '${nodeName}' (dots=[${d01.toFixed(5)}, ${d12.toFixed(5)}, ${d02.toFixed(5)}]). Apply transforms or use COL_HULL_/COL_TRI_.`,
    );
  }

  if (upper3x3Det(m) < 0) {
    // Flip u2 to restore right-handed rotation matrix (OBB is reflection-invariant)
    u2 = [
      u0[1] * u1[2] - u0[2] * u1[1],
      u0[2] * u1[0] - u0[0] * u1[2],
      u0[0] * u1[1] - u0[1] * u1[0],
    ];
  }

  const center = transformPointMat4(m, lcx, lcy, lcz);
  assertCoordRange(center, nodeName);

  const hx = lhx * sx;
  const hy = lhy * sy;
  const hz = lhz * sz;
  const halfExtents = [hx, hy, hz];

  let quat = rotMatrixToQuatF64(u0, u1, u2);
  let axisAligned = false;
  if (Math.abs(quat[3]) >= 1 - 1e-6) {
    quat = [0, 0, 0, 1];
    axisAligned = true;
  }

  // Tight world AABB of the OBB: sum_j |R[i, j]| * half[j]
  const ex = Math.abs(u0[0]) * hx + Math.abs(u1[0]) * hy + Math.abs(u2[0]) * hz;
  const ey = Math.abs(u0[1]) * hx + Math.abs(u1[1]) * hy + Math.abs(u2[1]) * hz;
  const ez = Math.abs(u0[2]) * hx + Math.abs(u1[2]) * hy + Math.abs(u2[2]) * hz;
  const aabbMin = [center[0] - ex, center[1] - ey, center[2] - ez];
  const aabbMax = [center[0] + ex, center[1] + ey, center[2] + ez];
  assertCoordRange(aabbMin, nodeName);
  assertCoordRange(aabbMax, nodeName);

  const minThickness = 2 * Math.min(hx, hy, hz);
  if (minThickness < 0.3) {
    warnings.push(
      `COL_BOX '${nodeName}' min thickness ${(minThickness * 1000).toFixed(1)} mm < 300 mm; flagged THIN_SHELL.`,
    );
  }

  return {
    center: center.map(froundClean),
    halfExtents: halfExtents.map(froundClean),
    quatXyzw: quat.map(froundClean),
    angleRad: 0,
    axisAligned,
    isThinShell: minThickness < 0.3,
    aabbMin: aabbMin.map(froundClean),
    aabbMax: aabbMax.map(froundClean),
  };
}

function weldAndFilterMesh(primitives, worldMatrix, nodeName, warnings) {
  const flipWinding = upper3x3Det(worldMatrix) < 0;
  const weldMap = new Map();
  const weldedVerts = [];
  const rawTris = [];

  for (const prim of primitives) {
    const localToWelded = new Uint32Array(prim.vertexCount);
    const pos = prim.positions;
    for (let i = 0; i < prim.vertexCount; i++) {
      const wp = transformPointMat4(worldMatrix, pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
      assertCoordRange(wp, nodeName);
      const ix = Math.round(wp[0] * WELD_GRID_SCALE) || 0;
      const iy = Math.round(wp[1] * WELD_GRID_SCALE) || 0;
      const iz = Math.round(wp[2] * WELD_GRID_SCALE) || 0;
      const key = `${ix},${iy},${iz}`;
      let wIdx = weldMap.get(key);
      if (wIdx === undefined) {
        wIdx = weldedVerts.length;
        weldMap.set(key, wIdx);
        weldedVerts.push(wp);
      }
      localToWelded[i] = wIdx;
    }

    const idx = prim.indices;
    for (let t = 0; t < idx.length; t += 3) {
      const a = localToWelded[idx[t]];
      const b = localToWelded[idx[t + (flipWinding ? 2 : 1)]];
      const c = localToWelded[idx[t + (flipWinding ? 1 : 2)]];
      rawTris.push([a, b, c]);
    }
  }

  if (rawTris.length === 0) {
    throw new Error(`Collision mesh '${nodeName}' has 0 triangles.`);
  }

  const seenTris = new Set();
  const validTris = [];
  let removedCount = 0;
  let sliverCount = 0;
  let shortEdgeCount = 0;

  for (let i = 0; i < rawTris.length; i++) {
    const [a, b, c] = rawTris[i];
    if (a === b || b === c || c === a) {
      removedCount++;
      continue;
    }
    const pa = weldedVerts[a];
    const pb = weldedVerts[b];
    const pc = weldedVerts[c];

    const e1x = pb[0] - pa[0], e1y = pb[1] - pa[1], e1z = pb[2] - pa[2];
    const e2x = pc[0] - pa[0], e2y = pc[1] - pa[1], e2z = pc[2] - pa[2];
    const e3x = pc[0] - pb[0], e3y = pc[1] - pb[1], e3z = pc[2] - pb[2];

    const cx = e1y * e2z - e1z * e2y;
    const cy = e1z * e2x - e1x * e2z;
    const cz = e1x * e2y - e1y * e2x;
    const crossLen = Math.hypot(cx, cy, cz);
    const area = 0.5 * crossLen;
    if (area < 1e-8) {
      removedCount++;
      continue;
    }

    // Unordered duplicate check
    let s0 = a, s1 = b, s2 = c;
    if (s0 > s1) { const tmp = s0; s0 = s1; s1 = tmp; }
    if (s1 > s2) { const tmp = s1; s1 = s2; s2 = tmp; }
    if (s0 > s1) { const tmp = s0; s0 = s1; s1 = tmp; }
    const triKey = `${s0},${s1},${s2}`;
    if (seenTris.has(triKey)) {
      removedCount++;
      continue;
    }
    seenTris.add(triKey);

    // Check short edges (< 1 cm) & sliver triangles (aspect > 1e4)
    const l1 = Math.hypot(e1x, e1y, e1z);
    const l2 = Math.hypot(e2x, e2y, e2z);
    const l3 = Math.hypot(e3x, e3y, e3z);
    const minEdge = Math.min(l1, l2, l3);
    const maxEdge = Math.max(l1, l2, l3);
    const height = crossLen / maxEdge;
    if (minEdge < 0.01) shortEdgeCount++;
    if (height > 0 && maxEdge / height > 1e4) sliverCount++;

    validTris.push([a, b, c]);
  }

  const removalRatio = removedCount / rawTris.length;
  if (removalRatio > 0.01) {
    throw new Error(
      `Collision mesh '${nodeName}' removed ${removedCount}/${rawTris.length} (${(removalRatio * 100).toFixed(2)}% > 1%) degenerate/duplicate triangles.`,
    );
  }
  if (validTris.length === 0) {
    throw new Error(`Collision mesh '${nodeName}' has 0 valid triangles after filtering.`);
  }
  if (shortEdgeCount > 0) {
    warnings.push(
      `Mesh '${nodeName}' contains ${shortEdgeCount} edge(s) < 1 cm (possible solver instability).`,
    );
  }
  if (sliverCount > 0) {
    warnings.push(
      `Mesh '${nodeName}' contains ${sliverCount} sliver triangle(s) (aspect > 1e4).`,
    );
  }

  // Compact to actually referenced welded vertices in deterministic first-use order
  const remap = new Int32Array(weldedVerts.length).fill(-1);
  const compactVerts = [];
  const compactTris = [];
  for (const [a, b, c] of validTris) {
    const tri = [a, b, c];
    for (let k = 0; k < 3; k++) {
      const v = tri[k];
      let dst = remap[v];
      if (dst === -1) {
        dst = compactVerts.length;
        remap[v] = dst;
        compactVerts.push(weldedVerts[v]);
      }
      tri[k] = dst;
    }
    compactTris.push(tri);
  }

  return { vertices: compactVerts, triangles: compactTris };
}

function analyzeTopology(vertices, triangles, nodeName, warnings) {
  const directedEdges = new Set();
  const undirectedCounts = new Map();

  for (let i = 0; i < triangles.length; i++) {
    const [a, b, c] = triangles[i];
    const halfEdges = [
      [a, b],
      [b, c],
      [c, a],
    ];
    for (const [u, v] of halfEdges) {
      const dirKey = `${u}:${v}`;
      if (directedEdges.has(dirKey)) {
        throw new Error(
          `Non-manifold / inconsistent winding edge (${u} -> ${v}) on mesh '${nodeName}'.`,
        );
      }
      directedEdges.add(dirKey);

      const undirKey = u < v ? `${u}:${v}` : `${v}:${u}`;
      const count = (undirectedCounts.get(undirKey) ?? 0) + 1;
      if (count > 2) {
        throw new Error(
          `Non-manifold edge (${undirKey}) shared by > 2 triangles on mesh '${nodeName}'.`,
        );
      }
      undirectedCounts.set(undirKey, count);
    }
  }

  let boundaryEdges = 0;
  for (const count of undirectedCounts.values()) {
    if (count === 1) boundaryEdges++;
  }

  const V = vertices.length;
  const E = undirectedCounts.size;
  const F = triangles.length;
  const euler = V - E + F;
  // Watertight orientable manifold: no boundary edges, no non-manifold edges, 2 - euler is even >= 0
  // (or sum of components: 2*C - 2*sum(g_c) is always even!)
  const isClosed =
    F >= 4 &&
    boundaryEdges === 0 &&
    euler % 2 === 0 &&
    euler <= 2 * F; // sanity check

  if (boundaryEdges > 0) {
    warnings.push(
      `Mesh '${nodeName}' has ${boundaryEdges} open boundary edge(s) (not watertight; check for cracks/T-junctions).`,
    );
  }

  return { V, E, F, euler, boundaryEdges, isClosed };
}

function computeVertsAabb(vertices) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const p of vertices) {
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[2] < minZ) minZ = p[2];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
    if (p[2] > maxZ) maxZ = p[2];
  }
  return {
    aabbMin: [froundClean(minX), froundClean(minY), froundClean(minZ)],
    aabbMax: [froundClean(maxX), froundClean(maxY), froundClean(maxZ)],
  };
}

function splitTrimeshRecursive(vertices, triangles, outChunks) {
  // Compact chunk vertices
  const remap = new Int32Array(vertices.length).fill(-1);
  const subVerts = [];
  const subTris = [];
  for (const [a, b, c] of triangles) {
    const tri = [a, b, c];
    for (let k = 0; k < 3; k++) {
      let dst = remap[tri[k]];
      if (dst === -1) {
        dst = subVerts.length;
        remap[tri[k]] = dst;
        subVerts.push(vertices[tri[k]]);
      }
      tri[k] = dst;
    }
    subTris.push(tri);
  }

  if (subTris.length <= GCOL_MAX_TRIS_PER_SHAPE && subVerts.length <= GCOL_MAX_VERTS_PER_SHAPE) {
    outChunks.push({ vertices: subVerts, triangles: subTris });
    return;
  }

  // Compute centroid bounds to split along longest spatial axis
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  const centroids = new Array(subTris.length);
  for (let i = 0; i < subTris.length; i++) {
    const [a, b, c] = subTris[i];
    const cx = (subVerts[a][0] + subVerts[b][0] + subVerts[c][0]) / 3;
    const cy = (subVerts[a][1] + subVerts[b][1] + subVerts[c][1]) / 3;
    const cz = (subVerts[a][2] + subVerts[b][2] + subVerts[c][2]) / 3;
    centroids[i] = [cx, cy, cz];
    if (cx < minX) minX = cx;
    if (cy < minY) minY = cy;
    if (cz < minZ) minZ = cz;
    if (cx > maxX) maxX = cx;
    if (cy > maxY) maxY = cy;
    if (cz > maxZ) maxZ = cz;
  }

  const dx = maxX - minX, dy = maxY - minY, dz = maxZ - minZ;
  const axis = dx >= dy && dx >= dz ? 0 : dy >= dz ? 1 : 2;

  // Sort triangle indices by centroid along longest axis (deterministic median split)
  const order = new Array(subTris.length);
  for (let i = 0; i < subTris.length; i++) order[i] = i;
  order.sort((ia, ib) => {
    const diff = centroids[ia][axis] - centroids[ib][axis];
    return diff !== 0 ? diff : ia - ib;
  });

  const mid = Math.floor(order.length / 2);
  const leftTris = new Array(mid);
  const rightTris = new Array(order.length - mid);
  for (let i = 0; i < mid; i++) leftTris[i] = subTris[order[i]];
  for (let i = mid; i < order.length; i++) rightTris[i - mid] = subTris[order[i]];

  splitTrimeshRecursive(subVerts, leftTris, outChunks);
  splitTrimeshRecursive(subVerts, rightTris, outChunks);
}

/**
 * Extracts GCOL shapes from a parsed 3D GLB document.
 *
 * @param {object} glb Parsed GLB from `read-glb.mjs`
 * @param {Map<string, object>} materialTable Loaded material presets
 */
export function extractCollisionShapesFromGlb(glb, materialTable) {
  const shapes = [];
  const warnings = [...(glb.warnings ?? [])];

  for (const node of glb.nodes) {
    if (node.mesh === null) continue;
    const mesh = glb.meshes[node.mesh];
    if (!mesh || mesh.primitives.length === 0) continue;

    const extrasGcol = parseExtrasGcol(node.extras, node.name);
    const prefixRule = NODE_PREFIX_RULES.find((r) => node.name.startsWith(r.prefix)) ?? null;
    const firstGcolMat = mesh.primitives.find(
      (p) => typeof p.materialName === 'string' && p.materialName.startsWith('GCOL_'),
    );

    if (!extrasGcol && !prefixRule && !firstGcolMat) {
      continue; // Visual-only node in mixed GLB
    }

    let kind = prefixRule ? prefixRule.kind : GcolShapeKind.Trimesh;
    let flags = prefixRule ? prefixRule.flags : GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_ACOUSTIC;
    let materialName = 'default';
    let groupName = '';
    let thicknessOverrideMm = 0;

    if (firstGcolMat) {
      materialName = firstGcolMat.materialName.slice('GCOL_'.length);
    }

    if (extrasGcol) {
      if (extrasGcol.kind !== undefined) {
        kind = parseKindName(extrasGcol.kind, node.name);
      }
      if (extrasGcol.material !== undefined) {
        materialName = String(extrasGcol.material);
      }
      if (extrasGcol.flags !== undefined) {
        flags = parseFlagsList(extrasGcol.flags, node.name);
      }
      if (extrasGcol.group !== undefined && extrasGcol.group !== null && extrasGcol.group !== '') {
        groupName = String(extrasGcol.group);
        flags |= GCOL_SHAPE_FLAG_TOGGLEABLE;
      }
      if (extrasGcol.thickness_mm !== undefined) {
        const tm = Number(extrasGcol.thickness_mm);
        if (!Number.isInteger(tm) || tm < 0 || tm > 65535) {
          throw new Error(
            `Invalid extras.gcol.thickness_mm (${extrasGcol.thickness_mm}) on node '${node.name}'.`,
          );
        }
        thicknessOverrideMm = tm;
      }
    }

    if (!materialTable.has(materialName)) {
      throw new Error(
        `Unknown collision material '${materialName}' referenced by node '${node.name}'.`,
      );
    }

    if (kind === GcolShapeKind.Box) {
      const box = bakeBoxFromPrimitives(mesh.primitives, node.worldMatrix, node.name, warnings);
      let boxFlags = flags | GCOL_SHAPE_FLAG_CLOSED;
      if (box.axisAligned) boxFlags |= GCOL_SHAPE_FLAG_AXIS_ALIGNED;
      if ((boxFlags & GCOL_SHAPE_FLAG_PHYS) !== 0 && box.isThinShell) {
        boxFlags |= GCOL_SHAPE_FLAG_THIN_SHELL;
      }
      shapes.push({
        name: node.name,
        kind: GcolShapeKind.Box,
        materialName,
        flags: boxFlags,
        groupName,
        thicknessOverrideMm,
        aabbMin: box.aabbMin,
        aabbMax: box.aabbMax,
        vertices: [],
        indices: [],
        box: {
          center: box.center,
          halfExtents: box.halfExtents,
          quatXyzw: box.quatXyzw,
          angleRad: 0,
        },
        triCount: 0,
      });
      continue;
    }

    const { vertices, triangles } = weldAndFilterMesh(
      mesh.primitives,
      node.worldMatrix,
      node.name,
      warnings,
    );
    const topo = analyzeTopology(vertices, triangles, node.name, warnings);

    if (kind === GcolShapeKind.Hull) {
      const hull = computeConvexHull3D(vertices, node.name);
      const { aabbMin, aabbMax } = computeVertsAabb(hull.vertices);
      const minExtent = Math.min(
        aabbMax[0] - aabbMin[0],
        aabbMax[1] - aabbMin[1],
        aabbMax[2] - aabbMin[2],
      );
      let hullFlags = flags | GCOL_SHAPE_FLAG_CLOSED;
      if ((hullFlags & GCOL_SHAPE_FLAG_PHYS) !== 0 && minExtent < 0.3) {
        hullFlags |= GCOL_SHAPE_FLAG_THIN_SHELL;
        warnings.push(
          `COL_HULL '${node.name}' min AABB extent ${(minExtent * 1000).toFixed(1)} mm < 300 mm; flagged THIN_SHELL.`,
        );
      }
      const flatVerts = new Float32Array(hull.vertices.length * 3);
      for (let i = 0; i < hull.vertices.length; i++) {
        flatVerts[i * 3] = froundClean(hull.vertices[i][0]);
        flatVerts[i * 3 + 1] = froundClean(hull.vertices[i][1]);
        flatVerts[i * 3 + 2] = froundClean(hull.vertices[i][2]);
      }
      shapes.push({
        name: node.name,
        kind: GcolShapeKind.Hull,
        materialName,
        flags: hullFlags,
        groupName,
        thicknessOverrideMm,
        aabbMin,
        aabbMax,
        vertices: flatVerts,
        indices: hull.indices,
        box: null,
        triCount: hull.indices.length / 3,
      });
      continue;
    }

    // TRIMESH
    let triFlags = flags;
    if (topo.isClosed) {
      triFlags |= GCOL_SHAPE_FLAG_CLOSED;
    }
    if ((triFlags & GCOL_SHAPE_FLAG_ACOUSTIC) !== 0 && !topo.isClosed && thicknessOverrideMm === 0) {
      throw new Error(
        `E_OPEN_ACOUSTIC_NO_THICKNESS: Acoustic trimesh '${node.name}' is not closed (${topo.boundaryEdges} boundary edge(s)) and has no thickness_mm override.`,
      );
    }

    const meshAabb = computeVertsAabb(vertices);
    const minExtent = Math.min(
      meshAabb.aabbMax[0] - meshAabb.aabbMin[0],
      meshAabb.aabbMax[1] - meshAabb.aabbMin[1],
      meshAabb.aabbMax[2] - meshAabb.aabbMin[2],
    );
    if ((triFlags & GCOL_SHAPE_FLAG_PHYS) !== 0 && (!topo.isClosed || minExtent < 0.3)) {
      triFlags |= GCOL_SHAPE_FLAG_THIN_SHELL;
      warnings.push(
        `COL_TRI '${node.name}' is ${!topo.isClosed ? 'open shell' : 'thin (<0.3m)'}; flagged THIN_SHELL.`,
      );
    }

    const splitChunks = [];
    splitTrimeshRecursive(vertices, triangles, splitChunks);
    if (splitChunks.length > 1) {
      warnings.push(
        `Auto-split oversized trimesh '${node.name}' (${triangles.length} tris, ${vertices.length} verts) into ${splitChunks.length} parts.`,
      );
    }

    for (let partIdx = 0; partIdx < splitChunks.length; partIdx++) {
      const chunk = splitChunks[partIdx];
      const partName = splitChunks.length === 1 ? node.name : `${node.name}#part${partIdx}`;
      const { aabbMin, aabbMax } = computeVertsAabb(chunk.vertices);
      const flatVerts = new Float32Array(chunk.vertices.length * 3);
      for (let i = 0; i < chunk.vertices.length; i++) {
        flatVerts[i * 3] = froundClean(chunk.vertices[i][0]);
        flatVerts[i * 3 + 1] = froundClean(chunk.vertices[i][1]);
        flatVerts[i * 3 + 2] = froundClean(chunk.vertices[i][2]);
      }
      const flatIndices = new Uint16Array(chunk.triangles.length * 3);
      for (let i = 0; i < chunk.triangles.length; i++) {
        flatIndices[i * 3] = chunk.triangles[i][0];
        flatIndices[i * 3 + 1] = chunk.triangles[i][1];
        flatIndices[i * 3 + 2] = chunk.triangles[i][2];
      }
      shapes.push({
        name: partName,
        kind: GcolShapeKind.Trimesh,
        materialName,
        flags: triFlags,
        groupName,
        thicknessOverrideMm,
        aabbMin,
        aabbMax,
        vertices: flatVerts,
        indices: flatIndices,
        box: null,
        triCount: chunk.triangles.length,
      });
    }
  }

  if (shapes.length === 0) {
    throw new Error(
      'No collision shapes found in GLB. Prefix collision nodes with COL_BOX_/COL_HULL_/COL_TRI_/COL_ACU_/COL_PHYS_/COL_SENS_, attach extras.gcol, or assign GCOL_<material>.',
    );
  }

  return { shapes, warnings };
}
