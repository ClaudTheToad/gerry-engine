import * as THREE from 'three';
import {
  GLSLNodeBuilder,
  LightsNode,
  WGSLNodeBuilder,
  WebGPURenderer,
} from 'three/webgpu';
import { pass } from 'three/tsl';
import { describe, expect, it, vi } from 'vitest';
import {
  VFX_ATLAS_FRAME_COUNT,
  VFX_ATLAS_GRID_COLS,
  VFX_ATLAS_GRID_ROWS,
  VFX_ATLAS_SIZE,
  VFX_ATLAS_TILE_SIZE,
  VFX_PRESET_NAMES,
  VfxParticlesCpu,
  VfxParticlesGpu,
  VfxRibbons,
  VfxSystem,
  computeFlipbookAtlasUv,
  computeRibbonSideVector,
  createBillboardCutoutGeometry,
  createDummyDepthTexture,
  createVfxFlipbookAtlasTexture,
  packVfxRgba8,
  resolveVfxBurstDefaults,
  stepParticleCpuMath,
  unpackVfxRgba8,
} from '../src/index.js';

function createHeadlessCanvas(width = 1280, height = 720): HTMLCanvasElement {
  return {
    width,
    height,
    clientWidth: width,
    clientHeight: height,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    getContext: vi.fn(() => null),
  } as unknown as HTMLCanvasElement;
}

function makeMockNodeBuilderRenderer(isWebGPU: boolean, reversedDepthBuffer = true) {
  const r = new WebGPURenderer({
    canvas: createHeadlessCanvas(),
    forceWebGL: !isWebGPU,
    reversedDepthBuffer,
    outputBufferType: THREE.HalfFloatType,
  });
  const realBackend = (r as unknown as { backend: Record<string, unknown> }).backend;
  (r as unknown as { _initialized: boolean; hasFeature: () => boolean; _bindings: unknown })._initialized =
    true;
  (r as unknown as { hasFeature: () => boolean }).hasFeature = () => true;
  (r as unknown as { _bindings: unknown })._bindings = {
    getSharedBindGroup: (bg: unknown) => bg,
  };
  realBackend.hasFeature = () => true;
  if (!realBackend.utils) {
    realBackend.utils = {
      getTextureSampleData: () => ({ filterable: true, sampleType: 'float', primarySamples: 1 }),
    };
  }
  if (!realBackend.get) {
    realBackend.get = () => ({});
  }
  return r;
}

function buildRenderShader(
  BuilderCls: typeof WGSLNodeBuilder | typeof GLSLNodeBuilder,
  isWebGPU: boolean,
  reversedDepthBuffer: boolean,
  scene: THREE.Scene,
  mat: THREE.Material,
  mesh: THREE.Object3D,
  camera?: THREE.Camera,
): { vertexShader: string; fragmentShader: string } {
  const cam = camera ?? new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 1000);
  const mockR = makeMockNodeBuilderRenderer(isWebGPU, reversedDepthBuffer);
  const builder = new BuilderCls(mesh, mockR as never) as unknown as {
    scene: THREE.Scene;
    material: THREE.Material;
    camera: THREE.Camera;
    lightsNode: LightsNode;
    fogNode: unknown;
    context: Record<string, unknown>;
    build: () => void;
    fragmentShader: string;
    vertexShader: string;
  };
  builder.scene = scene;
  builder.material = mat;
  builder.camera = cam;
  builder.lightsNode = new LightsNode();
  builder.fogNode = null;
  builder.context.material = mat;
  builder.build();
  return {
    vertexShader: builder.vertexShader,
    fragmentShader: builder.fragmentShader,
  };
}

function buildComputeWgsl(computeNode: unknown, reversedDepthBuffer = true): string {
  const mockR = makeMockNodeBuilderRenderer(true, reversedDepthBuffer);
  const builder = new WGSLNodeBuilder(null as never, mockR as never) as unknown as {
    compute: unknown;
    build: () => void;
    computeShader: string;
  };
  builder.compute = computeNode;
  builder.build();
  return builder.computeShader;
}

function countWgslStorageBindings(wgsl: string): number {
  const matches = wgsl.match(/var<\s*storage\b/g);
  return matches ? matches.length : 0;
}

