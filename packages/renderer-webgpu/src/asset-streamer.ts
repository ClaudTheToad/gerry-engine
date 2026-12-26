import * as THREE from 'three';
import type { WebGPURenderer } from 'three/webgpu';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { KTX2Loader } from 'three/addons/loaders/KTX2Loader.js';
import { MeshoptDecoder } from 'meshoptimizer';
import basisWasmUrl from 'three/addons/libs/basis/basis_transcoder.wasm?url';
import basisWorkerUrl from './basis-transcoder.worker.ts?worker&url';
import { createFallbackMipTailTexture } from './procedural-pbr-assets.js';

export const BASIS_TRANSCODER_WORKER_URL: string = basisWorkerUrl;
export const BASIS_TRANSCODER_WASM_URL: string = basisWasmUrl;

const MATERIAL_TEXTURE_SLOTS = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'aoMap',
  'emissiveMap',
  'alphaMap',
  'bumpMap',
  'displacementMap',
  'lightMap',
  'envMap',
  'clearcoatMap',
  'clearcoatNormalMap',
  'clearcoatRoughnessMap',
  'sheenColorMap',
  'sheenRoughnessMap',
  'specularMap',
  'specularColorMap',
  'specularIntensityMap',
  'transmissionMap',
  'thicknessMap',
  'iridescenceMap',
  'iridescenceThicknessMap',
  'anisotropyMap',
] as const;

/**
 * Strict-CSP `KTX2Loader` subclass that spawns the static Vite ES module worker
 * (`basis-transcoder.worker.ts?worker&url`) with ZERO `URL.createObjectURL(new Blob(...))`
 * calls, preserving strict `worker-src 'self'` compliance while using Vite-bundled
 * `basis_transcoder.wasm` by default (`transcoderPath === ''`).
 */
export class CspSafeKTX2Loader extends KTX2Loader {
  public override init(): Promise<void> {
    if (!this.transcoderPending) {
      const binaryLoader = new THREE.FileLoader(this.manager);
      binaryLoader.setWithCredentials(this.withCredentials);
      binaryLoader.setResponseType('arraybuffer');

      let binaryPromise: Promise<ArrayBuffer>;
      if (this.transcoderPath === '') {
        binaryPromise = binaryLoader.loadAsync(BASIS_TRANSCODER_WASM_URL) as Promise<ArrayBuffer>;
      } else {
        binaryLoader.setPath(this.transcoderPath);
        binaryPromise = binaryLoader.loadAsync('basis_transcoder.wasm') as Promise<ArrayBuffer>;
      }

      this.transcoderPending = binaryPromise.then(
        (binaryContent) => {
          this.transcoderBinary = binaryContent;
          this.workerSourceURL = BASIS_TRANSCODER_WORKER_URL;

          this.workerPool.setWorkerCreator(() => {
            const worker = new Worker(BASIS_TRANSCODER_WORKER_URL, {
              type: 'module',
              name: '3engine-basis-transcoder',
            });
            const transcoderBinary = binaryContent.slice(0);
            worker.postMessage(
              { type: 'init', config: this.workerConfig, transcoderBinary },
              [transcoderBinary],
            );
            return worker;
          });
        },
        (err) => {
          // Clear poisoned promise so a transient fetch failure can be retried cleanly
          this.transcoderPending = null;
          throw err;
        },
      );
    }
    return this.transcoderPending;
  }

  public override dispose(): void {
    this.workerPool.dispose();
    // Static module URL (not a Blob URL) — never call URL.revokeObjectURL
    this.workerSourceURL = '';
  }
}

export type GpuCompressedBlockKind = 'bc7-astc4x4' | 'bc1-etc2' | 'rgba8' | 'rgba16f';

export interface StreamedTextureRecord {
  readonly key: string;
  readonly texture: THREE.Texture;
  readonly vramBytes: number;
  lastUsedTick: number;
  pinned: boolean;
}

export interface StreamRequestOptions {
  readonly key: string;
  readonly url: string;
  /** Bounding sphere radius in world meters (for solid-angle priority). */
  readonly boundingRadius: number;
  /** Squared distance to camera in world meters^2. */
  readonly distanceSq: number;
  readonly blockKind?: GpuCompressedBlockKind;
  readonly pinned?: boolean;
  readonly signal?: AbortSignal;
}

