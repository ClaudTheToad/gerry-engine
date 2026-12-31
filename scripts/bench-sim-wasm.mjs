#!/usr/bin/env node
/**
 * Headless Wasm simulation & DSP benchmark / inspector (`scripts/bench-sim-wasm.mjs`).
 *
 * Usage:
 *   node scripts/bench-sim-wasm.mjs [--json] [--timing] [--scene <path.gscene.json|.gscnb>] [--wasm-dir <dir>] [--root <dir>]
 *   node scripts/bench-sim-wasm.mjs --compare <baseline.wasm> <candidate.wasm> [--json] [--timing] [--scene <path.gscene.json|.gscnb>]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { unpackSceneBundle } from '../tools/asset-cooker/bundle/scene-bundle.mjs';
import { GCOL_FLAG_DIM2 } from '../tools/asset-cooker/gcol/constants.mjs';
import { inspectGcolBuffer } from '../tools/asset-cooker/gcol/write-gcol.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

/**
 * Recursively sorts all object keys alphabetically so emitted JSON is deterministic
 * and prompt-cache friendly.
 */
export function canonicalSortJson(value) {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalSortJson(item));
  }
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const val = value[key];
      if (val !== undefined) {
        out[key] = canonicalSortJson(val);
      }
    }
    return out;
  }
  return value;
}

function toPosixRelative(targetPath, baseDir = DEFAULT_REPO_ROOT) {
  const absTarget = path.resolve(targetPath);
  const absBase = path.resolve(baseDir);
  const rel = path.relative(absBase, absTarget);
  return (rel || '.').replace(/\\/g, '/');
}

function normalizeHostPath(spec) {
  if (typeof spec !== 'string') return spec;
  return process.platform === 'win32' ? spec : spec.replace(/\\/g, '/');
}

function formatHexU64(lo, hi) {
  const uLo = BigInt(lo >>> 0);
  const uHi = BigInt(hi >>> 0);
  const full = (uHi << 32n) | uLo;
  return `0x${full.toString(16).padStart(16, '0')}`;
}

export function parseWasmMetadata(buf) {
  let off = 8; // skip magic + version
  const sections = [];
  let dataBytes = 0;
  let dataSegments = 0;
  let initMemPages = 0;
  let maxMemPages = null;
  const exports = [];
  const imports = [];
  const globals = [];

  function readVarUint() {
    let result = 0;
    let shift = 0;
    while (true) {
      const b = buf[off++];
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    return result >>> 0;
  }

  function readStr() {
    const len = readVarUint();
    const s = Buffer.from(buf.subarray(off, off + len)).toString('utf8');
    off += len;
    return s;
  }

  while (off < buf.length) {
    const id = buf[off++];
    const size = readVarUint();
    const end = off + size;
    sections.push({ id, size });

    if (id === 2) {
      const count = readVarUint();
      for (let i = 0; i < count; i++) {
        readStr();
        readStr();
        const kind = buf[off++];
        if (kind === 0) readVarUint();
        else if (kind === 1) {
          off++;
          readVarUint();
        } else if (kind === 2) {
          const f = readVarUint();
          readVarUint();
          if (f & 1) readVarUint();
        } else if (kind === 3) {
          off += 2;
        }
        imports.push({ kind });
      }
    } else if (id === 5) {
      const count = readVarUint();
      for (let i = 0; i < count; i++) {
        const flags = readVarUint();
        initMemPages = readVarUint();
        if (flags & 1) maxMemPages = readVarUint();
      }
    } else if (id === 6) {
      const count = readVarUint();
      for (let i = 0; i < count; i++) {
        const valType = buf[off++];
        const mut = buf[off++];
        let val = null;
        const op = buf[off++];
        if (op === 0x41) {
          let res = 0;
          let shift = 0;
          let b;
          do {
            b = buf[off++];
            res |= (b & 0x7f) << shift;
            shift += 7;
          } while (b & 0x80);
          if (shift < 32 && (b & 0x40)) res |= ~0 << shift;
          val = res;
        }
        while (buf[off - 1] !== 0x0b && off < end) off++;
        if (op === 0x41 && buf[off - 1] !== 0x0b) off++;
        globals.push({ index: i, valType, mut, val });
      }
    } else if (id === 7) {
      const count = readVarUint();
      for (let i = 0; i < count; i++) {
        const name = readStr();
        const kind = buf[off++];
        const index = readVarUint();
        exports.push({ name, kind, index });
      }
    } else if (id === 11) {
      const count = readVarUint();
      dataSegments = count;
      for (let i = 0; i < count; i++) {
        const mode = readVarUint();
        if (mode === 0) {
          while (buf[off++] !== 0x0b) {}
        } else if (mode === 2) {
          readVarUint();
          while (buf[off++] !== 0x0b) {}
        }
        const len = readVarUint();
        dataBytes += len;
        off += len;
      }
    }
    off = end;
  }

  return {
    rawBytes: buf.length,
    gzip9Bytes: zlib.gzipSync(buf, { level: 9 }).length,
    brotli11Bytes: zlib.brotliCompressSync(buf, {
      params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 },
    }).length,
    initMemPages,
    maxMemPages,
    dataSegments,
    dataBytes,
    imports,
    exports,
    globals,
    sections,
  };
}

