import * as THREE from 'three';
import {
  Node,
  NodeMaterial,
  QuadMesh,
  RendererUtils,
  NodeUpdateType,
  type NodeBuilder,
  type NodeFrame,
  type PassNode,
  type TextureNode,
  type UniformNode,
} from 'three/webgpu';
import {
  Fn,
  add,
  clamp,
  context,
  float,
  isolate,
  luminance,
  max,
  passTexture,
  safeHalfFloat,
  smoothstep,
  texture,
  uniform,
  uv,
  vec2,
  vec4,
} from 'three/tsl';

export const DUAL_BLOOM_DESKTOP_MIPS = 6 as const;
export const DUAL_BLOOM_MOBILE_MIPS = 4 as const;
export const DUAL_BLOOM_DEFAULT_SMOOTH_WIDTH = 0.2 as const;

const _quadMesh = /*@__PURE__*/ new QuadMesh(null as unknown as NodeMaterial);
const _size = /*@__PURE__*/ new THREE.Vector2();
let _rendererState: RendererUtils.RendererState = {} as RendererUtils.RendererState;

interface InternalNodeBuilder {
  getSharedContext(): Record<string, unknown>;
  getNodeProperties(node: Node): Record<string, unknown>;
}

export interface DualKawaseBloomOptions {
  readonly mipCount?: number;
  readonly resolutionScale?: number;
  readonly smoothWidth?: number;
}

/**
 * Pure CPU reference evaluation of Jimenez 2014 13-tap Karis-weighted Mip-0 downsample.
 * Useful for deterministic verification of firefly suppression and energy conservation.
 */
export function evaluateKaris13TapGroupAverage(
  groups: readonly [
    readonly [number, number, number],
    readonly [number, number, number],
    readonly [number, number, number],
    readonly [number, number, number],
    readonly [number, number, number],
  ],
): [number, number, number] {
  const baseWeights = [0.5, 0.125, 0.125, 0.125, 0.125] as const;
  let r = 0;
  let g = 0;
  let b = 0;
  let wSum = 0;
  for (let i = 0; i < 5; i++) {
    const c = groups[i]!;
    const luma = 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    const w = baseWeights[i]! / (1.0 + Math.max(0, luma));
    r += c[0] * w;
    g += c[1] * w;
    b += c[2] * w;
    wSum += w;
  }
  const inv = wSum > 1e-5 ? 1 / wSum : 0;
  return [r * inv, g * inv, b * inv];
}

/**
 * Jimenez (2014) Energy-Conserving 13-Tap Dual-Kawase / Tent Bloom (`SOTA-3`).
 *
 * Replaces multi-target separable UnrealBloom (`11` HalfFloat RTs) with a single
 * 6-mip (Desktop) or 4-mip (Mobile) HalfFloat pyramid (`depthBuffer: false`):
 * - Mip 0: soft-knee luminance high-pass + 13-tap overlapping downsample with
 *   Karis inverse-luminance weighting `1 / (1 + luma)` (suppresses specular fireflies).
 * - Mips 1..N-1: energy-conserving 13-tap Jimenez downsample.
 * - Upsample N-1 -> 0: 9-tap 3×3 tent filter (`radius`) additively blended up the pyramid.
 * - Final output scaled by `strength` without mutating mip 0 in-place.
 */
export class DualKawaseBloomNode extends Node<'vec4'> {
  public static get type(): string {
    return 'DualKawaseBloomNode';
  }

  public inputNode: Node;
  public readonly strength: UniformNode<'float'>;
  public readonly radius: UniformNode<'float'>;
  public readonly threshold: UniformNode<'float'>;
  public readonly smoothWidth: UniformNode<'float'>;
  public readonly mipCount: number;

  private _resolutionScale: number;
  private readonly _mips: THREE.RenderTarget[] = [];
  private readonly _mipInvSizes: UniformNode<'vec2'>[] = [];
  private readonly _inputInvSize: UniformNode<'vec2'>;
  private readonly _mipInputs: TextureNode[] = [];
  private readonly _upsampleInputs: TextureNode[] = [];
  private _mip0Material: NodeMaterial | null = null;
  private readonly _downsampleMaterials: NodeMaterial[] = [];
  private readonly _upsampleMaterials: NodeMaterial[] = [];
  private readonly _textureOutput: TextureNode;
  private _isSetupComplete = false;

