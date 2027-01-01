import {
  FloatType,
  HalfFloatType,
  RGBAFormat,
  RGBA_ASTC_4x4_Format,
  RGBA_BPTC_Format,
  RGBA_ETC2_EAC_Format,
  RGBA_PVRTC_4BPPV1_Format,
  RGBA_S3TC_DXT1_Format,
  RGBA_S3TC_DXT5_Format,
  RGB_BPTC_UNSIGNED_Format,
  RGB_ETC1_Format,
  RGB_ETC2_Format,
  RGB_PVRTC_4BPPV1_Format,
  UnsignedByteType,
} from 'three';
import basisFactoryImport, {
  type BasisFactory,
  type BasisRuntime,
} from 'three/addons/libs/basis/basis_transcoder.js';

export interface BasisWorkerConfig {
  astcSupported?: boolean;
  astcHDRSupported?: boolean;
  etc1Supported?: boolean;
  etc2Supported?: boolean;
  dxtSupported?: boolean;
  bptcSupported?: boolean;
  pvrtcSupported?: boolean;
}

type BasisWorkerIncoming =
  | {
      type: 'init';
      config: BasisWorkerConfig;
      transcoderBinary: ArrayBuffer;
    }
  | {
      type: 'transcode';
      id: number;
      buffer: ArrayBuffer;
    };

interface BasisWorkerScopeLike {
  addEventListener(type: 'message', listener: (e: MessageEvent<BasisWorkerIncoming>) => void): void;
  postMessage(message: unknown, transfer?: Transferable[]): void;
}

const workerScope = globalThis as unknown as BasisWorkerScopeLike;

export const MAX_BASIS_DIMENSION = 16384 as const;
export const MAX_BASIS_LAYERS = 256 as const;
export const MAX_BASIS_LEVELS = 16 as const;
export const MAX_BASIS_FACES = 6 as const;
export const MAX_BASIS_TOTAL_TRANSCODED_BYTES = 256 * 1024 * 1024;

export function validateBasisTranscodeDimensions(
  width: number,
  height: number,
  layers: number,
  levels: number,
  faces: number,
): void {
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width <= 0 ||
    height <= 0 ||
    width > MAX_BASIS_DIMENSION ||
    height > MAX_BASIS_DIMENSION
  ) {
    throw new RangeError(
      `THREE.KTX2Loader: Texture dimensions ${String(width)}x${String(height)} exceed limit (1..${MAX_BASIS_DIMENSION})`,
    );
  }
  if (!Number.isInteger(layers) || layers <= 0 || layers > MAX_BASIS_LAYERS) {
    throw new RangeError(
      `THREE.KTX2Loader: Texture layerCount (${String(layers)}) exceeds limit (1..${MAX_BASIS_LAYERS})`,
    );
  }
  if (!Number.isInteger(levels) || levels <= 0 || levels > MAX_BASIS_LEVELS) {
    throw new RangeError(
      `THREE.KTX2Loader: Texture levelCount (${String(levels)}) exceeds limit (1..${MAX_BASIS_LEVELS})`,
    );
  }
  if (!Number.isInteger(faces) || faces <= 0 || faces > MAX_BASIS_FACES) {
    throw new RangeError(
      `THREE.KTX2Loader: Texture faceCount (${String(faces)}) exceeds limit (1..${MAX_BASIS_FACES})`,
    );
  }
}

export const BasisFormat = {
  ETC1S: 0,
  UASTC: 1,
  UASTC_HDR: 2,
} as const;

export const TranscoderFormat = {
  ETC1: 0,
  ETC2: 1,
  BC1: 2,
  BC3: 3,
  BC7_M5: 7,
  PVRTC1_4_RGB: 8,
  PVRTC1_4_RGBA: 9,
  ASTC_4x4: 10,
  RGBA32: 13,
  BC6H: 22,
  RGBA_HALF: 25,
} as const;

