import * as THREE from 'three';
import type { Node, NodeBuilder, TextureNode, UniformNode } from 'three/webgpu';
import {
  Fn,
  clamp,
  float,
  materialColor,
  materialMetalness,
  materialNormal,
  materialRoughness,
  max,
  normalView,
  positionView,
  screenUV,
  select,
  uniform,
  vec3,
  vec4,
} from 'three/tsl';
import type { EnginePostPipeline } from './post-pipeline.js';
import { upsampleGtaoSsilvbDepthAware } from './tsl-gtao-ssilvb.js';
import type { QualityPreset, RenderBackendKind } from './types.js';

export type VisualDebugMode =
  | 'pbr'
  | 'wireframe'
  | 'collider-mismatch'
  | 'spatial-oracle'
  | 'nav-ai'
  | 'frustum-lod-cull'
  | 'gbuffer-isolation'
  | 'audio-spheres';

export type GbufferIsolationSubMode =
  | 'albedo'
  | 'normal-view'
  | 'depth-linear'
  | 'ao'
  | 'gi'
  | 'indirect-diffuse'
  | 'roughness-metalness'
  | 'cluster-lights';

export interface VisualProofColliderEntityInput {
  readonly entity?: number;
  readonly position: readonly [number, number, number];
  readonly quat?: readonly [number, number, number, number];
  readonly visualHalfExtents: readonly [number, number, number];
  readonly colliderHalfExtents: readonly [number, number, number];
  readonly scale: number;
  readonly hasMismatchCode?: boolean;
}

export interface VisualProofColliderStaticInput {
  readonly center: readonly [number, number, number];
  readonly halfExtents: readonly [number, number, number];
  readonly kind: 'uncovered' | 'ghost' | 'matched';
}

export interface VisualProofSpatialOracleFinding {
  readonly severity: 'error' | 'warn';
  readonly category: string;
  readonly position: readonly [number, number, number];
  readonly targetPosition?: readonly [number, number, number];
  readonly radius?: number;
}

export interface VisualProofAudioSphereInput {
  readonly voiceId?: number;
  readonly position: readonly [number, number, number];
  readonly refDistance: number;
  readonly maxDistance: number;
  readonly occluded?: boolean;
}

export interface VisualProofLodSampleInput {
  readonly position: readonly [number, number, number];
  readonly radius: number;
  readonly lodTier: 0 | 1 | 2;
  readonly culled?: boolean;
}

export interface VisualDebugOptions {
  readonly subMode?: GbufferIsolationSubMode;
  readonly depthMaxMeters?: number;
  readonly dynamicColliders?: readonly VisualProofColliderEntityInput[];
  readonly staticColliders?: readonly VisualProofColliderStaticInput[];
  readonly spatialFindings?: readonly VisualProofSpatialOracleFinding[];
  readonly audioSpheres?: readonly VisualProofAudioSphereInput[];
  readonly lodSamples?: readonly VisualProofLodSampleInput[];
  readonly navDebugLines?: readonly {
    readonly p0: readonly [number, number, number];
    readonly p1: readonly [number, number, number];
    readonly color?: readonly [number, number, number];
  }[];
}

export interface VisualProofCapabilityResult {
  readonly supported: boolean;
  readonly mode: VisualDebugMode;
  readonly subMode?: GbufferIsolationSubMode;
  readonly reason?: string;
  readonly drawCallsAdded: number;
}

export interface VisualProofSceneAdapter {
  readonly scene: THREE.Scene;
  readonly camera: THREE.Camera;
  readonly quality: QualityPreset;
  readonly backend: RenderBackendKind;
  readonly postPipeline: EnginePostPipeline | null;
  readonly getDynamicEntityColliderSnapshots?: () => readonly VisualProofColliderEntityInput[];
  readonly getStaticColliderMismatchSnapshots?: () => readonly VisualProofColliderStaticInput[];
  readonly getLodCullSnapshots?: () => readonly VisualProofLodSampleInput[];
  readonly setAuxNavAiOverlays?: (enabled: boolean) => void;
}

