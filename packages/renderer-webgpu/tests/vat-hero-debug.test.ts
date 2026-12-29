import { describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import * as nodeZlib from 'node:zlib';
import * as ktxParse from 'three/addons/libs/ktx-parse.module.js';
const {
  KHR_SUPERCOMPRESSION_NONE,
  KHR_SUPERCOMPRESSION_ZSTD,
  VK_FORMAT_R16G16B16A16_SFLOAT,
  VK_FORMAT_R8G8_UNORM,
} = ktxParse;
const { createDefaultContainer, write: writeKtx2Container } = ktxParse as unknown as {
  createDefaultContainer: () => {
    vkFormat: number;
    typeSize: number;
    pixelWidth: number;
    pixelHeight: number;
    pixelDepth: number;
    layerCount: number;
    faceCount: number;
    supercompressionScheme: number;
    levels: Array<{ levelData: Uint8Array; uncompressedByteLength: number }>;
  };
  write: (c: unknown) => Uint8Array;
};
import type { StorageBufferAttribute, WebGPURenderer } from 'three/webgpu';
import {
  AI_ABI_VERSION,
  AI_DEBUG_MAGIC,
  DEBUG_DRAW_BUFFER_BYTE_OFFSETS,
  DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS,
  DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS,
  DEBUG_DRAW_PRIMITIVE_BYTES,
  DEBUG_MASK_ALL,
  DEBUG_MASK_LOS,
  DEBUG_MASK_PERCEPTION,
  DebugPrimitiveKind,
  GCOL_BOX_BYTE_OFFSETS,
  GCOL_BOX_BYTES,
  GCOL_HEADER_BYTE_OFFSETS,
  GCOL_HEADER_BYTES,
  GCOL_MAGIC,
  GCOL_SECTION_ENTRY_BYTE_OFFSETS,
  GCOL_SECTION_ENTRY_BYTES,
  GCOL_SHAPE_BYTE_OFFSETS,
  GCOL_SHAPE_BYTES,
  GCOL_SHAPE_FLAG_ACOUSTIC,
  GCOL_SHAPE_FLAG_PHYS,
  GCOL_VERSION_MAJOR,
  GCOL_VERSION_MINOR,
  GcolSectionTag,
  GcolShapeKind,
  GERRY_ABI_VERSION,
  NAV_AT_GOAL,
  NAV_DIR_E,
  NAV_INFO_BYTE_OFFSETS,
  NAV_INFO_BYTES,
  NAV_INFO_MAGIC,
  NAV_UNREACHED,
  NAV_WALL,
  NavDebugLayer,
  RENDER_ANIM_HEADER_BYTE_OFFSETS,
  RENDER_ANIM_HEADER_BYTES,
  RENDER_ANIM_MAGIC,
  RENDER_ANIM_MAX_INSTANCES,
  RENDER_ANIM_RECORD_BYTES,
  RENDER_HERO_MAX_COUNT,
  RENDER_HERO_RECORD_BYTE_OFFSETS,
  RENDER_HERO_RECORD_BYTES,
  RENDER_HERO_TABLE_BYTE_OFFSETS,
  RENDER_HERO_TABLE_BYTES,
  RENDER_HERO_TABLE_MAGIC,
  RENDER_MAX_INSTANCES,
  RENDER_WEBGL2_TEX_WIDTH,
  STATIC_MAT_COVER,
  STATIC_MAT_DOOR,
  STATIC_MAT_FLOOR,
  STATIC_MAT_HALL,
} from '@gerry-engine/abi';
import {
  ANIM_INSTANCES_PER_WEBGL2_ROW,
  CollisionDebugOverlay,
  DebugDrawOverlay,
  HeroSkinningManager,
  KTX2_IDENTIFIER,
  NavDebugOverlay,
  RENDER_ANIM_WEBGL2_TEX_HEIGHT,
  StaticArchitectureBuilder,
  VAT_ASSET_FORMAT,
  WasmRenderArenaSync,
  buildVatClipTableArray,
  computeVatClipTableHash,
  createCohortNodeMaterial,
  createDualTierAnimStorageResources,
  createDualTierStorageResources,
  createDynamicDoorCohortPreset,
  createLowPolyBulletPreset,
  createVatAssetFromArrays,
  createVatBindingFromAsset,
  createVatSampleNodes,
  decodeAnimClipPhase,
  decodeOctNormalUNorm,
  encodeAnimClipPhase,
  encodeOctNormalUNorm8,
  loadVatKtx2DataTexture,
  parseVatMetadata,
  validateIndexedVatGeometry,
  vatSampleCpu,
} from '../src/index.js';

function buildRawKtx2Level0(
  vkFormat: number,
  typeSize: number,
  width: number,
  height: number,
  payload: Uint8Array,
  supercompression = KHR_SUPERCOMPRESSION_NONE,
): Uint8Array {
  const container = createDefaultContainer();
  container.vkFormat = vkFormat;
  container.typeSize = typeSize;
  container.pixelWidth = width;
  container.pixelHeight = height;
  container.pixelDepth = 0;
  container.layerCount = 0;
  container.faceCount = 1;
  container.supercompressionScheme = supercompression;
  const levelData =
    supercompression === KHR_SUPERCOMPRESSION_ZSTD &&
    typeof (nodeZlib as unknown as { zstdCompressSync?: (b: Uint8Array) => Uint8Array })
      .zstdCompressSync === 'function'
      ? new Uint8Array(
          (nodeZlib as unknown as { zstdCompressSync: (b: Uint8Array) => Uint8Array }).zstdCompressSync(
            payload,
          ),
        )
      : payload;
  container.levels = [
    {
      levelData,
      uncompressedByteLength: payload.byteLength,
    },
  ];
  return writeKtx2Container(container);
}

describe('VAT + Hero Skinning + Collision/Nav Debug (@gerry-engine/renderer-webgpu)', () => {
  it('parses gerry.vat/1 metadata, loads KTX2 with flipY=false, and matches CPU VAT frame/oct-normal math', async () => {
    const meta = parseVatMetadata({
      format: VAT_ASSET_FORMAT,
      vertexCount: 4,
      texWidth: 4,
      texHeight: 4,
      posScale: 1,
      clips: [
        { name: 'idle', firstFrame: 0, frameCount: 2, loop: true },
        { name: 'die', firstFrame: 2, frameCount: 2, loop: false },
      ],
    });
    expect(meta.clips).toHaveLength(2);
    expect(computeVatClipTableHash(meta)).toBeGreaterThan(0);

    // Clamp precision check: phase=1.0 never overflows into next clip ID in f32
    const packedMax = encodeAnimClipPhase(3, 1.0);
    expect(Math.floor(Math.fround(packedMax))).toBe(3);
    const [decClip, decPhase] = decodeAnimClipPhase(packedMax);
    expect(decClip).toBe(3);
    expect(decPhase).toBeLessThan(1);

    // Octahedral UNORM8 normal roundtrip
    const oct = encodeOctNormalUNorm8(0.3, -0.8, 0.52);
    const decoded = decodeOctNormalUNorm(oct[0] / 255, oct[1] / 255);
    expect(decoded[0]).toBeCloseTo(0.3 / Math.hypot(0.3, -0.8, 0.52), 1);
    expect(decoded[1]).toBeCloseTo(-0.8 / Math.hypot(0.3, -0.8, 0.52), 1);

    // Raw KTX2 RGBA16F position delta + RG8 normal texture loading
    const posU16 = new Uint16Array(4 * 4 * 4);
    // Vertex 2 at frame 1 (clip 0 frame 1) delta = (0.5, 1.25, -0.75)
    const idxFrame1Vert2 = (1 * 4 + 2) * 4;
    posU16[idxFrame1Vert2] = THREE.DataUtils.toHalfFloat(0.5);
    posU16[idxFrame1Vert2 + 1] = THREE.DataUtils.toHalfFloat(1.25);
    posU16[idxFrame1Vert2 + 2] = THREE.DataUtils.toHalfFloat(-0.75);
    posU16[idxFrame1Vert2 + 3] = THREE.DataUtils.toHalfFloat(1.0);

    const posKtx2 = buildRawKtx2Level0(
      VK_FORMAT_R16G16B16A16_SFLOAT,
      2,
      4,
      4,
      new Uint8Array(posU16.buffer),
      KHR_SUPERCOMPRESSION_ZSTD,
    );
    const nrmRg8 = new Uint8Array(4 * 4 * 2);
    nrmRg8.fill(128);
    const nrmKtx2 = buildRawKtx2Level0(
      VK_FORMAT_R8G8_UNORM,
      1,
      4,
      4,
      nrmRg8,
      KHR_SUPERCOMPRESSION_NONE,
    );

    const posTex = await loadVatKtx2DataTexture(posKtx2);
    const nrmTex = await loadVatKtx2DataTexture(nrmKtx2);
    expect(posTex.flipY).toBe(false);
    expect(posTex.minFilter).toBe(THREE.NearestFilter);
    expect(posTex.colorSpace).toBe(THREE.NoColorSpace);
    expect(posTex.type).toBe(THREE.HalfFloatType);
    expect((posTex.image.data as Uint16Array)[idxFrame1Vert2 + 1]).toBe(
      THREE.DataUtils.toHalfFloat(1.25),
    );
    expect(nrmTex.flipY).toBe(false);
    expect(nrmTex.format).toBe(THREE.RGFormat);

    // CPU sampling parity (frame 0..1 midpoint at clip 0 phase 0.25 -> 0.5 frame)
    const posF32 = new Float32Array(4 * 4 * 4);
    posF32[idxFrame1Vert2] = 0.5;
    posF32[idxFrame1Vert2 + 1] = 1.25;
    posF32[idxFrame1Vert2 + 2] = -0.75;
    const sampled: [number, number, number] = [0, 0, 0];
    vatSampleCpu(meta, posF32, 2, encodeAnimClipPhase(0, 0.25), sampled);
    expect(sampled[0]).toBeCloseTo(0.25, 4);
    expect(sampled[1]).toBeCloseTo(0.625, 4);
    expect(sampled[2]).toBeCloseTo(-0.375, 4);

    // Indexed geometry invariant + TSL VAT material skips normal fetch in castShadowPositionNode
    const nonIndexed = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
    expect(() => validateIndexedVatGeometry(nonIndexed)).toThrow(/indexed/i);

    const indexed = new THREE.BufferGeometry();
    indexed.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(12), 3));
    indexed.setIndex([0, 1, 2, 2, 3, 0]);
    expect(() => validateIndexedVatGeometry(indexed, 4)).not.toThrow();

    const vatAsset = createVatAssetFromArrays(meta, posF32, nrmRg8, THREE.RGFormat);
    const binding = createVatBindingFromAsset(vatAsset);
    const storageRes = createDualTierStorageResources(true);
    const animStorageRes = createDualTierAnimStorageResources(true);
    expect(animStorageRes.isWebGPU).toBe(true);

    const webglAnimStorage = createDualTierAnimStorageResources(false);
    expect(webglAnimStorage.webglDataTex?.image.width).toBe(RENDER_WEBGL2_TEX_WIDTH);
    expect(webglAnimStorage.webglDataTex?.image.height).toBe(RENDER_ANIM_WEBGL2_TEX_HEIGHT);

    const cohortMat = createCohortNodeMaterial(
      { name: 'ZombieVAT', vat: binding },
      storageRes,
      animStorageRes,
    );
    expect(cohortMat.uAnimFirst).not.toBeNull();
    expect(cohortMat.material.positionNode).not.toBeNull();
    expect(cohortMat.material.castShadowPositionNode).not.toBeNull();

    const vatNodes = createVatSampleNodes(
      binding,
      cohortMat.uFirstInstance as never,
    );
    expect(vatNodes.meta.castShadowSkipsNormalFetch).toBe(true);
    expect(vatNodes.meta.hasNormalMap).toBe(true);
    expect(buildVatClipTableArray(meta)).toHaveLength(32);

    posTex.dispose();
    nrmTex.dispose();
    vatAsset.dispose();
    storageRes.dispose();
    animStorageRes.dispose();
    webglAnimStorage.dispose();
    nonIndexed.dispose();
    indexed.dispose();
  });

  it('syncs RenderAnimRecord + RenderHeroTable across WebGPU, WebGL2 partial rows, and memory.grow()', () => {
    // 1 page = 64 KiB; allocate enough pages for anim + hero tables cleanly
    const mem = new WebAssembly.Memory({ initial: 16 });
    const animHdrOffset = 64;
    const animBufOffset = 256;
    const maxAnimBytes = RENDER_ANIM_MAX_INSTANCES * RENDER_ANIM_RECORD_BYTES;
    const heroTblOffset = ((animBufOffset + maxAnimBytes + 63) & ~63) >>> 0;

    // Grow memory to fit animBuf + heroTbl
    const neededBytes = heroTblOffset + RENDER_HERO_TABLE_BYTES;
    const neededPages = Math.ceil(neededBytes / 65536);
    if (neededPages > 16) {
      mem.grow(neededPages - 16);
    }

    const writeTables = (): void => {
      const hdrU32 = new Uint32Array(
        mem.buffer,
        animHdrOffset,
        RENDER_ANIM_HEADER_BYTES >>> 2,
      );
      hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.magic >>> 2] = RENDER_ANIM_MAGIC;
      hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.flags >>> 2] = 1;
      hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.animBufByteOffset >>> 2] = animBufOffset;
      hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.animFirstInstance >>> 2] = 128;
      hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.animInstanceCount >>> 2] = 2500;
      hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.clipTableHash >>> 2] = 0x1234abcd;
      hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.heroTableByteOffset >>> 2] = heroTblOffset;
      hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.heroCount >>> 2] = 1;

      const animF32 = new Float32Array(mem.buffer, animBufOffset, 2500 * 4);
      animF32[0] = encodeAnimClipPhase(1, 0.5);
      animF32[2] = 7;

      const heroU32 = new Uint32Array(
        mem.buffer,
        heroTblOffset,
        RENDER_HERO_TABLE_BYTES >>> 2,
      );
      const heroF32 = new Float32Array(
        mem.buffer,
        heroTblOffset,
        RENDER_HERO_TABLE_BYTES >>> 2,
      );
      heroU32[RENDER_HERO_TABLE_BYTE_OFFSETS.magic >>> 2] = RENDER_HERO_TABLE_MAGIC;
      heroU32[RENDER_HERO_TABLE_BYTE_OFFSETS.count >>> 2] = 1;
      heroU32[RENDER_HERO_TABLE_BYTE_OFFSETS.maxHeroes >>> 2] = RENDER_HERO_MAX_COUNT;

      const recWord = RENDER_HERO_TABLE_BYTE_OFFSETS.heroes >>> 2;
      heroF32[recWord + (RENDER_HERO_RECORD_BYTE_OFFSETS.posScale >>> 2)] = 10;
      heroF32[recWord + (RENDER_HERO_RECORD_BYTE_OFFSETS.posScale >>> 2) + 1] = 2;
      heroF32[recWord + (RENDER_HERO_RECORD_BYTE_OFFSETS.posScale >>> 2) + 2] = -5;
      heroF32[recWord + (RENDER_HERO_RECORD_BYTE_OFFSETS.posScale >>> 2) + 3] = 1.25;
      heroF32[recWord + (RENDER_HERO_RECORD_BYTE_OFFSETS.anim >>> 2)] = encodeAnimClipPhase(
        2,
        0.75,
      );
      heroU32[recWord + (RENDER_HERO_RECORD_BYTE_OFFSETS.entityId >>> 2)] = 99;
      heroU32[recWord + (RENDER_HERO_RECORD_BYTE_OFFSETS.archetypeId >>> 2)] = 4;
    };

    writeTables();
    const sync = new WasmRenderArenaSync(RENDER_MAX_INSTANCES);

    // WebGPU SSBO path
    const gpuAnimRes = createDualTierAnimStorageResources(true);
    const gpuRes = sync.syncAnim(mem, animHdrOffset, {
      isWebGPU: true,
      renderer: null,
      animSsboAttr: gpuAnimRes.ssboAttr,
      animWebglDataTex: null,
    });
    expect(gpuRes.bufferRebound).toBe(true);
    expect(gpuRes.animFirstInstance).toBe(128);
    expect(gpuRes.animInstanceCount).toBe(2500);
    expect(gpuRes.uploadedBytes).toBe(2500 * RENDER_ANIM_RECORD_BYTES);
    expect(gpuRes.heroCount).toBe(1);

    const heroOut = {
      posScale: [0, 0, 0, 1] as [number, number, number, number],
      rotQuat: [0, 0, 0, 1] as [number, number, number, number],
      clipPhaseA: 0,
      clipBlendB: 0,
      variation: 0,
      fx: 0,
      entityId: 0,
      archetypeId: 0,
      flags: 0,
    };
    sync.readHero(0, heroOut);
    expect(heroOut.posScale).toEqual([10, 2, -5, 1.25]);
    expect(heroOut.entityId).toBe(99);
    expect(heroOut.archetypeId).toBe(4);
    expect(Math.floor(heroOut.clipPhaseA)).toBe(2);

    // Trap A: memory.grow() detachment triggers rebind on next syncAnim
    mem.grow(1);
    writeTables();
    const afterGrow = sync.syncAnim(mem, animHdrOffset, {
      isWebGPU: true,
      renderer: null,
      animSsboAttr: gpuAnimRes.ssboAttr,
      animWebglDataTex: null,
    });
    expect(afterGrow.bufferRebound).toBe(true);
    expect(sync.totalAnimRebinds).toBe(2);

    // WebGL2 DataTexture partial texSubImage2D upload (2500 anims across 2048-wide rows -> 2 rows!)
    const glAnimRes = createDualTierAnimStorageResources(false);
    (glAnimRes.webglDataTex as unknown as { version: number }).version = 1;
    const texSubImage2D = vi.fn();
    const mockRenderer = {
      backend: {
        gl: {
          TEXTURE_2D: 0x0de1,
          RGBA: 0x1908,
          FLOAT: 0x1406,
          UNPACK_FLIP_Y_WEBGL: 0x9240,
          UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
          UNPACK_ALIGNMENT: 0x0cf5,
          bindTexture: vi.fn(),
          pixelStorei: vi.fn(),
          texSubImage2D,
        },
        get: () => ({ textureGPU: {} }),
      },
    } as unknown as WebGPURenderer;

    const glSyncRes = sync.syncAnim(mem, animHdrOffset, {
      isWebGPU: false,
      renderer: mockRenderer,
      animSsboAttr: null,
      animWebglDataTex: glAnimRes.webglDataTex,
    });
    expect(glSyncRes.activeWebGL2Rows).toBe(2);
    expect(ANIM_INSTANCES_PER_WEBGL2_ROW).toBe(2048);
    expect(texSubImage2D).toHaveBeenCalledTimes(1);
    expect(texSubImage2D.mock.calls[0]?.[5]).toBe(2); // activeRows = 2

    gpuAnimRes.dispose();
    glAnimRes.dispose();
  });

  it('poses pooled GPU-skinned Hero SkinnedMesh instances deterministically from (clip, phase)', () => {
    const scene = new THREE.Scene();
    const heroMgr = new HeroSkinningManager(scene, 32);

    // Build a minimal 2-bone SkinnedMesh hierarchy
    const geom = new THREE.BoxGeometry(1, 2, 1);
    const posCount = geom.getAttribute('position').count;
    const skinIdx = new Uint16Array(posCount * 4);
    const skinWts = new Float32Array(posCount * 4);
    for (let i = 0; i < posCount; i++) {
      skinIdx[i * 4] = 1;
      skinWts[i * 4] = 1;
    }
    geom.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(skinIdx, 4));
    geom.setAttribute('skinWeight', new THREE.Float32BufferAttribute(skinWts, 4));

    const rootBone = new THREE.Bone();
    rootBone.name = 'Root';
    const childBone = new THREE.Bone();
    childBone.name = 'Arm';
    rootBone.add(childBone);

    const mesh = new THREE.SkinnedMesh(geom, new THREE.MeshStandardMaterial());
    mesh.add(rootBone);
    const skeleton = new THREE.Skeleton([rootBone, childBone]);
    mesh.bind(skeleton);

    const clip0 = new THREE.AnimationClip('idle', 1.0, [
      new THREE.VectorKeyframeTrack('Arm.position', [0, 1], [0, 0, 0, 2, 0, 0]),
    ]);
    const clip1 = new THREE.AnimationClip('attack', 1.0, [
      new THREE.VectorKeyframeTrack('Arm.position', [0, 1], [0, 1, 0, 0, 5, 0]),
    ]);

    heroMgr.registerArchetype({
      archetypeId: 1,
      source: mesh,
      clips: [clip0, clip1],
      maxPoolSize: 32,
    });

    const mem = new WebAssembly.Memory({ initial: 4 });
    const animHdrOff = 64;
    const animBufOff = 256;
    const heroTblOff = 256 + 40960 * 16; // wait, use larger mem
    const needed = Math.ceil((heroTblOff + RENDER_HERO_TABLE_BYTES) / 65536);
    mem.grow(needed);

    const hdrU32 = new Uint32Array(mem.buffer, animHdrOff, 16);
    hdrU32[0] = RENDER_ANIM_MAGIC;
    hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.animBufByteOffset >>> 2] = animBufOff;
    hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.heroTableByteOffset >>> 2] = heroTblOff;
    hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.heroCount >>> 2] = 2;

    const hU32 = new Uint32Array(mem.buffer, heroTblOff, RENDER_HERO_TABLE_BYTES >>> 2);
    const hF32 = new Float32Array(mem.buffer, heroTblOff, RENDER_HERO_TABLE_BYTES >>> 2);
    hU32[RENDER_HERO_TABLE_BYTE_OFFSETS.magic >>> 2] = RENDER_HERO_TABLE_MAGIC;
    hU32[RENDER_HERO_TABLE_BYTE_OFFSETS.count >>> 2] = 2;
    hU32[RENDER_HERO_TABLE_BYTE_OFFSETS.maxHeroes >>> 2] = 32;

    // Hero 0: clip 0 at phase 0.5 -> Arm.position.x = 1.0
    const r0 = RENDER_HERO_TABLE_BYTE_OFFSETS.heroes >>> 2;
    hF32[r0] = 5;
    hF32[r0 + 3] = 1;
    hF32[r0 + 7] = 1;
    hF32[r0 + 8] = encodeAnimClipPhase(0, 0.5);
    hU32[r0 + (RENDER_HERO_RECORD_BYTE_OFFSETS.archetypeId >>> 2)] = 1;

    // Hero 1: clip 1 at phase 0.5 -> Arm.position.y = 3.0
    const r1 = (RENDER_HERO_TABLE_BYTE_OFFSETS.heroes + RENDER_HERO_RECORD_BYTES) >>> 2;
    hF32[r1] = -3;
    hF32[r1 + 3] = 1;
    hF32[r1 + 7] = 1;
    hF32[r1 + 8] = encodeAnimClipPhase(1, 0.5);
    hU32[r1 + (RENDER_HERO_RECORD_BYTE_OFFSETS.archetypeId >>> 2)] = 1;

    const sync = new WasmRenderArenaSync(RENDER_MAX_INSTANCES);
    const ssbo = { array: new Float32Array(RENDER_ANIM_MAX_INSTANCES * 4), itemSize: 4, count: RENDER_ANIM_MAX_INSTANCES, clearUpdateRanges: () => {}, addUpdateRange: () => {}, needsUpdate: false } as unknown as StorageBufferAttribute;
    const animRes = sync.syncAnim(mem, animHdrOff, {
      isWebGPU: true,
      renderer: null,
      animSsboAttr: ssbo,
      animWebglDataTex: null,
    });

    const posed = heroMgr.syncFromArena(sync, animRes.heroCount);
    expect(posed).toBe(2);
    expect(heroMgr.getPooledCount(1)).toBe(2);

    const active = heroMgr.getActiveInstances(1);
    expect(active).toHaveLength(2);
    const sm0 = active[0]!.getObjectByProperty('isSkinnedMesh', true) as THREE.SkinnedMesh;
    const sm1 = active[1]!.getObjectByProperty('isSkinnedMesh', true) as THREE.SkinnedMesh;
    expect(sm0.skeleton.boneTexture).not.toBeNull();
    expect(sm0.skeleton.boneTexture?.type).toBe(THREE.FloatType);
    expect(sm0.skeleton.bones[1]!.position.x).toBeCloseTo(1.0, 3);
    expect(sm1.skeleton.bones[1]!.position.y).toBeCloseTo(3.0, 3);

    // Reducing hero count hides pooled instances without disposing pool
    heroMgr.syncFromArena(sync, 0);
    expect(heroMgr.getActiveInstances(1)).toHaveLength(0);
    expect(active[0]!.visible).toBe(false);

    heroMgr.dispose();
    geom.dispose();
    skeleton.dispose();
  });

  it('builds generalized static boxes, door presets, GCOL debug wireframes, R8 navdebug overlay, and no-shadow bullets', () => {
    const builder = new StaticArchitectureBuilder();
    const mem = new WebAssembly.Memory({ initial: 1 });
    const f32 = new Float32Array(mem.buffer, 0, 5 * 8);
    // Floor, Cover, Hall, Door (skipped when dynamic), another Door
    f32.set([0, -1, 0, 20, 1, 20, STATIC_MAT_FLOOR, 1], 0);
    f32.set([4, 1, 0, 1, 1, 1, STATIC_MAT_COVER, 0.8], 8);
    f32.set([-10, 2, 0, 1, 2, 6, STATIC_MAT_HALL, 0.9], 16);
    f32.set([12, 1.9, 0, 0.3, 1.9, 1.6, STATIC_MAT_DOOR, 1.0], 24);
    f32.set([16, 1.9, 0, 0.3, 1.9, 1.6, STATIC_MAT_DOOR, 1.0], 32);

    const batched = builder.buildFromWasmBoxes(mem, 0, 5, 8, new Set([3]));
    expect(batched.instanceCount).toBe(4);

    const doorPreset = createDynamicDoorCohortPreset();
    expect(doorPreset.geometry.index).not.toBeNull();
    expect(doorPreset.material.castShadow).toBe(true);
    doorPreset.geometry.dispose();

    // Low-poly 8-tri unlit bullet preset with castShadow=false
    const bulletPreset = createLowPolyBulletPreset();
    expect(bulletPreset.geometry.index?.count).toBe(24); // 8 tris
    expect(bulletPreset.material.unlit).toBe(true);
    expect(bulletPreset.material.castShadow).toBe(false);
    expect(bulletPreset.material.receiveShadow).toBe(false);
    bulletPreset.geometry.dispose();

    // ?debug=collision GCOL v1 blob wireframe parser
    const secCount = 2;
    const secOffset = GCOL_HEADER_BYTES;
    const shapesOffset = secOffset + secCount * GCOL_SECTION_ENTRY_BYTES;
    const boxesOffset = shapesOffset + GCOL_SHAPE_BYTES;
    const totalBytes = boxesOffset + GCOL_BOX_BYTES;
    const gcol = new Uint8Array(totalBytes);
    const dv = new DataView(gcol.buffer);
    dv.setUint32(GCOL_HEADER_BYTE_OFFSETS.magic, GCOL_MAGIC, true);
    dv.setUint16(GCOL_HEADER_BYTE_OFFSETS.versionMajor, GCOL_VERSION_MAJOR, true);
    dv.setUint16(GCOL_HEADER_BYTE_OFFSETS.versionMinor, GCOL_VERSION_MINOR, true);
    dv.setUint16(GCOL_HEADER_BYTE_OFFSETS.sectionCount, secCount, true);
    dv.setUint16(GCOL_HEADER_BYTE_OFFSETS.headerBytes, GCOL_HEADER_BYTES, true);
    dv.setUint32(GCOL_HEADER_BYTE_OFFSETS.totalBytes, totalBytes, true);
    dv.setUint32(GCOL_HEADER_BYTE_OFFSETS.shapeCount, 1, true);

    dv.setUint32(secOffset + GCOL_SECTION_ENTRY_BYTE_OFFSETS.tag, GcolSectionTag.Shap, true);
    dv.setUint32(secOffset + GCOL_SECTION_ENTRY_BYTE_OFFSETS.offset, shapesOffset, true);
    dv.setUint32(secOffset + GCOL_SECTION_ENTRY_BYTE_OFFSETS.size, GCOL_SHAPE_BYTES, true);
    dv.setUint32(secOffset + GCOL_SECTION_ENTRY_BYTE_OFFSETS.count, 1, true);

    const s1 = secOffset + GCOL_SECTION_ENTRY_BYTES;
    dv.setUint32(s1 + GCOL_SECTION_ENTRY_BYTE_OFFSETS.tag, GcolSectionTag.Boxs, true);
    dv.setUint32(s1 + GCOL_SECTION_ENTRY_BYTE_OFFSETS.offset, boxesOffset, true);
    dv.setUint32(s1 + GCOL_SECTION_ENTRY_BYTE_OFFSETS.size, GCOL_BOX_BYTES, true);
    dv.setUint32(s1 + GCOL_SECTION_ENTRY_BYTE_OFFSETS.count, 1, true);

    dv.setUint8(shapesOffset + GCOL_SHAPE_BYTE_OFFSETS.kind, GcolShapeKind.Box);
    dv.setUint16(
      shapesOffset + GCOL_SHAPE_BYTE_OFFSETS.flags,
      GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_ACOUSTIC,
      true,
    );
    dv.setUint32(shapesOffset + GCOL_SHAPE_BYTE_OFFSETS.boxRef, 0, true);

    dv.setFloat32(boxesOffset + GCOL_BOX_BYTE_OFFSETS.halfExtents, 2, true);
    dv.setFloat32(boxesOffset + GCOL_BOX_BYTE_OFFSETS.halfExtents + 4, 2, true);
    dv.setFloat32(boxesOffset + GCOL_BOX_BYTE_OFFSETS.halfExtents + 8, 2, true);
    dv.setFloat32(boxesOffset + GCOL_BOX_BYTE_OFFSETS.quatXyzw + 12, 1, true);

    const colDebug = new CollisionDebugOverlay();
    const segs = colDebug.buildFromGcolBlob(gcol);
    expect(segs).toBe(12); // 12 edges per box
    colDebug.setVisible(true);
    expect(colDebug.object3d.visible).toBe(true);

    // ?navdebug=1 R8 DataTexture flow-field overlay
    const navDebug = new NavDebugOverlay();
    const navMem = new WebAssembly.Memory({ initial: 1 });
    const navInfoOff = 0;
    const navCellsOff = NAV_INFO_BYTES;
    const nu32 = new Uint32Array(navMem.buffer, navInfoOff, NAV_INFO_BYTES >>> 2);
    const nf32 = new Float32Array(navMem.buffer, navInfoOff, NAV_INFO_BYTES >>> 2);
    nu32[NAV_INFO_BYTE_OFFSETS.magic >>> 2] = NAV_INFO_MAGIC;
    nu32[NAV_INFO_BYTE_OFFSETS.version >>> 2] = GERRY_ABI_VERSION;
    nf32[NAV_INFO_BYTE_OFFSETS.originX >>> 2] = -8;
    nf32[NAV_INFO_BYTE_OFFSETS.originZ >>> 2] = -8;
    nf32[NAV_INFO_BYTE_OFFSETS.cellM >>> 2] = 1;
    nu32[NAV_INFO_BYTE_OFFSETS.w >>> 2] = 16;
    nu32[NAV_INFO_BYTE_OFFSETS.h >>> 2] = 16;
    nu32[NAV_INFO_BYTE_OFFSETS.gridHashLo >>> 2] = 0x11223344;
    nu32[NAV_INFO_BYTE_OFFSETS.gridHashHi >>> 2] = 0x55667788;

    const cells = new Uint8Array(navMem.buffer, navCellsOff, 16 * 16);
    cells.fill(NAV_DIR_E);
    cells[0] = NAV_WALL;
    cells[17] = NAV_AT_GOAL;
    cells[255] = NAV_UNREACHED;

    navDebug.setVisible(true);
    const snap = navDebug.updateFromWasm(navMem, navInfoOff, navCellsOff);
    expect(snap.width).toBe(16);
    expect(snap.uploaded).toBe(true);
    expect(navDebug.uploadCount).toBe(1);
    expect(navDebug.dataTexture?.format).toBe(THREE.RedFormat);
    expect(navDebug.dataTexture?.flipY).toBe(false);
    expect(navDebug.object3d.visible).toBe(true);

    // Steady-state frame with unchanged grid_hash & flags skips re-uploading Uint8Array
    const snap2 = navDebug.updateFromWasm(navMem, navInfoOff, navCellsOff);
    expect(snap2.uploaded).toBe(false);
    expect(navDebug.uploadCount).toBe(1);

    // Changing grid_hash triggers a fresh upload
    nu32[NAV_INFO_BYTE_OFFSETS.gridHashLo >>> 2] = 0x99aabbcc;
    const snap3 = navDebug.updateFromWasm(navMem, navInfoOff, navCellsOff);
    expect(snap3.uploaded).toBe(true);
    expect(navDebug.uploadCount).toBe(2);

    // Layer/slot/yOffset configuration forces layer re-upload across Cost/Flow/Integ/Overlay
    navDebug.setLayerConfig({ slot: 2, layer: NavDebugLayer.Cost, yOffset: 0.25 });
    expect(navDebug.slot).toBe(2);
    expect(navDebug.layer).toBe(NavDebugLayer.Cost);
    expect(navDebug.yOffset).toBe(0.25);
    const snapCost = navDebug.updateFromWasm(navMem, navInfoOff, navCellsOff);
    expect(snapCost.uploaded).toBe(true);
    expect(navDebug.uploadCount).toBe(3);

    // Cost layer ignores goal-only slotsLive changes when cost grid_hash stays unchanged
    nu32[NAV_INFO_BYTE_OFFSETS.slotsLive >>> 2] = 3;
    expect(navDebug.updateFromWasm(navMem, navInfoOff, navCellsOff).uploaded).toBe(false);

    // Integ and Overlay layers upload when switched
    navDebug.setLayerConfig({ layer: NavDebugLayer.Integ });
    expect(navDebug.updateFromWasm(navMem, navInfoOff, navCellsOff).uploaded).toBe(true);
    navDebug.setLayerConfig({ layer: NavDebugLayer.Overlay });
    expect(navDebug.updateFromWasm(navMem, navInfoOff, navCellsOff).uploaded).toBe(true);

    // Version mismatch fails loudly
    nu32[NAV_INFO_BYTE_OFFSETS.version >>> 2] = GERRY_ABI_VERSION + 1;
    expect(() => navDebug.updateFromWasm(navMem, navInfoOff, navCellsOff)).toThrow(/version/i);

    colDebug.dispose();
    navDebug.dispose();
    builder.dispose();
  });

  it('DebugDrawOverlay parses all primitive kinds into a single pre-allocated LineSegments draw call with category filtering', () => {
    const overlay = new DebugDrawOverlay(2048);
    const mem = new WebAssembly.Memory({ initial: 3 });
    const dv = new DataView(mem.buffer);
    const base = 64;
    const count = 6;

    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.magic, AI_DEBUG_MAGIC, true);
    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.version, AI_ABI_VERSION, true);
    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.capacity, 4096, true);
    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.count, count, true);
    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.dropped, 0, true);
    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.categoryMask, DEBUG_MASK_ALL, true);
    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.frameEpoch, 42, true);
    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.tick, 99, true);

    const writePrim = (
      idx: number,
      kind: number,
      categoryBitIndex: number,
      rgba8: number,
      p0: [number, number, number],
      p1: [number, number, number],
    ) => {
      const off =
        base + DEBUG_DRAW_BUFFER_BYTE_OFFSETS.prims + idx * DEBUG_DRAW_PRIMITIVE_BYTES;
      dv.setUint8(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.kind, kind);
      dv.setUint8(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.flags, 0);
      dv.setUint16(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.category, categoryBitIndex, true);
      dv.setUint32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.colorRgba8, rgba8, true);
      dv.setFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p0, p0[0], true);
      dv.setFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p0 + 4, p0[1], true);
      dv.setFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p0 + 8, p0[2], true);
      dv.setFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p1, p1[0], true);
      dv.setFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p1 + 4, p1[1], true);
      dv.setFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p1 + 8, p1[2], true);
    };

    // category 0 = DEBUG_MASK_PERCEPTION (bit 0), category 1 = DEBUG_MASK_LOS (bit 1)
    writePrim(0, DebugPrimitiveKind.Line, 0, 0xff0000ff, [0, 0, 0], [1, 2, 3]); // 2 verts (red)
    writePrim(1, DebugPrimitiveKind.Sphere, 1, 0xff00ff00, [4, 5, 6], [2, 0, 0]); // 48 verts (green)
    writePrim(2, DebugPrimitiveKind.Aabb, 0, 0xffff0000, [-1, 0, -1], [1, 2, 1]); // 24 verts (blue)
    writePrim(3, DebugPrimitiveKind.Arrow, 1, 0xffffffff, [0, 1, 0], [3, 1, 0]); // 6 verts
    writePrim(4, DebugPrimitiveKind.Point, 0, 0xffffffff, [5, 0, 5], [0.25, 0, 0]); // 6 verts
    writePrim(5, DebugPrimitiveKind.Circle, 1, 0xffffffff, [2, 0, 2], [3, 0, 0]); // 32 verts

    const posArrBefore = overlay.object3d.geometry.getAttribute('position').array;
    const colArrBefore = overlay.object3d.geometry.getAttribute('color').array;

    overlay.setVisible(true);
    const statsAll = overlay.updateFromWasm(mem, base, DEBUG_MASK_ALL);
    expect(statsAll.tick).toBe(99);
    expect(statsAll.frameEpoch).toBe(42);
    expect(statsAll.renderedPrimitives).toBe(6);
    expect(statsAll.vertexCount).toBe(2 + 48 + 24 + 6 + 6 + 32);
    expect(overlay.object3d.geometry.drawRange.start).toBe(0);
    expect(overlay.object3d.geometry.drawRange.count).toBe(118);
    expect(overlay.object3d.visible).toBe(true);
    // Color unpacking: 0xAABBGGRR -> first Line vertex is (r=1, g=0, b=0)
    expect((colArrBefore as Float32Array)[0]).toBeCloseTo(1, 5);
    expect((colArrBefore as Float32Array)[1]).toBeCloseTo(0, 5);
    expect((colArrBefore as Float32Array)[2]).toBeCloseTo(0, 5);

    // Filter to LOS only (category 1 -> Sphere 48 + Arrow 6 + Circle 32 = 86 verts) without re-allocating buffers
    const statsLos = overlay.updateFromWasm(mem, base, DEBUG_MASK_LOS);
    expect(statsLos.renderedPrimitives).toBe(3);
    expect(statsLos.vertexCount).toBe(48 + 6 + 32);
    expect(overlay.object3d.geometry.drawRange.count).toBe(86);
    expect(overlay.object3d.geometry.getAttribute('position').array).toBe(posArrBefore);
    expect(overlay.object3d.geometry.getAttribute('color').array).toBe(colArrBefore);

    // Filter to Perception only -> Line 2 + Aabb 24 + Point 6 = 32 verts
    overlay.setCategoryMask(DEBUG_MASK_PERCEPTION);
    const statsPercept = overlay.updateFromWasm(mem, base);
    expect(statsPercept.renderedPrimitives).toBe(3);
    expect(statsPercept.vertexCount).toBe(32);

    // Bad version fails cleanly
    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.version, AI_ABI_VERSION + 1, true);
    expect(() => overlay.updateFromWasm(mem, base)).toThrow(/version/i);

    overlay.dispose();
  });

  it('DebugDrawOverlay renders Circle in XY plane (and Arrow wings in XY) when dim === 2, vs XZ plane for dim === 3', () => {
    const overlay = new DebugDrawOverlay(1024);
    const mem = new WebAssembly.Memory({ initial: 3 });
    const dv = new DataView(mem.buffer);
    const base = 64;

    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.magic, AI_DEBUG_MAGIC, true);
    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.version, AI_ABI_VERSION, true);
    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.capacity, 4096, true);
    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.count, 2, true);
    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.dropped, 0, true);
    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.categoryMask, DEBUG_MASK_ALL, true);
    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.frameEpoch, 7, true);
    dv.setUint32(base + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.tick, 12, true);

    const writePrim = (
      idx: number,
      kind: number,
      categoryBitIndex: number,
      rgba8: number,
      p0: [number, number, number],
      p1: [number, number, number],
    ) => {
      const off =
        base + DEBUG_DRAW_BUFFER_BYTE_OFFSETS.prims + idx * DEBUG_DRAW_PRIMITIVE_BYTES;
      dv.setUint8(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.kind, kind);
      dv.setUint8(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.flags, 0);
      dv.setUint16(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.category, categoryBitIndex, true);
      dv.setUint32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.colorRgba8, rgba8, true);
      dv.setFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p0, p0[0], true);
      dv.setFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p0 + 4, p0[1], true);
      dv.setFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p0 + 8, p0[2], true);
      dv.setFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p1, p1[0], true);
      dv.setFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p1 + 4, p1[1], true);
      dv.setFloat32(off + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p1 + 8, p1[2], true);
    };

    // Prim 0: Circle centered at (2, -5, 0.25) with radius 3
    writePrim(0, DebugPrimitiveKind.Circle, 0, 0xffffffff, [2, -5, 0.25], [3, 0, 0]);
    // Prim 1: Horizontal 2D Arrow from (1, 2, 0.25) to (4, 2, 0.25)
    writePrim(1, DebugPrimitiveKind.Arrow, 0, 0xffffffff, [1, 2, 0.25], [4, 2, 0.25]);

    const posAttr = overlay.object3d.geometry.getAttribute('position') as THREE.BufferAttribute;
    overlay.setVisible(true);

    // dim === 2 -> Circle lies flat in XY at z = 0.25; Arrow wings fan out in Y at z = 0.25
    const stats2d = overlay.updateFromWasm(mem, base, DEBUG_MASK_ALL, 2);
    expect(stats2d.renderedPrimitives).toBe(2);
    expect(stats2d.vertexCount).toBe(32 + 6);

    let minY = Infinity;
    let maxY = -Infinity;
    for (let v = 0; v < 32; v++) {
      const vx = posAttr.getX(v);
      const vy = posAttr.getY(v);
      const vz = posAttr.getZ(v);
      expect(vz).toBeCloseTo(0.25, 5);
      expect((vx - 2) * (vx - 2) + (vy + 5) * (vy + 5)).toBeCloseTo(9, 4);
      if (vy < minY) minY = vy;
      if (vy > maxY) maxY = vy;
    }
    expect(minY).toBeCloseTo(-8, 4);
    expect(maxY).toBeCloseTo(-2, 4);

    // Arrow vertices 32..37: shaft + wings all at z = 0.25, with wing tips offset in Y
    for (let v = 32; v < 38; v++) {
      expect(posAttr.getZ(v)).toBeCloseTo(0.25, 5);
    }
    expect(Math.abs(posAttr.getY(35) - 2)).toBeGreaterThan(0.1);
    expect(Math.abs(posAttr.getY(37) - 2)).toBeGreaterThan(0.1);

    // dim === 3 -> Circle lies flat in XZ at y = -5
    overlay.updateFromWasm(mem, base, DEBUG_MASK_ALL, 3);
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (let v = 0; v < 32; v++) {
      const vx = posAttr.getX(v);
      const vy = posAttr.getY(v);
      const vz = posAttr.getZ(v);
      expect(vy).toBeCloseTo(-5, 5);
      expect((vx - 2) * (vx - 2) + (vz - 0.25) * (vz - 0.25)).toBeCloseTo(9, 4);
      if (vz < minZ) minZ = vz;
      if (vz > maxZ) maxZ = vz;
    }
    expect(minZ).toBeCloseTo(-2.75, 4);
    expect(maxZ).toBeCloseTo(3.25, 4);

    overlay.dispose();
  });
});
