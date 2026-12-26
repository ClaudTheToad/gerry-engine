# `@3engine` Offline Asset Cooker (`tools/asset-cooker`)

Conditioning pipeline for GPU-ready `.glb` (`EXT_meshopt_compression` + `KHR_mesh_quantization`) and `.ktx2` (Basis Universal UASTC+Zstd & ETC1S) streaming assets consumed by `@3engine/renderer-webgpu`.

## Prerequisites

- **Node.js `>= 22.0.0`** and **`pnpm install`** (provides the Wasm `meshoptimizer` package resolved via `packages/renderer-webgpu` for `--self-test`).
- **External native binaries on `PATH`** (required only for external transcoding commands):
  - **Khronos `toktx`** ([KTX-Software](https://github.com/KhronosGroup/KTX-Software)) — required for `--cook-ktx2`.
  - **`gltfpack`** ([meshoptimizer](https://github.com/zeux/meshoptimizer)) — required for `--cook-gltf`.

## Security & Input Validation

- Rejects path arguments beginning with `-` to prevent CLI flag injection when spawning `toktx` or `gltfpack`.
- Validates that input files exist before invoking external binaries and restricts `--mode` strictly to `uastc` or `etc1s`.
- Resolves `meshoptimizer` via `pathToFileURL()` for cross-platform Windows, macOS, and Linux compatibility.

## Commands

Run via the workspace script `pnpm cook:asset -- <args>` or directly with `node tools/asset-cooker/cli.mjs`:

```powershell
# 0. Display usage and flags
pnpm cook:asset -- --help

# 1. Self-test built-in Wasm meshoptimizer 16B quantization + EXT_meshopt_compression + LOD cascade
pnpm cook:asset -- --self-test

# 2. Inspect a cooked .ktx2 supercompression & mip pyramid header
pnpm cook:asset -- --inspect-ktx2 path/to/normal.ktx2

# 3. Cook Normal / ORM / Hero Albedo to Basis UASTC + Zstd level 18 (-> BC7 Desktop / ASTC 4x4 Mobile, 8 bpp)
pnpm cook:asset -- --cook-ktx2 raw_normal.png out_normal.ktx2 --mode uastc

# 4. Cook Secondary Albedo / Masks to Basis ETC1S (-> BC1/BC3 / ETC2, 4-8 bpp)
pnpm cook:asset -- --cook-ktx2 raw_albedo.png out_albedo.ktx2 --mode etc1s

# 5. Cook glTF / GLB with gltfpack meshopt compression + 16-byte quantized attributes
pnpm cook:asset -- --cook-gltf raw_model.glb cooked_model.glb
```
