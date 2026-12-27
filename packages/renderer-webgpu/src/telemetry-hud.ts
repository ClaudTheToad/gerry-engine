import * as THREE from 'three';
import { MeshBasicNodeMaterial, type Node, type WebGPURenderer } from 'three/webgpu';
import {
  float,
  mix,
  screenCoordinate,
  screenDPR,
  screenSize,
  step,
  texture,
  uniform,
  uv,
  vec2,
  vec4,
} from 'three/tsl';
import type { HudTelemetrySnapshot } from './types.js';

/**
 * Compact 5x7 pixel bitmap glyphs (35 bits packed in two 32-bit integers or 7 row bytes, 5-bit MSB->LSB)
 * for uppercase telemetry characters `'0'-'9'`, `'A'-'Z'`, `'.'`, `':'`, `'/'`, `'-'`, `'%'`, `' '`.
 * Enables 100% DOM-free, Canvas2D-free, zero-GC telemetry rendering inside an `OffscreenCanvas` Worker!
 */
const GLYPH_ROWS_5X7: Readonly<Record<number, readonly [number, number, number, number, number, number, number]>> = {
  32: [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], // ' '
  37: [0x18, 0x19, 0x02, 0x04, 0x08, 0x13, 0x03], // '%'
  45: [0x00, 0x00, 0x00, 0x1f, 0x00, 0x00, 0x00], // '-'
  46: [0x00, 0x00, 0x00, 0x00, 0x00, 0x0c, 0x0c], // '.'
  47: [0x01, 0x02, 0x02, 0x04, 0x08, 0x08, 0x10], // '/'
  48: [0x0e, 0x11, 0x13, 0x15, 0x19, 0x11, 0x0e], // '0'
  49: [0x04, 0x0c, 0x04, 0x04, 0x04, 0x04, 0x0e], // '1'
  50: [0x0e, 0x11, 0x01, 0x06, 0x08, 0x10, 0x1f], // '2'
  51: [0x1f, 0x02, 0x04, 0x06, 0x01, 0x11, 0x0e], // '3'
  52: [0x02, 0x06, 0x0a, 0x12, 0x1f, 0x02, 0x02], // '4'
  53: [0x1f, 0x10, 0x1e, 0x01, 0x01, 0x11, 0x0e], // '5'
  54: [0x06, 0x08, 0x10, 0x1e, 0x11, 0x11, 0x0e], // '6'
  55: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x08, 0x08], // '7'
  56: [0x0e, 0x11, 0x11, 0x0e, 0x11, 0x11, 0x0e], // '8'
  57: [0x0e, 0x11, 0x11, 0x0f, 0x01, 0x02, 0x0c], // '9'
  58: [0x00, 0x0c, 0x0c, 0x00, 0x0c, 0x0c, 0x00], // ':'
  65: [0x0e, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11], // 'A'
  66: [0x1e, 0x11, 0x11, 0x1e, 0x11, 0x11, 0x1e], // 'B'
  67: [0x0e, 0x11, 0x10, 0x10, 0x10, 0x11, 0x0e], // 'C'
  68: [0x1c, 0x12, 0x11, 0x11, 0x11, 0x12, 0x1c], // 'D'
  69: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x1f], // 'E'
  70: [0x1f, 0x10, 0x10, 0x1e, 0x10, 0x10, 0x10], // 'F'
  71: [0x0e, 0x11, 0x10, 0x17, 0x11, 0x11, 0x0f], // 'G'
  72: [0x11, 0x11, 0x11, 0x1f, 0x11, 0x11, 0x11], // 'H'
  73: [0x0e, 0x04, 0x04, 0x04, 0x04, 0x04, 0x0e], // 'I'
  74: [0x07, 0x02, 0x02, 0x02, 0x12, 0x12, 0x0c], // 'J'
  75: [0x11, 0x12, 0x14, 0x18, 0x14, 0x12, 0x11], // 'K'
  76: [0x10, 0x10, 0x10, 0x10, 0x10, 0x10, 0x1f], // 'L'
  77: [0x11, 0x1b, 0x15, 0x15, 0x11, 0x11, 0x11], // 'M'
  78: [0x11, 0x19, 0x15, 0x13, 0x11, 0x11, 0x11], // 'N'
  79: [0x0e, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e], // 'O'
  80: [0x1e, 0x11, 0x11, 0x1e, 0x10, 0x10, 0x10], // 'P'
  81: [0x0e, 0x11, 0x11, 0x11, 0x15, 0x12, 0x0d], // 'Q'
  82: [0x1e, 0x11, 0x11, 0x1e, 0x14, 0x12, 0x11], // 'R'
  83: [0x0f, 0x10, 0x10, 0x0e, 0x01, 0x01, 0x1e], // 'S'
  84: [0x1f, 0x04, 0x04, 0x04, 0x04, 0x04, 0x04], // 'T'
  85: [0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x0e], // 'U'
  86: [0x11, 0x11, 0x11, 0x11, 0x11, 0x0a, 0x04], // 'V'
  87: [0x11, 0x11, 0x11, 0x15, 0x15, 0x1b, 0x11], // 'W'
  88: [0x11, 0x11, 0x0a, 0x04, 0x0a, 0x11, 0x11], // 'X'
  89: [0x11, 0x11, 0x0a, 0x04, 0x04, 0x04, 0x04], // 'Y'
  90: [0x1f, 0x01, 0x02, 0x04, 0x08, 0x10, 0x1f], // 'Z'
};

