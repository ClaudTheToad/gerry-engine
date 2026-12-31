# `@gerry-engine/audio`

Ergonomic 3D psychoacoustic WebAudio + `#![no_std]` Wasm DSP engine (`v0.6.1`).

- Continuous HRTF (Woodworth ITD + duplex-theory ILD + Top-8 direct 3-biquad Cytomic HRIR)
- 5-ray cross-aperture acoustic occlusion (`BoxOccluders` with optional wall thickness `engine-v2-thickness` + custom `raycast` callback)
- 5-bus priority mixer (`dialogue`, `critical`, `combat`, `music`, `ambience`) + `master` mute/gain, smooth fades, `MixSnapshotManager`, and vocal ducking/spectral carve
- 8-line Householder FDN stereo reverb with spatial `reverbZones`, Doppler pitch shifting, `.gab` IMA-ADPCM soundbanks, `.gab` / WebCodecs Opus `AudioStream`, and EN/FR accessible UI strings

## Exports

- `@gerry-engine/audio`: `createSpatialAudio`, `SpatialAudio`, `SpatialSource`, `AudioVoice`, `AudioListener`, `AudioBuses`, `ReverbZoneManager`, `MixSnapshotManager`, `AudioStream`, `parseGabBank`
- `@gerry-engine/audio/occlusion`: `BoxOccluders`, `OcclusionManager`, `probe5RayCrossAperture`, `rayIntersectAabb`
- `@gerry-engine/audio/strings`: `AUDIO_STRINGS_EN`, `AUDIO_STRINGS_FR`
- `@gerry-engine/audio/opus-decoder.worker`: standalone WebCodecs Opus stream decoder worker

## Quick Start

```ts
import { createSpatialAudio } from '@gerry-engine/audio';

const audio = await createSpatialAudio();
const shot = await audio.load('/sfx/shot.wav');
audio.play(shot, { position: [4, 1.7, -6], bus: 'combat' });
```

## License

Licensed under `CC-BY-4.0`. See `LICENSE-CC-BY-4.0` and `THIRD_PARTY_NOTICES.md`.
