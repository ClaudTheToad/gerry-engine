import * as THREE from 'three';
import {
  PMREMGenerator,
  WebGPURenderer,
  type MeshStandardNodeMaterial,
} from 'three/webgpu';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import {
  RENDER_ANIM_MAX_INSTANCES,
  RENDER_INSTANCE_RECORD_BYTES,
  RENDER_MAX_BUCKETS,
  RENDER_MAX_INSTANCES,
} from '@gerry-engine/abi';
import { AssetStreamer } from './asset-streamer.js';
import { DebugDrawOverlay } from './debug-draw.js';
import {
  HeroSkinningManager,
  type HeroArchetypeDescriptor,
} from './hero-skinning.js';
import { NavDebugOverlay, type NavDebugLayerOptions } from './nav-debug.js';
import { EnginePostPipeline } from './post-pipeline.js';
import {
  ProceduralPbrAssetCatalog,
  createProceduralEnvironmentTexture,
} from './procedural-pbr-assets.js';
import {
  CollisionDebugOverlay,
  StaticArchitectureBuilder,
  createDefaultStressArenaSpecs,
} from './static-architecture.js';
import { ZeroGcTelemetryHud } from './telemetry-hud.js';
import {
  createCohortShell,
  createDualTierAnimStorageResources,
  createDualTierStorageResources,
  packCohortKey,
  type CohortShellHandle,
  type DualTierAnimStorageResources,
  type DualTierStorageResources,
} from './tsl-cohort-material.js';
import {
  validateIndexedVatGeometry,
  type VatMaterialBinding,
} from './tsl-vat.js';
import type {
  BucketDrawCommand,
  EngineRendererOptions,
  HudTelemetrySnapshot,
  PbrMaterialSpec,
  QualityPreset,
  RenderBackendKind,
  StaticBlockSpec,
  WasmRenderSyncResult,
} from './types.js';
import { WasmRenderArenaSync } from './wasm-arena-sync.js';

/**
 * SOTA Dual-Tier WebGPU / WebGL 2 Engine Renderer (`three@0.188.0` / `r188`).
 *
 * Designed to execute identically on an `OffscreenCanvas` inside the Dedicated Engine Worker
 * (Mode A) or an `HTMLCanvasElement` on the Main Thread (Mode B):
 * - Native Reversed-Z (`reversedDepthBuffer: true`) + `HalfFloatType` HDR + `AgXToneMapping`
 * - CSM directional shadows (`CSMShadowNode`) + procedural Split-Sum `PMREMGenerator` IBL
 * - `THREE.BatchedMesh` static architecture (400m ground, 16 acoustic pillars, occlusion chamber)
 * - Reconciled `THREE.Mesh` + `THREE.InstancedBufferGeometry` dynamic cohorts (`#17`) pulling
 *   32-byte `RenderInstanceRecord`s from Wasm linear memory via `StorageBufferAttribute(..., 4)`
 *   on WebGPU and an engine-owned `2048 x 64` `RGBA32F DataTexture` (`texelFetch`) on WebGL 2
 * - `THREE.RenderPipeline` post-processing (`pass` -> `bloom` -> `renderOutput` AgX -> `fxaa`)
 * - Zero-GC Tier-2 bitmap telemetry & crosshair HUD pass
 */
export class EngineRenderer {
  public readonly scene = new THREE.Scene();
  public readonly camera: THREE.PerspectiveCamera;
  public readonly renderer: WebGPURenderer;
  public readonly catalog: ProceduralPbrAssetCatalog;
  public readonly staticArchitecture = new StaticArchitectureBuilder();
  public readonly heroSkinning = new HeroSkinningManager(this.scene);
  public readonly collisionDebug = new CollisionDebugOverlay();
  public readonly navDebug = new NavDebugOverlay();
  public readonly debugDraw = new DebugDrawOverlay();
  public readonly streamer: AssetStreamer;
  public readonly arenaSync = new WasmRenderArenaSync(
    RENDER_MAX_INSTANCES,
    RENDER_MAX_BUCKETS,
  );

  private readonly options: EngineRendererOptions;
  private readonly quality: QualityPreset;
  private width: number;
  private height: number;
  private pixelRatio: number;

  private initialized = false;
  private deviceLost = false;
  private backendKind: RenderBackendKind;
  private storageResources: DualTierStorageResources | null = null;
  private animStorageResources: DualTierAnimStorageResources | null = null;
  private postPipeline: EnginePostPipeline | null = null;
  private hud: ZeroGcTelemetryHud | null = null;