  constructor(
    inputNode: Node,
    strength: UniformNode<'float'> | number = 0.32,
    radius: UniformNode<'float'> | number = 0.38,
    threshold: UniformNode<'float'> | number = 0.88,
    options?: DualKawaseBloomOptions,
  ) {
    super('vec4');

    this.inputNode = inputNode;
    this.strength = typeof strength === 'number' ? uniform(strength) : strength;
    this.radius = typeof radius === 'number' ? uniform(radius) : radius;
    this.threshold = typeof threshold === 'number' ? uniform(threshold) : threshold;
    this.smoothWidth = uniform(
      Math.max(1e-4, options?.smoothWidth ?? DUAL_BLOOM_DEFAULT_SMOOTH_WIDTH),
    );

    const rawMips = options?.mipCount ?? DUAL_BLOOM_DESKTOP_MIPS;
    this.mipCount = Math.max(2, Math.min(8, Math.floor(rawMips)));
    this._resolutionScale = options?.resolutionScale ?? 0.5;
    this._inputInvSize = uniform(new THREE.Vector2(1 / 1280, 1 / 720));

    for (let i = 0; i < this.mipCount; i++) {
      const rt = new THREE.RenderTarget(1, 1, {
        depthBuffer: false,
        type: THREE.HalfFloatType,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        wrapS: THREE.ClampToEdgeWrapping,
        wrapT: THREE.ClampToEdgeWrapping,
      });
      rt.texture.name = `DualKawaseBloom / Mip ${i}`;
      rt.texture.generateMipmaps = false;
      this._mips.push(rt);
      this._mipInvSizes.push(uniform(new THREE.Vector2(1, 1)));
      this._mipInputs.push(texture(rt.texture));
      if (i > 0) {
        this._upsampleInputs.push(texture(rt.texture));
      }
    }

    this._textureOutput = passTexture(this as unknown as PassNode, this._mips[0]!.texture);
    this.updateBeforeType = NodeUpdateType.FRAME;
  }

  public get renderTargetCount(): number {
    return this._mips.length;
  }

  public get mipRenderTargets(): readonly THREE.RenderTarget[] {
    return this._mips;
  }

  public get isSetupComplete(): boolean {
    return this._isSetupComplete;
  }

  public getTextureNode(): TextureNode {
    return this._textureOutput;
  }

  public setResolutionScale(resolutionScale: number): this {
    this._resolutionScale = Math.max(0.125, Math.min(1.0, resolutionScale));
    return this;
  }

  public getResolutionScale(): number {
    return this._resolutionScale;
  }

  /** Estimates resident HalfFloat mip pyramid VRAM bytes (`depthBuffer: false`). */
  public getVramBytes(width: number, height: number): number {
    let w = Math.max(1, Math.floor(width * this._resolutionScale));
    let h = Math.max(1, Math.floor(height * this._resolutionScale));
    let total = 0;
    for (let i = 0; i < this.mipCount; i++) {
      total += w * h * 8; // RGBA16F = 8 bytes/pixel
      w = Math.max(1, Math.floor(w / 2));
      h = Math.max(1, Math.floor(h / 2));
    }
    return total;
  }

  /**
   * Resizes internal mip targets and uniform texel steps.
   * Guarded cleanly so calling `setSize()` prior to `setup()` never throws.
   */
  public setSize(width: number, height: number): void {
    const safeW = Math.max(1, Math.floor(width));
    const safeH = Math.max(1, Math.floor(height));
    this._inputInvSize.value.set(1 / safeW, 1 / safeH);

    let resX = Math.max(1, Math.floor(safeW * this._resolutionScale));
    let resY = Math.max(1, Math.floor(safeH * this._resolutionScale));

    for (let i = 0; i < this.mipCount; i++) {
      const rt = this._mips[i];
      const invUniform = this._mipInvSizes[i];
      if (rt) {
        rt.setSize(resX, resY);
      }
      if (invUniform) {
        invUniform.value.set(1 / resX, 1 / resY);
      }
      resX = Math.max(1, Math.floor(resX / 2));
      resY = Math.max(1, Math.floor(resY / 2));
    }
  }

