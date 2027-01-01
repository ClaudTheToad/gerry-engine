/**
 * VAT Cooker orchestrator (`--cook-vat`, `--inspect-vat`) + `gerry.vat/1` JSON + `crowd_clips.rs` emitter.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';
import * as zlib from 'node:zlib';
import { fnv1a32 } from '../gcol/constants.mjs';
import { readGlbFile } from '../gltf/read-glb.mjs';
import { evaluateVatAnimationClips } from './eval.mjs';
import { encodeVatF16 } from './f16.mjs';
import {
  KTX2_SUPERCOMPRESSION_ZSTD,
  VK_FORMAT_R16G16B16A16_SFLOAT,
  VK_FORMAT_R32G32B32A32_SFLOAT,
  VK_FORMAT_R8G8B8A8_UNORM,
  writeKtx2Container,
} from './ktx2-write.mjs';
import { encodeOctUnorm8 } from './oct.mjs';
import { finalizeAndWriteVatMeshGlb } from './write-glb.mjs';

export const VAT_TEXTURE_WIDTH = 2048;
export const VAT_MAX_KTX2_UNCOMPRESSED_BYTES = 64 * 1024 * 1024;
const VAT_ZSTD_WINDOW_LOG_MAX = 26;

export function assertNoPrototypePollution(value, label = 'JSON') {
  const seen = new Set();
  const stack = [value];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    if (Array.isArray(cur)) {
      for (const item of cur) stack.push(item);
      continue;
    }
    const proto = Object.getPrototypeOf(cur);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`Invalid ${label}: non-plain object prototype.`);
    }
    for (const key of Object.getOwnPropertyNames(cur)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new Error(`Invalid ${label}: forbidden prototype-pollution key '${key}'.`);
      }
      stack.push(cur[key]);
    }
  }
}

export function isPathWithinRoot(candidatePath, rootDir) {
  if (typeof candidatePath !== 'string' || typeof rootDir !== 'string' || !rootDir.trim()) {
    return false;
  }
  if (candidatePath.includes('\0') || rootDir.includes('\0')) {
    return false;
  }
  const absRoot = resolve(rootDir);
  const absCandidate = resolve(candidatePath);
  const lexRel = relative(absRoot, absCandidate);
  if (lexRel === '..' || lexRel.startsWith('..\\') || lexRel.startsWith('../') || isAbsolute(lexRel)) {
    return false;
  }
  if (!existsSync(absRoot) || !existsSync(absCandidate)) {
    return false;
  }
  const realRoot = realpathSync(absRoot);
  const realCandidate = realpathSync(absCandidate);
  const realRel = relative(realRoot, realCandidate);
  return !(
    realRel === '..' ||
    realRel.startsWith('..\\') ||
    realRel.startsWith('../') ||
    isAbsolute(realRel)
  );
}

function resolveBoundedVatSubfile(baseDir, rawRelPath, rootDir, label) {
  if (typeof rawRelPath !== 'string' || rawRelPath.trim().length === 0) {
    throw new Error(`Invalid VAT ${label} file path: expected non-empty string.`);
  }
  if (rawRelPath.includes('\0')) {
    throw new Error(`Invalid VAT ${label} file path: NUL byte is forbidden.`);
  }
  const slashNorm = rawRelPath.trim().replace(/\\/g, '/');
  if (isAbsolute(rawRelPath.trim()) || /^[a-zA-Z]:/.test(slashNorm) || slashNorm.startsWith('//')) {
    throw new Error(`VAT ${label} path traversal outside root '${rootDir}' is forbidden: '${rawRelPath}'.`);
  }
  const absCandidate = resolve(baseDir, rawRelPath.trim());
  const absRoot = resolve(rootDir);
  const lexRel = relative(absRoot, absCandidate);
  if (lexRel === '..' || lexRel.startsWith('..\\') || lexRel.startsWith('../') || isAbsolute(lexRel)) {
    throw new Error(`VAT ${label} path traversal outside root '${rootDir}' is forbidden: '${rawRelPath}'.`);
  }
  if (!existsSync(absCandidate)) {
    throw new Error(`Missing referenced VAT ${label} '${absCandidate}'.`);
  }
  if (!statSync(absCandidate).isFile()) {
    throw new Error(`Referenced VAT ${label} is not a file: '${absCandidate}'.`);
  }
  if (!isPathWithinRoot(absCandidate, absRoot)) {
    throw new Error(`VAT ${label} symlink escapes root boundary '${rootDir}': '${rawRelPath}'.`);
  }
  return absCandidate;
}

const BUDGET_PRESETS = Object.freeze({
  desktop: {
    maxVertsLod0: 1500,
    maxVertsLod1: 400,
    maxTexHeight: 2048,
    maxVramBytes: 64 * 1024 * 1024,
  },
  mobile: {
    maxVertsLod0: 600,
    maxVertsLod1: 200,
    maxTexHeight: 1024,
    maxVramBytes: 16 * 1024 * 1024,
  },
});

export function parseClipsSpec(rawSpec) {
  if (!rawSpec || typeof rawSpec !== 'string') {
    throw new Error('Missing required --clips specification (e.g. --clips idle:loop,walk:loop,attack:once).');
  }
  const tokens = rawSpec
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (tokens.length === 0) {
    throw new Error('--clips specification must name at least one clip.');
  }
  if (tokens.length > 256) {
    throw new Error(`--clips count (${tokens.length}) exceeds maximum 256 clips.`);
  }

  const seen = new Set();
  const parsed = [];
  for (const tok of tokens) {
    const parts = tok.split(':');
    const name = parts[0]?.trim();
    if (!name) {
      throw new Error(`Invalid clip token '${tok}' in --clips.`);
    }
    if (seen.has(name)) {
      throw new Error(`Duplicate clip '${name}' in --clips.`);
    }
    seen.add(name);

    const mode = (parts[1] ?? 'loop').trim().toLowerCase();
    const mod = parts[2]?.trim().toLowerCase();
    if (mode !== 'loop' && mode !== 'once') {
      throw new Error(`Invalid clip mode '${mode}' in '${tok}'; expected 'loop' or 'once'.`);
    }
    if (mod !== undefined && mod !== 'hold') {
      throw new Error(`Invalid clip modifier '${mod}' in '${tok}'; only 'hold' is supported.`);
    }
    if (mode === 'loop' && mod === 'hold') {
      throw new Error(`Invalid clip '${tok}': ':hold' applies only to ':once' clips.`);
    }
    parsed.push({
      name,
      loop: mode === 'loop',
      hold: mod === 'hold',
    });
  }
  return parsed;
}

export function parseFpsSpec(rawFps) {
  let defaultFps = 30;
  const fpsMap = new Map();
  if (rawFps === undefined || rawFps === null) {
    return { defaultFps, fpsMap };
  }
  for (const part of String(rawFps).split(',')) {
    const tok = part.trim();
    if (!tok) continue;
    const eqIdx = tok.indexOf('=');
    if (eqIdx === -1) {
      const val = Number(tok);
      if (!Number.isFinite(val) || val <= 0 || val > 240) {
        throw new Error(`Invalid --fps value '${tok}'; expected (0, 240].`);
      }
      defaultFps = val;
    } else {
      const clipName = tok.slice(0, eqIdx).trim();
      const val = Number(tok.slice(eqIdx + 1).trim());
      if (!clipName || !Number.isFinite(val) || val <= 0 || val > 240) {
        throw new Error(`Invalid per-clip --fps entry '${tok}'.`);
      }
      fpsMap.set(clipName, val);
    }
  }
  return { defaultFps, fpsMap };
}

export function parseEventSpecs(rawEvents = []) {
  const eventsByClip = new Map();
  for (const raw of rawEvents) {
    const atIdx = raw.lastIndexOf('@');
    const colonIdx = raw.indexOf(':');
    if (colonIdx <= 0 || atIdx <= colonIdx + 1 || atIdx === raw.length - 1) {
      throw new Error(`Invalid --event '${raw}'; expected <clip>:<eventName>@<phase>.`);
    }
    const clip = raw.slice(0, colonIdx).trim();
    const name = raw.slice(colonIdx + 1, atIdx).trim();
    const phase = Number(raw.slice(atIdx + 1).trim());
    if (!clip || !name || !Number.isFinite(phase) || phase < 0 || phase > 1) {
      throw new Error(`Invalid --event '${raw}'; phase must be in [0, 1].`);
    }
    let list = eventsByClip.get(clip);
    if (!list) {
      list = [];
      eventsByClip.set(clip, list);
    }
    list.push({ name, phase });
  }
  return eventsByClip;
}

/**
 * Computes canonical FNV-1a-32 `clip_table_hash` across the ordered clip table.
 * Matches GPU `uniformArray(vec4)` `[firstFrame, frameCount, loop, vertexCount]` + clip name/id.
 */
