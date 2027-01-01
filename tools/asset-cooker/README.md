# Gerry Engine Offline Asset Cooker (`tools/asset-cooker`)

Conditioning pipeline (`v0.6.1`) for GPU-ready `.glb` meshes (**native `--cook-mesh` 3-tier LODs + meshopt quantization + `--specular-aa`** or external `gltfpack`), `.ktx2` textures (Basis Universal UASTC+Zstd & ETC1S), **GCOL v1** static collision blobs (`--cook-collision`), **soft-body Vertex Animation Textures (VAT)** (`--cook-vat`), and **single-fetch binary `.gscnb` (`gerry.gscene.bin/1`) scene bundles** (`--cook-bundle`, including `.cube` 3D LUT packing) consumed by `@gerry-engine/renderer-webgpu`, `@gerry-engine/gameplay`, and `gerry-sim`.

## Prerequisites

- **Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`** (see [`.nvmrc`](../../.nvmrc)) and **`pnpm install`** (provides the Wasm `meshoptimizer` package resolved via `packages/renderer-webgpu`).
- **External native binaries on `PATH`** (required only for external transcoding commands):
  - **Khronos `toktx`** ([KTX-Software](https://github.com/KhronosGroup/KTX-Software)) — required for `--cook-ktx2`.
  - **`gltfpack`** ([meshoptimizer](https://github.com/zeux/meshoptimizer)) — required only for `--cook-gltf` (`--cook-mesh` uses Wasm `meshoptimizer` directly with zero external binaries).

## Security & Input Validation

- Rejects unknown flags, conflicting commands, duplicate conflicting option values, unexpected positional arguments, NUL / ASCII control characters in paths, and path arguments beginning with `-` to prevent CLI flag injection.
- Supports POSIX `--` end-of-options parsing and an optional `--root <dir>` containment boundary across all inputs, derived outputs, material dictionaries, and manifest references (rejecting symlinks and relative paths escaping `--root`).
- Refuses in-place overwrites when canonicalized input and output paths resolve to the same file.
- Shared GLB reader (`tools/asset-cooker/gltf/read-glb.mjs`) validates GLB chunk boundaries, accessor strides/bounds, node hierarchy cycles, and rejects Draco, sparse accessors, external `.bin` URIs, and `CUBICSPLINE` samplers.
- Inspects `.ktx2` headers by reading only the leading 80 bytes (`openSync` + `readSync` + `fstatSync`).

## Commands (`tools/asset-cooker/cli.mjs`)

Run via `pnpm cook:asset <args>` or directly with `node tools/asset-cooker/cli.mjs`:

```powershell
# 0. Display usage and flags
pnpm cook:asset --help

# 1. Self-test meshoptimizer quantization/LOD + GCOL v1 + VAT KTX2 + .gscnb bundle pipelines
pnpm cook:asset --self-test

# 2. Cook native 3-tier LOD .glb (EXT_meshopt_compression + KHR_mesh_quantization + Specular AA floor, zero gltfpack)
pnpm cook:asset --cook-mesh raw_prop.glb cooked_prop.glb --lods 1.0,0.5,0.25 --specular-aa --check

# 3. Inspect or cook .ktx2 textures (Basis Universal UASTC+Zstd or ETC1S)
pnpm cook:asset --inspect-ktx2 path/to/normal.ktx2
pnpm cook:asset --cook-ktx2 raw_normal.png out_normal.ktx2 --mode uastc --colorspace linear --normal-map

# 4. Cook external gltfpack .glb (requires gltfpack on PATH)
pnpm cook:asset --cook-gltf raw_scene.glb out_scene.glb

# 5. Cook Static Collision (3D Blender GLB -> GCOL v1)
pnpm cook:asset --cook-collision level.col.glb level.gcol --profile desktop --materials assets/collision-materials.json

# 6. Cook Static Collision (2D Tiled .tmj / LDtk .ldtk -> GCOL v1 DIM2)
pnpm cook:asset --cook-collision assets/sector-2d/sector-2d.tmj out/sector-2d.gcol --dim 2 --ppm 32
pnpm cook:asset --cook-collision world.ldtk world.gcol --dim 2 --ppm 32 --ldtk-map "1=concrete,2=glass" --collision-layer Collision

