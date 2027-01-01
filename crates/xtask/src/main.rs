mod codegen;

use gerry_abi::*;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::env;
use std::ffi::OsStr;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode};
use std::thread;
use std::time::Duration;

/// Maximum permitted Wasm active data segments in any built artifact (guards `.bss` invariant).
const MAX_VERIFIED_DATA_SEGMENTS: u32 = 255;

/// Maximum permitted `.data` section payload in `gerry-sim` Wasm binaries (`128 KiB`).
/// Prevents multi-megabyte `.bss` arenas (`AoSoAWorld`, `RenderInstanceRecord`, `FrameBumpArena`)
/// from silently leaking into a single merged active `.data` segment!
const MAX_SIM_DATA_BYTES: usize = 131_072;

/// Maximum permitted single function body size in `gerry-sim` Wasm binaries (`128 KiB`).
/// Guards modular JIT tier-up so neither `rustc` LTO nor `wasm-opt` mega-inlines into a monolith.
const MAX_SIM_FN_BYTES: usize = 131_072;

/// Maximum permitted `.data` section payload in `gerry-audio-dsp` Wasm binary (`64 KiB`).
const MAX_DSP_DATA_BYTES: usize = 65_536;

/// Presentation/culling function name substrings permitted to emit `f32x4.relaxed_madd` (`0x105`)
/// or `f32x4.relaxed_nmadd` (`0x106`) in `gerry_sim_relaxed.wasm`.
const ALLOWED_RELAXED_PRESENTATION_NAMES: &[&str] = &[
    "cull_and_compact_visible_instances",
    "test_chunk4_frustum_simd",
    "interpolate_and_transpose_chunk4_simd",
    "frustum_cull",
];

/// Allowlist-by-construction: ONLY these exported `gerry-sim` Wasm functions may transitively
/// reach presentation-only `relaxed-simd` opcodes (`0x105`/`0x106` via `publish_render_frame`).
/// EVERY other exported function in `gerry_sim_relaxed.wasm` is automatically verified to have
/// zero transitive `relaxed-simd` reachability.
const ALLOWED_RELAXED_EXPORTS: &[&str] = &["sim_init", "sim_step", "sim_step_frame"];

#[derive(Debug, PartialEq, Eq)]
enum CliCommand {
    CodegenAbi {
        check_only: bool,
    },
    BuildWasm {
        skip_opt: bool,
        deterministic: bool,
        include_slice: bool,
        memory_pages: Option<u32>,
        pkg_filter: Option<String>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum RelaxedSimdPolicy<'a> {
    /// Zero relaxed-simd opcodes permitted anywhere in the module.
    ForbidAll,
    /// Presentation-only FMA (`0x105` `f32x4.relaxed_madd` / `0x106` `f32x4.relaxed_nmadd`):
    /// - Globally forbids all non-FMA relaxed opcodes (`0x100..=0x104`, `0x107..=0x114`) in every
    ///   exported and internal function.
    /// - When a Wasm `name` section is present, requires every function containing `0x105`/`0x106`
    ///   to match `allowed_name_substrings`, rejecting any internal physics/simulation callee.
    /// - Allowlist-by-construction: walks the full call graph (`call`, `return_call`, `ref.func`,
    ///   and type-matched `call_indirect`) from EVERY exported function NOT in
    ///   `allowed_relaxed_exports` (plus `<start>`) and rejects if any transitive callee contains
    ///   relaxed ops.
    /// - Optionally caps total relaxed-containing functions and total relaxed ops (e.g. from the
    ///   unstripped `raw_wasm` baseline) so `wasm-opt -O4` cannot synthesize new relaxed ops in
    ///   stripped physics functions while remaining immune to culling-helper inlining.
    PresentationFmaOnly {
        allowed_name_substrings: &'a [&'a str],
        allowed_relaxed_exports: &'a [&'a str],
        max_relaxed_funcs: Option<usize>,
        max_relaxed_ops: Option<usize>,
    },
}

#[inline]
const fn is_allowed_presentation_relaxed_op(sub: u32) -> bool {
    matches!(sub, 0x105 | 0x106)
}

#[inline]
fn is_forbidden_polish_relaxed_symbol(name: &str) -> bool {
    name.contains("gerry_polish")
        || name.contains("::polish::")
        || name.contains("polish_")
        || (name.starts_with("_ZN") && name.contains("6polish"))
}

fn workspace_root() -> PathBuf {
    if let Ok(cwd) = std::env::current_dir() {
        if cwd.join("Cargo.toml").is_file() && cwd.join("crates/gerry-abi/Cargo.toml").is_file() {
            return cwd;
        }
    }
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .expect("Failed to locate workspace root")
        .to_path_buf()
}

fn usage_str() -> &'static str {
    "Usage: cargo run -p xtask -- <codegen-abi [--check] | build-wasm [--no-opt] [--deterministic] [--include-slice] [--memory-pages <N>] [--package <name>]>"
}

fn parse_memory_pages(raw: &str) -> Result<u32, String> {
    if raw.is_empty() || raw.starts_with('-') {
        return Err(format!(
            "Invalid --memory-pages value `{raw}`.\n{}",
            usage_str()
        ));
    }
    let pages: u32 = raw.parse().map_err(|_| {
        format!(
            "Invalid --memory-pages value `{raw}`: expected integer 1..=65536.\n{}",
            usage_str()
        )
    })?;
    if pages == 0 || pages > 65_536 {
        return Err(format!(
            "Invalid --memory-pages value `{raw}`: expected 1..=65536 (64 KiB pages).\n{}",
            usage_str()
        ));
    }
    Ok(pages)
}

fn parse_cli_args(args: &[String]) -> Result<CliCommand, String> {
    let Some(cmd) = args.first().map(String::as_str) else {
        return Err(format!("Missing xtask subcommand.\n{}", usage_str()));
    };

    match cmd {
        "codegen-abi" => {
            let mut check_only = false;
            for arg in &args[1..] {
                match arg.as_str() {
                    "--check" => check_only = true,
                    other => {
                        return Err(format!(
                            "Unknown flag for `codegen-abi`: `{other}`.\n{}",
                            usage_str()
                        ));
                    }
                }
            }
            Ok(CliCommand::CodegenAbi { check_only })
        }
        "build-wasm" => {
            let mut skip_opt = false;
            let mut deterministic = false;
            let mut include_slice = false;
            let mut memory_pages: Option<u32> = None;
            let mut pkg_filter: Option<String> = None;
            let mut i = 1usize;
            while i < args.len() {
                match args[i].as_str() {
                    "--no-opt" => {
                        skip_opt = true;
                        i += 1;
                    }
                    "--deterministic" => {
                        deterministic = true;
                        i += 1;
                    }
                    "--include-slice" => {
                        include_slice = true;
                        i += 1;
                    }
                    "--memory-pages" => {
                        let Some(val) = args.get(i + 1) else {
                            return Err(format!(
                                "Missing page count after `--memory-pages`.\n{}",
                                usage_str()
                            ));
                        };
                        memory_pages = Some(parse_memory_pages(val)?);
                        i += 2;
                    }
                    "--package" | "-p" => {
                        let Some(val) = args.get(i + 1) else {
                            return Err(format!(
                                "Missing package name after `{}`.\n{}",
                                args[i],
                                usage_str()
                            ));
                        };
                        if val.starts_with('-') || val.is_empty() {
                            return Err(format!(
                                "Invalid package name `{val}` after `{}`.\n{}",
                                args[i],
                                usage_str()
                            ));
                        }
                        pkg_filter = Some(val.clone());
                        i += 2;
                    }
                    other => {
                        if let Some(val) = other.strip_prefix("--package=") {
                            if val.is_empty() || val.starts_with('-') {
                                return Err(format!(
                                    "Invalid package name in `{other}`.\n{}",
                                    usage_str()
                                ));
                            }
                            pkg_filter = Some(val.to_string());
                            i += 1;
                        } else if let Some(val) = other.strip_prefix("--memory-pages=") {
                            memory_pages = Some(parse_memory_pages(val)?);
                            i += 1;
                        } else {
                            return Err(format!(
                                "Unknown flag for `build-wasm`: `{other}`.\n{}",
                                usage_str()
                            ));
                        }
                    }
                }
            }
            Ok(CliCommand::BuildWasm {
                skip_opt,
                deterministic,
                include_slice,
                memory_pages,
                pkg_filter,
            })
        }
        other => Err(format!(
            "Unknown xtask subcommand: `{other}`.\n{}",
            usage_str()
        )),
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = env::args().skip(1).collect();
    let result = parse_cli_args(&args).and_then(|cmd| match cmd {
        CliCommand::CodegenAbi { check_only } => run_codegen_abi(check_only),
        CliCommand::BuildWasm {
            skip_opt,
            deterministic,
            include_slice,
            memory_pages,
            pkg_filter,
        } => run_build_wasm(
            skip_opt,
            deterministic,
            include_slice,
            memory_pages.unwrap_or(SIM_WASM_MEMORY_PAGES),
            pkg_filter.as_deref(),
        ),
    });

    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("[xtask error] {err}");
            ExitCode::FAILURE
        }
    }
}

fn run_codegen_abi(check_only: bool) -> Result<(), String> {
    let root = workspace_root();
    let targets = [
        (
            root.join("packages")
                .join("abi")
                .join("src")
                .join("index.ts"),
            codegen::generate_abi_typescript(),
        ),
        (
            root.join("packages")
                .join("audio-host")
                .join("src")
                .join("abi.generated.ts"),
            codegen::generate_audio_host_abi_typescript(),
        ),
        (
            root.join("packages")
                .join("cli")
                .join("src")
                .join("abi-constants.generated.mjs"),
            codegen::generate_cli_abi_constants_mjs(),
        ),
    ];

    if check_only {
        let mut stale = Vec::new();
        for (out_path, expected) in &targets {
            let actual = fs::read_to_string(out_path)
                .map_err(|e| format!("Failed to read {} for --check: {e}", out_path.display()))?;
            let norm_actual = actual.replace("\r\n", "\n");
            let norm_expected = expected.replace("\r\n", "\n");
            if norm_actual != norm_expected {
                stale.push(out_path.display().to_string());
            } else {
                println!("[xtask] ABI parity OK: {}", out_path.display());
            }
        }
        if !stale.is_empty() {
            return Err(format!(
                "{} out of date with crates/gerry-abi; run `cargo run -p xtask -- codegen-abi`",
                stale.join(", ")
            ));
        }
        return Ok(());
    }

    for (out_path, expected) in &targets {
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("create_dir_all failed: {e}"))?;
        }
        atomic_write_file(out_path, expected.as_bytes())?;
        println!("[xtask] Generated {}", out_path.display());
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct WasmArtifactSpec<'a> {
    package: &'a str,
    lib_filename: &'a str,
    output_filename: &'a str,
    no_default_features: bool,
    extra_features: &'a [&'a str],
    target_features: &'a str,
    memory_pages: u32,
    memory_bytes: u64,
    max_data_bytes: usize,
    max_func_body_bytes: Option<usize>,
    required_exports: &'a [&'a str],
    relaxed_simd: bool,
    supports_deterministic: bool,
    supports_slice: bool,
}

/// Unconditional C-ABI function exports required in every built `gerry-sim` Wasm artifact.
const SIM_REQUIRED_EXPORTS: &[&str] = &[
    "sim_abi_version",
    "sim_abi_layout_hash_lo",
    "sim_abi_layout_hash_hi",
    "sim_build_caps",
    "sim_diagnostics_ptr",
    "sim_init",
    "sim_init_configured",
    "sim_step_frame",
    "sim_step_ticks",
    "sim_feature_table_ptr",
    "sim_feature_table_len",
    "sim_config_ptr",
    "sim_build_tables_ptr",
    "polish_snapshot_ptr",
    "polish_cmd_ring_ptr",
];

/// Unconditional C-ABI function exports required in both `gerry_audio_dsp.wasm` and
/// `gerry_audio_dsp.lite.wasm`.
const AUDIO_REQUIRED_EXPORTS: &[&str] = &[
    "dsp_abi_version",
    "dsp_abi_layout_hash_lo",
    "dsp_abi_layout_hash_hi",
    "dsp_query_caps",
    "dsp_validate_spsc_header",
    "dsp_init",
    "dsp_inbox_ptr",
    "dsp_telemetry_ptr",
    "dsp_out_l_ptr",
    "dsp_out_r_ptr",
    "dsp_slab_ptr",
    "dsp_slab_capacity_bytes",
    "dsp_user_slab_offset",
    "dsp_active_voice_count",
    "dsp_commit_asset_direct",
    "dsp_report_underrun",
    "dsp_report_overrun",
    "dsp_process_quantum",
];

fn build_wasm_specs(sim_memory_pages: u32) -> [WasmArtifactSpec<'static>; 6] {
    let sim_memory_bytes = u64::from(sim_memory_pages) * 65_536;
    const SIM_TARGET_FEATURES: &str =
        "+simd128,+bulk-memory,+nontrapping-fptoint,+sign-ext,+mutable-globals";
    [
        WasmArtifactSpec {
            package: "gerry-sim",
            lib_filename: "gerry_sim.wasm",
            output_filename: "gerry_sim_simd128.wasm",
            no_default_features: true,
            extra_features: &["dim3"],
            target_features: SIM_TARGET_FEATURES,
            memory_pages: sim_memory_pages,
            memory_bytes: sim_memory_bytes,
            max_data_bytes: MAX_SIM_DATA_BYTES,
            max_func_body_bytes: Some(MAX_SIM_FN_BYTES),
            required_exports: SIM_REQUIRED_EXPORTS,
            relaxed_simd: false,
            supports_deterministic: true,
            supports_slice: true,
        },
        WasmArtifactSpec {
            package: "gerry-sim",
            lib_filename: "gerry_sim.wasm",
            output_filename: "gerry_sim_relaxed.wasm",
            no_default_features: true,
            extra_features: &["dim3", "relaxed-simd"],
            target_features: SIM_TARGET_FEATURES,
            memory_pages: sim_memory_pages,
            memory_bytes: sim_memory_bytes,
            max_data_bytes: MAX_SIM_DATA_BYTES,
            max_func_body_bytes: Some(MAX_SIM_FN_BYTES),
            required_exports: SIM_REQUIRED_EXPORTS,
            relaxed_simd: true,
            supports_deterministic: true,
            supports_slice: true,
        },
        WasmArtifactSpec {
            package: "gerry-sim",
            lib_filename: "gerry_sim.wasm",
            output_filename: "gerry_sim_2d_simd128.wasm",
            no_default_features: true,
            extra_features: &["dim2"],
            target_features: SIM_TARGET_FEATURES,
            memory_pages: sim_memory_pages,
            memory_bytes: sim_memory_bytes,
            max_data_bytes: MAX_SIM_DATA_BYTES,
            max_func_body_bytes: Some(MAX_SIM_FN_BYTES),
            required_exports: SIM_REQUIRED_EXPORTS,
            relaxed_simd: false,
            supports_deterministic: true,
            supports_slice: false,
        },
        WasmArtifactSpec {
            package: "gerry-sim",
            lib_filename: "gerry_sim.wasm",
            output_filename: "gerry_sim_2d_relaxed.wasm",
            no_default_features: true,
            extra_features: &["dim2", "relaxed-simd"],
            target_features: SIM_TARGET_FEATURES,
            memory_pages: sim_memory_pages,
            memory_bytes: sim_memory_bytes,
            max_data_bytes: MAX_SIM_DATA_BYTES,
            max_func_body_bytes: Some(MAX_SIM_FN_BYTES),
            required_exports: SIM_REQUIRED_EXPORTS,
            relaxed_simd: true,
            supports_deterministic: true,
            supports_slice: false,
        },
        WasmArtifactSpec {
            package: "gerry-audio-dsp",
            lib_filename: "gerry_audio_dsp.wasm",
            output_filename: "gerry_audio_dsp.wasm",
            no_default_features: false,
            extra_features: &[],
            target_features: SIM_TARGET_FEATURES,
            memory_pages: AUDIO_WASM_MEMORY_PAGES,
            memory_bytes: u64::from(AUDIO_WASM_MEMORY_BYTES),
            max_data_bytes: MAX_DSP_DATA_BYTES,
            max_func_body_bytes: None,
            required_exports: AUDIO_REQUIRED_EXPORTS,
            relaxed_simd: false,
            supports_deterministic: false,
            supports_slice: false,
        },
        WasmArtifactSpec {
            package: "gerry-audio-dsp",
            lib_filename: "gerry_audio_dsp.wasm",
            output_filename: "gerry_audio_dsp.lite.wasm",
            no_default_features: true,
            extra_features: &["c-abi", "slab-mib-16"],
            target_features: SIM_TARGET_FEATURES,
            memory_pages: 320,
            memory_bytes: 320 * 65_536,
            max_data_bytes: MAX_DSP_DATA_BYTES,
            max_func_body_bytes: None,
            required_exports: AUDIO_REQUIRED_EXPORTS,
            relaxed_simd: false,
            supports_deterministic: false,
            supports_slice: false,
        },
    ]
}

