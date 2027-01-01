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
  PI2,
  abs,
  clamp,
  context,
  depthToViewZ,
  dot,
  float,
  floor,
  fract,
  getNormalFromDepth,
  getScreenPositionFromClip,
  getViewPosition,
  int,
  interleavedGradientNoise,
  isBackgroundDepth,
  luminance,
  max,
  min,
  mix,
  passTexture,
  projectionDepth,
  reference,
  screenCoordinate,
  screenUV,
  texture,
  textureSize,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
  vogelDiskSample,
} from 'three/tsl';
import { depthAwareBlur } from 'three/addons/tsl/display/depthAwareBlur.js';

export const WEBGL_SSAO_SAMPLES = 8 as const;
export const WEBGL_SSAO_MAX_SCREEN_RADIUS = 0.12 as const;

const _quadMesh = /*@__PURE__*/ new QuadMesh(null as unknown as NodeMaterial);
const _size = /*@__PURE__*/ new THREE.Vector2();
let _rendererState: RendererUtils.RendererState = {} as RendererUtils.RendererState;

interface InternalNodeBuilder {
  getSharedContext(): Record<string, unknown>;
}

/**
 * 4-tap depth-aware joint bilateral upsample for half-resolution AO/SSAO signals.
 * Prevents low-res dark/bright halos across foreground/background depth silhouettes.
 */
export function upsampleAoDepthAware(
  aoTexNode: TextureNode,
  depthTexNode: TextureNode,
  camera: THREE.Camera,
): Node<'float'> {
  const camNear = reference('near', 'float', camera) as unknown as Node<'float'>;
  const camFar = reference('far', 'float', camera) as unknown as Node<'float'>;

  return Fn(() => {
    const aoSize = vec2(textureSize(aoTexNode, 0)).toConst();
    const invAoSize = vec2(1.0).div(max(aoSize, vec2(1.0))).toConst();
    const fCoord = screenUV.mul(aoSize).sub(0.5).toConst();
    const baseTexel = floor(fCoord).toConst();
    const f = fract(fCoord).toConst();

    const centerZ = depthToViewZ(
      depthTexNode.sample(screenUV).r,
      camNear,
      camFar,
      camera,
    ).toConst();

    const tap = (ox: number, oy: number, spatialW: Node<'float'>) => {
      const sampleUv = clamp(
        baseTexel.add(vec2(ox + 0.5, oy + 0.5)).mul(invAoSize),
        vec2(0.0, 0.0),
        vec2(1.0, 1.0),
      );
      const aoVal = aoTexNode.sample(sampleUv).r;
      const sampleZ = depthToViewZ(
        depthTexNode.sample(sampleUv).r,
        camNear,
        camFar,
        camera,
      );
      const dz = abs(sampleZ.sub(centerZ));
      const depthW = float(1.0).div(float(1.0).add(dz.mul(dz).mul(16.0)));
      const w = spatialW.mul(depthW);
      return { weightedAo: aoVal.mul(w), weight: w };
    };

    const oneMinusFx = float(1.0).sub(f.x);
    const oneMinusFy = float(1.0).sub(f.y);
    const t00 = tap(0, 0, oneMinusFx.mul(oneMinusFy));
    const t10 = tap(1, 0, f.x.mul(oneMinusFy));
    const t01 = tap(0, 1, oneMinusFx.mul(f.y));
    const t11 = tap(1, 1, f.x.mul(f.y));

    const aoSum = t00.weightedAo.add(t10.weightedAo).add(t01.weightedAo).add(t11.weightedAo);
    const wSum = t00.weight.add(t10.weight).add(t01.weight).add(t11.weight);
    return clamp(aoSum.div(max(wSum, float(1e-4))), float(0.0), float(1.0));
  })();
}

/**
 * Applies SSAO **Post-`scenePass` in linear HDR** (Path 2) with a conservative luminance guard:
 * `mix(1.0, ao, clamp(1.0 - hdrLuma * 0.5, 0.25, 1.0))`
 *
 * Keeps bright sunlit highlights & emissives natural while adding **`+0` geometry samplers**,
 * preserving ANGLE WebGL 2's strict `< 16` fragment sampler ceiling.
 */
