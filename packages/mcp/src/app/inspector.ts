import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  PostMessageTransport,
  type McpUiHostContext,
} from '@modelcontextprotocol/ext-apps/app-with-deps';

interface InspectorSummary {
  sessionId?: string;
  mode?: string;
  url?: string;
  gpu?: string;
  verdict?: string;
  reasons?: string[];
  snapshot?: Record<string, unknown>;
  metrics?: Record<string, unknown>;
  telemetry?: Record<string, unknown>;
  look?: {
    preset?: string;
    post?: { toneMapping?: string; exposure?: number };
    fog?: { mode?: string };
  } | null;
  audioTelemetry?: {
    available?: boolean;
    contextState?: string;
    telemetry?: Record<string, unknown> | null;
    voiceOcclusion?: number;
  } | null;
  audioProof?: {
    verdict?: string;
    telemetry?: Record<string, unknown>;
  } | null;
  queries?: {
    renderBreakdown?: Record<string, unknown> | null;
    entities?: { items?: Array<Record<string, unknown>>; entities?: Array<Record<string, unknown>> } | null;
  };
  artifacts?: Array<{ id?: string; artifactId?: string; role?: string; mimeType?: string; path?: string }>;
  activeLiveSessions?: string[];
}

const DEFAULT_HOST_CAPABILITIES = undefined;

export type InspectorTransport = Parameters<App['connect']>[0];

function applyThemeAndStyles(ctx?: McpUiHostContext): void {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }
}

function extractSummary(result: { structuredContent?: unknown; content?: Array<{ type: string; text?: string }> }): InspectorSummary | null {
  const sc = result.structuredContent as { summary?: InspectorSummary } | undefined;
  if (sc?.summary) return sc.summary;
  const textBlock = result.content?.find((c) => c.type === 'text' && typeof c.text === 'string');
  if (textBlock?.text) {
    try {
      const parsed = JSON.parse(textBlock.text) as { summary?: InspectorSummary };
      return parsed.summary ?? null;
    } catch {
      return null;
    }
  }
  return null;
}

