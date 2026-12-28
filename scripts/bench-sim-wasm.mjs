import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const WASM_DIR = new URL('../packages/abi/wasm/', import.meta.url);

function parseWasmMetadata(buf) {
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
      // Import section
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
      // Memory section
      const count = readVarUint();
      for (let i = 0; i < count; i++) {
        const flags = readVarUint();
        initMemPages = readVarUint();
        if (flags & 1) maxMemPages = readVarUint();
      }
    } else if (id === 6) {
      // Global section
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
      // Export section
      const count = readVarUint();
      for (let i = 0; i < count; i++) {
        const name = readStr();
        const kind = buf[off++];
        const index = readVarUint();
        exports.push({ name, kind, index });
      }
    } else if (id === 11) {
      // Data section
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

function resolveWasmPath(spec) {
  if (path.isAbsolute(spec) || spec.startsWith('.') || spec.includes('/') || spec.includes('\\')) {
    return path.resolve(process.cwd(), spec);
  }
  return new URL(spec, WASM_DIR);
}

async function benchWasm(filename, label = filename) {
  const wasmUrl = resolveWasmPath(filename);
  const buf = fs.readFileSync(wasmUrl);
  const meta = parseWasmMetadata(buf);
  console.log(`\n=== ${label} ===`);
  console.log(
    `Size: raw=${meta.rawBytes} B, gzip-9=${meta.gzip9Bytes} B, brotli-11=${meta.brotli11Bytes} B`,
  );
  console.log(
    `Memory: ${meta.initMemPages}..${meta.maxMemPages} pages (${((meta.initMemPages * 65536) / (1024 * 1024)).toFixed(2)} MiB), .data=${meta.dataBytes} B across ${meta.dataSegments} segments`,
  );
  console.log(`Imports: ${meta.imports.length}, Exports: ${meta.exports.map((e) => e.name).join(', ')}`);
  console.log(`Globals: ${JSON.stringify(meta.globals)}`);

  const tComp0 = process.hrtime.bigint();
  const mod = await WebAssembly.compile(buf);
  const tComp1 = process.hrtime.bigint();
  console.log(`WebAssembly.compile: ${(Number(tComp1 - tComp0) / 1e6).toFixed(2)} ms`);

  // Pass 1: Cold instance (Liftoff -> TurboFan tier-up happening during ticks 0..300)
  const inst1 = await WebAssembly.instantiate(mod, {});
  const e1 = inst1.exports;
  if (typeof e1.sim_abi_version === 'function') {
    console.log(
      `sim_abi_version: 0x${(e1.sim_abi_version() >>> 0).toString(16).padStart(8, '0')}, feature_table_len=${e1.sim_feature_table_len()}`,
    );
  }

  const tInit0 = process.hrtime.bigint();
  e1.sim_init();
  const tInit1 = process.hrtime.bigint();
  const heapStr =
    typeof e1.sim_heap_used_bytes === 'function' ? ` heap=${e1.sim_heap_used_bytes()} B` : '';
  console.log(
    `Cold sim_init(): ${(Number(tInit1 - tInit0) / 1e6).toFixed(2)} ms | awake=${e1.sim_awake_body_count()} vis=${e1.sim_visible_instance_count()} rays=${e1.sim_last_acoustic_rays_cast()} arena=${e1.sim_frame_arena_used_bytes()} B${heapStr}`,
  );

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
      snapshots.push({
        tick: i + 1,
        us: Number(us.toFixed(1)),
        awake: e1.sim_awake_body_count(),
        vis: e1.sim_visible_instance_count(),
        rays: e1.sim_last_acoustic_rays_cast(),
        arena: e1.sim_frame_arena_used_bytes(),
        outbox: e1.sim_audio_outbox_len(),
      });
    }
  }
  console.log('Pass 1 (Cold instance, Liftoff->TurboFan):');
  console.log('  ticks 0..30:   ', fmtSummary(summarizeUs(coldTicks.slice(0, 31))));
  console.log('  ticks 31..239: ', fmtSummary(summarizeUs(coldTicks.slice(31, 240))));
  console.log('  ticks 240..300:', fmtSummary(summarizeUs(coldTicks.slice(240, 300))));
  console.log('  snapshots:', JSON.stringify(snapshots));

  // Pass 2: Warmed JIT (re-init world on same instance; resets all 10k bodies identically)
  const tInit2_0 = process.hrtime.bigint();
  e1.sim_init();
  const tInit2_1 = process.hrtime.bigint();
  console.log(
    `\nWarm-JIT sim_init(): ${(Number(tInit2_1 - tInit2_0) / 1e6).toFixed(2)} ms | awake=${e1.sim_awake_body_count()}`,
  );

  const warmTicks = [];
  for (let i = 0; i < 300; i++) {
    const t0 = process.hrtime.bigint();
    e1.sim_step_frame(1 / 60);
    const t1 = process.hrtime.bigint();
    warmTicks.push(Number(t1 - t0) / 1e3);
  }
  console.log('Pass 2 (Warm JIT, fresh sim_init world):');
  console.log('  ticks 0..30:   ', fmtSummary(summarizeUs(warmTicks.slice(0, 31))));
  console.log('  ticks 31..119: ', fmtSummary(summarizeUs(warmTicks.slice(31, 120))));
  console.log('  ticks 120..239:', fmtSummary(summarizeUs(warmTicks.slice(120, 240))));
  console.log('  ticks 240..300:', fmtSummary(summarizeUs(warmTicks.slice(240, 300))));

  // Pass 3: Presentation-only cull+nlerp pass (`sim_step_frame(0.0)`) after steady state
  for (let i = 0; i < 10; i++) e1.sim_step_frame(0.0);
  const cullOnly = [];
  for (let i = 0; i < 120; i++) {
    const t0 = process.hrtime.bigint();
    e1.sim_step_frame(0.0);
    const t1 = process.hrtime.bigint();
    cullOnly.push(Number(t1 - t0) / 1e3);
  }
  console.log('Pass 3 (Presentation-only sim_step_frame(0.0), cull+nlerp):');
  console.log('  120 frames:    ', fmtSummary(summarizeUs(cullOnly)));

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
  console.log(
    `Batched means: ticks 0..30=${batch030MeanUs.toFixed(1)} us, ticks 30..240=${batch30_240MeanUs.toFixed(1)} us, ticks 240..300=${batch240_300MeanUs.toFixed(1)} us`,
  );

  // Verify fixed-memory contract (pages did not grow)
  console.log(`Final memory pages: ${e1.memory.buffer.byteLength / 65536} (${e1.memory.buffer.byteLength} B)`);

  return {
    meta,
    warm120_239: summarizeUs(warmTicks.slice(120, 240)),
    warm240_300: summarizeUs(warmTicks.slice(240, 300)),
    cullOnly: summarizeUs(cullOnly),
    batch30_240MeanUs,
    batch240_300MeanUs,
  };
}

