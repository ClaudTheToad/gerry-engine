#!/usr/bin/env node
/**
 * Dev-only Draft 2020-12 JSON Schema generator (`scripts/gen-schemas.mjs`).
 *
 * Uses the TypeScript 5.8.3 Compiler API (`ts.createProgram`) already in root
 * `devDependencies` (0 new dependencies) to emit canonical, key-sorted, LF-only,
 * timestamp-free schemas into `packages/cli/schemas/*.schema.json`.
 *
 * Usage:
 *   node scripts/gen-schemas.mjs [--write | --check] [--root <dir>]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DEFAULT_REPO_ROOT = resolve(__dirname, '..');

const SCHEMA_META_URL = 'https://json-schema.org/draft/2020-12/schema';
const MAX_DEPTH = 18;

const NAMED_SCENE_DEFS = new Set([
  'ActionSpec',
  'AiAgentOptions',
  'AiArchetypeDefSpec',
  'AiBudgetOverrides',
  'AiQualityTierName',
  'AiRole',
  'AnimFxMode',
  'AntiTilingMode',
  'AudioReverbParams',
  'BodyConfigOptions',
  'BusName',
  'CollisionGroupSpec',
  'LocalPoseOptions',
  'LookAaMode',
  'LookBloomMode',
  'LookBloomPatch',
  'LookColorInput',
  'LookContactShadowsPatch',
  'LookFogMode',
  'LookGiPatch',
  'LookGodraysPatch',
  'LookGradePatch',
  'LookGtaoPatch',
  'LookHemispherePatch',
  'LookIblPatch',
  'LookLocalVolumetricPatch',
  'LookPostPatch',
  'LookPresetName',
  'LookProbesPatch',
  'LookSkyPatch',
  'LookSsaoPatch',
  'LookSsrPatch',
  'LookSunPatch',
  'LookTaaPatch',
  'LookToneMapping',
  'LookVec3',
  'ProceduralMaterialPresetName',
  'SceneCameraSpec',
  'SceneCameraWaypoint',
  'SceneCollisionGroupSpec',
  'SceneDynamicLightSpec',
  'SceneEntitySpec',
  'SceneEnvironmentFogSpec',
  'SceneEnvironmentSpec',
  'SceneHeroArchetypeSpec',
  'SceneProjectedDecalSpec',
  'SceneStaticChunkSpec',
  'SceneVatArchetypeSpec',
  'ShadowAtlasResolution',
  'ShapeAiSpec',
  'ShapeMaterialSpec',
  'ShapeSpec',
  'SoundSource',
]);

function loadTypeScript(repoRoot) {
  const req = createRequire(resolve(repoRoot, 'package.json'));
  const ts = req('typescript');
  if (!ts || typeof ts.createProgram !== 'function') {
    throw new Error('Failed to load TypeScript compiler API from root devDependencies.');
  }
  return ts;
}

export function canonicalizeJson(value) {
  if (value === null || typeof value !== 'object') {
    return typeof value === 'number' && Object.is(value, -0) ? 0 : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJson(item));
  }
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    const val = value[key];
    if (val === undefined) continue;
    sorted[key] = canonicalizeJson(val);
  }
  return sorted;
}

function serializeCanonicalSchema(schemaObj) {
  return `${JSON.stringify(canonicalizeJson(schemaObj), null, 2)}\n`;
}

function createSchemaContext(ts, program) {
  const checker = program.getTypeChecker();
  const defs = new Map();
  const inProgress = new Set();

  function getExportedTypeSymbol(sourcePath, symbolName) {
    const sf = program.getSourceFile(sourcePath);
    if (!sf) return null;
    const modSym = checker.getSymbolAtLocation(sf);
    if (!modSym) return null;
    const exports = checker.getExportsOfModule(modSym);
    return exports.find((s) => s.getName() === symbolName) ?? null;
  }

  function isBrandedPrimitive(type) {
    if (!type.isIntersection()) return null;
    let baseKind = null;
    for (const part of type.types) {
      if (part.flags & ts.TypeFlags.NumberLike) {
        baseKind = 'number';
        continue;
      }
      if (part.flags & ts.TypeFlags.StringLike) {
        baseKind = 'string';
        continue;
      }
      if (part.flags & ts.TypeFlags.BooleanLike) {
        baseKind = 'boolean';
        continue;
      }
      const props = checker.getPropertiesOfType(part);
      const hasNamedProp = props.some((p) => !p.getName().startsWith('__@'));
      if (hasNamedProp) {
        return null;
      }
    }
    return baseKind;
  }

  function getPreferredDefName(type) {
    const aliasName = type.aliasSymbol?.getName();
    if (aliasName && NAMED_SCENE_DEFS.has(aliasName)) return aliasName;
    const symName = type.getSymbol?.()?.getName();
    if (symName && NAMED_SCENE_DEFS.has(symName)) return symName;
    return null;
  }

  function convertTuple(type, depth) {
    const args = checker.getTypeArguments(type);
    const minLength = type.target?.minLength ?? args.length;
    const prefixItems = args.map((arg) => typeToSchema(arg, depth + 1));
    return {
      type: 'array',
      prefixItems,
      items: false,
      minItems: minLength,
      maxItems: args.length,
    };
  }

  function convertObject(type, depth) {
    const props = checker.getPropertiesOfType(type);
    const stringIndex = checker.getIndexInfoOfType(type, ts.IndexKind.String);

    const visibleProps = props.filter((p) => {
      const name = p.getName();
      if (name.startsWith('__@')) return false;
      const decl = p.valueDeclaration ?? p.declarations?.[0];
      if (decl && (ts.isMethodSignature(decl) || ts.isMethodDeclaration(decl))) {
        return false;
      }
      const propType = checker.getTypeOfSymbolAtLocation(p, decl ?? type.getSymbol()?.declarations?.[0]);
      if (propType.getCallSignatures().length > 0 && propType.getProperties().length === 0) {
        return false;
      }
      return true;
    });

    if (visibleProps.length === 0 && stringIndex) {
      const valSchema = typeToSchema(stringIndex.type, depth + 1);
      return {
        type: 'object',
        additionalProperties: Object.keys(valSchema).length === 0 ? true : valSchema,
      };
    }

    const properties = {};
    const required = [];
    const anchorNode = type.getSymbol()?.declarations?.[0] ?? type.aliasSymbol?.declarations?.[0];

    for (const prop of visibleProps) {
      const propName = prop.getName();
      const decl = prop.valueDeclaration ?? prop.declarations?.[0] ?? anchorNode;
      let propType = decl
        ? checker.getTypeOfSymbolAtLocation(prop, decl)
        : checker.getTypeOfSymbol(prop);

      const isOptional = Boolean(prop.flags & ts.SymbolFlags.Optional);
      if (propType.isUnion()) {
        const nonUndef = propType.types.filter((t) => !(t.flags & ts.TypeFlags.Undefined));
        if (nonUndef.length > 0 && nonUndef.length < propType.types.length) {
          propType = nonUndef.length === 1 ? nonUndef[0] : propType;
        }
      }

      properties[propName] = typeToSchema(propType, depth + 1, isOptional);
      if (!isOptional) {
        required.push(propName);
      }
    }

    const out = {
      type: 'object',
      properties,
    };
    if (required.length > 0) {
      out.required = required.sort();
    }
    if (stringIndex) {
      const idxSchema = typeToSchema(stringIndex.type, depth + 1);
      out.additionalProperties = Object.keys(idxSchema).length === 0 ? true : idxSchema;
    } else {
      out.additionalProperties = false;
    }
    return out;
  }

  function convertUnion(type, depth, stripUndefined = false) {
    let members = type.types;
    if (stripUndefined) {
      members = members.filter((t) => !(t.flags & ts.TypeFlags.Undefined));
    }
    if (members.length === 0) return {};
    if (members.length === 1) return typeToSchema(members[0], depth);

    // Collapse `true | false` boolean unions
    const hasTrue = members.some((m) => (m.flags & ts.TypeFlags.BooleanLiteral) && checker.typeToString(m) === 'true');
    const hasFalse = members.some((m) => (m.flags & ts.TypeFlags.BooleanLiteral) && checker.typeToString(m) === 'false');
    if (hasTrue && hasFalse && members.length === 2) {
      return { type: 'boolean' };
    }

    const allLiterals = members.every(
      (m) =>
        (m.flags & ts.TypeFlags.StringLiteral) ||
        (m.flags & ts.TypeFlags.NumberLiteral) ||
        (m.flags & ts.TypeFlags.BooleanLiteral),
    );
    if (allLiterals) {
      const vals = members.map((m) => {
        if (m.isStringLiteral?.() || m.isNumberLiteral?.()) return m.value;
        return checker.typeToString(m) === 'true';
      });
      return { enum: vals };
    }

    const schemas = [];
    let nonBoolMembers = members;
    if (hasTrue && hasFalse) {
      schemas.push({ type: 'boolean' });
      nonBoolMembers = members.filter((m) => !(m.flags & ts.TypeFlags.BooleanLiteral));
    }

    // Group remaining literals together if >1 literal remains alongside non-literals
    const literals = [];
    const others = [];
    for (const m of nonBoolMembers) {
      if (
        (m.flags & ts.TypeFlags.StringLiteral) ||
        (m.flags & ts.TypeFlags.NumberLiteral)
      ) {
        literals.push(m.value);
      } else {
        others.push(m);
      }
    }
    if (literals.length > 1) {
      schemas.push({ enum: literals });
    } else if (literals.length === 1) {
      schemas.push({ const: literals[0] });
    }
    for (const other of others) {
      schemas.push(typeToSchema(other, depth + 1));
    }

    return schemas.length === 1 ? schemas[0] : { anyOf: schemas };
  }

  function convertIntersection(type, depth) {
    const branded = isBrandedPrimitive(type);
    if (branded) {
      return { type: branded };
    }

    // Merge intersected object types (e.g. `SceneCameraSpec & { name?, dwellSeconds? }` or
    // `Readonly<Record<string, unknown>> & { shapes?, ... }`)
    const mergedProps = {};
    const mergedRequired = new Set();
    let additionalProperties = false;
    let hasObject = false;

    for (const part of type.types) {
      const s = convertTypeInline(part, depth + 1);
      if (s && s.type === 'object') {
        hasObject = true;
        if (s.properties) {
          Object.assign(mergedProps, s.properties);
        }
        if (Array.isArray(s.required)) {
          for (const r of s.required) mergedRequired.add(r);
        }
        if (s.additionalProperties === true) {
          additionalProperties = true;
        } else if (
          s.additionalProperties &&
          typeof s.additionalProperties === 'object' &&
          additionalProperties !== true
        ) {
          additionalProperties = s.additionalProperties;
        }
      }
    }

    if (hasObject) {
      const out = {
        type: 'object',
        properties: mergedProps,
        additionalProperties,
      };
      if (mergedRequired.size > 0) {
        out.required = [...mergedRequired].sort();
      }
      return out;
    }

    return {
      allOf: type.types.map((t) => typeToSchema(t, depth + 1)),
    };
  }

  function convertTypeInline(type, depth, stripUndefined = false) {
    if (depth > MAX_DEPTH) return {};

    if (type.flags & ts.TypeFlags.StringLiteral) {
      return { const: type.value };
    }
    if (type.flags & ts.TypeFlags.NumberLiteral) {
      return { const: type.value };
    }
    if (type.flags & ts.TypeFlags.BooleanLiteral) {
      return { const: checker.typeToString(type) === 'true' };
    }
    if (type.flags & ts.TypeFlags.String) {
      return { type: 'string' };
    }
    if (type.flags & ts.TypeFlags.Number) {
      return { type: 'number' };
    }
    if (type.flags & ts.TypeFlags.Boolean) {
      return { type: 'boolean' };
    }
    if (type.flags & ts.TypeFlags.Null) {
      return { type: 'null' };
    }
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) {
      return {};
    }
    if (type.isUnion()) {
      return convertUnion(type, depth, stripUndefined);
    }
    if (type.isIntersection()) {
      return convertIntersection(type, depth);
    }
    if (checker.isTupleType(type)) {
      return convertTuple(type, depth);
    }
    if (checker.isArrayType(type)) {
      const elemType = checker.getTypeArguments(type)[0];
      return {
        type: 'array',
        items: elemType ? typeToSchema(elemType, depth + 1) : {},
      };
    }
    if (type.flags & ts.TypeFlags.Object) {
      return convertObject(type, depth);
    }
    return {};
  }

  function typeToSchema(type, depth = 0, stripUndefined = false) {
    if (depth > MAX_DEPTH) return {};
    const defName = getPreferredDefName(type);
    if (defName && depth > 0) {
      if (!defs.has(defName) && !inProgress.has(defName)) {
        inProgress.add(defName);
        defs.set(defName, convertTypeInline(type, depth, false));
        inProgress.delete(defName);
      }
      return { $ref: `#/$defs/${defName}` };
    }
    return convertTypeInline(type, depth, stripUndefined);
  }

  return { checker, defs, getExportedTypeSymbol, typeToSchema, convertTypeInline };
}

function buildSceneSchema(ts, program, typesPath) {
  const ctx = createSchemaContext(ts, program);
  const sym = ctx.getExportedTypeSymbol(typesPath, 'GerrySceneV1');
  if (!sym) {
    throw new Error(`Could not find exported interface GerrySceneV1 in '${typesPath}'.`);
  }
  const type = ctx.checker.getDeclaredTypeOfSymbol(sym);
  const root = ctx.convertTypeInline(type, 0, false);

  const busSym = ctx.getExportedTypeSymbol(typesPath, 'BusName');
  if (busSym) {
    const busType = ctx.checker.getDeclaredTypeOfSymbol(busSym);
    ctx.defs.set('BusName', ctx.convertTypeInline(busType, 0, false));
  } else if (!ctx.defs.has('BusName')) {
    ctx.defs.set('BusName', {
      enum: ['dialogue', 'critical', 'combat', 'music', 'ambience'],
    });
  }

  // Ensure v0.5.0 WS-2 scene schema guarantees:
  // 1) `dim` is optional (default 3 at runtime/CLI)
  if (Array.isArray(root.required)) {
    root.required = root.required.filter((k) => k !== 'dim');
  }
  // 2) `collision?: 'solid' | 'visual-only' | 'none'` on static chunks, shapes, and entities
  const collisionModeSchema = { enum: ['solid', 'visual-only', 'none'] };
  const chunkDef = ctx.defs.get('SceneStaticChunkSpec');
  if (chunkDef?.properties && !chunkDef.properties.collision) {
    chunkDef.properties.collision = collisionModeSchema;
  }
  const shapeDef = ctx.defs.get('ShapeSpec');
  if (shapeDef?.properties && !shapeDef.properties.collision) {
    shapeDef.properties.collision = collisionModeSchema;
  }
  const entityCollisionSchema = {
    anyOf: [
      {
        type: 'object',
        properties: { group: { type: 'string' } },
        additionalProperties: false,
      },
      collisionModeSchema,
    ],
  };
  const entityDef = ctx.defs.get('SceneEntitySpec');
  if (entityDef?.properties) {
    entityDef.properties.collision = entityCollisionSchema;
    // Guarantee inline object emitter & audio are valid alongside string
    for (const field of ['emitter', 'audio']) {
      entityDef.properties[field] = {
        anyOf: [
          { type: 'string' },
          {
            type: 'object',
            properties: {
              sound: { type: 'string' },
              bus: { $ref: '#/$defs/BusName' },
              gain: { type: 'number', minimum: 0 },
              pitch: { type: 'number', minimum: 0 },
              loop: { type: 'boolean' },
              durationTicks: { type: 'integer', minimum: 0 },
            },
            required: ['sound'],
            additionalProperties: false,
          },
        ],
      };
    }
  }
  const prefabProps = root.properties?.prefabs?.additionalProperties?.properties;
  if (prefabProps) {
    prefabProps.collision = entityCollisionSchema;
  }

  // Ensure top-level `assets` supports nested shapes/vatArchetypes/heroArchetypes/sounds + flat entries
  if (root.properties?.assets?.properties) {
    const assetsProps = root.properties.assets.properties;
    if (assetsProps.shapes?.additionalProperties) {
      assetsProps.shapes.additionalProperties = {
        anyOf: [
          { $ref: '#/$defs/ShapeSpec' },
          {
            type: 'object',
            properties: {
              mesh: { type: 'string' },
              meshUrl: { type: 'string' },
              gcol: { type: 'string' },
              material: { $ref: '#/$defs/ShapeMaterialSpec' },
              collision: collisionModeSchema,
            },
            additionalProperties: false,
          },
        ],
      };
    }
  }

  const $defs = {};
  for (const name of [...ctx.defs.keys()].sort()) {
    $defs[name] = ctx.defs.get(name);
  }

  return {
    $schema: SCHEMA_META_URL,
    $id: 'https://gerry-engine.dev/schemas/gerry-scene.v1.schema.json',
    title: 'GerrySceneV1',
    description: 'Declarative Gerry Engine v1 scene manifest (gerry.scene/1).',
    ...root,
    $defs,
  };
}

function buildVatSchema(ts, program, vatAssetPath) {
  const ctx = createSchemaContext(ts, program);
  const meshSym = ctx.getExportedTypeSymbol(vatAssetPath, 'VatCanonicalMeshMeta');
  const texSym = ctx.getExportedTypeSymbol(vatAssetPath, 'VatCanonicalTextureMeta');

  const meshSchema = meshSym
    ? ctx.convertTypeInline(ctx.checker.getDeclaredTypeOfSymbol(meshSym), 0, false)
    : { type: 'object' };
  const texSchema = texSym
    ? ctx.convertTypeInline(ctx.checker.getDeclaredTypeOfSymbol(texSym), 0, false)
    : { type: 'object' };

  const vec3Tuple = {
    type: 'array',
    prefixItems: [{ type: 'number' }, { type: 'number' }, { type: 'number' }],
    items: false,
    minItems: 3,
    maxItems: 3,
  };

  return {
    $schema: SCHEMA_META_URL,
    $id: 'https://gerry-engine.dev/schemas/gerry-vat.v1.schema.json',
    title: 'GerryVatManifestV1',
    description: 'Cooked Vertex Animation Texture manifest (gerry.vat/1).',
    type: 'object',
    properties: {
      schema: { const: 'gerry.vat/1' },
      source: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
        },
        required: ['name', 'sha256'],
        additionalProperties: false,
      },
      mesh: {
        ...meshSchema,
        properties: {
          ...(meshSchema.properties ?? {}),
          file: { type: 'string' },
          vertexCount: { type: 'integer', minimum: 1 },
          triangleCount: { type: 'integer', minimum: 1 },
          cullRadius: { type: 'number', minimum: 0 },
        },
        required: ['file', 'vertexCount'],
      },
      textures: {
        type: 'object',
        properties: {
          position: texSchema,
          normal: texSchema,
        },
        required: ['position'],
        additionalProperties: false,
      },
      fps: { type: 'number', minimum: 1 },
      clipTableHash: { type: 'integer', minimum: 0 },
      clips: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: { type: 'integer', minimum: 0 },
            name: { type: 'string' },
            fps: { type: 'number', minimum: 1 },
            firstFrame: { type: 'integer', minimum: 0 },
            frameCount: { type: 'integer', minimum: 1 },
            durationSec: { type: 'number', minimum: 0 },
            loop: { type: 'boolean' },
            hold: { type: 'boolean' },
            rootMotion: { enum: ['strip-xz', 'strip-xyz', 'keep'] },
            strideMeters: { type: 'number', minimum: 0 },
            speedMps: { type: 'number', minimum: 0 },
            rootDisplacement: vec3Tuple,
            events: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  phase: { type: 'number', minimum: 0, maximum: 1 },
                },
                required: ['name', 'phase'],
                additionalProperties: false,
              },
            },
            seamErrorMm: { type: 'number', minimum: 0 },
          },
          required: ['firstFrame', 'frameCount'],
          additionalProperties: false,
        },
      },
      payloadSha256: {
        type: 'object',
        properties: {
          pos: { type: 'string', pattern: '^[0-9a-f]{64}$' },
          nrm: { type: 'string', pattern: '^[0-9a-f]{64}$' },
        },
        required: ['pos'],
        additionalProperties: false,
      },
      lod1: {
        type: 'object',
        properties: {
          mesh: { type: 'object' },
          textures: { type: 'object' },
          clipTableHash: { type: 'integer', minimum: 0 },
          payloadSha256: { type: 'object' },
        },
        additionalProperties: true,
      },
      warnings: {
        type: 'array',
        items: { type: 'string' },
      },
    },
    required: ['schema', 'mesh', 'textures', 'clipTableHash', 'clips'],
    additionalProperties: true,
  };
}

function buildConfigSchema() {
  return {
    $schema: SCHEMA_META_URL,
    $id: 'https://gerry-engine.dev/schemas/gerry-config.v1.schema.json',
    title: 'GerryConfigV1',
    description: 'Project configuration file schema (gerry.config.json).',
    type: 'object',
    properties: {
      schemaVersion: { const: 1 },
      mode: { enum: ['2d', '3d'] },
      wasm: {
        type: 'object',
        properties: {
          source: { enum: ['release', 'local', 'mirror'] },
          dir: { type: 'string' },
          cacheDir: { type: 'string' },
          strict: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      scenes: {
        type: 'object',
        properties: {
          bundleDir: { type: 'string' },
        },
        additionalProperties: false,
      },
      sceneBundlesDir: { type: 'string' },
    },
    required: ['schemaVersion'],
    additionalProperties: false,
  };
}

function buildLockSchema(ts, program, cliDtsPath) {
  const ctx = createSchemaContext(ts, program);
  const lockSym = ctx.getExportedTypeSymbol(cliDtsPath, 'GerryLockFile');
  const entrySym = ctx.getExportedTypeSymbol(cliDtsPath, 'GerryLockFileEntry');
  const lockBase = lockSym
    ? ctx.convertTypeInline(ctx.checker.getDeclaredTypeOfSymbol(lockSym), 0, false)
    : { type: 'object' };
  const entryBase = entrySym
    ? ctx.convertTypeInline(ctx.checker.getDeclaredTypeOfSymbol(entrySym), 0, false)
    : { type: 'object' };

  if (entryBase.properties) {
    entryBase.properties.sha256 = {
      anyOf: [{ type: 'string', pattern: '^[0-9a-f]{64}$' }, { type: 'null' }],
    };
    entryBase.properties.bytes = { type: 'integer', minimum: 0 };
  }
  if (lockBase.properties) {
    lockBase.properties.schemaVersion = { const: 1 };
    lockBase.properties.files = {
      type: 'array',
      minItems: 1,
      items: { $ref: '#/$defs/GerryLockFileEntry' },
    };
  }

  return {
    $schema: SCHEMA_META_URL,
    $id: 'https://gerry-engine.dev/schemas/gerry-lock.v1.schema.json',
    title: 'GerryLockV1',
    description: 'Pinned Wasm release lockfile schema (gerry.lock.json).',
    ...lockBase,
    $defs: {
      GerryLockFileEntry: entryBase,
    },
  };
}

function buildTraceSchema(ts, program, typesPath, replayPath) {
  for (const candidatePath of [typesPath, replayPath]) {
    if (!candidatePath || !existsSync(candidatePath)) continue;
    const ctx = createSchemaContext(ts, program);
    const traceSym = ctx.getExportedTypeSymbol(candidatePath, 'GerryReplayTraceV1');
    if (traceSym) {
      const converted = ctx.convertTypeInline(
        ctx.checker.getDeclaredTypeOfSymbol(traceSym),
        0,
        false,
      );
      const $defs = {};
      for (const name of [...ctx.defs.keys()].sort()) {
        $defs[name] = ctx.defs.get(name);
      }
      return {
        $schema: SCHEMA_META_URL,
        $id: 'https://gerry-engine.dev/schemas/gerry-trace.v1.schema.json',
        title: 'GerryReplayTraceV1',
        description: 'Deterministic input & checkpoint replay trace schema (gerry.trace/1).',
        ...converted,
        ...(Object.keys($defs).length > 0 ? { $defs } : {}),
      };
    }
  }

  return {
    $schema: SCHEMA_META_URL,
    $id: 'https://gerry-engine.dev/schemas/gerry-trace.v1.schema.json',
    title: 'GerryReplayTraceV1',
    description: 'Deterministic input & checkpoint replay trace schema (gerry.trace/1).',
    type: 'object',
    properties: {
      schema: { const: 'gerry.trace/1' },
      abiVersion: {
        anyOf: [{ type: 'string' }, { type: 'integer', minimum: 0 }],
      },
      dim: { enum: [2, 3] },
      seed: { type: 'integer' },
      sceneHash: {
        anyOf: [{ type: 'string' }, { type: 'null' }],
      },
      deterministicWasm: { type: 'boolean' },
      ticks: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            tick: { type: 'integer', minimum: 0 },
            dt: { type: 'number', minimum: 0 },
            actions: { type: 'array', items: { type: 'string' } },
            axes: {
              type: 'object',
              properties: {
                moveX: { type: 'number' },
                moveY: { type: 'number' },
                lookX: { type: 'number' },
                lookY: { type: 'number' },
                triggerL: { type: 'number' },
                triggerR: { type: 'number' },
              },
              additionalProperties: false,
            },
            lookDelta: {
              type: 'array',
              prefixItems: [{ type: 'number' }, { type: 'number' }],
              items: false,
              minItems: 2,
              maxItems: 2,
            },
            commands: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  payload: {},
                },
                required: ['name'],
                additionalProperties: false,
              },
            },
          },
          required: ['tick'],
          additionalProperties: false,
        },
      },
      checkpoints: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            tick: { type: 'integer', minimum: 0 },
            stateHash: { type: 'string' },
            entityCount: { type: 'integer', minimum: 0 },
            awakeBodies: { type: 'integer', minimum: 0 },
          },
          required: ['tick', 'stateHash'],
          additionalProperties: false,
        },
      },
    },
    required: [
      'schema',
      'abiVersion',
      'dim',
      'seed',
      'sceneHash',
      'deterministicWasm',
      'ticks',
      'checkpoints',
    ],
    additionalProperties: false,
  };
}

function buildBugReportSchema(traceSchema) {
  const { $schema: _s, $id: _id, $defs: traceDefs, ...traceRoot } = traceSchema ?? {};
  const traceDef = {
    title: 'GerryReplayTraceV1',
    description: 'Deterministic replay trace embedded inside a bugreport (gerry.trace/1).',
    ...traceRoot,
  };
  const $defs = {
    ...(traceDefs ?? {}),
    GerryReplayTraceV1: traceDef,
  };
  return {
    $schema: SCHEMA_META_URL,
    $id: 'https://gerry-engine.dev/schemas/gerry-bugreport.v1.schema.json',
    title: 'GerryBugReportV1',
    description: '1-Click deterministic redacted bug report bundle (gerry.bugreport/1).',
    type: 'object',
    properties: {
      schema: { const: 'gerry.bugreport/1' },
      createdAt: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}T' },
      redacted: { const: true },
      truthHash: { type: ['string', 'null'] },
      notes: { type: ['string', 'null'] },
      abi: {
        type: 'object',
        properties: {
          abiVersion: { type: 'integer', minimum: 0 },
          abiVersionHex: { type: 'string', pattern: '^0x[0-9a-fA-F]{8}$' },
          abiMajor: { type: 'integer', minimum: 0 },
          abiLayoutHash: { type: ['string', 'null'] },
          dspAbiVersion: { type: 'integer', minimum: 0 },
          dspAbiVersionHex: { type: 'string', pattern: '^0x[0-9a-fA-F]{8}$' },
          dspAbiMajor: { type: 'integer', minimum: 0 },
          deterministicWasm: { type: 'boolean' },
        },
        required: [
          'abiVersion',
          'abiVersionHex',
          'abiMajor',
          'dspAbiVersion',
          'dspAbiVersionHex',
          'dspAbiMajor',
          'deterministicWasm',
        ],
        additionalProperties: true,
      },
      environment: {
        type: 'object',
        properties: {
          cliVersion: { type: ['string', 'null'] },
          engineVersion: { type: ['string', 'null'] },
          nodeVersion: { type: ['string', 'null'] },
          platform: { type: 'string' },
          arch: { type: 'string' },
          osRelease: { type: ['string', 'null'] },
          hostMode: { type: ['string', 'null'] },
          rootDir: { type: ['string', 'null'] },
          lockPath: { type: ['string', 'null'] },
          bundleDir: { type: ['string', 'null'] },
          entryPath: { type: ['string', 'null'] },
          scenePath: { type: ['string', 'null'] },
          crossOriginIsolated: { type: ['boolean', 'null'] },
          backend: { type: ['string', 'null'] },
          renderer: { type: ['string', 'null'] },
          userAgent: { type: ['string', 'null'] },
          viewport: {
            type: 'object',
            properties: {
              width: { type: 'number', minimum: 0 },
              height: { type: 'number', minimum: 0 },
              pixelRatio: { type: 'number', minimum: 0 },
            },
            additionalProperties: false,
          },
        },
        required: ['cliVersion', 'nodeVersion', 'platform', 'arch'],
        additionalProperties: true,
      },
      wasm: {
        type: 'object',
        properties: {
          wasmDir: { type: ['string', 'null'] },
          statusOk: { type: 'boolean' },
          roles: { type: 'object', additionalProperties: true },
          missing: { type: 'array', items: { type: 'string' } },
          hashMismatches: { type: 'array', items: { type: 'string' } },
          buildCaps: { type: ['integer', 'null'], minimum: 0 },
          simUrlBasename: { type: ['string', 'null'] },
          simSha256: { type: ['string', 'null'] },
          dspSha256: { type: ['string', 'null'] },
        },
        required: ['statusOk'],
        additionalProperties: true,
      },
      diagnostics: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          truthOk: { type: ['boolean', 'null'] },
          doctorOk: { type: 'boolean' },
          errorCount: { type: 'integer', minimum: 0 },
          warningCount: { type: 'integer', minimum: 0 },
          checks: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                name: { type: 'string' },
                status: { enum: ['pass', 'warn', 'fail'] },
                code: { type: 'string' },
                detail: { type: 'string' },
                message: { type: 'string' },
                hint: { type: 'string' },
              },
              additionalProperties: true,
            },
          },
          simDiagnostics: { type: ['object', 'null'], additionalProperties: true },
          polish: { type: ['object', 'null'], additionalProperties: true },
          errors: { type: 'array', items: { type: 'string' } },
          deviceLostEvents: { type: 'array', items: { type: 'object', additionalProperties: true } },
          cspViolations: { type: 'array', items: { type: 'object', additionalProperties: true } },
        },
        required: ['ok', 'doctorOk', 'checks'],
        additionalProperties: true,
      },
      trace: {
        anyOf: [{ $ref: '#/$defs/GerryReplayTraceV1' }, { type: 'null' }],
      },
    },
    required: ['schema', 'createdAt', 'redacted', 'abi', 'environment', 'wasm', 'diagnostics'],
    additionalProperties: false,
    $defs,
  };
}

export function generateAllSchemas({ repoRoot = DEFAULT_REPO_ROOT } = {}) {
  const ts = loadTypeScript(repoRoot);
  const typesPath = resolve(repoRoot, 'packages/gameplay/src/types.ts');
  const replayPath = resolve(repoRoot, 'packages/gameplay/src/replay.ts');
  const vatAssetPath = resolve(repoRoot, 'packages/renderer-webgpu/src/vat-asset.ts');
  const cliDtsPath = resolve(repoRoot, 'packages/cli/src/index.d.mts');

  const rootFiles = [typesPath, vatAssetPath, cliDtsPath];
  if (existsSync(replayPath)) {
    rootFiles.push(replayPath);
  }

  const tsconfigTestPath = resolve(repoRoot, 'tsconfig.test.json');
  let compilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    strict: true,
    skipLibCheck: true,
    noEmit: true,
  };
  if (existsSync(tsconfigTestPath)) {
    const rawCfg = ts.readConfigFile(tsconfigTestPath, ts.sys.readFile);
    if (!rawCfg.error && rawCfg.config) {
      const parsedCfg = ts.parseJsonConfigFileContent(rawCfg.config, ts.sys, repoRoot);
      compilerOptions = { ...parsedCfg.options, noEmit: true };
    }
  }

  const program = ts.createProgram(rootFiles, compilerOptions);

  const traceSchema = buildTraceSchema(ts, program, typesPath, replayPath);
  const schemas = new Map([
    ['gerry-scene.v1.schema.json', buildSceneSchema(ts, program, typesPath)],
    ['gerry-vat.v1.schema.json', buildVatSchema(ts, program, vatAssetPath)],
    ['gerry-config.v1.schema.json', buildConfigSchema()],
    ['gerry-lock.v1.schema.json', buildLockSchema(ts, program, cliDtsPath)],
    ['gerry-trace.v1.schema.json', traceSchema],
    ['gerry-bugreport.v1.schema.json', buildBugReportSchema(traceSchema)],
  ]);

  const files = [];
  for (const [fileName, schemaObj] of schemas.entries()) {
    files.push({
      fileName,
      relPath: `packages/cli/schemas/${fileName}`,
      absPath: resolve(repoRoot, 'packages/cli/schemas', fileName),
      content: serializeCanonicalSchema(schemaObj),
    });
  }
  return files;
}

export function runGenSchemas({ repoRoot = DEFAULT_REPO_ROOT, check = false } = {}) {
  const generated = generateAllSchemas({ repoRoot });
  const drifted = [];
  const written = [];

  for (const file of generated) {
    const existing = existsSync(file.absPath) ? readFileSync(file.absPath, 'utf8') : null;
    if (check) {
      if (existing !== file.content) {
        drifted.push(file.relPath);
      }
    } else {
      mkdirSync(dirname(file.absPath), { recursive: true });
      if (existing !== file.content) {
        writeFileSync(file.absPath, file.content, 'utf8');
        written.push(file.relPath);
      }
    }
  }

  return {
    ok: drifted.length === 0,
    check,
    count: generated.length,
    drifted,
    written,
    files: generated.map((f) => f.relPath),
  };
}

function parseArgs(argv) {
  let check = false;
  let root = DEFAULT_REPO_ROOT;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--check') check = true;
    else if (arg === '--write') check = false;
    else if (arg === '--root' || arg.startsWith('--root=')) {
      const val = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : argv[++i];
      if (!val) throw new Error('Missing value for --root');
      root = resolve(val);
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/gen-schemas.mjs [--write | --check] [--root <dir>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown flag '${arg}'.`);
    }
  }
  return { check, root };
}

const isMain =
  Boolean(process.argv[1]) &&
  (process.platform === 'win32'
    ? resolve(process.argv[1]).toLowerCase() === resolve(__filename).toLowerCase()
    : resolve(process.argv[1]) === resolve(__filename));

if (isMain) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const res = runGenSchemas({ repoRoot: opts.root, check: opts.check });
    if (opts.check) {
      if (!res.ok) {
        console.error(
          `[gen-schemas] Schema drift detected in: ${res.drifted.join(', ')}. Run 'node scripts/gen-schemas.mjs --write'.`,
        );
        process.exit(1);
      }
      console.log(`[gen-schemas] OK: ${res.count} schemas up-to-date.`);
    } else {
      console.log(
        `[gen-schemas] Generated ${res.count} schemas (${res.written.length} updated): ${res.files.join(', ')}`,
      );
    }
  } catch (err) {
    console.error(`[gen-schemas] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}
