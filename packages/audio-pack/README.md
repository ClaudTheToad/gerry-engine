# `@gerry-engine/audio-pack`

Node CLI & zero-dependency library for converting `.wav` audio files (`8/16/24/32-bit PCM` and `IEEE float`, preserving `smpl` loop markers) into 4:1 IMA-ADPCM (or PCM-I16) `.gab` soundbanks compatible with `@gerry-engine/audio` (`loadBank`) and `gerry-audio-dsp`.

## CLI

```bash
npx gerry-audio-pack assets/sfx -o public/sfx.gab --format adpcm
```

## Programmatic API

```ts
import { packGabBank } from '@gerry-engine/audio-pack';
```

## License

Licensed under `CC-BY-4.0`. See `LICENSE-CC-BY-4.0` and `THIRD_PARTY_NOTICES.md`.
