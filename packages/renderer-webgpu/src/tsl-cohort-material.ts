import * as THREE from 'three';
import {
  IndirectStorageBufferAttribute,
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  StorageBufferAttribute,
  StorageTexture,
  type ComputeNode,
  type Node,
  type NodeBuilder,
  type StorageBufferNode,
  type UniformNode,
  type WebGPURenderer,
} from 'three/webgpu';
import {
  Fn,
  If,
  Loop,
  abs,
  atomicAdd,
  atomicStore,
  bool,
  ceil,
  clamp,
  cross,
  dot,
  float,
  floatBitsToUint,
  floor,
  globalId,
  instanceIndex,
  int,
  ivec2,
  length,
  log2,
  materialColor,
  materialRoughness,
  max,
  min,
  normalLocal,
  normalMap,
  positionGeometry,
  positionLocal,
  positionPrevious,
  storage,
  sqrt,
  tangentLocal,
  texture,
  textureLoad,
  uint,
  uintBitsToFloat,
  uniform,
  uniformArray,
  uv,
  uvec4,
  varying,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import {
  AI_MAX_AGENTS,
  RENDER_ANIM_MAX_INSTANCES,
  RENDER_ANIM_RECORD_FLOATS,
  RENDER_ENTITY_META_EPOCH_SHIFT,
  RENDER_ENTITY_META_INDEX_MASK,
  RENDER_ENTITY_META_MAX_ENTRIES,
  RENDER_INSTANCE_FLOATS,
  RENDER_MAX_INSTANCES,
  RENDER_WEBGL2_TEX_HEIGHT,
  RENDER_WEBGL2_TEX_WIDTH,
} from '@gerry-engine/abi';
import type { IndirectCullStats, PbrMaterialSpec, QualityPreset } from './types.js';
import { createVatPositionDeltaNode, createVatSampleNodes } from './tsl-vat.js';
import type { SharedHiZPyramidView } from './tsl-hiz-pyramid.js';
import {
  PROCEDURAL_MATERIAL_PRESETS,
  acquireProceduralMaterialPreset,
} from './procedural-pbr-assets.js';
import {
  applyAnimVariationAndFxToMaterial,
  applyGeometricSpecularAA,
  applySurfaceDetailLayersToMaterial,
  applyWetDiffuseRoughnessNode,
  applyWorldMacroBreakup,
  createDissolveKeepMaskNode,
  isDesktopWebGpuHexAllowed,
  resolveEffectiveDiffuseRoughness,
  sampleHexTiledPbrTriplet,
} from './tsl-surface-quality.js';
import type { ClusteredLightingSystem } from './clustered-lighting.js';
import type { IgnLodCrossFadeOptions } from './tsl-lod-fade.js';
import { applyIgnLodCrossFadeNode } from './tsl-lod-fade.js';
import type { Sh9ProbeVolumeSet } from './tsl-sh9-probes.js';

export const INDIRECT_DRAW_WORDS_PER_SLOT = 5 as const;
export const INDIRECT_DEFAULT_MAX_SLOTS = 256 as const;
export const HIZ_DEFAULT_MIN_INSTANCES = 128 as const;

export const COHORT_ENTITY_HISTORY_MAX_ENTITIES = AI_MAX_AGENTS; // 51,200
export const COHORT_ENTITY_HISTORY_STRIDE_WORDS = 12 as const; // 3 * uvec4 = 48 B
export const COHORT_ENTITY_HISTORY_STRIDE_BYTES = 48 as const;
export const COHORT_ENTITY_HISTORY_BYTES =
  COHORT_ENTITY_HISTORY_MAX_ENTITIES * COHORT_ENTITY_HISTORY_STRIDE_BYTES; // 2,457,600 B (2.34 MiB)
export const COHORT_ENTITY_META_MAX_ENTRIES = RENDER_ENTITY_META_MAX_ENTRIES; // 65,536
export const COHORT_ENTITY_META_BYTES = COHORT_ENTITY_META_MAX_ENTRIES * 4; // 262,144 B (256 KiB)
export const COHORT_HISTORY_VALID_BIT = 0x80000000 as const;

export type CohortMaterialSpec = PbrMaterialSpec & {
  readonly visualProofMode?: boolean;
  readonly sh9Probes?: Sh9ProbeVolumeSet | null;
  readonly lodCrossFade?: IgnLodCrossFadeOptions | null;
  readonly entityHistory?: CohortEntityHistorySystem | null;
};

export interface CohortIndirectBinding {
  readonly visibleIndicesReadNode: StorageBufferNode<'uint'>;
}

export interface DualTierStorageResources {
  readonly isWebGPU: boolean;
  readonly ssboAttr: StorageBufferAttribute | null;
  readonly ssboNode: StorageBufferNode<'vec4'> | null;
  readonly webglDataTex: THREE.DataTexture | null;
  dispose(): void;
}

export interface DualTierAnimStorageResources {
  readonly isWebGPU: boolean;
  readonly ssboAttr: StorageBufferAttribute | null;
  readonly ssboNode: StorageBufferNode<'vec4'> | null;
  readonly webglDataTex: THREE.DataTexture | null;
  dispose(): void;
}

export interface CohortShellHandle {
  readonly key: number;
  readonly meshId: number;
  readonly materialId: number;
  readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, MeshStandardNodeMaterial>;
  readonly instancedGeometry: THREE.InstancedBufferGeometry;
  readonly material: MeshStandardNodeMaterial;
  readonly uFirstInstance: UniformNode<number>;
  readonly uAnimFirst: UniformNode<number> | null;
  readonly uVisibleBase: UniformNode<number> | null;
  readonly uDebugViewMode: UniformNode<number> | null;
  readonly isVatAnimated: boolean;
  readonly isIndirectEnabled: boolean;
}

/**
 * Pure-CPU reference of the 15-ALU quaternion vector rotation (`RTR4` §4.3 Eq. 4.32/4.43):
 * `t = 2 * cross(q.xyz, v); v' = v + q.w * t + cross(q.xyz, t)`.
 * Exposed for deterministic unit-test parity verification against `THREE.Matrix4.compose`.
 */
export function quatRotateCpu(
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  vx: number,
  vy: number,
  vz: number,
  out: [number, number, number] = [0, 0, 0],
): [number, number, number] {
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);

  const cx = qy * tz - qz * ty;
  const cy = qz * tx - qx * tz;
  const cz = qx * ty - qy * tx;

  out[0] = vx + qw * tx + cx;
  out[1] = vy + qw * ty + cy;
  out[2] = vz + qw * tz + cz;
  return out;
}

/**
 * Pure-CPU reference of our 32-byte `RenderInstanceRecord` TRS transform:
 * `worldPos = quatRotate(rotQuat, localPos * uniformScale) + pos`.
 */
export function trsTransformCpu(
  posScale: readonly [number, number, number, number],
  rotQuat: readonly [number, number, number, number],
  localPos: readonly [number, number, number],
  out: [number, number, number] = [0, 0, 0],
): [number, number, number] {
  const s = posScale[3];
  quatRotateCpu(
    rotQuat[0],
    rotQuat[1],
    rotQuat[2],
    rotQuat[3],
    localPos[0] * s,
    localPos[1] * s,
    localPos[2] * s,
    out,
  );
  out[0] += posScale[0];
  out[1] += posScale[1];
  out[2] += posScale[2];
  return out;
}

/**
 * TSL 15-ALU unit-quaternion rotation node (`RTR4` §4.3 Eq. 4.32/4.43).
 * Compiles cleanly to both WGSL (WebGPU) and GLSL ES 3.00 (WebGL 2 fallback).
 */
export const quatRotateTSL = Fn(([q, v]: [Node<'vec4'>, Node<'vec3'>]) => {
  const t = cross(q.xyz, v).mul(2.0);
  return v.add(t.mul(q.w)).add(cross(q.xyz, t));
});

/**
 * Allocates the dual-tier GPU storage backing for up to `maxInstances` (default `65,536` = `2.00 MiB`):
 * - **WebGPU**: `StorageBufferAttribute(backingArray, 4)` (`itemSize = 4` avoids `WebGPUAttributeUtils`
 *   `vec3` JS heap padding trap!) wrapped in read-only TSL `storage(..., 'vec4')`.
 * - **WebGL 2 Fallback**: Engine-owned `2048 x 64` `RGBA32F DataTexture` (`NearestFilter`, `NoColorSpace`),
 *   bypassing `WebGLAttributeUtils.getPBO()`'s destructive `attribute.array = newArray` overwrite.
 */
function createWebgl2FloatDataTexture(
  name: string,
  width: number,
  height: number,
  initialBackingF32?: Float32Array,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(
    initialBackingF32 ?? null,
    width,
    height,
    THREE.RGBAFormat,
    THREE.FloatType,
  );
  tex.name = name;
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.flipY = false;
  tex.premultiplyAlpha = false;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = Boolean(initialBackingF32);
  return tex;
}

export function createDualTierStorageResources(
  isWebGPU: boolean,
  initialBackingF32?: Float32Array,
  maxInstances: number = RENDER_MAX_INSTANCES,
): DualTierStorageResources {
  if (isWebGPU) {
    // Avoid allocating a wasted 2.00 MiB JS heap Float32Array on startup when Wasm linear memory
    // will be attached zero-copy by `WasmRenderArenaSync.sync()` before Frame 0 draws.
    const backing = initialBackingF32 ?? new Float32Array(RENDER_INSTANCE_FLOATS);
    const ssboAttr = new StorageBufferAttribute(backing, 4);
    const ssboNode = storage(ssboAttr, 'vec4').toReadOnly();
    return {
      isWebGPU: true,
      ssboAttr,
      ssboNode,
      webglDataTex: null,
      dispose() {
        // StorageBufferAttribute GPU buffers are tracked by WebGPUBackend WeakMap
      },
    };
  }

  const height = Math.max(1, Math.ceil((maxInstances * 2) / RENDER_WEBGL2_TEX_WIDTH));
  const expectedHeight =
    maxInstances === RENDER_MAX_INSTANCES ? RENDER_WEBGL2_TEX_HEIGHT : height;

  // Defer backing pointer to Wasm linear memory via `WasmRenderArenaSync.sync()` unless explicitly supplied.
  const webglDataTex = createWebgl2FloatDataTexture(
    'EngineWebGL2InstanceTRSDataTex',
    RENDER_WEBGL2_TEX_WIDTH,
    expectedHeight,
    initialBackingF32,
  );

  return {
    isWebGPU: false,
    ssboAttr: null,
    ssboNode: null,
    webglDataTex,
    dispose() {
      webglDataTex.dispose();
    },
  };
}

/**
 * Allocates the dual-tier GPU animation backing for `RenderAnimRecord` (`16 B = 1 * vec4<f32>` per instance):
 * - **WebGPU**: read-only SSBO `storage(ssboAttr, 'vec4')`
 * - **WebGL 2 Fallback**: `2048 x 20` `RGBA32F DataTexture` (`NearestFilter`, `flipY=false`, `NoColorSpace`)
 */
export function createDualTierAnimStorageResources(
  isWebGPU: boolean,
  initialBackingF32?: Float32Array,
  maxAnimInstances: number = RENDER_ANIM_MAX_INSTANCES,
): DualTierAnimStorageResources {
  if (isWebGPU) {
    const backing = initialBackingF32 ?? new Float32Array(RENDER_ANIM_RECORD_FLOATS);
    const ssboAttr = new StorageBufferAttribute(backing, 4);
    const ssboNode = storage(ssboAttr, 'vec4').toReadOnly();
    return {
      isWebGPU: true,
      ssboAttr,
      ssboNode,
      webglDataTex: null,
      dispose() {
        // Managed by WebGPUBackend WeakMap
      },
    };
  }

  const height = Math.max(1, Math.ceil(maxAnimInstances / RENDER_WEBGL2_TEX_WIDTH));
  const webglDataTex = createWebgl2FloatDataTexture(
    'EngineWebGL2AnimDataTex',
    RENDER_WEBGL2_TEX_WIDTH,
    height,
    initialBackingF32,
  );
  return {
    isWebGPU: false,
    ssboAttr: null,
    ssboNode: null,
    webglDataTex,
    dispose() {
      webglDataTex.dispose();
    },
  };
}