export function applySsaoPostScenePassHdr(
  hdrColorNode: Node<'vec4'>,
  aoTextureNode: TextureNode,
  depthTextureNode?: TextureNode | null,
  camera?: THREE.Camera | null,
): Node<'vec4'> {
  const aoNode =
    depthTextureNode && camera
      ? upsampleAoDepthAware(aoTextureNode, depthTextureNode, camera)
      : aoTextureNode.sample(screenUV).r;

  const hdrLuma = max(luminance(hdrColorNode.rgb), float(0.0));
  const lumaWeight = clamp(float(1.0).sub(hdrLuma.mul(0.5)), float(0.25), float(1.0));
  const guardedAo = mix(float(1.0), aoNode, lumaWeight);
  return vec4(hdrColorNode.rgb.mul(guardedAo), hdrColorNode.a) as unknown as Node<'vec4'>;
}

/**
 * Depth-Only Vogel+IGN Alchemy SSAO (`F4`) for WebGL 2 & depth-only fallback tiers.
 */
export class WebGlSsaoNode extends Node<'float'> {
  public static get type(): string {
    return 'WebGlSsaoNode';
  }

  public depthNode: TextureNode;
  public readonly radius: UniformNode<'float'>;
  public readonly intensity: UniformNode<'float'>;
  public readonly bias: UniformNode<'float'>;
  public readonly maxScreenRadius: UniformNode<'float'>;
  public readonly blurSharpness: UniformNode<'float'>;
  public resolutionScale = 0.5;
  public blurEnabled = true;

  private readonly _camera: THREE.Camera;
  private readonly _aoRenderTarget: THREE.RenderTarget;
  private readonly _blurRenderTarget: THREE.RenderTarget;
  private readonly _cameraProjectionMatrix: UniformNode<'mat4'>;
  private readonly _cameraProjectionMatrixInverse: UniformNode<'mat4'>;
  private readonly _cameraNear: Node<'float'>;
  private readonly _cameraFar: Node<'float'>;
  private readonly _blurInput: TextureNode;
  private readonly _blurDirection: UniformNode<'vec2'>;
  private readonly _aoMaterial: NodeMaterial;
  private readonly _blurMaterial: NodeMaterial;
  private readonly _textureNode: TextureNode;
  private readonly _resolution = new THREE.Vector2(1, 1);
  private _isSetupComplete = false;

