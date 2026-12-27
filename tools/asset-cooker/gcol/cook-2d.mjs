/**
 * 2D Map Collision Importers (Tiled JSON `.tmj`/`.json` and LDtk JSON `.ldtk`)
 * emitting `DIM2` GCOL shapes (`BOX`, `CONVEX_POLY2D`, `POLYLINE2D`).
 */
import {
  GCOL_MAX_COORD_ABS,
  GCOL_SHAPE_FLAG_ACOUSTIC,
  GCOL_SHAPE_FLAG_AXIS_ALIGNED,
  GCOL_SHAPE_FLAG_CLOSED,
  GCOL_SHAPE_FLAG_ONE_WAY,
  GCOL_SHAPE_FLAG_PHYS,
  GCOL_SHAPE_FLAG_SENSOR,
  GCOL_SHAPE_FLAG_START_DISABLED,
  GCOL_SHAPE_FLAG_TOGGLEABLE,
  GcolShapeKind,
  froundClean,
} from './constants.mjs';
import { greedyMergeIntGridRects, partitionPolygonHertelMehlhorn } from './poly2d.mjs';

function parsePropsArray(props) {
  const map = new Map();
  if (!Array.isArray(props)) return map;
  for (const p of props) {
    if (p && typeof p.name === 'string') {
      map.set(p.name, p.value);
    }
  }
  return map;
}

function parse2DFlags(propsMap, defaultFlags, name) {
  let flags = defaultFlags;
  const rawFlags = propsMap.get('flags');
  if (rawFlags !== undefined && rawFlags !== null && rawFlags !== '') {
    flags = 0;
    const list = Array.isArray(rawFlags)
      ? rawFlags
      : String(rawFlags)
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
    for (const f of list) {
      switch (f.toLowerCase()) {
        case 'phys':
          flags |= GCOL_SHAPE_FLAG_PHYS;
          break;
        case 'acoustic':
          flags |= GCOL_SHAPE_FLAG_ACOUSTIC;
          break;
        case 'sensor':
          flags |= GCOL_SHAPE_FLAG_SENSOR | GCOL_SHAPE_FLAG_PHYS;
          break;
        case 'toggle':
        case 'toggleable':
          flags |= GCOL_SHAPE_FLAG_TOGGLEABLE;
          break;
        case 'start_disabled':
          flags |= GCOL_SHAPE_FLAG_START_DISABLED | GCOL_SHAPE_FLAG_TOGGLEABLE;
          break;
        case 'oneway':
        case 'one_way':
          flags |= GCOL_SHAPE_FLAG_ONE_WAY;
          break;
        default:
          throw new Error(`Unknown 2D collision flag '${f}' on '${name}'.`);
      }
    }
  }
  if (propsMap.get('oneway') === true || propsMap.get('one_way') === true) {
    flags |= GCOL_SHAPE_FLAG_ONE_WAY;
  }
  if (propsMap.get('sensor') === true) {
    flags |= GCOL_SHAPE_FLAG_SENSOR | GCOL_SHAPE_FLAG_PHYS;
  }
  if (propsMap.get('toggle') === true || propsMap.get('toggleable') === true) {
    flags |= GCOL_SHAPE_FLAG_TOGGLEABLE;
  }
  if (propsMap.get('start_disabled') === true) {
    flags |= GCOL_SHAPE_FLAG_START_DISABLED | GCOL_SHAPE_FLAG_TOGGLEABLE;
  }
  const group = propsMap.get('group');
  if (typeof group === 'string' && group.length > 0) {
    flags |= GCOL_SHAPE_FLAG_TOGGLEABLE;
  }
  return flags;
}

function assert2DCoord(x, y, name) {
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > GCOL_MAX_COORD_ABS || Math.abs(y) > GCOL_MAX_COORD_ABS) {
    throw new Error(`2D coordinate out of bounds (${x}, ${y}) on '${name}'.`);
  }
}

function build2DAabb(pts) {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const [x, y] of pts) {
    assert2DCoord(x, y, '2D vertex');
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  }
  return {
    aabbMin: [froundClean(minX), froundClean(minY), 0],
    aabbMax: [froundClean(maxX), froundClean(maxY), 0],
  };
}

function normalizeAngleRad(rad) {
  let a = rad % (Math.PI * 2);
  if (a > Math.PI) a -= Math.PI * 2;
  if (a <= -Math.PI) a += Math.PI * 2;
  return Math.abs(a) < 1e-7 ? 0 : a;
}

