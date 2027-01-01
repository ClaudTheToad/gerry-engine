import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { GERRY_ABI_VERSION } from '@gerry-engine/abi';
import { GerrySdkError, createHeadlessGame, normalizeReplayTrace } from '@gerry-engine/gameplay/headless';
import { defineGame, shapes } from '@gerry-engine/gameplay';

const HERE = dirname(fileURLToPath(import.meta.url));
const WASM_DIR = resolve(HERE, '../../abi/wasm');
const HAS_LIVE_WASM = existsSync(resolve(WASM_DIR, 'gerry_sim_simd128.wasm'));

describe('@gerry-engine/gameplay v0.6.6 ABI v4 headless + replay enforcement', () => {
  it('rejects stale trace ABI major versions in normalizeReplayTrace with GE_ABI_MISMATCH', () => {
    expect(() =>
      normalizeReplayTrace({
        schema: 'gerry.trace/1',
        abiVersion: 'v3.0',
        dim: 3,
        seed: 1,
        sceneHash: null,
        deterministicWasm: true,
        ticks: [],
        checkpoints: [],
      }),
    ).toThrow(GerrySdkError);

    try {
      normalizeReplayTrace({
        schema: 'gerry.trace/1',
        abiVersion: 0x0003_0000,
        dim: 3,
        seed: 1,
        sceneHash: null,
        deterministicWasm: true,
        ticks: [],
        checkpoints: [],
      });
    } catch (err) {
      expect(err).toBeInstanceOf(GerrySdkError);
      const sdkErr = err as GerrySdkError;
      expect(sdkErr.code).toBe('GE_ABI_MISMATCH');
      expect(sdkErr.message).toContain('expected v4.x vs actual v3.x');
    }

    const valid = normalizeReplayTrace({
      schema: 'gerry.trace/1',
      abiVersion: GERRY_ABI_VERSION,
      dim: 3,
      seed: 1,
      sceneHash: null,
      deterministicWasm: true,
      ticks: [],
      checkpoints: [],
    });
    expect(valid.abiVersion).toBe(GERRY_ABI_VERSION);
  });

  it('throws GerrySdkError GE_ABI_MISMATCH when headless Wasm module lacks ABI v4 or returns wrong version', async () => {
    // Minimal valid WebAssembly module exporting memory & sim_abi_version() -> 0x00030000
    // (module (memory (export "memory") 1) (func (export "sim_abi_version") (result i32) i32.const 0x30000))
    const staleWasmBytes = new Uint8Array([
      0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
      0x01, 0x05, 0x01, 0x60, 0x00, 0x01, 0x7f,
      0x03, 0x02, 0x01, 0x00,
      0x05, 0x03, 0x01, 0x00, 0x01,
      0x07, 0x1c, 0x02,
      0x06, 0x6d, 0x65, 0x6d, 0x6f, 0x72, 0x79, 0x02, 0x00,
      0x0f, 0x73, 0x69, 0x6d, 0x5f, 0x61, 0x62, 0x69, 0x5f, 0x76, 0x65, 0x72, 0x73, 0x69, 0x6f, 0x6e, 0x00, 0x00,
      0x0a, 0x08, 0x01, 0x06, 0x00, 0x41, 0x80, 0x80, 0x0c, 0x0b,
    ]);

    const dummyGame = defineGame(
      { shapes: { box: shapes.box(0.5, 0.5, 0.5) }, world: { dim: 3, builtinPlayer: false } },
      () => {},
    );

    await expect(
      createHeadlessGame({ game: dummyGame, wasmBytes: staleWasmBytes }),
    ).rejects.toMatchObject({
      name: 'GerrySdkError',
      code: 'GE_ABI_MISMATCH',
    });
  });

  it.skipIf(!HAS_LIVE_WASM)(
    'supports asymmetric boxCast (hx != hz) OBB PhysicsQueryRequest v4 and Q2.14 / Q4.12 headless audio decoding',
    async () => {
      const game = defineGame(
        {
          shapes: { crate: shapes.box(0.5, 0.5, 0.5) },
          world: { dim: 3, builtinPlayer: false, gravity: [0, 0, 0] },
        },
        (g) => {
          // Wall positioned so sweeping along +X with box hx=0.1, hy=0.2, hz=2.0 hits offset obstacle cleanly
          g.world.addStaticBox({ x: 3.0, y: 1.0, z: 1.5, hx: 0.25, hy: 1.0, hz: 0.25 });
          g.behavior('audioProbe', {
            start() {
              g.audio.play3d(g.audio.builtin.ping, 1, 2, 3, { gain: 0.5, pitch: 1.5 });
              g.audio.setBusGain('combat', 0.25);
            },
          });
        },
      );

      const session = await createHeadlessGame({
        game,
        wasmDir: WASM_DIR,
        seed: 42,
      });
      try {
        session.step(1);
        const hit = { entity: 0 as never, toi: 0, nx: 0, ny: 0, nz: 0 };
        const matched = session.game.world.shapecast(
          { kind: 'box', halfX: 0.1, halfY: 0.5, halfZ: 2.0 },
          0,
          1.0,
          0,
          1,
          0,
          0,
          10,
          hit,
        );
        expect(matched).toBe(true);
        expect(hit.toi).toBeGreaterThan(2.4);
        expect(hit.toi).toBeLessThan(2.8);

        const playEvt = session.audioEvents.find((e) => e.kind === 'play3d');
        expect(playEvt).toBeDefined();
        if (playEvt && playEvt.kind === 'play3d') {
          expect(playEvt.gain).toBeCloseTo(0.5, 3);
          expect(playEvt.pitch).toBeCloseTo(1.5, 3);
        }
        const busEvt = session.audioEvents.find((e) => e.kind === 'busGain');
        expect(busEvt).toBeDefined();
        if (busEvt && busEvt.kind === 'busGain') {
          expect(busEvt.gain).toBeCloseTo(0.25, 3);
        }
      } finally {
        await session.dispose();
      }
    },
  );
});
