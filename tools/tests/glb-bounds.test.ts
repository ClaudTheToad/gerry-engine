import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { extractGlbBoundsZeroDep } from '../asset-cooker/gltf/glb-bounds.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const COOKER_CLI = resolve(REPO_ROOT, 'tools/asset-cooker/cli.mjs');

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function buildMinimalGlb(gltfJson: Record<string, unknown>, binPayload = new Uint8Array([0xde, 0xad, 0xbe, 0xef])): Uint8Array {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltfJson));
  const jsonPad = (jsonBytes.byteLength + 3) & ~3;
  const binPad = (binPayload.byteLength + 3) & ~3;
  const total = 12 + 8 + jsonPad + 8 + binPad;
  const out = new Uint8Array(total);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x46546c67, true); // glTF
  dv.setUint32(4, 2, true);
  dv.setUint32(8, total, true);
  dv.setUint32(12, jsonPad, true);
  dv.setUint32(16, 0x4e4f534a, true); // JSON
  out.set(jsonBytes, 20);
  for (let i = jsonBytes.byteLength; i < jsonPad; i++) out[20 + i] = 0x20;
  const binOff = 20 + jsonPad;
  dv.setUint32(binOff, binPad, true);
  dv.setUint32(binOff + 4, 0x004e4942, true); // BIN
  out.set(binPayload, binOff + 8);
  return out;
}

function assertKeysSortedDeep(val: unknown): void {
  if (val === null || typeof val !== 'object') return;
  if (Array.isArray(val)) {
    for (const item of val) assertKeysSortedDeep(item);
    return;
  }
  const keys = Object.keys(val as Record<string, unknown>);
  const sorted = [...keys].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  expect(keys).toEqual(sorted);
  for (const k of keys) {
    assertKeysSortedDeep((val as Record<string, unknown>)[k]);
  }
}

