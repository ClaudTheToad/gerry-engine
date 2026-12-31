// @vitest-environment jsdom
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  GERRY_ABI_VERSION,
  RENDER_ANIM_HEADER_BYTE_OFFSETS,
  RENDER_ANIM_MAGIC,
  RENDER_ANIM_RECORD_BYTE_OFFSETS,
  RENDER_ANIM_RECORD_BYTES,
} from '@gerry-engine/abi';
import { SabSpscAudioTransport } from '@gerry-engine/audio-host';
import { LocalBufferInputTransport } from '@gerry-engine/platform-input';
import {
  EngineRenderer,
  type BranchlessAtmosphereFogHandle,
} from '@gerry-engine/renderer-webgpu';
import {
  LOOK_DEV_PRESETS,
  type LookDevConfig,
  type LookDevPatch,
} from '@gerry-engine/renderer-webgpu/look';
import {
  EngineRuntimeCore,
  type EngineGameHostContext,
  type SimWasmExports,
  type WorkerIncomingMessage,
  type WorkerOutgoingMessage,
} from '@gerry-engine/runtime';
import * as bootstrapMod from '@gerry-engine/runtime/bootstrap';
import { GSCNB_ROLE, buildSceneBundle } from '../../../tools/asset-cooker/bundle/scene-bundle.mjs';
import { validateSceneDocument } from '../../cli/src/index.mjs';
import { buildGcolBlobFromStaticBoxes } from '../src/commands';
import {
  applySceneEnvironment,
  registerManifestAssets,
  registerSceneVatArchetype,
  resolveAssetUrl,
} from '../src/assets';
import { createHeadlessGame } from '../src/headless';
import { createGameplayHost } from '../src/host';
import {
  LOOK_PRESET_NAMES,
  createGame,
  defineGame,
  shapes,
  type GerrySceneV1,
} from '../src/index';
import { sceneEnvToLookPatch } from '../src/scene';
import { SceneBundleAssetResolver, unpackGameplaySceneBundle } from '../src/scene-bundle';
import { hostGameWorker } from '../src/worker';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function loadRealSimWasm(): Promise<SimWasmExports> {
  const bytes = readFileSync(
    resolve(REPO_ROOT, 'packages/abi/wasm/gerry_sim_simd128.wasm'),
  );
  const res = await WebAssembly.instantiate(bytes, {});
  return res.instance.exports as unknown as SimWasmExports;
}

function buildUncompressedRgba16fKtx2(width: number, height: number): Uint8Array {
  const headerAndLevelBytes = 104;
  const dfdBytes = 44;
  const dataOffset = headerAndLevelBytes + dfdBytes;
  const pixelBytes = width * height * 8;
  const out = new Uint8Array(dataOffset + pixelBytes);
  out.set([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  const dv = new DataView(out.buffer);
  dv.setUint32(12, 97, true); // VK_FORMAT_R16G16B16A16_SFLOAT
  dv.setUint32(16, 2, true);
  dv.setUint32(20, width, true);
  dv.setUint32(24, height, true);
  dv.setUint32(36, 1, true);
  dv.setUint32(40, 1, true);
  dv.setUint32(44, 0, true);
  dv.setUint32(48, headerAndLevelBytes, true);
  dv.setUint32(52, dfdBytes, true);
  dv.setBigUint64(80, BigInt(dataOffset), true);
  dv.setBigUint64(88, BigInt(pixelBytes), true);
  dv.setBigUint64(96, BigInt(pixelBytes), true);
  dv.setUint32(headerAndLevelBytes + 0, dfdBytes, true);
  dv.setUint16(headerAndLevelBytes + 8, 2, true);
  dv.setUint16(headerAndLevelBytes + 10, 40, true);
  dv.setUint8(headerAndLevelBytes + 12, 1);
  dv.setUint8(headerAndLevelBytes + 13, 1);
  dv.setUint8(headerAndLevelBytes + 14, 1);
  dv.setUint8(headerAndLevelBytes + 20, 8);
  return out;
}

function makeFakeGlbResult(name = 'MeshNode') {
  const mkAttr = (itemSize: number, arr: Float32Array) => ({
    itemSize,
    count: arr.length / itemSize,
    array: arr,
    getX: (i: number) => arr[i * itemSize] ?? 0,
    getY: (i: number) => arr[i * itemSize + 1] ?? 0,
    getZ: (i: number) => arr[i * itemSize + 2] ?? 0,
    getW: (i: number) => arr[i * itemSize + 3] ?? 0,
  });
  const pos = mkAttr(3, new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]));
  const nrm = mkAttr(3, new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]));
  const uv = mkAttr(2, new Float32Array([0, 0, 1, 0, 0, 1]));
  const idx = { count: 3, array: new Uint16Array([0, 1, 2]), getX: (i: number) => i };
  const geo: Record<string, unknown> = {
    userData: {},
    attributes: { position: pos, normal: nrm, uv },
    index: idx,
    getAttribute: (k: string) =>
      k === 'position' ? pos : k === 'normal' ? nrm : k === 'uv' ? uv : undefined,
    clone: () => ({
      ...geo,
      translate: vi.fn(),
      scale: vi.fn(),
      computeBoundingBox: vi.fn(),
      computeBoundingSphere: vi.fn(),
      dispose: vi.fn(),
    }),
    dispose: vi.fn(),
  };
  const meshObj: Record<string, unknown> = {
    isMesh: true,
    name,
    geometry: geo,
    material: {
      name: `${name}Mat`,
      roughness: 0.4,
      metalness: 0.2,
      color: { getHex: () => 0xabcdef },
    },
    matrixWorld: { clone: () => ({ invert: () => ({ multiply: () => ({}) }) }) },
    updateMatrixWorld: vi.fn(),
    traverse: (fn: (o: unknown) => void) => fn(meshObj),
  };
  return {
    scene: {
      updateMatrixWorld: vi.fn(),
      matrixWorld: { clone: () => ({ invert: () => ({ multiply: () => ({}) }) }) },
      getObjectByName: (n: string) => (n === name ? meshObj : null),
      traverse: (fn: (o: unknown) => void) => fn(meshObj),
    },
    animations: [],
  };
}

