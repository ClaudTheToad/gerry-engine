export interface ParsedCookerArgs {
  command: 'help' | 'self-test' | 'inspect-ktx2' | 'cook-ktx2' | 'cook-gltf' | null;
  positionals: string[];
  mode: string | undefined;
  colorspace: string | undefined;
  normalMap: boolean;
  root: string | undefined;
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

export interface MeshoptSelfTestSummary {
  status: 'ok';
  vertices: number;
  lod0Triangles: number;
  lod1Triangles: number;
  lod1RelativeError: number;
  rawFloatBytes: number;
  cookedMeshoptBytes: number;
  compressionRatio: number;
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

export function printHelp(): void;
export function validateSafePathArg(
  label: string,
  rawPath: string,
  mustExist: boolean,
  rootDir?: string,
): string;
export function assertDistinctInOutPaths(inFile: string, outFile: string): void;
export function inspectKtx2File(filePath: string): Ktx2InspectionResult;
export function runMeshoptSelfTest(): Promise<MeshoptSelfTestSummary>;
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
export function parseCliArgs(argv: string[]): ParsedCookerArgs;
export function main(argv?: string[]): Promise<void>;
