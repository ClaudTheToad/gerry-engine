import {
  GAME_NONE_ENTITY,
  GcolStatus,
} from '@gerry-engine/abi';
import type { DynamicLightDesc, ProjectedDecalDesc } from '@gerry-engine/renderer-webgpu';
import type { EngineGameHostContext } from '@gerry-engine/runtime';
import type * as THREE from 'three';
import {
  type DisposableHandle,
  applySceneEnvironment,
  fetchImageTexture,
  loadGltfAsset,
  parseColorHex,
  registerManifestAssets,
  registerSceneHeroArchetype,
  registerSceneVatArchetype,
  resolveAssetUrl,
  uploadSoundManifestEntries,
} from './assets';
import {
  SceneBundleAssetResolver,
  type SceneBundleEntriesInput,
  computeBundlePayloadDigest,
  hasGscnbMagic,
  isGscnbUrl,
  unpackGameplaySceneBundle,
} from './scene-bundle';

export {
  SceneBundleAssetResolver,
  type SceneBundleEntriesInput,
  type UnpackedGameplaySceneBundle,
  computeBundlePayloadDigest,
  hasGscnbMagic,
  isGscnbUrl,
  unpackGameplaySceneBundle,
} from './scene-bundle';
import type { GameplayAi } from './ai';
import type { GameplayAudio } from './audio';
import type { GameplayCamera } from './camera';
import type { GameCommandRingEncoder } from './commands';
import type {
  AudioReverbParams,
  BusName,
  Entity,
  GerrySceneV1,
  SceneCameraSpec,
  SceneCameraWaypoint,
  SceneDynamicLightSpec,
  SceneEntitySpec,
  SceneFacade,
  SceneProjectedDecalSpec,
  ShapeId,
  ShapeSpec,
  SoundId,
  SoundSource,
  VoiceId,
} from './types';
import type { GameplayWorld } from './world';

export function computeLookAtQuaternion(
  pos: readonly [number, number, number],
  target: readonly [number, number, number],
): [number, number, number, number] {
  let fx = target[0] - pos[0];
  let fy = target[1] - pos[1];
  let fz = target[2] - pos[2];
  const fLen = Math.hypot(fx, fy, fz);
  if (fLen <= 1e-6) return [0, 0, 0, 1];
  fx /= fLen;
  fy /= fLen;
  fz /= fLen;
  // Camera local forward is -Z, so local +Z points away from target.
  const zx = -fx;
  const zy = -fy;
  const zz = -fz;
  // right = normalize(worldUp(0,1,0) x z) = [zz, 0, -zx]
  let rx = zz;
  let ry = 0;
  let rz = -zx;
  const rLen = Math.hypot(rx, ry, rz);
  if (rLen > 1e-6) {
    rx /= rLen;
    ry /= rLen;
    rz /= rLen;
  } else {
    rx = 1;
    ry = 0;
    rz = 0;
  }
  // up = z x right
  const ux = zy * rz - zz * ry;
  const uy = zz * rx - zx * rz;
  const uz = zx * ry - zy * rx;

  // 3x3 rotation matrix columns: [r | u | z]
  // m00=rx m01=ux m02=zx
  // m10=ry m11=uy m12=zy
  // m20=rz m21=uz m22=zz
  let qx: number;
  let qy: number;
  let qz: number;
  let qw: number;
  const trace = rx + uy + zz;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    qw = 0.25 / s;
    qx = (uz - zy) * s;
    qy = (zx - rz) * s;
    qz = (ry - ux) * s;
  } else if (rx > uy && rx > zz) {
    const s = 2.0 * Math.sqrt(1.0 + rx - uy - zz);
    qw = (uz - zy) / s;
    qx = 0.25 * s;
    qy = (ux + ry) / s;
    qz = (zx + rz) / s;
  } else if (uy > zz) {
    const s = 2.0 * Math.sqrt(1.0 + uy - rx - zz);
    qw = (zx - rz) / s;
    qx = (ux + ry) / s;
    qy = 0.25 * s;
    qz = (zy + uz) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + zz - rx - uy);
    qw = (ry - ux) / s;
    qx = (zx + rz) / s;
    qy = (zy + uz) / s;
    qz = 0.25 * s;
  }
  const qLen = Math.hypot(qx, qy, qz, qw);
  if (qLen > 1e-8) {
    qx /= qLen;
    qy /= qLen;
    qz /= qLen;
    qw /= qLen;
  }
  return [qx, qy, qz, qw];
}

function convertSceneLights(
  lights: readonly SceneDynamicLightSpec[],
): DynamicLightDesc[] {
  return lights.map((l) => ({
    type: l.type,
    position: l.position,
    color: normalizeColorTupleOrHex(l.color),
    intensity: l.intensity,
    radius: l.radius,
    direction: l.direction,
    angle: l.angle,
    penumbra: l.penumbra,
    innerCos: l.innerCos,
    outerCos: l.outerCos,
    ...(l.castShadow !== undefined ? { castShadow: l.castShadow } : {}),
    ...(l.shadowResolution !== undefined
      ? { shadowResolution: l.shadowResolution }
      : {}),
    ...(l.shadowBias !== undefined ? { shadowBias: l.shadowBias } : {}),
    ...(l.shadowNormalBias !== undefined
      ? { shadowNormalBias: l.shadowNormalBias }
      : {}),
  }));
}

function convertSceneDecals(
  decals: readonly SceneProjectedDecalSpec[],
): ProjectedDecalDesc[] {
  return decals.map((d) => ({
    position: d.position,
    rotationQuat: d.rotationQuat,
    halfExtents: d.halfExtents,
    atlasRect: d.atlasRect,
    tint: d.tint !== undefined ? normalizeColorTupleOrHex(d.tint) : undefined,
    opacity: d.opacity,
    roughness: d.roughness,
    metalness: d.metalness,
    normalStrength: d.normalStrength,
    blendAlbedo: d.blendAlbedo,
    blendNormal: d.blendNormal,
    blendOrm: d.blendOrm,
  }));
}

function normalizeColorTupleOrHex(
  c: number | string | readonly [number, number, number],
): number | readonly [number, number, number] {
  if (Array.isArray(c)) return c as readonly [number, number, number];
  return parseColorHex(c as number | string) ?? 0xffffff;
}

