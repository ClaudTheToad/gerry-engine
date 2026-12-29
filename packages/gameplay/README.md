# `@gerry-engine/gameplay`

High-level zero-GC TypeScript gameplay authoring SDK for Gerry Engine (`defineGame`, `defineBehavior`, `shapes`, `createGame`, `hostGameWorker`).

## Entrypoints

- **`@gerry-engine/gameplay`**: `defineGame`, `defineBehavior`, `shapes`, `createGame`, `NONE_ENTITY`, plus AI/nav ABI enums (`AiBrainKind`, `AiQualityTier`, `AiRelation`, `AiTacticalQueryKind`, etc.).
- **`@gerry-engine/gameplay/worker`**: `hostGameWorker()` for hosting `defineGame()` definitions inside a Mode A Dedicated Worker (`OffscreenCanvas` + `SharedArrayBuffer`).
- **`@gerry-engine/gameplay/scene`**: `GameplayScene`, `unpackGameplaySceneBundle`, and `SceneBundleAssetResolver` for `gerry.scene/1` (`.gscene.json`) and single-fetch `.gscnb` (`gerry.gscene.bin/1`) containers.
- **`@gerry-engine/gameplay/unstable`**: Low-level bridge internals (`createGameplayHost`, `GameCommandRingEncoder`, `GameplayWorld`, `GameplayAudio`, `GameplayAi`, `EntityHandlePool`, `WasmMemoryViews`).

## Key Gameplay Facades (`g.*`)

- **`g.audio`**: `play3d`, `play2d`, `stop`, `setBusGain`, `setBusLpf(bus, cutoffHz, smoothMs?)`, `setReverbParams`, `getVoiceOcclusion`, and `g.audio.builtin` (`rifleShot`, `ricochet`, `footstep`, `explosion`, `ping`, `dialogue`, `music`, `ambience`).
- **`g.scene`**: `load` (`.gscene.json` URL/object or `.gscnb` URL/`ArrayBuffer`/`Uint8Array`), `setGroup`, `setReverbZone`, `emitterVoice(id)`, `setLights(lights)`, `setDecals(decals)`, `setNodePose`, `setNodeOffset`, `entity`, `entitiesByTag`.
- **`g.world` / `g.ai` / `g.input` / `g.camera` / `g.ui`**: Rapier 2D/3D bodies, ray/shape casts, joints, character controller, `NavWorld` + `AiWorld` (`nav`, `factions`, `targets`, `agents`, `defs`, `noise`, `tactical`, `budget`, `debug`, `events`), action latches, and UI state slots.
- **`GameHandle` (Main Thread)**: `readUiState`, `requestMetrics`, `requestNavSnapshot`, `requestAiSnapshot`, `readWorldStateHash`, `setGtaoEnabled`, `setDynamicLights`, `setProjectedDecals`, `setNavDebug`, `setDebugDraw`, `setPaused`, `toggleHud`, `inspector`, `triggerDualRumble`, `setDualSenseTriggers`, and `dispose`.

Dual-licensed under `Apache-2.0 OR MIT`. See `LICENSE-APACHE`, `LICENSE-MIT`, and `THIRD_PARTY_NOTICES.md`.
