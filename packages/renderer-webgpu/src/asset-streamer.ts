/// <reference path="./vite-env.d.ts" />
import * as THREE from 'three';
import type { WebGPURenderer } from 'three/webgpu';
import { GLTFLoader, type GLTF } from 'three/addons/loaders/GLTFLoader.js';
import { WorkerPool } from 'three/addons/utils/WorkerPool.js';
import {
  read as readKtx2Container,
  KHR_DF_FLAG_ALPHA_PREMULTIPLIED,
  KHR_DF_PRIMARIES_BT709,
  KHR_DF_PRIMARIES_DISPLAYP3,
  KHR_DF_PRIMARIES_UNSPECIFIED,
  KHR_DF_TRANSFER_SRGB,
  KHR_SUPERCOMPRESSION_NONE,
  KHR_SUPERCOMPRESSION_ZSTD,
  VK_FORMAT_ASTC_4x4_SFLOAT_BLOCK_EXT,
  VK_FORMAT_ASTC_6x6_SFLOAT_BLOCK_EXT,
  VK_FORMAT_ASTC_4x4_SRGB_BLOCK,
  VK_FORMAT_ASTC_4x4_UNORM_BLOCK,
  VK_FORMAT_ASTC_6x6_SRGB_BLOCK,
  VK_FORMAT_ASTC_6x6_UNORM_BLOCK,
  VK_FORMAT_BC1_RGBA_SRGB_BLOCK,
  VK_FORMAT_BC1_RGBA_UNORM_BLOCK,
  VK_FORMAT_BC1_RGB_SRGB_BLOCK,
  VK_FORMAT_BC1_RGB_UNORM_BLOCK,
  VK_FORMAT_BC3_SRGB_BLOCK,
  VK_FORMAT_BC3_UNORM_BLOCK,
  VK_FORMAT_BC4_SNORM_BLOCK,
  VK_FORMAT_BC4_UNORM_BLOCK,
  VK_FORMAT_BC5_SNORM_BLOCK,
  VK_FORMAT_BC5_UNORM_BLOCK,
  VK_FORMAT_BC7_SRGB_BLOCK,
  VK_FORMAT_BC7_UNORM_BLOCK,
  VK_FORMAT_ETC2_R8G8B8_SRGB_BLOCK,
  VK_FORMAT_ETC2_R8G8B8A8_SRGB_BLOCK,
  VK_FORMAT_EAC_R11_UNORM_BLOCK,
  VK_FORMAT_EAC_R11_SNORM_BLOCK,
  VK_FORMAT_EAC_R11G11_UNORM_BLOCK,
  VK_FORMAT_EAC_R11G11_SNORM_BLOCK,
  VK_FORMAT_PVRTC1_4BPP_SRGB_BLOCK_IMG,
  VK_FORMAT_PVRTC1_4BPP_UNORM_BLOCK_IMG,
  VK_FORMAT_PVRTC1_2BPP_SRGB_BLOCK_IMG,
  VK_FORMAT_PVRTC1_2BPP_UNORM_BLOCK_IMG,
  VK_FORMAT_R16G16B16A16_SFLOAT,
  VK_FORMAT_R16G16B16A16_UNORM,
  VK_FORMAT_R16G16_SFLOAT,
  VK_FORMAT_R16_SFLOAT,
  VK_FORMAT_R32G32B32A32_SFLOAT,
  VK_FORMAT_R32G32_SFLOAT,
  VK_FORMAT_R32_SFLOAT,
  VK_FORMAT_R8G8B8A8_SRGB,
  VK_FORMAT_R8G8B8A8_UNORM,
  VK_FORMAT_R8G8_SRGB,
  VK_FORMAT_R8G8_UNORM,
  VK_FORMAT_R8_SRGB,
  VK_FORMAT_R8_UNORM,
  VK_FORMAT_E5B9G9R9_UFLOAT_PACK32,
  VK_FORMAT_B10G11R11_UFLOAT_PACK32,
  VK_FORMAT_UNDEFINED,
  type Ktx2Container,
} from 'three/addons/libs/ktx-parse.module.js';
import { ZSTDDecoder } from 'three/addons/libs/zstddec.module.js';
import { DisplayP3ColorSpace, LinearDisplayP3ColorSpace } from 'three/addons/math/ColorSpaces.js';
import { MeshoptDecoder } from 'meshoptimizer';
import basisWasmUrl from 'three/addons/libs/basis/basis_transcoder.wasm?url';
import basisWorkerUrl from './basis-transcoder.worker.ts?worker&url';
import { createFallbackMipTailTexture } from './procedural-pbr-assets.js';

export const BASIS_TRANSCODER_WORKER_URL: string = basisWorkerUrl;
export const BASIS_TRANSCODER_WASM_URL: string = basisWasmUrl;

const MATERIAL_TEXTURE_SLOTS = [
  'map',
  'normalMap',
  'roughnessMap',
  'metalnessMap',
  'aoMap',
  'emissiveMap',
  'alphaMap',
  'bumpMap',
  'displacementMap',
  'lightMap',
  'envMap',
  'clearcoatMap',
  'clearcoatNormalMap',
  'clearcoatRoughnessMap',
  'sheenColorMap',
  'sheenRoughnessMap',
  'specularMap',
  'specularColorMap',
  'specularIntensityMap',
  'transmissionMap',
  'thicknessMap',
  'iridescenceMap',
  'iridescenceThicknessMap',
  'anisotropyMap',
] as const;

const GLTF_WEBGL_FILTERS: Record<number, THREE.TextureFilter> = {
  9728: THREE.NearestFilter,
  9729: THREE.LinearFilter,
  9984: THREE.NearestMipmapNearestFilter,
  9985: THREE.LinearMipmapNearestFilter,
  9986: THREE.NearestMipmapLinearFilter,
  9987: THREE.LinearMipmapLinearFilter,
};

const GLTF_WEBGL_WRAPPINGS: Record<number, THREE.Wrapping> = {
  33071: THREE.ClampToEdgeWrapping,
  33648: THREE.MirroredRepeatWrapping,
  10497: THREE.RepeatWrapping,
};

const UNCOMPRESSED_RAW_FORMATS = new Set<number>([
  THREE.RGBAFormat,
  THREE.RGBFormat,
  THREE.RGFormat,
  THREE.RedFormat,
]);

const NORMALIZED_VK_FORMATS = new Set<number>([VK_FORMAT_R16G16B16A16_UNORM]);

const KTX2_FORMAT_MAP: Record<number, THREE.AnyPixelFormat> = {
  [VK_FORMAT_R32G32B32A32_SFLOAT]: THREE.RGBAFormat,
  [VK_FORMAT_R32G32_SFLOAT]: THREE.RGFormat,
  [VK_FORMAT_R32_SFLOAT]: THREE.RedFormat,
  [VK_FORMAT_R16G16B16A16_SFLOAT]: THREE.RGBAFormat,
  [VK_FORMAT_R16G16_SFLOAT]: THREE.RGFormat,
  [VK_FORMAT_R16_SFLOAT]: THREE.RedFormat,
  [VK_FORMAT_R16G16B16A16_UNORM]: THREE.RGBAFormat,
  [VK_FORMAT_R8G8B8A8_SRGB]: THREE.RGBAFormat,
  [VK_FORMAT_R8G8B8A8_UNORM]: THREE.RGBAFormat,
  [VK_FORMAT_R8G8_SRGB]: THREE.RGFormat,
  [VK_FORMAT_R8G8_UNORM]: THREE.RGFormat,
  [VK_FORMAT_R8_SRGB]: THREE.RedFormat,
  [VK_FORMAT_R8_UNORM]: THREE.RedFormat,
  [VK_FORMAT_E5B9G9R9_UFLOAT_PACK32]: THREE.RGBFormat,
  [VK_FORMAT_B10G11R11_UFLOAT_PACK32]: THREE.RGBFormat,
  [VK_FORMAT_ETC2_R8G8B8A8_SRGB_BLOCK]: THREE.RGBA_ETC2_EAC_Format,
  [VK_FORMAT_ETC2_R8G8B8_SRGB_BLOCK]: THREE.RGB_ETC2_Format,
  [VK_FORMAT_EAC_R11_UNORM_BLOCK]: THREE.R11_EAC_Format,
  [VK_FORMAT_EAC_R11_SNORM_BLOCK]: THREE.SIGNED_R11_EAC_Format,
  [VK_FORMAT_EAC_R11G11_UNORM_BLOCK]: THREE.RG11_EAC_Format,
  [VK_FORMAT_EAC_R11G11_SNORM_BLOCK]: THREE.SIGNED_RG11_EAC_Format,
  [VK_FORMAT_ASTC_4x4_SFLOAT_BLOCK_EXT]: THREE.RGBA_ASTC_4x4_Format,
  [VK_FORMAT_ASTC_4x4_SRGB_BLOCK]: THREE.RGBA_ASTC_4x4_Format,
  [VK_FORMAT_ASTC_4x4_UNORM_BLOCK]: THREE.RGBA_ASTC_4x4_Format,
  [VK_FORMAT_ASTC_6x6_SFLOAT_BLOCK_EXT]: THREE.RGBA_ASTC_6x6_Format,
  [VK_FORMAT_ASTC_6x6_SRGB_BLOCK]: THREE.RGBA_ASTC_6x6_Format,
  [VK_FORMAT_ASTC_6x6_UNORM_BLOCK]: THREE.RGBA_ASTC_6x6_Format,
  [VK_FORMAT_BC1_RGBA_SRGB_BLOCK]: THREE.RGBA_S3TC_DXT1_Format,
  [VK_FORMAT_BC1_RGBA_UNORM_BLOCK]: THREE.RGBA_S3TC_DXT1_Format,
  [VK_FORMAT_BC1_RGB_SRGB_BLOCK]: THREE.RGB_S3TC_DXT1_Format,
  [VK_FORMAT_BC1_RGB_UNORM_BLOCK]: THREE.RGB_S3TC_DXT1_Format,
  [VK_FORMAT_BC3_SRGB_BLOCK]: THREE.RGBA_S3TC_DXT5_Format,
  [VK_FORMAT_BC3_UNORM_BLOCK]: THREE.RGBA_S3TC_DXT5_Format,
  [VK_FORMAT_BC4_SNORM_BLOCK]: THREE.SIGNED_RED_RGTC1_Format,
  [VK_FORMAT_BC4_UNORM_BLOCK]: THREE.RED_RGTC1_Format,
  [VK_FORMAT_BC5_SNORM_BLOCK]: THREE.SIGNED_RED_GREEN_RGTC2_Format,
  [VK_FORMAT_BC5_UNORM_BLOCK]: THREE.RED_GREEN_RGTC2_Format,
  [VK_FORMAT_BC7_SRGB_BLOCK]: THREE.RGBA_BPTC_Format,
  [VK_FORMAT_BC7_UNORM_BLOCK]: THREE.RGBA_BPTC_Format,
  [VK_FORMAT_PVRTC1_4BPP_SRGB_BLOCK_IMG]: THREE.RGBA_PVRTC_4BPPV1_Format,
  [VK_FORMAT_PVRTC1_4BPP_UNORM_BLOCK_IMG]: THREE.RGBA_PVRTC_4BPPV1_Format,
  [VK_FORMAT_PVRTC1_2BPP_SRGB_BLOCK_IMG]: THREE.RGBA_PVRTC_2BPPV1_Format,
  [VK_FORMAT_PVRTC1_2BPP_UNORM_BLOCK_IMG]: THREE.RGBA_PVRTC_2BPPV1_Format,
};

