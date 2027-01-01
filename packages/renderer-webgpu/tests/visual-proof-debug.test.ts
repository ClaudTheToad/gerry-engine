import * as THREE from 'three';
import {
  LightsNode,
  MeshStandardNodeMaterial,
  WGSLNodeBuilder,
  WebGPURenderer,
} from 'three/webgpu';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  EnginePostPipeline,
  EngineRenderer,
  createCohortNodeMaterial,
  createDualTierStorageResources,
} from '../src/index';

beforeAll(async () => {
  await EnginePostPipeline.preloadPassesAsync({
    smaa: true,
    godrays: true,
    ssr: true,
    ssilvb: true,
  });
});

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

    // 6. competitive-120hz with opt-in post.gi (SSILVB): normal pre-pass + gtaoSsilvbNode active ->
    // 'gi', 'ao', and 'normal-view' are all consistently supported
    const { renderer: r120Gi } = createMockWebGPURenderer();
    const pipe120Gi = new EnginePostPipeline(r120Gi, scene, camera, {
      quality: 'competitive-120hz',
      isWebGPU: true,
      enableGtao: true,
      enableGi: true,
    });
    expect(pipe120Gi.hasNormalPrePass).toBe(true);
    expect(pipe120Gi.isSsilvbEnabled).toBe(true);
    expect(pipe120Gi.getGbufferIsolationCapability('gi').supported).toBe(true);
    expect(pipe120Gi.getGbufferIsolationCapability('indirect-diffuse').supported).toBe(true);
    expect(pipe120Gi.getGbufferIsolationCapability('ao').supported).toBe(true);
    expect(pipe120Gi.getGbufferIsolationCapability('normal-view').supported).toBe(true);
    erAny.postPipeline = pipe120Gi;
    expect(
      (await er.setVisualDebugMode('gbuffer-isolation', { subMode: 'ao' })).supported,
    ).toBe(true);
    expect(
      (await er.setVisualDebugMode('gbuffer-isolation', { subMode: 'normal-view' })).supported,
    ).toBe(true);
    expect(
      (await er.setVisualDebugMode('gbuffer-isolation', { subMode: 'gi' })).supported,
    ).toBe(true);
    await er.setVisualDebugMode(null);

    // 7. competitive-120hz with SSR ON + GTAO ON (GI OFF): normal pre-pass + legacy aoNode active ->
    // 'ao' & 'normal-view' succeed while 'gi' is cleanly rejected; turning GTAO OFF keeps 'normal-view'
    // supported (packed normal pre-pass still active via SSR) while rejecting 'ao' and 'gi'
    const { renderer: r120Ssr } = createMockWebGPURenderer();
    const pipe120Ssr = new EnginePostPipeline(r120Ssr, scene, camera, {
      quality: 'competitive-120hz',
      isWebGPU: true,
      enableGtao: true,
      enableGi: false,
      enableSsr: true,
    });
    erAny.postPipeline = pipe120Ssr;
    expect(
      (await er.setVisualDebugMode('gbuffer-isolation', { subMode: 'ao' })).supported,
    ).toBe(true);
    expect(
      (await er.setVisualDebugMode('gbuffer-isolation', { subMode: 'normal-view' })).supported,
    ).toBe(true);
    expect(
      (await er.setVisualDebugMode('gbuffer-isolation', { subMode: 'gi' })).supported,
    ).toBe(false);
    await er.setVisualDebugMode(null);

    pipe120Ssr.setGtaoEnabled(false);
    expect(
      (await er.setVisualDebugMode('gbuffer-isolation', { subMode: 'normal-view' })).supported,
    ).toBe(true);
    expect(
      (await er.setVisualDebugMode('gbuffer-isolation', { subMode: 'ao' })).supported,
    ).toBe(false);
    expect(
      (await er.setVisualDebugMode('gbuffer-isolation', { subMode: 'gi' })).supported,
    ).toBe(false);
    await er.setVisualDebugMode(null);

    pipe120Ssr.dispose();
    pipe120Gi.dispose();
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

  it('gbuffer-isolation omits opaqueDepthTex and ssilvbTex bindings in opaquePrePass / shadow passes while sampling them in scenePass', async () => {
    const er = new EngineRenderer({
      canvas: createHeadlessCanvas(),
      width: 1280,
      height: 720,
      quality: 'high-60hz',
      enablePostProcessing: true,
      enableHud: false,
      buildDefaultStaticArena: false,
    });

    const mockR = new WebGPURenderer({
      canvas: createHeadlessCanvas(),
      forceWebGL: false,
      reversedDepthBuffer: true,
      outputBufferType: THREE.HalfFloatType,
    });
    const rAny = mockR as unknown as {
      _initialized: boolean;
      hasFeature: (name: string) => boolean;
      _bindings: unknown;
      backend: Record<string, unknown>;
    };
    rAny._initialized = true;
    rAny.hasFeature = () => true;
    rAny._bindings = { getSharedBindGroup: (bg: unknown) => bg };
    rAny.backend.hasFeature = () => true;
    rAny.backend.compatibilityMode = false;
    rAny.backend.utils = {
      getTextureSampleData: () => ({
        filterable: true,
        sampleType: 'float',
        primarySamples: 1,
      }),
    };
    if (!rAny.backend.get) {
      rAny.backend.get = () => ({});
    }

    const mat = new MeshStandardNodeMaterial({ color: 0xffffff });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), mat);
    const dirLight = new THREE.DirectionalLight(0xffffff, 1.0);
    er.scene.add(mesh, dirLight);

    const pipe = new EnginePostPipeline(mockR, er.scene, er.camera, {
      quality: 'high-60hz',
      isWebGPU: true,
      enableGtao: true,
      enableGi: true,
      enableSsr: true,
    });
    pipe.resize(1280, 720);
    (er as unknown as { postPipeline: EnginePostPipeline | null }).postPipeline = pipe;

    const res = await er.setVisualDebugMode('gbuffer-isolation', { subMode: 'gi' });
    expect(res.supported).toBe(true);

    const dbg = pipe.getDebugPassNodes();
    const prePass = dbg.opaquePrePassNode!;
    expect(prePass).not.toBeNull();
    const opaqueDepthNode = pipe.getOpaqueDepthTextureNode() as unknown as {
      value?: THREE.Texture;
    } | null;
    expect(opaqueDepthNode).not.toBeNull();

    const compilePassWgsl = (opts: {
      mrt: unknown;
      renderTarget: unknown;
      contextNode?: unknown;
      isShadowPassMaterial?: boolean;
    }) => {
      vi.restoreAllMocks();
      vi.spyOn(mockR, 'getMRT').mockReturnValue(opts.mrt as never);
      vi.spyOn(mockR, 'getRenderTarget').mockReturnValue(opts.renderTarget as never);

      const passMatAny = mat as unknown as { isShadowPassMaterial?: boolean };
      if (opts.isShadowPassMaterial) {
        passMatAny.isShadowPassMaterial = true;
      }
      try {
        const builder = new WGSLNodeBuilder(mesh, mockR as never) as unknown as {
          scene: THREE.Scene;
          material: THREE.Material;
          camera: THREE.Camera;
          lightsNode: LightsNode;
          fogNode: unknown;
          context: Record<string, unknown>;
          build: () => void;
          fragmentShader: string;
        };
        builder.scene = er.scene;
        builder.material = mat;
        builder.camera = er.camera;
        const lights = new LightsNode();
        lights.setLights([dirLight]);
        builder.lightsNode = lights;
        builder.fogNode = null;
        builder.context.material = mat;
        if (opts.contextNode && typeof opts.contextNode === 'object') {
          const flowCtx = (
            opts.contextNode as { getFlowContextData?: () => Record<string, unknown> }
          ).getFlowContextData?.();
          if (flowCtx) {
            Object.assign(builder.context, flowCtx);
          }
        }
        builder.build();
        return builder.fragmentShader;
      } finally {
        delete passMatAny.isShadowPassMaterial;
      }
    };

    // 1. EngineOpaquePrePassNode must NOT read opaqueDepthTex ("Pass / Depth") or ssilvbTex
    const prePassFrag = compilePassWgsl({
      mrt: prePass.getMRT(),
      renderTarget: prePass.renderTarget,
    });
    expect(prePassFrag).toContain('@location( 0 )');
    expect(prePassFrag).not.toContain('textureLoad');
    expect(prePassFrag).not.toContain('texture_depth');
    expect(prePassFrag).not.toMatch(/texture_2d\s*</);

    // 2. Depth-attachment match alone (even with null MRT) must also suppress sampling
    const depthSharedFrag = compilePassWgsl({
      mrt: null,
      renderTarget: {
        textures: [{ name: 'output' }],
        texture: { name: 'output' },
        depthTexture: opaqueDepthNode?.value ?? prePass.renderTarget.depthTexture,
      },
    });
    expect(depthSharedFrag).not.toContain('textureLoad');
    expect(depthSharedFrag).not.toContain('texture_depth');
    expect(depthSharedFrag).not.toMatch(/texture_2d\s*</);

    // 3. Shadow pass materials must also suppress SSILVB/depth sampling
    const shadowFrag = compilePassWgsl({
      mrt: null,
      renderTarget: {
        textures: [{ name: 'output' }],
        texture: { name: 'output' },
        depthTexture: new THREE.DepthTexture(256, 256),
      },
      isShadowPassMaterial: true,
    });
    expect(shadowFrag).not.toContain('textureLoad');
    expect(shadowFrag).not.toContain('texture_depth');
    expect(shadowFrag).not.toMatch(/texture_2d\s*</);

    // 4. scenePass must still evaluate SSILVB depth-aware upsample for 'gi' debug view
    const scenePassFrag = compilePassWgsl({
      mrt: null,
      renderTarget: dbg.scenePass.renderTarget,
      contextNode: dbg.scenePass.contextNode,
    });
    expect(scenePassFrag).toContain('textureLoad(');
    expect(scenePassFrag).toContain('texture_depth');
    const sampledTexCount = (scenePassFrag.match(/texture_(?:2d|depth_2d)/g) ?? []).length;
    expect(sampledTexCount).toBeLessThanOrEqual(16);

    vi.restoreAllMocks();
    pipe.dispose();
  });
});
