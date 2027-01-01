import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import {
  GERRY_ABI_VERSION,
  RENDER_BUCKET_DESCRIPTOR_BYTES,
  RENDER_FRAME_HEADER_BYTES,
  RENDER_FRAME_MAGIC,
  RENDER_HEADER_BYTE_OFFSETS,
  RENDER_MAX_BUCKETS,
  RENDER_MAX_INSTANCES,
} from '@gerry-engine/abi';
import { EngineRenderer } from '../src/index';

function createHeadlessCanvas(width = 1280, height = 720): OffscreenCanvas {
  return {
    width,
    height,
    clientWidth: width,
    clientHeight: height,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getContext: vi.fn(() => null),
  } as unknown as OffscreenCanvas;
}

function makeRenderArenaMemory(cameraPos: readonly [number, number, number] = [0, 3, 12]): {
  mem: WebAssembly.Memory;
  headerPtr: number;
} {
  const mem = new WebAssembly.Memory({ initial: 64, maximum: 64 });
  const headerPtr = 0;
  const bucketPtr = RENDER_FRAME_HEADER_BYTES;
  const instPtr = bucketPtr + RENDER_MAX_BUCKETS * RENDER_BUCKET_DESCRIPTOR_BYTES;
  const dv = new DataView(mem.buffer);

  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.magic, RENDER_FRAME_MAGIC, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.frameEpoch, 1, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.simTick, 1, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.visibleInstanceCount, 0, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.activeBucketCount, 0, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.instanceByteOffset, instPtr, true);
  dv.setUint32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.bucketByteOffset, bucketPtr, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.interpAlpha, 0.5, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar, cameraPos[0], true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar + 4, cameraPos[1], true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar + 8, cameraPos[2], true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar + 12, 200, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat, 0, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat + 4, 0, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat + 8, 0, true);
  dv.setFloat32(headerPtr + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat + 12, 1, true);

  return { mem, headerPtr };
}

function makeRendererInternalsHarness(): {
  er: EngineRenderer;
  mockInternalRenderer: {
    backend: { hasFeature: () => boolean };
    info: { render: { drawCalls: number; calls: number; triangles: number } };
    render: ReturnType<typeof vi.fn>;
    onError: ((err: unknown) => void) | null;
  };
} {
  const er = new EngineRenderer({
    canvas: createHeadlessCanvas(),
    width: 1280,
    height: 720,
    enablePostProcessing: false,
    enableHud: false,
  });

  const mockInternalRenderer = {
    backend: { hasFeature: () => true },
    info: {
      render: {
        drawCalls: 42,
        calls: 999_999,
        triangles: 12_345,
      },
    },
    render: vi.fn(),
    onError: null as ((err: unknown) => void) | null,
  };

  const erAny = er as unknown as Record<string, unknown>;
  erAny.renderer = mockInternalRenderer;
  erAny.initialized = true;
  erAny.storageResources = {
    isWebGPU: true,
    ssboAttr: null,
    webglDataTex: null,
  };

  // Wire matching renderer error hook behavior from EngineRenderer.init()
  const onErrorCb = (err: unknown) => {
    const cur = (er as unknown as { shaderErrorCount: number }).shaderErrorCount;
    (er as unknown as { shaderErrorCount: number }).shaderErrorCount = cur + 1;
    void err;
  };
  mockInternalRenderer.onError = onErrorCb;

  return { er, mockInternalRenderer };
}

