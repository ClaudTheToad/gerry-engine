# Gerry Engine Naming Policy & Migration Guard

Gerry Engine unifies all public npm packages, Rust crates, compiled WebAssembly binaries, and UI identifiers under the `gerry` / `@gerry-engine` namespace.

## Canonical Identifier Table

| Domain | Identifier | Location | Visibility |
| :--- | :--- | :--- | :--- |
| npm packages | `@gerry-engine/abi`, `@gerry-engine/audio-host`, `@gerry-engine/audio`, `@gerry-engine/audio-three`, `@gerry-engine/audio-babylon`, `@gerry-engine/audio-pack`, `@gerry-engine/platform-input`, `@gerry-engine/ui-layer`, `@gerry-engine/renderer-webgpu`, `@gerry-engine/runtime`, `@gerry-engine/gameplay`, `@gerry-engine/vite-plugin`, `@gerry-engine/cli`, `@gerry-engine/mcp`, `create-gerry-game` | `packages/*` | Public (`@gerry-engine/*` + unscoped CLI scaffolder) |
| Private apps | `@gerry-engine/sandbox`, `@gerry-engine/bench-harness` | `apps/*` | Private (`private: true`) |
| Rust crates | `gerry-abi`, `gerry-polish`, `gerry-sim`, `gerry-audio-dsp`, `gerry-engine` | `crates/gerry-*` | crates.io target (`0.6.1` published; `gerry-polish` & `0.6.6` pending Trusted Publishing bootstrap) |
| Rust build tooling | `xtask` | `crates/xtask` | Private (`publish = false`) |
| Wasm binaries | `gerry_sim_simd128.wasm`, `gerry_sim_relaxed.wasm`, `gerry_sim_2d_simd128.wasm`, `gerry_sim_2d_relaxed.wasm`, `gerry_audio_dsp.wasm`, `gerry_audio_dsp.lite.wasm` | `packages/abi/wasm/` & GitHub Releases | Signed release assets |
| UI CSS & AudioWorklet | `.ge-*` classes, `gerry-audio-dsp-processor` | `packages/ui-layer`, `packages/audio-host` | Public runtime DOM/Audio contract |
| GitHub repository | `ClaudTheToad/gerry-engine` | Provenance, `gerry.lock.json`, `Cargo.toml`, `package.json` | Canonical GitHub repo slug |

## Repository Slug Rule

The GitHub repository slug **`ClaudTheToad/gerry-engine`** is pinned across Sigstore OIDC certificate SANs, `gh attestation verify --repo ... --signer-workflow ...`, npm provenance `repository.url`, and `gerry.lock.json`. Keep this slug consistent unless performing a coordinated transfer and re-release.

## Lockstep Versioning (`0.6.6`)

During `0.x`, every Rust crate, workspace `package.json`, and `CHANGELOG.md` release heading moves in lockstep (`scripts/bump-version.mjs`):

```bash
node scripts/bump-version.mjs 0.6.6 --date 2027-01-01
node scripts/bump-version.mjs --check 0.6.6
```

## Automated Naming Guard (`pnpm check:names`)

`scripts/rename-codemod.mjs` and `scripts/rename-map.json` enforce zero regression back to legacy pre-`0.2.0` scope, crate, CSS prefix, or old repository identifiers across the workspace:

- `node scripts/rename-codemod.mjs --check` (`pnpm check:names`) runs on every CI `lint` job and in `release.yml`.
- Historical `CHANGELOG.md` `[0.1.0]` notes, `scripts/configure-repo.mjs` sentinel detectors, and host path-leak tests remain allow-listed explicitly in `scripts/rename-map.json`.