  public override updateBefore(frame: NodeFrame): boolean | undefined {
    const renderer = frame.renderer;
    if (!renderer || !this._isSetupComplete || !this._mip0Material) return undefined;

    _rendererState = RendererUtils.resetRendererState(renderer, _rendererState);

    const size = renderer.getDrawingBufferSize(_size);
    this.setSize(size.width, size.height);

    // 1. Mip 0: soft-knee high-pass + 13-tap Karis-weighted downsample
    renderer.setRenderTarget(this._mips[0]!);
    _quadMesh.material = this._mip0Material;
    _quadMesh.name = 'DualKawaseBloom / Mip 0 Karis';
    _quadMesh.render(renderer);

    // 2. Mips 1..N-1: 13-tap downsample chain
    for (let i = 1; i < this.mipCount; i++) {
      const mat = this._downsampleMaterials[i - 1];
      if (!mat) continue;
      renderer.setRenderTarget(this._mips[i]!);
      _quadMesh.material = mat;
      _quadMesh.name = `DualKawaseBloom / Downsample ${i}`;
      _quadMesh.render(renderer);
    }

    // 3. Mips N-1..0: 9-tap 3x3 tent additive upsample chain
    renderer.autoClear = false;
    renderer.autoClearColor = false;
    for (let i = this.mipCount - 2; i >= 0; i--) {
      const mat = this._upsampleMaterials[i];
      if (!mat) continue;
      renderer.setRenderTarget(this._mips[i]!);
      _quadMesh.material = mat;
      _quadMesh.name = `DualKawaseBloom / Upsample ${i}`;
      _quadMesh.render(renderer);
    }

    RendererUtils.restoreRendererState(renderer, _rendererState);
    return undefined;
  }

  private sampleInputAt(tapUv: Node<'vec2'>): Node<'vec3'> {
    const clampedUv = clamp(tapUv, vec2(0.0, 0.0), vec2(1.0, 1.0));
    const inputAny = this.inputNode as unknown as {
      isTextureNode?: boolean;
      sample?: (u: Node<'vec2'>) => Node<'vec4'>;
      context?: (ctx: Record<string, unknown>) => Node<'vec4'>;
    };
    const sampled = (
      inputAny.isTextureNode && typeof inputAny.sample === 'function'
        ? inputAny.sample(clampedUv)
        : typeof inputAny.context === 'function'
          ? (isolate(inputAny.context({ getUV: () => clampedUv, forceUVContext: true })) as unknown as Node<'vec4'>)
          : (this.inputNode as unknown as Node<'vec4'>)
    );

    const safe = safeHalfFloat(sampled).toConst();
    const luma = luminance(safe.rgb).toConst();
    const knee = smoothstep(
      this.threshold,
      this.threshold.add(max(this.smoothWidth, float(1e-4))),
      luma,
    );
    return safe.rgb.mul(knee);
  }

