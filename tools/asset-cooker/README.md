# `@3engine` Offline Asset Cooker (`tools/asset-cooker`)

Conditioning pipeline for GPU-ready `.glb` (`EXT_meshopt_compression` + `KHR_mesh_quantization`) and `.ktx2` (Basis Universal UASTC+Zstd & ETC1S) streaming assets consumed by `@3engine/renderer-webgpu`.

## Prerequisites

- **Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`** (see [`.nvmrc`](../../.nvmrc)) and **`pnpm install`** (provides the Wasm `meshoptimizer` package resolved via `packages/renderer-webgpu` for `--self-test`).
- **External native binaries on `PATH`** (required only for external transcoding commands):
  - **Khronos `toktx`** ([KTX-Software](https://github.com/KhronosGroup/KTX-Software)) — required for `--cook-ktx2`.
  - **`gltfpack`** ([meshoptimizer](https://github.com/zeux/meshoptimizer)) — required for `--cook-gltf`.

## Security & Input Validation

- Rejects unknown flags, conflicting commands, unexpected positional arguments, and path arguments beginning with `-` to prevent CLI flag injection when spawning `toktx` or `gltfpack`.
- Propagates non-zero exit codes whenever an external binary fails or is terminated by a signal (`res.status ?? 1`).
- Validates that input files exist before invoking external binaries, restricts `--mode` strictly to `uastc` or `etc1s`, and restricts `--colorspace` to `srgb` or `linear` (`--normal-map` enforces linear OETF and passes `--normal_mode`).
- Resolves `meshoptimizer` via `pathToFileURL()` for cross-platform Windows, macOS, and Linux compatibility.

## Commands

Run via the workspace script `pnpm cook:asset <args>` (no npm-style `--` separator needed in pnpm 10) or directly with `node tools/asset-cooker/cli.mjs`:

```powershell
# 0. Display usage and flags
pnpm cook:asset --help

# 1. Self-test built-in Wasm meshoptimizer 16B quantization + EXT_meshopt_compression + LOD cascade
pnpm cook:asset --self-test

# 2. Inspect a cooked .ktx2 supercompression & mip pyramid header
pnpm cook:asset --inspect-ktx2 path/to/normal.ktx2

# 3. Cook Tangent-Space Normal Map to Basis UASTC + Zstd level 18 (linear OETF + --normal_mode)
pnpm cook:asset --cook-ktx2 raw_normal.png out_normal.ktx2 --mode uastc --colorspace linear --normal-map

# 4. Cook Linear ORM Map to Basis UASTC + Zstd level 18
pnpm cook:asset --cook-ktx2 raw_orm.png out_orm.ktx2 --mode uastc --colorspace linear

# 5. Cook sRGB Albedo to Basis ETC1S (-> BC1/BC3 / ETC2, 4-8 bpp)
pnpm cook:asset --cook-ktx2 raw_albedo.png out_albedo.ktx2 --mode etc1s --colorspace srgb

# 6. Cook glTF / GLB with gltfpack meshopt compression + 16-byte quantized attributes
pnpm cook:asset --cook-gltf raw_model.glb cooked_model.glb
```
