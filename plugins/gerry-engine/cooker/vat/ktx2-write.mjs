/**
 * In-process Khronos KTX 2.0 container writer for VAT textures (`tools/asset-cooker/vat`).
 *
 * Supports:
 * - `VK_FORMAT_R16G16B16A16_SFLOAT` (`97`)
 * - `VK_FORMAT_R32G32B32A32_SFLOAT` (`109`)
 * - `VK_FORMAT_R8G8B8A8_UNORM` (`37`)
 * - Supercompression: `none` (`0`) or `zstd` (`2` via Node `zlib.zstdCompressSync`)
 * - Valid KHR BasicFormat Data Format Descriptor (consumed by `ktx-parse` & `CspSafeKTX2Loader`)
 */
import * as zlib from 'node:zlib';

const KTX2_MAGIC = new Uint8Array([
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
]);

export const VK_FORMAT_R8G8B8A8_UNORM = 37;
export const VK_FORMAT_R16G16B16A16_SFLOAT = 97;
export const VK_FORMAT_R32G32B32A32_SFLOAT = 109;

export const KTX2_SUPERCOMPRESSION_NONE = 0;
export const KTX2_SUPERCOMPRESSION_ZSTD = 2;

const FORMAT_SPECS = new Map([
  [
    VK_FORMAT_R16G16B16A16_SFLOAT,
    {
      name: 'R16G16B16A16_SFLOAT',
      typeSize: 2,
      bytesPerTexel: 8,
      bitLengthMinus1: 15,
      channelFlags: 0xc0, // KHR_DF_SAMPLE_DATATYPE_FLOAT (0x80) | SIGNED (0x40)
      sampleLower: -1082130432, // -1.0f bit pattern (signed i32) -> 0xbf800000
      sampleUpper: 1065353216, // +1.0f bit pattern -> 0x3f800000
    },
  ],
  [
    VK_FORMAT_R32G32B32A32_SFLOAT,
    {
      name: 'R32G32B32A32_SFLOAT',
      typeSize: 4,
      bytesPerTexel: 16,
      bitLengthMinus1: 31,
      channelFlags: 0xc0,
      sampleLower: -1082130432,
      sampleUpper: 1065353216,
    },
  ],
  [
    VK_FORMAT_R8G8B8A8_UNORM,
    {
      name: 'R8G8B8A8_UNORM',
      typeSize: 1,
      bytesPerTexel: 4,
      bitLengthMinus1: 7,
      channelFlags: 0x00, // unsigned normalized
      sampleLower: 0,
      sampleUpper: 255,
    },
  ],
]);

function buildBasicDfd(spec) {
  // 4 samples -> 4 + 24 + 4 * 16 = 92 bytes total (descriptorBlockSize = 88 bytes)
  const totalBytes = 28 + 4 * 16;
  const buf = new Uint8Array(totalBytes);
  const dv = new DataView(buf.buffer);

  dv.setUint32(0, totalBytes, true); // dfdTotalSize
  dv.setUint16(4, 0, true); // vendorId = KHRONOS
  dv.setUint16(6, 0, true); // descriptorType = BASICFORMAT
  dv.setUint16(8, 2, true); // versionNumber = 2
  dv.setUint16(10, 24 + 4 * 16, true); // descriptorBlockSize
  dv.setUint8(12, 2); // colorModel = KHR_DF_MODEL_RGBSDA
  dv.setUint8(13, 0); // colorPrimaries = UNSPECIFIED (linear data, NoColorSpace)
  dv.setUint8(14, 1); // transferFunction = KHR_DF_TRANSFER_LINEAR
  dv.setUint8(15, 0); // flags = straight alpha
  // texelBlockDimension[0..3] = 0,0,0,0 (1x1x1x1)
  dv.setUint8(20, spec.bytesPerTexel); // bytesPlane[0]

  const bitsPerSample = spec.bitLengthMinus1 + 1;
  const channelIds = [0, 1, 2, 15]; // R, G, B, ALPHA
  for (let c = 0; c < 4; c++) {
    const off = 28 + c * 16;
    dv.setUint16(off + 0, c * bitsPerSample, true); // bitOffset
    dv.setUint8(off + 2, spec.bitLengthMinus1); // bitLength (bits - 1)
    dv.setUint8(off + 3, spec.channelFlags | channelIds[c]); // channelType
    // samplePosition[0..3] = 0
    if ((spec.channelFlags & 0x40) !== 0) {
      dv.setInt32(off + 8, spec.sampleLower, true);
      dv.setInt32(off + 12, spec.sampleUpper, true);
    } else {
      dv.setUint32(off + 8, spec.sampleLower, true);
      dv.setUint32(off + 12, spec.sampleUpper, true);
    }
  }
  return buf;
}

