import * as THREE from 'three';
import { MeshPhysicalNodeMaterial, MeshStandardNodeMaterial } from 'three/webgpu';
import { float, materialColor, materialRoughness, normalMap, texture, uv, vec2, vec3, vec4 } from 'three/tsl';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import type { ClusteredLightingSystem } from './clustered-lighting.js';
import {
  PROCEDURAL_MATERIAL_PRESETS,
  acquireProceduralMaterialPreset,
} from './procedural-pbr-assets.js';
import {
  applyGeometricSpecularAA,
  applySurfaceDetailLayersToMaterial,
  applyWetDiffuseRoughnessNode,
  applyWorldMacroBreakup,
  isDesktopWebGpuHexAllowed,
  resolveEffectiveDiffuseRoughness,
  sampleHexTiledPbrTriplet,
  sampleHexTiledTexture,
} from './tsl-surface-quality.js';
import type {
  AnimFxMode,
  AntiTilingMode,
  ProceduralMaterialPresetName,
  QualityPreset,
} from './types.js';
import type { IgnLodCrossFadeOptions } from './tsl-lod-fade.js';
import { applyIgnLodCrossFadeNode } from './tsl-lod-fade.js';
import type { Sh9ProbeVolumeSet } from './tsl-sh9-probes.js';
import { STATIC_OCCLUDER_LAYER } from './static-architecture.js';

export { STATIC_OCCLUDER_LAYER };

export const STATIC_WORLD_MAX_DRAWS_PER_CHUNK = 12 as const;
export const STATIC_WORLD_MOBILE_MAX_TEXTURE_TAPS = 3 as const;

export interface CookedMeshBoundsDescriptor {
  readonly boundRadius: number;
  readonly simplifyScale: number;
}

export interface CookedMeshLodDescriptor {
  readonly lodIndex: number;
  readonly ratio: number;
  readonly indexCount: number;
  readonly maxError: number;
  readonly accessor: number;
  readonly simplifyScale?: number;
  readonly boundRadius?: number;
}

export interface ChunkMaterialOverrideSpec {
  readonly color?: number | string;
  readonly roughness?: number;
  readonly metalness?: number;
  readonly diffuseRoughness?: number;
  readonly emissive?: number | string;
  readonly emissiveIntensity?: number;
  readonly transparent?: boolean;
  readonly alphaTest?: number;
  readonly depthWrite?: boolean;
  readonly depthTest?: boolean;
  readonly polygonOffset?: boolean;
  readonly polygonOffsetFactor?: number;
  readonly polygonOffsetUnits?: number;
  readonly toneMapped?: boolean;
  readonly opacity?: number;
  readonly specularAa?: boolean;
  readonly antiTiling?: AntiTilingMode;
  readonly materialPreset?: ProceduralMaterialPresetName;
  readonly microDetail?: boolean;
  readonly microDetailScale?: number;
  readonly microDetailStrength?: number;
  readonly curvatureWear?: boolean;
  readonly curvatureWearStrength?: number;
  readonly cavityAoStrength?: number;
  readonly macroBreakup?: boolean;
  readonly fxMode?: AnimFxMode;
  readonly dissolveScale?: number;
  readonly lodCrossFade?: IgnLodCrossFadeOptions | null;
}

export interface StandardUvPbrMaterialOptions {
  readonly isWebGPU?: boolean;
  readonly specularAa?: boolean;
  readonly specularAaVariance?: number;
  readonly antiTiling?: AntiTilingMode;
  readonly materialPreset?: ProceduralMaterialPresetName;
  readonly diffuseRoughness?: number;
  readonly microDetail?: boolean;
  readonly microDetailScale?: number;
  readonly microDetailStrength?: number;
  readonly curvatureWear?: boolean;
  readonly curvatureWearStrength?: number;
  readonly cavityAoStrength?: number;
  readonly macroBreakup?: boolean;
  readonly override?: ChunkMaterialOverrideSpec;
  readonly hexScale?: number;
  readonly hexRotStrength?: number;
  readonly sh9Probes?: Sh9ProbeVolumeSet | null;
  readonly lodCrossFade?: IgnLodCrossFadeOptions | null;
}

export interface StaticWorldChunkOptions {
  readonly chunkId?: string;
  readonly quality?: QualityPreset;
  readonly isWebGPU?: boolean;
  readonly specularAa?: boolean;
  readonly specularAaVariance?: number;
  readonly antiTiling?: AntiTilingMode;
  readonly materialPreset?: ProceduralMaterialPresetName;
  readonly diffuseRoughness?: number;
  readonly microDetail?: boolean;
  readonly microDetailScale?: number;
  readonly microDetailStrength?: number;
  readonly curvatureWear?: boolean;
  readonly curvatureWearStrength?: number;
  readonly cavityAoStrength?: number;
  readonly macroBreakup?: boolean;
  readonly materialOverrides?: Readonly<Record<string, ChunkMaterialOverrideSpec>>;
  readonly maxDrawsPerChunk?: number;
  readonly clusteredLighting?: ClusteredLightingSystem | null;
  readonly sh9Probes?: Sh9ProbeVolumeSet | null;
  readonly lodCrossFade?: IgnLodCrossFadeOptions | null;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
  readonly excludeNodes?: readonly string[];
  readonly excludePrefixes?: readonly string[];
  readonly dynamicNodes?: readonly string[];
  readonly dynamicPrefixes?: readonly string[];
  readonly animations?: boolean | readonly string[];
  readonly lodChains?: ReadonlyMap<THREE.Object3D, readonly THREE.BufferGeometry[]>;
  readonly reserveLodHeadroom?: boolean;
}

export interface StaticWorldChunkHandle {
  readonly chunkId: string;
  readonly group: THREE.Group;
  readonly batches: readonly THREE.BatchedMesh[];
  readonly materials: readonly MeshStandardNodeMaterial[];
  readonly dynamicNodes: ReadonlyMap<string, THREE.Object3D>;
  readonly drawCallCount: number;
  readonly maxTextureTapsPerFragment: number;
  readonly instanceCount: number;
  dispose(): void;
}

interface ExtractedPrimitive {
  readonly geometry: THREE.BufferGeometry;
  readonly material: THREE.Material;
  readonly worldMatrix: THREE.Matrix4;
  readonly castShadow: boolean;
  readonly receiveShadow: boolean;
  readonly sourceObject?: THREE.Object3D;
}

export const BATCHED_MESH_MIN_INSTANCE_SCALE = 1e-4 as const;
export const BATCHED_MESH_LOD_RESERVE_HEADROOM = 1.1 as const;
export const BATCHED_MESH_OPTIMIZE_FRAG_THRESHOLD = 0.35 as const;
export const BATCHED_MESH_OPTIMIZE_HEADROOM_MS = 6.0 as const;

/** Clamps a `THREE.BatchedMesh` instance scale component strictly `>= 1e-4` (never zero/negative/NaN). */
export function sanitizeBatchedInstanceScale(scale: number): number {
  if (typeof scale !== 'number' || !Number.isFinite(scale) || scale < BATCHED_MESH_MIN_INSTANCE_SCALE) {
    return BATCHED_MESH_MIN_INSTANCE_SCALE;
  }
  return scale;
}

/**
 * Computes `BatchedMesh` pre-reserved vertex & index counts as `ceil(max(lod0..2) * 1.10)`
 * so runtime `setGeometryAt()` LOD swaps never throw on capacity overflow.
 */
export function computeBatchedMeshReservedCounts(
  vertexCounts: readonly number[],
  indexCounts: readonly number[],
): { readonly reservedVertexCount: number; readonly reservedIndexCount: number } {
  let maxVerts = 0;
  for (let i = 0; i < vertexCounts.length; i++) {
    const v = vertexCounts[i]!;
    if (Number.isFinite(v) && v > maxVerts) maxVerts = v;
  }
  let maxIndices = 0;
  for (let i = 0; i < indexCounts.length; i++) {
    const idx = indexCounts[i]!;
    if (Number.isFinite(idx) && idx > maxIndices) maxIndices = idx;
  }
  return {
    reservedVertexCount: maxVerts > 0 ? Math.floor((maxVerts * 11 + 9) / 10) : 0,
    reservedIndexCount: maxIndices > 0 ? Math.floor((maxIndices * 11 + 9) / 10) : 0,
  };
}

