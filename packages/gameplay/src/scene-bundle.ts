import {
  GSCNB_MAGIC,
  GSCNB_ROLE,
  computeFnv1a64,
  isBuiltinAssetRef,
  resolveBundleLookupRef,
  unpackSceneBundle,
} from '../../../tools/asset-cooker/bundle/scene-bundle.mjs';
import type { GerrySceneV1 } from './types';

export type SceneBundleEntriesInput =
  | ReadonlyMap<string, Uint8Array>
  | Readonly<Record<string, Uint8Array>>;

export interface UnpackedGameplaySceneBundle {
  readonly schema: string;
  readonly manifest: GerrySceneV1;
  readonly manifestPath: string;
  readonly containerDigestHex: string;
  readonly gcolBytes?: Uint8Array;
  readonly entries: ReadonlyMap<string, Uint8Array>;
}

const VIRTUAL_BUNDLE_ORIGIN = 'http://__gscnb__.invalid/';

export function toExactArrayBuffer(src: ArrayBuffer | Uint8Array): ArrayBuffer {
  if (src instanceof ArrayBuffer) return src;
  if (
    src.buffer instanceof ArrayBuffer &&
    src.byteOffset === 0 &&
    src.byteLength === src.buffer.byteLength
  ) {
    return src.buffer;
  }
  return src.buffer.slice(src.byteOffset, src.byteOffset + src.byteLength) as ArrayBuffer;
}

export function computeBundlePayloadDigest(bytes: Uint8Array): string {
  const hash = computeFnv1a64(bytes);
  return `${bytes.byteLength}:${hash.toString(16).padStart(16, '0')}`;
}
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
    return (
      new DataView(input.buffer, input.byteOffset, input.byteLength).getUint32(0, true) ===
      GSCNB_MAGIC
    );
  }
  return false;
}

function extractManifestCollisionRef(manifest: GerrySceneV1): string | undefined {
  const rawCollision: unknown = manifest.collision;
  if (typeof rawCollision === 'string' && rawCollision.trim().length > 0) {
    return rawCollision;
  }
  if (rawCollision && typeof rawCollision === 'object') {
    const col = rawCollision as Record<string, unknown>;
    for (const ref of [col.gcolUrl, col.gcol, col.url, col.path, col.file]) {
      if (typeof ref === 'string' && ref.trim().length > 0) {
        return ref;
      }
    }
  }
  if (typeof manifest.gcol === 'string' && manifest.gcol.trim().length > 0) {
    return manifest.gcol;
  }
  return undefined;
}

export function unpackGameplaySceneBundle(
  input: ArrayBuffer | ArrayBufferView,
): UnpackedGameplaySceneBundle {
  const unpacked = unpackSceneBundle<GerrySceneV1>(input);
  const entries = new Map<string, Uint8Array>();
  let collisionFallback: Uint8Array | undefined;

  for (let i = 0; i < unpacked.entries.length; i++) {
    const entry = unpacked.entries[i]!;
    entries.set(entry.path, entry.data);
    if (
      !collisionFallback &&
      (entry.roleCode === GSCNB_ROLE.COLLISION || entry.path.toLowerCase().endsWith('.gcol'))
    ) {
      collisionFallback = entry.data;
    }
  }

  let gcolBytes: Uint8Array | undefined;
  const gcolRef = extractManifestCollisionRef(unpacked.manifest);
  if (gcolRef) {
    try {
      const resolved = resolveBundleLookupRef(gcolRef);
      gcolBytes = entries.get(resolved.path);
    } catch {
      // Ignore non-bundle refs and fall back to collision role entry
    }
  }
  if (!gcolBytes && collisionFallback) {
    gcolBytes = collisionFallback;
  }

  return {
    schema: unpacked.schema,
    manifest: unpacked.manifest,
    manifestPath: unpacked.manifestPath,
    containerDigestHex: unpacked.header.fnv1a64Hex,
    ...(gcolBytes ? { gcolBytes } : {}),
    entries,
  };
}

function stripQueryAndFragment(raw: string): string {
  const hashIdx = raw.indexOf('#');
  const beforeHash = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const qIdx = beforeHash.indexOf('?');
  return (qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash).trim();
}

function normalizeDirPrefix(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined;
  const clean = stripQueryAndFragment(baseUrl).replace(/\\/g, '/');
  if (!clean) return undefined;
  const lastSlash = clean.lastIndexOf('/');
  return lastSlash >= 0 ? clean.slice(0, lastSlash + 1) : '';
}

/**
 * Resolves relative asset paths, `sceneUrl`-anchored HTTP URLs, and `#NodeName` fragments
 * against an unpacked `.gscnb` entry map with zero extra HTTP fetches.
 */
export class SceneBundleAssetResolver {
  private readonly entries: Map<string, Uint8Array>;
  private readonly sceneDirPrefix: string | undefined;
  private readonly locationDirPrefix: string | undefined;
  private readonly locationOriginPrefix: string | undefined;
  private readonly textDecoder = new TextDecoder('utf-8', { fatal: true });

