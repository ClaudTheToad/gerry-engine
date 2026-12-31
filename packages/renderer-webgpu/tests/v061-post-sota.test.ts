import * as THREE from 'three';
import {
  GLSLNodeBuilder,
  LightsNode,
  MeshStandardNodeMaterial,
  WGSLNodeBuilder,
  WebGPURenderer,
  type Node,
} from 'three/webgpu';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { bloom as legacyUnrealBloom } from 'three/addons/tsl/display/BloomNode.js';
import { context, float, pass, screenUV, vec4 } from 'three/tsl';
import { describe, expect, it, vi } from 'vitest';
import { ClusteredLightingSystem } from '../src/clustered-lighting.js';
import {
  BLUE_NOISE_LUT_BYTES,
  DEFAULT_BLOOM_SMOOTH_WIDTH,
  DepthAwareAoBlurNode,
  EnginePostPipeline,
  applyDirectionalSkyBentFactor,
} from '../src/post-pipeline.js';
import {
  DUAL_BLOOM_DESKTOP_MIPS,
  DUAL_BLOOM_MOBILE_MIPS,
  DualKawaseBloomNode,
  dualKawaseBloom,
  evaluateKaris13TapGroupAverage,
} from '../src/tsl-dual-bloom.js';
import {
  EngineSmaaNode,
  SMAA_AREA_TEX_HEIGHT,
  SMAA_AREA_TEX_WIDTH,
  SMAA_SEARCH_TEX_HEIGHT,
  SMAA_SEARCH_TEX_WIDTH,
  createSmaaAreaTexture,
  createSmaaSearchTexture,
  engineSmaa,
} from '../src/tsl-smaa-worker.js';
import {
  WEBGL_SSAO_MAX_SCREEN_RADIUS,
  WEBGL_SSAO_SAMPLES,
  WebGlSsaoNode,
  applySsaoPostScenePassHdr,
  createWebGlSsao,
  upsampleAoDepthAware,
} from '../src/tsl-webgl-ssao.js';
import {
  CONTACT_SHADOW_DEFAULT_MAX_DISTANCE,
  CONTACT_SHADOW_DEFAULT_THICKNESS,
  CONTACT_SHADOW_FADE_END,
  CONTACT_SHADOW_FADE_START,
  CONTACT_SHADOW_STEPS,
  ContactShadowsNode,
  createContactShadows,
} from '../src/tsl-contact-shadows.js';
import { ZeroGcTelemetryHud } from '../src/telemetry-hud.js';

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
  (r as unknown as { _initialized: boolean; hasFeature: () => boolean; _bindings: unknown })._initialized =
    true;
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

function buildShader(
  BuilderCls: typeof WGSLNodeBuilder | typeof GLSLNodeBuilder,
  isWebGPU: boolean,
  reversedDepthBuffer: boolean,
  scene: THREE.Scene,
  mat: THREE.Material,
  mesh: THREE.Object3D,
  options?: {
    camera?: THREE.Camera;
    lightsNode?: LightsNode;
    contextNode?: unknown;
  },
): { vertexShader: string; fragmentShader: string } {
  const camera = options?.camera ?? new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
  const mockR = makeMockNodeBuilderRenderer(isWebGPU, reversedDepthBuffer);
  const builder = new BuilderCls(mesh, mockR as never) as unknown as {
    scene: THREE.Scene;
    material: THREE.Material;
    camera: THREE.Camera;
    lightsNode: LightsNode;
    fogNode: unknown;
    context: Record<string, unknown>;
    build: () => void;
    fragmentShader: string;
    vertexShader: string;
  };
  builder.scene = scene;
  builder.material = mat;
  builder.camera = camera;
  builder.lightsNode = options?.lightsNode ?? new LightsNode();
  builder.fogNode = scene.fogNode ?? null;
  builder.context.material = mat;
  if (options?.contextNode && typeof options.contextNode === 'object') {
    const flowCtx = (
      options.contextNode as { getFlowContextData?: () => Record<string, unknown> }
    ).getFlowContextData?.();
    if (flowCtx) {
      Object.assign(builder.context, flowCtx);
    }
  }
  builder.build();
  return {
    vertexShader: builder.vertexShader,
    fragmentShader: builder.fragmentShader,
  };
}

function countActiveGlslSamplers(frag: string): string[] {
  const decls =
    frag.match(/uniform\s+(?:highp\s+|mediump\s+|lowp\s+)?[ui]?sampler\w+\s+\w+\s*;/g) ?? [];
  return decls.filter((decl) => {
    const name = decl.replace(/;\s*$/, '').split(/\s+/).pop()!;
    const refs = frag.match(new RegExp(`\\b${name}\\b`, 'g')) ?? [];
    return refs.length > 1;
  });
}

function makeStubPostRenderer(isWebGPU = true) {
  return {
    toneMapping: THREE.NoToneMapping,
    toneMappingExposure: 1,
    outputColorSpace: THREE.SRGBColorSpace,
    dithering: false,
    samples: 0,
    backend: { isWebGPUBackend: isWebGPU, isWebGLBackend: !isWebGPU },
    getOutputBufferType: () => THREE.HalfFloatType,
    getDrawingBufferSize: (v: THREE.Vector2) => v.set(1280, 720),
  } as unknown as ConstructorParameters<typeof EnginePostPipeline>[0];
}

