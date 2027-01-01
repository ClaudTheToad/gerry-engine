# `@gerry-engine/audio-three`

Three.js adapter for `@gerry-engine/audio` in ~15 lines: camera transform listener sync, `Object3D` attachment tracking, and `three-mesh-bvh`-friendly `threeRaycastOcclusion`.

```ts
import * as THREE from 'three';
import { createThreeAudio } from '@gerry-engine/audio-three';

const audio = await createThreeAudio({
  camera,
  raycaster: new THREE.Raycaster(),
  occluders: sceneWalls,
});
const shot = await audio.audio.load('/sfx/shot.wav');
const emitter = audio.attach(enemyMesh, shot, { autoplay: true, loop: true });

renderer.setAnimationLoop((dt) => audio.update(dt / 1000));
```

## License

Licensed under `CC-BY-4.0`. See `LICENSE-CC-BY-4.0` and `THIRD_PARTY_NOTICES.md`.
