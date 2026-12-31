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
  cameraViewMatrix,
  clamp,
  context,
  depthToViewZ,
  float,
  getScreenPositionAndDepth,
  getViewPosition,
  int,
  interleavedGradientNoise,
  isBackgroundDepth,
  length,
  lightPosition,
  lightTargetPosition,
  max,
  min,
  mix,
  passTexture,
  projectionDepth,
  reference,
  screenCoordinate,
  smoothstep,
  uniform,
  uv,
  vec3,
} from 'three/tsl';

export const CONTACT_SHADOW_STEPS = 6 as const;
export const CONTACT_SHADOW_DEFAULT_MAX_DISTANCE = 0.32 as const;
export const CONTACT_SHADOW_DEFAULT_THICKNESS = 0.035 as const;
export const CONTACT_SHADOW_FADE_START = 18.0 as const;
export const CONTACT_SHADOW_FADE_END = 35.0 as const;

const _quadMesh = /*@__PURE__*/ new QuadMesh(null as unknown as NodeMaterial);
const _size = /*@__PURE__*/ new THREE.Vector2();
let _rendererState: RendererUtils.RendererState = {} as RendererUtils.RendererState;

interface InternalNodeBuilder {
  getSharedContext(): Record<string, unknown>;
}

export interface ContactShadowsOptions {
  readonly maxDistance?: number;
  readonly thickness?: number;
  readonly shadowIntensity?: number;
  readonly fadeStart?: number;
  readonly fadeEnd?: number;
  readonly resolutionScale?: number;
}

/**
 * Screen-Space Contact Shadows (`SOTA-1`) modeled on r188 `SSSNode.js` math without
 * importing `SSSNode.js` directly (avoids upstream `SSSNode.js:289` `_frameId` uniform bug
 * and post-`scenePass` ambient/IBL darkening).
 */
export class ContactShadowsNode extends Node<'float'> {
  public static get type(): string {
    return 'ContactShadowsNode';
  }

  public depthNode: TextureNode;
  public readonly maxDistance: UniformNode<'float'>;
  public readonly thickness: UniformNode<'float'>;
  public readonly shadowIntensity: UniformNode<'float'>;
  public readonly fadeStart: UniformNode<'float'>;
  public readonly fadeEnd: UniformNode<'float'>;
  public resolutionScale: number;

  private readonly _camera: THREE.Camera;
  private readonly _mainLight: THREE.DirectionalLight;
  private readonly _cameraProjectionMatrix: UniformNode<'mat4'>;
  private readonly _cameraProjectionMatrixInverse: UniformNode<'mat4'>;
  private readonly _cameraNear: Node<'float'>;
  private readonly _cameraFar: Node<'float'>;
  private readonly _renderTarget: THREE.RenderTarget;
  private readonly _material: NodeMaterial;
  private readonly _textureNode: TextureNode;
  private _isSetupComplete = false;

  constructor(
    depthNode: TextureNode,
    camera: THREE.Camera,
    mainLight: THREE.DirectionalLight,
    options?: ContactShadowsOptions,
  ) {
    super('float');

    this.depthNode = depthNode;
    this._camera = camera;
    this._mainLight = mainLight;
    this.resolutionScale = options?.resolutionScale ?? 0.5;
    this.updateBeforeType = NodeUpdateType.FRAME;

    this.maxDistance = uniform(options?.maxDistance ?? CONTACT_SHADOW_DEFAULT_MAX_DISTANCE);
    this.thickness = uniform(options?.thickness ?? CONTACT_SHADOW_DEFAULT_THICKNESS);
    this.shadowIntensity = uniform(options?.shadowIntensity ?? 1.0);
    this.fadeStart = uniform(options?.fadeStart ?? CONTACT_SHADOW_FADE_START);
    this.fadeEnd = uniform(options?.fadeEnd ?? CONTACT_SHADOW_FADE_END);

    this._cameraProjectionMatrix = uniform(camera.projectionMatrix);
    this._cameraProjectionMatrixInverse = uniform(camera.projectionMatrixInverse);
    this._cameraNear = reference('near', 'float', camera) as unknown as Node<'float'>;
    this._cameraFar = reference('far', 'float', camera) as unknown as Node<'float'>;

    this._renderTarget = new THREE.RenderTarget(1, 1, {
      depthBuffer: false,
      format: THREE.RedFormat,
      type: THREE.UnsignedByteType,
      minFilter: THREE.LinearFilter,
      magFilter: THREE.LinearFilter,
    });
    this._renderTarget.texture.name = 'ContactShadows / R8';
    this._renderTarget.texture.generateMipmaps = false;

    this._material = new NodeMaterial();
    this._material.name = 'EngineContactShadows';
    this._material.depthTest = false;
    this._material.depthWrite = false;

    this._textureNode = passTexture(this as unknown as PassNode, this._renderTarget.texture);
  }

  public get renderTarget(): THREE.RenderTarget {
    return this._renderTarget;
  }

  public get material(): NodeMaterial {
    return this._material;
  }

  public get mainLight(): THREE.DirectionalLight {
    return this._mainLight;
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
    return hw * hh * 1; // Half-res RedFormat UnsignedByteType
  }