  private hemiLight: THREE.HemisphereLight | null = null;
  private sunLight: THREE.DirectionalLight | null = null;
  private csmShadowNode: CSMShadowNode | null = null;
  private iblRenderTarget: THREE.RenderTarget | null = null;
  private shadowCascades = 2;
  private shadowMapSize = 2048;
  private csmMaxFar = 180;
  private csmLightMargin = 80;
  /**
   * Three.js r188 `Renderer._onDeviceLost` permanently latches `_isDeviceLost = true` and
   * `WebGLBackend` does not rebuild destroyed GL textures/VAOs/programs on `webglcontextrestored`.
   * Keep `deviceLost = true` so we never issue `gl.texSubImage2D` against stale GL handles,
   * reset arena GPU bindings, and notify the host with `requiresReinit: true` so it can perform
   * a clean full renderer teardown + recreation.
   */
  private readonly boundContextRestored = (): void => {
    this.deviceLost = true;
    this.arenaSync.resetGpuTargets();
    this.options.onContextRestored?.({
      api: this.backendKind,
      requiresReinit: true,
    });
  };

  private readonly cohortShells = new Map<number, CohortShellHandle[]>();
  private readonly cohortShadowPolicy = new Map<
    number,
    { readonly castShadow?: boolean; readonly receiveShadow?: boolean }
  >();
  private readonly activeShellsPrevFrame: CohortShellHandle[] = [];
  private readonly bucketCursorByKey = new Map<number, number>();
  private readonly deviceLostSyncResult: WasmRenderSyncResult = {
    frameIndex: 0,
    interpAlpha: 0,
    visibleInstanceCount: 0,
    activeBucketCount: 0,
    bufferRebound: false,
    uploadedBytes: 0,
    activeWebGL2Rows: 0,
    cameraPosition: [0, 0, 0],
    cameraFar: 1000,
    cameraQuat: [0, 0, 0, 1],
  };
  private readonly scratchBucket: BucketDrawCommand = {
    meshId: 0,
    materialId: 0,
    firstInstance: 0,
    instanceCount: 0,
  };

  constructor(options: EngineRendererOptions) {
    this.options = options;
    this.quality = options.quality ?? 'competitive-120hz';
    this.backendKind = options.forceWebGL ? 'webgl2' : 'webgpu';
    this.width = Math.max(1, Math.floor(options.width));
    this.height = Math.max(1, Math.floor(options.height));
    this.pixelRatio = options.pixelRatio ?? 1;

    const enablePost = options.enablePostProcessing ?? true;
    const antialias = options.antialias ?? !enablePost;

    this.camera = new THREE.PerspectiveCamera(
      75,
      this.width / this.height,
      0.1,
      1200,
    );
    this.camera.position.set(0, 6, 26);

    this.renderer = new WebGPURenderer({
      canvas: options.canvas as HTMLCanvasElement,
      forceWebGL: options.forceWebGL ?? false,
      reversedDepthBuffer: options.reversedDepthBuffer ?? true,
      antialias,
      alpha: false,
      stencil: false,
      powerPreference: 'high-performance',
      outputBufferType: THREE.HalfFloatType,
    });

    this.catalog = new ProceduralPbrAssetCatalog(128);
    this.streamer = new AssetStreamer({
      maxTextureVramBytes: options.maxTextureVramBytes,
      maxConcurrentLoads: options.ktx2WorkerLimit,
      baseUrl: options.baseUrl,
      basisTranscoderPath: options.transcoderPath,
    });

    // Hook unified Three.js r188 GPU device-loss & uncaptured error callbacks (WebGPU + WebGL 2)
    const rendererHooks = this.renderer as unknown as {
      onDeviceLost?: (info: { api?: string; message?: string; reason?: string | null }) => void;
      onError?: (info: { api?: string; type?: string; message?: string }) => void;
    };
    const defaultDeviceLost = rendererHooks.onDeviceLost?.bind(this.renderer);
    rendererHooks.onDeviceLost = (info) => {
      this.deviceLost = true;
      this.arenaSync.resetGpuTargets();
      defaultDeviceLost?.(info);
      const api = info?.api ?? this.backendKind;
      const reason = info?.reason ?? null;
      this.options.onDeviceLost?.({
        api,
        message: info?.message ?? 'Unknown device loss',
        reason,
        recoverable: reason !== 'destroyed',
      });
    };
    const defaultError = rendererHooks.onError?.bind(this.renderer);
    rendererHooks.onError = (info) => {
      defaultError?.(info);
      this.options.onError?.({
        api: info?.api ?? this.backendKind,
        type: info?.type ?? 'GPUError',
        message: info?.message ?? 'Unknown uncaptured GPU error',
      });
    };

    const canvasEvents = options.canvas as unknown as {
      addEventListener?: (type: string, listener: () => void) => void;
    };
    canvasEvents.addEventListener?.('webglcontextrestored', this.boundContextRestored);
  }

  public get isInitialized(): boolean {
    return this.initialized;
  }

  public get isDeviceLost(): boolean {
    return this.deviceLost;
  }

  public get backend(): RenderBackendKind {
    return this.backendKind;
  }

  public get activeCohortShellCount(): number {
    let count = 0;
    for (const pool of this.cohortShells.values()) {
      count += pool.length;
    }
    return count;
  }

