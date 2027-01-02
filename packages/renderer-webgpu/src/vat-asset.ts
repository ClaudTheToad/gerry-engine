import * as THREE from 'three';
import {
  KHR_SUPERCOMPRESSION_NONE,
  KHR_SUPERCOMPRESSION_ZSTD,
  VK_FORMAT_R16G16B16A16_SFLOAT,
  VK_FORMAT_R32G32B32A32_SFLOAT,
  VK_FORMAT_R8G8B8A8_UNORM,
  VK_FORMAT_R8G8_UNORM,
  read as readKtx2Container,
  type Ktx2Container,
} from 'three/addons/libs/ktx-parse.module.js';
import { ZSTDDecoder } from 'three/addons/libs/zstddec.module.js';

export const VAT_ASSET_FORMAT = 'gerry.vat/1' as const;
export const VAT_DEFAULT_TEX_WIDTH = 2048 as const;
export const VAT_MAX_CLIPS = 32 as const;
export const VAT_MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
export const VAT_MAX_TEXTURE_DIMENSION = 16384 as const;

export function assertNoPrototypePollution(value: unknown, label = 'gerry.vat/1 JSON'): void {
  const seen = new Set<object>();
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
      continue;
    }
    const proto = Object.getPrototypeOf(cur);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`Invalid ${label}: non-plain object prototype.`);
    }
    const rec = cur as Record<string, unknown>;
    for (const key of Object.getOwnPropertyNames(rec)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new Error(`Invalid ${label}: forbidden prototype-pollution key '${key}'.`);
      }
      stack.push(rec[key]);
    }
  }
}

/**
 * Maximum normalized animation phase (`1 - 2^-15`) so `clipId + phase` in IEEE-754 `f32`
 * never rounds up into `clipId + 1` (`floor(clipPhase) === clipId`).
 */
export const VAT_MAX_PHASE_F32 = 32767 / 32768;

export interface VatClipMeta {
  readonly id?: number;
  readonly name?: string;
  readonly firstFrame: number;
  readonly frameCount: number;
  readonly loop?: boolean;
  readonly fps?: number;
}

export interface VatCanonicalTextureMeta {
  readonly file?: string;
  readonly vkFormat?: string;
  readonly width: number;
  readonly height: number;
  readonly precision?: string;
  readonly supercompression?: string;
  readonly encoding?: string;
  readonly layout?: string;
}

export interface VatCanonicalMeshMeta {
  readonly file?: string;
  readonly vertexCount: number;
  readonly triangleCount?: number;
  readonly bindBounds?: readonly [
    readonly [number, number, number],
    readonly [number, number, number],
  ];
  readonly cullRadius?: number;
}

export interface VatAssetMetadata {
  readonly schema?: typeof VAT_ASSET_FORMAT;
  readonly format: typeof VAT_ASSET_FORMAT;
  readonly mesh?: VatCanonicalMeshMeta;
  readonly textures?: {
    readonly position: VatCanonicalTextureMeta;
    readonly normal?: VatCanonicalTextureMeta;
  };
  readonly vertexCount: number;
  readonly texWidth: number;
  readonly texHeight: number;
  readonly posScale: number;
  readonly aabbMin?: readonly [number, number, number];
  readonly aabbMax?: readonly [number, number, number];
  readonly clipTableHash?: number;
  readonly clips: readonly VatClipMeta[];
}

export interface VatAssetTextures {
  readonly metadata: VatAssetMetadata;
  readonly posTex: THREE.DataTexture;
  readonly nrmTex: THREE.DataTexture | null;
  readonly clipTable: THREE.Vector4[];
  readonly clipTableHash: number;
  dispose(): void;
}

let sharedZstdDecoderPromise: Promise<ZSTDDecoder> | null = null;

async function getZstdDecoder(): Promise<ZSTDDecoder> {
  if (!sharedZstdDecoderPromise) {
    const decoder = new ZSTDDecoder();
    sharedZstdDecoderPromise = decoder.init().then(() => decoder);
  }
  return sharedZstdDecoderPromise;
}

const vatHashTextEncoder = new TextEncoder();

