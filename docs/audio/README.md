# Gerry Spatial Audio Library (`@gerry-engine/audio*` & `gerry-audio-dsp`)

Standalone, zero-GC 3D psychoacoustic WebAudio + `#![no_std]` WebAssembly DSP engine extracted from Gerry Engine.

## Packages

| Package | Role | Bundle Size (Minified / Brotli-11) |
| --- | --- | --- |
| [`@gerry-engine/audio-host`](../../packages/audio-host/README.md) | Raw C-ABI Worklet kernel, SAB SPSC (`66,048 B`) & Mode B transferable pool (`4 × 4,224 B`), lazy `./uploader` & `./gate`, standalone `worklet-entry.js` | `23.6 KB` `index.js` (`6.9 KB` br; `49.2 KB` / `13.8 KB` br w/ shared chunks), `11.9 KB` `worklet-entry.js` (`3.5 KB` br); `240.9 KB` `dist/` (`72.1 KB` br, includes `.wasm`) |
| `gerry_audio_dsp.wasm` (`full`) | `#![no_std]` SIMD128 DSP engine with `56 MiB` sample slab + 8 procedural SFX/VO/Music assets (`64 MiB` fixed memory) | `90.2 KB` raw (`25.5 KB` br) |
| `gerry_audio_dsp.lite.wasm` (`lite`) | Slim `16 MiB` mobile sample slab (`20 MiB` fixed memory, zero procedural bank) | `70.4 KB` raw (`23.1 KB` br) |
| [`@gerry-engine/audio`](../../packages/audio/README.md) | Ergonomic façade: `Listener`, `Buses` (`fadeTo`), `reverbZones`, `doppler`, 5-ray occlusion, `.gab` / WebCodecs Opus streaming, `MixSnapshotManager`, EN/FR strings | `57.9 KB` `index.js` (`15.4 KB` br); `75.5 KB` `dist/` (`21.6 KB` br) |
| [`@gerry-engine/audio-three`](../../packages/audio-three/README.md) | Three.js camera sync, `Object3D` attachment, `threeRaycastOcclusion` (`firstHitOnly` BVH-ready) | `3.0 KB` JS (`1.3 KB` br) |
| [`@gerry-engine/audio-babylon`](../../packages/audio-babylon/README.md) | Zero-dep structural Babylon.js adapter (`pos'=(x,y,-z)`, `q'=(-x,-y,z,w)`, `useRightHandedSystem` escape, `babylonPickOcclusion`) | `3.4 KB` JS (`1.4 KB` br) |
| [`@gerry-engine/audio-pack`](../../packages/audio-pack/README.md) | Node CLI & library to convert WAVs (`8/16/24/32-bit PCM` + `IEEE float` + `smpl` loops) into 4:1 IMA-ADPCM `.gab` banks | `8.1 KB` `dist/` (`3.4 KB` br) |
| `gerry-audio-dsp` (Rust crate) | Embeddable `#![no_std]` / `std` (`AudioDsp` struct) crate with `c-abi`, `procedural-bank`, `slab-mib-16`, `encoder` features | `crates.io`-ready |

## Quickstart

```ts
import { createSpatialAudio } from '@gerry-engine/audio';

const audio = await createSpatialAudio({
  profile: 'auto', // 'full' (56 MiB) on desktop, 'lite' (16 MiB) on mobile / low deviceMemory
  acousticModel: 'engine-v2-thickness',
  occlusion: {
    boxes: [{ min: [-4, 0, -0.5], max: [4, 3, 0.5], absorption: 0.92, enclosureWall: true }],
  },
});

const shot = await audio.load('/sfx/shot.wav');
const voice = audio.play(shot, { position: [3, 1.7, -4], bus: 'combat' });

function frame(dtSeconds: number) {
  audio.update(dtSeconds);
  requestAnimationFrame((t) => frame(1 / 60));
}
```

Or drop directly into **Three.js** ([`@gerry-engine/audio-three`](../../examples/audio-three-minimal/src/main.ts)) or **Babylon.js** ([`@gerry-engine/audio-babylon`](../../examples/audio-babylon-minimal/src/main.ts)) or **zero-build CDN ESM** ([`examples/audio-cdn-codepen/index.html`](../../examples/audio-cdn-codepen/index.html)).

## DSP & Psychoacoustic Architecture

1. **Spatialization & HRIR**:
   - Unified 4-point cubic Lagrange FIR **Woodworth-Schlosberg ITD** (`< 1.5 kHz` phase localization).
   - **Duplex-Theory ILD** + `1.5 kHz` cranial head-shadow shelf (`> 1.5 kHz`).
   - Audibility-ranked **Top-8 continuous $C^1$ direct $O(1)$ 3-biquad Minimum-Phase Cytomic HRIR** (zero pole jumps at zenith/nadir).
2. **Obstruction vs. Occlusion Separation**:
   - Exact **5-ray cross-aperture probe** (`1.45 m` aperture, `0.15 m` floor clearance, self-clip guard).
   - **Obstruction** (`800–1500 Hz` SVF direct attenuation while keeping reverb tail bright/unmuffled) vs. **Occlusion** (`<= 500 Hz` heavily attenuated direct path + damped `-9 dB` reverb send).
   - Optional **`engine-v2-thickness`** Beer-Lambert slab weighting using ray exit distance (`exitToi - toi`, `tau = 0.4 m`).