  public get directionalSunLight(): THREE.DirectionalLight | null {
    return this.sunLight;
  }

  public get dualTierStorage(): DualTierStorageResources | null {
    return this.storageResources;
  }

  public get dualTierAnimStorage(): DualTierAnimStorageResources | null {
    return this.animStorageResources;
  }

  public get telemetryHud(): ZeroGcTelemetryHud | null {
    return this.hud;
  }

  /**
   * Negotiates GPU adapter/device (or WebGL 2 fallback), initializes KTX2/meshopt loaders,
   * CSM shadows, procedural IBL, static `BatchedMesh`, `RenderPipeline`, and Tier-2 HUD.
   */
  public async init(): Promise<RenderBackendKind> {
    if (this.initialized) return this.backendKind;

    await this.renderer.init();

    const rawBackend = (
      this.renderer as unknown as {
        backend?: { isWebGPUBackend?: boolean; isWebGLBackend?: boolean };
      }
    ).backend;
    const isWebGPU = rawBackend?.isWebGPUBackend === true;
    this.backendKind = isWebGPU ? 'webgpu' : 'webgl2';

    this.renderer.setPixelRatio(this.pixelRatio);
    // CRITICAL: `updateStyle = false` prevents crashing on `OffscreenCanvas` (which has no `.style`)!
    this.renderer.setSize(this.width, this.height, false);

    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;

    this.scene.background = new THREE.Color(0x0b101b);

    // Allocate dual-tier GPU backing (StorageBufferAttribute on WebGPU, 2048x64 RGBA32F DataTexture on WebGL2)
    this.storageResources = createDualTierStorageResources(
      isWebGPU,
      undefined,
      RENDER_MAX_INSTANCES,
    );
    this.animStorageResources = createDualTierAnimStorageResources(
      isWebGPU,
      undefined,
      RENDER_ANIM_MAX_INSTANCES,
    );

    this.scene.add(this.collisionDebug.object3d);
    this.scene.add(this.navDebug.object3d);
    this.scene.add(this.debugDraw.object3d);

    this.setupLightingAndCsm();
    this.setupProceduralIbl();

    if (this.options.buildDefaultStaticArena ?? true) {
      const staticMesh = this.staticArchitecture.build(
        createDefaultStressArenaSpecs(),
      );
      this.scene.add(staticMesh);
    }

    if (this.options.enableHud ?? true) {
      this.hud = new ZeroGcTelemetryHud(this.width, this.height);
    }

    const enablePost = this.options.enablePostProcessing ?? true;
    if (enablePost) {
      this.postPipeline = new EnginePostPipeline(
        this.renderer,
        this.scene,
        this.camera,
        {
          quality: this.quality,
          enableFxaa: this.options.enableFxaa ?? true,
          hudOverlay: this.hud,
        },
      );
      this.postPipeline.resize(
        Math.floor(this.width * this.pixelRatio),
        Math.floor(this.height * this.pixelRatio),
      );
    } else {
      // Truly skip `RenderPipeline` when `?noPost=1` so direct swapchain + MSAA rendering runs
      // and `ZeroGcTelemetryHud.render()` executes directly onto the resolved sRGB swapchain.
      this.renderer.toneMapping = THREE.AgXToneMapping;
      this.renderer.toneMappingExposure = 1.05;
    }

    this.streamer.bindRenderer(this.renderer);
    if (this.options.transcoderPath !== undefined) {
      await this.streamer.initLoaders(
        this.renderer,
        this.options.transcoderPath,
        this.options.ktx2WorkerLimit,
      );
    }

    this.updateResidentEngineVramTelemetry();
    this.initialized = true;
    return this.backendKind;
  }

  /**
   * Computes resident GPU VRAM footprint across HDR/Depth/Bloom render targets, CSM shadow maps,
   * the `2.00 MiB` dynamic instance SSBO/`RGBA32F DataTexture`, procedural PBR maps, IBL, and HUD.
   */
  private updateResidentEngineVramTelemetry(): void {
    const pxW = Math.max(1, Math.floor(this.width * this.pixelRatio));
    const pxH = Math.max(1, Math.floor(this.height * this.pixelRatio));
    const pixelCount = pxW * pxH;

    // 1. Primary render targets: rgba16float (8 B/px) + depth32float (4 B/px) +
    //    BloomNode (11 HalfFloat mip RTs ~= 0.92 * HDR) + FXAA convertToTexture RTT (~8 B/px)
    const hdrColorBytes = pixelCount * 8;
    const depthBytes = pixelCount * 4;
    let postBytes = 0;
    if (this.postPipeline) {
      if (this.postPipeline.isBloomEnabled) {
        postBytes += Math.ceil(hdrColorBytes * 0.92);
      }
      if (this.postPipeline.isFxaaEnabled) {
        postBytes += pixelCount * 8;
      }
    }

    // 2. CSM Directional Shadow depth maps (`depth32float` = 4 B/texel per cascade)
    const shadowBytes =
      this.shadowCascades * this.shadowMapSize * this.shadowMapSize * 4;

    // 3. Fixed 65,536 x 32 B = 2.00 MiB dynamic instance SSBO / 2048x64 RGBA32F DataTexture
    const instanceArenaBytes =
      RENDER_MAX_INSTANCES * RENDER_INSTANCE_RECORD_BYTES;

    // 4. Procedural PBR texture sets (5 triplets x 3 maps x 128x128 RGBA8 x 4/3 mips = ~1.31 MiB) + PMREM IBL + VBOs + HUD
    const fixedMapsAndBuffersBytes = Math.ceil(
      5 * 3 * 128 * 128 * 4 * (4 / 3) + 1.85 * 1024 * 1024,
    );

    this.streamer.setBaseEngineVramBytes(
      hdrColorBytes +
        depthBytes +
        postBytes +
        shadowBytes +
        instanceArenaBytes +
        fixedMapsAndBuffersBytes,
    );
  }

