import * as THREE from 'three';
import {
  MeshBasicNodeMaterial,
  MeshStandardNodeMaterial,
  StorageBufferAttribute,
  type Node,
  type NodeBuilder,
  type StorageBufferNode,
  type UniformNode,
} from 'three/webgpu';
import {
  Fn,
  cross,
  float,
  instanceIndex,
  ivec2,
  normalLocal,
  positionLocal,
  storage,
  tangentLocal,
  texture,
  textureLoad,
  uint,
  uniform,
  vec4,
} from 'three/tsl';
import {
  RENDER_ANIM_MAX_INSTANCES,
  RENDER_ANIM_RECORD_FLOATS,
  RENDER_INSTANCE_FLOATS,
  RENDER_MAX_INSTANCES,
  RENDER_WEBGL2_TEX_HEIGHT,
  RENDER_WEBGL2_TEX_WIDTH,
} from '@gerry-engine/abi';
import type { PbrMaterialSpec } from './types.js';
import { createVatSampleNodes } from './tsl-vat.js';
import type { ClusteredLightingSystem } from './clustered-lighting.js';

export interface DualTierStorageResources {
  readonly isWebGPU: boolean;
  readonly ssboAttr: StorageBufferAttribute | null;
  readonly ssboNode: StorageBufferNode<'vec4'> | null;
  readonly webglDataTex: THREE.DataTexture | null;
  dispose(): void;
}

export interface DualTierAnimStorageResources {
  readonly isWebGPU: boolean;
  readonly ssboAttr: StorageBufferAttribute | null;
  readonly ssboNode: StorageBufferNode<'vec4'> | null;
  readonly webglDataTex: THREE.DataTexture | null;
  dispose(): void;
}

export interface CohortShellHandle {
  readonly key: number;
  readonly meshId: number;
  readonly materialId: number;
  readonly mesh: THREE.Mesh<THREE.InstancedBufferGeometry, MeshStandardNodeMaterial>;
  readonly instancedGeometry: THREE.InstancedBufferGeometry;
  readonly material: MeshStandardNodeMaterial;
  readonly uFirstInstance: UniformNode<number>;
  readonly uAnimFirst: UniformNode<number> | null;
  readonly isVatAnimated: boolean;
}

/**
 * Pure-CPU reference of the 15-ALU quaternion vector rotation (`RTR4` §4.3 Eq. 4.32/4.43):
 * `t = 2 * cross(q.xyz, v); v' = v + q.w * t + cross(q.xyz, t)`.
 * Exposed for deterministic unit-test parity verification against `THREE.Matrix4.compose`.
 */
export function quatRotateCpu(
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  vx: number,
  vy: number,
  vz: number,
  out: [number, number, number] = [0, 0, 0],
): [number, number, number] {
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);

  const cx = qy * tz - qz * ty;
  const cy = qz * tx - qx * tz;
  const cz = qx * ty - qy * tx;

  out[0] = vx + qw * tx + cx;
  out[1] = vy + qw * ty + cy;
  out[2] = vz + qw * tz + cz;
  return out;
}

/**
 * Pure-CPU reference of our 32-byte `RenderInstanceRecord` TRS transform:
 * `worldPos = quatRotate(rotQuat, localPos * uniformScale) + pos`.
 */
export function trsTransformCpu(
  posScale: readonly [number, number, number, number],
  rotQuat: readonly [number, number, number, number],
  localPos: readonly [number, number, number],
  out: [number, number, number] = [0, 0, 0],
): [number, number, number] {
  const s = posScale[3];
  quatRotateCpu(
    rotQuat[0],
    rotQuat[1],
    rotQuat[2],
    rotQuat[3],
    localPos[0] * s,
    localPos[1] * s,
    localPos[2] * s,
    out,
  );
  out[0] += posScale[0];
  out[1] += posScale[1];
  out[2] += posScale[2];
  return out;
}

/**
 * TSL 15-ALU unit-quaternion rotation node (`RTR4` §4.3 Eq. 4.32/4.43).
 * Compiles cleanly to both WGSL (WebGPU) and GLSL ES 3.00 (WebGL 2 fallback).
 */
export const quatRotateTSL = Fn(([q, v]: [Node<'vec4'>, Node<'vec3'>]) => {
  const t = cross(q.xyz, v).mul(2.0);
  return v.add(t.mul(q.w)).add(cross(q.xyz, t));
});

