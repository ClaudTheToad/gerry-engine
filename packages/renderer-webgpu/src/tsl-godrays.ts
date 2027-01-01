import * as THREE from 'three';
import {
  Node,
  NodeMaterial,
  QuadMesh,
  RendererUtils,
  NodeUpdateType,
  type NodeBuilder,
  type NodeFrame,
  type PassNode,
  type TextureNode,
  type UniformNode,
} from 'three/webgpu';
import {
  Fn,
  If,
  Loop,
  abs,
  atan,
  clamp,
  context,
  depthToViewZ,
  dot,
  exp,
  float,
  floor,
  fract,
  getScreenPositionFromClip,
  getViewPosition,
  int,
  interleavedGradientNoise,
  isBackgroundDepth,
  length,
  max,
  min,
  mix,
  normalize,
  passTexture,
  pow,
  projectionDepth,
  reference,
  screenCoordinate,
  screenUV,
  select,
  smoothstep,
  sqrt,
  texture,
  textureSize,
  uniform,
  uniformArray,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import {
  GODRAYS_DEFAULT_DENSITY,
  GODRAYS_DEFAULT_MAX_DISTANCE,
  GODRAYS_DEFAULT_MIE_G,
  GODRAYS_RESOLUTION_SCALE,
} from './tsl-pass-defaults.js';

export {
  GODRAYS_DEFAULT_DENSITY,
  GODRAYS_DEFAULT_MAX_DISTANCE,
  GODRAYS_DEFAULT_MIE_G,
  GODRAYS_RESOLUTION_SCALE,
};
export const GODRAYS_RAYMARCH_STEPS = 16 as const;
export const GODRAYS_RADIAL_STEPS = 12 as const;
export const MAX_VOLUMETRIC_LOCAL_LIGHTS = 4 as const;

export type GodraysMode = 'raymarch' | 'radial';

export interface GodraysLocalLightInput {
  readonly position: readonly [number, number, number] | THREE.Vector3;
  readonly color: THREE.ColorRepresentation | readonly [number, number, number];
  readonly intensity: number;
  readonly radius: number;
}

export type SunShadowEvaluator = (worldPos: Node<'vec3'>) => Node<'float'>;

export interface EngineGodraysOptions {
  readonly mode?: GodraysMode;
  readonly resolutionScale?: number;
  readonly maxDistance?: number;
  readonly intensity?: number;
  readonly mieG?: number;
  readonly fogDensity?: number;
  readonly baseHeight?: number;
  readonly heightFalloff?: number;
  readonly blurEnabled?: boolean;
  readonly blurSharpness?: number;
  readonly blurRadius?: number;
  readonly useHalfFloat?: boolean;
  readonly sunColor?: THREE.ColorRepresentation;
  readonly sunShadowMap?: THREE.Texture | null;
  readonly sunShadowMatrix?: THREE.Matrix4 | null;
  readonly sunShadowNode?: Node | SunShadowEvaluator | null;
}

export interface MacklinLocalVolumetricOptions {
  readonly lightPosRadius?: ReturnType<typeof uniformArray<'vec4'>>;
  readonly lightColorIntensity?: ReturnType<typeof uniformArray<'vec4'>>;
  readonly uLocalLightCount?: UniformNode<'int'>;
  readonly fogDensity?: UniformNode<'float'> | number;
  readonly intensity?: UniformNode<'float'> | number;
  readonly maxDistance?: UniformNode<'float'> | number;
  readonly uvNode?: Node<'vec2'>;
}

interface InternalNodeBuilder {
  getSharedContext(): Record<string, unknown>;
}

interface CsmShadowLightLike {
  readonly shadow?: {
    readonly map?: { readonly depthTexture?: THREE.Texture | null } | null;
    readonly matrix?: THREE.Matrix4;
  } | null;
}

interface CsmShadowNodeLike {
  readonly lights?: readonly CsmShadowLightLike[];
}

const _quadMesh = /*@__PURE__*/ new QuadMesh(null as unknown as NodeMaterial);
const _size = /*@__PURE__*/ new THREE.Vector2();
const _scratchColor = /*@__PURE__*/ new THREE.Color();
const _scratchSunPos = /*@__PURE__*/ new THREE.Vector3();
const _scratchTargetPos = /*@__PURE__*/ new THREE.Vector3();
const _scratchCamPos = /*@__PURE__*/ new THREE.Vector3();
const _selectedDistSq = new Float64Array(MAX_VOLUMETRIC_LOCAL_LIGHTS);
const _selectedIdx = new Int32Array(MAX_VOLUMETRIC_LOCAL_LIGHTS);
let _rendererState: RendererUtils.RendererState = {} as RendererUtils.RendererState;

function safeFinite(val: number | undefined, fallback: number): number {
  return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function writeColorToScratch(
  value: THREE.ColorRepresentation | readonly [number, number, number],
  out: THREE.Color,
): void {
  if (Array.isArray(value)) {
    out.setRGB(
      Math.max(0, safeFinite(value[0], 1)),
      Math.max(0, safeFinite(value[1], 1)),
      Math.max(0, safeFinite(value[2], 1)),
    );
    return;
  }
  out.set(value as THREE.ColorRepresentation);
}

/**
 * Pure CPU Henyey-Greenstein scattering phase function (*RTR4* §14.1):
 * `p(cosTheta, g) = (1 - g^2) / (4 * pi * (1 + g^2 - 2*g*cosTheta)^1.5)`
 *
 * Clamped safely so `g in [-0.99, 0.99]` and `cosTheta in [-1, 1]` always yield a
 * strictly positive, finite probability density with peak forward scatter at `cosTheta = +1`.
 */
export function evaluateHenyeyGreensteinPhase(cosTheta: number, g: number): number {
  const safeCos = Number.isFinite(cosTheta) ? Math.max(-1, Math.min(1, cosTheta)) : 0;
  const safeG = Number.isFinite(g) ? Math.max(-0.99, Math.min(0.99, g)) : 0;
  const g2 = safeG * safeG;
  const denom = Math.max(1e-4, 1.0 + g2 - 2.0 * safeG * safeCos);
  return (1.0 - g2) / (4.0 * Math.PI * Math.pow(denom, 1.5));
}

/**
 * TSL Henyey-Greenstein phase function matching {@link evaluateHenyeyGreensteinPhase}.
 */
export function evaluateHenyeyGreensteinPhaseTSL(
  cosTheta: Node<'float'>,
  g: Node<'float'> | number,
): Node<'float'> {
  const safeCos = clamp(cosTheta, float(-1.0), float(1.0));
  const rawG = typeof g === 'number' ? float(g) : g;
  const safeG = clamp(rawG, float(-0.99), float(0.99)).toConst();
  const g2 = safeG.mul(safeG);
  const denom = max(float(1.0).add(g2).sub(safeG.mul(2.0).mul(safeCos)), float(1e-4));
  return float(1.0)
    .sub(g2)
    .div(float(4.0 * Math.PI).mul(pow(denom, float(1.5))));
}

/**
 * Pure CPU analytical closed-form Macklin single-scattering line integral (`SOTA-7`, *RTR4* §14.2 p. 603)
 * along camera view ray `origin + t * dir` over `t in [0, sceneDist]` clipped to light radius `lightRadius`:
 *
 * - Singularities near `r -> 0` are guarded via `h^2 = max(|L|^2 - tClosest^2, 1e-4)` and
 *   `rMidSq = clamp(max(tMid^2 + h^2, 1e-4), 1e-4, R^2)`.
 * - Behind-camera lights (`tClosest <= -lightRadius`) and lights occluded beyond `sceneDist`
 *   clamp cleanly to `0` with zero `NaN` or `Inf`.
 */
export function evaluateMacklinLineIntegral(
  originX: number,
  originY: number,
  originZ: number,
  dirX: number,
  dirY: number,
  dirZ: number,
  sceneDist: number,
  lightX: number,
  lightY: number,
  lightZ: number,
  lightRadius: number,
): number {
  if (
    !Number.isFinite(sceneDist) ||
    !Number.isFinite(lightRadius) ||
    sceneDist <= 0 ||
    lightRadius <= 1e-4
  ) {
    return 0;
  }

  const dLenSq = dirX * dirX + dirY * dirY + dirZ * dirZ;
  if (!Number.isFinite(dLenSq) || dLenSq <= 1e-12) {
    return 0;
  }
  const invDLen = 1.0 / Math.sqrt(dLenSq);
  const ndx = dirX * invDLen;
  const ndy = dirY * invDLen;
  const ndz = dirZ * invDLen;

  const lx = lightX - originX;
  const ly = lightY - originY;
  const lz = lightZ - originZ;
  if (!Number.isFinite(lx) || !Number.isFinite(ly) || !Number.isFinite(lz)) {
    return 0;
  }

  const tClosest = ndx * lx + ndy * ly + ndz * lz;
  const distSq = lx * lx + ly * ly + lz * lz;
  const hSq = Math.max(distSq - tClosest * tClosest, 1e-4);
  const h = Math.sqrt(hSq);

  const tMin = Math.max(0.0, tClosest - lightRadius);
  const tMax = Math.min(sceneDist, tClosest + lightRadius);
  if (tMax <= tMin) {
    return 0;
  }

  const t0 = tMin - tClosest;
  const t1 = tMax - tClosest;
  const rawIntegral = Math.max(0.0, (Math.atan(t1 / h) - Math.atan(t0 / h)) / h);

  const tMid = 0.5 * (t0 + t1);
  const radiusSq = Math.max(lightRadius * lightRadius, 1e-4);
  const rMidSq = Math.min(radiusSq, Math.max(tMid * tMid + hSq, 1e-4));
  const smooth = Math.max(0.0, Math.min(1.0, 1.0 - rMidSq / radiusSq));
  const windowWeight = smooth * smooth;

  return rawIntegral * windowWeight;
}

/**
 * Zero-allocation CPU selection of up to {@link MAX_VOLUMETRIC_LOCAL_LIGHTS} (`4`) nearest
 * active local lights into compact `vec4` uniform arrays (`lightPosRadius`, `lightColorIntensity`).
 */
export function selectNearestVolumetricLightsCpu(
  lights: readonly GodraysLocalLightInput[],
  cameraPos: THREE.Vector3,
  outPosRadius: readonly THREE.Vector4[],
  outColorIntensity: readonly THREE.Vector4[],
): number {
  const maxSlots = Math.min(
    MAX_VOLUMETRIC_LOCAL_LIGHTS,
    outPosRadius.length,
    outColorIntensity.length,
  );
  if (maxSlots <= 0 || lights.length === 0) {
    for (let i = 0; i < maxSlots; i++) {
      outPosRadius[i]!.set(0, 0, 0, 0);
      outColorIntensity[i]!.set(0, 0, 0, 0);
    }
    return 0;
  }

  let selectedCount = 0;
  const cx = safeFinite(cameraPos.x, 0);
  const cy = safeFinite(cameraPos.y, 0);
  const cz = safeFinite(cameraPos.z, 0);

  for (let i = 0; i < lights.length; i++) {
    const light = lights[i]!;
    const radius = safeFinite(light.radius, 0);
    const intensity = safeFinite(light.intensity, 0);
    if (radius <= 1e-4 || intensity <= 1e-5) continue;

    const px = Array.isArray(light.position)
      ? safeFinite(light.position[0], 0)
      : safeFinite((light.position as THREE.Vector3).x, 0);
    const py = Array.isArray(light.position)
      ? safeFinite(light.position[1], 0)
      : safeFinite((light.position as THREE.Vector3).y, 0);
    const pz = Array.isArray(light.position)
      ? safeFinite(light.position[2], 0)
      : safeFinite((light.position as THREE.Vector3).z, 0);

    const dx = px - cx;
    const dy = py - cy;
    const dz = pz - cz;
    // Distance to light bounding sphere surface gives fair priority to large nearby lights
    const centerDist = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const score = Math.max(0, centerDist - radius) * Math.max(0, centerDist - radius) + centerDist * 0.01;

    if (selectedCount < maxSlots) {
      let pos = selectedCount;
      while (pos > 0 && _selectedDistSq[pos - 1]! > score) {
        _selectedDistSq[pos] = _selectedDistSq[pos - 1]!;
        _selectedIdx[pos] = _selectedIdx[pos - 1]!;
        pos--;
      }
      _selectedDistSq[pos] = score;
      _selectedIdx[pos] = i;
      selectedCount++;
    } else if (score < _selectedDistSq[maxSlots - 1]!) {
      let pos = maxSlots - 1;
      while (pos > 0 && _selectedDistSq[pos - 1]! > score) {
        _selectedDistSq[pos] = _selectedDistSq[pos - 1]!;
        _selectedIdx[pos] = _selectedIdx[pos - 1]!;
        pos--;
      }
      _selectedDistSq[pos] = score;
      _selectedIdx[pos] = i;
    }
  }

  for (let slot = 0; slot < selectedCount; slot++) {
    const light = lights[_selectedIdx[slot]!]!;
    const px = Array.isArray(light.position)
      ? safeFinite(light.position[0], 0)
      : safeFinite((light.position as THREE.Vector3).x, 0);
    const py = Array.isArray(light.position)
      ? safeFinite(light.position[1], 0)
      : safeFinite((light.position as THREE.Vector3).y, 0);
    const pz = Array.isArray(light.position)
      ? safeFinite(light.position[2], 0)
      : safeFinite((light.position as THREE.Vector3).z, 0);
    const radius = Math.max(1e-4, safeFinite(light.radius, 1));
    const intensity = Math.max(0, safeFinite(light.intensity, 0));

    writeColorToScratch(light.color, _scratchColor);
    outPosRadius[slot]!.set(px, py, pz, radius);
    outColorIntensity[slot]!.set(_scratchColor.r, _scratchColor.g, _scratchColor.b, intensity);
  }

  for (let slot = selectedCount; slot < maxSlots; slot++) {
    outPosRadius[slot]!.set(0, 0, 0, 0);
    outColorIntensity[slot]!.set(0, 0, 0, 0);
  }

  return selectedCount;
}

/**
 * Pure ALU TSL evaluation of SOTA-7 Macklin local-light analytical airlight integral
 * over up to {@link MAX_VOLUMETRIC_LOCAL_LIGHTS} (`4`) nearest point lights (`0` extra texture samplers).
 */
function buildMacklinScatterRgbNode(
  camWorldPos: Node<'vec3'>,
  worldRayDir: Node<'vec3'>,
  sceneDist: Node<'float'>,
  lightPosRadius: ReturnType<typeof uniformArray<'vec4'>>,
  lightColorIntensity: ReturnType<typeof uniformArray<'vec4'>>,
  uLocalLightCount: UniformNode<'int'>,
  fogDensity: Node<'float'>,
  intensityScale: Node<'float'>,
): Node<'vec3'> {
  const accumRgb = vec3(0.0, 0.0, 0.0).toVar();

  Loop(
    { start: int(0), end: uLocalLightCount, type: 'int', condition: '<' },
    ({ i }) => {
      const pr = lightPosRadius.element(i).toConst();
      const ci = lightColorIntensity.element(i).toConst();
      const radius = max(pr.w, float(1e-4)).toConst();
      const lightIntensity = max(ci.w, float(0.0)).toConst();

      const toLight = pr.xyz.sub(camWorldPos).toConst();
      const tClosest = dot(worldRayDir, toLight).toConst();
      const distSq = dot(toLight, toLight).toConst();
      const hSq = max(distSq.sub(tClosest.mul(tClosest)), float(1e-4)).toConst();
      const h = sqrt(hSq).toConst();

      const tMin = max(float(0.0), tClosest.sub(radius)).toConst();
      const tMax = min(sceneDist, tClosest.add(radius)).toConst();
      const hasSegment = tMax.greaterThan(tMin);
      const safeTMax = max(tMax, tMin).toConst();

      const t0 = tMin.sub(tClosest).toConst();
      const t1 = safeTMax.sub(tClosest).toConst();
      const rawIntegral = max(
        atan(t1.div(h)).sub(atan(t0.div(h))).div(h),
        float(0.0),
      ).toConst();

      const tMid = t0.add(t1).mul(0.5).toConst();
      const radiusSq = max(radius.mul(radius), float(1e-4)).toConst();
      const rMidSq = clamp(
        max(tMid.mul(tMid).add(hSq), float(1e-4)),
        float(1e-4),
        radiusSq,
      ).toConst();
      const smooth = clamp(float(1.0).sub(rMidSq.div(radiusSq)), float(0.0), float(1.0));
      const windowWeight = smooth.mul(smooth);

      const scatter = select(
        hasSegment.and(pr.w.greaterThan(float(1e-4))),
        rawIntegral.mul(windowWeight).mul(lightIntensity),
        float(0.0),
      );

      accumRgb.addAssign(ci.rgb.mul(scatter));
    },
  );

  return accumRgb.mul(max(fogDensity, float(0.0))).mul(max(intensityScale, float(0.0)));
}

/**
 * Pure ALU SOTA-7 Macklin Volumetric Local-Light Scattering Node (`0` RenderTargets, `0` extra samplers).
 * Evaluates closed-form `atan` single scattering across up to `4` nearest dynamic lights.
 */
export class MacklinLocalVolumetricNode extends Node<'vec4'> {
  public static get type(): string {
    return 'MacklinLocalVolumetricNode';
  }

  public depthNode: TextureNode | null;
  public readonly lightPosRadiusVec4s: THREE.Vector4[];
  public readonly lightColorIntensityVec4s: THREE.Vector4[];
  public readonly lightPosRadius: ReturnType<typeof uniformArray<'vec4'>>;
  public readonly lightColorIntensity: ReturnType<typeof uniformArray<'vec4'>>;
  public readonly uLocalLightCount: UniformNode<'int'>;
  public readonly fogDensity: UniformNode<'float'>;
  public readonly intensity: UniformNode<'float'>;
  public readonly maxDistance: UniformNode<'float'>;

  private readonly _camera: THREE.Camera;
  private readonly _uvNode: Node<'vec2'> | null;
  private readonly _cameraMatrixWorld: UniformNode<'mat4'>;
  private readonly _cameraProjectionMatrixInverse: UniformNode<'mat4'>;
  private readonly _cameraPosition: UniformNode<'vec3'>;
  private readonly _cameraNear: Node<'float'>;
  private readonly _cameraFar: Node<'float'>;

  constructor(
    depthNode: TextureNode | null,
    camera: THREE.Camera,
    options?: MacklinLocalVolumetricOptions,
  ) {
    super('vec4');

    this.depthNode = depthNode;
    this._camera = camera;
    this._uvNode = options?.uvNode ?? null;
    this.updateBeforeType = NodeUpdateType.FRAME;

    this.lightPosRadiusVec4s = Array.from(
      { length: MAX_VOLUMETRIC_LOCAL_LIGHTS },
      () => new THREE.Vector4(0, 0, 0, 0),
    );
    this.lightColorIntensityVec4s = Array.from(
      { length: MAX_VOLUMETRIC_LOCAL_LIGHTS },
      () => new THREE.Vector4(0, 0, 0, 0),
    );

    this.lightPosRadius =
      options?.lightPosRadius ?? uniformArray<'vec4'>(this.lightPosRadiusVec4s, 'vec4');
    this.lightColorIntensity =
      options?.lightColorIntensity ?? uniformArray<'vec4'>(this.lightColorIntensityVec4s, 'vec4');
    this.uLocalLightCount =
      options?.uLocalLightCount ?? (uniform(0, 'int') as UniformNode<'int'>);
    this.fogDensity =
      typeof options?.fogDensity === 'number'
        ? uniform(Math.max(0, options.fogDensity))
        : (options?.fogDensity ?? uniform(GODRAYS_DEFAULT_DENSITY));
    this.intensity =
      typeof options?.intensity === 'number'
        ? uniform(Math.max(0, options.intensity))
        : (options?.intensity ?? uniform(1.0));
    this.maxDistance =
      typeof options?.maxDistance === 'number'
        ? uniform(Math.max(1, options.maxDistance))
        : (options?.maxDistance ?? uniform(GODRAYS_DEFAULT_MAX_DISTANCE));

    this._cameraMatrixWorld = uniform(camera.matrixWorld);
    this._cameraProjectionMatrixInverse = uniform(camera.projectionMatrixInverse);
    this._cameraPosition = uniform(new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld));
    this._cameraNear = reference('near', 'float', camera) as unknown as Node<'float'>;
    this._cameraFar = reference('far', 'float', camera) as unknown as Node<'float'>;
  }

  public setLocalLights(
    lights: readonly GodraysLocalLightInput[],
    cameraPosition?: THREE.Vector3,
  ): number {
    const camPos =
      cameraPosition ?? _scratchCamPos.setFromMatrixPosition(this._camera.matrixWorld);
    const count = selectNearestVolumetricLightsCpu(
      lights,
      camPos,
      this.lightPosRadiusVec4s,
      this.lightColorIntensityVec4s,
    );
    this.uLocalLightCount.value = count;
    return count;
  }

  public override updateBefore(): boolean | undefined {
    this._cameraPosition.value.setFromMatrixPosition(this._camera.matrixWorld);
    return undefined;
  }

  public override setup(): Node {
    const uvNode = this._uvNode ?? uv();

    const macklinPass = Fn(() => {
      const midViewPos = getViewPosition(
        uvNode,
        float(0.5),
        this._cameraProjectionMatrixInverse,
      ).toConst();
      const viewRayDir = normalize(midViewPos).toConst();
      const worldRayDir = normalize(
        this._cameraMatrixWorld.mul(vec4(viewRayDir, 0.0)).xyz,
      ).toConst();

      let sceneDist: Node<'float'> = this.maxDistance;
      if (this.depthNode !== null) {
        const rawDepth = this.depthNode.sample(uvNode).r;
        const projDepth = projectionDepth(rawDepth, this._cameraNear, this._cameraFar).toConst();
        const sceneViewZ = depthToViewZ(
          rawDepth,
          this._cameraNear,
          this._cameraFar,
          this._camera,
        ).toConst();
        const cosZ = max(viewRayDir.z.negate(), float(0.1)).toConst();
        const rayDist = clamp(sceneViewZ.negate().div(cosZ), float(0.0), this.maxDistance);
        sceneDist = select(isBackgroundDepth(projDepth), this.maxDistance, rayDist).toConst();
      }

      const rgb = buildMacklinScatterRgbNode(
        this._cameraPosition,
        worldRayDir,
        sceneDist,
        this.lightPosRadius,
        this.lightColorIntensity,
        this.uLocalLightCount,
        this.fogDensity,
        this.intensity,
      );

      return vec4(max(rgb, vec3(0.0)), float(0.0));
    });

    return macklinPass();
  }
}

/**
 * Factory creating a standalone {@link MacklinLocalVolumetricNode} (`SOTA-7`).
 */
export function createMacklinLocalVolumetricNode(
  depthNode: TextureNode | null,
  camera: THREE.Camera,
  options?: MacklinLocalVolumetricOptions,
): MacklinLocalVolumetricNode {
  return new MacklinLocalVolumetricNode(depthNode, camera, options);
}

/**
 * Adds quarter-resolution Godrays onto an HDR color node using a 4-tap depth-aware
 * joint bilateral upsample (`depthToViewZ` Reversed-Z safe) to prevent edge halos.
 */
export function applyGodraysAdditive(
  hdrNode: Node<'vec4'>,
  godraysTexNode: TextureNode,
  depthNode: TextureNode | null | undefined,
  camera: THREE.Camera | null | undefined,
  weight: UniformNode<'float'> | number = 1.0,
): Node<'vec4'> {
  const weightNode =
    typeof weight === 'number'
      ? float(Math.max(0, safeFinite(weight, 1.0)))
      : (weight as unknown as Node<'float'>);

  if (!depthNode || !camera) {
    const raw = max(godraysTexNode.sample(screenUV).rgb, vec3(0.0));
    return vec4(
      hdrNode.rgb.add(raw.mul(max(weightNode, float(0.0)))),
      hdrNode.a,
    ) as unknown as Node<'vec4'>;
  }

  const camNear = reference('near', 'float', camera) as unknown as Node<'float'>;
  const camFar = reference('far', 'float', camera) as unknown as Node<'float'>;

  const upsampledRgb = Fn(() => {
    const grSize = vec2(textureSize(godraysTexNode, 0)).toConst();
    const invGrSize = vec2(1.0).div(max(grSize, vec2(1.0))).toConst();
    const fCoord = screenUV.mul(grSize).sub(0.5).toConst();
    const baseTexel = floor(fCoord).toConst();
    const f = fract(fCoord).toConst();

    const centerZ = depthToViewZ(
      depthNode.sample(screenUV).r,
      camNear,
      camFar,
      camera,
    ).toConst();

    const tap = (ox: number, oy: number, spatialW: Node<'float'>) => {
      const sampleUv = clamp(
        baseTexel.add(vec2(ox + 0.5, oy + 0.5)).mul(invGrSize),
        vec2(0.0, 0.0),
        vec2(1.0, 1.0),
      );
      const grVal = max(godraysTexNode.sample(sampleUv).rgb, vec3(0.0));
      const sampleZ = depthToViewZ(
        depthNode.sample(sampleUv).r,
        camNear,
        camFar,
        camera,
      );
      const dz = abs(sampleZ.sub(centerZ));
      const depthW = float(1.0).div(float(1.0).add(dz.mul(dz).mul(8.0)));
      const w = spatialW.mul(depthW);
      return { weightedRgb: grVal.mul(w), weight: w };
    };

    const oneMinusFx = float(1.0).sub(f.x);
    const oneMinusFy = float(1.0).sub(f.y);
    const t00 = tap(0, 0, oneMinusFx.mul(oneMinusFy));
    const t10 = tap(1, 0, f.x.mul(oneMinusFy));
    const t01 = tap(0, 1, oneMinusFx.mul(f.y));
    const t11 = tap(1, 1, f.x.mul(f.y));

    const rgbSum = t00.weightedRgb
      .add(t10.weightedRgb)
      .add(t01.weightedRgb)
      .add(t11.weightedRgb);
    const wSum = t00.weight.add(t10.weight).add(t01.weight).add(t11.weight);
    return max(rgbSum.div(max(wSum, float(1e-4))), vec3(0.0));
  })();

  return vec4(
    hdrNode.rgb.add(upsampledRgb.mul(max(weightNode, float(0.0)))),
    hdrNode.a,
  ) as unknown as Node<'vec4'>;
}

/**
 * CSM-Safe Dual-Tier Quarter-Resolution Volumetric Godrays + SOTA-7 Macklin Node (`F3`).
 *
 * Intentionally avoids the upstream display godrays add-on (which dereferences
 * `sun.shadow.map.depthTexture` directly and crashes under `CSMShadowNode` when
 * `sun.shadow.map === null`).
 */
export class EngineGodraysNode extends Node<'vec4'> {
  public static get type(): string {
    return 'EngineGodraysNode';
  }

  public depthNode: TextureNode;
  public readonly maxDistance: UniformNode<'float'>;
  public readonly intensity: UniformNode<'float'>;
  public readonly mieG: UniformNode<'float'>;
  public readonly fogDensity: UniformNode<'float'>;
  public readonly baseHeight: UniformNode<'float'>;
  public readonly heightFalloff: UniformNode<'float'>;
  public readonly blurSharpness: UniformNode<'float'>;
  public readonly blurRadius: UniformNode<'float'>;
  public readonly sunColor: UniformNode<'color'>;
  public readonly lightPosRadiusVec4s: THREE.Vector4[];
  public readonly lightColorIntensityVec4s: THREE.Vector4[];
  public readonly lightPosRadius: ReturnType<typeof uniformArray<'vec4'>>;
  public readonly lightColorIntensity: ReturnType<typeof uniformArray<'vec4'>>;
  public readonly uLocalLightCount: UniformNode<'int'>;

  public resolutionScale: number;
  public blurEnabled: boolean;
  public readonly useHalfFloat: boolean;

  private _mode: GodraysMode;
  private readonly _camera: THREE.Camera;
  private _sunLight: THREE.DirectionalLight | null;
  private _sunShadowMap: THREE.Texture | null;
  private _explicitShadowMapProvided = false;
  private _sunShadowNode: Node | SunShadowEvaluator | null;
  private readonly _sunDirection: UniformNode<'vec3'>;
  private readonly _sunShadowMatrix: UniformNode<'mat4'>;
  private readonly _cameraMatrixWorld: UniformNode<'mat4'>;
  private readonly _cameraMatrixWorldInverse: UniformNode<'mat4'>;
  private readonly _cameraProjectionMatrix: UniformNode<'mat4'>;
  private readonly _cameraProjectionMatrixInverse: UniformNode<'mat4'>;
  private readonly _cameraPosition: UniformNode<'vec3'>;
  private readonly _cameraNear: Node<'float'>;
  private readonly _cameraFar: Node<'float'>;

  private readonly _renderTarget: THREE.RenderTarget;
  private readonly _blurRenderTarget: THREE.RenderTarget;
  private readonly _blurInput: TextureNode;
  private readonly _blurDirection: UniformNode<'vec2'>;
  private readonly _material: NodeMaterial;
  private readonly _blurMaterial: NodeMaterial;
  private readonly _textureNode: TextureNode;
  private _sunShadowTexNode: TextureNode | null = null;
  private _sharedContext: Node | null = null;
  private readonly _resolution = new THREE.Vector2(1, 1);
  private _isSetupComplete = false;

  constructor(
    depthNode: TextureNode,
    camera: THREE.Camera,
    sunLight: THREE.DirectionalLight | null = null,
    options?: EngineGodraysOptions,
  ) {
    super('vec4');

    this.depthNode = depthNode;
    this._camera = camera;
    this._sunLight = sunLight;
    this._mode = options?.mode ?? 'raymarch';
    this.resolutionScale = Math.max(
      0.125,
      Math.min(0.5, safeFinite(options?.resolutionScale, GODRAYS_RESOLUTION_SCALE)),
    );
    this.blurEnabled = options?.blurEnabled ?? true;
    this.useHalfFloat = options?.useHalfFloat ?? true;
    this.updateBeforeType = NodeUpdateType.FRAME;

    this.maxDistance = uniform(
      Math.max(1.0, safeFinite(options?.maxDistance, GODRAYS_DEFAULT_MAX_DISTANCE)),
    );
    this.intensity = uniform(Math.max(0.0, safeFinite(options?.intensity, 1.0)));
    this.mieG = uniform(
      Math.max(-0.99, Math.min(0.99, safeFinite(options?.mieG, GODRAYS_DEFAULT_MIE_G))),
    );
    this.fogDensity = uniform(
      Math.max(0.0, safeFinite(options?.fogDensity, GODRAYS_DEFAULT_DENSITY)),
    );
    this.baseHeight = uniform(safeFinite(options?.baseHeight, 0.0));
    this.heightFalloff = uniform(Math.max(0.0, safeFinite(options?.heightFalloff, 0.06)));
    this.blurSharpness = uniform(Math.max(0.01, safeFinite(options?.blurSharpness, 2.0)));
    this.blurRadius = uniform(Math.max(0.05, safeFinite(options?.blurRadius, 1.5)));

    const initialSunColor = new THREE.Color(options?.sunColor ?? sunLight?.color ?? 0xfff7ed);
    this.sunColor = uniform(initialSunColor) as UniformNode<'color'>;

    this._sunDirection = uniform(new THREE.Vector3(0.4, 0.75, 0.52).normalize());
    this._sunShadowMatrix = uniform(
      options?.sunShadowMatrix ? options.sunShadowMatrix.clone() : new THREE.Matrix4(),
    );
    this._sunShadowMap = options?.sunShadowMap ?? null;
    this._explicitShadowMapProvided = options !== undefined && 'sunShadowMap' in options;
    this._sunShadowNode = options?.sunShadowNode ?? null;
    if (this._sunShadowMap) {
      this._sunShadowTexNode = texture(this._sunShadowMap);
    }

    this.lightPosRadiusVec4s = Array.from(
      { length: MAX_VOLUMETRIC_LOCAL_LIGHTS },
      () => new THREE.Vector4(0, 0, 0, 0),
    );
    this.lightColorIntensityVec4s = Array.from(
      { length: MAX_VOLUMETRIC_LOCAL_LIGHTS },
      () => new THREE.Vector4(0, 0, 0, 0),
    );
    this.lightPosRadius = uniformArray<'vec4'>(this.lightPosRadiusVec4s, 'vec4');
    this.lightColorIntensity = uniformArray<'vec4'>(this.lightColorIntensityVec4s, 'vec4');
    this.uLocalLightCount = uniform(0, 'int') as UniformNode<'int'>;

    this._cameraMatrixWorld = uniform(camera.matrixWorld);
    this._cameraMatrixWorldInverse = uniform(camera.matrixWorldInverse);
    this._cameraProjectionMatrix = uniform(camera.projectionMatrix);
    this._cameraProjectionMatrixInverse = uniform(camera.projectionMatrixInverse);
    this._cameraPosition = uniform(new THREE.Vector3().setFromMatrixPosition(camera.matrixWorld));
    this._cameraNear = reference('near', 'float', camera) as unknown as Node<'float'>;
    this._cameraFar = reference('far', 'float', camera) as unknown as Node<'float'>;

    const rtType = this.useHalfFloat ? THREE.HalfFloatType : THREE.UnsignedByteType;
    this._renderTarget = new THREE.RenderTarget(1, 1, {
      depthBuffer: false,
      format: THREE.RGBAFormat,
      type: rtType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
    });
    this._renderTarget.texture.name = 'EngineGodrays / QuarterRes';
    this._renderTarget.texture.generateMipmaps = false;

    this._blurRenderTarget = new THREE.RenderTarget(1, 1, {
      depthBuffer: false,
      format: THREE.RGBAFormat,
      type: rtType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
      wrapS: THREE.ClampToEdgeWrapping,
      wrapT: THREE.ClampToEdgeWrapping,
    });
    this._blurRenderTarget.texture.name = 'EngineGodrays / BlurPingPong';
    this._blurRenderTarget.texture.generateMipmaps = false;

    this._blurInput = texture(this._renderTarget.texture);
    this._blurDirection = uniform(new THREE.Vector2(1, 0));

    this._material = new NodeMaterial();
    this._material.name = 'EngineGodrays / Main';
    this._material.depthTest = false;
    this._material.depthWrite = false;

    this._blurMaterial = new NodeMaterial();
    this._blurMaterial.name = 'EngineGodrays / DepthAwareBlur';
    this._blurMaterial.depthTest = false;
    this._blurMaterial.depthWrite = false;

    this._textureNode = passTexture(this as unknown as PassNode, this._renderTarget.texture);

    this.syncSunUniformsFromLight(this._explicitShadowMapProvided);
  }

  public get mode(): GodraysMode {
    return this._mode;
  }

  public get isSetupComplete(): boolean {
    return this._isSetupComplete;
  }

  public get renderTarget(): THREE.RenderTarget {
    return this._renderTarget;
  }

  public get blurRenderTarget(): THREE.RenderTarget {
    return this._blurRenderTarget;
  }

  public get material(): NodeMaterial {
    return this._material;
  }

  public get blurMaterial(): NodeMaterial {
    return this._blurMaterial;
  }

  public get sunLight(): THREE.DirectionalLight | null {
    return this._sunLight;
  }

  public get sunShadowMap(): THREE.Texture | null {
    return this._sunShadowMap;
  }

  public getTextureNode(): TextureNode {
    return this._textureNode;
  }

  public setDepthNode(depthNode: TextureNode): void {
    this.depthNode = depthNode;
    if (this._isSetupComplete) {
      this.rebuildPassMaterials();
    }
  }

  public setMode(mode: GodraysMode): boolean {
    if (this._mode === mode) return false;
    this._mode = mode;
    if (this._isSetupComplete) {
      this.rebuildPassMaterials();
    }
    return true;
  }

  public setSunLight(
    sunLight: THREE.DirectionalLight | null,
    options?: {
      readonly shadowMap?: THREE.Texture | null;
      readonly shadowMatrix?: THREE.Matrix4 | null;
      readonly shadowNode?: Node | SunShadowEvaluator | null;
    },
  ): void {
    this._sunLight = sunLight;
    const prevHadShadow = this._sunShadowMap !== null || this._sunShadowNode !== null;

    if (options && 'shadowNode' in options) {
      this._sunShadowNode = options.shadowNode ?? null;
    }
    if (options && 'shadowMap' in options) {
      this._sunShadowMap = options.shadowMap ?? null;
      this._explicitShadowMapProvided = true;
    } else if (!sunLight) {
      this._sunShadowMap = null;
      this._explicitShadowMapProvided = false;
    } else if (options !== undefined) {
      this._explicitShadowMapProvided = false;
    }
    if (options?.shadowMatrix) {
      this._sunShadowMatrix.value.copy(options.shadowMatrix);
    }

    this.syncSunUniformsFromLight(this._explicitShadowMapProvided);

    const nextHasShadow = this._sunShadowMap !== null || this._sunShadowNode !== null;
    if (this._sunShadowMap) {
      if (this._sunShadowTexNode) {
        this._sunShadowTexNode.value = this._sunShadowMap;
      } else {
        this._sunShadowTexNode = texture(this._sunShadowMap);
      }
    } else {
      this._sunShadowTexNode = null;
    }

    if (this._isSetupComplete && prevHadShadow !== nextHasShadow) {
      this.rebuildPassMaterials();
    }
  }

  public setLocalLights(
    lights: readonly GodraysLocalLightInput[],
    cameraPosition?: THREE.Vector3,
  ): number {
    const camPos =
      cameraPosition ?? _scratchCamPos.setFromMatrixPosition(this._camera.matrixWorld);
    const count = selectNearestVolumetricLightsCpu(
      lights,
      camPos,
      this.lightPosRadiusVec4s,
      this.lightColorIntensityVec4s,
    );
    this.uLocalLightCount.value = count;
    return count;
  }

  public getVramBytes(width: number, height: number): number {
    const qw = Math.max(1, Math.round(Math.max(1, width) * this.resolutionScale));
    const qh = Math.max(1, Math.round(Math.max(1, height) * this.resolutionScale));
    const bytesPerPixel = this.useHalfFloat ? 8 : 4;
    const rtCount = this.blurEnabled ? 2 : 1;
    return qw * qh * bytesPerPixel * rtCount;
  }

  public setSize(width: number, height: number): void {
    const qw = Math.max(1, Math.round(Math.max(1, width) * this.resolutionScale));
    const qh = Math.max(1, Math.round(Math.max(1, height) * this.resolutionScale));
    this._resolution.set(qw, qh);
    this._renderTarget.setSize(qw, qh);
    this._blurRenderTarget.setSize(qw, qh);
  }

  private syncSunUniformsFromLight(explicitShadowMapProvided: boolean): boolean {
    const sun = this._sunLight;
    if (!sun) return false;

    _scratchSunPos.setFromMatrixPosition(sun.matrixWorld);
    if (_scratchSunPos.lengthSq() < 1e-8) {
      _scratchSunPos.copy(sun.position);
    }
    _scratchTargetPos.setFromMatrixPosition(sun.target.matrixWorld);
    if (_scratchTargetPos.lengthSq() < 1e-8) {
      _scratchTargetPos.copy(sun.target.position);
    }
    _scratchSunPos.sub(_scratchTargetPos);
    if (_scratchSunPos.lengthSq() > 1e-8) {
      this._sunDirection.value.copy(_scratchSunPos).normalize();
    }
    this.sunColor.value.copy(sun.color);

    if (explicitShadowMapProvided) {
      return false;
    }

    const prevMap = this._sunShadowMap;
    let resolvedMap: THREE.Texture | null = null;
    let resolvedMatrix: THREE.Matrix4 | null = null;

    const shadow = sun.shadow as
      | (THREE.DirectionalLightShadow & { shadowNode?: CsmShadowNodeLike | null })
      | null
      | undefined;

    if (shadow) {
      const csm = shadow.shadowNode;
      if (csm && Array.isArray(csm.lights) && csm.lights.length > 0) {
        // Prefer mid cascade (index 1) for volumetric shafts, falling back to cascade 0
        const orderedCascades =
          csm.lights.length > 1
            ? [csm.lights[1]!, csm.lights[0]!, ...csm.lights.slice(2)]
            : csm.lights;
        for (const cascadeLight of orderedCascades) {
          const tex = cascadeLight?.shadow?.map?.depthTexture ?? null;
          if (tex) {
            resolvedMap = tex;
            resolvedMatrix = cascadeLight?.shadow?.matrix ?? null;
            break;
          }
        }
      } else if (shadow.map?.depthTexture) {
        resolvedMap = shadow.map.depthTexture;
        resolvedMatrix = shadow.matrix;
      }
    }

    if (resolvedMatrix) {
      this._sunShadowMatrix.value.copy(resolvedMatrix);
    }

    const prevNull = prevMap === null;
    const nextNull = resolvedMap === null;
    this._sunShadowMap = resolvedMap;
    if (resolvedMap) {
      if (this._sunShadowTexNode) {
        this._sunShadowTexNode.value = resolvedMap;
      } else {
        this._sunShadowTexNode = texture(resolvedMap);
      }
    } else {
      this._sunShadowTexNode = null;
    }

    return prevNull !== nextNull;
  }

  public override updateBefore(frame: NodeFrame): boolean | undefined {
    const renderer = frame.renderer;
    if (!renderer || !this._isSetupComplete) return undefined;

    this._cameraPosition.value.setFromMatrixPosition(this._camera.matrixWorld);
    const shadowBindingChanged = this.syncSunUniformsFromLight(this._explicitShadowMapProvided);
    if (shadowBindingChanged) {
      this.rebuildPassMaterials();
    }

    _rendererState = RendererUtils.resetRendererState(renderer, _rendererState);

    const size = renderer.getDrawingBufferSize(_size);
    this.setSize(size.width, size.height);

    renderer.setClearColor(0x000000, 1);
    renderer.setRenderTarget(this._renderTarget);
    _quadMesh.material = this._material;
    _quadMesh.name =
      this._mode === 'raymarch' ? 'EngineGodrays / Raymarch' : 'EngineGodrays / Radial';
    _quadMesh.render(renderer);

    if (this.blurEnabled) {
      _quadMesh.material = this._blurMaterial;
      _quadMesh.name = 'EngineGodrays / DepthAwareBlur';

      this._blurInput.value = this._renderTarget.texture;
      this._blurDirection.value.set(1 / this._resolution.x, 0);
      renderer.setRenderTarget(this._blurRenderTarget);
      _quadMesh.render(renderer);

      this._blurInput.value = this._blurRenderTarget.texture;
      this._blurDirection.value.set(0, 1 / this._resolution.y);
      renderer.setRenderTarget(this._renderTarget);
      _quadMesh.render(renderer);
    }

    RendererUtils.restoreRendererState(renderer, _rendererState);
    return undefined;
  }

  private sampleSunShadowVisibility(
    sampleWorldPos: Node<'vec3'>,
    isReversed: boolean,
  ): Node<'float'> {
    if (this._sunShadowNode !== null) {
      if (typeof this._sunShadowNode === 'function') {
        return clamp(this._sunShadowNode(sampleWorldPos), float(0.0), float(1.0));
      }
      return clamp(this._sunShadowNode as unknown as Node<'float'>, float(0.0), float(1.0));
    }

    const shadowTexNode = this._sunShadowTexNode;
    const shadowTex = this._sunShadowMap;
    if (!shadowTexNode || !shadowTex) {
      return float(1.0);
    }

    const shadowPos = this._sunShadowMatrix.mul(vec4(sampleWorldPos, 1.0)).toConst();
    const invW = float(1.0).div(max(abs(shadowPos.w), float(1e-5))).toConst();
    const sc = shadowPos.xyz.mul(invW).toConst();
    const shadowCoord = vec3(sc.x, sc.y.oneMinus(), sc.z).toConst();

    const inFrustum = shadowCoord.x
      .greaterThanEqual(0.0)
      .and(shadowCoord.x.lessThanEqual(1.0))
      .and(shadowCoord.y.greaterThanEqual(0.0))
      .and(shadowCoord.y.lessThanEqual(1.0))
      .and(shadowCoord.z.greaterThanEqual(0.0))
      .and(shadowCoord.z.lessThanEqual(1.0));

    const vis = float(1.0).toVar();
    If(inFrustum, () => {
      const isDepthCompareTex =
        (shadowTex as { isDepthTexture?: boolean }).isDepthTexture === true &&
        (shadowTex as THREE.DepthTexture).compareFunction !== null;

      if (isDepthCompareTex) {
        vis.assign(shadowTexNode.sample(shadowCoord.xy).compare(shadowCoord.z).r);
      } else {
        const sampledDepth = shadowTexNode.sample(shadowCoord.xy).r;
        const lit = isReversed
          ? shadowCoord.z.greaterThanEqual(sampledDepth.sub(0.002))
          : shadowCoord.z.lessThanEqual(sampledDepth.add(0.002));
        vis.assign(select(lit, float(1.0), float(0.0)));
      }
    });

    return vis;
  }

  private buildRaymarchFragment(): Node {
    const uvNode = uv();

    return Fn((builder: NodeBuilder) => {
      const isReversed =
        (builder as unknown as { renderer?: { reversedDepthBuffer?: boolean } }).renderer
          ?.reversedDepthBuffer === true;

      const rawDepth = this.depthNode.sample(uvNode).r;
      const projDepth = projectionDepth(rawDepth, this._cameraNear, this._cameraFar).toConst();
      const sceneViewZ = depthToViewZ(
        rawDepth,
        this._cameraNear,
        this._cameraFar,
        this._camera,
      ).toConst();

      const midViewPos = getViewPosition(
        uvNode,
        float(0.5),
        this._cameraProjectionMatrixInverse,
      ).toConst();
      const viewRayDir = normalize(midViewPos).toConst();
      const cosRayZ = max(viewRayDir.z.negate(), float(0.1)).toConst();
      const distFromViewZ = clamp(sceneViewZ.negate().div(cosRayZ), float(0.0), this.maxDistance);

      const sceneViewPos = getViewPosition(
        uvNode,
        projDepth,
        this._cameraProjectionMatrixInverse,
      ).toConst();
      const distFromViewPos = min(length(sceneViewPos), this.maxDistance);
      const maxMarchDist = select(
        isBackgroundDepth(projDepth),
        this.maxDistance,
        min(distFromViewZ, distFromViewPos),
      ).toConst();

      const worldRayDir = normalize(
        this._cameraMatrixWorld.mul(vec4(viewRayDir, 0.0)).xyz,
      ).toConst();
      const sunViewDir = normalize(
        this._cameraMatrixWorldInverse.mul(vec4(this._sunDirection, 0.0)).xyz,
      ).toConst();

      const cosTheta = dot(viewRayDir, sunViewDir).toConst();
      const phase = evaluateHenyeyGreensteinPhaseTSL(cosTheta, this.mieG).toConst();

      const jitter = interleavedGradientNoise(screenCoordinate.xy).toConst();
      const accum = float(0.0).toVar();

      Loop(
        { start: int(0), end: int(GODRAYS_RAYMARCH_STEPS), type: 'int', condition: '<' },
        ({ i }) => {
          const stepFrac = float(i).add(jitter).div(float(GODRAYS_RAYMARCH_STEPS)).toConst();
          const marchDist = maxMarchDist.mul(stepFrac).toConst();
          const sampleWorldPos = this._cameraPosition.add(worldRayDir.mul(marchDist)).toConst();

          const heightAboveBase = max(sampleWorldPos.y.sub(this.baseHeight), float(0.0));
          const localDensity = this.fogDensity
            .mul(exp(heightAboveBase.mul(this.heightFalloff).negate()))
            .toConst();
          const transmittance = exp(localDensity.mul(marchDist).negate()).toConst();
          const shadowVis = this.sampleSunShadowVisibility(sampleWorldPos, isReversed).toConst();

          accum.addAssign(shadowVis.mul(localDensity).mul(transmittance));
        },
      );

      const stepSize = maxMarchDist.div(float(GODRAYS_RAYMARCH_STEPS)).toConst();
      const sunScatter = accum
        .mul(stepSize)
        .mul(phase)
        .mul(this.intensity)
        .mul(this.sunColor.rgb);

      const localScatter = buildMacklinScatterRgbNode(
        this._cameraPosition,
        worldRayDir,
        maxMarchDist,
        this.lightPosRadius,
        this.lightColorIntensity,
        this.uLocalLightCount,
        this.fogDensity,
        this.intensity,
      );

      return vec4(max(sunScatter.add(localScatter), vec3(0.0)), float(1.0));
    })();
  }

  private buildRadialFragment(): Node {
    const uvNode = uv();

    return Fn(() => {
      const midViewPos = getViewPosition(
        uvNode,
        float(0.5),
        this._cameraProjectionMatrixInverse,
      ).toConst();
      const viewRayDir = normalize(midViewPos).toConst();
      const worldRayDir = normalize(
        this._cameraMatrixWorld.mul(vec4(viewRayDir, 0.0)).xyz,
      ).toConst();

      const sunViewDir = normalize(
        this._cameraMatrixWorldInverse.mul(vec4(this._sunDirection, 0.0)).xyz,
      ).toConst();
      const sunForward = sunViewDir.z.negate().toConst();
      // Non-inverted smoothstep(0.0, 0.25, ...) fades cleanly when sun is behind camera
      const sunFacingFade = smoothstep(float(0.0), float(0.25), sunForward).toConst();

      const sunFarView = sunViewDir.mul(max(this._cameraFar.mul(0.5), float(50.0))).toConst();
      const sunClip = this._cameraProjectionMatrix.mul(vec4(sunFarView, 1.0)).toConst();
      const safeSunClip = vec4(
        sunClip.xy,
        sunClip.z,
        max(abs(sunClip.w), float(1e-3)),
      ).toConst();
      const sunUv = getScreenPositionFromClip(safeSunClip).toConst();

      const rawRayUv = sunUv.sub(uvNode).toConst();
      const rayUvLen = max(length(rawRayUv), float(1e-5)).toConst();
      const clampedRayUv = rawRayUv.mul(min(rayUvLen, float(0.85)).div(rayUvLen)).toConst();
      const stepUv = clampedRayUv.div(float(GODRAYS_RADIAL_STEPS)).toConst();

      const jitter = interleavedGradientNoise(screenCoordinate.xy).toConst();
      const skyThresh = min(this.maxDistance, this._cameraFar.mul(0.9)).toConst();
      const occLo = skyThresh.mul(0.55).toConst();
      const occHi = max(occLo.add(float(1e-3)), skyThresh).toConst();

      const accum = float(0.0).toVar();
      const decayWeight = float(1.0).toVar();

      Loop(
        { start: int(0), end: int(GODRAYS_RADIAL_STEPS), type: 'int', condition: '<' },
        ({ i }) => {
          const sampleUv = clamp(
            uvNode.add(stepUv.mul(float(i).add(jitter))),
            vec2(0.0, 0.0),
            vec2(1.0, 1.0),
          ).toConst();
          const rawD = this.depthNode.sample(sampleUv).r;
          const projD = projectionDepth(rawD, this._cameraNear, this._cameraFar).toConst();
          const viewZ = depthToViewZ(
            rawD,
            this._cameraNear,
            this._cameraFar,
            this._camera,
          ).toConst();
          const distOcclusion = smoothstep(occLo, occHi, viewZ.negate());
          const skyPass = select(isBackgroundDepth(projD), float(1.0), distOcclusion);

          accum.addAssign(skyPass.mul(decayWeight));
          decayWeight.mulAssign(float(0.91));
        },
      );

      const cosTheta = dot(viewRayDir, sunViewDir).toConst();
      const phase = evaluateHenyeyGreensteinPhaseTSL(cosTheta, this.mieG).toConst();
      const sunScatter = accum
        .div(float(GODRAYS_RADIAL_STEPS))
        .mul(sunFacingFade)
        .mul(phase)
        .mul(this.fogDensity.mul(36.0).clamp(float(0.0), float(2.5)))
        .mul(this.intensity)
        .mul(this.sunColor.rgb);

      const centerRawD = this.depthNode.sample(uvNode).r;
      const centerProjD = projectionDepth(centerRawD, this._cameraNear, this._cameraFar).toConst();
      const centerViewZ = depthToViewZ(
        centerRawD,
        this._cameraNear,
        this._cameraFar,
        this._camera,
      ).toConst();
      const cosZ = max(viewRayDir.z.negate(), float(0.1)).toConst();
      const centerDist = select(
        isBackgroundDepth(centerProjD),
        this.maxDistance,
        clamp(centerViewZ.negate().div(cosZ), float(0.0), this.maxDistance),
      ).toConst();

      const localScatter = buildMacklinScatterRgbNode(
        this._cameraPosition,
        worldRayDir,
        centerDist,
        this.lightPosRadius,
        this.lightColorIntensity,
        this.uLocalLightCount,
        this.fogDensity,
        this.intensity,
      );

      return vec4(max(sunScatter.add(localScatter), vec3(0.0)), float(1.0));
    })();
  }

  private buildDepthAwareBlurRgbaFragment(): Node {
    const uvNode = uv();
    const sampleViewZ = (sampleUv: Node<'vec2'>) =>
      depthToViewZ(
        this.depthNode.sample(sampleUv).r,
        this._cameraNear,
        this._cameraFar,
        this._camera,
      );

    return Fn(() => {
      const centerZ = sampleViewZ(uvNode).toVar();
      const sum = vec4(0.0, 0.0, 0.0, 0.0).toVar();
      const weightSum = float(0.0).toVar();

      Loop({ start: int(-2), end: int(3), type: 'int', condition: '<' }, ({ i }) => {
        const fi = float(i);
        const sampleUv = clamp(
          uvNode.add(this._blurDirection.mul(fi)),
          vec2(0.0, 0.0),
          vec2(1.0, 1.0),
        );
        const spatialW = exp(fi.mul(fi).mul(-0.5));
        const depthDiff = abs(sampleViewZ(sampleUv).sub(centerZ));
        const depthW = exp(
          depthDiff.div(max(this.blurRadius, float(0.05))).mul(this.blurSharpness).negate(),
        );
        const weight = spatialW.mul(depthW);

        sum.addAssign(this._blurInput.sample(sampleUv).mul(weight));
        weightSum.addAssign(weight);
      });

      return sum.div(max(weightSum, float(1e-4)));
    })();
  }

  private rebuildPassMaterials(): void {
    if (this._sharedContext) {
      this._material.contextNode = this._sharedContext as unknown as NodeMaterial['contextNode'];
      this._blurMaterial.contextNode = this._sharedContext as unknown as NodeMaterial['contextNode'];
    }
    this._material.fragmentNode =
      this._mode === 'raymarch' ? this.buildRaymarchFragment() : this.buildRadialFragment();
    this._material.needsUpdate = true;

    this._blurMaterial.fragmentNode = this.buildDepthAwareBlurRgbaFragment();
    this._blurMaterial.needsUpdate = true;
  }

  public override setup(builder: NodeBuilder): Node {
    const internalBuilder = builder as unknown as InternalNodeBuilder;
    this._sharedContext = context(internalBuilder.getSharedContext());
    this.rebuildPassMaterials();
    this._isSetupComplete = true;
    return this._textureNode;
  }

  public override dispose(): void {
    super.dispose();
    this._renderTarget.dispose();
    this._blurRenderTarget.dispose();
    this._material.dispose();
    this._blurMaterial.dispose();
    this._isSetupComplete = false;
  }
}

export function createEngineGodrays(
  depthNode: TextureNode,
  camera: THREE.Camera,
  sunLight: THREE.DirectionalLight | null = null,
  options?: EngineGodraysOptions,
): EngineGodraysNode {
  return new EngineGodraysNode(depthNode, camera, sunLight, options);
}
