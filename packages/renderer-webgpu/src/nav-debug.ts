import * as THREE from 'three';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import { Fn, float, select, texture, uniform, vec3, vec4 } from 'three/tsl';
import {
  GERRY_ABI_VERSION,
  NAV_AT_GOAL,
  NAV_INFO_BYTE_OFFSETS,
  NAV_INFO_BYTES,
  NAV_INFO_MAGIC,
  NAV_MAX_SLOTS,
  NAV_UNREACHED,
  NAV_WALL,
  NavDebugLayer,
} from '@gerry-engine/abi';

export interface NavInfoSnapshot {
  readonly width: number;
  readonly height: number;
  readonly cellMeters: number;
  readonly originX: number;
  readonly originZ: number;
  readonly slotsLive: number;
  readonly flags: number;
  readonly version?: number;
  readonly gridHashLo?: number;
  readonly gridHashHi?: number;
  readonly slot?: number;
  readonly layer?: number;
  readonly uploaded?: boolean;
}

export interface NavDebugLayerOptions {
  readonly enabled?: boolean;
  readonly slot?: number;
  readonly layer?: number;
  readonly yOffset?: number;
  readonly dim?: 2 | 3;
}

/**
 * Single-draw-call GPU flow-field / cost / integration / overlay (`?navdebug=1`) powered by an
 * `R8` `DataTexture` (`THREE.RedFormat`, `UnsignedByteType`, `NearestFilter`, `flipY=false`),
 * skipping redundant CPU->GPU `Uint8Array` uploads whenever `grid_hash` & layer view are unchanged.
 */
export class NavDebugOverlay {
  private readonly mesh: THREE.Mesh<THREE.PlaneGeometry, MeshBasicNodeMaterial>;
  private readonly geometry: THREE.PlaneGeometry;
  private readonly material: MeshBasicNodeMaterial;
  private readonly uLayer = uniform(NavDebugLayer.Flow as number);
  private tex: THREE.DataTexture | null = null;
  private backing: Uint8Array | null = null;
  private texW = 0;
  private texH = 0;
  private visible = false;
  private hasData = false;

  private currentSlot = 0;
  private currentLayer: number = NavDebugLayer.Flow;
  private currentYOffset: number;
  private currentDim: 2 | 3;
  private geometryRotatedToXz: boolean;
  private uploadTotal = 0;

  private lastHashLo = -1;
  private lastHashHi = -1;
  private lastW = -1;
  private lastH = -1;
  private lastCellMeters = Number.NaN;
  private lastOriginX = Number.NaN;
  private lastOriginZ = Number.NaN;
  private lastSlotsLive = -1;
  private lastFlags = -1;
  private lastUploadedSlot = -1;
  private lastUploadedLayer = -1;

  private cachedBuffer: ArrayBufferLike | null = null;
  private cachedDv: DataView | null = null;
  private cachedU8: Uint8Array | null = null;

  private readonly cachedResult: {
    width: number;
    height: number;
    cellMeters: number;
    originX: number;
    originZ: number;
    slotsLive: number;
    flags: number;
    version: number;
    gridHashLo: number;
    gridHashHi: number;
    slot: number;
    layer: number;
    uploaded: boolean;
  } = {
    width: 0,
    height: 0,
    cellMeters: 1,
    originX: 0,
    originZ: 0,
    slotsLive: 0,
    flags: 0,
    version: GERRY_ABI_VERSION,
    gridHashLo: 0,
    gridHashHi: 0,
    slot: 0,
    layer: NavDebugLayer.Flow,
    uploaded: false,
  };

  constructor(yOffset?: number, dim: 2 | 3 = 3) {
    this.currentDim = dim === 2 ? 2 : 3;
    const resolvedOffset = yOffset ?? (this.currentDim === 2 ? -0.08 : 0.08);
    this.currentYOffset = resolvedOffset;
    this.geometry = new THREE.PlaneGeometry(1, 1);
    if (this.currentDim === 3) {
      this.geometry.rotateX(-Math.PI / 2);
      this.geometryRotatedToXz = true;
    } else {
      this.geometryRotatedToXz = false;
    }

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
    if (this.currentDim === 2) {
      this.mesh.position.set(0, 0, resolvedOffset);
    } else {
      this.mesh.position.set(0, resolvedOffset, 0);
    }
    this.mesh.visible = false;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = 10;
  }