describe('extractGlbBoundsZeroDep & asset-cooker --json envelope', () => {
  it('extracts world AABBs & OBBs from EXT_meshopt_compression + KHR_mesh_quantization normalized INT8 without touching BIN or meshoptimizer', () => {
    // Deliberately fill BIN with garbage that would fail meshoptimizer decoding if touched
    const corruptMeshoptBin = new Uint8Array(64).fill(0xfe);
    // 90-degree Y rotation: [0, sin(45), 0, cos(45)]
    const s45 = Math.SQRT1_2;
    const glb = buildMinimalGlb(
      {
        asset: { version: '2.0' },
        extensionsUsed: ['EXT_meshopt_compression', 'KHR_mesh_quantization'],
        extensionsRequired: ['EXT_meshopt_compression', 'KHR_mesh_quantization'],
        scene: 0,
        scenes: [{ nodes: [0] }],
        nodes: [
          {
            name: 'RootGroup',
            translation: [10, 0, -5],
            rotation: [0, s45, 0, s45],
            children: [1],
          },
          {
            name: 'QuantizedBox',
            scale: [2, 3, 4],
            mesh: 0,
          },
        ],
        meshes: [
          {
            name: 'CrateMesh',
            primitives: [
              {
                attributes: { POSITION: 0 },
                mode: 4,
              },
            ],
          },
        ],
        accessors: [
          {
            componentType: 5120, // signed BYTE
            normalized: true,
            count: 24,
            type: 'VEC3',
            min: [-127, 0, -64], // normalized -> [-1, 0, -64/127]
            max: [127, 127, 64], // normalized -> [1, 1, 64/127]
          },
        ],
      },
      corruptMeshoptBin,
    );

    // Warm once then time extraction
    extractGlbBoundsZeroDep(glb);
    const t0 = performance.now();
    const res = extractGlbBoundsZeroDep(glb);
    const dtMs = performance.now() - t0;

    const maxMs = process.env.CI ? 25 : 5;
    expect(dtMs).toBeLessThan(maxMs);
    expect(res.warnings).toEqual([]);
    expect(res.boxes).toHaveLength(1);
    const box = res.boxes[0]!;
    expect(box.nodeName).toBe('QuantizedBox');

    // Local X in [-2, 2], Y in [0, 3], Z in [-4*(64/127), 4*(64/127)]
    // After 90deg +Y rotation + [10, 0, -5] translation:
    // x' = 10 + z_local, y' = y_local, z' = -5 - x_local
    const halfZ = (64 / 127) * 4;
    expect(box.worldAabbMin[0]).toBeCloseTo(10 - halfZ, 4);
    expect(box.worldAabbMax[0]).toBeCloseTo(10 + halfZ, 4);
    expect(box.worldAabbMin[1]).toBeCloseTo(0, 4);
    expect(box.worldAabbMax[1]).toBeCloseTo(3, 4);
    expect(box.worldAabbMin[2]).toBeCloseTo(-7, 4);
    expect(box.worldAabbMax[2]).toBeCloseTo(-3, 4);
    expect(box.obb.worldMat4).toHaveLength(16);
  });

  it('records clean diagnostic warning when primitive POSITION accessor omits min/max instead of crashing', () => {
    const glb = buildMinimalGlb({
      asset: { version: '2.0' },
      scene: 0,
      scenes: [{ nodes: [0] }],
      nodes: [{ name: 'NoBoundsNode', mesh: 0 }],
      meshes: [{ name: 'NoBoundsMesh', primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ componentType: 5126, count: 3, type: 'VEC3' }],
    });

    const res = extractGlbBoundsZeroDep(glb);
    expect(res.boxes).toHaveLength(0);
    expect(res.warnings.length).toBeGreaterThan(0);
    expect(res.warnings[0]).toMatch(/missing|omits/i);
    expect(res.diagnostics[0]?.code).toBe('GE_GLB_MISSING_BOUNDS');
  });

  it('parses real foundry-props.glb quickly when available in repo assets', () => {
    const propsGlb = resolve(REPO_ROOT, 'assets/foundry/foundry-props.glb');
    if (!existsSync(propsGlb)) return;
    const bytes = readFileSync(propsGlb);
    const res = extractGlbBoundsZeroDep(bytes);
    expect(res.warnings).toEqual([]);
    expect(res.boxes.length).toBeGreaterThan(0);
  });

  it('emits canonical sorted --json envelopes (zero timestamps unless --timing) for asset-cooker CLI', () => {
    const work = makeTempDir('gerry-cooker-json-');
    const tmj = join(work, 'arena.tmj');
    const gcol = join(work, 'arena.gcol');
    writeFileSync(
      tmj,
      JSON.stringify({
        type: 'map',
        width: 2,
        height: 2,
        tilewidth: 32,
        tileheight: 32,
        layers: [
          {
            type: 'objectgroup',
            name: 'collision',
            objects: [{ id: 1, name: 'floor', x: 0, y: 32, width: 64, height: 32 }],
          },
        ],
      }),
      'utf8',
    );

    const noTiming = spawnSync(
      process.execPath,
      [COOKER_CLI, '--cook-collision', tmj, gcol, '--dim', '2', '--ppm', '32', '--root', work, '--json'],
      { encoding: 'utf8' },
    );
    expect(noTiming.status).toBe(0);
    const env1 = JSON.parse(noTiming.stdout);
    expect(env1.schemaVersion).toBe(1);
    expect(env1.command).toBe('cook collision');
    expect(env1.ok).toBe(true);
    expect(env1.timing).toBeUndefined();
    expect(JSON.stringify(env1)).not.toMatch(/timestampMs|durationMs|\\\\/);
    assertKeysSortedDeep(env1);

    const withTiming = spawnSync(
      process.execPath,
      [COOKER_CLI, '--cook-collision', tmj, gcol, '--dim', '2', '--ppm', '32', '--root', work, '--json', '--timing'],
      { encoding: 'utf8' },
    );
    expect(withTiming.status).toBe(0);
    const env2 = JSON.parse(withTiming.stdout);
    expect(typeof env2.timing?.durationMs).toBe('number');
    assertKeysSortedDeep(env2);

    // Self-test --json & error --json envelope
    const errProc = spawnSync(
      process.execPath,
      [COOKER_CLI, '--cook-mesh', join(work, 'missing.glb'), join(work, 'out.glb'), '--root', work, '--json'],
      { encoding: 'utf8' },
    );
    expect(errProc.status).toBe(1);
    const errEnv = JSON.parse(errProc.stdout);
    expect(errEnv.ok).toBe(false);
    expect(errEnv.diagnostics[0]?.severity).toBe('error');
    expect(errEnv.diagnostics[0]?.path).toBe('/');
    assertKeysSortedDeep(errEnv);
  });
});
