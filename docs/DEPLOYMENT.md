# Gerry Engine Static Deployment & Live Inspector Guide

Gerry Engine (`v0.6.2`) runs identically across static hosts with and without cross-origin isolation headers by automatically selecting **Mode A** or **Mode B** at boot.

> **Local Showcase & Web Homepage:** Run `pnpm dev` (or build `apps/sandbox`) to launch the refreshed **Gerry Engine v0.6.2** showcase (*The Foundry Breach* 3D + *Sector 2D*), featuring the updated launch curtain, 4-tab Live Inspector (`Render & Bundle`, `AI & Nav`, `Audio & Hash`, `Look-Dev`), and strict-CSP zero-reflow HUD.

## Mode B (Standard Static Hosts & WebViews) vs Mode A (Cloudflare Pages)

| Capability | Standard Static Hosts & WebViews (**Mode B**) | Cloudflare Pages (**Mode A**) |
| :--- | :--- | :--- |
| **Workflow / Build** | `pnpm --filter @gerry-engine/sandbox build` (or `pnpm build` in standalone apps) | [`.github/workflows/cloudflare-pages.yml`](../.github/workflows/cloudflare-pages.yml) |
| **Vite Base Path (`VITE_BASE_PATH`)** | `./` (relocatable) or `/<subpath>/` | `/` (root origin / `.pages.dev` / custom domain) |
| **Response Headers (`public/_headers`)** | Ignored on hosts without custom header rules | **Honored** automatically via `public/_headers` (`apps/sandbox` & `create-gerry-game` scaffolds) |
| **Cross-Origin Isolation (`COOP` / `COEP`)** | `crossOriginIsolated === false` | `crossOriginIsolated === true` (`same-origin` + `require-corp`) |
| **Execution Architecture** | **Mode B**: Lazily loaded Main-Thread `EngineRuntimeCore` + `LocalBufferInputTransport` + `4 × 4,224 B` Transferable `MessagePort` pool | **Mode A**: Dedicated Sim/Render Worker + `OffscreenCanvas` + lock-free `SharedArrayBuffer` |
| **Strict Layered CSP** | Host-dependent | Enforced (`default-src 'self'`, `script-src 'self' 'wasm-unsafe-eval'`, isolated `/assets/basis-transcoder.worker*` CSP) |
| **Mode A Eager Entry Budget** | N/A (`?forceModeB=1` or non-isolated fallback) | **`<= 160 KiB` (`163,840 B`)** & **`0` eager `three` imports** (`apps/sandbox`: `~7 KB`; `create-gerry-game` starter: `< 10 KB`) |
| **Transport Compression & Caching** | Host-dependent | Edge **Brotli-11** + `Cache-Control: public, max-age=31536000, immutable` on `/assets/*` |

---

## Mode A Bundle Verification (`gerry doctor --bundle`)

Before deploying any Mode A build, run `gerry doctor --bundle` to traverse the eager startup module graph (`index.html` `<script type="module">` + `<link rel="modulepreload">` + static `import`/`export` + entry `__vite__mapDeps` / top-level dynamic imports) and verify the `<= 160 KiB` (`163,840 B`) budget and zero eager Three.js references:

```powershell
# Standalone project (built into dist/)
pnpm build
pnpm exec gerry doctor --bundle dist --json

# Monorepo sandbox verification (optional strict starter/sandbox ceiling via --max-entry-bytes)
pnpm build
node packages/cli/bin/gerry.mjs doctor --bundle apps/sandbox/dist --json
```

For Mode B deployment on standard static hosts, GitHub Pages, mobile WebViews (iOS WKWebView / Android WebView), Capacitor/Cordova/TWA shells, or instant-game portals without `COOP`/`COEP` headers:
- Build with relative `VITE_BASE_PATH=./` (the Vite template default) so assets, `/wasm/*`, and `/scenes/*.gscnb` resolve cleanly under any subpath.
- You can simulate Mode B locally at any time by appending `?forceModeB=1` to the URL.

---

## Cloudflare Pages Deployment (Mode A — Worker + `SharedArrayBuffer` + Brotli-11 + Strict CSP)

Hosting a Gerry Engine build (or `apps/sandbox`) on Cloudflare Pages unlocks full **Mode A** multithreaded Worker execution (`OffscreenCanvas` + `SharedArrayBuffer`), **Brotli-11** edge compression, immutable `/assets/*` caching, and strict layered **Content-Security-Policy** headers via [`apps/sandbox/public/_headers`](../apps/sandbox/public/_headers) (or `public/_headers` in `create-gerry-game` scaffolds).

