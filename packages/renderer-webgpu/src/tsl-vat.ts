import * as THREE from 'three';
import { type Node } from 'three/webgpu';
import {
  Fn,
  If,
  abs,
  bitAnd,
  float,
  floor,
  int,
  ivec2,
  min,
  mix,
  mod,
  normalize,
  select,
  shiftRight,
  sign,
  textureLoad,
  uniformArray,
  vec3,
  vertexIndex,
} from 'three/tsl';
import { VAT_DEFAULT_TEX_WIDTH, type VatAssetTextures } from './vat-asset.js';

export interface VatMaterialBinding {
  readonly posTex: THREE.DataTexture;
  readonly nrmTex?: THREE.DataTexture | null;
  readonly clipTable: readonly THREE.Vector4[];
  readonly texWidth?: number;
  readonly posScale?: number;
  readonly enableCrossfade?: boolean;
  readonly clipTableHash?: number;
}

export interface VatBindingOptions {
  readonly enableCrossfade?: boolean;
}

export interface VatSampleOptions {
  /** Set `false` to skip `nrmTex` decoding & fetches (`0` normal reads for `t-1` velocity pass). Default `true`. */
  readonly includeNormal?: boolean;
  /** Optional pre-built `clipTable` UBO array shared with another VAT sample pass (`0` duplicate UBOs). */
  readonly clipTableNode?: ReturnType<typeof uniformArray<'vec4'>> | null;
}

export interface VatSampleNodes {
  readonly positionDeltaNode: Node<'vec3'>;
  readonly normalNode: Node<'vec3'> | null;
  readonly clipTableNode: ReturnType<typeof uniformArray<'vec4'>>;
  readonly meta: {
    readonly texWidth: number;
    readonly posScale: number;
    readonly hasNormalMap: boolean;
    readonly castShadowSkipsNormalFetch: true;
  };
}

export function createVatBindingFromAsset(
  asset: VatAssetTextures,
  options?: VatBindingOptions,
): VatMaterialBinding {
  return {
    posTex: asset.posTex,
    nrmTex: asset.nrmTex,
    clipTable: asset.clipTable,
    texWidth: asset.metadata.texWidth,
    posScale: asset.metadata.posScale,
    enableCrossfade: options?.enableCrossfade,
    clipTableHash: asset.clipTableHash,
  };
}

/**
 * Verifies the empirical S1 TSL VAT invariant:
 * `vertexIndex` maps cleanly `0..V-1` ONLY on indexed `BufferGeometry`.
 */
export function validateIndexedVatGeometry(
  geometry: THREE.BufferGeometry,
  expectedVertexCount?: number,
): void {
  if (!geometry.index) {
    throw new Error(
      'VAT geometry must be indexed (geometry.index !== null) so TSL vertexIndex maps 0..V-1 consistently across WebGPU and WebGL2',
    );
  }
  const posAttr = geometry.getAttribute('position');
  if (!posAttr) {
    throw new Error('VAT geometry is missing position attribute');
  }
  if (expectedVertexCount !== undefined && posAttr.count !== expectedVertexCount) {
    throw new RangeError(
      `VAT geometry vertex count (${posAttr.count}) does not match gerry.vat/1 metadata (${expectedVertexCount})`,
    );
  }
}

/**
 * Octahedral `[0, 1]` UNORM8 (`RG` channels) -> unit `vec3` normal in TSL.
 */
export function decodeOctNormalUNorm8TSL(octUvNode: Node<'vec2'>): Node<'vec3'> {
  return Fn(() => {
    const x = octUvNode.x.mul(2.0).sub(1.0).toVar();
    const y = octUvNode.y.mul(2.0).sub(1.0).toVar();
    const z = float(1.0).sub(abs(x)).sub(abs(y));
    const isNeg = z.lessThan(0.0);
    const sx = select(x.greaterThanEqual(0.0), float(1.0), float(-1.0));
    const sy = select(y.greaterThanEqual(0.0), float(1.0), float(-1.0));
    const wrapX = x.sub(sx.mul(z.negate()));
    const wrapY = y.sub(sy.mul(z.negate()));
    const nx = select(isNeg, wrapX, x);
    const ny = select(isNeg, wrapY, y);
    void sign;
    return normalize(vec3(nx, ny, z));
  })() as unknown as Node<'vec3'>;
}

