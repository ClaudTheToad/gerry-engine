import type { QuatTuple, Vec3Tuple } from './occlusion/types';

export class AudioListener {
  public posX = 0;
  public posY = 0;
  public posZ = 0;

  public quatX = 0;
  public quatY = 0;
  public quatZ = 0;
  public quatW = 1;

  public velX = 0;
  public velY = 0;
  public velZ = 0;

  public posDirty = true;
  public rotDirty = true;

  public get position(): Vec3Tuple {
    return [this.posX, this.posY, this.posZ];
  }

  public get quaternion(): QuatTuple {
    return [this.quatX, this.quatY, this.quatZ, this.quatW];
  }

  public get velocity(): Vec3Tuple {
    return [this.velX, this.velY, this.velZ];
  }

  public setPosition(x: number, y: number, z: number): void {
    if (
      Math.abs(x - this.posX) > 1e-6 ||
      Math.abs(y - this.posY) > 1e-6 ||
      Math.abs(z - this.posZ) > 1e-6
    ) {
      this.posX = x;
      this.posY = y;
      this.posZ = z;
      this.posDirty = true;
    }
  }

  public setOrientation(qx: number, qy: number, qz: number, qw: number): void {
    const len = Math.hypot(qx, qy, qz, qw);
    if (!(len > 1e-6)) return;
    const inv = 1 / len;
    const nx = qx * inv;
    const ny = qy * inv;
    const nz = qz * inv;
    const nw = qw * inv;
    if (
      Math.abs(nx - this.quatX) > 1e-6 ||
      Math.abs(ny - this.quatY) > 1e-6 ||
      Math.abs(nz - this.quatZ) > 1e-6 ||
      Math.abs(nw - this.quatW) > 1e-6
    ) {
      this.quatX = nx;
      this.quatY = ny;
      this.quatZ = nz;
      this.quatW = nw;
      this.rotDirty = true;
    }
  }

  /**
   * Computes camera orientation quaternion matching right-handed Y-up `-Z` forward.
   */
  public setLookAt(
    forwardX: number,
    forwardY: number,
    forwardZ: number,
    upX = 0,
    upY = 1,
    upZ = 0,
  ): void {
    // Camera +Z axis points opposite forward
    const fLen = Math.hypot(forwardX, forwardY, forwardZ);
    if (!(fLen > 1e-6)) return;
    const zx = -forwardX / fLen;
    const zy = -forwardY / fLen;
    const zz = -forwardZ / fLen;

    // right = normalize(cross(up, +Z))
    let rx = upY * zz - upZ * zy;
    let ry = upZ * zx - upX * zz;
    let rz = upX * zy - upY * zx;
    const rLen = Math.hypot(rx, ry, rz);
    if (!(rLen > 1e-6)) return;
    rx /= rLen;
    ry /= rLen;
    rz /= rLen;

    // trueUp = cross(+Z, right)
    const ux = zy * rz - zz * ry;
    const uy = zz * rx - zx * rz;
    const uz = zx * ry - zy * rx;

    // Orthonormal 3x3 columns [right, trueUp, +Z] -> quaternion
    const m00 = rx;
    const m01 = ux;
    const m02 = zx;
    const m10 = ry;
    const m11 = uy;
    const m12 = zy;
    const m20 = rz;
    const m21 = uz;
    const m22 = zz;
    const trace = m00 + m11 + m22;
    let qx = 0;
    let qy = 0;
    let qz = 0;
    let qw = 1;
    if (trace > 0) {
      const s = 0.5 / Math.sqrt(trace + 1);
      qw = 0.25 / s;
      qx = (m21 - m12) * s;
      qy = (m02 - m20) * s;
      qz = (m10 - m01) * s;
    } else if (m00 > m11 && m00 > m22) {
      const s = 2 * Math.sqrt(1 + m00 - m11 - m22);
      qw = (m21 - m12) / s;
      qx = 0.25 * s;
      qy = (m01 + m10) / s;
      qz = (m02 + m20) / s;
    } else if (m11 > m22) {
      const s = 2 * Math.sqrt(1 + m11 - m00 - m22);
      qw = (m02 - m20) / s;
      qx = (m01 + m10) / s;
      qy = 0.25 * s;
      qz = (m12 + m21) / s;
    } else {
      const s = 2 * Math.sqrt(1 + m22 - m00 - m11);
      qw = (m10 - m01) / s;
      qx = (m02 + m20) / s;
      qy = (m12 + m21) / s;
      qz = 0.25 * s;
    }
    this.setOrientation(qx, qy, qz, qw);
  }

  public setVelocity(vx: number, vy: number, vz: number): void {
    this.velX = Number.isFinite(vx) ? vx : 0;
    this.velY = Number.isFinite(vy) ? vy : 0;
    this.velZ = Number.isFinite(vz) ? vz : 0;
  }
}
