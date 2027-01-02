import {
  DEFAULT_GSCNB_MAX_ENTRY_COUNT,
  DEFAULT_GSCNB_MAX_TOTAL_BYTES,
  GSCNB_MAGIC,
  GSCNB_ROLE,
  align16,
  assertNoPrototypePollution,
  computeFnv1a64,
  isBuiltinAssetRef,
  resolveBundleLookupRef,
  unpackSceneBundle,
} from '../../../tools/asset-cooker/bundle/scene-bundle.mjs';
import type { GerrySceneV1 } from './types';

export {
  DEFAULT_GSCNB_MAX_ENTRY_COUNT,
  DEFAULT_GSCNB_MAX_TOTAL_BYTES,
  align16,
  assertNoPrototypePollution,
};

export interface UnpackGameplaySceneBundleOptions {
  readonly verifyChecksums?: boolean;
  readonly maxTotalBytes?: number;
  readonly maxEntryCount?: number;
}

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
  options?: UnpackGameplaySceneBundleOptions,
): UnpackedGameplaySceneBundle {
  const unpacked = unpackSceneBundle<GerrySceneV1>(input, options);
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

function normalizeHttpDirPrefix(url: string): string | undefined {
  try {
    return new URL('.', url).href;
  } catch {
    return normalizeDirPrefix(url);
  }
}

function normalizeHttpOriginPrefix(url: string): string | undefined {
  try {
    return `${new URL(url).origin}/`;
  } catch {
    return undefined;
  }
}

/**
 * Resolves relative asset paths, `sceneUrl`-anchored HTTP URLs, and `#NodeName` fragments
 * against an unpacked `.gscnb` entry map with zero extra HTTP fetches.
 */
export class SceneBundleAssetResolver {
  private readonly entries: Map<string, Uint8Array>;
  private readonly sceneCleanUrl: string | undefined;
  private readonly sceneDirPrefix: string | undefined;
  private readonly sceneOriginPrefix: string | undefined;
  private readonly locationDirPrefix: string | undefined;
  private readonly locationOriginPrefix: string | undefined;
  private readonly httpPrefixes: readonly string[];
  private readonly sceneRelDirPrefixes: readonly string[];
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

    const cleanScene = sceneBaseUrl
      ? stripQueryAndFragment(sceneBaseUrl).replace(/\\/g, '/')
      : '';
    this.sceneCleanUrl = cleanScene || undefined;
    this.sceneDirPrefix = this.sceneCleanUrl
      ? /^https?:/i.test(this.sceneCleanUrl)
        ? normalizeHttpDirPrefix(this.sceneCleanUrl)
        : normalizeDirPrefix(this.sceneCleanUrl)
      : undefined;
    this.sceneOriginPrefix =
      this.sceneCleanUrl && /^https?:/i.test(this.sceneCleanUrl)
        ? normalizeHttpOriginPrefix(this.sceneCleanUrl)
        : undefined;

    const locHref =
      typeof globalThis.location === 'object' &&
      typeof globalThis.location?.href === 'string' &&
      /^https?:/i.test(globalThis.location.href)
        ? stripQueryAndFragment(globalThis.location.href).replace(/\\/g, '/')
        : undefined;
    if (locHref) {
      this.locationDirPrefix = normalizeHttpDirPrefix(locHref);
      this.locationOriginPrefix = normalizeHttpOriginPrefix(locHref);
    } else {
      this.locationDirPrefix = undefined;
      this.locationOriginPrefix = undefined;
    }

    const prefixes: string[] = [];
    const seenPrefixes = new Set<string>();
    const addPrefix = (p: string | undefined): void => {
      if (p && !seenPrefixes.has(p)) {
        seenPrefixes.add(p);
        prefixes.push(p);
      }
    };
    if (this.sceneDirPrefix && /^https?:/i.test(this.sceneDirPrefix)) {
      addPrefix(this.sceneDirPrefix);
    }
    addPrefix(this.locationDirPrefix);
    addPrefix(this.locationOriginPrefix);
    addPrefix(this.sceneOriginPrefix);
    this.httpPrefixes = prefixes;

    const relPrefixes: string[] = [];
    const seenRelPrefixes = new Set<string>();
    const addRelPrefix = (p: string): void => {
      const normalized = p.replace(/^\.\//, '').replace(/^\/+/, '');
      if (normalized && !seenRelPrefixes.has(normalized)) {
        seenRelPrefixes.add(normalized);
        relPrefixes.push(normalized);
      }
    };
    if (this.sceneDirPrefix && !/^https?:/i.test(this.sceneDirPrefix)) {
      addRelPrefix(this.sceneDirPrefix);
    } else if (this.sceneDirPrefix && /^https?:/i.test(this.sceneDirPrefix)) {
      for (const basePrefix of [
        this.locationDirPrefix,
        this.locationOriginPrefix,
        this.sceneOriginPrefix,
      ]) {
        if (basePrefix && this.sceneDirPrefix.startsWith(basePrefix)) {
          addRelPrefix(this.sceneDirPrefix.slice(basePrefix.length));
        }
      }
    }
    this.sceneRelDirPrefixes = relPrefixes;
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
      return this.resolveHttpUrl(clean);
    }

    if (parentRefOrUrl && !clean.startsWith('/')) {
      for (const parentRel of this.toBundleRelativeCandidates(parentRefOrUrl)) {
        try {
          const resolved = new URL(clean, `${VIRTUAL_BUNDLE_ORIGIN}${parentRel}`);
          if (resolved.origin === 'http://__gscnb__.invalid') {
            const candidate = resolved.pathname.replace(/^\/+/, '');
            const hit = this.lookupNormalized(candidate);
            if (hit !== null) return hit;
          }
        } catch {
          // Fall through to next candidate
        }
      }
    }

    const directHit = this.lookupNormalized(clean);
    if (directHit !== null) return directHit;

    const baseHit = this.resolveAgainstBase(clean);
    if (baseHit !== null) return baseHit;

    if (!clean.startsWith('/')) {
      for (const relPrefix of this.sceneRelDirPrefixes) {
        if (clean.startsWith(relPrefix)) {
          const hit = this.lookupNormalized(clean.slice(relPrefix.length));
          if (hit !== null) return hit;
        }
      }
    }

    return null;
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
    const parsed = JSON.parse(text) as T;
    assertNoPrototypePollution(parsed, `scene bundle JSON (${refOrUrl})`);
    return parsed;
  }

  private httpUrlToRelativeCandidates(cleanUrl: string, allowEmptyDir = false): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const prefix of this.httpPrefixes) {
      if (!cleanUrl.startsWith(prefix)) continue;
      const rel = cleanUrl.slice(prefix.length).replace(/^\/+/, '');
      if ((rel.length > 0 || (allowEmptyDir && cleanUrl.endsWith('/'))) && !seen.has(rel)) {
        seen.add(rel);
        out.push(rel);
      }
    }
    return out;
  }

  private resolveHttpUrl(cleanUrl: string): string | null {
    for (const rel of this.httpUrlToRelativeCandidates(cleanUrl)) {
      const hit = this.lookupNormalized(rel);
      if (hit !== null) return hit;
    }
    return null;
  }

  private resolveAgainstSceneToBundleCandidates(
    cleanRef: string,
    allowEmptyDir = false,
  ): string[] {
    if (!this.sceneCleanUrl) return [];
    if (/^https?:/i.test(this.sceneCleanUrl)) {
      try {
        const resolvedHref = new URL(cleanRef, this.sceneCleanUrl).href;
        return this.httpUrlToRelativeCandidates(resolvedHref, allowEmptyDir);
      } catch {
        return [];
      }
    }
    if (cleanRef.startsWith('/')) return [];
    try {
      const basePath = this.sceneCleanUrl.replace(/^\.\//, '').replace(/^\/+/, '');
      const resolved = new URL(cleanRef, `${VIRTUAL_BUNDLE_ORIGIN}${basePath}`);
      if (resolved.origin === 'http://__gscnb__.invalid') {
        const rel = resolved.pathname.replace(/^\/+/, '');
        return rel.length > 0 || (allowEmptyDir && cleanRef.endsWith('/')) ? [rel] : [];
      }
    } catch {
      // Fall through
    }
    return [];
  }

  private resolveAgainstBase(cleanRef: string): string | null {
    for (const rel of this.resolveAgainstSceneToBundleCandidates(cleanRef)) {
      const hit = this.lookupNormalized(rel);
      if (hit !== null) return hit;
    }
    const locBase = this.locationDirPrefix ?? this.locationOriginPrefix;
    if (locBase && (cleanRef.startsWith('/') || !this.sceneCleanUrl)) {
      try {
        const resolvedHref = new URL(cleanRef, locBase).href;
        const hit = this.resolveHttpUrl(resolvedHref);
        if (hit !== null) return hit;
      } catch {
        // Fall through
      }
    }
    return null;
  }

  private toBundleRelativeCandidates(refOrUrl: string): string[] {
    const clean = stripQueryAndFragment(refOrUrl).replace(/\\/g, '/');
    if (!clean || /^(?:data:|blob:)/i.test(clean) || isBuiltinAssetRef(clean)) {
      return [];
    }

    const rawCandidates: string[] = [];
    const seen = new Set<string>();
    const addCandidate = (candidate: string): void => {
      if (!seen.has(candidate)) {
        seen.add(candidate);
        rawCandidates.push(candidate);
      }
    };

    if (/^https?:/i.test(clean)) {
      for (const rel of this.httpUrlToRelativeCandidates(clean, true)) {
        addCandidate(rel);
      }
    } else {
      addCandidate(clean.replace(/^\.\//, '').replace(/^\/+/, ''));
      if (!clean.startsWith('/')) {
        for (const rel of this.resolveAgainstSceneToBundleCandidates(clean, true)) {
          addCandidate(rel);
        }
        for (const relPrefix of this.sceneRelDirPrefixes) {
          if (clean.startsWith(relPrefix)) {
            addCandidate(clean.slice(relPrefix.length).replace(/^\/+/, ''));
          }
        }
      }
    }

    const existingEntries: string[] = [];
    const fallbackCandidates: string[] = [];
    for (const candidate of rawCandidates) {
      if (candidate && this.entries.has(candidate)) {
        existingEntries.push(candidate);
      } else {
        fallbackCandidates.push(candidate);
      }
    }
    return [...existingEntries, ...fallbackCandidates];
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