function make2DBoxShape(name, cx, cy, hx, hy, angleRad, materialName, flags, groupName, thicknessOverrideMm) {
  assert2DCoord(cx, cy, name);
  const normAngle = normalizeAngleRad(angleRad);
  const isAxisAligned = normAngle === 0;
  const halfAngle = normAngle * 0.5;
  const qz = isAxisAligned ? 0 : Math.sin(halfAngle);
  const qw = isAxisAligned ? 1 : Math.cos(halfAngle);

  const cosA = Math.cos(normAngle);
  const sinA = Math.sin(normAngle);
  const ex = Math.abs(cosA) * hx + Math.abs(sinA) * hy;
  const ey = Math.abs(sinA) * hx + Math.abs(cosA) * hy;

  let finalFlags = flags | GCOL_SHAPE_FLAG_CLOSED;
  if (isAxisAligned) finalFlags |= GCOL_SHAPE_FLAG_AXIS_ALIGNED;

  return {
    name,
    kind: GcolShapeKind.Box,
    materialName,
    flags: finalFlags,
    groupName,
    thicknessOverrideMm,
    aabbMin: [froundClean(cx - ex), froundClean(cy - ey), 0],
    aabbMax: [froundClean(cx + ex), froundClean(cy + ey), 0],
    vertices: [],
    indices: [],
    box: {
      center: [froundClean(cx), froundClean(cy), 0],
      halfExtents: [froundClean(hx), froundClean(hy), 0],
      quatXyzw: [0, 0, froundClean(qz), froundClean(qw)],
      angleRad: froundClean(normAngle),
    },
    triCount: 0,
  };
}

/**
 * Extracts `DIM2` GCOL shapes from a parsed Tiled JSON map (`.tmj` / `.json`).
 */
