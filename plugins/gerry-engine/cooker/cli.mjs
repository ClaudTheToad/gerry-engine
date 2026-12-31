#!/usr/bin/env node
/**
 * `@gerry-engine` Offline Asset Cooker CLI (`tools/asset-cooker/cli.mjs`)
 *
 * Usage (Windows PowerShell 5.1 / Node ^22.22.2 || ^24.15.0 || >=26.0.0):
 *   node tools/asset-cooker/cli.mjs --self-test
 *   node tools/asset-cooker/cli.mjs --inspect-ktx2 <path/to/texture.ktx2> [--root <dir>]
 *   node tools/asset-cooker/cli.mjs --cook-gltf <in.glb> <out.glb> [--root <dir>]
 *   node tools/asset-cooker/cli.mjs --cook-ktx2 <in.png> <out.ktx2> [--mode uastc|etc1s] [--colorspace srgb|linear] [--normal-map] [--root <dir>]
 *   node tools/asset-cooker/cli.mjs --cook-collision <in.glb|in.tmj|in.ldtk> <out.gcol> [--dim 2|3] [--profile desktop|mobile] [--ppm <n>] [--ldtk-map <spec>] [--materials <path>] [--check] [--root <dir>]
 *   node tools/asset-cooker/cli.mjs --cook-vat <in.glb> <outDir>/<name> --clips <spec> [--fps <n|clip=n>] [--max-verts <n>] [--budget desktop|mobile] [--normals oct8|none] [--precision f16|f32] [--supercompression zstd|none] [--root-motion strip-xz|strip-xyz|keep] [--event <clip:name@phase>] [--lod-mesh <lod1.glb>] [--emit-rust <path>] [--force-loop] [--json-only] [--check] [--root <dir>]
 *   node tools/asset-cooker/cli.mjs --inspect-vat <name.vat.json> [--root <dir>]
 */
import { spawnSync } from 'node:child_process';
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';
import { cookCollision, inspectGcolBuffer } from './gcol/index.mjs';
import { parseGlb } from './gltf/read-glb.mjs';
import {
  buildProceduralCapsuleWormGlb,
  buildProceduralCollisionGlb,
} from './gltf/synth-fixtures.mjs';
import { cookVat, inspectVatFile } from './vat/bake.mjs';
import { evaluateVatAnimationClips } from './vat/eval.mjs';
import { decodeF16 } from './vat/f16.mjs';
import { cookSceneBundleFile } from './bundle/cook-bundle.mjs';
import { GSCNB_ALIGNMENT, GSCNB_SCHEMA, unpackSceneBundle } from './bundle/scene-bundle.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
function resolveMeshoptimizerPath() {
  try {
    if (typeof import.meta.resolve === 'function') {
      const resolvedUrl = import.meta.resolve('meshoptimizer');
      if (resolvedUrl && resolvedUrl.startsWith('file:')) {
        return fileURLToPath(resolvedUrl);
      }
    }
  } catch {
    // try next resolver
  }
  const reqCandidates = [];
  try {
    reqCandidates.push(createRequire(import.meta.url));
  } catch {
    // ignore
  }
  let cur = resolve(process.cwd());
  while (true) {
    for (const rel of [
      'package.json',
      'node_modules/@gerry-engine/renderer-webgpu/package.json',
      'node_modules/meshoptimizer/package.json',
    ]) {
      const p = resolve(cur, rel);
      if (existsSync(p)) {
        try {
          reqCandidates.push(createRequire(p));
        } catch {
          // ignore
        }
      }
    }
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  const monoRendererPkg = resolve(__dirname, '../../../packages/renderer-webgpu/package.json');
  if (existsSync(monoRendererPkg)) {
    try {
      reqCandidates.push(createRequire(monoRendererPkg));
    } catch {
      // ignore
    }
  }
  for (const req of reqCandidates) {
    try {
      return req.resolve('meshoptimizer');
    } catch {
      // try next candidate
    }
  }
  throw new Error(
    "Could not resolve 'meshoptimizer'. Install '@gerry-engine/renderer-webgpu' or 'meshoptimizer' in your project.",
  );
}

const KTX2_MAGIC = new Uint8Array([
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const VALID_KTX2_MODES = new Set(['uastc', 'etc1s']);
const VALID_COLORSPACES = new Set(['srgb', 'linear']);
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

export function printHelp() {
  console.log(`@gerry-engine Offline Asset Cooker CLI

Usage:
  node tools/asset-cooker/cli.mjs --help
  node tools/asset-cooker/cli.mjs --self-test [--json] [--timing]
  node tools/asset-cooker/cli.mjs --inspect-ktx2 <path/to/texture.ktx2> [--root <dir>] [--json] [--timing]
  node tools/asset-cooker/cli.mjs --cook-ktx2 <in.png> <out.ktx2> [--mode uastc|etc1s] [--colorspace srgb|linear] [--normal-map] [--root <dir>]
  node tools/asset-cooker/cli.mjs --cook-gltf <in.glb> <out.glb> [--root <dir>]
  node tools/asset-cooker/cli.mjs --cook-mesh <in.glb> <out.glb> [--lods 1.0,0.5,0.25] [--specular-aa] [--check] [--root <dir>] [--json] [--timing]
  node tools/asset-cooker/cli.mjs --cook-collision <in.glb|in.tmj|in.ldtk> <out.gcol> [--dim 2|3] [--profile desktop|mobile] [--ppm <n>] [--ldtk-map <spec>] [--materials <path>] [--collision-layer <name>] [--check] [--root <dir>] [--json] [--timing]
  node tools/asset-cooker/cli.mjs --cook-vat <in.glb> <outDir>/<name> --clips <spec> [--fps <n|clip=n>] [--max-verts <n>] [--budget desktop|mobile] [--normals oct8|none] [--precision f16|f32] [--supercompression zstd|none] [--root-motion strip-xz|strip-xyz|keep] [--event <clip:name@phase>] [--lod-mesh <lod1.glb>] [--emit-rust <path>] [--force-loop] [--json-only] [--check] [--root <dir>] [--json] [--timing]
  node tools/asset-cooker/cli.mjs --inspect-vat <name.vat.json> [--root <dir>] [--json] [--timing]
  node tools/asset-cooker/cli.mjs --cook-bundle <scene.gscene.json> --out <out.gscnb> [--check] [--root <dir>] [--json] [--timing]`);
}

function normalizeForComparison(filePath) {
  return process.platform === 'win32' ? filePath.toLowerCase() : filePath;
}

function resolveCanonicalPath(targetPath) {
  let current = resolve(targetPath);
  const tail = [];
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) {
      return resolve(targetPath);
    }
    tail.unshift(basename(current));
    current = parent;
  }
  const realBase = realpathSync(current);
  return tail.length === 0 ? realBase : resolve(realBase, ...tail);
}

function isPathWithinRoot(candidatePath, rootDir) {
  const canonicalRoot = resolveCanonicalPath(rootDir);
  const canonicalCandidate = resolveCanonicalPath(candidatePath);
  const normRoot = normalizeForComparison(canonicalRoot);
  const normCandidate = normalizeForComparison(canonicalCandidate);
  const rootPrefix = normRoot.endsWith(sep) ? normRoot : `${normRoot}${sep}`;
  return normCandidate === normRoot || normCandidate.startsWith(rootPrefix);
}

export function validateSafePathArg(label, rawPath, mustExist, rootDir) {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new Error(`Missing required ${label} path.`);
  }
  if (CONTROL_CHAR_RE.test(rawPath)) {
    throw new Error(`Refusing ${label} containing NUL or ASCII control characters.`);
  }
  if (rawPath.startsWith('-')) {
    throw new Error(`Refusing ${label} starting with '-' (potential flag injection): ${rawPath}`);
  }
  const absPath = resolve(rawPath);
  if (rootDir !== undefined && rootDir !== null) {
    if (typeof rootDir !== 'string' || rootDir.length === 0 || CONTROL_CHAR_RE.test(rootDir)) {
      throw new Error('Invalid --root directory path.');
    }
    if (!isPathWithinRoot(absPath, rootDir)) {
      throw new Error(
        `Refusing ${label} outside allowed --root boundary (${resolve(rootDir)}): ${absPath}`,
      );
    }
  }
  if (mustExist) {
    if (!existsSync(absPath)) {
      throw new Error(`${label} file not found: ${absPath}`);
    }
    if (!statSync(absPath).isFile()) {
      throw new Error(`${label} path must be a regular file, not a directory: ${absPath}`);
    }
  } else if (existsSync(absPath) && statSync(absPath).isDirectory()) {
    throw new Error(`${label} path must be a file path, not an existing directory: ${absPath}`);
  }
  return absPath;
}

