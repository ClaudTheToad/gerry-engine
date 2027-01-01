import * as THREE from 'three';
import {
  MeshStandardNodeMaterial,
  type Node,
  type NodeBuilder,
} from 'three/webgpu';
import {
  Fn,
  abs,
  cameraViewMatrix,
  dFdx,
  dFdy,
  dot,
  float,
  normalWorldGeometry,
  positionWorld,
  struct,
  texture,
  vec3,
  vec4,
} from 'three/tsl';
import {
  GCOL_BOX_BYTE_OFFSETS,
  GCOL_HEADER_BYTE_OFFSETS,
  GCOL_HEADER_BYTES,
  GCOL_MAGIC,
  GCOL_NO_BOX_REF,
  GCOL_SECTION_ENTRY_BYTE_OFFSETS,
  GCOL_SECTION_ENTRY_BYTES,
  GCOL_SHAPE_BYTE_OFFSETS,
  GCOL_SHAPE_BYTES,
  GCOL_SHAPE_FLAG_ACOUSTIC,
  GCOL_SHAPE_FLAG_PHYS,
  GCOL_SHAPE_FLAG_SENSOR,
  GCOL_SHAPE_FLAG_TOGGLEABLE,
  GcolSectionTag,
  GcolShapeKind,
  STATIC_BOX_COLLIDER_DESC_FLOATS,
  STATIC_MAT_COVER,
  STATIC_MAT_DOOR,
  STATIC_MAT_FLOOR,
  STATIC_MAT_HALL,
  STATIC_MAT_OCCLUSION_WALL,
  STATIC_MAT_PILLAR,
} from '@gerry-engine/abi';
import {
  createProceduralPbrTextureSet,
  type ProceduralPbrTextureSet,
} from './procedural-pbr-assets.js';
import { applyGeometricSpecularAA } from './tsl-surface-quality.js';
import type { ClusteredLightingSystem } from './clustered-lighting.js';
import type { Sh9ProbeVolumeSet } from './tsl-sh9-probes.js';
import type { PbrMaterialSpec, StaticBlockSpec } from './types.js';

/** Layer index enabled on static opaque `BatchedMesh` occluders for Pass 2a Hi-Z generation. */
export const STATIC_OCCLUDER_LAYER = 1 as const;

/**
 * Generates the default 50k-entity stress-arena static architecture layout:
 * - `400m x 2m x 400m` structural concrete ground floor (`y = -1.0`, top surface `y = 0.0`)
 * - `16` radial acoustic obstruction pillars (inner ring `r = 22m`, outer ring `r = 46m`)
 * - Sealed 4-wall + roof + doorway Acoustic Occlusion Chamber centered at `(30, 0, -30)`
 *   (`12m x 5.2m x 12m` interior, `0.8m` thick walls, `3.0m x 3.4m` doorway aperture on `+Z` wall).
 */
