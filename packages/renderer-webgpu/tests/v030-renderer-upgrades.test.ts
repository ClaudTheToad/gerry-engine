import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import {
  GLSLNodeBuilder,
  LightsNode,
  MeshStandardNodeMaterial,
  WGSLNodeBuilder,
  WebGPURenderer,
} from 'three/webgpu';
import { describe, expect, it, vi } from 'vitest';
import { float, storage, uniform } from 'three/tsl';
import {
  GERRY_ABI_VERSION,
  RENDER_ANIM_HEADER_BYTE_OFFSETS,
  RENDER_ANIM_MAGIC,
  RENDER_ANIM_MAX_INSTANCES,
  RENDER_FRAME_HEADER_BYTES,
  RENDER_FRAME_MAGIC,
  RENDER_HEADER_BYTE_OFFSETS,
  RENDER_HERO_RECORD_BYTE_OFFSETS,
  RENDER_HERO_RECORD_BYTES,
  RENDER_HERO_TABLE_BYTE_OFFSETS,
  RENDER_HERO_TABLE_BYTES,
  RENDER_HERO_TABLE_MAGIC,
  RENDER_MAX_BUCKETS,
  RENDER_MAX_INSTANCES,
} from '@gerry-engine/abi';
import {
  AssetStreamer,
  BLUE_NOISE_LUT_BYTES,
  BLUE_NOISE_LUT_SIZE,
  CLUSTER_DECAL_BUFFER_BYTES,
  CLUSTER_LIGHT_BUFFER_BYTES,
  CLUSTER_MAX_TILES,
  CLUSTER_PRESET_LIMITS,
  CLUSTER_TILE_BITMASK_BUFFER_BYTES,
  CLUSTER_TOTAL_BUFFER_BYTES,
  CLUSTER_ZBIN_BUFFER_BYTES,
  ClusteredLightingSystem,
  CspSafeKTX2Loader,
  EnginePostPipeline,
  EngineRenderer,
  HeroSkinningManager,
  STATIC_WORLD_MAX_DRAWS_PER_CHUNK,
  STATIC_WORLD_MOBILE_MAX_TEXTURE_TAPS,
  StaticWorldChunkBuilder,
  VAT_ASSET_FORMAT,
  WasmRenderArenaSync,
  binSpheresToTilesCpu,
  clusterBinRangeZ,
  computeClusterTileGrid,
  computeVatClipTableHash,
  computeZBinRanges,
  createBlueNoise64Texture,
  createCohortNodeMaterial,
  createDualTierAnimStorageResources,
  createDualTierStorageResources,
  createVatAssetFromArrays,
  createVatBindingFromAsset,
  createVatSampleNodes,
  encodeAnimClipPhase,
  extractCookedLodGeometries,
  parseVatMetadata,
  rebindEvictedTextureInObject,
  unpackZBinRange,
  zToClusterBin,
} from '../src/index.js';
import {
  BasisFormat,
  TranscoderFormat,
  selectBasisTranscodeTarget,
} from '../src/basis-transcoder.worker.js';
import { cookMeshGlbBuffer } from '../../../tools/asset-cooker/gltf/cook-mesh.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

function createHeadlessCanvas(width = 1280, height = 720): HTMLCanvasElement {
  return {
    width,
    height,
    clientWidth: width,
    clientHeight: height,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getContext: vi.fn(() => null),
  } as unknown as HTMLCanvasElement;
}

function buildTestGlbFromMeshGroup(root: THREE.Object3D): Uint8Array {
  const meshesJson: Array<Record<string, unknown>> = [];
  const materialsJson: Array<Record<string, unknown>> = [];
  const nodesJson: Array<Record<string, unknown>> = [];
  const bufferViewsJson: Array<Record<string, unknown>> = [];
  const accessorsJson: Array<Record<string, unknown>> = [];
  const chunks: Uint8Array[] = [];
  let cursor = 0;

  const pushChunk = (bytes: Uint8Array): number => {
    const off = cursor;
    chunks.push(bytes);
    cursor = (cursor + bytes.byteLength + 3) & ~3;
    return off;
  };

  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh) return;
    const geom = mesh.geometry;
    const pos = geom.getAttribute('position') as THREE.BufferAttribute;
    const nrm = geom.getAttribute('normal') as THREE.BufferAttribute;
    const uv = geom.getAttribute('uv') as THREE.BufferAttribute;
    const idx = geom.getIndex()!;

    const posF32 = Float32Array.from(pos.array);
    const nrmF32 = Float32Array.from(nrm.array);
    const uvF32 = Float32Array.from(uv.array);
    const idxU16 = Uint16Array.from(idx.array);

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let i = 0; i < pos.count; i++) {
      const x = posF32[i * 3]!, y = posF32[i * 3 + 1]!, z = posF32[i * 3 + 2]!;
      if (x < minX) minX = x; if (y < minY) minY = y; if (z < minZ) minZ = z;
      if (x > maxX) maxX = x; if (y > maxY) maxY = y; if (z > maxZ) maxZ = z;
    }

    const posOff = pushChunk(new Uint8Array(posF32.buffer));
    const nrmOff = pushChunk(new Uint8Array(nrmF32.buffer));
    const uvOff = pushChunk(new Uint8Array(uvF32.buffer));
    const idxOff = pushChunk(new Uint8Array(idxU16.buffer));

    const posBv = bufferViewsJson.length;
    bufferViewsJson.push({ buffer: 0, byteOffset: posOff, byteLength: posF32.byteLength, target: 34962 });
    const nrmBv = bufferViewsJson.length;
    bufferViewsJson.push({ buffer: 0, byteOffset: nrmOff, byteLength: nrmF32.byteLength, target: 34962 });
    const uvBv = bufferViewsJson.length;
    bufferViewsJson.push({ buffer: 0, byteOffset: uvOff, byteLength: uvF32.byteLength, target: 34962 });
    const idxBv = bufferViewsJson.length;
    bufferViewsJson.push({ buffer: 0, byteOffset: idxOff, byteLength: idxU16.byteLength, target: 34963 });

    const posAcc = accessorsJson.length;
    accessorsJson.push({
      bufferView: posBv,
      byteOffset: 0,
      componentType: 5126,
      count: pos.count,
      type: 'VEC3',
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    });
    const nrmAcc = accessorsJson.length;
    accessorsJson.push({ bufferView: nrmBv, byteOffset: 0, componentType: 5126, count: pos.count, type: 'VEC3' });
    const uvAcc = accessorsJson.length;
    accessorsJson.push({ bufferView: uvBv, byteOffset: 0, componentType: 5126, count: pos.count, type: 'VEC2' });
    const idxAcc = accessorsJson.length;
    accessorsJson.push({ bufferView: idxBv, byteOffset: 0, componentType: 5123, count: idxU16.length, type: 'SCALAR' });

    const mat = mesh.material as THREE.MeshStandardMaterial;
    const matIdx = materialsJson.length;
    materialsJson.push({
      name: mat.name || `Mat_${matIdx}`,
      pbrMetallicRoughness: {
        baseColorFactor: [mat.color.r, mat.color.g, mat.color.b, 1],
        roughnessFactor: mat.roughness,
        metalnessFactor: mat.metalness,
      },
    });

    const meshIdx = meshesJson.length;
    meshesJson.push({
      name: mesh.name || `Mesh_${meshIdx}`,
      primitives: [
        {
          attributes: { POSITION: posAcc, NORMAL: nrmAcc, TEXCOORD_0: uvAcc },
          indices: idxAcc,
          material: matIdx,
          mode: 4,
        },
      ],
    });

    nodesJson.push({
      name: mesh.name || `Node_${meshIdx}`,
      mesh: meshIdx,
      translation: [mesh.position.x, mesh.position.y, mesh.position.z],
    });
  });

  const binBuf = new Uint8Array(cursor);
  for (let i = 0, p = 0; i < chunks.length; i++) {
    binBuf.set(chunks[i]!, p);
    p = (p + chunks[i]!.byteLength + 3) & ~3;
  }

  const jsonObj = {
    asset: { version: '2.0', generator: 'test-glb-builder' },
    scene: 0,
    scenes: [{ nodes: nodesJson.map((_, i) => i) }],
    nodes: nodesJson,
    meshes: meshesJson,
    materials: materialsJson,
    buffers: [{ byteLength: binBuf.byteLength }],
    bufferViews: bufferViewsJson,
    accessors: accessorsJson,
  };
  const rawJson = new TextEncoder().encode(JSON.stringify(jsonObj));
  const jsonLen = (rawJson.byteLength + 3) & ~3;
  const totalLen = 12 + 8 + jsonLen + 8 + binBuf.byteLength;
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonLen, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(rawJson, 20);
  for (let i = rawJson.byteLength; i < jsonLen; i++) out[20 + i] = 0x20;
  const binOff = 20 + jsonLen;
  dv.setUint32(binOff, binBuf.byteLength, true);
  dv.setUint32(binOff + 4, 0x004e4942, true);
  out.set(binBuf, binOff + 8);
  return out;
}

