import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { atomicWriteFileSync } from '../session/reaper.js';
import {
  isPathWithinRoot,
  resolveCanonicalPath,
  resolveSafeArtifactPath,
  WorkspaceRootRegistry,
} from '../security/sandbox.js';
import {
  Compositor,
  type ContactSheetTile,
  type FrameDiffReport,
  type FrameQualityReport,
} from './compositor.js';
import type { LiveSessionHandle, VisualDebugMode } from './live-session.js';

export type VisualProofVerdict = 'PASS' | 'FAIL' | 'INSUFFICIENT_EVIDENCE';
export type VisualFidelityTier = 'hardware-webgpu' | 'software-webgl2' | 'headless-sim-only';
export type CameraStagingMode = 'active' | 'orbit6' | 'autoFrame' | 'topDown2d';

export interface VisualTargetBounds {
  readonly min: readonly [number, number, number];
  readonly max: readonly [number, number, number];
}

export interface VisualProofCommonOptions {
  readonly dataDir?: string;
  readonly artifactDir?: string;
  readonly prefix?: string;
  readonly inlineImage?: boolean;
  readonly cameraMode?: CameraStagingMode;
  readonly targetBounds?: VisualTargetBounds;
  readonly targetPoint?: readonly [number, number, number];
  readonly cameraDistance?: number;
  readonly debugMode?: VisualDebugMode;
  readonly debugOptions?: Record<string, unknown>;
  readonly hideHud?: boolean;
  readonly settleTicks?: number;
  readonly requireHardwareWebGpu?: boolean;
  readonly allowFlatFrame?: boolean;
  readonly allowEmptyScene?: boolean;
  readonly minScreenCoverage?: number;
}

export interface VisualProofBundle {
  readonly schema: 'gerry.visual-proof/1';
  readonly operation: 'capture' | 'filmstrip' | 'diff' | 'prove';
  readonly verdict: VisualProofVerdict;
  readonly fidelityTier: VisualFidelityTier;
  readonly backend: string;
  readonly hostMode: string;
  readonly cameraMode: CameraStagingMode;
  readonly debugMode: VisualDebugMode;
  readonly debugSupported: boolean;
  readonly debugUnsupportedReason?: string;
  readonly reasons: readonly string[];
  readonly artifacts: ReadonlyArray<{
    readonly role: string;
    readonly path: string;
    readonly sha256: string;
    readonly bytes: number;
    readonly width?: number;
    readonly height?: number;
  }>;
  readonly quality: FrameQualityReport | null;
  readonly filmstripQualities?: readonly FrameQualityReport[];
  readonly diff?: {
    readonly ssim: number;
    readonly mae: number;
    readonly rmse: number;
    readonly changedPixels: number;
    readonly changedFraction: number;
    readonly changedBbox: FrameDiffReport['changedBbox'];
  };
  readonly counterfactualDelta?: {
    readonly changed: boolean;
    readonly ssim: number;
    readonly changedFraction: number;
    readonly stateHashBefore: string;
    readonly stateHashAfter: string;
    readonly stateHashChanged: boolean;
    readonly drawCallsBefore: number;
    readonly drawCallsAfter: number;
    readonly summary: string;
  };
  readonly telemetry: {
    readonly drawCalls: number;
    readonly visibleInstances: number;
    readonly activeBuckets: number;
    readonly frameTimeMs: number;
    readonly stateHash: string;
    readonly deviceLost: boolean;
    readonly shaderErrors: number;
    readonly consoleErrors: number;
    readonly pageErrors: number;
    readonly cspViolations: number;
    readonly screenCoverage?: number;
  };
  readonly mobileHudCheck?: {
    readonly viewport: { readonly width: number; readonly height: number };
    readonly elementsChecked: number;
    readonly clippedElements: readonly string[];
    readonly overlappingPairs: readonly string[];
    readonly touchControlsPresent: boolean;
    readonly passed: boolean;
  };
  readonly inlineImageBase64?: string;
}