const KTX2_TYPE_MAP: Record<number, THREE.TextureDataType> = {
  [VK_FORMAT_R32G32B32A32_SFLOAT]: THREE.FloatType,
  [VK_FORMAT_R32G32_SFLOAT]: THREE.FloatType,
  [VK_FORMAT_R32_SFLOAT]: THREE.FloatType,
  [VK_FORMAT_R16G16B16A16_SFLOAT]: THREE.HalfFloatType,
  [VK_FORMAT_R16G16_SFLOAT]: THREE.HalfFloatType,
  [VK_FORMAT_R16_SFLOAT]: THREE.HalfFloatType,
  [VK_FORMAT_R16G16B16A16_UNORM]: THREE.UnsignedShortType,
  [VK_FORMAT_R8G8B8A8_SRGB]: THREE.UnsignedByteType,
  [VK_FORMAT_R8G8B8A8_UNORM]: THREE.UnsignedByteType,
  [VK_FORMAT_R8G8_SRGB]: THREE.UnsignedByteType,
  [VK_FORMAT_R8G8_UNORM]: THREE.UnsignedByteType,
  [VK_FORMAT_R8_SRGB]: THREE.UnsignedByteType,
  [VK_FORMAT_R8_UNORM]: THREE.UnsignedByteType,
  [VK_FORMAT_E5B9G9R9_UFLOAT_PACK32]: THREE.UnsignedInt5999Type,
  [VK_FORMAT_B10G11R11_UFLOAT_PACK32]: THREE.UnsignedInt101111Type,
  [VK_FORMAT_ETC2_R8G8B8A8_SRGB_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_ETC2_R8G8B8_SRGB_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_EAC_R11_UNORM_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_EAC_R11_SNORM_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_EAC_R11G11_UNORM_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_EAC_R11G11_SNORM_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_ASTC_4x4_SFLOAT_BLOCK_EXT]: THREE.HalfFloatType,
  [VK_FORMAT_ASTC_4x4_SRGB_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_ASTC_4x4_UNORM_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_ASTC_6x6_SFLOAT_BLOCK_EXT]: THREE.HalfFloatType,
  [VK_FORMAT_ASTC_6x6_SRGB_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_ASTC_6x6_UNORM_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_BC1_RGBA_SRGB_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_BC1_RGBA_UNORM_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_BC1_RGB_SRGB_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_BC1_RGB_UNORM_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_BC3_SRGB_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_BC3_UNORM_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_BC4_SNORM_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_BC4_UNORM_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_BC5_SNORM_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_BC5_UNORM_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_BC7_SRGB_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_BC7_UNORM_BLOCK]: THREE.UnsignedByteType,
  [VK_FORMAT_PVRTC1_4BPP_SRGB_BLOCK_IMG]: THREE.UnsignedByteType,
  [VK_FORMAT_PVRTC1_4BPP_UNORM_BLOCK_IMG]: THREE.UnsignedByteType,
  [VK_FORMAT_PVRTC1_2BPP_SRGB_BLOCK_IMG]: THREE.UnsignedByteType,
  [VK_FORMAT_PVRTC1_2BPP_UNORM_BLOCK_IMG]: THREE.UnsignedByteType,
};

interface BasisWorkerSupportConfig {
  astcSupported: boolean;
  astcHDRSupported: boolean;
  etc1Supported: boolean;
  etc2Supported: boolean;
  dxtSupported: boolean;
  bptcSupported: boolean;
  pvrtcSupported: boolean;
}

interface BasisTranscodeWorkerResult {
  readonly type: 'transcode' | 'error';
  readonly error?: string;
  readonly data: {
    readonly faces: Array<{
      readonly mipmaps: THREE.CompressedTextureMipmap[];
      readonly width: number;
      readonly height: number;
      readonly format: THREE.CompressedPixelFormat;
      readonly type: THREE.TextureDataType;
    }>;
    readonly width: number;
    readonly height: number;
    readonly hasAlpha: boolean;
    readonly dfdFlags: number;
    readonly format: THREE.CompressedPixelFormat;
    readonly type: THREE.TextureDataType;
  };
}

const ktx2TaskCache = new WeakMap<ArrayBuffer, { promise: Promise<THREE.CompressedTexture> }>();
let sharedZstdDecoderPromise: Promise<ZSTDDecoder> | null = null;

function parseKtx2ColorSpace(container: Ktx2Container): THREE.ColorSpace {
  const dfd = container.dataFormatDescriptor[0];
  if (!dfd) return THREE.NoColorSpace;
  if (dfd.colorPrimaries === KHR_DF_PRIMARIES_BT709) {
    return dfd.transferFunction === KHR_DF_TRANSFER_SRGB
      ? THREE.SRGBColorSpace
      : THREE.LinearSRGBColorSpace;
  }
  if (dfd.colorPrimaries === KHR_DF_PRIMARIES_DISPLAYP3) {
    return (
      dfd.transferFunction === KHR_DF_TRANSFER_SRGB
        ? DisplayP3ColorSpace
        : LinearDisplayP3ColorSpace
    ) as THREE.ColorSpace;
  }
  if (dfd.colorPrimaries === KHR_DF_PRIMARIES_UNSPECIFIED) {
    return THREE.NoColorSpace;
  }
  return THREE.NoColorSpace;
}

async function createRawKtx2Texture(container: Ktx2Container): Promise<THREE.CompressedTexture> {
  const { vkFormat } = container;
  const format = KTX2_FORMAT_MAP[vkFormat];
  const type = KTX2_TYPE_MAP[vkFormat];
  if (format === undefined || type === undefined) {
    throw new Error(`CspSafeKTX2Loader: Unsupported vkFormat ${vkFormat}`);
  }

  let zstd: ZSTDDecoder | null = null;
  if (container.supercompressionScheme === KHR_SUPERCOMPRESSION_ZSTD) {
    if (!sharedZstdDecoderPromise) {
      sharedZstdDecoderPromise = (async () => {
        const dec = new ZSTDDecoder();
        await dec.init();
        return dec;
      })().catch((err) => {
        sharedZstdDecoderPromise = null;
        throw err;
      });
    }
    zstd = await sharedZstdDecoderPromise;
  }

  const mipmaps: Array<{
    data: Uint8Array | Uint16Array | Uint32Array | Float32Array;
    width: number;
    height: number;
    depth: number;
  }> = [];

  for (let levelIndex = 0; levelIndex < container.levels.length; levelIndex++) {
    const levelWidth = Math.max(1, container.pixelWidth >> levelIndex);
    const levelHeight = Math.max(1, container.pixelHeight >> levelIndex);
    const levelDepth = container.pixelDepth ? Math.max(1, container.pixelDepth >> levelIndex) : 0;
    const level = container.levels[levelIndex]!;

    let levelData: Uint8Array;
    if (container.supercompressionScheme === KHR_SUPERCOMPRESSION_NONE) {
      levelData = level.levelData;
    } else if (container.supercompressionScheme === KHR_SUPERCOMPRESSION_ZSTD && zstd) {
      levelData = zstd.decode(level.levelData, level.uncompressedByteLength);
    } else {
      throw new Error(
        `CspSafeKTX2Loader: Unsupported supercompressionScheme ${container.supercompressionScheme}`,
      );
    }

    let data: Uint8Array | Uint16Array | Uint32Array | Float32Array;
    if (type === THREE.FloatType) {
      data = new Float32Array(
        levelData.buffer,
        levelData.byteOffset,
        levelData.byteLength / Float32Array.BYTES_PER_ELEMENT,
      );
    } else if (type === THREE.HalfFloatType || type === THREE.UnsignedShortType) {
      data = new Uint16Array(
        levelData.buffer,
        levelData.byteOffset,
        levelData.byteLength / Uint16Array.BYTES_PER_ELEMENT,
      );
    } else if (type === THREE.UnsignedInt5999Type || type === THREE.UnsignedInt101111Type) {
      data = new Uint32Array(
        levelData.buffer,
        levelData.byteOffset,
        levelData.byteLength / Uint32Array.BYTES_PER_ELEMENT,
      );
    } else {
      data = levelData;
    }

    mipmaps.push({ data, width: levelWidth, height: levelHeight, depth: levelDepth });
  }

  const useMipmaps = container.levelCount === 0 || mipmaps.length > 1;
  let tex: THREE.Texture;

  if (UNCOMPRESSED_RAW_FORMATS.has(format)) {
    const dataTex =
      container.pixelDepth === 0
        ? new THREE.DataTexture(
            mipmaps[0]!.data,
            container.pixelWidth,
            container.pixelHeight,
          )
        : new THREE.Data3DTexture(
            mipmaps[0]!.data,
            container.pixelWidth,
            container.pixelHeight,
            container.pixelDepth,
          );
    (dataTex as unknown as { mipmaps: typeof mipmaps }).mipmaps = mipmaps;
    dataTex.minFilter = useMipmaps ? THREE.NearestMipmapNearestFilter : THREE.NearestFilter;
    dataTex.magFilter = THREE.NearestFilter;
    dataTex.generateMipmaps = container.levelCount === 0;
    (dataTex as unknown as { normalized: boolean }).normalized =
      NORMALIZED_VK_FORMATS.has(vkFormat);
    tex = dataTex;
  } else {
    if (container.pixelDepth > 0) {
      throw new Error('CspSafeKTX2Loader: Unsupported compressed pixelDepth > 0');
    }
    if (container.faceCount === 6) {
      const faces: Array<{
        mipmaps: THREE.CompressedTextureMipmap[];
        width: number;
        height: number;
      }> = [];
      for (let face = 0; face < 6; face++) {
        const faceMipmaps: THREE.CompressedTextureMipmap[] = [];
        for (const mip of mipmaps) {
          const faceLen = mip.data.length / 6;
          faceMipmaps.push({
            data: mip.data.subarray(face * faceLen, (face + 1) * faceLen) as Uint8Array,
            width: mip.width,
            height: mip.height,
          });
        }
        faces.push({
          mipmaps: faceMipmaps,
          width: container.pixelWidth,
          height: container.pixelHeight,
        });
      }
      tex = new THREE.CompressedCubeTexture(faces, format as THREE.CompressedPixelFormat, type);
    } else {
      tex = new THREE.CompressedTexture(
        mipmaps as unknown as THREE.CompressedTextureMipmap[],
        container.pixelWidth,
        container.pixelHeight,
        format as THREE.CompressedPixelFormat,
        type,
      );
    }
    tex.minFilter = useMipmaps ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
  }

  tex.type = type;
  tex.format = format as THREE.PixelFormat;
  tex.colorSpace = parseKtx2ColorSpace(container);
  tex.needsUpdate = true;
  return tex as THREE.CompressedTexture;
}

