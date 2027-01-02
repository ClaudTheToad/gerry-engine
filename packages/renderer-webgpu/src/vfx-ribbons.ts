import * as THREE from 'three';
import {
  MeshBasicNodeMaterial,
  type Node,
  type TextureNode,
  type UniformNode,
} from 'three/webgpu';
import {
  attribute,
  sRGBTransferEOTF,
  texture,
  uniform,
  varying,
} from 'three/tsl';
import {
  createDummyDepthTexture,
  createSoftDepthOpacityNode,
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
  packVfxRgba8,
  unpackVfxRgba8,
  VFX_PRESET_TABLE,
  type VfxBlendMode,
  type VfxPresetName,
  type VfxTrailOptions,
} from './vfx-types.js';

export const VFX_RIBBON_DEFAULT_MAX_TRAILS = 64 as const;
export const VFX_RIBBON_DEFAULT_MAX_POINTS = 32 as const;

export interface VfxRibbonsOptions {
  readonly maxTrails?: number;
  readonly maxTrailPoints?: number;
  readonly dummyDepthTexture?: THREE.DataTexture | null;
  readonly softDepthNode?: Node | null;
  /** Emits `clamp(alpha * 0.85, 0.0, 1.0)` into the `'reactive'` MRT attachment when active (default `true`). */
  readonly reactiveMaskEnabled?: boolean;
}

interface RibbonTrailSlot {
  active: boolean;
  id: number;
  detached: boolean;
  blend: VfxBlendMode;
  rgbaStart: number;
  rgbaEnd: number;
  widthStart: number;
  widthEnd: number;
  lifetime: number;
  minVertexDistSq: number;
  softness: number;
  maxPoints: number;
  head: number;
  tail: number;
  count: number;
}

interface RibbonBucketGpu {
  readonly geometry: THREE.BufferGeometry;
  readonly material: MeshBasicNodeMaterial;
  readonly mesh: THREE.Mesh<THREE.BufferGeometry, MeshBasicNodeMaterial>;
  readonly positions: Float32Array;
  readonly uvs: Float32Array;
  readonly colors: Float32Array;
  readonly softnesses: Float32Array;
  readonly posAttr: THREE.BufferAttribute;
  readonly uvAttr: THREE.BufferAttribute;
  readonly colorAttr: THREE.BufferAttribute;
  readonly softAttr: THREE.BufferAttribute;
  readonly indexArray: Uint16Array | Uint32Array;
  readonly indexCountMax: number;
}

const _camPosScratch = new THREE.Vector3();
const _sideScratch: [number, number, number] = [0, 0, 0];
const _colStartScratch: [number, number, number, number] = [0, 0, 0, 0];
const _colEndScratch: [number, number, number, number] = [0, 0, 0, 0];

