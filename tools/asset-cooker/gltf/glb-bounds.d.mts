export interface GlbBoundsNode {
  index: number;
  name: string;
  parentIndex: number;
  children: number[];
  mesh: number | null;
  extras: Record<string, unknown> | null;
  localMatrix: Float64Array;
  worldMatrix: Float64Array;
}

export interface GlbBoundsPrimitive {
  index: number;
  mode: number;
  positionAccessor: number;
  localMin: [number, number, number];
  localMax: [number, number, number];
  materialIndex: number | null;
  extras: Record<string, unknown> | null;
}

export interface GlbBoundsMesh {
  index: number;
  name: string;
  extras: Record<string, unknown> | null;
  primitives: GlbBoundsPrimitive[];
}

export interface GlbBoundsBox {
  name: string;
  nodeName: string;
  nodeIndex: number;
  meshIndex: number;
  meshName: string;
  primitiveIndex: number;
  worldAabbMin: [number, number, number];
  worldAabbMax: [number, number, number];
  center: [number, number, number];
  extents: [number, number, number];
  obb: {
    localMin: [number, number, number];
    localMax: [number, number, number];
    worldMat4: number[];
  };
}

export interface GlbBoundsDiagnostic {
  code: string;
  severity: 'warn';
  path: string;
  message: string;
}

export interface GlbBoundsResult {
  asset: { version: string; [k: string]: unknown };
  nodes: GlbBoundsNode[];
  meshes: GlbBoundsMesh[];
  overallAabbMin: [number, number, number];
  overallAabbMax: [number, number, number];
  boxes: GlbBoundsBox[];
  diagnostics: GlbBoundsDiagnostic[];
  warnings: string[];
}

export function extractGlbBoundsZeroDep(
  rawInput: Uint8Array | ArrayBuffer | ArrayBufferView,
  options?: { maxFileBytes?: number },
): GlbBoundsResult;
