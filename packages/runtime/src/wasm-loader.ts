import type { EngineSimdTier, SimWasmExports } from './types';

export interface LoadSimWasmOptions {
  readonly simWasmBaseUrl?: string;
  readonly simWasmBytesOverride?: BufferSource;
  readonly dim?: 2 | 3;
  readonly simdTier: EngineSimdTier;
}

export interface LoadedSimWasmModule {
  readonly sim: SimWasmExports;
  readonly simdTier: EngineSimdTier;
  readonly simUrl: string;
}

/**
 * Fetches and instantiates `gerry_sim_*.wasm` with single-fetch guarantee
 * (streaming when `application/wasm`, reusing the single fetched Response on fallback).
 */
export async function instantiateSimWasm(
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
 * Selects and loads the 2D or 3D `gerry_sim` Wasm binary for the negotiated SIMD tier,
 * degrading gracefully from `relaxed-simd` to strict IEEE `simd128` when unavailable.
 */
export async function loadSimWasmModule(
  options: LoadSimWasmOptions,
): Promise<LoadedSimWasmModule> {
  if (options.simWasmBytesOverride) {
    const sim = await instantiateSimWasm('', options.simWasmBytesOverride);
    return { sim, simdTier: options.simdTier, simUrl: '<inline-bytes>' };
  }

  const rawBaseUrl = options.simWasmBaseUrl ?? 'wasm';
  let baseUrlEnd = rawBaseUrl.length;
  while (baseUrlEnd > 0 && rawBaseUrl.charCodeAt(baseUrlEnd - 1) === 47) {
    baseUrlEnd--;
  }
  const baseUrl = baseUrlEnd === rawBaseUrl.length ? rawBaseUrl : rawBaseUrl.slice(0, baseUrlEnd);
  const prefix = options.dim === 2 ? 'gerry_sim_2d' : 'gerry_sim';

  if (options.simdTier === 'relaxed-simd') {
    const relaxedUrl = `${baseUrl}/${prefix}_relaxed.wasm`;
    try {
      const sim = await instantiateSimWasm(relaxedUrl);
      return { sim, simdTier: 'relaxed-simd', simUrl: relaxedUrl };
    } catch {
      const simd128Url = `${baseUrl}/${prefix}_simd128.wasm`;
      const sim = await instantiateSimWasm(simd128Url);
      return { sim, simdTier: 'simd128', simUrl: simd128Url };
    }
  }

  const simd128Url = `${baseUrl}/${prefix}_simd128.wasm`;
  const sim = await instantiateSimWasm(simd128Url);
  return { sim, simdTier: 'simd128', simUrl: simd128Url };
}

/**
 * Returns `true` when the loaded simulation Wasm exports the optional v0.6.5 Polish ABI
 * functions (`polish_snapshot_ptr`, `polish_cmd_ring_ptr`, `polish_boot_advance`, etc.).
 */
export function hasPolishWasmExports(sim: SimWasmExports): boolean {
  return (
    typeof sim.polish_snapshot_ptr === 'function' &&
    typeof sim.polish_cmd_ring_ptr === 'function' &&
    typeof sim.polish_boot_advance === 'function' &&
    typeof sim.polish_record_compile_stage === 'function' &&
    typeof sim.polish_record_frame_timing === 'function' &&
    typeof sim.polish_residency_configure === 'function' &&
    typeof sim.polish_residency_touch_and_plan === 'function' &&
    typeof sim.polish_residency_complete === 'function'
  );
}
