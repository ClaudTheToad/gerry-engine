/**
 * Zero-dependency procedural GLB fixture generators for `--self-test` and Vitest verification:
 * - Rigged 5-joint capsule-worm GLB (< 30 KB) with `idle`, `walk` (root motion), and `attack` clips
 * - Mixed 3D static collision GLB (`COL_BOX_`, `COL_HULL_`, `COL_TRI_`, `extras.gcol`, `GCOL_*`)
 */

function align4(n) {
  return (n + 3) & ~3;
}

export function packGlbFromParts(gltfJson, binBuffers) {
  let totalBin = 0;
  const offsets = [];
  for (const buf of binBuffers) {
    offsets.push(totalBin);
    totalBin = align4(totalBin + buf.byteLength);
  }
  const binChunk = new Uint8Array(totalBin);
  for (let i = 0; i < binBuffers.length; i++) {
    binChunk.set(new Uint8Array(binBuffers[i].buffer, binBuffers[i].byteOffset, binBuffers[i].byteLength), offsets[i]);
  }
  if (gltfJson.buffers && gltfJson.buffers[0]) {
    gltfJson.buffers[0].byteLength = binChunk.byteLength;
  }

  const jsonBytes = new TextEncoder().encode(JSON.stringify(gltfJson));
  const jsonPadded = align4(jsonBytes.byteLength);
  const totalBytes = 12 + 8 + jsonPadded + (binChunk.byteLength > 0 ? 8 + binChunk.byteLength : 0);

  const glb = new Uint8Array(totalBytes);
  const dv = new DataView(glb.buffer);
  dv.setUint32(0, 0x46546c67, true);
  dv.setUint32(4, 2, true);
  dv.setUint32(8, totalBytes, true);

  dv.setUint32(12, jsonPadded, true);
  dv.setUint32(16, 0x4e4f534a, true);
  glb.set(jsonBytes, 20);
  for (let i = jsonBytes.byteLength; i < jsonPadded; i++) {
    glb[20 + i] = 0x20;
  }

  if (binChunk.byteLength > 0) {
    const binOff = 20 + jsonPadded;
    dv.setUint32(binOff, binChunk.byteLength, true);
    dv.setUint32(binOff + 4, 0x004e4942, true);
    glb.set(binChunk, binOff + 8);
  }
  return { glb, offsets };
}

function axisAngleQuat(ax, ay, az, angleRad) {
  const half = angleRad * 0.5;
  const s = Math.sin(half);
  const c = Math.cos(half);
  return [ax * s, ay * s, az * s, c];
}

/**
 * Computes the analytic rotation angles for the 5-joint capsule worm at time `t`.
 * Matches the keyframes embedded in `buildProceduralCapsuleWormGlb`.
 */
export function analyticWormKeyframes() {
  return {
    jointOffsetsY: [0, 0.35, 0.35, 0.35, 0.35],
    idleDuration: 1.0,
    walkDuration: 0.8,
    walkStrideZ: 1.2,
    attackDuration: 0.5,
  };
}

/**
 * Generates a procedural indexed, rigged 5-joint capsule-worm GLB (< 30 KB).
 * Joints `0..4` stack along `+Y` (`y = 0.0 .. 1.4 m`).
 */
