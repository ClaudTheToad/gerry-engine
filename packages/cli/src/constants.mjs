import {
  DSP_ABI_VERSION,
  DSP_ABI_VERSION_MAJOR,
  DSP_ABI_VERSION_MINOR,
  FEATURE_AI_FLIGHT_ID,
  FEATURE_DIAGNOSTICS_ID,
  FEATURE_POLISH_CMD_RING_ID,
  FEATURE_POLISH_ID,
  GERRY_ABI_LAYOUT_HASH_HEX,
  GERRY_ABI_LAYOUT_HASH_HI,
  GERRY_ABI_LAYOUT_HASH_LO,
  GERRY_ABI_VERSION,
  GERRY_ABI_VERSION_MAJOR,
  GERRY_ABI_VERSION_MINOR,
  POLISH_EXPORT_SYMBOLS,
  POLISH_MAGIC,
  SIM_CAP_AUDIO_OCCLUSION,
  SIM_CAP_DETERMINISTIC,
  SIM_CAP_POLISH,
  SIM_CAP_RELAXED_SIMD,
  SIM_CAP_SIMD128,
  SIM_CAP_SLICE,
  SIM_CAP_WASM32,
  SIM_REQUIRED_ABI_V4_EXPORTS,
} from './abi-constants.generated.mjs';

export const DEFAULT_REPO = 'ClaudTheToad/gerry-engine';
export const DEFAULT_SIGNER_WORKFLOW =
  'ClaudTheToad/gerry-engine/.github/workflows/release.yml';

export const ALLOWED_DOWNLOAD_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export const MAX_REDIRECTS = 3;
export const DOWNLOAD_SIZE_HEADROOM = 1.01;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_RETRIES = 3;
export const DEFAULT_ATTESTATION_BUNDLE_MAX_BYTES = 2 * 1024 * 1024;
export const DEFAULT_FALLBACK_MAX_BYTES = 64 * 1024 * 1024;

export const EXIT_OK = 0;
export const EXIT_ERROR = 1;
export const EXIT_INTEGRITY_MISMATCH = 2;
export const EXIT_OFFLINE = 3;

export const EXPECTED_ABI_VERSION = GERRY_ABI_VERSION;
export const EXPECTED_ABI_VERSION_MAJOR = GERRY_ABI_VERSION_MAJOR;
export const EXPECTED_ABI_VERSION_MINOR = GERRY_ABI_VERSION_MINOR;
export const EXPECTED_ABI_LAYOUT_HASH_LO = GERRY_ABI_LAYOUT_HASH_LO;
export const EXPECTED_ABI_LAYOUT_HASH_HI = GERRY_ABI_LAYOUT_HASH_HI;
export const EXPECTED_ABI_LAYOUT_HASH_HEX = GERRY_ABI_LAYOUT_HASH_HEX;
export const EXPECTED_DSP_ABI_VERSION = DSP_ABI_VERSION;
export const EXPECTED_DSP_ABI_VERSION_MAJOR = DSP_ABI_VERSION_MAJOR;
export const EXPECTED_DSP_ABI_VERSION_MINOR = DSP_ABI_VERSION_MINOR;

export {
  DSP_ABI_VERSION,
  DSP_ABI_VERSION_MAJOR,
  DSP_ABI_VERSION_MINOR,
  FEATURE_AI_FLIGHT_ID,
  FEATURE_DIAGNOSTICS_ID,
  FEATURE_POLISH_CMD_RING_ID,
  FEATURE_POLISH_ID,
  GERRY_ABI_LAYOUT_HASH_HEX,
  GERRY_ABI_LAYOUT_HASH_HI,
  GERRY_ABI_LAYOUT_HASH_LO,
  GERRY_ABI_VERSION,
  GERRY_ABI_VERSION_MAJOR,
  GERRY_ABI_VERSION_MINOR,
  POLISH_EXPORT_SYMBOLS,
  POLISH_MAGIC,
  SIM_CAP_AUDIO_OCCLUSION,
  SIM_CAP_DETERMINISTIC,
  SIM_CAP_POLISH,
  SIM_CAP_RELAXED_SIMD,
  SIM_CAP_SIMD128,
  SIM_CAP_SLICE,
  SIM_CAP_WASM32,
  SIM_REQUIRED_ABI_V4_EXPORTS,
};

export function formatAbiVersionHex(versionWord) {
  return `0x${(Number(versionWord) >>> 0).toString(16).padStart(8, '0')}`;
}

export const MODE_A_ENTRY_MAX_BYTES = 163_840;

export const SIM_WASM_ROLES = new Set([
  'sim-simd128',
  'sim-relaxed',
  'sim-2d-simd128',
  'sim-2d-relaxed',
]);
export const RELAXED_SIMD_ROLES = new Set(['sim-relaxed', 'sim-2d-relaxed']);
export const AUDIO_DSP_WASM_ROLES = new Set(['audio-dsp', 'audio-dsp-lite']);

export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const SEMVER_RE = /^([0-9]+)\.([0-9]+)\.([0-9]+)(?:-([0-9A-Za-z.-]+))?$/;
export const SAFE_FILENAME_RE = /^[A-Za-z0-9._-]+$/;

export const WINDOWS_RESERVED_BASENAMES = new Set([
  'CON',
  'PRN',
  'AUX',
  'NUL',
  'COM1',
  'COM2',
  'COM3',
  'COM4',
  'COM5',
  'COM6',
  'COM7',
  'COM8',
  'COM9',
  'LPT1',
  'LPT2',
  'LPT3',
  'LPT4',
  'LPT5',
  'LPT6',
  'LPT7',
  'LPT8',
  'LPT9',
]);
