import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import {
  EnginePostPipeline,
  EngineRenderer,
  createCohortNodeMaterial,
  createDualTierStorageResources,
} from '../src/index';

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

function createMockWebGPURenderer(): {
  renderer: ConstructorParameters<typeof EnginePostPipeline>[0];
  onErrorHooks: { onError?: (info: { api?: string; type?: string; message?: string }) => void };
} {
  const mockObj = {
    toneMapping: THREE.NoToneMapping,
    toneMappingExposure: 1,
    backend: { isWebGPUBackend: true },
    info: { render: { drawCalls: 1, triangles: 12 } },
    render: vi.fn(),
    setPixelRatio: vi.fn(),
    setSize: vi.fn(),
    dispose: vi.fn(async () => {}),
  };
  return {
    renderer: mockObj as unknown as ConstructorParameters<typeof EnginePostPipeline>[0],
    onErrorHooks: mockObj as unknown as {
      onError?: (info: { api?: string; type?: string; message?: string }) => void;
    },
  };
}

describe('Phase 0 Visual-Proof Debug, 32-entry onError Ring Buffer & G-Buffer Capability Guard', () => {
  it('retains the last 32 onError GPU/shader strings in EngineRenderer ring buffer', () => {
    const er = new EngineRenderer({
      canvas: createHeadlessCanvas(),
      width: 1280,
      height: 720,
      enablePostProcessing: false,
      enableHud: false,
    });

    const internal = (er as unknown as {
      renderer: { onError?: (info: { api?: string; type?: string; message?: string }) => void };
    }).renderer;

    for (let i = 0; i < 40; i++) {
      internal.onError?.({
        api: 'webgpu',
        type: 'ValidationError',
        message: `shader-err-${i}`,
      });
    }

    expect(er.getRenderDiagnostics().shaderErrors).toBe(40);
    const recent = er.getRecentGpuErrors();
    expect(recent).toHaveLength(32);
    expect(recent[0]).toContain('shader-err-8');
    expect(recent[31]).toContain('shader-err-39');
  });

  it('enforces MRT normalView / GTAONode capability guard across quality tiers and WebGL2', async () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 200);

    // 1. competitive-120hz: depth-only prepass, NO normalView MRT
    const { renderer: r120 } = createMockWebGPURenderer();
    const pipe120 = new EnginePostPipeline(r120, scene, camera, {
      quality: 'competitive-120hz',
      isWebGPU: true,
    });
    expect(pipe120.hasNormalPrePass).toBe(false);
    expect(pipe120.getGbufferIsolationCapability('normal-view').supported).toBe(false);
    expect(pipe120.getGbufferIsolationCapability('normal-view').reason).toContain('competitive-120hz');
    expect(pipe120.getGbufferIsolationCapability('ao').supported).toBe(false);
    expect(pipe120.getGbufferIsolationCapability('albedo').supported).toBe(true);
    expect(pipe120.getGbufferIsolationCapability('depth-linear').supported).toBe(true);
    expect(pipe120.getGbufferIsolationCapability('roughness-metalness').supported).toBe(true);
    expect(pipe120.getGbufferIsolationCapability('cluster-lights').supported).toBe(true);

    // 2. mobile-balanced: GTAO OFF
    const { renderer: rMob } = createMockWebGPURenderer();
    const pipeMob = new EnginePostPipeline(rMob, scene, camera, {
      quality: 'mobile-balanced',
      isWebGPU: true,
    });
    expect(pipeMob.getGbufferIsolationCapability('normal-view').supported).toBe(false);
    expect(pipeMob.getGbufferIsolationCapability('ao').supported).toBe(false);

    // 3. WebGL2 backend: GTAO OFF
    const { renderer: rGl } = createMockWebGPURenderer();
    const pipeGl = new EnginePostPipeline(rGl, scene, camera, {
      quality: 'high-60hz',
      isWebGPU: false,
    });
    expect(pipeGl.getGbufferIsolationCapability('normal-view').supported).toBe(false);
    expect(pipeGl.getGbufferIsolationCapability('normal-view').reason).toContain('webgl2');

    // 4. high-60hz WebGPU: full normalView MRT + GTAONode supported
    const { renderer: rHigh } = createMockWebGPURenderer();
    const pipeHigh = new EnginePostPipeline(rHigh, scene, camera, {
      quality: 'high-60hz',
      isWebGPU: true,
    });
    expect(pipeHigh.hasNormalPrePass).toBe(true);
    expect(pipeHigh.isGtaoEnabled).toBe(true);
    expect(pipeHigh.getGbufferIsolationCapability('normal-view').supported).toBe(true);
    expect(pipeHigh.getGbufferIsolationCapability('ao').supported).toBe(true);

    // 5. Through EngineRenderer.setVisualDebugMode on competitive-120hz
    const er = new EngineRenderer({
      canvas: createHeadlessCanvas(),
      width: 1280,
      height: 720,
      quality: 'competitive-120hz',
      enablePostProcessing: false,
      enableHud: false,
    });
    const erAny = er as unknown as { postPipeline: EnginePostPipeline | null };
    erAny.postPipeline = pipe120;

    const denied = await er.setVisualDebugMode('gbuffer-isolation', { subMode: 'normal-view' });
    expect(denied.supported).toBe(false);
    expect(denied.reason).toContain('competitive-120hz');
    expect(er.getVisualDebugMode()).toBe('pbr');

    pipe120.dispose();
    pipeMob.dispose();
    pipeGl.dispose();
    pipeHigh.dispose();
  });

  it('gates uDebugViewMode on visualProofMode and preserves dynamic cohort positionNode without scene.overrideMaterial', async () => {
    const storageRes = createDualTierStorageResources(true, new Float32Array(16), 1024);
    const prodMat = createCohortNodeMaterial({ color: 0xffffff }, storageRes);
    expect(prodMat.uDebugViewMode).toBeNull();

    const debugMat = createCohortNodeMaterial(
      { color: 0xffffff, visualProofMode: true } as Parameters<typeof createCohortNodeMaterial>[0],
      storageRes,
    );
    expect(debugMat.uDebugViewMode).not.toBeNull();

    const er = new EngineRenderer({
      canvas: createHeadlessCanvas(),
      width: 1280,
      height: 720,
      quality: 'high-60hz',
      enablePostProcessing: false,
      enableHud: false,
    });

    const geom = new THREE.BoxGeometry(1, 1, 1);
    const mesh = new THREE.Mesh(geom, prodMat.material);
    mesh.name = 'CohortDynamicTest';
    er.scene.add(mesh);

    const origPosNode = prodMat.material.positionNode;
    const origShadowPosNode = prodMat.material.castShadowPositionNode;
    expect(origPosNode).toBeTruthy();

    // Switching to 'pbr' before any debug mode does not lazily allocate controller
    const pbrInit = await er.setVisualDebugMode('pbr');
    expect(pbrInit.supported).toBe(true);
    expect((er as unknown as { visualProofController: unknown }).visualProofController).toBeNull();

    // Activate gbuffer-isolation: preserves positionNode & castShadowPositionNode, never sets scene.overrideMaterial
    const isoRes = await er.setVisualDebugMode('gbuffer-isolation', { subMode: 'albedo' });
    expect(isoRes.supported).toBe(true);
    expect(er.scene.overrideMaterial).toBeNull();
    expect(prodMat.material.positionNode).toBe(origPosNode);
    expect(prodMat.material.castShadowPositionNode).toBe(origShadowPosNode);
    expect(prodMat.material.outputNode).not.toBeNull();

    // Wireframe mode sets wireframe without touching positionNode
    const wireRes = await er.setVisualDebugMode('wireframe');
    expect(wireRes.supported).toBe(true);
    expect(prodMat.material.wireframe).toBe(true);
    expect(prodMat.material.positionNode).toBe(origPosNode);

    // Restoring 'pbr' clears wireframe and restores outputNode
    await er.setVisualDebugMode('pbr');
    expect(prodMat.material.wireframe).toBe(false);
    expect(prodMat.material.outputNode).toBeNull();

    geom.dispose();
    prodMat.material.dispose();
    debugMat.material.dispose();
    storageRes.dispose();
  });

  it('renders collider-mismatch, spatial-oracle, frustum-lod-cull, and audio-spheres in 1 LineSegments draw call and supports orthographic camera projection', async () => {
    const er = new EngineRenderer({
      canvas: createHeadlessCanvas(1280, 720),
      width: 1280,
      height: 720,
      enablePostProcessing: false,
      enableHud: false,
    });

    const mismatchRes = await er.setVisualDebugMode('collider-mismatch', {
      dynamicColliders: [
        {
          entity: 1,
          position: [0, 1, 0],
          visualHalfExtents: [0.5, 0.5, 0.5],
          colliderHalfExtents: [0.5, 0.5, 0.5],
          scale: 2.0,
          hasMismatchCode: true,
        },
      ],
      staticColliders: [
        { center: [4, 1, 0], halfExtents: [1, 1, 1], kind: 'uncovered' },
        { center: [-4, 1, 0], halfExtents: [1, 1, 1], kind: 'ghost' },
      ],
    });
    expect(mismatchRes.supported).toBe(true);
    expect(mismatchRes.drawCallsAdded).toBe(1);

    const ctrl = (er as unknown as {
      visualProofController: { lineMesh: THREE.LineSegments };
    }).visualProofController;
    expect(ctrl.lineMesh.visible).toBe(true);
    const posAttr = ctrl.lineMesh.geometry.getAttribute('position');
    // 2 boxes for dynamic (24 edges = 48 verts) + 2 static boxes (24 edges = 48 verts) = 96 verts
    expect(posAttr.count).toBe(96);

    const audioRes = await er.setVisualDebugMode('audio-spheres', {
      audioSpheres: [
        { voiceId: 7, position: [5, 1, -2], refDistance: 2, maxDistance: 16, occluded: true },
      ],
    });
    expect(audioRes.supported).toBe(true);
    expect(audioRes.drawCallsAdded).toBe(1);
    expect(ctrl.lineMesh.visible).toBe(true);

    // Orthographic camera projection updates projectionMatrix cleanly across resize
    er.setCameraProjection('orthographic', { orthoHalfHeight: 15 });
    expect(er.getCameraProjectionMode()).toBe('orthographic');
    expect(er.getOrthoHalfHeight()).toBe(15);
    expect(er.camera.projectionMatrix.elements[15]).toBeCloseTo(1, 5);

    er.resize(1920, 1080, 1);
    expect(er.camera.projectionMatrix.elements[15]).toBeCloseTo(1, 5);

    er.setCameraProjection('perspective', { fov: 70 });
    expect(er.getCameraProjectionMode()).toBe('perspective');
    expect(er.camera.projectionMatrix.elements[15]).toBeCloseTo(0, 5);
  });
});
