# Gerry Engine v0.6.1 Look-Dev Showcase

Minimal standalone 3D example (`src/game.ts` under 30 lines) demonstrating:

- **All 6 canonical Look-Dev presets** (`foundry-breach`, `golden-hour`, `alpine-daylight`, `overcast-noir`, `neon-cyber`, `studio-clean`) via `g.scene.applyLookPreset(...)` and `[P]` / HUD preset buttons.
- **Live Look-Dev patching** via `g.scene.setLook(...)` (`[L]` exposure + fog boost or live sliders over typed `commands` RPC).
- **Zero-fetch Procedural PBR & Surface Quality** (`wet-asphalt`, `concrete`, `brushed-metal`, `painted-steel` with `antiTiling: 'hex'` on Desktop WebGPU and zero-sampler `specularAa: true`).
- **Mode A Worker Isolation** importing preset metadata from `@gerry-engine/runtime/look` with zero eager `three` imports on the Main Thread (`?inspector=1` enables the 4-tab live inspector).

## Run & Verify

```powershell
pnpm install
pnpm dev
```

Verify headless determinism & spatial layout from the monorepo root:

```powershell
node packages/cli/bin/gerry.mjs sim examples/lookdev-showcase/src/game.ts --ticks 120 --assert-determinism --spatial-check --json
```

## License

Licensed under `CC-BY-4.0`. See [`LICENSE-CC-BY-4.0`](../../LICENSE-CC-BY-4.0) and [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).
