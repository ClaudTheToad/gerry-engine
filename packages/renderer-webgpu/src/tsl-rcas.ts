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
  clamp,
  context,
  dot,
  float,
  max,
  min,
  passTexture,
  texture,
  textureSize,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';

export const RCAS_MAX_SHARPEN = 1.0 as const;
export const RCAS_MAX_NEGATIVE_LOBE = -0.1875 as const; // -(0.25 - 1/16)

const _quadMesh = /*@__PURE__*/ new QuadMesh(null as unknown as NodeMaterial);
const _size = /*@__PURE__*/ new THREE.Vector2();
let _rendererState: RendererUtils.RendererState = {} as RendererUtils.RendererState;

interface InternalNodeBuilder {
  getSharedContext(): Record<string, unknown>;
}

export interface RcasSampleEvaluation {
  readonly lobe: number;
  readonly weight: number;
  readonly lumaCenter: number;
  readonly lumaMin4: number;
  readonly lumaMax4: number;
  readonly rgb: readonly [number, number, number];
}

function clamp01Finite(v: number): number {
  return Number.isFinite(v) ? Math.max(0.0, Math.min(1.0, v)) : 0.0;
}

function rec709Luma(rgb: readonly [number, number, number]): number {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

/**
 * Pure CPU reference evaluation of FidelityFX RCAS 5-tap contrast-adaptive sharpening
 * in display-referred `[0, 1]` LDR space using Rec.709 luminance (`0.2126, 0.7152, 0.0722`),
 * local neighborhood soft-clamping, and adaptive negative lobe limiting (`[-0.1875, 0]`)
 * that prevents ringing/halos on hard `0 -> 1` edges while crisping mid-contrast detail.
 */
export function evaluateRcasContrastWeightCpu(
  center: readonly [number, number, number],
  north: readonly [number, number, number],
  south: readonly [number, number, number],
  west: readonly [number, number, number],
  east: readonly [number, number, number],
  sharpness: number,
): RcasSampleEvaluation {
  const c: [number, number, number] = [
    clamp01Finite(center[0]),
    clamp01Finite(center[1]),
    clamp01Finite(center[2]),
  ];
  const n: [number, number, number] = [
    clamp01Finite(north[0]),
    clamp01Finite(north[1]),
    clamp01Finite(north[2]),
  ];
  const s: [number, number, number] = [
    clamp01Finite(south[0]),
    clamp01Finite(south[1]),
    clamp01Finite(south[2]),
  ];
  const w: [number, number, number] = [
    clamp01Finite(west[0]),
    clamp01Finite(west[1]),
    clamp01Finite(west[2]),
  ];
  const e: [number, number, number] = [
    clamp01Finite(east[0]),
    clamp01Finite(east[1]),
    clamp01Finite(east[2]),
  ];

  const safeSharpness = Number.isFinite(sharpness)
    ? Math.max(0.0, Math.min(RCAS_MAX_SHARPEN, sharpness))
    : 0.0;

  const lumaCenter = rec709Luma(c);
  const lumaN = rec709Luma(n);
  const lumaS = rec709Luma(s);
  const lumaW = rec709Luma(w);
  const lumaE = rec709Luma(e);
  const lumaMin4 = Math.min(lumaN, lumaS, lumaW, lumaE);
  const lumaMax4 = Math.max(lumaN, lumaS, lumaW, lumaE);

  const lHitMin = Math.min(lumaMin4, lumaCenter) / Math.max(lumaMax4 * 4.0, 1e-4);
  const lHitMax =
    (1.0 - Math.max(lumaMax4, lumaCenter)) / Math.min(lumaMin4 * 4.0 - 4.0, -1e-4);
  const lobeLuma = Math.max(-lHitMin, lHitMax);

  let maxChannelLobe = lobeLuma;
  const mn4: [number, number, number] = [0, 0, 0];
  const mx4: [number, number, number] = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    const chMin4 = Math.min(n[ch]!, s[ch]!, w[ch]!, e[ch]!);
    const chMax4 = Math.max(n[ch]!, s[ch]!, w[ch]!, e[ch]!);
    mn4[ch] = chMin4;
    mx4[ch] = chMax4;

    const hitMin = Math.min(chMin4, c[ch]!) / Math.max(chMax4 * 4.0, 1e-4);
    const hitMax =
      (1.0 - Math.max(chMax4, c[ch]!)) / Math.min(chMin4 * 4.0 - 4.0, -1e-4);
    const chLobe = Math.max(-hitMin, hitMax);
    if (chLobe > maxChannelLobe) {
      maxChannelLobe = chLobe;
    }
  }

  const rawLobe = Math.max(RCAS_MAX_NEGATIVE_LOBE, Math.min(maxChannelLobe, 0.0));
  const rawProd = rawLobe * safeSharpness;
  const lobe = rawProd === 0 ? 0 : rawProd;
  const weight = -lobe === 0 ? 0 : -lobe * 4.0;
  const denom = Math.max(1.0 + 4.0 * lobe, 0.25);

  const out: [number, number, number] = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    const ringSum = n[ch]! + s[ch]! + w[ch]! + e[ch]!;
    const resolved = (c[ch]! + lobe * ringSum) / denom;
    const min5 = Math.min(mn4[ch]!, c[ch]!);
    const max5 = Math.max(mx4[ch]!, c[ch]!);
    const headroom = 0.5 * (max5 - min5);
    const lo = Math.max(0.0, min5 - headroom);
    const hi = Math.min(1.0, max5 + headroom);
    out[ch] = clamp01Finite(Math.max(lo, Math.min(hi, resolved)));
  }

  return {
    lobe,
    weight,
    lumaCenter,
    lumaMin4,
    lumaMax4,
    rgb: out,
  };
}

