import {
  type AudioTelemetrySnapshot,
  type CreateSourceOptions,
  type CreateSpatialAudioOptions,
  type MutableOcclusionHit,
  type OcclusionRaycastFn,
  type SoundAsset,
  SpatialAudio,
  SpatialSource,
  createSpatialAudio,
} from '@gerry-engine/audio';

export interface ThreeMatrix4Like {
  readonly elements: ArrayLike<number>;
}

export interface ThreeObject3DLike {
  readonly matrixWorld: ThreeMatrix4Like;
  readonly userData?: Record<string, unknown>;
  readonly id?: number;
  updateMatrixWorld?(force?: boolean): void;
}

export interface ThreeRaycasterHitLike {
  readonly distance: number;
  readonly object?: {
    readonly id?: number;
    readonly userData?: Record<string, unknown>;
  };
}

export interface ThreeRaycasterLike {
  near: number;
  far: number;
  firstHitOnly?: boolean;
  readonly ray: {
    readonly origin: { set(x: number, y: number, z: number): unknown };
    readonly direction: { set(x: number, y: number, z: number): unknown };
  };
  intersectObjects(objects: readonly ThreeObject3DLike[], recursive?: boolean): ThreeRaycasterHitLike[];
}

export interface ThreeAttachment {
  readonly object: ThreeObject3DLike;
  readonly source: SpatialSource;
  update(dtSeconds?: number): void;
  dispose(): void;
}

export interface ThreeRaycastOcclusionOptions {
  recursive?: boolean;
  defaultAbsorption?: number;
  defaultEnclosureWall?: boolean;
  worldUnitsPerMeter?: number;
}

export interface CreateThreeAudioOptions extends CreateSpatialAudioOptions {
  camera?: ThreeObject3DLike;
  occluders?: readonly ThreeObject3DLike[];
  raycaster?: ThreeRaycasterLike;
  raycastOptions?: ThreeRaycastOcclusionOptions;
}

/**
 * Extracts world translation + normalized quaternion directly from a column-major Three.js
 * `matrixWorld.elements` array with zero heap allocations.
 */
function matrix4ElementsToQuaternion(
  e: ArrayLike<number>,
  outQuat: [number, number, number, number],
): void {
  let sx = Math.hypot(e[0]!, e[1]!, e[2]!);
  let sy = Math.hypot(e[4]!, e[5]!, e[6]!);
  let sz = Math.hypot(e[8]!, e[9]!, e[10]!);

  // Guard negative determinant reflection
  const det =
    e[0]! * (e[5]! * e[10]! - e[6]! * e[9]!) -
    e[1]! * (e[4]! * e[10]! - e[6]! * e[8]!) +
    e[2]! * (e[4]! * e[9]! - e[5]! * e[8]!);
  if (det < 0) sx = -sx;

  const invX = Math.abs(sx) > 1e-8 ? 1 / sx : 0;
  const invY = Math.abs(sy) > 1e-8 ? 1 / sy : 0;
  const invZ = Math.abs(sz) > 1e-8 ? 1 / sz : 0;

  const m11 = e[0]! * invX;
  const m21 = e[1]! * invX;
  const m31 = e[2]! * invX;
  const m12 = e[4]! * invY;
  const m22 = e[5]! * invY;
  const m32 = e[6]! * invY;
  const m13 = e[8]! * invZ;
  const m23 = e[9]! * invZ;
  const m33 = e[10]! * invZ;

  const trace = m11 + m22 + m33;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    outQuat[3] = 0.25 / s;
    outQuat[0] = (m32 - m23) * s;
    outQuat[1] = (m13 - m31) * s;
    outQuat[2] = (m21 - m12) * s;
  } else if (m11 > m22 && m11 > m33) {
    const s = 2 * Math.sqrt(1 + m11 - m22 - m33);
    outQuat[3] = (m32 - m23) / s;
    outQuat[0] = 0.25 * s;
    outQuat[1] = (m12 + m21) / s;
    outQuat[2] = (m13 + m31) / s;
  } else if (m22 > m33) {
    const s = 2 * Math.sqrt(1 + m22 - m11 - m33);
    outQuat[3] = (m13 - m31) / s;
    outQuat[0] = (m12 + m21) / s;
    outQuat[1] = 0.25 * s;
    outQuat[2] = (m23 + m32) / s;
  } else {
    const s = 2 * Math.sqrt(1 + m33 - m11 - m22);
    outQuat[3] = (m21 - m12) / s;
    outQuat[0] = (m13 + m31) / s;
    outQuat[1] = (m23 + m32) / s;
    outQuat[2] = 0.25 * s;
  }
}

const SCRATCH_QUAT: [number, number, number, number] = [0, 0, 0, 1];

export function syncListenerFromCamera(
  audio: SpatialAudio,
  camera: ThreeObject3DLike,
  dtSeconds = 0,
): void {
  camera.updateMatrixWorld?.(false);
  const e = camera.matrixWorld.elements;
  const px = e[12]!;
  const py = e[13]!;
  const pz = e[14]!;

  if (dtSeconds > 1e-5) {
    const invDt = 1 / dtSeconds;
    audio.listener.setVelocity(
      (px - audio.listener.posX) * invDt,
      (py - audio.listener.posY) * invDt,
      (pz - audio.listener.posZ) * invDt,
    );
  }
  audio.listener.setPosition(px, py, pz);
  matrix4ElementsToQuaternion(e, SCRATCH_QUAT);
  audio.listener.setOrientation(
    SCRATCH_QUAT[0],
    SCRATCH_QUAT[1],
    SCRATCH_QUAT[2],
    SCRATCH_QUAT[3],
  );
}

