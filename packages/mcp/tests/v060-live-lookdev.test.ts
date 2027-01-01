import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryTransport, type JSONRPCMessage } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GerryMcpContext } from '../src/context.js';
import { LiveSessionHandle } from '../src/core/live-session.js';
import { createMcpServerForContext } from '../src/server.js';
import { handleLiveControl, handleLiveInspect } from '../src/tools/handlers-live.js';
import { LOOK_PRESET_NAMES, LiveControlInputSchema } from '../src/tools/schemas.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

interface MockInspectorBridge {
  snapshot(): Record<string, unknown>;
  requestMetrics(): Record<string, unknown>;
  audioTelemetry(): null;
  inspect(query: Record<string, unknown>): Record<string, unknown>;
  setLook?: (patch: Record<string, unknown>) => unknown;
  applyLookPreset?: (preset: string) => unknown;
  getLook?: () => unknown;
}

function createEvaluateSession(
  ws: string,
  inspectorProvider: () => MockInspectorBridge | undefined,
): LiveSessionHandle {
  const fakePage = {
    async goto() {
      return null;
    },
    async evaluate<TArg, TRes>(fn: (arg: TArg) => TRes | Promise<TRes>, arg?: TArg): Promise<TRes> {
      const g = globalThis as unknown as { window?: { __GERRY_INSPECTOR__?: MockInspectorBridge } };
      const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
      const prevWindow = g.window;
      g.window = { __GERRY_INSPECTOR__: inspectorProvider() };
      try {
        return await fn(arg as TArg);
      } finally {
        if (hadWindow) {
          g.window = prevWindow;
        } else {
          delete g.window;
        }
      }
    },
    async addInitScript() {},
    async waitForFunction() {
      return true;
    },
    async screenshot() {
      return Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    },
    async setViewportSize() {},
    viewportSize() {
      return { width: 1280, height: 720 };
    },
    on() {},
    async close() {},
    isClosed() {
      return false;
    },
  };

  return new LiveSessionHandle({
    sessionId: 'look-test',
    mode: 'url',
    gpu: 'hardware',
    workspaceDir: ws,
    url: 'http://127.0.0.1:4173/',
    dim: 3,
    launchOpts: { workspaceDir: ws, mode: 'url', url: 'http://127.0.0.1:4173/' },
    browser: {
      async newContext() {
        return { async newPage() { return fakePage; }, async close() {} };
      },
      async close() {},
      process() {
        return null;
      },
    },
    context: {
      async newPage() {
        return fakePage;
      },
      async close() {},
    },
    page: fakePage,
    viteProc: null,
    slotHandle: { touch() {}, release() {} } as unknown as ConstructorParameters<
      typeof LiveSessionHandle
    >[0]['slotHandle'],
    reaper: { touchSession() {} } as unknown as ConstructorParameters<
      typeof LiveSessionHandle
    >[0]['reaper'],
    coopCoepHeaders: { coop: 'same-origin', coep: 'require-corp' },
  });
}

