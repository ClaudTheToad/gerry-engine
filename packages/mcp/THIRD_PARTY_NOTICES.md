# Third-Party Notices

**Gerry Engine** source code is dual-licensed under the [Apache License, Version 2.0](./LICENSE-APACHE) or the [MIT License](./LICENSE-MIT), at your option.

Compiled binary release artifacts (`gerry-engine-wasm-*.tar.gz`, standalone `.wasm` binaries) and bundled web application distributions (`gerry-engine-sandbox-*.tar.gz`) statically link or minify third-party open-source components listed below. When redistributing compiled `gerry_sim_*.wasm` binaries (which statically link Apache-2.0-only physics/math crates such as `rapier3d`, `parry3d`, `nalgebra`, `simba`, and `approx`) or minified sandbox bundles, you must comply with the applicable Apache-2.0, MIT, BSD-3-Clause, and Zlib license conditions and retain these notices.

---

## 1. Bundled JavaScript & WebAssembly Runtime Dependencies (`gerry-engine-sandbox-*.tar.gz`)

| Package | Version | License | Upstream |
| :--- | :--- | :--- | :--- |
| `three` | `0.188.0` | `MIT` | https://github.com/mrdoob/three.js |
| `meshoptimizer` | `1.3.0` | `MIT` | https://github.com/zeux/meshoptimizer |
| `basis_transcoder` (bundled via `three/examples/jsm/libs/basis`) | (bundled with `three@0.188.0`) | `Apache-2.0` *(embeds Zstd `BSD-3-Clause` & Emscripten runtime `MIT OR NCSA`)* | https://github.com/BinomialLLC/basis_universal |

---

## 2. Statically Linked Rust Crates (`gerry_sim_*.wasm` & `gerry_audio_dsp.wasm`)

Generated from locked `Cargo.lock` via `cargo tree --locked --target wasm32-unknown-unknown -e normal` across default `dim3`, optional `dim2`, optional `deterministic`, and `gerry-audio-dsp` (compile-time proc-macro crates used during Wasm codegen are also listed for completeness; optional `dim2` crates `rapier2d@0.36.1` / `parry2d@0.31.1` share the same `Apache-2.0` license as `rapier3d` / `parry3d`):

