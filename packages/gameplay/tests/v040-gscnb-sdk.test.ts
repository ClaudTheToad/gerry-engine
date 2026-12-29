// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GERRY_ABI_VERSION, GcolStatus } from '@gerry-engine/abi';
import { SabSpscAudioTransport, type AudioCommandTransport } from '@gerry-engine/audio-host';
import * as rendererWebgpu from '@gerry-engine/renderer-webgpu';
import {
  EngineRuntimeCore,
  type EngineAudioUploadRequest,
  type EngineGameHostContext,
  type SimWasmExports,
} from '@gerry-engine/runtime';
import { LocalBufferInputTransport } from '@gerry-engine/platform-input';
import { buildSceneBundle } from '../../../tools/asset-cooker/bundle/scene-bundle.mjs';
import { createGame, defineGame, shapes, type GerrySceneV1, type VoiceId } from '../src/index';
import {
  fetchImageTexture,
  loadGltfAsset,
} from '../src/assets';
import { GameCommandRingEncoder, buildGcolBlobFromStaticBoxes } from '../src/commands';
import { createGameplayHost } from '../src/host';
import { GameplayScene, SceneBundleAssetResolver } from '../src/scene';

async function loadRealSimWasm(): Promise<SimWasmExports> {
  const bytes = readFileSync(
    resolve(import.meta.dirname, '../../abi/wasm/gerry_sim_simd128.wasm'),
  );
  const res = await WebAssembly.instantiate(bytes, {});
  return res.instance.exports as unknown as SimWasmExports;
}

function buildUncompressedRgba16fKtx2(width = 2, height = 2): Uint8Array {
  // Minimal KTX2 v2.0 header (80B) + 1 levelIndex (24B) + 44B DFD + uncompressed RGBA16F pixels
  const headerAndLevelBytes = 104;
  const dfdBytes = 44;
  const dataOffset = headerAndLevelBytes + dfdBytes;
  const payloadBytes = width * height * 8;
  const ktx2 = new Uint8Array(dataOffset + payloadBytes);
  ktx2.set(rendererWebgpu.KTX2_IDENTIFIER, 0);
  const dv = new DataView(ktx2.buffer);
  dv.setUint32(12, 97, true); // VK_FORMAT_R16G16B16A16_SFLOAT
  dv.setUint32(16, 2, true);
  dv.setUint32(20, width, true);
  dv.setUint32(24, height, true);
  dv.setUint32(28, 0, true);
  dv.setUint32(32, 0, true);
  dv.setUint32(36, 1, true);
  dv.setUint32(40, 1, true);
  dv.setUint32(44, 0, true); // Supercompression None
  dv.setUint32(48, headerAndLevelBytes, true);
  dv.setUint32(52, dfdBytes, true);
  dv.setBigUint64(80, BigInt(dataOffset), true);
  dv.setBigUint64(88, BigInt(payloadBytes), true);
  dv.setBigUint64(96, BigInt(payloadBytes), true);
  dv.setUint32(headerAndLevelBytes + 0, dfdBytes, true);
  dv.setUint16(headerAndLevelBytes + 8, 2, true);
  dv.setUint16(headerAndLevelBytes + 10, 40, true);
  dv.setUint8(headerAndLevelBytes + 12, 1);
  dv.setUint8(headerAndLevelBytes + 13, 1);
  dv.setUint8(headerAndLevelBytes + 14, 1);
  dv.setUint8(headerAndLevelBytes + 20, 8);
  return ktx2;
}

function makeFakeGltfMesh(name = 'Lid') {
  const coords = new Float32Array([-1, -1, -1, 1, 1, 1, 0, 1, 0]);
  const geo = {
    name: `${name}Geo`,
    index: { count: 3, getX: (i: number) => i },
    attributes: {
      position: {
        count: 3,
        getX: (i: number) => coords[i * 3]!,
        getY: (i: number) => coords[i * 3 + 1]!,
        getZ: (i: number) => coords[i * 3 + 2]!,
      },
    },
    getAttribute: (attr: string) =>
      attr === 'position' ? geo.attributes.position : undefined,
    clone: () => ({ ...geo }),
    translate: vi.fn(),
    scale: vi.fn(),
    computeBoundingBox: vi.fn(),
    computeBoundingSphere: vi.fn(),
    dispose: vi.fn(),
  };
  const meshNode: Record<string, unknown> = {
    isMesh: true,
    name,
    geometry: geo,
    material: { name: `${name}Mat`, roughness: 0.35, metalness: 0.7 },
    matrixWorld: { clone: () => ({ invert: () => ({ multiply: () => ({}) }) }) },
    updateMatrixWorld: vi.fn(),
  };
  meshNode.traverse = (fn: (o: unknown) => void) => fn(meshNode);
  return {
    scene: {
      updateMatrixWorld: vi.fn(),
      matrixWorld: { clone: () => ({ invert: () => ({ multiply: () => ({}) }) }) },
      getObjectByName: (n: string) => (n === name ? meshNode : null),
      traverse: (fn: (o: unknown) => void) => fn(meshNode),
    },
    animations: [],
  };
}

