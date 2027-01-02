# Standalone Game Template & `gerry` CLI

Create a standalone **Gerry Engine v0.6.6** project without cloning the monorepo or installing Rust:

```bash
npm create gerry-game@latest my-game
# Non-interactive:
npx create-gerry-game my-game --yes --pm pnpm --mode 3d
```

## Project Layout

```text
my-game/
├── index.html                # Canvas & UI root + boot styling
├── package.json              # @gerry-engine/* pins, predev/prebuild/pretest:e2e "gerry wasm ensure"
├── gerry.lock.json           # Trust anchor: SHA-256 + byte lengths + signer workflow
├── gerry.config.json         # Optional wasm.dir / wasm.cacheDir / strict overrides
├── vite.config.ts            # Uses gerryEngine({ sceneBundlesDir? }) & createBasisEsmShimPlugin()
├── tsconfig.json
├── playwright.config.ts
├── LICENSE                   # MIT License
├── AGENTS.md                 # Concise project-local game authoring & CLI rules
├── assets/
│   └── level.gscene.json     # Starter gerry.scene/1 Look-Dev & height fog manifest
├── public/
│   ├── _headers              # COOP/COEP/CORP + strict CSP + isolated Basis worker CSP + .gscnb MIME
│   ├── favicon.svg
│   └── manifest.webmanifest
├── src/
│   ├── game.ts               # defineGame() quickstart (Look-Dev, procedural PBR, 3D or 2D template)
│   ├── game.worker.ts        # hostGameWorker(() => import('./game'))
│   ├── main.ts               # Lazy createGame() bootstrap (keeps Mode A entry < 10 KB)
│   ├── styles.css
│   └── vite-env.d.ts
├── e2e/smoke.spec.ts         # Playwright boot & Wasm 200 verification
└── .github/workflows/ci.yml  # Strict verification + build CI
```

## Verified Wasm Resolution & `gerry` CLI

`@gerry-engine/vite-plugin` resolves Wasm binaries in the following order:

1. Explicit plugin option (`wasmDir` or `wasm.dir`)
2. `GERRY_WASM_DIR` environment variable (useful for monorepo contributors pointing to `packages/abi/wasm`)
3. `gerry.config.json` (`wasm.dir`)
4. `ensureWasm()` from `@gerry-engine/cli` using `gerry.lock.json`

### Security & Integrity Guarantees (`gerry wasm ...`)

- **Cache-first**: Valid SHA-256 cache hits (`node_modules/.cache/gerry-engine/wasm/<version>/`) make **zero network requests**.
- **Transport hardening**: HTTPS-only, no embedded URL credentials, strict host allow-list (`github.com`, `objects.githubusercontent.com`, `release-assets.githubusercontent.com`), max `3` redirects, and `bytes * 1.01` size cap.
- **Atomic writes**: Downloads stream to a temporary `.part` file, compute SHA-256, reject mismatches with **exit code `2`** (deleting `.part` and leaving existing files untouched), and rename atomically on match.
- **Sigstore provenance**: `gerry wasm verify --attestation` (and `GERRY_STRICT=1` / `CI=true`) executes:
  ```bash
  gh attestation verify <file> \
    --repo ClaudTheToad/gerry-engine \
    --signer-workflow ClaudTheToad/gerry-engine/.github/workflows/release.yml \
    --source-ref refs/tags/<tag> \
    --deny-self-hosted-runners \
    --bundle attestation.sigstore.json
  ```
- **Offline & Mirror environments**:
  - `GERRY_WASM_MIRROR=<url|dir>`: Fetch or copy from an HTTPS mirror or local directory (`file://` or filesystem path); SHA-256 pinning remains mandatory.
  - `GERRY_OFFLINE=1`: Fails fast on remote cache misses (exit code `3`) with remediation instructions, while still permitting verified local-directory mirrors.
  - `GERRY_STRICT=1`: Enforces mandatory Sigstore attestation verification.

### Diagnostics, Scenes, Simulation & Upgrades

- `gerry doctor [--url <http://...>] [--bundle <distDir>] [--max-entry-bytes <N>]`: Checks Node.js engine compatibility (`^22.22.2 || ^24.15.0 || >=26.0.0`), multi-host `public/_headers` COOP/COEP + CSP isolation, `gerry.lock.json` vs `package.json` parity, instantiates cached `.wasm` binaries to verify `sim_abi_version()` / `dsp_abi_version()` + `GERRY_ABI_LAYOUT_HASH` (`0x0004_0000`) & `FEATURE_POLISH` (`12`), and (with `--bundle dist`) audits the Mode A eager startup JS graph (`<= 160 KiB` default limit and zero eager `three` imports).
- `gerry cook scene <level.gscene.json> [--bundle [<out.gscnb>]]` / `gerry cook bundle <level.gscene.json> --out public/scenes/level.gscnb`: Validates `gerry.scene/1` manifests and packs single-fetch binary `.gscnb` containers (`gerry.gscene.bin/1`).
- `gerry cook mesh <in.glb> <out.glb> [--lods 1.0,0.5,0.25] [--specular-aa]`: Quantizes `.glb` meshes with 3-tier LODs and optional `0.08` roughness Specular AA clamping.
- `gerry inspect <scene.gscene.json|.gscnb|.glb|.gcol> --strict --json`, `gerry sim src/game.ts --ticks 300 --spatial-check --assert-determinism --json`, and `gerry bugreport` / `gerry sim --trace <bug-bundle.json>`: Passive spatial/schema inspection, headless deterministic simulation verification, and redacted `gerry.bugreport/1` diagnostic bundle export & replay.
- `gerry upgrade [--to X.Y.Z]`: Updates `@gerry-engine/*` pins in `package.json` and `gerry.lock.json` in lockstep, refusing unsafe cross-minor downgrades unless `--force` is supplied.