/**
 * Builds a zero-GC `OcclusionRaycastFn` backed by a Three.js `Raycaster` (`firstHitOnly = true`
 * for `three-mesh-bvh` compatibility). Converts meter-space probe origins/distances cleanly via
 * `worldUnitsPerMeter`.
 */
export function threeRaycastOcclusion(
  raycaster: ThreeRaycasterLike,
  objects: readonly ThreeObject3DLike[],
  options: ThreeRaycastOcclusionOptions = {},
): OcclusionRaycastFn {
  const recursive = options.recursive ?? true;
  const defaultAbsorption = options.defaultAbsorption ?? 0.9;
  const defaultEnclosureWall = options.defaultEnclosureWall ?? true;
  const scale = options.worldUnitsPerMeter ?? 1;
  const invScale = scale > 0 ? 1 / scale : 1;

  return (
    oxM: number,
    oyM: number,
    ozM: number,
    dx: number,
    dy: number,
    dz: number,
    maxDistM: number,
    outHit: MutableOcclusionHit,
  ): boolean => {
    if (objects.length === 0) return false;
    raycaster.near = 0;
    raycaster.far = maxDistM * scale;
    raycaster.firstHitOnly = true;
    raycaster.ray.origin.set(oxM * scale, oyM * scale, ozM * scale);
    raycaster.ray.direction.set(dx, dy, dz);

    const hits = raycaster.intersectObjects(objects, recursive);
    if (!hits || hits.length === 0) return false;

    const first = hits[0]!;
    const toiM = first.distance * invScale;
    const ud = first.object?.userData;

    outHit.toi = toiM;
    outHit.exitToi =
      ud && typeof ud.acousticThicknessM === 'number'
        ? toiM + ud.acousticThicknessM
        : toiM;
    outHit.absorption =
      ud && typeof ud.acousticAbsorption === 'number'
        ? ud.acousticAbsorption
        : defaultAbsorption;
    outHit.enclosureWall =
      ud && typeof ud.enclosureWall === 'boolean' ? ud.enclosureWall : defaultEnclosureWall;
    outHit.occluderId = first.object?.id ?? 0;
    return true;
  };
}

export class ThreeAudioAdapter {
  public readonly audio: SpatialAudio;
  public camera: ThreeObject3DLike | null;
  private readonly attachments = new Set<ThreeAttachment>();

  public constructor(audio: SpatialAudio, camera?: ThreeObject3DLike) {
    this.audio = audio;
    this.camera = camera ?? null;
  }

  public setOccluders(
    raycaster: ThreeRaycasterLike,
    objects: readonly ThreeObject3DLike[],
    options?: ThreeRaycastOcclusionOptions,
  ): void {
    this.audio.occlusion.setRaycast(
      threeRaycastOcclusion(raycaster, objects, {
        ...options,
        worldUnitsPerMeter: options?.worldUnitsPerMeter ?? this.audio.worldUnitsPerMeter,
      }),
    );
  }

  public attach(
    object3d: ThreeObject3DLike,
    asset: SoundAsset | number,
    options: CreateSourceOptions = {},
  ): ThreeAttachment {
    object3d.updateMatrixWorld?.(false);
    const e = object3d.matrixWorld.elements;
    let prevX = e[12]!;
    let prevY = e[13]!;
    let prevZ = e[14]!;

    const source = this.audio.createSource(asset, {
      ...options,
      position: [prevX, prevY, prevZ],
      spatial3d: options.spatial3d ?? true,
    });

    const handle: ThreeAttachment = {
      object: object3d,
      source,
      update: (dtSeconds = 0) => {
        object3d.updateMatrixWorld?.(false);
        const m = object3d.matrixWorld.elements;
        const x = m[12]!;
        const y = m[13]!;
        const z = m[14]!;
        if (dtSeconds > 1e-5) {
          const invDt = 1 / dtSeconds;
          source.setVelocity((x - prevX) * invDt, (y - prevY) * invDt, (z - prevZ) * invDt);
        }
        prevX = x;
        prevY = y;
        prevZ = z;
        source.setPosition(x, y, z);
      },
      dispose: () => {
        this.attachments.delete(handle);
        source.dispose();
      },
    };

    this.attachments.add(handle);
    return handle;
  }

  public update(dtSeconds = 1 / 60, cameraOverride?: ThreeObject3DLike): AudioTelemetrySnapshot {
    const cam = cameraOverride ?? this.camera;
    if (cam) {
      syncListenerFromCamera(this.audio, cam, dtSeconds);
    }
    for (const att of this.attachments) {
      att.update(dtSeconds);
    }
    return this.audio.update(dtSeconds);
  }

  public async dispose(): Promise<void> {
    for (const att of Array.from(this.attachments)) {
      att.dispose();
    }
    await this.audio.dispose();
  }
}

export async function createThreeAudio(
  options: CreateThreeAudioOptions = {},
): Promise<ThreeAudioAdapter> {
  const audio = await createSpatialAudio(options);
  const adapter = new ThreeAudioAdapter(audio, options.camera);
  if (options.raycaster && options.occluders) {
    adapter.setOccluders(options.raycaster, options.occluders, options.raycastOptions);
  }
  return adapter;
}