/**
 * Fused 5-Tap FidelityFX RCAS Sharpening Node (`SOTA-8`) operating in display-referred `[0, 1]` LDR space:
 * - Cross taps `(0,0), (0,-1), (0,+1), (-1,0), (+1,0)` with texel-center edge clamping (WebGL2 & WebGPU safe)
 * - Rec.709 luminance (`0.2126, 0.7152, 0.0722`) + per-channel adaptive negative lobe
 *   `max(-0.1875, min(lobe, 0.0))` with zero-division guards
 * - Local neighborhood soft-clamping and strict `[0, 1]` finite RGB clamping
 */
export function applyRcasSharpenNode(
  ldrInputTexNode: TextureNode,
  sharpnessUniform: UniformNode<'float'> | number = 0.25,
): Node<'vec4'> {
  const rawSharpness =
    typeof sharpnessUniform === 'number'
      ? float(Math.max(0.0, Math.min(RCAS_MAX_SHARPEN, sharpnessUniform)))
      : clamp(sharpnessUniform as unknown as Node<'float'>, float(0.0), float(RCAS_MAX_SHARPEN));

  const uvNode = (ldrInputTexNode.uvNode || uv()) as Node<'vec2'>;
  const rec709Weights = vec3(0.2126, 0.7152, 0.0722);

  return Fn(() => {
    const texSize = vec2(textureSize(ldrInputTexNode, 0)).toConst();
    const invSize = vec2(1.0).div(max(texSize, vec2(1.0))).toConst();
    const halfTexel = invSize.mul(0.5).toConst();
    const maxUv = vec2(1.0).sub(halfTexel).toConst();

    const sampleClamped = (ox: number, oy: number) =>
      clamp(
        ldrInputTexNode.sample(clamp(uvNode.add(invSize.mul(vec2(ox, oy))), halfTexel, maxUv)),
        vec4(0.0, 0.0, 0.0, 0.0),
        vec4(1.0, 1.0, 1.0, 1.0),
      );

    const c = sampleClamped(0, 0).toConst();
    const n = sampleClamped(0, -1).rgb.toConst();
    const s = sampleClamped(0, 1).rgb.toConst();
    const w = sampleClamped(-1, 0).rgb.toConst();
    const e = sampleClamped(1, 0).rgb.toConst();

    const cL = dot(c.rgb, rec709Weights).toConst();
    const nL = dot(n, rec709Weights).toConst();
    const sL = dot(s, rec709Weights).toConst();
    const wL = dot(w, rec709Weights).toConst();
    const eL = dot(e, rec709Weights).toConst();

    const mn4 = min(min(n, s), min(w, e)).toConst();
    const mx4 = max(max(n, s), max(w, e)).toConst();
    const mn4L = min(min(nL, sL), min(wL, eL)).toConst();
    const mx4L = max(max(nL, sL), max(wL, eL)).toConst();

    const hitMinRgb = min(mn4, c.rgb).div(max(mx4.mul(4.0), vec3(1e-4))).toConst();
    const hitMaxRgb = vec3(1.0)
      .sub(max(mx4, c.rgb))
      .div(min(mn4.mul(4.0).sub(4.0), vec3(-1e-4)))
      .toConst();
    const lobeRgb = max(hitMinRgb.negate(), hitMaxRgb).toConst();

    const hitMinL = min(mn4L, cL).div(max(mx4L.mul(4.0), float(1e-4))).toConst();
    const hitMaxL = float(1.0)
      .sub(max(mx4L, cL))
      .div(min(mn4L.mul(4.0).sub(4.0), float(-1e-4)))
      .toConst();
    const lobeLuma = max(hitMinL.negate(), hitMaxL).toConst();

    const rawLobe = max(
      float(RCAS_MAX_NEGATIVE_LOBE),
      min(max(max(lobeRgb.r, lobeRgb.g), max(lobeRgb.b, lobeLuma)), float(0.0)),
    ).toConst();
    const lobe = rawLobe.mul(rawSharpness).toConst();

    const resolved = n
      .add(s)
      .add(w)
      .add(e)
      .mul(lobe)
      .add(c.rgb)
      .div(max(lobe.mul(4.0).add(1.0), float(0.25)))
      .toConst();

    const min5 = min(mn4, c.rgb).toConst();
    const max5 = max(mx4, c.rgb).toConst();
    const headroom = max5.sub(min5).mul(0.5).toConst();
    const softLo = max(min5.sub(headroom), vec3(0.0)).toConst();
    const softHi = min(max5.add(headroom), vec3(1.0)).toConst();

    const finalRgb = clamp(clamp(resolved, softLo, softHi), vec3(0.0), vec3(1.0));
    return vec4(finalRgb, c.a);
  })();
}