export function buildProceduralCapsuleWormGlb() {
  const radialSegs = 8;
  const rings = 9; // y from 0.05 to 1.45
  const radius = 0.14;
  const height = 1.4;

  const positions = [];
  const normals = [];
  const uvs = [];
  const joints = [];
  const weights = [];
  const indices = [];

  const jointYs = [0.0, 0.35, 0.70, 1.05, 1.40];

  const pushVertex = (x, y, z, nx, ny, nz, u, v) => {
    positions.push(x, y, z);
    const nLen = Math.hypot(nx, ny, nz) || 1;
    normals.push(nx / nLen, ny / nLen, nz / nLen);
    uvs.push(u, v);

    // Smooth linear blend weights between adjacent joints along Y
    const tJoint = Math.max(0, Math.min(4, y / 0.35));
    const j0 = Math.min(3, Math.floor(tJoint));
    const j1 = j0 + 1;
    const w1 = tJoint - j0;
    const w0 = 1 - w1;
    joints.push(j0, j1, 0, 0);
    weights.push(w0, w1, 0, 0);
  };

  // Bottom pole
  pushVertex(0, 0, 0, 0, -1, 0, 0.5, 0);

  // Rings
  for (let r = 0; r < rings; r++) {
    const vFrac = (r + 1) / (rings + 1);
    const y = vFrac * height;
    const taper = 0.65 + 0.35 * Math.sin(vFrac * Math.PI);
    const ringR = radius * taper;
    for (let s = 0; s < radialSegs; s++) {
      const theta = (s / radialSegs) * Math.PI * 2;
      const cx = Math.cos(theta);
      const sz = Math.sin(theta);
      pushVertex(ringR * cx, y, ringR * sz, cx, 0, sz, s / radialSegs, vFrac);
    }
  }

  // Top pole
  pushVertex(0, height, 0, 0, 1, 0, 0.5, 1);
  const topPoleIdx = 1 + rings * radialSegs;

  // Bottom cap triangles (CCW from outside looking -Y)
  for (let s = 0; s < radialSegs; s++) {
    const next = (s + 1) % radialSegs;
    indices.push(0, 1 + s, 1 + next);
  }
  // Ring quads
  for (let r = 0; r < rings - 1; r++) {
    const row0 = 1 + r * radialSegs;
    const row1 = 1 + (r + 1) * radialSegs;
    for (let s = 0; s < radialSegs; s++) {
      const next = (s + 1) % radialSegs;
      const a = row0 + s;
      const b = row0 + next;
      const c = row1 + s;
      const d = row1 + next;
      indices.push(a, c, b, b, c, d);
    }
  }
  // Top cap triangles
  const lastRow = 1 + (rings - 1) * radialSegs;
  for (let s = 0; s < radialSegs; s++) {
    const next = (s + 1) % radialSegs;
    indices.push(lastRow + s, topPoleIdx, lastRow + next);
  }

  const posArr = new Float32Array(positions);
  const nrmArr = new Float32Array(normals);
  const uvArr = new Float32Array(uvs);
  const jntArr = new Uint8Array(joints);
  const wgtArr = new Float32Array(weights);
  const idxArr = new Uint16Array(indices);

  // Inverse bind matrices for 5 joints along +Y: joint i has bind world pos (0, jointYs[i], 0)
  const ibmArr = new Float32Array(5 * 16);
  for (let i = 0; i < 5; i++) {
    const base = i * 16;
    ibmArr[base + 0] = 1;
    ibmArr[base + 5] = 1;
    ibmArr[base + 10] = 1;
    ibmArr[base + 13] = -jointYs[i];
    ibmArr[base + 15] = 1;
  }

  // Animation keyframe buffers
  // 1) idle: 5 keyframes over 1.0s (periodic sway on joint 2 and joint 3, 0 root travel)
  const idleTimes = new Float32Array([0, 0.25, 0.5, 0.75, 1.0]);
  const idleRotJ2 = new Float32Array([
    ...axisAngleQuat(0, 0, 1, 0),
    ...axisAngleQuat(0, 0, 1, 0.15),
    ...axisAngleQuat(0, 0, 1, 0),
    ...axisAngleQuat(0, 0, 1, -0.15),
    ...axisAngleQuat(0, 0, 1, 0),
  ]);

  // 2) walk: 5 keyframes over 0.8s (root XZ forward 0->1.2m + sinusoidal bend on joints 1..3)
  const walkTimes = new Float32Array([0, 0.2, 0.4, 0.6, 0.8]);
  const walkRootTrans = new Float32Array([
    0, 0, 0,
    0, 0.03, 0.3,
    0, 0, 0.6,
    0, 0.03, 0.9,
    0, 0, 1.2,
  ]);
  const walkRotJ1 = new Float32Array([
    ...axisAngleQuat(1, 0, 0, 0),
    ...axisAngleQuat(1, 0, 0, 0.22),
    ...axisAngleQuat(1, 0, 0, 0),
    ...axisAngleQuat(1, 0, 0, -0.22),
    ...axisAngleQuat(1, 0, 0, 0),
  ]);
  const walkRotJ3 = new Float32Array([
    ...axisAngleQuat(1, 0, 0, 0),
    ...axisAngleQuat(1, 0, 0, -0.28),
    ...axisAngleQuat(1, 0, 0, 0),
    ...axisAngleQuat(1, 0, 0, 0.28),
    ...axisAngleQuat(1, 0, 0, 0),
  ]);

  // 3) attack: 3 keyframes over 0.5s (one-shot strike forward)
  const attackTimes = new Float32Array([0, 0.25, 0.5]);
  const attackRotJ1 = new Float32Array([
    ...axisAngleQuat(1, 0, 0, 0),
    ...axisAngleQuat(1, 0, 0, 0.55),
    ...axisAngleQuat(1, 0, 0, 0.1),
  ]);

  const buffers = [
    posArr,
    nrmArr,
    uvArr,
    jntArr,
    wgtArr,
    idxArr,
    ibmArr,
    idleTimes,
    idleRotJ2,
    walkTimes,
    walkRootTrans,
    walkRotJ1,
    walkRotJ3,
    attackTimes,
    attackRotJ1,
  ];

  // Compute min/max of positions
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < posArr.length; i += 3) {
    if (posArr[i] < minX) minX = posArr[i];
    if (posArr[i + 1] < minY) minY = posArr[i + 1];
    if (posArr[i + 2] < minZ) minZ = posArr[i + 2];
    if (posArr[i] > maxX) maxX = posArr[i];
    if (posArr[i + 1] > maxY) maxY = posArr[i + 1];
    if (posArr[i + 2] > maxZ) maxZ = posArr[i + 2];
  }

  let offsetCursor = 0;
  const bufferViews = buffers.map((b) => {
    const bv = {
      buffer: 0,
      byteOffset: offsetCursor,
      byteLength: b.byteLength,
    };
    offsetCursor = align4(offsetCursor + b.byteLength);
    return bv;
  });

  const vCount = posArr.length / 3;
  const accessors = [
    { bufferView: 0, componentType: 5126, count: vCount, type: 'VEC3', min: [minX, minY, minZ], max: [maxX, maxY, maxZ] }, // 0 pos
    { bufferView: 1, componentType: 5126, count: vCount, type: 'VEC3' }, // 1 nrm
    { bufferView: 2, componentType: 5126, count: vCount, type: 'VEC2' }, // 2 uv
    { bufferView: 3, componentType: 5121, count: vCount, type: 'VEC4' }, // 3 jnt
    { bufferView: 4, componentType: 5126, count: vCount, type: 'VEC4' }, // 4 wgt
    { bufferView: 5, componentType: 5123, count: idxArr.length, type: 'SCALAR' }, // 5 idx
    { bufferView: 6, componentType: 5126, count: 5, type: 'MAT4' }, // 6 ibm
    { bufferView: 7, componentType: 5126, count: idleTimes.length, type: 'SCALAR', min: [0], max: [1] }, // 7
    { bufferView: 8, componentType: 5126, count: idleTimes.length, type: 'VEC4' }, // 8
    { bufferView: 9, componentType: 5126, count: walkTimes.length, type: 'SCALAR', min: [0], max: [0.8] }, // 9
    { bufferView: 10, componentType: 5126, count: walkTimes.length, type: 'VEC3' }, // 10
    { bufferView: 11, componentType: 5126, count: walkTimes.length, type: 'VEC4' }, // 11
    { bufferView: 12, componentType: 5126, count: walkTimes.length, type: 'VEC4' }, // 12
    { bufferView: 13, componentType: 5126, count: attackTimes.length, type: 'SCALAR', min: [0], max: [0.5] }, // 13
    { bufferView: 14, componentType: 5126, count: attackTimes.length, type: 'VEC4' }, // 14
  ];

  // Nodes: 0 = CapsuleWormMesh, 1..5 = Joint0..Joint4
  const gltfJson = {
    asset: { version: '2.0', generator: 'gerry-self-test-worm' },
    scene: 0,
    scenes: [{ nodes: [0, 1] }],
    nodes: [
      { name: 'CapsuleWorm', mesh: 0, skin: 0 },
      { name: 'joint0_root', translation: [0, 0, 0], children: [2] },
      { name: 'joint1', translation: [0, 0.35, 0], children: [3] },
      { name: 'joint2', translation: [0, 0.35, 0], children: [4] },
      { name: 'joint3', translation: [0, 0.35, 0], children: [5] },
      { name: 'joint4', translation: [0, 0.35, 0] },
    ],
    meshes: [
      {
        name: 'CapsuleWormMesh',
        primitives: [
          {
            attributes: {
              POSITION: 0,
              NORMAL: 1,
              TEXCOORD_0: 2,
              JOINTS_0: 3,
              WEIGHTS_0: 4,
            },
            indices: 5,
            mode: 4,
          },
        ],
      },
    ],
    skins: [
      {
        name: 'WormSkin',
        joints: [1, 2, 3, 4, 5],
        skeleton: 1,
        inverseBindMatrices: 6,
      },
    ],
    animations: [
      {
        name: 'idle',
        samplers: [{ input: 7, output: 8, interpolation: 'LINEAR' }],
        channels: [{ sampler: 0, target: { node: 3, path: 'rotation' } }],
      },
      {
        name: 'walk',
        samplers: [
          { input: 9, output: 10, interpolation: 'LINEAR' },
          { input: 9, output: 11, interpolation: 'LINEAR' },
          { input: 9, output: 12, interpolation: 'LINEAR' },
        ],
        channels: [
          { sampler: 0, target: { node: 1, path: 'translation' } },
          { sampler: 1, target: { node: 2, path: 'rotation' } },
          { sampler: 2, target: { node: 4, path: 'rotation' } },
        ],
      },
      {
        name: 'attack',
        samplers: [{ input: 13, output: 14, interpolation: 'LINEAR' }],
        channels: [{ sampler: 0, target: { node: 2, path: 'rotation' } }],
      },
    ],
    buffers: [{ byteLength: offsetCursor }],
    bufferViews,
    accessors,
  };

  const { glb } = packGlbFromParts(gltfJson, buffers);
  return glb;
}