/**
 * Builds a PBR `MeshStandardNodeMaterial` whose vertex stage pulls `RenderInstanceRecord` (`32 B`)
 * via `uFirstInstance + instanceIndex` and rotates `positionLocal`, `normalLocal`, and `tangentLocal`
 * in-place (matching `three/src/nodes/accessors/Instance.js:225-256` so built-in view-space normal
 * transformation, Mikkelsen/TBN `normalMap` perturbation, and CSM shadow depth passes all work seamlessly).
 */
export function createCohortNodeMaterial(
  spec: CohortMaterialSpec,
  storageRes: DualTierStorageResources,
  animStorageRes?: DualTierAnimStorageResources | null,
  clusteredLighting?: ClusteredLightingSystem | null,
  indirectBinding?: CohortIndirectBinding | null,
  quality: QualityPreset = 'competitive-120hz',
  sh9Probes?: Sh9ProbeVolumeSet | null,
  lodCrossFade?: IgnLodCrossFadeOptions | null,
  entityHistory?: CohortEntityHistorySystem | null,
): {
  material: MeshStandardNodeMaterial;
  uFirstInstance: UniformNode<number>;
  uAnimFirst: UniformNode<number> | null;
  uVisibleBase: UniformNode<number> | null;
  uDebugViewMode: UniformNode<number> | null;
} {
  const uFirstInstance = uniform(0, 'uint') as unknown as UniformNode<number>;
  const hasVat = Boolean(spec.vat && animStorageRes);
  const uAnimFirst = hasVat ? (uniform(0, 'uint') as unknown as UniformNode<number>) : null;
  const indirectEnabled = Boolean(storageRes.isWebGPU && indirectBinding);
  const uVisibleBase = indirectEnabled
    ? (uniform(0, 'uint') as unknown as UniformNode<number>)
    : null;
  // Strictly gated on `visualProofMode === true` so production shaders pay 0 uniform/ALU overhead.
  const uDebugViewMode =
    spec.visualProofMode === true
      ? (uniform(0, 'uint') as unknown as UniformNode<number>)
      : null;

  const needsPresetMaps = Boolean(
    !spec.unlit &&
      spec.materialPreset &&
      (!spec.albedoMap || !spec.normalMap || !spec.ormMap),
  );
  const ownedPresetSet = needsPresetMaps
    ? acquireProceduralMaterialPreset(spec.materialPreset!)
    : null;
  const effectiveAlbedoMap = spec.albedoMap ?? ownedPresetSet?.albedoMap ?? null;
  const effectiveNormalMap = spec.normalMap ?? ownedPresetSet?.normalMap ?? null;
  const effectiveOrmMap = spec.ormMap ?? ownedPresetSet?.ormMap ?? null;
  const effectiveRoughness =
    spec.roughness ?? (ownedPresetSet ? 1.0 : undefined);
  const effectiveMetalness =
    spec.metalness ?? (ownedPresetSet ? 1.0 : undefined);

  const presetCfg = spec.materialPreset
    ? PROCEDURAL_MATERIAL_PRESETS[spec.materialPreset]
    : undefined;
  const effectiveDiffuseRoughness = !spec.unlit
    ? resolveEffectiveDiffuseRoughness(spec.diffuseRoughness, presetCfg?.diffuseRoughness)
    : 0;
  const useEonDiffuse = !spec.unlit && effectiveDiffuseRoughness > 0;

  const mat = (
    spec.unlit
      ? new MeshBasicNodeMaterial({
          name: spec.name ?? 'CohortUnlitTSLMaterial',
          color: spec.emissive ?? spec.color ?? 0xffffff,
        })
      : useEonDiffuse
        ? new MeshPhysicalNodeMaterial({
            name: spec.name ?? 'CohortPbrEonTSLMaterial',
            color: spec.color ?? (ownedPresetSet ? 0xffffff : 0xd8dee9),
            roughness: effectiveRoughness ?? 1.0,
            metalness: effectiveMetalness ?? 0.25,
            emissive: spec.emissive ?? 0x000000,
            emissiveIntensity: spec.emissiveIntensity ?? 0.0,
            diffuseRoughness: effectiveDiffuseRoughness,
          })
        : new MeshStandardNodeMaterial({
            name: spec.name ?? 'CohortPbrTSLMaterial',
            color: spec.color ?? (ownedPresetSet ? 0xffffff : 0xd8dee9),
            roughness: effectiveRoughness ?? 0.55,
            metalness: effectiveMetalness ?? 0.25,
            emissive: spec.emissive ?? 0x000000,
            emissiveIntensity: spec.emissiveIntensity ?? 0.0,
          })
  ) as MeshStandardNodeMaterial;

  if (ownedPresetSet) {
    mat.addEventListener('dispose', () => {
      ownedPresetSet.dispose();
    });
  }

  const useHexTiling = Boolean(
    !spec.unlit &&
      isDesktopWebGpuHexAllowed(storageRes.isWebGPU, quality) &&
      spec.antiTiling === 'hex',
  );

  // 1. Base / Fused Hex PBR sampling
  if (!spec.unlit) {
    const hexTriplet = useHexTiling
      ? sampleHexTiledPbrTriplet(
          {
            albedoMap: effectiveAlbedoMap,
            normalMap: effectiveNormalMap,
            ormMap: effectiveOrmMap,
          },
          uv(),
          { isDesktopWebGPU: true },
        )
      : null;

    if (effectiveAlbedoMap) {
      if (hexTriplet?.albedoNode) {
        mat.colorNode = vec4(
          vec3(materialColor).mul(hexTriplet.albedoNode.rgb),
          hexTriplet.albedoNode.a,
        ) as unknown as typeof mat.colorNode;
      } else {
        mat.map = effectiveAlbedoMap;
      }
    }
    if (effectiveNormalMap) {
      const ns = spec.normalScale ?? 1.0;
      if (hexTriplet?.normal01Node) {
        mat.normalNode = normalMap(
          hexTriplet.normal01Node,
          vec2(ns, ns),
        ) as unknown as typeof mat.normalNode;
      } else {
        mat.normalMap = effectiveNormalMap;
        mat.normalScale = new THREE.Vector2(ns, ns);
      }
    }
    if (effectiveOrmMap) {
      const ormTexNode = hexTriplet?.ormNode ?? texture(effectiveOrmMap);
      mat.aoNode = ormTexNode.r;
      mat.roughnessNode = ormTexNode.g.mul(float(effectiveRoughness ?? 1.0));
      mat.metalnessNode = ormTexNode.b.mul(float(effectiveMetalness ?? 1.0));
    }
    if (spec.emissiveMap) {
      mat.emissiveMap = spec.emissiveMap;
    }
    if (useEonDiffuse && spec.materialPreset === 'wet-asphalt') {
      applyWetDiffuseRoughnessNode(mat, effectiveDiffuseRoughness, mat.roughnessNode);
    }
  }

  const isWebGPU = storageRes.isWebGPU;
  const ssboNode = storageRes.ssboNode;
  const webglTex = storageRes.webglDataTex;

  const resolveArenaIndex = (useIndirect: boolean): Node<'uint'> => {
    if (useIndirect && indirectBinding && uVisibleBase) {
      return indirectBinding.visibleIndicesReadNode.element(
        (uVisibleBase as unknown as Node<'uint'>).add(instanceIndex),
      ) as unknown as Node<'uint'>;
    }
    return (uFirstInstance as unknown as Node<'uint'>).add(instanceIndex);
  };

  const pullInstanceRecordAt = (
    arenaIdx: Node<'uint'>,
  ): { posScale: Node<'vec4'>; rotQuat: Node<'vec4'> } => {
    const baseTexel = arenaIdx.mul(uint(2));
    const nextTexel = baseTexel.add(uint(1));

    if (isWebGPU && ssboNode !== null) {
      return {
        posScale: ssboNode.element(baseTexel) as unknown as Node<'vec4'>,
        rotQuat: ssboNode.element(nextTexel) as unknown as Node<'vec4'>,
      };
    }
    if (webglTex !== null) {
      const uv0 = ivec2(
        baseTexel.bitAnd(uint(2047)).toInt(),
        baseTexel.shiftRight(uint(11)).toInt(),
      );
      const uv1 = ivec2(
        nextTexel.bitAnd(uint(2047)).toInt(),
        nextTexel.shiftRight(uint(11)).toInt(),
      );
      return {
        posScale: textureLoad(webglTex, uv0) as unknown as Node<'vec4'>,
        rotQuat: textureLoad(webglTex, uv1) as unknown as Node<'vec4'>,
      };
    }
    return {
      posScale: vec4(0, 0, 0, 1),
      rotQuat: vec4(0, 0, 0, 1),
    };
  };

  const pullInstanceRecord = (
    useIndirect: boolean,
  ): { posScale: Node<'vec4'>; rotQuat: Node<'vec4'> } =>
    pullInstanceRecordAt(resolveArenaIndex(useIndirect));

  const readAnimRecord = (useIndirect: boolean): Node<'vec4'> => {
    if (!animStorageRes || !uAnimFirst) {
      return vec4(0, 0, 0, 0) as unknown as Node<'vec4'>;
    }
    const animIdx = resolveArenaIndex(useIndirect).sub(uAnimFirst as unknown as Node<'uint'>);
    if (animStorageRes.isWebGPU && animStorageRes.ssboNode !== null) {
      return animStorageRes.ssboNode.element(animIdx) as unknown as Node<'vec4'>;
    }
    if (animStorageRes.webglDataTex !== null) {
      const animUv = ivec2(
        animIdx.bitAnd(uint(2047)).toInt(),
        animIdx.shiftRight(uint(11)).toInt(),
      );
      return textureLoad(animStorageRes.webglDataTex, animUv) as unknown as Node<'vec4'>;
    }
    return vec4(0, 0, 0, 0) as unknown as Node<'vec4'>;
  };

  const mainAnimRecNode = hasVat
    ? (Fn(() => readAnimRecord(indirectEnabled)).once()().toVar('cohortAnimRec') as unknown as Node<'vec4'>)
    : null;

  const buildVatNodes = (
    useIndirect: boolean,
    preloadedAnimRec: Node<'vec4'> | null,
  ): ReturnType<typeof createVatSampleNodes> | null => {
    if (!spec.vat || !animStorageRes || !uAnimFirst) return null;
    const animRec = preloadedAnimRec ?? readAnimRecord(useIndirect);
    return createVatSampleNodes(spec.vat, animRec.x, animRec.y);
  };

  const vatNodesMain = buildVatNodes(indirectEnabled, mainAnimRecNode);
  const vatNodesShadow = indirectEnabled ? buildVatNodes(false, null) : vatNodesMain;
  const effectiveEntityHistory = entityHistory ?? spec.entityHistory ?? null;

  mat.positionNode = Fn((builder: NodeBuilder) => {
    const nb = builder as unknown as {
      hasGeometryAttribute?: (name: string) => boolean;
      needsPreviousData?: () => boolean;
    };
    const needPrevData = Boolean(
      isWebGPU &&
        effectiveEntityHistory &&
        effectiveEntityHistory.isSupported &&
        nb?.needsPreviousData?.() === true,
    );
    const arenaIdx = needPrevData
      ? resolveArenaIndex(indirectEnabled).toConst('cohortArenaIdx')
      : null;
    const { posScale, rotQuat } = arenaIdx
      ? pullInstanceRecordAt(arenaIdx)
      : pullInstanceRecord(indirectEnabled);

    const localPos = vatNodesMain
      ? positionLocal.add(vatNodesMain.positionDeltaNode)
      : positionLocal;

    if (nb?.hasGeometryAttribute?.('normal') !== false) {
      const baseNrm = vatNodesMain?.normalNode ?? normalLocal;
      normalLocal.assign(quatRotateTSL(rotQuat, baseNrm));
    }
    if (nb?.hasGeometryAttribute?.('tangent') === true) {
      tangentLocal.assign(quatRotateTSL(rotQuat, tangentLocal));
    }

    const currWorldPos = quatRotateTSL(rotQuat, localPos.mul(posScale.w)).add(posScale.xyz);

    if (needPrevData && effectiveEntityHistory && arenaIdx) {
      const currWorldPosVar = currWorldPos.toConst('cohortCurrWorldPos');
      const prevWorldPos = currWorldPosVar.toVar('cohortPrevWorldPos');
      const readNodes = effectiveEntityHistory.acquireReadNodes();
      if (readNodes) {
        const metaWord = readNodes.entityMetaReadNode.element(arenaIdx).toConst();
        const entityIdx = metaWord.bitAnd(uint(RENDER_ENTITY_META_INDEX_MASK)).toConst();
        const currEpoch = metaWord.shiftRight(uint(RENDER_ENTITY_META_EPOCH_SHIFT)).toConst();
        const validEpochTag = currEpoch.bitOr(uint(COHORT_HISTORY_VALID_BIT)).toConst();

        const canLookup = readNodes.uHistoryValid
          .notEqual(uint(0))
          .and(readNodes.uFrameIndex.greaterThan(uint(0)))
          .and(entityIdx.lessThan(uint(readNodes.maxEntities)));

        If(canLookup, () => {
          const baseIdx = entityIdx.mul(uint(3)).toConst();
          const h2 = readNodes.entityHistoryReadNode.element(baseIdx.add(uint(2))).toConst();
          const expectedPrevFrame = readNodes.uFrameIndex.sub(uint(1));
          const historyMatches = h2.z
            .equal(validEpochTag)
            .and(h2.w.equal(expectedPrevFrame));

          If(historyMatches, () => {
            const h0 = readNodes.entityHistoryReadNode.element(baseIdx).toConst();
            const h1 = readNodes.entityHistoryReadNode.element(baseIdx.add(uint(1))).toConst();
            const prevPosScale = uintBitsToFloat(h0) as unknown as Node<'vec4'>;
            const prevQuat = uintBitsToFloat(h1) as unknown as Node<'vec4'>;

            let prevLocalPos: Node<'vec3'> = positionGeometry as unknown as Node<'vec3'>;
            if (spec.vat && vatNodesMain) {
              const prevClipPhaseA = uintBitsToFloat(h2.x) as unknown as Node<'float'>;
              const prevClipBlendB = uintBitsToFloat(h2.y) as unknown as Node<'float'>;
              const prevVatDelta = createVatPositionDeltaNode(
                spec.vat,
                prevClipPhaseA,
                prevClipBlendB,
                vatNodesMain.clipTableNode,
              );
              prevLocalPos = positionGeometry.add(prevVatDelta) as unknown as Node<'vec3'>;
            }

            prevWorldPos.assign(
              quatRotateTSL(prevQuat, prevLocalPos.mul(prevPosScale.w)).add(prevPosScale.xyz),
            );
          });
        });
      }
      positionPrevious.assign(prevWorldPos);
      return currWorldPosVar;
    }

    return currWorldPos;
  })();

  // Lean position-only TRS(+VAT posDelta) pull for CSM/spot shadow passes (direct arena range,
  // preserving shadow casters behind the main camera when indirect culling is active).
  mat.castShadowPositionNode = Fn(() => {
    const { posScale, rotQuat } = pullInstanceRecord(false);
    const localPos = vatNodesShadow
      ? positionLocal.add(vatNodesShadow.positionDeltaNode)
      : positionLocal;
    return quatRotateTSL(rotQuat, localPos.mul(posScale.w)).add(posScale.xyz);
  })();

  // 2. Macro world-space breakup (when hex-tiling is off) + D1 per-instance variation/fx
  const hasPreset = Boolean(spec.materialPreset);
  const enableMacroBreakup =
    !spec.unlit &&
    !useHexTiling &&
    (spec.macroBreakup === true || (hasPreset && spec.macroBreakup !== false));
  if (enableMacroBreakup) {
    applyWorldMacroBreakup(mat, 1.0);
  }

  if (!spec.unlit && hasVat && mainAnimRecNode !== null) {
    // Reuse the single already-loaded RenderAnimRecord vec4 without extra SSBO/DataTexture reads.
    const vAnimVarFx = varying(
      vec2(mainAnimRecNode.z, mainAnimRecNode.w),
      'vCohortAnimVarFx',
    ) as unknown as Node<'vec2'>;
    applyAnimVariationAndFxToMaterial(mat, vAnimVarFx.x, vAnimVarFx.y, {
      tintStrength: spec.variationTintStrength,
      fxMode: spec.fxMode,
      dissolveScale: spec.dissolveScale,
      flashColor: spec.fxFlashColor,
      flashIntensity: spec.fxFlashIntensity,
    });
    if (indirectEnabled && spec.fxMode === 'dissolve') {
      const vShadowDissolveFx = varying(
        readAnimRecord(false).w,
        'vCohortShadowDissolveFx',
      ) as unknown as Node<'float'>;
      mat.maskShadowNode = createDissolveKeepMaskNode(
        vShadowDissolveFx,
        spec.dissolveScale,
      ) as unknown as typeof mat.maskShadowNode;
    }
  } else if (!spec.unlit && !hasVat && spec.instanceVariation) {
    const vInstSeed = varying(
      float(resolveArenaIndex(indirectEnabled).bitAnd(uint(255)).add(uint(1))),
      'vCohortInstSeed',
    ) as unknown as Node<'float'>;
    applyAnimVariationAndFxToMaterial(mat, vInstSeed, float(0.0), {
      tintStrength: spec.variationTintStrength,
      fxMode: spec.fxMode,
      dissolveScale: spec.dissolveScale,
      flashColor: spec.fxFlashColor,
      flashIntensity: spec.fxFlashIntensity,
    });
  }

  // 3. Pure-ALU Micro-detail normal (Desktop non-mobile on presets) + Curvature wear & cavity AO
  const isDesktop = quality !== 'mobile-balanced';
  const enableMicroDetail =
    !spec.unlit &&
    (spec.microDetail !== undefined ? spec.microDetail : isDesktop && hasPreset);
  const enableCurvature =
    !spec.unlit &&
    (spec.curvatureWear !== undefined ? spec.curvatureWear : isDesktop && hasPreset);
  if (enableMicroDetail || enableCurvature) {
    applySurfaceDetailLayersToMaterial(mat, {
      hasNormalMap: Boolean(effectiveNormalMap),
      enableMicroDetail,
      microDetailScale: spec.microDetailScale ?? presetCfg?.microDetailScale,
      microDetailStrength: spec.microDetailStrength ?? presetCfg?.microDetailStrength,
      enableCurvature,
      curvatureWearStrength: spec.curvatureWearStrength ?? presetCfg?.curvatureWearStrength,
      cavityAoStrength: spec.cavityAoStrength ?? presetCfg?.cavityAoStrength,
    });
  }

  // 4. Clustered Forward+ OBB Decals & SH9 Probes (0 extra samplers)
  if (!spec.unlit && clusteredLighting) {
    clusteredLighting.applyDecalsToNodeMaterial(mat);
  }
  const effectiveSh9Probes = sh9Probes ?? spec.sh9Probes ?? null;
  if (!spec.unlit && effectiveSh9Probes) {
    effectiveSh9Probes.applyToNodeMaterial(mat);
  }

  // 5. Calibrated geometric/detail Specular AA
  if (!spec.unlit && spec.specularAa !== false) {
    mat.roughnessNode = applyGeometricSpecularAA(
      mat.roughnessNode ?? materialRoughness,
      spec.specularAaVariance,
    ) as unknown as typeof mat.roughnessNode;
  }

  // 6. Optional IGN Dithered LOD Cross-Fade (opaque maskNode, transparent=false, 0 extra samplers)
  const effectiveLodCrossFade = lodCrossFade ?? spec.lodCrossFade ?? null;
  if (effectiveLodCrossFade) {
    applyIgnLodCrossFadeNode(mat, effectiveLodCrossFade);
  }

  return { material: mat, uFirstInstance, uAnimFirst, uVisibleBase, uDebugViewMode };
}