function parseVec3Tuple(value: unknown): [number, number, number] | undefined {
  if (!Array.isArray(value) || value.length < 3) return undefined;
  const x = Number(value[0]);
  const y = Number(value[1]);
  const z = Number(value[2]);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return undefined;
  return [x, y, z];
}

/**
 * Parses and validates a `gerry.vat/1` JSON metadata object or string.
 * Supports canonical `tools/asset-cooker/vat/bake.mjs` manifests (`schema: 'gerry.vat/1'`)
 * and preserves a deprecated fallback for flat `{ format: 'gerry.vat/1', vertexCount, ... }` fixtures.
 */
export function parseVatMetadata(input: string | Record<string, unknown>): VatAssetMetadata {
  const raw: unknown = typeof input === 'string' ? JSON.parse(input) : input;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Invalid gerry.vat/1 metadata: expected JSON object');
  }
  assertNoPrototypePollution(raw, 'gerry.vat/1 metadata');
  const obj = raw as Record<string, unknown>;
  const isCanonicalSchema = obj.schema === VAT_ASSET_FORMAT;
  const isDeprecatedFlat = !isCanonicalSchema && obj.format === VAT_ASSET_FORMAT;

  if (!isCanonicalSchema && !isDeprecatedFlat) {
    throw new Error(
      `Unsupported VAT metadata schema/format "${String(obj.schema ?? obj.format)}" (expected "${VAT_ASSET_FORMAT}")`,
    );
  }

  let vertexCount: number;
  let texWidth: number;
  let rawTexHeight: unknown;
  let aabbMin: [number, number, number] | undefined;
  let aabbMax: [number, number, number] | undefined;
  let meshMeta: VatCanonicalMeshMeta | undefined;
  let texturesMeta: VatAssetMetadata['textures'] | undefined;

  if (isCanonicalSchema) {
    const rawMesh = obj.mesh;
    if (!rawMesh || typeof rawMesh !== 'object') {
      throw new Error('Invalid gerry.vat/1 metadata: missing mesh descriptor');
    }
    const meshRec = rawMesh as Record<string, unknown>;
    vertexCount = Number(meshRec.vertexCount);

    const rawTextures = obj.textures;
    if (!rawTextures || typeof rawTextures !== 'object') {
      throw new Error('Invalid gerry.vat/1 metadata: missing textures descriptor');
    }
    const texRec = rawTextures as Record<string, unknown>;
    const rawPos = texRec.position;
    if (!rawPos || typeof rawPos !== 'object') {
      throw new Error('Invalid gerry.vat/1 metadata: missing textures.position descriptor');
    }
    const posRec = rawPos as Record<string, unknown>;
    texWidth = posRec.width === undefined ? VAT_DEFAULT_TEX_WIDTH : Number(posRec.width);
    rawTexHeight = posRec.height;

    const rawBounds = Array.isArray(meshRec.bindBounds) ? meshRec.bindBounds : null;
    if (rawBounds && rawBounds.length >= 2) {
      aabbMin = parseVec3Tuple(rawBounds[0]);
      aabbMax = parseVec3Tuple(rawBounds[1]);
    }
    aabbMin ??= parseVec3Tuple(obj.aabbMin);
    aabbMax ??= parseVec3Tuple(obj.aabbMax);

    meshMeta = {
      file: typeof meshRec.file === 'string' ? meshRec.file : undefined,
      vertexCount,
      triangleCount:
        meshRec.triangleCount !== undefined && Number.isFinite(Number(meshRec.triangleCount))
          ? Number(meshRec.triangleCount)
          : undefined,
      bindBounds: aabbMin && aabbMax ? [aabbMin, aabbMax] : undefined,
      cullRadius:
        meshRec.cullRadius !== undefined && Number.isFinite(Number(meshRec.cullRadius))
          ? Number(meshRec.cullRadius)
          : undefined,
    };

    const posMeta: VatCanonicalTextureMeta = {
      file: typeof posRec.file === 'string' ? posRec.file : undefined,
      vkFormat: typeof posRec.vkFormat === 'string' ? posRec.vkFormat : undefined,
      width: texWidth,
      height: Number(posRec.height ?? 1),
      precision: typeof posRec.precision === 'string' ? posRec.precision : undefined,
      supercompression:
        typeof posRec.supercompression === 'string' ? posRec.supercompression : undefined,
      encoding: typeof posRec.encoding === 'string' ? posRec.encoding : undefined,
      layout: typeof posRec.layout === 'string' ? posRec.layout : undefined,
    };

    let normalMeta: VatCanonicalTextureMeta | undefined;
    if (texRec.normal && typeof texRec.normal === 'object') {
      const nrmRec = texRec.normal as Record<string, unknown>;
      normalMeta = {
        file: typeof nrmRec.file === 'string' ? nrmRec.file : undefined,
        vkFormat: typeof nrmRec.vkFormat === 'string' ? nrmRec.vkFormat : undefined,
        width: nrmRec.width === undefined ? texWidth : Number(nrmRec.width),
        height: nrmRec.height === undefined ? Number(posMeta.height) : Number(nrmRec.height),
        precision: typeof nrmRec.precision === 'string' ? nrmRec.precision : undefined,
        supercompression:
          typeof nrmRec.supercompression === 'string' ? nrmRec.supercompression : undefined,
        encoding: typeof nrmRec.encoding === 'string' ? nrmRec.encoding : undefined,
        layout: typeof nrmRec.layout === 'string' ? nrmRec.layout : undefined,
      };
    }

    texturesMeta = {
      position: posMeta,
      normal: normalMeta,
    };
  } else {
    // Deprecated flat gerry.vat/1 fixture fallback
    vertexCount = Number(obj.vertexCount);
    texWidth = obj.texWidth === undefined ? VAT_DEFAULT_TEX_WIDTH : Number(obj.texWidth);
    rawTexHeight = obj.texHeight;
    aabbMin = parseVec3Tuple(obj.aabbMin);
    aabbMax = parseVec3Tuple(obj.aabbMax);
  }

  if (!Number.isInteger(vertexCount) || vertexCount <= 0) {
    throw new RangeError(`Invalid VAT vertexCount: ${String(vertexCount)}`);
  }

  if (!Number.isInteger(texWidth) || texWidth <= 0) {
    throw new RangeError(`Invalid VAT texWidth: ${String(texWidth)}`);
  }

  if (!Array.isArray(obj.clips) || obj.clips.length === 0) {
    throw new Error('Invalid gerry.vat/1 metadata: clips array must be non-empty');
  }

  let maxEndFrame = 0;
  const clips: VatClipMeta[] = obj.clips.map((c, idx) => {
    if (!c || typeof c !== 'object') {
      throw new Error(`Invalid VAT clip at index ${idx}`);
    }
    const rec = c as Record<string, unknown>;
    const id =
      typeof rec.id === 'number' && Number.isInteger(rec.id) && rec.id >= 0 ? rec.id : idx;
    const firstFrame = Number(rec.firstFrame);
    const frameCount = Number(rec.frameCount);
    if (!Number.isInteger(firstFrame) || firstFrame < 0) {
      throw new RangeError(`Invalid VAT clip[${idx}].firstFrame: ${String(rec.firstFrame)}`);
    }
    if (!Number.isInteger(frameCount) || frameCount <= 0) {
      throw new RangeError(`Invalid VAT clip[${idx}].frameCount: ${String(rec.frameCount)}`);
    }
    const endFrame = firstFrame + frameCount;
    if (endFrame > maxEndFrame) maxEndFrame = endFrame;
    return {
      id,
      name: typeof rec.name === 'string' && rec.name.length > 0 ? rec.name : `clip_${idx}`,
      firstFrame,
      frameCount,
      loop: rec.loop === undefined ? true : Boolean(rec.loop),
      fps: typeof rec.fps === 'number' && Number.isFinite(rec.fps) ? rec.fps : 30,
    };
  });

  const minTexHeight = Math.ceil((maxEndFrame * vertexCount) / texWidth);
  const texHeight =
    rawTexHeight === undefined ? Math.max(1, minTexHeight) : Number(rawTexHeight);
  if (!Number.isInteger(texHeight) || texHeight < minTexHeight) {
    throw new RangeError(
      `Invalid VAT texHeight (${String(rawTexHeight)}): must be >= ${minTexHeight} for ${maxEndFrame} frames * ${vertexCount} verts`,
    );
  }

  const posScale = obj.posScale === undefined ? 1.0 : Number(obj.posScale);
  if (!Number.isFinite(posScale) || posScale <= 0) {
    throw new RangeError(`Invalid VAT posScale: ${String(obj.posScale)}`);
  }

  const parsed: VatAssetMetadata = {
    schema: isCanonicalSchema ? VAT_ASSET_FORMAT : undefined,
    format: VAT_ASSET_FORMAT,
    mesh: meshMeta,
    textures: texturesMeta,
    vertexCount,
    texWidth,
    texHeight,
    posScale,
    aabbMin,
    aabbMax,
    clips,
  };

  const computedHash = computeVatClipTableHash(parsed);
  if (obj.clipTableHash !== undefined) {
    const rawHashNum = Number(obj.clipTableHash);
    if (!Number.isFinite(rawHashNum) || rawHashNum < 0) {
      throw new RangeError(`Invalid VAT clipTableHash: ${String(obj.clipTableHash)}`);
    }
    const manifestHash = rawHashNum >>> 0;
    if (manifestHash !== computedHash) {
      throw new Error(
        `VAT clipTableHash mismatch: manifest has ${manifestHash}, computed ${computedHash}`,
      );
    }
  }

  return {
    ...parsed,
    clipTableHash: computedHash,
  };
}

