import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCookerArgs, runCookProgrammatic } from '../src/cook.mjs';
import { verifyCliCookerParity } from '../../../scripts/verify-packages.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const CLI_BIN = resolve(REPO_ROOT, 'packages/cli/bin/gerry.mjs');
const STAGED_COOKER_CLI = resolve(REPO_ROOT, 'packages/cli/cooker/cli.mjs');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function buildPbrGlbWithGlossyNormalMat(): Uint8Array {
  const positions = new Float32Array([
    0, 0, 0,
    1, 0, 0,
    0, 1, 0,
    0, 0, 1,
  ]);
  const normals = new Float32Array([
    0, 0, 1,
    0, 0, 1,
    0, 0, 1,
    0, 1, 0,
  ]);
  const uvs = new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]);
  const indices = new Uint16Array([0, 1, 2, 0, 1, 3, 1, 2, 3, 2, 0, 3]);
  const pngStub = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const align4 = (n: number) => (n + 3) & ~3;

  const parts = [
    new Uint8Array(positions.buffer),
    new Uint8Array(normals.buffer),
    new Uint8Array(uvs.buffer),
    new Uint8Array(indices.buffer),
    pngStub,
  ];
  const offsets: number[] = [];
  let cursor = 0;
  for (const p of parts) {
    offsets.push(cursor);
    cursor = align4(cursor + p.byteLength);
  }
  const bin = new Uint8Array(cursor);
  parts.forEach((p, i) => bin.set(p, offsets[i]!));

  const json = {
    asset: { version: '2.0', generator: 'v060-cli-test' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'MeshNode' }],
    meshes: [
      {
        name: 'PropMesh',
        primitives: [
          {
            attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 },
            indices: 3,
            material: 0,
          },
        ],
      },
    ],
    materials: [
      {
        name: 'GlossyNormalMat',
        pbrMetallicRoughness: {
          baseColorFactor: [0.8, 0.8, 0.85, 1],
          metallicFactor: 0.9,
          roughnessFactor: 0.02,
        },
        normalTexture: { index: 0 },
      },
      {
        name: 'SmoothMirrorNoNormalMat',
        pbrMetallicRoughness: {
          baseColorFactor: [0.95, 0.95, 0.95, 1],
          metallicFactor: 1.0,
          roughnessFactor: 0.02,
        },
      },
    ],
    textures: [{ sampler: 0, source: 0 }],
    samplers: [{ magFilter: 9729, minFilter: 9987 }],
    images: [{ mimeType: 'image/png', bufferView: 4 }],
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: offsets[0]!, byteLength: positions.byteLength, target: 34962 },
      { buffer: 0, byteOffset: offsets[1]!, byteLength: normals.byteLength, target: 34962 },
      { buffer: 0, byteOffset: offsets[2]!, byteLength: uvs.byteLength, target: 34962 },
      { buffer: 0, byteOffset: offsets[3]!, byteLength: indices.byteLength, target: 34963 },
      { buffer: 0, byteOffset: offsets[4]!, byteLength: pngStub.byteLength },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: 4,
        type: 'VEC3',
        min: [0, 0, 0],
        max: [1, 1, 1],
      },
      { bufferView: 1, componentType: 5126, count: 4, type: 'VEC3' },
      { bufferView: 2, componentType: 5126, count: 4, type: 'VEC2' },
      { bufferView: 3, componentType: 5123, count: 12, type: 'SCALAR' },
    ],
  };

  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = align4(jsonBytes.byteLength);
  const totalLen = 12 + 8 + jsonPad + 8 + bin.byteLength;
  const glb = new Uint8Array(totalLen);
  const dv = new DataView(glb.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalLen, true);
  dv.setUint32(12, jsonPad, true);
  dv.setUint32(16, 0x4e4f534a, true);
  glb.set(jsonBytes, 20);
  for (let i = jsonBytes.byteLength; i < jsonPad; i++) glb[20 + i] = 0x20;
  const binOff = 20 + jsonPad;
  dv.setUint32(binOff, bin.byteLength, true);
  dv.setUint32(binOff + 4, 0x004e4942, true);
  glb.set(bin, binOff + 8);
  return glb;
}