export function validateSceneTopologicalEntities(
  entities: readonly SceneEntitySpec[],
): void {
  const indexById = new Map<string, number>();
  for (let i = 0; i < entities.length; i++) {
    const ent = entities[i]!;
    if (!ent.id) {
      throw new Error(`Scene entity at index ${i} is missing non-empty id`);
    }
    if (indexById.has(ent.id)) {
      throw new Error(`Duplicate scene entity id '${ent.id}'`);
    }
    indexById.set(ent.id, i);
  }
  const visited = new Map<string, 1 | 2>();
  for (let i = 0; i < entities.length; i++) {
    const ent = entities[i]!;
    if (!ent.parent) continue;
    const pIdx = indexById.get(ent.parent);
    if (pIdx === undefined) {
      throw new Error(`Scene entity '${ent.id}' references missing parent '${ent.parent}'`);
    }
    if (pIdx > i) {
      throw new Error(
        `Scene entities must be topologically ordered (parent before child): '${ent.id}' (index ${i}) appears before '${ent.parent}' (index ${pIdx})`,
      );
    }
  }
  for (const ent of entities) {
    if (visited.get(ent.id) === 2) continue;
    const chain: string[] = [];
    let cur: SceneEntitySpec | undefined = ent;
    while (cur) {
      const st = visited.get(cur.id);
      if (st === 2) break;
      if (st === 1) {
        throw new Error(`Scene entity parent cycle detected at '${cur.id}'`);
      }
      visited.set(cur.id, 1);
      chain.push(cur.id);
      cur = cur.parent ? entities[indexById.get(cur.parent)!] : undefined;
    }
    for (const id of chain) visited.set(id, 2);
  }
}

export interface GameplaySceneDeps {
  readonly encoder: GameCommandRingEncoder;
  readonly world: GameplayWorld;
  readonly audio: GameplayAudio;
  readonly camera: GameplayCamera;
  readonly ai: GameplayAi;
  readonly shapeIds: Record<string, ShapeId>;
  readonly shapeSpecs?: ReadonlyMap<number, ShapeSpec>;
  readonly soundIds: Record<string, SoundId>;
  readonly disposables: DisposableHandle[];
}

/**
 * Runtime loader & facade for declarative `gerry.scene/1` (`.gscene.json`) scenes (`g.scene`).
 */
export class GameplayScene implements SceneFacade {
  private readonly deps: GameplaySceneDeps;
  private hostCtx: EngineGameHostContext | null = null;
  private sceneData: GerrySceneV1 | null = null;
  private sceneBaseUrl: string | undefined;

  private readonly groupNameToId = new Map<string, number>();
  private readonly groupEnabledState = new Map<number, boolean>();
  private readonly entityIdsByGroup = new Map<number, Entity[]>();
  private readonly reverbZones = new Map<string, AudioReverbParams>();
  private readonly entityById = new Map<string, Entity>();
  private readonly entitiesByStringTag = new Map<string, Entity[]>();
  private readonly chunkLodUrls = new Map<string, readonly string[]>();
  private readonly loadedCameras: Record<string, SceneCameraSpec> = {};
  private loadedWaypoints: SceneCameraWaypoint[] = [];
  private readonly emitterVoices = new Map<string, VoiceId>();
  private bundleResolver: SceneBundleAssetResolver | null = null;
  private committedGcolHref: string | null = null;
  private committedCollisionDigest: string | null = null;
  private committedBundleDigest: string | null = null;
  private precommittedBootGcol = false;
  private precommittedBootSceneUrl: string | null = null;
  private pendingLights: readonly SceneDynamicLightSpec[] | null = null;
  private pendingDecals: readonly SceneProjectedDecalSpec[] | null = null;

  constructor(deps: GameplaySceneDeps) {
    this.deps = deps;
  }

  public bindContext(ctx: EngineGameHostContext | null): void {
    this.hostCtx = ctx;
    if (ctx?.renderer) {
      if (
        this.pendingLights &&
        typeof ctx.renderer.setDynamicLights === 'function'
      ) {
        ctx.renderer.setDynamicLights(convertSceneLights(this.pendingLights));
        this.pendingLights = null;
      }
      if (
        this.pendingDecals &&
        typeof ctx.renderer.setProjectedDecals === 'function'
      ) {
        ctx.renderer.setProjectedDecals(convertSceneDecals(this.pendingDecals));
        this.pendingDecals = null;
      }
    }
  }

  public setLights(lights: readonly SceneDynamicLightSpec[]): void {
    const renderer = this.hostCtx?.renderer;
    if (renderer && typeof renderer.setDynamicLights === 'function') {
      this.pendingLights = null;
      renderer.setDynamicLights(convertSceneLights(lights));
    } else {
      this.pendingLights = [...lights];
    }
  }

  public setDecals(decals: readonly SceneProjectedDecalSpec[]): void {
    const renderer = this.hostCtx?.renderer;
    if (renderer && typeof renderer.setProjectedDecals === 'function') {
      this.pendingDecals = null;
      renderer.setProjectedDecals(convertSceneDecals(decals));
    } else {
      this.pendingDecals = [...decals];
    }
  }

  public setBundleEntries(
    entries: SceneBundleEntriesInput | undefined,
    baseUrl?: string,
  ): void {
    if (!entries) {
      this.bundleResolver = null;
      return;
    }
    this.bundleResolver = new SceneBundleAssetResolver(entries, baseUrl);
  }

  public getBundleResolver(): SceneBundleAssetResolver | null {
    return this.bundleResolver;
  }

  public emitterVoice(id: string): VoiceId | undefined {
    return this.emitterVoices.get(id);
  }

  public markPrecommittedBootScene(
    sceneUrl: string | undefined,
    gcolPrecommitted: boolean,
  ): void {
    this.precommittedBootSceneUrl = sceneUrl ? resolveAssetUrl(sceneUrl) : null;
    this.precommittedBootGcol = gcolPrecommitted;
  }

  public getChunkLodUrls(chunkId: string): readonly string[] | undefined {
    return this.chunkLodUrls.get(chunkId);
  }

  public get data(): GerrySceneV1 | null {
    return this.sceneData;
  }

  public get cameras(): Readonly<Record<string, SceneCameraSpec>> {
    return this.loadedCameras;
  }

  public get waypoints(): readonly SceneCameraWaypoint[] {
    return this.loadedWaypoints;
  }

