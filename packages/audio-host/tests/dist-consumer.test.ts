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
    const workletJs = readFileSync(resolve(HOST_DIST, 'worklet-entry.js'), 'utf8');
    expect(indexJs).not.toContain('?worker&url');
    expect(indexJs).toContain('worklet-entry.js');
    expect(indexJs).toContain('gerry_audio_dsp.wasm');
    expect(indexJs).toContain('gerry_audio_dsp.lite.wasm');
    expect(workletJs).not.toContain('AudioContext');
    expect(workletJs).not.toContain('?worker&url');
    expect(workletJs).not.toContain('./chunks/');
    expect(workletJs).not.toMatch(/(?:^|[;\n])\s*import\s*(?:[\w*{]|["'])/);
    expect(existsSync(resolve(HOST_DIST, 'chunks'))).toBe(false);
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
        './worklet-entry': { import: './dist/worklet-entry.js' },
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
});