function sha256Hex(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

function resolveArtifactDir(
  workspaceDir: string,
  sandbox: WorkspaceRootRegistry | undefined,
  explicitDir?: string,
  dataDir?: string,
): string {
  let base: string;
  if (explicitDir) {
    const allowedDataVisualRoot = dataDir ? resolve(dataDir, 'visual-proof') : null;
    if (
      allowedDataVisualRoot &&
      isAbsolute(explicitDir) &&
      isPathWithinRoot(explicitDir, allowedDataVisualRoot)
    ) {
      base = resolveCanonicalPath(explicitDir);
    } else if (sandbox) {
      base = sandbox.resolvePath(explicitDir, { baseDir: workspaceDir, label: 'artifactDir' });
    } else {
      base = resolve(workspaceDir, explicitDir);
    }
  } else if (dataDir) {
    base = resolve(dataDir, 'visual-proof');
  } else {
    base = resolve(workspaceDir, '.gerry', 'mcp-data', 'visual-proof');
  }
  mkdirSync(base, { recursive: true });
  return base;
}

async function snapshotRuntimeToggleState(
  session: LiveSessionHandle,
): Promise<{ readonly paused?: boolean; readonly hudEnabled?: boolean }> {
  try {
    const snap = await session.snapshot();
    return {
      ...(typeof snap.paused === 'boolean' ? { paused: snap.paused } : {}),
      ...(typeof snap.hudEnabled === 'boolean' ? { hudEnabled: snap.hudEnabled } : {}),
    };
  } catch {
    return {};
  }
}

function saveArtifact(
  dir: string,
  fileName: string,
  bytes: Uint8Array,
  role: string,
  dims?: { width: number; height: number },
): VisualProofBundle['artifacts'][number] {
  const abs = resolveSafeArtifactPath(dir, fileName);
  if (!abs) {
    throw new Error(`Unsafe visual proof artifact filename '${fileName}'.`);
  }
  atomicWriteFileSync(abs, bytes);
  return {
    role,
    path: abs.replace(/\\/g, '/'),
    sha256: sha256Hex(bytes),
    bytes: bytes.byteLength,
    ...(dims ? { width: dims.width, height: dims.height } : {}),
  };
}

export function determineFidelityTier(
  backend: string,
  gpuProfile: 'hardware' | 'software',
): VisualFidelityTier {
  const lower = String(backend).toLowerCase();
  if (lower.includes('webgpu') && gpuProfile === 'hardware') {
    return 'hardware-webgpu';
  }
  if (lower === 'unknown' || lower.length === 0) {
    return gpuProfile === 'software' ? 'software-webgl2' : 'headless-sim-only';
  }
  if (lower.includes('webgl') || gpuProfile === 'software') {
    return 'software-webgl2';
  }
  if (lower === 'headless' || lower === 'headless-sim' || lower === 'headless-sim-only') {
    return 'headless-sim-only';
  }
  return 'software-webgl2';
}

function computeCenterAndRadius(
  bounds?: VisualTargetBounds,
  point?: readonly [number, number, number],
): { center: [number, number, number]; radius: number } {
  if (bounds) {
    const cx = (bounds.min[0] + bounds.max[0]) * 0.5;
    const cy = (bounds.min[1] + bounds.max[1]) * 0.5;
    const cz = (bounds.min[2] + bounds.max[2]) * 0.5;
    const dx = bounds.max[0] - bounds.min[0];
    const dy = bounds.max[1] - bounds.min[1];
    const dz = bounds.max[2] - bounds.min[2];
    const radius = Math.max(1.0, Math.hypot(dx, dy, dz) * 0.5);
    return { center: [cx, cy, cz], radius };
  }
  if (point) {
    return { center: [point[0], point[1], point[2]], radius: 2.5 };
  }
  return { center: [0, 1.2, 0], radius: 4.0 };
}

/**
 * Raycast anti-wall camera placement: casts a physics ray from `target` toward `desiredPos`
 * and pulls the camera inward if solid geometry obstructs the line of sight.
 */
async function resolveAntiWallCameraPose(
  session: LiveSessionHandle,
  target: readonly [number, number, number],
  desiredPos: readonly [number, number, number],
): Promise<[number, number, number]> {
  const dx = desiredPos[0] - target[0];
  const dy = desiredPos[1] - target[1];
  const dz = desiredPos[2] - target[2];
  const dist = Math.hypot(dx, dy, dz);
  if (dist <= 0.1) {
    return [desiredPos[0], desiredPos[1], desiredPos[2]];
  }
  const dir: [number, number, number] = [dx / dist, dy / dist, dz / dist];

  try {
    const res = await session.queryPhysics({
      kind: 'rayClosest',
      origin: [target[0], target[1], target[2]],
      dirOrExtents: dir,
      maxToi: dist,
    });
    const hits = Array.isArray(res.hits) ? (res.hits as Array<{ toi?: number; isStatic?: boolean }>) : [];
    const hit = hits.find((h) => typeof h.toi === 'number' && h.toi > 0.2 && h.toi < dist - 0.15);
    if (hit && typeof hit.toi === 'number') {
      const safeToi = Math.max(0.4, hit.toi - 0.35);
      return [
        target[0] + dir[0] * safeToi,
        target[1] + dir[1] * safeToi,
        target[2] + dir[2] * safeToi,
      ];
    }
  } catch {
    // physics query unavailable on runtime; keep desired position
  }
  return [desiredPos[0], desiredPos[1], desiredPos[2]];
}

async function applyCameraRig(
  session: LiveSessionHandle,
  mode: CameraStagingMode,
  options: VisualProofCommonOptions,
): Promise<() => Promise<void>> {
  const { center, radius } = computeCenterAndRadius(options.targetBounds, options.targetPoint);
  const dist = options.cameraDistance ?? Math.max(3.5, radius * 2.4);

  if (mode === 'active') {
    return async () => {};
  }

  if (mode === 'topDown2d') {
    await session.setCameraProjection('orthographic', { orthoHalfHeight: Math.max(6, radius * 1.6) });
    await session.setCameraPose([center[0], center[1] + dist * 2.2, center[2] + 0.01], center);
    return async () => {
      await session.setCameraProjection('perspective');
      await session.setCameraPose(null);
    };
  }

  if (mode === 'autoFrame') {
    const desired: [number, number, number] = [
      center[0] + dist * 0.72,
      center[1] + dist * 0.45,
      center[2] + dist * 0.72,
    ];
    const safePos = await resolveAntiWallCameraPose(session, center, desired);
    await session.setCameraPose(safePos, center);
    return async () => {
      await session.setCameraPose(null);
    };
  }

  // orbit6 sets per-angle poses in capture loop
  return async () => {
    await session.setCameraPose(null);
  };
}

async function collectSessionTelemetry(session: LiveSessionHandle): Promise<{
  readonly backend: string;
  readonly hostMode: string;
  readonly drawCalls: number;
  readonly visibleInstances: number;
  readonly activeBuckets: number;
  readonly frameTimeMs: number;
  readonly stateHash: string;
  readonly deviceLost: boolean;
  readonly shaderErrors: number;
  readonly consoleErrors: number;
  readonly pageErrors: number;
  readonly cspViolations: number;
}> {
  const [snap, metrics, stateHash, buffers, rb] = await Promise.all([
    session.snapshot(),
    session.requestMetrics().catch((): Record<string, unknown> => ({})),
    session.requestWorldStateHash().catch(() => '0x0000000000000000'),
    session.getBuffers(),
    session
      .inspect<Record<string, unknown>>({ type: 'renderBreakdown' })
      .catch((): Record<string, unknown> => ({})),
  ]);

  const snapMetrics = (snap.metrics ?? {}) as Record<string, unknown>;
  return {
    backend: String(snap.backend ?? 'unknown'),
    hostMode: String(snap.hostMode ?? 'unknown'),
    drawCalls: Number(metrics.drawCalls ?? snapMetrics.drawCalls ?? 0),
    visibleInstances: Number(rb.visibleInstances ?? snapMetrics.visibleInstances ?? 0),
    activeBuckets: Number(rb.activeBuckets ?? snapMetrics.activeBuckets ?? 0),
    frameTimeMs: Number(metrics.frameTimeMs ?? snapMetrics.frameTimeMs ?? 0),
    stateHash: String(stateHash),
    deviceLost: Boolean(rb.deviceLost),
    shaderErrors: Number(rb.shaderErrors ?? 0),
    consoleErrors: buffers.consoleErrors.length,
    pageErrors: buffers.pageErrors.length,
    cspViolations: buffers.cspViolations.length,
  };
}

function evaluateVerdict(params: {
  readonly fidelityTier: VisualFidelityTier;
  readonly requireHardwareWebGpu?: boolean;
  readonly allowEmptyScene?: boolean;
  readonly debugSupported: boolean;
  readonly debugUnsupportedReason?: string;
  readonly telemetry: Awaited<ReturnType<typeof collectSessionTelemetry>>;
  readonly qualities: readonly FrameQualityReport[];
  readonly mobilePassed?: boolean;
  readonly extraFailReasons?: readonly string[];
}): { readonly verdict: VisualProofVerdict; readonly reasons: string[] } {
  const failReasons: string[] = [...(params.extraFailReasons ?? [])];
  const insufficientReasons: string[] = [];

  if (params.telemetry.deviceLost) {
    failReasons.push('WebGPU deviceLost === true');
  }
  if (params.telemetry.shaderErrors > 0) {
    failReasons.push(`GPU shaderErrors=${params.telemetry.shaderErrors}`);
  }
  if (params.telemetry.consoleErrors > 0) {
    failReasons.push(`consoleErrors=${params.telemetry.consoleErrors}`);
  }
  if (params.telemetry.pageErrors > 0) {
    failReasons.push(`pageErrors=${params.telemetry.pageErrors}`);
  }
  if (params.telemetry.cspViolations > 0) {
    failReasons.push(`cspViolations=${params.telemetry.cspViolations}`);
  }
  for (let i = 0; i < params.qualities.length; i++) {
    const q = params.qualities[i]!;
    if (!q.passed) {
      failReasons.push(`frame[${i}] pixel gate failed: ${q.issues.join(', ')}`);
    }
  }
  if (params.mobilePassed === false) {
    failReasons.push('Mobile 390x844 HUD/touch layout overlap or clipping detected');
  }

  if (!params.debugSupported) {
    insufficientReasons.push(
      params.debugUnsupportedReason ?? 'Requested visual debug pass is unsupported on active backend',
    );
  }
  if (params.requireHardwareWebGpu && params.fidelityTier !== 'hardware-webgpu') {
    insufficientReasons.push(
      `Expected hardware-webgpu fidelity tier, got '${params.fidelityTier}'`,
    );
  }
  if (
    !params.allowEmptyScene &&
    params.telemetry.activeBuckets === 0 &&
    params.telemetry.visibleInstances === 0
  ) {
    insufficientReasons.push('Scene rendered 0 activeBuckets and 0 visibleInstances');
  }

  if (failReasons.length > 0) {
    return { verdict: 'FAIL', reasons: [...failReasons, ...insufficientReasons] };
  }
  if (insufficientReasons.length > 0) {
    return { verdict: 'INSUFFICIENT_EVIDENCE', reasons: insufficientReasons };
  }
  return { verdict: 'PASS', reasons: [] };
}

/**
 * Captures a single deterministic frame (with optional camera staging + debug pass),
 * verifies pixel & runtime telemetry gates, and emits `gerry.visual-proof/1`.
 */
export async function captureVisualProof(
  session: LiveSessionHandle,
  options: VisualProofCommonOptions = {},
  deps: { readonly sandbox?: WorkspaceRootRegistry; readonly compositor?: Compositor } = {},
): Promise<VisualProofBundle> {
  const cameraMode: CameraStagingMode = options.cameraMode ?? 'active';
  const debugMode: VisualDebugMode = options.debugMode ?? 'pbr';
  const artifactDir = resolveArtifactDir(
    session.workspaceDir,
    deps.sandbox,
    options.artifactDir,
    options.dataDir,
  );
  const prefix = options.prefix ?? `capture-${Date.now().toString(36)}`;
  const compositor =
    deps.compositor ?? new Compositor({ getHelperPage: () => session.getCompositorHelperPage() });

  await session.ensureHealthy();
  const initialState = await snapshotRuntimeToggleState(session);
  if (options.hideHud) {
    await session.setOverlaysVisible({ hud: false });
  }
  const capRes = await session.setVisualDebugMode(debugMode, options.debugOptions);
  const restoreCam = await applyCameraRig(session, cameraMode, options);

  try {
    if (options.settleTicks && options.settleTicks > 0) {
      await session.stepTicks(options.settleTicks);
    }

    const artifacts: Array<VisualProofBundle['artifacts'][number]> = [];
    const qualities: FrameQualityReport[] = [];
    let primaryPng: Buffer;

    if (cameraMode === 'orbit6') {
      const { center, radius } = computeCenterAndRadius(options.targetBounds, options.targetPoint);
      const dist = options.cameraDistance ?? Math.max(3.5, radius * 2.4);
      const views: ReadonlyArray<{ label: string; pos: [number, number, number] }> = [
        { label: 'front+Z', pos: [center[0], center[1] + dist * 0.25, center[2] + dist] },
        { label: 'back-Z', pos: [center[0], center[1] + dist * 0.25, center[2] - dist] },
        { label: 'right+X', pos: [center[0] + dist, center[1] + dist * 0.25, center[2]] },
        { label: 'left-X', pos: [center[0] - dist, center[1] + dist * 0.25, center[2]] },
        { label: 'top+Y', pos: [center[0], center[1] + dist * 1.4, center[2] + 0.05] },
        { label: 'iso', pos: [center[0] + dist * 0.72, center[1] + dist * 0.55, center[2] + dist * 0.72] },
      ];
      const tiles: ContactSheetTile[] = [];
      for (const v of views) {
        const safePos = await resolveAntiWallCameraPose(session, center, v.pos);
        await session.setCameraPose(safePos, center);
        const png = await session.captureScreenshot({ flushGpu: true });
        const q = await compositor.analyzePng(png, { allowFlat: options.allowFlatFrame });
        qualities.push(q);
        tiles.push({ png, label: v.label, telemetryLine: `luma=${q.meanLuma.toFixed(0)}` });
      }
      const sheet = await compositor.buildContactSheet(tiles, {
        columns: 3,
        headerText: `ORBIT6 | MODE=${debugMode}`,
      });
      primaryPng = sheet.png;
      artifacts.push(
        saveArtifact(artifactDir, `${prefix}-orbit6.png`, primaryPng, 'orbit6-contact-sheet', {
          width: sheet.width,
          height: sheet.height,
        }),
      );
    } else {
      primaryPng = await session.captureScreenshot({ flushGpu: true });
      const q = await compositor.analyzePng(primaryPng, { allowFlat: options.allowFlatFrame });
      qualities.push(q);
      artifacts.push(
        saveArtifact(artifactDir, `${prefix}.png`, primaryPng, 'capture', {
          width: q.width,
          height: q.height,
        }),
      );
    }

    let screenCoverage: number | undefined;
    const extraFailReasons: string[] = [];
    if (options.targetBounds) {
      const proj = await session.projectWorldAabb(options.targetBounds.min, options.targetBounds.max);
      if (proj.inFrustum) {
        const w = Math.max(0, Math.min(1, proj.ndcMax[0]) - Math.max(-1, proj.ndcMin[0])) * 0.5;
        const h = Math.max(0, Math.min(1, proj.ndcMax[1]) - Math.max(-1, proj.ndcMin[1])) * 0.5;
        screenCoverage = Number((w * h).toFixed(4));
      } else {
        screenCoverage = 0;
      }
      if (options.minScreenCoverage !== undefined && screenCoverage < options.minScreenCoverage) {
        extraFailReasons.push(
          `Target screenCoverage=${screenCoverage} < minScreenCoverage=${options.minScreenCoverage}`,
        );
      }
    }

    const telemetry = await collectSessionTelemetry(session);
    const fidelityTier = determineFidelityTier(telemetry.backend, session.gpu);
    const { verdict, reasons } = evaluateVerdict({
      fidelityTier,
      requireHardwareWebGpu: options.requireHardwareWebGpu,
      allowEmptyScene: options.allowEmptyScene,
      debugSupported: capRes.supported,
      debugUnsupportedReason: capRes.reason,
      telemetry,
      qualities,
      extraFailReasons,
    });

    const bundle: VisualProofBundle = {
      schema: 'gerry.visual-proof/1',
      operation: 'capture',
      verdict,
      fidelityTier,
      backend: telemetry.backend,
      hostMode: telemetry.hostMode,
      cameraMode,
      debugMode,
      debugSupported: capRes.supported,
      ...(capRes.reason ? { debugUnsupportedReason: capRes.reason } : {}),
      reasons,
      artifacts,
      quality: qualities[0] ?? null,
      telemetry: {
        ...telemetry,
        ...(screenCoverage !== undefined ? { screenCoverage } : {}),
      },
      ...(options.inlineImage ? { inlineImageBase64: primaryPng.toString('base64') } : {}),
    };
    artifacts.push(
      saveArtifact(
        artifactDir,
        `${prefix}-proof.json`,
        Buffer.from(JSON.stringify(bundle, null, 2)),
        'proof-json',
      ),
    );
    return bundle;
  } finally {
    await restoreCam();
    if (debugMode !== 'pbr') {
      await session.setVisualDebugMode('pbr').catch(() => {});
    }
    if (options.hideHud) {
      await session.setOverlaysVisible({ hud: initialState.hudEnabled ?? true }).catch(() => {});
    }
    if (initialState.paused !== undefined) {
      await session.setPaused(initialState.paused).catch(() => {});
    }
  }
}

/**
 * Steps simulation ticks across `frameCount` frames (6 or 8 by default) and builds a
 * `3x2` / `4x2` contact sheet with burned telemetry strips.
 */
export async function captureFilmstripProof(
  session: LiveSessionHandle,
  options: VisualProofCommonOptions & {
    readonly frameCount?: number;
    readonly ticksPerFrame?: number;
    readonly inputPerStep?: Record<string, unknown> | null;
  } = {},
  deps: { readonly sandbox?: WorkspaceRootRegistry; readonly compositor?: Compositor } = {},
): Promise<VisualProofBundle> {
  const frameCount = Math.max(2, Math.min(12, options.frameCount ?? 6));
  const ticksPerFrame = Math.max(1, options.ticksPerFrame ?? 15);
  const cameraMode: CameraStagingMode = options.cameraMode ?? 'active';
  const debugMode: VisualDebugMode = options.debugMode ?? 'pbr';
  const artifactDir = resolveArtifactDir(
    session.workspaceDir,
    deps.sandbox,
    options.artifactDir,
    options.dataDir,
  );
  const prefix = options.prefix ?? `filmstrip-${Date.now().toString(36)}`;
  const compositor =
    deps.compositor ?? new Compositor({ getHelperPage: () => session.getCompositorHelperPage() });

  await session.ensureHealthy();
  const initialState = await snapshotRuntimeToggleState(session);
  if (options.hideHud) {
    await session.setOverlaysVisible({ hud: false });
  }
  await session.setPaused(true);
  const capRes = await session.setVisualDebugMode(debugMode, options.debugOptions);
  const restoreCam = await applyCameraRig(session, cameraMode, options);

  try {
    const tiles: ContactSheetTile[] = [];
    const qualities: FrameQualityReport[] = [];

    for (let i = 0; i < frameCount; i++) {
      if (i > 0) {
        if (options.inputPerStep) {
          await session.injectInput(options.inputPerStep);
        }
        await session.stepTicks(ticksPerFrame);
      }
      const png = await session.captureScreenshot({ flushGpu: true });
      const q = await compositor.analyzePng(png, { allowFlat: options.allowFlatFrame });
      qualities.push(q);
      const hash = await session.requestWorldStateHash().catch(() => '0x0');
      tiles.push({
        png,
        label: `F${i} T+${i * ticksPerFrame}`,
        telemetryLine: `LUMA=${q.meanLuma.toFixed(0)} H=${hash.slice(0, 8)}`,
      });
    }

    const telemetry = await collectSessionTelemetry(session);
    const sheet = await compositor.buildContactSheet(tiles, {
      columns: frameCount > 6 ? 4 : 3,
      headerText: `FILMSTRIP ${frameCount}X | ${telemetry.backend.toUpperCase()} | DC=${telemetry.drawCalls}`,
    });

    const artifacts: Array<VisualProofBundle['artifacts'][number]> = [
      saveArtifact(artifactDir, `${prefix}-sheet.png`, sheet.png, 'filmstrip-contact-sheet', {
        width: sheet.width,
        height: sheet.height,
      }),
    ];

    const fidelityTier = determineFidelityTier(telemetry.backend, session.gpu);
    const { verdict, reasons } = evaluateVerdict({
      fidelityTier,
      requireHardwareWebGpu: options.requireHardwareWebGpu,
      allowEmptyScene: options.allowEmptyScene,
      debugSupported: capRes.supported,
      debugUnsupportedReason: capRes.reason,
      telemetry,
      qualities,
    });

    const bundle: VisualProofBundle = {
      schema: 'gerry.visual-proof/1',
      operation: 'filmstrip',
      verdict,
      fidelityTier,
      backend: telemetry.backend,
      hostMode: telemetry.hostMode,
      cameraMode,
      debugMode,
      debugSupported: capRes.supported,
      reasons,
      artifacts,
      quality: qualities[0] ?? null,
      filmstripQualities: qualities,
      telemetry,
      ...(options.inlineImage ? { inlineImageBase64: sheet.png.toString('base64') } : {}),
    };
    return bundle;
  } finally {
    await restoreCam();
    if (options.inputPerStep) {
      await session.injectInput(null).catch(() => {});
    }
    if (debugMode !== 'pbr') {
      await session.setVisualDebugMode('pbr').catch(() => {});
    }
    if (options.hideHud) {
      await session.setOverlaysVisible({ hud: initialState.hudEnabled ?? true }).catch(() => {});
    }
    if (initialState.paused !== undefined) {
      await session.setPaused(initialState.paused).catch(() => {});
    }
  }
}

/**
 * Computes windowed 8x8 SSIM, diff heatmap PNG, and counterfactual before/after delta.
 */
export async function diffVisualProof(
  beforePng: Uint8Array,
  afterPng: Uint8Array,
  options: {
    readonly workspaceDir: string;
    readonly dataDir?: string;
    readonly artifactDir?: string;
    readonly prefix?: string;
    readonly inlineImage?: boolean;
    readonly minSsim?: number;
    readonly maxChangedFraction?: number;
    readonly minChangedFraction?: number;
    readonly channelThreshold?: number;
    readonly stateHashBefore?: string;
    readonly stateHashAfter?: string;
    readonly drawCallsBefore?: number;
    readonly drawCallsAfter?: number;
    readonly backend?: string;
    readonly hostMode?: string;
    readonly gpu?: 'hardware' | 'software';
  },
  deps: { readonly sandbox?: WorkspaceRootRegistry; readonly compositor?: Compositor } = {},
): Promise<VisualProofBundle> {
  const compositor = deps.compositor ?? new Compositor();
  const artifactDir = resolveArtifactDir(
    options.workspaceDir,
    deps.sandbox,
    options.artifactDir,
    options.dataDir,
  );
  const prefix = options.prefix ?? `diff-${Date.now().toString(36)}`;

  const [afterQuality, diff] = await Promise.all([
    compositor.analyzePng(afterPng, { allowFlat: true }),
    compositor.diffPngs(beforePng, afterPng, { channelThreshold: options.channelThreshold }),
  ]);

  const artifacts: Array<VisualProofBundle['artifacts'][number]> = [
    saveArtifact(artifactDir, `${prefix}-heatmap.png`, diff.heatmapPng, 'diff-heatmap', {
      width: diff.width,
      height: diff.height,
    }),
  ];

  const failReasons: string[] = [];
  if (options.minSsim !== undefined && diff.ssim < options.minSsim) {
    failReasons.push(`SSIM ${diff.ssim} < minSsim ${options.minSsim}`);
  }
  if (options.maxChangedFraction !== undefined && diff.changedFraction > options.maxChangedFraction) {
    failReasons.push(
      `changedFraction ${diff.changedFraction} > maxChangedFraction ${options.maxChangedFraction}`,
    );
  }
  if (options.minChangedFraction !== undefined && diff.changedFraction < options.minChangedFraction) {
    failReasons.push(
      `changedFraction ${diff.changedFraction} < minChangedFraction ${options.minChangedFraction}`,
    );
  }
  if (afterQuality.hasMagentaError) {
    failReasons.push(`After-frame has magenta shader error (${afterQuality.magentaFraction})`);
  }

  const stateHashBefore = options.stateHashBefore ?? '0x0';
  const stateHashAfter = options.stateHashAfter ?? '0x0';
  const drawCallsBefore = options.drawCallsBefore ?? 0;
  const drawCallsAfter = options.drawCallsAfter ?? 0;
  const stateHashChanged = stateHashBefore !== stateHashAfter;
  const changed = diff.changedPixels > 0 || stateHashChanged;

  const backend = options.backend ?? 'unknown';
  const fidelityTier = determineFidelityTier(backend, options.gpu ?? 'software');

  return {
    schema: 'gerry.visual-proof/1',
    operation: 'diff',
    verdict: failReasons.length > 0 ? 'FAIL' : 'PASS',
    fidelityTier,
    backend,
    hostMode: options.hostMode ?? 'unknown',
    cameraMode: 'active',
    debugMode: 'pbr',
    debugSupported: true,
    reasons: failReasons,
    artifacts,
    quality: afterQuality,
    diff: {
      ssim: diff.ssim,
      mae: diff.mae,
      rmse: diff.rmse,
      changedPixels: diff.changedPixels,
      changedFraction: diff.changedFraction,
      changedBbox: diff.changedBbox,
    },
    counterfactualDelta: {
      changed,
      ssim: diff.ssim,
      changedFraction: diff.changedFraction,
      stateHashBefore,
      stateHashAfter,
      stateHashChanged,
      drawCallsBefore,
      drawCallsAfter,
      summary: `SSIM=${diff.ssim}, changed=${(diff.changedFraction * 100).toFixed(2)}%, stateHashChanged=${stateHashChanged}`,
    },
    telemetry: {
      drawCalls: drawCallsAfter,
      visibleInstances: 0,
      activeBuckets: 0,
      frameTimeMs: 0,
      stateHash: stateHashAfter,
      deviceLost: false,
      shaderErrors: 0,
      consoleErrors: 0,
      pageErrors: 0,
      cspViolations: 0,
    },
    ...(options.inlineImage ? { inlineImageBase64: diff.heatmapPng.toString('base64') } : {}),
  };
}

/**
 * Full proof-carrying verification (`prove`):
 * Runs desktop capture (+ optional debug pass), optional counterfactual before/after step or command,
 * and optional Desktop + Mobile (`390x844`) HUD/touch layout verification.
 */
export async function proveVisualContract(
  session: LiveSessionHandle,
  options: VisualProofCommonOptions & {
    readonly checkMobileHud?: boolean;
    readonly counterfactualAction?: () => Promise<void>;
    readonly expectCounterfactualChange?: boolean;
  } = {},
  deps: { readonly sandbox?: WorkspaceRootRegistry; readonly compositor?: Compositor } = {},
): Promise<VisualProofBundle> {
  const artifactDir = resolveArtifactDir(
    session.workspaceDir,
    deps.sandbox,
    options.artifactDir,
    options.dataDir,
  );
  const prefix = options.prefix ?? `prove-${Date.now().toString(36)}`;
  const compositor =
    deps.compositor ?? new Compositor({ getHelperPage: () => session.getCompositorHelperPage() });

  await session.ensureHealthy();
  const initialState = await snapshotRuntimeToggleState(session);

  let beforePng: Buffer | null = null;
  let beforeHash = '0x0';
  let beforeDrawCalls = 0;

  try {
    if (options.counterfactualAction) {
      beforePng = await session.captureScreenshot({ flushGpu: true });
      const tBefore = await collectSessionTelemetry(session);
      beforeHash = tBefore.stateHash;
      beforeDrawCalls = tBefore.drawCalls;
      await options.counterfactualAction();
    }

    const captureRes = await captureVisualProof(
      session,
      { ...options, artifactDir: options.artifactDir, dataDir: options.dataDir, prefix: `${prefix}-desktop` },
      { sandbox: deps.sandbox, compositor },
    );
    const artifacts = [...captureRes.artifacts];
    const reasons = [...captureRes.reasons];
    let verdict: VisualProofVerdict = captureRes.verdict;
    let counterfactualDelta: VisualProofBundle['counterfactualDelta'];

    if (beforePng) {
      const afterPng = await session.captureScreenshot({ flushGpu: true });
      const diffRes = await diffVisualProof(
        beforePng,
        afterPng,
        {
          workspaceDir: session.workspaceDir,
          dataDir: options.dataDir,
          artifactDir: options.artifactDir,
          prefix: `${prefix}-cf`,
          stateHashBefore: beforeHash,
          stateHashAfter: captureRes.telemetry.stateHash,
          drawCallsBefore: beforeDrawCalls,
          drawCallsAfter: captureRes.telemetry.drawCalls,
          backend: captureRes.backend,
          hostMode: captureRes.hostMode,
          gpu: session.gpu,
        },
        { sandbox: deps.sandbox, compositor },
      );
      artifacts.push(...diffRes.artifacts);
      counterfactualDelta = diffRes.counterfactualDelta;
      if (options.expectCounterfactualChange && !counterfactualDelta?.changed) {
        verdict = 'FAIL';
        reasons.push('Expected counterfactual before/after delta, but frame and stateHash did not change');
      }
    }

    let mobileHudCheck: VisualProofBundle['mobileHudCheck'];
    if (options.checkMobileHud !== false) {
      const prevViewport = await session.getViewportSize();
      try {
        await session.setViewportSize(390, 844);
        await session.flushGpuWork();
        const layout = await session.inspectHudLayout();
        const mobilePng = await session.captureScreenshot({ flushGpu: false });
        const mq = await compositor.analyzePng(mobilePng, { allowFlat: true });
        artifacts.push(
          saveArtifact(artifactDir, `${prefix}-mobile-390x844.png`, mobilePng, 'mobile-hud-capture', {
            width: mq.width,
            height: mq.height,
          }),
        );
        const layoutPassed = layout.clippedElements.length === 0 && layout.overlappingPairs.length === 0;
        const passed = layoutPassed && mq.passed;
        mobileHudCheck = { ...layout, passed };
        if (!passed) {
          verdict = 'FAIL';
          if (layout.clippedElements.length > 0) {
            reasons.push(`Mobile 390x844 HUD clipped: ${layout.clippedElements.join('; ')}`);
          }
          if (layout.overlappingPairs.length > 0) {
            reasons.push(`Mobile 390x844 HUD overlaps: ${layout.overlappingPairs.join('; ')}`);
          }
          if (!mq.passed) {
            reasons.push(`Mobile 390x844 pixel gate failed: ${mq.issues.join(', ')}`);
          }
        }
      } finally {
        if (prevViewport) {
          await session.setViewportSize(prevViewport.width, prevViewport.height).catch(() => {});
        }
      }
    }

    return {
      ...captureRes,
      operation: 'prove',
      verdict,
      reasons,
      artifacts,
      ...(counterfactualDelta ? { counterfactualDelta } : {}),
      ...(mobileHudCheck ? { mobileHudCheck } : {}),
    };
  } finally {
    if (options.hideHud) {
      await session.setOverlaysVisible({ hud: initialState.hudEnabled ?? true }).catch(() => {});
    }
    if (initialState.paused !== undefined) {
      await session.setPaused(initialState.paused).catch(() => {});
    }
  }
}
