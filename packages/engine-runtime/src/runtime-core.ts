import { supportsWasmRelaxedSimd, supportsWasmSimd128 } from '@3engine/abi';
import {
  type AudioCommandTransport,
  AudioPacketScratchEncoder,
  createEmptyAudioTelemetry,
} from '@3engine/audio-host';
import type { InputTransport } from '@3engine/platform-input';
import {
  EngineRenderer,
  type HudTelemetrySnapshot,
  type RenderBackendKind,
} from '@3engine/renderer-webgpu';
import type {
  EngineHostMode,
  EngineRuntimeCoreOptions,
  EngineRuntimeMetrics,
  EngineSimdTier,
  SimWasmExports,
} from './types';

const SAMPLE_RING_CAPACITY = 512;

function computePercentileFromRing(
  ring: Float32Array,
  validCount: number,
  percentile: number,
): number {
  const n = Math.min(validCount, ring.length);
  if (n <= 0) return 0;
  const sorted = Array.from(ring.subarray(0, n)).sort((a, b) => a - b);
  const idx = Math.min(n - 1, Math.max(0, Math.floor(percentile * (n - 1))));
  return sorted[idx] ?? 0;
}

async function instantiateSimWasm(
  url: string,
  bytesOverride?: BufferSource,
): Promise<SimWasmExports> {
  if (bytesOverride) {
    const res = await WebAssembly.instantiate(bytesOverride, {});
    return res.instance.exports as unknown as SimWasmExports;
  }

  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(
      `Failed to fetch simulation Wasm ${url}: HTTP ${resp.status}${resp.statusText ? ` ${resp.statusText}` : ''}`,
    );
  }

  const contentType = (resp.headers?.get('content-type') ?? '').toLowerCase();
  if (
    typeof WebAssembly.instantiateStreaming === 'function' &&
    contentType.includes('application/wasm')
  ) {
    const streamResp = typeof resp.clone === 'function' ? resp.clone() : null;
    if (streamResp) {
      try {
        const res = await WebAssembly.instantiateStreaming(streamResp, {});
        void resp.body?.cancel?.().catch(() => {});
        return res.instance.exports as unknown as SimWasmExports;
      } catch {
        // Fallback to ArrayBuffer instantiation reusing the single already-fetched Response
      }
    }
  }

  const bytes = await resp.arrayBuffer();
  const res = await WebAssembly.instantiate(bytes, {});
  return res.instance.exports as unknown as SimWasmExports;
}

/**
 * Isometric Engine Execution Core (`EngineRuntimeCore`).
 *
 * ZERO `window` or `document` dependencies: runs identically inside `engine.worker.ts` on an
 * `OffscreenCanvas` (Mode A `crossOriginIsolated === true`) AND directly on the Main Thread
 * `HTMLCanvasElement` (Mode B fallback when `SharedArrayBuffer` / COOP-COEP is absent).
 */
export class EngineRuntimeCore {
  public readonly renderer: EngineRenderer;
  public readonly inputTransport: InputTransport;
  public readonly audioTransport: AudioCommandTransport;
  public readonly hostMode: EngineHostMode;
  private _simdTier: EngineSimdTier;

  private readonly options: EngineRuntimeCoreOptions;
  private readonly audioEncoder = new AudioPacketScratchEncoder();
  private readonly audioTelemetry = createEmptyAudioTelemetry();

  private simExports: SimWasmExports | null = null;
  private lastWasmBuffer: ArrayBufferLike | null = null;
  private lastWasmBytes = 0;
  private memoryGrowCount = 0;

  private rafHandle: number | null = null;
  private loopTickFn: ((nowMs: number) => void) | null = null;
  private running = false;
  private paused = false;
  private hidden = false;
  private hudEnabled = true;
  private needsStaticRenderWhilePaused = false;
  private needsPausedFrustumRecull = false;
  private pendingResize: { width: number; height: number; pixelRatio: number } | null = null;
  private lastFrameTimestampMs = 0;
  private smoothedFps = 120;
  private lastFrameTimeMs = 8.33;
  private lastSimStepMs = 0;
  private lastGpuEncodeMs = 0;
  private lastUploadBytes = 0;
  private emittedAudioPacketsTotal = 0;
  private renderedFrameCount = 0;

