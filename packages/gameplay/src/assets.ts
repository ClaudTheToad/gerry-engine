import {
  KTX2_IDENTIFIER,
  Ktx2Supercompression,
  type PbrMaterialSpec,
  buildVatClipTableArray,
  computeVatClipTableHash,
  createBranchlessAtmosphereFog,
  createProceduralEnvironmentTexture,
  createVatBindingFromAsset,
  extractCookedLodGeometries,
  loadVatKtx2DataTexture,
  parseVatMetadata,
} from '@gerry-engine/renderer-webgpu';
import type {
  LookDevPatch,
  LookFogPatch,
} from '@gerry-engine/renderer-webgpu/look';
import type { EngineGameHostContext } from '@gerry-engine/runtime';
import type * as THREE from 'three';
import {
  type DisposableHandle,
  parseColorHex,
  resolveAssetUrl,
  uploadManifestSounds,
  uploadSoundManifestEntries,
} from './asset-utils';
import {
  type SceneBundleAssetResolver,
  toExactArrayBuffer,
} from './scene-bundle';
import type {
  SceneEnvironmentSpec,
  SceneHeroArchetypeSpec,
  SceneVatArchetypeSpec,
  ShapeMaterialSpec,
  ShapeSpec,
} from './types';

export {
  type DisposableHandle,
  parseColorHex,
  resolveAssetUrl,
  uploadManifestSounds,
  uploadSoundManifestEntries,
};

const VK_FORMAT_R16G16B16A16_SFLOAT = 97;

