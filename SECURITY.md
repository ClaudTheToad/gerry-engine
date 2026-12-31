# Security Policy — Gerry Engine

## Supported Versions

| Version | Supported |
| :--- | :---: |
| `0.6.x` | Yes |
| `< 0.6.0` | No |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues or pull requests.**

Instead, report vulnerabilities privately via GitHub Security Advisories or private maintainer email:

- **Private Advisory URL:** `https://github.com/ClaudTheToad/gerry-engine/security/advisories/new`
- **Private Security Contact:** `alexandre.coutu82@gmail.com`

Please include:
1. A clear description of the vulnerability and affected crate/package (`file:line` if known).
2. Minimal reproduction steps or proof-of-concept inputs.
3. Impact assessment (e.g., out-of-bounds Wasm linear memory access, CSP bypass, command/argument injection, XSS).
4. Suggested mitigation or patch, if available.

### Response Timeline

- **Acknowledgement:** Within 3 business days.
- **Triage & Severity Assessment:** Within 7 business days.
- **Remediation & Coordinated Disclosure:** Target within 30 days for critical/high issues, coordinated with the reporter prior to public advisory publication.

## Security Scope

We prioritize security issues across the following boundaries:

1. **Wasm Linear Memory Safety & Raw C-ABI Boundaries (`crates/gerry-abi`, `crates/gerry-sim`, `crates/gerry-audio-dsp`, `crates/gerry-engine`)**:
   - Out-of-bounds reads/writes in fixed `32 MiB` (`gerry-sim`) or `64 MiB` (`gerry_audio_dsp.wasm`, `20 MiB` `.lite.wasm`) linear memory slabs, untrusted `AudioCommandPacket` / `CommitAsset` payload validation, and Rust `unsafe` soundness (aliasing, alignment, uninitialized reads).
2. **Browser Isolation, CSP & AudioWorklet / Worker Boundaries (`packages/audio-host`, `packages/runtime`, `packages/ui-layer`)**:
   - Cross-Origin Isolation (`COOP`/`COEP`/`CORP`) handling for `SharedArrayBuffer`, `AudioWorklet` and Basis transcoder worker loading under strict Content-Security-Policy:
     - **Document, AudioWorklet & Engine Simulation/Render Worker**: `default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'; connect-src 'self'; img-src 'self' data: blob:; style-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'self'` (zero `blob:` workers, zero `'unsafe-inline'` styles, zero `'unsafe-eval'`).
     - **Isolated Basis Transcoder Worker Boundary** (`/assets/basis-transcoder.worker*.js` and `/:subpath/assets/basis-transcoder.worker*.js`): served with a tightly scoped per-worker header (`default-src 'none'; script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'; connect-src 'self'; worker-src 'none'`) strictly confining Emscripten `embind` dynamic function instantiation to the isolated texture-transcoder worker without relaxing the document or engine worker CSP.
   - `WebHID` permission boundaries and XSS prevention in UI overlays (strict DOM API usage, zero `innerHTML`).
3. **Offline CLI & Asset Cooking Tooling (`tools/asset-cooker/cli.mjs`, `packages/cli/src/cook.mjs`, `packages/mcp`)**:
   - Path containment (`--root`), symlink escape & argument-injection prevention when invoking external binaries (`toktx`, `gltfpack`), loopback-only MCP live preview confinement, and safe parsing of untrusted `.ktx2`, `.glb`, `.gcol`, `.vat.json`, `.cube`, `.gscene.json`, and `.gscnb` containers.

Out of scope: denial-of-service caused purely by deliberately exhausting local GPU/CPU budgets in the stress sandbox with extreme user-supplied parameters.