  public get dim(): 2 | 3 {
    return this.currentDim;
  }

  public get object3d(): THREE.Mesh {
    return this.mesh;
  }

  public get dataTexture(): THREE.DataTexture | null {
    return this.tex;
  }

  public get slot(): number {
    return this.currentSlot;
  }

  public get layer(): number {
    return this.currentLayer;
  }

  public get yOffset(): number {
    return this.currentYOffset;
  }

  public get uploadCount(): number {
    return this.uploadTotal;
  }

  public isVisible(): boolean {
    return this.visible;
  }

  public setVisible(visible: boolean): void {
    this.visible = visible;
    this.mesh.visible = visible && this.hasData && this.texW >= 1 && this.texH >= 1;
  }

  public setLayerConfig(config: NavDebugLayerOptions): void {
    let dimChanged = false;
    if (config.dim === 2 || config.dim === 3) {
      if (config.dim !== this.currentDim) {
        this.currentDim = config.dim;
        dimChanged = true;
        if (config.dim === 2 && this.geometryRotatedToXz) {
          this.geometry.rotateX(Math.PI / 2);
          this.geometryRotatedToXz = false;
        } else if (config.dim === 3 && !this.geometryRotatedToXz) {
          this.geometry.rotateX(-Math.PI / 2);
          this.geometryRotatedToXz = true;
        }
        if (config.yOffset === undefined) {
          this.currentYOffset = config.dim === 2 ? -0.08 : 0.08;
        }
      }
    }
    if (config.slot !== undefined) {
      const clampedSlot = Math.max(0, Math.min(NAV_MAX_SLOTS - 1, config.slot | 0));
      if (clampedSlot !== this.currentSlot) {
        this.currentSlot = clampedSlot;
        this.invalidateCache();
      }
    }
    if (config.layer !== undefined) {
      const clampedLayer = Math.max(
        NavDebugLayer.Cost,
        Math.min(NavDebugLayer.Overlay, config.layer | 0),
      );
      if (clampedLayer !== this.currentLayer) {
        this.currentLayer = clampedLayer;
        this.uLayer.value = clampedLayer;
        this.invalidateCache();
      }
    }
    if (config.yOffset !== undefined && Number.isFinite(config.yOffset)) {
      this.currentYOffset = config.yOffset;
    }
    if (dimChanged || (config.yOffset !== undefined && Number.isFinite(config.yOffset))) {
      if (this.hasData) {
        this.applyMeshTransform(
          Math.max(1, this.lastW),
          Math.max(1, this.lastH),
          this.lastCellMeters,
          this.lastOriginX,
          this.lastOriginZ,
        );
      } else {
        if (this.currentDim === 2) {
          this.mesh.position.set(0, 0, this.currentYOffset);
        } else {
          this.mesh.position.set(0, this.currentYOffset, 0);
        }
        this.mesh.updateMatrixWorld(true);
      }
    }
    if (config.enabled !== undefined) {
      this.setVisible(config.enabled);
    }
  }

  private applyMeshTransform(
    w: number,
    h: number,
    cellMeters: number,
    originX: number,
    originZ: number,
  ): void {
    const worldW = w * cellMeters;
    const worldH = h * cellMeters;
    if (this.currentDim === 2) {
      this.mesh.scale.set(worldW, worldH, 1);
      this.mesh.position.set(
        originX + worldW * 0.5,
        originZ + worldH * 0.5,
        this.currentYOffset,
      );
    } else {
      this.mesh.scale.set(worldW, 1, worldH);
      this.mesh.position.set(
        originX + worldW * 0.5,
        this.currentYOffset,
        originZ + worldH * 0.5,
      );
    }
    this.mesh.updateMatrixWorld(true);
  }