  // Pre-allocated zero-GC telemetry rings for odd (60Hz tick+cull) and even (interp+cull) frames
  private readonly oddSimStepRing = new Float32Array(SAMPLE_RING_CAPACITY);
  private oddSimStepCount = 0;
  private readonly evenInterpRing = new Float32Array(SAMPLE_RING_CAPACITY);
  private evenInterpCount = 0;

  // Pre-allocated HUD telemetry object mutated in-place every frame (0 heap allocations)
  private readonly hudTelemetry: HudTelemetrySnapshot;
  private lastCameraPos: [number, number, number] = [0, 7.5, 30];
  private lastCameraQuat: [number, number, number, number] = [0, 0, 0, 1];

  public constructor(options: EngineRuntimeCoreOptions) {
    this.options = options;
    this.inputTransport = options.inputTransport;
    this.audioTransport = options.audioTransport;
    this.hostMode = options.hostMode;
    this.hudEnabled = options.enableHud ?? true;
    if (options.audioSuspended !== undefined) {
      this.audioTransport.setSuspended?.(options.audioSuspended);
    }

    const useRelaxed = !options.forceSimd128 && supportsWasmRelaxedSimd();
    this._simdTier = useRelaxed ? 'relaxed-simd' : 'simd128';

    this.renderer = new EngineRenderer({
      canvas: options.canvas,
      width: options.width,
      height: options.height,
      pixelRatio: options.pixelRatio ?? 1,
      forceWebGL: options.forceWebGL ?? false,
      quality: options.quality ?? 'competitive-120hz',
      enablePostProcessing: options.enablePostProcessing ?? true,
      enableHud: options.enableHud ?? true,
      buildDefaultStaticArena: false, // Built directly from Wasm static collider table below!
      onDeviceLost: (info) => {
        this.stopLoop();
        this.reportRuntimeError(
          new Error(
            `GPU device lost (${info.api}): ${info.message}${info.reason ? ` [reason: ${info.reason}]` : ''}`,
          ),
        );
      },
      onError: (info) => {
        this.reportRuntimeError(
          new Error(`Uncaptured GPU ${info.type} (${info.api}): ${info.message}`),
        );
      },
    });

    this.hudTelemetry = {
      fps: 120,
      frameTimeMs: 8.33,
      simTimeMs: 0,
      gpuEncodeMs: 0,
      backend: 'webgpu',
      runtimeMode: options.hostMode,
      totalEntities: 0,
      visibleInstances: 0,
      activeBuckets: 0,
      awakeBodies: 0,
      activeAudioVoices: 0,
      audioQuantumUs: 0,
      uploadBytesPerFrame: 0,
      vramTexturesBytes: 0,
    };
  }

  public get simdTier(): EngineSimdTier {
    return this._simdTier;
  }

  public get backend(): RenderBackendKind {
    return this.renderer.backend;
  }

  public get wasmExports(): SimWasmExports | null {
    return this.simExports;
  }

  public isPaused(): boolean {
    return this.paused;
  }

  public isHudEnabled(): boolean {
    return this.renderer.telemetryHud ? this.renderer.telemetryHud.enabled : this.hudEnabled;
  }

  public setHudEnabled(enabled: boolean): void {
    const prev = this.isHudEnabled();
    this.hudEnabled = enabled;
    const hud = this.renderer.telemetryHud;
    if (hud) {
      hud.enabled = enabled;
      hud.syncEnabledUniform();
    }
    if (prev !== enabled && this.paused) {
      this.needsStaticRenderWhilePaused = true;
      this.ensureLoopScheduled();
    }
  }

  public toggleHud(): boolean {
    const next = !this.isHudEnabled();
    this.setHudEnabled(next);
    return next;
  }

  public setAudioSuspended(suspended: boolean): void {
    this.audioTransport.setSuspended?.(suspended);
  }

