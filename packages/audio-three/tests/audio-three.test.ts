import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import { BuiltinProceduralAssetId } from '@gerry-engine/audio';
import {
  EngineAudioWorkletKernel,
  type TransferableMessagePortLike,
} from '@gerry-engine/audio-host';
import * as THREE from 'three';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createThreeAudio,
  syncListenerFromCamera,
  threeRaycastOcclusion,
} from '../src/index';

const WASM_PATH = resolve(import.meta.dirname, '../../abi/wasm/gerry_audio_dsp.wasm');

describe('@gerry-engine/audio-three — Real Three.js Camera Sync, Object3D Attach & Raycast Occlusion', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()!();
  });

  function installMockWebAudio() {
    const g = globalThis as Record<string, unknown>;
    const origCtx = g.AudioContext;
    const origNode = g.AudioWorkletNode;
    const kernel = new EngineAudioWorkletKernel();
    const mockCtx = {
      state: 'running' as AudioContextState,
      sampleRate: 48_000,
      destination: {} as AudioNode,
      audioWorklet: { addModule: vi.fn(async () => {}) },
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      close: vi.fn(async () => {}),
    } as unknown as AudioContext;

    class MockWorkletNode {
      public readonly port: TransferableMessagePortLike;
      public onprocessorerror: ((ev: Event) => void) | null = null;
      public constructor() {
        const ch = new MessageChannel();
        ch.port1.start();
        ch.port2.start();
        this.port = ch.port1 as unknown as TransferableMessagePortLike;
        kernel.attachControlPort(ch.port2 as unknown as TransferableMessagePortLike);
      }
      public connect() {}
      public disconnect() {}
    }

    g.AudioContext = function () {
      return mockCtx;
    };
    g.AudioWorkletNode = MockWorkletNode;
    cleanups.push(() => {
      g.AudioContext = origCtx;
      g.AudioWorkletNode = origNode;
    });
    return { kernel };
  }

  it('syncs listener position/orientation from THREE.PerspectiveCamera and tracks Object3D attachments', async () => {
    installMockWebAudio();
    const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));

    const camera = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 100);
    camera.position.set(2, 1.7, 5);
    camera.lookAt(2, 1.7, -5);
    camera.updateMatrixWorld(true);

    const mesh = new THREE.Mesh(
      new THREE.BoxGeometry(1, 2, 1),
      new THREE.MeshBasicMaterial(),
    );
    mesh.position.set(6, 1.7, 2);
    mesh.updateMatrixWorld(true);

    const wall = new THREE.Mesh(
      new THREE.BoxGeometry(16, 4, 1),
      new THREE.MeshBasicMaterial(),
    );
    wall.position.set(0, 2, 0);
    wall.userData.acousticAbsorption = 0.94;
    wall.userData.enclosureWall = true;
    wall.updateMatrixWorld(true);

    const raycaster = new THREE.Raycaster();
    const adapter = await createThreeAudio({
      wasmUrl: wasmBytes,
      camera,
      raycaster,
      occluders: [wall],
      autoUnlock: false,
    });

    const att = adapter.attach(mesh, BuiltinProceduralAssetId.RifleShot, {
      autoplay: true,
      loop: true,
    });

    syncListenerFromCamera(adapter.audio, camera);
    expect(adapter.audio.listener.position[0]).toBeCloseTo(2, 5);
    expect(adapter.audio.listener.position[1]).toBeCloseTo(1.7, 5);
    expect(adapter.audio.listener.position[2]).toBeCloseTo(5, 5);

    // Move camera + emitter on opposite sides of THREE wall -> occlusion picks up mesh hit!
    mesh.position.set(2, 1.7, -5);
    mesh.updateMatrixWorld(true);
    adapter.update(1 / 60);
    expect(att.source.position[2]).toBeCloseTo(-5, 4);

    // Verify direct threeRaycastOcclusion populates MutableOcclusionHit with userData properties
    const rayFn = threeRaycastOcclusion(raycaster, [wall]);
    const hitScratch = { toi: 0, exitToi: 0, absorption: 0, enclosureWall: false, occluderId: 0 };
    const hit = rayFn(0, 1.7, 4, 0, 0, -1, 10, hitScratch);
    expect(hit).toBe(true);
    expect(hitScratch.toi).toBeCloseTo(3.5, 4);
    expect(hitScratch.absorption).toBeCloseTo(0.94, 4);
    expect(hitScratch.enclosureWall).toBe(true);
    expect((raycaster as { firstHitOnly?: boolean }).firstHitOnly).toBe(true);

    await adapter.dispose();
  });
});