/**
 * Builds the `uniformArray` `Vector4[]` clip table consumed by `tsl-vat.ts`:
 * `(firstFrame, frameCount, loop ? 1 : 0, vertexCount)`.
 */
export function buildVatClipTableArray(
  meta: VatAssetMetadata,
  padToLength: number = VAT_MAX_CLIPS,
): THREE.Vector4[] {
  const len = Math.max(meta.clips.length, padToLength);
  const out: THREE.Vector4[] = new Array(len);
  const fallback = meta.clips[0]!;
  for (let i = 0; i < len; i++) {
    const clip = meta.clips[i] ?? fallback;
    out[i] = new THREE.Vector4(
      clip.firstFrame,
      clip.frameCount,
      clip.loop === false ? 0 : 1,
      meta.vertexCount,
    );
  }
  return out;
}

/**
 * Computes canonical UTF-8 FNV-1a-32 hash matching `tools/asset-cooker/vat/bake.mjs`
 * (`"${id}:${name}:${firstFrame}:${frameCount}:${loop?1:0}:${vertexCount}"` joined by `|`)
 * and `RenderAnimHeader.clipTableHash`.
 */
export function computeVatClipTableHash(meta: VatAssetMetadata): number {
  const parts: string[] = [];
  for (let i = 0; i < meta.clips.length; i++) {
    const clip = meta.clips[i]!;
    const id = typeof clip.id === 'number' && Number.isInteger(clip.id) ? clip.id : i;
    const name = clip.name ?? `clip_${i}`;
    const loop = clip.loop === false ? 0 : 1;
    parts.push(`${id}:${name}:${clip.firstFrame}:${clip.frameCount}:${loop}:${meta.vertexCount}`);
  }
  const bytes = vatHashTextEncoder.encode(parts.join('|'));
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i]!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Packs `(clipId, phase)` into `RenderAnimRecord.clipPhaseA` with clamp to `[0, 1 - 2^-15]`.
 */
