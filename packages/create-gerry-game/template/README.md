# {{PROJECT_NAME}}

Built with **Gerry Engine {{ENGINE_VERSION}}** (`{{MODE}}` mode).

## Commands

- `{{PM_RUN}} dev`: Verify/fetch Wasm binaries and start Vite 8 dev server (with COOP/COEP + strict CSP + `.gscnb` MIME headers)
- `{{PM_RUN}} build`: Typecheck and build production static bundle into `dist/` (including `dist/wasm/`)
- `{{PM_RUN}} preview`: Preview the built `dist/` bundle locally with isolation/CSP headers
- `{{PM_RUN}} typecheck`: Run TypeScript check (`tsc --noEmit`)
- `{{PM_RUN}} test:e2e`: Run Playwright E2E boot & Wasm verification (`e2e/smoke.spec.ts`)
- `{{PM_RUN}} wasm:ensure`: Ensure pinned `.wasm` binaries exist in local cache
- `{{PM_RUN}} wasm:verify`: Verify SHA-256 hashes and Sigstore provenance via `gh attestation verify`
- `{{PM_RUN}} doctor`: Check Node.js version, COOP/COEP `_headers`, lock parity, and Wasm ABI version (run `{{PM_EXEC}} gerry doctor --bundle dist` after `build` to verify the Mode A entry budget)
- `{{PM_RUN}} upgrade`: Upgrade `@gerry-engine/*` packages and `gerry.lock.json`

## Binary Scene Bundles (`.gscnb`)

Cook `.gscene.json` scenes into single-fetch binary `.gscnb` containers under `public/scenes/` (or configure `sceneBundlesDir` in `vite.config.ts`):

```bash
{{PM_EXEC}} gerry cook scene assets/level.gscene.json --bundle public/scenes/level.gscnb
# or pack directly with deterministic --check:
{{PM_EXEC}} gerry cook bundle assets/level.gscene.json --out public/scenes/level.gscnb --check
```

`public/_headers` and `@gerry-engine/vite-plugin` serve `/scenes/*.gscnb` with `Content-Type: application/octet-stream` and `Cross-Origin-Resource-Policy: same-origin`.

## License

Dual-licensed under `Apache-2.0 OR MIT`. See `LICENSE-APACHE` and `LICENSE-MIT`.
