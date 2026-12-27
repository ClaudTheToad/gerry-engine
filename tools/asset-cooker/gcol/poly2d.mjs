/**
 * Deterministic 2D geometry utilities for Tiled & LDtk GCOL `DIM2` cooking:
 * - Polygon cleaning, CCW orientation, and self-intersection rejection
 * - Ear-clipping triangulation + Hertel-Mehlhorn convex partitioning (Ericson §12.5)
 * - Greedy scanline rectangle merging for LDtk IntGrid layers
 */

function cross2(ax, ay, bx, by, cx, cy) {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

export function polygonSignedArea2D(pts) {
  let sum = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    sum += a[0] * b[1] - b[0] * a[1];
  }
  return sum * 0.5;
}

function pointInTri2D(px, py, ax, ay, bx, by, cx, cy) {
  const c1 = cross2(ax, ay, bx, by, px, py);
  const c2 = cross2(bx, by, cx, cy, px, py);
  const c3 = cross2(cx, cy, ax, ay, px, py);
  return c1 >= -1e-10 && c2 >= -1e-10 && c3 >= -1e-10;
}

function segmentsProperlyIntersect2D(a, b, c, d) {
  const d1 = cross2(c[0], c[1], d[0], d[1], a[0], a[1]);
  const d2 = cross2(c[0], c[1], d[0], d[1], b[0], b[1]);
  const d3 = cross2(a[0], a[1], b[0], b[1], c[0], c[1]);
  const d4 = cross2(a[0], a[1], b[0], b[1], d[0], d[1]);
  return (
    ((d1 > 1e-9 && d2 < -1e-9) || (d1 < -1e-9 && d2 > 1e-9)) &&
    ((d3 > 1e-9 && d4 < -1e-9) || (d3 < -1e-9 && d4 > 1e-9))
  );
}

/**
 * Cleans a 2D polygon into a simple CCW vertex list and validates non-degeneracy.
 * @param {number[][]} rawPts
 * @param {string} name
 * @returns {number[][]}
 */
export function normalizeSimplePolygonCCW(rawPts, name) {
  if (!Array.isArray(rawPts) || rawPts.length < 3) {
    throw new Error(`2D polygon '${name}' must have at least 3 vertices.`);
  }

  // Drop consecutive near-duplicates
  const deduped = [];
  for (const pt of rawPts) {
    if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) {
      throw new Error(`2D polygon '${name}' contains non-finite coordinates.`);
    }
    if (deduped.length === 0) {
      deduped.push([pt[0], pt[1]]);
    } else {
      const prev = deduped[deduped.length - 1];
      if (Math.hypot(pt[0] - prev[0], pt[1] - prev[1]) > 1e-5) {
        deduped.push([pt[0], pt[1]]);
      }
    }
  }
  if (deduped.length >= 2) {
    const first = deduped[0];
    const last = deduped[deduped.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= 1e-5) {
      deduped.pop();
    }
  }
  if (deduped.length < 3) {
    throw new Error(`2D polygon '${name}' collapsed to < 3 vertices after deduplication.`);
  }

  // Drop collinear middle vertices along straight segments
  const cleaned = [];
  for (let i = 0; i < deduped.length; i++) {
    const p = deduped[(i - 1 + deduped.length) % deduped.length];
    const c = deduped[i];
    const n = deduped[(i + 1) % deduped.length];
    const segLen = Math.hypot(n[0] - p[0], n[1] - p[1]);
    const area2 = Math.abs(cross2(p[0], p[1], c[0], c[1], n[0], n[1]));
    if (segLen > 1e-7 && area2 > 1e-8 * segLen) {
      cleaned.push(c);
    }
  }
  if (cleaned.length < 3) {
    throw new Error(`2D polygon '${name}' is degenerate (collinear vertices).`);
  }

  const area = polygonSignedArea2D(cleaned);
  if (Math.abs(area) < 1e-8) {
    throw new Error(`2D polygon '${name}' has zero area (${area}).`);
  }
  if (area < 0) {
    cleaned.reverse();
  }

  // Reject self-intersecting polygons
  const n = cleaned.length;
  for (let i = 0; i < n; i++) {
    const a = cleaned[i];
    const b = cleaned[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue;
      const c = cleaned[j];
      const d = cleaned[(j + 1) % n];
      if (segmentsProperlyIntersect2D(a, b, c, d)) {
        throw new Error(`2D polygon '${name}' is self-intersecting.`);
      }
    }
  }

  return cleaned;
}

export function isPolygonConvexCCW(pts) {
  if (pts.length < 3) return false;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const c = pts[(i + 2) % pts.length];
    if (cross2(a[0], a[1], b[0], b[1], c[0], c[1]) < -1e-7) {
      return false;
    }
  }
  return true;
}

