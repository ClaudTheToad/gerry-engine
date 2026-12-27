import {
  Engine,
  FreeCamera,
  HemisphericLight,
  MeshBuilder,
  Scene,
  Vector3,
} from '@babylonjs/core';
import { BuiltinProceduralAssetId } from '@gerry-engine/audio';
import { createBabylonAudio } from '@gerry-engine/audio-babylon';

async function main() {
  const canvas = document.getElementById('renderCanvas') as HTMLCanvasElement;
  const engine = new Engine(canvas, true);
  const scene = new Scene(engine);
  new HemisphericLight('light', new Vector3(0, 1, 0), scene);

  const camera = new FreeCamera('cam', new Vector3(0, 1.7, -5), scene);
  camera.setTarget(Vector3.Zero());

  const wall = MeshBuilder.CreateBox('wall', { width: 6, height: 3.5, depth: 0.6 }, scene);
  wall.position.set(0, 1.75, -1);
  wall.metadata = { acousticAbsorption: 0.92, enclosureWall: true };

  const emitter = MeshBuilder.CreateBox('emitter', { size: 0.5 }, scene);

  const audio = await createBabylonAudio({ scene, camera });
  audio.attach(emitter, BuiltinProceduralAssetId.DecorrelatedWindAmbience, {
    autoplay: true,
    loop: true,
    bus: 'ambience',
  });

  engine.runRenderLoop(() => {
    const t = performance.now() * 0.0008;
    emitter.position.set(Math.cos(t) * 4.5, 1.7, Math.sin(t) * 4.5);
    audio.update(engine.getDeltaTime() / 1000);
    scene.render();
  });
}

void main();