function buildKeyValueData() {
  const keyBytes = new TextEncoder().encode('KTXwriter');
  const valBytes = new TextEncoder().encode('gerry-asset-cooker/1');
  const byteLength = keyBytes.length + 1 + valBytes.length + 1;
  const padded = Math.ceil((4 + byteLength) / 4) * 4;
  const out = new Uint8Array(padded);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, byteLength, true);
  out.set(keyBytes, 4);
  out.set(valBytes, 4 + keyBytes.length + 1);
  return out;
}

/**
 * Compresses or passes through raw payload bytes and emits a complete KTX 2.0 container.
 *
 * @param {object} opts
 * @param {number} opts.vkFormat
 * @param {number} opts.pixelWidth
 * @param {number} opts.pixelHeight
 * @param {Uint8Array} opts.payload Uncompressed level-0 image bytes
 * @param {'zstd'|'none'} [opts.supercompression='zstd']
 * @returns {Uint8Array}
 */
export function writeKtx2Container(opts) {
  const spec = FORMAT_SPECS.get(opts.vkFormat);
  if (!spec) {
    throw new Error(`Unsupported VAT KTX2 vkFormat ${opts.vkFormat}.`);
  }
  const width = opts.pixelWidth;
  const height = opts.pixelHeight;
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) {
    throw new Error(`Invalid KTX2 dimensions ${width}x${height}.`);
  }
  const expectedBytes = width * height * spec.bytesPerTexel;
  if (!(opts.payload instanceof Uint8Array) || opts.payload.byteLength !== expectedBytes) {
    throw new Error(
      `KTX2 payload length (${opts.payload?.byteLength ?? 0}) !== ${width}*${height}*${spec.bytesPerTexel} (${expectedBytes}).`,
    );
  }

  const scMode = opts.supercompression ?? 'zstd';
  let supercompressionScheme;
  let levelData;
  if (scMode === 'none') {
    supercompressionScheme = KTX2_SUPERCOMPRESSION_NONE;
    levelData = opts.payload;
  } else if (scMode === 'zstd') {
    if (typeof zlib.zstdCompressSync !== 'function') {
      throw new Error(
        'zlib.zstdCompressSync is unavailable in this Node runtime; use --supercompression none or upgrade Node >= 22.15.',
      );
    }
    supercompressionScheme = KTX2_SUPERCOMPRESSION_ZSTD;
    const zstdOpts =
      zlib.constants?.ZSTD_c_compressionLevel !== undefined
        ? { params: { [zlib.constants.ZSTD_c_compressionLevel]: 19 } }
        : undefined;
    levelData = new Uint8Array(zlib.zstdCompressSync(opts.payload, zstdOpts));
  } else {
    throw new Error(`Invalid --supercompression '${scMode}'; expected zstd or none.`);
  }

  const dfd = buildBasicDfd(spec);
  const kvd = buildKeyValueData();

  const headerAndIndexBytes = 80 + 24; // 1 mip level
  const dfdOffset = headerAndIndexBytes;
  const kvdOffset = dfdOffset + dfd.byteLength;
  const rawLevelStart = kvdOffset + kvd.byteLength;
  // Align levelData to 16 bytes (satisfies lcm(4, bytesPerTexel) for all raw formats)
  const levelOffset = (rawLevelStart + 15) & ~15;
  const totalBytes = levelOffset + levelData.byteLength;

  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);

  out.set(KTX2_MAGIC, 0);
  dv.setUint32(12, opts.vkFormat, true);
  dv.setUint32(16, spec.typeSize, true);
  dv.setUint32(20, width, true);
  dv.setUint32(24, height, true);
  dv.setUint32(28, 0, true); // pixelDepth = 0 (2D)
  dv.setUint32(32, 0, true); // layerCount = 0
  dv.setUint32(36, 1, true); // faceCount = 1
  dv.setUint32(40, 1, true); // levelCount = 1
  dv.setUint32(44, supercompressionScheme, true);

  dv.setUint32(48, dfdOffset, true);
  dv.setUint32(52, dfd.byteLength, true);
  dv.setUint32(56, kvdOffset, true);
  dv.setUint32(60, kvd.byteLength, true);
  dv.setBigUint64(64, 0n, true); // sgdByteOffset
  dv.setBigUint64(72, 0n, true); // sgdByteLength

  // Level 0 index entry (24 bytes at @80)
  dv.setBigUint64(80, BigInt(levelOffset), true);
  dv.setBigUint64(88, BigInt(levelData.byteLength), true);
  dv.setBigUint64(96, BigInt(opts.payload.byteLength), true);

  out.set(dfd, dfdOffset);
  out.set(kvd, kvdOffset);
  out.set(levelData, levelOffset);

  return out;
}
