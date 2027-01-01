import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import * as zlib from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GSCNB_HEADER_BYTES,
  GSCNB_MAGIC,
  GSCNB_ROLE,
  GSCNB_TOC_ENTRY_BYTES,
  GSCNB_VERSION,
  align16,
  assertNoPrototypePollution,
  buildSceneBundle,
  computeFnv1a32,
  computeFnv1a64,
  parseSceneBundle,
  unpackSceneBundle,
} from '../asset-cooker/bundle/scene-bundle.mjs';
import { collectSceneBundleInputs, cookSceneBundleFile } from '../asset-cooker/bundle/cook-bundle.mjs';
import {
  GCOL_HEADER_BYTES,
  GCOL_MAX_BLOB_BYTES,
  GCOL_NO_BOX_REF,
  GCOL_SECTION_ENTRY_BYTES,
  GCOL_SHAPE_BYTES,
  GcolShapeKind,
  fnv1a64GcolBlob,
} from '../asset-cooker/gcol/constants.mjs';
import { loadCollisionMaterials } from '../asset-cooker/gcol/materials.mjs';
import { buildGcolArtifacts, inspectGcolBuffer } from '../asset-cooker/gcol/write-gcol.mjs';
import { parseGlb } from '../asset-cooker/gltf/read-glb.mjs';
import { buildProceduralCapsuleWormGlb } from '../asset-cooker/gltf/synth-fixtures.mjs';
import { cookVat, inspectVatFile } from '../asset-cooker/vat/bake.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function packGlb(jsonObj: unknown, binChunk: Uint8Array | null = null): Uint8Array {
  const jsonRaw = Buffer.from(JSON.stringify(jsonObj), 'utf8');
  const jsonPad = (4 - (jsonRaw.byteLength % 4)) % 4;
  const jsonPadded = Buffer.concat([jsonRaw, Buffer.alloc(jsonPad, 0x20)]);
  const binPad = binChunk ? (4 - (binChunk.byteLength % 4)) % 4 : 0;
  const binPadded = binChunk ? Buffer.concat([binChunk, Buffer.alloc(binPad, 0)]) : null;

  const totalBytes = 12 + 8 + jsonPadded.byteLength + (binPadded ? 8 + binPadded.byteLength : 0);
  const out = new Uint8Array(totalBytes);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); // glTF
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalBytes, true);
  dv.setUint32(12, jsonPadded.byteLength, true);
  dv.setUint32(16, 0x4e4f534a, true); // JSON
  out.set(jsonPadded, 20);
  if (binPadded) {
    const off = 20 + jsonPadded.byteLength;
    dv.setUint32(off, binPadded.byteLength, true);
    dv.setUint32(off + 4, 0x004e4942, true); // BIN\0
    out.set(binPadded, off + 8);
  }
  return out;
}