  public setSize(width: number, height: number): void {
    const hw = Math.max(1, Math.round(width * this.resolutionScale));
    const hh = Math.max(1, Math.round(height * this.resolutionScale));
    this._renderTarget.setSize(hw, hh);
  }

  public override updateBefore(frame: NodeFrame): boolean | undefined {
    const renderer = frame.renderer;
    if (!renderer || !this._isSetupComplete) return undefined;

    _rendererState = RendererUtils.resetRendererState(renderer, _rendererState);

    const size = renderer.getDrawingBufferSize(_size);
    this.setSize(size.width, size.height);

    renderer.setClearColor(0xffffff, 1);
    renderer.setRenderTarget(this._renderTarget);
    _quadMesh.material = this._material;
    _quadMesh.name = 'EngineContactShadows';
    _quadMesh.render(renderer);

    RendererUtils.restoreRendererState(renderer, _rendererState);
    return undefined;
  }

  public override setup(builder: NodeBuilder): Node {
    const uvNode = uv();

    const contactShadowPass = Fn(() => {
      const depth = projectionDepth(
        this.depthNode.sample(uvNode).r,
        this._cameraNear,
        this._cameraFar,
      ).toVar();
      isBackgroundDepth(depth).discard();

      const rayStartView = getViewPosition(
        uvNode,
        depth,
        this._cameraProjectionMatrixInverse,
      ).toConst();

      // Normalized direction toward the directional sun light in view space
      const rawWorldDir = lightPosition(this._mainLight).sub(lightTargetPosition(this._mainLight));
      const rawViewDir = cameraViewMatrix.transformDirection(rawWorldDir).toConst();
      const rayDirection = rawViewDir.div(max(length(rawViewDir), float(1e-5))).toConst();
      const rayEndView = rayStartView.add(rayDirection.mul(this.maxDistance)).toConst();

      const origin = vec3(uvNode.x, uvNode.y, depth).toConst();
      const end = getScreenPositionAndDepth(rayEndView, this._cameraProjectionMatrix).toConst();

      const jitter = interleavedGradientNoise(screenCoordinate.xy).toConst();
      const occ = float(0.0).toVar();

      Loop(
        { start: int(0), end: int(CONTACT_SHADOW_STEPS), type: 'int', condition: '<' },
        ({ i }) => {
          const s = float(i).add(jitter).div(float(CONTACT_SHADOW_STEPS)).toConst();
          const sampleUv = mix(origin.xy, end.xy, s).toConst();

          const inBounds = sampleUv.x
            .greaterThan(0.0)
            .and(sampleUv.x.lessThan(1.0))
            .and(sampleUv.y.greaterThan(0.0))
            .and(sampleUv.y.lessThan(1.0));

          If(inBounds, () => {
            const rawDepth = this.depthNode.sample(sampleUv).r;
            const sceneViewZ = depthToViewZ(
              rawDepth,
              this._cameraNear,
              this._cameraFar,
              this._camera,
            ).toConst();
            const rayProjZ = mix(origin.z, end.z, s);
            const rayViewZ = depthToViewZ(
              rayProjZ,
              this._cameraNear,
              this._cameraFar,
              this._camera,
            ).toConst();

            // Scene is closer to camera (less negative viewZ) than ray by [bias, thickness]
            const minBias = max(float(0.0025), rayViewZ.abs().mul(0.0012));
            const dz = sceneViewZ.sub(rayViewZ);
            const hit = dz.greaterThan(minBias).and(dz.lessThan(this.thickness));

            If(hit, () => {
              occ.assign(max(occ, float(1.0).sub(s.mul(0.35))));
            });
          });
        },
      );

      // Distance fade from 18m..35m (non-inverted edge0 < edge1 per WGSL §16.5.24 & GLSL ES 3.00 §8.3)
      const fadeLo = min(this.fadeStart, this.fadeEnd).toConst();
      const fadeHi = max(fadeLo.add(float(1e-4)), this.fadeEnd).toConst();
      const distFade = float(1.0).sub(smoothstep(fadeLo, fadeHi, rayStartView.z.negate()));
      return clamp(
        float(1.0).sub(occ.mul(distFade).mul(this.shadowIntensity)),
        float(0.0),
        float(1.0),
      );
    });

    const internalBuilder = builder as unknown as InternalNodeBuilder;
    const sharedContext = context(internalBuilder.getSharedContext());

    this._material.contextNode = sharedContext as unknown as NodeMaterial['contextNode'];
    this._material.fragmentNode = contactShadowPass();
    this._material.needsUpdate = true;

    this._isSetupComplete = true;

    return this._textureNode;
  }

  public override dispose(): void {
    super.dispose();
    this._renderTarget.dispose();
    this._material.dispose();
    this._isSetupComplete = false;
  }
}

export function createContactShadows(
  depthNode: TextureNode,
  camera: THREE.Camera,
  mainLight: THREE.DirectionalLight,
  options?: ContactShadowsOptions,
): ContactShadowsNode {
  return new ContactShadowsNode(depthNode, camera, mainLight, options);
}
