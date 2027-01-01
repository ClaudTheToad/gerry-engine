/**
 * Octahedral unit-normal encoder/decoder for `R8G8B8A8_UNORM` VAT normal textures.
 * Uses 2x2 best-dot rounding (Cigolle et al. 2014) to minimize 3D angular error
 * on the non-linear octahedral projection (`RG` channels, `BA = 0`).
 */

/**
 * Decodes `[r, g]` (`0..255` UNORM8) back to a unit 3D normal `[nx, ny, nz]`.
 * @returns {[number, number, number]}
 */
export function decodeOctUnorm8(r, g) {
  const ox = (r / 255) * 2 - 1;
  const oy = (g / 255) * 2 - 1;
  const nz = 1 - Math.abs(ox) - Math.abs(oy);
  const t = Math.max(0, -nz);
  const nx = ox + (ox >= 0 ? -t : t);
  const ny = oy + (oy >= 0 ? -t : t);
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

/**
 * Encodes a unit 3D normal `[nx, ny, nz]` to `[r, g]` in `0..255` (`UNORM8`)
 * by selecting the optimal neighbor among the 4 enclosing octahedral grid points.
 * @returns {[number, number]}
 */
export function encodeOctUnorm8(nx, ny, nz) {
  if (!Number.isFinite(nx) || !Number.isFinite(ny) || !Number.isFinite(nz)) {
    throw new Error(`Non-finite normal component [${nx}, ${ny}, ${nz}].`);
  }
  const len = Math.hypot(nx, ny, nz);
  const invLen = len > 1e-12 ? 1 / len : 0;
  const ux = invLen > 0 ? nx * invLen : 0;
  const uy = invLen > 0 ? ny * invLen : 1;
  const uz = invLen > 0 ? nz * invLen : 0;

  const invL1 = 1 / Math.max(1e-8, Math.abs(ux) + Math.abs(uy) + Math.abs(uz));
  let ox = ux * invL1;
  let oy = uy * invL1;
  if (uz < 0) {
    const tx = (1 - Math.abs(oy)) * (ox >= 0 ? 1 : -1);
    const ty = (1 - Math.abs(ox)) * (oy >= 0 ? 1 : -1);
    ox = tx;
    oy = ty;
  }

  const fx = Math.max(0, Math.min(255, (ox * 0.5 + 0.5) * 255));
  const fy = Math.max(0, Math.min(255, (oy * 0.5 + 0.5) * 255));
  const rx0 = Math.floor(fx);
  const rx1 = Math.min(255, rx0 + 1);
  const ry0 = Math.floor(fy);
  const ry1 = Math.min(255, ry0 + 1);

  let bestDot = -2;
  let bestR = rx0;
  let bestG = ry0;
  for (const r of [rx0, rx1]) {
    for (const g of [ry0, ry1]) {
      const [dx, dy, dz] = decodeOctUnorm8(r, g);
      const d = ux * dx + uy * dy + uz * dz;
      if (d > bestDot) {
        bestDot = d;
        bestR = r;
        bestG = g;
      }
    }
  }
  return [bestR, bestG];
}