  public entity(id: string): Entity | undefined {
    return this.entityById.get(id);
  }

  public entitiesByTag(tagOrName: string | number): readonly Entity[] {
    if (typeof tagOrName === 'string') {
      return this.entitiesByStringTag.get(tagOrName) ?? [];
    }
    const matched: Entity[] = [];
    this.deps.world.forEachTagged(tagOrName, (e) => {
      matched.push(e);
    });
    return matched;
  }

  public setGroup(nameOrId: string | number, enabled: boolean, gain = enabled ? 1 : 0): boolean {
    const groupId =
      typeof nameOrId === 'number'
        ? nameOrId & 0xffff
        : this.groupNameToId.get(nameOrId);
    if (groupId === undefined) return false;
    this.groupEnabledState.set(groupId, enabled);
    const dynamicEnts = this.entityIdsByGroup.get(groupId);
    if (dynamicEnts) {
      const collisionGroups = enabled
        ? { membership: (1 << (groupId & 15)) & 0xffff, filter: 0xffff }
        : { membership: 0, filter: 0 };
      for (let i = 0; i < dynamicEnts.length; i++) {
        this.deps.world.setBodyConfig(dynamicEnts[i]!, { collisionGroups });
      }
    }
    const gainQ8 = Math.max(0, Math.min(255, Math.round(gain * 255)));
    const encoded = this.deps.encoder.encodeSceneGroupSet(groupId, enabled, gainQ8);
    if (this.hostCtx?.sim && typeof this.hostCtx.sim.sim_scene_group_set === 'function') {
      this.hostCtx.sim.sim_scene_group_set(groupId, enabled ? 1 : 0, gainQ8);
      return true;
    }
    return encoded;
  }

  public setReverbZone(name: string): boolean {
    const params = this.reverbZones.get(name);
    if (!params) return false;
    this.deps.audio.setReverbParams(params);
    return true;
  }

  public setNodePose(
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
    const sw = this.hostCtx?.renderer?.staticWorld as
      | { setDynamicNodePose?: (...args: unknown[]) => boolean }
      | undefined;
    if (sw && typeof sw.setDynamicNodePose === 'function') {
      return sw.setDynamicNodePose(name, x, y, z, qx, qy, qz, qw, scale);
    }
    return false;
  }

  public setNodeOffset(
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
    const sw = this.hostCtx?.renderer?.staticWorld as
      | { setDynamicNodeOffset?: (...args: unknown[]) => boolean }
      | undefined;
    if (sw && typeof sw.setDynamicNodeOffset === 'function') {
      return sw.setDynamicNodeOffset(name, dx, dy, dz, qx, qy, qz, qw, scale);
    }
    return false;
  }

  public async load(
    urlOrData: string | GerrySceneV1 | ArrayBuffer | Uint8Array,
  ): Promise<GerrySceneV1> {
    let scene: GerrySceneV1;
    let resolvedUrl: string | undefined;
    let bundleCollisionBytes: Uint8Array | undefined;
    let bundleDigestHex: string | undefined;
    const hostSceneHref = this.hostCtx?.sceneUrl
      ? resolveAssetUrl(this.hostCtx.sceneUrl)
      : undefined;

    if (urlOrData instanceof ArrayBuffer || ArrayBuffer.isView(urlOrData)) {
      const unpacked = unpackGameplaySceneBundle(urlOrData);
      scene = unpacked.manifest;
      this.sceneBaseUrl = hostSceneHref;
      this.bundleResolver = new SceneBundleAssetResolver(unpacked.entries, hostSceneHref);
      bundleCollisionBytes = unpacked.gcolBytes;
      bundleDigestHex = unpacked.containerDigestHex;
    } else if (typeof urlOrData === 'string') {
      resolvedUrl = resolveAssetUrl(urlOrData, hostSceneHref);
      const resp = await fetch(resolvedUrl);
      if (!resp.ok) {
        throw new Error(`Failed to fetch scene (${resolvedUrl}): HTTP ${resp.status}`);
      }
      if (isGscnbUrl(resolvedUrl)) {
        const rawBuf = await resp.arrayBuffer();
        const unpacked = unpackGameplaySceneBundle(rawBuf);
        scene = unpacked.manifest;
        this.sceneBaseUrl = resolvedUrl;
        this.bundleResolver = new SceneBundleAssetResolver(unpacked.entries, resolvedUrl);
        bundleCollisionBytes = unpacked.gcolBytes;
        bundleDigestHex = unpacked.containerDigestHex;
      } else if (typeof resp.arrayBuffer === 'function') {
        const rawBuf = await resp.arrayBuffer();
        if (hasGscnbMagic(rawBuf)) {
          const unpacked = unpackGameplaySceneBundle(rawBuf);
          scene = unpacked.manifest;
          this.sceneBaseUrl = resolvedUrl;
          this.bundleResolver = new SceneBundleAssetResolver(unpacked.entries, resolvedUrl);
          bundleCollisionBytes = unpacked.gcolBytes;
          bundleDigestHex = unpacked.containerDigestHex;
        } else {
          scene = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(rawBuf)) as GerrySceneV1;
          this.sceneBaseUrl = resolvedUrl;
          this.bundleResolver = null;
        }
      } else {
        scene = (await resp.json()) as GerrySceneV1;
        this.sceneBaseUrl = resolvedUrl;
        this.bundleResolver = null;
      }
    } else {
      scene = urlOrData;
      this.sceneBaseUrl = hostSceneHref;
    }

    if (!scene || scene.schema !== 'gerry.scene/1') {
      throw new Error(
        `Unsupported .gscene schema '${String((scene as { schema?: unknown })?.schema)}'; expected 'gerry.scene/1'`,
      );
    }

    if (scene.entities && scene.entities.length > 0) {
      validateSceneTopologicalEntities(scene.entities);
    }

    const isInitialBootWithPrecommittedGcol =
      this.precommittedBootGcol &&
      ((typeof urlOrData !== 'string' &&
        !(urlOrData instanceof ArrayBuffer) &&
        !ArrayBuffer.isView(urlOrData) &&
        urlOrData === this.hostCtx?.sceneData) ||
        (resolvedUrl !== undefined && resolvedUrl === this.precommittedBootSceneUrl));
    this.precommittedBootGcol = false;

