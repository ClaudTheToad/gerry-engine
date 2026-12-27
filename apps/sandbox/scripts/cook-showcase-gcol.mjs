import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repoRoot = resolve(import.meta.dirname, '../../..');
const { packGlbFromParts } = await import(
  pathToFileURL(resolve(repoRoot, 'tools/asset-cooker/gltf/synth-fixtures.mjs')).href
);

function makeBoxGeo() {
  const pos = new Float32Array([
    -1, -1, -1,  1, -1, -1,  1,  1, -1, -1,  1, -1,
    -1, -1,  1,  1, -1,  1,  1,  1,  1, -1,  1,  1,
  ]);
  const idx = new Uint16Array([
    0, 2, 1, 0, 3, 2,
    4, 5, 6, 4, 6, 7,
    0, 4, 7, 0, 7, 3,
    1, 2, 6, 1, 6, 5,
    0, 1, 5, 0, 5, 4,
    3, 7, 6, 3, 6, 2,
  ]);
  return { pos, idx };
}

function makeOctPrismGeo(sides = 8, radius = 1.0, halfHeight = 1.0) {
  const verts = [0, -halfHeight, 0, 0, halfHeight, 0];
  const tris = [];
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * Math.PI * 2;
    verts.push(Math.cos(a) * radius, -halfHeight, Math.sin(a) * radius);
    verts.push(Math.cos(a) * radius, halfHeight, Math.sin(a) * radius);
  }
  for (let i = 0; i < sides; i++) {
    const next = (i + 1) % sides;
    const b0 = 2 + i * 2;
    const t0 = b0 + 1;
    const b1 = 2 + next * 2;
    const t1 = b1 + 1;
    tris.push(0, b0, b1);
    tris.push(1, t1, t0);
    tris.push(b0, t0, t1, b0, t1, b1);
  }
  return { pos: new Float32Array(verts), idx: new Uint16Array(tris) };
}

const box = makeBoxGeo();
const prism = makeOctPrismGeo(8, 1.0, 1.0);
const buffers = [box.pos, box.idx, prism.pos, prism.idx];
const align4 = (n) => (n + 3) & ~3;
let off = 0;
const bufferViews = buffers.map((b) => {
  const bv = { buffer: 0, byteOffset: off, byteLength: b.byteLength };
  off = align4(off + b.byteLength);
  return bv;
});

const accessors = [
  { bufferView: 0, componentType: 5126, count: 8, type: 'VEC3', min: [-1, -1, -1], max: [1, 1, 1] },
  { bufferView: 1, componentType: 5123, count: box.idx.length, type: 'SCALAR' },
  { bufferView: 2, componentType: 5126, count: prism.pos.length / 3, type: 'VEC3', min: [-1, -1, -1], max: [1, 1, 1] },
  { bufferView: 3, componentType: 5123, count: prism.idx.length, type: 'SCALAR' },
];

const boxMesh = (name, matIdx) => ({
  name,
  primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: matIdx }],
});
const prismMesh = (name, matIdx) => ({
  name,
  primitives: [{ attributes: { POSITION: 2 }, indices: 3, material: matIdx }],
});

