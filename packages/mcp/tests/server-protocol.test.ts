import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { InMemoryTransport, type JSONRPCMessage } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { createGerryMcpServer, createMcpServerForContext } from '../src/server.js';
import { APP_ONLY_TOOL_NAMES, MODEL_TOOL_NAMES } from '../src/tools/register.js';
import { LOOK_PRESET_NAMES, SimInputSchema } from '../src/tools/schemas.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const DIST_BIN = resolve(REPO_ROOT, 'packages/mcp/dist/bin.js');
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

class InMemoryRpcClient {
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }
  >();
  private readonly requestsFromServer: Array<(msg: Record<string, unknown>) => void> = [];
  public onServerRequest?: (msg: { id: number | string; method: string; params?: unknown }) => unknown;

  public constructor(private readonly transport: InMemoryTransport) {
    this.transport.onmessage = (msg: JSONRPCMessage) => {
      const m = msg as unknown as Record<string, unknown>;
      if ('method' in m && 'id' in m && m.id !== undefined) {
        void Promise.resolve(
          this.onServerRequest?.({
            id: m.id as number | string,
            method: String(m.method),
            params: m.params,
          }),
        ).then((result) => {
          void this.transport.send({
            jsonrpc: '2.0',
            id: m.id as number,
            result: (result ?? {}) as Record<string, unknown>,
          } as unknown as JSONRPCMessage);
        });
        return;
      }
      if ('id' in m && typeof m.id === 'number') {
        const entry = this.pending.get(m.id);
        if (entry) {
          this.pending.delete(m.id);
          if ('error' in m && m.error) {
            const errObj = m.error as { code?: number; message?: string; data?: unknown };
            const rpcErr = new Error(errObj.message ?? 'JSON-RPC error') as Error & {
              code?: number;
              data?: unknown;
            };
            rpcErr.code = errObj.code;
            rpcErr.data = errObj.data;
            entry.reject(rpcErr);
          } else {
            entry.resolve((m.result ?? {}) as Record<string, unknown>);
          }
        }
      }
    };
  }

  public request(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.nextId++;
    return new Promise((resolveReq, rejectReq) => {
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq });
      void this.transport.send({
        jsonrpc: '2.0',
        id,
        method,
        params,
      } as unknown as JSONRPCMessage);
    });
  }

  public notify(method: string, params: Record<string, unknown> = {}): Promise<void> {
    return this.transport.send({
      jsonrpc: '2.0',
      method,
      params,
    } as unknown as JSONRPCMessage);
  }
}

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

