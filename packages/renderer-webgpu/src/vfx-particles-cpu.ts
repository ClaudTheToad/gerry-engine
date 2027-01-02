import * as THREE from 'three';
import {
  SpriteNodeMaterial,
  type Node,
  type TextureNode,
  type UniformNode,
} from 'three/webgpu';
import {
  attribute,
  sRGBTransferEOTF,
  texture,
  uniform,
  uv,
  varying,
  vec2,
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
  emitVfxBurstParticles,
  resolveVfxBurstDefaults,
  stepParticleCpuMath,
  unpackVfxRgba8,
  unpackVfxRotSpin,
  unpackVfxSoftness,
  type VfxBurstOptions,
  type VfxCpuStepScratch,
  type VfxResolvedBurstParams,
  type VfxSpawnWriteTarget,
} from './vfx-types.js';

export const VFX_CPU_DEFAULT_CAPACITY = 2048 as const;

export interface VfxParticlesCpuOptions {
  readonly maxParticles?: number;
  readonly atlasTexture?: THREE.DataTexture | null;
  readonly dummyDepthTexture?: THREE.DataTexture | null;
  readonly softDepthNode?: Node | null;
  /** Emits `clamp(alpha * 0.85, 0.0, 1.0)` into the `'reactive'` MRT attachment when active (default `true`). */
  readonly reactiveMaskEnabled?: boolean;
}

export interface VfxCpuDebugGeometries {
  readonly alphaGeometry: THREE.InstancedBufferGeometry | null;
  readonly additiveGeometry: THREE.InstancedBufferGeometry | null;
  readonly alphaCount: number;
  readonly additiveCount: number;
}

/**
 * WebGL 2 & Mobile zero-alloc CPU SoA particle fallback (`E2` + `E3` Soft Depth).
 *
 * - Lazy initialization: `0` allocations until first spawn / `ensureInitialized()`.
 * - Zero object allocations per frame during `update()`.
 * - Strictly `itemSize = 4` on all `InstancedBufferAttribute`s:
 *   `aPosSize = vec4(px, py, pz, size)`,
 *   `aColorRot = vec4(r, g, b, a)`,
 *   `aMisc = vec4(rot, frame, softness, 0)`.
 * - Updates two Persson-cutout `Mesh(InstancedBufferGeometry, SpriteNodeMaterial)` buckets
 *   (`alpha` and `additive`) with `geom.instanceCount` and `addUpdateRange(0, count * 4)`.
 */
export class VfxParticlesCpu implements VfxSpawnWriteTarget {
  public readonly maxParticles: number;
  public readonly group = new THREE.Group();

  private readonly externalAtlasTexture: THREE.DataTexture | null;
  private readonly externalDummyDepthTexture: THREE.DataTexture | null;

  private attachedScene: THREE.Scene | null = null;
  private isInitialized = false;
  private disposed = false;

  private ownedAtlasTexture: THREE.DataTexture | null = null;
  private ownedDummyDepthTexture: THREE.DataTexture | null = null;
  private atlasTexNode: TextureNode | null = null;
  private dummyDepthTexNode: TextureNode | null = null;

  private baseGeometry: THREE.BufferGeometry | null = null;
  private alphaGeometry: THREE.InstancedBufferGeometry | null = null;
  private addGeometry: THREE.InstancedBufferGeometry | null = null;
  private alphaMaterial: SpriteNodeMaterial | null = null;
  private addMaterial: SpriteNodeMaterial | null = null;
  private alphaMeshNode: THREE.Mesh<THREE.InstancedBufferGeometry, SpriteNodeMaterial> | null = null;
  private addMeshNode: THREE.Mesh<THREE.InstancedBufferGeometry, SpriteNodeMaterial> | null = null;

