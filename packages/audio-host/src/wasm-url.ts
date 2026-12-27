export type AudioDspProfile = 'full' | 'lite';

/**
 * Resolves the default compiled `gerry_audio_dsp` Wasm asset URL.
 *
 * - In in-repo Vite dev / Vitest (`src/`), `'full'` resolves to `packages/abi/wasm/gerry_audio_dsp.wasm`
 *   and `'lite'` resolves to `packages/audio-host/dist/gerry_audio_dsp.lite.wasm`.
 * - In published `dist/` bundles (built by `scripts/build.mjs`), this module is swapped to resolve
 *   `'./gerry_audio_dsp.wasm'` / `'./gerry_audio_dsp.lite.wasm'` directly via `import.meta.url`.
 */
export function resolveDefaultAudioWasmUrl(profile: AudioDspProfile = 'full'): string {
  if (profile === 'lite') {
    return new URL('../dist/gerry_audio_dsp.lite.wasm', import.meta.url).href;
  }
  return new URL('../../abi/wasm/gerry_audio_dsp.wasm', import.meta.url).href;
}