/**
 * Standalone Strict-CSP `KTX2Loader` replacement compatible with `THREE.GLTFLoader.setKTX2Loader()`.
 *
 * Unlike Three.js's upstream `KTX2Loader`:
 * 1. Never imports `three/addons/loaders/KTX2Loader.js`, eliminating the dead `57.5 KiB`
 *    `basis_transcoder-*.js` duplicate asset and all `URL.createObjectURL(new Blob(...))` worker code.
 * 2. Spawns the static Vite ES module worker (`basis-transcoder.worker.ts?worker&url`),
 *    keeping the document & simulation worker strictly `worker-src 'self'` and free of `'unsafe-eval'`.
 * 3. Cleans up `transcoderPending` & `transcoderBinary` on transient failure and `dispose()`.
 */
export class CspSafeKTX2Loader extends THREE.Loader {
  public readonly isKTX2Loader = true;
  public transcoderPath = '';
  public transcoderBinary: ArrayBuffer | null = null;
  public transcoderPending: Promise<void> | null = null;
  public readonly workerPool = new WorkerPool();
  public workerSourceURL = '';
  public workerConfig: BasisWorkerSupportConfig | null = null;

  constructor(manager?: THREE.LoadingManager) {
    super(manager);
  }

  public setTranscoderPath(path: string): this {
    this.transcoderPath = path;
    return this;
  }

  public setWorkerLimit(workerLimit: number): this {
    this.workerPool.setWorkerLimit(workerLimit);
    return this;
  }

  public detectSupport(renderer: WebGPURenderer | THREE.WebGLRenderer): this {
    const maybeWebGpu = renderer as unknown as {
      isWebGPURenderer?: boolean;
      hasFeature?: (name: string) => boolean;
      extensions?: {
        has: (name: string) => boolean;
        get: (name: string) => { getSupportedProfiles?: () => string[] } | null;
      };
    };

    if (maybeWebGpu.isWebGPURenderer === true && typeof maybeWebGpu.hasFeature === 'function') {
      const hasBc = maybeWebGpu.hasFeature('texture-compression-bc');
      this.workerConfig = {
        astcSupported: maybeWebGpu.hasFeature('texture-compression-astc'),
        astcHDRSupported: false,
        etc1Supported: false,
        etc2Supported: maybeWebGpu.hasFeature('texture-compression-etc2'),
        dxtSupported: hasBc,
        bptcSupported: hasBc,
        pvrtcSupported: false,
      };
    } else if (maybeWebGpu.extensions) {
      const ext = maybeWebGpu.extensions;
      const astcExt = ext.has('WEBGL_compressed_texture_astc')
        ? ext.get('WEBGL_compressed_texture_astc')
        : null;
      this.workerConfig = {
        astcSupported: Boolean(astcExt),
        astcHDRSupported: Boolean(astcExt?.getSupportedProfiles?.().includes('hdr')),
        etc1Supported: ext.has('WEBGL_compressed_texture_etc1'),
        etc2Supported: ext.has('WEBGL_compressed_texture_etc'),
        dxtSupported: ext.has('WEBGL_compressed_texture_s3tc'),
        bptcSupported: ext.has('EXT_texture_compression_bptc'),
        pvrtcSupported:
          ext.has('WEBGL_compressed_texture_pvrtc') ||
          ext.has('WEBKIT_WEBGL_compressed_texture_pvrtc'),
      };
    } else {
      this.workerConfig = {
        astcSupported: false,
        astcHDRSupported: false,
        etc1Supported: false,
        etc2Supported: false,
        dxtSupported: false,
        bptcSupported: false,
        pvrtcSupported: false,
      };
    }

    return this;
  }

  public init(): Promise<void> {
    if (!this.transcoderPending) {
      const binaryLoader = new THREE.FileLoader(this.manager);
      binaryLoader.setWithCredentials(this.withCredentials);
      binaryLoader.setResponseType('arraybuffer');

      let binaryPromise: Promise<ArrayBuffer>;
      if (this.transcoderPath === '') {
        binaryPromise = binaryLoader.loadAsync(BASIS_TRANSCODER_WASM_URL) as Promise<ArrayBuffer>;
      } else {
        binaryLoader.setPath(this.transcoderPath);
        binaryPromise = binaryLoader.loadAsync('basis_transcoder.wasm') as Promise<ArrayBuffer>;
      }

      this.transcoderPending = binaryPromise.then(
        (binaryContent) => {
          this.transcoderBinary = binaryContent;
          this.workerSourceURL = BASIS_TRANSCODER_WORKER_URL;

          this.workerPool.setWorkerCreator(() => {
            const worker = new Worker(BASIS_TRANSCODER_WORKER_URL, {
              type: 'module',
              name: 'gerry-engine-basis-transcoder',
            });
            const transcoderBinary = binaryContent.slice(0);
            worker.postMessage(
              { type: 'init', config: this.workerConfig, transcoderBinary },
              [transcoderBinary],
            );
            return worker;
          });
        },
        (err) => {
          // Clear poisoned promise so a transient fetch failure can be retried cleanly
          this.transcoderPending = null;
          throw err;
        },
      );
    }
    return this.transcoderPending;
  }

  public override load(
    url: string,
    onLoad: (texture: THREE.CompressedTexture) => void,
    onProgress?: (event: ProgressEvent) => void,
    onError?: (err: unknown) => void,
  ): void {
    if (this.workerConfig === null) {
      throw new Error('THREE.KTX2Loader: Missing initialization with `.detectSupport( renderer )`.');
    }
    const loader = new THREE.FileLoader(this.manager);
    loader.setPath(this.path);
    loader.setCrossOrigin(this.crossOrigin);
    loader.setWithCredentials(this.withCredentials);
    loader.setRequestHeader(this.requestHeader);
    loader.setResponseType('arraybuffer');
    loader.load(
      url,
      (buffer) => {
        this.parse(buffer as ArrayBuffer, onLoad, onError);
      },
      onProgress,
      onError,
    );
  }

  public parse(
    buffer: ArrayBuffer,
    onLoad?: (texture: THREE.CompressedTexture) => void,
    onError?: (err: unknown) => void,
  ): Promise<void> {
    if (this.workerConfig === null) {
      throw new Error('THREE.KTX2Loader: Missing initialization with `.detectSupport( renderer )`.');
    }

    const cachedTask = ktx2TaskCache.get(buffer);
    if (cachedTask) {
      return cachedTask.promise.then(
        (tex) => {
          onLoad?.(tex);
        },
        (err) => {
          onError?.(err);
        },
      );
    }

    const promise = this.createTextureFromBuffer(buffer);
    ktx2TaskCache.set(buffer, { promise });
    return promise.then(
      (tex) => {
        onLoad?.(tex);
      },
      (err) => {
        onError?.(err);
      },
    );
  }

  private async createTextureFromBuffer(buffer: ArrayBuffer): Promise<THREE.CompressedTexture> {
    const container = readKtx2Container(new Uint8Array(buffer));
    const dfd0 = container.dataFormatDescriptor[0];
    const isBasisHDR =
      container.vkFormat === VK_FORMAT_ASTC_4x4_SFLOAT_BLOCK_EXT && dfd0?.colorModel === 0xa7;
    const needsTranscoder =
      container.vkFormat === VK_FORMAT_UNDEFINED ||
      (isBasisHDR && !this.workerConfig?.astcHDRSupported);

    if (!needsTranscoder) {
      return createRawKtx2Texture(container);
    }

    await this.init();
    const message = (await this.workerPool.postMessage(
      { type: 'transcode', buffer },
      [buffer],
    )) as MessageEvent<BasisTranscodeWorkerResult>;
    return this.createTextureFromTranscodeResult(message.data, container);
  }

  private createTextureFromTranscodeResult(
    transcodeResult: BasisTranscodeWorkerResult,
    container: Ktx2Container,
  ): THREE.CompressedTexture {
    const {
      type: messageType,
      error,
      data: { faces, width, height, format, type, dfdFlags },
    } = transcodeResult;

    if (messageType === 'error') {
      throw new Error(error ?? 'CspSafeKTX2Loader: Basis transcode worker error');
    }

    let texture: THREE.CompressedTexture;
    if (container.faceCount === 6) {
      texture = new THREE.CompressedCubeTexture(faces, format, type) as unknown as THREE.CompressedTexture;
    } else {
      const mipmaps = faces[0]!.mipmaps;
      texture =
        container.layerCount > 1
          ? new THREE.CompressedArrayTexture(mipmaps, width, height, container.layerCount, format, type)
          : new THREE.CompressedTexture(mipmaps, width, height, format, type);
    }

    texture.minFilter =
      faces[0]!.mipmaps.length === 1 ? THREE.LinearFilter : THREE.LinearMipmapLinearFilter;
    texture.magFilter = THREE.LinearFilter;
    texture.generateMipmaps = false;
    texture.needsUpdate = true;
    texture.colorSpace = parseKtx2ColorSpace(container);
    texture.premultiplyAlpha = Boolean(dfdFlags & KHR_DF_FLAG_ALPHA_PREMULTIPLIED);
    return texture;
  }

  public dispose(): void {
    this.workerPool.dispose();
    // Static module URL (not a Blob URL) — never call URL.revokeObjectURL
    this.workerSourceURL = '';
    this.transcoderPending = null;
    this.transcoderBinary = null;
  }
}

interface GltfParserLike {
  readonly json: {
    readonly textures?: ReadonlyArray<{
      readonly name?: string;
      readonly source?: number;
      readonly sampler?: number;
      readonly extensions?: Record<string, { readonly source?: number }>;
    }>;
    readonly images?: ReadonlyArray<{
      readonly name?: string;
      readonly uri?: string;
      readonly bufferView?: number;
      readonly mimeType?: string;
    }>;
    readonly samplers?: ReadonlyArray<{
      readonly magFilter?: number;
      readonly minFilter?: number;
      readonly wrapS?: number;
      readonly wrapT?: number;
    }>;
  };
  readonly sourceCache: Record<number, Promise<THREE.Texture>>;
  readonly textureCache: Record<string, Promise<THREE.Texture | null>>;
  readonly associations: Map<unknown, unknown>;
  getDependency(type: 'bufferView', index: number): Promise<ArrayBuffer>;
}