function makeUnitBoxGeometry(hx = 0.5, hy = 0.5, hz = 0.5) {
  const pos = new Float32Array([
    -hx, -hy, -hz,  hx, -hy, -hz,  hx,  hy, -hz, -hx,  hy, -hz,
    -hx, -hy,  hz,  hx, -hy,  hz,  hx,  hy,  hz, -hx,  hy,  hz,
  ]);
  const idx = new Uint16Array([
    // -Z (outward -Z)
    0, 2, 1, 0, 3, 2,
    // +Z (outward +Z)
    4, 5, 6, 4, 6, 7,
    // -X
    0, 4, 7, 0, 7, 3,
    // +X
    1, 2, 6, 1, 6, 5,
    // -Y
    0, 1, 5, 0, 5, 4,
    // +Y
    3, 7, 6, 3, 6, 2,
  ]);
  return { pos, idx };
}

function makePrismGeometry(sides = 8, radius = 1, height = 4) {
  const verts = [];
  const tris = [];
  const hy = height * 0.5;
  // Bottom center = 0, top center = 1
  verts.push(0, -hy, 0, 0, hy, 0);
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * Math.PI * 2;
    verts.push(Math.cos(a) * radius, -hy, Math.sin(a) * radius);
    verts.push(Math.cos(a) * radius, hy, Math.sin(a) * radius);
  }
  for (let i = 0; i < sides; i++) {
    const next = (i + 1) % sides;
    const b0 = 2 + i * 2;
    const t0 = b0 + 1;
    const b1 = 2 + next * 2;
    const t1 = b1 + 1;
    // Bottom cap (outward -Y)
    tris.push(0, b0, b1);
    // Top cap (outward +Y)
    tris.push(1, t1, t0);
    // Side quad (outward radial)
    tris.push(b0, t0, t1, b0, t1, b1);
  }
  return { pos: new Float32Array(verts), idx: new Uint16Array(tris) };
}

