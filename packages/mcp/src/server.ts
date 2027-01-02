import { McpServer } from '@modelcontextprotocol/server';
import { GerryMcpContext, type GerryMcpContextOptions } from './context.js';
import { registerAllPrompts } from './prompts.js';
import { registerAllResources } from './resources.js';
import { registerAllTools } from './tools/register.js';

export interface CreatedGerryMcpServer {
  readonly server: McpServer;
  readonly ctx: GerryMcpContext;
}

export function createMcpServerForContext(ctx: GerryMcpContext): McpServer {
  const server = new McpServer(
    {
      name: 'gerry-engine',
      version: '0.6.6',
    },
    {
      capabilities: {
        tools: {},
        resources: {},
        prompts: {},
      },
      instructions:
        'Gerry Engine MCP Server: use gerry_status, gerry_docs, gerry_inspect, gerry_scene_patch, gerry_sim, gerry_live_session, gerry_live_control, gerry_live_inspect, gerry_visual_proof, gerry_preflight, gerry_cook, and gerry_eval_rsi.',
    },
  );

  registerAllTools(server, ctx);
  registerAllResources(server, ctx);
  registerAllPrompts(server);

  const refreshMcpRoots = async (): Promise<void> => {
    try {
      const caps = server.server.getClientCapabilities();
      if (!caps?.roots) return;
      const res = await server.server.listRoots();
      if (res && Array.isArray(res.roots)) {
        ctx.workspaceRoots.updateFromMcpRoots(res.roots);
      }
    } catch {
      // Host does not support roots/list (or 2026-era without push roots): keep --workspace / process.cwd()
    }
  };

  server.server.oninitialized = () => {
    void refreshMcpRoots();
  };

  try {
    server.server.setNotificationHandler('notifications/roots/list_changed', async () => {
      await refreshMcpRoots();
    });
  } catch {
    // Ignore if protocol handler registration is unsupported
  }

  return server;
}

export function createGerryMcpServer(
  options: GerryMcpContextOptions = {},
): CreatedGerryMcpServer {
  const ctx = new GerryMcpContext(options);
  const server = createMcpServerForContext(ctx);
  return { server, ctx };
}
