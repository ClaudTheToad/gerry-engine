import * as THREE from 'three';
import {
  RenderPipeline,
  type Node,
  type PassNode,
  type WebGPURenderer,
} from 'three/webgpu';
import { builtinAOContext, depthPass, mrt, normalView, pass, renderOutput, rtt, screenUV } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import type BloomNode from 'three/addons/tsl/display/BloomNode.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import type GTAONode from 'three/addons/tsl/display/GTAONode.js';
import { bilateralBlur } from 'three/addons/tsl/display/BilateralBlurNode.js';
import type BilateralBlurNode from 'three/addons/tsl/display/BilateralBlurNode.js';
import type { ZeroGcTelemetryHud } from './telemetry-hud.js';
import type { QualityPreset } from './types.js';

export const BLUE_NOISE_LUT_SIZE = 64 as const;
export const BLUE_NOISE_LUT_BYTES = BLUE_NOISE_LUT_SIZE * BLUE_NOISE_LUT_SIZE * 4; // 16 KiB RGBA8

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
  readonly enableBloom?: boolean;
  readonly bloomStrength?: number;
  readonly bloomRadius?: number;
  readonly bloomThreshold?: number;
  readonly enableFxaa?: boolean;
  readonly enableGtao?: boolean;
  readonly enableGtaoTemporalFiltering?: boolean;
  readonly gtaoSamples?: number;
  readonly gtaoRadius?: number;
  readonly exposure?: number;
  readonly hudOverlay?: ZeroGcTelemetryHud | null;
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
 * Preset-driven AO & post execution chain:
 * - **`high-60hz`**: Z+normalView MRT prepass + Half-Res Blue-Noise `GTAONode` (`samples=12`) + `BilateralBlurNode` -> `builtinAOContext` + Bloom + RenderOutput(AgX) + FXAA
 * - **`competitive-120hz`**: depth-only prepass (`depthPass`, `normalNode=null`, Reversed-Z depth normal reconstruction with 0 extra color/normal MRT attachments) + Half-Res Blue-Noise `GTAONode` (`samples=8`) + `BilateralBlurNode` -> `builtinAOContext` + Bloom + RenderOutput + FXAA
 * - **`mobile-balanced`**: GTAO OFF, Bloom OFF, RenderOutput + optional FXAA
 */
export class EnginePostPipeline {
  private readonly renderer: WebGPURenderer;
  private readonly scene: THREE.Scene;
  private readonly camera: THREE.Camera;
  private readonly quality: QualityPreset;
  private readonly webgpuBackend: boolean;
  private readonly pipeline: RenderPipeline;
  private readonly scenePass: PassNode;
  private readonly gtaoSamplesConfig: number | undefined;
  private readonly gtaoRadiusConfig: number | undefined;
  private readonly gtaoTemporalConfig: boolean | undefined;
  private aoPrePassNode: PassNode | null = null;
  private aoNode: GTAONode | null = null;
  private aoBlurNode: BilateralBlurNode | null = null;
  private blueNoiseTexture: THREE.DataTexture | null = null;
  private readonly bloomNode: BloomNode | null;
  private readonly fxaaInputRtt: (Node & { renderTarget?: THREE.RenderTarget | null; dispose?: () => void }) | null;
  private readonly fxaaNode: (Node & { textureNode?: { dispose?: () => void }; dispose?: () => void }) | null;
  private readonly fxaaEnabled: boolean;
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
    this.gtaoSamplesConfig = config?.gtaoSamples;
    this.gtaoRadiusConfig = config?.gtaoRadius;
    this.gtaoTemporalConfig = config?.enableGtaoTemporalFiltering;
    const enableBloom = config?.enableBloom ?? quality !== 'mobile-balanced';
    const enableFxaa = config?.enableFxaa ?? true;
    const enableGtao = config?.enableGtao ?? (isWebGPU ? quality !== 'mobile-balanced' : false);
    this.fxaaEnabled = enableFxaa;

    renderer.toneMapping = THREE.AgXToneMapping;
    renderer.toneMappingExposure = config?.exposure ?? 1.05;

    this.pipeline = new RenderPipeline(renderer);
    // Must be false so `renderOutput()` runs explicitly BEFORE `fxaa()` (which expects sRGB LDR)
    this.pipeline.outputColorTransform = false;

