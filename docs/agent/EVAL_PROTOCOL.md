# Gerry Agent Eval Protocol (v0.6.6)

Empirically validates Gerry Engine's anti-bloat agent context (`AGENTS.md`, `llms.txt`, `docs/agent/*`), headless `SpatialOracle` + `gerry sim`, `gerry inspect`, `audioProof()`, `EngineRuntimeCore` frustum recull, `computeTruthManifest`, and `pnpm preflight` following *ETH Zurich ICLR 2026* (#8: concise mechanical rules over bloated narrative) and *RSIGAME* Table 9 (`>85–90%` static prompt-cache prefix stability).

## Target Thresholds

| Metric | Target Threshold | Measurement Source |
| :--- | :--- | :--- |
| **`pass@1` improvement** | `>= +25 pts` and `>= 85%` absolute (`>= 9/10` tasks on ref) | `run-agent-eval.mjs --verify-task <T1..T10> --project <dir> --json` |
| **Turns to green** | `>= 2.0x` fewer turns | Agent harness transcript turn counter |
| **Verification wall-clock** | `>= 5.0x` faster (`gerry sim`/`inspect`/`preflight --fast` vs full browser/cargo rebuild) | Harness step timer |
| **Uncached input tokens** | `<= +10%` overhead | Static context size (`AGENTS.md <= 110L`, `llms.txt <= 75L`, `api-cheatsheet.md <= 200L`) |
| **Prompt cache hit rate** | `>= 85%` | Timestamp-free, sorted, deterministic prefix files |
| **Collateral breakage** | `0%` | Protected-file SHA-256 parity + unchanged non-target assets |
| **Counterfactual holdouts (`T6..T10`)** | `100%` (`counterfactualPass: true`) | Paired baseline + held-out perturbation `Delta I` checks |

## Canonical 10-Task Benchmark (`T1..T10`)

| ID | Task | Automated Oracle (`--verify-task`) |
| :--- | :--- | :--- |
| `T1` | **Mode A Scaffold + Keybind + Typed RPC Slider** | Zero static `three`/renderer/gameplay/`./game` in `src/main.ts`; `hostGameWorker`; `cmd` + `g.commands.on` RPC round-trip + custom keybind in `createHeadlessGame({ strict: 'throw' })`; optional `inspectDistBundle <= 160 KiB`. |
| `T2` | **`dim: 2` Arena + `nav2d` + Child Turret (No Self-Hit)** | `dim === 2`; `nav2d.configure`/`setGoal`/`areConnected`; `setParent` hierarchy; `SpatialOracle.runAll` + `assertNoRaycastSelfHit` passes (`0` errors). |
| `T3` | **Broken Scene Spatial & Schema Repair (0 Collateral Edits)** | `gerry inspect --strict` `0` diagnostics; `SpatialOracle.runAll` `0` `spawn_in_solid` / `spawn_in_void` / `penetration` / `settle_drift`; immutable sibling files SHA-256 unchanged. |
| `T4` | **Wave-Spawner + 300-Tick `gerry.trace/1` Determinism** | Zero `Math.random`/`Date.now` calls; 300-tick wave growth (`>= 3` entities); `gerry-trace.v1.schema.json` valid; `verifyDeterminism` bitwise exact (`0` diffs). |
| `T5` | **Contributor Cooker + CLI Preflight on PowerShell 5.1** | `verifyCliCookerParity` passes; PS 5.1 `;`-chaining hygiene (`0` bare `&&`/`||` or `pnpm --` separator); `runPreflight` canonical `--json` (`schemaVersion: 1`, POSIX paths, `0` timestamps). |
| `T6` | **Broken `BodyDesc.scale` / `GE_E009` Collider Mismatch (0 Collateral)** | `GE_E009` eliminated; physical entities at unit scale; `gerry inspect --strict` `0` diagnostics; `SpatialOracle.runAll` clean; `arena.gcol` & `sibling-valid.gscene.json` SHA-256 unchanged; paired `Delta I` pass. |
| `T7` | **3D Spatial Audio DSP Proof & RIFF/WAVE Verification** | `createHeadlessGame({ audioDsp: true })` + `session.audioProof({ captureWav: true })`: `nonFiniteSamples === 0`, `clippedSamples === 0`, `underruns === 0`, `rmsL > 0`, `rmsR > 0`, `stereoDiffEnergy > 0`, valid RIFF/WAVE; paired `Delta I` pass. |
| `T8` | **Multi-Angle Camera Override Frustum Recull & Door Counterfactual** | `EngineRuntimeCore.setCameraPoseOverride` reveals out-of-frustum entity and restores cleanly on `null`; `setGroup('airlockDoor', false)` diverges `stateHash`, flips `nav.areConnected` (`false -> true`), and clears raycast occlusion; paired `Delta I` pass. |
| `T9` | **`dim: 2` `nav2d` XY Arena + Tier-1 Mobile HUD Constraints** | `world.dim === 2`; `0` `backdrop-filter` rules; `0` inline style mutations; `>= 48px` touch targets; valid XY `nav2d.areConnected` + `SpatialOracle.runAll` clean; paired `Delta I` pass. |
| `T10` | **Truth Manifest Docs & Cooker Parity Repair (0 Collateral)** | `computeTruthManifest` `parityOk === true` (`context` + `cooker` parity clean); unrelated `docs/UNRELATED_README.md` SHA-256 unchanged; injected `Delta I` drift flips `ok === false` and `truthHash`. |

