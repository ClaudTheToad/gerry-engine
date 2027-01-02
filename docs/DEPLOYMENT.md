# Gerry Engine Production Deployment Guide (Mode A + Hardened Security)

Gerry Engine runs at full speed in **Mode A (`worker-sab`)** when your static host enables **Cross-Origin Isolation** (`SharedArrayBuffer` + zero-copy SAB ring buffers) and serves `.wasm`, `.gscnb` scene bundles, and the Basis KTX2 transcoder worker with compliant MIME and CSP headers.

Verify every production build and deployed URL with:

```bash
pnpm build
npx gerry doctor --bundle dist --url https://your-game.example --json
```

---

## Header Requirements Summary

1. **Cross-Origin Isolation (Mode A)**:
   - `Cross-Origin-Opener-Policy: same-origin`
   - `Cross-Origin-Embedder-Policy: require-corp`
   - `Cross-Origin-Resource-Policy: same-origin`
2. **Strict Document Content-Security-Policy (NO `'unsafe-inline'`, NO `'unsafe-eval'`, NO `blob:` workers)**:
   - Apply document CSP to HTML entry routes (`/`, `/index.html`, `/:subpath/`, `/:subpath/index.html`) rather than `/*` so `/assets/basis-transcoder.worker*` can keep its isolated CSP on **both** Cloudflare Pages and Netlify without Cloudflare-only `! Content-Security-Policy` overrides.
3. **Basis Universal KTX2 Worker Isolation (`/assets/basis-transcoder.worker*`)**:
   - `Cross-Origin-Resource-Policy: same-origin`
   - `Cache-Control: public, max-age=31536000, immutable`
   - `Content-Security-Policy: default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'`
4. **Binary MIME Types & Manifest**:
   - `/scenes/*`, `/*.gscnb`, and `/assets/*.gscnb`: `Content-Type: application/octet-stream` + `Cross-Origin-Resource-Policy: same-origin`
   - `/wasm/*` and `/:subpath/wasm/*`: `Content-Type: application/wasm` + `Cross-Origin-Resource-Policy: same-origin`
   - `/manifest.webmanifest`: `Content-Type: application/manifest+json; charset=utf-8` + `Cross-Origin-Resource-Policy: same-origin`

---

## 1. Cloudflare Pages & Netlify (`public/_headers`)

Both Cloudflare Pages and Netlify read `public/_headers` directly into `dist/_headers`. Scoping document CSP to entry routes avoids `! Content-Security-Policy` (which Netlify rejects) and multi-splat patterns:

```text
/*
  Cross-Origin-Opener-Policy: same-origin
  Cross-Origin-Embedder-Policy: require-corp
  Cross-Origin-Resource-Policy: same-origin
  X-Content-Type-Options: nosniff
  Referrer-Policy: strict-origin-when-cross-origin

/
  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'

/index.html
  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'

/:subpath/
  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'

/:subpath/index.html
  Content-Security-Policy: default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'

/assets/*
  Cache-Control: public, max-age=31536000, immutable
  Cross-Origin-Resource-Policy: same-origin

/:subpath/assets/*
  Cache-Control: public, max-age=31536000, immutable
  Cross-Origin-Resource-Policy: same-origin

/assets/basis-transcoder.worker*
  Cache-Control: public, max-age=31536000, immutable
  Cross-Origin-Resource-Policy: same-origin
  Content-Security-Policy: default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'

/:subpath/assets/basis-transcoder.worker*
  Cache-Control: public, max-age=31536000, immutable
  Cross-Origin-Resource-Policy: same-origin
  Content-Security-Policy: default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'

/scenes/*
  Content-Type: application/octet-stream
  Cross-Origin-Resource-Policy: same-origin

/:subpath/scenes/*
  Content-Type: application/octet-stream
  Cross-Origin-Resource-Policy: same-origin

/*.gscnb
  Content-Type: application/octet-stream
  Cross-Origin-Resource-Policy: same-origin

/assets/*.gscnb
  Content-Type: application/octet-stream
  Cross-Origin-Resource-Policy: same-origin

/:subpath/assets/*.gscnb
  Content-Type: application/octet-stream
  Cross-Origin-Resource-Policy: same-origin

/wasm/*
  Content-Type: application/wasm
  Cross-Origin-Resource-Policy: same-origin

/:subpath/wasm/*
  Content-Type: application/wasm
  Cross-Origin-Resource-Policy: same-origin

/manifest.webmanifest
  Content-Type: application/manifest+json; charset=utf-8
  Cross-Origin-Resource-Policy: same-origin

/:subpath/manifest.webmanifest
  Content-Type: application/manifest+json; charset=utf-8
  Cross-Origin-Resource-Policy: same-origin
```

---

## 2. Netlify (`netlify.toml` Preset)

If you prefer declarative TOML rules (or combine with `public/_headers`), drop `netlify.toml` at your project root:

