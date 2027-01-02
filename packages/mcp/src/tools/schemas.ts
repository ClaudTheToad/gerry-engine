import { z } from 'zod';

const vec3Schema = z.tuple([z.number(), z.number(), z.number()]);

export const StatusInputSchema = z.object({
  workspace: z.string().optional().describe('Workspace dir'),
  includeDoctor: z.boolean().optional().describe('Include doctor checks'),
  includeWasm: z.boolean().optional().describe('Include Wasm status'),
  includeTruth: z.boolean().optional().describe('Include truth manifest'),
  bundleDir: z.string().optional().describe('Dist dir for Mode A doctor check'),
  maxEntryBytes: z.number().int().positive().optional().describe('Mode A eager JS byte cap'),
  timing: z.boolean().optional(),
});

export const PreflightInputSchema = z.object({
  mode: z.enum(['changed', 'fast', 'full', 'e2e']).optional().describe('Preflight tier'),
  dryRun: z.boolean().optional().describe('Plan only'),
  files: z.array(z.string()).optional().describe('Changed POSIX paths'),
  timing: z.boolean().optional(),
  workspace: z.string().optional(),
});

export const DocsInputSchema = z.object({
  op: z.enum(['lookup', 'schema', 'diagnose', 'truth']).describe('Docs operation'),
  query: z.string().optional().describe('Search, pointer, or code'),
  schemaName: z.string().optional().describe('Schema filename'),
  limit: z.number().int().positive().optional(),
  deepTheory: z.boolean().optional().describe('Optional local library'),
  includeAst: z.boolean().optional(),
  fast: z.boolean().optional(),
  workspace: z.string().optional(),
});

export const InspectInputSchema = z.object({
  target: z.string().describe('Scene or asset path'),
  entity: z.string().optional().describe('Filter entity id'),
  kind: z.string().optional().describe('Filter kind'),
  aabb: z.array(z.number()).length(6).optional().describe('Filter AABB [min,max]'),
  strict: z.boolean().optional(),
  compact: z.boolean().optional(),
  maxBounds: z.number().int().positive().optional(),
  workspace: z.string().optional(),
});

export const CookInputSchema = z.object({
  subcommand: z
    .enum(['scene', 'bundle', 'collision', 'vat', 'mesh', 'ktx2', 'gltf', 'self_test'])
    .describe('Cooker subcommand'),
  target: z.string().optional().describe('Input file path'),
  out: z.string().optional().describe('Output path'),
  args: z.array(z.string()).optional().describe('Extra cooker flags'),
  strict: z.boolean().optional(),
  timing: z.boolean().optional(),
  workspace: z.string().optional(),
});

export const ScenePatchInputSchema = z.object({
  scenePath: z.string().describe('Scene JSON path'),
  ops: z.array(z.record(z.string(), z.unknown())).describe('Patch operations'),
  dryRun: z.boolean().optional().describe('Validate without writing'),
  strict: z.boolean().optional(),
  rejectOverlaps: z.boolean().optional(),
  manifest: z.string().optional(),
  workspace: z.string().optional(),
});

export const SimInputSchema = z.object({
  op: z
    .enum(['run', 'open', 'step', 'inject', 'rpc', 'oracle', 'snapshot', 'audio_prove', 'trace_diff', 'close'])
    .describe('Sim operation'),
  sessionId: z.string().optional(),
  entry: z.string().optional().describe('Game entry path'),
  scene: z.string().optional(),
  ticks: z.number().int().nonnegative().optional(),
  seed: z.number().int().optional(),
  dim: z.union([z.literal(2), z.literal(3)]).optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  command: z.string().optional(),
  payload: z.unknown().optional(),
  tracePath: z
    .string()
    .optional()
    .describe('Existing input trace JSON path to replay in run (or trace A in trace_diff)'),
  traceBPath: z.string().optional(),
  outWavPath: z.string().optional(),
  includeAudio: z.boolean().optional().describe('Attach WAV audio block'),
  audioDsp: z.boolean().optional(),
  requireNonSilent: z.boolean().optional(),
  requireStereo: z.boolean().optional(),
  assertDeterminism: z.boolean().optional(),
  assertIdentical: z.boolean().optional(),
  spatialCheck: z.boolean().optional(),
  strict: z.boolean().optional(),
  workspace: z.string().optional(),
});

export const LiveSessionInputSchema = z.object({
  op: z.enum(['start', 'status', 'reload', 'stop', 'stop_all']).describe('Session op'),
  sessionId: z.string().optional(),
  mode: z.enum(['dev', 'preview', 'url']).optional(),
  url: z.string().optional().describe('Loopback URL'),
  appDir: z.string().optional(),
  gpu: z.enum(['hardware', 'software']).optional(),
  dim: z.union([z.literal(2), z.literal(3)]).optional(),
  seed: z.number().int().optional(),
  visualProof: z.boolean().optional(),
  forceModeB: z.boolean().optional(),
  forceWebGL: z.boolean().optional(),
  allowSilentAudioFallback: z.boolean().optional(),
  workspace: z.string().optional(),
});

