# Reference: Scenes, Cooking, Atomic Patching & Inspection

## Atomic Scene Patching (`gerry.scene/1`)

- Never rewrite large `.gscene.json` files blindly when targeted edits suffice; use `gerry scene patch`:
  - Operations: `upsert_entity`, `remove_entity`, `move_entity` (`position` or `delta`), `set_static_chunk`, `set_light`, `set_camera`, `set_audio_emitter`.
  - Guards: rejects prototype-pollution keys (`__proto__`, `constructor`, `prototype`), enforces `--root` confinement, and validates against `gerry-scene.v1.schema.json` + SAT overlap checks before write (`--dry-run` supported).
  - PowerShell 5.1 tip: prefer `--ops-file ops.json` (avoids PowerShell quote stripping on JSON arguments) or escape inner quotes cleanly:

```powershell
# Preferred on Windows PowerShell 5.1 (`ops.json` contains [{"op":"move_entity","id":"crate-1","position":[2,1,-3]}]):
gerry scene patch scenes/arena.gscene.json --ops-file ops.json --strict --json
```

## Passive Inspection & Filters

- `gerry inspect <path> --strict --json` supports `.gscene.json`, `.gscnb`, `.glb`, `.gcol`, `.ktx2`, and `.vat.json` without executing user JS.
- Filter large scenes without hitting the 50-entry `ot` cap:
  - `--entity <id>`
  - `--kind <kind>`
  - `--aabb <minX,minY,minZ,maxX,maxY,maxZ>`

## Cooking & Cooker Parity

- Scene & bundle: `gerry cook scene <scene.gscene.json> --strict --json` | `gerry cook bundle <scene.gscene.json> --out <out.gscnb> --json`
- Assets: `gerry cook <collision|vat|mesh|ktx2|gltf> <in> <out> --json` | `gerry cook self-test --json`
- Monorepo invariant: after editing `tools/asset-cooker/`, `assets/collision-materials.json`, or `packages/renderer-webgpu/src/asset-cooker-core.ts`, run `node scripts/build-packages.mjs --sync-cooker-only` to maintain SHA-256 parity with `packages/cli/cooker/`.
