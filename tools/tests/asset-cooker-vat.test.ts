import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { parseKtx2Header } from '../../packages/renderer-webgpu/src/asset-cooker-core.js';
import { inspectKtx2File } from '../asset-cooker/cli.mjs';
import { parseGlb } from '../asset-cooker/gltf/read-glb.mjs';
import { buildProceduralCapsuleWormGlb } from '../asset-cooker/gltf/synth-fixtures.mjs';
import {
  VAT_TEXTURE_WIDTH,
  cookVat,
  inspectVatFile,
} from '../asset-cooker/vat/bake.mjs';
import { decodeF16, encodeF16Rne, encodeVatF16 } from '../asset-cooker/vat/f16.mjs';
import {
  KTX2_SUPERCOMPRESSION_NONE,
  KTX2_SUPERCOMPRESSION_ZSTD,
  VK_FORMAT_R16G16B16A16_SFLOAT,
  VK_FORMAT_R32G32B32A32_SFLOAT,
  VK_FORMAT_R8G8B8A8_UNORM,
  writeKtx2Container,
} from '../asset-cooker/vat/ktx2-write.mjs';
import { decodeOctUnorm8, encodeOctUnorm8 } from '../asset-cooker/vat/oct.mjs';
import { packGlbFromParts } from './fixtures/make-fixtures.js';

const REPO_ROOT = resolve(import.meta.dirname, '../..');
const CLI_PATH = resolve(REPO_ROOT, 'tools/asset-cooker/cli.mjs');
const WORM_FIXTURE_PATH = resolve(REPO_ROOT, 'tools/tests/fixtures/capsule-worm.glb');

const requireFromRenderer = createRequire(resolve(REPO_ROOT, 'packages/renderer-webgpu/package.json'));

interface KtxParseModule {
  read: (data: Uint8Array) => {
    vkFormat: number;
    pixelWidth: number;
    pixelHeight: number;
    dataFormatDescriptor: Array<{ colorPrimaries: number }>;
    levels: Array<{ levelData: Uint8Array; uncompressedByteLength: number }>;
  };
}

let cachedKtxParse: KtxParseModule | null = null;
async function getKtxParse(): Promise<KtxParseModule> {
  if (!cachedKtxParse) {
    cachedKtxParse = (await import(
      pathToFileURL(requireFromRenderer.resolve('three/addons/libs/ktx-parse.module.js')).href
    )) as KtxParseModule;
  }
  return cachedKtxParse;
}

function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function mulMat4(a: Float64Array, b: Float64Array): Float64Array {
  const out = new Float64Array(16);
  for (let col = 0; col < 4; col++) {
    const o = col * 4;
    for (let row = 0; row < 4; row++) {
      out[o + row] =
        a[row]! * b[o]! +
        a[4 + row]! * b[o + 1]! +
        a[8 + row]! * b[o + 2]! +
        a[12 + row]! * b[o + 3]!;
    }
  }
  return out;
}

function makeRotXMat4(angleRad: number, ty: number): Float64Array {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  return new Float64Array([
    1, 0, 0, 0,
    0, c, s, 0,
    0, -s, c, 0,
    0, ty, 0, 1,
  ]);
}

function makeRotZMat4(angleRad: number, ty: number): Float64Array {
  const c = Math.cos(angleRad);
  const s = Math.sin(angleRad);
  return new Float64Array([
    c, s, 0, 0,
    -s, c, 0, 0,
    0, 0, 1, 0,
    0, ty, 0, 1,
  ]);
}

function makeTransMat4(tx: number, ty: number, tz: number): Float64Array {
  return new Float64Array([
    1, 0, 0, 0,
    0, 1, 0, 0,
    0, 0, 1, 0,
    tx, ty, tz, 1,
  ]);
}

/**
 * Completely independent closed-form analytical evaluator for the 5-joint capsule-worm fixture.
 * Used to cross-check cooked VAT texels without sharing any code with `vat/eval.mjs`.
 */