export function encodeAnimClipPhase(clipId: number, phase: number): number {
  const c = Math.max(0, Math.min(255, Math.floor(clipId)));
  const p = Number.isFinite(phase) ? Math.max(0, Math.min(VAT_MAX_PHASE_F32, phase)) : 0;
  return c + p;
}

/**
 * Unpacks `(clipId, phase)` from `RenderAnimRecord.clipPhaseA`.
 */
export function decodeAnimClipPhase(
  clipPhaseF32: number,
  out: [number, number] = [0, 0],
): [number, number] {
  const safe = Number.isFinite(clipPhaseF32) && clipPhaseF32 >= 0 ? clipPhaseF32 : 0;
  const clip = Math.floor(safe);
  out[0] = clip;
  out[1] = Math.max(0, Math.min(VAT_MAX_PHASE_F32, safe - clip));
  return out;
}

/**
 * Encodes a unit 3D normal into `[0, 255]` octahedral UNORM8 pair matching TSL decode.
 */
export function encodeOctNormalUNorm8(
  nx: number,
  ny: number,
  nz: number,
  out: [number, number] = [128, 128],
): [number, number] {
  const invL1 = 1 / (Math.abs(nx) + Math.abs(ny) + Math.abs(nz) || 1);
  let ox = nx * invL1;
  let oy = ny * invL1;
  if (nz < 0) {
    const wrappedX = (1 - Math.abs(oy)) * (ox >= 0 ? 1 : -1);
    const wrappedY = (1 - Math.abs(ox)) * (oy >= 0 ? 1 : -1);
    ox = wrappedX;
    oy = wrappedY;
  }
  out[0] = Math.max(0, Math.min(255, Math.round((ox * 0.5 + 0.5) * 255)));
  out[1] = Math.max(0, Math.min(255, Math.round((oy * 0.5 + 0.5) * 255)));
  return out;
}

