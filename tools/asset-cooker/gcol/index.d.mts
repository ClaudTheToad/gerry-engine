export const GCOL_MAGIC: number;
export const GCOL_VERSION_MAJOR: number;
export const GCOL_VERSION_MINOR: number;
export const GCOL_HEADER_BYTES: number;
export const GCOL_SECTION_ENTRY_BYTES: number;
export const GCOL_MATERIAL_BYTES: number;
export const GCOL_SHAPE_BYTES: number;
export const GCOL_BOX_BYTES: number;
export const GCOL_MAX_BLOB_BYTES: number;
export const GCOL_MAX_SECTIONS: number;
export const GCOL_MAX_SHAPES: number;
export const GCOL_MAX_TRIS_DESKTOP: number;
export const GCOL_MAX_TRIS_MOBILE: number;
export const GCOL_MAX_TRIS_PER_SHAPE: number;
export const GCOL_MAX_VERTS_PER_SHAPE: number;
export const GCOL_MAX_HULL_VERTS: number;
export const GCOL_MAX_MATERIALS: number;
export const GCOL_NO_BOX_REF: number;

export const GcolSectionTag: {
  readonly Matl: number;
  readonly Shap: number;
  readonly Boxs: number;
  readonly Vert: number;
  readonly Indx: number;
  readonly Grid: number;
};

export const GCOL_FLAG_DIM2: number;
export const GCOL_FLAG_QUANT_POS_RESERVED: number;
export const GCOL_FLAG_HAS_GRID_RESERVED: number;
export const GCOL_FLAG_DETERMINISTIC_COOK: number;
export const GCOL_MAT_FLAG_ENCLOSURE_WALL: number;

export const GcolShapeKind: {
  readonly Box: number;
  readonly Trimesh: number;
  readonly Hull: number;
  readonly Polyline2D: number;
  readonly ConvexPoly2D: number;
};

export const GCOL_SHAPE_FLAG_PHYS: number;
export const GCOL_SHAPE_FLAG_ACOUSTIC: number;
export const GCOL_SHAPE_FLAG_SENSOR: number;
export const GCOL_SHAPE_FLAG_TOGGLEABLE: number;
export const GCOL_SHAPE_FLAG_START_DISABLED: number;
export const GCOL_SHAPE_FLAG_THIN_SHELL: number;
export const GCOL_SHAPE_FLAG_CLOSED: number;
export const GCOL_SHAPE_FLAG_AXIS_ALIGNED: number;
export const GCOL_SHAPE_FLAG_SMOOTH: number;
export const GCOL_SHAPE_FLAG_ONE_WAY: number;

export const DEFAULT_MATERIALS_PATH: string;

export function fnv1a32(str: string | Uint8Array): number;
export function fnv1a64GcolBlob(blob: Uint8Array): bigint;

export function computeConvexHull3D(
  points: number[][],
  nodeName: string,
): { vertices: number[][]; indices: Uint16Array };

export function earClipTriangulate2D(pts: number[][], name: string): number[][];
export function normalizeSimplePolygonCCW(rawPts: number[][], name: string): number[][];
export function partitionPolygonHertelMehlhorn(rawPts: number[][], name: string): number[][][];
export function greedyMergeIntGridRects(
  gridCsv: number[],
  width: number,
  height: number,
): Array<{ x: number; y: number; w: number; h: number; value: number }>;

export interface GcolManifest {
  schema: string;
  dim: number;
  profile: string;
  hash: string;
  hashLo: number;
  hashHi: number;
  totalBytes: number;
  counts: {
    shapes: number;
    boxes: number;
    trimeshes: number;
    hulls: number;
    convexPolys2D: number;
    polylines2D: number;
    tris: number;
    verts: number;
    indices: number;
    materials: number;
  };
  worldAabb: {
    min: [number, number, number];
    max: [number, number, number];
  };
  materials: Array<{ id: number; name: string; nameHash: string }>;
  groups: Record<string, number>;
  shapes: Array<{
    name: string;
    nameHash: string;
    kind: string;
    material: string;
    group: string | null;
    groupId: number;
    flags: number;
    tris: number;
    verts: number;
  }>;
  warnings: string[];
}

export interface ParsedGcolHeader {
  magic: number;
  versionMajor: number;
  versionMinor: number;
  flags: number;
  sectionCount: number;
  headerBytes: number;
  totalBytes: number;
  shapeCount: number;
  worldAabbMin: [number, number, number];
  worldAabbMax: [number, number, number];
  payloadHash: bigint;
  cookInfo: number;
  sections: Array<{ tag: number; offset: number; size: number; count: number }>;
}

export function inspectGcolBuffer(blob: Uint8Array): ParsedGcolHeader;

export function cookCollision(
  inPath: string,
  outPath: string,
  options?: {
    dim?: number;
    profile?: string;
    ppm?: number;
    ldtkMap?: string;
    materialsPath?: string;
    collisionLayer?: string;
    check?: boolean;
  },
): Promise<{
  blob: Uint8Array;
  manifest: GcolManifest;
  outPath: string;
  manifestPath: string;
  checked: boolean;
}>;
