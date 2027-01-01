/**
 * Deterministic GCOL v1 binary container encoder, manifest emitter, and inspector.
 *
 * Binary layout matches `crates/gerry-abi/src/collision.rs` and `packages/abi/src/index.ts`
 * byte-for-byte, including the whole-blob FNV-1a-64 hash at `@48..56`.
 */
import {
  GCOL_BOX_BYTES,
  GCOL_FLAG_DETERMINISTIC_COOK,
  GCOL_FLAG_DIM2,
  GCOL_HEADER_BYTES,
  GCOL_MAGIC,
  GCOL_MATERIAL_BYTES,
  GCOL_MAX_BLOB_BYTES,
  GCOL_MAX_MATERIALS,
  GCOL_MAX_SHAPES,
  GCOL_MAX_TRIS_DESKTOP,
  GCOL_MAX_TRIS_MOBILE,
  GCOL_NO_BOX_REF,
  GCOL_SECTION_ENTRY_BYTES,
  GCOL_SHAPE_BYTES,
  GCOL_VERSION_MAJOR,
  GCOL_VERSION_MINOR,
  GcolSectionTag,
  GcolShapeKind,
  compareStringsLex,
  fnv1a32,
  fnv1a64GcolBlob,
  froundClean,
} from './constants.mjs';

function align16(n) {
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new RangeError(`align16 expected non-negative integer, got ${n}`);
  }
  return Math.ceil(n / 16) * 16;
}

function shapeKindLabel(kind) {
  switch (kind) {
    case GcolShapeKind.Box:
      return 'box';
    case GcolShapeKind.Trimesh:
      return 'trimesh';
    case GcolShapeKind.Hull:
      return 'hull';
    case GcolShapeKind.Polyline2D:
      return 'polyline2d';
    case GcolShapeKind.ConvexPoly2D:
      return 'convex_poly2d';
    default:
      return `unknown(${kind})`;
  }
}

/**
 * Encodes shapes and materials into a deterministic `GCOL v1` binary blob and JSON manifest.
 */
