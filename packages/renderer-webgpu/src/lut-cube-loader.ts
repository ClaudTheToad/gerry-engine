import * as THREE from 'three';

export interface ParsedCubeLut {
  readonly title?: string;
  readonly size: number;
  readonly domainMin: readonly [number, number, number];
  readonly domainMax: readonly [number, number, number];
  readonly data: Float32Array;
}

const MIN_CUBE_LUT_SIZE = 2;
const MAX_CUBE_LUT_SIZE = 64;
export const MAX_CUBE_LUT_BYTES = 16 * 1024 * 1024;
const EPSILON_DOMAIN = 1e-6;

function parseTriplet(parts: readonly string[], lineNum: number, label: string): [number, number, number] {
  if (parts.length !== 3) {
    throw new Error(`Malformed .cube LUT at line ${lineNum}: expected 3 floats for ${label}, got ${parts.length}`);
  }
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  const c = Number(parts[2]);
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)) {
    throw new Error(`Malformed .cube LUT at line ${lineNum}: non-finite ${label} value`);
  }
  return [a, b, c];
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function sampleCubeTableTrilinear(
  data: Float32Array,
  size: number,
  u: number,
  v: number,
  w: number,
): [number, number, number] {
  const maxIdx = size - 1;
  const x = clamp01(u) * maxIdx;
  const y = clamp01(v) * maxIdx;
  const z = clamp01(w) * maxIdx;

  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const z0 = Math.floor(z);
  const x1 = Math.min(maxIdx, x0 + 1);
  const y1 = Math.min(maxIdx, y0 + 1);
  const z1 = Math.min(maxIdx, z0 + 1);

  const tx = x - x0;
  const ty = y - y0;
  const tz = z - z0;

  const at = (ix: number, iy: number, iz: number, ch: number): number =>
    data[((iz * size + iy) * size + ix) * 3 + ch] ?? 0;

  const out: [number, number, number] = [0, 0, 0];
  for (let ch = 0; ch < 3; ch++) {
    const c000 = at(x0, y0, z0, ch);
    const c100 = at(x1, y0, z0, ch);
    const c010 = at(x0, y1, z0, ch);
    const c110 = at(x1, y1, z0, ch);
    const c001 = at(x0, y0, z1, ch);
    const c101 = at(x1, y0, z1, ch);
    const c011 = at(x0, y1, z1, ch);
    const c111 = at(x1, y1, z1, ch);

    const c00 = c000 + (c100 - c000) * tx;
    const c10 = c010 + (c110 - c010) * tx;
    const c01 = c001 + (c101 - c001) * tx;
    const c11 = c011 + (c111 - c011) * tx;

    const c0 = c00 + (c10 - c00) * ty;
    const c1 = c01 + (c11 - c01) * ty;
    out[ch] = c0 + (c1 - c0) * tz;
  }
  return out;
}

/**
 * Synchronous zero-dependency Adobe `.cube` 3D LUT parser (`LUT_3D_SIZE` 2..64,
 * `DOMAIN_MIN` / `DOMAIN_MAX`, `#` comments, `TITLE`).
 */
