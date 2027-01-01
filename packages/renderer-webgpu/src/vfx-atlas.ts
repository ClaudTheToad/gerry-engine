import * as THREE from 'three';
import type { Node, TextureNode, UniformNode } from 'three/webgpu';
import {
  clamp,
  depthToViewZ,
  float,
  floor,
  max,
  mod,
  positionView,
  screenUV,
  select,
  uv,
  vec2,
} from 'three/tsl';

export const VFX_ATLAS_SIZE = 512 as const;
export const VFX_ATLAS_GRID_COLS = 4 as const;
export const VFX_ATLAS_GRID_ROWS = 4 as const;
export const VFX_ATLAS_TILE_SIZE = 128 as const;
export const VFX_ATLAS_FRAME_COUNT = 16 as const;

/**
 * Creates the shared 8-vertex chamfered Persson octagon billboard geometry:
 * - Bounds strictly circumscribed inside `[-0.5..0.5]` in X/Y (`z = 0`)
 * - 8 vertices, 6 triangles (18 indices), UVs in `[0..1]`
 * - Cuts `2 * (1 - 1/sqrt(2))^2 ≈ 17.16%` empty corner fill-rate vs a quad (`NEVER THREE.Sprite`)
 */
export function createBillboardCutoutGeometry(): THREE.BufferGeometry {
  const h = 0.5;
  const e = 0.5 * (Math.SQRT2 - 1); // ~0.20710678

  const positions = new Float32Array([
    -e, -h, 0,
     e, -h, 0,
     h, -e, 0,
     h,  e, 0,
     e,  h, 0,
    -e,  h, 0,
    -h,  e, 0,
    -h, -e, 0,
  ]);

  const normals = new Float32Array([
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
  ]);

  const uvs = new Float32Array(16);
  for (let i = 0; i < 8; i++) {
    uvs[i * 2] = positions[i * 3]! + 0.5;
    uvs[i * 2 + 1] = positions[i * 3 + 1]! + 0.5;
  }

  const indices = new Uint16Array([
    0, 1, 2,
    0, 2, 3,
    0, 3, 4,
    0, 4, 5,
    0, 5, 6,
    0, 6, 7,
  ]);

  const geom = new THREE.BufferGeometry();
  geom.name = 'VfxPerssonBillboardOctagon';
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geom.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geom.setIndex(new THREE.BufferAttribute(indices, 1));
  geom.computeBoundingSphere();
  geom.computeBoundingBox();
  return geom;
}

function hash2D(ix: number, iy: number, seed: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iy, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967296;
}

