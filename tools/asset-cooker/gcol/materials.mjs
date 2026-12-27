/**
 * Material table loader and validator for `assets/collision-materials.json`.
 */
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  GCOL_MAT_FLAG_ENCLOSURE_WALL,
  SURFACE_CLASS_MAP,
  fnv1a32,
} from './constants.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
export const DEFAULT_MATERIALS_PATH = resolve(
  __dirname,
  '../../../assets/collision-materials.json',
);

function parseSurfaceClass(surface, matName) {
  if (typeof surface === 'number') {
    if (!Number.isInteger(surface) || surface < 0 || surface > 255) {
      throw new Error(`Material '${matName}' surface class (${surface}) must be an integer 0..255.`);
    }
    return surface;
  }
  if (typeof surface === 'string') {
    const key = surface.toLowerCase();
    if (Object.prototype.hasOwnProperty.call(SURFACE_CLASS_MAP, key)) {
      return SURFACE_CLASS_MAP[key];
    }
    throw new Error(`Material '${matName}' has unknown surface class '${surface}'.`);
  }
  return 0;
}

export function loadCollisionMaterials(filePath = DEFAULT_MATERIALS_PATH) {
  const rawText = readFileSync(filePath, 'utf8');
  const parsed = JSON.parse(rawText);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid collision materials JSON in ${filePath}: expected object.`);
  }

  const table = new Map();
  for (const [name, def] of Object.entries(parsed)) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) {
      throw new Error(`Invalid material definition for '${name}' in ${filePath}.`);
    }
    const absorption = def.absorption ?? 0.55;
    const tauMm = def.tau_mm ?? 0;
    const friction = def.friction ?? 0.75;
    const restitution = def.restitution ?? 0.2;
    const enclosure = Boolean(def.enclosure ?? false);
    const surfaceClass = parseSurfaceClass(def.surface ?? 0, name);

    if (!Number.isFinite(absorption) || absorption < 0 || absorption > 1) {
      throw new Error(`Material '${name}' absorption (${absorption}) must be in [0, 1].`);
    }
    if (!Number.isInteger(tauMm) || tauMm < 0 || tauMm > 65535) {
      throw new Error(`Material '${name}' tau_mm (${tauMm}) must be integer in [0, 65535].`);
    }
    if (!Number.isFinite(friction) || friction < 0 || friction > 2.55) {
      throw new Error(`Material '${name}' friction (${friction}) must be in [0, 2.55].`);
    }
    if (!Number.isFinite(restitution) || restitution < 0 || restitution > 1) {
      throw new Error(`Material '${name}' restitution (${restitution}) must be in [0, 1].`);
    }

    table.set(name, {
      name,
      nameHash: fnv1a32(name),
      absorptionU16: Math.round(absorption * 65535),
      tauMm,
      frictionU8: Math.round(friction * 100),
      restitutionU8: Math.round(restitution * 255),
      surfaceClass,
      matFlags: enclosure ? GCOL_MAT_FLAG_ENCLOSURE_WALL : 0,
    });
  }

  if (!table.has('default')) {
    table.set('default', {
      name: 'default',
      nameHash: fnv1a32('default'),
      absorptionU16: Math.round(0.55 * 65535),
      tauMm: 0,
      frictionU8: 75,
      restitutionU8: 51,
      surfaceClass: 0,
      matFlags: 0,
    });
  }

  return table;
}