export const LOOK_PRESET_NAMES = [
  'foundry-breach',
  'golden-hour',
  'alpine-daylight',
  'overcast-noir',
  'neon-cyber',
  'studio-clean',
] as const;

export type LookPresetName = (typeof LOOK_PRESET_NAMES)[number];

export const LiveControlInputSchema = z.object({
  op: z
    .enum([
      'pause',
      'resume',
      'step_ticks',
      'inject_input',
      'set_camera',
      'clear_camera',
      'set_debug',
      'set_overlays',
      'set_bus_gain',
      'resume_audio',
      'toggle_hud',
      'rpc_send',
      'rpc_call',
      'set_look',
      'apply_preset',
    ])
    .describe('Live control op'),
  sessionId: z.string().optional(),
  ticks: z.number().int().positive().optional(),
  input: z.record(z.string(), z.unknown()).optional(),
  pos: vec3Schema.optional(),
  target: vec3Schema.optional(),
  mode: z.string().optional().describe('Debug mode'),
  hud: z.boolean().optional(),
  debug: z.boolean().optional(),
  busId: z.number().int().nonnegative().optional(),
  gain: z.number().optional(),
  name: z.string().optional(),
  payload: z.unknown().optional(),
  preset: z.enum(LOOK_PRESET_NAMES).optional(),
  look: z.record(z.string(), z.unknown()).optional(),
});

export const LiveInspectInputSchema = z.object({
  sessionId: z.string().optional(),
  queries: z.array(z.record(z.string(), z.unknown())).optional().describe('Inspect query batch'),
  voiceId: z.number().int().nonnegative().optional(),
  entityIds: z.array(z.number().int()).optional(),
});

export const VisualProofInputSchema = z.object({
  op: z.enum(['capture', 'filmstrip', 'diff', 'prove']).describe('Visual proof op'),
  sessionId: z.string().optional(),
  inlineImage: z.boolean().optional().describe('Include PNG image block'),
  cameraMode: z.enum(['active', 'orbit6', 'autoFrame', 'topDown2d']).optional(),
  debugMode: z
    .enum([
      'pbr',
      'wireframe',
      'collider-mismatch',
      'spatial-oracle',
      'nav-ai',
      'frustum-lod-cull',
      'gbuffer-isolation',
      'audio-spheres',
    ])
    .optional(),
  targetBounds: z.object({ min: vec3Schema, max: vec3Schema }).optional(),
  targetPoint: vec3Schema.optional(),
  frameCount: z.number().int().min(2).max(12).optional(),
  ticksPerFrame: z.number().int().positive().optional(),
  beforePngPath: z.string().optional(),
  afterPngPath: z.string().optional(),
  checkMobileHud: z.boolean().optional(),
  hideHud: z.boolean().optional(),
  requireHardwareWebGpu: z.boolean().optional(),
  prefix: z.string().optional(),
  workspace: z.string().optional(),
});

export const EvalRsiInputSchema = z.object({
  op: z
    .enum([
      'eval_list',
      'eval_self_test',
      'eval_init',
      'eval_verify',
      'rsi_capture',
      'rsi_query',
      'rsi_validate',
    ])
    .describe('Eval or RSI op'),
  taskId: z.string().optional(),
  targetDir: z.string().optional(),
  reference: z.boolean().optional(),
  category: z.string().optional(),
  errorCode: z.string().optional(),
  signature: z.string().optional(),
  message: z.string().optional(),
  incidentSha: z.string().optional(),
  scenePath: z.string().optional(),
  ops: z.array(z.record(z.string(), z.unknown())).optional(),
  checkTruthHash: z.boolean().optional(),
  workspace: z.string().optional(),
});

// App-only tool schemas (hidden from model context via visibility: ["app"])
export const AppGetArtifactInputSchema = z.object({
  artifactId: z.string().optional(),
  path: z.string().optional(),
});

export const AppPollTelemetryInputSchema = z.object({
  sessionId: z.string().optional(),
  voiceId: z.number().int().nonnegative().optional(),
});

export const AppControlInputSchema = z.object({
  action: z.enum([
    'pause',
    'resume',
    'step_1',
    'step_10',
    'set_debug',
    'toggle_hud',
    'resume_audio',
    'set_bus_gain',
    'capture',
    'filmstrip',
    'prove',
    'clear_camera',
    'stop',
  ]),
  sessionId: z.string().optional(),
  mode: z.string().optional(),
  hud: z.boolean().optional(),
  busId: z.number().int().nonnegative().optional(),
  gain: z.number().optional(),
});