function analyticWormWorldPos(
  bindX: number,
  bindY: number,
  bindZ: number,
  clip: 'idle' | 'walk' | 'attack',
  timeSec: number,
  stripXz: boolean,
): [number, number, number] {
  const jointYs = [0.0, 0.35, 0.70, 1.05, 1.40];
  const tJoint = Math.max(0, Math.min(4, bindY / 0.35));
  const j0 = Math.min(3, Math.floor(tJoint));
  const j1 = j0 + 1;
  const w1 = tJoint - j0;
  const w0 = 1 - w1;

  // Triangle-wave interpolation helper matching the piecewise-linear keyframes in synth-fixtures
  const triWave = (u: number, amp: number) => {
    // Keyframes at u = 0, 0.25, 0.5, 0.75, 1.0 -> 0, +amp, 0, -amp, 0
    if (u <= 0.25) return (u / 0.25) * amp;
    if (u <= 0.5) return (1 - (u - 0.25) / 0.25) * amp;
    if (u <= 0.75) return -((u - 0.5) / 0.25) * amp;
    return -(1 - (u - 0.75) / 0.25) * amp;
  };

  let rootTx = 0;
  let rootTy = 0;
  let rootTz = 0;
  let r1x = 0;
  let r2z = 0;
  let r3x = 0;

  if (clip === 'idle') {
    r2z = triWave(timeSec / 1.0, 0.15);
  } else if (clip === 'walk') {
    const u = timeSec / 0.8;
    // Keyframes at 0, 0.25, 0.5, 0.75, 1.0
    const seg = Math.min(3, Math.floor(u * 4));
    const localU = u * 4 - seg;
    const yKeys = [0, 0.03, 0, 0.03, 0];
    rootTy = yKeys[seg]! + localU * (yKeys[seg + 1]! - yKeys[seg]!);
    rootTz = stripXz ? 0 : u * 1.2;
    r1x = triWave(u, 0.22);
    r3x = triWave(u, -0.28);
  } else {
    // attack: 0 -> 0.55 at 0.25 -> 0.1 at 0.5
    if (timeSec <= 0.25) r1x = (timeSec / 0.25) * 0.55;
    else r1x = 0.55 + ((timeSec - 0.25) / 0.25) * (0.1 - 0.55);
  }

  const w0Mat = makeTransMat4(rootTx, rootTy, rootTz);
  const w1Mat = mulMat4(w0Mat, makeRotXMat4(r1x, 0.35));
  const w2Mat = mulMat4(w1Mat, makeRotZMat4(r2z, 0.35));
  const w3Mat = mulMat4(w2Mat, makeRotXMat4(r3x, 0.35));
  const w4Mat = mulMat4(w3Mat, makeTransMat4(0, 0.35, 0));

  const jointWorlds = [w0Mat, w1Mat, w2Mat, w3Mat, w4Mat];
  const applySkin = (j: number): [number, number, number] => {
    const m = jointWorlds[j]!;
    const ly = bindY - jointYs[j]!;
    return [
      m[0]! * bindX + m[4]! * ly + m[8]! * bindZ + m[12]!,
      m[1]! * bindX + m[5]! * ly + m[9]! * bindZ + m[13]!,
      m[2]! * bindX + m[6]! * ly + m[10]! * bindZ + m[14]!,
    ];
  };

  const p0 = applySkin(j0);
  const p1 = applySkin(j1);
  return [
    w0 * p0[0] + w1 * p1[0],
    w0 * p0[1] + w1 * p1[1],
    w0 * p0[2] + w1 * p1[2],
  ];
}