export function buildGcolArtifacts(rawShapes, materialTable, options = {}) {
  const dim = options.dim ?? 3;
  const profile = options.profile ?? 'desktop';
  const warnings = [...(options.warnings ?? [])];

  if (dim !== 2 && dim !== 3) {
    throw new Error(`Invalid --dim ${dim}; expected 2 or 3.`);
  }
  if (profile !== 'desktop' && profile !== 'mobile') {
    throw new Error(`Invalid --profile '${profile}'; expected desktop or mobile.`);
  }
  if (!Array.isArray(rawShapes) || rawShapes.length === 0) {
    throw new Error('Cannot build GCOL blob with 0 shapes.');
  }

  // Deterministic ordering by node name UTF-8 bytes then original order
  const shapes = rawShapes
    .map((s, idx) => ({ s, idx }))
    .sort((a, b) => {
      const cmp = compareStringsLex(a.s.name, b.s.name);
      return cmp !== 0 ? cmp : a.idx - b.idx;
    })
    .map((entry) => entry.s);

  if (shapes.length > GCOL_MAX_SHAPES) {
    throw new Error(
      `Shape count (${shapes.length}) exceeds GCOL_MAX_SHAPES (${GCOL_MAX_SHAPES}).`,
    );
  }
  if (shapes.length >= GCOL_MAX_SHAPES * 0.5) {
    warnings.push(
      `Shape count (${shapes.length}) reached >= 50% of GCOL_MAX_SHAPES (${GCOL_MAX_SHAPES}).`,
    );
  }

  const maxTris = profile === 'mobile' ? GCOL_MAX_TRIS_MOBILE : GCOL_MAX_TRIS_DESKTOP;
  let totalTris = 0;
  let totalVerts = 0;
  let totalIndices = 0;
  let boxCount = 0;
  let trimeshCount = 0;
  let hullCount = 0;
  let poly2dCount = 0;
  let polyline2dCount = 0;

  const seenNameHashes = new Map();
  const usedMatNames = new Set();
  const usedGroupNames = new Set();

  for (const s of shapes) {
    const nameHash = fnv1a32(s.name);
    const prevName = seenNameHashes.get(nameHash);
    if (prevName !== undefined) {
      throw new Error(
        `Shape name/hash collision between '${prevName}' and '${s.name}' (FNV-1a-32 0x${nameHash.toString(16).padStart(8, '0')}).`,
      );
    }
    seenNameHashes.set(nameHash, s.name);

    usedMatNames.add(s.materialName);
    if (s.groupName) usedGroupNames.add(s.groupName);

    totalTris += s.triCount ?? 0;
    const vertStride = dim === 2 ? 2 : 3;
    const vCount = s.vertices ? s.vertices.length / vertStride : 0;
    totalVerts += vCount;
    totalIndices += s.indices ? s.indices.length : 0;

    if (s.kind === GcolShapeKind.Box) boxCount++;
    else if (s.kind === GcolShapeKind.Trimesh) trimeshCount++;
    else if (s.kind === GcolShapeKind.Hull) hullCount++;
    else if (s.kind === GcolShapeKind.ConvexPoly2D) poly2dCount++;
    else if (s.kind === GcolShapeKind.Polyline2D) polyline2dCount++;
  }

  if (totalTris > maxTris) {
    throw new Error(
      `Total triangle count (${totalTris}) exceeds ${profile} limit (${maxTris}).`,
    );
  }
  if (totalTris > 0 && totalTris >= maxTris * 0.5) {
    warnings.push(
      `Total triangle count (${totalTris}) reached >= 50% of ${profile} limit (${maxTris}).`,
    );
  }

  const sortedMatNames = Array.from(usedMatNames).sort(compareStringsLex);
  if (sortedMatNames.length > GCOL_MAX_MATERIALS) {
    throw new Error(
      `Material count (${sortedMatNames.length}) exceeds GCOL_MAX_MATERIALS (${GCOL_MAX_MATERIALS}).`,
    );
  }
  const matNameToId = new Map();
  const compiledMaterials = sortedMatNames.map((name, idx) => {
    const mat = materialTable.get(name);
    if (!mat) {
      throw new Error(`Missing material preset '${name}'.`);
    }
    matNameToId.set(name, idx);
    return mat;
  });

  const sortedGroupNames = Array.from(usedGroupNames).sort(compareStringsLex);
  if (sortedGroupNames.length > 65535) {
    throw new Error(`Toggle group count (${sortedGroupNames.length}) exceeds u16 limit.`);
  }
  const groupNameToId = new Map();
  const groupMapObj = {};
  sortedGroupNames.forEach((gName, idx) => {
    const id = idx + 1;
    groupNameToId.set(gName, id);
    groupMapObj[gName] = id;
  });

  // Compute global world AABB
  let wMinX = Infinity, wMinY = Infinity, wMinZ = Infinity;
  let wMaxX = -Infinity, wMaxY = -Infinity, wMaxZ = -Infinity;
  for (const s of shapes) {
    if (s.aabbMin[0] < wMinX) wMinX = s.aabbMin[0];
    if (s.aabbMin[1] < wMinY) wMinY = s.aabbMin[1];
    if (s.aabbMin[2] < wMinZ) wMinZ = s.aabbMin[2];
    if (s.aabbMax[0] > wMaxX) wMaxX = s.aabbMax[0];
    if (s.aabbMax[1] > wMaxY) wMaxY = s.aabbMax[1];
    if (s.aabbMax[2] > wMaxZ) wMaxZ = s.aabbMax[2];
  }
  if (dim === 2) {
    wMinZ = 0;
    wMaxZ = 0;
  }

  // Build individual section payloads (in canonical tag order: MATL, SHAP, BOXS, VERT, INDX)
  const matlBytes = new Uint8Array(compiledMaterials.length * GCOL_MATERIAL_BYTES);
  const matlDv = new DataView(matlBytes.buffer);
  for (let i = 0; i < compiledMaterials.length; i++) {
    const m = compiledMaterials[i];
    const base = i * GCOL_MATERIAL_BYTES;
    matlDv.setUint16(base + 0, m.absorptionU16, true);
    matlDv.setUint16(base + 2, m.tauMm, true);
    matlDv.setUint8(base + 4, m.frictionU8);
    matlDv.setUint8(base + 5, m.restitutionU8);
    matlDv.setUint8(base + 6, m.surfaceClass);
    matlDv.setUint8(base + 7, m.matFlags);
    matlDv.setUint32(base + 8, m.nameHash, true);
    matlDv.setUint32(base + 12, 0, true);
  }

  const shapBytes = new Uint8Array(shapes.length * GCOL_SHAPE_BYTES);
  const shapDv = new DataView(shapBytes.buffer);
  const boxsBytes = new Uint8Array(boxCount * GCOL_BOX_BYTES);
  const boxsDv = new DataView(boxsBytes.buffer);
  const vertFloatCount = dim === 2 ? 2 : 3;
  const vertBytes = new Uint8Array(totalVerts * vertFloatCount * 4);
  const vertDv = new DataView(vertBytes.buffer);
  const indxBytes = new Uint8Array(totalIndices * 2);
  const indxDv = new DataView(indxBytes.buffer);

  let boxCursor = 0;
  let vertCursor = 0;
  let indxCursor = 0;
  const manifestShapes = [];

  for (let i = 0; i < shapes.length; i++) {
    const s = shapes[i];
    const nameHash = fnv1a32(s.name);
    const materialId = matNameToId.get(s.materialName);
    const groupId = s.groupName ? groupNameToId.get(s.groupName) : 0;

    let boxRef = GCOL_NO_BOX_REF;
    if (s.kind === GcolShapeKind.Box) {
      boxRef = boxCursor++;
      const bBase = boxRef * GCOL_BOX_BYTES;
      boxsDv.setFloat32(bBase + 0, froundClean(s.box.center[0]), true);
      boxsDv.setFloat32(bBase + 4, froundClean(s.box.center[1]), true);
      boxsDv.setFloat32(bBase + 8, froundClean(s.box.center[2]), true);
      boxsDv.setFloat32(bBase + 12, froundClean(s.box.halfExtents[0]), true);
      boxsDv.setFloat32(bBase + 16, froundClean(s.box.halfExtents[1]), true);
      boxsDv.setFloat32(bBase + 20, froundClean(s.box.halfExtents[2]), true);
      boxsDv.setFloat32(bBase + 24, froundClean(s.box.quatXyzw[0]), true);
      boxsDv.setFloat32(bBase + 28, froundClean(s.box.quatXyzw[1]), true);
      boxsDv.setFloat32(bBase + 32, froundClean(s.box.quatXyzw[2]), true);
      boxsDv.setFloat32(bBase + 36, froundClean(s.box.quatXyzw[3]), true);
      boxsDv.setFloat32(bBase + 40, froundClean(s.box.angleRad ?? 0), true);
      boxsDv.setUint32(bBase + 44, 0, true);
    }

    const vertFirst = vertCursor;
    const vertCount = s.vertices ? s.vertices.length / vertFloatCount : 0;
    for (let v = 0; v < vertCount; v++) {
      for (let c = 0; c < vertFloatCount; c++) {
        vertDv.setFloat32(
          (vertCursor * vertFloatCount + c) * 4,
          froundClean(s.vertices[v * vertFloatCount + c]),
          true,
        );
      }
      vertCursor++;
    }

    const idxFirst = indxCursor;
    const idxCount = s.indices ? s.indices.length : 0;
    for (let k = 0; k < idxCount; k++) {
      indxDv.setUint16((indxCursor + k) * 2, s.indices[k], true);
    }
    indxCursor += idxCount;

    const sBase = i * GCOL_SHAPE_BYTES;
    shapDv.setUint32(sBase + 0, nameHash, true);
    shapDv.setUint8(sBase + 4, s.kind);
    shapDv.setUint8(sBase + 5, materialId);
    shapDv.setUint16(sBase + 6, s.flags, true);
    shapDv.setUint16(sBase + 8, groupId, true);
    shapDv.setUint16(sBase + 10, s.thicknessOverrideMm ?? 0, true);
    shapDv.setUint32(sBase + 12, 0, true);
    shapDv.setFloat32(sBase + 16, froundClean(s.aabbMin[0]), true);
    shapDv.setFloat32(sBase + 20, froundClean(s.aabbMin[1]), true);
    shapDv.setFloat32(sBase + 24, froundClean(s.aabbMin[2]), true);
    shapDv.setFloat32(sBase + 28, froundClean(s.aabbMax[0]), true);
    shapDv.setFloat32(sBase + 32, froundClean(s.aabbMax[1]), true);
    shapDv.setFloat32(sBase + 36, froundClean(s.aabbMax[2]), true);
    shapDv.setUint32(sBase + 40, vertFirst, true);
    shapDv.setUint32(sBase + 44, vertCount, true);
    shapDv.setUint32(sBase + 48, idxFirst, true);
    shapDv.setUint32(sBase + 52, idxCount, true);
    shapDv.setUint32(sBase + 56, boxRef, true);
    shapDv.setUint32(sBase + 60, 0, true);

    manifestShapes.push({
      name: s.name,
      nameHash: `0x${nameHash.toString(16).padStart(8, '0')}`,
      kind: shapeKindLabel(s.kind),
      material: s.materialName,
      group: s.groupName || null,
      groupId,
      flags: s.flags,
      tris: s.triCount ?? 0,
      verts: vertCount,
    });
  }

  // Assemble sections in canonical GCOL v1 order: MATL, SHAP, [BOXS], [VERT], [INDX]
  const sections = [
    { tag: GcolSectionTag.Matl, count: compiledMaterials.length, data: matlBytes },
    { tag: GcolSectionTag.Shap, count: shapes.length, data: shapBytes },
  ];
  if (boxCount > 0) {
    sections.push({ tag: GcolSectionTag.Boxs, count: boxCount, data: boxsBytes });
  }
  if (totalVerts > 0) {
    sections.push({ tag: GcolSectionTag.Vert, count: totalVerts, data: vertBytes });
  }
  if (totalIndices > 0) {
    sections.push({ tag: GcolSectionTag.Indx, count: totalIndices, data: indxBytes });
  }

  const dirEnd = GCOL_HEADER_BYTES + sections.length * GCOL_SECTION_ENTRY_BYTES;
  let writeCursor = align16(dirEnd);
  const placements = [];
  for (const sec of sections) {
    placements.push({
      tag: sec.tag,
      offset: writeCursor,
      size: sec.data.byteLength,
      count: sec.count,
      data: sec.data,
    });
    writeCursor = align16(writeCursor + sec.data.byteLength);
  }

  const totalBytes = writeCursor;
  if (totalBytes > GCOL_MAX_BLOB_BYTES) {
    throw new Error(
      `GCOL blob size (${totalBytes} B) exceeds GCOL_MAX_BLOB_BYTES (${GCOL_MAX_BLOB_BYTES} B).`,
    );
  }
  if (totalBytes >= GCOL_MAX_BLOB_BYTES * 0.5) {
    warnings.push(
      `GCOL blob size (${totalBytes} B) reached >= 50% of 4 MiB limit.`,
    );
  }

  const blob = new Uint8Array(totalBytes);
  const dv = new DataView(blob.buffer);

  const headerFlags =
    (dim === 2 ? GCOL_FLAG_DIM2 : 0) | GCOL_FLAG_DETERMINISTIC_COOK;
  const cookInfo = fnv1a32(`gcol-v1:dim=${dim}:profile=${profile}`);

  dv.setUint32(0, GCOL_MAGIC, true);
  dv.setUint16(4, GCOL_VERSION_MAJOR, true);
  dv.setUint16(6, GCOL_VERSION_MINOR, true);
  dv.setUint32(8, headerFlags, true);
  dv.setUint16(12, sections.length, true);
  dv.setUint16(14, GCOL_HEADER_BYTES, true);
  dv.setUint32(16, totalBytes, true);
  dv.setUint32(20, shapes.length, true);
  dv.setFloat32(24, froundClean(wMinX), true);
  dv.setFloat32(28, froundClean(wMinY), true);
  dv.setFloat32(32, froundClean(wMinZ), true);
  dv.setFloat32(36, froundClean(wMaxX), true);
  dv.setFloat32(40, froundClean(wMaxY), true);
  dv.setFloat32(44, froundClean(wMaxZ), true);
  // Leave @48..56 zeroed during hash calculation
  dv.setUint32(56, cookInfo, true);
  dv.setUint32(60, 0, true);

  for (let i = 0; i < placements.length; i++) {
    const p = placements[i];
    const dirBase = GCOL_HEADER_BYTES + i * GCOL_SECTION_ENTRY_BYTES;
    dv.setUint32(dirBase + 0, p.tag, true);
    dv.setUint32(dirBase + 4, p.offset, true);
    dv.setUint32(dirBase + 8, p.size, true);
    dv.setUint32(dirBase + 12, p.count, true);
    blob.set(p.data, p.offset);
  }

  // Canonical whole-blob FNV-1a-64 hash with @48..56 zeroed
  const payloadHash = fnv1a64GcolBlob(blob);
  dv.setBigUint64(48, payloadHash, true);

  const hashLo = Number(payloadHash & 0xffff_ffffn);
  const hashHi = Number((payloadHash >> 32n) & 0xffff_ffffn);

  const manifest = {
    schema: 'gerry.gcol/1',
    dim,
    profile,
    hash: `0x${payloadHash.toString(16).padStart(16, '0')}`,
    hashLo,
    hashHi,
    totalBytes,
    counts: {
      shapes: shapes.length,
      boxes: boxCount,
      trimeshes: trimeshCount,
      hulls: hullCount,
      convexPolys2D: poly2dCount,
      polylines2D: polyline2dCount,
      tris: totalTris,
      verts: totalVerts,
      indices: totalIndices,
      materials: compiledMaterials.length,
    },
    worldAabb: {
      min: [froundClean(wMinX), froundClean(wMinY), froundClean(wMinZ)],
      max: [froundClean(wMaxX), froundClean(wMaxY), froundClean(wMaxZ)],
    },
    materials: compiledMaterials.map((m, idx) => ({
      id: idx,
      name: m.name,
      nameHash: `0x${m.nameHash.toString(16).padStart(8, '0')}`,
    })),
    groups: groupMapObj,
    shapes: manifestShapes,
    warnings,
  };

  return { blob, manifest };
}

