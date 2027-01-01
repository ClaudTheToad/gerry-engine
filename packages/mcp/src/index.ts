import { randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { Writable } from 'node:stream';
import {
  localhostHostValidation,
  localhostOriginValidation,
  NodeStreamableHTTPServerTransport,
} from '@modelcontextprotocol/node';
import type { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import {
  generateHarnessConfig,
  runInitCommand,
  runParityCliCommand,
  type GenerateHarnessConfigResult,
  type McpHarnessName,
} from './cli.js';
import { createGerryMcpServer, createMcpServerForContext } from './server.js';

export * from './core/index.js';
export {
  APP_INSPECTOR_RESOURCE_URI,
  GerryMcpContext,
  type GerryMcpContextOptions,
  type McpToolEnvelopeResult,
} from './context.js';
export {
  createGerryMcpServer,
  createMcpServerForContext,
  type CreatedGerryMcpServer,
} from './server.js';
export { APP_ONLY_TOOL_NAMES, MODEL_TOOL_NAMES, registerAllTools } from './tools/register.js';
export { registerAllResources } from './resources.js';
export { registerAllPrompts } from './prompts.js';
export {
  generateHarnessConfig,
  runInitCommand,
  runParityCliCommand,
  type GenerateHarnessConfigResult,
  type McpHarnessName,
};

const STDIO_MAX_BUFFER_BYTES = 10_485_760;

export interface StdioGuardHandle {
  readonly rawStdout: Writable;
  restore(): void;
}

/**
 * Captures `process.stdout` into a dedicated `Writable` for `StdioServerTransport`
 * and redirects `console.{log,info,debug,warn}` + stray `process.stdout.write` to `process.stderr`.
 */
export function installStdioPurityGuard(): StdioGuardHandle {
  const originalStdoutWrite = process.stdout.write.bind(process.stdout);
  const rawStdout = new Writable({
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

  const origConsoleLog = console.log;
  const origConsoleInfo = console.info;
  const origConsoleDebug = console.debug;
  const origConsoleWarn = console.warn;

  const stderrLog = (...args: unknown[]): void => {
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

  console.log = stderrLog;
  console.info = stderrLog;
  console.debug = stderrLog;
  console.warn = stderrLog;

  return {
    rawStdout,
    restore() {
      process.stdout.write = originalStdoutWrite as typeof process.stdout.write;
      console.log = origConsoleLog;
      console.info = origConsoleInfo;
      console.debug = origConsoleDebug;
      console.warn = origConsoleWarn;
    },
  };
}

export interface StartMcpServerOptions {
  readonly workspaces?: readonly string[];
  readonly cwd?: string;
  readonly dataDir?: string;
  readonly readOnly?: boolean;
  readonly appHtmlPath?: string;
  readonly transport?: 'stdio' | 'http';
  readonly port?: number;
  readonly rawStdout?: Writable;
}

function parseServerCliArgs(
  argv: readonly string[],
  cwd: string,
): StartMcpServerOptions & { readonly help: boolean; readonly version: boolean } {
  const workspaces: string[] = [];
  let dataDir: string | undefined;
  let readOnly = false;
  let appHtmlPath: string | undefined;
  let transport: 'stdio' | 'http' = 'stdio';
  let port = 0;
  let help = false;
  let version = false;

  const readVal = (idx: number, flag: string): { val: string; nextIdx: number } => {
    const raw = argv[idx]!;
    const eq = raw.indexOf('=');
    if (eq > 0) {
      const v = raw.slice(eq + 1);
      if (!v) throw new Error(`Missing value for ${flag}`);
      return { val: v, nextIdx: idx };
    }
    const v = argv[idx + 1];
    if (!v || v.startsWith('--')) throw new Error(`Missing value for ${flag}`);
    return { val: v, nextIdx: idx + 1 };
  };

  let seenServe = false;
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i]!;
    if (raw === '--help' || raw === '-h') help = true;
    else if (raw === '--version' || raw === '-v') version = true;
    else if (raw === '--read-only') readOnly = true;
    else if (raw === '--workspace' || raw.startsWith('--workspace=')) {
      const r = readVal(i, '--workspace');
      workspaces.push(resolve(cwd, r.val));
      i = r.nextIdx;
    } else if (raw === '--data-dir' || raw.startsWith('--data-dir=')) {
      const r = readVal(i, '--data-dir');
      dataDir = resolve(cwd, r.val);
      i = r.nextIdx;
    } else if (raw === '--app-html' || raw.startsWith('--app-html=')) {
      const r = readVal(i, '--app-html');
      appHtmlPath = resolve(cwd, r.val);
      i = r.nextIdx;
    } else if (raw === '--transport' || raw.startsWith('--transport=')) {
      const r = readVal(i, '--transport');
      if (r.val !== 'stdio' && r.val !== 'http') {
        throw new Error(`Invalid --transport '${r.val}'. Expected 'stdio' or 'http'.`);
      }
      transport = r.val;
      i = r.nextIdx;
    } else if (raw === '--port' || raw.startsWith('--port=')) {
      const r = readVal(i, '--port');
      const p = Number(r.val);
      if (!Number.isInteger(p) || p < 0 || p > 65535) {
        throw new Error(`Invalid --port '${r.val}'.`);
      }
      port = p;
      i = r.nextIdx;
    } else if (raw === 'serve' && !seenServe) {
      seenServe = true;
      continue;
    } else if (raw.startsWith('-')) {
      throw new Error(`Unknown flag '${raw}' for gerry-mcp.`);
    } else {
      throw new Error(`Unknown positional argument '${raw}' for gerry-mcp.`);
    }
  }

  return {
    workspaces: workspaces.length > 0 ? workspaces : undefined,
    cwd,
    dataDir,
    readOnly,
    appHtmlPath,
    transport,
    port,
    help,
    version,
  };
}

export async function startMcpServer(
  argvOrOpts: readonly string[] | StartMcpServerOptions = [],
  deps: { readonly cwd?: string; readonly projectRoot?: string; readonly rawStdout?: Writable } = {},
): Promise<number> {
  const isArgv = Array.isArray(argvOrOpts);
  const optsInput = isArgv ? null : (argvOrOpts as StartMcpServerOptions);
  const cwd = resolve(
    optsInput?.cwd || deps.cwd || deps.projectRoot || process.cwd(),
  );
  const opts: StartMcpServerOptions = isArgv
    ? {
        ...parseServerCliArgs(argvOrOpts as readonly string[], cwd),
        rawStdout: deps.rawStdout,
      }
    : {
        ...optsInput,
        cwd,
        rawStdout: optsInput?.rawStdout ?? deps.rawStdout,
      };

  const parsedMeta = isArgv
    ? parseServerCliArgs(argvOrOpts as readonly string[], cwd)
    : { help: false, version: false };
  if (parsedMeta.version) {
    process.stdout.write('0.6.6\n');
    return 0;
  }
  if (parsedMeta.help) {
    process.stdout.write(
      `Gerry Engine MCP Server (gerry-mcp)

Usage:
  gerry-mcp [--workspace <dir>] [--data-dir <dir>] [--read-only] [--app-html <path>] [--transport <stdio|http>] [--port <N>]
  gerry-mcp cli <subcmd> [args] [--json]
  gerry-mcp init --harness <antigravity|claude-code|claude-desktop|cursor|vscode|codex|generic> [--workspace <dir>] [--write] [--json]
`,
    );
    return 0;
  }

  const transportKind = opts.transport ?? 'stdio';
  const guard = transportKind === 'stdio' && !opts.rawStdout ? installStdioPurityGuard() : null;
  const rawStdout = opts.rawStdout ?? guard?.rawStdout;

  const { server, ctx } = createGerryMcpServer({
    workspaces: opts.workspaces,
    cwd: opts.cwd,
    dataDir: opts.dataDir,
    readOnly: opts.readOnly,
    appHtmlPath: opts.appHtmlPath,
  });

  ctx.reaper.startIdleSweep();

  const HTTP_MAX_BODY_BYTES = 4 * 1024 * 1024;
  const MAX_HTTP_SESSIONS = 64;
  const httpSessions = new Map<
    string,
    {
      readonly server: McpServer;
      readonly transport: NodeStreamableHTTPServerTransport;
      close(): Promise<void>;
    }
  >();
  let activeHttpServer: Server | null = null;
  let resolveHttpClosed: (() => void) | null = null;
  let shutdownPromise: Promise<void> | null = null;

  const writeHttpJsonRpcError = (
    res: ServerResponse,
    status: number,
    code: number,
    message: string,
    id: string | number | null = null,
  ): void => {
    if (res.headersSent) return;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        jsonrpc: '2.0',
        error: { code, message },
        id,
      }),
    );
  };

  const readHttpJsonBody = async (
    req: IncomingMessage,
  ): Promise<{ readonly ok: true; readonly body: unknown } | { readonly ok: false; readonly status: number; readonly code: number; readonly message: string }> => {
    const clHeader = req.headers['content-length'];
    const declaredLen = Number(Array.isArray(clHeader) ? clHeader[0] : clHeader);
    if (Number.isFinite(declaredLen) && declaredLen > HTTP_MAX_BODY_BYTES) {
      return {
        ok: false,
        status: 413,
        code: -32000,
        message: `Payload Too Large: Request body must not exceed ${HTTP_MAX_BODY_BYTES} bytes`,
      };
    }
    const chunks: Buffer[] = [];
    let received = 0;
    for await (const chunk of req) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      received += buf.byteLength;
      if (received > HTTP_MAX_BODY_BYTES) {
        return {
          ok: false,
          status: 413,
          code: -32000,
          message: `Payload Too Large: Request body must not exceed ${HTTP_MAX_BODY_BYTES} bytes`,
        };
      }
      chunks.push(buf);
    }
    const rawText = Buffer.concat(chunks).toString('utf8');
    try {
      return { ok: true, body: JSON.parse(rawText) };
    } catch {
      return {
        ok: false,
        status: 400,
        code: -32700,
        message: 'Parse error: Invalid JSON',
      };
    }
  };

  const shutdown = (): Promise<void> => {
    if (!shutdownPromise) {
      shutdownPromise = (async () => {
        try {
          if (activeHttpServer) {
            const srv = activeHttpServer;
            activeHttpServer = null;
            await new Promise<void>((resolveSrv) => {
              srv.close(() => resolveSrv());
            });
          }
          const sessionClosers = [...httpSessions.values()].map((s) => s.close());
          httpSessions.clear();
          await Promise.allSettled([
            ...sessionClosers,
            server.close(),
            ctx.dispose(),
          ]);
        } finally {
          ctx.reaper.dispose();
          resolveHttpClosed?.();
        }
      })();
    }
    return shutdownPromise;
  };

  ctx.reaper.attachLifecycleHooks({
    watchStdinEof: transportKind === 'stdio',
    onFatalSignal: () => {
      void shutdown().finally(() => {
        process.exit(0);
      });
    },
  });

  if (transportKind === 'http') {
    const validateHost = localhostHostValidation();
    const validateOrigin = localhostOriginValidation();

    const createManagedHttpSession = async (): Promise<{
      readonly server: McpServer;
      readonly transport: NodeStreamableHTTPServerTransport;
      close(): Promise<void>;
    }> => {
      const sessServer = createMcpServerForContext(ctx);
      let sessClosed = false;
      let registeredSid: string | undefined;
      let entry!: {
        readonly server: McpServer;
        readonly transport: NodeStreamableHTTPServerTransport;
        close(): Promise<void>;
      };

      const sessTransport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized: (sid) => {
          registeredSid = sid;
          if (httpSessions.size >= MAX_HTTP_SESSIONS) {
            const oldestKey = httpSessions.keys().next().value;
            if (oldestKey !== undefined && oldestKey !== sid) {
              const oldest = httpSessions.get(oldestKey);
              httpSessions.delete(oldestKey);
              if (oldest) void oldest.close();
            }
          }
          httpSessions.set(sid, entry);
        },
        onsessionclosed: (sid) => {
          httpSessions.delete(sid);
        },
      });

      const closeEntry = async (): Promise<void> => {
        if (sessClosed) return;
        sessClosed = true;
        if (registeredSid) {
          httpSessions.delete(registeredSid);
        }
        await Promise.allSettled([sessTransport.close(), sessServer.close()]);
      };

      entry = {
        server: sessServer,
        transport: sessTransport,
        close: closeEntry,
      };

      sessTransport.onclose = () => {
        void closeEntry();
      };
      sessTransport.onerror = (err) => {
        process.stderr.write(`[gerry-mcp] http session transport error: ${err.message}\n`);
      };
      await sessServer.connect(sessTransport);
      return entry;
    };

    const handleHttpRequest = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      if (!validateHost(req, res)) return;
      if (!validateOrigin(req, res)) return;
      if (shutdownPromise) {
        writeHttpJsonRpcError(res, 503, -32000, 'Server shutting down');
        return;
      }

      const rawSid = req.headers['mcp-session-id'];
      const sessionId =
        typeof rawSid === 'string'
          ? rawSid.trim()
          : Array.isArray(rawSid)
            ? rawSid[0]?.trim()
            : undefined;

      if (sessionId) {
        const existing = httpSessions.get(sessionId);
        if (!existing) {
          writeHttpJsonRpcError(res, 404, -32001, 'Session not found');
          return;
        }
        await existing.transport.handleRequest(req, res);
        return;
      }

      const method = (req.method ?? 'GET').toUpperCase();
      if (method !== 'POST') {
        const reqServer = createMcpServerForContext(ctx);
        const reqTransport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          enableJsonResponse: true,
        });
        const closeTransient = () => {
          void Promise.allSettled([reqTransport.close(), reqServer.close()]);
        };
        res.once('close', closeTransient);
        await reqServer.connect(reqTransport);
        await reqTransport.handleRequest(req, res);
        return;
      }

      const accept = String(req.headers.accept ?? '');
      const contentType = String(req.headers['content-type'] ?? '').toLowerCase();
      const ctEssence = contentType.split(';', 1)[0]?.trim() ?? '';
      if (
        !accept.includes('application/json') ||
        !accept.includes('text/event-stream') ||
        ctEssence !== 'application/json'
      ) {
        const reqServer = createMcpServerForContext(ctx);
        const reqTransport = new NodeStreamableHTTPServerTransport({
          sessionIdGenerator: undefined,
          enableJsonResponse: true,
        });
        res.once('close', () => {
          void Promise.allSettled([reqTransport.close(), reqServer.close()]);
        });
        await reqServer.connect(reqTransport);
        await reqTransport.handleRequest(req, res);
        return;
      }

      const bodyRes = await readHttpJsonBody(req);
      if (!bodyRes.ok) {
        writeHttpJsonRpcError(res, bodyRes.status, bodyRes.code, bodyRes.message);
        return;
      }

      const parsedBody = bodyRes.body;
      const messages = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
      const isInitRequest = messages.some(
        (m) =>
          Boolean(m) &&
          typeof m === 'object' &&
          !Array.isArray(m) &&
          (m as Record<string, unknown>).method === 'initialize',
      );

      if (isInitRequest) {
        const entry = await createManagedHttpSession();
        await entry.transport.handleRequest(req, res, parsedBody);
        return;
      }

      // Stateless per-request handling when client sends non-init POSTs without mcp-session-id
      const reqServer = createMcpServerForContext(ctx);
      const reqTransport = new NodeStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      let reqClosed = false;
      const closePerRequest = () => {
        if (reqClosed) return;
        reqClosed = true;
        void Promise.allSettled([reqTransport.close(), reqServer.close()]);
      };
      reqTransport.onerror = (err) => {
        process.stderr.write(`[gerry-mcp] http stateless transport error: ${err.message}\n`);
      };
      res.once('close', closePerRequest);
      res.once('finish', closePerRequest);
      await reqServer.connect(reqTransport);
      try {
        await reqTransport.handleRequest(req, res, parsedBody);
      } catch (err) {
        closePerRequest();
        throw err;
      }
    };

    const httpServer = createServer((req: IncomingMessage, res: ServerResponse) => {
      void handleHttpRequest(req, res).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        process.stderr.write(`[gerry-mcp] Streamable HTTP request error: ${msg}\n`);
        writeHttpJsonRpcError(res, 500, -32603, 'Internal server error');
      });
    });
    activeHttpServer = httpServer;

    await new Promise<void>((resolveListen, rejectListen) => {
      httpServer.once('error', rejectListen);
      httpServer.listen(opts.port ?? 0, '127.0.0.1', () => resolveListen());
    });

    const addr = httpServer.address();
    const boundPort = addr && typeof addr !== 'string' ? addr.port : (opts.port ?? 0);
    process.stderr.write(`[gerry-mcp] Streamable HTTP listening on http://127.0.0.1:${boundPort}/mcp\n`);

    await new Promise<void>((resolveClosed) => {
      resolveHttpClosed = resolveClosed;
    });
    return 0;
  }

  const transport = new StdioServerTransport(process.stdin, rawStdout, {
    maxBufferSize: STDIO_MAX_BUFFER_BYTES,
  });

  await new Promise<void>((resolveExit, rejectExit) => {
    transport.onclose = () => {
      void shutdown().finally(resolveExit);
    };
    transport.onerror = (err) => {
      process.stderr.write(`[gerry-mcp] stdio transport error: ${err.message}\n`);
    };
    server.connect(transport).catch(rejectExit);
  });

  return 0;
}