  private setupLightingAndCsm(): void {
    const hemi = new THREE.HemisphereLight(0x93c5fd, 0x1e293b, 0.55);
    this.scene.add(hemi);
    this.hemiLight = hemi;

    const sun = new THREE.DirectionalLight(0xfff7ed, 2.8);
    sun.position.set(45, 78, 43);
    sun.castShadow = true;

    const mapSize =
      this.options.shadowMapSize ??
      (this.quality === 'mobile-balanced' ? 1024 : 2048);
    this.shadowMapSize = mapSize;
    sun.shadow.mapSize.set(mapSize, mapSize);
    sun.shadow.camera.near = 0.5;
    // Lean constant bias (-0.0001 -> ~0.07 m at far=700) paired with world-space normalBias (0.025)
    // eliminates Cascade 1/2 Peter Panning on 1m props (*RTR4* §7.4; *Lengyel Vol. 2* §8.3.4).
    sun.shadow.bias = -0.0001;
    sun.shadow.normalBias = 0.025;

    const cascades =
      this.options.csmCascades ??
      (this.quality === 'high-60hz'
        ? 3
        : this.quality === 'competitive-120hz'
          ? 2
          : 1);
    this.shadowCascades = cascades;

    const csmMaxFar = this.csmMaxFar;
    const csmLightMargin = this.csmLightMargin;
    if (cascades > 1) {
      // Compute worst-case light-space frustum diagonal + lightMargin so distant Cascade 1 corners
      // never clip across any camera yaw/aspect (Lengyel Vol. 2 Ch. 8.3.4; >= 700 m at maxFar=180).
      sun.shadow.camera.far = this.computeCsmShadowFar(csmMaxFar, csmLightMargin);
      sun.shadow.camera.updateProjectionMatrix();
      const csm = new CSMShadowNode(sun, {
        cascades,
        maxFar: csmMaxFar,
        mode: 'practical',
        lightMargin: csmLightMargin,
      });
      csm.fade = this.quality === 'high-60hz' || this.quality === 'competitive-120hz';
      sun.shadow.shadowNode = csm;
      this.csmShadowNode = csm;
    } else {
      // Single-cascade mobile-balanced preset: expand orthographic bounds from Three.js's 10m default to 150m x 150m
      sun.shadow.camera.left = -75;
      sun.shadow.camera.right = 75;
      sun.shadow.camera.top = 75;
      sun.shadow.camera.bottom = -75;
      sun.shadow.camera.far = 360;
      sun.shadow.camera.updateProjectionMatrix();
    }

    this.scene.add(sun);
    this.scene.add(sun.target);
    this.sunLight = sun;
  }

  private computeCsmShadowFar(maxFar: number, lightMargin: number): number {
    const halfH = maxFar * Math.tan((this.camera.fov * Math.PI) / 360);
    const halfW = halfH * Math.max(1, this.camera.aspect);
    const frustumDiagonal = Math.hypot(halfW * 2, halfH * 2, maxFar);
    return Math.max(700, Math.ceil(frustumDiagonal + lightMargin + 64));
  }

  private setupProceduralIbl(): void {
    const equirect = createProceduralEnvironmentTexture(128, 64);
    let pmrem: PMREMGenerator | null = null;
    try {
      pmrem = new PMREMGenerator(this.renderer);
      this.iblRenderTarget = pmrem.fromEquirectangular(equirect);
      this.scene.environment = this.iblRenderTarget.texture;
      this.scene.environmentIntensity = 0.65;
    } catch (err) {
      const maybeProc = (globalThis as { process?: { versions?: { node?: string } } }).process;
      const isNodeTest = Boolean(maybeProc?.versions?.node);
      if (!isNodeTest) {
        console.warn('[EngineRenderer] Procedural IBL generation failed; falling back to HemisphereLight:', err);
      }
    } finally {
      equirect.dispose();
      pmrem?.dispose();
    }
  }