function safeFinite(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/**
 * Pure camera-facing orthonormal side vector `S = normalize(cross(T, V))` with a degenerate-parallel
 * fallback (`cross(T, worldUp)` or `cross(T, worldRight)`) when view direction aligns with tangent.
 * Exported for deterministic tangent/width unit testing.
 */
export function computeRibbonSideVector(
  tx: number,
  ty: number,
  tz: number,
  vx: number,
  vy: number,
  vz: number,
  out: [number, number, number] = [0, 0, 0],
): [number, number, number] {
  const tLen = Math.hypot(tx, ty, tz);
  if (tLen < 1e-8) {
    out[0] = 1;
    out[1] = 0;
    out[2] = 0;
    return out;
  }
  const ntx = tx / tLen;
  const nty = ty / tLen;
  const ntz = tz / tLen;

  const vLen = Math.hypot(vx, vy, vz);
  let nvx = 0;
  let nvy = 1;
  let nvz = 0;
  if (vLen >= 1e-8) {
    nvx = vx / vLen;
    nvy = vy / vLen;
    nvz = vz / vLen;
  }

  let sx = nty * nvz - ntz * nvy;
  let sy = ntz * nvx - ntx * nvz;
  let sz = ntx * nvy - nty * nvx;
  let sLenSq = sx * sx + sy * sy + sz * sz;

  if (sLenSq < 1e-8) {
    // Tangent aligns with view vector: cross against worldUp (0,1,0) or worldRight (1,0,0)
    if (Math.abs(nty) < 0.99) {
      sx = -ntz;
      sy = 0;
      sz = ntx;
    } else {
      sx = 0;
      sy = ntz;
      sz = -nty;
    }
    sLenSq = sx * sx + sy * sy + sz * sz;
  }

  const invS = 1 / Math.sqrt(Math.max(1e-12, sLenSq));
  out[0] = sx * invS;
  out[1] = sy * invS;
  out[2] = sz * invS;
  return out;
}

/**
 * Dynamic Camera-Aligned Polyline Ribbons & Trails (`E4`):
 * - Pool of up to `64` concurrent trails (`maxTrails`), `32` control points each (`maxTrailPoints`).
 * - `0` per-frame heap allocations (pre-allocated flat ring buffers + vertex/index TypedArrays).
 * - Renders `<= 2` draw calls (`alpha` + `additive` `MeshBasicNodeMaterial`) identically on WebGPU & WebGL 2.
 * - Supports `[widthStart -> widthEnd]` taper, age expiration, `minVertexDistance`, and optional soft depth fade.
 */
export class VfxRibbons {
  public readonly maxTrails: number;
  public readonly maxTrailPoints: number;
  public readonly group = new THREE.Group();

  private readonly externalDummyDepthTexture: THREE.DataTexture | null;

  private attachedScene: THREE.Scene | null = null;
  private isInitialized = false;
  private disposed = false;

  private ownedDummyDepthTexture: THREE.DataTexture | null = null;
  private dummyDepthTexNode: TextureNode | null = null;
  private uCameraNear: UniformNode<number> | null = null;
  private uCameraFar: UniformNode<number> | null = null;
  private uHasSoftDepth: UniformNode<number> | null = null;
  private softDepthNode: Node | null = null;
  private reactiveMaskEnabled: boolean;
  private softCameraRef: THREE.Camera = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
  private softCameraIsOrtho = false;

  private slots: RibbonTrailSlot[] = [];
  private readonly idToSlot = new Map<number, number>();
  private pointX: Float32Array | null = null;
  private pointY: Float32Array | null = null;
  private pointZ: Float32Array | null = null;
  private pointAge: Float32Array | null = null;

  private alphaBucket: RibbonBucketGpu | null = null;
  private addBucket: RibbonBucketGpu | null = null;

  private activeTrailCount = 0;
  private activeSoftCount = 0;
  private lastAlphaVertexCount = 0;
  private lastAddVertexCount = 0;

  constructor(options?: VfxRibbonsOptions) {
    this.maxTrails = Math.max(
      1,
      Math.min(256, Math.floor(options?.maxTrails ?? VFX_RIBBON_DEFAULT_MAX_TRAILS)),
    );
    this.maxTrailPoints = Math.max(
      2,
      Math.min(128, Math.floor(options?.maxTrailPoints ?? VFX_RIBBON_DEFAULT_MAX_POINTS)),
    );
    this.externalDummyDepthTexture = options?.dummyDepthTexture ?? null;
    this.softDepthNode = options?.softDepthNode ?? null;
    this.reactiveMaskEnabled = options?.reactiveMaskEnabled ?? true;
    this.group.name = 'VfxRibbonsGroup';
  }

  public get initialized(): boolean {
    return this.isInitialized;
  }

  public get activeTrails(): number {
    return this.activeTrailCount;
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
        (this.alphaBucket?.material.userData.reactiveNode as Node<'float'> | undefined) ?? null,
      additive:
        (this.addBucket?.material.userData.reactiveNode as Node<'float'> | undefined) ?? null,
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
    for (const bucket of [this.alphaBucket, this.addBucket]) {
      if (!bucket || !bucket.material.opacityNode) continue;
      applyVfxReactiveMaskToMaterial(
        bucket.material,
        bucket.material.opacityNode as Node<'float'>,
        next,
      );
      bucket.material.needsUpdate = true;
    }
  }

  public get alphaMesh(): THREE.Mesh<THREE.BufferGeometry, MeshBasicNodeMaterial> | null {
    return this.alphaBucket?.mesh ?? null;
  }

  public get additiveMesh(): THREE.Mesh<THREE.BufferGeometry, MeshBasicNodeMaterial> | null {
    return this.addBucket?.mesh ?? null;
  }

  public getTrailInfo(id: number): {
    readonly active: boolean;
    readonly detached: boolean;
    readonly pointCount: number;
  } | null {
    const slotIdx = this.idToSlot.get(id);
    if (slotIdx === undefined) return null;
    const slot = this.slots[slotIdx];
    if (!slot || !slot.active) return null;
    return {
      active: slot.active,
      detached: slot.detached,
      pointCount: slot.count,
    };
  }

  public getLastVertexCounts(): { alpha: number; additive: number } {
    return {
      alpha: this.lastAlphaVertexCount,
      additive: this.lastAddVertexCount,
    };
  }

  public getVramBytes(): number {
    if (!this.isInitialized) return 0;
    const bucketBytes = (b: RibbonBucketGpu | null): number =>
      b
        ? b.positions.byteLength +
          b.uvs.byteLength +
          b.colors.byteLength +
          b.softnesses.byteLength +
          b.indexArray.byteLength
        : 0;
    return (
      bucketBytes(this.alphaBucket) +
      bucketBytes(this.addBucket) +
      (this.ownedDummyDepthTexture ? 4 : 0)
    );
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

    const totalPts = this.maxTrails * this.maxTrailPoints;
    this.pointX = new Float32Array(totalPts);
    this.pointY = new Float32Array(totalPts);
    this.pointZ = new Float32Array(totalPts);
    this.pointAge = new Float32Array(totalPts);

    this.slots = new Array<RibbonTrailSlot>(this.maxTrails);
    for (let i = 0; i < this.maxTrails; i++) {
      this.slots[i] = {
        active: false,
        id: -1,
        detached: false,
        blend: 'additive',
        rgbaStart: 0xffffffff,
        rgbaEnd: 0x00ffffff,
        widthStart: 0.2,
        widthEnd: 0.02,
        lifetime: 0.45,
        minVertexDistSq: 0.08 * 0.08,
        softness: 0,
        maxPoints: this.maxTrailPoints,
        head: 0,
        tail: 0,
        count: 0,
      };
    }

    const dummyTex =
      this.externalDummyDepthTexture ?? (this.ownedDummyDepthTexture = createDummyDepthTexture());
    this.dummyDepthTexNode = texture(dummyTex);

    this.uCameraNear = uniform(0.1, 'float') as unknown as UniformNode<number>;
    this.uCameraFar = uniform(1000.0, 'float') as unknown as UniformNode<number>;
    this.uHasSoftDepth = uniform(
      this.softDepthNode !== null ? 1.0 : 0.0,
      'float',
    ) as unknown as UniformNode<number>;

    this.alphaBucket = this.createBucket('VfxRibbonAlpha', THREE.NormalBlending, 12);
    this.addBucket = this.createBucket('VfxRibbonAdditive', THREE.AdditiveBlending, 13);

    this.group.add(this.alphaBucket.mesh, this.addBucket.mesh);
    if (this.attachedScene && this.group.parent !== this.attachedScene) {
      this.attachedScene.add(this.group);
    }
    this.isInitialized = true;
  }

  private createBucket(
    name: string,
    blending: THREE.Blending,
    renderOrder: number,
  ): RibbonBucketGpu {
    const maxVerts = this.maxTrails * this.maxTrailPoints * 2;
    const maxQuads = this.maxTrails * (this.maxTrailPoints - 1);
    const indexCountMax = maxQuads * 6;

    const positions = new Float32Array(maxVerts * 3);
    const uvs = new Float32Array(maxVerts * 2);
    const colors = new Float32Array(maxVerts * 4);
    const softnesses = new Float32Array(maxVerts);

    const posAttr = new THREE.BufferAttribute(positions, 3);
    posAttr.setUsage(THREE.DynamicDrawUsage);
    const uvAttr = new THREE.BufferAttribute(uvs, 2);
    uvAttr.setUsage(THREE.DynamicDrawUsage);
    const colorAttr = new THREE.BufferAttribute(colors, 4);
    colorAttr.setUsage(THREE.DynamicDrawUsage);
    const softAttr = new THREE.BufferAttribute(softnesses, 1);
    softAttr.setUsage(THREE.DynamicDrawUsage);

    const indexArray =
      maxVerts <= 65535 ? new Uint16Array(indexCountMax) : new Uint32Array(indexCountMax);

    const geometry = new THREE.BufferGeometry();
    geometry.name = `${name}Geometry`;
    geometry.setAttribute('position', posAttr);
    geometry.setAttribute('uv', uvAttr);
    geometry.setAttribute('color', colorAttr);
    geometry.setAttribute('aSoftness', softAttr);
    geometry.setIndex(new THREE.BufferAttribute(indexArray, 1));
    geometry.setDrawRange(0, 0);

    const material = new MeshBasicNodeMaterial({
      name: `${name}Material`,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending,
      side: THREE.DoubleSide,
      alphaTest: 0.002,
    });

    const aColor = attribute('color', 'vec4');
    const aSoft = attribute('aSoftness', 'float');
    const vColor = varying(aColor, 'vVfxRibbonColor') as unknown as Node<'vec4'>;
    const vSoft = varying(aSoft, 'vVfxRibbonSoft') as unknown as Node<'float'>;

    material.colorNode = sRGBTransferEOTF(vColor.rgb) as unknown as Node<'vec3'>;
    material.userData.vfxBaseAlpha = vColor.a;
    material.userData.vfxSoftness = vSoft;
    material.opacityNode = this.buildSoftDepthOpacityNode(vColor.a, vSoft) as unknown as Node;
    applyVfxReactiveMaskToMaterial(
      material,
      material.opacityNode as Node<'float'>,
      this.reactiveMaskEnabled,
    );

    const mesh = new THREE.Mesh(geometry, material);
    mesh.name = `${name}Mesh`;
    mesh.frustumCulled = false;
    mesh.matrixAutoUpdate = false;
    mesh.visible = false;
    mesh.renderOrder = renderOrder;

    return {
      geometry,
      material,
      mesh,
      positions,
      uvs,
      colors,
      softnesses,
      posAttr,
      uvAttr,
      colorAttr,
      softAttr,
      indexArray,
      indexCountMax,
    };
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
    for (const bucket of [this.alphaBucket, this.addBucket]) {
      if (!bucket) continue;
      const baseAlpha = bucket.material.userData.vfxBaseAlpha as Node<'float'> | undefined;
      const softness = bucket.material.userData.vfxSoftness as Node<'float'> | undefined;
      if (!baseAlpha || !softness) continue;
      bucket.material.opacityNode = this.buildSoftDepthOpacityNode(
        baseAlpha,
        softness,
      ) as unknown as Node;
      applyVfxReactiveMaskToMaterial(
        bucket.material,
        bucket.material.opacityNode as Node<'float'>,
        this.reactiveMaskEnabled,
      );
      bucket.material.needsUpdate = true;
    }
  }

  /**
   * Allocates (or replaces) a trail slot with explicit handle `id`.
   * Returns `id` on success, or `-1` if the `maxTrails` pool is saturated.
   */
  public spawnTrailWithId(id: number, opts?: VfxTrailOptions): number {
    if (this.disposed) return -1;
    this.ensureInitialized(this.attachedScene);

    let slotIdx = this.idToSlot.get(id);
    if (slotIdx === undefined) {
      for (let i = 0; i < this.maxTrails; i++) {
        if (!this.slots[i]!.active) {
          slotIdx = i;
          break;
        }
      }
      if (slotIdx === undefined) {
        return -1;
      }
      this.idToSlot.set(id, slotIdx);
      this.activeTrailCount += 1;
    }

    const slot = this.slots[slotIdx]!;
    const presetName: VfxPresetName | undefined =
      opts?.preset && opts.preset in VFX_PRESET_TABLE ? opts.preset : undefined;
    const def = presetName ? VFX_PRESET_TABLE[presetName] : null;

    const blend: VfxBlendMode =
      opts?.blend === 'alpha' || opts?.blend === 'additive'
        ? opts.blend
        : def?.blend ?? 'additive';
    const alphaStart = Math.max(0, Math.min(1, safeFinite(opts?.alphaStart, def?.alphaStart ?? 0.9)));
    const alphaEnd = Math.max(0, Math.min(1, safeFinite(opts?.alphaEnd, def?.alphaEnd ?? 0.0)));
    const rgbaStart = packVfxRgba8(opts?.colorStart ?? def?.colorStart ?? 0xffffff, alphaStart);
    const rgbaEnd = packVfxRgba8(opts?.colorEnd ?? def?.colorEnd ?? 0x60a0ff, alphaEnd);
    const widthStart = Math.max(0.001, safeFinite(opts?.widthStart, 0.22));
    const widthEnd = Math.max(0, safeFinite(opts?.widthEnd, 0.02));
    const lifetime = Math.max(0.02, safeFinite(opts?.lifetime, 0.45));
    const minDist = Math.max(1e-4, safeFinite(opts?.minVertexDistance, 0.08));
    const softness = Math.max(0, safeFinite(opts?.softness, 0));
    const maxPts = Math.max(
      2,
      Math.min(this.maxTrailPoints, Math.floor(safeFinite(opts?.maxPoints, this.maxTrailPoints))),
    );

    if (slot.active && slot.softness > 0) {
      this.activeSoftCount = Math.max(0, this.activeSoftCount - 1);
    }

    slot.active = true;
    slot.id = id;
    slot.detached = false;
    slot.blend = blend;
    slot.rgbaStart = rgbaStart;
    slot.rgbaEnd = rgbaEnd;
    slot.widthStart = widthStart;
    slot.widthEnd = widthEnd;
    slot.lifetime = lifetime;
    slot.minVertexDistSq = minDist * minDist;
    slot.softness = softness;
    slot.maxPoints = maxPts;
    slot.head = 0;
    slot.tail = 0;
    slot.count = 0;

    if (softness > 0) {
      this.activeSoftCount += 1;
    }

    return id;
  }

  public pushTrailPoint(id: number, x: number, y: number, z: number): boolean {
    if (!this.isInitialized || this.disposed) return false;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;

    const slotIdx = this.idToSlot.get(id);
    if (slotIdx === undefined) return false;
    const slot = this.slots[slotIdx]!;
    if (!slot.active || slot.detached) return false;

    const base = slotIdx * this.maxTrailPoints;
    const px = this.pointX!;
    const py = this.pointY!;
    const pz = this.pointZ!;
    const pAge = this.pointAge!;

    if (slot.count === 0) {
      slot.head = 0;
      slot.tail = 0;
      slot.count = 1;
      px[base] = x;
      py[base] = y;
      pz[base] = z;
      pAge[base] = 0;
      return true;
    }

    const prevIdx = base + slot.head;
    const dx = x - px[prevIdx]!;
    const dy = y - py[prevIdx]!;
    const dz = z - pz[prevIdx]!;
    if (dx * dx + dy * dy + dz * dz < slot.minVertexDistSq) {
      return false;
    }

    const nextHead = (slot.head + 1) % slot.maxPoints;
    if (slot.count < slot.maxPoints) {
      slot.count += 1;
    } else {
      slot.tail = (slot.tail + 1) % slot.maxPoints;
    }
    slot.head = nextHead;

    const dst = base + nextHead;
    px[dst] = x;
    py[dst] = y;
    pz[dst] = z;
    pAge[dst] = 0;
    return true;
  }

  public detachTrail(id: number): boolean {
    if (!this.isInitialized || this.disposed) return false;
    const slotIdx = this.idToSlot.get(id);
    if (slotIdx === undefined) return false;
    const slot = this.slots[slotIdx]!;
    if (!slot.active) return false;
    slot.detached = true;
    if (slot.count === 0) {
      this.freeSlot(slotIdx);
    }
    return true;
  }

  private freeSlot(slotIdx: number): void {
    const slot = this.slots[slotIdx]!;
    if (!slot.active) return;
    if (slot.softness > 0) {
      this.activeSoftCount = Math.max(0, this.activeSoftCount - 1);
    }
    this.idToSlot.delete(slot.id);
    slot.active = false;
    slot.id = -1;
    slot.count = 0;
    slot.detached = false;
    this.activeTrailCount = Math.max(0, this.activeTrailCount - 1);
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

    const pAge = this.pointAge!;
    if (dt > 0 && this.activeTrailCount > 0) {
      for (let s = 0; s < this.maxTrails; s++) {
        const slot = this.slots[s]!;
        if (!slot.active) continue;
        const base = s * this.maxTrailPoints;

        for (let k = 0; k < slot.count; k++) {
          const ringIdx = (slot.tail + k) % slot.maxPoints;
          pAge[base + ringIdx] = pAge[base + ringIdx]! + dt;
        }

        while (slot.count > 0) {
          const tailIdx = base + slot.tail;
          if (pAge[tailIdx]! >= slot.lifetime) {
            slot.tail = (slot.tail + 1) % slot.maxPoints;
            slot.count -= 1;
          } else {
            break;
          }
        }

        if (slot.detached && slot.count === 0) {
          this.freeSlot(s);
        }
      }
    }

    camera.getWorldPosition(_camPosScratch);
    const camX = _camPosScratch.x;
    const camY = _camPosScratch.y;
    const camZ = _camPosScratch.z;

    let alphaVerts = 0;
    let alphaIndices = 0;
    let addVerts = 0;
    let addIndices = 0;

    const px = this.pointX!;
    const py = this.pointY!;
    const pz = this.pointZ!;

    for (let s = 0; s < this.maxTrails; s++) {
      const slot = this.slots[s]!;
      if (!slot.active || slot.count < 2) continue;

      const isAdd = slot.blend === 'additive';
      const bucket = isAdd ? this.addBucket! : this.alphaBucket!;
      let vCursor = isAdd ? addVerts : alphaVerts;
      let iCursor = isAdd ? addIndices : alphaIndices;

      const maxVertsAllowed = bucket.positions.length / 3;
      const neededVerts = slot.count * 2;
      const neededIndices = (slot.count - 1) * 6;
      if (vCursor + neededVerts > maxVertsAllowed || iCursor + neededIndices > bucket.indexCountMax) {
        continue;
      }

      unpackVfxRgba8(slot.rgbaStart, _colStartScratch);
      unpackVfxRgba8(slot.rgbaEnd, _colEndScratch);

      const base = s * this.maxTrailPoints;
      const n = slot.count;
      const invNMinus1 = 1 / (n - 1);
      const baseVertex = vCursor;

      for (let i = 0; i < n; i++) {
        const curIdx = base + ((slot.tail + i) % slot.maxPoints);
        const curX = px[curIdx]!;
        const curY = py[curIdx]!;
        const curZ = pz[curIdx]!;
        const curAge = pAge[curIdx]!;

        // Tangent T from previous/next control points (tail i=0 -> head i=n-1)
        const prevRing = i > 0 ? (slot.tail + i - 1) % slot.maxPoints : slot.tail;
        const nextRing =
          i < n - 1 ? (slot.tail + i + 1) % slot.maxPoints : (slot.tail + n - 1) % slot.maxPoints;
        const prevIdx = base + prevRing;
        const nextIdx = base + nextRing;

        const tx = px[nextIdx]! - px[prevIdx]!;
        const ty = py[nextIdx]! - py[prevIdx]!;
        const tz = pz[nextIdx]! - pz[prevIdx]!;

        computeRibbonSideVector(
          tx,
          ty,
          tz,
          camX - curX,
          camY - curY,
          camZ - curZ,
          _sideScratch,
        );

        // tGeom = 0 at head (newest), 1 at tail (oldest)
        const tGeom = 1.0 - i * invNMinus1;
        const width = slot.widthStart + (slot.widthEnd - slot.widthStart) * tGeom;
        const halfW = width * 0.5;
        const ageFade = Math.max(0, Math.min(1, 1.0 - curAge / slot.lifetime));

        const r = _colStartScratch[0] + (_colEndScratch[0] - _colStartScratch[0]) * tGeom;
        const g = _colStartScratch[1] + (_colEndScratch[1] - _colStartScratch[1]) * tGeom;
        const b = _colStartScratch[2] + (_colEndScratch[2] - _colStartScratch[2]) * tGeom;
        const a = (_colStartScratch[3] + (_colEndScratch[3] - _colStartScratch[3]) * tGeom) * ageFade;

        const ox = _sideScratch[0] * halfW;
        const oy = _sideScratch[1] * halfW;
        const oz = _sideScratch[2] * halfW;

        const u = i * invNMinus1;

        // Left vertex (-side)
        const v0 = vCursor;
        const p0 = v0 * 3;
        const uv0 = v0 * 2;
        const c0 = v0 * 4;
        bucket.positions[p0] = curX - ox;
        bucket.positions[p0 + 1] = curY - oy;
        bucket.positions[p0 + 2] = curZ - oz;
        bucket.uvs[uv0] = u;
        bucket.uvs[uv0 + 1] = 0;
        bucket.colors[c0] = r;
        bucket.colors[c0 + 1] = g;
        bucket.colors[c0 + 2] = b;
        bucket.colors[c0 + 3] = a;
        bucket.softnesses[v0] = slot.softness;

        // Right vertex (+side)
        const v1 = vCursor + 1;
        const p1 = v1 * 3;
        const uv1 = v1 * 2;
        const c1 = v1 * 4;
        bucket.positions[p1] = curX + ox;
        bucket.positions[p1 + 1] = curY + oy;
        bucket.positions[p1 + 2] = curZ + oz;
        bucket.uvs[uv1] = u;
        bucket.uvs[uv1 + 1] = 1;
        bucket.colors[c1] = r;
        bucket.colors[c1 + 1] = g;
        bucket.colors[c1 + 2] = b;
        bucket.colors[c1 + 3] = a;
        bucket.softnesses[v1] = slot.softness;

        vCursor += 2;
      }

      for (let i = 0; i < n - 1; i++) {
        const i0 = baseVertex + i * 2;
        const i1 = i0 + 1;
        const i2 = i0 + 2;
        const i3 = i0 + 3;
        bucket.indexArray[iCursor] = i0;
        bucket.indexArray[iCursor + 1] = i1;
        bucket.indexArray[iCursor + 2] = i2;
        bucket.indexArray[iCursor + 3] = i2;
        bucket.indexArray[iCursor + 4] = i1;
        bucket.indexArray[iCursor + 5] = i3;
        iCursor += 6;
      }

      if (isAdd) {
        addVerts = vCursor;
        addIndices = iCursor;
      } else {
        alphaVerts = vCursor;
        alphaIndices = iCursor;
      }
    }

    this.commitBucket(this.alphaBucket!, alphaVerts, alphaIndices);
    this.commitBucket(this.addBucket!, addVerts, addIndices);
    this.lastAlphaVertexCount = alphaVerts;
    this.lastAddVertexCount = addVerts;
  }

  private commitBucket(bucket: RibbonBucketGpu, vertCount: number, indexCount: number): void {
    bucket.geometry.setDrawRange(0, indexCount);
    bucket.mesh.visible = indexCount > 0;

    bucket.posAttr.clearUpdateRanges();
    bucket.uvAttr.clearUpdateRanges();
    bucket.colorAttr.clearUpdateRanges();
    bucket.softAttr.clearUpdateRanges();

    if (vertCount > 0) {
      bucket.posAttr.addUpdateRange(0, vertCount * 3);
      bucket.uvAttr.addUpdateRange(0, vertCount * 2);
      bucket.colorAttr.addUpdateRange(0, vertCount * 4);
      bucket.softAttr.addUpdateRange(0, vertCount);
      bucket.posAttr.needsUpdate = true;
      bucket.uvAttr.needsUpdate = true;
      bucket.colorAttr.needsUpdate = true;
      bucket.softAttr.needsUpdate = true;
      const idxAttr = bucket.geometry.index;
      if (idxAttr) {
        idxAttr.clearUpdateRanges();
        idxAttr.addUpdateRange(0, indexCount);
        idxAttr.needsUpdate = true;
      }
    }
  }

  public clear(): void {
    this.idToSlot.clear();
    this.activeTrailCount = 0;
    this.activeSoftCount = 0;
    this.lastAlphaVertexCount = 0;
    this.lastAddVertexCount = 0;

    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i]!;
      slot.active = false;
      slot.id = -1;
      slot.count = 0;
      slot.detached = false;
    }

    if (this.alphaBucket) {
      this.alphaBucket.geometry.setDrawRange(0, 0);
      this.alphaBucket.mesh.visible = false;
    }
    if (this.addBucket) {
      this.addBucket.geometry.setDrawRange(0, 0);
      this.addBucket.mesh.visible = false;
    }
  }

  public dispose(): void {
    this.clear();
    this.detach();

    if (this.alphaBucket) {
      this.group.remove(this.alphaBucket.mesh);
      this.alphaBucket.geometry.dispose();
      this.alphaBucket.material.dispose();
      this.alphaBucket = null;
    }
    if (this.addBucket) {
      this.group.remove(this.addBucket.mesh);
      this.addBucket.geometry.dispose();
      this.addBucket.material.dispose();
      this.addBucket = null;
    }

    this.ownedDummyDepthTexture?.dispose();
    this.ownedDummyDepthTexture = null;
    this.dummyDepthTexNode = null;

    this.pointX = null;
    this.pointY = null;
    this.pointZ = null;
    this.pointAge = null;
    this.slots = [];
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