/** Packs `(meshId, materialId)` (`0..65535` each) into a zero-alloc 32-bit unsigned map key. */
export function packCohortKey(meshId: number, materialId: number): number {
  return (((meshId & 0xffff) << 16) | (materialId & 0xffff)) >>> 0;
}

/**
 * Creates the reconciled `THREE.Mesh` + `THREE.InstancedBufferGeometry` cohort shell (`#17`):
 * - `object.isInstancedMesh` is `undefined`, preventing `NodeMaterial.setupPosition()` from
 *   binding a 64B `instanceMatrix` VBO (`InstanceNode` skipped!).
 * - `RenderObject.getDrawParameters()` reads `instancedGeometry.instanceCount` directly and
 *   dispatches `drawIndexed(..., instanceCount)` (or `drawIndexedIndirect` when `indirect` is bound)
 *   on WebGPU and `renderInstances` / `gl_InstanceID` on WebGL 2.
 * - `frustumCulled = false` & `matrixAutoUpdate = false` (identity `matrixWorld`; Wasm SIMD
 *   and GPU indirect compute cull per-instance in world space).
 */
export function createCohortShell(
  meshId: number,
  materialId: number,
  baseGeometry: THREE.BufferGeometry,
  spec: CohortMaterialSpec,
  storageRes: DualTierStorageResources,
  castShadow = true,
  receiveShadow = true,
  animStorageRes?: DualTierAnimStorageResources | null,
  clusteredLighting?: ClusteredLightingSystem | null,
  indirectBinding?: CohortIndirectBinding | null,
  quality: QualityPreset = 'competitive-120hz',
  sh9Probes?: Sh9ProbeVolumeSet | null,
  lodCrossFade?: IgnLodCrossFadeOptions | null,
  entityHistory?: CohortEntityHistorySystem | null,
): CohortShellHandle {
  const instGeom = new THREE.InstancedBufferGeometry();
  instGeom.name = `CohortInstGeom_m${meshId}_mat${materialId}`;
  instGeom.index = baseGeometry.index;

  for (const [attrName, attr] of Object.entries(baseGeometry.attributes)) {
    if (attr) {
      instGeom.setAttribute(attrName, attr);
    }
  }
  instGeom.instanceCount = 0;

  const { material, uFirstInstance, uAnimFirst, uVisibleBase, uDebugViewMode } =
    createCohortNodeMaterial(
      spec,
      storageRes,
      animStorageRes,
      clusteredLighting,
      indirectBinding,
      quality,
      sh9Probes,
      lodCrossFade,
      entityHistory,
    );

  const mesh = new THREE.Mesh(instGeom, material);
  mesh.name = `CohortShell_m${meshId}_mat${materialId}`;
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  mesh.castShadow = spec.castShadow ?? castShadow;
  mesh.receiveShadow = spec.receiveShadow ?? receiveShadow;
  mesh.visible = false;

  const isIndirectEnabled = uVisibleBase !== null;
  if (isIndirectEnabled) {
    let savedIndirect: IndirectStorageBufferAttribute | null = null;
    let savedIndirectOffset: number | number[] = 0;
    mesh.onBeforeShadow = (_r, _s, _c, _sc, geom) => {
      savedIndirect = geom.indirect;
      savedIndirectOffset = geom.indirectOffset;
      geom.indirect = null;
      geom.indirectOffset = 0;
    };
    mesh.onAfterShadow = (_r, _s, _c, _sc, geom) => {
      geom.indirect = savedIndirect;
      geom.indirectOffset = savedIndirectOffset;
      savedIndirect = null;
    };
  }

  return {
    key: packCohortKey(meshId, materialId),
    meshId,
    materialId,
    mesh,
    instancedGeometry: instGeom,
    material,
    uFirstInstance,
    uAnimFirst,
    uVisibleBase,
    uDebugViewMode,
    isVatAnimated: uAnimFirst !== null,
    isIndirectEnabled,
  };
}

const _frustumProjViewScratch = new THREE.Matrix4();

/**
 * Extracts the 6 normalized inward-pointing world-space frustum planes (`[nx, ny, nz, d]`)
 * matching `THREE.Frustum.setFromProjectionMatrix` for both WebGPU (`[0,1]`) and WebGL (`[-1,1]`)
 * as well as reversed-depth (`reversedDepthBuffer = true`) and standard depth.
 */
