# @gerry-engine/cli

Zero-dependency CLI (`gerry`) for Gerry Engine `v0.6.6` (ABI `0x0004_0000`) standalone projects:

- `gerry wasm ensure|fetch|verify|status`: verify local cache or fetch SHA-256-pinned `.wasm` release binaries over HTTPS from allow-listed GitHub hosts (`github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`), write atomically via `.part` files, and verify Sigstore provenance via `gh attestation verify`.
- `gerry upgrade [--to X.Y.Z] [--no-fetch] [--force]`: lockstep bump of `@gerry-engine/*` dependencies and `gerry.lock.json` (`--migrate-abi` for ABI major upgrades).
- `gerry cook scene <scene.gscene.json> [--root <dir>] [--bundle [<out.gscnb>]] [--strict] [--json]`: validate `gerry.scene/1` manifests (including v0.6 Look-Dev `environment`, `.cube` LUTs, and procedural PBR fields), parent hierarchy topology, `.gcol` collision groups, `.vat.json` manifests, and audio emitters.
- `gerry cook bundle <scene.gscene.json> [--out <out.gscnb>] [--root <dir>] [--check] [--json]`: pack `gerry.scene/1` + deduplicated relative assets (`.glb`, `.ktx2`, `.gcol`, `.gab`, `.f16z`, `.cube`, etc.) into a single-fetch binary `.gscnb` (`gerry.gscene.bin/1`) container.
- `gerry cook <collision|vat|mesh|ktx2|gltf|self-test> <in> <out> [options]`: run the bundled offline asset cooker pipeline (`--cook-collision`, `--cook-vat`, `--cook-mesh` 3-tier LODs + `--specular-aa` 0.08 roughness floor).
- `gerry inspect <scene|gscnb|glb|gcol|ktx2|vat> [--strict] [--json]`: passive Draft 2020-12 schema and 15-axis OBB SAT spatial oracle diagnostics (`ot`, uncovered meshes, ghost colliders, static overlaps) with zero user JS execution.
- `gerry sim <entry.ts|mjs> [--scene <path>] [--ticks <N>] [--trace <in|bug-bundle.json>] [--record <out>] [--spatial-check] [--assert-determinism] [--audio-dsp] [--json]`: execute `defineGame()` headlessly via `@gerry-engine/gameplay/headless` (`SpatialOracle` + `gerry.trace/1`, or replay redacted `gerry.bugreport/1` diagnostic bundles).
- `gerry bugreport [--out <path>] [--bundle <distDir>] [--trace <trace.json>] [--json]`: generate and validate redacted `gerry.bugreport/1` diagnostic bundles (`gerry-bugreport.v1.schema.json`).
- `gerry scene patch` / `gerry trace diff` / `gerry doc <truth|lookup|schema|diagnose>`: atomic scene patching, deterministic trace diffing, and agent-readable schema/error lookups (`GE_E001..GE_E012`).
- `gerry doctor [--url <http://...>] [--bundle <distDir>] [--max-entry-bytes <N>]`: verify Node.js compatibility, multi-host `public/_headers` COOP/COEP & strict CSP, `gerry.lock.json` parity, Wasm `sim_abi_version()` / `dsp_abi_version()` + `GERRY_ABI_LAYOUT_HASH`, `FEATURE_POLISH` (`12`), and Mode A eager startup JS size (`<= 160 KiB` / `163,840 B`, zero eager `three` imports).

## Security & Exit Codes

- Exit `0`: success
- Exit `1`: invalid usage / missing config / failed verification
- Exit `2`: SHA-256 integrity mismatch (corrupted `.part` deleted, cache untouched)
- Exit `3`: offline cache miss (`GERRY_OFFLINE=1` without local mirror)

Zero `postinstall` or install lifecycle scripts. Licensed under `MIT`. See [`LICENSE`](../../LICENSE) and [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).
