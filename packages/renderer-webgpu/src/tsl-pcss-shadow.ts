import * as THREE from 'three';
import {
  Compatibility,
  type Node,
  type NodeBuilder,
  type NodeFrame,
  type UniformNode,
  type WebGPURenderer,
} from 'three/webgpu';
import {
  Fn,
  If,
  Loop,
  clamp,
  dot,
  float,
  fract,
  int,
  interleavedGradientNoise,
  ivec2,
  max,
  mix,
  positionView,
  reference,
  renderGroup,
  screenCoordinate,
  smoothstep,
  texture,
  textureLoad,
  uniform,
  vec2,
  vec4,
  viewZToOrthographicDepth,
  vogelDiskSample,
} from 'three/tsl';
import { CSMShadowNode, type CSMShadowNodeData } from 'three/addons/csm/CSMShadowNode.js';
import {
  PCSS_DEFAULT_LIGHT_SIZE,
  PCSS_DEFAULT_MAX_PENUMBRA_TEXELS,
} from './tsl-pass-defaults.js';
import type { QualityPreset } from './types.js';

export { PCSS_DEFAULT_LIGHT_SIZE, PCSS_DEFAULT_MAX_PENUMBRA_TEXELS };
export const PCSS_DEFAULT_SLOPE_BIAS = 0.0005 as const;
export const PCSS_DEFAULT_BLOCKER_SAMPLES = 8 as const;
export const PCSS_DEFAULT_PCF_SAMPLES = 12 as const;
export const PCSS_MIN_PENUMBRA_TEXELS = 0.75 as const;
export const PCSS_CASCADE0_EDGE_MIN_TEXELS = 1.25 as const;
export const PCSS_CASCADE0_FADE_START_RATIO = 0.78 as const;

const TWO_PI = Math.PI * 2;
const DECORRELATED_IGN_OFFSET_X = 13.0;
const DECORRELATED_IGN_OFFSET_Y = 29.0;

export interface EngineCsmPcssOptions {
  readonly enabled?: boolean;
  readonly lightSize?: number;
  readonly maxPenumbraTexels?: number;
  readonly blockerSamples?: number;
  readonly pcfSamples?: number;
  readonly slopeBias?: number;
  readonly quality?: QualityPreset;
  readonly cascade0FadeStartRatio?: number;
  readonly cascade0EdgeMinTexels?: number;
}

export interface EngineCsmShadowNodeData extends CSMShadowNodeData {
  readonly pcss?: EngineCsmPcssOptions;
}

export interface OrthoPcssCpuParams {
  readonly receiverDepth: number;
  readonly blockerDepths: readonly number[];
  readonly c0WorldSize: number;
  readonly c0DepthRange: number;
  readonly mapSize: number;
  readonly lightTan: number;
  readonly maxPenTexels: number;
  readonly slopeBias: number;
  readonly linearDepth: number;
  readonly c0EndLinear: number;
  readonly reversedDepthBuffer?: boolean;
  readonly pcssEnabled?: boolean;
  readonly fadeStartRatio?: number;
  readonly edgeMinTexels?: number;
}

export interface OrthoPcssCpuResult {
  readonly blockerCount: number;
  readonly avgBlockerDepth: number;
  readonly blockerBias: number;
  readonly deltaWorld: number;
  readonly maxPenTex: number;
  readonly penumbraTexels: number;
  readonly earlyOutLit: boolean;
}

export interface Cascade0PcssUniforms {
  readonly uPcssEnabled: UniformNode<'float'>;
  readonly uLightTan: UniformNode<'float'>;
  readonly uMaxPenTexels: UniformNode<'float'>;
  readonly uSlopeBias: UniformNode<'float'>;
  readonly uC0WorldSize: UniformNode<'float'>;
  readonly uC0DepthRange: UniformNode<'float'>;
  readonly uC0EndLinear: UniformNode<'float'>;
  readonly uShadowFar: UniformNode<'float'>;
}

export interface Cascade0PcssFilterOptions {
  readonly blockerSamples?: number;
  readonly pcfSamples?: number;
  readonly fadeStartRatio?: number;
  readonly edgeMinTexels?: number;
}

