# Contributing to 3.engine

Thank you for your interest in contributing to **3.engine**!

> **Maintainer Note:** Before publishing your repository or fork, run `node scripts/configure-repo.mjs --owner <org-or-user> --repo <repo-name> --email <private-contact-email>` (use `--dry-run` first and `--check` afterwards) to replace all repository, CODEOWNERS, and private contact placeholders atomically across the entire workspace.

## Prerequisites

- **Rust** (`>= 1.90` MSRV; `stable` toolchain configured via [`rust-toolchain.toml`](./rust-toolchain.toml)) with the `wasm32-unknown-unknown` target, `rustfmt`, and `clippy`:
  ```bash
  rustup target add wasm32-unknown-unknown
  rustup component add rustfmt clippy
  ```
- **Node.js** `^22.22.2 || ^24.15.0 || >=26.0.0` (see [`.nvmrc`](./.nvmrc) and `engines.node` in [`package.json`](./package.json))
- **pnpm** `10.x` (managed via `packageManager` / Corepack)
- **Playwright Chromium** (for browser E2E gates):
  ```bash
  pnpm exec playwright install chromium
  ```

## Local Development Setup

> **Windows PowerShell 5.1 Note:** Chain commands with `;` instead of `&&` in PowerShell 5.1.

```bash
# 1. Install JavaScript / TypeScript workspace dependencies (includes binaryen wasm-opt)
pnpm install

# 2. Compile and optimize all Wasm binaries into packages/abi/wasm/
#    (Required before running TypeScript tests, Vite builds, or the sandbox dev server)
pnpm build:wasm

# 3. Run Rust workspace tests and TypeScript Vitest suites
pnpm test

# 4. Run full TypeScript project typechecking
pnpm typecheck

# 5. Build production Vite bundles (apps/sandbox and apps/bench-harness)
pnpm build

# 6. Run Playwright E2E verification gates (Gates 0.1 - 0.5)
pnpm test:e2e --project=hardware-gpu      # Local hardware WebGPU + WebGL 2 + AudioWorklet + CDP Reflow
pnpm test:e2e:ci                          # Cross-platform CI SwiftShader profile against production `vite preview`

# 7. Run strict local Gate 0.4 Audio DSP wall-clock benchmark (optional, run on idle CPU)
pnpm bench:dsp

# 8. Start the interactive 50,000-entity sandbox (http://127.0.0.1:5173)
pnpm dev
```

### Feature Matrix & Wasm Target Verification (Rust)

Because `cargo test --workspace` only compiles the default `dim3` host target of `engine-sim`, run the full feature and `wasm32-unknown-unknown` Clippy/test matrix when touching simulation, physics, acoustics, or DSP code:

```bash
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo clippy --locked -p engine-sim --target wasm32-unknown-unknown -- -D warnings
cargo clippy --locked -p engine-sim --target wasm32-unknown-unknown --features relaxed-simd -- -D warnings
cargo clippy --locked -p engine-audio-dsp --target wasm32-unknown-unknown -- -D warnings
cargo clippy --locked -p engine-sim --no-default-features --features dim2 --all-targets -- -D warnings
cargo clippy --locked -p engine-sim --features deterministic --all-targets -- -D warnings
cargo clippy --locked -p engine-sim --no-default-features --features dim2,deterministic --all-targets -- -D warnings

cargo test --locked -p engine-sim --no-default-features --features dim2
cargo test --locked -p engine-sim --features deterministic
cargo test --locked -p engine-sim --no-default-features --features dim2,deterministic
cargo bench --locked -p engine-sim --no-run
```

## Cross-Layer ABI Codegen Rule

`packages/abi/src/index.ts` is **auto-generated** from Rust `#[repr(C)]` definitions and `core::mem::offset_of!` assertions in `crates/engine-abi`.

- **Never edit `packages/abi/src/index.ts` by hand.**
- After changing any struct, constant, or offset in `crates/engine-abi`, regenerate and verify:
  ```bash
  cargo run -p xtask -- codegen-abi
  cargo run -p xtask -- codegen-abi --check
  ```
- CI runs `cargo run -p xtask -- codegen-abi --check` and fails if TypeScript bindings drift from Rust.

## Code Style & Quality Standards

- **Rust**:
  - Format all crates with `cargo fmt --all` (CI enforces `cargo fmt --all -- --check`).
  - Zero warnings under `cargo clippy --workspace --all-targets -- -D warnings`.
  - Keep fixed-memory static arenas genuinely zero-initialized (`.bss`) so Wasm binaries stay compact and well below the W3C/V8 data-segment limit.
  - Keep `crates/engine-abi` and `crates/engine-audio-dsp` strictly `#![no_std]` on `wasm32-unknown-unknown` with zero JS imports.
  - Never enable global `+relaxed-simd` on deterministic simulation/physics code paths.
- **TypeScript / WebGPU / AudioWorklet**:
  - Maintain strict zero-allocation invariants inside `processQuantum()`, render loops, and `ZeroGcTelemetryHud`.
  - Keep `packages/engine-runtime/src/runtime-core.ts` strictly DOM-free (isometric Worker + Main Thread parity).
  - Never introduce `backdrop-filter` or active-gameplay DOM layout reflows in `@3engine/ui-layer`.
  - Follow [`.editorconfig`](./.editorconfig) (UTF-8, LF line endings, 4 spaces for Rust, 2 spaces for TS/JS/JSON/YAML/MD).

## Pull Request Checklist

Before opening a pull request, verify:

1. `cargo fmt --all -- --check` passes.
2. `cargo clippy --locked --workspace --all-targets -- -D warnings` (plus `wasm32-unknown-unknown` targets and `dim2` / `deterministic` / `relaxed-simd` features when Rust crates change) passes.
3. `cargo test --locked --workspace` plus `dim2` and `deterministic` feature tests pass.
4. `cargo run --locked -p xtask -- codegen-abi --check` passes.
5. `pnpm build:wasm`, `pnpm typecheck`, `pnpm test:ts`, `pnpm cook:asset --self-test`, and `pnpm build` succeed (plus `pnpm bench:dsp` if Audio DSP changed).
6. `pnpm test:e2e --project=hardware-gpu` passes (or cross-platform `pnpm test:e2e:ci` against production `vite preview` on GPU-less machines — works identically on Windows PowerShell 5.1, macOS, and Linux).
7. New behavior or bug fixes include targeted unit or E2E regression tests.
8. Documentation (`README.md`, `CHANGELOG.md`) is updated if public flags, scripts, or APIs changed.

## Maintainer Repository Setup Notes

When publishing a new fork or repository instance:

1. Run `node scripts/configure-repo.mjs --owner <owner> --repo <repo> --email <private-email>` (optionally passing `--codeowners @<org>/<team>`, `--security-email`, `--conduct-email`, and previewing with `--dry-run`) followed by `node scripts/configure-repo.mjs --check`.
2. Ensure custom GitHub labels referenced by `.github/dependabot.yml` and `.github/ISSUE_TEMPLATE/bug_report.yml` exist in **Settings -> Labels**: `triage`, `dependencies`, `rust`, `typescript`, and `ci`.
3. Enable GitHub Pages with **Build and deployment -> Source: GitHub Actions** if deploying `apps/sandbox` via `.github/workflows/pages.yml`.

## License

By contributing to 3.engine, you agree that your contributions will be dual-licensed under the [Apache License, Version 2.0](./LICENSE-APACHE) or the [MIT License](./LICENSE-MIT), at your option.
