import {
  GAME_MAX_COHORTS,
  GAME_MAX_DYNAMIC_SHAPES,
  GAME_NONE_ENTITY,
  GAME_UI_SLOTS,
} from '@gerry-engine/abi';
import {
  CUSTOM_ACTION_MIN_BIT,
  type KeybindRegistry,
} from '@gerry-engine/platform-input';

const MIN_USER_ASSET_ID = 8;
import type {
  ActionId,
  BehaviorFactory,
  CommandDef,
  Entity,
  GameContext,
  GameDefinition,
  GameManifest,
  PolishConfig,
  ShapeId,
  ShapeSpec,
  SoundId,
} from './types';

export const NONE_ENTITY: Entity = GAME_NONE_ENTITY as Entity;

const FROZEN_CMD_MARKER = Object.freeze({}) as CommandDef<any, any>;

/**
 * Zero-overhead phantom command descriptor for `manifest.commands`.
 * Encodes `TPayload` and `TResult` purely at the TypeScript type level.
 */
export function cmd<TPayload = void, TResult = void>(): CommandDef<TPayload, TResult> {
  return FROZEN_CMD_MARKER as CommandDef<TPayload, TResult>;
}

/** Declarative collider & material builders (`box`, `sphere`, `capsule`, `light`, `box2d`, `circle`). */
export const shapes = {
  box(
    hx: number,
    hy: number,
    hz: number,
    opts?: Partial<Omit<ShapeSpec, 'kind' | 'dims'>>,
  ): ShapeSpec {
    return {
      kind: 'box',
      dims: [hx, hy, hz],
      ...opts,
    };
  },
  sphere(
    r: number,
    opts?: Partial<Omit<ShapeSpec, 'kind' | 'dims'>>,
  ): ShapeSpec {
    return {
      kind: 'sphere',
      dims: [r, r, r],
      ...opts,
    };
  },
  capsule(
    halfHeight: number,
    r: number,
    opts?: Partial<Omit<ShapeSpec, 'kind' | 'dims'>>,
  ): ShapeSpec {
    return {
      kind: 'capsule',
      dims: [r, halfHeight, r],
      ...opts,
    };
  },
  light(
    opts?: Partial<Omit<ShapeSpec, 'kind'>>,
  ): ShapeSpec {
    return {
      dims: [0.25, 0.25, 0.25],
      density: 1.0,
      ...opts,
      kind: 'light',
    };
  },
  /** 2D box collider builder (`hx`, `hy` half-extents in meters; `hz` defaults to `0.5`). */
  box2d(
    hx: number,
    hy: number,
    opts?: Partial<Omit<ShapeSpec, 'kind' | 'dims'>>,
  ): ShapeSpec {
    return {
      kind: 'box',
      dims: [hx, hy, 0.5],
      ...opts,
    };
  },
  /** 2D circle collider builder (`r` radius in meters). */
  circle(
    r: number,
    opts?: Partial<Omit<ShapeSpec, 'kind' | 'dims'>>,
  ): ShapeSpec {
    return {
      kind: 'sphere',
      dims: [r, r, r],
      ...opts,
    };
  },
} as const;

export function defineBehavior<M extends GameManifest = GameManifest>(
  name: string,
  make: (g: GameContext<M>) => ReturnType<BehaviorFactory<M>>,
): BehaviorFactory<M> {
  const fn: BehaviorFactory<M> = (g) => make(g);
  fn.behaviorName = name;
  return fn;
}

export function defineGame<const M extends GameManifest>(
  manifest: M,
  setup: (g: GameContext<M>) => void,
): GameDefinition<M> {
  return { manifest, setup };
}

export interface ResolvedManifestTables {
  readonly shapeList: ReadonlyArray<{ readonly key: string; readonly id: ShapeId; readonly spec: ShapeSpec }>;
  readonly shapeIds: Record<string, ShapeId>;
  readonly actionIds: Record<string, ActionId>;
  readonly soundIds: Record<string, SoundId>;
  readonly uiSlots: Record<string, number>;
  readonly animCohortFirst?: number;
  readonly animCohortCount?: number;
}