type ShadowFilterInputs = {
  readonly [key: string]: unknown;
  readonly depthTexture: THREE.Texture;
  readonly shadowCoord: Node<'vec3'>;
  readonly shadow: THREE.LightShadow;
  readonly depthLayer: number;
};

export type Cascade0ShadowFilterFn = NonNullable<THREE.LightShadow['filterNode']>;

type TextureWithArrayFlag = THREE.Texture & { isArrayTexture?: boolean };

interface InternalCsmShadowNode {
  _init(builder: { camera: THREE.Camera; renderer: WebGPURenderer }): void;
  updateBefore(frame: NodeFrame): boolean | undefined;
  dispose(): void;
}

function clampIvec2(v: Node<'ivec2'>, lo: Node<'ivec2'>, hi: Node<'ivec2'>): Node<'ivec2'> {
  return clamp(
    v as unknown as Node<'vec2'>,
    lo as unknown as Node<'vec2'>,
    hi as unknown as Node<'vec2'>,
  ) as unknown as Node<'ivec2'>;
}

function safeFinite(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function clampFinite(value: number | undefined, minVal: number, maxVal: number, fallback: number): number {
  const safe = safeFinite(value, fallback);
  return Math.max(minVal, Math.min(maxVal, safe));
}

function smoothstepCpu(edge0: number, edge1: number, x: number): number {
  const span = Math.max(edge1 - edge0, 1e-6);
  const t = Math.max(0, Math.min(1, (x - edge0) / span));
  return t * t * (3 - 2 * t);
}

/**
 * Pure CPU reference evaluation of Cascade-0 orthographic PCSS penumbra sizing (`F6`).
 * Mirrors the exact GPU math for blocker filtering, `reversedDepthBuffer` parity,
 * ortho-angular penumbra width (`deltaWorld * lightTan / c0WorldSize * mapSize`),
 * and smooth Cascade 0 -> 1 boundary tapering (`[0.78 * c0EndLinear .. c0EndLinear]`).
 */
export function evaluateOrthoPcssPenumbraCpu(params: OrthoPcssCpuParams): OrthoPcssCpuResult {
  const reversedDepth = params.reversedDepthBuffer ?? true;
  const pcssEnabled = params.pcssEnabled ?? true;
  const fadeStartRatio = clampFinite(
    params.fadeStartRatio,
    0.1,
    0.99,
    PCSS_CASCADE0_FADE_START_RATIO,
  );
  const edgeMinTexels = clampFinite(
    params.edgeMinTexels,
    PCSS_MIN_PENUMBRA_TEXELS,
    16.0,
    PCSS_CASCADE0_EDGE_MIN_TEXELS,
  );

  const c0EndLinear = Math.max(1e-4, safeFinite(params.c0EndLinear, 0.15));
  const linearDepth = Math.max(0, safeFinite(params.linearDepth, 0));
  const edgeStart = c0EndLinear * fadeStartRatio;
  const edgeEnd = Math.max(c0EndLinear, edgeStart + 1e-4);
  const edgeTaper = smoothstepCpu(edgeStart, edgeEnd, linearDepth);

  const baseMaxPen = Math.max(PCSS_MIN_PENUMBRA_TEXELS, safeFinite(params.maxPenTexels, 10));
  const maxPenTex = baseMaxPen + (edgeMinTexels - baseMaxPen) * edgeTaper;

  const slopeBias = Math.max(0, safeFinite(params.slopeBias, PCSS_DEFAULT_SLOPE_BIAS));
  const blockerBias = Math.max(0.0004, slopeBias * maxPenTex);

  if (!pcssEnabled) {
    return {
      blockerCount: 0,
      avgBlockerDepth: 0,
      blockerBias,
      deltaWorld: 0,
      maxPenTex,
      penumbraTexels: PCSS_MIN_PENUMBRA_TEXELS,
      earlyOutLit: false,
    };
  }

  const receiverDepth = safeFinite(params.receiverDepth, 0.5);
  let blockerSum = 0;
  let blockerCount = 0;

  for (let i = 0; i < params.blockerDepths.length; i++) {
    const d = params.blockerDepths[i]!;
    if (!Number.isFinite(d)) continue;
    const isBlocker = reversedDepth
      ? d > receiverDepth + blockerBias
      : d < receiverDepth - blockerBias;
    if (isBlocker) {
      blockerSum += d;
      blockerCount += 1;
    }
  }

  if (blockerCount <= 0) {
    return {
      blockerCount: 0,
      avgBlockerDepth: 0,
      blockerBias,
      deltaWorld: 0,
      maxPenTex,
      penumbraTexels: PCSS_MIN_PENUMBRA_TEXELS,
      earlyOutLit: true,
    };
  }

  const avgBlockerDepth = blockerSum / blockerCount;
  const deltaDepth = reversedDepth
    ? Math.max(0, avgBlockerDepth - receiverDepth)
    : Math.max(0, receiverDepth - avgBlockerDepth);
  const c0DepthRange = Math.max(1e-4, safeFinite(params.c0DepthRange, 100));
  const deltaWorld = deltaDepth * c0DepthRange;

  const lightTan = Math.max(0, safeFinite(params.lightTan, PCSS_DEFAULT_LIGHT_SIZE));
  const c0WorldSize = Math.max(1e-4, safeFinite(params.c0WorldSize, 10));
  const mapSize = Math.max(1, safeFinite(params.mapSize, 2048));

  const rawPenTex = ((deltaWorld * lightTan) / c0WorldSize) * mapSize;
  const penumbraTexels = Math.max(PCSS_MIN_PENUMBRA_TEXELS, Math.min(maxPenTex, rawPenTex));

  return {
    blockerCount,
    avgBlockerDepth,
    blockerBias,
    deltaWorld,
    maxPenTex,
    penumbraTexels,
    earlyOutLit: false,
  };
}

/**
 * Builds the Cascade-0 orthographic PCSS TSL shadow filter function.
 *
 * WebGPU/Firefox-safe invariants:
 * - Phase 1 blocker search uses integer `textureLoad(depthTexture, clamp(coord, 0, mapSize - 1))`.
 * - Phase 2 PCF filter runs inside a per-pixel `If` branch using `texture(depthTexture, uv).gather(0).compare(z)`
 *   (`textureGatherCompare`, NO `textureSampleCompare`) with exact WGSL bilinear dot weights
 *   (`WGSLNodeBuilder.js:1070`: `.x=(0,1), .y=(1,1), .z=(1,0), .w=(0,0)`), avoiding Firefox WGSL uniformity failures.
 * - Supports toggling `uPcssEnabled` at runtime without shader recompilation.
 */
export function createCascade0PcssFilter(
  csmNode: CSMShadowNode,
  uniforms: Cascade0PcssUniforms,
  options?: Cascade0PcssFilterOptions,
): Cascade0ShadowFilterFn {
  const blockerSamples = Math.max(
    4,
    Math.min(16, Math.round(options?.blockerSamples ?? PCSS_DEFAULT_BLOCKER_SAMPLES)),
  );
  const pcfSamples = Math.max(
    4,
    Math.min(24, Math.round(options?.pcfSamples ?? PCSS_DEFAULT_PCF_SAMPLES)),
  );
  const fadeStartRatio = clampFinite(
    options?.fadeStartRatio,
    0.1,
    0.99,
    PCSS_CASCADE0_FADE_START_RATIO,
  );
  const edgeMinTexels = clampFinite(
    options?.edgeMinTexels,
    PCSS_MIN_PENUMBRA_TEXELS,
    16.0,
    PCSS_CASCADE0_EDGE_MIN_TEXELS,
  );

  const cameraNear = reference('camera.near', 'float', csmNode).setGroup(renderGroup);

  const filterFn = Fn(
    (
      inputs: ShadowFilterInputs,
      builder: NodeBuilder,
    ) => {
      const { depthTexture, shadowCoord, shadow, depthLayer } = inputs;
      const isArrayTex = (depthTexture as TextureWithArrayFlag).isArrayTexture === true;
      const reversedDepth = builder.renderer.reversedDepthBuffer === true;
      const mapSize = reference('mapSize', 'vec2', shadow).setGroup(renderGroup);
      const invMapSize = vec2(1.0).div(max(mapSize, vec2(1.0))).toConst();
      const maxTexelCoord = ivec2(mapSize).sub(ivec2(1, 1)).toConst();
      const halfTexelUv = invMapSize.mul(0.5).toConst();
      const maxSampleUv = vec2(1.0).sub(halfTexelUv).toConst();

      // Smoothly taper max penumbra down to Cascade 1's PCF footprint across [0.78 * b0 .. b0]
      const linearDepth = viewZToOrthographicDepth(
        positionView.z,
        cameraNear,
        uniforms.uShadowFar,
      ).toConst();
      const edgeStart = uniforms.uC0EndLinear.mul(fadeStartRatio).toConst();
      const edgeEnd = max(uniforms.uC0EndLinear, edgeStart.add(1e-4)).toConst();
      const edgeTaper = smoothstep(edgeStart, edgeEnd, linearDepth).toConst();
      const maxPenTex = mix(uniforms.uMaxPenTexels, float(edgeMinTexels), edgeTaper).toConst();

      const receiverZ = shadowCoord.z.toConst();
      const centerTexel = ivec2(shadowCoord.xy.mul(mapSize)).toConst();
      const blockerBias = max(float(0.0004), uniforms.uSlopeBias.mul(maxPenTex)).toConst();

      const sampleGatherCompareBilinear = (uvPos: Node<'vec2'>) => {
        const sUv = clamp(uvPos, halfTexelUv, maxSampleUv).toConst();
        const f = fract(sUv.mul(mapSize).sub(0.5)).toConst();
        const oneMinusFx = float(1.0).sub(f.x);
        const oneMinusFy = float(1.0).sub(f.y);
        // WGSLNodeBuilder.js:1070 gather texel order: .x=(0,1), .y=(1,1), .z=(1,0), .w=(0,0)
        const weights = vec4(
          oneMinusFx.mul(f.y),
          f.x.mul(f.y),
          f.x.mul(oneMinusFy),
          oneMinusFx.mul(oneMinusFy),
        );
        let gatherNode = texture(depthTexture, sUv).gather(0);
        if (isArrayTex) {
          gatherNode = gatherNode.depth(int(depthLayer));
        }
        return dot(gatherNode.compare(receiverZ), weights);
      };

      const outShadow = float(1.0).toVar();
      const penumbraTexels = float(PCSS_MIN_PENUMBRA_TEXELS).toVar();
      const runFilter = uniforms.uPcssEnabled.lessThanEqual(0.5).toVar();

      const phi1 = interleavedGradientNoise(screenCoordinate.xy).mul(TWO_PI).toConst();
      const phi2 = interleavedGradientNoise(
        screenCoordinate.xy.add(vec2(DECORRELATED_IGN_OFFSET_X, DECORRELATED_IGN_OFFSET_Y)),
      )
        .mul(TWO_PI)
        .toConst();

      // Phase 1: Blocker search via textureLoad (skipped cleanly when uPcssEnabled <= 0.5)
      If(uniforms.uPcssEnabled.greaterThan(0.5), () => {
        const searchRadiusTexels = max(float(1.5), maxPenTex).toConst();
        const blockerSum = float(0.0).toVar();
        const blockerCnt = float(0.0).toVar();

        Loop(
          { start: int(0), end: int(blockerSamples), type: 'int', condition: '<' },
          ({ i }) => {
            const disk = vogelDiskSample(i, int(blockerSamples), phi1);
            const offsetTexels = ivec2(disk.mul(searchRadiusTexels));
            const clampedCoord = clampIvec2(centerTexel.add(offsetTexels), ivec2(0, 0), maxTexelCoord);

            let texelDepthNode = textureLoad(depthTexture, clampedCoord);
            if (isArrayTex) {
              texelDepthNode = texelDepthNode.depth(int(depthLayer));
            }
            const sampledDepth = (texelDepthNode as unknown as Node<'float'>).toConst();

            const isBlocker = reversedDepth
              ? sampledDepth.greaterThan(receiverZ.add(blockerBias))
              : sampledDepth.lessThan(receiverZ.sub(blockerBias));

            If(isBlocker, () => {
              blockerSum.addAssign(sampledDepth);
              blockerCnt.addAssign(1.0);
            });
          },
        );

        If(blockerCnt.greaterThan(0.5), () => {
          const avgBlockerDepth = blockerSum.div(blockerCnt).toConst();
          const deltaDepth = reversedDepth
            ? avgBlockerDepth.sub(receiverZ)
            : receiverZ.sub(avgBlockerDepth);
          const deltaWorld = max(deltaDepth, float(0.0)).mul(uniforms.uC0DepthRange).toConst();
          const rawPenTex = deltaWorld
            .mul(uniforms.uLightTan)
            .div(max(uniforms.uC0WorldSize, float(1e-4)))
            .mul(mapSize.x);
          penumbraTexels.assign(clamp(rawPenTex, float(PCSS_MIN_PENUMBRA_TEXELS), maxPenTex));
          runFilter.assign(true);
        }).Else(() => {
          // Preserve sub-Vogel thin shadows on early-out while skipping the 12-tap filter loop
          outShadow.assign(sampleGatherCompareBilinear(shadowCoord.xy));
        });
      });

      // Phase 2: 12-tap decorrelated Vogel + IGN filter using textureGatherCompare
      If(runFilter, () => {
        const filterRadiusUv = invMapSize.mul(penumbraTexels).toConst();
        const pcfSum = float(0.0).toVar();

        Loop(
          { start: int(0), end: int(pcfSamples), type: 'int', condition: '<' },
          ({ i }) => {
            const disk = vogelDiskSample(i, int(pcfSamples), phi2);
            const tapUv = shadowCoord.xy.add(disk.mul(filterRadiusUv));
            pcfSum.addAssign(sampleGatherCompareBilinear(tapUv));
          },
        );

        outShadow.assign(pcfSum.div(float(pcfSamples)));
      });

      return outShadow;
    },
  );

  return filterFn as unknown as Cascade0ShadowFilterFn;
}

/**
 * CSM shadow node extending `THREE.CSMShadowNode` with Cascade-0-only ortho PCSS (`F6`).
 *
 * - Attaches `filterNode` **exclusively** to `this.lights[0].shadow` (`lights[1..N-1].shadow.filterNode`
 *   remains `null` for standard hardware PCF).
 * - Automatically stays on default PCF on WebGL2, `mobile-balanced`, or when
 *   `!renderer.hasCompatibility(Compatibility.TEXTURE_COMPARE)`.
 * - Syncs `renderGroup` uniforms (`uC0WorldSize`, `uC0DepthRange`, `uC0EndLinear`, `uShadowFar`)
 *   inside `updateFrustums()` and `updateBefore()`.
 */
export class EngineCsmShadowNode extends CSMShadowNode {
  public readonly uPcssEnabled: UniformNode<'float'>;
  public readonly uLightTan: UniformNode<'float'>;
  public readonly uMaxPenTexels: UniformNode<'float'>;
  public readonly uSlopeBias: UniformNode<'float'>;
  public readonly uC0WorldSize: UniformNode<'float'>;
  public readonly uC0DepthRange: UniformNode<'float'>;
  public readonly uC0EndLinear: UniformNode<'float'>;
  public readonly uShadowFar: UniformNode<'float'>;

  private readonly _quality: QualityPreset;
  private readonly _blockerSamples: number;
  private readonly _pcfSamples: number;
  private readonly _cascade0FadeStartRatio: number;
  private readonly _cascade0EdgeMinTexels: number;
  private _pcssDesired: boolean;
  private _pcssSupported = false;
  private _pcssAttached = false;
  private _cascade0Filter: Cascade0ShadowFilterFn | null = null;

  constructor(
    light: THREE.Light,
    data?: EngineCsmShadowNodeData,
    pcssOptions?: EngineCsmPcssOptions,
  ) {
    super(light, data);

    const opts = pcssOptions ?? data?.pcss;
    this._quality = opts?.quality ?? 'high-60hz';
    this._pcssDesired = opts?.enabled ?? this._quality !== 'mobile-balanced';
    this._blockerSamples = Math.max(
      4,
      Math.min(16, Math.round(opts?.blockerSamples ?? PCSS_DEFAULT_BLOCKER_SAMPLES)),
    );
    this._pcfSamples = Math.max(
      4,
      Math.min(24, Math.round(opts?.pcfSamples ?? PCSS_DEFAULT_PCF_SAMPLES)),
    );
    this._cascade0FadeStartRatio = clampFinite(
      opts?.cascade0FadeStartRatio,
      0.1,
      0.99,
      PCSS_CASCADE0_FADE_START_RATIO,
    );
    this._cascade0EdgeMinTexels = clampFinite(
      opts?.cascade0EdgeMinTexels,
      PCSS_MIN_PENUMBRA_TEXELS,
      16.0,
      PCSS_CASCADE0_EDGE_MIN_TEXELS,
    );

    const initialLightTan = clampFinite(opts?.lightSize, 0.0, 0.25, PCSS_DEFAULT_LIGHT_SIZE);
    const initialMaxPen = clampFinite(
      opts?.maxPenumbraTexels,
      PCSS_MIN_PENUMBRA_TEXELS,
      32.0,
      PCSS_DEFAULT_MAX_PENUMBRA_TEXELS,
    );
    const initialSlopeBias = clampFinite(opts?.slopeBias, 0.0, 0.05, PCSS_DEFAULT_SLOPE_BIAS);

    this.uPcssEnabled = uniform(this._pcssDesired ? 1.0 : 0.0)
      .setGroup(renderGroup)
      .setName('uPcssEnabled');
    this.uLightTan = uniform(initialLightTan).setGroup(renderGroup).setName('uLightTan');
    this.uMaxPenTexels = uniform(initialMaxPen).setGroup(renderGroup).setName('uMaxPenTexels');
    this.uSlopeBias = uniform(initialSlopeBias).setGroup(renderGroup).setName('uSlopeBias');
    this.uC0WorldSize = uniform(30.0).setGroup(renderGroup).setName('uC0WorldSize');
    this.uC0DepthRange = uniform(700.0).setGroup(renderGroup).setName('uC0DepthRange');
    this.uC0EndLinear = uniform(0.15).setGroup(renderGroup).setName('uC0EndLinear');
    this.uShadowFar = uniform(Math.max(1.0, this.maxFar)).setGroup(renderGroup).setName('uShadowFar');
  }

  public get isPcssSupported(): boolean {
    return this._pcssSupported;
  }

  public get isPcssAttached(): boolean {
    return this._pcssAttached;
  }

  public get isPcssEnabled(): boolean {
    return this._pcssDesired && this._pcssSupported && this._pcssAttached;
  }

  public setPcssEnabled(enabled: boolean): void {
    this._pcssDesired = Boolean(enabled);
    this.uPcssEnabled.value = this._pcssDesired && this._pcssSupported ? 1.0 : 0.0;
  }

  public setLightSize(lightSize: number): void {
    this.uLightTan.value = clampFinite(lightSize, 0.0, 0.25, this.uLightTan.value);
  }

  public setMaxPenumbraTexels(maxTexels: number): void {
    this.uMaxPenTexels.value = clampFinite(
      maxTexels,
      PCSS_MIN_PENUMBRA_TEXELS,
      32.0,
      this.uMaxPenTexels.value,
    );
  }

  public setSlopeBias(slopeBias: number): void {
    this.uSlopeBias.value = clampFinite(slopeBias, 0.0, 0.05, this.uSlopeBias.value);
  }

  public _init(builder: { camera: THREE.Camera; renderer: WebGPURenderer }): void {
    (CSMShadowNode.prototype as unknown as InternalCsmShadowNode)._init.call(this, builder);

    const renderer = builder?.renderer as
      | (WebGPURenderer & {
          backend?: { isWebGPUBackend?: boolean };
          hasCompatibility?: (compat: number) => boolean;
        })
      | undefined;

    const isWebGPU = renderer?.backend?.isWebGPUBackend === true;
    let hasTextureCompare = false;
    if (renderer && typeof renderer.hasCompatibility === 'function') {
      try {
        hasTextureCompare = renderer.hasCompatibility(Compatibility.TEXTURE_COMPARE);
      } catch {
        hasTextureCompare = false;
      }
    }

    const canAttach =
      isWebGPU &&
      this._quality !== 'mobile-balanced' &&
      hasTextureCompare &&
      this.lights.length > 0 &&
      Boolean(this.lights[0]?.shadow);

    this._pcssSupported = canAttach;
    this.uPcssEnabled.value = this._pcssDesired && this._pcssSupported ? 1.0 : 0.0;

    for (let i = 0; i < this.lights.length; i++) {
      const lShadow = this.lights[i]?.shadow as THREE.DirectionalLightShadow | undefined;
      if (!lShadow) continue;
      if (i === 0 && canAttach) {
        this._cascade0Filter ??= createCascade0PcssFilter(
          this,
          {
            uPcssEnabled: this.uPcssEnabled,
            uLightTan: this.uLightTan,
            uMaxPenTexels: this.uMaxPenTexels,
            uSlopeBias: this.uSlopeBias,
            uC0WorldSize: this.uC0WorldSize,
            uC0DepthRange: this.uC0DepthRange,
            uC0EndLinear: this.uC0EndLinear,
            uShadowFar: this.uShadowFar,
          },
          {
            blockerSamples: this._blockerSamples,
            pcfSamples: this._pcfSamples,
            fadeStartRatio: this._cascade0FadeStartRatio,
            edgeMinTexels: this._cascade0EdgeMinTexels,
          },
        );
        lShadow.filterNode = this._cascade0Filter;
        this._pcssAttached = true;
      } else {
        lShadow.filterNode = null;
      }
    }

    if (!canAttach) {
      this._pcssAttached = false;
    }

    this.syncCascade0Uniforms();
  }

  public override updateFrustums(): void {
    super.updateFrustums();
    this.syncCascade0Uniforms();
  }

  public override updateBefore(frame: NodeFrame): boolean | undefined {
    (CSMShadowNode.prototype as unknown as InternalCsmShadowNode).updateBefore.call(this, frame);
    this.syncCascade0Uniforms();
    return undefined;
  }

  public syncCascade0Uniforms(): void {
    const cam = this.camera as (THREE.Camera & { far?: number }) | null;
    const shadowCam = this.lights[0]?.shadow?.camera;

    if (shadowCam) {
      const worldSize = shadowCam.right - shadowCam.left;
      const depthRange = shadowCam.far - shadowCam.near;
      if (Number.isFinite(worldSize) && worldSize > 1e-4) {
        this.uC0WorldSize.value = worldSize;
      }
      if (Number.isFinite(depthRange) && depthRange > 1e-4) {
        this.uC0DepthRange.value = depthRange;
      }
    }

    const c0End = this.breaks[0];
    if (typeof c0End === 'number' && Number.isFinite(c0End) && c0End > 1e-4) {
      this.uC0EndLinear.value = c0End;
    }

    if (cam && typeof cam.far === 'number' && Number.isFinite(cam.far)) {
      this.uShadowFar.value = Math.max(1e-4, Math.min(this.maxFar, cam.far));
    }
  }

  public override dispose(): void {
    for (let i = 0; i < this.lights.length; i++) {
      const lShadow = this.lights[i]?.shadow as
        | (THREE.DirectionalLightShadow & { filterNode?: unknown })
        | undefined;
      if (lShadow && 'filterNode' in lShadow) {
        lShadow.filterNode = null;
      }
    }
    this._cascade0Filter = null;
    this._pcssAttached = false;
    (CSMShadowNode.prototype as unknown as InternalCsmShadowNode).dispose.call(this);
  }
}

export function createEngineCsmShadowNode(
  light: THREE.Light,
  data?: EngineCsmShadowNodeData,
  pcssOptions?: EngineCsmPcssOptions,
): EngineCsmShadowNode {
  return new EngineCsmShadowNode(light, data, pcssOptions);
}
