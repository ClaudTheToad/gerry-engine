# Contributing to Gerry Engine

Thank you for your interest in contributing to **Gerry Engine**!

## Prerequisites

- **Rust** (`>= 1.90` MSRV; `stable` toolchain configured via [`rust-toolchain.toml`](./rust-toolchain.toml)) with the `wasm32-unknown-unknown` target, `rustfmt`, and `clippy`:
  ```bash
  rustup target add wasm32-unknown-unknown
  rustup component add rustfmt clippy
  ```
- **Node.js** `^22.22.2 || ^24.15.0 || >=26.0.0` (see [`.nvmrc`](./.nvmrc) and `engines.node` in [`package.json`](./package.json))
- **pnpm** `10.22.0` (managed via `packageManager` in [`package.json`](./package.json) / Corepack)
- **Playwright Chromium** (for browser E2E gates):
  ```bash
  pnpm exec playwright install chromium
  ```

## Local Development Setup

> **Windows PowerShell 5.1 & pnpm 10 Note:** Chain commands with `;` instead of `&&` in PowerShell 5.1, and pass flags directly to `pnpm` scripts without `--` (e.g. `pnpm preflight --changed --json`). See [`AGENTS.md`](./AGENTS.md) for concise internal contributor invariants.

### Unified Preflight (`pnpm preflight`)

Run [`scripts/preflight.mjs`](./scripts/preflight.mjs) to schedule affected checks automatically or run full matrices:

```powershell
pnpm preflight --changed --json   # Default: schedules only checks affected by git diff/status
pnpm preflight --fast             # < 15s core checks: typecheck, schemas, agent-context, names, ABI, unit-parallel Vitest
pnpm preflight --full             # Full PR matrix: Rust fmt/clippy/test + packages + cooker + build + doctor + headless sims
pnpm preflight --e2e              # Playwright CI suite (pnpm test:e2e:ci)
```

### Underlying Commands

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

# 6. Run Playwright E2E verification suites (audio-standalone, foundry, gates — 16 tests per profile)
pnpm test:e2e --project=hardware-gpu      # Local hardware WebGPU + WebGL 2 + AudioWorklet + CDP Reflow
pnpm test:e2e:ci                          # Cross-platform CI SwiftShader profile against production `vite preview`

# 7. Run strict local Gate 0.4 Audio DSP wall-clock benchmark (optional, run on idle CPU)
pnpm bench:dsp

# 8. Start The Foundry Breach 3D & Sector 2D showcase (http://127.0.0.1:5173)
pnpm dev
```

### Feature Matrix & Wasm Target Verification (Rust)

Because `cargo test --workspace` only compiles the default `dim3` host target of `gerry-sim` and `gerry-engine`, run the full feature and `wasm32-unknown-unknown` Clippy/test matrix when touching simulation, physics, acoustics, DSP, or facade crate code:

```bash
cargo clippy --locked --workspace --all-targets -- -D warnings
cargo clippy --locked -p gerry-sim --target wasm32-unknown-unknown -- -D warnings
cargo clippy --locked -p gerry-sim --target wasm32-unknown-unknown --features relaxed-simd -- -D warnings
cargo clippy --locked -p gerry-audio-dsp --target wasm32-unknown-unknown -- -D warnings
cargo clippy --locked -p gerry-engine --target wasm32-unknown-unknown --no-default-features --features abi,sim,dim3 -- -D warnings
cargo clippy --locked -p gerry-sim --no-default-features --features dim2 --all-targets -- -D warnings
cargo clippy --locked -p gerry-sim --features deterministic --all-targets -- -D warnings
cargo clippy --locked -p gerry-sim --no-default-features --features dim2,deterministic --all-targets -- -D warnings
cargo clippy --locked -p gerry-engine --no-default-features --features abi,sim,dim2,deterministic --all-targets -- -D warnings

cargo test --locked -p gerry-sim --no-default-features --features dim2
cargo test --locked -p gerry-sim --features deterministic
cargo test --locked -p gerry-sim --no-default-features --features dim2,deterministic
cargo test --locked -p gerry-engine
cargo bench --locked -p gerry-sim --no-run
```

## Cross-Layer ABI Codegen Rule

`packages/abi/src/index.ts` and `packages/audio-host/src/abi.generated.ts` are **auto-generated** from Rust `#[repr(C)]` definitions and `core::mem::offset_of!` assertions in `crates/gerry-abi`.

- **Never edit generated bindings by hand.**
- After changing any struct, constant, or offset in `crates/gerry-abi`, regenerate and verify:
  ```bash
  cargo run -p xtask -- codegen-abi
  cargo run -p xtask -- codegen-abi --check
  ```
