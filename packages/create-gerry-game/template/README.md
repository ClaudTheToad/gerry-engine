# {{PROJECT_NAME}}

Built with **Gerry Engine {{ENGINE_VERSION}}** (`{{MODE}}` mode).

## Commands

- `{{PM_RUN}} dev`: Verify/fetch Wasm binaries and start Vite 8 dev server (with COOP/COEP + strict CSP)
- `{{PM_RUN}} build`: Typecheck and build production static bundle into `dist/` (including `dist/wasm/`)
- `{{PM_RUN}} wasm:verify`: Verify SHA-256 hashes and Sigstore provenance via `gh attestation verify`
- `{{PM_RUN}} doctor`: Check Node.js version, COOP/COEP `_headers`, lock parity, and Wasm ABI version
- `{{PM_RUN}} upgrade`: Upgrade `@gerry-engine/*` packages and `gerry.lock.json`

## License

Dual-licensed under `Apache-2.0 OR MIT`. See `LICENSE-APACHE` and `LICENSE-MIT`.
