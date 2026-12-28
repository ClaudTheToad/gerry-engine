import { RENDER_HEADER_BYTE_OFFSETS } from '@gerry-engine/abi';
import type { GameCommandRingEncoder } from './commands';
import type { Camera, CameraPose } from './types';
import type { WasmMemoryViews } from './views';

function quatRotateVec3(
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  vx: number,
  vy: number,
  vz: number,
  out: [number, number, number],
): [number, number, number] {
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  out[0] = vx + qw * tx + (qy * tz - qz * ty);
  out[1] = vy + qw * ty + (qz * tx - qx * tz);
  out[2] = vz + qw * tz + (qx * ty - qy * tx);
  return out;
}

export class GameplayCamera implements Camera {
  private readonly encoder: GameCommandRingEncoder;
  private readonly views: WasmMemoryViews;
  private renderHeaderByteOffset = 0;
  private readonly fwdScratch: [number, number, number] = [0, 0, -1];

  public readonly pose: {
    x: number;
    y: number;
    z: number;
    fx: number;
    fy: number;
    fz: number;
    qx: number;
    qy: number;
    qz: number;
    qw: number;
  } = {
    x: 0,
    y: 0,
    z: 0,
    fx: 0,
    fy: 0,
    fz: -1,
    qx: 0,
    qy: 0,
    qz: 0,
    qw: 1,
  };

  constructor(encoder: GameCommandRingEncoder, views: WasmMemoryViews) {
    this.encoder = encoder;
    this.views = views;
  }

  public bind(renderHeaderByteOffset: number): void {
    this.renderHeaderByteOffset = renderHeaderByteOffset;
  }

  /** Mutates the single flyweight `camera.pose` object in-place once per frame (zero allocations). */
  public syncFromRenderHeader(): void {
    if (!this.views.isBound() || this.renderHeaderByteOffset < 0) return;
    const f32 = this.views.f32;
    const posW = (this.renderHeaderByteOffset + RENDER_HEADER_BYTE_OFFSETS.cameraOriginAndFar) >>> 2;
    const rotW = (this.renderHeaderByteOffset + RENDER_HEADER_BYTE_OFFSETS.cameraRotQuat) >>> 2;
    if (rotW + 3 >= f32.length) return;

    const px = f32[posW] ?? 0;
    const py = f32[posW + 1] ?? 0;
    const pz = f32[posW + 2] ?? 0;

    let qx = f32[rotW] ?? 0;
    let qy = f32[rotW + 1] ?? 0;
    let qz = f32[rotW + 2] ?? 0;
    let qw = f32[rotW + 3] ?? 1;
    const qLen = Math.hypot(qx, qy, qz, qw);
    if (qLen > 1e-6) {
      const inv = 1 / qLen;
      qx *= inv;
      qy *= inv;
      qz *= inv;
      qw *= inv;
    } else {
      qx = 0;
      qy = 0;
      qz = 0;
      qw = 1;
    }

    const fwd = quatRotateVec3(qx, qy, qz, qw, 0, 0, -1, this.fwdScratch);
    this.pose.x = px;
    this.pose.y = py;
    this.pose.z = pz;
    this.pose.fx = fwd[0];
    this.pose.fy = fwd[1];
    this.pose.fz = fwd[2];
    this.pose.qx = qx;
    this.pose.qy = qy;
    this.pose.qz = qz;
    this.pose.qw = qw;
  }

  public set(
    x: number,
    y: number,
    z: number,
    qx: number,
    qy: number,
    qz: number,
    qw: number,
  ): void {
    this.encoder.encodeSetCameraPose(x, y, z, qx, qy, qz, qw);
  }

  public useBuiltinFps(enabled: boolean): void {
    this.encoder.encodeSetCameraMode(enabled);
  }
}

export type { CameraPose };
