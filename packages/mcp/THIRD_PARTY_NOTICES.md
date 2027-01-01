# Third-Party Notices

**Gerry Engine** is licensed under the [Creative Commons Attribution 4.0 International Public License](./LICENSE-CC-BY-4.0) (`CC-BY-4.0`).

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

- **Basis Universal**: Copyright (C) 2019-2026 Binomial LLC. Licensed under the Apache License, Version 2.0 (see [Apache License, Version 2.0](#apache-license-version-20) below).
- **Zstandard (`zstd` decompressor embedded in `basis_transcoder.wasm`)**: Copyright (c) Meta Platforms, Inc. and affiliates. Licensed under the BSD 3-Clause License (https://github.com/facebook/zstd/blob/dev/LICENSE).
- **Emscripten WebAssembly Runtime (`basis_transcoder.js` / `basis_transcoder.wasm`)**: Copyright (c) 2010-2026 Emscripten authors. Dual-licensed under the MIT License and the University of Illinois/NCSA Open Source License (https://github.com/emscripten-core/emscripten/blob/main/LICENSE).

### Rapier (`rapier3d`/`rapier2d 0.36.1`), Parry (`parry3d`/`parry2d 0.31.1`), nalgebra (`0.35.0`), simba (`0.10.2`), approx (`0.5.1`) — Apache License 2.0

Licensed under the Apache License, Version 2.0 (see [Apache License, Version 2.0](#apache-license-version-20) below).

### `libm` (`0.2.16`) — MIT License

Distributed under the MIT License (see the MIT License text above). Required upstream copyright notices reproduced verbatim from `libm-0.2.16/LICENSE.txt`:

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

Both are distributed under the standard MIT License terms shown above.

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

### Apache License, Version 2.0

```text
                                 Apache License
                           Version 2.0, January 2004
                        http://www.apache.org/licenses/

   TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

   1. Definitions.

      "License" shall mean the terms and conditions for use, reproduction,
      and distribution as defined by Sections 1 through 9 of this document.

      "Licensor" shall mean the copyright owner or entity authorized by
      the copyright owner that is granting the License.

      "Legal Entity" shall mean the union of the acting entity and all
      other entities that control, are controlled by, or are under common
      control with that entity. For the purposes of this definition,
      "control" means (i) the power, direct or indirect, to cause the
      direction or management of such entity, whether by contract or
      otherwise, or (ii) ownership of fifty percent (50%) or more of the
      outstanding shares, or (iii) beneficial ownership of such entity.

      "You" (or "Your") shall mean an individual or Legal Entity
      exercising permissions granted by this License.

      "Source" form shall mean the preferred form for making modifications,
      including but not limited to software source code, documentation
      source, and configuration files.

      "Object" form shall mean any form resulting from mechanical
      transformation or translation of a Source form, including but not
      limited to compiled object code, generated documentation,
      and conversions to other media types.

      "Work" shall mean the work of authorship, whether in Source or
      Object form, made available under the License, as indicated by a
      copyright notice that is included in or attached to the work
      (an example is provided in the Appendix below).

      "Derivative Works" shall mean any work, whether in Source or
      Object form, that is based on (or derived from) the Work and for which the
      editorial revisions, annotations, elaborations, or other modifications
      represent, as a whole, an original work of authorship. For the purposes
      of this License, Derivative Works shall not include works that remain
      separable from, or merely link (or bind by name) to the interfaces of,
      the Work and Derivative Works thereof.

      "Contribution" shall mean any work of authorship, including
      the original version of the Work and any modifications or additions
      to that Work or Derivative Works thereof, that is intentionally
      submitted to Licensor for inclusion in the Work by the copyright owner
      or by an individual or Legal Entity authorized to submit on behalf of
      the copyright owner. For the purposes of this definition, "submitted"
      means any form of electronic, verbal, or written communication sent
      to the Licensor or its representatives, including but not limited to
      communication on electronic mailing lists, source code control systems,
      and issue tracking systems that are managed by, or on behalf of, the
      Licensor for the purpose of discussing and improving the Work, but
      excluding communication that is conspicuously marked or otherwise
      designated in writing by the copyright owner as "Not a Contribution."

      "Contributor" shall mean Licensor and any individual or Legal Entity
      on behalf of whom a Contribution has been received by Licensor and
      subsequently incorporated into the Work.

   2. Grant of Copyright License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      copyright license to reproduce, prepare Derivative Works of,
      publicly display, publicly perform, sublicense, and distribute the
      Work and such Derivative Works in Source or Object form.

   3. Grant of Patent License. Subject to the terms and conditions of
      this License, each Contributor hereby grants to You a perpetual,
      worldwide, non-exclusive, no-charge, royalty-free, irrevocable
      (except as stated in this section) patent license to make, have made,
      use, offer to sell, sell, import, and otherwise transfer the Work,
      where such license applies only to those patent claims licensable
      by such Contributor that are necessarily infringed by their
      Contribution(s) alone or by combination of their Contribution(s)
      with the Work to which such Contribution(s) was submitted. If You
      institute patent litigation against any entity (including a
      cross-claim or counterclaim in a lawsuit) alleging that the Work
      or a Contribution incorporated within the Work constitutes direct
      or contributory patent infringement, then any patent licenses
      granted to You under this License for that Work shall terminate
      as of the date such litigation is filed.

   4. Redistribution. You may reproduce and distribute copies of the
      Work or Derivative Works thereof in any medium, with or without
      modifications, and in Source or Object form, provided that You
      meet the following conditions:

      (a) You must give any other recipients of the Work or
          Derivative Works a copy of this License; and

      (b) You must cause any modified files to carry prominent notices
          stating that You changed the files; and

      (c) You must retain, in the Source form of any Derivative Works
          that You distribute, all copyright, patent, trademark, and
          attribution notices from the Source form of the Work,
          excluding those notices that do not pertain to any part of
          the Derivative Works; and

      (d) If the Work includes a "NOTICE" text file as part of its
          distribution, then any Derivative Works that You distribute must
          include a readable copy of the NOTICE text file within such
          Derivative Works, excluding those notices that do not pertain
          to any part of the Derivative Works, in at least one of the
          following places: within a NOTICE text file distributed
          as part of the Derivative Works; within the Source form or
          documentation, if provided along with the Derivative Works; or,
          within a display generated by the Derivative Works, if and
          wherever such third-party notices are normally displayed. The
          contents of the NOTICE text file are for informational purposes
          only and do not modify the License. You may add Your own
          notices within Derivative Works alongside or as an addendum
          to the NOTICE text file, provided that such additional notices
          cannot be construed as modifying the License.

      You may add Your own copyright statement to Your modifications and
      may provide additional or different license terms and conditions
      for use, reproduction, or distribution of Your modifications, or
      for any such Derivative Works as a whole, provided Your use,
      reproduction, or distribution of the Work otherwise complies with
      the conditions stated in this License.

   5. Submission of Contributions. Unless You explicitly state otherwise,
      any Contribution intentionally submitted for inclusion in the Work
      by You to the Licensor shall be under the terms and conditions of
      this License, without any additional terms or conditions.
      Notwithstanding the above, nothing herein shall supersede or modify
      the terms of any separate license agreement you may have executed
      with Licensor respecting such Contributions.

   6. Trademarks. This License does not grant permission to use the trade
      names, trademarks, service marks, or product names of the Licensor,
      except as required for reasonable and customary use in describing the
      origin of the Work and reproducing the content of the Work.

   7. Disclaimer of Warranty. Unless required by applicable law or
      agreed to in writing, Licensor provides the Work (and each
      Contributor provides its Contribution) on an "AS IS" BASIS,
      WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
      implied, including, without limitation, any warranties or conditions
      of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
      PARTICULAR PURPOSE. You are solely responsible for determining the
      appropriateness of the Work and using the Work at your own risk.

   8. Limitation of Liability. In no event and under no legal theory,
      whether in tort (including negligence), contract, or otherwise,
      unless required by applicable law (such as deliberate and grossly
      negligent acts) or agreed to in writing, shall any Contributor be
      liable to You for damages, including any direct, indirect, special,
      incidental, or consequential damages of any character arising as a
      result of this License or out of the use or inability to use the
      Work (including but not limited to damages for loss of goodwill,
      work stoppage, computer failure or malfunction, or any and all
      other commercial damages or losses), even if such Contributor
      has been advised of the possibility of such damages.

   9. Accepting Warranty or Additional Liability. While redistributing
      the Work or Derivative Works thereof, You may reproduce and
      distribute copies of the Work or Derivative Works thereof with
      additional warranty, indemnity, or other liability obligations
      and/or rights consistent with this License. However, in accepting
      such obligations, You may act only on Your own behalf and on Your
      sole responsibility, and not on behalf of any other Contributor,
      and only if You agree to indemnify, defend, and hold each Contributor
      harmless for any liability incurred by, or claims asserted against,
      such Contributor by reason of your accepting any such warranty or
      additional liability.

   END OF TERMS AND CONDITIONS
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

The *Foundry Breach* Clustered OBB PBR decal atlas (`foundry-decal-albedo.png`, `foundry-decal-orm.png`) and diegetic `CORE BREACH` CRT telemetry textures were generated with Nano Banana (`image-generator`), composited and channel-packed with mipmap edge-bleed in Krita `5.2.13`, and released under Gerry Engine's `CC-BY-4.0` license. The 4 synthesized 48 kHz IMA-ADPCM `.gab` spatial audio banks (`reactor_turbine.gab`, `beacon_pulse.gab`, `vault_hydraulic.gab`, `anvil_clap.gab`) in `assets/foundry/` were procedurally generated for Gerry Engine and are likewise released under `CC-BY-4.0`.