| Crate | Version | License | Upstream |
| :--- | :--- | :--- | :--- |
| `allocator-api2` *(optional `dim2` feature)* | `0.2.22` | `MIT OR Apache-2.0` | https://github.com/zakarumych/allocator-api2 |
| `approx` | `0.5.1` | `Apache-2.0` | https://github.com/brendanzab/approx |
| `arrayvec` | `0.7.9` | `MIT OR Apache-2.0` | https://github.com/bluss/arrayvec |
| `bitflags` | `2.13.2` | `MIT OR Apache-2.0` | https://github.com/bitflags/bitflags |
| `bytemuck` / `bytemuck_derive` | `1.25.2` / `1.12.1` | `Zlib OR Apache-2.0 OR MIT` | https://github.com/Lokathor/bytemuck |
| `byteorder` | `1.5.1` | `Unlicense OR MIT` | https://github.com/BurntSushi/byteorder |
| `downcast-rs` | `2.0.2` | `MIT OR Apache-2.0` | https://github.com/marcianx/downcast-rs |
| `either` | `1.19.0` | `MIT OR Apache-2.0` | https://github.com/rayon-rs/either |
| `ena` | `0.14.4` | `MIT OR Apache-2.0` | https://github.com/rust-lang/ena |
| `equivalent` *(optional `dim2` / `deterministic`)* | `1.0.3` | `Apache-2.0 OR MIT` | https://github.com/indexmap-rs/equivalent |
| `foldhash` | `0.2.0` | `Zlib` | https://github.com/orlp/foldhash |
| `glam` | `0.33.12` | `MIT OR Apache-2.0` | https://github.com/bitshifter/glam-rs |
| `glamx` | `0.3.1` | `MIT OR Apache-2.0` | https://github.com/dimforge/glamx |
| `hash32` | `0.3.1` | `MIT OR Apache-2.0` | https://github.com/japaric/hash32 |
| `hashbrown` | `0.16.1` *(`dim2`)*, `0.17.2` | `MIT OR Apache-2.0` | https://github.com/rust-lang/hashbrown |
| `heapless` | `0.8.0` | `MIT OR Apache-2.0` | https://github.com/rust-embedded/heapless |
| `indexmap` *(optional `deterministic` feature)* | `2.15.0` | `Apache-2.0 OR MIT` | https://github.com/indexmap-rs/indexmap |
| `libm` | `0.2.16` | `MIT` | https://github.com/rust-lang/compiler-builtins |
| `log` | `0.4.35` | `MIT OR Apache-2.0` | https://github.com/rust-lang/log |
| `matrixmultiply` | `0.3.11` | `MIT OR Apache-2.0` | https://github.com/bluss/matrixmultiply |
| `nalgebra` / `nalgebra-macros` | `0.35.0` / `0.3.0` | `Apache-2.0` | https://github.com/dimforge/nalgebra |
| `num-complex` | `0.4.6` | `MIT OR Apache-2.0` | https://github.com/rust-num/num-complex |
| `num-derive` | `0.5.1` | `MIT OR Apache-2.0` | https://github.com/rust-num/num-derive |
| `num-integer` | `0.1.47` | `MIT OR Apache-2.0` | https://github.com/rust-num/num-integer |
| `num-rational` | `0.4.2` | `MIT OR Apache-2.0` | https://github.com/rust-num/num-rational |
| `num-traits` | `0.2.19` | `MIT OR Apache-2.0` | https://github.com/rust-num/num-traits |
| `ordered-float` | `5.5.1` | `MIT` | https://github.com/reem/rust-ordered-float |
| `parry3d` / `parry2d` | `0.31.1` | `Apache-2.0` | https://github.com/dimforge/parry |
| `proc-macro2` | `1.0.109` | `MIT OR Apache-2.0` | https://github.com/dtolnay/proc-macro2 |
| `profiling` / `profiling-procmacros` | `1.0.18` | `MIT OR Apache-2.0` | https://github.com/aclysma/profiling |
| `quote` | `1.0.47` | `MIT OR Apache-2.0` | https://github.com/dtolnay/quote |
| `rapier3d` / `rapier2d` | `0.36.1` | `Apache-2.0` | https://github.com/dimforge/rapier |
| `rawpointer` | `0.2.1` | `MIT OR Apache-2.0` | https://github.com/bluss/rawpointer |
| `robust` *(optional `dim2` feature)* | `1.2.0` | `MIT OR Apache-2.0` | https://github.com/georust/robust |
| `rstar` | `0.13.1` | `MIT OR Apache-2.0` | https://github.com/georust/rstar |
| `serde_core` *(optional `deterministic` feature)* | `1.0.230` | `MIT OR Apache-2.0` | https://github.com/serde-rs/serde |
| `simba` | `0.10.2` | `Apache-2.0` | https://github.com/dimforge/simba |
| `slab` | `0.4.12` | `MIT` | https://github.com/tokio-rs/slab |
| `smallvec` | `1.16.7` | `MIT OR Apache-2.0` | https://github.com/smallvec/smallvec |
| `spade` *(optional `dim2` feature)* | `2.15.1` | `MIT OR Apache-2.0` | https://github.com/Stoeoef/spade |
| `stable_deref_trait` | `1.2.1` | `MIT OR Apache-2.0` | https://github.com/storyyeller/stable_deref_trait |
| `static_assertions` | `1.1.0` | `MIT OR Apache-2.0` | https://github.com/nvzqz/static-assertions-rs |
| `syn` | `2.0.119`, `3.0.10` | `MIT OR Apache-2.0` | https://github.com/dtolnay/syn |
| `thiserror` / `thiserror-impl` | `2.0.24` | `MIT OR Apache-2.0` | https://github.com/dtolnay/thiserror |
| `typenum` | `1.20.1` | `MIT OR Apache-2.0` | https://github.com/paholg/typenum |
| `unicode-ident` | `1.0.27` | `(MIT OR Apache-2.0) AND Unicode-3.0` | https://github.com/dtolnay/unicode-ident |
| `wide` | `1.8.0` | `Zlib OR Apache-2.0 OR MIT` | https://github.com/Lokathor/wide |