/**
 * Triangulates a simple CCW 2D polygon using deterministic Ear Clipping.
 * @param {number[][]} pts
 * @param {string} name
 * @returns {number[][]} Array of triangle index triples `[i0, i1, i2]`
 */
export function earClipTriangulate2D(pts, name) {
  const n = pts.length;
  if (n === 3) {
    return [[0, 1, 2]];
  }
  const active = [];
  for (let i = 0; i < n; i++) active.push(i);

  const triangles = [];
  let guard = 0;
  const maxIter = n * n + 16;

  while (active.length > 3) {
    if (++guard > maxIter) {
      throw new Error(`Ear clipping failed to converge for 2D polygon '${name}'.`);
    }
    let clipped = false;
    const m = active.length;
    for (let k = 0; k < m; k++) {
      const iPrev = active[(k - 1 + m) % m];
      const iCurr = active[k];
      const iNext = active[(k + 1) % m];

      const a = pts[iPrev];
      const b = pts[iCurr];
      const c = pts[iNext];
      if (cross2(a[0], a[1], b[0], b[1], c[0], c[1]) <= 1e-10) {
        continue; // reflex or collinear
      }

      let containsOther = false;
      for (let j = 0; j < m; j++) {
        const idx = active[j];
        if (idx === iPrev || idx === iCurr || idx === iNext) continue;
        if (pointInTri2D(pts[idx][0], pts[idx][1], a[0], a[1], b[0], b[1], c[0], c[1])) {
          containsOther = true;
          break;
        }
      }
      if (containsOther) continue;

      triangles.push([iPrev, iCurr, iNext]);
      active.splice(k, 1);
      clipped = true;
      break;
    }
    if (!clipped) {
      throw new Error(`Ear clipping could not find convex ear for 2D polygon '${name}'.`);
    }
  }
  triangles.push([active[0], active[1], active[2]]);
  return triangles;
}

/**
 * Partitions an arbitrary simple 2D polygon into minimal convex CCW polygons
 * using Ear Clipping + Hertel-Mehlhorn diagonal merging (Ericson §12.5).
 *
 * @param {number[][]} rawPts
 * @param {string} name
 * @returns {number[][][]} List of convex CCW polygons (each `[[x, y], ...]`)
 */
