import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { MessageChannel } from 'node:worker_threads';
import { BuiltinProceduralAssetId } from '@gerry-engine/audio';
import {
  EngineAudioWorkletKernel,
  type TransferableMessagePortLike,
} from '@gerry-engine/audio-host';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  type BabylonCameraLike,
  type BabylonRayLike,
  type BabylonSceneLike,
  type BabylonTransformNodeLike,
  babylonPickOcclusion,
  createBabylonAudio,
  eulerYawPitchRollToQuaternion,
  mirrorZPosition,
  mirrorZQuaternion,
} from '../src/index';

const WASM_PATH = resolve(import.meta.dirname, '../../abi/wasm/gerry_audio_dsp.wasm');

function quatToMat3(qx: number, qy: number, qz: number, qw: number): number[] {
  const xx = qx * qx;
  const yy = qy * qy;
  const zz = qz * qz;
  const xy = qx * qy;
  const xz = qx * qz;
  const yz = qy * qz;
  const wx = qw * qx;
  const wy = qw * qy;
  const wz = qw * qz;
  return [
    1 - 2 * (yy + zz),
    2 * (xy - wz),
    2 * (xz + wy),
    2 * (xy + wz),
    1 - 2 * (xx + zz),
    2 * (yz - wx),
    2 * (xz - wy),
    2 * (yz + wx),
    1 - 2 * (xx + yy),
  ];
}

describe('@gerry-engine/audio-babylon — Handedness Z-Mirror Math, TransformNode Follow & Pick Occlusion', () => {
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

  it('satisfies exact 3x3 conjugacy R_rh = S * R_lh * S for Z-mirror quaternion math', () => {
    const euler: [number, number, number, number] = [0, 0, 0, 1];
    eulerYawPitchRollToQuaternion(0.35, -0.75, 0.2, euler);

    const mirrored: [number, number, number, number] = [0, 0, 0, 1];
    mirrorZQuaternion(euler[0], euler[1], euler[2], euler[3], mirrored, false);

    const R = quatToMat3(euler[0], euler[1], euler[2], euler[3]);
    const Rm = quatToMat3(mirrored[0], mirrored[1], mirrored[2], mirrored[3]);

    // S = diag(1, 1, -1) conjugation flips signs of indices with exactly one Z axis
    const signs = [1, 1, -1, 1, 1, -1, -1, -1, 1];
    for (let i = 0; i < 9; i++) {
      expect(Rm[i]).toBeCloseTo(R[i]! * signs[i]!, 6);
    }

    const pOut: [number, number, number] = [0, 0, 0];
    expect(mirrorZPosition(3, 4, 5, pOut, false)).toEqual([3, 4, -5]);
    expect(mirrorZPosition(3, 4, 5, pOut, true)).toEqual([3, 4, 5]);
  });

  it('syncs left-handed and right-handed scenes cleanly with transform follow & babylonPickOcclusion', async () => {
    installMockWebAudio();
    const wasmBytes = new Uint8Array(readFileSync(WASM_PATH));

    const capturedRays: Array<{ ox: number; oy: number; oz: number; dx: number; dy: number; dz: number }> = [];
    const lhScene: BabylonSceneLike = {
      useRightHandedSystem: false,
      pickWithRay(ray: BabylonRayLike) {
        capturedRays.push({
          ox: ray.origin.x,
          oy: ray.origin.y,
          oz: ray.origin.z,
          dx: ray.direction.x,
          dy: ray.direction.y,
          dz: ray.direction.z,
        });
        return {
          hit: true,
          distance: 4.5,
          pickedMesh: {
            uniqueId: 99,
            metadata: { acousticAbsorption: 0.85, enclosureWall: true, acousticThicknessM: 0.5 },
          },
        };
      },
    };

    const camera: BabylonCameraLike = {
      position: { x: 1, y: 1.7, z: 6 }, // In RH DSP space: (1, 1.7, -6)
      rotation: { x: 0, y: Math.PI * 0.5, z: 0 },
      getScene: () => lhScene,
    };

    const adapter = await createBabylonAudio({
      wasmUrl: wasmBytes,
      scene: lhScene,
      camera,
      autoUnlock: false,
    });

    const node: BabylonTransformNodeLike = {
      position: { x: 4, y: 1.7, z: 10 },
      getScene: () => lhScene,
    };
    const att = adapter.attach(node, BuiltinProceduralAssetId.RifleShot, { autoplay: true });
    adapter.update(1 / 60);

    expect(adapter.audio.listener.position[2]).toBeCloseTo(-6, 5);
    expect(att.source.position[2]).toBeCloseTo(-10, 5);

    // Move node and verify tracked position updates
    (node as { position: { x: number; y: number; z: number } }).position = { x: 4, y: 1.7, z: -2 };
    adapter.update(1 / 60);
    expect(att.source.position[2]).toBeCloseTo(2, 5);

    // Test babylonPickOcclusion converts RH probe back into Babylon LH ray space
    const pickFn = babylonPickOcclusion(lhScene);
    const outHit = { toi: 0, exitToi: 0, absorption: 0, enclosureWall: false, occluderId: 0 };
    expect(pickFn(0, 1.7, -5, 0, 0, -1, 20, outHit)).toBe(true);
    expect(capturedRays[capturedRays.length - 1]).toEqual({
      ox: 0,
      oy: 1.7,
      oz: 5,
      dx: 0,
      dy: 0,
      dz: 1,
    });
    expect(outHit.toi).toBeCloseTo(4.5, 5);
    expect(outHit.exitToi).toBeCloseTo(5.0, 5);
    expect(outHit.enclosureWall).toBe(true);

    // Escape hatch: useRightHandedSystem = true disables Z mirror
    const rhScene: BabylonSceneLike = {
      useRightHandedSystem: true,
      pickWithRay: lhScene.pickWithRay,
    };
    const rhPick = babylonPickOcclusion(rhScene);
    expect(rhPick(0, 1.7, -5, 0, 0, -1, 20, outHit)).toBe(true);
    expect(capturedRays[capturedRays.length - 1]!.oz).toBe(-5);
    expect(capturedRays[capturedRays.length - 1]!.dz).toBe(-1);

    await adapter.dispose();
  });
});
