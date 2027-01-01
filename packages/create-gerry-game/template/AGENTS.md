# {{PROJECT_NAME}} — Gerry Engine v0.6.2 Agent Guide

Mode: `{{MODE}}` (`dim: {{SIM_DIM}}`). Keep `@gerry-engine/*` and `gerry.lock.json` synced via `{{PM_EXEC}} gerry upgrade`.

## Game Authoring Rules (`src/game.ts` & Scenes)

- **Worker / Headless Purity (`GE_E012`)**: `src/game.ts` runs inside a Dedicated Worker (Mode A) and headless Node (`gerry sim`). Never touch `window`, `document`, or DOM APIs inside `defineGame()`.
- **`setup()` vs `behavior('init', { start() })` (`GE_E003`/`GE_E004`)**:
  - Inside `setup(g)`: only call `g.world.addStaticBox(...)`, `g.commands.on(...)`, `g.behavior(...)`, and `g.use(...)`.
  - Inside `g.behavior('init', { start() { ... } })`: call `g.world.spawnBody(...)`, `g.camera.*`, `g.ai.*`, `g.audio.*`, `g.vfx.*`, `g.scene.applyLookPreset(...)`, and `g.scene.load(...)`.
- **v0.6.1 Look-Dev, Surface Quality & VFX**: Switch presets (`foundry-breach`, `golden-hour`, `alpine-daylight`, `overcast-noir`, `neon-cyber`, `studio-clean`) via `g.scene.applyLookPreset('{{LOOK_PRESET}}')`, `g.scene.setLook(...)`, or `.gscene.json` `environment.preset`. Use zero-fetch `material: { materialPreset, antiTiling: 'hex', specularAa: true }` on `shapes.*` and trigger particles/ribbons via `g.vfx`.
- **Typed RPC (`commands`)**: Declare `commands: { myCmd: cmd<Payload, Result>() }` in `defineGame()`, handle via `g.commands.on('myCmd', fn)` in `setup(g)`, and invoke from UI via `game.send('myCmd', payload)` or `await game.call('myCmd', payload)`.
- **`BodyDesc.scale` Visual-Only (`GE_E009`)**: `BodyDesc.scale` scales the rendered instance only and does NOT rescale Rapier collider `dims`. Size `shapes.*` dims for `scale = 1`, define a dedicated shape, or set `allowVisualScaleMismatch: true`.
- **2D XY Navigation**: In `dim: 2` (`mode: 2d`), use `g.ai.nav2d` (`configure`, `setGoal`, `addGoal`, `stampCircle`, `areConnected`, `sample`) in XY coordinates alongside `shapes.box2d` / `shapes.circle` and `world.preset2d`.
- **Scene Schema**: Set `"$schema": "./node_modules/@gerry-engine/cli/schemas/gerry-scene.v1.schema.json"` in `.gscene.json` files (use `../node_modules/...` under `assets/`).

## Mode A Subpath Imports (Eager Main Entry <= 160 KiB, Zero Three.js)

- Main thread (`src/main.ts`): lazy `await import('@gerry-engine/gameplay')` with `game: () => import('./game')`, or subpath imports `@gerry-engine/runtime/flags`, `@gerry-engine/runtime/bootstrap`, `@gerry-engine/runtime/inspector`, `@gerry-engine/runtime/look`.
- Worker (`src/game.worker.ts`): `@gerry-engine/gameplay/worker` (`hostGameWorker(game)`).
- Headless tests: `@gerry-engine/gameplay/headless` (`createHeadlessGame`).

## CLI Verification (`--json` Envelope)

- `{{PM_EXEC}} gerry cook scene assets/level.gscene.json --bundle public/scenes/level.gscnb --json`
- `{{PM_EXEC}} gerry inspect public/scenes/level.gscnb --strict --json`
- `{{PM_EXEC}} gerry sim src/game.ts --ticks 300 --assert-determinism --spatial-check --json`
- `{{PM_EXEC}} gerry doctor --bundle dist --json` (pnpm 10 passes flags directly without `--`)
