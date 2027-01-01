# {{PROJECT_NAME}}

Built with **Gerry Engine {{ENGINE_VERSION}}** (`{{MODE}}` mode, `{{LOOK_PRESET}}` Look-Dev preset).

## Commands

- `{{PM_RUN}} dev`: Verify/fetch Wasm binaries and start Vite 8 dev server (with COOP/COEP + strict CSP + `.gscnb` MIME headers)
- `{{PM_RUN}} build`: Typecheck and build production static bundle into `dist/` (including `dist/wasm/`)
- `{{PM_RUN}} preview`: Preview the built `dist/` bundle locally with isolation/CSP headers
- `{{PM_RUN}} typecheck`: Run TypeScript check (`tsc --noEmit`)
- `{{PM_RUN}} cook:scene`: Validate and pack `assets/level.gscene.json` into a binary `.gscnb` bundle
- `{{PM_RUN}} inspect`: Run strict static/geometry/material inspection on `assets/level.gscene.json`
- `{{PM_RUN}} sim`: Run headless deterministic simulation & spatial oracle checks (`gerry sim`)
- `{{PM_RUN}} test:e2e`: Run Playwright E2E boot, Mode A `worker-sab`, `crossOriginIsolated`, CSP & Wasm verification (`e2e/smoke.spec.ts`)
- `{{PM_RUN}} wasm:ensure`: Ensure pinned `.wasm` binaries exist in local cache
- `{{PM_RUN}} wasm:verify`: Verify SHA-256 hashes and Sigstore provenance via `gh attestation verify`
- `{{PM_RUN}} doctor`: Check Node.js version, COOP/COEP/CSP `_headers`, lock parity, and Wasm ABI version (run `{{PM_EXEC}} gerry doctor --bundle dist` after `build` to verify the Mode A entry budget)
- `{{PM_RUN}} doctor:bundle`: Inspect built `dist/` Mode A eager bundle budget (`<= 160 KiB`) and headers
- `{{PM_RUN}} upgrade`: Upgrade `@gerry-engine/*` packages and `gerry.lock.json` (`--migrate-abi` for ABI major bumps)

## Look-Dev, Procedural PBR, VFX & Live Inspector

- **Starter Look-Dev (`src/game.ts` & `assets/level.gscene.json`)**: Boots with `g.scene.applyLookPreset('{{LOOK_PRESET}}')` and zero-fetch procedural PBR surfaces (`materialPreset: 'painted-steel' | 'concrete' | 'brushed-metal'`, `antiTiling: 'hex'`, `specularAa: true`).
- **Live Tweaks & Presets**: Switch across `'foundry-breach'`, `'golden-hour'`, `'alpine-daylight'`, `'overcast-noir'`, `'neon-cyber'`, and `'studio-clean'` via `g.scene.applyLookPreset(...)` / `g.scene.setLook(...)` (supports SMAA, Contact Shadows, Dual-Kawase Bloom, Godrays, RCAS sharpening, and SH9 probes) or import preset metadata without Three.js from `@gerry-engine/runtime/look`.
- **Particles & Ribbons (`g.vfx`)**: Trigger deterministic bursts, continuous emitters, and soft-depth ribbons (`g.vfx.burst`, `g.vfx.spawnEmitter`, `g.vfx.attachTrail`) using WebGPU Compute SoA + Indirect Instancing (and CPU SoA fallback on WebGL 2).
- **Live Inspector**: Open `?inspector=1` to attach `EngineInspectorController` (`window.__GERRY_INSPECTOR__`), or open a second tab at `?noBoot=1&companion=1` in inspector-enabled shells.

## Binary Scene Bundles (`.gscnb`)

Cook `.gscene.json` scenes into single-fetch binary `.gscnb` containers under `public/scenes/` (or configure `sceneBundlesDir` in `vite.config.ts`):

```bash
{{PM_EXEC}} gerry cook scene assets/level.gscene.json --bundle public/scenes/level.gscnb
# or pack directly with deterministic --check:
{{PM_EXEC}} gerry cook bundle assets/level.gscene.json --out public/scenes/level.gscnb --check
```

`public/_headers` and `@gerry-engine/vite-plugin` serve `/scenes/*.gscnb` with `Content-Type: application/octet-stream` and `Cross-Origin-Resource-Policy: same-origin`.

## License

Licensed under the [MIT License](https://opensource.org/licenses/MIT). See `LICENSE`.