function valueNoise2D(x: number, y: number, seed: number): number {
  const ix = Math.floor(x);
  const iy = Math.floor(y);
  const fx = x - ix;
  const fy = y - iy;
  const ux = fx * fx * (3 - 2 * fx);
  const uy = fy * fy * (3 - 2 * fy);

  const a = hash2D(ix, iy, seed);
  const b = hash2D(ix + 1, iy, seed);
  const c = hash2D(ix, iy + 1, seed);
  const d = hash2D(ix + 1, iy + 1, seed);

  return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function fbm2D(x: number, y: number, seed: number): number {
  return (
    valueNoise2D(x, y, seed) * 0.55 +
    valueNoise2D(x * 2.03 + 7.1, y * 2.03 + 3.7, seed + 17) * 0.3 +
    valueNoise2D(x * 4.11 + 13.4, y * 4.11 + 9.2, seed + 53) * 0.15
  );
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Generates a procedural zero-fetch `512x512` `RGBA8` `DataTexture` (`flipY = false`) with
 * a `4x4` flipbook grid (`128x128` tiles = frames `0..15`):
 * - Row 0 (`texY [0..128)`, frames `0..3`): soft circular smoke puffs
 * - Row 1 (`texY [128..256)`, frames `4..7`): directional spark streaks
 * - Row 2 (`texY [256..384)`, frames `8..11`): plasma / flame tongues
 * - Row 3 (`texY [384..512)`, frames `12..15`): shockwave rings (`12..13`) & debris splats (`14..15`)
 *
 * CRITICAL `flipY = false` ORIENTATION INVARIANT:
 * Buffer row `0` (`texY = 0..127`) sits at `v in [0, 0.25)` in both WebGPU & WebGL 2 when `flipY = false`.
 * Use {@link flipbookUvNode} (or {@link computeFlipbookAtlasUv}) so Frame `0` cleanly samples
 * top-left Row `0`, Col `0` (`texX [0..128), texY [0..128)`), avoiding Three.js `spritesheetUV`'s
 * `row = height - ceil((frame + 1) / width)` row-inversion mismatch for `flipY = false` DataTextures.
 */
export function createVfxFlipbookAtlasTexture(): THREE.DataTexture {
  const size = VFX_ATLAS_SIZE;
  const tile = VFX_ATLAS_TILE_SIZE;
  const rgba = new Uint8Array(size * size * 4);

  for (let frame = 0; frame < VFX_ATLAS_FRAME_COUNT; frame++) {
    const col = frame % VFX_ATLAS_GRID_COLS;
    const row = Math.floor(frame / VFX_ATLAS_GRID_COLS);
    const originX = col * tile;
    const originY = row * tile;
    const seed = 101 + frame * 313;

    for (let ly = 0; ly < tile; ly++) {
      // Normalized tile coords in [-0.5, +0.5], where ly=0 is top of tile (+y) and ly=127 is bottom (-y)
      const ny = 0.5 - (ly + 0.5) / tile;
      const borderFadeY = smoothstep(0, 3, ly) * smoothstep(0, 3, tile - 1 - ly);

      for (let lx = 0; lx < tile; lx++) {
        const nx = (lx + 0.5) / tile - 0.5;
        const borderFadeX = smoothstep(0, 3, lx) * smoothstep(0, 3, tile - 1 - lx);
        const borderMask = borderFadeX * borderFadeY;

        const r = Math.hypot(nx, ny);
        const angle = Math.atan2(ny, nx);

        let lum = 1.0;
        let alpha = 0.0;

        if (frame < 4) {
          // Band 0 (frames 0..3): Soft circular smoke puffs
          const n = fbm2D(nx * 5.2 + frame * 2.3, ny * 5.2 + frame * 1.7, seed);
          const radial = 1.0 - smoothstep(0.12, 0.45, r + (n - 0.5) * 0.14);
          alpha = radial * (0.65 + 0.35 * n);
          lum = 0.8 + 0.2 * (1.0 - smoothstep(0.0, 0.42, r));
        } else if (frame < 8) {
          // Band 1 (frames 4..7): Directional spark streaks (elongated core + hot tip)
          const tilt = (frame - 5.5) * 0.08;
          const ct = Math.cos(tilt);
          const st = Math.sin(tilt);
          const rx = nx * ct - ny * st;
          const ry = nx * st + ny * ct;
          const lenScale = 0.42;
          const widthScale = 0.085 + (frame & 1) * 0.015;
          const d = Math.hypot(rx / widthScale, ry / lenScale);
          const core = Math.exp(-d * d * 2.2);
          const halo = (1.0 - smoothstep(0.4, 1.05, d)) * 0.55;
          alpha = Math.min(1.0, core + halo);
          lum = Math.min(1.0, 0.72 + 0.28 * core);
        } else if (frame < 12) {
          // Band 2 (frames 8..11): Plasma / flame tongues
          const warpX = fbm2D(nx * 4.5 + frame * 1.9, ny * 4.5 - frame * 1.1, seed) - 0.5;
          const warpY = fbm2D(nx * 4.5 - frame * 1.3, ny * 4.5 + frame * 2.1, seed + 29) - 0.5;
          const taperedX = nx / (0.28 + 0.22 * (0.5 - ny));
          const shiftedY = (ny + 0.05) / 0.44;
          const fd = Math.hypot(taperedX + warpX * 0.45, shiftedY + warpY * 0.35);
          const flame = 1.0 - smoothstep(0.22, 0.96, fd);
          alpha = flame;
          lum = 0.75 + 0.25 * Math.exp(-fd * fd * 2.5);
        } else if (frame < 14) {
          // Band 3a (frames 12..13): Crisp shockwave rings
          const ringRadius = frame === 12 ? 0.35 : 0.37;
          const ringHalfWidth = frame === 12 ? 0.085 : 0.065;
          const n = (fbm2D(Math.cos(angle) * 2.5, Math.sin(angle) * 2.5, seed) - 0.5) * 0.035;
          const distToRing = Math.abs(r - (ringRadius + n));
          const ring = 1.0 - smoothstep(ringHalfWidth * 0.15, ringHalfWidth, distToRing);
          alpha = ring;
          lum = 0.78 + 0.22 * ring;
        } else {
          // Band 3b (frames 14..15): Debris splats / angular shards
          const lobes = 5 + (frame & 1) * 2;
          const angularMod =
            0.26 +
            0.1 * Math.cos(angle * lobes + frame * 1.3) +
            0.09 * (fbm2D(nx * 7.5, ny * 7.5, seed) - 0.5);
          const edge = 1.0 - smoothstep(angularMod - 0.05, angularMod + 0.03, r);
          alpha = edge;
          lum = 0.7 + 0.3 * (1.0 - smoothstep(0.0, angularMod, r));
        }

        alpha = Math.max(0, Math.min(1, alpha * borderMask));
        const rgb8 = Math.max(0, Math.min(255, Math.round(lum * 255)));
        const a8 = Math.max(0, Math.min(255, Math.round(alpha * 255)));

        const px = originX + lx;
        const py = originY + ly;
        const byteIdx = (py * size + px) * 4;
        rgba[byteIdx] = rgb8;
        rgba[byteIdx + 1] = rgb8;
        rgba[byteIdx + 2] = rgb8;
        rgba[byteIdx + 3] = a8;
      }
    }
  }

  const tex = new THREE.DataTexture(
    rgba,
    size,
    size,
    THREE.RGBAFormat,
    THREE.UnsignedByteType,
  );
  tex.name = 'VfxFlipbookAtlas4x4';
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.flipY = false;
  tex.premultiplyAlpha = false;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Pure CPU reference of {@link flipbookUvNode} matching `DataTexture` (`flipY = false`) layout:
 * Frame `0..3` -> Row `0` (`texY [0..128)`), Frame `4..7` -> Row `1`, etc.
 */
export function computeFlipbookAtlasUv(
  cols: number,
  rows: number,
  frame: number,
  u: number,
  v: number,
  tileSizePx: number = VFX_ATLAS_TILE_SIZE,
): [number, number] {
  const total = Math.max(1, cols * rows);
  const f = ((Math.floor(frame) % total) + total) % total;
  const col = f % cols;
  const row = Math.floor(f / cols);
  const pad = tileSizePx > 2 ? 0.5 / tileSizePx : 0;
  const insetU = Math.max(pad, Math.min(1 - pad, u));
  const insetV = Math.max(pad, Math.min(1 - pad, 1 - v));
  return [(col + insetU) / cols, (row + insetV) / rows];
}

/**
 * Explicit TSL flipbook UV node mapping `frame` (`0..cols*rows-1`) to our `DataTexture` (`flipY = false`)
 * top-left Row-0 layout:
 * - Frame `0` -> `(col = 0, row = 0)` -> `v in [0, 1/rows)`
 * - Includes a half-texel border inset so bilinear filtering never bleeds across tile seams.
 */
export function flipbookUvNode(
  cols: number,
  rows: number,
  frameNode: Node<'float'>,
  uvNode: Node<'vec2'> = uv(),
  tileSizePx: number = VFX_ATLAS_TILE_SIZE,
): Node<'vec2'> {
  const totalFrames = float(cols * rows);
  const f = mod(floor(frameNode), totalFrames);
  const col = mod(f, float(cols));
  const row = floor(f.div(float(cols)));

  const halfTexel = tileSizePx > 2 ? 0.5 / tileSizePx : 0.0;
  const insetU = clamp(uvNode.x, float(halfTexel), float(1.0 - halfTexel));
  const insetV = clamp(float(1.0).sub(uvNode.y), float(halfTexel), float(1.0 - halfTexel));

  return vec2(
    col.add(insetU).div(float(cols)),
    row.add(insetV).div(float(rows)),
  );
}

/**
 * Creates a `1x1` `RedFormat` `FloatType` `[1.0]` dummy depth texture bound when soft-particle
 * depth fade is inactive (`uHasSoftDepth = 0`) to avoid `scenePass` depth-attachment conflicts.
 */
export function createDummyDepthTexture(): THREE.DataTexture {
  const tex = new THREE.DataTexture(
    new Float32Array([1.0]),
    1,
    1,
    THREE.RedFormat,
    THREE.FloatType,
  );
  tex.name = 'VfxDummyDepth1x1';
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.flipY = false;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Shared E3 soft-particle/ribbon depth-fade node builder:
 * samples ONLY the injected `opaquePrePassNode` depth texture (or `dummyDepthTexNode` with
 * `uHasSoftDepth = 0` when null — NEVER `viewportDepthTexture()`) and compares `positionView.z`
 * against reconstructed `sceneViewZ`.
 */
export function createSoftDepthOpacityNode(
  baseAlpha: Node<'float'>,
  softnessNode: Node<'float'>,
  depthTexNode: TextureNode | null,
  dummyDepthTexNode: TextureNode,
  uCameraNear: UniformNode<number>,
  uCameraFar: UniformNode<number>,
  uHasSoftDepth: UniformNode<number>,
  camera: THREE.Camera,
): Node<'float'> {
  const activeDepthNode = depthTexNode ?? dummyDepthTexNode;
  const rawDepth = activeDepthNode.sample(screenUV).r;
  const sceneViewZ = depthToViewZ(
    rawDepth,
    uCameraNear as unknown as Node<'float'>,
    uCameraFar as unknown as Node<'float'>,
    camera,
  );
  const deltaZ = positionView.z.sub(sceneViewZ);
  const softRatio = clamp(deltaZ.div(max(softnessNode, float(1e-4))), float(0.0), float(1.0));
  const softSmooth = softRatio.mul(softRatio).mul(float(3.0).sub(softRatio.mul(float(2.0))));
  const useSoft = (uHasSoftDepth as unknown as Node<'float'>)
    .greaterThan(float(0.5))
    .and(softnessNode.greaterThan(float(1e-4)));
  const softFade = select(useSoft, softSmooth, float(1.0));
  return baseAlpha.mul(softFade);
}

/** Updates near/far uniform nodes from a camera and returns whether its ortho mode flipped. */
export function syncVfxSoftCameraUniforms(
  camera: THREE.Camera,
  uCameraNear: UniformNode<number> | null,
  uCameraFar: UniformNode<number> | null,
  prevIsOrtho: boolean,
): boolean {
  const camLike = camera as THREE.PerspectiveCamera | THREE.OrthographicCamera;
  if (uCameraNear && Number.isFinite(camLike.near)) {
    uCameraNear.value = Math.max(1e-4, camLike.near);
  }
  if (uCameraFar && Number.isFinite(camLike.far)) {
    const nearVal = uCameraNear
      ? (uCameraNear as unknown as { value: number }).value
      : 0.1;
    uCameraFar.value = Math.max(nearVal + 1e-3, camLike.far);
  }
  const isOrtho = (camLike as THREE.OrthographicCamera).isOrthographicCamera === true;
  return isOrtho !== prevIsOrtho;
}
