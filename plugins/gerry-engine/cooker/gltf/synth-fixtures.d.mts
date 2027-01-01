export function packGlbFromParts(
  gltfJson: Record<string, unknown>,
  binBuffers: ArrayLike<ArrayBufferView>,
): { glb: Uint8Array; offsets: number[] };

export function analyticWormKeyframes(): {
  jointOffsetsY: number[];
  idleDuration: number;
  walkDuration: number;
  walkStrideZ: number;
  attackDuration: number;
};

export function buildProceduralCapsuleWormGlb(): Uint8Array;
export function buildProceduralCollisionGlb(): Uint8Array;