export function partitionPolygonHertelMehlhorn(rawPts, name) {
  const pts = normalizeSimplePolygonCCW(rawPts, name);
  if (isPolygonConvexCCW(pts)) {
    return [pts];
  }

  const triangles = earClipTriangulate2D(pts, name);
  // Start with list of polygons (vertex index arrays in CCW order)
  const polys = triangles.map((t) => [...t]);

  // Collect all unique undirected internal diagonals shared by two polygons
  const edgeOwners = new Map();
  for (let pIdx = 0; pIdx < polys.length; pIdx++) {
    const poly = polys[pIdx];
    for (let i = 0; i < poly.length; i++) {
      const u = poly[i];
      const v = poly[(i + 1) % poly.length];
      const key = u < v ? `${u}:${v}` : `${v}:${u}`;
      let list = edgeOwners.get(key);
      if (!list) {
        list = [];
        edgeOwners.set(key, list);
      }
      list.push(pIdx);
    }
  }

  const diagonals = [];
  for (const [key, owners] of edgeOwners) {
    if (owners.length === 2) {
      const [uStr, vStr] = key.split(':');
      diagonals.push([Number(uStr), Number(vStr)]);
    }
  }
  diagonals.sort((a, b) => (a[0] !== b[0] ? a[0] - b[0] : a[1] - b[1]));

  const alive = new Uint8Array(polys.length).fill(1);
  for (const [du, dv] of diagonals) {
    // Find the two alive polygons sharing edge du-dv in opposite directions
    let polyAIdx = -1;
    let edgeA = -1;
    let polyBIdx = -1;
    let edgeB = -1;
    for (let pIdx = 0; pIdx < polys.length; pIdx++) {
      if (!alive[pIdx]) continue;
      const poly = polys[pIdx];
      for (let i = 0; i < poly.length; i++) {
        const a = poly[i];
        const b = poly[(i + 1) % poly.length];
        if (a === du && b === dv) {
          polyAIdx = pIdx;
          edgeA = i;
        } else if (a === dv && b === du) {
          polyBIdx = pIdx;
          edgeB = i;
        }
      }
    }
    if (polyAIdx === -1 || polyBIdx === -1 || polyAIdx === polyBIdx) {
      continue;
    }

    const polyA = polys[polyAIdx];
    const polyB = polys[polyBIdx];
    const nA = polyA.length;
    const nB = polyB.length;

    // polyA has edge (du -> dv) at edgeA..edgeA+1
    // polyB has edge (dv -> du) at edgeB..edgeB+1
    const prevA = polyA[(edgeA - 1 + nA) % nA]; // vertex before du in A
    const nextA = polyA[(edgeA + 2) % nA]; // vertex after dv in A
    const prevB = polyB[(edgeB - 1 + nB) % nB]; // vertex before dv in B
    const nextB = polyB[(edgeB + 2) % nB]; // vertex after du in B

    // Check convexity at du (turn prevA -> du -> nextB) and at dv (turn prevB -> dv -> nextA)
    const pPrevA = pts[prevA];
    const pDu = pts[du];
    const pNextB = pts[nextB];
    const pPrevB = pts[prevB];
    const pDv = pts[dv];
    const pNextA = pts[nextA];

    if (
      cross2(pPrevA[0], pPrevA[1], pDu[0], pDu[1], pNextB[0], pNextB[1]) < -1e-7 ||
      cross2(pPrevB[0], pPrevB[1], pDv[0], pDv[1], pNextA[0], pNextA[1]) < -1e-7
    ) {
      continue;
    }

    // Merge polyA and polyB: start at dv in A -> ... -> du in A -> vertices after du in B -> ... -> dv
    const merged = [];
    for (let step = 1; step < nA; step++) {
      merged.push(polyA[(edgeA + step) % nA]);
    }
    for (let step = 1; step < nB; step++) {
      merged.push(polyB[(edgeB + step) % nB]);
    }
    // Remove collinear vertices introduced along merged perimeter if any
    const pruned = [];
    for (let i = 0; i < merged.length; i++) {
      const iP = merged[(i - 1 + merged.length) % merged.length];
      const iC = merged[i];
      const iN = merged[(i + 1) % merged.length];
      const a = pts[iP];
      const b = pts[iC];
      const c = pts[iN];
      const segLen = Math.hypot(c[0] - a[0], c[1] - a[1]);
      if (segLen > 1e-8 && Math.abs(cross2(a[0], a[1], b[0], b[1], c[0], c[1])) > 1e-8 * segLen) {
        pruned.push(iC);
      }
    }
    if (pruned.length >= 3 && isPolygonConvexCCW(pruned.map((idx) => pts[idx]))) {
      polys[polyAIdx] = pruned;
      alive[polyBIdx] = 0;
    }
  }

  const outPolys = [];
  let sumArea = 0;
  const origArea = polygonSignedArea2D(pts);
  for (let pIdx = 0; pIdx < polys.length; pIdx++) {
    if (!alive[pIdx]) continue;
    const polyPts = polys[pIdx].map((idx) => [...pts[idx]]);
    if (!isPolygonConvexCCW(polyPts)) {
      throw new Error(`Hertel-Mehlhorn internal convexity check failed on '${name}'.`);
    }
    const pieceArea = polygonSignedArea2D(polyPts);
    if (pieceArea <= 1e-8) continue;
    sumArea += pieceArea;
    outPolys.push(polyPts);
  }

  if (Math.abs(sumArea - origArea) > 1e-5 * Math.max(1, origArea)) {
    throw new Error(
      `Hertel-Mehlhorn area mismatch on '${name}': original=${origArea}, partitioned=${sumArea}.`,
    );
  }
  return outPolys;
}

/**
 * Deterministic greedy scanline rectangle merger for 2D IntGrid layers.
 * Merges contiguous cells with identical non-zero value `v` into maximal axis-aligned rectangles.
 *
 * @param {number[]} gridCsv Row-major integer grid (`width * height`)
 * @param {number} width
 * @param {number} height
 * @returns {Array<{ x: number, y: number, w: number, h: number, value: number }>}
 */
export function greedyMergeIntGridRects(gridCsv, width, height) {
  if (!Array.isArray(gridCsv) || gridCsv.length !== width * height) {
    throw new Error(
      `IntGrid length (${gridCsv?.length ?? 0}) does not match ${width}x${height}.`,
    );
  }
  const visited = new Uint8Array(width * height);
  const rects = [];

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const idx = y * width + x;
      if (visited[idx]) continue;
      const val = gridCsv[idx];
      if (!val || val <= 0) continue;

      // Expand horizontally across row y
      let w = 1;
      while (x + w < width) {
        const nextIdx = y * width + (x + w);
        if (visited[nextIdx] || gridCsv[nextIdx] !== val) break;
        w++;
      }

      // Expand vertically while entire row span matches
      let h = 1;
      outer: while (y + h < height) {
        const rowBase = (y + h) * width + x;
        for (let dx = 0; dx < w; dx++) {
          if (visited[rowBase + dx] || gridCsv[rowBase + dx] !== val) {
            break outer;
          }
        }
        h++;
      }

      // Mark merged rectangle visited
      for (let dy = 0; dy < h; dy++) {
        const rowBase = (y + dy) * width + x;
        for (let dx = 0; dx < w; dx++) {
          visited[rowBase + dx] = 1;
        }
      }

      rects.push({ x, y, w, h, value: val });
    }
  }

  return rects;
}
