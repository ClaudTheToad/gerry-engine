import * as THREE from 'three';
import {
  RenderPipeline,
  type Node,
  type PassNode,
  type WebGPURenderer,
} from 'three/webgpu';
import { pass, renderOutput, rtt } from 'three/tsl';
import { bloom } from 'three/addons/tsl/display/BloomNode.js';
import type BloomNode from 'three/addons/tsl/display/BloomNode.js';
import { fxaa } from 'three/addons/tsl/display/FXAANode.js';
import type { ZeroGcTelemetryHud } from './telemetry-hud.js';
import type { QualityPreset } from './types.js';

export interface PostPipelineConfig {
  readonly quality?: QualityPreset;
  readonly enableBloom?: boolean;
  readonly bloomStrength?: number;
  readonly bloomRadius?: number;
  readonly bloomThreshold?: number;
  readonly enableFxaa?: boolean;
  readonly exposure?: number;
  readonly hudOverlay?: ZeroGcTelemetryHud | null;
}

/**
 * Node-based HDR Post-Processing Pipeline built on `THREE.RenderPipeline` (`three@0.188.0`,
 * replacing `THREE.PostProcessing` deprecated in `r183`).
 *
 * Execution chain (`RenderPipeline.js:62-75` compliant):
 * 1. `pass(scene, camera)` -> `HalfFloatType` (`rgba16float`) linear HDR color + Reversed-Z depth
 * 2. Single-pass separable mipmap `bloom(sceneColor, strength, radius, threshold)` in linear HDR
 * 3. `renderOutput(hdrComposite)` -> applies `AgXToneMapping` + Linear-to-sRGB + dithering
 * 4. `rtt(ldrOutput, null, null, { depthBuffer: false })` -> `fxaa(...)` -> perceptual LDR edge
 *    anti-aliasing with ZERO unused depth attachment (`outputColorTransform = false` prevents double tonemapping!)
 */
export class EnginePostPipeline {
  private readonly renderer: WebGPURenderer;
  private readonly pipeline: RenderPipeline;
  private readonly scenePass: PassNode;
  private readonly bloomNode: BloomNode | null;
  private readonly fxaaInputRtt: (Node & { renderTarget?: THREE.RenderTarget | null; dispose?: () => void }) | null;
  private readonly fxaaNode: (Node & { textureNode?: { dispose?: () => void }; dispose?: () => void }) | null;
  private readonly fxaaEnabled: boolean;

  constructor(
    renderer: WebGPURenderer,
    scene: THREE.Scene,
    camera: THREE.Camera,
    config?: PostPipelineConfig,
  ) {
    this.renderer = renderer;

    const quality = config?.quality ?? 'competitive-120hz';
    const enableBloom = config?.enableBloom ?? quality !== 'mobile-balanced';
    const enableFxaa = config?.enableFxaa ?? true;
    this.fxaaEnabled = enableFxaa;

    renderer.toneMapping = THREE.AgXToneMapping;
    renderer.toneMappingExposure = config?.exposure ?? 1.05;

    this.pipeline = new RenderPipeline(renderer);
    // Must be false so `renderOutput()` runs explicitly BEFORE `fxaa()` (which expects sRGB LDR)
    this.pipeline.outputColorTransform = false;

    this.scenePass = pass(scene, camera);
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
      // Explicit depthBuffer: false avoids allocating an unused full-resolution depth attachment
      // (~4 B/px: ~3.5 MiB at 1080p / ~16 MiB at 4K) inside FXAA's internal `convertToTexture` RTT.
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

  public get isFxaaEnabled(): boolean {
    return this.fxaaEnabled;
  }

  public get isBloomEnabled(): boolean {
    return this.bloomNode !== null;
  }

  public get fxaaRenderTarget(): THREE.RenderTarget | null {
    return this.fxaaInputRtt?.renderTarget ?? null;
  }

  /** Mutates bloom uniforms in-place with zero shader recompilation or object allocation. */
  public setBloomParameters(strength: number, radius: number, threshold: number): void {
    if (!this.bloomNode) return;
    this.bloomNode.strength.value = strength;
    this.bloomNode.radius.value = radius;
    this.bloomNode.threshold.value = threshold;
  }

  public setExposure(exposure: number): void {
    this.renderer.toneMappingExposure = exposure;
  }

  public resize(width: number, height: number): void {
    this.scenePass.setSize(width, height);
    // Note: `BloomNode.updateBefore()` automatically syncs `setSize()` from `renderer.getDrawingBufferSize()`
    // after `BloomNode.setup()` populates `_separableBlurMaterials` on first render.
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
    this.bloomNode?.dispose();
    this.fxaaInputRtt?.dispose?.();
    if (this.fxaaNode?.textureNode && this.fxaaNode.textureNode !== this.fxaaInputRtt) {
      this.fxaaNode.textureNode.dispose?.();
    }
    this.fxaaNode?.dispose?.();
    this.scenePass.dispose();
    this.pipeline.dispose();
  }
}