  public async init(): Promise<RenderBackendKind> {
    if (!supportsWasmSimd128()) {
      throw new Error(
        'WebAssembly Fixed-Width SIMD128 is required by 3.engine simulation Wasm but is not supported by this browser/runtime. Upgrade to a browser with WebAssembly SIMD128 enabled.',
      );
    }

    const baseUrl = (this.options.simWasmBaseUrl ?? 'wasm').replace(/\/+$/, '');
    const loadSimWasm = async (): Promise<SimWasmExports> => {
      if (this.options.simWasmBytesOverride) {
        return instantiateSimWasm('', this.options.simWasmBytesOverride);
      }
      if (this._simdTier === 'relaxed-simd') {
        try {
          return await instantiateSimWasm(`${baseUrl}/engine_sim_relaxed.wasm`);
        } catch {
          // Graceful degradation to strict IEEE SIMD128 if relaxed binary is absent or unsupported
          this._simdTier = 'simd128';
          return instantiateSimWasm(`${baseUrl}/engine_sim_simd128.wasm`);
        }
      }
      return instantiateSimWasm(`${baseUrl}/engine_sim_simd128.wasm`);
    };

    const [simOutcome, rendererOutcome] = await Promise.allSettled([
      loadSimWasm(),
      this.renderer.init(),
    ]);
    if (simOutcome.status === 'rejected' || rendererOutcome.status === 'rejected') {
      await this.dispose().catch(() => {});
      throw simOutcome.status === 'rejected'
        ? simOutcome.reason
        : rendererOutcome.status === 'rejected'
          ? rendererOutcome.reason
          : new Error('EngineRuntimeCore initialization failed');
    }

    const simExports = simOutcome.value;
    const backend = rendererOutcome.value;

    try {
      if (this.renderer.telemetryHud) {
        this.renderer.telemetryHud.enabled = this.hudEnabled;
        this.renderer.telemetryHud.syncEnabledUniform();
      }

      this.simExports = simExports;
      this.lastWasmBuffer = simExports.memory.buffer;
      this.lastWasmBytes = simExports.memory.buffer.byteLength;
      this.memoryGrowCount = 0;

      // 1. Initialize 50k Hybrid 2-Tier AoSoA + Rapier3D world & seed acoustic emitters
      simExports.sim_init();
      this.checkWasmMemoryGrowth(simExports);

      // 2. Build static `BatchedMesh` architecture directly from Wasm's 24 static box colliders
      const staticCount = simExports.sim_static_collider_count();
      if (staticCount > 0) {
        const staticBatch = this.renderer.staticArchitecture.buildFromWasmBoxes(
          simExports.memory,
          simExports.sim_static_collider_ptr(),
          staticCount,
          8,
        );
        this.renderer.scene.add(staticBatch);
      }

      // 3. Apply any resize that arrived during async init, then sync camera frustum to Wasm
      const effectiveW = this.pendingResize ? this.pendingResize.width : this.options.width;
      const effectiveH = this.pendingResize ? this.pendingResize.height : this.options.height;
      if (this.pendingResize) {
        const pr = this.pendingResize;
        this.pendingResize = null;
        this.renderer.resize(pr.width, pr.height, pr.pixelRatio);
      }
      this.syncCameraProjectionToWasm(effectiveW, effectiveH);

      // 4. Forward Frame-0 seeded spatial audio emitter `PlayVoice` packets to AudioWorklet
      const seedAudioPackets = simExports.sim_audio_outbox_len();
      if (seedAudioPackets > 0) {
        this.audioTransport.enqueueBatchFromWasmMemory(
          simExports.memory.buffer,
          simExports.sim_audio_outbox_ptr(),
          seedAudioPackets,
        );
        this.audioTransport.flush(0);
        this.emittedAudioPacketsTotal += seedAudioPackets;
      }

      // 5. Render initial Frame 0 immediately so canvas swapchain is populated before rAF tick 1
      this.stepSingleFrame(0);
      return backend;
    } catch (err) {
      await this.dispose().catch(() => {});
      throw err;
    }
  }

