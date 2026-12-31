import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  parseArgs,
  runConfigureRepo,
  validateInputs,
} from '../configure-repo.mjs';
import {
  findEnvValue,
  mergeEnv,
  parseRunEnvArgs,
  quoteForCmdExe,
} from '../run-env.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const CONFIGURE_SCRIPT = resolve(REPO_ROOT, 'scripts/configure-repo.mjs');
const RUN_ENV_SCRIPT = resolve(REPO_ROOT, 'scripts/run-env.mjs');

// Build sentinel strings dynamically so `configure-repo.mjs --check` never flags this test file.
const SLUG_PH = ['OWNER', '3.engine'].join('/');
const GERRY_SLUG_PH = ['OWNER', 'gerry-engine'].join('/');
const PAGES_DEMO_PH = [['OWNER', 'github', 'io'].join('.'), '3.engine'].join('/');
const GERRY_PAGES_DEMO_PH = [['OWNER', 'github', 'io'].join('.'), 'gerry-engine'].join('/');
const HANDLE_PH = ['@', 'OWNER'].join('');
const SEC_EMAIL_PH = ['security', 'example.invalid'].join('@');
const COND_EMAIL_PH = ['conduct', 'example.invalid'].join('@');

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

describe('scripts/configure-repo.mjs', () => {
  it('supports leading `--`, `--flag=value` syntax, and rejects flag-like values', () => {
    const parsed = parseArgs([
      '--',
      '--owner=acme-org',
      '--repo=my-engine',
      '--email=ops@acme.dev',
      '--codeowners=@acme-org/core-team',
      '--security-email=sec@acme.dev',
      '--conduct-email=coc@acme.dev',
      '--dry-run',
      '--allow-noop',
    ]);
    expect(parsed.owner).toBe('acme-org');
    expect(parsed.repo).toBe('my-engine');
    expect(parsed.email).toBe('ops@acme.dev');
    expect(parsed.codeowners).toBe('@acme-org/core-team');
    expect(parsed.securityEmail).toBe('sec@acme.dev');
    expect(parsed.conductEmail).toBe('coc@acme.dev');
    expect(parsed.dryRun).toBe(true);
    expect(parsed.allowNoop).toBe(true);

    expect(() => parseArgs(['--owner', '--repo', '3.engine'])).toThrow(/Missing or invalid value/);
    expect(() => parseArgs(['--owner='])).toThrow(/Missing or invalid value/);
    expect(() => parseArgs(['--unknown'])).toThrow(/Unknown or incomplete argument/);
  });

  it('enforces strict GitHub username, repo, codeowners team, and non-placeholder email validation', () => {
    const base = {
      owner: 'acme-org',
      repo: 'my.engine',
      email: 'ops@acme.dev',
      securityEmail: '',
      conductEmail: '',
      codeowners: '',
    };

    expect(validateInputs(base).codeowners).toBe('@acme-org');
    expect(validateInputs({ ...base, codeowners: 'acme-org/maintainers' }).codeowners).toBe(
      '@acme-org/maintainers',
    );
    expect(
      validateInputs({
        ...base,
        email: '',
        securityEmail: 'sec@acme.dev',
        conductEmail: 'conduct@acme.dev',
      }),
    ).toMatchObject({
      securityEmail: 'sec@acme.dev',
      conductEmail: 'conduct@acme.dev',
    });

    // Invalid GitHub handles (leading, trailing, consecutive hyphens, literal placeholder)
    expect(() => validateInputs({ ...base, owner: 'acme-' })).toThrow(/Invalid --owner/);
    expect(() => validateInputs({ ...base, owner: 'acme--org' })).toThrow(/Invalid --owner/);
    expect(() => validateInputs({ ...base, owner: 'OWNER' })).toThrow(/literal placeholder/);

    // Invalid repo names
    expect(() => validateInputs({ ...base, repo: '.' })).toThrow(/Invalid --repo/);
    expect(() => validateInputs({ ...base, repo: '..' })).toThrow(/Invalid --repo/);

    // Invalid codeowners
    expect(() => validateInputs({ ...base, codeowners: '@acme/team/extra' })).toThrow(
      /Invalid --codeowners/,
    );
    expect(() => validateInputs({ ...base, codeowners: HANDLE_PH })).toThrow(/Invalid --codeowners/);

    // Reserved RFC 2606 domains & markdown-breaking characters
    expect(() => validateInputs({ ...base, email: 'test@example.com' })).toThrow(/RFC 2606/);
    expect(() => validateInputs({ ...base, email: 'test@sub.example.org' })).toThrow(/RFC 2606/);
    expect(() => validateInputs({ ...base, email: 'test@example.net' })).toThrow(/RFC 2606/);
    expect(() => validateInputs({ ...base, email: 'test@foo.invalid' })).toThrow(/Reserved/);
    expect(() => validateInputs({ ...base, email: 'bad`email@acme.dev' })).toThrow(/Invalid --email/);
    expect(() => validateInputs({ ...base, email: 'bad)email@acme.dev' })).toThrow(/Invalid --email/);
  });

  it('atomically replaces all placeholders in an isolated temp repo and passes --check afterwards', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const tmpRepo = makeTempDir('gerry-engine-cfg-test-');
    mkdirSync(join(tmpRepo, '.github'), { recursive: true });
    mkdirSync(join(tmpRepo, 'stage-wasm'), { recursive: true });
    mkdirSync(join(tmpRepo, 'packages/runtime/tests'), { recursive: true });

    writeFileSync(
      join(tmpRepo, 'README.md'),
      [
        `[![CI](https://github.com/${SLUG_PH}/actions/workflows/ci.yml/badge.svg)](https://github.com/${SLUG_PH}/actions/workflows/ci.yml)`,
        `Live Demo: https://${PAGES_DEMO_PH}/`,
        '',
        '> **Maintainer Note:** Remove me before publish.',
        '',
        'pnpm configure:repo --owner <owner> --repo 3.engine --email <email>',
        `gh attestation verify gerry-engine-wasm-v0.1.0.tar.gz --repo ${SLUG_PH}`,
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, '.github/CODEOWNERS'),
      [
        '# Default code owners for 3.engine.',
        '# Run `node scripts/configure-repo.mjs --owner <github-handle> --repo <repo> --email <contact>`',
        '# before publishing to configure your maintainer handle or team across the repository.',
        '',
        `* ${HANDLE_PH}`,
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'SECURITY.md'),
      `- URL: https://github.com/${SLUG_PH}/security/advisories/new\n- Contact: \`${SEC_EMAIL_PH}\` *(configured before publication via \`scripts/configure-repo.mjs\`)*\n`,
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'CODE_OF_CONDUCT.md'),
      `Report via \`${COND_EMAIL_PH}\` *(configured before publication via\n\`scripts/configure-repo.mjs\`)* privately.\n`,
      'utf8',
    );
    // Lowercase GitHub Pages test fixture must NEVER be mutated or flagged by --check
    writeFileSync(
      join(tmpRepo, 'packages/runtime/tests/fixture.test.ts'),
      "const url = 'https://owner.github.io/3.engine/';\n",
      'utf8',
    );
    // Ignored staging dir must not trigger false positives
    writeFileSync(join(tmpRepo, 'stage-wasm/ignored.txt'), `${SLUG_PH} ${HANDLE_PH}\n`, 'utf8');

    // Pre-apply --check fails
    const checkBefore = runConfigureRepo(['--', '--check', `--root=${tmpRepo}`]);
    expect(checkBefore.exitCode).toBe(1);
    expect(errSpy).toHaveBeenCalled();

    // Dry-run does not modify files
    const dry = runConfigureRepo([
      '--',
      '--dry-run',
      '--owner=Acme-Labs',
      '--repo=custom-engine',
      '--codeowners=@Acme-Labs/engine-team',
      '--security-email=sec@acme.dev',
      '--conduct-email=coc@acme.dev',
      `--root=${tmpRepo}`,
    ]);
    expect(dry.exitCode).toBe(0);
    expect(logSpy).toHaveBeenCalled();
    expect(readFileSync(join(tmpRepo, 'SECURITY.md'), 'utf8')).toContain(SEC_EMAIL_PH);

    // Apply atomically via real CLI process (including leading `--` like pnpm 10 on Bash)
    const applyProc = spawnSync(
      process.execPath,
      [
        CONFIGURE_SCRIPT,
        '--',
        '--owner=Acme-Labs',
        '--repo=custom-engine',
        '--codeowners=@Acme-Labs/engine-team',
        '--security-email=sec@acme.dev',
        '--conduct-email=coc@acme.dev',
        `--root=${tmpRepo}`,
      ],
      { encoding: 'utf8' },
    );
    expect(applyProc.status).toBe(0);

    const readme = readFileSync(join(tmpRepo, 'README.md'), 'utf8');
    expect(readme).not.toContain('Maintainer Note:');
    expect(readme).toContain('https://github.com/Acme-Labs/custom-engine/actions/workflows/ci.yml');
    expect(readme).toContain('Live Demo: https://acme-labs.github.io/custom-engine/');
    expect(readme).toContain('--repo custom-engine');
    expect(readme).toContain('--repo Acme-Labs/custom-engine');

    const codeowners = readFileSync(join(tmpRepo, '.github/CODEOWNERS'), 'utf8');
    expect(codeowners).not.toContain('configure-repo.mjs');
    expect(codeowners).toContain('* @Acme-Labs/engine-team');

    const security = readFileSync(join(tmpRepo, 'SECURITY.md'), 'utf8');
    expect(security).toContain('sec@acme.dev');
    expect(security).not.toContain('configured before publication');

    const coc = readFileSync(join(tmpRepo, 'CODE_OF_CONDUCT.md'), 'utf8');
    expect(coc).toContain('coc@acme.dev');
    expect(coc).not.toContain('configured before publication');

    // Lowercase fixture preserved intact
    expect(readFileSync(join(tmpRepo, 'packages/runtime/tests/fixture.test.ts'), 'utf8')).toBe(
      "const url = 'https://owner.github.io/3.engine/';\n",
    );

    // Post-apply --check passes
    const checkAfter = spawnSync(
      process.execPath,
      [CONFIGURE_SCRIPT, '--', '--check', `--root=${tmpRepo}`],
      { encoding: 'utf8' },
    );
    expect(checkAfter.status).toBe(0);

    // Re-running on an already-configured repo fails loudly unless --allow-noop is passed
    errSpy.mockClear();
    const rerunNoop = runConfigureRepo([
      '--owner=other-org',
      '--repo=other-repo',
      '--email=ops@other.dev',
      `--root=${tmpRepo}`,
    ]);
    expect(rerunNoop.exitCode).toBe(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('Zero publication placeholders matched'));

    errSpy.mockClear();
    const rerunAllowed = runConfigureRepo([
      '--owner=other-org',
      '--repo=other-repo',
      '--email=ops@other.dev',
      '--allow-noop',
      `--root=${tmpRepo}`,
    ]);
    expect(rerunAllowed.exitCode).toBe(0);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('Warning: zero publication placeholders matched'));
  });

  it('also replaces gerry-engine slug, Pages demo URL, and --repo flag placeholders cleanly', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const tmpRepo = makeTempDir('gerry-cfg-test-');
    writeFileSync(
      join(tmpRepo, 'README.md'),
      [
        `Repo: https://github.com/${GERRY_SLUG_PH}`,
        `Demo: https://${GERRY_PAGES_DEMO_PH}/`,
        'pnpm configure:repo --owner <owner> --repo gerry-engine --email <email>',
        '',
      ].join('\n'),
      'utf8',
    );

    expect(runConfigureRepo(['--check', `--root=${tmpRepo}`]).exitCode).toBe(1);
    const res = runConfigureRepo([
      '--owner=studio-x',
      '--repo=mobile-blast',
      '--email=dev@studio-x.dev',
      `--root=${tmpRepo}`,
    ]);
    expect(res.exitCode).toBe(0);
    const readme = readFileSync(join(tmpRepo, 'README.md'), 'utf8');
    expect(readme).toContain('Repo: https://github.com/studio-x/mobile-blast');
    expect(readme).toContain('Demo: https://studio-x.github.io/mobile-blast/');
    expect(readme).toContain('--repo mobile-blast');
    expect(runConfigureRepo(['--check', `--root=${tmpRepo}`]).exitCode).toBe(0);

    // Also allow repository homepage URL when GitHub Pages demo is disabled
    writeFileSync(
      join(tmpRepo, 'package.json'),
      JSON.stringify({
        name: 'mobile-blast',
        repository: { type: 'git', url: 'https://github.com/studio-x/mobile-blast.git' },
        homepage: 'https://github.com/studio-x/mobile-blast',
        bugs: { url: 'https://github.com/studio-x/mobile-blast/issues' },
      }),
      'utf8',
    );
    expect(
      runConfigureRepo(['--check', '--expected-repo=studio-x/mobile-blast', `--root=${tmpRepo}`])
        .exitCode,
    ).toBe(0);
  });

  it('exempts local repo directory prefixes in backtick paths while still catching owner drift', () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const tmpRepo = makeTempDir('gerry-cfg-drift-test-');
    writeFileSync(
      join(tmpRepo, 'package.json'),
      JSON.stringify({
        name: 'gerry-engine-monorepo',
        repository: { type: 'git', url: 'https://github.com/ClaudTheToad/gerry-engine.git' },
        homepage: 'https://github.com/ClaudTheToad/gerry-engine',
        bugs: { url: 'https://github.com/ClaudTheToad/gerry-engine/issues' },
      }),
      'utf8',
    );
    writeFileSync(
      join(tmpRepo, 'README.md'),
      [
        'Local paths: `crates/gerry-engine`, `plugins/gerry-engine`, `plugin/gerry-engine`,',
        '`packages/gerry-engine`, `apps/gerry-engine`, `tools/gerry-engine`, `examples/gerry-engine`,',
        '`docs/gerry-engine`, `target/gerry-engine`, `release-dist/gerry-engine`,',
        '`stage-wasm/gerry-engine`, `stage-sandbox/gerry-engine`, `stage-template/gerry-engine`.',
        'Canonical repo: `ClaudTheToad/gerry-engine`.',
        '',
      ].join('\n'),
      'utf8',
    );

    expect(
      runConfigureRepo([
        '--check',
        '--expected-repo=ClaudTheToad/gerry-engine',
        `--root=${tmpRepo}`,
      ]).exitCode,
    ).toBe(0);

    const otherSlug = ['other-owner', 'gerry-engine'].join('/');
    const driftedGithubUrl = ['https://github.com', 'crates', 'gerry-engine'].join('/');
    const driftedCratesSlug = ['crates', 'gerry-engine'].join('/');

    writeFileSync(
      join(tmpRepo, 'README.md'),
      `Drifted slug: \`${otherSlug}\`.\n`,
      'utf8',
    );
    expect(
      runConfigureRepo([
        '--check',
        '--expected-repo=ClaudTheToad/gerry-engine',
        `--root=${tmpRepo}`,
      ]).exitCode,
    ).toBe(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining(`owner drift '${otherSlug}'`));

    errSpy.mockClear();
    writeFileSync(
      join(tmpRepo, 'README.md'),
      `Drifted GitHub URL: ${driftedGithubUrl}\n`,
      'utf8',
    );
    expect(
      runConfigureRepo([
        '--check',
        '--expected-repo=ClaudTheToad/gerry-engine',
        `--root=${tmpRepo}`,
      ]).exitCode,
    ).toBe(1);
    expect(errSpy).toHaveBeenCalledWith(expect.stringContaining(`owner drift '${driftedCratesSlug}'`));
  });
});