fn effective_features_for_spec<'a>(
    spec: &WasmArtifactSpec<'a>,
    deterministic: bool,
    include_slice: bool,
) -> Vec<&'a str> {
    let mut features: Vec<&'a str> = spec.extra_features.to_vec();
    if include_slice && spec.supports_slice && !features.contains(&"vertical-slice") {
        features.push("vertical-slice");
    }
    if deterministic && spec.supports_deterministic && !features.contains(&"deterministic") {
        features.push("deterministic");
    }
    features
}

fn resolve_cargo_target_dir(root: &Path, env_val: Option<&OsStr>) -> PathBuf {
    match env_val {
        Some(v) if !v.is_empty() => {
            let p = PathBuf::from(v);
            if p.is_relative() {
                root.join(p)
            } else {
                p
            }
        }
        _ => root.join("target"),
    }
}

/// Emits `--remap-path-prefix` flags ordered **broad-to-specific** (`/home`, `/cargo`, `/rustup`,
/// `/workspace`) because `rustc` resolves remap prefixes last-match-wins. On Windows-style
/// drive-letter paths (`C:\...` / `c:\...`), emits both drive-letter cases so `rustc`'s
/// case-sensitive prefix matching always strips host paths regardless of drive casing.
fn collect_remap_flags_for(
    root: &Path,
    home: Option<&Path>,
    cargo_home: Option<&Path>,
    rustup_home: Option<&Path>,
) -> Vec<String> {
    let mut flags = Vec::new();
    let mut push_remap = |from: &Path, to: &str| {
        let s = from.to_string_lossy();
        if s.is_empty() {
            return;
        }
        let mut variants = vec![s.into_owned()];
        let raw_bytes = variants[0].as_bytes();
        if raw_bytes.len() >= 2 && raw_bytes[0].is_ascii_alphabetic() && raw_bytes[1] == b':' {
            let swapped = if raw_bytes[0].is_ascii_uppercase() {
                (raw_bytes[0] as char).to_ascii_lowercase()
            } else {
                (raw_bytes[0] as char).to_ascii_uppercase()
            };
            let mut alt = String::with_capacity(variants[0].len());
            alt.push(swapped);
            alt.push_str(&variants[0][1..]);
            variants.push(alt);
        }
        for v in variants {
            let native_flag = format!("--remap-path-prefix={v}={to}");
            if !flags.contains(&native_flag) {
                flags.push(native_flag);
            }
            let fwd = v.replace('\\', "/");
            if fwd != v {
                let fwd_flag = format!("--remap-path-prefix={fwd}={to}");
                if !flags.contains(&fwd_flag) {
                    flags.push(fwd_flag);
                }
            }
        }
    };

    if let Some(h) = home {
        push_remap(h, "/home");
    }
    if let Some(ch) = cargo_home {
        push_remap(ch, "/cargo");
    }
    if let Some(rh) = rustup_home {
        push_remap(rh, "/rustup");
    }
    push_remap(root, "/workspace");

    flags
}

fn resolve_host_toolchain_dirs() -> (Option<PathBuf>, Option<PathBuf>, Option<PathBuf>) {
    let home = env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from);
    let cargo_home = env::var_os("CARGO_HOME")
        .map(PathBuf::from)
        .or_else(|| home.as_ref().map(|h| h.join(".cargo")));
    let rustup_home = env::var_os("RUSTUP_HOME")
        .map(PathBuf::from)
        .or_else(|| home.as_ref().map(|h| h.join(".rustup")));
    (home, cargo_home, rustup_home)
}

fn atomic_write_file(target_file: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = target_file
        .parent()
        .ok_or_else(|| format!("Target path has no parent: {}", target_file.display()))?;
    let file_name = target_file
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("output");
    let tmp_path = parent.join(format!(".{file_name}.tmp.{}", std::process::id()));

    fs::write(&tmp_path, bytes)
        .map_err(|e| format!("Failed to write temp file {}: {e}", tmp_path.display()))?;

    let max_attempts = if cfg!(windows) { 3 } else { 1 };
    let mut last_err = None;
    for attempt in 0..max_attempts {
        match fs::rename(&tmp_path, target_file) {
            Ok(()) => return Ok(()),
            Err(rename_err) => {
                last_err = Some(rename_err);
                if attempt + 1 < max_attempts {
                    thread::sleep(Duration::from_millis(25 * (attempt as u64 + 1)));
                }
            }
        }
    }

    let _ = fs::remove_file(&tmp_path);
    Err(format!(
        "Failed to atomically move {} -> {}: {}",
        tmp_path.display(),
        target_file.display(),
        last_err.expect("at least one rename attempt")
    ))
}

fn run_build_wasm(
    skip_opt: bool,
    deterministic: bool,
    include_slice: bool,
    sim_memory_pages: u32,
    pkg_filter: Option<&str>,
) -> Result<(), String> {
    let root = workspace_root();
    // NOTE: `gerry_sim_relaxed.wasm` and `gerry_sim_2d_relaxed.wasm` intentionally do NOT pass
    // global `+relaxed-simd` in `target_features`! Only ephemeral presentation kernels enable
    // `relaxed-simd` via function-scoped `#[target_feature(enable = "relaxed-simd")]` behind
    // `--features relaxed-simd`, keeping Rapier / Parry / Tier-B physics strict IEEE-754 `simd128`.
    let specs = build_wasm_specs(sim_memory_pages);

    // Single canonical shared Wasm directory (zero duplicate copies in apps/*/public/wasm!)
    let dest_dir = root.join("packages").join("abi").join("wasm");
    fs::create_dir_all(&dest_dir)
        .map_err(|e| format!("create_dir_all {} failed: {e}", dest_dir.display()))?;

    let wasm_opt = if skip_opt {
        None
    } else {
        match locate_wasm_opt(&root)? {
            Some(found) => Some(found),
            None => {
                return Err(
                    "wasm-opt not found (checked WASM_OPT env var, native `wasm-opt` on PATH, and `node_modules/binaryen/bin/wasm-opt`). Install Binaryen / run `pnpm install`, or pass `--no-opt` explicitly."
                        .into(),
                );
            }
        }
    };

    if let Some((prog, prefix_args)) = &wasm_opt {
        println!(
            "[xtask] Using wasm-opt: {} {:?}",
            prog.display(),
            prefix_args
        );
    } else {
        println!("[xtask] --no-opt set: emitting rustc fat-LTO release .wasm");
    }

    let cargo_target_base =
        resolve_cargo_target_dir(&root, env::var_os("CARGO_TARGET_DIR").as_deref());
    let release_dir = cargo_target_base
        .join("wasm32-unknown-unknown")
        .join("release");

    let (home_path, cargo_home_path, rustup_home_path) = resolve_host_toolchain_dirs();
    let remap_flags = collect_remap_flags_for(
        &root,
        home_path.as_deref(),
        cargo_home_path.as_deref(),
        rustup_home_path.as_deref(),
    );
    let mut forbidden_paths: Vec<&Path> = vec![root.as_path()];
    if let Some(h) = home_path.as_deref() {
        forbidden_paths.push(h);
    }
    if let Some(ch) = cargo_home_path.as_deref() {
        forbidden_paths.push(ch);
    }
    if let Some(rh) = rustup_home_path.as_deref() {
        forbidden_paths.push(rh);
    }

    let mut built_any = false;

    for spec in &specs {
        if let Some(filter) = pkg_filter {
            if spec.package != filter {
                continue;
            }
        }
        built_any = true;

        let features = effective_features_for_spec(spec, deterministic, include_slice);

        println!(
            "[xtask] Compiling {} -> {} (fixed memory: {} MiB / {} pages, features: {:?})",
            spec.package,
            spec.output_filename,
            spec.memory_bytes / (1024 * 1024),
            spec.memory_pages,
            features,
        );

        let mut rustflag_parts = vec![
            format!("-Ctarget-feature={}", spec.target_features),
            format!("-Clink-arg=--initial-memory={}", spec.memory_bytes),
            format!("-Clink-arg=--max-memory={}", spec.memory_bytes),
        ];
        rustflag_parts.extend(remap_flags.iter().cloned());
        let encoded_rustflags = rustflag_parts.join("\x1f");

        let mut cmd = Command::new("cargo");
        cmd.current_dir(&root)
            .arg("build")
            .arg("--locked")
            .arg("-p")
            .arg(spec.package)
            .arg("--target")
            .arg("wasm32-unknown-unknown")
            .arg("--release")
            .env("CARGO_ENCODED_RUSTFLAGS", encoded_rustflags);

        // Always keep the Wasm `name` custom section when compiling `gerry_sim_relaxed.wasm`
        // (both optimized and `--no-opt` builds!) so function-level relaxed-simd symbol isolation
        // is verified on BOTH the pre-opt and post-opt binaries before final metadata stripping.
        if spec.relaxed_simd {
            cmd.arg("--config").arg("profile.release.strip=\"none\"");
        }

        if spec.no_default_features {
            cmd.arg("--no-default-features");
        }

        if !features.is_empty() {
            cmd.arg("--features").arg(features.join(","));
        }

        let status = cmd
            .status()
            .map_err(|e| format!("Failed to invoke cargo build: {e}"))?;
        if !status.success() {
            return Err(format!("cargo build failed for {}", spec.output_filename));
        }

        let raw_wasm = release_dir.join(spec.lib_filename);
        // Always write to distinct temp files to eliminate in-place overwrite hazards!
        let opt_wasm = release_dir.join(format!("{}.opt.wasm", spec.output_filename));
        let stripped_wasm = release_dir.join(format!("{}.stripped.wasm", spec.output_filename));

        let mut raw_relaxed_bounds: Option<(usize, usize)> = None;
        if spec.relaxed_simd {
            let raw_bytes = fs::read(&raw_wasm)
                .map_err(|e| format!("Failed to read {}: {e}", raw_wasm.display()))?;
            let raw_summary = verify_wasm_binary(
                &format!("{} (pre-opt raw)", spec.output_filename),
                &raw_bytes,
                spec.memory_pages,
                spec.max_data_bytes,
                None,
                spec.required_exports,
                RelaxedSimdPolicy::PresentationFmaOnly {
                    allowed_name_substrings: ALLOWED_RELAXED_PRESENTATION_NAMES,
                    allowed_relaxed_exports: ALLOWED_RELAXED_EXPORTS,
                    max_relaxed_funcs: None,
                    max_relaxed_ops: None,
                },
                &[],
            )?;
            if !raw_summary.has_name_section {
                return Err(format!(
                    "{}: pre-opt raw Wasm is missing `name` custom section required to verify relaxed-simd symbol isolation",
                    spec.output_filename
                ));
            }
            raw_relaxed_bounds = Some((
                raw_summary.relaxed_simd_func_count,
                raw_summary.relaxed_simd_op_count,
            ));
        }

        let relaxed_policy = if spec.relaxed_simd {
            let (max_funcs, max_ops) = match raw_relaxed_bounds {
                Some((rf, ro)) => (Some(rf), Some(ro)),
                None => (Some(ALLOWED_RELAXED_PRESENTATION_NAMES.len()), None),
            };
            RelaxedSimdPolicy::PresentationFmaOnly {
                allowed_name_substrings: ALLOWED_RELAXED_PRESENTATION_NAMES,
                allowed_relaxed_exports: ALLOWED_RELAXED_EXPORTS,
                max_relaxed_funcs: max_funcs,
                max_relaxed_ops: max_ops,
            }
        } else {
            RelaxedSimdPolicy::ForbidAll
        };

        let wasm_bytes = if let Some((prog, prefix_args)) = &wasm_opt {
            // Pass 1 (Optimize): Use `-O3` with bounded single-caller & combined function inlining
            // so `sim_step_frame` stays modular for fast V8/SpiderMonkey/JSC JIT tier-up instead of
            // mega-inlining into a 356 KiB body — and KEEP the `name` section intact so we verify
            // exact post-opt symbol isolation before stripping metadata in Pass 2!
            let mut opt_cmd = Command::new(prog);
            opt_cmd.current_dir(&root);
            for arg in prefix_args {
                opt_cmd.arg(arg);
            }
            opt_cmd
                .arg(&raw_wasm)
                .arg("-o")
                .arg(&opt_wasm)
                .arg("-O3")
                .arg("--one-caller-inline-max-function-size=200")
                .arg("--inline-max-combined-binary-size=49152")
                .arg("--enable-reference-types")
                .arg("--enable-multivalue")
                .arg("--enable-bulk-memory")
                .arg("--enable-sign-ext")
                .arg("--enable-nontrapping-float-to-int")
                .arg("--enable-mutable-globals")
                .arg("--enable-simd");
            if spec.relaxed_simd {
                // Binaryen drops the `name` custom section by default unless `-g` (`--debuginfo`)
                // is explicitly passed; keep it during Pass 1 so we verify post-opt symbol isolation,
                // then strip it cleanly in Pass 2.
                opt_cmd.arg("--enable-relaxed-simd").arg("-g");
            }
            let opt_status = opt_cmd
                .status()
                .map_err(|e| format!("Failed to invoke wasm-opt (optimize): {e}"))?;
            if !opt_status.success() {
                return Err(format!(
                    "wasm-opt (optimize) failed for {}",
                    spec.output_filename
                ));
            }

            // Verify post-opt binary WITH `name` section intact BEFORE stripping so any Binaryen
            // synthesis of relaxed-simd opcodes into physics/acoustics functions is caught by name!
            if spec.relaxed_simd {
                let opt_bytes = fs::read(&opt_wasm)
                    .map_err(|e| format!("Failed to read {}: {e}", opt_wasm.display()))?;
                let opt_summary = verify_wasm_binary(
                    &format!("{} (post-opt named)", spec.output_filename),
                    &opt_bytes,
                    spec.memory_pages,
                    spec.max_data_bytes,
                    spec.max_func_body_bytes,
                    spec.required_exports,
                    relaxed_policy,
                    &[],
                )?;
                if !opt_summary.has_name_section {
                    return Err(format!(
                        "{}: post-opt Wasm is missing `name` custom section required to verify post-opt relaxed-simd symbol isolation",
                        spec.output_filename
                    ));
                }
            }

            // Pass 2 (Strip only, zero optimization): strip `name`/DWARF, `producers`, and
            // `target_features` custom sections cleanly without rewriting any instructions.
            let mut strip_cmd = Command::new(prog);
            strip_cmd.current_dir(&root);
            for arg in prefix_args {
                strip_cmd.arg(arg);
            }
            strip_cmd
                .arg(&opt_wasm)
                .arg("-o")
                .arg(&stripped_wasm)
                .arg("--enable-reference-types")
                .arg("--enable-multivalue")
                .arg("--enable-bulk-memory")
                .arg("--enable-sign-ext")
                .arg("--enable-nontrapping-float-to-int")
                .arg("--enable-mutable-globals")
                .arg("--enable-simd");
            if spec.relaxed_simd {
                strip_cmd.arg("--enable-relaxed-simd");
            }
            strip_cmd
                .arg("--strip-debug")
                .arg("--strip-producers")
                .arg("--strip-target-features");
            let strip_status = strip_cmd
                .status()
                .map_err(|e| format!("Failed to invoke wasm-opt (strip): {e}"))?;
            if !strip_status.success() {
                return Err(format!(
                    "wasm-opt (strip) failed for {}",
                    spec.output_filename
                ));
            }

            fs::read(&stripped_wasm)
                .map_err(|e| format!("Failed to read {}: {e}", stripped_wasm.display()))?
        } else {
            let raw_bytes = fs::read(&raw_wasm)
                .map_err(|e| format!("Failed to read {}: {e}", raw_wasm.display()))?;
            strip_wasm_custom_metadata_sections(&raw_bytes)?
        };

        let summary = verify_wasm_binary(
            spec.output_filename,
            &wasm_bytes,
            spec.memory_pages,
            spec.max_data_bytes,
            spec.max_func_body_bytes,
            spec.required_exports,
            relaxed_policy,
            &forbidden_paths,
        )?;
        if summary.has_name_section
            || summary.has_producers_section
            || summary.has_target_features_section
        {
            return Err(format!(
                "{}: shipped Wasm binary still contains metadata custom sections (name={}, producers={}, target_features={})",
                spec.output_filename,
                summary.has_name_section,
                summary.has_producers_section,
                summary.has_target_features_section
            ));
        }

        let target_file = dest_dir.join(spec.output_filename);
        atomic_write_file(&target_file, &wasm_bytes)?;

        println!(
            "[xtask] Ready: {} ({} bytes | mem={}..{} pages | imports=0 | funcs={} | max_fn={} B | relaxed_funcs={} | relaxed_ops={} | data_segs={} | data={} B | code={} B) -> {}",
            spec.output_filename,
            wasm_bytes.len(),
            summary.min_pages,
            summary.max_pages,
            summary.function_count,
            summary.max_func_body_bytes,
            summary.relaxed_simd_func_count,
            summary.relaxed_simd_op_count,
            summary.data_segments,
            summary.data_section_bytes,
            summary.code_section_bytes,
            target_file.display(),
        );
    }

    if !built_any {
        return Err(format!(
            "No Wasm artifact matched --package {}",
            pkg_filter.unwrap_or_default()
        ));
    }

    Ok(())
}

