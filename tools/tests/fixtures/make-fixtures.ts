import { packGlbFromParts } from '../../asset-cooker/gltf/synth-fixtures.mjs';
import { loadMeshoptimizer, loadMeshoptimizer as loadMeshopt } from '../../asset-cooker/gltf/read-glb.mjs';

export function axisAngleQuat(ax: number, ay: number, az: number, rad: number): [number, number, number, number] {
  const half = rad * 0.5;
  const s = Math.sin(half);
  return [ax * s, ay * s, az * s, Math.cos(half)];
}

export function makeBoxMeshArrays(hx = 0.5, hy = 0.5, hz = 0.5) {
  const pos = new Float32Array([
    -hx, -hy, -hz,  hx, -hy, -hz,  hx,  hy, -hz, -hx,  hy, -hz,
    -hx, -hy,  hz,  hx, -hy,  hz,  hx,  hy,  hz, -hx,  hy,  hz,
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

export function makeIcosphereArrays(subdivRings = 8, segs = 12, radius = 1.0) {
  const verts: number[] = [];
  const tris: number[] = [];
  // Top pole
  verts.push(0, radius, 0);
  for (let r = 1; r < subdivRings; r++) {
    const phi = (r / subdivRings) * Math.PI;
    for (let s = 0; s < segs; s++) {
      const theta = (s / segs) * Math.PI * 2;
      verts.push(
        radius * Math.sin(phi) * Math.cos(theta),
        radius * Math.cos(phi),
        radius * Math.sin(phi) * Math.sin(theta),
      );
    }
  }
  // Bottom pole
  verts.push(0, -radius, 0);
  const botIdx = 1 + (subdivRings - 1) * segs;

  // Top cap
  for (let s = 0; s < segs; s++) {
    const next = (s + 1) % segs;
    tris.push(0, 1 + next, 1 + s);
  }
  // Middle bands
  for (let r = 0; r < subdivRings - 2; r++) {
    const row0 = 1 + r * segs;
    const row1 = 1 + (r + 1) * segs;
    for (let s = 0; s < segs; s++) {
      const next = (s + 1) % segs;
      tris.push(row0 + s, row0 + next, row1 + s);
      tris.push(row0 + next, row1 + next, row1 + s);
    }
  }
  // Bottom cap
  const lastRow = 1 + (subdivRings - 2) * segs;
  for (let s = 0; s < segs; s++) {
    const next = (s + 1) % segs;
    tris.push(botIdx, lastRow + s, lastRow + next);
  }
  return { pos: new Float32Array(verts), idx: new Uint16Array(tris) };
}

export function makeGridPlaneArrays(nx: number, nz: number, size = 10) {
  const verts: number[] = [];
  const tris: number[] = [];
  for (let iz = 0; iz <= nz; iz++) {
    for (let ix = 0; ix <= nx; ix++) {
      verts.push((ix / nx - 0.5) * size, 0, (iz / nz - 0.5) * size);
    }
  }
  for (let iz = 0; iz < nz; iz++) {
    for (let ix = 0; ix < nx; ix++) {
      const a = iz * (nx + 1) + ix;
      const b = a + 1;
      const c = a + (nx + 1);
      const d = c + 1;
      tris.push(a, c, b, b, c, d);
    }
  }
  return { pos: new Float32Array(verts), idx: new Uint16Array(tris) };
}

export async function makeMeshoptCompressedBoxGlb(nodeName = 'COL_TRI_compressed_box') {
  const { MeshoptEncoder } = await loadMeshopt();
  const { pos, idx } = makeBoxMeshArrays(1, 2, 0.5);

  // Use KHR_mesh_quantization SHORT normalized positions + EXT_meshopt_compression
  // Pack VEC3 as 8-byte stride (4 x i16) with w = 32767 so byteStride is multiple of 4
  const vCount = pos.length / 3;
  const quantI16 = new Int16Array(vCount * 4);
  const scale = 2.0;
  for (let i = 0; i < vCount; i++) {
    quantI16[i * 4 + 0] = Math.round((pos[i * 3 + 0]! / scale) * 32767);
    quantI16[i * 4 + 1] = Math.round((pos[i * 3 + 1]! / scale) * 32767);
    quantI16[i * 4 + 2] = Math.round((pos[i * 3 + 2]! / scale) * 32767);
    quantI16[i * 4 + 3] = 32767;
  }
  const encVerts = MeshoptEncoder.encodeGltfBuffer(
    new Uint8Array(quantI16.buffer),
    vCount,
    8,
    'ATTRIBUTES',
  );
  const encIdx = MeshoptEncoder.encodeGltfBuffer(
    new Uint8Array(idx.buffer),
    idx.length,
    2,
    'TRIANGLES',
  );

  const align4 = (n: number) => (n + 3) & ~3;
  const idxOffset = align4(encVerts.byteLength);
  const binChunk = new Uint8Array(idxOffset + encIdx.byteLength);
  binChunk.set(encVerts, 0);
  binChunk.set(encIdx, idxOffset);

  const json = {
    asset: { version: '2.0', generator: 'test-fixture' },
    extensionsUsed: ['KHR_mesh_quantization', 'EXT_meshopt_compression'],
    extensionsRequired: ['KHR_mesh_quantization', 'EXT_meshopt_compression'],
    scene: 0,
    scenes: [{ nodes: [0] }],
    materials: [{ name: 'GCOL_concrete' }],
    nodes: [{ name: nodeName, mesh: 0, scale: [scale, scale, scale] }],
    meshes: [
      {
        name: 'Box',
        primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0, mode: 4 }],
      },
    ],
    buffers: [{ byteLength: binChunk.byteLength }, { byteLength: Math.max(vCount * 8, idx.byteLength) }],
    bufferViews: [
      {
        buffer: 1,
        byteLength: vCount * 8,
        byteStride: 8,
        extensions: {
          EXT_meshopt_compression: {
            buffer: 0,
            byteOffset: 0,
            byteLength: encVerts.byteLength,
            byteStride: 8,
            count: vCount,
            mode: 'ATTRIBUTES',
          },
        },
      },
      {
        buffer: 1,
        byteLength: idx.byteLength,
        extensions: {
          EXT_meshopt_compression: {
            buffer: 0,
            byteOffset: idxOffset,
            byteLength: encIdx.byteLength,
            byteStride: 2,
            count: idx.length,
            mode: 'TRIANGLES',
          },
        },
      },
    ],
    accessors: [
      { bufferView: 0, componentType: 5122, normalized: true, count: vCount, type: 'VEC3' },
      { bufferView: 1, componentType: 5123, count: idx.length, type: 'SCALAR' },
    ],
  };

  return packGlbFromParts(json, [binChunk]).glb;
}

export function makeTiledFixtureMap() {
  return {
    type: 'map',
    tiledversion: '1.10.2',
    version: '1.10',
    infinite: false,
    orientation: 'orthogonal',
    width: 32,
    height: 32,
    tilewidth: 32,
    tileheight: 32,
    properties: [{ name: 'ppm', type: 'float', value: 32 }],
    layers: [
      {
        id: 1,
        name: 'visual',
        type: 'objectgroup',
        objects: [{ id: 99, name: 'decor', x: 0, y: 0, width: 64, height: 64 }],
      },
      {
        id: 2,
        name: 'collision',
        type: 'objectgroup',
        objects: [
          {
            id: 1,
            name: 'floor_rect',
            x: 0,
            y: 320,
            width: 640,
            height: 64,
            rotation: 0,
            properties: [{ name: 'material', type: 'string', value: 'floor' }],
          },
          {
            id: 2,
            name: 'tilted_ramp_box',
            x: 128,
            y: 256,
            width: 128,
            height: 32,
            rotation: 15,
            properties: [
              { name: 'material', type: 'string', value: 'wood' },
              { name: 'group', type: 'string', value: 'bridge' },
            ],
          },
          {
            id: 3,
            name: 'concave_L_wall',
            x: 320,
            y: 160,
            rotation: 0,
            polygon: [
              { x: 0, y: 0 },
              { x: 128, y: 0 },
              { x: 128, y: 32 },
              { x: 32, y: 32 },
              { x: 32, y: 96 },
              { x: 0, y: 96 },
            ],
            properties: [{ name: 'material', type: 'string', value: 'concrete' }],
          },
          {
            id: 4,
            name: 'oneway_ledge',
            x: 64,
            y: 128,
            rotation: 0,
            polyline: [
              { x: 0, y: 0 },
              { x: 96, y: 0 },
              { x: 160, y: -32 },
            ],
            properties: [
              { name: 'material', type: 'string', value: 'wood' },
              { name: 'oneway', type: 'bool', value: true },
            ],
          },
        ],
      },
    ],
  };
}

export function makeLdtkFixtureProject() {
  // 6x5 IntGrid containing an L-shaped concrete wall (val=1) and a glass bar (val=2)
  const intGridCsv = [
    1, 1, 1, 0, 0, 0,
    1, 1, 1, 0, 2, 2,
    1, 0, 0, 0, 0, 0,
    1, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0, 0,
  ];
  return {
    __header__: { fileType: 'LDtk Project JSON', app: 'LDtk', schema: 'https://ldtk.io/files/JSON_SCHEMA' },
    jsonVersion: '1.5.3',
    levels: [
      {
        identifier: 'Level_0',
        worldX: 0,
        worldY: 0,
        pxWid: 192,
        pxHei: 160,
        layerInstances: [
          {
            __identifier: 'CollisionGrid',
            __type: 'IntGrid',
            __cWid: 6,
            __cHei: 5,
            __gridSize: 32,
            __pxTotalOffsetX: 0,
            __pxTotalOffsetY: 0,
            intGridCsv,
          },
          {
            __identifier: 'Entities',
            __type: 'Entities',
            __gridSize: 32,
            __pxTotalOffsetX: 0,
            __pxTotalOffsetY: 0,
            entityInstances: [
              {
                __identifier: 'Collider',
                iid: 'ent_poly_0',
                px: [96, 96],
                width: 64,
                height: 64,
                fieldInstances: [
                  { __identifier: 'material', __type: 'String', __value: 'metal' },
                  {
                    __identifier: 'Polygon',
                    __type: 'Array<Point>',
                    __value: [
                      { cx: 3, cy: 2 },
                      { cx: 5, cy: 2 },
                      { cx: 5, cy: 4 },
                      { cx: 4, cy: 4 },
                      { cx: 4, cy: 3 },
                      { cx: 3, cy: 3 },
                    ],
                  },
                ],
              },
              {
                __identifier: 'Collider',
                iid: 'ent_sensor_0',
                px: [32, 96],
                width: 32,
                height: 32,
                fieldInstances: [
                  { __identifier: 'material', __type: 'String', __value: 'default' },
                  { __identifier: 'sensor', __type: 'Bool', __value: true },
                  { __identifier: 'group', __type: 'String', __value: 'trigger_zone' },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

export { loadMeshoptimizer, packGlbFromParts };