export function createDefaultStressArenaSpecs(): StaticBlockSpec[] {
  const blocks: StaticBlockSpec[] = [
    {
      id: 'arena-ground',
      kind: 'ground',
      shape: 'box',
      position: [0, -1.0, 0],
      halfExtents: [200, 1.0, 200],
      color: 0x3b4252,
    },
  ];

  // Inner ring: 8 octagonal/cylindrical acoustic obstruction pillars (r = 22m)
  for (let i = 0; i < 8; i++) {
    const angle = (i / 8) * Math.PI * 2;
    blocks.push({
      id: `pillar-inner-${i}`,
      kind: 'pillar',
      shape: 'cylinder',
      position: [Math.cos(angle) * 22, 4.0, Math.sin(angle) * 22],
      halfExtents: [1.1, 4.0, 1.1],
      color: 0x81a1c1,
    });
  }

  // Outer ring: 8 tall monolithic pillars (r = 46m)
  for (let i = 0; i < 8; i++) {
    const angle = ((i + 0.5) / 8) * Math.PI * 2;
    blocks.push({
      id: `pillar-outer-${i}`,
      kind: 'pillar',
      shape: 'box',
      position: [Math.cos(angle) * 46, 6.0, Math.sin(angle) * 46],
      halfExtents: [1.6, 6.0, 1.6],
      color: 0x64748b,
    });
  }

  // Acoustic Occlusion Chamber at (cx = 30, cz = -30), outer footprint 13.6m x 13.6m, height 5.2m
  const cx = 30;
  const cz = -30;
  const wallHalfH = 2.6;
  const wallThickHalf = 0.4; // 0.8m wall thickness
  const chamberHalfSpan = 6.4;

  // Back (-Z), Left (-X), Right (+X) solid walls
  blocks.push(
    {
      id: 'chamber-wall-north',
      kind: 'wall',
      shape: 'box',
      position: [cx, wallHalfH, cz - chamberHalfSpan],
      halfExtents: [chamberHalfSpan + wallThickHalf, wallHalfH, wallThickHalf],
      color: 0x94a3b8,
    },
    {
      id: 'chamber-wall-west',
      kind: 'wall',
      shape: 'box',
      position: [cx - chamberHalfSpan, wallHalfH, cz],
      halfExtents: [wallThickHalf, wallHalfH, chamberHalfSpan - wallThickHalf],
      color: 0x94a3b8,
    },
    {
      id: 'chamber-wall-east',
      kind: 'wall',
      shape: 'box',
      position: [cx + chamberHalfSpan, wallHalfH, cz],
      halfExtents: [wallThickHalf, wallHalfH, chamberHalfSpan - wallThickHalf],
      color: 0x94a3b8,
    },
  );

  // Front (+Z) doorway wall: left flanking slab, right flanking slab, top lintel above 3.4m doorway
  blocks.push(
    {
      id: 'chamber-door-flank-left',
      kind: 'wall',
      shape: 'box',
      position: [cx - 4.15, wallHalfH, cz + chamberHalfSpan],
      halfExtents: [2.65, wallHalfH, wallThickHalf],
      color: 0xcbd5e1,
    },
    {
      id: 'chamber-door-flank-right',
      kind: 'wall',
      shape: 'box',
      position: [cx + 4.15, wallHalfH, cz + chamberHalfSpan],
      halfExtents: [2.65, wallHalfH, wallThickHalf],
      color: 0xcbd5e1,
    },
    {
      id: 'chamber-door-lintel',
      kind: 'wall',
      shape: 'box',
      position: [cx, 4.3, cz + chamberHalfSpan],
      halfExtents: [1.5, 0.9, wallThickHalf],
      color: 0xe2e8f0,
    },
    {
      id: 'chamber-roof',
      kind: 'roof',
      shape: 'box',
      position: [cx, 5.55, cz],
      halfExtents: [chamberHalfSpan + wallThickHalf, 0.35, chamberHalfSpan + wallThickHalf],
      color: 0x475569,
    },
  );

  return blocks;
}

/**
 * Multi-geometry static architecture builder backed by a single `THREE.BatchedMesh`.
 *
 * Role separation (`#11` §3): `BatchedMesh` packs heterogeneous static architectural meshes
 * (boxes, cylindrical pillars, chamber slabs) into 1 shared VBO/IBO + 1 RGBA32F `_matricesTexture`
 * updated ONLY when static world blocks load/change (zero per-frame `setMatrixAt` cost).
 */
export class StaticArchitectureBuilder {
  private batchedMesh: THREE.BatchedMesh | null = null;
  private material: MeshStandardNodeMaterial | null = null;
  private textureSet: ProceduralPbrTextureSet | null = null;
  private blockSpecs: StaticBlockSpec[] = [];
  private clusteredLighting: ClusteredLightingSystem | null;
  private sh9Probes: Sh9ProbeVolumeSet | null = null;

  private readonly scratchMat = new THREE.Matrix4();
  private readonly scratchPos = new THREE.Vector3();
  private readonly scratchQuat = new THREE.Quaternion();
  private readonly scratchScale = new THREE.Vector3();
  private readonly scratchColor = new THREE.Color();

  constructor(clusteredLighting: ClusteredLightingSystem | null = null) {
    this.clusteredLighting = clusteredLighting;
  }

  public get mesh(): THREE.BatchedMesh | null {
    return this.batchedMesh;
  }

  public get nodeMaterial(): MeshStandardNodeMaterial | null {
    return this.material;
  }

  public get blocks(): readonly StaticBlockSpec[] {
    return this.blockSpecs;
  }

  /** Attaches clustered OBB PBR decals onto the static architecture material. */
  public attachClusteredLighting(clusteredLighting: ClusteredLightingSystem): void {
    this.clusteredLighting = clusteredLighting;
    if (this.material) {
      clusteredLighting.applyDecalsToNodeMaterial(this.material);
    }
  }

  /** Attaches pure-UBO SH9 irradiance probes onto the static architecture material (`0` extra samplers). */
  public attachSh9Probes(sh9Probes: Sh9ProbeVolumeSet | null): void {
    this.sh9Probes = sh9Probes;
    if (this.material && sh9Probes) {
      sh9Probes.applyToNodeMaterial(this.material);
    }
  }