const GCOL_SECTION_ORDER = new Map([
  [GcolSectionTag.Matl, 0],
  [GcolSectionTag.Shap, 1],
  [GcolSectionTag.Boxs, 2],
  [GcolSectionTag.Vert, 3],
  [GcolSectionTag.Indx, 4],
  [GcolSectionTag.Grid, 5],
]);

/**
 * Parses and validates a GCOL v1 binary buffer (for test parity and inspection).
 */
export function inspectGcolBuffer(blob) {
  if (!(blob instanceof Uint8Array) || blob.byteLength < GCOL_HEADER_BYTES) {
    throw new Error('Invalid GCOL blob: too small for 64-byte header.');
  }
  if (blob.byteLength > GCOL_MAX_BLOB_BYTES) {
    throw new Error(
      `Invalid GCOL blob: size ${blob.byteLength} B exceeds GCOL_MAX_BLOB_BYTES (${GCOL_MAX_BLOB_BYTES} B).`,
    );
  }
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const magic = dv.getUint32(0, true);
  if (magic !== GCOL_MAGIC) {
    throw new Error(`Invalid GCOL magic: 0x${magic.toString(16)}.`);
  }
  const versionMajor = dv.getUint16(4, true);
  if (versionMajor !== GCOL_VERSION_MAJOR) {
    throw new Error(
      `Unsupported GCOL versionMajor (${versionMajor}); expected ${GCOL_VERSION_MAJOR}.`,
    );
  }
  const versionMinor = dv.getUint16(6, true);
  const flags = dv.getUint32(8, true);
  const sectionCount = dv.getUint16(12, true);
  const headerBytes = dv.getUint16(14, true);
  const totalBytes = dv.getUint32(16, true);
  const shapeCount = dv.getUint32(20, true);
  const storedHash = dv.getBigUint64(48, true);
  const reservedHeader = dv.getUint32(60, true);

  if (headerBytes < GCOL_HEADER_BYTES || headerBytes > blob.byteLength) {
    throw new Error(
      `Invalid GCOL headerBytes (${headerBytes}); expected [${GCOL_HEADER_BYTES}, ${blob.byteLength}].`,
    );
  }
  if (totalBytes !== blob.byteLength) {
    throw new Error(`GCOL totalBytes (${totalBytes}) !== buffer length (${blob.byteLength}).`);
  }
  if (sectionCount > 16) {
    throw new Error(`Invalid GCOL sectionCount (${sectionCount}); max is 16.`);
  }
  const dirEnd = headerBytes + sectionCount * GCOL_SECTION_ENTRY_BYTES;
  if (dirEnd > blob.byteLength) {
    throw new Error(
      `GCOL section directory overflows blob (${dirEnd} > ${blob.byteLength}).`,
    );
  }
  if (versionMinor === 0 && reservedHeader !== 0) {
    throw new Error(`Invalid GCOL v1.0 header reserved word: 0x${reservedHeader.toString(16)}.`);
  }
  const computedHash = fnv1a64GcolBlob(blob);
  if (storedHash !== computedHash) {
    throw new Error(
      `GCOL payload hash mismatch: stored=0x${storedHash.toString(16)}, computed=0x${computedHash.toString(16)}.`,
    );
  }

  const sections = [];
  let prevRank = -1;
  let prevEnd = dirEnd;
  let matlSec = null;
  let shapSec = null;
  let boxsSec = null;
  let vertSec = null;
  let indxSec = null;
  const isDim2 = (flags & GCOL_FLAG_DIM2) !== 0;

  for (let i = 0; i < sectionCount; i++) {
    const base = headerBytes + i * GCOL_SECTION_ENTRY_BYTES;
    const tag = dv.getUint32(base, true);
    const offset = dv.getUint32(base + 4, true);
    const size = dv.getUint32(base + 8, true);
    const count = dv.getUint32(base + 12, true);

    if ((offset & 15) !== 0 || offset < prevEnd || offset + size > blob.byteLength) {
      throw new Error(
        `Invalid GCOL section[${i}] bounds (offset=${offset}, size=${size}, prevEnd=${prevEnd}, total=${blob.byteLength}).`,
      );
    }
    prevEnd = offset + size;

    const rank = GCOL_SECTION_ORDER.get(tag);
    if (rank === undefined) {
      if (versionMinor === 0) {
        throw new Error(`Unknown GCOL v1.0 section tag 0x${tag.toString(16)} at index ${i}.`);
      }
    } else {
      if (rank <= prevRank) {
        throw new Error(`Invalid/out-of-order GCOL section tag 0x${tag.toString(16)} at index ${i}.`);
      }
      prevRank = rank;
    }

    const sec = { tag, offset, size, count };
    if (tag === GcolSectionTag.Matl) {
      if (count < 1 || count > GCOL_MAX_MATERIALS || size !== count * GCOL_MATERIAL_BYTES) {
        throw new Error(`Invalid GCOL MATL section (count=${count}, size=${size}).`);
      }
      matlSec = sec;
    } else if (tag === GcolSectionTag.Shap) {
      if (count > GCOL_MAX_SHAPES || count !== shapeCount || size !== count * GCOL_SHAPE_BYTES) {
        throw new Error(
          `Invalid GCOL SHAP section (count=${count}, shapeCount=${shapeCount}, size=${size}).`,
        );
      }
      shapSec = sec;
    } else if (tag === GcolSectionTag.Boxs) {
      if (size !== count * GCOL_BOX_BYTES) {
        throw new Error(`Invalid GCOL BOXS section (count=${count}, size=${size}).`);
      }
      boxsSec = sec;
    } else if (tag === GcolSectionTag.Vert) {
      const req = count * (isDim2 ? 8 : 12);
      if (size < req || size - req >= 16) {
        throw new Error(`Invalid GCOL VERT section (count=${count}, size=${size}, req=${req}).`);
      }
      vertSec = sec;
    } else if (tag === GcolSectionTag.Indx) {
      const req = count * 2;
      if (size < req || size - req >= 16) {
        throw new Error(`Invalid GCOL INDX section (count=${count}, size=${size}, req=${req}).`);
      }
      indxSec = sec;
    }
    sections.push(sec);
  }

  if (!matlSec || !shapSec) {
    throw new Error('Invalid GCOL blob: missing required MATL or SHAP section.');
  }
  const matlCount = matlSec.count;
  const boxsCount = boxsSec ? boxsSec.count : 0;
  const vertTotal = vertSec ? vertSec.count : 0;
  const indxTotal = indxSec ? indxSec.count : 0;

  for (let i = 0; i < shapSec.count; i++) {
    const sOff = shapSec.offset + i * GCOL_SHAPE_BYTES;
    const kind = blob[sOff + 4];
    const materialId = blob[sOff + 5];
    const vertFirst = dv.getUint32(sOff + 40, true);
    const vertCount = dv.getUint32(sOff + 44, true);
    const idxFirst = dv.getUint32(sOff + 48, true);
    const idxCount = dv.getUint32(sOff + 52, true);
    const boxRef = dv.getUint32(sOff + 56, true);
    if (materialId >= matlCount) {
      throw new Error(`Invalid GCOL shape[${i}] materialId (${materialId} >= ${matlCount}).`);
    }
    if (kind === GcolShapeKind.Box) {
      if (boxRef === GCOL_NO_BOX_REF || boxRef >= boxsCount) {
        throw new Error(`Invalid GCOL box shape[${i}] boxRef (${boxRef} >= ${boxsCount}).`);
      }
    } else {
      if (boxRef !== GCOL_NO_BOX_REF) {
        throw new Error(`Invalid GCOL non-box shape[${i}] expected GCOL_NO_BOX_REF, got ${boxRef}.`);
      }
      if (vertFirst + vertCount > vertTotal || idxFirst + idxCount > indxTotal) {
        throw new Error(
          `Invalid GCOL shape[${i}] mesh range (verts=${vertFirst}+${vertCount}/${vertTotal}, indx=${idxFirst}+${idxCount}/${indxTotal}).`,
        );
      }
    }
  }

  return {
    magic,
    versionMajor,
    versionMinor,
    flags,
    sectionCount,
    headerBytes,
    totalBytes,
    shapeCount,
    worldAabbMin: [
      dv.getFloat32(24, true),
      dv.getFloat32(28, true),
      dv.getFloat32(32, true),
    ],
    worldAabbMax: [
      dv.getFloat32(36, true),
      dv.getFloat32(40, true),
      dv.getFloat32(44, true),
    ],
    payloadHash: storedHash,
    cookInfo: dv.getUint32(56, true),
    sections,
  };
}
