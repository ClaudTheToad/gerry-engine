import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GERRY_ABI_LAYOUT_HASH_HI,
  GERRY_ABI_LAYOUT_HASH_LO,
  GERRY_ABI_VERSION,
  WORLD_CONFIG_BYTE_OFFSETS,
  WORLD_CONFIG_BYTES,
  WORLD_CONFIG_MAGIC,
} from '@gerry-engine/abi';
import {
  GSCNB_ALIGNMENT,
  GSCNB_HEADER_BYTES,
  GSCNB_MAGIC,
  GSCNB_MAGIC_STR,
  GSCNB_ROLE,
  GSCNB_SCHEMA,
  GSCNB_TOC_ENTRY_BYTES,
  GSCNB_VERSION,
  buildSceneBundle,
  inspectSceneBundle,
  normalizeBundlePath,
  parseSceneBundle,
  stripAssetRefFragment,
  unpackSceneBundle,
} from '../asset-cooker/bundle/scene-bundle.mjs';
import { cookSceneBundleFile } from '../asset-cooker/bundle/cook-bundle.mjs';
import { cookBundleCli, main as cookerMain, parseCliArgs } from '../asset-cooker/cli.mjs';
import { cookCollision } from '../asset-cooker/gcol/index.mjs';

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

// Exact C-ABI constants from @gerry-engine/abi & crates/gerry-abi/src/
const GAME_CMD_MAGIC = 0x444d_4347;
const GAME_CMD_CAPACITY = 1024;
const GAME_NONE_ENTITY = 0xffff_ffff;
const GAME_WORLD_MODE_EMPTY = 1;
const WORLD_FLAG_NAV_ENABLED = 1 << 5;
const WORLD_FLAG_AI_ENABLED = 1 << 6;
const SPAWN_FLAG_TIER_B = 1 << 3;

const GAME_OP_SPAWN_BODY = 1;
const GAME_OP_SPAWN_LIGHT = 2;
const GAME_OP_PLAY_SOUND_3D = 8;
const GAME_OP_SET_CAMERA_POSE = 10;
const GAME_OP_NAV_CONFIGURE = 128;
const GAME_OP_NAV_SET_GOAL = 129;
const GAME_OP_NAV_ASSIGN = 132;
const GAME_OP_NAV_SET_AVOIDANCE = 135;
const GAME_OP_AI_AGENT_SET = 137;
const GAME_OP_AI_FACTION_RELATION = 139;
const GAME_OP_AI_MARK_TARGETABLE = 141;

const AI_BRAIN_FSM = 2;
const AI_LOD_FULL = 0;
const AI_RELATION_HOSTILE = 1;
const AI_AGENT_FLAG_TARGETABLE = 1 << 0;
const AI_AGENT_FLAG_NAV = 1 << 1;
const AI_INFO_MAGIC = 0x3149_4941;

const NAV_INFO_MAGIC = 0x3156_414e;
const NAV_SAMPLE_WALL = 3;

const PQ_FLAG_SOLID = 1 << 0;
const PQ_FLAG_STATIC_ONLY = 1 << 2;
const PQ_HIT_VALID = 1 << 0;
const PQ_HIT_STATIC = 1 << 1;

function packAiAgentWord(brain: number, faction: number, lod: number, flags: number): number {
  return (
    ((brain & 0xff) << 0) |
    ((faction & 0x3f) << 8) |
    ((lod & 0xff) << 16) |
    ((flags & 0xff) << 24)
  ) >>> 0;
}

interface Dim2WasmExports extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  sim_abi_version(): number;
  sim_init(): void;
  sim_init_configured(): void;
  sim_config_ptr(): number;
  sim_build_tables_ptr(): number;
  sim_cmd_ptr(): number;
  sim_scene_stage_alloc(len: number): number;
  sim_scene_commit(len: number): number;
  sim_scene_clear(): void;
  sim_scene_info_ptr(): number;
  sim_scene_group_set(groupId: number, enabled: number, gainQ8: number): void;
  sim_step_frame(dt: number): number;
  sim_entity_alloc(): number;
  sim_entity_pose(id: number, outPtr: number): number;
  sim_physics_raycast(
    ox: number,
    oy: number,
    oz: number,
    dx: number,
    dy: number,
    dz: number,
    maxToi: number,
    flags: number,
    groupsU32: number,
    excludeEntity: number,
    outPtr: number,
  ): number;
  sim_nav_configure(ox: number, oz: number, cellM: number, w: number, h: number): number;
  sim_nav_set_goal(slot: number, x: number, z: number, flags: number): number;
  sim_nav_set_avoidance(nearRadius: number, maxAgents: number, flags: number): void;
  sim_nav_sample(slot: number, x: number, z: number, outPtr: number): number;
  sim_nav_info_ptr(): number;
  sim_nav_stats_ptr(): number;
  sim_voice_occlusion(tokenOrId: number): number;
  sim_last_acoustic_rays_cast(): number;
  sim_ai_info_ptr(): number;
  sim_ai_stats_ptr(): number;
}

