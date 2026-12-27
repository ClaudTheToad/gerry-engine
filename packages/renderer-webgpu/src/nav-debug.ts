import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import { Fn, float, select, texture, vec3, vec4 } from 'three/tsl';
import {
  NAV_AT_GOAL,
  NAV_INFO_BYTE_OFFSETS,
  NAV_INFO_BYTES,
  NAV_INFO_MAGIC,
  NAV_UNREACHED,
  NAV_WALL,
} from '@gerry-engine/abi';

export interface NavInfoSnapshot {
  readonly width: number;
  readonly height: number;
  readonly cellMeters: number;
  readonly originX: number;
  readonly originZ: number;
  readonly slotsLive: number;
  readonly flags: number;
}

/**
 * Single-draw-call GPU flow-field / cost-field overlay (`?navdebug=1`) powered by an `R8` `DataTexture`
 * (`THREE.RedFormat`, `UnsignedByteType`, `NearestFilter`, `flipY=false`).
 */
export class NavDebugOverlay {
  private readonly mesh: THREE.Mesh<THREE.PlaneGeometry, MeshBasicNodeMaterial>;
  private readonly geometry: THREE.PlaneGeometry;
  private readonly material: MeshBasicNodeMaterial;
  private tex: THREE.DataTexture | null = null;
  private backing: Uint8Array | null = null;
  private texW = 0;
  private texH = 0;
  private visible = false;

  constructor(yOffset = 0.08) {
    this.geometry = new THREE.PlaneGeometry(1, 1);
    this.geometry.rotateX(-Math.PI / 2);

    this.material = new MeshBasicNodeMaterial({
      name: 'NavDebugFlowOverlayMat',
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });

    // Allocate 1x1 initial R8 texture until first nav grid snapshot arrives
    this.ensureTexture(1, 1);

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'NavDebugOverlayMesh';
    this.mesh.position.set(0, yOffset, 0);
    this.mesh.visible = false;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 10;
  }

  public get object3d(): THREE.Mesh {
    return this.mesh;
  }

  public get dataTexture(): THREE.DataTexture | null {
    return this.tex;
  }

  public isVisible(): boolean {
    return this.visible;
  }

  public setVisible(visible: boolean): void {
    this.visible = visible;
    this.mesh.visible = visible && this.texW > 1;
  }

  private ensureTexture(w: number, h: number): THREE.DataTexture {
    if (this.tex && this.texW === w && this.texH === h) {
      return this.tex;
    }
    this.tex?.dispose();
    const buf = new Uint8Array(w * h);
    const tex = new THREE.DataTexture(
      buf,
      w,
      h,
      THREE.RedFormat,
      THREE.UnsignedByteType,
    );
    tex.name = `NavDebugR8Tex_${w}x${h}`;
    tex.flipY = false;
    tex.minFilter = THREE.NearestFilter;
    tex.magFilter = THREE.NearestFilter;
    tex.wrapS = THREE.ClampToEdgeWrapping;
    tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.generateMipmaps = false;
    tex.colorSpace = THREE.NoColorSpace;
    tex.needsUpdate = true;

    this.tex = tex;
    this.backing = buf;
    this.texW = w;
    this.texH = h;

    // Colorize R8 cell byte codes:
    // 0..7 -> cyan/blue gradient by direction, 8 (NAV_AT_GOAL) -> green, 254 (UNREACHED) -> amber, 255 (WALL) -> red
    const texNode = texture(tex);
    const sampled = Fn(() => {
      const code = texNode.r.mul(255.0);
      const isWall = code.greaterThanEqual(float(NAV_WALL - 0.5));
      const isUnreached = code.greaterThanEqual(float(NAV_UNREACHED - 0.5)).and(isWall.not());
      const isGoal = code.greaterThanEqual(float(NAV_AT_GOAL - 0.5)).and(code.lessThan(float(NAV_AT_GOAL + 0.5)));

      const dirHue = code.div(8.0);
      const dirColor = vec3(float(0.1), dirHue.mul(0.6).add(0.35), float(0.95).sub(dirHue.mul(0.45)));
      const goalColor = vec3(0.15, 0.95, 0.4);
      const unreachedColor = vec3(0.95, 0.65, 0.1);
      const wallColor = vec3(0.75, 0.15, 0.15);

      const c1 = select(isGoal, goalColor, dirColor);
      const c2 = select(isUnreached, unreachedColor, c1);
      const rgb = select(isWall, wallColor, c2);
      const alpha = select(isWall, float(0.42), float(0.34));
      return vec4(rgb, alpha);
    })();

    this.material.colorNode = sampled.xyz;
    this.material.opacityNode = sampled.w;
    this.material.needsUpdate = true;

    return tex;
  }

