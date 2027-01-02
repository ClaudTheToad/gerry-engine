import * as THREE from 'three';
import {
  IndirectStorageBufferAttribute,
  SpriteNodeMaterial,
  StorageBufferAttribute,
  type ComputeNode,
  type Node,
  type StorageBufferNode,
  type TextureNode,
  type UniformNode,
  type WebGPURenderer,
} from 'three/webgpu';
import {
  Fn,
  If,
  atomicAdd,
  atomicStore,
  clamp,
  exp,
  float,
  floor,
  globalId,
  instanceIndex,
  max,
  min,
  mix,
  sRGBTransferEOTF,
  storage,
  texture,
  uint,
  uniform,
  unpackUnorm4x8,
  uv,
  varying,
  vec2,
  vec4,
} from 'three/tsl';
import {
  VFX_ATLAS_GRID_COLS,
  VFX_ATLAS_GRID_ROWS,
  createBillboardCutoutGeometry,
  createDummyDepthTexture,
  createSoftDepthOpacityNode,
  createVfxFlipbookAtlasTexture,
  flipbookUvNode,
  syncVfxSoftCameraUniforms,
} from './vfx-atlas.js';
import {
  TAA_REACTIVE_MRT_NAME,
  VFX_REACTIVE_MASK_SCALE,
  applyVfxReactiveMaskToMaterial,
  createReactiveBlendMode,
  createVfxReactiveMaskNode,
  createVfxReactiveMrtNode,
} from './tsl-taa.js';
import {
  VFX_MAX_SOFTNESS,
  emitVfxBurstParticles,
  resolveVfxBurstDefaults,
  type VfxBurstOptions,
  type VfxResolvedBurstParams,
  type VfxSpawnWriteTarget,
} from './vfx-types.js';

export const VFX_GPU_DEFAULT_CAPACITY = 8192 as const;
export const VFX_GPU_MAX_CAPACITY = 16384 as const;
export const VFX_GPU_DEFAULT_MAX_SPAWNS = 1024 as const;

const TWO_PI = Math.PI * 2;
const INDIRECT_WORD_COUNT = 10 as const; // 2 slots x 5 u32s
const INDIRECT_ADDITIVE_BYTE_OFFSET = 20 as const; // 5 * 4 bytes

export interface VfxParticlesGpuOptions {
  readonly maxParticles?: number;
  readonly maxSpawnsPerFrame?: number;
  readonly atlasTexture?: THREE.DataTexture | null;
  readonly dummyDepthTexture?: THREE.DataTexture | null;
  readonly softDepthNode?: Node | null;
  /** Emits `clamp(alpha * 0.85, 0.0, 1.0)` into the `'reactive'` MRT attachment when active (default `true`). */
  readonly reactiveMaskEnabled?: boolean;
}

export interface VfxGpuDebugComputeNodes {
  readonly reset: ComputeNode | null;
  readonly emit: ComputeNode | null;
  readonly sim: ComputeNode | null;
}

export interface VfxGpuDebugBuffers {
  readonly bufA: StorageBufferAttribute | null;
  readonly bufB: StorageBufferAttribute | null;
  readonly bufC: StorageBufferAttribute | null;
  readonly bufD: StorageBufferAttribute | null;
  readonly spawnF32: StorageBufferAttribute | null;
  readonly spawnU32: StorageBufferAttribute | null;
  readonly visibleAlpha: StorageBufferAttribute | null;
  readonly visibleAdd: StorageBufferAttribute | null;
  readonly indirectAttr: IndirectStorageBufferAttribute | null;
}

/**
 * WebGPU Compute `vec4` SoA + Indirect Instancing particle backend (`E1` + `E3` Soft Depth).
 *
 * Strictly obeys WebGPU limits:
 * - Lazy initialization: `0` GPU buffers/textures/materials/compute nodes until first spawn.
 * - `itemSize = 4` on all `vec4`/`uvec4` `StorageBufferAttribute`s (never `itemSize = 3`).
 * - Packed RGBA8/flags/rotations stored in `Uint32Array` (`bufD`/`spawnU32`), never `Float32Array`.
 * - `<= 7` storage buffers bound in every shader stage (`reset`: 1, `emit`: 6, `sim`: 7, render: 5).
 * - Idle compute skip when `pendingSpawnCount === 0 && activeTimeLeft <= 0` (`0` GPU dispatches).
 * - Pause freeze when `dt === 0` (`0` compute dispatches while keeping active particles visible).
 */
export class VfxParticlesGpu implements VfxSpawnWriteTarget {
  public readonly maxParticles: number;
  public readonly maxSpawnsPerFrame: number;
  public readonly group = new THREE.Group();

  private readonly externalAtlasTexture: THREE.DataTexture | null;
  private readonly externalDummyDepthTexture: THREE.DataTexture | null;

  private attachedScene: THREE.Scene | null = null;
  private isInitialized = false;
  private disposed = false;

  private ownedAtlasTexture: THREE.DataTexture | null = null;
  private ownedDummyDepthTexture: THREE.DataTexture | null = null;
  private activeAtlasTexture: THREE.DataTexture | null = null;
  private activeDummyDepthTexture: THREE.DataTexture | null = null;
  private atlasTexNode: TextureNode | null = null;
  private dummyDepthTexNode: TextureNode | null = null;

  private baseGeometry: THREE.BufferGeometry | null = null;
  private alphaGeometry: THREE.InstancedBufferGeometry | null = null;
  private addGeometry: THREE.InstancedBufferGeometry | null = null;
  private alphaMaterial: SpriteNodeMaterial | null = null;
  private addMaterial: SpriteNodeMaterial | null = null;
  private alphaMeshNode: THREE.Mesh<THREE.InstancedBufferGeometry, SpriteNodeMaterial> | null = null;
  private addMeshNode: THREE.Mesh<THREE.InstancedBufferGeometry, SpriteNodeMaterial> | null = null;