  /** Replaces the scene's PMREM environment map (and optionally background) from an equirectangular texture. */
  public setEnvironmentTexture(
    equirectTexture: THREE.Texture,
    options?: {
      readonly envIntensity?: number;
      readonly applyBackground?: boolean;
      readonly backgroundColor?: number;
    },
  ): void {
    let pmrem: PMREMGenerator | null = null;
    try {
      pmrem = new PMREMGenerator(this.renderer);
      const nextTarget = pmrem.fromEquirectangular(equirectTexture);
      this.iblRenderTarget?.dispose();
      this.iblRenderTarget = nextTarget;
      this.scene.environment = nextTarget.texture;
      this.scene.environmentIntensity = options?.envIntensity ?? 0.65;
      if (options?.backgroundColor !== undefined) {
        this.scene.background = new THREE.Color(options.backgroundColor);
      } else if (options?.applyBackground) {
        this.scene.background = nextTarget.texture;
      }
    } finally {
      pmrem?.dispose();
    }
  }

  /** Sets or clears scene fog (`THREE.Fog` / `THREE.FogExp2` / `null`). */
  public setFog(fog: THREE.Fog | THREE.FogExp2 | null): void {
    this.scene.fog = fog;
  }

  /** Adjusts hemisphere fill intensity (and optionally directional sun intensity) for scene calibration. */
  public setAmbientFill(hemisphereIntensity: number, sunIntensity?: number): void {
    if (this.hemiLight) {
      this.hemiLight.intensity = hemisphereIntensity;
    }
    if (sunIntensity !== undefined && this.sunLight) {
      this.sunLight.intensity = sunIntensity;
    }
  }

  /** Replaces the static `BatchedMesh` architecture with custom block specs. */
  public setStaticArchitecture(specs: readonly StaticBlockSpec[]): THREE.BatchedMesh {
    const batch = this.staticArchitecture.build(specs);
    this.scene.add(batch);
    return batch;
  }

  /** Builds static architecture directly from Wasm `StaticBoxColliderDesc` boxes (`?debug=collision` aware). */
  public setStaticArchitectureFromWasm(
    wasmMemory: WebAssembly.Memory,
    byteOffset: number,
    boxCount: number,
    strideFloats?: number,
    skipIndices?: ReadonlySet<number>,
  ): THREE.BatchedMesh {
    const batch = this.staticArchitecture.buildFromWasmBoxes(
      wasmMemory,
      byteOffset,
      boxCount,
      strideFloats,
      skipIndices,
    );
    this.scene.add(batch);
    if (this.collisionDebug.isVisible()) {
      this.collisionDebug.buildFromWasmBoxes(wasmMemory, byteOffset, boxCount, strideFloats);
    }
    return batch;
  }

  /** Configures per-cohort `castShadow` / `receiveShadow` overrides (e.g. `castShadow: false` on bullets). */
  public registerCohortShadowPolicy(
    meshId: number,
    policy: { readonly castShadow?: boolean; readonly receiveShadow?: boolean },
    materialId?: number,
  ): void {
    const mId = meshId >>> 0;
    const key =
      materialId === undefined ? packCohortKey(mId, 0xffff) : packCohortKey(mId, materialId);
    this.cohortShadowPolicy.set(key, policy);
    for (const pool of this.cohortShells.values()) {
      for (const shell of pool) {
        if (shell.meshId !== mId) continue;
        if (materialId !== undefined && shell.materialId !== (materialId >>> 0)) continue;
        if (policy.castShadow !== undefined) shell.mesh.castShadow = policy.castShadow;
        if (policy.receiveShadow !== undefined) shell.mesh.receiveShadow = policy.receiveShadow;
      }
    }
  }

  /** Registers an animated GLTF / SkinnedMesh hierarchy + clips for the <=32 GPU hero pool. */
  public registerHeroArchetype(desc: HeroArchetypeDescriptor): void {
    this.heroSkinning.registerArchetype(desc);
  }

  /**
   * Registers an indexed VAT crowd mesh + `gerry.vat/1` binding for `(meshId, materialId)`.
   * Enforces S1 indexed-geometry invariant (`geometry.index !== null`) and configures shadow policy.
   */
  public registerVatCohort(
    meshId: number,
    materialId: number,
    geometry: THREE.BufferGeometry,
    materialSpec: PbrMaterialSpec,
    vat: VatMaterialBinding,
  ): void {
    validateIndexedVatGeometry(geometry);
    this.registerCohortGeometry(meshId, geometry);
    this.registerCohortMaterial(materialId, {
      ...materialSpec,
      vat,
    });
    if (
      materialSpec.castShadow !== undefined ||
      materialSpec.receiveShadow !== undefined
    ) {
      this.registerCohortShadowPolicy(
        meshId,
        {
          castShadow: materialSpec.castShadow,
          receiveShadow: materialSpec.receiveShadow,
        },
        materialId,
      );
    }
  }

