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
  parseColorHex,
  registerManifestAssets,
  registerSceneHeroArchetype,
  registerSceneVatArchetype,
  resolveAssetUrl,
  uploadSoundManifestEntries,
} from './assets';
import type { GameplayAi } from './ai';
import type { GameplayAudio } from './audio';
import type { GameplayCamera } from './camera';
import type { GameCommandRingEncoder } from './commands';
import type {
  AudioReverbParams,
  Entity,
  GerrySceneV1,
  SceneCameraSpec,
  SceneCameraWaypoint,
  SceneEntitySpec,
  SceneFacade,
  ShapeId,
  ShapeSpec,
  SoundId,
  SoundSource,
} from './types';
import type { GameplayWorld } from './world';

function computeLookAtQuaternion(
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
  // Local camera forward is -Z
  const zx = -fx;
  const zy = -fy;
  const zz = -fz;
  let rx = 1;
  let ry = 0;
  let rz = 0;
  // up (0,1,0) x z
  rx = 1 * zz - 0 * zy;
  ry = 0 * zx - 0 * zz;
  rz = 0 * zy - 1 * zx;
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
  const ux = zy * rz - zz * ry;
  const uy = zz * rx - zx * rz;
  const uz = zx * ry - zy * rx;

  const trace = rx + uy + zz;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1);
    return [(uz - ry) * s, (rx - uz) * s, (ry - rx) * s, 0.25 / s];
  }
  if (rx > uy && rx > zz) {
    const s = 2 * Math.sqrt(1 + rx - uy - zz);
    return [0.25 * s, (rx + uy) / s, (zx + rx) / s, (uz - ry) / s];
  }
  if (uy > zz) {
    const s = 2 * Math.sqrt(1 + uy - rx - zz);
    return [(rx + uy) / s, 0.25 * s, (ry + uz) / s, (zx - rx) / s];
  }
  const s = 2 * Math.sqrt(1 + zz - rx - uy);
  return [(zx + rx) / s, (ry + uz) / s, 0.25 * s, (ry - rx) / s];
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
  private readonly reverbZones = new Map<string, AudioReverbParams>();
  private readonly entityById = new Map<string, Entity>();
  private readonly entitiesByStringTag = new Map<string, Entity[]>();
  private readonly loadedCameras: Record<string, SceneCameraSpec> = {};
  private loadedWaypoints: SceneCameraWaypoint[] = [];
  private gcolAlreadyCommittedForUrl: string | null = null;

  constructor(deps: GameplaySceneDeps) {
    this.deps = deps;
  }

  public bindContext(ctx: EngineGameHostContext | null): void {
    this.hostCtx = ctx;
  }

  public markPrecommittedSceneUrl(url: string | undefined): void {
    this.gcolAlreadyCommittedForUrl = url ?? null;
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

  public setGroup(nameOrId: string | number, enabled: boolean, gain = 1): boolean {
    const groupId =
      typeof nameOrId === 'number'
        ? nameOrId & 0xffff
        : this.groupNameToId.get(nameOrId);
    if (groupId === undefined) return false;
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

  public async load(urlOrData: string | GerrySceneV1): Promise<GerrySceneV1> {
    let scene: GerrySceneV1;
    let resolvedUrl: string | undefined;
    if (typeof urlOrData === 'string') {
      resolvedUrl = resolveAssetUrl(urlOrData, this.hostCtx?.sceneUrl);
      const resp = await fetch(resolvedUrl);
      if (!resp.ok) {
        throw new Error(`Failed to fetch .gscene.json (${resolvedUrl}): HTTP ${resp.status}`);
      }
      scene = (await resp.json()) as GerrySceneV1;
      this.sceneBaseUrl = resolvedUrl;
    } else {
      scene = urlOrData;
      this.sceneBaseUrl = this.hostCtx?.sceneUrl;
    }

    if (!scene || scene.schema !== 'gerry.scene/1') {
      throw new Error(
        `Unsupported .gscene schema '${String((scene as { schema?: unknown })?.schema)}'; expected 'gerry.scene/1'`,
      );
    }

    if (scene.entities && scene.entities.length > 0) {
      validateSceneTopologicalEntities(scene.entities);
    }

    this.sceneData = scene;
    this.groupNameToId.clear();
    this.reverbZones.clear();
    this.entityById.clear();
    this.entitiesByStringTag.clear();
    for (const key of Object.keys(this.loadedCameras)) {
      delete this.loadedCameras[key];
    }
    this.loadedWaypoints = [];

    const ctx = this.hostCtx;
    const baseUrl = this.sceneBaseUrl;

    // 1. Collision GCOL (when invoked dynamically and not pre-committed in runtime-core)
    const gcolRef =
      scene.collision?.gcolUrl ??
      scene.collision?.gcol ??
      scene.collision?.url ??
      scene.collision?.path ??
      scene.collision?.file ??
      scene.gcol;

    if (
      gcolRef &&
      ctx?.sim &&
      (!resolvedUrl || resolvedUrl !== this.gcolAlreadyCommittedForUrl)
    ) {
      const gcolHref = resolveAssetUrl(gcolRef, baseUrl);
      const gcolResp = await fetch(gcolHref);
      if (!gcolResp.ok) {
        throw new Error(`Failed to fetch scene collision ${gcolHref}: HTTP ${gcolResp.status}`);
      }
      const gcolBytes = new Uint8Array(await gcolResp.arrayBuffer());
      if (ctx.setStagedSceneGcolBytes && typeof urlOrData !== 'string') {
        // Check if onBeforeInit hasn't committed yet -> let runtime-core commit cleanly
      }
      if (
        typeof ctx.sim.sim_scene_stage_alloc === 'function' &&
        typeof ctx.sim.sim_scene_commit === 'function'
      ) {
        const ptr = ctx.sim.sim_scene_stage_alloc(gcolBytes.byteLength);
        if (ptr > 0) {
          new Uint8Array(ctx.sim.memory.buffer, ptr, gcolBytes.byteLength).set(gcolBytes);
          const status = ctx.sim.sim_scene_commit(gcolBytes.byteLength);
          if (status !== GcolStatus.Ok) {
            throw new Error(`sim_scene_commit failed for ${gcolHref} (status=${status})`);
          }
          if (resolvedUrl && resolvedUrl !== this.gcolAlreadyCommittedForUrl) {
            ctx.sim.sim_init_configured?.();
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
      await applySceneEnvironment(ctx, scene.environment, baseUrl);
    }

    // 4. Static World Chunks
    if (scene.staticChunks && ctx?.renderer && typeof ctx.renderer.loadStaticWorldChunk === 'function') {
      for (let i = 0; i < scene.staticChunks.length; i++) {
        const chunk = scene.staticChunks[i]!;
        const chunkUrl = resolveAssetUrl(chunk.url, baseUrl);
        const handle = await ctx.renderer.loadStaticWorldChunk(chunkUrl, {
          chunkId: chunk.id ?? `scene_chunk_${i}`,
          castShadow: chunk.castShadow,
          receiveShadow: chunk.receiveShadow,
        });
        if (chunk.materialOverrides) {
          for (const mat of handle.materials) {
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
            if (ov.polygonOffset !== undefined) stdMat.polygonOffset = ov.polygonOffset;
          }
        }
        this.deps.disposables.push(handle);
      }
    }

    // 5. Clustered Dynamic Lights & Projected Decals
    if (scene.lights && ctx?.renderer && typeof ctx.renderer.setDynamicLights === 'function') {
      const convertedLights: DynamicLightDesc[] = scene.lights.map((l) => ({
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
      }));
      ctx.renderer.setDynamicLights(convertedLights);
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
          const t = await fetchImageTexture(resolveAssetUrl(u, baseUrl), srgb);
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
        const mappedDecals: ProjectedDecalDesc[] = decalItems.map((d) => ({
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
        ctx.renderer.setProjectedDecals(mappedDecals);
      }
    }

    // 6. Scene Assets (shapes, VAT, heroes, sounds)
    const sceneSoundIds: Record<string, number> = {};
    let nextSceneShapeId = Object.keys(this.deps.shapeIds).length;
    let nextSceneSoundId = 8 + Object.keys(this.deps.soundIds).length;

    if (scene.assets) {
      if (scene.assets.shapes && ctx) {
        const extraShapes: Array<{ key: string; id: number; spec: ShapeSpec }> = [];
        for (const [k, spec] of Object.entries(scene.assets.shapes)) {
          let id = this.deps.shapeIds[k] as number | undefined;
          if (id === undefined) {
            id = nextSceneShapeId++;
            this.deps.shapeIds[k] = id as ShapeId;
          }
          extraShapes.push({ key: k, id, spec });
        }
        await registerManifestAssets(ctx, extraShapes, baseUrl, this.deps.disposables);
      }

      if (scene.assets.vatArchetypes && ctx) {
        const vats = Array.isArray(scene.assets.vatArchetypes)
          ? scene.assets.vatArchetypes
          : Object.values(scene.assets.vatArchetypes);
        for (let i = 0; i < vats.length; i++) {
          const v = vats[i]!;
          const fallback =
            v.shape && this.deps.shapeIds[v.shape] !== undefined
              ? (this.deps.shapeIds[v.shape] as number)
              : nextSceneShapeId++;
          await registerSceneVatArchetype(ctx, v, fallback, baseUrl, this.deps.disposables);
        }
      }

      if (scene.assets.heroArchetypes && ctx) {
        const heroes = Array.isArray(scene.assets.heroArchetypes)
          ? scene.assets.heroArchetypes
          : Object.values(scene.assets.heroArchetypes);
        for (const h of heroes) {
          await registerSceneHeroArchetype(ctx, h, baseUrl);
        }
      }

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
        await uploadSoundManifestEntries(ctx, soundsToUpload, sceneSoundIds, baseUrl);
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

    // 9. Prefab expansion & Topological Entity Spawning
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
        });
        this.entityById.set(ent.id, body);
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

        if (ent.emitter && typeof ent.emitter === 'object') {
          const sid =
            this.deps.soundIds[ent.emitter.sound] ??
            (sceneSoundIds[ent.emitter.sound] as SoundId | undefined);
          if (sid !== undefined) {
            this.deps.audio.play3d(sid, pos[0], pos[1], pos[2], {
              attach: body,
              bus: ent.emitter.bus ?? 'ambience',
              gain: ent.emitter.gain,
              pitch: ent.emitter.pitch,
              loop: ent.emitter.loop ?? true,
              durationTicks: ent.emitter.durationTicks,
            });
          }
        }
      }
    }

    // 10. Scene Audio Emitters
    if (scene.audio?.emitters) {
      const list = Array.isArray(scene.audio.emitters)
        ? scene.audio.emitters
        : Object.values(scene.audio.emitters);
      for (const em of list) {
        const ref = em.sound ?? em.asset ?? '';
        const sid =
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
                    : undefined);
        if (sid === undefined) continue;
        const attachRef = em.entity ?? em.attach;
        const attachEnt = attachRef ? this.entityById.get(attachRef) : undefined;
        const p = em.position ?? [0, 0, 0];
        this.deps.audio.play3d(sid, p[0], p[1], p[2], {
          ...(attachEnt !== undefined ? { attach: attachEnt } : {}),
          bus: em.bus ?? 'ambience',
          gain: em.gain,
          pitch: em.pitch,
          loop: em.loop ?? true,
          durationTicks: em.durationTicks,
        });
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
