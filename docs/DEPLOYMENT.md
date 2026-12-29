# Gerry Engine Showcase Deployment Guide (GitHub Pages Mode B vs Cloudflare Pages Mode A)

Gerry Engine's browser showcase (`apps/sandbox`) runs identically across hosts with and without cross-origin isolation headers by automatically selecting **Mode A** or **Mode B** at boot.

## Mode B (GitHub Pages) vs Mode A (Cloudflare Pages Mirror)

| Capability | GitHub Pages (**Mode B**) | Cloudflare Pages (**Mode A Mirror**) |
| :--- | :--- | :--- |
| **Workflow** | [`.github/workflows/pages.yml`](../.github/workflows/pages.yml) | [`.github/workflows/cloudflare-pages.yml`](../.github/workflows/cloudflare-pages.yml) |
| **Trigger** | Automatic after `CI` succeeds on `main`, or `workflow_dispatch` | Manual `workflow_dispatch` (or `npx wrangler pages deploy`) |
| **Vite Base Path (`VITE_BASE_PATH`)** | `/gerry-engine/` (normalized via `actions/configure-pages`) | `/` (root origin / `.pages.dev` / custom domain) |
| **Response Headers (`public/_headers`)** | **Ignored** by GitHub Pages (stripped before upload) | **Honored** automatically via [`apps/sandbox/public/_headers`](../apps/sandbox/public/_headers) |
| **Cross-Origin Isolation (`COOP` / `COEP`)** | `crossOriginIsolated === false` | `crossOriginIsolated === true` (`same-origin` + `require-corp`) |
| **Execution Architecture** | **Mode B**: Main-Thread `EngineRuntimeCore` + `4 × 4,224 B` Transferable `MessagePort` pool | **Mode A**: Dedicated Sim/Render Worker + `OffscreenCanvas` + lock-free `SharedArrayBuffer` |
| **Strict Layered CSP** | Not enforced at HTTP header layer | Enforced (`default-src 'self'`, `script-src 'self' 'wasm-unsafe-eval'`, isolated `/assets/basis-transcoder.worker*` CSP) |
| **Transport Compression & Caching** | Standard GitHub Pages gzip + short CDN TTL | Edge **Brotli-11** + `Cache-Control: public, max-age=31536000, immutable` on `/assets/*` |

---

## 1. GitHub Pages Deployment (Mode B — Default Public URL)

Live URL: **[https://claudthetoad.github.io/gerry-engine/](https://claudthetoad.github.io/gerry-engine/)**

- [`.github/workflows/pages.yml`](../.github/workflows/pages.yml) builds all Wasm targets (`cargo run --locked -p xtask -- build-wasm`), configures `VITE_BASE_PATH` from `actions/configure-pages`, and builds `@gerry-engine/sandbox`.
- Before upload, `pages.yml` removes unsupported GitHub Pages metadata (`apps/sandbox/dist/_headers`) and source-only authoring inputs (`apps/sandbox/dist/assets/*.gcol.json`, `apps/sandbox/dist/assets/sector-2d.tmj`), then verifies `index.html`, `favicon.svg`, `manifest.webmanifest`, `foundry-breach.gscnb`, `sector-2d.gscnb`, `sector-2d.gscene.json`, `sector-2d.gcol`, and `dist/wasm/*.wasm`.
- Because static GitHub Pages does not emit `Cross-Origin-Opener-Policy` or `Cross-Origin-Embedder-Policy`, `apps/sandbox` degrades cleanly with zero configuration to **Mode B** (equivalent to `?forceModeB=1` on isolated hosts).

---

## 2. Cloudflare Pages Mirror (Mode A — Worker + `SharedArrayBuffer` + Brotli-11 + Strict CSP)

Hosting the same `apps/sandbox` build on Cloudflare Pages unlocks full **Mode A** multithreaded Worker execution (`OffscreenCanvas` + `SharedArrayBuffer`), **Brotli-11** edge compression, immutable `/assets/*` caching, and strict layered **Content-Security-Policy** headers via [`apps/sandbox/public/_headers`](../apps/sandbox/public/_headers).

### GitHub Actions Setup (Optional Mirror)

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