/**
 * Computes exact GPU VRAM footprint (including `4/3` full mipmap pyramid) for block-compressed
 * and uncompressed textures (`RTR4` §6.2: BC7 / ASTC 4x4 = 8 bpp = 1 B/px; BC1 / ETC2 RGB = 4 bpp = 0.5 B/px).
 */
export function estimateTextureVramBytes(
  width: number,
  height: number,
  kind: GpuCompressedBlockKind = 'bc7-astc4x4',
  withMipmaps = true,
): number {
  const w = Math.max(4, width);
  const h = Math.max(4, height);
  let bytesPerPixel = 1.0;
  if (kind === 'bc1-etc2') bytesPerPixel = 0.5;
  else if (kind === 'rgba8') bytesPerPixel = 4.0;
  else if (kind === 'rgba16f') bytesPerPixel = 8.0;

  const baseBytes = Math.ceil(w * h * bytesPerPixel);
  return withMipmaps ? Math.ceil((baseBytes * 4) / 3) : baseBytes;
}

/** Projected solid-angle streaming priority: `r^2 / max(d^2, 1e-3)`. */
export function computeSolidAnglePriority(
  boundingRadius: number,
  distanceSq: number,
): number {
  const r = Math.max(0.01, boundingRadius);
  const d2 = Math.max(1e-3, distanceSq);
  return (r * r) / d2;
}

interface PendingTextureJob {
  readonly options: StreamRequestOptions;
  readonly priority: number;
  readonly abortController: AbortController;
  readonly resolve: (tex: THREE.Texture) => void;
  readonly reject: (err: unknown) => void;
}

interface InFlightStreamEntry {
  readonly key: string;
  readonly promise: Promise<THREE.Texture>;
  readonly abortController: AbortController;
  activeWaiters: number;
  readonly cleanups: Set<() => void>;
}

function resolveDefaultTranscoderPath(_baseUrl?: string, explicitPath?: string): string {
  // Default to '' so CspSafeKTX2Loader uses Vite-bundled `basis_transcoder.wasm` instead of a
  // non-existent `basis/` directory; honor explicit non-empty overrides verbatim.
  return explicitPath ? explicitPath : '';
}

/**
 * SOTA KTX2 (Basis UASTC+Zstd / ETC1S -> BC7 / ASTC / ETC2 worker pool) + glTF (`EXT_meshopt_compression`)
 * progressive asset streamer with resident `64x64` mip-tail fallback and deterministic LRU VRAM eviction.
 */
export class AssetStreamer {
  private readonly maxVramBytes: number;
  private readonly maxConcurrentLoads: number;
  private readonly defaultTranscoderPath: string;
  private readonly onEvict?: (record: StreamedTextureRecord) => void;
  private baseEngineVramBytes = 0;
  private residentVramBytes = 0;
  private accessTick = 0;
  private disposed = false;

  private readonly cache = new Map<string, StreamedTextureRecord>();
  private readonly inFlight = new Map<string, InFlightStreamEntry>();
  private readonly activeControllers = new Set<AbortController>();
  private readonly queue: PendingTextureJob[] = [];
  private activeLoads = 0;

  private ktx2Loader: KTX2Loader | null = null;
  private gltfLoader: GLTFLoader | null = null;
  private readonly fallbackMipTail: THREE.DataTexture;

  constructor(options?: {
    maxTextureVramBytes?: number;
    maxConcurrentLoads?: number;
    basisTranscoderPath?: string;
    baseUrl?: string;
    onEvict?: (record: StreamedTextureRecord) => void;
  }) {
    // Default 512 MiB VRAM cap (Desktop: 768 MiB, Mobile: 256 MiB)
    this.maxVramBytes = options?.maxTextureVramBytes ?? 512 * 1024 * 1024;
    this.maxConcurrentLoads = Math.max(1, options?.maxConcurrentLoads ?? 4);
    this.defaultTranscoderPath = resolveDefaultTranscoderPath(
      options?.baseUrl,
      options?.basisTranscoderPath,
    );
    this.onEvict = options?.onEvict;
    this.fallbackMipTail = createFallbackMipTailTexture();
  }

