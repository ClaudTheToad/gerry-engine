# Reference: Documentary RSI, Error Graph & `EVAL_PROTOCOL`

## Zero-Drift Documentary Grounding

- **5-way parity check**: `gerry doc truth --fast --json` computes `abiHash`, `schemaHash`, `contextHash`, `cookerHash`, `wasmHash` and checks parity safely even outside the monorepo (`applicable: false` when Rust/monorepo scripts are absent).
- **Targeted lookup & schema slicing**:
  - `gerry doc lookup "<query>" --json` searches AST/API cheatsheet, error graph, and recipes (strictly excluding `scripts/eval/holdout/`).
  - `gerry doc schema "gerry-scene.v1.schema.json#/$defs/SceneEntitySpec" --json` slices exact JSON Schema `$defs` without loading whole schema files.
  - `gerry doc diagnose "<GE_CODE_OR_MSG>" --json` queries `packages/cli/schemas/gerry-error-graph.v1.json` (`gerry.error-node/1`) sorted by causal root cause.

## Trace Diffing & Deterministic Evals (`T1..T10`)

- Compare two `gerry.trace/1` files: `gerry trace diff <a.json> <b.json> --assert-identical --json`.
- Run benchmark self-test: `node scripts/eval/run-agent-eval.mjs --self-test --json`.
- Grade a workspace: `node scripts/eval/run-agent-eval.mjs --verify-task <T1..T10> --project <dir> --json`.
- Holdout anti-leakage: `scripts/eval/holdout/` holds counterfactual perturbations and is excluded from `docs-lookup` and `gerry doc lookup`.

## Anti-Poisoning & Context Hygiene

- Never insert wall-clock timestamps, Windows backslashes, or unverified claims into docs or generated artifacts.
- Keep `AGENTS.md <= 110L`, `llms.txt <= 75L`, `api-cheatsheet.md <= 200L`, `recipe-3d.md <= 60L`, `recipe-2d.md <= 60L`, and plugin `rules/AGENTS.md <= 45L`, `SKILL.md <= 60L`.
- Always finish edits with `pnpm preflight --changed --json` (or `--fast` / `--full` / `--e2e`).