export async function runVisualCommand(
  rest: readonly string[],
  deps: { readonly cwd?: string; readonly projectRoot?: string } = {},
): Promise<number> {
  return runParityCliCommand(['visual', ...rest], deps);
}

export async function runLiveCommand(
  rest: readonly string[],
  deps: { readonly cwd?: string; readonly projectRoot?: string } = {},
): Promise<number> {
  const knownSessionOps = new Set(['start', 'status', 'reload', 'stop', 'stop_all']);
  const first = rest[0] ?? 'status';
  if (first === 'inspect') {
    return runParityCliCommand(['live-inspect', ...rest.slice(1)], deps);
  }
  if (knownSessionOps.has(first)) {
    return runParityCliCommand(['live-session', ...rest], deps);
  }
  return runParityCliCommand(['live-control', ...rest], deps);
}

export async function runCliSubcommand(
  cmd: string,
  rest: readonly string[],
  deps: { readonly cwd?: string; readonly projectRoot?: string } = {},
): Promise<number> {
  if (cmd === 'mcp') {
    return startMcpServer(rest, deps);
  }
  if (cmd === 'visual') {
    return runVisualCommand(rest, deps);
  }
  if (cmd === 'live') {
    return runLiveCommand(rest, deps);
  }
  if (cmd === 'cli') {
    return runParityCliCommand(rest, deps);
  }
  if (cmd === 'init') {
    return runInitCommand(rest, deps);
  }
  return runParityCliCommand([cmd, ...rest], deps);
}

export async function runMcpCliBin(
  argv: readonly string[],
  deps: { readonly rawStdout?: Writable; readonly cwd?: string } = {},
): Promise<number> {
  const [first, ...rest] = argv;
  if (first === 'cli') {
    return runParityCliCommand(rest, deps);
  }
  if (first === 'init') {
    return runInitCommand(rest, deps);
  }
  return startMcpServer(argv, deps);
}