  private bufAArray: Float32Array | null = null;
  private bufBArray: Float32Array | null = null;
  private bufCArray: Float32Array | null = null;
  private bufDArray: Uint32Array | null = null;
  private spawnF32Array: Float32Array | null = null;
  private spawnU32Array: Uint32Array | null = null;
  private visibleAlphaArray: Uint32Array | null = null;
  private visibleAddArray: Uint32Array | null = null;
  private indirectArray: Uint32Array | null = null;

  private bufAAttr: StorageBufferAttribute | null = null;
  private bufBAttr: StorageBufferAttribute | null = null;
  private bufCAttr: StorageBufferAttribute | null = null;
  private bufDAttr: StorageBufferAttribute | null = null;
  private spawnF32Attr: StorageBufferAttribute | null = null;
  private spawnU32Attr: StorageBufferAttribute | null = null;
  private visibleAlphaAttr: StorageBufferAttribute | null = null;
  private visibleAddAttr: StorageBufferAttribute | null = null;
  private indirectAttr: IndirectStorageBufferAttribute | null = null;

  private resetComputeNode: ComputeNode | null = null;
  private emitComputeNode: ComputeNode | null = null;
  private simComputeNode: ComputeNode | null = null;

  private uDt: UniformNode<number> | null = null;
  private uSpawnCount: UniformNode<number> | null = null;
  private uWriteCursor: UniformNode<number> | null = null;
  private uCapacity: UniformNode<number> | null = null;
  private uCameraNear: UniformNode<number> | null = null;
  private uCameraFar: UniformNode<number> | null = null;
  private uHasSoftDepth: UniformNode<number> | null = null;

  private softDepthNode: Node | null = null;
  private reactiveMaskEnabled: boolean;
  private softCameraRef: THREE.Camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
  private softCameraIsOrtho = false;

  // CPU ring horizon tracking (zero allocation, handles circular overwrite accurately)
  private cpuSlotRemainingLife: Float32Array | null = null;
  private cpuSlotMask: Uint8Array | null = null; // bit 0: alpha, bit 1: additive, bit 2: soft
  private writeCursor = 0;
  private pendingSpawnCount = 0;
  private pendingAlphaCount = 0;
  private pendingAddCount = 0;
  private pendingSoftCount = 0;
  private activeEstimateCount = 0;
  private activeAlphaCount = 0;
  private activeAddCount = 0;
  private activeSoftCount = 0;
  private remainingHorizonSec = 0;
  private totalComputeDispatches = 0;

  constructor(options?: VfxParticlesGpuOptions) {
    this.maxParticles = Math.max(
      64,
      Math.min(VFX_GPU_MAX_CAPACITY, Math.floor(options?.maxParticles ?? VFX_GPU_DEFAULT_CAPACITY)),
    );
    this.maxSpawnsPerFrame = Math.max(
      64,
      Math.min(4096, Math.floor(options?.maxSpawnsPerFrame ?? VFX_GPU_DEFAULT_MAX_SPAWNS)),
    );
    this.externalAtlasTexture = options?.atlasTexture ?? null;
    this.externalDummyDepthTexture = options?.dummyDepthTexture ?? null;
    this.softDepthNode = options?.softDepthNode ?? null;
    this.reactiveMaskEnabled = options?.reactiveMaskEnabled ?? true;
    this.group.name = 'VfxParticlesGpuGroup';
  }

  public get initialized(): boolean {
    return this.isInitialized;
  }

  public get activeEstimate(): number {
    return this.activeEstimateCount + this.pendingSpawnCount;
  }

  public get activeTimeLeft(): number {
    return this.remainingHorizonSec;
  }

  public get wantsSoftDepth(): boolean {
    return this.activeSoftCount > 0 || this.pendingSoftCount > 0;
  }

  public get reactiveEnabled(): boolean {
    return this.reactiveMaskEnabled;
  }

  public getReactiveNodes(): {
    readonly alpha: Node<'float'> | null;
    readonly additive: Node<'float'> | null;
  } {
    return {
      alpha:
        (this.alphaMaterial?.userData.reactiveNode as Node<'float'> | undefined) ?? null,
      additive:
        (this.addMaterial?.userData.reactiveNode as Node<'float'> | undefined) ?? null,
    };
  }

  /**
   * Enables or disables writing `clamp(alpha * 0.85, 0.0, 1.0)` into the `'reactive'` MRT attachment
   * (`CustomBlending` + `MaxEquation`). Safe when `scenePass` MRT omits `'reactive'` or on WebGL 2.
   */
  public setReactiveMaskEnabled(enabled: boolean): void {
    const next = Boolean(enabled);
    if (this.reactiveMaskEnabled === next) return;
    this.reactiveMaskEnabled = next;
    if (!this.isInitialized) return;
    for (const mat of [this.alphaMaterial, this.addMaterial]) {
      if (!mat || !mat.opacityNode) continue;
      applyVfxReactiveMaskToMaterial(mat, mat.opacityNode as Node<'float'>, next);
      mat.needsUpdate = true;
    }
  }

  public get computeDispatches(): number {
    return this.totalComputeDispatches;
  }

  public get alphaMesh(): THREE.Mesh<THREE.InstancedBufferGeometry, SpriteNodeMaterial> | null {
    return this.alphaMeshNode;
  }

  public get additiveMesh(): THREE.Mesh<THREE.InstancedBufferGeometry, SpriteNodeMaterial> | null {
    return this.addMeshNode;
  }

  public getDebugComputeNodes(): VfxGpuDebugComputeNodes {
    return {
      reset: this.resetComputeNode,
      emit: this.emitComputeNode,
      sim: this.simComputeNode,
    };
  }