export function assertDistinctInOutPaths(inFile, outFile) {
  const canonIn = normalizeForComparison(resolveCanonicalPath(inFile));
  const canonOut = normalizeForComparison(resolveCanonicalPath(outFile));
  if (canonIn === canonOut) {
    throw new Error(`Refusing in-place overwrite: input and output refer to the same file (${inFile}).`);
  }
}

export function inspectKtx2File(filePath) {
  const fd = openSync(filePath, 'r');
  let fileBytes = 0;
  const header = new Uint8Array(80);
  let bytesRead = 0;
  try {
    fileBytes = fstatSync(fd).size;
    if (fileBytes < 80) {
      throw new Error(`File too small to be KTX2 (${fileBytes} B)`);
    }
    bytesRead = readSync(fd, header, 0, 80, 0);
  } finally {
    closeSync(fd);
  }

  if (bytesRead < 80) {
    throw new Error(`Short read while inspecting KTX2 header (${bytesRead} B)`);
  }
  for (let i = 0; i < 12; i++) {
    if (header[i] !== KTX2_MAGIC[i]) {
      throw new Error(`Invalid KTX2 identifier in ${filePath}`);
    }
  }
  const dv = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const typeSize = dv.getUint32(16, true);
  const width = dv.getUint32(20, true);
  const height = dv.getUint32(24, true);
  const layers = dv.getUint32(32, true);
  const faces = dv.getUint32(36, true);
  const mipLevels = dv.getUint32(40, true);
  const scheme = dv.getUint32(44, true);

  if (typeSize === 0) {
    throw new Error(`Invalid KTX2 typeSize (0) in ${filePath}`);
  }
  if (width === 0) {
    throw new Error(`Invalid KTX2 pixelWidth (0) in ${filePath}`);
  }
  if (faces !== 1 && faces !== 6) {
    throw new Error(`Invalid KTX2 faceCount (${faces}; expected 1 or 6) in ${filePath}`);
  }
  const minBytesForLevels = 80 + Math.max(1, mipLevels) * 24;
  if (fileBytes < minBytesForLevels) {
    throw new Error(
      `KTX2 file truncated before end of level index table (${fileBytes} B < ${minBytesForLevels} B) in ${filePath}`,
    );
  }

  const schemeNames = ['NONE', 'BASIS_LZ (ETC1S)', 'ZSTANDARD (UASTC+Zstd)', 'ZLIB'];
  return {
    width,
    height,
    layers,
    faces,
    mipLevels,
    supercompression: schemeNames[scheme] ?? `UNKNOWN(${scheme})`,
    fileBytes,
  };
}

async function runMeshoptCheck() {
  const meshoptPath = resolveMeshoptimizerPath();
  const { MeshoptEncoder, MeshoptDecoder, MeshoptSimplifier } = await import(
    pathToFileURL(meshoptPath).href
  );
  await Promise.all([
    MeshoptEncoder.ready,
    MeshoptDecoder.ready,
    MeshoptSimplifier.ready,
  ]);

  const rings = 16;
  const segs = 32;
  const vCount = (rings + 1) * (segs + 1);
  const positions = new Float32Array(vCount * 3);
  const quantized16B = new Uint8Array(vCount * 16);
  const qView = new Int16Array(quantized16B.buffer);

  let v = 0;
  for (let r = 0; r <= rings; r++) {
    const phi = (r / rings) * Math.PI;
    for (let s = 0; s <= segs; s++) {
      const theta = (s / segs) * Math.PI * 2;
      const x = Math.sin(phi) * Math.cos(theta);
      const y = Math.cos(phi);
      const z = Math.sin(phi) * Math.sin(theta);
      positions[v * 3] = x;
      positions[v * 3 + 1] = y;
      positions[v * 3 + 2] = z;

      const q8 = v * 8;
      qView[q8] = Math.round(x * 32767);
      qView[q8 + 1] = Math.round(y * 32767);
      qView[q8 + 2] = Math.round(z * 32767);
      qView[q8 + 3] = 32767;
      v++;
    }
  }

  const indices = [];
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segs; s++) {
      const a = r * (segs + 1) + s;
      const b = a + segs + 1;
      indices.push(a, b, a + 1, b, b + 1, a + 1);
    }
  }
  const reordered = new Uint32Array(indices);
  const [remap, uniqueVCount] = MeshoptEncoder.reorderMesh(reordered, true, true);
  const remappedQuant16B = new Uint8Array(uniqueVCount * 16);
  const remappedPositions = new Float32Array(uniqueVCount * 3);
  for (let i = 0; i < vCount; i++) {
    const dst = remap[i];
    if (dst < uniqueVCount) {
      remappedQuant16B.set(quantized16B.subarray(i * 16, i * 16 + 16), dst * 16);
      remappedPositions[dst * 3] = positions[i * 3];
      remappedPositions[dst * 3 + 1] = positions[i * 3 + 1];
      remappedPositions[dst * 3 + 2] = positions[i * 3 + 2];
    }
  }
  const encVerts = MeshoptEncoder.encodeVertexBuffer(remappedQuant16B, uniqueVCount, 16);
  const encIdx = MeshoptEncoder.encodeIndexBuffer(
    new Uint8Array(reordered.buffer, reordered.byteOffset, reordered.byteLength),
    reordered.length,
    4,
  );

  const decVerts = new Uint8Array(uniqueVCount * 16);
  MeshoptDecoder.decodeVertexBuffer(decVerts, uniqueVCount, 16, encVerts);

  for (let i = 0; i < remappedQuant16B.length; i++) {
    if (decVerts[i] !== remappedQuant16B[i]) {
      throw new Error(`Meshopt vertex roundtrip mismatch at byte ${i}`);
    }
  }

  const decIdxBytes = new Uint8Array(reordered.length * 4);
  MeshoptDecoder.decodeIndexBuffer(decIdxBytes, reordered.length, 4, encIdx);
  const decIndices = new Uint32Array(
    decIdxBytes.buffer,
    decIdxBytes.byteOffset,
    reordered.length,
  );
  const canonicalTri = (arr, base) => {
    const a = arr[base];
    const b = arr[base + 1];
    const c = arr[base + 2];
    if (a <= b && a <= c) return [a, b, c];
    if (b <= a && b <= c) return [b, c, a];
    return [c, a, b];
  };
  for (let t = 0; t < reordered.length; t += 3) {
    const [ea, eb, ec] = canonicalTri(reordered, t);
    const [da, db, dc] = canonicalTri(decIndices, t);
    if (ea !== da || eb !== db || ec !== dc) {
      throw new Error(`Meshopt index roundtrip triangle mismatch at tri ${t / 3}`);
    }
  }

  const targetLod1 = Math.min(
    reordered.length,
    Math.max(12, Math.floor((reordered.length * 0.5) / 3) * 3),
  );
  const [lod1Indices, lod1Err] = MeshoptSimplifier.simplify(
    reordered,
    remappedPositions,
    3,
    targetLod1,
    0.05,
  );

  const rawBytes = uniqueVCount * 32 + reordered.byteLength;
  const cookedBytes = encVerts.byteLength + encIdx.byteLength;
  return {
    vertices: uniqueVCount,
    lod0Triangles: reordered.length / 3,
    lod1Triangles: lod1Indices.length / 3,
    lod1RelativeError: Number(lod1Err.toFixed(5)),
    rawFloatBytes: rawBytes,
    cookedMeshoptBytes: cookedBytes,
    compressionRatio: Number((rawBytes / cookedBytes).toFixed(2)),
  };
}

