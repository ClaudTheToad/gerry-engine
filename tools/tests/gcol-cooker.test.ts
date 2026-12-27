import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  GCOL_BOX_BYTES,
  GCOL_BOX_BYTE_OFFSETS,
  GCOL_FLAG_DETERMINISTIC_COOK,
  GCOL_FLAG_DIM2,
  GCOL_HEADER_BYTES,
  GCOL_HEADER_BYTE_OFFSETS,
  GCOL_MAGIC,
  GCOL_MATERIAL_BYTES,
  GCOL_MATERIAL_BYTE_OFFSETS,
  GCOL_MAT_FLAG_ENCLOSURE_WALL,
  GCOL_MAX_BLOB_BYTES,
  GCOL_MAX_HULL_VERTS,
  GCOL_MAX_MATERIALS,
  GCOL_MAX_SECTIONS,
  GCOL_MAX_SHAPES,
  GCOL_MAX_TRIS,
  GCOL_MAX_TRIS_MOBILE,
  GCOL_NO_BOX_REF,
  GCOL_SECTION_ENTRY_BYTES,
  GCOL_SECTION_ENTRY_BYTE_OFFSETS,
  GCOL_SHAPE_BYTES,
  GCOL_SHAPE_BYTE_OFFSETS,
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
  GCOL_VERSION_MAJOR,
  GCOL_VERSION_MINOR,
  GcolSectionTag,
  GcolShapeKind,
} from '@gerry-engine/abi';
import * as GcolConst from '../asset-cooker/gcol/constants.mjs';
import {
  DEFAULT_MATERIALS_PATH,
  computeConvexHull3D,
  cookCollision,
  fnv1a32,
  fnv1a64GcolBlob,
  greedyMergeIntGridRects,
  inspectGcolBuffer,
  partitionPolygonHertelMehlhorn,
} from '../asset-cooker/gcol/index.mjs';
import { parseGlb } from '../asset-cooker/gltf/read-glb.mjs';
import { buildProceduralCollisionGlb } from '../asset-cooker/gltf/synth-fixtures.mjs';
import {
  axisAngleQuat,
  loadMeshoptimizer,
  makeBoxMeshArrays,
  makeGridPlaneArrays,
  makeIcosphereArrays,
  makeLdtkFixtureProject,
  makeMeshoptCompressedBoxGlb,
  makeTiledFixtureMap,
  packGlbFromParts,
} from './fixtures/make-fixtures.js';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const CLI_PATH = resolve(REPO_ROOT, 'tools/asset-cooker/cli.mjs');

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function refRustGcolComputeBlobHash(blob: Uint8Array): bigint {
  // Exact port of `crates/gerry-abi/src/collision.rs::gcol_compute_blob_hash`
  let hash = 0xcbf29ce484222325n;
  const mask = 0xffff_ffff_ffff_ffffn;
  for (let i = 0; i < blob.length; i++) {
    const byte = i >= 48 && i < 56 ? 0 : blob[i]!;
    hash ^= BigInt(byte);
    hash = (hash * 0x00000100000001b3n) & mask;
  }
  return hash;
}

function parseGcolShapesAndBoxes(blob: Uint8Array) {
  const hdr = inspectGcolBuffer(blob);
  const dv = new DataView(blob.buffer, blob.byteOffset, blob.byteLength);
  const secMap = new Map(hdr.sections.map((s) => [s.tag, s]));

  const shapes: Array<{
    nameHash: number;
    kind: number;
    materialId: number;
    flags: number;
    groupId: number;
    thicknessOverrideMm: number;
    aabbMin: [number, number, number];
    aabbMax: [number, number, number];
    vertFirst: number;
    vertCount: number;
    idxFirst: number;
    idxCount: number;
    boxRef: number;
  }> = [];

  const shapSec = secMap.get(GcolSectionTag.Shap)!;
  for (let i = 0; i < shapSec.count; i++) {
    const base = shapSec.offset + i * GCOL_SHAPE_BYTES;
    shapes.push({
      nameHash: dv.getUint32(base + GCOL_SHAPE_BYTE_OFFSETS.nameHash, true),
      kind: dv.getUint8(base + GCOL_SHAPE_BYTE_OFFSETS.kind),
      materialId: dv.getUint8(base + GCOL_SHAPE_BYTE_OFFSETS.materialId),
      flags: dv.getUint16(base + GCOL_SHAPE_BYTE_OFFSETS.flags, true),
      groupId: dv.getUint16(base + GCOL_SHAPE_BYTE_OFFSETS.groupId, true),
      thicknessOverrideMm: dv.getUint16(base + GCOL_SHAPE_BYTE_OFFSETS.thicknessOverrideMm, true),
      aabbMin: [
        dv.getFloat32(base + GCOL_SHAPE_BYTE_OFFSETS.aabbMin, true),
        dv.getFloat32(base + GCOL_SHAPE_BYTE_OFFSETS.aabbMin + 4, true),
        dv.getFloat32(base + GCOL_SHAPE_BYTE_OFFSETS.aabbMin + 8, true),
      ],
      aabbMax: [
        dv.getFloat32(base + GCOL_SHAPE_BYTE_OFFSETS.aabbMax, true),
        dv.getFloat32(base + GCOL_SHAPE_BYTE_OFFSETS.aabbMax + 4, true),
        dv.getFloat32(base + GCOL_SHAPE_BYTE_OFFSETS.aabbMax + 8, true),
      ],
      vertFirst: dv.getUint32(base + GCOL_SHAPE_BYTE_OFFSETS.vertFirst, true),
      vertCount: dv.getUint32(base + GCOL_SHAPE_BYTE_OFFSETS.vertCount, true),
      idxFirst: dv.getUint32(base + GCOL_SHAPE_BYTE_OFFSETS.idxFirst, true),
      idxCount: dv.getUint32(base + GCOL_SHAPE_BYTE_OFFSETS.idxCount, true),
      boxRef: dv.getUint32(base + GCOL_SHAPE_BYTE_OFFSETS.boxRef, true),
    });
  }

  const boxes: Array<{
    center: [number, number, number];
    halfExtents: [number, number, number];
    quatXyzw: [number, number, number, number];
    angleRad: number;
  }> = [];
  const boxSec = secMap.get(GcolSectionTag.Boxs);
  if (boxSec) {
    for (let i = 0; i < boxSec.count; i++) {
      const base = boxSec.offset + i * GCOL_BOX_BYTES;
      boxes.push({
        center: [
          dv.getFloat32(base + GCOL_BOX_BYTE_OFFSETS.center, true),
          dv.getFloat32(base + GCOL_BOX_BYTE_OFFSETS.center + 4, true),
          dv.getFloat32(base + GCOL_BOX_BYTE_OFFSETS.center + 8, true),
        ],
        halfExtents: [
          dv.getFloat32(base + GCOL_BOX_BYTE_OFFSETS.halfExtents, true),
          dv.getFloat32(base + GCOL_BOX_BYTE_OFFSETS.halfExtents + 4, true),
          dv.getFloat32(base + GCOL_BOX_BYTE_OFFSETS.halfExtents + 8, true),
        ],
        quatXyzw: [
          dv.getFloat32(base + GCOL_BOX_BYTE_OFFSETS.quatXyzw, true),
          dv.getFloat32(base + GCOL_BOX_BYTE_OFFSETS.quatXyzw + 4, true),
          dv.getFloat32(base + GCOL_BOX_BYTE_OFFSETS.quatXyzw + 8, true),
          dv.getFloat32(base + GCOL_BOX_BYTE_OFFSETS.quatXyzw + 12, true),
        ],
        angleRad: dv.getFloat32(base + GCOL_BOX_BYTE_OFFSETS.angleRad, true),
      });
    }
  }

  const matlSec = secMap.get(GcolSectionTag.Matl)!;
  const materials: Array<{
    absorptionU16: number;
    tauMm: number;
    frictionU8: number;
    restitutionU8: number;
    surfaceClass: number;
    matFlags: number;
    nameHash: number;
  }> = [];
  for (let i = 0; i < matlSec.count; i++) {
    const base = matlSec.offset + i * GCOL_MATERIAL_BYTES;
    materials.push({
      absorptionU16: dv.getUint16(base + GCOL_MATERIAL_BYTE_OFFSETS.absorptionU16, true),
      tauMm: dv.getUint16(base + GCOL_MATERIAL_BYTE_OFFSETS.tauMm, true),
      frictionU8: dv.getUint8(base + GCOL_MATERIAL_BYTE_OFFSETS.frictionU8),
      restitutionU8: dv.getUint8(base + GCOL_MATERIAL_BYTE_OFFSETS.restitutionU8),
      surfaceClass: dv.getUint8(base + GCOL_MATERIAL_BYTE_OFFSETS.surfaceClass),
      matFlags: dv.getUint8(base + GCOL_MATERIAL_BYTE_OFFSETS.matFlags),
      nameHash: dv.getUint32(base + GCOL_MATERIAL_BYTE_OFFSETS.nameHash, true),
    });
  }

  return { hdr, secMap, shapes, boxes, materials };
}

