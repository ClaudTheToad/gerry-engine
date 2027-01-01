import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  assertDistinctInOutPaths,
  buildGltfpackArgs,
  buildToktxArgs,
  inspectKtx2File,
  parseCliArgs,
  validateSafePathArg,
} from '../asset-cooker/cli.mjs';
import {
  BASIS_WORKER_CSP_HEADER,
  ENGINE_CSP_HEADER,
  ENGINE_DEV_CSP_HEADER,
  applySecurityAndIsolationHeaders,
  createBasisEsmShimPlugin,
  isBasisTranscoderWorkerPath,
  resolveSafeWasmFilePath,
} from '../vite-engine-plugin.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const CLI_PATH = resolve(REPO_ROOT, 'tools/asset-cooker/cli.mjs');

const KTX2_MAGIC = new Uint8Array([
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
]);

function makeSyntheticKtx2Bytes(opts?: {
  totalBytes?: number;
  typeSize?: number;
  width?: number;
  height?: number;
  layers?: number;
  faces?: number;
  mipLevels?: number;
  scheme?: number;
  badMagic?: boolean;
}): Uint8Array {
  const mipLevels = opts?.mipLevels ?? 4;
  const totalBytes = opts?.totalBytes ?? 80 + Math.max(1, mipLevels) * 24 + 32;
  const buf = new Uint8Array(totalBytes);
  if (!opts?.badMagic && totalBytes >= 12) {
    buf.set(KTX2_MAGIC, 0);
  }
  if (totalBytes >= 80) {
    const dv = new DataView(buf.buffer);
    dv.setUint32(16, opts?.typeSize ?? 1, true);
    dv.setUint32(20, opts?.width ?? 1024, true);
    dv.setUint32(24, opts?.height ?? 512, true);
    dv.setUint32(32, opts?.layers ?? 0, true);
    dv.setUint32(36, opts?.faces ?? 1, true);
    dv.setUint32(40, mipLevels, true);
    dv.setUint32(44, opts?.scheme ?? 2, true);
  }
  return buf;
}

