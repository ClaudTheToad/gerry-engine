import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cookMeshCli, parseCliArgs } from '../asset-cooker/cli.mjs';
import { cookMeshGlbBuffer, parseLodRatiosOption } from '../asset-cooker/gltf/cook-mesh.mjs';
import { parseGlb } from '../asset-cooker/gltf/read-glb.mjs';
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
    const parseGlbJson = (glbBytes: Uint8Array) => {
      const dv = new DataView(glbBytes.buffer, glbBytes.byteOffset, glbBytes.byteLength);
      const jsonLen = dv.getUint32(12, true);
      return JSON.parse(new TextDecoder().decode(glbBytes.subarray(20, 20 + jsonLen))) as {
        extensionsUsed: string[];
        extensionsRequired: string[];
        meshes: Array<{
          extras?: {
            gerryBounds?: { boundRadius: number; simplifyScale: number };
            gerryLods?: Array<{
              lodIndex: number;
              ratio: number;
              indexCount: number;
              maxError: number;
              simplifyScale: number;
              boundRadius: number;
              accessor: number;
            }>;
          };
          primitives: Array<{
            extras?: {
              gerryLods?: Array<{
                lodIndex: number;
                ratio: number;
                indexCount: number;
                maxError: number;
                simplifyScale: number;
                boundRadius: number;
                accessor: number;
              }>;
            };
          }>;
        }>;
      };
    };
    const json = parseGlbJson(runA.glbBytes);
    const jsonB = parseGlbJson(runB.glbBytes);
    expect(json.extensionsUsed).toEqual(
      expect.arrayContaining(['KHR_mesh_quantization', 'EXT_meshopt_compression']),
    );
    expect(json.extensionsRequired).toEqual(
      expect.arrayContaining(['KHR_mesh_quantization', 'EXT_meshopt_compression']),
    );
    expect(json.meshes[0]!.primitives[0]!.extras?.gerryLods).toHaveLength(3);
    expect(json.meshes[0]!.extras?.gerryLods).toHaveLength(3);

    // Verify Tier-2 additive simplifyScale & boundRadius metadata + determinism across cooks
    const expectedMeshRadii = [1.4, 0.9];
    const expectedMeshScales = [2.8, 1.8];
    for (let m = 0; m < json.meshes.length; m++) {
      const meshA = json.meshes[m]!;
      const meshB = jsonB.meshes[m]!;
      const lodsA = meshA.primitives[0]!.extras!.gerryLods!;
      const lodsB = meshB.primitives[0]!.extras!.gerryLods!;
      expect(meshA.extras?.gerryBounds?.boundRadius).toBeCloseTo(expectedMeshRadii[m]!, 2);
      expect(meshA.extras?.gerryBounds?.simplifyScale).toBeCloseTo(expectedMeshScales[m]!, 2);
      expect(meshA.extras?.gerryBounds).toEqual(meshB.extras?.gerryBounds);
      for (let i = 0; i < lodsA.length; i++) {
        expect(lodsA[i]!.simplifyScale).toBeGreaterThan(0);
        expect(lodsA[i]!.boundRadius).toBeGreaterThan(0);
        expect(lodsA[i]!.simplifyScale).toBeCloseTo(expectedMeshScales[m]!, 2);
        expect(lodsA[i]!.boundRadius).toBeCloseTo(expectedMeshRadii[m]!, 2);
        expect(lodsA[i]!.maxError).toBe(lodsB[i]!.maxError);
        expect(lodsA[i]!.simplifyScale).toBe(lodsB[i]!.simplifyScale);
        expect(lodsA[i]!.boundRadius).toBe(lodsB[i]!.boundRadius);
      }
      expect(meshA.extras?.gerryLods).toEqual(lodsA);
    }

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

  it('preserves GLTF animations, samplers, skins, JOINTS_0/WEIGHTS_0, extras, and generator 0.4.0 after --cook-mesh', async () => {
    const geom = buildUvSphereData(0.8, 12, 8);
    const vCount = geom.positions.length / 3;
    const joints = new Uint8Array(vCount * 4);
    const weights = new Float32Array(vCount * 4);
    for (let i = 0; i < vCount; i++) {
      joints[i * 4] = i % 2;
      joints[i * 4 + 1] = (i + 1) % 2;
      weights[i * 4] = 0.75;
      weights[i * 4 + 1] = 0.25;
    }

    const ibm = new Float32Array(2 * 16);
    for (let b = 0; b < 2; b++) {
      ibm[b * 16] = 1;
      ibm[b * 16 + 5] = 1;
      ibm[b * 16 + 10] = 1;
      ibm[b * 16 + 15] = 1;
    }
    const animTimes = new Float32Array([0, 0.5, 1.0]);
    const animRotations = new Float32Array([
      0, 0, 0, 1,
      0, 0.3826834, 0, 0.9238795,
      0, 0, 0, 1,
    ]);

    const chunks: Uint8Array[] = [];
    const bufferViews: Array<Record<string, unknown>> = [];
    const accessors: Array<Record<string, unknown>> = [];
    let cursor = 0;

    const addBv = (view: ArrayBufferView, target?: number): number => {
      const b = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      const off = cursor;
      chunks.push(b);
      cursor = (cursor + b.byteLength + 3) & ~3;
      const idx = bufferViews.length;
      bufferViews.push({
        buffer: 0,
        byteOffset: off,
        byteLength: b.byteLength,
        ...(target !== undefined ? { target } : {}),
      });
      return idx;
    };

    const posAcc = accessors.length;
    accessors.push({ bufferView: addBv(geom.positions, 34962), componentType: 5126, count: vCount, type: 'VEC3', min: [-1, -1, -1], max: [1, 1, 1] });
    const nrmAcc = accessors.length;
    accessors.push({ bufferView: addBv(geom.normals, 34962), componentType: 5126, count: vCount, type: 'VEC3' });
    const uvAcc = accessors.length;
    accessors.push({ bufferView: addBv(geom.uvs, 34962), componentType: 5126, count: vCount, type: 'VEC2' });
    const jointsAcc = accessors.length;
    accessors.push({ bufferView: addBv(joints, 34962), componentType: 5121, count: vCount, type: 'VEC4' });
    const weightsAcc = accessors.length;
    accessors.push({ bufferView: addBv(weights, 34962), componentType: 5126, count: vCount, type: 'VEC4' });
    const idxAcc = accessors.length;
    accessors.push({ bufferView: addBv(geom.indices, 34963), componentType: 5123, count: geom.indices.length, type: 'SCALAR' });
    const ibmAcc = accessors.length;
    accessors.push({ bufferView: addBv(ibm), componentType: 5126, count: 2, type: 'MAT4' });
    const timeAcc = accessors.length;
    accessors.push({ bufferView: addBv(animTimes), componentType: 5126, count: 3, type: 'SCALAR', min: [0], max: [1] });
    const rotAcc = accessors.length;
    accessors.push({ bufferView: addBv(animRotations), componentType: 5126, count: 3, type: 'VEC4' });

    const gltf = {
      asset: { version: '2.0', generator: 'unit-test-author' },
      extras: { gerryRigTag: 'hero-rig-v1' },
      scene: 0,
      scenes: [{ nodes: [0, 1] }],
      nodes: [
        { name: 'HeroMeshNode', mesh: 0, skin: 0 },
        { name: 'RootBone', children: [2], extras: { boneTag: 'root' } },
        { name: 'UpperBone' },
      ],
      skins: [{ name: 'HeroSkin', joints: [1, 2], skeleton: 1, inverseBindMatrices: ibmAcc }],
      animations: [
        {
          name: 'IdleWave',
          samplers: [{ input: timeAcc, output: rotAcc, interpolation: 'LINEAR' }],
          channels: [{ sampler: 0, target: { node: 2, path: 'rotation' } }],
        },
      ],
      materials: [{ name: 'SkinMat' }],
      meshes: [
        {
          name: 'HeroMesh',
          primitives: [
            {
              attributes: {
                POSITION: posAcc,
                NORMAL: nrmAcc,
                TEXCOORD_0: uvAcc,
                JOINTS_0: jointsAcc,
                WEIGHTS_0: weightsAcc,
              },
              indices: idxAcc,
              material: 0,
            },
          ],
        },
      ],
      buffers: [{ byteLength: cursor }],
      bufferViews,
      accessors,
    };

    const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
    const jsonPad = (jsonBytes.byteLength + 3) & ~3;
    const total = 12 + 8 + jsonPad + 8 + cursor;
    const inGlb = new Uint8Array(total);
    const dv = new DataView(inGlb.buffer);
    dv.setUint32(0, 0x46546c67, true);
    dv.setUint32(4, 2, true);
    dv.setUint32(8, total, true);
    dv.setUint32(12, jsonPad, true);
    dv.setUint32(16, 0x4e4f534a, true);
    inGlb.set(jsonBytes, 20);
    for (let i = jsonBytes.byteLength; i < jsonPad; i++) inGlb[20 + i] = 0x20;
    const binHdr = 20 + jsonPad;
    dv.setUint32(binHdr, cursor, true);
    dv.setUint32(binHdr + 4, 0x004e4942, true);
    let writeOff = binHdr + 8;
    for (const c of chunks) {
      inGlb.set(c, writeOff);
      writeOff += (c.byteLength + 3) & ~3;
    }

    const cooked = await cookMeshGlbBuffer(inGlb, { lods: [1.0, 0.5, 0.25], check: true });
    expect(cooked.summary.skins).toBe(1);
    expect(cooked.summary.animations).toBe(1);

    const outDv = new DataView(cooked.glbBytes.buffer, cooked.glbBytes.byteOffset, cooked.glbBytes.byteLength);
    const outJsonLen = outDv.getUint32(12, true);
    const outJson = JSON.parse(new TextDecoder().decode(cooked.glbBytes.subarray(20, 20 + outJsonLen))) as {
      asset: { generator: string };
      extras?: { gerryRigTag?: string };
      nodes?: Array<{ extras?: { boneTag?: string } }>;
      skins?: Array<{ joints: number[] }>;
      animations?: Array<{ name: string; samplers: Array<{ input: number; output: number }> }>;
      meshes: Array<{ primitives: Array<{ attributes: Record<string, number> }> }>;
    };
    expect(outJson.asset.generator).toBe('gerry-asset-cooker/0.4.0');
    expect(outJson.extras?.gerryRigTag).toBe('hero-rig-v1');
    expect(outJson.nodes?.[1]?.extras?.boneTag).toBe('root');
    expect(outJson.skins).toHaveLength(1);
    expect(outJson.animations).toHaveLength(1);
    expect(outJson.animations?.[0]?.name).toBe('IdleWave');
    expect(outJson.meshes[0]?.primitives[0]?.attributes.JOINTS_0).toBeDefined();
    expect(outJson.meshes[0]?.primitives[0]?.attributes.WEIGHTS_0).toBeDefined();

    // Verify full GLB binary round-trip via parseGlb (samplers, channels, skin weights/joints)
    const parsedOut = await parseGlb(cooked.glbBytes);
    expect(parsedOut.animations).toHaveLength(1);
    expect(parsedOut.animations[0]!.samplers).toHaveLength(1);
    expect(Array.from(parsedOut.animations[0]!.samplers[0]!.input)).toEqual([0, 0.5, 1.0]);
    expect(parsedOut.skins).toHaveLength(1);
    expect(parsedOut.meshes[0]!.primitives[0]!.joints).not.toBeNull();
    expect(parsedOut.meshes[0]!.primitives[0]!.weights).not.toBeNull();
  });

  it('emits world-space LOD0 boundRadius across scaled node hierarchies and multi-primitive meshes deterministically', async () => {
    const unitSphere = buildUvSphereData(1.0, 16, 10);
    const offsetSphereA = buildUvSphereData(0.5, 12, 8);
    const offsetSphereB = buildUvSphereData(0.5, 12, 8);
    for (let i = 0; i < offsetSphereA.positions.length; i += 3) {
      offsetSphereA.positions[i]! -= 2.0;
      offsetSphereB.positions[i]! += 2.0;
    }

    const chunks: Uint8Array[] = [];
    const bufferViews: Array<Record<string, unknown>> = [];
    const accessors: Array<Record<string, unknown>> = [];
    let cursor = 0;
    const addBv = (view: ArrayBufferView, target: number): number => {
      const b = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
      const off = cursor;
      chunks.push(b);
      cursor = (cursor + b.byteLength + 3) & ~3;
      const idx = bufferViews.length;
      bufferViews.push({ buffer: 0, byteOffset: off, byteLength: b.byteLength, target });
      return idx;
    };
    const pushPrim = (
      geom: { positions: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint16Array },
      matIdx: number,
    ) => {
      const vCount = geom.positions.length / 3;
      let minX = Infinity, minY = Infinity, minZ = Infinity;
      let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
      for (let v = 0; v < vCount; v++) {
        const x = geom.positions[v * 3]!, y = geom.positions[v * 3 + 1]!, z = geom.positions[v * 3 + 2]!;
        if (x < minX) minX = x; if (y < minY) minY = y; if (z < minZ) minZ = z;
        if (x > maxX) maxX = x; if (y > maxY) maxY = y; if (z > maxZ) maxZ = z;
      }
      const pAcc = accessors.length;
      accessors.push({
        bufferView: addBv(geom.positions, 34962),
        componentType: 5126,
        count: vCount,
        type: 'VEC3',
        min: [minX, minY, minZ],
        max: [maxX, maxY, maxZ],
      });
      const nAcc = accessors.length;
      accessors.push({ bufferView: addBv(geom.normals, 34962), componentType: 5126, count: vCount, type: 'VEC3' });
      const uAcc = accessors.length;
      accessors.push({ bufferView: addBv(geom.uvs, 34962), componentType: 5126, count: vCount, type: 'VEC2' });
      const iAcc = accessors.length;
      accessors.push({ bufferView: addBv(geom.indices, 34963), componentType: 5123, count: geom.indices.length, type: 'SCALAR' });
      return {
        attributes: { POSITION: pAcc, NORMAL: nAcc, TEXCOORD_0: uAcc },
        indices: iAcc,
        material: matIdx,
        mode: 4,
      };
    };

    const primScaled = pushPrim(unitSphere, 0);
    const primMultiA = pushPrim(offsetSphereA, 0);
    const primMultiB = pushPrim(offsetSphereB, 1);

    const gltf = {
      asset: { version: '2.0', generator: 'scale-bounds-fixture' },
      scene: 0,
      scenes: [{ nodes: [0, 2] }],
      nodes: [
        { name: 'ParentScale', scale: [2, 2, 2], children: [1] },
        { name: 'ScaledSphereNode', mesh: 0, scale: [1.5, 1.5, 1.5], translation: [10, 0, -4] },
        { name: 'MultiPrimNode', mesh: 1, translation: [0, 5, 0] },
      ],
      materials: [{ name: 'MatA' }, { name: 'MatB' }],
      meshes: [
        { name: 'ScaledUnitSphere', primitives: [primScaled] },
        { name: 'DualSphereMesh', primitives: [primMultiA, primMultiB] },
      ],
      buffers: [{ byteLength: cursor }],
      bufferViews,
      accessors,
    };

    const jsonBytes = new TextEncoder().encode(JSON.stringify(gltf));
    const jsonPad = (jsonBytes.byteLength + 3) & ~3;
    const total = 12 + 8 + jsonPad + 8 + cursor;
    const inGlb = new Uint8Array(total);
    const dv = new DataView(inGlb.buffer);
    dv.setUint32(0, 0x46546c67, true);
    dv.setUint32(4, 2, true);
    dv.setUint32(8, total, true);
    dv.setUint32(12, jsonPad, true);
    dv.setUint32(16, 0x4e4f534a, true);
    inGlb.set(jsonBytes, 20);
    for (let i = jsonBytes.byteLength; i < jsonPad; i++) inGlb[20 + i] = 0x20;
    const binHdr = 20 + jsonPad;
    dv.setUint32(binHdr, cursor, true);
    dv.setUint32(binHdr + 4, 0x004e4942, true);
    let writeOff = binHdr + 8;
    for (const c of chunks) {
      inGlb.set(c, writeOff);
      writeOff += (c.byteLength + 3) & ~3;
    }

    const cook1 = await cookMeshGlbBuffer(inGlb, { lods: [1.0, 0.5, 0.25], check: true });
    const cook2 = await cookMeshGlbBuffer(inGlb, { lods: [1.0, 0.5, 0.25], check: true });
    expect(cook1.sha256).toBe(cook2.sha256);

    const outDv = new DataView(cook1.glbBytes.buffer, cook1.glbBytes.byteOffset, cook1.glbBytes.byteLength);
    const outJsonLen = outDv.getUint32(12, true);
    const outJson = JSON.parse(new TextDecoder().decode(cook1.glbBytes.subarray(20, 20 + outJsonLen))) as {
      meshes: Array<{
        extras?: {
          gerryBounds?: { boundRadius: number; simplifyScale: number };
          gerryLods?: Array<{ maxError: number; simplifyScale: number; boundRadius: number }>;
        };
        primitives: Array<{
          extras?: {
            gerryLods?: Array<{ maxError: number; simplifyScale: number; boundRadius: number }>;
          };
        }>;
      }>;
    };

    // ScaledUnitSphere: local diameter = 2.0 (simplifyScale), world radius = 2 * 1.5 * 1.0 = 3.0
    const scaledMesh = outJson.meshes[0]!;
    expect(scaledMesh.extras?.gerryBounds?.simplifyScale).toBeCloseTo(2.0, 2);
    expect(scaledMesh.extras?.gerryBounds?.boundRadius).toBeCloseTo(3.0, 2);
    for (const lod of scaledMesh.primitives[0]!.extras!.gerryLods!) {
      expect(lod.simplifyScale).toBeCloseTo(2.0, 2);
      expect(lod.boundRadius).toBeCloseTo(3.0, 2);
    }

    // DualSphereMesh: 2 primitives at x=-2 and x=+2 (each r=0.5) -> combined mesh boundRadius ~ 2.5, simplifyScale ~ 5.0
    const multiMesh = outJson.meshes[1]!;
    expect(multiMesh.primitives).toHaveLength(2);
    expect(multiMesh.extras?.gerryBounds?.boundRadius).toBeCloseTo(2.5, 2);
    expect(multiMesh.extras?.gerryBounds?.simplifyScale).toBeCloseTo(5.0, 2);
    for (const prim of multiMesh.primitives) {
      for (const lod of prim.extras!.gerryLods!) {
        expect(lod.simplifyScale).toBeCloseTo(1.0, 2);
        expect(lod.boundRadius).toBeCloseTo(0.5, 2);
      }
    }
  });
});