function allocNextFreeId(used: Set<number>, start = 0, limit = Number.MAX_SAFE_INTEGER): number {
  for (let candidate = start; candidate < limit; candidate++) {
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  for (let candidate = 0; candidate < start && candidate < limit; candidate++) {
    if (!used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  return start % Math.max(1, limit);
}

function findContiguousFreeRun(used: Set<number>, count: number, minStart: number, limit: number): number | null {
  if (count <= 0) return null;
  for (let start = Math.max(0, minStart); start + count <= limit; start++) {
    let ok = true;
    for (let k = 0; k < count; k++) {
      if (used.has(start + k)) {
        ok = false;
        break;
      }
    }
    if (ok) return start;
  }
  for (let start = 0; start < minStart && start + count <= limit; start++) {
    let ok = true;
    for (let k = 0; k < count; k++) {
      if (used.has(start + k)) {
        ok = false;
        break;
      }
    }
    if (ok) return start;
  }
  return null;
}

/**
 * Validates and deterministically maps a `GameManifest` onto Wasm shape/action/sound/UI slot IDs.
 */
export function resolveManifestTables(
  manifest: GameManifest,
  keybinds?: KeybindRegistry,
): ResolvedManifestTables {
  const shapeList: Array<{ key: string; id: ShapeId; spec: ShapeSpec }> = [];
  const shapeIds: Record<string, ShapeId> = {};
  let animCohortFirst: number | undefined = manifest.world?.animCohortFirst;
  let animCohortCount: number | undefined = manifest.world?.animCohortCount;

  if (manifest.shapes) {
    const entries = Object.entries(manifest.shapes);
    if (entries.length > GAME_MAX_DYNAMIC_SHAPES) {
      throw new RangeError(
        `Manifest defines ${entries.length} shapes, exceeding GAME_MAX_DYNAMIC_SHAPES (${GAME_MAX_DYNAMIC_SHAPES})`,
      );
    }

    const usedBuckets = new Set<number>();
    const usedMeshIds = new Set<number>();
    const usedMaterialIds = new Set<number>();

    const indexed = entries.map(([key, spec], idx) => {
      const id = idx as ShapeId;
      shapeIds[key] = id;
      if (spec.cohortBucket !== undefined) {
        usedBuckets.add(spec.cohortBucket & (GAME_MAX_COHORTS - 1));
      }
      if (spec.meshId !== undefined) {
        usedMeshIds.add(spec.meshId >>> 0);
      }
      if (spec.materialId !== undefined) {
        usedMaterialIds.add(spec.materialId >>> 0);
      }
      return { key, id, spec };
    });

    const nonAnimSorted = indexed
      .filter((item) => !item.spec.animated)
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const animSorted = indexed
      .filter((item) => Boolean(item.spec.animated))
      .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    const assignedBuckets = new Array<number>(entries.length);
    const assignedMeshIds = new Array<number>(entries.length);
    const assignedMaterialIds = new Array<number>(entries.length);

    let maxNonAnimBucket = -1;
    for (const item of nonAnimSorted) {
      const idx = item.id as number;
      const bucket =
        item.spec.cohortBucket !== undefined
          ? item.spec.cohortBucket & (GAME_MAX_COHORTS - 1)
          : allocNextFreeId(usedBuckets, 0, GAME_MAX_COHORTS);
      assignedBuckets[idx] = bucket;
      if (bucket > maxNonAnimBucket) maxNonAnimBucket = bucket;
    }

    const omittedAnim = animSorted.filter((item) => item.spec.cohortBucket === undefined);
    const contiguousTailStart = findContiguousFreeRun(
      usedBuckets,
      omittedAnim.length,
      maxNonAnimBucket + 1,
      GAME_MAX_COHORTS,
    );
    if (contiguousTailStart !== null) {
      for (let k = 0; k < omittedAnim.length; k++) {
        const bucket = contiguousTailStart + k;
        usedBuckets.add(bucket);
        assignedBuckets[omittedAnim[k]!.id as number] = bucket;
      }
    } else {
      for (const item of omittedAnim) {
        assignedBuckets[item.id as number] = allocNextFreeId(
          usedBuckets,
          Math.max(0, maxNonAnimBucket + 1),
          GAME_MAX_COHORTS,
        );
      }
    }

    for (const item of animSorted) {
      const idx = item.id as number;
      if (item.spec.cohortBucket !== undefined) {
        assignedBuckets[idx] = item.spec.cohortBucket & (GAME_MAX_COHORTS - 1);
      }
    }

    for (const item of nonAnimSorted) {
      const idx = item.id as number;
      assignedMeshIds[idx] =
        item.spec.meshId !== undefined ? item.spec.meshId : allocNextFreeId(usedMeshIds);
      assignedMaterialIds[idx] =
        item.spec.materialId !== undefined
          ? item.spec.materialId
          : allocNextFreeId(usedMaterialIds);
    }
    for (const item of animSorted) {
      const idx = item.id as number;
      assignedMeshIds[idx] =
        item.spec.meshId !== undefined ? item.spec.meshId : allocNextFreeId(usedMeshIds);
      assignedMaterialIds[idx] =
        item.spec.materialId !== undefined
          ? item.spec.materialId
          : allocNextFreeId(usedMaterialIds);
    }

    let minAnim: number = GAME_MAX_COHORTS;
    let maxAnim = -1;
    for (const item of animSorted) {
      const bucket = assignedBuckets[item.id as number]!;
      if (bucket < minAnim) minAnim = bucket;
      if (bucket > maxAnim) maxAnim = bucket;
    }
    if (animSorted.length > 0) {
      if (animCohortFirst === undefined) animCohortFirst = minAnim;
      if (animCohortCount === undefined) animCohortCount = maxAnim - minAnim + 1;
    } else if (manifest.world?.anim) {
      if (animCohortFirst === undefined) animCohortFirst = GAME_MAX_COHORTS - 1;
      if (animCohortCount === undefined) animCohortCount = 1;
    } else {
      if (animCohortFirst === undefined) animCohortFirst = 0;
      if (animCohortCount === undefined) animCohortCount = 0;
    }

    for (let i = 0; i < indexed.length; i++) {
      const { key, id, spec } = indexed[i]!;
      const resolvedSpec: ShapeSpec =
        spec.cohortBucket !== undefined &&
        spec.meshId !== undefined &&
        spec.materialId !== undefined
          ? spec
          : {
              ...spec,
              cohortBucket: assignedBuckets[i]!,
              meshId: assignedMeshIds[i]!,
              materialId: assignedMaterialIds[i]!,
            };
      shapeList.push({ key, id, spec: resolvedSpec });
    }
  }

  const actionIds: Record<string, ActionId> = {};
  if (manifest.actions) {
    let nextFallbackBit = CUSTOM_ACTION_MIN_BIT;
    for (const [key, spec] of Object.entries(manifest.actions)) {
      if (keybinds) {
        actionIds[key] = keybinds.registerAction(key, spec) as ActionId;
      } else {
        if (nextFallbackBit > 63) {
          throw new RangeError('Exhausted custom action bits (22..63)');
        }
        actionIds[key] = nextFallbackBit as ActionId;
        nextFallbackBit += 1;
      }
    }
  }

  const soundIds: Record<string, SoundId> = {};
  if (manifest.sounds) {
    let nextAssetId = MIN_USER_ASSET_ID;
    for (const key of Object.keys(manifest.sounds)) {
      if (nextAssetId > 511) {
        throw new RangeError('Exhausted user AudioAsset slots (8..511)');
      }
      soundIds[key] = nextAssetId as SoundId;
      nextAssetId += 1;
    }
  }

  const uiSlots: Record<string, number> = {};
  if (manifest.ui) {
    const usedSlots = new Set<number>();
    for (const [key, slot] of Object.entries(manifest.ui)) {
      if (!Number.isInteger(slot) || slot < 0 || slot >= GAME_UI_SLOTS) {
        throw new RangeError(
          `Manifest ui["${key}"] slot (${slot}) out of range 0..${GAME_UI_SLOTS - 1}`,
        );
      }
      if (usedSlots.has(slot)) {
        throw new Error(`Duplicate manifest ui slot index ${slot} for key "${key}"`);
      }
      usedSlots.add(slot);
      uiSlots[key] = slot;
    }
  }

  return {
    shapeList,
    shapeIds,
    actionIds,
    soundIds,
    uiSlots,
    animCohortFirst,
    animCohortCount,
  };
}

function normalizeVfxPrewarmFlag(raw: unknown): boolean | undefined {
  if (raw === undefined || raw === 'auto') return undefined;
  return Boolean(raw);
}

/**
 * Counts manifest-declared VFX presets/emitters so `'auto'` `vfxPrewarm` activates only
 * when VFX are actually declared or spawned.
 */
export function resolveManifestVfxCount(vfx: GameManifest['vfx']): number {
  if (vfx === undefined || vfx === null || vfx === false) return 0;
  if (vfx === true) return 1;
  if (typeof vfx === 'number') {
    return Number.isFinite(vfx) && vfx > 0 ? Math.floor(vfx) : 0;
  }
  if (Array.isArray(vfx)) {
    return vfx.length;
  }
  if (typeof vfx === 'object') {
    const rec = vfx as Record<string, unknown>;
    if (rec.enabled === false) return 0;
    const keys = Object.keys(rec);
    if (keys.length === 1 && keys[0] === 'prewarm' && rec.prewarm === false) {
      return 0;
    }
    return keys.length;
  }
  return 0;
}

/**
 * Merges manifest `polish` / `vfx` defaults with runtime `CreateGameOptions` overrides
 * without importing DOM or Three.js dependencies.
 */
export function mergePolishConfigs(
  manifest?: GameManifest,
  overridePolish?: PolishConfig,
  overrideLockCull?: boolean,
): PolishConfig | undefined {
  const mPolish = manifest?.polish;
  const oPolish = overridePolish;
  const vfxCount = resolveManifestVfxCount(manifest?.vfx);
  if (!mPolish && !oPolish && vfxCount === 0 && overrideLockCull === undefined) {
    return undefined;
  }

  const resolvedVfxPrewarm =
    normalizeVfxPrewarmFlag(oPolish?.vfxPrewarm) ??
    normalizeVfxPrewarmFlag(mPolish?.vfxPrewarm);
  const resolvedDeclaredVfxCount =
    oPolish?.declaredVfxCount ??
    mPolish?.declaredVfxCount ??
    (resolvedVfxPrewarm === undefined && vfxCount > 0 ? vfxCount : undefined);

  const mergedGovernor =
    mPolish?.governor || oPolish?.governor
      ? {
          ...mPolish?.governor,
          ...oPolish?.governor,
        }
      : undefined;

  const combined: Record<string, unknown> = {
    ...mPolish,
    ...oPolish,
  };
  delete combined.vfxPrewarm;
  if (resolvedVfxPrewarm !== undefined) {
    combined.vfxPrewarm = resolvedVfxPrewarm;
  }
  if (resolvedDeclaredVfxCount !== undefined) {
    combined.declaredVfxCount = resolvedDeclaredVfxCount;
  }
  if (mergedGovernor !== undefined) {
    combined.governor = mergedGovernor;
  }
  if (overrideLockCull !== undefined) {
    combined.lockCull = Boolean(overrideLockCull);
  }
  return combined as PolishConfig;
}
