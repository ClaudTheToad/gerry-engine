import * as THREE from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { abs, float, normalWorld, positionWorld, texture } from 'three/tsl';
import {
  createProceduralPbrTextureSet,
  type ProceduralPbrTextureSet,
} from './procedural-pbr-assets.js';
import type { StaticBlockSpec } from './types.js';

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

  private readonly scratchMat = new THREE.Matrix4();
  private readonly scratchPos = new THREE.Vector3();
  private readonly scratchQuat = new THREE.Quaternion();
  private readonly scratchScale = new THREE.Vector3();
  private readonly scratchColor = new THREE.Color();

  public get mesh(): THREE.BatchedMesh | null {
    return this.batchedMesh;
  }

  public get blocks(): readonly StaticBlockSpec[] {
    return this.blockSpecs;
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

      // True triplanar world-space mapping (2m metric grid density across X, Y, and Z faces without stretching)
      const triWeightsRaw = abs(normalWorld).pow(float(4.0));
      const triWeights = triWeightsRaw.div(
        triWeightsRaw.x.add(triWeightsRaw.y).add(triWeightsRaw.z).max(float(1e-4)),
      );
      const uvX = positionWorld.zy.mul(float(0.25));
      const uvY = positionWorld.xz.mul(float(0.25));
      const uvZ = positionWorld.xy.mul(float(0.25));

      const albedoSample = texture(this.textureSet.albedoMap, uvX)
        .mul(triWeights.x)
        .add(texture(this.textureSet.albedoMap, uvY).mul(triWeights.y))
        .add(texture(this.textureSet.albedoMap, uvZ).mul(triWeights.z));
      const ormSample = texture(this.textureSet.ormMap, uvX)
        .mul(triWeights.x)
        .add(texture(this.textureSet.ormMap, uvY).mul(triWeights.y))
        .add(texture(this.textureSet.ormMap, uvZ).mul(triWeights.z));

      this.material = new MeshStandardNodeMaterial({
        name: 'StaticArchitectureBatchedPBR',
        roughness: 0.78,
        metalness: 0.08,
      });
      this.material.colorNode = albedoSample;
      this.material.aoNode = ormSample.r;
      this.material.roughnessNode = ormSample.g;
      this.material.metalnessNode = ormSample.b;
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
   * Builds static architecture directly from a packed Wasm `f32` collider table
   * (`strideFloats >= 6`: `[cx, cy, cz, hx, hy, hz, optionalKind, optionalColorHex]`).
   */
  public buildFromWasmBoxes(
    wasmMemory: WebAssembly.Memory,
    byteOffset: number,
    boxCount: number,
    strideFloats = 8,
  ): THREE.BatchedMesh {
    const view = new Float32Array(wasmMemory.buffer, byteOffset, boxCount * strideFloats);
    const specs: StaticBlockSpec[] = [];
    for (let i = 0; i < boxCount; i++) {
      const b = i * strideFloats;
      const hy = view[b + 4] ?? 1;
      const hx = view[b + 3] ?? 1;
      const hz = view[b + 5] ?? 1;
      const isGround = hx >= 50 && hz >= 50;
      specs.push({
        id: `wasm-static-${i}`,
        kind: isGround ? 'ground' : hy > hx * 1.8 ? 'pillar' : 'wall',
        shape: 'box',
        position: [view[b] ?? 0, view[b + 1] ?? 0, view[b + 2] ?? 0],
        halfExtents: [hx, hy, hz],
        color: isGround ? 0x3b4252 : 0x8899a8,
      });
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