function makeMockRenderer() {
  const parseGltfSpy = vi.fn(async () => makeFakeGltfMesh('Lid'));
  const loadGltfSpy = vi.fn(async () => {
    throw new Error('Unexpected HTTP loadGltf for bundled asset');
  });
  const addStaticChunkSpy = vi.fn((_gltf: unknown, opts?: { chunkId?: string }) => ({
    chunkId: opts?.chunkId ?? 'chunk0',
    group: { name: opts?.chunkId ?? 'chunk0' },
    batches: [],
    materials: [{ name: 'WallMat', roughness: 0.8 }],
    drawCallCount: 1,
    maxTextureTapsPerFragment: 1,
    instanceCount: 2,
    dispose: vi.fn(),
  }));
  return {
    backend: 'webgpu' as const,
    scene: { add: vi.fn(), fog: null, environment: null },
    camera: { fov: 60, near: 0.1, far: 1000 },
    directionalSunLight: null,
    streamer: {
      vramUsedBytes: 0,
      isLoadersInitialized: true,
      parseGltf: parseGltfSpy,
      loadGltf: loadGltfSpy,
      trackMaterialSlots: vi.fn(() => 1),
    },
    staticArchitecture: { buildFromWasmBoxes: vi.fn() },
    collisionDebug: { buildFromWasmBoxes: vi.fn(), setVisible: vi.fn(), lineSegmentCount: 0 },
    navDebug: { setVisible: vi.fn(), setLayerConfig: vi.fn() },
    debugDraw: { setVisible: vi.fn(), setCategoryMask: vi.fn() },
    registerCohortMaterial: vi.fn(),
    registerCohortShadowPolicy: vi.fn(),
    registerCohortGeometry: vi.fn(),
    registerCohortMeshLods: vi.fn(),
    registerVatCohort: vi.fn(),
    registerHeroArchetype: vi.fn(),
    registerDecalAtlas: vi.fn(),
    setDynamicLights: vi.fn(),
    setProjectedDecals: vi.fn(),
    setEnvironmentTexture: vi.fn(),
    setFog: vi.fn(),
    setAmbientFill: vi.fn(),
    addStaticWorldChunk: addStaticChunkSpy,
    loadStaticWorldChunk: vi.fn(async () => {
      throw new Error('Unexpected HTTP loadStaticWorldChunk for bundled chunk');
    }),
    init: vi.fn(async () => 'webgpu' as const),
    dispose: vi.fn(async () => {}),
    resize: vi.fn(),
    renderFromWasm: vi.fn(() => ({
      frameIndex: 1,
      interpAlpha: 0,
      visibleInstanceCount: 0,
      activeBucketCount: 0,
      bufferRebound: false,
      uploadedBytes: 0,
      activeWebGL2Rows: 0,
      cameraPosition: [0, 0, 0] as [number, number, number],
      cameraFar: 1000,
      cameraQuat: [0, 0, 0, 1] as [number, number, number, number],
    })),
    parseGltfSpy,
    loadGltfSpy,
    addStaticChunkSpy,
  };
}