/**
 * Decodes `[0, 1]` octahedral UNORM8 components back into a unit 3D normal.
 */
export function decodeOctNormalUNorm(
  ux: number,
  uy: number,
  out: [number, number, number] = [0, 1, 0],
): [number, number, number] {
  let x = ux * 2 - 1;
  let y = uy * 2 - 1;
  const z = 1 - Math.abs(x) - Math.abs(y);
  if (z < 0) {
    const oldX = x;
    const oldY = y;
    x = oldX - Math.sign(oldX) * -z;
    y = oldY - Math.sign(oldY) * -z;
  }
  const invLen = 1 / (Math.hypot(x, y, z) || 1);
  out[0] = x * invLen;
  out[1] = y * invLen;
  out[2] = z * invLen;
  return out;
}

/**
 * Pure-CPU reference matching `tsl-vat.ts` frame indexing and linear interpolation.
 */
export function vatSampleCpu(
  meta: VatAssetMetadata,
  posTexelsRgba: ArrayLike<number>,
  vertexIdx: number,
  clipPhaseF32: number,
  outPosDelta: [number, number, number] = [0, 0, 0],
  nrmTexelsRgba?: ArrayLike<number> | null,
  outNormal?: [number, number, number],
  nrmChannels: 2 | 4 = 4,
): [number, number, number] {
  const safeClip = Math.floor(Math.max(0, clipPhaseF32));
  const phase = Math.max(0, Math.min(VAT_MAX_PHASE_F32, clipPhaseF32 - safeClip));
  const clip = meta.clips[safeClip] ?? meta.clips[0]!;

  const frameFloat = phase * clip.frameCount;
  const f0Raw = Math.floor(frameFloat);
  const f0 = f0Raw % clip.frameCount;
  const frac = frameFloat - f0Raw;
  const f1 =
    clip.loop === false
      ? Math.min(f0 + 1, clip.frameCount - 1)
      : (f0 + 1) % clip.frameCount;

  const idx0 = (clip.firstFrame + f0) * meta.vertexCount + vertexIdx;
  const idx1 = (clip.firstFrame + f1) * meta.vertexCount + vertexIdx;

  const p0 = idx0 * 4;
  const p1 = idx1 * 4;
  const s = meta.posScale;
  outPosDelta[0] = ((posTexelsRgba[p0]! ?? 0) * (1 - frac) + (posTexelsRgba[p1]! ?? 0) * frac) * s;
  outPosDelta[1] =
    ((posTexelsRgba[p0 + 1]! ?? 0) * (1 - frac) + (posTexelsRgba[p1 + 1]! ?? 0) * frac) * s;
  outPosDelta[2] =
    ((posTexelsRgba[p0 + 2]! ?? 0) * (1 - frac) + (posTexelsRgba[p1 + 2]! ?? 0) * frac) * s;

  if (nrmTexelsRgba && outNormal) {
    const o0 = idx0 * nrmChannels;
    const o1 = idx1 * nrmChannels;
    const n0 = decodeOctNormalUNorm(
      (nrmTexelsRgba[o0]! ?? 128) / 255,
      (nrmTexelsRgba[o0 + 1]! ?? 128) / 255,
      [0, 1, 0],
    );
    const n1 = decodeOctNormalUNorm(
      (nrmTexelsRgba[o1]! ?? 128) / 255,
      (nrmTexelsRgba[o1 + 1]! ?? 128) / 255,
      [0, 1, 0],
    );
    const nx = n0[0] * (1 - frac) + n1[0] * frac;
    const ny = n0[1] * (1 - frac) + n1[1] * frac;
    const nz = n0[2] * (1 - frac) + n1[2] * frac;
    const invLen = 1 / (Math.hypot(nx, ny, nz) || 1);
    outNormal[0] = nx * invLen;
    outNormal[1] = ny * invLen;
    outNormal[2] = nz * invLen;
  }

  return outPosDelta;
}

