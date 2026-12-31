import * as THREE from 'three';
import {
  RenderPipeline,
  type Node,
  type PassNode,
  type UniformNode,
  type WebGPURenderer,
} from 'three/webgpu';
import {
  builtinAOContext,
  cdl,
  clamp,
  depthPass,
  float,
  length,
  max,
  mrt,
  normalView,
  pass,
  renderOutput,
  rtt,
  screenUV,
  smoothstep,
  texture3D,
  uniform,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import type BloomNode from 'three/addons/tsl/display/BloomNode.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import type GTAONode from 'three/addons/tsl/display/GTAONode.js';
import { bilateralBlur } from 'three/addons/tsl/display/BilateralBlurNode.js';
import type BilateralBlurNode from 'three/addons/tsl/display/BilateralBlurNode.js';
import { lut3D } from 'three/addons/tsl/display/Lut3DNode.js';
import type Lut3DNode from 'three/addons/tsl/display/Lut3DNode.js';
import type { ZeroGcTelemetryHud } from './telemetry-hud.js';
import type { QualityPreset } from './types.js';

export const BLUE_NOISE_LUT_SIZE = 64 as const;
export const BLUE_NOISE_LUT_BYTES = BLUE_NOISE_LUT_SIZE * BLUE_NOISE_LUT_SIZE * 4; // 16 KiB RGBA8
export const DEFAULT_BLOOM_SMOOTH_WIDTH = 0.2 as const;

export type ToneMappingMode = 'agx' | 'aces' | 'neutral';

const TONE_MAPPING_MAP: Readonly<Record<ToneMappingMode, THREE.ToneMapping>> = {
  agx: THREE.AgXToneMapping,
  aces: THREE.ACESFilmicToneMapping,
  neutral: THREE.NeutralToneMapping,
};

export interface ColorGradingParams {
  readonly slope?: readonly [number, number, number] | THREE.Vector3;
  readonly offset?: readonly [number, number, number] | THREE.Vector3;
  readonly power?: readonly [number, number, number] | THREE.Vector3;
  readonly saturation?: number;
  readonly vignette?: number;
  readonly vignetteSmoothness?: number;
  readonly lutIntensity?: number;
}

export interface GtaoUniformParams {
  readonly radius?: number;
  readonly thickness?: number;
  readonly scale?: number;
}

export interface LookUniformsSnapshot {
  readonly uWhiteBalance: UniformNode<'vec3'>;
  readonly uCdlSlope: UniformNode<'vec3'>;
  readonly uCdlOffset: UniformNode<'vec3'>;
  readonly uCdlPower: UniformNode<'vec3'>;
  readonly uCdlSaturation: UniformNode<'float'>;
  readonly uVignette: UniformNode<'float'>;
  readonly uVignetteSmoothness: UniformNode<'float'>;
  readonly uLutIntensity: UniformNode<'float'>;
}

export interface PostPipelineCapabilities {
  readonly quality: QualityPreset;
  readonly isWebGPU: boolean;
  readonly hasNormalPrePass: boolean;
  readonly isGtaoEnabled: boolean;
  readonly isBloomEnabled: boolean;
  readonly isFxaaEnabled: boolean;
}

export interface GbufferIsolationCapability {
  readonly supported: boolean;
  readonly reason?: string;
}

export interface PostPipelineConfig {
  readonly quality?: QualityPreset;
  readonly isWebGPU?: boolean;
  readonly toneMapping?: ToneMappingMode;
  readonly enableBloom?: boolean;
  readonly bloomStrength?: number;
  readonly bloomRadius?: number;
  readonly bloomThreshold?: number;
  readonly bloomSmoothWidth?: number;
  readonly enableFxaa?: boolean;
  readonly enableGtao?: boolean;
  readonly enableGtaoTemporalFiltering?: boolean;
  readonly gtaoSamples?: number;
  readonly gtaoRadius?: number;
  readonly gtaoThickness?: number;
  readonly gtaoScale?: number;
  readonly exposure?: number;
  readonly whiteBalance?: readonly [number, number, number];
  readonly colorGrading?: ColorGradingParams;
  readonly lutTexture?: THREE.Data3DTexture | null;
  readonly lutSize?: number;
  readonly hudOverlay?: ZeroGcTelemetryHud | null;
}

/**
 * r188 internal adapter: swaps `GTAONode`'s built-in 5x5 magic-square noise texture for our
 * 64x64 toroidal Blue-Noise LUT while guarding `_noiseTexture` & `_noiseNode` against upstream
 * field renames.
 */
export function replaceGtaoNoiseTexture(
  aoNode: unknown,
  nextTexture: THREE.DataTexture,
): { readonly replacedTexture: boolean; readonly replacedNode: boolean } {
  if (!aoNode || typeof aoNode !== 'object') {
    return { replacedTexture: false, replacedNode: false };
  }
  const internal = aoNode as {
    _noiseTexture?: { dispose?: () => void };
    _noiseNode?: { value?: THREE.Texture };
  };
  let replacedTexture = false;
  let replacedNode = false;
  if ('_noiseTexture' in internal) {
    internal._noiseTexture?.dispose?.();
    internal._noiseTexture = nextTexture;
    replacedTexture = true;
  }
  if ('_noiseNode' in internal && internal._noiseNode && typeof internal._noiseNode === 'object') {
    internal._noiseNode.value = nextTexture;
    replacedNode = true;
  }
  return { replacedTexture, replacedNode };
}

/**
 * r188 internal adapter: updates `PassNode.contextNode`, invalidates `_contextNodeCache` if
 * present, and marks `needsUpdate = true`.
 */
export function setPassContextNode(
  scenePass: unknown,
  contextNode: Node | null,
): { readonly updatedContextNode: boolean; readonly clearedContextCache: boolean } {
  if (!scenePass || typeof scenePass !== 'object') {
    return { updatedContextNode: false, clearedContextCache: false };
  }
  const internal = scenePass as {
    contextNode?: Node | null;
    _contextNodeCache?: unknown;
    needsUpdate?: boolean;
  };
  internal.contextNode = contextNode;
  let clearedContextCache = false;
  if ('_contextNodeCache' in internal) {
    internal._contextNodeCache = null;
    clearedContextCache = true;
  }
  internal.needsUpdate = true;
  return { updatedContextNode: true, clearedContextCache };
}

/**
 * r188 internal adapter: skips `BloomNode.setSize()` until `_separableBlurMaterials` has been
 * populated during `setup()`, preventing a pre-render `TypeError` when `resize()` runs early.
 */
export function resizeBloomNodeSafely(
  bloomNode: unknown,
  width: number,
  height: number,
): boolean {
  if (!bloomNode || typeof bloomNode !== 'object') return false;
  const internal = bloomNode as {
    _separableBlurMaterials?: unknown[];
    setSize?: (w: number, h: number) => void;
  };
  if (typeof internal.setSize !== 'function') return false;
  if ('_separableBlurMaterials' in internal) {
    if (
      !Array.isArray(internal._separableBlurMaterials) ||
      internal._separableBlurMaterials.length === 0
    ) {
      return false;
    }
  }
  internal.setSize(width, height);
  return true;
}

function safeFinite(val: number | undefined, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function assignVec3Clamped(
  target: THREE.Vector3,
  src: readonly [number, number, number] | THREE.Vector3,
  minComp: number,
): void {
  if (Array.isArray(src)) {
    target.set(
      Math.max(minComp, safeFinite(src[0], target.x)),
      Math.max(minComp, safeFinite(src[1], target.y)),
      Math.max(minComp, safeFinite(src[2], target.z)),
    );
  } else {
    const v = src as THREE.Vector3;
    target.set(
      Math.max(minComp, safeFinite(v.x, target.x)),
      Math.max(minComp, safeFinite(v.y, target.y)),
      Math.max(minComp, safeFinite(v.z, target.z)),
    );
  }
}

/**
 * Generates a deterministic `64×64` RGBA8 toroidal Blue-Noise texture LUT (`16 KiB`)
 * using spatial high-pass relaxation over a deterministic R2 quasirandom lattice.
 *
 * Channel layout matches Three.js r188 `GTAONode`:
 * - `R, G`: unit horizon slice cosine/sine `(cos(2pi * bn) * 0.5 + 0.5, sin(2pi * bn) * 0.5 + 0.5)`
 * - `B`: decorrelated second blue-noise scalar
 * - `A`: `255`
 */
export function createBlueNoise64Texture(): THREE.DataTexture {
  const N = BLUE_NOISE_LUT_SIZE;
  const count = N * N;

  // Deterministic R2 low-discrepancy rank initialization
  const fieldA = new Float32Array(count);
  const fieldB = new Float32Array(count);
  const phi2 = 1.324717957244746;
  const a1 = 1 / phi2;
  const a2 = 1 / (phi2 * phi2);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const idx = y * N + x;
      fieldA[idx] = ((0.5 + a1 * (x + y * N) + 0.37 * y) % 1 + 1) % 1;
      fieldB[idx] = ((0.5 + a2 * (x + y * N) + 0.61 * x) % 1 + 1) % 1;
    }
  }

  // Deterministic toroidal blue-noise relaxation swaps (suppresses low-frequency clumps)
  const relax = (buf: Float32Array, seed: number): void => {
    let rng = seed >>> 0;
    const nextU32 = (): number => {
      rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
      return rng;
    };
    const localEnergy = (px: number, py: number, val: number): number => {
      let e = 0;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = (px + dx + N) & (N - 1);
          const ny = (py + dy + N) & (N - 1);
          const w = Math.exp(-(dx * dx + dy * dy) / 2.4);
          const diff = val - buf[ny * N + nx]!;
          e += w * (1 - Math.abs(diff));
        }
      }
      return e;
    };

    for (let iter = 0; iter < count * 2; iter++) {
      const idx0 = nextU32() % count;
      const idx1 = nextU32() % count;
      if (idx0 === idx1) continue;
      const x0 = idx0 & (N - 1);
      const y0 = idx0 >>> 6;
      const x1 = idx1 & (N - 1);
      const y1 = idx1 >>> 6;
      const v0 = buf[idx0]!;
      const v1 = buf[idx1]!;
      const eBefore = localEnergy(x0, y0, v0) + localEnergy(x1, y1, v1);
      const eAfter = localEnergy(x0, y0, v1) + localEnergy(x1, y1, v0);
      if (eAfter < eBefore) {
        buf[idx0] = v1;
        buf[idx1] = v0;
      }
    }
  };

  relax(fieldA, 0x9e3779b9);
  relax(fieldB, 0x85ebca6b);

  const rgba = new Uint8Array(count * 4);
  for (let i = 0; i < count; i++) {
    const angle = fieldA[i]! * Math.PI * 2;
    const vx = Math.cos(angle) * 0.5 + 0.5;
    const vy = Math.sin(angle) * 0.5 + 0.5;
    rgba[i * 4] = Math.max(0, Math.min(255, Math.round(vx * 255)));
    rgba[i * 4 + 1] = Math.max(0, Math.min(255, Math.round(vy * 255)));
    rgba[i * 4 + 2] = Math.max(0, Math.min(255, Math.round(fieldB[i]! * 255)));
    rgba[i * 4 + 3] = 255;
  }

  const tex = new THREE.DataTexture(rgba, N, N, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.name = 'BlueNoise64RGBA8LUT';
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = false;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Node-based HDR Post-Processing Pipeline built on `THREE.RenderPipeline` (`three@0.188.0`).
 *
 * Canonical post-chain order:
 * `(1) scenePass (HalfFloat HDR)` ->
 * `(2) linear white-balance gain (uWhiteBalance)` ->
 * `(3) soft-knee BloomNode (default smoothWidth = 0.20)` ->
 * `(4) renderOutput(hdrNode) (Exposure + AgX/ACES/Neutral -> sRGB [0,1])` ->
 * `(5) fused display-referred Look pass: cdl(slope, offset, power, saturation) + optional lazy lut3D + analytical radial Vignette` ->
 * `(6) fxaa(fxaaInputRtt)` ->
 * `(7) Zero-GC HUD composite`
 */
export class EnginePostPipeline {
  private readonly renderer: WebGPURenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.Camera;
  private readonly quality: QualityPreset;
  private readonly webgpuBackend: boolean;
  private readonly pipeline: RenderPipeline;
  private readonly scenePass: PassNode;
  private readonly hudOverlay: ZeroGcTelemetryHud | null;
  private readonly gtaoSamplesConfig: number | undefined;
  private readonly gtaoRadiusConfig: number | undefined;
  private readonly gtaoThicknessConfig: number | undefined;
  private readonly gtaoScaleConfig: number | undefined;
  private readonly gtaoTemporalConfig: boolean | undefined;

  private readonly uWhiteBalance = uniform(new THREE.Vector3(1, 1, 1));
  private readonly uCdlSlope = uniform(new THREE.Vector3(1, 1, 1));
  private readonly uCdlOffset = uniform(new THREE.Vector3(0, 0, 0));
  private readonly uCdlPower = uniform(new THREE.Vector3(1, 1, 1));
  private readonly uCdlSaturation = uniform(1.0);
  private readonly uVignette = uniform(0.0);
  private readonly uVignetteSmoothness = uniform(0.45);
  private readonly uLutIntensity = uniform(1.0);

  private aoPrePassNode: PassNode | null = null;
  private aoNode: GTAONode | null = null;
  private aoBlurNode: BilateralBlurNode | null = null;
  private blueNoiseTexture: THREE.DataTexture | null = null;
  private readonly bloomNode: BloomNode | null;
  private readonly ldrBaseOutputNode: Node;
  private lutTexture: THREE.Data3DTexture | null = null;
  private lutSize = 32;
  private lutTextureNode: ReturnType<typeof texture3D> | null = null;
  private lutNode: Lut3DNode | null = null;
  private readonly fxaaInputRtt:
    | (Node & {
        node?: Node;
        textureNeedsUpdate?: boolean;
        renderTarget?: THREE.RenderTarget | null;
        _quadMesh?: { material?: THREE.Material & { fragmentNode?: Node; needsUpdate?: boolean } };
        dispose?: () => void;
      })
    | null;
  private readonly fxaaNode: (Node & { textureNode?: { dispose?: () => void }; dispose?: () => void }) | null;
  private readonly fxaaEnabled: boolean;
  private activeToneMappingMode: ToneMappingMode;
  private gtaoNormalPrepass = false;
  private gtaoSamplesCount = 0;
  private lastWidth = 0;
  private lastHeight = 0;
  private disposed = false;

  constructor(
    renderer: WebGPURenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    config?: PostPipelineConfig,
  ) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;

    const quality = config?.quality ?? 'competitive-120hz';
    const isWebGPU = config?.isWebGPU ?? true;
    this.quality = quality;
    this.webgpuBackend = isWebGPU;
    this.hudOverlay = config?.hudOverlay ?? null;
    this.gtaoSamplesConfig = config?.gtaoSamples;
    this.gtaoRadiusConfig = config?.gtaoRadius;
    this.gtaoThicknessConfig = config?.gtaoThickness;
    this.gtaoScaleConfig = config?.gtaoScale;
    this.gtaoTemporalConfig = config?.enableGtaoTemporalFiltering;
    const enableBloom = config?.enableBloom ?? quality !== 'mobile-balanced';
    const enableFxaa = config?.enableFxaa ?? true;
    const enableGtao = config?.enableGtao ?? (isWebGPU ? quality !== 'mobile-balanced' : false);
    this.fxaaEnabled = enableFxaa;

    const tmMode = config?.toneMapping ?? 'agx';
    this.activeToneMappingMode = tmMode;
    renderer.toneMapping = TONE_MAPPING_MAP[tmMode] ?? THREE.AgXToneMapping;
    renderer.toneMappingExposure = config?.exposure ?? 1.05;

    if (config?.whiteBalance) {
      this.setWhiteBalance(
        config.whiteBalance[0],
        config.whiteBalance[1],
        config.whiteBalance[2],
      );
    }
    if (config?.colorGrading) {
      this.setColorGrading(config.colorGrading);
    }
    if (config?.lutTexture) {
      this.lutTexture = config.lutTexture;
      this.lutSize = Math.max(2, Math.floor(config.lutSize ?? (config.lutTexture.image?.width || 32)));
      this.lutTextureNode = texture3D(config.lutTexture);
    }

    this.pipeline = new RenderPipeline(renderer);
    // Must be false so `renderOutput()` runs explicitly BEFORE CDL + LUT + Vignette + `fxaa()`
    this.pipeline.outputColorTransform = false;

    this.scenePass = pass(scene, camera);
    this.rebuildGtao(enableGtao);

    const sceneColor = this.scenePass.getTextureNode('output') as unknown as Node<'vec4'>;
    const balancedHdr = vec4(
      sceneColor.rgb.mul(this.uWhiteBalance),
      sceneColor.a,
    ) as unknown as Node<'vec4'>;

    let hdrNode: Node = balancedHdr;
    if (enableBloom) {
      const strength = config?.bloomStrength ?? 0.32;
      const radius = config?.bloomRadius ?? 0.38;
      const threshold = config?.bloomThreshold ?? 0.88;
      const smoothWidth = config?.bloomSmoothWidth ?? DEFAULT_BLOOM_SMOOTH_WIDTH;
      this.bloomNode = bloom(balancedHdr, strength, radius, threshold);
      this.bloomNode.smoothWidth.value = Math.max(1e-4, smoothWidth);
      hdrNode = (balancedHdr as unknown as { add: (n: Node) => Node }).add(this.bloomNode);
    } else {
      this.bloomNode = null;
    }

    this.ldrBaseOutputNode = renderOutput(hdrNode);

    const lookOutput = this.buildLookNode();
    if (enableFxaa) {
      const fxaaInputRtt = rtt(lookOutput, null, null, { depthBuffer: false }) as unknown as NonNullable<
        EnginePostPipeline['fxaaInputRtt']
      >;
      this.fxaaInputRtt = fxaaInputRtt;
      const fxaaNode = fxaa(fxaaInputRtt) as unknown as NonNullable<EnginePostPipeline['fxaaNode']>;
      this.fxaaNode = fxaaNode;
      this.pipeline.outputNode = this.hudOverlay
        ? this.hudOverlay.composeOverLdrNode(fxaaNode)
        : fxaaNode;
    } else {
      this.fxaaInputRtt = null;
      this.fxaaNode = null;
      this.pipeline.outputNode = this.hudOverlay
        ? this.hudOverlay.composeOverLdrNode(lookOutput)
        : lookOutput;
    }
    this.pipeline.needsUpdate = true;
  }

  private buildLookNode(): Node {
    this.lutNode?.dispose?.();
    this.lutNode = null;

    const ldr = this.ldrBaseOutputNode as unknown as Node<'vec4'>;
    // Clamp RGB >= 0.0 before CDL so negative inputs never NaN `pow()`
    const safeLdr = vec4(max(ldr.rgb, vec3(0.0)), ldr.a);
    const cdlNode = cdl(
      safeLdr,
      this.uCdlSlope,
      this.uCdlOffset,
      this.uCdlPower,
      this.uCdlSaturation,
    );

    let gradedNode: Node<'vec4'> = cdlNode;
    if (this.lutTextureNode) {
      const lut = lut3D(cdlNode, this.lutTextureNode, this.lutSize, this.uLutIntensity);
      this.lutNode = lut;
      gradedNode = lut as unknown as Node<'vec4'>;
    }

    // Fused analytical radial vignette in display-referred space (0 extra passes, 0 textures)
    const centeredUv = screenUV.sub(vec2(0.5, 0.5)).mul(float(1.41421356));
    const radialDist = length(centeredUv);
    const edge0 = float(1.0).sub(max(this.uVignetteSmoothness, float(0.02))).max(float(0.0));
    const vignetteFalloff = smoothstep(edge0, float(1.05), radialDist);
    const vignetteFactor = float(1.0).sub(
      vignetteFalloff.mul(this.uVignette.clamp(float(0.0), float(1.0))),
    );
    return vec4(
      clamp(gradedNode.rgb.mul(vignetteFactor), vec3(0.0), vec3(1.0)),
      gradedNode.a,
    );
  }

  private rebuildOutputGraph(): void {
    const lookOutput = this.buildLookNode();
    let postAaOutput: Node = lookOutput;
    if (this.fxaaEnabled && this.fxaaInputRtt && this.fxaaNode) {
      this.fxaaInputRtt.node = lookOutput;
      this.fxaaInputRtt.textureNeedsUpdate = true;
      if (this.fxaaInputRtt._quadMesh?.material) {
        this.fxaaInputRtt._quadMesh.material.fragmentNode = lookOutput;
        this.fxaaInputRtt._quadMesh.material.needsUpdate = true;
      }
      postAaOutput = this.fxaaNode;
    }
    this.pipeline.outputNode = this.hudOverlay
      ? this.hudOverlay.composeOverLdrNode(postAaOutput)
      : postAaOutput;
    this.pipeline.needsUpdate = true;
  }

  public get renderPipeline(): RenderPipeline {
    return this.pipeline;
  }

  public get currentQuality(): QualityPreset {
    return this.quality;
  }

  public get isWebGPU(): boolean {
    return this.webgpuBackend;
  }

  public get isFxaaEnabled(): boolean {
    return this.fxaaEnabled;
  }

  public get isBloomEnabled(): boolean {
    return this.bloomNode !== null;
  }

  public get bloomSmoothWidth(): number {
    return this.bloomNode ? this.bloomNode.smoothWidth.value : 0;
  }

  public get toneMappingMode(): ToneMappingMode {
    return this.activeToneMappingMode;
  }

  public get isLutBound(): boolean {
    return this.lutTexture !== null;
  }

  public get lookUniforms(): LookUniformsSnapshot {
    return {
      uWhiteBalance: this.uWhiteBalance,
      uCdlSlope: this.uCdlSlope,
      uCdlOffset: this.uCdlOffset,
      uCdlPower: this.uCdlPower,
      uCdlSaturation: this.uCdlSaturation,
      uVignette: this.uVignette,
      uVignetteSmoothness: this.uVignetteSmoothness,
      uLutIntensity: this.uLutIntensity,
    };
  }

  public get isGtaoEnabled(): boolean {
    return this.aoNode !== null;
  }

  public get hasNormalPrePass(): boolean {
    return this.gtaoNormalPrepass;
  }

  public get gtaoSamples(): number {
    return this.gtaoSamplesCount;
  }

  public get gtaoNode(): GTAONode | null {
    return this.aoNode;
  }

  public get blueNoiseLut(): THREE.DataTexture | null {
    return this.blueNoiseTexture;
  }

  public get fxaaRenderTarget(): THREE.RenderTarget | null {
    return this.fxaaInputRtt?.renderTarget ?? null;
  }

  public getCapabilities(): PostPipelineCapabilities {
    return {
      quality: this.quality,
      isWebGPU: this.webgpuBackend,
      hasNormalPrePass: this.gtaoNormalPrepass,
      isGtaoEnabled: this.aoNode !== null,
      isBloomEnabled: this.bloomNode !== null,
      isFxaaEnabled: this.fxaaEnabled,
    };
  }

  public getGbufferIsolationCapability(
    subMode:
      | 'albedo'
      | 'normal-view'
      | 'depth-linear'
      | 'ao'
      | 'roughness-metalness'
      | 'cluster-lights',
  ): GbufferIsolationCapability {
    if (subMode === 'normal-view' || subMode === 'ao') {
      if (!this.webgpuBackend) {
        return {
          supported: false,
          reason: `MRT normalView unavailable on tier ${this.quality} (webgl2 backend)`,
        };
      }
      if (this.quality !== 'high-60hz' || !this.gtaoNormalPrepass || !this.aoNode) {
        return {
          supported: false,
          reason: `MRT normalView unavailable on tier ${this.quality} (requires high-60hz with GTAO enabled)`,
        };
      }
    }
    return { supported: true };
  }

  public getDebugPassNodes(): {
    readonly scenePass: PassNode;
    readonly aoPrePassNode: PassNode | null;
    readonly aoNode: GTAONode | null;
    readonly aoBlurNode: BilateralBlurNode | null;
  } {
    return {
      scenePass: this.scenePass,
      aoPrePassNode: this.aoPrePassNode,
      aoNode: this.aoNode,
      aoBlurNode: this.aoBlurNode,
    };
  }

  /** Estimates resident GPU VRAM allocated for half-res GTAO, bilateral blur RTs, prepass, and blue-noise LUT. */
  public getGtaoVramBytes(width: number, height: number): number {
    if (!this.aoNode) return 0;
    const hw = Math.max(1, Math.round(width * 0.5));
    const hh = Math.max(1, Math.round(height * 0.5));
    const aoRtBytes = hw * hh * 1; // RedFormat UnsignedByte
    const blurRtBytes = hw * hh * 4 * 2; // horizontal + vertical RGBA8
    const prepassBytes = this.gtaoNormalPrepass
      ? width * height * 8 + width * height * 4 // HalfFloat RGBA normals + depth
      : width * height * 4; // Depth only
    return BLUE_NOISE_LUT_BYTES + aoRtBytes + blurRtBytes + prepassBytes;
  }

  /** Mutates bloom uniforms in-place with zero shader recompilation or object allocation. */
  public setBloomParameters(
    strength: number,
    radius: number,
    threshold: number,
    smoothWidth?: number,
  ): void {
    if (!this.bloomNode) return;
    this.bloomNode.strength.value = Math.max(0, safeFinite(strength, this.bloomNode.strength.value));
    this.bloomNode.radius.value = Math.max(0, Math.min(1, safeFinite(radius, this.bloomNode.radius.value)));
    this.bloomNode.threshold.value = Math.max(0, safeFinite(threshold, this.bloomNode.threshold.value));
    if (smoothWidth !== undefined) {
      this.bloomNode.smoothWidth.value = Math.max(
        1e-4,
        safeFinite(smoothWidth, this.bloomNode.smoothWidth.value),
      );
    }
  }

  /** Mutates linear HDR white-balance gain in-place with zero shader recompilation. */
  public setWhiteBalance(r: number, g: number, b: number): void {
    this.uWhiteBalance.value.set(
      Math.max(0, safeFinite(r, this.uWhiteBalance.value.x)),
      Math.max(0, safeFinite(g, this.uWhiteBalance.value.y)),
      Math.max(0, safeFinite(b, this.uWhiteBalance.value.z)),
    );
  }

  /** Mutates display-referred CDL, radial vignette, and LUT intensity uniforms with zero recompilation. */
  public setColorGrading(params: ColorGradingParams): void {
    if (params.slope !== undefined) {
      assignVec3Clamped(this.uCdlSlope.value, params.slope, 0);
    }
    if (params.offset !== undefined) {
      assignVec3Clamped(this.uCdlOffset.value, params.offset, -4);
    }
    if (params.power !== undefined) {
      assignVec3Clamped(this.uCdlPower.value, params.power, 1e-4);
    }
    if (params.saturation !== undefined) {
      this.uCdlSaturation.value = Math.max(
        0,
        safeFinite(params.saturation, this.uCdlSaturation.value),
      );
    }
    if (params.vignette !== undefined) {
      this.uVignette.value = Math.max(
        0,
        Math.min(1, safeFinite(params.vignette, this.uVignette.value)),
      );
    }
    if (params.vignetteSmoothness !== undefined) {
      this.uVignetteSmoothness.value = Math.max(
        0.02,
        Math.min(1, safeFinite(params.vignetteSmoothness, this.uVignetteSmoothness.value)),
      );
    }
    if (params.lutIntensity !== undefined) {
      this.uLutIntensity.value = Math.max(
        0,
        Math.min(1, safeFinite(params.lutIntensity, this.uLutIntensity.value)),
      );
    }
  }

  /** Switches output tone-mapping operator and marks `pipeline.needsUpdate` only when changed. */
  public setToneMappingMode(mode: ToneMappingMode): boolean {
    const target = TONE_MAPPING_MAP[mode];
    if (target === undefined) return false;
    this.activeToneMappingMode = mode;
    if (this.renderer.toneMapping === target) {
      return false;
    }
    this.renderer.toneMapping = target;
    this.pipeline.needsUpdate = true;
    return true;
  }

  /** Mutates `GTAONode` uniforms in-place with zero shader recompilation. */
  public setGtaoUniforms(params: GtaoUniformParams): boolean {
    if (!this.aoNode) return false;
    if (params.radius !== undefined) {
      this.aoNode.radius.value = Math.max(0.01, safeFinite(params.radius, this.aoNode.radius.value));
    }
    if (params.thickness !== undefined) {
      this.aoNode.thickness.value = Math.max(
        0.01,
        safeFinite(params.thickness, this.aoNode.thickness.value),
      );
    }
    if (params.scale !== undefined) {
      this.aoNode.scale.value = Math.max(0, safeFinite(params.scale, this.aoNode.scale.value));
    }
    return true;
  }

  /**
   * Lazily binds or unbinds an optional 3D LUT texture (`Data3DTexture`).
   * Rebuilds the output node ONLY when transitioning between unbound <-> bound states.
   */
  public setLutTexture(
    tex3D: THREE.Data3DTexture | null,
    size?: number,
    intensity?: number,
  ): boolean {
    if (intensity !== undefined) {
      this.uLutIntensity.value = Math.max(
        0,
        Math.min(1, safeFinite(intensity, this.uLutIntensity.value)),
      );
    }

    if (tex3D === null) {
      if (this.lutTexture === null) {
        return false;
      }
      this.lutTexture = null;
      this.lutTextureNode?.dispose?.();
      this.lutTextureNode = null;
      this.rebuildOutputGraph();
      return true;
    }

    const imgWidth = (tex3D.image as { width?: number } | undefined)?.width;
    const resolvedSize = Math.max(2, Math.floor(safeFinite(size ?? imgWidth, this.lutSize)));

    if (this.lutTexture === null) {
      this.lutTexture = tex3D;
      this.lutSize = resolvedSize;
      this.lutTextureNode = texture3D(tex3D);
      this.rebuildOutputGraph();
      return true;
    }

    this.lutTexture = tex3D;
    this.lutSize = resolvedSize;
    if (this.lutTextureNode) {
      this.lutTextureNode.value = tex3D;
    }
    if (this.lutNode) {
      this.lutNode.size.value = resolvedSize;
    }
    return false;
  }

  private disposeGtaoResources(): void {
    this.aoBlurNode?.dispose();
    this.aoNode?.dispose();
    this.aoPrePassNode?.dispose();
    this.blueNoiseTexture?.dispose();
    this.aoBlurNode = null;
    this.aoNode = null;
    this.aoPrePassNode = null;
    this.blueNoiseTexture = null;
    this.gtaoNormalPrepass = false;
    this.gtaoSamplesCount = 0;
  }

  private rebuildGtao(enableGtao: boolean): void {
    this.disposeGtaoResources();

    setPassContextNode(this.scenePass, null);

    if (enableGtao) {
      const useNormalPrepass = this.quality === 'high-60hz';
      this.gtaoNormalPrepass = useNormalPrepass;
      const samples = this.gtaoSamplesConfig ?? (useNormalPrepass ? 12 : 8);
      this.gtaoSamplesCount = samples;

      let depthTexNode: Node;
      let normalTexNode: Node | null = null;
      if (useNormalPrepass) {
        const prePass = pass(this.scene, this.camera);
        prePass.transparent = false;
        prePass.setMRT(mrt({ output: normalView }));
        this.aoPrePassNode = prePass;
        depthTexNode = prePass.getTextureNode('depth');
        normalTexNode = prePass.getTextureNode('output');
      } else {
        const dPass = depthPass(this.scene, this.camera);
        dPass.transparent = false;
        this.aoPrePassNode = dPass;
        depthTexNode = dPass.getTextureNode('depth');
      }

      const gtao = ao(depthTexNode, normalTexNode as unknown as Node, this.camera);
      gtao.resolutionScale = 0.5;
      gtao.samples.value = samples;
      gtao.radius.value = this.gtaoRadiusConfig ?? 0.35;
      if (this.gtaoThicknessConfig !== undefined) {
        gtao.thickness.value = Math.max(0.01, this.gtaoThicknessConfig);
      }
      if (this.gtaoScaleConfig !== undefined) {
        gtao.scale.value = Math.max(0, this.gtaoScaleConfig);
      }
      // Temporal slice rotation requires TAA (TRAANode) per GTAONode.js:166-176; keep OFF with FXAA-only output
      gtao.useTemporalFiltering = this.gtaoTemporalConfig ?? false;

      // Replace default 5x5 magic-square noise with our 64x64 deterministic Blue-Noise LUT (16 KiB)
      const bnTex = createBlueNoise64Texture();
      this.blueNoiseTexture = bnTex;
      replaceGtaoNoiseTexture(gtao, bnTex);

      const blur = bilateralBlur(gtao.getTextureNode(), undefined, 4, 0.1);
      this.aoNode = gtao;
      this.aoBlurNode = blur;

      setPassContextNode(
        this.scenePass,
        builtinAOContext(
          (blur.getTextureNode() as unknown as { sample: (u: Node) => { r: Node } }).sample(screenUV).r,
        ),
      );

      if (this.lastWidth > 0 && this.lastHeight > 0) {
        this.aoPrePassNode?.setSize(this.lastWidth, this.lastHeight);
        this.aoNode?.setSize(this.lastWidth, this.lastHeight);
      }
    }

    this.pipeline.needsUpdate = true;
  }

  /**
   * Dynamically enables or disables GTAO at runtime, disposing previous AO targets
   * and marking the scene pass / pipeline dirty for graph recompilation.
   * Safe no-op on WebGL 2 pipelines that do not enable GTAO or when unchanged.
   */
  public setGtaoEnabled(enabled: boolean): boolean {
    if (this.disposed) return false;
    if (!this.webgpuBackend && enabled) {
      return false;
    }
    const currentlyEnabled = this.aoNode !== null;
    if (currentlyEnabled === enabled) {
      return false;
    }
    this.rebuildGtao(enabled);
    return true;
  }

  public setExposure(exposure: number): void {
    this.renderer.toneMappingExposure = Math.max(0, safeFinite(exposure, this.renderer.toneMappingExposure));
  }

  public resize(width: number, height: number): void {
    this.lastWidth = width;
    this.lastHeight = height;
    this.scenePass.setSize(width, height);
    this.aoPrePassNode?.setSize(width, height);
    this.aoNode?.setSize(width, height);

    resizeBloomNodeSafely(this.bloomNode, width, height);
  }

  public render(): void {
    this.pipeline.render();
  }

  public dispose(): void {
    this.disposed = true;
    this.lutNode?.dispose?.();
    this.lutNode = null;
    this.lutTextureNode?.dispose?.();
    this.lutTextureNode = null;
    this.lutTexture = null;
    this.bloomNode?.dispose();
    this.disposeGtaoResources();
    this.fxaaInputRtt?.dispose?.();
    if (this.fxaaNode?.textureNode && this.fxaaNode.textureNode !== this.fxaaInputRtt) {
      this.fxaaNode.textureNode.dispose?.();
    }
    this.fxaaNode?.dispose?.();
    this.scenePass.dispose();
    this.pipeline.dispose();
  }
}