describe('v0.6.0 MCP Look-Dev Live Control & Inspect', () => {
  it('validates canonical LOOK_PRESET_NAMES and set_look / apply_preset inputs in LiveControlInputSchema', () => {
    expect(LOOK_PRESET_NAMES).toEqual([
      'foundry-breach',
      'golden-hour',
      'alpine-daylight',
      'overcast-noir',
      'neon-cyber',
      'studio-clean',
    ]);

    for (const preset of LOOK_PRESET_NAMES) {
      expect(
        LiveControlInputSchema.safeParse({ op: 'apply_preset', preset }).success,
      ).toBe(true);
    }

    expect(
      LiveControlInputSchema.safeParse({
        op: 'apply_preset',
        preset: 'default-studio',
      }).success,
    ).toBe(false);

    expect(
      LiveControlInputSchema.safeParse({
        op: 'set_look',
        look: { fog: { density: 0.015 }, post: { exposure: 1.15 } },
      }).success,
    ).toBe(true);
  });

  it('dispatches apply_preset & set_look to window.__GERRY_INSPECTOR__ and surfaces look in live_inspect', async () => {
    const ws = makeTempDir('gerry-mcp-look-ws-');
    const dataDir = makeTempDir('gerry-mcp-look-data-');
    const ctx = new GerryMcpContext({ workspaces: [ws], cwd: ws, dataDir });

    let currentLook: Record<string, unknown> = {
      preset: 'foundry-breach',
      post: { toneMapping: 'agx', exposure: 1.0 },
      fog: { mode: 'height', density: 0.012 },
    };

    const setLookSpy = vi.fn((patch: Record<string, unknown>) => {
      currentLook = { ...currentLook, ...patch, preset: undefined };
    });
    const applyLookPresetSpy = vi.fn((preset: string) => {
      currentLook = { ...currentLook, preset };
    });

    const inspector: MockInspectorBridge = {
      snapshot: () => ({ hostMode: 'worker-sab', backend: 'webgpu', tick: 12 }),
      requestMetrics: () => ({ drawCalls: 24, frameTimeMs: 4.1 }),
      audioTelemetry: () => null,
      inspect: (q) => ({ type: q.type }),
      setLook: setLookSpy,
      applyLookPreset: applyLookPresetSpy,
      getLook: () => currentLook,
    };

    const session = createEvaluateSession(ws, () => inspector);
    const fakeCtx = Object.create(ctx) as GerryMcpContext;
    Object.defineProperty(fakeCtx, 'liveManager', {
      value: {
        list: () => ['look-test'],
        get: (id: string) => (id === 'look-test' ? session : undefined),
      },
    });

    try {
      const presetRes = await handleLiveControl(fakeCtx, {
        op: 'apply_preset',
        sessionId: 'look-test',
        preset: 'neon-cyber',
      });
      expect(presetRes.isError).toBeUndefined();
      expect(applyLookPresetSpy).toHaveBeenCalledWith('neon-cyber');
      expect(
        (presetRes.structuredContent as { summary: { preset: string; look: { preset: string } } })
          .summary.look.preset,
      ).toBe('neon-cyber');

      const patch = { fog: { mode: 'exp2', density: 0.025 }, post: { exposure: 1.25 } };
      const lookRes = await handleLiveControl(fakeCtx, {
        op: 'set_look',
        sessionId: 'look-test',
        look: patch,
      });
      expect(lookRes.isError).toBeUndefined();
      expect(setLookSpy).toHaveBeenCalledWith(patch);
      expect(
        (lookRes.structuredContent as { summary: { look: { fog: { density: number } } } }).summary
          .look.fog.density,
      ).toBe(0.025);

      const inspectRes = await handleLiveInspect(fakeCtx, { sessionId: 'look-test' });
      expect(inspectRes.isError).toBeUndefined();
      const inspectSummary = (
        inspectRes.structuredContent as { summary: { look?: Record<string, unknown> } }
      ).summary;
      expect(inspectSummary.look).toEqual(currentLook);
    } finally {
      await ctx.dispose();
    }
  });

  it('rejects invalid look payloads and reports actionable errors when Look-Dev inspector methods are missing', async () => {
    const ws = makeTempDir('gerry-mcp-look-err-ws-');
    const dataDir = makeTempDir('gerry-mcp-look-err-data-');
    const ctx = new GerryMcpContext({ workspaces: [ws], cwd: ws, dataDir });

    let bridge: MockInspectorBridge | undefined = {
      snapshot: () => ({ hostMode: 'worker-sab', backend: 'webgpu', tick: 1 }),
      requestMetrics: () => ({}),
      audioTelemetry: () => null,
      inspect: () => ({}),
      // Intentionally omit setLook, applyLookPreset, and getLook
    };

    const session = createEvaluateSession(ws, () => bridge);
    const fakeCtx = Object.create(ctx) as GerryMcpContext;
    Object.defineProperty(fakeCtx, 'liveManager', {
      value: {
        list: () => ['look-test'],
        get: (id: string) => (id === 'look-test' ? session : undefined),
      },
    });

    try {
      const badLookArray = await handleLiveControl(fakeCtx, {
        op: 'set_look',
        sessionId: 'look-test',
        look: ['bad'] as unknown as Record<string, unknown>,
      });
      expect(badLookArray.isError).toBe(true);

      const badProto = await handleLiveControl(fakeCtx, {
        op: 'set_look',
        sessionId: 'look-test',
        look: JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>,
      });
      expect(badProto.isError).toBe(true);

      const missingPreset = await handleLiveControl(fakeCtx, {
        op: 'apply_preset',
        sessionId: 'look-test',
      });
      expect(missingPreset.isError).toBe(true);

      const missingSetLook = await handleLiveControl(fakeCtx, {
        op: 'set_look',
        sessionId: 'look-test',
        look: { post: { exposure: 1.1 } },
      });
      expect(missingSetLook.isError).toBe(true);
      expect(JSON.stringify(missingSetLook.content)).toContain('__GERRY_INSPECTOR__.setLook');

      const missingApplyPreset = await handleLiveControl(fakeCtx, {
        op: 'apply_preset',
        sessionId: 'look-test',
        preset: 'studio-clean',
      });
      expect(missingApplyPreset.isError).toBe(true);
      expect(JSON.stringify(missingApplyPreset.content)).toContain(
        '__GERRY_INSPECTOR__.applyLookPreset',
      );

      // live_inspect gracefully omits look when runtime lacks getLook()
      const inspectWithoutLook = await handleLiveInspect(fakeCtx, { sessionId: 'look-test' });
      expect(inspectWithoutLook.isError).toBeUndefined();
      expect(
        (inspectWithoutLook.structuredContent as { summary: Record<string, unknown> }).summary.look,
      ).toBeUndefined();

      // Missing window.__GERRY_INSPECTOR__ entirely also gives actionable error
      bridge = undefined;
      const missingBridge = await handleLiveControl(fakeCtx, {
        op: 'apply_preset',
        sessionId: 'look-test',
        preset: 'golden-hour',
      });
      expect(missingBridge.isError).toBe(true);
      expect(JSON.stringify(missingBridge.content)).toContain('window.__GERRY_INSPECTOR__');
    } finally {
      await ctx.dispose();
    }
  });

  it('executes gerry_live_control apply_preset/set_look and gerry_live_inspect look over MCP InMemoryTransport', async () => {
    const ws = makeTempDir('gerry-mcp-look-rpc-ws-');
    const dataDir = makeTempDir('gerry-mcp-look-rpc-data-');
    const ctx = new GerryMcpContext({ workspaces: [ws], cwd: ws, dataDir });

    let lookState: Record<string, unknown> = {
      preset: 'studio-clean',
      post: { toneMapping: 'agx', exposure: 1.0 },
      fog: { mode: 'none', density: 0 },
    };

    const bridge: MockInspectorBridge = {
      snapshot: () => ({ hostMode: 'worker-sab', backend: 'webgpu', tick: 5 }),
      requestMetrics: () => ({ drawCalls: 8, frameTimeMs: 3.2 }),
      audioTelemetry: () => null,
      inspect: (q) => ({ type: q.type }),
      applyLookPreset: (preset) => {
        lookState = { ...lookState, preset };
      },
      setLook: (patch) => {
        lookState = { ...lookState, ...patch, preset: undefined };
      },
      getLook: () => lookState,
    };

    const session = createEvaluateSession(ws, () => bridge);
    const fakeCtx = Object.create(ctx) as GerryMcpContext;
    Object.defineProperty(fakeCtx, 'liveManager', {
      value: {
        list: () => ['look-test'],
        get: (id: string) => (id === 'look-test' ? session : undefined),
      },
    });

    const server = createMcpServerForContext(fakeCtx);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const pending = new Map<number, (msg: Record<string, unknown>) => void>();
    clientTransport.onmessage = (msg: JSONRPCMessage) => {
      const m = msg as unknown as Record<string, unknown>;
      if (typeof m.id === 'number') {
        pending.get(m.id)?.(m);
        pending.delete(m.id);
      }
    };
    const rpc = (id: number, method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve) => {
        pending.set(id, resolve);
        void clientTransport.send({
          jsonrpc: '2.0',
          id,
          method,
          params,
        } as unknown as JSONRPCMessage);
      });

    await server.connect(serverTransport);
    await clientTransport.start();

    try {
      await rpc(1, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'look-rpc-test', version: '1.0.0' },
      });
      await clientTransport.send({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      } as unknown as JSONRPCMessage);

      const applyRes = await rpc(2, 'tools/call', {
        name: 'gerry_live_control',
        arguments: { op: 'apply_preset', sessionId: 'look-test', preset: 'foundry-breach' },
      });
      const applyResult = applyRes.result as {
        isError?: boolean;
        structuredContent: { ok: boolean; summary: { preset: string; look: { preset: string } } };
      };
      expect(applyResult.isError).toBeUndefined();
      expect(applyResult.structuredContent.ok).toBe(true);
      expect(applyResult.structuredContent.summary.look.preset).toBe('foundry-breach');

      const setLookRes = await rpc(3, 'tools/call', {
        name: 'gerry_live_control',
        arguments: {
          op: 'set_look',
          sessionId: 'look-test',
          look: { fog: { mode: 'height', density: 0.018 } },
        },
      });
      const setLookResult = setLookRes.result as {
        isError?: boolean;
        structuredContent: { ok: boolean; summary: { look: { fog: { density: number } } } };
      };
      expect(setLookResult.isError).toBeUndefined();
      expect(setLookResult.structuredContent.summary.look.fog.density).toBe(0.018);

      const inspectRes = await rpc(4, 'tools/call', {
        name: 'gerry_live_inspect',
        arguments: { sessionId: 'look-test' },
      });
      const inspectResult = inspectRes.result as {
        isError?: boolean;
        structuredContent: { summary: { look?: { fog?: { mode?: string } } } };
      };
      expect(inspectResult.isError).toBeUndefined();
      expect(inspectResult.structuredContent.summary.look?.fog?.mode).toBe('height');

      const invalidPresetRes = await rpc(5, 'tools/call', {
        name: 'gerry_live_control',
        arguments: { op: 'apply_preset', sessionId: 'look-test', preset: 'default-studio' },
      });
      expect(
        (invalidPresetRes as { error?: unknown; result?: { isError?: boolean } }).error ||
          (invalidPresetRes as { result?: { isError?: boolean } }).result?.isError,
      ).toBeTruthy();
    } finally {
      await server.close();
      await ctx.dispose();
    }
  });
});