  private alphaPosSizeAttr: THREE.InstancedBufferAttribute | null = null;
  private alphaColorRotAttr: THREE.InstancedBufferAttribute | null = null;
  private alphaMiscAttr: THREE.InstancedBufferAttribute | null = null;
  private addPosSizeAttr: THREE.InstancedBufferAttribute | null = null;
  private addColorRotAttr: THREE.InstancedBufferAttribute | null = null;
  private addMiscAttr: THREE.InstancedBufferAttribute | null = null;

  private alphaPosSizeArr: Float32Array | null = null;
  private alphaColorRotArr: Float32Array | null = null;
  private alphaMiscArr: Float32Array | null = null;
  private addPosSizeArr: Float32Array | null = null;
  private addColorRotArr: Float32Array | null = null;
  private addMiscArr: Float32Array | null = null;

  // Flat SoA particle arrays
  private px: Float32Array | null = null;
  private py: Float32Array | null = null;
  private pz: Float32Array | null = null;
  private vx: Float32Array | null = null;
  private vy: Float32Array | null = null;
  private vz: Float32Array | null = null;
  private age: Float32Array | null = null;
  private maxLife: Float32Array | null = null;
  private startSize: Float32Array | null = null;
  private endSize: Float32Array | null = null;
  private gravity: Float32Array | null = null;
  private drag: Float32Array | null = null;
  private rgbaStartU32: Uint32Array | null = null;
  private rgbaEndU32: Uint32Array | null = null;
  private blendMode: Uint8Array | null = null; // 0 = alpha, 1 = additive
  private softness: Float32Array | null = null;
  private frameStart: Uint8Array | null = null;
  private frameCount: Uint8Array | null = null;
  private rotInit: Float32Array | null = null;
  private spin: Float32Array | null = null;

  private activeCount = 0;
  private overwriteCursor = 0;
  private lastAlphaCount = 0;
  private lastAddCount = 0;
  private activeSoftCount = 0;
  private instanceBuffersDirty = false;

  private uCameraNear: UniformNode<number> | null = null;
  private uCameraFar: UniformNode<number> | null = null;
  private uHasSoftDepth: UniformNode<number> | null = null;
  private softDepthNode: Node | null = null;
  private reactiveMaskEnabled: boolean;
  private softCameraRef: THREE.Camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
  private softCameraIsOrtho = false;

  private readonly stepScratch: VfxCpuStepScratch = {
    px: 0,
    py: 0,
    pz: 0,
    vx: 0,
    vy: 0,
    vz: 0,
    age: 0,
  };
  private readonly rgbaStartScratch: [number, number, number, number] = [0, 0, 0, 0];
  private readonly rgbaEndScratch: [number, number, number, number] = [0, 0, 0, 0];
  private readonly rotSpinScratch: [number, number] = [0, 0];

  constructor(options?: VfxParticlesCpuOptions) {
    this.maxParticles = Math.max(
      64,
      Math.min(16384, Math.floor(options?.maxParticles ?? VFX_CPU_DEFAULT_CAPACITY)),
    );
    this.externalAtlasTexture = options?.atlasTexture ?? null;
    this.externalDummyDepthTexture = options?.dummyDepthTexture ?? null;
    this.softDepthNode = options?.softDepthNode ?? null;
    this.reactiveMaskEnabled = options?.reactiveMaskEnabled ?? true;
    this.group.name = 'VfxParticlesCpuGroup';
  }

  public get initialized(): boolean {
    return this.isInitialized;
  }

  public get activeEstimate(): number {
    return this.activeCount;
  }