interface MaterialGroupBucket {
  readonly key: string;
  readonly sourceMaterial: THREE.Material;
  readonly override?: ChunkMaterialOverrideSpec;
  readonly items: ExtractedPrimitive[];
}

function resolveColorValue(
  input: number | string | undefined,
  fallback: THREE.Color | undefined,
  defaultHex: number,
): THREE.Color {
  if (typeof input === 'number' && Number.isFinite(input)) {
    return new THREE.Color(input);
  }
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (trimmed.length > 0) {
      if (/^0[xX][0-9a-fA-F]+$/.test(trimmed)) {
        const parsed = Number.parseInt(trimmed.slice(2), 16);
        if (Number.isFinite(parsed)) return new THREE.Color(parsed);
      } else {
        return new THREE.Color(trimmed);
      }
    }
  }
  return fallback?.isColor ? fallback.clone() : new THREE.Color(defaultHex);
}

function getOverrideGroupingSuffix(
  matName: string,
  ov: ChunkMaterialOverrideSpec | undefined,
): string {
  if (!ov) return '';
  const lcf = ov.lodCrossFade
    ? `${ov.lodCrossFade.mode}:${ov.lodCrossFade.lodDistStart}:${ov.lodCrossFade.lodDistEnd}:${String(ov.lodCrossFade.keepOutsideZone ?? '')}:${String(ov.lodCrossFade.complementary ?? '')}:${String(ov.lodCrossFade.ditherShadows ?? '')}`
    : '';
  return `:ov(${matName}:${String(ov.color ?? '')}:${String(ov.roughness ?? '')}:${String(ov.metalness ?? '')}:${String(ov.diffuseRoughness ?? '')}:${String(ov.emissive ?? '')}:${String(ov.emissiveIntensity ?? '')}:${String(ov.transparent ?? '')}:${String(ov.alphaTest ?? '')}:${String(ov.depthWrite ?? '')}:${String(ov.depthTest ?? '')}:${String(ov.polygonOffset ?? '')}:${String(ov.polygonOffsetFactor ?? '')}:${String(ov.polygonOffsetUnits ?? '')}:${String(ov.toneMapped ?? '')}:${String(ov.opacity ?? '')}:${String(ov.specularAa ?? '')}:${String(ov.antiTiling ?? '')}:${String(ov.materialPreset ?? '')}:${String(ov.microDetail ?? '')}:${String(ov.microDetailScale ?? '')}:${String(ov.microDetailStrength ?? '')}:${String(ov.curvatureWear ?? '')}:${String(ov.curvatureWearStrength ?? '')}:${String(ov.cavityAoStrength ?? '')}:${String(ov.macroBreakup ?? '')}:${String(ov.fxMode ?? '')}:${String(ov.dissolveScale ?? '')}:${lcf})`;
}

function getMaterialGroupingKey(
  mat: THREE.Material,
  ov?: ChunkMaterialOverrideSpec,
): string {
  const std = mat as THREE.MeshStandardMaterial;
  const colorHex = std.color?.isColor ? std.color.getHexString() : 'ffffff';
  const r = Math.round((std.roughness ?? 0.5) * 100);
  const m = Math.round((std.metalness ?? 0.0) * 100);
  const mapId = std.map?.uuid ?? 'none';
  const nrmId = std.normalMap?.uuid ?? 'none';
  const roughId = std.roughnessMap?.uuid ?? 'none';
  const metalId = std.metalnessMap?.uuid ?? 'none';
  const aoId = std.aoMap?.uuid ?? 'none';
  const emId = std.emissiveMap?.uuid ?? 'none';
  return `${mat.type}:${colorHex}:${r}:${m}:${mapId}:${nrmId}:${roughId}:${metalId}:${aoId}:${emId}${getOverrideGroupingSuffix(mat.name, ov)}`;
}

function splitPrimitiveByGroups(
  mesh: THREE.Mesh,
  out: ExtractedPrimitive[],
): void {
  const geom = mesh.geometry;
  if (!geom || !geom.getAttribute('position')) return;

  const mats = Array.isArray(mesh.material)
    ? mesh.material
    : mesh.material
      ? [mesh.material]
      : [new THREE.MeshStandardMaterial({ color: 0x94a3b8 })];

  if (!Array.isArray(mesh.material) || geom.groups.length === 0 || mats.length <= 1) {
    out.push({
      geometry: geom,
      material: mats[0]!,
      worldMatrix: mesh.matrixWorld.clone(),
      castShadow: mesh.castShadow,
      receiveShadow: mesh.receiveShadow,
      sourceObject: mesh,
    });
    return;
  }

  for (const grp of geom.groups) {
    const mat = mats[grp.materialIndex ?? 0] ?? mats[0]!;
    if (grp.count <= 0) continue;
    const subGeom = geom.clone();
    if (geom.index) {
      const idxArr = geom.index.array;
      const sliced = idxArr.slice(grp.start, grp.start + grp.count);
      subGeom.setIndex(new THREE.BufferAttribute(sliced, 1));
    } else {
      const indices = new Uint32Array(grp.count);
      for (let i = 0; i < grp.count; i++) indices[i] = grp.start + i;
      subGeom.setIndex(new THREE.BufferAttribute(indices, 1));
    }
    subGeom.clearGroups();
    out.push({
      geometry: subGeom,
      material: mat,
      worldMatrix: mesh.matrixWorld.clone(),
      castShadow: mesh.castShadow,
      receiveShadow: mesh.receiveShadow,
      sourceObject: mesh,
    });
  }
}

function toFloat32Attribute(
  attr: THREE.BufferAttribute | THREE.InterleavedBufferAttribute,
  itemSize: 2 | 3 | 4,
): THREE.BufferAttribute {
  if (
    !(attr as { isInterleavedBufferAttribute?: boolean }).isInterleavedBufferAttribute &&
    !attr.normalized &&
    attr.itemSize === itemSize &&
    attr.array instanceof Float32Array
  ) {
    return attr as THREE.BufferAttribute;
  }
  const count = attr.count;
  const out = new Float32Array(count * itemSize);
  for (let i = 0; i < count; i++) {
    out[i * itemSize] = attr.getX(i);
    out[i * itemSize + 1] = attr.getY(i);
    if (itemSize >= 3) {
      out[i * itemSize + 2] = attr.getZ(i);
    }
    if (itemSize === 4) {
      out[i * itemSize + 3] = attr.getW(i);
    }
  }
  return new THREE.Float32BufferAttribute(out, itemSize);
}

function normalizeGeometryForBatch(
  src: THREE.BufferGeometry,
  requireTangent: boolean,
): THREE.BufferGeometry {
  const out = new THREE.BufferGeometry();
  const posAttr = src.getAttribute('position');
  const vertCount = posAttr.count;

  out.setAttribute('position', toFloat32Attribute(posAttr, 3));

  if (src.index) {
    out.setIndex(src.index);
  } else {
    const idx = vertCount <= 65535 ? new Uint16Array(vertCount) : new Uint32Array(vertCount);
    for (let i = 0; i < vertCount; i++) idx[i] = i;
    out.setIndex(new THREE.BufferAttribute(idx, 1));
  }

  const nrmAttr = src.getAttribute('normal');
  if (nrmAttr) {
    out.setAttribute('normal', toFloat32Attribute(nrmAttr, 3));
  } else {
    out.computeVertexNormals();
  }

  const uvAttr = src.getAttribute('uv');
  if (uvAttr) {
    out.setAttribute('uv', toFloat32Attribute(uvAttr, 2));
  } else {
    out.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(vertCount * 2), 2));
  }

  if (requireTangent) {
    const tanAttr = src.getAttribute('tangent');
    if (tanAttr) {
      out.setAttribute('tangent', toFloat32Attribute(tanAttr, 4));
    } else {
      const tan = new Float32Array(vertCount * 4);
      for (let i = 0; i < vertCount; i++) {
        tan[i * 4] = 1;
        tan[i * 4 + 3] = 1;
      }
      out.setAttribute('tangent', new THREE.Float32BufferAttribute(tan, 4));
    }
  }

  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

