declare module '*?worker&url' {
  const url: string;
  export default url;
}

declare module '*?url' {
  const url: string;
  export default url;
}

declare module 'three/addons/libs/basis/basis_transcoder.js' {
  export interface BasisModuleInit {
    wasmBinary?: ArrayBuffer;
    onRuntimeInitialized?: () => void;
  }

  export interface BasisLevelInfo {
    origWidth: number;
    origHeight: number;
    width: number;
    height: number;
  }

  export interface BasisKTX2File {
    isValid(): boolean;
    isUASTC(): boolean;
    isETC1S(): boolean;
    isHDR(): boolean;
    getWidth(): number;
    getHeight(): number;
    getLayers(): number;
    getLevels(): number;
    getFaces(): number;
    getHasAlpha(): boolean;
    getDFDFlags(): number;
    startTranscoding(): boolean;
    getImageLevelInfo(mip: number, layer: number, face: number): BasisLevelInfo;
    getImageTranscodedSizeInBytes(
      mip: number,
      layer: number,
      face: number,
      format: number,
    ): number;
    transcodeImage(
      dst: Uint8Array,
      mip: number,
      layer: number,
      face: number,
      format: number,
      pvrtcWrap: number,
      getAlphaForOpaqueFormats: number,
      channel: number,
    ): boolean;
    close(): void;
    delete(): void;
  }

  export interface BasisRuntime {
    initializeBasis(): void;
    KTX2File?: new (data: Uint8Array) => BasisKTX2File;
  }

  export type BasisFactory = (moduleArg?: BasisModuleInit) => Promise<BasisRuntime>;
  const BASIS: BasisFactory;
  export default BASIS;
}

declare module 'three/addons/libs/ktx-parse.module.js' {
  export interface Ktx2DataFormatDescriptor {
    colorModel: number;
    colorPrimaries: number;
    transferFunction: number;
    flags: number;
  }

  export interface Ktx2Level {
    levelData: Uint8Array;
    uncompressedByteLength: number;
  }

  export interface Ktx2Container {
    vkFormat: number;
    typeSize: number;
    pixelWidth: number;
    pixelHeight: number;
    pixelDepth: number;
    layerCount: number;
    faceCount: number;
    levelCount: number;
    supercompressionScheme: number;
    dataFormatDescriptor: Ktx2DataFormatDescriptor[];
    levels: Ktx2Level[];
  }

  export function read(data: Uint8Array): Ktx2Container;

  export const KHR_DF_FLAG_ALPHA_PREMULTIPLIED: number;
  export const KHR_DF_PRIMARIES_BT709: number;
  export const KHR_DF_PRIMARIES_DISPLAYP3: number;
  export const KHR_DF_PRIMARIES_UNSPECIFIED: number;
  export const KHR_DF_TRANSFER_SRGB: number;
  export const KHR_SUPERCOMPRESSION_NONE: number;
  export const KHR_SUPERCOMPRESSION_ZSTD: number;
  export const VK_FORMAT_ASTC_4x4_SFLOAT_BLOCK_EXT: number;
  export const VK_FORMAT_ASTC_6x6_SFLOAT_BLOCK_EXT: number;
  export const VK_FORMAT_ASTC_4x4_SRGB_BLOCK: number;
  export const VK_FORMAT_ASTC_4x4_UNORM_BLOCK: number;
  export const VK_FORMAT_ASTC_6x6_SRGB_BLOCK: number;
  export const VK_FORMAT_ASTC_6x6_UNORM_BLOCK: number;
  export const VK_FORMAT_BC1_RGBA_SRGB_BLOCK: number;
  export const VK_FORMAT_BC1_RGBA_UNORM_BLOCK: number;
  export const VK_FORMAT_BC1_RGB_SRGB_BLOCK: number;
  export const VK_FORMAT_BC1_RGB_UNORM_BLOCK: number;
  export const VK_FORMAT_BC3_SRGB_BLOCK: number;
  export const VK_FORMAT_BC3_UNORM_BLOCK: number;
  export const VK_FORMAT_BC4_SNORM_BLOCK: number;
  export const VK_FORMAT_BC4_UNORM_BLOCK: number;
  export const VK_FORMAT_BC5_SNORM_BLOCK: number;
  export const VK_FORMAT_BC5_UNORM_BLOCK: number;
  export const VK_FORMAT_BC7_SRGB_BLOCK: number;
  export const VK_FORMAT_BC7_UNORM_BLOCK: number;
  export const VK_FORMAT_ETC2_R8G8B8_SRGB_BLOCK: number;
  export const VK_FORMAT_ETC2_R8G8B8A8_SRGB_BLOCK: number;
  export const VK_FORMAT_EAC_R11_UNORM_BLOCK: number;
  export const VK_FORMAT_EAC_R11_SNORM_BLOCK: number;
  export const VK_FORMAT_EAC_R11G11_UNORM_BLOCK: number;
  export const VK_FORMAT_EAC_R11G11_SNORM_BLOCK: number;
  export const VK_FORMAT_PVRTC1_4BPP_SRGB_BLOCK_IMG: number;
  export const VK_FORMAT_PVRTC1_4BPP_UNORM_BLOCK_IMG: number;
  export const VK_FORMAT_PVRTC1_2BPP_SRGB_BLOCK_IMG: number;
  export const VK_FORMAT_PVRTC1_2BPP_UNORM_BLOCK_IMG: number;
  export const VK_FORMAT_R16G16B16A16_SFLOAT: number;
  export const VK_FORMAT_R16G16B16A16_UNORM: number;
  export const VK_FORMAT_R16G16_SFLOAT: number;
  export const VK_FORMAT_R16_SFLOAT: number;
  export const VK_FORMAT_R32G32B32A32_SFLOAT: number;
  export const VK_FORMAT_R32G32_SFLOAT: number;
  export const VK_FORMAT_R32_SFLOAT: number;
  export const VK_FORMAT_R8G8B8A8_SRGB: number;
  export const VK_FORMAT_R8G8B8A8_UNORM: number;
  export const VK_FORMAT_R8G8_SRGB: number;
  export const VK_FORMAT_R8G8_UNORM: number;
  export const VK_FORMAT_R8_SRGB: number;
  export const VK_FORMAT_R8_UNORM: number;
  export const VK_FORMAT_E5B9G9R9_UFLOAT_PACK32: number;
  export const VK_FORMAT_B10G11R11_UFLOAT_PACK32: number;
  export const VK_FORMAT_UNDEFINED: number;
}
