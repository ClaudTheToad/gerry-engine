import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build as viteBuild } from 'vite';
import { describe, expect, it } from 'vitest';

const HOST_DIST = resolve(import.meta.dirname, '../dist');
const AUDIO_DIST = resolve(import.meta.dirname, '../../audio/dist');
const THREE_DIST = resolve(import.meta.dirname, '../../audio-three/dist');
const BABYLON_DIST = resolve(import.meta.dirname, '../../audio-babylon/dist');

describe('Published dist/ Standard ESM & Vite 8 Consumer Integration', () => {
  it('emits clean multi-entry dist/ without Vite ?worker&url query strings and self-contained worklet-entry.js', async () => {
    const indexJs = readFileSync(resolve(HOST_DIST, 'index.js'), 'utf8');
    const hostJs = readFileSync(resolve(HOST_DIST, 'host.js'), 'utf8');
    const uploaderJs = readFileSync(resolve(HOST_DIST, 'pcm-uploader.js'), 'utf8');
    const gateJs = readFileSync(resolve(HOST_DIST, 'gate-0-4-browser.js'), 'utf8');
    const workletJs = readFileSync(resolve(HOST_DIST, 'worklet-entry.js'), 'utf8');
    const collectImportedChunks = (entrySrc: string): string => {
      let combined = entrySrc;
      for (const m of entrySrc.matchAll(/\.\/(chunks\/[^"']+\.js)/g)) {
        combined += '\n' + readFileSync(resolve(HOST_DIST, m[1]!), 'utf8');
      }
      return combined;
    };
    const hostTransitive = collectImportedChunks(hostJs);
    expect(indexJs).not.toContain('?worker&url');
    expect(hostJs).not.toContain('?worker&url');
    expect(indexJs).toContain('worklet-entry.js');
    expect(hostJs).toContain('worklet-entry.js');
    expect(hostJs).toContain('gerry_audio_dsp.wasm');
    expect(hostJs).toContain('gerry_audio_dsp.lite.wasm');
    expect(indexJs).not.toContain('OfflineAudioContext');
    expect(indexJs).not.toContain('uploadImaAdpcmAsset requires');
    expect(hostTransitive).not.toContain('OfflineAudioContext');
    expect(hostTransitive).not.toContain('uploadImaAdpcmAsset requires');
    expect(hostTransitive).not.toContain('EngineAudioWorkletKernel');
    expect(existsSync(resolve(HOST_DIST, 'host.js'))).toBe(true);
    expect(existsSync(resolve(HOST_DIST, 'host.d.ts'))).toBe(true);
    expect(uploaderJs).toContain('uploadImaAdpcmAsset');
    expect(gateJs).toContain('OfflineAudioContext');
    expect(gateJs).not.toContain('./chunks/worklet-url');
    expect(workletJs).not.toContain('AudioContext');
    expect(workletJs).not.toContain('?worker&url');
    expect(workletJs).not.toContain('./chunks/');
    expect(workletJs).not.toMatch(/(?:^|[;\n])\s*import\s*(?:[\w*{]|["'])/);
    const chunksDir = resolve(HOST_DIST, 'chunks');
    if (existsSync(chunksDir)) {
      for (const chunkFile of readdirSync(chunksDir)) {
        const chunkSrc = readFileSync(join(chunksDir, chunkFile), 'utf8');
        expect(chunkSrc).not.toContain('worklet-entry.js');
      }
    }
    expect(existsSync(resolve(HOST_DIST, 'pcm-uploader.js'))).toBe(true);
    expect(existsSync(resolve(HOST_DIST, 'gate-0-4-browser.js'))).toBe(true);
    expect(existsSync(resolve(HOST_DIST, 'gerry_audio_dsp.wasm'))).toBe(true);
    expect(existsSync(resolve(HOST_DIST, 'gerry_audio_dsp.lite.wasm'))).toBe(true);

    // Import dist/worklet-entry.js under simulated AudioWorkletGlobalScope (no window/document)
    const g = globalThis as Record<string, unknown>;
    const origProc = g.AudioWorkletProcessor;
    const origReg = g.registerProcessor;
    const origSr = g.sampleRate;
    let registered: string | null = null;
    g.AudioWorkletProcessor = class {
      public port = { onmessage: null, postMessage: () => {}, close: () => {} };
    };
    g.registerProcessor = (name: string) => {
      registered = name;
    };
    g.sampleRate = 48_000;
    try {
      const workletUrl = new URL(`file://${resolve(HOST_DIST, 'worklet-entry.js').replace(/\\/g, '/')}?t=${Date.now()}`).href;
      await import(/* @vite-ignore */ workletUrl);
      expect(registered).toBe('gerry-audio-dsp-processor');
    } finally {
      g.AudioWorkletProcessor = origProc;
      g.registerProcessor = origReg;
      g.sampleRate = origSr;
    }
  });

  it('bundles cleanly in an external Vite 8 consumer app referencing built dist/ packages', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'gerry-audio-vite8-consumer-'));
    try {
      // Link built dist artifacts under node_modules/@gerry-engine/* like an npm consumer
      const scopeDir = join(tempDir, 'node_modules', '@gerry-engine');
      mkdirSync(scopeDir, { recursive: true });

      const setupPkg = (name: string, srcRoot: string, exportsObj: Record<string, unknown>) => {
        const pkgDir = join(scopeDir, name);
        mkdirSync(pkgDir, { recursive: true });
        writeFileSync(
          join(pkgDir, 'package.json'),
          JSON.stringify({ name: `@gerry-engine/${name}`, version: '0.2.0', type: 'module', exports: exportsObj }),
        );
        symlinkSync(srcRoot, join(pkgDir, 'dist'), 'junction');
      };

      setupPkg('audio-host', HOST_DIST, {
        '.': { import: './dist/index.js', types: './dist/index.d.ts' },
        './host': { import: './dist/host.js', types: './dist/host.d.ts' },
        './worklet-entry': { import: './dist/worklet-entry.js' },
        './uploader': { import: './dist/pcm-uploader.js', types: './dist/pcm-uploader.d.ts' },
        './gate': { import: './dist/gate-0-4-browser.js', types: './dist/gate-0-4-browser.d.ts' },
      });
      setupPkg('audio', AUDIO_DIST, {
        '.': { import: './dist/index.js', types: './dist/index.d.ts' },
        './occlusion': { import: './dist/occlusion/index.js' },
        './strings': { import: './dist/strings.js' },
      });
      setupPkg('audio-three', THREE_DIST, {
        '.': { import: './dist/index.js', types: './dist/index.d.ts' },
      });
      setupPkg('audio-babylon', BABYLON_DIST, {
        '.': { import: './dist/index.js', types: './dist/index.d.ts' },
      });
      symlinkSync(
        resolve(import.meta.dirname, '../../audio-three/node_modules/three'),
        join(tempDir, 'node_modules', 'three'),
        'junction',
      );

      writeFileSync(
        join(tempDir, 'index.html'),
        `<!doctype html><html><body><script type="module" src="/main.js"></script></body></html>`,
      );
      writeFileSync(
        join(tempDir, 'main.js'),
        `import * as THREE from 'three';\nimport { createThreeAudio } from '@gerry-engine/audio-three';\nimport { createBabylonAudio } from '@gerry-engine/audio-babylon';\nimport { resolveDefaultAudioWasmUrl } from '@gerry-engine/audio-host';\nconsole.log(Boolean(THREE.PerspectiveCamera), Boolean(createThreeAudio), Boolean(createBabylonAudio), resolveDefaultAudioWasmUrl('lite'));\n`,
      );

      await viteBuild({
        root: tempDir,
        logLevel: 'silent',
        build: {
          outDir: 'out',
          minify: true,
        },
      });

      const assetsDir = join(tempDir, 'out', 'assets');
      const assetFiles = readdirSync(assetsDir);
      expect(assetFiles.some((f) => f.endsWith('.js'))).toBe(true);
      expect(assetFiles.some((f) => f.includes('gerry_audio_dsp') && f.endsWith('.wasm'))).toBe(true);
      const workletAsset = assetFiles.find((f) => f.includes('worklet-entry') && f.endsWith('.js'));
      expect(workletAsset).toBeDefined();
      const copiedWorklet = readFileSync(join(assetsDir, workletAsset!), 'utf8');
      expect(copiedWorklet).not.toContain('./chunks/');
      expect(copiedWorklet).not.toMatch(/(?:^|[;\n])\s*import\s*(?:[\w*{]|["'])/);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 20_000);

  it('Vite 8 Mode A consumer omitting PCM uploads keeps main chunk slim and resolves ./uploader & ./gate lazily', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'gerry-audio-slim-consumer-'));
    try {
      const nmDir = join(tempDir, 'node_modules', '@gerry-engine');
      mkdirSync(nmDir, { recursive: true });
      const pkgRoot = join(nmDir, 'audio-host');
      mkdirSync(pkgRoot, { recursive: true });
      symlinkSync(HOST_DIST, join(pkgRoot, 'dist'), 'junction');
      writeFileSync(
        join(pkgRoot, 'package.json'),
        JSON.stringify(
          {
            name: '@gerry-engine/audio-host',
            version: '0.3.0',
            type: 'module',
            sideEffects: ['./dist/worklet-entry.js'],
            exports: {
              '.': { import: './dist/index.js', types: './dist/index.d.ts' },
              './host': { import: './dist/host.js', types: './dist/host.d.ts' },
              './worklet-entry': { import: './dist/worklet-entry.js' },
              './uploader': { import: './dist/pcm-uploader.js', types: './dist/pcm-uploader.d.ts' },
              './gate': { import: './dist/gate-0-4-browser.js', types: './dist/gate-0-4-browser.d.ts' },
            },
          },
          null,
          2,
        ),
      );
      writeFileSync(
        join(tempDir, 'index.html'),
        `<!doctype html><html><body><script type="module" src="/main.js"></script></body></html>`,
      );
      writeFileSync(
        join(tempDir, 'main.js'),
        [
          `import { AudioEngineHost, resolveDefaultAudioWasmUrl } from '@gerry-engine/audio-host/host';`,
          `export async function bootSlim(uploadWanted, gateWanted) {`,
          `  const wasmUrl = resolveDefaultAudioWasmUrl('lite');`,
          `  if (uploadWanted) return import('@gerry-engine/audio-host/uploader');`,
          `  if (gateWanted) return import('@gerry-engine/audio-host/gate');`,
          `  return { AudioEngineHost, wasmUrl };`,
          `}`,
          `globalThis.__BOOT_SLIM__ = bootSlim;`,
        ].join('\n'),
      );

      await viteBuild({
        root: tempDir,
        logLevel: 'silent',
        build: {
          outDir: 'out',
          minify: true,
        },
      });

      const outDir = join(tempDir, 'out');
      const indexHtml = readFileSync(join(outDir, 'index.html'), 'utf8');
      const entryMatch = /<script[^>]*\ssrc="\/?([^"]+\.js)"/i.exec(indexHtml);
      expect(entryMatch).not.toBeNull();
      const assetsDir = join(outDir, 'assets');
      const assetFiles = readdirSync(assetsDir);
      const entryJs = readFileSync(join(outDir, entryMatch![1]!), 'utf8');
      expect(entryJs).not.toContain('uploadImaAdpcmAsset requires');
      expect(entryJs).not.toContain('OfflineAudioContext');
      expect(entryJs).toContain('worklet-entry');
      expect(
        assetFiles.some((f) => f.includes('pcm-uploader') && f.endsWith('.js')),
      ).toBe(true);
      expect(
        assetFiles.some((f) => f.includes('gate-0-4-browser') && f.endsWith('.js')),
      ).toBe(true);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  }, 20_000);
});