/**
 * Allocates the dual-tier GPU storage backing for up to `maxInstances` (default `65,536` = `2.00 MiB`):
 * - **WebGPU**: `StorageBufferAttribute(backingArray, 4)` (`itemSize = 4` avoids `WebGPUAttributeUtils`
 *   `vec3` JS heap padding trap!) wrapped in read-only TSL `storage(..., 'vec4')`.
 * - **WebGL 2 Fallback**: Engine-owned `2048 x 64` `RGBA32F DataTexture` (`NearestFilter`, `NoColorSpace`),
 *   bypassing `WebGLAttributeUtils.getPBO()`'s destructive `attribute.array = newArray` overwrite.
 */
function createWebgl2FloatDataTexture(
  name: string,
  width: number,
  height: number,
  initialBackingF32?: Float32Array,
): THREE.DataTexture {
  const tex = new THREE.DataTexture(
    initialBackingF32 ?? null,
    width,
    height,
    THREE.RGBAFormat,
    THREE.FloatType,
  );
  tex.name = name;
  tex.minFilter = THREE.NearestFilter;
  tex.magFilter = THREE.NearestFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = false;
  tex.flipY = false;
  tex.premultiplyAlpha = false;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = Boolean(initialBackingF32);
  return tex;
}

export function createDualTierStorageResources(
  isWebGPU: boolean,
  initialBackingF32?: Float32Array,
  maxInstances: number = RENDER_MAX_INSTANCES,
): DualTierStorageResources {
  if (isWebGPU) {
    // Avoid allocating a wasted 2.00 MiB JS heap Float32Array on startup when Wasm linear memory
    // will be attached zero-copy by `WasmRenderArenaSync.sync()` before Frame 0 draws.
    const backing = initialBackingF32 ?? new Float32Array(RENDER_INSTANCE_FLOATS);
    const ssboAttr = new StorageBufferAttribute(backing, 4);
    const ssboNode = storage(ssboAttr, 'vec4').toReadOnly();
    return {
      isWebGPU: true,
      ssboAttr,
      ssboNode,
      webglDataTex: null,
      dispose() {
        // StorageBufferAttribute GPU buffers are tracked by WebGPUBackend WeakMap
      },
    };
  }

  const height = Math.max(1, Math.ceil((maxInstances * 2) / RENDER_WEBGL2_TEX_WIDTH));
  const expectedHeight =
    maxInstances === RENDER_MAX_INSTANCES ? RENDER_WEBGL2_TEX_HEIGHT : height;

  // Defer backing pointer to Wasm linear memory via `WasmRenderArenaSync.sync()` unless explicitly supplied.
  const webglDataTex = createWebgl2FloatDataTexture(
    'EngineWebGL2InstanceTRSDataTex',
    RENDER_WEBGL2_TEX_WIDTH,
    expectedHeight,
    initialBackingF32,
  );

  return {
    isWebGPU: false,
    ssboAttr: null,
    ssboNode: null,
    webglDataTex,
    dispose() {
      webglDataTex.dispose();
    },
  };
}

/**
 * Allocates the dual-tier GPU animation backing for `RenderAnimRecord` (`16 B = 1 * vec4<f32>` per instance):
 * - **WebGPU**: read-only SSBO `storage(ssboAttr, 'vec4')`
 * - **WebGL 2 Fallback**: `2048 x 20` `RGBA32F DataTexture` (`NearestFilter`, `flipY=false`, `NoColorSpace`)
 */
export function createDualTierAnimStorageResources(
  isWebGPU: boolean,
  initialBackingF32?: Float32Array,
  maxAnimInstances: number = RENDER_ANIM_MAX_INSTANCES,
): DualTierAnimStorageResources {
  if (isWebGPU) {
    const backing = initialBackingF32 ?? new Float32Array(RENDER_ANIM_RECORD_FLOATS);
    const ssboAttr = new StorageBufferAttribute(backing, 4);
    const ssboNode = storage(ssboAttr, 'vec4').toReadOnly();
    return {
      isWebGPU: true,
      ssboAttr,
      ssboNode,
      webglDataTex: null,
      dispose() {
        // Managed by WebGPUBackend WeakMap
      },
    };
  }

  const height = Math.max(1, Math.ceil(maxAnimInstances / RENDER_WEBGL2_TEX_WIDTH));
  const webglDataTex = createWebgl2FloatDataTexture(
    'EngineWebGL2AnimDataTex',
    RENDER_WEBGL2_TEX_WIDTH,
    height,
    initialBackingF32,
  );
  return {
    isWebGPU: false,
    ssboAttr: null,
    ssboNode: null,
    webglDataTex,
    dispose() {
      webglDataTex.dispose();
    },
  };
}

/**
 * Builds a PBR `MeshStandardNodeMaterial` whose vertex stage pulls `RenderInstanceRecord` (`32 B`)
 * via `uFirstInstance + instanceIndex` and rotates `positionLocal`, `normalLocal`, and `tangentLocal`
 * in-place (matching `three/src/nodes/accessors/Instance.js:225-256` so built-in view-space normal
 * transformation, Mikkelsen/TBN `normalMap` perturbation, and CSM shadow depth passes all work seamlessly).
 */