Note: `gerry_audio_dsp.wasm` (`#![no_std]`) statically links only `gerry-abi` and `bytemuck@1.25.2` (plus compile-time derive macros `bytemuck_derive`, `proc-macro2`, `quote`, `syn`, `unicode-ident`).

---

## 3. Copyright & License Texts for Bundled Runtime Libraries

### three (`0.188.0`) — MIT License

```text
The MIT License

Copyright © 2010-2026 three.js authors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### meshoptimizer (`1.3.0`) — MIT License

```text
MIT License

Copyright (c) 2016-2026 Arseny Kapoulkine

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Basis Universal Transcoder (`basis_transcoder.js` / `basis_transcoder.wasm`) — Apache License 2.0 (with Embedded Zstd & Emscripten)

- **Basis Universal**: Copyright (C) 2019-2026 Binomial LLC. Licensed under the Apache License, Version 2.0 (see [`LICENSE-APACHE`](./LICENSE-APACHE)).
- **Zstandard (`zstd` decompressor embedded in `basis_transcoder.wasm`)**: Copyright (c) Meta Platforms, Inc. and affiliates. Licensed under the BSD 3-Clause License (https://github.com/facebook/zstd/blob/dev/LICENSE).
- **Emscripten WebAssembly Runtime (`basis_transcoder.js` / `basis_transcoder.wasm`)**: Copyright (c) 2010-2026 Emscripten authors. Dual-licensed under the MIT License and the University of Illinois/NCSA Open Source License (https://github.com/emscripten-core/emscripten/blob/main/LICENSE).

### Rapier (`rapier3d`/`rapier2d 0.36.1`), Parry (`parry3d`/`parry2d 0.31.1`), nalgebra (`0.35.0`), simba (`0.10.2`), approx (`0.5.1`) — Apache License 2.0

Licensed under the Apache License, Version 2.0 (see [`LICENSE-APACHE`](./LICENSE-APACHE)).

### `libm` (`0.2.16`) — MIT License

Distributed under the MIT License (see [`LICENSE-MIT`](./LICENSE-MIT)). Required upstream copyright notices reproduced verbatim from `libm-0.2.16/LICENSE.txt`:

```text
This Rust library contains the following copyrights:

    Copyright (c) 2018 Jorge Aparicio

Portions of this software are derived from third-party works licensed under
terms compatible with the above MIT license:

* musl libc https://www.musl-libc.org/. This library contains the following
  copyright:

      Copyright © 2005-2020 Rich Felker, et al.

* The CORE-MATH project https://core-math.gitlabpages.inria.fr/. CORE-MATH
  routines are available under the MIT license on a per-file basis.

The musl libc COPYRIGHT file also includes the following notice relevant to
math portions of the library:

Much of the math library code (src/math/* and src/complex/*) is
Copyright © 1993,2004 Sun Microsystems or
Copyright © 2003-2011 David Schultz or
Copyright © 2003-2009 Steven G. Kargl or
Copyright © 2003-2009 Bruce D. Evans or
Copyright © 2008 Stephen L. Moshier or
Copyright © 2017-2018 Arm Limited
and labelled as such in comments in the individual source files. All
have been licensed under extremely permissive terms.
```

### Other MIT-Only Runtime Rust Crates (`ordered-float 5.5.1`, `slab 0.4.12`)

- `ordered-float`: Copyright (c) 2015 Jonathan Reem (MIT License).
- `slab`: Copyright (c) 2019 Carl Lerche (MIT License).

Both are distributed under the standard MIT License terms included in [`LICENSE-MIT`](./LICENSE-MIT).

### `foldhash` (`0.2.0`) — Zlib License

```text
Copyright (c) 2024 Orson Peters

This software is provided 'as-is', without any express or implied warranty. In
no event will the authors be held liable for any damages arising from the use of
this software.

Permission is granted to anyone to use this software for any purpose, including
commercial applications, and to alter it and redistribute it freely, subject to
the following restrictions:

1. The origin of this software must not be misrepresented; you must not claim
   that you wrote the original software. If you use this software in a product,
   an acknowledgment in the product documentation would be appreciated but is
   not required.
2. Altered source versions must be plainly marked as such, and must not be
   misrepresented as being the original software.
3. This notice may not be removed or altered from any source distribution.
```

---

## 4. Bundled 3D Showcase Assets — *The Foundry Breach* (`apps/sandbox` & `assets/foundry/`)

*The Foundry Breach* showcase (`apps/sandbox`, packed into `apps/sandbox/public/assets/foundry-breach.gscnb` from canonical sources in `assets/foundry/`) incorporates third-party 3D models licensed under **Creative Commons Attribution 4.0 International ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/))** alongside **CC0 1.0 Universal** textures/HDRIs and custom-authored decals and synthesized audio banks.