describe('Shared Zero-Dependency GLB Reader (`tools/asset-cooker/gltf/read-glb.mjs`)', () => {
  it('parses accessors 5120..5126 (normalized & byteStride), strips/fans, node matrices, extras, skins, and LINEAR/STEP anims', async () => {
    // Interleaved vertex buffer (stride 24):
    // @0: VEC3 SHORT normalized (6B + 2B pad = 8B)
    // @8: VEC4 BYTE normalized weights (4B)
    // @12: VEC4 UNSIGNED_BYTE joints (4B)
    // @16: VEC2 UNSIGNED_SHORT normalized uv (4B)
    // @20: 4B tail padding
    const vCount = 4;
    const stride = 24;
    const interleaved = new Uint8Array(vCount * stride);
    const idv = new DataView(interleaved.buffer);
    const coords = [
      [0, 0, 0],
      [1, 0, 0],
      [0, 1, 0],
      [1, 1, 0],
    ];
    for (let i = 0; i < vCount; i++) {
      const b = i * stride;
      idv.setInt16(b + 0, Math.round(coords[i]![0]! * 32767), true);
      idv.setInt16(b + 2, Math.round(coords[i]![1]! * 32767), true);
      idv.setInt16(b + 4, Math.round(coords[i]![2]! * 32767), true);
      idv.setInt8(b + 8, 127); // normalized -> 1.0
      idv.setInt8(b + 9, 0);
      idv.setInt8(b + 10, 0);
      idv.setInt8(b + 11, 0);
      idv.setUint8(b + 12, 0);
      idv.setUint8(b + 16 + 0, 65535);
      idv.setUint8(b + 16 + 1, 0);
    }

    // Triangle strip indices [0, 1, 2, 3] (UNSIGNED_INT 5125) -> triangles (0,1,2) & (2,1,3)
    const stripIndices = new Uint32Array([0, 1, 2, 3]);
    // Triangle fan indices [0, 1, 3, 2] -> triangles (0,1,3) & (0,3,2)
    const fanIndices = new Uint16Array([0, 1, 3, 2]);
    // Skin IBM + Step/Linear anim buffers
    const ibm = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const tTimes = new Float32Array([0, 1]);
    const tTrans = new Float32Array([0, 0, 0, 0, 2, 0]);

    const align4 = (n: number) => (n + 3) & ~3;
    const chunks = [interleaved, stripIndices, fanIndices, ibm, tTimes, tTrans];
    let off = 0;
    const bvs = chunks.map((c, idx) => {
      const bv: Record<string, unknown> = { buffer: 0, byteOffset: off, byteLength: c.byteLength };
      if (idx === 0) bv.byteStride = stride;
      off = align4(off + c.byteLength);
      return bv;
    });

    const json = {
      asset: { version: '2.0' },
      extensionsUsed: ['KHR_mesh_quantization'],
      extensionsRequired: ['KHR_mesh_quantization'],
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [
        {
          name: 'RootMatrixNode',
          matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 10, 0, 0, 1],
          children: [1, 2],
        },
        {
          name: 'StripChild',
          mesh: 0,
          skin: 0,
          translation: [0, 5, 0],
          extras: { gcol: { kind: 'tri', material: 'metal' } },
        },
        {
          name: 'Joint0',
          translation: [0, 0, 0],
        },
      ],
      meshes: [
        {
          name: 'MultiPrim',
          primitives: [
            {
              mode: 5, // TRIANGLE_STRIP
              attributes: { POSITION: 0, WEIGHTS_0: 1, JOINTS_0: 2, TEXCOORD_0: 3 },
              indices: 4,
            },
            {
              mode: 6, // TRIANGLE_FAN
              attributes: { POSITION: 0 },
              indices: 5,
            },
            {
              mode: 0, // POINTS -> ignored with warning
              attributes: { POSITION: 0 },
            },
          ],
        },
      ],
      skins: [{ joints: [2], inverseBindMatrices: 6 }],
      animations: [
        {
          name: 'lift_step',
          samplers: [{ input: 7, output: 8, interpolation: 'STEP' }],
          channels: [{ sampler: 0, target: { node: 2, path: 'translation' } }],
        },
      ],
      buffers: [{ byteLength: off }],
      bufferViews: bvs,
      accessors: [
        { bufferView: 0, byteOffset: 0, componentType: 5122, normalized: true, count: 4, type: 'VEC3' },
        { bufferView: 0, byteOffset: 8, componentType: 5120, normalized: true, count: 4, type: 'VEC4' },
        { bufferView: 0, byteOffset: 12, componentType: 5121, count: 4, type: 'VEC4' },
        { bufferView: 0, byteOffset: 16, componentType: 5123, normalized: true, count: 4, type: 'VEC2' },
        { bufferView: 1, componentType: 5125, count: 4, type: 'SCALAR' },
        { bufferView: 2, componentType: 5123, count: 4, type: 'SCALAR' },
        { bufferView: 3, componentType: 5126, count: 1, type: 'MAT4' },
        { bufferView: 4, componentType: 5126, count: 2, type: 'SCALAR' },
        { bufferView: 5, componentType: 5126, count: 2, type: 'VEC3' },
      ],
    };

    const { glb } = packGlbFromParts(json, chunks);
    const parsed = await parseGlb(glb);

    expect(parsed.warnings.some((w) => w.includes('non-triangle primitive mode 0'))).toBe(true);
    expect(parsed.meshes[0]!.primitives).toHaveLength(2);
    // Strip [0,1,2,3] -> [0,1,2, 2,1,3]
    expect(Array.from(parsed.meshes[0]!.primitives[0]!.indices)).toEqual([0, 1, 2, 2, 1, 3]);
    // Fan [0,1,3,2] -> [0,1,3, 0,3,2]
    expect(Array.from(parsed.meshes[0]!.primitives[1]!.indices)).toEqual([0, 1, 3, 0, 3, 2]);
    expect(parsed.nodes[1]!.worldMatrix[12]).toBeCloseTo(10, 6);
    expect(parsed.nodes[1]!.worldMatrix[13]).toBeCloseTo(5, 6);
    expect(parsed.nodes[1]!.extras).toEqual({ gcol: { kind: 'tri', material: 'metal' } });
    expect(parsed.meshes[0]!.primitives[0]!.weights![0]).toBeCloseTo(1, 5);
    expect(parsed.animations[0]!.samplers[0]!.interpolation).toBe('STEP');
  });

  it('rejects malformed, out-of-bounds, Draco, sparse, cyclic, and CUBICSPLINE GLBs strictly', async () => {
    const validGlb = buildProceduralCollisionGlb();

    // 1. Bad magic
    const badMagic = new Uint8Array(validGlb);
    badMagic[0] = 0x58;
    await expect(parseGlb(badMagic)).rejects.toThrow(/magic/i);

    // 2. Wrong version
    const badVer = new Uint8Array(validGlb);
    new DataView(badVer.buffer).setUint32(4, 3, true);
    await expect(parseGlb(badVer)).rejects.toThrow(/version/i);

    // 3. Truncated buffer
    await expect(parseGlb(validGlb.subarray(0, 32))).rejects.toThrow(/length/i);

    // 4. External .bin URI
    const extJson = {
      asset: { version: '2.0' },
      buffers: [{ byteLength: 16, uri: 'external.bin' }],
    };
    await expect(parseGlb(packGlbFromParts(extJson, []).glb)).rejects.toThrow(/External buffer URI/i);

    // 5. Draco extension
    const dracoJson = {
      asset: { version: '2.0' },
      extensionsRequired: ['KHR_draco_mesh_compression'],
      buffers: [],
    };
    await expect(parseGlb(packGlbFromParts(dracoJson, []).glb)).rejects.toThrow(/Draco/i);

    // 6. Sparse accessor
    const sparseJson = {
      asset: { version: '2.0' },
      buffers: [{ byteLength: 36 }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: 36 }],
      accessors: [
        {
          bufferView: 0,
          componentType: 5126,
          count: 3,
          type: 'VEC3',
          sparse: { count: 1, indices: { bufferView: 0, componentType: 5123 }, values: { bufferView: 0 } },
        },
      ],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    };
    await expect(
      parseGlb(packGlbFromParts(sparseJson, [new Float32Array(9)]).glb),
    ).rejects.toThrow(/Sparse accessor/i);

    // 7. Node hierarchy cycle
    const cycleJson = {
      asset: { version: '2.0' },
      nodes: [
        { name: 'A', children: [1] },
        { name: 'B', children: [0] },
      ],
    };
    await expect(parseGlb(packGlbFromParts(cycleJson, []).glb)).rejects.toThrow(/Cycle/i);

    // 8. Node with both matrix and TRS
    const bothMatTrs = {
      asset: { version: '2.0' },
      nodes: [
        {
          matrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
          translation: [1, 0, 0],
        },
      ],
    };
    await expect(parseGlb(packGlbFromParts(bothMatTrs, []).glb)).rejects.toThrow(/both 'matrix' and TRS/i);

    // 9. NaN inside POSITION float32 accessor
    const nanPos = new Float32Array([0, NaN, 0, 1, 0, 0, 0, 1, 0]);
    const nanJson = {
      asset: { version: '2.0' },
      buffers: [{ byteLength: nanPos.byteLength }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: nanPos.byteLength }],
      accessors: [{ bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    };
    await expect(parseGlb(packGlbFromParts(nanJson, [nanPos]).glb)).rejects.toThrow(/Non-finite/i);

    // 10. CUBICSPLINE animation sampler rejected
    const cubicBuf = new Float32Array([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    const cubicJson = {
      asset: { version: '2.0' },
      nodes: [{ name: 'J' }],
      buffers: [{ byteLength: cubicBuf.byteLength }],
      bufferViews: [
        { buffer: 0, byteOffset: 0, byteLength: 8 },
        { buffer: 0, byteOffset: 8, byteLength: 36 },
      ],
      accessors: [
        { bufferView: 0, componentType: 5126, count: 2, type: 'SCALAR' },
        { bufferView: 1, componentType: 5126, count: 3, type: 'VEC3' },
      ],
      animations: [
        {
          name: 'bad',
          samplers: [{ input: 0, output: 1, interpolation: 'CUBICSPLINE' }],
          channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
        },
      ],
    };
    await expect(parseGlb(packGlbFromParts(cubicJson, [cubicBuf]).glb)).rejects.toThrow(/CUBICSPLINE/i);
  });
});

describe('GCOL v1 ABI Parity, Header Hash & 3D/2D Collision Cooker', () => {
  it('matches @gerry-engine/abi GCOL constants/offsets byte-for-byte and gerry-abi header hash at @48', async () => {
    expect(GcolConst.GCOL_MAGIC).toBe(GCOL_MAGIC);
    expect(GcolConst.GCOL_VERSION_MAJOR).toBe(GCOL_VERSION_MAJOR);
    expect(GcolConst.GCOL_VERSION_MINOR).toBe(GCOL_VERSION_MINOR);
    expect(GcolConst.GCOL_HEADER_BYTES).toBe(GCOL_HEADER_BYTES);
    expect(GcolConst.GCOL_SECTION_ENTRY_BYTES).toBe(GCOL_SECTION_ENTRY_BYTES);
    expect(GcolConst.GCOL_MATERIAL_BYTES).toBe(GCOL_MATERIAL_BYTES);
    expect(GcolConst.GCOL_SHAPE_BYTES).toBe(GCOL_SHAPE_BYTES);
    expect(GcolConst.GCOL_BOX_BYTES).toBe(GCOL_BOX_BYTES);
    expect(GcolConst.GCOL_MAX_BLOB_BYTES).toBe(GCOL_MAX_BLOB_BYTES);
    expect(GcolConst.GCOL_MAX_SECTIONS).toBe(GCOL_MAX_SECTIONS);
    expect(GcolConst.GCOL_MAX_SHAPES).toBe(GCOL_MAX_SHAPES);
    expect(GcolConst.GCOL_MAX_TRIS_DESKTOP).toBe(GCOL_MAX_TRIS);
    expect(GcolConst.GCOL_MAX_TRIS_MOBILE).toBe(GCOL_MAX_TRIS_MOBILE);
    expect(GcolConst.GCOL_MAX_HULL_VERTS).toBe(GCOL_MAX_HULL_VERTS);
    expect(GcolConst.GCOL_MAX_MATERIALS).toBe(GCOL_MAX_MATERIALS);
    expect(GcolConst.GCOL_NO_BOX_REF).toBe(GCOL_NO_BOX_REF);
    expect(GcolConst.GcolSectionTag).toEqual(GcolSectionTag);
    expect(GcolConst.GCOL_FLAG_DIM2).toBe(GCOL_FLAG_DIM2);
    expect(GcolConst.GCOL_FLAG_DETERMINISTIC_COOK).toBe(GCOL_FLAG_DETERMINISTIC_COOK);
    expect(GcolConst.GCOL_MAT_FLAG_ENCLOSURE_WALL).toBe(GCOL_MAT_FLAG_ENCLOSURE_WALL);
    expect(GcolConst.GcolShapeKind).toEqual({
      Box: GcolShapeKind.Box,
      Trimesh: GcolShapeKind.Trimesh,
      Hull: GcolShapeKind.Hull,
      Polyline2D: GcolShapeKind.Polyline2D,
      ConvexPoly2D: GcolShapeKind.ConvexPoly2D,
    });
    expect(GcolConst.GCOL_SHAPE_FLAG_PHYS).toBe(GCOL_SHAPE_FLAG_PHYS);
    expect(GcolConst.GCOL_SHAPE_FLAG_ACOUSTIC).toBe(GCOL_SHAPE_FLAG_ACOUSTIC);
    expect(GcolConst.GCOL_SHAPE_FLAG_SENSOR).toBe(GCOL_SHAPE_FLAG_SENSOR);
    expect(GcolConst.GCOL_SHAPE_FLAG_TOGGLEABLE).toBe(GCOL_SHAPE_FLAG_TOGGLEABLE);
    expect(GcolConst.GCOL_SHAPE_FLAG_START_DISABLED).toBe(GCOL_SHAPE_FLAG_START_DISABLED);
    expect(GcolConst.GCOL_SHAPE_FLAG_THIN_SHELL).toBe(GCOL_SHAPE_FLAG_THIN_SHELL);
    expect(GcolConst.GCOL_SHAPE_FLAG_CLOSED).toBe(GCOL_SHAPE_FLAG_CLOSED);
    expect(GcolConst.GCOL_SHAPE_FLAG_AXIS_ALIGNED).toBe(GCOL_SHAPE_FLAG_AXIS_ALIGNED);
    expect(GcolConst.GCOL_SHAPE_FLAG_SMOOTH).toBe(GCOL_SHAPE_FLAG_SMOOTH);
    expect(GcolConst.GCOL_SHAPE_FLAG_ONE_WAY).toBe(GCOL_SHAPE_FLAG_ONE_WAY);

    const tmpDir = mkdtempSync(join(tmpdir(), 'gerry-gcol-hash-'));
    try {
      const inGlb = join(tmpDir, 'scene.glb');
      const outGcol = join(tmpDir, 'scene.gcol');
      writeFileSync(inGlb, buildProceduralCollisionGlb());
      const res = await cookCollision(inGlb, outGcol, { dim: 3, profile: 'desktop' });

      // Must match `crates/gerry-abi/src/collision.rs::gcol_compute_blob_hash`
      const refHash = refRustGcolComputeBlobHash(res.blob);
      const dv = new DataView(res.blob.buffer, res.blob.byteOffset, res.blob.byteLength);
      expect(dv.getBigUint64(GCOL_HEADER_BYTE_OFFSETS.payloadHash, true)).toBe(refHash);
      expect(fnv1a64GcolBlob(res.blob)).toBe(refHash);

      // Mutating a header byte (e.g. header flags @8) MUST invalidate the hash
      const mutated = new Uint8Array(res.blob);
      mutated[8]! ^= 0x02;
      expect(refRustGcolComputeBlobHash(mutated)).not.toBe(refHash);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('cooks 3D GLB (all COL_* prefixes, extras.gcol, GCOL_* materials, OBB, QuickHull, neg scale, weld) deterministically with --check', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gerry-gcol-3d-'));
    try {
      const box = makeBoxMeshArrays(1, 1, 1);
      const prism = makeIcosphereArrays(4, 8, 1.0); // 26 verts <= 64
      // Near-coincident vertex mesh to test 0.1 mm weld (two vertices 0.02 mm apart -> welded)
      const weldedPos = new Float32Array([
        0, 0, 0,  1, 0, 0,  0, 1, 0,  0, 0, 1,
        0.00002, 0, 0, // within 0.1 mm of vertex 0 -> welded to 0
      ]);
      const weldedIdx = new Uint16Array([
        0, 2, 1,
        4, 1, 3,
        0, 3, 2,
        1, 2, 3,
      ]);

      const { glb, offsets } = packGlbFromParts(
        {
          asset: { version: '2.0' },
          scene: 0,
          scenes: [{ nodes: [0, 1, 2, 3, 4, 5, 6] }],
          materials: [{ name: 'GCOL_glass' }, { name: 'GCOL_metal' }],
          meshes: [
            { primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] },
            { primitives: [{ attributes: { POSITION: 2 }, indices: 3, material: 0 }] },
            { primitives: [{ attributes: { POSITION: 4 }, indices: 5, material: 1 }] },
          ],
          nodes: [
            {
              name: 'COL_BOX_rotated_wall',
              mesh: 0,
              translation: [4, 2, -1],
              rotation: axisAngleQuat(0, 1, 0, Math.PI / 4),
              scale: [2, 1, 0.25],
            },
            {
              name: 'COL_HULL_sphere',
              mesh: 1,
              translation: [-3, 1, 2],
            },
            {
              name: 'COL_ACU_window',
              mesh: 0,
              translation: [0, 2, 5],
              scale: [1, 1, 0.05],
              extras: { gcol: { material: 'glass', thickness_mm: 20 } },
            },
            {
              name: 'COL_PHYS_neg_scale_tet',
              mesh: 2,
              translation: [2, 0, 3],
              scale: [-1, 1, 1], // negative determinant flips triangle winding
            },
            {
              name: 'COL_SENS_zone',
              mesh: 0,
              translation: [0, 1, 0],
              extras: { gcol: { group: 'arena_trigger', flags: ['sensor', 'toggle', 'start_disabled'] } },
            },
            {
              name: 'COL_TRI_smooth_ramp',
              mesh: 0,
              translation: [8, 0, 0],
              extras: { gcol: { material: 'concrete', flags: ['phys', 'acoustic', 'smooth'] } },
            },
            { name: 'RenderOnlyMesh', mesh: 0 },
          ],
          buffers: [{ byteLength: 0 }],
          bufferViews: [
            { buffer: 0, byteOffset: 0, byteLength: box.pos.byteLength },
            { buffer: 0, byteOffset: 0, byteLength: box.idx.byteLength },
            { buffer: 0, byteOffset: 0, byteLength: prism.pos.byteLength },
            { buffer: 0, byteOffset: 0, byteLength: prism.idx.byteLength },
            { buffer: 0, byteOffset: 0, byteLength: weldedPos.byteLength },
            { buffer: 0, byteOffset: 0, byteLength: weldedIdx.byteLength },
          ],
          accessors: [
            { bufferView: 0, componentType: 5126, count: 8, type: 'VEC3' },
            { bufferView: 1, componentType: 5123, count: box.idx.length, type: 'SCALAR' },
            { bufferView: 2, componentType: 5126, count: prism.pos.length / 3, type: 'VEC3' },
            { bufferView: 3, componentType: 5123, count: prism.idx.length, type: 'SCALAR' },
            { bufferView: 4, componentType: 5126, count: 5, type: 'VEC3' },
            { bufferView: 5, componentType: 5123, count: weldedIdx.length, type: 'SCALAR' },
          ],
        },
        [box.pos, box.idx, prism.pos, prism.idx, weldedPos, weldedIdx],
      );
      // Patch bufferView byteOffsets using returned offsets
      void offsets;
      const inGlb = join(tmpDir, 'complex.glb');
      const align4 = (n: number) => (n + 3) & ~3;
      const bufs = [box.pos, box.idx, prism.pos, prism.idx, weldedPos, weldedIdx];
      let o = 0;
      const bvs = bufs.map((b) => {
        const res = { buffer: 0, byteOffset: o, byteLength: b.byteLength };
        o = align4(o + b.byteLength);
        return res;
      });
      const dv = new DataView(glb.buffer);
      const jsonLen = dv.getUint32(12, true);
      const parsedJson = JSON.parse(new TextDecoder().decode(glb.subarray(20, 20 + jsonLen)));
      parsedJson.bufferViews = bvs;
      const finalGlb = packGlbFromParts(parsedJson, bufs).glb;
      writeFileSync(inGlb, finalGlb);

      const outA = join(tmpDir, 'a.gcol');
      const outB = join(tmpDir, 'b.gcol');
      const resA = await cookCollision(inGlb, outA, {
        materialsPath: DEFAULT_MATERIALS_PATH,
        dim: 3,
        profile: 'desktop',
      });
      // Touch input mtime and re-cook to verify zero timestamp/mtime dependence
      const future = new Date(Date.now() + 60_000);
      utimesSync(inGlb, future, future);
      const resB = await cookCollision(inGlb, outB, {
        materialsPath: DEFAULT_MATERIALS_PATH,
        dim: 3,
        profile: 'desktop',
      });

      expect(resA.manifest.counts.shapes).toBe(6); // RenderOnlyMesh skipped
      expect(sha256(resA.blob)).toBe(sha256(resB.blob));
      expect(JSON.stringify(resA.manifest)).toBe(JSON.stringify(resB.manifest));

      const parsed = parseGcolShapesAndBoxes(resA.blob);
      const byName = new Map(resA.manifest.shapes.map((s, idx) => [s.name, { meta: s, bin: parsed.shapes[idx]! }]));

      // Rotated OBB: not AXIS_ALIGNED, unit quat
      const rotWall = byName.get('COL_BOX_rotated_wall')!;
      expect(rotWall.bin.kind).toBe(GcolShapeKind.Box);
      expect(rotWall.bin.flags & GCOL_SHAPE_FLAG_AXIS_ALIGNED).toBe(0);
      const boxDesc = parsed.boxes[rotWall.bin.boxRef]!;
      expect(Math.hypot(...boxDesc.quatXyzw)).toBeCloseTo(1.0, 5);

      // Acoustic-only window with thickness_mm
      const acu = byName.get('COL_ACU_window')!;
      expect(acu.bin.flags & GCOL_SHAPE_FLAG_ACOUSTIC).toBe(GCOL_SHAPE_FLAG_ACOUSTIC);
      expect(acu.bin.flags & GCOL_SHAPE_FLAG_PHYS).toBe(0);
      expect(acu.bin.thicknessOverrideMm).toBe(20);
      expect(acu.bin.flags & GCOL_SHAPE_FLAG_CLOSED).toBe(GCOL_SHAPE_FLAG_CLOSED);

      // Negative scale tet welded 5->4 vertices and flipped winding cleanly
      const tet = byName.get('COL_PHYS_neg_scale_tet')!;
      expect(tet.bin.vertCount).toBe(4);
      expect(tet.bin.flags & GCOL_SHAPE_FLAG_CLOSED).toBe(GCOL_SHAPE_FLAG_CLOSED);

      // Sensor toggle group
      const sens = byName.get('COL_SENS_zone')!;
      expect(sens.bin.flags & GCOL_SHAPE_FLAG_SENSOR).toBe(GCOL_SHAPE_FLAG_SENSOR);
      expect(sens.bin.flags & GCOL_SHAPE_FLAG_TOGGLEABLE).toBe(GCOL_SHAPE_FLAG_TOGGLEABLE);
      expect(sens.bin.flags & GCOL_SHAPE_FLAG_START_DISABLED).toBe(GCOL_SHAPE_FLAG_START_DISABLED);
      expect(sens.bin.groupId).toBe(1);

      // Smooth flag
      const ramp = byName.get('COL_TRI_smooth_ramp')!;
      expect(ramp.bin.flags & GCOL_SHAPE_FLAG_SMOOTH).toBe(GCOL_SHAPE_FLAG_SMOOTH);

      // --check passes on unmodified output and fails when modified
      await expect(cookCollision(inGlb, outA, { check: true })).resolves.toMatchObject({ checked: true });
      const tampered = new Uint8Array(resA.blob);
      tampered[tampered.length - 1]! ^= 0xff;
      writeFileSync(outA, tampered);
      await expect(cookCollision(inGlb, outA, { check: true })).rejects.toThrow(/differs/i);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('decodes EXT_meshopt_compression + KHR_mesh_quantization GLB to identical GCOL geometry vs raw GLB', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gerry-gcol-meshopt-'));
    try {
      const compBytes = await makeMeshoptCompressedBoxGlb('COL_TRI_box');
      const { pos, idx } = makeBoxMeshArrays(1, 2, 0.5);
      // Scale positions to match the quantized mesh's scale=2.0
      const scaledPos = new Float32Array(pos.length);
      for (let i = 0; i < pos.length; i++) scaledPos[i] = pos[i]!;
      const rawGlbBytes = packGlbFromParts(
        {
          asset: { version: '2.0' },
          scene: 0,
          scenes: [{ nodes: [0] }],
          materials: [{ name: 'GCOL_concrete' }],
          nodes: [{ name: 'COL_TRI_box', mesh: 0 }],
          meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] }],
          buffers: [{ byteLength: 0 }],
          bufferViews: [
            { buffer: 0, byteOffset: 0, byteLength: scaledPos.byteLength },
            { buffer: 0, byteOffset: (scaledPos.byteLength + 3) & ~3, byteLength: idx.byteLength },
          ],
          accessors: [
            { bufferView: 0, componentType: 5126, count: 8, type: 'VEC3' },
            { bufferView: 1, componentType: 5123, count: idx.length, type: 'SCALAR' },
          ],
        },
        [scaledPos, idx],
      ).glb;

      const rawPath = join(tmpDir, 'raw.glb');
      const compPath = join(tmpDir, 'comp.glb');
      writeFileSync(rawPath, rawGlbBytes);
      writeFileSync(compPath, compBytes);

      const rawRes = await cookCollision(rawPath, join(tmpDir, 'raw.gcol'));
      const compRes = await cookCollision(compPath, join(tmpDir, 'comp.gcol'));

      expect(compRes.manifest.counts).toEqual(rawRes.manifest.counts);
      expect(compRes.manifest.worldAabb.min[0]).toBeCloseTo(rawRes.manifest.worldAabb.min[0], 3);
      expect(compRes.manifest.worldAabb.max[1]).toBeCloseTo(rawRes.manifest.worldAabb.max[1], 3);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('auto-splits >20,000-tri meshes and enforces desktop vs mobile triangle budgets', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gerry-gcol-split-'));
    try {
      // 110x110 grid = 24,200 tris (> 20,000 per-shape split, > 16,384 mobile cap, <= 32,768 desktop cap)
      const grid = makeGridPlaneArrays(110, 110, 50);
      const glbBytes = packGlbFromParts(
        {
          asset: { version: '2.0' },
          scene: 0,
          scenes: [{ nodes: [0] }],
          nodes: [{ name: 'COL_PHYS_terrain', mesh: 0 }],
          meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
          buffers: [{ byteLength: 0 }],
          bufferViews: [
            { buffer: 0, byteOffset: 0, byteLength: grid.pos.byteLength },
            { buffer: 0, byteOffset: (grid.pos.byteLength + 3) & ~3, byteLength: grid.idx.byteLength },
          ],
          accessors: [
            { bufferView: 0, componentType: 5126, count: grid.pos.length / 3, type: 'VEC3' },
            { bufferView: 1, componentType: 5123, count: grid.idx.length, type: 'SCALAR' },
          ],
        },
        [grid.pos, grid.idx],
      ).glb;

      const inPath = join(tmpDir, 'terrain.glb');
      writeFileSync(inPath, glbBytes);

      const deskRes = await cookCollision(inPath, join(tmpDir, 'terrain_desk.gcol'), {
        profile: 'desktop',
      });
      expect(deskRes.manifest.counts.shapes).toBe(2);
      expect(deskRes.manifest.counts.tris).toBe(24_200);
      for (const shp of deskRes.manifest.shapes) {
        expect(shp.tris).toBeLessThanOrEqual(20_000);
      }
      expect(deskRes.manifest.warnings.some((w) => w.includes('Auto-split'))).toBe(true);

      await expect(
        cookCollision(inPath, join(tmpDir, 'terrain_mob.gcol'), { profile: 'mobile' }),
      ).rejects.toThrow(/mobile limit/i);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('cooks Tiled JSON (.tmj) and LDtk JSON (.ldtk) into deterministic DIM2 blobs with Hertel-Mehlhorn and greedy rect merge', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gerry-gcol-2d-'));
    try {
      // 1. Direct Hertel-Mehlhorn convex partitioning check on U-shaped concave polygon
      const uShape = [
        [0, 0],
        [4, 0],
        [4, 3],
        [3, 3],
        [3, 1],
        [1, 1],
        [1, 3],
        [0, 3],
      ];
      const hmParts = partitionPolygonHertelMehlhorn(uShape, 'u_shape');
      expect(hmParts.length).toBe(3); // minimal convex decomposition of a U-shape is 3 rectangles
      let totalArea = 0;
      for (const poly of hmParts) {
        for (let i = 0; i < poly.length; i++) {
          const a = poly[i]!;
          const b = poly[(i + 1) % poly.length]!;
          const c = poly[(i + 2) % poly.length]!;
          expect((b[0]! - a[0]!) * (c[1]! - a[1]!) - (b[1]! - a[1]!) * (c[0]! - a[0]!)).toBeGreaterThanOrEqual(-1e-7);
          totalArea += (a[0]! * b[1]! - b[0]! * a[1]!) * 0.5;
        }
      }
      expect(totalArea).toBeCloseTo(8.0, 5); // 4x3 - 2x2 = 8

      // 2. Greedy IntGrid merge test
      const merged = greedyMergeIntGridRects([1, 1, 0, 1, 1, 0, 1, 0, 0], 3, 3);
      expect(merged).toEqual([
        { x: 0, y: 0, w: 2, h: 2, value: 1 },
        { x: 0, y: 2, w: 1, h: 1, value: 1 },
      ]);

      // 3. Tiled .tmj cook + --check
      const tmjPath = join(tmpDir, 'level.tmj');
      const tmjOut = join(tmpDir, 'level_tmj.gcol');
      writeFileSync(tmjPath, JSON.stringify(makeTiledFixtureMap()));
      const tmjRes = await cookCollision(tmjPath, tmjOut, { dim: 2, ppm: 32 });
      await cookCollision(tmjPath, tmjOut, { dim: 2, ppm: 32, check: true });

      const tmjParsed = parseGcolShapesAndBoxes(tmjRes.blob);
      expect(tmjParsed.hdr.flags & GCOL_FLAG_DIM2).toBe(GCOL_FLAG_DIM2);
      expect(tmjParsed.hdr.flags & GCOL_FLAG_DETERMINISTIC_COOK).toBe(GCOL_FLAG_DETERMINISTIC_COOK);
      expect(tmjRes.manifest.counts.boxes).toBe(2);
      expect(tmjRes.manifest.counts.convexPolys2D).toBe(2); // L-wall partitioned into 2 convex pieces
      expect(tmjRes.manifest.counts.polylines2D).toBe(1);

      const oneWay = tmjRes.manifest.shapes.find((s) => s.name === 'oneway_ledge')!;
      expect(oneWay.flags & GCOL_SHAPE_FLAG_ONE_WAY).toBe(GCOL_SHAPE_FLAG_ONE_WAY);

      const tiltedBox = tmjRes.manifest.shapes.find((s) => s.name === 'tilted_ramp_box')!;
      const tiltedBin = tmjParsed.shapes.find((s) => s.nameHash === fnv1a32(tiltedBox.name))!;
      expect(tiltedBin.flags & GCOL_SHAPE_FLAG_AXIS_ALIGNED).toBe(0);
      expect(tmjParsed.boxes[tiltedBin.boxRef]!.angleRad).toBeCloseTo((-15 * Math.PI) / 180, 5);

      // 4. LDtk .ldtk cook + --check
      const ldtkPath = join(tmpDir, 'world.ldtk');
      const ldtkOut = join(tmpDir, 'world_ldtk.gcol');
      writeFileSync(ldtkPath, JSON.stringify(makeLdtkFixtureProject()));
      const ldtkRes = await cookCollision(ldtkPath, ldtkOut, {
        dim: 2,
        ppm: 32,
        ldtkMap: '1=concrete,2=glass',
      });
      await cookCollision(ldtkPath, ldtkOut, {
        dim: 2,
        ppm: 32,
        ldtkMap: '1=concrete,2=glass',
        check: true,
      });
      // IntGrid L (2 merged concrete boxes) + 1 glass bar + 1 Collider sensor box + 2 HM convex parts = 6 shapes
      expect(ldtkRes.manifest.counts.shapes).toBe(6);
      expect(ldtkRes.manifest.counts.boxes).toBe(4);
      expect(ldtkRes.manifest.counts.convexPolys2D).toBe(2);
      expect(ldtkRes.manifest.groups).toEqual({ trigger_zone: 1 });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects full error corpus (open acoustic, non-manifold, hull>64, concave hull, deg tris, shear, name collision, Tiled errors, CLI escapes)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gerry-gcol-err-'));
    try {
      const makeSingleNodeGlb = (
        nodeName: string,
        pos: Float32Array,
        idx: Uint16Array,
        extraNodeProps: Record<string, unknown> = {},
      ) => {
        const align4 = (n: number) => (n + 3) & ~3;
        const idxOff = align4(pos.byteLength);
        return packGlbFromParts(
          {
            asset: { version: '2.0' },
            scene: 0,
            scenes: [{ nodes: [0] }],
            nodes: [{ name: nodeName, mesh: 0, ...extraNodeProps }],
            meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
            buffers: [{ byteLength: 0 }],
            bufferViews: [
              { buffer: 0, byteOffset: 0, byteLength: pos.byteLength },
              { buffer: 0, byteOffset: idxOff, byteLength: idx.byteLength },
            ],
            accessors: [
              { bufferView: 0, componentType: 5126, count: pos.length / 3, type: 'VEC3' },
              { bufferView: 1, componentType: 5123, count: idx.length, type: 'SCALAR' },
            ],
          },
          [pos, idx],
        ).glb;
      };

      // 1. Open acoustic trimesh without thickness_mm
      const openPos = new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0, 2, 2, 0]);
      const openIdx = new Uint16Array([0, 1, 2, 1, 3, 2]);
      const openPath = join(tmpDir, 'open_acu.glb');
      writeFileSync(openPath, makeSingleNodeGlb('COL_ACU_open', openPos, openIdx));
      await expect(cookCollision(openPath, join(tmpDir, 'open.gcol'))).rejects.toThrow(
        /E_OPEN_ACOUSTIC_NO_THICKNESS/i,
      );

      // 2. Non-manifold edge (>2 triangles sharing one edge)
      const nmPos = new Float32Array([
        0, 0, 0, 1, 0, 0, 0, 1, 0, 0, -1, 0, 0, 0, 1,
      ]);
      const nmIdx = new Uint16Array([
        0, 1, 2,
        0, 1, 3,
        0, 1, 4,
      ]);
      const nmPath = join(tmpDir, 'nonmanifold.glb');
      writeFileSync(nmPath, makeSingleNodeGlb('COL_TRI_nm', nmPos, nmIdx));
      await expect(cookCollision(nmPath, join(tmpDir, 'nm.gcol'))).rejects.toThrow(/Non-manifold/i);

      // 3. Hull > 64 vertices
      const bigSphere = makeIcosphereArrays(8, 12, 1.0); // 1 + 7*12 + 1 = 86 hull verts
      const hullBigPath = join(tmpDir, 'hull_big.glb');
      writeFileSync(hullBigPath, makeSingleNodeGlb('COL_HULL_big', bigSphere.pos, bigSphere.idx));
      await expect(cookCollision(hullBigPath, join(tmpDir, 'hb.gcol'))).rejects.toThrow(
        /GCOL_MAX_HULL_VERTS/i,
      );

      // 4. Concave mesh authored as COL_HULL_* (deep interior vertex > 5 mm inside hull)
      const concavePts = [
        [0, 0, 0],
        [2, 0, 0],
        [2, 2, 0],
        [0, 2, 0],
        [0, 0, 2],
        [2, 0, 2],
        [2, 2, 2],
        [0, 2, 2],
        [1, 1, 1], // interior concave vertex 1.0 m inside the 2x2x2 cube!
      ];
      expect(() => computeConvexHull3D(concavePts, 'concave_box')).toThrow(/Concave mesh/i);

      // 5. > 1% degenerate triangles
      const degPos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
      const degIdx = new Uint16Array([0, 1, 2, 0, 0, 1]); // 50% degenerate
      const degPath = join(tmpDir, 'deg.glb');
      writeFileSync(degPath, makeSingleNodeGlb('COL_TRI_deg', degPos, degIdx));
      await expect(cookCollision(degPath, join(tmpDir, 'deg.gcol'))).rejects.toThrow(/> 1%/i);

      // 6. Sheared COL_BOX_
      const box = makeBoxMeshArrays(1, 1, 1);
      const shearPath = join(tmpDir, 'shear.glb');
      writeFileSync(
        shearPath,
        makeSingleNodeGlb('COL_BOX_shear', box.pos, box.idx, {
          matrix: [
            1, 0, 0, 0,
            0.5, 1, 0, 0, // shear X along Y
            0, 0, 1, 0,
            0, 0, 0, 1,
          ],
        }),
      );
      await expect(cookCollision(shearPath, join(tmpDir, 'shear.gcol'))).rejects.toThrow(/sheared/i);

      // 7. Node name collision
      const dupNameGlb = packGlbFromParts(
        {
          asset: { version: '2.0' },
          scene: 0,
          scenes: [{ nodes: [0, 1] }],
          nodes: [
            { name: 'COL_BOX_dup', mesh: 0, translation: [0, 0, 0] },
            { name: 'COL_BOX_dup', mesh: 0, translation: [5, 0, 0] },
          ],
          meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
          buffers: [{ byteLength: 0 }],
          bufferViews: [
            { buffer: 0, byteOffset: 0, byteLength: box.pos.byteLength },
            { buffer: 0, byteOffset: (box.pos.byteLength + 3) & ~3, byteLength: box.idx.byteLength },
          ],
          accessors: [
            { bufferView: 0, componentType: 5126, count: 8, type: 'VEC3' },
            { bufferView: 1, componentType: 5123, count: box.idx.length, type: 'SCALAR' },
          ],
        },
        [box.pos, box.idx],
      ).glb;
      const dupPath = join(tmpDir, 'dup.glb');
      writeFileSync(dupPath, dupNameGlb);
      await expect(cookCollision(dupPath, join(tmpDir, 'dup.gcol'))).rejects.toThrow(/collision/i);

      // 8. Tiled ellipse & infinite map
      const ellPath = join(tmpDir, 'ell.tmj');
      writeFileSync(
        ellPath,
        JSON.stringify({
          type: 'map',
          infinite: false,
          layers: [{ type: 'objectgroup', name: 'collision', objects: [{ id: 1, ellipse: true, x: 0, y: 0, width: 32, height: 32 }] }],
        }),
      );
      await expect(cookCollision(ellPath, join(tmpDir, 'ell.gcol'), { dim: 2 })).rejects.toThrow(/ellipse/i);

      const infPath = join(tmpDir, 'inf.tmj');
      writeFileSync(infPath, JSON.stringify({ type: 'map', infinite: true, layers: [] }));
      await expect(cookCollision(infPath, join(tmpDir, 'inf.gcol'), { dim: 2 })).rejects.toThrow(/Infinite/i);

      // 9. CLI flag injection & --root escape
      const validGlbPath = join(tmpDir, 'valid.glb');
      writeFileSync(validGlbPath, buildProceduralCollisionGlb());
      const escRes = spawnSync(
        process.execPath,
        [CLI_PATH, '--cook-collision', validGlbPath, join(tmpDir, '..', 'escape.gcol'), '--root', tmpDir],
        { encoding: 'utf8' },
      );
      expect(escRes.status).toBe(1);
      expect(escRes.stderr).toMatch(/--root boundary/i);

      const injRes = spawnSync(
        process.execPath,
        [CLI_PATH, '--cook-collision', validGlbPath, '-evil.gcol'],
        { encoding: 'utf8' },
      );
      expect(injRes.status).toBe(1);
      expect(injRes.stderr).toMatch(/Unknown flag/i);

      const postDashInj = spawnSync(
        process.execPath,
        [CLI_PATH, '--cook-collision', validGlbPath, '--', '-evil.gcol'],
        { encoding: 'utf8' },
      );
      expect(postDashInj.status).toBe(1);
      expect(postDashInj.stderr).toMatch(/flag injection/i);

      // 10. Full CLI subprocess roundtrip for --cook-collision and --check
      const cliOutGcol = join(tmpDir, 'cli_out.gcol');
      const cliRun = spawnSync(
        process.execPath,
        [CLI_PATH, '--cook-collision', validGlbPath, cliOutGcol, '--profile', 'desktop', '--root', tmpDir],
        { encoding: 'utf8' },
      );
      expect(cliRun.status).toBe(0);
      expect(JSON.parse(cliRun.stdout)).toMatchObject({ status: 'ok', checked: false, dim: 3 });

      const cliCheck = spawnSync(
        process.execPath,
        [CLI_PATH, '--cook-collision', validGlbPath, cliOutGcol, '--profile', 'desktop', '--check', '--root', tmpDir],
        { encoding: 'utf8' },
      );
      expect(cliCheck.status).toBe(0);
      expect(JSON.parse(cliCheck.stdout)).toMatchObject({ status: 'ok', checked: true });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