/** Pre-encoded static ASCII byte labels (allocated ONCE at module load -> 0 per-frame strings). */
function encodeLabel(str: string): Uint8Array {
  const arr = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) {
    arr[i] = str.charCodeAt(i);
  }
  return arr;
}

const LBL_WEBGPU = encodeLabel('WEBGPU ');
const LBL_WEBGL2 = encodeLabel('WEBGL2 ');
const LBL_SAB = encodeLabel('SAB  FPS:');
const LBL_LOC = encodeLabel('MAIN FPS:');
const LBL_FT = encodeLabel(' FT:');
const LBL_MS = encodeLabel('MS');
const LBL_ENT = encodeLabel('ENT:');
const LBL_VIS = encodeLabel(' VIS:');
const LBL_BKT = encodeLabel(' BKT:');
const LBL_AWK = encodeLabel('AWK:');
const LBL_AUD = encodeLabel(' VOX:');
const LBL_DSP = encodeLabel(' DSP:');
const LBL_US = encodeLabel('US');
const LBL_UPL = encodeLabel('UPL:');
const LBL_KB = encodeLabel('KB VRAM:');
const LBL_MB = encodeLabel('MB');
const LBL_BRAND = encodeLabel('GERRY ENGINE');

/**
 * Writes an unsigned integer into `buf` starting at `cursor` with **0 string allocations**.
 * Guards against non-finite inputs (`NaN`, `Infinity`) and clamps writes to `buf.length`.
 * Returns the updated cursor position.
 */
export function writeUintAscii(buf: Uint8Array, cursor: number, value: number): number {
  const cap = buf.length;
  if (cursor < 0 || cursor >= cap) return Math.min(Math.max(0, cursor), cap);
  if (!Number.isFinite(value) || value <= 0) {
    buf[cursor] = 48;
    return cursor + 1;
  }
  let n = Math.floor(value);
  if (n === 0) {
    buf[cursor] = 48;
    return cursor + 1;
  }
  let digits = 0;
  let tmp = n;
  while (tmp > 0) {
    tmp = Math.floor(tmp / 10);
    digits += 1;
  }
  const end = cursor + digits;
  let p = end - 1;
  while (n > 0) {
    if (p < cap) {
      buf[p] = 48 + (n % 10);
    }
    n = Math.floor(n / 10);
    p -= 1;
  }
  return end < cap ? end : cap;
}

/**
 * Writes a non-negative decimal with 2 fractional digits (`XX.YY`) into `buf` with **0 allocations**.
 */
