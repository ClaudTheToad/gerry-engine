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
  type WebGPURenderer,
} from 'three/webgpu';
import {
  Fn,
  add,
  clamp,
  context,
  float,
  luminance,
  max,
  mix,
  passTexture,
  safeHalfFloat,
  select,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';

export const PREV_HDR_MIP_COUNT = 5 as const;
export const PREV_HDR_DEFAULT_MAX_LUMINANCE = 12.0 as const;
export const PREV_HDR_DEFAULT_JUMP_METERS = 10.0 as const;
export const PREV_HDR_DEFAULT_MIN_FWD_DOT = 0.2 as const;

const _quadMesh = /*@__PURE__*/ new QuadMesh(null as unknown as NodeMaterial);
const _size = /*@__PURE__*/ new THREE.Vector2();
const _currCamPos = /*@__PURE__*/ new THREE.Vector3();
const _currCamFwd = /*@__PURE__*/ new THREE.Vector3();
let _rendererState: RendererUtils.RendererState = {} as RendererUtils.RendererState;

interface InternalNodeBuilder {
  getSharedContext(): Record<string, unknown>;
}

export interface PrevHdrPyramidOptions {
  readonly renderer?: WebGPURenderer | null;
  readonly maxLuminance?: number;
  readonly jumpThresholdMeters?: number;
  readonly minForwardDot?: number;
}

export interface PrevHdrCameraTransitionResult {
  readonly valid: boolean;
  readonly deltaPos: number;
  readonly forwardDot: number;
}

function safeFinite(val: number | undefined, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function createPlaceholderHdrTexture(): THREE.DataTexture {
  const data = new Uint16Array([0, 0, 0, 0]);
  const tex = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.name = 'PrevHdrPyramid / Placeholder';
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function supportsRg11b10Renderable(renderer: unknown): boolean {
  if (!renderer || typeof renderer !== 'object') return false;
  const r = renderer as {
    backend?: { isWebGPUBackend?: boolean };
    hasFeature?: (feature: string) => boolean;
  };
  if (r.backend?.isWebGPUBackend !== true || typeof r.hasFeature !== 'function') {
    return false;
  }
  try {
    return r.hasFeature('rg11b10ufloat-renderable') === true;
  } catch {
    return false;
  }
}

/**
 * Pure CPU reference for hue-preserving luminance firefly clamping (`uMaxLuminance`).
 */
export function clampHdrFireflyCpu(
  rgb: readonly [number, number, number],
  maxLuminance: number,
): [number, number, number] {
  const r = Number.isFinite(rgb[0]) ? Math.max(0, rgb[0]) : 0;
  const g = Number.isFinite(rgb[1]) ? Math.max(0, rgb[1]) : 0;
  const b = Number.isFinite(rgb[2]) ? Math.max(0, rgb[2]) : 0;
  const maxLuma = Math.max(1e-4, safeFinite(maxLuminance, PREV_HDR_DEFAULT_MAX_LUMINANCE));
  const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  if (luma <= maxLuma) {
    return [r, g, b];
  }
  const scale = maxLuma / Math.max(luma, 1e-4);
  return [r * scale, g * scale, b * scale];
}

/**
 * Pure CPU reference for camera continuity gating (`|Δpos| <= 10m` and `dot(fwdPrev, fwdCurr) >= 0.2`).
 */
export function evaluatePrevHdrCameraTransitionCpu(
  hasPriorHistory: boolean,
  prevPos: readonly [number, number, number],
  prevFwd: readonly [number, number, number],
  currPos: readonly [number, number, number],
  currFwd: readonly [number, number, number],
  jumpThresholdMeters: number = PREV_HDR_DEFAULT_JUMP_METERS,
  minForwardDot: number = PREV_HDR_DEFAULT_MIN_FWD_DOT,
): PrevHdrCameraTransitionResult {
  const dx = currPos[0] - prevPos[0];
  const dy = currPos[1] - prevPos[1];
  const dz = currPos[2] - prevPos[2];
  const deltaPos = Math.hypot(dx, dy, dz);
  const forwardDot =
    currFwd[0] * prevFwd[0] + currFwd[1] * prevFwd[1] + currFwd[2] * prevFwd[2];

  if (
    !hasPriorHistory ||
    !Number.isFinite(deltaPos) ||
    !Number.isFinite(forwardDot) ||
    deltaPos > jumpThresholdMeters ||
    forwardDot < minForwardDot
  ) {
    return { valid: false, deltaPos, forwardDot };
  }
  return { valid: true, deltaPos, forwardDot };
}

/**
 * Shared `t-1` 5-Mip Half-Res HDR Color Pyramid (`W/2 x H/2 .. W/32 x H/32`) for F2b SSR and F2a SSGI.
 *
 * - Reads `texture(sceneOutputTexture)` using a plain `TextureNode` (NOT `PassTextureNode`) to avoid
 *   introducing a `PassNode` dependency cycle before `scenePass`.
 * - Mip 0 performs 13-tap Jimenez Karis inverse-luminance downsampling with hue-preserving
 *   firefly luminance clamping (`uMaxLuminance`, default `12.0`).
 * - Mips 1..4 perform 4-tap bilinear downsampling.
 * - Uses `RGBFormat + UnsignedInt101111Type` (`rg11b10ufloat`) ONLY when
 *   `renderer.backend.isWebGPUBackend && renderer.hasFeature('rg11b10ufloat-renderable')`;
 *   silently falls back to `RGBAFormat + HalfFloatType` (`rgba16float`) with zero `console.warn`/`error`.
 * - Tracks `uHistoryValid` (`0.0` on Frame 0, reset on `resize()` or camera jump `|Δpos| > 10m` or
 *   `dot(fwdPrev, fwdCurr) < 0.2`), `prevViewMatrix`, and `prevViewProjMatrix`.
 */
export class PrevHdrPyramidNode extends Node<'vec4'> {
  public static get type(): string {
    return 'PrevHdrPyramidNode';
  }

  public readonly mipCount = PREV_HDR_MIP_COUNT;
  public readonly uMaxLuminance: UniformNode<'float'>;
  public readonly uHistoryValid: UniformNode<'float'>;
  public readonly prevViewMatrix = new THREE.Matrix4();
  public readonly prevViewProjMatrix = new THREE.Matrix4();
  public readonly uPrevViewMatrix: UniformNode<'mat4'>;
  public readonly uPrevViewProjMatrix: UniformNode<'mat4'>;

  private readonly _jumpThresholdMeters: number;
  private readonly _minForwardDot: number;
  private readonly _placeholderTex: THREE.DataTexture;
  private _sourceTexture: THREE.Texture | null;
  private readonly _sourceTexNode: TextureNode;
  private readonly _sourceInvSize: UniformNode<'vec2'>;

  private readonly _mips: THREE.RenderTarget[] = [];
  private readonly _mipInvSizes: UniformNode<'vec2'>[] = [];
  private readonly _mipInputs: TextureNode[] = [];
  private readonly _consumerMipNodes: TextureNode[] = [];
  private _mip0Material: NodeMaterial | null = null;
  private readonly _downsampleMaterials: NodeMaterial[] = [];
  private readonly _textureOutput: TextureNode;

  private _useRg11b10 = false;
  private _formatLocked = false;
  private _width = 0;
  private _height = 0;
  private _hasCapturedFrame = false;
  private _capturedThisFrame = false;
  private readonly _prevCameraPos = new THREE.Vector3();
  private readonly _prevCameraFwd = new THREE.Vector3(0, 0, -1);
  private _sharedContext: Node | null = null;
  private _isSetupComplete = false;
  private _disposed = false;

  constructor(
    sceneOutputTexture: THREE.Texture | null = null,
    options?: PrevHdrPyramidOptions,
  ) {
    super('vec4');

    this._jumpThresholdMeters = Math.max(
      0.01,
      safeFinite(options?.jumpThresholdMeters, PREV_HDR_DEFAULT_JUMP_METERS),
    );
    this._minForwardDot = Math.max(
      -1,
      Math.min(1, safeFinite(options?.minForwardDot, PREV_HDR_DEFAULT_MIN_FWD_DOT)),
    );

    this.uMaxLuminance = uniform(
      Math.max(1e-4, safeFinite(options?.maxLuminance, PREV_HDR_DEFAULT_MAX_LUMINANCE)),
    );
    this.uHistoryValid = uniform(0.0);
    this.uPrevViewMatrix = uniform(this.prevViewMatrix);
    this.uPrevViewProjMatrix = uniform(this.prevViewProjMatrix);

    this._placeholderTex = createPlaceholderHdrTexture();
    this._sourceTexture = sceneOutputTexture;
    // Plain TextureNode (NEVER passTexture) so sampling t-1 HDR creates zero PassNode DAG cycle
    this._sourceTexNode = texture(sceneOutputTexture ?? this._placeholderTex);
    this._sourceInvSize = uniform(new THREE.Vector2(1 / 1280, 1 / 720));

    this._useRg11b10 = supportsRg11b10Renderable(options?.renderer);

    const rtFormat = this._useRg11b10 ? THREE.RGBFormat : THREE.RGBAFormat;
    const rtType = this._useRg11b10 ? THREE.UnsignedInt101111Type : THREE.HalfFloatType;

    for (let i = 0; i < this.mipCount; i++) {
      const rt = new THREE.RenderTarget(1, 1, {
        depthBuffer: false,
        format: rtFormat,
        type: rtType,
        minFilter: THREE.LinearFilter,
        magFilter: THREE.LinearFilter,
        wrapS: THREE.ClampToEdgeWrapping,
        wrapT: THREE.ClampToEdgeWrapping,
      });
      rt.texture.name = `PrevHdrPyramid / Mip ${i}`;
      rt.texture.colorSpace = THREE.NoColorSpace;
      rt.texture.generateMipmaps = false;
      this._mips.push(rt);
      this._mipInvSizes.push(uniform(new THREE.Vector2(1, 1)));
      this._mipInputs.push(texture(rt.texture));
      this._consumerMipNodes.push(passTexture(this as unknown as PassNode, rt.texture));
    }

    this._textureOutput = this._consumerMipNodes[0]!;
    this.updateBeforeType = NodeUpdateType.FRAME;
  }

  public get isUsingRg11b10UFloat(): boolean {
    return this._useRg11b10;
  }

  public get isHistoryValid(): boolean {
    return this.uHistoryValid.value > 0.5;
  }

  public get hasCapturedFrame(): boolean {
    return this._hasCapturedFrame;
  }

  public get isSetupComplete(): boolean {
    return this._isSetupComplete;
  }

  public get mipRenderTargets(): readonly THREE.RenderTarget[] {
    return this._mips;
  }

  public getTextureNode(): TextureNode {
    return this._textureOutput;
  }

  public getMipTextureNode(mipIndex: number): TextureNode {
    const clamped = Math.max(0, Math.min(this.mipCount - 1, Math.floor(mipIndex)));
    return this._consumerMipNodes[clamped]!;
  }

  /**
   * Samples the `t-1` HDR pyramid with smooth piecewise-linear LOD blending across mips `0..4`
   * (zero hardware mipmap overlap hazard).
   */
  public sampleAtLod(uvNode: Node<'vec2'>, lodNode: Node<'float'>): Node<'vec3'> {
    const clampedUv = clamp(uvNode, vec2(0.0, 0.0), vec2(1.0, 1.0));
    const l = clamp(lodNode, float(0.0), float(this.mipCount - 1));
    const c0 = this._consumerMipNodes[0]!.sample(clampedUv).level(float(0.0)).rgb;
    const c1 = this._consumerMipNodes[1]!.sample(clampedUv).level(float(0.0)).rgb;
    const c2 = this._consumerMipNodes[2]!.sample(clampedUv).level(float(0.0)).rgb;
    const c3 = this._consumerMipNodes[3]!.sample(clampedUv).level(float(0.0)).rgb;
    const c4 = this._consumerMipNodes[4]!.sample(clampedUv).level(float(0.0)).rgb;

    const b01 = mix(c0, c1, clamp(l, float(0.0), float(1.0)));
    const b12 = mix(c1, c2, clamp(l.sub(1.0), float(0.0), float(1.0)));
    const b23 = mix(c2, c3, clamp(l.sub(2.0), float(0.0), float(1.0)));
    const b34 = mix(c3, c4, clamp(l.sub(3.0), float(0.0), float(1.0)));

    return select(
      l.lessThan(1.0),
      b01,
      select(l.lessThan(2.0), b12, select(l.lessThan(3.0), b23, b34)),
    );
  }

  public setSourceTexture(sceneOutputTexture: THREE.Texture | null): void {
    if (this._sourceTexture === sceneOutputTexture) return;
    this._sourceTexture = sceneOutputTexture;
    this._sourceTexNode.value = sceneOutputTexture ?? this._placeholderTex;
    this.invalidateHistory();
  }

  public invalidateHistory(): void {
    this._hasCapturedFrame = false;
    this._capturedThisFrame = false;
    this.uHistoryValid.value = 0.0;
  }

  /**
   * Computes exact resident VRAM bytes across the 5 half-res mips (`W/2 x H/2 .. W/32 x H/32`).
   * `RG11B10UFloat` = `4 B/px`; fallback `RGBA16Float` = `8 B/px`.
   */
  public getVramBytes(width = this._width, height = this._height): number {
    const safeW = Math.max(0, Math.floor(width));
    const safeH = Math.max(0, Math.floor(height));
    if (safeW === 0 || safeH === 0) return 0;

    const bpp = this._useRg11b10 ? 4 : 8;
    let total = 0;
    let mw = Math.max(1, Math.floor(safeW / 2));
    let mh = Math.max(1, Math.floor(safeH / 2));
    for (let i = 0; i < this.mipCount; i++) {
      total += mw * mh * bpp;
      mw = Math.max(1, Math.floor(mw / 2));
      mh = Math.max(1, Math.floor(mh / 2));
    }
    return total;
  }

  public setSize(width: number, height: number): boolean {
    if (this._disposed) return false;
    const safeW = Math.max(1, Math.floor(width));
    const safeH = Math.max(1, Math.floor(height));
    const changed = safeW !== this._width || safeH !== this._height;
    this._width = safeW;
    this._height = safeH;
    this._sourceInvSize.value.set(1 / safeW, 1 / safeH);

    let mw = Math.max(1, Math.floor(safeW / 2));
    let mh = Math.max(1, Math.floor(safeH / 2));
    for (let i = 0; i < this.mipCount; i++) {
      const rt = this._mips[i]!;
      if (rt.width !== mw || rt.height !== mh) {
        rt.setSize(mw, mh);
      }
      this._mipInvSizes[i]!.value.set(1 / mw, 1 / mh);
      mw = Math.max(1, Math.floor(mw / 2));
      mh = Math.max(1, Math.floor(mh / 2));
    }

    if (changed) {
      this.invalidateHistory();
    }
    return changed;
  }

  /**
   * Evaluates camera continuity before Frame `t` consumes `t-1` history (`SSR`/`SSGI`),
   * invalidating `uHistoryValid` if `|Δpos| > 10m` or `dot(fwdPrev, fwdCurr) < 0.2`.
   */
  public beginFrame(camera: THREE.Camera | null): boolean {
    this._capturedThisFrame = false;
    if (!this._hasCapturedFrame || !this._sourceTexture || !camera) {
      this.uHistoryValid.value = 0.0;
      return false;
    }

    camera.updateMatrixWorld();
    _currCamPos.setFromMatrixPosition(camera.matrixWorld);
    _currCamFwd.set(0, 0, -1).transformDirection(camera.matrixWorld).normalize();

    const transition = evaluatePrevHdrCameraTransitionCpu(
      this._hasCapturedFrame,
      [this._prevCameraPos.x, this._prevCameraPos.y, this._prevCameraPos.z],
      [this._prevCameraFwd.x, this._prevCameraFwd.y, this._prevCameraFwd.z],
      [_currCamPos.x, _currCamPos.y, _currCamPos.z],
      [_currCamFwd.x, _currCamFwd.y, _currCamFwd.z],
      this._jumpThresholdMeters,
      this._minForwardDot,
    );

    this.uHistoryValid.value = transition.valid ? 1.0 : 0.0;
    return transition.valid;
  }

  /**
   * Downsamples the just-rendered HDR `sceneOutputTexture` into the 5 half-res mips and records
   * `prevViewMatrix`, `prevViewProjMatrix`, and camera pose for Frame `t+1`.
   *
   * Optional `sourceWidth`/`sourceHeight` allow sampling from an upscaled/resolved HDR buffer
   * (e.g. `1.0x` `taaNode.resolveRenderTarget.texture`) with exact `1/sourceWidth, 1/sourceHeight`
   * Karis taps while sizing the mip pyramid strictly from `(width, height)` (`inW, inH`).
   */
  public capture(
    renderer: WebGPURenderer | null,
    camera: THREE.Camera | null,
    sceneOutputTexture?: THREE.Texture | null,
    width?: number,
    height?: number,
    sourceWidth?: number,
    sourceHeight?: number,
  ): boolean {
    if (this._disposed || !renderer || !camera) return false;
    if (sceneOutputTexture !== undefined) {
      if (this._sourceTexture !== sceneOutputTexture) {
        this._sourceTexture = sceneOutputTexture;
        this._sourceTexNode.value = sceneOutputTexture ?? this._placeholderTex;
      }
    }
    if (!this._sourceTexture) {
      this.invalidateHistory();
      return false;
    }

    this.syncFormatForRenderer(renderer);
    this.ensureMaterialsBuilt(renderer);
    if (!this._mip0Material) return false;

    const size =
      width !== undefined && height !== undefined
        ? _size.set(width, height)
        : renderer.getDrawingBufferSize(_size);
    this.setSize(size.width, size.height);

    const srcW =
      sourceWidth !== undefined
        ? Math.max(1, Math.floor(safeFinite(sourceWidth, size.width)))
        : Math.max(1, Math.floor(safeFinite(size.width, 1)));
    const srcH =
      sourceHeight !== undefined
        ? Math.max(1, Math.floor(safeFinite(sourceHeight, size.height)))
        : Math.max(1, Math.floor(safeFinite(size.height, 1)));
    this._sourceInvSize.value.set(1 / srcW, 1 / srcH);

    this.renderDownsampleChain(renderer);
    this.recordCameraHistory(camera);
    this._hasCapturedFrame = true;
    this._capturedThisFrame = true;
    this.uHistoryValid.value = 1.0;
    return true;
  }

  public override updateBefore(frame: NodeFrame): boolean | undefined {
    const renderer = frame.renderer as WebGPURenderer | null | undefined;
    if (this._disposed || !renderer || !this._isSetupComplete || !this._mip0Material) {
      return undefined;
    }

    this.syncFormatForRenderer(renderer);

    const size = renderer.getDrawingBufferSize(_size);
    const resized = this.setSize(size.width, size.height);
    if (resized || !this._hasCapturedFrame || !this._sourceTexture) {
      this.uHistoryValid.value = 0.0;
      return undefined;
    }

    const frameCam = (frame as unknown as { camera?: THREE.Camera }).camera ?? null;
    if (frameCam) {
      const valid = this.beginFrame(frameCam);
      if (!valid) {
        return undefined;
      }
    }

    if (!this._capturedThisFrame) {
      this.renderDownsampleChain(renderer);
      if (frameCam) {
        this.recordCameraHistory(frameCam);
      }
    }
    return undefined;
  }

  public override setup(builder: NodeBuilder): Node {
    const internalBuilder = builder as unknown as InternalNodeBuilder;
    this._sharedContext = context(internalBuilder.getSharedContext());

    this.syncFormatForRenderer(builder.renderer);
    this.ensureMaterialsBuilt(builder.renderer);
    this._isSetupComplete = true;

    return this._textureOutput;
  }

  public override dispose(): void {
    this._disposed = true;
    super.dispose();
    for (const rt of this._mips) {
      rt.dispose();
    }
    this._mip0Material?.dispose();
    this._mip0Material = null;
    for (const mat of this._downsampleMaterials) {
      mat.dispose();
    }
    this._downsampleMaterials.length = 0;
    this._placeholderTex.dispose();
    this._isSetupComplete = false;
  }

  private syncFormatForRenderer(renderer: unknown): void {
    if (this._formatLocked || !renderer) return;
    const nextRg11b10 = supportsRg11b10Renderable(renderer);
    this._formatLocked = true;
    if (nextRg11b10 === this._useRg11b10) return;

    this._useRg11b10 = nextRg11b10;
    const rtFormat = nextRg11b10 ? THREE.RGBFormat : THREE.RGBAFormat;
    const rtType = nextRg11b10 ? THREE.UnsignedInt101111Type : THREE.HalfFloatType;
    for (let i = 0; i < this._mips.length; i++) {
      const rt = this._mips[i]!;
      rt.texture.format = rtFormat;
      rt.texture.type = rtType;
      rt.texture.needsUpdate = true;
      rt.dispose();
    }
  }

  private ensureMaterialsBuilt(renderer: unknown): void {
    if (this._mip0Material !== null) return;
    const sharedCtx = this._sharedContext;
    if (!sharedCtx) {
      // Fallback context when capture() is invoked standalone before RenderPipeline.setup()
      void renderer;
    }

    this._mip0Material = this.buildMip0KarisMaterial(sharedCtx);
    this._downsampleMaterials.length = 0;
    for (let i = 1; i < this.mipCount; i++) {
      this._downsampleMaterials.push(
        this.build4TapDownsampleMaterial(
          sharedCtx,
          this._mipInputs[i - 1]!,
          this._mipInvSizes[i - 1]!,
          i,
        ),
      );
    }
  }

  private renderDownsampleChain(renderer: WebGPURenderer): void {
    if (!this._mip0Material) return;
    _rendererState = RendererUtils.resetRendererState(renderer, _rendererState);
    renderer.autoClear = true;
    renderer.autoClearColor = true;

    renderer.setRenderTarget(this._mips[0]!);
    _quadMesh.material = this._mip0Material;
    _quadMesh.name = 'PrevHdrPyramid / Mip 0 Karis';
    _quadMesh.render(renderer);

    for (let i = 1; i < this.mipCount; i++) {
      const mat = this._downsampleMaterials[i - 1];
      if (!mat) continue;
      renderer.setRenderTarget(this._mips[i]!);
      _quadMesh.material = mat;
      _quadMesh.name = `PrevHdrPyramid / Downsample ${i}`;
      _quadMesh.render(renderer);
    }

    RendererUtils.restoreRendererState(renderer, _rendererState);
  }

  private recordCameraHistory(camera: THREE.Camera): void {
    camera.updateMatrixWorld();
    camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
    this.prevViewMatrix.copy(camera.matrixWorldInverse);
    this.prevViewProjMatrix.multiplyMatrices(camera.projectionMatrix, this.prevViewMatrix);
    this._prevCameraPos.setFromMatrixPosition(camera.matrixWorld);
    this._prevCameraFwd.set(0, 0, -1).transformDirection(camera.matrixWorld).normalize();
  }

  private sampleClampedFireflySafe(tapUv: Node<'vec2'>): Node<'vec3'> {
    const halfTex = this._sourceInvSize.mul(0.5);
    const maxUv = vec2(1.0).sub(halfTex);
    const clampedUv = clamp(tapUv, halfTex, maxUv);
    const sampled = safeHalfFloat(this._sourceTexNode.sample(clampedUv)).toConst();
    const luma = max(luminance(sampled.rgb), float(0.0)).toConst();
    const maxLuma = max(this.uMaxLuminance, float(1e-4)).toConst();
    const scale = select(
      luma.greaterThan(maxLuma),
      maxLuma.div(max(luma, float(1e-4))),
      float(1.0),
    );
    return sampled.rgb.mul(scale);
  }

  private buildMip0KarisMaterial(sharedContext: Node | null): NodeMaterial {
    const uvNode = uv();
    const inv = this._sourceInvSize;

    const mip0Pass = Fn(() => {
      const a = this.sampleClampedFireflySafe(uvNode.add(inv.mul(vec2(-2.0, -2.0)))).toConst();
      const b = this.sampleClampedFireflySafe(uvNode.add(inv.mul(vec2(0.0, -2.0)))).toConst();
      const c = this.sampleClampedFireflySafe(uvNode.add(inv.mul(vec2(2.0, -2.0)))).toConst();

      const dTap = this.sampleClampedFireflySafe(uvNode.add(inv.mul(vec2(-1.0, -1.0)))).toConst();
      const eTap = this.sampleClampedFireflySafe(uvNode.add(inv.mul(vec2(1.0, -1.0)))).toConst();

      const f = this.sampleClampedFireflySafe(uvNode.add(inv.mul(vec2(-2.0, 0.0)))).toConst();
      const g = this.sampleClampedFireflySafe(uvNode).toConst();
      const h = this.sampleClampedFireflySafe(uvNode.add(inv.mul(vec2(2.0, 0.0)))).toConst();

      const iTap = this.sampleClampedFireflySafe(uvNode.add(inv.mul(vec2(-1.0, 1.0)))).toConst();
      const jTap = this.sampleClampedFireflySafe(uvNode.add(inv.mul(vec2(1.0, 1.0)))).toConst();

      const k = this.sampleClampedFireflySafe(uvNode.add(inv.mul(vec2(-2.0, 2.0)))).toConst();
      const l = this.sampleClampedFireflySafe(uvNode.add(inv.mul(vec2(0.0, 2.0)))).toConst();
      const m = this.sampleClampedFireflySafe(uvNode.add(inv.mul(vec2(2.0, 2.0)))).toConst();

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
    if (sharedContext) {
      mat.contextNode = sharedCtxOr(sharedContext);
    }
    mat.fragmentNode = mip0Pass();
    mat.name = 'PrevHdrPyramid_Mip0Karis';
    mat.depthTest = false;
    mat.depthWrite = false;
    mat.needsUpdate = true;
    return mat;
  }

  private build4TapDownsampleMaterial(
    sharedContext: Node | null,
    srcTexNode: TextureNode,
    srcInvSize: UniformNode<'vec2'>,
    mipIndex: number,
  ): NodeMaterial {
    const uvNode = uv();

    const downsamplePass = Fn(() => {
      const halfTex = srcInvSize.mul(0.5).toConst();
      const maxUv = vec2(1.0).sub(halfTex).toConst();
      const tap = (ox: number, oy: number) =>
        srcTexNode.sample(clamp(uvNode.add(srcInvSize.mul(vec2(ox, oy))), halfTex, maxUv)).rgb;

      const t0 = tap(-1.0, -1.0);
      const t1 = tap(1.0, -1.0);
      const t2 = tap(-1.0, 1.0);
      const t3 = tap(1.0, 1.0);
      const avgRgb = add(t0, t1, t2, t3).mul(0.25);
      return vec4(max(avgRgb, vec3(0.0)), 1.0);
    });

    const mat = new NodeMaterial();
    if (sharedContext) {
      mat.contextNode = sharedCtxOr(sharedContext);
    }
    mat.fragmentNode = downsamplePass();
    mat.name = `PrevHdrPyramid_Down_${mipIndex}`;
    mat.depthTest = false;
    mat.depthWrite = false;
    mat.needsUpdate = true;
    return mat;
  }
}

function sharedCtxOr(node: Node): NodeMaterial['contextNode'] {
  return node as unknown as NodeMaterial['contextNode'];
}

export function createPrevHdrPyramid(
  sceneOutputTexture: THREE.Texture | null = null,
  options?: PrevHdrPyramidOptions,
): PrevHdrPyramidNode {
  return new PrevHdrPyramidNode(sceneOutputTexture, options);
}
