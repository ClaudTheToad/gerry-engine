// src/game.ts: runs on the sim thread (Worker in Mode A). No DOM access here.
// Mode: {{MODE}}
// Optional cooked scenes (.gscene.json or binary .gscnb): await g.scene.load('/scenes/level.gscnb');
import { defineGame, shapes } from '@gerry-engine/gameplay';

export default defineGame(
  {
    actions: { toss: { keys: ['KeyG'] } },
    shapes: { crate: shapes.box(0.5, 0.5, 0.5) },
  },
  (g) => {
    g.world.addStaticBox({ x: 8, y: 2, z: -6, hx: 0.5, hy: 2, hz: 6 });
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
