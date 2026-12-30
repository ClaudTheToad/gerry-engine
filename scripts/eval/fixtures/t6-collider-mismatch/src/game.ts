import { defineGame, shapes } from '@gerry-engine/gameplay';

export default defineGame(
  {
    shapes: {
      crate: shapes.box(0.5, 0.5, 0.5),
    },
    world: {
      dim: 3,
      builtinPlayer: false,
      gravity: [0, -9.81, 0],
      hierarchy: true,
      nav: true,
      ai: true,
    },
  },
  (g) => {
    g.behavior('init', {
      start() {
        g.world.spawnBody({
          shape: g.shapes.crate,
          x: -2,
          y: 1.25,
          z: -3,
          scale: 2.5,
        });
      },
    });
  },
);