async function initMockEngineRenderer() {
  const canvas = {
    width: 640,
    height: 360,
    clientWidth: 640,
    clientHeight: 360,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getContext: vi.fn(() => null),
  } as unknown as HTMLCanvasElement;
  const eng = new EngineRenderer({
    canvas,
    width: 640,
    height: 360,
    quality: 'high-60hz',
    enablePostProcessing: true,
    enableHud: false,
    buildDefaultStaticArena: false,
  });
  (eng.renderer as unknown as { backend: Record<string, unknown> }).backend = {
    isWebGPUBackend: true,
    isWebGLBackend: false,
  };
  vi.spyOn(eng.renderer, 'init').mockResolvedValue(eng.renderer);
  vi.spyOn(eng.renderer, 'setPixelRatio').mockImplementation(() => {});
  vi.spyOn(eng.renderer, 'setSize').mockImplementation(() => {});
  vi.spyOn(eng.renderer, 'compileAsync').mockResolvedValue(undefined);
  vi.spyOn(eng.renderer, 'render').mockImplementation(() => {});
  await eng.init();
  return eng;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('@gerry-engine/gameplay v0.6.0 Look-Dev, Material Presets, Schemas & Worker', () => {
  it('exports canonical LOOK_PRESET_NAMES cleanly without pulling Three.js onto Mode A main thread', () => {
    expect(LOOK_PRESET_NAMES).toEqual([
      'foundry-breach',
      'golden-hour',
      'alpine-daylight',
      'overcast-noir',
      'neon-cyber',
      'studio-clean',
    ]);
    const indexSrc = readFileSync(resolve(import.meta.dirname, '../src/index.ts'), 'utf8');
    expect(indexSrc).not.toMatch(/from\s+['"]@gerry-engine\/renderer-webgpu['"]/);
    expect(indexSrc).not.toMatch(/from\s+['"]three['"]/);
  });

  it('supports g.scene.setLook, applyLookPreset, getLook and scene.environment Look-Dev in headless mode (DOM-free)', async () => {
    const snapshots: {
      setup?: LookDevConfig;
      start?: LookDevConfig;
      bufferedStart?: LookDevConfig;
    } = {};

    const bufferedGame = defineGame(
      {
        shapes: { box: shapes.box(0.5, 0.5, 0.5) },
        world: { dim: 3, builtinPlayer: false },
      },
      (g) => {
        // Buffered applyLookPreset inside setup() survives into start() when no sceneData overrides it
        g.scene.applyLookPreset('golden-hour');
        snapshots.setup = g.scene.getLook();

        g.behavior('init', {
          start() {
            snapshots.bufferedStart = g.scene.getLook();
          },
        });
      },
    );
    const bufferedSession = await createHeadlessGame({
      game: bufferedGame,
      rootDir: REPO_ROOT,
    });
    await bufferedSession.dispose();

    expect(snapshots.setup?.preset).toBe('golden-hour');
    expect(snapshots.setup?.sky.enabled).toBe(true);
    expect(snapshots.bufferedStart?.preset).toBe('golden-hour');
    expect(snapshots.bufferedStart?.sky.enabled).toBe(true);

    const game = defineGame(
      {
        shapes: { box: shapes.box(0.5, 0.5, 0.5) },
        world: { dim: 3, builtinPlayer: false },
      },
      (g) => {
        g.behavior('init', {
          start() {
            g.scene.setLook({
              fog: { mode: 'linear', near: 18, far: 140 },
              post: { exposure: 1.32 },
            });
            snapshots.start = g.scene.getLook();
          },
        });
      },
    );

    const session = await createHeadlessGame({
      game,
      rootDir: REPO_ROOT,
      sceneData: {
        schema: 'gerry.scene/1',
        dim: 3,
        environment: {
          preset: 'neon-cyber',
          fog: { density: 0.025 },
        },
      },
    });
    try {
      // sceneData.environment runs in onInit before start()'s g.scene.setLook patch
      expect(snapshots.start?.preset).toBe('neon-cyber');
      expect(snapshots.start?.fog.mode).toBe('linear');
      expect(snapshots.start?.fog.near).toBe(18);
      expect(snapshots.start?.post.exposure).toBeCloseTo(1.32, 5);

      // Session-level Look-Dev helpers match g.scene
      expect(session.getLook().post.exposure).toBeCloseTo(1.32, 5);
      const next = session.applyLookPreset('overcast-noir');
      expect(next.preset).toBe('overcast-noir');
      expect(session.game.scene.getLook().post.grade.saturation).toBeCloseTo(
        LOOK_DEV_PRESETS['overcast-noir'].post.grade.saturation,
        5,
      );
      session.setLook({ post: { bloom: { strength: 0.55 } } });
      expect(session.getLook().post.bloom.strength).toBeCloseTo(0.55, 5);

      // Loading a v0.6 .gscene.json in headless mode updates g.scene.getLook()
      await session.game.scene.load({
        schema: 'gerry.scene/1',
        dim: 3,
        environment: {
          preset: 'alpine-daylight',
          fog: { density: 0.011 },
        },
      });
      expect(session.game.scene.getLook().preset).toBe('alpine-daylight');
      expect(session.game.scene.getLook().fog.density).toBeCloseTo(0.011, 5);
    } finally {
      await session.dispose();
    }
  });

  it('exposes setLook, applyLookPreset, getLook on EngineGameHost and GameHandle (createGame)', async () => {
    const sim = await loadRealSimWasm();
    const eng = await initMockEngineRenderer();
    const applySpy = vi.spyOn(eng, 'applyLookDev');

    const game = defineGame(
      {
        shapes: { box: shapes.box(0.5, 0.5, 0.5) },
        world: { dim: 3, builtinPlayer: false },
      },
      (g) => {
        g.behavior('look', {
          start() {
            g.scene.applyLookPreset('studio-clean');
          },
        });
      },
    );

    const host = createGameplayHost(game);
    const ctx: EngineGameHostContext = {
      sim,
      renderer: eng,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
    };

    await host.onBeforeInit?.(ctx);
    sim.sim_init_configured?.();
    await host.onInit?.(ctx);

    expect(applySpy).toHaveBeenCalledWith({ preset: 'studio-clean' });
    expect(host.getLook().preset).toBe('studio-clean');

    const patched = host.setLook({ post: { exposure: 1.24 } });
    expect(patched.post.exposure).toBeCloseTo(1.24, 5);
    expect(eng.getLookDev().post.exposure).toBeCloseTo(1.24, 5);

    const presetCfg = host.applyLookPreset('foundry-breach');
    expect(presetCfg.preset).toBe('foundry-breach');

    host.dispose?.();
    await eng.dispose();

    // GameHandle forwarding through createGame -> bootstrapEngine
    const lookCfg = LOOK_DEV_PRESETS['golden-hour'];
    const setLookSpy = vi.fn(() => lookCfg);
    const applyPresetSpy = vi.fn(() => lookCfg);
    const getLookSpy = vi.fn(() => lookCfg);
    vi.spyOn(bootstrapMod, 'bootstrapEngine').mockResolvedValue({
      hostMode: 'worker-sab',
      backend: 'webgpu',
      inputTransport: {},
      uiOverlay: {},
      touchControls: {},
      keybinds: { registerAction: vi.fn() },
      nav: {},
      ai: {},
      probe: {},
      game: { readUiState: () => new Float32Array(64) },
      requestMetrics: vi.fn(),
      requestNavSnapshot: vi.fn(),
      requestAiSnapshot: vi.fn(),
      readWorldStateHash: vi.fn(),
      resumeAudio: vi.fn(),
      toggleHud: vi.fn(),
      setNavDebug: vi.fn(),
      setDebugDraw: vi.fn(),
      setPaused: vi.fn(),
      setAutoLockOnCanvasClick: vi.fn(),
      setGtaoEnabled: vi.fn(),
      setLook: setLookSpy,
      applyLookPreset: applyPresetSpy,
      getLook: getLookSpy,
      setDynamicLights: vi.fn(),
      setProjectedDecals: vi.fn(),
      gamepadPoller: { triggerDualRumble: vi.fn() },
      webHidDualSense: { setAdaptiveTriggers: vi.fn() },
      dispose: vi.fn(),
    } as never);

    const handle = await createGame({
      canvas: { ownerDocument: {} } as unknown as HTMLCanvasElement,
      uiMount: {} as unknown as HTMLElement,
      manifest: game.manifest,
      game,
      worker: () => ({} as Worker),
    });

    expect(handle.setLook({ post: { exposure: 1.4 } })).toBe(lookCfg);
    expect(setLookSpy).toHaveBeenCalledWith({ post: { exposure: 1.4 } });
    expect(handle.applyLookPreset('golden-hour')).toBe(lookCfg);
    expect(applyPresetSpy).toHaveBeenCalledWith('golden-hour');
    expect(handle.getLook()).toBe(lookCfg);
    expect(getLookSpy).toHaveBeenCalledTimes(1);
  });

  it('applies v0.6 Look-Dev environments (IBL first, preset + legacy fog.type) and legacy v0.5 fog without { isFogExp2: true }', async () => {
    const eng = await initMockEngineRenderer();
    const callOrder: string[] = [];
    const customIblMarker = { isCustomIbl: true };
    const priv = eng as unknown as {
      iblRenderTarget: { texture: unknown; dispose: () => void } | null;
      atmosphereFog: BranchlessAtmosphereFogHandle;
    };
    const setEnvSpy = vi.spyOn(eng, 'setEnvironmentTexture').mockImplementation((_tex, opts) => {
      callOrder.push('setEnvironmentTexture');
      priv.iblRenderTarget = { texture: customIblMarker, dispose: vi.fn() };
      eng.scene.environment = customIblMarker as never;
      eng.scene.environmentIntensity = opts?.envIntensity ?? 0.65;
    });
    const origApplyLook = eng.applyLookDev.bind(eng);
    const applyLookSpy = vi.spyOn(eng, 'applyLookDev').mockImplementation((patch: LookDevPatch) => {
      callOrder.push('applyLookDev');
      return origApplyLook(patch);
    });
    const setFogSpy = vi.spyOn(eng, 'setFog');

    const iblBytes = new Uint8Array([0x28, 0xb5, 0x2f, 0xfd, 1, 2, 3, 4]);
    const fakeIblTex = {
      mapping: 0,
      minFilter: 0,
      magFilter: 0,
      colorSpace: '',
      needsUpdate: false,
      dispose: vi.fn(),
    };
    const rendererWebgpuMod = await import('@gerry-engine/renderer-webgpu');
    vi.spyOn(rendererWebgpuMod, 'loadVatKtx2DataTexture').mockResolvedValue(fakeIblTex as never);

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        arrayBuffer: async () =>
          iblBytes.buffer.slice(iblBytes.byteOffset, iblBytes.byteOffset + iblBytes.byteLength),
      })),
    );

    const ctx = {
      sim: {} as SimWasmExports,
      renderer: eng,
      inputTransport: {} as never,
      audioTransport: {} as never,
      hostMode: 'main-fallback' as const,
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
    } satisfies EngineGameHostContext;

    // 1. v0.6 Look-Dev with preset + iblUrl + legacy fog.type + ambient
    await applySceneEnvironment(ctx, {
      iblUrl: 'https://assets.test/foundry.f16z',
      envIntensity: 0.92,
      preset: 'foundry-breach',
      fog: { type: 'linear', color: '#223344', near: 14, far: 96 },
      ambient: { hemisphereIntensity: 0.62, sunIntensity: 3.1 },
    });

    expect(callOrder).toEqual(['setEnvironmentTexture', 'applyLookDev']);
    expect(setEnvSpy).toHaveBeenCalledTimes(1);
    expect(applyLookSpy).toHaveBeenCalledTimes(1);
    expect(setFogSpy).not.toHaveBeenCalled();
    expect(eng.scene.environment).toBe(customIblMarker);
    expect(eng.scene.environmentIntensity).toBeCloseTo(0.92, 5);
    expect(eng.getLookDev().preset).toBe('foundry-breach');
    expect(eng.getLookDev().fog.mode).toBe('linear');
    expect(eng.getLookDev().fog.near).toBe(14);
    expect(eng.getLookDev().fog.far).toBe(96);
    expect(eng.getLookDev().hemisphere.intensity).toBeCloseTo(0.62, 5);
    expect(eng.getLookDev().sun.intensity).toBeCloseTo(3.1, 5);
    expect(priv.atmosphereFog.getModeName()).toBe('linear');

    // 2. Legacy v0.5 environment only (NO v0.6 Look-Dev fields):
    //    must NOT instantiate { isFogExp2: true } or { isFog: true } objects and must NOT clobber v0.5 defaults via applyLookDev
    applyLookSpy.mockClear();
    setFogSpy.mockClear();

    const engLegacy = await initMockEngineRenderer();
    const legacyApplyLookSpy = vi.spyOn(engLegacy, 'applyLookDev');
    const legacySetFogSpy = vi.spyOn(engLegacy, 'setFog');
    const legacySetAmbientSpy = vi.spyOn(engLegacy, 'setAmbientFill');
    const legacyDisposables: Array<{ dispose?: () => void }> = [];

    await applySceneEnvironment(
      { ...ctx, renderer: engLegacy },
      {
        fog: { type: 'exp2', color: '#112233', density: 0.024 },
        ambient: { hemisphereIntensity: 0.72 },
      },
      undefined,
      null,
      legacyDisposables,
    );

    expect(legacyApplyLookSpy).not.toHaveBeenCalled();
    expect(legacySetAmbientSpy).toHaveBeenCalledWith(0.72, undefined);
    expect(engLegacy.directionalSunLight!.intensity).toBeCloseTo(2.8, 5);
    expect(engLegacy.scene.fog).toBeNull();
    expect(engLegacy.scene.fogNode).toBeTruthy();
    expect(legacyDisposables).toHaveLength(1);
    // Zero { isFog: true } / { isFogExp2: true } duck-typed objects passed to setFog
    for (const [arg] of legacySetFogSpy.mock.calls) {
      expect(arg).not.toMatchObject({ isFogExp2: true });
      expect(arg).not.toMatchObject({ isFog: true });
    }
    const assetsSrc = readFileSync(resolve(import.meta.dirname, '../src/assets.ts'), 'utf8');
    expect(assetsSrc).not.toMatch(/isFogExp2\s*:\s*true|isFog\s*:\s*true/);

    legacyDisposables[0]?.dispose?.();
    await engLegacy.dispose();
    await eng.dispose();
  });

  it('forwards materialPreset, antiTiling, and specularAa across manifest shapes, staticChunks, and vatArchetypes', async () => {
    const sim = await loadRealSimWasm();
    const gcolBytes = buildGcolBlobFromStaticBoxes([
      { x: 0, y: -0.5, z: 0, hx: 15, hy: 0.5, hz: 15 },
    ]);
    const registerCohortMatSpy = vi.fn();
    const registerVatCohortSpy = vi.fn();
    const loadStaticWorldChunkSpy = vi.fn(async (_url: string, opts?: Record<string, unknown>) => ({
      chunkId: String(opts?.chunkId ?? 'c0'),
      group: {},
      batches: [],
      materials: [{ name: 'FloorMat', roughness: 0.8, userData: {} }],
      drawCallCount: 1,
      maxTextureTapsPerFragment: 1,
      instanceCount: 1,
      dispose: vi.fn(),
    }));

    const fakeRenderer = {
      backend: 'webgpu' as const,
      scene: { add: vi.fn(), fog: null, environment: null },
      camera: { fov: 60, near: 0.1, far: 1000 },
      directionalSunLight: null,
      streamer: {
        vramUsedBytes: 0,
        loadGltf: vi.fn(async () => makeFakeGlbResult('PropMesh')),
      },
      registerCohortGeometry: vi.fn(),
      registerCohortMeshLods: vi.fn(),
      registerCohortMaterial: registerCohortMatSpy,
      registerCohortShadowPolicy: vi.fn(),
      registerVatCohort: registerVatCohortSpy,
      loadStaticWorldChunk: loadStaticWorldChunkSpy,
      setDynamicLights: vi.fn(),
      setProjectedDecals: vi.fn(),
    };

    const game = defineGame(
      {
        shapes: {
          syncBlock: shapes.box(0.5, 0.5, 0.5, {
            materialId: 40,
            material: {
              materialPreset: 'concrete',
              antiTiling: 'hex',
              specularAa: true,
            },
          }),
        },
        world: { dim: 3, builtinPlayer: false },
      },
      () => {},
    );

    // 1. Sync fast-path via createGameplayHost (host.ts)
    const syncHost = createGameplayHost(game);
    const syncCtx: EngineGameHostContext = {
      sim,
      renderer: fakeRenderer as never,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
    };
    await syncHost.onBeforeInit?.(syncCtx);
    sim.sim_init_configured?.();
    await syncHost.onInit?.(syncCtx);

    expect(registerCohortMatSpy).toHaveBeenCalledWith(
      40,
      expect.objectContaining({
        materialPreset: 'concrete',
        antiTiling: 'hex',
        specularAa: true,
        roughness: undefined,
        metalness: undefined,
      }),
    );
    syncHost.dispose?.();

    // 2. Async manifest assets (assets.ts) + staticChunks (scene.ts) + vatArchetypes (assets.ts)
    registerCohortMatSpy.mockClear();
    await registerManifestAssets(
      syncCtx,
      [
        {
          key: 'meshProp',
          id: 41,
          spec: shapes.box(0.5, 0.5, 0.5, {
            mesh: 'https://assets.test/prop.glb#PropMesh',
            materialId: 41,
            material: {
              materialPreset: 'brushed-metal',
              antiTiling: 'none',
              specularAa: false,
            },
          }),
        },
      ],
      undefined,
      [],
    );
    expect(registerCohortMatSpy).toHaveBeenCalledWith(
      41,
      expect.objectContaining({
        materialPreset: 'brushed-metal',
        antiTiling: 'none',
        specularAa: false,
      }),
    );

    const ktxPos = buildUncompressedRgba16fKtx2(2, 3);
    const vatJson = {
      schema: 'gerry.vat/1',
      mesh: { file: 'grunt.glb', vertexCount: 3, bindBounds: [[-1, -1, -1], [1, 1, 1]] },
      textures: { position: { width: 2, height: 3, file: 'grunt.pos.ktx2' } },
      clips: [{ id: 0, name: 'idle', firstFrame: 0, frameCount: 2, loop: true, fps: 30 }],
    };
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        const u = String(url);
        if (u.endsWith('.gcol')) {
          return {
            ok: true,
            status: 200,
            arrayBuffer: async () =>
              gcolBytes.buffer.slice(gcolBytes.byteOffset, gcolBytes.byteOffset + gcolBytes.byteLength),
          } as Response;
        }
        if (u.endsWith('.vat.json')) {
          return { ok: true, status: 200, json: async () => vatJson } as Response;
        }
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () =>
            ktxPos.buffer.slice(ktxPos.byteOffset, ktxPos.byteOffset + ktxPos.byteLength),
        } as Response;
      }),
    );

    const sceneDoc: GerrySceneV1 = {
      schema: 'gerry.scene/1',
      dim: 3,
      staticChunks: [
        {
          id: 'arena-floor',
          url: 'https://assets.test/arena.glb',
          materialPreset: 'wet-asphalt',
          antiTiling: 'hex',
          specularAa: true,
          materialOverrides: {
            FloorMat: {
              materialPreset: 'painted-steel',
              antiTiling: 'none',
              specularAa: false,
            },
          },
        },
      ],
      assets: {
        vatArchetypes: [
          {
            meshId: 55,
            materialId: 55,
            meshUrl: 'https://assets.test/grunt.glb',
            vatJsonUrl: 'https://assets.test/grunt.vat.json',
            posKtx2Url: 'https://assets.test/grunt.pos.ktx2',
            materialPreset: 'matte-ceramic',
            antiTiling: 'hex',
            specularAa: true,
          },
        ],
      },
    };

    const sceneHost = createGameplayHost(
      defineGame({ shapes: { box: shapes.box(0.5, 0.5, 0.5) }, world: { dim: 3 } }, () => {}),
    );
    const sceneCtx: EngineGameHostContext = {
      ...syncCtx,
      sceneUrl: 'https://assets.test/level.gscene.json',
      sceneData: sceneDoc,
      sceneGcolBytes: gcolBytes,
    };
    await sceneHost.onBeforeInit?.(sceneCtx);
    sim.sim_init_configured?.();
    await sceneHost.onInit?.(sceneCtx);

    expect(loadStaticWorldChunkSpy).toHaveBeenCalledWith(
      'https://assets.test/arena.glb',
      expect.objectContaining({
        chunkId: 'arena-floor',
        materialPreset: 'wet-asphalt',
        antiTiling: 'hex',
        specularAa: true,
        materialOverrides: sceneDoc.staticChunks![0]!.materialOverrides,
      }),
    );
    const chunkHandle = await loadStaticWorldChunkSpy.mock.results[0]!.value;
    expect(chunkHandle.materials[0].userData).toEqual({});
    expect(registerVatCohortSpy).toHaveBeenCalledWith(
      55,
      55,
      expect.anything(),
      expect.objectContaining({
        materialPreset: 'matte-ceramic',
        antiTiling: 'hex',
        specularAa: true,
      }),
      expect.anything(),
    );
    sceneHost.dispose?.();
    void registerSceneVatArchetype;
  });

  it('validates v0.6 environment.post.grade.lutUrl, Look presets, and material preset fields in scene-validator.mjs', () => {
    const root = makeTempDir('gerry-v060-scene-val-');
    mkdirSync(join(root, 'assets/luts'), { recursive: true });
    mkdirSync(join(root, 'assets/meshes'), { recursive: true });
    writeFileSync(join(root, 'assets/luts/filmic.cube'), 'LUT_3D_SIZE 2\n', 'utf8');
    writeFileSync(join(root, 'assets/meshes/arena.glb'), Buffer.from('glTF'));

    const validScene: GerrySceneV1 = {
      schema: 'gerry.scene/1',
      dim: 3,
      environment: {
        preset: 'golden-hour',
        sky: { enabled: true, sunElevationDeg: 18, sunAzimuthDeg: 120 },
        sun: { color: '#ffbd7a', intensity: 3.1, shadowBias: -0.0001, shadowNormalBias: 0.025 },
        hemisphere: { skyColor: '#93c5fd', groundColor: '#3b2416', intensity: 0.6 },
        ibl: { envIntensity: 0.85, applyBackground: true },
        fog: {
          mode: 'height',
          color: '#3b2c2a',
          density: 0.012,
          baseHeight: 0,
          heightFalloff: 0.12,
          inscatterColor: '#ffb36b',
          inscatterPower: 8,
          maxOpacity: 0.85,
        },
        post: {
          toneMapping: 'agx',
          exposure: 1.08,
          whiteBalance: [1.02, 1, 0.96],
          bloom: { enabled: true, strength: 0.34, radius: 0.4, threshold: 0.86, smoothWidth: 0.22 },
          grade: {
            slope: [1.02, 1, 0.98],
            offset: [0, 0, 0],
            power: [1, 1, 1],
            saturation: 1.08,
            vignette: 0.18,
            vignetteSmoothness: 0.55,
            lutUrl: '/assets/luts/filmic.cube',
            lutIntensity: 0.75,
          },
          gtao: { enabled: true, radius: 0.35, thickness: 1, scale: 1 },
        },
      },
      staticChunks: [
        {
          id: 'arena',
          url: '/assets/meshes/arena.glb',
          materialPreset: 'concrete',
          antiTiling: 'hex',
          specularAa: true,
        },
      ],
      assets: {
        shapes: {
          crate: {
            kind: 'box',
            dims: [0.5, 0.5, 0.5],
            material: {
              materialPreset: 'painted-steel',
              antiTiling: 'none',
              specularAa: true,
            },
          },
        },
      },
      entities: [{ id: 'crate_0', shape: 'crate', position: [0, 1, 0] }],
    };

    const okRes = validateSceneDocument(validScene, { rootDir: root, strict: true });
    expect(okRes.ok).toBe(true);
    expect(okRes.errorCount).toBe(0);
    expect(okRes.warningCount).toBe(0);

    const missingLutRes = validateSceneDocument(
      {
        ...validScene,
        environment: {
          ...validScene.environment,
          post: {
            ...validScene.environment!.post,
            grade: { lutUrl: '/assets/luts/missing.cube' },
          },
        },
      },
      { rootDir: root, strict: true },
    );
    expect(missingLutRes.ok).toBe(false);
    expect(missingLutRes.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'GE_MISSING_FILE',
        path: '/environment/post/grade/lutUrl',
      }),
    );

    const traversalRes = validateSceneDocument(
      {
        ...validScene,
        environment: {
          ...validScene.environment,
          post: {
            grade: { lutUrl: '../../outside.cube' },
          },
        },
      },
      { rootDir: root },
    );
    expect(traversalRes.ok).toBe(false);
    expect(traversalRes.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'GE_ROOT_TRAVERSAL',
        path: '/environment/post/grade/lutUrl',
      }),
    );

    const badPresetRes = validateSceneDocument(
      {
        schema: 'gerry.scene/1',
        dim: 3,
        environment: { preset: 'unknown-preset' as never },
      },
      { rootDir: root },
    );
    expect(badPresetRes.ok).toBe(false);
    expect(badPresetRes.diagnostics).toContainEqual(
      expect.objectContaining({
        code: 'GE_SCHEMA_ENUM',
        path: '/environment/preset',
      }),
    );
  });

  it('handles READY.look, SET_LOOK, GET_LOOK, SET_GTAO_ENABLED -> LOOK_STATE, and error requestIds in hostGameWorker', async () => {
    const scopePosted: WorkerOutgoingMessage[] = [];
    const scope = globalThis as unknown as Record<string, unknown>;
    const prevOnMsg = scope.onmessage;
    const prevPost = scope.postMessage;
    scope.onmessage = null;
    scope.postMessage = (m: WorkerOutgoingMessage) => {
      scopePosted.push(m);
    };

    const setLookSpy = vi
      .spyOn(EngineRuntimeCore.prototype, 'setLook')
      .mockImplementation(async (patch) => {
        const preset =
          typeof patch === 'string'
            ? patch
            : patch.preset ?? 'foundry-breach';
        return LOOK_DEV_PRESETS[preset];
      });
    const getLookSpy = vi
      .spyOn(EngineRuntimeCore.prototype, 'getLook')
      .mockReturnValue(LOOK_DEV_PRESETS['foundry-breach']);
    const setGtaoSpy = vi
      .spyOn(EngineRuntimeCore.prototype, 'setGtaoEnabled')
      .mockResolvedValue(undefined);
    const initSpy = vi
      .spyOn(EngineRuntimeCore.prototype, 'init')
      .mockResolvedValue('webgpu');
    const startLoopSpy = vi
      .spyOn(EngineRuntimeCore.prototype, 'startLoop')
      .mockImplementation(() => {});
    const disposeSpy = vi
      .spyOn(EngineRuntimeCore.prototype, 'dispose')
      .mockResolvedValue(undefined);

    try {
      const dummyGame = defineGame({ world: { dim: 3, builtinPlayer: false } }, () => {});
      hostGameWorker(dummyGame);
      const onMsg = scope.onmessage as (ev: MessageEvent<WorkerIncomingMessage>) => void;

      // Before INIT: GET_LOOK returns default preset; SET_LOOK with requestId returns ERROR with requestId
      onMsg({ data: { type: 'GET_LOOK', requestId: 201 } } as MessageEvent<WorkerIncomingMessage>);
      onMsg({
        data: { type: 'SET_LOOK', requestId: 202, patch: { preset: 'golden-hour' } },
      } as MessageEvent<WorkerIncomingMessage>);
      await vi.waitFor(() => {
        expect(scopePosted.some((m) => m.type === 'LOOK_STATE' && m.requestId === 201)).toBe(true);
        expect(scopePosted.some((m) => m.type === 'ERROR' && m.requestId === 202)).toBe(true);
      });

      // INIT emits READY.look
      onMsg({
        data: {
          type: 'INIT',
          canvas: { width: 320, height: 240 } as unknown as OffscreenCanvas,
          width: 320,
          height: 240,
          pixelRatio: 1,
          inputSab: new SharedArrayBuffer(64),
          audioRingSab: null,
          simWasmBaseUrl: 'https://assets.test/wasm',
          forceSimd128: true,
          forceWebGL: false,
          quality: 'competitive-120hz',
          enablePostProcessing: true,
          enableHud: true,
          audioSuspended: true,
        },
      } as MessageEvent<WorkerIncomingMessage>);
      await vi.waitFor(() => {
        expect(scopePosted.some((m) => m.type === 'READY')).toBe(true);
      });
      const readyMsg = scopePosted.find((m) => m.type === 'READY');
      expect(readyMsg?.type === 'READY' ? readyMsg.look?.preset : undefined).toBe('foundry-breach');

      // SET_LOOK & GET_LOOK & SET_GTAO_ENABLED emit LOOK_STATE
      onMsg({
        data: { type: 'SET_LOOK', requestId: 203, patch: { preset: 'neon-cyber' } },
      } as MessageEvent<WorkerIncomingMessage>);
      onMsg({ data: { type: 'GET_LOOK', requestId: 204 } } as MessageEvent<WorkerIncomingMessage>);
      onMsg({ data: { type: 'SET_GTAO_ENABLED', enabled: false } } as MessageEvent<WorkerIncomingMessage>);

      await vi.waitFor(() => {
        expect(scopePosted.some((m) => m.type === 'LOOK_STATE' && m.requestId === 203)).toBe(true);
        expect(scopePosted.some((m) => m.type === 'LOOK_STATE' && m.requestId === 204)).toBe(true);
        expect(setGtaoSpy).toHaveBeenCalledWith(false);
      });
      expect(setLookSpy).toHaveBeenCalledWith({ preset: 'neon-cyber' });
      expect(getLookSpy).toHaveBeenCalled();

      onMsg({ data: { type: 'DISPOSE' } } as MessageEvent<WorkerIncomingMessage>);
      await vi.waitFor(() => {
        expect(scopePosted.some((m) => m.type === 'DISPOSED')).toBe(true);
      });
    } finally {
      setLookSpy.mockRestore();
      getLookSpy.mockRestore();
      setGtaoSpy.mockRestore();
      initSpy.mockRestore();
      startLoopSpy.mockRestore();
      disposeSpy.mockRestore();
      scope.onmessage = prevOnMsg;
      scope.postMessage = prevPost;
    }
  });

  it('DEF-07: wraps spawnVatCrowdBatch variation across 1..255 without clamping for 500 entities', async () => {
    const readVariations = async (variationStride: number): Promise<number[]> => {
      const sim = await loadRealSimWasm();
      const game = defineGame(
        {
          shapes: {
            drone: shapes.box(0.45, 0.45, 0.45, { animated: true, cohortBucket: 8 }),
          },
          world: { bodyCapacity: 64, lightCapacity: 1024, ai: false, nav: false },
        },
        (g) => {
          g.behavior('crowd-var', {
            start() {
              g.camera.set(0, 0, 25, 0, 0, 0, 1);
              g.world.spawnVatCrowdBatch({
                shape: g.shapes.drone,
                count: 500,
                originX: -4,
                originY: 0,
                originZ: -20,
                strideX: 0.3,
                strideZ: 0.3,
                columns: 25,
                variationStride,
              });
            },
          });
        },
      );
      const host = createGameplayHost(game);
      const ctx: EngineGameHostContext = {
        sim,
        renderer: null,
        headless: true,
        inputTransport: new LocalBufferInputTransport(),
        audioTransport: new SabSpscAudioTransport(),
        hostMode: 'main-fallback',
        abiVersion: GERRY_ABI_VERSION,
        features: new Map(),
      };
      await host.onBeforeInit?.(ctx);
      sim.sim_init_configured?.();
      await host.onInit?.(ctx);
      sim.sim_step_frame(0);

      const hdrPtr = sim.sim_anim_header_ptr?.() ?? 0;
      expect(hdrPtr).toBeGreaterThan(0);
      const dv = new DataView(sim.memory.buffer);
      expect(dv.getUint32(hdrPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.magic, true)).toBe(
        RENDER_ANIM_MAGIC,
      );
      const bufOffset = dv.getUint32(
        hdrPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.animBufByteOffset,
        true,
      );
      const count = dv.getUint32(
        hdrPtr + RENDER_ANIM_HEADER_BYTE_OFFSETS.animInstanceCount,
        true,
      );
      expect(count).toBe(500);

      const out: number[] = [];
      for (let i = 0; i < count; i++) {
        out.push(
          dv.getFloat32(
            bufOffset + i * RENDER_ANIM_RECORD_BYTES + RENDER_ANIM_RECORD_BYTE_OFFSETS.variation,
            true,
          ),
        );
      }
      host.dispose?.();
      return out;
    };

    const strided = await readVariations(7);
    expect(strided).toHaveLength(500);
    const unique = new Set(strided);
    expect(unique.size).toBe(255);
    for (const v of strided) {
      expect(Number.isInteger(v)).toBe(true);
      expect(v).toBeGreaterThanOrEqual(1);
      expect(v).toBeLessThanOrEqual(255);
    }
    expect(strided[36]).toBe(((36 * 7) % 255) + 1);
    expect(strided[37]).toBe(((37 * 7) % 255) + 1);
    expect(strided.filter((v) => v === 255).length).toBeLessThan(5);

    const zeroStride = await readVariations(0);
    expect(zeroStride.every((v) => v === 0)).toBe(true);
  });

  it('DEF-09: pre-registers .gscnb and local .cube LUT bytes via registerLutCubeBytes before applying Look-Dev', async () => {
    const cubeText = [
      'TITLE "BundleGrade"',
      'LUT_3D_SIZE 2',
      '0 0 0',
      '1 0 0',
      '0 1 0',
      '1 1 0',
      '0 0 1',
      '1 0 1',
      '0 1 1',
      '1 1 1',
      '',
    ].join('\n');
    const cubeBytes = new TextEncoder().encode(cubeText);
    const bundleBytes = buildSceneBundle({
      manifest: {
        schema: 'gerry.scene/1',
        dim: 3,
        environment: {
          preset: 'golden-hour',
          post: {
            grade: {
              lutUrl: 'assets/luts/filmic.cube',
              lutIntensity: 0.82,
            },
          },
        },
      },
      entries: [
        {
          path: 'assets/luts/filmic.cube',
          data: cubeBytes,
          role: GSCNB_ROLE.ENVIRONMENT,
        },
      ],
    });

    const unpacked = unpackGameplaySceneBundle(bundleBytes);
    const sceneUrl = 'https://assets.test/levels/foundry.gscnb';
    const resolver = new SceneBundleAssetResolver(unpacked.entries, sceneUrl);

    const fetchSpy = vi.fn(async () => {
      throw new Error('Unexpected HTTP fetch for bundled .cube LUT');
    });
    vi.stubGlobal('fetch', fetchSpy);

    const callOrder: string[] = [];
    const registerLutCubeBytes = vi.fn((_url: string, _bytes: Uint8Array) => {
      callOrder.push('registerLutCubeBytes');
    });
    const applyLookDevAsync = vi.fn(async (patch: LookDevPatch) => {
      callOrder.push('applyLookDevAsync');
      return patch;
    });
    const applyLookDev = vi.fn();

    const ctx: EngineGameHostContext = {
      sim: {} as SimWasmExports,
      renderer: {
        registerLutCubeBytes,
        applyLookDevAsync,
        applyLookDev,
      } as never,
      inputTransport: {} as never,
      audioTransport: {} as never,
      hostMode: 'main-fallback',
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
    };

    await applySceneEnvironment(ctx, unpacked.manifest.environment!, sceneUrl, resolver);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(callOrder).toEqual([
      'registerLutCubeBytes',
      'registerLutCubeBytes',
      'applyLookDevAsync',
    ]);
    expect(registerLutCubeBytes).toHaveBeenCalledTimes(2);
    expect(registerLutCubeBytes.mock.calls[0]?.[0]).toBe('assets/luts/filmic.cube');
    expect(Array.from(registerLutCubeBytes.mock.calls[0]![1])).toEqual(Array.from(cubeBytes));
    expect(registerLutCubeBytes.mock.calls[1]?.[0]).toBe(
      'https://assets.test/levels/assets/luts/filmic.cube',
    );
    expect(Array.from(registerLutCubeBytes.mock.calls[1]![1])).toEqual(Array.from(cubeBytes));
    expect(applyLookDevAsync).toHaveBeenCalledWith(
      expect.objectContaining({
        preset: 'golden-hour',
        post: expect.objectContaining({
          grade: expect.objectContaining({
            lutUrl: 'https://assets.test/levels/assets/luts/filmic.cube',
            lutIntensity: 0.82,
          }),
        }),
      }),
    );
    expect(applyLookDev).not.toHaveBeenCalled();

    // Local relative non-HTTP readAssetBytes fallback + sync applyLookDev fallback
    const localRegisterSpy = vi.fn();
    const localApplyLookSpy = vi.fn();
    const readAssetBytesSpy = vi.fn(async () => cubeBytes);
    await applySceneEnvironment(
      {
        ...ctx,
        readAssetBytes: readAssetBytesSpy,
        renderer: {
          registerLutCubeBytes: localRegisterSpy,
          applyLookDev: localApplyLookSpy,
        } as never,
      },
      {
        post: {
          grade: {
            lutUrl: '../assets/luts/filmic.cube',
            lutIntensity: 0.5,
          },
        },
      },
      'scenes/foundry.gscene.json',
      null,
    );

    const expectedLocalHref = resolveAssetUrl(
      '../assets/luts/filmic.cube',
      'scenes/foundry.gscene.json',
    );
    expect(readAssetBytesSpy).toHaveBeenCalledWith('assets/luts/filmic.cube');
    expect(localRegisterSpy).toHaveBeenCalledWith('../assets/luts/filmic.cube', expect.anything());
    expect(localRegisterSpy).toHaveBeenCalledWith(expectedLocalHref, expect.anything());
    expect(localRegisterSpy).toHaveBeenCalledWith('assets/luts/filmic.cube', expect.anything());
    for (const [, registeredBytes] of localRegisterSpy.mock.calls) {
      expect(Array.from(registeredBytes as Uint8Array)).toEqual(Array.from(cubeBytes));
    }
    expect(localApplyLookSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        post: {
          grade: {
            lutUrl: expectedLocalHref,
            lutIntensity: 0.5,
          },
        },
      }),
    );
  });

  it('forwards Sprint 3 Look-Dev fields (probes, godrays, localVolumetric, sharpen) via sceneEnvToLookPatch and scene.load with zero runtime three imports', async () => {
    for (const rel of ['../src/index.ts', '../src/scene.ts', '../src/types.ts']) {
      const src = readFileSync(resolve(import.meta.dirname, rel), 'utf8');
      expect(src).not.toMatch(/^\s*import\s+(?!type\b).*from\s+['"]three['"]/m);
      expect(src).not.toMatch(/^\s*import\s+(?!type\b).*from\s+['"]@gerry-engine\/renderer-webgpu['"]/m);
    }

    expect(sceneEnvToLookPatch({ envIntensity: 0.7 })).toBeNull();
    expect(
      sceneEnvToLookPatch({
        probes: { enabled: true, intensity: 0.42 },
      }),
    ).toEqual({
      probes: { enabled: true, intensity: 0.42 },
    });

    const fullPatch = sceneEnvToLookPatch({
      preset: 'studio-clean',
      probes: { enabled: true, intensity: 0.51 },
      post: {
        aaMode: 'smaa',
        bloom: { mode: 'dual' },
        godrays: { enabled: true, mode: 'raymarch', intensity: 0.44 },
        localVolumetric: { enabled: true, intensity: 0.6, fogDensity: 0.02, maxDistance: 75 },
        sharpen: 0.28,
      },
    });
    expect(fullPatch).toEqual({
      preset: 'studio-clean',
      probes: { enabled: true, intensity: 0.51 },
      post: {
        aaMode: 'smaa',
        bloom: { mode: 'dual' },
        godrays: { enabled: true, mode: 'raymarch', intensity: 0.44 },
        localVolumetric: { enabled: true, intensity: 0.6, fogDensity: 0.02, maxDistance: 75 },
        sharpen: 0.28,
      },
    });

    let bufferedLook: LookDevConfig | undefined;
    const game = defineGame(
      {
        shapes: { box: shapes.box(0.5, 0.5, 0.5) },
        world: { dim: 3, builtinPlayer: false },
      },
      (g) => {
        g.scene.setLook({
          probes: { enabled: true, intensity: 0.25 },
          post: {
            godrays: { enabled: true, intensity: 0.3 },
            localVolumetric: { enabled: true, intensity: 0.4 },
            sharpen: 0.12,
          },
        });
        g.scene.setLook({
          probes: { intensity: 0.48 },
          post: {
            godrays: { intensity: 0.55 },
            localVolumetric: { fogDensity: 0.03 },
          },
        });
        g.behavior('look-s3', {
          start() {
            bufferedLook = g.scene.getLook();
          },
        });
      },
    );

    const session = await createHeadlessGame({ game, rootDir: REPO_ROOT });
    try {
      expect(bufferedLook?.probes).toEqual({ enabled: true, intensity: 0.48 });
      expect(bufferedLook?.post.godrays).toEqual({ enabled: true, intensity: 0.55 });
      expect(bufferedLook?.post.localVolumetric).toEqual({
        enabled: true,
        intensity: 0.4,
        fogDensity: 0.03,
      });
      expect(bufferedLook?.post.sharpen).toBeCloseTo(0.12, 5);

      await session.game.scene.load({
        schema: 'gerry.scene/1',
        dim: 3,
        environment: {
          preset: 'studio-clean',
          probes: { enabled: true, intensity: 0.4 },
          post: {
            aaMode: 'smaa',
            bloom: { mode: 'dual' },
            godrays: { enabled: true, intensity: 0.44 },
            localVolumetric: { enabled: true, intensity: 0.72, fogDensity: 0.02, maxDistance: 64 },
            sharpen: 0.28,
          },
        },
      });
      const loadedLook = session.game.scene.getLook();
      expect(loadedLook.preset).toBe('studio-clean');
      expect(loadedLook.probes).toEqual({ enabled: true, intensity: 0.4 });
      expect(loadedLook.post.aaMode).toBe('smaa');
      expect(loadedLook.post.bloom.mode).toBe('dual');
      expect(loadedLook.post.godrays).toEqual({ enabled: true, intensity: 0.44 });
      expect(loadedLook.post.localVolumetric).toEqual({
        enabled: true,
        intensity: 0.72,
        fogDensity: 0.02,
        maxDistance: 64,
      });
      expect(loadedLook.post.sharpen).toBeCloseTo(0.28, 5);

      await session.game.scene.load({
        schema: 'gerry.scene/1',
        dim: 3,
        environment: {
          probes: { enabled: false, intensity: 0.1 },
        },
      });
      expect(session.game.scene.getLook().probes).toEqual({ enabled: false, intensity: 0.1 });
    } finally {
      await session.dispose();
    }

    // Live-renderer applySceneEnvironment also forwards Sprint 3 probes + post fields
    const liveApplyLookDev = vi.fn();
    const liveCtx = {
      sim: {} as SimWasmExports,
      renderer: {
        scene: {},
        applyLookDev: liveApplyLookDev,
      } as never,
      inputTransport: {} as never,
      audioTransport: {} as never,
      hostMode: 'main-fallback' as const,
      abiVersion: GERRY_ABI_VERSION,
      features: new Map(),
    } satisfies EngineGameHostContext;

    await applySceneEnvironment(liveCtx, {
      probes: { enabled: true, intensity: 0.45 },
    });
    expect(liveApplyLookDev).toHaveBeenCalledWith({
      probes: { enabled: true, intensity: 0.45 },
    });
  });
});
