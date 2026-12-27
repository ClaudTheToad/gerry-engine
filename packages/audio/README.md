# `@gerry-engine/audio`

Ergonomic 3D psychoacoustic WebAudio + `#![no_std]` Wasm DSP engine.

- Continuous HRTF (Woodworth ITD + duplex-theory ILD + Top-8 direct 3-biquad Cytomic HRIR)
- 5-ray cross-aperture acoustic occlusion (`BoxOccluders` with optional wall thickness `engine-v2-thickness` + custom `raycast` callback)
- 5-bus priority mixer (`dialogue`, `critical`, `combat`, `music`, `ambience`) with smooth fades and vocal ducking/spectral carve
- 8-line Householder FDN stereo reverb with spatial `reverbZones`, Doppler pitch shifting, `.gab` IMA-ADPCM soundbanks, and EN/FR accessible UI strings

## Quick Start

```ts
import { createSpatialAudio } from '@gerry-engine/audio';

const audio = await createSpatialAudio();
const shot = await audio.load('/sfx/shot.wav');
audio.play(shot, { position: [4, 1.7, -6], bus: 'combat' });
```
