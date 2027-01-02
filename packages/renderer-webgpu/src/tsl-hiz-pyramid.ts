import * as THREE from 'three';
import {
  StorageTexture,
  type ComputeNode,
  type Node,
  type StorageTextureNode,
  type UniformNode,
  type WebGPURenderer,
} from 'three/webgpu';
import {
  Fn,
  If,
  Loop,
  clamp,
  float,
  int,
  ivec2,
  localId,
  max,
  min,
  storageTexture,
  textureLoad,
  textureStore,
  uint,
  uniform,
  uvec2,
  vec2,
  vec4,
  workgroupArray,
  workgroupBarrier,
  workgroupId,
} from 'three/tsl';

export const HIZ_WORKGROUP_DIM = 16 as const;
export const HIZ_WORKGROUP_TEXELS = HIZ_WORKGROUP_DIM * HIZ_WORKGROUP_DIM; // 256
export const HIZ_CORE_MAX_STORAGE_TEXTURES = 4 as const;
export const HIZ_MAX_MIPS = 12 as const;

export type HiZMode = 'far' | 'near';

export interface HiZDispatchStats {
  readonly dispatches: number;
  readonly width: number;
  readonly height: number;
  readonly mipCount: number;
  readonly nearActive: boolean;
  readonly usedFusedDual: boolean;
}

export interface SharedHiZPyramidView {
  readonly hiZFar: StorageTexture | null;
  readonly hiZNear: StorageTexture | null;
  readonly packedDualTexture: StorageTexture | null;
  readonly isPackedDual: boolean;
  readonly width: number;
  readonly height: number;
  readonly fullWidth: number;
  readonly fullHeight: number;
  readonly mipCount: number;
  readonly reversedDepthBuffer: boolean;
  readonly nearActive: boolean;
  readonly farChannelIndex: 0;
  readonly nearChannelIndex: 0 | 1;
}

export interface HiZPyramidOptions {
  readonly reversedDepthBuffer?: boolean;
  readonly preferPackedTier1?: boolean;
}

export interface SphereHiZOcclusionParams {
  readonly centerView: readonly [number, number, number];
  readonly radius: number;
  readonly near: number;
  readonly proj00: number;
  readonly proj11: number;
  readonly proj22: number;
  readonly proj32: number;
  readonly hiZWidth: number;
  readonly hiZHeight: number;
  readonly mipTexels: readonly Float32Array[];
  readonly mipDimensions: readonly (readonly [number, number])[];
  readonly reversedDepthBuffer?: boolean;
  /** Set `true` only when `proj22`/`proj32` come from `WebGLCoordinateSystem` (`[-1, 1]` NDC Z). Defaults to WebGPU `[0, 1]`. */
  readonly isWebGLDepth?: boolean;
}

export interface SphereHiZOcclusionResult {
  readonly visible: boolean;
  readonly culled: boolean;
  readonly mipLevel: number;
  readonly sphereNearestDepth: number;
  readonly hiZFarthestDepth: number;
}

interface PyramidChannelResources {
  readonly mode: HiZMode;
  readonly mainTex: StorageTexture;
  readonly scratchA: StorageTexture;
  readonly scratchB: StorageTexture;
  readonly mipOutNodes: StorageTextureNode[];
  readonly scratchAOutNode: StorageTextureNode;
  readonly scratchBOutNode: StorageTextureNode;
  readonly computePasses: ComputeNode[];
  builtMipCount: number;
  builtReversedDepth: boolean;
  builtInputIsDepthTex: boolean;
}

type TextureWithDepthFlag = THREE.Texture & { isDepthTexture?: boolean };
type WorkgroupArrayLike = ReturnType<typeof workgroupArray> & {
  element: <T extends 'float' | 'vec2'>(idx: Node<'uint'>) => Node<T>;
};

function reduceOpCpu(a: number, b: number, takeMin: boolean): number {
  return takeMin ? Math.min(a, b) : Math.max(a, b);
}

function minInt(a: Node<'int'>, b: Node<'int'>): Node<'int'> {
  return min(a as unknown as Node<'float'>, b as unknown as Node<'float'>) as unknown as Node<'int'>;
}

function clampInt(v: Node<'int'>, lo: Node<'int'>, hi: Node<'int'>): Node<'int'> {
  return clamp(
    v as unknown as Node<'float'>,
    lo as unknown as Node<'float'>,
    hi as unknown as Node<'float'>,
  ) as unknown as Node<'int'>;
}

function wgElem<T extends 'float' | 'vec2'>(
  arr: ReturnType<typeof workgroupArray>,
  idx: Node<'uint'>,
): Node<T> {
  return (arr as unknown as WorkgroupArrayLike).element<T>(idx);
}

function isDepthTex(tex: THREE.Texture): boolean {
  return (tex as TextureWithDepthFlag).isDepthTexture === true;
}

function reduceNode(a: Node<'float'>, b: Node<'float'>, takeMin: boolean): Node<'float'> {
  return takeMin ? min(a, b) : max(a, b);
}

function reducePairNode(
  a: Node<'vec2'>,
  b: Node<'vec2'>,
  reversedDepth: boolean,
): Node<'vec2'> {
  const f = reversedDepth ? min(a.x, b.x) : max(a.x, b.x);
  const n = reversedDepth ? max(a.y, b.y) : min(a.y, b.y);
  return vec2(f, n);
}

/**
 * Pure CPU reference 2x2 (+ odd-dimension 3rd row/col) Hi-Z mip reduction (`SOTA-6`).
 *
 * When `srcW & 1` and `dstX === dstW - 1`, includes `2 * dstX + 2` (and analogously for
 * `srcH & 1` / `dstY === dstH - 1`), guaranteeing 100% conservative occlusion bounds on NPOT
 * resolutions.
 *
 * Operator table:
 * - `mode === 'far'` (occlusion culling): `min` under Reversed-Z, `max` under Standard-Z.
 * - `mode === 'near'` (SSR/SSGI empty-space skipping): `max` under Reversed-Z, `min` under Standard-Z.
 */
export function reduceHiZMipCpu(
  src: Float32Array,
  srcW: number,
  srcH: number,
  mode: HiZMode,
  reversedDepthBuffer = true,
): { readonly data: Float32Array; readonly width: number; readonly height: number } {
  const safeSrcW = Math.max(1, Math.floor(srcW));
  const safeSrcH = Math.max(1, Math.floor(srcH));
  const dstW = Math.max(1, Math.floor(safeSrcW / 2));
  const dstH = Math.max(1, Math.floor(safeSrcH / 2));
  const dst = new Float32Array(dstW * dstH);

  const takeMin = mode === 'far' ? reversedDepthBuffer : !reversedDepthBuffer;
  const oddX = (safeSrcW & 1) !== 0;
  const oddY = (safeSrcH & 1) !== 0;

  const sample = (x: number, y: number): number => {
    const cx = Math.max(0, Math.min(safeSrcW - 1, x));
    const cy = Math.max(0, Math.min(safeSrcH - 1, y));
    return src[cy * safeSrcW + cx]!;
  };

  for (let dy = 0; dy < dstH; dy++) {
    const sy0 = dy * 2;
    const sy1 = Math.min(sy0 + 1, safeSrcH - 1);
    const includeOddY = oddY && dy === dstH - 1 && sy0 + 2 < safeSrcH;

    for (let dx = 0; dx < dstW; dx++) {
      const sx0 = dx * 2;
      const sx1 = Math.min(sx0 + 1, safeSrcW - 1);
      const includeOddX = oddX && dx === dstW - 1 && sx0 + 2 < safeSrcW;

      let acc = reduceOpCpu(
        reduceOpCpu(sample(sx0, sy0), sample(sx1, sy0), takeMin),
        reduceOpCpu(sample(sx0, sy1), sample(sx1, sy1), takeMin),
        takeMin,
      );

      if (includeOddX) {
        acc = reduceOpCpu(acc, sample(sx0 + 2, sy0), takeMin);
        acc = reduceOpCpu(acc, sample(sx0 + 2, sy1), takeMin);
      }
      if (includeOddY) {
        acc = reduceOpCpu(acc, sample(sx0, sy0 + 2), takeMin);
        acc = reduceOpCpu(acc, sample(sx1, sy0 + 2), takeMin);
      }
      if (includeOddX && includeOddY) {
        acc = reduceOpCpu(acc, sample(sx0 + 2, sy0 + 2), takeMin);
      }

      dst[dy * dstW + dx] = acc;
    }
  }

  return { data: dst, width: dstW, height: dstH };
}

/**
 * Pure CPU reference conservative bounding-sphere vs `hiZFar` occlusion test (`RTR4` §19.7.2).
 *
 * - Near-plane guard: any sphere intersecting `z_near` (`-centerView.z - radius <= near`) is
 *   conservatively marked visible.
 * - Mip level selection covers the projected square footprint within <= 2x2 texels at the chosen mip.
 * - Under Reversed-Z, culled iff `sphereNearestDepth < hiZFarthestDepth` across all covered texels.
 */
