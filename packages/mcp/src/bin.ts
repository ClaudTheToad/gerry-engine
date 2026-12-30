import { Writable } from 'node:stream';

const argv = process.argv.slice(2);
const first = argv[0];
const isNonStdioServerCmd =
  first === 'cli' ||
  first === 'init' ||
  argv.includes('--help') ||
  argv.includes('-h') ||
  argv.includes('--version') ||
  argv.includes('-v') ||
  argv.includes('--transport=http') ||
  (argv.includes('--transport') && argv[argv.indexOf('--transport') + 1] === 'http');

let rawStdout: Writable | undefined;

if (!isNonStdioServerCmd) {
  // Capture raw stdout BEFORE importing any business modules so zero stray bytes hit JSON-RPC wire.
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  rawStdout = new Writable({
    write(chunk, encoding, callback) {
      try {
        const ok = originalStdoutWrite(
          chunk as Uint8Array | string,
          encoding as BufferEncoding,
        );
        if (ok) {
          callback();
        } else {
          process.stdout.once('drain', () => callback());
        }
      } catch (err) {
        callback(err instanceof Error ? err : new Error(String(err)));
      }
    },
  });

  const writeStderr = (...args: unknown[]): void => {
    const line = args
      .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ');
    process.stderr.write(`${line}\n`);
  };

  process.stdout.write = ((
    chunk: Uint8Array | string,
    encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ): boolean => {
    return process.stderr.write(
      chunk as Uint8Array | string,
      encodingOrCb as BufferEncoding,
      cb as (err?: Error | null) => void,
    );
  }) as typeof process.stdout.write;

  console.log = writeStderr;
  console.info = writeStderr;
  console.debug = writeStderr;
  console.warn = writeStderr;
}

const { runMcpCliBin } = await import('./index.js');

runMcpCliBin(argv, { rawStdout })
  .then((code) => {
    process.exit(code);
  })
  .catch((err) => {
    process.stderr.write(
      `[gerry-mcp] Fatal: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
    );
    process.exit(1);
  });
