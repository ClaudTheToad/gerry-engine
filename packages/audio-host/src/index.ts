import type { BrowserAudioGate04Options, BrowserAudioGate04Result } from './gate-0-4-browser';
import { AudioEngineHost } from './host-core';
import type { AudioDspProfile } from './wasm-url';
import workletEntryUrl from './worklet-entry.ts?worker&url';

// Entry-local URL resolution keeps `./worklet-entry.js` and `./gerry_audio_dsp*.wasm` directly
// in `dist/index.js` without pulling `worklet-url.ts`/`wasm-url.ts` into shared `./chunks/*.js`.
export const AUDIO_WORKLET_MODULE_URL: string = workletEntryUrl;

export function resolveDefaultAudioWasmUrl(profile: AudioDspProfile = 'full'): string {
  const file = profile === 'lite' ? 'gerry_audio_dsp.lite.wasm' : 'gerry_audio_dsp.wasm';
  return import.meta.url.endsWith('.ts')
    ? new URL(
        profile === 'lite' ? '../dist/' + file : '../../abi/wasm/' + file,
        import.meta.url,
      ).href
    : profile === 'lite'
      ? new URL('./gerry_audio_dsp.lite.wasm', import.meta.url).href
      : new URL('./gerry_audio_dsp.wasm', import.meta.url).href;
}

AudioEngineHost.configureDefaultUrls(AUDIO_WORKLET_MODULE_URL, resolveDefaultAudioWasmUrl);

export * from './host-core';
export { EngineAudioWorkletKernel } from './worklet-processor';
export { PcmBankUploader } from './pcm-uploader';

export async function supportsWebCodecsOpusDecoder(sampleRate = 48_000): Promise<boolean> {
  const { supportsWebCodecsOpusDecoder: check } = await import('./pcm-uploader');
  return check(sampleRate);
}

export type { BrowserAudioGate04Options, BrowserAudioGate04Result } from './gate-0-4-browser';

export async function runBrowserAudioWorkletGate04(
  wasmUrl: string,
  options?: BrowserAudioGate04Options,
): Promise<BrowserAudioGate04Result> {
  const { runBrowserAudioWorkletGate04: runGate } = await import('./gate-0-4-browser');
  return runGate(wasmUrl, {
    ...options,
    workletModuleUrl: options?.workletModuleUrl ?? AUDIO_WORKLET_MODULE_URL,
  });
}
