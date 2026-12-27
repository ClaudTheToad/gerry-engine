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
- `--mode 3d|2d`: configure initial mode (`3d` default or `2d`)
- `--no-install`: skip dependency installation
- `--no-git`: skip `git init`
- `--force`: scaffold into a non-empty target directory

## License

Dual-licensed under `Apache-2.0 OR MIT`.