  /**
   * Builds (or rebuilds) the `THREE.BatchedMesh` from an array of `StaticBlockSpec` definitions.
   */
  public build(specs: readonly StaticBlockSpec[]): THREE.BatchedMesh {
    this.disposeMeshOnly();

    if (!this.textureSet || !this.material) {
      this.textureSet = createProceduralPbrTextureSet({
        size: 128,
        baseRgb: [148, 158, 172],
        accentRgb: [86, 94, 108],
        roughness: 0.74,
        metalness: 0.08,
        gridCells: 4,
        bumpStrength: 1.5,
        seed: 909,
      });

      // True triplanar world-space mapping using unperturbed `normalWorldGeometry` (cycle-free)
      // with Mikkelsen (2020 §4.4) surface-gradient triplanar normal perturbation and
      // TAA/TAAU mip-scale gradient propagation when active in pass context.
      const texSet = this.textureSet;
      const ArchTriplanarStruct = struct(
        { albedo: 'vec4', orm: 'vec4', viewNormal: 'vec3' },
        'StaticArchTriplanarPbr',
      );
      const evalTriplanarOnce = (
        Fn((builder: NodeBuilder) => {
          const ctx = (
            builder as unknown as {
              context?: Record<string, Node<'float'> | undefined>;
            }
          )?.context;
          const mipScale = ctx?.taaMipScale;
          const dataMipScale = ctx?.taaDataMipScale ?? mipScale;

          const nW = normalWorldGeometry.normalize();
          const triWeightsRaw = abs(nW).pow(float(4.0));
          const triWeights = triWeightsRaw.div(
            triWeightsRaw.x.add(triWeightsRaw.y).add(triWeightsRaw.z).max(float(1e-4)),
          );
          const uvX = positionWorld.zy.mul(float(0.25));
          const uvY = positionWorld.xz.mul(float(0.25));
          const uvZ = positionWorld.xy.mul(float(0.25));

          let albedoSample: Node<'vec4'>;
          let ormSample: Node<'vec4'>;
          let nTsX: Node<'vec3'>;
          let nTsY: Node<'vec3'>;
          let nTsZ: Node<'vec3'>;

          if (mipScale || dataMipScale) {
            const dxX = dFdx(uvX).toConst();
            const dyX = dFdy(uvX).toConst();
            const dxY = dFdx(uvY).toConst();
            const dyY = dFdy(uvY).toConst();
            const dxZ = dFdx(uvZ).toConst();
            const dyZ = dFdy(uvZ).toConst();

            const cScale = mipScale ?? float(1.0);
            const dScale = dataMipScale ?? float(1.0);

            albedoSample = texture(texSet.albedoMap, uvX)
              .grad(dxX.mul(cScale), dyX.mul(cScale))
              .mul(triWeights.x)
              .add(texture(texSet.albedoMap, uvY).grad(dxY.mul(cScale), dyY.mul(cScale)).mul(triWeights.y))
              .add(texture(texSet.albedoMap, uvZ).grad(dxZ.mul(cScale), dyZ.mul(cScale)).mul(triWeights.z));
            ormSample = texture(texSet.ormMap, uvX)
              .grad(dxX.mul(dScale), dyX.mul(dScale))
              .mul(triWeights.x)
              .add(texture(texSet.ormMap, uvY).grad(dxY.mul(dScale), dyY.mul(dScale)).mul(triWeights.y))
              .add(texture(texSet.ormMap, uvZ).grad(dxZ.mul(dScale), dyZ.mul(dScale)).mul(triWeights.z));
            nTsX = texture(texSet.normalMap, uvX).grad(dxX.mul(dScale), dyX.mul(dScale)).xyz.mul(2.0).sub(1.0);
            nTsY = texture(texSet.normalMap, uvY).grad(dxY.mul(dScale), dyY.mul(dScale)).xyz.mul(2.0).sub(1.0);
            nTsZ = texture(texSet.normalMap, uvZ).grad(dxZ.mul(dScale), dyZ.mul(dScale)).xyz.mul(2.0).sub(1.0);
          } else {
            albedoSample = texture(texSet.albedoMap, uvX)
              .mul(triWeights.x)
              .add(texture(texSet.albedoMap, uvY).mul(triWeights.y))
              .add(texture(texSet.albedoMap, uvZ).mul(triWeights.z));
            ormSample = texture(texSet.ormMap, uvX)
              .mul(triWeights.x)
              .add(texture(texSet.ormMap, uvY).mul(triWeights.y))
              .add(texture(texSet.ormMap, uvZ).mul(triWeights.z));
            nTsX = texture(texSet.normalMap, uvX).xyz.mul(2.0).sub(1.0);
            nTsY = texture(texSet.normalMap, uvY).xyz.mul(2.0).sub(1.0);
            nTsZ = texture(texSet.normalMap, uvZ).xyz.mul(2.0).sub(1.0);
          }

          // Surface-gradient derivatives `(-nx/nz, -ny/nz)` from each triplanar tangent-space normal sample
          const dX = nTsX.xy.negate().div(nTsX.z.max(float(0.05)));
          const dY = nTsY.xy.negate().div(nTsY.z.max(float(0.05)));
          const dZ = nTsZ.xy.negate().div(nTsZ.z.max(float(0.05)));

          const volGrad = vec3(
            triWeights.y.mul(dY.x).add(triWeights.z.mul(dZ.x)),
            triWeights.x.mul(dX.y).add(triWeights.z.mul(dZ.y)),
            triWeights.x.mul(dX.x).add(triWeights.y.mul(dY.y)),
          );
          const surfGrad = volGrad.sub(nW.mul(dot(nW, volGrad)));
          const perturbedWorldNormal = nW.sub(surfGrad.mul(float(0.65))).normalize();
          const perturbedViewNormal = cameraViewMatrix
            .mul(vec4(perturbedWorldNormal, float(0.0)))
            .xyz.normalize();

          return (ArchTriplanarStruct as unknown as (fields: {
            albedo: Node<'vec4'>;
            orm: Node<'vec4'>;
            viewNormal: Node<'vec3'>;
          }) => Node)({
            albedo: albedoSample,
            orm: ormSample,
            viewNormal: perturbedViewNormal,
          });
        }) as unknown as {
          once: () => () => Node & { toVar: (name?: string) => Node };
        }
      )
        .once()()
        .toVar('staticArchTriplanarPbr');

      const albedoSample = evalTriplanarOnce.get('albedo') as unknown as Node<'vec4'>;
      const ormSample = evalTriplanarOnce.get('orm') as unknown as Node<'vec4'>;
      const perturbedViewNormal = evalTriplanarOnce.get('viewNormal') as unknown as Node<'vec3'>;

      this.material = new MeshStandardNodeMaterial({
        name: 'StaticArchitectureBatchedPBR',
      });
      this.material.colorNode = albedoSample;
      this.material.normalNode = perturbedViewNormal;
      this.material.aoNode = ormSample.r;
      this.material.roughnessNode = applyGeometricSpecularAA(
        ormSample.g,
      ) as unknown as typeof this.material.roughnessNode;
      this.material.metalnessNode = ormSample.b;
      if (this.clusteredLighting) {
        this.clusteredLighting.applyDecalsToNodeMaterial(this.material);
      }
      if (this.sh9Probes) {
        this.sh9Probes.applyToNodeMaterial(this.material);
      }
    }

    const unitBox = new THREE.BoxGeometry(2, 2, 2); // halfExtents = [1, 1, 1] -> scale = halfExtents
    const unitCylinder = new THREE.CylinderGeometry(1, 1, 2, 16); // radius = 1, halfHeight = 1

    const maxInstances = Math.max(32, specs.length + 16);
    const maxVertices =
      (unitBox.getAttribute('position')?.count ?? 24) +
      (unitCylinder.getAttribute('position')?.count ?? 68) +
      128;
    const maxIndices =
      (unitBox.getIndex()?.count ?? 36) +
      (unitCylinder.getIndex()?.count ?? 192) +
      256;

    const batch = new THREE.BatchedMesh(
      maxInstances,
      maxVertices,
      maxIndices,
      this.material,
    );
    batch.name = 'StaticArchitectureBatchedMesh';
    batch.perObjectFrustumCulled = true;
    batch.sortObjects = true;
    batch.castShadow = true;
    batch.receiveShadow = true;
    // Stay on layer 0 for scenePass/CSM while opting into layer 1 for static-first Hi-Z Pass 2a.
    batch.layers.enable(0);
    batch.layers.enable(STATIC_OCCLUDER_LAYER);

    const boxGeomId = batch.addGeometry(unitBox);
    const cylGeomId = batch.addGeometry(unitCylinder);

    unitBox.dispose();
    unitCylinder.dispose();

    this.blockSpecs = [...specs];

    for (let i = 0; i < specs.length; i++) {
      const spec = specs[i]!;
      const geomId = spec.shape === 'cylinder' ? cylGeomId : boxGeomId;
      const instId = batch.addInstance(geomId);

      this.scratchPos.set(spec.position[0], spec.position[1], spec.position[2]);
      if (spec.rotationQuat) {
        this.scratchQuat.set(
          spec.rotationQuat[0],
          spec.rotationQuat[1],
          spec.rotationQuat[2],
          spec.rotationQuat[3],
        );
      } else {
        this.scratchQuat.identity();
      }
      this.scratchScale.set(
        spec.halfExtents[0],
        spec.halfExtents[1],
        spec.halfExtents[2],
      );
      this.scratchMat.compose(this.scratchPos, this.scratchQuat, this.scratchScale);
      batch.setMatrixAt(instId, this.scratchMat);

      this.scratchColor.setHex(spec.color ?? 0x94a3b8);
      batch.setColorAt(instId, this.scratchColor);
    }

    batch.computeBoundingBox();
    batch.computeBoundingSphere();

    this.batchedMesh = batch;
    return batch;
  }