  public invalidateCache(): void {
    this.lastUploadedSlot = -1;
    this.lastUploadedLayer = -1;
  }

  private ensureMemoryViews(rawBuf: ArrayBufferLike): { dv: DataView; u8: Uint8Array } {
    if (this.cachedBuffer !== rawBuf || !this.cachedDv || !this.cachedU8) {
      this.cachedBuffer = rawBuf;
      this.cachedDv = new DataView(rawBuf);
      this.cachedU8 = new Uint8Array(rawBuf);
    }
    return { dv: this.cachedDv, u8: this.cachedU8 };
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

    // Colorize R8 cell byte codes cleanly per active `NavDebugLayer`:
    // - Cost (0): 0..2 cool slate, 3..254 warm amber/orange gradient, 255 -> red wall
    // - Integ (2): 0..254 cyan -> green -> purple integration distance ramp, 255 -> red wall
    // - Flow (1) / Overlay (3): 0..7 cyan/blue dirs, 8 NAV_AT_GOAL -> green, 254 UNREACHED -> amber, 255 WALL -> red
    const texNode = texture(tex);
    const layerNode = this.uLayer;
    const sampled = Fn(() => {
      const code = texNode.r.mul(255.0);
      const isWall = code.greaterThanEqual(float(NAV_WALL - 0.5));
      const isCost = layerNode.lessThan(float(0.5));
      const isInteg = layerNode.greaterThanEqual(float(1.5)).and(layerNode.lessThan(float(2.5)));
      const isOverlay = layerNode.greaterThanEqual(float(2.5));

      // Flow / Overlay
      const isUnreached = code.greaterThanEqual(float(NAV_UNREACHED - 0.5)).and(isWall.not());
      const isGoal = code
        .greaterThanEqual(float(NAV_AT_GOAL - 0.5))
        .and(code.lessThan(float(NAV_AT_GOAL + 0.5)));
      const dirHue = code.div(8.0);
      const dirColor = vec3(
        float(0.1),
        dirHue.mul(0.6).add(0.35),
        float(0.95).sub(dirHue.mul(0.45)),
      );
      const goalColor = vec3(0.15, 0.95, 0.4);
      const unreachedColor = vec3(0.95, 0.65, 0.1);
      const wallColor = vec3(0.75, 0.15, 0.15);

      const flowC1 = select(isGoal, goalColor, dirColor);
      const flowC2 = select(isUnreached, unreachedColor, flowC1);
      const flowRgb = select(isWall, wallColor, flowC2);

      // Cost layer ramp
      const costNorm = code.sub(1.0).div(253.0).clamp(0.0, 1.0);
      const isWeightedCost = code.greaterThan(float(2.5));
      const baseCostColor = vec3(0.12, 0.24, 0.38);
      const stampCostColor = vec3(
        float(0.96),
        float(0.82).sub(costNorm.mul(0.52)),
        float(0.12),
      );
      const costRgb = select(isWall, wallColor, select(isWeightedCost, stampCostColor, baseCostColor));

      // Integration distance heatmap
      const integNorm = code.div(254.0).clamp(0.0, 1.0);
      const integRgb = select(
        isWall,
        wallColor,
        vec3(
          integNorm.mul(0.85),
          float(1.0).sub(integNorm).mul(0.9),
          float(0.35).add(integNorm.mul(0.65)),
        ),
      );

      const layerRgb1 = select(isInteg, integRgb, flowRgb);
      const rgb = select(isCost, costRgb, layerRgb1);
      const overlayWallAlpha = select(isOverlay, float(0.52), float(0.42));
      const alpha = select(isWall, overlayWallAlpha, float(0.34));
      return vec4(rgb, alpha);
    })();

    this.material.colorNode = sampled.xyz;
    this.material.opacityNode = sampled.w;
    this.material.needsUpdate = true;

    return tex;
  }

