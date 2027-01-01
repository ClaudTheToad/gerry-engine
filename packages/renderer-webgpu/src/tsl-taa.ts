import * as THREE from 'three';
import {
  BlendMode,
  Node,
  NodeMaterial,
  QuadMesh,
  RendererUtils,
  NodeUpdateType,
  type MRTNode,
  type NodeBuilder,
  type NodeFrame,
  type PassNode,
  type TextureNode,
  type UniformNode,
  type WebGPURenderer,
} from 'three/webgpu';
import {
  Fn,
  If,
  abs,
  clamp,
  context,
  depthToViewZ,
  dot,
  exp,
  float,
  floor,
  getViewPosition,
  int,
  isBackgroundDepth,
  ivec2,
  length,
  luminance,
  max,
  min,
  mix,
  mrt,
  passTexture,
  reference,
  safeHalfFloat,
  select,
  smoothstep,
  sqrt,
  texture,
  textureLoad,
  textureSize,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
  velocity as tslVelocity,
} from 'three/tsl';

export type TaaMode = 'taa' | 'taau';

export const TAA_HALTON_COUNT = 16 as const;
export const TAAU_HALTON_COUNT = 32 as const;
export const TAA_DEFAULT_HISTORY_WEIGHT = 0.08 as const;
export const TAAU_DEFAULT_HISTORY_WEIGHT = 0.04 as const;
export const TAAU_MIN_RENDER_SCALE = 0.67 as const;
export const TAAU_MAX_RENDER_SCALE = 1.0 as const;
export const TAAU_DEFAULT_RENDER_SCALE = 0.75 as const;
export const TAA_REACTIVE_MRT_NAME = 'reactive' as const;
export const VFX_REACTIVE_MASK_SCALE = 0.85 as const;

const _quadMesh = /*@__PURE__*/ new QuadMesh(null as unknown as NodeMaterial);
const _size = /*@__PURE__*/ new THREE.Vector2();
const _jitterMatrix = /*@__PURE__*/ new THREE.Matrix4();
let _rendererState: RendererUtils.RendererState = {} as RendererUtils.RendererState;

interface CameraJitterState {
  readonly originalProjectionMatrix: THREE.Matrix4;
  jittered: boolean;
  lastOffsetX: number;
  lastOffsetY: number;
}

const _cameraJitterStates = new WeakMap<THREE.Camera, CameraJitterState>();

interface InternalNodeBuilder {
  getSharedContext(): Record<string, unknown>;
}

export interface EngineTaaOptions {
  readonly mode?: TaaMode;
  readonly renderScale?: number;
  readonly historyWeight?: number;
  readonly reactiveNode?: TextureNode | null;
  readonly renderer?: WebGPURenderer | null;
}

function maxIvec2(a: Node<'ivec2'>, b: Node<'ivec2'>): Node<'ivec2'> {
  return max(a as unknown as Node<'vec2'>, b as unknown as Node<'vec2'>) as unknown as Node<'ivec2'>;
}

function clampIvec2(
  v: Node<'ivec2'>,
  lo: Node<'ivec2'>,
  hi: Node<'ivec2'>,
): Node<'ivec2'> {
  return clamp(
    v as unknown as Node<'vec2'>,
    lo as unknown as Node<'vec2'>,
    hi as unknown as Node<'vec2'>,
  ) as unknown as Node<'ivec2'>;
}

function safeFinite(val: number | undefined, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function clampRenderScale(scale: number | undefined, mode: TaaMode): number {
  if (mode === 'taa') return 1.0;
  const raw = safeFinite(scale, TAAU_DEFAULT_RENDER_SCALE);
  return Math.max(TAAU_MIN_RENDER_SCALE, Math.min(TAAU_MAX_RENDER_SCALE, raw));
}

function clampHistoryWeight(weight: number | undefined, mode: TaaMode): number {
  const def = mode === 'taau' ? TAAU_DEFAULT_HISTORY_WEIGHT : TAA_DEFAULT_HISTORY_WEIGHT;
  const raw = safeFinite(weight, def);
  return Math.max(0.01, Math.min(0.5, raw));
}

function createPlaceholderHdrTexture(): THREE.DataTexture {
  const data = new Uint16Array([0, 0, 0, 0]);
  const tex = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat, THREE.HalfFloatType);
  tex.name = 'EngineTAA / PlaceholderHDR';
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = false;
  tex.needsUpdate = true;
  return tex;
}