export function testSphereHiZOcclusionCpu(
  params: SphereHiZOcclusionParams,
): SphereHiZOcclusionResult {
  const reversedDepth = params.reversedDepthBuffer ?? true;
  const radius = Math.max(0, params.radius);
  const cx = params.centerView[0];
  const cy = params.centerView[1];
  const cz = params.centerView[2];
  const distToCamera = -cz;

  if (distToCamera - radius <= params.near || params.mipTexels.length === 0) {
    return {
      visible: true,
      culled: false,
      mipLevel: 0,
      sphereNearestDepth: reversedDepth ? 1 : 0,
      hiZFarthestDepth: reversedDepth ? 0 : 1,
    };
  }

  const nearestZView = -(distToCamera - radius);
  const sphereNearestNdc = (params.proj22 * nearestZView + params.proj32) / -nearestZView;
  const sphereNearestDepth =
    !reversedDepth && params.isWebGLDepth ? sphereNearestNdc * 0.5 + 0.5 : sphereNearestNdc;

  const halfExtentU = Math.min(
    1.0,
    ((radius * Math.abs(params.proj00)) / Math.max(distToCamera - radius, params.near)) * 0.5,
  );
  const halfExtentV = Math.min(
    1.0,
    ((radius * Math.abs(params.proj11)) / Math.max(distToCamera - radius, params.near)) * 0.5,
  );

  const centerU = ((cx * params.proj00) / Math.max(distToCamera, params.near)) * 0.5 + 0.5;
  const centerV = 0.5 - ((cy * params.proj11) / Math.max(distToCamera, params.near)) * 0.5;

  const uMin = Math.max(0, Math.min(1, centerU - halfExtentU));
  const uMax = Math.max(0, Math.min(1, centerU + halfExtentU));
  const vMin = Math.max(0, Math.min(1, centerV - halfExtentV));
  const vMax = Math.max(0, Math.min(1, centerV + halfExtentV));

  if (uMax <= 0 || uMin >= 1 || vMax <= 0 || vMin >= 1) {
    return {
      visible: false,
      culled: true,
      mipLevel: 0,
      sphereNearestDepth,
      hiZFarthestDepth: reversedDepth ? 0 : 1,
    };
  }

  const spanPx = Math.max(
    (uMax - uMin) * Math.max(1, params.hiZWidth),
    (vMax - vMin) * Math.max(1, params.hiZHeight),
  );
  const maxMipIdx = params.mipTexels.length - 1;
  const mipLevel = Math.max(0, Math.min(maxMipIdx, Math.ceil(Math.log2(Math.max(1, spanPx)))));

  const mipData = params.mipTexels[mipLevel]!;
  const [mipW, mipH] = params.mipDimensions[mipLevel]!;

  const x0 = Math.max(0, Math.min(mipW - 1, Math.floor(uMin * mipW)));
  const x1 = Math.max(0, Math.min(mipW - 1, Math.floor(uMax * mipW)));
  const y0 = Math.max(0, Math.min(mipH - 1, Math.floor(vMin * mipH)));
  const y1 = Math.max(0, Math.min(mipH - 1, Math.floor(vMax * mipH)));

  let farthestDepth = reversedDepth ? 1.0 : 0.0;
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const d = mipData[y * mipW + x]!;
      farthestDepth = reversedDepth ? Math.min(farthestDepth, d) : Math.max(farthestDepth, d);
    }
  }

  const culled = reversedDepth
    ? sphereNearestDepth < farthestDepth - 1e-6
    : sphereNearestDepth > farthestDepth + 1e-6;

  return {
    visible: !culled,
    culled,
    mipLevel,
    sphereNearestDepth,
    hiZFarthestDepth: farthestDepth,
  };
}

function computeHiZMipCount(width: number, height: number): number {
  return Math.min(HIZ_MAX_MIPS, Math.floor(Math.log2(Math.max(1, width, height))) + 1);
}

function createHiZStorageTexture(
  name: string,
  width: number,
  height: number,
  format: THREE.PixelFormat,
  generateMipmaps: boolean,
): StorageTexture {
  const tex = new StorageTexture(Math.max(1, width), Math.max(1, height));
  tex.name = name;
  tex.format = format;
  tex.type = THREE.FloatType;
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = generateMipmaps;
  // Prevent Three.js Bindings.js:559 from overwriting SPD mips with box-filtered mipmaps
  tex.mipmapsAutoUpdate = false;
  return tex;
}

function createWriteStorageMipNode(tex: StorageTexture, mipLevel: number): StorageTextureNode {
  const node = storageTexture(tex).setMipLevel(mipLevel).toWriteOnly();
  // TextureNode.js:244 UUID collision fix: prevent merging storage texture views across mip levels
  node.mergeable = false;
  return node;
}

/**
 * Dual Core `r32float` SPD Hi-Z Depth Pyramid (`SOTA-6`).
 *
 * Key WebGPU & Three.js `0.188.0` invariants enforced:
 * - Core WebGPU `r32float` (`RedFormat + FloatType`, `NearestFilter`, `generateMipmaps = true`,
 *   `mipmapsAutoUpdate = false`) with optional `rg32float` (`texture-formats-tier1`) capability detection.
 * - `hiZFar` always allocated (`min` in Rev-Z / `max` in Std-Z); `hiZNear` lazily allocated ONLY
 *   when `acquireNearPyramidConsumer(id)` > 0 (`max` in Rev-Z / `min` in Std-Z).
 * - Zero subresource overlap hazard (`WebGPUBindingUtils.js:338`): never reads `texture(hiZ)` and writes
 *   `storageTexture(hiZ).setMipLevel(m)` in the same dispatch; intermediate reductions route via 2 tiny
 *   scratch textures (`scratchA` at `floor(hiZW/8) x floor(hiZH/8)` and `scratchB` at `floor(hiZW/64) x floor(hiZH/64)`).
 * - `.mergeable = false` set on EVERY `storageTexture(...).setMipLevel(m)` node (`TextureNode.js:244`).
 * - Respects `maxStorageTexturesPerShaderStage = 4` Core minimum (`<= 4` write-only storage textures
 *   per dispatch in `updateFarFromDepth` and `updateNearFromDepth`, and fused dual pass only when
 *   `limits.maxStorageTexturesPerShaderStage >= 8`).
 * - NPOT odd-dimension conservation (`srcW & 1` / `srcH & 1` edge folding) in both Pass 0 and stage passes.
 */
export class HiZPyramidSystem {
  public readonly uSrcSize: UniformNode<'uvec2'>;
  public readonly uHiZSize: UniformNode<'uvec2'>;
  public readonly uDepthTexProxy: ReturnType<typeof textureLoad>;

  private readonly _nearConsumers = new Set<string>();
  private readonly _uMipDims: UniformNode<'uvec2'>[] = [];

  private _fullWidth = 0;
  private _fullHeight = 0;
  private _hiZWidth = 0;
  private _hiZHeight = 0;
  private _mipCount = 0;
  private _reversedDepthBuffer: boolean;
  private _preferPackedTier1: boolean;
  private _sourceDepthTex: THREE.Texture;

  private _farRes: PyramidChannelResources | null = null;
  private _nearRes: PyramidChannelResources | null = null;
  private _packedDualTex: StorageTexture | null = null;
  private _packedScratchA: StorageTexture | null = null;
  private _packedScratchB: StorageTexture | null = null;
  private _packedComputePasses: ComputeNode[] = [];
  private _packedBuiltMipCount = 0;
  private _packedBuiltReversedDepth = true;
  private _packedBuiltInputIsDepthTex = true;

  private _fusedDualPasses: ComputeNode[] = [];
  private _fusedBuiltMipCount = 0;
  private _fusedBuiltReversedDepth = true;
  private _fusedBuiltInputIsDepthTex = true;

  private _lastDispatchCount = 0;
  private _disposed = false;

  constructor(options?: HiZPyramidOptions) {
    this._reversedDepthBuffer = options?.reversedDepthBuffer ?? true;
    this._preferPackedTier1 = options?.preferPackedTier1 ?? false;

    const dummyDepth = new THREE.DepthTexture(1, 1);
    dummyDepth.name = 'HiZ / PlaceholderDepth';
    this._sourceDepthTex = dummyDepth;
    this.uDepthTexProxy = textureLoad(dummyDepth);

    this.uSrcSize = uniform(new THREE.Vector2(2, 2), 'uvec2') as unknown as UniformNode<'uvec2'>;
    this.uHiZSize = uniform(new THREE.Vector2(1, 1), 'uvec2') as unknown as UniformNode<'uvec2'>;
    for (let m = 0; m < HIZ_MAX_MIPS; m++) {
      this._uMipDims.push(
        uniform(new THREE.Vector2(1, 1), 'uvec2') as unknown as UniformNode<'uvec2'>,
      );
    }
  }

  public get width(): number {
    return this._hiZWidth;
  }

  public get height(): number {
    return this._hiZHeight;
  }

  public get fullWidth(): number {
    return this._fullWidth;
  }

  public get fullHeight(): number {
    return this._fullHeight;
  }

  public get mipCount(): number {
    return this._mipCount;
  }

  public get reversedDepthBuffer(): boolean {
    return this._reversedDepthBuffer;
  }

  public get nearConsumerCount(): number {
    return this._nearConsumers.size;
  }

  public get isNearActive(): boolean {
    return this._nearConsumers.size > 0;
  }

  public get hiZFarTexture(): StorageTexture | null {
    return this._farRes?.mainTex ?? null;
  }

  public get hiZNearTexture(): StorageTexture | null {
    return this._nearRes?.mainTex ?? null;
  }

  public get packedDualTexture(): StorageTexture | null {
    return this._packedDualTex;
  }

  public get lastDispatchCount(): number {
    return this._lastDispatchCount;
  }

  public setReversedDepthBuffer(reversed: boolean): void {
    this._reversedDepthBuffer = Boolean(reversed);
  }

  /**
   * Registers an SSR/SSGI consumer for `hiZNear`. `hiZNear` and its scratch textures are lazily
   * allocated ONLY while at least one consumer holds an acquisition lease.
   */
  public acquireNearPyramidConsumer(consumerId: string): number {
    if (this._disposed || !consumerId) return this._nearConsumers.size;
    const prevCount = this._nearConsumers.size;
    this._nearConsumers.add(consumerId);
    if (prevCount === 0 && this._nearConsumers.size > 0 && this._hiZWidth > 0 && this._hiZHeight > 0) {
      this.ensureNearChannelAllocated();
    }
    return this._nearConsumers.size;
  }

  /**
   * Releases an SSR/SSGI consumer lease on `hiZNear`, immediately disposing `hiZNear` VRAM when
   * the active consumer count drops to `0`.
   */
  public releaseNearPyramidConsumer(consumerId: string): number {
    if (!consumerId) return this._nearConsumers.size;
    this._nearConsumers.delete(consumerId);
    if (this._nearConsumers.size === 0) {
      this.disposeNearChannel();
    }
    return this._nearConsumers.size;
  }

