// @vitest-environment jsdom
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { createHeadlessGame } from '@gerry-engine/gameplay/headless';
import type { GameHandle } from '@gerry-engine/gameplay';
import foundryGame from '../src/showcase/foundry.game';
import { FOUNDRY_MANIFEST, FOUNDRY_UI_SLOTS } from '../src/showcase/foundry.manifest';
import sector2dGame from '../src/showcase/sector2d.game';
import { SECTOR2D_MANIFEST, SECTOR2D_UI_SLOTS } from '../src/showcase/sector2d.manifest';
import { attachShowcaseV04Controls, sendAttackTokensRpc, type ShowcaseCommandsManifest } from '../src/showcase/showcase-controls';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');

describe('Sandbox Showcases: Typed setAttackTokens RPC & Zero GE_E* Diagnostics', () => {
  it('boots Foundry 3D with strict: "throw" (0 GE_E009/GE_E* warnings) and handles setAttackTokens RPC with 1..8 clamping', async () => {
    expect('tokenBit0' in FOUNDRY_MANIFEST.actions).toBe(false);
    expect('tokenBit1' in FOUNDRY_MANIFEST.actions).toBe(false);
    expect('tokenBit2' in FOUNDRY_MANIFEST.actions).toBe(false);
    expect('tokenApply' in FOUNDRY_MANIFEST.actions).toBe(false);
    expect('setAttackTokens' in FOUNDRY_MANIFEST.commands).toBe(true);

    const session = await createHeadlessGame({
      game: foundryGame,
      scenePath: 'apps/sandbox/public/assets/foundry-breach.gscnb',
      rootDir: REPO_ROOT,
      dim: 3,
      seed: 1337,
      strict: 'throw',
    });

    try {
      expect(session.diagnostics).toEqual([]);
      expect(await session.call('setAttackTokens', 6)).toBe(6);
      expect(await session.call('setAttackTokens', 99)).toBe(8);
      expect(await session.call('setAttackTokens', -5)).toBe(1);
      expect(session.snapshot().uiState[FOUNDRY_UI_SLOTS.attackTokens]).toBe(1);

      session.send('setAttackTokens', 5);
      session.step(2);
      expect(session.diagnostics).toEqual([]);

      const snap = session.snapshot();
      expect(snap.uiState[FOUNDRY_UI_SLOTS.attackTokens]).toBe(5);
      expect(session.game.ai.budget.readInfo()?.budget.attackTokens).toBe(5);
    } finally {
      await session.dispose();
    }
  }, 60_000);

  it('boots Sector 2D with strict: "throw" (0 GE_E009/GE_E* warnings) and handles setAttackTokens RPC with 1..8 clamping', async () => {
    expect('tokenBit0' in SECTOR2D_MANIFEST.actions).toBe(false);
    expect('tokenBit1' in SECTOR2D_MANIFEST.actions).toBe(false);
    expect('tokenBit2' in SECTOR2D_MANIFEST.actions).toBe(false);
    expect('tokenApply' in SECTOR2D_MANIFEST.actions).toBe(false);
    expect('setAttackTokens' in SECTOR2D_MANIFEST.commands).toBe(true);

    const session = await createHeadlessGame({
      game: sector2dGame,
      scenePath: 'apps/sandbox/public/assets/sector-2d.gscnb',
      rootDir: REPO_ROOT,
      dim: 2,
      seed: 2026,
      strict: 'throw',
    });

    try {
      expect(session.diagnostics).toEqual([]);
      expect(await session.call('setAttackTokens', 7)).toBe(7);
      expect(await session.call('setAttackTokens', 0)).toBe(1);
      expect(await session.call('setAttackTokens', 42)).toBe(8);
      expect(session.snapshot().uiState[SECTOR2D_UI_SLOTS.attackTokens]).toBe(8);

      session.send('setAttackTokens', 4);
      session.step(2);
      expect(session.diagnostics).toEqual([]);

      const snap = session.snapshot();
      expect(snap.uiState[SECTOR2D_UI_SLOTS.attackTokens]).toBe(4);
      expect(session.game.ai.budget.readInfo()?.budget.attackTokens).toBe(4);
    } finally {
      await session.dispose();
    }
  }, 60_000);

  it('dispatches handle.send("setAttackTokens", clamped) from showcase-controls slider without legacy bit-banging', () => {
    document.body.innerHTML = '<div id="panel"><div id="anchor"></div></div>';
    const panel = document.getElementById('panel')!;
    const anchor = document.getElementById('anchor')!;

    const sent: Array<[string, unknown]> = [];
    const mockHandle = {
      backend: 'webgpu' as const,
      hostMode: 'worker-sab' as const,
      inspector: undefined,
      setGtaoEnabled: vi.fn(),
      readWorldStateHash: vi.fn(() => '0x0'),
      send: ((name: string, payload?: unknown) => {
        sent.push([name, payload]);
      }) as GameHandle<ShowcaseCommandsManifest>['send'],
    };

    expect(sendAttackTokensRpc(mockHandle, 6)).toBe(6);
    expect(sendAttackTokensRpc(mockHandle, 12)).toBe(8);
    expect(sendAttackTokensRpc(mockHandle, 0)).toBe(1);
    expect(sent).toEqual([
      ['setAttackTokens', 6],
      ['setAttackTokens', 8],
      ['setAttackTokens', 1],
    ]);
    sent.length = 0;

    const ctrl = attachShowcaseV04Controls({
      doc: document,
      mode: '3d',
      handle: mockHandle,
      bundleMode: true,
      inspectorMode: false,
      panel,
      capAnchorBeforeEl: anchor,
    });

    try {
      const slider = document.getElementById('ge-inspector-tokens-slider') as HTMLInputElement;
      expect(slider).not.toBeNull();
      expect(slider.disabled).toBe(false);

      slider.value = '6';
      slider.dispatchEvent(new Event('input', { bubbles: true }));
      expect(sent).toEqual([['setAttackTokens', 6]]);
      expect(document.getElementById('ge-inspector-tokens-val')?.textContent).toBe('6/8');
    } finally {
      ctrl.dispose();
    }
  });
});