export function createCohortNodeMaterial(
  spec: PbrMaterialSpec,
  storageRes: DualTierStorageResources,
  animStorageRes?: DualTierAnimStorageResources | null,
  clusteredLighting?: ClusteredLightingSystem | null,
): {
  material: MeshStandardNodeMaterial;
  uFirstInstance: UniformNode<number>;
  uAnimFirst: UniformNode<number> | null;
} {
  const uFirstInstance = uniform(0, 'uint') as unknown as UniformNode<number>;
  const hasVat = Boolean(spec.vat && animStorageRes);
  const uAnimFirst = hasVat ? (uniform(0, 'uint') as unknown as UniformNode<number>) : null;

  const mat = (
    spec.unlit
      ? new MeshBasicNodeMaterial({
          name: spec.name ?? 'CohortUnlitTSLMaterial',
          color: spec.emissive ?? spec.color ?? 0xffffff,
        })
      : new MeshStandardNodeMaterial({
          name: spec.name ?? 'CohortPbrTSLMaterial',
          color: spec.color ?? 0xd8dee9,
          roughness: spec.roughness ?? 0.55,
          metalness: spec.metalness ?? 0.25,
          emissive: spec.emissive ?? 0x000000,
          emissiveIntensity: spec.emissiveIntensity ?? 0.0,
        })
  ) as MeshStandardNodeMaterial;

  if (!spec.unlit) {
    if (spec.albedoMap) {
      mat.map = spec.albedoMap;
    }
    if (spec.normalMap) {
      mat.normalMap = spec.normalMap;
      const ns = spec.normalScale ?? 1.0;
      mat.normalScale = new THREE.Vector2(ns, ns);
    }
    if (spec.ormMap) {
      const ormTexNode = texture(spec.ormMap);
      mat.aoNode = ormTexNode.r;
      mat.roughnessNode = ormTexNode.g.mul(float(spec.roughness ?? 1.0));
      mat.metalnessNode = ormTexNode.b.mul(float(spec.metalness ?? 1.0));
    }
    if (spec.emissiveMap) {
      mat.emissiveMap = spec.emissiveMap;
    }
  }

  const isWebGPU = storageRes.isWebGPU;
  const ssboNode = storageRes.ssboNode;
  const webglTex = storageRes.webglDataTex;

  const pullInstanceRecord = (): { posScale: Node<'vec4'>; rotQuat: Node<'vec4'> } => {
    const baseTexel = (uFirstInstance as unknown as Node<'uint'>)
      .add(instanceIndex)
      .mul(uint(2));
    const nextTexel = baseTexel.add(uint(1));

    if (isWebGPU && ssboNode !== null) {
      return {
        posScale: ssboNode.element(baseTexel) as unknown as Node<'vec4'>,
        rotQuat: ssboNode.element(nextTexel) as unknown as Node<'vec4'>,
      };
    }
    if (webglTex !== null) {
      const uv0 = ivec2(
        baseTexel.bitAnd(uint(2047)).toInt(),
        baseTexel.shiftRight(uint(11)).toInt(),
      );
      const uv1 = ivec2(
        nextTexel.bitAnd(uint(2047)).toInt(),
        nextTexel.shiftRight(uint(11)).toInt(),
      );
      return {
        posScale: textureLoad(webglTex, uv0) as unknown as Node<'vec4'>,
        rotQuat: textureLoad(webglTex, uv1) as unknown as Node<'vec4'>,
      };
    }
    return {
      posScale: vec4(0, 0, 0, 1),
      rotQuat: vec4(0, 0, 0, 1),
    };
  };

  let vatNodes: ReturnType<typeof createVatSampleNodes> | null = null;
  if (spec.vat && animStorageRes && uAnimFirst) {
    const pullAnimRecord = (): Node<'vec4'> => {
      // Relative addressing inside RenderAnimRecord stream: uFirstInstance + instanceIndex - uAnimFirst
      const animIdx = (uFirstInstance as unknown as Node<'uint'>)
        .add(instanceIndex)
        .sub(uAnimFirst as unknown as Node<'uint'>);

      if (animStorageRes.isWebGPU && animStorageRes.ssboNode !== null) {
        return animStorageRes.ssboNode.element(animIdx) as unknown as Node<'vec4'>;
      }
      if (animStorageRes.webglDataTex !== null) {
        const animUv = ivec2(
          animIdx.bitAnd(uint(2047)).toInt(),
          animIdx.shiftRight(uint(11)).toInt(),
        );
        return textureLoad(animStorageRes.webglDataTex, animUv) as unknown as Node<'vec4'>;
      }
      return vec4(0, 0, 0, 0);
    };

    const animRec = pullAnimRecord();
    vatNodes = createVatSampleNodes(spec.vat, animRec.x, animRec.y);
  }

  mat.positionNode = Fn((builder: NodeBuilder) => {
    const { posScale, rotQuat } = pullInstanceRecord();

    const nb = builder as unknown as {
      hasGeometryAttribute?: (name: string) => boolean;
    };
    const localPos = vatNodes
      ? positionLocal.add(vatNodes.positionDeltaNode)
      : positionLocal;

    if (nb?.hasGeometryAttribute?.('normal') !== false) {
      const baseNrm = vatNodes?.normalNode ?? normalLocal;
      normalLocal.assign(quatRotateTSL(rotQuat, baseNrm));
    }
    if (nb?.hasGeometryAttribute?.('tangent') === true) {
      tangentLocal.assign(quatRotateTSL(rotQuat, tangentLocal));
    }

    return quatRotateTSL(rotQuat, localPos.mul(posScale.w)).add(posScale.xyz);
  })();

  // Lean position-only TRS(+VAT posDelta) pull for CSM shadow depth passes:
  // skips normal rotation and NEVER touches vatNodes.normalNode / octahedral normal texture fetches.
  mat.castShadowPositionNode = Fn(() => {
    const { posScale, rotQuat } = pullInstanceRecord();
    const localPos = vatNodes
      ? positionLocal.add(vatNodes.positionDeltaNode)
      : positionLocal;
    return quatRotateTSL(rotQuat, localPos.mul(posScale.w)).add(posScale.xyz);
  })();

  if (!spec.unlit && clusteredLighting) {
    clusteredLighting.applyDecalsToNodeMaterial(mat);
  }

  return { material: mat, uFirstInstance, uAnimFirst };
}

