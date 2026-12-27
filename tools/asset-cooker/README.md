# Gerry Engine Offline Asset Cooker (`tools/asset-cooker`)

Conditioning pipeline for desktop & mobile GPU-ready `.glb` (`EXT_meshopt_compression` + `KHR_mesh_quantization`) and `.ktx2` (Basis Universal UASTC+Zstd & ETC1S — transcoded at runtime to mobile ASTC/ETC2 or desktop BC7/BC1/BC3) streaming assets consumed by `@gerry-engine/renderer-webgpu`.

## Prerequisites

- **Node.js `^22.22.2 || ^24.15.0 || >=26.0.0`** (see [`.nvmrc`](../../.nvmrc)) and **`pnpm install`** (provides the Wasm `meshoptimizer` package resolved via `packages/renderer-webgpu` for `--self-test`).
- **External native binaries on `PATH`** (required only for external transcoding commands):
  - **Khronos `toktx`** ([KTX-Software](https://github.com/KhronosGroup/KTX-Software)) — required for `--cook-ktx2`.
  - **`gltfpack`** ([meshoptimizer](https://github.com/zeux/meshoptimizer)) — required for `--cook-gltf`.

## Security & Input Validation

- Rejects unknown flags, conflicting commands, duplicate conflicting option values, unexpected positional arguments, NUL / ASCII control characters in paths, and path arguments beginning with `-` to prevent CLI flag injection when spawning `toktx` or `gltfpack`.
- Supports standard POSIX `--` end-of-options parsing and an optional `--root <dir>` containment boundary that rejects paths escaping the specified root directory.
- Refuses in-place overwrites when canonicalized input and output paths resolve to the same file.
- Inspects `.ktx2` headers by reading only the leading 80 bytes (`openSync` + `readSync` + `fstatSync`) and validates the KTX2 magic identifier, `typeSize > 0`, `pixelWidth > 0`, `faceCount ∈ {1, 6}`, and level-index table byte bounds (`80 + max(1, mipLevels) * 24 <= fileBytes`).
- Propagates non-zero exit codes whenever an external binary fails or is terminated by a signal (`res.status ?? 1`).
- Restricts `--mode` strictly to `uastc` or `etc1s` and `--colorspace` to `srgb` or `linear`.
- **Tangent-space normal maps (`--normal-map`)**: Three.js `MeshStandardNodeMaterial.normalMap` expects 3-channel RGB (`normal.xyz * 2 - 1`), **not** 2-channel swizzled `rrrg` (`toktx --normal_mode`). Accordingly, `--normal-map` enforces `--assign_oetf linear`, passes `--normalize` so mipmaps preserve unit-length normals, and disables UASTC RDO (`--uastc_rdo_l 0` in `uastc` mode) to avoid specular normal banding while remaining 100% compatible with Three.js PBR shaders.
- Resolves `meshoptimizer` via `pathToFileURL()` for cross-platform Windows, macOS, and Linux compatibility.

## Commands

Run via the workspace script `pnpm cook:asset <args>` (no npm-style `--` separator needed in pnpm 10) or directly with `node tools/asset-cooker/cli.mjs`:

```powershell
# 0. Display usage and flags
pnpm cook:asset --help

# 1. Self-test built-in Wasm meshoptimizer 16B quantization + EXT_meshopt_compression + LOD cascade
pnpm cook:asset --self-test

# 2. Inspect a cooked .ktx2 supercompression & mip pyramid header (bounded 80B read)
pnpm cook:asset --inspect-ktx2 path/to/normal.ktx2

# 3. Cook 3-Channel Tangent-Space Normal Map to Basis UASTC + Zstd level 18 (linear OETF + --normalize + --uastc_rdo_l 0)
pnpm cook:asset --cook-ktx2 raw_normal.png out_normal.ktx2 --mode uastc --colorspace linear --normal-map

# 4. Cook Linear ORM Map to Basis UASTC + Zstd level 18 (with optional --root containment boundary)
pnpm cook:asset --cook-ktx2 raw_orm.png out_orm.ktx2 --mode uastc --colorspace linear --root ./assets

# 5. Cook sRGB Albedo to Basis ETC1S (-> BC1/BC3 / ETC2, 4-8 bpp)
pnpm cook:asset --cook-ktx2 raw_albedo.png out_albedo.ktx2 --mode etc1s --colorspace srgb

# 6. Cook glTF / GLB with gltfpack meshopt compression + 16-byte quantized attributes
pnpm cook:asset --cook-gltf raw_model.glb cooked_model.glb
```
