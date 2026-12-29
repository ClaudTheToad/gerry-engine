# @gerry-engine/vite-plugin

Vite 8 plugins for **Gerry Engine** applications:

- Cross-Origin Isolation (`COOP: same-origin`, `COEP: require-corp`, `CORP: same-origin`) for `SharedArrayBuffer` + `OffscreenCanvas` (Mode A)
- Layered strict Content-Security-Policy (`'wasm-unsafe-eval'` only on document & engine worker; `'unsafe-eval'` strictly quarantined inside `basis-transcoder.worker*`)
- Basis Universal UMD-to-ESM shim & `zstddec.module.js` CSP-safe `atob` decode rewrite (`createBasisEsmShimPlugin`) for static `{ type: 'module' }` workers with zero `blob:` URLs or `data:` fetches
- Binary scene bundle (`.gscnb`) MIME (`application/octet-stream`), `CORP: same-origin`, `assetsInclude: ['**/*.gscnb']`, and optional `sceneBundlesDir` / `gscnbDir` / `sceneBundles` dev serving & `dist/` copy
- Mode-aware (`mode: '3d' | '2d'`, `gerry.config.json`, or `gerry.lock.json`) `/wasm/*.wasm` dev serving and `dist/wasm/*.wasm` build copying with automatic resolution order:
  1. Explicit `wasmDir` / `wasm.dir` option
  2. `GERRY_WASM_DIR` environment variable
  3. `gerry.config.json` (`wasm.dir`)
  4. `@gerry-engine/cli` `ensureWasm()` fallback (reading `gerry.lock.json`)

## Usage

```ts
import { defineConfig } from 'vite';
import { createBasisEsmShimPlugin, gerryEngine } from '@gerry-engine/vite-plugin';

export default defineConfig({
  base: './',
  plugins: gerryEngine({
    namePrefix: 'my-game',
    mode: '3d', // or '2d'
    // sceneBundlesDir: './scenes',
  }),
  worker: {
    format: 'es',
    plugins: () => [createBasisEsmShimPlugin('my-game-worker')],
  },
});
```

## License

Dual-licensed under `Apache-2.0 OR MIT`. See `LICENSE-APACHE`, `LICENSE-MIT`, and `THIRD_PARTY_NOTICES.md`.