function makeSyntheticKtx2(compressedPayload: Uint8Array, uncompLen: bigint, levelOffsetOverride?: bigint): Uint8Array {
  const headerLen = 104;
  const out = new Uint8Array(headerLen + compressedPayload.byteLength);
  const dv = new DataView(out.buffer);
  const magic = [0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a];
  for (let i = 0; i < magic.length; i++) out[i] = magic[i]!;
  dv.setUint32(12, 109, true); // R32G32B32A32_SFLOAT
  dv.setUint32(16, 4, true);
  dv.setUint32(20, 2048, true);
  dv.setUint32(24, 1, true);
  dv.setUint32(32, 1, true);
  dv.setUint32(36, 1, true);
  dv.setUint32(40, 1, true);
  dv.setUint32(44, 2, true); // KTX2_SUPERCOMPRESSION_ZSTD
  dv.setBigUint64(80, levelOffsetOverride ?? BigInt(headerLen), true);
  dv.setBigUint64(88, BigInt(compressedPayload.byteLength), true);
  dv.setBigUint64(96, uncompLen, true);
  out.set(compressedPayload, headerLen);
  return out;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Wave 2 security hardening: untrusted asset cooker parsers & containers', () => {
  it('confines inspectVatFile() with --root / isPathWithinRoot, blocks symlinks, prototype pollution, and Zstd/u64 bombs', async () => {
    const sandbox = makeTempDir('gerry-sec-vat-sandbox-');
    const outside = makeTempDir('gerry-sec-vat-outside-');
    const srcGlb = resolve(REPO_ROOT, 'tools/tests/fixtures/capsule-worm.glb');

    const vatDir = join(sandbox, 'vat');
    mkdirSync(vatDir, { recursive: true });
    const outPrefix = join(vatDir, 'worm');
    await cookVat(srcGlb, outPrefix, {
      clips: 'idle:loop,walk:loop,attack:once',
      fps: '30',
      supercompression: 'zstd',
      precision: 'f16',
    });
    const vatJsonPath = `${outPrefix}.vat.json`;

    // Valid bounded inspection succeeds
    const okRes = await inspectVatFile(vatJsonPath, { root: sandbox });
    expect(okRes.schema).toBe('gerry.vat/1');

    // 1. --root outside escape on vatJsonPath itself
    await expect(inspectVatFile(vatJsonPath, { root: outside })).rejects.toThrow(/--root boundary/i);

    // 2. Relative traversal in mesh.file / textures.position.file / textures.normal.file / lod1
    const baseVat = JSON.parse(readFileSync(vatJsonPath, 'utf8'));
    writeFileSync(join(outside, 'secret.glb'), readFileSync(join(vatDir, baseVat.mesh.file)));
    writeFileSync(join(outside, 'secret.ktx2'), readFileSync(join(vatDir, baseVat.textures.position.file)));

    const meshEscPath = join(vatDir, 'escape-mesh.vat.json');
    const meshEsc = structuredClone(baseVat);
    meshEsc.mesh.file = '../../' + meshEscPath.split(/[/\\]/).slice(-3)[0]!; // overwritten cleanly below
    meshEsc.mesh.file = '../outside-placeholder';
    // Absolute traversal outside sandbox
    meshEsc.mesh.file = join(outside, 'secret.glb');
    writeFileSync(meshEscPath, JSON.stringify(meshEsc), 'utf8');
    await expect(inspectVatFile(meshEscPath, { root: sandbox })).rejects.toThrow(/outside root/i);

    // Relative .. escape outside vatDir (default root) even without explicit --root
    const relEscPath = join(vatDir, 'escape-rel.vat.json');
    const relEsc = structuredClone(baseVat);
    relEsc.textures.position.file = '../../escape.ktx2';
    writeFileSync(relEscPath, JSON.stringify(relEsc), 'utf8');
    await expect(inspectVatFile(relEscPath)).rejects.toThrow(/outside root/i);

    // 3. Symlink/junction escape from inside vatDir -> outside
    const linkSubdir = join(vatDir, 'linked');
    symlinkSync(outside, linkSubdir, process.platform === 'win32' ? 'junction' : 'dir');
    const symVatPath = join(vatDir, 'escape-symlink.vat.json');
    const symVat = structuredClone(baseVat);
    symVat.mesh.file = 'linked/secret.glb';
    writeFileSync(symVatPath, JSON.stringify(symVat), 'utf8');
    await expect(inspectVatFile(symVatPath, { root: sandbox })).rejects.toThrow(/escapes root boundary/i);

    // 4. Prototype pollution inside .vat.json
    const protoVatPath = join(vatDir, 'proto.vat.json');
    writeFileSync(
      protoVatPath,
      `{"__proto__":{"polluted":true},${JSON.stringify(baseVat).slice(1)}`,
      'utf8',
    );
    await expect(inspectVatFile(protoVatPath, { root: sandbox })).rejects.toThrow(/__proto__/i);

    // 5. KTX2 u64 levelOffset < 104 / > MAX_SAFE_INTEGER
    const posKtx2Path = join(vatDir, baseVat.textures.position.file);
    const validKtx2Bytes = readFileSync(posKtx2Path);
    const badOffVatPath = join(vatDir, 'bad-ktx2-off.vat.json');
    const badOffKtx2 = join(vatDir, 'bad-off.ktx2');
    const forgedOff = makeSyntheticKtx2(zlib.zstdCompressSync(Buffer.from([1, 2, 3, 4])), 4n, 16n);
    writeFileSync(badOffKtx2, forgedOff);
    const badOffVat = structuredClone(baseVat);
    badOffVat.textures.position.file = 'bad-off.ktx2';
    writeFileSync(badOffVatPath, JSON.stringify(badOffVat), 'utf8');
    await expect(inspectVatFile(badOffVatPath, { root: sandbox })).rejects.toThrow(/overflows file bounds/i);

    const hugeU64Ktx2 = join(vatDir, 'huge-u64.ktx2');
    writeFileSync(hugeU64Ktx2, makeSyntheticKtx2(Buffer.from([1, 2, 3, 4]), 2n ** 60n));
    const hugeVat = structuredClone(baseVat);
    hugeVat.textures.position.file = 'huge-u64.ktx2';
    const hugeVatPath = join(vatDir, 'huge-u64.vat.json');
    writeFileSync(hugeVatPath, JSON.stringify(hugeVat), 'utf8');
    await expect(inspectVatFile(hugeVatPath, { root: sandbox })).rejects.toThrow(/exceeds .* B limit/i);

    // 6. KTX2 Zstd decompression bomb (compressed 65 MiB stream with tiny declared header length!)
    const bombRaw = Buffer.alloc(65 * 1024 * 1024, 0);
    const bombZstd = zlib.zstdCompressSync(bombRaw);
    const bombKtx2Path = join(vatDir, 'zstd-bomb.ktx2');
    writeFileSync(bombKtx2Path, makeSyntheticKtx2(bombZstd, 1024n));
    const bombVat = structuredClone(baseVat);
    bombVat.textures.position.file = 'zstd-bomb.ktx2';
    const bombVatPath = join(vatDir, 'zstd-bomb.vat.json');
    writeFileSync(bombVatPath, JSON.stringify(bombVat), 'utf8');
    await expect(inspectVatFile(bombVatPath, { root: sandbox })).rejects.toThrow();

    // 7. Trailing garbage after end of Zstd frame (rejectGarbageAfterEnd: true)
    const cleanZstd = zlib.zstdCompressSync(Buffer.from('hello-vat-ktx2'));
    const trailingKtx2 = join(vatDir, 'zstd-garbage.ktx2');
    writeFileSync(
      trailingKtx2,
      makeSyntheticKtx2(Buffer.concat([cleanZstd, Buffer.from([0xde, 0xad, 0xbe, 0xef])]), 14n),
    );
    const garVat = structuredClone(baseVat);
    garVat.textures.position.file = 'zstd-garbage.ktx2';
    const garVatPath = join(vatDir, 'zstd-garbage.vat.json');
    writeFileSync(garVatPath, JSON.stringify(garVat), 'utf8');
    await expect(inspectVatFile(garVatPath, { root: sandbox })).rejects.toThrow();

    // Restore valid check sanity
    writeFileSync(posKtx2Path, validKtx2Bytes);
  }, 30_000);

  it('caps cumulative zero-bufferView accessors, cumulative EXT_meshopt_compression, and blocks GLB prototype pollution', async () => {
    // 1. Prototype pollution in GLB JSON chunk
    const protoJsonText =
      '{"__proto__":{"polluted":true},"asset":{"version":"2.0"},"buffers":[],"bufferViews":[],"accessors":[],"meshes":[]}';
    const jsonRaw = Buffer.from(protoJsonText, 'utf8');
    const pad = (4 - (jsonRaw.byteLength % 4)) % 4;
    const jsonChunk = Buffer.concat([jsonRaw, Buffer.alloc(pad, 0x20)]);
    const protoGlb = new Uint8Array(12 + 8 + jsonChunk.byteLength);
    const dv = new DataView(protoGlb.buffer);
    dv.setUint32(0, 0x46546c67, true);
    dv.setUint32(4, 2, true);
    dv.setUint32(8, protoGlb.byteLength, true);
    dv.setUint32(12, jsonChunk.byteLength, true);
    dv.setUint32(16, 0x4e4f534a, true);
    protoGlb.set(jsonChunk, 20);
    await expect(parseGlb(protoGlb)).rejects.toThrow(/__proto__/i);

    // 2. Zero-bufferView accessor OOM bomb (two accessors summing > 64 MiB default cap without BIN data)
    const zeroBvBombGlb = packGlb({
      asset: { version: '2.0' },
      buffers: [],
      bufferViews: [],
      accessors: [
        { componentType: 5126, count: 6_000_000, type: 'VEC4' }, // 96 MB > 64 MiB
      ],
    });
    await expect(parseGlb(zeroBvBombGlb)).rejects.toThrow(/Zero-bufferView accessor/i);

    // Cumulative multi-accessor zero-bufferView bomb (each 38.4 MiB <= 64 MiB, sum 76.8 MiB > 64 MiB)
    const multiZeroBvBombGlb = packGlb({
      asset: { version: '2.0' },
      buffers: [],
      bufferViews: [],
      accessors: [
        { componentType: 5126, count: 1_200_000, type: 'VEC4' },
        { componentType: 5126, count: 1_200_000, type: 'VEC4' },
      ],
    });
    await expect(parseGlb(multiZeroBvBombGlb)).rejects.toThrow(/Cumulative zero-bufferView/i);

    // 3. Cumulative EXT_meshopt_compression bomb (> maxBufferBytes across views while each individual view <= maxBufferBytes)
    const requireFromRenderer = createRequire(
      resolve(REPO_ROOT, 'packages/renderer-webgpu/package.json'),
    );
    const { MeshoptEncoder } = requireFromRenderer('meshoptimizer');
    await MeshoptEncoder.ready;
    const rawVerts = new Uint8Array(64 * 12); // 768 bytes, 64 vertices * 12-byte stride
    const encoded = MeshoptEncoder.encodeVertexBuffer(rawVerts, 64, 12);
    const doubleEnc = Buffer.concat([encoded, encoded]);
    const meshoptBombGlb = packGlb(
      {
        asset: { version: '2.0' },
        extensionsUsed: ['EXT_meshopt_compression'],
        extensionsRequired: ['EXT_meshopt_compression'],
        buffers: [{ byteLength: doubleEnc.byteLength }],
        bufferViews: [
          {
            buffer: 0,
            byteOffset: 0,
            byteLength: encoded.byteLength,
            extensions: {
              EXT_meshopt_compression: {
                buffer: 0,
                byteOffset: 0,
                byteLength: encoded.byteLength,
                byteStride: 12,
                count: 64,
                mode: 'ATTRIBUTES',
              },
            },
          },
          {
            buffer: 0,
            byteOffset: encoded.byteLength,
            byteLength: encoded.byteLength,
            extensions: {
              EXT_meshopt_compression: {
                buffer: 0,
                byteOffset: encoded.byteLength,
                byteLength: encoded.byteLength,
                byteStride: 12,
                count: 64,
                mode: 'ATTRIBUTES',
              },
            },
          },
        ],
      },
      doubleEnc,
    );
    // Individual view (768 B) <= 1024 B, cumulative (1536 B) > 1024 B
    await expect(parseGlb(meshoptBombGlb, { maxBufferBytes: 1024 })).rejects.toThrow(
      /Cumulative EXT_meshopt_compression/i,
    );
  });

  it('rejects oversized, malformed, out-of-bounds, and bad-ref GCOL buffers matching Rust StaticScene::from_gcol', () => {
    const matTable = loadCollisionMaterials();
    const { blob: validBlob } = buildGcolArtifacts(
      [
        {
          kind: GcolShapeKind.Box,
          name: 'Floor',
          materialName: 'concrete',
          flags: 1,
          aabbMin: [-5, -1, -5],
          aabbMax: [5, 0, 5],
          box: { center: [0, -0.5, 0], halfExtents: [5, 0.5, 5], quatXyzw: [0, 0, 0, 1] },
        },
      ],
      matTable,
      { dim: 3 },
    );

    expect(inspectGcolBuffer(validBlob).shapeCount).toBe(1);

    const reseal = (buf: Uint8Array) => {
      const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
      dv.setUint32(16, buf.byteLength, true);
      dv.setBigUint64(48, fnv1a64GcolBlob(buf), true);
      return buf;
    };

    // 1. Exceeds GCOL_MAX_BLOB_BYTES
    const oversized = new Uint8Array(GCOL_MAX_BLOB_BYTES + 16);
    oversized.set(validBlob.subarray(0, GCOL_HEADER_BYTES), 0);
    expect(() => inspectGcolBuffer(oversized)).toThrow(/GCOL_MAX_BLOB_BYTES/i);

    // 2. Wrong versionMajor
    const badVer = reseal(new Uint8Array(validBlob));
    new DataView(badVer.buffer).setUint16(4, 2, true);
    reseal(badVer);
    expect(() => inspectGcolBuffer(badVer)).toThrow(/versionMajor/i);

    // 3. headerBytes < 64
    const badHdr = new Uint8Array(validBlob);
    new DataView(badHdr.buffer).setUint16(14, 32, true);
    reseal(badHdr);
    expect(() => inspectGcolBuffer(badHdr)).toThrow(/headerBytes/i);

    // 4. section directory overflows blob (headerBytes + sectionCount * 16 > byteLength)
    const secOverflow = new Uint8Array(validBlob);
    new DataView(secOverflow.buffer).setUint16(12, 16, true);
    reseal(secOverflow);
    expect(() => inspectGcolBuffer(secOverflow)).toThrow(/overflows blob/i);

    // 5. shapSec.count != shapeCount
    const shapMismatch = new Uint8Array(validBlob);
    new DataView(shapMismatch.buffer).setUint32(20, 2, true); // shapeCount=2 while SHAP section count=1
    reseal(shapMismatch);
    expect(() => inspectGcolBuffer(shapMismatch)).toThrow(/SHAP section/i);

    // 6. Invalid boxRef on Box shape
    const validParsed = inspectGcolBuffer(validBlob);
    const shapOff = validParsed.sections[1]!.offset;
    const badBoxRef = new Uint8Array(validBlob);
    new DataView(badBoxRef.buffer).setUint32(shapOff + 56, GCOL_NO_BOX_REF, true);
    reseal(badBoxRef);
    expect(() => inspectGcolBuffer(badBoxRef)).toThrow(/boxRef/i);

    // 7. Invalid materialId >= matlCount
    const badMatId = new Uint8Array(validBlob);
    badMatId[shapOff + 5] = 99;
    reseal(badMatId);
    expect(() => inspectGcolBuffer(badMatId)).toThrow(/materialId/i);

    // 8. Truncated section table entry when size points past blob
    const secOob = new Uint8Array(validBlob);
    const firstSecOff = GCOL_HEADER_BYTES + 2 * GCOL_SECTION_ENTRY_BYTES;
    new DataView(secOob.buffer).setUint32(firstSecOff + 8, 99999, true);
    reseal(secOob);
    expect(() => inspectGcolBuffer(secOob)).toThrow(/section\[2\] bounds/i);

    // Sanity check constants used in attack vector generation
    expect(GCOL_SHAPE_BYTES).toBe(64);
  });

  it('prevents 32-bit align16 wrap, enforces maxTotalBytes/maxEntryCount, and blocks GSCNB prototype pollution', () => {
    // 1. align16 must NOT wrap negative near 2 GiB (0x7fff_fff8 -> +0x8000_0000)
    expect(align16(0x7fff_fff8)).toBe(0x8000_0000);
    expect(align16(0x7fff_fff8)).toBeGreaterThan(0);
    expect(() => align16(-1)).toThrow(RangeError);

    // 2. Build/parse caps on entry count & byte size
    const smallBundle = buildSceneBundle({
      manifest: { schema: 'gerry.scene/1', dim: 3 },
      entries: [
        { path: 'assets/a.bin', data: new Uint8Array(32), role: GSCNB_ROLE.ASSET },
        { path: 'assets/b.bin', data: new Uint8Array(32), role: GSCNB_ROLE.ASSET },
      ],
    });
    expect(() => parseSceneBundle(smallBundle, { maxEntryCount: 2 })).toThrow(/maxEntryCount/i);
    expect(() => parseSceneBundle(smallBundle, { maxTotalBytes: 64 })).toThrow(/maxTotalBytes/i);
    expect(() =>
      buildSceneBundle({
        manifest: { schema: 'gerry.scene/1' },
        entries: [{ path: 'assets/a.bin', data: new Uint8Array(32) }],
        maxEntryCount: 1,
      }),
    ).toThrow(/maxEntryCount/i);

    // 3. Forged GSCNB TOC entry attempting 2 GiB align16 wrap (dataBytes = 0x7fff_fff8)
    const forged = new Uint8Array(GSCNB_HEADER_BYTES + 16 + GSCNB_TOC_ENTRY_BYTES * 2);
    const fdv = new DataView(forged.buffer);
    fdv.setUint32(0, GSCNB_MAGIC, true);
    fdv.setUint32(4, GSCNB_VERSION, true);
    fdv.setUint32(8, 0, true);
    fdv.setUint32(12, 2, true);
    fdv.setUint32(16, 80, true);
    fdv.setUint32(20, forged.byteLength, true);
    expect(() => parseSceneBundle(forged, { verifyChecksums: false })).toThrow(/Invalid \.gscnb/i);

    const wrapAttempt = buildSceneBundle({
      manifest: { schema: 'gerry.scene/1' },
      entries: [
        { path: 'a.bin', data: new Uint8Array(16), role: GSCNB_ROLE.ASSET },
      ],
    });
    const wdv = new DataView(wrapAttempt.buffer, wrapAttempt.byteOffset, wrapAttempt.byteLength);
    // Corrupt entry 0 dataBytes -> 0x7fff_fff8 (where old bitwise align16 wrapped to -2 GiB)
    wdv.setUint32(GSCNB_HEADER_BYTES + 12, 0x7fff_fff8, true);
    expect(() =>
      parseSceneBundle(wrapAttempt, { verifyChecksums: false, maxTotalBytes: 0xffff_ffff }),
    ).toThrow(/Invalid \.gscnb payload bounds/i);

    // 4. Prototype pollution inside packed .gscnb manifest & extra JSON entry
    const rawManifestJson = '{"__proto__":{"polluted":true},"schema":"gerry.scene/1"}';
    const rawDataJson = '{"constructor":{"prototype":{"x":1}}}';
    const pollutedBundle = buildSceneBundle({
      manifest: rawManifestJson,
      entries: [{ path: 'assets/meta.json', data: rawDataJson, role: GSCNB_ROLE.ASSET }],
    });
    expect(() => unpackSceneBundle(pollutedBundle)).toThrow(/__proto__/i);

    const safeManifestPollutedEntry = buildSceneBundle({
      manifest: { schema: 'gerry.scene/1' },
      entries: [{ path: 'assets/meta.json', data: rawDataJson, role: GSCNB_ROLE.ASSET }],
    });
    const unpacked = unpackSceneBundle(safeManifestPollutedEntry);
    expect(() => unpacked.getJson('assets/meta.json')).toThrow(/constructor/i);

    // Also verify buildSceneBundle rejects prototype pollution in manifest object
    const pollutedObj = JSON.parse('{"__proto__":{"admin":true},"schema":"gerry.scene/1"}');
    expect(() => buildSceneBundle({ manifest: pollutedObj })).toThrow(/__proto__/i);

    // 5. cook-bundle collector prototype pollution & maxTotalBytes/maxEntryCount enforcement
    const tmp = makeTempDir('gerry-sec-cook-bundle-');
    mkdirSync(join(tmp, 'assets'), { recursive: true });
    writeFileSync(join(tmp, 'assets/blob.bin'), new Uint8Array(64));
    const pollutedScenePath = join(tmp, 'bad.gscene.json');
    writeFileSync(
      pollutedScenePath,
      '{"__proto__":{"polluted":true},"schema":"gerry.scene/1","assets":{"blob":"./assets/blob.bin"}}',
      'utf8',
    );
    expect(() => collectSceneBundleInputs(pollutedScenePath, { rootDir: tmp })).toThrow(/__proto__/i);

    const cleanScenePath = join(tmp, 'ok.gscene.json');
    writeFileSync(
      cleanScenePath,
      JSON.stringify({ schema: 'gerry.scene/1', assets: { blob: './assets/blob.bin' } }),
      'utf8',
    );
    expect(() =>
      cookSceneBundleFile(cleanScenePath, join(tmp, 'out.gscnb'), {
        rootDir: tmp,
        maxTotalBytes: 48,
      }),
    ).toThrow(/maxTotalBytes/i);

    // Sanity check FNV helpers imported
    expect(computeFnv1a32(new Uint8Array([1]))).toBeTypeOf('number');
    expect(computeFnv1a64(new Uint8Array([1]))).toBeTypeOf('bigint');
    expect(assertNoPrototypePollution({ ok: 1 })).toBeUndefined();
  });
});
