# Gerry Engine Offline Asset Cooker (`tools/asset-cooker`)

Conditioning pipeline for GPU-ready `.glb` (`EXT_meshopt_compression` + `KHR_mesh_quantization`), `.ktx2` textures (Basis Universal UASTC+Zstd & ETC1S), **GCOL v1** static collision blobs (`--cook-collision`), and **soft-body Vertex Animation Textures (VAT)** (`--cook-vat`) consumed by `@gerry-engine/renderer-webgpu` and `gerry-sim`.

## Prerequisites

- **Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`** (see [`.nvmrc`](../../.nvmrc)) and **`pnpm install`** (provides the Wasm `meshoptimizer` package resolved via `packages/renderer-webgpu`).
- **External native binaries on `PATH`** (required only for external transcoding commands):
  - **Khronos `toktx`** ([KTX-Software](https://github.com/KhronosGroup/KTX-Software)) — required for `--cook-ktx2`.
  - **`gltfpack`** ([meshoptimizer](https://github.com/zeux/meshoptimizer)) — required for `--cook-gltf`.

## Security & Input Validation

- Rejects unknown flags, conflicting commands, duplicate conflicting option values, unexpected positional arguments, NUL / ASCII control characters in paths, and path arguments beginning with `-` to prevent CLI flag injection.
- Supports POSIX `--` end-of-options parsing and an optional `--root <dir>` containment boundary across all inputs, derived outputs, material dictionaries, and manifest references.
- Refuses in-place overwrites when canonicalized input and output paths resolve to the same file.
- Shared GLB reader (`tools/asset-cooker/gltf/read-glb.mjs`) validates GLB chunk boundaries, accessor strides/bounds, node hierarchy cycles, and rejects Draco, sparse accessors, external `.bin` URIs, and `CUBICSPLINE` samplers.
- Inspects `.ktx2` headers by reading only the leading 80 bytes (`openSync` + `readSync` + `fstatSync`).

## Commands

Run via `pnpm cook:asset <args>` or directly with `node tools/asset-cooker/cli.mjs`:

```powershell
# 0. Display usage and flags
pnpm cook:asset --help

# 1. Self-test meshoptimizer quantization/LOD + GCOL v1 collision + VAT KTX2 pipelines
pnpm cook:asset --self-test

# 2. Inspect a cooked .ktx2 header
pnpm cook:asset --inspect-ktx2 path/to/normal.ktx2

# 3. Cook 3-Channel Tangent-Space Normal Map to Basis UASTC + Zstd level 18
pnpm cook:asset --cook-ktx2 raw_normal.png out_normal.ktx2 --mode uastc --colorspace linear --normal-map

# 4. Cook Static Collision (3D Blender GLB -> GCOL v1)
pnpm cook:asset --cook-collision level.col.glb level.gcol --profile desktop --materials assets/collision-materials.json

# 5. Cook Static Collision (2D Tiled / LDtk -> GCOL v1 DIM2)
pnpm cook:asset --cook-collision map.tmj map.gcol --dim 2 --ppm 32
pnpm cook:asset --cook-collision world.ldtk world.gcol --dim 2 --ppm 32 --ldtk-map "1=concrete,2=glass"

# 6. Verify deterministic GCOL output in CI
pnpm cook:asset --cook-collision level.col.glb level.gcol --check

# 7. Cook Soft-Body VAT (Rigged indexed GLB -> mesh.glb + pos/nrm KTX2 + gerry.vat/1 JSON)
pnpm cook:asset --cook-vat zombie.glb out/zombie --clips idle:loop,walk:loop,attack:once --fps 30 --budget desktop --root-motion strip-xz

# 8. Inspect & verify cooked VAT manifest + KTX2 payloads
pnpm cook:asset --inspect-vat out/zombie.vat.json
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