const DATA_IMAGE_URI_RE = /^data:([^;,]+)(;base64)?,(.*)$/i;

function decodeDataUriToBlob(uri: string): Blob | null {
  const match = DATA_IMAGE_URI_RE.exec(uri);
  if (!match) return null;
  const mimeType = match[1] || 'application/octet-stream';
  const isBase64 = Boolean(match[2]);
  const payload = match[3] ?? '';
  if (isBase64) {
    const binary = atob(payload);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new Blob([bytes], { type: mimeType });
  }
  const decoded = decodeURIComponent(payload);
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i++) {
    bytes[i] = decoded.charCodeAt(i) & 0xff;
  }
  return new Blob([bytes], { type: mimeType });
}

/**
 * Registers a CSP-strict `GLTFLoader` plugin that decodes embedded GLB `bufferView` images
 * (and inline `data:image/...` URIs) directly via `createImageBitmap(blob)` without creating
 * `blob:` Object URLs or invoking `ImageBitmapLoader`'s `fetch('blob:...')`, preserving strict
 * `connect-src 'self'` compliance on both Main Thread and Dedicated Workers.
 */
export function registerCspSafeGlbImagePlugin(gltfLoader: GLTFLoader): void {
  const pluginFactory = (rawParser: unknown) => {
    const parser = rawParser as unknown as GltfParserLike;
    return {
      name: 'gerry-engine-csp-safe-glb-images',
      loadTexture(textureIndex: number): Promise<THREE.Texture> | null {
        if (typeof createImageBitmap !== 'function') {
          return null;
        }
        const json = parser.json;
        const textureDef = json.textures?.[textureIndex];
        if (!textureDef) return null;

        // Leave KHR_texture_basisu to GLTFTextureBasisUExtension -> CspSafeKTX2Loader
        if (textureDef.extensions?.KHR_texture_basisu) {
          return null;
        }

        const sourceIndex =
          textureDef.extensions?.EXT_texture_webp?.source ??
          textureDef.extensions?.EXT_texture_avif?.source ??
          textureDef.source;
        if (sourceIndex === undefined) return null;

        const sourceDef = json.images?.[sourceIndex];
        if (!sourceDef) return null;

        const isBufferView = sourceDef.bufferView !== undefined;
        const isDataUri = typeof sourceDef.uri === 'string' && sourceDef.uri.startsWith('data:');
        if (!isBufferView && !isDataUri) {
          return null;
        }

        const cacheKey = `${sourceDef.uri || sourceDef.bufferView}:${textureDef.sampler}`;
        const cachedTex = parser.textureCache[cacheKey];
        if (cachedTex) {
          return cachedTex as Promise<THREE.Texture>;
        }

        let sourcePromise = parser.sourceCache[sourceIndex];
        if (!sourcePromise) {
          sourcePromise = (async () => {
            let blob: Blob | null;
            if (isBufferView) {
              const bufferView = await parser.getDependency('bufferView', sourceDef.bufferView!);
              blob = new Blob([bufferView], { type: sourceDef.mimeType || 'image/png' });
            } else {
              blob = decodeDataUriToBlob(sourceDef.uri!);
            }
            if (!blob) {
              throw new Error(`CspSafeGlbImagePlugin: invalid embedded image source ${sourceIndex}`);
            }
            const bitmap = await createImageBitmap(blob, {
              premultiplyAlpha: 'none',
              colorSpaceConversion: 'none',
            });
            const tex = new THREE.Texture(bitmap);
            tex.needsUpdate = true;
            return tex;
          })();
          parser.sourceCache[sourceIndex] = sourcePromise;
        } else {
          sourcePromise = sourcePromise.then((tex) => tex.clone());
        }

        const texturePromise = sourcePromise
          .then((texture) => {
            texture.flipY = false;
            texture.name = textureDef.name || sourceDef.name || '';
            const sampler =
              textureDef.sampler !== undefined ? json.samplers?.[textureDef.sampler] : undefined;
            texture.magFilter =
              (sampler?.magFilter !== undefined
                ? (GLTF_WEBGL_FILTERS[sampler.magFilter] as THREE.MagnificationTextureFilter | undefined)
                : undefined) ?? THREE.LinearFilter;
            texture.minFilter =
              (sampler?.minFilter !== undefined ? GLTF_WEBGL_FILTERS[sampler.minFilter] : undefined) ??
              THREE.LinearMipmapLinearFilter;
            texture.wrapS =
              (sampler?.wrapS !== undefined ? GLTF_WEBGL_WRAPPINGS[sampler.wrapS] : undefined) ??
              THREE.RepeatWrapping;
            texture.wrapT =
              (sampler?.wrapT !== undefined ? GLTF_WEBGL_WRAPPINGS[sampler.wrapT] : undefined) ??
              THREE.RepeatWrapping;
            texture.generateMipmaps =
              texture.minFilter !== THREE.NearestFilter && texture.minFilter !== THREE.LinearFilter;
            parser.associations.set(texture, { textures: textureIndex });
            return texture;
          })
          .catch(() => null);

        parser.textureCache[cacheKey] = texturePromise;
        return texturePromise as Promise<THREE.Texture>;
      },
    };
  };
  const withCallbacks = gltfLoader as unknown as { pluginCallbacks?: Array<(p: unknown) => unknown> };
  if (Array.isArray(withCallbacks.pluginCallbacks)) {
    // Run BEFORE Three's built-in GLTFTextureWebPExtension / GLTFTextureAVIFExtension so WEBP/AVIF GLBs avoid `blob:` URLs too.
    withCallbacks.pluginCallbacks.unshift(pluginFactory);
  } else {
    gltfLoader.register(pluginFactory as unknown as Parameters<GLTFLoader['register']>[0]);
  }
}

export type GpuCompressedBlockKind = 'bc7-astc4x4' | 'bc1-etc2' | 'rgba8' | 'rgba16f';

export type ResidencyPlannerOp =
  | 'none'
  | 'load'
  | 'upgrade-lod'
  | 'downgrade-lod'
  | 'evict'
  | 'retire-dispose';

export interface ResidencyPlannerCommand {
  readonly assetKey: string;
  readonly assetId?: number;
  readonly op: ResidencyPlannerOp;
  readonly targetTier?: number;
  readonly estBytes?: number;
}

export interface ResidencyPlannerAdapter {
  /** Registers or touches a resident asset under the unified planner budget. */
  touchOrInsert(
    key: string,
    estBytes: number,
    pinned: boolean,
    kind: 'ktx2' | 'gltf',
  ): readonly string[] | void;
  /** Selects eviction victims in zero-allocation visitor order while `visitor(key)` returns `true`. */
  selectEvictionVictims?(
    neededBytes: number,
    visitor: (victimKey: string) => boolean,
  ): void;
  /** Notifies the planner when an asset is evicted or removed. */
  onEvicted?(key: string): void;
  /** Advances the planner frame clock and optionally returns pending residency commands. */
  advanceFrame?(frameIndex: number): readonly ResidencyPlannerCommand[] | void;
  /** Returns whether a new GPU upload/upgrade is allowed within `maxInFlightUploads`. */
  canStartUpload?(): boolean;
}

export interface AssetStreamerOptions {
  readonly maxTextureVramBytes?: number;
  readonly maxConcurrentLoads?: number;
  readonly maxInFlightUploads?: number;
  readonly mobile?: boolean;
  readonly retireDelayFrames?: number;
  readonly basisTranscoderPath?: string;
  readonly baseUrl?: string;
  readonly onEvict?: (record: StreamedTextureRecord) => void;
  readonly residencyPlanner?: ResidencyPlannerAdapter | null;
}

export interface StreamedTextureRecord {
  readonly key: string;
  readonly texture: THREE.Texture;
  readonly vramBytes: number;
  lastUsedTick: number;
  pinned: boolean;
}

interface StreamedGltfRecord {
  readonly key: string;
  readonly gltf: GLTF;
  readonly vramBytes: number;
  lastUsedTick: number;
  pinned: boolean;
}

export interface StreamRequestOptions {
  readonly key: string;
  readonly url: string;
  /** Bounding sphere radius in world meters (for solid-angle priority). */
  readonly boundingRadius: number;
  /** Squared distance to camera in world meters^2. */
  readonly distanceSq: number;
  readonly blockKind?: GpuCompressedBlockKind;
  readonly pinned?: boolean;
  readonly isUpgrade?: boolean;
  readonly signal?: AbortSignal;
}

const FOUR_BPP_FORMATS = new Set<number>([
  THREE.RGB_S3TC_DXT1_Format,
  THREE.RGBA_S3TC_DXT1_Format,
  THREE.RGB_ETC1_Format,
  THREE.RGB_ETC2_Format,
  THREE.RGB_PVRTC_4BPPV1_Format,
  THREE.RGBA_PVRTC_4BPPV1_Format,
]);

/**
 * Infers the actual GPU block/texel storage class from a transcoded `THREE.Texture` so
 * fallback RGBA32/HalfFloat transcoding never under-counts LRU VRAM budgets by 4x-8x.
 */
export function inferCompressedBlockKind(
  texture: THREE.Texture,
  fallbackKind: GpuCompressedBlockKind = 'bc7-astc4x4',
): GpuCompressedBlockKind {
  const fmt = texture.format as number;
  const typ = texture.type as number;
  if (fmt === THREE.RGBAFormat || fmt === THREE.RGBFormat) {
    return typ === THREE.HalfFloatType || typ === THREE.FloatType ? 'rgba16f' : 'rgba8';
  }
  if (FOUR_BPP_FORMATS.has(fmt)) {
    return 'bc1-etc2';
  }
  if (
    fmt === THREE.RGBA_BPTC_Format ||
    fmt === THREE.RGB_BPTC_UNSIGNED_Format ||
    fmt === THREE.RGBA_ASTC_4x4_Format ||
    fmt === THREE.RGBA_ETC2_EAC_Format ||
    fmt === THREE.RGBA_S3TC_DXT5_Format
  ) {
    return 'bc7-astc4x4';
  }
  return fallbackKind;
}

/**
 * Computes exact GPU VRAM footprint (including `4/3` full mipmap pyramid) for block-compressed
 * and uncompressed textures (`RTR4` §6.2: BC7 / ASTC 4x4 = 8 bpp = 1 B/px; BC1 / ETC2 RGB = 4 bpp = 0.5 B/px).
 */