  public getDebugBuffers(): VfxGpuDebugBuffers {
    return {
      bufA: this.bufAAttr,
      bufB: this.bufBAttr,
      bufC: this.bufCAttr,
      bufD: this.bufDAttr,
      spawnF32: this.spawnF32Attr,
      spawnU32: this.spawnU32Attr,
      visibleAlpha: this.visibleAlphaAttr,
      visibleAdd: this.visibleAddAttr,
      indirectAttr: this.indirectAttr,
    };
  }

  public getVramBytes(): number {
    if (!this.isInitialized) return 0;
    let total =
      (this.bufAArray?.byteLength ?? 0) +
      (this.bufBArray?.byteLength ?? 0) +
      (this.bufCArray?.byteLength ?? 0) +
      (this.bufDArray?.byteLength ?? 0) +
      (this.spawnF32Array?.byteLength ?? 0) +
      (this.spawnU32Array?.byteLength ?? 0) +
      (this.visibleAlphaArray?.byteLength ?? 0) +
      (this.visibleAddArray?.byteLength ?? 0) +
      (this.indirectArray?.byteLength ?? 0);

    if (this.ownedAtlasTexture) {
      total += 512 * 512 * 4;
    }
    if (this.ownedDummyDepthTexture) {
      total += 4;
    }
    if (this.baseGeometry) {
      total += 8 * 8 * 4 + 18 * 2;
    }
    return total;
  }

  public attach(scene: THREE.Scene): void {
    this.attachedScene = scene;
    if (this.isInitialized && this.group.parent !== scene) {
      scene.add(this.group);
    }
  }

  public detach(): void {
    if (this.group.parent) {
      this.group.parent.remove(this.group);
    }
    this.attachedScene = null;
  }

  /**
   * Binds or clears the injected `opaquePrePassNode` depth texture node (`E3`).
   * Sets `material.needsUpdate = true` ONLY when the node reference changes.
   */
  public setSoftDepthNode(node: Node | null): void {
    if (this.softDepthNode === node) return;
    this.softDepthNode = node;
    if (!this.isInitialized) return;
    if (this.uHasSoftDepth) {
      this.uHasSoftDepth.value = node !== null ? 1.0 : 0.0;
    }
    this.rebuildSoftDepthNodes();
  }

