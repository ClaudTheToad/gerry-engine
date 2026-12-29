import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cookMeshCli, parseCliArgs } from '../asset-cooker/cli.mjs';
import { cookMeshGlbBuffer, parseLodRatiosOption } from '../asset-cooker/gltf/cook-mesh.mjs';
import { cookVat } from '../asset-cooker/vat/bake.mjs';
import {
  AssetStreamer,
  computeVatClipTableHash,
  extractCookedLodGeometries,
  parseVatMetadata,
} from '../../packages/renderer-webgpu/src/index.js';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const CLI_PATH = resolve(REPO_ROOT, 'tools/asset-cooker/cli.mjs');
const WORM_FIXTURE_PATH = resolve(REPO_ROOT, 'tools/tests/fixtures/capsule-worm.glb');

function buildUvSphereData(
  radius: number,
  segU: number,
  segV: number,
): { positions: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint16Array } {
  const vertsX = segU + 1;
  const vertsY = segV + 1;
  const vCount = vertsX * vertsY;
  const positions = new Float32Array(vCount * 3);
  const normals = new Float32Array(vCount * 3);
  const uvs = new Float32Array(vCount * 2);

  let p = 0;
  let u = 0;
  for (let iy = 0; iy <= segV; iy++) {
    const v = iy / segV;
    const phi = v * Math.PI;
    for (let ix = 0; ix <= segU; ix++) {
      const s = ix / segU;
      const theta = s * Math.PI * 2;
      const nx = -Math.cos(theta) * Math.sin(phi);
      const ny = Math.cos(phi);
      const nz = Math.sin(theta) * Math.sin(phi);
      normals[p] = nx;
      normals[p + 1] = ny;
      normals[p + 2] = nz;
      positions[p] = nx * radius;
      positions[p + 1] = ny * radius;
      positions[p + 2] = nz * radius;
      uvs[u] = s;
      uvs[u + 1] = v;
      p += 3;
      u += 2;
    }
  }

  const idxList: number[] = [];
  for (let iy = 0; iy < segV; iy++) {
    for (let ix = 0; ix < segU; ix++) {
      const a = iy * vertsX + ix;
      const b = a + 1;
      const c = (iy + 1) * vertsX + ix;
      const d = c + 1;
      if (iy !== 0) idxList.push(a, c, b);
      if (iy !== segV - 1) idxList.push(b, c, d);
    }
  }
  return {
    positions,
    normals,
    uvs,
    indices: new Uint16Array(idxList),
  };
}