export function estimateTextureVramBytes(
  width: number,
  height: number,
  kind: GpuCompressedBlockKind = 'bc7-astc4x4',
  withMipmaps = true,
): number {
  const w = Math.max(4, width);
  const h = Math.max(4, height);
  let bytesPerPixel = 1.0;
  if (kind === 'bc1-etc2') bytesPerPixel = 0.5;
  else if (kind === 'rgba8') bytesPerPixel = 4.0;
  else if (kind === 'rgba16f') bytesPerPixel = 8.0;

  const baseBytes = Math.ceil(w * h * bytesPerPixel);
  return withMipmaps ? Math.ceil((baseBytes * 4) / 3) : baseBytes;
}

/** Projected solid-angle streaming priority: `r^2 / max(d^2, 1e-3)`. */
export function computeSolidAnglePriority(
  boundingRadius: number,
  distanceSq: number,
): number {
  const r = Math.max(0.01, boundingRadius);
  const d2 = Math.max(1e-3, distanceSq);
  return (r * r) / d2;
}

interface PendingTextureJob {
  readonly options: StreamRequestOptions;
  readonly priority: number;
  readonly abortController: AbortController;
  readonly resolve: (tex: THREE.Texture) => void;
  readonly reject: (err: unknown) => void;
}

interface PendingUpgradeJob<T = unknown> {
  readonly key: string;
  readonly run: () => Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (err: unknown) => void;
}

interface PendingRetirementEntry {
  readonly kind: 'texture' | 'gltf';
  readonly resource: THREE.Texture | GLTF;
  readonly ownedTextures?: readonly THREE.Texture[];
  readonly retireFrame: number;
}

interface InFlightStreamEntry {
  readonly key: string;
  readonly promise: Promise<THREE.Texture>;
  readonly abortController: AbortController;
  activeWaiters: number;
  readonly cleanups: Set<() => void>;
}

function resolveDefaultTranscoderPath(_baseUrl?: string, explicitPath?: string): string {
  // Default to '' so CspSafeKTX2Loader uses Vite-bundled `basis_transcoder.wasm` instead of a
  // non-existent `basis/` directory; honor explicit non-empty overrides verbatim.
  return explicitPath ? explicitPath : '';
}

function estimateSingleTextureBytes(tex: THREE.Texture): number {
  const img = tex.image as { width?: number; height?: number } | undefined;
  const w = typeof img?.width === 'number' && img.width > 0 ? img.width : 0;
  const h = typeof img?.height === 'number' && img.height > 0 ? img.height : 0;
  if (w === 0 || h === 0) return 0;
  const kind = inferCompressedBlockKind(tex, 'rgba8');
  const hasMips =
    (Array.isArray((tex as THREE.CompressedTexture).mipmaps) &&
      (tex as THREE.CompressedTexture).mipmaps.length > 1) ||
    tex.generateMipmaps;
  return estimateTextureVramBytes(w, h, kind, hasMips);
}

function estimateGltfGpuBytes(gltf: GLTF): number {
  let total = 0;
  const seenArrays = new Set<object>();
  const seenTextures = new Set<THREE.Texture>();
  let hasResource = false;

  gltf.scene?.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry) {
      hasResource = true;
      for (const attr of Object.values(mesh.geometry.attributes)) {
        if (attr && attr.array && !seenArrays.has(attr.array)) {
          seenArrays.add(attr.array);
          total += attr.array.byteLength;
        }
      }
      const idx = mesh.geometry.index;
      if (idx && idx.array && !seenArrays.has(idx.array)) {
        seenArrays.add(idx.array);
        total += idx.array.byteLength;
      }
    }
    const mats = Array.isArray(mesh.material)
      ? mesh.material
      : mesh.material
        ? [mesh.material]
        : [];
    for (const m of mats) {
      if (!m) continue;
      hasResource = true;
      const rec = m as unknown as Record<string, unknown>;
      for (const slot of MATERIAL_TEXTURE_SLOTS) {
        const tex = rec[slot];
        if (tex && (tex as THREE.Texture).isTexture) {
          const t = tex as THREE.Texture;
          if (!seenTextures.has(t)) {
            seenTextures.add(t);
            total += Math.max(256, estimateSingleTextureBytes(t));
          }
        }
      }
    }
  });

  if (!hasResource) return 0;
  return Math.max(256, total);
}

function disposeGltfSceneResources(
  gltf: GLTF,
  disposedResources?: WeakSet<object>,
  protectedTextures?: ReadonlySet<THREE.Texture>,
  fallbackTexture?: THREE.Texture | null,
): void {
  const seenTextures = new Set<THREE.Texture>();
  gltf.scene?.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    if (mesh.geometry && typeof mesh.geometry.dispose === 'function') {
      if (!disposedResources || !disposedResources.has(mesh.geometry)) {
        disposedResources?.add(mesh.geometry);
        mesh.geometry.dispose();
      }
    }
    const mats = Array.isArray(mesh.material)
      ? mesh.material
      : mesh.material
        ? [mesh.material]
        : [];
    for (const m of mats) {
      if (!m) continue;
      const rec = m as unknown as Record<string, unknown>;
      for (const slot of MATERIAL_TEXTURE_SLOTS) {
        const tex = rec[slot];
        if (tex && typeof (tex as THREE.Texture).dispose === 'function') {
          const t = tex as THREE.Texture;
          if (
            t !== fallbackTexture &&
            !seenTextures.has(t) &&
            !protectedTextures?.has(t) &&
            (!disposedResources || !disposedResources.has(t))
          ) {
            seenTextures.add(t);
            disposedResources?.add(t);
            t.dispose();
          }
        }
      }
      if (typeof m.dispose === 'function' && (!disposedResources || !disposedResources.has(m))) {
        disposedResources?.add(m);
        m.dispose();
      }
    }
  });
}

/**
 * Traverses a Three.js scene/object hierarchy and rebinds any material texture slots
 * pointing to `evictedTexture` back to `fallbackTexture` (marks `material.needsUpdate = true`).
 */
export function rebindEvictedTextureInObject(
  root: THREE.Object3D,
  evictedTexture: THREE.Texture,
  fallbackTexture: THREE.Texture,
): number {
  let reboundSlots = 0;
  root.traverse((obj) => {
    const mesh = obj as THREE.Mesh;
    const mats = Array.isArray(mesh.material)
      ? mesh.material
      : mesh.material
        ? [mesh.material]
        : [];
    for (const m of mats) {
      if (!m) continue;
      const rec = m as unknown as Record<string, unknown>;
      let updated = false;
      for (const slot of MATERIAL_TEXTURE_SLOTS) {
        if (rec[slot] === evictedTexture) {
          rec[slot] = fallbackTexture;
          updated = true;
          reboundSlots += 1;
        }
      }
      if (updated) {
        m.needsUpdate = true;
      }
    }
  });
  return reboundSlots;
}

/**
 * SOTA KTX2 (Basis UASTC+Zstd / ETC1S -> BC7 / ASTC / ETC2 worker pool) + glTF (`EXT_meshopt_compression`)
 * progressive asset streamer with resident `64x64` mip-tail fallback and deterministic LRU VRAM eviction.
 */
export class AssetStreamer {
  private readonly maxVramBytes: number;
  private readonly maxConcurrentLoads: number;
  private readonly maxInFlightUploads: number;
  private readonly retireDelayFrames: number;
  private readonly defaultTranscoderPath: string;
  private readonly onEvict?: (record: StreamedTextureRecord) => void;
  private residencyPlanner: ResidencyPlannerAdapter | null = null;
  private readonly evictionListeners = new Set<(record: StreamedTextureRecord) => void>();
  private readonly trackedBindings = new Map<
    THREE.Texture,
    Set<{ material: object; slot: string }>
  >();
  private baseEngineVramBytes = 0;
  private residentVramBytes = 0;
  private accessTick = 0;
  private currentFrameIndex = 0;
  private disposed = false;

  private readonly cache = new Map<string, StreamedTextureRecord>();
  private readonly inFlight = new Map<string, InFlightStreamEntry>();
  private readonly gltfCache = new Map<string, StreamedGltfRecord>();
  private readonly gltfInFlight = new Map<string, Promise<GLTF>>();
  private readonly activeControllers = new Set<AbortController>();
  private readonly queue: PendingTextureJob[] = [];
  private queueDirty = false;
  private readonly upgradeQueue: PendingUpgradeJob[] = [];
  private readonly pendingRetirements: PendingRetirementEntry[] = [];
  private readonly pendingRetireSet = new WeakSet<object>();
  private readonly disposedResources = new WeakSet<object>();
  private activeLoads = 0;
  private activeUploads = 0;

  private boundRenderer: WebGPURenderer | null = null;
  private initLoadersPromise: Promise<void> | null = null;
  private ktx2Loader: CspSafeKTX2Loader | null = null;
  private gltfLoader: GLTFLoader | null = null;
  private readonly fallbackMipTail: THREE.DataTexture;

  constructor(options?: AssetStreamerOptions) {
    // Default 512 MiB VRAM cap (Desktop: 768 MiB, Mobile: 256 MiB)
    this.maxVramBytes = options?.maxTextureVramBytes ?? 512 * 1024 * 1024;
    this.maxConcurrentLoads = Math.max(1, options?.maxConcurrentLoads ?? 4);
    const uploadCap = options?.mobile ? 1 : 2;
    this.maxInFlightUploads = Math.max(
      1,
      Math.min(uploadCap, Math.floor(options?.maxInFlightUploads ?? uploadCap)),
    );
    this.retireDelayFrames = Math.max(
      1,
      Math.floor(options?.retireDelayFrames ?? 3),
    );
    this.defaultTranscoderPath = resolveDefaultTranscoderPath(
      options?.baseUrl,
      options?.basisTranscoderPath,
    );
    this.onEvict = options?.onEvict;
    this.residencyPlanner = options?.residencyPlanner ?? null;
    this.fallbackMipTail = createFallbackMipTailTexture();
  }

  public get inFlightUploads(): number {
    return this.activeUploads;
  }

  public get maxInFlightUploadLimit(): number {
    return this.maxInFlightUploads;
  }

  public get pendingRetirementCount(): number {
    return this.pendingRetirements.length;
  }

  public setResidencyPlanner(adapter: ResidencyPlannerAdapter | null): void {
    this.residencyPlanner = adapter;
  }

  public getResidencyPlanner(): ResidencyPlannerAdapter | null {
    return this.residencyPlanner;
  }

  public get vramUsedBytes(): number {
    return this.baseEngineVramBytes + this.residentVramBytes;
  }

  public get baseVramBytes(): number {
    return this.baseEngineVramBytes;
  }

  public get streamedVramBytes(): number {
    return this.residentVramBytes;
  }

  public get isLoadersInitialized(): boolean {
    return this.ktx2Loader !== null && this.gltfLoader !== null;
  }

