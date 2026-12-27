# `@gerry-engine/audio-pack`

Node CLI & zero-dependency library for converting `.wav` audio files into 4:1 IMA-ADPCM compressed `.gab` soundbanks compatible with `@gerry-engine/audio` (`loadBank`) and `gerry-audio-dsp`.

## CLI

```bash
npx gerry-audio-pack assets/sfx -o public/sfx.gab
```

## Programmatic API

```ts
import { packGabBank } from '@gerry-engine/audio-pack';
```
