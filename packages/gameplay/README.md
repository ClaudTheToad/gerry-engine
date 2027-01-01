# `@gerry-engine/gameplay`

High-level zero-GC TypeScript gameplay authoring SDK for Gerry Engine `v0.6.6` (`defineGame`, `defineBehavior`, `shapes`, `cmd`, `createGame`, `hostGameWorker`, ABI `0x0004_0000`).

## Entrypoints

- **`@gerry-engine/gameplay`**: `defineGame`, `defineBehavior`, `shapes`, `cmd`, `createGame`, `NONE_ENTITY`, `LOOK_PRESET_NAMES`, diagnostics (`GerrySdkError`), plus AI/nav ABI enums (`AiBrainKind`, `AiQualityTier`, `AiRelation`, `AiTacticalQueryKind`, etc.).
- **`@gerry-engine/gameplay/worker`**: `hostGameWorker()` for hosting `defineGame()` definitions inside a Mode A Dedicated Worker (`OffscreenCanvas` + `SharedArrayBuffer`) via unified `attachEngineWorkerSession`.
- **`@gerry-engine/gameplay/headless`**: `createHeadlessGame()` (`HeadlessGameSession`, `SpatialOracle`, `gerry.trace/1`, `audioProof`) for deterministic Node simulation & CI verification without a browser.
- **`@gerry-engine/gameplay/scene`**: `GameplayScene`, `unpackGameplaySceneBundle`, and `SceneBundleAssetResolver` for `gerry.scene/1` (`.gscene.json`) and prototype-pollution-hardened `.gscnb` (`gerry.gscene.bin/1`) containers.
- **`@gerry-engine/gameplay/unstable`**: Low-level bridge internals (`createGameplayHost`, `GameCommandRingEncoder`, `GameplayWorld`, `GameplayAudio`, `GameplayAi`, `EntityHandlePool`, `WasmMemoryViews`).

## Key Gameplay Facades (`g.*`)

- **`g.vfx`**: Zero-Three particle & ribbon facade (`burst`, `spawnEmitter`, `setEmitterPosition`, `stopEmitter`, `attachTrail`, `spawnTrail`, `pushTrailPoint`, `detachTrail`, `clear`) with deterministic PRNG and `spark | smoke | flame | shockwave | muzzle | debris` presets.
- **`g.scene`**: `load` (`.gscene.json` or `.gscnb`), `applyLookPreset`, `setLook`, `getLook`, `setGroup`, `setReverbZone`, `emitterVoice(id)`, `setLights`, `setDecals`, `setNodePose`, `setNodeOffset`, `getChunkLodUrls`, `streamChunkLod` (`2Q-SIEVE!` lazy LOD streaming), `entity`, `entitiesByTag`.
- **`g.audio`**: `play3d`, `play2d`, `stop`, `setBusGain`, `setBusLpf(bus, cutoffHz, smoothMs?)`, `setReverbParams`, `getVoiceOcclusion`, and `g.audio.builtin` (`rifleShot`, `ricochet`, `footstep`, `explosion`, `ping`, `dialogue`, `music`, `ambience`).
- **`g.world` / `g.ai` / `g.input` / `g.camera` / `g.commands` / `g.ui`**: Rapier 2D/3D bodies, ray/shape casts, joints, character controller, `NavWorld` + `AiWorld` (`nav`, `nav2d`, `factions`, `targets`, `agents`, `defs`, `noise`, `tactical`, `budget`, `debug`, `events`), typed Mode A RPC (`cmd()` / `g.commands.on()`), and UI state slots.
- **`GameHandle` (Main Thread)**: `send`, `call`, `readUiState`, `getMetrics`, `requestMetrics` (`frameP50/95/99Ms`, `gpuP95Ms`, `hitchCount`, `totalDrawCalls`, `polish*`), `requestNavSnapshot`, `requestAiSnapshot`, `readWorldStateHash`, `setLockCull`, `getLockCull`, `setLook`, `applyLookPreset`, `getLook`, `setGtaoEnabled`, `setDynamicLights`, `setProjectedDecals`, `setNavDebug`, `setDebugDraw`, `setPaused`, `toggleHud`, `inspector`, `triggerDualRumble`, `setDualSenseTriggers`, and `dispose`.

Licensed under `MIT`. See [`LICENSE`](../../LICENSE) and [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).