export function extractFrustumPlanes6(
  camera: THREE.Camera,
  out: THREE.Vector4[] = Array.from({ length: 6 }, () => new THREE.Vector4()),
): THREE.Vector4[] {
  camera.updateMatrixWorld();
  if ('updateProjectionMatrix' in camera && typeof camera.updateProjectionMatrix === 'function') {
    camera.updateProjectionMatrix();
  }
  _frustumProjViewScratch.multiplyMatrices(
    camera.projectionMatrix,
    camera.matrixWorldInverse,
  );
  const me = _frustumProjViewScratch.elements;
  const me0 = me[0]!, me1 = me[1]!, me2 = me[2]!, me3 = me[3]!;
  const me4 = me[4]!, me5 = me[5]!, me6 = me[6]!, me7 = me[7]!;
  const me8 = me[8]!, me9 = me[9]!, me10 = me[10]!, me11 = me[11]!;
  const me12 = me[12]!, me13 = me[13]!, me14 = me[14]!, me15 = me[15]!;

  const setNorm = (idx: number, x: number, y: number, z: number, w: number): void => {
    const len = Math.hypot(x, y, z) || 1;
    const inv = 1 / len;
    out[idx]!.set(x * inv, y * inv, z * inv, w * inv);
  };

  setNorm(0, me3 - me0, me7 - me4, me11 - me8, me15 - me12);
  setNorm(1, me3 + me0, me7 + me4, me11 + me8, me15 + me12);
  setNorm(2, me3 + me1, me7 + me5, me11 + me9, me15 + me13);
  setNorm(3, me3 - me1, me7 - me5, me11 - me9, me15 - me13);

  const reversedDepth = (camera as unknown as { reversedDepth?: boolean }).reversedDepth === true;
  const coordSystem = camera.coordinateSystem;

  if (reversedDepth) {
    setNorm(4, me2, me6, me10, me14); // far
    setNorm(5, me3 - me2, me7 - me6, me11 - me10, me15 - me14); // near
  } else {
    setNorm(4, me3 - me2, me7 - me6, me11 - me10, me15 - me14); // far
    if (coordSystem === THREE.WebGPUCoordinateSystem) {
      setNorm(5, me2, me6, me10, me14); // near
    } else {
      setNorm(5, me3 + me2, me7 + me6, me11 + me10, me15 + me14); // near
    }
  }

  return out;
}

/** Pure-CPU reference sphere vs 6 frustum planes test matching `CohortIndirectCuller` GPU compute. */
export function sphereIntersectsFrustum6Cpu(
  planes: readonly THREE.Vector4[],
  cx: number,
  cy: number,
  cz: number,
  radius: number,
): boolean {
  const negR = -radius;
  for (let i = 0; i < 6; i++) {
    const p = planes[i]!;
    if (p.x * cx + p.y * cy + p.z * cz + p.w < negR) {
      return false;
    }
  }
  return true;
}

/**
 * Pure-CPU reference compaction matching `CohortIndirectCuller` over `[firstInstance .. firstInstance + count)`.
 * Used for deterministic parity verification against the GPU compute indirect kernel.
 */
export function cullBucketInstancesCpu(
  planes: readonly THREE.Vector4[],
  instancesF32: ArrayLike<number>,
  firstInstance: number,
  count: number,
  boundingRadius: number,
  outVisibleIndices?: Uint32Array,
  outOffset = 0,
): number {
  let visible = 0;
  for (let i = 0; i < count; i++) {
    const arenaIdx = firstInstance + i;
    const base = arenaIdx * RENDER_INSTANCE_FLOATS;
    const cx = instancesF32[base] ?? 0;
    const cy = instancesF32[base + 1] ?? 0;
    const cz = instancesF32[base + 2] ?? 0;
    const sc = Math.abs(instancesF32[base + 3] ?? 1);
    if (sphereIntersectsFrustum6Cpu(planes, cx, cy, cz, boundingRadius * sc)) {
      if (outVisibleIndices) {
        outVisibleIndices[outOffset + visible] = arenaIdx >>> 0;
      }
      visible += 1;
    }
  }
  return visible;
}

const _f32ToU32ScratchF = new Float32Array(1);
const _f32ToU32ScratchU = new Uint32Array(_f32ToU32ScratchF.buffer);

function floatToU32Bits(v: number): number {
  _f32ToU32ScratchF[0] = v;
  return _f32ToU32ScratchU[0] ?? 0;
}

function maxUintNode(a: Node<'uint'>, b: Node<'uint'>): Node<'uint'> {
  return max(
    a as unknown as Node<'float'>,
    b as unknown as Node<'float'>,
  ) as unknown as Node<'uint'>;
}

function clampIntNode(
  v: Node<'int'>,
  lo: Node<'int'>,
  hi: Node<'int'>,
): Node<'int'> {
  return clamp(
    v as unknown as Node<'float'>,
    lo as unknown as Node<'float'>,
    hi as unknown as Node<'float'>,
  ) as unknown as Node<'int'>;
}

function createPlaceholderHiZFarTexture(): StorageTexture {
  const tex = new StorageTexture(1, 1);
  tex.name = 'CohortIndirectCuller / PlaceholderHiZFar';
  tex.format = THREE.RedFormat;
  tex.type = THREE.FloatType;
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = true;
  tex.mipmapsAutoUpdate = false;
  return tex;
}

export interface CohortIndirectCullerOptions {
  readonly enableHiZOcclusion?: boolean | 'auto';
  readonly hiZMinInstances?: number;
  readonly hiZView?: SharedHiZPyramidView | null;
}

export interface MaraMcGuireHiZOcclusionParams {
  readonly worldCenter: readonly [number, number, number];
  readonly worldRadius: number;
  readonly viewMatrix: THREE.Matrix4;
  readonly projMatrix: THREE.Matrix4;
  readonly cameraNear: number;
  readonly hiZWidth: number;
  readonly hiZHeight: number;
  readonly mipTexels: readonly Float32Array[];
  readonly mipDimensions: readonly (readonly [number, number])[];
  readonly reversedDepthBuffer?: boolean;
}

export interface MaraMcGuireHiZOcclusionResult {
  readonly visible: boolean;
  readonly culled: boolean;
  readonly nearGuardTriggered: boolean;
  readonly mipLevel: number;
  readonly uvRect: readonly [number, number, number, number];
  readonly zSphereClosest: number;
  readonly tileFarZ: number;
}

/**
 * Pure CPU reference of the Mara & McGuire (2013) conservative perspective sphere-to-AABB
 * Hi-Z occlusion test running inside `CohortIndirectCuller.cullComputeNode`.
 */
export function testSphereHiZOcclusionMaraMcGuireCpu(
  params: MaraMcGuireHiZOcclusionParams,
): MaraMcGuireHiZOcclusionResult {
  const reversedDepth = params.reversedDepthBuffer ?? true;
  const radius = Math.max(0.05, params.worldRadius);
  const ve = params.viewMatrix.elements;
  const wx = params.worldCenter[0];
  const wy = params.worldCenter[1];
  const wz = params.worldCenter[2];

  const vx = ve[0]! * wx + ve[4]! * wy + ve[8]! * wz + ve[12]!;
  const vy = ve[1]! * wx + ve[5]! * wy + ve[9]! * wz + ve[13]!;
  const vz = ve[2]! * wx + ve[6]! * wy + ve[10]! * wz + ve[14]!;
  const d = -vz;
  const lenVc = Math.hypot(vx, vy, vz);

  if (
    d - radius <= params.cameraNear * 1.05 ||
    lenVc <= radius * 1.05 ||
    params.mipTexels.length === 0
  ) {
    return {
      visible: true,
      culled: false,
      nearGuardTriggered: true,
      mipLevel: 0,
      uvRect: [0, 0, 1, 1],
      zSphereClosest: reversedDepth ? 1 : 0,
      tileFarZ: reversedDepth ? 0 : 1,
    };
  }

  const r2 = radius * radius;
  const d2 = d * d;
  const invDenom = 1 / Math.max(1e-8, d2 - r2);
  const tx = Math.sqrt(Math.max(1e-8, vx * vx + d2 - r2));
  const ty = Math.sqrt(Math.max(1e-8, vy * vy + d2 - r2));

  const slopeMinX = (vx * d - radius * tx) * invDenom;
  const slopeMaxX = (vx * d + radius * tx) * invDenom;
  const slopeMinY = (vy * d - radius * ty) * invDenom;
  const slopeMaxY = (vy * d + radius * ty) * invDenom;

  const pe = params.projMatrix.elements;
  const clipMinX = pe[0]! * slopeMinX + pe[4]! * slopeMinY - pe[8]!;
  const clipMinY = pe[1]! * slopeMinX + pe[5]! * slopeMinY - pe[9]!;
  const clipMinW = Math.max(1e-6, pe[3]! * slopeMinX + pe[7]! * slopeMinY - pe[11]!);

  const clipMaxX = pe[0]! * slopeMaxX + pe[4]! * slopeMaxY - pe[8]!;
  const clipMaxY = pe[1]! * slopeMaxX + pe[5]! * slopeMaxY - pe[9]!;
  const clipMaxW = Math.max(1e-6, pe[3]! * slopeMaxX + pe[7]! * slopeMaxY - pe[11]!);

  const ndcMinX = clipMinX / clipMinW;
  const ndcMaxX = clipMaxX / clipMaxW;
  const ndcMinY = clipMinY / clipMinW;
  const ndcMaxY = clipMaxY / clipMaxW;

  const u0 = Math.max(0, Math.min(1, ndcMinX * 0.5 + 0.5));
  const u1 = Math.max(0, Math.min(1, ndcMaxX * 0.5 + 0.5));
  const v0 = Math.max(0, Math.min(1, 0.5 - ndcMaxY * 0.5));
  const v1 = Math.max(0, Math.min(1, 0.5 - ndcMinY * 0.5));

  const rectPxX = Math.max(0, u1 - u0) * Math.max(1, params.hiZWidth);
  const rectPxY = Math.max(0, v1 - v0) * Math.max(1, params.hiZHeight);
  const maxSpanPx = Math.max(1, rectPxX, rectPxY);
  const maxMip = Math.max(0, params.mipTexels.length - 1);
  const mipLevel = Math.max(0, Math.min(maxMip, Math.ceil(Math.log2(maxSpanPx))));

  const mipData = params.mipTexels[mipLevel]!;
  const [mipW, mipH] = params.mipDimensions[mipLevel]!;
  const maxX = Math.max(0, mipW - 1);
  const maxY = Math.max(0, mipH - 1);

  const x0 = Math.max(0, Math.min(maxX, Math.floor(u0 * mipW)));
  const x1 = Math.max(0, Math.min(maxX, Math.floor(u1 * mipW)));
  const y0 = Math.max(0, Math.min(maxY, Math.floor(v0 * mipH)));
  const y1 = Math.max(0, Math.min(maxY, Math.floor(v1 * mipH)));

  const d00 = mipData[y0 * mipW + x0]!;
  const d10 = mipData[y0 * mipW + x1]!;
  const d01 = mipData[y1 * mipW + x0]!;
  const d11 = mipData[y1 * mipW + x1]!;

  const tileFarZ = reversedDepth
    ? Math.min(d00, d10, d01, d11)
    : Math.max(d00, d10, d01, d11);

  const dClosest = d - radius;
  const clipClosestZ = pe[10]! * -dClosest + pe[14]!;
  const clipClosestW = Math.max(1e-6, pe[11]! * -dClosest + pe[15]!);
  const zSphereClosest = clipClosestZ / clipClosestW;

  const culled = reversedDepth
    ? zSphereClosest < tileFarZ - 1e-6
    : zSphereClosest > tileFarZ + 1e-6;

  return {
    visible: !culled,
    culled,
    nearGuardTriggered: false,
    mipLevel,
    uvRect: [u0, v0, u1, v1],
    zSphereClosest,
    tileFarZ,
  };
}

/**
 * Pure-CPU reference compaction matching `CohortIndirectCuller` (6-plane frustum + optional
 * Mara & McGuire Hi-Z occlusion culling) over `[firstInstance .. firstInstance + count)`.
 */
export function cullBucketInstancesHiZCpu(
  planes: readonly THREE.Vector4[],
  instancesF32: ArrayLike<number>,
  firstInstance: number,
  count: number,
  boundingRadius: number,
  hiZParams: Omit<MaraMcGuireHiZOcclusionParams, 'worldCenter' | 'worldRadius'> | null,
  outVisibleIndices?: Uint32Array,
  outOffset = 0,
): { readonly visible: number; readonly occluded: number } {
  let visible = 0;
  let occluded = 0;
  for (let i = 0; i < count; i++) {
    const arenaIdx = firstInstance + i;
    const base = arenaIdx * RENDER_INSTANCE_FLOATS;
    const cx = instancesF32[base] ?? 0;
    const cy = instancesF32[base + 1] ?? 0;
    const cz = instancesF32[base + 2] ?? 0;
    const sc = Math.abs(instancesF32[base + 3] ?? 1);
    const worldR = boundingRadius * sc;
    if (!sphereIntersectsFrustum6Cpu(planes, cx, cy, cz, worldR)) {
      continue;
    }
    if (hiZParams) {
      const hiz = testSphereHiZOcclusionMaraMcGuireCpu({
        ...hiZParams,
        worldCenter: [cx, cy, cz],
        worldRadius: worldR,
      });
      if (hiz.culled) {
        occluded += 1;
        continue;
      }
    }
    if (outVisibleIndices) {
      outVisibleIndices[outOffset + visible] = arenaIdx >>> 0;
    }
    visible += 1;
  }
  return { visible, occluded };
}

