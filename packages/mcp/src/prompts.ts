import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';

export function registerAllPrompts(server: McpServer): void {
  server.registerPrompt(
    'gerry_build_game',
    {
      title: 'Build Gerry Engine Game',
      description: 'Scaffold and verify a Mode A Gerry Engine 2D or 3D game',
      argsSchema: z.object({
        title: z.string().optional().describe('Game title'),
        dim: z.enum(['2', '3']).optional().describe('World dimension (2 or 3)'),
        genre: z.string().optional().describe('Game genre or mechanics summary'),
      }),
    },
    ({ title, dim, genre }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Build a Gerry Engine Mode A game${title ? ` titled "${title}"` : ''} (dim=${dim ?? '3'}${genre ? `, genre=${genre}` : ''}).`,
              '1. Read `gerry://docs/index` and `gerry://recipes/' + (dim === '2' ? '2d' : '3d') + '` first.',
              '2. Keep Mode A main-thread bundle <= 160 KiB with 0 eager `three` imports.',
              '3. Put body spawns and mutations inside `behavior("...", { start, update, fixedUpdate })`, never in `setup()`.',
              '4. Verify with `gerry_inspect`, `gerry_sim(op="run", spatialCheck=true, assertDeterminism=true)`, and `gerry_visual_proof`.',
            ].join('\n'),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'gerry_repair_scene',
    {
      title: 'Repair Broken Scene',
      description: 'Diagnose and atomically repair a .gscene.json file with zero collateral',
      argsSchema: z.object({
        scenePath: z.string().describe('Path to scene .gscene.json'),
        errorCode: z.string().optional().describe('Reported GE_* error code'),
      }),
    },
    ({ scenePath, errorCode }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Repair '${scenePath}'${errorCode ? ` (reported ${errorCode})` : ''} with 0% collateral changes.`,
              '1. Run `gerry_inspect(target="' + scenePath + '", strict=true)` and `gerry_docs(op="diagnose", ...)` to identify all diagnostics.',
              '2. Preview fixes with `gerry_scene_patch(..., dryRun=true)` before writing.',
              '3. Apply minimal patch via `gerry_scene_patch` and re-verify with `gerry_inspect(strict=true)` and `gerry_sim(op="run", spatialCheck=true)`.',
            ].join('\n'),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'gerry_visual_audio_audit',
    {
      title: 'Visual & Audio Proof Audit',
      description: 'Run full live visual proof (capture/filmstrip/mobile HUD) and DSP audio proof',
      argsSchema: z.object({
        sessionId: z.string().optional().describe('Active live session ID'),
        entryPath: z.string().optional().describe('Headless game entry path for DSP audio proof'),
      }),
    },
    ({ sessionId, entryPath }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              'Execute a complete Visual + Audio Proof Audit:',
              `1. ${sessionId ? `Use live session '${sessionId}'` : 'Start a live session with `gerry_live_session(op="start")`'}, then run \`gerry_visual_proof(op="prove", checkMobileHud=true)\` and \`gerry_visual_proof(op="filmstrip", frameCount=6)\`.`,
              `2. ${entryPath ? `Run \`gerry_sim(op="audio_prove", entry="${entryPath}", requireNonSilent=true, requireStereo=true)\`` : 'Check live audio telemetry via `gerry_live_inspect` and headless DSP via `gerry_sim(op="audio_prove")`.'}`,
              '3. Report exact PASS/FAIL/INSUFFICIENT_EVIDENCE verdicts, drawCalls, SSIM, and audio metrics.',
            ].join('\n'),
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    'gerry_contributor_pr_check',
    {
      title: 'Contributor PR Check',
      description: 'Validate monorepo contributor invariants, truth parity, and preflight checks',
      argsSchema: z.object({
        mode: z.enum(['changed', 'fast', 'full']).optional().describe('Preflight mode'),
      }),
    },
    ({ mode }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: [
              `Run contributor PR verification (mode=${mode ?? 'changed'}):`,
              '1. Call `gerry_status` to check 5-way truth parity (ABI, schemas, agent-context, cooker, Wasm).',
              `2. Call \`gerry_preflight(mode="${mode ?? 'changed'}")\` to run only affected topological checks.`,
              '3. Report any parity mismatches with exact regeneration commands from diagnostics.',
            ].join('\n'),
          },
        },
      ],
    }),
  );
}
