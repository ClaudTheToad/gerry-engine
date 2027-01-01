# Gerry Engine v0.6.6 API Cheatsheet

Generated mechanically from `packages/gameplay/src/types.ts` and `packages/cli/src/index.mjs`. Do not edit by hand.

## Package Entrypoints & Exports

- `@gerry-engine/gameplay`: `AI_NO_TILED_GOAL`, `AI_TUNE_FLAG_BT_TREE`, `AI_TUNE_FLAG_NAV_SLOT`, `AI_TUNE_FLAG_ORCA_HORIZON`, `AI_TUNE_FLAG_PERSONALITY`, `AI_TUNE_FLAG_ROLE`, `AI_TUNE_FLAG_TILED_GOAL`, `AiBrainKind`, `AiBudgetWord`, `AiDefField`, `AiInfluenceLayer`, `AiQualityTier`, `AiRelation`, `AiRoleCode`, `AiTacticalQueryKind`, `GerrySdkError`, `LOOK_PRESET_NAMES`, `NONE_ENTITY`, `cmd`, `createGame`, `defineBehavior`, `defineGame`, `packAiAgentExtWord`, `packAiAgentWord`, `resolveStrictMode`, `shapes`, `suggestClosestKey`
- `@gerry-engine/gameplay/worker`: `hostGameWorker`
- `@gerry-engine/gameplay/headless`: `GerrySdkError`, `RecordingAudioTransport`, `createHeadlessGame`, `createReplayTrace`, `createSpatialOracle`, `normalizeReplayTrace`, `verifyDeterminism`
- `@gerry-engine/runtime/{flags,bootstrap,inspector,look,bugreport,errors}`, `@gerry-engine/renderer-webgpu/look`, `@gerry-engine/ui-layer/{loading-curtain,error-banner}`, `@gerry-engine/audio-host/{host,uploader,gate,worklet-entry}`

## Manifest & Scene Descriptor Fields

