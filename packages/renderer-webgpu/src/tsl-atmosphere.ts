import * as THREE from 'three';
import {
  PMREMGenerator,
  type Node,
  type UniformNode,
  type WebGPURenderer,
} from 'three/webgpu';
import {
  cameraPosition,
  dot,
  exp,
  float,
  fog,
  int,
  length,
  max,
  mix,
  normalize,
  positionWorld,
  pow,
  select,
  smoothstep,
  uniform,
} from 'three/tsl';
import { SkyMesh } from 'three/addons/objects/SkyMesh.js';
import type { QualityPreset } from './types.js';

export const SKY_ELEVATION_MIN_DEG = -5 as const;
export const SKY_ELEVATION_MAX_DEG = 85 as const;

export type AtmosphereFogMode = 'none' | 'linear' | 'exp2' | 'height';
export type AtmosphereFogModeIndex = 0 | 1 | 2 | 3;

export interface BranchlessAtmosphereFogParams {
  readonly mode?: AtmosphereFogMode | AtmosphereFogModeIndex;
  readonly color?: THREE.ColorRepresentation;
  readonly near?: number;
  readonly far?: number;
  readonly density?: number;
  readonly baseHeight?: number;
  readonly heightFalloff?: number;
  readonly inscatterColor?: THREE.ColorRepresentation;
  readonly inscatterPower?: number;
  readonly maxOpacity?: number;
  readonly sunDir?: THREE.Vector3 | readonly [number, number, number];
}

export interface BranchlessAtmosphereFogUniforms {
  readonly uMode: UniformNode<'int'>;
  readonly uColor: UniformNode<'color'>;
  readonly uInscatterColor: UniformNode<'color'>;
  readonly uSunDir: UniformNode<'vec3'>;
  readonly uDensity: UniformNode<'float'>;
  readonly uNear: UniformNode<'float'>;
  readonly uFar: UniformNode<'float'>;
  readonly uBaseHeight: UniformNode<'float'>;
  readonly uHeightFalloff: UniformNode<'float'>;
  readonly uInscatterPower: UniformNode<'float'>;
  readonly uMaxOpacity: UniformNode<'float'>;
}

export interface BranchlessAtmosphereFogHandle {
  readonly node: Node<'vec4'>;
  readonly uniforms: BranchlessAtmosphereFogUniforms;
  setFogParams(params: BranchlessAtmosphereFogParams): void;
  setLegacyFog(legacyFog: THREE.Fog | THREE.FogExp2 | null): void;
  getModeIndex(): AtmosphereFogModeIndex;
  getModeName(): AtmosphereFogMode;
  dispose(): void;
}

const FOG_MODE_TO_INDEX: Readonly<Record<AtmosphereFogMode, AtmosphereFogModeIndex>> = {
  none: 0,
  linear: 1,
  exp2: 2,
  height: 3,
};

const INDEX_TO_FOG_MODE: readonly AtmosphereFogMode[] = ['none', 'linear', 'exp2', 'height'];