export function computeClipTableHash(clips, vertexCount) {
  const parts = [];
  for (const c of clips) {
    parts.push(`${c.id}:${c.name}:${c.firstFrame}:${c.frameCount}:${c.loop ? 1 : 0}:${vertexCount}`);
  }
  return fnv1a32(parts.join('|'));
}

function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function resolveSingleSkinnedMesh(glb, label) {
  const skinnedNodes = [];
  for (let i = 0; i < glb.nodes.length; i++) {
    const n = glb.nodes[i];
    if (n.mesh !== null) {
      skinnedNodes.push({ nodeIndex: i, node: n });
    }
  }
  if (skinnedNodes.length === 0) {
    throw new Error(`${label} GLB contains no mesh nodes.`);
  }
  const primary = skinnedNodes.find((entry) => entry.node.skin !== null) ?? skinnedNodes[0];
  if (primary.node.skin === null) {
    throw new Error(
      `${label} mesh node '${primary.node.name}' has no skin (VAT cooker requires a skinned rig).`,
    );
  }
  const mesh = glb.meshes[primary.node.mesh];
  if (!mesh || mesh.primitives.length === 0) {
    throw new Error(`${label} mesh '${mesh?.name ?? ''}' has no primitives.`);
  }
  if (mesh.primitives.length > 1) {
    throw new Error(
      `${label} mesh '${mesh.name}' has ${mesh.primitives.length} primitives; VAT requires a single primitive.`,
    );
  }
  const prim = mesh.primitives[0];
  if (!prim.hasIndices) {
    throw new Error(
      `${label} mesh '${mesh.name}' is non-indexed (primitive.indices missing). VAT requires an indexed mesh so GPU vertexIndex maps 0..V-1.`,
    );
  }
  if (!prim.joints || !prim.weights) {
    throw new Error(
      `${label} mesh '${mesh.name}' is missing JOINTS_0 / WEIGHTS_0 skinning attributes.`,
    );
  }
  const skin = glb.skins[primary.node.skin];
  return { nodeIndex: primary.nodeIndex, node: primary.node, mesh, prim, skin };
}

