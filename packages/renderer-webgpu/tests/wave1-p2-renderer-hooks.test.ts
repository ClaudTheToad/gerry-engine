import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import {
  AI_ABI_VERSION,
  AI_DEBUG_MAGIC,
  DEBUG_DRAW_BUFFER_BYTE_OFFSETS,
  DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS,
  DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS,
  DEBUG_DRAW_PRIMITIVE_BYTES,
  DEBUG_MASK_ALL,
  DebugPrimitiveKind,
  GERRY_ABI_VERSION,
  NAV_AT_GOAL,
  NAV_DIR_E,
  NAV_INFO_BYTE_OFFSETS,
  NAV_INFO_BYTES,
  NAV_INFO_MAGIC,
  NAV_UNREACHED,
  NAV_WALL,
  NavDebugLayer,
  RENDER_FRAME_MAGIC,
  RENDER_HEADER_BYTE_OFFSETS,
  RENDER_MAX_BUCKETS,
  RENDER_MAX_INSTANCES,
} from '@gerry-engine/abi';
import {
  AssetStreamer,
  EnginePostPipeline,
  EngineRenderer,
  NavDebugOverlay,
} from '../src/index';

function createHeadlessCanvas(): OffscreenCanvas {
  return {
    width: 1280,
    height: 720,
    addEventListener: () => {},
    removeEventListener: () => {},
    getContext: () => null,
  } as unknown as OffscreenCanvas;
}