### GitHub Actions Setup (Optional)

1. Create a Cloudflare Pages project (e.g. `gerry-engine`) using **Direct Upload** in the Cloudflare Dashboard.
2. Add the following repository **Secrets** under **Settings -> Secrets and variables -> Actions**:
   - `CLOUDFLARE_API_TOKEN`: Cloudflare API token scoped to **Account -> Cloudflare Pages: Edit**.
   - `CLOUDFLARE_ACCOUNT_ID`: Your Cloudflare Account ID.
3. *(Optional)* Add a repository **Variable** `CLOUDFLARE_PAGES_PROJECT` if your Cloudflare Pages project name differs from `gerry-engine`.
4. Run **Actions -> Deploy Gerry Engine Sandbox to Cloudflare Pages (Mode A Mirror) -> Run workflow**.
   - If `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` are unset, the workflow still builds and verifies the root-path `apps/sandbox/dist` bundle (with `_headers` intact) and uploads it as the `cloudflare-pages-dist` workflow artifact for manual inspection or upload.

### Local / Manual Wrangler Deployment

```bash
pnpm build:wasm
VITE_BASE_PATH=/ pnpm --filter @gerry-engine/sandbox build
npx wrangler pages deploy apps/sandbox/dist --project-name gerry-engine
```

### Verifying Mode A & Strict Headers in Browser DevTools or CLI

Verify live deployment headers automatically with `gerry doctor --url`:

```powershell
node packages/cli/bin/gerry.mjs doctor --url https://gerry-engine.pages.dev/
```

Or open the browser DevTools console on the deployed URL and verify:

1. `self.crossOriginIsolated === true`
2. `window.__ENGINE__?.hostMode === 'worker-sab'` (and `(await window.__ENGINE__?.requestMetrics())?.hostMode === 'worker-sab'`)
3. Network response headers on `/` include:
   - `cross-origin-opener-policy: same-origin`
   - `cross-origin-embedder-policy: require-corp`
   - `content-security-policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'`
4. Network response headers on `/assets/basis-transcoder.worker*.js` serve the isolated per-worker CSP (`default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'`) without relaxing the document or engine worker CSP.
5. In `create-gerry-game` scaffolds, `/scenes/*` and `/:subpath/scenes/*` serve `.gscnb` bundles with `Content-Type: application/octet-stream` and `Cross-Origin-Resource-Policy: same-origin`.

---

## Live Inspector & Companion Pop-Out Workflow (`?inspector=1`, `?noBoot=1&companion=1`)

Gerry Engine's `@gerry-engine/runtime/inspector` (`EngineInspectorController`) is **opt-in** in standalone `createGame()` applications (emitting `0` globals, `0` channels, and `0` polling timers unless enabled) and enabled by default in `apps/sandbox` (disable with `?inspector=0`).

1. **Attach the Live Inspector (`?inspector=1`)**:
   - Append `?inspector=1` (or `?inspector=true`) to any `createGame()` app URL (or pass `inspector: true` in `createGame()`).
   - Exposes `game.inspector` and `window.__GERRY_INSPECTOR__` with live `snapshot()`, `subscribe()`, `requestMetrics()`, `requestNavSnapshot()`, `requestAiSnapshot()`, `requestWorldStateHash()`, Look-Dev controls (`setLook()`, `applyLookPreset()`, `getLook()` across Sky Dome, Sun/Hemi, Fog modes, Tone Mapping, SMAA/FXAA, Dual/Legacy Bloom, Godrays, RCAS sharpening, SH9 probes, Color Grading, and `.gscene.json` export), `setGtaoEnabled()`, debug overlays (`setNavDebug()`, `setCollisionDebug()`, `setDebugDraw()`), `stepTicks()`, `injectInput()`, `setCameraPose()`, `queryPhysics()`, `navQuery()`, `audioTelemetry()`, `executeInspectQuery()`, and `BroadcastChannel('gerry-inspector')` sync.
2. **Pop-Out Companion Window (`?noBoot=1&companion=1`)**:
   - Open a second same-origin browser tab/window to `/?noBoot=1&companion=1` (or click **Pop-Out Companion** inside the `apps/sandbox` Inspector drawer).
   - `?noBoot=1` suppresses launching a duplicate Wasm/WebGPU runtime on the companion tab, while `?companion=1` mounts `#ge-inspector-companion` and requests live `INSPECTOR_SNAPSHOT` telemetry over `BroadcastChannel('gerry-inspector')` (keeping primary-tab rendering unobstructed and avoiding extra GPU contexts).