  public ensureInitialized(scene?: THREE.Scene | null): void {
    if (scene) {
      this.attachedScene = scene;
    }
    if (this.isInitialized) {
      if (this.attachedScene && this.group.parent !== this.attachedScene) {
        this.attachedScene.add(this.group);
      }
      return;
    }
    this.disposed = false;

    const cap = this.maxParticles;
    const maxSpawns = this.maxSpawnsPerFrame;

    // 1. Storage buffers (strict itemSize = 4 for all vec4/uvec4; u32 scalar indices)
    this.bufAArray = new Float32Array(cap * 4);
    this.bufBArray = new Float32Array(cap * 4);
    this.bufCArray = new Float32Array(cap * 4);
    this.bufDArray = new Uint32Array(cap * 4);
    this.spawnF32Array = new Float32Array(maxSpawns * 12);
    this.spawnU32Array = new Uint32Array(maxSpawns * 4);
    this.visibleAlphaArray = new Uint32Array(cap);
    this.visibleAddArray = new Uint32Array(cap);
    this.indirectArray = new Uint32Array(INDIRECT_WORD_COUNT);
    this.indirectArray[0] = 18;
    this.indirectArray[5] = 18;

    this.bufAAttr = new StorageBufferAttribute(this.bufAArray, 4);
    this.bufAAttr.name = 'VfxGpuBufA_PosAge';
    this.bufBAttr = new StorageBufferAttribute(this.bufBArray, 4);
    this.bufBAttr.name = 'VfxGpuBufB_VelLife';
    this.bufCAttr = new StorageBufferAttribute(this.bufCArray, 4);
    this.bufCAttr.name = 'VfxGpuBufC_SizeGravDrag';
    this.bufDAttr = new StorageBufferAttribute(this.bufDArray, 4);
    this.bufDAttr.name = 'VfxGpuBufD_PackedU32';
    this.spawnF32Attr = new StorageBufferAttribute(this.spawnF32Array, 4);
    this.spawnF32Attr.name = 'VfxGpuSpawnF32';
    this.spawnU32Attr = new StorageBufferAttribute(this.spawnU32Array, 4);
    this.spawnU32Attr.name = 'VfxGpuSpawnU32';
    this.visibleAlphaAttr = new StorageBufferAttribute(this.visibleAlphaArray, 1);
    this.visibleAlphaAttr.name = 'VfxGpuVisibleAlpha';
    this.visibleAddAttr = new StorageBufferAttribute(this.visibleAddArray, 1);
    this.visibleAddAttr.name = 'VfxGpuVisibleAdd';
    this.indirectAttr = new IndirectStorageBufferAttribute(this.indirectArray, 1);
    this.indirectAttr.name = 'VfxGpuIndirectArgs';

    this.cpuSlotRemainingLife = new Float32Array(cap);
    this.cpuSlotMask = new Uint8Array(cap);

    // 2. Uniforms
    const uDt = uniform(0.016, 'float') as unknown as UniformNode<number>;
    const uSpawnCount = uniform(0, 'uint') as unknown as UniformNode<number>;
    const uWriteCursor = uniform(0, 'uint') as unknown as UniformNode<number>;
    const uCapacity = uniform(cap, 'uint') as unknown as UniformNode<number>;
    const uCameraNear = uniform(0.1, 'float') as unknown as UniformNode<number>;
    const uCameraFar = uniform(1000.0, 'float') as unknown as UniformNode<number>;
    const uHasSoftDepth = uniform(this.softDepthNode !== null ? 1.0 : 0.0, 'float') as unknown as UniformNode<number>;

    this.uDt = uDt;
    this.uSpawnCount = uSpawnCount;
    this.uWriteCursor = uWriteCursor;
    this.uCapacity = uCapacity;
    this.uCameraNear = uCameraNear;
    this.uCameraFar = uCameraFar;
    this.uHasSoftDepth = uHasSoftDepth;

    // 3. Storage buffer nodes
    const bufANode = storage(this.bufAAttr, 'vec4') as unknown as StorageBufferNode<'vec4'>;
    const bufBNode = storage(this.bufBAttr, 'vec4') as unknown as StorageBufferNode<'vec4'>;
    const bufCReadCompute = storage(this.bufCAttr, 'vec4').toReadOnly() as unknown as StorageBufferNode<'vec4'>;
    const bufDReadCompute = storage(this.bufDAttr, 'uvec4').toReadOnly() as unknown as StorageBufferNode<'uvec4'>;
    const bufCWriteNode = storage(this.bufCAttr, 'vec4') as unknown as StorageBufferNode<'vec4'>;
    const bufDWriteNode = storage(this.bufDAttr, 'uvec4') as unknown as StorageBufferNode<'uvec4'>;
    const spawnF32Read = storage(this.spawnF32Attr, 'vec4').toReadOnly() as unknown as StorageBufferNode<'vec4'>;
    const spawnU32Read = storage(this.spawnU32Attr, 'uvec4').toReadOnly() as unknown as StorageBufferNode<'uvec4'>;
    const visibleAlphaWrite = storage(this.visibleAlphaAttr, 'uint') as unknown as StorageBufferNode<'uint'>;
    const visibleAddWrite = storage(this.visibleAddAttr, 'uint') as unknown as StorageBufferNode<'uint'>;
    const indirectAtomic = storage(this.indirectAttr, 'uint').toAtomic() as unknown as StorageBufferNode<'uint'>;

    const uDtNode = uDt as unknown as Node<'float'>;
    const uSpawnCountNode = uSpawnCount as unknown as Node<'uint'>;
    const uWriteCursorNode = uWriteCursor as unknown as Node<'uint'>;
    const uCapacityNode = uCapacity as unknown as Node<'uint'>;

    // Pass 1: Reset indirect instance counts (1 storage buffer <= 8)
    const resetFn = Fn(() => {
      const gid = globalId.x.toConst();
      If(gid.equal(uint(0)), () => {
        atomicStore(indirectAtomic.element(uint(0)), uint(18));
        atomicStore(indirectAtomic.element(uint(1)), uint(0));
        atomicStore(indirectAtomic.element(uint(2)), uint(0));
        atomicStore(indirectAtomic.element(uint(3)), uint(0));
        atomicStore(indirectAtomic.element(uint(4)), uint(0));
        atomicStore(indirectAtomic.element(uint(5)), uint(18));
        atomicStore(indirectAtomic.element(uint(6)), uint(0));
        atomicStore(indirectAtomic.element(uint(7)), uint(0));
        atomicStore(indirectAtomic.element(uint(8)), uint(0));
        atomicStore(indirectAtomic.element(uint(9)), uint(0));
      });
    });
    const resetKernel = (
      resetFn() as unknown as { computeKernel: (ws: number[]) => ComputeNode }
    ).computeKernel([1, 1, 1]);
    resetKernel.setName('VfxParticlesIndirectReset');
    this.resetComputeNode = resetKernel;

    // Pass 2: Ring-buffer particle emission (6 storage buffers <= 8)
    const emitFn = Fn(() => {
      const gid = globalId.x.toConst();
      If(gid.lessThan(uSpawnCountNode), () => {
        const dst = uWriteCursorNode.add(gid).mod(uCapacityNode).toConst();
        const srcBase = gid.mul(uint(3)).toConst();
        bufANode.element(dst).assign(spawnF32Read.element(srcBase));
        bufBNode.element(dst).assign(spawnF32Read.element(srcBase.add(uint(1))));
        bufCWriteNode.element(dst).assign(spawnF32Read.element(srcBase.add(uint(2))));
        bufDWriteNode.element(dst).assign(spawnU32Read.element(gid));
      });
    });
    const emitKernel = (
      emitFn() as unknown as { computeKernel: (ws: number[]) => ComputeNode }
    ).computeKernel([64, 1, 1]);
    emitKernel.setName('VfxParticlesRingEmit');
    this.emitComputeNode = emitKernel;

    // Pass 3: Euler + exponential drag integration + alpha/additive compaction (7 storage buffers <= 8)
    const simFn = Fn(() => {
      const gid = globalId.x.toConst();
      If(gid.lessThan(uCapacityNode), () => {
        const a = bufANode.element(gid).toConst();
        const b = bufBNode.element(gid).toConst();
        const maxLife = b.w.toConst();
        const newAge = a.w.add(uDtNode).toConst();

        If(maxLife.greaterThan(float(0.0)).and(newAge.lessThan(maxLife)), () => {
          const c = bufCReadCompute.element(gid).toConst();
          const d = bufDReadCompute.element(gid).toConst();

          const damp = exp(max(c.w, float(0.0)).negate().mul(uDtNode)).toConst();
          const nextVx = b.x.mul(damp);
          const nextVy = b.y.mul(damp).add(c.z.mul(uDtNode));
          const nextVz = b.z.mul(damp);

          const nextPx = a.x.add(nextVx.mul(uDtNode));
          const nextPy = a.y.add(nextVy.mul(uDtNode));
          const nextPz = a.z.add(nextVz.mul(uDtNode));

          bufANode.element(gid).assign(vec4(nextPx, nextPy, nextPz, newAge));
          bufBNode.element(gid).assign(vec4(nextVx, nextVy, nextVz, maxLife));

          const isAdd = d.z.bitAnd(uint(1)).equal(uint(1));
          If(isAdd, () => {
            const outSlot = atomicAdd(indirectAtomic.element(uint(6)), uint(1)).toConst();
            visibleAddWrite.element(outSlot).assign(gid);
          }).Else(() => {
            const outSlot = atomicAdd(indirectAtomic.element(uint(1)), uint(1)).toConst();
            visibleAlphaWrite.element(outSlot).assign(gid);
          });
        }).Else(() => {
          If(maxLife.greaterThan(float(0.0)), () => {
            bufBNode.element(gid).assign(vec4(b.xyz, float(0.0)));
          });
        });
      });
    });
    const simKernel = (
      simFn() as unknown as { computeKernel: (ws: number[]) => ComputeNode }
    ).computeKernel([64, 1, 1]);
    simKernel.setName('VfxParticlesSimStep');
    this.simComputeNode = simKernel;

    // 4. Textures & Persson cutout geometry
    if (this.externalAtlasTexture) {
      this.activeAtlasTexture = this.externalAtlasTexture;
    } else {
      this.ownedAtlasTexture = createVfxFlipbookAtlasTexture();
      this.activeAtlasTexture = this.ownedAtlasTexture;
    }
    if (this.externalDummyDepthTexture) {
      this.activeDummyDepthTexture = this.externalDummyDepthTexture;
    } else {
      this.ownedDummyDepthTexture = createDummyDepthTexture();
      this.activeDummyDepthTexture = this.ownedDummyDepthTexture;
    }
    this.atlasTexNode = texture(this.activeAtlasTexture);
    this.dummyDepthTexNode = texture(this.activeDummyDepthTexture);

    this.baseGeometry = createBillboardCutoutGeometry();

    const makeInstancedGeom = (indirectOffset: number, label: string): THREE.InstancedBufferGeometry => {
      const g = new THREE.InstancedBufferGeometry();
      g.name = label;
      g.index = this.baseGeometry!.index;
      for (const [attrName, attr] of Object.entries(this.baseGeometry!.attributes)) {
        if (attr) g.setAttribute(attrName, attr);
      }
      g.instanceCount = 0;
      g.setIndirect(this.indirectAttr!, indirectOffset);
      return g;
    };

    this.alphaGeometry = makeInstancedGeom(0, 'VfxGpuAlphaOctagonGeom');
    this.addGeometry = makeInstancedGeom(INDIRECT_ADDITIVE_BYTE_OFFSET, 'VfxGpuAddOctagonGeom');

    // Read-only render bindings (5 storage buffers <= 8)
    const bufAReadRender = storage(this.bufAAttr, 'vec4').toReadOnly() as unknown as StorageBufferNode<'vec4'>;
    const bufBReadRender = storage(this.bufBAttr, 'vec4').toReadOnly() as unknown as StorageBufferNode<'vec4'>;
    const bufCReadRender = storage(this.bufCAttr, 'vec4').toReadOnly() as unknown as StorageBufferNode<'vec4'>;
    const bufDReadRender = storage(this.bufDAttr, 'uvec4').toReadOnly() as unknown as StorageBufferNode<'uvec4'>;
    const visibleAlphaRead = storage(this.visibleAlphaAttr, 'uint').toReadOnly() as unknown as StorageBufferNode<'uint'>;
    const visibleAddRead = storage(this.visibleAddAttr, 'uint').toReadOnly() as unknown as StorageBufferNode<'uint'>;

    this.alphaMaterial = this.createBucketMaterial(
      'VfxGpuAlphaSpriteMat',
      THREE.NormalBlending,
      visibleAlphaRead,
      bufAReadRender,
      bufBReadRender,
      bufCReadRender,
      bufDReadRender,
    );
    this.addMaterial = this.createBucketMaterial(
      'VfxGpuAdditiveSpriteMat',
      THREE.AdditiveBlending,
      visibleAddRead,
      bufAReadRender,
      bufBReadRender,
      bufCReadRender,
      bufDReadRender,
    );

    this.alphaMeshNode = new THREE.Mesh(this.alphaGeometry, this.alphaMaterial);
    this.alphaMeshNode.name = 'VfxGpuAlphaParticles';
    this.alphaMeshNode.frustumCulled = false;
    this.alphaMeshNode.matrixAutoUpdate = false;
    this.alphaMeshNode.visible = false;
    this.alphaMeshNode.renderOrder = 10;

    this.addMeshNode = new THREE.Mesh(this.addGeometry, this.addMaterial);
    this.addMeshNode.name = 'VfxGpuAdditiveParticles';
    this.addMeshNode.frustumCulled = false;
    this.addMeshNode.matrixAutoUpdate = false;
    this.addMeshNode.visible = false;
    this.addMeshNode.renderOrder = 11;

    this.group.add(this.alphaMeshNode, this.addMeshNode);
    if (this.attachedScene && this.group.parent !== this.attachedScene) {
      this.attachedScene.add(this.group);
    }

    this.isInitialized = true;
  }

