import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  findLegacyIdentifiers,
  loadRenameMap,
  parseArgs,
  rewriteRustMangledText,
  runRenameCodemod,
  transformFileContent,
} from '../rename-codemod.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const CODEMOD_SCRIPT = resolve(REPO_ROOT, 'scripts/rename-codemod.mjs');

// Construct legacy test tokens via concatenation so `--check` never flags this test file
// (even though this test file is also in `skipFiles`).
const OLD_SCOPE = ['@', '3engine'].join('');
const OLD_SCOPE_RUNTIME = `${OLD_SCOPE}/${['engine', 'runtime'].join('-')}`;
const OLD_PKG_DIR = ['packages', ['engine', 'runtime'].join('-')].join('/');
const OLD_ABI_K = ['engine', 'abi'].join('-');
const OLD_ABI_S = ['engine', 'abi'].join('_');
const OLD_SIM_K = ['engine', 'sim'].join('-');
const OLD_SIM_S = ['engine', 'sim'].join('_');
const OLD_DSP_K = ['engine', 'audio', 'dsp'].join('-');
const OLD_DSP_S = ['engine', 'audio', 'dsp'].join('_');
const OLD_WORKLET = ['engine', 'audio', 'dsp', 'processor'].join('-');
const OLD_CSS = ['e3', 'pause', 'scrim'].join('-');
const OLD_WORKER = ['3engine', 'sim', 'render', 'worker'].join('-');
const OLD_MANGLED = `_ZN10${OLD_SIM_S}12simd_kernels25step_tier_b_entities_simdE`;
const OLD_DOT_REPO = ['3', 'engine'].join('.');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('scripts/rename-codemod.mjs', () => {
  it('parses CLI flags (--dry-run default, --apply, --check, --allow-noop, --root) and rejects conflicts', () => {
    expect(parseArgs(['--'])).toMatchObject({ mode: 'dry-run', allowNoop: false });
    expect(parseArgs(['--', '--apply', '--allow-noop', '--root=./tmp'])).toMatchObject({
      mode: 'apply',
      allowNoop: true,
      root: resolve('./tmp'),
    });
    expect(parseArgs(['--check', '--root', './repo'])).toMatchObject({
      mode: 'check',
      root: resolve('./repo'),
    });
    expect(() => parseArgs(['--apply', '--check'])).toThrow(/Conflicting mode flags/);
    expect(() => parseArgs(['--root'])).toThrow(/Missing or invalid value/);
    expect(() => parseArgs(['--bogus'])).toThrow(/Unknown or incomplete argument/);
  });

  it('rewrites length-prefixed Rust mangled symbols accurately without corrupting unrelated segments', () => {
    const simRes = rewriteRustMangledText(OLD_MANGLED, OLD_SIM_S, 'gerry_sim');
    expect(simRes.count).toBe(1);
    expect(simRes.updated).toBe('_ZN9gerry_sim12simd_kernels25step_tier_b_entities_simdE');

    const nested = rewriteRustMangledText(`_ZN3foo10${OLD_SIM_S}3barE`, OLD_SIM_S, 'gerry_sim');
    expect(nested.updated).toBe('_ZN3foo9gerry_sim3barE');

    const dsp = rewriteRustMangledText(`_ZN16${OLD_DSP_S}4initE`, OLD_DSP_S, 'gerry_audio_dsp');
    expect(dsp.updated).toBe('_ZN15gerry_audio_dsp4initE');

    // Already renamed symbol is a no-op
    const idem = rewriteRustMangledText(simRes.updated, OLD_SIM_S, 'gerry_sim');
    expect(idem.count).toBe(0);
    expect(idem.updated).toBe(simRes.updated);
  });

  it('preserves CRLF and LF line endings verbatim and skips CHANGELOG ## [0.1.0]', () => {
    const mapConfig = loadRenameMap();
    const crlfSample = [
      `import { a } from '${OLD_SCOPE_RUNTIME}';`,
      `import { b } from '${OLD_SCOPE}/abi';`,
      `const cls = '.${OLD_CSS}';`,
      '',
    ].join('\r\n');

    const res = transformFileContent('packages/ui-layer/src/sample.ts', crlfSample, mapConfig);
    expect(res.replacements).toBe(3);
    expect(res.updated).toBe(
      [
        "import { a } from '@gerry-engine/runtime';",
        "import { b } from '@gerry-engine/abi';",
        "const cls = '.ge-pause-scrim';",
        '',
      ].join('\r\n'),
    );
    expect(res.updated.includes('\r\n')).toBe(true);

    const changelog = [
      '# Changelog\r\n',
      '## [0.2.0] - Unreleased\r\n',
      `- Migrated \`${OLD_SCOPE}/abi\` to new scope.\r\n`,
      '## [0.1.0] - 2026-12-26\r\n',
      `- Added \`crates/${OLD_ABI_K}\`, \`${OLD_SCOPE}/abi\`, \`${OLD_SIM_S}_simd128.wasm\`.\r\n`,
      '[0.1.0]: https://github.com/alexandrecoutu82-source/gerry-engine/releases/tag/v0.1.0\r\n',
    ].join('');

    const clRes = transformFileContent('CHANGELOG.md', changelog, mapConfig);
    expect(clRes.replacements).toBe(1);
    expect(clRes.updated).toContain('Migrated `@gerry-engine/abi`');
    expect(clRes.updated).toContain(`crates/${OLD_ABI_K}`);
    expect(clRes.updated).toContain(`${OLD_SCOPE}/abi`);
    expect(clRes.updated).toContain(`${OLD_SIM_S}_simd128.wasm`);
    expect(findLegacyIdentifiers('CHANGELOG.md', clRes.updated, mapConfig)).toEqual([]);
  });

  it('performs end-to-end dir moves, rule transforms, allow-list enforcement, and idempotent --apply', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const tmpRepo = makeTempDir('gerry-codemod-e2e-');

    mkdirSync(join(tmpRepo, 'crates', OLD_ABI_K, 'src'), { recursive: true });
    mkdirSync(join(tmpRepo, 'crates', OLD_SIM_K, 'src'), { recursive: true });
    mkdirSync(join(tmpRepo, 'crates', OLD_DSP_K, 'src'), { recursive: true });
    mkdirSync(join(tmpRepo, 'crates', 'xtask', 'src'), { recursive: true });
    mkdirSync(join(tmpRepo, OLD_PKG_DIR, 'src'), { recursive: true });
    mkdirSync(join(tmpRepo, OLD_PKG_DIR, 'tests'), { recursive: true });
    mkdirSync(join(tmpRepo, 'tools'), { recursive: true });
    mkdirSync(join(tmpRepo, 'scripts'), { recursive: true });

    writeFileSync(
      join(tmpRepo, 'package.json'),
      `{\n  "name": "${['3engine', 'monorepo'].join('-')}",\n  "scripts": { "typecheck": "tsc -b ${OLD_PKG_DIR}" }\n}\n`,
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'crates', OLD_ABI_K, 'Cargo.toml'),
      `[package]\nname = "${OLD_ABI_K}"\n`,
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'crates', OLD_SIM_K, 'Cargo.toml'),
      `[package]\nname = "${OLD_SIM_K}"\n[dependencies]\n${OLD_ABI_K} = { workspace = true }\n`,
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'crates', OLD_DSP_K, 'Cargo.toml'),
      `[package]\nname = "${OLD_DSP_K}"\n`,
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'crates', 'xtask', 'src', 'main.rs'),
      [
        `use ${OLD_ABI_S}::*;`,
        `const BIN: &str = "${OLD_SIM_S}_simd128.wasm";`,
        `const DSP: &str = "${OLD_DSP_S}.wasm";`,
        `const SYM: &str = "${OLD_MANGLED}";`,
        `const LEAK: &[u8] = b"c:/dev/${OLD_DOT_REPO}/crates/${OLD_SIM_K}/src/lib.rs";`,
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, OLD_PKG_DIR, 'src', 'bootstrap.ts'),
      `// subpath /${OLD_DOT_REPO}\nconst w = '${OLD_WORKER}';\nconst p = '${OLD_WORKLET}';\n`,
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, OLD_PKG_DIR, 'tests', 'engine-runtime.test.ts'),
      `import '${OLD_SCOPE_RUNTIME}';\nconst u = 'https://owner.github.io/${OLD_DOT_REPO}/';\n`,
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'tools', 'vite-engine-plugin.mjs'),
      `export function shim(namePrefix = '${['3', 'engine'].join('')}') { return namePrefix; }\n`,
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'scripts', 'configure-repo.mjs'),
      `const needle = '${OLD_DOT_REPO}';\n`,
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'CHANGELOG.md'),
      `## [0.1.0] - 2026-12-26\n- ${OLD_SCOPE}/abi (${OLD_ABI_K})\n`,
      'utf8',
    );

    // Pre-apply --check fails
    expect(runRenameCodemod(['--check', `--root=${tmpRepo}`]).exitCode).toBe(1);

    // Dry-run leaves source directories untouched
    const dry = runRenameCodemod(['--dry-run', `--root=${tmpRepo}`]);
    expect(dry.exitCode).toBe(0);
    expect(existsSync(join(tmpRepo, OLD_PKG_DIR))).toBe(true);
    expect(existsSync(join(tmpRepo, 'crates', OLD_ABI_K))).toBe(true);

    // Apply via real CLI subprocess
    const applyProc = spawnSync(
      process.execPath,
      [CODEMOD_SCRIPT, '--', '--apply', `--root=${tmpRepo}`],
      { encoding: 'utf8' },
    );
    expect(applyProc.status).toBe(0);

    // Directories moved cleanly
    expect(existsSync(join(tmpRepo, 'crates/gerry-abi/Cargo.toml'))).toBe(true);
    expect(existsSync(join(tmpRepo, 'crates/gerry-sim/Cargo.toml'))).toBe(true);
    expect(existsSync(join(tmpRepo, 'crates/gerry-audio-dsp/Cargo.toml'))).toBe(true);
    expect(existsSync(join(tmpRepo, 'packages/runtime/src/bootstrap.ts'))).toBe(true);
    expect(existsSync(join(tmpRepo, OLD_PKG_DIR))).toBe(false);

    // Rules applied cleanly while preserving sentinel fixtures and CHANGELOG [0.1.0]
    const xtaskMain = readFileSync(join(tmpRepo, 'crates/xtask/src/main.rs'), 'utf8');
    expect(xtaskMain).toContain('use gerry_abi::*;');
    expect(xtaskMain).toContain('"gerry_sim_simd128.wasm"');
    expect(xtaskMain).toContain('"gerry_audio_dsp.wasm"');
    expect(xtaskMain).toContain('"_ZN9gerry_sim12simd_kernels25step_tier_b_entities_simdE"');
    expect(xtaskMain).toContain(`c:/dev/${OLD_DOT_REPO}/crates/gerry-sim/src/lib.rs`);

    const bootstrap = readFileSync(join(tmpRepo, 'packages/runtime/src/bootstrap.ts'), 'utf8');
    expect(bootstrap).toContain("const w = 'gerry-engine-sim-render-worker';");
    expect(bootstrap).toContain("const p = 'gerry-audio-dsp-processor';");

    const plugin = readFileSync(join(tmpRepo, 'tools/vite-engine-plugin.mjs'), 'utf8');
    expect(plugin).toContain("namePrefix = 'gerry-engine'");

    const cl = readFileSync(join(tmpRepo, 'CHANGELOG.md'), 'utf8');
    expect(cl).toContain(`${OLD_SCOPE}/abi (${OLD_ABI_K})`);

    // Post-apply --check passes
    const checkAfter = spawnSync(
      process.execPath,
      [CODEMOD_SCRIPT, '--check', `--root=${tmpRepo}`],
      { encoding: 'utf8' },
    );
    expect(checkAfter.status).toBe(0);

    // Disallow-listed `3.engine` outside sentinel files fails --check
    writeFileSync(join(tmpRepo, 'README.md'), `Legacy ${OLD_DOT_REPO} leak\n`, 'utf8');
    expect(runRenameCodemod(['--check', `--root=${tmpRepo}`]).exitCode).toBe(1);
    rmSync(join(tmpRepo, 'README.md'));

    // Re-running --apply fails without --allow-noop, succeeds with --allow-noop
    errSpy.mockClear();
    logSpy.mockClear();
    expect(runRenameCodemod(['--apply', `--root=${tmpRepo}`]).exitCode).toBe(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('Zero legacy identifiers'));
    expect(runRenameCodemod(['--apply', '--allow-noop', `--root=${tmpRepo}`]).exitCode).toBe(0);
  });
});
