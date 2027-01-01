import {
  DEFAULT_GSCNB_MAX_ENTRY_COUNT,
  DEFAULT_GSCNB_MAX_TOTAL_BYTES,
  GSCNB_MAGIC,
  GSCNB_ROLE,
  align16,
  assertNoPrototypePollution,
  resolveBundleLookupRef,
  unpackSceneBundle,
} from '../../../tools/asset-cooker/bundle/scene-bundle.mjs';

export {
  DEFAULT_GSCNB_MAX_ENTRY_COUNT,
  DEFAULT_GSCNB_MAX_TOTAL_BYTES,
  align16,
  assertNoPrototypePollution,
};

export interface UnpackRuntimeSceneBundleOptions {
  readonly verifyChecksums?: boolean;
  readonly maxTotalBytes?: number;
  readonly maxEntryCount?: number;
}

export interface UnpackedRuntimeSceneBundle {
  readonly schema: string;
  readonly manifest: Record<string, unknown>;
  readonly manifestPath: string;
  readonly gcolBytes?: Uint8Array;
  readonly entries: Record<string, Uint8Array>;
  readonly audioEntries: Record<string, Uint8Array>;
  readonly rawBuffer: ArrayBuffer | null;
}

const AUDIO_EXT_RE = /\.(?:wav|ogg|mp3|gab|flac|opus)(?:[?#].*)?$/i;

export function isGscnbUrl(url: string): boolean {
  const clean = url.split(/[?#]/)[0]?.toLowerCase() ?? '';
  return clean.endsWith('.gscnb');
}

export function hasGscnbMagic(input: ArrayBuffer | ArrayBufferView): boolean {
  if (input instanceof ArrayBuffer) {
    if (input.byteLength < 4) return false;
    return new DataView(input).getUint32(0, true) === GSCNB_MAGIC;
  }
  if (ArrayBuffer.isView(input)) {
    if (input.byteLength < 4) return false;
    return new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true) === GSCNB_MAGIC;
  }
  return false;
}

export function hasGcolMagic(input: ArrayBuffer | ArrayBufferView): boolean {
  const bytes =
    input instanceof ArrayBuffer
      ? new Uint8Array(input)
      : new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  return (
    bytes.byteLength >= 4 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x43 &&
    bytes[2] === 0x4f &&
    bytes[3] === 0x4c
  );
}

function extractManifestCollisionRef(manifest: Record<string, unknown>): string | undefined {
  const collision = manifest.collision;
  if (typeof collision === 'string' && collision.trim().length > 0) {
    return collision;
  }
  if (collision && typeof collision === 'object') {
    const c = collision as Record<string, unknown>;
    for (const key of ['gcolUrl', 'gcol', 'url', 'path', 'file']) {
      const val = c[key];
      if (typeof val === 'string' && val.trim().length > 0) {
        return val;
      }
    }
  }
  if (typeof manifest.gcol === 'string' && manifest.gcol.trim().length > 0) {
    return manifest.gcol;
  }
  return undefined;
}

export function unpackRuntimeSceneBundle(
  input: ArrayBuffer | ArrayBufferView,
  options?: UnpackRuntimeSceneBundleOptions,
): UnpackedRuntimeSceneBundle {
  const unpacked = unpackSceneBundle(input, options);
  const entries: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;
  const audioEntries: Record<string, Uint8Array> = Object.create(null) as Record<string, Uint8Array>;

  let collisionEntryData: Uint8Array | undefined;
  let sharedBuffer: ArrayBuffer | null = null;
  let sharedBufferCheckInitialized = false;

  for (let i = 0; i < unpacked.entries.length; i++) {
    const entry = unpacked.entries[i]!;
    entries[entry.path] = entry.data;
    if (entry.roleCode === GSCNB_ROLE.AUDIO || AUDIO_EXT_RE.test(entry.path)) {
      audioEntries[entry.path] = entry.data;
    }
    if (!collisionEntryData && (entry.roleCode === GSCNB_ROLE.COLLISION || entry.path.toLowerCase().endsWith('.gcol'))) {
      collisionEntryData = entry.data;
    }
    if (!sharedBufferCheckInitialized) {
      sharedBufferCheckInitialized = true;
      sharedBuffer = entry.data.buffer instanceof ArrayBuffer ? entry.data.buffer : null;
    } else if (sharedBuffer !== null && entry.data.buffer !== sharedBuffer) {
      sharedBuffer = null;
    }
  }

  let gcolBytes: Uint8Array | undefined;
  const gcolRef = extractManifestCollisionRef(unpacked.manifest);
  if (gcolRef) {
    try {
      const resolved = resolveBundleLookupRef(gcolRef);
      gcolBytes = entries[resolved.path];
    } catch {
      // Ignore non-bundle ref and fall back to collision-role entry if present
    }
  }
  if (!gcolBytes && collisionEntryData) {
    gcolBytes = collisionEntryData;
  }

  return {
    schema: unpacked.schema,
    manifest: unpacked.manifest,
    manifestPath: unpacked.manifestPath,
    ...(gcolBytes ? { gcolBytes } : {}),
    entries,
    audioEntries,
    rawBuffer: sharedBuffer,
  };
}