  /**
   * Parses `NavInfo` directly from Wasm linear memory (`48 B`), validates `NAV_INFO_MAGIC`
   * and `version === GERRY_ABI_VERSION`, and uploads the `R8` layer texture only when dirty.
   */
  public updateFromWasm(
    wasmMemory: WebAssembly.Memory,
    navInfoByteOffset: number,
    layerByteOffset: number,
    options?: { readonly force?: boolean },
  ): NavInfoSnapshot {
    const rawBuf = wasmMemory.buffer;
    if (navInfoByteOffset + NAV_INFO_BYTES > rawBuf.byteLength) {
      throw new RangeError('NavInfo offset exceeds Wasm memory bounds');
    }

    const { dv, u8 } = this.ensureMemoryViews(rawBuf);
    const magic = dv.getUint32(navInfoByteOffset + NAV_INFO_BYTE_OFFSETS.magic, true);
    if (magic !== NAV_INFO_MAGIC) {
      throw new Error(
        `Invalid NavInfo magic: expected 0x${NAV_INFO_MAGIC.toString(16)}, got 0x${magic.toString(16)}`,
      );
    }

    const version = dv.getUint32(navInfoByteOffset + NAV_INFO_BYTE_OFFSETS.version, true);
    if (version !== GERRY_ABI_VERSION) {
      throw new Error(
        `NavInfo ABI version mismatch: expected 0x${GERRY_ABI_VERSION.toString(16)}, got 0x${version.toString(16)}`,
      );
    }

    const width = dv.getUint32(navInfoByteOffset + NAV_INFO_BYTE_OFFSETS.w, true);
    const height = dv.getUint32(navInfoByteOffset + NAV_INFO_BYTE_OFFSETS.h, true);
    const cellMeters = dv.getFloat32(navInfoByteOffset + NAV_INFO_BYTE_OFFSETS.cellM, true);
    const originX = dv.getFloat32(navInfoByteOffset + NAV_INFO_BYTE_OFFSETS.originX, true);
    const originZ = dv.getFloat32(navInfoByteOffset + NAV_INFO_BYTE_OFFSETS.originZ, true);
    const slotsLive = dv.getUint32(navInfoByteOffset + NAV_INFO_BYTE_OFFSETS.slotsLive, true);
    const gridHashLo = dv.getUint32(navInfoByteOffset + NAV_INFO_BYTE_OFFSETS.gridHashLo, true);
    const gridHashHi = dv.getUint32(navInfoByteOffset + NAV_INFO_BYTE_OFFSETS.gridHashHi, true);
    const flags = dv.getUint32(navInfoByteOffset + NAV_INFO_BYTE_OFFSETS.flags, true);

    const cellCount = width * height;
    if (layerByteOffset + cellCount > rawBuf.byteLength) {
      throw new RangeError('Nav debug layer slice exceeds Wasm memory bounds');
    }

    const isDirty = this.isSnapshotDirty(
      width,
      height,
      cellMeters,
      originX,
      originZ,
      slotsLive,
      gridHashLo,
      gridHashHi,
      flags,
      options?.force === true,
    );

    if (isDirty) {
      const cells = u8.subarray(layerByteOffset, layerByteOffset + cellCount);
      this.uploadCells(
        width,
        height,
        cellMeters,
        originX,
        originZ,
        slotsLive,
        gridHashLo,
        gridHashHi,
        flags,
        cells,
      );
    } else {
      this.mesh.visible = this.visible && this.hasData && this.texW >= 1 && this.texH >= 1;
    }

    if (!isDirty) {
      this.cachedResult.width = width;
      this.cachedResult.height = height;
      this.cachedResult.cellMeters = cellMeters;
      this.cachedResult.originX = originX;
      this.cachedResult.originZ = originZ;
      this.cachedResult.slotsLive = slotsLive;
      this.cachedResult.flags = flags;
      this.cachedResult.version = version;
      this.cachedResult.gridHashLo = gridHashLo;
      this.cachedResult.gridHashHi = gridHashHi;
      this.cachedResult.slot = this.currentSlot;
      this.cachedResult.layer = this.currentLayer;
      this.cachedResult.uploaded = false;
      return this.cachedResult;
    }

    return {
      width,
      height,
      cellMeters,
      originX,
      originZ,
      slotsLive,
      flags,
      version,
      gridHashLo,
      gridHashHi,
      slot: this.currentSlot,
      layer: this.currentLayer,
      uploaded: true,
    };
  }

