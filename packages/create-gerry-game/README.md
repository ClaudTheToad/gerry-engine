# create-gerry-game

Zero-dependency project scaffolder for standalone **Gerry Engine v0.6.6** games (`npm create gerry-game`).

## Usage

```bash
npm create gerry-game@latest my-game
# or non-interactively:
npx create-gerry-game my-game --yes --pm pnpm --mode 3d
```

### Flags

- `--yes`, `-y`: skip prompts and accept defaults
- `--pm pnpm|npm|yarn|bun`: select package manager (auto-detected from user agent)
- `--mode 3d|2d`: configure initial simulation mode (`3d` default with `golden-hour` Look-Dev or `2d` with `studio-clean` and `gerry_sim_2d_*.wasm`)
- `--no-install`: skip dependency installation
- `--no-git`: skip `git init`
- `--force`: scaffold into a non-empty target directory
- `--manifest <path>`: override embedded `release-manifest.json` path
- `--quiet`, `-q`: suppress informational output

## Scaffold Contents

Generates a standalone Vite 8 + TypeScript + Playwright project with COOP/COEP + strict multi-host CSP `public/_headers` (Cloudflare Pages & Netlify compatible, entry-scoped document CSP + `/assets/*.gscnb`, `/wasm/*`, `/manifest.webmanifest`), `gerry.lock.json`, lazy Mode A `createGame()` + `hostGameWorker()` (`src/main.ts`, `src/game.worker.ts`, `src/game.ts` with procedural PBR + Look-Dev), `assets/level.gscene.json`, `.gscnb` binary scene bundle scripts (`cook:scene`, `inspect`, `sim`, `doctor:bundle`), `AGENTS.md`, and CI checks (`gerry wasm verify`, `gerry doctor --bundle dist`).

## Multi-Host Deployment Presets (Mode A)

See [`docs/DEPLOYMENT.md`](../../docs/DEPLOYMENT.md) for full Nginx, Caddy, Cloudflare Pages, Netlify, and Vercel configs:

- **`netlify.toml`**:
  ```toml
  [[headers]]
    for = "/*"
    [headers.values]
      Cross-Origin-Opener-Policy = "same-origin"
      Cross-Origin-Embedder-Policy = "require-corp"
      Cross-Origin-Resource-Policy = "same-origin"
  [[headers]]
    for = "/"
    [headers.values]
      Content-Security-Policy = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self'; worker-src 'self'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self';"
  ```
- **`vercel.json`**:
  ```json
  {
    "headers": [
      {
        "source": "/(.*)",
        "headers": [
          { "key": "Cross-Origin-Opener-Policy", "value": "same-origin" },
          { "key": "Cross-Origin-Embedder-Policy", "value": "require-corp" },
          { "key": "Cross-Origin-Resource-Policy", "value": "same-origin" }
        ]
      }
    ]
  }
  ```

## License

Licensed under `MIT`. See `LICENSE` and `THIRD_PARTY_NOTICES.md`.
