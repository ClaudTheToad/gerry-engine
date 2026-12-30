# Gerry Engine Static Deployment Guide (Mode B Static Hosts vs Cloudflare Pages Mode A)

Gerry Engine runs identically across static hosts with and without cross-origin isolation headers by automatically selecting **Mode A** or **Mode B** at boot.

> **Playable Showcase Link:** The legacy GitHub Pages showcase deployment has been retired. A direct link to a playable game built on Gerry Engine will be added to [`README.md`](../README.md) once ready. You can still build or run `apps/sandbox` locally (`pnpm dev` / `pnpm build`) or deploy it to any static host.

## Mode B (Standard Static Hosts & WebViews) vs Mode A (Cloudflare Pages)

| Capability | Standard Static Hosts & WebViews (**Mode B**) | Cloudflare Pages (**Mode A**) |
| :--- | :--- | :--- |
| **Workflow / Build** | `pnpm --filter @gerry-engine/sandbox build` | [`.github/workflows/cloudflare-pages.yml`](../.github/workflows/cloudflare-pages.yml) |
| **Vite Base Path (`VITE_BASE_PATH`)** | `./` (relocatable) or `/<subpath>/` | `/` (root origin / `.pages.dev` / custom domain) |
| **Response Headers (`public/_headers`)** | Ignored on hosts without custom header rules | **Honored** automatically via [`apps/sandbox/public/_headers`](../apps/sandbox/public/_headers) |
| **Cross-Origin Isolation (`COOP` / `COEP`)** | `crossOriginIsolated === false` | `crossOriginIsolated === true` (`same-origin` + `require-corp`) |
| **Execution Architecture** | **Mode B**: Main-Thread `EngineRuntimeCore` + `4 × 4,224 B` Transferable `MessagePort` pool | **Mode A**: Dedicated Sim/Render Worker + `OffscreenCanvas` + lock-free `SharedArrayBuffer` |
| **Strict Layered CSP** | Host-dependent | Enforced (`default-src 'self'`, `script-src 'self' 'wasm-unsafe-eval'`, isolated `/assets/basis-transcoder.worker*` CSP) |
| **Transport Compression & Caching** | Host-dependent | Edge **Brotli-11** + `Cache-Control: public, max-age=31536000, immutable` on `/assets/*` |

---

## Cloudflare Pages Deployment (Mode A — Worker + `SharedArrayBuffer` + Brotli-11 + Strict CSP)

Hosting a Gerry Engine build (or `apps/sandbox`) on Cloudflare Pages unlocks full **Mode A** multithreaded Worker execution (`OffscreenCanvas` + `SharedArrayBuffer`), **Brotli-11** edge compression, immutable `/assets/*` caching, and strict layered **Content-Security-Policy** headers via [`apps/sandbox/public/_headers`](../apps/sandbox/public/_headers).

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
rm -f apps/sandbox/dist/assets/*.gcol.json apps/sandbox/dist/assets/sector-2d.tmj
npx wrangler pages deploy apps/sandbox/dist --project-name gerry-engine
```

### Verifying Mode A & Strict Headers in Browser DevTools

Once deployed to Cloudflare Pages, open the browser console and verify:

1. `self.crossOriginIsolated === true`
2. `window.__ENGINE__?.hostMode === 'worker-sab'` (and `(await window.__ENGINE__?.requestMetrics())?.hostMode === 'worker-sab'`)
3. Network response headers on `/` include:
   - `cross-origin-opener-policy: same-origin`
   - `cross-origin-embedder-policy: require-corp`
   - `content-security-policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; ...`
4. Network response headers on `/assets/basis-transcoder.worker*.js` serve the isolated per-worker CSP without relaxing the document or engine worker CSP.
