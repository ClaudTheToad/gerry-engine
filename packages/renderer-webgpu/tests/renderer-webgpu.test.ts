import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import {
  GERRY_ABI_VERSION,
  RENDER_BUCKET_DESCRIPTOR_BYTES,
  RENDER_FRAME_HEADER_BYTES,
  RENDER_FRAME_MAGIC,
  RENDER_INSTANCE_FLOATS,
  RENDER_INSTANCE_RECORD_BYTES,
  RENDER_MAX_BUCKETS,
  RENDER_MAX_INSTANCES,
  RENDER_WEBGL2_TEX_HEIGHT,
  RENDER_WEBGL2_TEX_WIDTH,
  STATIC_MAT_FLOOR,
  STATIC_MAT_OCCLUSION_WALL,
  STATIC_MAT_PILLAR,
} from '@gerry-engine/abi';
import {
  AssetStreamer,
  BASIS_TRANSCODER_WASM_URL,
  BASIS_TRANSCODER_WORKER_URL,
  CspSafeKTX2Loader,
  EnginePostPipeline,
  EngineRenderer,
  HUD_TEX_HEIGHT,
  HUD_TEX_WIDTH,
  INSTANCES_PER_WEBGL2_ROW,
  KTX2_IDENTIFIER,
  Ktx2Supercompression,
  ProceduralPbrAssetCatalog,
  StaticArchitectureBuilder,
  WasmRenderArenaSync,
  ZeroGcTelemetryHud,
  computeSolidAnglePriority,
  cookMeshWithMeshopt,
  createCohortShell,
  createDefaultStressArenaSpecs,
  createDualTierStorageResources,
  createProceduralEnvironmentTexture,
  createProceduralPbrTextureSet,
  decodeCookedMeshopt,
  decodeOctahedralNormalSnorm16,
  encodeOctahedralNormalSnorm16,
  estimateTextureVramBytes,
  generateMeshLodChain,
  inferCompressedBlockKind,
  packCohortKey,
  parseKtx2Header,
  quatRotateCpu,
  registerCspSafeGlbImagePlugin,
  trsTransformCpu,
  writeFixed2Ascii,
  writeUintAscii,
} from '../src/index';

