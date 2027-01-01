#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import {
  atomicWriteJsonFile,
  extractTargetPaths,
  extractWorkspaceRoot,
  FILE_WRITE_TOOL_NAMES,
  getToolNameAndArgs,
  isCookerSource,
  normalizeTargetPath,
  readStdinJson,
  resolveStateFile,
  SHELL_TOOL_NAMES,
  withStateFileLock,
} from './_shared.mjs';

function isPassingPreflightCommand(commandLine) {
  const cmd = String(commandLine ?? '');
  if (
    !/\b(?:pnpm(?:\.cmd|\.exe|\.cjs)?\s+(?:-[A-Za-z-]+(?:\s+[^\s-]+)?\s+)*(?:run\s+)?preflight|node\s+["']?(?:[^\s"']*[\\/])?scripts[\\/]preflight\.mjs["']?)\b/i.test(
      cmd,
    )
  ) {
    return false;
  }
  if (/(?:^|\s)(?:--dry-run|--help|-h)\b/i.test(cmd)) {
    return false;
  }
  return true;
}

function readStateSnapshot(stateFile, workspaceRoot) {
  const base = {
    workspaceRoot: String(workspaceRoot).replace(/\\/g, '/'),
    editedFiles: [],
    cookerTouched: false,
    preflightNeeded: false,
    revision: 0,
    lastPromptedRevision: 0,
  };
  if (!existsSync(stateFile)) return base;
  try {
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return base;
    return {
      workspaceRoot: typeof parsed.workspaceRoot === 'string' ? parsed.workspaceRoot : base.workspaceRoot,
      editedFiles: Array.isArray(parsed.editedFiles)
        ? parsed.editedFiles.filter((x) => typeof x === 'string')
        : [],
      cookerTouched: Boolean(parsed.cookerTouched),
      preflightNeeded: Boolean(parsed.preflightNeeded),
      revision: Number.isInteger(parsed.revision) ? parsed.revision : 0,
      lastPromptedRevision: Number.isInteger(parsed.lastPromptedRevision)
        ? parsed.lastPromptedRevision
        : 0,
    };
  } catch {
    return base;
  }
}

async function main() {
  try {
    const input = await readStdinJson();
    if (input.error) {
      process.stdout.write('{}\n');
      return;
    }

    const { toolName, args } = getToolNameAndArgs(input);
    const lowTool = toolName.toLowerCase();
    const workspaceRoot = extractWorkspaceRoot(input);
    const stateFile = resolveStateFile(input, workspaceRoot);

    if (SHELL_TOOL_NAMES.has(lowTool)) {
      const commandLine = String(args.CommandLine ?? args.command ?? args.cmd ?? '');
      if (isPassingPreflightCommand(commandLine)) {
        withStateFileLock(stateFile, () => {
          const state = readStateSnapshot(stateFile, workspaceRoot);
          state.editedFiles = [];
          state.cookerTouched = false;
          state.preflightNeeded = false;
          state.lastPromptedRevision = state.revision;
          atomicWriteJsonFile(stateFile, state);
        });
      }
      process.stdout.write('{}\n');
      return;
    }

    if (!FILE_WRITE_TOOL_NAMES.has(lowTool) && extractTargetPaths(args).length === 0) {
      process.stdout.write('{}\n');
      return;
    }

    const targetPaths = extractTargetPaths(args);
    if (targetPaths.length === 0) {
      process.stdout.write('{}\n');
      return;
    }

    const normalizedPaths = targetPaths
      .map((p) => normalizeTargetPath(p, workspaceRoot).rel)
      .filter(Boolean);
    if (normalizedPaths.length === 0) {
      process.stdout.write('{}\n');
      return;
    }

    withStateFileLock(stateFile, () => {
      const state = readStateSnapshot(stateFile, workspaceRoot);
      state.workspaceRoot = String(workspaceRoot).replace(/\\/g, '/');
      for (const rel of normalizedPaths) {
        if (!state.editedFiles.includes(rel)) {
          state.editedFiles.push(rel);
        }
        if (isCookerSource(rel)) {
          state.cookerTouched = true;
        }
      }
      state.preflightNeeded = true;
      state.revision = (Number.isInteger(state.revision) ? state.revision : 0) + 1;
      atomicWriteJsonFile(stateFile, state);
    });

    process.stdout.write('{}\n');
  } catch {
    process.stdout.write('{}\n');
  }
}

await main();