async function runGcolSelfTest(tmpDir) {
  const glbBytes = buildProceduralCollisionGlb();
  const inGlb = join(tmpDir, 'selftest_scene.glb');
  const outGcol = join(tmpDir, 'selftest_scene.gcol');
  writeFileSync(inGlb, glbBytes);

  const res = await cookCollision(inGlb, outGcol, { dim: 3, profile: 'desktop' });
  await cookCollision(inGlb, outGcol, { dim: 3, profile: 'desktop', check: true });
  const parsed = inspectGcolBuffer(readFileSync(outGcol));
  if (parsed.shapeCount !== 4) {
    throw new Error(`GCOL self-test expected 4 shapes, got ${parsed.shapeCount}`);
  }
  return {
    status: 'ok',
    shapes: res.manifest.counts.shapes,
    boxes: res.manifest.counts.boxes,
    hulls: res.manifest.counts.hulls,
    trimeshes: res.manifest.counts.trimeshes,
    tris: res.manifest.counts.tris,
    totalBytes: res.manifest.totalBytes,
    hash: res.manifest.hash,
  };
}

async function runVatSelfTest(tmpDir) {
  const wormBytes = buildProceduralCapsuleWormGlb();
  if (wormBytes.byteLength >= 30_000) {
    throw new Error(`Procedural worm GLB (${wormBytes.byteLength} B) exceeds 30 KB limit`);
  }
  const inGlb = join(tmpDir, 'worm.glb');
  const outPrefix = join(tmpDir, 'worm_cooked');
  writeFileSync(inGlb, wormBytes);

  const scMode = typeof zlib.zstdCompressSync === 'function' ? 'zstd' : 'none';
  const vatRes = await cookVat(inGlb, outPrefix, {
    clips: 'idle:loop,walk:loop,attack:once',
    fps: '30',
    budget: 'desktop',
    normals: 'oct8',
    precision: 'f16',
    supercompression: scMode,
    rootMotion: 'strip-xz',
  });
  await cookVat(inGlb, outPrefix, {
    clips: 'idle:loop,walk:loop,attack:once',
    fps: '30',
    budget: 'desktop',
    normals: 'oct8',
    precision: 'f16',
    supercompression: scMode,
    rootMotion: 'strip-xz',
    check: true,
  });
  const inspected = await inspectVatFile(vatRes.jsonPath);

  // Verify decompressed KTX2 + mesh.glb positions on disk vs float64 LBS reference <= 0.6 mm
  const posKtx2 = readFileSync(`${outPrefix}.vat.pos.ktx2`);
  const ktxDv = new DataView(posKtx2.buffer, posKtx2.byteOffset, posKtx2.byteLength);
  const lvlOff = Number(ktxDv.getBigUint64(80, true));
  const lvlLen = Number(ktxDv.getBigUint64(88, true));
  const scheme = ktxDv.getUint32(44, true);
  const rawSlice = posKtx2.subarray(lvlOff, lvlOff + lvlLen);
  const decodedPayload =
    scheme === 2 ? new Uint8Array(zlib.zstdDecompressSync(rawSlice)) : rawSlice;
  const f16U16 = new Uint16Array(
    decodedPayload.buffer,
    decodedPayload.byteOffset,
    decodedPayload.byteLength / 2,
  );

  const cookedMeshGlb = await parseGlb(readFileSync(`${outPrefix}.mesh.glb`));
  const diskBindPos = cookedMeshGlb.meshes[0].primitives[0].positions;
  const parsedIn = await parseGlb(wormBytes);
  const meshNodeIdx = parsedIn.nodes.findIndex((n) => n.skin !== null);
  const skin = parsedIn.skins[parsedIn.nodes[meshNodeIdx].skin];
  const { loadMeshoptimizer } = await import('./gltf/read-glb.mjs');
  const { MeshoptEncoder } = await loadMeshoptimizer();
  const inPrim = parsedIn.meshes[parsedIn.nodes[meshNodeIdx].mesh].primitives[0];
  const reIdx = new Uint32Array(inPrim.indices);
  const [remap, uniqueV] = MeshoptEncoder.reorderMesh(reIdx, true, true);
  const dstToSrc = new Uint32Array(uniqueV);
  for (let s = 0; s < inPrim.vertexCount; s++) {
    if (remap[s] < uniqueV) dstToSrc[remap[s]] = s;
  }
  const ordPos = new Float64Array(uniqueV * 3);
  const ordNrm = new Float64Array(uniqueV * 3);
  const ordJnt = new Uint32Array(uniqueV * 4);
  const ordWgt = new Float64Array(uniqueV * 4);
  for (let d = 0; d < uniqueV; d++) {
    const s = dstToSrc[d];
    ordPos.set(inPrim.positions.subarray(s * 3, s * 3 + 3), d * 3);
    ordNrm.set(inPrim.normals.subarray(s * 3, s * 3 + 3), d * 3);
    ordJnt.set(inPrim.joints.subarray(s * 4, s * 4 + 4), d * 4);
    ordWgt.set(inPrim.weights.subarray(s * 4, s * 4 + 4), d * 4);
  }
  const evalRef = evaluateVatAnimationClips({
    glb: parsedIn,
    meshNodeIndex: meshNodeIdx,
    skin,
    orderedBindPositions: ordPos,
    orderedBindNormals: ordNrm,
    orderedJoints: ordJnt,
    orderedWeights: ordWgt,
    dequantisedBindPos: new Float32Array(diskBindPos),
    clipsSpec: [
      { name: 'idle', loop: true, hold: false },
      { name: 'walk', loop: true, hold: false },
      { name: 'attack', loop: false, hold: false },
    ],
    fpsMap: new Map(),
    defaultFps: 30,
    rootMotionMode: 'strip-xz',
    eventsByClip: new Map(),
    forceLoop: false,
  });

  const V = vatRes.manifest.mesh.vertexCount;
  const totalFrames = evalRef.totalFrames;
  let maxErrMm = 0;
  for (let f = 0; f < totalFrames; f++) {
    const refDeltas = evalRef.allPosDeltas[f];
    for (let v = 0; v < V; v++) {
      const texelIdx = (f * V + v) * 4;
      const dx = decodeF16(f16U16[texelIdx + 0]);
      const dy = decodeF16(f16U16[texelIdx + 1]);
      const dz = decodeF16(f16U16[texelIdx + 2]);
      const gx = diskBindPos[v * 3 + 0] + dx;
      const gy = diskBindPos[v * 3 + 1] + dy;
      const gz = diskBindPos[v * 3 + 2] + dz;
      const rx = diskBindPos[v * 3 + 0] + refDeltas[v * 3 + 0];
      const ry = diskBindPos[v * 3 + 1] + refDeltas[v * 3 + 1];
      const rz = diskBindPos[v * 3 + 2] + refDeltas[v * 3 + 2];
      const errMm = Math.hypot(gx - rx, gy - ry, gz - rz) * 1000;
      if (errMm > maxErrMm) maxErrMm = errMm;
    }
  }
  if (maxErrMm > 0.6) {
    throw new Error(`VAT self-test max error ${maxErrMm.toFixed(4)} mm > 0.6 mm`);
  }

  return {
    status: 'ok',
    fixtureBytes: wormBytes.byteLength,
    vertexCount: inspected.mesh.vertexCount,
    clips: inspected.clips.length,
    totalFrames,
    cullRadius: inspected.mesh.cullRadius,
    clipTableHash: inspected.clipTableHash,
    supercompression: scMode,
    maxRoundtripErrorMm: Number(maxErrMm.toFixed(4)),
  };
}

