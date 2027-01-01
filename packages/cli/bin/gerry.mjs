#!/usr/bin/env node
import { runCli } from '../src/index.mjs';

function flushStream(stream) {
  return new Promise((resolve) => {
    if (!stream || stream.destroyed || stream.writableEnded || !stream.writable) {
      resolve();
      return;
    }
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      stream.off?.('error', finish);
      resolve();
    };
    stream.once?.('error', finish);
    try {
      stream.write('', finish);
    } catch {
      finish();
    }
  });
}

const code = await runCli(process.argv.slice(2));
const exitCode = typeof code === 'number' ? code : 0;
process.exitCode = exitCode;
await Promise.all([flushStream(process.stdout), flushStream(process.stderr)]);
process.exit(exitCode);