function makeMultiMaterialSphereGlb(): Uint8Array {
  const meshA = buildUvSphereData(1.4, 20, 12);
  const meshB = buildUvSphereData(0.9, 16, 10);

  const items = [
    { name: 'HullMesh', geom: meshA, color: [0.6, 0.7, 0.8, 1], rough: 0.4, metal: 0.8, pos: [0, 0, 0] },
    { name: 'CoreMesh', geom: meshB, color: [0.9, 0.3, 0.1, 1], rough: 0.7, metal: 0.1, pos: [4, 0, 0] },
  ];

  const bufferViews: Array<Record<string, unknown>> = [];
  const accessors: Array<Record<string, unknown>> = [];
  const materials: Array<Record<string, unknown>> = [];
  const meshes: Array<Record<string, unknown>> = [];
  const nodes: Array<Record<string, unknown>> = [];
  const chunks: Uint8Array[] = [];
  let cursor = 0;

  const pushChunk = (b: Uint8Array): number => {
    const off = cursor;
    chunks.push(b);
    cursor = (cursor + b.byteLength + 3) & ~3;
    return off;
  };

  for (let i = 0; i < items.length; i++) {
    const it = items[i]!;
    const { positions: pos, normals: nrm, uvs: uv, indices: idx } = it.geom;
    const vCount = pos.length / 3;

    let minX = Infinity, minY = Infinity, minZ = Infinity;
    let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
    for (let v = 0; v < vCount; v++) {
      const x = pos[v * 3]!, y = pos[v * 3 + 1]!, z = pos[v * 3 + 2]!;
      if (x < minX) minX = x; if (y < minY) minY = y; if (z < minZ) minZ = z;
      if (x > maxX) maxX = x; if (y > maxY) maxY = y; if (z > maxZ) maxZ = z;
    }

    const pOff = pushChunk(new Uint8Array(pos.buffer));
    const nOff = pushChunk(new Uint8Array(nrm.buffer));
    const uOff = pushChunk(new Uint8Array(uv.buffer));
    const iOff = pushChunk(new Uint8Array(idx.buffer));

    const pBv = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: pOff, byteLength: pos.byteLength, target: 34962 });
    const nBv = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: nOff, byteLength: nrm.byteLength, target: 34962 });
    const uBv = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: uOff, byteLength: uv.byteLength, target: 34962 });
    const iBv = bufferViews.length;
    bufferViews.push({ buffer: 0, byteOffset: iOff, byteLength: idx.byteLength, target: 34963 });

    const pAcc = accessors.length;
    accessors.push({
      bufferView: pBv,
      byteOffset: 0,
      componentType: 5126,
      count: vCount,
      type: 'VEC3',
      min: [minX, minY, minZ],
      max: [maxX, maxY, maxZ],
    });
    const nAcc = accessors.length;
    accessors.push({ bufferView: nBv, byteOffset: 0, componentType: 5126, count: vCount, type: 'VEC3' });
    const uAcc = accessors.length;
    accessors.push({ bufferView: uBv, byteOffset: 0, componentType: 5126, count: vCount, type: 'VEC2' });
    const iAcc = accessors.length;
    accessors.push({ bufferView: iBv, byteOffset: 0, componentType: 5123, count: idx.length, type: 'SCALAR' });

    materials.push({
      name: `Mat_${i}`,
      pbrMetallicRoughness: {
        baseColorFactor: it.color,
        roughnessFactor: it.rough,
        metalnessFactor: it.metal,
      },
    });
    meshes.push({
      name: it.name,
      primitives: [{ attributes: { POSITION: pAcc, NORMAL: nAcc, TEXCOORD_0: uAcc }, indices: iAcc, material: i, mode: 4 }],
    });
    nodes.push({ name: it.name, mesh: i, translation: it.pos });
  }

  const bin = new Uint8Array(cursor);
  for (let i = 0, p = 0; i < chunks.length; i++) {
    bin.set(chunks[i]!, p);
    p = (p + chunks[i]!.byteLength + 3) & ~3;
  }

  const json = {
    asset: { version: '2.0', generator: 'mesh-fixture' },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes,
    meshes,
    materials,
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews,
    accessors,
  };
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonLen = (jsonBytes.byteLength + 3) & ~3;
  const totalLen = 12 + 8 + jsonLen + 8 + bin.byteLength;
  const out = new Uint8Array(totalLen);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonLen, true);
  dv.setUint32(16, 0x4e4f534a, true);
  out.set(jsonBytes, 20);
  for (let i = jsonBytes.byteLength; i < jsonLen; i++) out[20 + i] = 0x20;
  const binOff = 20 + jsonLen;
  dv.setUint32(binOff, bin.byteLength, true);
  dv.setUint32(binOff + 4, 0x004e4942, true);
  out.set(bin, binOff + 8);
  return out;
}