function safeFinite(v: number | undefined, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function setColorUniform(target: THREE.Color, value: unknown): void {
  if (value === undefined || value === null) return;
  if (value instanceof THREE.Color) {
    target.copy(value);
    return;
  }
  if (
    typeof value === 'object' &&
    'r' in value &&
    'g' in value &&
    'b' in value &&
    typeof (value as { r: unknown }).r === 'number' &&
    typeof (value as { g: unknown }).g === 'number' &&
    typeof (value as { b: unknown }).b === 'number'
  ) {
    const rgb = value as { r: number; g: number; b: number };
    target.setRGB(rgb.r, rgb.g, rgb.b);
    return;
  }
  target.set(value as THREE.ColorRepresentation);
}

function normalizeSunVec3(
  dir: THREE.Vector3 | readonly [number, number, number],
  out: THREE.Vector3,
): void {
  if (Array.isArray(dir)) {
    out.set(safeFinite(dir[0], 0), safeFinite(dir[1], 1), safeFinite(dir[2], 0));
  } else {
    const v = dir as THREE.Vector3;
    out.set(safeFinite(v.x, 0), safeFinite(v.y, 1), safeFinite(v.z, 0));
  }
  if (out.lengthSq() < 1e-8) {
    out.set(0, 1, 0);
  } else {
    out.normalize();
  }
}

/**
 * Creates a single permanent, branchless, zero-sampler analytical fog node suitable for
 * `scene.fogNode` across WebGPU, WebGL 2, and Reversed-Z cameras.
 *
 * All transitions between `none` (`0`), `linear` (`1`), `exp2` (`2`), and closed-form
 * exponential `height` (`3`) fog occur via uniform mutations with 0 texture reads,
 * 0 depth-buffer reads, and 0 scene shader recompilations.
 */
export function createBranchlessAtmosphereFog(
  initialParams?: BranchlessAtmosphereFogParams,
): BranchlessAtmosphereFogHandle {
  const uMode = uniform(0, 'int') as UniformNode<'int'>;
  const uColor = uniform(new THREE.Color(0x93a8c4)) as UniformNode<'color'>;
  const uInscatterColor = uniform(new THREE.Color(0xffe2b8)) as UniformNode<'color'>;
  const uSunDir = uniform(new THREE.Vector3(0.4, 0.75, 0.52).normalize()) as UniformNode<'vec3'>;
  const uDensity = uniform(0.012);
  const uNear = uniform(10.0);
  const uFar = uniform(160.0);
  const uBaseHeight = uniform(0.0);
  const uHeightFalloff = uniform(0.06);
  const uInscatterPower = uniform(8.0);
  const uMaxOpacity = uniform(0.92);

  const rayVec = positionWorld.sub(cameraPosition);
  const dist = length(rayVec);
  const viewDir = rayVec.div(dist.max(float(1e-5)));

  // Mode 1: linear range fog
  const linearRange = max(uFar.sub(uNear), float(1e-4));
  const linearFactor = dist.sub(uNear).div(linearRange).clamp(float(0.0), float(1.0));

  // Mode 2: squared exponential fog (matches THREE.FogExp2)
  const exp2Term = uDensity.max(float(0.0)).mul(dist);
  const exp2Factor = float(1.0).sub(exp(exp2Term.mul(exp2Term).negate()));

  // Mode 3: closed-form exponential height fog integral along world ray with singularity guard
  // Optical depth = rho0 * D * exp(max(h0, h1)) * ((1 - exp(-|bDy|)) / |bDy|)
  // Factoring out exp(max(h0, h1)) avoids 0 * Inf = NaN on steep downward rays.
  const falloff = max(uHeightFalloff, float(0.0));
  const bDy = falloff.mul(rayVec.y);
  const absBDy = bDy.abs();
  const safeBDy = absBDy.max(float(1e-4));
  const exactIntegral = float(1.0).sub(exp(absBDy.negate())).div(safeBDy);
  const taylorIntegral = float(1.0).sub(absBDy.mul(float(0.5)));
  const heightIntegral = select(absBDy.lessThan(float(1e-3)), taylorIntegral, exactIntegral);

  const h0 = falloff.mul(cameraPosition.y.sub(uBaseHeight)).negate();
  const h1 = falloff.mul(positionWorld.y.sub(uBaseHeight)).negate();
  const hMax = max(h0, h1).clamp(float(-80.0), float(10.0));
  const avgDensity = max(uDensity, float(0.0)).mul(exp(hMax)).mul(heightIntegral);
  const opticalDepth = avgDensity.mul(dist);
  const heightFactor = float(1.0).sub(exp(opticalDepth.negate()));

  const maxAlpha = uMaxOpacity.clamp(float(0.0), float(1.0));
  const fogFactorNode = select(
    uMode.equal(int(1)),
    linearFactor,
    select(
      uMode.equal(int(2)),
      exp2Factor,
      select(uMode.equal(int(3)), heightFactor, float(0.0)),
    ),
  ).clamp(float(0.0), maxAlpha);

  // Directional sun power phase in-scattering (active when uInscatterPower > 0 & height/exp2 fog)
  const sunDirNorm = normalize(uSunDir);
  const sunCos = dot(viewDir, sunDirNorm).clamp(float(0.0), float(1.0));
  const inscatterEnabled = select(
    uInscatterPower.greaterThan(float(0.0)).and(uMode.greaterThanEqual(int(2))),
    float(1.0),
    float(0.0),
  );
  const phaseWeight = pow(sunCos.max(float(1e-4)), max(uInscatterPower, float(1.0)))
    .mul(smoothstep(float(0.0), float(0.02), sunCos))
    .mul(inscatterEnabled)
    .clamp(float(0.0), float(1.0));
  const fogColorNode = mix(uColor, uInscatterColor, phaseWeight);

  const node = fog(fogColorNode, fogFactorNode);

  const uniforms: BranchlessAtmosphereFogUniforms = {
    uMode,
    uColor,
    uInscatterColor,
    uSunDir,
    uDensity,
    uNear,
    uFar,
    uBaseHeight,
    uHeightFalloff,
    uInscatterPower,
    uMaxOpacity,
  };

  const setFogParams = (params: BranchlessAtmosphereFogParams): void => {
    if (params.mode !== undefined) {
      if (typeof params.mode === 'number') {
        const clamped = Math.max(0, Math.min(3, Math.round(params.mode))) as AtmosphereFogModeIndex;
        uMode.value = clamped;
      } else {
        uMode.value = FOG_MODE_TO_INDEX[params.mode] ?? 0;
      }
    }
    setColorUniform(uColor.value, params.color);
    setColorUniform(uInscatterColor.value, params.inscatterColor);
    if (params.sunDir !== undefined) {
      normalizeSunVec3(params.sunDir, uSunDir.value);
    }
    if (params.density !== undefined) {
      uDensity.value = Math.max(0, safeFinite(params.density, uDensity.value));
    }
    if (params.near !== undefined) {
      uNear.value = Math.max(0, safeFinite(params.near, uNear.value));
    }
    if (params.far !== undefined) {
      const nextFar = safeFinite(params.far, uFar.value);
      uFar.value = Math.max(uNear.value + 1e-4, nextFar);
    }
    if (params.baseHeight !== undefined) {
      uBaseHeight.value = safeFinite(params.baseHeight, uBaseHeight.value);
    }
    if (params.heightFalloff !== undefined) {
      uHeightFalloff.value = Math.max(0, safeFinite(params.heightFalloff, uHeightFalloff.value));
    }
    if (params.inscatterPower !== undefined) {
      uInscatterPower.value = Math.max(0, safeFinite(params.inscatterPower, uInscatterPower.value));
    }
    if (params.maxOpacity !== undefined) {
      uMaxOpacity.value = Math.max(0, Math.min(1, safeFinite(params.maxOpacity, uMaxOpacity.value)));
    }
  };

  const setLegacyFog = (legacyFog: THREE.Fog | THREE.FogExp2 | null): void => {
    if (legacyFog === null || legacyFog === undefined) {
      uMode.value = 0;
      return;
    }
    const asExp2 = legacyFog as Partial<THREE.FogExp2> & { isFogExp2?: boolean };
    if (legacyFog instanceof THREE.FogExp2 || asExp2.isFogExp2 === true) {
      uMode.value = 2;
      setColorUniform(uColor.value, asExp2.color);
      setColorUniform(uInscatterColor.value, asExp2.color);
      uDensity.value = Math.max(0, safeFinite(asExp2.density, 0.01));
      uInscatterPower.value = 0;
      uMaxOpacity.value = 1;
      return;
    }
    const asLinear = legacyFog as Partial<THREE.Fog> & { isFog?: boolean };
    if (legacyFog instanceof THREE.Fog || asLinear.isFog === true) {
      uMode.value = 1;
      setColorUniform(uColor.value, asLinear.color);
      setColorUniform(uInscatterColor.value, asLinear.color);
      const near = Math.max(0, safeFinite(asLinear.near, 1));
      const far = Math.max(near + 1e-4, safeFinite(asLinear.far, 1000));
      uNear.value = near;
      uFar.value = far;
      uInscatterPower.value = 0;
      uMaxOpacity.value = 1;
    }
  };

  if (initialParams) {
    setFogParams(initialParams);
  }

  return {
    node,
    uniforms,
    setFogParams,
    setLegacyFog,
    getModeIndex: () => uMode.value as AtmosphereFogModeIndex,
    getModeName: () => INDEX_TO_FOG_MODE[uMode.value] ?? 'none',
    dispose: () => {
      node.dispose();
    },
  };
}

/** Clamps solar elevation to `[-5°, 85°]` so `CSMShadowNode` (`_up = (0,1,0)`) never hits zenith NaN. */
export function clampSunElevationDeg(deg: number): number {
  const finite = Number.isFinite(deg) ? deg : 35;
  return Math.min(SKY_ELEVATION_MAX_DEG, Math.max(SKY_ELEVATION_MIN_DEG, finite));
}

/** Computes a normalized unit vector pointing toward the sun from elevation & azimuth degrees. */
export function computeSunDirection(
  sunElevationDeg: number,
  sunAzimuthDeg: number,
  out = new THREE.Vector3(),
): THREE.Vector3 {
  const clampedElev = clampSunElevationDeg(sunElevationDeg);
  const azim = Number.isFinite(sunAzimuthDeg) ? sunAzimuthDeg : 45;
  const elevRad = THREE.MathUtils.degToRad(clampedElev);
  const azimRad = THREE.MathUtils.degToRad(azim);
  const phi = Math.PI * 0.5 - elevRad;
  return out.setFromSphericalCoords(1, phi, azimRad).normalize();
}

export interface SkyAtmosphereConfig {
  readonly enabled: boolean;
  readonly sunElevationDeg: number;
  readonly sunAzimuthDeg: number;
  readonly rayleigh?: number;
  readonly mieCoefficient?: number;
  readonly mieDirectionalG?: number;
  readonly cloudCoverage?: number;
  readonly cloudDensity?: number;
  readonly cloudElevation?: number;
  readonly bakePmrem?: boolean;
}

type PmremRenderTarget = ReturnType<PMREMGenerator['fromScene']>;

/**
 * Lazy analytical SkyDome + in-place PMREM IBL controller (`three@0.188.0` `SkyMesh`).
 *
 * - Pays **0 VRAM and 0 compile cost** when `sky.enabled === false` (indoor / 2D scenes).
 * - Never touches deprecated `SkyMesh.turbidity` (`warnOnce` free).
 * - Forces `cloudCoverage = 0` on `'mobile-balanced'`.
 * - Reuses a single `iblRenderTarget` in-place via `PMREMGenerator.fromScene(..., { renderTarget })`,
 *   keeping `scene.environment` texture identity constant for 0 scene shader recompilations.
 */
export class SkyAtmosphereController {
  private readonly renderer: WebGPURenderer | null;
  private readonly scene: THREE.Scene;
  private readonly quality: QualityPreset;
  private readonly sunDir = new THREE.Vector3(0.4, 0.75, 0.52).normalize();

  private envScene: THREE.Scene | null = null;
  private skyMesh: SkyMesh | null = null;
  private sceneSkyMesh: THREE.Mesh | null = null;
  private pmremGenerator: PMREMGenerator | null = null;
  private iblRenderTarget: PmremRenderTarget | null = null;
  private enabled = false;
  private disposed = false;

  constructor(
    renderer: WebGPURenderer | null,
    scene: THREE.Scene,
    quality: QualityPreset = 'competitive-120hz',
  ) {
    this.renderer = renderer;
    this.scene = scene;
    this.quality = quality;
  }

  public get isEnabled(): boolean {
    return this.enabled;
  }

  public get isAllocated(): boolean {
    return this.skyMesh !== null;
  }

  public get sky(): SkyMesh | null {
    return this.skyMesh;
  }

  public get sceneSky(): THREE.Mesh | null {
    return this.sceneSkyMesh;
  }

  public get environmentScene(): THREE.Scene | null {
    return this.envScene;
  }

  public get environmentRenderTarget(): PmremRenderTarget | null {
    return this.iblRenderTarget;
  }

  public get sunDirection(): THREE.Vector3 {
    return this.sunDir.clone();
  }

  private ensureSkyInitialized(): void {
    if (this.skyMesh !== null) return;

    this.envScene = new THREE.Scene();
    const sky = new SkyMesh();
    sky.name = 'GerryEnvSkyDome';
    sky.scale.setScalar(450000);
    sky.frustumCulled = false;
    sky.material.fog = false;
    sky.material.depthWrite = false;
    this.envScene.add(sky);
    this.skyMesh = sky;

    // Share geometry + material (and single 512x512 _noiseTexture RTT) into main scene
    const sceneSky = new THREE.Mesh(sky.geometry, sky.material);
    sceneSky.name = 'GerrySkyDome';
    sceneSky.scale.setScalar(450000);
    sceneSky.frustumCulled = false;
    sceneSky.renderOrder = -1000;
    this.sceneSkyMesh = sceneSky;
  }

  private attachSceneSky(visible: boolean): void {
    if (!this.sceneSkyMesh) return;
    this.sceneSkyMesh.visible = visible;
    if (visible) {
      if (this.sceneSkyMesh.parent !== this.scene) {
        this.scene.add(this.sceneSkyMesh);
      }
    } else if (this.sceneSkyMesh.parent === this.scene) {
      this.sceneSkyMesh.removeFromParent();
    }
  }

  /**
   * Updates sky uniforms, clamps solar elevation to `[-5, 85]`, optionally bakes PMREM
   * in-place, and returns a normalized `sunDir` (`THREE.Vector3`).
   */
  public update(cfg: SkyAtmosphereConfig): THREE.Vector3 {
    if (this.disposed) {
      return this.sunDir.clone();
    }

    computeSunDirection(cfg.sunElevationDeg, cfg.sunAzimuthDeg, this.sunDir);
    this.enabled = cfg.enabled === true;

    if (!this.enabled) {
      this.attachSceneSky(false);
      return this.sunDir.clone();
    }

    this.ensureSkyInitialized();
    this.attachSceneSky(true);

    const sky = this.skyMesh!;
    sky.material.fog = false;
    sky.material.depthWrite = false;
    sky.sunPosition.value.copy(this.sunDir);

    if (cfg.rayleigh !== undefined) {
      sky.rayleigh.value = Math.max(0, safeFinite(cfg.rayleigh, sky.rayleigh.value));
    }
    if (cfg.mieCoefficient !== undefined) {
      sky.mieCoefficient.value = Math.max(
        0,
        safeFinite(cfg.mieCoefficient, sky.mieCoefficient.value),
      );
    }
    if (cfg.mieDirectionalG !== undefined) {
      sky.mieDirectionalG.value = Math.max(
        -0.99,
        Math.min(0.99, safeFinite(cfg.mieDirectionalG, sky.mieDirectionalG.value)),
      );
    }
    if (cfg.cloudDensity !== undefined) {
      sky.cloudDensity.value = Math.max(
        0,
        Math.min(1, safeFinite(cfg.cloudDensity, sky.cloudDensity.value)),
      );
    }
    if (cfg.cloudElevation !== undefined) {
      sky.cloudElevation.value = Math.max(
        0,
        Math.min(1, safeFinite(cfg.cloudElevation, sky.cloudElevation.value)),
      );
    }

    sky.cloudCoverage.value =
      this.quality === 'mobile-balanced'
        ? 0
        : Math.max(0, Math.min(1, safeFinite(cfg.cloudCoverage, sky.cloudCoverage.value)));

    if (cfg.bakePmrem !== false) {
      this.bakePmrem();
    }

    return this.sunDir.clone();
  }

  /**
   * Bakes the procedural sky into the reusable `iblRenderTarget` with `showSunDisc = false`
   * during capture so PBR specular highlights do not burn in the solar disc.
   */
  public bakePmrem(): PmremRenderTarget | null {
    if (this.disposed || !this.skyMesh || !this.envScene || !this.renderer) {
      return null;
    }

    const sky = this.skyMesh;
    sky.showSunDisc.value = false;
    try {
      this.pmremGenerator ??= new PMREMGenerator(this.renderer);
      const target = this.pmremGenerator.fromScene(
        this.envScene,
        0,
        0.1,
        100,
        this.iblRenderTarget ? { renderTarget: this.iblRenderTarget } : undefined,
      );
      this.iblRenderTarget = target;
      this.scene.environment = target.texture;
      return target;
    } catch (err) {
      const maybeProc = (globalThis as { process?: { versions?: { node?: string } } }).process;
      const isNodeTest = Boolean(maybeProc?.versions?.node);
      if (!isNodeTest) {
        console.warn('[SkyAtmosphereController] PMREM bake failed; preserving prior environment:', err);
      }
      return this.iblRenderTarget;
    } finally {
      sky.showSunDisc.value = true;
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.enabled = false;

    if (this.sceneSkyMesh) {
      this.sceneSkyMesh.removeFromParent();
      this.sceneSkyMesh = null;
    }
    if (this.skyMesh) {
      this.skyMesh.removeFromParent();
      this.skyMesh.dispose();
      this.skyMesh = null;
    }
    if (this.iblRenderTarget) {
      if (this.scene.environment === this.iblRenderTarget.texture) {
        this.scene.environment = null;
      }
      this.iblRenderTarget.dispose();
      this.iblRenderTarget = null;
    }
    if (this.pmremGenerator) {
      this.pmremGenerator.dispose();
      this.pmremGenerator = null;
    }
    this.envScene = null;
  }
}