  private isSnapshotDirty(
    width: number,
    height: number,
    cellMeters: number,
    originX: number,
    originZ: number,
    slotsLive: number,
    gridHashLo: number,
    gridHashHi: number,
    flags: number,
    force: boolean,
  ): boolean {
    if (force || !this.hasData) return true;
    if (
      width !== this.lastW ||
      height !== this.lastH ||
      cellMeters !== this.lastCellMeters ||
      originX !== this.lastOriginX ||
      originZ !== this.lastOriginZ ||
      gridHashLo !== this.lastHashLo ||
      gridHashHi !== this.lastHashHi ||
      this.currentLayer !== this.lastUploadedLayer
    ) {
      return true;
    }
    if (this.currentLayer === NavDebugLayer.Cost) {
      return false;
    }
    return (
      slotsLive !== this.lastSlotsLive ||
      flags !== this.lastFlags ||
      this.currentSlot !== this.lastUploadedSlot
    );
  }

  private uploadCells(
    width: number,
    height: number,
    cellMeters: number,
    originX: number,
    originZ: number,
    slotsLive: number,
    gridHashLo: number,
    gridHashHi: number,
    flags: number,
    cells: Uint8Array,
  ): void {
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    const tex = this.ensureTexture(w, h);
    const needed = w * h;
    if (this.backing && cells.length >= needed) {
      this.backing.set(cells.subarray(0, needed));
      tex.needsUpdate = true;
      this.uploadTotal++;
    }

    const transformChanged =
      w !== this.lastW ||
      h !== this.lastH ||
      cellMeters !== this.lastCellMeters ||
      originX !== this.lastOriginX ||
      originZ !== this.lastOriginZ ||
      !this.hasData;

    if (transformChanged) {
      this.applyMeshTransform(w, h, cellMeters, originX, originZ);
    }

    this.hasData = width > 0 && height > 0;
    this.lastW = width;
    this.lastH = height;
    this.lastCellMeters = cellMeters;
    this.lastOriginX = originX;
    this.lastOriginZ = originZ;
    this.lastSlotsLive = slotsLive;
    this.lastFlags = flags;
    this.lastHashLo = gridHashLo;
    this.lastHashHi = gridHashHi;
    this.lastUploadedSlot = this.currentSlot;
    this.lastUploadedLayer = this.currentLayer;

    this.mesh.visible = this.visible && this.hasData && w >= 1 && h >= 1;
  }

  /**
   * Uploads grid dimensions + `Uint8Array` R8 cell bytes into the single-quad overlay texture.
   */
  public updateFromBytes(
    info: NavInfoSnapshot,
    cells: Uint8Array,
    options?: { readonly force?: boolean },
  ): boolean {
    const hashLo = info.gridHashLo ?? 0;
    const hashHi = info.gridHashHi ?? 0;
    const dirty = this.isSnapshotDirty(
      info.width,
      info.height,
      info.cellMeters,
      info.originX,
      info.originZ,
      info.slotsLive,
      hashLo,
      hashHi,
      info.flags,
      options?.force === true,
    );
    if (!dirty) {
      this.mesh.visible = this.visible && this.hasData && this.texW >= 1 && this.texH >= 1;
      return false;
    }
    this.uploadCells(
      info.width,
      info.height,
      info.cellMeters,
      info.originX,
      info.originZ,
      info.slotsLive,
      hashLo,
      hashHi,
      info.flags,
      cells,
    );
    return true;
  }

  public dispose(): void {
    this.mesh.removeFromParent();
    this.geometry.dispose();
    this.material.dispose();
    this.tex?.dispose();
    this.tex = null;
    this.backing = null;
    this.cachedBuffer = null;
    this.cachedDv = null;
    this.cachedU8 = null;
  }
}
