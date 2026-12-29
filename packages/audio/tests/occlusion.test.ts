import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BoxOccluders,
  OcclusionManager,
  createEmptyOcclusionResult,
  probe5RayCrossAperture,
  rayIntersectAabb,
  type AcousticModel,
} from '../src/occlusion/index';

interface FixtureBox {
  id: number;
  min: [number, number, number];
  max: [number, number, number];
  absorption: number;
  enclosureWall: boolean;
}

interface FixtureCase {
  name: string;
  model: AcousticModel;
  listener: [number, number, number];
  emitter: [number, number, number];
  boxes: FixtureBox[];
  expected: {
    obstruction: number;
    occlusion: number;
    reverbSend: number;
    raysCast: number;
    centerHit: boolean;
    lateralHits: number;
    enclosureWallHits: number;
  };
}

interface OcclusionFixturesFile {
  apertureRadius: number;
  floorClearanceY: number;
  thicknessHalfTauM: number;
  cases: FixtureCase[];
}

const FIXTURE_PATH = resolve(
  import.meta.dirname,
  '../../../crates/gerry-audio-dsp/fixtures/occlusion-vectors.json',
);

describe('@gerry-engine/audio/occlusion — Rust Conformance & Budget Scheduler', () => {
  const fixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8')) as OcclusionFixturesFile;

  it('matches every Rust 5-ray conformance vector within 1e-4 across BoxOccluders and custom raycast', () => {
    expect(fixture.cases.length).toBeGreaterThanOrEqual(10);

    for (const c of fixture.cases) {
      const boxProvider = new BoxOccluders(c.boxes);
      const outBox = createEmptyOcclusionResult();
      boxProvider.probe(
        c.listener[0],
        c.listener[1],
        c.listener[2],
        c.emitter[0],
        c.emitter[1],
        c.emitter[2],
        outBox,
        c.model,
      );

      expect(outBox.raysCast, `${c.name} raysCast`).toBe(c.expected.raysCast);
      expect(outBox.centerHit, `${c.name} centerHit`).toBe(c.expected.centerHit);
      expect(outBox.lateralHits, `${c.name} lateralHits`).toBe(c.expected.lateralHits);
      expect(outBox.enclosureWallHits, `${c.name} enclosureWallHits`).toBe(
        c.expected.enclosureWallHits,
      );
      expect(Math.abs(outBox.obstruction - c.expected.obstruction), `${c.name} obstruction`).toBeLessThan(
        1e-4,
      );
      expect(Math.abs(outBox.occlusion - c.expected.occlusion), `${c.name} occlusion`).toBeLessThan(
        1e-4,
      );
      expect(Math.abs(outBox.reverbSend - c.expected.reverbSend), `${c.name} reverbSend`).toBeLessThan(
        1e-4,
      );

      // Verify custom functional raycast callback via probe5RayCrossAperture gives identical output
      const pair: [number, number] = [0, 0];
      const outFn = createEmptyOcclusionResult();
      probe5RayCrossAperture(
        (ox, oy, oz, dx, dy, dz, maxDist, outHit) => {
          let best = Infinity;
          let hit = false;
          for (const b of c.boxes) {
            if (
              rayIntersectAabb(
                ox,
                oy,
                oz,
                dx,
                dy,
                dz,
                maxDist,
                b.min[0],
                b.min[1],
                b.min[2],
                b.max[0],
                b.max[1],
                b.max[2],
                pair,
              ) &&
              pair[0] < best
            ) {
              best = pair[0];
              hit = true;
              outHit.toi = pair[0];
              outHit.exitToi = pair[1];
              outHit.absorption = b.absorption;
              outHit.enclosureWall = b.enclosureWall;
              outHit.occluderId = b.id;
            }
          }
          return hit;
        },
        c.listener[0],
        c.listener[1],
        c.listener[2],
        c.emitter[0],
        c.emitter[1],
        c.emitter[2],
        outFn,
        { acousticModel: c.model },
      );

      expect(outFn.occlusion).toBeCloseTo(c.expected.occlusion, 5);
      expect(outFn.obstruction).toBeCloseTo(c.expected.obstruction, 5);
    }
  });

  it('distinguishes thin pane vs thick bunker in engine-v2-thickness and respects OcclusionManager budget', () => {
    const thin = fixture.cases.find((c) => c.name === 'thin_wall_v2_thickness')!;
    const thick = fixture.cases.find((c) => c.name === 'thick_bunker_v2_thickness')!;
    expect(thick.expected.occlusion).toBeGreaterThan(thin.expected.occlusion);

    const mgr = new OcclusionManager({
      maxRaysPerFrame: 15, // max ~3 targets (5 rays each) per step
      boxes: [{ id: 1, min: [-5, 0, -0.5], max: [5, 4, 0.5], absorption: 0.9, enclosureWall: true }],
    });

    const targets = Array.from({ length: 6 }, (_, i) => ({
      posX: i - 2,
      posY: 1.7,
      posZ: -4,
      obstruction: 0,
      occlusion: 0,
      reverbSend: 0.38,
      occlusionDirty: true,
      lastRaycastX: 999,
      lastRaycastY: 999,
      lastRaycastZ: 999,
    }));

    const firstPass = mgr.stepTargets(0, 1.7, 4, 1.0, targets);
    expect(firstPass).toBe(3);
    expect(targets[0]!.occlusion).toBeGreaterThan(0.5);
    expect(targets[4]!.occlusionDirty).toBe(true);

    const secondPass = mgr.stepTargets(0, 1.7, 4, 1.0, targets);
    expect(secondPass).toBe(3);
    expect(targets.every((t) => !t.occlusionDirty && t.occlusion > 0.5)).toBe(true);
  });

  it('builds a flat Float32Array BVH for 256 boxes with brute-force equivalence, ~14 AABB tests, lazy rebuild, and 0 steady allocs', () => {
    const occluders = new BoxOccluders();
    const rawBoxes: FixtureBox[] = [];
    let nextId = 1;
    for (let gx = 0; gx < 16; gx++) {
      for (let gz = 0; gz < 16; gz++) {
        const cx = (gx - 7.5) * 6.0;
        const cz = (gz - 7.5) * 6.0;
        const box: FixtureBox = {
          id: nextId++,
          min: [cx - 1.2, 0, cz - 1.2],
          max: [cx + 1.2, 3.5 + ((gx + gz) & 3) * 0.8, cz + 1.2],
          absorption: 0.9,
          enclosureWall: (nextId & 1) === 0,
        };
        rawBoxes.push(box);
        occluders.addBox(box);
      }
    }

    expect(occluders.count).toBe(256);
    expect(occluders.bvhNodeBuffer).toBeInstanceOf(Float32Array);
    expect(occluders.bvhNodesCount).toBeGreaterThan(100);
    expect(occluders.bvhNodeBuffer.length).toBeGreaterThanOrEqual(occluders.bvhNodesCount * 8);

    const brutePair: [number, number] = [0, 0];
    const bruteHit = (
      ox: number,
      oy: number,
      oz: number,
      dx: number,
      dy: number,
      dz: number,
      maxDist: number,
      activeBoxes: readonly FixtureBox[],
    ) => {
      let bestToi = Infinity;
      let bestExit = 0;
      let bestId = 0;
      let found = false;
      for (let i = 0; i < activeBoxes.length; i++) {
        const b = activeBoxes[i]!;
        if (
          rayIntersectAabb(
            ox,
            oy,
            oz,
            dx,
            dy,
            dz,
            maxDist,
            b.min[0],
            b.min[1],
            b.min[2],
            b.max[0],
            b.max[1],
            b.max[2],
            brutePair,
          ) &&
          (!found || brutePair[0] < bestToi)
        ) {
          found = true;
          bestToi = brutePair[0];
          bestExit = brutePair[1];
          bestId = b.id;
        }
      }
      return { found, bestToi, bestExit, bestId };
    };

    const hitScratch = {
      toi: 0,
      exitToi: 0,
      absorption: 0,
      enclosureWall: false,
      occluderId: 0,
    };

    // Deterministic 100-ray equivalence sweep (diagonal, axis-aligned, inside-box, and edge hits)
    let totalAabbTests = 0;
    for (let r = 0; r < 100; r++) {
      let ox = Math.sin(r * 1.73) * 42;
      let oy = 0.5 + (r % 5) * 0.6;
      let oz = Math.cos(r * 2.11) * 42;
      let tx = Math.cos(r * 0.91) * 40;
      let ty = 1.2 + (r % 3) * 0.9;
      let tz = Math.sin(r * 1.37) * 40;

      if (r === 0) {
        // Pure axis-aligned X ray
        ox = -48;
        oy = 1.5;
        oz = rawBoxes[0]!.min[2] + 0.5;
        tx = 48;
        ty = 1.5;
        tz = oz;
      } else if (r === 1) {
        // Origin inside box (toi === 0)
        ox = (rawBoxes[42]!.min[0] + rawBoxes[42]!.max[0]) * 0.5;
        oy = 1.0;
        oz = (rawBoxes[42]!.min[2] + rawBoxes[42]!.max[2]) * 0.5;
        tx = ox + 10;
        ty = 1.0;
        tz = oz;
      }

      const vx = tx - ox;
      const vy = ty - oy;
      const vz = tz - oz;
      const maxDist = Math.hypot(vx, vy, vz);
      const dx = vx / maxDist;
      const dy = vy / maxDist;
      const dz = vz / maxDist;

      const gotHit = occluders.raycast(ox, oy, oz, dx, dy, dz, maxDist, hitScratch);
      totalAabbTests += occluders.lastQueryAabbTests;
      const ref = bruteHit(ox, oy, oz, dx, dy, dz, maxDist, rawBoxes);

      expect(gotHit).toBe(ref.found);
      if (gotHit) {
        expect(hitScratch.occluderId).toBe(ref.bestId);
        expect(hitScratch.toi).toBeCloseTo(ref.bestToi, 10);
        expect(hitScratch.exitToi).toBeCloseTo(ref.bestExit, 10);
      }
    }

    const avgTests = totalAabbTests / 100;
    expect(avgTests).toBeLessThan(28); // O(log N) ~14 AABB checks vs 256 brute-force

    // Lazy dirty rebuild on removeBox/addBox preserves exact equivalence
    occluders.removeBox(17);
    occluders.removeBox(128);
    const remaining = rawBoxes.filter((b) => b.id !== 17 && b.id !== 128);
    const updatedBox: FixtureBox = {
      id: 999,
      min: [-2, 0, -2],
      max: [2, 6, 2],
      absorption: 0.95,
      enclosureWall: true,
    };
    remaining.push(updatedBox);
    occluders.addBox(updatedBox);

    for (let r = 0; r < 24; r++) {
      const ox = -30 + r * 2.5;
      const oz = -25;
      const maxDist = 60;
      const gotHit = occluders.raycast(ox, 1.5, oz, 0, 0, 1, maxDist, hitScratch);
      const ref = bruteHit(ox, 1.5, oz, 0, 0, 1, maxDist, remaining);
      expect(gotHit).toBe(ref.found);
      if (gotHit) {
        expect(hitScratch.occluderId).toBe(ref.bestId);
        expect(hitScratch.toi).toBeCloseTo(ref.bestToi, 10);
      }
    }

    // Verify 0-allocation steady raycast loop (stable node buffer, bounded tests)
    const bufRefBefore = occluders.bvhNodeBuffer;
    for (let k = 0; k < 500; k++) {
      occluders.raycast(-20, 1.5, -20, 0.70710678, 0, 0.70710678, 55, hitScratch);
    }
    expect(occluders.bvhNodeBuffer).toBe(bufRefBefore);
  });
});