  public get wantsSoftDepth(): boolean {
    return this.activeSoftCount > 0;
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

  public get alphaMesh(): THREE.Mesh<THREE.InstancedBufferGeometry, SpriteNodeMaterial> | null {
    return this.alphaMeshNode;
  }

  public get additiveMesh(): THREE.Mesh<THREE.InstancedBufferGeometry, SpriteNodeMaterial> | null {
    return this.addMeshNode;
  }

  public getDebugGeometries(): VfxCpuDebugGeometries {
    return {
      alphaGeometry: this.alphaGeometry,
      additiveGeometry: this.addGeometry,
      alphaCount: this.lastAlphaCount,
      additiveCount: this.lastAddCount,
    };
  }

  public getParticleSnapshot(index: number): {
    px: number;
    py: number;
    pz: number;
    vx: number;
    vy: number;
    vz: number;
    age: number;
    maxLife: number;
  } | null {
    if (!this.isInitialized || index < 0 || index >= this.activeCount) return null;
    return {
      px: this.px![index]!,
      py: this.py![index]!,
      pz: this.pz![index]!,
      vx: this.vx![index]!,
      vy: this.vy![index]!,
      vz: this.vz![index]!,
      age: this.age![index]!,
      maxLife: this.maxLife![index]!,
    };
  }

  public getVramBytes(): number {
    if (!this.isInitialized) return 0;
    let total =
      (this.alphaPosSizeArr?.byteLength ?? 0) +
      (this.alphaColorRotArr?.byteLength ?? 0) +
      (this.alphaMiscArr?.byteLength ?? 0) +
      (this.addPosSizeArr?.byteLength ?? 0) +
      (this.addColorRotArr?.byteLength ?? 0) +
      (this.addMiscArr?.byteLength ?? 0);

    if (this.ownedAtlasTexture) total += 512 * 512 * 4;
    if (this.ownedDummyDepthTexture) total += 4;
    if (this.baseGeometry) total += 8 * 8 * 4 + 18 * 2;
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

    // 1. Pre-allocated SoA arrays
    this.px = new Float32Array(cap);
    this.py = new Float32Array(cap);
    this.pz = new Float32Array(cap);
    this.vx = new Float32Array(cap);
    this.vy = new Float32Array(cap);
    this.vz = new Float32Array(cap);
    this.age = new Float32Array(cap);
    this.maxLife = new Float32Array(cap);
    this.startSize = new Float32Array(cap);
    this.endSize = new Float32Array(cap);
    this.gravity = new Float32Array(cap);
    this.drag = new Float32Array(cap);
    this.rgbaStartU32 = new Uint32Array(cap);
    this.rgbaEndU32 = new Uint32Array(cap);
    this.blendMode = new Uint8Array(cap);
    this.softness = new Float32Array(cap);
    this.frameStart = new Uint8Array(cap);
    this.frameCount = new Uint8Array(cap);
    this.rotInit = new Float32Array(cap);
    this.spin = new Float32Array(cap);

    // 2. Textures & base Persson octagon
    const atlasTex = this.externalAtlasTexture ?? (this.ownedAtlasTexture = createVfxFlipbookAtlasTexture());
    const dummyTex = this.externalDummyDepthTexture ?? (this.ownedDummyDepthTexture = createDummyDepthTexture());
    this.atlasTexNode = texture(atlasTex);
    this.dummyDepthTexNode = texture(dummyTex);

    this.uCameraNear = uniform(0.1, 'float') as unknown as UniformNode<number>;
    this.uCameraFar = uniform(1000.0, 'float') as unknown as UniformNode<number>;
    this.uHasSoftDepth = uniform(this.softDepthNode !== null ? 1.0 : 0.0, 'float') as unknown as UniformNode<number>;

    this.baseGeometry = createBillboardCutoutGeometry();

    const makeBucket = (label: string) => {
      const posSizeArr = new Float32Array(cap * 4);
      const colorRotArr = new Float32Array(cap * 4);
      const miscArr = new Float32Array(cap * 4);

      const posSizeAttr = new THREE.InstancedBufferAttribute(posSizeArr, 4);
      posSizeAttr.setUsage(THREE.DynamicDrawUsage);
      const colorRotAttr = new THREE.InstancedBufferAttribute(colorRotArr, 4);
      colorRotAttr.setUsage(THREE.DynamicDrawUsage);
      const miscAttr = new THREE.InstancedBufferAttribute(miscArr, 4);
      miscAttr.setUsage(THREE.DynamicDrawUsage);

      const geom = new THREE.InstancedBufferGeometry();
      geom.name = label;
      geom.index = this.baseGeometry!.index;
      for (const [attrName, attr] of Object.entries(this.baseGeometry!.attributes)) {
        if (attr) geom.setAttribute(attrName, attr);
      }
      geom.setAttribute('aPosSize', posSizeAttr);
      geom.setAttribute('aColorRot', colorRotAttr);
      geom.setAttribute('aMisc', miscAttr);
      geom.instanceCount = 0;

      return {
        geom,
        posSizeArr,
        colorRotArr,
        miscArr,
        posSizeAttr,
        colorRotAttr,
        miscAttr,
      };
    };

    const alphaBucket = makeBucket('VfxCpuAlphaOctagonGeom');
    this.alphaGeometry = alphaBucket.geom;
    this.alphaPosSizeArr = alphaBucket.posSizeArr;
    this.alphaColorRotArr = alphaBucket.colorRotArr;
    this.alphaMiscArr = alphaBucket.miscArr;
    this.alphaPosSizeAttr = alphaBucket.posSizeAttr;
    this.alphaColorRotAttr = alphaBucket.colorRotAttr;
    this.alphaMiscAttr = alphaBucket.miscAttr;

    const addBucket = makeBucket('VfxCpuAddOctagonGeom');
    this.addGeometry = addBucket.geom;
    this.addPosSizeArr = addBucket.posSizeArr;
    this.addColorRotArr = addBucket.colorRotArr;
    this.addMiscArr = addBucket.miscArr;
    this.addPosSizeAttr = addBucket.posSizeAttr;
    this.addColorRotAttr = addBucket.colorRotAttr;
    this.addMiscAttr = addBucket.miscAttr;

    this.alphaMaterial = this.createBucketMaterial('VfxCpuAlphaSpriteMat', THREE.NormalBlending);
    this.addMaterial = this.createBucketMaterial('VfxCpuAdditiveSpriteMat', THREE.AdditiveBlending);

    this.alphaMeshNode = new THREE.Mesh(this.alphaGeometry, this.alphaMaterial);
    this.alphaMeshNode.name = 'VfxCpuAlphaParticles';
    this.alphaMeshNode.frustumCulled = false;
    this.alphaMeshNode.matrixAutoUpdate = false;
    this.alphaMeshNode.visible = false;
    this.alphaMeshNode.renderOrder = 10;

    this.addMeshNode = new THREE.Mesh(this.addGeometry, this.addMaterial);
    this.addMeshNode.name = 'VfxCpuAdditiveParticles';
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

  private createBucketMaterial(name: string, blending: THREE.Blending): SpriteNodeMaterial {
    const mat = new SpriteNodeMaterial({
      name,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending,
      side: THREE.DoubleSide,
      alphaTest: 0.002,
    });

    const aPosSize = attribute('aPosSize', 'vec4');
    const aColorRot = attribute('aColorRot', 'vec4');
    const aMisc = attribute('aMisc', 'vec4');

    mat.positionNode = aPosSize.xyz as unknown as Node;
    mat.scaleNode = vec2(aPosSize.w, aPosSize.w) as unknown as Node;
    mat.rotationNode = aMisc.x as unknown as Node;

    const vColor = varying(aColorRot, 'vVfxCpuColor') as unknown as Node<'vec4'>;
    const vMisc = varying(aMisc, 'vVfxCpuMisc') as unknown as Node<'vec4'>;

    const atlasUv = flipbookUvNode(VFX_ATLAS_GRID_COLS, VFX_ATLAS_GRID_ROWS, vMisc.y, uv());
    const atlasSample = this.atlasTexNode!.sample(atlasUv);

    const linearColor = sRGBTransferEOTF(vColor.rgb) as unknown as Node<'vec3'>;
    mat.colorNode = linearColor.mul(atlasSample.rgb) as unknown as Node<'vec3'>;
    mat.userData.vfxBaseAlpha = atlasSample.a.mul(vColor.a);
    mat.userData.vfxSoftness = vMisc.z;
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
    const before = this.activeCount;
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
    return Math.max(0, this.activeCount - before);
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

    let slot: number;
    if (this.activeCount < this.maxParticles) {
      slot = this.activeCount;
      this.activeCount += 1;
    } else {
      slot = this.overwriteCursor;
      this.overwriteCursor = (this.overwriteCursor + 1) % this.maxParticles;
      if (this.softness![slot]! > 0) {
        this.activeSoftCount = Math.max(0, this.activeSoftCount - 1);
      }
    }

    this.px![slot] = px;
    this.py![slot] = py;
    this.pz![slot] = pz;
    this.vx![slot] = vx;
    this.vy![slot] = vy;
    this.vz![slot] = vz;
    this.age![slot] = initAge;
    this.maxLife![slot] = maxLife;
    this.startSize![slot] = startSize;
    this.endSize![slot] = endSize;
    this.gravity![slot] = gravity;
    this.drag![slot] = drag;
    this.rgbaStartU32![slot] = rgbaStartU32 >>> 0;
    this.rgbaEndU32![slot] = rgbaEndU32 >>> 0;

    const blend = (packedBlendSoftFlipU32 & 1) as 0 | 1;
    const soft = unpackVfxSoftness(packedBlendSoftFlipU32);
    const fs = (packedBlendSoftFlipU32 >>> 16) & 0xff;
    const fc = Math.max(1, (packedBlendSoftFlipU32 >>> 24) & 0xff);
    unpackVfxRotSpin(packedRotSpinU32, this.rotSpinScratch);

    this.blendMode![slot] = blend;
    this.softness![slot] = soft;
    this.frameStart![slot] = fs;
    this.frameCount![slot] = fc;
    this.rotInit![slot] = this.rotSpinScratch[0];
    this.spin![slot] = this.rotSpinScratch[1];

    if (soft > 0) {
      this.activeSoftCount += 1;
    }
    this.instanceBuffersDirty = true;
  }

  private swapWithLast(i: number, last: number): void {
    if (i === last) return;
    this.px![i] = this.px![last]!;
    this.py![i] = this.py![last]!;
    this.pz![i] = this.pz![last]!;
    this.vx![i] = this.vx![last]!;
    this.vy![i] = this.vy![last]!;
    this.vz![i] = this.vz![last]!;
    this.age![i] = this.age![last]!;
    this.maxLife![i] = this.maxLife![last]!;
    this.startSize![i] = this.startSize![last]!;
    this.endSize![i] = this.endSize![last]!;
    this.gravity![i] = this.gravity![last]!;
    this.drag![i] = this.drag![last]!;
    this.rgbaStartU32![i] = this.rgbaStartU32![last]!;
    this.rgbaEndU32![i] = this.rgbaEndU32![last]!;
    this.blendMode![i] = this.blendMode![last]!;
    this.softness![i] = this.softness![last]!;
    this.frameStart![i] = this.frameStart![last]!;
    this.frameCount![i] = this.frameCount![last]!;
    this.rotInit![i] = this.rotInit![last]!;
    this.spin![i] = this.spin![last]!;
  }

  private syncInstanceBuffers(): void {
    let alphaCount = 0;
    let addCount = 0;
    let softCount = 0;

    const aPos = this.alphaPosSizeArr!;
    const aCol = this.alphaColorRotArr!;
    const aMsc = this.alphaMiscArr!;
    const bPos = this.addPosSizeArr!;
    const bCol = this.addColorRotArr!;
    const bMsc = this.addMiscArr!;

    for (let i = 0; i < this.activeCount; i++) {
      const mLife = this.maxLife![i]!;
      const curAge = this.age![i]!;
      const t = mLife > 1e-5 ? Math.max(0, Math.min(1, curAge / mLife)) : 1;

      const s0 = this.startSize![i]!;
      const s1 = this.endSize![i]!;
      const size = s0 + (s1 - s0) * t;

      unpackVfxRgba8(this.rgbaStartU32![i]!, this.rgbaStartScratch);
      unpackVfxRgba8(this.rgbaEndU32![i]!, this.rgbaEndScratch);

      const r = this.rgbaStartScratch[0] + (this.rgbaEndScratch[0] - this.rgbaStartScratch[0]) * t;
      const g = this.rgbaStartScratch[1] + (this.rgbaEndScratch[1] - this.rgbaStartScratch[1]) * t;
      const b = this.rgbaStartScratch[2] + (this.rgbaEndScratch[2] - this.rgbaStartScratch[2]) * t;
      const a = this.rgbaStartScratch[3] + (this.rgbaEndScratch[3] - this.rgbaStartScratch[3]) * t;

      const rot = this.rotInit![i]! + this.spin![i]! * curAge;
      const fc = Math.max(1, this.frameCount![i]!);
      const localFrame = Math.min(fc - 1, Math.floor(t * fc));
      const frame = this.frameStart![i]! + localFrame;
      const soft = this.softness![i]!;
      if (soft > 0) softCount += 1;

      if (this.blendMode![i]! === 1) {
        const k = addCount * 4;
        bPos[k] = this.px![i]!;
        bPos[k + 1] = this.py![i]!;
        bPos[k + 2] = this.pz![i]!;
        bPos[k + 3] = size;

        bCol[k] = r;
        bCol[k + 1] = g;
        bCol[k + 2] = b;
        bCol[k + 3] = a;

        bMsc[k] = rot;
        bMsc[k + 1] = frame;
        bMsc[k + 2] = soft;
        bMsc[k + 3] = 0;
        addCount += 1;
      } else {
        const k = alphaCount * 4;
        aPos[k] = this.px![i]!;
        aPos[k + 1] = this.py![i]!;
        aPos[k + 2] = this.pz![i]!;
        aPos[k + 3] = size;

        aCol[k] = r;
        aCol[k + 1] = g;
        aCol[k + 2] = b;
        aCol[k + 3] = a;

        aMsc[k] = rot;
        aMsc[k + 1] = frame;
        aMsc[k + 2] = soft;
        aMsc[k + 3] = 0;
        alphaCount += 1;
      }
    }

    this.activeSoftCount = softCount;
    this.lastAlphaCount = alphaCount;
    this.lastAddCount = addCount;

    if (this.alphaGeometry && this.alphaPosSizeAttr && this.alphaColorRotAttr && this.alphaMiscAttr) {
      this.alphaGeometry.instanceCount = alphaCount;
      this.alphaPosSizeAttr.clearUpdateRanges();
      this.alphaColorRotAttr.clearUpdateRanges();
      this.alphaMiscAttr.clearUpdateRanges();
      if (alphaCount > 0) {
        const range = alphaCount * 4;
        this.alphaPosSizeAttr.addUpdateRange(0, range);
        this.alphaColorRotAttr.addUpdateRange(0, range);
        this.alphaMiscAttr.addUpdateRange(0, range);
        this.alphaPosSizeAttr.needsUpdate = true;
        this.alphaColorRotAttr.needsUpdate = true;
        this.alphaMiscAttr.needsUpdate = true;
      }
    }

    if (this.addGeometry && this.addPosSizeAttr && this.addColorRotAttr && this.addMiscAttr) {
      this.addGeometry.instanceCount = addCount;
      this.addPosSizeAttr.clearUpdateRanges();
      this.addColorRotAttr.clearUpdateRanges();
      this.addMiscAttr.clearUpdateRanges();
      if (addCount > 0) {
        const range = addCount * 4;
        this.addPosSizeAttr.addUpdateRange(0, range);
        this.addColorRotAttr.addUpdateRange(0, range);
        this.addMiscAttr.addUpdateRange(0, range);
        this.addPosSizeAttr.needsUpdate = true;
        this.addColorRotAttr.needsUpdate = true;
        this.addMiscAttr.needsUpdate = true;
      }
    }

    if (this.alphaMeshNode) this.alphaMeshNode.visible = alphaCount > 0;
    if (this.addMeshNode) this.addMeshNode.visible = addCount > 0;
    this.instanceBuffersDirty = false;
  }

  public update(dtSeconds: number, camera: THREE.Camera): void {
    if (!this.isInitialized || this.disposed) return;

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

    if (dt <= 0) {
      if (this.instanceBuffersDirty) {
        this.syncInstanceBuffers();
      }
      return;
    }

    if (this.activeCount === 0 && !this.instanceBuffersDirty) {
      if (this.alphaMeshNode) this.alphaMeshNode.visible = false;
      if (this.addMeshNode) this.addMeshNode.visible = false;
      return;
    }

    const scratch = this.stepScratch;
    let i = 0;
    while (i < this.activeCount) {
      scratch.px = this.px![i]!;
      scratch.py = this.py![i]!;
      scratch.pz = this.pz![i]!;
      scratch.vx = this.vx![i]!;
      scratch.vy = this.vy![i]!;
      scratch.vz = this.vz![i]!;
      scratch.age = this.age![i]!;

      stepParticleCpuMath(scratch, this.gravity![i]!, this.drag![i]!, dt);

      const mLife = this.maxLife![i]!;
      if (mLife <= 0 || scratch.age >= mLife) {
        const last = this.activeCount - 1;
        this.swapWithLast(i, last);
        this.activeCount = last;
        continue;
      }

      this.px![i] = scratch.px;
      this.py![i] = scratch.py;
      this.pz![i] = scratch.pz;
      this.vx![i] = scratch.vx;
      this.vy![i] = scratch.vy;
      this.vz![i] = scratch.vz;
      this.age![i] = scratch.age;
      i += 1;
    }

    this.syncInstanceBuffers();
  }

  public clear(): void {
    this.activeCount = 0;
    this.overwriteCursor = 0;
    this.lastAlphaCount = 0;
    this.lastAddCount = 0;
    this.activeSoftCount = 0;
    this.instanceBuffersDirty = false;
    if (!this.isInitialized) return;
    if (this.alphaGeometry) this.alphaGeometry.instanceCount = 0;
    if (this.addGeometry) this.addGeometry.instanceCount = 0;
    if (this.alphaMeshNode) this.alphaMeshNode.visible = false;
    if (this.addMeshNode) this.addMeshNode.visible = false;
  }

  public dispose(): void {
    this.clear();
    this.detach();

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
    this.atlasTexNode = null;
    this.dummyDepthTexNode = null;

    this.alphaPosSizeAttr = null;
    this.alphaColorRotAttr = null;
    this.alphaMiscAttr = null;
    this.addPosSizeAttr = null;
    this.addColorRotAttr = null;
    this.addMiscAttr = null;

    this.alphaPosSizeArr = null;
    this.alphaColorRotArr = null;
    this.alphaMiscArr = null;
    this.addPosSizeArr = null;
    this.addColorRotArr = null;
    this.addMiscArr = null;

    this.px = null;
    this.py = null;
    this.pz = null;
    this.vx = null;
    this.vy = null;
    this.vz = null;
    this.age = null;
    this.maxLife = null;
    this.startSize = null;
    this.endSize = null;
    this.gravity = null;
    this.drag = null;
    this.rgbaStartU32 = null;
    this.rgbaEndU32 = null;
    this.blendMode = null;
    this.softness = null;
    this.frameStart = null;
    this.frameCount = null;
    this.rotInit = null;
    this.spin = null;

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
