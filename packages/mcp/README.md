# @gerry-engine/mcp

Model Context Protocol (MCP) server, live browser/WebGPU visual-proof harness, headless DSP audio-proof verifier, isolated simulation worker pool, and documentary Recursive Self-Improvement (RSI) engine for **Gerry Engine v0.6.1**.

## Core Subpaths

- `@gerry-engine/mcp` (`./dist/index.js`): MCP server entry (`12` core model tools including `gerry_live_control` with Look-Dev `set_look`/`apply_preset`, `gerry_live_inspect`, `gerry_visual_proof`, `gerry_sim`, `gerry_inspect`, `gerry_cook`, `gerry_scene_patch`, `gerry_docs`, `gerry_preflight`, `gerry_eval_rsi` + `3` Antigravity App UI tools), `gerry://` resources, prompts, and CLI bridge.
- `@gerry-engine/mcp/core` (`./dist/core/index.js`): Programmatic TypeScript APIs for `live-session`, `compositor`, `visual-proof`, `audio-proof`, `sim-session`, `rsi-engine`, `sandbox`, and `reaper`.
- `@gerry-engine/mcp/app` (`./dist/app/inspector.html`): Interactive MCP App inspector UI.

## Security & Lifecycle Guarantees

- Dynamic workspace root allowlist (`--workspace`, `process.cwd()`, and MCP `roots/list` updates) with strict canonical path confinement, symlink escape rejection, prototype-pollution guards, and Windows reserved device name blocking.
- Loopback-only live preview URLs (`http://127.0.0.1:*` / `http://localhost:*`), optional `--read-only` mode, secret redaction, and 512 KiB `CallToolResult` payload guard.
- Per-session atomic PID lockfiles (`sessions/<sessionId>.pid.json`), file-based concurrency slots (max 2 live browsers, 4 sim workers, 10-min idle TTL), and cross-platform process-tree reaping (`taskkill /PID ... /T /F` on Windows, `process.kill(-pid, 'SIGKILL')` on POSIX).

Licensed under `CC-BY-4.0`. See `LICENSE-CC-BY-4.0` and `THIRD_PARTY_NOTICES.md`.