/**
 * Generates a self-contained mixed 3D static collision GLB for `--self-test` & golden tests.
 */
export function buildProceduralCollisionGlb() {
  const box = makeUnitBoxGeometry(1, 1, 1);
  const prism = makePrismGeometry(8, 1.0, 4.0);
  const buffers = [box.pos, box.idx, prism.pos, prism.idx];

  let off = 0;
  const bufferViews = buffers.map((b) => {
    const bv = { buffer: 0, byteOffset: off, byteLength: b.byteLength };
    off = align4(off + b.byteLength);
    return bv;
  });

  const accessors = [
    { bufferView: 0, componentType: 5126, count: 8, type: 'VEC3', min: [-1, -1, -1], max: [1, 1, 1] },
    { bufferView: 1, componentType: 5123, count: box.idx.length, type: 'SCALAR' },
    { bufferView: 2, componentType: 5126, count: prism.pos.length / 3, type: 'VEC3', min: [-1, -2, -1], max: [1, 2, 1] },
    { bufferView: 3, componentType: 5123, count: prism.idx.length, type: 'SCALAR' },
  ];

  const gltfJson = {
    asset: { version: '2.0', generator: 'gerry-self-test-gcol' },
    scene: 0,
    scenes: [{ nodes: [0, 1, 2, 3, 4] }],
    materials: [
      { name: 'GCOL_floor' },
      { name: 'GCOL_pillar' },
      { name: 'GCOL_concrete' },
    ],
    meshes: [
      { name: 'UnitCubeFloor', primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 0 }] },
      { name: 'UnitCubeWall', primitives: [{ attributes: { POSITION: 0 }, indices: 1, material: 2 }] },
      { name: 'OctPrism', primitives: [{ attributes: { POSITION: 2 }, indices: 3, material: 1 }] },
      { name: 'VisualCube', primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] },
    ],
    nodes: [
      {
        name: 'COL_BOX_floor',
        mesh: 0,
        translation: [0, -0.5, 0],
        scale: [20, 0.5, 20],
      },
      {
        name: 'COL_BOX_vault_door',
        mesh: 1,
        translation: [0, 1.5, -6],
        scale: [1.5, 1.5, 0.4],
        extras: {
          gcol: {
            kind: 'box',
            material: 'door',
            group: 'vault_door',
            flags: ['phys', 'acoustic', 'toggle'],
          },
        },
      },
      {
        name: 'COL_HULL_pillar_0',
        mesh: 2,
        translation: [5, 2, 0],
      },
      {
        name: 'COL_TRI_bunker_wall',
        mesh: 1,
        translation: [-5, 1.5, -4],
        rotation: axisAngleQuat(0, 1, 0, Math.PI / 6),
        scale: [3, 1.5, 0.5],
      },
      {
        name: 'Visual_DecorCube',
        mesh: 3,
        translation: [2, 1, 2],
      },
    ],
    buffers: [{ byteLength: off }],
    bufferViews,
    accessors,
  };

  const { glb } = packGlbFromParts(gltfJson, buffers);
  return glb;
}
