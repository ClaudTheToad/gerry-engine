import * as THREE from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { float, texture } from 'three/tsl';
import type { GLTF } from 'three/addons/loaders/GLTFLoader.js';
import type { ClusteredLightingSystem } from './clustered-lighting.js';
import type { QualityPreset } from './types.js';

export const STATIC_WORLD_MAX_DRAWS_PER_CHUNK = 12 as const;
export const STATIC_WORLD_MOBILE_MAX_TEXTURE_TAPS = 3 as const;

export interface CookedMeshLodDescriptor {
  readonly lodIndex: number;
  readonly ratio: number;
  readonly indexCount: number;
  readonly maxError: number;
  readonly accessor: number;
}

export interface StaticWorldChunkOptions {
  readonly chunkId?: string;
  readonly quality?: QualityPreset;
  readonly maxDrawsPerChunk?: number;
  readonly clusteredLighting?: ClusteredLightingSystem | null;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
}

export interface StaticWorldChunkHandle {
  readonly chunkId: string;
  readonly group: THREE.Group;
  readonly batches: readonly THREE.BatchedMesh[];
  readonly materials: readonly MeshStandardNodeMaterial[];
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

function normalizeGeometryForBatch(
  src: THREE.BufferGeometry,
  requireTangent: boolean,
): THREE.BufferGeometry {
  const out = new THREE.BufferGeometry();
  const posAttr = src.getAttribute('position');
  const vertCount = posAttr.count;

  out.setAttribute('position', posAttr);

  const nrmAttr = src.getAttribute('normal');
  if (nrmAttr) {
    out.setAttribute('normal', nrmAttr);
  } else {
    out.computeVertexNormals();
  }

  const uvAttr = src.getAttribute('uv');
  if (uvAttr) {
    out.setAttribute('uv', uvAttr);
  } else {
    out.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array(vertCount * 2), 2));
  }

  if (requireTangent) {
    const tanAttr = src.getAttribute('tangent');
    if (tanAttr) {
      out.setAttribute('tangent', tanAttr);
    } else {
      const tan = new Float32Array(vertCount * 4);
      for (let i = 0; i < vertCount; i++) {
        tan[i * 4] = 1;
        tan[i * 4 + 3] = 1;
      }
      out.setAttribute('tangent', new THREE.Float32BufferAttribute(tan, 4));
    }
  }

  if (src.index) {
    out.setIndex(src.index);
  } else {
    const idx = vertCount <= 65535 ? new Uint16Array(vertCount) : new Uint32Array(vertCount);
    for (let i = 0; i < vertCount; i++) idx[i] = i;
    out.setIndex(new THREE.BufferAttribute(idx, 1));
  }
  out.computeBoundingBox();
  out.computeBoundingSphere();
  return out;
}