describe('v0.5.0 EngineRenderer diagnostics, camera pose override, AABB projection & overlay visibility', () => {
  it('captures per-frame info.render.drawCalls (never cumulative info.render.calls), triangles, staticWorldDrawCalls, lights/decals, and shaderErrors zero-GC', () => {
    const { er, mockInternalRenderer } = makeRendererInternalsHarness();
    const erAny = er as unknown as {
      staticWorld: { getTotalDrawCalls: () => number };
      clusteredLighting: {
        currentActiveLightCount: number;
        currentActiveDecalCount: number;
        prepareAndDispatch?: () => void;
        renderLocalShadowAtlas?: () => void;
      };
      streamer: { vramUsedBytes: number };
    };

    erAny.staticWorld = { getTotalDrawCalls: () => 14 };
    erAny.clusteredLighting = {
      currentActiveLightCount: 7,
      currentActiveDecalCount: 3,
      prepareAndDispatch: vi.fn(),
      renderLocalShadowAtlas: vi.fn(),
    };
    Object.defineProperty(erAny.streamer, 'vramUsedBytes', { value: 262_144, configurable: true });

    const { mem, headerPtr } = makeRenderArenaMemory();
    er.renderFromWasm(mem, headerPtr, { syncCamera: false });

    const diag = er.getRenderDiagnostics();
    expect(diag.drawCalls).toBe(42);
    expect(diag.drawCalls).not.toBe(999_999);
    expect(diag.triangles).toBe(12_345);
    expect(diag.staticWorldDrawCalls).toBe(14);
    expect(diag.activeLights).toBe(7);
    expect(diag.activeDecals).toBe(3);
    expect(diag.vramTexturesBytes).toBe(262_144);
    expect(diag.shaderErrors).toBe(0);

    // Simulate frame 2 with lower per-frame drawCalls while cumulative calls grows higher
    mockInternalRenderer.info.render.drawCalls = 19;
    mockInternalRenderer.info.render.triangles = 5_100;
    mockInternalRenderer.info.render.calls = 1_500_000;
    mockInternalRenderer.onError?.(new Error('WGSL pipeline error'));
    mockInternalRenderer.onError?.(new Error('Shader compile warning'));
    er.renderFromWasm(mem, headerPtr, { syncCamera: false });

    const reusedOut = {
      drawCalls: 0,
      triangles: 0,
      staticWorldDrawCalls: 0,
      activeLights: 0,
      activeDecals: 0,
      vramTexturesBytes: 0,
      shaderErrors: 0,
    };
    const sameRef = er.getRenderDiagnostics(reusedOut);
    expect(sameRef).toBe(reusedOut);
    expect(reusedOut).toEqual({
      drawCalls: 19,
      triangles: 5_100,
      staticWorldDrawCalls: 14,
      activeLights: 7,
      activeDecals: 3,
      vramTexturesBytes: 262_144,
      shaderErrors: 2,
    });
  });

  it('projects world AABBs cleanly with updated camera matrices, frustum cull, and finite bounds when corners lie behind camera', () => {
    const er = new EngineRenderer({
      canvas: createHeadlessCanvas(1280, 720),
      width: 1280,
      height: 720,
      enablePostProcessing: false,
      enableHud: false,
    });
    const cam = (er as unknown as { camera: THREE.PerspectiveCamera }).camera;
    cam.fov = 60;
    cam.aspect = 16 / 9;
    cam.near = 0.1;
    cam.far = 200;
    cam.position.set(0, 0, 10);
    cam.lookAt(0, 0, 0);

    // Box centered directly in front of camera
    const centered = er.projectWorldAabb([-1, -1, -1], [1, 1, 1]);
    expect(centered.inFrustum).toBe(true);
    expect(centered.ndcMin[0]).toBeLessThan(0);
    expect(centered.ndcMax[0]).toBeGreaterThan(0);
    expect(centered.ndcMin[1]).toBeLessThan(0);
    expect(centered.ndcMax[1]).toBeGreaterThan(0);

    // Box well off to the right side of the frustum
    const offscreen = er.projectWorldAabb([500, -1, -2], [510, 1, 2]);
    expect(offscreen.inFrustum).toBe(false);

    // Box behind the camera should not produce NaN/Infinity NDC coords
    const behind = er.projectWorldAabb([-1, -1, 20], [1, 1, 30]);
    expect(behind.inFrustum).toBe(false);
    for (const v of [...behind.ndcMin, ...behind.ndcMax]) {
      expect(Number.isFinite(v)).toBe(true);
    }

    // Moving camera without manually calling updateMatrixWorld() must still update projection cleanly
    er.setCameraPoseOverride([500, 0, 12], [505, 0, 0]);
    const nowVisible = er.projectWorldAabb([500, -1, -2], [510, 1, 2]);
    expect(nowVisible.inFrustum).toBe(true);
  });

  it('applies camera pose override across renderFromWasm() and releases control once cleared', () => {
    const { er } = makeRendererInternalsHarness();
    const { mem, headerPtr } = makeRenderArenaMemory([99, 88, 77]);
    const cam = (er as unknown as { camera: THREE.PerspectiveCamera }).camera;

    // 1. Target form [tx, ty, tz]
    er.setCameraPoseOverride([10, 4, 20], [10, 4, 0]);
    er.renderFromWasm(mem, headerPtr, { syncCamera: true });
    expect(cam.position.toArray()).toEqual([10, 4, 20]);

    // 2. Quaternion form [qx, qy, qz, qw] (non-unit input gets normalized safely)
    er.setCameraPoseOverride([1, 2, 3], [0, 2, 0, 2]);
    er.renderFromWasm(mem, headerPtr, { syncCamera: false });
    expect(cam.position.toArray()).toEqual([1, 2, 3]);
    expect(cam.quaternion.length()).toBeCloseTo(1, 5);
    expect(cam.quaternion.y).toBeCloseTo(Math.SQRT1_2, 5);
    expect(cam.quaternion.w).toBeCloseTo(Math.SQRT1_2, 5);

    // 3. Clearing lets Wasm camera sync resume without fighting gameplay
    er.clearCameraPoseOverride();
    er.renderFromWasm(mem, headerPtr, { syncCamera: true });
    expect(cam.position.toArray()).toEqual([99, 88, 77]);
  });

  it('toggles HUD and debug overlays cleanly via setHudVisible() and setOverlaysVisible() and restores suppressed debug layers', () => {
    const er = new EngineRenderer({
      canvas: createHeadlessCanvas(),
      width: 1280,
      height: 720,
      enablePostProcessing: false,
      enableHud: true,
    });
    const erAny = er as unknown as {
      hud: { enabled: boolean; syncEnabledUniform: () => void };
      collisionDebug: { isVisible: () => boolean; setVisible: (v: boolean) => void };
      navDebug: { isVisible: () => boolean; setVisible: (v: boolean) => void };
      debugDraw: { isVisible: () => boolean; setVisible: (v: boolean) => void };
    };

    const syncUniformSpy = vi.fn();
    erAny.hud = { enabled: true, syncEnabledUniform: syncUniformSpy };

    er.setCollisionDebug(true);
    er.setNavDebug(false);
    er.setDebugDraw(true, 0xff);
    expect(erAny.collisionDebug.isVisible()).toBe(true);
    expect(erAny.navDebug.isVisible()).toBe(false);
    expect(erAny.debugDraw.isVisible()).toBe(true);

    er.setHudVisible(false);
    expect(erAny.hud.enabled).toBe(false);
    expect(syncUniformSpy).toHaveBeenCalledTimes(1);

    // Suppress all overlays for multi-angle capture
    er.setOverlaysVisible({ hud: false, debug: false });
    expect(erAny.collisionDebug.isVisible()).toBe(false);
    expect(erAny.navDebug.isVisible()).toBe(false);
    expect(erAny.debugDraw.isVisible()).toBe(false);

    // Re-enabling debug restores only overlays that were previously visible
    er.setOverlaysVisible({ hud: true, debug: true });
    expect(erAny.hud.enabled).toBe(true);
    expect(erAny.collisionDebug.isVisible()).toBe(true);
    expect(erAny.navDebug.isVisible()).toBe(false);
    expect(erAny.debugDraw.isVisible()).toBe(true);
  });
});
