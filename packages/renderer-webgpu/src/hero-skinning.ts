import * as THREE from 'three';
import {
  MeshStandardNodeMaterial,
  type Node,
  type UniformNode,
} from 'three/webgpu';
import { uniform } from 'three/tsl';
import { clone as cloneSkinnedHierarchy } from 'three/addons/utils/SkeletonUtils.js';
import { RENDER_HERO_MAX_COUNT } from '@gerry-engine/abi';
import { applyAnimVariationAndFxToMaterial } from './tsl-surface-quality.js';
import { decodeAnimClipPhase } from './vat-asset.js';
import type { RenderHeroSample, WasmRenderArenaSync } from './wasm-arena-sync.js';

export interface HeroArchetypeDescriptor {
  readonly archetypeId: number;
  readonly source: THREE.Object3D;
  readonly clips: readonly THREE.AnimationClip[];
  readonly maxPoolSize?: number;
  readonly castShadow?: boolean;
  readonly receiveShadow?: boolean;
}

interface PooledHeroInstance {
  readonly root: THREE.Object3D;
  readonly modelRoot: THREE.Object3D;
  readonly skinnedMeshes: THREE.SkinnedMesh[];
  readonly ownedMaterials: MeshStandardNodeMaterial[];
  readonly uHeroVariation: UniformNode<number>;
  readonly uHeroFx: UniformNode<number>;
  readonly mixer: THREE.AnimationMixer;
  readonly actions: THREE.AnimationAction[];
  readonly archetypeId: number;
  entityId: number;
  active: boolean;
}

function createHeroSlotNodeMaterial(
  srcMat: THREE.Material,
  archetypeId: number,
  uHeroVariation: UniformNode<number>,
  uHeroFx: UniformNode<number>,
): MeshStandardNodeMaterial {
  let nodeMat: MeshStandardNodeMaterial;
  const asNodeMat = srcMat as Partial<MeshStandardNodeMaterial>;
  if (asNodeMat.isMeshStandardNodeMaterial) {
    nodeMat = srcMat.clone() as MeshStandardNodeMaterial;
    nodeMat.userData = { ...(srcMat.userData ?? {}) };
    delete nodeMat.userData.animVariationFxApplied;
  } else {
    const std = srcMat as THREE.MeshStandardMaterial;
    nodeMat = new MeshStandardNodeMaterial({
      name: std.name || `HeroMat_${archetypeId}`,
      color: std.color?.isColor ? std.color.clone() : new THREE.Color(0xffffff),
      roughness: typeof std.roughness === 'number' ? std.roughness : 0.6,
      metalness: typeof std.metalness === 'number' ? std.metalness : 0.1,
      emissive: std.emissive?.isColor ? std.emissive.clone() : new THREE.Color(0x000000),
      emissiveIntensity:
        typeof std.emissiveIntensity === 'number' ? std.emissiveIntensity : 0.0,
      map: std.map ?? null,
      normalMap: std.normalMap ?? null,
      normalScale: std.normalScale?.isVector2
        ? std.normalScale.clone()
        : new THREE.Vector2(1, 1),
      roughnessMap: std.roughnessMap ?? null,
      metalnessMap: std.metalnessMap ?? null,
      aoMap: std.aoMap ?? null,
      aoMapIntensity: typeof std.aoMapIntensity === 'number' ? std.aoMapIntensity : 1.0,
      bumpMap: std.bumpMap ?? null,
      bumpScale: typeof std.bumpScale === 'number' ? std.bumpScale : 1.0,
      emissiveMap: std.emissiveMap ?? null,
      alphaMap: std.alphaMap ?? null,
      envMapIntensity: typeof std.envMapIntensity === 'number' ? std.envMapIntensity : 1.0,
      flatShading: Boolean(std.flatShading),
      wireframe: Boolean(std.wireframe),
      transparent: Boolean(std.transparent),
      opacity: typeof std.opacity === 'number' ? std.opacity : 1.0,
      alphaTest: std.alphaTest ?? 0,
      side: std.side ?? THREE.FrontSide,
      depthWrite: std.depthWrite ?? true,
      depthTest: std.depthTest ?? true,
      toneMapped: std.toneMapped ?? true,
      vertexColors: Boolean(std.vertexColors),
    });
    nodeMat.userData = { ...(srcMat.userData ?? {}) };
  }

  applyAnimVariationAndFxToMaterial(
    nodeMat,
    uHeroVariation as unknown as Node<'float'>,
    uHeroFx as unknown as Node<'float'>,
  );

  // Share 1 compiled shader program across all <=32 hero slots of the same archetype material
  const sharedBaseKey = `HeroSkinned_${archetypeId}_${srcMat.uuid}`;
  nodeMat.customProgramCacheKey = () =>
    nodeMat.outputNode
      ? `${sharedBaseKey}_out_${nodeMat.outputNode.getCacheKey(true)}`
      : sharedBaseKey;

  return nodeMat;
}