#[derive(Debug, PartialEq, Eq)]
struct WasmBinarySummary {
    min_pages: u32,
    max_pages: u32,
    function_count: u32,
    max_func_body_bytes: usize,
    relaxed_simd_func_count: usize,
    relaxed_simd_op_count: usize,
    data_segments: u32,
    data_section_bytes: usize,
    code_section_bytes: usize,
    has_name_section: bool,
    has_producers_section: bool,
    has_target_features_section: bool,
    start_func_idx: Option<u32>,
    table_elem_func_count: usize,
}

#[derive(Debug, Default)]
struct FunctionScanResult {
    relaxed_ops: Vec<u32>,
    direct_callees: BTreeSet<u32>,
    ref_funcs: BTreeSet<u32>,
    indirect_call_types: BTreeSet<u32>,
}

fn read_byte_bounded(bytes: &[u8], pos: &mut usize, limit: usize) -> Result<u8, String> {
    if *pos >= limit || *pos >= bytes.len() {
        return Err(format!("Unexpected EOF at byte {} (limit {limit})", *pos));
    }
    let b = bytes[*pos];
    *pos += 1;
    Ok(b)
}

fn skip_bytes_bounded(pos: &mut usize, count: usize, limit: usize) -> Result<(), String> {
    let end = pos
        .checked_add(count)
        .filter(|&e| e <= limit)
        .ok_or_else(|| {
            format!(
                "Unexpected EOF skipping {count} bytes at {} (limit {limit})",
                *pos
            )
        })?;
    *pos = end;
    Ok(())
}

fn read_uleb128_bounded(bytes: &[u8], pos: &mut usize, limit: usize) -> Result<u32, String> {
    let mut result: u32 = 0;
    let mut shift: u32 = 0;
    loop {
        let b = read_byte_bounded(bytes, pos, limit)?;
        if shift == 28 && (b & 0xf0) != 0 {
            return Err(format!("ULEB128 u32 overflow at byte {}", *pos - 1));
        }
        result |= ((b & 0x7f) as u32) << shift;
        if (b & 0x80) == 0 {
            return Ok(result);
        }
        shift += 7;
        if shift >= 35 {
            return Err(format!("ULEB128 u32 overflow at byte {}", *pos - 1));
        }
    }
}

fn read_sleb128_bounded(
    bytes: &[u8],
    pos: &mut usize,
    limit: usize,
    max_bits: u32,
) -> Result<(), String> {
    let max_bytes = max_bits.div_ceil(7);
    for idx in 0..max_bytes {
        let b = read_byte_bounded(bytes, pos, limit)?;
        if (b & 0x80) == 0 {
            return Ok(());
        }
        if idx + 1 == max_bytes {
            return Err(format!(
                "SLEB128 ({max_bits}-bit) overflow at byte {}",
                *pos - 1
            ));
        }
    }
    Err("SLEB128 decode error".into())
}

fn skip_memarg_bounded(bytes: &[u8], pos: &mut usize, limit: usize) -> Result<(), String> {
    let align = read_uleb128_bounded(bytes, pos, limit)?;
    if (align & 0x40) != 0 {
        // Multi-memory encoding flag (Wasm multi-memory proposal): memidx precedes offset.
        let _memidx = read_uleb128_bounded(bytes, pos, limit)?;
    }
    let _offset = read_uleb128_bounded(bytes, pos, limit)?;
    Ok(())
}

fn skip_valtype_bounded(bytes: &[u8], pos: &mut usize, limit: usize) -> Result<(), String> {
    let b = read_byte_bounded(bytes, pos, limit)?;
    match b {
        0x7f | 0x7e | 0x7d | 0x7c | 0x7b | 0x70 | 0x6f => Ok(()),
        0x63 | 0x64 => read_sleb128_bounded(bytes, pos, limit, 33),
        other => Err(format!(
            "Unsupported Wasm valtype 0x{other:02x} at byte {}",
            *pos - 1
        )),
    }
}

/// Decodes a single Wasm function body (locals + instructions) using the exact WebAssembly 2.0 +
/// SIMD128 + Relaxed-SIMD + Reference-Types + Bulk-Memory + Sign-Ext + Multivalue opcode table.
/// Returns every `relaxed-simd` sub-opcode (`0x100..=0x114`) plus direct call edges (`call` `0x10`,
/// `return_call` `0x12`) and `ref.func` (`0xd2`) targets for call-graph verification.
fn scan_wasm_function_body(
    bytes: &[u8],
    start: usize,
    body_end: usize,
) -> Result<FunctionScanResult, String> {
    let mut p = start;

    // 1. Parse local declarations
    let local_decl_count = read_uleb128_bounded(bytes, &mut p, body_end)?;
    for _ in 0..local_decl_count {
        let _count = read_uleb128_bounded(bytes, &mut p, body_end)?;
        skip_valtype_bounded(bytes, &mut p, body_end)?;
    }

    // 2. Walk every instruction cleanly up to `body_end`
    let mut result = FunctionScanResult::default();
    while p < body_end {
        let op = read_byte_bounded(bytes, &mut p, body_end)?;
        match op {
            // Control flow without immediates
            0x00 | 0x01 | 0x05 | 0x0b | 0x0f => {}
            // `block`, `loop`, `if` with blocktype
            0x02..=0x04 => {
                if p >= body_end {
                    return Err(format!("Truncated blocktype at byte {p}"));
                }
                match bytes[p] {
                    0x40 | 0x7f | 0x7e | 0x7d | 0x7c | 0x7b | 0x70 | 0x6f => {
                        p += 1;
                    }
                    _ => {
                        read_sleb128_bounded(bytes, &mut p, body_end, 33)?;
                    }
                }
            }
            // `br`, `br_if`
            0x0c | 0x0d => {
                let _label = read_uleb128_bounded(bytes, &mut p, body_end)?;
            }
            // `br_table`
            0x0e => {
                let count = read_uleb128_bounded(bytes, &mut p, body_end)?;
                for _ in 0..count {
                    let _label = read_uleb128_bounded(bytes, &mut p, body_end)?;
                }
                let _default = read_uleb128_bounded(bytes, &mut p, body_end)?;
            }
            // `call`, `return_call`
            0x10 | 0x12 => {
                let funcidx = read_uleb128_bounded(bytes, &mut p, body_end)?;
                result.direct_callees.insert(funcidx);
            }
            // `call_indirect`, `return_call_indirect`
            0x11 | 0x13 => {
                let typeidx = read_uleb128_bounded(bytes, &mut p, body_end)?;
                let _tableidx = read_uleb128_bounded(bytes, &mut p, body_end)?;
                result.indirect_call_types.insert(typeidx);
            }
            // `drop`, untyped `select`
            0x1a | 0x1b => {}
            // typed `select t*` (reference-types)
            0x1c => {
                let n = read_uleb128_bounded(bytes, &mut p, body_end)?;
                for _ in 0..n {
                    skip_valtype_bounded(bytes, &mut p, body_end)?;
                }
            }
            // `local.*`, `global.*`, `table.get/set`
            0x20..=0x26 => {
                let _idx = read_uleb128_bounded(bytes, &mut p, body_end)?;
            }
            // Scalar loads & stores
            0x28..=0x3e => {
                skip_memarg_bounded(bytes, &mut p, body_end)?;
            }
            // `memory.size`, `memory.grow`
            0x3f | 0x40 => {
                let _memidx = read_uleb128_bounded(bytes, &mut p, body_end)?;
            }
            // Numeric constants
            0x41 => read_sleb128_bounded(bytes, &mut p, body_end, 32)?,
            0x42 => read_sleb128_bounded(bytes, &mut p, body_end, 64)?,
            0x43 => skip_bytes_bounded(&mut p, 4, body_end)?,
            0x44 => skip_bytes_bounded(&mut p, 8, body_end)?,
            // Numeric ops + sign-extension ops (`0xc0..=0xc4`) — zero immediates
            0x45..=0xc4 => {}
            // Reference types
            0xd0 => read_sleb128_bounded(bytes, &mut p, body_end, 33)?, // `ref.null`
            0xd1 => {}                                                  // `ref.is_null`
            0xd2 => {
                let funcidx = read_uleb128_bounded(bytes, &mut p, body_end)?; // `ref.func`
                result.ref_funcs.insert(funcidx);
            }
            // `0xfc` prefix: saturating truncations, bulk-memory, table ops
            0xfc => {
                let sub = read_uleb128_bounded(bytes, &mut p, body_end)?;
                match sub {
                    0..=7 => {} // `trunc_sat`
                    8 | 10 | 12 | 14 => {
                        // `memory.init`, `memory.copy`, `table.init`, `table.copy`
                        let _a = read_uleb128_bounded(bytes, &mut p, body_end)?;
                        let _b = read_uleb128_bounded(bytes, &mut p, body_end)?;
                    }
                    9 | 11 | 13 | 15..=17 => {
                        // `data.drop`, `memory.fill`, `elem.drop`, `table.grow/size/fill`
                        let _a = read_uleb128_bounded(bytes, &mut p, body_end)?;
                    }
                    other => {
                        return Err(format!(
                            "Unsupported 0xfc sub-opcode 0x{other:x} at byte {}",
                            p - 1
                        ));
                    }
                }
            }
            // `0xfd` prefix: SIMD128 & Relaxed-SIMD
            0xfd => {
                let sub = read_uleb128_bounded(bytes, &mut p, body_end)?;
                match sub {
                    0..=11 | 92..=93 => skip_memarg_bounded(bytes, &mut p, body_end)?,
                    12 | 13 => skip_bytes_bounded(&mut p, 16, body_end)?, // `v128.const`, `i8x16.shuffle`
                    21..=34 => skip_bytes_bounded(&mut p, 1, body_end)?, // `extract_lane` / `replace_lane`
                    84..=91 => {
                        skip_memarg_bounded(bytes, &mut p, body_end)?;
                        skip_bytes_bounded(&mut p, 1, body_end)?;
                    }
                    0x100..=0x114 => {
                        result.relaxed_ops.push(sub);
                    }
                    14..=20 | 35..=83 | 94..=255 => {}
                    other => {
                        return Err(format!(
                            "Unsupported 0xfd SIMD sub-opcode 0x{other:x} at byte {}",
                            p - 1
                        ));
                    }
                }
            }
            // `0xfe` prefix: atomic ops
            0xfe => {
                let sub = read_uleb128_bounded(bytes, &mut p, body_end)?;
                if sub == 0x03 {
                    let _zero = read_byte_bounded(bytes, &mut p, body_end)?;
                } else {
                    skip_memarg_bounded(bytes, &mut p, body_end)?;
                }
            }
            other => {
                return Err(format!(
                    "Unsupported Wasm opcode 0x{other:02x} at byte {}",
                    p - 1
                ));
            }
        }
    }

    Ok(result)
}

/// Parses a WebAssembly constant expression (terminated by `0x0b`), collecting any `ref.func`
/// (`0xd2`) targets referenced inside element segment initializers.
fn scan_const_expr_bounded(
    bytes: &[u8],
    pos: &mut usize,
    limit: usize,
    ref_funcs: &mut BTreeSet<u32>,
) -> Result<(), String> {
    loop {
        let op = read_byte_bounded(bytes, pos, limit)?;
        match op {
            0x0b => return Ok(()),
            0x41 => read_sleb128_bounded(bytes, pos, limit, 32)?,
            0x42 => read_sleb128_bounded(bytes, pos, limit, 64)?,
            0x43 => skip_bytes_bounded(pos, 4, limit)?,
            0x44 => skip_bytes_bounded(pos, 8, limit)?,
            0x23 => {
                let _global_idx = read_uleb128_bounded(bytes, pos, limit)?;
            }
            0xd0 => read_sleb128_bounded(bytes, pos, limit, 33)?,
            0xd2 => {
                let funcidx = read_uleb128_bounded(bytes, pos, limit)?;
                ref_funcs.insert(funcidx);
            }
            0x6a | 0x6b | 0x6c | 0x7c | 0x7d | 0x7e => {}
            0xfd => {
                let sub = read_uleb128_bounded(bytes, pos, limit)?;
                if sub == 12 {
                    skip_bytes_bounded(pos, 16, limit)?;
                } else {
                    return Err(format!(
                        "Unsupported 0xfd sub-opcode 0x{sub:x} in const expr at byte {}",
                        *pos - 1
                    ));
                }
            }
            other => {
                return Err(format!(
                    "Unsupported opcode 0x{other:02x} in const expr at byte {}",
                    *pos - 1
                ));
            }
        }
    }
}

