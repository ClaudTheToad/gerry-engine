import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  GERRY_ABI_LAYOUT_HASH_HEX,
  GERRY_ABI_LAYOUT_HASH_HI,
  GERRY_ABI_LAYOUT_HASH_LO,
  GERRY_ABI_VERSION,
  POLISH_RESIDENCY_FLAG_CHUNK_LOD,
  POLISH_RESIDENCY_FLAG_GLB_MESH,
  RENDER_BUCKET_BYTE_OFFSETS,
  RENDER_BUCKET_DESCRIPTOR_BYTES,
  RENDER_FRAME_FLAG_HASH_VALID,
  RENDER_FRAME_HEADER_BYTES,
  RENDER_FRAME_MAGIC,
  RENDER_HEADER_BYTE_OFFSETS,
  SIM_DIAGNOSTICS_BYTE_OFFSETS,
  SIM_DIAGNOSTICS_BYTES,
  SIM_DIAGNOSTICS_MAGIC,
  SIM_ERR_LAYOUT_HASH,
  SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS,
  SIM_FEATURE_TABLE_ENTRY_BYTES,
  SimFeatureId,
  WASM_SIMD128_PROBE_BYTES,
} from '@gerry-engine/abi';
import { LocalBufferInputTransport } from '@gerry-engine/platform-input';
import { SabSpscAudioTransport } from '@gerry-engine/audio-host';
import {
  EngineRuntimeCore,
  GerrySdkError,
  assertNoPrototypePollution,
  assertSimAbiCompatible,
  assertSimInitStatus,
  decodeSimDiagnostics,
} from '@gerry-engine/runtime';
import { EngineInspectorController } from '../src/inspector';
import { buildBugReportV1, redactBugReportString } from '../src/bugreport';

const HERE = dirname(fileURLToPath(import.meta.url));
const WASM_SIMD128_PATH = resolve(HERE, '../../abi/wasm/gerry_sim_simd128.wasm');

