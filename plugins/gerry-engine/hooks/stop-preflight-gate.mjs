#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  atomicWriteJsonFile,
  extractWorkspaceRoot,
  readStdinJson,
  resolveStateFile,
  withStateFileLock,
} from './_shared.mjs';

async function main() {
  try {
    const input = await readStdinJson();
    const workspaceRoot = extractWorkspaceRoot(input);
    const stateFile = resolveStateFile(input, workspaceRoot);

    // Critical loop guard: check BOTH Antigravity `continuationActive` and Claude Code `stop_hook_active`.
    // Return {} immediately to avoid infinite Stop loops, while preserving unverified edits in state.
    if (input.continuationActive === true || input.stop_hook_active === true) {
      withStateFileLock(stateFile, () => {
        if (!existsSync(stateFile)) return;
        try {
          const prev = JSON.parse(readFileSync(stateFile, 'utf8'));
          if (prev && typeof prev === 'object') {
            const rev = Number.isInteger(prev.revision) ? prev.revision : 0;
            if (prev.lastPromptedRevision !== rev) {
              atomicWriteJsonFile(stateFile, { ...prev, lastPromptedRevision: rev });
            }
          }
        } catch {
          // ignore
        }
      });
      process.stdout.write('{}\n');
      return;
    }

    // Skip non-normal termination reasons when provided; allow omitted terminationReason to proceed safely.
    if (input.terminationReason && input.terminationReason !== 'NO_TOOL_CALL') {
      process.stdout.write('{}\n');
      return;
    }

    const decision = withStateFileLock(stateFile, () => {
      if (!existsSync(stateFile)) {
        return {};
      }
      const state = JSON.parse(readFileSync(stateFile, 'utf8'));
      const effectiveRoot = String(state?.workspaceRoot || workspaceRoot || '');
      if (!effectiveRoot || !existsSync(resolve(effectiveRoot, 'scripts/preflight.mjs'))) {
        return {};
      }

      const editedFiles = Array.isArray(state?.editedFiles) ? state.editedFiles : [];
      const rev = Number.isInteger(state?.revision) ? state.revision : 0;
      const lastPrompted = Number.isInteger(state?.lastPromptedRevision) ? state.lastPromptedRevision : 0;
      if (editedFiles.length === 0 || state?.preflightNeeded === false) {
        return {};
      }
      // Avoid re-prompting for the exact same unverified edit set unless a new edit incremented revision.
      if (rev > 0 && lastPrompted === rev) {
        return {};
      }

      atomicWriteJsonFile(stateFile, { ...state, lastPromptedRevision: rev });
      return {
        decision: 'continue',
        reason: 'Run pnpm preflight --changed --json (and sync cooker if tools/asset-cooker changed) before finishing.',
      };
    });

    process.stdout.write(JSON.stringify(decision) + '\n');
  } catch {
    process.stdout.write('{}\n');
  }
}

await main();