export function extractCollisionShapesFromTiled(tiledJson, materialTable, options = {}) {
  if (!tiledJson || typeof tiledJson !== 'object' || Array.isArray(tiledJson)) {
    throw new Error('Invalid Tiled JSON map: expected root object.');
  }
  if (tiledJson.infinite === true) {
    throw new Error('Infinite Tiled maps are not supported in GCOL v1.');
  }

  const mapProps = parsePropsArray(tiledJson.properties);
  const ppm = options.ppm ?? Number(mapProps.get('ppm') ?? 32);
  if (!Number.isFinite(ppm) || ppm <= 0) {
    throw new Error(`Invalid Tiled pixels-per-meter (--ppm=${ppm}); must be > 0.`);
  }
  const layerNameFilter = options.collisionLayer ?? 'collision';

  const shapes = [];
  const warnings = [];

  function walkLayers(layers) {
    if (!Array.isArray(layers)) return;
    for (const layer of layers) {
      if (!layer || typeof layer !== 'object') continue;
      if (layer.type === 'group' && Array.isArray(layer.layers)) {
        walkLayers(layer.layers);
        continue;
      }
      if (layer.type !== 'objectgroup') continue;

      const lProps = parsePropsArray(layer.properties);
      const isCollisionLayer =
        layer.name === layerNameFilter || lProps.get('collision') === true;
      if (!isCollisionLayer) continue;

      const objects = Array.isArray(layer.objects) ? layer.objects : [];
      for (let oIdx = 0; oIdx < objects.length; oIdx++) {
        const obj = objects[oIdx];
        if (!obj || typeof obj !== 'object') continue;
        const baseName = obj.name && obj.name.length > 0
          ? obj.name
          : `tiled_${layer.name}_${obj.id ?? oIdx}`;

        if (obj.ellipse === true) {
          throw new Error(`Tiled ellipse object '${baseName}' is not supported in GCOL v1.`);
        }
        if (obj.point === true) {
          warnings.push(`Skipping Tiled point object '${baseName}' (non-collider).`);
          continue;
        }

        const oProps = parsePropsArray(obj.properties);
        const materialName = String(oProps.get('material') ?? lProps.get('material') ?? 'default');
        if (!materialTable.has(materialName)) {
          throw new Error(`Unknown collision material '${materialName}' on Tiled object '${baseName}'.`);
        }
        const groupName = String(oProps.get('group') ?? lProps.get('group') ?? '');
        const thicknessOverrideMm = Number(oProps.get('thickness_mm') ?? 0);
        if (!Number.isInteger(thicknessOverrideMm) || thicknessOverrideMm < 0 || thicknessOverrideMm > 65535) {
          throw new Error(`Invalid thickness_mm (${thicknessOverrideMm}) on Tiled object '${baseName}'.`);
        }

        const defaultFlags = GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_ACOUSTIC;
        const flags = parse2DFlags(oProps, defaultFlags, baseName);

        const ox = Number(obj.x ?? 0);
        const oy = Number(obj.y ?? 0);
        const rotDeg = Number(obj.rotation ?? 0);
        if (!Number.isFinite(ox) || !Number.isFinite(oy) || !Number.isFinite(rotDeg)) {
          throw new Error(`Non-finite transform on Tiled object '${baseName}'.`);
        }
        const thetaScreen = (rotDeg * Math.PI) / 180;
        const cosS = Math.cos(thetaScreen);
        const sinS = Math.sin(thetaScreen);

        const toWorldXY = (lx, ly) => {
          const sx = ox + lx * cosS - ly * sinS;
          const sy = oy + lx * sinS + ly * cosS;
          return [sx / ppm, -sy / ppm];
        };

        if (Array.isArray(obj.polygon)) {
          const worldPts = obj.polygon.map((p) => toWorldXY(Number(p.x), Number(p.y)));
          const convexParts = partitionPolygonHertelMehlhorn(worldPts, baseName);
          for (let partIdx = 0; partIdx < convexParts.length; partIdx++) {
            const poly = convexParts[partIdx];
            const partName = convexParts.length === 1 ? baseName : `${baseName}#part${partIdx}`;
            const { aabbMin, aabbMax } = build2DAabb(poly);
            const flatVerts = new Float32Array(poly.length * 2);
            for (let i = 0; i < poly.length; i++) {
              flatVerts[i * 2] = froundClean(poly[i][0]);
              flatVerts[i * 2 + 1] = froundClean(poly[i][1]);
            }
            shapes.push({
              name: partName,
              kind: GcolShapeKind.ConvexPoly2D,
              materialName,
              flags: flags | GCOL_SHAPE_FLAG_CLOSED,
              groupName,
              thicknessOverrideMm,
              aabbMin,
              aabbMax,
              vertices: flatVerts,
              indices: new Uint16Array(0),
              box: null,
              triCount: 0,
            });
          }
          continue;
        }

        if (Array.isArray(obj.polyline)) {
          if (obj.polyline.length < 2) {
            throw new Error(`Tiled polyline '${baseName}' must have at least 2 points.`);
          }
          const worldPts = obj.polyline.map((p) => toWorldXY(Number(p.x), Number(p.y)));
          const { aabbMin, aabbMax } = build2DAabb(worldPts);
          const flatVerts = new Float32Array(worldPts.length * 2);
          for (let i = 0; i < worldPts.length; i++) {
            flatVerts[i * 2] = froundClean(worldPts[i][0]);
            flatVerts[i * 2 + 1] = froundClean(worldPts[i][1]);
          }
          const segCount = worldPts.length - 1;
          const flatIndices = new Uint16Array(segCount * 2);
          for (let s = 0; s < segCount; s++) {
            flatIndices[s * 2] = s;
            flatIndices[s * 2 + 1] = s + 1;
          }
          shapes.push({
            name: baseName,
            kind: GcolShapeKind.Polyline2D,
            materialName,
            flags: flags & ~GCOL_SHAPE_FLAG_CLOSED,
            groupName,
            thicknessOverrideMm,
            aabbMin,
            aabbMax,
            vertices: flatVerts,
            indices: flatIndices,
            box: null,
            triCount: 0,
          });
          continue;
        }

        // Rectangle (default Tiled object)
        const w = Number(obj.width ?? 0);
        const h = Number(obj.height ?? 0);
        if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
          throw new Error(`Tiled rectangle '${baseName}' must have positive width and height.`);
        }
        const [cx, cy] = toWorldXY(w * 0.5, h * 0.5);
        shapes.push(
          make2DBoxShape(
            baseName,
            cx,
            cy,
            (w * 0.5) / ppm,
            (h * 0.5) / ppm,
            -thetaScreen,
            materialName,
            flags,
            groupName,
            thicknessOverrideMm,
          ),
        );
      }
    }
  }

  walkLayers(tiledJson.layers);

  if (shapes.length === 0) {
    throw new Error(
      `No collision shapes found in Tiled map (expected objectgroup layer named '${layerNameFilter}' or with property collision=true).`,
    );
  }
  return { shapes, warnings };
}