# 7. Verify deterministic GCOL output in CI
pnpm cook:asset --cook-collision level.col.glb level.gcol --check

# 8. Cook Soft-Body VAT (Rigged indexed GLB -> mesh.glb + pos/nrm KTX2 + gerry.vat/1 JSON)
pnpm cook:asset --cook-vat zombie.glb out/zombie --clips idle:loop,walk:loop,attack:once --fps 30 --budget desktop --root-motion strip-xz

# 9. Inspect & verify cooked VAT manifest + KTX2 payloads
pnpm cook:asset --inspect-vat out/zombie.vat.json

# 10. Pack gerry.scene/1 manifest + deduplicated relative assets (including .cube 3D LUTs) into a single-fetch .gscnb container
pnpm cook:asset --cook-bundle assets/foundry/foundry-breach.gscene.json --out apps/sandbox/public/assets/foundry-breach.gscnb --root assets/foundry --check
```

### Verified CLI Flag Reference (`tools/asset-cooker/cli.mjs`)

| Command | Required / Supported Flags | Notes |
| :--- | :--- | :--- |
| `--cook-mesh <in.glb> <out.glb>` | `[--lods 1.0,0.5,0.25]` `[--specular-aa]` `[--check]` `[--root <dir>]` | Native Wasm `meshoptimizer` quantization + 3-tier LOD index cascades (`extras.gerryLods`), preserving hierarchy & PBR materials; `--specular-aa` stamps `extras.gerrySpecularAa: true` and clamps normal-mapped PBR `roughnessFactor >= 0.08` |
| `--cook-bundle <scene.gscene.json> --out <out.gscnb>` | `[--out <out.gscnb>]` `[--check]` `[--root <dir>]` | Also accepts `<scene.gscene.json> <out.gscnb>`; packs `gerry.gscene.bin/1` (32 B header, 16-byte aligned payloads, FNV-1a-64 + per-entry FNV-1a-32) including `.glb`, `.gcol`, `.ktx2`, `.gab`, `.f16z`, and `.cube` LUT assets |
| `--cook-collision <in.glb\|in.tmj\|in.ldtk> <out.gcol>` | `[--dim 2\|3]` `[--profile desktop\|mobile]` `[--ppm <n>]` `[--ldtk-map <spec>]` `[--materials <path>]` `[--collision-layer <name>]` `[--check]` `[--root <dir>]` | Emits deterministic `.gcol` + `.gcol.json` manifest |
| `--cook-vat <in.glb> <outDir>/<name>` | `--clips <spec>` `[--fps <n\|clip=n>]` `[--max-verts <n>]` `[--budget desktop\|mobile]` `[--normals oct8\|none]` `[--precision f16\|f32]` `[--supercompression zstd\|none]` `[--root-motion strip-xz\|strip-xyz\|keep]` `[--event <clip:name@phase>]` `[--lod-mesh <lod1.glb>]` `[--emit-rust <path>]` `[--force-loop]` `[--json-only]` `[--check]` `[--root <dir>]` | Generates `.mesh.glb`, `.vat.pos.ktx2`, `.vat.nrm.ktx2`, `.vat.json` (`gerry.vat/1`) |
| `--inspect-vat <name.vat.json>` | `[--root <dir>]` | Verifies VAT manifest, referenced mesh/KTX2 files, and hashes |
| `--cook-ktx2 <in.png> <out.ktx2>` | `[--mode uastc\|etc1s]` `[--colorspace srgb\|linear]` `[--normal-map]` `[--root <dir>]` | Invokes external `toktx` |
| `--inspect-ktx2 <texture.ktx2>` | `[--root <dir>]` | Reads 80 B KTX2 header |
| `--cook-gltf <in.glb> <out.glb>` | `[--root <dir>]` | Invokes external `gltfpack -cc -kn -km` |
| `--self-test` / `--help` | — | Runs full cooker roundtrip verification or prints usage |

## Scene Manifests (`gerry.scene/1`) & `@gerry-engine/cli` Integration

Full `gerry.scene/1` topology validation (parent DAGs, `.gcol` collision groups, `.vat.json` trees, Look-Dev `environment`, and audio emitters) and single-fetch `.gscnb` bundling are exposed in standalone projects via `@gerry-engine/cli`:

```powershell
# Validate a gerry.scene/1 manifest (and optionally pack .gscnb via --bundle)
gerry cook scene assets/foundry/foundry-breach.gscene.json --root assets/foundry --bundle apps/sandbox/public/assets/foundry-breach.gscnb

