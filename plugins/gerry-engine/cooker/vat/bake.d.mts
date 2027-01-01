import type { InspectVatResult } from '../cli.d.mts';

export const VAT_TEXTURE_WIDTH: number;

export interface VatClipManifest {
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
}

export interface VatManifest {
  schema: string;
  source: { name: string; sha256: string };
  mesh: {
    file: string;
    vertexCount: number;
    triangleCount: number;
    bindBounds: [[number, number, number], [number, number, number]];
    cullRadius: number;
  };
  textures: {
    position: Record<string, unknown>;
    normal?: Record<string, unknown>;
  };
  fps: number;
  clipTableHash: number;
  clips: VatClipManifest[];
  payloadSha256: { pos: string; nrm?: string };
  lod1?: Record<string, unknown>;
  warnings: string[];
}

export function computeClipTableHash(
  clips: Array<{ id: number; name: string; firstFrame: number; frameCount: number; loop: boolean }>,
  vertexCount: number,
): number;

export function buildCrowdClipsRust(vatJson: VatManifest): string;

export function cookVat(
  inGlbPath: string,
  outPrefix: string,
  options?: {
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
  },
): Promise<{
  manifest: VatManifest;
  jsonPath: string;
  checked: boolean;
  lod0: {
    manifest: VatManifest;
    meshGlbBytes: Uint8Array;
    posKtx2Bytes: Uint8Array;
    nrmKtx2Bytes: Uint8Array | null;
    posPayload: Uint8Array;
    nrmPayload: Uint8Array | null;
  };
  lod1: unknown;
}>;

export const VAT_MAX_KTX2_UNCOMPRESSED_BYTES: number;

export function assertNoPrototypePollution(value: unknown, label?: string): void;
export function isPathWithinRoot(candidatePath: string, rootDir: string): boolean;

export function inspectVatFile(
  vatJsonPath: string,
  options?: { root?: string },
): Promise<InspectVatResult>;