export function buildStandardUvPbrNodeMaterial(
  srcMat: THREE.Material,
  quality: QualityPreset,
  clusteredLighting?: ClusteredLightingSystem | null,
  options?: StandardUvPbrMaterialOptions,
): { material: MeshStandardNodeMaterial; tapsPerFragment: number } {
  const std = srcMat as THREE.MeshStandardMaterial;
  const ov = options?.override;
  const materialPreset =
    ov?.materialPreset ??
    options?.materialPreset ??
    (std.userData?.materialPreset as ProceduralMaterialPresetName | undefined);
  const ownedPresetSet =
    materialPreset && !std.map && !std.normalMap && !std.roughnessMap
      ? acquireProceduralMaterialPreset(materialPreset)
      : null;

  const albedoTex = std.map ?? ownedPresetSet?.albedoMap ?? null;
  const normalTex = std.normalMap ?? ownedPresetSet?.normalMap ?? null;
  const roughTex = std.roughnessMap ?? ownedPresetSet?.ormMap ?? null;
  const metalTex =
    std.metalnessMap ?? (ownedPresetSet ? ownedPresetSet.ormMap : null);
  const aoTex = std.aoMap ?? (ownedPresetSet ? ownedPresetSet.ormMap : null);

  const roughValue =
    ov?.roughness !== undefined
      ? ov.roughness
      : ownedPresetSet && !std.roughnessMap
        ? 1.0
        : typeof std.roughness === 'number'
          ? std.roughness
          : 0.65;
  const metalValue =
    ov?.metalness !== undefined
      ? ov.metalness
      : ownedPresetSet && !std.metalnessMap
        ? 1.0
        : typeof std.metalness === 'number'
          ? std.metalness
          : 0.05;

  const isWebGPU = Boolean(options?.isWebGPU);
  const antiTiling =
    ov?.antiTiling ??
    options?.antiTiling ??
    (std.userData?.antiTiling as AntiTilingMode | undefined) ??
    'none';
  const specularAaEnabled =
    ov?.specularAa !== undefined
      ? ov.specularAa
      : options?.specularAa !== undefined
        ? options.specularAa
        : std.userData?.specularAa !== false;

  const presetCfg = materialPreset
    ? PROCEDURAL_MATERIAL_PRESETS[materialPreset]
    : undefined;
  const effectiveDiffuseRoughness = resolveEffectiveDiffuseRoughness(
    ov?.diffuseRoughness ??
      options?.diffuseRoughness ??
      (std.userData?.diffuseRoughness as number | undefined),
    presetCfg?.diffuseRoughness,
  );
  const useEonDiffuse = effectiveDiffuseRoughness > 0;

  const baseMatParams = {
    name: std.name || (materialPreset ? `StaticWorldPreset_${materialPreset}` : 'StaticWorldUvPBR'),
    color: resolveColorValue(ov?.color, std.color, 0xd8dee9),
    roughness: roughValue,
    metalness: metalValue,
    emissive: resolveColorValue(ov?.emissive, std.emissive, 0x000000),
    emissiveIntensity:
      ov?.emissiveIntensity !== undefined
        ? ov.emissiveIntensity
        : typeof std.emissiveIntensity === 'number'
          ? std.emissiveIntensity
          : 0,
    side: std.side ?? THREE.FrontSide,
    alphaTest: ov?.alphaTest ?? std.alphaTest ?? 0,
    transparent: ov?.transparent !== undefined ? ov.transparent : Boolean(std.transparent),
    opacity: ov?.opacity !== undefined ? ov.opacity : typeof std.opacity === 'number' ? std.opacity : 1,
    depthWrite: ov?.depthWrite !== undefined ? ov.depthWrite : std.depthWrite ?? true,
    depthTest: ov?.depthTest !== undefined ? ov.depthTest : std.depthTest ?? true,
    polygonOffset: ov?.polygonOffset !== undefined ? ov.polygonOffset : Boolean(std.polygonOffset),
    polygonOffsetFactor:
      ov?.polygonOffsetFactor !== undefined
        ? ov.polygonOffsetFactor
        : std.polygonOffsetFactor ?? 0,
    polygonOffsetUnits:
      ov?.polygonOffsetUnits !== undefined
        ? ov.polygonOffsetUnits
        : std.polygonOffsetUnits ?? 0,
    toneMapped: ov?.toneMapped !== undefined ? ov.toneMapped : std.toneMapped ?? true,
  };

  const mat = (
    useEonDiffuse
      ? new MeshPhysicalNodeMaterial({
          ...baseMatParams,
          diffuseRoughness: effectiveDiffuseRoughness,
        })
      : new MeshStandardNodeMaterial(baseMatParams)
  ) as MeshStandardNodeMaterial;

  mat.userData = {
    ...(mat.userData ?? {}),
    ...(materialPreset !== undefined ? { materialPreset } : {}),
    antiTiling,
    specularAa: specularAaEnabled,
  };

  if (ownedPresetSet) {
    mat.addEventListener('dispose', () => {
      ownedPresetSet.dispose();
    });
  }

  const useHexTiling =
    isDesktopWebGpuHexAllowed(isWebGPU, quality) && antiTiling === 'hex';
  const hexScale = options?.hexScale ?? 1.0;
  const hexRotStrength = options?.hexRotStrength ?? 1.0;

  // Strict standard UV PBR: <= 3 texture taps per fragment on mobile (albedo, normal, ORM/roughness)
  // replacing 9-tap triplanar architectural sampling. Hex-tiling is gated strictly on Desktop WebGPU.
  let taps = 0;
  const maxTaps =
    quality === 'mobile-balanced' ? STATIC_WORLD_MOBILE_MAX_TEXTURE_TAPS : 5;
  const mapTapWeight = useHexTiling ? 3 : 1;

  const sharedOrmTex =
    roughTex && metalTex && roughTex === metalTex ? roughTex : null;

  const hexTriplet = useHexTiling
    ? sampleHexTiledPbrTriplet(
        {
          albedoMap: albedoTex,
          normalMap: normalTex,
          ormMap: sharedOrmTex,
        },
        uv(),
        {
          scale: hexScale,
          rotStrength: hexRotStrength,
          isDesktopWebGPU: true,
        },
      )
    : null;

  if (albedoTex && taps < maxTaps) {
    if (hexTriplet?.albedoNode) {
      mat.colorNode = vec4(
        vec3(materialColor).mul(hexTriplet.albedoNode.rgb),
        hexTriplet.albedoNode.a,
      ) as unknown as typeof mat.colorNode;
    } else {
      mat.map = albedoTex;
    }
    taps += mapTapWeight;
  }

  if (sharedOrmTex && taps < (useHexTiling ? Number.MAX_SAFE_INTEGER : maxTaps)) {
    const ormNode = hexTriplet?.ormNode ?? texture(sharedOrmTex);
    mat.roughnessNode = ormNode.g.mul(float(roughValue));
    mat.metalnessNode = ormNode.b.mul(float(metalValue));
    if (aoTex === sharedOrmTex) {
      mat.aoNode = ormNode.r;
    }
    taps += mapTapWeight; // Single ORM texture sampler yields Occlusion + Roughness + Metalness
  } else {
    if (roughTex && taps < (useHexTiling ? Number.MAX_SAFE_INTEGER : maxTaps)) {
      if (useHexTiling) {
        const roughHex = sampleHexTiledTexture(
          roughTex,
          uv(),
          hexScale,
          hexRotStrength,
          { isWebGPU: true },
        );
        mat.roughnessNode = roughHex.g.mul(float(roughValue));
      } else {
        mat.roughnessMap = roughTex;
      }
      taps += mapTapWeight;
    }
    if (
      metalTex &&
      metalTex !== roughTex &&
      taps < (useHexTiling ? Number.MAX_SAFE_INTEGER : maxTaps)
    ) {
      if (useHexTiling) {
        const metalHex = sampleHexTiledTexture(
          metalTex,
          uv(),
          hexScale,
          hexRotStrength,
          { isWebGPU: true },
        );
        mat.metalnessNode = metalHex.b.mul(float(metalValue));
      } else {
        mat.metalnessMap = metalTex;
      }
      taps += mapTapWeight;
    }
    if (
      aoTex &&
      aoTex !== roughTex &&
      taps < (useHexTiling ? Number.MAX_SAFE_INTEGER : maxTaps)
    ) {
      if (useHexTiling) {
        const aoHex = sampleHexTiledTexture(
          aoTex,
          uv(),
          hexScale,
          hexRotStrength,
          { isWebGPU: true },
        );
        mat.aoNode = aoHex.r;
      } else {
        mat.aoMap = aoTex;
      }
      taps += mapTapWeight;
    }
  }

  if (normalTex && taps < (useHexTiling ? Number.MAX_SAFE_INTEGER : maxTaps)) {
    const nScale = std.normalScale ?? new THREE.Vector2(1, 1);
    if (hexTriplet?.normal01Node) {
      mat.normalNode = normalMap(
        hexTriplet.normal01Node,
        vec2(nScale.x, nScale.y),
      ) as unknown as typeof mat.normalNode;
    } else {
      mat.normalMap = normalTex;
      mat.normalScale.copy(nScale);
    }
    taps += mapTapWeight;
  }

  if (std.emissiveMap && taps < (useHexTiling ? Number.MAX_SAFE_INTEGER : maxTaps)) {
    mat.emissiveMap = std.emissiveMap;
    taps += 1;
  }

  // Drive BRDF_EON proportionally to pre-AA surface roughness for wet-asphalt puddles
  if (useEonDiffuse && materialPreset === 'wet-asphalt') {
    applyWetDiffuseRoughnessNode(mat, effectiveDiffuseRoughness, mat.roughnessNode);
  }

  // 2. Pure-ALU low-frequency world-space macro breakup (when hex-tiling is off & macroBreakup !== false)
  const macroBreakupOpt =
    ov?.macroBreakup ??
    options?.macroBreakup ??
    (std.userData?.macroBreakup as boolean | undefined);
  if (!useHexTiling && macroBreakupOpt !== false) {
    applyWorldMacroBreakup(mat, 1.0);
  }

  // 3. Pure-ALU Micro-detail normal (Desktop non-mobile on presets) + Curvature wear & cavity AO
  const isDesktop = quality !== 'mobile-balanced';
  const microDetailOpt =
    ov?.microDetail ??
    options?.microDetail ??
    (std.userData?.microDetail as boolean | undefined);
  const enableMicroDetail =
    microDetailOpt !== undefined ? microDetailOpt : isDesktop && Boolean(materialPreset);

  const curvatureOpt =
    ov?.curvatureWear ??
    options?.curvatureWear ??
    (std.userData?.curvatureWear as boolean | undefined);
  const enableCurvature =
    curvatureOpt !== undefined ? curvatureOpt : isDesktop && Boolean(materialPreset);

  if (enableMicroDetail || enableCurvature) {
    applySurfaceDetailLayersToMaterial(mat, {
      hasNormalMap: Boolean(mat.normalMap),
      enableMicroDetail,
      microDetailScale:
        ov?.microDetailScale ?? options?.microDetailScale ?? presetCfg?.microDetailScale,
      microDetailStrength:
        ov?.microDetailStrength ??
        options?.microDetailStrength ??
        presetCfg?.microDetailStrength,
      enableCurvature,
      curvatureWearStrength:
        ov?.curvatureWearStrength ??
        options?.curvatureWearStrength ??
        presetCfg?.curvatureWearStrength,
      cavityAoStrength:
        ov?.cavityAoStrength ?? options?.cavityAoStrength ?? presetCfg?.cavityAoStrength,
    });
  }

  // 4. Clustered Forward+ OBB Decals & SH9 Probes (0 extra samplers)
  if (clusteredLighting) {
    clusteredLighting.applyDecalsToNodeMaterial(mat);
  }
  if (options?.sh9Probes) {
    options.sh9Probes.applyToNodeMaterial(mat);
  }

  // 5. Calibrated geometric/detail Specular AA
  if (specularAaEnabled) {
    // Specular AA uses pure ALU (0 texture taps), preserving mobile <= 3 texture tap budget.
    mat.roughnessNode = applyGeometricSpecularAA(
      mat.roughnessNode ?? materialRoughness,
      options?.specularAaVariance,
    ) as unknown as typeof mat.roughnessNode;
  }

  // 6. Optional IGN Dithered LOD Cross-Fade (0 extra samplers, transparent=false)
  const effectiveLodCrossFade = ov?.lodCrossFade ?? options?.lodCrossFade ?? null;
  if (effectiveLodCrossFade) {
    applyIgnLodCrossFadeNode(mat, effectiveLodCrossFade);
  }

  return { material: mat, tapsPerFragment: taps };
}

