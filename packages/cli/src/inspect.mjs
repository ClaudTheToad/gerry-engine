import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { EXIT_ERROR, EXIT_OK } from './constants.mjs';
import { assertNoPrototypePollution } from './fs-utils.mjs';
import { printCliJsonEnvelope } from './json-envelope.mjs';
import {
  getCliResourceCandidates,
  isPathWithinRoot,
  loadManifestShapeNamesPassive,
  loadSchema,
  resolveCanonicalPath,
  validateAgainstSchema,
  validateSceneDocument,
} from './scene-validator.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

const STATIC_UNCOVERED_MIN_VOLUME_M3 = 0.25;
const UNCOVERED_COVERAGE_THRESHOLD = 0.5;
const GHOST_MAX_COVERAGE_THRESHOLD = 0.05;
const OVERLAP_MIN_DEPTH_M = 0.05;
const OVERLAP_MIN_RATIO = 0.1;

const cachedCookerApisByDir = new Map();

async function loadCookerOracleApis(options = {}) {
  const baseCandidates = getCliResourceCandidates('cooker', '', options);
  const baseDir = baseCandidates.find((dir) => existsSync(resolve(dir, 'gltf/glb-bounds.mjs')));
  if (!baseDir) {
    throw new Error(
      `Could not locate tools/asset-cooker or bundled cooker directory (searched: ${baseCandidates.join(', ')}).`,
    );
  }
  if (cachedCookerApisByDir.has(baseDir)) {
    return cachedCookerApisByDir.get(baseDir);
  }
  const [glbBoundsMod, writeGcolMod, gcolConstMod, bundleMod, cookerCliMod, vatBakeMod] = await Promise.all([
    import(pathToFileURL(resolve(baseDir, 'gltf/glb-bounds.mjs')).href),
    import(pathToFileURL(resolve(baseDir, 'gcol/write-gcol.mjs')).href),
    import(pathToFileURL(resolve(baseDir, 'gcol/constants.mjs')).href),
    import(pathToFileURL(resolve(baseDir, 'bundle/scene-bundle.mjs')).href),
    import(pathToFileURL(resolve(baseDir, 'cli.mjs')).href),
    import(pathToFileURL(resolve(baseDir, 'vat/bake.mjs')).href),
  ]);
  const apis = {
    extractGlbBoundsZeroDep: glbBoundsMod.extractGlbBoundsZeroDep,
    inspectGcolBuffer: writeGcolMod.inspectGcolBuffer,
    gcolConst: gcolConstMod,
    unpackSceneBundle: bundleMod.unpackSceneBundle,
    splitAssetRef: bundleMod.splitAssetRef,
    normalizeBundlePath: bundleMod.normalizeBundlePath,
    inspectKtx2File: cookerCliMod.inspectKtx2File,
    inspectVatFile: vatBakeMod.inspectVatFile,
  };
  cachedCookerApisByDir.set(baseDir, apis);
  return apis;
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function cleanNum(n, digits = 4) {
  const factor = 10 ** digits;
  const v = Math.round(n * factor) / factor;
  return Object.is(v, -0) ? 0 : v;
}

function roundVec3(v, digits = 4) {
  return [cleanNum(v[0], digits), cleanNum(v[1], digits), cleanNum(v[2], digits)];
}

function aabbVolume(minV, maxV) {
  const dx = Math.max(0, maxV[0] - minV[0]);
  const dy = Math.max(0, maxV[1] - minV[1]);
  const dz = Math.max(0, maxV[2] - minV[2]);
  return dx * dy * dz;
}

function aabbIntersectionVolume(aMin, aMax, bMin, bMax, eps = 0) {
  const dx = Math.min(aMax[0] + eps, bMax[0] + eps) - Math.max(aMin[0] - eps, bMin[0] - eps);
  if (dx <= 0) return 0;
  const dy = Math.min(aMax[1] + eps, bMax[1] + eps) - Math.max(aMin[1] - eps, bMin[1] - eps);
  if (dy <= 0) return 0;
  const dz = Math.min(aMax[2] + eps, bMax[2] + eps) - Math.max(aMin[2] - eps, bMin[2] - eps);
  if (dz <= 0) return 0;
  return dx * dy * dz;
}

function aabbGapDistance(aMin, aMax, bMin, bMax) {
  const dx = Math.max(0, aMin[0] - bMax[0], bMin[0] - aMax[0]);
  const dy = Math.max(0, aMin[1] - bMax[1], bMin[1] - aMax[1]);
  const dz = Math.max(0, aMin[2] - bMax[2], bMin[2] - aMax[2]);
  return Math.hypot(dx, dy, dz);
}

function aabbMinAxisOverlapDepth(aMin, aMax, bMin, bMax) {
  const ox = Math.min(aMax[0], bMax[0]) - Math.max(aMin[0], bMin[0]);
  if (ox <= 0) return 0;
  const oy = Math.min(aMax[1], bMax[1]) - Math.max(aMin[1], bMin[1]);
  if (oy <= 0) return 0;
  const oz = Math.min(aMax[2], bMax[2]) - Math.max(aMin[2], bMin[2]);
  if (oz <= 0) return 0;
  return Math.min(ox, oy, oz);
}

function buildObbFromGlbBox(box) {
  const obb = box.obb;
  if (!obb || !Array.isArray(obb.worldMat4) || obb.worldMat4.length !== 16) {
    const c = box.center;
    const h = [box.extents[0] * 0.5, box.extents[1] * 0.5, box.extents[2] * 0.5];
    return {
      center: c,
      axes: [
        [1, 0, 0],
        [0, 1, 0],
        [0, 0, 1],
      ],
      halfExtents: h,
    };
  }
  const m = obb.worldMat4;
  const lMin = obb.localMin;
  const lMax = obb.localMax;
  const lc = [
    (lMin[0] + lMax[0]) * 0.5,
    (lMin[1] + lMax[1]) * 0.5,
    (lMin[2] + lMax[2]) * 0.5,
  ];
  const lh = [
    Math.max(0, (lMax[0] - lMin[0]) * 0.5),
    Math.max(0, (lMax[1] - lMin[1]) * 0.5),
    Math.max(0, (lMax[2] - lMin[2]) * 0.5),
  ];
  const center = [
    m[0] * lc[0] + m[4] * lc[1] + m[8] * lc[2] + m[12],
    m[1] * lc[0] + m[5] * lc[1] + m[9] * lc[2] + m[13],
    m[2] * lc[0] + m[6] * lc[1] + m[10] * lc[2] + m[14],
  ];
  const axes = [];
  const halfExtents = [];
  for (let col = 0; col < 3; col++) {
    const base = col * 4;
    const ax = m[base];
    const ay = m[base + 1];
    const az = m[base + 2];
    const len = Math.hypot(ax, ay, az);
    if (len > 1e-8) {
      axes.push([ax / len, ay / len, az / len]);
      halfExtents.push(lh[col] * len);
    } else {
      axes.push([col === 0 ? 1 : 0, col === 1 ? 1 : 0, col === 2 ? 1 : 0]);
      halfExtents.push(0);
    }
  }
  return { center, axes, halfExtents };
}

function buildObbFromQuat(center, halfExtents, q) {
  const [qx, qy, qz, qw] = q;
  const x2 = qx + qx, y2 = qy + qy, z2 = qz + qz;
  const xx = qx * x2, xy = qx * y2, xz = qx * z2;
  const yy = qy * y2, yz = qy * z2, zz = qz * z2;
  const wx = qw * x2, wy = qw * y2, wz = qw * z2;
  return {
    center: [...center],
    halfExtents: [Math.max(0, halfExtents[0]), Math.max(0, halfExtents[1]), Math.max(0, halfExtents[2])],
    axes: [
      [1 - (yy + zz), xy + wz, xz - wy],
      [xy - wz, 1 - (xx + zz), yz + wx],
      [xz + wy, yz - wx, 1 - (xx + yy)],
    ],
  };
}

function buildObbFromAabb(aabbMin, aabbMax) {
  return {
    center: [
      (aabbMin[0] + aabbMax[0]) * 0.5,
      (aabbMin[1] + aabbMax[1]) * 0.5,
      (aabbMin[2] + aabbMax[2]) * 0.5,
    ],
    halfExtents: [
      Math.max(0, (aabbMax[0] - aabbMin[0]) * 0.5),
      Math.max(0, (aabbMax[1] - aabbMin[1]) * 0.5),
      Math.max(0, (aabbMax[2] - aabbMin[2]) * 0.5),
    ],
    axes: [
      [1, 0, 0],
      [0, 1, 0],
      [0, 0, 1],
    ],
  };
}

/**
 * 15-axis Separating Axis Theorem (SAT) overlap depth between two OBBs.
 * Returns positive penetration depth in meters if intersecting, or 0 if separated.
 */
function satObbOverlapDepth(a, b) {
  const tx = b.center[0] - a.center[0];
  const ty = b.center[1] - a.center[1];
  const tz = b.center[2] - a.center[2];
  let minOverlap = Infinity;

  const testAxis = (nx, ny, nz) => {
    const len = Math.hypot(nx, ny, nz);
    if (len < 1e-6) return true; // degenerate parallel cross product -> skip cleanly
    const ux = nx / len;
    const uy = ny / len;
    const uz = nz / len;
    const dist = Math.abs(tx * ux + ty * uy + tz * uz);
    const rA =
      a.halfExtents[0] * Math.abs(a.axes[0][0] * ux + a.axes[0][1] * uy + a.axes[0][2] * uz) +
      a.halfExtents[1] * Math.abs(a.axes[1][0] * ux + a.axes[1][1] * uy + a.axes[1][2] * uz) +
      a.halfExtents[2] * Math.abs(a.axes[2][0] * ux + a.axes[2][1] * uy + a.axes[2][2] * uz);
    const rB =
      b.halfExtents[0] * Math.abs(b.axes[0][0] * ux + b.axes[0][1] * uy + b.axes[0][2] * uz) +
      b.halfExtents[1] * Math.abs(b.axes[1][0] * ux + b.axes[1][1] * uy + b.axes[1][2] * uz) +
      b.halfExtents[2] * Math.abs(b.axes[2][0] * ux + b.axes[2][1] * uy + b.axes[2][2] * uz);
    const pen = rA + rB - dist;
    if (pen <= 0) return false;
    if (pen < minOverlap) minOverlap = pen;
    return true;
  };

  for (let i = 0; i < 3; i++) {
    if (!testAxis(a.axes[i][0], a.axes[i][1], a.axes[i][2])) return 0;
  }
  for (let j = 0; j < 3; j++) {
    if (!testAxis(b.axes[j][0], b.axes[j][1], b.axes[j][2])) return 0;
  }
  for (let i = 0; i < 3; i++) {
    const ax = a.axes[i];
    for (let j = 0; j < 3; j++) {
      const bx = b.axes[j];
      const cx = ax[1] * bx[2] - ax[2] * bx[1];
      const cy = ax[2] * bx[0] - ax[0] * bx[2];
      const cz = ax[0] * bx[1] - ax[1] * bx[0];
      if (!testAxis(cx, cy, cz)) return 0;
    }
  }
  return Number.isFinite(minOverlap) ? minOverlap : 0;
}

function parseGcolShapesDetailed(blob, sidecarManifest, apis) {
  const header = apis.inspectGcolBuffer(blob);
  const {
    GCOL_BOX_BYTES,
    GCOL_NO_BOX_REF,
    GCOL_SHAPE_BYTES,
    GCOL_SHAPE_FLAG_PHYS,
    GCOL_SHAPE_FLAG_SENSOR,
    GCOL_SHAPE_FLAG_START_DISABLED,
    GcolSectionTag,
  } = apis.gcolConst;

  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const shapSec = header.sections.find((s) => s.tag === GcolSectionTag.Shap);
  const boxsSec = header.sections.find((s) => s.tag === GcolSectionTag.Boxs);

  const sidecarShapes = Array.isArray(sidecarManifest?.shapes) ? sidecarManifest.shapes : null;
  const shapes = [];

  if (!shapSec) {
    return { header, shapes };
  }

  for (let i = 0; i < shapSec.count; i++) {
    const sBase = shapSec.offset + i * GCOL_SHAPE_BYTES;
    const nameHash = dv.getUint32(sBase + 0, true);
    const kind = dv.getUint8(sBase + 4);
    const materialId = dv.getUint8(sBase + 5);
    const flags = dv.getUint16(sBase + 6, true);
    const groupId = dv.getUint16(sBase + 8, true);
    const aabbMin = [
      dv.getFloat32(sBase + 16, true),
      dv.getFloat32(sBase + 20, true),
      dv.getFloat32(sBase + 24, true),
    ];
    const aabbMax = [
      dv.getFloat32(sBase + 28, true),
      dv.getFloat32(sBase + 32, true),
      dv.getFloat32(sBase + 36, true),
    ];
    const boxRef = dv.getUint32(sBase + 56, true);

    let obb = buildObbFromAabb(aabbMin, aabbMax);
    if (boxsSec && boxRef !== GCOL_NO_BOX_REF && boxRef < boxsSec.count) {
      const bBase = boxsSec.offset + boxRef * GCOL_BOX_BYTES;
      const center = [
        dv.getFloat32(bBase + 0, true),
        dv.getFloat32(bBase + 4, true),
        dv.getFloat32(bBase + 8, true),
      ];
      const halfExtents = [
        dv.getFloat32(bBase + 12, true),
        dv.getFloat32(bBase + 16, true),
        dv.getFloat32(bBase + 20, true),
      ];
      const quat = [
        dv.getFloat32(bBase + 24, true),
        dv.getFloat32(bBase + 28, true),
        dv.getFloat32(bBase + 32, true),
        dv.getFloat32(bBase + 36, true),
      ];
      obb = buildObbFromQuat(center, halfExtents, quat);
    }

    const sidecarEntry = sidecarShapes?.[i];
    const id =
      typeof sidecarEntry?.name === 'string' && sidecarEntry.name.length > 0
        ? `gcol:${sidecarEntry.name}#${i}`
        : `gcol:shape_${String(i).padStart(4, '0')}_0x${nameHash.toString(16).padStart(8, '0')}`;

    shapes.push({
      index: i,
      id,
      rawName: sidecarEntry?.name ?? null,
      nameHash,
      kind,
      materialId,
      flags,
      groupId,
      isSensor: (flags & GCOL_SHAPE_FLAG_SENSOR) !== 0,
      isPhys: (flags & GCOL_SHAPE_FLAG_PHYS) !== 0,
      startDisabled: (flags & GCOL_SHAPE_FLAG_START_DISABLED) !== 0,
      worldAabbMin: aabbMin,
      worldAabbMax: aabbMax,
      center: [
        (aabbMin[0] + aabbMax[0]) * 0.5,
        (aabbMin[1] + aabbMax[1]) * 0.5,
        (aabbMin[2] + aabbMax[2]) * 0.5,
      ],
      extents: [
        Math.max(0, aabbMax[0] - aabbMin[0]),
        Math.max(0, aabbMax[1] - aabbMin[1]),
        Math.max(0, aabbMax[2] - aabbMin[2]),
      ],
      obb,
    });
  }

  return { header, shapes };
}

function shouldPruneGlbNodeSubtree(nodes, nodeIndex, exactSet, prefixList) {
  if (!Array.isArray(nodes) || nodeIndex < 0 || nodeIndex >= nodes.length) {
    return false;
  }
  let cur = nodeIndex;
  let guard = 0;
  while (cur >= 0 && cur < nodes.length && guard < nodes.length + 1) {
    const n = nodes[cur];
    const name = n?.name ?? '';
    if (exactSet.has(name)) return true;
    for (const p of prefixList) {
      if (p && name.startsWith(p)) return true;
    }
    cur = typeof n.parentIndex === 'number' ? n.parentIndex : -1;
    guard++;
  }
  return false;
}

function matchesFragmentSubtree(nodes, nodeIndex, fragmentName) {
  if (!fragmentName || !Array.isArray(nodes) || nodeIndex < 0 || nodeIndex >= nodes.length) {
    return true;
  }
  let cur = nodeIndex;
  let guard = 0;
  while (cur >= 0 && cur < nodes.length && guard < nodes.length + 1) {
    if (nodes[cur]?.name === fragmentName) return true;
    cur = typeof nodes[cur].parentIndex === 'number' ? nodes[cur].parentIndex : -1;
    guard++;
  }
  return false;
}

function computeMeshGcolCoverage(meshBox, gcolShapes) {
  if (!gcolShapes || gcolShapes.length === 0) return null;
  const vol = aabbVolume(meshBox.worldAabbMin, meshBox.worldAabbMax);
  const effectiveMin = [...meshBox.worldAabbMin];
  const effectiveMax = [...meshBox.worldAabbMax];
  // Pad near-planar sheets slightly (e.g. floor planes / panels) so coplanar slabs intersect cleanly
  const eps = 0.05;
  let intersectionSum = 0;
  for (const g of gcolShapes) {
    if (g.isSensor) continue;
    const iv = aabbIntersectionVolume(effectiveMin, effectiveMax, g.worldAabbMin, g.worldAabbMax, 0.02);
    if (iv > 0) {
      intersectionSum += iv;
    }
  }
  if (vol > 1e-6) {
    return Math.min(1, intersectionSum / vol);
  }
  // Planar mesh fallback: check center-point containment with tiny eps
  const c = meshBox.center;
  for (const g of gcolShapes) {
    if (g.isSensor) continue;
    if (
      c[0] >= g.worldAabbMin[0] - eps && c[0] <= g.worldAabbMax[0] + eps &&
      c[1] >= g.worldAabbMin[1] - eps && c[1] <= g.worldAabbMax[1] + eps &&
      c[2] >= g.worldAabbMin[2] - eps && c[2] <= g.worldAabbMax[2] + eps
    ) {
      return 1;
    }
  }
  return 0;
}

function computeNearestClearance(targetIdx, items) {
  if (items.length < 2) return null;
  const target = items[targetIdx];
  let minDist = Infinity;
  for (let i = 0; i < items.length; i++) {
    if (i === targetIdx) continue;
    const other = items[i];
    const d = aabbGapDistance(
      target.worldAabbMin,
      target.worldAabbMax,
      other.worldAabbMin,
      other.worldAabbMax,
    );
    if (d < minDist) {
      minDist = d;
      if (minDist === 0) break;
    }
  }
  return Number.isFinite(minDist) ? cleanNum(minDist, 4) : null;
}

function finalizeOtTable(rawEntries) {
  const sorted = [...rawEntries].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return sorted.map((entry, idx) => ({
    id: entry.id,
    kind: entry.kind,
    worldAabbMin: roundVec3(entry.worldAabbMin),
    worldAabbMax: roundVec3(entry.worldAabbMax),
    center: roundVec3(entry.center),
    extents: roundVec3(entry.extents),
    gcolOverlapRatio: entry.gcolOverlapRatio === null || entry.gcolOverlapRatio === undefined
      ? null
      : cleanNum(entry.gcolOverlapRatio, 4),
    nearestClearanceM: computeNearestClearance(idx, sorted),
  }));
}

function resolveFileOrBundleRef(rawRef, sceneDir, rootDir, bundleReader) {
  const qIdx = rawRef.indexOf('?');
  const hIdx = rawRef.indexOf('#');
  const cut =
    qIdx >= 0 && hIdx >= 0 ? Math.min(qIdx, hIdx) : qIdx >= 0 ? qIdx : hIdx;
  const filePart = (cut >= 0 ? rawRef.slice(0, cut) : rawRef).trim();
  const fragment = hIdx >= 0 ? rawRef.slice(hIdx + 1) : null;

  if (bundleReader) {
    const cleanRel = filePart.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
    const bytes = bundleReader.getBytes(cleanRel);
    return {
      key: cleanRel,
      fragment,
      bytes,
      sidecarPath: `${cleanRel}.json`,
      readSidecar: () => {
        try {
          return bundleReader.getJson(`${cleanRel}.json`);
        } catch {
          return null;
        }
      },
    };
  }

  const absPath = filePart.startsWith('/')
    ? resolve(rootDir, filePart.replace(/^\/+/, ''))
    : resolve(sceneDir, filePart);
  if (!isPathWithinRoot(absPath, rootDir) || !existsSync(absPath)) {
    return null;
  }
  const bytes = readFileSync(absPath);
  const sidecarPath = `${absPath}.json`;
  return {
    key: resolveCanonicalPath(absPath),
    fragment,
    bytes,
    sidecarPath,
    readSidecar: () => {
      if (!isPathWithinRoot(sidecarPath, rootDir) || !existsSync(sidecarPath)) return null;
      try {
        const parsed = JSON.parse(readFileSync(sidecarPath, 'utf8'));
        assertNoPrototypePollution(parsed, sidecarPath);
        return parsed;
      } catch {
        return null;
      }
    },
  };
}

function parseVector3(val, fallback = [0, 0, 0]) {
  if (Array.isArray(val) && val.length === 3 && val.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    return [val[0], val[1], val[2]];
  }
  return [...fallback];
}

function parseScaleVec3(scaleVal) {
  if (typeof scaleVal === 'number' && Number.isFinite(scaleVal)) {
    return [scaleVal, scaleVal, scaleVal];
  }
  if (Array.isArray(scaleVal) && scaleVal.length === 3 && scaleVal.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    return [scaleVal[0], scaleVal[1], scaleVal[2]];
  }
  return [1, 1, 1];
}

function inspectScenePayload({ scene, sceneDir, rootDir, bundleReader, options, apis }) {
  const diagnostics = [];
  const pushDiag = (severity, code, path, message, hint) => {
    diagnostics.push({
      code,
      severity,
      path: path || '/',
      message,
      ...(hint ? { hint } : {}),
    });
  };

  let manifestShapes = options.manifestShapes;
  if (!manifestShapes && typeof options.manifest === 'string' && options.manifest.length > 0) {
    manifestShapes = loadManifestShapeNamesPassive(options.manifest, rootDir);
  }

  const sceneValidation = validateSceneDocument(scene, {
    rootDir,
    sceneDir,
    strict: false, // apply --strict promotion once at end across all diagnostics
    manifestShapes,
    checkFileExists: bundleReader
      ? (absPath) => {
          const rel = relative(rootDir, absPath).replace(/\\/g, '/').replace(/^\/+/, '');
          return Boolean(bundleReader.getEntry(rel));
        }
      : undefined,
    readFileBytes: bundleReader
      ? (absPath) => {
          const rel = relative(rootDir, absPath).replace(/\\/g, '/').replace(/^\/+/, '');
          return bundleReader.getBytes(rel);
        }
      : undefined,
  });
  diagnostics.push(...sceneValidation.diagnostics);

  const glbCache = new Map();
  const getGlbParsed = (rawRef) => {
    const resolved = resolveFileOrBundleRef(rawRef, sceneDir, rootDir, bundleReader);
    if (!resolved) return null;
    if (!glbCache.has(resolved.key)) {
      const parsed = apis.extractGlbBoundsZeroDep(resolved.bytes);
      for (const w of parsed.warnings) {
        pushDiag('warn', 'GE_INSPECT_GLB_BOUNDS', resolved.key, `${resolved.key}: ${w}`);
      }
      glbCache.set(resolved.key, parsed);
    }
    return { parsed: glbCache.get(resolved.key), fragment: resolved.fragment, key: resolved.key };
  };

function resolveSceneGcolRef(scene, rawRef) {
  if (typeof rawRef !== 'string' || rawRef.length === 0) return null;
  const assets = isPlainObject(scene?.assets) ? scene.assets : null;
  if (
    assets &&
    Object.prototype.hasOwnProperty.call(assets, rawRef) &&
    rawRef !== 'shapes' &&
    rawRef !== 'vatArchetypes' &&
    rawRef !== 'heroArchetypes' &&
    rawRef !== 'sounds'
  ) {
    const entry = assets[rawRef];
    if (typeof entry === 'string' && entry.length > 0) {
      return entry;
    }
    if (isPlainObject(entry)) {
      const candidate =
        entry.gcol ?? entry.gcolUrl ?? entry.url ?? entry.path ?? entry.file ?? entry.src;
      if (typeof candidate === 'string' && candidate.length > 0) {
        return candidate;
      }
    }
  }
  return rawRef;
}

  // Load GCOL binary & shapes
  let gcolShapes = [];
  const rawGcolRef =
    scene.collision?.gcol ??
    scene.collision?.gcolUrl ??
    scene.collision?.url ??
    scene.collision?.path ??
    scene.collision?.file ??
    scene.gcol;
  const gcolRef = resolveSceneGcolRef(scene, rawGcolRef);
  if (typeof gcolRef === 'string' && gcolRef.length > 0) {
    const resolvedGcol = resolveFileOrBundleRef(gcolRef, sceneDir, rootDir, bundleReader);
    if (resolvedGcol) {
      const sidecar = resolvedGcol.readSidecar();
      const parsedGcol = parseGcolShapesDetailed(resolvedGcol.bytes, sidecar, apis);
      gcolShapes = parsedGcol.shapes;
    }
  }

  // Static chunks: collect all visual boxes + pruned static solid boxes
  const otCandidates = [];
  const allVisualBoxes = [];
  const staticSolidBoxes = [];

  if (Array.isArray(scene.staticChunks)) {
    for (let i = 0; i < scene.staticChunks.length; i++) {
      const chunk = scene.staticChunks[i];
      if (!isPlainObject(chunk) || typeof chunk.url !== 'string') continue;
      const loaded = getGlbParsed(chunk.url);
      if (!loaded) continue;

      const chunkMode = chunk.collision ?? 'solid';
      const exactExclude = new Set([
        ...(Array.isArray(chunk.excludeNodes) ? chunk.excludeNodes : []),
        ...(Array.isArray(chunk.dynamicNodes) ? chunk.dynamicNodes : []),
      ]);
      const prefixExclude = [
        ...(Array.isArray(chunk.excludePrefixes) ? chunk.excludePrefixes : []),
        ...(Array.isArray(chunk.dynamicPrefixes) ? chunk.dynamicPrefixes : []),
      ];
      const chunkId = chunk.id ?? `chunk_${i}`;

      for (const box of loaded.parsed.boxes) {
        if (loaded.fragment && !matchesFragmentSubtree(loaded.parsed.nodes, box.nodeIndex, loaded.fragment)) {
          continue;
        }
        allVisualBoxes.push(box);
        if (chunkMode === 'visual-only' || chunkMode === 'none') {
          continue;
        }
        if (shouldPruneGlbNodeSubtree(loaded.parsed.nodes, box.nodeIndex, exactExclude, prefixExclude)) {
          continue;
        }

        const vol = aabbVolume(box.worldAabbMin, box.worldAabbMax);
        const cov = computeMeshGcolCoverage(box, gcolShapes);
        const item = {
          id: `mesh:${chunkId}/${box.name}#${box.nodeIndex}_${box.primitiveIndex}`,
          kind: 'static-mesh',
          worldAabbMin: box.worldAabbMin,
          worldAabbMax: box.worldAabbMax,
          center: box.center,
          extents: box.extents,
          gcolOverlapRatio: cov,
          obb: buildObbFromGlbBox(box),
          vol,
        };
        staticSolidBoxes.push(item);
        otCandidates.push(item);

        if (gcolShapes.length > 0 && vol > STATIC_UNCOVERED_MIN_VOLUME_M3 && cov !== null && cov < UNCOVERED_COVERAGE_THRESHOLD) {
          pushDiag(
            'warn',
            'GE_INSPECT_UNCOVERED_MESH',
            `/staticChunks/${i}`,
            `Static visual mesh '${box.name}' (volume=${cleanNum(vol, 2)} m^3) has only ${Math.round(cov * 100)}% GCOL coverage (< 50%).`,
            'Bake into collision .gcol, move to excludeNodes/dynamicNodes, or mark chunk collision: "visual-only".',
          );
        }
      }
    }
  }

  // Entity world positions / scales & collider checks
  const prefabs = isPlainObject(scene.prefabs) ? scene.prefabs : {};
  const shapesDef = isPlainObject(scene.assets?.shapes) ? scene.assets.shapes : {};
  const entities = Array.isArray(scene.entities) ? scene.entities : [];
  const entityWorldMap = new Map();
  const staticEntitiesForOverlap = [];

  for (let i = 0; i < entities.length; i++) {
    const rawEnt = entities[i];
    if (!isPlainObject(rawEnt) || typeof rawEnt.id !== 'string') continue;
    const prefab =
      typeof rawEnt.prefab === 'string' &&
      Object.hasOwn(prefabs, rawEnt.prefab) &&
      isPlainObject(prefabs[rawEnt.prefab])
        ? prefabs[rawEnt.prefab]
        : {};
    const merged = { ...prefab, ...rawEnt };

    const parentWorld = typeof rawEnt.parent === 'string' ? entityWorldMap.get(rawEnt.parent) : null;
    const localPos = parseVector3(merged.position, [0, 0, 0]);
    const localScale = parseScaleVec3(merged.scale);
    const worldScale = parentWorld
      ? [parentWorld.scale[0] * localScale[0], parentWorld.scale[1] * localScale[1], parentWorld.scale[2] * localScale[2]]
      : localScale;
    const worldPos = parentWorld
      ? [
          parentWorld.position[0] + localPos[0] * parentWorld.scale[0],
          parentWorld.position[1] + localPos[1] * parentWorld.scale[1],
          parentWorld.position[2] + localPos[2] * parentWorld.scale[2],
        ]
      : localPos;

    entityWorldMap.set(rawEnt.id, { position: worldPos, scale: worldScale });

    const collisionMode = merged.collision;
    const hasColliderSemantics =
      collisionMode !== 'visual-only' &&
      collisionMode !== 'none' &&
      (Boolean(merged.shape) || Boolean(merged.collisionGroup) || Boolean(merged.gcol) || Boolean(merged.bodyConfig));

    const isNonUnitScale =
      Math.abs(worldScale[0] - 1) > 1e-4 ||
      Math.abs(worldScale[1] - 1) > 1e-4 ||
      Math.abs(worldScale[2] - 1) > 1e-4;
    if (isNonUnitScale && hasColliderSemantics) {
      pushDiag(
        'warn',
        'GE_INSPECT_ENTITY_SCALE_COLLIDER',
        `/entities/${i}/scale`,
        `Entity '${rawEnt.id}' specifies non-unit scale [${worldScale.map((n) => cleanNum(n, 3)).join(', ')}]; collider extents may mismatch rendered mesh unless baked at unit scale.`,
      );
    }

    // Compute world AABB for entity if shape dims / mesh bounds are known
    let entHalfExt = null;
    const shapeSpec =
      typeof merged.shape === 'string' && Object.hasOwn(shapesDef, merged.shape)
        ? shapesDef[merged.shape]
        : null;
    if (isPlainObject(shapeSpec) && Array.isArray(shapeSpec.dims) && shapeSpec.dims.length >= 2) {
      const dx = Number(shapeSpec.dims[0]) || 0;
      const dy = Number(shapeSpec.dims[1]) || 0;
      const dz = Number(shapeSpec.dims[2] ?? dx) || 0;
      entHalfExt = [dx * worldScale[0], dy * worldScale[1], dz * worldScale[2]];
    } else if (typeof (merged.mesh ?? merged.meshUrl ?? shapeSpec?.mesh ?? shapeSpec?.meshUrl) === 'string') {
      const meshUrl = merged.mesh ?? merged.meshUrl ?? shapeSpec?.mesh ?? shapeSpec?.meshUrl;
      const loaded = getGlbParsed(meshUrl);
      if (loaded) {
        const matched = loaded.fragment
          ? loaded.parsed.boxes.filter((b) =>
              matchesFragmentSubtree(loaded.parsed.nodes, b.nodeIndex, loaded.fragment),
            )
          : loaded.parsed.boxes;
        for (const mb of matched) {
          allVisualBoxes.push(mb);
        }
        if (matched.length > 0) {
          let mMinX = Infinity, mMinY = Infinity, mMinZ = Infinity;
          let mMaxX = -Infinity, mMaxY = -Infinity, mMaxZ = -Infinity;
          for (const mb of matched) {
            if (mb.worldAabbMin[0] < mMinX) mMinX = mb.worldAabbMin[0];
            if (mb.worldAabbMin[1] < mMinY) mMinY = mb.worldAabbMin[1];
            if (mb.worldAabbMin[2] < mMinZ) mMinZ = mb.worldAabbMin[2];
            if (mb.worldAabbMax[0] > mMaxX) mMaxX = mb.worldAabbMax[0];
            if (mb.worldAabbMax[1] > mMaxY) mMaxY = mb.worldAabbMax[1];
            if (mb.worldAabbMax[2] > mMaxZ) mMaxZ = mb.worldAabbMax[2];
          }
          entHalfExt = [
            (mMaxX - mMinX) * 0.5 * worldScale[0],
            (mMaxY - mMinY) * 0.5 * worldScale[1],
            (mMaxZ - mMinZ) * 0.5 * worldScale[2],
          ];
        }
      }
    }

    if (entHalfExt) {
      const wMin = [
        worldPos[0] - entHalfExt[0],
        worldPos[1] - entHalfExt[1],
        worldPos[2] - entHalfExt[2],
      ];
      const wMax = [
        worldPos[0] + entHalfExt[0],
        worldPos[1] + entHalfExt[1],
        worldPos[2] + entHalfExt[2],
      ];
      const cov = computeMeshGcolCoverage({ worldAabbMin: wMin, worldAabbMax: wMax, center: worldPos }, gcolShapes);
      const entItem = {
        id: `entity:${rawEnt.id}`,
        kind: 'entity',
        worldAabbMin: wMin,
        worldAabbMax: wMax,
        center: worldPos,
        extents: [entHalfExt[0] * 2, entHalfExt[1] * 2, entHalfExt[2] * 2],
        gcolOverlapRatio: cov,
        obb: buildObbFromAabb(wMin, wMax),
        isStatic: merged.bodyConfig?.dynamic === false || Boolean(merged.collisionGroup),
      };
      otCandidates.push(entItem);
      if (entItem.isStatic && collisionMode !== 'visual-only' && collisionMode !== 'none') {
        staticEntitiesForOverlap.push(entItem);
      }

      // Flag entity deeply overlapping a solid static GCOL collider (spawn inside wall/floor)
      if (collisionMode !== 'none') {
        for (const g of gcolShapes) {
          if (g.isSensor || g.startDisabled) continue;
          const pen = satObbOverlapDepth(entItem.obb, g.obb);
          const ovVol = aabbIntersectionVolume(wMin, wMax, g.worldAabbMin, g.worldAabbMax, 0);
          const minVol = Math.max(1e-6, Math.min(aabbVolume(wMin, wMax), aabbVolume(g.worldAabbMin, g.worldAabbMax)));
          if (pen > OVERLAP_MIN_DEPTH_M && ovVol / minVol > 0.15) {
            pushDiag(
              'warn',
              'GE_INSPECT_ENTITY_GCOL_OVERLAP',
              `/entities/${i}`,
              `Entity '${rawEnt.id}' overlaps GCOL collider '${g.id}' (penetration=${cleanNum(pen, 3)}m, overlap=${Math.round((ovVol / minVol) * 100)}%).`,
            );
          }
        }
      }
    }
  }

  // Add GCOL shapes to ot and check (b) ghost colliders + (c) static GCOL vs GCOL overlaps
  for (let i = 0; i < gcolShapes.length; i++) {
    const g = gcolShapes[i];
    otCandidates.push({
      id: g.id,
      kind: 'gcol-shape',
      worldAabbMin: g.worldAabbMin,
      worldAabbMax: g.worldAabbMax,
      center: g.center,
      extents: g.extents,
      gcolOverlapRatio: 1,
    });

    if (allVisualBoxes.length > 0 && !g.isSensor && !g.startDisabled) {
      const gVol = aabbVolume(g.worldAabbMin, g.worldAabbMax);
      if (gVol > 0.05) {
        let visOverlap = 0;
        for (const vb of allVisualBoxes) {
          visOverlap += aabbIntersectionVolume(g.worldAabbMin, g.worldAabbMax, vb.worldAabbMin, vb.worldAabbMax, 0.02);
        }
        if (visOverlap / gVol < GHOST_MAX_COVERAGE_THRESHOLD) {
          pushDiag(
            'warn',
            'GE_INSPECT_GHOST_COLLIDER',
            '/collision/gcol',
            `GCOL collider '${g.id}' has no matching visual geometry nearby (ghost collider).`,
          );
        }
      }
    }
  }

  // Unintended static-vs-static overlaps across GCOL colliders and static entities
  const overlapPool = [
    ...gcolShapes.filter((g) => !g.isSensor && !g.startDisabled),
    ...staticEntitiesForOverlap,
  ];
  for (let i = 0; i < overlapPool.length; i++) {
    const a = overlapPool[i];
    const volA = aabbVolume(a.worldAabbMin, a.worldAabbMax);
    if (volA <= 1e-6) continue;
    for (let j = i + 1; j < overlapPool.length; j++) {
      const b = overlapPool[j];
      const aabbPen = aabbMinAxisOverlapDepth(a.worldAabbMin, a.worldAabbMax, b.worldAabbMin, b.worldAabbMax);
      if (aabbPen <= OVERLAP_MIN_DEPTH_M) continue;
      const volB = aabbVolume(b.worldAabbMin, b.worldAabbMax);
      if (volB <= 1e-6) continue;
      const satPen = satObbOverlapDepth(a.obb, b.obb);
      if (satPen <= OVERLAP_MIN_DEPTH_M) continue;
      const ovVol = aabbIntersectionVolume(a.worldAabbMin, a.worldAabbMax, b.worldAabbMin, b.worldAabbMax, 0);
      const ratio = ovVol / Math.min(volA, volB);
      if (ratio > OVERLAP_MIN_RATIO) {
        pushDiag(
          'warn',
          'GE_INSPECT_STATIC_OVERLAP',
          '/collision',
          `Static overlap between '${a.id}' and '${b.id}' (penetration=${cleanNum(satPen, 3)}m, overlap=${Math.round(ratio * 100)}%).`,
        );
      }
    }
  }

  const ot = finalizeOtTable(otCandidates);
  const uncoveredCount = diagnostics.filter((d) => d.code === 'GE_INSPECT_UNCOVERED_MESH').length;
  const ghostCount = diagnostics.filter((d) => d.code === 'GE_INSPECT_GHOST_COLLIDER').length;
  const overlapCount = diagnostics.filter((d) => d.code === 'GE_INSPECT_STATIC_OVERLAP').length;

  return {
    diagnostics,
    summary: {
      kind: bundleReader ? 'gscnb' : 'gscene',
      schema: scene.schema,
      dim: sceneValidation.dim,
      rootDir,
      staticVisualMeshCount: staticSolidBoxes.length,
      gcolShapeCount: gcolShapes.length,
      entityCount: entities.length,
      uncoveredStaticMeshCount: uncoveredCount,
      ghostColliderCount: ghostCount,
      staticOverlapCount: overlapCount,
      ot,
    },
  };
}

function parseAabbFilter(rawAabb) {
  if (rawAabb === undefined || rawAabb === null) return null;
  let nums;
  if (Array.isArray(rawAabb)) {
    nums = rawAabb.map((n) => Number(n));
  } else if (typeof rawAabb === 'string') {
    const parts = rawAabb.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
    if (parts.length !== 6) {
      throw new Error(`Invalid --aabb filter '${rawAabb}': expected 6 comma-separated numbers <minX,minY,minZ,maxX,maxY,maxZ>.`);
    }
    nums = parts.map((p) => Number(p));
  } else {
    throw new Error('Invalid aabb filter: expected [minX,minY,minZ,maxX,maxY,maxZ] or comma-separated string.');
  }
  if (nums.length !== 6 || nums.some((n) => !Number.isFinite(n))) {
    throw new Error('Invalid --aabb filter: all 6 bounds must be finite numbers.');
  }
  if (nums[0] > nums[3] || nums[1] > nums[4] || nums[2] > nums[5]) {
    throw new Error('Invalid --aabb filter: min bounds must be <= max bounds on each axis.');
  }
  return nums;
}

function parseKindFilter(rawKind) {
  if (rawKind === undefined || rawKind === null) return null;
  const list = Array.isArray(rawKind)
    ? rawKind.map((s) => String(s).trim()).filter(Boolean)
    : String(rawKind).split(',').map((s) => s.trim()).filter(Boolean);
  return list.length > 0 ? new Set(list) : null;
}

function filterAndBoundInspectResult({ rawDiags, baseSummary, options, rootDir }) {
  const strict = Boolean(options.strict);
  const compact = Boolean(options.compact);
  const allBounds = Boolean(options.allBounds);
  let maxBounds = 50;
  if (allBounds) {
    maxBounds = Infinity;
  } else if (options.maxBounds !== undefined) {
    if (
      options.maxBounds !== Infinity &&
      (!Number.isInteger(options.maxBounds) || options.maxBounds < 0)
    ) {
      throw new Error(
        `Invalid non-negative integer value for maxBounds: '${String(options.maxBounds)}'.`,
      );
    }
    maxBounds = options.maxBounds;
  }

  const entityFilter = typeof options.entity === 'string' && options.entity.trim().length > 0
    ? options.entity.trim()
    : null;
  const kindSet = parseKindFilter(options.kind);
  const aabbBounds = parseAabbFilter(options.aabb);
  const hasFilters = Boolean(entityFilter || kindSet || aabbBounds);

  const fullOt = Array.isArray(baseSummary.ot) ? baseSummary.ot : [];
  const otTotalCount = fullOt.length;
  const filteredOt = hasFilters
    ? fullOt.filter((entry) => {
        if (entityFilter) {
          const matchesId =
            entry.id === entityFilter ||
            entry.id === `entity:${entityFilter}` ||
            entry.id.startsWith(`entity:${entityFilter}:`);
          if (!matchesId) return false;
        }
        if (kindSet && !kindSet.has(entry.kind)) {
          return false;
        }
        if (aabbBounds) {
          const [minX, minY, minZ, maxX, maxY, maxZ] = aabbBounds;
          const eMin = entry.worldAabbMin;
          const eMax = entry.worldAabbMax;
          if (
            !Array.isArray(eMin) ||
            !Array.isArray(eMax) ||
            eMax[0] < minX || eMin[0] > maxX ||
            eMax[1] < minY || eMin[1] > maxY ||
            eMax[2] < minZ || eMin[2] > maxZ
          ) {
            return false;
          }
        }
        return true;
      })
    : fullOt;

  let summary = { ...baseSummary };
  if (hasFilters) {
    summary.otFilteredCount = filteredOt.length;
    summary.otFilters = {
      ...(entityFilter ? { entity: entityFilter } : {}),
      ...(kindSet ? { kind: [...kindSet].sort() } : {}),
      ...(aabbBounds ? { aabb: aabbBounds } : {}),
    };
  }

  if (compact) {
    const { ot: _omitted, ...restSummary } = summary;
    summary = {
      ...restSummary,
      otTotalCount,
      otTruncated: filteredOt.length > 0,
    };
  } else {
    const boundedOt = Number.isFinite(maxBounds) ? filteredOt.slice(0, maxBounds) : filteredOt;
    summary = {
      ...summary,
      ot: boundedOt,
      otTotalCount,
      otTruncated: boundedOt.length < filteredOt.length,
    };
  }

  const diagnostics = rawDiags.map((d) =>
    strict && d.severity === 'warn'
      ? { ...d, severity: 'error', promotedFromWarn: true }
      : { ...d },
  );
  const errorCount = diagnostics.filter((d) => d.severity === 'error').length;
  const warningCount = diagnostics.filter((d) => d.severity === 'warn').length;
  const ok = errorCount === 0;

  return {
    ok,
    strict,
    rootDir,
    errorCount,
    warningCount,
    diagnostics,
    summary,
  };
}

/**
 * Passively inspects an in-memory scene object (`gerry.scene/1`) without writing to disk.
 */
export async function inspectSceneObject(sceneObj, options = {}) {
  const rootDir = resolveCanonicalPath(options.rootDir ?? options.root ?? process.cwd());
  const sceneDir = resolveCanonicalPath(options.sceneDir ?? rootDir);
  const apis = await loadCookerOracleApis({
    rootDir,
    cwd: options.cwd,
    env: options.env,
  });
  const out = inspectScenePayload({
    scene: sceneObj,
    sceneDir,
    rootDir,
    bundleReader: null,
    options,
    apis,
  });
  return filterAndBoundInspectResult({
    rawDiags: out.diagnostics,
    baseSummary: out.summary,
    options,
    rootDir,
  });
}

/**
 * Passively inspects a `.gscene.json`, `.gscnb`, `.glb`, `.gcol`, `.ktx2`, or `.vat.json`
 * asset/scene with zero user JavaScript execution and strict `--root` confinement.
 */
export async function inspectAssetOrScene(targetPathRaw, options = {}) {
  if (typeof targetPathRaw !== 'string' || targetPathRaw.trim().length === 0) {
    throw new Error('Missing inspect target (<scene.gscene.json|.gscnb|.glb|.gcol|.ktx2|.vat.json>).');
  }
  if (CONTROL_CHAR_RE.test(targetPathRaw)) {
    throw new Error('Refusing target path containing NUL or ASCII control characters.');
  }
  if (targetPathRaw.startsWith('-')) {
    throw new Error(`Refusing target path starting with '-': ${targetPathRaw}`);
  }

  const cwd = resolve(options.cwd ?? process.cwd());
  const absTarget = resolve(cwd, targetPathRaw);
  if (options.root !== undefined) {
    if (typeof options.root !== 'string' || options.root.trim().length === 0 || CONTROL_CHAR_RE.test(options.root)) {
      throw new Error('Invalid --root directory path.');
    }
  }
  const rootDir = resolveCanonicalPath(options.root ? resolve(cwd, options.root) : dirname(absTarget));

  if (options.root && (!existsSync(rootDir) || !statSync(rootDir).isDirectory())) {
    throw new Error(`--root directory not found: '${rootDir}'.`);
  }
  if (!isPathWithinRoot(absTarget, rootDir)) {
    throw new Error(
      `Refusing inspect target escaping --root boundary (${rootDir}): ${absTarget}`,
    );
  }
  if (!existsSync(absTarget) || !statSync(absTarget).isFile()) {
    throw new Error(`Inspect target file not found: '${absTarget}'.`);
  }

  const apis = await loadCookerOracleApis({
    rootDir,
    cwd,
    env: options.env,
  });
  const rawBytes = readFileSync(absTarget);
  const lower = absTarget.toLowerCase();

  let rawDiags = [];
  let summary = {};

  if (lower.endsWith('.ktx2')) {
    const ktx2Info = apis.inspectKtx2File(absTarget);
    summary = {
      kind: 'ktx2',
      targetPath: absTarget,
      rootDir,
      ...ktx2Info,
      ot: [],
    };
  } else if (lower.endsWith('.vat.json')) {
    let parsedVat;
    try {
      parsedVat = JSON.parse(rawBytes.toString('utf8'));
      assertNoPrototypePollution(parsedVat, absTarget);
    } catch (err) {
      throw new Error(
        `Failed to parse VAT JSON '${absTarget}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const baseDir = dirname(absTarget);
    const checkVatRefWithinRoot = (relRef, label) => {
      if (typeof relRef !== 'string' || relRef.length === 0) return;
      const absRef = resolve(baseDir, relRef);
      if (!isPathWithinRoot(absRef, rootDir)) {
        throw new Error(
          `Refusing VAT ${label} escaping --root boundary (${rootDir}): ${absRef}`,
        );
      }
    };
    checkVatRefWithinRoot(parsedVat?.mesh?.file, 'mesh');
    checkVatRefWithinRoot(parsedVat?.textures?.position?.file, 'position texture');
    checkVatRefWithinRoot(parsedVat?.textures?.normal?.file, 'normal texture');
    if (parsedVat?.lod1) {
      checkVatRefWithinRoot(parsedVat.lod1?.mesh?.file, 'lod1 mesh');
      checkVatRefWithinRoot(parsedVat.lod1?.textures?.position?.file, 'lod1 position texture');
      checkVatRefWithinRoot(parsedVat.lod1?.textures?.normal?.file, 'lod1 normal texture');
    }

    try {
      const vatSchema = loadSchema('gerry-vat.v1.schema.json', {
        rootDir,
        cwd,
        env: options.env,
      });
      const schemaRes = validateAgainstSchema(parsedVat, vatSchema, {
        unknownPropertySeverity: 'warn',
      });
      rawDiags.push(...schemaRes.diagnostics);
    } catch {
      // ignore if schema unavailable
    }

    let vatInfo = null;
    try {
      vatInfo = await apis.inspectVatFile(absTarget);
    } catch (err) {
      rawDiags.push({
        code: 'GE_INSPECT_VAT_ERROR',
        severity: 'error',
        path: absTarget,
        message: err instanceof Error ? err.message : String(err),
      });
    }
    summary = {
      kind: 'vat',
      targetPath: absTarget,
      rootDir,
      ...(vatInfo ?? {
        schema: parsedVat?.schema ?? null,
        mesh: parsedVat?.mesh ?? null,
        clips: Array.isArray(parsedVat?.clips) ? parsedVat.clips : [],
      }),
      ot: [],
    };
  } else if (lower.endsWith('.glb')) {
    const glb = apis.extractGlbBoundsZeroDep(rawBytes);
    rawDiags = glb.warnings.map((w) => ({
      code: 'GE_INSPECT_GLB_BOUNDS',
      severity: 'warn',
      path: absTarget,
      message: w,
    }));
    const ot = finalizeOtTable(
      glb.boxes.map((b) => ({
        id: `glb:${b.name}#${b.nodeIndex}_${b.primitiveIndex}`,
        kind: 'glb-mesh',
        worldAabbMin: b.worldAabbMin,
        worldAabbMax: b.worldAabbMax,
        center: b.center,
        extents: b.extents,
        gcolOverlapRatio: null,
      })),
    );
    summary = {
      kind: 'glb',
      targetPath: absTarget,
      rootDir,
      nodeCount: glb.nodes.length,
      meshCount: glb.meshes.length,
      boxCount: glb.boxes.length,
      overallAabbMin: roundVec3(glb.overallAabbMin),
      overallAabbMax: roundVec3(glb.overallAabbMax),
      ot,
    };
  } else if (lower.endsWith('.gcol')) {
    const sidecarPath = `${absTarget}.json`;
    let sidecar = null;
    if (isPathWithinRoot(sidecarPath, rootDir) && existsSync(sidecarPath)) {
      try {
        sidecar = JSON.parse(readFileSync(sidecarPath, 'utf8'));
        assertNoPrototypePollution(sidecar, sidecarPath);
      } catch {
        // ignore broken optional sidecar
      }
    }
    const { header, shapes } = parseGcolShapesDetailed(rawBytes, sidecar, apis);
    for (let i = 0; i < shapes.length; i++) {
      const a = shapes[i];
      if (a.isSensor || a.startDisabled) continue;
      const volA = aabbVolume(a.worldAabbMin, a.worldAabbMax);
      if (volA <= 1e-6) continue;
      for (let j = i + 1; j < shapes.length; j++) {
        const b = shapes[j];
        if (b.isSensor || b.startDisabled) continue;
        const pen = satObbOverlapDepth(a.obb, b.obb);
        if (pen <= OVERLAP_MIN_DEPTH_M) continue;
        const volB = aabbVolume(b.worldAabbMin, b.worldAabbMax);
        const ovVol = aabbIntersectionVolume(a.worldAabbMin, a.worldAabbMax, b.worldAabbMin, b.worldAabbMax, 0);
        const ratio = ovVol / Math.max(1e-6, Math.min(volA, volB));
        if (ratio > OVERLAP_MIN_RATIO) {
          rawDiags.push({
            code: 'GE_INSPECT_STATIC_OVERLAP',
            severity: 'warn',
            path: '/collision',
            message: `Static GCOL overlap between '${a.id}' and '${b.id}' (penetration=${cleanNum(pen, 3)}m, overlap=${Math.round(ratio * 100)}%).`,
          });
        }
      }
    }
    const ot = finalizeOtTable(
      shapes.map((s) => ({
        id: s.id,
        kind: 'gcol-shape',
        worldAabbMin: s.worldAabbMin,
        worldAabbMax: s.worldAabbMax,
        center: s.center,
        extents: s.extents,
        gcolOverlapRatio: 1,
      })),
    );
    summary = {
      kind: 'gcol',
      targetPath: absTarget,
      rootDir,
      dim: (header.flags & apis.gcolConst.GCOL_FLAG_DIM2) !== 0 ? 2 : 3,
      shapeCount: header.shapeCount,
      totalBytes: header.totalBytes,
      overallAabbMin: roundVec3(header.worldAabbMin),
      overallAabbMax: roundVec3(header.worldAabbMax),
      ot,
    };
  } else if (lower.endsWith('.gscnb')) {
    const unpacked = apis.unpackSceneBundle(rawBytes);
    const out = inspectScenePayload({
      scene: unpacked.manifest,
      sceneDir: rootDir,
      rootDir,
      bundleReader: unpacked,
      options,
      apis,
    });
    rawDiags = out.diagnostics;
    summary = {
      ...out.summary,
      targetPath: absTarget,
      bundleEntries: unpacked.entries.length,
    };
  } else {
    let parsedScene;
    try {
      parsedScene = JSON.parse(rawBytes.toString('utf8'));
      assertNoPrototypePollution(parsedScene, absTarget);
    } catch (err) {
      throw new Error(
        `Failed to parse scene JSON '${absTarget}': ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const out = inspectScenePayload({
      scene: parsedScene,
      sceneDir: dirname(absTarget),
      rootDir,
      bundleReader: null,
      options,
      apis,
    });
    rawDiags = out.diagnostics;
    summary = {
      ...out.summary,
      targetPath: absTarget,
      scenePath: absTarget,
    };
  }

  return filterAndBoundInspectResult({
    rawDiags,
    baseSummary: summary,
    options,
    rootDir,
  });
}

function parseInspectArgs(args) {
  let root;
  let manifest;
  let compact = false;
  let allBounds = false;
  let maxBounds;
  let entity;
  let kind;
  let aabb;
  let strict = false;
  let timing = false;
  let json = false;
  let quiet = false;
  let help = false;
  const positionals = [];
  let afterDoubleDash = false;

  for (let i = 0; i < args.length; i++) {
    const raw = args[i];
    if (!afterDoubleDash && raw === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (afterDoubleDash) {
      positionals.push(raw);
      continue;
    }
    if (raw === '--help' || raw === '-h') {
      help = true;
      continue;
    }
    if (raw === '--json') {
      json = true;
      continue;
    }
    if (raw === '--timing') {
      timing = true;
      continue;
    }
    if (raw === '--strict') {
      strict = true;
      continue;
    }
    if (raw === '--compact') {
      compact = true;
      continue;
    }
    if (raw === '--all-bounds') {
      allBounds = true;
      maxBounds = Infinity;
      continue;
    }
    if (raw === '--quiet' || raw === '-q') {
      quiet = true;
      continue;
    }
    const eqIdx = raw.indexOf('=');
    const flag = eqIdx > 0 && raw.startsWith('--') ? raw.slice(0, eqIdx) : raw;
    const inlineVal = eqIdx > 0 && raw.startsWith('--') ? raw.slice(eqIdx + 1) : undefined;
    if (flag === '--root') {
      const val = inlineVal !== undefined ? inlineVal : args[++i];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing or invalid directory path for --root.');
      }
      root = val;
      continue;
    }
    if (flag === '--manifest') {
      const val = inlineVal !== undefined ? inlineVal : args[++i];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing or invalid file path for --manifest.');
      }
      manifest = val;
      continue;
    }
    if (flag === '--max-bounds') {
      const val = inlineVal !== undefined ? inlineVal : args[++i];
      if (val === undefined || !/^\d+$/.test(val)) {
        throw new Error(`Invalid non-negative integer value for --max-bounds: '${String(val)}'.`);
      }
      maxBounds = Number(val);
      allBounds = false;
      continue;
    }
    if (flag === '--entity') {
      const val = inlineVal !== undefined ? inlineVal : args[++i];
      if (!val || val.startsWith('--')) {
        throw new Error('Missing or invalid id for --entity.');
      }
      entity = val;
      continue;
    }
    if (flag === '--kind') {
      const val = inlineVal !== undefined ? inlineVal : args[++i];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing or invalid kind for --kind.');
      }
      kind = val;
      continue;
    }
    if (flag === '--aabb') {
      const val = inlineVal !== undefined ? inlineVal : args[++i];
      if (!val || (val.startsWith('-') && !/^-\d/.test(val))) {
        throw new Error('Missing or invalid bounds for --aabb.');
      }
      aabb = parseAabbFilter(val);
      continue;
    }
    if (raw.startsWith('-')) {
      throw new Error(`Unknown flag '${raw}' for 'gerry inspect'.`);
    }
    positionals.push(raw);
  }

  return {
    root,
    manifest,
    compact,
    allBounds,
    maxBounds,
    entity,
    kind,
    aabb,
    strict,
    timing,
    json,
    quiet,
    help,
    positionals,
  };
}

export async function runInspectCommand(argv, options = {}) {
  const startedAt = performance.now();
  const wantsJsonFallback = argv.includes('--json') || Boolean(options.json);
  const wantsTimingFallback = argv.includes('--timing') || Boolean(options.timing);

  let parsed;
  try {
    parsed = parseInspectArgs(argv);
    if (parsed.help || parsed.positionals.length === 0) {
      if (!options.quiet && !parsed.json) {
        console.log(
          'Usage: gerry inspect <scene.gscene.json|.gscnb|.glb|.gcol|.ktx2|.vat.json> [--root <dir>] [--manifest <path>] [--entity <id>] [--kind <kind>] [--aabb <minX,minY,minZ,maxX,maxY,maxZ>] [--compact] [--max-bounds <N> | --all-bounds] [--strict] [--timing] [--json]',
        );
      }
      if (parsed.help) return EXIT_OK;
      throw new Error('Missing inspect target (<scene.gscene.json|.gscnb|.glb|.gcol|.ktx2|.vat.json>).');
    }
    if (parsed.positionals.length !== 1) {
      throw new Error(
        `'gerry inspect' expects exactly 1 target path, got ${parsed.positionals.length}.`,
      );
    }

    const result = await inspectAssetOrScene(parsed.positionals[0], {
      cwd: options.cwd,
      root: parsed.root,
      manifest: parsed.manifest,
      compact: parsed.compact,
      allBounds: parsed.allBounds,
      maxBounds: parsed.maxBounds,
      entity: parsed.entity,
      kind: parsed.kind,
      aabb: parsed.aabb,
      strict: parsed.strict || options.strict,
    });

    if (parsed.json || options.json) {
      printCliJsonEnvelope({
        command: 'inspect',
        ok: result.ok,
        summary: result.summary,
        diagnostics: result.diagnostics,
        timing: Boolean(parsed.timing || options.timing),
        durationMs: performance.now() - startedAt,
        baseDir: result.rootDir,
      });
    } else if (!parsed.quiet && !options.quiet) {
      const otLabel = Array.isArray(result.summary.ot)
        ? `${result.summary.ot.length}/${result.summary.otTotalCount}`
        : `compact (${result.summary.otTotalCount} total)`;
      console.log(
        `[gerry] Inspected ${result.summary.kind} (ok=${result.ok}, errors=${result.errorCount}, warnings=${result.warningCount}, ot=${otLabel}).`,
      );
      for (const d of result.diagnostics) {
        console.log(`  [${d.severity.toUpperCase()}] ${d.code} (${d.path}): ${d.message}`);
      }
    }
    return result.ok ? EXIT_OK : EXIT_ERROR;
  } catch (err) {
    if (parsed?.json || wantsJsonFallback) {
      printCliJsonEnvelope({
        command: 'inspect',
        ok: false,
        summary: null,
        diagnostics: [
          {
            code: 'GE_INSPECT_ERROR',
            severity: 'error',
            path: '/',
            message: err instanceof Error ? err.message : String(err),
          },
        ],
        timing: Boolean(parsed?.timing || wantsTimingFallback),
        durationMs: performance.now() - startedAt,
        baseDir: parsed?.root ? resolve(options.cwd ?? process.cwd(), parsed.root) : options.cwd ?? process.cwd(),
      });
      return EXIT_ERROR;
    }
    throw err;
  }
}

export { satObbOverlapDepth };
