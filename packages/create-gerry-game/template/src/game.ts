// src/game.ts: runs on the sim thread (Worker in Mode A). No DOM access here.
// Mode: {{MODE}}
// Optional cooked scenes (.gscene.json or binary .gscnb): await g.scene.load('/scenes/level.gscnb');
import { defineGame, shapes } from '@gerry-engine/gameplay';

export default defineGame(
  {
    actions: { toss: { keys: ['KeyG'] } },
    shapes: {
      crate: shapes.box(0.5, 0.5, 0.5, {
        material: { materialPreset: 'painted-steel', antiTiling: 'hex', specularAa: true },
      }),
      plinth: shapes.box(1.5, 0.4, 1.5, {
        kinematic: true,
        material: { materialPreset: 'concrete', antiTiling: 'hex', specularAa: true },
      }),
      orb: shapes.sphere(0.45, {
        material: { materialPreset: 'brushed-metal', specularAa: true },
      }),
    },
    world: { dim: 3, seed: 1 },
  },
  (g) => {
    g.world.addStaticBox({ x: 0, y: -0.5, z: 0, hx: 20, hy: 0.5, hz: 20 });
    g.world.addStaticBox({ x: 8, y: 2, z: -6, hx: 0.5, hy: 2, hz: 6 });

    g.behavior('init', {
      start() {
        g.scene.applyLookPreset('golden-hour');
        g.camera.set(0, 2.4, 6, 0, 0, 0, 1);
        g.camera.useBuiltinFps(true);
        g.world.spawnBody({ shape: g.shapes.plinth, x: 0, y: 0.4, z: -4 });
        g.world.spawnBody({ shape: g.shapes.orb, x: 0, y: 1.255, z: -4 });
        g.world.spawnBody({ shape: g.shapes.crate, x: -2.5, y: 0.505, z: -4 });
      },
    });

    g.behavior('toss', {
      update() {
        if (!g.input.pressed(g.actions.toss)) return;
        const { x, y, z, fx, fy, fz } = g.camera.pose;
        const crate = g.world.spawnBody({
          shape: g.shapes.crate,
          x: x + fx * 2,
          y: y + fy * 2,
          z: z + fz * 2,
          vx: fx * 18,
          vy: fy * 18 + 4,
          vz: fz * 18,
        });
        g.audio.play3d(g.audio.builtin.explosion, x, y, z, { attach: crate });
      },
    });
  },
);
