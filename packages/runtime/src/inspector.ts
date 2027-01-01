import type {
  CameraProjectionMode,
  CameraProjectionOptions,
  NavDebugLayerOptions,
  ProjectWorldAabbResult,
  RenderBackendKind,
  RendererOverlaysVisibility,
  VisualDebugMode,
  VisualDebugOptions,
  VisualProofCapabilityResult,
} from '@gerry-engine/renderer-webgpu';
import { assertNoPrototypePollution } from './errors';
import type { GerryBugReportV1 } from './bugreport';
import {
  LOOK_DEV_PRESETS,
  isLookPresetName,
  resolveLookDev,
  type LookDevConfig,
  type LookDevPatch,
  type LookPresetName,
} from './look';
import type {
  EngineAiSnapshot,
  EngineEntityPoseRecord,
  EngineHostMode,
  EngineInspectorAudioTelemetry,
  EngineNavSnapshot,
  EngineRuntimeMetrics,
  EngineSimdTier,
  EngineStateProbe,
  InspectCharStateResult,
  InspectDebugDrawResult,
  InspectEventsResult,
  InspectNavQueryResult,
  InspectPhysicsQueryRequest,
  InspectPhysicsQueryResult,
  InspectSimQuery,
  InspectStaticCollidersResult,
  InspectorInputInjection,
  StepTicksResult,
} from './types';

export interface EngineInspectorDebugState {
  readonly collisionDebug: boolean;
  readonly navDebug: NavDebugLayerOptions | boolean;
  readonly debugDraw: {
    readonly enabled: boolean;
    readonly categoryMask?: number;
  };
  readonly overlaysSuppressed?: boolean;
}

export interface EngineInspectorSnapshot {
  readonly timestampMs: number;
  readonly hostMode: EngineHostMode;
  readonly backend: RenderBackendKind;
  readonly simdTier: EngineSimdTier;
  readonly paused: boolean;
  readonly hudEnabled: boolean;
  readonly debug: EngineInspectorDebugState;
  readonly look: LookDevConfig;
  readonly metrics: EngineRuntimeMetrics;
  readonly navSnapshot: EngineNavSnapshot;
  readonly aiSnapshot: EngineAiSnapshot;
  readonly uiState: Float32Array;
}

export type EngineInspectorListener = (snapshot: EngineInspectorSnapshot) => void;

export interface EngineInspectorSubscribeOptions {
  readonly immediate?: boolean;
  readonly intervalMs?: number;
}

export interface EngineInspectorControllerOptions {
  readonly window?: Window | typeof globalThis;
  readonly probe: EngineStateProbe;
  readonly hostMode: EngineHostMode;
  readonly getBackend: () => RenderBackendKind;
  readonly getSimdTier: () => EngineSimdTier;
  readonly isPaused: () => boolean;
  readonly isHudEnabled: () => boolean;
  readonly getDebugState: () => EngineInspectorDebugState;
  readonly requestMetrics: (timeoutMs?: number) => Promise<EngineRuntimeMetrics>;
  readonly requestNavSnapshot: (timeoutMs?: number) => Promise<EngineNavSnapshot>;
  readonly requestAiSnapshot: (timeoutMs?: number) => Promise<EngineAiSnapshot>;
  readonly requestWorldStateHash?: (timeoutMs?: number) => string | Promise<string>;
  readonly setPaused: (paused: boolean) => void;
  readonly setDebugDraw: (enabled: boolean, categoryMask?: number) => void;
  readonly setNavDebug: (config: boolean | NavDebugLayerOptions) => void;
  readonly setCollisionDebug: (enabled: boolean) => void;
  readonly setGtaoEnabled?: (enabled: boolean) => void;
  readonly setLook?: (patch: LookDevPatch | LookPresetName) => LookDevConfig | void;
  readonly applyLookPreset?: (preset: LookPresetName) => LookDevConfig | void;
  readonly getLook?: () => LookDevConfig;
  readonly setBusGain: (busId: number, linearGain: number) => void;
  readonly toggleHud: () => void;
  readonly stepTicks?: (ticks: number) => Promise<StepTicksResult>;
  readonly injectInput?: (frame: InspectorInputInjection | null) => void;
  readonly setCameraPose?: (
    pos: readonly [number, number, number] | null,
    targetOrQuat?:
      | readonly [number, number, number]
      | readonly [number, number, number, number],
  ) => void;
  readonly setOverlaysVisible?: (opts: RendererOverlaysVisibility) => void;
  readonly projectWorldAabb?: (
    min: readonly [number, number, number],
    max: readonly [number, number, number],
  ) => ProjectWorldAabbResult | Promise<ProjectWorldAabbResult>;
  readonly executeInspectQuery?: <T = unknown>(
    query: InspectSimQuery,
    timeoutMs?: number,
  ) => T | Promise<T>;
  readonly sendGameCommand?: (name: string, payload?: unknown) => void;
  readonly callGameRpc?: <T = unknown>(
    name: string,
    payload?: unknown,
    timeoutMs?: number,
  ) => Promise<T>;
  readonly audioTelemetry?: (
    voiceId?: number,
  ) => EngineInspectorAudioTelemetry | Promise<EngineInspectorAudioTelemetry>;
  readonly resumeAudio?: () => Promise<void>;
  readonly flushGpuWork?: () => Promise<void>;
  readonly entityPoses?: (
    entityIds: readonly number[],
  ) => EngineEntityPoseRecord[] | Promise<EngineEntityPoseRecord[]>;
  readonly setCameraProjection?: (
    mode: CameraProjectionMode,
    options?: CameraProjectionOptions,
  ) => void;
  readonly setVisualDebugMode?: (
    mode: VisualDebugMode | null,
    options?: VisualDebugOptions,
  ) => Promise<VisualProofCapabilityResult>;
  readonly exportBugReport?: () => Promise<GerryBugReportV1>;
  readonly broadcastChannel?: boolean | BroadcastChannel;
}

