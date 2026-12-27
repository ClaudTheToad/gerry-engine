import * as THREE from 'three';
import { BuiltinProceduralAssetId } from '@gerry-engine/audio';
import { type ThreeAudioAdapter, createThreeAudio } from '@gerry-engine/audio-three';
import { resolveWasmBaseUrl } from '@gerry-engine/runtime';

export interface StandaloneAudioSnapshot {
  readonly crossOriginIsolated: boolean;
  readonly activeVoices: number;
  readonly activeVoiceCount: number;
  readonly emitterPos: readonly [number, number, number];
  readonly listenerPos: readonly [number, number, number];
  readonly probedOcclusion: number;
  readonly probedObstruction: number;
  readonly backendFrameCount: number;
}

export interface StandaloneAudioTestApi {
  setEmitterPosition(x: number, y: number, z: number): Promise<StandaloneAudioSnapshot>;
  resume(): Promise<void>;
  getSnapshot(): StandaloneAudioSnapshot;
  dispose(): Promise<void>;
}

declare global {
  interface Window {
    __STANDALONE_AUDIO_READY__?: Promise<StandaloneAudioTestApi>;
    __STANDALONE_AUDIO_TEST__?: StandaloneAudioTestApi;
    __STANDALONE_AUDIO_ERROR__?: string;
  }
}

export async function startStandaloneAudioHarness(
  canvas: HTMLCanvasElement,
): Promise<StandaloneAudioTestApi> {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x0b1220);

  const camera = new THREE.PerspectiveCamera(
    70,
    Math.max(1, canvas.clientWidth || 1280) / Math.max(1, canvas.clientHeight || 720),
    0.1,
    100,
  );
  camera.position.set(0, 1.7, 5);
  camera.lookAt(0, 1.7, 0);
  camera.updateMatrixWorld(true);

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
  renderer.setSize(
    Math.max(1, canvas.clientWidth || 1280),
    Math.max(1, canvas.clientHeight || 720),
    false,
  );

  const ambient = new THREE.AmbientLight(0x94a3b8, 0.9);
  const key = new THREE.DirectionalLight(0xffffff, 1.4);
  key.position.set(4, 8, 6);
  scene.add(ambient, key);

  const wall = new THREE.Mesh(
    new THREE.BoxGeometry(6, 3.5, 0.6),
    new THREE.MeshStandardMaterial({ color: 0x3b4252, roughness: 0.7 }),
  );
  wall.position.set(0, 1.75, 1.5);
  wall.userData.acousticAbsorption = 0.92;
  wall.userData.enclosureWall = true;
  wall.updateMatrixWorld(true);
  scene.add(wall);

  const emitterMesh = new THREE.Mesh(
    new THREE.BoxGeometry(0.5, 0.5, 0.5),
    new THREE.MeshStandardMaterial({ color: 0x38bdf8, emissive: 0x0284c7 }),
  );
  emitterMesh.position.set(0, 1.7, -3.0);
  emitterMesh.updateMatrixWorld(true);
  scene.add(emitterMesh);

  const wasmBase = resolveWasmBaseUrl(window, undefined, import.meta.env.BASE_URL).replace(
    /\/+$/,
    '',
  );
  const audio: ThreeAudioAdapter = await createThreeAudio({
    camera,
    raycaster: new THREE.Raycaster(),
    occluders: [wall],
    wasmUrl: `${wasmBase}/gerry_audio_dsp.wasm`,
  });

  const attachment = audio.attach(emitterMesh, BuiltinProceduralAssetId.CombatMusicStem, {
    autoplay: true,
    loop: true,
    bus: 'combat',
  });

  let frameCount = 0;
  let lastSnapshot: StandaloneAudioSnapshot = {
    crossOriginIsolated: Boolean(window.crossOriginIsolated),
    activeVoices: 0,
    activeVoiceCount: audio.audio.activeVoiceCount,
    emitterPos: [emitterMesh.position.x, emitterMesh.position.y, emitterMesh.position.z],
    listenerPos: [camera.position.x, camera.position.y, camera.position.z],
    probedOcclusion: 0,
    probedObstruction: 0,
    backendFrameCount: 0,
  };

  const stepAndProbe = (dt: number): StandaloneAudioSnapshot => {
    emitterMesh.updateMatrixWorld(true);
    camera.updateMatrixWorld(true);
    const telemetry = audio.update(dt);
    const probe = audio.audio.occlusion.probeMeters(
      camera.position.x,
      camera.position.y,
      camera.position.z,
      emitterMesh.position.x,
      emitterMesh.position.y,
      emitterMesh.position.z,
    );
    renderer.render(scene, camera);
    frameCount += 1;
    lastSnapshot = {
      crossOriginIsolated: Boolean(window.crossOriginIsolated),
      activeVoices: telemetry.activeVoices,
      activeVoiceCount: audio.audio.activeVoiceCount,
      emitterPos: [emitterMesh.position.x, emitterMesh.position.y, emitterMesh.position.z],
      listenerPos: [camera.position.x, camera.position.y, camera.position.z],
      probedOcclusion: probe.occlusion,
      probedObstruction: probe.obstruction,
      backendFrameCount: frameCount,
    };
    return lastSnapshot;
  };

  // Initial ticks so DSP & occlusion settle cleanly
  stepAndProbe(1 / 60);
  stepAndProbe(1 / 60);

  let rafId = 0;
  let prevMs = performance.now();
  let disposed = false;
  const tick = (nowMs: number): void => {
    if (disposed) return;
    const dt = Math.min(0.05, Math.max(0.001, (nowMs - prevMs) * 0.001));
    prevMs = nowMs;
    stepAndProbe(dt);
    rafId = window.requestAnimationFrame(tick);
  };
  rafId = window.requestAnimationFrame(tick);

  const api: StandaloneAudioTestApi = {
    async setEmitterPosition(x: number, y: number, z: number): Promise<StandaloneAudioSnapshot> {
      emitterMesh.position.set(x, y, z);
      const snap = stepAndProbe(1 / 60);
      await new Promise((r) => setTimeout(r, 40));
      return stepAndProbe(1 / 60) ?? snap;
    },
    async resume(): Promise<void> {
      await audio.audio.resume();
    },
    getSnapshot(): StandaloneAudioSnapshot {
      return lastSnapshot;
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      window.cancelAnimationFrame(rafId);
      attachment.dispose();
      await audio.dispose();
      wall.geometry.dispose();
      emitterMesh.geometry.dispose();
      renderer.dispose();
    },
  };

  window.__STANDALONE_AUDIO_TEST__ = api;
  window.addEventListener(
    'pagehide',
    () => {
      void api.dispose().catch(() => {});
    },
    { once: true },
  );
  return api;
}