  constructor(entries: SceneBundleEntriesInput, sceneBaseUrl?: string) {
    this.entries = new Map<string, Uint8Array>();
    if (entries instanceof Map) {
      for (const [k, v] of entries) {
        this.entries.set(k, v);
      }
    } else {
      for (const [k, v] of Object.entries(entries)) {
        this.entries.set(k, v);
      }
    }
    this.sceneDirPrefix = normalizeDirPrefix(sceneBaseUrl);
    const locHref =
      typeof globalThis.location === 'object' &&
      typeof globalThis.location?.href === 'string' &&
      /^https?:/i.test(globalThis.location.href)
        ? globalThis.location.href
        : undefined;
    if (locHref) {
      this.locationDirPrefix = normalizeDirPrefix(locHref);
      try {
        this.locationOriginPrefix = `${new URL(locHref).origin}/`;
      } catch {
        this.locationOriginPrefix = undefined;
      }
    } else {
      this.locationDirPrefix = undefined;
      this.locationOriginPrefix = undefined;
    }
  }

  public get size(): number {
    return this.entries.size;
  }

  public resolvePath(refOrUrl: string, parentRefOrUrl?: string): string | null {
    if (!refOrUrl || isBuiltinAssetRef(refOrUrl)) return null;
    const clean = stripQueryAndFragment(refOrUrl).replace(/\\/g, '/');
    if (!clean) return null;
    if (/^(?:data:|blob:)/i.test(clean)) return null;

    if (/^https?:/i.test(clean)) {
      if (this.sceneDirPrefix && /^https?:/i.test(this.sceneDirPrefix)) {
        if (clean.startsWith(this.sceneDirPrefix)) {
          const rel = clean.slice(this.sceneDirPrefix.length);
          return this.lookupNormalized(rel);
        }
        return null;
      }
      if (this.locationDirPrefix && clean.startsWith(this.locationDirPrefix)) {
        const rel = clean.slice(this.locationDirPrefix.length);
        const hit = this.lookupNormalized(rel);
        if (hit !== null) return hit;
      }
      if (this.locationOriginPrefix && clean.startsWith(this.locationOriginPrefix)) {
        const rel = clean.slice(this.locationOriginPrefix.length);
        return this.lookupNormalized(rel);
      }
      return null;
    }

    if (this.sceneDirPrefix && !/^https?:/i.test(this.sceneDirPrefix) && this.sceneDirPrefix.length > 0) {
      if (clean.startsWith(this.sceneDirPrefix)) {
        const stripped = clean.slice(this.sceneDirPrefix.length);
        const directFromPrefix = this.lookupNormalized(stripped);
        if (directFromPrefix !== null) return directFromPrefix;
      }
    }

    if (parentRefOrUrl) {
      const parentRel = this.toBundleRelativePath(parentRefOrUrl);
      if (parentRel !== null) {
        try {
          const resolved = new URL(clean, `${VIRTUAL_BUNDLE_ORIGIN}${parentRel}`);
          if (resolved.origin === 'http://__gscnb__.invalid') {
            const candidate = resolved.pathname.replace(/^\/+/, '');
            const hit = this.lookupNormalized(candidate);
            if (hit !== null) return hit;
          }
        } catch {
          // Fall through to direct lookup
        }
      }
    }

    return this.lookupNormalized(clean);
  }

  public has(refOrUrl: string, parentRefOrUrl?: string): boolean {
    return this.resolvePath(refOrUrl, parentRefOrUrl) !== null;
  }

  public getBytes(refOrUrl: string, parentRefOrUrl?: string): Uint8Array | null {
    const key = this.resolvePath(refOrUrl, parentRefOrUrl);
    if (!key) return null;
    return this.entries.get(key) ?? null;
  }

  public getExactArrayBuffer(refOrUrl: string, parentRefOrUrl?: string): ArrayBuffer | null {
    const bytes = this.getBytes(refOrUrl, parentRefOrUrl);
    return bytes ? toExactArrayBuffer(bytes) : null;
  }

  public getText(refOrUrl: string, parentRefOrUrl?: string): string | null {
    const bytes = this.getBytes(refOrUrl, parentRefOrUrl);
    return bytes ? this.textDecoder.decode(bytes) : null;
  }

  public getJson<T = unknown>(refOrUrl: string, parentRefOrUrl?: string): T | null {
    const text = this.getText(refOrUrl, parentRefOrUrl);
    if (text === null) return null;
    return JSON.parse(text) as T;
  }

  private toBundleRelativePath(refOrUrl: string): string | null {
    const clean = stripQueryAndFragment(refOrUrl).replace(/\\/g, '/');
    if (!clean) return null;
    if (/^https?:/i.test(clean)) {
      if (this.sceneDirPrefix && /^https?:/i.test(this.sceneDirPrefix) && clean.startsWith(this.sceneDirPrefix)) {
        return clean.slice(this.sceneDirPrefix.length).replace(/^\/+/, '');
      }
      if (this.locationDirPrefix && clean.startsWith(this.locationDirPrefix)) {
        return clean.slice(this.locationDirPrefix.length).replace(/^\/+/, '');
      }
      if (this.locationOriginPrefix && clean.startsWith(this.locationOriginPrefix)) {
        return clean.slice(this.locationOriginPrefix.length).replace(/^\/+/, '');
      }
      return null;
    }
    if (this.sceneDirPrefix && clean.startsWith(this.sceneDirPrefix)) {
      return clean.slice(this.sceneDirPrefix.length).replace(/^\/+/, '');
    }
    return clean.replace(/^\.\//, '').replace(/^\/+/, '');
  }

  private lookupNormalized(rawRel: string): string | null {
    try {
      const { path } = resolveBundleLookupRef(rawRel);
      return this.entries.has(path) ? path : null;
    } catch {
      return null;
    }
  }
}