- `GameManifest`: actions?, budget?, commands?, polish?, shapes?, sounds?, ui?, vfx?, world?
- `WorldOptions`: ai?, anim?, animChunkBase?, animCohortCount?, animCohortFirst?, bodyCapacity?, builtinPlayer?, difficulty?, dim?, gravity?, hierarchy?, lightCapacity?, nav?, preset2d?, quality?, seed?, stressDemo?, tiledNav?
- `ShapeSpec`: ai?, allowVisualScaleMismatch?, animated?, ccd?, cohortBucket?, collisionGroups?, density?, dims, friction?, kind, kinematic?, lockRot?, lockTransY?, material?, materialId?, mesh?, meshId?, physMaterial?, restitution?, sensor?
- `ShapeMaterialSpec`: albedoMapUrl?, antiTiling?, castShadow?, cavityAoStrength?, color?, curvatureWear?, curvatureWearStrength?, diffuseRoughness?, dissolveScale?, emissive?, emissiveIntensity?, emissiveMapUrl?, fxMode?, macroBreakup?, materialPreset?, metalness?, microDetail?, microDetailScale?, microDetailStrength?, normalMapUrl?, normalScale?, ormMapUrl?, receiveShadow?, roughness?, specularAa?, unlit? (`materialPreset`, `antiTiling`, `specularAa`)
- `BodyDesc`: allowVisualScaleMismatch?, angularDamping?, ccd?, collisionEvents?, collisionGroups?, gravityScale?, kinematic?, linearDamping?, lockRot?, lockTransY?, qw?, qx?, qy?, qz?, renderable?, scale?, sensor?, shape, sleeping?, tags?, vx?, vy?, vz?, x, y, z *(note: `scale` is visual-only; does NOT scale collider `dims`)*
- `BodyConfigOptions`: angularDamping?, ccd?, collisionGroups?, dynamic?, gravityScale?, kinematic?, linearDamping?, lockRot?, lockTransY?, sensor?, wake?
- `CreateGameOptions`: aiQuality?, autoLockOnCanvasClick?, canvas, dim?, enableIndirectCulling?, game, indirectCullingMinInstances?, inspector?, loadingScreen?, lockCull?, manifest?, navDebugLayer?, navDebugSlot?, onAnimMarker?, onBootProgress?, onDiagnostic?, onRuntimeError?, onUiEvent?, onUiState?, polish?, probe?, quality?, sceneBundleBytes?, sceneGcolBytes?, sceneUrl?, seed?, skipDefaultStaticArchitectureMesh?, strict?, tour?, uiMount?, wasmBaseUrl?, worker?
- `HeadlessGameOptions`: aiQuality?, audioDsp?, checkpointIntervalTicks?, deterministicWasm?, dim?, game, manifest?, onAnimMarker?, onDiagnostic?, onRuntimeError?, onUiEvent?, onUiState?, quality?, recordAudioPcm?, recordTrace?, rootDir?, sceneBundleBytes?, sceneData?, sceneGcolBytes?, scenePath?, sceneUrl?, seed?, strict?, wasmBytes?, wasmDir?
- `GerrySceneV1`: ai, assets?, audio, cameras, collision, decals?, dim?, emitters?, entities?, environment?, gcol?, lights?, nav, prefabs?, preloadAllLods?, schema, staticChunks?, vfx?
- `SceneEnvironmentSpec`: ambient, applyBackground?, backgroundColor?, envIntensity?, fog?, hemisphere?, ibl?, iblUrl?, post?, preset?, probes?, sky?, sun? (`LookPresetName`: `foundry-breach | golden-hour | alpine-daylight | overcast-noir | neon-cyber | studio-clean`)
- `SceneStaticChunkSpec`: animations?, antiTiling?, castShadow?, cavityAoStrength?, curvatureWear?, curvatureWearStrength?, diffuseRoughness?, dynamicNodes?, dynamicPrefixes?, excludeNodes?, excludePrefixes?, id?, lodUrls?, macroBreakup?, materialOverrides?, materialPreset?, microDetail?, microDetailScale?, microDetailStrength?, preloadAllLods?, receiveShadow?, specularAa?, url
- `PolishConfig` (`polish?`): enabled?, governorMode? (`off|auto-mobile-only|auto-all`), governor?, targetFps?, isMobile?, vfxPrewarm?, declaredVfxCount?, declaredCohorts?, warmupBudgetMs?, subpixelCull?, subpixelMinPx?, perEntityLod?, hysteresisRatio?, minDwellFrames?, lockCull?, maxInFlightUploads?
- `LoadingScreenOptions` / `BootProgressInfo` (`loadingScreen?`, `onBootProgress?`): enabled?, title?, label?; `{ phase, phaseCode, progressBps, label?, curtainDropped? }`
- `EngineRuntimeMetrics` (`getMetrics()` / `requestMetrics()`): `frameP50Ms`, `frameP95Ms`, `frameP99Ms`, `frameMaxMs`, `gpuP95Ms`, `hitchCount`, `directDrawCalls`, `indirectDrawCalls`, `totalDrawCalls`, `ttffMs`, `ttiMs`, `warmupMs`, `compileDrawMiss`, `polishGovernorTier`, `polishRenderScale`, `polishLodBias`, `polishVfxBudgetScale`, `polishBoundClassification`, `polishVramUsedKiB`, `polishVramBudgetKiB`, `polishEvictions`, `polishSubpixelCulled`

## `GameContext` (`setup(g)` & `g.behavior(name, { start, update, fixedUpdate, stop })`)