describe('scripts/run-env.mjs', () => {
  it('parses KEY=VAL assignments and merges keys case-insensitively on win32', () => {
    const parsed = parseRunEnvArgs(['A=1', 'B=hello=world', '--', 'node', '-v']);
    expect(parsed).toEqual({
      assignments: [
        ['A', '1'],
        ['B', 'hello=world'],
      ],
      cmd: 'node',
      cmdArgs: ['-v'],
    });

    expect(() => parseRunEnvArgs(['NO_SEP'])).toThrow(/Usage:/);
    expect(() => parseRunEnvArgs(['BADKEY', '--', 'node'])).toThrow(/Invalid environment assignment/);

    const merged = mergeEnv(
      { Path: 'C:\\bin', foo: 'old', KEEP: '1' },
      [['FOO', 'new'], ['PATH', 'C:\\override']],
      'win32',
    );
    expect(merged.FOO).toBe('new');
    expect('foo' in merged).toBe(false);
    expect(merged.PATH).toBe('C:\\override');
    expect('Path' in merged).toBe(false);
    expect(findEnvValue({ ComSpec: 'C:\\Windows\\System32\\cmd.exe' }, 'COMSPEC', 'win32')).toBe(
      'C:\\Windows\\System32\\cmd.exe',
    );
  });

  it('executes child commands with injected env vars and preserves special characters verbatim', () => {
    const res = spawnSync(
      process.execPath,
      [
        RUN_ENV_SCRIPT,
        'TEST_VAR=ok=1',
        'PCT_SENTINEL=SHOULD_NOT_EXPAND',
        '--',
        'node',
        '-e',
        'process.stdout.write(JSON.stringify({ env: process.env.TEST_VAR, argv: process.argv.slice(1) }))',
        'hello world',
        '%PCT_SENTINEL%',
        'quote"here',
        'trail\\',
      ],
      { encoding: 'utf8' },
    );
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.env).toBe('ok=1');
    expect(parsed.argv).toEqual(['hello world', '%PCT_SENTINEL%', 'quote"here', 'trail\\']);
  });

  it.skipIf(process.platform !== 'win32')(
    'prevents cmd.exe injection and preserves %VAR%, quotes, backslashes, and delimiters through Windows .cmd',
    () => {
      expect(() => quoteForCmdExe('bad\nline')).toThrow(/Refusing Windows cmd\.exe/);
      expect(() => quoteForCmdExe('bad\rline')).toThrow(/Refusing Windows cmd\.exe/);
      expect(() => quoteForCmdExe('bad\0nul')).toThrow(/Refusing Windows cmd\.exe/);

      const cmdDir = makeTempDir('gerry-engine-runenv-cmd-');
      const batPath = join(cmdDir, 'echo-args.cmd');
      writeFileSync(
        batPath,
        `@echo off\r\n"${process.execPath}" -e "process.stdout.write(JSON.stringify({ env: process.env.TEST_ENV_KEY, argv: process.argv.slice(1) }))" %*\r\n`,
        'utf8',
      );

      const payloads = [
        'hello world',
        '%SECRET_VAR%',
        'a"b',
        'a"&echo INJECTED',
        'a\\"&echo INJECTED',
        'a\\%SECRET_VAR%',
        'a"%SECRET_VAR%',
        'C:\\dir\\',
        'a=b;c,d!e',
      ];

      const res = spawnSync(
        process.execPath,
        [
          RUN_ENV_SCRIPT,
          'TEST_ENV_KEY=win-ok',
          'SECRET_VAR=LEAKED',
          '--',
          batPath,
          ...payloads,
        ],
        { encoding: 'utf8' },
      );

      expect(res.status).toBe(0);
      expect(res.stdout).not.toContain('INJECTED\r\n');
      const parsed = JSON.parse(res.stdout);
      expect(parsed.env).toBe('win-ok');
      expect(parsed.argv).toEqual(payloads);
      expect(quoteForCmdExe('%SECRET_VAR%')).toContain('^%');
    },
  );
});

