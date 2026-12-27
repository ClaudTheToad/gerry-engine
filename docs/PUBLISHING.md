# Gerry Engine Publishing & Release Guide

Gerry Engine separates **signed release artifact creation** (`.github/workflows/release.yml`) from **irreversible registry publication** (`.github/workflows/publish.yml`).

## Release & Provenance Pipeline (`release.yml`)

Pushing a semver tag (`vX.Y.Z`) runs `release.yml`:

1. **`build` job** (`contents: read`):
   - Validates tag parity across `Cargo.toml`, all depth-1 `packages/*/package.json` and `apps/*/package.json` manifests, and `CHANGELOG.md`.
   - Enforces `pnpm check:names` and `node scripts/configure-repo.mjs --check`.
   - Runs full Rust lint/Clippy/feature tests, builds optimized zero-glue Wasm binaries, and runs TypeScript typechecks, Vitest suites, and sandbox builds.
   - Packages deterministic tarballs (`gerry-engine-wasm-<tag>.tar.gz`, `gerry-engine-sandbox-<tag>.tar.gz`, `gerry-engine-template-<tag>.tar.gz`), generates `release-manifest.json` (`scripts/gen-release-manifest.mjs`) and `size-report.json` (`scripts/measure-sizes.mjs`), and writes `SHA256SUMS.txt`.
2. **`publish` job** (`contents: write`, `id-token: write`, `attestations: write`):
   - Re-verifies `SHA256SUMS.txt`.
   - Generates Sigstore OIDC build provenance (`actions/attest-build-provenance`) and captures the offline bundle as `attestation.sigstore.json`.
   - Creates a **draft** GitHub Release for maintainer review.

## Registry Publication (`publish.yml`)

Publishing the draft GitHub Release (`release: types: [published]`) triggers `.github/workflows/publish.yml`:

- **Prerelease safety**: Prerelease tags (`vX.Y.Z-rc.N`, `draft`, or `prerelease: true`) are **never** published to crates.io or npm.
- **Asset verification**: `verify-assets` downloads the release assets, checks `SHA256SUMS.txt`, and runs `gh attestation verify` against `--repo alexandrecoutu82-source/gerry-engine --signer-workflow alexandrecoutu82-source/gerry-engine/.github/workflows/release.yml` (with `--bundle attestation.sigstore.json`).

### crates.io Order

Crates are published via `rust-lang/crates-io-auth-action` (OIDC Trusted Publishing) in strict topological order:

1. `gerry-abi` (`crates/gerry-abi`)
2. Wait for sparse index availability (`cargo info gerry-abi@<version>`)
3. `gerry-audio-dsp` (`crates/gerry-audio-dsp`) and `gerry-sim` (`crates/gerry-sim`)

`crates/xtask` stays `publish = false`. Compiled `.wasm` binaries are distributed as signed GitHub Release assets, never inside crates.io tarballs.

### npm Multi-Entry Standard ESM Build

`scripts/build-packages.mjs` compiles publishable TypeScript packages into **multi-entry standard ESM** using `tsc -b` (`.d.ts` declarations) + **Rolldown** (Vite 8's bundler) with zero `?worker&url` or base64-inlined Wasm in `dist/`:

- Worker/worklet references become `new URL('./<entry>.js', import.meta.url).href`.
- `basis_transcoder.wasm` is copied into `packages/renderer-webgpu/dist/basis_transcoder.wasm` and loaded via `new URL('./basis_transcoder.wasm', import.meta.url).href` (preserving strict `connect-src 'self'` CSP).
- `scripts/verify-packages.mjs` enforces `exports`, `types`, `files`, `publishConfig` (`access: "public"`, `provenance: true`), `LICENSE-MIT`, `LICENSE-APACHE`, `THIRD_PARTY_NOTICES.md`, zero `postinstall` scripts, and clean `dist/` output.

### First-Time Trusted Publishing Bootstrap

npm and crates.io require a package/crate to exist before configuring an OIDC Trusted Publisher:

1. Perform the initial `0.2.0` bootstrap publish with a short-lived 2FA/granular token (local or protected environment), then revoke the token immediately.
2. Register `publish.yml` (`environment: npm` / `environment: crates-io`) as the Trusted Publisher on each npm package and crates.io crate.
3. Subsequent releases publish purely via short-lived OIDC tokens with zero long-lived secrets stored in GitHub Actions.