function encodePosTexturePayload(allPosDeltas, vertexCount, totalFrames, precision) {
  const texelCount = totalFrames * vertexCount;
  const height = Math.max(1, Math.ceil(texelCount / VAT_TEXTURE_WIDTH));
  const totalTexels = VAT_TEXTURE_WIDTH * height;

  if (precision === 'f16') {
    const buf = new Uint8Array(totalTexels * 8);
    const u16 = new Uint16Array(buf.buffer);
    for (let f = 0; f < totalFrames; f++) {
      const deltas = allPosDeltas[f];
      const baseTexel = f * vertexCount;
      for (let v = 0; v < vertexCount; v++) {
        const dst = (baseTexel + v) * 4;
        u16[dst + 0] = encodeVatF16(deltas[v * 3 + 0]);
        u16[dst + 1] = encodeVatF16(deltas[v * 3 + 1]);
        u16[dst + 2] = encodeVatF16(deltas[v * 3 + 2]);
        u16[dst + 3] = 0;
      }
    }
    return {
      payload: buf,
      width: VAT_TEXTURE_WIDTH,
      height,
      vkFormat: VK_FORMAT_R16G16B16A16_SFLOAT,
      vkFormatName: 'R16G16B16A16_SFLOAT',
    };
  }

  if (precision === 'f32') {
    const buf = new Uint8Array(totalTexels * 16);
    const f32 = new Float32Array(buf.buffer);
    for (let f = 0; f < totalFrames; f++) {
      const deltas = allPosDeltas[f];
      const baseTexel = f * vertexCount;
      for (let v = 0; v < vertexCount; v++) {
        const dst = (baseTexel + v) * 4;
        const x = Math.fround(deltas[v * 3 + 0]);
        const y = Math.fround(deltas[v * 3 + 1]);
        const z = Math.fround(deltas[v * 3 + 2]);
        f32[dst + 0] = x === 0 ? 0 : x;
        f32[dst + 1] = y === 0 ? 0 : y;
        f32[dst + 2] = z === 0 ? 0 : z;
        f32[dst + 3] = 0;
      }
    }
    return {
      payload: buf,
      width: VAT_TEXTURE_WIDTH,
      height,
      vkFormat: VK_FORMAT_R32G32B32A32_SFLOAT,
      vkFormatName: 'R32G32B32A32_SFLOAT',
    };
  }

  throw new Error(`Invalid --precision '${precision}'; expected f16 or f32.`);
}

function encodeNrmTexturePayload(allNormals, vertexCount, totalFrames) {
  const texelCount = totalFrames * vertexCount;
  const height = Math.max(1, Math.ceil(texelCount / VAT_TEXTURE_WIDTH));
  const totalTexels = VAT_TEXTURE_WIDTH * height;
  const buf = new Uint8Array(totalTexels * 4);

  for (let f = 0; f < totalFrames; f++) {
    const nrms = allNormals[f];
    const baseTexel = f * vertexCount;
    for (let v = 0; v < vertexCount; v++) {
      const [r, g] = encodeOctUnorm8(nrms[v * 3], nrms[v * 3 + 1], nrms[v * 3 + 2]);
      const dst = (baseTexel + v) * 4;
      buf[dst + 0] = r;
      buf[dst + 1] = g;
      buf[dst + 2] = 0;
      buf[dst + 3] = 0;
    }
  }
  return {
    payload: buf,
    width: VAT_TEXTURE_WIDTH,
    height,
    vkFormat: VK_FORMAT_R8G8B8A8_UNORM,
    vkFormatName: 'R8G8B8A8_UNORM',
  };
}

