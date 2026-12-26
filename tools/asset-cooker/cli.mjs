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
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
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
const VALID_COLORSPACES = new Set(['srgb', 'linear']);

function printHelp() {
  console.log(`@3engine Offline Asset Cooker CLI

Usage:
  node tools/asset-cooker/cli.mjs --help
  node tools/asset-cooker/cli.mjs --self-test
  node tools/asset-cooker/cli.mjs --inspect-ktx2 <path/to/texture.ktx2>
  node tools/asset-cooker/cli.mjs --cook-ktx2 <in.png> <out.ktx2> [--mode uastc|etc1s] [--colorspace srgb|linear] [--normal-map]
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

function cookKtx2External(inFileRaw, outFileRaw, options = {}) {
  const mode = options.mode ?? 'uastc';
  const colorspace = options.colorspace ?? (options.normalMap ? 'linear' : 'srgb');
  const normalMap = Boolean(options.normalMap);

  if (!VALID_KTX2_MODES.has(mode)) {
    throw new Error(`Invalid --mode '${mode}'. Allowed values: uastc, etc1s.`);
  }
  if (!VALID_COLORSPACES.has(colorspace)) {
    throw new Error(`Invalid --colorspace '${colorspace}'. Allowed values: srgb, linear.`);
  }
  if (normalMap && colorspace !== 'linear') {
    throw new Error('--normal-map requires --colorspace linear.');
  }

  const inFile = validateSafePathArg('input', inFileRaw, true);
  const outFile = validateSafePathArg('output', outFileRaw, false);
  mkdirSync(dirname(outFile), { recursive: true });

  const args =
    mode === 'etc1s'
      ? ['--t2', '--genmipmap', '--bcmp', '--clevel', '4', '--qlevel', '192']
      : ['--t2', '--genmipmap', '--uastc', '3', '--zcmp', '18'];

  args.push('--assign_oetf', colorspace);
  if (normalMap) {
    args.push('--normal_mode');
  }
  args.push(outFile, inFile);

  const res = spawnSync('toktx', args, { stdio: 'inherit' });
  if (res.error) {
    console.error(
      `[asset-cooker] External 'toktx' binary not found on PATH. Command specification:\n  toktx ${args.join(' ')}`,
    );
    process.exitCode = 1;
  } else if (res.signal) {
    console.error(`[asset-cooker] External 'toktx' terminated by signal ${res.signal}.`);
    process.exitCode = 1;
  } else {
    process.exitCode = res.status ?? 1;
  }
}

function cookGltfExternal(inFileRaw, outFileRaw) {
  const inFile = validateSafePathArg('input', inFileRaw, true);
  const outFile = validateSafePathArg('output', outFileRaw, false);
  mkdirSync(dirname(outFile), { recursive: true });
  const args = ['-i', inFile, '-o', outFile, '-cc', '-kn', '-km'];
  const res = spawnSync('gltfpack', args, { stdio: 'inherit' });
  if (res.error) {
    console.error(
      `[asset-cooker] External 'gltfpack' binary not found on PATH. Command specification:\n  gltfpack ${args.join(' ')}`,
    );
    process.exitCode = 1;
  } else if (res.signal) {
    console.error(`[asset-cooker] External 'gltfpack' terminated by signal ${res.signal}.`);
    process.exitCode = 1;
  } else {
    process.exitCode = res.status ?? 1;
  }
}

function parseCliArgs(argv) {
  let command = null;
  const positionals = [];
  let mode;
  let colorspace;
  let normalMap = false;

  const setCommand = (next) => {
    if (command !== null && command !== next) {
      throw new Error(`Conflicting commands '${command}' and '${next}'.`);
    }
    command = next;
  };

  // Defensively skip pnpm/npm forwarded leading '--' separator token(s)
  let startIndex = 0;
  while (startIndex < argv.length && argv[startIndex] === '--') {
    startIndex += 1;
  }
  for (let i = startIndex; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      continue;
    }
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
    } else if (arg === '--mode') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing value after --mode. Allowed values: uastc, etc1s.');
      }
      mode = val;
    } else if (arg.startsWith('--mode=')) {
      mode = arg.slice('--mode='.length);
    } else if (arg === '--colorspace') {
      const val = argv[++i];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing value after --colorspace. Allowed values: srgb, linear.');
      }
      colorspace = val;
    } else if (arg.startsWith('--colorspace=')) {
      colorspace = arg.slice('--colorspace='.length);
    } else if (arg === '--normal-map') {
      normalMap = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown flag '${arg}'. Run with --help for usage.`);
    } else {
      positionals.push(arg);
    }
  }

  return { command, positionals, mode, colorspace, normalMap };
}

const argv = process.argv.slice(2);
try {
  if (argv.length === 0) {
    await runMeshoptSelfTest();
  } else {
    const parsed = parseCliArgs(argv);
    if (parsed.command === 'help') {
      if (parsed.positionals.length > 0 || parsed.mode !== undefined || parsed.colorspace !== undefined || parsed.normalMap) {
        throw new Error('--help does not accept additional arguments.');
      }
      printHelp();
    } else if (parsed.command === 'self-test') {
      if (parsed.positionals.length > 0 || parsed.mode !== undefined || parsed.colorspace !== undefined || parsed.normalMap) {
        throw new Error('--self-test does not accept additional arguments.');
      }
      await runMeshoptSelfTest();
    } else if (parsed.command === 'inspect-ktx2') {
      if (parsed.positionals.length !== 1 || parsed.mode !== undefined || parsed.colorspace !== undefined || parsed.normalMap) {
        throw new Error('--inspect-ktx2 expects exactly 1 file path and no extra flags.');
      }
      const filePath = validateSafePathArg('KTX2', parsed.positionals[0], true);
      console.log(JSON.stringify(inspectKtx2File(filePath), null, 2));
    } else if (parsed.command === 'cook-ktx2') {
      if (parsed.positionals.length !== 2) {
        throw new Error('--cook-ktx2 expects exactly <in.png> <out.ktx2>.');
      }
      cookKtx2External(parsed.positionals[0], parsed.positionals[1], {
        mode: parsed.mode,
        colorspace: parsed.colorspace,
        normalMap: parsed.normalMap,
      });
    } else if (parsed.command === 'cook-gltf') {
      if (parsed.positionals.length !== 2 || parsed.mode !== undefined || parsed.colorspace !== undefined || parsed.normalMap) {
        throw new Error('--cook-gltf expects exactly <in.glb> <out.glb> and no KTX2 flags.');
      }
      cookGltfExternal(parsed.positionals[0], parsed.positionals[1]);
    } else {
      throw new Error('Missing command flag. Run with --help for usage.');
    }
  }
} catch (err) {
  console.error(`[asset-cooker] ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
