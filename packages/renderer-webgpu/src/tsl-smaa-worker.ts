import * as THREE from 'three';
import {
  Node,
  NodeMaterial,
  QuadMesh,
  RendererUtils,
  NodeUpdateType,
  type NodeBuilder,
  type NodeFrame,
  type TextureNode,
  type UniformNode,
} from 'three/webgpu';
import {
  Break,
  Fn,
  If,
  Loop,
  abs,
  clamp,
  context,
  dot,
  float,
  int,
  max,
  min,
  mix,
  sRGBTransferEOTF,
  sRGBTransferOETF,
  sign,
  sqrt,
  step,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';

import {
  SMAA_AREA_TEX_HEIGHT,
  SMAA_AREA_TEX_WIDTH,
  SMAA_SEARCH_TEX_HEIGHT,
  SMAA_SEARCH_TEX_WIDTH,
} from './tsl-pass-defaults.js';

export {
  SMAA_AREA_TEX_HEIGHT,
  SMAA_AREA_TEX_WIDTH,
  SMAA_SEARCH_TEX_HEIGHT,
  SMAA_SEARCH_TEX_WIDTH,
};
export const SMAA_MAX_SEARCH_STEPS = 8 as const;
export const SMAA_THRESHOLD = 0.1 as const;
export const SMAA_AREATEX_MAX_DISTANCE = 16 as const;
export const SMAA_AREATEX_MAX_DISTANCE_DIAG = 20 as const;

let cachedSmaaSearchBytes: Uint8Array | null = null;
let cachedSmaaAreaBytes: Uint8Array | null = null;

const _quadMesh = /*@__PURE__*/ new QuadMesh(null as unknown as NodeMaterial);
const _size = /*@__PURE__*/ new THREE.Vector2();
let _rendererState: RendererUtils.RendererState = {} as RendererUtils.RendererState;

interface InternalNodeBuilder {
  getSharedContext(): Record<string, unknown>;
}

const SEARCH_SUBSET_WEIGHTS = [1, 3, 7, 21] as const;

function decodeSubsetBits(sum32: number): [number, number, number, number] {
  for (let mask = 0; mask < 16; mask++) {
    let s = 0;
    if (mask & 1) s += SEARCH_SUBSET_WEIGHTS[0];
    if (mask & 2) s += SEARCH_SUBSET_WEIGHTS[1];
    if (mask & 4) s += SEARCH_SUBSET_WEIGHTS[2];
    if (mask & 8) s += SEARCH_SUBSET_WEIGHTS[3];
    if (s === sum32) {
      return [mask & 1 ? 1 : 0, mask & 2 ? 1 : 0, mask & 4 ? 1 : 0, mask & 8 ? 1 : 0];
    }
  }
  return [0, 0, 0, 0];
}

function searchDeltaLeft(
  left: readonly [number, number, number, number],
  top: readonly [number, number, number, number],
): number {
  const [, trV, , brV] = left;
  const [, , blH, brH] = top;
  if (brH === 0) return 0;
  if (blH === 0) return 1;
  return trV === 1 || brV === 1 ? 1 : 2;
}

function searchDeltaRight(
  left: readonly [number, number, number, number],
  top: readonly [number, number, number, number],
): number {
  const [tlV, trV, blV, brV] = left;
  const [, , blH, brH] = top;
  if (blH === 0) return 0;
  if (tlV === 1 || blV === 1) return 0;
  if (brH === 0) return 1;
  return trV === 1 || brV === 1 ? 1 : 2;
}

function getOrCreateSmaaSearchBytes(): Uint8Array {
  if (cachedSmaaSearchBytes) return cachedSmaaSearchBytes;
  const W = SMAA_SEARCH_TEX_WIDTH;
  const H = SMAA_SEARCH_TEX_HEIGHT;
  const data = new Uint8Array(W * H);

  for (let y = 0; y < H; y++) {
    const topBits = decodeSubsetBits(y === 31 ? 31 : y);
    for (let x = 0; x < 32; x++) {
      const leftBits = decodeSubsetBits(x === 31 ? 31 : x);
      data[y * W + x] = searchDeltaLeft(leftBits, topBits);
      data[y * W + 32 + x] = searchDeltaRight(leftBits, topBits);
    }
  }
  cachedSmaaSearchBytes = data;
  return data;
}

/**
 * Deterministically synthesizes SMAA `SearchTex` (`64×32` `RedFormat` `UnsignedByteType`)
 * purely in TypeScript (`0` DOM, `0` `Image`, `0` base64, `OffscreenCanvas`/Worker safe).
 * Pixel LUT is module-cached; returns a fresh `DataTexture` wrapper so disposal never
 * destroys the cached buffer.
 */
export function createSmaaSearchTexture(): THREE.DataTexture {
  const data = getOrCreateSmaaSearchBytes();
  const tex = new THREE.DataTexture(
    data,
    SMAA_SEARCH_TEX_WIDTH,
    SMAA_SEARCH_TEX_HEIGHT,
    THREE.RedFormat,
    THREE.UnsignedByteType,
  );
  tex.name = 'SMAA / SearchTex (Procedural)';
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = false;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

function smoothAreaSegment(
  p1x: number,
  p1y: number,
  p2x: number,
  p2y: number,
  x: number,
  offset: number,
): [number, number] {
  const x0 = Math.max(x, p1x);
  const x1 = Math.min(x + 1, p2x);
  if (x1 <= x0) return [0, 0];
  const dx = p2x - p1x;
  if (dx <= 0) return [0, 0];
  const y1 = p1y + (p2y - p1y) * ((x0 - p1x) / dx) - offset;
  const y2 = p1y + (p2y - p1y) * ((x1 - p1x) / dx) - offset;
  const w = x1 - x0;
  if ((y1 < 0 && y2 > 0) || (y1 > 0 && y2 < 0)) {
    const t = -y1 / (y2 - y1);
    const a1 = 0.5 * (w * t) * y1;
    const a2 = 0.5 * (w * (1 - t)) * y2;
    const r = (a1 < 0 ? -a1 : 0) + (a2 < 0 ? -a2 : 0);
    const g = (a1 > 0 ? a1 : 0) + (a2 > 0 ? a2 : 0);
    return [r, g];
  }
  const avg = 0.5 * (y1 + y2) * w;
  return avg < 0 ? [-avg, 0] : [0, avg];
}

function computeOrthoArea(
  e1: number,
  e2: number,
  left: number,
  right: number,
  offset: number,
): [number, number] {
  const d = left + right + 1;
  const pattern = e1 * 5 + e2;
  switch (pattern) {
    case 5:
      return smoothAreaSegment(0, 0.5, d * 0.5, 0, left, offset);
    case 15:
      return smoothAreaSegment(0, -0.5, d * 0.5, 0, left, offset);
    case 1:
      return smoothAreaSegment(d * 0.5, 0, d, 0.5, left, offset);
    case 3:
      return smoothAreaSegment(d * 0.5, 0, d, -0.5, left, offset);
    case 6: {
      const a = smoothAreaSegment(0, 0.5, d * 0.5, 0, left, offset);
      const b = smoothAreaSegment(d * 0.5, 0, d, 0.5, left, offset);
      return [a[0] + b[0], a[1] + b[1]];
    }
    case 18: {
      const a = smoothAreaSegment(0, -0.5, d * 0.5, 0, left, offset);
      const b = smoothAreaSegment(d * 0.5, 0, d, -0.5, left, offset);
      return [a[0] + b[0], a[1] + b[1]];
    }
    case 8:
    case 9:
    case 23:
      return smoothAreaSegment(0, 0.5, d, -0.5, left, offset);
    case 16:
    case 19:
    case 21:
      return smoothAreaSegment(0, -0.5, d, 0.5, left, offset);
    default:
      return [0, 0];
  }
}

function computeDiagArea(
  e1: number,
  e2: number,
  d1: number,
  d2: number,
  offset: number,
): [number, number] {
  if ((e1 === 0 || e1 === 3) && (e2 === 0 || e2 === 3)) {
    return [0.25, 0.25];
  }
  if (e1 === 1 && e2 === 2) return [0.5, 0.0];
  if (e1 === 2 && e2 === 1) return [0.0, 0.5];

  const d = d1 + d2 + 1;
  const tPos = (d1 + 0.5) / d;
  const endShift = (e: number): number => (e === 1 ? -0.5 : e === 2 ? 0.5 : 0.0);
  const s1 = endShift(e1);
  const s2 = endShift(e2);
  const y = s1 + (s2 - s1) * tPos - offset * 0.5;
  const spanFactor = Math.max(0, 1 - Math.abs(y) * 2);

  if (e1 === 1 && e2 === 1) {
    const base = 0.125 + 0.125 / (d1 + d2 + 1);
    const skew = ((d1 - d2) / (d + 1)) * 0.375;
    return [
      Math.max(0, Math.min(0.5, base - skew)),
      Math.max(0, Math.min(0.5, base + skew)),
    ];
  }
  if (e1 === 2 && e2 === 2) {
    const base = 0.125 + 0.125 / (d1 + d2 + 1);
    const skew = ((d1 - d2) / (d + 1)) * 0.375;
    return [
      Math.max(0, Math.min(0.5, base + skew)),
      Math.max(0, Math.min(0.5, base - skew)),
    ];
  }

  const rWeight = Math.max(0, Math.min(0.5, 0.25 - y * 0.5 * spanFactor));
  const gWeight = Math.max(0, Math.min(0.5, 0.25 + y * 0.5 * spanFactor));
  return [rWeight, gWeight];
}

function getOrCreateSmaaAreaBytes(): Uint8Array {
  if (cachedSmaaAreaBytes) return cachedSmaaAreaBytes;
  const W = SMAA_AREA_TEX_WIDTH;
  const H = SMAA_AREA_TEX_HEIGHT;
  const data = new Uint8Array(W * H * 2);
  const subOffsets = [0.0, -0.25, 0.25, -0.125, 0.125, -0.375, 0.375] as const;

  for (let sub = 0; sub < subOffsets.length; sub++) {
    const offset = subOffsets[sub]!;
    const subY0 = sub * 80;

    for (let e2 = 0; e2 < 5; e2++) {
      for (let e1 = 0; e1 < 5; e1++) {
        for (let y = 0; y < SMAA_AREATEX_MAX_DISTANCE; y++) {
          for (let x = 0; x < SMAA_AREATEX_MAX_DISTANCE; x++) {
            const [r, g] = computeOrthoArea(e1, e2, x * x, y * y, offset);
            const px = e1 * SMAA_AREATEX_MAX_DISTANCE + x;
            const py = subY0 + e2 * SMAA_AREATEX_MAX_DISTANCE + y;
            const idx = (py * W + px) * 2;
            data[idx] = Math.max(0, Math.min(255, Math.floor(r * 255)));
            data[idx + 1] = Math.max(0, Math.min(255, Math.floor(g * 255)));
          }
        }
      }
    }

    for (let e2 = 0; e2 < 4; e2++) {
      for (let e1 = 0; e1 < 4; e1++) {
        for (let y = 0; y < SMAA_AREATEX_MAX_DISTANCE_DIAG; y++) {
          for (let x = 0; x < SMAA_AREATEX_MAX_DISTANCE_DIAG; x++) {
            const [r, g] = computeDiagArea(e1, e2, x, y, offset);
            const px = 80 + e1 * SMAA_AREATEX_MAX_DISTANCE_DIAG + x;
            const py = subY0 + e2 * SMAA_AREATEX_MAX_DISTANCE_DIAG + y;
            const idx = (py * W + px) * 2;
            data[idx] = Math.max(0, Math.min(255, Math.floor(r * 255)));
            data[idx + 1] = Math.max(0, Math.min(255, Math.floor(g * 255)));
          }
        }
      }
    }
  }

  cachedSmaaAreaBytes = data;
  return data;
}

/**
 * Deterministically synthesizes SMAA `AreaTex` (`160×560` `RGFormat` `UnsignedByteType`)
 * using Jimenez analytical orthogonal & diagonal edge-area equations (`0` DOM, `0` base64).
 * Pixel LUT is module-cached; returns a fresh `DataTexture` wrapper so disposal never
 * destroys the cached buffer.
 */
export function createSmaaAreaTexture(): THREE.DataTexture {
  const data = getOrCreateSmaaAreaBytes();
  const tex = new THREE.DataTexture(
    data,
    SMAA_AREA_TEX_WIDTH,
    SMAA_AREA_TEX_HEIGHT,
    THREE.RGFormat,
    THREE.UnsignedByteType,
  );
  tex.name = 'SMAA / AreaTex (Procedural)';
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.NoColorSpace;
  tex.generateMipmaps = false;
  tex.flipY = false;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Worker-Safe SMAA 1x Medium Post-Processing Node (`F5`).
 *
 * Zero `new Image()`, zero `fetch('data:...')`, zero base64 strings, zero async Frame-0 race.
 */
export class EngineSmaaNode extends Node<'vec4'> {
  public static get type(): string {
    return 'EngineSmaaNode';
  }

  public textureNode: TextureNode;

  private readonly _edgesRT: THREE.RenderTarget;
  private readonly _weightsRT: THREE.RenderTarget;
  private readonly _searchTexture: THREE.DataTexture;
  private readonly _areaTexture: THREE.DataTexture;
  private readonly _invSize: UniformNode<'vec2'>;
  private readonly _areaTextureUniform: TextureNode;
  private readonly _searchTextureUniform: TextureNode;
  private readonly _edgesTextureUniform: TextureNode;
  private readonly _weightsTextureUniform: TextureNode;
  private readonly _materialEdges: NodeMaterial;
  private readonly _materialWeights: NodeMaterial;
  private _isSetupComplete = false;

  constructor(textureNode: TextureNode) {
    super('vec4');

    this.textureNode = textureNode;
    this.updateBeforeType = NodeUpdateType.FRAME;

    this._edgesRT = new THREE.RenderTarget(1, 1, {
      depthBuffer: false,
      format: THREE.RGFormat,
      type: THREE.UnsignedByteType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this._edgesRT.texture.name = 'SMAA / Edges (RG8)';
    this._edgesRT.texture.generateMipmaps = false;

    this._weightsRT = new THREE.RenderTarget(1, 1, {
      depthBuffer: false,
      format: THREE.RGBAFormat,
      type: THREE.UnsignedByteType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this._weightsRT.texture.name = 'SMAA / Weights (RGBA8)';
    this._weightsRT.texture.generateMipmaps = false;

    this._searchTexture = createSmaaSearchTexture();
    this._areaTexture = createSmaaAreaTexture();

    this._invSize = uniform(new THREE.Vector2(1 / 1280, 1 / 720));
    this._areaTextureUniform = texture(this._areaTexture);
    this._searchTextureUniform = texture(this._searchTexture);
    this._edgesTextureUniform = texture(this._edgesRT.texture);
    this._weightsTextureUniform = texture(this._weightsRT.texture);

    this._materialEdges = new NodeMaterial();
    this._materialEdges.name = 'EngineSMAA / Edges';
    this._materialEdges.depthTest = false;
    this._materialEdges.depthWrite = false;

    this._materialWeights = new NodeMaterial();
    this._materialWeights.name = 'EngineSMAA / Weights';
    this._materialWeights.depthTest = false;
    this._materialWeights.depthWrite = false;
  }

  public get edgesRenderTarget(): THREE.RenderTarget {
    return this._edgesRT;
  }

  public get weightsRenderTarget(): THREE.RenderTarget {
    return this._weightsRT;
  }

  public get searchTexture(): THREE.DataTexture {
    return this._searchTexture;
  }

  public get areaTexture(): THREE.DataTexture {
    return this._areaTexture;
  }

  public get edgesMaterial(): NodeMaterial {
    return this._materialEdges;
  }

  public get weightsMaterial(): NodeMaterial {
    return this._materialWeights;
  }

  public getVramBytes(width: number, height: number): number {
    const px = Math.max(1, Math.floor(width)) * Math.max(1, Math.floor(height));
    const edgesBytes = px * 2; // RG8
    const weightsBytes = px * 4; // RGBA8
    const lutBytes =
      SMAA_SEARCH_TEX_WIDTH * SMAA_SEARCH_TEX_HEIGHT * 1 +
      SMAA_AREA_TEX_WIDTH * SMAA_AREA_TEX_HEIGHT * 2;
    return edgesBytes + weightsBytes + lutBytes;
  }

  public setSize(width: number, height: number): void {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    this._invSize.value.set(1 / w, 1 / h);
    this._edgesRT.setSize(w, h);
    this._weightsRT.setSize(w, h);
  }

  public override updateBefore(frame: NodeFrame): boolean | undefined {
    const renderer = frame.renderer;
    if (!renderer || !this._isSetupComplete) return undefined;

    _rendererState = RendererUtils.resetRendererState(renderer, _rendererState);

    const size = renderer.getDrawingBufferSize(_size);
    this.setSize(size.width, size.height);

    renderer.setClearColor(0x000000, 0);

    // Pass 1: Edges
    renderer.setRenderTarget(this._edgesRT);
    _quadMesh.material = this._materialEdges;
    _quadMesh.name = 'EngineSMAA / Edges';
    _quadMesh.render(renderer);

    // Pass 2: Blending Weights
    renderer.setRenderTarget(this._weightsRT);
    _quadMesh.material = this._materialWeights;
    _quadMesh.name = 'EngineSMAA / Weights';
    _quadMesh.render(renderer);

    RendererUtils.restoreRendererState(renderer, _rendererState);
    return undefined;
  }

  public override setup(builder: NodeBuilder): Node {
    const areaTexPixelSize = vec2(1 / SMAA_AREA_TEX_WIDTH, 1 / SMAA_AREA_TEX_HEIGHT);
    const areaTexSubtexSize = 1 / 7;

    const uvNode = this.textureNode.uvNode || uv();
    const lumaWeights = vec3(0.2126, 0.7152, 0.0722);
    const invSize = this._invSize;
    const invSize4 = vec4(invSize.x, invSize.y, invSize.x, invSize.y);
    const level0 = int(0);

    // Pass 1: Perceptual sRGB Luma Edge Detection
    const smaaEdgeDetection = Fn(() => {
      const vOffset0 = vec4(uvNode.x, uvNode.y, uvNode.x, uvNode.y)
        .add(invSize4.mul(vec4(-1.0, 0.0, 0.0, -1.0)))
        .toVertexStage();
      const vOffset1 = vec4(uvNode.x, uvNode.y, uvNode.x, uvNode.y)
        .add(invSize4.mul(vec4(1.0, 0.0, 0.0, 1.0)))
        .toVertexStage();
      const vOffset2 = vec4(uvNode.x, uvNode.y, uvNode.x, uvNode.y)
        .add(invSize4.mul(vec4(-2.0, 0.0, 0.0, -2.0)))
        .toVertexStage();

      const threshold = vec2(SMAA_THRESHOLD, SMAA_THRESHOLD);

      const lumC = dot(this.textureNode.sample(uvNode).rgb, lumaWeights).toConst();
      const lumLeft = dot(this.textureNode.sample(vOffset0.xy).rgb, lumaWeights).toConst();
      const lumTop = dot(this.textureNode.sample(vOffset0.zw).rgb, lumaWeights).toConst();

      const delta = vec4().toVar();
      delta.x = abs(lumC.sub(lumLeft));
      delta.y = abs(lumC.sub(lumTop));

      const edges = step(threshold, delta.xy).toVar();
      dot(edges, vec2(1.0, 1.0)).equal(0).discard();

      const lumRight = dot(this.textureNode.sample(vOffset1.xy).rgb, lumaWeights).toConst();
      const lumBottom = dot(this.textureNode.sample(vOffset1.zw).rgb, lumaWeights).toConst();
      delta.z = abs(lumC.sub(lumRight));
      delta.w = abs(lumC.sub(lumBottom));

      const maxDelta = max(delta.x, delta.y, delta.z, delta.w).toVar();

      const lumLeftLeft = dot(this.textureNode.sample(vOffset2.xy).rgb, lumaWeights).toConst();
      const lumTopTop = dot(this.textureNode.sample(vOffset2.zw).rgb, lumaWeights).toConst();
      delta.z = abs(lumC.sub(lumLeftLeft));
      delta.w = abs(lumC.sub(lumTopTop));

      maxDelta.assign(max(maxDelta, delta.z, delta.w));

      // Local contrast adaptation
      edges.xy.mulAssign(vec2(step(float(0.5).mul(maxDelta), delta.xy)));

      return vec4(edges, 0.0, 0.0);
    });

    // Pass 2: Blending Weight Calculation (SMAA_MAX_SEARCH_STEPS = 8)
    const smaaSearchLength = Fn(
      ([searchTex, e, bias, scale]: [TextureNode, Node<'vec2'>, Node<'float'>, Node<'float'>]) => {
        const colIdx = min(e.r.mul(32.0), float(31.0));
        const rowIdx = min(e.g.mul(32.0), float(31.0));
        const uCoord = bias.add(float(0.5).add(colIdx).div(SMAA_SEARCH_TEX_WIDTH).mul(scale.mul(2.0)));
        const vCoord = float(0.5).add(rowIdx).div(SMAA_SEARCH_TEX_HEIGHT);
        return float(255.0).mul(searchTex.sample(vec2(uCoord, vCoord)).level(level0).r);
      },
    );

    const smaaArea = Fn(
      ([areaTex, dist, e1, e2, offset]: [
        TextureNode,
        Node<'vec2'>,
        Node<'float'>,
        Node<'float'>,
        Node<'float'>,
      ]) => {
        let texcoord = float(SMAA_AREATEX_MAX_DISTANCE)
          .mul(float(4.0).mul(vec2(e1, e2)).round())
          .add(dist);
        texcoord = areaTexPixelSize.mul(texcoord).add(float(0.5).mul(areaTexPixelSize));
        texcoord.y.addAssign(float(areaTexSubtexSize).mul(offset));
        return areaTex.sample(texcoord).level(level0).rg;
      },
    );

    const smaaSearchXLeft = Fn(
      ([edgesTex, searchTex, texcoord, end]: [
        TextureNode,
        TextureNode,
        Node<'vec2'>,
        Node<'float'>,
      ]) => {
        const e = vec2(0.0, 1.0).toVar();
        const coord = vec2(texcoord).toVar();

        Loop({ start: int(0), end: int(SMAA_MAX_SEARCH_STEPS), type: 'int', condition: '<' }, () => {
          e.assign(edgesTex.sample(coord).level(level0).rg);
          coord.subAssign(vec2(2.0, 0.0).mul(invSize));

          If(
            coord.x
              .lessThanEqual(end)
              .or(e.g.lessThanEqual(float(0.8281)).or(e.r.notEqual(float(0.0)))),
            () => {
              Break();
            },
          );
        });

        coord.x.addAssign(float(0.25).mul(invSize.x));
        coord.x.addAssign(invSize.x);
        coord.x.addAssign(float(2.0).mul(invSize.x));
        coord.x.subAssign(invSize.x.mul(smaaSearchLength(searchTex, e, float(0.0), float(0.5))));
        return coord.x;
      },
    );

    const smaaSearchXRight = Fn(
      ([edgesTex, searchTex, texcoord, end]: [
        TextureNode,
        TextureNode,
        Node<'vec2'>,
        Node<'float'>,
      ]) => {
        const e = vec2(0.0, 1.0).toVar();
        const coord = vec2(texcoord).toVar();

        Loop({ start: int(0), end: int(SMAA_MAX_SEARCH_STEPS), type: 'int', condition: '<' }, () => {
          e.assign(edgesTex.sample(coord).level(level0).rg);
          coord.addAssign(vec2(2.0, 0.0).mul(invSize));

          If(
            coord.x
              .greaterThanEqual(end)
              .or(e.g.lessThanEqual(float(0.8281)).or(e.r.notEqual(float(0.0)))),
            () => {
              Break();
            },
          );
        });

        coord.x.subAssign(float(0.25).mul(invSize.x));
        coord.x.subAssign(invSize.x);
        coord.x.subAssign(float(2.0).mul(invSize.x));
        coord.x.addAssign(invSize.x.mul(smaaSearchLength(searchTex, e, float(0.5), float(0.5))));
        return coord.x;
      },
    );

    const smaaSearchYUp = Fn(
      ([edgesTex, searchTex, texcoord, end]: [
        TextureNode,
        TextureNode,
        Node<'vec2'>,
        Node<'float'>,
      ]) => {
        const e = vec2(1.0, 0.0).toVar();
        const coord = vec2(texcoord).toVar();

        Loop({ start: int(0), end: int(SMAA_MAX_SEARCH_STEPS), type: 'int', condition: '<' }, () => {
          e.assign(edgesTex.sample(coord).level(level0).rg);
          coord.addAssign(vec2(0.0, -2.0).mul(invSize));

          If(
            coord.y
              .lessThanEqual(end)
              .or(e.r.lessThanEqual(float(0.8281)).or(e.g.notEqual(float(0.0)))),
            () => {
              Break();
            },
          );
        });

        coord.y.addAssign(float(0.25).mul(invSize.y));
        coord.y.addAssign(invSize.y);
        coord.y.addAssign(float(2.0).mul(invSize.y));
        coord.y.subAssign(invSize.y.mul(smaaSearchLength(searchTex, e.gr, float(0.0), float(0.5))));
        return coord.y;
      },
    );

    const smaaSearchYDown = Fn(
      ([edgesTex, searchTex, texcoord, end]: [
        TextureNode,
        TextureNode,
        Node<'vec2'>,
        Node<'float'>,
      ]) => {
        const e = vec2(1.0, 0.0).toVar();
        const coord = vec2(texcoord).toVar();

        Loop({ start: int(0), end: int(SMAA_MAX_SEARCH_STEPS), type: 'int', condition: '<' }, () => {
          e.assign(edgesTex.sample(coord).level(level0).rg);
          coord.subAssign(vec2(0.0, -2.0).mul(invSize));

          If(
            coord.y
              .greaterThanEqual(end)
              .or(e.r.lessThanEqual(float(0.8281)).or(e.g.notEqual(float(0.0)))),
            () => {
              Break();
            },
          );
        });

        coord.y.subAssign(float(0.25).mul(invSize.y));
        coord.y.subAssign(invSize.y);
        coord.y.subAssign(float(2.0).mul(invSize.y));
        coord.y.addAssign(invSize.y.mul(smaaSearchLength(searchTex, e.gr, float(0.5), float(0.5))));
        return coord.y;
      },
    );

    const smaaWeights = Fn(() => {
      const vPixcoord = uvNode.xy.div(invSize).toVertexStage();
      const vOffset0 = vec4(uvNode.x, uvNode.y, uvNode.x, uvNode.y)
        .add(invSize4.mul(vec4(-0.25, -0.125, 1.25, -0.125)))
        .toVertexStage();
      const vOffset1 = vec4(uvNode.x, uvNode.y, uvNode.x, uvNode.y)
        .add(invSize4.mul(vec4(-0.125, -0.25, -0.125, 1.25)))
        .toVertexStage();
      const vOffset2 = vec4(vOffset0.xz, vOffset1.yw)
        .add(
          vec4(-2.0, 2.0, -2.0, 2.0)
            .mul(vec4(invSize.x, invSize.x, invSize.y, invSize.y))
            .mul(float(SMAA_MAX_SEARCH_STEPS)),
        )
        .toVertexStage();

      const weights = vec4(0.0, 0.0, 0.0, 0.0).toVar();
      const e = this._edgesTextureUniform.sample(uvNode).rg.toVar();

      If(e.g.greaterThan(float(0.0)), () => {
        const d = vec2().toVar();
        const coordsLeft = vec2().toVar();
        coordsLeft.x = smaaSearchXLeft(
          this._edgesTextureUniform,
          this._searchTextureUniform,
          vOffset0.xy,
          vOffset2.x,
        );
        coordsLeft.y = vOffset1.y;
        d.x = coordsLeft.x;

        const e1 = this._edgesTextureUniform.sample(coordsLeft).level(level0).r.toVar();

        const coordsRight = vec2().toVar();
        coordsRight.x = smaaSearchXRight(
          this._edgesTextureUniform,
          this._searchTextureUniform,
          vOffset0.zw,
          vOffset2.y,
        );
        coordsRight.y = vOffset1.y;
        d.y = coordsRight.x;

        d.assign(d.div(invSize.x).sub(vPixcoord.x));
        const sqrtD = sqrt(abs(d));

        const e2 = this._edgesTextureUniform
          .sample(coordsRight.add(vec2(1.0, 0.0).mul(invSize)))
          .level(level0)
          .r.toVar();

        weights.rg = smaaArea(this._areaTextureUniform, sqrtD, e1, e2, float(0.0));
      });

      If(e.r.greaterThan(float(0.0)), () => {
        const d = vec2().toVar();
        const coordsUp = vec2().toVar();
        coordsUp.y = smaaSearchYUp(
          this._edgesTextureUniform,
          this._searchTextureUniform,
          vOffset1.xy,
          vOffset2.z,
        );
        coordsUp.x = vOffset0.x;
        d.x = coordsUp.y;

        const e1 = this._edgesTextureUniform.sample(coordsUp).level(level0).g.toVar();

        const coordsDown = vec2().toVar();
        coordsDown.y = smaaSearchYDown(
          this._edgesTextureUniform,
          this._searchTextureUniform,
          vOffset1.zw,
          vOffset2.w,
        );
        coordsDown.x = vOffset0.x;
        d.y = coordsDown.y;

        d.assign(d.div(invSize.y).sub(vPixcoord.y));
        const sqrtD = sqrt(abs(d));

        const e2 = this._edgesTextureUniform
          .sample(coordsDown.add(vec2(0.0, 1.0).mul(invSize)))
          .level(level0)
          .g.toVar();

        weights.ba = smaaArea(this._areaTextureUniform, sqrtD, e1, e2, float(0.0));
      });

      return weights;
    });

    // Pass 3: Linear-Light Neighborhood Blending (sRGB -> Linear -> Blend -> Linear -> sRGB)
    const smaaBlend = Fn(() => {
      const vOffset1 = vec4(uvNode.x, uvNode.y, uvNode.x, uvNode.y)
        .add(invSize4.mul(vec4(1.0, 0.0, 0.0, 1.0)))
        .toVertexStage();
      const result = vec4().toVar();

      const a = vec4().toVar();
      a.xz = this._weightsTextureUniform.sample(uvNode).xz;
      a.y = this._weightsTextureUniform.sample(vOffset1.zw).g;
      a.w = this._weightsTextureUniform.sample(vOffset1.xy).a;

      If(dot(a, vec4(1.0)).lessThan(1e-5), () => {
        result.assign(this.textureNode.sample(uvNode).level(level0));
      }).Else(() => {
        const offset = vec2().toVar();
        offset.x = a.a.greaterThan(a.b).select(a.a, a.b.negate());
        offset.y = a.g.greaterThan(a.r).select(a.g, a.r.negate());

        If(abs(offset.x).greaterThan(abs(offset.y)), () => {
          offset.y.assign(0.0);
        }).Else(() => {
          offset.x.assign(0.0);
        });

        const cSrgb = (this.textureNode.sample(uvNode).level(level0) as unknown as Node<'vec4'>).toVar();
        const texcoord = vec2(uvNode.x, uvNode.y).toVar();
        texcoord.addAssign(sign(offset).mul(invSize));
        const copSrgb = (this.textureNode.sample(texcoord).level(level0) as unknown as Node<'vec4'>).toVar();
        const s = abs(offset.x)
          .greaterThan(abs(offset.y))
          .select(abs(offset.x), abs(offset.y))
          .toVar();

        // Decode tapped sRGB neighbors to linear light, blend linearly, re-encode to sRGB
        const cLin = sRGBTransferEOTF(clamp(cSrgb.rgb, vec3(0.0), vec3(1.0))) as unknown as Node<'vec3'>;
        const copLin = sRGBTransferEOTF(clamp(copSrgb.rgb, vec3(0.0), vec3(1.0))) as unknown as Node<'vec3'>;
        const blendedLin = mix(cLin, copLin, s as unknown as Node<'float'>);
        const blendedSrgb = sRGBTransferOETF(clamp(blendedLin, vec3(0.0), vec3(1.0))) as unknown as Node<'vec3'>;
        result.assign(vec4(blendedSrgb, mix(cSrgb.a, copSrgb.a, s as unknown as Node<'float'>)));
      });

      return result;
    });

    const internalBuilder = builder as unknown as InternalNodeBuilder;
    const sharedContext = context(internalBuilder.getSharedContext());

    this._materialEdges.contextNode = sharedContext as unknown as NodeMaterial['contextNode'];
    this._materialEdges.fragmentNode = smaaEdgeDetection();
    this._materialEdges.needsUpdate = true;

    this._materialWeights.contextNode = sharedContext as unknown as NodeMaterial['contextNode'];
    this._materialWeights.fragmentNode = smaaWeights();
    this._materialWeights.needsUpdate = true;

    this._isSetupComplete = true;

    return smaaBlend();
  }

  public override dispose(): void {
    super.dispose();
    this._edgesRT.dispose();
    this._weightsRT.dispose();
    this._searchTexture.dispose();
    this._areaTexture.dispose();
    this._materialEdges.dispose();
    this._materialWeights.dispose();
    this._isSetupComplete = false;
  }
}

export function engineSmaa(textureNode: TextureNode): EngineSmaaNode {
  return new EngineSmaaNode(textureNode);
}
