export const GLTF_COMPONENT_TYPES: {
  readonly BYTE: 5120;
  readonly UNSIGNED_BYTE: 5121;
  readonly SHORT: 5122;
  readonly UNSIGNED_SHORT: 5123;
  readonly UNSIGNED_INT: 5125;
  readonly FLOAT: 5126;
};

export const GLTF_TYPE_COUNTS: {
  readonly SCALAR: 1;
  readonly VEC2: 2;
  readonly VEC3: 3;
  readonly VEC4: 4;
  readonly MAT2: 4;
  readonly MAT3: 9;
  readonly MAT4: 16;
};

export const GLTF_PRIMITIVE_MODES: {
  readonly POINTS: 0;
  readonly LINES: 1;
  readonly LINE_LOOP: 2;
  readonly LINE_STRIP: 3;
  readonly TRIANGLES: 4;
  readonly TRIANGLE_STRIP: 5;
  readonly TRIANGLE_FAN: 6;
};

export interface GlbPrimitive {
  mode: number;
  hasIndices: boolean;
  vertexCount: number;
  positions: Float64Array;
  normals: Float64Array | null;
  uvs: Float64Array | null;
  joints: Uint32Array | null;
  weights: Float64Array | null;
  indices: Uint32Array;
  materialIndex: number | null;
  materialName: string | null;
  materialExtras: Record<string, unknown> | null;
  extras: Record<string, unknown> | null;
}

export interface GlbMesh {
  index: number;
  name: string;
  extras: Record<string, unknown> | null;
  primitives: GlbPrimitive[];
}

export interface GlbNode {
  index: number;
  name: string;
  parentIndex: number;
  children: number[];
  mesh: number | null;
  skin: number | null;
  extras: Record<string, unknown> | null;
  translation: number[];
  rotation: number[];
  scale: number[];
  localMatrix: Float64Array;
  worldMatrix: Float64Array;
}

export interface GlbSkin {
  index: number;
  name: string;
  joints: number[];
  skeleton: number | null;
  inverseBindMatrices: Float64Array;
}

export interface GlbSampler {
  interpolation: 'LINEAR' | 'STEP';
  input: Float64Array;
  output: Float64Array;
  componentCount: number;
}

export interface GlbAnimationChannel {
  targetNode: number;
  path: 'translation' | 'rotation' | 'scale' | 'weights';
  samplerIndex: number;
}

export interface GlbAnimation {
  index: number;
  name: string;
  samplers: GlbSampler[];
  channels: GlbAnimationChannel[];
}

export interface ParsedGlb {
  asset: { version: string; [k: string]: unknown };
  sceneNodeIndices: number[];
  nodes: GlbNode[];
  meshes: GlbMesh[];
  materials: Array<{ index: number; name: string | null; extras: Record<string, unknown> | null }>;
  skins: GlbSkin[];
  animations: GlbAnimation[];
  warnings: string[];
}

export function loadMeshoptimizer(): Promise<{
  MeshoptEncoder: {
    ready: Promise<void>;
    reorderMesh: (indices: Uint32Array, triangles: boolean, optsize: boolean) => [Uint32Array, number];
    encodeGltfBuffer: (source: Uint8Array, count: number, size: number, mode: string) => Uint8Array;
    encodeFilterExp: (source: Float32Array, count: number, stride: number, bits: number, mode?: string) => Uint8Array;
    encodeFilterOct: (source: Float32Array, count: number, stride: number, bits: number) => Uint8Array;
  };
  MeshoptDecoder: {
    ready: Promise<void>;
    decodeGltfBuffer: (target: Uint8Array, count: number, size: number, source: Uint8Array, mode: string, filter?: string) => void;
  };
  MeshoptSimplifier: {
    ready: Promise<void>;
  };
}>;

export function mulMat4F64(a: Float64Array, b: Float64Array, out?: Float64Array): Float64Array;
export function composeTrsMat4F64(
  t: number[],
  q: number[],
  s: number[],
  out?: Float64Array,
): Float64Array;
export function normalizeComponentValue(
  raw: number,
  componentType: number,
  normalized: boolean,
): number;

export function parseGlb(
  rawInput: Uint8Array | ArrayBuffer | ArrayBufferView,
  options?: { maxFileBytes?: number; maxBufferBytes?: number },
): Promise<ParsedGlb>;

export function readGlbFile(
  filePath: string,
  options?: { maxFileBytes?: number; maxBufferBytes?: number },
): Promise<ParsedGlb>;
