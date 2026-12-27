/**
 * Deterministic 3D QuickHull in IEEE-754 float64 for GCOL `HULL` shapes (`<= 64` vertices).
 *
 * Guarantees:
 * - Zero RNG, insertion-order / lowest-index tie-breaking
 * - Outward CCW triangle winding verified against an interior point
 * - Convexity verification (all hull vertices behind all face planes within `1e-5`)
 * - Concave input rejection (rejects authored meshes with interior vertices `> 5 mm` inside hull)
 * - `<= 64` vertex cap enforcement (`GCOL_MAX_HULL_VERTS`)
 */
import { GCOL_MAX_HULL_VERTS } from './constants.mjs';

function sub3(a, b) {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function dot3(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross3(a, b) {
  return [
    a[1] * b[2] - a[2] * b[1],
    a[2] * b[0] - a[0] * b[2],
    a[0] * b[1] - a[1] * b[0],
  ];
}

function distPointToLineSq(p, a, b) {
  const ab = sub3(b, a);
  const ap = sub3(p, a);
  const c = cross3(ab, ap);
  const abLenSq = dot3(ab, ab);
  return abLenSq > 0 ? dot3(c, c) / abLenSq : dot3(ap, ap);
}

function signedTetraVolume6(a, b, c, d) {
  const ab = sub3(b, a);
  const ac = sub3(c, a);
  const ad = sub3(d, a);
  return dot3(cross3(ab, ac), ad);
}

function makePlane(pts, i0, i1, i2) {
  const a = pts[i0];
  const b = pts[i1];
  const c = pts[i2];
  const n = cross3(sub3(b, a), sub3(c, a));
  const len = Math.hypot(n[0], n[1], n[2]);
  if (len <= 1e-12) {
    return null;
  }
  const invLen = 1 / len;
  const normal = [n[0] * invLen, n[1] * invLen, n[2] * invLen];
  const d = dot3(normal, a);
  return { normal, d };
}

function setNeighborSlot(face, u, v, newNeighbor) {
  const [a, b, c] = face.verts;
  // Neighbor slot k is opposite verts[k]:
  // slot 0: edge b->c, slot 1: edge c->a, slot 2: edge a->b
  if (b === u && c === v) {
    face.neighbors[0] = newNeighbor;
  } else if (c === u && a === v) {
    face.neighbors[1] = newNeighbor;
  } else if (a === u && b === v) {
    face.neighbors[2] = newNeighbor;
  } else {
    throw new Error(`QuickHull internal topology mismatch on edge (${u} -> ${v}).`);
  }
}

function createFace(pts, i0, i1, i2, interior) {
  let verts = [i0, i1, i2];
  let plane = makePlane(pts, verts[0], verts[1], verts[2]);
  if (!plane) {
    return null;
  }
  if (dot3(plane.normal, interior) - plane.d > 0) {
    verts = [i0, i2, i1];
    plane = {
      normal: [-plane.normal[0], -plane.normal[1], -plane.normal[2]],
      d: -plane.d,
    };
  }
  return {
    verts,
    neighbors: [-1, -1, -1],
    normal: plane.normal,
    d: plane.d,
    outside: [],
    alive: true,
  };
}

/**
 * Computes a deterministic 3D convex hull from welded points `[x, y, z][]`.
 *
 * @param {number[][]} points
 * @param {string} nodeName
 * @returns {{ vertices: number[][], indices: Uint16Array }}
 */
export function computeConvexHull3D(points, nodeName) {
  if (points.length < 4) {
    throw new Error(
      `COL_HULL '${nodeName}' has only ${points.length} unique welded vertices (minimum 4 required).`,
    );
  }

  // Compute scale-aware epsilon
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[2] < minZ) minZ = p[2];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
    if (p[2] > maxZ) maxZ = p[2];
  }
  const extent = Math.max(1e-6, maxX - minX, maxY - minY, maxZ - minZ);
  const eps = 1e-6 * extent;

  // Step 1: Find 6 extreme indices
  let iMinX = 0, iMaxX = 0, iMinY = 0, iMaxY = 0, iMinZ = 0, iMaxZ = 0;
  for (let i = 1; i < points.length; i++) {
    if (points[i][0] < points[iMinX][0]) iMinX = i;
    if (points[i][0] > points[iMaxX][0]) iMaxX = i;
    if (points[i][1] < points[iMinY][1]) iMinY = i;
    if (points[i][1] > points[iMaxY][1]) iMaxY = i;
    if (points[i][2] < points[iMinZ][2]) iMinZ = i;
    if (points[i][2] > points[iMaxZ][2]) iMaxZ = i;
  }
  const extremes = [iMinX, iMaxX, iMinY, iMaxY, iMinZ, iMaxZ];

  // Furthest pair among extremes
  let p0 = extremes[0];
  let p1 = extremes[1];
  let maxDistSq = -1;
  for (let a = 0; a < extremes.length; a++) {
    for (let b = a + 1; b < extremes.length; b++) {
      const ia = extremes[a];
      const ib = extremes[b];
      const d = sub3(points[ia], points[ib]);
      const dSq = dot3(d, d);
      if (dSq > maxDistSq) {
        maxDistSq = dSq;
        p0 = ia;
        p1 = ib;
      }
    }
  }
  if (maxDistSq <= 1e-12) {
    throw new Error(`Degenerate COL_HULL '${nodeName}': all vertices are coincident.`);
  }

  // Furthest point from line p0-p1
  let p2 = -1;
  let maxLineDistSq = 1e-12 * extent * extent;
  for (let i = 0; i < points.length; i++) {
    if (i === p0 || i === p1) continue;
    const dSq = distPointToLineSq(points[i], points[p0], points[p1]);
    if (dSq > maxLineDistSq) {
      maxLineDistSq = dSq;
      p2 = i;
    }
  }
  if (p2 === -1) {
    throw new Error(`Degenerate COL_HULL '${nodeName}': vertices are collinear.`);
  }

  // Furthest point from plane (p0, p1, p2)
  let p3 = -1;
  let maxVol = 1e-10 * extent * extent * extent;
  for (let i = 0; i < points.length; i++) {
    if (i === p0 || i === p1 || i === p2) continue;
    const vol = Math.abs(signedTetraVolume6(points[p0], points[p1], points[p2], points[i]));
    if (vol > maxVol) {
      maxVol = vol;
      p3 = i;
    }
  }
  if (p3 === -1) {
    throw new Error(`Degenerate COL_HULL '${nodeName}': vertices are coplanar (zero volume).`);
  }

  // Interior reference point strictly inside the initial tetrahedron (and every later hull)
  const interior = [
    (points[p0][0] + points[p1][0] + points[p2][0] + points[p3][0]) * 0.25,
    (points[p0][1] + points[p1][1] + points[p2][1] + points[p3][1]) * 0.25,
    (points[p0][2] + points[p1][2] + points[p2][2] + points[p3][2]) * 0.25,
  ];

  // Initial 4 faces
  const faces = [
    createFace(points, p0, p1, p2, interior),
    createFace(points, p0, p1, p3, interior),
    createFace(points, p1, p2, p3, interior),
    createFace(points, p2, p0, p3, interior),
  ];
  if (faces.some((f) => f === null)) {
    throw new Error(`Degenerate COL_HULL '${nodeName}': initial tetrahedron failed.`);
  }

  // Wire initial tetrahedron adjacencies by matching reversed half-edges
  const edgeToFace = new Map();
  for (let fIdx = 0; fIdx < faces.length; fIdx++) {
    const v = faces[fIdx].verts;
    const edges = [
      [v[1], v[2], 0],
      [v[2], v[0], 1],
      [v[0], v[1], 2],
    ];
    for (const [u, w, slot] of edges) {
      const oppKey = `${w}:${u}`;
      if (edgeToFace.has(oppKey)) {
        const [otherF, otherSlot] = edgeToFace.get(oppKey);
        faces[fIdx].neighbors[slot] = otherF;
        faces[otherF].neighbors[otherSlot] = fIdx;
      } else {
        edgeToFace.set(`${u}:${w}`, [fIdx, slot]);
      }
    }
  }

  // Assign remaining points to face with greatest positive distance
  const tetVerts = new Set([p0, p1, p2, p3]);
  for (let i = 0; i < points.length; i++) {
    if (tetVerts.has(i)) continue;
    let bestF = -1;
    let bestDist = eps;
    for (let fIdx = 0; fIdx < faces.length; fIdx++) {
      const f = faces[fIdx];
      const dist = dot3(f.normal, points[i]) - f.d;
      if (dist > bestDist) {
        bestDist = dist;
        bestF = fIdx;
      }
    }
    if (bestF !== -1) {
      faces[bestF].outside.push(i);
    }
  }

  // Main QuickHull expansion loop
  while (true) {
    let seedFaceIdx = -1;
    for (let fIdx = 0; fIdx < faces.length; fIdx++) {
      if (faces[fIdx].alive && faces[fIdx].outside.length > 0) {
        seedFaceIdx = fIdx;
        break;
      }
    }
    if (seedFaceIdx === -1) break;

    // Pick furthest point on seedFace (tie-break by smallest vertex index)
    const seedFace = faces[seedFaceIdx];
    let apex = seedFace.outside[0];
    let maxApexDist = -Infinity;
    for (const ptIdx of seedFace.outside) {
      const dist = dot3(seedFace.normal, points[ptIdx]) - seedFace.d;
      if (dist > maxApexDist + 1e-12 || (Math.abs(dist - maxApexDist) <= 1e-12 && ptIdx < apex)) {
        maxApexDist = dist;
        apex = ptIdx;
      }
    }

    // Collect all visible faces connected to seedFace
    const visibleSet = new Set([seedFaceIdx]);
    const stack = [seedFaceIdx];
    while (stack.length > 0) {
      const curIdx = stack.pop();
      const cur = faces[curIdx];
      for (let s = 0; s < 3; s++) {
        const nbIdx = cur.neighbors[s];
        if (nbIdx === -1 || visibleSet.has(nbIdx) || !faces[nbIdx].alive) continue;
        const nb = faces[nbIdx];
        if (dot3(nb.normal, points[apex]) - nb.d > eps) {
          visibleSet.add(nbIdx);
          stack.push(nbIdx);
        }
      }
    }

    // Extract horizon boundary edges and ensure simple single-cycle topology
    const buildHorizon = () => {
      const edges = [];
      for (const fIdx of visibleSet) {
        const f = faces[fIdx];
        const v = f.verts;
        const pairs = [
          [v[1], v[2], 0],
          [v[2], v[0], 1],
          [v[0], v[1], 2],
        ];
        for (const [u, w, slot] of pairs) {
          const nbIdx = f.neighbors[slot];
          if (!visibleSet.has(nbIdx)) {
            edges.push({ u, v: w, oppFace: nbIdx });
          }
        }
      }
      return edges;
    };

    let boundaryEdges = buildHorizon();
    // Guard against topological pinch where a horizon vertex has outDegree > 1
    let repaired = true;
    while (repaired) {
      repaired = false;
      const outMap = new Map();
      for (const e of boundaryEdges) {
        const list = outMap.get(e.u);
        if (list) {
          list.push(e);
        } else {
          outMap.set(e.u, [e]);
        }
      }
      for (const [, list] of outMap) {
        if (list.length > 1) {
          // Absorb the non-visible face adjacent to the pinched edge
          visibleSet.add(list[0].oppFace);
          boundaryEdges = buildHorizon();
          repaired = true;
          break;
        }
      }
    }

    // Order boundary edges into a single closed cycle
    const nextByStart = new Map();
    for (const e of boundaryEdges) {
      nextByStart.set(e.u, e);
    }
    const orderedHorizon = [];
    let currEdge = boundaryEdges[0];
    for (let step = 0; step < boundaryEdges.length; step++) {
      orderedHorizon.push(currEdge);
      currEdge = nextByStart.get(currEdge.v);
      if (!currEdge) {
        throw new Error(`QuickHull horizon disconnected for COL_HULL '${nodeName}'.`);
      }
    }
    if (orderedHorizon.length < 3 || currEdge !== orderedHorizon[0]) {
      throw new Error(`QuickHull horizon cycle invalid for COL_HULL '${nodeName}'.`);
    }

    // Reclaim orphan points from visible faces before killing them
    const orphanPoints = [];
    for (const fIdx of visibleSet) {
      const f = faces[fIdx];
      f.alive = false;
      for (const ptIdx of f.outside) {
        if (ptIdx !== apex) {
          orphanPoints.push(ptIdx);
        }
      }
      f.outside = [];
    }

    // Create new cone faces connecting horizon edges to apex
    const newFaceIndices = [];
    const k = orderedHorizon.length;
    for (let j = 0; j < k; j++) {
      const { u, v, oppFace } = orderedHorizon[j];
      const newFace = createFace(points, u, v, apex, interior);
      if (!newFace) {
        throw new Error(`QuickHull produced degenerate face for COL_HULL '${nodeName}'.`);
      }
      const newIdx = faces.length;
      faces.push(newFace);
      newFaceIndices.push(newIdx);

      // Edge u->v is slot 2 of [u, v, apex] (opposite apex)
      newFace.neighbors[2] = oppFace;
      setNeighborSlot(faces[oppFace], v, u, newIdx);
    }

    // Link adjacent new cone faces around apex
    for (let j = 0; j < k; j++) {
      const curIdx = newFaceIndices[j];
      const nextIdx = newFaceIndices[(j + 1) % k];
      const prevIdx = newFaceIndices[(j - 1 + k) % k];
      // [u, v, apex]: slot 0 (edge v->apex) borders next face; slot 1 (edge apex->u) borders prev face
      faces[curIdx].neighbors[0] = nextIdx;
      faces[curIdx].neighbors[1] = prevIdx;
    }

    // Reassign orphan points to new faces
    for (const ptIdx of orphanPoints) {
      let bestF = -1;
      let bestDist = eps;
      for (const nfIdx of newFaceIndices) {
        const nf = faces[nfIdx];
        const dist = dot3(nf.normal, points[ptIdx]) - nf.d;
        if (dist > bestDist) {
          bestDist = dist;
          bestF = nfIdx;
        }
      }
      if (bestF !== -1) {
        faces[bestF].outside.push(ptIdx);
      }
    }
  }

  // Extract final alive faces & compact hull vertices in deterministic first-use order
  const aliveFaces = faces.filter((f) => f.alive);
  if (aliveFaces.length < 4) {
    throw new Error(`QuickHull '${nodeName}' produced fewer than 4 faces (${aliveFaces.length}).`);
  }

  const vertRemap = new Int32Array(points.length).fill(-1);
  const hullVertices = [];
  const hullIndices = new Uint16Array(aliveFaces.length * 3);

  for (let f = 0; f < aliveFaces.length; f++) {
    const face = aliveFaces[f];
    for (let corner = 0; corner < 3; corner++) {
      const srcIdx = face.verts[corner];
      let dstIdx = vertRemap[srcIdx];
      if (dstIdx === -1) {
        dstIdx = hullVertices.length;
        vertRemap[srcIdx] = dstIdx;
        hullVertices.push([...points[srcIdx]]);
      }
      hullIndices[f * 3 + corner] = dstIdx;
    }
  }

  if (hullVertices.length < 4) {
    throw new Error(
      `COL_HULL '${nodeName}' collapsed to ${hullVertices.length} hull vertices (minimum 4).`,
    );
  }
  if (hullVertices.length > GCOL_MAX_HULL_VERTS) {
    throw new Error(
      `COL_HULL '${nodeName}' has ${hullVertices.length} convex hull vertices, exceeding GCOL_MAX_HULL_VERTS (${GCOL_MAX_HULL_VERTS}). Simplify the hull or switch to COL_TRI_.`,
    );
  }

  // Verify convexity of computed hull (all hull vertices behind all face planes +/- 1e-5)
  const convexityEps = 1e-5 * Math.max(1, extent);
  for (let f = 0; f < aliveFaces.length; f++) {
    const face = aliveFaces[f];
    for (let v = 0; v < hullVertices.length; v++) {
      const signed = dot3(face.normal, hullVertices[v]) - face.d;
      if (signed > convexityEps) {
        throw new Error(
          `COL_HULL '${nodeName}' failed hull convexity verification (vertex ${v} distance ${signed.toExponential(3)} > ${convexityEps}).`,
        );
      }
    }
  }

  // Reject authored concave meshes: any input vertex lying deeply (> 5 mm) strictly inside ALL hull planes
  const concaveInteriorTol = 0.005;
  for (let i = 0; i < points.length; i++) {
    if (vertRemap[i] !== -1) continue; // on hull
    let minDepthInside = Infinity;
    for (let f = 0; f < aliveFaces.length; f++) {
      const face = aliveFaces[f];
      const depth = face.d - dot3(face.normal, points[i]);
      if (depth < minDepthInside) {
        minDepthInside = depth;
      }
    }
    if (minDepthInside > concaveInteriorTol) {
      throw new Error(
        `Concave mesh authored for COL_HULL '${nodeName}': input vertex ${i} lies ${(minDepthInside * 1000).toFixed(2)} mm strictly inside the convex hull (> 5 mm). Split into convex hulls or use COL_TRI_.`,
      );
    }
  }

  return {
    vertices: hullVertices,
    indices: hullIndices,
  };
}
