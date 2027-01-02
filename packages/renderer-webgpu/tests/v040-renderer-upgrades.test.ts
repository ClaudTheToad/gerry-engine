import * as THREE from 'three';
import { materialRoughness } from 'three/tsl';
import {
  GLSLNodeBuilder,
  IndirectStorageBufferAttribute,
  LightsNode,
  MeshStandardNodeMaterial,
  WGSLNodeBuilder,
  WebGPURenderer,
} from 'three/webgpu';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { describe, expect, it, vi } from 'vitest';
import {
  GERRY_ABI_VERSION,
  RENDER_BUCKET_DESCRIPTOR_BYTES,
  RENDER_FRAME_HEADER_BYTES,
  RENDER_FRAME_MAGIC,
  RENDER_INSTANCE_FLOATS,
  RENDER_MAX_BUCKETS,
  RENDER_MAX_INSTANCES,
} from '@gerry-engine/abi';
import {
  CLUSTER_MAX_SHADOWED_LIGHTS,
  CLUSTER_SHADOW_MATRIX_BUFFER_BYTES,
  CLUSTER_SHADOW_MATRIX_VEC4_STRIDE,
  CLUSTER_SHADOW_RECT_BUFFER_BYTES,
  CLUSTER_TOTAL_BUFFER_BYTES,
  ClusteredLightingSystem,
  CohortIndirectCuller,
  EnginePostPipeline,
  EngineRenderer,
  INDIRECT_DRAW_WORDS_PER_SLOT,
  SHADOW_ATLAS_SIZE,
  StaticArchitectureBuilder,
  allocateShadowAtlasRects,
  applyGeometricSpecularAA,
  createBranchlessAtmosphereFog,
  createCohortShell,
  createDefaultStressArenaSpecs,
  createDualTierStorageResources,
  cullBucketInstancesCpu,
  extractFrustumPlanes6,
  sphereIntersectsFrustum6Cpu,
  type DynamicLightDesc,
} from '../src/index.js';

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

function makeMockNodeBuilderRenderer(isWebGPU: boolean, reversedDepthBuffer = true) {
  const r = new WebGPURenderer({
    canvas: createHeadlessCanvas(),
    forceWebGL: !isWebGPU,
    reversedDepthBuffer,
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
      getTextureSampleData: () => ({ filterable: true, sampleType: 'float', primarySamples: 1 }),
    };
  }
  if (!realBackend.get) {
    realBackend.get = () => ({});
  }
  return r;
}

function makeWasmArena(
  instancePosScales: ReadonlyArray<readonly [number, number, number, number]>,
  buckets: ReadonlyArray<readonly [number, number, number, number]>,
): WebAssembly.Memory {
  const mem = new WebAssembly.Memory({ initial: 64, maximum: 64 });
  const hdrOff = 0;
  const bktOff = RENDER_FRAME_HEADER_BYTES;
  const instOff = bktOff + RENDER_MAX_BUCKETS * RENDER_BUCKET_DESCRIPTOR_BYTES;

  const hdrU32 = new Uint32Array(mem.buffer, hdrOff, 32);
  const hdrF32 = new Float32Array(mem.buffer, hdrOff, 32);
  hdrU32[0] = RENDER_FRAME_MAGIC;
  hdrU32[1] = GERRY_ABI_VERSION;
  hdrU32[2] = 1;
  hdrU32[3] = 1;
  hdrU32[4] = instancePosScales.length;
  hdrU32[5] = buckets.length;
  hdrU32[8] = instOff;
  hdrU32[9] = bktOff;
  hdrF32[11] = 0.5;
  hdrF32[12] = 0;
  hdrF32[13] = 2;
  hdrF32[14] = 10;
  hdrF32[15] = 600;
  hdrF32[16] = 0;
  hdrF32[17] = 0;
  hdrF32[18] = 0;
  hdrF32[19] = 1;

  const bktU32 = new Uint32Array(mem.buffer, bktOff, buckets.length * 4);
  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i]!;
    bktU32[i * 4] = i & 0xffff;
    bktU32[i * 4 + 1] = b[2] >>> 0;
    bktU32[i * 4 + 2] = b[3] >>> 0;
    bktU32[i * 4 + 3] = ((b[0] & 0xffff) << 16) | (b[1] & 0xffff);
  }

  const instF32 = new Float32Array(
    mem.buffer,
    instOff,
    Math.max(1, instancePosScales.length) * RENDER_INSTANCE_FLOATS,
  );
  for (let i = 0; i < instancePosScales.length; i++) {
    const p = instancePosScales[i]!;
    const base = i * RENDER_INSTANCE_FLOATS;
    instF32[base] = p[0];
    instF32[base + 1] = p[1];
    instF32[base + 2] = p[2];
    instF32[base + 3] = p[3];
    instF32[base + 4] = 0;
    instF32[base + 5] = 0;
    instF32[base + 6] = 0;
    instF32[base + 7] = 1;
  }

  return mem;
}