    this.scenePass = pass(scene, camera);
    this.rebuildGtao(enableGtao);

    const sceneColor = this.scenePass.getTextureNode('output') as unknown as Node<'vec4'>;

    let hdrNode: Node = sceneColor;
    if (enableBloom) {
      const strength = config?.bloomStrength ?? 0.32;
      const radius = config?.bloomRadius ?? 0.38;
      const threshold = config?.bloomThreshold ?? 0.88;
      this.bloomNode = bloom(sceneColor, strength, radius, threshold);
      hdrNode = (sceneColor as unknown as { add: (n: Node) => Node }).add(this.bloomNode);
    } else {
      this.bloomNode = null;
    }

    const ldrOutput = renderOutput(hdrNode);
    let postAaOutput: Node = ldrOutput;
    if (enableFxaa) {
      const fxaaInputRtt = rtt(ldrOutput, null, null, { depthBuffer: false }) as unknown as Node & {
        renderTarget?: THREE.RenderTarget | null;
        dispose?: () => void;
      };
      this.fxaaInputRtt = fxaaInputRtt;
      const fxaaNode = fxaa(fxaaInputRtt) as unknown as Node & {
        textureNode?: { dispose?: () => void };
        dispose?: () => void;
      };
      this.fxaaNode = fxaaNode;
      postAaOutput = fxaaNode;
    } else {
      this.fxaaInputRtt = null;
      this.fxaaNode = null;
    }
    this.pipeline.outputNode = config?.hudOverlay
      ? config.hudOverlay.composeOverLdrNode(postAaOutput)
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
  public setBloomParameters(strength: number, radius: number, threshold: number): void {
    if (!this.bloomNode) return;
    this.bloomNode.strength.value = strength;
    this.bloomNode.radius.value = radius;
    this.bloomNode.threshold.value = threshold;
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

    const scenePassInternal = this.scenePass as unknown as {
      contextNode: Node | null;
      _contextNodeCache?: unknown;
      needsUpdate: boolean;
    };
    scenePassInternal.contextNode = null;
    scenePassInternal._contextNodeCache = null;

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
      // Temporal slice rotation requires TAA (TRAANode) per GTAONode.js:166-176; keep OFF with FXAA-only output
      gtao.useTemporalFiltering = this.gtaoTemporalConfig ?? false;

      // Replace default 5x5 magic-square noise with our 64x64 deterministic Blue-Noise LUT (16 KiB)
      const bnTex = createBlueNoise64Texture();
      this.blueNoiseTexture = bnTex;
      const gtaoInternal = gtao as unknown as {
        _noiseTexture?: THREE.DataTexture;
        _noiseNode?: { value: THREE.Texture };
      };
      gtaoInternal._noiseTexture?.dispose();
      gtaoInternal._noiseTexture = bnTex;
      if (gtaoInternal._noiseNode) {
        gtaoInternal._noiseNode.value = bnTex;
      }

      const blur = bilateralBlur(gtao.getTextureNode(), undefined, 4, 0.1);
      this.aoNode = gtao;
      this.aoBlurNode = blur;

      scenePassInternal.contextNode = builtinAOContext(
        (blur.getTextureNode() as unknown as { sample: (u: Node) => { r: Node } }).sample(screenUV).r,
      );

      if (this.lastWidth > 0 && this.lastHeight > 0) {
        this.aoPrePassNode?.setSize(this.lastWidth, this.lastHeight);
        this.aoNode?.setSize(this.lastWidth, this.lastHeight);
      }
    }

    scenePassInternal.needsUpdate = true;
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
    this.renderer.toneMappingExposure = exposure;
  }

  public resize(width: number, height: number): void {
    this.lastWidth = width;
    this.lastHeight = height;
    this.scenePass.setSize(width, height);
    this.aoPrePassNode?.setSize(width, height);
    this.aoNode?.setSize(width, height);

    const internalMats = (
      this.bloomNode as unknown as { _separableBlurMaterials?: unknown[] } | null
    )?._separableBlurMaterials;
    if (this.bloomNode && Array.isArray(internalMats) && internalMats.length > 0) {
      this.bloomNode.setSize(width, height);
    }
  }

  public render(): void {
    this.pipeline.render();
  }

  public dispose(): void {
    this.disposed = true;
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
