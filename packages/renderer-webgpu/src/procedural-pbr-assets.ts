import * as THREE from 'three';
import type { PbrMaterialSpec } from './types.js';

export interface ProceduralPbrTextureSet {
  readonly albedoMap: THREE.DataTexture;
  readonly normalMap: THREE.DataTexture;
  readonly ormMap: THREE.DataTexture;
  dispose(): void;
}

/** Deterministic zero-alloc 32-bit xorshift hash for procedural surface micro-detail. */
function hash2d(x: number, y: number, seed: number): number {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v | 0;
}

/**
 * Generates a self-contained PBR texture triplet (Albedo sRGB, Tangent-Space Normal, Packed ORM
 * `R=AO, G=Roughness, B=Metalness`) using pure `Uint8Array` `DataTexture` buffers.
 * Works identically in Node.js Vitest, Dedicated Web Workers (`OffscreenCanvas`), and Main Thread.
 */
export function createProceduralPbrTextureSet(options: {
  size?: number;
  baseRgb: readonly [number, number, number];
  accentRgb?: readonly [number, number, number];
  roughness: number;
  metalness: number;
  gridCells?: number;
  bumpStrength?: number;
  seed?: number;
}): ProceduralPbrTextureSet {
  const size = options.size ?? 128;
  const pixels = size * size;
  const albedoData = new Uint8Array(pixels * 4);
  const normalData = new Uint8Array(pixels * 4);
  const ormData = new Uint8Array(pixels * 4);
  const heightField = new Float32Array(pixels);

  const seed = options.seed ?? 1337;
  const gridCells = options.gridCells ?? 4;
  const cellSpan = Math.max(4, Math.floor(size / gridCells));
  const accent = options.accentRgb ?? [
    Math.max(0, options.baseRgb[0] - 28),
    Math.max(0, options.baseRgb[1] - 28),
    Math.max(0, options.baseRgb[2] - 28),
  ];

  for (let y = 0; y < size; y++) {
    const gy = y % cellSpan;
    const isGrooveY = gy === 0 || gy === cellSpan - 1;
    for (let x = 0; x < size; x++) {
      const gx = x % cellSpan;
      const isGroove = isGrooveY || gx === 0 || gx === cellSpan - 1;
      const idx = y * size + x;
      const grain = hash2d(x, y, seed) * 2 - 1;
      const streak = hash2d(x >> 2, y, seed ^ 0x9e37) * 2 - 1;

      const h = (isGroove ? -0.65 : 0.15) + grain * 0.18 + streak * 0.12;
      heightField[idx] = h;

      const p4 = idx << 2;
      const c = isGroove ? accent : options.baseRgb;
      const delta = Math.round(grain * 10 + streak * 6);
      albedoData[p4] = clampByte(c[0] + delta);
      albedoData[p4 + 1] = clampByte(c[1] + delta);
      albedoData[p4 + 2] = clampByte(c[2] + delta);
      albedoData[p4 + 3] = 255;

      const ao = isGroove ? 165 : clampByte(242 + grain * 12);
      const rough = clampByte((options.roughness + (isGroove ? 0.12 : grain * 0.05)) * 255);
      const metal = clampByte(options.metalness * (isGroove ? 0.75 : 1.0) * 255);
      ormData[p4] = ao;
      ormData[p4 + 1] = rough;
      ormData[p4 + 2] = metal;
      ormData[p4 + 3] = 255;
    }
  }

  // Sobel-like central difference height -> tangent-space normal map (POT & non-POT safe)
  const bump = options.bumpStrength ?? 1.75;
  for (let y = 0; y < size; y++) {
    const ym = ((y - 1 + size) % size) * size;
    const yp = ((y + 1) % size) * size;
    const yc = y * size;
    for (let x = 0; x < size; x++) {
      const xm = (x - 1 + size) % size;
      const xp = (x + 1) % size;
      const dX = ((heightField[yc + xp] ?? 0) - (heightField[yc + xm] ?? 0)) * bump;
      const dY = ((heightField[yp + x] ?? 0) - (heightField[ym + x] ?? 0)) * bump;

      let nx = -dX;
      let ny = -dY;
      let nz = 1.0;
      const invLen = 1.0 / Math.hypot(nx, ny, nz);
      nx *= invLen;
      ny *= invLen;
      nz *= invLen;

      const p4 = (yc + x) << 2;
      normalData[p4] = clampByte((nx * 0.5 + 0.5) * 255);
      normalData[p4 + 1] = clampByte((ny * 0.5 + 0.5) * 255);
      normalData[p4 + 2] = clampByte((nz * 0.5 + 0.5) * 255);
      normalData[p4 + 3] = 255;
    }
  }

  const configureTex = (
    data: Uint8Array,
    colorSpace: THREE.ColorSpace,
    name: string,
  ): THREE.DataTexture => {
    const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
    tex.name = name;
    tex.colorSpace = colorSpace;
    tex.wrapS = THREE.RepeatWrapping;
    tex.wrapT = THREE.RepeatWrapping;
    tex.minFilter = THREE.LinearMipmapLinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = true;
    tex.needsUpdate = true;
    return tex;
  };

  const albedoMap = configureTex(albedoData, THREE.SRGBColorSpace, `ProcAlbedo_${seed}`);
  const normalMap = configureTex(normalData, THREE.NoColorSpace, `ProcNormal_${seed}`);
  const ormMap = configureTex(ormData, THREE.NoColorSpace, `ProcORM_${seed}`);

  return {
    albedoMap,
    normalMap,
    ormMap,
    dispose() {
      albedoMap.dispose();
      normalMap.dispose();
      ormMap.dispose();
    },
  };
}