/**
 * Self-contained SOTA-8 RCAS Pass Node (`RGBA8` `UnsignedByteType`) that pays **0 GPU pass
 * overhead and 0 VRAM** when `sharpness === 0`, and executes 5-tap RCAS when `sharpness > 0`.
 */
export class EngineRcasNode extends Node<'vec4'> {
  public static get type(): string {
    return 'EngineRcasNode';
  }

  public inputNode: Node;
  public readonly sharpness: UniformNode<'float'>;

  private _renderTarget: THREE.RenderTarget | null = null;
  private _inputTexNode: TextureNode | null = null;
  private _captureMaterial: NodeMaterial | null = null;
  private _textureNode: TextureNode | null = null;
  private _sharedContext: Node | null = null;
  private _lastWidth = 1;
  private _lastHeight = 1;
  private _isSetupComplete = false;

  constructor(inputNode: Node, sharpness: UniformNode<'float'> | number = 0.0) {
    super('vec4');

    this.inputNode = inputNode;
    this.sharpness =
      typeof sharpness === 'number'
        ? uniform(Math.max(0.0, Math.min(RCAS_MAX_SHARPEN, sharpness)))
        : sharpness;
    this.updateBeforeType = NodeUpdateType.FRAME;

    if (this.isActive && !this.isInputTextureNode()) {
      this.ensureRenderTargetAndMaterial();
    }
  }

  private isInputTextureNode(): boolean {
    return Boolean((this.inputNode as { isTextureNode?: boolean }).isTextureNode);
  }