describe('MCP Server Protocol, 12+3 Tool Taxonomy, Resources, Prompts & Security', () => {
  it('exposes exactly 12 model tools (<= 16 KiB schema) + 3 app-only tools, resources, and prompts', async () => {
    const { server, ctx } = createGerryMcpServer({ workspaces: [REPO_ROOT], cwd: REPO_ROOT });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new InMemoryRpcClient(clientTransport);

    await server.connect(serverTransport);
    await clientTransport.start();

    try {
      const init = await client.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'vitest-client', version: '1.0.0' },
      });
      expect(init.serverInfo).toEqual({ name: 'gerry-engine', version: '0.6.2' });
      await client.notify('notifications/initialized', {});

      const toolsList = await client.request('tools/list', {});
      const tools = toolsList.tools as Array<{
        name: string;
        _meta?: { ui?: { visibility?: string[]; resourceUri?: string } };
      }>;

      const modelTools = tools.filter(
        (t) => !t._meta?.ui?.visibility?.includes('app'),
      );
      const appOnlyTools = tools.filter((t) =>
        t._meta?.ui?.visibility?.includes('app'),
      );

      expect(modelTools.map((t) => t.name)).toEqual([...MODEL_TOOL_NAMES]);
      expect(modelTools).toHaveLength(12);
      expect(appOnlyTools.map((t) => t.name)).toEqual([...APP_ONLY_TOOL_NAMES]);
      expect(appOnlyTools).toHaveLength(3);

      const schemaBytes = Buffer.byteLength(JSON.stringify(modelTools), 'utf8');
      console.info(`[MCP schema footprint] 12 model tools = ${schemaBytes} bytes (cap 16384 B)`);
      expect(schemaBytes).toBeLessThanOrEqual(16_384);

      const liveInspectTool = modelTools.find((t) => t.name === 'gerry_live_inspect');
      expect(liveInspectTool?._meta?.ui?.resourceUri).toBe('ui://gerry-engine/inspector.html');

      const liveControlTool = modelTools.find((t) => t.name === 'gerry_live_control') as
        | {
            inputSchema?: {
              properties?: {
                op?: { enum?: string[] };
                preset?: { enum?: string[] };
                look?: Record<string, unknown>;
              };
            };
          }
        | undefined;
      expect(liveControlTool?.inputSchema?.properties?.op?.enum).toEqual(
        expect.arrayContaining(['set_look', 'apply_preset']),
      );
      expect(liveControlTool?.inputSchema?.properties?.preset?.enum).toEqual([
        ...LOOK_PRESET_NAMES,
      ]);
      expect(liveControlTool?.inputSchema?.properties?.look).toBeDefined();

      const visualProofTool = modelTools.find((t) => t.name === 'gerry_visual_proof') as
        | { annotations?: { readOnlyHint?: boolean } }
        | undefined;
      expect(visualProofTool?.annotations?.readOnlyHint).toBe(false);
      expect(SimInputSchema.shape.tracePath.description).toMatch(/input trace|replay/i);

      // Zero-arg aux_pane entrypoint for gerry_live_inspect
      const auxRes = await client.request('tools/call', {
        name: 'gerry_live_inspect',
        arguments: {},
      });
      expect(auxRes.isError).toBeUndefined();
      const auxEnv = auxRes.structuredContent as { ok: boolean; summary: { mode: string } };
      expect(auxEnv.ok).toBe(true);
      expect(auxEnv.summary.mode).toBe('aux_pane');

      // Client lacks roots capability -> falls back cleanly to --workspace
      expect(ctx.workspaceRoots.getPrimaryRoot()).toBeTruthy();

      // gerry_status returns canonical CliJsonEnvelope
      const statusRes = await client.request('tools/call', {
        name: 'gerry_status',
        arguments: { includeDoctor: false, includeWasm: false, includeTruth: false },
      });
      const statusEnv = statusRes.structuredContent as {
        schemaVersion: number;
        command: string;
        ok: boolean;
        summary: { workspaceDir: string; readOnly: boolean };
      };
      expect(statusEnv.schemaVersion).toBe(1);
      expect(statusEnv.command).toBe('status');
      expect(statusEnv.ok).toBe(true);
      expect(statusEnv.summary.readOnly).toBe(false);

      // Resources & templates
      const resList = await client.request('resources/list', {});
      const resUris = (resList.resources as Array<{ uri: string }>).map((r) => r.uri);
      expect(resUris).toContain('gerry://truth/manifest');
      expect(resUris).toContain('gerry://docs/index');
      expect(resUris).toContain('ui://gerry-engine/inspector.html');

      const tplList = await client.request('resources/templates/list', {});
      const tplUris = (tplList.resourceTemplates as Array<{ uriTemplate: string }>).map(
        (t) => t.uriTemplate,
      );
      expect(tplUris).toContain('gerry://docs/api/{symbol}');
      expect(tplUris).toContain('gerry://schemas/{name}');
      expect(tplUris).toContain('gerry://errors/{code}');
      expect(tplUris).toContain('gerry://recipes/{id}');
      expect(tplUris).toContain('gerry://sessions/{sessionId}/snapshot');
      expect(tplUris).toContain('gerry://artifacts/{artifactId}');

      const docsIndexRead = await client.request('resources/read', { uri: 'gerry://docs/index' });
      const docsIndexContents = docsIndexRead.contents as Array<{ text: string }>;
      expect(JSON.parse(docsIndexContents[0]!.text).schemas.length).toBeGreaterThan(0);

      const errorRead = await client.request('resources/read', { uri: 'gerry://errors/GE_CLI_ERROR' });
      const errJson = JSON.parse((errorRead.contents as Array<{ text: string }>)[0]!.text);
      expect(errJson.matchedCodes).toContain('GE_CLI_ERROR');

      // Prompts
      const promptsList = await client.request('prompts/list', {});
      const promptNames = (promptsList.prompts as Array<{ name: string }>).map((p) => p.name);
      expect(promptNames).toEqual([
        'gerry_build_game',
        'gerry_repair_scene',
        'gerry_visual_audio_audit',
        'gerry_contributor_pr_check',
      ]);

      const promptGet = await client.request('prompts/get', {
        name: 'gerry_repair_scene',
        arguments: { scenePath: 'scene.gscene.json', errorCode: 'GE_E009' },
      });
      expect((promptGet.messages as unknown[]).length).toBe(1);
    } finally {
      await server.close();
      await ctx.dispose();
    }
  });

  it('enforces --read-only and handles roots/list capability + fallback cleanly', async () => {
    const ws1 = makeTempDir('gerry-mcp-proto-ws1-');
    const ws2 = makeTempDir('gerry-mcp-proto-ws2-');
    const scenePath = join(ws1, 'scene.gscene.json');
    writeFileSync(
      scenePath,
      JSON.stringify({
        schema: 'gerry.scene/1',
        dim: 3,
        entities: [{ id: 'box1', shape: 'box', position: [0, 1, 0] }],
      }),
    );

    const { server, ctx } = createGerryMcpServer({
      workspaces: [ws1],
      cwd: ws1,
      readOnly: true,
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new InMemoryRpcClient(clientTransport);
    const ws2Uri = new URL(`file:///${ws2.replace(/\\/g, '/').replace(/^\/+/, '')}`).href;
    client.onServerRequest = (req) => {
      if (req.method === 'roots/list') {
        return { roots: [{ uri: ws2Uri, name: 'ws2' }] };
      }
      return {};
    };

    await server.connect(serverTransport);
    await clientTransport.start();

    try {
      await client.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: { roots: { listChanged: true } },
        clientInfo: { name: 'roots-client', version: '1.0.0' },
      });
      await client.notify('notifications/initialized', {});
      await new Promise((r) => setTimeout(r, 40));

      expect(ctx.workspaceRoots.isAllowed(ws2)).toBe(true);

      // Mutating scene_patch blocked in --read-only
      const blockedRes = await client.request('tools/call', {
        name: 'gerry_scene_patch',
        arguments: {
          scenePath: 'scene.gscene.json',
          ops: [{ op: 'move_entity', id: 'box1', position: [1, 2, 3] }],
        },
      });
      expect(blockedRes.isError).toBe(true);
      const blockedEnv = blockedRes.structuredContent as {
        ok: boolean;
        diagnostics: Array<{ code: string }>;
      };
      expect(blockedEnv.ok).toBe(false);
      expect(blockedEnv.diagnostics[0]?.code).toBe('GE_SANDBOX_READ_ONLY');

      // dryRun: true is non-mutating and allowed
      const dryRes = await client.request('tools/call', {
        name: 'gerry_scene_patch',
        arguments: {
          scenePath: 'scene.gscene.json',
          ops: [{ op: 'move_entity', id: 'box1', position: [1, 2, 3] }],
          dryRun: true,
        },
      });
      const dryEnv = dryRes.structuredContent as { summary: { dryRun: boolean } };
      expect(dryEnv.summary.dryRun).toBe(true);

      // gerry_visual_proof ops blocked under --read-only
      for (const vpArgs of [
        { op: 'capture' },
        { op: 'diff', beforePngPath: 'a.png', afterPngPath: 'b.png' },
      ]) {
        const vpBlocked = await client.request('tools/call', {
          name: 'gerry_visual_proof',
          arguments: vpArgs,
        });
        expect(vpBlocked.isError).toBe(true);
        const vpEnv = vpBlocked.structuredContent as { diagnostics: Array<{ code: string }> };
        expect(vpEnv.diagnostics[0]?.code).toBe('GE_SANDBOX_READ_ONLY');
      }
    } finally {
      await server.close();
      await ctx.dispose();
    }
  });

  it('throws ResourceNotFoundError (-32002) for missing resources and deleted artifact files, and rejects gerry_cook args bypasses', async () => {
    const ws = makeTempDir('gerry-mcp-res-cook-');
    const outside = makeTempDir('gerry-mcp-outside-');
    writeFileSync(join(ws, 'in.glb'), 'not-a-glb');
    const deletedArtFile = join(ws, 'ephemeral.png');
    writeFileSync(deletedArtFile, Buffer.from([1, 2, 3, 4]));

    const { server, ctx } = createGerryMcpServer({ workspaces: [ws], cwd: ws });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new InMemoryRpcClient(clientTransport);

    await server.connect(serverTransport);
    await clientTransport.start();

    try {
      await client.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'res-cook-client', version: '1.0.0' },
      });
      await client.notify('notifications/initialized', {});

      const delArt = ctx.registerArtifact({
        role: 'capture',
        mimeType: 'image/png',
        path: deletedArtFile,
      });
      unlinkSync(deletedArtFile);

      for (const uri of [
        'gerry://schemas/does-not-exist.json',
        'gerry://recipes/nonexistent-recipe',
        'gerry://sessions/no-such-session/snapshot',
        'gerry://artifacts/no-such-artifact',
        `gerry://artifacts/${delArt.id}`,
      ]) {
        await expect(
          client.request('resources/read', { uri }),
        ).rejects.toMatchObject({ code: -32602, data: { uri } });
      }

      // gerry_cook args.args path escapes & --root override rejection
      const evilArgsCases: Array<{ args: string[]; expectedCode: string }> = [
        { args: ['--root', outside], expectedCode: 'GE_SANDBOX_FLAG_INJECTION' },
        { args: [`--root=${outside}`], expectedCode: 'GE_SANDBOX_FLAG_INJECTION' },
        { args: ['--emit-rust', join(outside, 'pwn.rs')], expectedCode: 'GE_ROOT_TRAVERSAL' },
        { args: ['--materials', '../outside-mat.json'], expectedCode: 'GE_ROOT_TRAVERSAL' },
        { args: ['--lod-mesh', '../outside-lod.glb'], expectedCode: 'GE_ROOT_TRAVERSAL' },
        { args: ['--out', '../outside-out.gcol'], expectedCode: 'GE_ROOT_TRAVERSAL' },
        { args: ['--', '../outside-pos.glb'], expectedCode: 'GE_ROOT_TRAVERSAL' },
        { args: ['--ldtk-map', '../outside-map'], expectedCode: 'GE_ROOT_TRAVERSAL' },
      ];
      for (const c of evilArgsCases) {
        const res = await client.request('tools/call', {
          name: 'gerry_cook',
          arguments: {
            subcommand: 'collision',
            target: 'in.glb',
            out: 'out.gcol',
            args: c.args,
          },
        });
        expect(res.isError).toBe(true);
        const env = res.structuredContent as { diagnostics: Array<{ code: string }> };
        expect(env.diagnostics[0]?.code).toBe(c.expectedCode);
      }

      // Secondary McpServer sharing the same GerryMcpContext observes same artifact registry
      const liveArt = ctx.registerArtifact({
        role: 'shared-text',
        mimeType: 'text/plain',
        text: 'shared-across-servers',
      });
      const srv2 = createMcpServerForContext(ctx);
      const [c2, s2] = InMemoryTransport.createLinkedPair();
      const rpc2 = new InMemoryRpcClient(c2);
      await srv2.connect(s2);
      await c2.start();
      try {
        await rpc2.request('initialize', {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'srv2', version: '1.0.0' },
        });
        await rpc2.notify('notifications/initialized', {});
        const art2 = await rpc2.request('tools/call', {
          name: 'gerry_app_get_artifact',
          arguments: { artifactId: liveArt.id },
        });
        expect((art2.structuredContent as { summary: { text: string } }).summary.text).toBe(
          'shared-across-servers',
        );
      } finally {
        await srv2.close();
      }
    } finally {
      await server.close();
      await ctx.dispose();
    }
  });

  it('serves multiple HTTP POST requests (stateful mcp-session-id + stateless + DELETE) over --transport http without 500 errors', async () => {
    const ws = makeTempDir('gerry-mcp-http-');
    const child = spawn(
      process.execPath,
      [DIST_BIN, '--transport', 'http', '--port', '0', '--workspace', ws],
      {
        cwd: REPO_ROOT,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      },
    );

    let stderrText = '';
    const listenUrl = await new Promise<string>((resolveUrl, rejectUrl) => {
      const timer = setTimeout(() => {
        rejectUrl(new Error(`Timed out waiting for HTTP listener. stderr=${stderrText}`));
      }, 15_000);
      child.stderr.on('data', (chunk: Buffer) => {
        stderrText += chunk.toString('utf8');
        const m = stderrText.match(/http:\/\/127\.0\.0\.1:\d+\/mcp/);
        if (m) {
          clearTimeout(timer);
          resolveUrl(m[0]);
        }
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        rejectUrl(new Error(`HTTP server exited early (${code}). stderr=${stderrText}`));
      });
    });

    const postJsonRpc = async (body: Record<string, unknown>, sessionId?: string) => {
      const headers: Record<string, string> = {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
      };
      if (sessionId) headers['mcp-session-id'] = sessionId;
      const resp = await fetch(listenUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });
      const text = await resp.text();
      return {
        status: resp.status,
        sessionId: resp.headers.get('mcp-session-id'),
        json: text ? (JSON.parse(text) as Record<string, unknown>) : null,
      };
    };

    try {
      // 1. Stateful session: initialize -> initialized -> tools/list -> tools/call -> DELETE
      const init1 = await postJsonRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'http-client', version: '1.0.0' },
        },
      });
      expect(init1.status).toBe(200);
      expect(init1.sessionId).toBeTruthy();
      const sid1 = init1.sessionId!;

      const notif = await postJsonRpc(
        { jsonrpc: '2.0', method: 'notifications/initialized', params: {} },
        sid1,
      );
      expect(notif.status).toBe(202);

      const listStateful = await postJsonRpc(
        { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
        sid1,
      );
      expect(listStateful.status).toBe(200);
      expect(((listStateful.json?.result as { tools?: unknown[] })?.tools ?? []).length).toBe(15);

      const callStateful = await postJsonRpc(
        {
          jsonrpc: '2.0',
          id: 3,
          method: 'tools/call',
          params: {
            name: 'gerry_status',
            arguments: { includeDoctor: false, includeWasm: false, includeTruth: false },
          },
        },
        sid1,
      );
      expect(callStateful.status).toBe(200);

      // 2. Stateless POSTs without mcp-session-id also succeed with 200 (never HTTP 500)
      const listStateless = await postJsonRpc({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/list',
        params: {},
      });
      expect(listStateless.status).toBe(200);
      expect(((listStateless.json?.result as { tools?: unknown[] })?.tools ?? []).length).toBe(15);

      const callStateless = await postJsonRpc({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'gerry_status',
          arguments: { includeDoctor: false, includeWasm: false, includeTruth: false },
        },
      });
      expect(callStateless.status).toBe(200);

      // 3. DELETE terminates stateful session cleanly without shutting down the HTTP server
      const delResp = await fetch(listenUrl, {
        method: 'DELETE',
        headers: {
          accept: 'application/json, text/event-stream',
          'mcp-session-id': sid1,
        },
      });
      expect(delResp.status).toBe(200);

      const afterDel = await postJsonRpc(
        { jsonrpc: '2.0', id: 6, method: 'tools/list', params: {} },
        sid1,
      );
      expect(afterDel.status).toBe(404);

      const init2 = await postJsonRpc({
        jsonrpc: '2.0',
        id: 7,
        method: 'initialize',
        params: {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'http-client-2', version: '1.0.0' },
        },
      });
      expect(init2.status).toBe(200);
      expect(init2.sessionId).toBeTruthy();
      expect(init2.sessionId).not.toBe(sid1);
    } finally {
      const exitWait = new Promise<void>((res) => child.once('exit', () => res()));
      child.kill('SIGTERM');
      await Promise.race([exitWait, new Promise((r) => setTimeout(r, 3000))]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  }, 25_000);

  it('returns MCP audio/wav block on gerry_sim(op="audio_prove", includeAudio=true)', async () => {
    const ws = makeTempDir('gerry-mcp-audio-tool-');
    const entryPath = join(ws, 'audio-game.mjs');
    writeFileSync(
      entryPath,
      `export default {
        manifest: { world: { dim: 3 } },
        setup(g) {
          g.behavior('beep', {
            start() {
              g.audio.play2d(g.audio.builtin.ping, { gain: 0.5 });
            },
          });
        },
      };`,
    );

    const { server, ctx } = createGerryMcpServer({ workspaces: [ws], cwd: ws });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new InMemoryRpcClient(clientTransport);

    await server.connect(serverTransport);
    await clientTransport.start();

    try {
      await client.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'audio-client', version: '1.0.0' },
      });
      await client.notify('notifications/initialized', {});

      const res = await client.request('tools/call', {
        name: 'gerry_sim',
        arguments: {
          op: 'audio_prove',
          entry: 'audio-game.mjs',
          ticks: 16,
          includeAudio: true,
          requireNonSilent: true,
        },
      });
      const content = res.content as Array<{ type: string; mimeType?: string; data?: string }>;
      const audioBlock = content.find((c) => c.type === 'audio');
      expect(audioBlock, `Response was: ${JSON.stringify(res)}`).toBeDefined();
      expect(audioBlock?.mimeType).toBe('audio/wav');
      const header = Buffer.from(audioBlock!.data!, 'base64').subarray(0, 4).toString('ascii');
      expect(header).toBe('RIFF');
    } finally {
      await server.close();
      await ctx.dispose();
    }
  });
});