export async function bootInspectorApp(
  options: { readonly transport?: InspectorTransport; readonly doc?: Document } = {},
): Promise<App> {
  const doc = options.doc ?? document;
  const state: {
    latestSummary: InspectorSummary | null;
    selectedSessionId: string;
    lastProof: { verdict: string; reasons: string[] } | null;
  } = {
    latestSummary: null,
    selectedSessionId: '',
    lastProof: null,
  };

  const app = new App(
    { name: 'gerry-engine-inspector', version: '0.6.5' },
    {},
    { autoResize: typeof ResizeObserver !== 'undefined' },
  );

  function el<T extends HTMLElement>(id: string): T {
    return doc.getElementById(id) as T;
  }

  function renderKvList(container: HTMLElement, entries: ReadonlyArray<readonly [string, unknown]>): void {
    container.replaceChildren();
    for (const [label, value] of entries) {
      const wrap = doc.createElement('div');
      wrap.className = 'ge-kv-item';
      const dt = doc.createElement('dt');
      dt.textContent = label;
      const dd = doc.createElement('dd');
      dd.textContent = value === undefined || value === null ? '-' : String(value);
      wrap.append(dt, dd);
      container.append(wrap);
    }
  }

  function setBadge(target: HTMLElement, label: string, tone: 'ok' | 'warn' | 'err' | ''): void {
    target.textContent = label;
    target.className = tone ? `ge-badge ${tone}` : 'ge-badge';
  }

  function updateHostCapabilitiesUi(): void {
    const pushBtn = el<HTMLButtonElement>('btn-push-context');
    if (!pushBtn) return;
    const caps = app.getHostCapabilities() ?? DEFAULT_HOST_CAPABILITIES;
    const supported = Boolean(caps?.updateModelContext);
    pushBtn.hidden = !supported;
    pushBtn.disabled = !supported;
  }

  function renderSummary(summary: InspectorSummary | null): void {
    state.latestSummary = summary;
    if (!summary) return;

    if (summary.sessionId) {
      state.selectedSessionId = summary.sessionId;
    }
    if (typeof summary.verdict === 'string') {
      state.lastProof = {
        verdict: summary.verdict,
        reasons: Array.isArray(summary.reasons) ? [...summary.reasons] : [],
      };
    }

    const snap = (summary.snapshot ?? {}) as Record<string, unknown>;
    const metrics = (summary.metrics ?? {}) as Record<string, unknown>;
    const rb = (summary.queries?.renderBreakdown ?? {}) as Record<string, unknown>;
    const tel = (summary.telemetry ?? {}) as Record<string, unknown>;
    const look = (summary.look ?? snap.look ?? null) as InspectorSummary['look'];
    const rbIndirect = (rb.indirectCull ?? null) as Record<string, unknown> | null;

    const pcssActive = metrics.pcssActive ?? tel.pcssActive ?? rb.pcssActive;
    const ssrActive = metrics.ssrActive ?? tel.ssrActive ?? rb.ssrActive;
    const ssilvbActive = metrics.ssilvbActive ?? tel.ssilvbActive ?? rb.ssilvbActive;
    const sh9EffectiveIntensity =
      metrics.sh9EffectiveIntensity ?? tel.sh9EffectiveIntensity ?? rb.sh9EffectiveIntensity;
    const hiZActive = metrics.hiZActive ?? tel.hiZActive ?? rb.hiZActive;
    const occludedInstances =
      metrics.occludedInstances ??
      tel.occludedInstances ??
      rb.occludedInstances ??
      rbIndirect?.occludedInstances;
    const aaModeResolved = metrics.aaModeResolved ?? tel.aaModeResolved ?? rb.aaModeResolved;
    const taaRenderScale = metrics.taaRenderScale ?? tel.taaRenderScale ?? rb.taaRenderScale;

    renderKvList(el('render-metrics'), [
      ['hostMode', snap.hostMode ?? tel.hostMode ?? summary.mode],
      ['backend', snap.backend ?? tel.backend],
      ['simdTier', snap.simdTier],
      ['drawCalls', metrics.drawCalls ?? tel.drawCalls ?? rb.drawCalls],
      ['visibleInstances', rb.visibleInstances ?? tel.visibleInstances],
      ['activeBuckets', rb.activeBuckets ?? tel.activeBuckets],
      ['frameTimeMs', metrics.frameTimeMs ?? tel.frameTimeMs],
      ['tick', snap.tick],
      ...(pcssActive !== undefined ? [['pcssActive', pcssActive] as const] : []),
      ...(ssrActive !== undefined ? [['ssrActive', ssrActive] as const] : []),
      ...(ssilvbActive !== undefined ? [['ssilvbActive', ssilvbActive] as const] : []),
      ...(sh9EffectiveIntensity !== undefined
        ? [
            [
              'sh9EffectiveIntensity',
              typeof sh9EffectiveIntensity === 'number'
                ? Number(sh9EffectiveIntensity.toFixed(3))
                : sh9EffectiveIntensity,
            ] as const,
          ]
        : []),
      ...(hiZActive !== undefined ? [['hiZActive', hiZActive] as const] : []),
      ...(occludedInstances !== undefined
        ? [['occludedInstances', occludedInstances] as const]
        : []),
      ...(aaModeResolved !== undefined ? [['aaModeResolved', aaModeResolved] as const] : []),
      ...(taaRenderScale !== undefined
        ? [
            [
              'taaRenderScale',
              typeof taaRenderScale === 'number'
                ? Number(taaRenderScale.toFixed(2))
                : taaRenderScale,
            ] as const,
          ]
        : []),
      ...(look
        ? [
            ['lookPreset', look.preset ?? 'custom'] as const,
            ['toneMapping', look.post?.toneMapping] as const,
          ]
        : []),
    ]);

    const audio = summary.audioTelemetry;
    const audioTel = (audio?.telemetry ?? summary.audioProof?.telemetry ?? {}) as Record<string, unknown>;
    renderKvList(el('audio-metrics'), [
      ['available', audio?.available ?? audioTel.available],
      ['contextState', audio?.contextState ?? audioTel.contextState],
      ['activeVoices', audioTel.activeVoices],
      ['underruns', audioTel.underrunCount ?? audioTel.underruns],
      ['droppedPackets', audioTel.droppedPackets],
      ['peakL / peakR', `${Number(audioTel.peakL ?? 0).toFixed(3)} / ${Number(audioTel.peakR ?? 0).toFixed(3)}`],
      ['voiceOcclusion', audio?.voiceOcclusion ?? audioTel.voiceOcclusion],
      ['audioVerdict', summary.audioProof?.verdict ?? '-'],
    ]);

    const verdict =
      typeof summary.verdict === 'string'
        ? summary.verdict
        : (state.lastProof?.verdict ?? (summary.mode === 'aux_pane' ? 'AUX_PANE' : 'LIVE'));
    const reasons =
      typeof summary.verdict === 'string'
        ? (Array.isArray(summary.reasons) ? summary.reasons : [])
        : (state.lastProof?.reasons ?? []);
    const tone =
      verdict === 'PASS' ? 'ok' : verdict === 'FAIL' ? 'err' : verdict === 'INSUFFICIENT_EVIDENCE' ? 'warn' : '';
    setBadge(el('proof-verdict-badge'), verdict, tone);

    const reasonsEl = el('proof-reasons');
    reasonsEl.textContent =
      reasons.length > 0
        ? reasons.join(' | ')
        : 'No active visual/audio gate failures.';

    const artList = el('artifact-list');
    artList.replaceChildren();
    const artifacts = summary.artifacts ?? [];
    for (const art of artifacts) {
      const id = art.artifactId ?? art.id;
      if (!id) continue;
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'ge-btn';
      btn.textContent = `${art.role ?? 'artifact'} (${id})`;
      btn.addEventListener('click', () => void loadArtifact(id));
      artList.append(btn);
    }

    const tbody = el('entity-tbody');
    tbody.replaceChildren();
    const entityRows =
      summary.queries?.entities?.items ??
      summary.queries?.entities?.entities ??
      [];
    for (const row of entityRows.slice(0, 40)) {
      const tr = doc.createElement('tr');
      const idTd = doc.createElement('td');
      idTd.textContent = String(row.id ?? row.entity ?? '-');
      const kindTd = doc.createElement('td');
      kindTd.textContent = String(row.kind ?? row.shape ?? '-');
      const posTd = doc.createElement('td');
      const pos = Array.isArray(row.position)
        ? row.position.map((n) => Number(n).toFixed(2)).join(', ')
        : `${Number(row.x ?? 0).toFixed(2)}, ${Number(row.y ?? 0).toFixed(2)}, ${Number(row.z ?? 0).toFixed(2)}`;
      posTd.textContent = pos;
      const infoTd = doc.createElement('td');
      infoTd.textContent = String(row.tags ?? row.state ?? '');
      tr.append(idTd, kindTd, posTd, infoTd);
      tbody.append(tr);
    }

    const sessionSelect = el<HTMLSelectElement>('session-select');
    const sessions = new Set<string>(summary.activeLiveSessions ?? []);
    if (summary.sessionId) sessions.add(summary.sessionId);
    sessionSelect.replaceChildren();
    if (sessions.size === 0) {
      const opt = doc.createElement('option');
      opt.value = '';
      opt.textContent = '(no active session)';
      sessionSelect.append(opt);
    } else {
      for (const sid of sessions) {
        const opt = doc.createElement('option');
        opt.value = sid;
        opt.textContent = sid;
        opt.selected = sid === state.selectedSessionId;
        sessionSelect.append(opt);
      }
    }
  }

  async function loadArtifact(artifactId: string): Promise<void> {
    el('status-line').textContent = `Loading artifact ${artifactId}...`;
    try {
      const res = await app.callServerTool({
        name: 'gerry_app_get_artifact',
        arguments: { artifactId },
      });
      const sc = res.structuredContent as {
        summary?: { mimeType?: string; base64?: string; text?: string; role?: string };
      } | undefined;
      const art =
        sc?.summary ??
        (extractSummary(res) as { mimeType?: string; base64?: string; text?: string; role?: string } | null);
      const preview = el('artifact-preview');
      preview.replaceChildren();
      if (art?.mimeType?.startsWith('image/') && art.base64) {
        const img = doc.createElement('img');
        img.alt = art.role ?? artifactId;
        img.src = `data:${art.mimeType};base64,${art.base64}`;
        preview.append(img);
      } else if (art?.mimeType?.startsWith('audio/') && art.base64) {
        const audioEl = doc.createElement('audio');
        audioEl.controls = true;
        audioEl.src = `data:${art.mimeType};base64,${art.base64}`;
        preview.append(audioEl);
      } else if (art?.text) {
        const pre = doc.createElement('pre');
        pre.textContent = art.text.slice(0, 4000);
        preview.append(pre);
      }
      el('status-line').textContent = `Loaded artifact ${artifactId}`;
    } catch (err) {
      el('status-line').textContent = `Artifact load failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  async function pollTelemetry(): Promise<void> {
    el('status-line').textContent = 'Polling telemetry...';
    try {
      const res = await app.callServerTool({
        name: 'gerry_app_poll_telemetry',
        arguments: state.selectedSessionId ? { sessionId: state.selectedSessionId } : {},
      });
      const summary = extractSummary(res);
      renderSummary(summary);
      el('status-line').textContent = `Updated at ${new Date().toLocaleTimeString()}`;
    } catch (err) {
      el('status-line').textContent = `Poll error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  async function sendControl(action: string, extra: Record<string, unknown> = {}): Promise<void> {
    el('status-line').textContent = `Running ${action}...`;
    try {
      if (action === 'stop') {
        state.lastProof = null;
      }
      const res = await app.callServerTool({
        name: 'gerry_app_control',
        arguments: {
          action,
          ...(state.selectedSessionId ? { sessionId: state.selectedSessionId } : {}),
          ...extra,
        },
      });
      const summary = extractSummary(res);
      if (summary) {
        renderSummary(summary);
      }
      await pollTelemetry();
    } catch (err) {
      el('status-line').textContent = `Control error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  async function pushModelContext(): Promise<void> {
    if (!state.latestSummary || !app.getHostCapabilities()?.updateModelContext) return;
    try {
      await app.updateModelContext({
        content: [
          {
            type: 'text',
            text: `Gerry Inspector snapshot (${state.selectedSessionId || 'aux'}): ${JSON.stringify(state.latestSummary).slice(0, 3000)}`,
          },
        ],
      });
      el('status-line').textContent = 'Pushed telemetry to model context';
    } catch (err) {
      el('status-line').textContent = `Model context update failed: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  el('btn-refresh').addEventListener('click', () => void pollTelemetry());
  el('btn-push-context').addEventListener('click', () => void pushModelContext());
  el('session-select').addEventListener('change', (ev) => {
    state.selectedSessionId = (ev.target as HTMLSelectElement).value;
    state.lastProof = null;
    void pollTelemetry();
  });
  el('debug-mode-select').addEventListener('change', (ev) => {
    const mode = (ev.target as HTMLSelectElement).value;
    void sendControl('set_debug', { mode });
  });
  el('bus-gain-slider').addEventListener('change', (ev) => {
    const gain = Number((ev.target as HTMLInputElement).value);
    void sendControl('set_bus_gain', { busId: 0, gain });
  });
  doc.querySelectorAll<HTMLButtonElement>('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.action;
      if (action) void sendControl(action);
    });
  });

  app.ontoolinput = () => {
    el('status-line').textContent = 'Receiving tool input...';
  };
  app.ontoolresult = (result) => {
    const summary = extractSummary(result);
    renderSummary(summary);
  };
  app.onhostcontextchanged = (ctx) => {
    applyThemeAndStyles(ctx);
    updateHostCapabilitiesUi();
  };
  app.onteardown = async () => ({});

  try {
    await app.connect(options.transport ?? new PostMessageTransport(window.parent, window.parent));
    applyThemeAndStyles(app.getHostContext());
    updateHostCapabilitiesUi();
    setBadge(el('connection-badge'), 'Connected', 'ok');
    await pollTelemetry();
  } catch {
    updateHostCapabilitiesUi();
    setBadge(el('connection-badge'), 'Standalone', 'warn');
  }
  return app;
}

if (typeof window !== 'undefined' && typeof document !== 'undefined' && document.getElementById('app')) {
  void bootInspectorApp();
}