function createPlaceholderReactiveTexture(): THREE.DataTexture {
  const data = new Uint8Array([0]);
  const tex = new THREE.DataTexture(data, 1, 1, THREE.RedFormat, THREE.UnsignedByteType);
  tex.name = 'EngineTAA / PlaceholderReactive';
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

function radicalInverse(index1Based: number, base: number): number {
  let idx = Math.max(1, Math.floor(index1Based));
  let fraction = 1.0;
  let result = 0.0;
  while (idx > 0) {
    fraction /= base;
    result += fraction * (idx % base);
    idx = Math.floor(idx / base);
  }
  return result;
}

/**
 * Pure CPU Halton(2, 3) low-discrepancy sample in `[0, 1)^2` (`16` TAA / `32` TAAU).
 */
export function halton23Cpu(
  frameIdx: number,
  sequenceLength: number = TAAU_HALTON_COUNT,
): [number, number] {
  const len = Math.max(1, Math.floor(safeFinite(sequenceLength, TAAU_HALTON_COUNT)));
  const rawIdx = Math.floor(safeFinite(frameIdx, 0));
  const wrapped = ((rawIdx % len) + len) % len;
  const idx1 = wrapped + 1;
  return [radicalInverse(idx1, 2), radicalInverse(idx1, 3)];
}

/**
 * Centered Halton(2, 3) pixel jitter offset in `[-0.5, 0.5)^2`.
 */
export function halton23OffsetCpu(
  frameIdx: number,
  sequenceLength: number = TAAU_HALTON_COUNT,
): [number, number] {
  const [hx, hy] = halton23Cpu(frameIdx, sequenceLength);
  return [hx - 0.5, hy - 0.5];
}

/**
 * Applies sub-pixel Halton(2, 3) projection jitter onto `camera.projectionMatrix` (`16` TAA / `32` TAAU),
 * preserving the unjittered matrix for `clearProjectionJitter()` and `VelocityNode`.
 * Returns the applied pixel-space jitter offset `[jitterX, jitterY]` in `[-0.5, 0.5)`.
 */
export function applyProjectionJitter(
  camera: THREE.Camera,
  inW: number,
  inH: number,
  frameIdx: number,
  modeOrSeqLen: TaaMode | number = 'taa',
): [number, number] {
  const safeW = Math.max(1, safeFinite(inW, 1));
  const safeH = Math.max(1, safeFinite(inH, 1));
  const seqLen =
    typeof modeOrSeqLen === 'number'
      ? Math.max(1, Math.floor(safeFinite(modeOrSeqLen, TAA_HALTON_COUNT)))
      : modeOrSeqLen === 'taau'
        ? TAAU_HALTON_COUNT
        : TAA_HALTON_COUNT;

  let state = _cameraJitterStates.get(camera);
  if (!state) {
    state = {
      originalProjectionMatrix: new THREE.Matrix4().copy(camera.projectionMatrix),
      jittered: false,
      lastOffsetX: 0,
      lastOffsetY: 0,
    };
    _cameraJitterStates.set(camera, state);
  } else if (state.jittered) {
    // Restore before applying a new jitter so consecutive calls never stack
    camera.projectionMatrix.copy(state.originalProjectionMatrix);
  } else {
    state.originalProjectionMatrix.copy(camera.projectionMatrix);
  }

  const [jitterX, jitterY] = halton23OffsetCpu(frameIdx, seqLen);
  state.jittered = true;
  state.lastOffsetX = jitterX;
  state.lastOffsetY = jitterY;

  tslVelocity.setProjectionMatrix(state.originalProjectionMatrix);

  camera.projectionMatrix.premultiply(
    _jitterMatrix.makeTranslation((-2.0 * jitterX) / safeW, (2.0 * jitterY) / safeH, 0.0),
  );
  camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();

  return [jitterX, jitterY];
}

/**
 * Restores `camera.projectionMatrix` and `camera.projectionMatrixInverse` after a jittered frame.
 */
export function clearProjectionJitter(camera: THREE.Camera): boolean {
  const state = _cameraJitterStates.get(camera);
  if (!state || !state.jittered) return false;
  state.jittered = false;
  camera.projectionMatrix.copy(state.originalProjectionMatrix);
  camera.projectionMatrixInverse.copy(state.originalProjectionMatrix).invert();
  tslVelocity.setProjectionMatrix(null);
  return true;
}

/**
 * Returns the unjittered projection matrix for `camera` if currently jittered, else `camera.projectionMatrix`.
 */
export function getUnjitteredProjectionMatrix(camera: THREE.Camera): THREE.Matrix4 {
  const state = _cameraJitterStates.get(camera);
  return state?.jittered ? state.originalProjectionMatrix : camera.projectionMatrix;
}

/**
 * Computes the TAA / TAAU texture mip bias (`-log2(outW / inW) - constantOffset`).
 */
export function computeTaaTextureMipBias(
  inW: number,
  outW: number,
  constantOffset = 0.35,
): number {
  const safeInW = Math.max(1e-4, safeFinite(inW, 1));
  const safeOutW = Math.max(1e-4, safeFinite(outW, safeInW));
  const safeOffset = safeFinite(constantOffset, 0.35);
  return -Math.log2(safeOutW / safeInW) - safeOffset;
}

/**
 * Pure CPU reference for the strictly non-negative truncated Gaussian TAAU reconstruction kernel
 * (`exp(-1.85 * d2)` within radius `2` output pixels, `0` outside), free of Lanczos negative-lobe collapse.
 */
export function taauReconWeightCpu(dxOutPx: number, dyOutPx: number): number {
  const dx = safeFinite(dxOutPx, 0);
  const dy = safeFinite(dyOutPx, 0);
  const d2 = dx * dx + dy * dy;
  if (d2 >= 4.0) return 0.0;
  return Math.exp(-1.85 * d2);
}

function luma709Cpu(rgb: readonly [number, number, number]): number {
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

function karisCompressCpu(rgb: readonly [number, number, number]): [number, number, number] {
  const r = Math.max(0, safeFinite(rgb[0], 0));
  const g = Math.max(0, safeFinite(rgb[1], 0));
  const b = Math.max(0, safeFinite(rgb[2], 0));
  const denom = 1.0 + Math.max(0, luma709Cpu([r, g, b]));
  return [r / denom, g / denom, b / denom];
}

function karisUncompressCpu(rgb: readonly [number, number, number]): [number, number, number] {
  const r = Math.max(0, safeFinite(rgb[0], 0));
  const g = Math.max(0, safeFinite(rgb[1], 0));
  const b = Math.max(0, safeFinite(rgb[2], 0));
  const denom = Math.max(1e-4, 1.0 - Math.max(0, luma709Cpu([r, g, b])));
  return [r / denom, g / denom, b / denom];
}

function rgbToYcocgCpu(rgb: readonly [number, number, number]): [number, number, number] {
  const r = rgb[0];
  const g = rgb[1];
  const b = rgb[2];
  return [
    0.25 * r + 0.5 * g + 0.25 * b,
    0.5 * r - 0.5 * b,
    -0.25 * r + 0.5 * g - 0.25 * b,
  ];
}

function ycocgToRgbCpu(ycc: readonly [number, number, number]): [number, number, number] {
  const y = ycc[0];
  const co = ycc[1];
  const cg = ycc[2];
  const t = y - cg;
  return [t + co, y + cg, t - co];
}

/**
 * Pure CPU reference for Salvi 2016 YCoCg variance clipping (`gamma = mix(0.85, 1.5, exp(-velPx * 0.1))`)
 * in Karis luma-compressed space `c / (1 + luma(c))`.
 */
export function ycocgVarianceClipCpu(
  neighborsRgb: readonly (readonly [number, number, number])[],
  historyRgb: readonly [number, number, number],
  velPx = 0,
  karisCompressed = true,
): [number, number, number] {
  if (neighborsRgb.length === 0) {
    return [
      Math.max(0, safeFinite(historyRgb[0], 0)),
      Math.max(0, safeFinite(historyRgb[1], 0)),
      Math.max(0, safeFinite(historyRgb[2], 0)),
    ];
  }

  let m1x = 0;
  let m1y = 0;
  let m1z = 0;
  let m2x = 0;
  let m2y = 0;
  let m2z = 0;

  for (let i = 0; i < neighborsRgb.length; i++) {
    const src = neighborsRgb[i]!;
    const comp = karisCompressed
      ? karisCompressCpu(src)
      : ([Math.max(0, src[0]), Math.max(0, src[1]), Math.max(0, src[2])] as const);
    const ycc = rgbToYcocgCpu(comp);
    m1x += ycc[0];
    m1y += ycc[1];
    m1z += ycc[2];
    m2x += ycc[0] * ycc[0];
    m2y += ycc[1] * ycc[1];
    m2z += ycc[2] * ycc[2];
  }

  const invN = 1.0 / neighborsRgb.length;
  const meanX = m1x * invN;
  const meanY = m1y * invN;
  const meanZ = m1z * invN;

  const stdX = Math.sqrt(Math.max(0, m2x * invN - meanX * meanX));
  const stdY = Math.sqrt(Math.max(0, m2y * invN - meanY * meanY));
  const stdZ = Math.sqrt(Math.max(0, m2z * invN - meanZ * meanZ));

  const safeVel = Math.max(0, safeFinite(velPx, 0));
  const tExp = Math.exp(-safeVel * 0.1);
  const gamma = 0.85 + (1.5 - 0.85) * tExp;

  const minX = meanX - gamma * stdX;
  const minY = meanY - gamma * stdY;
  const minZ = meanZ - gamma * stdZ;
  const maxX = meanX + gamma * stdX;
  const maxY = meanY + gamma * stdY;
  const maxZ = meanZ + gamma * stdZ;

  const histComp = karisCompressed
    ? karisCompressCpu(historyRgb)
    : ([Math.max(0, historyRgb[0]), Math.max(0, historyRgb[1]), Math.max(0, historyRgb[2])] as const);
  const histYcc = rgbToYcocgCpu(histComp);

  const pClipX = 0.5 * (maxX + minX);
  const pClipY = 0.5 * (maxY + minY);
  const pClipZ = 0.5 * (maxZ + minZ);

  const eClipX = 0.5 * (maxX - minX) + 1e-7;
  const eClipY = 0.5 * (maxY - minY) + 1e-7;
  const eClipZ = 0.5 * (maxZ - minZ) + 1e-7;

  const vClipX = histYcc[0] - pClipX;
  const vClipY = histYcc[1] - pClipY;
  const vClipZ = histYcc[2] - pClipZ;

  const maxUnit = Math.max(
    Math.abs(vClipX / eClipX),
    Math.abs(vClipY / eClipY),
    Math.abs(vClipZ / eClipZ),
  );

  const clippedYcc: [number, number, number] =
    maxUnit > 1.0
      ? [pClipX + vClipX / maxUnit, pClipY + vClipY / maxUnit, pClipZ + vClipZ / maxUnit]
      : histYcc;

  const clippedRgb = ycocgToRgbCpu(clippedYcc);
  const clampedComp: [number, number, number] = [
    Math.max(0, clippedRgb[0]),
    Math.max(0, clippedRgb[1]),
    Math.max(0, clippedRgb[2]),
  ];
  return karisCompressed ? karisUncompressCpu(clampedComp) : clampedComp;
}

/**
 * Pure CPU reference for Jimenez/Karis 5-bilinear-tap Catmull-Rom bicubic history sampling
 * in Karis luma-compressed space `c / (1 + luma(c))`.
 */
export function catmullRom5TapCpu(
  sampleBilinearFn: (su: number, sv: number) => readonly [number, number, number],
  u: number,
  v: number,
  texW: number,
  texH: number,
  karisCompressed = true,
): [number, number, number] {
  const safeW = Math.max(1, safeFinite(texW, 1));
  const safeH = Math.max(1, safeFinite(texH, 1));
  const invW = 1.0 / safeW;
  const invH = 1.0 / safeH;
  const halfU = 0.5 * invW;
  const halfV = 0.5 * invH;

  const clampU = (su: number): number => Math.max(halfU, Math.min(1.0 - halfU, su));
  const clampV = (sv: number): number => Math.max(halfV, Math.min(1.0 - halfV, sv));

  const cu = clampU(safeFinite(u, 0.5));
  const cv = clampV(safeFinite(v, 0.5));

  const samplePosX = cu * safeW;
  const samplePosY = cv * safeH;
  const texPos1X = Math.floor(samplePosX - 0.5) + 0.5;
  const texPos1Y = Math.floor(samplePosY - 0.5) + 0.5;
  const fx = samplePosX - texPos1X;
  const fy = samplePosY - texPos1Y;

  const calcAxis = (f: number, pos1: number, invSize: number) => {
    const f2 = f * f;
    const w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
    const w1 = 1.0 + f2 * (-2.5 + 1.5 * f);
    const w2 = f * (0.5 + f * (2.0 - 1.5 * f));
    const w3 = f2 * (-0.5 + 0.5 * f);
    const w12 = w1 + w2;
    const off12 = Math.abs(w12) > 1e-5 ? w2 / w12 : 0.0;
    return {
      w0,
      w12,
      w3,
      p0: (pos1 - 1.0) * invSize,
      p12: (pos1 + off12) * invSize,
      p3: (pos1 + 2.0) * invSize,
    };
  };

  const ax = calcAxis(fx, texPos1X, invW);
  const ay = calcAxis(fy, texPos1Y, invH);

  const taps: readonly (readonly [number, number, number])[] = [
    [clampU(ax.p12), clampV(ay.p0), ax.w12 * ay.w0],
    [clampU(ax.p0), clampV(ay.p12), ax.w0 * ay.w12],
    [clampU(ax.p12), clampV(ay.p12), ax.w12 * ay.w12],
    [clampU(ax.p3), clampV(ay.p12), ax.w3 * ay.w12],
    [clampU(ax.p12), clampV(ay.p3), ax.w12 * ay.w3],
  ];

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let sumW = 0;

  for (let i = 0; i < taps.length; i++) {
    const [tu, tv, w] = taps[i]!;
    const raw = sampleBilinearFn(tu, tv);
    const val = karisCompressed
      ? karisCompressCpu(raw)
      : ([Math.max(0, raw[0]), Math.max(0, raw[1]), Math.max(0, raw[2])] as const);
    sumR += val[0] * w;
    sumG += val[1] * w;
    sumB += val[2] * w;
    sumW += w;
  }

  const invSum = Math.abs(sumW) > 1e-5 ? 1.0 / sumW : 1.0;
  const outComp: [number, number, number] = [
    Math.max(0, sumR * invSum),
    Math.max(0, sumG * invSum),
    Math.max(0, sumB * invSum),
  ];
  return karisCompressed ? karisUncompressCpu(outComp) : outComp;
}

/**
 * Creates a WebGPU/WebGL2-valid `CustomBlending` + `MaxEquation` `BlendMode` for the
 * `'reactive'` MRT attachment (`THREE.MaxBlending` does not exist in `three@0.188.0`).
 */
export function createReactiveBlendMode(): BlendMode {
  const blend = new BlendMode(THREE.CustomBlending);
  blend.blendEquation = THREE.MaxEquation;
  blend.blendEquationAlpha = THREE.MaxEquation;
  blend.blendSrc = THREE.OneFactor;
  blend.blendDst = THREE.OneFactor;
  blend.blendSrcAlpha = THREE.OneFactor;
  blend.blendDstAlpha = THREE.OneFactor;
  return blend;
}

/**
 * Computes the TAA reactive mask value `clamp(alpha * 0.85, 0.0, 1.0)`.
 */
export function createVfxReactiveMaskNode(alphaNode: Node<'float'>): Node<'float'> {
  return clamp(alphaNode.mul(float(VFX_REACTIVE_MASK_SCALE)), float(0.0), float(1.0));
}

/**
 * Builds an `MRTNode` writing `clamp(alpha * 0.85, 0.0, 1.0)` into `'reactive'`
 * with `CustomBlending + MaxEquation`.
 */
export function createVfxReactiveMrtNode(alphaNode: Node<'float'>): MRTNode {
  const maskNode = createVfxReactiveMaskNode(alphaNode);
  const reactiveMrt = mrt({ [TAA_REACTIVE_MRT_NAME]: maskNode });
  reactiveMrt.setBlendMode(TAA_REACTIVE_MRT_NAME, createReactiveBlendMode());
  return reactiveMrt;
}

/**
 * Attaches or clears `'reactive'` MRT output (`clamp(alpha * 0.85, 0.0, 1.0)`) on a VFX
 * `NodeMaterial` while storing the underlying node on `material.userData.reactiveNode`.
 */
export function applyVfxReactiveMaskToMaterial(
  material: NodeMaterial,
  alphaNode: Node<'float'>,
  enabled = true,
): Node<'float'> | null {
  const reactiveNode = createVfxReactiveMaskNode(alphaNode);
  material.userData.reactiveNode = reactiveNode;
  material.userData.vfxReactiveNode = reactiveNode;
  material.mrtNode = enabled ? createVfxReactiveMrtNode(alphaNode) : null;
  return enabled ? reactiveNode : null;
}

function rgbToYcocgTsl(rgb: Node<'vec3'>): Node<'vec3'> {
  const y = dot(rgb, vec3(0.25, 0.5, 0.25));
  const co = rgb.r.mul(0.5).sub(rgb.b.mul(0.5));
  const cg = rgb.g.mul(0.5).sub(rgb.r.mul(0.25)).sub(rgb.b.mul(0.25));
  return vec3(y, co, cg);
}

function ycocgToRgbTsl(ycc: Node<'vec3'>): Node<'vec3'> {
  const t = ycc.x.sub(ycc.z).toConst();
  return vec3(t.add(ycc.y), ycc.x.add(ycc.z), t.sub(ycc.y));
}

function karisCompressTsl(rgb: Node<'vec3'>): Node<'vec3'> {
  const safeRgb = max(rgb, vec3(0.0)).toConst();
  const luma = max(luminance(safeRgb), float(0.0));
  return safeRgb.div(float(1.0).add(luma));
}

function karisUncompressTsl(comp: Node<'vec3'>): Node<'vec3'> {
  const safeComp = max(comp, vec3(0.0)).toConst();
  const luma = max(luminance(safeComp), float(0.0));
  return safeComp.div(max(float(1.0).sub(luma), float(1e-4)));
}

function clipAabbTsl(
  aabbCenter: Node<'vec3'>,
  historyVal: Node<'vec3'>,
  minBox: Node<'vec3'>,
  maxBox: Node<'vec3'>,
): Node<'vec3'> {
  const pClip = maxBox.add(minBox).mul(0.5).toConst();
  const eClip = maxBox.sub(minBox).mul(0.5).add(1e-7).toConst();
  const vClip = historyVal.sub(pClip).toConst();
  const absUnit = abs(vClip.div(eClip)).toConst();
  const maxUnit = max(absUnit.x, max(absUnit.y, absUnit.z)).toConst();
  return select(
    maxUnit.greaterThan(1.0),
    pClip.add(vClip.div(max(maxUnit, float(1e-6)))),
    historyVal,
  );
  void aabbCenter;
}

/**
 * Single-pass WebGPU/WebGL2 Temporal Anti-Aliasing (`'taa'` 1.0×) and Temporal Upscaling
 * (`'taau'` 0.67–1.0×, default `0.75`) node (`F1`).
 *
 * Features:
 * - Halton(2, 3) projection jitter (`16` TAA / `32` TAAU) and texture mip bias `-log2(outW / inW) - 0.35`.
 * - Continuous-centered 3×3 depth/velocity/reactive dilation (`reversedDepth ? max : min`).
 * - Analytic background sky velocity (`prevProj * prevView * vec4(worldDir, 0)`).
 * - Full-precision `RGBA16F` ping-pong history + bounded 5-tap Jimenez/Karis Catmull-Rom bicubic reprojection.
 * - Gaussian-weighted Salvi 2016 YCoCg variance clipping (`gamma = mix(0.85, 1.5, exp(-velPx * 0.1))`).
 * - Non-negative truncated Gaussian `exp(-1.85 * d2)` 9-tap reconstruction + Thin-Feature History Lock + `flickerReduction`.
 * - Dilated 3×3 max reactive mask blend with spatial coverage weighting.
 */
export class EngineTaaNode extends Node<'vec4'> {
  public static get type(): string {
    return 'EngineTaaNode';
  }

  public beautyNode: TextureNode;
  public depthNode: TextureNode;
  public velocityNode: TextureNode;
  public reactiveNode: TextureNode | null;
  public readonly camera: THREE.Camera;

  public readonly uBaseWeight: UniformNode<'float'>;
  public readonly uRenderScale: UniformNode<'float'>;
  public readonly uJitterOffset: UniformNode<'vec2'>;
  public readonly uForceReset: UniformNode<'float'>;
  public readonly uHasReactive: UniformNode<'float'>;
  public readonly uPrevDepthValid: UniformNode<'float'>;

  private _mode: TaaMode;
  private _renderScale: number;
  private _historyWeight: number;
  private _jitterIndex = 0;

  private readonly _placeholderHdr: THREE.DataTexture;
  private readonly _placeholderReactive: THREE.DataTexture;
  private readonly _dummyReactiveNode: TextureNode;

  private _historyRT: THREE.RenderTarget;
  private _resolveRT: THREE.RenderTarget;
  private readonly _prevDepthRT: THREE.RenderTarget;
  private _historyTexNode: TextureNode;
  private readonly _prevDepthTexNode: TextureNode;
  private _textureNode: TextureNode;
  private _resolveMaterial: NodeMaterial;

  private readonly _unjitteredProjInv = uniform(new THREE.Matrix4());
  private readonly _cameraWorldMatrix = uniform(new THREE.Matrix4());
  private readonly _prevViewMatrix = uniform(new THREE.Matrix4());
  private readonly _prevUnjitteredProj = uniform(new THREE.Matrix4());
  private readonly _cameraNear: Node<'float'>;
  private readonly _cameraFar: Node<'float'>;

  private _useRg11b10 = false;
  private _formatLocked = false;
  private _outputWidth = 0;
  private _outputHeight = 0;
  private _inputWidth = 0;
  private _inputHeight = 0;
  private _hasValidHistory = false;
  private _hasValidPrevDepth = false;
  private _forceResetNext = true;
  private _builtReversedDepth = true;
  private _builtHasReactiveNode = false;
  private _sharedContext: Node | null = null;
  private _isSetupComplete = false;
  private _disposed = false;

  constructor(
    beautyNode: TextureNode,
    depthNode: TextureNode,
    velocityNode: TextureNode,
    camera: THREE.Camera,
    options?: EngineTaaOptions,
  ) {
    super('vec4');

    this.beautyNode = beautyNode;
    this.depthNode = depthNode;
    this.velocityNode = velocityNode;
    this.reactiveNode = options?.reactiveNode ?? null;
    this.camera = camera;

    this._mode = options?.mode ?? 'taa';
    this._renderScale = clampRenderScale(options?.renderScale, this._mode);
    this._historyWeight = clampHistoryWeight(options?.historyWeight, this._mode);

    this.uBaseWeight = uniform(this._historyWeight);
    this.uRenderScale = uniform(this._renderScale);
    this.uJitterOffset = uniform(new THREE.Vector2(0, 0));
    this.uForceReset = uniform(1.0);
    this.uHasReactive = uniform(this.reactiveNode !== null ? 1.0 : 0.0);
    this.uPrevDepthValid = uniform(0.0);
    this._cameraNear = reference('near', 'float', camera) as unknown as Node<'float'>;
    this._cameraFar = reference('far', 'float', camera) as unknown as Node<'float'>;

    this._placeholderHdr = createPlaceholderHdrTexture();
    this._placeholderReactive = createPlaceholderReactiveTexture();
    this._dummyReactiveNode = texture(this._placeholderReactive);

    // Always use RGBA16F history targets (prevents 5-bit RG11B10 blue quantization stalls
    // at low alpha and quadratic karisUncompress amplification).
    this._useRg11b10 = false;
    void supportsRg11b10Renderable(options?.renderer);

    this._historyRT = this.createHistoryTarget(
      'EngineTAA / HistoryA',
      THREE.RGBAFormat,
      THREE.HalfFloatType,
    );
    this._resolveRT = this.createHistoryTarget(
      'EngineTAA / HistoryB',
      THREE.RGBAFormat,
      THREE.HalfFloatType,
    );
    const prevDepthTex = new THREE.DepthTexture(1, 1, THREE.FloatType);
    prevDepthTex.name = 'EngineTAA / PrevDepth';
    this._prevDepthRT = new THREE.RenderTarget(1, 1, {
      depthBuffer: false,
      depthTexture: prevDepthTex,
      count: 0,
    });
    this._historyTexNode = texture(this._historyRT.texture);
    this._prevDepthTexNode = texture(prevDepthTex);
    this._textureNode = passTexture(this as unknown as PassNode, this._resolveRT.texture);

    this._resolveMaterial = new NodeMaterial();
    this._resolveMaterial.name = 'EngineTAA / Resolve';
    this._resolveMaterial.depthTest = false;
    this._resolveMaterial.depthWrite = false;

    this.updateBeforeType = NodeUpdateType.FRAME;
  }

  public get mode(): TaaMode {
    return this._mode;
  }

  public get renderScale(): number {
    return this._renderScale;
  }

  public get historyWeight(): number {
    return this._historyWeight;
  }

  public get isUsingRg11b10UFloat(): boolean {
    return this._useRg11b10;
  }

  public get needsReset(): boolean {
    return this._forceResetNext || !this._hasValidHistory;
  }

  public get jitterIndex(): number {
    return this._jitterIndex;
  }

  public get historyRenderTarget(): THREE.RenderTarget {
    return this._historyRT;
  }

  public get resolveRenderTarget(): THREE.RenderTarget {
    return this._resolveRT;
  }

  public get resolveMaterial(): NodeMaterial {
    return this._resolveMaterial;
  }

  public get isSetupComplete(): boolean {
    return this._isSetupComplete;
  }

  public getTextureNode(): TextureNode {
    return this._textureNode;
  }

  public setMode(mode: TaaMode, renderScale?: number, historyWeight?: number): void {
    this._mode = mode;
    this._renderScale = clampRenderScale(renderScale, mode);
    this._historyWeight = clampHistoryWeight(historyWeight, mode);
    this.uRenderScale.value = this._renderScale;
    this.uBaseWeight.value = this._historyWeight;
    this.resetHistory();
  }

  public setRenderScale(scale: number): void {
    const next = clampRenderScale(scale, this._mode);
    if (Math.abs(next - this._renderScale) > 1e-4) {
      this._renderScale = next;
      this.uRenderScale.value = next;
      this.resetHistory();
    }
  }

  public setHistoryWeight(weight: number): void {
    this._historyWeight = clampHistoryWeight(weight, this._mode);
    this.uBaseWeight.value = this._historyWeight;
  }

  public setReactiveNode(node: TextureNode | null): void {
    const hadNode = this.reactiveNode !== null;
    const hasNode = node !== null;
    this.reactiveNode = node;
    this.uHasReactive.value = hasNode ? 1.0 : 0.0;
    if (this._isSetupComplete && hadNode !== hasNode) {
      this.rebuildResolveMaterial();
    }
  }

  public setInputs(inputs: {
    readonly beautyNode?: TextureNode;
    readonly depthNode?: TextureNode;
    readonly velocityNode?: TextureNode;
    readonly reactiveNode?: TextureNode | null;
  }): void {
    if (inputs.beautyNode) this.beautyNode = inputs.beautyNode;
    if (inputs.depthNode) this.depthNode = inputs.depthNode;
    if (inputs.velocityNode) this.velocityNode = inputs.velocityNode;
    if (inputs.reactiveNode !== undefined) {
      this.setReactiveNode(inputs.reactiveNode);
    }
    if (this._isSetupComplete) {
      this.rebuildResolveMaterial();
    }
  }

  /**
   * Forces `alpha = 1.0` on the next resolve pass, flushing stale history cleanly.
   */
  public resetHistory(): void {
    this._hasValidHistory = false;
    this._hasValidPrevDepth = false;
    this._forceResetNext = true;
    this.uForceReset.value = 1.0;
    this.uPrevDepthValid.value = 0.0;
  }

  /**
   * Applies Halton(2, 3) projection jitter for the current frame and updates `uJitterOffset`.
   */
  public applyJitter(inW: number, inH: number, frameIdx = this._jitterIndex): [number, number] {
    const seqLen = this._mode === 'taau' ? TAAU_HALTON_COUNT : TAA_HALTON_COUNT;
    const offset = applyProjectionJitter(this.camera, inW, inH, frameIdx, seqLen);
    this.uJitterOffset.value.set(offset[0], offset[1]);
    return offset;
  }

  /**
   * Restores the camera's unjittered projection matrix and advances the Halton index.
   */
  public clearJitter(): boolean {
    const cleared = clearProjectionJitter(this.camera);
    if (cleared) {
      const seqLen = this._mode === 'taau' ? TAAU_HALTON_COUNT : TAA_HALTON_COUNT;
      this._jitterIndex = (this._jitterIndex + 1) % seqLen;
    }
    return cleared;
  }

  /**
   * Computes exact resident GPU VRAM bytes across both ping-pong `RGBA16F` output history targets (`2× W×H`, `8 B/px`).
   */
  public getVramBytes(width = this._outputWidth, height = this._outputHeight): number {
    const w = Math.max(0, Math.floor(safeFinite(width, 0)));
    const h = Math.max(0, Math.floor(safeFinite(height, 0)));
    if (w === 0 || h === 0) return 0;
    return w * h * 8 * 2;
  }

  public setSize(outputWidth: number, outputHeight: number): boolean {
    if (this._disposed) return false;
    const w = Math.max(1, Math.floor(safeFinite(outputWidth, 1)));
    const h = Math.max(1, Math.floor(safeFinite(outputHeight, 1)));
    const changed = w !== this._outputWidth || h !== this._outputHeight;
    this._outputWidth = w;
    this._outputHeight = h;

    if (this._historyRT.width !== w || this._historyRT.height !== h) {
      this._historyRT.setSize(w, h);
    }
    if (this._resolveRT.width !== w || this._resolveRT.height !== h) {
      this._resolveRT.setSize(w, h);
    }
    if (changed) {
      this.resetHistory();
    }
    return changed;
  }

  public override updateBefore(frame: NodeFrame): boolean | undefined {
    const renderer = frame.renderer as WebGPURenderer | null | undefined;
    if (this._disposed || !renderer || !this._isSetupComplete) {
      return undefined;
    }

    this.syncFormatForRenderer(renderer);
    this.updatePassMultipleTextures();

    const size = renderer.getDrawingBufferSize(_size);
    this.setSize(size.width, size.height);

    const beautyTex = this.beautyNode.value as
      | (THREE.Texture & { renderTarget?: THREE.RenderTarget | null })
      | null
      | undefined;
    const beautyRt = beautyTex?.renderTarget ?? null;
    const inW =
      beautyRt && beautyRt.width > 0
        ? beautyRt.width
        : ((beautyTex?.image as { width?: number } | undefined)?.width ?? size.width);
    const inH =
      beautyRt && beautyRt.height > 0
        ? beautyRt.height
        : ((beautyTex?.image as { height?: number } | undefined)?.height ?? size.height);
    if (inW !== this._inputWidth || inH !== this._inputHeight) {
      this._inputWidth = inW;
      this._inputHeight = inH;
      this.resetHistory();
    }

    // Sync active camera jitter if applied externally via applyProjectionJitter()
    const jState = _cameraJitterStates.get(this.camera);
    if (jState?.jittered) {
      this.uJitterOffset.value.set(jState.lastOffsetX, jState.lastOffsetY);
    }

    const unjitteredProj = getUnjitteredProjectionMatrix(this.camera);
    this._unjitteredProjInv.value.copy(unjitteredProj).invert();
    this.camera.updateMatrixWorld();
    this._cameraWorldMatrix.value.copy(this.camera.matrixWorld);

    if (!this._hasValidHistory || this._forceResetNext) {
      this._prevViewMatrix.value.copy(this.camera.matrixWorldInverse);
      this._prevUnjitteredProj.value.copy(unjitteredProj);
      this.uForceReset.value = 1.0;
      this.uPrevDepthValid.value = 0.0;
    } else {
      this.uForceReset.value = 0.0;
      this.uPrevDepthValid.value = this._hasValidPrevDepth ? 1.0 : 0.0;
    }

    const depthTex = this.depthNode.value as
      | (THREE.Texture & {
          isDepthTexture?: boolean;
          renderTarget?: THREE.RenderTarget | null;
        })
      | null
      | undefined;
    const depthRt = depthTex?.renderTarget ?? null;
    const depthImgW = (depthTex?.image as { width?: number } | undefined)?.width ?? 0;
    const depthImgH = (depthTex?.image as { height?: number } | undefined)?.height ?? 0;
    // MRT RenderTarget.setSize() updates renderTarget.width/height immediately while leaving
    // depthTexture.image stale until Textures.updateRenderTarget(); inspect renderTarget first.
    const targetDepthW = depthRt && depthRt.width > 0 ? depthRt.width : depthImgW;
    const targetDepthH = depthRt && depthRt.height > 0 ? depthRt.height : depthImgH;
    const prevDepthTex = this._prevDepthRT.depthTexture!;
    const canCopyDepth =
      Boolean(depthTex?.isDepthTexture) &&
      targetDepthW > 0 &&
      targetDepthH > 0 &&
      typeof (renderer as unknown as { copyTextureToTexture?: unknown }).copyTextureToTexture ===
        'function';
    if (canCopyDepth && depthTex) {
      const formatOrTypeChanged =
        prevDepthTex.format !== depthTex.format || prevDepthTex.type !== depthTex.type;
      const sizeChanged =
        this._prevDepthRT.width !== targetDepthW ||
        this._prevDepthRT.height !== targetDepthH ||
        prevDepthTex.image.width !== targetDepthW ||
        prevDepthTex.image.height !== targetDepthH;
      if (formatOrTypeChanged || sizeChanged) {
        prevDepthTex.format = depthTex.format as THREE.DepthTexturePixelFormat;
        prevDepthTex.type = depthTex.type as THREE.TextureDataType;
        prevDepthTex.image.width = targetDepthW;
        prevDepthTex.image.height = targetDepthH;
        prevDepthTex.needsUpdate = true;
        this._prevDepthRT.setSize(targetDepthW, targetDepthH);
        if (!sizeChanged) {
          this._prevDepthRT.dispose();
        }
        this._hasValidPrevDepth = false;
        this.uPrevDepthValid.value = 0.0;
      }
    } else {
      this._hasValidPrevDepth = false;
      this.uPrevDepthValid.value = 0.0;
    }

    // Swap history and resolve targets (ping-pong)
    const prevHistory = this._historyRT;
    this._historyRT = this._resolveRT;
    this._resolveRT = prevHistory;
    this._historyTexNode.value = this._historyRT.texture;
    this._textureNode.value = this._resolveRT.texture;

    _rendererState = RendererUtils.resetRendererState(renderer, _rendererState);
    renderer.setRenderTarget(this._resolveRT);
    _quadMesh.material = this._resolveMaterial;
    _quadMesh.name = this._mode === 'taau' ? 'EngineTAAU / Resolve' : 'EngineTAA / Resolve';
    _quadMesh.render(renderer);
    RendererUtils.restoreRendererState(renderer, _rendererState);

    if (canCopyDepth && depthTex) {
      const liveSrcW = (depthTex.image as { width?: number } | undefined)?.width ?? 0;
      const liveSrcH = (depthTex.image as { height?: number } | undefined)?.height ?? 0;
      const liveDstW = (prevDepthTex.image as { width?: number } | undefined)?.width ?? 0;
      const liveDstH = (prevDepthTex.image as { height?: number } | undefined)?.height ?? 0;
      if (
        liveSrcW > 0 &&
        liveSrcH > 0 &&
        liveSrcW === liveDstW &&
        liveSrcH === liveDstH &&
        this._prevDepthRT.width === liveSrcW &&
        this._prevDepthRT.height === liveSrcH &&
        prevDepthTex.format === depthTex.format &&
        prevDepthTex.type === depthTex.type
      ) {
        (
          renderer as unknown as {
            copyTextureToTexture: (src: THREE.Texture, dst: THREE.Texture) => void;
          }
        ).copyTextureToTexture(depthTex, prevDepthTex);
        this._hasValidPrevDepth = true;
      } else {
        if (liveSrcW > 0 && liveSrcH > 0) {
          prevDepthTex.format = depthTex.format as THREE.DepthTexturePixelFormat;
          prevDepthTex.type = depthTex.type as THREE.TextureDataType;
          prevDepthTex.image.width = liveSrcW;
          prevDepthTex.image.height = liveSrcH;
          prevDepthTex.needsUpdate = true;
          this._prevDepthRT.setSize(liveSrcW, liveSrcH);
        }
        this._hasValidPrevDepth = false;
        this.uPrevDepthValid.value = 0.0;
      }
    }

    // Record camera matrices for next frame's sky velocity & clear Frame-0 reset latch
    this._prevViewMatrix.value.copy(this.camera.matrixWorldInverse);
    this._prevUnjitteredProj.value.copy(unjitteredProj);
    this._hasValidHistory = true;
    this._forceResetNext = false;
    this.uForceReset.value = 0.0;

    return undefined;
  }

  public override setup(builder: NodeBuilder): Node {
    const internalBuilder = builder as unknown as InternalNodeBuilder;
    this._sharedContext = context(internalBuilder.getSharedContext());

    // Build upstream passes on an isolated stack so opaquePrePassNode & scenePass execute
    // updateBefore() (resizing their MRT depthTexture) strictly before EngineTaaNode.
    const stackBuilder = builder as unknown as {
      addStack?: () => void;
      removeStack?: () => void;
    };
    const hasIsolatedStack =
      typeof stackBuilder.addStack === 'function' &&
      typeof stackBuilder.removeStack === 'function';
    if (hasIsolatedStack) {
      stackBuilder.addStack!();
    }
    try {
      this.depthNode.build(builder);
      this.velocityNode.build(builder);
      this.beautyNode.build(builder);
      if (this.reactiveNode) {
        this.reactiveNode.build(builder);
      }
    } finally {
      if (hasIsolatedStack) {
        stackBuilder.removeStack!();
      }
    }

    this.syncFormatForRenderer(builder.renderer);
    this.updatePassMultipleTextures();

    this._builtReversedDepth = builder.renderer.reversedDepthBuffer === true;
    this._isSetupComplete = true;
    this.rebuildResolveMaterial();

    return this._textureNode;
  }

  public override dispose(): void {
    this._disposed = true;
    clearProjectionJitter(this.camera);
    super.dispose();
    this._historyRT.dispose();
    this._resolveRT.dispose();
    this._prevDepthRT.dispose();
    this._resolveMaterial.dispose();
    this._placeholderHdr.dispose();
    this._placeholderReactive.dispose();
    this._isSetupComplete = false;
  }

  private createHistoryTarget(
    name: string,
    format: THREE.PixelFormat,
    type: THREE.TextureDataType,
  ): THREE.RenderTarget {
    const rt = new THREE.RenderTarget(1, 1, {
      depthBuffer: false,
      format,
      type,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
    });
    rt.texture.name = name;
    rt.texture.colorSpace = THREE.NoColorSpace;
    rt.texture.generateMipmaps = false;
    return rt;
  }

  private syncFormatForRenderer(_renderer: unknown): void {
    if (this._formatLocked) return;
    this._formatLocked = true;
    this._useRg11b10 = false;
  }

  private updatePassMultipleTextures(): void {
    const maybeUpdate = (node: TextureNode | null): void => {
      if (!node) return;
      (node as unknown as { updateTexture?: () => void }).updateTexture?.();
    };
    maybeUpdate(this.beautyNode);
    maybeUpdate(this.depthNode);
    maybeUpdate(this.velocityNode);
    maybeUpdate(this.reactiveNode);

    if (!this.beautyNode.value) {
      this.beautyNode.value = this._placeholderHdr;
    }
  }

  private rebuildResolveMaterial(): void {
    const isRevZ = this._builtReversedDepth;
    const isOrtho = (this.camera as THREE.OrthographicCamera).isOrthographicCamera === true;
    const hasReactive = this.reactiveNode !== null;
    this._builtHasReactiveNode = hasReactive;
    const activeReactiveNode = this.reactiveNode ?? this._dummyReactiveNode;

    const resolveFn = Fn(() => {
      const uvNode = uv();
      const inputSizeI = ivec2(textureSize(this.beautyNode, 0)).toConst();
      const inputSizeF = vec2(maxIvec2(inputSizeI, ivec2(1))).toConst();
      const inputMaxTexel = maxIvec2(inputSizeI.sub(ivec2(1)), ivec2(0)).toConst();

      const depthSizeI = ivec2(textureSize(this.depthNode, 0)).toConst();
      const depthMaxTexel = maxIvec2(depthSizeI.sub(ivec2(1)), ivec2(0)).toConst();

      const velSizeI = ivec2(textureSize(this.velocityNode, 0)).toConst();
      const velMaxTexel = maxIvec2(velSizeI.sub(ivec2(1)), ivec2(0)).toConst();

      const outputSizeI = maxIvec2(ivec2(textureSize(this._historyTexNode, 0)), ivec2(1)).toConst();
      const outputSizeF = vec2(outputSizeI).toConst();
      const outputMaxTexel = maxIvec2(outputSizeI.sub(ivec2(1)), ivec2(0)).toConst();
      const invOutSize = vec2(1.0).div(outputSizeF).toConst();

      // Map output pixel UV into continuous input-pixel space (centered without jitter texel snap)
      const pIn = uvNode.mul(inputSizeF).toConst();
      const baseTapF = pIn.sub(vec2(0.5)).round().toConst();
      const baseTap = clampIvec2(ivec2(baseTapF), ivec2(0), inputMaxTexel).toConst();

      // 1. Continuous-centered 3x3 closest/farthest depth dilation (reversedDepth ? max : min)
      const baseDepthTexel = clampIvec2(
        ivec2(uvNode.mul(vec2(depthSizeI))),
        ivec2(0),
        depthMaxTexel,
      ).toConst();
      const bestDepth = float(isRevZ ? -1.0 : 2.0).toVar();
      const farthestDepth = float(isRevZ ? 2.0 : -1.0).toVar();
      const bestCoord = baseDepthTexel.toVar();

      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          const nCoord = clampIvec2(
            baseDepthTexel.add(ivec2(ox, oy)),
            ivec2(0),
            depthMaxTexel,
          ).toConst();
          const d = textureLoad(this.depthNode, nCoord).r.toConst();
          const isCloser = isRevZ ? d.greaterThan(bestDepth) : d.lessThan(bestDepth);
          const isFarther = isRevZ ? d.lessThan(farthestDepth) : d.greaterThan(farthestDepth);
          If(isCloser, () => {
            bestDepth.assign(d);
            bestCoord.assign(nCoord);
          });
          If(isFarther, () => {
            farthestDepth.assign(d);
          });
        }
      }
      const currLinZ = abs(
        depthToViewZ(bestDepth, this._cameraNear, this._cameraFar, this.camera),
      ).toConst();
      const farLinZ = abs(
        depthToViewZ(farthestDepth, this._cameraNear, this._cameraFar, this.camera),
      ).toConst();

      // 2. Foreground velocity vs analytic background sky velocity (prevProj * prevView * vec4(worldDir, 0))
      const velCoord = clampIvec2(
        ivec2(vec2(bestCoord).mul(vec2(velSizeI)).div(vec2(maxIvec2(depthSizeI, ivec2(1))))),
        ivec2(0),
        velMaxTexel,
      ).toConst();
      const fgVelNdc = textureLoad(this.velocityNode, velCoord).xy.toConst();

      const isBg = isBackgroundDepth(bestDepth).toConst();
      const currNdc = vec2(
        uvNode.x.mul(2.0).sub(1.0),
        float(1.0).sub(uvNode.y.mul(2.0)),
      ).toConst();

      let bgVelNdc: Node<'vec2'> = vec2(0.0, 0.0);
      let bgValid: Node<'bool'> = float(1.0).greaterThan(0.0);
      if (!isOrtho) {
        const viewRay = getViewPosition(uvNode, float(0.5), this._unjitteredProjInv).toConst();
        const worldDir = this._cameraWorldMatrix.mul(vec4(viewRay, 0.0)).xyz.normalize().toConst();
        const prevClip = this._prevUnjitteredProj
          .mul(this._prevViewMatrix.mul(vec4(worldDir, 0.0)))
          .toConst();
        const prevWOk = prevClip.w.greaterThan(float(1e-5)).toConst();
        const safeW = select(prevWOk, prevClip.w, float(1.0)).toConst();
        const prevNdc = prevClip.xy.div(safeW).toConst();
        bgVelNdc = currNdc.sub(prevNdc).toConst();
        bgValid = prevWOk;
      }

      const velNdc = select(isBg, bgVelNdc, fgVelNdc).toConst();
      const historyUV = uvNode.sub(velNdc.mul(vec2(0.5, -0.5))).toConst();
      const isValidUV = historyUV.x
        .greaterThanEqual(0.0)
        .and(historyUV.x.lessThanEqual(1.0))
        .and(historyUV.y.greaterThanEqual(0.0))
        .and(historyUV.y.lessThanEqual(1.0))
        .and(select(isBg, bgValid, float(1.0).greaterThan(0.0)))
        .toConst();

      const halfOutTexel = invOutSize.mul(0.5).toConst();
      const maxOutUv = vec2(1.0).sub(halfOutTexel).toConst();
      const clampedHistoryUV = clamp(historyUV, halfOutTexel, maxOutUv).toConst();
      const velPx = length(velNdc.mul(vec2(0.5, -0.5)).mul(outputSizeF)).toConst();

      // 3. Continuous 3x3 Gaussian-weighted YCoCg moments + strictly non-negative truncated Gaussian upsample
      const hasValidHist = isValidUV.and(this.uForceReset.lessThanEqual(0.5)).toConst();
      const kernelScale = min(outputSizeF.div(inputSizeF), vec2(1.99)).toConst();

      let centerComp: Node<'vec3'> = vec3(0.0);
      let centerAlpha: Node<'float'> = float(1.0);
      let minComp: Node<'vec3'> = vec3(0.0);
      let maxComp: Node<'vec3'> = vec3(0.0);
      const sumRecon = vec3(0.0).toVar();
      const sumReconW = float(0.0).toVar();
      const moment1Ycc = vec3(0.0).toVar();
      const moment2Ycc = vec3(0.0).toVar();
      const sumMomW = float(0.0).toVar();

      const offsets: readonly (readonly [number, number])[] = [
        [0, 0],
        [-1, -1],
        [0, -1],
        [1, -1],
        [-1, 0],
        [1, 0],
        [-1, 1],
        [0, 1],
        [1, 1],
      ];

      for (let k = 0; k < offsets.length; k++) {
        const [ox, oy] = offsets[k]!;
        const tap = baseTap.add(ivec2(ox, oy)).toConst();
        const clampedTap = clampIvec2(tap, ivec2(0), inputMaxTexel).toConst();
        const rawSample = safeHalfFloat(textureLoad(this.beautyNode, clampedTap)).toConst();
        const tapComp = karisCompressTsl(rawSample.rgb).toConst();
        const tapYcc = rgbToYcocgTsl(tapComp).toConst();

        const tapCenter = vec2(tap).add(vec2(0.5).add(this.uJitterOffset)).toConst();
        const delta = pIn.sub(tapCenter).mul(kernelScale).toConst();
        const d2 = dot(delta, delta).toConst();
        const w = select(
          d2.lessThan(float(4.0)),
          exp(d2.mul(float(-1.85))),
          float(0.0),
        ).toConst();
        const wMom = exp(d2.mul(float(-2.29))).toConst();

        if (k === 0) {
          centerComp = tapComp;
          centerAlpha = rawSample.a;
          minComp = tapComp;
          maxComp = tapComp;
        } else {
          minComp = min(minComp, tapComp);
          maxComp = max(maxComp, tapComp);
        }

        sumRecon.addAssign(tapComp.mul(w));
        sumReconW.addAssign(w);
        moment1Ycc.addAssign(tapYcc.mul(wMom));
        moment2Ycc.addAssign(tapYcc.mul(tapYcc).mul(wMom));
        sumMomW.addAssign(wMom);
      }

      const hasCoverage = sumReconW.greaterThan(float(1e-5)).toConst();
      const reconComp = select(
        hasCoverage,
        clamp(sumRecon.div(max(sumReconW, float(1e-5))), minComp, maxComp),
        centerComp,
      ).toConst();
      const currentComp = select(
        this.uRenderScale.lessThan(float(0.999)),
        reconComp,
        centerComp,
      ).toConst();

      // 4. 5-tap Jimenez/Karis Catmull-Rom bicubic history in Karis luma-compressed space,
      // clamped against the 2x2 inner bilinear history texels to prevent negative-lobe ringing
      const samplePos = clampedHistoryUV.mul(outputSizeF).toConst();
      const texPos1 = floor(samplePos.sub(0.5)).add(0.5).toConst();
      const f = samplePos.sub(texPos1).toConst();
      const f2 = f.mul(f).toConst();

      const w0 = f.mul(vec2(-0.5).add(f.mul(vec2(1.0).sub(f.mul(0.5))))).toConst();
      const w1 = vec2(1.0).add(f2.mul(vec2(-2.5).add(f.mul(1.5)))).toConst();
      const w2 = f.mul(vec2(0.5).add(f.mul(vec2(2.0).sub(f.mul(1.5))))).toConst();
      const w3 = f2.mul(vec2(-0.5).add(f.mul(0.5))).toConst();

      const w12 = w1.add(w2).toConst();
      const off12X = select(
        abs(w12.x).greaterThan(float(1e-5)),
        w2.x.div(select(abs(w12.x).greaterThan(float(1e-5)), w12.x, float(1.0))),
        float(0.0),
      );
      const off12Y = select(
        abs(w12.y).greaterThan(float(1e-5)),
        w2.y.div(select(abs(w12.y).greaterThan(float(1e-5)), w12.y, float(1.0))),
        float(0.0),
      );
      const off12 = vec2(off12X, off12Y).toConst();

      const texPos0 = texPos1.sub(1.0).mul(invOutSize).toConst();
      const texPos3 = texPos1.add(2.0).mul(invOutSize).toConst();
      const texPos12 = texPos1.add(off12).mul(invOutSize).toConst();

      const sampleHistoryTap = (tu: Node<'float'>, tv: Node<'float'>): Node<'vec3'> => {
        const tapUv = clamp(vec2(tu, tv), halfOutTexel, maxOutUv);
        const h = safeHalfFloat(this._historyTexNode.sample(tapUv).level(float(0.0)));
        return karisCompressTsl(h.rgb);
      };

      const cw0 = w12.x.mul(w0.y).toConst();
      const cw1 = w0.x.mul(w12.y).toConst();
      const cw2 = w12.x.mul(w12.y).toConst();
      const cw3 = w3.x.mul(w12.y).toConst();
      const cw4 = w12.x.mul(w3.y).toConst();
      const cwSum = cw0.add(cw1).add(cw2).add(cw3).add(cw4).toConst();

      const histAccum = sampleHistoryTap(texPos12.x, texPos0.y)
        .mul(cw0)
        .add(sampleHistoryTap(texPos0.x, texPos12.y).mul(cw1))
        .add(sampleHistoryTap(texPos12.x, texPos12.y).mul(cw2))
        .add(sampleHistoryTap(texPos3.x, texPos12.y).mul(cw3))
        .add(sampleHistoryTap(texPos12.x, texPos3.y).mul(cw4));

      const rawHistoryComp = max(
        histAccum.div(select(abs(cwSum).greaterThan(1e-5), cwSum, float(1.0))),
        vec3(0.0),
      ).toConst();

      const texBase = clampIvec2(ivec2(floor(samplePos.sub(0.5))), ivec2(0), outputMaxTexel).toConst();
      const h00 = karisCompressTsl(
        safeHalfFloat(textureLoad(this._historyTexNode, texBase)).rgb,
      ).toConst();
      const h10 = karisCompressTsl(
        safeHalfFloat(
          textureLoad(this._historyTexNode, clampIvec2(texBase.add(ivec2(1, 0)), ivec2(0), outputMaxTexel)),
        ).rgb,
      ).toConst();
      const h01 = karisCompressTsl(
        safeHalfFloat(
          textureLoad(this._historyTexNode, clampIvec2(texBase.add(ivec2(0, 1)), ivec2(0), outputMaxTexel)),
        ).rgb,
      ).toConst();
      const h11 = karisCompressTsl(
        safeHalfFloat(
          textureLoad(this._historyTexNode, clampIvec2(texBase.add(ivec2(1, 1)), ivec2(0), outputMaxTexel)),
        ).rgb,
      ).toConst();
      const histMin2x2 = min(min(h00, h10), min(h01, h11)).toConst();
      const histMax2x2 = max(max(h00, h10), max(h01, h11)).toConst();
      const historyComp = clamp(rawHistoryComp, histMin2x2, histMax2x2).toConst();

      // 5. Gaussian-weighted Salvi 2016 YCoCg variance clipping: gamma = mix(0.85, 1.5, exp(-velPx * 0.1))
      const invMomW = float(1.0).div(max(sumMomW, float(1e-5))).toConst();
      const meanYcc = moment1Ycc.mul(invMomW).toConst();
      const rawStdYcc = sqrt(
        max(moment2Ycc.mul(invMomW).sub(meanYcc.mul(meanYcc)), vec3(0.0)),
      ).toConst();
      const stddevYcc = max(rawStdYcc, vec3(0.0015, 0.0005, 0.0005)).toConst();
      const gamma = mix(float(0.85), float(1.5), exp(velPx.negate().mul(0.1))).toConst();
      const aabbMin = meanYcc.sub(stddevYcc.mul(gamma)).toConst();
      const aabbMax = meanYcc.add(stddevYcc.mul(gamma)).toConst();

      const historyYcc = rgbToYcocgTsl(historyComp).toConst();
      const clippedYcc = clipAabbTsl(meanYcc, historyYcc, aabbMin, aabbMax).toConst();
      const clippedHistoryComp = max(ycocgToRgbTsl(clippedYcc), vec3(0.0)).toConst();

      // 5b. Thin-feature history lock gated by two-sided view-Z depth continuity
      const currLuma = max(luminance(currentComp), float(0.0)).toConst();
      const meanLuma = max(meanYcc.x, float(0.0)).toConst();
      const thinFeature = smoothstep(
        float(0.0),
        float(0.2),
        abs(currLuma.sub(meanLuma)).div(max(meanLuma, float(1e-4))),
      ).toConst();

      const prevDepthSizeI = maxIvec2(ivec2(textureSize(this._prevDepthTexNode, 0)), ivec2(1)).toConst();
      const prevDepthMaxTexel = maxIvec2(prevDepthSizeI.sub(ivec2(1)), ivec2(0)).toConst();
      const prevDepthCoord = clampIvec2(
        ivec2(clampedHistoryUV.mul(vec2(prevDepthSizeI))),
        ivec2(0),
        prevDepthMaxTexel,
      ).toConst();
      const prevRawDepth = textureLoad(this._prevDepthTexNode, prevDepthCoord).r.toConst();
      const prevLinZ = abs(
        depthToViewZ(prevRawDepth, this._cameraNear, this._cameraFar, this.camera),
      ).toConst();
      const depthThreshold = max(float(0.08), currLinZ.mul(0.05)).toConst();
      const isDepthChangedTwoSided = abs(currLinZ.sub(prevLinZ)).greaterThan(depthThreshold).toConst();
      const isLocalDepthDelta = abs(farLinZ.sub(currLinZ)).greaterThan(depthThreshold).toConst();
      const depthStable = select(
        this.uPrevDepthValid.greaterThan(0.5),
        isDepthChangedTwoSided.not(),
        isLocalDepthDelta.not(),
      ).toConst();
      const canLock = hasValidHist.and(depthStable).and(isBg.not()).toConst();
      const lock = select(canLock, thinFeature, float(0.0)).toConst();
      const lockedHistoryComp = mix(clippedHistoryComp, historyComp, lock).toConst();

      // 6. 3x3 max reactive dilation + sample-distance modulated alpha + flickerReduction blend
      const reactiveSizeI = maxIvec2(ivec2(textureSize(activeReactiveNode, 0)), ivec2(1)).toConst();
      const reactiveMaxTexel = maxIvec2(reactiveSizeI.sub(ivec2(1)), ivec2(0)).toConst();
      const baseReactiveTexel = clampIvec2(
        ivec2(uvNode.mul(vec2(reactiveSizeI))),
        ivec2(0),
        reactiveMaxTexel,
      ).toConst();
      const reactiveMax = float(0.0).toVar();
      for (let ry = -1; ry <= 1; ry++) {
        for (let rx = -1; rx <= 1; rx++) {
          const rCoord = clampIvec2(
            baseReactiveTexel.add(ivec2(rx, ry)),
            ivec2(0),
            reactiveMaxTexel,
          ).toConst();
          const rSample = clamp(
            textureLoad(activeReactiveNode, rCoord).r,
            float(0.0),
            float(1.0),
          );
          reactiveMax.assign(max(reactiveMax, rSample));
        }
      }
      const reactiveVal = select(
        this.uHasReactive.greaterThan(0.5),
        reactiveMax,
        float(0.0),
      ).toConst();

      const baseW = clamp(this.uBaseWeight, float(0.01), float(1.0)).toConst();
      const coverageScale = select(
        this.uRenderScale.lessThan(float(0.999)),
        clamp(sumReconW, float(0.25), float(1.0)),
        float(1.0),
      ).toConst();
      const effBaseW = baseW.mul(coverageScale).toConst();
      const dynamicAlpha = clamp(
        max(effBaseW, reactiveVal.mul(0.75)).add(velPx.div(128.0)),
        effBaseW.mul(0.5),
        float(1.0),
      ).toConst();
      const alpha = select(hasValidHist, dynamicAlpha, float(1.0)).toConst();

      const lumCurr = max(luminance(currentComp), float(0.0)).toConst();
      const lumHist = max(luminance(lockedHistoryComp), float(0.0)).toConst();
      const wCurr = alpha.div(float(1.0).add(lumCurr)).toConst();
      const wHist = float(1.0).sub(alpha).div(float(1.0).add(lumHist)).toConst();
      const blendedComp = currentComp
        .mul(wCurr)
        .add(lockedHistoryComp.mul(wHist))
        .div(max(wCurr.add(wHist), float(1e-5)))
        .toConst();
      const outRgb = karisUncompressTsl(blendedComp);
      return vec4(outRgb, centerAlpha);
    });

    if (this._sharedContext) {
      this._resolveMaterial.contextNode = this._sharedContext as unknown as NodeMaterial['contextNode'];
    }
    this._resolveMaterial.fragmentNode = resolveFn();
    this._resolveMaterial.needsUpdate = true;
    void this._builtHasReactiveNode;
  }
}

export function createEngineTaa(
  beautyNode: TextureNode,
  depthNode: TextureNode,
  velocityNode: TextureNode,
  camera: THREE.Camera,
  options?: EngineTaaOptions,
): EngineTaaNode {
  return new EngineTaaNode(beautyNode, depthNode, velocityNode, camera, options);
}