  public get vramUsedBytes(): number {
    return this.baseEngineVramBytes + this.residentVramBytes;
  }

  public get baseVramBytes(): number {
    return this.baseEngineVramBytes;
  }

  public get streamedVramBytes(): number {
    return this.residentVramBytes;
  }

  /** Records fixed/resident GPU render-target, shadow-atlas, SSBO/DataTexture, and procedural PBR VRAM. */
  public setBaseEngineVramBytes(bytes: number): void {
    this.baseEngineVramBytes = Math.max(0, Math.floor(bytes));
    this.evictToFit(0);
  }

  public get vramBudgetBytes(): number {
    return this.maxVramBytes;
  }

  public get fallbackTexture(): THREE.DataTexture {
    return this.fallbackMipTail;
  }

  public get cachedCount(): number {
    return this.cache.size;
  }

  /**
   * Initializes `KTX2Loader` (using non-deprecated `r188` `.detectSupport(renderer)` AFTER
   * `await renderer.init()`) and `GLTFLoader` wired to `MeshoptDecoder` Wasm SIMD.
   */
  public async initLoaders(
    renderer: WebGPURenderer,
    transcoderPath = this.defaultTranscoderPath,
    workerLimit?: number,
  ): Promise<void> {
    await MeshoptDecoder.ready;

    const hwThreads =
      typeof navigator !== 'undefined' && navigator.hardwareConcurrency
        ? navigator.hardwareConcurrency
        : 4;
    const workers = Math.max(1, Math.min(4, workerLimit ?? hwThreads));

    // Dispose any prior KTX2Loader worker pool to prevent worker leaks on repeated initLoaders()
    if (this.ktx2Loader) {
      this.ktx2Loader.dispose();
      this.ktx2Loader = null;
    }

    const ktx2 = new CspSafeKTX2Loader();
    if (transcoderPath) {
      ktx2.setTranscoderPath(transcoderPath);
    }
    ktx2.setWorkerLimit(workers);
    ktx2.detectSupport(renderer);

    const gltf = new GLTFLoader();
    gltf.setKTX2Loader(ktx2);
    gltf.setMeshoptDecoder(MeshoptDecoder as unknown as Parameters<GLTFLoader['setMeshoptDecoder']>[0]);

    this.ktx2Loader = ktx2;
    this.gltfLoader = gltf;
  }

  /**
   * Registers an already-loaded or transcoded texture into the LRU VRAM tracker,
   * evicting least-recently-used unpinned textures if budget is exceeded.
   */
  public registerTexture(
    key: string,
    texture: THREE.Texture,
    vramBytes: number,
    pinned = false,
  ): StreamedTextureRecord {
    const existing = this.cache.get(key);
    if (existing) {
      existing.lastUsedTick = ++this.accessTick;
      existing.pinned = existing.pinned || pinned;
      if (texture !== existing.texture) {
        texture.dispose();
      }
      return existing;
    }

    this.evictToFit(vramBytes);

    const record: StreamedTextureRecord = {
      key,
      texture,
      vramBytes,
      lastUsedTick: ++this.accessTick,
      pinned,
    };
    this.cache.set(key, record);
    this.residentVramBytes += vramBytes;
    return record;
  }

  /** Marks a cached texture as recently used (`O(1)` tick bump) and returns it, or fallback mip-tail. */
  public touchOrFallback(key: string): THREE.Texture {
    const rec = this.cache.get(key);
    if (!rec) return this.fallbackMipTail;
    rec.lastUsedTick = ++this.accessTick;
    return rec.texture;
  }

  /** Evicts unpinned textures in strict ascending `lastUsedTick` (LRU) order until `incomingBytes` fits. */
  public evictToFit(incomingBytes: number): number {
    if (this.vramUsedBytes + incomingBytes <= this.maxVramBytes) {
      return 0;
    }

    const candidates: StreamedTextureRecord[] = [];
    for (const rec of this.cache.values()) {
      if (!rec.pinned) {
        candidates.push(rec);
      }
    }
    candidates.sort((a, b) => a.lastUsedTick - b.lastUsedTick);

    let evictedCount = 0;
    for (const victim of candidates) {
      if (this.vramUsedBytes + incomingBytes <= this.maxVramBytes) {
        break;
      }
      this.cache.delete(victim.key);
      this.residentVramBytes = Math.max(0, this.residentVramBytes - victim.vramBytes);
      this.onEvict?.(victim);
      victim.texture.dispose();
      evictedCount += 1;
    }
    return evictedCount;
  }

