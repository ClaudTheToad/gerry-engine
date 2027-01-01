import * as THREE from 'three';
import {
  IndirectStorageBufferAttribute,
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  MeshStandardNodeMaterial,
  StorageBufferAttribute,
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
  cross,
  dot,
  float,
  globalId,
  instanceIndex,
  ivec2,
  materialColor,
  materialRoughness,
  normalLocal,
  normalMap,
  positionLocal,
  storage,
  tangentLocal,
  texture,
  textureLoad,
  uint,
  uintBitsToFloat,
  uniform,
  uniformArray,
  uv,
  varying,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import {
  RENDER_ANIM_MAX_INSTANCES,
  RENDER_ANIM_RECORD_FLOATS,
  RENDER_INSTANCE_FLOATS,
  RENDER_MAX_INSTANCES,
  RENDER_WEBGL2_TEX_HEIGHT,
  RENDER_WEBGL2_TEX_WIDTH,
} from '@gerry-engine/abi';
import type { IndirectCullStats, PbrMaterialSpec, QualityPreset } from './types.js';
import { createVatSampleNodes } from './tsl-vat.js';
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

export type CohortMaterialSpec = PbrMaterialSpec & {
  readonly visualProofMode?: boolean;
  readonly sh9Probes?: Sh9ProbeVolumeSet | null;
  readonly lodCrossFade?: IgnLodCrossFadeOptions | null;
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

  const pullInstanceRecord = (
    useIndirect: boolean,
  ): { posScale: Node<'vec4'>; rotQuat: Node<'vec4'> } => {
    const baseTexel = resolveArenaIndex(useIndirect).mul(uint(2));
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

  mat.positionNode = Fn((builder: NodeBuilder) => {
    const { posScale, rotQuat } = pullInstanceRecord(indirectEnabled);

    const nb = builder as unknown as {
      hasGeometryAttribute?: (name: string) => boolean;
    };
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

    return quatRotateTSL(rotQuat, localPos.mul(posScale.w)).add(posScale.xyz);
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

/**
 * WebGPU secondary compute frustum-culling + indirect draw compaction pass (`drawIndexedIndirect` / `drawIndirect`).
 *
 * - Pass 1 (`resetComputeNode`): zeros atomic `instanceCount` and initializes `[drawCount, 0, firstIndex, 0, 0]`
 *   for active slots inside `IndirectStorageBufferAttribute` (`5 u32`s per slot).
 * - Pass 2 (`cullComputeNode`): tests every instance in `[firstInstance .. firstInstance + count)` against
 *   the 6 camera frustum planes, atomically increments `indirect[slot * 5 + 1]`, and compacts visible
 *   arena indices into `visibleIndicesAttr` (`u32[]`).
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
  public readonly resetComputeNode: ComputeNode | null;
  public readonly cullComputeNode: ComputeNode | null;

  private readonly storageRes: DualTierStorageResources;
  private readonly indirectArray: Uint32Array | null;
  private readonly visibleIndicesArray: Uint32Array | null;
  private readonly slotRangesU32: Uint32Array | null;
  private readonly slotDrawMetaU32: Uint32Array | null;
  private readonly frustumPlaneVec4s: THREE.Vector4[] = Array.from(
    { length: 6 },
    () => new THREE.Vector4(),
  );
  private readonly uFrustumPlanes: ReturnType<typeof uniformArray<'vec4'>>;
  private readonly uActiveSlots: UniformNode<number>;
  private readonly uTotalInstances: UniformNode<number>;

  private activeSlotCount = 0;
  private totalInputInstances = 0;
  private totalDispatches = 0;

  constructor(
    storageRes: DualTierStorageResources,
    maxSlots: number = INDIRECT_DEFAULT_MAX_SLOTS,
    maxInstances: number = RENDER_MAX_INSTANCES,
  ) {
    this.storageRes = storageRes;
    this.maxSlots = Math.max(1, maxSlots);
    this.maxInstances = Math.max(1, maxInstances);
    this.isSupported = Boolean(storageRes.isWebGPU && storageRes.ssboNode !== null);

    this.uActiveSlots = uniform(0, 'uint') as unknown as UniformNode<number>;
    this.uTotalInstances = uniform(0, 'uint') as unknown as UniformNode<number>;
    this.uFrustumPlanes = uniformArray<'vec4'>(this.frustumPlaneVec4s, 'vec4');

    if (!this.isSupported) {
      this.indirectAttr = null;
      this.visibleIndicesAttr = null;
      this.visibleIndicesReadNode = null;
      this.slotRangesAttr = null;
      this.slotDrawMetaAttr = null;
      this.indirectArray = null;
      this.visibleIndicesArray = null;
      this.slotRangesU32 = null;
      this.slotDrawMetaU32 = null;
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

    const indirectAtomicNode = storage(
      this.indirectAttr,
      'uint',
    ).toAtomic() as unknown as StorageBufferNode<'uint'>;

    const uActiveSlotsNode = this.uActiveSlots as unknown as Node<'uint'>;
    const uTotalInstancesNode = this.uTotalInstances as unknown as Node<'uint'>;
    const instanceSsboRead = storageRes.ssboNode!;

    const resetFn = Fn(() => {
      const slot = globalId.x.toConst();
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

        const visible = dot(p0.xyz, worldCenter).add(p0.w).greaterThanEqual(negR)
          .and(dot(p1.xyz, worldCenter).add(p1.w).greaterThanEqual(negR))
          .and(dot(p2.xyz, worldCenter).add(p2.w).greaterThanEqual(negR))
          .and(dot(p3.xyz, worldCenter).add(p3.w).greaterThanEqual(negR))
          .and(dot(p4.xyz, worldCenter).add(p4.w).greaterThanEqual(negR))
          .and(dot(p5.xyz, worldCenter).add(p5.w).greaterThanEqual(negR));

        If(visible, () => {
          const outLocal = atomicAdd(
            indirectAtomicNode.element(
              slot.mul(uint(INDIRECT_DRAW_WORDS_PER_SLOT)).add(uint(1)),
            ),
            uint(1),
          ).toConst();
          visibleIndicesWriteNode.element(sRange.w.add(outLocal)).assign(arenaIdx);
        });
      });
    });

    const cullNode = (
      cullFn() as unknown as { computeKernel: (ws: number[]) => ComputeNode }
    ).computeKernel([64, 1, 1]);
    cullNode.setName('CohortIndirectFrustumCull');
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

  public getVramBytes(): number {
    if (!this.isSupported) return 0;
    return (
      (this.indirectArray?.byteLength ?? 0) +
      (this.visibleIndicesArray?.byteLength ?? 0) +
      (this.slotRangesU32?.byteLength ?? 0) +
      (this.slotDrawMetaU32?.byteLength ?? 0)
    );
  }

  public beginFrame(): void {
    this.activeSlotCount = 0;
    this.totalInputInstances = 0;
  }

  /**
   * Registers an active bucket range `[firstInstance .. firstInstance + instanceCount)` for
   * GPU secondary frustum culling and binds `geometry.setIndirect(indirectAttr, slot * 20)`.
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

    const rBase = slot * 4;
    this.slotRangesU32[rBase] = threadStart;
    this.slotRangesU32[rBase + 1] = threadEnd;
    this.slotRangesU32[rBase + 2] = firstInstance >>> 0;
    this.slotRangesU32[rBase + 3] = visibleBase;

    this.slotDrawMetaU32[rBase] = drawCount >>> 0;
    this.slotDrawMetaU32[rBase + 1] = firstVertex >>> 0;
    this.slotDrawMetaU32[rBase + 2] = floatToU32Bits(Math.max(0.05, boundingRadius));
    this.slotDrawMetaU32[rBase + 3] = 0;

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

  /** Dispatches reset + frustum-cull compaction compute passes for all enqueued indirect slots. */
  public dispatch(
    camera: THREE.Camera,
    renderer: WebGPURenderer | null,
  ): IndirectCullStats {
    if (
      !this.isSupported ||
      this.activeSlotCount === 0 ||
      this.totalInputInstances === 0
    ) {
      return { activeSlots: 0, totalInputInstances: 0, dispatches: 0 };
    }

    extractFrustumPlanes6(camera, this.frustumPlaneVec4s);
    (this.uActiveSlots as unknown as { value: number }).value = this.activeSlotCount;
    (this.uTotalInstances as unknown as { value: number }).value = this.totalInputInstances;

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
    }

    return {
      activeSlots: this.activeSlotCount,
      totalInputInstances: this.totalInputInstances,
      dispatches,
    };
  }

  public dispose(): void {
    this.resetComputeNode?.dispose();
    this.cullComputeNode?.dispose();
  }
}