const EngineFormat = {
  RGBAFormat,
  RGBA_ASTC_4x4_Format,
  RGB_BPTC_UNSIGNED_Format,
  RGBA_BPTC_Format,
  RGBA_ETC2_EAC_Format,
  RGBA_PVRTC_4BPPV1_Format,
  RGBA_S3TC_DXT5_Format,
  RGB_ETC1_Format,
  RGB_ETC2_Format,
  RGB_PVRTC_4BPPV1_Format,
  RGBA_S3TC_DXT1_Format,
} as const;

const EngineType = {
  UnsignedByteType,
  HalfFloatType,
  FloatType,
} as const;

interface FormatOption {
  if?: keyof BasisWorkerConfig;
  basisFormat: readonly number[];
  transcoderFormat: readonly number[];
  engineFormat: readonly number[];
  engineType: readonly number[];
  priorityETC1S?: number;
  priorityUASTC?: number;
  priorityHDR?: number;
  needsPowerOfTwo: boolean;
}

const FORMAT_OPTIONS: readonly FormatOption[] = [
  {
    if: 'astcSupported',
    basisFormat: [BasisFormat.UASTC],
    transcoderFormat: [TranscoderFormat.ASTC_4x4, TranscoderFormat.ASTC_4x4],
    engineFormat: [EngineFormat.RGBA_ASTC_4x4_Format, EngineFormat.RGBA_ASTC_4x4_Format],
    engineType: [EngineType.UnsignedByteType],
    priorityETC1S: Infinity,
    priorityUASTC: 1,
    needsPowerOfTwo: false,
  },
  {
    // Prioritize 4 bpp BC1 ahead of 8 bpp BC7_M5 for opaque ETC1S (eliminates 2x WebGPU VRAM bloat)
    if: 'dxtSupported',
    basisFormat: [BasisFormat.ETC1S, BasisFormat.UASTC],
    transcoderFormat: [TranscoderFormat.BC1],
    engineFormat: [EngineFormat.RGBA_S3TC_DXT1_Format],
    engineType: [EngineType.UnsignedByteType],
    priorityETC1S: 1,
    priorityUASTC: 5,
    needsPowerOfTwo: false,
  },
  {
    if: 'etc2Supported',
    basisFormat: [BasisFormat.ETC1S, BasisFormat.UASTC],
    transcoderFormat: [TranscoderFormat.ETC1, TranscoderFormat.ETC2],
    engineFormat: [EngineFormat.RGB_ETC2_Format, EngineFormat.RGBA_ETC2_EAC_Format],
    engineType: [EngineType.UnsignedByteType],
    priorityETC1S: 2,
    priorityUASTC: 3,
    needsPowerOfTwo: false,
  },
  {
    if: 'etc1Supported',
    basisFormat: [BasisFormat.ETC1S, BasisFormat.UASTC],
    transcoderFormat: [TranscoderFormat.ETC1],
    engineFormat: [EngineFormat.RGB_ETC1_Format],
    engineType: [EngineType.UnsignedByteType],
    priorityETC1S: 3,
    priorityUASTC: 4,
    needsPowerOfTwo: false,
  },
  {
    // Keep BC7_M5 highest desktop priority for UASTC and alpha-bearing textures
    if: 'bptcSupported',
    basisFormat: [BasisFormat.ETC1S, BasisFormat.UASTC],
    transcoderFormat: [TranscoderFormat.BC7_M5, TranscoderFormat.BC7_M5],
    engineFormat: [EngineFormat.RGBA_BPTC_Format, EngineFormat.RGBA_BPTC_Format],
    engineType: [EngineType.UnsignedByteType],
    priorityETC1S: 4,
    priorityUASTC: 2,
    needsPowerOfTwo: false,
  },
  {
    if: 'dxtSupported',
    basisFormat: [BasisFormat.ETC1S, BasisFormat.UASTC],
    transcoderFormat: [TranscoderFormat.BC1, TranscoderFormat.BC3],
    engineFormat: [EngineFormat.RGBA_S3TC_DXT1_Format, EngineFormat.RGBA_S3TC_DXT5_Format],
    engineType: [EngineType.UnsignedByteType],
    priorityETC1S: 5,
    priorityUASTC: 6,
    needsPowerOfTwo: false,
  },
  {
    if: 'pvrtcSupported',
    basisFormat: [BasisFormat.ETC1S, BasisFormat.UASTC],
    transcoderFormat: [TranscoderFormat.PVRTC1_4_RGB, TranscoderFormat.PVRTC1_4_RGBA],
    engineFormat: [EngineFormat.RGB_PVRTC_4BPPV1_Format, EngineFormat.RGBA_PVRTC_4BPPV1_Format],
    engineType: [EngineType.UnsignedByteType],
    priorityETC1S: 6,
    priorityUASTC: 7,
    needsPowerOfTwo: true,
  },
  {
    if: 'bptcSupported',
    basisFormat: [BasisFormat.UASTC_HDR],
    transcoderFormat: [TranscoderFormat.BC6H],
    engineFormat: [EngineFormat.RGB_BPTC_UNSIGNED_Format],
    engineType: [EngineType.HalfFloatType],
    priorityHDR: 1,
    needsPowerOfTwo: false,
  },
  {
    basisFormat: [BasisFormat.ETC1S, BasisFormat.UASTC],
    transcoderFormat: [TranscoderFormat.RGBA32, TranscoderFormat.RGBA32],
    engineFormat: [EngineFormat.RGBAFormat, EngineFormat.RGBAFormat],
    engineType: [EngineType.UnsignedByteType, EngineType.UnsignedByteType],
    priorityETC1S: 100,
    priorityUASTC: 100,
    needsPowerOfTwo: false,
  },
  {
    basisFormat: [BasisFormat.UASTC_HDR],
    transcoderFormat: [TranscoderFormat.RGBA_HALF],
    engineFormat: [EngineFormat.RGBAFormat],
    engineType: [EngineType.HalfFloatType],
    priorityHDR: 100,
    needsPowerOfTwo: false,
  },
];