describe('Gerry Engine v0.4.0 Wave 1 Renderer Upgrades', () => {
  describe('Pillar 1 — Single-Loop Decals, WebGL 2 Cold-Boot GTAO Default & Pipeline Warmup', () => {
    it('compiles applyDecalsToNodeMaterial with strictly ONE decal loop in both WGSL and GLSL fragment shaders', () => {
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1200);
      const scene = new THREE.Scene();
      const geom = new THREE.BoxGeometry(1, 1, 1);

      for (const [BuilderCls, isWebGPU] of [
        [WGSLNodeBuilder, true],
        [GLSLNodeBuilder, false],
      ] as const) {
        const clustered = new ClusteredLightingSystem(isWebGPU, 'high-60hz');
        const mat = new MeshStandardNodeMaterial({
          color: 0xdbeafe,
          roughness: 0.6,
          metalness: 0.15,
        });
        clustered.applyDecalsToNodeMaterial(mat);
        const mesh = new THREE.Mesh(geom, mat);
        const mockR = makeMockNodeBuilderRenderer(isWebGPU);

        const builder = new BuilderCls(mesh, mockR as never) as unknown as {
          scene: THREE.Scene;
          material: THREE.Material;
          camera: THREE.Camera;
          lightsNode: LightsNode;
          context: Record<string, unknown>;
          build: () => void;
          fragmentShader: string;
        };
        builder.scene = scene;
        builder.material = mat;
        builder.camera = camera;
        builder.lightsNode = new LightsNode();
        builder.context.material = mat;

        expect(() => builder.build()).not.toThrow();
        const frag = builder.fragmentShader;

        // Struct with exact 3 accumulated outputs must exist in generated shader
        expect(frag).toContain('ClusteredDecalEval');
        expect(frag).toContain('albedoRgbAlpha');
        expect(frag).toContain('roughMetalWeight');
        expect(frag).toContain('worldGradXyz');

        // CRITICAL: Z-bin + tile decal loop must execute ONCE per fragment (NOT 3 duplicate loops!)
        const wordLoopInits = frag.match(/\bfor\s*\([^;]*\bwordIdx\b[^;]*=/g) ?? [];
        const bitLoopInits = frag.match(/\bfor\s*\([^;]*\bbit\b[^;]*=/g) ?? [];
        expect(wordLoopInits.length, `${BuilderCls.name} wordIdx loops=${wordLoopInits.length}`).toBe(1);
        expect(bitLoopInits.length, `${BuilderCls.name} bit loops=${bitLoopInits.length}`).toBe(1);

        mat.dispose();
        clustered.dispose();
      }

      // Also verify StaticArchitectureBuilder (pre-existing vec4 colorNode/normalNode/roughnessNode/metalnessNode)
      // compiles cleanly with single-loop decals on both WGSL and GLSL
      const archClustered = new ClusteredLightingSystem(true, 'competitive-120hz');
      const arch = new StaticArchitectureBuilder(archClustered);
      const batch = arch.build(createDefaultStressArenaSpecs());
      const archMat = arch.nodeMaterial!;
      const archBuilder = new WGSLNodeBuilder(batch, makeMockNodeBuilderRenderer(true) as never) as unknown as {
        scene: THREE.Scene;
        material: THREE.Material;
        camera: THREE.Camera;
        lightsNode: LightsNode;
        context: Record<string, unknown>;
        build: () => void;
        fragmentShader: string;
      };
      archBuilder.scene = scene;
      archBuilder.material = archMat;
      archBuilder.camera = camera;
      archBuilder.lightsNode = new LightsNode();
      archBuilder.context.material = archMat;
      expect(() => archBuilder.build()).not.toThrow();
      expect((archBuilder.fragmentShader.match(/\bfor\s*\([^;]*\bwordIdx\b[^;]*=/g) ?? []).length).toBe(1);
      expect((archBuilder.fragmentShader.match(/\bfor\s*\([^;]*\bbit\b[^;]*=/g) ?? []).length).toBe(1);

      arch.dispose();
      archClustered.dispose();

      // mobile-balanced skips normalNode and still emits strictly 1 decal loop
      const mobileClustered = new ClusteredLightingSystem(true, 'mobile-balanced');
      const mobMat = new MeshStandardNodeMaterial({ color: 0xffffff });
      mobileClustered.applyDecalsToNodeMaterial(mobMat);
      expect(mobMat.normalNode).toBeNull();
      const mobMesh = new THREE.Mesh(geom, mobMat);
      const mobBuilder = new WGSLNodeBuilder(mobMesh, makeMockNodeBuilderRenderer(true) as never) as unknown as {
        scene: THREE.Scene;
        material: THREE.Material;
        camera: THREE.Camera;
        lightsNode: LightsNode;
        context: Record<string, unknown>;
        build: () => void;
        fragmentShader: string;
      };
      mobBuilder.scene = scene;
      mobBuilder.material = mobMat;
      mobBuilder.camera = camera;
      mobBuilder.lightsNode = new LightsNode();
      mobBuilder.context.material = mobMat;
      mobBuilder.build();
      expect((mobBuilder.fragmentShader.match(/\bfor\s*\([^;]*\bwordIdx\b[^;]*=/g) ?? []).length).toBe(1);
      expect((mobBuilder.fragmentShader.match(/\bfor\s*\([^;]*\bbit\b[^;]*=/g) ?? []).length).toBe(1);
      mobMat.dispose();
      mobileClustered.dispose();

      geom.dispose();
    });

    it('disables GTAO by default on WebGL 2 while preserving WebGPU preset defaults and explicit opt-in', () => {
      const stubRenderer = {
        toneMapping: THREE.NoToneMapping,
        toneMappingExposure: 1,
        samples: 0,
        getOutputBufferType: () => THREE.HalfFloatType,
        getDrawingBufferSize: (v: THREE.Vector2) => v.set(1280, 720),
      } as unknown as ConstructorParameters<typeof EnginePostPipeline>[0];
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);

      // WebGL 2 defaults enableGtao = false on both competitive-120hz and high-60hz
      const gl120 = new EnginePostPipeline(stubRenderer, scene, camera, {
        quality: 'competitive-120hz',
        isWebGPU: false,
      });
      expect(gl120.isWebGPU).toBe(false);
      expect(gl120.isGtaoEnabled).toBe(false);
      expect(gl120.isBloomEnabled).toBe(true);
      expect(gl120.isFxaaEnabled).toBe(true);
      expect(gl120.getGtaoVramBytes(1280, 720)).toBe(0);
      gl120.dispose();

      const glHigh = new EnginePostPipeline(stubRenderer, scene, camera, {
        quality: 'high-60hz',
        isWebGPU: false,
      });
      expect(glHigh.isGtaoEnabled).toBe(false);
      glHigh.dispose();

      // Explicit enableGtao: true overrides WebGL 2 default
      const glOptIn = new EnginePostPipeline(stubRenderer, scene, camera, {
        quality: 'competitive-120hz',
        isWebGPU: false,
        enableGtao: true,
      });
      expect(glOptIn.isGtaoEnabled).toBe(true);
      expect(glOptIn.gtaoSamples).toBe(8);
      glOptIn.dispose();

      // WebGPU (and default back-compat isWebGPU=true) retains GTAO
      const gpu120 = new EnginePostPipeline(stubRenderer, scene, camera, {
        quality: 'competitive-120hz',
        isWebGPU: true,
      });
      expect(gpu120.isWebGPU).toBe(true);
      expect(gpu120.isGtaoEnabled).toBe(true);
      gpu120.dispose();

      const compatDefault = new EnginePostPipeline(stubRenderer, scene, camera, {
        quality: 'high-60hz',
      });
      expect(compatDefault.isWebGPU).toBe(true);
      expect(compatDefault.isGtaoEnabled).toBe(true);
      compatDefault.dispose();
    });

    it('passes isWebGPU to EnginePostPipeline and invokes compileAsync during WebGL 2 cold-boot warmup', async () => {
      // 1. WebGL 2 init() disables GTAO on EnginePostPipeline and awaits compileAsync
      const glEng = new EngineRenderer({
        canvas: createHeadlessCanvas(),
        width: 1280,
        height: 720,
        forceWebGL: true,
        quality: 'competitive-120hz',
        enablePostProcessing: true,
        enableHud: false,
        buildDefaultStaticArena: false,
      });
      vi.spyOn(glEng.renderer, 'init').mockResolvedValue(glEng.renderer);
      vi.spyOn(glEng.renderer, 'setPixelRatio').mockImplementation(() => {});
      vi.spyOn(glEng.renderer, 'setSize').mockImplementation(() => {});
      const compileSpy = vi
        .spyOn(glEng.renderer, 'compileAsync')
        .mockResolvedValue(undefined);

      const backend = await glEng.init();
      expect(backend).toBe('webgl2');
      expect(glEng.postProcessingPipeline!.isGtaoEnabled).toBe(false);
      expect(compileSpy).toHaveBeenCalledTimes(1);
      expect(compileSpy).toHaveBeenCalledWith(glEng.scene, glEng.camera);

      // Safe when mock renderer lacks compileAsync
      (glEng.renderer as unknown as { compileAsync?: unknown }).compileAsync = undefined;
      await expect(glEng.warmupScenePipelinesAsync()).resolves.toBeUndefined();
      await glEng.dispose();

      // 2. WebGPU init() enables GTAO and runs cold-boot compileAsync warmup (v0.6.5+)
      const gpuEng = new EngineRenderer({
        canvas: createHeadlessCanvas(),
        width: 1280,
        height: 720,
        forceWebGL: true,
        quality: 'competitive-120hz',
        enablePostProcessing: true,
        enableHud: false,
        buildDefaultStaticArena: false,
      });
      (gpuEng.renderer as unknown as { backend: Record<string, unknown> }).backend = {
        isWebGPUBackend: true,
        isWebGLBackend: false,
      };
      vi.spyOn(gpuEng.renderer, 'init').mockResolvedValue(gpuEng.renderer);
      vi.spyOn(gpuEng.renderer, 'setPixelRatio').mockImplementation(() => {});
      vi.spyOn(gpuEng.renderer, 'setSize').mockImplementation(() => {});
      const gpuCompileSpy = vi
        .spyOn(gpuEng.renderer, 'compileAsync')
        .mockResolvedValue(undefined);

      const gpuBackend = await gpuEng.init();
      expect(gpuBackend).toBe('webgpu');
      expect(gpuEng.postProcessingPipeline!.isGtaoEnabled).toBe(true);
      expect(gpuCompileSpy).toHaveBeenCalledTimes(1);

      await gpuEng.warmupScenePipelinesAsync(true);
      expect(gpuCompileSpy).toHaveBeenCalledTimes(2);
      await gpuEng.dispose();
    });
  });

  describe('Pillar 2 — Pooled 2048×2048 Local Spot Shadow Atlas', () => {
    it('packs mixed 256/512/1024 tiles without overlap and caps at 16 shadowed lights', () => {
      expect(allocateShadowAtlasRects([])).toEqual([]);

      // Mixed allocations
      const mixed = allocateShadowAtlasRects([
        { lightIndex: 0, resolution: 256 },
        { lightIndex: 1, resolution: 1024 },
        { lightIndex: 2, resolution: 512 },
        { lightIndex: 3, resolution: 256 },
        { lightIndex: 4, resolution: 512 },
        { lightIndex: 5, resolution: 1024 },
      ]);
      expect(mixed).toHaveLength(6);
      for (let i = 0; i < mixed.length; i++) {
        const a = mixed[i]!;
        expect(a.px % 256).toBe(0);
        expect(a.py % 256).toBe(0);
        expect(a.px + a.resolution).toBeLessThanOrEqual(SHADOW_ATLAS_SIZE);
        expect(a.py + a.resolution).toBeLessThanOrEqual(SHADOW_ATLAS_SIZE);
        expect(a.u0).toBeCloseTo(a.px / SHADOW_ATLAS_SIZE, 6);
        expect(a.v0).toBeCloseTo(a.py / SHADOW_ATLAS_SIZE, 6);
        expect(a.uvScale).toBeCloseTo(a.resolution / SHADOW_ATLAS_SIZE, 6);
        for (let j = i + 1; j < mixed.length; j++) {
          const b = mixed[j]!;
          const overlapX = a.px < b.px + b.resolution && b.px < a.px + a.resolution;
          const overlapY = a.py < b.py + b.resolution && b.py < a.py + a.resolution;
          expect(overlapX && overlapY).toBe(false);
        }
      }

      // 20 x 512 requests -> capped at 16 and fills full 4x4 2048x2048 grid without overlap
      const twenty = Array.from({ length: 20 }, (_, i) => ({
        lightIndex: i,
        resolution: 512 as const,
      }));
      const packed16 = allocateShadowAtlasRects(twenty);
      expect(packed16).toHaveLength(CLUSTER_MAX_SHADOWED_LIGHTS);
      const areaSum = packed16.reduce((acc, r) => acc + r.resolution * r.resolution, 0);
      expect(areaSum).toBe(SHADOW_ATLAS_SIZE * SHADOW_ATLAS_SIZE);

      // 5 x 1024 requests -> 4 quadrants fill 100% of atlas
      const fiveLarge = Array.from({ length: 5 }, (_, i) => ({
        lightIndex: i,
        resolution: 1024 as const,
      }));
      const packedLarge = allocateShadowAtlasRects(fiveLarge);
      expect(packedLarge).toHaveLength(4);
    });

    it('lazily allocates 2048x2048 depth RenderTarget (0 B when 0 shadowed lights) and renders spot tiles', () => {
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      camera.position.set(0, 2, 10);
      camera.lookAt(0, 0, -10);

      const sys = new ClusteredLightingSystem(true, 'high-60hz');
      expect(sys.shadowAtlasRenderTarget).toBeNull();
      expect(sys.getShadowAtlasVramBytes()).toBe(0);
      expect(sys.getVramBytes()).toBe(CLUSTER_TOTAL_BUFFER_BYTES);

      // Unshadowed point & spot lights leave atlas unallocated (0 B extra VRAM!)
      const unshadowed: DynamicLightDesc[] = [
        { type: 'point', position: [0, 2, -5], color: 0xffaa00, intensity: 4, radius: 10 },
        {
          type: 'spot',
          position: [2, 5, -6],
          color: 0xffffff,
          intensity: 6,
          radius: 15,
          direction: [0, -1, 0],
          angle: 0.6,
          castShadow: false,
        },
      ];
      sys.setDynamicLights(unshadowed);
      sys.prepareAndDispatch(camera, null, 1280, 720);
      expect(sys.shadowAtlasRenderTarget).toBeNull();
      expect(sys.getShadowAtlasVramBytes()).toBe(0);
      expect(sys.currentShadowedLightCount).toBe(0);
      // Spot light (sorted before point light by minZ=1.0 < 5.0) keeps w1.w === 1 (>= 0.5, shadowSlot1 === 0)
      expect(sys.lightBufferF32[0 * 12 + 7]).toBe(1);
      expect(sys.lightBufferF32[1 * 12 + 7]).toBe(0);

      const scene = new THREE.Scene();
      const caster = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshStandardMaterial(),
      );
      caster.castShadow = true;
      const nonCaster = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new THREE.MeshStandardMaterial(),
      );
      nonCaster.castShadow = false;
      scene.add(caster, nonCaster);

      const mockRender = vi.fn();
      const mockSetRenderTarget = vi.fn();
      const mockClearDepth = vi.fn();
      const mockRenderer = {
        reversedDepthBuffer: true,
        autoClear: true,
        autoClearColor: true,
        autoClearDepth: true,
        autoClearStencil: true,
        getRenderTarget: () => null,
        getActiveCubeFace: () => 0,
        getActiveMipmapLevel: () => 0,
        setRenderTarget: mockSetRenderTarget,
        clearDepth: mockClearDepth,
        render: mockRender,
        compute: vi.fn(),
      } as unknown as WebGPURenderer;

      expect(sys.renderLocalShadowAtlas(scene, mockRenderer)).toBe(0);
      expect(mockRender).not.toHaveBeenCalled();

      // Enable 2 shadowed spot lights (including vertical down direction [0, -1, 0]!)
      const shadowed: DynamicLightDesc[] = [
        {
          type: 'spot',
          position: [0, 6, -5],
          color: 0xffffff,
          intensity: 8,
          radius: 18,
          direction: [0, -1, 0],
          angle: 0.7,
          castShadow: true,
          shadowResolution: 1024,
          shadowBias: -0.0004,
          shadowNormalBias: 0.03,
        },
        {
          type: 'spot',
          position: [4, 4, -8],
          color: 0x60a5fa,
          intensity: 5,
          radius: 20,
          direction: [-0.5, -0.8, 0.2],
          angle: 0.5,
          castShadow: true,
          shadowResolution: 512,
        },
      ];
      sys.setDynamicLights(shadowed);
      sys.prepareAndDispatch(camera, mockRenderer, 1280, 720);

      expect(sys.currentShadowedLightCount).toBe(2);
      const rt = sys.shadowAtlasRenderTarget!;
      expect(rt).not.toBeNull();
      expect(rt.width).toBe(SHADOW_ATLAS_SIZE);
      expect(rt.height).toBe(SHADOW_ATLAS_SIZE);
      expect(rt.depthTexture).not.toBeNull();
      expect(rt.depthTexture!.compareFunction).toBeNull();
      expect(rt.depthTexture!.minFilter).toBe(THREE.NearestFilter);
      expect(sys.getShadowAtlasVramBytes()).toBe(
        SHADOW_ATLAS_SIZE * SHADOW_ATLAS_SIZE * 4 +
          CLUSTER_SHADOW_MATRIX_BUFFER_BYTES +
          CLUSTER_SHADOW_RECT_BUFFER_BYTES,
      );

      // Verify 1-based slot packing keeps w1.w >= 0.5 and decodes to slots 1 and 2
      const w0 = sys.lightBufferF32[0 * 12 + 7]!;
      const w1 = sys.lightBufferF32[1 * 12 + 7]!;
      expect(w0).toBeGreaterThanOrEqual(0.5);
      expect(w1).toBeGreaterThanOrEqual(0.5);
      expect((Math.round(w0) >>> 1) + (Math.round(w1) >>> 1)).toBe(3); // slots 1 + 2

      // Verify shadow matrices are finite (even for straight-down [0,-1,0] light!)
      for (let i = 0; i < 32; i++) {
        expect(Number.isFinite(sys.shadowMatrixBufferF32[i]!)).toBe(true);
      }

      // Render tiles into pooled atlas
      const rendered = sys.renderLocalShadowAtlas(scene, mockRenderer);
      expect(rendered).toBe(2);
      expect(mockClearDepth).toHaveBeenCalledTimes(1);
      expect(mockRender).toHaveBeenCalledTimes(2);
      // Restored state cleanly
      expect(mockRenderer.autoClear).toBe(true);
      expect(scene.overrideMaterial).toBeNull();
      expect(mockSetRenderTarget).toHaveBeenLastCalledWith(null, 0, 0);

      // Subsequent frame reuses same pooled RT instance without reallocating
      sys.prepareAndDispatch(camera, mockRenderer, 1280, 720);
      expect(sys.shadowAtlasRenderTarget).toBe(rt);

      caster.geometry.dispose();
      (caster.material as THREE.Material).dispose();
      nonCaster.geometry.dispose();
      (nonCaster.material as THREE.Material).dispose();
      sys.dispose();
    });

    it('compiles 4-tap PCF local spot shadow attenuation under both WGSLNodeBuilder and GLSLNodeBuilder', () => {
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const geom = new THREE.BoxGeometry(1, 1, 1);

      for (const [BuilderCls, isWebGPU, reversed] of [
        [WGSLNodeBuilder, true, true],
        [GLSLNodeBuilder, false, true],
        [GLSLNodeBuilder, false, false],
      ] as const) {
        const clustered = new ClusteredLightingSystem(
          isWebGPU,
          'high-60hz',
          0.1,
          120,
          reversed,
        );
        const lightScene = new THREE.Scene();
        lightScene.add(clustered.lightMarker);

        const lightsNode = new LightsNode().setLights([clustered.lightMarker]);
        const mat = new MeshStandardNodeMaterial({ color: 0xffffff, roughness: 0.5 });
        const mesh = new THREE.Mesh(geom, mat);
        const mockR = makeMockNodeBuilderRenderer(isWebGPU, reversed);

        const builder = new BuilderCls(mesh, mockR as never) as unknown as {
          scene: THREE.Scene;
          material: THREE.Material;
          camera: THREE.Camera;
          lightsNode: LightsNode;
          context: Record<string, unknown>;
          build: () => void;
          fragmentShader: string;
        };
        builder.scene = lightScene;
        builder.material = mat;
        builder.camera = camera;
        builder.lightsNode = lightsNode;
        builder.context.material = mat;

        expect(() => builder.build()).not.toThrow();
        const frag = builder.fragmentShader;

        // WGSL must NOT emit textureSampleCompare inside non-uniform branches; uses textureLoad on depth
        if (isWebGPU) {
          expect(frag).not.toContain('textureSampleCompare');
          expect(frag).toContain('textureLoad');
        } else {
          // GLSL ES 3.00 must NOT bind sampler2DShadow uniform (avoids invalid textureLod(sampler2DShadow)); uses sampler2D textureLod
          expect(frag).not.toMatch(/uniform\s+sampler2DShadow\b/);
          expect(frag).toContain('textureLod');
        }
        // 4-tap PCF scaling factor 0.25 present
        expect(frag).toContain('0.25');

        mat.dispose();
        clustered.dispose();
      }

      geom.dispose();
    });

    it('updates WebGL 2 shadowMatrixUboVec4s & shadowRectUboVec4s zero-alloc in-place with only 3 texSubImage2D uploads', () => {
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      camera.position.set(0, 2, 10);
      camera.lookAt(0, 0, -10);

      const glSys = new ClusteredLightingSystem(false, 'competitive-120hz');
      expect(glSys.shadowMatrixDataTex).toBeNull();
      expect(glSys.shadowRectDataTex).toBeNull();
      expect(glSys.shadowMatrixUboVec4s).toHaveLength(
        CLUSTER_MAX_SHADOWED_LIGHTS * CLUSTER_SHADOW_MATRIX_VEC4_STRIDE,
      );
      expect(glSys.shadowRectUboVec4s).toHaveLength(CLUSTER_MAX_SHADOWED_LIGHTS);

      const matVecRef0 = glSys.shadowMatrixUboVec4s![0]!;
      const matVecRef1 = glSys.shadowMatrixUboVec4s![1]!;
      const matVecRef2 = glSys.shadowMatrixUboVec4s![2]!;
      const matVecRef3 = glSys.shadowMatrixUboVec4s![3]!;
      const rectVecRef0 = glSys.shadowRectUboVec4s![0]!;

      const texSubImageSpy = vi.fn();
      const glMock = {
        reversedDepthBuffer: true,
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
            texSubImage2D: texSubImageSpy,
          },
          get: () => ({ textureGPU: {} }),
        },
      } as unknown as WebGPURenderer;

      glSys.setDynamicLights([
        {
          type: 'spot',
          position: [0, 4, -5],
          color: 0xffffff,
          intensity: 5,
          radius: 15,
          direction: [0, -1, 0],
          castShadow: true,
          shadowResolution: 512,
          shadowBias: -0.0004,
        },
      ]);
      glSys.setProjectedDecals([
        { position: [0, 0, -6], halfExtents: [1, 1, 1], tint: 0xff0000, opacity: 0.8 },
      ]);
      glSys.prepareAndDispatch(camera, glMock, 1280, 720);

      // Only 3 DataTexture uploads (lights, decals, tiles); shadow matrices & rects live in UBOs
      expect(texSubImageSpy).toHaveBeenCalledTimes(3);
      expect((glMock as unknown as { compute: ReturnType<typeof vi.fn> }).compute).not.toHaveBeenCalled();

      // Exact in-place match against backing F32 buffers (slot 0)
      const f32Mat = glSys.shadowMatrixBufferF32;
      const matVecRefs = [matVecRef0, matVecRef1, matVecRef2, matVecRef3];
      for (let col = 0; col < 4; col++) {
        const vec = glSys.shadowMatrixUboVec4s![col]!;
        expect(vec).toBe(matVecRefs[col]);
        expect(vec.x).toBeCloseTo(f32Mat[col * 4]!, 6);
        expect(vec.y).toBeCloseTo(f32Mat[col * 4 + 1]!, 6);
        expect(vec.z).toBeCloseTo(f32Mat[col * 4 + 2]!, 6);
        expect(vec.w).toBeCloseTo(f32Mat[col * 4 + 3]!, 6);
      }

      expect(glSys.shadowRectUboVec4s![0]).toBe(rectVecRef0);
      expect(rectVecRef0.x).toBeCloseTo(glSys.shadowRectBufferF32[0]!, 6);
      expect(rectVecRef0.y).toBeCloseTo(glSys.shadowRectBufferF32[1]!, 6);
      expect(rectVecRef0.z).toBeCloseTo(glSys.shadowRectBufferF32[2]!, 6);
      expect(rectVecRef0.w).toBeCloseTo(glSys.shadowRectBufferF32[3]!, 6);

      // Frame 2 mutates the exact same Vector4 instances in-place (zero allocations)
      const prevM30 = matVecRef3.x;
      glSys.setDynamicLights([
        {
          type: 'spot',
          position: [3, 6, -9],
          color: 0xffffff,
          intensity: 5,
          radius: 15,
          direction: [0, -1, 0],
          castShadow: true,
          shadowResolution: 1024,
          shadowBias: -0.0008,
        },
      ]);
      glSys.prepareAndDispatch(camera, glMock, 1280, 720);
      expect(texSubImageSpy).toHaveBeenCalledTimes(6);
      expect(glSys.shadowMatrixUboVec4s![0]).toBe(matVecRef0);
      expect(glSys.shadowRectUboVec4s![0]).toBe(rectVecRef0);
      expect(matVecRef3.x).not.toBe(prevM30);
      expect(rectVecRef0.w).toBeCloseTo(-0.0008, 6);
      glSys.dispose();
    });

    it('keeps WebGL 2 PBR + Clustered + 2-cascade CSM + decals <= 14 active fragment samplers (< 16 with emissiveMap) using shadow UBOs', () => {
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1200);
      const geom = new THREE.BoxGeometry(1, 1, 1);

      const makeTex = (srgb: boolean): THREE.DataTexture => {
        const t = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
        t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        t.needsUpdate = true;
        return t;
      };

      const countActiveFragmentSamplers = (frag: string): string[] => {
        const decls =
          frag.match(/uniform\s+(?:highp\s+|mediump\s+|lowp\s+)?[ui]?sampler\w+\s+\w+\s*;/g) ?? [];
        return decls.filter((decl) => {
          const name = decl.replace(/;\s*$/, '').split(/\s+/).pop()!;
          const refs = frag.match(new RegExp(`\\b${name}\\b`, 'g')) ?? [];
          return refs.length > 1;
        });
      };

      const compilePbrShader = (withEmissive: boolean, withV060 = false): string => {
        const clustered = new ClusteredLightingSystem(false, 'competitive-120hz', 0.1, 120, true);
        const scene = new THREE.Scene();
        scene.add(clustered.lightMarker);

        const fogHandle = withV060
          ? createBranchlessAtmosphereFog({
              mode: 'height',
              color: '#0d1926',
              inscatterColor: '#f59e0b',
              density: 0.015,
              baseHeight: 0,
              heightFalloff: 0.12,
              inscatterPower: 6,
              maxOpacity: 0.9,
            })
          : null;
        if (fogHandle) {
          scene.fogNode = fogHandle.node;
        }

        const sun = new THREE.DirectionalLight(0xfff7ed, 2.8);
        sun.position.set(45, 78, 43);
        sun.castShadow = true;
        sun.shadow.mapSize.set(2048, 2048);
        sun.shadow.camera.far = 700;
        const csm = new CSMShadowNode(sun, {
          cascades: 2,
          maxFar: 180,
          mode: 'practical',
          lightMargin: 200,
        });
        csm.fade = true;
        sun.shadow.shadowNode = csm;
        scene.add(sun, sun.target);

        const map = makeTex(true);
        const roughnessMap = makeTex(false);
        const metalnessMap = makeTex(false);
        const normalMap = makeTex(false);
        const emissiveMap = withEmissive ? makeTex(true) : null;

        const mat = new MeshStandardNodeMaterial({
          color: 0xffffff,
          roughness: 0.6,
          metalness: 0.2,
          emissive: withEmissive ? 0xffffff : 0x000000,
        });
        mat.map = map;
        mat.roughnessMap = roughnessMap;
        mat.metalnessMap = metalnessMap;
        mat.normalMap = normalMap;
        if (emissiveMap) {
          mat.emissiveMap = emissiveMap;
        }
        clustered.applyDecalsToNodeMaterial(mat);
        if (withV060) {
          mat.roughnessNode = applyGeometricSpecularAA(materialRoughness);
        }

        const mesh = new THREE.Mesh(geom, mat);
        mesh.receiveShadow = true;

        const mockR = makeMockNodeBuilderRenderer(false, true) as unknown as {
          shadowMap: { enabled: boolean };
          backend: { hasCompatibility: () => boolean };
        };
        mockR.shadowMap.enabled = true;
        mockR.backend.hasCompatibility = () => true;

        const builder = new GLSLNodeBuilder(mesh, mockR as never) as unknown as {
          scene: THREE.Scene;
          material: THREE.Material;
          camera: THREE.Camera;
          lightsNode: LightsNode;
          fogNode: unknown;
          context: Record<string, unknown>;
          build: () => void;
          fragmentShader: string;
        };
        builder.scene = scene;
        builder.material = mat;
        builder.camera = camera;
        builder.lightsNode = new LightsNode().setLights([clustered.lightMarker, sun]);
        builder.fogNode = scene.fogNode ?? null;
        builder.context.material = mat;

        expect(() => builder.build()).not.toThrow();
        const frag = builder.fragmentShader;

        // Shadow matrices (vec4[64]) and shadow rects (vec4[16]) are emitted in UBO blocks, not DataTextures
        expect(frag).toMatch(/vec4\s+\w+\s*\[\s*64\s*\]\s*;/);
        expect(frag).toMatch(/vec4\s+\w+\s*\[\s*16\s*\]\s*;/);
        expect(frag).toMatch(/uvec4\s+\w+\s*\[\s*128\s*\]\s*;/);
        expect(frag).toMatch(/vec4\s+\w+\s*\[\s*4\s*\]\s*;/);

        csm.dispose();
        fogHandle?.dispose();
        mat.dispose();
        map.dispose();
        roughnessMap.dispose();
        metalnessMap.dispose();
        normalMap.dispose();
        emissiveMap?.dispose();
        clustered.dispose();
        return frag;
      };

      const baseFrag = compilePbrShader(false);
      const baseActiveSamplers = countActiveFragmentSamplers(baseFrag);
      expect(baseActiveSamplers.length).toBeLessThanOrEqual(14);
      expect(baseFrag.match(/\bsampler2DShadow\b/g)?.length ?? 0).toBeGreaterThanOrEqual(2);

      const emissiveFrag = compilePbrShader(true);
      const emissiveActiveSamplers = countActiveFragmentSamplers(emissiveFrag);
      expect(emissiveActiveSamplers.length).toBeLessThan(16);

      // v0.6.0: branchless height fog + Specular AA add 0 extra WebGL 2 fragment samplers!
      const v060BaseFrag = compilePbrShader(false, true);
      const v060BaseSamplers = countActiveFragmentSamplers(v060BaseFrag);
      expect(v060BaseSamplers.length).toBeLessThanOrEqual(14);
      expect(v060BaseSamplers.length).toBe(baseActiveSamplers.length);

      const v060EmissiveFrag = compilePbrShader(true, true);
      const v060EmissiveSamplers = countActiveFragmentSamplers(v060EmissiveFrag);
      expect(v060EmissiveSamplers.length).toBeLessThan(16);
      expect(v060EmissiveSamplers.length).toBe(emissiveActiveSamplers.length);

      // WebGL 2 high-60hz caps default CSM cascades to 2 (<= 15 samplers with emissiveMap), while WebGPU keeps 3
      const glHighEng = new EngineRenderer({
        canvas: createHeadlessCanvas(),
        width: 1280,
        height: 720,
        forceWebGL: true,
        quality: 'high-60hz',
        enablePostProcessing: false,
        enableHud: false,
        buildDefaultStaticArena: false,
      });
      (glHighEng as unknown as { setupLightingAndCsm(): void }).setupLightingAndCsm();
      expect((glHighEng as unknown as { shadowCascades: number }).shadowCascades).toBe(2);
      void glHighEng.dispose();

      const gpuHighEng = new EngineRenderer({
        canvas: createHeadlessCanvas(),
        width: 1280,
        height: 720,
        forceWebGL: false,
        quality: 'high-60hz',
        enablePostProcessing: false,
        enableHud: false,
        buildDefaultStaticArena: false,
      });
      (gpuHighEng as unknown as { setupLightingAndCsm(): void }).setupLightingAndCsm();
      expect((gpuHighEng as unknown as { shadowCascades: number }).shadowCascades).toBe(3);
      void gpuHighEng.dispose();

      geom.dispose();
    });
  });

  describe('Pillar 3 — WebGPU Compute Secondary Indirect Culling (CohortIndirectCuller)', () => {
    it('proves 6-plane frustum extraction & CPU sphere culling parity against THREE.Frustum', () => {
      const refFrustum = new THREE.Frustum();
      const projScreen = new THREE.Matrix4();
      const sphere = new THREE.Sphere();

      let seed = 0x9e3779b9;
      const rand = () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed / 4294967296;
      };

      for (const [coordSys, reversed] of [
        [THREE.WebGPUCoordinateSystem, true],
        [THREE.WebGPUCoordinateSystem, false],
        [THREE.WebGLCoordinateSystem, true],
        [THREE.WebGLCoordinateSystem, false],
      ] as const) {
        const cam = new THREE.PerspectiveCamera(70, 16 / 9, 0.2, 150);
        cam.coordinateSystem = coordSys;
        (cam as unknown as { _reversedDepth: boolean })._reversedDepth = reversed;
        cam.position.set(12, 4, -8);
        cam.lookAt(-5, 1, -30);
        cam.updateMatrixWorld(true);
        cam.updateProjectionMatrix();

        projScreen.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
        refFrustum.setFromProjectionMatrix(projScreen, coordSys, reversed);
        const planes = extractFrustumPlanes6(cam);

        for (let i = 0; i < 150; i++) {
          const cx = (rand() - 0.5) * 180;
          const cy = (rand() - 0.5) * 90;
          const cz = (rand() - 0.5) * 240;
          const r = 0.25 + rand() * 5.0;
          sphere.set(new THREE.Vector3(cx, cy, cz), r);

          expect(sphereIntersectsFrustum6Cpu(planes, cx, cy, cz, r)).toBe(
            refFrustum.intersectsSphere(sphere),
          );
        }
      }

      // Compaction test
      const cam = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 100);
      cam.coordinateSystem = THREE.WebGPUCoordinateSystem;
      (cam as unknown as { _reversedDepth: boolean })._reversedDepth = true;
      cam.position.set(0, 0, 0);
      cam.lookAt(0, 0, -10);
      const planes = extractFrustumPlanes6(cam);

      const instances = new Float32Array(4 * RENDER_INSTANCE_FLOATS);
      // 0: visible center, 1: behind camera, 2: far past 100m, 3: visible side
      instances.set([0, 0, -10, 1, 0, 0, 0, 1], 0 * RENDER_INSTANCE_FLOATS);
      instances.set([0, 0, 20, 1, 0, 0, 0, 1], 1 * RENDER_INSTANCE_FLOATS);
      instances.set([0, 0, -140, 1, 0, 0, 0, 1], 2 * RENDER_INSTANCE_FLOATS);
      instances.set([3, 1, -15, 2, 0, 0, 0, 1], 3 * RENDER_INSTANCE_FLOATS);

      const outIdx = new Uint32Array(4);
      const visCount = cullBucketInstancesCpu(planes, instances, 0, 4, 1.0, outIdx);
      expect(visCount).toBe(2);
      expect(Array.from(outIdx.subarray(0, visCount))).toEqual([0, 3]);
    });

    it('compiles WGSL reset/cull compute shaders & indirect CohortShell vertex lookup cleanly', () => {
      const storageRes = createDualTierStorageResources(true);
      const culler = new CohortIndirectCuller(storageRes, 32, 4096);
      expect(culler.isSupported).toBe(true);
      expect(culler.indirectAttr).toBeInstanceOf(IndirectStorageBufferAttribute);
      expect(culler.indirectAttr!.array.length).toBe(32 * INDIRECT_DRAW_WORDS_PER_SLOT);

      const mockR = makeMockNodeBuilderRenderer(true);
      const resetBuilder = new WGSLNodeBuilder(null as never, mockR as never) as unknown as {
        compute: unknown;
        build: () => void;
        computeShader: string;
      };
      resetBuilder.compute = culler.resetComputeNode;
      expect(() => resetBuilder.build()).not.toThrow();
      expect(resetBuilder.computeShader).toContain('@workgroup_size( 64, 1, 1 )');
      expect(resetBuilder.computeShader).toContain('atomicStore');
      expect(resetBuilder.computeShader).toContain('atomic<u32>');

      const cullBuilder = new WGSLNodeBuilder(null as never, mockR as never) as unknown as {
        compute: unknown;
        build: () => void;
        computeShader: string;
      };
      cullBuilder.compute = culler.cullComputeNode;
      expect(() => cullBuilder.build()).not.toThrow();
      expect(cullBuilder.computeShader).toContain('@workgroup_size( 64, 1, 1 )');
      expect(cullBuilder.computeShader).toContain('atomicAdd');
      expect(cullBuilder.computeShader).toContain('bitcast<f32>');

      const box = new THREE.BoxGeometry(1, 1, 1);
      const shell = createCohortShell(
        0,
        0,
        box,
        { name: 'IndirectUnit' },
        storageRes,
        true,
        true,
        null,
        null,
        culler.binding,
      );
      expect(shell.isIndirectEnabled).toBe(true);
      expect(shell.uVisibleBase).not.toBeNull();

      const vertBuilder = new WGSLNodeBuilder(shell.mesh, mockR as never) as unknown as {
        scene: THREE.Scene;
        material: THREE.Material;
        camera: THREE.Camera;
        lightsNode: LightsNode;
        context: Record<string, unknown>;
        build: () => void;
        vertexShader: string;
      };
      vertBuilder.scene = new THREE.Scene();
      vertBuilder.material = shell.material;
      vertBuilder.camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      vertBuilder.lightsNode = new LightsNode();
      vertBuilder.context.material = shell.material;
      expect(() => vertBuilder.build()).not.toThrow();
      expect(vertBuilder.vertexShader.length).toBeGreaterThan(200);

      box.dispose();
      shell.instancedGeometry.dispose();
      shell.material.dispose();
      culler.dispose();
      storageRes.dispose();
    });

    it('wires WebGPU indirect culling (>=64 default & opt-in) with shadow detach, and falls back to Wasm-culled direct draw on WebGL 2', async () => {
      // 1. WebGPU EngineRenderer: <64 direct, >=64 indirect, opt-in indirect for small cohorts, onBeforeShadow detach
      const gpuEng = new EngineRenderer({
        canvas: createHeadlessCanvas(),
        width: 1280,
        height: 720,
        forceWebGL: true,
        enablePostProcessing: false,
        enableHud: false,
        buildDefaultStaticArena: false,
      });
      (gpuEng.renderer as unknown as { backend: Record<string, unknown> }).backend = {
        isWebGPUBackend: true,
        isWebGLBackend: false,
      };
      vi.spyOn(gpuEng.renderer, 'init').mockResolvedValue(gpuEng.renderer);
      vi.spyOn(gpuEng.renderer, 'setPixelRatio').mockImplementation(() => {});
      vi.spyOn(gpuEng.renderer, 'setSize').mockImplementation(() => {});
      vi.spyOn(gpuEng.renderer, 'compileAsync').mockResolvedValue(undefined);
      const computeSpy = vi.fn();
      const renderSpy = vi.fn();
      (gpuEng.renderer as unknown as { compute: typeof computeSpy; render: typeof renderSpy }).compute =
        computeSpy;
      (gpuEng.renderer as unknown as { render: typeof renderSpy }).render = renderSpy;

      await gpuEng.init();
      expect(gpuEng.backend).toBe('webgpu');
      expect(gpuEng.indirectCuller).not.toBeNull();

      // < 64 instances -> direct draw (0 indirect slots)
      const smallPositions = Array.from({ length: 16 }, (_, i) => [i, 0, -10, 1] as const);
      const smallMem = makeWasmArena(smallPositions, [[0, 0, 0, 16]]);
      gpuEng.renderFromWasm(smallMem, 0, { syncCamera: false });
      expect(gpuEng.indirectCuller!.currentActiveSlotCount).toBe(0);

      // >= 64 indexed instances -> indirect culling enabled + 2 compute passes (reset + cull) + setIndirect bound!
      const largePositions = Array.from({ length: 80 }, (_, i) => [i - 40, 0, -15, 1] as const);
      const largeMem = makeWasmArena(largePositions, [[0, 0, 0, 80]]);
      computeSpy.mockClear();
      gpuEng.renderFromWasm(largeMem, 0, { syncCamera: false });
      expect(gpuEng.indirectCuller!.currentActiveSlotCount).toBe(1);
      expect(gpuEng.indirectCuller!.currentTotalInputInstances).toBe(80);
      expect(computeSpy).toHaveBeenCalledWith(gpuEng.indirectCuller!.resetComputeNode, [1, 1, 1]);
      expect(computeSpy).toHaveBeenCalledWith(gpuEng.indirectCuller!.cullComputeNode, [2, 1, 1]);

      const activeShells = (
        gpuEng as unknown as {
          activeShellsPrevFrame: Array<{
            mesh: THREE.Mesh;
            instancedGeometry: THREE.InstancedBufferGeometry;
            isIndirectEnabled: boolean;
          }>;
        }
      ).activeShellsPrevFrame;
      expect(activeShells).toHaveLength(1);
      expect(activeShells[0]!.isIndirectEnabled).toBe(true);
      expect(activeShells[0]!.instancedGeometry.getIndirect()).toBe(
        gpuEng.indirectCuller!.indirectAttr,
      );

      // onBeforeShadow temporarily detaches indirect attribute, onAfterShadow restores it
      activeShells[0]!.mesh.onBeforeShadow(
        gpuEng.renderer as never,
        gpuEng.scene,
        gpuEng.camera,
        gpuEng.camera,
        activeShells[0]!.instancedGeometry,
        activeShells[0]!.mesh.material as THREE.Material,
        null as never,
      );
      expect(activeShells[0]!.instancedGeometry.getIndirect()).toBeNull();
      activeShells[0]!.mesh.onAfterShadow(
        gpuEng.renderer as never,
        gpuEng.scene,
        gpuEng.camera,
        gpuEng.camera,
        activeShells[0]!.instancedGeometry,
        activeShells[0]!.mesh.material as THREE.Material,
        null as never,
      );
      expect(activeShells[0]!.instancedGeometry.getIndirect()).toBe(
        gpuEng.indirectCuller!.indirectAttr,
      );

      await gpuEng.dispose();

      // 2. Opt-in enableIndirectCulling: true enables indirect even for small non-indexed cohorts
      const optInEng = new EngineRenderer({
        canvas: createHeadlessCanvas(),
        width: 1280,
        height: 720,
        forceWebGL: true,
        enablePostProcessing: false,
        enableHud: false,
        buildDefaultStaticArena: false,
        enableIndirectCulling: true,
      });
      (optInEng.renderer as unknown as { backend: Record<string, unknown> }).backend = {
        isWebGPUBackend: true,
        isWebGLBackend: false,
      };
      vi.spyOn(optInEng.renderer, 'init').mockResolvedValue(optInEng.renderer);
      vi.spyOn(optInEng.renderer, 'setPixelRatio').mockImplementation(() => {});
      vi.spyOn(optInEng.renderer, 'setSize').mockImplementation(() => {});
      vi.spyOn(optInEng.renderer, 'compileAsync').mockResolvedValue(undefined);
      (optInEng.renderer as unknown as { compute: ReturnType<typeof vi.fn>; render: ReturnType<typeof vi.fn> }).compute =
        vi.fn();
      (optInEng.renderer as unknown as { render: ReturnType<typeof vi.fn> }).render = vi.fn();

      await optInEng.init();
      const nonIndexed = new THREE.BoxGeometry(1, 1, 1).toNonIndexed();
      optInEng.registerCohortGeometry(7, nonIndexed);
      const tinyMem = makeWasmArena(
        [
          [0, 0, -5, 1],
          [1, 0, -5, 1],
        ],
        [[7, 0, 0, 2]],
      );
      optInEng.renderFromWasm(tinyMem, 0, { syncCamera: false });
      expect(optInEng.indirectCuller!.currentActiveSlotCount).toBe(1);
      expect(optInEng.indirectCuller!.currentTotalInputInstances).toBe(2);
      nonIndexed.dispose();
      await optInEng.dispose();

      // 3. WebGL 2 fallback disables CohortIndirectCuller even for >=64 instances
      const glEng = new EngineRenderer({
        canvas: createHeadlessCanvas(),
        width: 1280,
        height: 720,
        forceWebGL: true,
        enablePostProcessing: false,
        enableHud: false,
        buildDefaultStaticArena: false,
        enableIndirectCulling: true,
      });
      vi.spyOn(glEng.renderer, 'init').mockResolvedValue(glEng.renderer);
      vi.spyOn(glEng.renderer, 'setPixelRatio').mockImplementation(() => {});
      vi.spyOn(glEng.renderer, 'setSize').mockImplementation(() => {});
      vi.spyOn(glEng.renderer, 'compileAsync').mockResolvedValue(undefined);
      const glComputeSpy = vi.fn();
      (glEng.renderer as unknown as { compute: typeof glComputeSpy; render: ReturnType<typeof vi.fn> }).compute =
        glComputeSpy;
      (glEng.renderer as unknown as { render: ReturnType<typeof vi.fn> }).render = vi.fn();

      await glEng.init();
      expect(glEng.backend).toBe('webgl2');
      expect(glEng.indirectCuller).toBeNull();
      glEng.renderFromWasm(largeMem, 0, { syncCamera: false });
      expect(glComputeSpy).not.toHaveBeenCalled();
      const glShells = (
        glEng as unknown as {
          activeShellsPrevFrame: Array<{
            instancedGeometry: THREE.InstancedBufferGeometry;
            isIndirectEnabled: boolean;
          }>;
        }
      ).activeShellsPrevFrame;
      expect(glShells[0]!.isIndirectEnabled).toBe(false);
      expect(glShells[0]!.instancedGeometry.getIndirect()).toBeNull();
      await glEng.dispose();
    });
  });
});