/// Parses WebAssembly 2.0 Section 9 (`Element` section, all segment flags `0..=7`) and collects
/// every table-resident / declared function index for indirect-call (`call_indirect`) verification.
fn parse_wasm_element_section(
    bytes: &[u8],
    start: usize,
    sec_end: usize,
    table_elem_funcs: &mut BTreeSet<u32>,
) -> Result<(), String> {
    let mut q = start;
    let count = read_uleb128_bounded(bytes, &mut q, sec_end)?;
    let mut scratch_offset_refs = BTreeSet::new();
    for _ in 0..count {
        let flags = read_uleb128_bounded(bytes, &mut q, sec_end)?;
        match flags {
            0 => {
                // Active, table 0, offset expr, vec(funcidx)
                scan_const_expr_bounded(bytes, &mut q, sec_end, &mut scratch_offset_refs)?;
                let n = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                for _ in 0..n {
                    table_elem_funcs.insert(read_uleb128_bounded(bytes, &mut q, sec_end)?);
                }
            }
            1 | 3 => {
                // Passive (1) / Declarative (3), elemkind (`0x00`), vec(funcidx)
                let _elemkind = read_byte_bounded(bytes, &mut q, sec_end)?;
                let n = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                for _ in 0..n {
                    table_elem_funcs.insert(read_uleb128_bounded(bytes, &mut q, sec_end)?);
                }
            }
            2 => {
                // Active, tableidx, offset expr, elemkind (`0x00`), vec(funcidx)
                let _tableidx = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                scan_const_expr_bounded(bytes, &mut q, sec_end, &mut scratch_offset_refs)?;
                let _elemkind = read_byte_bounded(bytes, &mut q, sec_end)?;
                let n = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                for _ in 0..n {
                    table_elem_funcs.insert(read_uleb128_bounded(bytes, &mut q, sec_end)?);
                }
            }
            4 => {
                // Active, table 0, offset expr, vec(expr)
                scan_const_expr_bounded(bytes, &mut q, sec_end, &mut scratch_offset_refs)?;
                let n = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                for _ in 0..n {
                    scan_const_expr_bounded(bytes, &mut q, sec_end, table_elem_funcs)?;
                }
            }
            5 | 7 => {
                // Passive (5) / Declarative (7), reftype, vec(expr)
                skip_valtype_bounded(bytes, &mut q, sec_end)?;
                let n = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                for _ in 0..n {
                    scan_const_expr_bounded(bytes, &mut q, sec_end, table_elem_funcs)?;
                }
            }
            6 => {
                // Active, tableidx, offset expr, reftype, vec(expr)
                let _tableidx = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                scan_const_expr_bounded(bytes, &mut q, sec_end, &mut scratch_offset_refs)?;
                skip_valtype_bounded(bytes, &mut q, sec_end)?;
                let n = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                for _ in 0..n {
                    scan_const_expr_bounded(bytes, &mut q, sec_end, table_elem_funcs)?;
                }
            }
            other => {
                return Err(format!("Unsupported Wasm element segment flags {other}"));
            }
        }
    }
    Ok(())
}

/// Strips non-semantic metadata custom sections (`name`, `producers`, `target_features`,
/// DWARF `.debug*`, `external_debug_info`, `sourceMappingURL`) directly in Rust for `--no-opt`
/// builds without modifying any standard Wasm sections or instructions.
fn strip_wasm_custom_metadata_sections(bytes: &[u8]) -> Result<Vec<u8>, String> {
    if bytes.len() < 8 || &bytes[0..8] != b"\x00asm\x01\x00\x00\x00" {
        return Err("strip_wasm_custom_metadata_sections: invalid Wasm header".into());
    }
    let mut out = Vec::with_capacity(bytes.len());
    out.extend_from_slice(&bytes[0..8]);
    let mut pos = 8usize;
    let total_len = bytes.len();
    while pos < total_len {
        let sec_start = pos;
        let sec_id = read_byte_bounded(bytes, &mut pos, total_len)?;
        let sec_size = read_uleb128_bounded(bytes, &mut pos, total_len)? as usize;
        let sec_end = pos
            .checked_add(sec_size)
            .filter(|&e| e <= total_len)
            .ok_or_else(|| format!("strip: truncated section {sec_id}"))?;
        let mut drop_section = false;
        if sec_id == 0 {
            let mut q = pos;
            let name_len = read_uleb128_bounded(bytes, &mut q, sec_end)? as usize;
            let name_end = q
                .checked_add(name_len)
                .filter(|&e| e <= sec_end)
                .ok_or_else(|| "strip: truncated custom section name".to_string())?;
            let sec_name = &bytes[q..name_end];
            if sec_name == b"name"
                || sec_name == b"producers"
                || sec_name == b"target_features"
                || sec_name.starts_with(b".debug")
                || sec_name == b"external_debug_info"
                || sec_name == b"sourceMappingURL"
            {
                drop_section = true;
            }
        }
        if !drop_section {
            out.extend_from_slice(&bytes[sec_start..sec_end]);
        }
        pos = sec_end;
    }
    Ok(out)
}

#[derive(Debug, Default)]
struct CustomSectionKind {
    is_name: bool,
    is_producers: bool,
    is_target_features: bool,
}

/// Parses custom section metadata (`name`, `producers`, `target_features`), extracting function
/// symbol names from `name` subsection id `1`.
fn parse_wasm_custom_section(
    bytes: &[u8],
    start: usize,
    sec_end: usize,
    func_names: &mut BTreeMap<u32, String>,
) -> Result<CustomSectionKind, String> {
    let mut q = start;
    let sec_name_len = read_uleb128_bounded(bytes, &mut q, sec_end)? as usize;
    let sec_name_end = q
        .checked_add(sec_name_len)
        .filter(|&e| e <= sec_end)
        .ok_or_else(|| "Truncated custom section name".to_string())?;
    let sec_name = &bytes[q..sec_name_end];
    q = sec_name_end;
    if sec_name == b"producers" {
        return Ok(CustomSectionKind {
            is_producers: true,
            ..Default::default()
        });
    }
    if sec_name == b"target_features" {
        return Ok(CustomSectionKind {
            is_target_features: true,
            ..Default::default()
        });
    }
    if sec_name != b"name" {
        return Ok(CustomSectionKind::default());
    }

    while q < sec_end {
        let sub_id = read_byte_bounded(bytes, &mut q, sec_end)?;
        let sub_size = read_uleb128_bounded(bytes, &mut q, sec_end)? as usize;
        let sub_end = q
            .checked_add(sub_size)
            .filter(|&e| e <= sec_end)
            .ok_or_else(|| format!("Truncated name subsection {sub_id}"))?;
        if sub_id == 1 {
            // Subsection 1: Function names map
            let mut p = q;
            let count = read_uleb128_bounded(bytes, &mut p, sub_end)?;
            for _ in 0..count {
                let func_idx = read_uleb128_bounded(bytes, &mut p, sub_end)?;
                let name_len = read_uleb128_bounded(bytes, &mut p, sub_end)? as usize;
                let name_end = p
                    .checked_add(name_len)
                    .filter(|&e| e <= sub_end)
                    .ok_or_else(|| "Truncated function name in `name` section".to_string())?;
                let fn_name = String::from_utf8_lossy(&bytes[p..name_end]).into_owned();
                func_names.insert(func_idx, fn_name);
                p = name_end;
            }
        }
        q = sub_end;
    }

    Ok(CustomSectionKind {
        is_name: true,
        ..Default::default()
    })
}