  /**
   * Parses `NavInfo` directly from Wasm linear memory (`48 B`) and updates the R8 overlay texture.
   */
  public updateFromWasm(
    wasmMemory: WebAssembly.Memory,
    navInfoByteOffset: number,
    layerByteOffset: number,
  ): NavInfoSnapshot {
    const rawBuf = wasmMemory.buffer;
    if (navInfoByteOffset + NAV_INFO_BYTES > rawBuf.byteLength) {
      throw new RangeError('NavInfo offset exceeds Wasm memory bounds');
    }
    const u32 = new Uint32Array(rawBuf, navInfoByteOffset, NAV_INFO_BYTES >>> 2);
    const f32 = new Float32Array(rawBuf, navInfoByteOffset, NAV_INFO_BYTES >>> 2);

    const magic = u32[NAV_INFO_BYTE_OFFSETS.magic >>> 2] ?? 0;
    if (magic !== NAV_INFO_MAGIC) {
      throw new Error(
        `Invalid NavInfo magic: expected 0x${NAV_INFO_MAGIC.toString(16)}, got 0x${magic.toString(16)}`,
      );
    }

    const info: NavInfoSnapshot = {
      width: u32[NAV_INFO_BYTE_OFFSETS.w >>> 2] ?? 0,
      height: u32[NAV_INFO_BYTE_OFFSETS.h >>> 2] ?? 0,
      cellMeters: f32[NAV_INFO_BYTE_OFFSETS.cellM >>> 2] ?? 1,
      originX: f32[NAV_INFO_BYTE_OFFSETS.originX >>> 2] ?? 0,
      originZ: f32[NAV_INFO_BYTE_OFFSETS.originZ >>> 2] ?? 0,
      slotsLive: u32[NAV_INFO_BYTE_OFFSETS.slotsLive >>> 2] ?? 0,
      flags: u32[NAV_INFO_BYTE_OFFSETS.flags >>> 2] ?? 0,
    };

    const cellCount = info.width * info.height;
    if (layerByteOffset + cellCount > rawBuf.byteLength) {
      throw new RangeError('Nav debug layer slice exceeds Wasm memory bounds');
    }
    const cells = new Uint8Array(rawBuf, layerByteOffset, cellCount);
    this.updateFromBytes(info, cells);
    return info;
  }

  /**
   * Uploads grid dimensions + `Uint8Array` R8 cell bytes into the single-quad overlay texture.
   */
  public updateFromBytes(info: NavInfoSnapshot, cells: Uint8Array): void {
    const w = Math.max(1, info.width);
    const h = Math.max(1, info.height);
    const tex = this.ensureTexture(w, h);
    const needed = w * h;
    if (this.backing && cells.length >= needed) {
      this.backing.set(cells.subarray(0, needed));
      tex.needsUpdate = true;
    }

    const worldW = w * info.cellMeters;
    const worldH = h * info.cellMeters;
    this.mesh.scale.set(worldW, 1, worldH);
    this.mesh.position.x = info.originX + worldW * 0.5;
    this.mesh.position.z = info.originZ + worldH * 0.5;
    this.mesh.updateMatrixWorld(true);
    this.mesh.visible = this.visible && w > 1;
  }

  public dispose(): void {
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
    this.tex?.dispose();
    this.tex = null;
    this.backing = null;
  }
}
