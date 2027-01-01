# Recipe: Mode A 3D Game + Look-Dev + VFX + Typed RPC

## 1. `src/game.manifest.ts` & `src/game.ts`
```ts
// src/game.manifest.ts
import { cmd, shapes, type GameManifest } from '@gerry-engine/gameplay';
export const GAME_MANIFEST = {
  actions: { toss: { keys: ['KeyG'] } },
  shapes: { crate: shapes.box(0.5, 0.5, 0.5, { material: { materialPreset: 'painted-steel', specularAa: true } }) },
  commands: { setSpeed: cmd<number, number>(), getSpeed: cmd<void, number>() },
  ui: { speed: 0 },
  world: { dim: 3, seed: 1, gravity: [0, -9.81, 0] as const, bodyCapacity: 128 },
} satisfies GameManifest;
// src/game.ts (Worker / Headless safe — zero DOM)
import { defineGame } from '@gerry-engine/gameplay';
import { GAME_MANIFEST } from './game.manifest';
export default defineGame(GAME_MANIFEST, (g) => {
  g.world.addStaticBox({ x: 0, y: -0.5, z: 0, hx: 20, hy: 0.5, hz: 20 });
  let speed = 12;
  g.commands.on('setSpeed', (v) => ((speed = v), (g.ui.state.speed = v), speed));
  g.commands.on('getSpeed', () => speed);
  g.behavior('init', {
    start() {
      g.scene.applyLookPreset('golden-hour');
      g.ui.state.speed = speed;
      g.world.spawnBody({ shape: g.shapes.crate, x: 0, y: 1, z: -4 });
    },
    update() {
      if (!g.input.pressed(g.actions.toss)) return;
      const { x, y, z, fx, fy, fz } = g.camera.pose;
      g.world.spawnBody({ shape: g.shapes.crate, x: x + fx * 2, y: y + fy * 2, z: z + fz * 2, vx: fx * speed, vy: fy * speed + 3, vz: fz * speed });
      g.vfx.burst({ preset: 'spark', position: [x + fx * 2, y + fy * 2, z + fz * 2] });
    },
  });
});
```

## 2. `src/game.worker.ts` & `src/main.ts` (Mode A)
```ts
// src/game.worker.ts
import { hostGameWorker } from '@gerry-engine/gameplay/worker';
hostGameWorker(() => import('./game'));
// src/main.ts (never statically import ./game or three)
import { GAME_MANIFEST } from './game.manifest';
const { createGame } = await import('@gerry-engine/gameplay');
const game = await createGame({
  canvas: document.getElementById('engine-canvas') as HTMLCanvasElement,
  manifest: GAME_MANIFEST,
  game: () => import('./game'),
  worker: () => new Worker(new URL('./game.worker.ts', import.meta.url), { type: 'module' }),
});
await game.call('setSpeed', 18);
```

## 3. Verify
```powershell
gerry sim src/game.ts --ticks 120 --spatial-check --assert-determinism --json; pnpm build; gerry doctor --bundle dist --json
```