    this.sceneData = scene;
    this.groupNameToId.clear();
    this.groupEnabledState.clear();
    this.entityIdsByGroup.clear();
    this.reverbZones.clear();
    this.entityById.clear();
    this.entitiesByStringTag.clear();
    this.chunkLodUrls.clear();
    this.emitterVoices.clear();
    for (const key of Object.keys(this.loadedCameras)) {
      delete this.loadedCameras[key];
    }
    this.loadedWaypoints = [];

    const ctx = this.hostCtx;
    const baseUrl = this.sceneBaseUrl;
    const activeBundle = this.bundleResolver;

    // 1. Collision GCOL (skip redundant re-fetch/commit on pre-committed initial boot;
    //    when dynamically loaded via URL or inline scene object, stage, commit, and re-init)
    const gcolRef =
      scene.collision?.gcolUrl ??
      scene.collision?.gcol ??
      scene.collision?.url ??
      scene.collision?.path ??
      scene.collision?.file ??
      scene.gcol;

    if (gcolRef || bundleCollisionBytes) {
      const gcolHref = gcolRef ? resolveAssetUrl(gcolRef, baseUrl) : undefined;
      const gcolKey = gcolHref ?? '__bundle_collision__';
      if (isInitialBootWithPrecommittedGcol) {
        if (gcolHref) {
          this.committedGcolHref = gcolHref;
        }
        if (ctx?.sceneGcolBytes) {
          this.committedCollisionDigest = computeBundlePayloadDigest(ctx.sceneGcolBytes);
        }
        if (bundleDigestHex) {
          this.committedBundleDigest = bundleDigestHex;
        }
      } else if (ctx?.sim) {
        let gcolBytes =
          bundleCollisionBytes ??
          (gcolRef ? activeBundle?.getBytes(gcolRef) : null) ??
          (gcolHref ? activeBundle?.getBytes(gcolHref) : null) ??
          undefined;
        const isBundledCollision = gcolBytes !== undefined;
        const nextDigest = gcolBytes ? computeBundlePayloadDigest(gcolBytes) : undefined;
        const alreadyCommitted = isBundledCollision
          ? nextDigest === this.committedCollisionDigest &&
            (bundleDigestHex === undefined || bundleDigestHex === this.committedBundleDigest)
          : gcolKey === this.committedGcolHref;

        if (!alreadyCommitted) {
          if (!gcolBytes && gcolHref) {
            const gcolResp = await fetch(gcolHref);
            if (!gcolResp.ok) {
              throw new Error(`Failed to fetch scene collision ${gcolHref}: HTTP ${gcolResp.status}`);
            }
            gcolBytes = new Uint8Array(await gcolResp.arrayBuffer());
          }
          if (
            gcolBytes &&
            typeof ctx.sim.sim_scene_stage_alloc === 'function' &&
            typeof ctx.sim.sim_scene_commit === 'function'
          ) {
            const ptr = ctx.sim.sim_scene_stage_alloc(gcolBytes.byteLength);
            if (ptr > 0) {
              new Uint8Array(ctx.sim.memory.buffer, ptr, gcolBytes.byteLength).set(gcolBytes);
              const status = ctx.sim.sim_scene_commit(gcolBytes.byteLength);
              if (status !== GcolStatus.Ok) {
                throw new Error(`sim_scene_commit failed for ${gcolKey} (status=${status})`);
              }
              this.committedGcolHref = gcolKey;
              this.committedCollisionDigest = computeBundlePayloadDigest(gcolBytes);
              this.committedBundleDigest = bundleDigestHex ?? null;
              ctx.sim.sim_init_configured?.();
              this.deps.world.resetInitOutboxTracking?.();
            }
          }
        }
      }
    }

    // 2. Collision groups table & initial state
    if (scene.collision?.groups) {
      if (Array.isArray(scene.collision.groups)) {
        for (let i = 0; i < scene.collision.groups.length; i++) {
          const entry = scene.collision.groups[i]!;
          const name = typeof entry === 'string' ? entry : entry.id ?? entry.name;
          const gid =
            typeof entry === 'object' ? (entry.groupId ?? entry.index ?? i) : i;
          if (name) {
            this.groupNameToId.set(name, gid);
          }
          if (typeof entry === 'object' && entry.enabled !== undefined) {
            this.setGroup(gid, entry.enabled, entry.gain ?? 1);
          }
        }
      } else {
        let nextAutoIdx = 0;
        for (const [name, val] of Object.entries(scene.collision.groups)) {
          const gid =
            typeof val === 'number'
              ? val
              : val.groupId ?? val.index ?? nextAutoIdx++;
          this.groupNameToId.set(name, gid);
          if (typeof val === 'object' && val.enabled !== undefined) {
            this.setGroup(gid, val.enabled, val.gain ?? 1);
          }
        }
      }
    }

    // 3. Environment (IBL / Fog / Ambient)
    if (scene.environment && ctx) {
      await applySceneEnvironment(ctx, scene.environment, baseUrl, activeBundle);
    }