```ts
// world (addStaticBox in setup(); spawns/mutations inside behavior start/update/fixedUpdate)
spawnBody(desc: BodyDesc): Entity
spawnBodyAt(shape: ShapeId, x: number, y: number, z: number, vx: number, vy: number, vz: number): Entity
spawnCrowdBatch(opts: CrowdBatchOptions, outEntities?: Entity[]): Entity[]; spawnVatEntity(desc: VatEntityDesc): Entity
spawnVatCrowdBatch(opts: VatCrowdBatchOptions, outEntities?: Entity[]): Entity[]
setAnimClip(e: Entity, opts: AnimClipOptions): boolean; flushInitCommands(): boolean
spawnLight(kind: 'ballistic' | 'orbit', x: number, y: number, z: number, vx: number, vy: number, vz: number): Entity
despawn(e: Entity): void; isAlive(e: Entity): boolean; teleport(e: Entity, x: number, y: number, z: number): void
setVelocity(e: Entity, vx: number, vy: number, vz: number): void
applyImpulse(e: Entity, ix: number, iy: number, iz: number): void
setBodyConfig(e: Entity, cfg: BodyConfigOptions): boolean; readPose(e: Entity, out: Float32Array): boolean
addStaticBox(b: StaticBoxDesc): void; forEachTagged(mask: number, fn: (e: Entity) => void): void
raycast(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, maxDist: number, out: RayHit, opts?: PhysicsQueryOptions): boolean
shapecast(shape: ShapeCastShape, ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, maxDist: number, out: RayHit, opts?: PhysicsQueryOptions): boolean
overlapSphere(x: number, y: number, z: number, radius: number, outHits: RayHit[], maxHits?: number, opts?: PhysicsQueryOptions): number
createCharacter(e: Entity, opts: CharacterOptions): boolean
moveCharacter(e: Entity, dx: number, dy: number, dz: number): boolean
readCharacterState(e: Entity, out?: CharacterState): CharacterState | null; removeCharacter(e: Entity): boolean
createJoint(opts: JointOptions): number; setJointMotor(jointSlot: number, opts: JointMotorOptions): boolean
removeJoint(jointSlot: number): boolean
setParent(child: Entity, parent: Entity | number, opts?: ParentOptions): boolean
setLocalPose(child: Entity, pose: LocalPoseOptions): boolean; onCollision(fn: (ev: CollisionEvent) => void): () => void
inspectLiveEntities(): LiveEntityRecord[]
readonly stats: WorldStats
// audio
play3d(sound: SoundId, x: number, y: number, z: number, opts?: Play3DOptions): VoiceId
play2d(sound: SoundId, opts?: Omit<Play3DOptions, 'attach'>): VoiceId; stop(v: VoiceId, fadeMs?: number): void
setBusGain(bus: BusName | 'master', gain: number): void
setBusLpf(bus: BusName, cutoffHz: number, smoothMs?: number): void; getVoiceOcclusion(v: VoiceId | number): number
setReverbParams(params: AudioReverbParams): void
builtin: { rifleShot, ricochet, footstep, explosion, ping, dialogue, music, ambience }
// input & camera
input.down(a: ActionId): boolean; input.pressed(a: ActionId): boolean; input.released(a: ActionId): boolean
input.axis(a: Axis): number; input.builtin: { jump, primaryFire, interact, sprint }
camera.set(x: number, y: number, z: number, qx: number, qy: number, qz: number, qw: number): void
camera.useBuiltinFps(enabled: boolean): void; camera.pose: { x,y,z, fx,fy,fz, qx,qy,qz,qw }
// scene, vfx, commands, ui
scene.load(urlOrData: string | GerrySceneV1 | ArrayBuffer | U...): Promise<GerrySceneV1>
scene.setGroup(nameOrId: string | number, enabled: boolean, gain?: number): boolean
scene.setReverbZone(name: string): boolean; scene.emitterVoice(id: string): VoiceId | undefined
scene.setLights(lights: SceneDynamicLightSpec[]): void; scene.setDecals(decals: SceneProjectedDecalSpec[]): void
scene.setNodePose(name: string, x: number, y: number, z: number, qx?: number, qy?: number, qz?: number, qw?: number, scale?: number): boolean
scene.setNodeOffset(name: string, dx: number, dy: number, dz: number, qx?: number, qy?: number, qz?: number, qw?: number, scale?: number): boolean
scene.entity(id: string): Entity | undefined; scene.entitiesByTag(tagOrName: string | number): Entity[]
scene.setLook(patch: LookDevPatch): void; scene.applyLookPreset(preset: LookPresetName): void
scene.getLook(): LookDevConfig; scene.getChunkLodUrls(chunkId: string): string[] | undefined
scene.streamChunkLod(chunkId: string, lodIndex?: number, opts?: { swap?: boolean }): Promise<boolean>
vfx.burst(opts?: VfxBurstOptions): number; vfx.spawnEmitter(opts?: VfxEmitterOptions): EmitterHandle
vfx.setEmitterPosition(handle: EmitterHandle, x: number, y: number, z: number): boolean
vfx.stopEmitter(handle: EmitterHandle): boolean
vfx.attachTrail(entity: Entity, opts?: VfxEntityTrailOptions): TrailHandle
vfx.spawnTrail(opts?: VfxTrailOptions): TrailHandle
vfx.pushTrailPoint(handle: TrailHandle, x: number, y: number, z: number): boolean
vfx.detachTrail(handle: TrailHandle): boolean; vfx.clear(): void
commands.on(name: K, handler: (payload: CommandPayloadOf<CommandMapOf...): () => void
commands.on(name: string, handler: (payload: TPayload) => TResult | Promis...): () => void
ui.emit(kind: number | string, payload?: unknown): void; ui.state[slotName]
```