const nodes = [
  { name: 'COL_BOX_floor', mesh: 0, translation: [0, -1, 0], scale: [200, 1, 200] },
  { name: 'COL_BOX_hall_south', mesh: 1, translation: [0, 2.2, 22.5], scale: [8.5, 2.2, 0.5] },
  { name: 'COL_BOX_hall_west', mesh: 1, translation: [-8.5, 2.2, 15], scale: [0.5, 2.2, 7.5] },
  { name: 'COL_BOX_hall_east', mesh: 1, translation: [8.5, 2.2, 15], scale: [0.5, 2.2, 7.5] },
  { name: 'COL_BOX_hall_north_l', mesh: 1, translation: [-5.75, 2.2, 8], scale: [2.75, 2.2, 0.5] },
  { name: 'COL_BOX_hall_north_r', mesh: 1, translation: [5.75, 2.2, 8], scale: [2.75, 2.2, 0.5] },
  { name: 'COL_BOX_cover_tut_0', mesh: 2, translation: [-3.5, 0.9, 14], scale: [1.1, 0.9, 0.6] },
  { name: 'COL_BOX_cover_tut_1', mesh: 2, translation: [3.5, 0.9, 14], scale: [1.1, 0.9, 0.6] },
  { name: 'COL_BOX_corridor_west', mesh: 1, translation: [-3.5, 2.0, -4.5], scale: [0.5, 2.0, 12.5] },
  { name: 'COL_BOX_corridor_east', mesh: 1, translation: [3.5, 2.0, -4.5], scale: [0.5, 2.0, 12.5] },
  { name: 'COL_BOX_shared_wall_left', mesh: 3, translation: [-7.75, 2.2, -17], scale: [6.25, 2.2, 0.6] },
  { name: 'COL_BOX_shared_wall_slit_low', mesh: 3, translation: [4.25, 0.75, -17], scale: [2.75, 0.75, 0.6] },
  { name: 'COL_BOX_shared_wall_slit_hi', mesh: 3, translation: [4.25, 3.05, -17], scale: [2.75, 1.35, 0.6] },
  { name: 'COL_BOX_shared_wall_right', mesh: 3, translation: [10.5, 2.2, -17], scale: [3.5, 2.2, 0.6] },
  { name: 'COL_BOX_door_lintel', mesh: 3, translation: [0, 3.9, -17], scale: [1.5, 0.5, 0.6] },
  {
    name: 'COL_BOX_vault_door',
    mesh: 4,
    translation: [0, 1.7, -17],
    scale: [1.5, 1.7, 0.4],
    extras: {
      gcol: {
        kind: 'box',
        material: 'door',
        group: 'vault_door',
        flags: ['phys', 'acoustic', 'toggle'],
      },
    },
  },
  { name: 'COL_BOX_arena_west', mesh: 1, translation: [-14.5, 2.5, -35], scale: [0.5, 2.5, 18.5] },
  { name: 'COL_BOX_arena_east', mesh: 1, translation: [14.5, 2.5, -35], scale: [0.5, 2.5, 18.5] },
  { name: 'COL_BOX_arena_back', mesh: 1, translation: [0, 2.5, -53.5], scale: [14.5, 2.5, 0.5] },
  { name: 'COL_HULL_arena_pillar_0', mesh: 5, translation: [-6.5, 2.2, -28], scale: [1.1, 2.2, 1.1] },
  { name: 'COL_HULL_arena_pillar_1', mesh: 5, translation: [6.5, 2.2, -28], scale: [1.1, 2.2, 1.1] },
  { name: 'COL_HULL_arena_pillar_2', mesh: 5, translation: [-6.5, 2.2, -41], scale: [1.1, 2.2, 1.1] },
  { name: 'COL_HULL_arena_pillar_3', mesh: 5, translation: [6.5, 2.2, -41], scale: [1.1, 2.2, 1.1] },
  { name: 'COL_BOX_boss_dais', mesh: 6, translation: [0, 0.3, -47], scale: [4.5, 0.3, 3.0] },
];

const gltfJson = {
  asset: { version: '2.0', generator: 'gerry-slice-showcase-gcol' },
  scene: 0,
  scenes: [{ nodes: nodes.map((_, i) => i) }],
  materials: [
    { name: 'GCOL_floor' },
    { name: 'GCOL_hall' },
    { name: 'GCOL_cover' },
    { name: 'GCOL_occlusion_wall' },
    { name: 'GCOL_door' },
    { name: 'GCOL_pillar' },
    { name: 'GCOL_concrete' },
  ],
  meshes: [
    boxMesh('Floor', 0),
    boxMesh('Hall', 1),
    boxMesh('Cover', 2),
    boxMesh('OcclusionWall', 3),
    boxMesh('Door', 4),
    prismMesh('Pillar', 5),
    boxMesh('Dais', 6),
  ],
  nodes,
  buffers: [{ byteLength: off }],
  bufferViews,
  accessors,
};

const { glb } = packGlbFromParts(gltfJson, buffers);
const tmpDir = mkdtempSync(join(tmpdir(), 'gerry-slice-gcol-'));
try {
  const glbPath = join(tmpDir, 'slice-showcase.glb');
  const outGcol = resolve(repoRoot, 'apps/sandbox/public/assets/slice-showcase.gcol');
  writeFileSync(glbPath, glb);

  const res = spawnSync(
    process.execPath,
    [
      resolve(repoRoot, 'tools/asset-cooker/cli.mjs'),
      '--cook-collision',
      glbPath,
      outGcol,
      '--dim',
      '3',
      '--profile',
      'desktop',
    ],
    { encoding: 'utf8' },
  );
  if (res.status !== 0) {
    console.error(res.stderr || res.stdout);
    process.exit(res.status ?? 1);
  }
  process.stdout.write(res.stdout);
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