  public setCollisionDebug(enabled: boolean, gcolBytes?: Uint8Array): void {
    if (gcolBytes) {
      this.collisionDebug.buildFromGcolBlob(gcolBytes);
    }
    this.collisionDebug.setVisible(enabled);
  }

  public setNavDebug(config: boolean | NavDebugLayerOptions): void {
    if (typeof config === 'boolean') {
      this.navDebug.setVisible(config);
      return;
    }
    this.navDebug.setLayerConfig(config);
  }

  public setDebugDraw(enabled: boolean, categoryMask?: number): void {
    if (categoryMask !== undefined) {
      this.debugDraw.setCategoryMask(categoryMask);
    }
    this.debugDraw.setVisible(enabled);
  }

  private evictCohortShellsMatching(predicate: (shell: CohortShellHandle) => boolean): void {
    for (const [key, pool] of this.cohortShells) {
      if (pool.length === 0 || !predicate(pool[0]!)) continue;
      for (const shell of pool) {
        this.scene.remove(shell.mesh);
        shell.instancedGeometry.dispose();
        shell.material.dispose();
        const prevIdx = this.activeShellsPrevFrame.indexOf(shell);
        if (prevIdx >= 0) {
          this.activeShellsPrevFrame.splice(prevIdx, 1);
        }
      }
      this.cohortShells.delete(key);
    }
  }

  /** Registers or overrides a dynamic cohort geometry for `mesh_id`, invalidating cached shells. */
  public registerCohortGeometry(meshId: number, geometry: THREE.BufferGeometry): void {
    const id = meshId >>> 0;
    this.catalog.registerGeometry(id, geometry);
    this.evictCohortShellsMatching((shell) => shell.meshId === id);
  }

  /** Registers or overrides a dynamic cohort PBR material spec for `material_id`, invalidating cached shells. */
  public registerCohortMaterial(materialId: number, spec: PbrMaterialSpec): void {
    const id = materialId >>> 0;
    this.catalog.registerMaterialSpec(id, spec);
    this.evictCohortShellsMatching((shell) => shell.materialId === id);
  }

  private getOrCreateCohortShell(
    meshId: number,
    materialId: number,
    slotIndex = 0,
  ): CohortShellHandle {
    const key = packCohortKey(meshId, materialId);
    let pool = this.cohortShells.get(key);
    if (!pool) {
      pool = [];
      this.cohortShells.set(key, pool);
    }
    const existing = pool[slotIndex];
    if (existing) return existing;

    if (!this.storageResources) {
      throw new Error('EngineRenderer.init() must complete before creating cohort shells');
    }
    if (
      this.storageResources.isWebGPU &&
      this.storageResources.ssboAttr &&
      this.storageResources.ssboAttr.array.byteLength <
        RENDER_MAX_INSTANCES * RENDER_INSTANCE_RECORD_BYTES
    ) {
      throw new Error(
        'WebGPU instance SSBO must be bound to full Wasm render arena via WasmRenderArenaSync.sync() before creating cohort shells',
      );
    }

    const baseGeom = this.catalog.getOrSynthesizeGeometry(meshId);
    const matSpec = this.catalog.getOrSynthesizeMaterialSpec(materialId);
    const exactPolicy = this.cohortShadowPolicy.get(packCohortKey(meshId, materialId));
    const meshPolicy = this.cohortShadowPolicy.get(packCohortKey(meshId, 0xffff));
    const castShadow =
      exactPolicy?.castShadow ?? meshPolicy?.castShadow ?? matSpec.castShadow ?? true;
    const receiveShadow =
      exactPolicy?.receiveShadow ?? meshPolicy?.receiveShadow ?? matSpec.receiveShadow ?? true;
    const shell = createCohortShell(
      meshId,
      materialId,
      baseGeom,
      matSpec,
      this.storageResources,
      castShadow,
      receiveShadow,
      this.animStorageResources,
    );
    pool[slotIndex] = shell;
    this.scene.add(shell.mesh);
    return shell;
  }