/**
 * Builds GPU TSL nodes for VAT vertex displacement and (optional) beauty-pass normal decoding.
 *
 * Strictly separates `positionDeltaNode` (reads ONLY `posTex`) from `normalNode` (reads `nrmTex`)
 * so `material.castShadowPositionNode` never incurs octahedral normal texture fetches in shadow passes.
 * Uses 2-argument `textureLoad(tex, ivec2)` verified in the S1 TSL spike for WebGPU + WebGL2 parity.
 */
export function createVatSampleNodes(
  binding: VatMaterialBinding,
  clipPhaseNode: Node<'float'>,
  clipBlendNode?: Node<'float'> | null,
  options?: VatSampleOptions,
): VatSampleNodes {
  const texWidth = binding.texWidth ?? VAT_DEFAULT_TEX_WIDTH;
  const posScale = binding.posScale ?? 1.0;
  const isPow2 = texWidth > 0 && (texWidth & (texWidth - 1)) === 0;
  const widthMask = texWidth - 1;
  const widthShift = isPow2 ? Math.round(Math.log2(texWidth)) : 0;

  const clipTableNode =
    options?.clipTableNode ??
    uniformArray<'vec4'>(binding.clipTable as THREE.Vector4[], 'vec4');

  const texelUvForFrame = (
    frameIdx: Node<'int'>,
    firstFrame: Node<'int'>,
    verts: Node<'int'>,
  ): Node<'ivec2'> => {
    const texelIdx = frameIdx.add(firstFrame).mul(verts).add(int(vertexIndex)) as unknown as Node<'int'>;
    if (isPow2) {
      const tx = bitAnd(texelIdx, int(widthMask));
      const ty = shiftRight(texelIdx, int(widthShift));
      return ivec2(tx, ty) as unknown as Node<'ivec2'>;
    }
    const tx = mod(texelIdx, int(texWidth));
    const ty = texelIdx.div(int(texWidth));
    return ivec2(tx, ty) as unknown as Node<'ivec2'>;
  };

  const resolveFrameSample = (clipPhaseExpr: Node<'float'>) => {
    const clipId = int(floor(clipPhaseExpr)) as unknown as Node<'int'>;
    const phase = clipPhaseExpr.sub(float(clipId)) as unknown as Node<'float'>;
    const clipInfo = clipTableNode.element(clipId) as unknown as Node<'vec4'>;
    const firstFrame = int(clipInfo.x) as unknown as Node<'int'>;
    const frameCount = int(clipInfo.y) as unknown as Node<'int'>;
    const loopFlag = int(clipInfo.z) as unknown as Node<'int'>;
    const verts = int(clipInfo.w) as unknown as Node<'int'>;

    const frameFloat = phase.mul(float(frameCount));
    const f0Raw = int(floor(frameFloat)) as unknown as Node<'int'>;
    const f0 = mod(f0Raw, frameCount) as unknown as Node<'int'>;
    const frac = frameFloat.sub(float(f0Raw));
    const f1Loop = mod(f0.add(int(1)), frameCount);
    const f1Clamp = (
      min as unknown as (a: Node<'int'>, b: Node<'int'>) => Node<'int'>
    )(f0.add(int(1)), frameCount.sub(int(1)));
    const f1 = select(loopFlag.greaterThan(int(0)), f1Loop, f1Clamp) as unknown as Node<'int'>;

    const uv0 = texelUvForFrame(f0, firstFrame, verts);
    const uv1 = texelUvForFrame(f1, firstFrame, verts);
    return { phase, uv0, uv1, frac };
  };

  const resolvePhaseSyncClipBUv = (
    clipBlendExpr: Node<'float'>,
    phaseA: Node<'float'>,
  ): { blend: Node<'float'>; uvB: Node<'ivec2'> } => {
    const clipB = int(floor(clipBlendExpr)) as unknown as Node<'int'>;
    const blend = clipBlendExpr.sub(float(clipB)) as unknown as Node<'float'>;
    const clipBInfo = clipTableNode.element(clipB) as unknown as Node<'vec4'>;
    const firstFrameB = int(clipBInfo.x) as unknown as Node<'int'>;
    const frameCountB = int(clipBInfo.y) as unknown as Node<'int'>;
    const vertsB = int(clipBInfo.w) as unknown as Node<'int'>;
    const fB = mod(
      int(floor(phaseA.mul(float(frameCountB)))) as unknown as Node<'int'>,
      frameCountB,
    ) as unknown as Node<'int'>;
    return {
      blend,
      uvB: texelUvForFrame(fB, firstFrameB, vertsB),
    };
  };

  const positionDeltaNode = Fn(() => {
    const { phase, uv0, uv1, frac } = resolveFrameSample(clipPhaseNode);
    // 2-argument textureLoad verified across WebGPU & WebGL2 without implicit mip errors
    const d0 = textureLoad(binding.posTex, uv0).xyz;
    const d1 = textureLoad(binding.posTex, uv1).xyz;
    const rawDeltaA = mix(d0, d1, frac) as unknown as Node<'vec3'>;
    const deltaA = (
      posScale === 1.0 ? rawDeltaA : rawDeltaA.mul(float(posScale))
    ) as unknown as Node<'vec3'>;

    if (binding.enableCrossfade && clipBlendNode) {
      const outDelta = deltaA.toVar();
      const { blend, uvB } = resolvePhaseSyncClipBUv(clipBlendNode, phase);
      If(blend.greaterThan(0.001), () => {
        const rawDeltaB = textureLoad(binding.posTex, uvB).xyz;
        const scaledB = (
          posScale === 1.0 ? rawDeltaB : rawDeltaB.mul(float(posScale))
        ) as unknown as Node<'vec3'>;
        outDelta.assign(mix(deltaA, scaledB, blend));
      });
      return outDelta;
    }
    return deltaA;
  })() as unknown as Node<'vec3'>;

  const includeNormal = options?.includeNormal !== false;
  const nrmTex = includeNormal ? (binding.nrmTex ?? null) : null;
  const normalNode = nrmTex
    ? (Fn(() => {
        const { phase, uv0, uv1, frac } = resolveFrameSample(clipPhaseNode);
        const oct0 = textureLoad(nrmTex, uv0).xy as unknown as Node<'vec2'>;
        const oct1 = textureLoad(nrmTex, uv1).xy as unknown as Node<'vec2'>;
        const n0 = decodeOctNormalUNorm8TSL(oct0);
        const n1 = decodeOctNormalUNorm8TSL(oct1);
        const nA = normalize(mix(n0, n1, frac));

        if (binding.enableCrossfade && clipBlendNode) {
          const outNormal = nA.toVar();
          const { blend, uvB } = resolvePhaseSyncClipBUv(clipBlendNode, phase);
          If(blend.greaterThan(0.001), () => {
            const octB = textureLoad(nrmTex, uvB).xy as unknown as Node<'vec2'>;
            const nB = decodeOctNormalUNorm8TSL(octB);
            outNormal.assign(normalize(mix(nA, nB, blend)));
          });
          return outNormal;
        }
        return nA;
      })() as unknown as Node<'vec3'>)
    : null;

  return {
    positionDeltaNode,
    normalNode,
    clipTableNode,
    meta: {
      texWidth,
      posScale,
      hasNormalMap: nrmTex !== null,
      castShadowSkipsNormalFetch: true,
    },
  };
}

/**
 * Lightweight `posTex`-only VAT displacement helper (`0` `nrmTex` fetches) for `t-1` motion-vector
 * reconstruction (`positionPrevious`) or position-only shadow passes.
 */
export function createVatPositionDeltaNode(
  binding: VatMaterialBinding,
  clipPhaseNode: Node<'float'>,
  clipBlendNode?: Node<'float'> | null,
  sharedClipTableNode?: ReturnType<typeof uniformArray<'vec4'>> | null,
): Node<'vec3'> {
  return createVatSampleNodes(binding, clipPhaseNode, clipBlendNode, {
    includeNormal: false,
    clipTableNode: sharedClipTableNode,
  }).positionDeltaNode;
}