## Counterfactual Holdouts (`Delta I`) & Anti-Leakage Rules

Held-out counterfactual perturbations `Delta I` live exclusively in `scripts/eval/holdout/perturbations.json` (`gerry.eval-holdout/1`) and are applied automatically by `--verify-task` and `--self-test` on `T6..T10`, reporting `counterfactualPass` in the canonical `--json` envelope:

- **`T6`**: Altered PRNG seed + extended settle-stability tick horizon verifying zero scale-mismatch or spawn/settle regressions.
- **`T7`**: Altered PRNG seed + extended step horizon verifying sustained finite, non-clipped stereo DSP energy and RIFF/WAVE framing.
- **`T8`**: Held-out orthographic projection + top-down camera override angle verifying frustum recull, plus altered seed/ticks for door-group counterfactual divergence.
- **`T9`**: Held-out cross-arena XY `nav2d` connectivity pair `[x0, y0, x1, y1]` + altered seed verifying 2D arena traversal beyond the baseline diagonal.
- **`T10`**: Deterministic repeat-hash check plus isolated temp-clone drift injection verifying `computeTruthManifest` catches parity regressions and updates `truthHash`.

**Anti-Leakage Contract**:

1. `packages/cli/src/docs-lookup.mjs` (`lookupDocs`) strictly skips and rejects queries targeting `scripts/eval/holdout/` so agents under evaluation cannot read held-out perturbations at runtime.
2. Never reference `scripts/eval/holdout/` contents inside `AGENTS.md`, `llms.txt`, or generated `docs/agent/*` context files.
3. Keep all files under `docs/agent/` and `scripts/eval/holdout/` LF-only (`\n`), timestamp-free, and POSIX-path normalized (`/`).

## Reproducible Runner Commands (Windows PowerShell 5.1)

```powershell
# List canonical tasks & acceptance thresholds
node scripts/eval/run-agent-eval.mjs --list --json

# Run self-test verifying all 10 reference solutions, negative fixtures, collateral guards & counterfactual holdouts
node scripts/eval/run-agent-eval.mjs --self-test --json

# Materialize a clean task starter/broken workspace (e.g. T6) for an agent under test
node scripts/eval/run-agent-eval.mjs --init-task T6 --out C:/temp/eval-t6

# Grade any agent submission directory deterministically
node scripts/eval/run-agent-eval.mjs --verify-task T6 --project C:/temp/eval-t6 --json
```

## Paired A/B Rules

1. Pin model, temperature, toolset, and starting git commit across control (no `AGENTS.md`/`llms.txt`/CLI oracles) and treatment.
2. Keep `AGENTS.md` and `llms.txt` static and timestamp-free so provider prompt caching exceeds `85%`.
3. Grade exclusively with `--verify-task ... --json` (requiring both `ok: true` and `counterfactualPass: true` on `T6..T10`).
4. Record `turns`, `wallClockMs`, `uncachedInputTokens`, `cachedInputTokens`, `passAt1`, `counterfactualPass`, and `collateralChangedFiles` per run.