  /**
   * Queues a KTX2 texture stream sorted by screen-space solid-angle priority, with
   * concurrent key deduplication and leak-free `AbortController` cancellation.
   */
  public enqueueKtx2Stream(options: StreamRequestOptions): Promise<THREE.Texture> {
    if (this.disposed) {
      return Promise.reject(new DOMException('AssetStreamer disposed', 'AbortError'));
    }

    const existing = this.cache.get(options.key);
    if (existing) {
      existing.lastUsedTick = ++this.accessTick;
      return Promise.resolve(existing.texture);
    }

    if (options.signal?.aborted) {
      return Promise.reject(new DOMException('Stream aborted before enqueue', 'AbortError'));
    }

    // Deduplicate concurrent fetches with ref-counted external AbortSignals:
    // the shared fetch aborts ONLY when every waiting caller has aborted, and
    // already-aborted entries are never reused by subsequent fresh callers.
    const existingEntry = this.inFlight.get(options.key);
    if (existingEntry && !existingEntry.abortController.signal.aborted) {
      return this.attachWaiterToInFlight(existingEntry, options.signal);
    }

    const priority = computeSolidAnglePriority(
      options.boundingRadius,
      options.distanceSq,
    );
    const abortController = new AbortController();

    const sharedPromise = new Promise<THREE.Texture>((resolve, reject) => {
      this.queue.push({
        options,
        priority,
        abortController,
        resolve,
        reject,
      });
      // Descending priority sort so highest solid-angle pops from end in O(1)
      this.queue.sort((a, b) => a.priority - b.priority);
      this.pumpQueue();
    });

    const entry: InFlightStreamEntry = {
      key: options.key,
      promise: sharedPromise,
      abortController,
      activeWaiters: 0,
      cleanups: new Set(),
    };
    this.inFlight.set(options.key, entry);
    const cleanupInFlight = (): void => {
      for (const fn of entry.cleanups) fn();
      entry.cleanups.clear();
      if (this.inFlight.get(options.key) === entry) {
        this.inFlight.delete(options.key);
      }
    };
    // Attach both fulfillment & rejection handlers so cleanup never creates an unhandled derived rejection
    sharedPromise.then(cleanupInFlight, cleanupInFlight);
    return this.attachWaiterToInFlight(entry, options.signal);
  }

  private attachWaiterToInFlight(
    entry: InFlightStreamEntry,
    signal?: AbortSignal,
  ): Promise<THREE.Texture> {
    entry.activeWaiters += 1;
    if (!signal) {
      return entry.promise;
    }
    return new Promise<THREE.Texture>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        entry.cleanups.delete(cleanup);
        entry.activeWaiters = Math.max(0, entry.activeWaiters - 1);
        if (entry.activeWaiters === 0) {
          // Synchronously detach dying entry from `inFlight` & `queue` before aborting
          // so any subsequent fresh caller for the same key starts a clean fetch.
          if (this.inFlight.get(entry.key) === entry) {
            this.inFlight.delete(entry.key);
          }
          for (let qIdx = this.queue.length - 1; qIdx >= 0; qIdx--) {
            if (this.queue[qIdx]?.abortController === entry.abortController) {
              const [removed] = this.queue.splice(qIdx, 1);
              removed?.reject(new DOMException('Stream aborted in queue', 'AbortError'));
            }
          }
          entry.abortController.abort();
        }
        reject(new DOMException('Stream aborted by caller signal', 'AbortError'));
      };
      const cleanup = (): void => {
        signal.removeEventListener('abort', onAbort);
      };
      entry.cleanups.add(cleanup);
      signal.addEventListener('abort', onAbort, { once: true });

