import * as THREE from 'three';
import { BuiltinProceduralAssetId } from '@gerry-engine/audio';
import { createThreeAudio } from '@gerry-engine/audio-three';

async function main() {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.1, 100);
  camera.position.set(0, 1.7, 5);

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setSize(window.innerWidth, window.innerHeight);
  document.body.appendChild(renderer.domElement);

  const wall = new THREE.Mesh(
    new THREE.BoxGeometry(6, 3.5, 0.6),
    new THREE.MeshBasicMaterial({ color: 0x3b4252 }),
  );
  wall.position.set(0, 1.75, 1.5);
  wall.userData.acousticAbsorption = 0.92;
  wall.userData.enclosureWall = true;
  scene.add(wall);

  const emitterMesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.5, 0.5, 0.5),
    new THREE.MeshBasicMaterial({ color: 0x88c0d0 }),
  );
  scene.add(emitterMesh);

  const audio = await createThreeAudio({
    camera,
    raycaster: new THREE.Raycaster(),
    occluders: [wall],
  });

  audio.attach(emitterMesh, BuiltinProceduralAssetId.CombatMusicStem, {
    autoplay: true,
    loop: true,
    bus: 'combat',
  });

  let prev = performance.now();
  renderer.setAnimationLoop((now) => {
    const dt = (now - prev) / 1000;
    prev = now;
    const t = now * 0.0008;
    emitterMesh.position.set(Math.cos(t) * 4.5, 1.7, Math.sin(t) * 4.5);
    audio.update(dt);
    renderer.render(scene, camera);
  });
}

void main();