function positiveFiniteOr(val: unknown, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 ? val : fallback;
}

/**
 * Extracts cooked 3-tier `LOD0 / LOD1 / LOD2` geometries embedded via `extras.gerryLods`
 * from a loaded `.glb` (`GLTF`), sharing LOD0 vertex attribute buffers across LOD IBOs
 * and parsing additive `simplifyScale` & `boundRadius` (`extras.gerryLods` / `extras.gerryBounds`)
 * with fallback to `boundingSphere.radius` on older GLBs.
 */
export async function extractCookedLodGeometries(
  gltf: GLTF,
): Promise<Map<THREE.Object3D, readonly THREE.BufferGeometry[]>> {
  const result = new Map<THREE.Object3D, readonly THREE.BufferGeometry[]>();
  const meshJobs: Array<{
    mesh: THREE.Mesh;
    lodEntries: CookedMeshLodDescriptor[];
    meshBounds?: CookedMeshBoundsDescriptor;
  }> = [];

  gltf.scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const rawLods =
      (mesh.geometry.userData?.gerryLods as CookedMeshLodDescriptor[] | undefined) ??
      (mesh.userData?.gerryLods as CookedMeshLodDescriptor[] | undefined);
    if (!Array.isArray(rawLods) || rawLods.length === 0) return;
    const rawBounds =
      (mesh.geometry.userData?.gerryBounds as Partial<CookedMeshBoundsDescriptor> | undefined) ??
      (mesh.userData?.gerryBounds as Partial<CookedMeshBoundsDescriptor> | undefined);
    const sorted = [...rawLods].sort((a, b) => a.lodIndex - b.lodIndex);
    meshJobs.push({
      mesh,
      lodEntries: sorted,
      meshBounds:
        rawBounds && (typeof rawBounds.boundRadius === 'number' || typeof rawBounds.simplifyScale === 'number')
          ? {
              boundRadius: positiveFiniteOr(rawBounds.boundRadius, 0),
              simplifyScale: positiveFiniteOr(rawBounds.simplifyScale, 0),
            }
          : undefined,
    });
  });

  for (const job of meshJobs) {
    const baseGeom = job.mesh.geometry;
    if (!baseGeom.boundingSphere) baseGeom.computeBoundingSphere();
    const fallbackRadius = positiveFiniteOr(baseGeom.boundingSphere?.radius, 1.0);
    const meshBoundRadius = positiveFiniteOr(
      job.meshBounds?.boundRadius,
      positiveFiniteOr(job.lodEntries[0]?.boundRadius, fallbackRadius),
    );
    const meshSimplifyScale = positiveFiniteOr(
      job.meshBounds?.simplifyScale,
      positiveFiniteOr(job.lodEntries[0]?.simplifyScale, fallbackRadius),
    );
    const resolvedBounds: CookedMeshBoundsDescriptor = {
      boundRadius: meshBoundRadius,
      simplifyScale: meshSimplifyScale,
    };
    const normalizedEntries: CookedMeshLodDescriptor[] = job.lodEntries.map((entry) => ({
      lodIndex: entry.lodIndex,
      ratio: entry.ratio,
      indexCount: entry.indexCount,
      maxError: entry.maxError,
      accessor: entry.accessor,
      boundRadius: positiveFiniteOr(entry.boundRadius, meshBoundRadius),
      simplifyScale: positiveFiniteOr(entry.simplifyScale, meshSimplifyScale),
    }));

    const chain: THREE.BufferGeometry[] = [];
    for (let i = 0; i < normalizedEntries.length; i++) {
      const entry = normalizedEntries[i]!;
      if (i === 0) {
        baseGeom.userData = {
          ...(baseGeom.userData ?? {}),
          gerryLods: normalizedEntries,
          gerryBounds: resolvedBounds,
        };
        chain.push(baseGeom);
        continue;
      }
      const idxAttr = (await gltf.parser.getDependency(
        'accessor',
        entry.accessor,
      )) as THREE.BufferAttribute;
      const lodGeom = new THREE.BufferGeometry();
      lodGeom.name = `${baseGeom.name || 'CookedMesh'}_LOD${entry.lodIndex}`;
      for (const [attrName, attr] of Object.entries(baseGeom.attributes)) {
        if (attr) lodGeom.setAttribute(attrName, attr);
      }
      lodGeom.setIndex(idxAttr);
      lodGeom.boundingBox = baseGeom.boundingBox ? baseGeom.boundingBox.clone() : null;
      lodGeom.boundingSphere = baseGeom.boundingSphere ? baseGeom.boundingSphere.clone() : null;
      lodGeom.userData = {
        gerryLods: normalizedEntries,
        gerryBounds: resolvedBounds,
        gerryLodTier: entry.lodIndex,
      };
      chain.push(lodGeom);
    }
    result.set(job.mesh, chain);
  }

  return result;
}