export function parseLdtkMaterialMap(spec) {
  const map = new Map();
  if (!spec) return map;
  for (const pair of String(spec).split(',')) {
    const trimmed = pair.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0 || eqIdx === trimmed.length - 1) {
      throw new Error(`Invalid --ldtk-map entry '${trimmed}'; expected <int>=<material>.`);
    }
    const val = Number(trimmed.slice(0, eqIdx).trim());
    const mat = trimmed.slice(eqIdx + 1).trim();
    if (!Number.isInteger(val) || val <= 0) {
      throw new Error(`Invalid IntGrid key '${trimmed.slice(0, eqIdx)}' in --ldtk-map; expected positive integer.`);
    }
    map.set(val, mat);
  }
  return map;
}

/**
 * Extracts `DIM2` GCOL shapes from a parsed LDtk JSON project (`.ldtk`).
 */
export function extractCollisionShapesFromLdtk(ldtkJson, materialTable, options = {}) {
  if (!ldtkJson || typeof ldtkJson !== 'object' || Array.isArray(ldtkJson)) {
    throw new Error('Invalid LDtk JSON: expected root object.');
  }
  const ppm = options.ppm ?? 32;
  if (!Number.isFinite(ppm) || ppm <= 0) {
    throw new Error(`Invalid LDtk pixels-per-meter (--ppm=${ppm}); must be > 0.`);
  }
  const ldtkMatMap = parseLdtkMaterialMap(options.ldtkMap);
  for (const matName of ldtkMatMap.values()) {
    if (!materialTable.has(matName)) {
      throw new Error(`Unknown collision material '${matName}' in --ldtk-map.`);
    }
  }

  const levels = Array.isArray(ldtkJson.levels) ? ldtkJson.levels : [];
  const shapes = [];
  const warnings = [];

  for (let lIdx = 0; lIdx < levels.length; lIdx++) {
    const level = levels[lIdx];
    const levelId = level.identifier ?? `level_${lIdx}`;
    const levelWorldX = Number(level.worldX ?? 0);
    const levelWorldY = Number(level.worldY ?? 0);
    const layerInstances = Array.isArray(level.layerInstances) ? level.layerInstances : [];

    for (const layer of layerInstances) {
      if (!layer || typeof layer !== 'object') continue;

      if (layer.__type === 'IntGrid' || (Array.isArray(layer.intGridCsv) && layer.intGridCsv.length > 0)) {
        const cWid = Number(layer.__cWid);
        const cHei = Number(layer.__cHei);
        const gridSize = Number(layer.__gridSize);
        if (!Number.isInteger(cWid) || !Number.isInteger(cHei) || cWid <= 0 || cHei <= 0 || !(gridSize > 0)) {
          throw new Error(`Invalid IntGrid dimensions in LDtk level '${levelId}'.`);
        }
        const offsetPxX = levelWorldX + Number(layer.__pxTotalOffsetX ?? 0);
        const offsetPxY = levelWorldY + Number(layer.__pxTotalOffsetY ?? 0);
        const rects = greedyMergeIntGridRects(layer.intGridCsv, cWid, cHei);

        for (let rIdx = 0; rIdx < rects.length; rIdx++) {
          const r = rects[rIdx];
          let materialName = ldtkMatMap.get(r.value);
          if (!materialName) {
            if (ldtkMatMap.size === 0 && r.value === 1) {
              materialName = 'default';
            } else {
              throw new Error(
                `Unmapped LDtk IntGrid value ${r.value} in '${levelId}/${layer.__identifier ?? 'IntGrid'}'; pass --ldtk-map "${r.value}=<material>".`,
              );
            }
          }
          const pxW = r.w * gridSize;
          const pxH = r.h * gridSize;
          const cx = (offsetPxX + r.x * gridSize + pxW * 0.5) / ppm;
          const cy = -(offsetPxY + r.y * gridSize + pxH * 0.5) / ppm;
          const hx = (pxW * 0.5) / ppm;
          const hy = (pxH * 0.5) / ppm;
          const name = `ldtk_${levelId}_${layer.__identifier ?? 'intgrid'}_${r.value}_${rIdx}`;

          shapes.push(
            make2DBoxShape(
              name,
              cx,
              cy,
              hx,
              hy,
              0,
              materialName,
              GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_ACOUSTIC,
              '',
              0,
            ),
          );
        }
      }

      if (layer.__type === 'Entities' || Array.isArray(layer.entityInstances)) {
        const offsetPxX = levelWorldX + Number(layer.__pxTotalOffsetX ?? 0);
        const offsetPxY = levelWorldY + Number(layer.__pxTotalOffsetY ?? 0);
        const gridSize = Number(layer.__gridSize ?? 16);
        const entities = Array.isArray(layer.entityInstances) ? layer.entityInstances : [];

        for (let eIdx = 0; eIdx < entities.length; eIdx++) {
          const ent = entities[eIdx];
          if (!ent || typeof ent !== 'object') continue;
          const ident = String(ent.__identifier ?? '');
          const fields = new Map();
          if (Array.isArray(ent.fieldInstances)) {
            for (const f of ent.fieldInstances) {
              if (f && typeof f.__identifier === 'string') {
                fields.set(f.__identifier, f);
              }
            }
          }

          const hasPointArray = Array.from(fields.values()).find(
            (f) =>
              (f.__type === 'Array<Point>' || f.__identifier?.toLowerCase() === 'polygon' || f.__identifier?.toLowerCase() === 'points') &&
              Array.isArray(f.__value),
          );
          if (ident !== 'Collider' && !ident.startsWith('COL_') && !hasPointArray) {
            continue;
          }

          const baseName = `ldtk_${levelId}_${ident || 'Collider'}_${ent.iid ?? eIdx}`;
          const materialName = String(fields.get('material')?.__value ?? 'default');
          if (!materialTable.has(materialName)) {
            throw new Error(`Unknown collision material '${materialName}' on LDtk entity '${baseName}'.`);
          }
          const groupName = String(fields.get('group')?.__value ?? '');
          const sensor = fields.get('sensor')?.__value === true;
          const oneway = fields.get('oneway')?.__value === true;
          let flags = sensor
            ? GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_SENSOR
            : GCOL_SHAPE_FLAG_PHYS | GCOL_SHAPE_FLAG_ACOUSTIC;
          if (oneway) flags |= GCOL_SHAPE_FLAG_ONE_WAY;
          if (groupName) flags |= GCOL_SHAPE_FLAG_TOGGLEABLE;

          if (hasPointArray && hasPointArray.__value.length >= 3) {
            const worldPts = hasPointArray.__value.map((pt) => {
              const gx = Number(pt.cx ?? 0) * gridSize + gridSize * 0.5;
              const gy = Number(pt.cy ?? 0) * gridSize + gridSize * 0.5;
              return [(offsetPxX + gx) / ppm, -(offsetPxY + gy) / ppm];
            });
            const convexParts = partitionPolygonHertelMehlhorn(worldPts, baseName);
            for (let partIdx = 0; partIdx < convexParts.length; partIdx++) {
              const poly = convexParts[partIdx];
              const partName = convexParts.length === 1 ? baseName : `${baseName}#part${partIdx}`;
              const { aabbMin, aabbMax } = build2DAabb(poly);
              const flatVerts = new Float32Array(poly.length * 2);
              for (let i = 0; i < poly.length; i++) {
                flatVerts[i * 2] = froundClean(poly[i][0]);
                flatVerts[i * 2 + 1] = froundClean(poly[i][1]);
              }
              shapes.push({
                name: partName,
                kind: GcolShapeKind.ConvexPoly2D,
                materialName,
                flags: flags | GCOL_SHAPE_FLAG_CLOSED,
                groupName,
                thicknessOverrideMm: 0,
                aabbMin,
                aabbMax,
                vertices: flatVerts,
                indices: new Uint16Array(0),
                box: null,
                triCount: 0,
              });
            }
          } else {
            const px = Array.isArray(ent.px) ? ent.px : [0, 0];
            const w = Number(ent.width ?? 0);
            const h = Number(ent.height ?? 0);
            if (!(w > 0) || !(h > 0)) {
              throw new Error(`LDtk Collider entity '${baseName}' requires positive width/height.`);
            }
            const cx = (offsetPxX + Number(px[0]) + w * 0.5) / ppm;
            const cy = -(offsetPxY + Number(px[1]) + h * 0.5) / ppm;
            shapes.push(
              make2DBoxShape(
                baseName,
                cx,
                cy,
                (w * 0.5) / ppm,
                (h * 0.5) / ppm,
                0,
                materialName,
                flags,
                groupName,
                0,
              ),
            );
          }
        }
      }
    }
  }

  if (shapes.length === 0) {
    throw new Error('No collision shapes found in LDtk file.');
  }
  return { shapes, warnings };
}