class CmdWriter {
  private readonly dv: DataView;
  private readonly base: number;
  private count = 0;

  constructor(memory: WebAssembly.Memory, cmdPtr: number) {
    this.dv = new DataView(memory.buffer);
    this.base = cmdPtr;
    // Zero header & configure ring
    for (let off = 0; off < 64; off += 4) {
      this.dv.setUint32(cmdPtr + off, 0, true);
    }
    this.dv.setUint32(cmdPtr + 0, GAME_CMD_MAGIC, true);
    this.dv.setUint32(cmdPtr + 4, GERRY_ABI_VERSION, true);
    this.dv.setUint32(cmdPtr + 8, GAME_CMD_CAPACITY, true);
    this.dv.setUint32(cmdPtr + 12, 0, true);
  }

  pushRaw(opcode: number, flags: number, aux16: number, target: number): number {
    const slotOff = this.base + 64 + this.count * 32;
    for (let i = 0; i < 32; i += 4) {
      this.dv.setUint32(slotOff + i, 0, true);
    }
    this.dv.setUint8(slotOff + 0, opcode & 0xff);
    this.dv.setUint8(slotOff + 1, flags & 0xff);
    this.dv.setUint16(slotOff + 2, aux16 & 0xffff, true);
    this.dv.setUint32(slotOff + 4, target >>> 0, true);
    this.count += 1;
    this.dv.setUint32(this.base + 12, this.count, true);
    return slotOff;
  }

  setCameraPose(x: number, y: number, z: number): void {
    const s = this.pushRaw(GAME_OP_SET_CAMERA_POSE, 0, 0, 0);
    this.dv.setFloat32(s + 8, x, true);
    this.dv.setFloat32(s + 12, y, true);
    this.dv.setFloat32(s + 16, z, true);
  }

  spawnBody(entityId: number, x: number, y: number, z: number, spawnFlags = 0): void {
    const s = this.pushRaw(GAME_OP_SPAWN_BODY, 0, 0, entityId);
    this.dv.setFloat32(s + 8, x, true);
    this.dv.setFloat32(s + 12, y, true);
    this.dv.setFloat32(s + 16, z, true);
    this.dv.setFloat32(s + 20, 1.0, true); // scale
    this.dv.setUint32(s + 24, 0, true); // tags
    this.dv.setUint8(s + 28, 0); // cohort_bucket
    this.dv.setUint8(s + 29, 0); // phys_material
    this.dv.setUint16(s + 30, spawnFlags & 0xffff, true);
  }

  spawnLightCrowd(entityId: number, x: number, y: number, z: number): void {
    const s = this.pushRaw(GAME_OP_SPAWN_LIGHT, 0, 1, entityId);
    this.dv.setFloat32(s + 8, x, true);
    this.dv.setFloat32(s + 12, y, true);
    this.dv.setFloat32(s + 16, z, true);
    this.dv.setFloat32(s + 20, 1.0, true);
    this.dv.setUint16(s + 30, SPAWN_FLAG_TIER_B, true);
  }

  playSound3D(voiceToken: number, x: number, y: number, z: number): void {
    // flags: bus=2 (combat), priority=1, looping=false
    const s = this.pushRaw(GAME_OP_PLAY_SOUND_3D, 0x0a, 1, voiceToken);
    this.dv.setFloat32(s + 8, x, true);
    this.dv.setFloat32(s + 12, y, true);
    this.dv.setFloat32(s + 16, z, true);
    this.dv.setUint16(s + 20, 65535, true); // gain = 1.0
    this.dv.setUint16(s + 22, 256, true); // pitch = 1.0x
    this.dv.setUint16(s + 24, 180, true); // duration = 3s
    this.dv.setUint16(s + 26, 0, true); // fade_ms
    this.dv.setUint32(s + 28, GAME_NONE_ENTITY, true);
  }

  navConfigure(ox: number, oy: number, cellM: number, w: number, h: number): void {
    const s = this.pushRaw(GAME_OP_NAV_CONFIGURE, 0, 0, 0);
    this.dv.setFloat32(s + 8, ox, true);
    this.dv.setFloat32(s + 12, oy, true);
    this.dv.setFloat32(s + 16, cellM, true);
    this.dv.setFloat32(s + 20, 0, true);
    this.dv.setUint32(s + 24, w, true);
    this.dv.setUint32(s + 28, h, true);
  }

  navSetGoal(slot: number, x: number, y: number): void {
    const s = this.pushRaw(GAME_OP_NAV_SET_GOAL, 0, 0, 0);
    this.dv.setFloat32(s + 8, x, true);
    this.dv.setFloat32(s + 12, y, true);
    this.dv.setUint32(s + 28, slot, true);
  }

  navAssign(entityId: number, slot: number, speedMps: number): void {
    const s = this.pushRaw(GAME_OP_NAV_ASSIGN, 0, 0, entityId);
    this.dv.setFloat32(s + 20, speedMps, true);
    this.dv.setUint32(s + 24, slot, true);
    this.dv.setUint32(s + 28, 0, true);
  }