## `g.ai` Subsystems

```ts
ai.agents: set(agent: Entity, opts?: AiAgentOptions): boolean; tune(agent: Entity, opts: AiAgentTuneOptions): boolean; remove(agent: Entity): boolean; setLod(agent: Entity, lod: number | 'auto'): boolean
ai.budget: applyPreset(tier: AiQualityTierName): boolean; setWord(wordIndex: number, valueBits: number, isFloat?: boolean): boolean; setLimits(overrides: AiBudgetOverrides): boolean; readInfo(): EngineAiInfoSnapshot | null; readStats(): EngineAiStatsSnapshot | null
ai.debug: setMask(mask: number, agentFilter?: Entity | number): boolean; enable(mask?: number, agentFilter?: Entity | number): boolean; disable(): boolean; readFlightRecords(out?: EngineAiFlightRecord[]): EngineAiFlightRecord[]
ai.defs: setField(archetypeId: number, fieldId: number, value: number, isFloat?: boolean): boolean; configure(archetypeId: number, spec: AiArchetypeDefSpec): boolean
ai.events: on(kind: number, listener: AiEventListener): () => void; onAny(listener: AiEventListener): () => void; onTargetAcquired(listener: AiEventListener): () => void; onTargetLost(listener: AiEventListener): () => void; onStateChanged(listener: AiEventListener): () => void; onAttackStarted(listener: AiEventListener): () => void; onDamaged(listener: AiEventListener): () => void; onKilled(listener: AiEventListener): () => void; onNoiseHeard(listener: AiEventListener): () => void; onTacticalResult(listener: AiEventListener): () => void
ai.factions: setRelation(factionA: number, factionB: number, relation: number, symmetric?: boolean): boolean; hostile(factionA: number, factionB: number, symmetric?: boolean): boolean; friendly(factionA: number, factionB: number, symmetric?: boolean): boolean; neutral(factionA: number, factionB: number, symmetric?: boolean): boolean
ai.influence: stamp(layer: number, x: number, y: number, z: number, radius: number, strength?: number): boolean; stampDanger(x: number, y: number, z: number, radius: number, strength?: number): boolean; stampThreat(x: number, y: number, z: number, radius: number, strength?: number): boolean; stampAlly(x: number, y: number, z: number, radius: number, strength?: number): boolean
ai.nav: configure(originX: number, originZ: number, cellM: number, w: number, h: number): boolean; setGoal(slot: number, x: number, z: number, flags?: number): boolean; addGoal(slot: number, x: number, z: number): boolean; releaseGoal(slot: number): boolean; assign(entity: Entity, slot: number, speed: number): boolean; stampCircle(x: number, z: number, radius: number, cost: number, id?: number): number; unstamp(id: number): boolean; setAvoidance(enabled: boolean, focusX?: number, focusZ?: number, radius?: number, maxNear?: number): boolean; sample(slot: number, x: number, z: number): NavSampleResult | null; setTiledGoal(goalId: number, x: number, z: number): boolean; areConnected(x0: number, z0: number, x1: number, z1: number): boolean; sampleTiled(goalId: number, gx: number, gz: number, ax: number, az: number): NavSampleResult | null
ai.nav2d: configure(originX: number, originY: number, cellM: number, w: number, h: number): boolean; setGoal(x: number, y: number, slot?: number, flags?: number): boolean; addGoal(slot: number, x: number, y: number): boolean; releaseGoal(slot: number): boolean; assign(entity: Entity, slot: number, speed: number): boolean; stampCircle(cx: number, cy: number, r: number, cost: number, id?: number): number; unstamp(id: number): boolean; setAvoidance(enabled: boolean, focusX?: number, focusY?: number, nearRadius?: number, maxAgents?: number): boolean; areConnected(x0: number, y0: number, x1: number, y1: number): boolean; sample(slot: number, x: number, y: number): Nav2dSampleResult | null
ai.noise: emit(x: number, y: number, z: number, loudnessM: number, opts?: { source?: Entity | number; faction?: n...): boolean
ai.tactical: query(agent: Entity, queryKind: number, threatX: number, threatY: number, threatZ: number, searchRadiusM: number, requestId?: number): number; cover(agent: Entity, threatX: number, threatY: number, threatZ: number, searchRadiusM: number, requestId?: number): number; flank(agent: Entity, threatX: number, threatY: number, threatZ: number, searchRadiusM: number, requestId?: number): number; retreat(agent: Entity, threatX: number, threatY: number, threatZ: number, searchRadiusM: number, requestId?: number): number; ambush(agent: Entity, threatX: number, threatY: number, threatZ: number, searchRadiusM: number, requestId?: number): number
ai.targets: mark(entity: Entity, faction?: number, targetable?: boolean, threatWeight?: number): boolean; unmark(entity: Entity, faction?: number): boolean; setTarget(agent: Entity, target: Entity | number, priority?: number, fallbackX?: number, fallbackY?: number, fallbackZ?: number): boolean; clearTarget(agent: Entity): boolean
```