describe('@gerry-engine/gameplay v0.4.0 Wave 2 (.gscnb loader, Shadow Atlas, emitterVoice, init audio, inspector)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    delete (window as { __GERRY_INSPECTOR__?: unknown }).__GERRY_INSPECTOR__;
  });

  it('resolves .glb, .vat.json, .pos.ktx2/.nrm.ktx2, .png, .f16z, collision.gcol, and sounds from unpacked .gscnb with 0 extra HTTP fetches & 0 blob: URLs, plus emitterVoice() and Shadow Atlas lights', async () => {
    const sim = await loadRealSimWasm();
    const gcolBytes = buildGcolBlobFromStaticBoxes([
      { x: 0, y: -0.5, z: 0, hx: 20, hy: 0.5, hz: 20, absorption: 0.7 },
    ]);
    const ktx2Pos = buildUncompressedRgba16fKtx2(2, 3);
    const ktx2Nrm = buildUncompressedRgba16fKtx2(2, 3);
    const glbBytes = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 12, 0, 0, 0]);
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const f16zBytes = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x11, 0x22, 0x33, 0x44]);
    const soundBytes = new Uint8Array([0x47, 0x41, 0x42, 0x31, 0, 1, 2, 3]);
    const vatJson = {
      schema: 'gerry.vat/1',
      mesh: {
        file: 'grunt.glb',
        vertexCount: 3,
        bindBounds: [[-1, -1, -1], [1, 1, 1]],
      },
      textures: {
        position: { width: 2, height: 3, file: '../textures/grunt.pos.ktx2' },
        normal: { width: 2, height: 3, file: 'grunt.nrm.ktx2' },
      },
      clips: [{ id: 0, name: 'idle', firstFrame: 0, frameCount: 2, loop: true, fps: 30 }],
    };

    const sceneManifest: GerrySceneV1 = {
      schema: 'gerry.scene/1',
      dim: 3,
      collision: { gcolUrl: 'collision.gcol' },
      environment: { iblUrl: 'env/sky.f16z', envIntensity: 0.8 },
      staticChunks: [
        {
          id: 'arena',
          url: 'meshes/arena.glb',
          lodUrls: ['meshes/arena_lod1.glb'],
        },
      ],
      lights: [
        {
          type: 'spot',
          position: [0, 8, 0],
          direction: [0, -1, 0],
          color: '#ffd166',
          intensity: 18,
          radius: 16,
          angle: 0.6,
          penumbra: 0.2,
          castShadow: true,
          shadowResolution: 1024,
          shadowBias: -0.0003,
          shadowNormalBias: 0.015,
        },
      ],
      decals: {
        atlas: {
          albedoUrl: 'textures/decal_albedo.png',
          normalUrl: 'textures/decal_nrm.png',
        },
        items: [{ position: [0, 0, 0], halfExtents: [1, 1, 1], opacity: 0.9 }],
      },
      assets: {
        shapes: {
          barrel: {
            kind: 'box',
            dims: [0.5, 0.5, 0.5],
            mesh: 'props/crate.glb#Lid',
            material: { albedoMapUrl: 'textures/crate.png' },
          },
        },
        vatArchetypes: {
          grunt: {
            meshId: 12,
            meshUrl: 'vat/grunt.glb',
            vatJsonUrl: 'vat/grunt.vat.json',
            posKtx2Url: 'textures/grunt.pos.ktx2',
            nrmKtx2Url: 'vat/grunt.nrm.ktx2',
            albedoUrl: 'textures/grunt.png',
          },
        },
        heroArchetypes: {
          boss: { meshId: 13, url: 'meshes/boss.glb' },
        },
        sounds: {
          laser: 'audio/laser.gab',
        },
      },
      audio: {
        emitters: {
          hum: { sound: 'laser', bus: 'ambience', gain: 0.6, position: [1, 1, 1], loop: true },
          alarm: { sound: 'builtin:ping', bus: 'critical', loop: true },
        },
      },
      entities: [
        { id: 'siren', shape: 'barrel', position: [3, 1, 2], emitter: 'alarm' },
      ],
    };

    const gscnbBytes = buildSceneBundle({
      manifest: sceneManifest as unknown as Record<string, unknown>,
      entries: [
        { path: 'collision.gcol', role: 'collision', data: gcolBytes },
        { path: 'env/sky.f16z', role: 'environment', data: f16zBytes },
        { path: 'meshes/arena.glb', role: 'mesh', data: glbBytes },
        { path: 'meshes/arena_lod1.glb', role: 'mesh', data: glbBytes },
        { path: 'props/crate.glb', role: 'mesh', data: glbBytes },
        { path: 'meshes/boss.glb', role: 'mesh', data: glbBytes },
        { path: 'vat/grunt.glb', role: 'mesh', data: glbBytes },
        { path: 'vat/grunt.vat.json', role: 'vat-json', data: JSON.stringify(vatJson) },
        { path: 'textures/grunt.pos.ktx2', role: 'texture', data: ktx2Pos },
        { path: 'vat/grunt.nrm.ktx2', role: 'texture', data: ktx2Nrm },
        { path: 'textures/decal_albedo.png', role: 'texture', data: pngBytes },
        { path: 'textures/decal_nrm.png', role: 'texture', data: pngBytes },
        { path: 'textures/crate.png', role: 'texture', data: pngBytes },
        { path: 'textures/grunt.png', role: 'texture', data: pngBytes },
        { path: 'audio/laser.gab', role: 'audio', data: soundBytes },
      ],
    });

    const createObjectUrlSpy = vi.fn(() => 'blob:forbidden');
    (URL as unknown as { createObjectURL?: unknown }).createObjectURL = createObjectUrlSpy;
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async (blob: Blob) => ({
        width: 16,
        height: 16,
        size: blob.size,
        close: vi.fn(),
      })),
    );

    const fetchSpy = vi.fn(async (url: string) => {
      if (String(url).endsWith('level1.gscnb') || String(url).endsWith('level2.gscnb')) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => gscnbBytes.slice().buffer,
        } as unknown as Response;
      }
      if (String(url) === 'https://external.cdn.test/fallback.png') {
        return {
          ok: true,
          status: 200,
          blob: async () => new Blob([pngBytes], { type: 'image/png' }),
        } as unknown as Response;
      }
      throw new Error(`Unexpected extra fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchSpy);

    const renderer = makeMockRenderer();
    // Intercept loadVatKtx2DataTexture only for wrapped .f16z (which uses Zstd), letting real uncompressed KTX2 run!
    const origLoadVat = rendererWebgpu.loadVatKtx2DataTexture;
    let sawWrappedF16z = false;
    vi.spyOn(rendererWebgpu, 'loadVatKtx2DataTexture').mockImplementation(async (bytes) => {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (dv.getUint32(44, true) === 2) {
        sawWrappedF16z = true;
        return {
          isDataTexture: true,
          image: { width: 512, height: 256 },
          mapping: 0,
          minFilter: 0,
          magFilter: 0,
          colorSpace: '',
          needsUpdate: false,
          dispose: vi.fn(),
        } as never;
      }
      return origLoadVat(bytes);
    });

    const uploadedSounds: EngineAudioUploadRequest[] = [];
    let sceneFacade!: GameplayScene;
    let humVoice: VoiceId | undefined;
    let alarmVoice: VoiceId | undefined;
    let missingVoice: VoiceId | undefined;

    const game = defineGame(
      {
        shapes: { box: shapes.box(0.5, 0.5, 0.5) },
        world: { bodyCapacity: 64 },
      },
      (g) => {
        sceneFacade = g.scene as GameplayScene;
        g.behavior('check-emitters', {
          start() {
            humVoice = g.scene.emitterVoice('hum');
            alarmVoice = g.scene.emitterVoice('alarm');
            missingVoice = g.scene.emitterVoice('nonexistent');
          },
        });
      },
    );

    const host = createGameplayHost(game);
    const ctx: EngineGameHostContext = {
      sim,
      renderer: renderer as never,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
      sceneUrl: 'https://cdn.test/scenes/level1.gscnb',
      sceneData: sceneManifest,
      sceneGcolBytes: gcolBytes,
      sceneBundleEntries: Object.fromEntries(
        new SceneBundleAssetResolver(
          {
            'collision.gcol': gcolBytes,
            'env/sky.f16z': f16zBytes,
            'meshes/arena.glb': glbBytes,
            'meshes/arena_lod1.glb': glbBytes,
            'props/crate.glb': glbBytes,
            'meshes/boss.glb': glbBytes,
            'vat/grunt.glb': glbBytes,
            'vat/grunt.vat.json': new TextEncoder().encode(JSON.stringify(vatJson)),
            'textures/grunt.pos.ktx2': ktx2Pos,
            'vat/grunt.nrm.ktx2': ktx2Nrm,
            'textures/decal_albedo.png': pngBytes,
            'textures/decal_nrm.png': pngBytes,
            'textures/crate.png': pngBytes,
            'textures/grunt.png': pngBytes,
            'audio/laser.gab': soundBytes,
          },
          'https://cdn.test/scenes/level1.gscnb',
        )['entries'],
      ),
      uploadSounds: async (reqs) => {
        uploadedSounds.push(...reqs);
      },
    };

    await host.onBeforeInit?.(ctx);
    const ptr = sim.sim_scene_stage_alloc!(gcolBytes.byteLength);
    new Uint8Array(sim.memory.buffer, ptr, gcolBytes.byteLength).set(gcolBytes);
    expect(sim.sim_scene_commit!(gcolBytes.byteLength)).toBe(GcolStatus.Ok);
    sim.sim_init_configured!();

    await host.onInit?.(ctx);

    // 0 extra HTTP fetches during boot scene load & 0 blob: URLs
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(createObjectUrlSpy).not.toHaveBeenCalled();
    expect(sawWrappedF16z).toBe(true);
    expect(renderer.parseGltfSpy).toHaveBeenCalled();
    expect(renderer.addStaticChunkSpy).toHaveBeenCalledTimes(1);
    expect(renderer.registerVatCohort).toHaveBeenCalledTimes(1);
    expect(renderer.registerHeroArchetype).toHaveBeenCalledTimes(1);

    // Sound upload received exact in-memory .gab bytes from bundle
    expect(uploadedSounds).toHaveLength(1);
    expect(uploadedSounds[0]!.url).toBe('https://cdn.test/scenes/audio/laser.gab');
    expect(new Uint8Array(uploadedSounds[0]!.data as Uint8Array)).toEqual(soundBytes);

    // Shadow Atlas fields forwarded cleanly to EngineRenderer.setDynamicLights
    expect(renderer.setDynamicLights).toHaveBeenCalledWith([
      expect.objectContaining({
        type: 'spot',
        castShadow: true,
        shadowResolution: 1024,
        shadowBias: -0.0003,
        shadowNormalBias: 0.015,
      }),
    ]);

    // Emitter voices tracked for both standalone and entity-attached .gscene emitters
    expect(typeof humVoice).toBe('number');
    expect(typeof alarmVoice).toBe('number');
    expect(humVoice).not.toBe(alarmVoice);
    expect(missingVoice).toBeUndefined();

    // Dynamic g.scene.load('...gscnb') fetches level2.gscnb ONCE and resolves everything out of container
    await sceneFacade.load('https://cdn.test/scenes/level2.gscnb');
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledWith('https://cdn.test/scenes/level2.gscnb');
    expect(sceneFacade.emitterVoice('hum')).toBeDefined();

    // Fallback check: non-bundled external image & relative fallback fetch cleanly when not in bundle
    const resolver = sceneFacade.getBundleResolver()!;
    expect(resolver.has('https://external.cdn.test/fallback.png')).toBe(false);
    expect(resolver.has('../textures/grunt.pos.ktx2', 'vat/grunt.vat.json')).toBe(true);
    const fallbackTex = await fetchImageTexture('https://external.cdn.test/fallback.png', true, resolver);
    expect(fallbackTex).toBeDefined();
    fallbackTex.dispose();
    expect(fetchSpy).toHaveBeenCalledWith('https://external.cdn.test/fallback.png');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    void loadGltfAsset;

    host.dispose?.();
  });

  it('prevents Wave 3B duplicate init audio enqueue when flushInitCommands() runs during onInit() inside EngineRuntimeCore', async () => {
    const sim = await loadRealSimWasm();
    const renderer = makeMockRenderer();
    const enqueuedBatches: number[] = [];

    const transport: AudioCommandTransport = {
      mode: 'sab-spsc',
      sharedRingBuffer: null,
      enqueuePacketWords: vi.fn(() => true),
      enqueueBatchFromWasmMemory: vi.fn((_buf, _ptr, count) => {
        enqueuedBatches.push(count);
        return count;
      }),
      flush: vi.fn(),
      readTelemetry: vi.fn(),
    };

    const game = defineGame(
      {
        shapes: { crate: shapes.box(0.5, 0.5, 0.5) },
        world: { bodyCapacity: 64, builtinPlayer: false },
      },
      (g) => {
        g.world.addStaticBox({ x: 0, y: -1, z: 0, hx: 10, hy: 1, hz: 10 });
        g.behavior('init-audio', {
          start() {
            g.audio.play3d(g.audio.builtin.ping, 2, 1, 0, { loop: true });
            expect(g.world.flushInitCommands()).toBe(true);
          },
        });
      },
    );

    const core = new EngineRuntimeCore({
      canvas: {
        width: 320,
        height: 240,
        addEventListener: () => {},
        removeEventListener: () => {},
        getContext: () => null,
      } as unknown as OffscreenCanvas,
      width: 320,
      height: 240,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: transport,
      hostMode: 'main-fallback',
      forceWebGL: true,
      simWasmBytesOverride: readFileSync(
        resolve(import.meta.dirname, '../../abi/wasm/gerry_sim_simd128.wasm'),
      ),
      gameHost: createGameplayHost(game),
    });

    // Replace core.renderer methods with lightweight stubs
    vi.spyOn(core.renderer, 'init').mockResolvedValue('webgl2');
    vi.spyOn(core.renderer, 'resize').mockImplementation(() => {});
    vi.spyOn(core.renderer, 'warmupScenePipelinesAsync').mockResolvedValue(undefined);
    vi.spyOn(core.renderer, 'renderFromWasm').mockReturnValue({
      frameIndex: 1,
      interpAlpha: 0,
      visibleInstanceCount: 0,
      activeBucketCount: 0,
      bufferRebound: false,
      uploadedBytes: 0,
      activeWebGL2Rows: 0,
      cameraPosition: [0, 0, 0],
      cameraFar: 1000,
      cameraQuat: [0, 0, 0, 1],
    });
    vi.spyOn(core.renderer, 'dispose').mockResolvedValue(undefined);
    void renderer;
    void GameCommandRingEncoder;

    await core.init();

    // Total enqueued PlayVoice packets across init MUST equal 1 (not 2!)
    const totalInitEnqueued = enqueuedBatches.reduce((a, b) => a + b, 0);
    expect(totalInitEnqueued).toBe(1);
    expect(core.getMetricsSnapshot().emittedAudioPacketsTotal).toBe(1);

    await core.dispose();
  });

  it('forwards enableIndirectCulling, indirectCullingMinInstances, inspector, and g.rendering cleanly through createGame()', async () => {
    const sim = await loadRealSimWasm();
    vi.spyOn(WebAssembly, 'instantiate').mockImplementation((() =>
      Promise.resolve({ instance: { exports: sim } })) as never);

    vi.spyOn(EngineRuntimeCore.prototype, 'init').mockImplementation(async function (
      this: EngineRuntimeCore,
    ) {
      const opts = (this as unknown as {
        options: {
          enableIndirectCulling?: boolean;
          indirectCullingMinInstances?: number;
          gameHost?: { onBeforeInit?: (ctx: EngineGameHostContext) => Promise<void> | void };
        };
      }).options;
      expect(opts.enableIndirectCulling).toBe(false);
      expect(opts.indirectCullingMinInstances).toBe(48);
      (this as unknown as { simExports: SimWasmExports }).simExports = sim;
      await opts.gameHost?.onBeforeInit?.({
        sim,
        renderer: this.renderer,
        inputTransport: this.inputTransport,
        audioTransport: this.audioTransport,
        hostMode: 'main-fallback',
        abiVersion: GERRY_ABI_VERSION,
        features: new Map(),
        enableIndirectCulling: opts.enableIndirectCulling,
        indirectCullingMinInstances: opts.indirectCullingMinInstances,
      });
      return 'webgl2';
    });
    vi.spyOn(EngineRuntimeCore.prototype, 'startLoop').mockImplementation(() => {});
    vi.spyOn(EngineRuntimeCore.prototype, 'dispose').mockResolvedValue(undefined);

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    document.body.innerHTML = '<canvas id="cg-c"></canvas><div id="cg-u"></div>';
    const canvas = document.getElementById('cg-c') as HTMLCanvasElement;
    const uiMount = document.getElementById('cg-u') as HTMLElement;

    let sawRendering: unknown;
    let sawConfigKeys: string[] = [];

    try {
      const handle = await createGame({
        canvas,
        uiMount,
        wasmBaseUrl: 'https://cdn.test/wasm',
        enableIndirectCulling: false,
        indirectCullingMinInstances: 48,
        inspector: true,
        game: defineGame(
          { shapes: { crate: shapes.box(0.5, 0.5, 0.5) } },
          (g) => {
            sawRendering = g.rendering;
            sawConfigKeys = Object.keys(g.config).sort();
          },
        ),
      });

      expect(sawRendering).toEqual({
        enableIndirectCulling: false,
        indirectCullingMinInstances: 48,
      });
      // g.config keeps exact backward-compatible shape
      expect(sawConfigKeys).toEqual([
        'aiQuality',
        'dim',
        'hostMode',
        'mobilePreset',
        'quality',
        'seed',
        'tour',
      ]);
      expect(handle.inspector).toBeDefined();
      expect((window as { __GERRY_INSPECTOR__?: unknown }).__GERRY_INSPECTOR__).toBe(
        handle.inspector,
      );

      await handle.dispose();
      expect((window as { __GERRY_INSPECTOR__?: unknown }).__GERRY_INSPECTOR__).toBeUndefined();
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('resolves all .gscnb assets without sceneUrl under live HTTP location.href (preloaded bundle & g.scene.load(Uint8Array)) with 0 extra fetches', async () => {
    const sim = await loadRealSimWasm();
    const gcolBytes = buildGcolBlobFromStaticBoxes([
      { x: 0, y: -0.5, z: 0, hx: 12, hy: 0.5, hz: 12, absorption: 0.6 },
    ]);
    const ktx2Pos = buildUncompressedRgba16fKtx2(2, 3);
    const ktx2Nrm = buildUncompressedRgba16fKtx2(2, 3);
    const glbBytes = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 2, 0, 0, 0, 12, 0, 0, 0]);
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const f16zBytes = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 0x55, 0x66, 0x77, 0x88]);
    const soundBytes = new Uint8Array([0x47, 0x41, 0x42, 0x31, 9, 8, 7, 6]);
    const vatJson = {
      schema: 'gerry.vat/1',
      mesh: {
        file: 'grunt.glb',
        vertexCount: 3,
        bindBounds: [[-1, -1, -1], [1, 1, 1]],
      },
      textures: {
        position: { width: 2, height: 3, file: '../textures/grunt.pos.ktx2' },
        normal: { width: 2, height: 3, file: 'grunt.nrm.ktx2' },
      },
      clips: [{ id: 0, name: 'idle', firstFrame: 0, frameCount: 2, loop: true, fps: 30 }],
    };

    const sceneManifest: GerrySceneV1 = {
      schema: 'gerry.scene/1',
      dim: 3,
      collision: { gcolUrl: 'collision.gcol' },
      environment: { iblUrl: 'env/sky.f16z', envIntensity: 0.75 },
      staticChunks: [{ id: 'arena', url: 'meshes/arena.glb', lodUrls: ['meshes/arena_lod1.glb'] }],
      decals: {
        atlas: { albedoUrl: 'textures/decal_albedo.png', normalUrl: 'textures/decal_nrm.png' },
        items: [{ position: [0, 0, 0], halfExtents: [1, 1, 1], opacity: 0.8 }],
      },
      assets: {
        shapes: {
          crate: {
            kind: 'box',
            dims: [0.5, 0.5, 0.5],
            mesh: 'props/crate.glb#Lid',
            material: { albedoMapUrl: 'textures/crate.png' },
          },
        },
        vatArchetypes: {
          grunt: {
            meshId: 21,
            meshUrl: 'vat/grunt.glb',
            vatJsonUrl: 'vat/grunt.vat.json',
            posKtx2Url: 'textures/grunt.pos.ktx2',
            nrmKtx2Url: 'vat/grunt.nrm.ktx2',
            albedoUrl: 'textures/grunt.png',
          },
        },
        heroArchetypes: { boss: { meshId: 22, url: 'meshes/boss.glb' } },
        sounds: { zap: 'audio/zap.gab' },
      },
    };

    const gscnbBytes = buildSceneBundle({
      manifest: sceneManifest as unknown as Record<string, unknown>,
      entries: [
        { path: 'collision.gcol', role: 'collision', data: gcolBytes },
        { path: 'env/sky.f16z', role: 'environment', data: f16zBytes },
        { path: 'meshes/arena.glb', role: 'mesh', data: glbBytes },
        { path: 'meshes/arena_lod1.glb', role: 'mesh', data: glbBytes },
        { path: 'props/crate.glb', role: 'mesh', data: glbBytes },
        { path: 'meshes/boss.glb', role: 'mesh', data: glbBytes },
        { path: 'vat/grunt.glb', role: 'mesh', data: glbBytes },
        { path: 'vat/grunt.vat.json', role: 'vat-json', data: JSON.stringify(vatJson) },
        { path: 'textures/grunt.pos.ktx2', role: 'texture', data: ktx2Pos },
        { path: 'vat/grunt.nrm.ktx2', role: 'texture', data: ktx2Nrm },
        { path: 'textures/decal_albedo.png', role: 'texture', data: pngBytes },
        { path: 'textures/decal_nrm.png', role: 'texture', data: pngBytes },
        { path: 'textures/crate.png', role: 'texture', data: pngBytes },
        { path: 'textures/grunt.png', role: 'texture', data: pngBytes },
        { path: 'audio/zap.gab', role: 'audio', data: soundBytes },
      ],
    });

    const origPath = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    window.history.pushState({}, '', '/assets/worker.js');

    const createObjectUrlSpy = vi.fn(() => 'blob:forbidden');
    (URL as unknown as { createObjectURL?: unknown }).createObjectURL = createObjectUrlSpy;
    vi.stubGlobal(
      'createImageBitmap',
      vi.fn(async (blob: Blob) => ({ width: 8, height: 8, size: blob.size, close: vi.fn() })),
    );
    const fetchSpy = vi.fn(async (url: string) => {
      throw new Error(`Unexpected HTTP fetch when bundle present without sceneUrl: ${url}`);
    });
    vi.stubGlobal('fetch', fetchSpy);

    const origLoadVat = rendererWebgpu.loadVatKtx2DataTexture;
    let f16zCount = 0;
    vi.spyOn(rendererWebgpu, 'loadVatKtx2DataTexture').mockImplementation(async (bytes) => {
      const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      if (dv.getUint32(44, true) === 2) {
        f16zCount++;
        return {
          isDataTexture: true,
          image: { width: 512, height: 256 },
          mapping: 0,
          minFilter: 0,
          magFilter: 0,
          colorSpace: '',
          needsUpdate: false,
          dispose: vi.fn(),
        } as never;
      }
      return origLoadVat(bytes);
    });

    const renderer = makeMockRenderer();
    const uploadedSounds: EngineAudioUploadRequest[] = [];
    let sceneFacade!: GameplayScene;

    const game = defineGame(
      { shapes: { box: shapes.box(0.5, 0.5, 0.5) }, world: { bodyCapacity: 64 } },
      (g) => {
        sceneFacade = g.scene as GameplayScene;
      },
    );
    const host = createGameplayHost(game);

    const preloadedEntries: Record<string, Uint8Array> = {
      'collision.gcol': gcolBytes,
      'env/sky.f16z': f16zBytes,
      'meshes/arena.glb': glbBytes,
      'meshes/arena_lod1.glb': glbBytes,
      'props/crate.glb': glbBytes,
      'meshes/boss.glb': glbBytes,
      'vat/grunt.glb': glbBytes,
      'vat/grunt.vat.json': new TextEncoder().encode(JSON.stringify(vatJson)),
      'textures/grunt.pos.ktx2': ktx2Pos,
      'vat/grunt.nrm.ktx2': ktx2Nrm,
      'textures/decal_albedo.png': pngBytes,
      'textures/decal_nrm.png': pngBytes,
      'textures/crate.png': pngBytes,
      'textures/grunt.png': pngBytes,
      'audio/zap.gab': soundBytes,
    };

    const ctx: EngineGameHostContext = {
      sim,
      renderer: renderer as never,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
      sceneUrl: undefined,
      sceneData: sceneManifest,
      sceneGcolBytes: gcolBytes,
      sceneBundleEntries: preloadedEntries,
      uploadSounds: async (reqs) => {
        uploadedSounds.push(...reqs);
      },
    };

    try {
      await host.onBeforeInit?.(ctx);
      const ptr = sim.sim_scene_stage_alloc!(gcolBytes.byteLength);
      new Uint8Array(sim.memory.buffer, ptr, gcolBytes.byteLength).set(gcolBytes);
      expect(sim.sim_scene_commit!(gcolBytes.byteLength)).toBe(GcolStatus.Ok);
      sim.sim_init_configured!();
      await host.onInit?.(ctx);

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(createObjectUrlSpy).not.toHaveBeenCalled();
      expect(f16zCount).toBe(1);
      expect(renderer.addStaticChunkSpy).toHaveBeenCalledTimes(1);
      expect(renderer.registerVatCohort).toHaveBeenCalledTimes(1);
      expect(renderer.registerHeroArchetype).toHaveBeenCalledTimes(1);
      expect(uploadedSounds).toHaveLength(1);
      expect(new Uint8Array(uploadedSounds[0]!.data as Uint8Array)).toEqual(soundBytes);

      // Dynamic reload directly from raw Uint8Array .gscnb bytes without any sceneUrl
      await sceneFacade.load(gscnbBytes);
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(createObjectUrlSpy).not.toHaveBeenCalled();
      expect(f16zCount).toBe(2);
      expect(renderer.addStaticChunkSpy).toHaveBeenCalledTimes(2);
      expect(renderer.registerVatCohort).toHaveBeenCalledTimes(2);
      expect(renderer.registerHeroArchetype).toHaveBeenCalledTimes(2);
    } finally {
      window.history.pushState({}, '', origPath);
      host.dispose?.();
    }
  });

  it('re-commits collision and re-inits sim when swapping distinct .gscnb bundles sharing internal collision.gcol path', async () => {
    const sim = await loadRealSimWasm();
    const gcol1 = buildGcolBlobFromStaticBoxes([
      { x: 0, y: -0.5, z: 0, hx: 15, hy: 0.5, hz: 15, absorption: 0.5 },
    ]);
    const gcol2 = buildGcolBlobFromStaticBoxes([
      { x: 0, y: -0.5, z: 0, hx: 30, hy: 0.5, hz: 30, absorption: 0.4 },
      { x: 5, y: 1.0, z: 0, hx: 1, hy: 1, hz: 1, absorption: 0.8 },
    ]);

    const manifest1: GerrySceneV1 = {
      schema: 'gerry.scene/1',
      dim: 3,
      collision: { gcolUrl: 'collision.gcol' },
    };
    const manifest2: GerrySceneV1 = {
      schema: 'gerry.scene/1',
      dim: 3,
      collision: { gcolUrl: 'collision.gcol' },
    };

    const bundle1Bytes = buildSceneBundle({
      manifest: manifest1 as unknown as Record<string, unknown>,
      entries: [{ path: 'collision.gcol', role: 'collision', data: gcol1 }],
    });
    const bundle2Bytes = buildSceneBundle({
      manifest: manifest2 as unknown as Record<string, unknown>,
      entries: [{ path: 'collision.gcol', role: 'collision', data: gcol2 }],
    });

    const fetchSpy = vi.fn(async (url: string) => {
      if (String(url).endsWith('level1.gscnb')) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => bundle1Bytes.slice().buffer,
        } as unknown as Response;
      }
      if (String(url).endsWith('level2.gscnb')) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => bundle2Bytes.slice().buffer,
        } as unknown as Response;
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', fetchSpy);

    const commitSpy = vi.fn((byteLength: number) => sim.sim_scene_commit!(byteLength));
    const initConfiguredSpy = vi.fn(() => sim.sim_init_configured!());
    const simProxy: SimWasmExports = {
      ...sim,
      sim_scene_commit: commitSpy,
      sim_init_configured: initConfiguredSpy,
    };

    const renderer = makeMockRenderer();
    let sceneFacade!: GameplayScene;
    const game = defineGame(
      { shapes: { box: shapes.box(0.5, 0.5, 0.5) }, world: { bodyCapacity: 64 } },
      (g) => {
        sceneFacade = g.scene as GameplayScene;
      },
    );
    const host = createGameplayHost(game);
    const ctx: EngineGameHostContext = {
      sim: simProxy,
      renderer: renderer as never,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
      sceneUrl: 'https://cdn.test/scenes/level1.gscnb',
      sceneData: manifest1,
      sceneGcolBytes: gcol1,
      sceneBundleEntries: { 'collision.gcol': gcol1 },
    };

    try {
      await host.onBeforeInit?.(ctx);
      const ptr = simProxy.sim_scene_stage_alloc!(gcol1.byteLength);
      new Uint8Array(simProxy.memory.buffer, ptr, gcol1.byteLength).set(gcol1);
      expect(simProxy.sim_scene_commit!(gcol1.byteLength)).toBe(GcolStatus.Ok);
      simProxy.sim_init_configured!();
      await host.onInit?.(ctx);
      expect(simProxy.sim_static_collider_count!()).toBe(1);

      commitSpy.mockClear();
      initConfiguredSpy.mockClear();

      // Swap to level2.gscnb sharing 'collision.gcol' path with different payload
      await sceneFacade.load('https://cdn.test/scenes/level2.gscnb');
      expect(commitSpy).toHaveBeenCalledTimes(1);
      expect(initConfiguredSpy).toHaveBeenCalledTimes(1);
      expect(sim.sim_static_collider_count!()).toBe(2);

      // Swap via raw Uint8Array bundles sharing 'collision.gcol' path
      commitSpy.mockClear();
      initConfiguredSpy.mockClear();
      await sceneFacade.load(bundle1Bytes);
      expect(commitSpy).toHaveBeenCalledTimes(1);
      expect(initConfiguredSpy).toHaveBeenCalledTimes(1);
      expect(sim.sim_static_collider_count!()).toBe(1);
    } finally {
      host.dispose?.();
    }
  });
});
