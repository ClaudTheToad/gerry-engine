import type { NavDebugLayerOptions, RenderBackendKind } from '@gerry-engine/renderer-webgpu';
import type {
  EngineAiSnapshot,
  EngineHostMode,
  EngineNavSnapshot,
  EngineRuntimeMetrics,
  EngineSimdTier,
  EngineStateProbe,
} from './types';

export interface EngineInspectorDebugState {
  readonly collisionDebug: boolean;
  readonly navDebug: NavDebugLayerOptions | boolean;
  readonly debugDraw: {
    readonly enabled: boolean;
    readonly categoryMask?: number;
  };
}

export interface EngineInspectorSnapshot {
  readonly timestampMs: number;
  readonly hostMode: EngineHostMode;
  readonly backend: RenderBackendKind;
  readonly simdTier: EngineSimdTier;
  readonly paused: boolean;
  readonly hudEnabled: boolean;
  readonly debug: EngineInspectorDebugState;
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
  readonly setBusGain: (busId: number, linearGain: number) => void;
  readonly toggleHud: () => void;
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
      },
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
    this.runMutatingControl(() => this.opts.setGtaoEnabled?.(enabled));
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
    const msg = raw as Record<string, unknown>;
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
