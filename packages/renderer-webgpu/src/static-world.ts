import * as THREE from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { float, materialColor, materialRoughness, normalMap, texture, uv, vec2, vec3, vec4 } from 'three/tsl';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import type { ClusteredLightingSystem } from './clustered-lighting.js';
import { createProceduralMaterialPreset } from './procedural-pbr-assets.js';
import {
  applyGeometricSpecularAA,
  sampleHexTiledNormalTexture,
  sampleHexTiledTexture,
} from './tsl-surface-quality.js';
import type {
  AntiTilingMode,
  ProceduralMaterialPresetName,
  QualityPreset,
} from './types.js';

export const STATIC_WORLD_MAX_DRAWS_PER_CHUNK = 12 as const;
export const STATIC_WORLD_MOBILE_MAX_TEXTURE_TAPS = 3 as const;

export interface CookedMeshLodDescriptor {
  readonly lodIndex: number;
  readonly ratio: number;
  readonly indexCount: number;
  readonly maxError: number;
  readonly accessor: number;
}

export interface ChunkMaterialOverrideSpec {
  readonly color?: number;
  readonly roughness?: number;
  readonly metalness?: number;
  readonly emissive?: number;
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
}

export interface StandardUvPbrMaterialOptions {
  readonly isWebGPU?: boolean;
  readonly specularAa?: boolean;
  readonly specularAaVariance?: number;
  readonly antiTiling?: AntiTilingMode;
  readonly materialPreset?: ProceduralMaterialPresetName;
  readonly hexScale?: number;
  readonly hexRotStrength?: number;
}

export interface StaticWorldChunkOptions {
  readonly chunkId?: string;
  readonly quality?: QualityPreset;
  readonly isWebGPU?: boolean;
  readonly specularAa?: boolean;
  readonly specularAaVariance?: number;
  readonly antiTiling?: AntiTilingMode;
  readonly materialPreset?: ProceduralMaterialPresetName;
  readonly maxDrawsPerChunk?: number;
  readonly clusteredLighting?: ClusteredLightingSystem | null;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
  readonly excludeNodes?: readonly string[];
  readonly excludePrefixes?: readonly string[];
  readonly dynamicNodes?: readonly string[];
  readonly dynamicPrefixes?: readonly string[];
  readonly animations?: boolean | readonly string[];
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
}

interface MaterialGroupBucket {
  readonly key: string;
  readonly sourceMaterial: THREE.Material;
  readonly items: ExtractedPrimitive[];
}