  private buildMip0Material(sharedContext: Node): NodeMaterial {
    const uvNode = uv();
    const inv = this._inputInvSize;

    const mip0Pass = Fn(() => {
      const d = inv;
      const a = this.sampleInputAt(uvNode.add(d.mul(vec2(-2.0, -2.0)))).toConst();
      const b = this.sampleInputAt(uvNode.add(d.mul(vec2(0.0, -2.0)))).toConst();
      const c = this.sampleInputAt(uvNode.add(d.mul(vec2(2.0, -2.0)))).toConst();

      const dTap = this.sampleInputAt(uvNode.add(d.mul(vec2(-1.0, -1.0)))).toConst();
      const eTap = this.sampleInputAt(uvNode.add(d.mul(vec2(1.0, -1.0)))).toConst();

      const f = this.sampleInputAt(uvNode.add(d.mul(vec2(-2.0, 0.0)))).toConst();
      const g = this.sampleInputAt(uvNode).toConst();
      const h = this.sampleInputAt(uvNode.add(d.mul(vec2(2.0, 0.0)))).toConst();

      const iTap = this.sampleInputAt(uvNode.add(d.mul(vec2(-1.0, 1.0)))).toConst();
      const jTap = this.sampleInputAt(uvNode.add(d.mul(vec2(1.0, 1.0)))).toConst();

      const k = this.sampleInputAt(uvNode.add(d.mul(vec2(-2.0, 2.0)))).toConst();
      const l = this.sampleInputAt(uvNode.add(d.mul(vec2(0.0, 2.0)))).toConst();
      const m = this.sampleInputAt(uvNode.add(d.mul(vec2(2.0, 2.0)))).toConst();

      // 5 overlapping 2x2 quad averages weighted by Jimenez Karis inverse-luminance 1/(1+luma)
      const grp0 = add(dTap, eTap, iTap, jTap).mul(0.25).toConst();
      const grp1 = add(a, b, f, g).mul(0.25).toConst();
      const grp2 = add(b, c, g, h).mul(0.25).toConst();
      const grp3 = add(f, g, k, l).mul(0.25).toConst();
      const grp4 = add(g, h, l, m).mul(0.25).toConst();

      const w0 = float(0.5).div(float(1.0).add(max(luminance(grp0), float(0.0)))).toConst();
      const w1 = float(0.125).div(float(1.0).add(max(luminance(grp1), float(0.0)))).toConst();
      const w2 = float(0.125).div(float(1.0).add(max(luminance(grp2), float(0.0)))).toConst();
      const w3 = float(0.125).div(float(1.0).add(max(luminance(grp3), float(0.0)))).toConst();
      const w4 = float(0.125).div(float(1.0).add(max(luminance(grp4), float(0.0)))).toConst();

      const wSum = max(add(w0, w1, w2, w3, w4), float(1e-5));
      const karisRgb = grp0
        .mul(w0)
        .add(grp1.mul(w1))
        .add(grp2.mul(w2))
        .add(grp3.mul(w3))
        .add(grp4.mul(w4))
        .div(wSum);

      return vec4(karisRgb, 1.0);
    });

    const mat = new NodeMaterial();
    mat.contextNode = sharedContext as unknown as NodeMaterial['contextNode'];
    mat.fragmentNode = mip0Pass();
    mat.name = 'DualKawaseBloom_Mip0Karis';
    mat.depthTest = false;
    mat.depthWrite = false;
    mat.needsUpdate = true;
    return mat;
  }

  private buildDownsampleMaterial(
    sharedContext: Node,
    srcTexNode: TextureNode,
    srcInvSize: UniformNode<'vec2'>,
    mipIndex: number,
  ): NodeMaterial {
    const uvNode = uv();
    const downsamplePass = Fn(() => {
      const d = srcInvSize;
      const sampleSrc = (offX: number, offY: number) =>
        srcTexNode.sample(clamp(uvNode.add(d.mul(vec2(offX, offY))), vec2(0.0, 0.0), vec2(1.0, 1.0))).rgb;

      const a = sampleSrc(-2, -2);
      const b = sampleSrc(0, -2);
      const c = sampleSrc(2, -2);

      const dTap = sampleSrc(-1, -1);
      const eTap = sampleSrc(1, -1);

      const f = sampleSrc(-2, 0);
      const g = srcTexNode.sample(uvNode).rgb;
      const h = sampleSrc(2, 0);

      const iTap = sampleSrc(-1, 1);
      const jTap = sampleSrc(1, 1);

      const k = sampleSrc(-2, 2);
      const l = sampleSrc(0, 2);
      const m = sampleSrc(2, 2);

      // Exact Jimenez 13-tap distribution: 4*0.125 + 4*0.03125 + 4*0.0625 + 1*0.125 = 1.0
      const outRgb = g
        .mul(0.125)
        .add(add(dTap, eTap, iTap, jTap).mul(0.125))
        .add(add(a, c, k, m).mul(0.03125))
        .add(add(b, f, h, l).mul(0.0625));

      return vec4(outRgb, 1.0);
    });

    const mat = new NodeMaterial();
    mat.contextNode = sharedContext as unknown as NodeMaterial['contextNode'];
    mat.fragmentNode = downsamplePass();
    mat.name = `DualKawaseBloom_Down_${mipIndex}`;
    mat.depthTest = false;
    mat.depthWrite = false;
    mat.needsUpdate = true;
    return mat;
  }