    // 4. Static World Chunks (load LOD & chunk assets concurrently, register handles deterministically)
    if (
      scene.staticChunks &&
      ctx?.renderer &&
      (typeof ctx.renderer.loadStaticWorldChunk === 'function' ||
        typeof ctx.renderer.addStaticWorldChunk === 'function')
    ) {
      const streamer = (ctx.renderer as {
        streamer?: {
          loadGltf?: (url: string) => Promise<unknown>;
          loadGltfFromBuffer?: (data: ArrayBuffer | string, path?: string) => Promise<unknown>;
          parseGltf?: (data: ArrayBuffer | string, path?: string) => Promise<unknown>;
          trackMaterialSlots?: (obj: unknown) => number;
        };
      }).streamer;

      const chunkResults = await Promise.all(
        scene.staticChunks.map(async (chunk, i) => {
          const chunkId = chunk.id ?? `scene_chunk_${i}`;
          const rawPrimary = chunk.url ?? chunk.lodUrls?.[0];
          if (!rawPrimary) return null;
          const chunkUrl = resolveAssetUrl(rawPrimary, baseUrl);
          if (chunk.lodUrls && chunk.lodUrls.length > 0) {
            const resolvedLods = chunk.lodUrls.map((u) => resolveAssetUrl(u, baseUrl));
            this.chunkLodUrls.set(chunkId, resolvedLods);
            if (streamer) {
              await Promise.all(
                chunk.lodUrls.map((rawLod, li) => {
                  const lodUrl = resolvedLods[li]!;
                  if (lodUrl === chunkUrl) return Promise.resolve();
                  const canLoadBundledLod =
                    (activeBundle?.has(rawLod) || activeBundle?.has(lodUrl)) &&
                    (typeof streamer.parseGltf === 'function' ||
                      typeof streamer.loadGltfFromBuffer === 'function');
                  if (canLoadBundledLod || typeof streamer.loadGltf === 'function') {
                    return loadGltfAsset(ctx.renderer, lodUrl, activeBundle, undefined, rawLod);
                  }
                  return Promise.resolve();
                }),
              );
            }
          }
          const chunkOpts = {
            chunkId,
            castShadow: chunk.castShadow,
            receiveShadow: chunk.receiveShadow,
            excludeNodes: chunk.excludeNodes,
            excludePrefixes: chunk.excludePrefixes,
            dynamicNodes: chunk.dynamicNodes,
            dynamicPrefixes: chunk.dynamicPrefixes,
            animations: chunk.animations,
          };
          const canParseBundledChunk =
            activeBundle !== null &&
            (activeBundle.has(rawPrimary) || activeBundle.has(chunkUrl)) &&
            typeof ctx.renderer.addStaticWorldChunk === 'function' &&
            (typeof streamer?.loadGltfFromBuffer === 'function' ||
              typeof streamer?.parseGltf === 'function');
          if (canParseBundledChunk) {
            const gltf = await loadGltfAsset(
              ctx.renderer,
              chunkUrl,
              activeBundle,
              undefined,
              rawPrimary,
            );
            return { chunk, gltf, chunkOpts, bundled: true as const };
          }
          const resolvedHandle = await ctx.renderer.loadStaticWorldChunk(chunkUrl, chunkOpts);
          return { chunk, resolvedHandle, bundled: false as const };
        }),
      );

      for (const item of chunkResults) {
        if (!item) continue;
        const resolvedHandle = item.bundled
          ? (() => {
              const h = ctx.renderer.addStaticWorldChunk(item.gltf as never, item.chunkOpts);
              streamer?.trackMaterialSlots?.(h.group);
              return h;
            })()
          : item.resolvedHandle;
        const chunk = item.chunk;
        if (chunk.materialOverrides) {
          for (const mat of resolvedHandle.materials) {
            const ov = chunk.materialOverrides[mat.name];
            if (!ov) continue;
            const stdMat = mat as unknown as THREE.MeshStandardMaterial;
            if (ov.color !== undefined) {
              const hex = parseColorHex(ov.color);
              if (hex !== undefined) stdMat.color?.setHex(hex);
            }
            if (ov.roughness !== undefined) stdMat.roughness = ov.roughness;
            if (ov.metalness !== undefined) stdMat.metalness = ov.metalness;
            if (ov.emissive !== undefined) {
              const em = parseColorHex(ov.emissive);
              if (em !== undefined) stdMat.emissive?.setHex(em);
            }
            if (ov.emissiveIntensity !== undefined) {
              stdMat.emissiveIntensity = ov.emissiveIntensity;
            }
            if (ov.transparent !== undefined) stdMat.transparent = ov.transparent;
            if (ov.alphaTest !== undefined) stdMat.alphaTest = ov.alphaTest;
            if (ov.depthWrite !== undefined) stdMat.depthWrite = ov.depthWrite;
            if (ov.depthTest !== undefined) stdMat.depthTest = ov.depthTest;
            if (ov.polygonOffset !== undefined) stdMat.polygonOffset = ov.polygonOffset;
            if (ov.polygonOffsetFactor !== undefined) {
              stdMat.polygonOffsetFactor = ov.polygonOffsetFactor;
            }
            if (ov.polygonOffsetUnits !== undefined) {
              stdMat.polygonOffsetUnits = ov.polygonOffsetUnits;
            }
            if (ov.toneMapped !== undefined) stdMat.toneMapped = ov.toneMapped;
            if (ov.opacity !== undefined) stdMat.opacity = ov.opacity;
            stdMat.needsUpdate = true;
          }
        }
        this.deps.disposables.push(resolvedHandle);
      }
    }

    // 5. Clustered Dynamic Lights & Projected Decals
    if (scene.lights && ctx?.renderer && typeof ctx.renderer.setDynamicLights === 'function') {
      this.pendingLights = null;
      ctx.renderer.setDynamicLights(convertSceneLights(scene.lights));
    }

    if (scene.decals && ctx?.renderer) {
      const decalsRaw = scene.decals;
      const decalObj = Array.isArray(decalsRaw)
        ? null
        : (decalsRaw as {
            readonly atlas?: {
              readonly albedoUrl: string;
              readonly normalUrl?: string;
              readonly ormUrl?: string;
            };
            readonly items?: readonly SceneEntitySpec[] | readonly unknown[];
          });
      const decalItems = Array.isArray(decalsRaw)
        ? decalsRaw
        : ((decalObj?.items ?? []) as NonNullable<
            Exclude<typeof decalsRaw, readonly unknown[]>['items']
          >);
      if (decalObj?.atlas && typeof ctx.renderer.registerDecalAtlas === 'function') {
        const loadTex = async (u: string, srgb: boolean): Promise<THREE.Texture> => {
          const t = await fetchImageTexture(
            resolveAssetUrl(u, baseUrl),
            srgb,
            activeBundle,
            undefined,
            u,
          );
          this.deps.disposables.push(t);
          return t;
        };
        const [albedoMap, normalMap, ormMap] = await Promise.all([
          loadTex(decalObj.atlas.albedoUrl, true),
          decalObj.atlas.normalUrl ? loadTex(decalObj.atlas.normalUrl, false) : Promise.resolve(null),
          decalObj.atlas.ormUrl ? loadTex(decalObj.atlas.ormUrl, false) : Promise.resolve(null),
        ]);
        ctx.renderer.registerDecalAtlas({ albedoMap, normalMap, ormMap });
      }
      if (decalItems.length > 0 && typeof ctx.renderer.setProjectedDecals === 'function') {
        this.pendingDecals = null;
        ctx.renderer.setProjectedDecals(convertSceneDecals(decalItems as readonly SceneProjectedDecalSpec[]));
      }
    }