  navSetAvoidance(focusX: number, focusY: number, radius: number, maxNear: number): void {
    const s = this.pushRaw(GAME_OP_NAV_SET_AVOIDANCE, 0, 0, 0);
    this.dv.setFloat32(s + 8, focusX, true);
    this.dv.setFloat32(s + 12, focusY, true);
    this.dv.setFloat32(s + 16, radius, true);
    this.dv.setUint32(s + 24, maxNear, true);
    this.dv.setUint32(s + 28, 1, true);
  }

  aiFactionRelation(factionA: number, factionB: number, relation: number, symmetric = true): void {
    const s = this.pushRaw(GAME_OP_AI_FACTION_RELATION, symmetric ? 1 : 0, factionA, 0);
    this.dv.setUint32(s + 24, factionB, true);
    this.dv.setUint32(s + 28, relation, true);
  }

  aiMarkTargetable(entityId: number, faction: number, targetable: boolean, threatWeight = 1.0): void {
    const s = this.pushRaw(GAME_OP_AI_MARK_TARGETABLE, 0, faction, entityId);
    this.dv.setFloat32(s + 20, threatWeight, true);
    this.dv.setUint32(s + 24, targetable ? 1 : 0, true);
  }

  aiAgentSet(agentEntity: number, archetype: number, agentWord: number, homeX: number, homeY: number): void {
    const s = this.pushRaw(GAME_OP_AI_AGENT_SET, 0, archetype, agentEntity);
    this.dv.setFloat32(s + 8, homeX, true);
    this.dv.setFloat32(s + 12, homeY, true);
    this.dv.setFloat32(s + 16, 0, true);
    this.dv.setFloat32(s + 20, 48.0, true); // leash radius
    this.dv.setUint32(s + 24, agentWord, true);
  }
}

async function instantiateDim2Wasm(): Promise<Dim2WasmExports> {
  const wasmPath = resolve(import.meta.dirname, '../../packages/abi/wasm/gerry_sim_2d_simd128.wasm');
  expect(existsSync(wasmPath), `Expected built 2D Wasm at ${wasmPath}`).toBe(true);
  const wasmBytes = readFileSync(wasmPath);
  const instantiated = await WebAssembly.instantiate(wasmBytes, {});
  return instantiated.instance.exports as unknown as Dim2WasmExports;
}

function initEmptyDim2World(sim: Dim2WasmExports): void {
  sim.sim_init();
  const cfgPtr = sim.sim_config_ptr();
  const tblPtr = sim.sim_build_tables_ptr();
  const dv = new DataView(sim.memory.buffer);

  for (let i = 0; i < WORLD_CONFIG_BYTES; i += 4) {
    dv.setUint32(cfgPtr + i, 0, true);
  }
  dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.magic, WORLD_CONFIG_MAGIC, true);
  dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.abiVersion, GERRY_ABI_VERSION, true);
  dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.structBytes, WORLD_CONFIG_BYTES, true);
  dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.layoutHashLo, GERRY_ABI_LAYOUT_HASH_LO, true);
  dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.layoutHashHi, GERRY_ABI_LAYOUT_HASH_HI, true);
  dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.mode, GAME_WORLD_MODE_EMPTY, true);
  dv.setUint32(
    cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.flags,
    WORLD_FLAG_NAV_ENABLED | WORLD_FLAG_AI_ENABLED,
    true,
  );
  dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.bodyCapacity, 64, true); // body_capacity
  dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.lightCapacity, 128, true); // light_capacity
  dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.dynamicShapeCount, 1, true); // dynamic_shape_count
  dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.cohortCount, 1, true); // cohort_count
  dv.setUint32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.seed, 42, true); // seed
  dv.setUint16(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.fixedTickHz, 60, true);
  dv.setUint16(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.maxSubsteps, 4, true);
  dv.setUint16(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.solverIterations, 4, true);
  dv.setFloat32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.gravity + 0, 0.0, true); // gx
  dv.setFloat32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.gravity + 4, -9.81, true); // gy
  dv.setFloat32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.gravity + 8, 0.0, true); // gz
  dv.setFloat32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.cameraFovYRad, Math.PI / 3, true);
  dv.setFloat32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.cameraAspect, 16 / 9, true);
  dv.setFloat32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.cameraQuat + 12, 1.0, true); // camera_quat w = 1
  dv.setFloat32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.cameraNear, 0.1, true);
  dv.setFloat32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.cameraFar, 1000, true);
  dv.setFloat32(cfgPtr + WORLD_CONFIG_BYTE_OFFSETS.worldBoundsHalfExtent, 256, true);

  // DynamicShapeSpec[0] at tblPtr+0: sphere radius=0.5m, full collision mask 0xFFFF_FFFF
  for (let i = 0; i < 32; i += 4) {
    dv.setUint32(tblPtr + i, 0, true);
  }
  dv.setUint8(tblPtr + 0, 0); // DYNAMIC_SHAPE_SPHERE
  dv.setFloat32(tblPtr + 4, 0.5, true); // radius hx
  dv.setFloat32(tblPtr + 16, 1.0, true); // density
  dv.setFloat32(tblPtr + 20, 0.4, true); // friction
  dv.setFloat32(tblPtr + 24, 0.1, true); // restitution
  dv.setUint32(tblPtr + 28, 0xffff_ffff, true); // collision_groups_u32

  sim.sim_init_configured();
}

