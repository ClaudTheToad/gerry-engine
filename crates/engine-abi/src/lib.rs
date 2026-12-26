//! `#![no_std]` Cross-Layer Binary ABI Contracts for the 3.engine Web Game Engine.
//!
//! Every structure in this crate is `#[repr(C)]` with explicit cache-line or SIMD
//! alignment, verified at compile time and unit-test time via `size_of`, `align_of`,
//! and `core::mem::offset_of!`. `crates/xtask` reads these exact definitions to
//! emit `packages/abi/src/index.ts` with zero byte drift between Rust and TypeScript.

#![cfg_attr(not(test), no_std)]

#[cfg(not(target_endian = "little"))]
compile_error!("3.engine ABI requires little-endian memory layout");

pub mod audio;
pub mod input;
pub mod render;

pub use audio::*;
pub use input::*;
pub use render::*;