  /**
   * Executes one complete zero-GC render frame directly from `gerry-sim.wasm` linear memory:
   * 1. Detachment-safe Wasm arena sync + partial `queue.writeBuffer` / `gl.texSubImage2D` upload
   * 2. Optional camera pose synchronization from `RenderFrameHeader`
   * 3. O(activeBuckets) `THREE.InstancedBufferGeometry.instanceCount` & `uFirstInstance` dispatch
   * 4. Optional v0.2 VAT anim stream (`RenderAnimHeader`) & `HeroSkinningManager` (`RenderHeroTable`)
   * 5. `RenderPipeline` HDR -> Bloom -> AgX -> FXAA pass (or direct render)
   * 6. Optional zero-GC Tier-2 bitmap telemetry & crosshair HUD pass
   */
  public renderFromWasm(
    wasmMemory: WebAssembly.Memory,
    headerByteOffset: number,
    options?: {
      syncCamera?: boolean;
      telemetry?: HudTelemetrySnapshot;
      animHeaderByteOffset?: number;
      navInfoByteOffset?: number;
      navLayerByteOffset?: number;
      navSlot?: number;
      navLayer?: number;
      debugDrawByteOffset?: number;
      debugCategoryMask?: number;
    },
  ): WasmRenderSyncResult {
    if (!this.initialized || !this.storageResources) {
      throw new Error('EngineRenderer.init() must be awaited before renderFromWasm()');
    }
    if (this.deviceLost) {
      return this.deviceLostSyncResult;
    }

    const syncRes = this.arenaSync.sync(wasmMemory, headerByteOffset, {
      isWebGPU: this.storageResources.isWebGPU,
      renderer: this.renderer,
      ssboAttr: this.storageResources.ssboAttr,
      webglDataTex: this.storageResources.webglDataTex,
    });

    let animFirstInstance = 0;
    if (
      options?.animHeaderByteOffset !== undefined &&
      options.animHeaderByteOffset !== 0 &&
      this.animStorageResources
    ) {
      const animRes = this.arenaSync.syncAnim(wasmMemory, options.animHeaderByteOffset, {
        isWebGPU: this.animStorageResources.isWebGPU,
        renderer: this.renderer,
        animSsboAttr: this.animStorageResources.ssboAttr,
        animWebglDataTex: this.animStorageResources.webglDataTex,
      });
      animFirstInstance = animRes.animFirstInstance;
      this.heroSkinning.syncFromArena(this.arenaSync, animRes.heroCount);
    }

    if (
      this.navDebug.isVisible() &&
      options?.navInfoByteOffset !== undefined &&
      options.navInfoByteOffset !== 0 &&
      options?.navLayerByteOffset !== undefined &&
      options.navLayerByteOffset !== 0
    ) {
      if (options.navSlot !== undefined || options.navLayer !== undefined) {
        this.navDebug.setLayerConfig({
          slot: options.navSlot,
          layer: options.navLayer,
        });
      }
      this.navDebug.updateFromWasm(
        wasmMemory,
        options.navInfoByteOffset,
        options.navLayerByteOffset,
      );
    }

    if (
      this.debugDraw.isVisible() &&
      options?.debugDrawByteOffset !== undefined &&
      options.debugDrawByteOffset !== 0
    ) {
      this.debugDraw.updateFromWasm(
        wasmMemory,
        options.debugDrawByteOffset,
        options.debugCategoryMask,
      );
    }

    if (options?.syncCamera ?? true) {
      const projectionChanged = this.arenaSync.applyCameraFromHeader(this.camera);
      if (projectionChanged) {
        this.csmShadowNode?.updateFrustums();
      }
    }

    // Hide only shells that were active on the previous frame in O(B_prev)
    for (let i = 0; i < this.activeShellsPrevFrame.length; i++) {
      const prev = this.activeShellsPrevFrame[i]!;
      prev.instancedGeometry.instanceCount = 0;
      prev.mesh.visible = false;
    }
    this.activeShellsPrevFrame.length = 0;
    this.bucketCursorByKey.clear();

    // Bind active buckets in O(B_curr) with bounds clamping and duplicate-(meshId,materialId) safety
    const maxVisible = Math.min(syncRes.visibleInstanceCount, RENDER_MAX_INSTANCES);
    const bucketCount = syncRes.activeBucketCount;
    for (let b = 0; b < bucketCount; b++) {
      const cmd = this.arenaSync.readBucket(b, this.scratchBucket);
      if (cmd.instanceCount === 0 || cmd.firstInstance >= maxVisible) continue;
      const clampedCount = Math.min(cmd.instanceCount, maxVisible - cmd.firstInstance);
      if (clampedCount <= 0) continue;

      const key = packCohortKey(cmd.meshId, cmd.materialId);
      const slotIndex = this.bucketCursorByKey.get(key) ?? 0;
      this.bucketCursorByKey.set(key, slotIndex + 1);

      const shell = this.getOrCreateCohortShell(cmd.meshId, cmd.materialId, slotIndex);
      shell.uFirstInstance.value = cmd.firstInstance;
      if (shell.uAnimFirst) {
        shell.uAnimFirst.value = animFirstInstance;
      }
      shell.instancedGeometry.instanceCount = clampedCount;
      shell.mesh.visible = true;
      this.activeShellsPrevFrame.push(shell);
    }

    this.renderCurrentScene(options?.telemetry);
    return syncRes;
  }

  /** Renders the currently configured scene + post-pipeline + optional HUD snapshot. */
  public renderCurrentScene(telemetry?: HudTelemetrySnapshot): void {
    if (this.deviceLost) return;

    if (this.hud) {
      this.hud.syncEnabledUniform();
      if (this.hud.enabled && telemetry) {
        this.hud.update(telemetry);
      }
    }

    if (this.postPipeline) {
      // HUD is composited directly inside `RenderPipeline.outputNode` in 0 extra passes!
      this.postPipeline.render();
    } else {
      this.renderer.render(this.scene, this.camera);
      if (this.hud && this.hud.enabled) {
        this.hud.render(this.renderer);
      }
    }
  }

