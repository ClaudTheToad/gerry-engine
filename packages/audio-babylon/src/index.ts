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

export interface BabylonVector3Like {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface BabylonQuaternionLike {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly w: number;
}

export interface BabylonRayLike {
  origin: { x: number; y: number; z: number };
  direction: { x: number; y: number; z: number };
  length: number;
}

export interface BabylonPickedMeshLike {
  readonly uniqueId?: number;
  readonly metadata?: Record<string, unknown> | null;
}

export interface BabylonPickingInfoLike {
  readonly hit: boolean;
  readonly distance: number;
  readonly pickedMesh?: BabylonPickedMeshLike | null;
}

export interface BabylonSceneLike {
  readonly useRightHandedSystem?: boolean;
  pickWithRay?(
    ray: BabylonRayLike,
    predicate?: (mesh: unknown) => boolean,
  ): BabylonPickingInfoLike | null | undefined;
}

export interface BabylonCameraLike {
  readonly position: BabylonVector3Like;
  readonly globalPosition?: BabylonVector3Like;
  readonly rotationQuaternion?: BabylonQuaternionLike | null;
  readonly absoluteRotation?: BabylonQuaternionLike | null;
  readonly rotation?: BabylonVector3Like | null;
  computeWorldMatrix?(force?: boolean): unknown;
  getScene?(): BabylonSceneLike | undefined;
}

export interface BabylonTransformNodeLike {
  readonly position: BabylonVector3Like;
  readonly rotationQuaternion?: BabylonQuaternionLike | null;
  readonly absoluteRotationQuaternion?: BabylonQuaternionLike | null;
  readonly metadata?: Record<string, unknown> | null;
  getAbsolutePosition?(): BabylonVector3Like;
  computeWorldMatrix?(force?: boolean): unknown;
  getScene?(): BabylonSceneLike | undefined;
}

export interface BabylonAttachment {
  readonly node: BabylonTransformNodeLike;
  readonly source: SpatialSource;
  update(dtSeconds?: number): void;
  dispose(): void;
}

export interface BabylonPickOcclusionOptions {
  defaultAbsorption?: number;
  defaultEnclosureWall?: boolean;
  worldUnitsPerMeter?: number;
  rightHandedSystem?: boolean;
}

export interface CreateBabylonAudioOptions extends CreateSpatialAudioOptions {
  scene?: BabylonSceneLike;
  camera?: BabylonCameraLike;
  occlusionPredicate?: (mesh: unknown) => boolean;
  pickOcclusionOptions?: BabylonPickOcclusionOptions;
}

/**
 * Mirrors a point across Z (`pos' = (x, y, -z)`) when converting Babylon's default
 * left-handed Y-up coordinate space to right-handed Y-up audio DSP space.
 */
export function mirrorZPosition(
  x: number,
  y: number,
  z: number,
  out: [number, number, number],
  rightHanded = false,
): [number, number, number] {
  out[0] = x;
  out[1] = y;
  out[2] = rightHanded ? z : -z;
  return out;
}

/**
 * Mirrors a unit quaternion across Z (`q' = (-x, -y, z, w)`), exact algebraic conjugacy
 * `R' = diag(1, 1, -1) * R(q) * diag(1, 1, -1)` between LH and RH Y-up frames.
 */
export function mirrorZQuaternion(
  x: number,
  y: number,
  z: number,
  w: number,
  out: [number, number, number, number],
  rightHanded = false,
): [number, number, number, number] {
  if (rightHanded) {
    out[0] = x;
    out[1] = y;
    out[2] = z;
    out[3] = w;
  } else {
    out[0] = -x;
    out[1] = -y;
    out[2] = z;
    out[3] = w;
  }
  return out;
}

/**
 * Converts Babylon Euler `(pitch=x, yaw=y, roll=z)` matching `RotationYawPitchRoll(y, x, z)`.
 */
export function eulerYawPitchRollToQuaternion(
  pitchX: number,
  yawY: number,
  rollZ: number,
  out: [number, number, number, number],
): [number, number, number, number] {
  const halfY = yawY * 0.5;
  const halfX = pitchX * 0.5;
  const halfZ = rollZ * 0.5;
  const cy = Math.cos(halfY);
  const sy = Math.sin(halfY);
  const cx = Math.cos(halfX);
  const sx = Math.sin(halfX);
  const cz = Math.cos(halfZ);
  const sz = Math.sin(halfZ);

  out[0] = cy * sx * cz + sy * cx * sz;
  out[1] = sy * cx * cz - cy * sx * sz;
  out[2] = cy * cx * sz - sy * sx * cz;
  out[3] = cy * cx * cz + sy * sx * sz;
  return out;
}

const SCRATCH_POS: [number, number, number] = [0, 0, 0];
const SCRATCH_EULER: [number, number, number, number] = [0, 0, 0, 1];
const SCRATCH_QUAT: [number, number, number, number] = [0, 0, 0, 1];

export function syncBabylonCamera(
  audio: SpatialAudio,
  camera: BabylonCameraLike,
  dtSeconds = 0,
  scene?: BabylonSceneLike,
): void {
  camera.computeWorldMatrix?.(false);
  const rightHanded = Boolean(scene?.useRightHandedSystem ?? camera.getScene?.()?.useRightHandedSystem);
  const rawPos = camera.globalPosition ?? camera.position;
  mirrorZPosition(rawPos.x, rawPos.y, rawPos.z, SCRATCH_POS, rightHanded);

  if (dtSeconds > 1e-5) {
    const invDt = 1 / dtSeconds;
    audio.listener.setVelocity(
      (SCRATCH_POS[0] - audio.listener.posX) * invDt,
      (SCRATCH_POS[1] - audio.listener.posY) * invDt,
      (SCRATCH_POS[2] - audio.listener.posZ) * invDt,
    );
  }
  audio.listener.setPosition(SCRATCH_POS[0], SCRATCH_POS[1], SCRATCH_POS[2]);

  const rawQuat = camera.absoluteRotation ?? camera.rotationQuaternion;
  if (rawQuat) {
    mirrorZQuaternion(rawQuat.x, rawQuat.y, rawQuat.z, rawQuat.w, SCRATCH_QUAT, rightHanded);
  } else if (camera.rotation) {
    eulerYawPitchRollToQuaternion(
      camera.rotation.x,
      camera.rotation.y,
      camera.rotation.z,
      SCRATCH_EULER,
    );
    mirrorZQuaternion(
      SCRATCH_EULER[0],
      SCRATCH_EULER[1],
      SCRATCH_EULER[2],
      SCRATCH_EULER[3],
      SCRATCH_QUAT,
      rightHanded,
    );
  } else {
    SCRATCH_QUAT[0] = 0;
    SCRATCH_QUAT[1] = 0;
    SCRATCH_QUAT[2] = 0;
    SCRATCH_QUAT[3] = 1;
  }

  audio.listener.setOrientation(
    SCRATCH_QUAT[0],
    SCRATCH_QUAT[1],
    SCRATCH_QUAT[2],
    SCRATCH_QUAT[3],
  );
}

/**
 * Builds a zero-GC `OcclusionRaycastFn` backed by `scene.pickWithRay`.
 * Automatically maps right-handed meter-space acoustic probes back into Babylon's configured
 * coordinate handedness and world unit scale.
 */
export function babylonPickOcclusion(
  scene: BabylonSceneLike,
  predicate?: (mesh: unknown) => boolean,
  options: BabylonPickOcclusionOptions = {},
): OcclusionRaycastFn {
  const defaultAbsorption = options.defaultAbsorption ?? 0.9;
  const defaultEnclosureWall = options.defaultEnclosureWall ?? true;
  const scale = options.worldUnitsPerMeter ?? 1;
  const invScale = scale > 0 ? 1 / scale : 1;

  const scratchRay: BabylonRayLike = {
    origin: { x: 0, y: 0, z: 0 },
    direction: { x: 0, y: 0, z: 1 },
    length: 1,
  };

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
    if (typeof scene.pickWithRay !== 'function') return false;
    const rightHanded = Boolean(options.rightHandedSystem ?? scene.useRightHandedSystem);
    const zSign = rightHanded ? 1 : -1;

    scratchRay.origin.x = oxM * scale;
    scratchRay.origin.y = oyM * scale;
    scratchRay.origin.z = ozM * scale * zSign;
    scratchRay.direction.x = dx;
    scratchRay.direction.y = dy;
    scratchRay.direction.z = dz * zSign;
    scratchRay.length = maxDistM * scale;

    const pick = scene.pickWithRay(scratchRay, predicate);
    if (!pick || !pick.hit) return false;

    const toiM = pick.distance * invScale;
    const meta = pick.pickedMesh?.metadata;

    outHit.toi = toiM;
    outHit.exitToi =
      meta && typeof meta.acousticThicknessM === 'number' ? toiM + meta.acousticThicknessM : toiM;
    outHit.absorption =
      meta && typeof meta.acousticAbsorption === 'number'
        ? meta.acousticAbsorption
        : defaultAbsorption;
    outHit.enclosureWall =
      meta && typeof meta.enclosureWall === 'boolean'
        ? meta.enclosureWall
        : defaultEnclosureWall;
    outHit.occluderId = pick.pickedMesh?.uniqueId ?? 0;
    return true;
  };
}

