export const VK_FORMAT_R8G8B8A8_UNORM: number;
export const VK_FORMAT_R16G16B16A16_SFLOAT: number;
export const VK_FORMAT_R32G32B32A32_SFLOAT: number;
export const KTX2_SUPERCOMPRESSION_NONE: number;
export const KTX2_SUPERCOMPRESSION_ZSTD: number;

export function writeKtx2Container(opts: {
  vkFormat: number;
  pixelWidth: number;
  pixelHeight: number;
  payload: Uint8Array;
  supercompression?: 'zstd' | 'none';
}): Uint8Array;