- CI runs `cargo run --locked -p xtask -- codegen-abi --check` (alongside `pnpm gen:schemas --check` and `pnpm gen:agent-context --check`) and fails if generated bindings or agent docs drift.

## Code Style & Quality Standards

- **Rust**:
  - Format all crates with `cargo fmt --all` (CI enforces `cargo fmt --all -- --check`).
  - Zero warnings under `cargo clippy --workspace --all-targets -- -D warnings`.
  - Keep fixed-memory static arenas genuinely zero-initialized (`.bss`) so Wasm binaries stay compact and well below the W3C/V8 data-segment limit.
  - Keep `crates/gerry-abi`, `crates/gerry-audio-dsp`, and `crates/gerry-engine` (with `sim` disabled) strictly `#![no_std]` on `wasm32-unknown-unknown` with zero JS imports.
  - Never enable global `+relaxed-simd` on deterministic simulation/physics code paths.
- **TypeScript / WebGPU / AudioWorklet**:
  - Maintain strict zero-allocation invariants inside `processQuantum()`, render loops, and `ZeroGcTelemetryHud`.
  - Keep `packages/runtime/src/runtime-core.ts` strictly DOM-free (isometric Worker + Main Thread parity).
  - Never introduce `backdrop-filter` or active-gameplay DOM layout reflows in `@gerry-engine/ui-layer`.
  - Follow [`.editorconfig`](./.editorconfig) (UTF-8, LF line endings, 4 spaces for Rust, 2 spaces for TS/JS/JSON/YAML/MD).

## Pull Request Checklist

Before opening a pull request, verify:

1. `cargo fmt --all -- --check` passes.
2. `cargo clippy --locked --workspace --all-targets -- -D warnings` (plus `wasm32-unknown-unknown` targets and `dim2` / `deterministic` / `dim2,deterministic` / `relaxed-simd` features when Rust crates change) passes.
3. `cargo test --locked --workspace` plus `dim2`, `deterministic`, and `dim2,deterministic` feature tests pass.
4. `cargo run --locked -p xtask -- codegen-abi --check` and `XTASK_REQUIRE_WASM_BINARIES=1 cargo test --locked -p xtask` pass.
5. `pnpm build:wasm`, `pnpm typecheck`, `pnpm gen:schemas --check`, `pnpm gen:agent-context --check`, `node scripts/build-packages.mjs --copy-notices`, `pnpm verify:packages`, `pnpm test:ts`, `pnpm cook:asset --self-test`, `pnpm build`, `pnpm check:names`, and `pnpm configure:repo --check` succeed (or run `pnpm preflight --full`; run `node scripts/build-packages.mjs --sync-cooker-only` if `tools/asset-cooker/` changed, plus `pnpm bench:dsp` if Audio DSP changed).
6. `pnpm test:e2e --project=hardware-gpu` passes (or cross-platform `pnpm test:e2e:ci` against production `vite preview` on GPU-less machines — works identically on Windows PowerShell 5.1, macOS, and Linux).
7. New behavior or bug fixes include targeted unit or E2E regression tests.
8. Documentation (`README.md`, `CHANGELOG.md`, `THIRD_PARTY_NOTICES.md`, `docs/*`) is updated if public flags, scripts, assets, or APIs changed (run `node scripts/gen-claims.mjs --sizes <size-report.json> --check --require-markers` when Wasm or package sizes change).

## Maintainer Repository Setup Notes

When publishing a new fork or repository instance:

1. Run `node scripts/configure-repo.mjs --owner <owner> --repo <repo> --email <private-email>` (optionally passing `--codeowners @<org>/<team>`, `--security-email`, `--conduct-email`, and previewing with `--dry-run`) followed by `node scripts/configure-repo.mjs --check --expected-repo <owner>/<repo>`.
2. Ensure custom GitHub labels referenced by `.github/dependabot.yml` and `.github/ISSUE_TEMPLATE/bug_report.yml` exist in **Settings -> Labels**: `triage`, `dependencies`, `rust`, `typescript`, and `ci`.
3. See [`docs/DEPLOYMENT.md`](./docs/DEPLOYMENT.md) for static hosting and optional Cloudflare Pages Mode A deployment via `.github/workflows/cloudflare-pages.yml`.

## License

By contributing to Gerry Engine, you agree that your contributions will be licensed under the [Creative Commons Attribution 4.0 International License (`CC-BY-4.0`)](./LICENSE-CC-BY-4.0).