  private createBucketMaterial(
    name: string,
    blending: THREE.Blending,
    visibleRead: StorageBufferNode<'uint'>,
    bufARead: StorageBufferNode<'vec4'>,
    bufBRead: StorageBufferNode<'vec4'>,
    bufCRead: StorageBufferNode<'vec4'>,
    bufDRead: StorageBufferNode<'uvec4'>,
  ): SpriteNodeMaterial {
    const mat = new SpriteNodeMaterial({
      name,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending,
      side: THREE.DoubleSide,
      alphaTest: 0.002,
    });

    const pIdx = visibleRead.element(instanceIndex);
    const a = bufARead.element(pIdx);
    const b = bufBRead.element(pIdx);
    const c = bufCRead.element(pIdx);
    const d = bufDRead.element(pIdx);

    const t = clamp(a.w.div(max(b.w, float(1e-5))), float(0.0), float(1.0));
    const size = mix(c.x, c.y, t);

    const packedRotSpin = d.w;
    const initRot = float(packedRotSpin.bitAnd(uint(0xffff))).mul(float(TWO_PI / 65535.0));
    const spin = float(packedRotSpin.shiftRight(uint(16)).bitAnd(uint(0xffff)))
      .mul(float(64.0 / 65535.0))
      .sub(float(32.0));

    mat.positionNode = a.xyz as unknown as Node;
    mat.scaleNode = vec2(size, size) as unknown as Node;
    mat.rotationNode = initRot.add(spin.mul(a.w)) as unknown as Node;

    const colStart = unpackUnorm4x8(d.x) as unknown as Node<'vec4'>;
    const colEnd = unpackUnorm4x8(d.y) as unknown as Node<'vec4'>;
    const vColor = varying(mix(colStart, colEnd, t), 'vVfxGpuColor') as unknown as Node<'vec4'>;

    const packedMisc = d.z;
    const softByte = float(packedMisc.shiftRight(uint(8)).bitAnd(uint(0xff)));
    const softnessVal = softByte.mul(float(VFX_MAX_SOFTNESS / 255.0));
    const frameStart = float(packedMisc.shiftRight(uint(16)).bitAnd(uint(0xff)));
    const frameCount = max(float(packedMisc.shiftRight(uint(24)).bitAnd(uint(0xff))), float(1.0));
    const localFrame = min(floor(t.mul(frameCount)), frameCount.sub(float(1.0)));
    const frameVal = frameStart.add(localFrame);
    const vMisc = varying(vec2(frameVal, softnessVal), 'vVfxGpuMisc') as unknown as Node<'vec2'>;

    const atlasUv = flipbookUvNode(VFX_ATLAS_GRID_COLS, VFX_ATLAS_GRID_ROWS, vMisc.x, uv());
    const atlasSample = this.atlasTexNode!.sample(atlasUv);

    const linearColor = sRGBTransferEOTF(vColor.rgb) as unknown as Node<'vec3'>;
    mat.colorNode = linearColor.mul(atlasSample.rgb) as unknown as Node<'vec3'>;
    mat.userData.vfxBaseAlpha = atlasSample.a.mul(vColor.a);
    mat.userData.vfxSoftness = vMisc.y;
    mat.opacityNode = this.buildSoftDepthOpacityNode(
      mat.userData.vfxBaseAlpha as Node<'float'>,
      mat.userData.vfxSoftness as Node<'float'>,
    ) as unknown as Node;
    applyVfxReactiveMaskToMaterial(
      mat,
      mat.opacityNode as Node<'float'>,
      this.reactiveMaskEnabled,
    );

    return mat;
  }