export function configureVatDataTexture(tex: THREE.DataTexture): THREE.DataTexture {
  tex.flipY = false;
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Decodes a raw or Zstandard-compressed KTX2 level-0 VAT texture (`RGBA16F`, `RGBA32F`, `RG8`, or `RGBA8`)
 * with strict `flipY = false`, `NearestFilter`, `NoColorSpace`.
 */
export async function loadVatKtx2DataTexture(
  bytes: Uint8Array,
): Promise<THREE.DataTexture> {
  const ktx: Ktx2Container = readKtx2Container(bytes);
  const level0 = ktx.levels[0];
  if (!level0) {
    throw new Error('VAT KTX2 container has no mip levels');
  }

  const width = ktx.pixelWidth;
  const height = ktx.pixelHeight;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > VAT_MAX_TEXTURE_DIMENSION ||
    height > VAT_MAX_TEXTURE_DIMENSION
  ) {
    throw new RangeError(
      `Invalid VAT KTX2 dimensions ${String(width)}x${String(height)} (must be 1..${VAT_MAX_TEXTURE_DIMENSION})`,
    );
  }

  let bpp: number;
  let format: THREE.PixelFormat;
  let type: THREE.TextureDataType;
  if (ktx.vkFormat === VK_FORMAT_R32G32B32A32_SFLOAT) {
    bpp = 16;
    format = THREE.RGBAFormat;
    type = THREE.FloatType;
  } else if (ktx.vkFormat === VK_FORMAT_R16G16B16A16_SFLOAT) {
    bpp = 8;
    format = THREE.RGBAFormat;
    type = THREE.HalfFloatType;
  } else if (ktx.vkFormat === VK_FORMAT_R8G8_UNORM) {
    bpp = 2;
    format = THREE.RGFormat;
    type = THREE.UnsignedByteType;
  } else if (ktx.vkFormat === VK_FORMAT_R8G8B8A8_UNORM) {
    bpp = 4;
    format = THREE.RGBAFormat;
    type = THREE.UnsignedByteType;
  } else {
    throw new Error(`Unsupported VAT KTX2 vkFormat ${ktx.vkFormat}`);
  }

  const expectedBytes = width * height * bpp;
  if (
    !Number.isSafeInteger(expectedBytes) ||
    expectedBytes <= 0 ||
    expectedBytes > VAT_MAX_DECOMPRESSED_BYTES
  ) {
    throw new RangeError(
      `VAT KTX2 texture byte size (${expectedBytes}) exceeds cap of ${VAT_MAX_DECOMPRESSED_BYTES} bytes`,
    );
  }

  let levelData = level0.levelData;
  if (ktx.supercompressionScheme === KHR_SUPERCOMPRESSION_ZSTD) {
    if (
      !Number.isInteger(level0.uncompressedByteLength) ||
      level0.uncompressedByteLength <= 0 ||
      level0.uncompressedByteLength > VAT_MAX_DECOMPRESSED_BYTES
    ) {
      throw new RangeError(
        `VAT KTX2 Zstd uncompressedByteLength (${String(level0.uncompressedByteLength)}) exceeds cap of ${VAT_MAX_DECOMPRESSED_BYTES} bytes`,
      );
    }
    const decoder = await getZstdDecoder();
    levelData = decoder.decode(levelData, level0.uncompressedByteLength);
  } else if (ktx.supercompressionScheme !== KHR_SUPERCOMPRESSION_NONE) {
    throw new Error(
      `Unsupported VAT KTX2 supercompression scheme ${ktx.supercompressionScheme} (only None/Zstd supported)`,
    );
  }

  if (levelData.byteLength !== expectedBytes) {
    throw new RangeError(
      `VAT KTX2 level-0 byte length mismatch: expected ${expectedBytes} (${width}x${height}x${bpp}), got ${levelData.byteLength}`,
    );
  }

  let data: Float32Array | Uint16Array | Uint8Array;
  if (ktx.vkFormat === VK_FORMAT_R32G32B32A32_SFLOAT) {
    if (levelData.byteLength % 4 !== 0) {
      throw new RangeError(
        `VAT KTX2 RGBA32F byteLength (${levelData.byteLength}) must be 4-byte aligned`,
      );
    }
    const copy = new Uint8Array(levelData.byteLength);
    copy.set(levelData);
    if (copy.byteOffset % 4 !== 0 || copy.buffer.byteLength % 4 !== 0) {
      throw new RangeError('VAT KTX2 RGBA32F buffer must be 4-byte aligned');
    }
    data = new Float32Array(copy.buffer);
  } else if (ktx.vkFormat === VK_FORMAT_R16G16B16A16_SFLOAT) {
    if (levelData.byteLength % 2 !== 0) {
      throw new RangeError(
        `VAT KTX2 RGBA16F byteLength (${levelData.byteLength}) must be 2-byte aligned`,
      );
    }
    const copy = new Uint8Array(levelData.byteLength);
    copy.set(levelData);
    data = new Uint16Array(copy.buffer);
  } else {
    data = new Uint8Array(levelData);
  }

  const tex = new THREE.DataTexture(data, width, height, format, type);
  return configureVatDataTexture(tex);
}