```toml
[build]
  command = "pnpm build"
  publish = "dist"

[[headers]]
  for = "/*"
  [headers.values]
    Cross-Origin-Opener-Policy = "same-origin"
    Cross-Origin-Embedder-Policy = "require-corp"
    Cross-Origin-Resource-Policy = "same-origin"
    X-Content-Type-Options = "nosniff"
    Referrer-Policy = "strict-origin-when-cross-origin"

[[headers]]
  for = "/"
  [headers.values]
    Content-Security-Policy = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; worker-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self';"

[[headers]]
  for = "/index.html"
  [headers.values]
    Content-Security-Policy = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; worker-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self';"

[[headers]]
  for = "/assets/basis-transcoder.worker*"
  [headers.values]
    Content-Type = "application/javascript; charset=utf-8"
    Cache-Control = "public, max-age=31536000, immutable"
    Content-Security-Policy = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'; connect-src 'self'; worker-src 'none'; object-src 'none';"

[[headers]]
  for = "/scenes/*"
  [headers.values]
    Content-Type = "application/octet-stream"
    Cross-Origin-Resource-Policy = "same-origin"
```

---

## 3. Vercel (`vercel.json` Preset)

```json
{
  "$schema": "https://openapi.vercel.sh/vercel.json",
  "headers": [
    {
      "source": "/(.*)",
      "headers": [
        { "key": "Cross-Origin-Opener-Policy", "value": "same-origin" },
        { "key": "Cross-Origin-Embedder-Policy", "value": "require-corp" },
        { "key": "Cross-Origin-Resource-Policy", "value": "same-origin" },
        { "key": "X-Content-Type-Options", "value": "nosniff" },
        { "key": "Referrer-Policy", "value": "strict-origin-when-cross-origin" }
      ]
    },
    {
      "source": "/(index.html)?",
      "headers": [
        {
          "key": "Content-Security-Policy",
          "value": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; worker-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self';"
        }
      ]
    },
    {
      "source": "/assets/basis-transcoder.worker(.*)",
      "headers": [
        { "key": "Content-Type", "value": "application/javascript; charset=utf-8" },
        { "key": "Cache-Control", "value": "public, max-age=31536000, immutable" },
        {
          "key": "Content-Security-Policy",
          "value": "default-src 'none'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'; connect-src 'self'; worker-src 'none'; object-src 'none';"
        }
      ]
    },
    {
      "source": "/scenes/(.*\\.gscnb)",
      "headers": [
        { "key": "Content-Type", "value": "application/octet-stream" },
        { "key": "Cross-Origin-Resource-Policy", "value": "same-origin" }
      ]
    }
  ]
}
```

---

## 4. Nginx (`nginx.conf` Server Block)

Remember Nginx `add_header` inside nested `location` blocks drops parent-level headers unless repeated:

```nginx
server {
  listen 443 ssl http2;
  root /var/www/gerry-game/dist;
  index index.html;

  types {
    application/wasm         wasm;
    application/octet-stream gscnb;
    application/octet-stream gcol;
  }

  # Entry HTML with strict document CSP
  location ~ ^/([^/]+/)?(index\.html)?$ {
    add_header Cross-Origin-Opener-Policy "same-origin" always;
    add_header Cross-Origin-Embedder-Policy "require-corp" always;
    add_header Cross-Origin-Resource-Policy "same-origin" always;
    add_header X-Content-Type-Options "nosniff" always;
    add_header Content-Security-Policy "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; worker-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self';" always;
    try_files $uri /index.html =404;
  }

  # Isolated Basis KTX2 worker CSP
  location ~ ^/assets/basis-transcoder\.worker {
    add_header Cross-Origin-Opener-Policy "same-origin" always;
    add_header Cross-Origin-Embedder-Policy "require-corp" always;
    add_header Cross-Origin-Resource-Policy "same-origin" always;
    add_header Cache-Control "public, max-age=31536000, immutable" always;
    add_header Content-Type "application/javascript; charset=utf-8" always;
    add_header Content-Security-Policy "default-src 'none'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'; connect-src 'self'; worker-src 'none'; object-src 'none';" always;
  }

  # Static bundles, Wasm, and scenes
  location / {
    add_header Cross-Origin-Opener-Policy "same-origin" always;
    add_header Cross-Origin-Embedder-Policy "require-corp" always;
    add_header Cross-Origin-Resource-Policy "same-origin" always;
    add_header X-Content-Type-Options "nosniff" always;
    try_files $uri =404;
  }
}
```

---

## 5. Caddy (`Caddyfile` Preset)

```caddyfile
your-game.example {
  root * /var/www/gerry-game/dist
  encode zstd gzip
  file_server

  @doc path / /index.html
  @basis path /assets/basis-transcoder.worker*
  @gscnb path *.gscnb /scenes/*
  @wasm path *.wasm

  header {
    Cross-Origin-Opener-Policy "same-origin"
    Cross-Origin-Embedder-Policy "require-corp"
    Cross-Origin-Resource-Policy "same-origin"
    X-Content-Type-Options "nosniff"
    Referrer-Policy "strict-origin-when-cross-origin"
  }

  header @doc Content-Security-Policy "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; worker-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self';"
  header @basis Content-Security-Policy "default-src 'none'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'; connect-src 'self'; worker-src 'none'; object-src 'none';"
  header @gscnb Content-Type "application/octet-stream"
  header @wasm Content-Type "application/wasm"
}
```