  public startLoop(): void {
    if (this.running) return;
    this.running = true;
    this.lastFrameTimestampMs = performance.now();

    const tick = (nowMs: number): void => {
      this.rafHandle = null;
      if (!this.running) return;
      const rawDtMs = Math.max(0, nowMs - this.lastFrameTimestampMs);
      this.lastFrameTimestampMs = nowMs;

      if (this.hidden) {
        // Suspend timer/rAF scheduling completely while tab is hidden (zero busy spin)
        return;
      }

      if (this.paused) {
        if (this.needsStaticRenderWhilePaused) {
          this.needsStaticRenderWhilePaused = false;
          const doRecull = this.needsPausedFrustumRecull;
          this.needsPausedFrustumRecull = false;
          try {
            if (doRecull && this.simExports) {
              // Re-run presentation frustum culling for the updated viewport aspect ratio
              // without draining gameplay input or advancing fixed physics ticks (`dt = 0`).
              this.simExports.sim_step_frame(0);
              this.checkWasmMemoryGrowth(this.simExports);
              this.hudTelemetry.visibleInstances = this.simExports.sim_visible_instance_count();
              this.hudTelemetry.activeBuckets = this.simExports.sim_active_bucket_count();
              const syncRes = this.renderer.renderFromWasm(
                this.simExports.memory,
                this.simExports.sim_render_header_ptr(),
                {
                  syncCamera: true,
                  telemetry: this.hudTelemetry,
                },
              );
              this.lastUploadBytes = syncRes.uploadedBytes;
            } else {
              this.renderer.renderCurrentScene(this.hudTelemetry);
            }
          } catch (err) {
            this.running = false;
            this.reportRuntimeError(err);
            return;
          }
        }
        // Suspend scheduling while paused until resumed, resized, or HUD toggled
        return;
      }

      if (rawDtMs > 0.1 && rawDtMs < 250) {
        this.lastFrameTimeMs = rawDtMs;
        const instFps = 1000 / rawDtMs;
        this.smoothedFps = this.smoothedFps * 0.9 + instFps * 0.1;
      }

      const dtSeconds = Math.min(0.1, rawDtMs * 0.001);
      try {
        this.options.onBeforeFrame?.();
        this.stepSingleFrame(dtSeconds);
      } catch (err) {
        this.running = false;
        this.reportRuntimeError(err);
        return;
      }
      this.ensureLoopScheduled();
    };

    this.loopTickFn = tick;
    this.ensureLoopScheduled();
  }