function isOrthographicProjMatrix(proj: THREE.Matrix4): boolean {
  const pe = proj.elements;
  return Math.abs(pe[11] ?? -1) < 0.5 || Math.abs(pe[15] ?? 0) > 0.5;
}

/**
 * WebGPU secondary compute frustum-culling + SOTA-6 Hi-Z occlusion + indirect draw compaction pass
 * (`drawIndexedIndirect` / `drawIndirect`).
 *
 * - Pass 1 (`resetComputeNode`): zeros atomic `instanceCount`, initializes `[drawCount, 0, firstIndex, 0, 0]`
 *   for active slots inside `IndirectStorageBufferAttribute` (`5 u32`s per slot), and resets `cullStats`.
 * - Pass 2 (`cullComputeNode`): tests every instance in `[firstInstance .. firstInstance + count)` against
 *   the 6 camera frustum planes, optionally performs conservative Mara & McGuire Hi-Z occlusion culling
 *   against `SharedHiZPyramidView.hiZFar`, atomically increments `indirect[slot * 5 + 1]`, and compacts
 *   surviving arena indices into `visibleIndicesAttr` (`u32[]`).
 */
export class CohortIndirectCuller {
  public readonly isSupported: boolean;
  public readonly maxSlots: number;
  public readonly maxInstances: number;

  public readonly indirectAttr: IndirectStorageBufferAttribute | null;
  public readonly visibleIndicesAttr: StorageBufferAttribute | null;
  public readonly visibleIndicesReadNode: StorageBufferNode<'uint'> | null;
  public readonly slotRangesAttr: StorageBufferAttribute | null;
  public readonly slotDrawMetaAttr: StorageBufferAttribute | null;
  public readonly cullStatsAttr: StorageBufferAttribute | null;
  public readonly resetComputeNode: ComputeNode | null;
  public readonly cullComputeNode: ComputeNode | null;

  public readonly uCurrViewMatrix: UniformNode<THREE.Matrix4>;
  public readonly uCurrProjMatrix: UniformNode<THREE.Matrix4>;
  public readonly uCameraNear: UniformNode<number>;
  public readonly uHiZSize: UniformNode<THREE.Vector2>;
  public readonly uHiZMaxMip: UniformNode<number>;
  public readonly uIsReversedDepth: UniformNode<number>;
  public readonly uHiZEnabled: UniformNode<number>;

  private readonly storageRes: DualTierStorageResources;
  private readonly indirectArray: Uint32Array | null;
  private readonly visibleIndicesArray: Uint32Array | null;
  private readonly slotRangesU32: Uint32Array | null;
  private readonly slotDrawMetaU32: Uint32Array | null;
  private readonly cullStatsArray: Uint32Array | null;
  private readonly placeholderHiZFar: StorageTexture | null;
  private readonly uHiZFarTexNode: ReturnType<typeof textureLoad> | null;
  private readonly frustumPlaneVec4s: THREE.Vector4[] = Array.from(
    { length: 6 },
    () => new THREE.Vector4(),
  );
  private readonly uFrustumPlanes: ReturnType<typeof uniformArray<'vec4'>>;
  private readonly uActiveSlots: UniformNode<number>;
  private readonly uTotalInstances: UniformNode<number>;

  private enableHiZOcclusionMode: boolean | 'auto';
  private hiZMinInstancesCount: number;
  private activeHiZView: SharedHiZPyramidView | null;
  private hiZActiveLastDispatch = false;
  private hasAnyHiZSlot = false;
  private lastOccludedInstances = 0;
  private readbackStagingBuffer: GPUBuffer | null = null;
  private readbackInFlight = false;

  private activeSlotCount = 0;
  private totalInputInstances = 0;
  private totalDispatches = 0;

  constructor(
    storageRes: DualTierStorageResources,
    maxSlots: number = INDIRECT_DEFAULT_MAX_SLOTS,
    maxInstances: number = RENDER_MAX_INSTANCES,
    options?: CohortIndirectCullerOptions,
  ) {
    this.storageRes = storageRes;
    this.maxSlots = Math.max(1, maxSlots);
    this.maxInstances = Math.max(1, maxInstances);
    this.isSupported = Boolean(storageRes.isWebGPU && storageRes.ssboNode !== null);
    this.enableHiZOcclusionMode = options?.enableHiZOcclusion ?? 'auto';
    this.hiZMinInstancesCount = Math.max(
      1,
      Math.floor(options?.hiZMinInstances ?? HIZ_DEFAULT_MIN_INSTANCES),
    );
    this.activeHiZView = options?.hiZView ?? null;

    this.uActiveSlots = uniform(0, 'uint') as unknown as UniformNode<number>;
    this.uTotalInstances = uniform(0, 'uint') as unknown as UniformNode<number>;
    this.uFrustumPlanes = uniformArray<'vec4'>(this.frustumPlaneVec4s, 'vec4');

    this.uCurrViewMatrix = uniform(new THREE.Matrix4()) as unknown as UniformNode<THREE.Matrix4>;
    this.uCurrProjMatrix = uniform(new THREE.Matrix4()) as unknown as UniformNode<THREE.Matrix4>;
    this.uCameraNear = uniform(0.1, 'float') as unknown as UniformNode<number>;
    this.uHiZSize = uniform(new THREE.Vector2(1, 1), 'uvec2') as unknown as UniformNode<THREE.Vector2>;
    this.uHiZMaxMip = uniform(0, 'uint') as unknown as UniformNode<number>;
    this.uIsReversedDepth = uniform(1, 'uint') as unknown as UniformNode<number>;
    this.uHiZEnabled = uniform(0, 'uint') as unknown as UniformNode<number>;

    if (!this.isSupported) {
      this.indirectAttr = null;
      this.visibleIndicesAttr = null;
      this.visibleIndicesReadNode = null;
      this.slotRangesAttr = null;
      this.slotDrawMetaAttr = null;
      this.cullStatsAttr = null;
      this.indirectArray = null;
      this.visibleIndicesArray = null;
      this.slotRangesU32 = null;
      this.slotDrawMetaU32 = null;
      this.cullStatsArray = null;
      this.placeholderHiZFar = null;
      this.uHiZFarTexNode = null;
      this.resetComputeNode = null;
      this.cullComputeNode = null;
      return;
    }

    this.indirectArray = new Uint32Array(this.maxSlots * INDIRECT_DRAW_WORDS_PER_SLOT);
    this.indirectAttr = new IndirectStorageBufferAttribute(this.indirectArray, 1);

    this.visibleIndicesArray = new Uint32Array(this.maxInstances);
    this.visibleIndicesAttr = new StorageBufferAttribute(
      this.visibleIndicesArray,
      1,
    );
    this.visibleIndicesReadNode = storage(
      this.visibleIndicesAttr,
      'uint',
    ).toReadOnly() as unknown as StorageBufferNode<'uint'>;
    const visibleIndicesWriteNode = storage(
      this.visibleIndicesAttr,
      'uint',
    ) as unknown as StorageBufferNode<'uint'>;

    this.slotRangesU32 = new Uint32Array(this.maxSlots * 4);
    this.slotRangesAttr = new StorageBufferAttribute(this.slotRangesU32, 4);
    const slotRangesReadNode = storage(
      this.slotRangesAttr,
      'uvec4',
    ).toReadOnly() as unknown as StorageBufferNode<'uvec4'>;

    this.slotDrawMetaU32 = new Uint32Array(this.maxSlots * 4);
    this.slotDrawMetaAttr = new StorageBufferAttribute(this.slotDrawMetaU32, 4);
    const slotDrawMetaReadNode = storage(
      this.slotDrawMetaAttr,
      'uvec4',
    ).toReadOnly() as unknown as StorageBufferNode<'uvec4'>;

    this.cullStatsArray = new Uint32Array(4);
    this.cullStatsAttr = new StorageBufferAttribute(this.cullStatsArray, 1);
    const cullStatsAtomicNode = storage(
      this.cullStatsAttr,
      'uint',
    ).toAtomic() as unknown as StorageBufferNode<'uint'>;

    this.placeholderHiZFar = createPlaceholderHiZFarTexture();
    const uHiZFarTexNode = textureLoad(this.placeholderHiZFar);
    uHiZFarTexNode.mergeable = false;
    this.uHiZFarTexNode = uHiZFarTexNode;

    const indirectAtomicNode = storage(
      this.indirectAttr,
      'uint',
    ).toAtomic() as unknown as StorageBufferNode<'uint'>;

    const uActiveSlotsNode = this.uActiveSlots as unknown as Node<'uint'>;
    const uTotalInstancesNode = this.uTotalInstances as unknown as Node<'uint'>;
    const uCurrViewMatNode = this.uCurrViewMatrix as unknown as Node<'mat4'>;
    const uCurrProjMatNode = this.uCurrProjMatrix as unknown as Node<'mat4'>;
    const uCamNearNode = this.uCameraNear as unknown as Node<'float'>;
    const uHiZSizeNode = this.uHiZSize as unknown as Node<'uvec2'>;
    const uHiZMaxMipNode = this.uHiZMaxMip as unknown as Node<'uint'>;
    const uIsRevZNode = this.uIsReversedDepth as unknown as Node<'uint'>;
    const uHiZEnabledNode = this.uHiZEnabled as unknown as Node<'uint'>;
    const instanceSsboRead = storageRes.ssboNode!;

    const resetFn = Fn(() => {
      const slot = globalId.x.toConst();
      If(slot.equal(uint(0)), () => {
        atomicStore(cullStatsAtomicNode.element(uint(0)), uint(0));
        atomicStore(cullStatsAtomicNode.element(uint(1)), uint(0));
        atomicStore(cullStatsAtomicNode.element(uint(2)), uint(0));
      });
      If(slot.lessThan(uActiveSlotsNode), () => {
        const meta = slotDrawMetaReadNode.element(slot).toConst();
        const baseWord = slot.mul(uint(INDIRECT_DRAW_WORDS_PER_SLOT)).toConst();
        atomicStore(indirectAtomicNode.element(baseWord), meta.x);
        atomicStore(indirectAtomicNode.element(baseWord.add(uint(1))), uint(0));
        atomicStore(indirectAtomicNode.element(baseWord.add(uint(2))), meta.y);
        atomicStore(indirectAtomicNode.element(baseWord.add(uint(3))), uint(0));
        atomicStore(indirectAtomicNode.element(baseWord.add(uint(4))), uint(0));
      });
    });

    const resetNode = (
      resetFn() as unknown as { computeKernel: (ws: number[]) => ComputeNode }
    ).computeKernel([64, 1, 1]);
    resetNode.setName('CohortIndirectReset');
    this.resetComputeNode = resetNode;

    const cullFn = Fn(() => {
      const gid = globalId.x.toConst();
      If(gid.lessThan(uTotalInstancesNode), () => {
        const lo = uint(0).toVar();
        const hi = uActiveSlotsNode.sub(uint(1)).toVar();
        Loop(uint(8), () => {
          If(lo.lessThan(hi), () => {
            const mid = lo.add(hi).shiftRight(uint(1)).toConst();
            const midEnd = slotRangesReadNode.element(mid).y;
            If(gid.lessThan(midEnd), () => {
              hi.assign(mid);
            }).Else(() => {
              lo.assign(mid.add(uint(1)));
            });
          });
        });

        const slot = lo.toConst();
        const sRange = slotRangesReadNode.element(slot).toConst();
        const sMeta = slotDrawMetaReadNode.element(slot).toConst();
        const localIdx = gid.sub(sRange.x).toConst();
        const arenaIdx = sRange.z.add(localIdx).toConst();

        const posScale = instanceSsboRead.element(arenaIdx.mul(uint(2))).toConst();
        const worldCenter = posScale.xyz;
        const worldRadius = (uintBitsToFloat(sMeta.z) as unknown as Node<'float'>)
          .mul(abs(posScale.w))
          .toConst();
        const negR = worldRadius.negate().toConst();

        const p0 = this.uFrustumPlanes.element(uint(0));
        const p1 = this.uFrustumPlanes.element(uint(1));
        const p2 = this.uFrustumPlanes.element(uint(2));
        const p3 = this.uFrustumPlanes.element(uint(3));
        const p4 = this.uFrustumPlanes.element(uint(4));
        const p5 = this.uFrustumPlanes.element(uint(5));

        const frustumVisible = dot(p0.xyz, worldCenter).add(p0.w).greaterThanEqual(negR)
          .and(dot(p1.xyz, worldCenter).add(p1.w).greaterThanEqual(negR))
          .and(dot(p2.xyz, worldCenter).add(p2.w).greaterThanEqual(negR))
          .and(dot(p3.xyz, worldCenter).add(p3.w).greaterThanEqual(negR))
          .and(dot(p4.xyz, worldCenter).add(p4.w).greaterThanEqual(negR))
          .and(dot(p5.xyz, worldCenter).add(p5.w).greaterThanEqual(negR));

        If(frustumVisible, () => {
          atomicAdd(cullStatsAtomicNode.element(uint(1)), uint(1));
          const hiZKeep = bool(true).toVar();

          If(uHiZEnabledNode.notEqual(uint(0)).and(sMeta.w.notEqual(uint(0))), () => {
            const vC = uCurrViewMatNode.mul(vec4(worldCenter, float(1.0))).xyz.toConst();
            const d = vC.z.negate().toConst();
            const nearGuard = d
              .sub(worldRadius)
              .lessThanEqual(uCamNearNode.mul(1.05))
              .or(length(vC).lessThanEqual(worldRadius.mul(1.05)));

            If(nearGuard.not(), () => {
              const r2 = worldRadius.mul(worldRadius).toConst();
              const d2 = d.mul(d).toConst();
              const invDenom = float(1.0).div(max(float(1e-8), d2.sub(r2))).toConst();
              const tx = sqrt(max(float(1e-8), vC.x.mul(vC.x).add(d2).sub(r2))).toConst();
              const ty = sqrt(max(float(1e-8), vC.y.mul(vC.y).add(d2).sub(r2))).toConst();

              const slopeMinX = vC.x.mul(d).sub(worldRadius.mul(tx)).mul(invDenom).toConst();
              const slopeMaxX = vC.x.mul(d).add(worldRadius.mul(tx)).mul(invDenom).toConst();
              const slopeMinY = vC.y.mul(d).sub(worldRadius.mul(ty)).mul(invDenom).toConst();
              const slopeMaxY = vC.y.mul(d).add(worldRadius.mul(ty)).mul(invDenom).toConst();

              const clipMinXY = uCurrProjMatNode
                .mul(vec4(slopeMinX, slopeMinY, float(-1.0), float(0.0)))
                .toConst();
              const clipMaxXY = uCurrProjMatNode
                .mul(vec4(slopeMaxX, slopeMaxY, float(-1.0), float(0.0)))
                .toConst();
              const minW = max(clipMinXY.w, float(1e-6));
              const maxW = max(clipMaxXY.w, float(1e-6));
              const ndcMinX = clipMinXY.x.div(minW);
              const ndcMaxX = clipMaxXY.x.div(maxW);
              const ndcMinY = clipMinXY.y.div(minW);
              const ndcMaxY = clipMaxXY.y.div(maxW);

              const u0 = clamp(ndcMinX.mul(0.5).add(0.5), float(0.0), float(1.0)).toConst();
              const u1 = clamp(ndcMaxX.mul(0.5).add(0.5), float(0.0), float(1.0)).toConst();
              const v0 = clamp(float(0.5).sub(ndcMaxY.mul(0.5)), float(0.0), float(1.0)).toConst();
              const v1 = clamp(float(0.5).sub(ndcMinY.mul(0.5)), float(0.0), float(1.0)).toConst();

              const hiZSizeF = vec2(uHiZSizeNode).toConst();
              const rectPx = vec2(u1.sub(u0), v1.sub(v0)).mul(hiZSizeF).toConst();
              const maxSpanPx = max(rectPx.x, rectPx.y).toConst();
              const mipF = clamp(
                ceil(log2(max(float(1.0), maxSpanPx))),
                float(0.0),
                float(uHiZMaxMipNode),
              ).toConst();
              const mipI = int(mipF).toConst();

              const mipU = maxUintNode(uint(1), uHiZSizeNode.x.shiftRight(uint(mipI))).toConst();
              const mipV = maxUintNode(uint(1), uHiZSizeNode.y.shiftRight(uint(mipI))).toConst();
              const maxCoordX = int(mipU).sub(int(1)).toConst();
              const maxCoordY = int(mipV).sub(int(1)).toConst();

              const x0 = clampIntNode(int(floor(u0.mul(float(mipU)))), int(0), maxCoordX).toConst();
              const x1 = clampIntNode(int(floor(u1.mul(float(mipU)))), int(0), maxCoordX).toConst();
              const y0 = clampIntNode(int(floor(v0.mul(float(mipV)))), int(0), maxCoordY).toConst();
              const y1 = clampIntNode(int(floor(v1.mul(float(mipV)))), int(0), maxCoordY).toConst();

              const d00 = textureLoad(uHiZFarTexNode, ivec2(x0, y0), mipF).r;
              const d10 = textureLoad(uHiZFarTexNode, ivec2(x1, y0), mipF).r;
              const d01 = textureLoad(uHiZFarTexNode, ivec2(x0, y1), mipF).r;
              const d11 = textureLoad(uHiZFarTexNode, ivec2(x1, y1), mipF).r;

              const dClosest = d.sub(worldRadius).toConst();
              const clipClosest = uCurrProjMatNode
                .mul(vec4(float(0.0), float(0.0), dClosest.negate(), float(1.0)))
                .toConst();
              const zSphereClosest = clipClosest.z.div(max(clipClosest.w, float(1e-6))).toConst();

              const isRevZ = uIsRevZNode.notEqual(uint(0));
              const tileFarRev = min(min(d00, d10), min(d01, d11));
              const tileFarStd = max(max(d00, d10), max(d01, d11));

              const occluded = isRevZ
                .and(zSphereClosest.lessThan(tileFarRev.sub(float(1e-6))))
                .or(isRevZ.not().and(zSphereClosest.greaterThan(tileFarStd.add(float(1e-6)))));
              If(occluded, () => {
                hiZKeep.assign(bool(false));
              });
            });
          });

          If(hiZKeep, () => {
            atomicAdd(cullStatsAtomicNode.element(uint(2)), uint(1));
            const outLocal = atomicAdd(
              indirectAtomicNode.element(
                slot.mul(uint(INDIRECT_DRAW_WORDS_PER_SLOT)).add(uint(1)),
              ),
              uint(1),
            ).toConst();
            visibleIndicesWriteNode.element(sRange.w.add(outLocal)).assign(arenaIdx);
          }).Else(() => {
            atomicAdd(cullStatsAtomicNode.element(uint(0)), uint(1));
          });
        });
      });
    });

    const cullNode = (
      cullFn() as unknown as { computeKernel: (ws: number[]) => ComputeNode }
    ).computeKernel([64, 1, 1]);
    cullNode.setName('CohortIndirectFrustumHiZCull');
    this.cullComputeNode = cullNode;
  }

