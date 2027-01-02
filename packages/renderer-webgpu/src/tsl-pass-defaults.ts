/**
 * Pure numeric constant defaults shared between `EngineRenderer`, `EnginePostPipeline`,
 * and lazy-loaded Desktop-3D WebGPU TSL passes (`0` Three.js imports).
 */

export const SH9_DEFAULT_SSILVB_BALANCE = 0.6 as const;

export const SSILVB_DEFAULT_INTENSITY = 1.0 as const;
export const SSILVB_DEFAULT_RADIUS = 3.5 as const;
export const SSILVB_DEFAULT_THICKNESS = 0.65 as const;
export const SSILVB_DEFAULT_SLICE_COUNT = 2 as const;
export const SSILVB_DEFAULT_STEP_COUNT = 4 as const;
export const SSILVB_DEFAULT_BACKFACE_LIGHTING = 0.15 as const;
export const SSILVB_DEFAULT_MAX_LUMINANCE = 6.0 as const;
export const SSILVB_DEFAULT_TEMPORAL_ALPHA = 0.12 as const;

export const PCSS_DEFAULT_LIGHT_SIZE = 0.02 as const;
export const PCSS_DEFAULT_MAX_PENUMBRA_TEXELS = 10.0 as const;

export const SSR_DEFAULT_INTENSITY = 1.0 as const;
export const SSR_DEFAULT_MAX_DISTANCE = 24.0 as const;
export const SSR_DEFAULT_MAX_ROUGHNESS = 0.48 as const;
export const SSR_DEFAULT_THICKNESS = 0.18 as const;
export const SSR_DEFAULT_MAX_STEPS = 28 as const;

export const GODRAYS_RESOLUTION_SCALE = 0.25 as const;
export const GODRAYS_DEFAULT_MAX_DISTANCE = 90.0 as const;
export const GODRAYS_DEFAULT_MIE_G = 0.76 as const;
export const GODRAYS_DEFAULT_DENSITY = 0.018 as const;

export const SMAA_SEARCH_TEX_WIDTH = 64 as const;
export const SMAA_SEARCH_TEX_HEIGHT = 32 as const;
export const SMAA_AREA_TEX_WIDTH = 160 as const;
export const SMAA_AREA_TEX_HEIGHT = 560 as const;