describe('@gerry-engine/runtime v0.6.6 ABI v4, Robustness & BugReport v1', () => {
  it('enforces GE_ABI_MISMATCH with expected/actual version & layout hash + decodes SimDiagnostics on sim_init_configured failure', async () => {
    expect(() =>
      assertSimAbiCompatible({
        reportedAbi: 0x0003_0000,
        wasmUrl: 'https://cdn.example/wasm/gerry_sim_simd128.wasm',
        phase: 'unit-test',
      }),
    ).toThrow(GerrySdkError);

    try {
      assertSimAbiCompatible({
        reportedAbi: 0x0003_0000,
        wasmUrl: 'https://cdn.example/wasm/gerry_sim_simd128.wasm',
        phase: 'unit-test',
      });
    } catch (err) {
      expect(err).toBeInstanceOf(GerrySdkError);
      const sdkErr = err as GerrySdkError;
      expect(sdkErr.code).toBe('GE_ABI_MISMATCH');
      expect(sdkErr.message).toContain('expected v4.0');
      expect(sdkErr.message).toContain('actual v3.0');
      expect(sdkErr.fix).toContain('gerry wasm ensure');
    }

    expect(() =>
      assertSimAbiCompatible({
        reportedAbi: GERRY_ABI_VERSION,
        layoutHashLo: (GERRY_ABI_LAYOUT_HASH_LO ^ 0x1234) >>> 0,
        layoutHashHi: GERRY_ABI_LAYOUT_HASH_HI,
        wasmUrl: 'wasm/stale.wasm',
        phase: 'unit-test',
      }),
    ).toThrow(/layout hash mismatch/);

    const mem = new WebAssembly.Memory({ initial: 2, maximum: 2 });
    const dv = new DataView(mem.buffer);
    const diagPtr = 1024;
    dv.setUint32(diagPtr + SIM_DIAGNOSTICS_BYTE_OFFSETS.magic, SIM_DIAGNOSTICS_MAGIC, true);
    dv.setUint32(diagPtr + SIM_DIAGNOSTICS_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
    dv.setUint32(diagPtr + SIM_DIAGNOSTICS_BYTE_OFFSETS.lastStatusCode, SIM_ERR_LAYOUT_HASH, true);
    dv.setUint32(diagPtr + SIM_DIAGNOSTICS_BYTE_OFFSETS.oomSubsystemMask, 0x02, true);
    dv.setUint32(diagPtr + SIM_DIAGNOSTICS_BYTE_OFFSETS.heapUsedBytes, 4096, true);
    dv.setUint32(diagPtr + SIM_DIAGNOSTICS_BYTE_OFFSETS.heapLimitBytes, 65536, true);
    dv.setUint32(diagPtr + SIM_DIAGNOSTICS_BYTE_OFFSETS.layoutHashLo, 0x11223344, true);
    dv.setUint32(diagPtr + SIM_DIAGNOSTICS_BYTE_OFFSETS.layoutHashHi, 0x55667788, true);

    expect(decodeSimDiagnostics(mem.buffer, diagPtr)).toMatchObject({
      statusName: 'SIM_ERR_LAYOUT_HASH',
      oomSubsystemMask: 2,
      layoutHashHex: '0x5566778811223344',
    });

    expect(() =>
      assertSimInitStatus(
        SIM_ERR_LAYOUT_HASH,
        { memory: mem, sim_diagnostics_ptr: () => diagPtr },
        'wasm/bad_cfg.wasm',
      ),
    ).toThrow(GerrySdkError);

    // Feature table central validation rejects drifted feature ABI version
    const featPtr = 2048;
    dv.setUint32(featPtr + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.featureId, SimFeatureId.Game, true);
    dv.setUint32(featPtr + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.version, 0x0003_0000, true);
    dv.setUint32(featPtr + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.ptr, 4096, true);
    dv.setUint32(featPtr + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.len, 256, true);

    // Validate live render bucket bitfield unpack `(mesh << 16) | material` cleanly
    const renderHdr = 8192;
    const bucketPtr = 8192 + RENDER_FRAME_HEADER_BYTES;
    dv.setUint32(renderHdr + RENDER_HEADER_BYTE_OFFSETS.magic, RENDER_FRAME_MAGIC, true);
    dv.setUint32(renderHdr + RENDER_HEADER_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
    dv.setUint32(renderHdr + RENDER_HEADER_BYTE_OFFSETS.simTick, 77, true);
    dv.setUint32(renderHdr + RENDER_HEADER_BYTE_OFFSETS.bucketByteOffset, bucketPtr, true);
    dv.setUint32(renderHdr + RENDER_HEADER_BYTE_OFFSETS.activeBucketCount, 1, true);
    dv.setUint32(
      bucketPtr + RENDER_BUCKET_BYTE_OFFSETS.meshAndMaterial,
      ((42 << 16) | 9) >>> 0,
      true,
    );
    dv.setUint32(bucketPtr + RENDER_BUCKET_BYTE_OFFSETS.firstInstance, 3, true);
    dv.setUint32(bucketPtr + RENDER_BUCKET_BYTE_OFFSETS.instanceCount, 11, true);
    const dummySim = {
      memory: mem,
      sim_abi_version: () => GERRY_ABI_VERSION,
      sim_abi_layout_hash_lo: () => GERRY_ABI_LAYOUT_HASH_LO,
      sim_abi_layout_hash_hi: () => GERRY_ABI_LAYOUT_HASH_HI,
      sim_init: () => {},
      sim_input_ptr: () => 512,
      sim_input_state_ptr: () => 512,
      sim_render_header_ptr: () => renderHdr,
      sim_audio_outbox_ptr: () => 640,
      sim_audio_outbox_len: () => 0,
      sim_step_frame: () => 0,
      sim_step: () => 0,
      sim_set_camera_projection: () => {},
      sim_total_entity_count: () => 0,
      sim_awake_body_count: () => 0,
      sim_tick_count: () => 77,
      sim_visible_instance_count: () => 11,
      sim_active_bucket_count: () => 1,
      sim_static_collider_ptr: () => 0,
      sim_static_collider_count: () => 0,
      sim_frame_arena_used_bytes: () => 0,
      sim_last_acoustic_rays_cast: () => 0,
      sim_feature_table_ptr: () => featPtr,
      sim_feature_table_len: () => 1,
    };
    const coreFail = new EngineRuntimeCore({
      canvas: { width: 320, height: 180 } as unknown as OffscreenCanvas,
      width: 320,
      height: 180,
      headless: true,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      simWasmBytesOverride: WASM_SIMD128_PROBE_BYTES,
    });
    const instSpy = vi
      .spyOn(WebAssembly, 'instantiate')
      .mockResolvedValue({ instance: { exports: dummySim } } as never);
    try {
      await expect(coreFail.init()).rejects.toMatchObject({ code: 'GE_ABI_MISMATCH' });
      // Fix feature version -> verify renderBreakdown decodes 16-bit packed meshId/materialId
      dv.setUint32(
        featPtr + SIM_FEATURE_TABLE_ENTRY_BYTE_OFFSETS.version,
        GERRY_ABI_VERSION,
        true,
      );
      await coreFail.init();
      const rb = coreFail.executeInspectQuery({ type: 'renderBreakdown' }) as {
        available: boolean;
        frameIndex: number;
        buckets: Array<{ meshId: number; materialId: number; firstInstance: number; instanceCount: number }>;
      };
      expect(rb.available).toBe(true);
      expect(rb.frameIndex).toBe(77);
      expect(rb.buckets[0]).toEqual({
        meshId: 42,
        materialId: 9,
        firstInstance: 3,
        instanceCount: 11,
      });
      await coreFail.dispose();
    } finally {
      instSpy.mockRestore();
    }
  });

  it('passes skipInitialWarmup: true into renderer.init() (W2-1)', async () => {
    const core = new EngineRuntimeCore({
      canvas: { width: 320, height: 180 } as unknown as OffscreenCanvas,
      width: 320,
      height: 180,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      forceWebGL: true,
      simWasmBytesOverride: readFileSync(WASM_SIMD128_PATH),
    });
    const initSpy = vi.spyOn(core.renderer, 'init').mockResolvedValue('webgl2');
    vi.spyOn(core.renderer, 'renderFromWasm').mockReturnValue({
      abiVersion: 0x0004_0000,
      frameIndex: 0,
      frameEpoch: 0,
      simTick: 0,
      totalEntityCount: 0,
      frameFlags: 0,
      entityMetaByteOffset: 0,
      interpAlpha: 0,
      visibleInstanceCount: 0,
      activeBucketCount: 0,
      bufferRebound: false,
      uploadedBytes: 0,
      activeWebGL2Rows: 0,
      cameraPosition: [0, 5, 10],
      cameraFar: 1000,
      cameraQuat: [0, 0, 0, 1],
      stateHashLo: 0,
      stateHashHi: 0,
      cameraFovYRad: Math.PI / 3,
      cameraAspect: 16 / 9,
      cameraNear: 0.1,
      subpixelCulledCount: 0,
      cullDurationUsQ8: 0,
      physicsAwakeCount: 0,
    });
    vi.spyOn(core.renderer, 'dispose').mockResolvedValue(undefined);
    await core.init();
    expect(initSpy).toHaveBeenCalledWith({ skipInitialWarmup: true });
    await core.dispose();
  });

  it('rejects prototype pollution on BroadcastChannel (W2-3) and supports Export Bug Bundle in inspector', async () => {
    const posted: unknown[] = [];
    const fakeChannel = {
      onmessage: null as ((ev: MessageEvent) => void) | null,
      postMessage: (p: unknown) => posted.push(p),
      close: () => {},
    };
    expect(() =>
      assertNoPrototypePollution(JSON.parse('{"__proto__":{"polluted":true}}'), 'test'),
    ).toThrow(/__proto__/);

    const reportSample = await buildBugReportV1({
      capture: {
        engineVersion: '0.6.6',
        abiVersion: GERRY_ABI_VERSION,
        layoutHash: GERRY_ABI_LAYOUT_HASH_HEX,
        buildCaps: 0,
        deterministicWasm: true,
        dim: 3,
        seed: 7,
        sceneHash: null,
        backend: 'webgpu',
        hostMode: 'worker-sab',
        simUrl: 'https://cdn.example/wasm/gerry_sim_relaxed.wasm?token=supersecret123',
        simDiagnostics: null,
        polish: null,
        errors: ['Bearer abcdefghijklmnop failed at C:\\Users\\alice\\project\\foo.ts'],
        deviceLostEvents: [],
        ticks: [{ tick: 1, actions: ['MoveForward'] }],
        checkpoints: [{ tick: 1, stateHash: '0x0000000000000001' }],
      },
      crossOriginIsolated: true,
    });

    const inspector = new EngineInspectorController({
      broadcastChannel: fakeChannel as unknown as BroadcastChannel,
      hostMode: 'main-fallback',
      getBackend: () => 'webgpu',
      getSimdTier: () => 'simd128',
      isPaused: () => false,
      isHudEnabled: () => true,
      getDebugState: () => ({
        collisionDebug: false,
        navDebug: false,
        debugDraw: { enabled: false },
      }),
      requestMetrics: async () => ({} as never),
      requestNavSnapshot: async () => ({ info: null, stats: null }),
      requestAiSnapshot: async () => ({ info: null, stats: null, flightRecords: [] }),
      setPaused: () => {},
      setDebugDraw: () => {},
      setNavDebug: () => {},
      setCollisionDebug: () => {},
      setBusGain: () => {},
      toggleHud: () => {},
      exportBugReport: async () => reportSample,
      probe: {
        metrics: {} as never,
        aiSnapshot: { info: null, stats: null, flightRecords: [] },
        navSnapshot: { info: null, stats: null },
        uiState: new Float32Array(64),
        voiceOcclusion: () => 0,
        entityPoses: () => [],
      },
    });

    // Poisoned BroadcastChannel payload is rejected before reaching setLook
    const poisoned = JSON.parse('{"type":"INSPECTOR_SET_LOOK","patch":{"__proto__":{"isAdmin":true}}}');
    fakeChannel.onmessage?.({ data: poisoned } as MessageEvent);
    await vi.waitFor(() =>
      expect(posted.some((m) => (m as { type?: string }).type === 'INSPECTOR_ERROR')).toBe(true),
    );

    // Export Bug Bundle over BroadcastChannel
    fakeChannel.onmessage?.({
      data: { type: 'INSPECTOR_EXPORT_BUG_REPORT', requestId: 91 },
    } as MessageEvent);
    await vi.waitFor(() =>
      expect(posted.some((m) => (m as { type?: string }).type === 'INSPECTOR_BUG_REPORT')).toBe(
        true,
      ),
    );
    const exported = await inspector.exportBugReport();
    expect(exported.schema).toBe('gerry.bugreport/1');
    expect(exported.redacted).toBe(true);
    expect(exported.wasm.simUrlBasename).toBe('gerry_sim_relaxed.wasm');
    expect(exported.diagnostics.errors[0]).not.toContain('abcdefghijklmnop');
    expect(exported.diagnostics.errors[0]).not.toContain('Users\\alice');
    expect(
      redactBugReportString('https://example.com/app?token=abc&auth=xyz mailto:dev@corp.io'),
    ).not.toContain('dev@corp.io');

    inspector.dispose();
  });

  it('records 1,800-tick circular ring + checkpoints and drives deferred chunk.lodUrls via GameplayScene streamChunkLod (W2-6 + W3-2)', async () => {
    const streamCalls: Array<{ id: string; lod: number; swap?: boolean }> = [];
    let resolveLod!: (ok: boolean) => void;
    const core = new EngineRuntimeCore({
      canvas: { width: 320, height: 180 } as unknown as OffscreenCanvas,
      width: 320,
      height: 180,
      headless: true,
      deterministic: true,
      seed: 123,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      polish: { enabled: true, governorMode: 'off', maxInFlightUploads: 1 },
      simWasmBytesOverride: readFileSync(WASM_SIMD128_PATH),
      gameHost: {
        onInit: async (ctx) => {
          ctx.registerDeferredChunkLod?.({
            chunkId: 'foundry-arena',
            lodIndex: 1,
            lodUrl: 'https://cdn.test/foundry_lod1.glb',
            estBytes: 64 * 1024,
          });
        },
        streamChunkLod: (chunkId, lodIndex, opts) => {
          streamCalls.push({ id: chunkId, lod: lodIndex, swap: opts?.swap });
          return new Promise<boolean>((r) => {
            resolveLod = r;
          });
        },
      },
    });
    await core.init();

    // Stepping triggers advanceFrame -> schedules chunk_lod with POLISH_RESIDENCY_FLAG_CHUNK_LOD & increments residencyInFlight
    for (let i = 0; i < 3; i++) {
      core.enqueueGameCommand('ping', { secretEmail: 'player@secret.org', i });
      core.stepSingleFrame(1 / 60);
    }
    expect(streamCalls.length).toBeGreaterThanOrEqual(1);
    expect(streamCalls[0]).toEqual({ id: 'foundry-arena', lod: 1, swap: true });
    expect(core.getMetricsSnapshot().polishResidencyInFlight).toBe(1);

    resolveLod(true);
    await new Promise((r) => setTimeout(r, 15));
    expect(core.getMetricsSnapshot().polishResidencyInFlight).toBe(0);

    const capture = core.captureBugReportData();
    expect(capture.ticks.length).toBeGreaterThanOrEqual(3);
    expect(capture.checkpoints.length).toBeGreaterThanOrEqual(1);
    expect(capture.layoutHash).toBe(GERRY_ABI_LAYOUT_HASH_HEX);

    const report = await buildBugReportV1({
      capture,
      crossOriginIsolated: false,
      userAgent: 'TestAgent/1.0',
      viewport: { width: 320, height: 180, pixelRatio: 1 },
    });
    expect(report.schema).toBe('gerry.bugreport/1');
    expect(report.trace.schema).toBe('gerry.trace/1');
    expect(JSON.stringify(report.trace)).not.toContain('player@secret.org');
    expect(report.diagnostics.polish?.simP95Us).toBeGreaterThanOrEqual(0);
    await core.dispose();
  });

  it('records paused stepTicks() ticks, commands, and stateHash checkpoints into bugreport trace ring (W3-2)', async () => {
    const core = new EngineRuntimeCore({
      canvas: { width: 320, height: 180 } as unknown as OffscreenCanvas,
      width: 320,
      height: 180,
      headless: true,
      deterministic: true,
      seed: 123,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      simWasmBytesOverride: readFileSync(WASM_SIMD128_PATH),
    });
    await core.init();

    core.injectInput({
      heldActions: [0],
      mouseDx: 2.5,
      mouseDy: -1.5,
      axes: [0.5],
    });
    core.enqueueGameCommand('step_cmd', { secretToken: 'Bearer abcdef123456' });
    const stepRes = await core.stepTicks(3);
    expect(stepRes.tickCount).toBe(3);
    expect(stepRes.metrics.paused).toBe(true);

    const capture = core.captureBugReportData();
    expect(capture.ticks).toHaveLength(3);
    expect(capture.ticks.map((t) => t.tick)).toEqual([1, 2, 3]);
    expect(capture.ticks[0]?.dt).toBeCloseTo(1 / 60, 6);
    expect(capture.ticks[0]?.actions).toEqual(['MoveForward']);
    expect(capture.ticks[0]?.lookDelta?.[0]).toBeCloseTo(2.5, 2);
    expect(capture.ticks[0]?.lookDelta?.[1]).toBeCloseTo(-1.5, 2);
    expect(capture.ticks[0]?.axes?.moveX).toBeCloseTo(0.5, 3);
    expect(capture.ticks[0]?.commands).toEqual([
      { name: 'step_cmd', payload: { secretToken: 'Bearer abcdef123456' } },
    ]);
    expect(capture.ticks[1]?.lookDelta).toBeUndefined();
    expect(capture.ticks[1]?.commands).toBeUndefined();
    expect(capture.ticks[2]?.lookDelta).toBeUndefined();
    expect(capture.ticks[2]?.commands).toBeUndefined();

    expect(capture.checkpoints.length).toBeGreaterThanOrEqual(2);
    expect(capture.checkpoints[0]?.tick).toBe(1);
    expect(capture.checkpoints[0]?.stateHash).toMatch(/^0x[0-9a-f]{16}$/);
    expect(capture.checkpoints[capture.checkpoints.length - 1]?.tick).toBe(3);
    expect(capture.checkpoints[capture.checkpoints.length - 1]?.stateHash).toMatch(
      /^0x[0-9a-f]{16}$/,
    );
    expect(capture.truthHash).toBe(
      capture.checkpoints[capture.checkpoints.length - 1]?.stateHash,
    );

    const report = await buildBugReportV1({
      capture,
      crossOriginIsolated: false,
      userAgent: 'TestAgent/1.0',
      viewport: { width: 320, height: 180, pixelRatio: 1 },
    });
    expect(report.schema).toBe('gerry.bugreport/1');
    expect(report.redacted).toBe(true);
    expect(report.trace.schema).toBe('gerry.trace/1');
    expect(report.trace.ticks).toHaveLength(3);
    expect(report.trace.ticks[0]?.commands?.[0]).toEqual({
      name: 'step_cmd',
      payload: { secretToken: 'Bearer [REDACTED]' },
    });
    expect(report.trace.checkpoints.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(report.trace)).not.toContain('abcdef123456');

    await core.dispose();
  });

  it('caps large paused stepTicks() batches to tail 1,800 ticks, drains commands on first recorded tick, and avoids stale header checkpoint hashes', async () => {
    const mem = new WebAssembly.Memory({ initial: 2, maximum: 2 });
    const dv = new DataView(mem.buffer);
    const renderHdr = 4096;
    const inputPtr = 512;
    let tickCount = 0;

    const writeHeader = (tick: number) => {
      dv.setUint32(renderHdr + RENDER_HEADER_BYTE_OFFSETS.magic, RENDER_FRAME_MAGIC, true);
      dv.setUint32(renderHdr + RENDER_HEADER_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
      dv.setUint32(renderHdr + RENDER_HEADER_BYTE_OFFSETS.simTick, tick >>> 0, true);
      dv.setUint32(
        renderHdr + RENDER_HEADER_BYTE_OFFSETS.frameFlags,
        RENDER_FRAME_FLAG_HASH_VALID,
        true,
      );
      dv.setUint32(renderHdr + RENDER_HEADER_BYTE_OFFSETS.stateHashLo, (0x1000 + tick) >>> 0, true);
      dv.setUint32(renderHdr + RENDER_HEADER_BYTE_OFFSETS.stateHashHi, 0, true);
    };
    writeHeader(0);

    const mockSim = {
      memory: mem,
      sim_abi_version: () => GERRY_ABI_VERSION,
      sim_abi_layout_hash_lo: () => GERRY_ABI_LAYOUT_HASH_LO,
      sim_abi_layout_hash_hi: () => GERRY_ABI_LAYOUT_HASH_HI,
      sim_init: () => {},
      sim_input_ptr: () => inputPtr,
      sim_input_state_ptr: () => inputPtr,
      sim_render_header_ptr: () => renderHdr,
      sim_audio_outbox_ptr: () => 640,
      sim_audio_outbox_len: () => 0,
      sim_step_frame: (dt: number) => {
        if (dt === 0) {
          writeHeader(tickCount);
        } else {
          tickCount += 1;
          writeHeader(tickCount);
        }
        return 0;
      },
      sim_step_ticks: (n: number) => {
        tickCount += n;
        // Real sim_step_ticks does not update renderHdr; leave stale tick=0 hash in header
        return 0;
      },
      sim_step: () => 0,
      sim_set_camera_projection: () => {},
      sim_total_entity_count: () => 1,
      sim_awake_body_count: () => 1,
      sim_tick_count: () => tickCount,
      sim_visible_instance_count: () => 0,
      sim_active_bucket_count: () => 0,
      sim_static_collider_ptr: () => 0,
      sim_static_collider_count: () => 0,
      sim_frame_arena_used_bytes: () => 0,
      sim_last_acoustic_rays_cast: () => 0,
      sim_state_hash_lo: () => (0x1000 + tickCount) >>> 0,
      sim_state_hash_hi: () => 0,
    };

    const core = new EngineRuntimeCore({
      canvas: { width: 320, height: 180 } as unknown as OffscreenCanvas,
      width: 320,
      height: 180,
      headless: true,
      deterministic: true,
      inputTransport: new LocalBufferInputTransport(),
      audioTransport: new SabSpscAudioTransport(),
      hostMode: 'main-fallback',
      simWasmBytesOverride: WASM_SIMD128_PROBE_BYTES,
    });

    const instSpy = vi
      .spyOn(WebAssembly, 'instantiate')
      .mockResolvedValue({ instance: { exports: mockSim } } as never);
    try {
      await core.init();
      core.enqueueGameCommand('tail_cmd', { secret: 'secret-value' });
      const res = await core.stepTicks(1850);
      expect(res.tickCount).toBe(1850);

      const capture = core.captureBugReportData();
      expect(capture.ticks).toHaveLength(1800);
      expect(capture.ticks[0]?.tick).toBe(51);
      expect(capture.ticks[1799]?.tick).toBe(1850);
      expect(capture.ticks[0]?.commands).toEqual([
        { name: 'tail_cmd', payload: { secret: 'secret-value' } },
      ]);
      expect(capture.ticks[1]?.commands).toBeUndefined();

      expect(capture.checkpoints[0]).toMatchObject({
        tick: 51,
        stateHash: `0x00000000${(0x1000 + 51).toString(16).padStart(8, '0')}`,
      });
      expect(capture.checkpoints[1]).toMatchObject({
        tick: 81,
        stateHash: `0x00000000${(0x1000 + 81).toString(16).padStart(8, '0')}`,
      });
      expect(capture.checkpoints[capture.checkpoints.length - 1]).toMatchObject({
        tick: 1850,
        stateHash: `0x00000000${(0x1000 + 1850).toString(16).padStart(8, '0')}`,
      });

      await core.dispose();
    } finally {
      instSpy.mockRestore();
    }
  });
});
