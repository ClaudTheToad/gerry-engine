# create-gerry-game

Zero-dependency project scaffolder for standalone **Gerry Engine** games (`npm create gerry-game`).

## Usage

```bash
npm create gerry-game@latest my-game
# or non-interactively:
npx create-gerry-game my-game --yes --pm pnpm --mode 3d
```

### Flags

- `--yes`, `-y`: skip prompts and accept defaults
- `--pm pnpm|npm|yarn|bun`: select package manager (auto-detected from user agent)
- `--mode 3d|2d`: configure initial simulation mode (`3d` default or `2d` with `gerry_sim_2d_*.wasm`)
- `--no-install`: skip dependency installation
- `--no-git`: skip `git init`
- `--force`: scaffold into a non-empty target directory
- `--manifest <path>`: override embedded `release-manifest.json` path
- `--quiet`, `-q`: suppress informational output

## Scaffold Contents

Generates a standalone Vite 8 + TypeScript + Playwright project with COOP/COEP + strict CSP `public/_headers`, `gerry.lock.json`, lazy Mode A `createGame()` + `hostGameWorker()` (`src/main.ts`, `src/game.worker.ts`, `src/game.ts`), `.gscnb` binary scene bundle support, and CI checks (`gerry wasm verify`, `gerry doctor --bundle dist`).

## License

Dual-licensed under `Apache-2.0 OR MIT`. See `LICENSE-APACHE`, `LICENSE-MIT`, and `THIRD_PARTY_NOTICES.md`.