describe('VAT Cooker Encoders (IEEE f16 RNE, Octahedral Normal, KTX2 Writer)', () => {
  it('round-trips all 65,536 IEEE f16 bit patterns, handles RNE ties-to-even, and rejects non-finite inputs', () => {
    for (let bits = 0; bits < 65536; bits++) {
      const val = decodeF16(bits);
      if (!Number.isFinite(val)) {
        expect(() => encodeF16Rne(val)).toThrow(/Non-finite/i);
        continue;
      }
      // Skip -0 sign check for generic value 0 (decodeF16(0x8000) === -0, encoded === 0x8000)
      const reencoded = encodeF16Rne(val);
      expect(reencoded).toBe(bits);
    }

    // Exact RNE tie-to-even verification around 1.0 (ulp = 2^-10 = 1/1024)
    expect(encodeF16Rne(1.0 + 2 ** -11)).toBe(0x3c00); // tie -> even LSB 0
    expect(encodeF16Rne(1.0 + 2 ** -10 + 2 ** -11)).toBe(0x3c02); // tie -> even LSB 2
    expect(encodeF16Rne(2 ** -25)).toBe(0x0000); // subnormal tie -> 0 (even)
    expect(encodeF16Rne(3 * 2 ** -25)).toBe(0x0002); // subnormal tie -> 2*2^-24 (even)
    expect(encodeF16Rne(2 ** -25 + 2 ** -50)).toBe(0x0001); // above tie -> round up

    // Overflow & VAT clamp guard
    expect(encodeF16Rne(65520)).toBe(0x7c00);
    expect(() => encodeVatF16(65520)).toThrow(/overflows/i);
    expect(() => encodeVatF16(NaN)).toThrow(/Non-finite/i);
  });

  it('encodes & decodes octahedral normals within 8-bit octahedral geometric bounds (mean <= 0.35 deg, max <= 0.65 deg)', () => {
    let maxDeg = 0;
    let sumDeg = 0;
    let count = 0;
    for (let r = 0; r <= 24; r++) {
      const phi = (r / 24) * Math.PI;
      for (let s = 0; s < 48; s++) {
        const theta = (s / 48) * Math.PI * 2;
        const nx = Math.sin(phi) * Math.cos(theta);
        const ny = Math.cos(phi);
        const nz = Math.sin(phi) * Math.sin(theta);
        const [er, eg] = encodeOctUnorm8(nx, ny, nz);
        const [dx, dy, dz] = decodeOctUnorm8(er, eg);
        const dot = Math.max(-1, Math.min(1, nx * dx + ny * dy + nz * dz));
        const deg = (Math.acos(dot) * 180) / Math.PI;
        if (deg > maxDeg) maxDeg = deg;
        sumDeg += deg;
        count++;
      }
    }
    expect(sumDeg / count).toBeLessThanOrEqual(0.35);
    expect(maxDeg).toBeLessThanOrEqual(0.65);
  });

  it('writes valid KTX2 containers readable by inspectKtx2File, parseKtx2Header, and ktx-parse', async () => {
    const { read: readKtx2Container } = await getKtxParse();
    const tmpDir = mkdtempSync(join(tmpdir(), 'gerry-ktx2-vat-'));
    try {
      const payload16 = new Uint8Array(VAT_TEXTURE_WIDTH * 2 * 8);
      new Uint16Array(payload16.buffer).fill(0x3c00);

      for (const sc of ['none', 'zstd'] as const) {
        const ktxBytes = writeKtx2Container({
          vkFormat: VK_FORMAT_R16G16B16A16_SFLOAT,
          pixelWidth: VAT_TEXTURE_WIDTH,
          pixelHeight: 2,
          payload: payload16,
          supercompression: sc,
        });

        const path = join(tmpDir, `pos_${sc}.ktx2`);
        writeFileSync(path, ktxBytes);

        const cliInfo = inspectKtx2File(path);
        expect(cliInfo.width).toBe(VAT_TEXTURE_WIDTH);
        expect(cliInfo.height).toBe(2);
        expect(cliInfo.mipLevels).toBe(1);

        const hdr = parseKtx2Header(ktxBytes);
        expect(hdr.vkFormat).toBe(VK_FORMAT_R16G16B16A16_SFLOAT);
        expect(hdr.supercompressionScheme).toBe(
          sc === 'zstd' ? KTX2_SUPERCOMPRESSION_ZSTD : KTX2_SUPERCOMPRESSION_NONE,
        );

        const parsedKtx = readKtx2Container(ktxBytes);
        expect(parsedKtx.pixelWidth).toBe(VAT_TEXTURE_WIDTH);
        expect(parsedKtx.pixelHeight).toBe(2);
        expect(parsedKtx.dataFormatDescriptor[0]!.colorPrimaries).toBe(0);

        const level = parsedKtx.levels[0]!;
        const unpacked =
          sc === 'zstd'
            ? new Uint8Array(zlib.zstdDecompressSync(level.levelData))
            : level.levelData;
        expect(sha256(unpacked)).toBe(sha256(payload16));
      }

      // Also verify R8G8B8A8_UNORM and R32G32B32A32_SFLOAT DFD parsing via ktx-parse
      const nrmPayload = new Uint8Array(VAT_TEXTURE_WIDTH * 1 * 4).fill(128);
      const nrmKtx = writeKtx2Container({
        vkFormat: VK_FORMAT_R8G8B8A8_UNORM,
        pixelWidth: VAT_TEXTURE_WIDTH,
        pixelHeight: 1,
        payload: nrmPayload,
        supercompression: 'none',
      });
      expect(readKtx2Container(nrmKtx).vkFormat).toBe(VK_FORMAT_R8G8B8A8_UNORM);

      const f32Payload = new Uint8Array(VAT_TEXTURE_WIDTH * 1 * 16);
      const f32Ktx = writeKtx2Container({
        vkFormat: VK_FORMAT_R32G32B32A32_SFLOAT,
        pixelWidth: VAT_TEXTURE_WIDTH,
        pixelHeight: 1,
        payload: f32Payload,
        supercompression: 'none',
      });
      expect(readKtx2Container(f32Ktx).vkFormat).toBe(VK_FORMAT_R32G32B32A32_SFLOAT);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('VAT Cooker Pipeline (5-Joint Capsule Worm, Determinism, Rust Emitter & Error Corpus)', () => {
  it('verifies committed capsule-worm.glb (<30 KB) against analytic closed-form LBS <= 0.6 mm across all clips', async () => {
    const wormFileBytes = readFileSync(WORM_FIXTURE_PATH);
    expect(wormFileBytes.byteLength).toBeLessThan(30_000);
    expect(sha256(wormFileBytes)).toBe(sha256(buildProceduralCapsuleWormGlb()));

    const tmpDir = mkdtempSync(join(tmpdir(), 'gerry-vat-worm-'));
    try {
      const outPrefix = join(tmpDir, 'worm');
      const rustPath = join(tmpDir, 'crowd_clips.rs');

      const res = await cookVat(WORM_FIXTURE_PATH, outPrefix, {
        clips: 'idle:loop,walk:loop,attack:once',
        fps: '30',
        budget: 'desktop',
        normals: 'oct8',
        precision: 'f16',
        supercompression: 'zstd',
        rootMotion: 'strip-xz',
        events: ['attack:hit@0.5'],
        emitRust: rustPath,
      });

      expect(res.manifest.schema).toBe('gerry.vat/1');
      expect(res.manifest.clips).toHaveLength(3);
      expect(res.manifest.clips[0]!.name).toBe('idle');
      expect(res.manifest.clips[0]!.frameCount).toBe(30); // loop [0, 1.0s) @ 30fps
      expect(res.manifest.clips[1]!.name).toBe('walk');
      expect(res.manifest.clips[1]!.frameCount).toBe(24); // loop [0, 0.8s) @ 30fps
      expect(res.manifest.clips[1]!.strideMeters).toBeCloseTo(1.2, 4);
      expect(res.manifest.clips[1]!.speedMps).toBeCloseTo(1.5, 4);
      expect(res.manifest.clips[1]!.seamErrorMm).toBeLessThanOrEqual(5.0);
      expect(res.manifest.clips[2]!.name).toBe('attack');
      expect(res.manifest.clips[2]!.frameCount).toBe(16); // one-shot 15 + 1 inclusive
      expect(res.manifest.clips[2]!.events).toEqual([{ name: 'hit', phase: 0.5 }]);
      expect(res.manifest.mesh.cullRadius).toBeGreaterThan(1.4);

      // Verify Rust crowd_clips.rs constants
      const rustCode = readFileSync(rustPath, 'utf8');
      expect(rustCode).toContain(`pub const VAT_CLIP_TABLE_HASH: u32 = 0x${res.manifest.clipTableHash.toString(16).padStart(8, '0')};`);
      expect(rustCode).toContain('pub const CLIP_IDLE: u8 = 0;');
      expect(rustCode).toContain('pub const CLIP_WALK: u8 = 1;');
      expect(rustCode).toContain('pub const CLIP_ATTACK: u8 = 2;');
      expect(rustCode).toContain('pub const EVENT_ATTACK_HIT_PHASE: f32 = 0.500000;');

      // Load cooked static mesh.glb and KTX2 textures from disk & verify against analytic closed-form math
      const cookedMesh = await parseGlb(readFileSync(`${outPrefix}.mesh.glb`));
      const cookedPrim = cookedMesh.meshes[0]!.primitives[0]!;
      expect(cookedPrim.joints).toBeNull(); // stripped
      expect(cookedPrim.weights).toBeNull(); // stripped
      expect(cookedMesh.skins).toHaveLength(0);
      expect(cookedMesh.animations).toHaveLength(0);

      const { read: readKtx2Container } = await getKtxParse();
      const posKtx = readKtx2Container(readFileSync(`${outPrefix}.vat.pos.ktx2`));
      const posRaw = new Uint8Array(zlib.zstdDecompressSync(posKtx.levels[0]!.levelData));
      const posU16 = new Uint16Array(posRaw.buffer, posRaw.byteOffset, posRaw.byteLength / 2);

      const nrmKtx = readKtx2Container(readFileSync(`${outPrefix}.vat.nrm.ktx2`));
      const nrmRaw = new Uint8Array(zlib.zstdDecompressSync(nrmKtx.levels[0]!.levelData));

      const V = res.manifest.mesh.vertexCount;
      let maxErrMm = 0;

      for (const clip of res.manifest.clips) {
        for (let k = 0; k < clip.frameCount; k++) {
          const globalFrame = clip.firstFrame + k;
          const timeSec = clip.loop ? k / clip.fps : Math.min(clip.durationSec, k / clip.fps);

          for (let v = 0; v < V; v++) {
            // Address using exact 2048-wide row-wrap formula: (i & 2047, i >> 11)
            const linearIdx = globalFrame * V + v;
            const tx = linearIdx & (VAT_TEXTURE_WIDTH - 1);
            const ty = linearIdx >> 11;
            const texel = ty * VAT_TEXTURE_WIDTH + tx;
            expect(texel).toBe(linearIdx);

            const bx = cookedPrim.positions[v * 3 + 0]!;
            const by = cookedPrim.positions[v * 3 + 1]!;
            const bz = cookedPrim.positions[v * 3 + 2]!;

            const dx = decodeF16(posU16[texel * 4 + 0]!);
            const dy = decodeF16(posU16[texel * 4 + 1]!);
            const dz = decodeF16(posU16[texel * 4 + 2]!);

            const vatPos = [bx + dx, by + dy, bz + dz];
            const refPos = analyticWormWorldPos(
              bx,
              by,
              bz,
              clip.name as 'idle' | 'walk' | 'attack',
              timeSec,
              true,
            );

            const errMm =
              Math.hypot(vatPos[0]! - refPos[0]!, vatPos[1]! - refPos[1]!, vatPos[2]! - refPos[2]!) *
              1000;
            if (errMm > maxErrMm) maxErrMm = errMm;

            // Check normal texel is unit vector
            const nr = nrmRaw[texel * 4 + 0]!;
            const ng = nrmRaw[texel * 4 + 1]!;
            const decNrm = decodeOctUnorm8(nr, ng);
            expect(Math.hypot(...decNrm)).toBeCloseTo(1.0, 4);
          }
        }
      }
      expect(maxErrMm).toBeLessThanOrEqual(0.6);

      // Verify --inspect-vat and --check idempotency
      const inspected = await inspectVatFile(`${outPrefix}.vat.json`);
      expect(inspected.mesh.vertexCount).toBe(V);
      await expect(
        cookVat(WORM_FIXTURE_PATH, outPrefix, {
          clips: 'idle:loop,walk:loop,attack:once',
          fps: '30',
          budget: 'desktop',
          normals: 'oct8',
          precision: 'f16',
          supercompression: 'zstd',
          rootMotion: 'strip-xz',
          events: ['attack:hit@0.5'],
          emitRust: rustPath,
          check: true,
        }),
      ).resolves.toMatchObject({ checked: true });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports --supercompression none golden hashes, --precision f32, --normals none, --lod-mesh, and --force-loop', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gerry-vat-opts-'));
    try {
      const outA = join(tmpDir, 'noneA');
      const outB = join(tmpDir, 'noneB');

      const opts = {
        clips: 'idle:loop,walk:loop',
        fps: 'walk=20,idle=15',
        normals: 'none',
        precision: 'f32',
        supercompression: 'none',
        rootMotion: 'strip-xyz',
        lodMesh: WORM_FIXTURE_PATH,
      };
      const resA = await cookVat(WORM_FIXTURE_PATH, outA, opts);
      const resB = await cookVat(WORM_FIXTURE_PATH, outB, opts);

      // Uncompressed KTX2, mesh.glb, and uncompressed SHA-256s are byte-identical across cooks
      expect(sha256(readFileSync(`${outA}.mesh.glb`))).toBe(sha256(readFileSync(`${outB}.mesh.glb`)));
      expect(sha256(readFileSync(`${outA}.vat.pos.ktx2`))).toBe(
        sha256(readFileSync(`${outB}.vat.pos.ktx2`)),
      );
      expect(resA.manifest.payloadSha256).toEqual(resB.manifest.payloadSha256);
      expect(resA.manifest.textures.normal).toBeUndefined();
      expect((resA.manifest.textures.position as { vkFormat: string }).vkFormat).toBe('R32G32B32A32_SFLOAT');
      expect(resA.manifest.lod1).toBeDefined();

      // --check passes for supercompression=none
      await expect(cookVat(WORM_FIXTURE_PATH, outA, { ...opts, check: true })).resolves.toMatchObject({
        checked: true,
      });

      // Loop seam failure vs --force-loop pass:
      // Cook one-shot 'attack' (pose(0) != pose(0.5)) as ':loop'
      const seamPrefix = join(tmpDir, 'seam_test');
      await expect(
        cookVat(WORM_FIXTURE_PATH, seamPrefix, {
          clips: 'attack:loop',
          fps: '30',
        }),
      ).rejects.toThrow(/Loop seam error/i);

      const forced = await cookVat(WORM_FIXTURE_PATH, seamPrefix, {
        clips: 'attack:loop',
        fps: '30',
        forceLoop: true,
      });
      expect(forced.manifest.clips[0]!.seamErrorMm).toBe(0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('rejects VAT error corpus (non-indexed, missing skin, multi-prim, unknown clip, budget, clip order mismatch, CLI escapes)', async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'gerry-vat-err-'));
    try {
      const pos = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]);
      const jnt = new Uint8Array([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      const wgt = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]);
      const idx = new Uint16Array([0, 1, 2]);
      const ibm = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
      const times = new Float32Array([0, 0.5]);
      const trans = new Float32Array([0, 0, 0, 0, 0, 0]);

      const align4 = (n: number) => (n + 3) & ~3;
      const bufs = [pos, jnt, wgt, idx, ibm, times, trans];
      let o = 0;
      const bvs = bufs.map((b) => {
        const res = { buffer: 0, byteOffset: o, byteLength: b.byteLength };
        o = align4(o + b.byteLength);
        return res;
      });

      const baseJson = {
        asset: { version: '2.0' },
        scene: 0,
        scenes: [{ nodes: [0, 1] }],
        nodes: [{ name: 'MeshNode', mesh: 0, skin: 0 }, { name: 'Root' }],
        meshes: [
          {
            name: 'Mesh',
            primitives: [
              { attributes: { POSITION: 0, JOINTS_0: 1, WEIGHTS_0: 2 }, indices: 3 },
            ],
          },
        ],
        skins: [{ joints: [1], inverseBindMatrices: 4 }],
        animations: [
          {
            name: 'idle',
            samplers: [{ input: 5, output: 6 }],
            channels: [{ sampler: 0, target: { node: 1, path: 'translation' } }],
          },
        ],
        buffers: [{ byteLength: o }],
        bufferViews: bvs,
        accessors: [
          { bufferView: 0, componentType: 5126, count: 3, type: 'VEC3' },
          { bufferView: 1, componentType: 5121, count: 3, type: 'VEC4' },
          { bufferView: 2, componentType: 5126, count: 3, type: 'VEC4' },
          { bufferView: 3, componentType: 5123, count: 3, type: 'SCALAR' },
          { bufferView: 4, componentType: 5126, count: 1, type: 'MAT4' },
          { bufferView: 5, componentType: 5126, count: 2, type: 'SCALAR' },
          { bufferView: 6, componentType: 5126, count: 2, type: 'VEC3' },
        ],
      };

      // 1. Non-indexed mesh rejected
      const nonIndexedJson = structuredClone(baseJson);
      delete (nonIndexedJson.meshes[0]!.primitives[0] as Record<string, unknown>).indices;
      const nonIdxPath = join(tmpDir, 'non_indexed.glb');
      writeFileSync(nonIdxPath, packGlbFromParts(nonIndexedJson, bufs).glb);
      await expect(
        cookVat(nonIdxPath, join(tmpDir, 'non_idx'), { clips: 'idle:loop' }),
      ).rejects.toThrow(/non-indexed/i);

      // 2. Missing skin rejected
      const noSkinJson = structuredClone(baseJson);
      delete (noSkinJson.nodes[0] as Record<string, unknown>).skin;
      const noSkinPath = join(tmpDir, 'no_skin.glb');
      writeFileSync(noSkinPath, packGlbFromParts(noSkinJson, bufs).glb);
      await expect(
        cookVat(noSkinPath, join(tmpDir, 'no_skin'), { clips: 'idle:loop' }),
      ).rejects.toThrow(/no skin/i);

      // 3. Multi-primitive rejected
      const multiPrimJson = structuredClone(baseJson);
      multiPrimJson.meshes[0]!.primitives.push(structuredClone(multiPrimJson.meshes[0]!.primitives[0]!));
      const multiPrimPath = join(tmpDir, 'multi_prim.glb');
      writeFileSync(multiPrimPath, packGlbFromParts(multiPrimJson, bufs).glb);
      await expect(
        cookVat(multiPrimPath, join(tmpDir, 'multi_prim'), { clips: 'idle:loop' }),
      ).rejects.toThrow(/single primitive/i);

      // 4. Unknown clip name
      await expect(
        cookVat(WORM_FIXTURE_PATH, join(tmpDir, 'unk'), { clips: 'nonexistent:loop' }),
      ).rejects.toThrow(/was not found/i);

      // 5. --max-verts exceeded
      await expect(
        cookVat(WORM_FIXTURE_PATH, join(tmpDir, 'maxv'), { clips: 'idle:loop', maxVerts: 10 }),
      ).rejects.toThrow(/--max-verts/i);

      // 6. Clip ID order mismatch on --check
      const checkPrefix = join(tmpDir, 'order');
      await cookVat(WORM_FIXTURE_PATH, checkPrefix, { clips: 'idle:loop,walk:loop' });
      await expect(
        cookVat(WORM_FIXTURE_PATH, checkPrefix, { clips: 'walk:loop,idle:loop', check: true }),
      ).rejects.toThrow(/clip ID order differs/i);

      // 7. CLI flag injection / --root escape (including manifest path traversal)
      const injFlagRes = spawnSync(
        process.execPath,
        [CLI_PATH, '--cook-vat', WORM_FIXTURE_PATH, '-badprefix', '--clips', 'idle:loop'],
        { encoding: 'utf8' },
      );
      expect(injFlagRes.status).toBe(1);
      expect(injFlagRes.stderr).toMatch(/Unknown flag/i);

      const injRes = spawnSync(
        process.execPath,
        [CLI_PATH, '--cook-vat', WORM_FIXTURE_PATH, '--clips', 'idle:loop', '--', '-badprefix'],
        { encoding: 'utf8' },
      );
      expect(injRes.status).toBe(1);
      expect(injRes.stderr).toMatch(/flag injection/i);

      const badVatJson = join(tmpDir, 'evil.vat.json');
      writeFileSync(
        badVatJson,
        JSON.stringify({
          schema: 'gerry.vat/1',
          mesh: { file: '../outside.mesh.glb', vertexCount: 1 },
          textures: { position: { file: 'ok.vat.pos.ktx2' } },
          clips: [],
          clipTableHash: 0,
          payloadSha256: { pos: '' },
        }),
      );
      const inspectEsc = spawnSync(
        process.execPath,
        [CLI_PATH, '--inspect-vat', badVatJson, '--root', tmpDir],
        { encoding: 'utf8' },
      );
      expect(inspectEsc.status).toBe(1);
      expect(inspectEsc.stderr).toMatch(/--root boundary/i);

      // 8. CLI subprocess roundtrip for --cook-vat, --check, and --inspect-vat
      const cliWormPrefix = join(tmpDir, 'cli_worm');
      const cliCook = spawnSync(
        process.execPath,
        [
          CLI_PATH,
          '--cook-vat',
          WORM_FIXTURE_PATH,
          cliWormPrefix,
          '--clips',
          'idle:loop,walk:loop',
          '--fps',
          '30',
          '--event',
          'walk:step@0.5',
        ],
        { encoding: 'utf8' },
      );
      expect(cliCook.status).toBe(0);
      expect(JSON.parse(cliCook.stdout)).toMatchObject({ status: 'ok', checked: false, clips: 2 });

      const cliInspect = spawnSync(
        process.execPath,
        [CLI_PATH, '--inspect-vat', `${cliWormPrefix}.vat.json`, '--root', tmpDir],
        { encoding: 'utf8' },
      );
      expect(cliInspect.status).toBe(0);
      expect(JSON.parse(cliInspect.stdout)).toMatchObject({ schema: 'gerry.vat/1' });

      const cliCheck = spawnSync(
        process.execPath,
        [
          CLI_PATH,
          '--cook-vat',
          WORM_FIXTURE_PATH,
          cliWormPrefix,
          '--clips',
          'idle:loop,walk:loop',
          '--fps',
          '30',
          '--event',
          'walk:step@0.5',
          '--check',
        ],
        { encoding: 'utf8' },
      );
      expect(cliCheck.status).toBe(0);
      expect(JSON.parse(cliCheck.stdout)).toMatchObject({ status: 'ok', checked: true });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('executes extended CLI --self-test covering meshopt + GCOL + VAT end-to-end', () => {
    const res = spawnSync(process.execPath, [CLI_PATH, '--self-test'], { encoding: 'utf8' });
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout) as {
      status: string;
      vertices: number;
      lod0Triangles: number;
      lod1Triangles: number;
      compressionRatio: number;
      gcol: { status: string; shapes: number; totalBytes: number; hash: string };
      vat: {
        status: string;
        fixtureBytes: number;
        vertexCount: number;
        clips: number;
        maxRoundtripErrorMm: number;
      };
    };
    expect(out.status).toBe('ok');
    expect(out.gcol.status).toBe('ok');
    expect(out.gcol.shapes).toBe(4);
    expect(out.vat.status).toBe('ok');
    expect(out.vat.fixtureBytes).toBeLessThan(30_000);
    expect(out.vat.maxRoundtripErrorMm).toBeLessThanOrEqual(0.6);
  });
});
