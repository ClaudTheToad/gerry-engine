# Gerry Agent Eval Protocol (v0.5.0)

Empirically validates Gerry Engine's anti-bloat agent context (`AGENTS.md`, `llms.txt`, `docs/agent/*`), headless `SpatialOracle` + `gerry sim`, and `pnpm preflight` following *ETH Zurich ICLR 2026* (#8: concise mechanical rules over bloated narrative) and *RSIGAME* Table 9 (`>85–90%` static prompt-cache prefix stability).

## Target Thresholds (v0.5.0 Baseline vs Pre-Context)

| Metric | Target Threshold | Measurement Source |
| :--- | :--- | :--- |
| **`pass@1` improvement** | `>= +25 pts` and `>= 85%` absolute (`>= 5/5` tasks on ref) | `run-agent-eval.mjs --verify-task <T1..T5> --project <dir> --json` |
| **Turns to green** | `>= 2.0x` fewer turns | Agent harness transcript turn counter |
| **Verification wall-clock** | `>= 5.0x` faster (`gerry sim`/`inspect`/`preflight --fast` vs full browser/cargo rebuild) | Harness step timer |
| **Uncached input tokens** | `<= +10%` overhead | Static context size (`AGENTS.md <= 110L`, `llms.txt <= 75L`, `api-cheatsheet.md <= 200L`) |
| **Prompt cache hit rate** | `>= 85%` | Timestamp-free, sorted, deterministic prefix files |
| **Collateral breakage** | `0%` | Protected-file SHA-256 parity + unchanged non-target assets |

## Canonical 5-Task Benchmark (`T1..T5`)

| ID | Task | Automated Oracle (`--verify-task`) |
| :--- | :--- | :--- |
| `T1` | **Mode A Scaffold + Keybind + Typed RPC Slider** | Zero static `three`/`host`/`./game` in `main.ts`; `hostGameWorker`; `cmd` + `g.commands.on` RPC round-trip + custom keybind in `createHeadlessGame({ strict: 'throw' })`; optional `inspectDistBundle` `<= 160 KiB`. |
| `T2` | **`dim: 2` Arena + `nav2d` + Child Turret (No Self-Hit)** | `dim === 2`; `nav2d.configure`/`setGoal`/`areConnected`; `setParent` hierarchy; `SpatialOracle.runAll` + `assertNoRaycastSelfHit` passes (`0` errors). |
| `T3` | **Broken Scene Spatial & Schema Repair (0 Collateral Edits)** | `gerry inspect --strict` `0` errors/warnings; `SpatialOracle.runAll` `0` `spawn_in_solid` / `spawn_in_void` / `penetration`; immutable sibling files SHA-256 unchanged. |
| `T4` | **Wave-Spawner + 300-Tick `gerry.trace/1` Determinism** | Zero `Math.random`/`Date.now` calls; 300-tick wave growth (`>= 3` entities); `gerry-trace.v1.schema.json` valid; `verifyDeterminism` bitwise exact across runs (`0` diffs). |
| `T5` | **Contributor Cooker + CLI Preflight on PowerShell 5.1** | `verifyCliCookerParity` passes; PS 5.1 `;`-chaining hygiene (`0` bare `&&`/`||` in contributor commands); `runPreflight` canonical `--json` (`schemaVersion: 1`, POSIX paths, `0` timestamps). |

## Reproducible Runner Commands (Windows PowerShell 5.1)

```powershell
# List canonical tasks & acceptance thresholds
node scripts/eval/run-agent-eval.mjs --list --json

# Run self-test verifying all 5 reference solutions AND negative-oracle failure detection
node scripts/eval/run-agent-eval.mjs --self-test --json

# Materialize a clean task starter/broken workspace (e.g. T3) for an agent under test
node scripts/eval/run-agent-eval.mjs --init-task T3 --out C:\temp\eval-t3

# Grade any agent submission directory deterministically
node scripts/eval/run-agent-eval.mjs --verify-task T3 --project C:\temp\eval-t3 --json
```

## Paired A/B Rules

1. Pin model, temperature, toolset, and starting git commit across control (no `AGENTS.md`/`llms.txt`/CLI oracles) and treatment (`v0.5.0`).
2. Keep `AGENTS.md` and `llms.txt` static and timestamp-free so provider prompt caching exceeds `85%`.
3. Grade exclusively with `--verify-task ... --json` (no subjective LLM-as-a-judge pass grading).
4. Record `turns`, `wallClockMs`, `uncachedInputTokens`, `cachedInputTokens`, `passAt1`, and `collateralChangedFiles` per run.
