/**
 * GCOL v1 Collision Cooker entrypoint (`--cook-collision`).
 * Supports `.glb` (3D Blender collision), `.tmj` (Tiled JSON 2D), and `.ldtk` (LDtk JSON 2D).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname } from 'node:path';
import { readGlbFile } from '../gltf/read-glb.mjs';
import { extractCollisionShapesFromLdtk, extractCollisionShapesFromTiled } from './cook-2d.mjs';
import { extractCollisionShapesFromGlb } from './cook-glb.mjs';
import { DEFAULT_MATERIALS_PATH, loadCollisionMaterials } from './materials.mjs';
import { buildGcolArtifacts, inspectGcolBuffer } from './write-gcol.mjs';

export { inspectGcolBuffer } from './write-gcol.mjs';
export { loadCollisionMaterials, DEFAULT_MATERIALS_PATH } from './materials.mjs';
export { computeConvexHull3D } from './quickhull.mjs';
export {
  earClipTriangulate2D,
  greedyMergeIntGridRects,
  normalizeSimplePolygonCCW,
  partitionPolygonHertelMehlhorn,
} from './poly2d.mjs';
export * from './constants.mjs';

function detectInputFormat(inPath, rawTextIfJson) {
  const ext = extname(inPath).toLowerCase();
  if (ext === '.glb') return 'glb';
  if (ext === '.tmj') return 'tiled';
  if (ext === '.ldtk') return 'ldtk';
  if (ext === '.json') {
    const parsed = JSON.parse(rawTextIfJson);
    if (parsed && typeof parsed === 'object') {
      if (parsed.tiledversion !== undefined || (Array.isArray(parsed.layers) && parsed.type === 'map')) {
        return 'tiled';
      }
      if (Array.isArray(parsed.levels) && (parsed.__header__ !== undefined || parsed.jsonVersion !== undefined)) {
        return 'ldtk';
      }
    }
    throw new Error(`Unable to auto-detect 2D map format from JSON file '${inPath}'. Use .tmj or .ldtk extension.`);
  }
  throw new Error(
    `Unsupported collision input extension '${ext}' on '${inPath}'. Expected .glb, .tmj, or .ldtk.`,
  );
}

function buffersEqual(a, b) {
  if (a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Cooks a `.glb`, `.tmj`, or `.ldtk` source into `<out.gcol>` + `<out.gcol.json>`.
 */
export async function cookCollision(inPath, outPath, options = {}) {
  const profile = options.profile ?? 'desktop';
  const materialsPath = options.materialsPath ?? DEFAULT_MATERIALS_PATH;
  const materialTable = loadCollisionMaterials(materialsPath);

  const ext = extname(inPath).toLowerCase();
  let format;
  let jsonPayload = null;
  if (ext === '.glb') {
    format = 'glb';
  } else {
    const text = readFileSync(inPath, 'utf8');
    format = detectInputFormat(inPath, text);
    jsonPayload = JSON.parse(text);
  }

  let dim = options.dim;
  if (format === 'glb') {
    if (dim === undefined) dim = 3;
    if (dim !== 3) {
      throw new Error('GLB collision input requires --dim 3 (2D maps use Tiled .tmj or LDtk .ldtk).');
    }
  } else {
    if (dim === undefined) dim = 2;
    if (dim !== 2) {
      throw new Error(`${format.toUpperCase()} collision input is 2D and requires --dim 2.`);
    }
  }

  let extracted;
  if (format === 'glb') {
    const glb = await readGlbFile(inPath);
    extracted = extractCollisionShapesFromGlb(glb, materialTable);
  } else if (format === 'tiled') {
    extracted = extractCollisionShapesFromTiled(jsonPayload, materialTable, {
      ppm: options.ppm,
      collisionLayer: options.collisionLayer,
    });
  } else {
    extracted = extractCollisionShapesFromLdtk(jsonPayload, materialTable, {
      ppm: options.ppm,
      ldtkMap: options.ldtkMap,
    });
  }

  const { blob, manifest } = buildGcolArtifacts(extracted.shapes, materialTable, {
    dim,
    profile,
    warnings: extracted.warnings,
  });

  const manifestPath = `${outPath}.json`;
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;

  if (options.check) {
    if (!existsSync(outPath)) {
      throw new Error(`--check failed: missing cooked GCOL file '${outPath}'.`);
    }
    if (!existsSync(manifestPath)) {
      throw new Error(`--check failed: missing GCOL manifest file '${manifestPath}'.`);
    }
    const existingBlob = readFileSync(outPath);
    if (!buffersEqual(existingBlob, blob)) {
      throw new Error(`--check failed: '${outPath}' differs from freshly cooked deterministic GCOL output.`);
    }
    const existingManifest = readFileSync(manifestPath, 'utf8');
    if (existingManifest !== manifestText) {
      throw new Error(`--check failed: '${manifestPath}' differs from freshly cooked manifest.`);
    }
    return { blob, manifest, outPath, manifestPath, checked: true };
  }

  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, blob);
  writeFileSync(manifestPath, manifestText, 'utf8');
  return { blob, manifest, outPath, manifestPath, checked: false };
}
