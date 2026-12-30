/**
 * Canonical GCOL v1 ABI constants, section tags, FNV-1a hashes, and deterministic float helpers.
 * Mirrors `crates/gerry-abi/src/collision.rs` and `packages/abi/src/index.ts` byte-for-byte.
 */

export const GCOL_MAGIC = 0x4c4f4347; // "GCOL" LE
export const GCOL_VERSION_MAJOR = 1;
export const GCOL_VERSION_MINOR = 0;
export const GCOL_HEADER_BYTES = 64;
export const GCOL_SECTION_ENTRY_BYTES = 16;
export const GCOL_MATERIAL_BYTES = 16;
export const GCOL_SHAPE_BYTES = 64;
export const GCOL_BOX_BYTES = 48;

export const GCOL_MAX_BLOB_BYTES = 4_194_304; // 4 MiB
export const GCOL_MAX_SECTIONS = 16;
export const GCOL_MAX_SHAPES = 1024;
export const GCOL_MAX_TRIS_DESKTOP = 32_768;
export const GCOL_MAX_TRIS_MOBILE = 16_384;
export const GCOL_MAX_TRIS_PER_SHAPE = 20_000;
export const GCOL_MAX_VERTS_PER_SHAPE = 65_535;
export const GCOL_MAX_HULL_VERTS = 64;
export const GCOL_MAX_MATERIALS = 64;
export const GCOL_NO_BOX_REF = 0xffff_ffff;
export const GCOL_MAX_COORD_ABS = 100_000; // matches runtime validation |coord| <= 1e5

export const GcolSectionTag = Object.freeze({
  Matl: 0x4c54414d, // "MATL"
  Shap: 0x50414853, // "SHAP"
  Boxs: 0x53584f42, // "BOXS"
  Vert: 0x54524556, // "VERT"
  Indx: 0x58444e49, // "INDX"
  Grid: 0x44495247, // "GRID"
});

export const GCOL_FLAG_DIM2 = 0x0000_0001;
export const GCOL_FLAG_QUANT_POS_RESERVED = 0x0000_0002;
export const GCOL_FLAG_HAS_GRID_RESERVED = 0x0000_0004;
export const GCOL_FLAG_DETERMINISTIC_COOK = 0x0000_0008;

export const GCOL_MAT_FLAG_ENCLOSURE_WALL = 0x01;

export const GcolShapeKind = Object.freeze({
  Box: 0,
  Trimesh: 1,
  Hull: 2,
  Polyline2D: 3,
  ConvexPoly2D: 4,
});

export const GCOL_SHAPE_FLAG_PHYS = 0x0001;
export const GCOL_SHAPE_FLAG_ACOUSTIC = 0x0002;
export const GCOL_SHAPE_FLAG_SENSOR = 0x0004;
export const GCOL_SHAPE_FLAG_TOGGLEABLE = 0x0008;
export const GCOL_SHAPE_FLAG_START_DISABLED = 0x0010;
export const GCOL_SHAPE_FLAG_THIN_SHELL = 0x0020;
export const GCOL_SHAPE_FLAG_CLOSED = 0x0040;
export const GCOL_SHAPE_FLAG_AXIS_ALIGNED = 0x0080;
export const GCOL_SHAPE_FLAG_SMOOTH = 0x0100;
export const GCOL_SHAPE_FLAG_ONE_WAY = 0x0200;

export const SURFACE_CLASS_MAP = Object.freeze({
  generic: 0,
  concrete: 1,
  metal: 2,
  wood: 3,
  glass: 4,
  dirt: 5,
  water: 6,
});

const textEncoder = new TextEncoder();
const FNV64_OFFSET = 0xcbf29ce484222325n;
const FNV64_PRIME = 0x00000100000001b3n;
const MASK64 = 0xffff_ffff_ffff_ffffn;

/** Computes unsigned 32-bit FNV-1a hash over UTF-8 string bytes. */
export function fnv1a32(str) {
  const bytes = typeof str === 'string' ? textEncoder.encode(str) : str;
  let hash = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    hash ^= bytes[i];
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/**
 * Computes canonical 64-bit FNV-1a hash over the full GCOL blob `[0..totalBytes)`
 * treating header bytes `@48..56` (`payload_hash`) as `0`.
 * Matches `gerry_abi::collision::gcol_compute_blob_hash` byte-for-byte.
 */
export function fnv1a64GcolBlob(blob) {
  let hash = FNV64_OFFSET;
  for (let i = 0; i < blob.length; i++) {
    const b = i >= 48 && i < 56 ? 0 : blob[i];
    hash ^= BigInt(b);
    hash = (hash * FNV64_PRIME) & MASK64;
  }
  return hash;
}

/** Rounds a finite number to IEEE-754 float32 and normalizes `-0` to `+0`. */
export function froundClean(value) {
  if (!Number.isFinite(value)) {
    throw new Error(`Non-finite float encountered in GCOL geometry: ${value}`);
  }
  const rounded = Math.fround(value);
  return rounded === 0 ? 0 : rounded;
}

/** Compares two ASCII/UTF-8 strings deterministically by UTF-8 byte order (independent of OS locale). */
export function compareStringsLex(a, b) {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