describe('gerry cook mesh --specular-aa CLI & Staged Cooker Parity', () => {
  it('forwards --specular-aa only for cook mesh and rejects invalid values/targets', () => {
    expect(
      buildCookerArgs('mesh', ['in.glb', 'out.glb', '--specular-aa', '--check']),
    ).toMatchObject({
      cookerArgs: ['--cook-mesh', 'in.glb', 'out.glb', '--specular-aa', '--check'],
      help: false,
    });

    expect(() =>
      buildCookerArgs('mesh', ['in.glb', 'out.glb', '--specular-aa=true']),
    ).toThrow(/does not accept a value/i);

    expect(() =>
      buildCookerArgs('collision', ['in.glb', 'out.gcol', '--specular-aa']),
    ).toThrow(/Unsupported flag/i);
  });

  it('executes gerry cook mesh --specular-aa --check --json end-to-end and matches staged packages/cli/cooker output', async () => {
    const parity = verifyCliCookerParity(REPO_ROOT);
    expect(parity.ok, parity.errors.join('\n')).toBe(true);
    expect(existsSync(STAGED_COOKER_CLI)).toBe(true);

    const workDir = makeTempDir('gerry-cli-cook-specular-aa-');
    const inGlb = join(workDir, 'prop.glb');
    const outMonorepo = join(workDir, 'prop.cooked.glb');
    const outStaged = join(workDir, 'prop.staged.glb');
    writeFileSync(inGlb, buildPbrGlbWithGlossyNormalMat());

    // 1. Real CLI subprocess (`gerry cook mesh <in.glb> <out.glb> --specular-aa --check --json`)
    const proc = spawnSync(
      process.execPath,
      [
        CLI_BIN,
        'cook',
        'mesh',
        inGlb,
        outMonorepo,
        '--specular-aa',
        '--check',
        '--root',
        workDir,
        '--json',
      ],
      { cwd: workDir, encoding: 'utf8' },
    );
    expect(proc.status).toBe(0);
    const cliEnv = JSON.parse(proc.stdout) as {
      schemaVersion: number;
      command: string;
      ok: boolean;
      summary: { specularAa: boolean; checked: boolean; sha256: string };
    };
    expect(cliEnv.schemaVersion).toBe(1);
    expect(cliEnv.command).toBe('cook mesh');
    expect(cliEnv.ok).toBe(true);
    expect(cliEnv.summary.specularAa).toBe(true);
    expect(cliEnv.summary.checked).toBe(true);

    // 2. Programmatic invocation pinned explicitly to staged packages/cli/cooker/cli.mjs
    const stagedEnv = (await runCookProgrammatic(
      ['mesh', inGlb, outStaged, '--specular-aa', '--check', '--root', workDir],
      { cwd: workDir, cookerPath: STAGED_COOKER_CLI },
    )) as {
      ok: boolean;
      command: string;
      summary: { specularAa: boolean; checked: boolean; sha256: string };
    };
    expect(stagedEnv.ok).toBe(true);
    expect(stagedEnv.command).toBe('cook mesh');
    expect(stagedEnv.summary.specularAa).toBe(true);
    expect(stagedEnv.summary.checked).toBe(true);
    expect(stagedEnv.summary.sha256).toBe(cliEnv.summary.sha256);

    const bytesA = readFileSync(outMonorepo);
    const bytesB = readFileSync(outStaged);
    expect(bytesA).toEqual(bytesB);

    const dv = new DataView(bytesA.buffer, bytesA.byteOffset, bytesA.byteLength);
    const jsonLen = dv.getUint32(12, true);
    const cookedJson = JSON.parse(
      new TextDecoder().decode(bytesA.subarray(20, 20 + jsonLen)),
    ) as {
      extras?: { gerrySpecularAa?: boolean };
      materials: Array<{
        extras?: { gerrySpecularAa?: boolean };
        pbrMetallicRoughness?: { roughnessFactor?: number };
      }>;
    };
    expect(cookedJson.extras?.gerrySpecularAa).toBe(true);
    expect(cookedJson.materials[0]?.extras?.gerrySpecularAa).toBe(true);
    expect(cookedJson.materials[0]?.pbrMetallicRoughness?.roughnessFactor).toBe(0.08);
    expect(cookedJson.materials[1]?.extras?.gerrySpecularAa).toBe(true);
    expect(cookedJson.materials[1]?.pbrMetallicRoughness?.roughnessFactor).toBe(0.02);
  });
});