  private buildUpsampleMaterial(
    sharedContext: Node,
    srcTexNode: TextureNode,
    srcInvSize: UniformNode<'vec2'>,
    targetMipIndex: number,
  ): NodeMaterial {
    const uvNode = uv();
    const upsamplePass = Fn(() => {
      // Scale tent spread smoothly with `radius` in [0, 1]
      const spread = srcInvSize.mul(clamp(this.radius, float(0.0), float(1.0)).mul(1.6)).toConst();
      const sampleSrc = (ox: number, oy: number) =>
        srcTexNode.sample(clamp(uvNode.add(spread.mul(vec2(ox, oy))), vec2(0.0, 0.0), vec2(1.0, 1.0))).rgb;

      // 9-tap 3x3 tent filter [1,2,1; 2,4,2; 1,2,1] / 16
      const corners = add(sampleSrc(-1, -1), sampleSrc(1, -1), sampleSrc(-1, 1), sampleSrc(1, 1));
      const edges = add(sampleSrc(0, -1), sampleSrc(-1, 0), sampleSrc(1, 0), sampleSrc(0, 1)).mul(2.0);
      const center = srcTexNode.sample(uvNode).rgb.mul(4.0);

      // Weight 0.65 per mip keeps multi-mip geometric energy (~2.6x) aligned with UnrealBloom presets
      const tent = corners.add(edges).add(center).mul((1 / 16) * 0.65);
      return vec4(tent, 1.0);
    });

    const mat = new NodeMaterial();
    mat.contextNode = sharedContext as unknown as NodeMaterial['contextNode'];
    mat.fragmentNode = upsamplePass();
    mat.name = `DualKawaseBloom_Up_${targetMipIndex}`;
    mat.blending = THREE.AdditiveBlending;
    mat.premultipliedAlpha = true;
    mat.transparent = true;
    mat.depthTest = false;
    mat.depthWrite = false;
    mat.needsUpdate = true;
    return mat;
  }

  public override setup(builder: NodeBuilder): Node {
    const internalBuilder = builder as unknown as InternalNodeBuilder;
    const sharedContext = context(internalBuilder.getSharedContext());

    this._mip0Material?.dispose();
    for (const m of this._downsampleMaterials) m.dispose();
    for (const m of this._upsampleMaterials) m.dispose();
    this._downsampleMaterials.length = 0;
    this._upsampleMaterials.length = 0;

    this._mip0Material = this.buildMip0Material(sharedContext);

    for (let i = 1; i < this.mipCount; i++) {
      this._downsampleMaterials.push(
        this.buildDownsampleMaterial(
          sharedContext,
          this._mipInputs[i - 1]!,
          this._mipInvSizes[i - 1]!,
          i,
        ),
      );
    }

    for (let i = 0; i < this.mipCount - 1; i++) {
      this._upsampleMaterials.push(
        this.buildUpsampleMaterial(
          sharedContext,
          this._upsampleInputs[i]!,
          this._mipInvSizes[i + 1]!,
          i,
        ),
      );
    }

    this._isSetupComplete = true;

    return vec4(this._textureOutput.rgb.mul(this.strength), float(0.0));
  }

  public override dispose(): void {
    super.dispose();
    for (const rt of this._mips) {
      rt.dispose();
    }
    this._mip0Material?.dispose();
    this._mip0Material = null;
    for (const m of this._downsampleMaterials) {
      m.dispose();
    }
    for (const m of this._upsampleMaterials) {
      m.dispose();
    }
    this._downsampleMaterials.length = 0;
    this._upsampleMaterials.length = 0;
    this._isSetupComplete = false;
  }
}

export function dualKawaseBloom(
  node: Node,
  strength?: UniformNode<'float'> | number,
  radius?: UniformNode<'float'> | number,
  threshold?: UniformNode<'float'> | number,
  options?: DualKawaseBloomOptions,
): DualKawaseBloomNode {
  return new DualKawaseBloomNode(node, strength, radius, threshold, options);
}