function pctDelta(cand, base) {
  return base > 0 ? ((cand - base) / base) * 100 : 0;
}

console.log(`Node ${process.version} (${process.arch} ${process.platform})`);
const argv = process.argv.slice(2);
const cmpIdx = argv.indexOf('--compare');
if (cmpIdx !== -1) {
  const basePath = argv[cmpIdx + 1];
  const candPath = argv[cmpIdx + 2];
  if (!basePath || !candPath) {
    throw new Error('Usage: node scripts/bench-sim-wasm.mjs --compare <baseline.wasm> <candidate.wasm>');
  }
  const base = await benchWasm(basePath, `BASELINE: ${basePath}`);
  const cand = await benchWasm(candPath, `CANDIDATE: ${candPath}`);
  const dBatchSteady = pctDelta(cand.batch30_240MeanUs, base.batch30_240MeanUs);
  const dBatchSleep = pctDelta(cand.batch240_300MeanUs, base.batch240_300MeanUs);
  const dWarm = pctDelta(cand.warm120_239.mean, base.warm120_239.mean);
  const dCull = pctDelta(cand.cullOnly.mean, base.cullOnly.mean);
  const dSize = pctDelta(cand.meta.rawBytes, base.meta.rawBytes);
  console.log('\n=== COMPARISON SUMMARY (Candidate vs Baseline) ===');
  console.log(
    `Size raw: ${base.meta.rawBytes} B -> ${cand.meta.rawBytes} B (${dSize >= 0 ? '+' : ''}${dSize.toFixed(2)}%)`,
  );
  console.log(
    `Batched ticks 30..240: ${base.batch30_240MeanUs.toFixed(1)} us -> ${cand.batch30_240MeanUs.toFixed(1)} us (${dBatchSteady >= 0 ? '+' : ''}${dBatchSteady.toFixed(2)}%)`,
  );
  console.log(
    `Batched ticks 240..300: ${base.batch240_300MeanUs.toFixed(1)} us -> ${cand.batch240_300MeanUs.toFixed(1)} us (${dBatchSleep >= 0 ? '+' : ''}${dBatchSleep.toFixed(2)}%)`,
  );
  console.log(
    `Warm JIT 120..239: ${base.warm120_239.mean.toFixed(1)} us -> ${cand.warm120_239.mean.toFixed(1)} us (${dWarm >= 0 ? '+' : ''}${dWarm.toFixed(2)}%)`,
  );
  console.log(
    `Cull/interp 0.0dt: ${base.cullOnly.mean.toFixed(1)} us -> ${cand.cullOnly.mean.toFixed(1)} us (${dCull >= 0 ? '+' : ''}${dCull.toFixed(2)}%)`,
  );
} else {
  await benchWasm('gerry_sim_simd128.wasm');
  await benchWasm('gerry_sim_relaxed.wasm');
  for (const extra of ['gerry_sim_2d_simd128.wasm', 'gerry_sim_2d_relaxed.wasm']) {
    if (fs.existsSync(new URL(extra, WASM_DIR))) {
      await benchWasm(extra);
    }
  }

  const dspBuf = fs.readFileSync(new URL('gerry_audio_dsp.wasm', WASM_DIR));
  const dspMod = await WebAssembly.compile(dspBuf);
  const dspInst = await WebAssembly.instantiate(dspMod, {});
  const dspVer =
    typeof dspInst.exports.dsp_abi_version === 'function'
      ? `0x${(dspInst.exports.dsp_abi_version() >>> 0).toString(16).padStart(8, '0')}`
      : 'missing';
  console.log('\n=== gerry_audio_dsp.wasm ===');
  console.log(
    `raw=${dspBuf.length} B, gzip-9=${zlib.gzipSync(dspBuf, { level: 9 }).length} B, brotli-11=${zlib.brotliCompressSync(dspBuf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }).length} B, dsp_abi_version=${dspVer}`,
  );
}