  /**
   * Builds static architecture directly from a packed Wasm `StaticBoxColliderDesc` table
   * (`STATIC_BOX_COLLIDER_DESC_FLOATS = 8`: `[cx, cy, cz, hx, hy, hz, material_tag, acoustic_absorption]`).
   */
  public buildFromWasmBoxes(
    wasmMemory: WebAssembly.Memory,
    byteOffset: number,
    boxCount: number,
    strideFloats: number = STATIC_BOX_COLLIDER_DESC_FLOATS,
    skipIndices?: ReadonlySet<number>,
  ): THREE.BatchedMesh {
    const view = new Float32Array(wasmMemory.buffer, byteOffset, boxCount * strideFloats);
    const specs: StaticBlockSpec[] = [];
    for (let i = 0; i < boxCount; i++) {
      if (skipIndices?.has(i)) continue;
      const b = i * strideFloats;
      const cx = view[b] ?? 0;
      const cy = view[b + 1] ?? 0;
      const cz = view[b + 2] ?? 0;
      const hx = view[b + 3] ?? 1;
      const hy = view[b + 4] ?? 1;
      const hz = view[b + 5] ?? 1;
      const matTag = strideFloats >= 7 ? Math.round(view[b + 6] ?? -1) : -1;

      if (matTag === STATIC_MAT_FLOOR || (matTag < 0 && hx >= 50 && hz >= 50)) {
        specs.push({
          id: `wasm-static-floor-${i}`,
          kind: 'ground',
          shape: 'box',
          position: [cx, cy, cz],
          halfExtents: [hx, hy, hz],
          color: 0x3b4252,
        });
      } else if (matTag === STATIC_MAT_PILLAR || (matTag < 0 && hy > hx * 1.8)) {
        const isInnerRing = hx <= 1.25 && hz <= 1.25;
        specs.push({
          id: `wasm-static-pillar-${i}`,
          kind: 'pillar',
          shape: isInnerRing ? 'cylinder' : 'box',
          position: [cx, cy, cz],
          halfExtents: [hx, hy, hz],
          color: isInnerRing ? 0x81a1c1 : 0x64748b,
        });
      } else if (matTag === STATIC_MAT_OCCLUSION_WALL) {
        const isRoof = hy <= 0.5 && hx > 4.0 && hz > 4.0;
        const isDoorWall = !isRoof && cz > -25.0;
        const isLintel = isDoorWall && cy > 3.5;
        specs.push({
          id: `wasm-static-chamber-${i}`,
          kind: isRoof ? 'roof' : 'wall',
          shape: 'box',
          position: [cx, cy, cz],
          halfExtents: [hx, hy, hz],
          color: isRoof ? 0x475569 : isLintel ? 0xe2e8f0 : isDoorWall ? 0xcbd5e1 : 0x94a3b8,
        });
      } else if (matTag === STATIC_MAT_DOOR) {
        specs.push({
          id: `wasm-static-door-${i}`,
          kind: 'wall',
          shape: 'box',
          position: [cx, cy, cz],
          halfExtents: [hx, hy, hz],
          color: 0xd97706,
        });
      } else if (matTag === STATIC_MAT_COVER) {
        specs.push({
          id: `wasm-static-cover-${i}`,
          kind: 'pillar',
          shape: 'box',
          position: [cx, cy, cz],
          halfExtents: [hx, hy, hz],
          color: 0x4c566a,
        });
      } else if (matTag === STATIC_MAT_HALL) {
        specs.push({
          id: `wasm-static-hall-${i}`,
          kind: 'wall',
          shape: 'box',
          position: [cx, cy, cz],
          halfExtents: [hx, hy, hz],
          color: 0x64748b,
        });
      } else {
        specs.push({
          id: `wasm-static-${i}`,
          kind: 'wall',
          shape: 'box',
          position: [cx, cy, cz],
          halfExtents: [hx, hy, hz],
          color: 0x94a3b8,
        });
      }
    }
    return this.build(specs);
  }