/**
 * Generates a self-contained `64x64` procedural mip-tail fallback texture (<16 KB VRAM)
 * used while high-resolution KTX2 assets stream asynchronously.
 */
export function createFallbackMipTailTexture(): THREE.DataTexture {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const checker = ((x >> 3) ^ (y >> 3)) & 1;
      const v = checker ? 196 : 164;
      const o = (y * size + x) << 2;
      data[o] = v;
      data[o + 1] = v;
      data[o + 2] = v + 8;
      data[o + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat, THREE.UnsignedByteType);
  tex.name = 'ResidentMipTailFallback64';
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Generates a procedural equirectangular studio-sky `HalfFloatType` (`rgba16float`) environment
 * texture suitable for `PMREMGenerator.fromEquirectangular()` with zero external `.hdr` fetch.
 * Uses `HalfFloatType` (universally filterable in WebGPU & WebGL 2 core, avoiding optional
 * `float32-filterable` / `OES_texture_float_linear` failures).
 */
export function createProceduralEnvironmentTexture(
  width = 128,
  height = 64,
): THREE.DataTexture {
  const data = new Uint16Array(width * height * 4);
  const oneHalf = THREE.DataUtils.toHalfFloat(1.0);
  for (let y = 0; y < height; y++) {
    // v = 0 bottom, 1 top
    const v = y / Math.max(1, height - 1);
    const phi = (v - 0.5) * Math.PI; // -pi/2 .. +pi/2
    const sinPhi = Math.sin(phi);

    for (let x = 0; x < width; x++) {
      const u = x / width;
      const theta = u * Math.PI * 2;
      const dirX = Math.cos(phi) * Math.cos(theta);
      const dirY = sinPhi;
      const dirZ = Math.cos(phi) * Math.sin(theta);

      // Sun lobe around normalized (0.45, 0.78, 0.43)
      const sunDot = Math.max(0, dirX * 0.45 + dirY * 0.78 + dirZ * 0.43);
      const sunBoost = Math.pow(sunDot, 32) * 6.0 + Math.pow(sunDot, 6) * 0.65;

      let r: number;
      let g: number;
      let b: number;
      if (dirY >= 0) {
        const t = Math.pow(dirY, 0.6);
        r = 0.24 * (1 - t) + 0.14 * t + sunBoost * 1.05;
        g = 0.30 * (1 - t) + 0.26 * t + sunBoost * 0.98;
        b = 0.38 * (1 - t) + 0.52 * t + sunBoost * 0.88;
      } else {
        const gnd = Math.min(1, -dirY * 2.0);
        r = 0.14 * (1 - gnd) + 0.06 * gnd;
        g = 0.15 * (1 - gnd) + 0.07 * gnd;
        b = 0.17 * (1 - gnd) + 0.08 * gnd;
      }

      const idx = (y * width + x) << 2;
      data[idx] = THREE.DataUtils.toHalfFloat(r);
      data[idx + 1] = THREE.DataUtils.toHalfFloat(g);
      data[idx + 2] = THREE.DataUtils.toHalfFloat(b);
      data[idx + 3] = oneHalf;
    }
  }

  const envTex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat, THREE.HalfFloatType);
  envTex.name = 'ProceduralSkyIBL';
  envTex.mapping = THREE.EquirectangularReflectionMapping;
  envTex.colorSpace = THREE.LinearSRGBColorSpace;
  envTex.minFilter = THREE.LinearFilter;
  envTex.magFilter = THREE.LinearFilter;
  envTex.needsUpdate = true;
  return envTex;
}

/**
 * Canonical procedural PBR archetype catalog (`mesh_id` `0..7` & `material_id` `0..7` with
 * automatic deterministic synthesis for any `id >= 8` emitted by `sim-physics`).
 */
export class ProceduralPbrAssetCatalog {
  private readonly geometries = new Map<number, THREE.BufferGeometry>();
  private readonly ownedGeometries = new Set<THREE.BufferGeometry>();
  private readonly materialSpecs = new Map<number, PbrMaterialSpec>();
  private readonly ownedTextures: ProceduralPbrTextureSet[] = [];