function sampleAtlasPixelAlpha(
  rgba: Uint8Array,
  frame: number,
  u: number,
  v: number,
): { r: number; g: number; b: number; a: number; texX: number; texY: number } {
  const [au, av] = computeFlipbookAtlasUv(
    VFX_ATLAS_GRID_COLS,
    VFX_ATLAS_GRID_ROWS,
    frame,
    u,
    v,
    VFX_ATLAS_TILE_SIZE,
  );
  const texX = Math.max(0, Math.min(VFX_ATLAS_SIZE - 1, Math.floor(au * VFX_ATLAS_SIZE)));
  const texY = Math.max(0, Math.min(VFX_ATLAS_SIZE - 1, Math.floor(av * VFX_ATLAS_SIZE)));
  const idx = (texY * VFX_ATLAS_SIZE + texX) * 4;
  return {
    r: rgba[idx]!,
    g: rgba[idx + 1]!,
    b: rgba[idx + 2]!,
    a: rgba[idx + 3]!,
    texX,
    texY,
  };
}

describe('Gerry Engine v0.6.1 Sprint 2 VFX Core (Feat E1–E4)', () => {
  describe('1. vfx-types: RGBA8 packing, preset defaults & pure Euler/drag math', () => {
    it('packs and unpacks number, #RGB, #RGBA, #RRGGBB, #RRGGBBAA with clamping & NaN guards', () => {
      const nPack = packVfxRgba8(0xff8040, 0.5);
      const [r0, g0, b0, a0] = unpackVfxRgba8(nPack);
      expect(Math.round(r0 * 255)).toBe(0xff);
      expect(Math.round(g0 * 255)).toBe(0x80);
      expect(Math.round(b0 * 255)).toBe(0x40);
      expect(Math.round(a0 * 255)).toBe(128);

      expect(packVfxRgba8('#ff8040', 0.5)).toBe(nPack);
      expect(packVfxRgba8('#FF804080')).toBe(packVfxRgba8(0xff8040, 128 / 255));
      expect(packVfxRgba8('#f84', 1.0)).toBe(packVfxRgba8(0xff8844, 1.0));
      expect(packVfxRgba8('#f848')).toBe(packVfxRgba8(0xff8844, 0x88 / 255));

      // Clamping
      const clampedLow = unpackVfxRgba8(packVfxRgba8(0x112233, -4.0));
      expect(clampedLow[3]).toBe(0);
      const clampedHigh = unpackVfxRgba8(packVfxRgba8(0x112233, 9.0));
      expect(clampedHigh[3]).toBe(1);

      // NaN / Infinity safety
      const nanColor = packVfxRgba8(Number.NaN, Number.NaN);
      expect(Number.isInteger(nanColor)).toBe(true);
      expect(nanColor >>> 0).toBe(0x00ffffff);

      const infAlpha = unpackVfxRgba8(packVfxRgba8('#not-hex', Number.POSITIVE_INFINITY));
      expect(infAlpha[0]).toBe(1);
      expect(infAlpha[3]).toBe(0);
    });

    it('resolves all 6 presets cleanly and preserves deterministic seeded params', () => {
      expect(VFX_PRESET_NAMES).toHaveLength(6);
      for (const preset of VFX_PRESET_NAMES) {
        const a = resolveVfxBurstDefaults({ preset, seed: 4242, position: [1, 2, 3] });
        const b = resolveVfxBurstDefaults({ preset, seed: 4242, position: [1, 2, 3] });
        expect(a).toEqual(b);
        expect(a.preset).toBe(preset);
        expect(a.count).toBeGreaterThan(0);
        expect(a.lifeMax).toBeGreaterThanOrEqual(a.lifeMin);
        expect(a.speedMax).toBeGreaterThanOrEqual(a.speedMin);
        expect(a.frameStart).toBeGreaterThanOrEqual(0);
        expect(a.frameStart + a.frameCount).toBeLessThanOrEqual(VFX_ATLAS_FRAME_COUNT);
      }

      // Smoke & debris default alpha; spark/flame/shockwave/muzzle default additive
      expect(resolveVfxBurstDefaults({ preset: 'smoke' }).blend).toBe('alpha');
      expect(resolveVfxBurstDefaults({ preset: 'debris' }).blend).toBe('alpha');
      expect(resolveVfxBurstDefaults({ preset: 'spark' }).blend).toBe('additive');
      expect(resolveVfxBurstDefaults({ preset: 'flame' }).blend).toBe('additive');
      expect(resolveVfxBurstDefaults({ preset: 'shockwave' }).blend).toBe('additive');
      expect(resolveVfxBurstDefaults({ preset: 'muzzle' }).blend).toBe('additive');
    });

    it('integrates exponential drag + gravity accurately and respects dt <= 0 and dt > 0.1 clamp', () => {
      const s = { px: 0, py: 1, pz: 0, vx: 10, vy: 0, vz: 0, age: 0 };
      stepParticleCpuMath(s, -9.8, 2.0, 0);
      expect(s).toEqual({ px: 0, py: 1, pz: 0, vx: 10, vy: 0, vz: 0, age: 0 });

      stepParticleCpuMath(s, -9.8, 2.0, 0.05);
      const damp = Math.exp(-2.0 * 0.05);
      expect(s.vx).toBeCloseTo(10 * damp, 6);
      expect(s.vy).toBeCloseTo(-9.8 * 0.05, 6);
      expect(s.px).toBeCloseTo(10 * damp * 0.05, 6);
      expect(s.age).toBeCloseTo(0.05, 6);

      // Large dt clamps to 0.1s
      const sClamped = { px: 0, py: 0, pz: 0, vx: 0, vy: 0, vz: 0, age: 0 };
      stepParticleCpuMath(sClamped, -10, 0, 5.0);
      expect(sClamped.age).toBeCloseTo(0.1, 6);
      expect(sClamped.vy).toBeCloseTo(-1.0, 6);
    });
  });

  describe('2. vfx-atlas: Persson octagon cutout, 4x4 procedural flipbook & row-0 invariant', () => {
    it('builds the 8-vertex 6-triangle Persson octagon circumscribed in [-0.5..0.5]', () => {
      const geom = createBillboardCutoutGeometry();
      const pos = geom.getAttribute('position') as THREE.BufferAttribute;
      const uvAttr = geom.getAttribute('uv') as THREE.BufferAttribute;
      const idx = geom.getIndex()!;

      expect(pos.count).toBe(8);
      expect(uvAttr.count).toBe(8);
      expect(idx.count).toBe(18);

      let minX = Infinity;
      let maxX = -Infinity;
      let minY = Infinity;
      let maxY = -Infinity;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i);
        const y = pos.getY(i);
        const z = pos.getZ(i);
        expect(z).toBe(0);
        minX = Math.min(minX, x);
        maxX = Math.max(maxX, x);
        minY = Math.min(minY, y);
        maxY = Math.max(maxY, y);

        expect(uvAttr.getX(i)).toBeCloseTo(x + 0.5, 6);
        expect(uvAttr.getY(i)).toBeCloseTo(y + 0.5, 6);
      }
      expect(minX).toBeCloseTo(-0.5, 6);
      expect(maxX).toBeCloseTo(0.5, 6);
      expect(minY).toBeCloseTo(-0.5, 6);
      expect(maxY).toBeCloseTo(0.5, 6);

      // Verify ~17.16% corner area savings vs full 1.0 quad
      let area = 0;
      for (let t = 0; t < idx.count; t += 3) {
        const i0 = idx.getX(t);
        const i1 = idx.getX(t + 1);
        const i2 = idx.getX(t + 2);
        const ax = pos.getX(i1) - pos.getX(i0);
        const ay = pos.getY(i1) - pos.getY(i0);
        const bx = pos.getX(i2) - pos.getX(i0);
        const by = pos.getY(i2) - pos.getY(i0);
        area += 0.5 * Math.abs(ax * by - ay * bx);
      }
      expect(area).toBeCloseTo(1 - 2 * Math.pow((2 - Math.SQRT2) / 2, 2), 5);
      expect(area).toBeLessThan(0.84);
      geom.dispose();
    });

    it('generates 512x512 RGBA8 atlas with flipY=false and matches Frame 0, 5, 9, 13 pixel bands', () => {
      const atlas = createVfxFlipbookAtlasTexture();
      expect(atlas.flipY).toBe(false);
      expect(atlas.generateMipmaps).toBe(false);
      expect(atlas.colorSpace).toBe(THREE.NoColorSpace);
      expect(atlas.image.width).toBe(512);
      expect(atlas.image.height).toBe(512);

      const rgba = atlas.image.data as Uint8Array;
      expect(rgba.byteLength).toBe(512 * 512 * 4);

      // Frame 0 (smoke puff): Row 0 Col 0 -> texX in [0..128), texY in [0..128)
      const f0Center = sampleAtlasPixelAlpha(rgba, 0, 0.5, 0.5);
      const f0Corner = sampleAtlasPixelAlpha(rgba, 0, 0.01, 0.01);
      expect(f0Center.texX).toBe(64);
      expect(f0Center.texY).toBe(64);
      expect(f0Center.a).toBeGreaterThan(150);
      expect(f0Corner.a).toBe(0);

      // Frame 5 (spark streak): Row 1 Col 1 -> texX in [128..256), texY in [128..256)
      const f5Center = sampleAtlasPixelAlpha(rgba, 5, 0.5, 0.5);
      const f5Corner = sampleAtlasPixelAlpha(rgba, 5, 0.01, 0.01);
      expect(f5Center.texX).toBe(192);
      expect(f5Center.texY).toBe(192);
      expect(f5Center.a).toBeGreaterThan(200);
      expect(f5Corner.a).toBe(0);

      // Frame 9 (flame tongue): Row 2 Col 1 -> texX in [128..256), texY in [256..384)
      const f9Center = sampleAtlasPixelAlpha(rgba, 9, 0.5, 0.5);
      const f9Corner = sampleAtlasPixelAlpha(rgba, 9, 0.01, 0.01);
      expect(f9Center.texX).toBe(192);
      expect(f9Center.texY).toBe(320);
      expect(f9Center.a).toBeGreaterThan(130);
      expect(f9Corner.a).toBe(0);

      // Frame 13 (shockwave ring): Row 3 Col 1 -> texX in [128..256), texY in [384..512)
      const f13Center = sampleAtlasPixelAlpha(rgba, 13, 0.5, 0.5);
      const f13Ring = sampleAtlasPixelAlpha(rgba, 13, 0.87, 0.5);
      const f13Corner = sampleAtlasPixelAlpha(rgba, 13, 0.01, 0.01);
      expect(f13Center.texX).toBe(192);
      expect(f13Center.texY).toBe(448);
      expect(f13Center.a).toBeLessThan(20);
      expect(f13Ring.a).toBeGreaterThan(180);
      expect(f13Corner.a).toBe(0);

      // Frame 15 (debris splat): opaque center
      const f15Center = sampleAtlasPixelAlpha(rgba, 15, 0.5, 0.5);
      expect(f15Center.texX).toBe(448);
      expect(f15Center.texY).toBe(448);
      expect(f15Center.a).toBeGreaterThan(180);

      atlas.dispose();

      const dummyDepth = createDummyDepthTexture();
      expect(dummyDepth.image.width).toBe(1);
      expect(dummyDepth.image.height).toBe(1);
      expect(dummyDepth.format).toBe(THREE.RedFormat);
      expect(dummyDepth.type).toBe(THREE.FloatType);
      expect((dummyDepth.image.data as Float32Array)[0]).toBe(1.0);
      dummyDepth.dispose();
    });
  });

  describe('3. vfx-particles-gpu: lazy init, vec4 StorageBuffers <= 8, indirect draw, pause & idle skip', () => {
    it('defers allocations until first burst, enforces itemSize=4, update ranges, idle skip & pause freeze', () => {
      const gpu = new VfxParticlesGpu({ maxParticles: 512, maxSpawnsPerFrame: 256 });
      expect(gpu.initialized).toBe(false);
      expect(gpu.getVramBytes()).toBe(0);
      expect(gpu.alphaMesh).toBeNull();
      expect(gpu.additiveMesh).toBeNull();

      // Queue first burst -> lazy init occurs
      const spawned = gpu.queueBurst({
        preset: 'spark',
        count: 16,
        lifeMin: 0.2,
        lifeMax: 0.2,
      });
      expect(spawned).toBe(16);
      expect(gpu.initialized).toBe(true);
      expect(gpu.getVramBytes()).toBeGreaterThan(0);

      const bufs = gpu.getDebugBuffers();
      expect(bufs.bufA!.itemSize).toBe(4);
      expect(bufs.bufB!.itemSize).toBe(4);
      expect(bufs.bufC!.itemSize).toBe(4);
      expect(bufs.bufD!.itemSize).toBe(4);
      expect(bufs.bufD!.array).toBeInstanceOf(Uint32Array);
      expect(bufs.spawnF32!.itemSize).toBe(4);
      expect(bufs.spawnU32!.itemSize).toBe(4);
      expect(bufs.spawnU32!.array).toBeInstanceOf(Uint32Array);
      expect(bufs.indirectAttr!.array).toHaveLength(10);

      const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 500);
      const computeCalls: unknown[] = [];
      const mockComputeRenderer = {
        compute: vi.fn((node: unknown, workgroups: number[]) => {
          computeCalls.push({ node, workgroups });
        }),
      } as unknown as WebGPURenderer;

      // Frame 1: reset + emit + sim = 3 dispatches, instanceCount > 0 (r188 getDrawParameters gate for drawIndexedIndirect)
      const d1 = gpu.update(0.05, camera, mockComputeRenderer);
      expect(d1).toBe(3);
      expect(gpu.computeDispatches).toBe(3);
      expect(bufs.spawnF32!.updateRanges).toEqual([{ start: 0, count: 16 * 12 }]);
      expect(bufs.spawnU32!.updateRanges).toEqual([{ start: 0, count: 16 * 4 }]);
      expect(gpu.additiveMesh!.visible).toBe(true);
      expect((gpu.additiveMesh!.geometry as THREE.InstancedBufferGeometry).instanceCount).toBe(16);
      expect(gpu.alphaMesh!.visible).toBe(false);
      expect((gpu.alphaMesh!.geometry as THREE.InstancedBufferGeometry).instanceCount).toBe(0);

      // Pause freeze (dt === 0): 0 compute dispatches, active mesh stays visible with instanceCount preserved
      const dPause = gpu.update(0, camera, mockComputeRenderer);
      expect(dPause).toBe(0);
      expect(gpu.computeDispatches).toBe(3);
      expect(gpu.additiveMesh!.visible).toBe(true);
      expect((gpu.additiveMesh!.geometry as THREE.InstancedBufferGeometry).instanceCount).toBe(16);

      // Advance past lifetime (remaining 0.15s) -> sim still runs while activeTimeLeft > 0
      const d2 = gpu.update(0.1, camera, mockComputeRenderer);
      expect(d2).toBe(2); // no new spawns: reset + sim
      expect(gpu.computeDispatches).toBe(5);

      const dExpire = gpu.update(0.06, camera, mockComputeRenderer);
      expect(dExpire).toBe(2);
      expect(gpu.computeDispatches).toBe(7);
      expect(gpu.activeTimeLeft).toBe(0);
      expect(gpu.additiveMesh!.visible).toBe(false);
      expect((gpu.additiveMesh!.geometry as THREE.InstancedBufferGeometry).instanceCount).toBe(0);

      // Idle compute skip: 0 dispatches after activeTimeLeft expires
      const dIdle1 = gpu.update(0.05, camera, mockComputeRenderer);
      const dIdle2 = gpu.update(0.05, camera, mockComputeRenderer);
      expect(dIdle1).toBe(0);
      expect(dIdle2).toBe(0);
      expect(gpu.computeDispatches).toBe(7);

      // Compile all 3 compute shaders + both SpriteNodeMaterials (without & with soft depth) in WGSL
      const kernels = gpu.getDebugComputeNodes();
      const resetWgsl = buildComputeWgsl(kernels.reset);
      const emitWgsl = buildComputeWgsl(kernels.emit);
      const simWgsl = buildComputeWgsl(kernels.sim);

      expect(countWgslStorageBindings(resetWgsl)).toBe(1);
      expect(countWgslStorageBindings(emitWgsl)).toBe(6);
      expect(countWgslStorageBindings(simWgsl)).toBe(7);
      expect(simWgsl).toContain('atomicAdd');
      expect(emitWgsl).toContain('@workgroup_size( 64, 1, 1 )');

      const scene = new THREE.Scene();
      const alphaMat = gpu.alphaMesh!.material;
      const addMat = gpu.additiveMesh!.material;

      // Same-reference setSoftDepthNode(null) must NOT increment material.version
      const alphaVer0 = alphaMat.version;
      const addVer0 = addMat.version;
      gpu.setSoftDepthNode(null);
      expect(alphaMat.version).toBe(alphaVer0);
      expect(addMat.version).toBe(addVer0);

      const alphaWgslNoSoft = buildRenderShader(
        WGSLNodeBuilder,
        true,
        true,
        scene,
        alphaMat,
        gpu.alphaMesh!,
        camera,
      );
      expect(countWgslStorageBindings(alphaWgslNoSoft.vertexShader)).toBeLessThanOrEqual(8);
      expect(alphaWgslNoSoft.vertexShader).toContain('vVfxGpuColor');
      expect(alphaWgslNoSoft.vertexShader).toContain('unpack4x8unorm');
      expect(alphaWgslNoSoft.fragmentShader.length).toBeGreaterThan(100);
      expect(alphaWgslNoSoft.fragmentShader).not.toContain('viewportDepthTexture');

      // Bind injected opaquePrePassNode depth texture node -> version increments once
      const depthPass = pass(scene, camera);
      const injectedDepth = depthPass.getTextureNode('depth');
      gpu.setSoftDepthNode(injectedDepth);
      expect(alphaMat.version).toBe(alphaVer0 + 1);
      expect(addMat.version).toBe(addVer0 + 1);

      gpu.setSoftDepthNode(injectedDepth);
      expect(alphaMat.version).toBe(alphaVer0 + 1);
      expect(addMat.version).toBe(addVer0 + 1);

      const addWgslSoft = buildRenderShader(
        WGSLNodeBuilder,
        true,
        true,
        scene,
        addMat,
        gpu.additiveMesh!,
        camera,
      );
      expect(countWgslStorageBindings(addWgslSoft.vertexShader)).toBeLessThanOrEqual(8);
      expect(addWgslSoft.fragmentShader.length).toBeGreaterThan(100);
      expect(addWgslSoft.fragmentShader).not.toContain('viewportDepthTexture');

      gpu.dispose();
      expect(gpu.initialized).toBe(false);
      expect(gpu.getVramBytes()).toBe(0);
    });
  });

  describe('4. vfx-particles-cpu: zero-alloc SoA fallback, bucket split & pause freeze', () => {
    it('steps gravity/drag, splits alpha vs additive buckets, freezes on dt=0, compiles WGSL & GLSL', () => {
      const cpu = new VfxParticlesCpu({ maxParticles: 128 });
      expect(cpu.initialized).toBe(false);
      expect(cpu.getVramBytes()).toBe(0);

      cpu.queueBurst({
        preset: 'smoke',
        count: 5,
        position: [0, 2, 0],
        velocity: [1, 0, 0],
        speedMin: 0,
        speedMax: 0,
        spawnRadius: 0,
        gravity: 0,
        drag: 1.0,
        lifeMin: 1.0,
        lifeMax: 1.0,
        softness: 0.7,
      });
      cpu.queueBurst({
        preset: 'spark',
        count: 3,
        position: [2, 1, 0],
        velocity: [0, 5, 0],
        speedMin: 0,
        speedMax: 0,
        spawnRadius: 0,
        gravity: -10,
        drag: 0,
        lifeMin: 0.5,
        lifeMax: 0.5,
      });

      expect(cpu.initialized).toBe(true);
      expect(cpu.activeEstimate).toBe(8);
      expect(cpu.wantsSoftDepth).toBe(true);

      const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 500);
      cpu.update(0.05, camera);

      const debugGeoms = cpu.getDebugGeometries();
      expect(debugGeoms.alphaCount).toBe(5);
      expect(debugGeoms.additiveCount).toBe(3);
      expect(debugGeoms.alphaGeometry!.instanceCount).toBe(5);
      expect(debugGeoms.additiveGeometry!.instanceCount).toBe(3);

      const alphaPosAttr = debugGeoms.alphaGeometry!.getAttribute(
        'aPosSize',
      ) as THREE.InstancedBufferAttribute;
      expect(alphaPosAttr.itemSize).toBe(4);
      expect(alphaPosAttr.updateRanges).toEqual([{ start: 0, count: 5 * 4 }]);

      const snap0BeforePause = cpu.getParticleSnapshot(0)!;
      cpu.update(0, camera);
      const snap0AfterPause = cpu.getParticleSnapshot(0)!;
      expect(snap0AfterPause).toEqual(snap0BeforePause);

      // Verify exact Euler + drag step on smoke particle 0
      const expectedVx = 1.0 * Math.exp(-1.0 * 0.05);
      expect(snap0BeforePause.vx).toBeCloseTo(expectedVx, 5);
      expect(snap0BeforePause.px).toBeCloseTo(expectedVx * 0.05, 5);

      // Compile CPU SpriteNodeMaterial in both GLSL (WebGL2) and WGSL
      const scene = new THREE.Scene();
      const glsl = buildRenderShader(
        GLSLNodeBuilder,
        false,
        true,
        scene,
        cpu.alphaMesh!.material,
        cpu.alphaMesh!,
        camera,
      );
      const wgsl = buildRenderShader(
        WGSLNodeBuilder,
        true,
        true,
        scene,
        cpu.additiveMesh!.material,
        cpu.additiveMesh!,
        camera,
      );
      expect(glsl.fragmentShader.length).toBeGreaterThan(100);
      expect(wgsl.fragmentShader.length).toBeGreaterThan(100);

      // Expire sparks (0.5s) while smoke (1.0s) remains
      for (let i = 0; i < 5; i++) cpu.update(0.1, camera);
      expect(cpu.getDebugGeometries().additiveCount).toBe(0);
      expect(cpu.additiveMesh!.visible).toBe(false);
      expect(cpu.getDebugGeometries().alphaCount).toBe(5);
      expect(cpu.alphaMesh!.visible).toBe(true);

      // Expire remaining smoke -> wantsSoftDepth returns false
      for (let i = 0; i < 6; i++) cpu.update(0.1, camera);
      expect(cpu.activeEstimate).toBe(0);
      expect(cpu.wantsSoftDepth).toBe(false);

      cpu.dispose();
      expect(cpu.initialized).toBe(false);
      expect(cpu.getVramBytes()).toBe(0);
    });
  });

  describe('5. vfx-ribbons: side extrusion, minVertexDistance, width taper, expiration & maxTrails cap', () => {
    it('computes orthonormal camera-facing side vectors with parallel fallback', () => {
      const s = computeRibbonSideVector(1, 0, 0, 0, 0, 1);
      expect(Math.hypot(s[0], s[1], s[2])).toBeCloseTo(1, 6);
      expect(s[0]).toBeCloseTo(0, 6);
      expect(Math.abs(s[1])).toBeCloseTo(1, 6);

      // Degenerate parallel tangent vs view direction must stay unit length and finite
      const sParallel = computeRibbonSideVector(0, 0, 1, 0, 0, 1);
      expect(Math.hypot(sParallel[0], sParallel[1], sParallel[2])).toBeCloseTo(1, 6);
      expect(sParallel[2]).toBeCloseTo(0, 6);
    });

    it('enforces minVertexDistance, tapers [widthStart..widthEnd], expires aged points, and caps maxTrails', () => {
      const ribbons = new VfxRibbons({ maxTrails: 4, maxTrailPoints: 8 });
      expect(ribbons.initialized).toBe(false);
      expect(ribbons.getVramBytes()).toBe(0);

      const id1 = ribbons.spawnTrailWithId(1, {
        blend: 'additive',
        widthStart: 1.0,
        widthEnd: 0.2,
        lifetime: 0.3,
        minVertexDistance: 0.5,
        softness: 0.4,
      });
      expect(id1).toBe(1);
      expect(ribbons.initialized).toBe(true);
      expect(ribbons.wantsSoftDepth).toBe(true);

      expect(ribbons.pushTrailPoint(1, 0, 0, 0)).toBe(true);
      expect(ribbons.pushTrailPoint(1, 0.1, 0, 0)).toBe(false); // < 0.5 minVertexDistance
      expect(ribbons.pushTrailPoint(1, 1.0, 0, 0)).toBe(true);
      expect(ribbons.pushTrailPoint(1, 2.0, 0, 0)).toBe(true);
      expect(ribbons.getTrailInfo(1)!.pointCount).toBe(3);

      const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 500);
      camera.position.set(1, 0, 10);
      camera.lookAt(1, 0, 0);
      camera.updateMatrixWorld();

      ribbons.update(0.01, camera);
      const addMesh = ribbons.additiveMesh!;
      expect(addMesh.visible).toBe(true);
      const posAttr = addMesh.geometry.getAttribute('position') as THREE.BufferAttribute;

      // Tail vertex pair (i=0 -> widthEnd = 0.2), mid (0.6), head (i=2 -> widthStart = 1.0)
      const measurePairWidth = (pairIdx: number): number => {
        const v0 = pairIdx * 2;
        const v1 = v0 + 1;
        return Math.hypot(
          posAttr.getX(v1) - posAttr.getX(v0),
          posAttr.getY(v1) - posAttr.getY(v0),
          posAttr.getZ(v1) - posAttr.getZ(v0),
        );
      };
      expect(measurePairWidth(0)).toBeCloseTo(0.2, 4);
      expect(measurePairWidth(1)).toBeCloseTo(0.6, 4);
      expect(measurePairWidth(2)).toBeCloseTo(1.0, 4);

      // Shader compilation for both GLSL & WGSL
      const scene = new THREE.Scene();
      const glsl = buildRenderShader(
        GLSLNodeBuilder,
        false,
        true,
        scene,
        addMesh.material,
        addMesh,
        camera,
      );
      const wgsl = buildRenderShader(
        WGSLNodeBuilder,
        true,
        true,
        scene,
        addMesh.material,
        addMesh,
        camera,
      );
      expect(glsl.fragmentShader.length).toBeGreaterThan(80);
      expect(wgsl.fragmentShader.length).toBeGreaterThan(80);

      // maxTrails pool safety
      expect(ribbons.spawnTrailWithId(2)).toBe(2);
      expect(ribbons.spawnTrailWithId(3)).toBe(3);
      expect(ribbons.spawnTrailWithId(4)).toBe(4);
      expect(ribbons.spawnTrailWithId(5)).toBe(-1); // saturated at maxTrails=4
      expect(ribbons.activeTrails).toBe(4);

      // Detach trail 1 and expire its points -> slot freed
      expect(ribbons.detachTrail(1)).toBe(true);
      for (let i = 0; i < 4; i++) ribbons.update(0.1, camera);
      expect(ribbons.getTrailInfo(1)).toBeNull();
      expect(ribbons.activeTrails).toBe(3);
      expect(ribbons.wantsSoftDepth).toBe(false);

      ribbons.dispose();
      expect(ribbons.initialized).toBe(false);
      expect(ribbons.getVramBytes()).toBe(0);
    });
  });

  describe('6. vfx-system: facade lazy init, emitter handles, wantsSoftDepth & backend auto-selection', () => {
    it('delays all allocations through attach(scene) until first burst and handles emitters + soft-depth lifecycle', () => {
      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 500);

      const vfx = new VfxSystem({ isWebGPU: true, maxParticles: 512 });
      vfx.attach(scene);

      // Zero allocations before first burst/emitter/trail
      expect(vfx.isInitialized).toBe(false);
      expect(vfx.getVramBytes()).toBe(0);
      expect(vfx.wantsSoftDepth).toBe(false);
      expect(scene.children).not.toContain(vfx.group);

      const idleStats = vfx.update(0.016, camera, null);
      expect(idleStats.initialized).toBe(false);
      expect(idleStats.vramBytes).toBe(0);

      // Burst triggers lazy init + soft depth
      vfx.burst({
        preset: 'smoke',
        count: 8,
        softness: 0.9,
        lifeMin: 0.35,
        lifeMax: 0.35,
      });
      expect(vfx.isInitialized).toBe(true);
      expect(vfx.getVramBytes()).toBeGreaterThan(0);
      expect(vfx.wantsSoftDepth).toBe(true);
      expect(scene.children).toContain(vfx.group);

      const mockGpuRenderer = {
        backend: { isWebGPUBackend: true },
        compute: vi.fn(),
      } as unknown as WebGPURenderer;

      const s1 = vfx.update(0.05, camera, mockGpuRenderer);
      expect(s1.backend).toBe('webgpu-compute');
      expect(s1.wantsSoftDepth).toBe(true);
      expect(s1.activeEstimate).toBe(8);

      // Step past 0.35s -> wantsSoftDepth flips back to false
      for (let i = 0; i < 4; i++) vfx.update(0.1, camera, mockGpuRenderer);
      expect(vfx.wantsSoftDepth).toBe(false);
      expect(vfx.getStats().activeEstimate).toBe(0);

      // Monotonic emitter handles & deterministic stopEmitter
      const e1 = vfx.spawnEmitter({ preset: 'flame', rate: 60, softness: 0.5, lifeMin: 0.2, lifeMax: 0.2 });
      const e2 = vfx.spawnEmitter({ preset: 'spark', rate: 30 });
      expect(e2).toBeGreaterThan(e1);
      expect(vfx.getStats().activeEmitters).toBe(2);
      expect(vfx.wantsSoftDepth).toBe(true);

      vfx.update(0.05, camera, mockGpuRenderer);
      expect(vfx.stopEmitter(e1)).toBe(true);
      expect(vfx.stopEmitter(e2)).toBe(true);
      expect(vfx.getStats().activeEmitters).toBe(0);

      for (let i = 0; i < 6; i++) vfx.update(0.1, camera, mockGpuRenderer);
      expect(vfx.wantsSoftDepth).toBe(false);

      vfx.dispose();
      expect(vfx.isInitialized).toBe(false);
      expect(vfx.getVramBytes()).toBe(0);
      expect(scene.children).not.toContain(vfx.group);
    });

    it('auto-selects webgpu-compute vs cpu-soa from renderer backend on first update', () => {
      const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.1, 500);

      // WebGL2 auto-select
      const vfxGl = new VfxSystem({ maxCpuParticles: 256 });
      vfxGl.burst({ preset: 'spark', count: 4 });
      expect(vfxGl.isInitialized).toBe(false);
      const webglRenderer = {
        backend: { isWebGPUBackend: false, isWebGLBackend: true },
      } as unknown as WebGPURenderer;
      const glStats = vfxGl.update(0.016, camera, webglRenderer);
      expect(glStats.initialized).toBe(true);
      expect(glStats.backend).toBe('cpu-soa');
      expect(glStats.activeEstimate).toBe(4);
      vfxGl.dispose();

      // WebGPU auto-select
      const vfxGpu = new VfxSystem({ maxParticles: 256 });
      vfxGpu.burst({ preset: 'spark', count: 6 });
      const webgpuRenderer = {
        backend: { isWebGPUBackend: true, isWebGLBackend: false },
        compute: vi.fn(),
      } as unknown as WebGPURenderer;
      const gpuStats = vfxGpu.update(0.016, camera, webgpuRenderer);
      expect(gpuStats.initialized).toBe(true);
      expect(gpuStats.backend).toBe('webgpu-compute');
      expect(gpuStats.activeEstimate).toBe(6);
      expect(gpuStats.computeDispatches).toBe(3);
      vfxGpu.dispose();
    });
  });
});
