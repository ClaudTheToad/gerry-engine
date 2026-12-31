import { cmd, defineGame, shapes, type LookDevPatch, type LookPresetName } from '@gerry-engine/gameplay';
const PRESETS: readonly LookPresetName[] = ['foundry-breach', 'golden-hour', 'alpine-daylight', 'overcast-noir', 'neon-cyber', 'studio-clean'];
export default defineGame({
  world: { dim: 3, seed: 1 },
  actions: { nextPreset: { keys: ['KeyP'] }, boostLook: { keys: ['KeyL'] } },
  commands: { preset: cmd<LookPresetName, LookPresetName>(), look: cmd<LookDevPatch, void>() },
  shapes: {
    slab: shapes.box(3, 0.3, 3, { kinematic: true, material: { materialPreset: 'wet-asphalt', antiTiling: 'hex', specularAa: true } }),
    plinth: shapes.box(0.8, 0.5, 0.8, { kinematic: true, material: { materialPreset: 'concrete', antiTiling: 'hex', specularAa: true } }),
    orb: shapes.sphere(0.45, { material: { materialPreset: 'brushed-metal', specularAa: true } }),
    crate: shapes.box(0.45, 0.45, 0.45, { material: { materialPreset: 'painted-steel', specularAa: true } }),
  },
}, (g) => {
  let idx = 1, boosted = false;
  g.world.addStaticBox({ x: 0, y: -0.5, z: 0, hx: 20, hy: 0.5, hz: 20 });
  g.commands.on('preset', (p) => (g.scene.applyLookPreset(p), (idx = Math.max(0, PRESETS.indexOf(p))), p));
  g.commands.on('look', (patch) => g.scene.setLook(patch));
  g.behavior('init', {
    start() {
      g.scene.applyLookPreset(PRESETS[idx]!);
      g.camera.set(0, 2.2, 4.5, 0, 0, 0, 1); g.camera.useBuiltinFps(true);
      for (const [shape, y, x] of [[g.shapes.slab, 0.305, 0], [g.shapes.plinth, 1.11, 0], [g.shapes.orb, 2.065, 0], [g.shapes.crate, 1.06, -1.8]] as const) g.world.spawnBody({ shape, x, y, z: -4 });
    },
    update() {
      if (g.input.pressed(g.actions.nextPreset)) g.scene.applyLookPreset(PRESETS[(idx = (idx + 1) % PRESETS.length)]!);
      if (g.input.pressed(g.actions.boostLook)) g.scene.setLook({ post: { exposure: (boosted = !boosted) ? 1.38 : 1.06 }, fog: { density: boosted ? 0.02 : 0.012 } });
    },
  });
});