interface DynamicNodeRecord {
  readonly chunkId: string;
  readonly obj: THREE.Object3D;
  readonly basePos: THREE.Vector3;
  readonly baseQuat: THREE.Quaternion;
  readonly baseScale: THREE.Vector3;
}

interface ChunkMixerRecord {
  readonly chunkId: string;
  readonly mixer: THREE.AnimationMixer;
  readonly root: THREE.Object3D;
}

interface ChunkBatchSlotMeta {
  readonly batch: THREE.BatchedMesh;
  readonly allHaveTangents: boolean;
  readonly geomIds: number[];
  readonly itemLodChains: Array<readonly THREE.BufferGeometry[] | null>;
}

interface ChunkMetaRecord {
  readonly batches: ChunkBatchSlotMeta[];
}

/**
 * Multi-material static world chunk builder:
 * ingests cooked `.glb` environment chunks, groups primitives by material ID into strictly
 * `1 BatchedMesh per material` (`<= 12` draw calls/chunk), uses standard UV PBR (`<= 3`
 * texture taps/fragment on mobile), and attaches Clustered Forward+ decals.
 */
export class StaticWorldChunkBuilder {
  private readonly quality: QualityPreset;
  private readonly clusteredLighting: ClusteredLightingSystem | null;
  private sh9Probes: Sh9ProbeVolumeSet | null;
  private isWebGPU: boolean;
  private readonly chunks = new Map<string, StaticWorldChunkHandle>();
  private readonly chunkMeta = new Map<string, ChunkMetaRecord>();
  private readonly dynamicNodesByName = new Map<string, DynamicNodeRecord>();
  private readonly chunkMixers = new Map<string, ChunkMixerRecord>();
  private readonly scratchPos = new THREE.Vector3();
  private readonly scratchQuat = new THREE.Quaternion();
  private readonly scratchScale = new THREE.Vector3();
  private readonly scratchDeltaQuat = new THREE.Quaternion();
  private readonly scratchSanitizedMat = new THREE.Matrix4();
  private chunkCounter = 0;

  constructor(
    quality: QualityPreset = 'competitive-120hz',
    clusteredLighting: ClusteredLightingSystem | null = null,
    isWebGPU = false,
    sh9Probes: Sh9ProbeVolumeSet | null = null,
  ) {
    this.quality = quality;
    this.clusteredLighting = clusteredLighting;
    this.isWebGPU = isWebGPU;
    this.sh9Probes = sh9Probes;
  }

  public setWebGPU(isWebGPU: boolean): void {
    this.isWebGPU = Boolean(isWebGPU);
  }

  public setSh9Probes(sh9Probes: Sh9ProbeVolumeSet | null): void {
    this.sh9Probes = sh9Probes;
  }

  public get chunkCount(): number {
    return this.chunks.size;
  }

  public getChunk(chunkId: string): StaticWorldChunkHandle | undefined {
    return this.chunks.get(chunkId);
  }

  public getAllChunks(): readonly StaticWorldChunkHandle[] {
    return Array.from(this.chunks.values());
  }

  /** Sums draw calls across all resident static world chunks without heap allocations. */
  public getTotalDrawCalls(): number {
    let total = 0;
    for (const chunk of this.chunks.values()) {
      total += chunk.drawCallCount;
    }
    return total;
  }

  public getDynamicNode(name: string): THREE.Object3D | undefined {
    return this.dynamicNodesByName.get(name)?.obj;
  }

  public updateAnimations(dtSeconds: number): void {
    if (!(dtSeconds > 0)) return;
    for (const entry of this.chunkMixers.values()) {
      entry.mixer.update(dtSeconds);
    }
  }

  public setDynamicNodePose(
    name: string,
    x: number,
    y: number,
    z: number,
    qx?: number,
    qy?: number,
    qz?: number,
    qw?: number,
    scale?: number,
  ): boolean {
    const rec = this.dynamicNodesByName.get(name);
    if (!rec) return false;
    rec.obj.position.set(x, y, z);
    if (qx !== undefined && qy !== undefined && qz !== undefined && qw !== undefined) {
      rec.obj.quaternion.set(qx, qy, qz, qw);
    }
    if (scale !== undefined) {
      rec.obj.scale.setScalar(scale);
    }
    return true;
  }

  public setDynamicNodeOffset(
    name: string,
    dx: number,
    dy: number,
    dz: number,
    qx?: number,
    qy?: number,
    qz?: number,
    qw?: number,
    scale?: number,
  ): boolean {
    const rec = this.dynamicNodesByName.get(name);
    if (!rec) return false;
    rec.obj.position.set(rec.basePos.x + dx, rec.basePos.y + dy, rec.basePos.z + dz);
    if (qx !== undefined && qy !== undefined && qz !== undefined && qw !== undefined) {
      this.scratchDeltaQuat.set(qx, qy, qz, qw);
      rec.obj.quaternion.copy(rec.baseQuat).multiply(this.scratchDeltaQuat);
    } else {
      rec.obj.quaternion.copy(rec.baseQuat);
    }
    if (scale !== undefined) {
      rec.obj.scale.copy(rec.baseScale).multiplyScalar(scale);
    } else {
      rec.obj.scale.copy(rec.baseScale);
    }
    return true;
  }

