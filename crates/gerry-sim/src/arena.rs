//! Zero-Allocation Per-Frame 256 KiB Bump Arena (`FrameBumpArena`).
//!
//! Pre-allocated inside fixed `.bss` Wasm linear memory with 64-byte cache-line
//! alignment so steady-state frame execution performs ZERO `malloc`/`free`/`memory.grow()`.

use core::mem::{align_of, size_of};
use core::ptr::NonNull;

/// Exact 256 KiB (`262,144 B`, 5x the 51.2 KiB 50k-entity culling working set) per-frame
/// scratch arena, preserving maximum heap headroom inside the fixed 32.0 MiB Wasm linear memory slab.
pub const FRAME_ARENA_BYTES: usize = 256 * 1024;
const CACHE_LINE_ALIGN: usize = 64;

/// O(1) rewind checkpoint inside [`FrameBumpArena`].
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
pub struct ArenaMark(usize);

/// 64-byte cache-line aligned backing slab for `FrameBumpArena`.
#[repr(C, align(64))]
pub struct FrameBumpArena {
    buf: [u8; FRAME_ARENA_BYTES],
    offset: usize,
    last_frame_used: usize,
    high_water_mark: usize,
}

impl FrameBumpArena {
    /// Const constructor so `FrameBumpArena` resides directly in zero-initialized `.bss`
    /// without ever touching the call stack or heap allocator.
    #[inline]
    pub const fn new() -> Self {
        Self {
            buf: [0u8; FRAME_ARENA_BYTES],
            offset: 0,
            last_frame_used: 0,
            high_water_mark: 0,
        }
    }

    /// Allocates a zero-initialized `FrameBumpArena` directly on the heap without staging
    /// `256 KiB` on the call stack (safe on 1 MiB Windows/Wasm stacks).
    pub fn boxed_zeroed() -> Box<Self> {
        let layout = std::alloc::Layout::new::<Self>();
        // SAFETY: `FrameBumpArena::new()` is strictly all-zero bits and `layout.size() > 0`.
        let ptr = unsafe { std::alloc::alloc_zeroed(layout) as *mut Self };
        if ptr.is_null() {
            std::alloc::handle_alloc_error(layout);
        }
        // SAFETY: `ptr` was allocated via the global allocator with `Layout::new::<Self>()`.
        unsafe { Box::from_raw(ptr) }
    }

    /// Resets the arena cursor in O(1) (`1` store) at the start/end of a frame.
    #[inline]
    pub fn reset(&mut self) {
        self.last_frame_used = self.offset;
        if self.offset > self.high_water_mark {
            self.high_water_mark = self.offset;
        }
        self.offset = 0;
    }

    /// Captures the current byte cursor so temporary sub-step scratch can be reclaimed via [`Self::rewind`].
    #[inline]
    pub const fn mark(&self) -> ArenaMark {
        ArenaMark(self.offset)
    }

    /// Rewinds the arena cursor back to `mark` in O(1), updating [`Self::high_water_mark_bytes`]
    /// so sub-step scratch peaks remain visible after reclamation.
    #[inline]
    pub fn rewind(&mut self, mark: ArenaMark) {
        debug_assert!(
            mark.0 <= self.offset,
            "ArenaMark outlived reset or moved forward"
        );
        if self.offset > self.high_water_mark {
            self.high_water_mark = self.offset;
        }
        if mark.0 <= self.offset {
            self.offset = mark.0;
        }
    }

    #[inline]
    pub const fn capacity_bytes(&self) -> usize {
        FRAME_ARENA_BYTES
    }

    #[inline]
    pub const fn used_bytes(&self) -> usize {
        self.offset
    }

    #[inline]
    pub const fn last_frame_used_bytes(&self) -> usize {
        self.last_frame_used
    }

    #[inline]
    pub const fn high_water_mark_bytes(&self) -> usize {
        self.high_water_mark
    }

    /// Computes an aligned raw pointer for `len` elements of `T` against the *actual* base
    /// pointer address (safe even when `align_of::<T>() > 64`), advancing `self.offset`.
    #[inline]
    fn alloc_aligned_ptr<T>(&mut self, len: usize) -> Option<*mut T> {
        if len == 0 {
            return Some(NonNull::<T>::dangling().as_ptr());
        }
        let align = align_of::<T>().max(CACHE_LINE_ALIGN);
        let byte_len = len.checked_mul(size_of::<T>())?;
        // SAFETY: `self.offset <= FRAME_ARENA_BYTES` is an invariant maintained by all methods.
        let cur_ptr = unsafe { self.buf.as_mut_ptr().add(self.offset) };
        let pad = cur_ptr.align_offset(align);
        if pad == usize::MAX {
            return None;
        }
        let aligned_start = self.offset.checked_add(pad)?;
        let end = aligned_start.checked_add(byte_len)?;
        if end > FRAME_ARENA_BYTES {
            return None;
        }
        self.offset = end;
        // SAFETY: `aligned_start + byte_len <= FRAME_ARENA_BYTES` and `cur_ptr.add(pad)` is
        // aligned to `align >= align_of::<T>()`.
        Some(unsafe { self.buf.as_mut_ptr().add(aligned_start) as *mut T })
    }