  constructor(textureSize = 128) {
    this.initDefaultGeometries();
    this.initDefaultMaterials(textureSize);
  }

  private initDefaultGeometries(): void {
    const finalize = (geom: THREE.BufferGeometry, name: string): THREE.BufferGeometry => {
      geom.name = name;
      if (!geom.getAttribute('normal')) {
        geom.computeVertexNormals();
      }
      if (geom.getIndex() && geom.getAttribute('uv') && geom.getAttribute('normal')) {
        geom.computeTangents();
      }
      geom.computeBoundingBox();
      geom.computeBoundingSphere();
      this.ownedGeometries.add(geom);
      return geom;
    };

    this.geometries.set(0, finalize(new THREE.BoxGeometry(1, 1, 1), 'Mesh0_RigidCrate'));
    this.geometries.set(1, finalize(new THREE.IcosahedronGeometry(0.5, 1), 'Mesh1_BallisticSphere'));
    this.geometries.set(2, finalize(new THREE.CapsuleGeometry(0.35, 0.7, 4, 10), 'Mesh2_CrowdCapsule'));
    this.geometries.set(3, finalize(new THREE.CylinderGeometry(0.45, 0.45, 1.0, 12), 'Mesh3_CylinderCore'));
    this.geometries.set(4, finalize(new THREE.OctahedronGeometry(0.55, 0), 'Mesh4_PickupCrystal'));
    this.geometries.set(5, finalize(new THREE.ConeGeometry(0.35, 1.0, 8), 'Mesh5_ProjectileDart'));
    this.geometries.set(6, finalize(new THREE.TorusGeometry(0.4, 0.14, 8, 16), 'Mesh6_DroneRing'));
    this.geometries.set(7, finalize(new THREE.DodecahedronGeometry(0.5, 0), 'Mesh7_DebrisRock'));
  }

  private initDefaultMaterials(texSize: number): void {
    const titanium = createProceduralPbrTextureSet({
      size: texSize,
      baseRgb: [195, 204, 214],
      roughness: 0.34,
      metalness: 0.88,
      gridCells: 4,
      seed: 101,
    });
    const polymer = createProceduralPbrTextureSet({
      size: texSize,
      baseRgb: [68, 138, 218],
      roughness: 0.52,
      metalness: 0.12,
      gridCells: 2,
      seed: 202,
    });
    const copper = createProceduralPbrTextureSet({
      size: texSize,
      baseRgb: [219, 132, 86],
      roughness: 0.28,
      metalness: 0.92,
      gridCells: 4,
      seed: 303,
    });
    const hazard = createProceduralPbrTextureSet({
      size: texSize,
      baseRgb: [232, 178, 44],
      accentRgb: [46, 48, 54],
      roughness: 0.48,
      metalness: 0.32,
      gridCells: 6,
      seed: 404,
    });
    this.ownedTextures.push(titanium, polymer, copper, hazard);

    this.materialSpecs.set(0, {
      name: 'Mat0_BrushedTitanium',
      color: 0xffffff,
      roughness: 1.0,
      metalness: 1.0,
      albedoMap: titanium.albedoMap,
      normalMap: titanium.normalMap,
      ormMap: titanium.ormMap,
    });
    this.materialSpecs.set(1, {
      name: 'Mat1_TacticalCobaltPolymer',
      color: 0xffffff,
      roughness: 1.0,
      metalness: 1.0,
      albedoMap: polymer.albedoMap,
      normalMap: polymer.normalMap,
      ormMap: polymer.ormMap,
    });
    this.materialSpecs.set(2, {
      name: 'Mat2_AnodizedCopper',
      color: 0xffffff,
      roughness: 1.0,
      metalness: 1.0,
      albedoMap: copper.albedoMap,
      normalMap: copper.normalMap,
      ormMap: copper.ormMap,
    });
    this.materialSpecs.set(3, {
      name: 'Mat3_EmissivePlasmaCyan',
      color: 0x38bdf8,
      roughness: 0.22,
      metalness: 0.1,
      emissive: 0x0ea5e9,
      emissiveIntensity: 2.4,
    });
    this.materialSpecs.set(4, {
      name: 'Mat4_HazardIndustrial',
      color: 0xffffff,
      roughness: 1.0,
      metalness: 1.0,
      albedoMap: hazard.albedoMap,
      normalMap: hazard.normalMap,
      ormMap: hazard.ormMap,
    });
    this.materialSpecs.set(5, {
      name: 'Mat5_EmeraldComposite',
      color: 0x34d399,
      roughness: 0.42,
      metalness: 0.28,
      normalMap: polymer.normalMap,
    });
    this.materialSpecs.set(6, {
      name: 'Mat6_CrimsonTracerEmissive',
      color: 0xfb7185,
      roughness: 0.25,
      metalness: 0.15,
      emissive: 0xf43f5e,
      emissiveIntensity: 2.8,
    });
    this.materialSpecs.set(7, {
      name: 'Mat7_ObsidianCarbon',
      color: 0x334155,
      roughness: 0.36,
      metalness: 0.65,
      normalMap: titanium.normalMap,
    });
  }