interface RegisteredArchetype {
  readonly archetypeId: number;
  readonly source: THREE.Object3D;
  readonly clips: readonly THREE.AnimationClip[];
  readonly maxPoolSize: number;
  readonly castShadow: boolean;
  readonly receiveShadow: boolean;
  readonly pool: PooledHeroInstance[];
}

/**
 * Manages the GPU skeletal skinning hero tier (`<= 32` pooled `THREE.SkinnedMesh` instances
 * backed by Three's RGBA32F `Skeleton.boneTexture`).
 *
 * Heroes are posed deterministically per frame from `RenderHeroRecord` `(clip, phase)` via
 * `AnimationMixer` so VAT <-> Hero distance swaps are frame-accurate and pop-free.
 */
export class HeroSkinningManager {
  private readonly scene: THREE.Scene;
  private readonly maxHeroes: number;
  private readonly archetypes = new Map<number, RegisteredArchetype>();
  private readonly entityToInstance = new Map<number, PooledHeroInstance>();
  private readonly matchedScratch: (PooledHeroInstance | null)[] = new Array(
    RENDER_HERO_MAX_COUNT,
  ).fill(null);
  private readonly heroSample: RenderHeroSample = {
    posScale: [0, 0, 0, 1],
    rotQuat: [0, 0, 0, 1],
    clipPhaseA: 0,
    clipBlendB: 0,
    variation: 0,
    fx: 0,
    entityId: 0,
    archetypeId: 0,
    flags: 0,
  };
  private readonly clipDecodeScratch: [number, number] = [0, 0];
  private readonly blendDecodeScratch: [number, number] = [0, 0];
  private activeHeroCount = 0;

  constructor(scene: THREE.Scene, maxHeroes: number = RENDER_HERO_MAX_COUNT) {
    this.scene = scene;
    this.maxHeroes = Math.max(1, Math.min(RENDER_HERO_MAX_COUNT, maxHeroes));
  }

  public get currentActiveCount(): number {
    return this.activeHeroCount;
  }

  /** Registers an animated GLTF / SkinnedMesh hierarchy + clips for hero promotion. */
  public registerArchetype(desc: HeroArchetypeDescriptor): void {
    const id = desc.archetypeId >>> 0;
    this.unregisterArchetype(id);
    this.archetypes.set(id, {
      archetypeId: id,
      source: desc.source,
      clips: [...desc.clips],
      maxPoolSize: Math.max(
        1,
        Math.min(this.maxHeroes, desc.maxPoolSize ?? this.maxHeroes),
      ),
      castShadow: desc.castShadow ?? true,
      receiveShadow: desc.receiveShadow ?? true,
      pool: [],
    });
  }

  public unregisterArchetype(archetypeId: number): void {
    const id = archetypeId >>> 0;
    const prev = this.archetypes.get(id);
    if (!prev) return;
    for (const [entityId, inst] of this.entityToInstance) {
      if (inst.archetypeId === id) {
        this.entityToInstance.delete(entityId);
      }
    }
    for (const inst of prev.pool) {
      this.disposePooledInstance(inst);
    }
    this.archetypes.delete(id);
  }

  public getPooledCount(archetypeId: number): number {
    return this.archetypes.get(archetypeId >>> 0)?.pool.length ?? 0;
  }

  public getActiveInstances(archetypeId: number): THREE.Object3D[] {
    const arch = this.archetypes.get(archetypeId >>> 0);
    if (!arch) return [];
    const out: THREE.Object3D[] = [];
    for (const inst of arch.pool) {
      if (inst.active) out.push(inst.root);
    }
    return out;
  }

  public getInstanceForEntity(entityId: number): THREE.Object3D | null {
    return this.entityToInstance.get(entityId >>> 0)?.root ?? null;
  }

  /** Computes exact resident VRAM footprint of all pooled `Skeleton.boneTexture` GPU buffers. */
  public getBoneTexturesVramBytes(): number {
    let total = 0;
    const seen = new Set<THREE.Texture>();
    for (const arch of this.archetypes.values()) {
      for (const inst of arch.pool) {
        for (const sm of inst.skinnedMeshes) {
          const tex = sm.skeleton.boneTexture;
          if (!tex || seen.has(tex)) continue;
          seen.add(tex);
          const img = tex.image as { width?: number; height?: number; data?: ArrayBufferView } | undefined;
          if (img?.data && typeof img.data.byteLength === 'number') {
            total += img.data.byteLength;
          } else if (img && typeof img.width === 'number' && typeof img.height === 'number') {
            total += img.width * img.height * 16;
          }
        }
      }
    }
    return total;
  }