  /** Attaches an initialized renderer for lazy on-demand `initLoaders()` when first asset loads. */
  public bindRenderer(renderer: WebGPURenderer): void {
    this.boundRenderer = renderer;
  }

  /** Records fixed/resident GPU render-target, shadow-atlas, SSBO/DataTexture, and procedural PBR VRAM. */
  public setBaseEngineVramBytes(bytes: number): void {
    this.baseEngineVramBytes = Math.max(0, Math.floor(bytes));
    this.evictToFit(0);
  }

  public get vramBudgetBytes(): number {
    return this.maxVramBytes;
  }

  public get fallbackTexture(): THREE.DataTexture {
    return this.fallbackMipTail;
  }

  public get cachedCount(): number {
    return this.cache.size;
  }

  /**
   * Initializes standalone `CspSafeKTX2Loader` (calling `.detectSupport(renderer)` AFTER
   * `await renderer.init()`) and `GLTFLoader` wired to `MeshoptDecoder` Wasm SIMD + CSP-safe
   * `createImageBitmap` GLB embedded-image decoding.
   */
  public async initLoaders(
    renderer: WebGPURenderer,
    transcoderPath = this.defaultTranscoderPath,
    workerLimit?: number,
  ): Promise<void> {
    this.boundRenderer = renderer;
    await MeshoptDecoder.ready;

    const hwThreads =
      typeof navigator !== 'undefined' && navigator.hardwareConcurrency
        ? navigator.hardwareConcurrency
        : 4;
    const workers = Math.max(1, Math.min(4, workerLimit ?? hwThreads));

    // Dispose any prior KTX2Loader worker pool to prevent worker leaks on repeated initLoaders()
    if (this.ktx2Loader) {
      this.ktx2Loader.dispose();
      this.ktx2Loader = null;
    }

    const ktx2 = new CspSafeKTX2Loader();
    if (transcoderPath) {
      ktx2.setTranscoderPath(transcoderPath);
    }
    ktx2.setWorkerLimit(workers);
    ktx2.detectSupport(renderer);

    const gltf = new GLTFLoader();
    gltf.setKTX2Loader(ktx2 as unknown as Parameters<GLTFLoader['setKTX2Loader']>[0]);
    gltf.setMeshoptDecoder(
      MeshoptDecoder as unknown as Parameters<GLTFLoader['setMeshoptDecoder']>[0],
    );
    registerCspSafeGlbImagePlugin(gltf);

    this.ktx2Loader = ktx2;
    this.gltfLoader = gltf;
  }

  private async ensureLoadersInitialized(): Promise<void> {
    if (this.ktx2Loader && this.gltfLoader) return;
    if (!this.boundRenderer) {
      throw new Error('AssetStreamer.initLoaders(renderer) must be called before streaming assets');
    }
    if (!this.initLoadersPromise) {
      const targetRenderer = this.boundRenderer;
      this.initLoadersPromise = this.initLoaders(
        targetRenderer,
        this.defaultTranscoderPath,
        this.maxConcurrentLoads,
      ).finally(() => {
        this.initLoadersPromise = null;
      });
    }
    await this.initLoadersPromise;
  }

  /**
   * Registers an already-loaded or transcoded texture into the LRU VRAM tracker,
   * evicting least-recently-used unpinned textures if budget is exceeded.
   */
  public registerTexture(
    key: string,
    texture: THREE.Texture,
    vramBytes: number,
    pinned = false,
  ): StreamedTextureRecord {
    const existing = this.cache.get(key);
    if (existing) {
      this.touchCacheRecordMru(key, existing);
      existing.pinned = existing.pinned || pinned;
      if (texture !== existing.texture && !this.disposedResources.has(texture)) {
        this.disposedResources.add(texture);
        texture.dispose();
      }
      this.residencyPlanner?.touchOrInsert(key, existing.vramBytes, existing.pinned, 'ktx2');
      return existing;
    }

    this.evictToFit(vramBytes);

    const record: StreamedTextureRecord = {
      key,
      texture,
      vramBytes,
      lastUsedTick: ++this.accessTick,
      pinned,
    };
    this.cache.set(key, record);
    this.residentVramBytes += vramBytes;
    const plannerEvicts = this.residencyPlanner?.touchOrInsert(key, vramBytes, pinned, 'ktx2');
    if (Array.isArray(plannerEvicts)) {
      for (let i = 0; i < plannerEvicts.length; i++) {
        this.evictByKey(plannerEvicts[i]!);
      }
    }
    return record;
  }

  private touchCacheRecordMru(key: string, rec: StreamedTextureRecord): void {
    rec.lastUsedTick = ++this.accessTick;
    // O(1) Map move-to-back keeps `this.cache` in strict ascending LRU order with 0 sorts/allocs
    this.cache.delete(key);
    this.cache.set(key, rec);
  }

  private touchGltfRecordMru(key: string, rec: StreamedGltfRecord): void {
    rec.lastUsedTick = ++this.accessTick;
    this.gltfCache.delete(key);
    this.gltfCache.set(key, rec);
  }

  private rebindTextureSlotsToFallback(tex: THREE.Texture): void {
    const boundSlots = this.trackedBindings.get(tex);
    if (!boundSlots) return;
    for (const binding of boundSlots) {
      const matRec = binding.material as Record<string, unknown>;
      if (matRec[binding.slot] === tex) {
        matRec[binding.slot] = this.fallbackMipTail;
        if ('needsUpdate' in matRec) {
          matRec.needsUpdate = true;
        }
      }
    }
    this.trackedBindings.delete(tex);
  }

  private scheduleDeferredRetirement(
    kind: 'texture' | 'gltf',
    resource: THREE.Texture | GLTF,
    ownedTextures?: readonly THREE.Texture[],
  ): void {
    if (
      this.pendingRetireSet.has(resource as object) ||
      this.disposedResources.has(resource as object)
    ) {
      return;
    }
    this.pendingRetireSet.add(resource as object);
    this.pendingRetirements.push({
      kind,
      resource,
      ownedTextures,
      retireFrame: this.currentFrameIndex + this.retireDelayFrames,
    });
  }

  private retireEntryNow(entry: PendingRetirementEntry): void {
    if (entry.kind === 'texture') {
      const tex = entry.resource as THREE.Texture;
      if (tex !== this.fallbackMipTail && !this.disposedResources.has(tex)) {
        this.disposedResources.add(tex);
        tex.dispose();
      }
      return;
    }
    const gltf = entry.resource as GLTF;
    let protectedTextures: Set<THREE.Texture> | undefined;
    if (this.cache.size > 0) {
      protectedTextures = new Set<THREE.Texture>();
      for (const rec of this.cache.values()) {
        protectedTextures.add(rec.texture);
      }
    }
    if (entry.ownedTextures) {
      for (let i = 0; i < entry.ownedTextures.length; i++) {
        const tex = entry.ownedTextures[i]!;
        if (
          tex !== this.fallbackMipTail &&
          !protectedTextures?.has(tex) &&
          !this.disposedResources.has(tex)
        ) {
          this.disposedResources.add(tex);
          tex.dispose();
        }
      }
    }
    disposeGltfSceneResources(
      gltf,
      this.disposedResources,
      protectedTextures,
      this.fallbackMipTail,
    );
  }

  /**
   * Advances frame clock and disposes GPU resources whose 3-frame deferred retirement window
   * (`retireFrame <= frameIndex`) has elapsed (`0` double-dispose, `0` use-after-free).
   */
  private isTextureInCache(tex: THREE.Texture): boolean {
    if (this.cache.size === 0) return false;
    for (const rec of this.cache.values()) {
      if (rec.texture === tex) return true;
    }
    return false;
  }

  public advanceFrame(frameIndex: number): number {
    const safeFrame = Math.max(0, Math.floor(frameIndex));
    this.currentFrameIndex = safeFrame;
    this.residencyPlanner?.advanceFrame?.(safeFrame);

    let retiredCount = 0;
    if (this.pendingRetirements.length > 0) {
      let writeIdx = 0;
      for (let i = 0; i < this.pendingRetirements.length; i++) {
        const entry = this.pendingRetirements[i]!;
        if (entry.retireFrame <= safeFrame) {
          this.pendingRetireSet.delete(entry.resource as object);
          this.retireEntryNow(entry);
          retiredCount += 1;
        } else {
          this.pendingRetirements[writeIdx++] = entry;
        }
      }
      this.pendingRetirements.length = writeIdx;
    }

    if (
      (this.queue.length > 0 || this.upgradeQueue.length > 0) &&
      !this.disposed
    ) {
      this.pumpQueue();
    }

    return retiredCount;
  }

  private evictTextureRecord(victim: StreamedTextureRecord): void {
    this.cache.delete(victim.key);
    this.residentVramBytes = Math.max(0, this.residentVramBytes - victim.vramBytes);
    this.rebindTextureSlotsToFallback(victim.texture);
    this.onEvict?.(victim);
    for (const listener of this.evictionListeners) {
      listener(victim);
    }
    this.residencyPlanner?.onEvicted?.(victim.key);
    this.scheduleDeferredRetirement('texture', victim.texture);
  }

  private evictGltfRecord(victim: StreamedGltfRecord): void {
    this.gltfCache.delete(victim.key);
    this.residentVramBytes = Math.max(0, this.residentVramBytes - victim.vramBytes);
    const ownedTextures: THREE.Texture[] = [];
    const seen = new Set<THREE.Texture>();
    victim.gltf.scene?.traverse((obj) => {
      const mesh = obj as THREE.Mesh;
      const mats = Array.isArray(mesh.material)
        ? mesh.material
        : mesh.material
          ? [mesh.material]
          : [];
      for (const m of mats) {
        if (!m) continue;
        const rec = m as unknown as Record<string, unknown>;
        for (const slot of MATERIAL_TEXTURE_SLOTS) {
          const tex = rec[slot];
          if (tex && (tex as THREE.Texture).isTexture) {
            const t = tex as THREE.Texture;
            if (t !== this.fallbackMipTail && !this.isTextureInCache(t)) {
              if (!seen.has(t)) {
                seen.add(t);
                ownedTextures.push(t);
              }
              this.rebindTextureSlotsToFallback(t);
            }
          }
        }
      }
    });
    this.residencyPlanner?.onEvicted?.(victim.key);
    this.scheduleDeferredRetirement('gltf', victim.gltf, ownedTextures);
  }

  /** Evicts a cached texture or GLTF by key if unpinned, returning `true` if evicted. */
  public evictByKey(key: string): boolean {
    const texRec = this.cache.get(key);
    if (texRec && !texRec.pinned) {
      this.evictTextureRecord(texRec);
      return true;
    }
    const gltfRec = this.gltfCache.get(key);
    if (gltfRec && !gltfRec.pinned) {
      this.evictGltfRecord(gltfRec);
      return true;
    }
    return false;
  }

