import { AudioEngineHost } from './host-core';
import { resolveDefaultAudioWasmUrl } from './wasm-url';
import { AUDIO_WORKLET_MODULE_URL } from './worklet-url';

AudioEngineHost.configureDefaultUrls(AUDIO_WORKLET_MODULE_URL, resolveDefaultAudioWasmUrl);

export * from './host-core';
export { AUDIO_WORKLET_MODULE_URL, resolveDefaultAudioWasmUrl };
