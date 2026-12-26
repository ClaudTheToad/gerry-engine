#!/usr/bin/env node
/**
 * `@3engine` Offline Asset Cooker CLI (`tools/asset-cooker/cli.mjs`)
 *
 * Usage (Windows PowerShell 5.1 / Node v24.14.1+):
 *   node tools/asset-cooker/cli.mjs --self-test
 *   node tools/asset-cooker/cli.mjs --inspect-ktx2 <path/to/texture.ktx2>
 *   node tools/asset-cooker/cli.mjs --cook-gltf <in.glb> <out.glb>
 *   node tools/asset-cooker/cli.mjs --cook-ktx2 <in.png> <out.ktx2> [--mode uastc|etc1s]
 *
 * Integrates Wasm `meshoptimizer` (`MeshoptEncoder`, `MeshoptDecoder`, `MeshoptSimplifier`)
 * directly from `packages/renderer-webgpu/node_modules/meshoptimizer`, and drives Khronos
 * `ktx` / `toktx` + `gltfpack` when present on host `PATH`.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../..');
const rendererPkgJson = resolve(repoRoot, 'packages/renderer-webgpu/package.json');
const requireFromRenderer = createRequire(rendererPkgJson);

const KTX2_MAGIC = new Uint8Array([
  0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const VALID_KTX2_MODES = new Set(['uastc', 'etc1s']);

function printHelp() {
  console.log(`@3engine Offline Asset Cooker CLI

Usage:
  node tools/asset-cooker/cli.mjs --help
  node tools/asset-cooker/cli.mjs --self-test
  node tools/asset-cooker/cli.mjs --inspect-ktx2 <path/to/texture.ktx2>
  node tools/asset-cooker/cli.mjs --cook-ktx2 <in.png> <out.ktx2> [--mode uastc|etc1s]
  node tools/asset-cooker/cli.mjs --cook-gltf <in.glb> <out.glb>`);
}

function validateSafePathArg(label, rawPath, mustExist) {
  if (!rawPath || typeof rawPath !== 'string') {
    throw new Error(`Missing required ${label} path.`);
  }
  if (rawPath.startsWith('-')) {
    throw new Error(`Refusing ${label} starting with '-' (potential flag injection): ${rawPath}`);
  }
  const absPath = resolve(rawPath);
  if (mustExist && !existsSync(absPath)) {
    throw new Error(`${label} file not found: ${absPath}`);
  }
  return absPath;
}

function inspectKtx2File(filePath) {
  const bytes = new Uint8Array(readFileSync(filePath));
  if (bytes.byteLength < 80) {
    throw new Error(`File too small to be KTX2 (${bytes.byteLength} B)`);
  }
  for (let i = 0; i < 12; i++) {
    if (bytes[i] !== KTX2_MAGIC[i]) {
      throw new Error(`Invalid KTX2 identifier in ${filePath}`);
    }
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const scheme = dv.getUint32(44, true);
  const schemeNames = ['NONE', 'BASIS_LZ (ETC1S)', 'ZSTANDARD (UASTC+Zstd)', 'ZLIB'];
  return {
    width: dv.getUint32(20, true),
    height: dv.getUint32(24, true),
    layers: dv.getUint32(32, true),
    faces: dv.getUint32(36, true),
    mipLevels: dv.getUint32(40, true),
    supercompression: schemeNames[scheme] ?? `UNKNOWN(${scheme})`,
    fileBytes: bytes.byteLength,
  };
}

async function runMeshoptSelfTest() {
  const meshoptPath = requireFromRenderer.resolve('meshoptimizer');
  const { MeshoptEncoder, MeshoptDecoder, MeshoptSimplifier } = await import(
    pathToFileURL(meshoptPath).href
  );
  await Promise.all([
    MeshoptEncoder.ready,
    MeshoptDecoder.ready,
    MeshoptSimplifier.ready,
  ]);

  // Synthesize a 32x16 UV sphere (561 vertices, 3072 indices) for deterministic verification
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
      throw new Error(`Meshopt roundtrip mismatch at byte ${i}`);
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
  console.log(
    JSON.stringify(
      {
        status: 'ok',
        vertices: uniqueVCount,
        lod0Triangles: reordered.length / 3,
        lod1Triangles: lod1Indices.length / 3,
        lod1RelativeError: Number(lod1Err.toFixed(5)),
        rawFloatBytes: rawBytes,
        cookedMeshoptBytes: cookedBytes,
        compressionRatio: Number((rawBytes / cookedBytes).toFixed(2)),
      },
      null,
      2,
    ),
  );
}

function cookKtx2External(inFileRaw, outFileRaw, mode = 'uastc') {
  if (!VALID_KTX2_MODES.has(mode)) {
    console.error(`[asset-cooker] Invalid --mode '${mode}'. Allowed values: uastc, etc1s.`);
    process.exitCode = 1;
    return;
  }
  const inFile = validateSafePathArg('input', inFileRaw, true);
  const outFile = validateSafePathArg('output', outFileRaw, false);

  const args =
    mode === 'etc1s'
      ? ['--t2', '--genmipmap', '--bcmp', '--clevel', '4', '--qlevel', '192', outFile, inFile]
      : ['--t2', '--genmipmap', '--uastc', '3', '--zcmp', '18', outFile, inFile];

  const res = spawnSync('toktx', args, { stdio: 'inherit' });
  if (res.error) {
    console.error(
      `[asset-cooker] External 'toktx' binary not found on PATH. Command specification:\n  toktx ${args.join(' ')}`,
    );
    process.exitCode = 1;
  } else {
    process.exitCode = res.status ?? 0;
  }
}

function cookGltfExternal(inFileRaw, outFileRaw) {
  const inFile = validateSafePathArg('input', inFileRaw, true);
  const outFile = validateSafePathArg('output', outFileRaw, false);
  const args = ['-i', inFile, '-o', outFile, '-cc', '-kn', '-km'];
  const res = spawnSync('gltfpack', args, { stdio: 'inherit' });
  if (res.error) {
    console.error(
      `[asset-cooker] External 'gltfpack' binary not found on PATH. Command specification:\n  gltfpack ${args.join(' ')}`,
    );
    process.exitCode = 1;
  } else {
    process.exitCode = res.status ?? 0;
  }
}

const argv = process.argv.slice(2);
try {
  if (argv.includes('--help') || argv.includes('-h')) {
    printHelp();
  } else if (argv.includes('--self-test') || argv.length === 0) {
    await runMeshoptSelfTest();
  } else if (argv[0] === '--inspect-ktx2' && argv[1]) {
    const filePath = validateSafePathArg('KTX2', argv[1], true);
    console.log(JSON.stringify(inspectKtx2File(filePath), null, 2));
  } else if (argv[0] === '--cook-ktx2' && argv[1] && argv[2]) {
    const modeIdx = argv.indexOf('--mode');
    let mode = 'uastc';
    if (modeIdx >= 0) {
      if (!argv[modeIdx + 1]) {
        throw new Error('Missing value after --mode. Allowed values: uastc, etc1s.');
      }
      mode = argv[modeIdx + 1];
    }
    cookKtx2External(argv[1], argv[2], mode);
  } else if (argv[0] === '--cook-gltf' && argv[1] && argv[2]) {
    cookGltfExternal(argv[1], argv[2]);
  } else {
    console.error('Unknown arguments. Run with --help for usage.');
    process.exitCode = 1;
  }
} catch (err) {
  console.error(`[asset-cooker] ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