const OPTIONS: Record<number, FormatOption[]> = {
  [BasisFormat.ETC1S]: FORMAT_OPTIONS.filter((opt) =>
    opt.basisFormat.includes(BasisFormat.ETC1S),
  ).sort((a, b) => (a.priorityETC1S ?? Infinity) - (b.priorityETC1S ?? Infinity)),
  [BasisFormat.UASTC]: FORMAT_OPTIONS.filter((opt) =>
    opt.basisFormat.includes(BasisFormat.UASTC),
  ).sort((a, b) => (a.priorityUASTC ?? Infinity) - (b.priorityUASTC ?? Infinity)),
  [BasisFormat.UASTC_HDR]: FORMAT_OPTIONS.filter((opt) =>
    opt.basisFormat.includes(BasisFormat.UASTC_HDR),
  ).sort((a, b) => (a.priorityHDR ?? Infinity) - (b.priorityHDR ?? Infinity)),
};

function isPowerOfTwo(value: number): boolean {
  if (value <= 2) return true;
  return (value & (value - 1)) === 0 && value !== 0;
}

function concatBytes(arrays: Uint8Array[]): Uint8Array {
  if (arrays.length === 1) return arrays[0]!;
  let total = 0;
  for (let i = 0; i < arrays.length; i++) total += arrays[i]!.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (let i = 0; i < arrays.length; i++) {
    out.set(arrays[i]!, offset);
    offset += arrays[i]!.byteLength;
  }
  return out;
}

function resolveBasisFactory(): BasisFactory {
  const candidate = basisFactoryImport as unknown as
    | BasisFactory
    | { default?: BasisFactory };
  if (typeof candidate === 'function') return candidate;
  if (candidate && typeof candidate.default === 'function') return candidate.default;
  throw new Error('CSP Basis worker: failed to resolve BASIS transcoder factory export');
}

let config: BasisWorkerConfig = {};
let transcoderPending: Promise<void> | null = null;
let basisRuntime: BasisRuntime | null = null;

