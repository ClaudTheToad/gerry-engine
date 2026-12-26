## Summary

<!-- Describe what this PR changes and why. -->

Fixes #

## Change Type

- [ ] Bug fix (non-breaking change fixing an issue)
- [ ] New feature (non-breaking change adding functionality)
- [ ] Performance / Wasm / GPU optimization
- [ ] Architecture / ABI / breaking change
- [ ] Documentation / CI / tooling

## Verification Checklist

- [ ] `cargo fmt --all -- --check`
- [ ] `cargo clippy --locked --workspace --all-targets -- -D warnings` (plus `wasm32-unknown-unknown` targets and `dim2` / `deterministic` / `relaxed-simd` features if Rust code changed)
- [ ] `cargo test --locked --workspace` (plus `dim2` and `deterministic` feature tests if `engine-sim` changed)
- [ ] `cargo run --locked -p xtask -- codegen-abi --check`
- [ ] `pnpm build:wasm`
- [ ] `pnpm typecheck`
- [ ] `pnpm test:ts` (and `pnpm bench:dsp` if Audio DSP changed)
- [ ] `pnpm cook:asset -- --self-test`
- [ ] `pnpm build`
- [ ] `pnpm test:e2e -- --project=hardware-gpu` (or cross-platform `pnpm test:e2e:ci` against production `vite preview` without a hardware GPU)
- [ ] Added or updated tests covering the change
- [ ] Updated documentation / `CHANGELOG.md` if applicable