/** Packs `(meshId, materialId)` (`0..65535` each) into a zero-alloc 32-bit unsigned map key. */
export function packCohortKey(meshId: number, materialId: number): number {
  return (((meshId & 0xffff) << 16) | (materialId & 0xffff)) >>> 0;
}

/**
 * Creates the reconciled `THREE.Mesh` + `THREE.InstancedBufferGeometry` cohort shell (`#17`):
 * - `object.isInstancedMesh` is `undefined`, preventing `NodeMaterial.setupPosition()` from
 *   binding a 64B `instanceMatrix` VBO (`InstanceNode` skipped!).
 * - `RenderObject.getDrawParameters()` reads `instancedGeometry.instanceCount` directly and
 *   dispatches `drawIndexed(..., instanceCount)` on WebGPU and `renderInstances` / `gl_InstanceID`
 *   on WebGL 2 (including `instanceCount === 1` where ES 3.0 guarantees `gl_InstanceID === 0`).
 * - `frustumCulled = false` & `matrixAutoUpdate = false` (identity `matrixWorld`; Wasm SIMD
 *   already culls per-instance in world space).
 */
export function createCohortShell(
  meshId: number,
  materialId: number,
  baseGeometry: THREE.BufferGeometry,
  spec: PbrMaterialSpec,
  storageRes: DualTierStorageResources,
  castShadow = true,
  receiveShadow = true,
  animStorageRes?: DualTierAnimStorageResources | null,
  clusteredLighting?: ClusteredLightingSystem | null,
): CohortShellHandle {
  const instGeom = new THREE.InstancedBufferGeometry();
  instGeom.name = `CohortInstGeom_m${meshId}_mat${materialId}`;
  instGeom.index = baseGeometry.index;

  for (const [attrName, attr] of Object.entries(baseGeometry.attributes)) {
    if (attr) {
      instGeom.setAttribute(attrName, attr);
    }
  }
  instGeom.instanceCount = 0;

  const { material, uFirstInstance, uAnimFirst } = createCohortNodeMaterial(
    spec,
    storageRes,
    animStorageRes,
    clusteredLighting,
  );

  const mesh = new THREE.Mesh(instGeom, material);
  mesh.name = `CohortShell_m${meshId}_mat${materialId}`;
  mesh.frustumCulled = false;
  mesh.matrixAutoUpdate = false;
  mesh.castShadow = spec.castShadow ?? castShadow;
  mesh.receiveShadow = spec.receiveShadow ?? receiveShadow;
  mesh.visible = false;

  return {
    key: packCohortKey(meshId, materialId),
    meshId,
    materialId,
    mesh,
    instancedGeometry: instGeom,
    material,
    uFirstInstance,
    uAnimFirst,
    isVatAnimated: uAnimFirst !== null,
  };
}