  /** Builds a batched multi-material static chunk from a `THREE.Object3D` or loaded `GLTF`. */
  public buildChunk(
    source: THREE.Object3D | GLTF,
    options?: StaticWorldChunkOptions,
  ): StaticWorldChunkHandle {
    const chunkId = options?.chunkId ?? `static_chunk_${this.chunkCounter++}`;
    this.disposeChunk(chunkId);

    const rootObj = 'scene' in source ? source.scene : source;
    rootObj.updateMatrixWorld(true);

    const excludeSet =
      options?.excludeNodes && options.excludeNodes.length > 0
        ? new Set(options.excludeNodes)
        : null;
    const excludePrefixes = options?.excludePrefixes ?? [];
    const dynamicSet =
      options?.dynamicNodes && options.dynamicNodes.length > 0
        ? new Set(options.dynamicNodes)
        : null;
    const dynamicPrefixes = options?.dynamicPrefixes ?? [];

    const extracted: ExtractedPrimitive[] = [];
    const dynamicSourceRoots: THREE.Object3D[] = [];

    const matchesPrefix = (name: string, prefixes: readonly string[]): boolean => {
      for (let i = 0; i < prefixes.length; i++) {
        if (name.startsWith(prefixes[i]!)) return true;
      }
      return false;
    };

    const collect = (obj: THREE.Object3D): void => {
      if (obj !== rootObj) {
        const isDynamic =
          (dynamicSet !== null && dynamicSet.has(obj.name)) ||
          (dynamicPrefixes.length > 0 && matchesPrefix(obj.name, dynamicPrefixes));
        if (isDynamic) {
          dynamicSourceRoots.push(obj);
          return;
        }
        const isExcluded =
          (excludeSet !== null && excludeSet.has(obj.name)) ||
          (excludePrefixes.length > 0 && matchesPrefix(obj.name, excludePrefixes));
        if (isExcluded) {
          return;
        }
      }
      const mesh = obj as THREE.Mesh;
      if (mesh.isMesh && mesh.visible) {
        splitPrimitiveByGroups(mesh, extracted);
      }
      for (let i = 0; i < obj.children.length; i++) {
        collect(obj.children[i]!);
      }
    };
    collect(rootObj);

    const maxDraws = Math.max(
      1,
      options?.maxDrawsPerChunk ?? STATIC_WORLD_MAX_DRAWS_PER_CHUNK,
    );
    const quality = options?.quality ?? this.quality;
    const clustered =
      options?.clusteredLighting !== undefined
        ? options.clusteredLighting
        : this.clusteredLighting;
    const matBuildOptions: StandardUvPbrMaterialOptions = {
      isWebGPU: options?.isWebGPU ?? this.isWebGPU,
      specularAa: options?.specularAa,
      specularAaVariance: options?.specularAaVariance,
      antiTiling: options?.antiTiling,
      materialPreset: options?.materialPreset,
      diffuseRoughness: options?.diffuseRoughness,
      microDetail: options?.microDetail,
      microDetailScale: options?.microDetailScale,
      microDetailStrength: options?.microDetailStrength,
      curvatureWear: options?.curvatureWear,
      curvatureWearStrength: options?.curvatureWearStrength,
      cavityAoStrength: options?.cavityAoStrength,
      macroBreakup: options?.macroBreakup,
      sh9Probes: options?.sh9Probes !== undefined ? options.sh9Probes : this.sh9Probes,
      lodCrossFade: options?.lodCrossFade,
    };
    const castShadow = options?.castShadow ?? true;
    const receiveShadow = options?.receiveShadow ?? true;

    const bucketsMap = new Map<string, MaterialGroupBucket>();
    for (const item of extracted) {
      const ov = options?.materialOverrides?.[item.material.name];
      const key = getMaterialGroupingKey(item.material, ov);
      let bucket = bucketsMap.get(key);
      if (!bucket) {
        bucket = { key, sourceMaterial: item.material, override: ov, items: [] };
        bucketsMap.set(key, bucket);
      }
      bucket.items.push(item);
    }

    const buckets = Array.from(bucketsMap.values());
    // Sort buckets descending by primitive count so any rare >12-material excess merges smallest tail
    buckets.sort((a, b) => b.items.length - a.items.length);
    if (buckets.length > maxDraws) {
      const anchor = buckets[maxDraws - 1]!;
      for (let i = maxDraws; i < buckets.length; i++) {
        anchor.items.push(...buckets[i]!.items);
      }
      buckets.length = maxDraws;
    }

    const group = new THREE.Group();
    group.name = `StaticWorldChunk_${chunkId}`;
    const batches: THREE.BatchedMesh[] = [];
    const batchMetas: ChunkBatchSlotMeta[] = [];
    const materials: MeshStandardNodeMaterial[] = [];
    const dynNodeMap = new Map<string, THREE.Object3D>();
    let maxTextureTaps = 0;
    let totalInstances = 0;

    for (let bIdx = 0; bIdx < buckets.length; bIdx++) {
      const bucket = buckets[bIdx]!;
      const allHaveTangents = bucket.items.every(
        (it) => it.geometry.getAttribute('tangent') !== undefined,
      );

      let totalReservedVerts = 0;
      let totalReservedIndices = 0;
      const normGeoms: THREE.BufferGeometry[] = [];
      const itemReservedVerts: number[] = [];
      const itemReservedIndices: number[] = [];
      const itemLodChains: Array<readonly THREE.BufferGeometry[] | null> = [];

      for (const item of bucket.items) {
        const ng = normalizeGeometryForBatch(item.geometry, allHaveTangents);
        normGeoms.push(ng);
        const v0 = ng.getAttribute('position').count;
        const i0 = ng.index ? ng.index.count : v0;

        const lodChain =
          item.sourceObject && options?.lodChains
            ? (options.lodChains.get(item.sourceObject) ?? null)
            : null;
        itemLodChains.push(lodChain);

        let maxItemVerts = v0;
        let maxItemIndices = i0;
        if (lodChain && lodChain.length > 0) {
          for (let l = 0; l < lodChain.length; l++) {
            const lg = lodChain[l]!;
            const lv = lg.getAttribute('position')?.count ?? 0;
            const li = lg.index ? lg.index.count : lv;
            if (lv > maxItemVerts) maxItemVerts = lv;
            if (li > maxItemIndices) maxItemIndices = li;
          }
        }
        const gerryLods =
          (item.geometry.userData?.gerryLods as CookedMeshLodDescriptor[] | undefined) ??
          (item.sourceObject?.userData?.gerryLods as CookedMeshLodDescriptor[] | undefined);
        if (Array.isArray(gerryLods)) {
          for (let l = 0; l < gerryLods.length; l++) {
            const gl = gerryLods[l]!;
            if (Number.isFinite(gl.indexCount) && gl.indexCount > maxItemIndices) {
              maxItemIndices = gl.indexCount;
            }
          }
        }

        const shouldReserveHeadroom =
          options?.reserveLodHeadroom !== false &&
          (lodChain !== null || Array.isArray(gerryLods) || options?.reserveLodHeadroom === true);
        const resCounts = shouldReserveHeadroom
          ? computeBatchedMeshReservedCounts([maxItemVerts], [maxItemIndices])
          : { reservedVertexCount: maxItemVerts, reservedIndexCount: maxItemIndices };
        const rv = Math.max(v0, resCounts.reservedVertexCount);
        const ri = Math.max(i0, resCounts.reservedIndexCount);

        itemReservedVerts.push(rv);
        itemReservedIndices.push(ri);
        totalReservedVerts += rv;
        totalReservedIndices += ri;
      }

      const { material, tapsPerFragment } = buildStandardUvPbrNodeMaterial(
        bucket.sourceMaterial,
        quality,
        clustered,
        bucket.override
          ? { ...matBuildOptions, override: bucket.override }
          : matBuildOptions,
      );
      if (tapsPerFragment > maxTextureTaps) maxTextureTaps = tapsPerFragment;

      const batch = new THREE.BatchedMesh(
        Math.max(1, bucket.items.length),
        Math.max(3, totalReservedVerts),
        Math.max(3, totalReservedIndices),
        material,
      );
      batch.name = `StaticWorldBatch_${chunkId}_mat${bIdx}`;
      batch.perObjectFrustumCulled = true;
      batch.sortObjects = true;
      batch.castShadow = castShadow && bucket.items.some((it) => it.castShadow);
      batch.receiveShadow = receiveShadow && bucket.items.some((it) => it.receiveShadow);
      // Keep static world chunks on layer 0 (scenePass/CSM) and layer 1 (Pass 2a static Hi-Z occluders).
      batch.layers.enable(0);
      batch.layers.enable(STATIC_OCCLUDER_LAYER);

      const geomIds: number[] = [];
      for (let i = 0; i < bucket.items.length; i++) {
        const item = bucket.items[i]!;
        const geom = normGeoms[i]!;
        const rv = itemReservedVerts[i]!;
        const ri = itemReservedIndices[i]!;
        const geomId = batch.addGeometry(geom, rv, ri);
        geomIds.push(geomId);
        const instId = batch.addInstance(geomId);

        const e = item.worldMatrix.elements;
        const lx = Math.hypot(e[0]!, e[1]!, e[2]!);
        const ly = Math.hypot(e[4]!, e[5]!, e[6]!);
        const lz = Math.hypot(e[8]!, e[9]!, e[10]!);
        const det = item.worldMatrix.determinant();
        if (
          !Number.isFinite(det) ||
          det < 0 ||
          lx < BATCHED_MESH_MIN_INSTANCE_SCALE ||
          ly < BATCHED_MESH_MIN_INSTANCE_SCALE ||
          lz < BATCHED_MESH_MIN_INSTANCE_SCALE
        ) {
          this.scratchSanitizedMat.copy(item.worldMatrix);
          const se = this.scratchSanitizedMat.elements;
          const sanitizeAxis = (colOffset: number, len: number, ax: number, ay: number, az: number): void => {
            if (!Number.isFinite(len) || len < BATCHED_MESH_MIN_INSTANCE_SCALE) {
              se[colOffset] = ax * BATCHED_MESH_MIN_INSTANCE_SCALE;
              se[colOffset + 1] = ay * BATCHED_MESH_MIN_INSTANCE_SCALE;
              se[colOffset + 2] = az * BATCHED_MESH_MIN_INSTANCE_SCALE;
            }
          };
          sanitizeAxis(0, lx, 1, 0, 0);
          sanitizeAxis(4, ly, 0, 1, 0);
          sanitizeAxis(8, lz, 0, 0, 1);
          if (this.scratchSanitizedMat.determinant() < 0) {
            // Flip mirrored axis so BatchedMesh never receives a negative-determinant matrix
            if (item.sourceObject && item.sourceObject.scale.y < 0) {
              se[4] = -se[4]!;
              se[5] = -se[5]!;
              se[6] = -se[6]!;
            } else if (item.sourceObject && item.sourceObject.scale.z < 0) {
              se[8] = -se[8]!;
              se[9] = -se[9]!;
              se[10] = -se[10]!;
            } else {
              se[0] = -se[0]!;
              se[1] = -se[1]!;
              se[2] = -se[2]!;
            }
          }
          batch.setMatrixAt(instId, this.scratchSanitizedMat);
        } else {
          batch.setMatrixAt(instId, item.worldMatrix);
        }
        geom.dispose();
        totalInstances += 1;
      }

      batch.computeBoundingBox();
      batch.computeBoundingSphere();

      batches.push(batch);
      batchMetas.push({
        batch,
        allHaveTangents,
        geomIds,
        itemLodChains,
      });
      materials.push(material);
      group.add(batch);
    }

    if (dynamicSourceRoots.length > 0) {
      const convertedDynMats = new Map<THREE.Material, MeshStandardNodeMaterial>();
      const convertDynMat = (srcMat: THREE.Material): MeshStandardNodeMaterial => {
        let converted = convertedDynMats.get(srcMat);
        if (!converted) {
          const dynOv = options?.materialOverrides?.[srcMat.name];
          const built = buildStandardUvPbrNodeMaterial(
            srcMat,
            quality,
            clustered,
            dynOv ? { ...matBuildOptions, override: dynOv } : matBuildOptions,
          );
          converted = built.material;
          if (built.tapsPerFragment > maxTextureTaps) {
            maxTextureTaps = built.tapsPerFragment;
          }
          convertedDynMats.set(srcMat, converted);
          materials.push(converted);
        }
        return converted;
      };

      for (let i = 0; i < dynamicSourceRoots.length; i++) {
        const srcNode = dynamicSourceRoots[i]!;
        srcNode.matrixWorld.decompose(this.scratchPos, this.scratchQuat, this.scratchScale);
        const cloned = srcNode.clone(true);
        cloned.position.copy(this.scratchPos);
        cloned.quaternion.copy(this.scratchQuat);
        cloned.scale.copy(this.scratchScale);

        cloned.traverse((obj) => {
          // Keep dynamic nodes strictly on layer 0 so moving doors/props are not baked into static Pass 2a Hi-Z.
          obj.layers.enable(0);
          obj.layers.disable(STATIC_OCCLUDER_LAYER);
          const m = obj as THREE.Mesh;
          if (!m.isMesh) return;
          m.castShadow = castShadow && m.castShadow;
          m.receiveShadow = receiveShadow && m.receiveShadow;
          if (Array.isArray(m.material)) {
            m.material = m.material.map((subMat) => convertDynMat(subMat));
          } else if (m.material) {
            m.material = convertDynMat(m.material);
          }
        });

        group.add(cloned);
        if (srcNode.name) {
          dynNodeMap.set(srcNode.name, cloned);
          this.dynamicNodesByName.set(srcNode.name, {
            chunkId,
            obj: cloned,
            basePos: this.scratchPos.clone(),
            baseQuat: this.scratchQuat.clone(),
            baseScale: this.scratchScale.clone(),
          });
        }
      }
    }

    const clips =
      'animations' in source && Array.isArray(source.animations)
        ? source.animations
        : [];
    if (options?.animations && clips.length > 0) {
      const allowedClips =
        Array.isArray(options.animations) ? new Set(options.animations) : null;
      const mixer = new THREE.AnimationMixer(group);
      let playedAny = false;
      for (let i = 0; i < clips.length; i++) {
        const clip = clips[i]!;
        if (allowedClips && !allowedClips.has(clip.name)) continue;
        const action = mixer.clipAction(clip);
        action.enabled = true;
        action.play();
        playedAny = true;
      }
      if (playedAny) {
        this.chunkMixers.set(chunkId, { chunkId, mixer, root: group });
      }
    }

    const handle: StaticWorldChunkHandle = {
      chunkId,
      group,
      batches,
      materials,
      dynamicNodes: dynNodeMap,
      drawCallCount: batches.length,
      maxTextureTapsPerFragment: maxTextureTaps,
      instanceCount: totalInstances,
      dispose: () => {
        this.disposeChunk(chunkId);
      },
    };
    this.chunks.set(chunkId, handle);
    this.chunkMeta.set(chunkId, { batches: batchMetas });
    return handle;
  }