    /// Allocates a mutable slice of `len` `Copy` elements aligned to `max(align_of::<T>(), 64)`
    /// bytes, writing every element via raw pointer BEFORE forming `&mut [T]` so types with
    /// invalid bit patterns (`bool`, `NonZeroU32`, enums) never encounter UB.
    #[inline]
    pub fn alloc_slice_fill<T: Copy>(&mut self, len: usize, fill: T) -> Option<&mut [T]> {
        if len == 0 {
            return Some(&mut []);
        }
        if size_of::<T>() == 0 {
            if len > isize::MAX as usize {
                return None;
            }
            // SAFETY: For a ZST, a non-null aligned dangling pointer is valid for any slice
            // of length `<= isize::MAX` without touching memory or running an O(len) fill loop.
            return Some(unsafe {
                core::slice::from_raw_parts_mut(NonNull::<T>::dangling().as_ptr(), len)
            });
        }
        let ptr = self.alloc_aligned_ptr::<T>(len)?;
        // SAFETY: `ptr` points to `len` writable, properly aligned slots exclusively owned via `&mut self`.
        // Every element is initialized via `ptr::write` before `slice::from_raw_parts_mut` creates `&mut [T]`.
        unsafe {
            for i in 0..len {
                ptr.add(i).write(fill);
            }
            Some(core::slice::from_raw_parts_mut(ptr, len))
        }
    }

    /// Allocates an uninitialized slice of `len` `Copy` elements aligned to
    /// `max(align_of::<T>(), 64)` bytes without an upfront zero-fill pass.
    #[inline]
    pub fn alloc_uninit_slice<T: Copy>(
        &mut self,
        len: usize,
    ) -> Option<&mut [core::mem::MaybeUninit<T>]> {
        if len == 0 {
            return Some(&mut []);
        }
        if size_of::<T>() == 0 {
            if len > isize::MAX as usize {
                return None;
            }
            // SAFETY: For a ZST, a non-null aligned dangling pointer is valid for any slice
            // of length `<= isize::MAX` without touching backing memory.
            return Some(unsafe {
                core::slice::from_raw_parts_mut(
                    NonNull::<core::mem::MaybeUninit<T>>::dangling().as_ptr(),
                    len,
                )
            });
        }
        let ptr = self.alloc_aligned_ptr::<core::mem::MaybeUninit<T>>(len)?;
        // SAFETY: `ptr` points to `len` writable, properly aligned `MaybeUninit<T>` slots
        // exclusively borrowed from `self.buf`.
        Some(unsafe { core::slice::from_raw_parts_mut(ptr, len) })
    }

    /// Allocates an uninitialized bounded write cursor of `max_len` `Copy` elements aligned to
    /// `max(align_of::<T>(), 64)` bytes without zeroing upfront.
    #[inline]
    pub fn alloc_uninit_cursor<T: Copy>(&mut self, max_len: usize) -> Option<ArenaCursor<'_, T>> {
        if size_of::<T>() == 0 {
            if max_len > isize::MAX as usize {
                return None;
            }
            return Some(ArenaCursor {
                ptr: NonNull::<T>::dangling().as_ptr(),
                len: 0,
                cap: max_len,
                _marker: core::marker::PhantomData,
            });
        }
        let ptr = self.alloc_aligned_ptr::<T>(max_len)?;
        Some(ArenaCursor {
            ptr,
            len: 0,
            cap: max_len,
            _marker: core::marker::PhantomData,
        })
    }
}

impl Default for FrameBumpArena {
    #[inline]
    fn default() -> Self {
        Self::new()
    }
}

/// Zero-allocation bounded write cursor backed by `FrameBumpArena`.
pub struct ArenaCursor<'a, T: Copy> {
    ptr: *mut T,
    len: usize,
    cap: usize,
    _marker: core::marker::PhantomData<&'a mut [T]>,
}

impl<'a, T: Copy> ArenaCursor<'a, T> {
    #[inline(always)]
    pub fn push(&mut self, val: T) -> bool {
        if self.len >= self.cap {
            return false;
        }
        // SAFETY: `self.len < self.cap` within arena-allocated region aligned for `T`.
        unsafe {
            self.ptr.add(self.len).write(val);
        }
        self.len += 1;
        true
    }

    #[inline(always)]
    pub const fn len(&self) -> usize {
        self.len
    }

    #[inline(always)]
    pub const fn is_empty(&self) -> bool {
        self.len == 0
    }

    #[inline(always)]
    pub fn as_slice(&self) -> &[T] {
        // SAFETY: `0..self.len` elements were initialized via `push`.
        unsafe { core::slice::from_raw_parts(self.ptr, self.len) }
    }
}