## `GameHandle`, `HeadlessGameSession` & `SpatialOracle`

```ts
// GameHandle (Main Thread)
send(name: K, ...args: CommandSendArgs<CommandPayloadOf<Comman...): void
call(name: K, ...args: CommandCallArgs<CommandPayloadOf<Comman...): Promise<CommandResultOf<CommandMapOf<M>[K]>>
readUiState(out?: Float32Array): Float32Array; getMetrics(): EngineRuntimeMetrics
requestMetrics(timeoutMs?: number): Promise<EngineRuntimeMetrics>
requestNavSnapshot(timeoutMs?: number): Promise<EngineNavSnapshot>
requestAiSnapshot(timeoutMs?: number): Promise<EngineAiSnapshot>
readWorldStateHash(timeoutMs?: number): string | Promise<string>; resumeAudio(): Promise<void>; toggleHud(): void
setNavDebug(config: boolean | NavDebugLayerOptions): void; setDebugDraw(enabled: boolean, categoryMask?: number): void
setPaused(paused: boolean): void; setAutoLockOnCanvasClick(enabled: boolean): void; setLockCull(locked: boolean): void
getLockCull(): boolean; setGtaoEnabled(enabled: boolean): void
setLook(patch: LookDevPatch | LookPresetName): LookDevConfig; applyLookPreset(preset: LookPresetName): LookDevConfig
getLook(): LookDevConfig; setDynamicLights(lights: DynamicLightDesc[]): void
setProjectedDecals(decals: ProjectedDecalDesc[]): void
triggerDualRumble(strong: number, weak: number, durationMs?: number): Promise<boolean>
setDualSenseTriggers(cfg: DualSenseTriggerConfig): Promise<boolean>; dispose(): Promise<void>
// HeadlessGameSession (@gerry-engine/gameplay/headless)
setInput(frame: HeadlessInputFrame): void; send(name: K, ...args: CommandSendArgs<CommandPayloadOf<Comman...): void
call(name: K, ...args: CommandCallArgs<CommandPayloadOf<Comman...): Promise<CommandResultOf<CommandMapOf<M>[K]>>
step(ticks?: number, dtSeconds?: number): void; runTrace(trace: GerryReplayTraceV1): Promise<GerryReplayTraceV1>
exportTrace(): GerryReplayTraceV1; stateHash(): string; snapshot(): HeadlessSnapshot
audioProof(opts?: AudioProofOptions): AudioProofReport; oracle(): SpatialOracle
setLook(patch: LookDevPatch | LookPresetName): LookDevConfig; applyLookPreset(preset: LookPresetName): LookDevConfig
getLook(): LookDevConfig; dispose(): Promise<void>
// SpatialOracle (session.oracle())
checkSpawns(opts?: CheckSpawnsOptions): SpatialOracleFinding[]
checkNavConnectivity(pairs: ReadonlyArray< | [number, number, numbe...): SpatialOracleFinding[]
checkSettleStability(opts?: CheckSettleStabilityOptions): SpatialOracleFinding[]
checkPenetrations(opts?: CheckPenetrationsOptions): SpatialOracleFinding[]
assertNoRaycastSelfHit(originEntity: Entity, direction: [number, number, number], maxToi?: number): RaycastSelfHitResult
runAll(opts?: SpatialOracleRunAllOptions): SpatialOracleReport
```

## `gerry` CLI (`packages/cli/src/index.mjs`)

