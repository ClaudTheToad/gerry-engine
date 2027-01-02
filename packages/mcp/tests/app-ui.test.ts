import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { InMemoryTransport, type JSONRPCMessage } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { MAX_APP_TOOL_RESULT_BYTES } from '../src/security/sandbox.js';
import { createGerryMcpServer } from '../src/server.js';
import { APP_ONLY_TOOL_NAMES } from '../src/tools/register.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const DIST_APP_HTML = resolve(REPO_ROOT, 'packages/mcp/dist/app/inspector.html');
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    let lastErr: unknown;
    for (let attempt = 0; attempt < 15; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        lastErr = undefined;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        lastErr = err;
        if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'ENOTEMPTY') {
          throw err;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    if (lastErr) {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }
});

describe('MCP App Single-File UI & App-Only Tools', () => {
  it('bundles self-contained inspector.html <= 10 MiB with zero localStorage/IndexedDB or external URLs', () => {
    const stats = statSync(DIST_APP_HTML);
    expect(stats.size).toBeGreaterThan(1000);
    expect(stats.size).toBeLessThanOrEqual(10 * 1024 * 1024);

    const html = readFileSync(DIST_APP_HTML, 'utf8');
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('Gerry Engine Inspector');
    expect(html).toContain('<style>');
    expect(html).toContain('<script>');
    expect(html).not.toMatch(/localStorage|sessionStorage|indexedDB/i);
    expect(html).not.toMatch(/<script[^>]+src=/i);
    expect(html).not.toMatch(/<link[^>]+href=["']https?:/i);
    expect(html).not.toContain('new Function');
    expect(html).not.toContain('Function(');
    expect(html).not.toContain('=Function');
  });

  it('serves ui://gerry-engine/inspector.html with RESOURCE_MIME_TYPE and executes app-only tools', async () => {
    const { server, ctx } = createGerryMcpServer({ workspaces: [REPO_ROOT], cwd: REPO_ROOT });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const pending = new Map<number, (msg: Record<string, unknown>) => void>();

    clientTransport.onmessage = (msg: JSONRPCMessage) => {
      const m = msg as unknown as Record<string, unknown>;
      if (typeof m.id === 'number') {
        pending.get(m.id)?.(m);
        pending.delete(m.id);
      }
    };

    const req = (id: number, method: string, params: Record<string, unknown> = {}) =>
      new Promise<Record<string, unknown>>((res) => {
        pending.set(id, res);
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
      await req(1, 'initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'app-ui-test', version: '1.0.0' },
      });
      await clientTransport.send({
        jsonrpc: '2.0',
        method: 'notifications/initialized',
        params: {},
      } as unknown as JSONRPCMessage);

      const toolsRes = await req(2, 'tools/list', {});
      const tools = (
        toolsRes.result as {
          tools: Array<{
            name: string;
            _meta?: {
              ui?: { visibility?: string[]; resourceUri?: string };
              'com.google.antigravity/ui'?: { entrypoints?: Array<{ type: string; title?: string }> };
            };
          }>;
        }
      ).tools;

      const liveInspect = tools.find((t) => t.name === 'gerry_live_inspect');
      expect(liveInspect?._meta?.ui?.resourceUri).toBe('ui://gerry-engine/inspector.html');
      expect(liveInspect?._meta?.['com.google.antigravity/ui']?.entrypoints).toEqual([
        { type: 'aux_pane', title: 'Gerry Inspector' },
        { type: 'global', title: 'Gerry Inspector' },
      ]);

      for (const appName of APP_ONLY_TOOL_NAMES) {
        const found = tools.find((t) => t.name === appName);
        expect(found).toBeDefined();
        expect(found?._meta?.ui?.visibility).toEqual(['app']);
        expect(found?._meta?.ui?.resourceUri).toBeUndefined();
      }

      const resList = await req(3, 'resources/list', {});
      const uiEntry = (resList.result as { resources: Array<{ uri: string; _meta?: { ui?: { availableDisplayModes?: string[] } } }> }).resources.find(
        (r) => r.uri === 'ui://gerry-engine/inspector.html',
      );
      expect(uiEntry?._meta?.ui?.availableDisplayModes).toEqual(['inline']);

      const uiRead = await req(4, 'resources/read', { uri: 'ui://gerry-engine/inspector.html' });
      const contents = (uiRead.result as { contents: Array<{ mimeType: string; text: string; _meta?: { ui?: { availableDisplayModes?: string[] } } }> }).contents;
      expect(contents[0]?.mimeType).toBe(RESOURCE_MIME_TYPE);
      expect(RESOURCE_MIME_TYPE).toBe('text/html;profile=mcp-app');
      expect(contents[0]?.text.length).toBeGreaterThan(1000);
      expect(contents[0]?._meta?.ui?.availableDisplayModes).toEqual(['inline']);

      const art = ctx.registerArtifact({
        role: 'test-report',
        mimeType: 'application/json',
        text: '{"verdict":"PASS"}',
      });

      const appArtRes = await req(5, 'tools/call', {
        name: 'gerry_app_get_artifact',
        arguments: { artifactId: art.id },
      });
      const artSc = (appArtRes.result as { structuredContent: { ok: boolean; summary: { text: string } } }).structuredContent;
      expect(artSc.ok).toBe(true);
      expect(artSc.summary.text).toBe('{"verdict":"PASS"}');

      // >250 KiB base64 artifact survives intact in structuredContent while text omits base64
      const bigBytes = Buffer.alloc(300 * 1024, 0x42);
      const bigB64 = bigBytes.toString('base64');
      const bigArt = ctx.registerArtifact({
        role: 'large-capture',
        mimeType: 'image/png',
        base64: bigB64,
      });
      const bigArtRes = await req(6, 'tools/call', {
        name: 'gerry_app_get_artifact',
        arguments: { artifactId: bigArt.id },
      });
      const bigResultObj = bigArtRes.result as {
        content: Array<{ type: string; text?: string }>;
        structuredContent: { ok: boolean; summary: { base64: string } };
      };
      expect(bigResultObj.structuredContent.ok).toBe(true);
      expect(bigResultObj.structuredContent.summary.base64).toBe(bigB64);
      expect(bigResultObj.content[0]?.text).toContain('[omitted; see structuredContent]');
      expect(Buffer.byteLength(JSON.stringify(bigResultObj), 'utf8')).toBeLessThanOrEqual(
        MAX_APP_TOOL_RESULT_BYTES,
      );

      // gerry_app_control wraps missing-session errors cleanly as structured isError responses
      const appCtrlErr = await req(7, 'tools/call', {
        name: 'gerry_app_control',
        arguments: { action: 'capture', sessionId: 'missing-session' },
      });
      const appCtrlResult = appCtrlErr.result as { isError?: boolean; structuredContent: { ok: boolean } };
      expect(appCtrlResult.isError).toBe(true);
      expect(appCtrlResult.structuredContent.ok).toBe(false);

      const appPollRes = await req(8, 'tools/call', {
        name: 'gerry_app_poll_telemetry',
        arguments: {},
      });
      const pollSc = (appPollRes.result as { structuredContent: { ok: boolean; summary: { mode: string } } }).structuredContent;
      expect(pollSc.ok).toBe(true);
      expect(pollSc.summary.mode).toBe('aux_pane');
    } finally {
      await server.close();
      await ctx.dispose();
    }
  });

  it('supports --app-html override for standalone plugin/custom bundles', () => {
    const dir = mkdtempSync(join(tmpdir(), 'gerry-mcp-apphtml-'));
    tempDirs.push(dir);
    mkdirSync(join(dir, 'ui'), { recursive: true });
    const customHtml = join(dir, 'ui', 'inspector.html');
    writeFileSync(customHtml, '<!doctype html><html><body>Custom Inspector</body></html>');
    const { ctx } = createGerryMcpServer({
      workspaces: [dir],
      cwd: dir,
      appHtmlPath: customHtml,
    });
    expect(ctx.resolveInspectorHtmlPath()).toBe(customHtml);
    expect(ctx.readInspectorHtml().html).toContain('Custom Inspector');
  });
});