function sanitizeRustIdent(name) {
  return name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_+|_+$/g, '') || 'CLIP';
}

/**
 * Generates deterministic `crowd_clips.rs` constants matching the cooked `vat.json`.
 */
export function buildCrowdClipsRust(vatJson) {
  const lines = [
    '// AUTO-GENERATED BY `tools/asset-cooker` (`--cook-vat --emit-rust`). DO NOT EDIT BY HAND.',
    '',
    `pub const VAT_CLIP_TABLE_HASH: u32 = 0x${vatJson.clipTableHash.toString(16).padStart(8, '0')};`,
    `pub const VAT_VERTEX_COUNT: u32 = ${vatJson.mesh.vertexCount};`,
    `pub const VAT_CULL_RADIUS: f32 = ${vatJson.mesh.cullRadius.toFixed(6)};`,
    `pub const VAT_CLIP_COUNT: usize = ${vatJson.clips.length};`,
    '',
  ];

  for (const clip of vatJson.clips) {
    const ident = sanitizeRustIdent(clip.name);
    lines.push(`pub const CLIP_${ident}: u8 = ${clip.id};`);
    for (const ev of clip.events) {
      const evIdent = sanitizeRustIdent(ev.name);
      lines.push(`pub const EVENT_${ident}_${evIdent}_PHASE: f32 = ${ev.phase.toFixed(6)};`);
    }
  }

  lines.push('');
  lines.push(`pub const CLIP_FIRST_FRAME: [u32; VAT_CLIP_COUNT] = [${vatJson.clips.map((c) => c.firstFrame).join(', ')}];`);
  lines.push(`pub const CLIP_FRAME_COUNT: [u32; VAT_CLIP_COUNT] = [${vatJson.clips.map((c) => c.frameCount).join(', ')}];`);
  lines.push(`pub const CLIP_LOOP: [bool; VAT_CLIP_COUNT] = [${vatJson.clips.map((c) => (c.loop ? 'true' : 'false')).join(', ')}];`);
  lines.push(
    `pub const CLIP_STRIDE_INV: [f32; VAT_CLIP_COUNT] = [${vatJson.clips
      .map((c) => (c.strideMeters > 1e-6 ? (1 / c.strideMeters).toFixed(6) : '0.0'))
      .join(', ')}];`,
  );
  lines.push('');
  return lines.join('\n');
}

