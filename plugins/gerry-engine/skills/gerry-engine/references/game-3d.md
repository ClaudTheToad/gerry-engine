# Reference: Mode A 3D Gameplay, Worker RPC & Physics Scale

## Mode A Architecture (`<= 160 KiB` Eager Cap)

- Keep `src/main.ts` free of static `three` or `./game` imports; dynamically import `@gerry-engine/gameplay` and spawn the worker from `src/game.worker.ts`.
- Keep `src/game.manifest.ts` shared between main thread and worker so `actions`, `shapes`, `commands`, `ui`, and `world` register eagerly without `GE_E001`/`GE_E002`.
- Use split subpaths (`@gerry-engine/runtime/{flags,bootstrap,inspector}`, `@gerry-engine/audio-host/{uploader,gate,worklet-entry}`, `@gerry-engine/gameplay/{worker,headless}`).
- Keep `defineGame()` strictly DOM-free (`GE_E012`): never reference `window` or `document` inside gameplay code.

## `setup(g)` vs `g.behavior('init', { start() })`

- `setup(g)` runs BEFORE world initialization: register `g.world.addStaticBox(...)` (`GE_E004` if called later), `g.commands.on(...)`, and `g.behavior(...)`.
- `g.behavior('init', { start() })` runs AFTER world init: call `g.world.spawnBody(...)`, `g.ai.nav.*`, `g.scene.load(...)`, and `g.audio.play3d(...)` here (`GE_E003` if called in `setup()`).

## Typed Commands (`cmd` + `game.send` / `game.call`)

- Declare in manifest: `commands: { setSpeed: cmd<number, number>() }`.
- Handle in `setup(g)`: `g.commands.on('setSpeed', (v) => { ...; return v; })`.
- Invoke from `GameHandle` or `HeadlessGameSession`: `game.send('setSpeed', 12)` or `await game.call('setSpeed', 12)`.

## `BodyDesc.scale` Visual-Only Invariant (`GE_E009`)

- `BodyDesc.scale` scales ONLY render `posScale.w` and does NOT rescale Rapier collider `dims`.
- Size `shapes.*` `dims` for `scale = 1` (or pass `allowVisualScaleMismatch: true` only when intentional).

## Verify

```powershell
gerry sim src/game.ts --ticks 300 --spatial-check --assert-determinism --json
pnpm build; gerry doctor --bundle dist --json
```
