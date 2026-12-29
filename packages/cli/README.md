# @gerry-engine/cli

Zero-dependency CLI (`gerry`) for Gerry Engine standalone projects:

- `gerry wasm ensure`: verify local cache or download SHA-256-pinned `.wasm` release binaries over HTTPS from allow-listed GitHub hosts (`github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`), writing atomically via `.part` files.
- `gerry wasm fetch`: force re-download and verification.
- `gerry wasm verify [--attestation] [--bundle <path>]`: verify local SHA-256 hashes and Sigstore provenance via `gh attestation verify`.
- `gerry wasm status`: inspect `gerry.lock.json`, cache directory, and environment overrides (`GERRY_WASM_DIR`, `GERRY_WASM_MIRROR`, `GERRY_OFFLINE`, `GERRY_STRICT`).
- `gerry upgrade [--to X.Y.Z] [--no-fetch] [--force]`: lockstep bump of `@gerry-engine/*` dependencies and `gerry.lock.json`.
- `gerry cook scene <scene.gscene.json> [--root <dir>] [--bundle [<out.gscnb>]] [--json]`: validate `gerry.scene/1` manifests, parent hierarchy topology, `.gcol` collision groups, `.vat.json` manifests, and audio emitters (optionally packing `.gscnb`).
- `gerry cook bundle <scene.gscene.json> [--out <out.gscnb>] [--root <dir>] [--check] [--json]`: pack `gerry.scene/1` + deduplicated relative assets into a single-fetch binary `.gscnb` (`gerry.gscene.bin/1`) container.
- `gerry cook <collision|vat|mesh> <in> <out> [options]`: run the bundled offline asset cooker pipeline (`--cook-collision`, `--cook-vat`, `--cook-mesh` 3-tier LODs).
- `gerry doctor [--url <http://...>] [--bundle <distDir>] [--max-entry-bytes <N>]`: diagnose Node.js version, `public/_headers` COOP/COEP & strict CSP, `gerry.lock.json` parity, Wasm `sim_abi_version()` / `dsp_abi_version()` compatibility, and (with `--bundle`) traverse eager startup JS + `modulepreload` + Vite `__vite__mapDeps` / top-level dynamic imports to verify sorted per-chunk startup size (`<= 160 KiB` / `163,840 B` default) and zero eager `three` imports.

## Security & Exit Codes

- Exit `0`: success
- Exit `1`: invalid usage / missing config / failed verification
- Exit `2`: SHA-256 integrity mismatch (corrupted `.part` deleted, cache untouched)
- Exit `3`: offline cache miss (`GERRY_OFFLINE=1` without local mirror)

Zero `postinstall` or install lifecycle scripts. Dual-licensed under `Apache-2.0 OR MIT`.