export function parseCubeLutText(text: string): ParsedCubeLut {
  if (typeof text !== 'string') {
    throw new TypeError('parseCubeLutText expected a string');
  }
  if (text.length > MAX_CUBE_LUT_BYTES) {
    throw new RangeError(
      `.cube LUT text length (${text.length}) exceeds maximum (${MAX_CUBE_LUT_BYTES} bytes)`,
    );
  }

  let title: string | undefined;
  let size: number | undefined;
  let domainMin: [number, number, number] = [0, 0, 0];
  let domainMax: [number, number, number] = [1, 1, 1];
  let data: Float32Array | null = null;
  let cursor = 0;

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    const commentIdx = rawLine.indexOf('#');
    const cleanLine = (commentIdx >= 0 ? rawLine.slice(0, commentIdx) : rawLine).trim();
    if (cleanLine.length === 0) continue;

    const parts = cleanLine.split(/\s+/);
    const head = parts[0]!;
    const headUpper = head.toUpperCase();

    if (headUpper === 'TITLE') {
      const rest = cleanLine.slice(head.length).trim();
      title =
        rest.length >= 2 && rest.startsWith('"') && rest.endsWith('"')
          ? rest.slice(1, -1)
          : rest;
      continue;
    }

    if (headUpper === 'LUT_1D_SIZE') {
      throw new Error('Unsupported .cube LUT_1D_SIZE: only 3D LUTs (LUT_3D_SIZE) are supported');
    }

    if (headUpper === 'LUT_1D_INPUT_RANGE') {
      continue;
    }

    if (headUpper === 'LUT_3D_SIZE') {
      if (parts.length !== 2) {
        throw new Error(`Malformed .cube LUT at line ${i + 1}: expected LUT_3D_SIZE <N>`);
      }
      const parsedSize = Number(parts[1]);
      if (
        !Number.isInteger(parsedSize) ||
        parsedSize < MIN_CUBE_LUT_SIZE ||
        parsedSize > MAX_CUBE_LUT_SIZE
      ) {
        throw new Error(
          `Invalid LUT_3D_SIZE '${parts[1]}' at line ${i + 1}: expected integer in [${MIN_CUBE_LUT_SIZE}, ${MAX_CUBE_LUT_SIZE}]`,
        );
      }
      if (size !== undefined && size !== parsedSize) {
        throw new Error(`Conflicting LUT_3D_SIZE declarations (${size} vs ${parsedSize})`);
      }
      size = parsedSize;
      if (data === null) {
        data = new Float32Array(size * size * size * 3);
      }
      continue;
    }

    if (headUpper === 'DOMAIN_MIN') {
      domainMin = parseTriplet(parts.slice(1), i + 1, 'DOMAIN_MIN');
      continue;
    }

    if (headUpper === 'DOMAIN_MAX') {
      domainMax = parseTriplet(parts.slice(1), i + 1, 'DOMAIN_MAX');
      continue;
    }

    if (/^[A-Z_][A-Z0-9_]*$/i.test(head)) {
      throw new Error(`Unknown .cube LUT keyword '${head}' at line ${i + 1}`);
    }

    if (size === undefined || data === null) {
      throw new Error(`Malformed .cube LUT at line ${i + 1}: RGB sample appeared before LUT_3D_SIZE`);
    }

    const expectedTotal = size * size * size;
    if (cursor >= expectedTotal) {
      throw new Error(
        `Malformed .cube LUT: extra RGB sample at line ${i + 1} (expected ${expectedTotal} entries)`,
      );
    }

    const [r, g, b] = parseTriplet(parts, i + 1, 'RGB sample');
    const off = cursor * 3;
    data[off] = r;
    data[off + 1] = g;
    data[off + 2] = b;
    cursor += 1;
  }

  if (size === undefined || data === null) {
    throw new Error('Malformed .cube LUT: missing LUT_3D_SIZE declaration');
  }

  for (let ch = 0; ch < 3; ch++) {
    if (domainMax[ch]! - domainMin[ch]! <= EPSILON_DOMAIN) {
      throw new Error(
        `Malformed .cube LUT: DOMAIN_MAX[${ch}] (${domainMax[ch]}) must exceed DOMAIN_MIN[${ch}] (${domainMin[ch]})`,
      );
    }
  }

  const expectedTotal = size * size * size;
  if (cursor !== expectedTotal) {
    throw new Error(
      `Malformed .cube LUT: expected ${expectedTotal} RGB entries for size ${size}, got ${cursor}`,
    );
  }

  return {
    ...(title !== undefined ? { title } : {}),
    size,
    domainMin: [domainMin[0], domainMin[1], domainMin[2]] as const,
    domainMax: [domainMax[0], domainMax[1], domainMax[2]] as const,
    data,
  };
}