describe('README.md quickstart compile guard', () => {
  it('compiles the top-level 30-line TypeScript quickstart block strictly with 0 errors', () => {
    const readme = readFileSync(resolve(REPO_ROOT, 'README.md'), 'utf8');
    const quickstartSectionMatch = readme.match(
      /## Quickstart in 30 lines[\s\S]*?```ts\r?\n([\s\S]*?)\r?\n```/,
    );
    expect(quickstartSectionMatch).not.toBeNull();
    const snippetSource = quickstartSectionMatch![1]!;
    expect(snippetSource).toContain("import { defineGame, shapes } from '@gerry-engine/gameplay'");

    const virtualGamePath = resolve(REPO_ROOT, '__readme_quickstart_verify__.ts');
    const baseCfg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'tsconfig.base.json'), 'utf8'));
    const testCfg = JSON.parse(readFileSync(resolve(REPO_ROOT, 'tsconfig.test.json'), 'utf8'));

    const converted = ts.convertCompilerOptionsFromJson(
      {
        ...baseCfg.compilerOptions,
        ...testCfg.compilerOptions,
        baseUrl: '.',
        noEmit: true,
        skipLibCheck: true,
      },
      REPO_ROOT,
    );
    expect(converted.errors).toEqual([]);

    const host = ts.createCompilerHost(converted.options, true);
    const origGetSourceFile = host.getSourceFile.bind(host);
    const origFileExists = host.fileExists.bind(host);
    host.fileExists = (fileName) =>
      resolve(fileName) === virtualGamePath ? true : origFileExists(fileName);
    host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
      if (resolve(fileName) === virtualGamePath) {
        return ts.createSourceFile(fileName, snippetSource, languageVersion);
      }
      return origGetSourceFile(fileName, languageVersion, onError, shouldCreate);
    };

    const program = ts.createProgram([virtualGamePath], converted.options, host);
    const sourceFile = program.getSourceFile(virtualGamePath)!;
    const diagnostics = [
      ...program.getSyntacticDiagnostics(sourceFile),
      ...program.getSemanticDiagnostics(sourceFile),
    ];

    expect(
      diagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, '\n')),
    ).toEqual([]);
  }, 15_000);
});