  /** Registers an additional eviction listener (returns unsubscribe callback). */
  public addEvictionListener(listener: (record: StreamedTextureRecord) => void): () => void {
    this.evictionListeners.add(listener);
    return () => {
      this.evictionListeners.delete(listener);
    };
  }

  /** Associates a streamed texture with `(material, slot)` so LRU eviction auto-rebinds it to `fallbackMipTail`. */
  public bindTextureSlot(texture: THREE.Texture, material: object, slot: string): void {
    let bindings = this.trackedBindings.get(texture);
    if (!bindings) {
      bindings = new Set();
      this.trackedBindings.set(texture, bindings);
    }
    bindings.add({ material, slot });
  }

  /** Tracks all standard PBR texture slots on a material/mesh hierarchy for automatic eviction fallback rebinding. */
  public trackMaterialSlots(materialOrObject: THREE.Material | THREE.Object3D): number {
    let tracked = 0;
    const attachMaterial = (mat: THREE.Material): void => {
      const rec = mat as unknown as Record<string, unknown>;
      for (const slot of MATERIAL_TEXTURE_SLOTS) {
        const val = rec[slot];
        if (val && (val as THREE.Texture).isTexture) {
          this.bindTextureSlot(val as THREE.Texture, mat, slot);
          tracked += 1;
        }
      }
    };
    if ((materialOrObject as THREE.Material).isMaterial) {
      attachMaterial(materialOrObject as THREE.Material);
    } else if ((materialOrObject as THREE.Object3D).isObject3D) {
      (materialOrObject as THREE.Object3D).traverse((obj) => {
        const mesh = obj as THREE.Mesh;
        const mats = Array.isArray(mesh.material)
          ? mesh.material
          : mesh.material
            ? [mesh.material]
            : [];
        for (const m of mats) {
          if (m) attachMaterial(m);
        }
      });
    }
    return tracked;
  }

  /** Marks a cached texture as recently used (`O(1)` tick bump) and returns it, or fallback mip-tail. */
  public touchOrFallback(key: string): THREE.Texture {
    const rec = this.cache.get(key);
    if (!rec) return this.fallbackMipTail;
    this.touchCacheRecordMru(key, rec);
    this.residencyPlanner?.touchOrInsert(key, rec.vramBytes, rec.pinned, 'ktx2');
    return rec.texture;
  }

  private findOldestUnpinnedTexture(): StreamedTextureRecord | null {
    for (const rec of this.cache.values()) {
      if (!rec.pinned) return rec;
    }
    return null;
  }

  private findOldestUnpinnedGltf(): StreamedGltfRecord | null {
    for (const rec of this.gltfCache.values()) {
      if (!rec.pinned) return rec;
    }
    return null;
  }

  /**
   * Evicts unpinned textures and cached GLTFs under the unified `maxVramBytes` budget in
   * zero-allocation LRU order (or delegates victim selection to `residencyPlanner`),
   * immediately rebinding evicted texture slots to `fallbackMipTail` and deferring GPU
   * `.dispose()` by 3 frames.
   */
  public evictToFit(incomingBytes: number): number {
    if (this.vramUsedBytes + incomingBytes <= this.maxVramBytes) {
      return 0;
    }

    let evictedCount = 0;

    if (this.residencyPlanner?.selectEvictionVictims) {
      this.residencyPlanner.selectEvictionVictims(incomingBytes, (victimKey) => {
        if (this.evictByKey(victimKey)) {
          evictedCount += 1;
        }
        return this.vramUsedBytes + incomingBytes > this.maxVramBytes;
      });
      if (this.vramUsedBytes + incomingBytes <= this.maxVramBytes) {
        return evictedCount;
      }
    }

    while (this.vramUsedBytes + incomingBytes > this.maxVramBytes) {
      const texVictim = this.findOldestUnpinnedTexture();
      const gltfVictim = this.findOldestUnpinnedGltf();
      if (!texVictim && !gltfVictim) {
        break;
      }
      if (texVictim && (!gltfVictim || texVictim.lastUsedTick <= gltfVictim.lastUsedTick)) {
        this.evictTextureRecord(texVictim);
      } else if (gltfVictim) {
        this.evictGltfRecord(gltfVictim);
      }
      evictedCount += 1;
    }
    return evictedCount;
  }

  /**
   * Queues a KTX2 texture stream sorted by screen-space solid-angle priority, with
   * concurrent key deduplication and leak-free `AbortController` cancellation.
   */
  public enqueueKtx2Stream(options: StreamRequestOptions): Promise<THREE.Texture> {
    if (this.disposed) {
      return Promise.reject(new DOMException('AssetStreamer disposed', 'AbortError'));
    }

    const existing = this.cache.get(options.key);
    if (existing) {
      this.touchCacheRecordMru(options.key, existing);
      this.residencyPlanner?.touchOrInsert(
        options.key,
        existing.vramBytes,
        existing.pinned,
        'ktx2',
      );
      return Promise.resolve(existing.texture);
    }

    if (options.signal?.aborted) {
      return Promise.reject(new DOMException('Stream aborted before enqueue', 'AbortError'));
    }

    // Deduplicate concurrent fetches with ref-counted external AbortSignals:
    // the shared fetch aborts ONLY when every waiting caller has aborted, and
    // already-aborted entries are never reused by subsequent fresh callers.
    const existingEntry = this.inFlight.get(options.key);
    if (existingEntry && !existingEntry.abortController.signal.aborted) {
      return this.attachWaiterToInFlight(existingEntry, options.signal);
    }

    const priority = computeSolidAnglePriority(
      options.boundingRadius,
      options.distanceSq,
    );
    const abortController = new AbortController();

    const sharedPromise = new Promise<THREE.Texture>((resolve, reject) => {
      this.queue.push({
        options,
        priority,
        abortController,
        resolve,
        reject,
      });
      this.queueDirty = true;
      this.pumpQueue();
    });

    const entry: InFlightStreamEntry = {
      key: options.key,
      promise: sharedPromise,
      abortController,
      activeWaiters: 0,
      cleanups: new Set(),
    };
    this.inFlight.set(options.key, entry);
    const cleanupInFlight = (): void => {
      for (const fn of entry.cleanups) fn();
      entry.cleanups.clear();
      if (this.inFlight.get(options.key) === entry) {
        this.inFlight.delete(options.key);
      }
    };
    // Attach both fulfillment & rejection handlers so cleanup never creates an unhandled derived rejection
    sharedPromise.then(cleanupInFlight, cleanupInFlight);
    return this.attachWaiterToInFlight(entry, options.signal);
  }