async function bakeSingleMeshTier(opts) {
  const {
    inGlbPath,
    tierPrefix,
    label,
    maxVerts,
    maxTexHeight,
    maxVramBytes,
    clipsSpec,
    fpsMap,
    defaultFps,
    normalsMode,
    precision,
    supercompression,
    rootMotionMode,
    eventsByClip,
    forceLoop,
  } = opts;

  const rawInBytes = readFileSync(inGlbPath);
  const sourceSha256 = sha256Hex(rawInBytes);
  const glb = await readGlbFile(inGlbPath);
  const { nodeIndex, mesh, prim, skin } = resolveSingleSkinnedMesh(glb, label);

  const finalizedMesh = await finalizeAndWriteVatMeshGlb({
    positions: prim.positions,
    normals: prim.normals,
    uvs: prim.uvs,
    joints: prim.joints,
    weights: prim.weights,
    indices: prim.indices,
    meshName: mesh.name || basename(tierPrefix),
  });

  if (finalizedMesh.vertexCount > maxVerts) {
    throw new Error(
      `${label} vertex count (${finalizedMesh.vertexCount}) exceeds --max-verts / budget limit (${maxVerts}).`,
    );
  }

  const evalResult = evaluateVatAnimationClips({
    glb,
    meshNodeIndex: nodeIndex,
    skin,
    orderedBindPositions: finalizedMesh.orderedBindPositions,
    orderedBindNormals: finalizedMesh.orderedBindNormals,
    orderedJoints: finalizedMesh.orderedJoints,
    orderedWeights: finalizedMesh.orderedWeights,
    dequantisedBindPos: finalizedMesh.dequantisedBindPos,
    clipsSpec,
    fpsMap,
    defaultFps,
    rootMotionMode,
    eventsByClip,
    forceLoop,
  });

  const posEncoded = encodePosTexturePayload(
    evalResult.allPosDeltas,
    finalizedMesh.vertexCount,
    evalResult.totalFrames,
    precision,
  );
  if (posEncoded.height > maxTexHeight) {
    throw new Error(
      `${label} VAT position texture height (${posEncoded.height}) exceeds budget ceiling (${maxTexHeight}).`,
    );
  }

  const posKtx2 = writeKtx2Container({
    vkFormat: posEncoded.vkFormat,
    pixelWidth: posEncoded.width,
    pixelHeight: posEncoded.height,
    payload: posEncoded.payload,
    supercompression,
  });

  let nrmEncoded = null;
  let nrmKtx2 = null;
  let totalVramBytes = posEncoded.payload.byteLength;
  if (normalsMode === 'oct8') {
    nrmEncoded = encodeNrmTexturePayload(
      evalResult.allNormals,
      finalizedMesh.vertexCount,
      evalResult.totalFrames,
    );
    if (nrmEncoded.height > maxTexHeight) {
      throw new Error(
        `${label} VAT normal texture height (${nrmEncoded.height}) exceeds budget ceiling (${maxTexHeight}).`,
      );
    }
    nrmKtx2 = writeKtx2Container({
      vkFormat: nrmEncoded.vkFormat,
      pixelWidth: nrmEncoded.width,
      pixelHeight: nrmEncoded.height,
      payload: nrmEncoded.payload,
      supercompression,
    });
    totalVramBytes += nrmEncoded.payload.byteLength;
  } else if (normalsMode !== 'none') {
    throw new Error(`Invalid --normals '${normalsMode}'; expected oct8 or none.`);
  }

  if (totalVramBytes > maxVramBytes) {
    throw new Error(
      `${label} uncompressed VAT VRAM footprint (${totalVramBytes} B) exceeds budget limit (${maxVramBytes} B).`,
    );
  }

  const clipTableHash = computeClipTableHash(evalResult.clipMeta, finalizedMesh.vertexCount);
  const baseName = basename(tierPrefix);
  const meshFile = `${baseName}.mesh.glb`;
  const posFile = `${baseName}.vat.pos.ktx2`;
  const nrmFile = `${baseName}.vat.nrm.ktx2`;

  const payloadSha256 = {
    pos: sha256Hex(posEncoded.payload),
  };
  const textures = {
    position: {
      file: posFile,
      vkFormat: posEncoded.vkFormatName,
      width: posEncoded.width,
      height: posEncoded.height,
      precision,
      supercompression,
      encoding: 'delta-from-bind-model-space-metres',
      layout: 'texel=frame*V+v, W=2048',
    },
  };
  if (nrmEncoded) {
    payloadSha256.nrm = sha256Hex(nrmEncoded.payload);
    textures.normal = {
      file: nrmFile,
      vkFormat: nrmEncoded.vkFormatName,
      width: nrmEncoded.width,
      height: nrmEncoded.height,
      supercompression,
      encoding: 'oct-unorm8-RG',
      layout: 'texel=frame*V+v, W=2048',
    };
  }

  const manifest = {
    schema: 'gerry.vat/1',
    source: {
      name: basename(inGlbPath),
      sha256: sourceSha256,
    },
    mesh: {
      file: meshFile,
      vertexCount: finalizedMesh.vertexCount,
      triangleCount: finalizedMesh.triangleCount,
      bindBounds: finalizedMesh.bindBounds,
      cullRadius: evalResult.cullRadius,
    },
    textures,
    fps: defaultFps,
    clipTableHash,
    clips: evalResult.clipMeta,
    payloadSha256,
    warnings: [...(glb.warnings ?? []), ...evalResult.warnings],
  };

  return {
    manifest,
    meshGlbBytes: finalizedMesh.glbBytes,
    posKtx2Bytes: posKtx2,
    nrmKtx2Bytes: nrmKtx2,
    posPayload: posEncoded.payload,
    nrmPayload: nrmEncoded?.payload ?? null,
    meshFilePath: `${tierPrefix}.mesh.glb`,
    posFilePath: `${tierPrefix}.vat.pos.ktx2`,
    nrmFilePath: nrmKtx2 ? `${tierPrefix}.vat.nrm.ktx2` : null,
  };
}

function buffersEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function parseKtx2PayloadSha256(bytes, label) {
  if (bytes.byteLength < 104) {
    throw new Error(`${label} KTX2 file too small (${bytes.byteLength} B).`);
  }
  if (bytes.byteLength > VAT_MAX_KTX2_UNCOMPRESSED_BYTES) {
    throw new Error(
      `${label} KTX2 file exceeds max byte cap (${bytes.byteLength} > ${VAT_MAX_KTX2_UNCOMPRESSED_BYTES}).`,
    );
  }
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const vkFormat = dv.getUint32(12, true);
  const width = dv.getUint32(20, true);
  const height = dv.getUint32(24, true);
  const scheme = dv.getUint32(44, true);
  const levelOffsetBig = dv.getBigUint64(80, true);
  const levelLenBig = dv.getBigUint64(88, true);
  const uncompLenBig = dv.getBigUint64(96, true);
  const maxSafeBig = BigInt(Number.MAX_SAFE_INTEGER);

  if (
    levelOffsetBig < 104n ||
    levelOffsetBig > maxSafeBig ||
    levelLenBig > maxSafeBig ||
    levelOffsetBig > BigInt(bytes.byteLength) ||
    levelLenBig > BigInt(bytes.byteLength) - levelOffsetBig
  ) {
    throw new Error(`${label} KTX2 level 0 overflows file bounds.`);
  }
  if (uncompLenBig > BigInt(VAT_MAX_KTX2_UNCOMPRESSED_BYTES)) {
    throw new Error(
      `${label} KTX2 uncompressedByteLength (${uncompLenBig}) exceeds ${VAT_MAX_KTX2_UNCOMPRESSED_BYTES} B limit.`,
    );
  }

  const levelOffset = Number(levelOffsetBig);
  const levelLen = Number(levelLenBig);
  const uncompLen = Number(uncompLenBig);

  const slice = bytes.subarray(levelOffset, levelOffset + levelLen);
  let payload;
  if (scheme === 0) {
    payload = slice;
  } else if (scheme === KTX2_SUPERCOMPRESSION_ZSTD) {
    const zstdOpts = {
      maxOutputLength: VAT_MAX_KTX2_UNCOMPRESSED_BYTES,
      rejectGarbageAfterEnd: true,
    };
    if (zlib.constants?.ZSTD_d_windowLogMax !== undefined) {
      zstdOpts.params = { [zlib.constants.ZSTD_d_windowLogMax]: VAT_ZSTD_WINDOW_LOG_MAX };
    }
    payload = new Uint8Array(zlib.zstdDecompressSync(slice, zstdOpts));
  } else {
    throw new Error(`${label} KTX2 has unsupported supercompression scheme ${scheme}.`);
  }
  if (payload.byteLength !== uncompLen) {
    throw new Error(`${label} KTX2 uncompressed length mismatch (${payload.byteLength} != ${uncompLen}).`);
  }
  return {
    vkFormat,
    width,
    height,
    scheme,
    sha256: sha256Hex(payload),
    payloadBytes: payload.byteLength,
  };
}

/**
 * Cooks a rigged `.glb` into VAT textures + `.mesh.glb` + `.vat.json` (+ optional LOD1 & Rust constants).
 */