function initBasis(wasmBinary: ArrayBuffer): void {
  const createBasis = resolveBasisFactory();
  transcoderPending = new Promise<BasisRuntime>((resolve, reject) => {
    const modArg: { wasmBinary: ArrayBuffer; onRuntimeInitialized?: () => void } = {
      wasmBinary,
    };
    modArg.onRuntimeInitialized = () => resolve(modArg as unknown as BasisRuntime);
    try {
      Promise.resolve(createBasis(modArg)).catch(reject);
    } catch (err) {
      reject(err);
    }
  }).then((runtime) => {
    basisRuntime = runtime;
    basisRuntime.initializeBasis();
    if (basisRuntime.KTX2File === undefined) {
      throw new Error('THREE.KTX2Loader: Basis Universal transcoder missing KTX2File');
    }
  });
}

export function selectBasisTranscodeTarget(
  basisFormat: number,
  width: number,
  height: number,
  hasAlpha: boolean,
  overrideConfig: BasisWorkerConfig = config,
): { transcoderFormat: number; engineFormat: number; engineType: number } {
  const options = OPTIONS[basisFormat] ?? [];
  for (let i = 0; i < options.length; i++) {
    const opt = options[i]!;
    if (opt.if && !overrideConfig[opt.if]) continue;
    if (!opt.basisFormat.includes(basisFormat)) continue;
    if (hasAlpha && opt.transcoderFormat.length < 2) continue;
    if (opt.needsPowerOfTwo && !(isPowerOfTwo(width) && isPowerOfTwo(height))) continue;
    const idx = hasAlpha ? 1 : 0;
    return {
      transcoderFormat: opt.transcoderFormat[idx]!,
      engineFormat: opt.engineFormat[idx]!,
      engineType: opt.engineType[0]!,
    };
  }
  throw new Error('THREE.KTX2Loader: Failed to identify transcoding target.');
}

function getTranscoderFormat(
  basisFormat: number,
  width: number,
  height: number,
  hasAlpha: boolean,
): { transcoderFormat: number; engineFormat: number; engineType: number } {
  return selectBasisTranscodeTarget(basisFormat, width, height, hasAlpha, config);
}