    // 6. Scene Assets (shapes, VAT, heroes, sounds) — parallelize independent stages cleanly
    const sceneSoundIds: Record<string, number> = {};
    let nextSceneShapeId = Object.keys(this.deps.shapeIds).length;
    let nextSceneSoundId = 8 + Object.keys(this.deps.soundIds).length;

    if (scene.assets) {
      const extraShapes: Array<{ key: string; id: number; spec: ShapeSpec }> = [];
      if (scene.assets.shapes && ctx) {
        for (const [k, spec] of Object.entries(scene.assets.shapes)) {
          let id = this.deps.shapeIds[k] as number | undefined;
          if (id === undefined) {
            id = nextSceneShapeId++;
            this.deps.shapeIds[k] = id as ShapeId;
          }
          extraShapes.push({ key: k, id, spec });
        }
      }

      const vatItems: Array<{ spec: (typeof scene.assets.vatArchetypes extends ReadonlyArray<infer V> ? V : never); fallback: number }> = [];
      if (scene.assets.vatArchetypes && ctx) {
        const vats = Array.isArray(scene.assets.vatArchetypes)
          ? scene.assets.vatArchetypes
          : Object.values(scene.assets.vatArchetypes);
        for (let i = 0; i < vats.length; i++) {
          const v = vats[i]!;
          const shapeId =
            v.shape && this.deps.shapeIds[v.shape] !== undefined
              ? (this.deps.shapeIds[v.shape] as number)
              : undefined;
          const shapeSpec =
            shapeId !== undefined ? this.deps.shapeSpecs?.get(shapeId >>> 0) : undefined;
          const resolvedSpec =
            v.meshId === undefined && shapeSpec?.meshId !== undefined
              ? {
                  ...v,
                  meshId: shapeSpec.meshId,
                  materialId: v.materialId ?? shapeSpec.materialId ?? shapeSpec.meshId,
                }
              : v;
          const fallback = shapeId ?? nextSceneShapeId++;
          vatItems.push({ spec: resolvedSpec as never, fallback });
        }
      }

      const heroes =
        scene.assets.heroArchetypes && ctx
          ? Array.isArray(scene.assets.heroArchetypes)
            ? scene.assets.heroArchetypes
            : Object.values(scene.assets.heroArchetypes)
          : [];

      const soundsToUpload: Record<string, SoundSource> = {};
      if (scene.assets.sounds) {
        for (const [key, src] of Object.entries(scene.assets.sounds)) {
          let sid = this.deps.soundIds[key] as number | undefined;
          if (sid === undefined && nextSceneSoundId <= 511) {
            sid = nextSceneSoundId++;
            this.deps.soundIds[key] = sid as SoundId;
          }
          if (sid !== undefined) {
            sceneSoundIds[key] = sid;
            soundsToUpload[key] = src;
          }
        }
      }
      // Also support flat cook.mjs assets entries specifying audio URLs
      for (const [key, val] of Object.entries(scene.assets)) {
        if (
          key === 'shapes' ||
          key === 'vatArchetypes' ||
          key === 'heroArchetypes' ||
          key === 'sounds'
        ) {
          continue;
        }
        if (typeof val === 'string' && /\.(?:wav|ogg|mp3|gab)(?:$|[?#])/i.test(val)) {
          if (this.deps.soundIds[key] === undefined && nextSceneSoundId <= 511) {
            const sid = nextSceneSoundId++;
            this.deps.soundIds[key] = sid as SoundId;
            sceneSoundIds[key] = sid;
            soundsToUpload[key] = val;
          }
        } else if (
          val &&
          typeof val === 'object' &&
          'url' in val &&
          typeof (val as { url?: unknown }).url === 'string' &&
          /\.(?:wav|ogg|mp3|gab)(?:$|[?#])/i.test((val as { url: string }).url)
        ) {
          if (this.deps.soundIds[key] === undefined && nextSceneSoundId <= 511) {
            const sid = nextSceneSoundId++;
            this.deps.soundIds[key] = sid as SoundId;
            sceneSoundIds[key] = sid;
            soundsToUpload[key] = (val as { url: string }).url;
          }
        }
      }

      if (ctx) {
        await Promise.all([
          extraShapes.length > 0
            ? registerManifestAssets(ctx, extraShapes, baseUrl, this.deps.disposables, activeBundle)
            : Promise.resolve(),
          ...vatItems.map((item) =>
            registerSceneVatArchetype(
              ctx,
              item.spec,
              item.fallback,
              baseUrl,
              this.deps.disposables,
              activeBundle,
            ),
          ),
          ...heroes.map((h) => registerSceneHeroArchetype(ctx, h, baseUrl, activeBundle)),
          Object.keys(soundsToUpload).length > 0
            ? uploadSoundManifestEntries(ctx, soundsToUpload, sceneSoundIds, baseUrl, activeBundle)
            : Promise.resolve(),
        ]);
      }
    }

    // 7. Nav & AI directives
    if (scene.nav) {
      this.deps.ai.nav.configure(
        scene.nav.originX,
        scene.nav.originZ,
        scene.nav.cellM,
        scene.nav.w,
        scene.nav.h,
      );
      if (scene.nav.avoidance) {
        this.deps.ai.nav.setAvoidance(
          scene.nav.avoidance.enabled,
          scene.nav.avoidance.focusX ?? 0,
          scene.nav.avoidance.focusZ ?? 0,
          scene.nav.avoidance.radius ?? 38,
          scene.nav.avoidance.maxNear ?? 4096,
        );
      }
      if (scene.nav.goals) {
        for (const goal of scene.nav.goals) {
          this.deps.ai.nav.setGoal(goal.slot ?? 0, goal.x, goal.z, goal.flags ?? 0);
        }
      }
      if (scene.nav.stamps) {
        for (const st of scene.nav.stamps) {
          this.deps.ai.nav.stampCircle(st.x, st.z, st.radius, st.cost, st.id);
        }
      }
    }

    if (scene.ai) {
      if (scene.ai.qualityTier !== undefined) {
        if (typeof scene.ai.qualityTier === 'string') {
          this.deps.ai.budget.applyPreset(scene.ai.qualityTier);
        }
      }
      if (scene.ai.budget) {
        this.deps.ai.budget.setLimits(scene.ai.budget);
      }
      if (scene.ai.debugMask !== undefined) {
        this.deps.ai.debug.setMask(scene.ai.debugMask, GAME_NONE_ENTITY);
      }
      if (scene.ai.factions) {
        for (const f of scene.ai.factions) {
          this.deps.ai.factions.setRelation(f.a, f.b, f.relation, f.symmetric ?? true);
        }
      }
      if (scene.ai.archetypes) {
        for (const a of scene.ai.archetypes) {
          this.deps.ai.defs.configure(a.id, a.spec);
        }
      }
    }

    // 8. Audio Reverb Zones
    if (scene.audio?.reverbZones) {
      if (Array.isArray(scene.audio.reverbZones)) {
        for (const zone of scene.audio.reverbZones) {
          this.reverbZones.set(zone.name, zone);
        }
      } else {
        for (const [name, params] of Object.entries(scene.audio.reverbZones)) {
          this.reverbZones.set(name, params);
        }
      }
      if (scene.audio.defaultReverbZone) {
        this.setReverbZone(scene.audio.defaultReverbZone);
      }
    }

    // 9. Prefab expansion, emitter index & Topological Entity Spawning
    type EmitterSpecEntry = {
      readonly id?: string;
      readonly sound?: string;
      readonly asset?: string;
      readonly builtin?: boolean | string;
      readonly position?: readonly [number, number, number];
      readonly entity?: string;
      readonly attach?: string;
      readonly bus?: BusName;
      readonly gain?: number;
      readonly pitch?: number;
      readonly loop?: boolean;
      readonly durationTicks?: number;
    };
    const emitterDefById = new Map<string, EmitterSpecEntry>();
    const emitterRecordKeyByDef = new Map<EmitterSpecEntry, string>();
    if (scene.audio?.emitters) {
      if (Array.isArray(scene.audio.emitters)) {
        for (const em of scene.audio.emitters) {
          if (em.id) emitterDefById.set(em.id, em);
        }
      } else {
        for (const [key, em] of Object.entries(scene.audio.emitters)) {
          const id = em.id ?? key;
          emitterDefById.set(id, em);
          emitterRecordKeyByDef.set(em, key);
          if (em.id && em.id !== key) {
            emitterDefById.set(key, em);
          }
        }
      }
    }
    const attachedEmitterKeys = new Set<string>();

    const resolveSceneSoundId = (ref: string | undefined): SoundId | undefined => {
      if (!ref) return undefined;
      return (
        this.deps.soundIds[ref] ??
        (sceneSoundIds[ref] as SoundId | undefined) ??
        (ref === 'builtin:rifleShot'
          ? this.deps.audio.builtin.rifleShot
          : ref === 'builtin:ricochet'
            ? this.deps.audio.builtin.ricochet
            : ref === 'builtin:footstep'
              ? this.deps.audio.builtin.footstep
              : ref === 'builtin:explosion'
                ? this.deps.audio.builtin.explosion
                : ref === 'builtin:ping'
                  ? this.deps.audio.builtin.ping
                  : ref === 'builtin:dialogue'
                    ? this.deps.audio.builtin.dialogue
                    : ref === 'builtin:music'
                      ? this.deps.audio.builtin.music
                      : ref === 'builtin:ambience'
                        ? this.deps.audio.builtin.ambience
                        : undefined)
      );
    };

    const prefabs = scene.prefabs ?? {};
    if (scene.entities) {
      for (const rawEnt of scene.entities) {
        const prefabBase = rawEnt.prefab ? prefabs[rawEnt.prefab] : undefined;
        const ent: SceneEntitySpec = prefabBase
          ? {
              ...prefabBase,
              ...rawEnt,
              bodyConfig: rawEnt.bodyConfig ?? prefabBase.bodyConfig,
              ai: rawEnt.ai ?? prefabBase.ai,
              anim: rawEnt.anim ?? prefabBase.anim,
            }
          : rawEnt;

        const shapeKey: ShapeId =
          typeof ent.shape === 'string'
            ? (this.deps.shapeIds[ent.shape] ?? (0 as ShapeId))
            : ent.shape !== undefined
              ? (ent.shape as ShapeId)
              : (this.deps.shapeIds[Object.keys(this.deps.shapeIds)[0] ?? ''] ??
                (0 as ShapeId));

        let numericTags = typeof ent.tags === 'number' ? ent.tags >>> 0 : 0;
        const stringTags: string[] = [];
        if (Array.isArray(ent.tags)) {
          for (const t of ent.tags) {
            if (typeof t === 'number') {
              numericTags = (numericTags | (1 << (t & 31))) >>> 0;
            } else if (typeof t === 'string') {
              stringTags.push(t);
            }
          }
        }

        const groupRef = ent.collisionGroup ?? ent.group ?? ent.collision?.group;
        const groupId = groupRef !== undefined ? this.groupNameToId.get(groupRef) : undefined;
        const groupEnabled =
          groupId !== undefined ? (this.groupEnabledState.get(groupId) ?? true) : true;
        const resolvedCollisionGroups =
          ent.bodyConfig?.collisionGroups ??
          (groupId !== undefined
            ? groupEnabled
              ? { membership: (1 << (groupId & 15)) & 0xffff, filter: 0xffff }
              : { membership: 0, filter: 0 }
            : undefined);

        const pos = ent.position ?? [0, 0, 0];
        const rot = ent.rotation;
        const body = this.deps.world.spawnBody({
          shape: shapeKey,
          x: pos[0],
          y: pos[1],
          z: pos[2],
          qx: rot?.[0],
          qy: rot?.[1],
          qz: rot?.[2],
          qw: rot?.[3],
          scale: ent.scale,
          tags: numericTags,
          collisionEvents: ent.collisionEvents,
          ...ent.bodyConfig,
          ...(resolvedCollisionGroups !== undefined
            ? { collisionGroups: resolvedCollisionGroups }
            : {}),
        });
        this.entityById.set(ent.id, body);
        if (groupId !== undefined) {
          let groupList = this.entityIdsByGroup.get(groupId);
          if (!groupList) {
            groupList = [];
            this.entityIdsByGroup.set(groupId, groupList);
          }
          groupList.push(body);
        }
        for (const tagName of stringTags) {
          let list = this.entitiesByStringTag.get(tagName);
          if (!list) {
            list = [];
            this.entitiesByStringTag.set(tagName, list);
          }
          list.push(body);
        }

        if (ent.parent) {
          const parentEntity = this.entityById.get(ent.parent);
          if (parentEntity !== undefined) {
            this.deps.world.setParent(body, parentEntity, {
              keepWorldPose: ent.keepWorldPose,
              inheritRotation: ent.inheritRotation,
              inheritScale: ent.inheritScale,
            });
            if (ent.localPose) {
              this.deps.world.setLocalPose(body, ent.localPose);
            }
          }
        }

        if (ent.ai) {
          this.deps.ai.agents.set(body, ent.ai);
          if (ent.ai.autoTarget) {
            this.deps.ai.targets.mark(
              body,
              ent.ai.faction ?? 0,
              true,
              ent.ai.threatWeight ?? 1.0,
            );
          }
        }

        if (ent.anim) {
          this.deps.encoder.encodeSetAnimClip(
            body,
            ent.anim.clipA ?? 0,
            ent.anim.clipB ?? 0,
            ent.anim,
          );
        }

        const attachEntityEmitter = (
          specOrRef:
            | string
            | {
                readonly sound: string;
                readonly bus?: BusName;
                readonly gain?: number;
                readonly pitch?: number;
                readonly loop?: boolean;
                readonly durationTicks?: number;
              }
            | undefined,
        ): void => {
          if (!specOrRef) return;
          if (typeof specOrRef === 'object') {
            const sid = resolveSceneSoundId(specOrRef.sound);
            if (sid !== undefined) {
              this.deps.audio.play3d(sid, pos[0], pos[1], pos[2], {
                attach: body,
                bus: specOrRef.bus ?? 'ambience',
                gain: specOrRef.gain,
                pitch: specOrRef.pitch,
                loop: specOrRef.loop ?? true,
                durationTicks: specOrRef.durationTicks,
              });
            }
            return;
          }
          const emitterSpec = emitterDefById.get(specOrRef);
          if (emitterSpec) {
            const soundRef = emitterSpec.sound ?? emitterSpec.asset;
            const sid = resolveSceneSoundId(soundRef);
            if (sid !== undefined) {
              const voiceId = this.deps.audio.play3d(sid, pos[0], pos[1], pos[2], {
                attach: body,
                bus: emitterSpec.bus ?? 'ambience',
                gain: emitterSpec.gain,
                pitch: emitterSpec.pitch,
                loop: emitterSpec.loop ?? true,
                durationTicks: emitterSpec.durationTicks,
              });
              this.emitterVoices.set(specOrRef, voiceId);
              if (emitterSpec.id) {
                this.emitterVoices.set(emitterSpec.id, voiceId);
              }
              const recKey = emitterRecordKeyByDef.get(emitterSpec);
              if (recKey) {
                this.emitterVoices.set(recKey, voiceId);
              }
            }
            attachedEmitterKeys.add(`${specOrRef}:${ent.id}`);
            if (!emitterSpec.position && !emitterSpec.entity && !emitterSpec.attach) {
              attachedEmitterKeys.add(specOrRef);
              if (emitterSpec.id) attachedEmitterKeys.add(emitterSpec.id);
              const recKey = emitterRecordKeyByDef.get(emitterSpec);
              if (recKey) attachedEmitterKeys.add(recKey);
            }
            return;
          }
          const directSid = resolveSceneSoundId(specOrRef);
          if (directSid !== undefined) {
            this.deps.audio.play3d(directSid, pos[0], pos[1], pos[2], {
              attach: body,
              bus: 'ambience',
              loop: true,
            });
          }
        };

        attachEntityEmitter(ent.emitter);
        attachEntityEmitter(ent.audio);
      }
    }

    // 10. Scene Audio Emitters
    if (scene.audio?.emitters) {
      const isArray = Array.isArray(scene.audio.emitters);
      const entries: Array<[string, EmitterSpecEntry]> = isArray
        ? (scene.audio.emitters as readonly EmitterSpecEntry[]).map((em, idx) => [
            em.id ?? `idx_${idx}`,
            em,
          ])
        : Object.entries(scene.audio.emitters);
      for (const [key, em] of entries) {
        const emKey = em.id ?? key;
        if (attachedEmitterKeys.has(emKey) || attachedEmitterKeys.has(key)) continue;
        const attachRef = em.entity ?? em.attach;
        if (
          attachRef &&
          (attachedEmitterKeys.has(`${emKey}:${attachRef}`) ||
            attachedEmitterKeys.has(`${key}:${attachRef}`))
        ) {
          continue;
        }
        const ref = em.sound ?? em.asset ?? '';
        const sid = resolveSceneSoundId(ref);
        if (sid === undefined) continue;
        const attachEnt = attachRef ? this.entityById.get(attachRef) : undefined;
        const p = em.position ?? [0, 0, 0];
        const voiceId = this.deps.audio.play3d(sid, p[0], p[1], p[2], {
          ...(attachEnt !== undefined ? { attach: attachEnt } : {}),
          bus: em.bus ?? 'ambience',
          gain: em.gain,
          pitch: em.pitch,
          loop: em.loop ?? true,
          durationTicks: em.durationTicks,
        });
        if (em.id) {
          this.emitterVoices.set(em.id, voiceId);
        }
        if (!isArray && key) {
          this.emitterVoices.set(key, voiceId);
        } else if (em.id) {
          this.emitterVoices.set(emKey, voiceId);
        }
      }
    }

    // 11. Cameras & Waypoints
    if (scene.cameras) {
      for (const [k, v] of Object.entries(scene.cameras)) {
        if (k === 'waypoints' && Array.isArray(v)) {
          this.loadedWaypoints = [...(v as SceneCameraWaypoint[])];
        } else if (v && typeof v === 'object' && 'position' in v) {
          this.loadedCameras[k] = v as SceneCameraSpec;
        }
      }
      if (scene.cameras.main) {
        const mainCam = scene.cameras.main;
        const q =
          mainCam.rotation ??
          (mainCam.lookAt
            ? computeLookAtQuaternion(mainCam.position, mainCam.lookAt)
            : [0, 0, 0, 1]);
        this.deps.camera.set(
          mainCam.position[0],
          mainCam.position[1],
          mainCam.position[2],
          q[0],
          q[1],
          q[2],
          q[3],
        );
      }
    }

    return scene;
  }
}