function summarizeUs(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  const sum = sorted.reduce((a, b) => a + b, 0);
  const pct = (p) => {
    const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
    return sorted[idx];
  };
  return {
    n: sorted.length,
    min: sorted[0],
    median: pct(0.5),
    mean: sum / sorted.length,
    p95: pct(0.95),
    p99: pct(0.99),
    max: sorted[sorted.length - 1],
  };
}

function fmtSummary(s) {
  return `n=${s.n} min=${s.min.toFixed(1)} med=${s.median.toFixed(1)} mean=${s.mean.toFixed(1)} p95=${s.p95.toFixed(1)} max=${s.max.toFixed(1)} us`;
}

function resolveGcolRefFromManifest(manifest) {
  if (typeof manifest.collision === 'string' && manifest.collision.trim().length > 0) {
    return manifest.collision.trim();
  }
  if (manifest.collision && typeof manifest.collision === 'object') {
    for (const key of ['gcol', 'gcolUrl', 'url', 'path', 'file']) {
      if (typeof manifest.collision[key] === 'string' && manifest.collision[key].trim().length > 0) {
        return manifest.collision[key].trim();
      }
    }
  }
  if (typeof manifest.gcol === 'string' && manifest.gcol.trim().length > 0) {
    return manifest.gcol.trim();
  }
  return null;
}

function resolveManifestAssetGcolPath(manifest, gcolRef) {
  const entry = manifest.assets?.[gcolRef];
  if (typeof entry === 'string') return entry;
  if (entry && typeof entry === 'object') {
    for (const key of ['gcol', 'gcolUrl', 'url', 'path', 'file']) {
      if (typeof entry[key] === 'string' && entry[key].trim().length > 0) {
        return entry[key].trim();
      }
    }
  }
  return gcolRef;
}

