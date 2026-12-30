# Reference: 2D (`dim: 2`) Gameplay, `nav2d` & Child Hierarchy

## World & Shape Setup

- Set `world: { dim: 2, preset2d: 'topdown' | 'platformer', nav: true, ai: true, hierarchy: true }`.
- `preset2d: 'topdown'` defaults gravity to `[0, 0, 0]` and disables the 3D FPS controller.
- Use 2D shapes: `shapes.circle(radius, opts)` and `shapes.box2d(hx, hy, opts)`.
- Keep bodies on `z = 0` and apply 2D motion with `setVelocity(e, vx, vy, 0)`.

## `g.ai.nav2d` XY Coordinate API

- `g.ai.nav2d.configure(originX, originY, cellM, w, h)` configures the XY grid.
- `g.ai.nav2d.setGoal(x, y, slot?, flags?)`, `assign(entity, slot, speed)`, `stampCircle(cx, cy, r, cost, id?)`.
- Connectivity & sampling: `areConnected(x0, y0, x1, y1)` and `sample(slot, x, y)` returning `{ status, dx, dy, dir }`.

## Parented Hierarchies & Raycast Self-Hit (`GE_ORACLE_RAYCAST_SELF_HIT`)

- Attach child parts via `g.world.setParent(child, parent, { keepWorldPose: true })`.
- When raycasting from a parented turret or unit, offset the ray origin outside the parent/child collider bounds AND pass `{ exclude: base, groups: { membership, filter } }` so `SpatialOracle.assertNoRaycastSelfHit` passes cleanly.

## Verify

```powershell
gerry sim src/game.ts --dim 2 --ticks 120 --spatial-check --assert-determinism --json
```
