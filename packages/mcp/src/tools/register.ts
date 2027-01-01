import { registerAppTool } from '@modelcontextprotocol/ext-apps/server';
import type { McpServer } from '@modelcontextprotocol/server';
import { APP_INSPECTOR_RESOURCE_URI, GerryMcpContext } from '../context.js';
import {
  handleCook,
  handleDocs,
  handleEvalRsi,
  handleInspect,
  handlePreflight,
  handleScenePatch,
  handleSim,
  handleStatus,
} from './handlers-core.js';
import {
  handleAppControl,
  handleAppGetArtifact,
  handleAppPollTelemetry,
  handleLiveControl,
  handleLiveInspect,
  handleLiveSession,
  handleVisualProof,
} from './handlers-live.js';
import {
  AppControlInputSchema,
  AppGetArtifactInputSchema,
  AppPollTelemetryInputSchema,
  CookInputSchema,
  DocsInputSchema,
  EvalRsiInputSchema,
  InspectInputSchema,
  LiveControlInputSchema,
  LiveInspectInputSchema,
  LiveSessionInputSchema,
  PreflightInputSchema,
  ScenePatchInputSchema,
  SimInputSchema,
  StatusInputSchema,
  VisualProofInputSchema,
} from './schemas.js';

export const MODEL_TOOL_NAMES = [
  'gerry_status',
  'gerry_preflight',
  'gerry_docs',
  'gerry_inspect',
  'gerry_cook',
  'gerry_scene_patch',
  'gerry_sim',
  'gerry_live_session',
  'gerry_live_control',
  'gerry_live_inspect',
  'gerry_visual_proof',
  'gerry_eval_rsi',
] as const;

export const APP_ONLY_TOOL_NAMES = [
  'gerry_app_get_artifact',
  'gerry_app_poll_telemetry',
  'gerry_app_control',
] as const;

export function registerAllTools(server: McpServer, ctx: GerryMcpContext): void {
  // 1. gerry_status
  server.registerTool(
    'gerry_status',
    {
      title: 'Workspace Status',
      description: 'Workspace doctor, Wasm cache, and 5-way truth manifest',
      inputSchema: StatusInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, extra) => handleStatus(ctx, args, extra.mcpReq.signal),
  );

  // 2. gerry_preflight
  server.registerTool(
    'gerry_preflight',
    {
      title: 'Contributor Preflight',
      description: 'Run changed|fast|full|e2e topological preflight checks',
      inputSchema: PreflightInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, extra) => handlePreflight(ctx, args, extra.mcpReq.signal),
  );

  // 3. gerry_docs
  server.registerTool(
    'gerry_docs',
    {
      title: 'Docs & Error Lookup',
      description: 'Query docs, JSON schemas, error graph, and truth parity',
      inputSchema: DocsInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, extra) => handleDocs(ctx, args, extra.mcpReq.signal),
  );

  // 4. gerry_inspect
  server.registerTool(
    'gerry_inspect',
    {
      title: 'Asset & Scene Inspector',
      description: 'Passively inspect .gscene.json|.gscnb|.glb|.gcol|.ktx2|.vat.json',
      inputSchema: InspectInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, extra) => handleInspect(ctx, args, extra.mcpReq.signal),
  );

  // 5. gerry_cook
  server.registerTool(
    'gerry_cook',
    {
      title: 'Asset Cooker',
      description: 'Cook scene, bundle, collision, vat, mesh, ktx2, gltf, or self_test',
      inputSchema: CookInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args, extra) => handleCook(ctx, args, extra.mcpReq.signal),
  );

  // 6. gerry_scene_patch
  server.registerTool(
    'gerry_scene_patch',
    {
      title: 'Atomic Scene Patch',
      description: 'Schema and SAT-validated atomic .gscene.json patch',
      inputSchema: ScenePatchInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, extra) => handleScenePatch(ctx, args, extra.mcpReq.signal),
  );

  // 7. gerry_sim
  server.registerTool(
    'gerry_sim',
    {
      title: 'Headless Simulation & Audio Proof',
      description: 'Run/step headless sim, SpatialOracle, audio_prove, and trace_diff',
      inputSchema: SimInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, extra) => handleSim(ctx, args as Parameters<typeof handleSim>[1], extra.mcpReq.signal),
  );

  // 8. gerry_live_session
  server.registerTool(
    'gerry_live_session',
    {
      title: 'Live Browser Session',
      description: 'Start, inspect status, reload, or stop live browser sessions',
      inputSchema: LiveSessionInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, extra) => handleLiveSession(ctx, args, extra.mcpReq.signal),
  );

  // 9. gerry_live_control
  server.registerTool(
    'gerry_live_control',
    {
      title: 'Live Session Control',
      description: 'Control pause, step_ticks, input, camera, debug passes, look, audio, RPC',
      inputSchema: LiveControlInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, extra) => handleLiveControl(ctx, args, extra.mcpReq.signal),
  );

  // 10. gerry_live_inspect (Model + MCP App UI entrypoint)
  registerAppTool(
    server,
    'gerry_live_inspect',
    {
      title: 'Live Inspector & Telemetry',
      description: 'Inspect live runtime telemetry or open interactive MCP App inspector',
      inputSchema: LiveInspectInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          resourceUri: APP_INSPECTOR_RESOURCE_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Gerry Inspector' },
            { type: 'global', title: 'Gerry Inspector' },
          ],
        },
      },
    },
    async (args, extra) => handleLiveInspect(ctx, args, extra.mcpReq.signal),
  );

  // 11. gerry_visual_proof
  server.registerTool(
    'gerry_visual_proof',
    {
      title: 'Visual Proof Harness',
      description: 'Capture, filmstrip, SSIM diff, and mobile HUD prove',
      inputSchema: VisualProofInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, extra) =>
      handleVisualProof(ctx, args as Parameters<typeof handleVisualProof>[1], extra.mcpReq.signal),
  );

  // 12. gerry_eval_rsi
  server.registerTool(
    'gerry_eval_rsi',
    {
      title: 'Eval & Documentary RSI',
      description: 'Run eval tasks T1-T10 or documentary RSI capture/query/validate',
      inputSchema: EvalRsiInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async (args, extra) => handleEvalRsi(ctx, args, extra.mcpReq.signal),
  );

  // --- 3 App-Only Tools (visibility: ["app"]) ---

  // 13. gerry_app_get_artifact
  registerAppTool(
    server,
    'gerry_app_get_artifact',
    {
      title: 'App Get Artifact',
      description: 'Fetch visual/audio artifact bytes or metadata for inspector UI',
      inputSchema: AppGetArtifactInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args) => handleAppGetArtifact(ctx, args),
  );

  // 14. gerry_app_poll_telemetry
  registerAppTool(
    server,
    'gerry_app_poll_telemetry',
    {
      title: 'App Poll Telemetry',
      description: 'Poll live render, Mode A, audio, and entity telemetry for UI',
      inputSchema: AppPollTelemetryInputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args, extra) => handleAppPollTelemetry(ctx, args, extra.mcpReq.signal),
  );

  // 15. gerry_app_control
  registerAppTool(
    server,
    'gerry_app_control',
    {
      title: 'App Control',
      description: 'Execute interactive inspector UI controls on active live session',
      inputSchema: AppControlInputSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
      _meta: {
        ui: {
          visibility: ['app'],
        },
      },
    },
    async (args, extra) => handleAppControl(ctx, args, extra.mcpReq.signal),
  );
}