  private ensureRenderTargetAndMaterial(): void {
    if (this._renderTarget === null) {
      const rt = new THREE.RenderTarget(this._lastWidth, this._lastHeight, {
        depthBuffer: false,
        format: THREE.RGBAFormat,
        type: THREE.UnsignedByteType,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        wrapS: THREE.ClampToEdgeWrapping,
        wrapT: THREE.ClampToEdgeWrapping,
      });
      rt.texture.name = 'EngineRCAS / Input (RGBA8)';
      rt.texture.generateMipmaps = false;
      this._renderTarget = rt;
      this._inputTexNode = texture(rt.texture);
      this._textureNode = passTexture(this as unknown as PassNode, rt.texture);
    }
    if (this._captureMaterial === null) {
      const mat = new NodeMaterial();
      mat.name = 'EngineRCAS / Capture';
      mat.depthTest = false;
      mat.depthWrite = false;
      this._captureMaterial = mat;
    }
    if (this._sharedContext) {
      this._captureMaterial.contextNode = this._sharedContext as unknown as NodeMaterial['contextNode'];
    }
    this._captureMaterial.fragmentNode = this.inputNode;
    this._captureMaterial.needsUpdate = true;
  }

  public get isActive(): boolean {
    return this.sharpness.value > 1e-4;
  }

  public get renderTarget(): THREE.RenderTarget | null {
    return this._renderTarget;
  }

  public get captureMaterial(): NodeMaterial | null {
    return this._captureMaterial;
  }

  public getTextureNode(): TextureNode | null {
    return this._textureNode;
  }

  public setSharpness(value: number): boolean {
    const wasActive = this.isActive;
    const safe = Number.isFinite(value)
      ? Math.max(0.0, Math.min(RCAS_MAX_SHARPEN, value))
      : 0.0;
    this.sharpness.value = safe;
    const nowActive = this.isActive;

    if (nowActive && !this.isInputTextureNode()) {
      this.ensureRenderTargetAndMaterial();
    }
    if (wasActive !== nowActive) {
      this.needsUpdate = true;
      return true;
    }
    return false;
  }

  public getVramBytes(width: number, height: number): number {
    if (!this.isActive || this.isInputTextureNode()) return 0;
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    return w * h * 4;
  }

  public setSize(width: number, height: number): void {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    this._lastWidth = w;
    this._lastHeight = h;
    this._renderTarget?.setSize(w, h);
  }

  public override updateBefore(frame: NodeFrame): boolean | undefined {
    const renderer = frame.renderer;
    if (!renderer || !this._isSetupComplete || !this.isActive || this.isInputTextureNode()) {
      return undefined;
    }
    this.ensureRenderTargetAndMaterial();
    if (!this._renderTarget || !this._captureMaterial) return undefined;

    _rendererState = RendererUtils.resetRendererState(renderer, _rendererState);

    const size = renderer.getDrawingBufferSize(_size);
    this.setSize(size.width, size.height);

    renderer.setRenderTarget(this._renderTarget);
    _quadMesh.material = this._captureMaterial;
    _quadMesh.name = 'EngineRCAS / Capture';
    _quadMesh.render(renderer);

    RendererUtils.restoreRendererState(renderer, _rendererState);
    return undefined;
  }

  public override setup(builder: NodeBuilder): Node {
    const internalBuilder = builder as unknown as InternalNodeBuilder;
    this._sharedContext = context(internalBuilder.getSharedContext());
    this._isSetupComplete = true;

    if (!this.isActive) {
      return this.inputNode;
    }

    if (this.isInputTextureNode()) {
      return applyRcasSharpenNode(this.inputNode as TextureNode, this.sharpness);
    }

    this.ensureRenderTargetAndMaterial();
    return applyRcasSharpenNode(this._inputTexNode!, this.sharpness);
  }

  public override dispose(): void {
    super.dispose();
    this._renderTarget?.dispose();
    this._renderTarget = null;
    this._inputTexNode = null;
    this._textureNode = null;
    this._captureMaterial?.dispose();
    this._captureMaterial = null;
    this._isSetupComplete = false;
  }
}

/**
 * Helper returning `postAaOutput` untouched (**0 overhead**, **0 RTT**) when `sharpness === 0`,
 * or wrapping it in {@link EngineRcasNode} when sharpening is active (`sharpness > 0`).
 */
export function createRcasPassNode(
  postAaOutput: Node,
  sharpness: UniformNode<'float'> | number,
): Node {
  const numeric =
    typeof sharpness === 'number'
      ? sharpness
      : (sharpness as unknown as { value?: number }).value ?? 0;
  if (!Number.isFinite(numeric) || numeric <= 1e-4) {
    return postAaOutput;
  }
  return new EngineRcasNode(postAaOutput, sharpness);
}
