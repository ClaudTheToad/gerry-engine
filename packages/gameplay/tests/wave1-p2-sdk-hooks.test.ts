import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { build as viteBuild } from 'vite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AUDIO_PARAM_BUS_LPF_HZ_BASE,
  AudioBusId,
  AudioOpcode,
  AUDIO_PACKET_BYTE_OFFSETS,
} from '@gerry-engine/abi';
import {
  BuiltinProceduralAssetId,
  type AudioCommandTransport,
} from '@gerry-engine/audio-host';
import { inspectDistBundle } from '@gerry-engine/cli';
import { createBasisEsmShimPlugin } from '../../../tools/vite-engine-plugin.mjs';
import { GameCommandRingEncoder } from '../src/commands';
import { GameplayAudio } from '../src/audio';
import { GameplayAi } from '../src/ai';
import { GameplayScene } from '../src/scene';
import { GameplayWorld } from '../src/world';
import { GameplayCamera } from '../src/camera';
import { WasmMemoryViews } from '../src/views';
import * as bootstrapMod from '@gerry-engine/runtime/bootstrap';
import { createGame, defineGame, shapes } from '../src/index';

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Wave 1 + P2 Gameplay SDK Hooks (client, audio, scene)', () => {
  it('routes client.ts through @gerry-engine/runtime/bootstrap and forwards dual rumble, triggers, GTAO, hash & touchControls cleanly', async () => {
    const clientSrc = readFileSync(resolve(import.meta.dirname, '../src/client.ts'), 'utf8');
    expect(clientSrc).toContain("@gerry-engine/runtime/bootstrap");
    expect(clientSrc).not.toMatch(/from\s+['"]@gerry-engine\/runtime['"]/);

    const rumbleSpy = vi.fn().mockResolvedValue(true);
    const triggersSpy = vi.fn().mockResolvedValue(true);
    const setAutoLockSpy = vi.fn();
    const setGtaoSpy = vi.fn();
    const setLightsSpy = vi.fn();
    const setDecalsSpy = vi.fn();
    const fakeTouchControls = { setVisible: vi.fn() };
    const fakeBootstrapHandle = {
      hostMode: 'worker-sab' as const,
      backend: 'webgpu' as const,
      inputTransport: {},
      uiOverlay: {},
      touchControls: fakeTouchControls,
      keybinds: { registerAction: vi.fn(() => 22) },
      nav: {},
      ai: {},
      probe: {},
      gamepadPoller: { triggerDualRumble: rumbleSpy },
      webHidDualSense: { setAdaptiveTriggers: triggersSpy },
      game: { readUiState: () => new Float32Array(64) },
      requestMetrics: vi.fn(),
      requestNavSnapshot: vi.fn(),
      requestAiSnapshot: vi.fn(),
      readWorldStateHash: vi.fn().mockResolvedValue('0x123456789abcdef0'),
      resumeAudio: vi.fn(),
      toggleHud: vi.fn(),
      setNavDebug: vi.fn(),
      setDebugDraw: vi.fn(),
      setPaused: vi.fn(),
      setAutoLockOnCanvasClick: setAutoLockSpy,
      setGtaoEnabled: setGtaoSpy,
      setDynamicLights: setLightsSpy,
      setProjectedDecals: setDecalsSpy,
      dispose: vi.fn(),
    };

    const bootstrapSpy = vi
      .spyOn(bootstrapMod, 'bootstrapEngine')
      .mockResolvedValue(fakeBootstrapHandle as never);

    const origWin = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { location: { search: '' } };
    try {
      const fakeCanvas = { ownerDocument: {} } as unknown as HTMLCanvasElement;
      const fakeUiMount = {} as unknown as HTMLElement;
      const manifest = {
        actions: { interact: { keys: ['KeyE'] } },
        shapes: { box: shapes.box(0.5, 0.5, 0.5) },
      };
      const game = await createGame({
        canvas: fakeCanvas,
        uiMount: fakeUiMount,
        manifest,
        game: defineGame(manifest, () => {}),
        worker: () => ({} as Worker),
      });

      expect(bootstrapSpy).toHaveBeenCalledTimes(1);
      expect(game.touchControls).toBe(fakeTouchControls as never);
      game.setAutoLockOnCanvasClick(false);
      expect(setAutoLockSpy).toHaveBeenCalledWith(false);
      game.setGtaoEnabled(false);
      expect(setGtaoSpy).toHaveBeenCalledWith(false);
      expect(await game.readWorldStateHash()).toBe('0x123456789abcdef0');

      // Maps (strong, weak, durationMs) -> GamepadPoller(weak, strong, durationMs)
      await game.triggerDualRumble(0.8, 0.25, 320);
      expect(rumbleSpy).toHaveBeenCalledWith(0.25, 0.8, 320);

      await game.setDualSenseTriggers({
        right: { mode: 'weapon-section', startPosition: 2, endPosition: 5, force: 6 },
      });
      expect(triggersSpy).toHaveBeenCalledWith(
        { mode: 'off' },
        { mode: 'weapon-section', startPosition: 2, endPosition: 5, force: 6 },
      );

      await game.setDualSenseTriggers({ mode: 'continuous', startPosition: 1, force: 7 });
      expect(triggersSpy).toHaveBeenLastCalledWith(
        { mode: 'continuous', startPosition: 1, force: 7 },
        { mode: 'continuous', startPosition: 1, force: 7 },
      );

      game.setDynamicLights([]);
      game.setProjectedDecals([]);
      expect(setLightsSpy).toHaveBeenCalledWith([]);
      expect(setDecalsSpy).toHaveBeenCalledWith([]);
    } finally {
      (globalThis as { window?: unknown }).window = origWin;
      vi.restoreAllMocks();
    }
  });

  it('keeps dynamic await import(@gerry-engine/gameplay) + __vite__mapDeps free of Three.js', async () => {
    const rootDir = resolve(import.meta.dirname, '../../..');
    const dir = mkdtempSync(join(tmpdir(), 'gerry-gp-dyn-bundle-'));
    tempDirs.push(dir);
    const outDir = join(dir, 'dist');
    writeFileSync(
      join(dir, 'index.html'),
      '<!doctype html><html><body><script type="module" src="./main.ts"></script></body></html>',
      'utf8',
    );
    writeFileSync(
      join(dir, 'main.ts'),
      `
        const { createGame, defineGame, shapes } = await import('@gerry-engine/gameplay');
        export async function boot(canvas: HTMLCanvasElement, worker: () => Worker) {
          const manifest = { shapes: { c: shapes.box(0.5, 0.5, 0.5) } };
          return createGame({ canvas, manifest, game: defineGame(manifest, () => {}), worker });
        }
      `,
      'utf8',
    );

    await viteBuild({
      root: dir,
      configFile: false,
      logLevel: 'silent',
      resolve: {
        alias: {
          '@gerry-engine/abi': resolve(rootDir, 'packages/abi/src/index.ts'),
          '@gerry-engine/platform-input': resolve(rootDir, 'packages/platform-input/src/index.ts'),
          '@gerry-engine/ui-layer/loading-curtain': resolve(rootDir, 'packages/ui-layer/src/loading-curtain.ts'),
          '@gerry-engine/ui-layer/error-banner': resolve(rootDir, 'packages/ui-layer/src/error-banner.ts'),
          '@gerry-engine/ui-layer': resolve(rootDir, 'packages/ui-layer/src/index.ts'),
          '@gerry-engine/renderer-webgpu/look': resolve(rootDir, 'packages/renderer-webgpu/src/look.ts'),
          '@gerry-engine/renderer-webgpu': resolve(rootDir, 'packages/renderer-webgpu/src/index.ts'),
          '@gerry-engine/audio-host/host': resolve(rootDir, 'packages/audio-host/src/host.ts'),
          '@gerry-engine/audio-host/worklet-entry': resolve(rootDir, 'packages/audio-host/src/worklet-entry.ts'),
          '@gerry-engine/audio-host': resolve(rootDir, 'packages/audio-host/src/index.ts'),
          '@gerry-engine/runtime/flags': resolve(rootDir, 'packages/runtime/src/flags.ts'),
          '@gerry-engine/runtime/bootstrap': resolve(rootDir, 'packages/runtime/src/bootstrap.ts'),
          '@gerry-engine/runtime/inspector': resolve(rootDir, 'packages/runtime/src/inspector.ts'),
          '@gerry-engine/runtime/look': resolve(rootDir, 'packages/runtime/src/look.ts'),
          '@gerry-engine/runtime/bugreport': resolve(rootDir, 'packages/runtime/src/bugreport.ts'),
          '@gerry-engine/runtime/errors': resolve(rootDir, 'packages/runtime/src/errors.ts'),
          '@gerry-engine/runtime': resolve(rootDir, 'packages/runtime/src/index.ts'),
          '@gerry-engine/gameplay/headless': resolve(rootDir, 'packages/gameplay/src/headless.ts'),
          '@gerry-engine/gameplay/worker': resolve(rootDir, 'packages/gameplay/src/worker.ts'),
          '@gerry-engine/gameplay/scene': resolve(rootDir, 'packages/gameplay/src/scene.ts'),
          '@gerry-engine/gameplay/unstable': resolve(rootDir, 'packages/gameplay/src/unstable.ts'),
          '@gerry-engine/gameplay': resolve(rootDir, 'packages/gameplay/src/index.ts'),
        },
      },
      plugins: [createBasisEsmShimPlugin()],
      build: {
        outDir,
        minify: true,
      },
    });

    const checks = inspectDistBundle(outDir);
    const noThree = checks.find((c) => c.name === 'bundle-no-three');
    expect(noThree?.status).toBe('pass');
  });

  it('exposes builtin.{dialogue, music, ambience} + setBusLpf + resolves builtin:dialogue/music/ambience in GameplayScene', async () => {
    const packets: Uint32Array[] = [];
    const transport: AudioCommandTransport = {
      sharedRingBuffer: null,
      enqueuePacketWords(words: Uint32Array) {
        packets.push(words.slice());
        return true;
      },
      flush: vi.fn(),
    } as unknown as AudioCommandTransport;

    const views = new WasmMemoryViews();
    views.refresh(new WebAssembly.Memory({ initial: 2 }));
    const encoder = new GameCommandRingEncoder();
    const audio = new GameplayAudio(encoder, transport, 48_000);

    expect(audio.builtin.dialogue).toBe(BuiltinProceduralAssetId.SynthDialogue as never);
    expect(audio.builtin.music).toBe(BuiltinProceduralAssetId.CombatMusicStem as never);
    expect(audio.builtin.ambience).toBe(BuiltinProceduralAssetId.DecorrelatedWindAmbience as never);

    audio.setBusLpf('combat', 1200, 50);
    expect(packets).toHaveLength(1);
    const dv = new DataView(packets[0]!.buffer);
    expect(dv.getUint8(AUDIO_PACKET_BYTE_OFFSETS.opcode)).toBe(AudioOpcode.SetParam);
    expect(dv.getUint16(AUDIO_PACKET_BYTE_OFFSETS.paramId, true)).toBe(
      AUDIO_PARAM_BUS_LPF_HZ_BASE + AudioBusId.Combat,
    );
    expect(dv.getFloat32(AUDIO_PACKET_BYTE_OFFSETS.paramValueF32, true)).toBeCloseTo(1200, 2);

    // Clamps extreme cutoffs cleanly
    audio.setBusLpf('ambience', 99_999);
    const dvMax = new DataView(packets[1]!.buffer);
    expect(dvMax.getUint16(AUDIO_PACKET_BYTE_OFFSETS.paramId, true)).toBe(
      AUDIO_PARAM_BUS_LPF_HZ_BASE + AudioBusId.Ambience,
    );
    expect(dvMax.getFloat32(AUDIO_PACKET_BYTE_OFFSETS.paramValueF32, true)).toBeCloseTo(24_000, 2);

    // Scene resolves builtin:dialogue / builtin:music / builtin:ambience emitters
    const play3dSpy = vi.spyOn(audio, 'play3d').mockReturnValue(1 as never);
    const world = new GameplayWorld(encoder, views);
    const camera = new GameplayCamera(encoder, views);
    const ai = new GameplayAi(encoder, views);
    const scene = new GameplayScene({
      encoder,
      world,
      audio,
      camera,
      ai,
      shapeIds: { box: 0 as never },
      soundIds: {},
      disposables: [],
    });

    await scene.load({
      schema: 'gerry.scene/1',
      audio: {
        emitters: {
          d: { sound: 'builtin:dialogue', bus: 'dialogue', position: [1, 2, 3] },
          m: { sound: 'builtin:music', bus: 'music', position: [4, 5, 6] },
          a: { sound: 'builtin:ambience', bus: 'ambience', position: [7, 8, 9] },
        },
      },
    });
    expect(play3dSpy).toHaveBeenCalledWith(audio.builtin.dialogue, 1, 2, 3, expect.anything());
    expect(play3dSpy).toHaveBeenCalledWith(audio.builtin.music, 4, 5, 6, expect.anything());
    expect(play3dSpy).toHaveBeenCalledWith(audio.builtin.ambience, 7, 8, 9, expect.anything());
  });

  it('forwards g.scene.setLights/setDecals (buffered before bind & live) and parallelizes staticChunks + scene asset loading', async () => {
    const views = new WasmMemoryViews();
    views.refresh(new WebAssembly.Memory({ initial: 2 }));
    const encoder = new GameCommandRingEncoder();
    const world = new GameplayWorld(encoder, views);
    const camera = new GameplayCamera(encoder, views);
    const audio = new GameplayAudio(encoder, null);
    const ai = new GameplayAi(encoder, views);
    const scene = new GameplayScene({
      encoder,
      world,
      audio,
      camera,
      ai,
      shapeIds: { box: 0 as never },
      soundIds: {},
      disposables: [],
    });

    const setLightsSpy = vi.fn();
    const setDecalsSpy = vi.fn();
    const activeLoads = { current: 0, peak: 0 };

    // Queue before bindContext
    scene.setLights([
      { type: 'point', position: [2, 3, 4], color: '#ff8800', intensity: 5, radius: 12 },
    ]);
    scene.setDecals([
      { position: [0, 0, 0], halfExtents: [1, 0.5, 1], tint: '#33aa66' },
    ]);

    const mockRenderer = {
      setDynamicLights: setLightsSpy,
      setProjectedDecals: setDecalsSpy,
      streamer: {
        loadGltf: vi.fn(async () => {
          activeLoads.current += 1;
          activeLoads.peak = Math.max(activeLoads.peak, activeLoads.current);
          await new Promise((r) => setTimeout(r, 15));
          activeLoads.current -= 1;
          return { scene: { traverse() {} }, animations: [] };
        }),
      },
      loadStaticWorldChunk: vi.fn(async () => {
        activeLoads.current += 1;
        activeLoads.peak = Math.max(activeLoads.peak, activeLoads.current);
        await new Promise((r) => setTimeout(r, 15));
        activeLoads.current -= 1;
        return { materials: [], dispose: () => {} };
      }),
    };

    scene.bindContext({ renderer: mockRenderer } as never);
    // Flushed immediately upon bindContext
    expect(setLightsSpy).toHaveBeenCalledTimes(1);
    expect(setLightsSpy.mock.calls[0]![0][0].color).toBe(0xff8800);
    expect(setDecalsSpy).toHaveBeenCalledTimes(1);
    expect(setDecalsSpy.mock.calls[0]![0][0].tint).toBe(0x33aa66);

    // Live call
    scene.setLights([
      { type: 'spot', position: [0, 5, 0], color: 0x00ffff, intensity: 8, radius: 20 },
    ]);
    expect(setLightsSpy).toHaveBeenCalledTimes(2);

    // Parallel staticChunks loading
    await scene.load({
      schema: 'gerry.scene/1',
      staticChunks: [
        { id: 'c1', url: 'https://cdn.test/c1.glb', lodUrls: ['https://cdn.test/c1.lod1.glb'] },
        { id: 'c2', url: 'https://cdn.test/c2.glb', lodUrls: ['https://cdn.test/c2.lod1.glb'] },
      ],
    });
    expect(activeLoads.peak).toBeGreaterThanOrEqual(2);
  });
});