export async function cookVat(inGlbPath, outPrefix, options = {}) {
  const budgetName = (options.budget ?? 'desktop').toLowerCase();
  const preset =
    budgetName === 'mobile-balanced' ? BUDGET_PRESETS.mobile : BUDGET_PRESETS[budgetName];
  if (!preset) {
    throw new Error(`Invalid --budget '${options.budget}'; expected desktop or mobile.`);
  }

  const normalsMode = (options.normals ?? 'oct8').toLowerCase();
  const precision = (options.precision ?? 'f16').toLowerCase();
  const supercompression = (options.supercompression ?? 'zstd').toLowerCase();
  const rootMotionMode = (options.rootMotion ?? 'strip-xz').toLowerCase();
  if (
    rootMotionMode !== 'strip-xz' &&
    rootMotionMode !== 'strip-xyz' &&
    rootMotionMode !== 'keep'
  ) {
    throw new Error(
      `Invalid --root-motion '${rootMotionMode}'; expected strip-xz, strip-xyz, or keep.`,
    );
  }

  const clipsSpec = parseClipsSpec(options.clips);
  const { defaultFps, fpsMap } = parseFpsSpec(options.fps);
  const eventsByClip = parseEventSpecs(options.events ?? []);
  const clipNames = new Set(clipsSpec.map((c) => c.name));
  for (const clipName of eventsByClip.keys()) {
    if (!clipNames.has(clipName)) {
      throw new Error(`--event references unknown clip '${clipName}' not listed in --clips.`);
    }
  }
  for (const clipName of fpsMap.keys()) {
    if (!clipNames.has(clipName)) {
      throw new Error(`--fps references unknown clip '${clipName}' not listed in --clips.`);
    }
  }

  const maxVertsLod0 = options.maxVerts ?? preset.maxVertsLod0;
  if (!Number.isInteger(maxVertsLod0) || maxVertsLod0 <= 0) {
    throw new Error(`Invalid --max-verts '${maxVertsLod0}'; must be a positive integer.`);
  }

  const lod0 = await bakeSingleMeshTier({
    inGlbPath,
    tierPrefix: outPrefix,
    label: 'LOD0',
    maxVerts: maxVertsLod0,
    maxTexHeight: preset.maxTexHeight,
    maxVramBytes: preset.maxVramBytes,
    clipsSpec,
    fpsMap,
    defaultFps,
    normalsMode,
    precision,
    supercompression,
    rootMotionMode,
    eventsByClip,
    forceLoop: Boolean(options.forceLoop),
  });

  let lod1 = null;
  if (options.lodMesh) {
    lod1 = await bakeSingleMeshTier({
      inGlbPath: options.lodMesh,
      tierPrefix: `${outPrefix}.lod1`,
      label: 'LOD1',
      maxVerts: options.maxVerts !== undefined ? Math.min(options.maxVerts, preset.maxVertsLod1) : preset.maxVertsLod1,
      maxTexHeight: preset.maxTexHeight,
      maxVramBytes: preset.maxVramBytes,
      clipsSpec,
      fpsMap,
      defaultFps,
      normalsMode: 'none', // LOD1 skips normal texture per spec
      precision,
      supercompression,
      rootMotionMode,
      eventsByClip,
      forceLoop: Boolean(options.forceLoop),
    });
    lod0.manifest.lod1 = {
      mesh: lod1.manifest.mesh,
      textures: lod1.manifest.textures,
      clipTableHash: lod1.manifest.clipTableHash,
      payloadSha256: lod1.manifest.payloadSha256,
    };
  }

  const jsonPath = `${outPrefix}.vat.json`;
  const jsonText = `${JSON.stringify(lod0.manifest, null, 2)}\n`;
  const rustText = options.emitRust ? buildCrowdClipsRust(lod0.manifest) : null;

  if (options.check) {
    if (!existsSync(jsonPath)) {
      throw new Error(`--check failed: missing committed VAT manifest '${jsonPath}'.`);
    }
    const existingJsonText = readFileSync(jsonPath, 'utf8');
    const existingParsed = JSON.parse(existingJsonText);
    if (
      JSON.stringify(existingParsed.clips?.map((c) => c.name)) !==
      JSON.stringify(lod0.manifest.clips.map((c) => c.name))
    ) {
      throw new Error(`--check failed: clip ID order differs from committed '${jsonPath}'.`);
    }
    if (existingJsonText !== jsonText) {
      throw new Error(`--check failed: '${jsonPath}' differs from freshly cooked VAT manifest.`);
    }

    if (!options.jsonOnly) {
      const checkTier = (tier, tierLabel) => {
        if (!existsSync(tier.meshFilePath)) {
          throw new Error(`--check failed: missing ${tierLabel} mesh '${tier.meshFilePath}'.`);
        }
        if (!buffersEqual(readFileSync(tier.meshFilePath), tier.meshGlbBytes)) {
          throw new Error(`--check failed: ${tierLabel} mesh '${tier.meshFilePath}' differs.`);
        }
        if (!existsSync(tier.posFilePath)) {
          throw new Error(`--check failed: missing ${tierLabel} texture '${tier.posFilePath}'.`);
        }
        const posExisting = readFileSync(tier.posFilePath);
        if (supercompression === 'none') {
          if (!buffersEqual(posExisting, tier.posKtx2Bytes)) {
            throw new Error(`--check failed: ${tierLabel} KTX2 '${tier.posFilePath}' differs.`);
          }
        } else {
          const parsedPos = parseKtx2PayloadSha256(posExisting, `${tierLabel} pos`);
          if (parsedPos.sha256 !== tier.manifest.payloadSha256.pos) {
            throw new Error(`--check failed: ${tierLabel} pos KTX2 decompressed payload SHA-256 mismatch.`);
          }
        }
        if (tier.nrmFilePath) {
          if (!existsSync(tier.nrmFilePath)) {
            throw new Error(`--check failed: missing ${tierLabel} normal texture '${tier.nrmFilePath}'.`);
          }
          const nrmExisting = readFileSync(tier.nrmFilePath);
          if (supercompression === 'none') {
            if (!buffersEqual(nrmExisting, tier.nrmKtx2Bytes)) {
              throw new Error(`--check failed: ${tierLabel} normal KTX2 '${tier.nrmFilePath}' differs.`);
            }
          } else {
            const parsedNrm = parseKtx2PayloadSha256(nrmExisting, `${tierLabel} nrm`);
            if (parsedNrm.sha256 !== tier.manifest.payloadSha256.nrm) {
              throw new Error(`--check failed: ${tierLabel} nrm KTX2 decompressed payload SHA-256 mismatch.`);
            }
          }
        }
      };
      checkTier(lod0, 'LOD0');
      if (lod1) checkTier(lod1, 'LOD1');
    }

    if (options.emitRust && rustText !== null) {
      if (!existsSync(options.emitRust) || readFileSync(options.emitRust, 'utf8') !== rustText) {
        throw new Error(`--check failed: generated Rust file '${options.emitRust}' differs.`);
      }
    }

    return {
      manifest: lod0.manifest,
      jsonPath,
      checked: true,
      lod0,
      lod1,
    };
  }

  mkdirSync(dirname(jsonPath), { recursive: true });
  writeFileSync(jsonPath, jsonText, 'utf8');

  if (!options.jsonOnly) {
    const writeTier = (tier) => {
      writeFileSync(tier.meshFilePath, tier.meshGlbBytes);
      writeFileSync(tier.posFilePath, tier.posKtx2Bytes);
      if (tier.nrmFilePath && tier.nrmKtx2Bytes) {
        writeFileSync(tier.nrmFilePath, tier.nrmKtx2Bytes);
      }
    };
    writeTier(lod0);
    if (lod1) writeTier(lod1);
  }

  if (options.emitRust && rustText !== null) {
    mkdirSync(dirname(options.emitRust), { recursive: true });
    writeFileSync(options.emitRust, rustText, 'utf8');
  }

  return {
    manifest: lod0.manifest,
    jsonPath,
    checked: false,
    lod0,
    lod1,
  };
}