export interface InspectorWindowHost {
  __GERRY_INSPECTOR__?: EngineInspectorController;
}

function serializeSnapshotForBroadcast(snapshot: EngineInspectorSnapshot): Record<string, unknown> {
  return {
    timestampMs: snapshot.timestampMs,
    hostMode: snapshot.hostMode,
    backend: snapshot.backend,
    simdTier: snapshot.simdTier,
    paused: snapshot.paused,
    hudEnabled: snapshot.hudEnabled,
    debug: snapshot.debug,
    look: snapshot.look,
    metrics: snapshot.metrics,
    navSnapshot: snapshot.navSnapshot,
    aiSnapshot: snapshot.aiSnapshot,
    uiState: Array.from(snapshot.uiState),
  };
}

/**
 * Opt-in Live Engine Inspector Controller (`?inspector=1` or `inspector: true`).
 * Never instantiated and creates zero globals, channels, or timers unless explicitly enabled.
 */
export class EngineInspectorController {
  private readonly opts: EngineInspectorControllerOptions;
  private readonly listeners = new Set<EngineInspectorListener>();
  private readonly intervalListeners = new Map<EngineInspectorListener, number>();
  private readonly winHost: InspectorWindowHost | null;
  private channel: BroadcastChannel | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollIntervalMs = 0;
  private suppressNotifyDepth = 0;
  private disposed = false;
  private cachedLook: LookDevConfig = LOOK_DEV_PRESETS['foundry-breach'];

  constructor(opts: EngineInspectorControllerOptions) {
    this.opts = opts;

    const targetWin =
      opts.window ?? (typeof window !== 'undefined' ? window : undefined);
    this.winHost = targetWin ? (targetWin as unknown as InspectorWindowHost) : null;
    if (this.winHost) {
      this.winHost.__GERRY_INSPECTOR__ = this;
    }

    if (opts.broadcastChannel !== false) {
      if (opts.broadcastChannel && typeof opts.broadcastChannel === 'object') {
        this.channel = opts.broadcastChannel;
      } else if (typeof BroadcastChannel === 'function') {
        try {
          this.channel = new BroadcastChannel('gerry-inspector');
        } catch {
          this.channel = null;
        }
      }
      if (this.channel) {
        this.channel.onmessage = (event: MessageEvent<unknown>) => {
          void this.handleChannelMessage(event.data);
        };
      }
    }
  }

  public get isDisposed(): boolean {
    return this.disposed;
  }