interface SavedMaterialState {
  readonly material: THREE.Material & {
    wireframe?: boolean;
    colorNode?: Node | null;
    emissiveNode?: Node | null;
    outputNode?: Node | null;
    needsUpdate?: boolean;
  };
  readonly wireframe: boolean;
  readonly colorNode: Node | null | undefined;
  readonly emissiveNode: Node | null | undefined;
  readonly outputNode: Node | null | undefined;
}

const BOX_CORNERS: readonly [number, number, number][] = [
  [-1, -1, -1],
  [1, -1, -1],
  [1, 1, -1],
  [-1, 1, -1],
  [-1, -1, 1],
  [1, -1, 1],
  [1, 1, 1],
  [-1, 1, 1],
];

const BOX_EDGES: readonly [number, number][] = [
  [0, 1],
  [1, 2],
  [2, 3],
  [3, 0],
  [4, 5],
  [5, 6],
  [6, 7],
  [7, 4],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
];

const GBUFFER_SUBMODE_INDEX: Record<GbufferIsolationSubMode, number> = {
  albedo: 1,
  'normal-view': 2,
  'depth-linear': 3,
  ao: 4,
  'roughness-metalness': 5,
  'cluster-lights': 6,
  gi: 7,
  'indirect-diffuse': 7,
};

function appendBoxLines(
  positions: number[],
  colors: number[],
  cx: number,
  cy: number,
  cz: number,
  hx: number,
  hy: number,
  hz: number,
  quat: readonly [number, number, number, number] | undefined,
  r: number,
  g: number,
  b: number,
): void {
  const q = quat
    ? new THREE.Quaternion(quat[0], quat[1], quat[2], quat[3])
    : new THREE.Quaternion();
  if (q.lengthSq() < 1e-8) q.identity();
  else q.normalize();

  const pts: [number, number, number][] = new Array(8);
  const v = new THREE.Vector3();
  for (let i = 0; i < 8; i++) {
    const c = BOX_CORNERS[i]!;
    v.set(c[0] * hx, c[1] * hy, c[2] * hz).applyQuaternion(q);
    pts[i] = [cx + v.x, cy + v.y, cz + v.z];
  }
  for (let e = 0; e < 12; e++) {
    const [a, bIdx] = BOX_EDGES[e]!;
    const pa = pts[a]!;
    const pb = pts[bIdx]!;
    positions.push(pa[0], pa[1], pa[2], pb[0], pb[1], pb[2]);
    colors.push(r, g, b, r, g, b);
  }
}

function appendWireSphere(
  positions: number[],
  colors: number[],
  cx: number,
  cy: number,
  cz: number,
  radius: number,
  r: number,
  g: number,
  b: number,
  segments = 16,
): void {
  const rad = Math.max(0.05, radius);
  for (let plane = 0; plane < 3; plane++) {
    for (let i = 0; i < segments; i++) {
      const a0 = (i / segments) * Math.PI * 2;
      const a1 = ((i + 1) / segments) * Math.PI * 2;
      const c0 = Math.cos(a0) * rad;
      const s0 = Math.sin(a0) * rad;
      const c1 = Math.cos(a1) * rad;
      const s1 = Math.sin(a1) * rad;
      if (plane === 0) {
        positions.push(cx + c0, cy, cz + s0, cx + c1, cy, cz + s1);
      } else if (plane === 1) {
        positions.push(cx + c0, cy + s0, cz, cx + c1, cy + s1, cz);
      } else {
        positions.push(cx, cy + c0, cz + s0, cx, cy + c1, cz + s1);
      }
      colors.push(r, g, b, r, g, b);
    }
  }
}

function appendCameraFrustumWireframe(
  positions: number[],
  colors: number[],
  camera: THREE.Camera,
  r: number,
  g: number,
  b: number,
): void {
  camera.updateMatrixWorld(true);
  if ('updateProjectionMatrix' in camera && typeof camera.updateProjectionMatrix === 'function') {
    camera.updateProjectionMatrix();
  }
  const invProjView = new THREE.Matrix4()
    .multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    .invert();
  const isWebGPU = camera.coordinateSystem === THREE.WebGPUCoordinateSystem;
  const reversed = (camera as unknown as { reversedDepth?: boolean }).reversedDepth === true;
  const zNearNdc = reversed ? 1 : isWebGPU ? 0 : -1;
  const zFarNdc = reversed ? (isWebGPU ? 0 : -1) : 1;

  const corners: [number, number, number][] = [];
  const v = new THREE.Vector3();
  for (const zNdc of [zNearNdc, zFarNdc]) {
    for (const [xNdc, yNdc] of [
      [-1, -1],
      [1, -1],
      [1, 1],
      [-1, 1],
    ] as const) {
      v.set(xNdc, yNdc, zNdc).applyMatrix4(invProjView);
      if (Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z)) {
        corners.push([v.x, v.y, v.z]);
      } else {
        corners.push([0, 0, 0]);
      }
    }
  }

  for (const [a, bIdx] of BOX_EDGES) {
    const pa = corners[a]!;
    const pb = corners[bIdx]!;
    positions.push(pa[0], pa[1], pa[2], pb[0], pb[1], pb[2]);
    colors.push(r, g, b, r, g, b);
  }
}