  /**
   * Computes vertex buffer fragmentation ratio (`[0..1]`) for a `THREE.BatchedMesh`.
   */
  public getBatchFragmentation(batch: THREE.BatchedMesh): number {
    const internal = batch as unknown as {
      _geometryInfo?: ReadonlyArray<{
        readonly active?: boolean;
        readonly reservedVertexCount?: number;
      }>;
      _nextVertexStart?: number;
    };
    const infoList = internal._geometryInfo;
    const span = internal._nextVertexStart ?? 0;
    if (!Array.isArray(infoList) || span <= 0) return 0;
    let activeVerts = 0;
    for (let i = 0; i < infoList.length; i++) {
      const g = infoList[i];
      if (g && g.active !== false) {
        activeVerts += Math.max(0, g.reservedVertexCount ?? 0);
      }
    }
    return Math.max(0, Math.min(1, (span - activeVerts) / span));
  }

  /**
   * Runs `BatchedMesh.optimize()` ONLY when fragmentation `> 0.35` and idle frame headroom
   * exceeds `6 ms` (or behind the boot loading curtain), preventing gameplay frame stalls.
   */
  public maybeOptimizeBatch(
    batch: THREE.BatchedMesh,
    headroomMs: number,
    behindCurtain = false,
  ): boolean {
    const safeHeadroom = Number.isFinite(headroomMs) ? headroomMs : 0;
    if (safeHeadroom <= BATCHED_MESH_OPTIMIZE_HEADROOM_MS && !behindCurtain) {
      return false;
    }
    const frag = this.getBatchFragmentation(batch);
    if (frag <= BATCHED_MESH_OPTIMIZE_FRAG_THRESHOLD) {
      return false;
    }
    batch.optimize();
    return true;
  }

  /** Iterates resident chunk batches and repacks fragmented ones when frame headroom permits. */
  public optimizeIdleChunks(headroomMs: number, behindCurtain = false): number {
    let optimized = 0;
    for (const chunk of this.chunks.values()) {
      for (let i = 0; i < chunk.batches.length; i++) {
        if (this.maybeOptimizeBatch(chunk.batches[i]!, headroomMs, behindCurtain)) {
          optimized += 1;
        }
      }
    }
    return optimized;
  }

  /** Extracts and attaches cooked LOD chains from `gltf` onto a resident chunk for tier swaps. */
  public async prepareChunkLodChains(chunkId: string, gltf: GLTF): Promise<number> {
    const meta = this.chunkMeta.get(chunkId);
    if (!meta) return 0;
    const lodMap = await extractCookedLodGeometries(gltf);
    const chains = Array.from(lodMap.values());
    let assigned = 0;
    let cursor = 0;
    for (const bMeta of meta.batches) {
      for (let i = 0; i < bMeta.itemLodChains.length && cursor < chains.length; i++) {
        if (bMeta.itemLodChains[i] === null) {
          bMeta.itemLodChains[i] = chains[cursor++]!;
          assigned += 1;
        }
      }
    }
    return assigned;
  }