  public get binding(): CohortIndirectBinding | null {
    if (!this.isSupported || !this.visibleIndicesReadNode) return null;
    return { visibleIndicesReadNode: this.visibleIndicesReadNode };
  }

  public get currentActiveSlotCount(): number {
    return this.activeSlotCount;
  }

  public get currentTotalInputInstances(): number {
    return this.totalInputInstances;
  }

  public get dispatchCount(): number {
    return this.totalDispatches;
  }

  public get occludedInstances(): number {
    return this.hiZActiveLastDispatch ? this.lastOccludedInstances : 0;
  }

  public get isHiZActive(): boolean {
    return this.hiZActiveLastDispatch;
  }

  public get enableHiZOcclusion(): boolean | 'auto' {
    return this.enableHiZOcclusionMode;
  }

  public get hiZMinInstances(): number {
    return this.hiZMinInstancesCount;
  }

  public setHiZOptions(options: {
    readonly enableHiZOcclusion?: boolean | 'auto';
    readonly hiZMinInstances?: number;
  }): void {
    if (options.enableHiZOcclusion !== undefined) {
      this.enableHiZOcclusionMode = options.enableHiZOcclusion;
    }
    if (options.hiZMinInstances !== undefined && Number.isFinite(options.hiZMinInstances)) {
      this.hiZMinInstancesCount = Math.max(1, Math.floor(options.hiZMinInstances));
    }
  }

  public setHiZPyramidView(view: SharedHiZPyramidView | null): void {
    this.activeHiZView = view;
  }

  public getVramBytes(): number {
    if (!this.isSupported) return 0;
    return (
      (this.indirectArray?.byteLength ?? 0) +
      (this.visibleIndicesArray?.byteLength ?? 0) +
      (this.slotRangesU32?.byteLength ?? 0) +
      (this.slotDrawMetaU32?.byteLength ?? 0) +
      (this.cullStatsArray?.byteLength ?? 0)
    );
  }

  public beginFrame(): void {
    this.activeSlotCount = 0;
    this.totalInputInstances = 0;
    this.hasAnyHiZSlot = false;
  }

  /**
   * Registers an active bucket range `[firstInstance .. firstInstance + instanceCount)` for
   * GPU secondary frustum + Hi-Z culling and binds `geometry.setIndirect(indirectAttr, slot * 20)`.
   */
  public enqueueSlot(
    shell: CohortShellHandle,
    firstInstance: number,
    instanceCount: number,
    boundingRadius: number,
  ): { slot: number; visibleBase: number } | null {
    if (
      !this.isSupported ||
      !this.indirectAttr ||
      !this.slotRangesU32 ||
      !this.slotDrawMetaU32 ||
      instanceCount <= 0
    ) {
      return null;
    }

    const slot = this.activeSlotCount;
    if (slot >= this.maxSlots || this.totalInputInstances + instanceCount > this.maxInstances) {
      return null;
    }

    const geom = shell.instancedGeometry;
    const posAttr = geom.getAttribute('position');
    const totalCount = geom.index ? geom.index.count : posAttr ? posAttr.count : 0;
    if (totalCount <= 0) {
      return null;
    }

    const firstVertex = Math.max(0, Math.min(totalCount, geom.drawRange.start));
    const drawCount =
      geom.drawRange.count === Infinity
        ? totalCount - firstVertex
        : Math.max(0, Math.min(totalCount - firstVertex, geom.drawRange.count));

    const threadStart = this.totalInputInstances;
    const threadEnd = threadStart + instanceCount;
    const visibleBase = threadStart;
    const useHiZForSlot = instanceCount >= this.hiZMinInstancesCount;
    if (useHiZForSlot) {
      this.hasAnyHiZSlot = true;
    }

    const rBase = slot * 4;
    this.slotRangesU32[rBase] = threadStart;
    this.slotRangesU32[rBase + 1] = threadEnd;
    this.slotRangesU32[rBase + 2] = firstInstance >>> 0;
    this.slotRangesU32[rBase + 3] = visibleBase;

    this.slotDrawMetaU32[rBase] = drawCount >>> 0;
    this.slotDrawMetaU32[rBase + 1] = firstVertex >>> 0;
    this.slotDrawMetaU32[rBase + 2] = floatToU32Bits(Math.max(0.05, boundingRadius));
    this.slotDrawMetaU32[rBase + 3] = useHiZForSlot ? 1 : 0;

    if (this.indirectArray) {
      const iBase = slot * INDIRECT_DRAW_WORDS_PER_SLOT;
      this.indirectArray[iBase] = drawCount >>> 0;
      this.indirectArray[iBase + 1] = 0;
      this.indirectArray[iBase + 2] = firstVertex >>> 0;
      this.indirectArray[iBase + 3] = 0;
      this.indirectArray[iBase + 4] = 0;
    }

    geom.setIndirect(
      this.indirectAttr,
      slot * INDIRECT_DRAW_WORDS_PER_SLOT * Uint32Array.BYTES_PER_ELEMENT,
    );
    if (shell.uVisibleBase) {
      shell.uVisibleBase.value = visibleBase;
    }

    this.activeSlotCount = slot + 1;
    this.totalInputInstances = threadEnd;
    return { slot, visibleBase };
  }