  private acquireInstance(arch: RegisteredArchetype): PooledHeroInstance | null {
    for (const inst of arch.pool) {
      if (!inst.active) {
        inst.active = true;
        return inst;
      }
    }
    if (arch.pool.length >= arch.maxPoolSize) {
      return null;
    }

    const cloned = cloneSkinnedHierarchy(arch.source);
    // Preserve baked GLTF local rotation/scale inside an outer pivot group (canceling any
    // non-zero authored root translation even when AnimationClips animate root `.position`).
    const pivot = new THREE.Group();
    pivot.name = cloned.name ? `${cloned.name}_Pivot` : 'HeroPivot';
    const offsetGroup = new THREE.Group();
    offsetGroup.name = cloned.name ? `${cloned.name}_Offset` : 'HeroOffset';
    offsetGroup.position.copy(cloned.position).negate();
    offsetGroup.add(cloned);
    pivot.add(offsetGroup);

    const uHeroVariation = uniform(0, 'float') as unknown as UniformNode<number>;
    const uHeroFx = uniform(0, 'float') as unknown as UniformNode<number>;
    const ownedMaterials: MeshStandardNodeMaterial[] = [];
    const convertedBySource = new Map<THREE.Material, MeshStandardNodeMaterial>();

    const convertSlotMaterial = (srcMat: THREE.Material): MeshStandardNodeMaterial => {
      let converted = convertedBySource.get(srcMat);
      if (!converted) {
        converted = createHeroSlotNodeMaterial(
          srcMat,
          arch.archetypeId,
          uHeroVariation,
          uHeroFx,
        );
        convertedBySource.set(srcMat, converted);
        ownedMaterials.push(converted);
      }
      return converted;
    };

    const skinnedMeshes: THREE.SkinnedMesh[] = [];
    cloned.traverse((obj) => {
      if ((obj as THREE.SkinnedMesh).isSkinnedMesh) {
        const sm = obj as THREE.SkinnedMesh;
        sm.frustumCulled = false;
        sm.castShadow = arch.castShadow;
        sm.receiveShadow = arch.receiveShadow;
        if (Array.isArray(sm.material)) {
          sm.material = sm.material.map((m) => convertSlotMaterial(m));
        } else if (sm.material) {
          sm.material = convertSlotMaterial(sm.material);
        }
        sm.skeleton.computeBoneTexture();
        skinnedMeshes.push(sm);
      } else if ((obj as THREE.Mesh).isMesh) {
        const mesh = obj as THREE.Mesh;
        mesh.castShadow = arch.castShadow;
        mesh.receiveShadow = arch.receiveShadow;
      }
    });

    const mixer = new THREE.AnimationMixer(cloned);
    const actions: THREE.AnimationAction[] = arch.clips.map((clip) => {
      const action = mixer.clipAction(clip);
      action.enabled = true;
      action.play();
      action.setEffectiveWeight(0);
      return action;
    });

    pivot.visible = false;
    this.scene.add(pivot);

    const created: PooledHeroInstance = {
      root: pivot,
      modelRoot: cloned,
      skinnedMeshes,
      ownedMaterials,
      uHeroVariation,
      uHeroFx,
      mixer,
      actions,
      archetypeId: arch.archetypeId,
      entityId: -1,
      active: true,
    };
    arch.pool.push(created);
    return created;
  }