function commitGcolToWasm(sim: Dim2WasmExports, gcolBytes: Uint8Array): {
  status: number;
  shapeCount: number;
} {
  const ptr = sim.sim_scene_stage_alloc(gcolBytes.byteLength);
  expect(ptr).toBeGreaterThan(0);
  new Uint8Array(sim.memory.buffer, ptr, gcolBytes.byteLength).set(gcolBytes);
  const status = sim.sim_scene_commit(gcolBytes.byteLength);
  const dv = new DataView(sim.memory.buffer);
  const infoPtr = sim.sim_scene_info_ptr();
  return {
    status,
    shapeCount: dv.getUint32(infoPtr + 4, true),
  };
}

describe('Binary .gscene container (.gscnb) specification & cooker CLI', () => {
  it('enforces header layout, 16-byte alignment, zero-copy Float32Array/Uint32Array slices, and checksum tamper rejection', () => {
    const floatWords = new Float32Array([0.5, -1.25, 2.75, 8.5]);
    const uintWords = new Uint32Array([0x11223344, 0xaabbccdd, 42]);
    const oddBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7]);

    const bundle = buildSceneBundle({
      manifest: { schema: 'gerry.scene/1', dim: 3, name: 'align-test' },
      entries: [
        { path: 'z/odd.bin', data: oddBytes, role: 'asset' },
        { path: 'a/floats.f32', data: new Uint8Array(floatWords.buffer), role: 'asset' },
        { path: 'm/ints.u32', data: new Uint8Array(uintWords.buffer), role: 'asset' },
      ],
    });

    const dv = new DataView(bundle.buffer, bundle.byteOffset, bundle.byteLength);
    expect(dv.getUint32(0, true)).toBe(GSCNB_MAGIC);
    expect(dv.getUint32(4, true)).toBe(GSCNB_VERSION);
    expect(dv.getUint32(12, true)).toBe(4);
    expect(dv.getUint32(16, true) % GSCNB_ALIGNMENT).toBe(0);
    expect(dv.getUint32(20, true)).toBe(bundle.byteLength);
    expect(bundle.byteLength % GSCNB_ALIGNMENT).toBe(0);

    const parsed = parseSceneBundle(bundle);
    expect(parsed.schema).toBe(GSCNB_SCHEMA);
    expect(parsed.magic).toBe(GSCNB_MAGIC_STR);
    expect(parsed.headerBytes).toBe(GSCNB_HEADER_BYTES);
    expect(parsed.entries.map((e) => e.path)).toEqual([
      'a/floats.f32',
      'm/ints.u32',
      'scene.gscene.json',
      'z/odd.bin',
    ]);
    for (const entry of parsed.entries) {
      expect(entry.dataOffset % GSCNB_ALIGNMENT).toBe(0);
      expect(GSCNB_TOC_ENTRY_BYTES).toBe(32);
    }

    const unpacked = unpackSceneBundle(bundle);
    expect(unpacked.manifest).toMatchObject({ schema: 'gerry.scene/1', name: 'align-test' });
    const fView = unpacked.getFloat32View('a/floats.f32');
    const uView = unpacked.getUint32View('m/ints.u32');
    expect(fView).toEqual(floatWords);
    expect(uView).toEqual(uintWords);
    // Standalone ArrayBuffer ensures true zero-copy view
    expect(fView.buffer).toBe(bundle.buffer);
    expect(uView.buffer).toBe(bundle.buffer);
    expect(unpacked.getEntry('scene.gscene.json')?.roleCode).toBe(GSCNB_ROLE.SCENE_MANIFEST);

    // Single-bit payload flip must fail FNV integrity verification
    const corrupted = bundle.slice();
    const lastEntry = parsed.entries[parsed.entries.length - 1]!;
    corrupted[lastEntry.dataOffset] = (corrupted[lastEntry.dataOffset] ?? 0) ^ 0x01;
    expect(() => parseSceneBundle(corrupted)).toThrow(/Corrupt \.gscnb/i);
  });

  it('deduplicates repeated assets across #NodeName fragments, rejects traversal/URI paths, and supports --cook-bundle CLI', async () => {
    expect(() => normalizeBundlePath('../escape.glb')).toThrow(/traversal/i);
    expect(() => normalizeBundlePath('/abs/path.glb')).toThrow(/relative/i);
    expect(() => normalizeBundlePath('C:\\win\\file.glb')).toThrow(/Windows drive/i);
    expect(() => normalizeBundlePath('https://evil.example/x.glb')).toThrow(/URI scheme/i);
    expect(() => normalizeBundlePath('a/b\x00c.glb')).toThrow(/control character/i);
    expect(stripAssetRefFragment('meshes/props.glb#Crate_LOD0')).toBe('meshes/props.glb');

    const root = makeTempDir('gerry-cooker-bundle-');
    const scenesDir = join(root, 'scenes');
    const meshesDir = join(root, 'meshes');
    mkdirSync(scenesDir, { recursive: true });
    mkdirSync(meshesDir, { recursive: true });

    const sharedGlb = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00, 0x7f]);
    writeFileSync(join(meshesDir, 'kit.glb'), sharedGlb);
    writeFileSync(join(meshesDir, 'level.gcol'), new Uint8Array([0x47, 0x43, 0x4f, 0x4c, 1, 0, 0, 0]));
    writeFileSync(join(meshesDir, 'sky.f16z'), new Uint8Array([0x46, 0x31, 0x36, 0x5a, 7]));

    const sceneFile = join(scenesDir, 'arena.gscene.json');
    writeFileSync(
      sceneFile,
      JSON.stringify({
        schema: 'gerry.scene/1',
        dim: 3,
        collision: { gcol: '../meshes/level.gcol' },
        environment: { iblUrl: '/meshes/sky.f16z' },
        staticChunks: [{ id: 'walls', url: '../meshes/kit.glb#WallMesh' }],
        assets: {
          shapes: {
            crateA: { mesh: '../meshes/kit.glb#CrateA' },
            crateB: { mesh: '/meshes/kit.glb#CrateB' },
          },
        },
      }),
    );

    const parsedCli = parseCliArgs([
      '--cook-bundle',
      sceneFile,
      '--out',
      join(root, 'out', 'arena.gscnb'),
      '--root',
      root,
    ]);
    expect(parsedCli.command).toBe('cook-bundle');
    expect(parsedCli.root).toBe(root);

    const outA = join(root, 'out', 'arena.gscnb');
    const outB = join(root, 'out', 'arena-cli.gscnb');
    const summaryA = cookSceneBundleFile(sceneFile, outA, { rootDir: root });
    const summaryB = await cookBundleCli(sceneFile, outB, { root });
    expect(summaryA.entryCount).toBe(4); // kit.glb + level.gcol + sky.f16z + scene.gscene.json
    expect(summaryA.deduplicatedRefs).toBe(2); // #WallMesh, #CrateA, #CrateB collapsed into 1 kit.glb payload
    expect(readFileSync(outA)).toEqual(readFileSync(outB));

    // Also run via full CLI entrypoint (`main`)
    const outC = join(root, 'out', 'arena-main.gscnb');
    const prevCode = process.exitCode;
    process.exitCode = undefined;
    await cookerMain(['--cook-bundle', sceneFile, '--out', outC, '--root', root]);
    expect(process.exitCode ?? 0).toBe(0);
    process.exitCode = prevCode;
    expect(inspectSceneBundle(readFileSync(outC)).fnv1a64Hex).toBe(summaryA.fnv1a64Hex);

    // Path traversal inside manifest must fail cleanly
    const badScene = join(scenesDir, 'bad.gscene.json');
    writeFileSync(
      badScene,
      JSON.stringify({
        schema: 'gerry.scene/1',
        collision: { gcol: '../../outside.gcol' },
      }),
    );
    expect(() => cookSceneBundleFile(badScene, join(root, 'out', 'bad.gscnb'), { rootDir: root })).toThrow(
      /Path traversal/i,
    );
  });
});