  public snapshot(): EngineInspectorSnapshot {
    const dbg = this.opts.getDebugState();
    return {
      timestampMs: Date.now(),
      hostMode: this.opts.hostMode,
      backend: this.opts.getBackend(),
      simdTier: this.opts.getSimdTier(),
      paused: this.opts.isPaused(),
      hudEnabled: this.opts.isHudEnabled(),
      debug: {
        collisionDebug: dbg.collisionDebug,
        navDebug:
          typeof dbg.navDebug === 'boolean' ? dbg.navDebug : { ...dbg.navDebug },
        debugDraw: { ...dbg.debugDraw },
        ...(dbg.overlaysSuppressed !== undefined
          ? { overlaysSuppressed: dbg.overlaysSuppressed }
          : {}),
      },
      look: this.getLook(),
      metrics: this.opts.probe.metrics,
      navSnapshot: this.opts.probe.navSnapshot,
      aiSnapshot: this.opts.probe.aiSnapshot,
      uiState: new Float32Array(this.opts.probe.uiState),
    };
  }

  public subscribe(
    listener: EngineInspectorListener,
    options?: EngineInspectorSubscribeOptions,
  ): () => void {
    if (this.disposed) {
      return () => {};
    }
    this.listeners.add(listener);
    if (options?.intervalMs !== undefined && options.intervalMs > 0) {
      this.intervalListeners.set(listener, options.intervalMs);
      this.reconcilePollTimer();
    }
    if (options?.immediate) {
      listener(this.snapshot());
    }
    return () => {
      this.listeners.delete(listener);
      if (this.intervalListeners.delete(listener)) {
        this.reconcilePollTimer();
      }
    };
  }

  public notify(): void {
    if (this.disposed || this.suppressNotifyDepth > 0) return;
    if (this.listeners.size === 0 && !this.channel) return;
    const snap = this.snapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
    if (this.channel) {
      this.postToChannel({
        type: 'INSPECTOR_SNAPSHOT',
        snapshot: serializeSnapshotForBroadcast(snap),
      });
    }
  }

  private runMutatingControl(fn: () => void): void {
    if (this.disposed) return;
    this.suppressNotifyDepth += 1;
    try {
      fn();
    } finally {
      this.suppressNotifyDepth -= 1;
    }
    if (this.suppressNotifyDepth === 0) {
      this.notify();
    }
  }

