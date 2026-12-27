import * as THREE from 'three';
import {
  type EngineRenderer,
  VAT_ASSET_FORMAT,
  type VatAssetMetadata,
  type VatAssetTextures,
  type VatMaterialBinding,
  buildVatClipTableArray,
  computeVatClipTableHash,
  createVatBindingFromAsset,
  loadVatKtx2DataTexture,
  parseVatMetadata,
  validateIndexedVatGeometry,
} from '@gerry-engine/renderer-webgpu';

export interface LoadedCookedVatHero {
  readonly metadata: VatAssetMetadata;
  readonly textures: VatAssetTextures;
  readonly vatBinding: VatMaterialBinding;
  readonly vatGeometry: THREE.BufferGeometry;
  readonly heroSource: THREE.Object3D | null;
  readonly heroClips: readonly THREE.AnimationClip[];
  dispose(): void;
}

interface RawCookedVatJson {
  readonly schema?: unknown;
  readonly format?: unknown;
  readonly vertexCount?: unknown;
  readonly texWidth?: unknown;
  readonly texHeight?: unknown;
  readonly posScale?: unknown;
  readonly mesh?: {
    readonly file?: string;
    readonly vertexCount?: number;
    readonly bindBounds?: readonly [readonly number[], readonly number[]];
  };
  readonly textures?: {
    readonly position?: { readonly file?: string; readonly width?: number; readonly height?: number };
    readonly normal?: { readonly file?: string; readonly width?: number; readonly height?: number };
  };
  readonly clips?: readonly Record<string, unknown>[];
}

export function resolveAssetsRootFromWasmBase(wasmBaseUrl = './wasm'): string {
  const clean = wasmBaseUrl.replace(/\/+$/, '');
  if (clean.endsWith('/wasm')) {
    return `${clean.slice(0, -4)}`;
  }
  return './';
}

export function normalizeCookedVatJson(raw: RawCookedVatJson): VatAssetMetadata {
  const normalized: Record<string, unknown> = {
    format: raw.format ?? raw.schema ?? VAT_ASSET_FORMAT,
    vertexCount: raw.vertexCount ?? raw.mesh?.vertexCount,
    texWidth: raw.texWidth ?? raw.textures?.position?.width ?? 2048,
    texHeight: raw.texHeight ?? raw.textures?.position?.height ?? 1,
    posScale: raw.posScale ?? 1.0,
    aabbMin: raw.mesh?.bindBounds?.[0],
    aabbMax: raw.mesh?.bindBounds?.[1],
    clips: Array.isArray(raw.clips)
      ? raw.clips.map((c) => ({
          name: c.name,
          firstFrame: c.firstFrame,
          frameCount: c.frameCount,
          loop: c.loop,
          fps: c.fps,
        }))
      : [],
  };
  return parseVatMetadata(normalized);
}

function findFirstMeshGeometry(root: THREE.Object3D): THREE.BufferGeometry | null {
  let found: THREE.BufferGeometry | null = null;
  root.traverse((obj) => {
    if (found) return;
    if ((obj as THREE.Mesh).isMesh) {
      const geom = (obj as THREE.Mesh).geometry;
      if (geom && geom.isBufferGeometry) {
        found = geom;
      }
    }
  });
  return found;
}

async function fetchArrayBuffer(url: string): Promise<ArrayBuffer> {
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`HTTP ${resp.status} fetching ${url}`);
  }
  return resp.arrayBuffer();
}

export async function loadCookedVatAndHeroAsset(
  renderer: EngineRenderer,
  assetsBaseUrl: string,
  stem: string,
  includeHeroGlb = true,
): Promise<LoadedCookedVatHero> {
  const base = assetsBaseUrl.endsWith('/') ? assetsBaseUrl : `${assetsBaseUrl}/`;
  const jsonUrl = `${base}${stem}.vat.json`;
  const jsonResp = await fetch(jsonUrl);
  if (!jsonResp.ok) {
    throw new Error(`Failed to fetch VAT metadata ${jsonUrl}: HTTP ${jsonResp.status}`);
  }
  const rawMeta = (await jsonResp.json()) as RawCookedVatJson;
  const metadata = normalizeCookedVatJson(rawMeta);

  const posFile = rawMeta.textures?.position?.file ?? `${stem}.vat.pos.ktx2`;
  const nrmFile = rawMeta.textures?.normal?.file ?? `${stem}.vat.nrm.ktx2`;
  const meshFile = rawMeta.mesh?.file ?? `${stem}.mesh.glb`;

  const [posBytes, nrmBytes, meshGltf, heroGltf] = await Promise.all([
    fetchArrayBuffer(`${base}${posFile}`),
    fetchArrayBuffer(`${base}${nrmFile}`),
    renderer.streamer.loadGltf(`${base}${meshFile}`),
    includeHeroGlb
      ? renderer.streamer.loadGltf(`${base}${stem}.hero.glb`).catch(() => null)
      : Promise.resolve(null),
  ]);

  const [posTex, nrmTex] = await Promise.all([
    loadVatKtx2DataTexture(new Uint8Array(posBytes)),
    loadVatKtx2DataTexture(new Uint8Array(nrmBytes)),
  ]);

  const vatGeometry = findFirstMeshGeometry(meshGltf.scene);
  if (!vatGeometry) {
    posTex.dispose();
    nrmTex.dispose();
    throw new Error(`No mesh geometry found in cooked VAT GLB ${base}${meshFile}`);
  }
  validateIndexedVatGeometry(vatGeometry, metadata.vertexCount);

  const clipTable = buildVatClipTableArray(metadata);
  const clipTableHash = computeVatClipTableHash(metadata);

  const textures: VatAssetTextures = {
    metadata,
    posTex,
    nrmTex,
    clipTable,
    clipTableHash,
    dispose(): void {
      posTex.dispose();
      nrmTex.dispose();
    },
  };
  const vatBinding = createVatBindingFromAsset(textures);

  return {
    metadata,
    textures,
    vatBinding,
    vatGeometry,
    heroSource: heroGltf ? heroGltf.scene : null,
    heroClips: heroGltf ? heroGltf.animations : [],
    dispose(): void {
      textures.dispose();
      vatGeometry.dispose();
    },
  };
}