describe('Native --cook-mesh (EXT_meshopt_compression + 3-Tier LODs) & VAT Schema Roundtrip', () => {
  it('parses --cook-mesh CLI args and preserves legacy 6-key CLI shape', () => {
    const legacy = parseCliArgs(['--cook-gltf', 'in.glb', 'out.glb']);
    expect(Object.keys(legacy).sort()).toEqual([
      'colorspace',
      'command',
      'mode',
      'normalMap',
      'positionals',
      'root',
    ]);

    const meshArgs = parseCliArgs([
      '--cook-mesh',
      'world.glb',
      'world.cooked.glb',
      '--lods',
      '1.0,0.5,0.25',
      '--check',
    ]);
    expect(meshArgs.command).toBe('cook-mesh');
    expect(meshArgs.lods).toBe('1.0,0.5,0.25');
    expect(meshArgs.check).toBe(true);
    expect(parseLodRatiosOption('1.0, 0.5, 0.25')).toEqual([1.0, 0.5, 0.25]);
    expect(() => parseLodRatiosOption('0,0.5')).toThrow(/Invalid --lods/i);
  });

  it('deterministically cooks multi-material GLBs with EXT_meshopt_compression + KHR_mesh_quantization + extras.gerryLods and round-trips through GLTFLoader', async () => {
    const inBytes = makeMultiMaterialSphereGlb();
    const runA = await cookMeshGlbBuffer(inBytes, { lods: [1.0, 0.5, 0.25], check: true });
    const runB = await cookMeshGlbBuffer(inBytes, { lods: [1.0, 0.5, 0.25], check: true });

    expect(runA.sha256).toBe(runB.sha256);
    expect(runA.glbBytes).toEqual(runB.glbBytes);
    expect(runA.summary.meshes).toBe(2);
    expect(runA.summary.materials).toBe(2);
    expect(runA.summary.lod1Triangles).toBeLessThan(runA.summary.lod0Triangles);
    expect(runA.summary.lod2Triangles).toBeLessThanOrEqual(runA.summary.lod1Triangles);

    // Inspect emitted GLB JSON extensions and extras.gerryLods
    const dv = new DataView(runA.glbBytes.buffer, runA.glbBytes.byteOffset, runA.glbBytes.byteLength);
    const jsonLen = dv.getUint32(12, true);
    const json = JSON.parse(new TextDecoder().decode(runA.glbBytes.subarray(20, 20 + jsonLen))) as {
      extensionsUsed: string[];
      extensionsRequired: string[];
      meshes: Array<{ extras?: { gerryLods?: unknown[] }; primitives: Array<{ extras?: { gerryLods?: unknown[] } }> }>;
    };
    expect(json.extensionsUsed).toEqual(
      expect.arrayContaining(['KHR_mesh_quantization', 'EXT_meshopt_compression']),
    );
    expect(json.extensionsRequired).toEqual(
      expect.arrayContaining(['KHR_mesh_quantization', 'EXT_meshopt_compression']),
    );
    expect(json.meshes[0]!.primitives[0]!.extras?.gerryLods).toHaveLength(3);
    expect(json.meshes[0]!.extras?.gerryLods).toHaveLength(3);

    // Load cooked GLB via AssetStreamer + MeshoptDecoder and extract all 3 LODs
    const streamer = new AssetStreamer({ maxTextureVramBytes: 64 * 1024 * 1024 });
    await streamer.initLoaders({} as never, '');
    const gltf = await streamer.parseGltf(runA.glbBytes.buffer.slice(0) as ArrayBuffer, '');
    const lodMap = await extractCookedLodGeometries(gltf);
    expect(lodMap.size).toBe(2);
    for (const chain of lodMap.values()) {
      expect(chain).toHaveLength(3);
      expect(chain[0]!.index!.count).toBeGreaterThan(chain[1]!.index!.count);
      expect(chain[1]!.index!.count).toBeGreaterThanOrEqual(chain[2]!.index!.count);
    }
    streamer.dispose();
  });

  it('executes CLI --cook-mesh subprocess and verifies --cook-vat -> parseVatMetadata -> clipTableHash round-trip', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gerry-cook-mesh-cli-'));
    try {
      const inPath = join(tmpDir, 'chunk.glb');
      const outPath = join(tmpDir, 'chunk.cooked.glb');
      writeFileSync(inPath, makeMultiMaterialSphereGlb());

      const res = spawnSync(
        process.execPath,
        [
          CLI_PATH,
          '--cook-mesh',
          inPath,
          outPath,
          '--lods',
          '1.0,0.5,0.25',
          '--check',
          '--root',
          tmpDir,
        ],
        { encoding: 'utf8' },
      );
      expect(res.status).toBe(0);
      const summary = JSON.parse(res.stdout) as {
        status: string;
        checked: boolean;
        lod0Triangles: number;
        lod1Triangles: number;
        lod2Triangles: number;
      };
      expect(summary.status).toBe('ok');
      expect(summary.checked).toBe(true);
      expect(summary.lod1Triangles).toBeLessThan(summary.lod0Triangles);
      expect(summary.lod2Triangles).toBeLessThanOrEqual(summary.lod1Triangles);

      // Direct cookMeshCli API with --root escape rejection
      await expect(
        cookMeshCli(inPath, join(tmpDir, '../escape.glb'), { root: tmpDir }),
      ).rejects.toThrow(/outside allowed --root/i);

      // --cook-vat -> parseVatMetadata -> computeVatClipTableHash exact round-trip
      const vatOut = await cookVat(WORM_FIXTURE_PATH, join(tmpDir, 'worm'), {
        clips: 'idle:loop,walk:loop',
        fps: '30',
        check: false,
      });
      await cookVat(WORM_FIXTURE_PATH, join(tmpDir, 'worm'), {
        clips: 'idle:loop,walk:loop',
        fps: '30',
        check: true,
      });
      const manifestRaw = readFileSync(vatOut.jsonPath, 'utf8');
      const parsedMeta = parseVatMetadata(manifestRaw);
      expect(parsedMeta.clipTableHash).toBe(vatOut.manifest.clipTableHash);
      expect(computeVatClipTableHash(parsedMeta)).toBe(vatOut.manifest.clipTableHash);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