function isVatAssetMetadata(value: unknown): value is VatAssetMetadata {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<VatAssetMetadata>;
  return (
    candidate.format === VAT_ASSET_FORMAT &&
    typeof candidate.vertexCount === 'number' &&
    typeof candidate.texWidth === 'number' &&
    typeof candidate.texHeight === 'number' &&
    typeof candidate.posScale === 'number' &&
    Array.isArray(candidate.clips)
  );
}

/**
 * Convenience builder for tests and runtime procedural VAT assets.
 */
export function createVatAssetFromArrays(
  metadataInput: string | Record<string, unknown> | VatAssetMetadata,
  posTexelsRgba: Float32Array | Uint16Array,
  nrmTexels?: Uint8Array | null,
  nrmFormat: THREE.PixelFormat = THREE.RGBAFormat,
): VatAssetTextures {
  const metadata: VatAssetMetadata = isVatAssetMetadata(metadataInput)
    ? metadataInput
    : parseVatMetadata(metadataInput);

  const expectedTexels = metadata.texWidth * metadata.texHeight;
  if (posTexelsRgba.length < expectedTexels * 4) {
    throw new RangeError(
      `posTexelsRgba length (${posTexelsRgba.length}) < required ${expectedTexels * 4}`,
    );
  }

  const posType =
    posTexelsRgba instanceof Uint16Array ? THREE.HalfFloatType : THREE.FloatType;
  const posTex = configureVatDataTexture(
    new THREE.DataTexture(
      posTexelsRgba,
      metadata.texWidth,
      metadata.texHeight,
      THREE.RGBAFormat,
      posType,
    ),
  );

  let nrmTex: THREE.DataTexture | null = null;
  if (nrmTexels) {
    nrmTex = configureVatDataTexture(
      new THREE.DataTexture(
        nrmTexels,
        metadata.texWidth,
        metadata.texHeight,
        nrmFormat,
        THREE.UnsignedByteType,
      ),
    );
  }

  const clipTable = buildVatClipTableArray(metadata);
  const clipTableHash = computeVatClipTableHash(metadata);

  return {
    metadata,
    posTex,
    nrmTex,
    clipTable,
    clipTableHash,
    dispose(): void {
      posTex.dispose();
      nrmTex?.dispose();
    },
  };
}