3. **Mixing, Reverb & Protection**:
   - `64` active `F32x4` SoA voice slots + `8` dedicated **`8.0 ms` click-free steal-fade** shadow lanes.
   - `5` priority buses (`Dialogue`, `Critical`, `Combat`, `Music`, `Ambience`) + `Master`, with `10 ms` sample-rate-invariant exponential faders, vocal ducking, and `2.4 kHz` dialogue presence notch carve.
   - Sample-rate-invariant **8-line modulated Householder FDN reverb** (`RT60 DC/HF`, pre-delay, return gain, damping adjustable live via `AUDIO_OP_SET_PARAM`).
   - `1.5 ms` ITU-R BS.1770-4 Annex 2 adaptive (`4×`/`2×`/`1×`) **true-peak lookahead brickwall limiter**.

## Honest Positioning vs. Alternatives

| Criterion | `@gerry-engine/audio` | Native WebAudio `PannerNode` | Google Resonance Audio | Valve Steam Audio (Wasm) | Google Omnitone |
| --- | --- | --- | --- | --- | --- |
| **Bundle Cost (Brotli-11)** | ~53.6–56.0 KB entry+chunks + Wasm (~49.1 KB `index.js` entries + Wasm; ~71.8 KB full JS `dist/` + Wasm) | 0 KB (browser built-in) | ~80–120 KB JS + legacy ScriptProcessor/Worklet | Several hundred KB+ Wasm | ~25 KB JS |
| **Voice Ceiling & Steal Protection** | 64 + 8 dedicated 8 ms click-free steal-fade lanes in single C-ABI Wasm | Per-node JS/C++ overhead scales linearly; browser-dependent HRTF zipper noise & Firefox bugs | Ambisonics bus (no native priority voice stealer) | High voice cost | Ambisonic soundfield only (no point voices) |
| **Occlusion & Obstruction** | Built-in 5-ray aperture + `BoxOccluders` + wall thickness + BVH raycast adapter | None built-in | Shoebox room reflections only (not arbitrary world geometry) | Multi-bounce Embree/Radeon Rays pathing + geometric diffraction (gold standard for offline/heavy scenes) | None |
| **Custom DSP Latency & GC** | Single Wasm `AudioWorklet` (`0` JS/Wasm heap allocs in `process()`); SAB SPSC & Mode B pool | Graph node scheduling per source | Higher JS glue overhead | Heavy C++ runtime wrapper | Lightweight SH rotation |

**Choose `@gerry-engine/audio` when** you need deterministic cross-browser 3D binaural sound, built-in 5-ray world geometry occlusion, priority ducking/steal protection, and FDN reverb inside a ~56.0 KB compressed entry+chunks payload (~53.6 KB with `lite` Wasm) without shipping megabytes of C++ runtime.
**Choose Steam Audio when** you need full multi-bounce geometric acoustic ray-tracing, impulse-response convolution reverb, and complex baked acoustic probes and can afford its binary/CPU budget.
**Choose Omnitone or `PannerNode` when** you only decode Ambisonic 360° video audio streams (`Omnitone`) or have a handful of simple unoccluded SFX and want strictly 0 KiB overhead (`PannerNode`).

## Performance & Measurement Methodology

Measurements below were collected on the bundled Wasm artifact (`gerry_audio_dsp.wasm`) using [`docs/audio/bench/audio-bench.mjs`](bench/audio-bench.mjs) (run `node docs/audio/bench/audio-bench.mjs`):

| Metric | Measured Result | Conditions / Notes |
| --- | --- | --- |
| **Worker 64-Voice Occluded Benchmark (median / p95 / p99)** | **`0.220 ms` / `0.229 ms` / `0.245 ms`** | Node v24.14.1 `worker_threads` Worker, `5,000` quanta @ `48 kHz` (`128` samples = `2.667 ms` budget, `0` underruns, `RTF p99 = 0.092`) |
| **Post-Decay Silence Quantum (median)** | **`0.0116 ms`** | `1,000` silent quanta (`~5%` of active load) |
| **Offline 5.0 s Render Check (32 3D voices)** | **`231.2 ms` (`RTF = 0.0462`)** | `1,875` continuous quanta (`240,000` stereo frames @ `48 kHz`, `21.6×` faster than real time) |
| **Gate 0.4 AudioWorklet Kernel Torture (22,500 quanta / 60s)** | **`p99 = 0.349–0.364 ms`** | Vitest `gate-0-4-audio-dsp.test.ts` (see [`packages/audio-host/tests/gate-0-4-audio-dsp.test.ts`](../../packages/audio-host/tests/gate-0-4-audio-dsp.test.ts)) |

### Methodology Note

- Node `worker_threads` executes V8 Liftoff/TurboFan Wasm compilation cleanly without browser UI jitter, whereas real browser `AudioWorkletGlobalScope` latency depends on OS audio thread scheduling, timer resolution (`performance.now()` coarsening to 1 ms in some non-isolated browsers — guarded explicitly by `EngineAudioWorkletKernel`'s coarse-timer rolling window), and WebKit/Chromium IPC wakeups.
- When `OfflineAudioContext` is not exposed in headless Node, the offline check runs a contiguous offline render loop over `EngineAudioWorkletKernel` across `240,000` samples and explicitly labels itself as *Node Offline Quantum Render*; run in Chromium/Firefox Playwright for hardware WebAudio device pacing verification.

## License

Licensed under `CC-BY-4.0` ([Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/)). See [`LICENSE-CC-BY-4.0`](../../LICENSE-CC-BY-4.0) and [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).