fn verify_no_leaked_paths(
    name: &str,
    bytes: &[u8],
    forbidden_paths: &[&Path],
) -> Result<(), String> {
    let mut needles: Vec<String> = Vec::new();
    for path in forbidden_paths {
        let s = path.to_string_lossy();
        if s.len() >= 6 {
            needles.push(s.to_ascii_lowercase());
            let fwd = s.replace('\\', "/").to_ascii_lowercase();
            if !needles.contains(&fwd) {
                needles.push(fwd);
            }
            let back = s.replace('/', "\\").to_ascii_lowercase();
            if !needles.contains(&back) {
                needles.push(back);
            }
        }
    }
    if needles.is_empty() {
        return Ok(());
    }

    let lowered: Vec<u8> = bytes.iter().map(u8::to_ascii_lowercase).collect();
    for needle in &needles {
        let nb = needle.as_bytes();
        if lowered.windows(nb.len()).any(|w| w == nb) {
            return Err(format!(
                "{name}: host path ({needle}) leaked into compiled Wasm binary!"
            ));
        }
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn verify_wasm_binary(
    name: &str,
    bytes: &[u8],
    expected_pages: u32,
    max_data_bytes: usize,
    max_func_body_bytes_cap: Option<usize>,
    required_exports: &[&str],
    relaxed_policy: RelaxedSimdPolicy<'_>,
    forbidden_paths: &[&Path],
) -> Result<WasmBinarySummary, String> {
    if bytes.len() < 8 || &bytes[0..8] != b"\x00asm\x01\x00\x00\x00" {
        return Err(format!("{name}: invalid Wasm magic/version header"));
    }

    let mut pos = 8usize;
    let total_len = bytes.len();
    let mut mem_count: u32 = 0;
    let mut found_mem: Option<(u8, u32, Option<u32>)> = None;
    let mut exported_memory = false;
    let mut import_count: u32 = 0;
    let mut data_segments: u32 = 0;
    let mut data_section_bytes: usize = 0;
    let mut code_section_bytes: usize = 0;
    let mut function_count: u32 = 0;
    let mut max_func_body_bytes: usize = 0;
    let mut has_name_section = false;
    let mut has_producers_section = false;
    let mut has_target_features_section = false;
    let mut func_type_indices: Vec<u32> = Vec::new();
    let mut start_func_idx: Option<u32> = None;
    let mut table_elem_funcs: BTreeSet<u32> = BTreeSet::new();
    let mut export_func_names: BTreeMap<u32, Vec<String>> = BTreeMap::new();
    let mut debug_func_names: BTreeMap<u32, String> = BTreeMap::new();
    let mut call_graph: BTreeMap<u32, BTreeSet<u32>> = BTreeMap::new();
    let mut indirect_calls_by_func: BTreeMap<u32, BTreeSet<u32>> = BTreeMap::new();
    let mut relaxed_by_func: BTreeMap<u32, Vec<u32>> = BTreeMap::new();

    while pos < total_len {
        let sec_id = read_byte_bounded(bytes, &mut pos, total_len)?;
        let sec_size = read_uleb128_bounded(bytes, &mut pos, total_len)? as usize;
        let sec_end = pos
            .checked_add(sec_size)
            .filter(|&e| e <= total_len)
            .ok_or_else(|| format!("{name}: truncated section {sec_id}"))?;

        match sec_id {
            0 => {
                // Custom section — parse `name`, `producers`, and `target_features`
                let kind = parse_wasm_custom_section(bytes, pos, sec_end, &mut debug_func_names)
                    .map_err(|e| format!("{name}: {e}"))?;
                if kind.is_name {
                    has_name_section = true;
                }
                if kind.is_producers {
                    has_producers_section = true;
                }
                if kind.is_target_features {
                    has_target_features_section = true;
                }
            }
            2 => {
                // Import section — zero-glue ABI forbids all host imports!
                let mut q = pos;
                import_count = read_uleb128_bounded(bytes, &mut q, sec_end)?;
            }
            3 => {
                // Function section — maps defined function index -> type index for `call_indirect`
                let mut q = pos;
                let count = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                func_type_indices.reserve(count as usize);
                for _ in 0..count {
                    func_type_indices.push(read_uleb128_bounded(bytes, &mut q, sec_end)?);
                }
            }
            5 => {
                // Memory section — require exactly 1 unshared 32-bit fixed-size memory
                let mut q = pos;
                mem_count = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                if mem_count == 1 {
                    let flags = read_byte_bounded(bytes, &mut q, sec_end)?;
                    let min_p = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                    let max_p = if (flags & 0x01) != 0 {
                        Some(read_uleb128_bounded(bytes, &mut q, sec_end)?)
                    } else {
                        None
                    };
                    found_mem = Some((flags, min_p, max_p));
                }
            }
            7 => {
                // Export section
                let mut q = pos;
                let count = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                for _ in 0..count {
                    let name_len = read_uleb128_bounded(bytes, &mut q, sec_end)? as usize;
                    let name_end = q
                        .checked_add(name_len)
                        .filter(|&e| e <= sec_end)
                        .ok_or_else(|| format!("{name}: truncated export name"))?;
                    let export_name = String::from_utf8_lossy(&bytes[q..name_end]).into_owned();
                    q = name_end;
                    let kind = read_byte_bounded(bytes, &mut q, sec_end)?;
                    let idx = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                    if kind == 0 {
                        export_func_names.entry(idx).or_default().push(export_name);
                    } else if kind == 2 && idx == 0 && export_name == "memory" {
                        exported_memory = true;
                    }
                }
            }
            8 => {
                // Start section — instantiated startup function (must never reach relaxed-simd!)
                let mut q = pos;
                start_func_idx = Some(read_uleb128_bounded(bytes, &mut q, sec_end)?);
            }
            9 => {
                // Element section — collect all table-resident functions for `call_indirect` edges
                parse_wasm_element_section(bytes, pos, sec_end, &mut table_elem_funcs)
                    .map_err(|e| format!("{name}: {e}"))?;
            }
            10 => {
                // Code section — decode every function body & build exact call graph
                code_section_bytes = sec_size;
                let mut q = pos;
                function_count = read_uleb128_bounded(bytes, &mut q, sec_end)?;
                for func_idx in 0..function_count {
                    let body_size = read_uleb128_bounded(bytes, &mut q, sec_end)? as usize;
                    let body_end = q
                        .checked_add(body_size)
                        .filter(|&e| e <= sec_end)
                        .ok_or_else(|| {
                            format!("{name}: truncated code body for func #{func_idx}")
                        })?;
                    if body_size > max_func_body_bytes {
                        max_func_body_bytes = body_size;
                    }
                    let scan = scan_wasm_function_body(bytes, q, body_end)
                        .map_err(|e| format!("{name} func #{func_idx}: {e}"))?;
                    if !scan.relaxed_ops.is_empty() {
                        relaxed_by_func.insert(func_idx, scan.relaxed_ops);
                    }
                    let mut edges = scan.direct_callees;
                    edges.extend(scan.ref_funcs);
                    call_graph.insert(func_idx, edges);
                    if !scan.indirect_call_types.is_empty() {
                        indirect_calls_by_func.insert(func_idx, scan.indirect_call_types);
                    }
                    q = body_end;
                }
            }
            11 => {
                data_section_bytes = sec_size;
                let mut q = pos;
                data_segments = read_uleb128_bounded(bytes, &mut q, sec_end)?;
            }
            _ => {}
        }

        pos = sec_end;
    }

    if import_count != 0 {
        return Err(format!(
            "{name}: Wasm module declares {import_count} imports; zero-glue ABI requires 0 imports"
        ));
    }

    // Wire conservative type-matched `call_indirect` / `return_call_indirect` edges from Section 9
    // (`Element`) + Section 3 (`Function`) into `call_graph` so BFS reaches indirect callees!
    if !indirect_calls_by_func.is_empty() && !table_elem_funcs.is_empty() {
        let mut table_funcs_by_type: BTreeMap<u32, BTreeSet<u32>> = BTreeMap::new();
        for &elem_func in &table_elem_funcs {
            if let Some(&type_idx) = func_type_indices.get(elem_func as usize) {
                table_funcs_by_type
                    .entry(type_idx)
                    .or_default()
                    .insert(elem_func);
            }
        }
        for (caller_idx, call_types) in &indirect_calls_by_func {
            let entry = call_graph.entry(*caller_idx).or_default();
            for type_idx in call_types {
                if let Some(targets) = table_funcs_by_type.get(type_idx) {
                    entry.extend(targets.iter().copied());
                }
            }
        }
    }

    if mem_count != 1 {
        return Err(format!(
            "{name}: expected exactly 1 Wasm linear memory, found {mem_count}"
        ));
    }
    let (mem_flags, min_p, max_p) =
        found_mem.ok_or_else(|| format!("{name}: missing Wasm memory section"))?;
    if (mem_flags & 0x06) != 0 || (mem_flags & !0x01) != 0 {
        return Err(format!(
            "{name}: invalid Wasm memory flags 0x{mem_flags:02x} (requires unshared 32-bit fixed memory with flags == 0x01)"
        ));
    }
    let max_p = max_p.ok_or_else(|| {
        format!("{name}: Wasm memory has no max limit (expected fixed {expected_pages} pages)")
    })?;
    if min_p != expected_pages || max_p != expected_pages {
        return Err(format!(
            "{name}: fixed memory mismatch: got {min_p}..{max_p} pages, expected {expected_pages}..{expected_pages}"
        ));
    }
    if !exported_memory {
        return Err(format!(
            "{name}: Wasm module must export linear memory as `memory` (kind=2, idx=0)"
        ));
    }
    if data_segments > MAX_VERIFIED_DATA_SEGMENTS {
        return Err(format!(
            "{name}: data segment count {data_segments} exceeds limit {MAX_VERIFIED_DATA_SEGMENTS} (static arena leaked out of .bss into .data!)"
        ));
    }
    if data_section_bytes > max_data_bytes {
        return Err(format!(
            "{name}: .data section payload {data_section_bytes} B exceeds limit {max_data_bytes} B (static arena leaked out of .bss into .data!)"
        ));
    }

    if let Some(cap) = max_func_body_bytes_cap {
        if max_func_body_bytes > cap {
            return Err(format!(
                "{name}: max function body size {max_func_body_bytes} B exceeds limit {cap} B"
            ));
        }
    }

    for &req_export in required_exports {
        let found = export_func_names
            .values()
            .any(|names| names.iter().any(|n| n == req_export));
        if !found {
            return Err(format!(
                "{name}: missing required Wasm function export `{req_export}`"
            ));
        }
    }

    // Format helper for diagnostics
    let describe_func = |fi: u32| -> String {
        if let Some(exps) = export_func_names.get(&fi) {
            return format!("func #{fi} (export: {})", exps.join(","));
        }
        if let Some(dbg) = debug_func_names.get(&fi) {
            return format!("func #{fi} (`{dbg}`)");
        }
        format!("func #{fi} (internal)")
    };

    // Enforce relaxed-simd determinism isolation policy
    let relaxed_simd_func_count = relaxed_by_func.len();
    let mut relaxed_simd_op_count = 0usize;
    for ops in relaxed_by_func.values() {
        relaxed_simd_op_count += ops.len();
    }

    match relaxed_policy {
        RelaxedSimdPolicy::ForbidAll => {
            if !relaxed_by_func.is_empty() {
                let details: Vec<String> = relaxed_by_func
                    .iter()
                    .map(|(&fi, ops)| {
                        let hex_ops: Vec<String> = ops.iter().map(|o| format!("0x{o:x}")).collect();
                        format!("{}: [{}]", describe_func(fi), hex_ops.join(", "))
                    })
                    .collect();
                return Err(format!(
                    "{name}: forbidden relaxed-simd opcodes found in strict simd128 artifact: {}",
                    details.join("; ")
                ));
            }
        }
        RelaxedSimdPolicy::PresentationFmaOnly {
            allowed_name_substrings,
            allowed_relaxed_exports,
            max_relaxed_funcs,
            max_relaxed_ops,
        } => {
            // 1. Globally forbid ALL non-FMA relaxed-simd opcodes (`0x100..=0x104`, `0x107..=0x114`)
            //    across EVERY function (exported AND internal).
            for (&func_idx, ops) in &relaxed_by_func {
                let forbidden_ops: Vec<String> = ops
                    .iter()
                    .copied()
                    .filter(|&op| !is_allowed_presentation_relaxed_op(op))
                    .map(|op| format!("0x{op:x}"))
                    .collect();
                if !forbidden_ops.is_empty() {
                    return Err(format!(
                        "{name}: forbidden non-FMA relaxed-simd opcodes [{}] found in {} (only presentation FMA 0x105/0x106 allowed)!",
                        forbidden_ops.join(", "),
                        describe_func(func_idx),
                    ));
                }
            }

            // 1B. Explicitly forbid ANY polish symbol (`gerry_polish`, `::polish::`, `polish_`,
            //     or mangled `6polish`) from containing relaxed-simd opcodes, even if its name
            //     also happened to match a presentation substring.
            for (&func_idx, ops) in &relaxed_by_func {
                let forbidden_polish_debug = debug_func_names
                    .get(&func_idx)
                    .is_some_and(|n| is_forbidden_polish_relaxed_symbol(n));
                let forbidden_polish_export = export_func_names
                    .get(&func_idx)
                    .is_some_and(|exps| exps.iter().any(|n| is_forbidden_polish_relaxed_symbol(n)));
                if forbidden_polish_debug || forbidden_polish_export {
                    let hex_ops: Vec<String> = ops.iter().map(|o| format!("0x{o:x}")).collect();
                    return Err(format!(
                        "{name}: polish code MUST NOT emit relaxed-simd opcodes [{}] in {} (gerry_polish / ::polish:: / polish_ strictly forbidden from relaxed-simd)!",
                        hex_ops.join(", "),
                        describe_func(func_idx),
                    ));
                }
            }

            // 2. When a Wasm `name` section is present, EVERY function containing `0x105`/`0x106`
            //    (exported OR internal) MUST match `allowed_name_substrings` — rejecting any
            //    non-exported physics/acoustics/simulation callee that leaked FMA relaxed ops!
            if has_name_section {
                for (&func_idx, ops) in &relaxed_by_func {
                    let matches_debug = debug_func_names
                        .get(&func_idx)
                        .is_some_and(|n| allowed_name_substrings.iter().any(|sub| n.contains(sub)));
                    let matches_export = export_func_names.get(&func_idx).is_some_and(|exps| {
                        exps.iter()
                            .any(|n| allowed_name_substrings.iter().any(|sub| n.contains(sub)))
                    });
                    if !matches_debug && !matches_export {
                        let hex_ops: Vec<String> = ops.iter().map(|o| format!("0x{o:x}")).collect();
                        return Err(format!(
                            "{name}: relaxed-simd opcodes [{}] leaked into non-presentation {} (allowlist: {:?})!",
                            hex_ops.join(", "),
                            describe_func(func_idx),
                            allowed_name_substrings,
                        ));
                    }
                }
            }

            // 2B. Forbid ANY table-resident function (Section 9 `Element`) from containing
            //     relaxed-simd opcodes, preventing indirect vtable / fn-pointer bypasses!
            for (&func_idx, ops) in &relaxed_by_func {
                if table_elem_funcs.contains(&func_idx) {
                    let hex_ops: Vec<String> = ops.iter().map(|o| format!("0x{o:x}")).collect();
                    return Err(format!(
                        "{name}: table-resident (Element section) {} contains forbidden relaxed-simd opcodes [{}]!",
                        describe_func(func_idx),
                        hex_ops.join(", "),
                    ));
                }
            }

            // 3. Allowlist-by-construction BFS reachability (`call`, `return_call`, `ref.func`,
            //    and type-matched `call_indirect`) from EVERY exported function NOT in
            //    `allowed_relaxed_exports` AND any `start` section root: no direct, indirect, or
            //    transitive callee may contain ANY relaxed-simd op.
            let mut forbidden_roots: Vec<(u32, String)> = Vec::new();
            if let Some(start_idx) = start_func_idx {
                forbidden_roots.push((start_idx, "<start>".to_string()));
            }
            for (&root_idx, exp_names) in &export_func_names {
                for exp_name in exp_names {
                    if !allowed_relaxed_exports.contains(&exp_name.as_str()) {
                        forbidden_roots.push((root_idx, exp_name.clone()));
                    }
                }
            }
            for (root_idx, root_label) in &forbidden_roots {
                let mut visited = BTreeSet::new();
                let mut queue = VecDeque::new();
                visited.insert(*root_idx);
                queue.push_back(*root_idx);
                while let Some(cur) = queue.pop_front() {
                    if let Some(ops) = relaxed_by_func.get(&cur) {
                        let hex_ops: Vec<String> = ops.iter().map(|o| format!("0x{o:x}")).collect();
                        return Err(format!(
                            "{name}: non-culling root `{root_label}` (func #{root_idx}) reaches relaxed-simd opcodes [{}] in {}!",
                            hex_ops.join(", "),
                            describe_func(cur),
                        ));
                    }
                    if let Some(callees) = call_graph.get(&cur) {
                        for &callee in callees {
                            if visited.insert(callee) {
                                queue.push_back(callee);
                            }
                        }
                    }
                }
            }

            // 4. Enforce function-count and op-count upper bounds (e.g. from verified raw_wasm)
            //    so `wasm-opt -O4` cannot synthesize new relaxed ops into stripped physics funcs.
            if let Some(limit) = max_relaxed_funcs {
                if relaxed_simd_func_count > limit {
                    let details: Vec<String> = relaxed_by_func
                        .keys()
                        .map(|&fi| describe_func(fi))
                        .collect();
                    return Err(format!(
                        "{name}: {relaxed_simd_func_count} functions contain relaxed-simd ops (exceeds verified cap {limit}): {}",
                        details.join(", ")
                    ));
                }
            }
            if let Some(limit) = max_relaxed_ops {
                if relaxed_simd_op_count > limit {
                    return Err(format!(
                        "{name}: {relaxed_simd_op_count} total relaxed-simd ops exceed verified pre-opt cap {limit} (possible wasm-opt synthesis into physics)!"
                    ));
                }
            }
        }
    }

    verify_no_leaked_paths(name, bytes, forbidden_paths)?;

    Ok(WasmBinarySummary {
        min_pages: min_p,
        max_pages: max_p,
        function_count,
        max_func_body_bytes,
        relaxed_simd_func_count,
        relaxed_simd_op_count,
        data_segments,
        data_section_bytes,
        code_section_bytes,
        has_name_section,
        has_producers_section,
        has_target_features_section,
        start_func_idx,
        table_elem_func_count: table_elem_funcs.len(),
    })
}

fn probe_command_version(prog: &Path, prefix_args: &[String]) -> bool {
    let mut cmd = Command::new(prog);
    for arg in prefix_args {
        cmd.arg(arg);
    }
    cmd.arg("--version")
        .output()
        .map(|o| o.status.success())
        .unwrap_or(false)
}

/// Locates `wasm-opt` in deterministic priority order:
/// 1. `WASM_OPT` environment variable (fails explicitly if set but broken)
/// 2. Native `wasm-opt` on `PATH` (probed directly with `.status.success()`, never `cmd /C`)
/// 3. Local `node_modules/binaryen/bin/wasm-opt` invoked directly via `node`
fn locate_wasm_opt(root: &Path) -> Result<Option<(PathBuf, Vec<String>)>, String> {
    if let Some(env_val) = env::var_os("WASM_OPT") {
        if !env_val.is_empty() {
            let env_path = PathBuf::from(env_val);
            if probe_command_version(&env_path, &[]) {
                return Ok(Some((env_path, Vec::new())));
            }
            return Err(format!(
                "WASM_OPT is set to `{}` but failed `--version` check",
                env_path.display()
            ));
        }
    }

    let native = PathBuf::from("wasm-opt");
    if probe_command_version(&native, &[]) {
        return Ok(Some((native, Vec::new())));
    }

    let bin_js = root
        .join("node_modules")
        .join("binaryen")
        .join("bin")
        .join("wasm-opt");
    if bin_js.is_file() {
        let node = PathBuf::from("node");
        let args = vec![bin_js.to_string_lossy().into_owned()];
        if probe_command_version(&node, &args) {
            return Ok(Some((node, args)));
        }
    }

    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn encode_uleb(mut val: u32, out: &mut Vec<u8>) {
        loop {
            let mut b = (val & 0x7f) as u8;
            val >>= 7;
            if val != 0 {
                b |= 0x80;
            }
            out.push(b);
            if val == 0 {
                break;
            }
        }
    }

    fn push_section(module: &mut Vec<u8>, sec_id: u8, payload: &[u8]) {
        module.push(sec_id);
        encode_uleb(payload.len() as u32, module);
        module.extend_from_slice(payload);
    }

    #[allow(clippy::too_many_arguments)]
    fn build_synthetic_wasm(
        mem_count: u32,
        mem_flags: u8,
        pages: u32,
        export_memory: bool,
        include_import: bool,
        exports: &[(&str, u32)],
        bodies: &[&[u8]],
        data_bytes: Option<&[u8]>,
        func_debug_names: Option<&[(u32, &str)]>,
    ) -> Vec<u8> {
        let mut m = b"\x00asm\x01\x00\x00\x00".to_vec();
        // Section 1: Type `[() -> ()]`
        push_section(&mut m, 1, &[0x01, 0x60, 0x00, 0x00]);
        if include_import {
            // Section 2: Import 1 dummy function `env.noop`
            let mut imp = vec![0x01, 0x03];
            imp.extend_from_slice(b"env");
            imp.push(0x04);
            imp.extend_from_slice(b"noop");
            imp.push(0x00); // func
            imp.push(0x00); // type 0
            push_section(&mut m, 2, &imp);
        }
        // Section 3: Function `[type 0; bodies.len()]`
        let mut funcs = Vec::new();
        encode_uleb(bodies.len() as u32, &mut funcs);
        funcs.resize(funcs.len() + bodies.len(), 0x00);
        push_section(&mut m, 3, &funcs);
        // Section 5: Memory
        if mem_count > 0 {
            let mut mem = Vec::new();
            encode_uleb(mem_count, &mut mem);
            for _ in 0..mem_count {
                mem.push(mem_flags);
                encode_uleb(pages, &mut mem);
                if (mem_flags & 0x01) != 0 {
                    encode_uleb(pages, &mut mem);
                }
            }
            push_section(&mut m, 5, &mem);
        }
        // Section 7: Exports (functions + optional `"memory"`)
        let total_exports = exports.len() + usize::from(export_memory);
        let mut exp = Vec::new();
        encode_uleb(total_exports as u32, &mut exp);
        for &(exp_name, func_idx) in exports {
            encode_uleb(exp_name.len() as u32, &mut exp);
            exp.extend_from_slice(exp_name.as_bytes());
            exp.push(0x00); // func kind
            encode_uleb(func_idx, &mut exp);
        }
        if export_memory {
            encode_uleb(6, &mut exp);
            exp.extend_from_slice(b"memory");
            exp.push(0x02); // memory kind
            exp.push(0x00); // memory 0
        }
        push_section(&mut m, 7, &exp);
        // Section 10: Code
        let mut code = Vec::new();
        encode_uleb(bodies.len() as u32, &mut code);
        for &body_instrs in bodies {
            let mut body = vec![0x00]; // 0 local decls
            body.extend_from_slice(body_instrs);
            body.push(0x0b); // end
            encode_uleb(body.len() as u32, &mut code);
            code.extend_from_slice(&body);
        }
        push_section(&mut m, 10, &code);
        if let Some(data) = data_bytes {
            // Section 11: 1 active data segment at offset 0
            let mut seg = vec![0x01, 0x00, 0x41, 0x00, 0x0b];
            encode_uleb(data.len() as u32, &mut seg);
            seg.extend_from_slice(data);
            push_section(&mut m, 11, &seg);
        }
        if let Some(names) = func_debug_names {
            // Section 0: Custom `name` section with subsection 1 (function names)
            let mut sub1 = Vec::new();
            encode_uleb(names.len() as u32, &mut sub1);
            for &(idx, fn_name) in names {
                encode_uleb(idx, &mut sub1);
                encode_uleb(fn_name.len() as u32, &mut sub1);
                sub1.extend_from_slice(fn_name.as_bytes());
            }
            let mut custom = Vec::new();
            encode_uleb(4, &mut custom);
            custom.extend_from_slice(b"name");
            custom.push(1); // subsection 1 = function names
            encode_uleb(sub1.len() as u32, &mut custom);
            custom.extend_from_slice(&sub1);
            push_section(&mut m, 0, &custom);
        }
        m
    }

    fn build_minimal_wasm(
        pages: u32,
        include_import: bool,
        export_name: &str,
        body_instrs: &[u8],
        data_bytes: Option<&[u8]>,
    ) -> Vec<u8> {
        build_synthetic_wasm(
            1,
            0x01,
            pages,
            true,
            include_import,
            &[(export_name, 0)],
            &[body_instrs],
            data_bytes,
            None,
        )
    }

    #[test]
    fn cli_parser_rejects_unknown_flags_and_accepts_valid_options() {
        let s = |xs: &[&str]| xs.iter().map(|x| (*x).to_string()).collect::<Vec<_>>();

        // Typo `--chek` MUST error instead of silently overwriting `packages/abi/src/index.ts`
        assert!(parse_cli_args(&s(&["codegen-abi", "--chek"])).is_err());
        assert!(parse_cli_args(&s(&["build-wasm", "--noopt"])).is_err());
        assert!(parse_cli_args(&s(&["build-wasm", "--package"])).is_err());
        assert!(parse_cli_args(&s(&["build-wasm", "--package="])).is_err());
        assert!(parse_cli_args(&s(&["build-wasm", "--memory-pages"])).is_err());
        assert!(parse_cli_args(&s(&["build-wasm", "--memory-pages="])).is_err());
        assert!(parse_cli_args(&s(&["build-wasm", "--memory-pages", "0"])).is_err());
        assert!(parse_cli_args(&s(&["build-wasm", "--memory-pages", "65537"])).is_err());
        assert!(parse_cli_args(&s(&["build-wasm", "--memory-pages", "abc"])).is_err());
        assert!(parse_cli_args(&s(&["unknown-cmd"])).is_err());
        assert!(parse_cli_args(&[]).is_err());

        assert_eq!(
            parse_cli_args(&s(&["codegen-abi"])),
            Ok(CliCommand::CodegenAbi { check_only: false })
        );
        assert_eq!(
            parse_cli_args(&s(&["codegen-abi", "--check"])),
            Ok(CliCommand::CodegenAbi { check_only: true })
        );
        assert_eq!(
            parse_cli_args(&s(&[
                "build-wasm",
                "--no-opt",
                "--deterministic",
                "--include-slice",
                "--memory-pages",
                "768",
                "-p",
                "gerry-sim"
            ])),
            Ok(CliCommand::BuildWasm {
                skip_opt: true,
                deterministic: true,
                include_slice: true,
                memory_pages: Some(768),
                pkg_filter: Some("gerry-sim".into()),
            })
        );
        assert_eq!(
            parse_cli_args(&s(&[
                "build-wasm",
                "--memory-pages=512",
                "--package=gerry-audio-dsp"
            ])),
            Ok(CliCommand::BuildWasm {
                skip_opt: false,
                deterministic: false,
                include_slice: false,
                memory_pages: Some(512),
                pkg_filter: Some("gerry-audio-dsp".into()),
            })
        );
    }

    #[test]
    fn build_wasm_specs_configure_dim3_dim2_slice_and_memory_pages_cleanly() {
        let default_specs = build_wasm_specs(SIM_WASM_MEMORY_PAGES);
        assert_eq!(default_specs.len(), 6);
        assert_eq!(default_specs[0].output_filename, "gerry_sim_simd128.wasm");
        assert!(default_specs[0].no_default_features);
        assert_eq!(default_specs[0].extra_features, &["dim3"]);
        assert_eq!(default_specs[0].memory_pages, 512);
        assert_eq!(default_specs[0].memory_bytes, 33_554_432);
        assert!(!default_specs[0].relaxed_simd);

        assert_eq!(default_specs[1].output_filename, "gerry_sim_relaxed.wasm");
        assert!(default_specs[1].no_default_features);
        assert_eq!(default_specs[1].extra_features, &["dim3", "relaxed-simd"]);
        assert!(default_specs[1].relaxed_simd);

        assert_eq!(
            default_specs[2].output_filename,
            "gerry_sim_2d_simd128.wasm"
        );
        assert!(default_specs[2].no_default_features);
        assert_eq!(default_specs[2].extra_features, &["dim2"]);
        assert!(!default_specs[2].relaxed_simd);

        assert_eq!(
            default_specs[3].output_filename,
            "gerry_sim_2d_relaxed.wasm"
        );
        assert!(default_specs[3].no_default_features);
        assert_eq!(default_specs[3].extra_features, &["dim2", "relaxed-simd"]);
        assert!(default_specs[3].relaxed_simd);

        // --include-slice applies only to dim3 specs; --deterministic applies to all sim specs.
        assert_eq!(
            effective_features_for_spec(&default_specs[0], true, true),
            vec!["dim3", "vertical-slice", "deterministic"]
        );
        assert_eq!(
            effective_features_for_spec(&default_specs[2], true, true),
            vec!["dim2", "deterministic"]
        );
        assert_eq!(
            effective_features_for_spec(&default_specs[4], true, true),
            Vec::<&str>::new()
        );

        // --memory-pages override applies only to gerry-sim specs, leaving audio DSP unchanged.
        let custom_specs = build_wasm_specs(768);
        for sim_spec in &custom_specs[0..4] {
            assert_eq!(sim_spec.memory_pages, 768);
            assert_eq!(sim_spec.memory_bytes, 768 * 65_536);
        }
        assert_eq!(custom_specs[4].memory_pages, AUDIO_WASM_MEMORY_PAGES);
        assert_eq!(custom_specs[5].memory_pages, 320);

        for sim_spec in &default_specs[0..4] {
            assert_eq!(sim_spec.required_exports, SIM_REQUIRED_EXPORTS);
        }
        for audio_spec in &default_specs[4..6] {
            assert_eq!(audio_spec.required_exports, AUDIO_REQUIRED_EXPORTS);
        }
    }

    #[test]
    fn collect_remap_flags_orders_broad_to_specific_and_emits_both_windows_drive_cases() {
        let flags = collect_remap_flags_for(
            Path::new(r"C:\Dev\3.engine"),
            Some(Path::new(r"C:\Users\alice")),
            Some(Path::new(r"C:\Users\alice\.cargo")),
            Some(Path::new(r"C:\Users\alice\.rustup")),
        );
        let idx_home = flags
            .iter()
            .position(|f| f.ends_with("=/home"))
            .expect("home remap present");
        let idx_cargo = flags
            .iter()
            .position(|f| f.ends_with("=/cargo"))
            .expect("cargo remap present");
        let idx_rustup = flags
            .iter()
            .position(|f| f.ends_with("=/rustup"))
            .expect("rustup remap present");
        let idx_ws = flags
            .iter()
            .position(|f| f.ends_with("=/workspace"))
            .expect("workspace remap present");

        assert!(
            idx_home < idx_cargo && idx_cargo < idx_rustup && idx_rustup < idx_ws,
            "Remap flags must be ordered broad-to-specific: {flags:?}"
        );
        assert!(flags.contains(&r"--remap-path-prefix=C:\Dev\3.engine=/workspace".to_string()));
        assert!(flags.contains(&r"--remap-path-prefix=c:\Dev\3.engine=/workspace".to_string()));
        assert!(flags.contains(&"--remap-path-prefix=C:/Dev/3.engine=/workspace".to_string()));
        assert!(flags.contains(&"--remap-path-prefix=c:/Dev/3.engine=/workspace".to_string()));
    }

    #[test]
    fn resolve_cargo_target_dir_anchors_relative_paths_to_workspace_root() {
        let root = Path::new("/workspace/3.engine");
        assert_eq!(resolve_cargo_target_dir(root, None), root.join("target"));
        assert_eq!(
            resolve_cargo_target_dir(root, Some(OsStr::new("custom-target"))),
            root.join("custom-target")
        );
        let abs = Path::new(if cfg!(windows) {
            r"D:\cargo-target"
        } else {
            "/var/cache/cargo-target"
        });
        assert_eq!(
            resolve_cargo_target_dir(root, Some(abs.as_os_str())),
            abs.to_path_buf()
        );
    }

    #[test]
    fn verify_wasm_binary_handles_truncated_memory_section_without_panicking() {
        // Memory section claims size=1 (`count=1`), missing flags/min/max bytes!
        let mut malformed = b"\x00asm\x01\x00\x00\x00".to_vec();
        push_section(&mut malformed, 5, &[0x01]);
        let err = verify_wasm_binary(
            "malformed.wasm",
            &malformed,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            RelaxedSimdPolicy::ForbidAll,
            &[],
        )
        .unwrap_err();
        assert!(err.contains("EOF"), "Expected EOF error, got: {err}");
    }

    #[test]
    fn verify_wasm_binary_rejects_nonzero_imports() {
        let wasm = build_minimal_wasm(512, true, "sim_init", &[], None);
        let err = verify_wasm_binary(
            "with_import.wasm",
            &wasm,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            RelaxedSimdPolicy::ForbidAll,
            &[],
        )
        .unwrap_err();
        assert!(err.contains("imports"), "Expected import error, got: {err}");
    }

    #[test]
    fn verify_wasm_binary_enforces_memory_flags_count_export_and_data_byte_budget() {
        // 1. Shared memory (`flags = 0x03`) must be rejected
        let shared_mem = build_synthetic_wasm(
            1,
            0x03,
            512,
            true,
            false,
            &[("sim_init", 0)],
            &[&[]],
            None,
            None,
        );
        let err_shared = verify_wasm_binary(
            "shared.wasm",
            &shared_mem,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            RelaxedSimdPolicy::ForbidAll,
            &[],
        )
        .unwrap_err();
        assert!(
            err_shared.contains("flags"),
            "Expected flags error, got: {err_shared}"
        );

        // 2. Memory64 (`flags = 0x05`) must be rejected
        let mem64 = build_synthetic_wasm(
            1,
            0x05,
            512,
            true,
            false,
            &[("sim_init", 0)],
            &[&[]],
            None,
            None,
        );
        let err_m64 = verify_wasm_binary(
            "mem64.wasm",
            &mem64,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            RelaxedSimdPolicy::ForbidAll,
            &[],
        )
        .unwrap_err();
        assert!(
            err_m64.contains("flags"),
            "Expected mem64 flags error, got: {err_m64}"
        );

        // 3. Multi-memory (`count = 2`) must be rejected
        let multi_mem = build_synthetic_wasm(
            2,
            0x01,
            512,
            true,
            false,
            &[("sim_init", 0)],
            &[&[]],
            None,
            None,
        );
        let err_multi = verify_wasm_binary(
            "multi_mem.wasm",
            &multi_mem,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            RelaxedSimdPolicy::ForbidAll,
            &[],
        )
        .unwrap_err();
        assert!(
            err_multi.contains("expected exactly 1"),
            "Expected mem count error, got: {err_multi}"
        );

        // 4. Missing `"memory"` export must be rejected
        let no_mem_exp = build_synthetic_wasm(
            1,
            0x01,
            512,
            false,
            false,
            &[("sim_init", 0)],
            &[&[]],
            None,
            None,
        );
        let err_no_exp = verify_wasm_binary(
            "no_mem_export.wasm",
            &no_mem_exp,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            RelaxedSimdPolicy::ForbidAll,
            &[],
        )
        .unwrap_err();
        assert!(
            err_no_exp.contains("export linear memory"),
            "Expected missing memory export error, got: {err_no_exp}"
        );

        // 5. Single oversized `.data` segment (`data_segments == 1`, bytes > budget) MUST be rejected!
        let oversized = vec![0xAAu8; 4096];
        let bloated_bss = build_minimal_wasm(512, false, "sim_init", &[], Some(&oversized));
        let err_data = verify_wasm_binary(
            "bloated.wasm",
            &bloated_bss,
            512,
            1024, // 1 KiB limit
            None,
            &[],
            RelaxedSimdPolicy::ForbidAll,
            &[],
        )
        .unwrap_err();
        assert!(
            err_data.contains(".data section payload"),
            "Expected .data byte cap error, got: {err_data}"
        );
    }

    #[test]
    fn verify_wasm_binary_detects_case_insensitive_host_workspace_and_cargo_home_leaks() {
        let wasm = build_minimal_wasm(
            512,
            false,
            "sim_init",
            &[],
            Some(b"panic at c:/dev/3.engine/crates/gerry-sim/src/lib.rs"),
        );
        let err = verify_wasm_binary(
            "leaked_ws.wasm",
            &wasm,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            RelaxedSimdPolicy::ForbidAll,
            &[Path::new(r"C:\Dev\3.engine")],
        )
        .unwrap_err();
        assert!(
            err.contains("leaked"),
            "Expected path leak error, got: {err}"
        );

        let wasm_cargo = build_minimal_wasm(
            512,
            false,
            "sim_init",
            &[],
            Some(b"D:\\CI_CACHE\\CARGO_HOME\\registry\\src"),
        );
        let err_cargo = verify_wasm_binary(
            "leaked_cargo.wasm",
            &wasm_cargo,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            RelaxedSimdPolicy::ForbidAll,
            &[Path::new(r"d:\ci_cache\cargo_home")],
        )
        .unwrap_err();
        assert!(
            err_cargo.contains("leaked"),
            "Expected relocated CARGO_HOME leak error, got: {err_cargo}"
        );
    }

    #[test]
    fn wasm_opcode_walker_catches_non_fma_internal_physics_callees_and_avoids_false_positives() {
        let make_v128_consts = |n: usize| -> Vec<u8> {
            let mut v = Vec::new();
            for _ in 0..n {
                v.extend_from_slice(&[0xfd, 0x0c]);
                v.extend_from_slice(&[0u8; 16]);
            }
            v
        };

        // 1. False-positive guard: `v128.const` payload containing relaxed-simd opcode byte patterns
        let mut const_instrs = vec![0xfd, 0x0c];
        const_instrs.extend_from_slice(&[
            0xfd, 0x80, 0x02, 0xfd, 0x8e, 0x02, 0xfd, 0x85, 0x02, 0x00, 0x00, 0x00, 0x00, 0x00,
            0x00, 0x00,
        ]);
        const_instrs.push(0x1a); // drop
        let safe_wasm = build_minimal_wasm(512, false, "sim_step_frame", &const_instrs, None);
        let summary = verify_wasm_binary(
            "safe_const.wasm",
            &safe_wasm,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            RelaxedSimdPolicy::ForbidAll,
            &[],
        )
        .expect("v128.const bytes resembling relaxed-simd must NOT false-positive");
        assert_eq!(summary.relaxed_simd_op_count, 0);

        // 2. Non-FMA relaxed op (`0x100` `i8x16.relaxed_swizzle`) MUST be rejected globally even in
        //    an allowlisted presentation function!
        let mut swizzle_instrs = make_v128_consts(2);
        swizzle_instrs.extend_from_slice(&[0xfd, 0x80, 0x02, 0x1a]); // 0x100 + drop
        let bad_non_fma = build_synthetic_wasm(
            1,
            0x01,
            512,
            true,
            false,
            &[("sim_step_frame", 0)],
            &[&[0x10, 0x01], &swizzle_instrs],
            None,
            Some(&[
                (0, "sim_step_frame"),
                (1, "cull_and_compact_visible_instances_inner"),
            ]),
        );
        let err_swizzle = verify_wasm_binary(
            "bad_swizzle.wasm",
            &bad_non_fma,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            RelaxedSimdPolicy::PresentationFmaOnly {
                allowed_name_substrings: ALLOWED_RELAXED_PRESENTATION_NAMES,
                allowed_relaxed_exports: ALLOWED_RELAXED_EXPORTS,
                max_relaxed_funcs: None,
                max_relaxed_ops: None,
            },
            &[],
        )
        .unwrap_err();
        assert!(
            err_swizzle.contains("0x100") && err_swizzle.contains("non-FMA"),
            "Expected global non-FMA rejection for 0x100, got: {err_swizzle}"
        );

        // 3. Internal non-exported physics callee (`step_tier_b_entities_simd`) containing `0x105`
        //    (`f32x4.relaxed_madd`) called by `sim_step_frame` MUST BE REJECTED!
        let mut fma_instrs = make_v128_consts(3);
        fma_instrs.extend_from_slice(&[0xfd, 0x85, 0x02, 0x1a]); // 0x105 f32x4.relaxed_madd + drop
        let leaked_internal_physics = build_synthetic_wasm(
            1,
            0x01,
            512,
            true,
            false,
            &[("sim_step_frame", 0)],
            &[&[0x10, 0x01], &fma_instrs],
            None,
            Some(&[
                (0, "sim_step_frame"),
                (1, "_ZN9gerry_sim12simd_kernels25step_tier_b_entities_simdE"),
            ]),
        );
        let err_phys = verify_wasm_binary(
            "leaked_physics.wasm",
            &leaked_internal_physics,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            RelaxedSimdPolicy::PresentationFmaOnly {
                allowed_name_substrings: ALLOWED_RELAXED_PRESENTATION_NAMES,
                allowed_relaxed_exports: ALLOWED_RELAXED_EXPORTS,
                max_relaxed_funcs: None,
                max_relaxed_ops: None,
            },
            &[],
        )
        .unwrap_err();
        assert!(
            err_phys.contains("step_tier_b_entities_simd") && err_phys.contains("0x105"),
            "Expected non-exported physics callee rejection, got: {err_phys}"
        );

        // 4. Transitive call-graph check: non-culling export `sim_set_camera_projection` calling
        //    internal helper #1 -> internal helper #2 (with `0x105`, stripped name section) MUST BE REJECTED!
        let leaked_transitive = build_synthetic_wasm(
            1,
            0x01,
            512,
            true,
            false,
            &[("sim_set_camera_projection", 0)],
            &[&[0x10, 0x01], &[0x10, 0x02], &fma_instrs],
            None,
            None,
        );
        let err_trans = verify_wasm_binary(
            "leaked_transitive.wasm",
            &leaked_transitive,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            RelaxedSimdPolicy::PresentationFmaOnly {
                allowed_name_substrings: ALLOWED_RELAXED_PRESENTATION_NAMES,
                allowed_relaxed_exports: ALLOWED_RELAXED_EXPORTS,
                max_relaxed_funcs: Some(1),
                max_relaxed_ops: Some(1),
            },
            &[],
        )
        .unwrap_err();
        assert!(
            err_trans.contains("sim_set_camera_projection") && err_trans.contains("func #2"),
            "Expected transitive call-graph rejection, got: {err_trans}"
        );

        // 5. Stripped post-opt binary where wasm-opt synthesized `0x105` into a 2nd internal
        //    function exceeds `max_relaxed_funcs: Some(1)` and MUST BE REJECTED!
        let synthesized_opt = build_synthetic_wasm(
            1,
            0x01,
            512,
            true,
            false,
            &[("sim_step_frame", 0)],
            &[&[0x10, 0x01, 0x10, 0x02], &fma_instrs, &fma_instrs],
            None,
            None,
        );
        let err_cap = verify_wasm_binary(
            "synthesized_opt.wasm",
            &synthesized_opt,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            RelaxedSimdPolicy::PresentationFmaOnly {
                allowed_name_substrings: ALLOWED_RELAXED_PRESENTATION_NAMES,
                allowed_relaxed_exports: ALLOWED_RELAXED_EXPORTS,
                max_relaxed_funcs: Some(1),
                max_relaxed_ops: Some(1),
            },
            &[],
        )
        .unwrap_err();
        assert!(
            err_cap.contains("exceeds verified cap 1"),
            "Expected max_relaxed_funcs cap rejection, got: {err_cap}"
        );

        // 6. Valid presentation-only `0x105` inside `cull_and_compact_visible_instances_inner`
        //    passes both unstripped (`name` section) and stripped (even if inlined into `sim_step_frame`)!
        let valid_raw = build_synthetic_wasm(
            1,
            0x01,
            512,
            true,
            false,
            &[("sim_step_frame", 0)],
            &[&[0x10, 0x01], &fma_instrs],
            None,
            Some(&[
                (0, "sim_step_frame"),
                (
                    1,
                    "_ZN9gerry_sim12simd_kernels39cull_and_compact_visible_instances_innerE",
                ),
            ]),
        );
        let raw_sum = verify_wasm_binary(
            "valid_raw.wasm",
            &valid_raw,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            RelaxedSimdPolicy::PresentationFmaOnly {
                allowed_name_substrings: ALLOWED_RELAXED_PRESENTATION_NAMES,
                allowed_relaxed_exports: ALLOWED_RELAXED_EXPORTS,
                max_relaxed_funcs: None,
                max_relaxed_ops: None,
            },
            &[],
        )
        .expect("Allowlisted presentation FMA must pass pre-opt raw check");
        assert!(raw_sum.has_name_section);
        assert_eq!(raw_sum.relaxed_simd_func_count, 1);
        assert_eq!(raw_sum.relaxed_simd_op_count, 1);

        // Even if `wasm-opt -O4` inlines the single culling helper into `sim_step_frame`,
        // stripped verification passes without a false positive because count == 1 and ops == 1!
        let inlined_opt = build_minimal_wasm(512, false, "sim_step_frame", &fma_instrs, None);
        let opt_sum = verify_wasm_binary(
            "inlined_opt.wasm",
            &inlined_opt,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            RelaxedSimdPolicy::PresentationFmaOnly {
                allowed_name_substrings: ALLOWED_RELAXED_PRESENTATION_NAMES,
                allowed_relaxed_exports: ALLOWED_RELAXED_EXPORTS,
                max_relaxed_funcs: Some(raw_sum.relaxed_simd_func_count),
                max_relaxed_ops: Some(raw_sum.relaxed_simd_op_count),
            },
            &[],
        )
        .expect("Post-opt inlined presentation FMA within verified cap must not false-positive");
        assert_eq!(opt_sum.relaxed_simd_func_count, 1);
        assert_eq!(opt_sum.relaxed_simd_op_count, 1);
    }

    #[test]
    fn wasm_verifier_rejects_start_element_call_indirect_and_strips_metadata_cleanly() {
        let mut fma_instrs = Vec::new();
        for _ in 0..3 {
            fma_instrs.extend_from_slice(&[0xfd, 0x0c]);
            fma_instrs.extend_from_slice(&[0u8; 16]);
        }
        fma_instrs.extend_from_slice(&[0xfd, 0x85, 0x02, 0x1a]); // 0x105 f32x4.relaxed_madd + drop

        let policy = RelaxedSimdPolicy::PresentationFmaOnly {
            allowed_name_substrings: ALLOWED_RELAXED_PRESENTATION_NAMES,
            allowed_relaxed_exports: ALLOWED_RELAXED_EXPORTS,
            max_relaxed_funcs: Some(4),
            max_relaxed_ops: None,
        };

        // 1. Section 8 (`Start`) pointing transitively to a relaxed-simd function MUST BE REJECTED!
        let mut with_start = build_synthetic_wasm(
            1,
            0x01,
            512,
            true,
            false,
            &[("sim_step_frame", 0)],
            &[&[0x10, 0x01], &fma_instrs],
            None,
            None,
        );
        // Append Section 8 (Start) pointing to func #0 (which calls func #1 with 0x105)
        push_section(&mut with_start, 8, &[0x00]);
        let err_start = verify_wasm_binary(
            "bad_start.wasm",
            &with_start,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            policy,
            &[],
        )
        .unwrap_err();
        assert!(
            err_start.contains("<start>") && err_start.contains("0x105"),
            "Expected Section 8 Start rejection, got: {err_start}"
        );

        // 2. Section 9 (`Element`) containing a relaxed-simd function directly MUST BE REJECTED!
        let mut with_elem_relaxed = build_synthetic_wasm(
            1,
            0x01,
            512,
            true,
            false,
            &[("sim_step_frame", 0)],
            &[&[0x10, 0x01], &fma_instrs],
            None,
            None,
        );
        // Table 0 (funcref, min=1) + Element seg 0 (active table 0, offset i32.const 0, [func #1])
        push_section(&mut with_elem_relaxed, 4, &[0x01, 0x70, 0x00, 0x01]);
        push_section(
            &mut with_elem_relaxed,
            9,
            &[0x01, 0x00, 0x41, 0x00, 0x0b, 0x01, 0x01],
        );
        let err_elem = verify_wasm_binary(
            "bad_elem.wasm",
            &with_elem_relaxed,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            policy,
            &[],
        )
        .unwrap_err();
        assert!(
            err_elem.contains("table-resident") && err_elem.contains("0x105"),
            "Expected Section 9 Element relaxed rejection, got: {err_elem}"
        );

        // 3. `call_indirect` (`0x11`) from non-culling export `sim_tick_count` -> table-resident
        //    helper #1 (clean itself!) -> direct call to relaxed func #2 MUST BE REJECTED!
        let call_ind_body = [0x41, 0x00, 0x11, 0x00, 0x00]; // i32.const 0; call_indirect type 0 table 0
        let mut with_call_indirect = build_synthetic_wasm(
            1,
            0x01,
            512,
            true,
            false,
            &[("sim_tick_count", 0)],
            &[&call_ind_body, &[0x10, 0x02], &fma_instrs],
            None,
            None,
        );
        push_section(&mut with_call_indirect, 4, &[0x01, 0x70, 0x00, 0x01]);
        push_section(
            &mut with_call_indirect,
            9,
            &[0x01, 0x00, 0x41, 0x00, 0x0b, 0x01, 0x01],
        );
        let err_ind = verify_wasm_binary(
            "bad_call_indirect.wasm",
            &with_call_indirect,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            policy,
            &[],
        )
        .unwrap_err();
        assert!(
            err_ind.contains("sim_tick_count") && err_ind.contains("func #2"),
            "Expected call_indirect BFS rejection, got: {err_ind}"
        );

        // 4. `--no-opt` verification + metadata stripping flow:
        //    Raw module carries `name` + `producers` + `target_features`; verifies allowlist pre-strip,
        //    then `strip_wasm_custom_metadata_sections` strips all three cleanly!
        let mut named_with_meta = build_synthetic_wasm(
            1,
            0x01,
            512,
            true,
            false,
            &[("sim_step_frame", 0)],
            &[&[0x10, 0x01], &fma_instrs],
            None,
            Some(&[
                (0, "sim_step_frame"),
                (
                    1,
                    "_ZN9gerry_sim12simd_kernels39cull_and_compact_visible_instances_innerE",
                ),
            ]),
        );
        let mut prod_sec = vec![9u8];
        prod_sec.extend_from_slice(b"producers");
        prod_sec.extend_from_slice(b"\x01\x08language\x01\x04Rust\x00");
        push_section(&mut named_with_meta, 0, &prod_sec);
        let mut tf_sec = vec![15u8];
        tf_sec.extend_from_slice(b"target_features");
        tf_sec.extend_from_slice(b"\x01+\x0crelaxed-simd");
        push_section(&mut named_with_meta, 0, &tf_sec);

        let pre_sum = verify_wasm_binary(
            "pre_strip.wasm",
            &named_with_meta,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            policy,
            &[],
        )
        .expect("Allowlisted pre-strip relaxed module must pass");
        assert!(pre_sum.has_name_section);
        assert!(pre_sum.has_producers_section);
        assert!(pre_sum.has_target_features_section);

        let stripped = strip_wasm_custom_metadata_sections(&named_with_meta)
            .expect("strip_wasm_custom_metadata_sections must succeed");
        let post_sum = verify_wasm_binary(
            "post_strip.wasm",
            &stripped,
            512,
            MAX_SIM_DATA_BYTES,
            None,
            &[],
            policy,
            &[],
        )
        .expect("Stripped module must remain valid");
        assert!(!post_sum.has_name_section);
        assert!(!post_sum.has_producers_section);
        assert!(!post_sum.has_target_features_section);
        assert_eq!(post_sum.relaxed_simd_op_count, 1);
    }

    #[test]
    fn wasm_opcode_walker_parses_existing_simd128_relaxed_and_audio_dsp_binaries_cleanly() {
        let require_bins = env::var("XTASK_REQUIRE_WASM_BINARIES")
            .map(|v| v == "1" || v.eq_ignore_ascii_case("true"))
            .unwrap_or(false);
        let wasm_dir = workspace_root().join("packages").join("abi").join("wasm");
        let sim_path = wasm_dir.join("gerry_sim_simd128.wasm");
        if sim_path.is_file() {
            const MAX_SIM_WASM_BYTES: usize = 2_621_440;
            let bytes = fs::read(&sim_path).expect("read gerry_sim_simd128.wasm");
            assert!(
                bytes.len() <= MAX_SIM_WASM_BYTES,
                "gerry_sim_simd128.wasm size regression: {} B exceeds guardrail ceiling {} B",
                bytes.len(),
                MAX_SIM_WASM_BYTES
            );
            let summary = verify_wasm_binary(
                "gerry_sim_simd128.wasm",
                &bytes,
                SIM_WASM_MEMORY_PAGES,
                MAX_SIM_DATA_BYTES,
                Some(MAX_SIM_FN_BYTES),
                SIM_REQUIRED_EXPORTS,
                RelaxedSimdPolicy::ForbidAll,
                &[],
            )
            .expect("gerry_sim_simd128.wasm must parse with 0 relaxed-simd opcodes");
            assert_eq!(summary.relaxed_simd_op_count, 0);
            assert!(summary.function_count > 100);
        } else if require_bins {
            panic!(
                "XTASK_REQUIRE_WASM_BINARIES=1 set, but {} is missing",
                sim_path.display()
            );
        }
        let relaxed_path = wasm_dir.join("gerry_sim_relaxed.wasm");
        if relaxed_path.is_file() {
            let bytes = fs::read(&relaxed_path).expect("read gerry_sim_relaxed.wasm");
            let summary = verify_wasm_binary(
                "gerry_sim_relaxed.wasm",
                &bytes,
                SIM_WASM_MEMORY_PAGES,
                MAX_SIM_DATA_BYTES,
                Some(MAX_SIM_FN_BYTES),
                SIM_REQUIRED_EXPORTS,
                RelaxedSimdPolicy::PresentationFmaOnly {
                    allowed_name_substrings: ALLOWED_RELAXED_PRESENTATION_NAMES,
                    allowed_relaxed_exports: ALLOWED_RELAXED_EXPORTS,
                    max_relaxed_funcs: Some(ALLOWED_RELAXED_PRESENTATION_NAMES.len()),
                    max_relaxed_ops: None,
                },
                &[],
            )
            .expect("gerry_sim_relaxed.wasm must satisfy PresentationFmaOnly policy");
            assert!(
                (1..=ALLOWED_RELAXED_PRESENTATION_NAMES.len())
                    .contains(&summary.relaxed_simd_func_count),
                "expected 1..={} relaxed-simd presentation functions, got {}",
                ALLOWED_RELAXED_PRESENTATION_NAMES.len(),
                summary.relaxed_simd_func_count
            );
            assert!(summary.relaxed_simd_op_count > 0);
        } else if require_bins {
            panic!(
                "XTASK_REQUIRE_WASM_BINARIES=1 set, but {} is missing",
                relaxed_path.display()
            );
        }
        let sim2d_path = wasm_dir.join("gerry_sim_2d_simd128.wasm");
        if sim2d_path.is_file() {
            let bytes = fs::read(&sim2d_path).expect("read gerry_sim_2d_simd128.wasm");
            let summary = verify_wasm_binary(
                "gerry_sim_2d_simd128.wasm",
                &bytes,
                SIM_WASM_MEMORY_PAGES,
                MAX_SIM_DATA_BYTES,
                Some(MAX_SIM_FN_BYTES),
                SIM_REQUIRED_EXPORTS,
                RelaxedSimdPolicy::ForbidAll,
                &[],
            )
            .expect("gerry_sim_2d_simd128.wasm must parse with 0 relaxed-simd opcodes");
            assert_eq!(summary.relaxed_simd_op_count, 0);
            assert!(summary.function_count > 100);
        } else if require_bins {
            panic!(
                "XTASK_REQUIRE_WASM_BINARIES=1 set, but {} is missing",
                sim2d_path.display()
            );
        }
        let sim2d_relaxed_path = wasm_dir.join("gerry_sim_2d_relaxed.wasm");
        if sim2d_relaxed_path.is_file() {
            let bytes = fs::read(&sim2d_relaxed_path).expect("read gerry_sim_2d_relaxed.wasm");
            let summary = verify_wasm_binary(
                "gerry_sim_2d_relaxed.wasm",
                &bytes,
                SIM_WASM_MEMORY_PAGES,
                MAX_SIM_DATA_BYTES,
                Some(MAX_SIM_FN_BYTES),
                SIM_REQUIRED_EXPORTS,
                RelaxedSimdPolicy::PresentationFmaOnly {
                    allowed_name_substrings: ALLOWED_RELAXED_PRESENTATION_NAMES,
                    allowed_relaxed_exports: ALLOWED_RELAXED_EXPORTS,
                    max_relaxed_funcs: Some(ALLOWED_RELAXED_PRESENTATION_NAMES.len()),
                    max_relaxed_ops: None,
                },
                &[],
            )
            .expect("gerry_sim_2d_relaxed.wasm must satisfy PresentationFmaOnly policy");
            assert!(
                (1..=ALLOWED_RELAXED_PRESENTATION_NAMES.len())
                    .contains(&summary.relaxed_simd_func_count),
                "expected 1..={} relaxed-simd presentation functions, got {}",
                ALLOWED_RELAXED_PRESENTATION_NAMES.len(),
                summary.relaxed_simd_func_count
            );
            assert!(summary.relaxed_simd_op_count > 0);
        } else if require_bins {
            panic!(
                "XTASK_REQUIRE_WASM_BINARIES=1 set, but {} is missing",
                sim2d_relaxed_path.display()
            );
        }
        let dsp_path = wasm_dir.join("gerry_audio_dsp.wasm");
        if dsp_path.is_file() {
            let bytes = fs::read(&dsp_path).expect("read gerry_audio_dsp.wasm");
            let summary = verify_wasm_binary(
                "gerry_audio_dsp.wasm",
                &bytes,
                AUDIO_WASM_MEMORY_PAGES,
                MAX_DSP_DATA_BYTES,
                None,
                AUDIO_REQUIRED_EXPORTS,
                RelaxedSimdPolicy::ForbidAll,
                &[],
            )
            .expect("gerry_audio_dsp.wasm must parse with 0 relaxed-simd opcodes");
            assert_eq!(summary.relaxed_simd_op_count, 0);
            assert!(summary.function_count >= 10);
        } else if require_bins {
            panic!(
                "XTASK_REQUIRE_WASM_BINARIES=1 set, but {} is missing",
                dsp_path.display()
            );
        }
        let dsp_lite_path = wasm_dir.join("gerry_audio_dsp.lite.wasm");
        if dsp_lite_path.is_file() {
            let bytes = fs::read(&dsp_lite_path).expect("read gerry_audio_dsp.lite.wasm");
            let summary = verify_wasm_binary(
                "gerry_audio_dsp.lite.wasm",
                &bytes,
                320,
                MAX_DSP_DATA_BYTES,
                None,
                AUDIO_REQUIRED_EXPORTS,
                RelaxedSimdPolicy::ForbidAll,
                &[],
            )
            .expect("gerry_audio_dsp.lite.wasm must parse with 0 relaxed-simd opcodes");
            assert_eq!(summary.relaxed_simd_op_count, 0);
            assert!(summary.function_count >= 10);
        } else if require_bins {
            panic!(
                "XTASK_REQUIRE_WASM_BINARIES=1 set, but {} is missing",
                dsp_lite_path.display()
            );
        }
    }

    #[test]
    fn wasm_allowlist_by_construction_rejects_unlisted_export_reaching_0x105() {
        let mut fma_instrs = Vec::new();
        for _ in 0..3 {
            fma_instrs.extend_from_slice(&[0xfd, 0x0c]);
            fma_instrs.extend_from_slice(&[0u8; 16]);
        }
        fma_instrs.extend_from_slice(&[0xfd, 0x85, 0x02, 0x1a]); // 0x105 f32x4.relaxed_madd + drop

        // Unlisted export `sim_unlisted_new_export` (stripped binary, no name section) calling
        // internal helper #1 containing `0x105` must be rejected by allowlist-by-construction!
        let unlisted = build_synthetic_wasm(
            1,
            0x01,
            512,
            true,
            false,
            &[("sim_unlisted_new_export", 0), ("sim_step_frame", 2)],
            &[&[0x10, 0x01], &fma_instrs, &[0x01]],
            None,
            None,
        );
        let err = verify_wasm_binary(
            "unlisted_export.wasm",
            &unlisted,
            512,
            MAX_SIM_DATA_BYTES,
            Some(MAX_SIM_FN_BYTES),
            &[],
            RelaxedSimdPolicy::PresentationFmaOnly {
                allowed_name_substrings: ALLOWED_RELAXED_PRESENTATION_NAMES,
                allowed_relaxed_exports: ALLOWED_RELAXED_EXPORTS,
                max_relaxed_funcs: Some(1),
                max_relaxed_ops: None,
            },
            &[],
        )
        .unwrap_err();
        assert!(
            err.contains("sim_unlisted_new_export") && err.contains("0x105"),
            "Expected allowlist-by-construction rejection for unlisted export reaching 0x105, got: {err}"
        );
    }

    #[test]
    fn verify_wasm_binary_enforces_max_sim_fn_bytes_cap_and_required_exports() {
        let oversized_body = vec![0x01u8; MAX_SIM_FN_BYTES]; // +2 bytes header/end => > MAX_SIM_FN_BYTES
        let oversized_wasm =
            build_minimal_wasm(512, false, "sim_abi_version", &oversized_body, None);
        let err_cap = verify_wasm_binary(
            "oversized_fn.wasm",
            &oversized_wasm,
            512,
            MAX_SIM_DATA_BYTES,
            Some(MAX_SIM_FN_BYTES),
            &["sim_abi_version"],
            RelaxedSimdPolicy::ForbidAll,
            &[],
        )
        .unwrap_err();
        assert!(
            err_cap.contains("max function body size")
                && err_cap.contains(&MAX_SIM_FN_BYTES.to_string()),
            "Expected MAX_SIM_FN_BYTES cap error, got: {err_cap}"
        );

        let missing_export_wasm = build_minimal_wasm(512, false, "sim_init", &[], None);
        let err_missing = verify_wasm_binary(
            "missing_abi_ver.wasm",
            &missing_export_wasm,
            512,
            MAX_SIM_DATA_BYTES,
            Some(MAX_SIM_FN_BYTES),
            &["sim_abi_version"],
            RelaxedSimdPolicy::ForbidAll,
            &[],
        )
        .unwrap_err();
        assert!(
            err_missing.contains("sim_abi_version"),
            "Expected missing sim_abi_version error, got: {err_missing}"
        );

        let ok_wasm = build_minimal_wasm(512, false, "dsp_abi_version", &[], None);
        let ok = verify_wasm_binary(
            "ok_dsp.wasm",
            &ok_wasm,
            512,
            MAX_SIM_DATA_BYTES,
            Some(MAX_SIM_FN_BYTES),
            &["dsp_abi_version"],
            RelaxedSimdPolicy::ForbidAll,
            &[],
        )
        .expect("module exporting required dsp_abi_version within cap must pass");
        assert!(ok.max_func_body_bytes <= MAX_SIM_FN_BYTES);
    }

    #[test]
    fn codegen_audio_host_abi_contains_only_audio_subset_and_versions() {
        let ts = codegen::generate_audio_host_abi_typescript();
        for required in [
            "GERRY_ABI_VERSION",
            "DSP_ABI_VERSION",
            "SetParam: 8,",
            "AUDIO_PARAM_REVERB_RT60_DC",
            "AUDIO_PARAM_DIST_MODEL",
            "AUDIO_PARAM_BUS_LPF_HZ_BASE",
            "AUDIO_VOICE_ENDED_RING_CAPACITY",
            "AudioParamId",
            "voiceEndedSeq",
            "lastEndedVoiceId",
            "voiceEndedRingPacked",
        ] {
            assert!(
                ts.contains(required),
                "audio-host ABI subset missing `{required}`"
            );
        }
        for forbidden in [
            "INPUT_FRAME_STATE_BYTES",
            "RENDER_FRAME_MAGIC",
            "GAME_CMD_MAGIC",
            "GCOL_MAGIC",
            "RENDER_ANIM_MAGIC",
            "NAV_INFO_MAGIC",
            "SLICE_STATE_MAGIC",
            "PHYSICS_QUERY_MAGIC",
        ] {
            assert!(
                !ts.contains(forbidden),
                "audio-host ABI subset leaked private symbol `{forbidden}`"
            );
        }
    }

    #[test]
    fn wasm_verifier_rejects_polish_symbols_in_relaxed_simd_even_if_named_like_presentation() {
        let mut fma_instrs = Vec::new();
        for _ in 0..3 {
            fma_instrs.extend_from_slice(&[0xfd, 0x0c]);
            fma_instrs.extend_from_slice(&[0u8; 16]);
        }
        fma_instrs.extend_from_slice(&[0xfd, 0x85, 0x02, 0x1a]); // 0x105 f32x4.relaxed_madd + drop

        let policy = RelaxedSimdPolicy::PresentationFmaOnly {
            allowed_name_substrings: ALLOWED_RELAXED_PRESENTATION_NAMES,
            allowed_relaxed_exports: ALLOWED_RELAXED_EXPORTS,
            max_relaxed_funcs: Some(4),
            max_relaxed_ops: None,
        };

        for (case_label, export_name, debug_name) in [
            (
                "gerry_polish crate debug symbol (even containing frustum_cull)",
                "sim_step_frame",
                "gerry_polish::frustum_cull_helper",
            ),
            (
                "::polish:: module path",
                "sim_step_frame",
                "gerry_sim::polish::update_governor",
            ),
            (
                "legacy mangled ::polish:: symbol",
                "sim_step_frame",
                "_ZN9gerry_sim6polish15update_governorE",
            ),
            (
                "polish_ prefix debug symbol",
                "sim_step_frame",
                "polish_step_residency",
            ),
        ] {
            let wasm = build_synthetic_wasm(
                1,
                0x01,
                512,
                true,
                false,
                &[(export_name, 0)],
                &[&[0x10, 0x01], &fma_instrs],
                None,
                Some(&[(0, export_name), (1, debug_name)]),
            );
            let err = verify_wasm_binary(
                "polish_relaxed.wasm",
                &wasm,
                512,
                MAX_SIM_DATA_BYTES,
                Some(MAX_SIM_FN_BYTES),
                &[],
                policy,
                &[],
            )
            .unwrap_err();
            assert!(
                err.contains("polish code MUST NOT emit relaxed-simd opcodes")
                    && err.contains("0x105"),
                "Case `{case_label}` should trigger explicit polish relaxed-simd rejection, got: {err}"
            );
        }

        // Even on a stripped binary (no `name` section), an export symbol matching `polish_`
        // with relaxed-simd ops MUST trigger the explicit polish rejection!
        let stripped_polish_export = build_synthetic_wasm(
            1,
            0x01,
            512,
            true,
            false,
            &[("polish_cull_fast", 0)],
            &[&fma_instrs],
            None,
            None,
        );
        let err_export = verify_wasm_binary(
            "stripped_polish_export.wasm",
            &stripped_polish_export,
            512,
            MAX_SIM_DATA_BYTES,
            Some(MAX_SIM_FN_BYTES),
            &[],
            policy,
            &[],
        )
        .unwrap_err();
        assert!(
            err_export.contains("polish code MUST NOT emit relaxed-simd opcodes")
                && err_export.contains("polish_cull_fast")
                && err_export.contains("0x105"),
            "Expected stripped polish export relaxed-simd rejection, got: {err_export}"
        );
    }

    #[test]
    fn atomic_write_file_creates_and_replaces_existing_file_cleanly() {
        let dir = env::temp_dir().join(format!("xtask_atomic_test_{}", std::process::id()));
        fs::create_dir_all(&dir).expect("create temp dir");
        let target = dir.join("artifact.wasm");
        atomic_write_file(&target, b"first-payload").expect("initial atomic write");
        assert_eq!(fs::read(&target).unwrap(), b"first-payload");
        atomic_write_file(&target, b"second-payload-longer").expect("overwrite atomic write");
        assert_eq!(fs::read(&target).unwrap(), b"second-payload-longer");
        let _ = fs::remove_dir_all(&dir);
    }
}