  public async requestMetrics(timeoutMs?: number): Promise<EngineRuntimeMetrics> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    const res = await this.opts.requestMetrics(timeoutMs);
    this.notify();
    return res;
  }

  public async requestNavSnapshot(timeoutMs?: number): Promise<EngineNavSnapshot> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    const res = await this.opts.requestNavSnapshot(timeoutMs);
    this.notify();
    return res;
  }

  public async requestAiSnapshot(timeoutMs?: number): Promise<EngineAiSnapshot> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    const res = await this.opts.requestAiSnapshot(timeoutMs);
    this.notify();
    return res;
  }

  public setPaused(paused: boolean): void {
    this.runMutatingControl(() => this.opts.setPaused(paused));
  }

  public setDebugDraw(enabled: boolean, categoryMask?: number): void {
    this.runMutatingControl(() => this.opts.setDebugDraw(enabled, categoryMask));
  }

  public setNavDebug(config: boolean | NavDebugLayerOptions): void {
    this.runMutatingControl(() => this.opts.setNavDebug(config));
  }

  public setCollisionDebug(enabled: boolean): void {
    this.runMutatingControl(() => this.opts.setCollisionDebug(enabled));
  }

  public setBusGain(busId: number, linearGain: number): void {
    this.runMutatingControl(() => this.opts.setBusGain(busId, linearGain));
  }

  public setGtaoEnabled(enabled: boolean): void {
    this.runMutatingControl(() => {
      this.opts.setGtaoEnabled?.(enabled);
      if (!this.opts.getLook) {
        this.cachedLook = resolveLookDev(
          { post: { gtao: { enabled: Boolean(enabled) } } },
          this.cachedLook,
        );
      }
    });
  }

  public getLook(): LookDevConfig {
    if (this.opts.getLook) {
      this.cachedLook = this.opts.getLook();
    }
    return this.cachedLook;
  }

  public setLook(patch: LookDevPatch | LookPresetName): LookDevConfig {
    if (this.disposed) {
      return this.cachedLook;
    }
    const patchObj: LookDevPatch = typeof patch === 'string' ? { preset: patch } : patch;
    let nextLook: LookDevConfig | undefined;
    this.runMutatingControl(() => {
      if (this.opts.setLook) {
        const ret = this.opts.setLook(patchObj);
        if (ret) nextLook = ret;
      } else {
        nextLook = resolveLookDev(patchObj, this.cachedLook);
      }
    });
    this.cachedLook =
      nextLook ??
      this.opts.getLook?.() ??
      resolveLookDev(patchObj, this.cachedLook);
    return this.cachedLook;
  }

  public applyLookPreset(preset: LookPresetName): LookDevConfig {
    if (this.disposed) {
      return this.cachedLook;
    }
    let nextLook: LookDevConfig | undefined;
    this.runMutatingControl(() => {
      if (this.opts.applyLookPreset) {
        const ret = this.opts.applyLookPreset(preset);
        if (ret) nextLook = ret;
      } else if (this.opts.setLook) {
        const ret = this.opts.setLook({ preset });
        if (ret) nextLook = ret;
      } else {
        nextLook = resolveLookDev({ preset }, this.cachedLook);
      }
    });
    this.cachedLook =
      nextLook ??
      this.opts.getLook?.() ??
      resolveLookDev({ preset }, this.cachedLook);
    return this.cachedLook;
  }

  public async requestWorldStateHash(timeoutMs?: number): Promise<string> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (!this.opts.requestWorldStateHash) {
      return '0x0000000000000000';
    }
    return this.opts.requestWorldStateHash(timeoutMs);
  }

  public toggleHud(): void {
    this.runMutatingControl(() => this.opts.toggleHud());
  }

  public async stepTicks(n: number): Promise<StepTicksResult> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (!this.opts.stepTicks) {
      throw new Error('stepTicks() callback is not available on this runtime');
    }
    const result = await this.opts.stepTicks(n);
    if (this.suppressNotifyDepth === 0) {
      this.notify();
    }
    return result;
  }

  public injectInput(frame: InspectorInputInjection | null): void {
    this.runMutatingControl(() => this.opts.injectInput?.(frame));
  }

  public setCameraPose(
    pos: readonly [number, number, number] | null,
    targetOrQuat?:
      | readonly [number, number, number]
      | readonly [number, number, number, number],
  ): void {
    this.runMutatingControl(() => this.opts.setCameraPose?.(pos, targetOrQuat));
  }

  public clearCameraPose(): void {
    this.runMutatingControl(() => this.opts.setCameraPose?.(null));
  }

  public setOverlaysVisible(opts: RendererOverlaysVisibility): void {
    this.runMutatingControl(() => this.opts.setOverlaysVisible?.(opts));
  }

  public async projectWorldAabb(
    min: readonly [number, number, number],
    max: readonly [number, number, number],
  ): Promise<ProjectWorldAabbResult> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (this.opts.projectWorldAabb) {
      return this.opts.projectWorldAabb(min, max);
    }
    if (this.opts.probe.projectWorldAabb) {
      return this.opts.probe.projectWorldAabb(min, max);
    }
    throw new Error('projectWorldAabb() is not available on this runtime');
  }

  public async queryPhysics(
    req: InspectPhysicsQueryRequest,
  ): Promise<InspectPhysicsQueryResult> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (this.opts.executeInspectQuery) {
      return this.opts.executeInspectQuery<InspectPhysicsQueryResult>({
        type: 'physics',
        request: req,
      });
    }
    if (this.opts.probe.queryPhysics) {
      return this.opts.probe.queryPhysics(req);
    }
    throw new Error('queryPhysics() is not available on this runtime');
  }

  public async navQuery(
    from: readonly [number, number] | readonly [number, number, number],
    to: readonly [number, number] | readonly [number, number, number],
    slot?: number,
  ): Promise<InspectNavQueryResult> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (this.opts.executeInspectQuery) {
      return this.opts.executeInspectQuery<InspectNavQueryResult>({
        type: 'nav',
        from,
        to,
        ...(slot !== undefined ? { slot } : {}),
      });
    }
    if (this.opts.probe.navQuery) {
      return this.opts.probe.navQuery(from, to, slot);
    }
    throw new Error('navQuery() is not available on this runtime');
  }

  public async charState(entity: number): Promise<InspectCharStateResult> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (this.opts.executeInspectQuery) {
      return this.opts.executeInspectQuery<InspectCharStateResult>({
        type: 'charState',
        entity,
      });
    }
    if (this.opts.probe.charState) {
      return this.opts.probe.charState(entity);
    }
    throw new Error('charState() is not available on this runtime');
  }

  public async readDebugDraw(): Promise<InspectDebugDrawResult> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (this.opts.executeInspectQuery) {
      return this.opts.executeInspectQuery<InspectDebugDrawResult>({ type: 'debugDraw' });
    }
    if (this.opts.probe.readDebugDraw) {
      return this.opts.probe.readDebugDraw();
    }
    throw new Error('readDebugDraw() is not available on this runtime');
  }

  public async readRecentEvents(): Promise<InspectEventsResult> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (this.opts.executeInspectQuery) {
      return this.opts.executeInspectQuery<InspectEventsResult>({ type: 'events' });
    }
    if (this.opts.probe.readRecentEvents) {
      return this.opts.probe.readRecentEvents();
    }
    throw new Error('readRecentEvents() is not available on this runtime');
  }

  public async staticColliders(): Promise<InspectStaticCollidersResult> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (this.opts.executeInspectQuery) {
      return this.opts.executeInspectQuery<InspectStaticCollidersResult>({
        type: 'staticColliders',
      });
    }
    throw new Error('staticColliders() is not available on this runtime');
  }

  public sendGameCommand(name: string, payload?: unknown): void {
    if (this.disposed) return;
    if (!this.opts.sendGameCommand) {
      throw new Error('sendGameCommand() is not available on this runtime');
    }
    this.opts.sendGameCommand(name, payload);
  }

  public async callGameRpc<T = unknown>(
    name: string,
    payload?: unknown,
    timeoutMs?: number,
  ): Promise<T> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (!this.opts.callGameRpc) {
      throw new Error('callGameRpc() is not available on this runtime');
    }
    return this.opts.callGameRpc<T>(name, payload, timeoutMs);
  }

  public async audioTelemetry(voiceId = 0): Promise<EngineInspectorAudioTelemetry> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (this.opts.audioTelemetry) {
      return this.opts.audioTelemetry(voiceId);
    }
    const voiceOcclusion = await Promise.resolve(this.opts.probe.voiceOcclusion(voiceId));
    return {
      available: false,
      contextState: 'unavailable',
      telemetry: null,
      slabStats: null,
      voiceId: voiceId >>> 0,
      voiceOcclusion,
    };
  }

  public async resumeAudio(): Promise<void> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (!this.opts.resumeAudio) {
      throw new Error('resumeAudio() is not available on this runtime');
    }
    await this.opts.resumeAudio();
  }

  public async flushGpuWork(): Promise<void> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (!this.opts.flushGpuWork) {
      throw new Error('flushGpuWork() is not available on this runtime');
    }
    await this.opts.flushGpuWork();
  }

  public async executeInspectQuery<T = unknown>(
    query: InspectSimQuery,
    timeoutMs?: number,
  ): Promise<T> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (!this.opts.executeInspectQuery) {
      throw new Error('executeInspectQuery() is not available on this runtime');
    }
    return timeoutMs !== undefined
      ? await this.opts.executeInspectQuery<T>(query, timeoutMs)
      : await this.opts.executeInspectQuery<T>(query);
  }

  public async entityPoses(
    entityIds: readonly number[],
  ): Promise<EngineEntityPoseRecord[]> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (this.opts.entityPoses) {
      return this.opts.entityPoses(entityIds);
    }
    return this.opts.probe.entityPoses(entityIds);
  }

  public setCameraProjection(
    mode: CameraProjectionMode,
    options?: CameraProjectionOptions,
  ): void {
    this.runMutatingControl(() => {
      this.opts.setCameraProjection?.(mode, options);
    });
  }

  public async setVisualDebugMode(
    mode: VisualDebugMode | null,
    options?: VisualDebugOptions,
  ): Promise<VisualProofCapabilityResult> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (!this.opts.setVisualDebugMode) {
      return {
        supported: false,
        mode: mode ?? 'pbr',
        reason: 'setVisualDebugMode() is not available on this runtime',
        drawCallsAdded: 0,
      };
    }
    const result = await this.opts.setVisualDebugMode(mode, options);
    if (this.suppressNotifyDepth === 0) {
      this.notify();
    }
    return result;
  }

  public async exportBugReport(): Promise<GerryBugReportV1> {
    if (this.disposed) {
      throw new Error('EngineInspectorController has been disposed');
    }
    if (!this.opts.exportBugReport) {
      throw new Error('exportBugReport() is not available on this runtime');
    }
    return this.opts.exportBugReport();
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.listeners.clear();
    this.intervalListeners.clear();
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
      this.pollIntervalMs = 0;
    }
    if (this.channel) {
      this.channel.onmessage = null;
      try {
        this.channel.close();
      } catch {
        // Ignore channel close errors on already-closed ports
      }
      this.channel = null;
    }
    if (this.winHost && this.winHost.__GERRY_INSPECTOR__ === this) {
      delete this.winHost.__GERRY_INSPECTOR__;
    }
  }

  private reconcilePollTimer(): void {
    if (this.disposed || this.intervalListeners.size === 0) {
      if (this.pollTimer !== null) {
        clearInterval(this.pollTimer);
        this.pollTimer = null;
        this.pollIntervalMs = 0;
      }
      return;
    }
    let minInterval = Infinity;
    for (const ms of this.intervalListeners.values()) {
      if (ms < minInterval) minInterval = ms;
    }
    const targetMs = Math.max(16, Math.round(minInterval));
    if (this.pollTimer !== null && this.pollIntervalMs === targetMs) {
      return;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
    }
    this.pollIntervalMs = targetMs;
    this.pollTimer = setInterval(() => {
      if (!this.disposed) {
        this.notify();
      }
    }, targetMs);
  }

  private postToChannel(payload: unknown): void {
    if (!this.channel || this.disposed) return;
    try {
      this.channel.postMessage(payload);
    } catch {
      // Ignore closed/uncloneable channel errors
    }
  }

  private async handleChannelMessage(raw: unknown): Promise<void> {
    if (this.disposed || !raw || typeof raw !== 'object') return;
    let msg: Record<string, unknown>;
    try {
      assertNoPrototypePollution(raw, 'BroadcastChannel');
      msg = raw as Record<string, unknown>;
    } catch (err) {
      this.postToChannel({
        type: 'INSPECTOR_ERROR',
        message: err instanceof Error ? err.message : String(err),
      });
      return;
    }
    const type = msg.type;
    const requestId = msg.requestId;

    try {
      switch (type) {
        case 'INSPECTOR_GET_SNAPSHOT': {
          this.postToChannel({
            type: 'INSPECTOR_SNAPSHOT',
            ...(requestId !== undefined ? { requestId } : {}),
            snapshot: serializeSnapshotForBroadcast(this.snapshot()),
          });
          break;
        }
        case 'INSPECTOR_REQUEST_METRICS': {
          const metrics = await this.requestMetrics(
            typeof msg.timeoutMs === 'number' ? msg.timeoutMs : undefined,
          );
          this.postToChannel({
            type: 'INSPECTOR_METRICS',
            ...(requestId !== undefined ? { requestId } : {}),
            metrics,
          });
          break;
        }
        case 'INSPECTOR_REQUEST_NAV_SNAPSHOT': {
          const navSnapshot = await this.requestNavSnapshot(
            typeof msg.timeoutMs === 'number' ? msg.timeoutMs : undefined,
          );
          this.postToChannel({
            type: 'INSPECTOR_NAV_SNAPSHOT',
            ...(requestId !== undefined ? { requestId } : {}),
            navSnapshot,
          });
          break;
        }
        case 'INSPECTOR_REQUEST_AI_SNAPSHOT': {
          const aiSnapshot = await this.requestAiSnapshot(
            typeof msg.timeoutMs === 'number' ? msg.timeoutMs : undefined,
          );
          this.postToChannel({
            type: 'INSPECTOR_AI_SNAPSHOT',
            ...(requestId !== undefined ? { requestId } : {}),
            aiSnapshot,
          });
          break;
        }
        case 'INSPECTOR_REQUEST_WORLD_STATE_HASH': {
          const hash = await this.requestWorldStateHash(
            typeof msg.timeoutMs === 'number' ? msg.timeoutMs : undefined,
          );
          this.postToChannel({
            type: 'INSPECTOR_WORLD_STATE_HASH',
            ...(requestId !== undefined ? { requestId } : {}),
            hash,
          });
          break;
        }
        case 'SET_GTAO_ENABLED':
          this.setGtaoEnabled(Boolean(msg.enabled));
          break;
        case 'INSPECTOR_SET_LOOK': {
          const rawPatch = msg.patch ?? msg.look;
          if (
            !rawPatch ||
            (typeof rawPatch !== 'object' && typeof rawPatch !== 'string')
          ) {
            throw new Error(
              'INSPECTOR_SET_LOOK requires a LookDevPatch object or preset name',
            );
          }
          const config = this.setLook(rawPatch as LookDevPatch | LookPresetName);
          if (requestId !== undefined) {
            this.postToChannel({
              type: 'INSPECTOR_LOOK_STATE',
              requestId,
              config,
            });
          }
          break;
        }
        case 'INSPECTOR_APPLY_LOOK_PRESET': {
          if (!isLookPresetName(msg.preset)) {
            throw new Error(`Invalid Look-Dev preset '${String(msg.preset)}'`);
          }
          const config = this.applyLookPreset(msg.preset);
          if (requestId !== undefined) {
            this.postToChannel({
              type: 'INSPECTOR_LOOK_STATE',
              requestId,
              config,
            });
          }
          break;
        }
        case 'INSPECTOR_GET_LOOK': {
          const config = this.getLook();
          this.postToChannel({
            type: 'INSPECTOR_LOOK_STATE',
            ...(requestId !== undefined ? { requestId } : {}),
            config,
          });
          break;
        }
        case 'SET_PAUSED':
          this.setPaused(Boolean(msg.paused));
          break;
        case 'SET_DEBUG_DRAW':
          this.setDebugDraw(
            Boolean(msg.enabled),
            typeof msg.categoryMask === 'number' ? msg.categoryMask : undefined,
          );
          break;
        case 'SET_NAV_DEBUG':
          this.setNavDebug(
            (msg.config as boolean | NavDebugLayerOptions | undefined) ??
              Boolean(msg.enabled),
          );
          break;
        case 'SET_COLLISION_DEBUG':
          this.setCollisionDebug(Boolean(msg.enabled));
          break;
        case 'SET_BUS_GAIN':
          if (typeof msg.busId === 'number' && typeof msg.linearGain === 'number') {
            this.setBusGain(msg.busId, msg.linearGain);
          }
          break;
        case 'TOGGLE_HUD':
          this.toggleHud();
          break;
        case 'INSPECTOR_STEP_TICKS': {
          const result = await this.stepTicks(
            typeof msg.ticks === 'number' ? msg.ticks : 1,
          );
          this.postToChannel({
            type: 'INSPECTOR_STEP_TICKS_DONE',
            ...(requestId !== undefined ? { requestId } : {}),
            result,
          });
          break;
        }
        case 'INSPECTOR_INJECT_INPUT':
          this.injectInput(
            (msg.frame as InspectorInputInjection | null | undefined) ?? null,
          );
          break;
        case 'INSPECTOR_SET_CAMERA_POSE':
          this.setCameraPose(
            (msg.pos as readonly [number, number, number] | null | undefined) ?? null,
            msg.targetOrQuat as
              | readonly [number, number, number]
              | readonly [number, number, number, number]
              | undefined,
          );
          break;
        case 'INSPECTOR_CLEAR_CAMERA_POSE':
          this.clearCameraPose();
          break;
        case 'INSPECTOR_SET_OVERLAYS_VISIBLE':
          this.setOverlaysVisible({
            ...(msg.hud !== undefined ? { hud: Boolean(msg.hud) } : {}),
            ...(msg.debug !== undefined ? { debug: Boolean(msg.debug) } : {}),
          });
          break;
        case 'INSPECTOR_PROJECT_WORLD_AABB': {
          const result = await this.projectWorldAabb(
            msg.min as readonly [number, number, number],
            msg.max as readonly [number, number, number],
          );
          this.postToChannel({
            type: 'INSPECTOR_PROJECT_WORLD_AABB_RESULT',
            ...(requestId !== undefined ? { requestId } : {}),
            result,
          });
          break;
        }
        case 'INSPECTOR_QUERY_PHYSICS': {
          const data = await this.queryPhysics(msg.request as InspectPhysicsQueryRequest);
          this.postToChannel({
            type: 'INSPECTOR_PHYSICS_RESULT',
            ...(requestId !== undefined ? { requestId } : {}),
            data,
          });
          break;
        }
        case 'INSPECTOR_NAV_QUERY': {
          const data = await this.navQuery(
            msg.from as readonly [number, number] | readonly [number, number, number],
            msg.to as readonly [number, number] | readonly [number, number, number],
            typeof msg.slot === 'number' ? msg.slot : undefined,
          );
          this.postToChannel({
            type: 'INSPECTOR_NAV_RESULT',
            ...(requestId !== undefined ? { requestId } : {}),
            data,
          });
          break;
        }
        case 'INSPECTOR_CHAR_STATE': {
          const data = await this.charState(Number(msg.entity ?? 0));
          this.postToChannel({
            type: 'INSPECTOR_CHAR_STATE_RESULT',
            ...(requestId !== undefined ? { requestId } : {}),
            data,
          });
          break;
        }
        case 'INSPECTOR_READ_DEBUG_DRAW': {
          const data = await this.readDebugDraw();
          this.postToChannel({
            type: 'INSPECTOR_DEBUG_DRAW_RESULT',
            ...(requestId !== undefined ? { requestId } : {}),
            data,
          });
          break;
        }
        case 'INSPECTOR_READ_RECENT_EVENTS': {
          const data = await this.readRecentEvents();
          this.postToChannel({
            type: 'INSPECTOR_EVENTS_RESULT',
            ...(requestId !== undefined ? { requestId } : {}),
            data,
          });
          break;
        }
        case 'INSPECTOR_STATIC_COLLIDERS': {
          const data = await this.staticColliders();
          this.postToChannel({
            type: 'INSPECTOR_STATIC_COLLIDERS_RESULT',
            ...(requestId !== undefined ? { requestId } : {}),
            data,
          });
          break;
        }
        case 'INSPECTOR_SIM_QUERY': {
          if (!this.opts.executeInspectQuery) {
            throw new Error('executeInspectQuery() is not available on this runtime');
          }
          const query = msg.query as InspectSimQuery;
          const data =
            typeof msg.timeoutMs === 'number'
              ? await this.opts.executeInspectQuery(query, msg.timeoutMs)
              : await this.opts.executeInspectQuery(query);
          this.postToChannel({
            type: 'INSPECTOR_SIM_RESULT',
            ...(requestId !== undefined ? { requestId } : {}),
            data,
          });
          break;
        }
        case 'INSPECTOR_SEND_GAME_COMMAND':
          this.sendGameCommand(String(msg.name ?? ''), msg.payload);
          break;
        case 'INSPECTOR_CALL_GAME_RPC': {
          const result = await this.callGameRpc(
            String(msg.name ?? ''),
            msg.payload,
            typeof msg.timeoutMs === 'number' ? msg.timeoutMs : undefined,
          );
          this.postToChannel({
            type: 'INSPECTOR_GAME_RPC_RESULT',
            ...(requestId !== undefined ? { requestId } : {}),
            result,
          });
          break;
        }
        case 'INSPECTOR_AUDIO_TELEMETRY': {
          const data = await this.audioTelemetry(
            typeof msg.voiceId === 'number' ? msg.voiceId : 0,
          );
          this.postToChannel({
            type: 'INSPECTOR_AUDIO_TELEMETRY_RESULT',
            ...(requestId !== undefined ? { requestId } : {}),
            data,
          });
          break;
        }
        case 'INSPECTOR_RESUME_AUDIO': {
          await this.resumeAudio();
          this.postToChannel({
            type: 'INSPECTOR_RESUME_AUDIO_DONE',
            ...(requestId !== undefined ? { requestId } : {}),
          });
          break;
        }
        case 'INSPECTOR_FLUSH_GPU_WORK': {
          await this.flushGpuWork();
          this.postToChannel({
            type: 'INSPECTOR_FLUSH_GPU_WORK_DONE',
            ...(requestId !== undefined ? { requestId } : {}),
          });
          break;
        }
        case 'INSPECTOR_ENTITY_POSES': {
          const poses = await this.entityPoses(
            Array.isArray(msg.entityIds) ? (msg.entityIds as number[]) : [],
          );
          this.postToChannel({
            type: 'INSPECTOR_ENTITY_POSES_RESULT',
            ...(requestId !== undefined ? { requestId } : {}),
            poses,
          });
          break;
        }
        case 'INSPECTOR_SET_CAMERA_PROJECTION':
          this.setCameraProjection(
            msg.mode === 'orthographic' ? 'orthographic' : 'perspective',
            msg.options as CameraProjectionOptions | undefined,
          );
          break;
        case 'INSPECTOR_SET_VISUAL_DEBUG_MODE': {
          const result = await this.setVisualDebugMode(
            (msg.mode as VisualDebugMode | null | undefined) ?? null,
            msg.options as VisualDebugOptions | undefined,
          );
          this.postToChannel({
            type: 'INSPECTOR_VISUAL_DEBUG_MODE_RESULT',
            ...(requestId !== undefined ? { requestId } : {}),
            result,
          });
          break;
        }
        case 'INSPECTOR_EXPORT_BUG_REPORT': {
          const report = await this.exportBugReport();
          this.postToChannel({
            type: 'INSPECTOR_BUG_REPORT',
            ...(requestId !== undefined ? { requestId } : {}),
            report,
          });
          break;
        }
      }
    } catch (err) {
      this.postToChannel({
        type: 'INSPECTOR_ERROR',
        ...(requestId !== undefined ? { requestId } : {}),
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
