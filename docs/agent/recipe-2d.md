# Recipe: 2D (`dim: 2`) Arena + `nav2d` + Child Turret

## 1. `src/game.ts` (`dim: 2`, `preset2d`, `nav2d`, zero self-hit)

```ts
import { NONE_ENTITY, defineGame, shapes, type Entity, type RayHit } from '@gerry-engine/gameplay';

export default defineGame(
  {
    world: { dim: 2, preset2d: 'topdown', nav: true, ai: true, hierarchy: true, bodyCapacity: 64 },
    shapes: {
      unit: shapes.circle(0.4, { ai: { enabled: true, nav: true } }),
      turretBase: shapes.box2d(0.45, 0.45, { kinematic: true, collisionGroups: { membership: 0x0002, filter: 0x0001 } }),
      turretBarrel: shapes.box2d(0.4, 0.15, { kinematic: true, collisionGroups: { membership: 0x0002, filter: 0x0001 } }),
    },
  },
  (g) => {
    let player: Entity = NONE_ENTITY;
    let base: Entity = NONE_ENTITY;
    const hit: RayHit = { entity: NONE_ENTITY, toi: 0, nx: 0, ny: 0, nz: 0 };

    g.behavior('init', {
      start() {
        g.ai.nav2d.configure(-10, -10, 1.0, 20, 20);
        g.ai.nav2d.setGoal(6, 6);
        player = g.world.spawnBody({ shape: g.shapes.unit, x: -4, y: -4, z: 0 });
        g.ai.agents.set(player, { faction: 1, navSlot: 0 });

        base = g.world.spawnBody({ shape: g.shapes.turretBase, x: 0, y: 0, z: 0 });
        const barrel = g.world.spawnBody({ shape: g.shapes.turretBarrel, x: 0.7, y: 0, z: 0 });
        g.world.setParent(barrel, base, { keepWorldPose: true });
      },
      fixedUpdate() {
        if (player !== NONE_ENTITY) {
          g.world.setVelocity(player, g.input.axis('moveX') * 5, g.input.axis('moveY') * 5, 0);
        }
        if (base !== NONE_ENTITY) {
          // Safe forward raycast: excludes self & hierarchy children + turret group 0x0002
          g.world.raycast(0.95, 0, 0, 1, 0, 0, 15, hit, {
            exclude: base,
            groups: { membership: 0x0001, filter: 0x0001 },
          });
        }
      },
    });
  },
);
```

## 2. Key 2D Notes

- `world.preset2d: 'topdown'` defaults gravity to `[0, 0, 0]` and disables the 3D FPS controller.
- `g.ai.nav2d` maps XY directly (`sample(slot, x, y)` returns `{ status, dx, dy, dir }`).
- For raycasts from a parented turret, offset muzzle outside `turretBase` + filter or `exclude` self/child so `SpatialOracle.assertNoRaycastSelfHit` passes.

## 3. Verify

```powershell
gerry sim src/game.ts --dim 2 --ticks 120 --spatial-check --assert-determinism --json
```
