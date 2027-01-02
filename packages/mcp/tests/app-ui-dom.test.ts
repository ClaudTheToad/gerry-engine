// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { JSONRPCMessage } from '@modelcontextprotocol/server';
import { describe, expect, it } from 'vitest';
import { bootInspectorApp, type InspectorTransport } from '../src/app/inspector.js';

const REPO_ROOT = resolve(import.meta.dirname, '../../..');
const SRC_APP_HTML = resolve(REPO_ROOT, 'packages/mcp/src/app/index.html');

describe('MCP App UI Inspector DOM Lifecycle', () => {
  it('gates #btn-push-context by hostCapabilities, preserves proof verdicts across polls, and renders image/audio artifacts', async () => {
    const runWithMockHost = async (opts: { readonly supportUpdateModelContext: boolean }) => {
      const html = readFileSync(SRC_APP_HTML, 'utf8');
      document.open();
      document.write(html);
      document.close();

      const samplePngB64 = Buffer.from('fake-png-bytes').toString('base64');
      const sampleWavB64 = Buffer.from('RIFFdemoWAVE').toString('base64');

      const transport: InspectorTransport = {
        async start() {},
        async close() {},
        async send(rawMsg: JSONRPCMessage) {
          const msg = rawMsg as unknown as {
            id?: number;
            method?: string;
            params?: { name?: string; arguments?: Record<string, unknown> };
          };
          if (msg.id === undefined) return;
          const respond = (result: Record<string, unknown>) => {
            queueMicrotask(() => {
              transport.onmessage?.({
                jsonrpc: '2.0',
                id: msg.id!,
                result,
              } as unknown as JSONRPCMessage);
            });
          };
          if (msg.method === 'ui/initialize') {
            respond({
              protocolVersion: '2026-01-26',
              hostInfo: { name: 'test-host', version: '1.0.0' },
              hostCapabilities: {
                serverTools: {},
                ...(opts.supportUpdateModelContext ? { updateModelContext: {} } : {}),
              },
              hostContext: { theme: 'dark' },
            });
            return;
          }
          if (msg.method === 'tools/call') {
            const toolName = msg.params?.name;
            const args = msg.params?.arguments ?? {};
            if (toolName === 'gerry_app_poll_telemetry') {
              respond({
                content: [{ type: 'text', text: '{}' }],
                structuredContent: {
                  ok: true,
                  summary: {
                    sessionId: 'live-1',
                    mode: 'worker-sab',
                    snapshot: { hostMode: 'worker-sab', backend: 'webgpu', tick: 42 },
                    artifacts: [
                      { artifactId: 'art-png', role: 'capture', mimeType: 'image/png' },
                      { artifactId: 'art-wav', role: 'audio-wav', mimeType: 'audio/wav' },
                    ],
                  },
                },
              });
              return;
            }
            if (toolName === 'gerry_app_control') {
              respond({
                content: [{ type: 'text', text: '{}' }],
                structuredContent: {
                  ok: false,
                  summary: {
                    sessionId: 'live-1',
                    verdict: 'FAIL',
                    reasons: ['Black frame detected', 'shaderErrors=1'],
                    artifacts: [
                      { artifactId: 'art-png', role: 'capture', mimeType: 'image/png' },
                      { artifactId: 'art-wav', role: 'audio-wav', mimeType: 'audio/wav' },
                    ],
                  },
                },
              });
              return;
            }
            if (toolName === 'gerry_app_get_artifact') {
              const id = String(args.artifactId ?? '');
              respond({
                content: [{ type: 'text', text: '{}' }],
                structuredContent: {
                  ok: true,
                  summary:
                    id === 'art-wav'
                      ? { mimeType: 'audio/wav', base64: sampleWavB64, role: 'audio-wav' }
                      : { mimeType: 'image/png', base64: samplePngB64, role: 'capture' },
                },
              });
              return;
            }
          }
          respond({});
        },
      };

      await bootInspectorApp({ transport, doc: document });
      const pushBtn = document.getElementById('btn-push-context') as HTMLButtonElement;
      expect(pushBtn.hidden).toBe(!opts.supportUpdateModelContext);
      expect(pushBtn.disabled).toBe(!opts.supportUpdateModelContext);

      const captureBtn = document.querySelector<HTMLButtonElement>('[data-action="capture"]')!;
      captureBtn.click();
      await new Promise((r) => setTimeout(r, 40));

      expect(document.getElementById('proof-verdict-badge')?.textContent).toBe('FAIL');
      expect(document.getElementById('proof-reasons')?.textContent).toContain('Black frame detected');

      const artButtons = Array.from(
        document.querySelectorAll<HTMLButtonElement>('#artifact-list button'),
      );
      expect(artButtons).toHaveLength(2);
      artButtons[0]!.click();
      await new Promise((r) => setTimeout(r, 25));
      const img = document.querySelector<HTMLImageElement>('#artifact-preview img');
      expect(img?.src).toBe(`data:image/png;base64,${samplePngB64}`);

      artButtons[1]!.click();
      await new Promise((r) => setTimeout(r, 25));
      const audio = document.querySelector<HTMLAudioElement>('#artifact-preview audio');
      expect(audio?.src).toBe(`data:audio/wav;base64,${sampleWavB64}`);
    };

    await runWithMockHost({ supportUpdateModelContext: false });
    await runWithMockHost({ supportUpdateModelContext: true });
  });

  it('surfaces SOTA pipeline diagnostics (pcssActive, ssrActive, hiZActive, occludedInstances, aaModeResolved, taaRenderScale) when telemetry includes them', async () => {
    const html = readFileSync(SRC_APP_HTML, 'utf8');
    document.open();
    document.write(html);
    document.close();

    const transport: InspectorTransport = {
      async start() {},
      async close() {},
      async send(rawMsg: JSONRPCMessage) {
        const msg = rawMsg as unknown as { id?: number; method?: string; params?: { name?: string } };
        if (msg.id === undefined) return;
        const respond = (result: Record<string, unknown>) => {
          queueMicrotask(() => {
            transport.onmessage?.({
              jsonrpc: '2.0',
              id: msg.id!,
              result,
            } as unknown as JSONRPCMessage);
          });
        };
        if (msg.method === 'ui/initialize') {
          respond({
            protocolVersion: '2026-01-26',
            hostInfo: { name: 'test-host', version: '1.0.0' },
            hostCapabilities: { serverTools: {} },
            hostContext: { theme: 'dark' },
          });
          return;
        }
        if (msg.method === 'tools/call' && msg.params?.name === 'gerry_app_poll_telemetry') {
          respond({
            content: [{ type: 'text', text: '{}' }],
            structuredContent: {
              ok: true,
              summary: {
                sessionId: 'live-diag',
                mode: 'worker-sab',
                snapshot: { hostMode: 'worker-sab', backend: 'webgpu', tick: 99 },
                metrics: {
                  drawCalls: 18,
                  frameTimeMs: 4.2,
                  pcssActive: true,
                  ssrActive: true,
                  hiZActive: true,
                  occludedInstances: 142,
                  aaModeResolved: 'taau',
                  taaRenderScale: 0.75,
                },
              },
            },
          });
          return;
        }
        respond({});
      },
    };

    await bootInspectorApp({ transport, doc: document });
    const renderMetricsText = document.getElementById('render-metrics')?.textContent ?? '';
    expect(renderMetricsText).toContain('pcssActive');
    expect(renderMetricsText).toContain('ssrActive');
    expect(renderMetricsText).toContain('hiZActive');
    expect(renderMetricsText).toContain('occludedInstances');
    expect(renderMetricsText).toContain('142');
    expect(renderMetricsText).toContain('aaModeResolved');
    expect(renderMetricsText).toContain('taau');
    expect(renderMetricsText).toContain('taaRenderScale');
    expect(renderMetricsText).toContain('0.75');
  });
});