  /** OffscreenCanvas-safe viewport resize (`setSize(..., false)` never touches DOM `.style`). */
  public resize(width: number, height: number, pixelRatio = this.pixelRatio): void {
    // Preserve fractional CSS dimensions derived from `devicePixelContentBoxSize / dpr`
    // so `Math.floor(width * pixelRatio)` reproduces exact physical pixels at 125%/150% DPR.
    this.width = Math.max(1, width);
    this.height = Math.max(1, height);
    this.pixelRatio = pixelRatio;

    this.camera.aspect = this.width / this.height;
    this.camera.updateProjectionMatrix();

    if (this.initialized) {
      if (this.sunLight && this.csmShadowNode) {
        const nextFar = this.computeCsmShadowFar(this.csmMaxFar, this.csmLightMargin);
        if (Math.abs(nextFar - this.sunLight.shadow.camera.far) > 1e-3) {
          this.sunLight.shadow.camera.far = nextFar;
          this.sunLight.shadow.camera.updateProjectionMatrix();
          const csmLights = (
            this.csmShadowNode as unknown as {
              lights?: Array<{ shadow?: { camera?: THREE.OrthographicCamera } }>;
            }
          ).lights;
          if (Array.isArray(csmLights)) {
            for (const l of csmLights) {
              if (l?.shadow?.camera) {
                l.shadow.camera.far = nextFar;
                l.shadow.camera.updateProjectionMatrix();
              }
            }
          }
        }
      }
      this.csmShadowNode?.updateFrustums();
      this.renderer.setPixelRatio(this.pixelRatio);
      this.renderer.setSize(this.width, this.height, false);
      this.postPipeline?.resize(
        Math.floor(this.width * this.pixelRatio),
        Math.floor(this.height * this.pixelRatio),
      );
      this.hud?.resize(this.width, this.height);
      this.updateResidentEngineVramTelemetry();
    }
  }

  public async dispose(): Promise<void> {
    const canvasEvents = this.options.canvas as unknown as {
      removeEventListener?: (type: string, listener: () => void) => void;
    };
    canvasEvents.removeEventListener?.('webglcontextrestored', this.boundContextRestored);

    for (const pool of this.cohortShells.values()) {
      for (const shell of pool) {
        this.scene.remove(shell.mesh);
        shell.instancedGeometry.dispose();
        shell.material.dispose();
      }
    }
    this.cohortShells.clear();
    this.activeShellsPrevFrame.length = 0;
    this.bucketCursorByKey.clear();

    this.postPipeline?.dispose();
    this.postPipeline = null;

    this.hud?.dispose();
    this.hud = null;

    this.staticArchitecture.dispose();
    this.heroSkinning.dispose();
    this.collisionDebug.dispose();
    this.navDebug.dispose();
    this.debugDraw.dispose();
    this.catalog.dispose();
    this.streamer.dispose();
    this.storageResources?.dispose();
    this.storageResources = null;
    this.animStorageResources?.dispose();
    this.animStorageResources = null;

    this.iblRenderTarget?.dispose();
    this.iblRenderTarget = null;
    this.scene.environment = null;

    if (this.csmShadowNode) {
      // Dispose per-cascade ShadowNodes & depth maps (not released by CSMShadowNode.dispose() in r188)
      const csmInternal = this.csmShadowNode as unknown as {
        _shadowNodes?: Array<{ dispose?: () => void }>;
        lights?: Array<{ shadow?: { map?: { dispose?: () => void } | null } }>;
      };
      if (Array.isArray(csmInternal._shadowNodes)) {
        for (const sn of csmInternal._shadowNodes) {
          sn?.dispose?.();
        }
      }
      if (Array.isArray(csmInternal.lights)) {
        for (const l of csmInternal.lights) {
          l?.shadow?.map?.dispose?.();
        }
      }
      this.csmShadowNode.dispose();
      this.csmShadowNode = null;
      if (this.sunLight) {
        (this.sunLight.shadow as unknown as { shadowNode?: unknown }).shadowNode = null;
      }
    }

    if (this.sunLight) {
      const shadowNode = (
        this.sunLight.shadow as unknown as { shadowNode?: { dispose?: () => void } | null }
      ).shadowNode;
      shadowNode?.dispose?.();
      this.sunLight.shadow.map?.dispose();
      this.scene.remove(this.sunLight);
      this.scene.remove(this.sunLight.target);
      this.sunLight = null;
    }

    if (this.hemiLight) {
      this.scene.remove(this.hemiLight);
      this.hemiLight = null;
    }

    try {
      await this.renderer.dispose();
    } catch {
      // Ignore backend disposal errors if the GPU device/context was already lost
    }
    this.initialized = false;
  }
}