describe('Wave 1 + P2 Renderer Hooks (AssetStreamer GLTF cache, dim=2 NavDebug, setGtaoEnabled)', () => {
  it('memoizes concurrent & sequential AssetStreamer.loadGltf and parseGltf without byteLength hash collisions and clears cache in dispose()', async () => {
    const streamer = new AssetStreamer({ maxTextureVramBytes: 64 * 1024 * 1024 });
    let loadCalls = 0;
    let parseCalls = 0;

    const fakeGltfA = { scene: new THREE.Group() };
    const fakeGltfB = { scene: new THREE.Group() };
    let resolvePendingUrl!: (v: unknown) => void;
    let firstPendingCall = true;

    (streamer as unknown as {
      gltfLoader: {
        loadAsync: (url: string) => Promise<unknown>;
        parseAsync: (data: ArrayBuffer | string, path: string) => Promise<unknown>;
      };
    }).gltfLoader = {
      loadAsync: (url: string) => {
        loadCalls += 1;
        if (url === 'models/pending.glb' && firstPendingCall) {
          firstPendingCall = false;
          return new Promise((r) => {
            resolvePendingUrl = r;
          });
        }
        return Promise.resolve({ scene: new THREE.Group() });
      },
      parseAsync: (data: ArrayBuffer | string) => {
        parseCalls += 1;
        const firstByte = data instanceof ArrayBuffer ? new Uint8Array(data)[0] : 0;
        return Promise.resolve(firstByte === 1 ? fakeGltfA : fakeGltfB);
      },
    };

    // Concurrent calls share the same promise; sequential call hits cache
    const p1 = streamer.loadGltf('models/pending.glb');
    const p2 = streamer.loadGltf('models/pending.glb');
    resolvePendingUrl(fakeGltfA);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(fakeGltfA);
    expect(r2).toBe(fakeGltfA);
    expect(loadCalls).toBe(1);
    expect(await streamer.loadGltf('models/pending.glb')).toBe(fakeGltfA);
    expect(loadCalls).toBe(1);

    // cache: false bypasses memoization
    await streamer.loadGltf('models/pending.glb', { cache: false });
    expect(loadCalls).toBe(2);

    // Distinct binary buffers with identical byteLength MUST NOT collide
    const bufA = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
    const bufB = new Uint8Array([2, 2, 3, 4, 5, 6, 7, 8]).buffer;
    const parsedA1 = await streamer.parseGltf(bufA, '');
    const parsedA2 = await streamer.parseGltf(bufA, '');
    const parsedB1 = await streamer.parseGltf(bufB, '');
    expect(parsedA1).toBe(fakeGltfA);
    expect(parsedA2).toBe(fakeGltfA);
    expect(parsedB1).toBe(fakeGltfB);
    expect(parseCalls).toBe(2);
    expect(streamer.cachedGltfCount).toBe(3);

    streamer.dispose();
    expect(streamer.cachedGltfCount).toBe(0);
  });

  it('orients NavDebugOverlay on XY plane at z=-0.08 when dim === 2 and wires options.dim in EngineRenderer', async () => {
    const nav2d = new NavDebugOverlay(undefined, 2);
    expect(nav2d.dim).toBe(2);
    expect(nav2d.yOffset).toBeCloseTo(-0.08, 5);

    const nrmAttr = nav2d.object3d.geometry.getAttribute('normal');
    // Unrotated PlaneGeometry faces +Z (0, 0, 1)
    expect(nrmAttr.getX(0)).toBeCloseTo(0, 5);
    expect(nrmAttr.getY(0)).toBeCloseTo(0, 5);
    expect(nrmAttr.getZ(0)).toBeCloseTo(1, 5);

    const mem = new WebAssembly.Memory({ initial: 1 });
    const dv = new DataView(mem.buffer);
    dv.setUint32(NAV_INFO_BYTE_OFFSETS.magic, NAV_INFO_MAGIC, true);
    dv.setUint32(NAV_INFO_BYTE_OFFSETS.version, GERRY_ABI_VERSION, true);
    dv.setFloat32(NAV_INFO_BYTE_OFFSETS.originX, 0, true);
    dv.setFloat32(NAV_INFO_BYTE_OFFSETS.originZ, -20, true);
    dv.setFloat32(NAV_INFO_BYTE_OFFSETS.cellM, 1, true);
    dv.setUint32(NAV_INFO_BYTE_OFFSETS.w, 32, true);
    dv.setUint32(NAV_INFO_BYTE_OFFSETS.h, 20, true);
    dv.setUint32(NAV_INFO_BYTE_OFFSETS.gridHashLo, 0x1234, true);
    const cells = new Uint8Array(mem.buffer, NAV_INFO_BYTES, 32 * 20);
    cells.fill(NAV_DIR_E);
    cells[0] = NAV_WALL;
    cells[1] = NAV_AT_GOAL;
    cells[2] = NAV_UNREACHED;

    nav2d.setVisible(true);
    nav2d.updateFromWasm(mem, 0, NAV_INFO_BYTES);
    expect(nav2d.object3d.scale.x).toBeCloseTo(32, 5);
    expect(nav2d.object3d.scale.y).toBeCloseTo(20, 5);
    expect(nav2d.object3d.scale.z).toBeCloseTo(1, 5);
    expect(nav2d.object3d.position.x).toBeCloseTo(16, 5);
    expect(nav2d.object3d.position.y).toBeCloseTo(-10, 5);
    expect(nav2d.object3d.position.z).toBeCloseTo(-0.08, 5);

    nav2d.setLayerConfig({ layer: NavDebugLayer.Overlay, yOffset: -0.15 });
    expect(nav2d.object3d.position.z).toBeCloseTo(-0.15, 5);
    nav2d.dispose();

    const renderer2d = new EngineRenderer({
      canvas: createHeadlessCanvas(),
      width: 640,
      height: 480,
      forceWebGL: true,
      dim: 2,
      enablePostProcessing: false,
      enableHud: false,
    });
    expect(renderer2d.navDebug.dim).toBe(2);
    expect(renderer2d.navDebug.yOffset).toBeCloseTo(-0.08, 5);

    const r2dAny = renderer2d.renderer as unknown as {
      init: () => Promise<void>;
      setPixelRatio: () => void;
      setSize: () => void;
      compileAsync: () => Promise<void>;
      render: () => void;
    };
    r2dAny.init = vi.fn().mockResolvedValue(undefined);
    r2dAny.setPixelRatio = vi.fn();
    r2dAny.setSize = vi.fn();
    r2dAny.compileAsync = vi.fn().mockResolvedValue(undefined);
    r2dAny.render = vi.fn();
    await renderer2d.init();

    // Verify EngineRenderer(dim: 2) forwards dim === 2 into DebugDrawOverlay.updateFromWasm during renderFromWasm
    const dbgMem = new WebAssembly.Memory({ initial: 60 });
    const dbgDv = new DataView(dbgMem.buffer);
    const instOff = 4096;
    const bktOff = instOff + RENDER_MAX_INSTANCES * 32;
    const dbgOff = bktOff + RENDER_MAX_BUCKETS * 16;
    dbgDv.setUint32(RENDER_HEADER_BYTE_OFFSETS.magicVersion, RENDER_FRAME_MAGIC, true);
    dbgDv.setUint32(RENDER_HEADER_BYTE_OFFSETS.magicVersion + 4, 1, true);
    dbgDv.setUint32(RENDER_HEADER_BYTE_OFFSETS.instanceBufByteOffset, instOff, true);
    dbgDv.setUint32(RENDER_HEADER_BYTE_OFFSETS.bucketBufByteOffset, bktOff, true);
    dbgDv.setFloat32(RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar + 12, 1000, true);
    dbgDv.setFloat32(RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat + 12, 1, true);

    dbgDv.setUint32(dbgOff + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.magic, AI_DEBUG_MAGIC, true);
    dbgDv.setUint32(dbgOff + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.version, AI_ABI_VERSION, true);
    dbgDv.setUint32(dbgOff + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.capacity, 4096, true);
    dbgDv.setUint32(dbgOff + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.count, 1, true);
    dbgDv.setUint32(dbgOff + DEBUG_DRAW_BUFFER_HEADER_BYTE_OFFSETS.categoryMask, DEBUG_MASK_ALL, true);
    const primOff = dbgOff + DEBUG_DRAW_BUFFER_BYTE_OFFSETS.prims;
    dbgDv.setUint8(primOff + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.kind, DebugPrimitiveKind.Circle);
    dbgDv.setUint16(primOff + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.category, 0, true);
    dbgDv.setUint32(primOff + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.colorRgba8, 0xffffffff, true);
    dbgDv.setFloat32(primOff + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p0, 3, true);
    dbgDv.setFloat32(primOff + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p0 + 4, 4, true);
    dbgDv.setFloat32(primOff + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p0 + 8, 0.5, true);
    dbgDv.setFloat32(primOff + DEBUG_DRAW_PRIMITIVE_BYTE_OFFSETS.p1, 2, true);

    const dbgSpy = vi.spyOn(renderer2d.debugDraw, 'updateFromWasm');
    renderer2d.setDebugDraw(true, DEBUG_MASK_ALL);
    renderer2d.renderFromWasm(dbgMem, 0, {
      syncCamera: false,
      debugDrawByteOffset: dbgOff,
      debugCategoryMask: DEBUG_MASK_ALL,
    });
    expect(dbgSpy).toHaveBeenCalledWith(dbgMem, dbgOff, DEBUG_MASK_ALL, 2);
    const dbgPos = renderer2d.debugDraw.object3d.geometry.getAttribute('position') as THREE.BufferAttribute;
    expect(dbgPos.getZ(0)).toBeCloseTo(0.5, 5);
    expect(dbgPos.getY(8)).toBeCloseTo(6, 4); // (4 + sin(pi/2) * 2) in XY plane!
    await renderer2d.dispose();
  });

  it('toggles GTAO dynamically on WebGPU EnginePostPipeline & EngineRenderer with clean disposal + warmup, no-ops cleanly on WebGL2 and noPost', async () => {
    const gpuEng = new EngineRenderer({
      canvas: createHeadlessCanvas(),
      width: 1280,
      height: 720,
      forceWebGL: false,
      quality: 'competitive-120hz',
      enablePostProcessing: true,
      enableHud: false,
    });
    const rAny = gpuEng.renderer as unknown as {
      init: () => Promise<void>;
      compileAsync: (s: THREE.Object3D, c: THREE.Camera) => Promise<void>;
      renderAsync: (s: THREE.Object3D, c: THREE.Camera) => Promise<void>;
    };
    rAny.init = vi.fn().mockResolvedValue(undefined);
    const compileSpy = vi.fn().mockResolvedValue(undefined);
    rAny.compileAsync = compileSpy;
    rAny.renderAsync = vi.fn().mockResolvedValue(undefined);

    await gpuEng.init();
    expect(compileSpy).toHaveBeenCalledTimes(1);
    compileSpy.mockClear();
    const pipeline = gpuEng.postProcessingPipeline!;
    expect(pipeline).toBeInstanceOf(EnginePostPipeline);
    expect(pipeline.isGtaoEnabled).toBe(true);
    const oldAo = pipeline.gtaoNode as unknown as { dispose: () => void };
    const oldAoDisposeSpy = vi.spyOn(oldAo, 'dispose');
    const oldBn = pipeline.blueNoiseLut!;
    const oldBnDisposeSpy = vi.spyOn(oldBn, 'dispose');

    await gpuEng.setGtaoEnabled(false);
    expect(pipeline.isGtaoEnabled).toBe(false);
    expect(pipeline.getGtaoVramBytes(1280, 720)).toBe(0);
    expect(oldAoDisposeSpy).toHaveBeenCalledTimes(1);
    expect(oldBnDisposeSpy).toHaveBeenCalled();
    expect(compileSpy).toHaveBeenCalledTimes(1);

    await gpuEng.setGtaoEnabled(true);
    expect(pipeline.isGtaoEnabled).toBe(true);
    expect(pipeline.getGtaoVramBytes(1280, 720)).toBeGreaterThan(0);
    expect(compileSpy).toHaveBeenCalledTimes(2);
    await gpuEng.dispose();

    // WebGL 2 safe no-op
    const glEng = new EngineRenderer({
      canvas: createHeadlessCanvas(),
      width: 1280,
      height: 720,
      forceWebGL: true,
      quality: 'competitive-120hz',
      enablePostProcessing: true,
      enableHud: false,
    });
    const glAny = glEng.renderer as unknown as {
      init: () => Promise<void>;
      compileAsync: () => Promise<void>;
    };
    glAny.init = vi.fn().mockResolvedValue(undefined);
    const glCompileSpy = vi.fn().mockResolvedValue(undefined);
    glAny.compileAsync = glCompileSpy;
    await glEng.init();
    expect(glEng.postProcessingPipeline!.isGtaoEnabled).toBe(false);
    await glEng.setGtaoEnabled(true);
    expect(glEng.postProcessingPipeline!.isGtaoEnabled).toBe(false);
    expect(glCompileSpy).toHaveBeenCalledTimes(1);
    await glEng.dispose();

    // noPost safe no-op
    const noPostEng = new EngineRenderer({
      canvas: createHeadlessCanvas(),
      width: 1280,
      height: 720,
      forceWebGL: false,
      enablePostProcessing: false,
    });
    expect(noPostEng.postProcessingPipeline).toBeNull();
    await expect(noPostEng.setGtaoEnabled(true)).resolves.toBeUndefined();
  });
});
