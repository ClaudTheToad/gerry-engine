import type { CookSceneBundleResult } from './bundle/cook-bundle.mjs';

export type CookerCommand =
  | 'help'
  | 'self-test'
  | 'inspect-ktx2'
  | 'cook-ktx2'
  | 'cook-gltf'
  | 'cook-mesh'
  | 'cook-collision'
  | 'cook-vat'
  | 'inspect-vat'
  | 'cook-bundle'
  | null;

export interface ParsedCookerArgs {
  command: CookerCommand;
  positionals: string[];
  mode: string | undefined;
  colorspace: string | undefined;
  normalMap: boolean;
  root: string | undefined;
  dim?: number | undefined;
  profile?: string | undefined;
  ppm?: number | undefined;
  ldtkMap?: string | undefined;
  materials?: string | undefined;
  collisionLayer?: string | undefined;
  check?: boolean | undefined;
  clips?: string | undefined;
  fps?: string | undefined;
  maxVerts?: number | undefined;
  budget?: string | undefined;
  normals?: string | undefined;
  precision?: string | undefined;
  supercompression?: string | undefined;
  rootMotion?: string | undefined;
  events?: string[] | undefined;
  lodMesh?: string | undefined;
  emitRust?: string | undefined;
  forceLoop?: boolean | undefined;
  jsonOnly?: boolean | undefined;
  lods?: string | undefined;
  out?: string | undefined;
  json?: boolean | undefined;
  timing?: boolean | undefined;
}

export interface Ktx2InspectionResult {
  width: number;
  height: number;
  layers: number;
  faces: number;
  mipLevels: number;
  supercompression: string;
  fileBytes: number;
}

export interface GcolSelfTestSummary {
  status: 'ok';
  shapes: number;
  boxes: number;
  hulls: number;
  trimeshes: number;
  tris: number;
  totalBytes: number;
  hash: string;
}

export interface VatSelfTestSummary {
  status: 'ok';
  fixtureBytes: number;
  vertexCount: number;
  clips: number;
  totalFrames: number;
  cullRadius: number;
  clipTableHash: string;
  supercompression: string;
  maxRoundtripErrorMm: number;
}

export interface BundleSelfTestSummary {
  status: 'ok';
  schema: string;
  entryCount: number;
  deduplicatedRefs: number;
  totalBytes: number;
  fnv1a64Hex: string;
}

export interface MeshoptSelfTestSummary {
  status: 'ok';
  vertices: number;
  lod0Triangles: number;
  lod1Triangles: number;
  lod1RelativeError: number;
  rawFloatBytes: number;
  cookedMeshoptBytes: number;
  compressionRatio: number;
  gcol: GcolSelfTestSummary;
  vat: VatSelfTestSummary;
  bundle: BundleSelfTestSummary;
}

export interface CookKtx2Options {
  mode?: string;
  colorspace?: string;
  normalMap?: boolean;
  root?: string;
}

export interface CookGltfOptions {
  root?: string;
}

export interface CookCollisionCliOptions {
  dim?: number;
  profile?: string;
  ppm?: number;
  ldtkMap?: string;
  materials?: string;
  collisionLayer?: string;
  check?: boolean;
  root?: string;
}

export interface CookCollisionCliResult {
  status: 'ok';
  checked: boolean;
  outPath: string;
  manifestPath: string;
  hash: string;
  dim: number;
  profile: string;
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
  warnings: string[];
}

export interface CookVatCliOptions {
  clips?: string;
  fps?: string;
  maxVerts?: number;
  budget?: string;
  normals?: string;
  precision?: string;
  supercompression?: string;
  rootMotion?: string;
  events?: string[];
  lodMesh?: string;
  emitRust?: string;
  forceLoop?: boolean;
  jsonOnly?: boolean;
  check?: boolean;
  root?: string;
}

export interface CookVatCliResult {
  status: 'ok';
  checked: boolean;
  jsonPath: string;
  mesh: {
    file: string;
    vertexCount: number;
    triangleCount: number;
    bindBounds: [[number, number, number], [number, number, number]];
    cullRadius: number;
  };
  clipTableHash: string;
  clips: number;
  payloadSha256: {
    pos: string;
    nrm?: string;
  };
  warnings: string[];
}

export interface InspectVatResult {
  schema: string;
  mesh: {
    file: string;
    vertexCount: number;
    triangleCount: number;
    bindBounds: [[number, number, number], [number, number, number]];
    cullRadius: number;
  };
  clipTableHash: string;
  clips: Array<{
    id: number;
    name: string;
    fps: number;
    firstFrame: number;
    frameCount: number;
    durationSec: number;
    loop: boolean;
    hold: boolean;
    rootMotion: string;
    strideMeters: number;
    speedMps: number;
    rootDisplacement: [number, number, number];
    events: Array<{ name: string; phase: number }>;
    seamErrorMm: number;
  }>;
  textures: {
    position: Record<string, unknown>;
    normal: Record<string, unknown> | null;
  };
}

export interface CookMeshCliOptions {
  lods?: string | number[];
  check?: boolean;
  root?: string;
}

export interface CookMeshCliResult {
  status: 'ok';
  checked: boolean;
  outPath: string;
  sha256: string;
  meshes: number;
  materials: number;
  vertices: number;
  lodRatios: number[];
  lod0Triangles: number;
  lod1Triangles: number;
  lod2Triangles: number;
  rawMeshBytes: number;
  compressedMeshBytes: number;
  outBytes: number;
}

export function printHelp(): void;
export function validateSafePathArg(
  label: string,
  rawPath: string,
  mustExist: boolean,
  rootDir?: string,
): string;
export function assertDistinctInOutPaths(inFile: string, outFile: string): void;
export function inspectKtx2File(filePath: string): Ktx2InspectionResult;
export function runMeshoptSelfTest(options?: { silent?: boolean }): Promise<MeshoptSelfTestSummary>;
export function buildToktxArgs(
  inFile: string,
  outFile: string,
  options?: CookKtx2Options,
): string[];
export function buildGltfpackArgs(inFile: string, outFile: string): string[];
export function cookKtx2External(
  inFileRaw: string,
  outFileRaw: string,
  options?: CookKtx2Options,
): void;
export function cookGltfExternal(
  inFileRaw: string,
  outFileRaw: string,
  options?: CookGltfOptions,
): void;
export function cookMeshCli(
  inFileRaw: string,
  outFileRaw: string,
  options?: CookMeshCliOptions,
): Promise<CookMeshCliResult>;
export function cookCollisionCli(
  inFileRaw: string,
  outFileRaw: string,
  options?: CookCollisionCliOptions,
): Promise<CookCollisionCliResult>;
export function cookVatCli(
  inFileRaw: string,
  outPrefixRaw: string,
  options?: CookVatCliOptions,
): Promise<CookVatCliResult>;
export function inspectVatCli(
  vatJsonRaw: string,
  options?: { root?: string },
): Promise<InspectVatResult>;
export interface CookBundleCliOptions {
  root?: string;
  check?: boolean;
}

export function cookBundleCli(
  inFileRaw: string,
  outFileRaw: string,
  options?: CookBundleCliOptions,
): Promise<CookSceneBundleResult>;
export function parseCliArgs(argv: string[]): ParsedCookerArgs;
export function main(argv?: string[]): Promise<void>;