/**
 * Lazy Visual-Proof Debug Controller (`visual-proof-debug.ts`).
 *
 * Dynamically imported ONLY when `?visualProof=1` or `setVisualDebugMode()` is invoked.
 * - Preserves custom dynamic cohort `mat.positionNode` (SSBO/VAT) and `mat.castShadowPositionNode`
 *   by mutating NodeMaterial output/color branches in-place rather than using `scene.overrideMaterial`.
 * - Enforces `EnginePostPipeline` tier capability guards for `normal-view` / `ao` MRT passes.
 * - Renders `collider-mismatch`, `spatial-oracle`, `nav-ai`, `frustum-lod-cull`, and `audio-spheres`
 *   into a single `THREE.LineSegments` draw call.
 */
export class VisualProofDebugController {
  private readonly adapter: VisualProofSceneAdapter;
  private readonly lineGeometry: THREE.BufferGeometry;
  private readonly lineMaterial: THREE.LineBasicMaterial;
  private readonly lineSegments: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  private readonly savedMaterials = new Map<THREE.Material, SavedMaterialState>();
  private readonly uDebugViewMode = uniform(0, 'uint') as unknown as UniformNode<number>;
  private readonly uDepthMaxMeters = uniform(80.0, 'float') as unknown as UniformNode<number>;

  private activeMode: VisualDebugMode = 'pbr';
  private activeSubMode: GbufferIsolationSubMode | undefined;
  private lastOptions: VisualDebugOptions = {};
  private disposed = false;