  public stopLoop(): void {
    this.running = false;
    this.loopTickFn = null;
    if (this.rafHandle !== null) {
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(this.rafHandle);
      } else {
        clearTimeout(this.rafHandle);
      }
      this.rafHandle = null;
    }
  }

  private ensureLoopScheduled(): void {
    if (
      !this.running ||
      this.rafHandle !== null ||
      this.loopTickFn === null ||
      this.hidden ||
      (this.paused && !this.needsStaticRenderWhilePaused)
    ) {
      return;
    }
    this.scheduleNextFrame(this.loopTickFn);
  }

  private checkWasmMemoryGrowth(sim: SimWasmExports): void {
    const currentBuf = sim.memory.buffer;
    if (
      this.lastWasmBuffer !== null &&
      (currentBuf !== this.lastWasmBuffer || currentBuf.byteLength !== this.lastWasmBytes)
    ) {
      this.memoryGrowCount += 1;
      this.lastWasmBuffer = currentBuf;
      this.lastWasmBytes = currentBuf.byteLength;
    }
  }

  /**
   * Executes one deterministic zero-GC engine frame:
   * Input 64B Drain -> Wasm `sim_step_frame` -> Audio SPSC/Pool Enqueue -> WebGPU/WebGL2 Render + HUD.
   */
  public stepSingleFrame(dtSeconds: number): void {
    const sim = this.simExports;
    if (!sim) return;

    // Detect any unexpected Wasm linear memory growth / ArrayBuffer detachment before stepping
    this.checkWasmMemoryGrowth(sim);

    // 1. Atomically drain 64-byte `InputFrameState` into `engine-sim.wasm`
    this.inputTransport.drainIntoWasm(sim.memory.buffer, sim.sim_input_ptr());

    // 2. Step simulation & 6-plane SIMD frustum culling
    const prevTickCount = sim.sim_tick_count();
    const tSimStart = performance.now();
    const emittedAudioPackets = this.paused ? 0 : sim.sim_step_frame(dtSeconds);
    const simStepMs = performance.now() - tSimStart;
    this.lastSimStepMs = simStepMs;

    // Detect Wasm linear memory growth caused by `sim_step_frame` immediately on the same frame
    this.checkWasmMemoryGrowth(sim);

    const newTickCount = sim.sim_tick_count();
    // Skip cold startup pipeline-compile frames (`renderedFrameCount < 6`) and normalize multi-tick
    // catch-up frames by `ticksExecuted` so `p95SimStepMs` tracks steady-state single-tick cost.
    if (!this.paused && dtSeconds > 0 && this.renderedFrameCount >= 6) {
      const ticksExecuted = (newTickCount - prevTickCount) >>> 0;
      if (ticksExecuted > 0) {
        this.oddSimStepRing[this.oddSimStepCount % SAMPLE_RING_CAPACITY] =
          simStepMs / ticksExecuted;
        this.oddSimStepCount += 1;
      } else {
        this.evenInterpRing[this.evenInterpCount % SAMPLE_RING_CAPACITY] = simStepMs;
        this.evenInterpCount += 1;
      }
    }

    // 3. Forward outgoing 32-byte `AudioCommandPacket`s to sole-producer Audio transport
    if (emittedAudioPackets > 0) {
      this.audioTransport.enqueueBatchFromWasmMemory(
        sim.memory.buffer,
        sim.sim_audio_outbox_ptr(),
        emittedAudioPackets,
      );
      this.emittedAudioPacketsTotal += emittedAudioPackets;
    }
    this.audioTransport.flush(newTickCount);

    // 4. Sample lock-free AudioWorklet telemetry & update Zero-GC HUD snapshot in-place
    this.audioTransport.readTelemetry(this.audioTelemetry);

    const hud = this.hudTelemetry;
    hud.fps = this.smoothedFps;
    hud.frameTimeMs = this.lastFrameTimeMs;
    hud.simTimeMs = simStepMs;
    hud.gpuEncodeMs = this.lastGpuEncodeMs;
    hud.backend = this.renderer.backend;
    hud.runtimeMode = this.hostMode;
    hud.totalEntities = sim.sim_total_entity_count();
    hud.visibleInstances = sim.sim_visible_instance_count();
    hud.activeBuckets = sim.sim_active_bucket_count();
    hud.awakeBodies = sim.sim_awake_body_count();
    hud.activeAudioVoices = this.audioTelemetry.activeVoices;
    hud.audioQuantumUs = this.audioTelemetry.quantumUs;
    hud.uploadBytesPerFrame = this.lastUploadBytes;
    hud.vramTexturesBytes = this.renderer.streamer.vramUsedBytes;

    // 5. Execute zero-copy Wasm arena sync + WebGPU/WebGL2 draw + Tier-2 HUD pass
    const tGpuStart = performance.now();
    const syncRes = this.renderer.renderFromWasm(
      sim.memory,
      sim.sim_render_header_ptr(),
      {
        syncCamera: true,
        telemetry: hud,
      },
    );
    this.lastGpuEncodeMs = performance.now() - tGpuStart;
    this.lastUploadBytes = syncRes.uploadedBytes;
    this.lastCameraPos[0] = syncRes.cameraPosition[0];
    this.lastCameraPos[1] = syncRes.cameraPosition[1];
    this.lastCameraPos[2] = syncRes.cameraPosition[2];
    this.lastCameraQuat[0] = syncRes.cameraQuat[0];
    this.lastCameraQuat[1] = syncRes.cameraQuat[1];
    this.lastCameraQuat[2] = syncRes.cameraQuat[2];
    this.lastCameraQuat[3] = syncRes.cameraQuat[3];
    this.renderedFrameCount += 1;
  }

  public setPaused(paused: boolean): void {
    if (this.paused === paused) return;
    this.paused = paused;
    if (paused) {
      this.needsStaticRenderWhilePaused = true;
    } else {
      this.needsStaticRenderWhilePaused = false;
      this.needsPausedFrustumRecull = false;
      this.lastFrameTimestampMs = performance.now();
    }
    this.ensureLoopScheduled();
  }

  public setVisibilityHidden(hidden: boolean): void {
    this.hidden = hidden;
    if (!hidden) {
      this.lastFrameTimestampMs = performance.now();
      if (this.paused) {
        this.needsStaticRenderWhilePaused = true;
      }
      this.ensureLoopScheduled();
    }
  }

  /** Sole-producer audio bus gain dispatch (preserves SPSC single-writer invariant). */
  public setBusGain(busId: number, linearGain: number): void {
    const words = this.audioEncoder.encodeSetBusGain(busId, linearGain);
    this.audioTransport.enqueuePacketWords(words, 0);
    const tick = this.simExports ? this.simExports.sim_tick_count() : 0;
    this.audioTransport.flush(tick);
  }

  public resize(width: number, height: number, pixelRatio = 1): void {
    const safeW = Math.max(1, width);
    const safeH = Math.max(1, height);
    if (!this.renderer.isInitialized || !this.simExports) {
      this.pendingResize = { width: safeW, height: safeH, pixelRatio };
    }
    this.renderer.resize(safeW, safeH, pixelRatio);
    this.syncCameraProjectionToWasm(safeW, safeH);
    if (this.paused) {
      if (this.simExports) {
        this.needsPausedFrustumRecull = true;
      }
      this.needsStaticRenderWhilePaused = true;
      this.ensureLoopScheduled();
    }
  }

  public getMetricsSnapshot(): EngineRuntimeMetrics {
    const sim = this.simExports;
    this.audioTransport.readTelemetry(this.audioTelemetry);
    return {
      fps: this.smoothedFps,
      frameTimeMs: this.lastFrameTimeMs,
      simStepMs: this.lastSimStepMs,
      gpuEncodeMs: this.lastGpuEncodeMs,
      p50SimStepMs: computePercentileFromRing(this.oddSimStepRing, this.oddSimStepCount, 0.5),
      p95SimStepMs: computePercentileFromRing(this.oddSimStepRing, this.oddSimStepCount, 0.95),
      oddTickSampleCount: this.oddSimStepCount,
      evenInterpSampleCount: this.evenInterpCount,
      p95EvenInterpMs: computePercentileFromRing(this.evenInterpRing, this.evenInterpCount, 0.95),
      frameIndex: this.renderedFrameCount,
      simTickCount: sim ? sim.sim_tick_count() : 0,
      totalEntities: sim ? sim.sim_total_entity_count() : 0,
      visibleInstances: sim ? sim.sim_visible_instance_count() : 0,
      activeBuckets: sim ? sim.sim_active_bucket_count() : 0,
      awakeBodies: sim ? sim.sim_awake_body_count() : 0,
      frameArenaUsedBytes: sim ? sim.sim_frame_arena_used_bytes() : 0,
      lastAcousticRaysCast: sim ? sim.sim_last_acoustic_rays_cast() : 0,
      wasmMemoryBytes: sim ? sim.memory.buffer.byteLength : 0,
      memoryGrowCount: this.memoryGrowCount,
      emittedAudioPacketsTotal: this.emittedAudioPacketsTotal,
      activeAudioVoices: this.audioTelemetry.activeVoices,
      audioQuantumUs: this.audioTelemetry.quantumUs,
      audioUnderruns: this.audioTelemetry.underrunCount,
      uploadBytesPerFrame: this.lastUploadBytes,
      vramTexturesBytes: this.renderer.streamer.vramUsedBytes,
      cameraPosition: [...this.lastCameraPos],
      cameraQuat: [...this.lastCameraQuat],
      backend: this.renderer.backend,
      simdTier: this.simdTier,
      hostMode: this.hostMode,
      paused: this.paused,
    };
  }

  public async dispose(): Promise<void> {
    this.stopLoop();
    await this.renderer.dispose();
    this.simExports = null;
  }

  private reportRuntimeError(err: unknown): void {
    const errorObj = err instanceof Error ? err : new Error(String(err));
    if (this.options.onRuntimeError) {
      this.options.onRuntimeError(errorObj);
    } else {
      console.error('[EngineRuntimeCore runtime error]', errorObj);
    }
  }

  private syncCameraProjectionToWasm(width: number, height: number): void {
    if (!this.simExports) return;
    const aspect = Math.max(0.1, width / Math.max(1, height));
    const fovRad = (this.renderer.camera.fov * Math.PI) / 180;
    this.simExports.sim_set_camera_projection(
      fovRad,
      aspect,
      this.renderer.camera.near,
      this.renderer.camera.far,
    );
  }

  private scheduleNextFrame(cb: (nowMs: number) => void): void {
    if (typeof globalThis.requestAnimationFrame === 'function') {
      this.rafHandle = globalThis.requestAnimationFrame(cb);
    } else {
      this.rafHandle = setTimeout(() => cb(performance.now()), 8) as unknown as number;
    }
  }
}