  public registerGeometry(meshId: number, geometry: THREE.BufferGeometry): void {
    this.geometries.set(meshId >>> 0, geometry);
  }

  public registerMaterialSpec(materialId: number, spec: PbrMaterialSpec): void {
    this.materialSpecs.set(materialId >>> 0, spec);
  }

  /** Rebinds any evicted texture stored inside registered `PbrMaterialSpec`s back to `fallbackTex`. */
  public rebindEvictedTexture(
    evictedTex: THREE.Texture,
    fallbackTex: THREE.Texture,
  ): number {
    let rebound = 0;
    for (const [id, spec] of this.materialSpecs) {
      let nextSpec = spec;
      let changed = false;
      if (spec.albedoMap === evictedTex) {
        nextSpec = { ...nextSpec, albedoMap: fallbackTex };
        changed = true;
        rebound += 1;
      }
      if (spec.normalMap === evictedTex) {
        nextSpec = { ...nextSpec, normalMap: fallbackTex };
        changed = true;
        rebound += 1;
      }
      if (spec.ormMap === evictedTex) {
        nextSpec = { ...nextSpec, ormMap: fallbackTex };
        changed = true;
        rebound += 1;
      }
      if (changed) {
        this.materialSpecs.set(id, nextSpec);
      }
    }
    return rebound;
  }

  public getOrSynthesizeGeometry(meshId: number): THREE.BufferGeometry {
    const id = meshId >>> 0;
    const existing = this.geometries.get(id);
    if (existing) return existing;
    return this.geometries.get(id & 7)!;
  }

  public getOrSynthesizeMaterialSpec(materialId: number): PbrMaterialSpec {
    const id = materialId >>> 0;
    const existing = this.materialSpecs.get(id);
    if (existing) return existing;

    // Golden-angle deterministic HSL palette for arbitrary simulation material IDs
    const hue = ((id * 137.507764) % 360) / 360;
    const color = new THREE.Color().setHSL(hue, 0.66, 0.54).getHex();
    const synthesized: PbrMaterialSpec = {
      name: `MatSynth_${id}`,
      color,
      roughness: 0.35 + ((id * 17) % 45) / 100,
      metalness: (id & 1) === 0 ? 0.72 : 0.18,
    };
    this.materialSpecs.set(id, synthesized);
    return synthesized;
  }

  public dispose(): void {
    // Only dispose catalog-owned geometries; never dispose external caller-registered geometries.
    for (const geom of this.ownedGeometries) {
      geom.dispose();
    }
    this.ownedGeometries.clear();
    this.geometries.clear();
    for (const texSet of this.ownedTextures) {
      texSet.dispose();
    }
    this.ownedTextures.length = 0;
  }
}

export interface LowPolyBulletPreset {
  readonly geometry: THREE.BufferGeometry;
  readonly material: PbrMaterialSpec;
}

/**
 * Creates an 8-triangle indexed octahedron mesh + cheap unlit emissive material
 * (`castShadow: false`, `receiveShadow: false`) for dense bullet-curtain cohorts (`5,000-10,000` rounds).
 */
export function createLowPolyBulletPreset(
  radius = 0.16,
  colorHex = 0x38bdf8,
  emissiveIntensity = 1.65,
): LowPolyBulletPreset {
  const geom = new THREE.BufferGeometry();
  geom.name = 'LowPolyBulletOctahedron';

  const r = Math.max(0.02, radius);
  const positions = new Float32Array([
    0, r, 0, // +Y top (0)
    r, 0, 0, // +X (1)
    0, 0, r, // +Z (2)
    -r, 0, 0, // -X (3)
    0, 0, -r, // -Z (4)
    0, -r, 0, // -Y bottom (5)
  ]);
  const indices = new Uint16Array([
    0, 2, 1,
    0, 1, 4,
    0, 4, 3,
    0, 3, 2,
    5, 1, 2,
    5, 4, 1,
    5, 3, 4,
    5, 2, 3,
  ]);
  geom.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geom.setIndex(new THREE.BufferAttribute(indices, 1));
  geom.computeVertexNormals();
  geom.computeBoundingSphere();

  return {
    geometry: geom,
    material: {
      name: 'LowPolyBulletEmissive',
      color: colorHex,
      emissive: colorHex,
      emissiveIntensity,
      unlit: true,
      castShadow: false,
      receiveShadow: false,
    },
  };
}