/**
 * Validates and summarizes a cooked `<name>.vat.json` + its referenced mesh/KTX2 files.
 */
export async function inspectVatFile(vatJsonPath, options = {}) {
  const absVatPath = resolve(vatJsonPath);
  const baseDir = dirname(absVatPath);
  const rootDir = resolve(options.root ?? baseDir);
  if (options.root !== undefined && !isPathWithinRoot(absVatPath, rootDir)) {
    throw new Error(`VAT manifest '${vatJsonPath}' escapes --root boundary '${rootDir}'.`);
  }
  const raw = readFileSync(absVatPath, 'utf8');
  const vat = JSON.parse(raw);
  assertNoPrototypePollution(vat, 'VAT manifest');
  if (!vat || vat.schema !== 'gerry.vat/1') {
    throw new Error(`Invalid VAT manifest schema '${vat?.schema}'; expected 'gerry.vat/1'.`);
  }
  if (!vat.mesh || typeof vat.mesh !== 'object' || !vat.textures?.position) {
    throw new Error('Invalid VAT manifest: missing mesh or textures.position metadata.');
  }

  const meshPath = resolveBoundedVatSubfile(baseDir, vat.mesh.file, rootDir, 'mesh file');
  const meshGlb = await readGlbFile(meshPath);
  const prim = meshGlb.meshes?.[0]?.primitives?.[0];
  if (!prim || prim.vertexCount !== vat.mesh.vertexCount) {
    throw new Error(
      `VAT mesh vertexCount mismatch: JSON=${vat.mesh.vertexCount}, GLB=${prim?.vertexCount ?? 0}.`,
    );
  }

  const expectedHash = computeClipTableHash(vat.clips, vat.mesh.vertexCount);
  if (expectedHash !== vat.clipTableHash) {
    throw new Error(
      `VAT clipTableHash mismatch: JSON=0x${vat.clipTableHash.toString(16)}, computed=0x${expectedHash.toString(16)}.`,
    );
  }

  const posPath = resolveBoundedVatSubfile(
    baseDir,
    vat.textures.position.file,
    rootDir,
    'position KTX2',
  );
  const posInfo = parseKtx2PayloadSha256(readFileSync(posPath), 'position');
  if (posInfo.sha256 !== vat.payloadSha256.pos) {
    throw new Error(
      `Position KTX2 payload SHA-256 mismatch: JSON=${vat.payloadSha256.pos}, file=${posInfo.sha256}.`,
    );
  }
  if (posInfo.width !== vat.textures.position.width || posInfo.height !== vat.textures.position.height) {
    throw new Error(
      `Position KTX2 dimension mismatch: JSON=${vat.textures.position.width}x${vat.textures.position.height}, file=${posInfo.width}x${posInfo.height}.`,
    );
  }

  let nrmInfo = null;
  if (vat.textures.normal) {
    const nrmPath = resolveBoundedVatSubfile(
      baseDir,
      vat.textures.normal.file,
      rootDir,
      'normal KTX2',
    );
    nrmInfo = parseKtx2PayloadSha256(readFileSync(nrmPath), 'normal');
    if (nrmInfo.sha256 !== vat.payloadSha256.nrm) {
      throw new Error(
        `Normal KTX2 payload SHA-256 mismatch: JSON=${vat.payloadSha256.nrm}, file=${nrmInfo.sha256}.`,
      );
    }
  }

  if (vat.lod1 && typeof vat.lod1 === 'object') {
    if (vat.lod1.mesh?.file) {
      resolveBoundedVatSubfile(baseDir, vat.lod1.mesh.file, rootDir, 'lod1 mesh file');
    }
    if (vat.lod1.textures?.position?.file) {
      resolveBoundedVatSubfile(baseDir, vat.lod1.textures.position.file, rootDir, 'lod1 position KTX2');
    }
    if (vat.lod1.textures?.normal?.file) {
      resolveBoundedVatSubfile(baseDir, vat.lod1.textures.normal.file, rootDir, 'lod1 normal KTX2');
    }
  }

  return {
    schema: vat.schema,
    mesh: vat.mesh,
    clipTableHash: `0x${vat.clipTableHash.toString(16).padStart(8, '0')}`,
    clips: vat.clips,
    textures: {
      position: { ...vat.textures.position, sha256: posInfo.sha256, uncompressedBytes: posInfo.payloadBytes },
      normal: nrmInfo ? { ...vat.textures.normal, sha256: nrmInfo.sha256, uncompressedBytes: nrmInfo.payloadBytes } : null,
    },
  };
}