async function runBundleSelfTest(tmpDir) {
  const bundleDir = join(tmpDir, 'bundle-selftest');
  const meshDir = join(bundleDir, 'assets');
  mkdirSync(meshDir, { recursive: true });

  // Odd-length & Float32/Uint32 binary buffers verify 16-byte alignment padding
  const f32Payload = new Float32Array([1.5, -2.25, 3.75, 4.125]);
  const f32File = join(meshDir, 'weights.bin');
  writeFileSync(f32File, new Uint8Array(f32Payload.buffer));

  const glbStub = join(meshDir, 'props.glb');
  writeFileSync(glbStub, new Uint8Array([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00, 0x0d]));

  const gcolStub = join(meshDir, 'arena.gcol');
  writeFileSync(gcolStub, new Uint8Array([0x47, 0x43, 0x4f, 0x4c, 0x01, 0x00, 0x00, 0x00]));

  const scenePath = join(bundleDir, 'scene.gscene.json');
  writeFileSync(
    scenePath,
    JSON.stringify({
      schema: 'gerry.scene/1',
      dim: 3,
      collision: { gcol: './assets/arena.gcol' },
      staticChunks: [{ id: 'c0', url: '/assets/props.glb#ChunkFloor' }],
      assets: {
        shapes: {
          crateA: { mesh: 'assets/props.glb#CrateA' },
          crateB: { mesh: '/assets/props.glb#CrateB' },
          weights: { mesh: 'assets/weights.bin' },
        },
      },
    }),
  );

  const outBundlePath = join(bundleDir, 'scene.gscnb');
  const cooked = cookSceneBundleFile(scenePath, outBundlePath, { rootDir: bundleDir });
  const rawBuf = readFileSync(outBundlePath);
  const unpacked = unpackSceneBundle(rawBuf);

  if (unpacked.schema !== GSCNB_SCHEMA) {
    throw new Error(`Bundle self-test schema mismatch: ${unpacked.schema}`);
  }
  if (unpacked.entries.length !== 4) {
    throw new Error(`Bundle self-test expected 4 deduplicated entries, got ${unpacked.entries.length}`);
  }
  for (const entry of unpacked.entries) {
    if ((entry.dataOffset % GSCNB_ALIGNMENT) !== 0) {
      throw new Error(`Bundle self-test alignment failure on ${entry.path}: ${entry.dataOffset}`);
    }
  }
  const f32View = unpacked.getFloat32View('assets/weights.bin');
  if (f32View.length !== 4 || f32View[0] !== 1.5 || f32View[3] !== 4.125) {
    throw new Error('Bundle self-test Float32Array zero-copy slice mismatch.');
  }

  // Verify path traversal escaping --root is rejected cleanly
  const badScenePath = join(bundleDir, 'bad-traversal.gscene.json');
  writeFileSync(
    badScenePath,
    JSON.stringify({
      schema: 'gerry.scene/1',
      collision: { gcol: '../../outside.gcol' },
    }),
  );
  let rejectedTraversal = false;
  try {
    cookSceneBundleFile(badScenePath, join(bundleDir, 'bad.gscnb'), { rootDir: bundleDir });
  } catch (err) {
    if (/traversal|outside root/i.test(err instanceof Error ? err.message : String(err))) {
      rejectedTraversal = true;
    }
  }
  if (!rejectedTraversal) {
    throw new Error('Bundle self-test failed to reject path traversal outside --root.');
  }

  return {
    status: 'ok',
    schema: cooked.schema,
    entryCount: cooked.entryCount,
    deduplicatedRefs: cooked.deduplicatedRefs,
    totalBytes: cooked.totalBytes,
    fnv1a64Hex: cooked.fnv1a64Hex,
  };
}