/** Parses UTF-8 encoded `.cube` LUT bytes synchronously (enforcing 16 MiB cap and strict UTF-8). */
export function parseCubeLutBytes(bytes: Uint8Array): ParsedCubeLut {
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('parseCubeLutBytes expected a Uint8Array');
  }
  if (bytes.byteLength > MAX_CUBE_LUT_BYTES) {
    throw new RangeError(
      `.cube LUT byteLength (${bytes.byteLength}) exceeds maximum (${MAX_CUBE_LUT_BYTES} bytes)`,
    );
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  return parseCubeLutText(text);
}

/**
 * Converts a parsed `.cube` LUT into a filterable `THREE.Data3DTexture` (`RGBAFormat`,
 * `UnsignedByteType`, `LinearFilter`, `ClampToEdgeWrapping`, `NoColorSpace`).
 */
export function createLut3DTextureFromParsedCubeLut(
  parsed: ParsedCubeLut,
  name?: string,
): THREE.Data3DTexture {
  const size = parsed.size;
  const rgba = new Uint8Array(size * size * size * 4);
  const [minR, minG, minB] = parsed.domainMin;
  const [maxR, maxG, maxB] = parsed.domainMax;
  const isUnitDomain =
    Math.abs(minR) < 1e-6 &&
    Math.abs(minG) < 1e-6 &&
    Math.abs(minB) < 1e-6 &&
    Math.abs(maxR - 1) < 1e-6 &&
    Math.abs(maxG - 1) < 1e-6 &&
    Math.abs(maxB - 1) < 1e-6;

  if (isUnitDomain) {
    const count = size * size * size;
    for (let i = 0; i < count; i++) {
      const sOff = i * 3;
      const dOff = i * 4;
      rgba[dOff] = Math.round(clamp01(parsed.data[sOff]!) * 255);
      rgba[dOff + 1] = Math.round(clamp01(parsed.data[sOff + 1]!) * 255);
      rgba[dOff + 2] = Math.round(clamp01(parsed.data[sOff + 2]!) * 255);
      rgba[dOff + 3] = 255;
    }
  } else {
    const invDenomR = 1 / (maxR - minR);
    const invDenomG = 1 / (maxG - minG);
    const invDenomB = 1 / (maxB - minB);
    const invMaxIdx = 1 / Math.max(1, size - 1);
    for (let b = 0; b < size; b++) {
      const nb = (b * invMaxIdx - minB) * invDenomB;
      for (let g = 0; g < size; g++) {
        const ng = (g * invMaxIdx - minG) * invDenomG;
        for (let r = 0; r < size; r++) {
          const nr = (r * invMaxIdx - minR) * invDenomR;
          const [sr, sg, sb] = sampleCubeTableTrilinear(parsed.data, size, nr, ng, nb);
          const dOff = ((b * size + g) * size + r) * 4;
          rgba[dOff] = Math.round(clamp01(sr) * 255);
          rgba[dOff + 1] = Math.round(clamp01(sg) * 255);
          rgba[dOff + 2] = Math.round(clamp01(sb) * 255);
          rgba[dOff + 3] = 255;
        }
      }
    }
  }

  const tex = new THREE.Data3DTexture(rgba, size, size, size);
  tex.name = name ?? parsed.title ?? `CubeLut3D_${size}`;
  tex.format = THREE.RGBAFormat;
  tex.type = THREE.UnsignedByteType;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.wrapR = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = false;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  tex.userData = {
    ...(tex.userData ?? {}),
    lutSize: size,
    ...(parsed.title !== undefined ? { title: parsed.title } : {}),
  };
  return tex;
}

/** Parses `.cube` LUT text and creates a ready-to-bind `THREE.Data3DTexture`. */
export function createLut3DTextureFromCubeText(
  text: string,
  name?: string,
): THREE.Data3DTexture {
  return createLut3DTextureFromParsedCubeLut(parseCubeLutText(text), name);
}

/** Parses `.cube` LUT bytes and creates a ready-to-bind `THREE.Data3DTexture`. */
export function createLut3DTextureFromCubeBytes(
  bytes: Uint8Array,
  name?: string,
): THREE.Data3DTexture {
  return createLut3DTextureFromParsedCubeLut(parseCubeLutBytes(bytes), name);
}