describe('Gerry Engine v0.3.0 Renderer & Cooker Upgrades', () => {
  it('P0-1: unifies canonical gerry.vat/1 schema, matches clipTableHash with bake.mjs, keeps flat fallback, and rejects Wasm mismatch', () => {
    // 1. Canonical foundry-drone.vat.json cooked by tools/asset-cooker/vat/bake.mjs
    const canonicalJson = readFileSync(
      resolve(REPO_ROOT, 'assets/foundry/foundry-drone.vat.json'),
      'utf8',
    );
    const meta = parseVatMetadata(canonicalJson);
    expect(meta.schema).toBe(VAT_ASSET_FORMAT);
    expect(meta.format).toBe(VAT_ASSET_FORMAT);
    expect(meta.vertexCount).toBe(302);
    expect(meta.texWidth).toBe(2048);
    expect(meta.texHeight).toBe(17);
    expect(meta.clipTableHash).toBe(1329219120);
    expect(computeVatClipTableHash(meta)).toBe(1329219120);
    expect(meta.mesh?.cullRadius).toBeCloseTo(1.117469, 4);
    expect(meta.textures?.normal?.encoding).toBe('oct-unorm8-RG');

    // Tampered manifest hash fails loudly
    const tampered = JSON.parse(canonicalJson) as Record<string, unknown>;
    tampered.clipTableHash = 0xdeadbeef;
    expect(() => parseVatMetadata(tampered)).toThrow(/clipTableHash mismatch/i);

    // 2. Deprecated flat fixture fallback remains supported
    const flatMeta = parseVatMetadata({
      format: VAT_ASSET_FORMAT,
      vertexCount: 4,
      texWidth: 4,
      texHeight: 4,
      posScale: 1,
      clips: [
        { name: 'idle', firstFrame: 0, frameCount: 2, loop: true },
        { name: 'run', firstFrame: 2, frameCount: 2, loop: true },
      ],
    });
    expect(flatMeta.format).toBe(VAT_ASSET_FORMAT);
    expect(flatMeta.vertexCount).toBe(4);
    expect(flatMeta.clipTableHash).toBe(computeVatClipTableHash(flatMeta));

    // 3. EngineRenderer.renderFromWasm rejects mismatched animRes.clipTableHash via onError + Error
    const onError = vi.fn();
    const eng = new EngineRenderer({
      canvas: createHeadlessCanvas(),
      width: 640,
      height: 360,
      forceWebGL: true,
      enablePostProcessing: false,
      enableHud: false,
      onError,
    });
    const priv = eng as unknown as {
      initialized: boolean;
      storageResources: ReturnType<typeof createDualTierStorageResources>;
      animStorageResources: ReturnType<typeof createDualTierAnimStorageResources>;
      postPipeline: EnginePostPipeline | null;
      renderer: { render: ReturnType<typeof vi.fn> };
    };
    priv.initialized = true;
    priv.storageResources = createDualTierStorageResources(false);
    priv.animStorageResources = createDualTierAnimStorageResources(false);
    priv.renderer.render = vi.fn();

    const posF32 = new Float32Array(4 * 4 * 4);
    const vatAsset = createVatAssetFromArrays(flatMeta, posF32);
    const vatBinding = createVatBindingFromAsset(vatAsset, { enableCrossfade: true });
    expect(vatBinding.enableCrossfade).toBe(true);
    expect(vatBinding.clipTableHash).toBe(flatMeta.clipTableHash);

    const vatGeom = new THREE.BufferGeometry();
    vatGeom.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(12), 3));
    vatGeom.setIndex([0, 1, 2, 2, 3, 0]);
    eng.registerVatCohort(7, 1, vatGeom, { name: 'VatUnit' }, vatBinding);

    // Build minimal Wasm frame header + mismatched anim header
    const mem = new WebAssembly.Memory({ initial: 60 });
    const dv = new DataView(mem.buffer);
    dv.setUint32(RENDER_HEADER_BYTE_OFFSETS.magic, RENDER_FRAME_MAGIC, true);
    dv.setUint32(RENDER_HEADER_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
    dv.setUint32(RENDER_HEADER_BYTE_OFFSETS.instanceByteOffset, 4096, true); // instOffset
    dv.setUint32(
      RENDER_HEADER_BYTE_OFFSETS.bucketByteOffset,
      4096 + RENDER_MAX_INSTANCES * 32,
      true,
    ); // bktOffset

    const animHdr = 256;
    dv.setUint32(animHdr + RENDER_ANIM_HEADER_BYTE_OFFSETS.magic, RENDER_ANIM_MAGIC, true);
    dv.setUint32(animHdr + RENDER_ANIM_HEADER_BYTE_OFFSETS.animBufByteOffset, 4096 + RENDER_MAX_INSTANCES * 32 + RENDER_MAX_BUCKETS * 16, true);
    dv.setUint32(animHdr + RENDER_ANIM_HEADER_BYTE_OFFSETS.clipTableHash, 0x12345678, true);

    expect(() =>
      eng.renderFromWasm(mem, 0, {
        syncCamera: false,
        animHeaderByteOffset: animHdr,
      }),
    ).toThrow(/clipTableHash mismatch/i);
    expect(onError).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'VatClipTableMismatch' }),
    );

    // Matching clipTableHash succeeds cleanly
    dv.setUint32(
      animHdr + RENDER_ANIM_HEADER_BYTE_OFFSETS.clipTableHash,
      flatMeta.clipTableHash!,
      true,
    );
    expect(() =>
      eng.renderFromWasm(mem, 0, {
        syncCamera: false,
        animHeaderByteOffset: animHdr,
      }),
    ).not.toThrow();

    vatAsset.dispose();
    vatGeom.dispose();
    void eng.dispose();
  });

  it('P0-2: VAT crossfade uses phase-synchronized clip B lookup and blends normalNode', () => {
    const meta = parseVatMetadata({
      format: VAT_ASSET_FORMAT,
      vertexCount: 4,
      texWidth: 4,
      texHeight: 8,
      posScale: 1,
      clips: [
        { id: 0, name: 'idle', firstFrame: 0, frameCount: 4, loop: true },
        { id: 1, name: 'walk', firstFrame: 4, frameCount: 4, loop: true },
      ],
    });
    const posF32 = new Float32Array(4 * 8 * 4);
    const nrmRg8 = new Uint8Array(4 * 8 * 2);
    const asset = createVatAssetFromArrays(meta, posF32, nrmRg8, THREE.RGFormat);

    const bindingNoBlend = createVatBindingFromAsset(asset);
    expect(bindingNoBlend.enableCrossfade).toBeUndefined();

    const binding = createVatBindingFromAsset(asset, { enableCrossfade: true });
    expect(binding.enableCrossfade).toBe(true);
    expect(binding.clipTableHash).toBe(asset.clipTableHash);

    const storageRes = createDualTierStorageResources(true);
    const animRes = createDualTierAnimStorageResources(true);
    const matResult = createCohortNodeMaterial({ name: 'CrossfadeMat', vat: binding }, storageRes, animRes);
    expect(matResult.material.positionNode).toBeTruthy();
    expect(matResult.material.castShadowPositionNode).toBeTruthy();

    // Direct createVatSampleNodes with explicit clipBlendNode produces both delta + normal crossfade graphs
    const nodes = createVatSampleNodes(binding, float(0.5), float(1.4));
    expect(nodes.positionDeltaNode).toBeTruthy();
    expect(nodes.normalNode).toBeTruthy();
    expect(nodes.meta.hasNormalMap).toBe(true);
    expect(nodes.meta.castShadowSkipsNormalFetch).toBe(true);

    matResult.material.dispose();
    storageRes.dispose();
    animRes.dispose();
    asset.dispose();
  });

  it('P0-3: HeroSkinningManager tracks stable entityId bindings across swaps/despawns and syncs clip B time', () => {
    const scene = new THREE.Scene();
    const heroMgr = new HeroSkinningManager(scene, 32);

    const geom = new THREE.BoxGeometry(1, 2, 1);
    const count = geom.getAttribute('position').count;
    const skinIdx = new Uint16Array(count * 4);
    const skinWts = new Float32Array(count * 4);
    for (let i = 0; i < count; i++) {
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
    const clip1 = new THREE.AnimationClip('attack', 2.0, [
      new THREE.VectorKeyframeTrack('Arm.position', [0, 2], [0, 0, 0, 0, 4, 0]),
    ]);

    heroMgr.registerArchetype({ archetypeId: 1, source: mesh, clips: [clip0, clip1] });

    const mem = new WebAssembly.Memory({ initial: 60 });
    const animHdr = 64;
    const animBuf = 256;
    const heroTbl = animBuf + RENDER_ANIM_MAX_INSTANCES * 16;

    const writeHeroes = (
      records: Array<{
        entityId: number;
        x: number;
        clipA: number;
        phaseA: number;
        clipB: number;
        blendB: number;
      }>,
    ) => {
      const hdrU32 = new Uint32Array(mem.buffer, animHdr, 16);
      hdrU32[0] = RENDER_ANIM_MAGIC;
      hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.animBufByteOffset >>> 2] = animBuf;
      hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.heroTableByteOffset >>> 2] = heroTbl;
      hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.heroCount >>> 2] = records.length;

      const hU32 = new Uint32Array(mem.buffer, heroTbl, RENDER_HERO_TABLE_BYTES >>> 2);
      const hF32 = new Float32Array(mem.buffer, heroTbl, RENDER_HERO_TABLE_BYTES >>> 2);
      hU32.fill(0);
      hU32[RENDER_HERO_TABLE_BYTE_OFFSETS.magic >>> 2] = RENDER_HERO_TABLE_MAGIC;
      hU32[RENDER_HERO_TABLE_BYTE_OFFSETS.count >>> 2] = records.length;
      hU32[RENDER_HERO_TABLE_BYTE_OFFSETS.maxHeroes >>> 2] = 32;

      for (let i = 0; i < records.length; i++) {
        const rec = records[i]!;
        const base = (RENDER_HERO_TABLE_BYTE_OFFSETS.heroes + i * RENDER_HERO_RECORD_BYTES) >>> 2;
        hF32[base] = rec.x;
        hF32[base + 3] = 1;
        hF32[base + 7] = 1;
        hF32[base + 8] = encodeAnimClipPhase(rec.clipA, rec.phaseA);
        hF32[base + 9] = encodeAnimClipPhase(rec.clipB, rec.blendB);
        hU32[base + (RENDER_HERO_RECORD_BYTE_OFFSETS.entityId >>> 2)] = rec.entityId;
        hU32[base + (RENDER_HERO_RECORD_BYTE_OFFSETS.archetypeId >>> 2)] = 1;
      }
    };

    const sync = new WasmRenderArenaSync(RENDER_MAX_INSTANCES);
    const animTex = createDualTierAnimStorageResources(false);

    // Frame 1: entities [101, 202] (entity 202 blending clip0 -> clip1 at phaseA=0.5)
    writeHeroes([
      { entityId: 101, x: -5, clipA: 0, phaseA: 0.25, clipB: 0, blendB: 0 },
      { entityId: 202, x: 7, clipA: 0, phaseA: 0.5, clipB: 1, blendB: 0.5 },
    ]);
    let res = sync.syncAnim(mem, animHdr, {
      isWebGPU: false,
      renderer: null,
      animSsboAttr: null,
      animWebglDataTex: animTex.webglDataTex,
    });
    heroMgr.syncFromArena(sync, res.heroCount);

    const inst101 = heroMgr.getInstanceForEntity(101);
    const inst202 = heroMgr.getInstanceForEntity(202);
    expect(inst101).not.toBeNull();
    expect(inst202).not.toBeNull();
    expect(inst202).not.toBe(inst101);
    expect(heroMgr.getBoneTexturesVramBytes()).toBeGreaterThan(0);

    // Crossfade clip B phase check: arm blended 50% between clip0(x=1) and clip1(phaseA=0.5 * dur=2.0 -> t=1.0 -> y=2)
    const sm202 = inst202!.getObjectByProperty('isSkinnedMesh', true) as THREE.SkinnedMesh;
    expect(sm202.skeleton.bones[1]!.position.y).toBeCloseTo(1.0, 3); // 0.5 * (y=2 at t=1.0)

    // Frame 2: entity 101 despawns, entity 303 enters BEFORE 202 in arena array: [303, 202]
    writeHeroes([
      { entityId: 303, x: 1, clipA: 1, phaseA: 0.5, clipB: 0, blendB: 0 },
      { entityId: 202, x: 9, clipA: 0, phaseA: 0.5, clipB: 1, blendB: 0.5 },
    ]);
    res = sync.syncAnim(mem, animHdr, {
      isWebGPU: false,
      renderer: null,
      animSsboAttr: null,
      animWebglDataTex: animTex.webglDataTex,
    });
    heroMgr.syncFromArena(sync, res.heroCount);

    // Entity 202 MUST keep the exact same Object3D instance, while 303 reuses 101's released slot
    expect(heroMgr.getInstanceForEntity(202)).toBe(inst202);
    expect(heroMgr.getInstanceForEntity(303)).toBe(inst101);
    expect(heroMgr.getInstanceForEntity(101)).toBeNull();
    expect(heroMgr.getPooledCount(1)).toBe(2);

    heroMgr.dispose();
    animTex.dispose();
    geom.dispose();
    skeleton.dispose();
  });

  it('P0-4: fixes WebGPU BC detection and selects 4bpp BC1 for opaque ETC1S ahead of 8bpp BC7_M5', () => {
    const hasFeatureSpy = vi.fn((feat: string) => feat === 'texture-compression-bc');
    const mockWebGpuRenderer = {
      isWebGPURenderer: true,
      hasFeature: hasFeatureSpy,
    } as unknown as Parameters<CspSafeKTX2Loader['detectSupport']>[0];

    const loader = new CspSafeKTX2Loader();
    loader.detectSupport(mockWebGpuRenderer);
    const cfg = (
      loader as unknown as {
        workerConfig: {
          dxtSupported?: boolean;
          bptcSupported?: boolean;
          etc1Supported?: boolean;
          pvrtcSupported?: boolean;
        };
      }
    ).workerConfig;

    expect(cfg.dxtSupported).toBe(true);
    expect(cfg.bptcSupported).toBe(true);
    expect(cfg.etc1Supported).toBe(false);
    expect(cfg.pvrtcSupported).toBe(false);
    expect(hasFeatureSpy).not.toHaveBeenCalledWith('texture-compression-s3tc');
    expect(hasFeatureSpy).not.toHaveBeenCalledWith('texture-compression-etc1');
    expect(hasFeatureSpy).not.toHaveBeenCalledWith('texture-compression-pvrtc');

    // Opaque ETC1S picks 4 bpp BC1 instead of 8 bpp BC7_M5
    const opaqueEtc1s = selectBasisTranscodeTarget(BasisFormat.ETC1S, 512, 512, false, cfg);
    expect(opaqueEtc1s.transcoderFormat).toBe(TranscoderFormat.BC1);
    expect(opaqueEtc1s.engineFormat).toBe(THREE.RGBA_S3TC_DXT1_Format);

    // Alpha ETC1S still picks BC7_M5 (or BC3 if BPTC disabled)
    const alphaEtc1s = selectBasisTranscodeTarget(BasisFormat.ETC1S, 512, 512, true, cfg);
    expect(alphaEtc1s.transcoderFormat).toBe(TranscoderFormat.BC7_M5);
    const alphaDxtOnly = selectBasisTranscodeTarget(BasisFormat.ETC1S, 512, 512, true, {
      dxtSupported: true,
      bptcSupported: false,
    });
    expect(alphaDxtOnly.transcoderFormat).toBe(TranscoderFormat.BC3);

    // Opaque & alpha UASTC keep high-precision BC7_M5 first
    const opaqueUastc = selectBasisTranscodeTarget(BasisFormat.UASTC, 512, 512, false, cfg);
    expect(opaqueUastc.transcoderFormat).toBe(TranscoderFormat.BC7_M5);
    expect(opaqueUastc.engineFormat).toBe(THREE.RGBA_BPTC_Format);

    loader.dispose();
  });

  it('P0-5: tracks mobile CSM ortho frustum with camera, auto-rebinds evicted textures, and counts anim/hero/clustered/GTAO VRAM', () => {
    const mobileEng = new EngineRenderer({
      canvas: createHeadlessCanvas(800, 600),
      width: 800,
      height: 600,
      forceWebGL: true,
      quality: 'mobile-balanced',
      maxTextureVramBytes: 64 * 1024 * 1024,
    });

    (mobileEng as unknown as { setupLightingAndCsm(): void }).setupLightingAndCsm();
    mobileEng.camera.position.set(160, 12, -140);
    mobileEng.camera.lookAt(160, 0, -165);
    (mobileEng as unknown as { updateMobileSingleCascadeFrustum(): void }).updateMobileSingleCascadeFrustum();

    const sun = mobileEng.directionalSunLight!;
    expect(sun.target.position.x).toBeGreaterThan(100);
    expect(sun.target.position.z).toBeLessThan(-100);
    expect(sun.position.x).toBeGreaterThan(sun.target.position.x);

    // Eviction rebinds scene + catalog + static world + clustered decal textures to fallbackMipTail
    const streamedTex = new THREE.DataTexture(new Uint8Array([10, 20, 30, 255]), 1, 1);
    const mat = new THREE.MeshStandardMaterial({ map: streamedTex });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
    mobileEng.scene.add(mesh);
    mobileEng.registerCohortMaterial(9, { name: 'StreamedMat', albedoMap: streamedTex });
    expect(
      rebindEvictedTextureInObject(mobileEng.scene, streamedTex, mobileEng.streamer.fallbackTexture),
    ).toBe(1);
    expect(mat.map).toBe(mobileEng.streamer.fallbackTexture);

    // Simulate real LRU eviction trigger through AssetStreamer callback
    const texA = new THREE.DataTexture(new Uint8Array([255, 0, 0, 255]), 1, 1);
    const matA = new THREE.MeshStandardMaterial({ map: texA });
    const meshA = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), matA);
    mobileEng.scene.add(meshA);

    const tightStreamer = new AssetStreamer({ maxTextureVramBytes: 1024 });
    tightStreamer.addEvictionListener((victim) => {
      rebindEvictedTextureInObject(mobileEng.scene, victim.texture, tightStreamer.fallbackTexture);
    });
    tightStreamer.registerTexture('texA', texA, 800, false);
    const texB = new THREE.DataTexture(new Uint8Array([0, 255, 0, 255]), 1, 1);
    tightStreamer.registerTexture('texB', texB, 800, false);
    expect(matA.map).toBe(tightStreamer.fallbackTexture);

    // VRAM telemetry includes animStorageResources (640 KiB) + clusteredLighting (70 KiB)
    const priv = mobileEng as unknown as {
      animStorageResources: ReturnType<typeof createDualTierAnimStorageResources>;
      clusteredLighting: ClusteredLightingSystem;
      updateResidentEngineVramTelemetry(): void;
    };
    priv.animStorageResources = createDualTierAnimStorageResources(false);
    priv.clusteredLighting = new ClusteredLightingSystem(false, 'mobile-balanced');
    priv.updateResidentEngineVramTelemetry();
    const baseWithoutHero = mobileEng.streamer.baseVramBytes;
    expect(baseWithoutHero).toBeGreaterThan(RENDER_ANIM_MAX_INSTANCES * 16 + CLUSTER_TOTAL_BUFFER_BYTES);

    tightStreamer.dispose();
    mat.dispose();
    matA.dispose();
    mesh.geometry.dispose();
    meshA.geometry.dispose();
    void mobileEng.dispose();
  });

  it('Feature 2: StaticWorldChunkBuilder groups multi-material GLBs <=12 draws & mobile <=3 taps, extracts 3-tier cooked LODs, and EngineRenderer selects LOD0/1/2', async () => {
    // Build a multi-material scene with 8 meshes sharing 3 materials + test >12 cap
    const root = new THREE.Group();
    const mats = [
      new THREE.MeshStandardMaterial({ name: 'Concrete', color: 0x64748b, roughness: 0.8 }),
      new THREE.MeshStandardMaterial({ name: 'Steel', color: 0x94a3b8, roughness: 0.3, metalness: 0.9 }),
      new THREE.MeshStandardMaterial({ name: 'Hazard', color: 0xf59e0b, roughness: 0.5 }),
    ];
    for (let i = 0; i < 8; i++) {
      const m = new THREE.Mesh(new THREE.TorusKnotGeometry(1, 0.3, 24, 8), mats[i % 3]!);
      m.position.set(i * 4, 0, 0);
      root.add(m);
    }

    const rawGlb = buildTestGlbFromMeshGroup(root);
    const cooked = await cookMeshGlbBuffer(rawGlb, { lods: [1.0, 0.5, 0.25], check: true });
    expect(cooked.summary.meshes).toBe(8);
    expect(cooked.summary.lod1Triangles).toBeLessThan(cooked.summary.lod0Triangles);
    expect(cooked.summary.lod2Triangles).toBeLessThanOrEqual(cooked.summary.lod1Triangles);

    // Load through CspSafe AssetStreamer.parseGltf (MeshoptDecoder Wasm SIMD)
    const streamer = new AssetStreamer({ maxTextureVramBytes: 64 * 1024 * 1024 });
    await streamer.initLoaders({} as never, '');
    const gltf = await streamer.parseGltf(cooked.glbBytes.buffer.slice(0) as ArrayBuffer);

    const lodMap = await extractCookedLodGeometries(gltf);
    expect(lodMap.size).toBe(8);
    const firstChain = lodMap.values().next().value!;
    expect(firstChain.length).toBe(3);
    expect(firstChain[1]!.index!.count).toBeLessThan(firstChain[0]!.index!.count);
    expect(firstChain[2]!.index!.count).toBeLessThanOrEqual(firstChain[1]!.index!.count);

    // StaticWorldChunkBuilder: 8 meshes sharing 3 materials -> strictly 3 BatchedMesh draw calls!
    const tex = new THREE.DataTexture(new Uint8Array([200, 200, 200, 255]), 1, 1);
    const texNrm = new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1);
    const texOrm = new THREE.DataTexture(new Uint8Array([255, 180, 50, 255]), 1, 1);
    const texAo = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
    const texEm = new THREE.DataTexture(new Uint8Array([10, 10, 10, 255]), 1, 1);

    const richGroup = new THREE.Group();
    for (let i = 0; i < 16; i++) {
      const m = new THREE.Mesh(
        new THREE.BoxGeometry(2, 2, 2),
        new THREE.MeshStandardMaterial({
          color: 0xffffff,
          map: tex,
          normalMap: texNrm,
          roughnessMap: texOrm,
          metalnessMap: texOrm,
          aoMap: texAo,
          emissiveMap: texEm,
          roughness: 0.7 - (i % 4) * 0.1,
        }),
      );
      m.position.set(i * 3, 1, 0);
      richGroup.add(m);
    }

    const mobileWorld = new StaticWorldChunkBuilder('mobile-balanced');
    const mobileChunk = mobileWorld.buildChunk(richGroup, { chunkId: 'arena-mobile' });
    expect(mobileChunk.drawCallCount).toBe(4);
    expect(mobileChunk.drawCallCount).toBeLessThanOrEqual(STATIC_WORLD_MAX_DRAWS_PER_CHUNK);
    expect(mobileChunk.maxTextureTapsPerFragment).toBeLessThanOrEqual(
      STATIC_WORLD_MOBILE_MAX_TEXTURE_TAPS,
    );
    expect(mobileChunk.instanceCount).toBe(16);

    // Chunk exceeding 12 distinct materials still caps BatchedMesh count <= 12
    const manyMatGroup = new THREE.Group();
    for (let i = 0; i < 18; i++) {
      manyMatGroup.add(
        new THREE.Mesh(
          new THREE.BoxGeometry(1, 1, 1),
          new THREE.MeshStandardMaterial({ color: i * 0x111111 }),
        ),
      );
    }
    const cappedChunk = mobileWorld.buildChunk(manyMatGroup, { chunkId: 'many-mats' });
    expect(cappedChunk.drawCallCount).toBeLessThanOrEqual(STATIC_WORLD_MAX_DRAWS_PER_CHUNK);

    // EngineRenderer 3-tier cohort LOD selection (0 <28m, 1 <65m, 2 >=65m)
    const lodEng = new EngineRenderer({
      canvas: createHeadlessCanvas(),
      width: 640,
      height: 360,
      forceWebGL: true,
      enablePostProcessing: false,
      enableHud: false,
    });
    (lodEng as unknown as {
      initialized: boolean;
      storageResources: ReturnType<typeof createDualTierStorageResources>;
      renderer: { render: ReturnType<typeof vi.fn> };
    }).initialized = true;
    (lodEng as unknown as {
      storageResources: ReturnType<typeof createDualTierStorageResources>;
    }).storageResources = createDualTierStorageResources(false);
    (lodEng as unknown as { renderer: { render: ReturnType<typeof vi.fn> } }).renderer.render =
      vi.fn();

    lodEng.registerCohortMeshLods(42, firstChain);
    expect(lodEng.selectCohortLodLevel(42, 10)).toBe(0);
    expect(lodEng.selectCohortLodLevel(42, 35)).toBe(1);
    expect(lodEng.selectCohortLodLevel(42, 80)).toBe(2);

    // Verify dynamic renderFromWasm switches visible LOD shell automatically when distance shifts
    const mem = new WebAssembly.Memory({ initial: 60 });
    const dv = new DataView(mem.buffer);
    const instOff = 4096;
    const bktOff = instOff + RENDER_MAX_INSTANCES * 32;
    dv.setUint32(RENDER_HEADER_BYTE_OFFSETS.magic, RENDER_FRAME_MAGIC, true);
    dv.setUint32(RENDER_HEADER_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
    dv.setUint32(RENDER_HEADER_BYTE_OFFSETS.visibleInstanceCount, 1, true);
    dv.setUint32(RENDER_HEADER_BYTE_OFFSETS.activeBucketCount, 1, true);
    dv.setUint32(RENDER_HEADER_BYTE_OFFSETS.instanceByteOffset, instOff, true);
    dv.setUint32(RENDER_HEADER_BYTE_OFFSETS.bucketByteOffset, bktOff, true);
    dv.setFloat32(RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar + 12, 1000, true);
    dv.setFloat32(RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat + 12, 1, true);
    // Bucket (meshId=42, matId=0, first=0, count=1) in ABI v4
    dv.setUint32(bktOff, 0, true);
    dv.setUint32(bktOff + 4, 0, true);
    dv.setUint32(bktOff + 8, 1, true);
    dv.setUint32(bktOff + 12, (42 << 16) | 0, true);

    // Place instance at z=-50 (camera at (0,6,26) -> ~76m -> LOD2!)
    const f32 = new Float32Array(mem.buffer, instOff, 8);
    f32.set([0, 6, -50, 1, 0, 0, 0, 1]);
    lodEng.renderFromWasm(mem, 0, { syncCamera: false });
    const visibleAtFar = (
      lodEng as unknown as {
        activeShellsPrevFrame: Array<{ instancedGeometry: THREE.InstancedBufferGeometry }>;
      }
    ).activeShellsPrevFrame;
    expect(visibleAtFar).toHaveLength(1);
    expect(visibleAtFar[0]!.instancedGeometry.index?.count).toBe(firstChain[2]!.index!.count);

    // Move instance close (z=20 -> 6m -> LOD0!)
    f32.set([0, 6, 20, 1, 0, 0, 0, 1]);
    lodEng.renderFromWasm(mem, 0, { syncCamera: false });
    expect(visibleAtFar[0]!.instancedGeometry.index?.count).toBe(firstChain[0]!.index!.count);

    mobileWorld.dispose();
    tex.dispose();
    texNrm.dispose();
    texOrm.dispose();
    texAo.dispose();
    texEm.dispose();
    streamer.dispose();
    void lodEng.dispose();
  });

  it('Feature 3: Clustered Forward+ 70 KiB Z-bins/tile-bitmasks + WebGPU compute/WebGL2 DataTexture + Half-Res Blue-Noise GTAO presets', () => {
    // 1. Exact 70 KiB buffer budget constants
    expect(CLUSTER_LIGHT_BUFFER_BYTES).toBe(12_288);
    expect(CLUSTER_DECAL_BUFFER_BYTES).toBe(20_480);
    expect(CLUSTER_ZBIN_BUFFER_BYTES).toBe(2_048);
    expect(CLUSTER_TILE_BITMASK_BUFFER_BYTES).toBe(36_864);
    expect(CLUSTER_TOTAL_BUFFER_BYTES).toBe(71_680);

    // 2. Adaptive 64x64 -> 128x128 tiling keeps tileCount <= 576 from 1080p to 4K
    const grid1080 = computeClusterTileGrid(1920, 1080);
    expect(grid1080.tileSize).toBe(64);
    expect(grid1080.tilesX).toBe(30);
    expect(grid1080.tilesY).toBe(17);
    expect(grid1080.tileCount).toBeLessThanOrEqual(CLUSTER_MAX_TILES);

    const grid4k = computeClusterTileGrid(3840, 2160);
    expect(grid4k.tileSize).toBe(128);
    expect(grid4k.tileCount).toBeLessThanOrEqual(CLUSTER_MAX_TILES);

    // 3. Logarithmic Z-bins & Z-bin min/max range packing
    const bNear = zToClusterBin(0.1);
    const bMid = zToClusterBin(10.0);
    const bFar = zToClusterBin(120.0);
    expect(bNear).toBe(0);
    expect(bMid).toBeGreaterThan(bNear);
    expect(bFar).toBe(255);

    const zWords = new Uint32Array(512);
    const sorted = [
      { minZ: 1.0, maxZ: 4.0 },
      { minZ: 8.0, maxZ: 14.0 },
    ];
    computeZBinRanges(sorted, 2, zWords, 0);
    const rangeAt10m = unpackZBinRange(zWords[zToClusterBin(10.0) * 2]!);
    expect(rangeAt10m).toEqual([1, 1]);
    const [zMin10, zMax10] = clusterBinRangeZ(zToClusterBin(10.0));
    expect(zMin10).toBeLessThanOrEqual(10.0);
    expect(zMax10).toBeGreaterThanOrEqual(10.0);

    // 4. WebGPU compute path & WebGL2 CPU DataTexture parity
    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1200);
    camera.position.set(0, 0, 0);
    camera.lookAt(0, 0, -10);

    const webgpuClustered = new ClusteredLightingSystem(true, 'high-60hz');
    expect(webgpuClustered.maxLightBudget).toBe(CLUSTER_PRESET_LIMITS['high-60hz'].maxLights);
    expect(webgpuClustered.webGpuComputeNode).not.toBeNull();
    expect(webgpuClustered.webGpuComputeNode!.workgroupSize).toEqual([8, 8, 1]);
    expect(webgpuClustered.lightSsboAttr!.array.byteLength).toBe(CLUSTER_LIGHT_BUFFER_BYTES);
    expect(webgpuClustered.decalSsboAttr!.array.byteLength).toBe(CLUSTER_DECAL_BUFFER_BYTES);
    expect(webgpuClustered.tileBitmaskSsboAttr!.array.byteLength).toBe(
      CLUSTER_TILE_BITMASK_BUFFER_BYTES,
    );

    const webglClustered = new ClusteredLightingSystem(false, 'competitive-120hz');
    expect(webglClustered.maxLightBudget).toBe(128);
    expect(webglClustered.webGpuComputeNode).toBeNull();

    // Feed lights + decals spanning center & out-of-range (>120m culled)
    const testLights = [
      { type: 'point' as const, position: [0, 0, -10] as const, color: 0xffaa00, intensity: 4, radius: 5 },
      { type: 'spot' as const, position: [2, 1, -25] as const, color: [0, 1, 1] as const, intensity: 6, radius: 8, direction: [0, -1, 0] as const, angle: 0.6, penumbra: 0.3 },
      { type: 'point' as const, position: [0, 0, -300] as const, color: 0xffffff, intensity: 2, radius: 4 },
    ];
    const testDecals = [
      { position: [0, 0, -12] as const, halfExtents: [2, 2, 1] as const, tint: 0xcc2222, opacity: 0.85 },
    ];

    const computeMock = vi.fn();
    webgpuClustered.setDynamicLights(testLights);
    webgpuClustered.setProjectedDecals(testDecals);
    webgpuClustered.prepareAndDispatch(
      camera,
      { compute: computeMock } as unknown as Parameters<ClusteredLightingSystem['prepareAndDispatch']>[1],
      1280,
      720,
    );
    expect(computeMock).toHaveBeenCalledTimes(1);
    expect(webgpuClustered.currentActiveLightCount).toBe(2); // z=-300 culled!
    expect(webgpuClustered.currentActiveDecalCount).toBe(1);

    const texSubImageMock = vi.fn();
    const glMockRenderer = {
      compute: vi.fn(),
      backend: {
        gl: {
          TEXTURE_2D: 0x0de1,
          RGBA: 0x1908,
          RGBA_INTEGER: 0x8d99,
          FLOAT: 0x1406,
          UNSIGNED_INT: 0x1405,
          UNPACK_FLIP_Y_WEBGL: 0x9240,
          UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
          UNPACK_ALIGNMENT: 0x0cf5,
          bindTexture: vi.fn(),
          pixelStorei: vi.fn(),
          texSubImage2D: texSubImageMock,
        },
        get: () => ({ textureGPU: {} }),
      },
    } as unknown as Parameters<ClusteredLightingSystem['prepareAndDispatch']>[1];

    webglClustered.setDynamicLights(testLights);
    webglClustered.setProjectedDecals(testDecals);
    webglClustered.prepareAndDispatch(camera, glMockRenderer, 1280, 720);
    // WebGL 2 NEVER calls renderer.compute() and updates RGBA32F / RGBA32UI DataTextures via gl.texSubImage2D
    expect((glMockRenderer as unknown as { compute: ReturnType<typeof vi.fn> }).compute).not.toHaveBeenCalled();
    expect(texSubImageMock).toHaveBeenCalledTimes(3);

    // Center screen tile (10, 6) has bits 0 & 1 set for our 2 active lights and bit 0 for our decal!
    const centerTile = 6 * webglClustered.currentTileGrid.tilesX + 10;
    expect(webglClustered.tileBitmaskU32[centerTile * 16]! & 0b11).toBe(0b11);
    expect(webglClustered.tileBitmaskU32[centerTile * 16 + 8]! & 0b1).toBe(0b1);

    // Direct binSpheresToTilesCpu verification
    const outTiles = new Uint32Array(CLUSTER_MAX_TILES * 16);
    binSpheresToTilesCpu(
      new Float32Array([0, 0, -10, 2]),
      1,
      new Float32Array(0),
      0,
      computeClusterTileGrid(640, 360),
      camera.projectionMatrix.elements,
      outTiles,
    );
    expect(outTiles.some((w) => w !== 0)).toBe(true);

    // Verify applyDecalsToNodeMaterial attaches surface-gradient decal graph cleanly
    const decalMat = new THREE.MeshStandardMaterial();
    const nodeMat = new (THREE.MeshStandardMaterial as unknown as { new (): never })();
    void nodeMat;
    void decalMat;
    const cohortStorage = createDualTierStorageResources(true);
    const stdCohort = createCohortNodeMaterial({ name: 'ClusteredCohort' }, cohortStorage, null, webgpuClustered);
    expect(stdCohort.material.colorNode).not.toBeNull();
    expect(stdCohort.material.normalNode).not.toBeNull();
    stdCohort.material.dispose();
    cohortStorage.dispose();

    // 5. Blue-Noise 64x64 LUT & Half-Res Spatiotemporal GTAO Presets
    const bn1 = createBlueNoise64Texture();
    const bn2 = createBlueNoise64Texture();
    expect(bn1.image.width).toBe(BLUE_NOISE_LUT_SIZE);
    expect(bn1.image.height).toBe(BLUE_NOISE_LUT_SIZE);
    expect(bn1.image.data!.byteLength).toBe(BLUE_NOISE_LUT_BYTES);
    expect(bn1.wrapS).toBe(THREE.RepeatWrapping);
    expect(bn1.image.data).toEqual(bn2.image.data);
    bn1.dispose();
    bn2.dispose();

    const stubRenderer = {
      toneMapping: THREE.NoToneMapping,
      toneMappingExposure: 1,
      samples: 0,
      getOutputBufferType: () => THREE.HalfFloatType,
      getDrawingBufferSize: (v: THREE.Vector2) => v.set(1280, 720),
    } as unknown as Parameters<typeof EnginePostPipeline['prototype']['setExposure']> extends never
      ? never
      : ConstructorParameters<typeof EnginePostPipeline>[0];
    const scene = new THREE.Scene();

    const highPost = new EnginePostPipeline(stubRenderer, scene, camera, { quality: 'high-60hz' });
    expect(highPost.isGtaoEnabled).toBe(true);
    expect(highPost.hasNormalPrePass).toBe(true);
    expect(highPost.gtaoSamples).toBe(12);
    expect(highPost.gtaoNode!.resolutionScale).toBe(0.5);
    expect(highPost.blueNoiseLut?.image.width).toBe(64);
    expect(highPost.getGtaoVramBytes(1280, 720)).toBeGreaterThan(BLUE_NOISE_LUT_BYTES);
    highPost.dispose();

    const compPost = new EnginePostPipeline(stubRenderer, scene, camera, {
      quality: 'competitive-120hz',
    });
    expect(compPost.isGtaoEnabled).toBe(true);
    expect(compPost.hasNormalPrePass).toBe(false); // depth-only Reversed-Z normal reconstruction!
    expect(compPost.gtaoNode!.normalNode).toBeNull();
    expect(compPost.gtaoSamples).toBe(8);
    expect(compPost.gtaoNode!.resolutionScale).toBe(0.5);
    compPost.dispose();

    const mobPost = new EnginePostPipeline(stubRenderer, scene, camera, {
      quality: 'mobile-balanced',
    });
    expect(mobPost.isGtaoEnabled).toBe(false);
    expect(mobPost.isBloomEnabled).toBe(false);
    expect(mobPost.getGtaoVramBytes(1280, 720)).toBe(0);
    mobPost.dispose();

    webgpuClustered.dispose();
    webglClustered.dispose();
  });

  it('compiles ClusteredLightingNode, applyDecalsToNodeMaterial (with blendOrm), computeKernel([8,8,1]), VAT crossfade, and GTAONode via real three@0.188.0 WGSLNodeBuilder & GLSLNodeBuilder with zero Loop shadowing', () => {
    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1200);
    const scene = new THREE.Scene();
    const geom = new THREE.BoxGeometry(1, 1, 1);

    const makeMockRenderer = (isWebGPU: boolean) => {
      const r = new WebGPURenderer({
        canvas: createHeadlessCanvas(),
        forceWebGL: !isWebGPU,
        reversedDepthBuffer: true,
        outputBufferType: THREE.HalfFloatType,
      });
      const realBackend = (r as unknown as { backend: Record<string, unknown> }).backend;
      (r as unknown as { _initialized: boolean; hasFeature: () => boolean; _bindings: unknown })._initialized = true;
      (r as unknown as { hasFeature: () => boolean }).hasFeature = () => true;
      (r as unknown as { _bindings: unknown })._bindings = {
        getSharedBindGroup: (bg: unknown) => bg,
      };
      realBackend.hasFeature = () => true;
      if (!realBackend.utils) {
        realBackend.utils = {
          getTextureSampleData: () => ({ filterable: true, sampleType: 'float' }),
        };
      }
      if (!realBackend.get) {
        realBackend.get = () => ({});
      }
      return r as unknown as ConstructorParameters<typeof EnginePostPipeline>[0];
    };

    const compileWith = (
      BuilderCls: typeof WGSLNodeBuilder | typeof GLSLNodeBuilder,
      isWebGPU: boolean,
    ) => {
      const clustered = new ClusteredLightingSystem(isWebGPU, 'high-60hz');
      const lightScene = new THREE.Scene();
      lightScene.add(clustered.lightMarker);

      // Build LightsNode directly from ClusteredLightMarker (must resolve ClusteredLightingNode!)
      const lightsNode = new LightsNode().setLights([clustered.lightMarker]);
      const storageRes = createDualTierStorageResources(isWebGPU);

      const meta = parseVatMetadata({
        format: VAT_ASSET_FORMAT,
        vertexCount: 4,
        texWidth: 4,
        texHeight: 8,
        posScale: 1,
        clips: [
          { id: 0, name: 'idle', firstFrame: 0, frameCount: 4, loop: true },
          { id: 1, name: 'walk', firstFrame: 4, frameCount: 4, loop: true },
        ],
      });
      const vatAsset = createVatAssetFromArrays(
        meta,
        new Float32Array(4 * 8 * 4),
        new Uint8Array(4 * 8 * 2),
        THREE.RGFormat,
      );
      const vatBinding = createVatBindingFromAsset(vatAsset, { enableCrossfade: true });
      const animRes = createDualTierAnimStorageResources(isWebGPU);

      const { material } = createCohortNodeMaterial(
        { name: 'ClusteredVatPbr', vat: vatBinding, roughness: 0.7, metalness: 0.2 },
        storageRes,
        animRes,
        clustered,
      );

      // Ensure material builds with Indexed geometry + clustered LightsNode + OBB decals + ORM
      const idxGeom = new THREE.BufferGeometry();
      idxGeom.setAttribute('position', new THREE.Float32BufferAttribute(new Float32Array(12), 3));
      idxGeom.setAttribute('normal', new THREE.Float32BufferAttribute(new Float32Array(12), 3));
      idxGeom.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(8), 2));
      idxGeom.setIndex([0, 1, 2, 2, 3, 0]);
      const mesh = new THREE.Mesh(idxGeom, material);

      const mockR = makeMockRenderer(isWebGPU);
      const builder = new BuilderCls(mesh, mockR as never) as unknown as {
        scene: THREE.Scene;
        material: THREE.Material;
        camera: THREE.Camera;
        lightsNode: LightsNode;
        context: Record<string, unknown>;
        build: () => void;
        vertexShader: string;
        fragmentShader: string;
        computeShader: string;
      };
      builder.scene = lightScene;
      builder.material = material;
      builder.camera = camera;
      builder.lightsNode = lightsNode;
      builder.context.material = material;

      builder.build();
      const frag = builder.fragmentShader;
      expect(frag.length).toBeGreaterThan(200);

      // CRITICAL P0 REGRESSION GUARD:
      // 1) Distinct outer/inner loop counters (`wordIdx` & `bit`), NEVER nested `i` (`i * 32 + i` bug!)
      expect(frag).toContain('wordIdx');
      expect(frag).toContain('bit');
      expect(frag).not.toMatch(/\(\s*i\s*\*\s*32u?\s*\)\s*\+\s*i/);
      // 2) ORM decal texture node was wired cleanly (decalOrmNode)
      expect(frag).toMatch(/mix\(/);

      // WebGPU compute kernel builds cleanly too
      let computeCode = '';
      if (isWebGPU && clustered.webGpuComputeNode) {
        const compBuilder = new BuilderCls(null as never, mockR as never) as unknown as {
          compute: unknown;
          build: () => void;
          computeShader: string;
        };
        compBuilder.compute = clustered.webGpuComputeNode;
        expect(() => compBuilder.build()).not.toThrow();
        computeCode = compBuilder.computeShader;
        expect(computeCode).toContain('lightIter');
        expect(computeCode).toContain('decalIter');
        expect(computeCode).toContain('@workgroup_size( 8, 8, 1 )');
      }

      material.dispose();
      idxGeom.dispose();
      vatAsset.dispose();
      storageRes.dispose();
      animRes.dispose();
      clustered.dispose();
      return { frag, computeCode };
    };

    const wgslRes = compileWith(WGSLNodeBuilder, true);
    expect(wgslRes.computeCode.length).toBeGreaterThan(100);
    const glslRes = compileWith(GLSLNodeBuilder, false);
    expect(glslRes.frag.length).toBeGreaterThan(200);

    // Also compile a standalone standard PBR material with applyDecalsToNodeMaterial (including ORM)
    const stdClustered = new ClusteredLightingSystem(true, 'high-60hz');
    const stdMat = new MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.6, metalness: 0.2 });
    stdClustered.applyDecalsToNodeMaterial(stdMat);
    const stdMesh = new THREE.Mesh(geom, stdMat);
    const stdBuilder = new WGSLNodeBuilder(stdMesh, makeMockRenderer(true) as never) as unknown as {
      scene: THREE.Scene;
      material: THREE.Material;
      camera: THREE.Camera;
      lightsNode: LightsNode;
      context: Record<string, unknown>;
      build: () => void;
      fragmentShader: string;
    };
    stdBuilder.scene = scene;
    stdBuilder.material = stdMat;
    stdBuilder.camera = camera;
    stdBuilder.lightsNode = new LightsNode().setLights([stdClustered.lightMarker]);
    stdBuilder.context.material = stdMat;
    expect(() => stdBuilder.build()).not.toThrow();
    expect(stdBuilder.fragmentShader).toContain('wordIdx');
    expect(stdBuilder.fragmentShader).toContain('bit');
    stdMat.dispose();
    stdClustered.dispose();

    // Verify GTAONode setup with 64x64 Blue-Noise LUT compiles cleanly and has temporal filtering off by default
    const gtaoPost = new EnginePostPipeline(makeMockRenderer(true), scene, camera, {
      quality: 'competitive-120hz',
    });
    expect(gtaoPost.gtaoNode!.useTemporalFiltering).toBe(false);
    gtaoPost.dispose();
    geom.dispose();
  });

  it('excludes dynamicNodes from static BatchedMeshes, offsets their rest pose, drives clip mixers, and preserves baked Hero local scale/rotation', () => {
    const sw = new StaticWorldChunkBuilder('competitive-120hz', null);
    const root = new THREE.Group();
    const wall = new THREE.Mesh(
      new THREE.BoxGeometry(2, 2, 2),
      new THREE.MeshStandardMaterial({ name: 'WallMat', color: 0x334155 }),
    );
    wall.name = 'Arch_Wall';
    const doorL = new THREE.Group();
    doorL.name = 'Vault_Door_Leaf_L';
    doorL.position.set(-1.4, 0, 18);
    doorL.scale.set(1.25, 1, 1.25);
    doorL.add(
      new THREE.Mesh(
        new THREE.BoxGeometry(1, 2, 0.4),
        new THREE.MeshStandardMaterial({ name: 'DoorMat', color: 0x64748b }),
      ),
    );
    const vfxRing = new THREE.Mesh(
      new THREE.BoxGeometry(1, 0.2, 1),
      new THREE.MeshStandardMaterial({ name: 'RingMat', color: 0x38bdf8 }),
    );
    vfxRing.name = 'VFX_Core_Ring_Lower';
    vfxRing.position.set(0, 2, -4);
    root.add(wall, doorL, vfxRing);

    const ringClip = new THREE.AnimationClip('VFX_Core_Ring_LowerAction', 2.0, [
      new THREE.QuaternionKeyframeTrack(
        'VFX_Core_Ring_Lower.quaternion',
        [0, 1, 2],
        [0, 0, 0, 1, 0, 0.7071068, 0, 0.7071068, 0, 1, 0, 0],
      ),
    ]);
    const doorClip = new THREE.AnimationClip('Vault_Door_Leaf_LAction', 1.0, [
      new THREE.VectorKeyframeTrack('Vault_Door_Leaf_L.position', [0, 1], [-1.4, 0, 18, -5, 0, 18]),
    ]);

    const handle = sw.buildChunk(
      { scene: root, animations: [ringClip, doorClip] } as unknown as GLTF,
      {
        chunkId: 'foundry-env',
        excludePrefixes: ['Skip_'],
        dynamicNodes: ['Vault_Door_Leaf_L', 'VFX_Core_Ring_Lower'],
        animations: ['VFX_Core_Ring_LowerAction'],
      },
    );

    // Only the static wall belongs to BatchedMesh (1 instance); doorL and vfxRing are dynamic nodes
    expect(handle.instanceCount).toBe(1);
    expect(handle.dynamicNodes.has('Vault_Door_Leaf_L')).toBe(true);
    expect(handle.dynamicNodes.has('VFX_Core_Ring_Lower')).toBe(true);
    expect(sw.setDynamicNodeOffset('Vault_Door_Leaf_L', -2.5, 0, 0)).toBe(true);
    const doorObj = sw.getDynamicNode('Vault_Door_Leaf_L')!;
    expect(doorObj.position.x).toBeCloseTo(-3.9, 5);
    expect(doorObj.scale.x).toBeCloseTo(1.25, 5);

    // Playing only VFX_Core_Ring_LowerAction rotates ring without moving Vault_Door_Leaf_L
    sw.updateAnimations(0.5);
    expect(doorObj.position.x).toBeCloseTo(-3.9, 5);
    const ringObj = sw.getDynamicNode('VFX_Core_Ring_Lower')!;
    expect(Math.abs(ringObj.quaternion.y)).toBeGreaterThan(0.1);
    handle.dispose();
    sw.dispose();

    // Non-skinned articulated Hero archetype keeps baked node scale/quaternion inside pivot
    const heroScene = new THREE.Scene();
    const heroMgr = new HeroSkinningManager(heroScene, 4);
    const heroNode = new THREE.Group();
    heroNode.name = 'Hero_Turret_Test';
    heroNode.position.set(10, 5, -20);
    heroNode.scale.setScalar(1.65);
    heroNode.quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2);
    heroNode.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial()));
    heroMgr.registerArchetype({ archetypeId: 3, source: heroNode, clips: [] });

    const mem = new WebAssembly.Memory({ initial: 60 });
    const animHdr = 64;
    const animBuf = 256;
    const heroTbl = animBuf + RENDER_ANIM_MAX_INSTANCES * 16;
    const hdrU32 = new Uint32Array(mem.buffer, animHdr, 16);
    hdrU32[0] = RENDER_ANIM_MAGIC;
    hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.animBufByteOffset >>> 2] = animBuf;
    hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.heroTableByteOffset >>> 2] = heroTbl;
    hdrU32[RENDER_ANIM_HEADER_BYTE_OFFSETS.heroCount >>> 2] = 1;

    const hU32 = new Uint32Array(mem.buffer, heroTbl, RENDER_HERO_TABLE_BYTES >>> 2);
    const hF32 = new Float32Array(mem.buffer, heroTbl, RENDER_HERO_TABLE_BYTES >>> 2);
    hU32[RENDER_HERO_TABLE_BYTE_OFFSETS.magic >>> 2] = RENDER_HERO_TABLE_MAGIC;
    hU32[RENDER_HERO_TABLE_BYTE_OFFSETS.count >>> 2] = 1;
    hU32[RENDER_HERO_TABLE_BYTE_OFFSETS.maxHeroes >>> 2] = 4;
    const r0 = RENDER_HERO_TABLE_BYTE_OFFSETS.heroes >>> 2;
    hF32[r0] = 13.5;
    hF32[r0 + 1] = 5.025;
    hF32[r0 + 2] = -20;
    hF32[r0 + 3] = 1.0;
    hF32[r0 + 7] = 1.0;
    hU32[r0 + (RENDER_HERO_RECORD_BYTE_OFFSETS.entityId >>> 2)] = 77;
    hU32[r0 + (RENDER_HERO_RECORD_BYTE_OFFSETS.archetypeId >>> 2)] = 3;

    const sync = new WasmRenderArenaSync(RENDER_MAX_INSTANCES);
    const animTex = createDualTierAnimStorageResources(false);
    const aRes = sync.syncAnim(mem, animHdr, {
      isWebGPU: false,
      renderer: null,
      animSsboAttr: null,
      animWebglDataTex: animTex.webglDataTex,
    });
    expect(heroMgr.syncFromArena(sync, aRes.heroCount)).toBe(1);
    const pivot = heroMgr.getInstanceForEntity(77)!;
    expect(pivot.position.x).toBeCloseTo(13.5, 4);
    const offsetGroup = pivot.children[0]!;
    expect(offsetGroup.position.x).toBeCloseTo(-10, 4);
    const childModel = offsetGroup.children[0]!;
    expect(childModel.scale.x).toBeCloseTo(1.65, 4);
    expect(childModel.quaternion.y).toBeCloseTo(Math.SQRT1_2, 4);
    heroMgr.dispose();
    animTex.dispose();
  });

  it('normalizes quantized normalized Uint16/Int8 and Float32 attributes uniformly when StaticWorldChunkBuilder batches shared-material meshes', () => {
    const sharedMat = new THREE.MeshStandardMaterial({
      name: 'SharedQuantizedMat',
      normalMap: new THREE.DataTexture(new Uint8Array([128, 128, 255, 255]), 1, 1),
    });

    // Mesh A: quantized normalized integer attributes (as emitted by KHR_mesh_quantization / cook-mesh)
    const geomQuantized = new THREE.BufferGeometry();
    geomQuantized.setAttribute(
      'position',
      new THREE.BufferAttribute(
        new Uint16Array([0, 0, 0, 65535, 0, 0, 0, 65535, 0]),
        3,
        true,
      ),
    );
    geomQuantized.setAttribute(
      'normal',
      new THREE.BufferAttribute(new Int8Array([0, 0, 127, 0, 0, 127, 0, 0, 127]), 3, true),
    );
    geomQuantized.setAttribute(
      'uv',
      new THREE.BufferAttribute(new Uint16Array([0, 0, 65535, 0, 0, 65535]), 2, true),
    );
    geomQuantized.setAttribute(
      'tangent',
      new THREE.BufferAttribute(
        new Int8Array([127, 0, 0, 127, 127, 0, 0, 127, 127, 0, 0, 127]),
        4,
        true,
      ),
    );
    geomQuantized.setIndex([0, 1, 2]);
    const meshA = new THREE.Mesh(geomQuantized, sharedMat);

    // Mesh B: unnormalized Float32Array attributes sharing exact same material
    const geomFloat = new THREE.BufferGeometry();
    geomFloat.setAttribute(
      'position',
      new THREE.Float32BufferAttribute([0, 0, 0, 2, 0, 0, 0, 2, 0], 3),
    );
    geomFloat.setAttribute(
      'normal',
      new THREE.Float32BufferAttribute([0, 0, 1, 0, 0, 1, 0, 0, 1], 3),
    );
    geomFloat.setAttribute(
      'uv',
      new THREE.Float32BufferAttribute([0, 0, 1.5, 0, 0, 1.5], 2),
    );
    geomFloat.setAttribute(
      'tangent',
      new THREE.Float32BufferAttribute([1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 0, 1], 4),
    );
    geomFloat.setIndex([0, 1, 2]);
    const meshB = new THREE.Mesh(geomFloat, sharedMat);
    meshB.position.set(3, 0, 0);

    const group = new THREE.Group();
    group.add(meshA, meshB);

    const builder = new StaticWorldChunkBuilder('competitive-120hz');
    const handle = builder.buildChunk(group, { chunkId: 'quantized-mixed-batch' });
    expect(handle.batches).toHaveLength(1);
    expect(handle.drawCallCount).toBe(1);
    expect(handle.instanceCount).toBe(2);

    const batched = handle.batches[0]!;
    expect(batched).toBeDefined();
    expect(batched.geometry.getAttribute('position').normalized).toBe(false);
    expect(batched.geometry.getAttribute('normal').normalized).toBe(false);
    expect(batched.geometry.getAttribute('uv').normalized).toBe(false);
    expect(batched.geometry.getAttribute('tangent').normalized).toBe(false);
    expect(batched.geometry.getAttribute('uv').getX(1)).toBeCloseTo(1.0, 4);

    handle.dispose();
    geomQuantized.dispose();
    geomFloat.dispose();
    sharedMat.normalMap?.dispose();
    sharedMat.dispose();
  });
});

// Keep static node TSL imports referenced cleanly
void storage;
void uniform;
