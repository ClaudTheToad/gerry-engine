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
});