export class BabylonAudioAdapter {
  public readonly audio: SpatialAudio;
  public scene: BabylonSceneLike | null;
  public camera: BabylonCameraLike | null;
  private readonly attachments = new Set<BabylonAttachment>();

  public constructor(
    audio: SpatialAudio,
    scene?: BabylonSceneLike,
    camera?: BabylonCameraLike,
  ) {
    this.audio = audio;
    this.scene = scene ?? null;
    this.camera = camera ?? null;
  }

  public setOccluders(
    scene: BabylonSceneLike,
    predicate?: (mesh: unknown) => boolean,
    options?: BabylonPickOcclusionOptions,
  ): void {
    this.scene = scene;
    this.audio.occlusion.setRaycast(
      babylonPickOcclusion(scene, predicate, {
        ...options,
        worldUnitsPerMeter: options?.worldUnitsPerMeter ?? this.audio.worldUnitsPerMeter,
      }),
    );
  }

  public attach(
    node: BabylonTransformNodeLike,
    asset: SoundAsset | number,
    options: CreateSourceOptions = {},
  ): BabylonAttachment {
    const sc = this.scene ?? node.getScene?.();
    const rightHanded = Boolean(sc?.useRightHandedSystem);
    node.computeWorldMatrix?.(false);
    const p0 = node.getAbsolutePosition?.() ?? node.position;
    let prevX = p0.x;
    let prevY = p0.y;
    let prevZ = rightHanded ? p0.z : -p0.z;

    const source = this.audio.createSource(asset, {
      ...options,
      position: [prevX, prevY, prevZ],
      spatial3d: options.spatial3d ?? true,
    });

    const handle: BabylonAttachment = {
      node,
      source,
      update: (dtSeconds = 0) => {
        const curScene = this.scene ?? node.getScene?.();
        const rh = Boolean(curScene?.useRightHandedSystem);
        node.computeWorldMatrix?.(false);
        const raw = node.getAbsolutePosition?.() ?? node.position;
        const x = raw.x;
        const y = raw.y;
        const z = rh ? raw.z : -raw.z;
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

  public update(dtSeconds = 1 / 60, cameraOverride?: BabylonCameraLike): AudioTelemetrySnapshot {
    const cam = cameraOverride ?? this.camera;
    if (cam) {
      syncBabylonCamera(this.audio, cam, dtSeconds, this.scene ?? undefined);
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

export async function createBabylonAudio(
  options: CreateBabylonAudioOptions = {},
): Promise<BabylonAudioAdapter> {
  const audio = await createSpatialAudio(options);
  const scene = options.scene ?? options.camera?.getScene?.();
  const adapter = new BabylonAudioAdapter(audio, scene, options.camera);
  if (scene && typeof scene.pickWithRay === 'function') {
    adapter.setOccluders(scene, options.occlusionPredicate, options.pickOcclusionOptions);
  }
  return adapter;
}
