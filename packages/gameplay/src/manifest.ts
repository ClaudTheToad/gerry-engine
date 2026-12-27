import {
  GAME_MAX_DYNAMIC_SHAPES,
  GAME_NONE_ENTITY,
  GAME_UI_SLOTS,
} from '@gerry-engine/abi';
import { MIN_USER_ASSET_ID } from '@gerry-engine/audio-host';
import {
  CUSTOM_ACTION_MIN_BIT,
  type KeybindRegistry,
} from '@gerry-engine/platform-input';
import type {
  ActionId,
  BehaviorFactory,
  Entity,
  GameContext,
  GameDefinition,
  GameManifest,
  ShapeId,
  ShapeSpec,
  SoundId,
} from './types';

export const NONE_ENTITY: Entity = GAME_NONE_ENTITY as Entity;

/** Declarative collider & material builders (`box`, `sphere`, `capsule`, `light`). */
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

  if (manifest.shapes) {
    const entries = Object.entries(manifest.shapes);
    if (entries.length > GAME_MAX_DYNAMIC_SHAPES) {
      throw new RangeError(
        `Manifest defines ${entries.length} shapes, exceeding GAME_MAX_DYNAMIC_SHAPES (${GAME_MAX_DYNAMIC_SHAPES})`,
      );
    }
    for (let i = 0; i < entries.length; i++) {
      const [key, spec] = entries[i]!;
      const id = i as ShapeId;
      shapeIds[key] = id;
      shapeList.push({ key, id, spec });
    }
  }

  const actionIds: Record<string, ActionId> = {};
  if (manifest.actions) {
    let nextFallbackBit = CUSTOM_ACTION_MIN_BIT;
    for (const [key, spec] of Object.entries(manifest.actions)) {
      if (keybinds) {
        actionIds[key] = keybinds.registerAction(key, spec.keys ?? []) as ActionId;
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
  };
}