  private trySetGeometryInBatch(
    batch: THREE.BatchedMesh,
    geomId: number,
    geom: THREE.BufferGeometry,
    allHaveTangents: boolean,
  ): boolean {
    const normGeom = normalizeGeometryForBatch(geom, allHaveTangents);
    try {
      const internal = batch as unknown as {
        _geometryInfo?: ReadonlyArray<{
          readonly active?: boolean;
          readonly reservedVertexCount?: number;
          readonly reservedIndexCount?: number;
        }>;
      };
      const gInfo = internal._geometryInfo?.[geomId];
      if (!gInfo || gInfo.active === false) {
        return false;
      }
      const needVerts = normGeom.getAttribute('position').count;
      const needIdx = normGeom.index ? normGeom.index.count : needVerts;
      if (
        (gInfo.reservedVertexCount !== undefined && needVerts > gInfo.reservedVertexCount) ||
        (gInfo.reservedIndexCount !== undefined && needIdx > gInfo.reservedIndexCount)
      ) {
        return false;
      }
      batch.setGeometryAt(geomId, normGeom);
      return true;
    } catch {
      return false;
    } finally {
      normGeom.dispose();
    }
  }

  /**
   * Swaps geometries inside a resident chunk's `BatchedMesh` in-place via `setGeometryAt()`
   * without throwing on insufficient reservation or allocating extra draw calls.
   */
  public swapChunkLod(
    chunkId: string,
    lodOrSource:
      | number
      | THREE.Object3D
      | GLTF
      | readonly THREE.BufferGeometry[]
      | ReadonlyMap<number, THREE.BufferGeometry>,
    options?: {
      readonly targetTier?: number;
      readonly batchIndex?: number;
      readonly geometryId?: number;
      readonly optimizeIfNeeded?: boolean;
      readonly frameHeadroomMs?: number;
      readonly behindCurtain?: boolean;
    },
  ): boolean {
    const meta = this.chunkMeta.get(chunkId);
    if (!meta || meta.batches.length === 0) return false;

    let anySwapped = false;

    if (typeof lodOrSource === 'number') {
      const tier = Math.max(0, Math.min(2, Math.floor(lodOrSource)));
      const startB = options?.batchIndex ?? 0;
      const endB = options?.batchIndex !== undefined ? startB + 1 : meta.batches.length;
      for (let bIdx = startB; bIdx < endB && bIdx < meta.batches.length; bIdx++) {
        const bMeta = meta.batches[bIdx]!;
        for (let i = 0; i < bMeta.geomIds.length; i++) {
          if (options?.geometryId !== undefined && bMeta.geomIds[i] !== options.geometryId) continue;
          const chain = bMeta.itemLodChains[i];
          if (!chain || chain.length === 0) continue;
          const targetGeom = chain[Math.min(tier, chain.length - 1)]!;
          if (this.trySetGeometryInBatch(bMeta.batch, bMeta.geomIds[i]!, targetGeom, bMeta.allHaveTangents)) {
            anySwapped = true;
          }
        }
      }
    } else if (Array.isArray(lodOrSource)) {
      const geoms = lodOrSource as readonly THREE.BufferGeometry[];
      const bMeta = meta.batches[options?.batchIndex ?? 0];
      if (bMeta) {
        const count = Math.min(geoms.length, bMeta.geomIds.length);
        for (let i = 0; i < count; i++) {
          const g = geoms[i];
          if (!g) continue;
          if (this.trySetGeometryInBatch(bMeta.batch, bMeta.geomIds[i]!, g, bMeta.allHaveTangents)) {
            anySwapped = true;
          }
        }
      }
    } else if (lodOrSource instanceof Map) {
      const bMeta = meta.batches[options?.batchIndex ?? 0];
      if (bMeta) {
        for (const [geomId, g] of lodOrSource) {
          if (this.trySetGeometryInBatch(bMeta.batch, geomId, g, bMeta.allHaveTangents)) {
            anySwapped = true;
          }
        }
      }
    } else {
      const srcObj = lodOrSource as THREE.Object3D | GLTF;
      const rootObj = 'scene' in srcObj ? srcObj.scene : srcObj;
      const extracted: ExtractedPrimitive[] = [];
      rootObj.traverse((obj: THREE.Object3D) => {
        const m = obj as THREE.Mesh;
        if (m.isMesh && m.visible && m.geometry) {
          splitPrimitiveByGroups(m, extracted);
        }
      });
      let cursor = 0;
      const startB = options?.batchIndex ?? 0;
      const endB = options?.batchIndex !== undefined ? startB + 1 : meta.batches.length;
      for (let bIdx = startB; bIdx < endB && bIdx < meta.batches.length; bIdx++) {
        const bMeta = meta.batches[bIdx]!;
        for (let i = 0; i < bMeta.geomIds.length && cursor < extracted.length; i++) {
          const item = extracted[cursor++]!;
          if (this.trySetGeometryInBatch(bMeta.batch, bMeta.geomIds[i]!, item.geometry, bMeta.allHaveTangents)) {
            anySwapped = true;
          }
        }
      }
    }

    if (anySwapped) {
      for (const bMeta of meta.batches) {
        bMeta.batch.computeBoundingBox();
        bMeta.batch.computeBoundingSphere();
        if (options?.optimizeIfNeeded) {
          this.maybeOptimizeBatch(
            bMeta.batch,
            options.frameHeadroomMs ?? 0,
            options.behindCurtain ?? false,
          );
        }
      }
    }

    return anySwapped;
  }

  /** Attaches clustered lighting/decals to all resident chunk materials. */
  public attachClusteredLighting(clusteredLighting: ClusteredLightingSystem): void {
    for (const chunk of this.chunks.values()) {
      for (const mat of chunk.materials) {
        clusteredLighting.applyDecalsToNodeMaterial(mat);
      }
    }
  }

  /** Attaches SH9 probe irradiance to all resident chunk materials (0 extra samplers). */
  public attachSh9Probes(sh9Probes: Sh9ProbeVolumeSet): void {
    this.sh9Probes = sh9Probes;
    for (const chunk of this.chunks.values()) {
      for (const mat of chunk.materials) {
        sh9Probes.applyToNodeMaterial(mat);
      }
    }
  }

  /** Rebinds any evicted streamed texture slots inside managed world chunk materials to `fallbackTex`. */
  public rebindEvictedTexture(
    evictedTex: THREE.Texture,
    fallbackTex: THREE.Texture,
  ): number {
    let rebound = 0;
    const slots = [
      'map',
      'normalMap',
      'roughnessMap',
      'metalnessMap',
      'aoMap',
      'emissiveMap',
    ] as const;
    for (const chunk of this.chunks.values()) {
      for (const mat of chunk.materials) {
        const rec = mat as unknown as Record<string, unknown>;
        let changed = false;
        for (const s of slots) {
          if (rec[s] === evictedTex) {
            rec[s] = fallbackTex;
            changed = true;
            rebound += 1;
          }
        }
        if (changed) mat.needsUpdate = true;
      }
    }
    return rebound;
  }

  public disposeChunk(chunkId: string): void {
    const existing = this.chunks.get(chunkId);
    if (!existing) return;
    const mixerRec = this.chunkMixers.get(chunkId);
    if (mixerRec) {
      mixerRec.mixer.stopAllAction();
      mixerRec.mixer.uncacheRoot(mixerRec.root);
      this.chunkMixers.delete(chunkId);
    }
    for (const [name, rec] of this.dynamicNodesByName) {
      if (rec.chunkId === chunkId) {
        this.dynamicNodesByName.delete(name);
      }
    }
    existing.group.parent?.remove(existing.group);
    for (const batch of existing.batches) {
      batch.dispose();
    }
    for (const mat of existing.materials) {
      mat.dispose();
    }
    this.chunks.delete(chunkId);
    this.chunkMeta.delete(chunkId);
  }

  public dispose(): void {
    for (const id of Array.from(this.chunks.keys())) {
      this.disposeChunk(id);
    }
  }
}