export function loadSceneForBench(sceneSpec, repoRoot = DEFAULT_REPO_ROOT) {
  const absScenePath = path.resolve(repoRoot, normalizeHostPath(sceneSpec));
  if (!fs.existsSync(absScenePath)) {
    throw new Error(`Scene file not found: '${absScenePath}'.`);
  }
  const rawBytes = fs.readFileSync(absScenePath);
  const lower = absScenePath.toLowerCase();

  let kind;
  let manifest;
  let gcolBytes = null;
  let gcolPathPosix = null;

  if (lower.endsWith('.gscnb')) {
    kind = 'gscnb';
    const unpacked = unpackSceneBundle(rawBytes);
    manifest = unpacked.manifest;
    const rawRef = resolveGcolRefFromManifest(manifest);
    if (rawRef) {
      const resolvedRef = resolveManifestAssetGcolPath(manifest, rawRef);
      const entry = unpacked.getEntry(resolvedRef);
      if (!entry) {
        throw new Error(`Referenced GCOL '${resolvedRef}' not found inside bundle '${absScenePath}'.`);
      }
      gcolBytes = entry.data;
      gcolPathPosix = entry.path;
    } else {
      const colEntry = unpacked.entries.find((e) => e.role === 'collision');
      if (colEntry) {
        gcolBytes = colEntry.data;
        gcolPathPosix = colEntry.path;
      }
    }
  } else {
    kind = 'gscene';
    manifest = JSON.parse(rawBytes.toString('utf8'));
    if (!manifest || typeof manifest !== 'object' || manifest.schema !== 'gerry.scene/1') {
      throw new Error(
        `Invalid scene manifest '${absScenePath}': expected schema "gerry.scene/1".`,
      );
    }
    const rawRef = resolveGcolRefFromManifest(manifest);
    if (rawRef) {
      const resolvedRef = resolveManifestAssetGcolPath(manifest, rawRef);
      const cleanRef = resolvedRef.split(/[?#]/)[0].trim().replace(/\\/g, '/');
      const absGcol = cleanRef.startsWith('/')
        ? path.resolve(repoRoot, cleanRef.replace(/^\/+/, ''))
        : path.resolve(path.dirname(absScenePath), cleanRef);
      if (!fs.existsSync(absGcol)) {
        throw new Error(`Missing GCOL file '${absGcol}' referenced by '${absScenePath}'.`);
      }
      gcolBytes = new Uint8Array(fs.readFileSync(absGcol));
      gcolPathPosix = toPosixRelative(absGcol, repoRoot);
    }
  }

  let gcolInfo = null;
  if (gcolBytes) {
    const inspected = inspectGcolBuffer(gcolBytes);
    const dim = (inspected.flags & GCOL_FLAG_DIM2) !== 0 ? 2 : 3;
    gcolInfo = {
      bytes: gcolBytes.byteLength,
      dim,
      payloadHashHex: `0x${inspected.payloadHash.toString(16).padStart(16, '0')}`,
      shapeCount: inspected.shapeCount,
    };
  }

  const dim = gcolInfo?.dim ?? (manifest.dim === 2 ? 2 : 3);
  return {
    dim,
    gcolBytes,
    gcolInfo,
    gcolPath: gcolPathPosix,
    kind,
    manifest,
    path: toPosixRelative(absScenePath, repoRoot),
    schema: manifest.schema ?? 'gerry.scene/1',
  };
}

function resolveWasmFilePath(spec, wasmDir) {
  const normalizedSpec = normalizeHostPath(spec);
  if (
    path.isAbsolute(normalizedSpec) ||
    normalizedSpec.startsWith('.') ||
    normalizedSpec.includes('/') ||
    normalizedSpec.includes('\\')
  ) {
    return path.resolve(process.cwd(), normalizedSpec);
  }
  return path.resolve(wasmDir, normalizedSpec);
}

function stageAndCommitSceneGcol(exportsObj, gcolBytes, fileLabel) {
  if (!gcolBytes) return null;
  if (
    typeof exportsObj.sim_scene_stage_alloc !== 'function' ||
    typeof exportsObj.sim_scene_commit !== 'function'
  ) {
    throw new Error(`Wasm module '${fileLabel}' does not export sim_scene_stage_alloc/sim_scene_commit.`);
  }
  const ptr = exportsObj.sim_scene_stage_alloc(gcolBytes.byteLength);
  if (ptr === 0) {
    throw new Error(`sim_scene_stage_alloc(${gcolBytes.byteLength}) failed for '${fileLabel}'.`);
  }
  new Uint8Array(exportsObj.memory.buffer, ptr, gcolBytes.byteLength).set(gcolBytes);
  const status = exportsObj.sim_scene_commit(gcolBytes.byteLength);
  if (status !== 0) {
    throw new Error(
      `sim_scene_commit failed for '${fileLabel}' with GCOL status=${status} (check 2D/3D dim compatibility).`,
    );
  }
  return {
    status,
    sceneHashHex:
      typeof exportsObj.sim_scene_hash_lo === 'function' &&
      typeof exportsObj.sim_scene_hash_hi === 'function'
        ? formatHexU64(exportsObj.sim_scene_hash_lo(), exportsObj.sim_scene_hash_hi())
        : null,
  };
}

async function benchSimWasmFile(absWasmPath, { label, repoRoot, scene, timing, log }) {
  const buf = fs.readFileSync(absWasmPath);
  const meta = parseWasmMetadata(buf);
  const relPosix = toPosixRelative(absWasmPath, repoRoot);
  const fileName = path.basename(absWasmPath);

  if (log) {
    console.log(`\n=== ${label ?? fileName} ===`);
    console.log(
      `Size: raw=${meta.rawBytes} B, gzip-9=${meta.gzip9Bytes} B, brotli-11=${meta.brotli11Bytes} B`,
    );
    console.log(
      `Memory: ${meta.initMemPages}..${meta.maxMemPages} pages (${((meta.initMemPages * 65536) / (1024 * 1024)).toFixed(2)} MiB), .data=${meta.dataBytes} B across ${meta.dataSegments} segments`,
    );
    console.log(
      `Imports: ${meta.imports.length}, Exports: ${meta.exports.map((e) => e.name).join(', ')}`,
    );
    console.log(`Globals: ${JSON.stringify(meta.globals)}`);
  }

  const tComp0 = process.hrtime.bigint();
  const mod = await WebAssembly.compile(buf);
  const tComp1 = process.hrtime.bigint();
  const compileMs = Number(tComp1 - tComp0) / 1e6;
  if (log) {
    console.log(`WebAssembly.compile: ${compileMs.toFixed(2)} ms`);
  }

  const inst1 = await WebAssembly.instantiate(mod, {});
  const e1 = inst1.exports;

  const abiVersionHex =
    typeof e1.sim_abi_version === 'function'
      ? `0x${(e1.sim_abi_version() >>> 0).toString(16).padStart(8, '0')}`
      : null;
  const featureTableLen =
    typeof e1.sim_feature_table_len === 'function' ? e1.sim_feature_table_len() : null;
  if (log && abiVersionHex !== null) {
    console.log(`sim_abi_version: ${abiVersionHex}, feature_table_len=${featureTableLen}`);
  }

  const sceneCommit = scene ? stageAndCommitSceneGcol(e1, scene.gcolBytes, relPosix) : null;

  // Pass 1: Cold instance (Liftoff -> TurboFan tier-up happening during ticks 0..300)
  const tInit0 = process.hrtime.bigint();
  e1.sim_init();
  const tInit1 = process.hrtime.bigint();
  const coldInitMs = Number(tInit1 - tInit0) / 1e6;

  const initStats = {
    acousticRaysCast: e1.sim_last_acoustic_rays_cast(),
    awakeBodies: e1.sim_awake_body_count(),
    frameArenaUsedBytes: e1.sim_frame_arena_used_bytes(),
    heapUsedBytes: typeof e1.sim_heap_used_bytes === 'function' ? e1.sim_heap_used_bytes() : null,
    staticColliderCount:
      typeof e1.sim_static_collider_count === 'function' ? e1.sim_static_collider_count() : null,
    visibleInstances: e1.sim_visible_instance_count(),
  };

  if (log) {
    const heapStr =
      initStats.heapUsedBytes !== null ? ` heap=${initStats.heapUsedBytes} B` : '';
    console.log(
      `Cold sim_init(): ${coldInitMs.toFixed(2)} ms | awake=${initStats.awakeBodies} vis=${initStats.visibleInstances} rays=${initStats.acousticRaysCast} arena=${initStats.frameArenaUsedBytes} B${heapStr}`,
    );
  }

  const coldTicks = [];
  const snapshots = [];
  const snapSet = new Set([0, 1, 5, 10, 20, 30, 60, 120, 180, 240, 299]);
  for (let i = 0; i < 300; i++) {
    const t0 = process.hrtime.bigint();
    e1.sim_step_frame(1 / 60);
    const t1 = process.hrtime.bigint();
    const us = Number(t1 - t0) / 1e3;
    coldTicks.push(us);
    if (snapSet.has(i)) {
      const snap = {
        arena: e1.sim_frame_arena_used_bytes(),
        awake: e1.sim_awake_body_count(),
        outbox: e1.sim_audio_outbox_len(),
        rays: e1.sim_last_acoustic_rays_cast(),
        tick: i + 1,
        vis: e1.sim_visible_instance_count(),
      };
      if (timing) {
        snap.us = Number(us.toFixed(1));
      }
      snapshots.push({ snap, rawUs: Number(us.toFixed(1)) });
    }
  }

  const coldSummary0_30 = summarizeUs(coldTicks.slice(0, 31));
  const coldSummary31_239 = summarizeUs(coldTicks.slice(31, 240));
  const coldSummary240_300 = summarizeUs(coldTicks.slice(240, 300));
  if (log) {
    console.log('Pass 1 (Cold instance, Liftoff->TurboFan):');
    console.log('  ticks 0..30:   ', fmtSummary(coldSummary0_30));
    console.log('  ticks 31..239: ', fmtSummary(coldSummary31_239));
    console.log('  ticks 240..300:', fmtSummary(coldSummary240_300));
    console.log(
      '  snapshots:',
      JSON.stringify(snapshots.map((s) => ({ ...s.snap, us: s.rawUs }))),
    );
  }

  // Pass 2: Warmed JIT (re-init world on same instance; resets all bodies identically)
  const tInit2_0 = process.hrtime.bigint();
  e1.sim_init();
  const tInit2_1 = process.hrtime.bigint();
  const warmInitMs = Number(tInit2_1 - tInit2_0) / 1e6;
  if (log) {
    console.log(
      `\nWarm-JIT sim_init(): ${warmInitMs.toFixed(2)} ms | awake=${e1.sim_awake_body_count()}`,
    );
  }

  const warmTicks = [];
  for (let i = 0; i < 300; i++) {
    const t0 = process.hrtime.bigint();
    e1.sim_step_frame(1 / 60);
    const t1 = process.hrtime.bigint();
    warmTicks.push(Number(t1 - t0) / 1e3);
  }
  const warmSummary0_30 = summarizeUs(warmTicks.slice(0, 31));
  const warmSummary31_119 = summarizeUs(warmTicks.slice(31, 120));
  const warmSummary120_239 = summarizeUs(warmTicks.slice(120, 240));
  const warmSummary240_300 = summarizeUs(warmTicks.slice(240, 300));
  if (log) {
    console.log('Pass 2 (Warm JIT, fresh sim_init world):');
    console.log('  ticks 0..30:   ', fmtSummary(warmSummary0_30));
    console.log('  ticks 31..119: ', fmtSummary(warmSummary31_119));
    console.log('  ticks 120..239:', fmtSummary(warmSummary120_239));
    console.log('  ticks 240..300:', fmtSummary(warmSummary240_300));
  }

  // Pass 3: Presentation-only cull+nlerp pass (`sim_step_frame(0.0)`) after steady state
  for (let i = 0; i < 10; i++) e1.sim_step_frame(0.0);
  const cullOnly = [];
  for (let i = 0; i < 120; i++) {
    const t0 = process.hrtime.bigint();
    e1.sim_step_frame(0.0);
    const t1 = process.hrtime.bigint();
    cullOnly.push(Number(t1 - t0) / 1e3);
  }
  const cullSummary = summarizeUs(cullOnly);
  if (log) {
    console.log('Pass 3 (Presentation-only sim_step_frame(0.0), cull+nlerp):');
    console.log('  120 frames:    ', fmtSummary(cullSummary));
  }

  // Pass 4: Batched 100-tick loop to reduce hrtime overhead check
  e1.sim_init();
  const batch0 = process.hrtime.bigint();
  for (let i = 0; i < 30; i++) e1.sim_step_frame(1 / 60);
  const batch1 = process.hrtime.bigint();
  for (let i = 30; i < 240; i++) e1.sim_step_frame(1 / 60);
  const batch2 = process.hrtime.bigint();
  for (let i = 240; i < 300; i++) e1.sim_step_frame(1 / 60);
  const batch3 = process.hrtime.bigint();
  const batch030MeanUs = Number(batch1 - batch0) / 1e3 / 30;
  const batch30_240MeanUs = Number(batch2 - batch1) / 1e3 / 210;
  const batch240_300MeanUs = Number(batch3 - batch2) / 1e3 / 60;
  if (log) {
    console.log(
      `Batched means: ticks 0..30=${batch030MeanUs.toFixed(1)} us, ticks 30..240=${batch30_240MeanUs.toFixed(1)} us, ticks 240..300=${batch240_300MeanUs.toFixed(1)} us`,
    );
  }

  const finalBytes = e1.memory.buffer.byteLength;
  const finalPages = finalBytes / 65536;
  const finalFrameArenaUsedBytes = e1.sim_frame_arena_used_bytes();
  const finalHeapUsedBytes =
    typeof e1.sim_heap_used_bytes === 'function' ? e1.sim_heap_used_bytes() : null;
  const finalStateHashHex =
    typeof e1.sim_state_hash_lo === 'function' && typeof e1.sim_state_hash_hi === 'function'
      ? formatHexU64(e1.sim_state_hash_lo(), e1.sim_state_hash_hi())
      : null;
  const sceneHashHex =
    sceneCommit?.sceneHashHex ??
    (typeof e1.sim_scene_hash_lo === 'function' && typeof e1.sim_scene_hash_hi === 'function'
      ? formatHexU64(e1.sim_scene_hash_lo(), e1.sim_scene_hash_hi())
      : null);

  if (log) {
    console.log(`Final memory pages: ${finalPages} (${finalBytes} B)`);
  }

  const memoryStats = {
    dataBytes: meta.dataBytes,
    dataSegments: meta.dataSegments,
    finalBytes,
    finalPages,
    fixedMemoryContractOk: finalPages === meta.initMemPages,
    frameArenaUsedBytes: finalFrameArenaUsedBytes,
    heapUsedBytes: finalHeapUsedBytes,
    initBytes: meta.initMemPages * 65536,
    initMiB: Number(((meta.initMemPages * 65536) / (1024 * 1024)).toFixed(2)),
    initPages: meta.initMemPages,
    maxPages: meta.maxMemPages,
  };

  const benchmark = {
    coldTicks: 300,
    cullFrames: 120,
    init: initStats,
    sceneHashHex,
    snapshots: snapshots.map((s) => s.snap),
    stateHashHex: finalStateHashHex,
    warmTicks: 300,
  };

  if (timing) {
    benchmark.timing = {
      batchedMeansUs: {
        ticks0_30: Number(batch030MeanUs.toFixed(3)),
        ticks30_240: Number(batch30_240MeanUs.toFixed(3)),
        ticks240_300: Number(batch240_300MeanUs.toFixed(3)),
      },
      coldInitMs: Number(coldInitMs.toFixed(3)),
      coldPass: {
        ticks0_30: coldSummary0_30,
        ticks31_239: coldSummary31_239,
        ticks240_300: coldSummary240_300,
      },
      compileMs: Number(compileMs.toFixed(3)),
      cullOnly: cullSummary,
      warmInitMs: Number(warmInitMs.toFixed(3)),
      warmPass: {
        ticks0_30: warmSummary0_30,
        ticks31_119: warmSummary31_119,
        ticks120_239: warmSummary120_239,
        ticks240_300: warmSummary240_300,
      },
    };
  }

  return {
    abi: {
      abiVersionHex,
      featureTableLen,
    },
    benchmark,
    exports: meta.exports.map((e) => e.name).sort(),
    globals: meta.globals,
    importsCount: meta.imports.length,
    memory: memoryStats,
    name: fileName,
    path: relPosix,
    role: 'sim',
    size: {
      brotli11Bytes: meta.brotli11Bytes,
      gzip9Bytes: meta.gzip9Bytes,
      rawBytes: meta.rawBytes,
    },
    _timingRaw: {
      batch240_300MeanUs,
      batch30_240MeanUs,
      cullOnly: cullSummary,
      warm120_239: warmSummary120_239,
    },
    _meta: meta,
  };
}

async function inspectAudioDspWasm(absWasmPath, { repoRoot, timing, log }) {
  const buf = fs.readFileSync(absWasmPath);
  const meta = parseWasmMetadata(buf);
  const relPosix = toPosixRelative(absWasmPath, repoRoot);

  const tComp0 = process.hrtime.bigint();
  const mod = await WebAssembly.compile(buf);
  const tComp1 = process.hrtime.bigint();
  const compileMs = Number(tComp1 - tComp0) / 1e6;

  const inst = await WebAssembly.instantiate(mod, {});
  const e = inst.exports;
  const dspVer =
    typeof e.dsp_abi_version === 'function'
      ? `0x${(e.dsp_abi_version() >>> 0).toString(16).padStart(8, '0')}`
      : 'missing';

  if (log) {
    console.log('\n=== gerry_audio_dsp.wasm ===');
    console.log(
      `raw=${buf.length} B, gzip-9=${meta.gzip9Bytes} B, brotli-11=${meta.brotli11Bytes} B, dsp_abi_version=${dspVer}`,
    );
  }

  const finalBytes = e.memory ? e.memory.buffer.byteLength : meta.initMemPages * 65536;
  const finalPages = finalBytes / 65536;

  const benchmark = {
    dspAbiVersionHex: dspVer,
  };
  if (timing) {
    benchmark.timing = {
      compileMs: Number(compileMs.toFixed(3)),
    };
  }

  return {
    abi: {
      abiVersionHex: dspVer,
    },
    benchmark,
    exports: meta.exports.map((ex) => ex.name).sort(),
    globals: meta.globals,
    importsCount: meta.imports.length,
    memory: {
      dataBytes: meta.dataBytes,
      dataSegments: meta.dataSegments,
      finalBytes,
      finalPages,
      fixedMemoryContractOk: finalPages === meta.initMemPages,
      initBytes: meta.initMemPages * 65536,
      initMiB: Number(((meta.initMemPages * 65536) / (1024 * 1024)).toFixed(2)),
      initPages: meta.initMemPages,
      maxPages: meta.maxMemPages,
    },
    name: path.basename(absWasmPath),
    path: relPosix,
    role: 'audio-dsp',
    size: {
      brotli11Bytes: meta.brotli11Bytes,
      gzip9Bytes: meta.gzip9Bytes,
      rawBytes: meta.rawBytes,
    },
  };
}

function pctDelta(cand, base) {
  return base > 0 ? ((cand - base) / base) * 100 : 0;
}

export function parseArgs(argv) {
  const opts = {
    compare: null,
    help: false,
    json: false,
    root: DEFAULT_REPO_ROOT,
    scene: '',
    timing: false,
    wasmDir: '',
  };

  let i = argv[0] === '--' ? 1 : 0;
  for (; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') {
      opts.help = true;
    } else if (raw === '--json') {
      opts.json = true;
    } else if (raw === '--timing') {
      opts.timing = true;
    } else if (raw === '--scene' || raw.startsWith('--scene=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing or invalid value for --scene');
      }
      opts.scene = val;
    } else if (raw === '--wasm-dir' || raw.startsWith('--wasm-dir=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing or invalid value for --wasm-dir');
      }
      opts.wasmDir = val;
    } else if (raw === '--root' || raw.startsWith('--root=')) {
      const val = raw.includes('=') ? raw.slice(raw.indexOf('=') + 1) : argv[++i];
      if (!val || val.startsWith('-')) {
        throw new Error('Missing or invalid value for --root');
      }
      opts.root = path.resolve(normalizeHostPath(val));
    } else if (raw === '--compare') {
      const basePath = argv[++i];
      const candPath = argv[++i];
      if (!basePath || !candPath || basePath.startsWith('-') || candPath.startsWith('-')) {
        throw new Error(
          'Usage: node scripts/bench-sim-wasm.mjs --compare <baseline.wasm> <candidate.wasm>',
        );
      }
      opts.compare = [basePath, candPath];
    } else {
      throw new Error(`Unknown argument '${raw}'.`);
    }
  }
  return opts;
}