```powershell
gerry wasm ensure [options]      Ensure pinned Wasm binaries exist in local cache (fetch if missing)
gerry wasm fetch [options]       Force re-download and SHA-256 verification of pinned Wasm binaries
gerry wasm verify [options]      Verify local Wasm SHA-256 hashes (and Sigstore attestation with --attestation)
gerry wasm status [options]      Show gerry.lock.json, cache dir, mirror/offline env, and file checksums
gerry cook scene <scene.gscene.json> [--root <dir>] [--bundle [<out.gscnb>]] [--manifest <path>] [--strict] [--timing] [--json]
gerry cook bundle <scene.gscene.json> [--out <out.gscnb>] [--root <dir>] [--manifest <path>] [--strict] [--timing] [--json]
gerry cook <collision|vat|mesh|ktx2|gltf> <in> <out> [options] [--timing] [--json]
gerry cook self-test [--timing] [--json]
gerry inspect <scene.gscene.json|.gscnb|.glb|.gcol|.ktx2|.vat.json> [--root <dir>] [--entity <id>] [--kind <k>] [--aabb <minX,minY,minZ,maxX,maxY,maxZ>] [--strict] [--timing] [--json]
gerry sim <entry.ts|mjs> [--scene <path>] [--ticks <N>] [--seed <N>] [--dim <2|3>] [--trace <in>] [--record <out>] [--assert-determinism] [--spatial-check] [--audio-dsp] [--strict] [--timing] [--json]
gerry doc <truth|lookup|schema|diagnose> [args] [--root <dir>] [--timing] [--json]
gerry scene patch <scene.gscene.json> (--op <json> | --ops <json> | --ops-file <path>) [--root <dir>] [--dry-run] [--strict] [--timing] [--json]
gerry trace diff <traceA.json> <traceB.json> [--root <dir>] [--assert-identical] [--strict] [--timing] [--json]
gerry visual|live|mcp [args]     Optional @gerry-engine/mcp dispatchers (lazy-loaded if installed)
gerry upgrade [--to <X.Y.Z>] [--migrate-abi] [--dry-run]  Upgrade @gerry-engine/* pins and gerry.lock.json in lockstep
gerry doctor [--url <http://...>] [--bundle <distDir>] [--max-entry-bytes <N>] [--timing] [--json]
gerry bugreport [--out <path>] [--bundle <distDir>] [--trace <trace.json>] [--timing] [--json]
```

- Programmatic API exports: `EMBEDDED_MANIFEST_PATH`, `EXIT_ERROR`, `EXIT_INTEGRITY_MISMATCH`, `EXIT_OFFLINE`, `EXIT_OK`, `WasmDownloadError`, `WasmIntegrityError`, `WasmOfflineError`, `assertNoPrototypePollution`, `buildCliJsonEnvelope`, `buildCookerArgs`, `buildGhAttestationArgs`, `buildLockFromManifest`, `canonicalizeJson`, `computeTruthManifest`, `cookBundle`, `cookScene`, `copyVerifiedMirrorFile`, `diagnoseError`, `diffTraces`, `downloadVerifiedFile`, `ensureWasm`, `extractStaticModuleSpecifiers`, `fetchWasm`, `generateBugReport`, `getWasmStatus`, `inspectAssetOrScene`, `inspectDistBundle`, `inspectSceneObject`, `loadEmbeddedReleaseManifest`, `loadGerryConfig`, `loadLockFile`, `loadManifestShapeNamesPassive`, `loadSchema`, `lookupDocs`, `normalizeSummaryPaths`, `parseSimArgs`, `patchSceneFile`, `printCliJsonEnvelope`, `queryDeepTheoryBridge`, `querySchemaPointer`, `redactBugReportData`, `resolveAssetCookerPath`, `resolveExpectedAbiForRole`, `resolveHeadlessGameplayModule`, `resolveMirrorSource`, `resolveSafeArtifactName`, `resolveSafeArtifactPath`, `resolveWasmCacheDir`, `runBugReportCommand`, `runCookCommand`, `runCookProgrammatic`, `runDocCommand`, `runDoctor`, `runInspectCommand`, `runSceneCommand`, `runSim`, `runSimCommand`, `runTraceCommand`, `selectFilesForMode`, `sha256Buffer`, `sha256File`, `toPosixPath`, `upgradeProject`, `validateAgainstSchema`, `validateBugReport`, `validateDownloadUrl`, `validateLockFile`, `validateSceneDocument`, `validateSceneManifest`, `verifyAttestation`, `verifyWasm`