  /**
   * Non-blocking async GPU readback of `[occluded, frustumPassed, survived]` counters from
   * `cullStatsAttr` (updates `occludedInstances` with 1-frame latency without stalling).
   */
  public async readbackCullStatsAsync(
    renderer: WebGPURenderer | null,
  ): Promise<{ readonly occluded: number; readonly frustumPassed: number; readonly survived: number } | null> {
    if (!this.isSupported || !this.cullStatsAttr || !renderer || this.readbackInFlight) {
      return null;
    }
    const rInternal = renderer as unknown as {
      backend?: {
        device?: GPUDevice;
        get?: (attr: unknown) => { buffer?: GPUBuffer } | undefined;
      };
    };
    const device = rInternal.backend?.device;
    const srcGpuBuffer = rInternal.backend?.get?.(this.cullStatsAttr)?.buffer;
    if (
      !device ||
      !srcGpuBuffer ||
      typeof device.createBuffer !== 'function' ||
      typeof device.createCommandEncoder !== 'function'
    ) {
      return null;
    }

    if (!this.readbackStagingBuffer) {
      const mapRead = typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.MAP_READ : 0x0001;
      const copyDst = typeof GPUBufferUsage !== 'undefined' ? GPUBufferUsage.COPY_DST : 0x0008;
      this.readbackStagingBuffer = device.createBuffer({
        label: 'CohortIndirectCullStatsReadback',
        size: 16,
        usage: mapRead | copyDst,
      });
    }

    this.readbackInFlight = true;
    try {
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(srcGpuBuffer, 0, this.readbackStagingBuffer, 0, 16);
      device.queue.submit([encoder.finish()]);
      const readMode = typeof GPUMapMode !== 'undefined' ? GPUMapMode.READ : 0x0001;
      await this.readbackStagingBuffer.mapAsync(readMode, 0, 16);
      const mapped = this.readbackStagingBuffer.getMappedRange(0, 16);
      const u32 = new Uint32Array(mapped);
      const occluded = u32[0] ?? 0;
      const frustumPassed = u32[1] ?? 0;
      const survived = u32[2] ?? 0;
      this.readbackStagingBuffer.unmap();
      this.lastOccludedInstances = occluded;
      return { occluded, frustumPassed, survived };
    } catch {
      return null;
    } finally {
      this.readbackInFlight = false;
    }
  }

  /** Dispatches reset + frustum-cull + optional Hi-Z occlusion compaction compute passes. */
  public dispatch(
    camera: THREE.Camera,
    renderer: WebGPURenderer | null,
    hiZViewOverride?: SharedHiZPyramidView | null,
  ): IndirectCullStats {
    if (
      !this.isSupported ||
      this.activeSlotCount === 0 ||
      this.totalInputInstances === 0
    ) {
      this.hiZActiveLastDispatch = false;
      this.lastOccludedInstances = 0;
      return { activeSlots: 0, totalInputInstances: 0, dispatches: 0, occludedInstances: 0 };
    }

    extractFrustumPlanes6(camera, this.frustumPlaneVec4s);
    (this.uActiveSlots as unknown as { value: number }).value = this.activeSlotCount;
    (this.uTotalInstances as unknown as { value: number }).value = this.totalInputInstances;

    const hiZView = hiZViewOverride !== undefined ? hiZViewOverride : this.activeHiZView;
    const hiZFarTex = hiZView
      ? hiZView.isPackedDual && hiZView.packedDualTexture
        ? hiZView.packedDualTexture
        : hiZView.hiZFar
      : null;
    const isOrtho =
      (camera as unknown as { isOrthographicCamera?: boolean }).isOrthographicCamera === true ||
      isOrthographicProjMatrix(camera.projectionMatrix);

    const hiZAllowed = Boolean(
      this.enableHiZOcclusionMode !== false &&
        !isOrtho &&
        hiZView !== null &&
        hiZFarTex !== null &&
        hiZView.width > 0 &&
        hiZView.height > 0 &&
        hiZView.mipCount > 0 &&
        this.hasAnyHiZSlot &&
        this.uHiZFarTexNode !== null,
    );

    this.hiZActiveLastDispatch = hiZAllowed;
    if (hiZAllowed && hiZView && hiZFarTex && this.uHiZFarTexNode) {
      if (this.uHiZFarTexNode.value !== hiZFarTex) {
        this.uHiZFarTexNode.value = hiZFarTex;
      }
      const camNear =
        'near' in camera && typeof (camera as { near?: unknown }).near === 'number'
          ? Math.max(1e-4, (camera as THREE.PerspectiveCamera).near)
          : 0.1;
      const isRevZ =
        hiZView.reversedDepthBuffer ??
        ((camera as unknown as { reversedDepth?: boolean }).reversedDepth === true);

      (this.uCurrViewMatrix as unknown as { value: THREE.Matrix4 }).value.copy(
        camera.matrixWorldInverse,
      );
      (this.uCurrProjMatrix as unknown as { value: THREE.Matrix4 }).value.copy(
        camera.projectionMatrix,
      );
      (this.uCameraNear as unknown as { value: number }).value = camNear;
      (this.uHiZSize as unknown as { value: THREE.Vector2 }).value.set(
        hiZView.width,
        hiZView.height,
      );
      (this.uHiZMaxMip as unknown as { value: number }).value = Math.max(
        0,
        hiZView.mipCount - 1,
      );
      (this.uIsReversedDepth as unknown as { value: number }).value = isRevZ ? 1 : 0;
      (this.uHiZEnabled as unknown as { value: number }).value = 1;
    } else {
      (this.uHiZEnabled as unknown as { value: number }).value = 0;
      this.lastOccludedInstances = 0;
    }

    if (this.slotRangesAttr) {
      this.slotRangesAttr.clearUpdateRanges();
      this.slotRangesAttr.addUpdateRange(0, this.activeSlotCount * 4);
      this.slotRangesAttr.needsUpdate = true;
    }
    if (this.slotDrawMetaAttr) {
      this.slotDrawMetaAttr.clearUpdateRanges();
      this.slotDrawMetaAttr.addUpdateRange(0, this.activeSlotCount * 4);
      this.slotDrawMetaAttr.needsUpdate = true;
    }

    let dispatches = 0;
    if (
      renderer &&
      typeof (renderer as unknown as { compute?: unknown }).compute === 'function' &&
      this.resetComputeNode &&
      this.cullComputeNode
    ) {
      const resetGroups = Math.max(1, Math.ceil(this.activeSlotCount / 64));
      const cullGroups = Math.max(1, Math.ceil(this.totalInputInstances / 64));
      renderer.compute(this.resetComputeNode, [resetGroups, 1, 1]);
      renderer.compute(this.cullComputeNode, [cullGroups, 1, 1]);
      dispatches = 2;
      this.totalDispatches += 2;
      if (hiZAllowed) {
        void this.readbackCullStatsAsync(renderer);
      }
    }

    return {
      activeSlots: this.activeSlotCount,
      totalInputInstances: this.totalInputInstances,
      dispatches,
      occludedInstances: hiZAllowed ? this.lastOccludedInstances : 0,
    };
  }

  public dispose(): void {
    this.resetComputeNode?.dispose();
    this.cullComputeNode?.dispose();
    this.placeholderHiZFar?.dispose();
    this.readbackStagingBuffer?.destroy?.();
    this.readbackStagingBuffer = null;
  }
}

export interface CohortEntityHistoryReadNodes {
  readonly entityHistoryReadNode: StorageBufferNode<'uvec4'>;
  readonly entityMetaReadNode: StorageBufferNode<'uint'>;
  readonly uFrameIndex: Node<'uint'>;
  readonly uHistoryValid: Node<'uint'>;
  readonly maxEntities: number;
}

export interface CohortEntityHistoryOptions {
  readonly maxEntities?: number;
  readonly maxInstances?: number;
}

export interface EntityHistoryCpuInput {
  readonly entityIndex: number;
  readonly poseEpoch: number;
  readonly currPosScale: readonly [number, number, number, number];
  readonly currRotQuat: readonly [number, number, number, number];
  readonly currClipPhaseA?: number;
  readonly currClipBlendB?: number;
  readonly frameIndex: number;
  readonly historyValid?: boolean;
}

export interface EntityHistoryCpuSlot {
  prevPosScale: [number, number, number, number];
  prevRotQuat: [number, number, number, number];
  prevClipPhaseA: number;
  prevClipBlendB: number;
  epochTag: number;
  frameIndex: number;
}

export interface EntityHistoryCpuEvalResult {
  readonly usedHistory: boolean;
  readonly prevPosScale: readonly [number, number, number, number];
  readonly prevRotQuat: readonly [number, number, number, number];
  readonly prevClipPhaseA: number;
  readonly prevClipBlendB: number;
}

/**
 * Pure CPU reference of `CohortEntityHistorySystem` history validation matching the vertex stage:
 * returns `t-1` pose & VAT phase iff `historyValid && frameIndex > 0 && prevEpochTag === (poseEpoch | 0x80000000) && prevFrame === frameIndex - 1`,
 * otherwise falling back to current pose (`0` velocity streak on spawn/despawn/teleport/re-entry).
 */
export function evaluateEntityHistoryMotionCpu(
  historyMap: ReadonlyMap<number, EntityHistoryCpuSlot>,
  input: EntityHistoryCpuInput,
): EntityHistoryCpuEvalResult {
  const historyValid = input.historyValid ?? true;
  const expectedTag = ((input.poseEpoch & 0xffff) | COHORT_HISTORY_VALID_BIT) >>> 0;
  const prevSlot =
    historyValid && input.frameIndex > 0 && input.entityIndex >= 0
      ? historyMap.get(input.entityIndex)
      : undefined;

  if (
    prevSlot &&
    prevSlot.epochTag === expectedTag &&
    prevSlot.frameIndex === input.frameIndex - 1
  ) {
    return {
      usedHistory: true,
      prevPosScale: prevSlot.prevPosScale,
      prevRotQuat: prevSlot.prevRotQuat,
      prevClipPhaseA: prevSlot.prevClipPhaseA,
      prevClipBlendB: prevSlot.prevClipBlendB,
    };
  }

  return {
    usedHistory: false,
    prevPosScale: input.currPosScale,
    prevRotQuat: input.currRotQuat,
    prevClipPhaseA: input.currClipPhaseA ?? 0,
    prevClipBlendB: input.currClipBlendB ?? 0,
  };
}

/** Returns resident GPU VRAM bytes used by `historySystem` (`0` when unallocated or null). */
export function getCohortHistoryVramBytes(
  historySystem?: CohortEntityHistorySystem | null,
): number {
  return historySystem ? historySystem.getCohortHistoryVramBytes() : 0;
}

/**
 * F1 WebGPU-only lazy GPU `entityHistory` SSBO (`51,200 * 48 B = 2.34 MiB`) + `entityMeta` SSBO
 * (`65,536 * 4 B = 256 KiB`) and post-render scatter compute kernel.
 *
 * - Allocates **0 B** when WebGPU TAA/TAAU is inactive (WebGL 2, mobile, or TAA-off).
 * - Iterates ALL `0..visibleInstanceCount` Wasm compacted slots (NOT Hi-Z `visibleIndices`) so
 *   temporarily Hi-Z-occluded entities retain valid `t-1` poses upon re-emerging.
 */
export class CohortEntityHistorySystem {
  public readonly isSupported: boolean;
  public readonly maxEntities: number;
  public readonly maxInstances: number;

  public readonly uFrameIndex: UniformNode<number>;
  public readonly uHistoryValid: UniformNode<number>;
  public readonly uScatterVisibleCount: UniformNode<number>;
  public readonly uScatterFrameIndex: UniformNode<number>;
  public readonly uScatterAnimFirst: UniformNode<number>;
  public readonly uScatterAnimCount: UniformNode<number>;

  private readonly storageRes: DualTierStorageResources;
  private readonly animStorageRes: DualTierAnimStorageResources | null;

  private entityHistoryU32: Uint32Array | null = null;
  private entityHistoryAttrInternal: StorageBufferAttribute | null = null;
  private entityHistoryReadNodeInternal: StorageBufferNode<'uvec4'> | null = null;
  private entityHistoryWriteNodeInternal: StorageBufferNode<'uvec4'> | null = null;

  private entityMetaU32: Uint32Array | null = null;
  private entityMetaAttrInternal: StorageBufferAttribute | null = null;
  private entityMetaReadNodeInternal: StorageBufferNode<'uint'> | null = null;

  private scatterComputeNodeInternal: ComputeNode | null = null;

  private enabledFlag = false;
  private allocatedFlag = false;
  private historyResetPending = false;
  private totalScatterDispatches = 0;
  private disposed = false;