export function writeFixed2Ascii(buf: Uint8Array, cursor: number, value: number): number {
  const cap = buf.length;
  const scaled = Math.max(0, Math.round((Number.isFinite(value) ? value : 0) * 100));
  const whole = Math.floor(scaled / 100);
  const frac = scaled % 100;
  let c = writeUintAscii(buf, cursor, whole);
  if (c < cap) buf[c++] = 46; // '.'
  if (c < cap) buf[c++] = 48 + Math.floor(frac / 10);
  if (c < cap) buf[c++] = 48 + (frac % 10);
  return c;
}

function writeBytes(buf: Uint8Array, cursor: number, src: Uint8Array): number {
  const cap = buf.length;
  if (cursor < 0 || cursor >= cap) return Math.min(Math.max(0, cursor), cap);
  const avail = cap - cursor;
  const count = src.length < avail ? src.length : avail;
  for (let i = 0; i < count; i++) {
    buf[cursor + i] = src[i]!;
  }
  return cursor + count;
}

export const HUD_TEX_WIDTH = 256 as const;
export const HUD_TEX_HEIGHT = 64 as const;

/**
 * Tier-2 Zero-GC Telemetry & Tactical Crosshair HUD (`#9` §2 / `#25` §3).
 *
 * Renders live 120 Hz telemetry digits + a 120-sample frame-pacing bar graph + a 1px crosshair
 * using pre-allocated `Uint8Array` pixel/ASCII buffers and two lightweight orthographic quads.
 * Allocates **0 bytes per frame** (no `toFixed`, no template literals, no DOM reflows, no `backdrop-filter`).
 */
export class ZeroGcTelemetryHud {
  private hudScene: THREE.Scene | null = null;
  private hudCamera: THREE.OrthographicCamera | null = null;

  private readonly pixels = new Uint8Array(HUD_TEX_WIDTH * HUD_TEX_HEIGHT * 4);
  private readonly lineBuf = new Uint8Array(64);
  private readonly frameHistoryMs = new Float32Array(120);
  private historyWriteIdx = 0;

  private readonly hudTexture: THREE.DataTexture;
  private panelMat: MeshBasicNodeMaterial | null = null;
  private panelMesh: THREE.Mesh | null = null;

  private readonly crosshairTex: THREE.DataTexture;
  private crosshairMat: MeshBasicNodeMaterial | null = null;
  private crosshairMesh: THREE.Mesh | null = null;
  private readonly uEnabled = uniform(1.0);

  private viewportWidth: number;
  private viewportHeight: number;
  private readonly minUpdateIntervalMs: number;
  private lastRasterizeMs = -Infinity;
  private uploadCount = 0;

  public enabled = true;

  constructor(viewportWidth = 1280, viewportHeight = 720, minUpdateIntervalMs = 66) {
    this.viewportWidth = Math.max(1, viewportWidth);
    this.viewportHeight = Math.max(1, viewportHeight);
    this.minUpdateIntervalMs = Math.max(0, minUpdateIntervalMs);

    this.hudTexture = new THREE.DataTexture(
      this.pixels,
      HUD_TEX_WIDTH,
      HUD_TEX_HEIGHT,
      THREE.RGBAFormat,
      THREE.UnsignedByteType,
    );
    this.hudTexture.name = 'Tier2ZeroGcTelemetryTex';
    this.hudTexture.minFilter = THREE.NearestFilter;
    this.hudTexture.magFilter = THREE.NearestFilter;
    this.hudTexture.generateMipmaps = false;
    this.hudTexture.flipY = false;
    // Keep NoColorSpace so post-tonemap sRGB LDR compositing (`composeOverLdrNode`) does not
    // apply an extra EOTF gamma crush (`x^2.2`) to HUD colors.
    this.hudTexture.colorSpace = THREE.NoColorSpace;

    // 16x16 crisp tactical crosshair DataTexture (NoColorSpace matching post-tonemap sRGB LDR)
    const chPixels = new Uint8Array(16 * 16 * 4);
    for (let i = 2; i <= 13; i++) {
      if (i === 7 || i === 8) continue; // center gap
      const hOff = (8 * 16 + i) << 2;
      const vOff = (i * 16 + 8) << 2;
      chPixels[hOff] = 34;
      chPixels[hOff + 1] = 211;
      chPixels[hOff + 2] = 238;
      chPixels[hOff + 3] = 235;
      chPixels[vOff] = 34;
      chPixels[vOff + 1] = 211;
      chPixels[vOff + 2] = 238;
      chPixels[vOff + 3] = 235;
    }
    this.crosshairTex = new THREE.DataTexture(
      chPixels,
      16,
      16,
      THREE.RGBAFormat,
      THREE.UnsignedByteType,
    );
    this.crosshairTex.minFilter = THREE.NearestFilter;
    this.crosshairTex.magFilter = THREE.NearestFilter;
    this.crosshairTex.generateMipmaps = false;
    this.crosshairTex.colorSpace = THREE.NoColorSpace;
    this.crosshairTex.needsUpdate = true;
  }

