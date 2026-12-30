import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from '@modelcontextprotocol/ext-apps/server';
import { ResourceNotFoundError, ResourceTemplate, type McpServer } from '@modelcontextprotocol/server';
import {
  computeTruthManifest,
  diagnoseError,
  loadSchema,
  lookupDocs,
} from '@gerry-engine/cli';
import { APP_INSPECTOR_RESOURCE_URI, GerryMcpContext } from './context.js';
import { resolveSafeArtifactName, resolveSafeArtifactPath } from './security/sandbox.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

function resolveSchemasDir(rootDir: string): string {
  const candidates = [
    resolve(rootDir, 'packages/cli/schemas'),
    resolve(rootDir, 'node_modules/@gerry-engine/cli/schemas'),
    resolve(__dirname, '../../cli/schemas'),
    resolve(__dirname, '../schemas'),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return candidates[0]!;
}

function resolveDocsAgentDir(rootDir: string): string {
  const candidates = [
    resolve(rootDir, 'docs/agent'),
    resolve(rootDir, 'node_modules/@gerry-engine/cli/docs/agent'),
    resolve(__dirname, '../../../docs/agent'),
    resolve(__dirname, '../docs/agent'),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return candidates[0]!;
}

export function registerAllResources(server: McpServer, ctx: GerryMcpContext): void {
  // 1. gerry://truth/manifest
  server.registerResource(
    'truth-manifest',
    'gerry://truth/manifest',
    {
      title: 'Truth Manifest',
      description: '5-way ABI/schema/context/cooker/Wasm truth manifest',
      mimeType: 'application/json',
    },
    async (uri) => {
      const manifest = await computeTruthManifest({
        root: ctx.getPrimaryRoot(),
        runCargo: false,
        fast: true,
      });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(manifest, null, 2),
          },
        ],
      };
    },
  );

  // 2. gerry://docs/index
  server.registerResource(
    'docs-index',
    'gerry://docs/index',
    {
      title: 'Gerry Engine Docs Index',
      description: 'Index of engine docs, schemas, error codes, and recipes',
      mimeType: 'application/json',
    },
    async (uri) => {
      const rootDir = ctx.getPrimaryRoot();
      const schemasDir = resolveSchemasDir(rootDir);
      const schemas = existsSync(schemasDir)
        ? readdirSync(schemasDir).filter((f) => f.endsWith('.json')).sort()
        : [];
      const docsDir = resolveDocsAgentDir(rootDir);
      const recipes = existsSync(docsDir)
        ? readdirSync(docsDir).filter((f) => f.endsWith('.md')).sort()
        : [];
      const payload = {
        rootDir,
        schemas,
        recipes,
        endpoints: [
          'gerry://truth/manifest',
          'gerry://docs/index',
          'gerry://docs/api/{symbol}',
          'gerry://schemas/{name}',
          'gerry://errors/{code}',
          'gerry://recipes/{id}',
          'gerry://sessions/{sessionId}/snapshot',
          'gerry://artifacts/{artifactId}',
          APP_INSPECTOR_RESOURCE_URI,
        ],
      };
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(payload, null, 2),
          },
        ],
      };
    },
  );

  // 3. gerry://docs/api/{symbol}
  server.registerResource(
    'docs-api-symbol',
    new ResourceTemplate('gerry://docs/api/{symbol}', { list: undefined }),
    {
      title: 'API Symbol Reference',
      description: 'Lookup engine API documentation and AST exports for a symbol',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const symbol = String(variables.symbol ?? '').trim();
      const res = lookupDocs(symbol || 'createGame', {
        root: ctx.getPrimaryRoot(),
        includeAst: true,
        limit: 10,
      });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(res, null, 2),
          },
        ],
      };
    },
  );

  // 4. gerry://schemas/{name}
  server.registerResource(
    'schemas-by-name',
    new ResourceTemplate('gerry://schemas/{name}', {
      list: async () => {
        const dir = resolveSchemasDir(ctx.getPrimaryRoot());
        if (!existsSync(dir)) return { resources: [] };
        const files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
        return {
          resources: files.map((f) => ({
            uri: `gerry://schemas/${f}`,
            name: f,
            mimeType: 'application/json',
          })),
        };
      },
    }),
    {
      title: 'Gerry Engine JSON Schema',
      description: 'Read a Gerry Engine JSON schema by name',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const rawName = String(variables.name ?? '').trim();
      const safeName = resolveSafeArtifactName(rawName);
      if (!safeName) {
        throw new ResourceNotFoundError(uri.href, `Invalid schema name '${rawName}'.`);
      }
      const schemasDir = resolveSchemasDir(ctx.getPrimaryRoot());
      const candidate = resolveSafeArtifactPath(schemasDir, safeName);
      if (candidate && existsSync(candidate) && statSync(candidate).isFile()) {
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: 'application/json',
              text: readFileSync(candidate, 'utf8'),
            },
          ],
        };
      }
      try {
        const loaded = loadSchema(safeName);
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: 'application/json',
              text: JSON.stringify(loaded, null, 2),
            },
          ],
        };
      } catch (err) {
        throw new ResourceNotFoundError(
          uri.href,
          err instanceof Error ? err.message : `Schema '${safeName}' not found.`,
        );
      }
    },
  );

  // 5. gerry://errors/{code}
  server.registerResource(
    'errors-by-code',
    new ResourceTemplate('gerry://errors/{code}', { list: undefined }),
    {
      title: 'Gerry Error Diagnosis',
      description: 'Lookup causal error graph entry and fix recipe for a GE_* error code',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const code = String(variables.code ?? '').trim() || 'GE_CLI_ERROR';
      const diag = diagnoseError(code, { root: ctx.getPrimaryRoot() });
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'application/json',
            text: JSON.stringify(diag, null, 2),
          },
        ],
      };
    },
  );

  // 6. gerry://recipes/{id}
  server.registerResource(
    'recipes-by-id',
    new ResourceTemplate('gerry://recipes/{id}', {
      list: async () => ({
        resources: [
          { uri: 'gerry://recipes/2d', name: 'recipe-2d', mimeType: 'text/markdown' },
          { uri: 'gerry://recipes/3d', name: 'recipe-3d', mimeType: 'text/markdown' },
          { uri: 'gerry://recipes/cheatsheet', name: 'api-cheatsheet', mimeType: 'text/markdown' },
          { uri: 'gerry://recipes/errors', name: 'errors', mimeType: 'text/markdown' },
        ],
      }),
    }),
    {
      title: 'Gerry Engine Recipe',
      description: 'Read 2D/3D engine recipes and API guides',
      mimeType: 'text/markdown',
    },
    async (uri, variables) => {
      const id = String(variables.id ?? '').trim().toLowerCase();
      const map: Record<string, string> = {
        '2d': 'recipe-2d.md',
        'recipe-2d': 'recipe-2d.md',
        '3d': 'recipe-3d.md',
        'recipe-3d': 'recipe-3d.md',
        cheatsheet: 'api-cheatsheet.md',
        'api-cheatsheet': 'api-cheatsheet.md',
        errors: 'errors.md',
        'eval-protocol': 'EVAL_PROTOCOL.md',
      };
      const fileName = map[id];
      if (!fileName) {
        throw new ResourceNotFoundError(
          uri.href,
          `Unknown recipe id '${id}'. Expected 2d|3d|cheatsheet|errors|eval-protocol.`,
        );
      }
      const abs = resolve(resolveDocsAgentDir(ctx.getPrimaryRoot()), fileName);
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        throw new ResourceNotFoundError(uri.href, `Recipe file '${fileName}' not found.`);
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: 'text/markdown',
            text: readFileSync(abs, 'utf8'),
          },
        ],
      };
    },
  );

  // 7. gerry://sessions/{sessionId}/snapshot
  server.registerResource(
    'session-snapshot',
    new ResourceTemplate('gerry://sessions/{sessionId}/snapshot', {
      list: async () => ({
        resources: [
          ...ctx.liveManager.list().map((id) => ({
            uri: `gerry://sessions/${id}/snapshot`,
            name: `live:${id}`,
            mimeType: 'application/json',
          })),
          ...ctx.simPool.list().map((id) => ({
            uri: `gerry://sessions/${id}/snapshot`,
            name: `sim:${id}`,
            mimeType: 'application/json',
          })),
        ],
      }),
    }),
    {
      title: 'Session Snapshot',
      description: 'Current snapshot of an active live or headless sim session',
      mimeType: 'application/json',
    },
    async (uri, variables) => {
      const sessionId = String(variables.sessionId ?? '').trim();
      const live = ctx.liveManager.get(sessionId);
      if (live) {
        const snap = await live.snapshot();
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: 'application/json',
              text: JSON.stringify({ kind: 'live', sessionId, snapshot: snap }, null, 2),
            },
          ],
        };
      }
      const sim = ctx.simPool.get(sessionId);
      if (sim) {
        const snap = await sim.snapshot();
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: 'application/json',
              text: JSON.stringify({ kind: 'sim', sessionId, snapshot: snap }, null, 2),
            },
          ],
        };
      }
      throw new ResourceNotFoundError(uri.href, `Session '${sessionId}' not found.`);
    },
  );

  // 8. gerry://artifacts/{artifactId}
  server.registerResource(
    'artifacts-by-id',
    new ResourceTemplate('gerry://artifacts/{artifactId}', {
      list: async () => ({
        resources: ctx.listArtifacts().map((art) => ({
          uri: `gerry://artifacts/${art.id}`,
          name: `${art.id} (${art.role})`,
          mimeType: art.mimeType,
        })),
      }),
    }),
    {
      title: 'Proof Artifact',
      description: 'Read a captured visual/audio proof artifact by ID',
    },
    async (uri, variables) => {
      const artifactId = String(variables.artifactId ?? '').trim();
      const art = ctx.getArtifact(artifactId);
      if (!art) {
        throw new ResourceNotFoundError(uri.href, `Artifact '${artifactId}' not found.`);
      }
      if (art.path && (!existsSync(art.path) || !statSync(art.path).isFile())) {
        throw new ResourceNotFoundError(uri.href, `Artifact '${artifactId}' file no longer exists on disk.`);
      }
      if (art.text !== undefined) {
        return {
          contents: [{ uri: uri.href, mimeType: art.mimeType, text: art.text }],
        };
      }
      if (art.base64 !== undefined) {
        return {
          contents: [{ uri: uri.href, mimeType: art.mimeType, blob: art.base64 }],
        };
      }
      throw new ResourceNotFoundError(uri.href, `Artifact '${artifactId}' has no readable content.`);
    },
  );

  // 9. ui://gerry-engine/inspector.html (MCP App UI Resource)
  registerAppResource(
    server,
    'Gerry Engine Inspector UI',
    APP_INSPECTOR_RESOURCE_URI,
    {
      title: 'Gerry Engine Inspector',
      description: 'Interactive MCP App Inspector for Gerry Engine live/sim proofs and telemetry',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          csp: {},
          prefersBorder: true,
          availableDisplayModes: ['inline'],
        },
      },
    },
    async (uri) => {
      const { html } = ctx.readInspectorHtml();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
            _meta: {
              ui: {
                csp: {},
                prefersBorder: true,
                availableDisplayModes: ['inline'],
              },
            },
          },
        ],
      };
    },
  );
}
