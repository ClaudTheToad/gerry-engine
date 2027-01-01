import * as THREE from 'three';
import type { Node, WebGPURenderer } from 'three/webgpu';
import {
  createDummyDepthTexture,
  createVfxFlipbookAtlasTexture,
  VFX_ATLAS_SIZE,
} from './vfx-atlas.js';
import { VfxParticlesCpu } from './vfx-particles-cpu.js';
import {
  VFX_GPU_DEFAULT_CAPACITY,
  VfxParticlesGpu,
} from './vfx-particles-gpu.js';
import {
  VfxRibbons,
  VFX_RIBBON_DEFAULT_MAX_POINTS,
  VFX_RIBBON_DEFAULT_MAX_TRAILS,
} from './vfx-ribbons.js';
import {
  resolveVfxBurstDefaults,
  type VfxBurstOptions,
  type VfxEmitterOptions,
  type VfxResolvedBurstParams,
  type VfxStats,
  type VfxSystemConfig,
  type VfxTrailOptions,
} from './vfx-types.js';

interface ActiveEmitterState {
  readonly id: number;
  base: VfxResolvedBurstParams;
  rate: number;
  duration: number;
  enabled: boolean;
  elapsed: number;
  accumulator: number;
  emitStepCounter: number;
}

function safeFinite(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function detectRendererIsWebGPU(renderer: WebGPURenderer | null | undefined): boolean | null {
  if (!renderer || typeof renderer !== 'object') return null;
  const r = renderer as unknown as {
    backend?: { isWebGPUBackend?: boolean; isWebGLBackend?: boolean };
    compute?: unknown;
  };
  if (r.backend && typeof r.backend === 'object') {
    return r.backend.isWebGPUBackend === true;
  }
  if (typeof r.compute === 'function') {
    return true;
  }
  return false;
}

/**
 * Unified Dual-Tier VFX Facade (`E1`–`E4`):
 * - **Strict Lazy Initialization**: `0` GPU buffers/textures/materials/compute nodes until first
 *   `burst`, `spawnEmitter`, or `spawnTrail` call (`attach(scene)` alone allocates nothing).
 * - **Automatic Backend Selection**: uses WebGPU Compute `vec4` SoA + Indirect Instancing on WebGPU,
 *   and zero-alloc CPU SoA `InstancedBufferGeometry` on WebGL 2 / mobile (`preferCompute: false`).
 * - **E3 Soft Depth Demand**: `wantsSoftDepth` flips `true <-> false` dynamically as soft particles or
 *   soft ribbons exist so `EngineRenderer` / `EnginePostPipeline` can avoid opaque depth prepass cost
 *   when no soft VFX are active.
 */
export class VfxSystem {
  public readonly group = new THREE.Group();

  private readonly config: VfxSystemConfig;
  private readonly externalAtlasTexture: THREE.DataTexture | null;

  private attachedScene: THREE.Scene | null = null;
  private detectedIsWebGPU: boolean | null;
  private activeBackendKind: 'webgpu-compute' | 'cpu-soa';

  private sharedAtlasTexture: THREE.DataTexture | null = null;
  private sharedDummyDepthTexture: THREE.DataTexture | null = null;
  private gpuParticles: VfxParticlesGpu | null = null;
  private cpuParticles: VfxParticlesCpu | null = null;
  private ribbons: VfxRibbons | null = null;

  private softDepthNode: Node | null = null;
  private initialized = false;
  private disposed = false;

  private nextHandleId = 1;
  private readonly emitters = new Map<number, ActiveEmitterState>();
  private readonly pendingBursts: Array<{
    readonly params: VfxResolvedBurstParams;
    readonly seedOffset: number;
  }> = [];
  private pendingBurstSeedSeq = 0;

  constructor(config?: VfxSystemConfig) {
    this.config = config ?? {};
    this.externalAtlasTexture = config?.atlasTexture ?? null;
    this.detectedIsWebGPU =
      config?.preferCompute === false
        ? false
        : config?.isWebGPU !== undefined
          ? Boolean(config.isWebGPU)
          : null;
    this.activeBackendKind = this.detectedIsWebGPU === true ? 'webgpu-compute' : 'cpu-soa';
    this.group.name = 'VfxSystemGroup';
  }

  public get backend(): 'webgpu-compute' | 'cpu-soa' {
    return this.activeBackendKind;
  }

  public get isInitialized(): boolean {
    return this.initialized;
  }

  public get wantsSoftDepth(): boolean {
    if (this.gpuParticles?.wantsSoftDepth) return true;
    if (this.cpuParticles?.wantsSoftDepth) return true;
    if (this.ribbons?.wantsSoftDepth) return true;
    for (let i = 0; i < this.pendingBursts.length; i++) {
      if (this.pendingBursts[i]!.params.softness > 0) return true;
    }
    for (const emitter of this.emitters.values()) {
      if (emitter.enabled && emitter.base.softness > 0) return true;
    }
    return false;
  }

  public getVfxGpuBackend(): VfxParticlesGpu | null {
    return this.gpuParticles;
  }

  public getVfxCpuBackend(): VfxParticlesCpu | null {
    return this.cpuParticles;
  }

  public getRibbons(): VfxRibbons | null {
    return this.ribbons;
  }

  /**
   * Stores the target `THREE.Scene` without allocating any GPU resources until the first VFX spawn.
   */
  public attach(scene: THREE.Scene): void {
    this.attachedScene = scene;
    if (this.initialized && this.group.parent !== scene) {
      scene.add(this.group);
    }
  }

  public detach(): void {
    if (this.group.parent) {
      this.group.parent.remove(this.group);
    }
    this.attachedScene = null;
  }

  public setRenderer(renderer: WebGPURenderer | null): void {
    if (this.initialized || this.config.preferCompute === false) return;
    const detected = detectRendererIsWebGPU(renderer);
    if (detected !== null) {
      this.detectedIsWebGPU = detected;
      this.activeBackendKind = detected ? 'webgpu-compute' : 'cpu-soa';
    }
  }

  public setSoftDepthNode(node: Node | null): void {
    if (this.softDepthNode === node) return;
    this.softDepthNode = node;
    this.gpuParticles?.setSoftDepthNode(node);
    this.cpuParticles?.setSoftDepthNode(node);
    this.ribbons?.setSoftDepthNode(node);
  }

  private ensureSharedTextures(): void {
    if (!this.sharedAtlasTexture) {
      this.sharedAtlasTexture = this.externalAtlasTexture ?? createVfxFlipbookAtlasTexture();
    }
    if (!this.sharedDummyDepthTexture) {
      this.sharedDummyDepthTexture = createDummyDepthTexture();
    }
    if (this.attachedScene && this.group.parent !== this.attachedScene) {
      this.attachedScene.add(this.group);
    }
  }

  private ensureParticlesInitialized(useGpu: boolean): VfxParticlesGpu | VfxParticlesCpu {
    this.ensureSharedTextures();
    this.activeBackendKind = useGpu ? 'webgpu-compute' : 'cpu-soa';

    if (useGpu) {
      if (!this.gpuParticles) {
        this.gpuParticles = new VfxParticlesGpu({
          maxParticles: this.config.maxParticles ?? VFX_GPU_DEFAULT_CAPACITY,
          maxSpawnsPerFrame: this.config.maxSpawnsPerFrame,
          atlasTexture: this.sharedAtlasTexture,
          dummyDepthTexture: this.sharedDummyDepthTexture,
          softDepthNode: this.softDepthNode,
        });
        this.gpuParticles.ensureInitialized(null);
        this.group.add(this.gpuParticles.group);
      }
      this.initialized = true;
      return this.gpuParticles;
    }

    if (!this.cpuParticles) {
      this.cpuParticles = new VfxParticlesCpu({
        maxParticles: this.config.maxCpuParticles ?? this.config.maxParticles,
        atlasTexture: this.sharedAtlasTexture,
        dummyDepthTexture: this.sharedDummyDepthTexture,
        softDepthNode: this.softDepthNode,
      });
      this.cpuParticles.ensureInitialized(null);
      this.group.add(this.cpuParticles.group);
    }

    this.initialized = true;
    return this.cpuParticles;
  }

  private ensureRibbonsInitialized(): VfxRibbons {
    this.ensureSharedTextures();
    if (!this.ribbons) {
      this.ribbons = new VfxRibbons({
        maxTrails: this.config.maxTrails ?? VFX_RIBBON_DEFAULT_MAX_TRAILS,
        maxTrailPoints: this.config.maxTrailPoints ?? VFX_RIBBON_DEFAULT_MAX_POINTS,
        dummyDepthTexture: this.sharedDummyDepthTexture,
        softDepthNode: this.softDepthNode,
      });
      this.ribbons.ensureInitialized(null);
      this.group.add(this.ribbons.group);
    }
    this.initialized = true;
    return this.ribbons;
  }

  private dispatchBurstToBackend(
    params: VfxResolvedBurstParams,
    seedOffset: number,
  ): number {
    if (this.activeBackendKind === 'webgpu-compute' && this.gpuParticles) {
      return this.gpuParticles.queueBurst(
        {
          preset: params.preset,
          position: params.position,
          velocity: params.velocity,
          count: params.count,
          seed: params.seed,
          blend: params.blend,
          lifeMin: params.lifeMin,
          lifeMax: params.lifeMax,
          speedMin: params.speedMin,
          speedMax: params.speedMax,
          spread: params.spread,
          spawnRadius: params.spawnRadius,
          sizeStart: params.sizeStart,
          sizeEnd: params.sizeEnd,
          sizeJitter: params.sizeJitter,
          gravity: params.gravity,
          drag: params.drag,
          rotationMin: params.rotationMin,
          rotationMax: params.rotationMax,
          spinMin: params.spinMin,
          spinMax: params.spinMax,
          softness: params.softness,
          frameStart: params.frameStart,
          frameCount: params.frameCount,
          colorStart: params.rgbaStart & 0xffffff,
          colorEnd: params.rgbaEnd & 0xffffff,
          alphaStart: ((params.rgbaStart >>> 24) & 0xff) / 255,
          alphaEnd: ((params.rgbaEnd >>> 24) & 0xff) / 255,
        },
        seedOffset,
      );
    }
    if (this.cpuParticles) {
      return this.cpuParticles.queueBurst(
        {
          preset: params.preset,
          position: params.position,
          velocity: params.velocity,
          count: params.count,
          seed: params.seed,
          blend: params.blend,
          lifeMin: params.lifeMin,
          lifeMax: params.lifeMax,
          speedMin: params.speedMin,
          speedMax: params.speedMax,
          spread: params.spread,
          spawnRadius: params.spawnRadius,
          sizeStart: params.sizeStart,
          sizeEnd: params.sizeEnd,
          sizeJitter: params.sizeJitter,
          gravity: params.gravity,
          drag: params.drag,
          rotationMin: params.rotationMin,
          rotationMax: params.rotationMax,
          spinMin: params.spinMin,
          spinMax: params.spinMax,
          softness: params.softness,
          frameStart: params.frameStart,
          frameCount: params.frameCount,
          colorStart: params.rgbaStart & 0xffffff,
          colorEnd: params.rgbaEnd & 0xffffff,
          alphaStart: ((params.rgbaStart >>> 24) & 0xff) / 255,
          alphaEnd: ((params.rgbaEnd >>> 24) & 0xff) / 255,
        },
        seedOffset,
      );
    }
    return 0;
  }

  private queueResolvedBurst(opts: VfxBurstOptions | undefined, seedOffset: number): number {
    const resolved = resolveVfxBurstDefaults(opts);
    if (resolved.count <= 0) return 0;

    if (this.gpuParticles) {
      return this.gpuParticles.queueBurst(opts, seedOffset);
    }
    if (this.cpuParticles) {
      return this.cpuParticles.queueBurst(opts, seedOffset);
    }
    if (this.detectedIsWebGPU !== null) {
      const target = this.ensureParticlesInitialized(this.detectedIsWebGPU);
      return target.queueBurst(opts, seedOffset);
    }

    // Backend not yet known (auto-detect mode prior to first update(dt, camera, renderer))
    this.pendingBursts.push({ params: resolved, seedOffset });
    return resolved.count;
  }

  public burst(opts?: VfxBurstOptions): number {
    if (this.disposed) return 0;
    const seq = (this.pendingBurstSeedSeq = (this.pendingBurstSeedSeq + 1) >>> 0);
    return this.queueResolvedBurst(opts, seq * 131);
  }

  public spawnEmitter(opts?: VfxEmitterOptions): number {
    const id = this.nextHandleId;
    this.nextHandleId += 1;
    return this.spawnEmitterWithId(id, opts);
  }

  public spawnEmitterWithId(id: number, opts?: VfxEmitterOptions): number {
    if (this.disposed) return -1;
    const safeId =
      Number.isFinite(id) && id > 0 ? Math.floor(id) : this.nextHandleId++;
    if (safeId >= this.nextHandleId) {
      this.nextHandleId = safeId + 1;
    }

    const base = resolveVfxBurstDefaults(opts);
    const rate = Math.max(0, safeFinite(opts?.rate, 24));
    const rawDuration = opts?.duration;
    const duration =
      rawDuration !== undefined && Number.isFinite(rawDuration) && rawDuration > 0
        ? rawDuration
        : Infinity;
    const enabled = opts?.enabled !== false;

    this.emitters.set(safeId, {
      id: safeId,
      base,
      rate,
      duration,
      enabled,
      elapsed: 0,
      accumulator: 0,
      emitStepCounter: 0,
    });

    if (this.detectedIsWebGPU !== null && !this.gpuParticles && !this.cpuParticles) {
      this.ensureParticlesInitialized(this.detectedIsWebGPU);
    }

    const burstOnStart = Math.max(0, Math.floor(safeFinite(opts?.burstOnStart, 0)));
    if (enabled && burstOnStart > 0) {
      this.queueResolvedBurst({ ...opts, count: burstOnStart }, safeId * 977);
    }

    return safeId;
  }

  public setEmitterPosition(id: number, x: number, y: number, z: number): boolean {
    const emitter = this.emitters.get(id);
    if (!emitter) return false;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
    emitter.base = {
      ...emitter.base,
      position: [x, y, z],
    };
    return true;
  }

  public stopEmitter(id: number): boolean {
    return this.emitters.delete(id);
  }

  public spawnTrail(opts?: VfxTrailOptions): number {
    const id = this.nextHandleId;
    this.nextHandleId += 1;
    return this.spawnTrailWithId(id, opts);
  }

  public spawnTrailWithId(id: number, opts?: VfxTrailOptions): number {
    if (this.disposed) return -1;
    const safeId =
      Number.isFinite(id) && id > 0 ? Math.floor(id) : this.nextHandleId++;
    if (safeId >= this.nextHandleId) {
      this.nextHandleId = safeId + 1;
    }
    const ribbons = this.ensureRibbonsInitialized();
    return ribbons.spawnTrailWithId(safeId, opts);
  }

  public pushTrailPoint(id: number, x: number, y: number, z: number): boolean {
    if (!this.ribbons || this.disposed) return false;
    return this.ribbons.pushTrailPoint(id, x, y, z);
  }

  public detachTrail(id: number): boolean {
    if (!this.ribbons || this.disposed) return false;
    return this.ribbons.detachTrail(id);
  }

  private drainPendingBursts(): void {
    if (this.pendingBursts.length === 0) return;
    for (let i = 0; i < this.pendingBursts.length; i++) {
      const item = this.pendingBursts[i]!;
      this.dispatchBurstToBackend(item.params, item.seedOffset);
    }
    this.pendingBursts.length = 0;
  }

  private emitFromResolvedParams(params: VfxResolvedBurstParams, count: number, seedOffset: number): void {
    if (count <= 0) return;
    const scaled: VfxResolvedBurstParams =
      params.count === count ? params : { ...params, count };
    this.dispatchBurstToBackend(scaled, seedOffset);
  }

  public update(
    dtSeconds: number,
    camera: THREE.Camera,
    renderer?: WebGPURenderer | null,
  ): VfxStats {
    if (this.disposed) {
      return this.getStats();
    }

    if (this.detectedIsWebGPU === null) {
      const detected = detectRendererIsWebGPU(renderer);
      if (detected !== null) {
        this.detectedIsWebGPU = detected;
        this.activeBackendKind = detected ? 'webgpu-compute' : 'cpu-soa';
      }
    }

    const hasPendingWork =
      this.pendingBursts.length > 0 ||
      this.emitters.size > 0 ||
      (this.ribbons?.activeTrails ?? 0) > 0;

    if (!this.initialized && !hasPendingWork) {
      return this.getStats();
    }

    if ((this.pendingBursts.length > 0 || this.emitters.size > 0) && !this.gpuParticles && !this.cpuParticles) {
      const useGpu =
        this.config.preferCompute === false
          ? false
          : this.detectedIsWebGPU ?? false;
      this.ensureParticlesInitialized(useGpu);
    }

    this.drainPendingBursts();

    const rawDt = Number.isFinite(dtSeconds) ? dtSeconds : 0;
    const dt = rawDt > 0 ? Math.min(rawDt, 0.1) : 0;

    if (dt > 0 && this.emitters.size > 0) {
      for (const [id, emitter] of this.emitters) {
        emitter.elapsed += dt;
        if (emitter.enabled && emitter.rate > 0) {
          emitter.accumulator += dt * emitter.rate;
          const emitCount = Math.floor(emitter.accumulator);
          if (emitCount > 0) {
            emitter.accumulator -= emitCount;
            emitter.emitStepCounter += 1;
            this.emitFromResolvedParams(
              emitter.base,
              emitCount,
              id * 1009 + emitter.emitStepCounter * 37,
            );
          }
        }
        if (Number.isFinite(emitter.duration) && emitter.elapsed >= emitter.duration) {
          this.emitters.delete(id);
        }
      }
    }

    if (this.gpuParticles) {
      this.gpuParticles.update(dt, camera, renderer ?? null);
    }
    if (this.cpuParticles) {
      this.cpuParticles.update(dt, camera);
    }
    if (this.ribbons) {
      this.ribbons.update(dt, camera);
    }

    return this.getStats();
  }

  public getVramBytes(): number {
    if (!this.initialized || this.disposed) return 0;
    let total = 0;
    if (this.sharedAtlasTexture && !this.externalAtlasTexture) {
      total += VFX_ATLAS_SIZE * VFX_ATLAS_SIZE * 4;
    }
    if (this.sharedDummyDepthTexture) {
      total += 4;
    }
    if (this.gpuParticles) total += this.gpuParticles.getVramBytes();
    if (this.cpuParticles) total += this.cpuParticles.getVramBytes();
    if (this.ribbons) total += this.ribbons.getVramBytes();
    return total;
  }

  public getStats(): VfxStats {
    const maxParticles = this.gpuParticles
      ? this.gpuParticles.maxParticles
      : this.cpuParticles
        ? this.cpuParticles.maxParticles
        : this.activeBackendKind === 'webgpu-compute'
          ? this.config.maxParticles ?? VFX_GPU_DEFAULT_CAPACITY
          : this.config.maxCpuParticles ?? this.config.maxParticles ?? 2048;

    const pendingCount = this.pendingBursts.reduce((acc, b) => acc + b.params.count, 0);
    const activeEstimate =
      (this.gpuParticles?.activeEstimate ?? 0) +
      (this.cpuParticles?.activeEstimate ?? 0) +
      pendingCount;

    return {
      backend: this.activeBackendKind,
      initialized: this.initialized,
      maxParticles,
      activeEstimate,
      activeEmitters: this.emitters.size,
      activeTrails: this.ribbons?.activeTrails ?? 0,
      wantsSoftDepth: this.wantsSoftDepth,
      vramBytes: this.getVramBytes(),
      computeDispatches: this.gpuParticles?.computeDispatches ?? 0,
    };
  }

  public clear(): void {
    this.emitters.clear();
    this.pendingBursts.length = 0;
    this.gpuParticles?.clear();
    this.cpuParticles?.clear();
    this.ribbons?.clear();
  }

  public dispose(): void {
    this.clear();
    this.detach();

    if (this.gpuParticles) {
      this.group.remove(this.gpuParticles.group);
      this.gpuParticles.dispose();
      this.gpuParticles = null;
    }
    if (this.cpuParticles) {
      this.group.remove(this.cpuParticles.group);
      this.cpuParticles.dispose();
      this.cpuParticles = null;
    }
    if (this.ribbons) {
      this.group.remove(this.ribbons.group);
      this.ribbons.dispose();
      this.ribbons = null;
    }

    if (this.sharedAtlasTexture && !this.externalAtlasTexture) {
      this.sharedAtlasTexture.dispose();
    }
    this.sharedAtlasTexture = null;

    this.sharedDummyDepthTexture?.dispose();
    this.sharedDummyDepthTexture = null;

    this.initialized = false;
    this.disposed = true;
  }
}