# Pack directly with deterministic --check mode
gerry cook bundle assets/foundry/foundry-breach.gscene.json --out apps/sandbox/public/assets/foundry-breach.gscnb --root assets/foundry --check

# Delegate mesh / collision / vat subcommands through `gerry cook`
gerry cook mesh raw_prop.glb cooked_prop.glb --lods 1.0,0.5,0.25 --specular-aa --check
```

## Workspace Asset Layout (`assets/` & `apps/sandbox/public/assets/`)

Source scenes, materials, meshes, textures, and soundbanks live under `assets/` outside `apps/sandbox/public/assets/` so production web builds ship deduplicated single-fetch `.gscnb` bundles without duplicate raw files:

```text
assets/
├── collision-materials.json           # Shared physics/acoustic material dictionary
├── foundry/                           # The Foundry Breach (dim=3) source assets
│   ├── foundry-breach.gscene.json     # Canonical gerry.scene/1 manifest
│   ├── foundry-breach.gcol            # Cooked GCOL v1 static collision
│   ├── foundry-breach.gcol.json       # GCOL verification manifest
│   ├── foundry-env.glb                # Cooked architecture chunk + dynamic door/ring nodes
│   ├── foundry-props.glb              # Cooked physics barrels/crates + LODs
│   ├── foundry-heroes.glb             # Rigged SkinnedMesh heroes
│   ├── foundry-ibl.f16z               # 512x256 HDRI environment map
│   ├── foundry-decal-albedo.png       # Clustered OBB decal atlas albedo
│   ├── foundry-decal-orm.png          # Clustered OBB decal atlas ORM
│   ├── foundry-drone.*                # VAT mesh (.mesh.glb), .vat.json, .ktx2, albedo/emissive PNGs
│   └── *.gab                          # 4 single-entry 48 kHz IMA-ADPCM soundbanks
└── sector-2d/                         # Sector 2D — Tiled Breach (dim=2) source inputs
    ├── sector-2d.tmj                  # Tiled 2D tilemap source
    └── sector-2d.gcol.json            # GCOL verification manifest

apps/sandbox/public/assets/            # Runtime-served showcase artifacts
├── foundry-breach.gscnb               # Single-fetch 3D scene container (18 entries)
├── sector-2d.gscnb                    # Single-fetch 2D scene container
├── sector-2d.gscene.json              # Loose 2D manifest (`?dim=2&bundle=0`)
└── sector-2d.gcol                     # Loose 2D GCOL (`?dim=2&bundle=0`)
```

## Blender Static Collision Authoring Recipe

- Use Blender Collection Exporters: export visual geometry to `level.glb` and hidden collision collection to `level.col.glb` (or use a mixed GLB where collision nodes are filtered by prefix/`extras.gcol`).
- Supported node prefixes:
  - `COL_BOX_*`: oriented bounding box (`OBB`, rejects sheared transforms)
  - `COL_HULL_*`: deterministic 3D QuickHull (`<= 64` vertices, rejects concave inputs)
  - `COL_TRI_*`: triangle mesh (0.1 mm weld, Euler watertight check, auto-split `> 20,000` tris)
  - `COL_ACU_*`: acoustic-only trimesh (requires watertight mesh or `extras.gcol.thickness_mm`)
  - `COL_PHYS_*`: physics-only trimesh
  - `COL_SENS_*`: sensor volume
- Optional node custom property `extras.gcol`: `{ "kind": "box|hull|tri", "material": "concrete", "flags": ["phys","acoustic","toggle","start_disabled","smooth","thin"], "group": "door_main", "thickness_mm": 0 }`, or Blender material named `GCOL_<material>` looked up in `assets/collision-materials.json`.

## License

Licensed under `CC-BY-4.0` ([Creative Commons Attribution 4.0 International](https://creativecommons.org/licenses/by/4.0/)). See [`LICENSE-CC-BY-4.0`](../../LICENSE-CC-BY-4.0) and [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).