  private buildSoftDepthOpacityNode(
    baseAlpha: Node<'float'>,
    softnessNode: Node<'float'>,
  ): Node<'float'> {
    return createSoftDepthOpacityNode(
      baseAlpha,
      softnessNode,
      this.softDepthNode as TextureNode | null,
      this.dummyDepthTexNode!,
      this.uCameraNear!,
      this.uCameraFar!,
      this.uHasSoftDepth!,
      this.softCameraRef,
    );
  }

  private rebuildSoftDepthNodes(): void {
    for (const mat of [this.alphaMaterial, this.addMaterial]) {
      if (!mat) continue;
      const baseAlpha = mat.userData.vfxBaseAlpha as Node<'float'> | undefined;
      const softness = mat.userData.vfxSoftness as Node<'float'> | undefined;
      if (!baseAlpha || !softness) continue;
      mat.opacityNode = this.buildSoftDepthOpacityNode(baseAlpha, softness) as unknown as Node;
      applyVfxReactiveMaskToMaterial(
        mat,
        mat.opacityNode as Node<'float'>,
        this.reactiveMaskEnabled,
      );
      mat.needsUpdate = true;
    }
  }

  public queueBurst(opts?: VfxBurstOptions, seedOffset = 0, countScale = 1): number {
    if (this.disposed) return 0;
    const resolved = resolveVfxBurstDefaults(opts);
    if (resolved.count <= 0) return 0;
    return this.queueResolvedBurst(resolved, seedOffset, countScale);
  }

  /** Queues a pre-resolved burst with optional `countScale` or explicit `countOverride` (zero-GC). */
  public queueResolvedBurst(
    resolved: VfxResolvedBurstParams,
    seedOffset = 0,
    countScale = 1,
    countOverride?: number,
  ): number {
    if (this.disposed) return 0;
    const rawCount =
      countOverride !== undefined ? Math.max(0, Math.floor(countOverride)) : resolved.count;
    if (rawCount <= 0) return 0;
    const safeScale =
      typeof countScale === 'number' && Number.isFinite(countScale)
        ? Math.max(0, Math.min(1, countScale))
        : 1;
    const scaledCount =
      safeScale >= 0.9999 ? rawCount : Math.max(1, Math.round(rawCount * safeScale));
    this.ensureInitialized(this.attachedScene);
    const before = this.pendingSpawnCount;
    if (scaledCount === resolved.count) {
      emitVfxBurstParticles(resolved, this, seedOffset);
    } else {
      const prevCount = resolved.count;
      (resolved as { count: number }).count = scaledCount;
      try {
        emitVfxBurstParticles(resolved, this, seedOffset);
      } finally {
        (resolved as { count: number }).count = prevCount;
      }
    }
    return this.pendingSpawnCount - before;
  }

