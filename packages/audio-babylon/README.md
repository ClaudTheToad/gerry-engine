# `@gerry-engine/audio-babylon`

Zero-dependency Babylon.js adapter for `@gerry-engine/audio` (~15 lines): handles Babylon's left-handed Y-up coordinate space (`pos'=(x,y,-z)`, `q'=(-x,-y,z,w)`), `useRightHandedSystem` escape hatch, `TransformNode` attachments, and `babylonPickOcclusion`.

```ts
import { createBabylonAudio } from '@gerry-engine/audio-babylon';

const audio = await createBabylonAudio({ scene, camera });
const bank = await audio.audio.loadBank('/sfx/game.gab');
const drone = audio.attach(droneNode, bank.get('drone')!, { autoplay: true, loop: true });

scene.onBeforeRenderObservable.add(() => audio.update(engine.getDeltaTime() / 1000));
```

## License

Licensed under `CC-BY-4.0`. See `LICENSE-CC-BY-4.0` and `THIRD_PARTY_NOTICES.md`.