export async function runMeshoptSelfTest(options = {}) {
  const meshopt = await runMeshoptCheck();
  const tmpDir = mkdtempSync(join(tmpdir(), 'gerry-cooker-selftest-'));
  try {
    const gcol = await runGcolSelfTest(tmpDir);
    const vat = await runVatSelfTest(tmpDir);
    const bundle = await runBundleSelfTest(tmpDir);
    const summary = {
      status: 'ok',
      ...meshopt,
      gcol,
      vat,
      bundle,
    };
    if (!options.silent) {
      console.log(JSON.stringify(summary, null, 2));
    }
    return summary;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/**
 * Builds deterministic Khronos `toktx` CLI arguments.
 *
 * NOTE on `--normal-map`: Three.js `MeshStandardNodeMaterial.normalMap` samples standard 3-channel
 * tangent-space RGB (`normal.xyz * 2 - 1`), NOT 2-channel swizzled `rrrg` (`--normal_mode`).
 */
export function buildToktxArgs(inFile, outFile, options = {}) {
  const mode = options.mode ?? 'uastc';
  const normalMap = Boolean(options.normalMap);
  const colorspace = options.colorspace ?? (normalMap ? 'linear' : 'srgb');

  if (!VALID_KTX2_MODES.has(mode)) {
    throw new Error(`Invalid --mode '${mode}'. Allowed values: uastc, etc1s.`);
  }
  if (!VALID_COLORSPACES.has(colorspace)) {
    throw new Error(`Invalid --colorspace '${colorspace}'. Allowed values: srgb, linear.`);
  }
  if (normalMap && colorspace !== 'linear') {
    throw new Error('--normal-map requires --colorspace linear.');
  }

  const args =
    mode === 'etc1s'
      ? ['--t2', '--genmipmap', '--bcmp', '--clevel', '4', '--qlevel', '192']
      : ['--t2', '--genmipmap', '--uastc', '3', '--zcmp', '18'];

  args.push('--assign_oetf', colorspace);
  if (normalMap) {
    args.push('--normalize');
    if (mode === 'uastc') {
      args.push('--uastc_rdo_l', '0');
    }
  }
  args.push(outFile, inFile);
  return args;
}

export function buildGltfpackArgs(inFile, outFile) {
  return ['-i', inFile, '-o', outFile, '-cc', '-kn', '-km'];
}

export function cookKtx2External(inFileRaw, outFileRaw, options = {}) {
  const inFile = validateSafePathArg('input', inFileRaw, true, options.root);
  const outFile = validateSafePathArg('output', outFileRaw, false, options.root);
  assertDistinctInOutPaths(inFile, outFile);

  const args = buildToktxArgs(inFile, outFile, options);
  mkdirSync(dirname(outFile), { recursive: true });

  const spawn = options.spawnSync ?? spawnSync;
  const usePipe = Boolean(options.json || options.silent);
  const res = spawn('toktx', args, usePipe ? { stdio: 'pipe', encoding: 'utf8' } : { stdio: 'inherit' });
  if (res.error) {
    const msg = `External 'toktx' binary not found on PATH. Command specification: toktx ${args.join(' ')}`;
    if (options.json) {
      throw new Error(msg);
    }
    console.error(`[asset-cooker] ${msg}`);
    process.exitCode = 1;
    return null;
  }
  if (res.signal) {
    const msg = `External 'toktx' terminated by signal ${res.signal}.`;
    if (options.json) {
      throw new Error(msg);
    }
    console.error(`[asset-cooker] ${msg}`);
    process.exitCode = 1;
    return null;
  }
  const code = res.status ?? 1;
  if (code !== 0) {
    const detail = usePipe && res.stderr ? `: ${String(res.stderr).trim()}` : '';
    const msg = `External 'toktx' failed with exit code ${code}${detail}`;
    if (options.json) {
      throw new Error(msg);
    }
    process.exitCode = code;
    return null;
  }
  process.exitCode = 0;
  return {
    status: 'ok',
    inPath: inFile,
    outPath: outFile,
    mode: options.mode ?? 'uastc',
    colorspace: options.colorspace ?? (options.normalMap ? 'linear' : 'srgb'),
    normalMap: Boolean(options.normalMap),
  };
}

export function cookGltfExternal(inFileRaw, outFileRaw, options = {}) {
  const inFile = validateSafePathArg('input', inFileRaw, true, options.root);
  const outFile = validateSafePathArg('output', outFileRaw, false, options.root);
  assertDistinctInOutPaths(inFile, outFile);
  mkdirSync(dirname(outFile), { recursive: true });

  const args = buildGltfpackArgs(inFile, outFile);
  const spawn = options.spawnSync ?? spawnSync;
  const usePipe = Boolean(options.json || options.silent);
  const res = spawn('gltfpack', args, usePipe ? { stdio: 'pipe', encoding: 'utf8' } : { stdio: 'inherit' });
  if (res.error) {
    const msg = `External 'gltfpack' binary not found on PATH. Command specification: gltfpack ${args.join(' ')}`;
    if (options.json) {
      throw new Error(msg);
    }
    console.error(`[asset-cooker] ${msg}`);
    process.exitCode = 1;
    return null;
  }
  if (res.signal) {
    const msg = `External 'gltfpack' terminated by signal ${res.signal}.`;
    if (options.json) {
      throw new Error(msg);
    }
    console.error(`[asset-cooker] ${msg}`);
    process.exitCode = 1;
    return null;
  }
  const code = res.status ?? 1;
  if (code !== 0) {
    const detail = usePipe && res.stderr ? `: ${String(res.stderr).trim()}` : '';
    const msg = `External 'gltfpack' failed with exit code ${code}${detail}`;
    if (options.json) {
      throw new Error(msg);
    }
    process.exitCode = code;
    return null;
  }
  process.exitCode = 0;
  return {
    status: 'ok',
    inPath: inFile,
    outPath: outFile,
  };
}

export function parseCliArgs(argv) {
  let command = null;
  const positionals = [];
  let mode;
  let colorspace;
  let root;
  let normalMap = false;

  // GCOL flags
  let dim;
  let profile;
  let ppm;
  let ldtkMap;
  let materials;
  let collisionLayer;
  let check = false;

  // VAT flags
  let clips;
  let fps;
  let maxVerts;
  let budget;
  let normals;
  let precision;
  let supercompression;
  let rootMotion;
  const events = [];
  let lodMesh;
  let emitRust;
  let forceLoop = false;
  let jsonOnly = false;

  let usedGcolFlags = false;
  let usedVatFlags = false;
  let usedMeshFlags = false;
  let lods;
  let specularAa = false;
  let out;
  let json = false;
  let timing = false;

  const setCommand = (next) => {
    if (command !== null && command !== next) {
      throw new Error(`Conflicting commands '${command}' and '${next}'.`);
    }
    command = next;
  };

  let startIndex = 0;
  while (startIndex < argv.length && argv[startIndex] === '--') {
    startIndex += 1;
  }

  let parsingOptions = true;
  let i = startIndex;

  const readOptValue = (flag, inlineVal) => {
    let val = inlineVal;
    if (val === undefined) {
      val = argv[++i];
      if (!val || val.startsWith('-')) {
        throw new Error(`Missing value after ${flag}.`);
      }
    } else if (val.length === 0) {
      throw new Error(`Missing value after ${flag}=.`);
    }
    return val;
  };

  const setUnique = (current, next, flag) => {
    if (current !== undefined && current !== next) {
      throw new Error(`Conflicting duplicate ${flag} values '${current}' and '${next}'.`);
    }
    return next;
  };

  for (; i < argv.length; i++) {
    const arg = argv[i];
    if (parsingOptions && arg === '--') {
      parsingOptions = false;
      continue;
    }
    if (!parsingOptions) {
      positionals.push(arg);
      continue;
    }

    const eqIdx = arg.indexOf('=');
    const flagName = eqIdx !== -1 && arg.startsWith('--') ? arg.slice(0, eqIdx) : arg;
    const inlineVal = eqIdx !== -1 && arg.startsWith('--') ? arg.slice(eqIdx + 1) : undefined;

    if (arg === '--help' || arg === '-h') {
      setCommand('help');
    } else if (arg === '--self-test') {
      setCommand('self-test');
    } else if (arg === '--inspect-ktx2') {
      setCommand('inspect-ktx2');
    } else if (arg === '--cook-ktx2') {
      setCommand('cook-ktx2');
    } else if (arg === '--cook-gltf') {
      setCommand('cook-gltf');
    } else if (arg === '--cook-mesh') {
      setCommand('cook-mesh');
    } else if (arg === '--cook-collision') {
      setCommand('cook-collision');
    } else if (arg === '--cook-vat') {
      setCommand('cook-vat');
    } else if (arg === '--inspect-vat') {
      setCommand('inspect-vat');
    } else if (arg === '--cook-bundle') {
      setCommand('cook-bundle');
    } else if (flagName === '--out') {
      out = setUnique(out, readOptValue('--out', inlineVal), '--out');
    } else if (flagName === '--mode') {
      const val = inlineVal !== undefined ? inlineVal : argv[++i];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing value after --mode. Allowed values: uastc, etc1s.');
      }
      mode = setUnique(mode, val, '--mode');
    } else if (flagName === '--colorspace') {
      const val = inlineVal !== undefined ? inlineVal : argv[++i];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing value after --colorspace. Allowed values: srgb, linear.');
      }
      colorspace = setUnique(colorspace, val, '--colorspace');
    } else if (flagName === '--root') {
      const val = inlineVal !== undefined ? inlineVal : argv[++i];
      if (!val || val.startsWith('-')) {
        throw new Error(
          inlineVal !== undefined ? 'Missing directory path after --root=.' : 'Missing directory path after --root.',
        );
      }
      root = setUnique(root, val, '--root');
    } else if (arg === '--normal-map') {
      normalMap = true;
    } else if (flagName === '--dim') {
      usedGcolFlags = true;
      const val = readOptValue('--dim', inlineVal);
      if (val !== '2' && val !== '3') {
        throw new Error(`Invalid --dim '${val}'. Allowed values: 2, 3.`);
      }
      dim = setUnique(dim, Number(val), '--dim');
    } else if (flagName === '--profile') {
      usedGcolFlags = true;
      const val = readOptValue('--profile', inlineVal);
      if (val !== 'desktop' && val !== 'mobile') {
        throw new Error(`Invalid --profile '${val}'. Allowed values: desktop, mobile.`);
      }
      profile = setUnique(profile, val, '--profile');
    } else if (flagName === '--ppm') {
      usedGcolFlags = true;
      const val = readOptValue('--ppm', inlineVal);
      const num = Number(val);
      if (!Number.isFinite(num) || num <= 0) {
        throw new Error(`Invalid --ppm '${val}'; must be a positive finite number.`);
      }
      ppm = setUnique(ppm, num, '--ppm');
    } else if (flagName === '--ldtk-map') {
      usedGcolFlags = true;
      ldtkMap = setUnique(ldtkMap, readOptValue('--ldtk-map', inlineVal), '--ldtk-map');
    } else if (flagName === '--materials') {
      usedGcolFlags = true;
      materials = setUnique(materials, readOptValue('--materials', inlineVal), '--materials');
    } else if (flagName === '--collision-layer') {
      usedGcolFlags = true;
      collisionLayer = setUnique(
        collisionLayer,
        readOptValue('--collision-layer', inlineVal),
        '--collision-layer',
      );
    } else if (arg === '--check') {
      check = true;
    } else if (flagName === '--clips') {
      usedVatFlags = true;
      clips = setUnique(clips, readOptValue('--clips', inlineVal), '--clips');
    } else if (flagName === '--fps') {
      usedVatFlags = true;
      fps = setUnique(fps, readOptValue('--fps', inlineVal), '--fps');
    } else if (flagName === '--max-verts') {
      usedVatFlags = true;
      const val = readOptValue('--max-verts', inlineVal);
      const num = Number(val);
      if (!Number.isInteger(num) || num <= 0) {
        throw new Error(`Invalid --max-verts '${val}'; must be a positive integer.`);
      }
      maxVerts = setUnique(maxVerts, num, '--max-verts');
    } else if (flagName === '--budget') {
      usedVatFlags = true;
      const val = readOptValue('--budget', inlineVal);
      if (val !== 'desktop' && val !== 'mobile' && val !== 'mobile-balanced') {
        throw new Error(`Invalid --budget '${val}'. Allowed values: desktop, mobile.`);
      }
      budget = setUnique(budget, val, '--budget');
    } else if (flagName === '--normals') {
      usedVatFlags = true;
      const val = readOptValue('--normals', inlineVal);
      if (val !== 'oct8' && val !== 'none') {
        throw new Error(`Invalid --normals '${val}'. Allowed values: oct8, none.`);
      }
      normals = setUnique(normals, val, '--normals');
    } else if (flagName === '--precision') {
      usedVatFlags = true;
      const val = readOptValue('--precision', inlineVal);
      if (val !== 'f16' && val !== 'f32') {
        throw new Error(`Invalid --precision '${val}'. Allowed values: f16, f32.`);
      }
      precision = setUnique(precision, val, '--precision');
    } else if (flagName === '--supercompression') {
      usedVatFlags = true;
      const val = readOptValue('--supercompression', inlineVal);
      if (val !== 'zstd' && val !== 'none') {
        throw new Error(`Invalid --supercompression '${val}'. Allowed values: zstd, none.`);
      }
      supercompression = setUnique(
        supercompression,
        val,
        '--supercompression',
      );
    } else if (flagName === '--root-motion') {
      usedVatFlags = true;
      const val = readOptValue('--root-motion', inlineVal);
      if (val !== 'strip-xz' && val !== 'strip-xyz' && val !== 'keep') {
        throw new Error(
          `Invalid --root-motion '${val}'. Allowed values: strip-xz, strip-xyz, keep.`,
        );
      }
      rootMotion = setUnique(rootMotion, val, '--root-motion');
    } else if (flagName === '--event') {
      usedVatFlags = true;
      events.push(readOptValue('--event', inlineVal));
    } else if (flagName === '--lod-mesh') {
      usedVatFlags = true;
      lodMesh = setUnique(lodMesh, readOptValue('--lod-mesh', inlineVal), '--lod-mesh');
    } else if (flagName === '--emit-rust') {
      usedVatFlags = true;
      emitRust = setUnique(emitRust, readOptValue('--emit-rust', inlineVal), '--emit-rust');
    } else if (flagName === '--lods') {
      usedMeshFlags = true;
      lods = setUnique(lods, readOptValue('--lods', inlineVal), '--lods');
    } else if (arg === '--specular-aa') {
      usedMeshFlags = true;
      specularAa = true;
    } else if (arg === '--force-loop') {
      usedVatFlags = true;
      forceLoop = true;
    } else if (arg === '--json-only') {
      usedVatFlags = true;
      jsonOnly = true;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--timing') {
      timing = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag '${arg}'. Run with --help for usage.`);
    } else {
      positionals.push(arg);
    }
  }

  // Keep original 6-key object shape when running legacy commands with legacy flags
  if (
    command !== 'cook-collision' &&
    command !== 'cook-vat' &&
    command !== 'inspect-vat' &&
    command !== 'cook-mesh' &&
    command !== 'cook-bundle' &&
    !usedGcolFlags &&
    !usedVatFlags &&
    !usedMeshFlags &&
    out === undefined &&
    !check &&
    !json &&
    !timing
  ) {
    return { command, positionals, mode, colorspace, normalMap, root };
  }

  return {
    command,
    positionals,
    mode,
    colorspace,
    normalMap,
    root,
    dim,
    profile,
    ppm,
    ldtkMap,
    materials,
    collisionLayer,
    check,
    clips,
    fps,
    maxVerts,
    budget,
    normals,
    precision,
    supercompression,
    rootMotion,
    events,
    lodMesh,
    emitRust,
    forceLoop,
    jsonOnly,
    lods,
    specularAa,
    out,
    json,
    timing,
  };
}

export async function cookCollisionCli(inFileRaw, outFileRaw, options = {}) {
  const inPath = validateSafePathArg('input', inFileRaw, true, options.root);
  const outPath = validateSafePathArg('output', outFileRaw, false, options.root);
  const manifestPath = validateSafePathArg('output manifest', `${outPath}.json`, false, options.root);
  assertDistinctInOutPaths(inPath, outPath);
  assertDistinctInOutPaths(inPath, manifestPath);

  let materialsPath;
  if (options.materials !== undefined) {
    materialsPath = validateSafePathArg('materials', options.materials, true, options.root);
  }

  const res = await cookCollision(inPath, outPath, {
    dim: options.dim,
    profile: options.profile,
    ppm: options.ppm,
    ldtkMap: options.ldtkMap,
    materialsPath,
    collisionLayer: options.collisionLayer,
    check: Boolean(options.check),
  });
  return {
    status: 'ok',
    checked: res.checked,
    outPath: res.outPath,
    manifestPath: res.manifestPath,
    hash: res.manifest.hash,
    dim: res.manifest.dim,
    profile: res.manifest.profile,
    counts: res.manifest.counts,
    warnings: res.manifest.warnings,
  };
}

export async function cookVatCli(inFileRaw, outPrefixRaw, options = {}) {
  const inPath = validateSafePathArg('input', inFileRaw, true, options.root);
  const outPrefix = validateSafePathArg('output prefix', outPrefixRaw, false, options.root);

  const derivedOutputs = [
    `${outPrefix}.mesh.glb`,
    `${outPrefix}.vat.pos.ktx2`,
    `${outPrefix}.vat.nrm.ktx2`,
    `${outPrefix}.vat.json`,
  ];
  for (const outItem of derivedOutputs) {
    const safeOut = validateSafePathArg('derived output', outItem, false, options.root);
    assertDistinctInOutPaths(inPath, safeOut);
  }

  let lodMeshPath;
  if (options.lodMesh !== undefined) {
    lodMeshPath = validateSafePathArg('lod-mesh', options.lodMesh, true, options.root);
    for (const suffix of ['.lod1.mesh.glb', '.lod1.vat.pos.ktx2']) {
      const derivedLod = validateSafePathArg('lod1 output', `${outPrefix}${suffix}`, false, options.root);
      assertDistinctInOutPaths(lodMeshPath, derivedLod);
    }
  }

  let emitRustPath;
  if (options.emitRust !== undefined) {
    emitRustPath = validateSafePathArg('emit-rust', options.emitRust, false, options.root);
    assertDistinctInOutPaths(inPath, emitRustPath);
  }

  const res = await cookVat(inPath, outPrefix, {
    clips: options.clips,
    fps: options.fps,
    maxVerts: options.maxVerts,
    budget: options.budget,
    normals: options.normals,
    precision: options.precision,
    supercompression: options.supercompression,
    rootMotion: options.rootMotion,
    events: options.events,
    lodMesh: lodMeshPath,
    emitRust: emitRustPath,
    forceLoop: Boolean(options.forceLoop),
    jsonOnly: Boolean(options.jsonOnly),
    check: Boolean(options.check),
  });

  return {
    status: 'ok',
    checked: res.checked,
    jsonPath: res.jsonPath,
    mesh: res.manifest.mesh,
    clipTableHash: `0x${res.manifest.clipTableHash.toString(16).padStart(8, '0')}`,
    clips: res.manifest.clips.length,
    payloadSha256: res.manifest.payloadSha256,
    warnings: res.manifest.warnings,
  };
}

export async function inspectVatCli(vatJsonRaw, options = {}) {
  const vatPath = validateSafePathArg('VAT manifest', vatJsonRaw, true, options.root);
  if (options.root !== undefined) {
    const parsed = JSON.parse(readFileSync(vatPath, 'utf8'));
    const baseDir = dirname(vatPath);
    if (parsed?.mesh?.file) {
      validateSafePathArg('VAT mesh', resolve(baseDir, parsed.mesh.file), true, options.root);
    }
    if (parsed?.textures?.position?.file) {
      validateSafePathArg(
        'VAT position texture',
        resolve(baseDir, parsed.textures.position.file),
        true,
        options.root,
      );
    }
    if (parsed?.textures?.normal?.file) {
      validateSafePathArg(
        'VAT normal texture',
        resolve(baseDir, parsed.textures.normal.file),
        true,
        options.root,
      );
    }
    if (parsed?.lod1) {
      if (parsed.lod1?.mesh?.file) {
        validateSafePathArg('VAT lod1 mesh', resolve(baseDir, parsed.lod1.mesh.file), true, options.root);
      }
      if (parsed.lod1?.textures?.position?.file) {
        validateSafePathArg(
          'VAT lod1 position texture',
          resolve(baseDir, parsed.lod1.textures.position.file),
          true,
          options.root,
        );
      }
      if (parsed.lod1?.textures?.normal?.file) {
        validateSafePathArg(
          'VAT lod1 normal texture',
          resolve(baseDir, parsed.lod1.textures.normal.file),
          true,
          options.root,
        );
      }
    }
  }
  return inspectVatFile(vatPath);
}

export async function cookMeshCli(inFileRaw, outFileRaw, options = {}) {
  const inPath = validateSafePathArg('input GLB', inFileRaw, true, options.root);
  const outPath = validateSafePathArg('output GLB', outFileRaw, false, options.root);
  assertDistinctInOutPaths(inPath, outPath);
  const { cookMeshFile, parseLodRatiosOption } = await import('./gltf/cook-mesh.mjs');
  const lods = parseLodRatiosOption(options.lods);
  return cookMeshFile(inPath, outPath, {
    lods,
    specularAa: Boolean(options.specularAa),
    check: Boolean(options.check),
  });
}

export async function cookBundleCli(inFileRaw, outFileRaw, options = {}) {
  const inPath = validateSafePathArg('scene manifest', inFileRaw, true, options.root);
  const outPath = validateSafePathArg('output .gscnb', outFileRaw, false, options.root);
  assertDistinctInOutPaths(inPath, outPath);
  const rootDir = options.root ? resolve(options.root) : dirname(inPath);
  return cookSceneBundleFile(inPath, outPath, {
    rootDir,
    checkOnly: Boolean(options.check),
  });
}

function assertNoOtherFlags(parsed, allowed) {
  const flags = {
    mode: parsed.mode !== undefined,
    colorspace: parsed.colorspace !== undefined,
    normalMap: Boolean(parsed.normalMap),
    root: parsed.root !== undefined,
    dim: parsed.dim !== undefined,
    profile: parsed.profile !== undefined,
    ppm: parsed.ppm !== undefined,
    ldtkMap: parsed.ldtkMap !== undefined,
    materials: parsed.materials !== undefined,
    collisionLayer: parsed.collisionLayer !== undefined,
    check: Boolean(parsed.check),
    clips: parsed.clips !== undefined,
    fps: parsed.fps !== undefined,
    maxVerts: parsed.maxVerts !== undefined,
    budget: parsed.budget !== undefined,
    normals: parsed.normals !== undefined,
    precision: parsed.precision !== undefined,
    supercompression: parsed.supercompression !== undefined,
    rootMotion: parsed.rootMotion !== undefined,
    events: Array.isArray(parsed.events) && parsed.events.length > 0,
    lodMesh: parsed.lodMesh !== undefined,
    emitRust: parsed.emitRust !== undefined,
    forceLoop: Boolean(parsed.forceLoop),
    jsonOnly: Boolean(parsed.jsonOnly),
    lods: parsed.lods !== undefined,
    specularAa: Boolean(parsed.specularAa),
    out: parsed.out !== undefined,
    json: Boolean(parsed.json),
    timing: Boolean(parsed.timing),
  };
  for (const [k, isSet] of Object.entries(flags)) {
    if (isSet && !allowed.has(k)) {
      throw new Error(`Flag '${k}' is not supported for --${parsed.command}.`);
    }
  }
}

function canonicalizeCookerJson(value) {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'number' && Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeCookerJson(item));
  }
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const v = value[key];
    if (v === undefined) continue;
    out[key] = canonicalizeCookerJson(v);
  }
  return out;
}

function normalizeCookerPath(rawPath, baseDir) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return rawPath;
  if (/^(?:https?:|data:|builtin:)/i.test(rawPath)) return rawPath;
  if (isAbsolute(rawPath)) {
    const base = resolveCanonicalPath(baseDir ?? process.cwd());
    const target = resolveCanonicalPath(rawPath);
    const rel = relative(base, target);
    if (rel === '') return '.';
    if (!rel.startsWith('..') && !isAbsolute(rel)) {
      return rel.replace(/\\/g, '/');
    }
    return target.replace(/\\/g, '/');
  }
  return rawPath.replace(/\\/g, '/');
}

const COOKER_PATH_FIELDS = new Set([
  'bundlePath',
  'cacheDir',
  'dir',
  'entryPath',
  'file',
  'filePath',
  'inPath',
  'jsonPath',
  'lockPath',
  'manifestPath',
  'outPath',
  'path',
  'projectRoot',
  'rootDir',
  'scenePath',
  'targetPath',
]);

const COOKER_PATH_ARRAY_FIELDS = new Set(['files', 'gcolFiles', 'vatFiles']);

const COOKER_SEVERITY_RANK = {
  error: 0,
  warn: 1,
  info: 2,
};

function isCookerFilesystemPathString(rawPath, baseDir) {
  if (typeof rawPath !== 'string' || rawPath.length === 0) return false;
  if (/^[a-zA-Z]:[\\/]/.test(rawPath) || rawPath.startsWith('\\\\')) return true;
  if (rawPath.startsWith('/')) {
    if (rawPath.length <= 1) return false;
    if (existsSync(rawPath)) return true;
    if (isAbsolute(rawPath)) {
      const base = resolveCanonicalPath(baseDir ?? process.cwd());
      if (dirname(base) === base) return false;
      const target = resolveCanonicalPath(rawPath);
      const rel = relative(base, target);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    }
    return false;
  }
  return rawPath.includes('\\');
}

function normalizeCookerSummaryPaths(value, baseDir) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((item) => normalizeCookerSummaryPaths(item, baseDir));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (v === undefined) continue;
    if (COOKER_PATH_FIELDS.has(k) && typeof v === 'string') {
      out[k] = normalizeCookerPath(v, baseDir);
    } else if (COOKER_PATH_ARRAY_FIELDS.has(k) && Array.isArray(v)) {
      out[k] = v.map((item) =>
        typeof item === 'string'
          ? normalizeCookerPath(item, baseDir)
          : normalizeCookerSummaryPaths(item, baseDir),
      );
    } else if (v && typeof v === 'object') {
      out[k] = normalizeCookerSummaryPaths(v, baseDir);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function normalizeCookerDiagnosticItem(diag, baseDir) {
  if (!diag || typeof diag !== 'object') {
    return {
      code: 'GE_COOK_INFO',
      message: String(diag ?? ''),
      path: '/',
      severity: 'info',
    };
  }
  const severity =
    diag.severity === 'error' || diag.severity === 'warn' || diag.severity === 'info'
      ? diag.severity
      : 'info';
  const rawPath = typeof diag.path === 'string' && diag.path.length > 0 ? diag.path : '/';
  const out = {
    code: String(diag.code ?? 'GE_COOK_INFO'),
    message: String(diag.message ?? ''),
    path: isCookerFilesystemPathString(rawPath, baseDir)
      ? normalizeCookerPath(rawPath, baseDir)
      : rawPath,
    severity,
  };
  if (typeof diag.hint === 'string' && diag.hint.length > 0) {
    out.hint = diag.hint;
  }
  if (diag.data !== undefined) {
    out.data =
      typeof diag.data === 'object' && diag.data !== null
        ? normalizeCookerSummaryPaths(diag.data, baseDir)
        : diag.data;
  }
  return out;
}

function compareCookerDiagnostics(a, b) {
  const rankDiff = (COOKER_SEVERITY_RANK[a.severity] ?? 2) - (COOKER_SEVERITY_RANK[b.severity] ?? 2);
  if (rankDiff !== 0) return rankDiff;
  if (a.code !== b.code) return a.code < b.code ? -1 : 1;
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  if (a.message !== b.message) return a.message < b.message ? -1 : 1;
  return 0;
}

export function formatCookerEnvelope({ command, ok, summary, diagnostics = [], timing = false, durationMs = 0, baseDir }) {
  const normalizedSummary = summary ? normalizeCookerSummaryPaths(summary, baseDir) : null;
  const combinedDiagnostics = Array.isArray(diagnostics)
    ? diagnostics.map((d) => normalizeCookerDiagnosticItem(d, baseDir))
    : [];
  if (normalizedSummary && Array.isArray(normalizedSummary.warnings)) {
    for (const w of normalizedSummary.warnings) {
      if (typeof w === 'string' && w.length > 0) {
        combinedDiagnostics.push({
          code: 'GE_COOK_WARN',
          message: w,
          path: '/',
          severity: 'warn',
        });
      }
    }
  }
  combinedDiagnostics.sort(compareCookerDiagnostics);
  const envelope = {
    command,
    diagnostics: combinedDiagnostics,
    ok: Boolean(ok),
    schemaVersion: 1,
    summary: normalizedSummary,
  };
  if (timing) {
    envelope.timing = {
      durationMs: Number(durationMs.toFixed(3)),
    };
  }
  return canonicalizeCookerJson(envelope);
}

const COOKER_ENVELOPE_COMMAND_NAMES = new Map([
  ['cook-collision', 'cook collision'],
  ['cook-vat', 'cook vat'],
  ['cook-mesh', 'cook mesh'],
  ['cook-bundle', 'cook bundle'],
  ['cook-ktx2', 'cook ktx2'],
  ['cook-gltf', 'cook gltf'],
  ['inspect-ktx2', 'inspect ktx2'],
  ['inspect-vat', 'inspect vat'],
  ['self-test', 'self-test'],
]);

export async function main(argv = process.argv.slice(2)) {
  const startedAt = performance.now();
  let wantsJson = argv.includes('--json');
  let wantsTiming = argv.includes('--timing');
  let parsedRoot;
  let activeCommand = 'cook';

  try {
    if (argv.length === 0) {
      await runMeshoptSelfTest();
      return;
    }
    const parsed = parseCliArgs(argv);
    wantsJson = Boolean(parsed.json);
    wantsTiming = Boolean(parsed.timing);
    parsedRoot = parsed.root ? resolve(parsed.root) : process.cwd();
    activeCommand = COOKER_ENVELOPE_COMMAND_NAMES.get(parsed.command) ?? parsed.command ?? 'cook';

    const emitResult = (summary) => {
      if (wantsJson) {
        const envelope = formatCookerEnvelope({
          command: activeCommand,
          ok: true,
          summary,
          timing: wantsTiming,
          durationMs: performance.now() - startedAt,
          baseDir: parsedRoot,
        });
        console.log(JSON.stringify(envelope, null, 2));
      } else {
        console.log(JSON.stringify(summary, null, 2));
      }
    };

    if (parsed.command === 'help') {
      if (parsed.positionals.length > 0) {
        throw new Error('--help does not accept additional arguments.');
      }
      assertNoOtherFlags(parsed, new Set());
      printHelp();
    } else if (parsed.command === 'self-test') {
      if (parsed.positionals.length > 0) {
        throw new Error('--self-test does not accept additional arguments.');
      }
      assertNoOtherFlags(parsed, new Set(['json', 'timing']));
      const summary = await runMeshoptSelfTest({ silent: wantsJson });
      if (wantsJson) {
        emitResult(summary);
      }
    } else if (parsed.command === 'inspect-ktx2') {
      if (parsed.positionals.length !== 1) {
        throw new Error('--inspect-ktx2 expects exactly 1 file path and no KTX2 encode flags.');
      }
      assertNoOtherFlags(parsed, new Set(['root', 'json', 'timing']));
      const filePath = validateSafePathArg('KTX2', parsed.positionals[0], true, parsed.root);
      emitResult(inspectKtx2File(filePath));
    } else if (parsed.command === 'cook-ktx2') {
      if (parsed.positionals.length !== 2) {
        throw new Error('--cook-ktx2 expects exactly <in.png> <out.ktx2>.');
      }
      assertNoOtherFlags(parsed, new Set(['mode', 'colorspace', 'normalMap', 'root', 'json', 'timing']));
      const summary = cookKtx2External(parsed.positionals[0], parsed.positionals[1], {
        mode: parsed.mode,
        colorspace: parsed.colorspace,
        normalMap: parsed.normalMap,
        root: parsed.root,
        json: wantsJson,
      });
      if (wantsJson && summary) {
        emitResult(summary);
      }
    } else if (parsed.command === 'cook-gltf') {
      if (parsed.positionals.length !== 2) {
        throw new Error('--cook-gltf expects exactly <in.glb> <out.glb> and no KTX2 flags.');
      }
      assertNoOtherFlags(parsed, new Set(['root', 'json', 'timing']));
      const summary = cookGltfExternal(parsed.positionals[0], parsed.positionals[1], {
        root: parsed.root,
        json: wantsJson,
      });
      if (wantsJson && summary) {
        emitResult(summary);
      }
    } else if (parsed.command === 'cook-mesh') {
      if (parsed.positionals.length !== 2) {
        throw new Error('--cook-mesh expects exactly <in.glb> <out.glb>.');
      }
      assertNoOtherFlags(parsed, new Set(['lods', 'specularAa', 'check', 'root', 'json', 'timing']));
      const summary = await cookMeshCli(parsed.positionals[0], parsed.positionals[1], parsed);
      emitResult(summary);
    } else if (parsed.command === 'cook-collision') {
      if (parsed.positionals.length !== 2) {
        throw new Error('--cook-collision expects exactly <in.glb|in.tmj|in.ldtk> <out.gcol>.');
      }
      assertNoOtherFlags(
        parsed,
        new Set(['dim', 'profile', 'ppm', 'ldtkMap', 'materials', 'collisionLayer', 'check', 'root', 'json', 'timing']),
      );
      const summary = await cookCollisionCli(parsed.positionals[0], parsed.positionals[1], parsed);
      emitResult(summary);
    } else if (parsed.command === 'cook-vat') {
      if (parsed.positionals.length !== 2) {
        throw new Error('--cook-vat expects exactly <in.glb> <outDir>/<name>.');
      }
      assertNoOtherFlags(
        parsed,
        new Set([
          'clips',
          'fps',
          'maxVerts',
          'budget',
          'normals',
          'precision',
          'supercompression',
          'rootMotion',
          'events',
          'lodMesh',
          'emitRust',
          'forceLoop',
          'jsonOnly',
          'check',
          'root',
          'json',
          'timing',
        ]),
      );
      const summary = await cookVatCli(parsed.positionals[0], parsed.positionals[1], parsed);
      emitResult(summary);
    } else if (parsed.command === 'inspect-vat') {
      if (parsed.positionals.length !== 1) {
        throw new Error('--inspect-vat expects exactly <name.vat.json>.');
      }
      assertNoOtherFlags(parsed, new Set(['root', 'json', 'timing']));
      const summary = await inspectVatCli(parsed.positionals[0], parsed);
      emitResult(summary);
    } else if (parsed.command === 'cook-bundle') {
      assertNoOtherFlags(parsed, new Set(['out', 'root', 'check', 'json', 'timing']));
      let inSceneRaw;
      let outBundleRaw;
      if (parsed.positionals.length === 1 && parsed.out) {
        inSceneRaw = parsed.positionals[0];
        outBundleRaw = parsed.out;
      } else if (parsed.positionals.length === 2 && !parsed.out) {
        inSceneRaw = parsed.positionals[0];
        outBundleRaw = parsed.positionals[1];
      } else {
        throw new Error(
          '--cook-bundle expects <scene.gscene.json> --out <out.gscnb> (or <scene.gscene.json> <out.gscnb>).',
        );
      }
      const summary = await cookBundleCli(inSceneRaw, outBundleRaw, parsed);
      emitResult(summary);
    } else {
      throw new Error('Missing command flag. Run with --help for usage.');
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (wantsJson) {
      const envelope = formatCookerEnvelope({
        command: activeCommand,
        ok: false,
        summary: null,
        diagnostics: [{ code: 'GE_COOK_ERROR', message, path: '/', severity: 'error' }],
        timing: wantsTiming,
        durationMs: performance.now() - startedAt,
        baseDir: parsedRoot,
      });
      console.log(JSON.stringify(envelope, null, 2));
    } else {
      console.error(`[asset-cooker] ${message}`);
    }
    process.exitCode = 1;
  }
}

const isInvokedDirectly = (() => {
  if (typeof process.argv[1] !== 'string' || process.argv[1].length === 0) return false;
  try {
    return (
      normalizeForComparison(realpathSync(resolve(process.argv[1]))) ===
      normalizeForComparison(realpathSync(__filename))
    );
  } catch {
    return import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
  }
})();

if (isInvokedDirectly) {
  await main(process.argv.slice(2));
}