  constructor(depthNode: TextureNode, camera: THREE.Camera) {
    super('float');

    this.depthNode = depthNode;
    this._camera = camera;
    this.updateBeforeType = NodeUpdateType.FRAME;

    this.radius = uniform(0.5);
    this.intensity = uniform(1.0);
    this.bias = uniform(0.025);
    this.maxScreenRadius = uniform(WEBGL_SSAO_MAX_SCREEN_RADIUS);
    this.blurSharpness = uniform(2.0);

    this._aoRenderTarget = new THREE.RenderTarget(1, 1, {
      depthBuffer: false,
      format: THREE.RedFormat,
      type: THREE.UnsignedByteType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this._aoRenderTarget.texture.name = 'WebGL_SSAO / AO (R8)';
    this._aoRenderTarget.texture.generateMipmaps = false;

    this._blurRenderTarget = new THREE.RenderTarget(1, 1, {
      depthBuffer: false,
      format: THREE.RedFormat,
      type: THREE.UnsignedByteType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this._blurRenderTarget.texture.name = 'WebGL_SSAO / Blur (R8)';
    this._blurRenderTarget.texture.generateMipmaps = false;

    this._cameraProjectionMatrix = uniform(camera.projectionMatrix);
    this._cameraProjectionMatrixInverse = uniform(camera.projectionMatrixInverse);
    this._cameraNear = reference('near', 'float', camera) as unknown as Node<'float'>;
    this._cameraFar = reference('far', 'float', camera) as unknown as Node<'float'>;

    this._blurInput = texture(this._aoRenderTarget.texture);
    this._blurDirection = uniform(new THREE.Vector2(1, 0));

    this._aoMaterial = new NodeMaterial();
    this._aoMaterial.name = 'WebGL_SSAO.AO';
    this._aoMaterial.depthTest = false;
    this._aoMaterial.depthWrite = false;

    this._blurMaterial = new NodeMaterial();
    this._blurMaterial.name = 'WebGL_SSAO.Blur';
    this._blurMaterial.depthTest = false;
    this._blurMaterial.depthWrite = false;

    this._textureNode = passTexture(this as unknown as PassNode, this._aoRenderTarget.texture);
  }

  public get aoRenderTarget(): THREE.RenderTarget {
    return this._aoRenderTarget;
  }

  public get blurRenderTarget(): THREE.RenderTarget {
    return this._blurRenderTarget;
  }

  public get aoMaterial(): NodeMaterial {
    return this._aoMaterial;
  }

  public get blurMaterial(): NodeMaterial {
    return this._blurMaterial;
  }

  public getTextureNode(): TextureNode {
    return this._textureNode;
  }

  public setDepthNode(depthNode: TextureNode): void {
    this.depthNode = depthNode;
  }

  public getVramBytes(width: number, height: number): number {
    const hw = Math.max(1, Math.round(width * this.resolutionScale));
    const hh = Math.max(1, Math.round(height * this.resolutionScale));
    return hw * hh * 2; // 2x RedFormat UnsignedByte half-res RTs
  }

  public setSize(width: number, height: number): void {
    const hw = Math.max(1, Math.round(width * this.resolutionScale));
    const hh = Math.max(1, Math.round(height * this.resolutionScale));
    this._resolution.set(hw, hh);
    this._aoRenderTarget.setSize(hw, hh);
    this._blurRenderTarget.setSize(hw, hh);
  }

  public override updateBefore(frame: NodeFrame): boolean | undefined {
    const renderer = frame.renderer;
    if (!renderer || !this._isSetupComplete) return undefined;

    _rendererState = RendererUtils.resetRendererState(renderer, _rendererState);

    const size = renderer.getDrawingBufferSize(_size);
    this.setSize(size.width, size.height);

    renderer.setClearColor(0xffffff, 1);

    // 1. Half-res Depth-Only Vogel + IGN Alchemy SSAO
    _quadMesh.material = this._aoMaterial;
    _quadMesh.name = 'WebGL_SSAO / AO';
    renderer.setRenderTarget(this._aoRenderTarget);
    _quadMesh.render(renderer);

    // 2. Separable 5-tap depthAwareBlur (Horizontal -> Vertical)
    if (this.blurEnabled) {
      _quadMesh.material = this._blurMaterial;
      _quadMesh.name = 'WebGL_SSAO / Blur';

      this._blurInput.value = this._aoRenderTarget.texture;
      this._blurDirection.value.set(1 / this._resolution.x, 0);
      renderer.setRenderTarget(this._blurRenderTarget);
      _quadMesh.render(renderer);

      this._blurInput.value = this._blurRenderTarget.texture;
      this._blurDirection.value.set(0, 1 / this._resolution.y);
      renderer.setRenderTarget(this._aoRenderTarget);
      _quadMesh.render(renderer);
    }

    RendererUtils.restoreRendererState(renderer, _rendererState);
    return undefined;
  }

  public override setup(builder: NodeBuilder): Node {
    const uvNode = uv();
    const depthTex = (this.depthNode as unknown as { value?: THREE.Texture }).value ?? this.depthNode;

    const sampleDepth = (sampleUv: Node<'vec2'>) =>
      projectionDepth(this.depthNode.sample(sampleUv).r, this._cameraNear, this._cameraFar);

    const ssaoPass = Fn(() => {
      const depth = sampleDepth(uvNode).toVar();
      isBackgroundDepth(depth).discard();

      const viewPosition = getViewPosition(
        uvNode,
        depth,
        this._cameraProjectionMatrixInverse,
      ).toVar();
      const viewNormal = getNormalFromDepth(
        uvNode,
        depthTex as unknown as Node,
        this._cameraProjectionMatrixInverse,
      ).toVar();

      const phi = interleavedGradientNoise(screenCoordinate.xy).mul(PI2).toConst();
      const clipPosition = this._cameraProjectionMatrix.mul(vec4(viewPosition, 1.0)).toConst();

      // Clamp world radius so screen-space disk never exceeds maxScreenRadius (0.12) near camera
      const projCol0 = this._cameraProjectionMatrix.mul(vec4(1.0, 0.0, 0.0, 0.0));
      const projScaleX = max(abs(projCol0.x), float(1e-4));
      const maxWorldAtZ = this.maxScreenRadius
        .mul(max(viewPosition.z.abs(), float(0.05)))
        .mul(2.0)
        .div(projScaleX);
      const effectiveRadius = min(this.radius, maxWorldAtZ).toConst();
      const radiusSq = max(effectiveRadius.mul(effectiveRadius), float(1e-5)).toConst();
      const selfOccBias = this.bias.mul(max(viewPosition.z.abs(), float(0.25))).mul(0.08).toConst();

      const occlusion = float(0.0).toVar();

      Loop(
        { start: int(0), end: int(WEBGL_SSAO_SAMPLES), type: 'int', condition: '<' },
        ({ i }) => {
          const offset = vogelDiskSample(i, int(WEBGL_SSAO_SAMPLES), phi).mul(effectiveRadius);
          const clipOffset = this._cameraProjectionMatrix.mul(vec4(offset.x, offset.y, 0.0, 0.0));
          const sampleUv = getScreenPositionFromClip(clipPosition.add(clipOffset)).toConst();

          const inBounds = sampleUv.x
            .greaterThan(0.0)
            .and(sampleUv.x.lessThan(1.0))
            .and(sampleUv.y.greaterThan(0.0))
            .and(sampleUv.y.lessThan(1.0));

          If(inBounds, () => {
            const sampleViewPos = getViewPosition(
              sampleUv,
              sampleDepth(sampleUv),
              this._cameraProjectionMatrixInverse,
            );
            const v = sampleViewPos.sub(viewPosition).toConst();
            const vv = dot(v, v).toConst();
            const vn = dot(v, viewNormal).toConst();
            const falloff = max(float(0.0), float(1.0).sub(vv.div(radiusSq)));
            const obscurance = max(vn.sub(selfOccBias), float(0.0))
              .div(vv.add(float(0.01)))
              .mul(falloff);
            occlusion.addAssign(min(obscurance, float(2.0)));
          });
        },
      );

      return clamp(
        float(1.0).sub(occlusion.div(float(WEBGL_SSAO_SAMPLES)).mul(this.intensity)),
        float(0.0),
        float(1.0),
      );
    });

    const internalBuilder = builder as unknown as InternalNodeBuilder;
    const sharedContext = context(internalBuilder.getSharedContext());

    this._aoMaterial.contextNode = sharedContext as unknown as NodeMaterial['contextNode'];
    this._aoMaterial.fragmentNode = ssaoPass();
    this._aoMaterial.needsUpdate = true;

    this._blurMaterial.contextNode = sharedContext as unknown as NodeMaterial['contextNode'];
    this._blurMaterial.fragmentNode = depthAwareBlur(
      this._blurInput,
      this.depthNode,
      this._blurDirection,
      this._camera,
      this.blurSharpness,
      this.radius,
    );
    this._blurMaterial.needsUpdate = true;

    this._isSetupComplete = true;

    return this._textureNode;
  }

  public override dispose(): void {
    super.dispose();
    this._aoRenderTarget.dispose();
    this._blurRenderTarget.dispose();
    this._aoMaterial.dispose();
    this._blurMaterial.dispose();
    this._isSetupComplete = false;
  }
}

export function createWebGlSsao(depthNode: TextureNode, camera: THREE.Camera): WebGlSsaoNode {
  return new WebGlSsaoNode(depthNode, camera);
}