export async function runBenchSimWasm({
  compare = null,
  json = false,
  repoRoot = DEFAULT_REPO_ROOT,
  scene = '',
  timing = false,
  wasmDir = '',
} = {}) {
  const resolvedRoot = path.resolve(normalizeHostPath(repoRoot));
  const resolvedWasmDir = wasmDir
    ? path.resolve(resolvedRoot, normalizeHostPath(wasmDir))
    : path.resolve(resolvedRoot, 'packages/abi/wasm');
  const log = !json;

  if (log) {
    console.log(`Node ${process.version} (${process.arch} ${process.platform})`);
  }

  const loadedScene = scene ? loadSceneForBench(scene, resolvedRoot) : null;
  if (log && loadedScene) {
    console.log(
      `Scene: ${loadedScene.path} (${loadedScene.kind}, dim=${loadedScene.dim}, gcol=${loadedScene.gcolPath ?? 'none'})`,
    );
  }

  const wasmFiles = [];
  let comparison = null;

  if (compare) {
    const [baseSpec, candSpec] = compare;
    const baseAbs = resolveWasmFilePath(baseSpec, resolvedWasmDir);
    const candAbs = resolveWasmFilePath(candSpec, resolvedWasmDir);
    const base = await benchSimWasmFile(baseAbs, {
      label: `BASELINE: ${baseSpec}`,
      repoRoot: resolvedRoot,
      scene: loadedScene,
      timing,
      log,
    });
    const cand = await benchSimWasmFile(candAbs, {
      label: `CANDIDATE: ${candSpec}`,
      repoRoot: resolvedRoot,
      scene: loadedScene,
      timing,
      log,
    });

    const dBatchSteady = pctDelta(cand._timingRaw.batch30_240MeanUs, base._timingRaw.batch30_240MeanUs);
    const dBatchSleep = pctDelta(cand._timingRaw.batch240_300MeanUs, base._timingRaw.batch240_300MeanUs);
    const dWarm = pctDelta(cand._timingRaw.warm120_239.mean, base._timingRaw.warm120_239.mean);
    const dCull = pctDelta(cand._timingRaw.cullOnly.mean, base._timingRaw.cullOnly.mean);
    const dSize = pctDelta(cand._meta.rawBytes, base._meta.rawBytes);

    if (log) {
      console.log('\n=== COMPARISON SUMMARY (Candidate vs Baseline) ===');
      console.log(
        `Size raw: ${base._meta.rawBytes} B -> ${cand._meta.rawBytes} B (${dSize >= 0 ? '+' : ''}${dSize.toFixed(2)}%)`,
      );
      console.log(
        `Batched ticks 30..240: ${base._timingRaw.batch30_240MeanUs.toFixed(1)} us -> ${cand._timingRaw.batch30_240MeanUs.toFixed(1)} us (${dBatchSteady >= 0 ? '+' : ''}${dBatchSteady.toFixed(2)}%)`,
      );
      console.log(
        `Batched ticks 240..300: ${base._timingRaw.batch240_300MeanUs.toFixed(1)} us -> ${cand._timingRaw.batch240_300MeanUs.toFixed(1)} us (${dBatchSleep >= 0 ? '+' : ''}${dBatchSleep.toFixed(2)}%)`,
      );
      console.log(
        `Warm JIT 120..239: ${base._timingRaw.warm120_239.mean.toFixed(1)} us -> ${cand._timingRaw.warm120_239.mean.toFixed(1)} us (${dWarm >= 0 ? '+' : ''}${dWarm.toFixed(2)}%)`,
      );
      console.log(
        `Cull/interp 0.0dt: ${base._timingRaw.cullOnly.mean.toFixed(1)} us -> ${cand._timingRaw.cullOnly.mean.toFixed(1)} us (${dCull >= 0 ? '+' : ''}${dCull.toFixed(2)}%)`,
      );
    }

    comparison = {
      baseline: base.path,
      candidate: cand.path,
      sizeDeltaPct: Number(dSize.toFixed(2)),
      stateHashMatch: base.benchmark.stateHashHex === cand.benchmark.stateHashHex,
    };
    if (timing) {
      comparison.timingDeltasPct = {
        batchedTicks30_240: Number(dBatchSteady.toFixed(2)),
        batchedTicks240_300: Number(dBatchSleep.toFixed(2)),
        cullOnly: Number(dCull.toFixed(2)),
        warmJit120_239: Number(dWarm.toFixed(2)),
      };
    }

    for (const entry of [base, cand]) {
      const { _meta, _timingRaw, ...publicEntry } = entry;
      wasmFiles.push(publicEntry);
    }
  } else {
    const candidates =
      loadedScene?.dim === 2
        ? ['gerry_sim_2d_simd128.wasm', 'gerry_sim_2d_relaxed.wasm']
        : loadedScene?.dim === 3
          ? ['gerry_sim_simd128.wasm', 'gerry_sim_relaxed.wasm']
          : [
              'gerry_sim_simd128.wasm',
              'gerry_sim_relaxed.wasm',
              'gerry_sim_2d_simd128.wasm',
              'gerry_sim_2d_relaxed.wasm',
            ];

    for (const file of candidates) {
      const absPath = path.resolve(resolvedWasmDir, file);
      if (!fs.existsSync(absPath)) continue;
      const res = await benchSimWasmFile(absPath, {
        label: file,
        repoRoot: resolvedRoot,
        scene: loadedScene,
        timing,
        log,
      });
      const { _meta, _timingRaw, ...publicEntry } = res;
      wasmFiles.push(publicEntry);
    }

    const dspPath = path.resolve(resolvedWasmDir, 'gerry_audio_dsp.wasm');
    if (fs.existsSync(dspPath)) {
      const dspEntry = await inspectAudioDspWasm(dspPath, {
        repoRoot: resolvedRoot,
        timing,
        log,
      });
      wasmFiles.push(dspEntry);
    }
  }

  wasmFiles.sort((a, b) => a.path.localeCompare(b.path));

  const perFileMemory = {};
  let maxInitBytes = 0;
  let maxFinalBytes = 0;
  let allFixedMemoryContractsOk = true;
  for (const f of wasmFiles) {
    perFileMemory[f.name] = f.memory;
    if (f.memory.initBytes > maxInitBytes) maxInitBytes = f.memory.initBytes;
    if (f.memory.finalBytes > maxFinalBytes) maxFinalBytes = f.memory.finalBytes;
    if (!f.memory.fixedMemoryContractOk) allFixedMemoryContractsOk = false;
  }

  const payload = {
    benchmark: {
      comparison,
      mode: compare ? 'compare' : 'default',
      timingIncluded: Boolean(timing),
      wasmFileCount: wasmFiles.length,
    },
    memory: {
      allFixedMemoryContractsOk,
      maxFinalBytes,
      maxInitBytes,
      perFile: perFileMemory,
    },
    schemaVersion: 1,
    wasmFiles,
  };

  if (loadedScene) {
    payload.scene = {
      dim: loadedScene.dim,
      gcolInfo: loadedScene.gcolInfo,
      gcolPath: loadedScene.gcolPath,
      kind: loadedScene.kind,
      path: loadedScene.path,
      schema: loadedScene.schema,
    };
  }

  return canonicalSortJson(payload);
}

const isMain =
  Boolean(process.argv[1]) &&
  (process.platform === 'win32'
    ? path.resolve(process.argv[1]).toLowerCase() === path.resolve(__filename).toLowerCase()
    : path.resolve(process.argv[1]) === path.resolve(__filename));

if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(
        'Usage: node scripts/bench-sim-wasm.mjs [--json] [--timing] [--scene <path.gscene.json|.gscnb>] [--compare <baseline.wasm> <candidate.wasm>] [--wasm-dir <dir>] [--root <dir>]',
      );
      process.exit(0);
    }
    const report = await runBenchSimWasm({
      compare: opts.compare,
      json: opts.json,
      repoRoot: opts.root,
      scene: opts.scene,
      timing: opts.timing,
      wasmDir: opts.wasmDir,
    });
    if (opts.json) {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    }
  } catch (err) {
    console.error(`[bench-sim-wasm] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