describe('tools/asset-cooker/cli.mjs — CLI Validation, Normal Maps & KTX2 Inspection', () => {
  it('parses commands, options, leading pnpm --, and POSIX mid-command -- end-of-options', () => {
    expect(parseCliArgs(['--', '--help'])).toMatchObject({
      command: 'help',
      positionals: [],
    });

    const parsedKtx2 = parseCliArgs([
      '--cook-ktx2',
      'in.png',
      'out.ktx2',
      '--mode=uastc',
      '--colorspace',
      'linear',
      '--normal-map',
      '--root=./assets',
    ]);
    expect(parsedKtx2).toEqual({
      command: 'cook-ktx2',
      positionals: ['in.png', 'out.ktx2'],
      mode: 'uastc',
      colorspace: 'linear',
      normalMap: true,
      root: './assets',
    });

    // POSIX '--' ends option parsing so subsequent '-' tokens become positionals (not parsed as flags)
    const afterDoubleDash = parseCliArgs(['--inspect-ktx2', '--', '-literal.ktx2']);
    expect(afterDoubleDash.command).toBe('inspect-ktx2');
    expect(afterDoubleDash.positionals).toEqual(['-literal.ktx2']);

    expect(() => parseCliArgs(['--unknown-flag'])).toThrow(/Unknown flag/i);
    expect(() => parseCliArgs(['--help', '--self-test'])).toThrow(/Conflicting commands/i);
    expect(() => parseCliArgs(['--cook-ktx2', '--mode', 'uastc', '--mode=etc1s'])).toThrow(
      /Conflicting duplicate --mode/i,
    );
    expect(() => parseCliArgs(['--cook-ktx2', '--colorspace=srgb', '--colorspace=linear'])).toThrow(
      /Conflicting duplicate --colorspace/i,
    );
  });

  it('rejects control chars, flag injection, --root escapes, and in-place overwrites', () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'gerry-engine-cooker-'));
    const siblingDir = mkdtempSync(join(tmpdir(), 'gerry-engine-cooker-evil-'));
    try {
      const insideFile = join(tmpRoot, 'albedo.png');
      const outFile = join(tmpRoot, 'albedo.ktx2');
      const outsideFile = join(siblingDir, 'escape.png');
      writeFileSync(insideFile, 'png');
      writeFileSync(outsideFile, 'png');

      // Valid paths inside --root pass
      expect(validateSafePathArg('input', insideFile, true, tmpRoot)).toBe(resolve(insideFile));
      expect(validateSafePathArg('output', outFile, false, tmpRoot)).toBe(resolve(outFile));

      // Control characters / NUL bytes rejected
      expect(() => validateSafePathArg('input', `${insideFile}\0.png`, false)).toThrow(/NUL|control/i);
      expect(() => validateSafePathArg('input', `${insideFile}\n`, false)).toThrow(/NUL|control/i);

      // Leading '-' rejected (prevents toktx/gltfpack flag injection)
      expect(() => validateSafePathArg('input', '-evil.png', false)).toThrow(/flag injection/i);

      // --root traversal & prefix-collision sibling dir rejected
      expect(() => validateSafePathArg('input', outsideFile, true, tmpRoot)).toThrow(/--root boundary/i);
      expect(() => validateSafePathArg('output', join(tmpRoot, '..', 'escape.ktx2'), false, tmpRoot)).toThrow(
        /--root boundary/i,
      );

      // In-place overwrite rejected
      expect(() => assertDistinctInOutPaths(insideFile, insideFile)).toThrow(/in-place overwrite/i);
      expect(() => assertDistinctInOutPaths(insideFile, outFile)).not.toThrow();
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
      rmSync(siblingDir, { recursive: true, force: true });
    }
  });

  it('builds Three.js-compatible 3-channel RGB normal-map toktx args (NO --normal_mode) and gltfpack args', () => {
    const uastcNormal = buildToktxArgs('in_n.png', 'out_n.ktx2', {
      mode: 'uastc',
      normalMap: true,
    });
    expect(uastcNormal).toContain('--uastc');
    expect(uastcNormal).toContain('--assign_oetf');
    expect(uastcNormal[uastcNormal.indexOf('--assign_oetf') + 1]).toBe('linear');
    expect(uastcNormal).toContain('--normalize');
    expect(uastcNormal).toContain('--uastc_rdo_l');
    expect(uastcNormal[uastcNormal.indexOf('--uastc_rdo_l') + 1]).toBe('0');
    // Must NEVER emit Khronos 2-channel swizzle --normal_mode (breaks Three.js MeshStandardNodeMaterial)
    expect(uastcNormal).not.toContain('--normal_mode');

    expect(() =>
      buildToktxArgs('in_n.png', 'out_n.ktx2', {
        mode: 'uastc',
        colorspace: 'srgb',
        normalMap: true,
      }),
    ).toThrow(/requires --colorspace linear/i);

    const etc1sAlbedo = buildToktxArgs('in_a.png', 'out_a.ktx2', {
      mode: 'etc1s',
      colorspace: 'srgb',
    });
    expect(etc1sAlbedo).toContain('--bcmp');
    expect(etc1sAlbedo).not.toContain('--normalize');
    expect(etc1sAlbedo[etc1sAlbedo.length - 2]).toBe('out_a.ktx2');
    expect(etc1sAlbedo[etc1sAlbedo.length - 1]).toBe('in_a.png');

    expect(() => buildToktxArgs('in.png', 'out.ktx2', { mode: 'bc7' })).toThrow(/Invalid --mode/i);
    expect(() => buildToktxArgs('in.png', 'out.ktx2', { colorspace: 'p3' })).toThrow(
      /Invalid --colorspace/i,
    );

    expect(buildGltfpackArgs('raw.glb', 'out.glb')).toEqual([
      '-i',
      'raw.glb',
      '-o',
      'out.glb',
      '-cc',
      '-kn',
      '-km',
    ]);
  });

  it('inspects KTX2 headers with bounded 80-byte reads and rejects malformed/truncated files', () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gerry-engine-ktx2-'));
    try {
      const validFile = join(tmpDir, 'valid.ktx2');
      writeFileSync(validFile, makeSyntheticKtx2Bytes({ width: 2048, height: 1024, mipLevels: 11, scheme: 2 }));
      const info = inspectKtx2File(validFile);
      expect(info).toMatchObject({
        width: 2048,
        height: 1024,
        faces: 1,
        mipLevels: 11,
        supercompression: 'ZSTANDARD (UASTC+Zstd)',
      });

      const tooSmall = join(tmpDir, 'small.ktx2');
      writeFileSync(tooSmall, new Uint8Array(40));
      expect(() => inspectKtx2File(tooSmall)).toThrow(/too small/i);

      const badMagic = join(tmpDir, 'badmagic.ktx2');
      writeFileSync(badMagic, makeSyntheticKtx2Bytes({ badMagic: true }));
      expect(() => inspectKtx2File(badMagic)).toThrow(/Invalid KTX2 identifier/i);

      const zeroWidth = join(tmpDir, 'zerowidth.ktx2');
      writeFileSync(zeroWidth, makeSyntheticKtx2Bytes({ width: 0 }));
      expect(() => inspectKtx2File(zeroWidth)).toThrow(/pixelWidth/i);

      const badFaces = join(tmpDir, 'badfaces.ktx2');
      writeFileSync(badFaces, makeSyntheticKtx2Bytes({ faces: 3 }));
      expect(() => inspectKtx2File(badFaces)).toThrow(/faceCount/i);

      const truncatedLevels = join(tmpDir, 'trunc.ktx2');
      writeFileSync(truncatedLevels, makeSyntheticKtx2Bytes({ mipLevels: 10, totalBytes: 80 }));
      expect(() => inspectKtx2File(truncatedLevels)).toThrow(/truncated/i);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('executes CLI subprocess for --help, --self-test, --inspect-ktx2, and rejects unsafe invocations', () => {
    const helpRes = spawnSync(process.execPath, [CLI_PATH, '--help'], { encoding: 'utf8' });
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain('--root <dir>');
    expect(helpRes.stdout).toContain('--normal-map');

    const selfTestRes = spawnSync(process.execPath, [CLI_PATH, '--self-test'], { encoding: 'utf8' });
    expect(selfTestRes.status).toBe(0);
    const summary = JSON.parse(selfTestRes.stdout) as {
      status: string;
      vertices: number;
      lod0Triangles: number;
      lod1Triangles: number;
      compressionRatio: number;
    };
    expect(summary.status).toBe('ok');
    expect(summary.vertices).toBeGreaterThan(0);
    expect(summary.lod1Triangles).toBeLessThan(summary.lod0Triangles);
    expect(summary.compressionRatio).toBeGreaterThan(1);

    const tmpDir = mkdtempSync(join(tmpdir(), 'gerry-engine-cli-sub-'));
    try {
      const ktx2Path = join(tmpDir, 'sample.ktx2');
      writeFileSync(ktx2Path, makeSyntheticKtx2Bytes({ width: 512, height: 512, mipLevels: 3, scheme: 1 }));
      const inspectRes = spawnSync(
        process.execPath,
        [CLI_PATH, '--inspect-ktx2', ktx2Path, '--root', tmpDir],
        { encoding: 'utf8' },
      );
      expect(inspectRes.status).toBe(0);
      expect(JSON.parse(inspectRes.stdout)).toMatchObject({
        width: 512,
        height: 512,
        mipLevels: 3,
        supercompression: 'BASIS_LZ (ETC1S)',
      });

      const samePathRes = spawnSync(
        process.execPath,
        [CLI_PATH, '--cook-ktx2', ktx2Path, ktx2Path],
        { encoding: 'utf8' },
      );
      expect(samePathRes.status).toBe(1);
      expect(samePathRes.stderr).toMatch(/in-place overwrite/i);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('tools/vite-engine-plugin.mjs & apps/*/public/_headers — Strict CSP, Basis Isolation & Path Safety', () => {
  it('enforces strict CSP on main/engine paths and isolates unsafe-eval strictly to Basis transcoder worker', () => {
    // Document & engine worker CSPs MUST NEVER permit unsafe-eval or unsafe-inline
    expect(ENGINE_CSP_HEADER).not.toContain("'unsafe-eval'");
    expect(ENGINE_CSP_HEADER).not.toContain("'unsafe-inline'");
    expect(ENGINE_CSP_HEADER).toContain("script-src 'self' 'wasm-unsafe-eval'");
    expect(ENGINE_CSP_HEADER).toContain("worker-src 'self'");
    expect(ENGINE_CSP_HEADER).toContain("connect-src 'self'");

    expect(ENGINE_DEV_CSP_HEADER).not.toContain("'unsafe-eval'");
    expect(ENGINE_DEV_CSP_HEADER).not.toContain("'unsafe-inline'");
    expect(ENGINE_DEV_CSP_HEADER).toContain('ws://127.0.0.1:*');

    // Basis worker CSP quarantines unsafe-eval with default-src 'none' & worker-src 'none'
    expect(BASIS_WORKER_CSP_HEADER).toContain("default-src 'none'");
    expect(BASIS_WORKER_CSP_HEADER).toContain("script-src 'self' 'unsafe-eval' 'wasm-unsafe-eval'");
    expect(BASIS_WORKER_CSP_HEADER).toContain("worker-src 'none'");

    // Path matcher hits dev, built, and subpath Basis worker URLs and rejects everything else
    expect(isBasisTranscoderWorkerPath('/assets/basis-transcoder.worker-AbC123.js')).toBe(true);
    expect(isBasisTranscoderWorkerPath('/3.engine/assets/basis-transcoder.worker-Xy9_z.js')).toBe(true);
    expect(
      isBasisTranscoderWorkerPath(
        '/@fs/C:/Dev/3.engine/packages/renderer-webgpu/src/basis-transcoder.worker.ts?worker_file&type=module',
      ),
    ).toBe(true);
    expect(isBasisTranscoderWorkerPath('/assets/engine.worker-AbC123.js')).toBe(false);
    expect(isBasisTranscoderWorkerPath('/index.html')).toBe(false);
    expect(isBasisTranscoderWorkerPath('/wasm/gerry_sim_simd128.wasm')).toBe(false);
    expect(isBasisTranscoderWorkerPath('')).toBe(false);

    // Header application sets COOP/COEP/CORP + right CSP variant
    const captureHeaders = (isDev: boolean, isBasisWorker: boolean) => {
      const headers = new Map<string, string>();
      applySecurityAndIsolationHeaders(
        { setHeader: (k: string, v: string) => headers.set(k, v) },
        isDev,
        { isBasisWorker },
      );
      return headers;
    };

    const prodDoc = captureHeaders(false, false);
    expect(prodDoc.get('Cross-Origin-Opener-Policy')).toBe('same-origin');
    expect(prodDoc.get('Cross-Origin-Embedder-Policy')).toBe('require-corp');
    expect(prodDoc.get('Cross-Origin-Resource-Policy')).toBe('same-origin');
    expect(prodDoc.get('Content-Security-Policy')).toBe(ENGINE_CSP_HEADER);

    const basisWorker = captureHeaders(false, true);
    expect(basisWorker.get('Content-Security-Policy')).toBe(BASIS_WORKER_CSP_HEADER);

    const devDoc = captureHeaders(true, false);
    expect(devDoc.get('Content-Security-Policy')).toBe(ENGINE_DEV_CSP_HEADER);
  });

  it('rejects Wasm path traversal and shims basis_transcoder.js idempotently across POSIX and Windows paths', () => {
    const wasmDir = resolve(REPO_ROOT, 'packages/abi/wasm');
    expect(resolveSafeWasmFilePath(wasmDir, 'gerry_sim_simd128.wasm')).toBe(
      resolve(wasmDir, 'gerry_sim_simd128.wasm'),
    );
    expect(resolveSafeWasmFilePath(wasmDir, '../secret.wasm')).toBeNull();
    expect(resolveSafeWasmFilePath(wasmDir, 'sub/engine.wasm')).toBeNull();
    expect(resolveSafeWasmFilePath(wasmDir, 'sub\\engine.wasm')).toBeNull();
    expect(resolveSafeWasmFilePath(wasmDir, 'engine\0.wasm')).toBeNull();
    expect(resolveSafeWasmFilePath(wasmDir, 'C:evil.wasm')).toBeNull();
    expect(resolveSafeWasmFilePath(wasmDir, '')).toBeNull();

    const shim = createBasisEsmShimPlugin('test');
    const transform = shim.transform as (
      code: string,
      id: string,
    ) => { code: string; map: null } | null;

    const posixOut = transform(
      'var BASIS = function() {};',
      '/repo/node_modules/three/examples/jsm/libs/basis/basis_transcoder.js',
    );
    expect(posixOut?.code).toContain('export default BASIS;');

    const winOut = transform(
      'var BASIS = function() {};',
      'C:\\Dev\\3.engine\\node_modules\\three\\examples\\jsm\\libs\\basis\\basis_transcoder.js?v=123',
    );
    expect(winOut?.code).toContain('export default BASIS;');

    // Idempotent when already containing export default
    expect(
      transform(
        'var BASIS = function() {};\nexport default BASIS;\n',
        '/libs/basis/basis_transcoder.js',
      ),
    ).toBeNull();

    // Ignores unrelated modules
    expect(transform('console.log(1);', '/src/main.ts')).toBeNull();
  });

  it('validates multi-host Cloudflare Pages & Netlify _headers syntax, document CSP, .gscnb MIME, and isolated Basis worker CSP across sandbox & bench-harness', () => {
    type HeadersBlock = {
      rule: string;
      lines: string[];
      headers: Array<{ name: string; value: string }>;
    };

    const parseHeadersBlocks = (content: string): HeadersBlock[] => {
      const blocks: HeadersBlock[] = [];
      let current: HeadersBlock | null = null;
      for (const rawLine of content.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        if (!/^\s/.test(rawLine) && trimmed.startsWith('/')) {
          current = { rule: trimmed, lines: [], headers: [] };
          blocks.push(current);
          continue;
        }
        if (current) {
          current.lines.push(trimmed);
          const colonIdx = trimmed.indexOf(':');
          if (colonIdx > 0) {
            current.headers.push({
              name: trimmed.slice(0, colonIdx).trim().toLowerCase(),
              value: trimmed.slice(colonIdx + 1).trim(),
            });
          }
        }
      }
      return blocks;
    };

    const getHeaderValues = (block: HeadersBlock, headerName: string): string[] =>
      block.headers
        .filter((h) => h.name === headerName.toLowerCase())
        .map((h) => h.value);

    const requiredRoutes = [
      '/*',
      '/',
      '/index.html',
      '/:subpath/',
      '/:subpath/index.html',
      '/assets/*',
      '/:subpath/assets/*',
      '/assets/basis-transcoder.worker*',
      '/:subpath/assets/basis-transcoder.worker*',
      '/scenes/*',
      '/:subpath/scenes/*',
      '/*.gscnb',
      '/wasm/*',
      '/:subpath/wasm/*',
    ];
    const htmlEntryRoutes = ['/', '/index.html', '/:subpath/', '/:subpath/index.html'];

    for (const relPath of ['apps/sandbox/public/_headers', 'apps/bench-harness/public/_headers']) {
      const content = readFileSync(resolve(REPO_ROOT, relPath), 'utf8');
      const blocks = parseHeadersBlocks(content);
      const ruleLines = blocks.map((b) => b.rule);
      const blockByRule = new Map<string, HeadersBlock>();
      for (const block of blocks) {
        expect(blockByRule.has(block.rule), `Duplicate rule ${block.rule} in ${relPath}`).toBe(
          false,
        );
        blockByRule.set(block.rule, block);
      }

      // Reject multi-splat patterns (e.g. /*/assets/*) while allowing extension globs (e.g. /*.gscnb)
      for (const rule of ruleLines) {
        const splatCount = (rule.match(/\*/g) ?? []).length;
        expect(splatCount, `Multi-splat rule in ${relPath}: ${rule}`).toBeLessThanOrEqual(1);
        const starIdx = rule.indexOf('*');
        if (starIdx !== -1 && starIdx !== rule.length - 1) {
          expect(
            rule,
            `Invalid non-trailing non-extension splat in ${relPath}: ${rule}`,
          ).toMatch(/\/\*\.([a-z0-9]+)$/i);
        }
      }

      // Require all Wave 3 multi-host routes
      for (const route of requiredRoutes) {
        expect(ruleLines, `Missing required route ${route} in ${relPath}`).toContain(route);
      }

      // Root /* sets COOP/COEP/CORP without Content-Security-Policy or 'unsafe-eval'
      const rootBlock = blockByRule.get('/*')!;
      expect(getHeaderValues(rootBlock, 'cross-origin-opener-policy')).toContain('same-origin');
      expect(getHeaderValues(rootBlock, 'cross-origin-embedder-policy')).toContain('require-corp');
      expect(getHeaderValues(rootBlock, 'cross-origin-resource-policy')).toContain('same-origin');
      expect(getHeaderValues(rootBlock, 'content-security-policy')).toHaveLength(0);
      expect(rootBlock.lines.join('\n')).not.toContain("'unsafe-eval'");

      // HTML entry routes set strict document CSP without 'unsafe-eval', 'unsafe-inline', or blob: in execution/worker directives
      for (const docRoute of htmlEntryRoutes) {
        const docBlock = blockByRule.get(docRoute)!;
        const cspValues = getHeaderValues(docBlock, 'content-security-policy');
        expect(cspValues, `Missing CSP in ${relPath} for ${docRoute}`).toHaveLength(1);
        const csp = cspValues[0] ?? '';
        expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
        expect(csp).toContain("worker-src 'self'");
        expect(csp).not.toContain("'unsafe-eval'");
        expect(csp).not.toContain("'unsafe-inline'");

        const directives = csp
          .toLowerCase()
          .split(';')
          .map((d) => d.trim())
          .filter(Boolean);
        for (const dir of directives) {
          const tokens = dir.split(/\s+/);
          const directiveName = tokens[0];
          if (
            directiveName === 'default-src' ||
            directiveName === 'script-src' ||
            directiveName === 'worker-src'
          ) {
            expect(
              tokens,
              `Forbidden blob: in ${directiveName} for ${relPath} (${docRoute})`,
            ).not.toContain('blob:');
          }
        }
      }

      // No Cloudflare-only '! Content-Security-Policy' override anywhere in the file;
      // 'unsafe-eval' appears exclusively inside basis-transcoder.worker* rules.
      expect(
        content,
        `Forbidden '! Content-Security-Policy' override in ${relPath}`,
      ).not.toMatch(/^\s*!\s*Content-Security-Policy\b/im);

      let basisWorkerCount = 0;
      for (const block of blocks) {
        expect(
          block.lines.some((l) => l.startsWith('!')),
          `Unexpected '!' header override under ${block.rule} in ${relPath}`,
        ).toBe(false);
        if (/basis-transcoder\.worker\*$/.test(block.rule)) {
          basisWorkerCount += 1;
          const workerCsp = getHeaderValues(block, 'content-security-policy');
          expect(workerCsp, `Missing CSP on ${block.rule} in ${relPath}`).toHaveLength(1);
          const workerCspValue = workerCsp[0] ?? '';
          expect(workerCspValue).toContain("'unsafe-eval'");
          expect(workerCspValue).toContain("'wasm-unsafe-eval'");
          expect(workerCspValue).not.toContain("'unsafe-inline'");
        } else {
          expect(
            block.lines.join('\n'),
            `Unexpected 'unsafe-eval' outside basis-transcoder.worker* in ${relPath} (${block.rule})`,
          ).not.toContain("'unsafe-eval'");
        }
      }
      expect(basisWorkerCount).toBe(2);

      // .gscnb & /scenes/* rules set binary MIME + CORP same-origin
      const gscnbBlocks = blocks.filter(
        (b) => b.rule === '/scenes/*' || b.rule === '/:subpath/scenes/*' || b.rule.endsWith('.gscnb'),
      );
      expect(gscnbBlocks.length).toBeGreaterThanOrEqual(3);
      for (const block of gscnbBlocks) {
        expect(
          getHeaderValues(block, 'content-type'),
          `Missing application/octet-stream on ${block.rule} in ${relPath}`,
        ).toContain('application/octet-stream');
        expect(
          getHeaderValues(block, 'cross-origin-resource-policy'),
          `Missing CORP same-origin on ${block.rule} in ${relPath}`,
        ).toContain('same-origin');
      }

      // /wasm/* rules set application/wasm + CORP same-origin
      for (const wasmRoute of ['/wasm/*', '/:subpath/wasm/*']) {
        const wasmBlock = blockByRule.get(wasmRoute)!;
        expect(getHeaderValues(wasmBlock, 'content-type')).toContain('application/wasm');
        expect(getHeaderValues(wasmBlock, 'cross-origin-resource-policy')).toContain('same-origin');
      }
    }
  });
});