function inferImageMimeType(url: string): string {
  const clean = url.split(/[?#]/)[0]?.toLowerCase() ?? '';
  if (clean.endsWith('.webp')) return 'image/webp';
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg';
  if (clean.endsWith('.avif')) return 'image/avif';
  return 'image/png';
}

/**
 * Constructs a real `THREE.Texture` from an `ImageBitmap` via `@gerry-engine/renderer-webgpu`'s
 * `Three` constructor chain (avoiding any direct `'three'` import in `@gerry-engine/gameplay`).
 */
export async function fetchImageTexture(
  url: string,
  srgb: boolean,
  bundle?: SceneBundleAssetResolver | null,
  parentRef?: string,
  rawRef?: string,
): Promise<THREE.Texture> {
  let blob: Blob;
  const bundledBytes =
    (rawRef ? bundle?.getBytes(rawRef, parentRef) : null) ??
    bundle?.getBytes(url, parentRef);
  if (bundledBytes) {
    blob = new Blob([toExactArrayBuffer(bundledBytes)], {
      type: inferImageMimeType(url),
    });
  } else {
    const resp = await fetch(url);
    if (!resp.ok) {
      throw new Error(`Failed to fetch texture ${url}: HTTP ${resp.status}`);
    }
    blob = await resp.blob();
  }
  const bitmap = await createImageBitmap(blob, {
    premultiplyAlpha: 'none',
    colorSpaceConversion: 'none',
  });
  const proto = createProceduralEnvironmentTexture(1, 1);
  const TexCtor = Object.getPrototypeOf(proto.constructor) as new (
    img: unknown,
  ) => THREE.Texture;
  const tex = new TexCtor(bitmap);
  tex.flipY = false;
  tex.colorSpace = (srgb ? 'srgb' : '') as THREE.ColorSpace;
  tex.needsUpdate = true;
  proto.dispose();
  return tex;
}

type GlbBufferStreamer = {
  loadGltf?: (url: string) => Promise<unknown>;
  loadGltfFromBuffer?: (data: ArrayBuffer | string, path?: string) => Promise<unknown>;
  parseGltf?: (data: ArrayBuffer | string, path?: string) => Promise<unknown>;
};

export async function loadGltfFromBuffer(
  renderer: EngineGameHostContext['renderer'],
  data: ArrayBuffer | Uint8Array | string,
  path = '',
): Promise<unknown> {
  const streamer = (renderer as { streamer?: GlbBufferStreamer } | undefined)?.streamer;
  if (!streamer) {
    throw new Error('Renderer streamer unavailable for buffer glTF load');
  }
  const payload =
    typeof data === 'string'
      ? data
      : toExactArrayBuffer(data);
  if (typeof streamer.loadGltfFromBuffer === 'function') {
    return streamer.loadGltfFromBuffer(payload, path);
  }
  if (typeof streamer.parseGltf === 'function') {
    return streamer.parseGltf(payload, path);
  }
  throw new Error('Renderer streamer lacks parseGltf/loadGltfFromBuffer support');
}

export async function loadGltfAsset(
  renderer: EngineGameHostContext['renderer'],
  resolvedUrl: string,
  bundle?: SceneBundleAssetResolver | null,
  parentRef?: string,
  rawRef?: string,
): Promise<unknown> {
  const cleanUrl = resolvedUrl.split('#')[0]!;
  const streamer = (renderer as { streamer?: GlbBufferStreamer } | undefined)?.streamer;
  if (!streamer) {
    throw new Error(`Renderer streamer unavailable for glTF asset "${cleanUrl}"`);
  }
  const bundledBuf =
    (rawRef ? bundle?.getExactArrayBuffer(rawRef, parentRef) : null) ??
    bundle?.getExactArrayBuffer(cleanUrl, parentRef);
  if (
    bundledBuf &&
    (typeof streamer.loadGltfFromBuffer === 'function' ||
      typeof streamer.parseGltf === 'function')
  ) {
    return loadGltfFromBuffer(renderer, bundledBuf, '');
  }
  if (typeof streamer.loadGltf !== 'function') {
    throw new Error(`Renderer streamer.loadGltf unavailable for glTF asset "${cleanUrl}"`);
  }
  return streamer.loadGltf(cleanUrl);
}

/**
 * Wraps raw `.f16z` (Zstd-compressed `512x256` RGBA16F equirectangular) bytes in a 148-byte
 * Khronos KTX2 v2.0 container (including a 44-byte Khronos DFD required by `ktx-parse`)
 * so `loadVatKtx2DataTexture` decompresses it cleanly.
 */
function wrapF16zAsKtx2(
  compressedBytes: Uint8Array,
  width = 512,
  height = 256,
): Uint8Array {
  const headerAndLevelBytes = 104;
  const dfdBytes = 44;
  const dataOffset = headerAndLevelBytes + dfdBytes;
  const ktx2 = new Uint8Array(dataOffset + compressedBytes.byteLength);
  ktx2.set(KTX2_IDENTIFIER, 0);
  const dv = new DataView(ktx2.buffer);
  dv.setUint32(12, VK_FORMAT_R16G16B16A16_SFLOAT, true);
  dv.setUint32(16, 2, true);
  dv.setUint32(20, width, true);
  dv.setUint32(24, height, true);
  dv.setUint32(28, 0, true);
  dv.setUint32(32, 0, true);
  dv.setUint32(36, 1, true);
  dv.setUint32(40, 1, true);
  dv.setUint32(44, Ktx2Supercompression.Zstandard, true);
  dv.setUint32(48, headerAndLevelBytes, true);
  dv.setUint32(52, dfdBytes, true);
  dv.setBigUint64(80, BigInt(dataOffset), true);
  dv.setBigUint64(88, BigInt(compressedBytes.byteLength), true);
  dv.setBigUint64(96, BigInt(width * height * 4 * 2), true);

  // Minimal Khronos DFD block required by ktx-parse (`dfdTotalSize=44, descriptorBlockSize=40`)
  dv.setUint32(headerAndLevelBytes + 0, dfdBytes, true);
  dv.setUint16(headerAndLevelBytes + 4, 0, true);
  dv.setUint16(headerAndLevelBytes + 6, 0, true);
  dv.setUint16(headerAndLevelBytes + 8, 2, true);
  dv.setUint16(headerAndLevelBytes + 10, 40, true);
  dv.setUint8(headerAndLevelBytes + 12, 1); // KHR_DF_MODEL_RGBSDA
  dv.setUint8(headerAndLevelBytes + 13, 1); // BT709
  dv.setUint8(headerAndLevelBytes + 14, 1); // LINEAR
  dv.setUint8(headerAndLevelBytes + 20, 8); // bytesPlane[0] = 8 bytes (RGBA16F)

  ktx2.set(compressedBytes, dataOffset);
  return ktx2;
}

export async function resolvePbrMaterialSpec(
  name: string,
  spec: ShapeMaterialSpec,
  baseUrl?: string,
  disposables?: DisposableHandle[],
  bundle?: SceneBundleAssetResolver | null,
): Promise<PbrMaterialSpec> {
  const [albedoMap, normalMap, ormMap, emissiveMap] = await Promise.all([
    spec.albedoMapUrl
      ? fetchImageTexture(
          resolveAssetUrl(spec.albedoMapUrl, baseUrl),
          true,
          bundle,
          undefined,
          spec.albedoMapUrl,
        )
      : Promise.resolve(null),
    spec.normalMapUrl
      ? fetchImageTexture(
          resolveAssetUrl(spec.normalMapUrl, baseUrl),
          false,
          bundle,
          undefined,
          spec.normalMapUrl,
        )
      : Promise.resolve(null),
    spec.ormMapUrl
      ? fetchImageTexture(
          resolveAssetUrl(spec.ormMapUrl, baseUrl),
          false,
          bundle,
          undefined,
          spec.ormMapUrl,
        )
      : Promise.resolve(null),
    spec.emissiveMapUrl
      ? fetchImageTexture(
          resolveAssetUrl(spec.emissiveMapUrl, baseUrl),
          true,
          bundle,
          undefined,
          spec.emissiveMapUrl,
        )
      : Promise.resolve(null),
  ]);
  if (albedoMap) disposables?.push(albedoMap);
  if (normalMap) disposables?.push(normalMap);
  if (ormMap) disposables?.push(ormMap);
  if (emissiveMap) disposables?.push(emissiveMap);

  return {
    name,
    color: parseColorHex(spec.color),
    roughness: spec.roughness,
    metalness: spec.metalness,
    emissive: parseColorHex(spec.emissive),
    emissiveIntensity: spec.emissiveIntensity,
    albedoMap,
    normalMap,
    ormMap,
    emissiveMap,
    normalScale: spec.normalScale,
    ...(spec.materialPreset !== undefined ? { materialPreset: spec.materialPreset } : {}),
    ...(spec.antiTiling !== undefined ? { antiTiling: spec.antiTiling } : {}),
    ...(spec.specularAa !== undefined ? { specularAa: spec.specularAa } : {}),
    unlit: spec.unlit,
    castShadow: spec.castShadow,
    receiveShadow: spec.receiveShadow,
  };
}

function computePositionBoundsAndScale(
  geo: THREE.BufferGeometry,
  targetDims: readonly [number, number, number],
): {
  readonly cx: number;
  readonly cy: number;
  readonly cz: number;
  readonly scale: number;
} {
  const posAttr = geo.getAttribute('position') as THREE.BufferAttribute | undefined;
  if (!posAttr || posAttr.count === 0) {
    return { cx: 0, cy: 0, cz: 0, scale: 1 };
  }
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < posAttr.count; i++) {
    const x = posAttr.getX(i);
    const y = posAttr.getY(i);
    const z = posAttr.getZ(i);
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const sx = (Math.max(1e-4, targetDims[0]) * 2) / Math.max(1e-4, maxX - minX);
  const sy = (Math.max(1e-4, targetDims[1]) * 2) / Math.max(1e-4, maxY - minY);
  const sz = (Math.max(1e-4, targetDims[2]) * 2) / Math.max(1e-4, maxZ - minZ);
  return { cx, cy, cz, scale: Math.min(sx, sy, sz) };
}

function normalizeGeometryWithTransform(
  srcGeo: THREE.BufferGeometry,
  cx: number,
  cy: number,
  cz: number,
  scale: number,
  disposables?: DisposableHandle[],
): THREE.BufferGeometry {
  const geo = srcGeo.clone();
  geo.translate(-cx, -cy, -cz);
  geo.scale(scale, scale, scale);
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  disposables?.push(geo);
  return geo;
}

function mergeNormalizedChildGeometries(
  root: THREE.Object3D,
  meshes: readonly THREE.Mesh[],
): THREE.BufferGeometry {
  if (meshes.length === 1) {
    return meshes[0]!.geometry;
  }
  root.updateMatrixWorld(true);
  const invRoot = root.matrixWorld.clone().invert();
  const baseGeom = meshes[0]!.geometry;
  const geomCtor = baseGeom.constructor as new () => THREE.BufferGeometry;
  const posAttrProto = baseGeom.getAttribute('position');
  const attrCtor = posAttrProto.constructor as new (
    arr: Float32Array | Uint32Array,
    itemSize: number,
  ) => THREE.BufferAttribute;

  const bakedGeos: THREE.BufferGeometry[] = [];
  let totalVerts = 0;
  let totalIndices = 0;

  for (let i = 0; i < meshes.length; i++) {
    const m = meshes[i]!;
    const rel = invRoot.clone().multiply(m.matrixWorld);
    const cloned = m.geometry.clone();
    cloned.applyMatrix4(rel);
    const p = cloned.getAttribute('position');
    if (!p || p.count === 0) {
      cloned.dispose();
      continue;
    }
    if (!cloned.getAttribute('normal')) {
      cloned.computeVertexNormals();
    }
    totalVerts += p.count;
    totalIndices += cloned.index ? cloned.index.count : p.count;
    bakedGeos.push(cloned);
  }

  const posOut = new Float32Array(totalVerts * 3);
  const nrmOut = new Float32Array(totalVerts * 3);
  const uvOut = new Float32Array(totalVerts * 2);
  const idxOut = new Uint32Array(totalIndices);

  let vOffset = 0;
  let iOffset = 0;
  for (let gIdx = 0; gIdx < bakedGeos.length; gIdx++) {
    const g = bakedGeos[gIdx]!;
    const p = g.getAttribute('position');
    const n = g.getAttribute('normal');
    const uv = g.getAttribute('uv');
    for (let v = 0; v < p.count; v++) {
      const dst3 = (vOffset + v) * 3;
      const dst2 = (vOffset + v) * 2;
      posOut[dst3] = p.getX(v);
      posOut[dst3 + 1] = p.getY(v);
      posOut[dst3 + 2] = p.getZ(v);
      if (n) {
        nrmOut[dst3] = n.getX(v);
        nrmOut[dst3 + 1] = n.getY(v);
        nrmOut[dst3 + 2] = n.getZ(v);
      } else {
        nrmOut[dst3 + 1] = 1;
      }
      if (uv) {
        uvOut[dst2] = uv.getX(v);
        uvOut[dst2 + 1] = uv.getY(v);
      }
    }
    if (g.index) {
      for (let k = 0; k < g.index.count; k++) {
        idxOut[iOffset++] = vOffset + g.index.getX(k);
      }
    } else {
      for (let k = 0; k < p.count; k++) {
        idxOut[iOffset++] = vOffset + k;
      }
    }
    vOffset += p.count;
    g.dispose();
  }

  const merged = new geomCtor();
  merged.setAttribute('position', new attrCtor(posOut, 3));
  merged.setAttribute('normal', new attrCtor(nrmOut, 3));
  merged.setAttribute('uv', new attrCtor(uvOut, 2));
  merged.setIndex(new attrCtor(idxOut, 1));
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

/**
 * Normalizes a GLTF mesh hierarchy onto target collider half-extents (`dims`) centered at `(0,0,0)`
 * at `BodyDesc.scale = 1.0`, and extracts its PBR material parameters for cohort instancing.
 *
 * Contract note: `BodyDesc.scale` scales only the visual render instance (`posScale.w`) and does not
 * rescale the Rapier `DynamicShapeSpec` collider (`dims`), so shape `dims` should match the intended
 * collider half-extents at `scale = 1.0`.
 */
export function bakeNormalizedCohortMesh(
  root: THREE.Object3D,
  targetDims: readonly [number, number, number],
  shapeName: string,
  materialOverride?: ShapeMaterialSpec,
  disposables?: DisposableHandle[],
): {
  readonly mesh: THREE.Mesh;
  readonly geometry: THREE.BufferGeometry;
  readonly materialSpec: PbrMaterialSpec;
  readonly center: readonly [number, number, number];
  readonly scale: number;
} {
  const meshes: THREE.Mesh[] = [];
  root.traverse((obj) => {
    if ((obj as THREE.Mesh).isMesh) {
      meshes.push(obj as THREE.Mesh);
    }
  });
  if (meshes.length === 0) {
    throw new Error(`GLTF mesh asset for shape "${shapeName}" contains no THREE.Mesh`);
  }
  const mesh = meshes[0]!;
  const combinedSourceGeo = mergeNormalizedChildGeometries(root, meshes);
  const xform = computePositionBoundsAndScale(combinedSourceGeo, targetDims);
  const geo = normalizeGeometryWithTransform(
    combinedSourceGeo,
    xform.cx,
    xform.cy,
    xform.cz,
    xform.scale,
    disposables,
  );
  if (combinedSourceGeo !== mesh.geometry) {
    combinedSourceGeo.dispose();
  }

  const srcMat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as
    | THREE.MeshStandardMaterial
    | undefined;

  const materialSpec: PbrMaterialSpec = {
    name: srcMat?.name || `Shape_${shapeName}`,
    color:
      materialOverride?.color !== undefined
        ? parseColorHex(materialOverride.color)
        : materialOverride?.materialPreset
          ? undefined
          : srcMat?.color
            ? srcMat.color.getHex()
            : 0x94a3b8,
    roughness:
      materialOverride?.roughness ??
      (materialOverride?.materialPreset ? undefined : srcMat?.roughness ?? 0.45),
    metalness:
      materialOverride?.metalness ??
      (materialOverride?.materialPreset ? undefined : srcMat?.metalness ?? 0.25),
    emissive:
      materialOverride?.emissive !== undefined
        ? parseColorHex(materialOverride.emissive)
        : srcMat?.emissive
          ? srcMat.emissive.getHex()
          : undefined,
    emissiveIntensity:
      materialOverride?.emissiveIntensity ?? srcMat?.emissiveIntensity,
    albedoMap: srcMat?.map ?? null,
    normalMap: srcMat?.normalMap ?? null,
    ormMap:
      (srcMat as { roughnessMap?: THREE.Texture | null } | undefined)?.roughnessMap ??
      null,
    ...(materialOverride?.materialPreset !== undefined
      ? { materialPreset: materialOverride.materialPreset }
      : {}),
    ...(materialOverride?.antiTiling !== undefined
      ? { antiTiling: materialOverride.antiTiling }
      : {}),
    ...(materialOverride?.specularAa !== undefined
      ? { specularAa: materialOverride.specularAa }
      : {}),
    unlit: materialOverride?.unlit,
    castShadow: materialOverride?.castShadow ?? true,
    receiveShadow: materialOverride?.receiveShadow ?? true,
  };

  return {
    mesh,
    geometry: geo,
    materialSpec,
    center: [xform.cx, xform.cy, xform.cz],
    scale: xform.scale,
  };
}

/**
 * Registers all `manifest.shapes` materials & optional `ShapeSpec.mesh` GLB geometries/LODs
 * onto `ctx.renderer` cleanly during `onInit()`.
 */
export async function registerManifestAssets(
  ctx: EngineGameHostContext,
  shapeList: ReadonlyArray<{ readonly key: string; readonly id: number; readonly spec: ShapeSpec }>,
  baseUrl?: string,
  disposables?: DisposableHandle[],
  bundle?: SceneBundleAssetResolver | null,
): Promise<void> {
  const reg = ctx.renderer;
  if (!reg) return;

  const gltfCache = new Map<string, Promise<unknown>>();
  const loadGltfCached = (url: string, rawRef?: string): Promise<unknown> => {
    const cleanUrl = url.split('#')[0]!;
    let existing = gltfCache.get(cleanUrl);
    if (!existing) {
      existing = loadGltfAsset(reg, cleanUrl, bundle, undefined, rawRef);
      gltfCache.set(cleanUrl, existing);
    }
    return existing;
  };

  for (let i = 0; i < shapeList.length; i++) {
    const { key, id, spec } = shapeList[i]!;
    const cohortMeshId = spec.meshId ?? id;
    const cohortMatId = spec.materialId ?? id;
    let registeredMaterialFromMesh = false;

    if (spec.mesh && typeof reg.registerCohortGeometry === 'function') {
      const resolvedUrl = resolveAssetUrl(spec.mesh, baseUrl);
      const hashIdx = resolvedUrl.indexOf('#');
      const nodeFragment =
        hashIdx >= 0 ? decodeURIComponent(resolvedUrl.slice(hashIdx + 1)) : '';
      const gltf = (await loadGltfCached(resolvedUrl, spec.mesh)) as {
        scene: THREE.Object3D;
      };
      const targetRoot =
        (nodeFragment ? gltf.scene.getObjectByName(nodeFragment) : null) ??
        gltf.scene;

      const lodMap = await extractCookedLodGeometries(gltf as never);
      const baked = bakeNormalizedCohortMesh(
        targetRoot,
        spec.dims,
        key,
        spec.material,
        disposables,
      );
      const meshLods = lodMap.get(baked.mesh);

      if (
        meshLods &&
        meshLods.length > 1 &&
        typeof reg.registerCohortMeshLods === 'function'
      ) {
        const normalizedLods: THREE.BufferGeometry[] = [baked.geometry];
        for (let l = 1; l < meshLods.length; l++) {
          normalizedLods.push(
            normalizeGeometryWithTransform(
              meshLods[l]!,
              baked.center[0],
              baked.center[1],
              baked.center[2],
              baked.scale,
              disposables,
            ),
          );
        }
        reg.registerCohortMeshLods(cohortMeshId, normalizedLods);
      } else {
        reg.registerCohortGeometry(cohortMeshId, baked.geometry);
      }

      if (typeof reg.registerCohortMaterial === 'function') {
        const extraMaps = spec.material
          ? await resolvePbrMaterialSpec(`GameShape_${key}`, spec.material, baseUrl, disposables, bundle)
          : null;
        reg.registerCohortMaterial(cohortMatId, {
          ...baked.materialSpec,
          ...(extraMaps?.albedoMap ? { albedoMap: extraMaps.albedoMap } : {}),
          ...(extraMaps?.normalMap ? { normalMap: extraMaps.normalMap } : {}),
          ...(extraMaps?.ormMap ? { ormMap: extraMaps.ormMap } : {}),
          ...(extraMaps?.emissiveMap ? { emissiveMap: extraMaps.emissiveMap } : {}),
          ...(spec.kind === 'light'
            ? { unlit: true, castShadow: false, receiveShadow: false }
            : {}),
        });
        registeredMaterialFromMesh = true;
      }
    }

    if (!registeredMaterialFromMesh && typeof reg.registerCohortMaterial === 'function') {
      if (spec.material) {
        const matSpec = await resolvePbrMaterialSpec(
          `GameShape_${cohortMatId}`,
          spec.material,
          baseUrl,
          disposables,
          bundle,
        );
        reg.registerCohortMaterial(cohortMatId, {
          ...matSpec,
          roughness: matSpec.roughness ?? (matSpec.materialPreset ? undefined : 0.45),
          metalness: matSpec.metalness ?? (matSpec.materialPreset ? undefined : 0.25),
          color: matSpec.color ?? (matSpec.materialPreset ? undefined : 0x94a3b8),
          ...(spec.kind === 'light'
            ? { unlit: true, castShadow: false, receiveShadow: false }
            : {}),
        });
      } else if (spec.kind === 'light' && typeof reg.registerCohortShadowPolicy === 'function') {
        reg.registerCohortShadowPolicy(cohortMeshId, { castShadow: false, receiveShadow: false });
      }
    }
  }
}

function hasV06LookDevFields(env: SceneEnvironmentSpec): boolean {
  const f = env.fog;
  const hasV06Fog = Boolean(
    f &&
      (f.mode !== undefined ||
        f.baseHeight !== undefined ||
        f.heightFalloff !== undefined ||
        f.inscatterColor !== undefined ||
        f.inscatterPower !== undefined ||
        f.maxOpacity !== undefined),
  );
  return Boolean(
    env.preset !== undefined ||
      env.sky !== undefined ||
      env.sun !== undefined ||
      env.hemisphere !== undefined ||
      env.ibl !== undefined ||
      env.post !== undefined ||
      hasV06Fog,
  );
}

function buildLookDevPatchFromEnvironment(
  env: SceneEnvironmentSpec,
  baseUrl?: string,
): LookDevPatch {
  const effEnvIntensity = env.ibl?.envIntensity ?? env.envIntensity;
  const effApplyBg = env.ibl?.applyBackground ?? env.applyBackground;
  const effBgColor = env.ibl?.backgroundColor ?? env.backgroundColor;
  const hasIblOverrides =
    env.ibl !== undefined ||
    effEnvIntensity !== undefined ||
    effApplyBg !== undefined ||
    effBgColor !== undefined ||
    (env.iblUrl !== undefined && effApplyBg === true);

  let fogPatch: LookFogPatch | undefined;
  if (env.fog) {
    const { type: legacyFogType, ...restFog } = env.fog;
    fogPatch = {
      ...restFog,
      ...(restFog.mode === undefined && legacyFogType !== undefined
        ? { mode: legacyFogType }
        : {}),
    };
  }

  const sunPatch =
    env.sun !== undefined || env.ambient?.sunIntensity !== undefined
      ? {
          ...(env.sun ?? {}),
          ...(env.sun?.intensity === undefined && env.ambient?.sunIntensity !== undefined
            ? { intensity: env.ambient.sunIntensity }
            : {}),
        }
      : undefined;

  const hemiPatch =
    env.hemisphere !== undefined || env.ambient?.hemisphereIntensity !== undefined
      ? {
          ...(env.hemisphere ?? {}),
          ...(env.hemisphere?.intensity === undefined &&
          env.ambient?.hemisphereIntensity !== undefined
            ? { intensity: env.ambient.hemisphereIntensity }
            : {}),
        }
      : undefined;

  const iblPatch = hasIblOverrides
    ? {
        ...(env.ibl ?? {}),
        ...(effEnvIntensity !== undefined ? { envIntensity: effEnvIntensity } : {}),
        ...(effApplyBg !== undefined ? { applyBackground: effApplyBg } : {}),
        ...(effBgColor !== undefined
          ? { backgroundColor: effBgColor }
          : env.iblUrl !== undefined && effApplyBg === true
            ? { backgroundColor: '' }
            : {}),
      }
    : undefined;

  const rawLut = env.post?.grade?.lutUrl;
  const trimmedLut = typeof rawLut === 'string' ? rawLut.trim() : undefined;
  const resolvedLut =
    trimmedLut && trimmedLut.length > 0
      ? resolveAssetUrl(trimmedLut, baseUrl)
      : trimmedLut;
  const postPatch =
    env.post !== undefined
      ? env.post.grade !== undefined &&
        resolvedLut !== undefined &&
        resolvedLut !== env.post.grade.lutUrl
        ? {
            ...env.post,
            grade: {
              ...env.post.grade,
              lutUrl: resolvedLut,
            },
          }
        : env.post
      : undefined;

  return {
    ...(env.preset !== undefined ? { preset: env.preset } : {}),
    ...(env.sky !== undefined ? { sky: env.sky } : {}),
    ...(sunPatch !== undefined ? { sun: sunPatch } : {}),
    ...(hemiPatch !== undefined ? { hemisphere: hemiPatch } : {}),
    ...(iblPatch !== undefined ? { ibl: iblPatch } : {}),
    ...(fogPatch !== undefined ? { fog: fogPatch } : {}),
    ...(postPatch !== undefined ? { post: postPatch } : {}),
  };
}

/** Applies declarative environment (`.f16z`/image IBL, v0.6 Look-Dev presets/sky/fog/post, or legacy v0.5 fog/ambient). */
export async function applySceneEnvironment(
  ctx: EngineGameHostContext,
  env: SceneEnvironmentSpec,
  baseUrl?: string,
  bundle?: SceneBundleAssetResolver | null,
  disposables?: DisposableHandle[],
): Promise<void> {
  const renderer = ctx.renderer;
  if (!renderer) return;

  // 1. Load custom IBL FIRST so `iblRenderTarget` is populated when `sky.enabled !== true`
  if (env.iblUrl && typeof renderer.setEnvironmentTexture === 'function') {
    const url = resolveAssetUrl(env.iblUrl, baseUrl);
    const texOptions = {
      envIntensity: env.ibl?.envIntensity ?? env.envIntensity ?? 0.65,
      applyBackground: env.ibl?.applyBackground ?? env.applyBackground,
      backgroundColor: parseColorHex(env.ibl?.backgroundColor ?? env.backgroundColor),
    };
    if (url.split(/[?#]/)[0]?.toLowerCase().endsWith('.f16z')) {
      let compressed = bundle?.getBytes(env.iblUrl) ?? bundle?.getBytes(url);
      if (!compressed) {
        const resp = await fetch(url);
        if (!resp.ok) {
          throw new Error(`Failed to fetch scene IBL ${url}: HTTP ${resp.status}`);
        }
        compressed = new Uint8Array(await resp.arrayBuffer());
      }
      const ktx2Bytes = wrapF16zAsKtx2(compressed, 512, 256);
      const tex = await loadVatKtx2DataTexture(ktx2Bytes);
      const proto = createProceduralEnvironmentTexture(1, 1);
      tex.mapping = proto.mapping;
      tex.minFilter = proto.minFilter;
      tex.magFilter = proto.magFilter;
      tex.colorSpace = proto.colorSpace;
      tex.needsUpdate = true;
      proto.dispose();
      renderer.setEnvironmentTexture(tex, texOptions);
      tex.dispose();
    } else {
      const tex = await fetchImageTexture(url, true, bundle, undefined, env.iblUrl);
      const proto = createProceduralEnvironmentTexture(1, 1);
      tex.mapping = proto.mapping;
      tex.needsUpdate = true;
      proto.dispose();
      renderer.setEnvironmentTexture(tex, texOptions);
      tex.dispose();
    }
  }

  // 2. Pre-register embedded `.cube` 3D LUT bytes (from `.gscnb` or local `readAssetBytes`)
  //    before calling `applyLookDevAsync()` / `applyLookDev()` so zero extra HTTP fetches occur.
  const rawLut = env.post?.grade?.lutUrl;
  const trimmedLut = typeof rawLut === 'string' ? rawLut.trim() : '';
  const hasLut = trimmedLut.length > 0;
  const lookRenderer = renderer as unknown as {
    registerLutCubeBytes?: (url: string, bytes: Uint8Array) => void;
    applyLookDevAsync?: (patch: LookDevPatch) => Promise<unknown>;
  };
  if (hasLut && typeof lookRenderer.registerLutCubeBytes === 'function') {
    const lutHref = resolveAssetUrl(trimmedLut, baseUrl);
    const isLocalRelativeLut =
      !/^(?:https?:|data:|blob:)/i.test(trimmedLut) &&
      (!baseUrl || !/^(?:https?:|data:|blob:)/i.test(baseUrl));
    let localRelPath: string | undefined;
    if (isLocalRelativeLut) {
      if (!/^(?:https?:|data:|blob:)/i.test(lutHref)) {
        localRelPath = lutHref;
      } else {
        try {
          const base = new URL(baseUrl ?? '', 'http://__rel__/');
          const resolvedRel = new URL(trimmedLut, base);
          localRelPath =
            resolvedRel.origin === 'http://__rel__'
              ? resolvedRel.pathname.replace(/^\/+/, '')
              : trimmedLut;
        } catch {
          localRelPath = trimmedLut;
        }
      }
    }

    let lutBytes: Uint8Array | null | undefined =
      bundle?.getBytes(trimmedLut) ??
      (lutHref !== trimmedLut ? bundle?.getBytes(lutHref) : null);
    if (!lutBytes && isLocalRelativeLut && ctx.readAssetBytes) {
      try {
        lutBytes = await ctx.readAssetBytes(localRelPath ?? trimmedLut);
      } catch {
        if (localRelPath && trimmedLut !== localRelPath) {
          try {
            lutBytes = await ctx.readAssetBytes(trimmedLut);
          } catch {
            // Let renderer resolve/report if local read failed
          }
        }
      }
    }
    if (lutBytes) {
      const keysToRegister = new Set<string>([trimmedLut, lutHref]);
      if (localRelPath) keysToRegister.add(localRelPath);
      for (const key of keysToRegister) {
        lookRenderer.registerLutCubeBytes(key, lutBytes);
      }
    }
  }

  // 3. Apply v0.6 Look-Dev fields via `applyLookDevAsync()` (when LUT is present) or `applyLookDev()`
  if (hasV06LookDevFields(env)) {
    const patch = buildLookDevPatchFromEnvironment(env, baseUrl);
    if (hasLut && typeof lookRenderer.applyLookDevAsync === 'function') {
      await lookRenderer.applyLookDevAsync(patch);
      return;
    }
    if (typeof renderer.applyLookDev === 'function') {
      renderer.applyLookDev(patch);
      return;
    }
    if (typeof lookRenderer.applyLookDevAsync === 'function') {
      await lookRenderer.applyLookDevAsync(patch);
      return;
    }
  }

  // 3. Legacy v0.5 path (preserves exact v0.5 lighting/post defaults without duck-typed fog objects)
  if (env.backgroundColor !== undefined && !env.iblUrl && renderer.scene) {
    const bgHex = parseColorHex(env.backgroundColor);
    if (bgHex !== undefined) {
      const bg = renderer.scene.background as { setHex?: (h: number) => void } | null | undefined;
      if (bg && typeof bg.setHex === 'function') {
        bg.setHex(bgHex);
      } else if (renderer.directionalSunLight?.color) {
        renderer.scene.background = renderer.directionalSunLight.color.clone().setHex(bgHex);
      }
    }
  }

  if (env.envIntensity !== undefined && !env.iblUrl && renderer.scene) {
    renderer.scene.environmentIntensity = env.envIntensity;
  }

  if (env.fog) {
    const fogColorHex = parseColorHex(env.fog.color) ?? 0x0b1622;
    const legacyMode = env.fog.mode ?? env.fog.type ?? 'exp2';
    const branchlessFog = createBranchlessAtmosphereFog({
      mode: legacyMode,
      color: fogColorHex,
      density: env.fog.density ?? 0.015,
      near: env.fog.near ?? 10,
      far: env.fog.far ?? 120,
      inscatterPower: 0,
      maxOpacity: 1,
    });
    disposables?.push(branchlessFog);
    if (renderer.scene) {
      renderer.scene.fog = null;
      renderer.scene.fogNode = branchlessFog.node;
    }
  }

  const hemiIntensity = env.ambient?.hemisphereIntensity ?? env.hemisphere?.intensity;
  const sunIntensity = env.ambient?.sunIntensity ?? env.sun?.intensity;
  if ((hemiIntensity !== undefined || sunIntensity !== undefined) && typeof renderer.setAmbientFill === 'function') {
    renderer.setAmbientFill(hemiIntensity ?? 0.55, sunIntensity);
  }
}

export async function registerSceneVatArchetype(
  ctx: EngineGameHostContext,
  spec: SceneVatArchetypeSpec,
  fallbackId: number,
  baseUrl?: string,
  disposables?: DisposableHandle[],
  bundle?: SceneBundleAssetResolver | null,
): Promise<void> {
  const renderer = ctx.renderer;
  if (!renderer || typeof renderer.registerVatCohort !== 'function') return;

  const meshUrl = resolveAssetUrl(spec.meshUrl, baseUrl);
  const vatUrl = resolveAssetUrl(spec.vatJsonUrl, baseUrl);
  const posUrl = resolveAssetUrl(spec.posKtx2Url, baseUrl);
  const nrmUrl = spec.nrmKtx2Url ? resolveAssetUrl(spec.nrmKtx2Url, baseUrl) : null;

  const loadJsonFromBundleOrFetch = async (): Promise<unknown> => {
    const bundled = bundle?.getJson(spec.vatJsonUrl) ?? bundle?.getJson(vatUrl);
    if (bundled !== null && bundled !== undefined) return bundled;
    const r = await fetch(vatUrl);
    if (!r.ok) throw new Error(`Failed to fetch VAT JSON ${vatUrl}: HTTP ${r.status}`);
    return r.json();
  };

  const loadKtx2FromBundleOrFetch = async (
    rawRef: string,
    resolved: string,
    label: string,
  ) => {
    const bundled =
      bundle?.getBytes(rawRef, spec.vatJsonUrl) ??
      bundle?.getBytes(resolved, vatUrl);
    if (bundled) {
      return loadVatKtx2DataTexture(bundled);
    }
    const r = await fetch(resolved);
    if (!r.ok) throw new Error(`Failed to fetch VAT ${label} KTX2 ${resolved}: HTTP ${r.status}`);
    return loadVatKtx2DataTexture(new Uint8Array(await r.arrayBuffer()));
  };

  const [meshGltf, vatJson, posTex, nrmTex, albedoTex, normalTex, ormTex, emissiveTex] =
    await Promise.all([
      loadGltfAsset(renderer, meshUrl, bundle, spec.vatJsonUrl, spec.meshUrl) as Promise<{
        scene: THREE.Object3D;
      }>,
      loadJsonFromBundleOrFetch(),
      loadKtx2FromBundleOrFetch(spec.posKtx2Url, posUrl, 'pos'),
      nrmUrl && spec.nrmKtx2Url
        ? loadKtx2FromBundleOrFetch(spec.nrmKtx2Url, nrmUrl, 'nrm')
        : Promise.resolve(null),
      spec.albedoUrl
        ? fetchImageTexture(
            resolveAssetUrl(spec.albedoUrl, baseUrl),
            true,
            bundle,
            vatUrl,
            spec.albedoUrl,
          )
        : Promise.resolve(null),
      spec.normalUrl
        ? fetchImageTexture(
            resolveAssetUrl(spec.normalUrl, baseUrl),
            false,
            bundle,
            vatUrl,
            spec.normalUrl,
          )
        : Promise.resolve(null),
      spec.ormUrl
        ? fetchImageTexture(
            resolveAssetUrl(spec.ormUrl, baseUrl),
            false,
            bundle,
            vatUrl,
            spec.ormUrl,
          )
        : Promise.resolve(null),
      spec.emissiveUrl
        ? fetchImageTexture(
            resolveAssetUrl(spec.emissiveUrl, baseUrl),
            true,
            bundle,
            vatUrl,
            spec.emissiveUrl,
          )
        : Promise.resolve(null),
    ]);

  let geom: THREE.BufferGeometry | null = null;
  meshGltf.scene.traverse((obj) => {
    if (!geom && (obj as THREE.Mesh).isMesh) {
      geom = (obj as THREE.Mesh).geometry.clone();
    }
  });
  if (!geom) {
    throw new Error(`VAT mesh "${meshUrl}" contains no indexed THREE.Mesh`);
  }

  const metadata = parseVatMetadata(vatJson as Record<string, unknown>);
  const clipTable = buildVatClipTableArray(metadata);
  const clipTableHash = computeVatClipTableHash(metadata);
  const binding = createVatBindingFromAsset({
    metadata,
    posTex,
    nrmTex,
    clipTable,
    clipTableHash,
    dispose(): void {
      posTex.dispose();
      nrmTex?.dispose();
    },
  });

  const meshId = spec.meshId ?? fallbackId;
  const materialId = spec.materialId ?? meshId;
  disposables?.push(geom, posTex);
  if (nrmTex) disposables?.push(nrmTex);
  if (albedoTex) disposables?.push(albedoTex);
  if (normalTex) disposables?.push(normalTex);
  if (ormTex) disposables?.push(ormTex);
  if (emissiveTex) disposables?.push(emissiveTex);

  const vatMaterialPreset = spec.material?.materialPreset ?? spec.materialPreset;
  const vatAntiTiling = spec.material?.antiTiling ?? spec.antiTiling;
  const vatSpecularAa = spec.material?.specularAa ?? spec.specularAa;

  const matSpec: PbrMaterialSpec = {
    name: `Vat_${meshId}`,
    color:
      parseColorHex(spec.material?.color) ??
      (vatMaterialPreset ? undefined : 0xffffff),
    roughness:
      spec.material?.roughness ?? (vatMaterialPreset ? undefined : 0.5),
    metalness:
      spec.material?.metalness ?? (vatMaterialPreset ? undefined : 0.15),
    emissive: parseColorHex(spec.material?.emissive),
    emissiveIntensity: spec.material?.emissiveIntensity,
    albedoMap: albedoTex,
    normalMap: normalTex,
    ormMap: ormTex,
    emissiveMap: emissiveTex,
    ...(spec.material?.normalScale !== undefined
      ? { normalScale: spec.material.normalScale }
      : {}),
    ...(vatMaterialPreset !== undefined ? { materialPreset: vatMaterialPreset } : {}),
    ...(vatAntiTiling !== undefined ? { antiTiling: vatAntiTiling } : {}),
    ...(vatSpecularAa !== undefined ? { specularAa: vatSpecularAa } : {}),
    ...(spec.material?.unlit !== undefined ? { unlit: spec.material.unlit } : {}),
    castShadow: spec.material?.castShadow ?? true,
    receiveShadow: spec.material?.receiveShadow ?? true,
  };

  renderer.registerVatCohort(meshId, materialId, geom, matSpec, binding);
}

export async function registerSceneHeroArchetype(
  ctx: EngineGameHostContext,
  spec: SceneHeroArchetypeSpec,
  baseUrl?: string,
  bundle?: SceneBundleAssetResolver | null,
): Promise<void> {
  const renderer = ctx.renderer;
  if (!renderer || typeof renderer.registerHeroArchetype !== 'function') return;

  const url = resolveAssetUrl(spec.url, baseUrl);
  const gltf = (await loadGltfAsset(renderer, url, bundle, undefined, spec.url)) as {
    scene: THREE.Object3D;
    animations?: THREE.AnimationClip[];
  };
  const source =
    (spec.nodeName ? gltf.scene.getObjectByName(spec.nodeName) : null) ??
    gltf.scene;

  renderer.registerHeroArchetype({
    archetypeId: spec.meshId,
    source,
    clips: gltf.animations ?? [],
    maxPoolSize: spec.maxInstances,
    castShadow: spec.castShadow,
    receiveShadow: spec.receiveShadow,
  });
}