  public writeParticle(
    px: number,
    py: number,
    pz: number,
    initAge: number,
    vx: number,
    vy: number,
    vz: number,
    maxLife: number,
    startSize: number,
    endSize: number,
    gravity: number,
    drag: number,
    rgbaStartU32: number,
    rgbaEndU32: number,
    packedBlendSoftFlipU32: number,
    packedRotSpinU32: number,
  ): void {
    if (this.disposed) return;
    if (!this.isInitialized) {
      this.ensureInitialized(this.attachedScene);
    }
    if (this.pendingSpawnCount >= this.maxSpawnsPerFrame) return;

    const idx = this.pendingSpawnCount;
    const fBase = idx * 12;
    const uBase = idx * 4;
    const fArr = this.spawnF32Array!;
    const uArr = this.spawnU32Array!;

    fArr[fBase] = px;
    fArr[fBase + 1] = py;
    fArr[fBase + 2] = pz;
    fArr[fBase + 3] = initAge;

    fArr[fBase + 4] = vx;
    fArr[fBase + 5] = vy;
    fArr[fBase + 6] = vz;
    fArr[fBase + 7] = maxLife;

    fArr[fBase + 8] = startSize;
    fArr[fBase + 9] = endSize;
    fArr[fBase + 10] = gravity;
    fArr[fBase + 11] = drag;

    uArr[uBase] = rgbaStartU32 >>> 0;
    uArr[uBase + 1] = rgbaEndU32 >>> 0;
    uArr[uBase + 2] = packedBlendSoftFlipU32 >>> 0;
    uArr[uBase + 3] = packedRotSpinU32 >>> 0;

    const isAdd = (packedBlendSoftFlipU32 & 1) === 1;
    const hasSoft = ((packedBlendSoftFlipU32 >>> 8) & 0xff) > 0;
    if (isAdd) {
      this.pendingAddCount += 1;
    } else {
      this.pendingAlphaCount += 1;
    }
    if (hasSoft) {
      this.pendingSoftCount += 1;
    }
    this.pendingSpawnCount = idx + 1;
  }

  private commitPendingSlotsToCpuTracking(): number {
    const count = this.pendingSpawnCount;
    if (count <= 0) return 0;

    const cap = this.maxParticles;
    const fArr = this.spawnF32Array!;
    const uArr = this.spawnU32Array!;
    const remArr = this.cpuSlotRemainingLife!;
    const maskArr = this.cpuSlotMask!;

    for (let i = 0; i < count; i++) {
      const dst = (this.writeCursor + i) % cap;
      const fBase = i * 12;
      const uBase = i * 4;
      const initAge = fArr[fBase + 3] ?? 0;
      const maxLife = fArr[fBase + 7] ?? 0;
      const rem = Math.max(0, maxLife - initAge);
      const packedMisc = uArr[uBase + 2] ?? 0;
      const isAdd = (packedMisc & 1) === 1;
      const hasSoft = ((packedMisc >>> 8) & 0xff) > 0;
      remArr[dst] = rem;
      maskArr[dst] = rem > 0 ? ((isAdd ? 2 : 1) | (hasSoft ? 4 : 0)) : 0;
    }

    this.writeCursor = (this.writeCursor + count) % cap;
    this.pendingSpawnCount = 0;
    this.pendingAlphaCount = 0;
    this.pendingAddCount = 0;
    this.pendingSoftCount = 0;
    return count;
  }

  private stepCpuSlotHorizon(dt: number): void {
    const cap = this.maxParticles;
    const remArr = this.cpuSlotRemainingLife!;
    const maskArr = this.cpuSlotMask!;

    let active = 0;
    let alpha = 0;
    let add = 0;
    let soft = 0;
    let maxRem = 0;

    for (let i = 0; i < cap; i++) {
      const rem = remArr[i]!;
      if (rem <= 0) continue;
      const nextRem = rem - dt;
      if (nextRem <= 0) {
        remArr[i] = 0;
        maskArr[i] = 0;
      } else {
        remArr[i] = nextRem;
        const mask = maskArr[i]!;
        active += 1;
        if ((mask & 2) !== 0) add += 1;
        else alpha += 1;
        if ((mask & 4) !== 0) soft += 1;
        if (nextRem > maxRem) maxRem = nextRem;
      }
    }

    this.activeEstimateCount = active;
    this.activeAlphaCount = alpha;
    this.activeAddCount = add;
    this.activeSoftCount = soft;
    this.remainingHorizonSec = maxRem;
  }

  private syncIndirectMeshState(): void {
    if (this.alphaGeometry) {
      this.alphaGeometry.instanceCount = this.activeAlphaCount;
    }
    if (this.addGeometry) {
      this.addGeometry.instanceCount = this.activeAddCount;
    }
    if (this.alphaMeshNode) {
      this.alphaMeshNode.visible = this.activeAlphaCount > 0;
    }
    if (this.addMeshNode) {
      this.addMeshNode.visible = this.activeAddCount > 0;
    }
  }