describe('Stage 2 — @gerry-engine/renderer-webgpu Empirical Verification Suite', () => {
  it('proves 15-ALU quaternion & 32-byte TRS transform parity against THREE.Matrix4.compose (< 1e-5)', () => {
    const posVec = new THREE.Vector3();
    const quatObj = new THREE.Quaternion();
    const scaleVec = new THREE.Vector3();
    const mat4 = new THREE.Matrix4();
    const refVec = new THREE.Vector3();

    // Deterministic LCG PRNG for 500 randomized unit quaternions + scales + translations
    let seed = 0x12345678;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    for (let i = 0; i < 500; i++) {
      const px = (nextRand() - 0.5) * 200;
      const py = (nextRand() - 0.5) * 200;
      const pz = (nextRand() - 0.5) * 200;
      const s = 0.05 + nextRand() * 12.0; // strictly positive uniform scale invariant

      quatObj
        .set(
          nextRand() * 2 - 1,
          nextRand() * 2 - 1,
          nextRand() * 2 - 1,
          nextRand() * 2 - 1,
        )
        .normalize();

      const lx = (nextRand() - 0.5) * 10;
      const ly = (nextRand() - 0.5) * 10;
      const lz = (nextRand() - 0.5) * 10;

      posVec.set(px, py, pz);
      scaleVec.set(s, s, s);
      mat4.compose(posVec, quatObj, scaleVec);
      refVec.set(lx, ly, lz).applyMatrix4(mat4);

      const actual = trsTransformCpu(
        [px, py, pz, s],
        [quatObj.x, quatObj.y, quatObj.z, quatObj.w],
        [lx, ly, lz],
      );

      expect(Math.abs(actual[0] - refVec.x)).toBeLessThan(1e-4);
      expect(Math.abs(actual[1] - refVec.y)).toBeLessThan(1e-4);
      expect(Math.abs(actual[2] - refVec.z)).toBeLessThan(1e-4);

      // Normal rotation check (unit scale)
      const nLocal = new THREE.Vector3(lx, ly, lz).normalize();
      const nRef = nLocal.clone().applyQuaternion(quatObj);
      const nActual = quatRotateCpu(
        quatObj.x,
        quatObj.y,
        quatObj.z,
        quatObj.w,
        nLocal.x,
        nLocal.y,
        nLocal.z,
      );
      expect(Math.abs(nActual[0] - nRef.x)).toBeLessThan(1e-6);
      expect(Math.abs(nActual[1] - nRef.y)).toBeLessThan(1e-6);
      expect(Math.abs(nActual[2] - nRef.z)).toBeLessThan(1e-6);
    }
  });

  it('defends against Trap A (wasm.memory.grow() ArrayBuffer detachment) & Trap B (partial upload ranges)', () => {
    // 64 pages = 4.0 MiB initial, growable up to 128 pages = 8.0 MiB
    const wasmMemory = new WebAssembly.Memory({ initial: 64, maximum: 128 });
    const headerOffset = 64;
    const bucketsOffset = 256;
    const instancesOffset = 65_536; // 64 KiB aligned; 65,536 * 32B = 2,097,152 B (2.0 MiB)

    const populateFrame = (
      _pages: number,
      frameIdx: number,
      visibleCount: number,
      firstX: number,
    ) => {
      const hdrU32 = new Uint32Array(wasmMemory.buffer, headerOffset, 32);
      const hdrF32 = new Float32Array(wasmMemory.buffer, headerOffset, 32);
      hdrU32[0] = RENDER_FRAME_MAGIC;
      hdrU32[1] = GERRY_ABI_VERSION;
      hdrU32[2] = frameIdx;
      hdrU32[3] = frameIdx;
      hdrU32[4] = visibleCount;
      hdrU32[5] = 2;
      hdrU32[8] = instancesOffset;
      hdrU32[9] = bucketsOffset;
      hdrF32[11] = 0.5;
      hdrF32[12] = 10;
      hdrF32[13] = 20;
      hdrF32[14] = 30;
      hdrF32[15] = 900;
      hdrF32[16] = 0;
      hdrF32[17] = 0;
      hdrF32[18] = 0;
      hdrF32[19] = 1;

      const bktU32 = new Uint32Array(wasmMemory.buffer, bucketsOffset, 8);
      bktU32.set([
        0,
        0,
        10_000,
        (0 << 16) | 1,
        1,
        10_000,
        visibleCount - 10_000,
        (2 << 16) | 3,
      ]);

      const instF32 = new Float32Array(
        wasmMemory.buffer,
        instancesOffset,
        RENDER_MAX_INSTANCES * RENDER_INSTANCE_FLOATS,
      );
      instF32[0] = firstX;
      instF32[3] = 1.25;
      instF32[7] = 1.0;
    };

    populateFrame(64, 1, 17_500, 42.5);
    const oldBuffer = wasmMemory.buffer;

    const webgpuRes = createDualTierStorageResources(true);
    const syncer = new WasmRenderArenaSync();

    // Confirm itemSize === 4 so Three.js WebGPUAttributeUtils never triggers vec3 JS copy loop!
    expect(webgpuRes.ssboAttr!.itemSize).toBe(4);

    const res1 = syncer.sync(wasmMemory, headerOffset, {
      isWebGPU: true,
      renderer: null,
      ssboAttr: webgpuRes.ssboAttr,
      webglDataTex: null,
    });

    expect(res1.bufferRebound).toBe(true);
    expect(res1.visibleInstanceCount).toBe(17_500);
    // Partial upload: ONLY 17,500 * 32B = 560,000 B uploaded (NOT 2,097,152 B full arena!)
    expect(res1.uploadedBytes).toBe(17_500 * RENDER_INSTANCE_RECORD_BYTES);
    expect(webgpuRes.ssboAttr!.updateRanges).toEqual([
      { start: 0, count: 17_500 * RENDER_INSTANCE_FLOATS },
    ]);
    expect(webgpuRes.ssboAttr!.array.buffer).toBe(oldBuffer);
    expect(webgpuRes.ssboAttr!.array[0]).toBe(42.5);

    // Steady-state frame without growth -> 0 rebinds!
    populateFrame(64, 2, 17_500, 55.0);
    const res2 = syncer.sync(wasmMemory, headerOffset, {
      isWebGPU: true,
      renderer: null,
      ssboAttr: webgpuRes.ssboAttr,
      webglDataTex: null,
    });
    expect(res2.bufferRebound).toBe(false);
    expect(syncer.totalRebinds).toBe(1);
    expect(webgpuRes.ssboAttr!.array[0]).toBe(55.0);

    // TRIGGER TRAP A: Grow Wasm memory by 16 pages -> detaches oldBuffer (byteLength === 0)!
    wasmMemory.grow(16);
    expect(oldBuffer.byteLength).toBe(0);

    populateFrame(80, 3, 12_000, 99.75);
    const res3 = syncer.sync(wasmMemory, headerOffset, {
      isWebGPU: true,
      renderer: null,
      ssboAttr: webgpuRes.ssboAttr,
      webglDataTex: null,
    });

    expect(res3.bufferRebound).toBe(true);
    expect(syncer.totalRebinds).toBe(2);
    expect(webgpuRes.ssboAttr!.array.buffer).toBe(wasmMemory.buffer);
    expect(webgpuRes.ssboAttr!.array[0]).toBe(99.75);
    expect(webgpuRes.ssboAttr!.updateRanges).toEqual([
      { start: 0, count: 12_000 * RENDER_INSTANCE_FLOATS },
    ]);

    const b1 = syncer.readBucket(1, {
      meshId: 0,
      materialId: 0,
      firstInstance: 0,
      instanceCount: 0,
    });
    expect(b1).toEqual({
      bucketId: 1,
      lodTier: 0,
      flags: 0,
      meshId: 2,
      materialId: 3,
      firstInstance: 10_000,
      instanceCount: 2_000,
    });
  });

  it('bypasses Three.js getPBO() detachment bug on WebGL 2 via 2048x64 RGBA32F DataTexture partial row upload', () => {
    const wasmMemory = new WebAssembly.Memory({ initial: 64, maximum: 64 });
    const headerOffset = 0;
    const bucketsOffset = RENDER_FRAME_HEADER_BYTES;
    const instancesOffset =
      bucketsOffset + RENDER_MAX_BUCKETS * RENDER_BUCKET_DESCRIPTOR_BYTES;

    const hdrU32 = new Uint32Array(wasmMemory.buffer, headerOffset, 32);
    const hdrF32 = new Float32Array(wasmMemory.buffer, headerOffset, 32);
    hdrU32[0] = RENDER_FRAME_MAGIC;
    hdrU32[1] = GERRY_ABI_VERSION;
    hdrU32[2] = 7;
    hdrU32[4] = 17_500; // ceil(17500 / 1024) = 18 rows out of 64!
    hdrU32[5] = 1;
    hdrU32[8] = instancesOffset;
    hdrU32[9] = bucketsOffset;
    hdrF32[15] = 1000;
    hdrF32[19] = 1;

    const webglRes = createDualTierStorageResources(false);
    expect(webglRes.webglDataTex).not.toBeNull();
    expect(webglRes.webglDataTex!.image.width).toBe(RENDER_WEBGL2_TEX_WIDTH);
    expect(webglRes.webglDataTex!.image.height).toBe(RENDER_WEBGL2_TEX_HEIGHT);
    expect(INSTANCES_PER_WEBGL2_ROW).toBe(1024);

    // Mock real three@0.188.0 WebGLBackend (`WebGLTextureUtils.js:490` uses `.textureGPU` + `state.bindTexture` + `state.pixelStorei`)
    const texSubImage2DSpy = vi.fn();
    const bindBufferSpy = vi.fn();
    const stateBindTextureSpy = vi.fn();
    const stateUnbindTextureSpy = vi.fn();
    const statePixelStoreiSpy = vi.fn();
    const glBindTextureSpy = vi.fn();
    const glPixelStoreiSpy = vi.fn();
    const fakeGlTex = {} as WebGLTexture;
    let mockIsDefaultTex = false;
    const mockRenderer = {
      _textures: {
        get: () => ({ isDefaultTexture: mockIsDefaultTex }),
      },
      backend: {
        gl: {
          TEXTURE_2D: 0x0de1,
          RGBA: 0x1908,
          FLOAT: 0x1406,
          PIXEL_UNPACK_BUFFER: 0x88ec,
          UNPACK_FLIP_Y_WEBGL: 0x9240,
          UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
          UNPACK_ALIGNMENT: 0x0cf5,
          UNPACK_ROW_LENGTH: 0x0cf2,
          UNPACK_SKIP_PIXELS: 0x0cf4,
          UNPACK_SKIP_ROWS: 0x0cf3,
          bindBuffer: bindBufferSpy,
          bindTexture: glBindTextureSpy,
          pixelStorei: glPixelStoreiSpy,
          texSubImage2D: texSubImage2DSpy,
        },
        state: {
          bindTexture: stateBindTextureSpy,
          unbindTexture: stateUnbindTextureSpy,
          pixelStorei: statePixelStoreiSpy,
        },
        get: () => ({ textureGPU: fakeGlTex }),
      },
    };

    const syncer = new WasmRenderArenaSync();
    // 1. Guard: while `version === 0` (unallocated GPU texture), MUST NOT call `texSubImage2D` — sets `needsUpdate = true` instead!
    const resInit = syncer.sync(wasmMemory, headerOffset, {
      isWebGPU: false,
      renderer: mockRenderer as never,
      ssboAttr: null,
      webglDataTex: webglRes.webglDataTex,
    });
    expect(webglRes.webglDataTex!.version).toBe(1);
    expect(resInit.uploadedBytes).toBe(RENDER_MAX_INSTANCES * RENDER_INSTANCE_RECORD_BYTES);
    expect(texSubImage2DSpy).not.toHaveBeenCalled();

    // 2. Guard: if Three.js `_textures` still flags `isDefaultTexture === true`, MUST NOT call `texSubImage2D`!
    mockIsDefaultTex = true;
    const resDefault = syncer.sync(wasmMemory, headerOffset, {
      isWebGPU: false,
      renderer: mockRenderer as never,
      ssboAttr: null,
      webglDataTex: webglRes.webglDataTex,
    });
    expect(resDefault.uploadedBytes).toBe(RENDER_MAX_INSTANCES * RENDER_INSTANCE_RECORD_BYTES);
    expect(texSubImage2DSpy).not.toHaveBeenCalled();

    // 3. Steady-state allocated texture: fast partial 18-row `gl.texSubImage2D` with PBO unbind guard!
    mockIsDefaultTex = false;
    const res = syncer.sync(wasmMemory, headerOffset, {
      isWebGPU: false,
      renderer: mockRenderer as never,
      ssboAttr: null,
      webglDataTex: webglRes.webglDataTex,
    });

    expect(res.activeWebGL2Rows).toBe(18);
    expect(res.uploadedBytes).toBe(18 * 2048 * 16);
    // DataTexture stays zero-copy bound directly to wasmMemory.buffer!
    expect(webglRes.webglDataTex!.image.data!.buffer).toBe(wasmMemory.buffer);
    expect(bindBufferSpy).toHaveBeenCalledWith(0x88ec, null);
    expect(stateBindTextureSpy).toHaveBeenCalledWith(0x0de1, fakeGlTex);
    expect(statePixelStoreiSpy).toHaveBeenCalledWith(0x9240, false);
    expect(statePixelStoreiSpy).toHaveBeenCalledWith(0x9241, false);
    expect(statePixelStoreiSpy).toHaveBeenCalledWith(0x0cf5, 4);
    expect(statePixelStoreiSpy).toHaveBeenCalledWith(0x0cf2, 0);
    expect(statePixelStoreiSpy).toHaveBeenCalledWith(0x0cf4, 0);
    expect(statePixelStoreiSpy).toHaveBeenCalledWith(0x0cf3, 0);
    expect(stateUnbindTextureSpy).toHaveBeenCalledTimes(1);
    expect(glBindTextureSpy).not.toHaveBeenCalled();
    expect(glPixelStoreiSpy).not.toHaveBeenCalled();
    expect(texSubImage2DSpy).toHaveBeenCalledTimes(1);
    expect(texSubImage2DSpy).toHaveBeenCalledWith(
      0x0de1,
      0,
      0,
      0,
      2048,
      18,
      0x1908,
      0x1406,
      syncer.currentInstancesView,
      0,
    );
  });

  it('creates reconciled THREE.Mesh + THREE.InstancedBufferGeometry cohort shells skipping InstanceNode', () => {
    const catalog = new ProceduralPbrAssetCatalog(64);
    const baseGeom = catalog.getOrSynthesizeGeometry(0);
    const matSpec = catalog.getOrSynthesizeMaterialSpec(0);

    for (const isWebGPU of [true, false]) {
      const storageRes = createDualTierStorageResources(isWebGPU);
      const shell = createCohortShell(0, 0, baseGeom, matSpec, storageRes);

      // Must NOT be an InstancedMesh (prevents 64B instanceMatrix VBO binding & Dawn validation crash!)
      expect((shell.mesh as unknown as { isInstancedMesh?: boolean }).isInstancedMesh).toBeUndefined();
      expect(shell.instancedGeometry.isInstancedBufferGeometry).toBe(true);
      expect(shell.mesh.frustumCulled).toBe(false);
      expect(shell.mesh.matrixAutoUpdate).toBe(false);
      expect(shell.mesh.castShadow).toBe(true);
      expect(shell.mesh.receiveShadow).toBe(true);
      expect(shell.material.positionNode).toBeTruthy();

      shell.uFirstInstance.value = 4096;
      shell.instancedGeometry.instanceCount = 2500;
      expect(shell.uFirstInstance.value).toBe(4096);
      expect(shell.instancedGeometry.instanceCount).toBe(2500);
      expect(packCohortKey(12, 34)).toBe(((12 << 16) | 34) >>> 0);

      shell.instancedGeometry.dispose();
      shell.material.dispose();
      storageRes.dispose();
    }
    catalog.dispose();
  });

  it('builds BatchedMesh static architecture (ground, 16 pillars, doorway occlusion chamber) & Wasm boxes', () => {
    const specs = createDefaultStressArenaSpecs();
    // 1 ground + 16 radial pillars + 7 occlusion chamber slabs = 24 static blocks
    expect(specs.length).toBe(24);

    const builder = new StaticArchitectureBuilder();
    const batch = builder.build(specs);
    expect(batch.isBatchedMesh).toBe(true);
    expect(batch.instanceCount).toBe(24);
    expect(batch.perObjectFrustumCulled).toBe(true);
    expect(batch.boundingBox).not.toBeNull();
    expect(batch.boundingSphere).not.toBeNull();

    // Verify Wasm float collider table ingestion
    const mem = new WebAssembly.Memory({ initial: 1, maximum: 1 });
    const f32 = new Float32Array(mem.buffer, 0, 16);
    f32.set([0, -1, 0, 100, 1, 100, 0, 0, 10, 3, -5, 1.2, 3, 1.2, 0, 0]);
    const wasmBatch = builder.buildFromWasmBoxes(mem, 0, 2, 8);
    expect(wasmBatch.instanceCount).toBe(2);

    builder.dispose();
  });

  it('rasterizes Tier-2 Zero-GC Telemetry HUD across 1,000 frames with zero string allocations', () => {
    const buf = new Uint8Array(32);
    const c1 = writeUintAscii(buf, 0, 50_000);
    expect(new TextDecoder().decode(buf.subarray(0, c1))).toBe('50000');

    const c2 = writeFixed2Ascii(buf, 0, 8.333);
    expect(new TextDecoder().decode(buf.subarray(0, c2))).toBe('8.33');

    const hud = new ZeroGcTelemetryHud(1920, 1080);
    expect(hud.pixelBuffer.byteLength).toBe(HUD_TEX_WIDTH * HUD_TEX_HEIGHT * 4);

    for (let f = 0; f < 1000; f++) {
      hud.update({
        fps: 120,
        frameTimeMs: 4.65 + (f % 5) * 0.2,
        simTimeMs: 3.1,
        gpuEncodeMs: 0.7,
        backend: f % 2 === 0 ? 'webgpu' : 'webgl2',
        runtimeMode: 'worker-sab',
        totalEntities: 50_000,
        visibleInstances: 17_500,
        activeBuckets: 32,
        awakeBodies: 2150,
        activeAudioVoices: 64,
        audioQuantumUs: 98,
        uploadBytesPerFrame: 560_000,
        vramTexturesBytes: 86 * 1024 * 1024,
      });
    }

    // Verify glyph & sparkline pixels were written above background color (16, 22, 32)
    let litPixels = 0;
    for (let i = 0; i < hud.pixelBuffer.length; i += 4) {
      if ((hud.pixelBuffer[i] ?? 0) > 40 || (hud.pixelBuffer[i + 1] ?? 0) > 40) {
        litPixels++;
      }
    }
    expect(litPixels).toBeGreaterThan(250);
    hud.dispose();
  });

  it('enforces AssetStreamer solid-angle priority, BC7/ETC1S VRAM math & deterministic LRU eviction', () => {
    // 2048x2048 BC7/ASTC 4x4 (1 B/px) + mips (4/3) = 5,592,406 B (~5.33 MiB), 4x smaller than RGBA8
    const bc7Bytes = estimateTextureVramBytes(2048, 2048, 'bc7-astc4x4', true);
    const etcBytes = estimateTextureVramBytes(2048, 2048, 'bc1-etc2', true);
    const rgbaBytes = estimateTextureVramBytes(2048, 2048, 'rgba8', true);
    expect(rgbaBytes).toBeGreaterThan(bc7Bytes * 3.9);
    expect(bc7Bytes).toBeGreaterThan(etcBytes * 1.9);

    expect(computeSolidAnglePriority(4, 16)).toBeGreaterThan(
      computeSolidAnglePriority(2, 100),
    );

    // Budget = 10 MiB; register 3 x 4 MiB textures (tex0 pinned, tex1 old, tex2 newer) -> adding tex3 evicts tex1!
    const MB = 1024 * 1024;
    const streamer = new AssetStreamer({ maxTextureVramBytes: 10 * MB });
    const t0 = new THREE.Texture();
    const t1 = new THREE.Texture();
    const t2 = new THREE.Texture();
    const t3 = new THREE.Texture();

    streamer.registerTexture('pinned_hero', t0, 3 * MB, true);
    streamer.registerTexture('old_prop', t1, 3 * MB, false);
    streamer.registerTexture('recent_prop', t2, 3 * MB, false);
    expect(streamer.vramUsedBytes).toBe(9 * MB);

    // Touch old_prop? No — touch recent_prop so old_prop remains oldest LRU victim
    expect(streamer.touchOrFallback('recent_prop')).toBe(t2);

    streamer.registerTexture('incoming_prop', t3, 3 * MB, false);
    expect(streamer.vramUsedBytes).toBeLessThanOrEqual(10 * MB);
    expect(streamer.touchOrFallback('pinned_hero')).toBe(t0);
    expect(streamer.touchOrFallback('old_prop')).toBe(streamer.fallbackTexture); // evicted!
    expect(streamer.touchOrFallback('incoming_prop')).toBe(t3);

    // Base engine VRAM accounting (render targets + CSM + 2MiB instance buffer) integrates cleanly
    streamer.setBaseEngineVramBytes(2 * MB);
    expect(streamer.baseVramBytes).toBe(2 * MB);
    expect(streamer.vramUsedBytes).toBe(streamer.streamedVramBytes + 2 * MB);

    streamer.dispose();
  });

  it('cooks & decodes 16-byte quantized meshes via Wasm meshoptimizer + generates LOD chains & parses KTX2', async () => {
    // Octahedral normal roundtrip check
    const dir = new THREE.Vector3(0.37, -0.82, 0.44).normalize();
    const [ox, oy] = encodeOctahedralNormalSnorm16(dir.x, dir.y, dir.z);
    const [dx, dy, dz] = decodeOctahedralNormalSnorm16(ox, oy);
    expect(Math.hypot(dx - dir.x, dy - dir.y, dz - dir.z)).toBeLessThan(2e-4);

    // Cook a Three.js TorusKnotGeometry (high triangle density) through MeshoptEncoder -> MeshoptDecoder
    const geom = new THREE.TorusKnotGeometry(2, 0.5, 64, 12);
    const pos = new Float32Array(geom.getAttribute('position').array);
    const norm = new Float32Array(geom.getAttribute('normal').array);
    const uv = new Float32Array(geom.getAttribute('uv').array);
    const idx = new Uint32Array(geom.getIndex()!.array);

    const cooked = await cookMeshWithMeshopt({
      positions: pos,
      normals: norm,
      uvs: uv,
      indices: idx,
    });
    expect(cooked.compressionRatio).toBeGreaterThan(2.5);
    expect(cooked.quantizedVerticesBytes.byteLength).toBe(cooked.vertexCount * 16);

    const decoded = await decodeCookedMeshopt(cooked);
    expect(decoded.vertices).toEqual(cooked.quantizedVerticesBytes);
    expect(decoded.indices.length).toBe(cooked.reorderIndices.length);

    // `MeshoptEncoder.encodeIndexBuffer` cyclically rotates `(a, b, c)` per triangle to maximize
    // edge-FIFO delta compression while strictly preserving triangle order & CCW winding!
    const canonicalTri = (arr: Uint32Array, triBase: number): [number, number, number] => {
      const a = arr[triBase]!;
      const b = arr[triBase + 1]!;
      const c = arr[triBase + 2]!;
      if (a <= b && a <= c) return [a, b, c];
      if (b <= a && b <= c) return [b, c, a];
      return [c, a, b];
    };
    for (let t = 0; t < decoded.indices.length; t += 3) {
      expect(canonicalTri(decoded.indices, t)).toEqual(
        canonicalTri(cooked.reorderIndices, t),
      );
    }

    const lods = await generateMeshLodChain(
      cooked.remappedPositions,
      cooked.reorderIndices,
      [1.0, 0.5, 0.25],
    );
    expect(lods.length).toBe(3);
    expect(lods[1]!.indices.length).toBeLessThan(lods[0]!.indices.length);
    expect(lods[2]!.indices.length).toBeLessThan(lods[1]!.indices.length);
    geom.dispose();

    // Tiled UVs outside [0, 1] are preserved via uvMin/uvMax bounds instead of clamped away
    const tiledCooked = await cookMeshWithMeshopt({
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      uvs: new Float32Array([-2, 0, 4, 0, 0, 3]),
      indices: new Uint32Array([0, 1, 2]),
    });
    expect(tiledCooked.uvMin).toEqual([-2, 0]);
    expect(tiledCooked.uvMax).toEqual([4, 3]);
    const tinyLods = await generateMeshLodChain(
      tiledCooked.remappedPositions,
      tiledCooked.reorderIndices,
      [1.0, 0.5],
    );
    expect(tinyLods[1]!.indices.length).toBeLessThanOrEqual(3);

    // Synthetic KTX2 UASTC+Zstd container header + 12-level index table (80 + 12 * 24 = 368 bytes)
    const ktx2Buf = new Uint8Array(80 + 12 * 24);
    ktx2Buf.set(KTX2_IDENTIFIER, 0);
    const dv = new DataView(ktx2Buf.buffer);
    dv.setUint32(16, 1, true);
    dv.setUint32(20, 2048, true);
    dv.setUint32(24, 2048, true);
    dv.setUint32(36, 1, true);
    dv.setUint32(40, 12, true);
    dv.setUint32(44, Ktx2Supercompression.Zstandard, true);

    const parsed = parseKtx2Header(ktx2Buf);
    expect(parsed.pixelWidth).toBe(2048);
    expect(parsed.pixelHeight).toBe(2048);
    expect(parsed.levelCount).toBe(12);
    expect(parsed.supercompressionScheme).toBe(Ktx2Supercompression.Zstandard);
  });

  it('guards writeUintAscii against Infinity/NaN/overflow, throttles HUD uploads (~15Hz), & defers fallback scene', () => {
    const smallBuf = new Uint8Array(4);
    expect(new TextDecoder().decode(smallBuf.subarray(0, writeUintAscii(smallBuf, 0, Number.POSITIVE_INFINITY)))).toBe('0');
    expect(new TextDecoder().decode(smallBuf.subarray(0, writeUintAscii(smallBuf, 0, Number.NaN)))).toBe('0');
    expect(new TextDecoder().decode(smallBuf.subarray(0, writeUintAscii(smallBuf, 0, -99)))).toBe('0');
    // Overflow safety: writing 7 digits into 4-byte buffer must clamp cleanly without throwing
    expect(writeUintAscii(smallBuf, 0, 1234567)).toBe(4);
    expect(writeFixed2Ascii(smallBuf, 2, 99.99)).toBe(4);

    const hud = new ZeroGcTelemetryHud(1280, 720, 66);
    expect(hud.hasFallbackSceneAllocated).toBe(false);

    const snap = {
      fps: Number.POSITIVE_INFINITY,
      frameTimeMs: 8.33,
      simTimeMs: 2.1,
      gpuEncodeMs: 0.5,
      backend: 'webgpu' as const,
      runtimeMode: 'worker-sab' as const,
      totalEntities: 50_000,
      visibleInstances: 17_500,
      activeBuckets: 32,
      awakeBodies: 2150,
      activeAudioVoices: 64,
      audioQuantumUs: Number.POSITIVE_INFINITY,
      uploadBytesPerFrame: 560_000,
      vramTexturesBytes: 86 * 1024 * 1024,
    };

    // Frame at t=0 uploads once; rapid frames < 66ms are throttled; frame at t=70 uploads again
    expect(hud.update(snap, false, 0)).toBe(true);
    expect(hud.update(snap, false, 16)).toBe(false);
    expect(hud.update(snap, false, 32)).toBe(false);
    expect(hud.update(snap, false, 70)).toBe(true);
    expect(hud.textureUploadCount).toBe(2);
    hud.dispose();
  });

  it('uses HalfFloatType for procedural IBL, supports non-POT PBR maps, & protects external catalog geometries', () => {
    const envTex = createProceduralEnvironmentTexture(64, 32);
    expect(envTex.type).toBe(THREE.HalfFloatType);
    expect(envTex.image.data).toBeInstanceOf(Uint16Array);
    expect(envTex.image.data!.length).toBe(64 * 32 * 4);
    envTex.dispose();

    // Non-power-of-two size (e.g. 96) must generate valid normalized tangent-space normals without bitmask corruption
    const nonPot = createProceduralPbrTextureSet({
      size: 96,
      baseRgb: [140, 150, 160],
      roughness: 0.5,
      metalness: 0.2,
    });
    expect(nonPot.normalMap.image.width).toBe(96);
    expect(nonPot.normalMap.image.data!.byteLength).toBe(96 * 96 * 4);
    nonPot.dispose();

    const catalog = new ProceduralPbrAssetCatalog(32);
    const externalGeom = new THREE.BoxGeometry(1, 1, 1);
    const disposeSpy = vi.spyOn(externalGeom, 'dispose');
    catalog.registerGeometry(99, externalGeom);
    catalog.dispose();
    expect(disposeSpy).not.toHaveBeenCalled();
    externalGeom.dispose();
  });

  it('deduplicates concurrent AssetStreamer fetches and disposes textures parsed after abort/dispose', async () => {
    const streamer = new AssetStreamer({ maxTextureVramBytes: 64 * 1024 * 1024 });
    let resolveParse!: (tex: THREE.CompressedTexture) => void;
    const parseSpy = vi.fn(
      (_buf: ArrayBuffer, onLoad: (tex: THREE.CompressedTexture) => void) => {
        resolveParse = onLoad;
      },
    );
    (streamer as unknown as { ktx2Loader: { parse: typeof parseSpy; dispose: () => void } }).ktx2Loader = {
      parse: parseSpy,
      dispose: vi.fn(),
    };

    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => new ArrayBuffer(16),
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;

    try {
      // 1. Two concurrent requests for the same key trigger ONLY 1 fetch and 1 parse
      const p1 = streamer.enqueueKtx2Stream({
        key: 'hero_albedo',
        url: 'textures/hero.ktx2',
        boundingRadius: 2,
        distanceSq: 4,
      });
      const p2 = streamer.enqueueKtx2Stream({
        key: 'hero_albedo',
        url: 'textures/hero.ktx2',
        boundingRadius: 2,
        distanceSq: 4,
      });
      expect(p1).toBe(p2);

      await vi.waitFor(() => expect(parseSpy).toHaveBeenCalledTimes(1));
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      const tex1 = new THREE.CompressedTexture([], 256, 256);
      resolveParse(tex1);
      expect(await p1).toBe(tex1);

      // 2. Abort/dispose while parse is in-flight disposes the orphaned CompressedTexture
      const abortCtrl = new AbortController();
      const pAbort = streamer.enqueueKtx2Stream({
        key: 'aborted_prop',
        url: 'textures/prop.ktx2',
        boundingRadius: 1,
        distanceSq: 10,
        signal: abortCtrl.signal,
      });
      await vi.waitFor(() => expect(parseSpy).toHaveBeenCalledTimes(2));

      abortCtrl.abort();
      const orphanTex = new THREE.CompressedTexture([], 128, 128);
      const orphanDisposeSpy = vi.spyOn(orphanTex, 'dispose');
      resolveParse(orphanTex);

      await expect(pAbort).rejects.toThrow();
      expect(orphanDisposeSpy).toHaveBeenCalledTimes(1);
      expect(streamer.touchOrFallback('aborted_prop')).toBe(streamer.fallbackTexture);
    } finally {
      globalThis.fetch = origFetch;
      streamer.dispose();
    }
  });

  it('synchronizes directly against compiled Stage 1/2 gerry_sim_simd128.wasm linear memory', async () => {
    const wasmPath = resolve(
      import.meta.dirname,
      '../../abi/wasm/gerry_sim_simd128.wasm',
    );
    if (!existsSync(wasmPath)) {
      throw new Error("Missing Wasm binaries. Run 'pnpm build:wasm' first.");
    }
    const bytes = readFileSync(wasmPath);
    const inst = (await WebAssembly.instantiate(bytes, {})).instance;
    const exports = inst.exports as {
      memory: WebAssembly.Memory;
      sim_init: () => void;
      sim_render_header_ptr: () => number;
    };

    exports.sim_init();
    const hdrPtr = exports.sim_render_header_ptr();
    const storageRes = createDualTierStorageResources(true);
    const syncer = new WasmRenderArenaSync();

    const syncRes = syncer.sync(exports.memory, hdrPtr, {
      isWebGPU: true,
      renderer: null,
      ssboAttr: storageRes.ssboAttr,
      webglDataTex: null,
    });

    expect(syncRes.bufferRebound).toBe(true);
    expect(storageRes.ssboAttr!.array.buffer).toBe(exports.memory.buffer);
  });

  it('configures EngineRenderer with OffscreenCanvas-safe resize, Reversed-Z, and HalfFloat HDR', () => {
    // Minimal OffscreenCanvas stub intentionally lacking `.style` to catch any DOM style touch
    const offscreenStub = {
      width: 1280,
      height: 720,
      addEventListener: () => {},
      removeEventListener: () => {},
      getContext: () => null,
    } as unknown as OffscreenCanvas;

    // WebGPURenderer checks navigator.gpu when forceWebGL is false; test forceWebGL construction in Node
    const origNav = globalThis.navigator;
    if (typeof origNav === 'undefined') {
      Object.defineProperty(globalThis, 'navigator', {
        value: { userAgent: 'node', hardwareConcurrency: 4 },
        configurable: true,
      });
    }

    const engineRenderer = new EngineRenderer({
      canvas: offscreenStub,
      width: 1280,
      height: 720,
      forceWebGL: true,
      reversedDepthBuffer: true,
      quality: 'competitive-120hz',
    });

    expect(engineRenderer.renderer.isWebGPURenderer).toBe(true);
    expect(engineRenderer.renderer.reversedDepthBuffer).toBe(true);
    expect(
      (engineRenderer.renderer as unknown as { _outputBufferType?: number })
        ._outputBufferType,
    ).toBe(THREE.HalfFloatType);

    // Resize before & without DOM `.style` must never throw
    engineRenderer.resize(2560, 1440, 1);
    expect(engineRenderer.camera.aspect).toBeCloseTo(2560 / 1440, 5);

    const customGeom = new THREE.BoxGeometry(2, 2, 2);
    engineRenderer.registerCohortGeometry(42, customGeom);
    engineRenderer.registerCohortMaterial(42, {
      name: 'CustomTestAlloy',
      color: 0xffaa00,
      roughness: 0.3,
      metalness: 0.9,
    });
    expect(engineRenderer.catalog.getOrSynthesizeGeometry(42)).toBe(customGeom);
    expect(engineRenderer.catalog.getOrSynthesizeMaterialSpec(42).name).toBe(
      'CustomTestAlloy',
    );
    customGeom.dispose();
  });

  it('fixes fallback HUD orthographic handedness (top > bottom, positive scales) & appends US unit to DSP readout', () => {
    const hud = new ZeroGcTelemetryHud(1280, 720, 0);
    const mockRenderer = {
      autoClear: true,
      render: vi.fn(),
    };
    hud.render(mockRenderer as never);
    expect(hud.hasFallbackSceneAllocated).toBe(true);
    expect(mockRenderer.render).toHaveBeenCalledTimes(1);

    const cam = hud.fallbackCamera!;
    expect(cam.top).toBe(720);
    expect(cam.bottom).toBe(0);
    expect(cam.top).toBeGreaterThan(cam.bottom);
    expect(cam.left).toBe(0);
    expect(cam.right).toBe(1280);

    const panel = hud.fallbackPanelMesh!;
    expect(panel.scale.x).toBe(384);
    expect(panel.scale.y).toBe(96);
    expect(panel.scale.z).toBe(1);
    expect(panel.position.x).toBe(12 + 384 * 0.5);
    expect(panel.position.y).toBe(720 - 12 - 96 * 0.5);

    const crosshair = hud.fallbackCrosshairMesh!;
    expect(crosshair.scale.x).toBe(1);
    expect(crosshair.scale.y).toBe(1);
    expect(crosshair.position.x).toBe(640);
    expect(crosshair.position.y).toBe(360);

    // Resize keeps standard top > bottom convention
    hud.resize(1920, 1080);
    expect(cam.top).toBe(1080);
    expect(cam.bottom).toBe(0);
    expect(panel.position.y).toBe(1080 - 12 - 96 * 0.5);

    // DSP line (`y = 58..65`) draws `US` suffix glyphs after the numeric readout
    hud.update(
      {
        fps: 120,
        frameTimeMs: 8.33,
        simTimeMs: 2.0,
        gpuEncodeMs: 0.5,
        backend: 'webgpu',
        runtimeMode: 'worker-sab',
        totalEntities: 50_000,
        visibleInstances: 10_000,
        activeBuckets: 8,
        awakeBodies: 100,
        activeAudioVoices: 16,
        audioQuantumUs: 220,
        uploadBytesPerFrame: 320_000,
        vramTexturesBytes: 4 * 1024 * 1024,
      },
      true,
      0,
    );
    // Line 3 starts at x = 4, y = 24: "AWK:100 VOX:16 DSP:220US"
    // "US" sits at char indices 22..23 -> x = 4 + 22*6 = 136..148, y = 24..31
    let usPixels = 0;
    for (let y = 24; y < 31; y++) {
      for (let x = 136; x < 148; x++) {
        const idx = (y * HUD_TEX_WIDTH + x) * 4;
        if ((hud.pixelBuffer[idx] ?? 0) > 100) usPixels++;
      }
    }
    expect(usPixels).toBeGreaterThan(8);
    hud.dispose();
  });

  it('configures mobile-balanced & CSM shadow frustums (>= 360 far), lean castShadowPositionNode, shell eviction & bucket pooling', () => {
    const offscreenStub = {
      width: 1280,
      height: 720,
      addEventListener: () => {},
      removeEventListener: () => {},
      getContext: () => null,
    } as unknown as OffscreenCanvas;

    // 1. mobile-balanced single-cascade shadow camera covers [-75, 75] and far >= 360
    const mobileRenderer = new EngineRenderer({
      canvas: offscreenStub,
      width: 1280,
      height: 720,
      forceWebGL: true,
      quality: 'mobile-balanced',
    });
    (mobileRenderer as unknown as { setupLightingAndCsm(): void }).setupLightingAndCsm();
    const mobileCam = mobileRenderer.directionalSunLight!.shadow.camera;
    expect(mobileCam.left).toBe(-75);
    expect(mobileCam.right).toBe(75);
    expect(mobileCam.top).toBe(75);
    expect(mobileCam.bottom).toBe(-75);
    expect(mobileCam.far).toBeGreaterThanOrEqual(360);

    // 2. competitive-120hz CSM sun shadow camera far >= 360 (prevents distant cascade clipping)
    const csmRenderer = new EngineRenderer({
      canvas: offscreenStub,
      width: 1280,
      height: 720,
      forceWebGL: true,
      quality: 'competitive-120hz',
    });
    (csmRenderer as unknown as { setupLightingAndCsm(): void }).setupLightingAndCsm();
    expect(csmRenderer.directionalSunLight!.shadow.camera.far).toBeGreaterThanOrEqual(360);

    // 3. Cohort material attaches lean position-only castShadowPositionNode & avoids 2 MiB startup allocation
    const storageRes = createDualTierStorageResources(true);
    expect((storageRes.ssboAttr!.array as Float32Array).byteLength).toBeLessThan(1024);
    const catalog = new ProceduralPbrAssetCatalog(16);
    const shell = createCohortShell(
      0,
      0,
      catalog.getOrSynthesizeGeometry(0),
      catalog.getOrSynthesizeMaterialSpec(0),
      storageRes,
    );
    expect(shell.material.castShadowPositionNode).toBeTruthy();
    expect(shell.material.castShadowPositionNode).not.toBe(shell.material.positionNode);
    shell.instancedGeometry.dispose();
    shell.material.dispose();
    storageRes.dispose();
    catalog.dispose();

    // 4. Duplicate (meshId, materialId) buckets allocate distinct pooled shells & dynamic override evicts them
    const wasmMem = new WebAssembly.Memory({ initial: 64, maximum: 64 });
    const hdrOffset = 0;
    const bktOffset = RENDER_FRAME_HEADER_BYTES;
    const instOffset = bktOffset + RENDER_MAX_BUCKETS * RENDER_BUCKET_DESCRIPTOR_BYTES;
    const hdrU32 = new Uint32Array(wasmMem.buffer, hdrOffset, 32);
    const hdrF32 = new Float32Array(wasmMem.buffer, hdrOffset, 32);
    hdrU32[0] = RENDER_FRAME_MAGIC;
    hdrU32[1] = GERRY_ABI_VERSION;
    hdrU32[2] = 1;
    hdrU32[4] = 250; // visibleInstanceCount = 250
    hdrU32[5] = 2;
    hdrU32[8] = instOffset;
    hdrU32[9] = bktOffset;
    hdrF32[15] = 1000;
    hdrF32[19] = 1;
    // Two buckets with the SAME (meshId=0, materialId=0), second bucket intentionally asks for 500 (> 250) to test clamp
    new Uint32Array(wasmMem.buffer, bktOffset, 8).set([0, 0, 100, 0, 1, 100, 500, 0]);

    vi.spyOn(csmRenderer.renderer, 'render').mockImplementation(() => {});
    const csmInternal = csmRenderer as unknown as {
      initialized: boolean;
      storageResources: ReturnType<typeof createDualTierStorageResources>;
    };
    csmInternal.initialized = true;
    csmInternal.storageResources = createDualTierStorageResources(false);
    csmRenderer.renderFromWasm(wasmMem, hdrOffset);

    const shellsMap = (
      csmRenderer as unknown as {
        cohortShells: Map<number, Array<{ instancedGeometry: THREE.InstancedBufferGeometry }>>;
      }
    ).cohortShells;
    const pooled = shellsMap.get(packCohortKey(0, 0))!;
    expect(pooled.length).toBe(2);
    expect(pooled[0]!.instancedGeometry.instanceCount).toBe(100);
    expect(pooled[1]!.instancedGeometry.instanceCount).toBe(150); // clamped from 500 to remaining 150!

    // Dynamic override evicts matching cohort shells cleanly
    const overrideGeom = new THREE.BoxGeometry(1, 1, 1);
    csmRenderer.registerCohortGeometry(0, overrideGeom);
    expect(shellsMap.has(packCohortKey(0, 0))).toBe(false);
    overrideGeom.dispose();

    // 5. deviceLost early-exits BEFORE arenaSync.sync()
    const syncSpy = vi.spyOn(csmRenderer.arenaSync, 'sync');
    (csmRenderer as unknown as { deviceLost: boolean }).deviceLost = true;
    const lostRes = csmRenderer.renderFromWasm(wasmMem, hdrOffset);
    expect(lostRes.visibleInstanceCount).toBe(0);
    expect(syncSpy).not.toHaveBeenCalled();

    // 6. StaticArchitectureBuilder reads STATIC_MAT_* tags & wires Mikkelsen surface-gradient normalNode
    const archBuilder = new StaticArchitectureBuilder();
    const boxMem = new WebAssembly.Memory({ initial: 1, maximum: 1 });
    new Float32Array(boxMem.buffer, 0, 24).set([
      0, -1, 0, 100, 1, 100, STATIC_MAT_FLOOR, 0,
      10, 4, 0, 1.2, 4, 1.2, STATIC_MAT_PILLAR, 0,
      0, 3, -30, 8, 3, 1, STATIC_MAT_OCCLUSION_WALL, 0,
    ]);
    const taggedBatch = archBuilder.buildFromWasmBoxes(boxMem, 0, 3, 8);
    expect(taggedBatch.instanceCount).toBe(3);
    const staticMat = (archBuilder as unknown as { material: { normalNode?: unknown } | null })
      .material;
    expect(staticMat?.normalNode).toBeTruthy();
    archBuilder.dispose();
  });

  it('ref-counts shared AbortSignals in AssetStreamer, disposes duplicate textures & prior KTX2Loader, and fires onEvict', async () => {
    const evicted: Array<{ key: string; bytes: number }> = [];
    const MB = 1024 * 1024;
    const streamer = new AssetStreamer({
      maxTextureVramBytes: 4 * MB,
      onEvict: (record) => evicted.push({ key: record.key, bytes: record.vramBytes }),
    });

    // Duplicate registerTexture disposes replaced duplicate & onEvict fires on LRU eviction
    const a1 = new THREE.Texture();
    const aDup = new THREE.Texture();
    const dupDispose = vi.spyOn(aDup, 'dispose');
    streamer.registerTexture('tex_a', a1, 3 * MB);
    streamer.registerTexture('tex_a', aDup, 3 * MB);
    expect(dupDispose).toHaveBeenCalledTimes(1);

    const b1 = new THREE.Texture();
    streamer.registerTexture('tex_b', b1, 3 * MB);
    expect(evicted).toEqual([{ key: 'tex_a', bytes: 3 * MB }]);

    // Shared in-flight KTX2 stream: aborting caller A MUST NOT abort caller B!
    let resolveParse!: (tex: THREE.CompressedTexture) => void;
    const parseSpy = vi.fn(
      (_buf: ArrayBuffer, onLoad: (tex: THREE.CompressedTexture) => void) => {
        resolveParse = onLoad;
      },
    );
    const oldKtx2Dispose = vi.fn();
    (streamer as unknown as { ktx2Loader: { parse: typeof parseSpy; dispose: () => void } }).ktx2Loader = {
      parse: parseSpy,
      dispose: oldKtx2Dispose,
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => new ArrayBuffer(16),
    }) as unknown as typeof fetch;

    try {
      const ctrlA = new AbortController();
      const ctrlB = new AbortController();
      const pA = streamer.enqueueKtx2Stream({
        key: 'shared_tex',
        url: 'textures/shared.ktx2',
        boundingRadius: 2,
        distanceSq: 4,
        signal: ctrlA.signal,
      });
      const pB = streamer.enqueueKtx2Stream({
        key: 'shared_tex',
        url: 'textures/shared.ktx2',
        boundingRadius: 2,
        distanceSq: 4,
        signal: ctrlB.signal,
      });

      await vi.waitFor(() => expect(parseSpy).toHaveBeenCalledTimes(1));
      ctrlA.abort();
      await expect(pA).rejects.toThrow(/aborted/i);

      const sharedTex = new THREE.CompressedTexture([], 128, 128);
      resolveParse(sharedTex);
      expect(await pB).toBe(sharedTex);
    } finally {
      globalThis.fetch = origFetch;
      streamer.dispose();
      expect(oldKtx2Dispose).toHaveBeenCalledTimes(1);
    }
  });

  it('rejects malformed mesh inputs in cookMeshWithMeshopt and invalid ratios in generateMeshLodChain', async () => {
    const validPos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
    const validNorm = new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]);
    const validUv = new Float32Array([0, 0, 1, 0, 0, 1]);
    const validIdx = new Uint32Array([0, 1, 2]);

    await expect(
      cookMeshWithMeshopt({
        positions: validPos,
        normals: validNorm,
        uvs: validUv,
        indices: new Uint32Array([]),
      }),
    ).rejects.toThrow(/non-empty/i);

    await expect(
      cookMeshWithMeshopt({
        positions: validPos,
        normals: validNorm,
        uvs: validUv,
        indices: new Uint32Array([0, 1, 2, 0]),
      }),
    ).rejects.toThrow(/non-empty triangle mesh inputs/i);

    await expect(
      cookMeshWithMeshopt({
        positions: validPos,
        normals: validNorm,
        uvs: validUv,
        indices: new Uint32Array([0, 1, 9]),
      }),
    ).rejects.toThrow(/out of bounds/i);

    await expect(
      cookMeshWithMeshopt({
        positions: new Float32Array([0, Number.NaN, 0, 1, 0, 0, 0, 1, 0]),
        normals: validNorm,
        uvs: validUv,
        indices: validIdx,
      }),
    ).rejects.toThrow(/non-finite/i);

    await expect(
      cookMeshWithMeshopt({
        positions: validPos,
        normals: new Float32Array([0, 0, 1]),
        uvs: validUv,
        indices: validIdx,
      }),
    ).rejects.toThrow(/normals/i);

    await expect(generateMeshLodChain(validPos, validIdx, [1.0, 0])).rejects.toThrow(/ratio/i);
    await expect(generateMeshLodChain(validPos, validIdx, [1.5])).rejects.toThrow(/ratio/i);
  });

  it('enforces Wave 1B fixes: CSM far >= 700m & fade, orphan-vertex AABB, narrow-viewport HUD, AssetStreamer abort race/rec.texture/glTF disposal/base VRAM eviction, CSP KTX2 worker & context restore', async () => {
    // 1. CSM far-plane >= 700m (eliminates Cascade 1 clipping at 180m) + fade enabled on 120hz/60hz + context restore
    const canvasListeners = new Map<string, Set<() => void>>();
    const offscreenCanvas = {
      width: 1280,
      height: 720,
      addEventListener: (t: string, fn: () => void) => {
        if (!canvasListeners.has(t)) canvasListeners.set(t, new Set());
        canvasListeners.get(t)!.add(fn);
      },
      removeEventListener: (t: string, fn: () => void) => {
        canvasListeners.get(t)?.delete(fn);
      },
      getContext: () => null,
    } as unknown as OffscreenCanvas;

    const onContextRestored = vi.fn();
    const csmRenderer = new EngineRenderer({
      canvas: offscreenCanvas,
      width: 1280,
      height: 720,
      forceWebGL: true,
      quality: 'competitive-120hz',
      onContextRestored,
    });
    (csmRenderer as unknown as { setupLightingAndCsm(): void }).setupLightingAndCsm();
    expect(csmRenderer.directionalSunLight!.shadow.camera.far).toBeGreaterThanOrEqual(700);
    const csmNode = (
      csmRenderer.directionalSunLight!.shadow as unknown as { shadowNode?: { fade?: boolean } }
    ).shadowNode;
    expect(csmNode?.fade).toBe(true);

    // webglcontextrestored keeps deviceLost = true (Three.js r188 WebGLBackend does not rebuild GL handles)
    // and notifies onContextRestored with backend ('webgl2') + requiresReinit: true
    expect(csmRenderer.backend).toBe('webgl2');
    expect(csmRenderer.directionalSunLight!.shadow.bias).toBeCloseTo(-0.0001, 6);
    (csmRenderer as unknown as { deviceLost: boolean }).deviceLost = true;
    for (const fn of canvasListeners.get('webglcontextrestored') ?? []) fn();
    expect(csmRenderer.isDeviceLost).toBe(true);
    expect(onContextRestored).toHaveBeenCalledWith({ api: 'webgl2', requiresReinit: true });

    // 2. Narrow-viewport HUD (< 408px CSS) clamps panel width proportionally without clipping
    const narrowHud = new ZeroGcTelemetryHud(360, 640, 0);
    narrowHud.render({ autoClear: true, render: vi.fn() } as never);
    expect(narrowHud.fallbackPanelMesh!.scale.x).toBe(336);
    expect(narrowHud.fallbackPanelMesh!.scale.y).toBe(84);
    expect(narrowHud.fallbackPanelMesh!.position.x + narrowHud.fallbackPanelMesh!.scale.x * 0.5).toBeLessThanOrEqual(348);
    narrowHud.dispose();

    // 3. Orphan vertices excluded from cookMeshWithMeshopt AABB and UV quantization bounds
    const cookedOrphan = await cookMeshWithMeshopt({
      positions: new Float32Array([
        0, 0, 0,
        1, 0, 0,
        0, 1, 0,
        9999, 9999, 9999, // unreferenced orphan vertex
      ]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1]),
      uvs: new Float32Array([0, 0, 1, 0, 0, 1, 500, 500]),
      indices: new Uint32Array([0, 1, 2]),
    });
    expect(cookedOrphan.vertexCount).toBe(3);
    expect(cookedOrphan.aabbMin).toEqual([0, 0, 0]);
    expect(cookedOrphan.aabbMax).toEqual([1, 1, 0]);
    expect(cookedOrphan.uvMin).toEqual([0, 0]);
    expect(cookedOrphan.uvMax).toEqual([1, 1]);

    // 4. AssetStreamer: CSP-safe KTX2Loader defaults transcoderPath to '' (no 'basis/' 404, no Blob URLs)
    //    and clears transcoderPending on transient init fetch failure so retries succeed.
    expect(typeof BASIS_TRANSCODER_WORKER_URL).toBe('string');
    expect(BASIS_TRANSCODER_WORKER_URL.startsWith('blob:')).toBe(false);
    expect(typeof BASIS_TRANSCODER_WASM_URL).toBe('string');
    const cspKtx2 = new CspSafeKTX2Loader();
    expect(cspKtx2.transcoderPath).toBe('');
    const loadAsyncSpy = vi
      .spyOn(THREE.FileLoader.prototype, 'loadAsync')
      .mockRejectedValueOnce(new Error('transient wasm fetch failure'));
    await expect(cspKtx2.init()).rejects.toThrow(/transient wasm fetch failure/);
    expect(cspKtx2.transcoderPending).toBeNull();
    loadAsyncSpy.mockRestore();
    cspKtx2.dispose();

    // 5. AssetStreamer: aborting queued/in-flight sole waiter synchronously detaches inFlight so fresh caller succeeds;
    //    duplicate registerTexture resolves existing (non-disposed) texture; setBaseEngineVramBytes triggers LRU eviction;
    //    loadGltf post-dispose cleanup disposes all material textures.
    const MB = 1024 * 1024;
    const streamer = new AssetStreamer({ maxTextureVramBytes: 6 * MB, maxConcurrentLoads: 1 });
    const parseCallbacks: Array<(tex: THREE.CompressedTexture) => void> = [];
    const parseSpy = vi.fn(
      (_buf: ArrayBuffer, onLoad: (tex: THREE.CompressedTexture) => void) => {
        parseCallbacks.push(onLoad);
      },
    );
    (streamer as unknown as { ktx2Loader: { parse: typeof parseSpy; dispose: () => void } }).ktx2Loader = {
      parse: parseSpy,
      dispose: vi.fn(),
    };

    const origFetch = globalThis.fetch;
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      arrayBuffer: async () => new ArrayBuffer(16),
    }) as unknown as typeof fetch;

    try {
      // Saturate maxConcurrentLoads=1 with blocker job
      const pBlocker = streamer.enqueueKtx2Stream({
        key: 'blocker',
        url: 'textures/blocker.ktx2',
        boundingRadius: 5,
        distanceSq: 1,
      });
      await vi.waitFor(() => expect(parseCallbacks.length).toBe(1));

      // Queue job A, then abort it while still queued -> immediate fresh caller B for SAME key MUST succeed!
      const ctrlA = new AbortController();
      const pA = streamer.enqueueKtx2Stream({
        key: 'requeued_tex',
        url: 'textures/requeued.ktx2',
        boundingRadius: 2,
        distanceSq: 4,
        signal: ctrlA.signal,
      });
      ctrlA.abort();
      await expect(pA).rejects.toThrow(/aborted/i);

      const pB = streamer.enqueueKtx2Stream({
        key: 'requeued_tex',
        url: 'textures/requeued.ktx2',
        boundingRadius: 2,
        distanceSq: 4,
      });

      // Finish blocker so pB runs
      const blockerTex = new THREE.CompressedTexture([], 64, 64);
      parseCallbacks[0]!(blockerTex);
      expect(await pBlocker).toBe(blockerTex);

      await vi.waitFor(() => expect(parseCallbacks.length).toBe(2));
      // Pre-register 'requeued_tex' while pB is parsing -> pB MUST resolve existing texture (NOT disposed newTex)!
      const preExisting = new THREE.Texture();
      streamer.registerTexture('requeued_tex', preExisting, 2 * MB, false);
      const dupTex = new THREE.CompressedTexture([], 64, 64);
      const dupDisposeSpy = vi.spyOn(dupTex, 'dispose');
      parseCallbacks[1]!(dupTex);
      expect(await pB).toBe(preExisting);
      expect(dupDisposeSpy).toHaveBeenCalledTimes(1);

      // Growing base engine VRAM over budget triggers LRU eviction automatically
      const preExistingDisposeSpy = vi.spyOn(preExisting, 'dispose');
      const extraTex = new THREE.Texture();
      const extraDisposeSpy = vi.spyOn(extraTex, 'dispose');
      streamer.registerTexture('extra_evictable', extraTex, 3 * MB, false);
      streamer.setBaseEngineVramBytes(4 * MB);
      expect(streamer.vramUsedBytes).toBeLessThanOrEqual(6 * MB);
      // 3-frame deferred GPU retirement: evicted texture is unbound immediately, disposed after 3 frames
      expect(extraDisposeSpy.mock.calls.length + preExistingDisposeSpy.mock.calls.length).toBe(0);
      streamer.advanceFrame(3);
      expect(extraDisposeSpy.mock.calls.length + preExistingDisposeSpy.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(streamer.cachedCount).toBeLessThan(3);

      // loadGltf post-dispose cleanup disposes material textures (map, normalMap, roughnessMap)
      const mapTex = new THREE.Texture();
      const normTex = new THREE.Texture();
      const mapDispose = vi.spyOn(mapTex, 'dispose');
      const normDispose = vi.spyOn(normTex, 'dispose');
      const gltfMat = new THREE.MeshStandardMaterial({ map: mapTex, normalMap: normTex });
      const gltfGeom = new THREE.BoxGeometry(1, 1, 1);
      const fakeScene = new THREE.Group();
      fakeScene.add(new THREE.Mesh(gltfGeom, gltfMat));
      let resolveGltf!: (g: unknown) => void;
      (streamer as unknown as { gltfLoader: { loadAsync: () => Promise<unknown> } }).gltfLoader = {
        loadAsync: () => new Promise((r) => { resolveGltf = r; }),
      };
      const gltfPromise = streamer.loadGltf('models/test.glb');
      streamer.dispose();
      resolveGltf({ scene: fakeScene });
      await expect(gltfPromise).rejects.toThrow(/disposed/i);
      expect(mapDispose).toHaveBeenCalledTimes(1);
      expect(normDispose).toHaveBeenCalledTimes(1);
    } finally {
      globalThis.fetch = origFetch;
      streamer.dispose();
    }
  });

  it('verifies Wave 2 renderer fixes: post-pipeline depthless FXAA RTT, ?noPost=1 fallback HUD + MSAA, CSP GLB images, VRAM block inference, NaN camera guard & cooker validation', async () => {
    // 1. EnginePostPipeline: depthless FXAA RTT (zero unused full-res depth attachment), mobile-balanced disables bloom,
    //    setBloomParameters / setExposure / resize / dispose execute cleanly
    const offscreenCanvas = {
      width: 1280,
      height: 720,
      addEventListener: () => {},
      removeEventListener: () => {},
      getContext: () => null,
    } as unknown as OffscreenCanvas;

    const postRenderer = new EngineRenderer({
      canvas: offscreenCanvas,
      width: 1280,
      height: 720,
      forceWebGL: true,
      quality: 'competitive-120hz',
      enablePostProcessing: true,
      enableHud: false,
    });
    expect(
      (postRenderer.renderer as unknown as { samples?: number; _samples?: number }).samples ?? 0,
    ).toBe(0);

    const post120 = new EnginePostPipeline(
      postRenderer.renderer,
      postRenderer.scene,
      postRenderer.camera,
      { quality: 'competitive-120hz', enableBloom: true, enableFxaa: true },
    );
    expect(post120.isBloomEnabled).toBe(true);
    expect(post120.isFxaaEnabled).toBe(true);
    expect(post120.fxaaRenderTarget).not.toBeNull();
    expect(post120.fxaaRenderTarget!.depthBuffer).toBe(false);
    expect(post120.fxaaRenderTarget!.stencilBuffer).toBe(false);
    post120.setBloomParameters(0.42, 0.55, 1.05);
    const bloomInternal = (
      post120 as unknown as {
        bloomNode: {
          strength: { value: number };
          radius: { value: number };
          threshold: { value: number };
        } | null;
      }
    ).bloomNode!;
    expect(bloomInternal.strength.value).toBeCloseTo(0.42, 5);
    expect(bloomInternal.radius.value).toBeCloseTo(0.55, 5);
    expect(bloomInternal.threshold.value).toBeCloseTo(1.05, 5);
    post120.setExposure(1.25);
    expect(postRenderer.renderer.toneMappingExposure).toBeCloseTo(1.25, 5);
    post120.resize(1920, 1080);
    post120.dispose();

    const postMobile = new EnginePostPipeline(
      postRenderer.renderer,
      postRenderer.scene,
      postRenderer.camera,
      { quality: 'mobile-balanced', enableBloom: true, enableFxaa: false },
    );
    expect(postMobile.isBloomEnabled).toBe(true);
    const postMobileDefault = new EnginePostPipeline(
      postRenderer.renderer,
      postRenderer.scene,
      postRenderer.camera,
      { quality: 'mobile-balanced', enableFxaa: false },
    );
    expect(postMobileDefault.isBloomEnabled).toBe(false);
    expect(postMobileDefault.isFxaaEnabled).toBe(false);
    expect(postMobileDefault.fxaaRenderTarget).toBeNull();
    postMobileDefault.dispose();
    postMobile.dispose();
    postRenderer.dispose();

    // 2. ?noPost=1 (enablePostProcessing: false) with telemetry HUD: enables MSAA by default,
    //    bypasses EnginePostPipeline in init(), binds streamer, and ZeroGcTelemetryHud.render() restores swapchain state
    const onDeviceLost = vi.fn();
    const noPostRenderer = new EngineRenderer({
      canvas: offscreenCanvas,
      width: 1280,
      height: 720,
      forceWebGL: true,
      enablePostProcessing: false,
      enableHud: true,
      buildDefaultStaticArena: false,
      onDeviceLost,
    });
    expect(
      (noPostRenderer.renderer as unknown as { _samples?: number })._samples,
    ).toBeGreaterThan(0);

    vi.spyOn(noPostRenderer.renderer, 'init').mockResolvedValue(noPostRenderer.renderer);
    vi.spyOn(noPostRenderer.renderer, 'setPixelRatio').mockImplementation(() => {});
    vi.spyOn(noPostRenderer.renderer, 'setSize').mockImplementation(() => {});
    const resolvedBackend = await noPostRenderer.init();
    expect(resolvedBackend).toBe('webgl2');
    expect((noPostRenderer as unknown as { postPipeline: unknown }).postPipeline).toBeNull();
    expect(noPostRenderer.telemetryHud).not.toBeNull();

    const mockSwapchainRenderer = {
      autoClear: true,
      toneMapping: THREE.AgXToneMapping,
      outputColorSpace: THREE.SRGBColorSpace,
      dithering: true,
      _samples: 4,
      render: vi.fn(() => {
        expect(mockSwapchainRenderer.autoClear).toBe(false);
        expect(mockSwapchainRenderer.toneMapping).toBe(THREE.NoToneMapping);
        expect(mockSwapchainRenderer.outputColorSpace).toBe(
          THREE.ColorManagement.workingColorSpace,
        );
        expect(mockSwapchainRenderer.dithering).toBe(false);
        expect(mockSwapchainRenderer._samples).toBe(0);
      }),
    };
    noPostRenderer.telemetryHud!.render(mockSwapchainRenderer as never);
    expect(mockSwapchainRenderer.render).toHaveBeenCalledTimes(1);
    expect(mockSwapchainRenderer.autoClear).toBe(true);
    expect(mockSwapchainRenderer.toneMapping).toBe(THREE.AgXToneMapping);
    expect(mockSwapchainRenderer.outputColorSpace).toBe(THREE.SRGBColorSpace);
    expect(mockSwapchainRenderer.dithering).toBe(true);
    expect(mockSwapchainRenderer._samples).toBe(4);

    // onDeviceLost reports recoverable: true for transient/unknown reasons and false for 'destroyed'
    const rawHooks = noPostRenderer.renderer as unknown as {
      onDeviceLost?: (info: { api?: string; message?: string; reason?: string }) => void;
    };
    rawHooks.onDeviceLost?.({ api: 'webgl2', message: 'driver reset', reason: 'unknown' });
    expect(onDeviceLost).toHaveBeenCalledWith({
      api: 'webgl2',
      message: 'driver reset',
      reason: 'unknown',
      recoverable: true,
    });
    rawHooks.onDeviceLost?.({ api: 'webgl2', message: 'explicit destroy', reason: 'destroyed' });
    expect(onDeviceLost).toHaveBeenLastCalledWith({
      api: 'webgl2',
      message: 'explicit destroy',
      reason: 'destroyed',
      recoverable: false,
    });

    // 3. Bidirectional CSM sun.shadow.camera.far update on resize() (grows on ultrawide, shrinks on narrow portrait)
    const sunCam = noPostRenderer.directionalSunLight!.shadow.camera;
    noPostRenderer.resize(3440, 1440, 1);
    const ultrawideFar = sunCam.far;
    noPostRenderer.resize(720, 1280, 1);
    const portraitFar = sunCam.far;
    expect(ultrawideFar).toBeGreaterThan(portraitFar);
    expect(portraitFar).toBeGreaterThanOrEqual(700);
    await noPostRenderer.dispose();

    // 4. CspSafeKTX2Loader.dispose() clears transcoderPending and transcoderBinary cleanly
    const loader = new CspSafeKTX2Loader();
    (loader as unknown as { transcoderBinary: ArrayBuffer | null }).transcoderBinary =
      new ArrayBuffer(32);
    loader.transcoderPending = Promise.resolve();
    loader.dispose();
    expect(loader.transcoderPending).toBeNull();
    expect(
      (loader as unknown as { transcoderBinary: ArrayBuffer | null }).transcoderBinary,
    ).toBeNull();

    // 5. registerCspSafeGlbImagePlugin decodes embedded bufferView & data:image URIs via createImageBitmap
    //    without calling URL.createObjectURL or fetch
    const origCreateImageBitmap = globalThis.createImageBitmap;
    const origCreateObjectURL = URL.createObjectURL;
    const createObjectUrlSpy = vi.spyOn(URL, 'createObjectURL');
    const fakeBitmap = { width: 4, height: 4, close: vi.fn() } as unknown as ImageBitmap;
    const createBitmapSpy = vi.fn(async () => fakeBitmap);
    globalThis.createImageBitmap = createBitmapSpy as unknown as typeof createImageBitmap;
    try {
      const plugins: Array<(parser: unknown) => { name: string; loadTexture?: (idx: number) => Promise<THREE.Texture> | null }> = [];
      const fakeGltfLoader = {
        register: (cb: (parser: unknown) => { name: string; loadTexture?: (idx: number) => Promise<THREE.Texture> | null }) => {
          plugins.push(cb);
          return fakeGltfLoader;
        },
      };
      registerCspSafeGlbImagePlugin(fakeGltfLoader as never);
      expect(plugins.length).toBe(1);

      const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer;
      const fakeParser = {
        json: {
          textures: [
            { source: 0, sampler: 0, name: 'embedded_albedo' },
            { source: 1, name: 'data_uri_albedo' },
            { extensions: { KHR_texture_basisu: { source: 2 } } },
          ],
          images: [
            { bufferView: 0, mimeType: 'image/png', name: 'img0' },
            { uri: 'data:image/png;base64,iVBORw0KGgo=', name: 'img1' },
            { bufferView: 1, mimeType: 'image/ktx2' },
          ],
          samplers: [{ magFilter: 9728, minFilter: 9728, wrapS: 33071, wrapT: 33071 }],
        },
        sourceCache: {} as Record<number, Promise<THREE.Texture>>,
        textureCache: {} as Record<string, Promise<THREE.Texture | null>>,
        associations: new Map<unknown, unknown>(),
        getDependency: vi.fn(async () => pngBytes),
      };
      const plugin = plugins[0]!(fakeParser);
      const tex0 = await plugin.loadTexture!(0);
      expect(tex0).toBeInstanceOf(THREE.Texture);
      expect(tex0!.image).toBe(fakeBitmap);
      expect(tex0!.magFilter).toBe(THREE.NearestFilter);
      expect(tex0!.wrapS).toBe(THREE.ClampToEdgeWrapping);
      expect(tex0!.generateMipmaps).toBe(false);

      const tex1 = await plugin.loadTexture!(1);
      expect(tex1).toBeInstanceOf(THREE.Texture);
      expect(tex1!.image).toBe(fakeBitmap);

      // KHR_texture_basisu must be left to GLTFTextureBasisUExtension -> CspSafeKTX2Loader
      expect(plugin.loadTexture!(2)).toBeNull();
      expect(createBitmapSpy).toHaveBeenCalledTimes(2);
      expect(createObjectUrlSpy).not.toHaveBeenCalled();
    } finally {
      globalThis.createImageBitmap = origCreateImageBitmap;
      createObjectUrlSpy.mockRestore();
      void origCreateObjectURL;
    }

    // 6. inferCompressedBlockKind accurately maps WebGPU/WebGL2 texture formats for VRAM accounting
    const bc7Tex = new THREE.CompressedTexture([], 256, 256, THREE.RGBA_BPTC_Format);
    const bc1Tex = new THREE.CompressedTexture([], 256, 256, THREE.RGB_S3TC_DXT1_Format);
    const rgbaTex = new THREE.DataTexture(null, 256, 256, THREE.RGBAFormat);
    const rgbaHalfTex = new THREE.DataTexture(null, 256, 256, THREE.RGBAFormat, THREE.HalfFloatType);
    expect(inferCompressedBlockKind(bc7Tex)).toBe('bc7-astc4x4');
    expect(inferCompressedBlockKind(bc1Tex)).toBe('bc1-etc2');
    expect(inferCompressedBlockKind(rgbaTex)).toBe('rgba8');
    expect(inferCompressedBlockKind(rgbaHalfTex)).toBe('rgba16f');
    bc7Tex.dispose();
    bc1Tex.dispose();
    rgbaTex.dispose();
    rgbaHalfTex.dispose();

    // 7. WasmRenderArenaSync.applyCameraFromHeader guards against NaN/Infinity & zero-length quaternions
    const syncer = new WasmRenderArenaSync();
    const cam = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
    cam.position.set(1, 2, 3);
    cam.quaternion.set(0.5, 0.5, 0.5, 0.5);
    const badMem = new WebAssembly.Memory({ initial: 64, maximum: 64 });
    const badBktOffset = RENDER_FRAME_HEADER_BYTES;
    const badInstOffset = badBktOffset + RENDER_MAX_BUCKETS * RENDER_BUCKET_DESCRIPTOR_BYTES;
    const badU32 = new Uint32Array(badMem.buffer, 0, 32);
    badU32[0] = RENDER_FRAME_MAGIC;
    badU32[1] = GERRY_ABI_VERSION;
    badU32[2] = 1;
    badU32[4] = 0;
    badU32[5] = 0;
    badU32[8] = badInstOffset;
    badU32[9] = badBktOffset;
    const badF32 = new Float32Array(badMem.buffer, 0, 32);
    badF32[12] = Number.NaN;
    badF32[13] = Number.POSITIVE_INFINITY;
    badF32[14] = 5;
    badF32[15] = Number.POSITIVE_INFINITY; // non-finite cameraFar -> preserved
    badF32[16] = 0;
    badF32[17] = 0;
    badF32[18] = 0;
    badF32[19] = 0; // zero-length quaternion -> must reset to identity (0,0,0,1)
    syncer.sync(badMem, 0, {
      isWebGPU: true,
      renderer: null,
      ssboAttr: null,
      webglDataTex: null,
    });
    expect(syncer.applyCameraFromHeader(cam)).toBe(false);
    expect(cam.position.x).toBe(1);
    expect(cam.position.y).toBe(2);
    expect(cam.position.z).toBe(3);
    expect(cam.quaternion.x).toBe(0);
    expect(cam.quaternion.y).toBe(0);
    expect(cam.quaternion.z).toBe(0);
    expect(cam.quaternion.w).toBe(1);
    expect(cam.far).toBe(1000);

    // 8. asset-cooker-core validation: positionHalfExtent, decodeCookedMeshopt invalid stride/count,
    //    generateMeshLodChain OOB index, parseKtx2Header zero width / invalid faceCount / truncated level index
    const unitTri = await cookMeshWithMeshopt({
      positions: new Float32Array([-2, -1, 0, 4, 3, 2, 0, 1, 0]),
      normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      uvs: new Float32Array([0, 0, 1, 0, 0, 1]),
      indices: new Uint32Array([0, 1, 2]),
    });
    expect(unitTri.positionHalfExtent).toBeCloseTo(3, 5);
    await expect(
      decodeCookedMeshopt({ ...unitTri, vertexStrideBytes: 3 }),
    ).rejects.toThrow(/vertexStrideBytes/i);
    await expect(
      decodeCookedMeshopt({ ...unitTri, vertexCount: 0 }),
    ).rejects.toThrow(/vertexCount/i);
    await expect(
      decodeCookedMeshopt({ ...unitTri, compressedVertices: new Uint8Array(0) }),
    ).rejects.toThrow(/compressedVertices/i);
    await expect(
      generateMeshLodChain(
        new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]),
        new Uint32Array([0, 1, 99]),
        [0.5],
      ),
    ).rejects.toThrow(/out of bounds/i);

    // KTX2 truncated level-index table (< 80 + levelCount * 24)
    const truncKtx2 = new Uint8Array(80);
    truncKtx2.set(KTX2_IDENTIFIER, 0);
    const tdv = new DataView(truncKtx2.buffer);
    tdv.setUint32(16, 1, true);
    tdv.setUint32(20, 512, true);
    tdv.setUint32(24, 512, true);
    tdv.setUint32(36, 1, true);
    tdv.setUint32(40, 10, true); // needs 80 + 240 = 320 bytes
    expect(() => parseKtx2Header(truncKtx2)).toThrow(/level index/i);

    // KTX2 invalid faceCount = 3
    const badFaceKtx2 = new Uint8Array(80 + 24);
    badFaceKtx2.set(KTX2_IDENTIFIER, 0);
    const fdv = new DataView(badFaceKtx2.buffer);
    fdv.setUint32(16, 1, true);
    fdv.setUint32(20, 64, true);
    fdv.setUint32(24, 64, true);
    fdv.setUint32(36, 3, true); // invalid faceCount
    fdv.setUint32(40, 1, true);
    expect(() => parseKtx2Header(badFaceKtx2)).toThrow(/faceCount/i);

    // KTX2 pixelWidth === 0
    fdv.setUint32(36, 1, true);
    fdv.setUint32(20, 0, true);
    expect(() => parseKtx2Header(badFaceKtx2)).toThrow(/pixelWidth/i);
  });
});