  constructor(adapter: VisualProofSceneAdapter) {
    this.adapter = adapter;
    this.lineGeometry = new THREE.BufferGeometry();
    this.lineMaterial = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.92,
      depthTest: true,
    });
    this.lineSegments = new THREE.LineSegments(this.lineGeometry, this.lineMaterial);
    this.lineSegments.name = 'VisualProofDebugLineSegments';
    this.lineSegments.visible = false;
    this.lineSegments.frustumCulled = false;
    this.lineSegments.renderOrder = 14;
    this.adapter.scene.add(this.lineSegments);
  }

  public get currentMode(): VisualDebugMode {
    return this.activeMode;
  }

  public get currentSubMode(): GbufferIsolationSubMode | undefined {
    return this.activeSubMode;
  }

  public get lineMesh(): THREE.LineSegments {
    return this.lineSegments;
  }

  public getCapability(
    mode: VisualDebugMode,
    subMode?: GbufferIsolationSubMode,
  ): VisualProofCapabilityResult {
    if (mode === 'gbuffer-isolation') {
      const targetSub: GbufferIsolationSubMode = subMode ?? 'albedo';
      if (this.adapter.postPipeline) {
        const cap = this.adapter.postPipeline.getGbufferIsolationCapability(targetSub);
        if (!cap.supported) {
          return {
            supported: false,
            mode,
            subMode: targetSub,
            reason: cap.reason,
            drawCallsAdded: 0,
          };
        }
      } else if (
        targetSub === 'normal-view' ||
        targetSub === 'ao' ||
        targetSub === 'gi' ||
        targetSub === 'indirect-diffuse'
      ) {
        return {
          supported: false,
          mode,
          subMode: targetSub,
          reason:
            targetSub === 'gi' || targetSub === 'indirect-diffuse'
              ? `SSILVB indirect-diffuse unavailable on tier ${this.adapter.quality} (${this.adapter.backend}, post-processing inactive)`
              : `MRT normalView unavailable on tier ${this.adapter.quality} (${this.adapter.backend}, post-processing inactive)`,
          drawCallsAdded: 0,
        };
      }
      return {
        supported: true,
        mode,
        subMode: targetSub,
        drawCallsAdded: 0,
      };
    }

    const usesLines =
      mode === 'collider-mismatch' ||
      mode === 'spatial-oracle' ||
      mode === 'nav-ai' ||
      mode === 'frustum-lod-cull' ||
      mode === 'audio-spheres';

    return {
      supported: true,
      mode,
      drawCallsAdded: usesLines ? 1 : 0,
    };
  }

  public setMode(
    mode: VisualDebugMode | null,
    options?: VisualDebugOptions,
  ): VisualProofCapabilityResult {
    if (this.disposed) {
      return {
        supported: false,
        mode: mode ?? 'pbr',
        reason: 'VisualProofDebugController has been disposed',
        drawCallsAdded: 0,
      };
    }

    const resolvedMode: VisualDebugMode = mode ?? 'pbr';
    const resolvedSubMode: GbufferIsolationSubMode | undefined =
      resolvedMode === 'gbuffer-isolation' ? (options?.subMode ?? 'albedo') : undefined;

    const capability = this.getCapability(resolvedMode, resolvedSubMode);
    if (!capability.supported) {
      return capability;
    }

    this.lastOptions = options ?? {};
    this.activeMode = resolvedMode;
    this.activeSubMode = resolvedSubMode;

    // Reset previous material / line overrides cleanly before applying next mode
    this.restoreMaterials();
    this.adapter.setAuxNavAiOverlays?.(resolvedMode === 'nav-ai');
    this.lineSegments.visible = false;

    if (resolvedMode === 'pbr') {
      return capability;
    }

    if (resolvedMode === 'wireframe') {
      this.applyWireframeToSceneMaterials();
      return capability;
    }

    if (resolvedMode === 'gbuffer-isolation' && resolvedSubMode) {
      if (options?.depthMaxMeters !== undefined && Number.isFinite(options.depthMaxMeters)) {
        (this.uDepthMaxMeters as unknown as { value: number }).value = Math.max(
          1,
          options.depthMaxMeters,
        );
      }
      this.applyGbufferIsolationToSceneMaterials(resolvedSubMode);
      return capability;
    }

    this.rebuildLineOverlay(resolvedMode, this.lastOptions);
    return capability;
  }

  public refreshDynamicOverlay(options?: VisualDebugOptions): void {
    if (this.disposed) return;
    if (options) {
      this.lastOptions = options;
    }
    if (
      this.activeMode === 'collider-mismatch' ||
      this.activeMode === 'spatial-oracle' ||
      this.activeMode === 'nav-ai' ||
      this.activeMode === 'frustum-lod-cull' ||
      this.activeMode === 'audio-spheres'
    ) {
      this.rebuildLineOverlay(this.activeMode, this.lastOptions);
    }
  }

  private collectSceneMaterials(): SavedMaterialState['material'][] {
    const out: SavedMaterialState['material'][] = [];
    const seen = new Set<THREE.Material>();
    this.adapter.scene.traverse((obj) => {
      if (obj === this.lineSegments) return;
      const mesh = obj as { isMesh?: boolean; material?: THREE.Material | THREE.Material[] };
      if (!mesh.isMesh || !mesh.material) return;
      const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
      for (const mat of mats) {
        if (!mat || seen.has(mat)) continue;
        seen.add(mat);
        out.push(mat as SavedMaterialState['material']);
      }
    });
    return out;
  }

  private snapshotMaterial(mat: SavedMaterialState['material']): void {
    if (this.savedMaterials.has(mat)) return;
    this.savedMaterials.set(mat, {
      material: mat,
      wireframe: Boolean(mat.wireframe),
      colorNode: mat.colorNode,
      emissiveNode: mat.emissiveNode,
      outputNode: mat.outputNode,
    });
  }

  private restoreMaterials(): void {
    (this.uDebugViewMode as unknown as { value: number }).value = 0;
    this.adapter.postPipeline?.setPrevHdrCaptureFrozen(false);
    for (const saved of this.savedMaterials.values()) {
      const m = saved.material;
      m.wireframe = saved.wireframe;
      m.colorNode = saved.colorNode ?? null;
      m.emissiveNode = saved.emissiveNode ?? null;
      m.outputNode = saved.outputNode ?? null;
      m.needsUpdate = true;
    }
    this.savedMaterials.clear();
  }

  private applyWireframeToSceneMaterials(): void {
    for (const mat of this.collectSceneMaterials()) {
      this.snapshotMaterial(mat);
      mat.wireframe = true;
      mat.needsUpdate = true;
    }
  }

  /**
   * Patches scene NodeMaterials in-place while preserving each cohort's custom `positionNode`
   * (SSBO/VAT) and `castShadowPositionNode` so instanced entities never collapse to `(0,0,0)`.
   */
  private applyGbufferIsolationToSceneMaterials(subMode: GbufferIsolationSubMode): void {
    const modeIdx = GBUFFER_SUBMODE_INDEX[subMode];
    (this.uDebugViewMode as unknown as { value: number }).value = modeIdx;
    const modeNode = this.uDebugViewMode as unknown as Node<'uint'>;

    // Freeze PrevHdrPyramid capture while scene materials emit isolated debug output so
    // `'gi'` / `'indirect-diffuse'` does not overwrite t-1 HDR radiance and self-decay to black.
    this.adapter.postPipeline?.setPrevHdrCaptureFrozen(true);

    const dbgNodes = this.adapter.postPipeline?.getDebugPassNodes() ?? null;
    const ssilvbTex = (dbgNodes?.gtaoSsilvbNode?.getTextureNode() ?? null) as TextureNode | null;
    const legacyAoTex = ((dbgNodes?.aoBlurNode?.getTextureNode() ??
      dbgNodes?.aoNode?.getTextureNode() ??
      null) as TextureNode | null);
    const opaqueDepthTex = (this.adapter.postPipeline?.getOpaqueDepthTextureNode() ??
      null) as TextureNode | null;

    const camera = this.adapter.camera;

    for (const mat of this.collectSceneMaterials()) {
      const isNodeMat = Boolean((mat as { isNodeMaterial?: boolean }).isNodeMaterial);
      if (!isNodeMat) continue;
      this.snapshotMaterial(mat);

      // Guard inside `Fn(builder => ...)` per WebGPU render pass: `EngineOpaquePrePassNode`
      // renders scene materials while `"Pass / Depth"` (`opaqueDepthTex`) is a writable
      // RenderAttachment, so binding `opaqueDepthTex` (or `ssilvbTex`) inside the pre-pass
      // or shadow pass triggers a WebGPU `TextureBinding | RenderAttachment` validation error.
      mat.outputNode = Fn((builder: NodeBuilder) => {
        const b = builder as unknown as {
          material?: { isShadowPassMaterial?: boolean };
          renderer?: {
            getRenderTarget?: () => { depthTexture?: unknown } | null;
            getMRT?: () => unknown;
          };
        };
        const curRt = b.renderer?.getRenderTarget?.() ?? null;
        const curMrt = b.renderer?.getMRT?.() ?? null;
        const prePassRT = dbgNodes?.opaquePrePassNode?.renderTarget ?? null;
        const prePassMrt = dbgNodes?.opaquePrePassNode?.getMRT() ?? null;
        const opaqueDepthVal =
          (opaqueDepthTex as unknown as { value?: unknown } | null)?.value ?? null;
        const isDepthWriteHazard =
          b.material?.isShadowPassMaterial === true ||
          (prePassRT !== null && curRt === prePassRT) ||
          (prePassMrt !== null && curMrt === prePassMrt) ||
          (opaqueDepthVal !== null &&
            curRt !== null &&
            curRt.depthTexture === opaqueDepthVal);
        if (isDepthWriteHazard) {
          return vec4(0.0, 0.0, 0.0, 1.0);
        }

        const albedoRgb = materialColor.rgb;
        const normalRgb = normalView.mul(0.5).add(0.5);
        const linearDepth = clamp(
          positionView.z.negate().div(this.uDepthMaxMeters as unknown as Node<'float'>),
          float(0.0),
          float(1.0),
        );
        const depthRgb = vec3(linearDepth, linearDepth, linearDepth);
        const rmoRgb = vec3(
          float(1.0),
          clamp(materialRoughness, float(0.0), float(1.0)),
          clamp(materialMetalness, float(0.0), float(1.0)),
        );
        const packedGiAo = ssilvbTex
          ? upsampleGtaoSsilvbDepthAware(ssilvbTex, opaqueDepthTex, camera).toVar()
          : null;
        const aoScalar = packedGiAo
          ? clamp(packedGiAo.a, float(0.0), float(1.0))
          : legacyAoTex
            ? clamp(legacyAoTex.sample(screenUV).level(float(0.0)).r, float(0.0), float(1.0))
            : clamp(materialNormal.z.mul(0.5).add(0.5), float(0.0), float(1.0));
        const aoRgb = vec3(aoScalar, aoScalar, aoScalar);
        const giRgb = packedGiAo
          ? max(packedGiAo.rgb, vec3(0.0))
          : vec3(0.0, 0.0, 0.0);
        const clusterRgb = vec3(
          clamp(positionView.x.abs().mul(0.05), float(0.0), float(1.0)),
          clamp(
            positionView.z.negate().div(this.uDepthMaxMeters as unknown as Node<'float'>),
            float(0.0),
            float(1.0),
          ),
          float(0.35),
        );

        let chosenRgb = albedoRgb as unknown as Node<'vec3'>;
        chosenRgb = select(
          modeNode.equal(2),
          normalRgb as unknown as Node<'vec3'>,
          chosenRgb,
        ) as unknown as Node<'vec3'>;
        chosenRgb = select(
          modeNode.equal(3),
          depthRgb as unknown as Node<'vec3'>,
          chosenRgb,
        ) as unknown as Node<'vec3'>;
        chosenRgb = select(
          modeNode.equal(4),
          aoRgb as unknown as Node<'vec3'>,
          chosenRgb,
        ) as unknown as Node<'vec3'>;
        chosenRgb = select(
          modeNode.equal(5),
          rmoRgb as unknown as Node<'vec3'>,
          chosenRgb,
        ) as unknown as Node<'vec3'>;
        chosenRgb = select(
          modeNode.equal(6),
          clusterRgb as unknown as Node<'vec3'>,
          chosenRgb,
        ) as unknown as Node<'vec3'>;
        chosenRgb = select(
          modeNode.equal(7),
          giRgb as unknown as Node<'vec3'>,
          chosenRgb,
        ) as unknown as Node<'vec3'>;

        // Override `outputNode` directly so lighting/shadow shading is bypassed while `positionNode` stays intact!
        return vec4(chosenRgb, float(1.0));
      })() as unknown as Node;
      mat.needsUpdate = true;
    }
  }

  private rebuildLineOverlay(mode: VisualDebugMode, options: VisualDebugOptions): void {
    const positions: number[] = [];
    const colors: number[] = [];

    if (mode === 'collider-mismatch') {
      const dynamicList =
        options.dynamicColliders ??
        this.adapter.getDynamicEntityColliderSnapshots?.() ??
        [];
      for (let i = 0; i < dynamicList.length; i++) {
        const item = dynamicList[i]!;
        const s = Math.max(0.001, Math.abs(item.scale));
        // Visual AABB (cyan)
        appendBoxLines(
          positions,
          colors,
          item.position[0],
          item.position[1],
          item.position[2],
          item.visualHalfExtents[0] * s,
          item.visualHalfExtents[1] * s,
          item.visualHalfExtents[2] * s,
          item.quat,
          0.13,
          0.83,
          0.93,
        );
        // Collider shape (green/amber/red based on scale mismatch / GE_E009)
        const scaleDelta = Math.abs(s - 1.0);
        const [cr, cg, cb] =
          item.hasMismatchCode || scaleDelta > 0.25
            ? [0.98, 0.2, 0.2]
            : scaleDelta > 0.05
              ? [0.98, 0.72, 0.1]
              : [0.2, 0.9, 0.4];
        appendBoxLines(
          positions,
          colors,
          item.position[0],
          item.position[1],
          item.position[2],
          item.colliderHalfExtents[0],
          item.colliderHalfExtents[1],
          item.colliderHalfExtents[2],
          item.quat,
          cr,
          cg,
          cb,
        );
      }

      const staticList =
        options.staticColliders ??
        this.adapter.getStaticColliderMismatchSnapshots?.() ??
        [];
      for (let i = 0; i < staticList.length; i++) {
        const st = staticList[i]!;
        const [sr, sg, sb] =
          st.kind === 'uncovered'
            ? [0.98, 0.2, 0.65]
            : st.kind === 'ghost'
              ? [0.98, 0.6, 0.15]
              : [0.29, 0.87, 0.5];
        appendBoxLines(
          positions,
          colors,
          st.center[0],
          st.center[1],
          st.center[2],
          st.halfExtents[0],
          st.halfExtents[1],
          st.halfExtents[2],
          undefined,
          sr,
          sg,
          sb,
        );
      }
    } else if (mode === 'spatial-oracle') {
      const findings = options.spatialFindings ?? [];
      for (let i = 0; i < findings.length; i++) {
        const f = findings[i]!;
        const [r, g, b] = f.severity === 'error' ? [0.98, 0.2, 0.2] : [0.98, 0.75, 0.12];
        const rad = f.radius ?? 0.65;
        appendWireSphere(
          positions,
          colors,
          f.position[0],
          f.position[1],
          f.position[2],
          rad,
          r,
          g,
          b,
          12,
        );
        if (f.targetPosition) {
          positions.push(
            f.position[0],
            f.position[1],
            f.position[2],
            f.targetPosition[0],
            f.targetPosition[1],
            f.targetPosition[2],
          );
          colors.push(0.13, 0.83, 0.93, 0.13, 0.83, 0.93);
        }
      }
    } else if (mode === 'nav-ai') {
      const navLines = options.navDebugLines ?? [];
      for (let i = 0; i < navLines.length; i++) {
        const l = navLines[i]!;
        const c = l.color ?? [0.2, 0.95, 0.55];
        positions.push(l.p0[0], l.p0[1], l.p0[2], l.p1[0], l.p1[1], l.p1[2]);
        colors.push(c[0], c[1], c[2], c[0], c[1], c[2]);
      }
    } else if (mode === 'frustum-lod-cull') {
      appendCameraFrustumWireframe(positions, colors, this.adapter.camera, 0.98, 0.85, 0.2);
      const samples = options.lodSamples ?? this.adapter.getLodCullSnapshots?.() ?? [];
      for (let i = 0; i < samples.length; i++) {
        const s = samples[i]!;
        const [r, g, b] = s.culled
          ? [0.98, 0.2, 0.2]
          : s.lodTier === 0
            ? [0.2, 0.9, 0.4]
            : s.lodTier === 1
              ? [0.98, 0.8, 0.12]
              : [0.98, 0.45, 0.08];
        appendBoxLines(
          positions,
          colors,
          s.position[0],
          s.position[1],
          s.position[2],
          s.radius,
          s.radius,
          s.radius,
          undefined,
          r,
          g,
          b,
        );
      }
    } else if (mode === 'audio-spheres') {
      const spheres = options.audioSpheres ?? [];
      for (let i = 0; i < spheres.length; i++) {
        const sp = spheres[i]!;
        const [ir, ig, ib] = sp.occluded ? [0.98, 0.25, 0.2] : [0.2, 0.9, 0.45];
        const [or, og, ob] = sp.occluded ? [0.98, 0.55, 0.15] : [0.18, 0.78, 0.96];
        appendWireSphere(
          positions,
          colors,
          sp.position[0],
          sp.position[1],
          sp.position[2],
          sp.refDistance,
          ir,
          ig,
          ib,
          16,
        );
        appendWireSphere(
          positions,
          colors,
          sp.position[0],
          sp.position[1],
          sp.position[2],
          sp.maxDistance,
          or,
          og,
          ob,
          16,
        );
      }
    }

    this.lineGeometry.setAttribute(
      'position',
      new THREE.Float32BufferAttribute(positions, 3),
    );
    this.lineGeometry.setAttribute(
      'color',
      new THREE.Float32BufferAttribute(colors, 3),
    );
    this.lineGeometry.computeBoundingSphere();
    this.lineSegments.visible = positions.length > 0;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.restoreMaterials();
    this.adapter.setAuxNavAiOverlays?.(false);
    this.lineSegments.removeFromParent();
    this.lineGeometry.dispose();
    this.lineMaterial.dispose();
  }
}
