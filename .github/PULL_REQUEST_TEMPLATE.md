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
- [ ] `cargo clippy --workspace --all-targets -- -D warnings`
- [ ] `cargo test --workspace` (plus `dim2` and `deterministic` feature tests if `engine-sim` changed)
- [ ] `cargo run -p xtask -- codegen-abi --check`
- [ ] `pnpm build:wasm`
- [ ] `pnpm typecheck`
- [ ] `pnpm test:ts`
- [ ] `pnpm build`
- [ ] `pnpm test:e2e` (or `CI=1 pnpm test:e2e -- --project=ci-software` without a hardware GPU)
- [ ] Added or updated tests covering the change
- [ ] Updated documentation / `CHANGELOG.md` if applicable
