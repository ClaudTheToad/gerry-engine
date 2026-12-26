# Contributing to 3.engine

Thank you for your interest in contributing to **3.engine**!

> **Maintainer Note:** Before publishing your repository or fork, search and replace the `OWNER/3.engine` placeholder across `Cargo.toml`, `package.json`, `CONTRIBUTING.md`, `SECURITY.md`, `CHANGELOG.md`, and `.github/` with your GitHub organization or username.

## Prerequisites

- **Rust** (`>= 1.90` MSRV; `stable` toolchain configured via [`rust-toolchain.toml`](./rust-toolchain.toml)) with the `wasm32-unknown-unknown` target, `rustfmt`, and `clippy`:
  ```bash
  rustup target add wasm32-unknown-unknown
  rustup component add rustfmt clippy
  ```
- **Node.js** `>= 22.0.0` (see [`.nvmrc`](./.nvmrc))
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
pnpm test:e2e

# 7. Start the interactive 50,000-entity sandbox (http://127.0.0.1:5173)
pnpm dev
```

### Feature Matrix Verification (Rust Simulation)

Because `cargo test --workspace` only compiles the default `dim3` feature of `engine-sim`, run the full feature matrix when touching simulation, physics, or acoustics code:

```bash
cargo test -p engine-sim --no-default-features --features dim2
cargo test -p engine-sim --features deterministic
cargo test -p engine-sim --no-default-features --features dim2,deterministic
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
2. `cargo clippy --workspace --all-targets -- -D warnings` passes.
3. `cargo test --workspace` plus `dim2` and `deterministic` feature tests pass.
4. `cargo run -p xtask -- codegen-abi --check` passes.
5. `pnpm build:wasm`, `pnpm typecheck`, `pnpm test:ts`, and `pnpm build` succeed.
6. `pnpm test:e2e` passes (or `CI=1 pnpm test:e2e -- --project=ci-software` on GPU-less machines).
7. New behavior or bug fixes include targeted unit or E2E regression tests.
8. Documentation (`README.md`, `CHANGELOG.md`) is updated if public flags, scripts, or APIs changed.

## License

By contributing to 3.engine, you agree that your contributions will be dual-licensed under the [Apache License, Version 2.0](./LICENSE-APACHE) or the [MIT License](./LICENSE-MIT), at your option.