function getMaterialGroupingKey(mat: THREE.Material): string {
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
  return `${mat.type}:${colorHex}:${r}:${m}:${mapId}:${nrmId}:${roughId}:${metalId}:${aoId}:${emId}`;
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
  const materialPreset =
    options?.materialPreset ??
    (std.userData?.materialPreset as ProceduralMaterialPresetName | undefined);
  const ownedPresetSet =
    materialPreset && !std.map && !std.normalMap && !std.roughnessMap
      ? createProceduralMaterialPreset(materialPreset)
      : null;

  const albedoTex = std.map ?? ownedPresetSet?.albedoMap ?? null;
  const normalTex = std.normalMap ?? ownedPresetSet?.normalMap ?? null;
  const roughTex = std.roughnessMap ?? ownedPresetSet?.ormMap ?? null;
  const metalTex =
    std.metalnessMap ?? (ownedPresetSet ? ownedPresetSet.ormMap : null);
  const aoTex = std.aoMap ?? (ownedPresetSet ? ownedPresetSet.ormMap : null);

  const roughValue =
    ownedPresetSet && !std.roughnessMap
      ? 1.0
      : typeof std.roughness === 'number'
        ? std.roughness
        : 0.65;
  const metalValue =
    ownedPresetSet && !std.metalnessMap
      ? 1.0
      : typeof std.metalness === 'number'
        ? std.metalness
        : 0.05;

  const mat = new MeshStandardNodeMaterial({
    name: std.name || (materialPreset ? `StaticWorldPreset_${materialPreset}` : 'StaticWorldUvPBR'),
    color: std.color?.isColor ? std.color.clone() : new THREE.Color(0xd8dee9),
    roughness: roughValue,
    metalness: metalValue,
    emissive: std.emissive?.isColor ? std.emissive.clone() : new THREE.Color(0x000000),
    emissiveIntensity: typeof std.emissiveIntensity === 'number' ? std.emissiveIntensity : 0,
    side: std.side ?? THREE.FrontSide,
    alphaTest: std.alphaTest ?? 0,
    transparent: Boolean(std.transparent),
    opacity: typeof std.opacity === 'number' ? std.opacity : 1,
  });

  if (ownedPresetSet) {
    mat.addEventListener('dispose', () => {
      ownedPresetSet.dispose();
    });
  }

  const isWebGPU = Boolean(options?.isWebGPU);
  const antiTiling =
    options?.antiTiling ??
    (std.userData?.antiTiling as AntiTilingMode | undefined) ??
    'none';
  const useHexTiling =
    isWebGPU && quality !== 'mobile-balanced' && antiTiling === 'hex';
  const hexScale = options?.hexScale ?? 1.0;
  const hexRotStrength = options?.hexRotStrength ?? 1.0;

  // Strict standard UV PBR: <= 3 texture taps per fragment on mobile (albedo, normal, ORM/roughness)
  // replacing 9-tap triplanar architectural sampling. Hex-tiling is gated strictly on Desktop WebGPU.
  let taps = 0;
  const maxTaps =
    quality === 'mobile-balanced' ? STATIC_WORLD_MOBILE_MAX_TEXTURE_TAPS : 5;
  const mapTapWeight = useHexTiling ? 3 : 1;

  if (albedoTex && taps < maxTaps) {
    if (useHexTiling) {
      const hexAlbedo = sampleHexTiledTexture(
        albedoTex,
        uv(),
        hexScale,
        hexRotStrength,
        { isWebGPU: true },
      );
      mat.colorNode = vec4(
        vec3(materialColor).mul(hexAlbedo.rgb),
        hexAlbedo.a,
      ) as unknown as typeof mat.colorNode;
    } else {
      mat.map = albedoTex;
    }
    taps += mapTapWeight;
  }

  const sharedOrmTex =
    roughTex && metalTex && roughTex === metalTex ? roughTex : null;

  if (sharedOrmTex && taps < (useHexTiling ? Number.MAX_SAFE_INTEGER : maxTaps)) {
    const ormNode = useHexTiling
      ? sampleHexTiledTexture(sharedOrmTex, uv(), hexScale, hexRotStrength, {
          isWebGPU: true,
        })
      : texture(sharedOrmTex);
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
    if (useHexTiling) {
      const hexNorm01 = sampleHexTiledNormalTexture(
        normalTex,
        uv(),
        hexScale,
        hexRotStrength,
        { isWebGPU: true },
      );
      mat.normalNode = normalMap(
        hexNorm01,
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

  if (clusteredLighting) {
    clusteredLighting.applyDecalsToNodeMaterial(mat);
  }

  const specularAaEnabled =
    options?.specularAa !== false && std.userData?.specularAa !== false;
  if (specularAaEnabled) {
    // Specular AA uses pure ALU (0 texture taps), preserving mobile <= 3 texture tap budget.
    mat.roughnessNode = applyGeometricSpecularAA(
      mat.roughnessNode ?? materialRoughness,
      options?.specularAaVariance,
    ) as unknown as typeof mat.roughnessNode;
  }

  return { material: mat, tapsPerFragment: taps };
}

/**
 * Extracts cooked 3-tier `LOD0 / LOD1 / LOD2` geometries embedded via `extras.gerryLods`
 * from a loaded `.glb` (`GLTF`), sharing LOD0 vertex attribute buffers across LOD IBOs.
 */
export async function extractCookedLodGeometries(
  gltf: GLTF,
): Promise<Map<THREE.Object3D, readonly THREE.BufferGeometry[]>> {
  const result = new Map<THREE.Object3D, readonly THREE.BufferGeometry[]>();
  const meshJobs: Array<{ mesh: THREE.Mesh; lodEntries: CookedMeshLodDescriptor[] }> = [];

  gltf.scene.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (!mesh.isMesh || !mesh.geometry) return;
    const rawLods =
      (mesh.geometry.userData?.gerryLods as CookedMeshLodDescriptor[] | undefined) ??
      (mesh.userData?.gerryLods as CookedMeshLodDescriptor[] | undefined);
    if (!Array.isArray(rawLods) || rawLods.length === 0) return;
    const sorted = [...rawLods].sort((a, b) => a.lodIndex - b.lodIndex);
    meshJobs.push({ mesh, lodEntries: sorted });
  });

  for (const job of meshJobs) {
    const baseGeom = job.mesh.geometry;
    const chain: THREE.BufferGeometry[] = [];
    for (let i = 0; i < job.lodEntries.length; i++) {
      const entry = job.lodEntries[i]!;
      if (i === 0) {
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

/**
 * Multi-material static world chunk builder:
 * ingests cooked `.glb` environment chunks, groups primitives by material ID into strictly
 * `1 BatchedMesh per material` (`<= 12` draw calls/chunk), uses standard UV PBR (`<= 3`
 * texture taps/fragment on mobile), and attaches Clustered Forward+ decals.
 */
export class StaticWorldChunkBuilder {
  private readonly quality: QualityPreset;
  private readonly clusteredLighting: ClusteredLightingSystem | null;
  private readonly isWebGPU: boolean;
  private readonly chunks = new Map<string, StaticWorldChunkHandle>();
  private readonly dynamicNodesByName = new Map<string, DynamicNodeRecord>();
  private readonly chunkMixers = new Map<string, ChunkMixerRecord>();
  private readonly scratchPos = new THREE.Vector3();
  private readonly scratchQuat = new THREE.Quaternion();
  private readonly scratchScale = new THREE.Vector3();
  private readonly scratchDeltaQuat = new THREE.Quaternion();
  private chunkCounter = 0;

  constructor(
    quality: QualityPreset = 'competitive-120hz',
    clusteredLighting: ClusteredLightingSystem | null = null,
    isWebGPU = false,
  ) {
    this.quality = quality;
    this.clusteredLighting = clusteredLighting;
    this.isWebGPU = isWebGPU;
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
    };
    const castShadow = options?.castShadow ?? true;
    const receiveShadow = options?.receiveShadow ?? true;

    const bucketsMap = new Map<string, MaterialGroupBucket>();
    for (const item of extracted) {
      const key = getMaterialGroupingKey(item.material);
      let bucket = bucketsMap.get(key);
      if (!bucket) {
        bucket = { key, sourceMaterial: item.material, items: [] };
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
    const materials: MeshStandardNodeMaterial[] = [];
    const dynNodeMap = new Map<string, THREE.Object3D>();
    let maxTextureTaps = 0;
    let totalInstances = 0;

    for (let bIdx = 0; bIdx < buckets.length; bIdx++) {
      const bucket = buckets[bIdx]!;
      const allHaveTangents = bucket.items.every(
        (it) => it.geometry.getAttribute('tangent') !== undefined,
      );

      let maxVerts = 0;
      let maxIndices = 0;
      const normGeoms: THREE.BufferGeometry[] = [];
      for (const item of bucket.items) {
        const ng = normalizeGeometryForBatch(item.geometry, allHaveTangents);
        normGeoms.push(ng);
        maxVerts += ng.getAttribute('position').count;
        maxIndices += ng.index ? ng.index.count : ng.getAttribute('position').count;
      }

      const { material, tapsPerFragment } = buildStandardUvPbrNodeMaterial(
        bucket.sourceMaterial,
        quality,
        clustered,
        matBuildOptions,
      );
      if (tapsPerFragment > maxTextureTaps) maxTextureTaps = tapsPerFragment;

      const batch = new THREE.BatchedMesh(
        Math.max(1, bucket.items.length),
        Math.max(3, maxVerts),
        Math.max(3, maxIndices),
        material,
      );
      batch.name = `StaticWorldBatch_${chunkId}_mat${bIdx}`;
      batch.perObjectFrustumCulled = true;
      batch.sortObjects = true;
      batch.castShadow = castShadow && bucket.items.some((it) => it.castShadow);
      batch.receiveShadow = receiveShadow && bucket.items.some((it) => it.receiveShadow);

      for (let i = 0; i < bucket.items.length; i++) {
        const item = bucket.items[i]!;
        const geom = normGeoms[i]!;
        const geomId = batch.addGeometry(geom);
        const instId = batch.addInstance(geomId);
        batch.setMatrixAt(instId, item.worldMatrix);
        geom.dispose();
        totalInstances += 1;
      }

      batch.computeBoundingBox();
      batch.computeBoundingSphere();

      batches.push(batch);
      materials.push(material);
      group.add(batch);
    }

    if (dynamicSourceRoots.length > 0) {
      const convertedDynMats = new Map<THREE.Material, MeshStandardNodeMaterial>();
      const convertDynMat = (srcMat: THREE.Material): MeshStandardNodeMaterial => {
        let converted = convertedDynMats.get(srcMat);
        if (!converted) {
          const built = buildStandardUvPbrNodeMaterial(
            srcMat,
            quality,
            clustered,
            matBuildOptions,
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
    return handle;
  }

  /** Attaches clustered lighting/decals to all resident chunk materials. */
  public attachClusteredLighting(clusteredLighting: ClusteredLightingSystem): void {
    for (const chunk of this.chunks.values()) {
      for (const mat of chunk.materials) {
        clusteredLighting.applyDecalsToNodeMaterial(mat);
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
  }

  public dispose(): void {
    for (const id of Array.from(this.chunks.keys())) {
      this.disposeChunk(id);
    }
  }
}