describe('2D (dim2) pipeline: Tiled .tmj & LDtk .ldtk -> cookCollision --dim 2 -> real gerry_sim_2d_simd128.wasm', () => {
  it('commits Tiled .tmj (polygon + rect + acoustic wall group) into gerry_sim_2d_simd128.wasm and exercises physics, NavWorld, acoustics, AI & group toggle', async () => {
    const dir = makeTempDir('gerry-dim2-tiled-');
    const tmjPath = join(dir, 'level2d.tmj');
    const gcolPath = join(dir, 'level2d.gcol');

    // Coordinate mapping at ppm=32: worldMeters = [px / 32, -px / 32]
    // Floor rect: X=[0..32], Y=[-18..-16]
    // Toggleable acoustic wall ("door_alpha"): X=[15..17], Y=[-16..-4]
    // Convex polygon block: X=[6..8], Y=[-10..-6]
    writeFileSync(
      tmjPath,
      JSON.stringify({
        type: 'map',
        orientation: 'orthogonal',
        width: 32,
        height: 20,
        tilewidth: 32,
        tileheight: 32,
        layers: [
          {
            id: 1,
            name: 'collision',
            type: 'objectgroup',
            objects: [
              {
                id: 1,
                name: 'floor',
                x: 0,
                y: 512,
                width: 1024,
                height: 64,
                properties: [{ name: 'material', type: 'string', value: 'concrete' }],
              },
              {
                id: 2,
                name: 'door',
                x: 480,
                y: 128,
                width: 64,
                height: 384,
                properties: [
                  { name: 'material', type: 'string', value: 'concrete' },
                  { name: 'group', type: 'string', value: 'door_alpha' },
                  { name: 'acoustic', type: 'bool', value: true },
                ],
              },
              {
                id: 3,
                name: 'poly_pillar',
                x: 192,
                y: 192,
                polygon: [
                  { x: 0, y: 0 },
                  { x: 64, y: 0 },
                  { x: 64, y: 128 },
                  { x: 0, y: 96 },
                ],
                properties: [
                  { name: 'material', type: 'string', value: 'concrete' },
                  { name: 'acoustic', type: 'bool', value: true },
                ],
              },
            ],
          },
        ],
      }),
    );

    const cooked = await cookCollision(tmjPath, gcolPath, {
      dim: 2,
      ppm: 32,
    });
    expect(cooked.manifest.dim).toBe(2);
    expect(cooked.manifest.counts.shapes).toBeGreaterThanOrEqual(3);
    expect(cooked.manifest.counts.convexPolys2D).toBeGreaterThanOrEqual(1);
    const doorGroupId = cooked.manifest.groups['door_alpha']!;
    expect(doorGroupId).toBeGreaterThan(0);

    const gcolBytes = new Uint8Array(readFileSync(gcolPath));
    const sim = await instantiateDim2Wasm();
    expect(sim.sim_abi_version() >>> 0).toBe(GERRY_ABI_VERSION);

    const committed = commitGcolToWasm(sim, gcolBytes);
    expect(committed.status).toBe(0); // GCOL_STATUS_OK
    expect(committed.shapeCount).toBe(cooked.manifest.counts.shapes);
    initEmptyDim2World(sim);

    // Scratch memory allocation in Wasm (using sim_scene_stage_alloc or stack/query buffer pointer? Use sim_cmd_ptr? Wait: use sim_scene_stage_alloc carefully or reuse a safe scratch area at end of CmdBuffer/scratch)
    const dv = new DataView(sim.memory.buffer);
    const scratchPtr = sim.sim_cmd_ptr() + 64 + 900 * 32; // unused tail of GameCommandBuffer slots!

    // 1. Physics raycast hits both Tiled polygon collider (X in [6..8], Y in [-10..-6]) and door_alpha (X in [15..17])
    const hitPoly = sim.sim_physics_raycast(
      10.0, -8.0, 0.0,
      -1.0, 0.0, 0.0,
      10.0,
      PQ_FLAG_SOLID | PQ_FLAG_STATIC_ONLY,
      0xffff_ffff,
      GAME_NONE_ENTITY,
      scratchPtr,
    );
    expect(hitPoly).toBe(1);
    expect(dv.getUint32(scratchPtr + 12, true) & (PQ_HIT_VALID | PQ_HIT_STATIC)).toBe(
      PQ_HIT_VALID | PQ_HIT_STATIC,
    );
    expect(dv.getFloat32(scratchPtr + 8, true)).toBeCloseTo(2.0, 2); // X=10 -> X=8 polygon edge

    const hitDoorClosed = sim.sim_physics_raycast(
      12.0, -10.0, 0.0,
      1.0, 0.0, 0.0,
      10.0,
      PQ_FLAG_SOLID | PQ_FLAG_STATIC_ONLY,
      0xffff_ffff,
      GAME_NONE_ENTITY,
      scratchPtr,
    );
    expect(hitDoorClosed).toBe(1);
    expect(dv.getFloat32(scratchPtr + 8, true)).toBeCloseTo(3.0, 2); // X=12 -> X=15 door wall

    // 2. Dynamic body, NavWorld, Acoustics (2D XY 3-ray aperture), and AiWorld
    const dynBall = sim.sim_entity_alloc();
    const aiEnemy = sim.sim_entity_alloc();
    const playerTarget = sim.sim_entity_alloc();
    expect(dynBall).not.toBe(GAME_NONE_ENTITY);
    expect(aiEnemy).not.toBe(GAME_NONE_ENTITY);
    expect(playerTarget).not.toBe(GAME_NONE_ENTITY);

    const cmds = new CmdWriter(sim.memory, sim.sim_cmd_ptr());
    cmds.setCameraPose(12.0, -10.0, 0.0); // listener & camera in XY (Y=-10, Z=0)
    cmds.spawnBody(dynBall, 10.0, -13.0, 0.0, 0); // Tier-A body drops onto floor at Y=-16
    cmds.spawnLightCrowd(aiEnemy, 12.0, -10.0, 0.0);
    cmds.spawnLightCrowd(playerTarget, 20.0, -10.0, 0.0);
    cmds.navConfigure(0.0, -20.0, 1.0, 32, 20);
    cmds.navSetGoal(0, 22.0, -10.0);
    cmds.navAssign(aiEnemy, 0, 3.0);
    cmds.navSetAvoidance(12.0, -10.0, 8.0, 16);
    cmds.aiFactionRelation(1, 2, AI_RELATION_HOSTILE, true);
    cmds.aiMarkTargetable(playerTarget, 2, true, 1.0);
    cmds.aiAgentSet(
      aiEnemy,
      0,
      packAiAgentWord(AI_BRAIN_FSM, 1, AI_LOD_FULL, AI_AGENT_FLAG_NAV | AI_AGENT_FLAG_TARGETABLE),
      12.0,
      -10.0,
    );
    const voiceToken = 77;
    cmds.playSound3D(voiceToken, 20.0, -10.0, 0.0); // behind closed door_alpha!

    for (let f = 0; f < 30; f++) {
      sim.sim_step_frame(1 / 60);
    }

    // Verify dynamic ball fell under 2D gravity and stopped on the Tiled floor (Y ~ -15.5)
    expect(sim.sim_entity_pose(dynBall, scratchPtr)).toBe(1);
    const ballY = dv.getFloat32(scratchPtr + 4, true);
    expect(ballY).toBeLessThan(-13.5);
    expect(ballY).toBeGreaterThan(-16.2);

    // Verify 2D NavWorld built cleanly & marks door cell (16, -10) as wall + tracks XY avoidance focus
    const navInfoPtr = sim.sim_nav_info_ptr();
    expect(dv.getUint32(navInfoPtr + 0, true)).toBe(NAV_INFO_MAGIC);
    const navStatsPtr = sim.sim_nav_stats_ptr();
    expect(dv.getUint32(navStatsPtr + 24, true)).toBeGreaterThanOrEqual(1); // near_agents > 0 from XY camera!
    expect(sim.sim_nav_sample(0, 16.0, -10.0, scratchPtr)).toBe(NAV_SAMPLE_WALL);

    // Verify 2D acoustics cast rays and occluded voice behind closed acoustic door
    expect(sim.sim_last_acoustic_rays_cast()).toBeGreaterThanOrEqual(3);
    const occluded = sim.sim_voice_occlusion(voiceToken);
    expect(occluded).toBeGreaterThan(0.2);

    // Verify AiWorld active agents & target tracking
    const aiInfoPtr = sim.sim_ai_info_ptr();
    expect(dv.getUint32(aiInfoPtr + 0, true)).toBe(AI_INFO_MAGIC);
    const aiStatsPtr = sim.sim_ai_stats_ptr();
    expect(dv.getUint32(aiStatsPtr + 0, true)).toBe(1); // active_agents
    expect(dv.getUint32(aiStatsPtr + 4, true)).toBeGreaterThanOrEqual(1); // targetable_entities

    // 3. Toggle door_alpha OFF: physics raycast, NavWorld, AND acoustic occlusion all open!
    sim.sim_scene_group_set(doorGroupId, 0, 0);
    for (let f = 0; f < 4; f++) {
      sim.sim_step_frame(1 / 60);
    }
    const hitDoorOpen = sim.sim_physics_raycast(
      12.0, -10.0, 0.0,
      1.0, 0.0, 0.0,
      10.0,
      PQ_FLAG_SOLID | PQ_FLAG_STATIC_ONLY,
      0xffff_ffff,
      GAME_NONE_ENTITY,
      scratchPtr,
    );
    expect(hitDoorOpen).toBe(0);
    expect(sim.sim_nav_sample(0, 16.0, -10.0, scratchPtr)).not.toBe(NAV_SAMPLE_WALL);
    expect(sim.sim_voice_occlusion(voiceToken)).toBeLessThan(0.05);

    sim.sim_scene_clear();
  });

  it('commits LDtk .ldtk (IntGrid + polygon/rect Entity + acoustic group) into gerry_sim_2d_simd128.wasm cleanly', async () => {
    const dir = makeTempDir('gerry-dim2-ldtk-');
    const ldtkPath = join(dir, 'world2d.ldtk');
    const gcolPath = join(dir, 'world2d.gcol');

    // 16x12 IntGrid @ gridSize=32, ppm=32 => X=[0..16], Y=[-12..0]
    // Solid IntGrid value 1 along row y=10 (floor, Y=[-11..-10]) and column x=8 rows 1..5 (Y=[-6..-1])
    // Entity 'Gate' at px=(384, 96) size=64x192 => X=[12..14], Y=[-9..-3], group='ldtk_gate'
    const cWid = 16;
    const cHei = 12;
    const intGridCsv = new Array(cWid * cHei).fill(0);
    for (let x = 0; x < cWid; x++) {
      intGridCsv[10 * cWid + x] = 1;
    }
    for (let y = 1; y <= 5; y++) {
      intGridCsv[y * cWid + 8] = 1;
    }

    writeFileSync(
      ldtkPath,
      JSON.stringify({
        jsonVersion: '1.5.3',
        levels: [
          {
            identifier: 'Level_0',
            worldX: 0,
            worldY: 0,
            pxWid: cWid * 32,
            pxHei: cHei * 32,
            layerInstances: [
              {
                __identifier: 'Walls',
                __type: 'IntGrid',
                __cWid: cWid,
                __cHei: cHei,
                __gridSize: 32,
                __pxTotalOffsetX: 0,
                __pxTotalOffsetY: 0,
                intGridCsv,
              },
              {
                __identifier: 'CollisionEntities',
                __type: 'Entities',
                __cWid: cWid,
                __cHei: cHei,
                __gridSize: 32,
                __pxTotalOffsetX: 0,
                __pxTotalOffsetY: 0,
                entityInstances: [
                  {
                    __identifier: 'COL_Gate',
                    px: [384, 96],
                    width: 64,
                    height: 192,
                    fieldInstances: [
                      { __identifier: 'material', __type: 'String', __value: 'concrete' },
                      { __identifier: 'group', __type: 'String', __value: 'ldtk_gate' },
                    ],
                  },
                  {
                    __identifier: 'Slope',
                    px: [64, 192],
                    width: 64,
                    height: 64,
                    fieldInstances: [
                      { __identifier: 'material', __type: 'String', __value: 'concrete' },
                      {
                        __identifier: 'polygon',
                        __type: 'Array<Point>',
                        __value: [
                          { cx: 2, cy: 6 },
                          { cx: 4, cy: 8 },
                          { cx: 2, cy: 8 },
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }),
    );

    const cooked = await cookCollision(ldtkPath, gcolPath, {
      dim: 2,
      ppm: 32,
      ldtkMap: '1=concrete',
    });
    expect(cooked.manifest.dim).toBe(2);
    expect(cooked.manifest.counts.shapes).toBeGreaterThanOrEqual(4);
    const gateGroupId = cooked.manifest.groups['ldtk_gate']!;
    expect(gateGroupId).toBeGreaterThan(0);

    const sim = await instantiateDim2Wasm();
    const committed = commitGcolToWasm(sim, new Uint8Array(readFileSync(gcolPath)));
    expect(committed.status).toBe(0);
    expect(committed.shapeCount).toBe(cooked.manifest.counts.shapes);
    initEmptyDim2World(sim);

    const dv = new DataView(sim.memory.buffer);
    const scratchPtr = sim.sim_cmd_ptr() + 64 + 900 * 32;

    // IntGrid vertical wall sits at X=[8..9], Y=[-6..-1]
    const hitIntGrid = sim.sim_physics_raycast(
      6.0, -3.5, 0.0,
      1.0, 0.0, 0.0,
      5.0,
      PQ_FLAG_SOLID | PQ_FLAG_STATIC_ONLY,
      0xffff_ffff,
      GAME_NONE_ENTITY,
      scratchPtr,
    );
    expect(hitIntGrid).toBe(1);
    expect(dv.getFloat32(scratchPtr + 8, true)).toBeCloseTo(2.0, 2);

    // NavWorld + Acoustics + Gate Group Toggle
    const cmds = new CmdWriter(sim.memory, sim.sim_cmd_ptr());
    cmds.setCameraPose(10.0, -6.0, 0.0);
    cmds.navConfigure(0.0, -12.0, 1.0, 16, 12);
    cmds.navSetGoal(0, 15.0, -6.0);
    const voiceId = 91;
    cmds.playSound3D(voiceId, 15.5, -6.0, 0.0); // behind Gate X=[12..14], Y=[-9..-3]

    for (let f = 0; f < 6; f++) {
      sim.sim_step_frame(1 / 60);
    }
    expect(sim.sim_nav_sample(0, 8.5, -3.5, scratchPtr)).toBe(NAV_SAMPLE_WALL);
    expect(sim.sim_nav_sample(0, 13.0, -6.0, scratchPtr)).toBe(NAV_SAMPLE_WALL);
    expect(sim.sim_voice_occlusion(voiceId)).toBeGreaterThan(0.2);

    sim.sim_scene_group_set(gateGroupId, 0, 0);
    for (let f = 0; f < 4; f++) {
      sim.sim_step_frame(1 / 60);
    }
    expect(sim.sim_nav_sample(0, 13.0, -6.0, scratchPtr)).not.toBe(NAV_SAMPLE_WALL);
    expect(sim.sim_voice_occlusion(voiceId)).toBeLessThan(0.05);

    sim.sim_scene_clear();
  });

  it('packs .gab audio bank entries inside .gscnb bundles with GSCNB_ROLE.AUDIO', async () => {
    const tmpDir = makeTempDir('gerry-gab-bundle-');
    const assetsDir = join(tmpDir, 'assets');
    mkdirSync(assetsDir, { recursive: true });
    const gabBytes = Buffer.from('GAB1\x01\x00\x01\x00TEST_AUDIO_BANK');
    writeFileSync(join(assetsDir, 'weapons.gab'), gabBytes);
    const scenePath = join(tmpDir, 'scene.gscene.json');
    const bundlePath = join(tmpDir, 'scene.gscnb');
    writeFileSync(
      scenePath,
      JSON.stringify({
        schema: 'gerry.scene/1',
        assets: {
          sounds: {
            fireBank: './assets/weapons.gab',
          },
        },
      }),
      'utf8',
    );

    const res = await cookSceneBundleFile(scenePath, bundlePath, { rootDir: tmpDir });
    expect(res.entryCount).toBeGreaterThanOrEqual(2);
    const parsed = parseSceneBundle(readFileSync(bundlePath));
    const gabEntry = parsed.entries.find((e) => e.path.endsWith('weapons.gab'));
    expect(gabEntry).toBeDefined();
    expect(gabEntry?.role).toBe('audio');
    expect(gabEntry?.roleCode).toBe(GSCNB_ROLE.AUDIO);
    expect(Buffer.compare(Buffer.from(gabEntry!.data), gabBytes)).toBe(0);
  });
});