  public getSharedView(): SharedHiZPyramidView {
    const isPacked = this._packedDualTex !== null && this.isNearActive;
    return {
      hiZFar: this._farRes?.mainTex ?? null,
      hiZNear: this._nearRes?.mainTex ?? null,
      packedDualTexture: isPacked ? this._packedDualTex : null,
      isPackedDual: isPacked,
      width: this._hiZWidth,
      height: this._hiZHeight,
      fullWidth: this._fullWidth,
      fullHeight: this._fullHeight,
      mipCount: this._mipCount,
      reversedDepthBuffer: this._reversedDepthBuffer,
      nearActive: this.isNearActive,
      farChannelIndex: 0,
      nearChannelIndex: isPacked ? 1 : 0,
    };
  }

  /**
   * Computes exact resident GPU VRAM in bytes across allocated pyramids and scratch buffers
   * (`2.64 MiB` far-only or `5.27 MiB` dual Core `2x r32float` at 1920x1080 half-res `960x540`).
   */
  public getVramBytes(width = this._fullWidth, height = this._fullHeight): number {
    const safeW = Math.max(0, Math.floor(width));
    const safeH = Math.max(0, Math.floor(height));
    if (safeW === 0 || safeH === 0) return 0;

    const hiZW = Math.max(1, Math.floor(safeW / 2));
    const hiZH = Math.max(1, Math.floor(safeH / 2));
    const mips = computeHiZMipCount(hiZW, hiZH);

    let pyramidTexels = 0;
    let mw = hiZW;
    let mh = hiZH;
    for (let m = 0; m < mips; m++) {
      pyramidTexels += mw * mh;
      mw = Math.max(1, Math.floor(mw / 2));
      mh = Math.max(1, Math.floor(mh / 2));
    }

    const scratchAW = Math.max(1, Math.floor(hiZW / 8));
    const scratchAH = Math.max(1, Math.floor(hiZH / 8));
    const scratchBW = Math.max(1, Math.floor(hiZW / 64));
    const scratchBH = Math.max(1, Math.floor(hiZH / 64));
    const scratchTexels = scratchAW * scratchAH + scratchBW * scratchBH;

    if (this._packedDualTex && this.isNearActive) {
      return (pyramidTexels + scratchTexels) * 8;
    }

    const channelCount = 1 + (this.isNearActive ? 1 : 0);
    return (pyramidTexels + scratchTexels) * 4 * channelCount;
  }

  public setSize(fullWidth: number, fullHeight: number): boolean {
    if (this._disposed) return false;
    const safeFullW = Math.max(1, Math.floor(fullWidth));
    const safeFullH = Math.max(1, Math.floor(fullHeight));
    const nextHiZW = Math.max(1, Math.floor(safeFullW / 2));
    const nextHiZH = Math.max(1, Math.floor(safeFullH / 2));
    const nextMipCount = computeHiZMipCount(nextHiZW, nextHiZH);

    const dimsChanged =
      safeFullW !== this._fullWidth ||
      safeFullH !== this._fullHeight ||
      nextHiZW !== this._hiZWidth ||
      nextHiZH !== this._hiZHeight;

    this._fullWidth = safeFullW;
    this._fullHeight = safeFullH;
    this._hiZWidth = nextHiZW;
    this._hiZHeight = nextHiZH;
    this._mipCount = nextMipCount;

    this.updateDimensionUniforms(safeFullW, safeFullH, nextHiZW, nextHiZH);

    if (!dimsChanged && this._farRes !== null) {
      return false;
    }

    if (this._farRes) {
      this.resizeChannelResources(this._farRes, nextHiZW, nextHiZH, nextMipCount);
    } else {
      this._farRes = this.createChannelResources('far', nextHiZW, nextHiZH);
    }

    if (this.isNearActive) {
      if (this._nearRes) {
        this.resizeChannelResources(this._nearRes, nextHiZW, nextHiZH, nextMipCount);
      } else {
        this.ensureNearChannelAllocated();
      }
    }

    if (this._packedDualTex && this._packedScratchA && this._packedScratchB) {
      this.resizeStorageTexture(this._packedDualTex, nextHiZW, nextHiZH);
      this.resizeStorageTexture(
        this._packedScratchA,
        Math.max(1, Math.floor(nextHiZW / 8)),
        Math.max(1, Math.floor(nextHiZH / 8)),
      );
      this.resizeStorageTexture(
        this._packedScratchB,
        Math.max(1, Math.floor(nextHiZW / 64)),
        Math.max(1, Math.floor(nextHiZH / 64)),
      );
    }

    this.disposeFusedDualPasses();
    return true;
  }

  /**
   * Builds `hiZFar` (`min` in Reversed-Z / `max` in Standard-Z) from `depthTexture` in 3–4
   * SPD compute dispatches (`<= 4` write-only storage textures per dispatch, 100% Core WebGPU).
   */
  public updateFarFromDepth(
    depthTexture: THREE.Texture | null,
    renderer: WebGPURenderer | null,
    fullWidth: number,
    fullHeight: number,
  ): HiZDispatchStats {
    return this.runSingleChannelUpdate('far', depthTexture, renderer, fullWidth, fullHeight);
  }

  /**
   * Builds `hiZNear` (`max` in Reversed-Z / `min` in Standard-Z) from `depthTexture` in 3–4
   * SPD compute dispatches (`<= 4` write-only storage textures per dispatch, 100% Core WebGPU).
   * No-ops cleanly (`dispatches: 0`) if `nearConsumerCount === 0`.
   */
  public updateNearFromDepth(
    depthTexture: THREE.Texture | null,
    renderer: WebGPURenderer | null,
    fullWidth: number,
    fullHeight: number,
  ): HiZDispatchStats {
    if (!this.isNearActive) {
      return {
        dispatches: 0,
        width: this._hiZWidth,
        height: this._hiZHeight,
        mipCount: this._mipCount,
        nearActive: false,
        usedFusedDual: false,
      };
    }
    return this.runSingleChannelUpdate('near', depthTexture, renderer, fullWidth, fullHeight);
  }

  /**
   * Builds active Hi-Z pyramids in one call:
   * - If `nearConsumerCount === 0`: builds `hiZFar` only (`3–4` dispatches).
   * - If `nearConsumerCount > 0` and `preferPackedTier1 && hasFeature('texture-formats-tier1')`:
   *   uses single `rg32float` fused 3–4 dispatch SPD.
   * - If `nearConsumerCount > 0` and `limits.maxStorageTexturesPerShaderStage >= 8`: uses fused
   *   3–4 dispatch `2x r32float` SPD (single full-res depth read in Pass 0).
   * - Otherwise (Core `4` storage texture limit): runs `updateFarFromDepth` + `updateNearFromDepth`.
   */
  public updateFromDepth(
    depthTexture: THREE.Texture | null,
    renderer: WebGPURenderer | null,
    fullWidth: number,
    fullHeight: number,
  ): HiZDispatchStats {
    if (this._disposed || !depthTexture || !this.canDispatchCompute(renderer)) {
      return {
        dispatches: 0,
        width: this._hiZWidth,
        height: this._hiZHeight,
        mipCount: this._mipCount,
        nearActive: this.isNearActive,
        usedFusedDual: false,
      };
    }

    this.setSize(fullWidth, fullHeight);
    this.syncDepthSource(depthTexture);

    if (!this.isNearActive) {
      return this.runSingleChannelUpdate('far', depthTexture, renderer, fullWidth, fullHeight);
    }

    if (this._preferPackedTier1 && hasWebGpuFeature(renderer, 'texture-formats-tier1')) {
      return this.runPackedDualUpdate(depthTexture, renderer);
    }

    const maxStorageTex = getMaxStorageTexturesPerShaderStage(renderer);
    if (maxStorageTex >= 8) {
      return this.runFusedDualUpdate(depthTexture, renderer);
    }

    const farStats = this.runSingleChannelUpdate('far', depthTexture, renderer, fullWidth, fullHeight);
    const nearStats = this.runSingleChannelUpdate('near', depthTexture, renderer, fullWidth, fullHeight);
    const total = farStats.dispatches + nearStats.dispatches;
    this._lastDispatchCount = total;
    return {
      dispatches: total,
      width: this._hiZWidth,
      height: this._hiZHeight,
      mipCount: this._mipCount,
      nearActive: true,
      usedFusedDual: false,
    };
  }

  /**
   * Builds and returns the SPD compute passes for testing / WGSL inspection without requiring a live GPU.
   */
  public getOrBuildComputePasses(
    mode: HiZMode,
    depthTexture: THREE.Texture,
    fullWidth: number,
    fullHeight: number,
  ): readonly ComputeNode[] {
    this.setSize(fullWidth, fullHeight);
    this.syncDepthSource(depthTexture);
    if (mode === 'near') {
      this.ensureNearChannelAllocated();
    }
    const res = mode === 'far' ? this._farRes! : this._nearRes!;
    this.ensureChannelPassesBuilt(res, isDepthTex(depthTexture));
    return res.computePasses;
  }

  public dispose(): void {
    this._disposed = true;
    this._nearConsumers.clear();
    if (this._farRes) {
      this.disposeChannelResources(this._farRes);
      this._farRes = null;
    }
    this.disposeNearChannel();
    this.disposePackedDualResources();
    this.disposeFusedDualPasses();
    (this._sourceDepthTex as { dispose?: () => void }).dispose?.();
  }

  private canDispatchCompute(renderer: WebGPURenderer | null): boolean {
    if (!renderer) return false;
    const rAny = renderer as unknown as {
      backend?: { isWebGPUBackend?: boolean };
      compute?: unknown;
    };
    return rAny.backend?.isWebGPUBackend === true && typeof rAny.compute === 'function';
  }

  private syncDepthSource(depthTexture: THREE.Texture): void {
    if (this._sourceDepthTex !== depthTexture) {
      this._sourceDepthTex = depthTexture;
      this.uDepthTexProxy.value = depthTexture;
    }
  }

  private updateDimensionUniforms(
    fullW: number,
    fullH: number,
    hiZW: number,
    hiZH: number,
  ): void {
    (this.uSrcSize as unknown as { value: THREE.Vector2 }).value.set(fullW, fullH);
    (this.uHiZSize as unknown as { value: THREE.Vector2 }).value.set(hiZW, hiZH);
    let mw = hiZW;
    let mh = hiZH;
    for (let m = 0; m < HIZ_MAX_MIPS; m++) {
      (this._uMipDims[m] as unknown as { value: THREE.Vector2 }).value.set(mw, mh);
      mw = Math.max(1, Math.floor(mw / 2));
      mh = Math.max(1, Math.floor(mh / 2));
    }
  }