  private disposeMeshOnly(): void {
    if (this.batchedMesh) {
      this.batchedMesh.parent?.remove(this.batchedMesh);
      this.batchedMesh.dispose();
      this.batchedMesh = null;
    }
  }

  public dispose(): void {
    this.disposeMeshOnly();
    if (this.material) {
      this.material.dispose();
      this.material = null;
    }
    if (this.textureSet) {
      this.textureSet.dispose();
      this.textureSet = null;
    }
    this.blockSpecs = [];
  }
}

/**
 * Helper creating the indexed `BoxGeometry` and PBR spec for a dynamic sliding/breaching door cohort
 * driven by `RenderInstanceRecord` (kept out of the static `BatchedMesh` via `skipIndices`).
 */
export function createDynamicDoorCohortPreset(
  width = 3.2,
  height = 3.8,
  depth = 0.6,
): { geometry: THREE.BoxGeometry; material: PbrMaterialSpec } {
  const geometry = new THREE.BoxGeometry(width, height, depth);
  geometry.name = 'DynamicVaultDoorGeom';
  return {
    geometry,
    material: {
      name: 'DynamicVaultDoorPBR',
      color: 0x64748b,
      emissive: 0xf59e0b,
      emissiveIntensity: 0.35,
      roughness: 0.35,
      metalness: 0.78,
      castShadow: true,
      receiveShadow: true,
    },
  };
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

function appendOrientedBoxWireframe(
  positions: number[],
  colors: number[],
  cx: number,
  cy: number,
  cz: number,
  hx: number,
  hy: number,
  hz: number,
  qx: number,
  qy: number,
  qz: number,
  qw: number,
  r: number,
  g: number,
  b: number,
): void {
  const quat = new THREE.Quaternion(qx, qy, qz, qw);
  if (quat.lengthSq() < 1e-8) quat.identity();
  else quat.normalize();

  const pts: THREE.Vector3[] = new Array(8);
  for (let i = 0; i < 8; i++) {
    const c = BOX_CORNERS[i]!;
    const v = new THREE.Vector3(c[0] * hx, c[1] * hy, c[2] * hz).applyQuaternion(quat);
    v.x += cx;
    v.y += cy;
    v.z += cz;
    pts[i] = v;
  }

  for (let e = 0; e < 12; e++) {
    const [aIdx, bIdx] = BOX_EDGES[e]!;
    const pa = pts[aIdx]!;
    const pb = pts[bIdx]!;
    positions.push(pa.x, pa.y, pa.z, pb.x, pb.y, pb.z);
    colors.push(r, g, b, r, g, b);
  }
}

function colorForGcolShapeFlags(flags: number): [number, number, number] {
  if ((flags & GCOL_SHAPE_FLAG_SENSOR) !== 0) return [0.98, 0.8, 0.08]; // yellow
  if ((flags & GCOL_SHAPE_FLAG_TOGGLEABLE) !== 0) return [0.98, 0.45, 0.09]; // orange
  const phys = (flags & GCOL_SHAPE_FLAG_PHYS) !== 0;
  const acoustic = (flags & GCOL_SHAPE_FLAG_ACOUSTIC) !== 0;
  if (phys && acoustic) return [0.22, 0.74, 0.97]; // cyan
  if (phys) return [0.29, 0.87, 0.5]; // green
  if (acoustic) return [0.38, 0.65, 0.98]; // blue
  return [0.7, 0.75, 0.82];
}

/**
 * Single-draw-call wireframe collision debug overlay (`?debug=collision`) supporting both
 * `GCOL v1` binary blobs and Wasm `StaticBoxColliderDesc` arrays.
 */
export class CollisionDebugOverlay {
  private readonly lineSegments: THREE.LineSegments<THREE.BufferGeometry, THREE.LineBasicMaterial>;
  private readonly geometry: THREE.BufferGeometry;
  private readonly material: THREE.LineBasicMaterial;
  private visible = false;
  private segmentCount = 0;

  constructor() {
    this.geometry = new THREE.BufferGeometry();
    this.material = new THREE.LineBasicMaterial({
      vertexColors: true,
      transparent: true,
      opacity: 0.9,
      depthTest: true,
    });
    this.lineSegments = new THREE.LineSegments(this.geometry, this.material);
    this.lineSegments.name = 'CollisionDebugWireframes';
    this.lineSegments.visible = false;
    this.lineSegments.frustumCulled = false;
    this.lineSegments.renderOrder = 12;
  }

  public get object3d(): THREE.LineSegments {
    return this.lineSegments;
  }

  public get lineSegmentCount(): number {
    return this.segmentCount;
  }

  public isVisible(): boolean {
    return this.visible;
  }

  public setVisible(visible: boolean): void {
    this.visible = visible;
    this.lineSegments.visible = visible && this.segmentCount > 0;
  }

  private setLineBuffers(positions: number[], colors: number[]): void {
    this.geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    this.geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    this.geometry.computeBoundingSphere();
    this.segmentCount = positions.length / 6;
    this.lineSegments.visible = this.visible && this.segmentCount > 0;
  }

  /** Builds debug wireframes from Wasm `StaticBoxColliderDesc` rows (`8 * f32`). */
  public buildFromWasmBoxes(
    wasmMemory: WebAssembly.Memory,
    byteOffset: number,
    boxCount: number,
    strideFloats: number = STATIC_BOX_COLLIDER_DESC_FLOATS,
  ): number {
    const view = new Float32Array(wasmMemory.buffer, byteOffset, boxCount * strideFloats);
    const positions: number[] = [];
    const colors: number[] = [];

    for (let i = 0; i < boxCount; i++) {
      const b = i * strideFloats;
      const matTag = strideFloats >= 7 ? Math.round(view[b + 6] ?? -1) : -1;
      let rgb: [number, number, number] = [0.22, 0.74, 0.97];
      if (matTag === STATIC_MAT_DOOR) rgb = [0.98, 0.45, 0.09];
      else if (matTag === STATIC_MAT_COVER) rgb = [0.29, 0.87, 0.5];
      else if (matTag === STATIC_MAT_FLOOR) rgb = [0.4, 0.45, 0.55];
      appendOrientedBoxWireframe(
        positions,
        colors,
        view[b] ?? 0,
        view[b + 1] ?? 0,
        view[b + 2] ?? 0,
        view[b + 3] ?? 1,
        view[b + 4] ?? 1,
        view[b + 5] ?? 1,
        0,
        0,
        0,
        1,
        rgb[0],
        rgb[1],
        rgb[2],
      );
    }

    this.setLineBuffers(positions, colors);
    return this.segmentCount;
  }

  /** Parses a `GCOL v1` collision blob using `@gerry-engine/abi` offsets and builds wireframes. */
  public buildFromGcolBlob(bytes: Uint8Array): number {
    if (bytes.byteLength < GCOL_HEADER_BYTES) {
      throw new RangeError('GCOL blob smaller than 64-byte header');
    }
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const magic = dv.getUint32(GCOL_HEADER_BYTE_OFFSETS.magic, true);
    if (magic !== GCOL_MAGIC) {
      throw new Error(
        `Invalid GCOL magic: expected 0x${GCOL_MAGIC.toString(16)}, got 0x${magic.toString(16)}`,
      );
    }

    const sectionCount = dv.getUint16(GCOL_HEADER_BYTE_OFFSETS.sectionCount, true);
    const headerBytes = dv.getUint16(GCOL_HEADER_BYTE_OFFSETS.headerBytes, true);

    let shapesSecOffset = 0;
    let shapesCount = 0;
    let boxesSecOffset = 0;
    let boxesCount = 0;
    let vertsSecOffset = 0;
    let vertsCount = 0;
    let idxSecOffset = 0;
    let idxCount = 0;

    for (let s = 0; s < sectionCount; s++) {
      const off = headerBytes + s * GCOL_SECTION_ENTRY_BYTES;
      if (off + GCOL_SECTION_ENTRY_BYTES > bytes.byteLength) break;
      const tag = dv.getUint32(off + GCOL_SECTION_ENTRY_BYTE_OFFSETS.tag, true);
      const secOff = dv.getUint32(off + GCOL_SECTION_ENTRY_BYTE_OFFSETS.offset, true);
      const secCount = dv.getUint32(off + GCOL_SECTION_ENTRY_BYTE_OFFSETS.count, true);
      if (tag === GcolSectionTag.Shap) {
        shapesSecOffset = secOff;
        shapesCount = secCount;
      } else if (tag === GcolSectionTag.Boxs) {
        boxesSecOffset = secOff;
        boxesCount = secCount;
      } else if (tag === GcolSectionTag.Vert) {
        vertsSecOffset = secOff;
        vertsCount = secCount;
      } else if (tag === GcolSectionTag.Indx) {
        idxSecOffset = secOff;
        idxCount = secCount;
      }
    }

    const positions: number[] = [];
    const colors: number[] = [];

    for (let i = 0; i < shapesCount; i++) {
      const so = shapesSecOffset + i * GCOL_SHAPE_BYTES;
      if (so + GCOL_SHAPE_BYTES > bytes.byteLength) break;
      const kind = dv.getUint8(so + GCOL_SHAPE_BYTE_OFFSETS.kind);
      const flags = dv.getUint16(so + GCOL_SHAPE_BYTE_OFFSETS.flags, true);
      const boxRef = dv.getUint32(so + GCOL_SHAPE_BYTE_OFFSETS.boxRef, true);
      const [r, g, b] = colorForGcolShapeFlags(flags);

      if (kind === GcolShapeKind.Box && boxRef !== GCOL_NO_BOX_REF && boxRef < boxesCount) {
        const bo = boxesSecOffset + boxRef * 48;
        appendOrientedBoxWireframe(
          positions,
          colors,
          dv.getFloat32(bo + GCOL_BOX_BYTE_OFFSETS.center, true),
          dv.getFloat32(bo + GCOL_BOX_BYTE_OFFSETS.center + 4, true),
          dv.getFloat32(bo + GCOL_BOX_BYTE_OFFSETS.center + 8, true),
          dv.getFloat32(bo + GCOL_BOX_BYTE_OFFSETS.halfExtents, true),
          dv.getFloat32(bo + GCOL_BOX_BYTE_OFFSETS.halfExtents + 4, true),
          dv.getFloat32(bo + GCOL_BOX_BYTE_OFFSETS.halfExtents + 8, true),
          dv.getFloat32(bo + GCOL_BOX_BYTE_OFFSETS.quatXyzw, true),
          dv.getFloat32(bo + GCOL_BOX_BYTE_OFFSETS.quatXyzw + 4, true),
          dv.getFloat32(bo + GCOL_BOX_BYTE_OFFSETS.quatXyzw + 8, true),
          dv.getFloat32(bo + GCOL_BOX_BYTE_OFFSETS.quatXyzw + 12, true),
          r,
          g,
          b,
        );
      } else if (kind === GcolShapeKind.Trimesh && idxCount > 0 && vertsCount > 0) {
        const vertFirst = dv.getUint32(so + GCOL_SHAPE_BYTE_OFFSETS.vertFirst, true);
        const idxFirst = dv.getUint32(so + GCOL_SHAPE_BYTE_OFFSETS.idxFirst, true);
        const iCount = dv.getUint32(so + GCOL_SHAPE_BYTE_OFFSETS.idxCount, true);
        for (let t = 0; t + 2 < iCount; t += 3) {
          const i0 = vertFirst + dv.getUint32(idxSecOffset + (idxFirst + t) * 4, true);
          const i1 = vertFirst + dv.getUint32(idxSecOffset + (idxFirst + t + 1) * 4, true);
          const i2 = vertFirst + dv.getUint32(idxSecOffset + (idxFirst + t + 2) * 4, true);
          const vo0 = vertsSecOffset + i0 * 12;
          const vo1 = vertsSecOffset + i1 * 12;
          const vo2 = vertsSecOffset + i2 * 12;
          const x0 = dv.getFloat32(vo0, true);
          const y0 = dv.getFloat32(vo0 + 4, true);
          const z0 = dv.getFloat32(vo0 + 8, true);
          const x1 = dv.getFloat32(vo1, true);
          const y1 = dv.getFloat32(vo1 + 4, true);
          const z1 = dv.getFloat32(vo1 + 8, true);
          const x2 = dv.getFloat32(vo2, true);
          const y2 = dv.getFloat32(vo2 + 4, true);
          const z2 = dv.getFloat32(vo2 + 8, true);
          positions.push(x0, y0, z0, x1, y1, z1, x1, y1, z1, x2, y2, z2, x2, y2, z2, x0, y0, z0);
          colors.push(r, g, b, r, g, b, r, g, b, r, g, b, r, g, b, r, g, b);
        }
      } else {
        const minX = dv.getFloat32(so + GCOL_SHAPE_BYTE_OFFSETS.aabbMin, true);
        const minY = dv.getFloat32(so + GCOL_SHAPE_BYTE_OFFSETS.aabbMin + 4, true);
        const minZ = dv.getFloat32(so + GCOL_SHAPE_BYTE_OFFSETS.aabbMin + 8, true);
        const maxX = dv.getFloat32(so + GCOL_SHAPE_BYTE_OFFSETS.aabbMax, true);
        const maxY = dv.getFloat32(so + GCOL_SHAPE_BYTE_OFFSETS.aabbMax + 4, true);
        const maxZ = dv.getFloat32(so + GCOL_SHAPE_BYTE_OFFSETS.aabbMax + 8, true);
        appendOrientedBoxWireframe(
          positions,
          colors,
          (minX + maxX) * 0.5,
          (minY + maxY) * 0.5,
          (minZ + maxZ) * 0.5,
          Math.max(0.01, (maxX - minX) * 0.5),
          Math.max(0.01, (maxY - minY) * 0.5),
          Math.max(0.01, (maxZ - minZ) * 0.5),
          0,
          0,
          0,
          1,
          r,
          g,
          b,
        );
      }
    }

    this.setLineBuffers(positions, colors);
    return this.segmentCount;
  }

  public dispose(): void {
    this.lineSegments.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
  }
}
