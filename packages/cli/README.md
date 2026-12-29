# @gerry-engine/cli

Zero-dependency CLI (`gerry`) for Gerry Engine standalone projects:

- `gerry wasm ensure`: verify local cache or download SHA-256-pinned `.wasm` release binaries over HTTPS from allow-listed GitHub hosts (`github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`), writing atomically via `.part` files.
- `gerry wasm fetch`: force re-download and verification.
- `gerry wasm verify [--attestation] [--bundle <path>]`: verify local SHA-256 hashes and Sigstore provenance via `gh attestation verify`.
- `gerry wasm status`: inspect `gerry.lock.json`, cache directory, and environment overrides (`GERRY_WASM_DIR`, `GERRY_WASM_MIRROR`, `GERRY_OFFLINE`, `GERRY_STRICT`).
- `gerry upgrade [--to X.Y.Z]`: lockstep bump of `@gerry-engine/*` dependencies and `gerry.lock.json`.
- `gerry cook scene <scene.gscene.json> [--root <dir>] [--json]`: validate `gerry.scene/1` manifests, hierarchy topology, `.gcol` collision groups, `.vat.json` manifests, and audio emitters.
- `gerry cook <collision|vat|mesh> <in> <out> [options]`: run the bundled offline asset cooker pipeline (`--cook-collision`, `--cook-vat`, `--cook-mesh` 3-tier LODs).
- `gerry doctor [--url <http://...>] [--bundle <distDir>]`: diagnose Node.js version, COOP/COEP `_headers` & strict CSP, lock parity, Mode A eager startup bundle (`<= 160 KiB` + zero eager Three.js), and Wasm `sim_abi_version()` / `dsp_abi_version()` compatibility.

## Security & Exit Codes

- Exit `0`: success
- Exit `1`: invalid usage / missing config / failed verification
- Exit `2`: SHA-256 integrity mismatch (corrupted `.part` deleted, cache untouched)
- Exit `3`: offline cache miss (`GERRY_OFFLINE=1` without local mirror)

Zero `postinstall` or install lifecycle scripts. Dual-licensed under `Apache-2.0 OR MIT`.