  private resizeStorageTexture(tex: StorageTexture, width: number, height: number): void {
    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);
    const img = tex.image as { width?: number; height?: number } | undefined;
    if (img?.width !== safeW || img?.height !== safeH) {
      tex.setSize(safeW, safeH, 1);
      tex.needsUpdate = true;
    }
  }

  private createChannelResources(mode: HiZMode, hiZW: number, hiZH: number): PyramidChannelResources {
    const label = mode === 'far' ? 'HiZ_Far' : 'HiZ_Near';
    const mainTex = createHiZStorageTexture(`${label} / R32F`, hiZW, hiZH, THREE.RedFormat, true);
    const scratchA = createHiZStorageTexture(
      `${label} / ScratchA`,
      Math.max(1, Math.floor(hiZW / 8)),
      Math.max(1, Math.floor(hiZH / 8)),
      THREE.RedFormat,
      false,
    );
    const scratchB = createHiZStorageTexture(
      `${label} / ScratchB`,
      Math.max(1, Math.floor(hiZW / 64)),
      Math.max(1, Math.floor(hiZH / 64)),
      THREE.RedFormat,
      false,
    );

    const mipOutNodes: StorageTextureNode[] = [];
    for (let m = 0; m < HIZ_MAX_MIPS; m++) {
      mipOutNodes.push(createWriteStorageMipNode(mainTex, m));
    }

    return {
      mode,
      mainTex,
      scratchA,
      scratchB,
      mipOutNodes,
      scratchAOutNode: createWriteStorageMipNode(scratchA, 0),
      scratchBOutNode: createWriteStorageMipNode(scratchB, 0),
      computePasses: [],
      builtMipCount: 0,
      builtReversedDepth: this._reversedDepthBuffer,
      builtInputIsDepthTex: true,
    };
  }

  private resizeChannelResources(
    res: PyramidChannelResources,
    hiZW: number,
    hiZH: number,
    mipCount: number,
  ): void {
    this.resizeStorageTexture(res.mainTex, hiZW, hiZH);
    this.resizeStorageTexture(
      res.scratchA,
      Math.max(1, Math.floor(hiZW / 8)),
      Math.max(1, Math.floor(hiZH / 8)),
    );
    this.resizeStorageTexture(
      res.scratchB,
      Math.max(1, Math.floor(hiZW / 64)),
      Math.max(1, Math.floor(hiZH / 64)),
    );
    if (res.builtMipCount !== mipCount) {
      this.disposeChannelPasses(res);
    }
  }

  private ensureNearChannelAllocated(): void {
    if (this._nearRes !== null || this._hiZWidth <= 0 || this._hiZHeight <= 0) return;
    this._nearRes = this.createChannelResources('near', this._hiZWidth, this._hiZHeight);
  }

  private disposeNearChannel(): void {
    if (this._nearRes) {
      this.disposeChannelResources(this._nearRes);
      this._nearRes = null;
    }
    this.disposeFusedDualPasses();
    this.disposePackedDualResources();
  }

  private disposeChannelPasses(res: PyramidChannelResources): void {
    for (const c of res.computePasses) {
      c.dispose();
    }
    res.computePasses.length = 0;
    res.builtMipCount = 0;
  }

  private disposeChannelResources(res: PyramidChannelResources): void {
    this.disposeChannelPasses(res);
    res.mainTex.dispose();
    res.scratchA.dispose();
    res.scratchB.dispose();
  }

  private disposeFusedDualPasses(): void {
    for (const c of this._fusedDualPasses) {
      c.dispose();
    }
    this._fusedDualPasses.length = 0;
    this._fusedBuiltMipCount = 0;
  }

  private disposePackedDualResources(): void {
    for (const c of this._packedComputePasses) {
      c.dispose();
    }
    this._packedComputePasses.length = 0;
    this._packedBuiltMipCount = 0;
    this._packedDualTex?.dispose();
    this._packedDualTex = null;
    this._packedScratchA?.dispose();
    this._packedScratchA = null;
    this._packedScratchB?.dispose();
    this._packedScratchB = null;
  }

  private dispatchComputeChain(renderer: WebGPURenderer, passes: readonly ComputeNode[]): number {
    let dispatches = 0;
    let baseMip = 0;
    for (let i = 0; i < passes.length; i++) {
      const mw = Math.max(1, this._hiZWidth >> baseMip);
      const mh = Math.max(1, this._hiZHeight >> baseMip);
      const gx = Math.max(1, Math.ceil(mw / HIZ_WORKGROUP_DIM));
      const gy = Math.max(1, Math.ceil(mh / HIZ_WORKGROUP_DIM));
      renderer.compute(passes[i]!, [gx, gy, 1]);
      dispatches += 1;
      baseMip += 3;
    }
    this._lastDispatchCount = dispatches;
    return dispatches;
  }

  private runSingleChannelUpdate(
    mode: HiZMode,
    depthTexture: THREE.Texture | null,
    renderer: WebGPURenderer | null,
    fullWidth: number,
    fullHeight: number,
  ): HiZDispatchStats {
    if (this._disposed || !depthTexture || !this.canDispatchCompute(renderer)) {
      return {
        dispatches: 0,
        width: this._hiZWidth,
        height: this._hiZHeight,
        mipCount: this._mipCount,
        nearActive: this.isNearActive,
        usedFusedDual: false,
      };
    }

    this.setSize(fullWidth, fullHeight);
    this.syncDepthSource(depthTexture);

    if (mode === 'near') {
      this.ensureNearChannelAllocated();
    }

    const res = mode === 'far' ? this._farRes! : this._nearRes!;
    this.ensureChannelPassesBuilt(res, isDepthTex(depthTexture));
    const dispatches = this.dispatchComputeChain(renderer!, res.computePasses);

    return {
      dispatches,
      width: this._hiZWidth,
      height: this._hiZHeight,
      mipCount: this._mipCount,
      nearActive: this.isNearActive,
      usedFusedDual: false,
    };
  }

  private runFusedDualUpdate(
    depthTexture: THREE.Texture,
    renderer: WebGPURenderer | null,
  ): HiZDispatchStats {
    this.ensureNearChannelAllocated();
    const farRes = this._farRes!;
    const nearRes = this._nearRes!;
    const inputIsDepthTex = isDepthTex(depthTexture);

    if (
      this._fusedDualPasses.length === 0 ||
      this._fusedBuiltMipCount !== this._mipCount ||
      this._fusedBuiltReversedDepth !== this._reversedDepthBuffer ||
      this._fusedBuiltInputIsDepthTex !== inputIsDepthTex
    ) {
      this.disposeFusedDualPasses();
      this._fusedDualPasses = this.buildFusedDualComputePasses(
        farRes,
        nearRes,
        this._mipCount,
        this._reversedDepthBuffer,
        inputIsDepthTex,
      );
      this._fusedBuiltMipCount = this._mipCount;
      this._fusedBuiltReversedDepth = this._reversedDepthBuffer;
      this._fusedBuiltInputIsDepthTex = inputIsDepthTex;
    }

    const dispatches = this.dispatchComputeChain(renderer!, this._fusedDualPasses);
    return {
      dispatches,
      width: this._hiZWidth,
      height: this._hiZHeight,
      mipCount: this._mipCount,
      nearActive: true,
      usedFusedDual: true,
    };
  }

  private runPackedDualUpdate(
    depthTexture: THREE.Texture,
    renderer: WebGPURenderer | null,
  ): HiZDispatchStats {
    if (!this._packedDualTex) {
      this._packedDualTex = createHiZStorageTexture(
        'HiZ_Dual / RG32F',
        this._hiZWidth,
        this._hiZHeight,
        THREE.RGFormat,
        true,
      );
      this._packedScratchA = createHiZStorageTexture(
        'HiZ_Dual / ScratchA',
        Math.max(1, Math.floor(this._hiZWidth / 8)),
        Math.max(1, Math.floor(this._hiZHeight / 8)),
        THREE.RGFormat,
        false,
      );
      this._packedScratchB = createHiZStorageTexture(
        'HiZ_Dual / ScratchB',
        Math.max(1, Math.floor(this._hiZWidth / 64)),
        Math.max(1, Math.floor(this._hiZHeight / 64)),
        THREE.RGFormat,
        false,
      );
    }

    const inputIsDepthTex = isDepthTex(depthTexture);
    if (
      this._packedComputePasses.length === 0 ||
      this._packedBuiltMipCount !== this._mipCount ||
      this._packedBuiltReversedDepth !== this._reversedDepthBuffer ||
      this._packedBuiltInputIsDepthTex !== inputIsDepthTex
    ) {
      for (const c of this._packedComputePasses) c.dispose();
      this._packedComputePasses = this.buildPackedDualComputePasses(
        this._packedDualTex,
        this._packedScratchA!,
        this._packedScratchB!,
        this._mipCount,
        this._reversedDepthBuffer,
        inputIsDepthTex,
      );
      this._packedBuiltMipCount = this._mipCount;
      this._packedBuiltReversedDepth = this._reversedDepthBuffer;
      this._packedBuiltInputIsDepthTex = inputIsDepthTex;
    }

    const dispatches = this.dispatchComputeChain(renderer!, this._packedComputePasses);
    return {
      dispatches,
      width: this._hiZWidth,
      height: this._hiZHeight,
      mipCount: this._mipCount,
      nearActive: true,
      usedFusedDual: true,
    };
  }

  private ensureChannelPassesBuilt(res: PyramidChannelResources, inputIsDepthTex: boolean): void {
    if (
      res.computePasses.length > 0 &&
      res.builtMipCount === this._mipCount &&
      res.builtReversedDepth === this._reversedDepthBuffer &&
      res.builtInputIsDepthTex === inputIsDepthTex
    ) {
      return;
    }
    this.disposeChannelPasses(res);

    const takeMin = res.mode === 'far' ? this._reversedDepthBuffer : !this._reversedDepthBuffer;
    const label = res.mode === 'far' ? 'HiZFar' : 'HiZNear';

    res.computePasses.push(
      this.buildScalarPass0(res, takeMin, inputIsDepthTex, this._mipCount, label),
    );

    if (this._mipCount > 4) {
      let baseMip = 3;
      let passIdx = 1;
      while (baseMip < this._mipCount) {
        const useScratchAAsInput = (passIdx & 1) === 1;
        const inputTex = useScratchAAsInput ? res.scratchA : res.scratchB;
        const nextScratchOut = useScratchAAsInput ? res.scratchBOutNode : res.scratchAOutNode;
        res.computePasses.push(
          this.buildScalarStagePass(
            res,
            inputTex,
            nextScratchOut,
            baseMip,
            this._mipCount,
            takeMin,
            `${label}_Stage${passIdx}`,
          ),
        );
        if (baseMip + 4 >= this._mipCount) break;
        baseMip += 3;
        passIdx += 1;
      }
    }

    res.builtMipCount = this._mipCount;
    res.builtReversedDepth = this._reversedDepthBuffer;
    res.builtInputIsDepthTex = inputIsDepthTex;
  }

  private readRawDepthScalar(coord: Node<'ivec2'>, inputIsDepthTex: boolean): Node<'float'> {
    const raw = textureLoad(this.uDepthTexProxy, coord);
    return inputIsDepthTex ? (raw as unknown as Node<'float'>) : raw.r;
  }

  private buildScalarPass0(
    res: PyramidChannelResources,
    takeMin: boolean,
    inputIsDepthTex: boolean,
    mipCount: number,
    label: string,
  ): ComputeNode {
    const uSrc = this.uSrcSize as unknown as Node<'uvec2'>;
    const uM0 = this._uMipDims[0] as unknown as Node<'uvec2'>;
    const uM1 = this._uMipDims[1] as unknown as Node<'uvec2'>;
    const uM2 = this._uMipDims[2] as unknown as Node<'uvec2'>;
    const uM3 = this._uMipDims[3] as unknown as Node<'uvec2'>;
    const identity = float(takeMin ? 1e30 : -1e30);

    const outM0 = res.mipOutNodes[0]!;
    const outM1 = res.mipOutNodes[1]!;
    const outM2 = res.mipOutNodes[2]!;
    const outM3 = mipCount === 4 ? res.mipOutNodes[3]! : res.scratchAOutNode;

    const passFn = Fn(() => {
      const tile = workgroupArray('float', HIZ_WORKGROUP_TEXELS);
      const lx = localId.x.toConst();
      const ly = localId.y.toConst();
      const lIdx = ly.mul(uint(HIZ_WORKGROUP_DIM)).add(lx).toConst();

      const gx = workgroupId.x.mul(uint(HIZ_WORKGROUP_DIM)).add(lx).toConst();
      const gy = workgroupId.y.mul(uint(HIZ_WORKGROUP_DIM)).add(ly).toConst();

      const srcW = uSrc.x.toConst();
      const srcH = uSrc.y.toConst();
      const m0W = uM0.x.toConst();
      const m0H = uM0.y.toConst();
      const maxSrcX = int(srcW.sub(uint(1))).toConst();
      const maxSrcY = int(srcH.sub(uint(1))).toConst();

      const reduceDepthBlock = (
        xStart: Node<'int'>,
        xEnd: Node<'int'>,
        yStart: Node<'int'>,
        yEnd: Node<'int'>,
      ) => {
        const acc = identity.toVar();
        Loop(
          { start: yStart, end: yEnd, type: 'int', condition: '<' },
          { start: xStart, end: xEnd, type: 'int', condition: '<' },
          ({ i: yy, j: xx }) => {
            const cy = clampInt(yy, int(0), maxSrcY);
            const cx = clampInt(xx, int(0), maxSrcX);
            const d = this.readRawDepthScalar(ivec2(cx, cy), inputIsDepthTex);
            acc.assign(reduceNode(acc, d, takeMin));
          },
        );
        return acc;
      };

      const v0 = identity.toVar();
      If(gx.lessThan(m0W).and(gy.lessThan(m0H)), () => {
        const sx0 = int(gx.mul(uint(2))).toConst();
        const sy0 = int(gy.mul(uint(2))).toConst();
        const sx1 = minInt(sx0.add(int(1)), maxSrcX).toConst();
        const sy1 = minInt(sy0.add(int(1)), maxSrcY).toConst();

        const d00 = this.readRawDepthScalar(ivec2(sx0, sy0), inputIsDepthTex);
        const d10 = this.readRawDepthScalar(ivec2(sx1, sy0), inputIsDepthTex);
        const d01 = this.readRawDepthScalar(ivec2(sx0, sy1), inputIsDepthTex);
        const d11 = this.readRawDepthScalar(ivec2(sx1, sy1), inputIsDepthTex);
        v0.assign(reduceNode(reduceNode(d00, d10, takeMin), reduceNode(d01, d11, takeMin), takeMin));

        const srcOddX = srcW.bitAnd(uint(1)).notEqual(uint(0));
        const srcOddY = srcH.bitAnd(uint(1)).notEqual(uint(0));
        const atRight = srcOddX.and(gx.equal(m0W.sub(uint(1))));
        const atBottom = srcOddY.and(gy.equal(m0H.sub(uint(1))));
        const sx2 = minInt(sx0.add(int(2)), maxSrcX).toConst();
        const sy2 = minInt(sy0.add(int(2)), maxSrcY).toConst();

        If(atRight, () => {
          v0.assign(reduceNode(v0, this.readRawDepthScalar(ivec2(sx2, sy0), inputIsDepthTex), takeMin));
          v0.assign(reduceNode(v0, this.readRawDepthScalar(ivec2(sx2, sy1), inputIsDepthTex), takeMin));
        });
        If(atBottom, () => {
          v0.assign(reduceNode(v0, this.readRawDepthScalar(ivec2(sx0, sy2), inputIsDepthTex), takeMin));
          v0.assign(reduceNode(v0, this.readRawDepthScalar(ivec2(sx1, sy2), inputIsDepthTex), takeMin));
        });
        If(atRight.and(atBottom), () => {
          v0.assign(reduceNode(v0, this.readRawDepthScalar(ivec2(sx2, sy2), inputIsDepthTex), takeMin));
        });

        textureStore(outM0, uvec2(gx, gy), vec4(v0, 0.0, 0.0, 0.0));
      });

      wgElem<'float'>(tile, lIdx).assign(v0);
      workgroupBarrier();

      const emitScalarDownStep = (
        stepShift: number,
        prevDim: Node<'uvec2'>,
        currDim: Node<'uvec2'>,
        outTarget: StorageTextureNode,
        writeToTile: boolean,
      ) => {
        const stepMask = (1 << stepShift) - 1;
        const halfOff = stepShift === 1 ? 1 : 1 << (stepShift - 1);
        const spanOff = 1 << stepShift;
        const w = currDim.x.toConst();
        const h = currDim.y.toConst();
        const isThread = lx
          .bitAnd(uint(stepMask))
          .equal(uint(0))
          .and(ly.bitAnd(uint(stepMask)).equal(uint(0)));
        const val = identity.toVar();

        If(isThread, () => {
          const dx = gx.shiftRight(uint(stepShift)).toConst();
          const dy = gy.shiftRight(uint(stepShift)).toConst();
          If(dx.lessThan(w).and(dy.lessThan(h)), () => {
            const i00 = wgElem<'float'>(tile, lIdx);
            const i10 = wgElem<'float'>(tile, lIdx.add(uint(halfOff)));
            const i01 = wgElem<'float'>(tile, lIdx.add(uint(HIZ_WORKGROUP_DIM * halfOff)));
            const i11 = wgElem<'float'>(tile, lIdx.add(uint(HIZ_WORKGROUP_DIM * halfOff + halfOff)));
            val.assign(reduceNode(reduceNode(i00, i10, takeMin), reduceNode(i01, i11, takeMin), takeMin));

            const oddW = prevDim.x.bitAnd(uint(1)).notEqual(uint(0)).and(dx.equal(w.sub(uint(1))));
            const oddH = prevDim.y.bitAnd(uint(1)).notEqual(uint(0)).and(dy.equal(h.sub(uint(1))));
            const fullSpan = spanOff * 2;

            If(oddW, () => {
              const tx = int(gx.add(uint(spanOff))).mul(int(2));
              const ty0 = int(gy.mul(uint(2)));
              val.assign(
                reduceNode(
                  val,
                  reduceDepthBlock(tx, int(srcW), ty0, minInt(ty0.add(int(fullSpan)), int(srcH))),
                  takeMin,
                ),
              );
            });
            If(oddH, () => {
              const tx0 = int(gx.mul(uint(2)));
              const ty = int(gy.add(uint(spanOff))).mul(int(2));
              val.assign(
                reduceNode(
                  val,
                  reduceDepthBlock(tx0, minInt(tx0.add(int(fullSpan)), int(srcW)), ty, int(srcH)),
                  takeMin,
                ),
              );
            });
            If(oddW.and(oddH), () => {
              const tx = int(gx.add(uint(spanOff))).mul(int(2));
              const ty = int(gy.add(uint(spanOff))).mul(int(2));
              val.assign(reduceNode(val, reduceDepthBlock(tx, int(srcW), ty, int(srcH)), takeMin));
            });

            textureStore(outTarget, uvec2(dx, dy), vec4(val, 0.0, 0.0, 0.0));
          });
        });

        if (writeToTile) {
          workgroupBarrier();
          If(isThread, () => {
            wgElem<'float'>(tile, lIdx).assign(val);
          });
          workgroupBarrier();
        }
      };

      if (mipCount >= 2) {
        emitScalarDownStep(1, uM0, uM1, outM1, mipCount >= 3);
      }
      if (mipCount >= 3) {
        emitScalarDownStep(2, uM1, uM2, outM2, mipCount >= 4);
      }
      if (mipCount >= 4) {
        emitScalarDownStep(3, uM2, uM3, outM3, false);
      }
    });

    const node = (
      passFn() as unknown as { computeKernel: (ws: number[]) => ComputeNode }
    ).computeKernel([HIZ_WORKGROUP_DIM, HIZ_WORKGROUP_DIM, 1]);
    node.setName(`${label}_Pass0`);
    return node;
  }

  private buildScalarStagePass(
    res: PyramidChannelResources,
    inputScratchTex: StorageTexture,
    nextScratchOut: StorageTextureNode,
    baseMip: number,
    mipCount: number,
    takeMin: boolean,
    label: string,
  ): ComputeNode {
    const inputTexNode = textureLoad(inputScratchTex);
    const uBaseDim = this._uMipDims[baseMip] as unknown as Node<'uvec2'>;
    const uDim1 = this._uMipDims[Math.min(HIZ_MAX_MIPS - 1, baseMip + 1)] as unknown as Node<'uvec2'>;
    const uDim2 = this._uMipDims[Math.min(HIZ_MAX_MIPS - 1, baseMip + 2)] as unknown as Node<'uvec2'>;
    const uDim3 = this._uMipDims[Math.min(HIZ_MAX_MIPS - 1, baseMip + 3)] as unknown as Node<'uvec2'>;
    const identity = float(takeMin ? 1e30 : -1e30);

    const outBase = res.mipOutNodes[baseMip]!;
    const outStep1 = baseMip + 1 < mipCount ? res.mipOutNodes[baseMip + 1]! : null;
    const outStep2 = baseMip + 2 < mipCount ? res.mipOutNodes[baseMip + 2]! : null;
    const hasStep3 = baseMip + 3 < mipCount;
    const isFinalWithStep3 = mipCount === baseMip + 4;
    const outStep3 = hasStep3
      ? isFinalWithStep3
        ? res.mipOutNodes[baseMip + 3]!
        : nextScratchOut
      : null;

    const passFn = Fn(() => {
      const tile = workgroupArray('float', HIZ_WORKGROUP_TEXELS);
      const lx = localId.x.toConst();
      const ly = localId.y.toConst();
      const lIdx = ly.mul(uint(HIZ_WORKGROUP_DIM)).add(lx).toConst();

      const gx = workgroupId.x.mul(uint(HIZ_WORKGROUP_DIM)).add(lx).toConst();
      const gy = workgroupId.y.mul(uint(HIZ_WORKGROUP_DIM)).add(ly).toConst();

      const baseW = uBaseDim.x.toConst();
      const baseH = uBaseDim.y.toConst();
      const maxBaseX = int(baseW.sub(uint(1))).toConst();
      const maxBaseY = int(baseH.sub(uint(1))).toConst();

      const reduceScratchBlock = (
        xStart: Node<'int'>,
        xEnd: Node<'int'>,
        yStart: Node<'int'>,
        yEnd: Node<'int'>,
      ) => {
        const acc = identity.toVar();
        Loop(
          { start: yStart, end: yEnd, type: 'int', condition: '<' },
          { start: xStart, end: xEnd, type: 'int', condition: '<' },
          ({ i: yy, j: xx }) => {
            const cy = clampInt(yy, int(0), maxBaseY);
            const cx = clampInt(xx, int(0), maxBaseX);
            const d = textureLoad(inputTexNode, ivec2(cx, cy)).r;
            acc.assign(reduceNode(acc, d, takeMin));
          },
        );
        return acc;
      };

      const v0 = identity.toVar();
      If(gx.lessThan(baseW).and(gy.lessThan(baseH)), () => {
        const loaded = textureLoad(inputTexNode, ivec2(int(gx), int(gy))).r;
        v0.assign(loaded);
        textureStore(outBase, uvec2(gx, gy), vec4(v0, 0.0, 0.0, 0.0));
      });

      wgElem<'float'>(tile, lIdx).assign(v0);
      workgroupBarrier();

      const emitStageDownStep = (
        stepShift: number,
        prevDim: Node<'uvec2'>,
        currDim: Node<'uvec2'>,
        outTarget: StorageTextureNode,
        writeToTile: boolean,
      ) => {
        const stepMask = (1 << stepShift) - 1;
        const halfOff = stepShift === 1 ? 1 : 1 << (stepShift - 1);
        const spanOff = 1 << stepShift;
        const w = currDim.x.toConst();
        const h = currDim.y.toConst();
        const isThread = lx
          .bitAnd(uint(stepMask))
          .equal(uint(0))
          .and(ly.bitAnd(uint(stepMask)).equal(uint(0)));
        const val = identity.toVar();

        If(isThread, () => {
          const dx = gx.shiftRight(uint(stepShift)).toConst();
          const dy = gy.shiftRight(uint(stepShift)).toConst();
          If(dx.lessThan(w).and(dy.lessThan(h)), () => {
            const i00 = wgElem<'float'>(tile, lIdx);
            const i10 = wgElem<'float'>(tile, lIdx.add(uint(halfOff)));
            const i01 = wgElem<'float'>(tile, lIdx.add(uint(HIZ_WORKGROUP_DIM * halfOff)));
            const i11 = wgElem<'float'>(tile, lIdx.add(uint(HIZ_WORKGROUP_DIM * halfOff + halfOff)));
            val.assign(reduceNode(reduceNode(i00, i10, takeMin), reduceNode(i01, i11, takeMin), takeMin));

            const oddW = prevDim.x.bitAnd(uint(1)).notEqual(uint(0)).and(dx.equal(w.sub(uint(1))));
            const oddH = prevDim.y.bitAnd(uint(1)).notEqual(uint(0)).and(dy.equal(h.sub(uint(1))));

            If(oddW, () => {
              val.assign(
                reduceNode(
                  val,
                  reduceScratchBlock(
                    int(gx.add(uint(spanOff))),
                    int(baseW),
                    int(gy),
                    minInt(int(gy.add(uint(spanOff))), int(baseH)),
                  ),
                  takeMin,
                ),
              );
            });
            If(oddH, () => {
              val.assign(
                reduceNode(
                  val,
                  reduceScratchBlock(
                    int(gx),
                    minInt(int(gx.add(uint(spanOff))), int(baseW)),
                    int(gy.add(uint(spanOff))),
                    int(baseH),
                  ),
                  takeMin,
                ),
              );
            });
            If(oddW.and(oddH), () => {
              val.assign(
                reduceNode(
                  val,
                  reduceScratchBlock(
                    int(gx.add(uint(spanOff))),
                    int(baseW),
                    int(gy.add(uint(spanOff))),
                    int(baseH),
                  ),
                  takeMin,
                ),
              );
            });

            textureStore(outTarget, uvec2(dx, dy), vec4(val, 0.0, 0.0, 0.0));
          });
        });

        if (writeToTile) {
          workgroupBarrier();
          If(isThread, () => {
            wgElem<'float'>(tile, lIdx).assign(val);
          });
          workgroupBarrier();
        }
      };

      if (outStep1) {
        emitStageDownStep(1, uBaseDim, uDim1, outStep1, Boolean(outStep2));
      }
      if (outStep2) {
        emitStageDownStep(2, uDim1, uDim2, outStep2, Boolean(outStep3));
      }
      if (outStep3) {
        emitStageDownStep(3, uDim2, uDim3, outStep3, false);
      }
    });

    const node = (
      passFn() as unknown as { computeKernel: (ws: number[]) => ComputeNode }
    ).computeKernel([HIZ_WORKGROUP_DIM, HIZ_WORKGROUP_DIM, 1]);
    node.setName(label);
    return node;
  }

  private buildFusedDualComputePasses(
    farRes: PyramidChannelResources,
    nearRes: PyramidChannelResources,
    mipCount: number,
    reversedDepth: boolean,
    inputIsDepthTex: boolean,
  ): ComputeNode[] {
    const passes: ComputeNode[] = [];
    passes.push(
      this.buildDualVec2Pass0(
        farRes.mipOutNodes,
        nearRes.mipOutNodes,
        farRes.scratchAOutNode,
        nearRes.scratchAOutNode,
        null,
        mipCount,
        reversedDepth,
        inputIsDepthTex,
        'HiZDual_Pass0',
      ),
    );

    if (mipCount > 4) {
      let baseMip = 3;
      let passIdx = 1;
      while (baseMip < mipCount) {
        const useA = (passIdx & 1) === 1;
        const farIn = useA ? farRes.scratchA : farRes.scratchB;
        const nearIn = useA ? nearRes.scratchA : nearRes.scratchB;
        const farNextOut = useA ? farRes.scratchBOutNode : farRes.scratchAOutNode;
        const nearNextOut = useA ? nearRes.scratchBOutNode : nearRes.scratchAOutNode;
        passes.push(
          this.buildDualVec2StagePass(
            farRes.mipOutNodes,
            nearRes.mipOutNodes,
            farIn,
            nearIn,
            farNextOut,
            nearNextOut,
            null,
            baseMip,
            mipCount,
            reversedDepth,
            `HiZDual_Stage${passIdx}`,
          ),
        );
        if (baseMip + 4 >= mipCount) break;
        baseMip += 3;
        passIdx += 1;
      }
    }

    return passes;
  }

  private buildPackedDualComputePasses(
    packedTex: StorageTexture,
    scratchA: StorageTexture,
    scratchB: StorageTexture,
    mipCount: number,
    reversedDepth: boolean,
    inputIsDepthTex: boolean,
  ): ComputeNode[] {
    const mipOutNodes: StorageTextureNode[] = [];
    for (let m = 0; m < HIZ_MAX_MIPS; m++) {
      mipOutNodes.push(createWriteStorageMipNode(packedTex, m));
    }
    const scratchAOut = createWriteStorageMipNode(scratchA, 0);
    const scratchBOut = createWriteStorageMipNode(scratchB, 0);

    const passes: ComputeNode[] = [];
    passes.push(
      this.buildDualVec2Pass0(
        mipOutNodes,
        null,
        scratchAOut,
        null,
        scratchAOut,
        mipCount,
        reversedDepth,
        inputIsDepthTex,
        'HiZPacked_Pass0',
      ),
    );

    if (mipCount > 4) {
      let baseMip = 3;
      let passIdx = 1;
      while (baseMip < mipCount) {
        const useA = (passIdx & 1) === 1;
        const inTex = useA ? scratchA : scratchB;
        const nextOut = useA ? scratchBOut : scratchAOut;
        passes.push(
          this.buildDualVec2StagePass(
            mipOutNodes,
            null,
            inTex,
            null,
            nextOut,
            null,
            nextOut,
            baseMip,
            mipCount,
            reversedDepth,
            `HiZPacked_Stage${passIdx}`,
          ),
        );
        if (baseMip + 4 >= mipCount) break;
        baseMip += 3;
        passIdx += 1;
      }
    }
    return passes;
  }

  private buildDualVec2Pass0(
    farMips: readonly StorageTextureNode[],
    nearMips: readonly StorageTextureNode[] | null,
    farScratchOut: StorageTextureNode,
    nearScratchOut: StorageTextureNode | null,
    packedScratchOut: StorageTextureNode | null,
    mipCount: number,
    reversedDepth: boolean,
    inputIsDepthTex: boolean,
    label: string,
  ): ComputeNode {
    const uSrc = this.uSrcSize as unknown as Node<'uvec2'>;
    const uM0 = this._uMipDims[0] as unknown as Node<'uvec2'>;
    const uM1 = this._uMipDims[1] as unknown as Node<'uvec2'>;
    const uM2 = this._uMipDims[2] as unknown as Node<'uvec2'>;
    const uM3 = this._uMipDims[3] as unknown as Node<'uvec2'>;
    const farId = reversedDepth ? 1e30 : -1e30;
    const nearId = reversedDepth ? -1e30 : 1e30;

    const storePair = (
      mipIdx: number,
      coord: Node<'uvec2'>,
      val: Node<'vec2'>,
      useScratchInstead: boolean,
    ) => {
      if (nearMips === null) {
        const target = useScratchInstead ? packedScratchOut! : farMips[mipIdx]!;
        textureStore(target, coord, vec4(val.x, val.y, 0.0, 0.0));
      } else {
        const farTarget = useScratchInstead ? farScratchOut : farMips[mipIdx]!;
        const nearTarget = useScratchInstead ? nearScratchOut! : nearMips[mipIdx]!;
        textureStore(farTarget, coord, vec4(val.x, 0.0, 0.0, 0.0));
        textureStore(nearTarget, coord, vec4(val.y, 0.0, 0.0, 0.0));
      }
    };

    const passFn = Fn(() => {
      const tile = workgroupArray('vec2', HIZ_WORKGROUP_TEXELS);
      const lx = localId.x.toConst();
      const ly = localId.y.toConst();
      const lIdx = ly.mul(uint(HIZ_WORKGROUP_DIM)).add(lx).toConst();

      const gx = workgroupId.x.mul(uint(HIZ_WORKGROUP_DIM)).add(lx).toConst();
      const gy = workgroupId.y.mul(uint(HIZ_WORKGROUP_DIM)).add(ly).toConst();

      const srcW = uSrc.x.toConst();
      const srcH = uSrc.y.toConst();
      const m0W = uM0.x.toConst();
      const m0H = uM0.y.toConst();
      const maxSrcX = int(srcW.sub(uint(1))).toConst();
      const maxSrcY = int(srcH.sub(uint(1))).toConst();

      const reduceDepthBlock = (
        xStart: Node<'int'>,
        xEnd: Node<'int'>,
        yStart: Node<'int'>,
        yEnd: Node<'int'>,
      ) => {
        const acc = vec2(farId, nearId).toVar();
        Loop(
          { start: yStart, end: yEnd, type: 'int', condition: '<' },
          { start: xStart, end: xEnd, type: 'int', condition: '<' },
          ({ i: yy, j: xx }) => {
            const cy = clampInt(yy, int(0), maxSrcY);
            const cx = clampInt(xx, int(0), maxSrcX);
            const d = this.readRawDepthScalar(ivec2(cx, cy), inputIsDepthTex);
            acc.assign(reducePairNode(acc, vec2(d, d), reversedDepth));
          },
        );
        return acc;
      };

      const v0 = vec2(farId, nearId).toVar();
      If(gx.lessThan(m0W).and(gy.lessThan(m0H)), () => {
        const sx0 = int(gx.mul(uint(2))).toConst();
        const sy0 = int(gy.mul(uint(2))).toConst();
        const sx1 = minInt(sx0.add(int(1)), maxSrcX).toConst();
        const sy1 = minInt(sy0.add(int(1)), maxSrcY).toConst();

        const d00 = this.readRawDepthScalar(ivec2(sx0, sy0), inputIsDepthTex);
        const d10 = this.readRawDepthScalar(ivec2(sx1, sy0), inputIsDepthTex);
        const d01 = this.readRawDepthScalar(ivec2(sx0, sy1), inputIsDepthTex);
        const d11 = this.readRawDepthScalar(ivec2(sx1, sy1), inputIsDepthTex);

        v0.assign(
          reducePairNode(
            reducePairNode(vec2(d00, d00), vec2(d10, d10), reversedDepth),
            reducePairNode(vec2(d01, d01), vec2(d11, d11), reversedDepth),
            reversedDepth,
          ),
        );

        const srcOddX = srcW.bitAnd(uint(1)).notEqual(uint(0));
        const srcOddY = srcH.bitAnd(uint(1)).notEqual(uint(0));
        const atRight = srcOddX.and(gx.equal(m0W.sub(uint(1))));
        const atBottom = srcOddY.and(gy.equal(m0H.sub(uint(1))));
        const sx2 = minInt(sx0.add(int(2)), maxSrcX).toConst();
        const sy2 = minInt(sy0.add(int(2)), maxSrcY).toConst();

        If(atRight, () => {
          const a = this.readRawDepthScalar(ivec2(sx2, sy0), inputIsDepthTex);
          const b = this.readRawDepthScalar(ivec2(sx2, sy1), inputIsDepthTex);
          v0.assign(reducePairNode(v0, reducePairNode(vec2(a, a), vec2(b, b), reversedDepth), reversedDepth));
        });
        If(atBottom, () => {
          const a = this.readRawDepthScalar(ivec2(sx0, sy2), inputIsDepthTex);
          const b = this.readRawDepthScalar(ivec2(sx1, sy2), inputIsDepthTex);
          v0.assign(reducePairNode(v0, reducePairNode(vec2(a, a), vec2(b, b), reversedDepth), reversedDepth));
        });
        If(atRight.and(atBottom), () => {
          const a = this.readRawDepthScalar(ivec2(sx2, sy2), inputIsDepthTex);
          v0.assign(reducePairNode(v0, vec2(a, a), reversedDepth));
        });

        storePair(0, uvec2(gx, gy), v0, false);
      });

      wgElem<'vec2'>(tile, lIdx).assign(v0);
      workgroupBarrier();

      const emitDualDownStep = (
        mipIdx: number,
        stepShift: number,
        prevDim: Node<'uvec2'>,
        currDim: Node<'uvec2'>,
        useScratchInstead: boolean,
        writeToTile: boolean,
      ) => {
        const stepMask = (1 << stepShift) - 1;
        const halfOff = stepShift === 1 ? 1 : 1 << (stepShift - 1);
        const spanOff = 1 << stepShift;
        const fullSpan = spanOff * 2;
        const w = currDim.x.toConst();
        const h = currDim.y.toConst();
        const isThread = lx
          .bitAnd(uint(stepMask))
          .equal(uint(0))
          .and(ly.bitAnd(uint(stepMask)).equal(uint(0)));
        const val = vec2(farId, nearId).toVar();

        If(isThread, () => {
          const dx = gx.shiftRight(uint(stepShift)).toConst();
          const dy = gy.shiftRight(uint(stepShift)).toConst();
          If(dx.lessThan(w).and(dy.lessThan(h)), () => {
            val.assign(
              reducePairNode(
                reducePairNode(
                  wgElem<'vec2'>(tile, lIdx),
                  wgElem<'vec2'>(tile, lIdx.add(uint(halfOff))),
                  reversedDepth,
                ),
                reducePairNode(
                  wgElem<'vec2'>(tile, lIdx.add(uint(HIZ_WORKGROUP_DIM * halfOff))),
                  wgElem<'vec2'>(tile, lIdx.add(uint(HIZ_WORKGROUP_DIM * halfOff + halfOff))),
                  reversedDepth,
                ),
                reversedDepth,
              ),
            );
            const oddW = prevDim.x.bitAnd(uint(1)).notEqual(uint(0)).and(dx.equal(w.sub(uint(1))));
            const oddH = prevDim.y.bitAnd(uint(1)).notEqual(uint(0)).and(dy.equal(h.sub(uint(1))));
            If(oddW, () => {
              const tx = int(gx.add(uint(spanOff))).mul(int(2));
              const ty0 = int(gy.mul(uint(2)));
              val.assign(
                reducePairNode(
                  val,
                  reduceDepthBlock(tx, int(srcW), ty0, minInt(ty0.add(int(fullSpan)), int(srcH))),
                  reversedDepth,
                ),
              );
            });
            If(oddH, () => {
              const tx0 = int(gx.mul(uint(2)));
              const ty = int(gy.add(uint(spanOff))).mul(int(2));
              val.assign(
                reducePairNode(
                  val,
                  reduceDepthBlock(tx0, minInt(tx0.add(int(fullSpan)), int(srcW)), ty, int(srcH)),
                  reversedDepth,
                ),
              );
            });
            If(oddW.and(oddH), () => {
              const tx = int(gx.add(uint(spanOff))).mul(int(2));
              const ty = int(gy.add(uint(spanOff))).mul(int(2));
              val.assign(
                reducePairNode(
                  val,
                  reduceDepthBlock(tx, int(srcW), ty, int(srcH)),
                  reversedDepth,
                ),
              );
            });
            storePair(mipIdx, uvec2(dx, dy), val, useScratchInstead);
          });
        });

        if (writeToTile) {
          workgroupBarrier();
          If(isThread, () => {
            wgElem<'vec2'>(tile, lIdx).assign(val);
          });
          workgroupBarrier();
        }
      };

      if (mipCount >= 2) {
        emitDualDownStep(1, 1, uM0, uM1, false, mipCount >= 3);
      }
      if (mipCount >= 3) {
        emitDualDownStep(2, 2, uM1, uM2, false, mipCount >= 4);
      }
      if (mipCount >= 4) {
        emitDualDownStep(3, 3, uM2, uM3, mipCount !== 4, false);
      }
    });

    const node = (
      passFn() as unknown as { computeKernel: (ws: number[]) => ComputeNode }
    ).computeKernel([HIZ_WORKGROUP_DIM, HIZ_WORKGROUP_DIM, 1]);
    node.setName(label);
    return node;
  }

  private buildDualVec2StagePass(
    farMips: readonly StorageTextureNode[],
    nearMips: readonly StorageTextureNode[] | null,
    farScratchIn: StorageTexture,
    nearScratchIn: StorageTexture | null,
    farScratchOut: StorageTextureNode,
    nearScratchOut: StorageTextureNode | null,
    packedScratchOut: StorageTextureNode | null,
    baseMip: number,
    mipCount: number,
    reversedDepth: boolean,
    label: string,
  ): ComputeNode {
    const farInNode = textureLoad(farScratchIn);
    const nearInNode = nearScratchIn ? textureLoad(nearScratchIn) : null;

    const uBaseDim = this._uMipDims[baseMip] as unknown as Node<'uvec2'>;
    const uDim1 = this._uMipDims[Math.min(HIZ_MAX_MIPS - 1, baseMip + 1)] as unknown as Node<'uvec2'>;
    const uDim2 = this._uMipDims[Math.min(HIZ_MAX_MIPS - 1, baseMip + 2)] as unknown as Node<'uvec2'>;
    const uDim3 = this._uMipDims[Math.min(HIZ_MAX_MIPS - 1, baseMip + 3)] as unknown as Node<'uvec2'>;
    const farId = reversedDepth ? 1e30 : -1e30;
    const nearId = reversedDepth ? -1e30 : 1e30;

    const loadPair = (coord: Node<'ivec2'>): Node<'vec2'> => {
      if (nearInNode === null) {
        return textureLoad(farInNode, coord).xy;
      }
      return vec2(
        textureLoad(farInNode, coord).r,
        textureLoad(nearInNode, coord).r,
      );
    };

    const storePair = (
      mipIdx: number,
      coord: Node<'uvec2'>,
      val: Node<'vec2'>,
      useScratchInstead: boolean,
    ) => {
      if (nearMips === null) {
        const target = useScratchInstead ? packedScratchOut! : farMips[mipIdx]!;
        textureStore(target, coord, vec4(val.x, val.y, 0.0, 0.0));
      } else {
        const farTarget = useScratchInstead ? farScratchOut : farMips[mipIdx]!;
        const nearTarget = useScratchInstead ? nearScratchOut! : nearMips[mipIdx]!;
        textureStore(farTarget, coord, vec4(val.x, 0.0, 0.0, 0.0));
        textureStore(nearTarget, coord, vec4(val.y, 0.0, 0.0, 0.0));
      }
    };

    const has1 = baseMip + 1 < mipCount;
    const has2 = baseMip + 2 < mipCount;
    const has3 = baseMip + 3 < mipCount;
    const isFinalWithStep3 = mipCount === baseMip + 4;

    const passFn = Fn(() => {
      const tile = workgroupArray('vec2', HIZ_WORKGROUP_TEXELS);
      const lx = localId.x.toConst();
      const ly = localId.y.toConst();
      const lIdx = ly.mul(uint(HIZ_WORKGROUP_DIM)).add(lx).toConst();

      const gx = workgroupId.x.mul(uint(HIZ_WORKGROUP_DIM)).add(lx).toConst();
      const gy = workgroupId.y.mul(uint(HIZ_WORKGROUP_DIM)).add(ly).toConst();

      const baseW = uBaseDim.x.toConst();
      const baseH = uBaseDim.y.toConst();
      const maxBaseX = int(baseW.sub(uint(1))).toConst();
      const maxBaseY = int(baseH.sub(uint(1))).toConst();

      const reduceScratchBlock = (
        xStart: Node<'int'>,
        xEnd: Node<'int'>,
        yStart: Node<'int'>,
        yEnd: Node<'int'>,
      ) => {
        const acc = vec2(farId, nearId).toVar();
        Loop(
          { start: yStart, end: yEnd, type: 'int', condition: '<' },
          { start: xStart, end: xEnd, type: 'int', condition: '<' },
          ({ i: yy, j: xx }) => {
            const cy = clampInt(yy, int(0), maxBaseY);
            const cx = clampInt(xx, int(0), maxBaseX);
            acc.assign(reducePairNode(acc, loadPair(ivec2(cx, cy)), reversedDepth));
          },
        );
        return acc;
      };

      const v0 = vec2(farId, nearId).toVar();
      If(gx.lessThan(baseW).and(gy.lessThan(baseH)), () => {
        v0.assign(loadPair(ivec2(int(gx), int(gy))));
        storePair(baseMip, uvec2(gx, gy), v0, false);
      });

      wgElem<'vec2'>(tile, lIdx).assign(v0);
      workgroupBarrier();

      const emitDualStageDownStep = (
        mipIdx: number,
        stepShift: number,
        prevDim: Node<'uvec2'>,
        currDim: Node<'uvec2'>,
        useScratchInstead: boolean,
        writeToTile: boolean,
      ) => {
        const stepMask = (1 << stepShift) - 1;
        const halfOff = stepShift === 1 ? 1 : 1 << (stepShift - 1);
        const spanOff = 1 << stepShift;
        const w = currDim.x.toConst();
        const h = currDim.y.toConst();
        const isThread = lx
          .bitAnd(uint(stepMask))
          .equal(uint(0))
          .and(ly.bitAnd(uint(stepMask)).equal(uint(0)));
        const val = vec2(farId, nearId).toVar();

        If(isThread, () => {
          const dx = gx.shiftRight(uint(stepShift)).toConst();
          const dy = gy.shiftRight(uint(stepShift)).toConst();
          If(dx.lessThan(w).and(dy.lessThan(h)), () => {
            val.assign(
              reducePairNode(
                reducePairNode(
                  wgElem<'vec2'>(tile, lIdx),
                  wgElem<'vec2'>(tile, lIdx.add(uint(halfOff))),
                  reversedDepth,
                ),
                reducePairNode(
                  wgElem<'vec2'>(tile, lIdx.add(uint(HIZ_WORKGROUP_DIM * halfOff))),
                  wgElem<'vec2'>(tile, lIdx.add(uint(HIZ_WORKGROUP_DIM * halfOff + halfOff))),
                  reversedDepth,
                ),
                reversedDepth,
              ),
            );
            const oddW = prevDim.x.bitAnd(uint(1)).notEqual(uint(0)).and(dx.equal(w.sub(uint(1))));
            const oddH = prevDim.y.bitAnd(uint(1)).notEqual(uint(0)).and(dy.equal(h.sub(uint(1))));
            If(oddW, () => {
              val.assign(
                reducePairNode(
                  val,
                  reduceScratchBlock(
                    int(gx.add(uint(spanOff))),
                    int(baseW),
                    int(gy),
                    minInt(int(gy.add(uint(spanOff))), int(baseH)),
                  ),
                  reversedDepth,
                ),
              );
            });
            If(oddH, () => {
              val.assign(
                reducePairNode(
                  val,
                  reduceScratchBlock(
                    int(gx),
                    minInt(int(gx.add(uint(spanOff))), int(baseW)),
                    int(gy.add(uint(spanOff))),
                    int(baseH),
                  ),
                  reversedDepth,
                ),
              );
            });
            If(oddW.and(oddH), () => {
              val.assign(
                reducePairNode(
                  val,
                  reduceScratchBlock(
                    int(gx.add(uint(spanOff))),
                    int(baseW),
                    int(gy.add(uint(spanOff))),
                    int(baseH),
                  ),
                  reversedDepth,
                ),
              );
            });
            storePair(mipIdx, uvec2(dx, dy), val, useScratchInstead);
          });
        });

        if (writeToTile) {
          workgroupBarrier();
          If(isThread, () => {
            wgElem<'vec2'>(tile, lIdx).assign(val);
          });
          workgroupBarrier();
        }
      };

      if (has1) {
        emitDualStageDownStep(baseMip + 1, 1, uBaseDim, uDim1, false, has2);
      }
      if (has2) {
        emitDualStageDownStep(baseMip + 2, 2, uDim1, uDim2, false, has3);
      }
      if (has3) {
        emitDualStageDownStep(baseMip + 3, 3, uDim2, uDim3, !isFinalWithStep3, false);
      }
    });

    const node = (
      passFn() as unknown as { computeKernel: (ws: number[]) => ComputeNode }
    ).computeKernel([HIZ_WORKGROUP_DIM, HIZ_WORKGROUP_DIM, 1]);
    node.setName(label);
    return node;
  }
}

function hasWebGpuFeature(renderer: WebGPURenderer | null, feature: string): boolean {
  if (!renderer) return false;
  const rAny = renderer as unknown as {
    backend?: { isWebGPUBackend?: boolean };
    hasFeature?: (name: string) => boolean;
  };
  if (rAny.backend?.isWebGPUBackend !== true || typeof rAny.hasFeature !== 'function') {
    return false;
  }
  try {
    return rAny.hasFeature(feature);
  } catch {
    return false;
  }
}

function getMaxStorageTexturesPerShaderStage(renderer: WebGPURenderer | null): number {
  if (!renderer) return HIZ_CORE_MAX_STORAGE_TEXTURES;
  const backend = (
    renderer as unknown as {
      backend?: { device?: { limits?: { maxStorageTexturesPerShaderStage?: number } } };
    }
  ).backend;
  const limit = backend?.device?.limits?.maxStorageTexturesPerShaderStage;
  return typeof limit === 'number' && Number.isFinite(limit) && limit >= 4
    ? limit
    : HIZ_CORE_MAX_STORAGE_TEXTURES;
}