  public get pixelBuffer(): Uint8Array {
    return this.pixels;
  }

  public get textureUploadCount(): number {
    return this.uploadCount;
  }

  public get hasFallbackSceneAllocated(): boolean {
    return this.hudScene !== null;
  }

  public get fallbackCamera(): THREE.OrthographicCamera | null {
    return this.hudCamera;
  }

  public get fallbackPanelMesh(): THREE.Mesh | null {
    return this.panelMesh;
  }

  public get fallbackCrosshairMesh(): THREE.Mesh | null {
    return this.crosshairMesh;
  }

  private ensureFallbackScene(): void {
    if (this.hudScene !== null) return;

    this.hudScene = new THREE.Scene();
    // Standard right-handed orthographic camera (top = height > bottom = 0, det(P) > 0)
    // paired with positive mesh scales (det(M) > 0) prevents backface-culling under FrontSide!
    this.hudCamera = new THREE.OrthographicCamera(
      0,
      this.viewportWidth,
      this.viewportHeight,
      0,
      -1,
      1,
    );

    const flippedUv = vec2(uv().x, uv().y.oneMinus());

    this.panelMat = new MeshBasicNodeMaterial({
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.panelMat.colorNode = texture(this.hudTexture, flippedUv);

    const panelGeom = new THREE.PlaneGeometry(1, 1);
    this.panelMesh = new THREE.Mesh(panelGeom, this.panelMat);
    this.panelMesh.frustumCulled = false;

    this.crosshairMat = new MeshBasicNodeMaterial({
      transparent: true,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.crosshairMat.colorNode = texture(this.crosshairTex, flippedUv);

    const chGeom = new THREE.PlaneGeometry(16, 16);
    this.crosshairMesh = new THREE.Mesh(chGeom, this.crosshairMat);
    this.crosshairMesh.frustumCulled = false;

    this.hudScene.add(this.panelMesh, this.crosshairMesh);
    this.applyFallbackLayout();
  }

  private applyFallbackLayout(): void {
    if (!this.hudCamera || !this.panelMesh || !this.crosshairMesh) return;
    const w = this.viewportWidth;
    const h = this.viewportHeight;
    this.hudCamera.left = 0;
    this.hudCamera.right = w;
    this.hudCamera.top = h;
    this.hudCamera.bottom = 0;
    this.hudCamera.updateProjectionMatrix();

    // Scale 256x64 bitmap up to 1.5x (384x96), clamping cleanly on narrow viewports (< 408px CSS)
    const panelW = Math.min(384, Math.max(64, w - 24));
    const panelH = panelW * 0.25;
    this.panelMesh.scale.set(panelW, panelH, 1);
    this.panelMesh.position.set(12 + panelW * 0.5, h - 12 - panelH * 0.5, 0);

    this.crosshairMesh.scale.set(1, 1, 1);
    this.crosshairMesh.position.set(w * 0.5, h * 0.5, 0);
  }

  public resize(width: number, height: number): void {
    this.viewportWidth = Math.max(1, width);
    this.viewportHeight = Math.max(1, height);
    this.applyFallbackLayout();
  }

  /**
   * Records frame timing every frame and rasterizes the telemetry snapshot into the fixed
   * `256 x 64` RGBA8 buffer with **0 heap allocations**, throttled to ~15 Hz (`>= 66 ms`)
   * unless `force === true` to avoid redundant 64 KiB/frame GPU texture uploads at 120 Hz.
   */
  public update(
    snap: HudTelemetrySnapshot,
    force = false,
    nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now(),
  ): boolean {
    const safeFrameMs = Number.isFinite(snap.frameTimeMs) && snap.frameTimeMs >= 0 ? snap.frameTimeMs : 0;
    this.frameHistoryMs[this.historyWriteIdx] = safeFrameMs;
    this.historyWriteIdx = (this.historyWriteIdx + 1) % this.frameHistoryMs.length;

    if (!force && nowMs - this.lastRasterizeMs < this.minUpdateIntervalMs) {
      return false;
    }
    this.lastRasterizeMs = nowMs;
    this.uploadCount += 1;

    // Dark obsidian-slate translucent background (16, 22, 34, 210) — NO backdrop-filter swapchain readback!
    const px = this.pixels;
    for (let i = 0; i < px.length; i += 4) {
      px[i] = 16;
      px[i + 1] = 22;
      px[i + 2] = 34;
      px[i + 3] = 210;
    }

    // 1px brand accent top border: Electric Cyan (#22D3EE) -> Forge Amber (#F59E0B) right accent
    for (let x = 0; x < HUD_TEX_WIDTH; x++) {
      const o = x << 2;
      if (x < 180) {
        px[o] = 34;
        px[o + 1] = 211;
        px[o + 2] = 238;
      } else {
        px[o] = 245;
        px[o + 1] = 158;
        px[o + 2] = 11;
      }
      px[o + 3] = 255;
    }

    const lb = this.lineBuf;

    // Line 1 (y = 4): "WEBGPU SAB  FPS:120 FT:8.33MS"
    let len = 0;
    len = writeBytes(lb, len, snap.backend === 'webgpu' ? LBL_WEBGPU : LBL_WEBGL2);
    len = writeBytes(lb, len, snap.runtimeMode === 'worker-sab' ? LBL_SAB : LBL_LOC);
    len = writeUintAscii(lb, len, Math.round(snap.fps));
    len = writeBytes(lb, len, LBL_FT);
    len = writeFixed2Ascii(lb, len, snap.frameTimeMs);
    len = writeBytes(lb, len, LBL_MS);
    this.blitAsciiLine(lb, len, 4, 4, 34, 211, 238);

    // Line 2 (y = 14): "ENT:50000 VIS:17500 BKT:32"
    len = 0;
    len = writeBytes(lb, len, LBL_ENT);
    len = writeUintAscii(lb, len, snap.totalEntities);
    len = writeBytes(lb, len, LBL_VIS);
    len = writeUintAscii(lb, len, snap.visibleInstances);
    len = writeBytes(lb, len, LBL_BKT);
    len = writeUintAscii(lb, len, snap.activeBuckets);
    this.blitAsciiLine(lb, len, 4, 14, 248, 250, 252);

    // Line 3 (y = 24): "AWK:2200 VOX:64 DSP:98US"
    len = 0;
    len = writeBytes(lb, len, LBL_AWK);
    len = writeUintAscii(lb, len, snap.awakeBodies);
    len = writeBytes(lb, len, LBL_AUD);
    len = writeUintAscii(lb, len, snap.activeAudioVoices);
    len = writeBytes(lb, len, LBL_DSP);
    len = writeUintAscii(lb, len, Math.round(snap.audioQuantumUs));
    len = writeBytes(lb, len, LBL_US);
    this.blitAsciiLine(lb, len, 4, 24, 248, 250, 252);

    // Line 4 (y = 34): "UPL:560KB VRAM:86MB" + right-aligned "GERRY ENGINE" brand tag (Forge Amber #FB923C)
    len = 0;
    len = writeBytes(lb, len, LBL_UPL);
    len = writeUintAscii(lb, len, Math.round(snap.uploadBytesPerFrame / 1024));
    len = writeBytes(lb, len, LBL_KB);
    len = writeUintAscii(lb, len, Math.round(snap.vramTexturesBytes / (1024 * 1024)));
    len = writeBytes(lb, len, LBL_MB);
    this.blitAsciiLine(lb, len, 4, 34, 186, 204, 226);
    this.blitAsciiLine(LBL_BRAND, LBL_BRAND.length, 181, 34, 251, 146, 60);

    // Rolling 120-frame frame-time sparkline bar graph (y = 45..61, x = 4..243, 2px per bar)
    const graphBaseY = 61;
    const maxBarH = 16;
    const histLen = this.frameHistoryMs.length;
    for (let s = 0; s < histLen; s++) {
      const idx = (this.historyWriteIdx + s) % histLen;
      const ft = this.frameHistoryMs[idx] ?? 0;
      if (ft <= 0) continue;
      // 16.66 ms maps to full 16px bar; 8.33 ms (120Hz budget) maps to 8px Electric Cyan
      const barH = Math.max(1, Math.min(maxBarH, Math.round(ft)));
      const over120 = ft > 8.5;
      const over60 = ft > 16.8;
      const r = over60 ? 244 : over120 ? 245 : 34;
      const g = over60 ? 63 : over120 ? 158 : 211;
      const b = over60 ? 94 : over120 ? 11 : 238;

      const x0 = 4 + s * 2;
      for (let dy = 0; dy < barH; dy++) {
        const y = graphBaseY - dy;
        const p0 = (y * HUD_TEX_WIDTH + x0) << 2;
        px[p0] = r;
        px[p0 + 1] = g;
        px[p0 + 2] = b;
        px[p0 + 3] = 240;
      }
    }

    this.hudTexture.needsUpdate = true;
    return true;
  }

  private blitAsciiLine(
    chars: Uint8Array,
    length: number,
    startX: number,
    startY: number,
    r: number,
    g: number,
    b: number,
  ): void {
    const px = this.pixels;
    let penX = startX;
    for (let i = 0; i < length; i++) {
      if (penX + 5 >= HUD_TEX_WIDTH) break;
      const code = chars[i] ?? 32;
      const glyph = GLYPH_ROWS_5X7[code] ?? GLYPH_ROWS_5X7[32]!;
      for (let row = 0; row < 7; row++) {
        const rowBits = glyph[row] ?? 0;
        if (rowBits === 0) continue;
        const y = startY + row;
        if (y >= HUD_TEX_HEIGHT) break;
        for (let col = 0; col < 5; col++) {
          if ((rowBits & (1 << (4 - col))) !== 0) {
            const off = (y * HUD_TEX_WIDTH + (penX + col)) << 2;
            px[off] = r;
            px[off + 1] = g;
            px[off + 2] = b;
            px[off + 3] = 255;
          }
        }
      }
      penX += 6; // 5px glyph + 1px kerning
    }
  }

  public render(renderer: WebGPURenderer): void {
    this.uEnabled.value = this.enabled ? 1.0 : 0.0;
    if (!this.enabled) return;
    this.ensureFallbackScene();
    // Temporarily mirror `RenderPipeline.render()`'s direct-to-swapchain state so the already-sRGB
    // HUD overlay draws straight onto the resolved canvas surface (`needsFrameBufferTarget === false`,
    // `samples === 0`), avoiding AgX tonemapping, double-gamma washout, and WebGPU MSAA attachment mismatch.
    const rendererInternal = renderer as unknown as {
      autoClear: boolean;
      toneMapping?: THREE.ToneMapping;
      outputColorSpace?: THREE.ColorSpace;
      dithering?: boolean;
      _samples?: number;
    };
    const prevAutoClear = rendererInternal.autoClear;
    const hasToneMapping = 'toneMapping' in rendererInternal;
    const hasOutputColorSpace = 'outputColorSpace' in rendererInternal;
    const hasDithering = 'dithering' in rendererInternal;
    const hasSamples = typeof rendererInternal._samples === 'number';
    const prevToneMapping = rendererInternal.toneMapping;
    const prevOutputColorSpace = rendererInternal.outputColorSpace;
    const prevDithering = rendererInternal.dithering;
    const prevSamples = rendererInternal._samples;

    rendererInternal.autoClear = false;
    if (hasToneMapping) rendererInternal.toneMapping = THREE.NoToneMapping;
    if (hasOutputColorSpace) {
      rendererInternal.outputColorSpace =
        THREE.ColorManagement.workingColorSpace as THREE.ColorSpace;
    }
    if (hasDithering) rendererInternal.dithering = false;
    if (hasSamples) rendererInternal._samples = 0;

    try {
      renderer.render(this.hudScene!, this.hudCamera!);
    } finally {
      rendererInternal.autoClear = prevAutoClear;
      if (hasToneMapping && prevToneMapping !== undefined) {
        rendererInternal.toneMapping = prevToneMapping;
      }
      if (hasOutputColorSpace && prevOutputColorSpace !== undefined) {
        rendererInternal.outputColorSpace = prevOutputColorSpace;
      }
      if (hasDithering && prevDithering !== undefined) {
        rendererInternal.dithering = prevDithering;
      }
      if (hasSamples && prevSamples !== undefined) {
        rendererInternal._samples = prevSamples;
      }
    }
  }

  /**
   * Builds a zero-pass TSL LDR screen-space overlay node compositing the `256 x 64` (`384 x 96` CSS px)
   * telemetry panel and `16 x 16` tactical crosshair directly inside `THREE.RenderPipeline.outputNode`.
   * Eliminates extra render passes and avoids `RenderPipeline` + `renderer.render()` swapchain clear conflicts.
   */
  public composeOverLdrNode(baseLdrNode: Node): Node {
    this.uEnabled.value = this.enabled ? 1.0 : 0.0;
    const cssCoord = screenCoordinate.div(screenDPR);
    const cssViewport = screenSize.div(screenDPR);

    // Top-left 384x96 telemetry panel at (12, 12), clamped proportionally on narrow viewports (< 408px CSS)
    const panelW = cssViewport.x.sub(float(24.0)).max(float(64.0)).min(float(384.0));
    const panelH = panelW.mul(float(0.25));
    const panelUv = cssCoord.sub(vec2(12.0, 12.0)).div(vec2(panelW, panelH));
    const inPanel = step(float(0.0), panelUv.x)
      .mul(step(panelUv.x, float(1.0)))
      .mul(step(float(0.0), panelUv.y))
      .mul(step(panelUv.y, float(1.0)));
    const panelSample = texture(this.hudTexture, panelUv.clamp(0.0, 1.0));
    const panelAlpha = panelSample.a.mul(inPanel).mul(this.uEnabled);

    const baseVec4 = baseLdrNode as unknown as Node<'vec4'>;
    const withPanelRgb = mix(baseVec4.rgb, panelSample.rgb, panelAlpha);

    // Center 16x16 tactical crosshair
    const chTopLeft = cssViewport.mul(0.5).sub(vec2(8.0, 8.0));
    const chUv = cssCoord.sub(chTopLeft).div(vec2(16.0, 16.0));
    const inCh = step(float(0.0), chUv.x)
      .mul(step(chUv.x, float(1.0)))
      .mul(step(float(0.0), chUv.y))
      .mul(step(chUv.y, float(1.0)));
    const chSample = texture(this.crosshairTex, chUv.clamp(0.0, 1.0));
    const chAlpha = chSample.a.mul(inCh).mul(this.uEnabled);

    const finalRgb = mix(withPanelRgb, chSample.rgb, chAlpha);
    return vec4(finalRgb, float(1.0));
  }

  public syncEnabledUniform(): void {
    this.uEnabled.value = this.enabled ? 1.0 : 0.0;
  }

  public dispose(): void {
    if (this.panelMesh) {
      this.panelMesh.geometry.dispose();
      this.panelMesh = null;
    }
    this.panelMat?.dispose();
    this.panelMat = null;
    this.hudTexture.dispose();

    if (this.crosshairMesh) {
      this.crosshairMesh.geometry.dispose();
      this.crosshairMesh = null;
    }
    this.crosshairMat?.dispose();
    this.crosshairMat = null;
    this.crosshairTex.dispose();

    this.hudScene = null;
    this.hudCamera = null;
  }
}