### 4.1 Sketchfab 3D Models (CC BY 4.0)

All Sketchfab models below are redistributed under the terms of [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) with modifications (`decimated, material-consolidated, cooked to GLB/VAT/GCOL`):

| Asset | Author | License | Source URL | Modifications |
| :--- | :--- | :--- | :--- | :--- |
| `Vault Door` | `MilchFrische` | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | https://sketchfab.com/models/f92d408aa4d545a1a977c629f28318a3 | decimated, material-consolidated, cooked to GLB/GCOL |
| `Sci-fi Pillar` | `hebsoto` | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | https://sketchfab.com/models/e72f1a69a7854423b5bf81dcdc4d95a3 | decimated, material-consolidated, cooked to GLB/GCOL |
| `Sci-Fi Platform / Teleporter Pad` | `DevPoly3D` | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | https://sketchfab.com/models/ec178b39b6da429ea8d5a26f0981be77 | decimated, material-consolidated, cooked to GLB/GCOL |
| `Sci-fi cargo crate` | `andreas9343` | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | https://sketchfab.com/models/ac36898521304e51a8e305aa602f1f5b | decimated, material-consolidated, cooked to GLB/GCOL |
| `Military Drone Low-Poly` | `lebedeventerprise` | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | https://sketchfab.com/models/24456f3cf17f4a12b05fbe9d95c3687d | decimated, material-consolidated, cooked to GLB/VAT |
| `P.U.C. security bot #7` | `goukagouken` | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | https://sketchfab.com/models/ee0a6da142b94d2bbf1d65526bec3d3e | decimated, material-consolidated, cooked to GLB |
| `Sci-fi Turret 3` | `everlastinggrey` | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | https://sketchfab.com/models/28fb90b851b5454589f5170b08c8c66d | decimated, material-consolidated, cooked to GLB |
| `Buster Drone` | `lavadragon` | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) | https://sketchfab.com/models/294e79652f494130ad2ab00a13fdbafd | decimated, material-consolidated, cooked to GLB |

### 4.2 Poly Haven Environments, Materials & Props (CC0 1.0)

PBR textures, lighting HDRI, and auxiliary architectural/industrial props sourced from [Poly Haven](https://polyhaven.com/) are dedicated to the public domain under [CC0 1.0 Universal](https://creativecommons.org/publicdomain/zero/1.0/) (downscaled, channel-packed, and cooked to GLB/KTX2/HalfFloat IBL):

- **HDRI / IBL**: `industrial_pipe_and_valve_01`
- **PBR Surface Materials**: `concrete_floor_damaged_01`, `concrete_tile_facade`, `blue_metal_plate`, `metal_plate_02`, `rusty_metal_04`
- **Industrial Props & Fixtures**: `Barrel_01`, `concrete_road_barrier`, `modular_industrial_pipes_01`, `caged_hanging_light`, `industrial_caged_sconce`, `portable_generator`

### 4.3 Custom-Authored Decal Atlas, Diegetic Telemetry & Procedural `.gab` Audio Banks

The *Foundry Breach* Clustered OBB PBR decal atlas (`foundry-decal-albedo.png`, `foundry-decal-orm.png`) and diegetic `CORE BREACH` CRT telemetry textures were generated with Nano Banana (`image-generator`), composited and channel-packed with mipmap edge-bleed in Krita `5.2.13`, and released under Gerry Engine's dual `Apache-2.0 OR MIT` license. The 4 synthesized 48 kHz IMA-ADPCM `.gab` spatial audio banks (`reactor_turbine.gab`, `beacon_pulse.gab`, `vault_hydraulic.gab`, `anvil_clap.gab`) in `assets/foundry/` were procedurally generated for Gerry Engine and are likewise released under `Apache-2.0 OR MIT`.