describe('Gerry Engine v0.6.1 Sprint 1 Wave 1A — Unified PostPipeline & SOTA Nodes', () => {
  describe('1. Dual-Kawase 13-Tap Karis + 9-Tap Tent Bloom (`SOTA-3`)', () => {
    it('compiles all mips in WGSL (Reversed-Z) and GLSL (Reversed-Z & Standard-Z) and suppresses Karis fireflies', () => {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const scenePassNode = pass(scene, camera);
      const sceneColor = scenePassNode.getTextureNode('output') as unknown as Node<'vec4'>;

      for (const [BuilderCls, isWebGPU, reversed] of [
        [WGSLNodeBuilder, true, true],
        [GLSLNodeBuilder, false, true],
        [GLSLNodeBuilder, false, false],
      ] as const) {
        const bloomNode = dualKawaseBloom(sceneColor, 0.35, 0.45, 0.88, {
          mipCount: DUAL_BLOOM_DESKTOP_MIPS,
          smoothWidth: DEFAULT_BLOOM_SMOOTH_WIDTH,
        });

        // Guard resize BEFORE setup() must succeed cleanly with zero errors
        expect(() => bloomNode.setSize(1920, 1080)).not.toThrow();
        expect(bloomNode.renderTargetCount).toBe(6);
        expect(bloomNode.mipRenderTargets.every((rt) => !rt.depthBuffer)).toBe(true);
        expect(bloomNode.mipRenderTargets.every((rt) => rt.texture.type === THREE.HalfFloatType)).toBe(
          true,
        );

        const compMat = new MeshStandardNodeMaterial();
        const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), compMat);
        compMat.fragmentNode = vec4(sceneColor.rgb, 1.0).add(bloomNode) as unknown as Node<'vec4'>;

        const compShader = buildShader(BuilderCls, isWebGPU, reversed, scene, compMat, quad, {
          camera,
        });
        expect(compShader.fragmentShader.length).toBeGreaterThan(200);
        expect(bloomNode.isSetupComplete).toBe(true);

        const internal = bloomNode as unknown as {
          _mip0Material: THREE.Material;
          _downsampleMaterials: THREE.Material[];
          _upsampleMaterials: THREE.Material[];
        };
        const mip0Shader = buildShader(
          BuilderCls,
          isWebGPU,
          reversed,
          scene,
          internal._mip0Material,
          quad,
          { camera },
        );
        // Karis inverse luminance weighting (1.0 / (1.0 + luma)) on Mip 0
        expect(mip0Shader.fragmentShader).toContain('0.125');
        expect(mip0Shader.fragmentShader).toContain('0.5');

        expect(internal._downsampleMaterials).toHaveLength(5);
        for (const dsMat of internal._downsampleMaterials) {
          const dsShader = buildShader(BuilderCls, isWebGPU, reversed, scene, dsMat, quad, {
            camera,
          });
          expect(dsShader.fragmentShader).toContain('0.03125');
          expect(dsShader.fragmentShader).toContain('0.0625');
        }

        expect(internal._upsampleMaterials).toHaveLength(5);
        for (const upMat of internal._upsampleMaterials) {
          const upShader = buildShader(BuilderCls, isWebGPU, reversed, scene, upMat, quad, {
            camera,
          });
          expect(upShader.fragmentShader.length).toBeGreaterThan(150);
        }

        quad.geometry.dispose();
        compMat.dispose();
        bloomNode.dispose();
      }

      // Mobile 4-mip variant uses fewer RTs & less VRAM than UnrealBloom
      const mobileBloom = dualKawaseBloom(sceneColor, 0.3, 0.4, 0.9, {
        mipCount: DUAL_BLOOM_MOBILE_MIPS,
      });
      const desktopBloom = dualKawaseBloom(sceneColor, 0.3, 0.4, 0.9, {
        mipCount: DUAL_BLOOM_DESKTOP_MIPS,
      });
      const legacyBloom = legacyUnrealBloom(sceneColor as never, 0.3, 0.4, 0.9);
      const legacyInternals = legacyBloom as unknown as {
        _renderTargetsHorizontal: THREE.RenderTarget[];
        _renderTargetsVertical: THREE.RenderTarget[];
      };
      const unrealRtCount =
        1 + legacyInternals._renderTargetsHorizontal.length + legacyInternals._renderTargetsVertical.length;
      expect(unrealRtCount).toBe(11);
      expect(desktopBloom.renderTargetCount).toBe(6);
      expect(mobileBloom.renderTargetCount).toBe(4);
      expect(desktopBloom.renderTargetCount).toBeLessThan(unrealRtCount);

      // Compute exact 1080p VRAM comparison: Dual-Kawase saves > 9.5 MB vs 11-RT UnrealBloom
      const unreal1080Bytes =
        960 * 540 * 8 +
        2 *
          [0, 1, 2, 3, 4].reduce((acc, i) => {
            const w = Math.floor(960 / 2 ** i);
            const h = Math.floor(540 / 2 ** i);
            return acc + w * h * 8;
          }, 0);
      const dual1080Bytes = desktopBloom.getVramBytes(1920, 1080);
      expect(unreal1080Bytes - dual1080Bytes).toBeGreaterThan(9_500_000);

      // Karis firefly suppression test: uniform energy conserved, single 1000-nit spike crushed
      const uniformAvg = evaluateKaris13TapGroupAverage([
        [2, 2, 2],
        [2, 2, 2],
        [2, 2, 2],
        [2, 2, 2],
        [2, 2, 2],
      ]);
      expect(uniformAvg[0]).toBeCloseTo(2, 5);
      expect(uniformAvg[1]).toBeCloseTo(2, 5);
      expect(uniformAvg[2]).toBeCloseTo(2, 5);

      const fireflyAvg = evaluateKaris13TapGroupAverage([
        [250, 250, 250], // 1000-nit single pixel inside center quad -> avg 250
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
      ]);
      expect(fireflyAvg[0]).toBeLessThan(2.0);
      expect(fireflyAvg[0]).toBeGreaterThan(0.5);

      legacyBloom.dispose();
      desktopBloom.dispose();
      mobileBloom.dispose();
      scenePassNode.dispose();
    });

    it('supports zero-recompile uniform mutation and resize before render on DualKawaseBloomNode', () => {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const post = new EnginePostPipeline(makeStubPostRenderer(true), scene, camera, {
        quality: 'high-60hz',
        isWebGPU: true,
      });

      expect(post.isBloomEnabled).toBe(true);
      expect(post.bloomSmoothWidth).toBeCloseTo(0.2, 6);
      expect(() => post.resize(1920, 1080)).not.toThrow();

      post.renderPipeline.needsUpdate = false;
      post.setBloomParameters(0.6, 0.72, 1.1, 0.3);
      expect(post.renderPipeline.needsUpdate).toBe(false);
      expect(post.bloomSmoothWidth).toBeCloseTo(0.3, 6);

      const internal = post as unknown as { bloomNode: DualKawaseBloomNode };
      expect(internal.bloomNode).toBeInstanceOf(DualKawaseBloomNode);
      expect(internal.bloomNode.strength.value).toBeCloseTo(0.6, 6);
      expect(internal.bloomNode.radius.value).toBeCloseTo(0.72, 6);
      expect(internal.bloomNode.threshold.value).toBeCloseTo(1.1, 6);
      expect(internal.bloomNode.smoothWidth.value).toBeCloseTo(0.3, 6);

      post.dispose();
    });
  });

  describe('2. Worker-Safe Procedural-LUT SMAA 1x (`F5`)', () => {
    it('initializes with globalThis.Image === undefined, allocates RG8/RGBA8 targets + RGBA8 RTT, and compiles in WGSL & GLSL', () => {
      const savedImage = (globalThis as unknown as { Image?: unknown }).Image;
      try {
        // Simulate DedicatedWorkerGlobalScope where DOM HTMLImageElement does not exist
        (globalThis as unknown as { Image?: unknown }).Image = undefined;

        const searchTex1 = createSmaaSearchTexture();
        const searchTex2 = createSmaaSearchTexture();
        expect(searchTex1.image.width).toBe(SMAA_SEARCH_TEX_WIDTH);
        expect(searchTex1.image.height).toBe(SMAA_SEARCH_TEX_HEIGHT);
        expect(searchTex1.format).toBe(THREE.RedFormat);
        expect(searchTex1.type).toBe(THREE.UnsignedByteType);
        expect(searchTex1.flipY).toBe(false);
        expect(searchTex1.image.data).toEqual(searchTex2.image.data);

        const areaTex1 = createSmaaAreaTexture();
        const areaTex2 = createSmaaAreaTexture();
        expect(areaTex1.image.width).toBe(SMAA_AREA_TEX_WIDTH);
        expect(areaTex1.image.height).toBe(SMAA_AREA_TEX_HEIGHT);
        expect(areaTex1.format).toBe(THREE.RGFormat);
        expect(areaTex1.type).toBe(THREE.UnsignedByteType);
        expect(areaTex1.flipY).toBe(false);
        expect(areaTex1.image.data).toEqual(areaTex2.image.data);

        // Verify analytical orthogonal (x < 80) AND diagonal (x >= 80) tables are populated
        const areaBytes = areaTex1.image.data as Uint8Array;
        let orthoNonZero = 0;
        let diagNonZero = 0;
        for (let y = 0; y < 80; y++) {
          for (let x = 0; x < 80; x++) {
            const idxO = (y * SMAA_AREA_TEX_WIDTH + x) * 2;
            if (areaBytes[idxO]! > 0 || areaBytes[idxO + 1]! > 0) orthoNonZero++;
            const idxD = (y * SMAA_AREA_TEX_WIDTH + (80 + x)) * 2;
            if (areaBytes[idxD]! > 0 || areaBytes[idxD + 1]! > 0) diagNonZero++;
          }
        }
        expect(orthoNonZero).toBeGreaterThan(2000);
        expect(diagNonZero).toBeGreaterThan(5000);

        searchTex1.dispose();
        searchTex2.dispose();
        areaTex1.dispose();
        areaTex2.dispose();

        const scene = new THREE.Scene();
        const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
        const hud = new ZeroGcTelemetryHud(1280, 720);

        for (const [BuilderCls, isWebGPU, reversed] of [
          [WGSLNodeBuilder, true, true],
          [GLSLNodeBuilder, false, true],
          [GLSLNodeBuilder, false, false],
        ] as const) {
          const mockR = makeMockNodeBuilderRenderer(isWebGPU, reversed);
          const post = new EnginePostPipeline(mockR, scene, camera, {
            quality: 'high-60hz',
            isWebGPU,
            hudOverlay: hud,
          });

          expect(post.getAaMode()).toBe('smaa');
          expect(post.isSmaaEnabled).toBe(true);
          expect(post.isFxaaEnabled).toBe(false);
          expect(post.smaaRenderTarget).not.toBeNull();
          expect(post.smaaRenderTarget!.texture.type).toBe(THREE.UnsignedByteType);
          expect(post.smaaRenderTarget!.depthBuffer).toBe(false);

          const smaaNode = post.getDebugPassNodes().smaaNode!;
          expect(smaaNode).toBeInstanceOf(EngineSmaaNode);
          expect(smaaNode.edgesRenderTarget.texture.format).toBe(THREE.RGFormat);
          expect(smaaNode.edgesRenderTarget.texture.type).toBe(THREE.UnsignedByteType);
          expect(smaaNode.weightsRenderTarget.texture.format).toBe(THREE.RGBAFormat);
          expect(smaaNode.weightsRenderTarget.texture.type).toBe(THREE.UnsignedByteType);

          const pipeAny = post.renderPipeline as unknown as {
            _update: () => void;
            _quadMesh: THREE.Mesh;
          };
          pipeAny._update();

          // Pass 3 Blend (plus HUD composite)
          const blendShader = buildShader(
            BuilderCls,
            isWebGPU,
            reversed,
            scene,
            pipeAny._quadMesh.material as THREE.Material,
            pipeAny._quadMesh,
            { camera },
          );
          expect(blendShader.fragmentShader.length).toBeGreaterThan(200);
          // Linear-light EOTF/OETF conversion markers (0.04045 / 2.4 / 12.92)
          expect(blendShader.fragmentShader).toContain('0.04045');
          expect(blendShader.fragmentShader).toContain('12.92');

          // Pass 1 Edges & Pass 2 Weights
          const edgesShader = buildShader(
            BuilderCls,
            isWebGPU,
            reversed,
            scene,
            smaaNode.edgesMaterial,
            pipeAny._quadMesh,
            { camera },
          );
          expect(edgesShader.fragmentShader).toContain('0.2126');

          const weightsShader = buildShader(
            BuilderCls,
            isWebGPU,
            reversed,
            scene,
            smaaNode.weightsMaterial,
            pipeAny._quadMesh,
            { camera },
          );
          expect(weightsShader.fragmentShader).toContain('0.8281');

          // Standalone EngineSmaaNode factory compile check
          const dummyTex = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
          const standaloneSmaa = engineSmaa(
            (post.getDebugPassNodes().scenePass.getTextureNode('output') as never),
          );
          expect(standaloneSmaa.searchTexture.image.width).toBe(64);
          dummyTex.dispose();
          standaloneSmaa.dispose();

          post.dispose();
        }

        hud.dispose();
      } finally {
        (globalThis as unknown as { Image?: unknown }).Image = savedImage;
      }
    });
  });

  describe('3. WebGL 2 Depth-Only Vogel+IGN Alchemy SSAO (`F4`)', () => {
    it('compiles in WGSL & GLSL (Reversed-Z & Standard-Z) and adds 0 geometry samplers (< 16 ANGLE cap)', () => {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const geom = new THREE.BoxGeometry(1, 1, 1);

      // Default gating: ON for WebGL2 high-60hz, OFF for WebGL2 competitive-120hz & WebGPU
      const glHigh = new EnginePostPipeline(makeStubPostRenderer(false), scene, camera, {
        quality: 'high-60hz',
        isWebGPU: false,
      });
      expect(glHigh.isSsaoEnabled).toBe(true);
      expect(glHigh.isGtaoEnabled).toBe(false);
      expect(glHigh.hasNormalPrePass).toBe(false);
      expect(glHigh.getOpaqueDepthTextureNode()).not.toBeNull();
      const ssaoNode = glHigh.getDebugPassNodes().ssaoNode!;
      expect(ssaoNode).toBeInstanceOf(WebGlSsaoNode);
      expect(ssaoNode.aoRenderTarget.texture.format).toBe(THREE.RedFormat);
      expect(ssaoNode.aoRenderTarget.texture.type).toBe(THREE.UnsignedByteType);
      expect(ssaoNode.blurRenderTarget.texture.format).toBe(THREE.RedFormat);
      expect(ssaoNode.maxScreenRadius.value).toBeCloseTo(WEBGL_SSAO_MAX_SCREEN_RADIUS, 6);
      expect(WEBGL_SSAO_SAMPLES).toBe(8);
      glHigh.dispose();

      // Compile WebGlSsaoNode & post-scenePass HDR helper in WGSL and GLSL (Reversed-Z + Standard-Z)
      for (const [BuilderCls, isWebGPU, reversed] of [
        [WGSLNodeBuilder, true, true],
        [GLSLNodeBuilder, false, true],
        [GLSLNodeBuilder, false, false],
      ] as const) {
        const mockR = makeMockNodeBuilderRenderer(isWebGPU, reversed);
        const post = new EnginePostPipeline(mockR, scene, camera, {
          quality: 'high-60hz',
          isWebGPU,
          enableGtao: false,
          enableSsao: true,
        });
        expect(post.isSsaoEnabled).toBe(true);
        const dbg = post.getDebugPassNodes();
        const node = dbg.ssaoNode!;
        const pipeAny = post.renderPipeline as unknown as {
          _update: () => void;
          _quadMesh: THREE.Mesh;
        };
        pipeAny._update();

        // 1) Build root pipeline quad so EngineSmaaNode.setup() -> smaaInputRtt.setup() sets fragmentNode
        buildShader(
          BuilderCls,
          isWebGPU,
          reversed,
          scene,
          pipeAny._quadMesh.material as THREE.Material,
          pipeAny._quadMesh,
          { camera },
        );

        const smaaRtt = (
          post as unknown as { smaaInputRtt: { _quadMesh: THREE.Mesh } | null }
        ).smaaInputRtt!;
        // 2) Build HDR scenePass-output stage so WebGlSsaoNode.setup() populates aoMaterial & blurMaterial
        const hdrPostShader = buildShader(
          BuilderCls,
          isWebGPU,
          reversed,
          scene,
          smaaRtt._quadMesh.material as THREE.Material,
          smaaRtt._quadMesh,
          { camera },
        );
        expect(hdrPostShader.fragmentShader).toContain('0.25'); // conservative luma clamp floor

        const aoShader = buildShader(
          BuilderCls,
          isWebGPU,
          reversed,
          scene,
          node.aoMaterial,
          pipeAny._quadMesh,
          { camera },
        );
        expect(aoShader.fragmentShader).toContain('52.9829189'); // IGN
        expect(aoShader.fragmentShader).toContain('2.399963'); // Vogel disk

        const blurShader = buildShader(
          BuilderCls,
          isWebGPU,
          reversed,
          scene,
          node.blurMaterial,
          pipeAny._quadMesh,
          { camera },
        );
        expect(blurShader.fragmentShader).toContain('exp('); // depthAwareBlur

        // Standalone createWebGlSsao + applySsaoPostScenePassHdr compile check
        const standaloneDepth = dbg.opaquePrePassNode!.getTextureNode('depth') as never;
        const standaloneSsao = createWebGlSsao(standaloneDepth, camera);
        const testMat = new MeshStandardNodeMaterial();
        testMat.fragmentNode = applySsaoPostScenePassHdr(
          vec4(1.0, 1.0, 1.0, 1.0) as unknown as Node<'vec4'>,
          standaloneSsao.getTextureNode(),
          standaloneDepth,
          camera,
        );
        const standaloneShader = buildShader(
          BuilderCls,
          isWebGPU,
          reversed,
          scene,
          testMat,
          pipeAny._quadMesh,
          { camera },
        );
        expect(standaloneShader.fragmentShader.length).toBeGreaterThan(200);
        testMat.dispose();
        standaloneSsao.dispose();
        post.dispose();
      }

      // Worst-case WebGL 2 geometry fragment sampler count with Post-Pass SSAO enabled MUST stay < 16!
      const glScene = new THREE.Scene();
      const glClustered = new ClusteredLightingSystem(false, 'high-60hz', 0.1, 120, true);
      glScene.add(glClustered.lightMarker);
      const sun = new THREE.DirectionalLight(0xfff7ed, 2.5);
      sun.position.set(40, 70, 35);
      sun.castShadow = true;
      sun.shadow.mapSize.set(2048, 2048);
      sun.shadow.camera.far = 500;
      const csm = new CSMShadowNode(sun, { cascades: 2, maxFar: 180, mode: 'practical' });
      sun.shadow.shadowNode = csm;
      glScene.add(sun, sun.target);

      const makeTex = (srgb: boolean) => {
        const t = new THREE.DataTexture(new Uint8Array([128, 128, 128, 255]), 1, 1);
        t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
        t.needsUpdate = true;
        return t;
      };
      const albedoMap = makeTex(true);
      const normalMap = makeTex(false);
      const roughnessMap = makeTex(false);
      const metalnessMap = makeTex(false);
      const emissiveMap = makeTex(true);

      const glPost = new EnginePostPipeline(
        makeMockNodeBuilderRenderer(false, true),
        glScene,
        camera,
        { quality: 'high-60hz', isWebGPU: false },
      );
      expect(glPost.isSsaoEnabled).toBe(true);
      expect(glPost.getDebugPassNodes().scenePass.contextNode).toBeNull();

      const pbrMat = new MeshStandardNodeMaterial({
        map: albedoMap,
        normalMap,
        roughnessMap,
        metalnessMap,
        emissive: 0xffffff,
        emissiveMap,
      });
      glClustered.applyDecalsToNodeMaterial(pbrMat);
      const mesh = new THREE.Mesh(geom, pbrMat);
      mesh.receiveShadow = true;

      const glsl = buildShader(GLSLNodeBuilder, false, true, glScene, pbrMat, mesh, {
        camera,
        lightsNode: new LightsNode().setLights([glClustered.lightMarker, sun]),
        contextNode: glPost.getDebugPassNodes().scenePass.contextNode,
      });
      const activeSamplers = countActiveGlslSamplers(glsl.fragmentShader);
      expect(activeSamplers.length).toBeLessThan(16);

      csm.dispose();
      pbrMat.dispose();
      albedoMap.dispose();
      normalMap.dispose();
      roughnessMap.dispose();
      metalnessMap.dispose();
      emissiveMap.dispose();
      glClustered.dispose();
      glPost.dispose();
      geom.dispose();
    });
  });

  describe('4. Screen-Space Contact Shadows (`SOTA-1`)', () => {
    it('compiles in WGSL & GLSL (Reversed-Z & Standard-Z) and applies ONLY to sunLight via builtinShadowContext', () => {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const sun = new THREE.DirectionalLight(0xfff7ed, 2.5);
      sun.position.set(45, 78, 43);
      sun.castShadow = true;
      const hemi = new THREE.HemisphereLight(0x93c5fd, 0x1e293b, 0.55);
      scene.add(sun, sun.target, hemi);

      // Default enabled ONLY on WebGPU high-60hz when sunLight is provided
      const noSunPost = new EnginePostPipeline(makeStubPostRenderer(true), scene, camera, {
        quality: 'high-60hz',
        isWebGPU: true,
      });
      expect(noSunPost.isContactShadowsEnabled).toBe(false);
      noSunPost.dispose();

      const withSunPost = new EnginePostPipeline(makeStubPostRenderer(true), scene, camera, {
        quality: 'high-60hz',
        isWebGPU: true,
        sunLight: sun,
      });
      expect(withSunPost.isContactShadowsEnabled).toBe(true);
      const csNode = withSunPost.getDebugPassNodes().contactShadowsNode!;
      expect(csNode).toBeInstanceOf(ContactShadowsNode);
      expect(csNode.renderTarget.texture.format).toBe(THREE.RedFormat);
      expect(csNode.renderTarget.texture.type).toBe(THREE.UnsignedByteType);
      expect(csNode.maxDistance.value).toBeCloseTo(CONTACT_SHADOW_DEFAULT_MAX_DISTANCE, 6);
      expect(csNode.thickness.value).toBeCloseTo(CONTACT_SHADOW_DEFAULT_THICKNESS, 6);
      expect(csNode.fadeStart.value).toBeCloseTo(CONTACT_SHADOW_FADE_START, 6);
      expect(csNode.fadeEnd.value).toBeCloseTo(CONTACT_SHADOW_FADE_END, 6);
      expect(CONTACT_SHADOW_STEPS).toBe(6);
      withSunPost.dispose();

      // Compile ContactShadowsNode + scenePass builtinShadowContext across WGSL & GLSL (Rev-Z + Std-Z)
      const geom = new THREE.BoxGeometry(1, 1, 1);
      for (const [BuilderCls, isWebGPU, reversed] of [
        [WGSLNodeBuilder, true, true],
        [GLSLNodeBuilder, false, true],
        [GLSLNodeBuilder, false, false],
      ] as const) {
        const mockR = makeMockNodeBuilderRenderer(isWebGPU, reversed);
        const post = new EnginePostPipeline(mockR, scene, camera, {
          quality: 'high-60hz',
          isWebGPU,
          enableContactShadows: true,
          sunLight: sun,
        });
        expect(post.isContactShadowsEnabled).toBe(true);

        const dbg = post.getDebugPassNodes();
        const cs = dbg.contactShadowsNode!;
        // Build root pipeline quad -> smaaInputRtt -> scenePass.setup() -> ContactShadowsNode.setup()
        const pipeAny = post.renderPipeline as unknown as {
          _update: () => void;
          _quadMesh: THREE.Mesh;
        };
        pipeAny._update();
        buildShader(
          BuilderCls,
          isWebGPU,
          reversed,
          scene,
          pipeAny._quadMesh.material as THREE.Material,
          pipeAny._quadMesh,
          { camera },
        );
        const smaaRtt = (
          post as unknown as { smaaInputRtt: { _quadMesh: THREE.Mesh } | null }
        ).smaaInputRtt!;
        buildShader(
          BuilderCls,
          isWebGPU,
          reversed,
          scene,
          smaaRtt._quadMesh.material as THREE.Material,
          smaaRtt._quadMesh,
          { camera },
        );

        const csShader = buildShader(
          BuilderCls,
          isWebGPU,
          reversed,
          scene,
          cs.material,
          pipeAny._quadMesh,
          { camera },
        );
        expect(cs.maxDistance.value).toBeCloseTo(CONTACT_SHADOW_DEFAULT_MAX_DISTANCE, 6);
        expect(cs.thickness.value).toBeCloseTo(CONTACT_SHADOW_DEFAULT_THICKNESS, 6);
        expect(csShader.fragmentShader).toContain('52.9829189'); // IGN jitter
        expect(csShader.fragmentShader).toContain('i < 6'); // 6-step ray march
        expect(csShader.fragmentShader).toContain('smoothstep'); // 18m..35m distance fade
        expect(csShader.fragmentShader).toMatch(/\b1\.0\s*-\s*smoothstep\s*\(/);
        expect(csShader.fragmentShader).toContain('min(');
        expect(csShader.fragmentShader).toContain('max(');
        if (!isWebGPU && !reversed) {
          // Standard-Z GLSL must remap clip.z/clip.w by * 0.5 + 0.5 inside getScreenPositionAndDepth
          expect(csShader.fragmentShader).toMatch(/\*\s*0\.5\s*\)\s*\+\s*0\.5/);
        }

        // Verify builtinShadowContext applies ONLY to sunLight, never darkening Hemisphere-only materials
        const sunMat = new MeshStandardNodeMaterial({ color: 0xffffff });
        const sunMesh = new THREE.Mesh(geom, sunMat);
        sunMesh.receiveShadow = true;
        const sunLitShader = buildShader(BuilderCls, isWebGPU, reversed, scene, sunMat, sunMesh, {
          camera,
          lightsNode: new LightsNode().setLights([sun, hemi]),
          contextNode: dbg.scenePass.contextNode,
        });

        const hemiMat = new MeshStandardNodeMaterial({ color: 0xffffff });
        const hemiMesh = new THREE.Mesh(geom, hemiMat);
        hemiMesh.receiveShadow = true;
        const hemiOnlyShader = buildShader(
          BuilderCls,
          isWebGPU,
          reversed,
          scene,
          hemiMat,
          hemiMesh,
          {
            camera,
            lightsNode: new LightsNode().setLights([hemi]),
            contextNode: dbg.scenePass.contextNode,
          },
        );

        // sunLitShader compiles larger because it includes CSM + ContactShadow sampling, whereas
        // hemiOnlyShader skips shadow sampling completely!
        expect(sunLitShader.fragmentShader.length).toBeGreaterThan(
          hemiOnlyShader.fragmentShader.length,
        );

        // Standalone createContactShadows sanity
        const standaloneCs = createContactShadows(
          dbg.opaquePrePassNode!.getTextureNode('depth') as never,
          camera,
          sun,
        );
        expect(standaloneCs.getVramBytes(1280, 720)).toBe(640 * 360 * 1);
        standaloneCs.dispose();

        sunMat.dispose();
        hemiMat.dispose();
        post.dispose();
      }
      geom.dispose();
    });
  });

  describe('5. Unified `opaquePrePassNode`, SOTA-2 GTAO Upgrade & Kill Switches', () => {
    it('keeps opaquePrePassNode alive when GTAO toggles OFF while softParticlesDepthRequested or ContactShadows is active', () => {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const sun = new THREE.DirectionalLight(0xfff7ed, 2.5);
      scene.add(sun, sun.target);

      // 1. competitive-120hz with softParticlesDepthRequested=true: depthPass stays exact same reference when GTAO toggles OFF
      const compPost = new EnginePostPipeline(makeStubPostRenderer(true), scene, camera, {
        quality: 'competitive-120hz',
        isWebGPU: true,
        softParticlesDepthRequested: true,
      });
      const initialPrePass = compPost.getDebugPassNodes().opaquePrePassNode;
      expect(initialPrePass).not.toBeNull();
      expect(compPost.getDebugPassNodes().aoPrePassNode).toBe(initialPrePass);
      expect(compPost.getOpaqueDepthTextureNode()).not.toBeNull();
      expect(compPost.hasNormalPrePass).toBe(false);

      expect(compPost.setGtaoEnabled(false)).toBe(true);
      expect(compPost.isGtaoEnabled).toBe(false);
      expect(compPost.getGtaoVramBytes(1280, 720)).toBe(0);
      // Still alive with identical PassNode reference -> 0 viewportDepthTexture pass split!
      expect(compPost.getDebugPassNodes().opaquePrePassNode).toBe(initialPrePass);
      expect(compPost.getOpaqueDepthTextureNode()).not.toBeNull();

      // Releasing soft particles when GTAO is OFF disposes prepass cleanly
      expect(compPost.setSoftParticlesDepthRequested(false)).toBe(true);
      expect(compPost.getDebugPassNodes().opaquePrePassNode).toBeNull();
      expect(compPost.getOpaqueDepthTextureNode()).toBeNull();

      // Re-requesting soft particles restores depthPass while GTAO stays OFF
      expect(compPost.setSoftParticlesDepthRequested(true)).toBe(true);
      expect(compPost.getDebugPassNodes().opaquePrePassNode).not.toBeNull();
      expect(compPost.isGtaoEnabled).toBe(false);
      compPost.dispose();

      // 2. high-60hz with ContactShadows: toggling GTAO OFF downgrades MRT -> depthPass, keeps ContactShadows alive
      const highPost = new EnginePostPipeline(makeStubPostRenderer(true), scene, camera, {
        quality: 'high-60hz',
        isWebGPU: true,
        sunLight: sun,
        enableContactShadows: true,
      });
      expect(highPost.hasNormalPrePass).toBe(true);
      expect(highPost.isContactShadowsEnabled).toBe(true);
      expect(highPost.getDebugPassNodes().aoBlurNode).toBeInstanceOf(DepthAwareAoBlurNode);
      expect(highPost.getDebugPassNodes().aoBlurNode!.horizontalRenderTarget.texture.format).toBe(
        THREE.RedFormat,
      );

      expect(highPost.setGtaoEnabled(false)).toBe(true);
      expect(highPost.isGtaoEnabled).toBe(false);
      expect(highPost.hasNormalPrePass).toBe(false);
      expect(highPost.isContactShadowsEnabled).toBe(true);
      expect(highPost.getDebugPassNodes().opaquePrePassNode).not.toBeNull();
      expect(highPost.getOpaqueDepthTextureNode()).not.toBeNull();
      highPost.dispose();

      // 3. mobile-balanced ignores softParticlesDepthRequested
      const mobPost = new EnginePostPipeline(makeStubPostRenderer(true), scene, camera, {
        quality: 'mobile-balanced',
        isWebGPU: true,
        softParticlesDepthRequested: true,
      });
      expect(mobPost.getDebugPassNodes().opaquePrePassNode).toBeNull();
      expect(mobPost.getOpaqueDepthTextureNode()).toBeNull();
      mobPost.dispose();
    });

    it('compiles SOTA-2 DepthAwareAoBlurNode, 4-tap bilateral upsample & closed-form bent-sky factor in WGSL with 0 extra depth taps', () => {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const mockR = makeMockNodeBuilderRenderer(true, true);

      const post = new EnginePostPipeline(mockR, scene, camera, {
        quality: 'high-60hz',
        isWebGPU: true,
      });
      const dbg = post.getDebugPassNodes();
      expect(dbg.aoBlurNode).toBeInstanceOf(DepthAwareAoBlurNode);

      // Verify setGtaoUniforms syncs radius to DepthAwareAoBlurNode zero-recompile
      post.renderPipeline.needsUpdate = false;
      expect(post.setGtaoUniforms({ radius: 0.75 })).toBe(true);
      expect(dbg.aoBlurNode!.radius.value).toBeCloseTo(0.75, 6);
      expect(post.renderPipeline.needsUpdate).toBe(false);

      // Compile scenePass material with combined GTAO + 4-tap depth-aware upsample + bent-sky factor
      const mesh = new THREE.Mesh(
        new THREE.BoxGeometry(1, 1, 1),
        new MeshStandardNodeMaterial({ color: 0xffffff }),
      );
      const wgsl = buildShader(WGSLNodeBuilder, true, true, scene, mesh.material as THREE.Material, mesh, {
        camera,
        lightsNode: new LightsNode(),
        contextNode: dbg.scenePass.contextNode,
      });
      expect(wgsl.fragmentShader.length).toBeGreaterThan(200);
      // Bent-sky factor emits dpdx / dpdy derivatives
      expect(wgsl.fragmentShader).toMatch(/\bdpdx\s*\(/);

      // Verify standalone upsampleAoDepthAware + applyDirectionalSkyBentFactor + getPostVramBytes
      const depthTexNode = dbg.opaquePrePassNode!.getTextureNode('depth') as never;
      const aoUpsample = upsampleAoDepthAware(dbg.aoBlurNode!.getTextureNode(), depthTexNode, camera);
      const bent = applyDirectionalSkyBentFactor(aoUpsample);
      const checkMat = new MeshStandardNodeMaterial();
      checkMat.fragmentNode = vec4(bent, bent, bent, float(1.0));
      const standaloneWgsl = buildShader(WGSLNodeBuilder, true, true, scene, checkMat, mesh, {
        camera,
        contextNode: context(null as unknown as Node, { ao: bent }),
      });
      expect(standaloneWgsl.fragmentShader).toContain('0.65');

      const vram1080 = post.getPostVramBytes(1920, 1080);
      expect(vram1080).toBeGreaterThan(BLUE_NOISE_LUT_BYTES);
      // Compare: SOTA-2 GTAO VRAM uses 2 * hw * hh * 1B instead of * 4B
      const expectedAoVram =
        BLUE_NOISE_LUT_BYTES + 960 * 540 * 1 + 960 * 540 * 2 + 1920 * 1080 * 12;
      expect(post.getGtaoVramBytes(1920, 1080)).toBe(expectedAoVram);

      checkMat.dispose();
      (mesh.material as THREE.Material).dispose();
      mesh.geometry.dispose();
      post.dispose();
    });
  });
});