  private attachWaiterToInFlight(
    entry: InFlightStreamEntry,
    signal?: AbortSignal,
  ): Promise<THREE.Texture> {
    entry.activeWaiters += 1;
    if (!signal) {
      return entry.promise;
    }
    return new Promise<THREE.Texture>((resolve, reject) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        entry.cleanups.delete(cleanup);
        entry.activeWaiters = Math.max(0, entry.activeWaiters - 1);
        if (entry.activeWaiters === 0) {
          // Synchronously detach dying entry from `inFlight` & `queue` before aborting
          // so any subsequent fresh caller for the same key starts a clean fetch.
          if (this.inFlight.get(entry.key) === entry) {
            this.inFlight.delete(entry.key);
          }
          for (let qIdx = this.queue.length - 1; qIdx >= 0; qIdx--) {
            if (this.queue[qIdx]?.abortController === entry.abortController) {
              const [removed] = this.queue.splice(qIdx, 1);
              removed?.reject(new DOMException('Stream aborted in queue', 'AbortError'));
            }
          }
          entry.abortController.abort();
        }
        reject(new DOMException('Stream aborted by caller signal', 'AbortError'));
      };
      const cleanup = (): void => {
        signal.removeEventListener('abort', onAbort);
      };
      entry.cleanups.add(cleanup);
      signal.addEventListener('abort', onAbort, { once: true });

      entry.promise.then(
        (tex) => {
          if (settled) return;
          settled = true;
          cleanup();
          entry.cleanups.delete(cleanup);
          resolve(tex);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          entry.cleanups.delete(cleanup);
          reject(err);
        },
      );
    });
  }

  /**
   * Queues a bounded mip/LOD upgrade task respecting `maxInFlightUploads` (`<= 2` desktop /
   * `<= 1` mobile) to avoid 2× mip-chain VRAM OOM spikes.
   */
  public enqueueUpgrade<T>(key: string, run: () => Promise<T>): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new DOMException('AssetStreamer disposed', 'AbortError'));
    }
    return new Promise<T>((resolve, reject) => {
      this.upgradeQueue.push({
        key,
        run,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.pumpQueue();
    });
  }

  private pumpQueue(): void {
    while (
      this.activeLoads < this.maxConcurrentLoads &&
      this.activeUploads < this.maxInFlightUploads &&
      (this.residencyPlanner?.canStartUpload?.() ?? true) &&
      this.queue.length > 0
    ) {
      if (this.queueDirty) {
        if (this.queue.length > 1) {
          this.queue.sort((a, b) => a.priority - b.priority);
        }
        this.queueDirty = false;
      }
      const job = this.queue.pop()!;
      if (this.disposed || job.abortController.signal.aborted) {
        job.reject(new DOMException('Stream aborted in queue', 'AbortError'));
        continue;
      }
      this.activeLoads += 1;
      this.activeUploads += 1;
      void this.executeKtx2Job(job).finally(() => {
        this.activeLoads -= 1;
        this.activeUploads -= 1;
        this.pumpQueue();
      });
    }

    while (
      this.activeUploads < this.maxInFlightUploads &&
      (this.residencyPlanner?.canStartUpload?.() ?? true) &&
      this.upgradeQueue.length > 0
    ) {
      const upg = this.upgradeQueue.shift()!;
      if (this.disposed) {
        upg.reject(new DOMException('AssetStreamer disposed', 'AbortError'));
        continue;
      }
      this.activeUploads += 1;
      void upg
        .run()
        .then(
          (res) => upg.resolve(res),
          (err) => upg.reject(err),
        )
        .finally(() => {
          this.activeUploads -= 1;
          this.pumpQueue();
        });
    }
  }

  private async executeKtx2Job(job: PendingTextureJob): Promise<void> {
    this.activeControllers.add(job.abortController);
    try {
      if (!this.ktx2Loader) {
        await this.ensureLoadersInitialized();
      }
      const resp = await fetch(job.options.url, {
        signal: job.abortController.signal,
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} fetching KTX2 ${job.options.url}`);
      }
      const buf = await resp.arrayBuffer();
      if (this.disposed || job.abortController.signal.aborted) {
        throw new DOMException('Stream aborted after fetch', 'AbortError');
      }

      const tex = await new Promise<THREE.CompressedTexture>((res, rej) => {
        this.ktx2Loader!.parse(buf, res, rej);
      });

      if (this.disposed || job.abortController.signal.aborted) {
        tex.dispose();
        throw new DOMException('Stream aborted after parse', 'AbortError');
      }

      const img = tex.image as { width?: number; height?: number } | undefined;
      const inferredKind = inferCompressedBlockKind(tex, job.options.blockKind ?? 'bc7-astc4x4');
      const hasMipmaps = Array.isArray(tex.mipmaps) ? tex.mipmaps.length > 1 : true;
      const vram = estimateTextureVramBytes(
        img?.width ?? 1024,
        img?.height ?? 1024,
        inferredKind,
        hasMipmaps,
      );
      const rec = this.registerTexture(job.options.key, tex, vram, job.options.pinned ?? false);
      job.resolve(rec.texture);
    } catch (err) {
      job.reject(err);
    } finally {
      this.activeControllers.delete(job.abortController);
    }
  }

  /** Transcodes an in-memory KTX2 container buffer via `CspSafeKTX2Loader` (strict-CSP safe). */
  public async parseKtx2Buffer(
    key: string,
    buffer: ArrayBuffer,
    options?: { readonly pinned?: boolean; readonly blockKind?: GpuCompressedBlockKind },
  ): Promise<THREE.Texture> {
    if (this.disposed) {
      throw new DOMException('AssetStreamer disposed', 'AbortError');
    }
    const existing = this.cache.get(key);
    if (existing) {
      this.touchCacheRecordMru(key, existing);
      this.residencyPlanner?.touchOrInsert(key, existing.vramBytes, existing.pinned, 'ktx2');
      return existing.texture;
    }
    if (!this.ktx2Loader) {
      await this.ensureLoadersInitialized();
    }
    const tex = await new Promise<THREE.CompressedTexture>((res, rej) => {
      this.ktx2Loader!.parse(buffer, res, rej);
    });
    if (this.disposed) {
      tex.dispose();
      throw new DOMException('AssetStreamer disposed while parsing KTX2', 'AbortError');
    }
    const img = tex.image as { width?: number; height?: number } | undefined;
    const inferredKind = inferCompressedBlockKind(tex, options?.blockKind ?? 'bc7-astc4x4');
    const hasMipmaps = Array.isArray(tex.mipmaps) ? tex.mipmaps.length > 1 : true;
    const vram = estimateTextureVramBytes(
      img?.width ?? 256,
      img?.height ?? 256,
      inferredKind,
      hasMipmaps,
    );
    return this.registerTexture(key, tex, vram, options?.pinned ?? false).texture;
  }

  public get cachedGltfCount(): number {
    return this.gltfCache.size;
  }

  private computeParseGltfCacheKey(data: ArrayBuffer | string, path: string): string {
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    if (typeof data === 'string') {
      const len = data.length;
      const step = len > 131072 ? Math.max(1, Math.floor(len / 65536)) : 1;
      for (let i = 0; i < len; i += step) {
        const ch = data.charCodeAt(i);
        h1 ^= ch;
        h1 = Math.imul(h1, 0x01000193) >>> 0;
        h2 ^= ch ^ ((i >>> 8) & 0xff);
        h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
      }
      return `str:${path}:${len}:${h1.toString(16)}_${h2.toString(16)}`;
    }
    const bytes = new Uint8Array(data);
    const len = bytes.byteLength;
    const step = len > 131072 ? Math.max(1, Math.floor(len / 65536)) : 1;
    for (let i = 0; i < len; i += step) {
      const b = bytes[i]!;
      h1 ^= b;
      h1 = Math.imul(h1, 0x01000193) >>> 0;
      h2 ^= b ^ (i & 0xff);
      h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    }
    // Always mix trailing bytes so identical-length payloads with footer edits differ
    const tailStart = Math.max(0, len - 64);
    for (let i = tailStart; i < len; i++) {
      const b = bytes[i]!;
      h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ b, 0x85ebca6b) >>> 0;
    }
    return `bin:${path}:${len}:${h1.toString(16)}_${h2.toString(16)}`;
  }

  private storeGltfInCache(key: string, gltf: GLTF, pinned = false): void {
    const existing = this.gltfCache.get(key);
    if (existing) {
      this.touchGltfRecordMru(key, existing);
      existing.pinned = existing.pinned || pinned;
      this.residencyPlanner?.touchOrInsert(key, existing.vramBytes, existing.pinned, 'gltf');
      return;
    }
    const vramBytes = estimateGltfGpuBytes(gltf);
    this.evictToFit(vramBytes);
    const rec: StreamedGltfRecord = {
      key,
      gltf,
      vramBytes,
      lastUsedTick: ++this.accessTick,
      pinned,
    };
    this.gltfCache.set(key, rec);
    this.residentVramBytes += vramBytes;
    const plannerEvicts = this.residencyPlanner?.touchOrInsert(key, vramBytes, pinned, 'gltf');
    if (Array.isArray(plannerEvicts)) {
      for (let i = 0; i < plannerEvicts.length; i++) {
        this.evictByKey(plannerEvicts[i]!);
      }
    }
  }

  /** Loads an `EXT_meshopt_compression` + KTX2 `.glb` / `.gltf` asset via `GLTFLoader`. */
  public async loadGltf(
    url: string,
    options?: { readonly cache?: boolean; readonly pinned?: boolean },
  ): Promise<GLTF> {
    if (this.disposed) {
      throw new DOMException('AssetStreamer disposed', 'AbortError');
    }
    const useCache = options?.cache !== false;
    const cacheKey = `url:${url}`;
    if (useCache) {
      const cached = this.gltfCache.get(cacheKey);
      if (cached) {
        this.touchGltfRecordMru(cacheKey, cached);
        this.residencyPlanner?.touchOrInsert(cacheKey, cached.vramBytes, cached.pinned, 'gltf');
        return cached.gltf;
      }
      const pending = this.gltfInFlight.get(cacheKey);
      if (pending) return pending;
    }

    const execute = async (): Promise<GLTF> => {
      if (!this.gltfLoader) {
        await this.ensureLoadersInitialized();
      }
      if (this.disposed) {
        throw new DOMException('AssetStreamer disposed', 'AbortError');
      }
      const gltf = await this.gltfLoader!.loadAsync(url);
      if (this.disposed) {
        disposeGltfSceneResources(gltf, this.disposedResources);
        throw new DOMException('AssetStreamer disposed while loading glTF', 'AbortError');
      }
      if (useCache) {
        this.storeGltfInCache(cacheKey, gltf, options?.pinned ?? false);
      }
      return gltf;
    };

    if (!useCache) {
      return execute();
    }
    const task = execute().finally(() => {
      this.gltfInFlight.delete(cacheKey);
    });
    this.gltfInFlight.set(cacheKey, task);
    return task;
  }

  /** Parses an in-memory `.glb` `ArrayBuffer` or `.gltf` JSON string via CSP-safe `GLTFLoader`. */
  public async parseGltf(
    data: ArrayBuffer | string,
    path = '',
    options?: { readonly cache?: boolean; readonly pinned?: boolean },
  ): Promise<GLTF> {
    if (this.disposed) {
      throw new DOMException('AssetStreamer disposed', 'AbortError');
    }
    const useCache = options?.cache !== false;
    const cacheKey = useCache ? this.computeParseGltfCacheKey(data, path) : '';
    if (useCache) {
      const cached = this.gltfCache.get(cacheKey);
      if (cached) {
        this.touchGltfRecordMru(cacheKey, cached);
        this.residencyPlanner?.touchOrInsert(cacheKey, cached.vramBytes, cached.pinned, 'gltf');
        return cached.gltf;
      }
      const pending = this.gltfInFlight.get(cacheKey);
      if (pending) return pending;
    }

    const execute = async (): Promise<GLTF> => {
      if (!this.gltfLoader) {
        await this.ensureLoadersInitialized();
      }
      if (this.disposed) {
        throw new DOMException('AssetStreamer disposed', 'AbortError');
      }
      const gltf = await this.gltfLoader!.parseAsync(data, path);
      if (this.disposed) {
        disposeGltfSceneResources(gltf, this.disposedResources);
        throw new DOMException('AssetStreamer disposed while parsing glTF', 'AbortError');
      }
      if (useCache) {
        this.storeGltfInCache(cacheKey, gltf, options?.pinned ?? false);
      }
      return gltf;
    };

    if (!useCache) {
      return execute();
    }
    const task = execute().finally(() => {
      this.gltfInFlight.delete(cacheKey);
    });
    this.gltfInFlight.set(cacheKey, task);
    return task;
  }

  public dispose(): void {
    this.disposed = true;
    this.gltfInFlight.clear();

    for (const upg of this.upgradeQueue) {
      upg.reject(new DOMException('AssetStreamer disposed', 'AbortError'));
    }
    this.upgradeQueue.length = 0;

    for (const ctrl of this.activeControllers) {
      ctrl.abort();
    }
    this.activeControllers.clear();

    for (const entry of this.inFlight.values()) {
      for (const cleanup of entry.cleanups) cleanup();
      entry.cleanups.clear();
      entry.abortController.abort();
    }
    this.inFlight.clear();

    for (const job of this.queue) {
      job.abortController.abort();
      job.reject(new DOMException('AssetStreamer disposed', 'AbortError'));
    }
    this.queue.length = 0;
    this.queueDirty = false;

    for (let i = 0; i < this.pendingRetirements.length; i++) {
      const entry = this.pendingRetirements[i]!;
      this.pendingRetireSet.delete(entry.resource as object);
      this.retireEntryNow(entry);
    }
    this.pendingRetirements.length = 0;

    for (const rec of this.cache.values()) {
      if (!this.disposedResources.has(rec.texture)) {
        this.disposedResources.add(rec.texture);
        rec.texture.dispose();
      }
    }
    this.cache.clear();

    for (const gltfRec of this.gltfCache.values()) {
      disposeGltfSceneResources(
        gltfRec.gltf,
        this.disposedResources,
        undefined,
        this.fallbackMipTail,
      );
    }
    this.gltfCache.clear();

    this.trackedBindings.clear();
    this.evictionListeners.clear();
    this.residencyPlanner = null;
    this.residentVramBytes = 0;
    this.baseEngineVramBytes = 0;

    this.ktx2Loader?.dispose();
    this.ktx2Loader = null;
    this.gltfLoader = null;
    this.boundRenderer = null;
    this.initLoadersPromise = null;
    if (!this.disposedResources.has(this.fallbackMipTail)) {
      this.disposedResources.add(this.fallbackMipTail);
      this.fallbackMipTail.dispose();
    }
  }
}