  /**
   * Advances GPU simulation and indirect draw compaction for the frame.
   * Returns the number of compute passes dispatched (`0` when idle or paused).
   */
  public update(
    dtSeconds: number,
    camera: THREE.Camera,
    renderer?: WebGPURenderer | null,
  ): number {
    if (!this.isInitialized || this.disposed) return 0;

    this.softCameraRef = camera;
    if (
      syncVfxSoftCameraUniforms(
        camera,
        this.uCameraNear,
        this.uCameraFar,
        this.softCameraIsOrtho,
      )
    ) {
      this.softCameraIsOrtho = !this.softCameraIsOrtho;
      this.rebuildSoftDepthNodes();
    }

    const rawDt = Number.isFinite(dtSeconds) ? dtSeconds : 0;
    const dt = rawDt > 0 ? Math.min(rawDt, 0.1) : 0;

    // Pause freeze: skip compute emit & sim while preserving visibility & instanceCount (> 0 for r188 drawIndexedIndirect)
    if (dt <= 0) {
      this.syncIndirectMeshState();
      return 0;
    }

    // Idle compute skip: zero GPU work when no particles are queued or alive
    if (this.pendingSpawnCount === 0 && this.remainingHorizonSec <= 0) {
      this.syncIndirectMeshState();
      return 0;
    }

    const spawnCount = this.pendingSpawnCount;
    const cursorBeforeEmit = this.writeCursor;
    if (spawnCount > 0) {
      this.spawnF32Attr!.clearUpdateRanges();
      this.spawnF32Attr!.addUpdateRange(0, spawnCount * 12);
      this.spawnF32Attr!.needsUpdate = true;

      this.spawnU32Attr!.clearUpdateRanges();
      this.spawnU32Attr!.addUpdateRange(0, spawnCount * 4);
      this.spawnU32Attr!.needsUpdate = true;

      this.uSpawnCount!.value = spawnCount;
      this.uWriteCursor!.value = cursorBeforeEmit;
      this.commitPendingSlotsToCpuTracking();
    }

    this.uDt!.value = dt;
    this.stepCpuSlotHorizon(dt);

    let dispatches = 0;
    const computeFn =
      renderer && typeof (renderer as unknown as { compute?: unknown }).compute === 'function'
        ? (renderer as unknown as {
            compute: (node: ComputeNode, size: number[]) => void;
          })
        : null;

    if (computeFn && this.resetComputeNode && this.emitComputeNode && this.simComputeNode) {
      computeFn.compute(this.resetComputeNode, [1, 1, 1]);
      dispatches += 1;

      if (spawnCount > 0) {
        const emitGroups = Math.max(1, Math.ceil(spawnCount / 64));
        computeFn.compute(this.emitComputeNode, [emitGroups, 1, 1]);
        dispatches += 1;
      }

      const simGroups = Math.max(1, Math.ceil(this.maxParticles / 64));
      computeFn.compute(this.simComputeNode, [simGroups, 1, 1]);
      dispatches += 1;

      this.totalComputeDispatches += dispatches;
    }

    this.syncIndirectMeshState();

    return dispatches;
  }

  public clear(): void {
    this.pendingSpawnCount = 0;
    this.pendingAlphaCount = 0;
    this.pendingAddCount = 0;
    this.pendingSoftCount = 0;
    this.activeEstimateCount = 0;
    this.activeAlphaCount = 0;
    this.activeAddCount = 0;
    this.activeSoftCount = 0;
    this.remainingHorizonSec = 0;

    if (!this.isInitialized) return;

    this.cpuSlotRemainingLife?.fill(0);
    this.cpuSlotMask?.fill(0);

    if (this.bufBArray && this.bufBAttr) {
      this.bufBArray.fill(0);
      this.bufBAttr.needsUpdate = true;
    }
    if (this.indirectArray && this.indirectAttr) {
      this.indirectArray.fill(0);
      this.indirectArray[0] = 18;
      this.indirectArray[5] = 18;
      this.indirectAttr.needsUpdate = true;
    }
    this.syncIndirectMeshState();
  }

  public dispose(): void {
    this.clear();
    this.detach();

    this.resetComputeNode?.dispose();
    this.emitComputeNode?.dispose();
    this.simComputeNode?.dispose();
    this.resetComputeNode = null;
    this.emitComputeNode = null;
    this.simComputeNode = null;

    this.alphaGeometry?.dispose();
    this.addGeometry?.dispose();
    this.baseGeometry?.dispose();
    this.alphaGeometry = null;
    this.addGeometry = null;
    this.baseGeometry = null;

    this.alphaMaterial?.dispose();
    this.addMaterial?.dispose();
    this.alphaMaterial = null;
    this.addMaterial = null;

    if (this.alphaMeshNode) this.group.remove(this.alphaMeshNode);
    if (this.addMeshNode) this.group.remove(this.addMeshNode);
    this.alphaMeshNode = null;
    this.addMeshNode = null;

    this.ownedAtlasTexture?.dispose();
    this.ownedDummyDepthTexture?.dispose();
    this.ownedAtlasTexture = null;
    this.ownedDummyDepthTexture = null;
    this.activeAtlasTexture = null;
    this.activeDummyDepthTexture = null;
    this.atlasTexNode = null;
    this.dummyDepthTexNode = null;

    this.bufAArray = null;
    this.bufBArray = null;
    this.bufCArray = null;
    this.bufDArray = null;
    this.spawnF32Array = null;
    this.spawnU32Array = null;
    this.visibleAlphaArray = null;
    this.visibleAddArray = null;
    this.indirectArray = null;

    this.bufAAttr = null;
    this.bufBAttr = null;
    this.bufCAttr = null;
    this.bufDAttr = null;
    this.spawnF32Attr = null;
    this.spawnU32Attr = null;
    this.visibleAlphaAttr = null;
    this.visibleAddAttr = null;
    this.indirectAttr = null;

    this.cpuSlotRemainingLife = null;
    this.cpuSlotMask = null;
    this.uDt = null;
    this.uSpawnCount = null;
    this.uWriteCursor = null;
    this.uCapacity = null;
    this.uCameraNear = null;
    this.uCameraFar = null;
    this.uHasSoftDepth = null;

    this.isInitialized = false;
    this.disposed = true;
  }
}

export {
  TAA_REACTIVE_MRT_NAME,
  VFX_REACTIVE_MASK_SCALE,
  applyVfxReactiveMaskToMaterial,
  createReactiveBlendMode,
  createVfxReactiveMaskNode,
  createVfxReactiveMrtNode,
};