function transcodeKtx2(buffer: ArrayBuffer): {
  faces: Array<{
    mipmaps: Array<{ data: Uint8Array | Uint16Array; width: number; height: number }>;
    width: number;
    height: number;
    format: number;
    type: number;
  }>;
  buffers: ArrayBuffer[];
  width: number;
  height: number;
  hasAlpha: boolean;
  dfdFlags: number;
  format: number;
  type: number;
} {
  if (!basisRuntime?.KTX2File) {
    throw new Error('THREE.KTX2Loader: Basis runtime not initialized');
  }
  const ktx2File = new basisRuntime.KTX2File(new Uint8Array(buffer));
  const cleanup = (): void => {
    ktx2File.close();
    ktx2File.delete();
  };

  if (!ktx2File.isValid()) {
    cleanup();
    throw new Error('THREE.KTX2Loader: Invalid or unsupported .ktx2 file');
  }

  let basisFormat: number;
  if (ktx2File.isUASTC()) basisFormat = BasisFormat.UASTC;
  else if (ktx2File.isETC1S()) basisFormat = BasisFormat.ETC1S;
  else if (ktx2File.isHDR()) basisFormat = BasisFormat.UASTC_HDR;
  else {
    cleanup();
    throw new Error('THREE.KTX2Loader: Unknown Basis encoding');
  }

  const width = ktx2File.getWidth();
  const height = ktx2File.getHeight();
  const layerCount = ktx2File.getLayers() || 1;
  const levelCount = ktx2File.getLevels();
  const faceCount = ktx2File.getFaces();
  const hasAlpha = ktx2File.getHasAlpha();
  const dfdFlags = ktx2File.getDFDFlags();

  try {
    validateBasisTranscodeDimensions(width, height, layerCount, levelCount, faceCount);
  } catch (err) {
    cleanup();
    throw err;
  }

  const { transcoderFormat, engineFormat, engineType } = getTranscoderFormat(
    basisFormat,
    width,
    height,
    hasAlpha,
  );

  if (!ktx2File.startTranscoding()) {
    cleanup();
    throw new Error('THREE.KTX2Loader: .startTranscoding failed');
  }

  const faces: Array<{
    mipmaps: Array<{ data: Uint8Array | Uint16Array; width: number; height: number }>;
    width: number;
    height: number;
    format: number;
    type: number;
  }> = [];
  const buffers: ArrayBuffer[] = [];
  let totalAllocatedBytes = 0;

  for (let face = 0; face < faceCount; face++) {
    const mipmaps: Array<{ data: Uint8Array | Uint16Array; width: number; height: number }> = [];
    for (let mip = 0; mip < levelCount; mip++) {
      const layerMips: Uint8Array[] = [];
      let mipWidth = 0;
      let mipHeight = 0;
      for (let layer = 0; layer < layerCount; layer++) {
        const info = ktx2File.getImageLevelInfo(mip, layer, face);
        mipWidth = levelCount > 1 ? info.origWidth : info.width;
        mipHeight = levelCount > 1 ? info.origHeight : info.height;

        const transcodedByteSize = ktx2File.getImageTranscodedSizeInBytes(
          mip,
          layer,
          face,
          transcoderFormat,
        );
        if (
          !Number.isSafeInteger(transcodedByteSize) ||
          transcodedByteSize <= 0 ||
          totalAllocatedBytes + transcodedByteSize > MAX_BASIS_TOTAL_TRANSCODED_BYTES
        ) {
          cleanup();
          throw new RangeError(
            `THREE.KTX2Loader: Transcoded byte allocation (${totalAllocatedBytes + transcodedByteSize}) exceeds cap (${MAX_BASIS_TOTAL_TRANSCODED_BYTES} B)`,
          );
        }
        totalAllocatedBytes += transcodedByteSize;

        const dst = new Uint8Array(transcodedByteSize);
        const ok = ktx2File.transcodeImage(dst, mip, layer, face, transcoderFormat, 0, -1, -1);
        if (!ok) {
          cleanup();
          throw new Error('THREE.KTX2Loader: .transcodeImage failed.');
        }
        layerMips.push(dst);
      }

      const combined = concatBytes(layerMips);
      if (
        engineType === EngineType.HalfFloatType &&
        combined.byteLength % Uint16Array.BYTES_PER_ELEMENT !== 0
      ) {
        cleanup();
        throw new RangeError(
          `THREE.KTX2Loader: Half-float mip byte length (${combined.byteLength}) must be 2-byte aligned`,
        );
      }
      const mipData: Uint8Array | Uint16Array =
        engineType === EngineType.HalfFloatType
          ? new Uint16Array(
              combined.buffer,
              combined.byteOffset,
              combined.byteLength / Uint16Array.BYTES_PER_ELEMENT,
            )
          : combined;
      mipmaps.push({ data: mipData, width: mipWidth, height: mipHeight });
      buffers.push(mipData.buffer as ArrayBuffer);
    }
    faces.push({ mipmaps, width, height, format: engineFormat, type: engineType });
  }

  cleanup();
  return { faces, buffers, width, height, hasAlpha, dfdFlags, format: engineFormat, type: engineType };
}

if (typeof workerScope.addEventListener === 'function') {
  workerScope.addEventListener('message', (e: MessageEvent<BasisWorkerIncoming>) => {
    const message = e.data;
    if (message.type === 'init') {
      config = message.config;
      initBasis(message.transcoderBinary);
      return;
    }
    if (message.type === 'transcode') {
      const pending = transcoderPending ?? Promise.reject(new Error('Basis worker not initialized'));
      void pending.then(
        () => {
          try {
            const { faces, buffers, width, height, hasAlpha, format, type, dfdFlags } =
              transcodeKtx2(message.buffer);
            workerScope.postMessage(
              {
                type: 'transcode',
                id: message.id,
                data: { faces, width, height, hasAlpha, format, type, dfdFlags },
              },
              buffers,
            );
          } catch (error) {
            workerScope.postMessage({
              type: 'error',
              id: message.id,
              error: error instanceof Error ? error.message : String(error),
              data: {},
            });
          }
        },
        (error) => {
          workerScope.postMessage({
            type: 'error',
            id: message.id,
            error: error instanceof Error ? error.message : String(error),
            data: {},
          });
        },
      );
    }
  });
}