      entry.promise.then(
        (tex) => {
          if (settled) return;
          settled = true;
          cleanup();
          entry.cleanups.delete(cleanup);
          resolve(tex);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          entry.cleanups.delete(cleanup);
          reject(err);
        },
      );
    });
  }

  private pumpQueue(): void {
    while (this.activeLoads < this.maxConcurrentLoads && this.queue.length > 0) {
      const job = this.queue.pop()!;
      if (this.disposed || job.abortController.signal.aborted) {
        job.reject(new DOMException('Stream aborted in queue', 'AbortError'));
        continue;
      }
      this.activeLoads += 1;
      void this.executeKtx2Job(job).finally(() => {
        this.activeLoads -= 1;
        this.pumpQueue();
      });
    }
  }

  private async executeKtx2Job(job: PendingTextureJob): Promise<void> {
    this.activeControllers.add(job.abortController);
    try {
      if (!this.ktx2Loader) {
        throw new Error('AssetStreamer.initLoaders(renderer) must be called before streaming KTX2');
      }
      const resp = await fetch(job.options.url, {
        signal: job.abortController.signal,
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} fetching KTX2 ${job.options.url}`);
      }
      const buf = await resp.arrayBuffer();
      if (this.disposed || job.abortController.signal.aborted) {
        throw new DOMException('Stream aborted after fetch', 'AbortError');
      }

      const tex = await new Promise<THREE.CompressedTexture>((res, rej) => {
        this.ktx2Loader!.parse(buf, res, rej);
      });

      if (this.disposed || job.abortController.signal.aborted) {
        tex.dispose();
        throw new DOMException('Stream aborted after parse', 'AbortError');
      }

      const img = tex.image as { width?: number; height?: number } | undefined;
      const vram = estimateTextureVramBytes(
        img?.width ?? 1024,
        img?.height ?? 1024,
        job.options.blockKind ?? 'bc7-astc4x4',
        true,
      );
      const rec = this.registerTexture(job.options.key, tex, vram, job.options.pinned ?? false);
      job.resolve(rec.texture);
    } catch (err) {
      job.reject(err);
    } finally {
      this.activeControllers.delete(job.abortController);
    }
  }

  /** Loads an `EXT_meshopt_compression` + KTX2 `.glb` / `.gltf` asset via `GLTFLoader`. */
  public async loadGltf(url: string): Promise<GLTF> {
    if (this.disposed) {
      throw new DOMException('AssetStreamer disposed', 'AbortError');
    }
    if (!this.gltfLoader) {
      throw new Error('AssetStreamer.initLoaders(renderer) must be called before loading glTF');
    }
    const gltf = await this.gltfLoader.loadAsync(url);
    if (this.disposed) {
      const disposedTextures = new Set<THREE.Texture>();
      gltf.scene?.traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        mesh.geometry?.dispose?.();
        const mats = Array.isArray(mesh.material)
          ? mesh.material
          : mesh.material
            ? [mesh.material]
            : [];
        for (const m of mats) {
          if (!m) continue;
          const rec = m as unknown as Record<string, unknown>;
          for (const slot of MATERIAL_TEXTURE_SLOTS) {
            const tex = rec[slot];
            if (tex && typeof (tex as THREE.Texture).dispose === 'function') {
              const t = tex as THREE.Texture;
              if (!disposedTextures.has(t)) {
                disposedTextures.add(t);
                t.dispose();
              }
            }
          }
          m.dispose?.();
        }
      });
      throw new DOMException('AssetStreamer disposed while loading glTF', 'AbortError');
    }
    return gltf;
  }

  public dispose(): void {
    this.disposed = true;

    for (const ctrl of this.activeControllers) {
      ctrl.abort();
    }
    this.activeControllers.clear();

    for (const entry of this.inFlight.values()) {
      for (const cleanup of entry.cleanups) cleanup();
      entry.cleanups.clear();
      entry.abortController.abort();
    }
    this.inFlight.clear();

    for (const job of this.queue) {
      job.abortController.abort();
      job.reject(new DOMException('AssetStreamer disposed', 'AbortError'));
    }
    this.queue.length = 0;

    for (const rec of this.cache.values()) {
      rec.texture.dispose();
    }
    this.cache.clear();
    this.residentVramBytes = 0;
    this.baseEngineVramBytes = 0;

    this.ktx2Loader?.dispose();
    this.ktx2Loader = null;
    this.gltfLoader = null;
    this.fallbackMipTail.dispose();
  }
}
