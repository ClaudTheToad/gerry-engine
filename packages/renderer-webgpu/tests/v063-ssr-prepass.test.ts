import * as THREE from 'three';
import {
  GLSLNodeBuilder,
  LightsNode,
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  WGSLNodeBuilder,
  WebGPURenderer,
  type Node,
} from 'three/webgpu';
import { float, texture, uv, vec4 } from 'three/tsl';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { LOOK_DEV_PRESETS } from '../src/look.js';
import {
  EngineHiZSsrNode,
  EngineOpaquePrePassNode,
  EnginePostPipeline,
  EngineRenderer,
  HiZPyramidSystem,
  PREV_HDR_DEFAULT_JUMP_METERS,
  PREV_HDR_DEFAULT_MAX_LUMINANCE,
  PREV_HDR_DEFAULT_MIN_FWD_DOT,
  PREV_HDR_MIP_COUNT,
  PrevHdrPyramidNode,
  SSR_DEFAULT_INTENSITY,
  SSR_DEFAULT_MAX_DISTANCE,
  SSR_DEFAULT_MAX_ROUGHNESS,
  SSR_DEFAULT_MAX_STEPS,
  SSR_DEFAULT_THICKNESS,
  SSR_FALLBACK_BINARY_STEPS,
  SSR_FALLBACK_MARCH_STEPS,
  SSR_ROUGHNESS_FADE_START,
  clampHdrFireflyCpu,
  computeSsrConeMipCpu,
  createEngineHiZSsr,
  createPrevHdrPyramid,
  evaluatePrevHdrCameraTransitionCpu,
  evaluateSsrRayBudgetCpu,
  upsampleSsrBilateralWeightCpu,
  upsampleSsrDepthAware,
  type SharedHiZPyramidView,
} from '../src/index.js';

beforeAll(async () => {
  await EnginePostPipeline.preloadPassesAsync({
    smaa: true,
    godrays: true,
    ssr: true,
    ssilvb: true,
  });
});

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

