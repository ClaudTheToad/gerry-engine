# Gerry Engine Multi-Harness Plugin (`gerry-engine`)

Portable agent plugin, lifecycle hooks, skills, specialized agents, and standalone MCP bundle for **Gerry Engine v0.6.1** (`CC-BY-4.0`) across Antigravity, Claude Code, Claude Desktop, Cursor, Windsurf, VS Code Copilot, OpenAI Codex, and raw CLI.

## Structure

- `plugin.json` — Strict Antigravity plugin manifest (`name: "gerry-engine"`).
- `mcp_config.json` — Plugin-scoped MCP server (`gerry-mcp`, namespaced cleanly without collisions, exposing Look-Dev `set_look`/`apply_preset`, `gerry_live_inspect`, `gerry_visual_proof`, `gerry_sim`, `gerry_cook`, and `gerry_eval_rsi`).
- `hooks.json` & `hooks/*.mjs` — Cross-platform (`cmd /c` + `sh -c`) lifecycle hooks:
  - `SessionStart` (`hooks/session-truth.mjs`): fast parity & Wasm check (`{}` when clean).
  - `PreToolUse` (`hooks/pre-tool-guard.mjs`): blocks hand-edits to generated artifacts, catastrophic shell commands, Windows PS 5.1 `&&`/`||`/`&` chaining, and `pnpm <script> -- --flag`.
  - `PostToolUse` (`hooks/post-tool-log.mjs`): lock-serialized edit tracker (`artifactDirectoryPath/scratch/.gerry_edited_files.json`) that clears `preflightNeeded` after passing `pnpm preflight`.
  - `Stop` (`hooks/stop-preflight-gate.mjs`): prompts `pnpm preflight --changed --json` when unverified edits exist (honors `continuationActive` / `stop_hook_active` and skips non-Gerry repos).
- `rules/AGENTS.md` — Concise engine invariants & CLI parity rules.
- `skills/gerry-engine/` — Progressive router (`SKILL.md`) + 6 domain references.
- `agents/` — `gerry-builder`, `gerry-verifier` (strictly code-blind), `gerry-rsi-curator`.
- `harnesses/` — Ready-to-copy MCP configuration templates for external harnesses (`npx -y @gerry-engine/mcp` once published; see local bundle fallback below).
- Staged standalone runtime data (populated by `node scripts/build-plugin.mjs`): `schemas/`, `cooker/`, `docs/agent/`, `release-manifest.json`, and `node_modules/meshoptimizer/`.

## Build & Verify

```powershell
# Static manifest, hooks, rules, skills, agents, and harness template check
node scripts/build-plugin.mjs --check-static

# Full plugin build (bundles packages/mcp/src/bin.ts -> bin/gerry-mcp.bundle.mjs + stages schemas/cooker/docs/meshoptimizer)
node scripts/build-plugin.mjs

# Verify built plugin bundle freshness, UI parity, staged runtime assets, and static config
node scripts/build-plugin.mjs --check

# Install into ~/.gemini/config/plugins/gerry-engine/
node scripts/build-plugin.mjs --install
```

## Multi-Harness Setup

> **Local bundle fallback (before `@gerry-engine/mcp` npm publish or offline):** In any harness template below, replace `"command": "npx", "args": ["-y", "@gerry-engine/mcp", ...]` with `"command": "node", "args": ["<PLUGIN_ROOT>/bin/gerry-mcp.bundle.mjs", "--workspace", "<project-dir>"]` (or `packages/mcp/dist/bin.js` inside the monorepo).

- **Antigravity**: Run `node scripts/build-plugin.mjs --install` (or register `plugins/gerry-engine/` in workspace `.agents/plugins/`).
- **Claude Code**: Copy `harnesses/claude-code.mcp.json` to `.mcp.json` at project root; copy `skills/gerry-engine/` and `agents/` into `.claude/` if desired.
- **Claude Desktop**: Merge `harnesses/claude-desktop.json` into your `claude_desktop_config.json`, adding `"--workspace", "<abs-project-dir>"` (or using the local bundle path).
- **Cursor**: Copy `harnesses/cursor.mcp.json` to `.cursor/mcp.json`; reference `rules/AGENTS.md` in `.cursorrules` or `AGENTS.md`.
- **Windsurf**: Merge `mcpServers["gerry-engine"]` from `harnesses/claude-desktop.json` into `~/.codeium/windsurf/mcp_config.json`, adding `"--workspace", "<abs-project-dir>"` (or local bundle `node <PLUGIN_ROOT>/bin/gerry-mcp.bundle.mjs`).
- **VS Code Copilot**: Copy `harnesses/vscode.mcp.json` to `.vscode/mcp.json`.
- **OpenAI Codex**: Append `harnesses/codex.config.toml` (`[mcp_servers.gerry-engine]`) to `.codex/config.toml` or `~/.codex/config.toml`.
- **Raw CLI / Swarm Workers (No MCP)**: Run `gerry doc truth|lookup|schema|diagnose --json`, `gerry scene patch --json`, `gerry inspect --strict --json`, `gerry sim --spatial-check --assert-determinism --audio-dsp --json`, `gerry trace diff --json`, and `gerry doctor --bundle <distDir> --json` directly. If `@gerry-engine/cli` is not installed globally, invoke the standalone plugin bundle via `node <PLUGIN_ROOT>/bin/gerry-mcp.bundle.mjs cli <subcommand> --workspace <project-dir> --json`.