  private poseInstance(inst: PooledHeroInstance, sample: RenderHeroSample): void {
    inst.root.position.set(sample.posScale[0], sample.posScale[1], sample.posScale[2]);
    const scale = Number.isFinite(sample.posScale[3]) && sample.posScale[3] > 0 ? sample.posScale[3] : 1;
    inst.root.scale.setScalar(scale);

    const [qx, qy, qz, qw] = sample.rotQuat;
    const qLen = Math.hypot(qx, qy, qz, qw);
    if (qLen > 1e-6) {
      const inv = 1 / qLen;
      inst.root.quaternion.set(qx * inv, qy * inv, qz * inv, qw * inv);
    } else {
      inst.root.quaternion.identity();
    }
    inst.root.visible = true;
    inst.root.updateMatrixWorld(true);

    const [clipAIdx, phaseA] = decodeAnimClipPhase(
      sample.clipPhaseA,
      this.clipDecodeScratch,
    );
    const [clipBIdx, blendB] = decodeAnimClipPhase(
      sample.clipBlendB,
      this.blendDecodeScratch,
    );

    const actions = inst.actions;
    const hasBlend =
      blendB > 0.001 && clipBIdx < actions.length && clipBIdx !== clipAIdx;
    const weightA = hasBlend ? 1 - blendB : 1;

    for (let i = 0; i < actions.length; i++) {
      const act = actions[i]!;
      const clip = act.getClip();
      const dur = clip.duration > 0 ? clip.duration : 1;
      if (i === clipAIdx) {
        act.enabled = true;
        act.paused = false;
        act.setEffectiveWeight(weightA);
        act.time = phaseA * dur;
      } else if (hasBlend && i === clipBIdx) {
        act.enabled = true;
        act.paused = false;
        act.setEffectiveWeight(blendB);
        act.time = phaseA * dur;
      } else {
        act.setEffectiveWeight(0);
      }
    }

    inst.uHeroVariation.value = Number.isFinite(sample.variation) ? sample.variation : 0;
    inst.uHeroFx.value = Number.isFinite(sample.fx) ? sample.fx : 0;

    // Zero-delta update evaluates interpolants directly at action.time without temporal drift
    inst.mixer.update(0);
    for (let i = 0; i < inst.skinnedMeshes.length; i++) {
      const sm = inst.skinnedMeshes[i]!;
      sm.skeleton.update();
    }
  }

  /**
   * Synchronizes pooled hero `SkinnedMesh` transforms and skeletal poses from `RenderHeroTable`.
   */
  public syncFromArena(arenaSync: WasmRenderArenaSync, heroCount: number): number {
    for (const arch of this.archetypes.values()) {
      for (const inst of arch.pool) {
        inst.active = false;
      }
    }

    const clamped = Math.max(0, Math.min(this.maxHeroes, heroCount));
    let posedCount = 0;

    // Pass 1: preserve stable entityId -> PooledHeroInstance bindings across spawns/despawns/swaps
    for (let i = 0; i < clamped; i++) {
      arenaSync.readHero(i, this.heroSample);
      const archId = this.heroSample.archetypeId >>> 0;
      const arch = this.archetypes.get(archId);
      if (!arch) {
        this.matchedScratch[i] = null;
        continue;
      }
      const entityId = this.heroSample.entityId >>> 0;
      const existing = this.entityToInstance.get(entityId);
      if (existing && existing.archetypeId === archId && !existing.active) {
        existing.active = true;
        this.matchedScratch[i] = existing;
        this.poseInstance(existing, this.heroSample);
        posedCount += 1;
      } else {
        this.matchedScratch[i] = null;
      }
    }

    // Release stale entities before acquiring slots for newly spawned heroes
    for (const [entityId, inst] of this.entityToInstance) {
      if (!inst.active) {
        inst.entityId = -1;
        this.entityToInstance.delete(entityId);
      }
    }

    // Pass 2: assign pooled instances for newly entered heroes (and fallback legacy entityId=0 collisions)
    for (let i = 0; i < clamped; i++) {
      if (this.matchedScratch[i] !== null) continue;
      arenaSync.readHero(i, this.heroSample);
      const archId = this.heroSample.archetypeId >>> 0;
      const arch = this.archetypes.get(archId);
      if (!arch) continue;
      const inst = this.acquireInstance(arch);
      if (!inst) continue;
      const entityId = this.heroSample.entityId >>> 0;
      inst.entityId = entityId;
      if (!this.entityToInstance.has(entityId)) {
        this.entityToInstance.set(entityId, inst);
      }
      this.poseInstance(inst, this.heroSample);
      posedCount += 1;
    }

    for (const arch of this.archetypes.values()) {
      for (const inst of arch.pool) {
        if (!inst.active) {
          inst.root.visible = false;
        }
      }
    }

    this.activeHeroCount = posedCount;
    return posedCount;
  }

  private disposePooledInstance(inst: PooledHeroInstance): void {
    inst.mixer.stopAllAction();
    inst.mixer.uncacheRoot(inst.modelRoot);
    this.scene.remove(inst.root);
    for (const mat of inst.ownedMaterials) {
      mat.dispose();
    }
    for (const sm of inst.skinnedMeshes) {
      sm.skeleton.dispose();
    }
  }

  public dispose(): void {
    for (const arch of this.archetypes.values()) {
      for (const inst of arch.pool) {
        this.disposePooledInstance(inst);
      }
    }
    this.entityToInstance.clear();
    this.archetypes.clear();
    this.activeHeroCount = 0;
  }
}