function makeMockNodeBuilderRenderer(
  isWebGPU: boolean,
  reversedDepthBuffer = true,
  opts?: {
    readonly features?: readonly string[];
    readonly compatibilityMode?: boolean;
  },
) {
  const r = new WebGPURenderer({
    canvas: createHeadlessCanvas(),
    forceWebGL: !isWebGPU,
    reversedDepthBuffer,
    outputBufferType: THREE.HalfFloatType,
  });
  const featureSet = new Set(opts?.features ?? []);
  const hasFeat = (name: string) => (opts?.features ? featureSet.has(name) : true);
  const realBackend = (r as unknown as { backend: Record<string, unknown> }).backend;

  (
    r as unknown as {
      _initialized: boolean;
      hasFeature: (name: string) => boolean;
      _bindings: unknown;
    }
  )._initialized = true;
  (r as unknown as { hasFeature: (name: string) => boolean }).hasFeature = hasFeat;
  (r as unknown as { _bindings: unknown })._bindings = {
    getSharedBindGroup: (bg: unknown) => bg,
  };

  realBackend.hasFeature = hasFeat;
  realBackend.compatibilityMode = opts?.compatibilityMode ?? false;
  realBackend.utils = {
    getTextureSampleData: () => ({
      filterable: true,
      sampleType: 'float',
      primarySamples: 1,
    }),
  };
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
    readonly camera?: THREE.Camera;
    readonly lightsNode?: LightsNode;
    readonly contextNode?: unknown;
    readonly mrt?: unknown;
    readonly renderTarget?: THREE.RenderTarget;
    readonly features?: readonly string[];
  },
): { vertexShader: string; fragmentShader: string } {
  const camera = options?.camera ?? new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
  const mockR = makeMockNodeBuilderRenderer(isWebGPU, reversedDepthBuffer, {
    features: options?.features,
  });
  if (options?.mrt !== undefined) {
    vi.spyOn(mockR, 'getMRT').mockReturnValue(options.mrt as never);
    vi.spyOn(mockR, 'getRenderTarget').mockReturnValue(
      (options.renderTarget ?? {
        textures: [{ name: 'output' }, { name: 'velocity' }],
        texture: { name: 'output' },
      }) as never,
    );
  }

  const builder = new BuilderCls(mesh, mockR as never) as unknown as {
    scene: THREE.Scene;
    material: THREE.Material;
    camera: THREE.Camera;
    lightsNode: LightsNode;
    fogNode: unknown;
    context: Record<string, unknown>;
    build: () => void;
    vertexShader: string;
    fragmentShader: string;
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

async function initMockEngineRenderer(opts?: {
  isWebGPU?: boolean;
  quality?: 'competitive-120hz' | 'high-60hz' | 'mobile-balanced';
  compatMode?: boolean;
}) {
  const isWebGPU = opts?.isWebGPU ?? true;
  const eng = new EngineRenderer({
    canvas: createHeadlessCanvas(),
    width: 1280,
    height: 720,
    forceWebGL: !isWebGPU,
    quality: opts?.quality ?? 'high-60hz',
    enablePostProcessing: true,
    enableHud: false,
    buildDefaultStaticArena: false,
  });

  if (isWebGPU) {
    (eng.renderer as unknown as { backend: Record<string, unknown> }).backend = {
      isWebGPUBackend: true,
      isWebGLBackend: false,
      compatibilityMode: opts?.compatMode ?? false,
    };
  }
  vi.spyOn(eng.renderer, 'init').mockResolvedValue(eng.renderer);
  vi.spyOn(eng.renderer, 'setPixelRatio').mockImplementation(() => {});
  vi.spyOn(eng.renderer, 'setSize').mockImplementation(() => {});
  vi.spyOn(eng.renderer, 'compileAsync').mockResolvedValue(undefined);
  vi.spyOn(eng.renderer, 'render').mockImplementation(() => {});
  (eng.renderer as unknown as { compute: ReturnType<typeof vi.fn> }).compute = vi.fn();

  await eng.init();
  return eng;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Gerry Engine v0.6.3 Track B — F2b Packed Pre-Pass, PrevHdrPyramid & Hi-Z SSR', () => {
  describe('1. Packed `opaquePrePassNode` (OctNormal.rg + Roughness.b + Metalness.a)', () => {
    it('enforces NearestFilter on output, packs PBR + MeshBasicNodeMaterial (r=1, m=0), feeds decoded normals to GTAONode, and stays active for gtao:false && ssr:true', () => {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const mockR = makeMockNodeBuilderRenderer(true, true);

      // 1. gtao: true, ssr: true -> packed prepass with NearestFilter
      const post = new EnginePostPipeline(mockR, scene, camera, {
        quality: 'high-60hz',
        isWebGPU: true,
        enableGtao: true,
        enableSsr: true,
      });
      const dbg = post.getDebugPassNodes();
      const prePass = dbg.opaquePrePassNode as EngineOpaquePrePassNode;
      expect(prePass).toBeInstanceOf(EngineOpaquePrePassNode);

      const packedOutTex = prePass.getTexture('output');
      expect(packedOutTex.format).toBe(THREE.RGBAFormat);
      expect(packedOutTex.type).toBe(THREE.HalfFloatType);
      expect(packedOutTex.minFilter).toBe(THREE.NearestFilter);
      expect(packedOutTex.magFilter).toBe(THREE.NearestFilter);
      expect(packedOutTex.generateMipmaps).toBe(false);

      // Verify MeshStandardNodeMaterial and MeshBasicNodeMaterial compile against prePass MRT
      const geom = new THREE.BoxGeometry(1, 1, 1);
      const pbrMat = new MeshStandardNodeMaterial();
      pbrMat.roughnessNode = float(0.37);
      pbrMat.metalnessNode = float(0.81);
      const pbrMesh = new THREE.Mesh(geom, pbrMat);
      const pbrWgsl = buildShader(WGSLNodeBuilder, true, true, scene, pbrMat, pbrMesh, {
        camera,
        mrt: prePass.getMRT(),
        renderTarget: prePass.renderTarget,
      });
      expect(pbrWgsl.fragmentShader).toContain('@location( 0 )');
      expect(pbrWgsl.fragmentShader).toContain('0.37');
      expect(pbrWgsl.fragmentShader).toContain('0.81');

      const basicMat = new MeshBasicNodeMaterial({ color: 0xffffff });
      const basicMesh = new THREE.Mesh(geom, basicMat);
      const basicWgsl = buildShader(WGSLNodeBuilder, true, true, scene, basicMat, basicMesh, {
        camera,
        mrt: prePass.getMRT(),
        renderTarget: prePass.renderTarget,
      });
      // Unlit MeshBasicNodeMaterial emits vec4(packedNormal, 1.0, 0.0)
      expect(basicWgsl.fragmentShader).toMatch(/1\.0,\s*0\.0\s*\)/);

      // Verify GTAONode receives unpacked octahedral normal (SampleNode) and compiles cleanly
      expect(dbg.aoNode).not.toBeNull();
      expect(dbg.aoNode!.normalNode).not.toBeNull();
      const aoInternal = dbg.aoNode as unknown as {
        _material: THREE.Material;
      };
      const pipeAny = post.renderPipeline as unknown as {
        _update: () => void;
        _quadMesh: THREE.Mesh;
      };
      pipeAny._update();
      buildShader(
        WGSLNodeBuilder,
        true,
        true,
        scene,
        pipeAny._quadMesh.material as THREE.Material,
        pipeAny._quadMesh,
        { camera },
      );
      if (aoInternal._material) {
        const aoWgsl = buildShader(
          WGSLNodeBuilder,
          true,
          true,
          scene,
          aoInternal._material,
          pipeAny._quadMesh,
          { camera },
        );
        expect(aoWgsl.fragmentShader.length).toBeGreaterThan(200);
      }

      // 2. Toggle GTAO OFF while SSR stays ON -> needNormals & packed MRT stay active!
      expect(post.setGtaoEnabled(false)).toBe(true);
      expect(post.isGtaoEnabled).toBe(false);
      expect(post.isSsrEnabled).toBe(true);
      const preAfter = post.getDebugPassNodes().opaquePrePassNode!;
      expect(preAfter).not.toBeNull();
      expect(preAfter.getMRT()).not.toBeNull();
      expect(preAfter.getTexture('output').minFilter).toBe(THREE.NearestFilter);
      expect((post as unknown as { opaquePrePassHasNormals: boolean }).opaquePrePassHasNormals).toBe(
        true,
      );
      post.dispose();

      // 3. Direct construction with gtao: false && ssr: true
      const ssrOnlyPost = new EnginePostPipeline(mockR, scene, camera, {
        quality: 'high-60hz',
        isWebGPU: true,
        enableGtao: false,
        enableSsr: true,
      });
      expect(ssrOnlyPost.isGtaoEnabled).toBe(false);
      expect(ssrOnlyPost.isSsrEnabled).toBe(true);
      expect(
        (ssrOnlyPost as unknown as { opaquePrePassHasNormals: boolean }).opaquePrePassHasNormals,
      ).toBe(true);
      expect(ssrOnlyPost.getDebugPassNodes().opaquePrePassNode!.getMRT()).not.toBeNull();
      ssrOnlyPost.dispose();

      pbrMat.dispose();
      basicMat.dispose();
      geom.dispose();
    });
  });

  describe('2. `PrevHdrPyramidNode` (`t-1` 5-Mip HDR Pyramid)', () => {
    it('uses plain texture(sceneOutput) (no PassTextureNode cycle), silently falls back from rg11b10ufloat-renderable:false to RGBA16F with 0 warnings/errors, and checks Karis firefly clamp + uHistoryValid resets', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      camera.position.set(0, 2, 10);
      camera.lookAt(0, 2, 0);
      camera.updateMatrixWorld(true);

      const srcTex = new THREE.DataTexture(new Uint16Array(4), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType);
      srcTex.needsUpdate = true;

      // 1. Supported rg11b10ufloat-renderable -> RGBFormat + UnsignedInt101111Type (4 B/px)
      const rRg11 = makeMockNodeBuilderRenderer(true, true, {
        features: ['rg11b10ufloat-renderable'],
      });
      const pyrRg11 = createPrevHdrPyramid(srcTex, { renderer: rRg11 });
      expect(pyrRg11.mipCount).toBe(PREV_HDR_MIP_COUNT);
      expect(pyrRg11.isUsingRg11b10UFloat).toBe(true);
      expect(pyrRg11.mipRenderTargets[0]!.texture.format).toBe(THREE.RGBFormat);
      expect(pyrRg11.mipRenderTargets[0]!.texture.type).toBe(THREE.UnsignedInt101111Type);
      expect(pyrRg11.getVramBytes(1920, 1080)).toBeLessThan(
        createPrevHdrPyramid(srcTex, {
          renderer: makeMockNodeBuilderRenderer(true, true, { features: [] }),
        }).getVramBytes(1920, 1080),
      );

      // Plain TextureNode check (must NOT be PassTextureNode)
      const sourceTexNode = (pyrRg11 as unknown as { _sourceTexNode: { isPassTextureNode?: boolean } })
        ._sourceTexNode;
      expect(sourceTexNode.isPassTextureNode).not.toBe(true);
      pyrRg11.dispose();

      // 2. Unsupported rg11b10ufloat-renderable -> silent RGBA16F fallback, 0 console.warn/error
      const rFallback = makeMockNodeBuilderRenderer(true, true, { features: [] });
      const pyrFb = createPrevHdrPyramid(srcTex, { renderer: rFallback });
      expect(pyrFb.isUsingRg11b10UFloat).toBe(false);
      expect(pyrFb.mipRenderTargets[0]!.texture.format).toBe(THREE.RGBAFormat);
      expect(pyrFb.mipRenderTargets[0]!.texture.type).toBe(THREE.HalfFloatType);

      // Compile Mip 0, downsample mips, and sampleAtLod in WGSL
      const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new MeshStandardNodeMaterial());
      const sampleMat = new MeshStandardNodeMaterial();
      sampleMat.fragmentNode = vec4(
        pyrFb.sampleAtLod(uv(), pyrFb.uHistoryValid),
        1.0,
      ) as unknown as Node<'vec4'>;
      const sampleWgsl = buildShader(WGSLNodeBuilder, true, true, scene, sampleMat, quad, {
        camera,
        features: [],
      });
      expect(sampleWgsl.fragmentShader).toContain('textureSampleLevel');
      expect(sampleWgsl.fragmentShader).not.toMatch(/\btextureSample\s*\(/);
      expect(pyrFb.isSetupComplete).toBe(true);

      const mip0Mat = (pyrFb as unknown as { _mip0Material: THREE.Material })._mip0Material;
      const mip0Wgsl = buildShader(WGSLNodeBuilder, true, true, scene, mip0Mat, quad, {
        camera,
        features: [],
      });
      expect(mip0Wgsl.fragmentShader).toContain('0.125');
      expect(mip0Wgsl.fragmentShader).toContain('0.5');

      // 3. uHistoryValid resets: Frame 0 -> 0; capture -> 1; resize -> 0; jump >10m -> 0; dot <0.2 -> 0
      expect(pyrFb.isHistoryValid).toBe(false);
      expect(pyrFb.uHistoryValid.value).toBe(0);
      expect(pyrFb.beginFrame(camera)).toBe(false);

      // Spy on real WebGPURenderer prototype methods so RendererUtils.resetRendererState works cleanly
      (rFallback as unknown as { hasFeature: (f: string) => boolean }).hasFeature = () => false;
      vi.spyOn(rFallback, 'setRenderTarget').mockImplementation(() => {});
      vi.spyOn(rFallback, 'setMRT').mockImplementation(() => rFallback);
      vi.spyOn(rFallback, 'setScissorTest').mockImplementation(() => {});
      vi.spyOn(rFallback, 'setClearColor').mockImplementation(() => {});
      vi.spyOn(rFallback, 'getDrawingBufferSize').mockImplementation((v: THREE.Vector2) =>
        v.set(1280, 720),
      );
      vi.spyOn(rFallback, 'render').mockImplementation(() => {});
      vi.spyOn(rFallback, 'renderObject').mockImplementation(() => {});
      const captureRenderer = rFallback;

      // Explicit sourceWidth/sourceHeight decouples TAAU 1.0x capture invSize from inW x inH mip budget
      expect(pyrFb.capture(captureRenderer, camera, srcTex, 960, 540, 1280, 720)).toBe(true);
      expect(pyrFb.mipRenderTargets[0]!.width).toBe(480);
      expect(pyrFb.mipRenderTargets[0]!.height).toBe(270);
      const sourceInv = (pyrFb as unknown as { _sourceInvSize: { value: THREE.Vector2 } })._sourceInvSize.value;
      expect(sourceInv.x).toBeCloseTo(1 / 1280, 6);
      expect(sourceInv.y).toBeCloseTo(1 / 720, 6);

      // Capture Frame 0 -> continuous Frame 1 passes beginFrame()
      expect(pyrFb.capture(captureRenderer, camera, srcTex, 1280, 720)).toBe(true);
      expect(pyrFb.hasCapturedFrame).toBe(true);
      expect(pyrFb.beginFrame(camera)).toBe(true);
      expect(pyrFb.uHistoryValid.value).toBe(1);

      // Camera move <= 10m keeps history valid
      camera.position.set(0, 2, 10 - (PREV_HDR_DEFAULT_JUMP_METERS - 1.0));
      expect(pyrFb.beginFrame(camera)).toBe(true);

      // Camera teleport > 10m invalidates history
      camera.position.set(0, 2, 10 - (PREV_HDR_DEFAULT_JUMP_METERS + 1.0));
      expect(pyrFb.beginFrame(camera)).toBe(false);
      expect(pyrFb.uHistoryValid.value).toBe(0);

      // Re-capture at new pose, then rotate >80 deg (dot < 0.2) -> invalidates history
      expect(pyrFb.capture(captureRenderer, camera, srcTex, 1280, 720)).toBe(true);
      expect(pyrFb.beginFrame(camera)).toBe(true);
      camera.lookAt(50, 2, camera.position.z); // 90-deg turn -> dot ~ 0 < 0.2
      expect(pyrFb.beginFrame(camera)).toBe(false);
      expect(pyrFb.uHistoryValid.value).toBe(0);

      // Resize invalidates history
      expect(pyrFb.capture(captureRenderer, camera, srcTex, 1280, 720)).toBe(true);
      expect(pyrFb.isHistoryValid).toBe(true);
      expect(pyrFb.setSize(1920, 1080)).toBe(true);
      expect(pyrFb.isHistoryValid).toBe(false);
      expect(pyrFb.uHistoryValid.value).toBe(0);

      expect(warnSpy).not.toHaveBeenCalled();
      expect(errSpy).not.toHaveBeenCalled();

      // 4. Karis firefly clamp & camera transition CPU parity
      const unClamped = clampHdrFireflyCpu([4, 2, 1], PREV_HDR_DEFAULT_MAX_LUMINANCE);
      expect(unClamped).toEqual([4, 2, 1]);

      const clamped = clampHdrFireflyCpu([240, 120, 60], PREV_HDR_DEFAULT_MAX_LUMINANCE);
      const clampedLuma = 0.2126 * clamped[0] + 0.7152 * clamped[1] + 0.0722 * clamped[2];
      expect(clampedLuma).toBeCloseTo(PREV_HDR_DEFAULT_MAX_LUMINANCE, 4);
      expect(clamped[0] / clamped[1]).toBeCloseTo(2.0, 4); // Hue preserved

      expect(
        evaluatePrevHdrCameraTransitionCpu(
          true,
          [0, 0, 0],
          [0, 0, -1],
          [PREV_HDR_DEFAULT_JUMP_METERS + 0.1, 0, 0],
          [0, 0, -1],
        ).valid,
      ).toBe(false);
      expect(
        evaluatePrevHdrCameraTransitionCpu(
          true,
          [0, 0, 0],
          [0, 0, -1],
          [0, 0, 0],
          [1, 0, 0], // dot = 0 < PREV_HDR_DEFAULT_MIN_FWD_DOT (0.2)
        ).valid,
      ).toBe(false);
      expect(PREV_HDR_DEFAULT_MIN_FWD_DOT).toBe(0.2);

      quad.geometry.dispose();
      (quad.material as THREE.Material).dispose();
      sampleMat.dispose();
      pyrFb.dispose();
      srcTex.dispose();
    });
  });

  describe('3. `EngineHiZSsrNode`, `upsampleSsrDepthAware`, CPU Refs, VRAM & Presets', () => {
    it('compiles WGSL & GLSL across r32float Hi-Z, packed rg32float Hi-Z, fallback 20+4, camera vs velocity reprojection, and upsampleSsrDepthAware', () => {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new MeshStandardNodeMaterial());

      const depthTex = new THREE.DepthTexture(1280, 720);
      const prePassTex = new THREE.DataTexture(new Uint16Array(4), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType);
      const velTex = new THREE.DataTexture(new Uint16Array(2), 1, 1, THREE.RGFormat, THREE.HalfFloatType);
      const sceneTex = new THREE.DataTexture(new Uint16Array(4), 1, 1, THREE.RGBAFormat, THREE.HalfFloatType);
      const depthNode = texture(depthTex);
      const prePassNode = texture(prePassTex);
      const velNode = texture(velTex);
      const prevHdr = createPrevHdrPyramid(sceneTex);

      // 3a. WGSL with Core r32float Hi-Z + pure camera reprojection (velocityNode = null)
      const hiz = new HiZPyramidSystem({ reversedDepthBuffer: true });
      hiz.acquireNearPyramidConsumer('ssr');
      hiz.setSize(1280, 720);
      const ssrCore = createEngineHiZSsr(depthNode, prePassNode, prevHdr, camera, {
        hiZPyramid: hiz,
      });
      const wrapMat = new MeshStandardNodeMaterial();
      wrapMat.fragmentNode = upsampleSsrDepthAware(
        ssrCore.getTextureNode(),
        depthNode,
        prePassNode,
        camera,
      );
      const wrapWgsl = buildShader(WGSLNodeBuilder, true, true, scene, wrapMat, quad, { camera });
      expect(wrapWgsl.fragmentShader).toContain('textureLoad');
      expect(ssrCore.isHiZActive).toBe(true);

      const ssrCoreWgsl = buildShader(WGSLNodeBuilder, true, true, scene, ssrCore.material, quad, {
        camera,
      });
      expect(ssrCoreWgsl.fragmentShader).toContain('textureLoad');
      expect(ssrCoreWgsl.fragmentShader).toContain('textureSampleLevel');
      expect(ssrCoreWgsl.fragmentShader).not.toMatch(/\btextureSample\s*\(/);

      // 3b. WGSL with packed rg32float dual Hi-Z + optional velocityNode reprojection
      const packedDualTex = new THREE.DataTexture(new Float32Array(2), 1, 1, THREE.RGFormat, THREE.FloatType);
      const packedView: SharedHiZPyramidView = {
        hiZFar: null,
        hiZNear: null,
        packedDualTexture: packedDualTex as never,
        isPackedDual: true,
        width: 640,
        height: 360,
        fullWidth: 1280,
        fullHeight: 720,
        mipCount: 10,
        reversedDepthBuffer: true,
        nearActive: true,
        farChannelIndex: 0,
        nearChannelIndex: 1,
      };
      ssrCore.setHiZPyramid(null);
      ssrCore.setHiZView(packedView);
      ssrCore.setVelocityNode(velNode);
      const ssrPackedVelWgsl = buildShader(
        WGSLNodeBuilder,
        true,
        true,
        scene,
        ssrCore.material,
        quad,
        { camera },
      );
      expect(ssrPackedVelWgsl.fragmentShader).toContain('.y');
      expect(ssrPackedVelWgsl.fragmentShader).toContain('.xy');
      expect(ssrPackedVelWgsl.fragmentShader).toContain('textureLoad');
      expect(ssrPackedVelWgsl.fragmentShader).not.toMatch(/\btextureSample\s*\(/);

      // 3c. Fallback 20+4 (hiZView = null) in WGSL AND GLSL (Rev-Z & Std-Z) + upsampleSsrDepthAware GLSL
      for (const [BuilderCls, isWebGPU, reversed] of [
        [WGSLNodeBuilder, true, true],
        [GLSLNodeBuilder, false, true],
        [GLSLNodeBuilder, false, false],
      ] as const) {
        const ssrFb = new EngineHiZSsrNode(depthNode, prePassNode, prevHdr, camera);
        const fbWrapMat = new MeshStandardNodeMaterial();
        fbWrapMat.fragmentNode = upsampleSsrDepthAware(
          ssrFb.getTextureNode(),
          depthNode,
          prePassNode,
          camera,
        );
        const fbWrapShader = buildShader(BuilderCls, isWebGPU, reversed, scene, fbWrapMat, quad, {
          camera,
        });
        expect(fbWrapShader.fragmentShader.length).toBeGreaterThan(200);
        expect(ssrFb.isHiZActive).toBe(false);

        const fbShader = buildShader(BuilderCls, isWebGPU, reversed, scene, ssrFb.material, quad, {
          camera,
        });
        expect(fbShader.fragmentShader).toContain(`i < ${SSR_FALLBACK_MARCH_STEPS}`);
        expect(fbShader.fragmentShader).toContain(`i < ${SSR_FALLBACK_BINARY_STEPS}`);
        fbWrapMat.dispose();
        ssrFb.dispose();
      }

      wrapMat.dispose();
      ssrCore.dispose();
      hiz.dispose();
      prevHdr.dispose();
      depthTex.dispose();
      prePassTex.dispose();
      velTex.dispose();
      sceneTex.dispose();
      packedDualTex.dispose();
      quad.geometry.dispose();
      (quad.material as THREE.Material).dispose();
    });

    it('validates CPU cone-mip, roughness gate [0.35, 0.48], bilateral upsample, and getPostVramBytes()', () => {
      expect(SSR_DEFAULT_INTENSITY).toBe(1.0);
      expect(SSR_DEFAULT_MAX_DISTANCE).toBe(24.0);
      expect(SSR_DEFAULT_MAX_ROUGHNESS).toBe(0.48);
      expect(SSR_ROUGHNESS_FADE_START).toBe(0.35);
      expect(SSR_DEFAULT_THICKNESS).toBe(0.18);
      expect(SSR_DEFAULT_MAX_STEPS).toBe(28);

      // Roughness gate [0.35, 0.48]
      const mirror = evaluateSsrRayBudgetCpu(0.05, 0.48, 28, true);
      expect(mirror.active).toBe(true);
      expect(mirror.roughnessFade).toBe(1.0);
      expect(mirror.maxSteps).toBe(28);

      const fadeStart = evaluateSsrRayBudgetCpu(0.35, 0.48, 28, true);
      expect(fadeStart.roughnessFade).toBeCloseTo(1.0, 6);

      const midRough = evaluateSsrRayBudgetCpu(0.415, 0.48, 28, true);
      expect(midRough.active).toBe(true);
      expect(midRough.roughnessFade).toBeGreaterThan(0.1);
      expect(midRough.roughnessFade).toBeLessThan(0.9);

      const roughCut = evaluateSsrRayBudgetCpu(0.5, 0.48, 28, true);
      expect(roughCut.active).toBe(false);
      expect(roughCut.roughnessFade).toBe(0.0);
      expect(roughCut.maxSteps).toBe(0);

      const fallbackBudget = evaluateSsrRayBudgetCpu(0.2, 0.48, 28, false);
      expect(fallbackBudget.maxSteps).toBe(SSR_FALLBACK_MARCH_STEPS);

      // Cone mip level
      const mipClose = computeSsrConeMipCpu(0.05, 2.0, 10.0, 1.3, 540);
      const mipFarRough = computeSsrConeMipCpu(0.45, 16.0, 10.0, 1.3, 540);
      expect(mipClose).toBe(0);
      expect(mipFarRough).toBeGreaterThan(1.0);
      expect(mipFarRough).toBeLessThanOrEqual(4.0);

      // Joint bilateral weight rejects large depth/roughness steps
      const wSame = upsampleSsrBilateralWeightCpu(0.25, 0.0, 0.0);
      const wDepthEdge = upsampleSsrBilateralWeightCpu(0.25, 2.0, 0.0);
      const wRoughEdge = upsampleSsrBilateralWeightCpu(0.25, 0.0, 0.4);
      expect(wSame).toBeCloseTo(0.25, 6);
      expect(wDepthEdge).toBeLessThan(0.01);
      expect(wRoughEdge).toBeLessThan(0.01);

      // Post-pipeline VRAM accounting includes HiZ + PrevHDR + SSR when SSR is ON
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      const mockR = makeMockNodeBuilderRenderer(true, true, { features: [] });
      const post = new EnginePostPipeline(mockR, scene, camera, {
        quality: 'high-60hz',
        isWebGPU: true,
        enableSsr: false,
      });
      const vramNoSsr = post.getPostVramBytes(1920, 1080);
      expect(post.setSsrEnabled(true)).toBe(true);
      const dbg = post.getDebugPassNodes();
      const ssrVram = dbg.ssrNode!.getVramBytes(1920, 1080);
      const prevHdrVram = dbg.prevHdrPyramid!.getVramBytes(1920, 1080);
      const hiZVram = dbg.hiZPyramid!.getVramBytes(1920, 1080);
      expect(ssrVram).toBe(960 * 540 * 8);
      expect(post.getPostVramBytes(1920, 1080)).toBe(vramNoSsr + ssrVram + prevHdrVram + hiZVram);
      post.dispose();
    });

    it('gates SSR hard-OFF on WebGL 2 / mobile-balanced / compatibilityMode and honors preset defaults (foundry-breach & neon-cyber ON, competitive-120hz gated)', async () => {
      // Preset schema defaults
      expect(LOOK_DEV_PRESETS['foundry-breach'].post.ssr?.enabled).toBe(true);
      expect(LOOK_DEV_PRESETS['neon-cyber'].post.ssr?.enabled).toBe(true);
      expect(LOOK_DEV_PRESETS['studio-clean'].post.ssr).toBeUndefined();

      // 1. EnginePostPipeline hard-OFF checks
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
      for (const cfg of [
        { quality: 'high-60hz' as const, isWebGPU: false, isCompatMode: false },
        { quality: 'mobile-balanced' as const, isWebGPU: true, isCompatMode: false },
        { quality: 'high-60hz' as const, isWebGPU: true, isCompatMode: true },
      ]) {
        const post = new EnginePostPipeline(
          makeMockNodeBuilderRenderer(cfg.isWebGPU, true, {
            compatibilityMode: cfg.isCompatMode,
          }),
          scene,
          camera,
          { ...cfg, enableSsr: true },
        );
        expect(post.isSsrEnabled).toBe(false);
        expect(post.getDebugPassNodes().ssrNode).toBeNull();
        expect(post.setSsrEnabled(true)).toBe(false);
        post.dispose();
      }

      // 2. EngineRenderer tier & preset gating
      const gpuHigh = await initMockEngineRenderer({ isWebGPU: true, quality: 'high-60hz' });
      gpuHigh.applyLookDev({ preset: 'foundry-breach' });
      expect(gpuHigh.getRenderDiagnostics().ssrActive).toBe(true);
      gpuHigh.applyLookDev({ preset: 'studio-clean' });
      gpuHigh.applyLookDev({ preset: 'neon-cyber' });
      expect(gpuHigh.getRenderDiagnostics().ssrActive).toBe(true);
      await gpuHigh.dispose();

      // competitive-120hz gates SSR OFF by default even on foundry-breach until explicit override
      const gpuComp = await initMockEngineRenderer({
        isWebGPU: true,
        quality: 'competitive-120hz',
      });
      gpuComp.applyLookDev({ preset: 'foundry-breach' });
      expect(gpuComp.getRenderDiagnostics().ssrActive).toBe(false);
      gpuComp.applyLookDev({ post: { ssr: { enabled: true } } });
      expect(gpuComp.getRenderDiagnostics().ssrActive).toBe(true);
      await gpuComp.dispose();

      // WebGL 2, mobile-balanced, compatibilityMode remain hard-OFF even under explicit override
      for (const opts of [
        { isWebGPU: false, quality: 'high-60hz' as const },
        { isWebGPU: true, quality: 'mobile-balanced' as const },
        { isWebGPU: true, quality: 'high-60hz' as const, compatMode: true },
      ]) {
        const eng = await initMockEngineRenderer(opts);
        eng.applyLookDev({ preset: 'foundry-breach', post: { ssr: { enabled: true } } });
        expect(eng.getRenderDiagnostics().ssrActive).toBe(false);
        await eng.dispose();
      }
    });
  });
});
