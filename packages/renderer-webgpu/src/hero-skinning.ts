import * as THREE from 'three';
import { clone as cloneSkinnedHierarchy } from 'three/addons/utils/SkeletonUtils.js';
import { RENDER_HERO_MAX_COUNT } from '@gerry-engine/abi';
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
  readonly skinnedMeshes: THREE.SkinnedMesh[];
  readonly mixer: THREE.AnimationMixer;
  readonly actions: THREE.AnimationAction[];
  active: boolean;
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
    const skinnedMeshes: THREE.SkinnedMesh[] = [];
    cloned.traverse((obj) => {
      if ((obj as THREE.SkinnedMesh).isSkinnedMesh) {
        const sm = obj as THREE.SkinnedMesh;
        sm.frustumCulled = false;
        sm.castShadow = arch.castShadow;
        sm.receiveShadow = arch.receiveShadow;
        sm.skeleton.computeBoneTexture();
        skinnedMeshes.push(sm);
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

    cloned.visible = false;
    this.scene.add(cloned);

    const created: PooledHeroInstance = {
      root: cloned,
      skinnedMeshes,
      mixer,
      actions,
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
        act.time = 0;
      } else {
        act.setEffectiveWeight(0);
      }
    }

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

    for (let i = 0; i < clamped; i++) {
      arenaSync.readHero(i, this.heroSample);
      const arch = this.archetypes.get(this.heroSample.archetypeId >>> 0);
      if (!arch) continue;
      const inst = this.acquireInstance(arch);
      if (!inst) continue;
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
    inst.mixer.uncacheRoot(inst.root);
    this.scene.remove(inst.root);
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
    this.archetypes.clear();
    this.activeHeroCount = 0;
  }
}