  constructor(
    storageRes: DualTierStorageResources,
    animStorageRes?: DualTierAnimStorageResources | null,
    options?: CohortEntityHistoryOptions,
  ) {
    this.storageRes = storageRes;
    this.animStorageRes = animStorageRes ?? null;
    this.isSupported = Boolean(storageRes.isWebGPU && storageRes.ssboNode !== null);
    this.maxEntities = Math.max(
      1,
      Math.floor(options?.maxEntities ?? COHORT_ENTITY_HISTORY_MAX_ENTITIES),
    );
    this.maxInstances = Math.max(
      1,
      Math.floor(options?.maxInstances ?? COHORT_ENTITY_META_MAX_ENTRIES),
    );

    this.uFrameIndex = uniform(0, 'uint') as unknown as UniformNode<number>;
    this.uHistoryValid = uniform(0, 'uint') as unknown as UniformNode<number>;
    this.uScatterVisibleCount = uniform(0, 'uint') as unknown as UniformNode<number>;
    this.uScatterFrameIndex = uniform(0, 'uint') as unknown as UniformNode<number>;
    this.uScatterAnimFirst = uniform(0, 'uint') as unknown as UniformNode<number>;
    this.uScatterAnimCount = uniform(0, 'uint') as unknown as UniformNode<number>;
  }

  public get isAllocated(): boolean {
    return this.allocatedFlag;
  }

  public get isEnabled(): boolean {
    return this.enabledFlag;
  }

  public get dispatchCount(): number {
    return this.totalScatterDispatches;
  }

  public get entityHistoryAttr(): StorageBufferAttribute | null {
    return this.entityHistoryAttrInternal;
  }

  public get entityMetaAttr(): StorageBufferAttribute | null {
    return this.entityMetaAttrInternal;
  }

  public get scatterComputeNode(): ComputeNode | null {
    return this.scatterComputeNodeInternal;
  }

  /** Enables or disables WebGPU TAA cohort history tracking, freeing VRAM immediately when off. */
  public setEnabled(enabled: boolean): boolean {
    if (this.disposed || !this.isSupported) {
      this.enabledFlag = false;
      return false;
    }
    this.enabledFlag = Boolean(enabled);
    if (this.enabledFlag) {
      this.ensureAllocated();
      this.historyResetPending = true;
      (this.uHistoryValid as unknown as { value: number }).value = 0;
    } else {
      this.releaseGpuBuffers();
    }
    return this.enabledFlag;
  }

  /**
   * Lazily allocates `entityHistory` (`51,200 * 48 B = 2.34 MiB`) and `entityMeta` (`65,536 * 4 B = 256 KiB`)
   * SSBOs + scatter compute node strictly on WebGPU.
   */
  public ensureAllocated(): boolean {
    if (this.disposed || !this.isSupported || !this.storageRes.ssboNode) {
      return false;
    }
    if (this.allocatedFlag) {
      return true;
    }

    const historyWords = this.maxEntities * COHORT_ENTITY_HISTORY_STRIDE_WORDS;
    this.entityHistoryU32 = new Uint32Array(historyWords);
    this.entityHistoryAttrInternal = new StorageBufferAttribute(this.entityHistoryU32, 4);
    this.entityHistoryReadNodeInternal = storage(
      this.entityHistoryAttrInternal,
      'uvec4',
    ).toReadOnly() as unknown as StorageBufferNode<'uvec4'>;
    this.entityHistoryWriteNodeInternal = storage(
      this.entityHistoryAttrInternal,
      'uvec4',
    ) as unknown as StorageBufferNode<'uvec4'>;

    this.entityMetaU32 = new Uint32Array(this.maxInstances);
    this.entityMetaAttrInternal = new StorageBufferAttribute(this.entityMetaU32, 1);
    this.entityMetaReadNodeInternal = storage(
      this.entityMetaAttrInternal,
      'uint',
    ).toReadOnly() as unknown as StorageBufferNode<'uint'>;

    const uVisibleCountNode = this.uScatterVisibleCount as unknown as Node<'uint'>;
    const uScatterFrameNode = this.uScatterFrameIndex as unknown as Node<'uint'>;
    const uAnimFirstNode = this.uScatterAnimFirst as unknown as Node<'uint'>;
    const uAnimCountNode = this.uScatterAnimCount as unknown as Node<'uint'>;
    const instancesSsboRead = this.storageRes.ssboNode;
    const animSsboRead =
      this.animStorageRes?.isWebGPU && this.animStorageRes.ssboNode !== null
        ? this.animStorageRes.ssboNode
        : null;
    const entityMetaRead = this.entityMetaReadNodeInternal;
    const entityHistoryWrite = this.entityHistoryWriteNodeInternal;
    const maxEntities = this.maxEntities;

    const scatterFn = Fn(() => {
      const gid = globalId.x.toConst();
      If(gid.lessThan(uVisibleCountNode), () => {
        const metaWord = entityMetaRead.element(gid).toConst();
        const entityIdx = metaWord.bitAnd(uint(RENDER_ENTITY_META_INDEX_MASK)).toConst();
        const currEpoch = metaWord.shiftRight(uint(RENDER_ENTITY_META_EPOCH_SHIFT)).toConst();

        If(entityIdx.lessThan(uint(maxEntities)), () => {
          const baseInstTexel = gid.mul(uint(2)).toConst();
          const posScale = instancesSsboRead.element(baseInstTexel).toConst();
          const rotQuat = instancesSsboRead.element(baseInstTexel.add(uint(1))).toConst();

          const phaseBits = uint(0).toVar();
          const blendBits = uint(0).toVar();
          if (animSsboRead) {
            const hasAnim = uAnimCountNode
              .greaterThan(uint(0))
              .and(gid.greaterThanEqual(uAnimFirstNode))
              .and(gid.sub(uAnimFirstNode).lessThan(uAnimCountNode));
            If(hasAnim, () => {
              const animRec = animSsboRead.element(gid.sub(uAnimFirstNode)).toConst();
              phaseBits.assign(floatBitsToUint(animRec.x) as unknown as Node<'uint'>);
              blendBits.assign(floatBitsToUint(animRec.y) as unknown as Node<'uint'>);
            });
          }

          const outBase = entityIdx.mul(uint(3)).toConst();
          entityHistoryWrite
            .element(outBase)
            .assign(floatBitsToUint(posScale) as unknown as Node<'uvec4'>);
          entityHistoryWrite
            .element(outBase.add(uint(1)))
            .assign(floatBitsToUint(rotQuat) as unknown as Node<'uvec4'>);
          entityHistoryWrite
            .element(outBase.add(uint(2)))
            .assign(
              uvec4(
                phaseBits,
                blendBits,
                currEpoch.bitOr(uint(COHORT_HISTORY_VALID_BIT)),
                uScatterFrameNode,
              ),
            );
        });
      });
    });

    const scatterNode = (
      scatterFn() as unknown as { computeKernel: (ws: number[]) => ComputeNode }
    ).computeKernel([64, 1, 1]);
    scatterNode.setName('CohortEntityHistoryScatter');
    this.scatterComputeNodeInternal = scatterNode;
    this.allocatedFlag = true;
    return true;
  }

  /** Lazily binds and returns read-only TSL nodes for `mat.positionNode` `positionPrevious` lookup. */
  public acquireReadNodes(): CohortEntityHistoryReadNodes | null {
    if (!this.ensureAllocated()) return null;
    if (!this.entityHistoryReadNodeInternal || !this.entityMetaReadNodeInternal) return null;
    return {
      entityHistoryReadNode: this.entityHistoryReadNodeInternal,
      entityMetaReadNode: this.entityMetaReadNodeInternal,
      uFrameIndex: this.uFrameIndex as unknown as Node<'uint'>,
      uHistoryValid: this.uHistoryValid as unknown as Node<'uint'>,
      maxEntities: this.maxEntities,
    };
  }

  /** Updates pre-render frame uniforms (`frameIndex` & `historyValid`) before drawing frame `t`. */
  public prepareFrame(frameIndex: number, historyValid?: boolean): void {
    const safeFrame = Math.max(0, Math.floor(frameIndex)) >>> 0;
    const isValid =
      historyValid !== undefined
        ? Boolean(historyValid)
        : !this.historyResetPending && safeFrame > 0;
    this.historyResetPending = false;
    (this.uFrameIndex as unknown as { value: number }).value = safeFrame;
    (this.uHistoryValid as unknown as { value: number }).value =
      this.enabledFlag && this.allocatedFlag && isValid ? 1 : 0;
  }

  /** Invalidates `t-1` entity history on the upcoming frame (zero velocity streak). */
  public resetHistory(): void {
    this.historyResetPending = true;
    (this.uHistoryValid as unknown as { value: number }).value = 0;
  }

  /** Clears CPU/GPU `entityHistory` SSBO contents to zero and invalidates the current frame. */
  public clearHistory(): void {
    this.resetHistory();
    if (this.entityHistoryU32 && this.entityHistoryAttrInternal) {
      this.entityHistoryU32.fill(0);
      this.entityHistoryAttrInternal.clearUpdateRanges();
      this.entityHistoryAttrInternal.needsUpdate = true;
    }
  }

  /**
   * Dispatches post-render `entityHistory` scatter across ALL `0..visibleInstanceCount` Wasm
   * compacted slots (`0` dispatches when WebGPU TAA is inactive or `visibleInstanceCount <= 0`).
   */
  public dispatchEntityHistoryScatter(
    renderer: WebGPURenderer | null,
    visibleInstanceCount: number,
    frameIndex: number,
    animFirstInstance = 0,
    animInstanceCount = 0,
  ): number {
    if (
      this.disposed ||
      !this.isSupported ||
      !this.enabledFlag ||
      !renderer ||
      visibleInstanceCount <= 0
    ) {
      return 0;
    }

    if (!this.ensureAllocated() || !this.scatterComputeNodeInternal) {
      return 0;
    }

    const safeVisible = Math.min(
      this.maxInstances,
      Math.max(0, Math.floor(visibleInstanceCount)),
    ) >>> 0;
    if (safeVisible === 0) return 0;

    (this.uScatterVisibleCount as unknown as { value: number }).value = safeVisible;
    (this.uScatterFrameIndex as unknown as { value: number }).value =
      Math.max(0, Math.floor(frameIndex)) >>> 0;
    (this.uScatterAnimFirst as unknown as { value: number }).value =
      Math.max(0, Math.floor(animFirstInstance)) >>> 0;
    (this.uScatterAnimCount as unknown as { value: number }).value =
      Math.max(0, Math.floor(animInstanceCount)) >>> 0;

    if (typeof (renderer as unknown as { compute?: unknown }).compute === 'function') {
      const groups = Math.max(1, Math.ceil(safeVisible / 64));
      renderer.compute(this.scatterComputeNodeInternal, [groups, 1, 1]);
      this.totalScatterDispatches += 1;
      return 1;
    }

    return 0;
  }

  public getEntityHistoryBufferBytes(): number {
    if (!this.allocatedFlag || !this.entityHistoryAttrInternal) return 0;
    return this.entityHistoryAttrInternal.array.byteLength;
  }

  public getEntityMetaBufferBytes(): number {
    if (!this.allocatedFlag || !this.entityMetaAttrInternal) return 0;
    return this.entityMetaAttrInternal.array.byteLength;
  }

  /** Returns total GPU VRAM bytes allocated by `entityHistory` + `entityMeta` (`0 B` when inactive). */
  public getCohortHistoryVramBytes(): number {
    return this.getEntityHistoryBufferBytes() + this.getEntityMetaBufferBytes();
  }

  public getVramBytes(): number {
    return this.getCohortHistoryVramBytes();
  }

  public releaseGpuBuffers(): void {
    this.scatterComputeNodeInternal?.dispose();
    this.scatterComputeNodeInternal = null;
    this.entityHistoryReadNodeInternal = null;
    this.entityHistoryWriteNodeInternal = null;
    this.entityHistoryAttrInternal = null;
    this.entityHistoryU32 = null;
    this.entityMetaReadNodeInternal = null;
    this.entityMetaAttrInternal = null;
    this.entityMetaU32 = null;
    this.allocatedFlag = false;
    (this.uHistoryValid as unknown as { value: number }).value = 0;
  }

  public dispose(): void {
    this.disposed = true;
    this.enabledFlag = false;
    this.releaseGpuBuffers();
  }
}