function buildStandardUvPbrNodeMaterial(
  srcMat: THREE.Material,
  quality: QualityPreset,
  clusteredLighting?: ClusteredLightingSystem | null,
): { material: MeshStandardNodeMaterial; tapsPerFragment: number } {
  const std = srcMat as THREE.MeshStandardMaterial;
  const mat = new MeshStandardNodeMaterial({
    name: std.name || 'StaticWorldUvPBR',
    color: std.color?.isColor ? std.color.clone() : new THREE.Color(0xd8dee9),
    roughness: typeof std.roughness === 'number' ? std.roughness : 0.65,
    metalness: typeof std.metalness === 'number' ? std.metalness : 0.05,
    emissive: std.emissive?.isColor ? std.emissive.clone() : new THREE.Color(0x000000),
    emissiveIntensity: typeof std.emissiveIntensity === 'number' ? std.emissiveIntensity : 0,
    side: std.side ?? THREE.FrontSide,
    alphaTest: std.alphaTest ?? 0,
    transparent: Boolean(std.transparent),
    opacity: typeof std.opacity === 'number' ? std.opacity : 1,
  });

  // Strict standard UV PBR: <= 3 texture taps per fragment on mobile (albedo, normal, ORM/roughness)
  // replacing 9-tap triplanar architectural sampling.
  let taps = 0;
  const maxTaps =
    quality === 'mobile-balanced' ? STATIC_WORLD_MOBILE_MAX_TEXTURE_TAPS : 5;

  if (std.map && taps < maxTaps) {
    mat.map = std.map;
    taps += 1;
  }

  const sharedOrmTex =
    std.roughnessMap && std.metalnessMap && std.roughnessMap === std.metalnessMap
      ? std.roughnessMap
      : null;

  if (sharedOrmTex && taps < maxTaps) {
    const ormNode = texture(sharedOrmTex);
    mat.roughnessNode = ormNode.g.mul(float(std.roughness ?? 1.0));
    mat.metalnessNode = ormNode.b.mul(float(std.metalness ?? 1.0));
    if (std.aoMap === sharedOrmTex) {
      mat.aoNode = ormNode.r;
    }
    taps += 1; // Single ORM texture tap yields Occlusion + Roughness + Metalness
  } else {
    if (std.roughnessMap && taps < maxTaps) {
      mat.roughnessMap = std.roughnessMap;
      taps += 1;
    }
    if (std.metalnessMap && std.metalnessMap !== std.roughnessMap && taps < maxTaps) {
      mat.metalnessMap = std.metalnessMap;
      taps += 1;
    }
    if (std.aoMap && std.aoMap !== std.roughnessMap && taps < maxTaps) {
      mat.aoMap = std.aoMap;
      taps += 1;
    }
  }

  if (std.normalMap && taps < maxTaps) {
    mat.normalMap = std.normalMap;
    mat.normalScale.copy(std.normalScale ?? new THREE.Vector2(1, 1));
    taps += 1;
  }

  if (std.emissiveMap && taps < maxTaps) {
    mat.emissiveMap = std.emissiveMap;
    taps += 1;
  }

  if (clusteredLighting) {
    clusteredLighting.applyDecalsToNodeMaterial(mat);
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

/**
 * Multi-material static world chunk builder:
 * ingests cooked `.glb` environment chunks, groups primitives by material ID into strictly
 * `1 BatchedMesh per material` (`<= 12` draw calls/chunk), uses standard UV PBR (`<= 3`
 * texture taps/fragment on mobile), and attaches Clustered Forward+ decals.
 */
export class StaticWorldChunkBuilder {
  private readonly quality: QualityPreset;
  private readonly clusteredLighting: ClusteredLightingSystem | null;
  private readonly chunks = new Map<string, StaticWorldChunkHandle>();
  private chunkCounter = 0;

  constructor(
    quality: QualityPreset = 'competitive-120hz',
    clusteredLighting: ClusteredLightingSystem | null = null,
  ) {
    this.quality = quality;
    this.clusteredLighting = clusteredLighting;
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

  /** Builds a batched multi-material static chunk from a `THREE.Object3D` or loaded `GLTF`. */
  public buildChunk(
    source: THREE.Object3D | GLTF,
    options?: StaticWorldChunkOptions,
  ): StaticWorldChunkHandle {
    const chunkId = options?.chunkId ?? `static_chunk_${this.chunkCounter++}`;
    this.disposeChunk(chunkId);

    const rootObj = 'scene' in source ? source.scene : source;
    rootObj.updateMatrixWorld(true);

    const extracted: ExtractedPrimitive[] = [];
    rootObj.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      if (!mesh.isMesh || !mesh.visible) return;
      splitPrimitiveByGroups(mesh, extracted);
    });

    const maxDraws = Math.max(
      1,
      options?.maxDrawsPerChunk ?? STATIC_WORLD_MAX_DRAWS_PER_CHUNK,
    );
    const quality = options?.quality ?? this.quality;
    const clustered =
      options?.clusteredLighting !== undefined
        ? options.clusteredLighting
        : this.clusteredLighting;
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

    const handle: StaticWorldChunkHandle = {
      chunkId,
      group,
      batches,
      materials,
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
