//! `crates/engine-sim`: Zero-Glue Wasm `cdylib` Simulation, AoSoA World, Tiered Rapier/Parry
//! Physics, SIMD128 / Relaxed-SIMD Frustum Culling & Wright-Phased 5-Ray Acoustic Occlusion.
//!
//! Exports raw `#[no_mangle] pub extern "C"` entrypoints over a fixed `32.0 MiB` (`512` pages)
//! non-shared Wasm linear memory (`0` `wasm-bindgen` JS glue, `0` steady-state heap allocations,
//! `0` `memory.grow()` calls).

#[cfg(not(any(feature = "dim3", feature = "dim2")))]
compile_error!("Enable either `dim3` or `dim2` feature on `engine-sim`.");

#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod acoustics;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod aosoa;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod arena;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod hibitset;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod physics;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod simd_kernels;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod world_sim;

#[cfg(any(feature = "dim3", feature = "dim2"))]
mod runtime {
    use crate::aosoa::AoSoAWorld;
    use crate::arena::FrameBumpArena;
    use crate::physics::{
        build_static_scene_boxes, DefaultPhysicsBackend, PhysicsBackend, StaticBoxColliderDesc,
        STATIC_SCENE_BOX_COUNT,
    };
    use crate::world_sim::WorldSimulation;
    use core::cell::UnsafeCell;
    #[cfg(not(target_arch = "wasm32"))]
    use engine_abi::SIM_WASM_MEMORY_PAGES;
    use engine_abi::{
        AudioCommandPacket, InputFrameState, RenderBucketDescriptor, RenderFrameHeader,
        RenderInstanceRecord, AUDIO_WASM_INBOX_CAPACITY, RENDER_MAX_BUCKETS, RENDER_MAX_INSTANCES,
    };

    struct SyncArena<T>(UnsafeCell<T>);

    // SAFETY:
    // - On single-threaded `wasm32` (`not(target_feature = "atomics")`), `engine-sim.wasm` executes
    //   exclusively on a single thread over private non-shared linear memory (`shared: false`).
    // - On native multi-threaded `rlib` hosts (and any atomic target), every C-ABI entrypoint that
    //   reads or mutates the global arena state acquires `NATIVE_SIM_LOCK`, preventing data races
    //   and `&mut` aliasing across concurrent threads.
    unsafe impl<T> Sync for SyncArena<T> {}

    #[cfg(not(all(target_arch = "wasm32", not(target_feature = "atomics"))))]
    static NATIVE_SIM_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[cfg(not(all(target_arch = "wasm32", not(target_feature = "atomics"))))]
    #[inline]
    fn lock_sim_host() -> std::sync::MutexGuard<'static, ()> {
        NATIVE_SIM_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    #[cfg(all(target_arch = "wasm32", not(target_feature = "atomics")))]
    #[inline(always)]
    fn lock_sim_host() {}

    // ============================================================================
    // Pre-Allocated Strictly All-Zero `.bss` Arenas (0 Bytes in `.wasm` `.data`!)
    // ============================================================================

    static INPUT_FRAME: SyncArena<InputFrameState> =
        SyncArena(UnsafeCell::new(InputFrameState::zeroed()));
    static RENDER_HEADER: SyncArena<RenderFrameHeader> =
        SyncArena(UnsafeCell::new(RenderFrameHeader::zeroed()));
    static RENDER_INSTANCES: SyncArena<[RenderInstanceRecord; RENDER_MAX_INSTANCES]> = SyncArena(
        UnsafeCell::new([RenderInstanceRecord::zeroed(); RENDER_MAX_INSTANCES]),
    );
    static RENDER_BUCKETS: SyncArena<[RenderBucketDescriptor; RENDER_MAX_BUCKETS]> = SyncArena(
        UnsafeCell::new([RenderBucketDescriptor::zeroed(); RENDER_MAX_BUCKETS]),
    );
    static AUDIO_OUTBOX: SyncArena<[AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY]> = SyncArena(
        UnsafeCell::new([AudioCommandPacket::nop(); AUDIO_WASM_INBOX_CAPACITY]),
    );
    static STATIC_BOXES: SyncArena<[StaticBoxColliderDesc; STATIC_SCENE_BOX_COUNT]> = SyncArena(
        UnsafeCell::new([StaticBoxColliderDesc::zeroed(); STATIC_SCENE_BOX_COUNT]),
    );

    /// Fixed `.bss` AoSoA World (`~4.15 MiB`, strictly zero-initialized at link time!).
    static AOSOA_WORLD: SyncArena<AoSoAWorld> = SyncArena(UnsafeCell::new(AoSoAWorld::zeroed()));
    /// Fixed `.bss` 1.0 MiB Per-Frame Bump Arena (`0` runtime heap allocs!).
    static FRAME_ARENA: SyncArena<FrameBumpArena> =
        SyncArena(UnsafeCell::new(FrameBumpArena::new()));
    /// Lazily initialized monomorphized `WorldSimulation<DefaultPhysicsBackend>`.
    static WORLD_SIM: SyncArena<Option<Box<WorldSimulation<DefaultPhysicsBackend>>>> =
        SyncArena(UnsafeCell::new(None));

    #[inline]
    fn current_wasm_memory_pages() -> u32 {
        #[cfg(target_arch = "wasm32")]
        {
            core::arch::wasm32::memory_size(0) as u32
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            SIM_WASM_MEMORY_PAGES
        }
    }

    /// Internal unlocked initializer (`#[inline(never)]` keeps cold startup code out of
    /// hot `sim_step_frame`, slashing Wasm `.code` size and avoiding `&mut` re-entrancy UB).
    ///
    /// # Safety
    /// Caller must hold exclusive access via `lock_sim_host()` and must NOT hold any live
    /// reference into `WORLD_SIM`, `AOSOA_WORLD`, `FRAME_ARENA`, `RENDER_*`, `INPUT_FRAME`,
    /// `AUDIO_OUTBOX`, or `STATIC_BOXES`.
    #[inline(never)]
    unsafe fn sim_init_unlocked() {
        *INPUT_FRAME.0.get() = InputFrameState::zeroed();
        *STATIC_BOXES.0.get() = build_static_scene_boxes();
        (*RENDER_INSTANCES.0.get()).fill(RenderInstanceRecord::identity());

        // CRITICAL 32 MiB FIXED-MEMORY GUARD: Drop any previous solver instance BEFORE
        // constructing/re-initializing so two ~11 MiB Rapier worlds never coexist in RAM!
        let sim_slot = &mut *WORLD_SIM.0.get();
        drop(sim_slot.take());

        let mut sim = Box::new(WorldSimulation::new(DefaultPhysicsBackend::new()));
        sim.init_world(
            &mut *AOSOA_WORLD.0.get(),
            &mut *FRAME_ARENA.0.get(),
            &mut *RENDER_HEADER.0.get(),
            &mut *RENDER_INSTANCES.0.get(),
            &mut *RENDER_BUCKETS.0.get(),
            &mut *AUDIO_OUTBOX.0.get(),
            current_wasm_memory_pages(),
        );
        *sim_slot = Some(sim);
    }

    // ============================================================================
    // Raw Zero-Glue `extern "C"` Wasm ABI Exports
    // ============================================================================

    /// Initializes (or cleanly resets in-place without double-allocation!) the 50,000-entity
    /// Hybrid 2-Tier world (`10,000` Rapier bodies + `40,000` AoSoA `simd128` entities + `24`
    /// static architectural slabs + spatialized occluded audio beacons).
    #[inline(never)]
    #[no_mangle]
    pub extern "C" fn sim_init() {
        let _guard = lock_sim_host();
        // SAFETY: Protected by `lock_sim_host()`; no references to static arenas are live.
        unsafe {
            sim_init_unlocked();
        }
    }

    /// Canonical pointer to the 64-byte `InputFrameState` in `engine-sim.wasm` linear memory.
    #[no_mangle]
    pub extern "C" fn sim_input_state_ptr() -> *mut InputFrameState {
        INPUT_FRAME.0.get()
    }

    /// Alias to `sim_input_state_ptr` matching the C-ABI export list.
    #[no_mangle]
    pub extern "C" fn sim_input_ptr() -> *mut InputFrameState {
        INPUT_FRAME.0.get()
    }

    /// Pointer to the 64-byte `RenderFrameHeader` in `engine-sim.wasm` linear memory.
    #[no_mangle]
    pub extern "C" fn sim_render_header_ptr() -> *const RenderFrameHeader {
        RENDER_HEADER.0.get()
    }

    /// Pointer to the 256-slot (`8,192 B`) outgoing `AudioCommandPacket` staging buffer.
    #[no_mangle]
    pub extern "C" fn sim_audio_outbox_ptr() -> *const AudioCommandPacket {
        AUDIO_OUTBOX.0.get() as *const AudioCommandPacket
    }

    /// Number of `AudioCommandPacket`s emitted during the most recent `sim_init()` or `sim_step_frame()`.
    #[no_mangle]
    pub extern "C" fn sim_audio_outbox_len() -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            (*WORLD_SIM.0.get())
                .as_ref()
                .map(|s| s.acoustics.outbox_len())
                .unwrap_or(0)
        }
    }

    /// Cumulative count of `AudioCommandPacket`s dropped due to `AUDIO_WASM_INBOX_CAPACITY` overflow.
    #[no_mangle]
    pub extern "C" fn sim_audio_outbox_dropped() -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            (*WORLD_SIM.0.get())
                .as_ref()
                .map(|s| s.acoustics.outbox_dropped_count())
                .unwrap_or(0)
        }
    }

    /// Advances the engine by `dt_seconds` (running Fiedler fixed-timestep 60 Hz physics/AI/acoustics
    /// + per-frame 120Hz+ camera look & SIMD 6-plane frustum culling/interpolation compaction).
    ///
    /// Returns the number of outgoing `AudioCommandPacket`s written to `sim_audio_outbox_ptr()`.
    #[no_mangle]
    pub extern "C" fn sim_step_frame(dt_seconds: f32) -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            // Check initialization BEFORE forming `&mut WorldSimulation` so `sim_init_unlocked()`
            // never aliases a live `&mut *WORLD_SIM.0.get()` reference (Rustonomicon §3.2).
            if (*WORLD_SIM.0.get()).is_none() {
                sim_init_unlocked();
            }
            let sim = (*WORLD_SIM.0.get()).as_mut().expect("initialized");
            sim.step_frame(
                dt_seconds,
                &mut *INPUT_FRAME.0.get(),
                &mut *AOSOA_WORLD.0.get(),
                &mut *FRAME_ARENA.0.get(),
                &mut *RENDER_HEADER.0.get(),
                &mut *RENDER_INSTANCES.0.get(),
                &mut *RENDER_BUCKETS.0.get(),
                &mut *AUDIO_OUTBOX.0.get(),
                current_wasm_memory_pages(),
            )
        }
    }

    /// Backwards-compatible alias to `sim_step_frame(dt_seconds)`.
    #[no_mangle]
    pub extern "C" fn sim_step(dt_seconds: f32) -> u32 {
        sim_step_frame(dt_seconds)
    }

    /// Updates camera perspective projection parameters used for 6-plane Gribb-Hartmann frustum culling.
    #[no_mangle]
    pub extern "C" fn sim_set_camera_projection(
        fov_y_radians: f32,
        aspect_ratio: f32,
        near_plane: f32,
        far_plane: f32,
    ) {
        let _guard = lock_sim_host();
        unsafe {
            if let Some(sim) = (*WORLD_SIM.0.get()).as_mut() {
                if fov_y_radians.is_finite() && fov_y_radians > 0.1 && fov_y_radians < 3.0 {
                    sim.camera.fov_y_rad = fov_y_radians;
                }
                if aspect_ratio.is_finite() && aspect_ratio > 0.1 {
                    sim.camera.aspect_ratio = aspect_ratio;
                }
                if near_plane.is_finite() && near_plane > 0.01 {
                    sim.camera.near_plane = near_plane;
                }
                if far_plane.is_finite() && far_plane > sim.camera.near_plane + 1.0 {
                    sim.camera.far_plane = far_plane;
                }
            }
        }
    }

    /// Total active dynamic entities in `AoSoAWorld` (`50,000` after `sim_init()`).
    #[no_mangle]
    pub extern "C" fn sim_total_entity_count() -> u32 {
        let _guard = lock_sim_host();
        unsafe { (*AOSOA_WORLD.0.get()).active_entity_count() }
    }

    /// Currently awake (non-sleeping) Rapier rigid bodies (`<= 2,200` steady-state).
    #[no_mangle]
    pub extern "C" fn sim_awake_body_count() -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            (*WORLD_SIM.0.get())
                .as_ref()
                .map(|s| s.physics.awake_body_count())
                .unwrap_or(0)
        }
    }

    /// Cumulative 60 Hz fixed simulation ticks executed since `sim_init()`.
    #[no_mangle]
    pub extern "C" fn sim_tick_count() -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            (*WORLD_SIM.0.get())
                .as_ref()
                .map(|s| s.tick_count)
                .unwrap_or(0)
        }
    }

    /// Visible culled instance count written to `RENDER_INSTANCES` on the last frame.
    #[no_mangle]
    pub extern "C" fn sim_visible_instance_count() -> u32 {
        let _guard = lock_sim_host();
        unsafe { (*RENDER_HEADER.0.get()).visible_instance_count }
    }

    /// Active compacted draw bucket count written to `RENDER_BUCKETS` on the last frame.
    #[no_mangle]
    pub extern "C" fn sim_active_bucket_count() -> u32 {
        let _guard = lock_sim_host();
        unsafe { (*RENDER_HEADER.0.get()).active_bucket_count }
    }

    /// Pointer to the 24 `StaticBoxColliderDesc` (`32 B` each) architectural geometry descriptors
    /// (ground, 16 acoustic diffraction pillars, and 7 sealed occlusion chamber walls/doorway/roof).
    #[no_mangle]
    pub extern "C" fn sim_static_collider_ptr() -> *const StaticBoxColliderDesc {
        STATIC_BOXES.0.get() as *const StaticBoxColliderDesc
    }

    /// Number of static architectural box descriptors (`24`).
    #[no_mangle]
    pub extern "C" fn sim_static_collider_count() -> u32 {
        STATIC_SCENE_BOX_COUNT as u32
    }

    /// Bytes consumed in the 1.0 MiB zero-alloc `FrameBumpArena` during the last frame.
    #[no_mangle]
    pub extern "C" fn sim_frame_arena_used_bytes() -> u32 {
        let _guard = lock_sim_host();
        unsafe { (*FRAME_ARENA.0.get()).used_bytes() as u32 }
    }

    /// Number of BVH acoustic occlusion rays cast during the most recent 60 Hz tick (`<= 200`).
    #[no_mangle]
    pub extern "C" fn sim_last_acoustic_rays_cast() -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            (*WORLD_SIM.0.get())
                .as_ref()
                .map(|s| s.acoustics.last_tick_rays_cast())
                .unwrap_or(0)
        }
    }

    // ============================================================================
    // Unit & Empirical Invariant Verification Suite (`cargo test -p engine-sim`)
    // ============================================================================

    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::acoustics::{probe_5ray_cross_aperture, MAX_ACOUSTIC_RAYS_PER_TICK};
        use crate::hibitset::{HiBitSet64, HIBITSET_MAX_CHUNKS4};
        use crate::physics::{ray_intersect_aabb_3d, INITIAL_AWAKE_DYNAMIC_COUNT};
        use crate::simd_kernels::{
            step_tier_b_entities_simd, test_chunk4_frustum_simd, FrustumPlanes,
        };
        use crate::world_sim::STRESS_TOTAL_ENTITIES;
        use core::num::NonZeroU32;
        use engine_abi::{
            ACTION_MOVE_FORWARD, ACTION_PRIMARY_FIRE, AUDIO_OP_PLAY_VOICE,
            AUDIO_TRANSFER_BATCH_CAPACITY, INPUT_FIXED_SCALE, RENDER_FRAME_MAGIC,
        };
        use glam::{Quat, Vec3};
        use std::sync::Mutex;

        // Serialize global static C-ABI multi-step sequences when Cargo runs unit tests in parallel.
        static C_ABI_TEST_LOCK: Mutex<()> = Mutex::new(());

        /// Allocates an all-zero `Box<T>` directly on the heap without staging megabyte structs
        /// (`AoSoAWorld` ~4.15 MiB, `FrameBumpArena` 1.0 MiB) on the 1 MiB Windows test stack.
        unsafe fn alloc_boxed_zeroed<T>() -> Box<T> {
            let layout = std::alloc::Layout::new::<T>();
            let ptr = std::alloc::alloc_zeroed(layout) as *mut T;
            assert!(!ptr.is_null(), "alloc_zeroed failed");
            Box::from_raw(ptr)
        }

        fn new_test_world() -> Box<AoSoAWorld> {
            // SAFETY: `AoSoAWorld::zeroed()` is a valid all-zero bit pattern.
            let mut w: Box<AoSoAWorld> = unsafe { alloc_boxed_zeroed() };
            w.clear();
            w
        }

        fn new_test_arena() -> Box<FrameBumpArena> {
            // SAFETY: `FrameBumpArena::new()` is a valid all-zero bit pattern.
            unsafe { alloc_boxed_zeroed() }
        }

        #[test]
        fn hibitset64_sparse_join_range_and_oob_safety() {
            let mut a = HiBitSet64::new();
            let mut b = HiBitSet64::new();

            a.insert(3);
            a.insert(4097);
            a.insert(49_999);
            b.insert(3);
            b.insert(2);
            b.insert(49_999);

            assert_eq!(a.len(), 3);
            assert!(a.contains(4097));
            assert!(!b.contains(4097));

            let mut joined = Vec::new();
            a.for_each_joined_chunk4(&b, |chunk_idx, mask| {
                joined.push((chunk_idx, mask));
            });
            // Entity 3 -> chunk 0, bit 3 (`0b1000`); Entity 49_999 -> chunk 12_499, bit 3 (`0b1000`)
            assert_eq!(joined, vec![(0, 0b1000), (12_499, 0b1000)]);

            assert!(a.remove(4097));
            assert_eq!(a.len(), 2);

            // OOB chunk4_lane_mask must return 0 without panicking
            assert_eq!(a.chunk4_lane_mask(HIBITSET_MAX_CHUNKS4), 0);
            assert_eq!(a.chunk4_lane_mask(usize::MAX), 0);

            // insert_range fast path (aligned 64-entity word chunks)
            let mut r = HiBitSet64::new();
            r.insert_range(64, 192);
            assert_eq!(r.len(), 192);
            let mut chunks = 0usize;
            r.for_each_chunk4(|c, mask| {
                assert!((16..64).contains(&c));
                assert_eq!(mask, 0b1111);
                chunks += 1;
            });
            assert_eq!(chunks, 48);
        }

        #[test]
        fn frame_bump_arena_handles_over_alignment_and_niche_copy_types_soundly() {
            #[repr(C, align(128))]
            #[derive(Copy, Clone, Debug, PartialEq, Eq)]
            struct Align128([u64; 16]);

            let mut arena = new_test_arena();

            // Dirty arena bytes with non-bool / zero patterns first, then reset!
            let raw = arena.alloc_slice_fill::<u8>(256, 0xFF).unwrap();
            raw[0] = 0x02; // Invalid bool bit pattern!
            raw[1] = 0x00; // Invalid NonZeroU32 bit pattern!
            arena.reset();

            // Niche Copy types (`bool`, `NonZeroU32`) must initialize via ptr::write BEFORE creating `&mut [T]`
            let bools = arena.alloc_slice_fill::<bool>(16, true).unwrap();
            assert!(bools.iter().all(|&b| b));

            let nz = arena
                .alloc_slice_fill::<NonZeroU32>(16, NonZeroU32::new(7).unwrap())
                .unwrap();
            assert!(nz.iter().all(|&v| v.get() == 7));

            // Over-aligned type (`align_of == 128 > CACHE_LINE_ALIGN == 64`) MUST be 128-byte aligned!
            let aligned = arena
                .alloc_slice_fill::<Align128>(4, Align128([42; 16]))
                .unwrap();
            assert_eq!((aligned.as_ptr() as usize) % 128, 0);
            assert_eq!(aligned[3].0[15], 42);

            let mut cursor = arena.alloc_uninit_cursor::<Align128>(2).unwrap();
            assert!(cursor.push(Align128([9; 16])));
            assert_eq!((cursor.as_slice().as_ptr() as usize) % 128, 0);
            assert_eq!(cursor.as_slice()[0].0[0], 9);
        }

        #[test]
        fn aosoa_zeroed_is_strictly_all_zero_and_inactive_sentinel_self_rejects() {
            static TEST_ZERO_WORLD: AoSoAWorld = AoSoAWorld::zeroed();
            let bytes = unsafe {
                core::slice::from_raw_parts(
                    (&TEST_ZERO_WORLD as *const AoSoAWorld) as *const u8,
                    core::mem::size_of::<AoSoAWorld>(),
                )
            };
            assert!(
                bytes.iter().all(|&b| b == 0),
                "AoSoAWorld::zeroed() must contain 0 non-zero bytes so static lands in .bss!"
            );

            // Verify INACTIVE_BOUND_RADIUS_SENTINEL (`-inf`) rejects even at origin inside frustum
            let frustum = FrustumPlanes::from_camera(
                Vec3::new(0.0, 5.0, 20.0),
                Quat::IDENTITY,
                65.0f32.to_radians(),
                16.0 / 9.0,
                0.15,
                320.0,
                3.5,
            );
            // Create an inactive chunk sitting at `(0, 5, 0)` (dead center of frustum!)
            let mut chunk = crate::aosoa::SpatialBoundsChunk4::inactive();
            chunk.curr_py = [5.0; 4];
            let mut world = new_test_world();
            world.bounds[0] = chunk;
            // Even if lane 0 is forcibly marked in mask_renderable with `-inf` sentinel, it MUST cull!
            world.mask_renderable.insert(0);
            let mut arena = new_test_arena();
            let mut out_inst: Box<[RenderInstanceRecord; RENDER_MAX_INSTANCES]> =
                unsafe { alloc_boxed_zeroed() };
            let mut out_bkt = [RenderBucketDescriptor::zeroed(); RENDER_MAX_BUCKETS];
            let (vis, _) = crate::simd_kernels::cull_and_compact_visible_instances(
                &world,
                &frustum,
                0.0,
                &mut arena,
                &mut out_inst,
                &mut out_bkt,
            );
            assert_eq!(
                vis, 0,
                "NEG_INFINITY sentinel must reject even dead-center lanes"
            );
            let _ = test_chunk4_frustum_simd;
        }

        #[test]
        fn partial_chunk4_tier_b_simd_does_not_corrupt_other_lanes() {
            let mut world = new_test_world();
            // Chunk 0 mixes lane 0 (Tier-A sentinel), lane 1 (Tier-B crowd), lane 2 (Tier-B ballistic), lane 3 (inactive)
            world.spawn_entity_at(
                0,
                [11.0, 22.0, 33.0],
                [0.0, 0.0, 0.0, 1.0],
                1.0,
                0.5,
                [1.0, 2.0, 3.0],
                0.0,
                0,
                true,
            );
            world.mask_tier_a_physics.insert(0);

            world.spawn_entity_at(
                1,
                [20.0, 5.0, 0.0],
                [0.0, 0.0, 0.0, 1.0],
                0.5,
                0.5,
                [0.0, 0.0, 6.0],
                1.5,
                8,
                true,
            );
            world.mask_tier_b_crowd.insert(1);

            world.spawn_entity_at(
                2,
                [-10.0, 8.0, 4.0],
                [0.0, 0.0, 0.0, 1.0],
                0.5,
                0.5,
                [3.0, 2.0, -1.0],
                2.0,
                16,
                true,
            );
            world.mask_tier_b_ballistic.insert(2);

            step_tier_b_entities_simd(&mut world, 1.0 / 60.0);

            // Lane 0 (Tier-A) MUST be 100% untouched!
            assert_eq!(world.bounds[0].curr_px[0], 11.0);
            assert_eq!(world.bounds[0].curr_py[0], 22.0);
            assert_eq!(world.bounds[0].curr_pz[0], 33.0);
            assert_eq!(world.motion[0].vel_x[0], 1.0);
            assert_eq!(world.motion[0].vel_y[0], 2.0);
            assert_eq!(world.motion[0].vel_z[0], 3.0);

            // Lane 3 (inactive) MUST remain untouched at zero!
            assert_eq!(world.bounds[0].curr_px[3], 0.0);
            assert_eq!(world.bounds[0].curr_py[3], 0.0);
            assert_eq!(world.motion[0].vel_y[3], 0.0);

            // Lane 1 (crowd) and Lane 2 (ballistic) MUST have integrated cleanly!
            assert!((world.bounds[0].curr_pz[1] - 0.1).abs() < 1e-4);
            assert!(world.bounds[0].curr_py[2] != 8.0);
        }

        #[test]
        fn parallel_ray_aabb_slab_does_not_false_hit() {
            // Roof slab at y in [5.2, 5.9], horizontal ray strictly below at y = 5.199999 (`dir.y == 0.0`)
            let hit = ray_intersect_aabb_3d(
                [20.0, 5.199_999, -30.0],
                [1.0, 0.0, 0.0],
                [23.2, 5.2, -36.8],
                [36.8, 5.9, -23.2],
                50.0,
            );
            assert!(
                hit.is_none(),
                "Parallel ray strictly outside slab must never false-hit (got {hit:?})"
            );

            // Parallel ray strictly inside slab Y/Z intervals MUST still hit X face accurately
            let hit_in = ray_intersect_aabb_3d(
                [20.0, 5.5, -30.0],
                [1.0, 0.0, 0.0],
                [23.2, 5.2, -36.8],
                [36.8, 5.9, -23.2],
                50.0,
            );
            assert!((hit_in.unwrap() - 3.2).abs() < 1e-4);
        }

        #[test]
        fn sim_step_frame_auto_init_and_repeated_sim_init_are_safe() {
            let _guard = C_ABI_TEST_LOCK.lock().unwrap();
            // Reset global slot to None, then call sim_step_frame directly (tests P0-1 auto-init path)
            unsafe {
                let _l = lock_sim_host();
                drop((*WORLD_SIM.0.get()).take());
            }
            let pkts = sim_step_frame(1.0 / 60.0);
            assert!(pkts >= 2);
            assert_eq!(sim_total_entity_count(), STRESS_TOTAL_ENTITIES);
            assert!(sim_visible_instance_count() > 1_000);

            // Repeated sim_init must drop prior world cleanly and report accurate Frame-0 awake count
            sim_init();
            assert_eq!(sim_tick_count(), 0);
            assert_eq!(sim_awake_body_count(), INITIAL_AWAKE_DYNAMIC_COUNT);

            // Multi-substep lag spike (dt = 0.1s -> 3 fixed ticks) must emit coalesced spatial packets <= 128!
            let lag_pkts = sim_step_frame(0.1);
            assert_eq!(sim_tick_count(), 3);
            assert!(
                (lag_pkts as usize) <= AUDIO_TRANSFER_BATCH_CAPACITY,
                "Multi-substep frame emitted {lag_pkts} packets (> Mode B 128-packet batch cap!)"
            );
            assert_eq!(sim_audio_outbox_dropped(), 0);
        }

        #[cfg(feature = "dim3")]
        #[test]
        fn rapier3d_sleep_transition_syncs_final_settled_pose_and_clears_speed_pad() {
            let mut world = new_test_world();
            let boxes = build_static_scene_boxes();
            let mut physics = crate::physics::backend_3d::Rapier3DBackend::new();
            physics.init_stress_world(&boxes, &mut world);

            assert_eq!(physics.awake_body_count(), INITIAL_AWAKE_DYNAMIC_COUNT);

            // Step once so islands populate active_bodies and entity 64 gets non-zero speed_pad
            physics.step_and_sync_awake(1.0 / 60.0, &mut world);
            let entity_id = 64u32;
            let idx = entity_id as usize;
            assert!(
                world.bounds[idx >> 2].bound_radius_padded[idx & 3] >= world.base_radius[idx],
                "Active body must have conservative speed_pad"
            );

            // Force entity 64 to transition awake -> sleeping at an isolated zero-gravity settled pose
            let settled = [150.25, 10.75, 150.5];
            assert!(physics.test_put_body_to_sleep_at(entity_id, settled));

            // Next step sees entity 64 in pre_step_awake and sleeping post-step -> must sync final pose & clear speed_pad!
            physics.step_and_sync_awake(1.0 / 60.0, &mut world);
            let pos = world.entity_position(entity_id);
            assert!(
                (pos[0] - settled[0]).abs() < 1e-4,
                "Expected settled pos {settled:?}, got {pos:?}"
            );
            assert!((pos[1] - settled[1]).abs() < 1e-4);
            assert!((pos[2] - settled[2]).abs() < 1e-4);
            assert!(
                (world.bounds[idx >> 2].bound_radius_padded[idx & 3] - world.base_radius[idx])
                    .abs()
                    < 1e-6,
                "Sleeping body must clear speed_pad to 0.0"
            );
        }

        #[test]
        fn sim_abi_50k_hybrid_world_culls_and_steps_within_invariants() {
            let _guard = C_ABI_TEST_LOCK.lock().unwrap();
            sim_init();

            let hdr = unsafe { *sim_render_header_ptr() };
            assert_eq!(hdr.magic_version, RENDER_FRAME_MAGIC);
            assert!(!sim_input_state_ptr().is_null());
            assert_eq!(sim_input_ptr(), sim_input_state_ptr());
            assert!(!sim_audio_outbox_ptr().is_null());
            assert_eq!(sim_static_collider_count(), STATIC_SCENE_BOX_COUNT as u32);

            // 49,936 initially renderable + 64 pooled non-renderable projectiles = 50,000 active slots!
            assert_eq!(sim_total_entity_count(), STRESS_TOTAL_ENTITIES);
            let awake0 = sim_awake_body_count();
            assert_eq!(awake0, INITIAL_AWAKE_DYNAMIC_COUNT);
            assert!(
                awake0 <= 2_200,
                "Awake Rapier bodies ({awake0}) must stay <= 2,200 budget"
            );

            // Initial Frame-0 culling must reject off-screen entities while emitting valid buckets
            assert!(hdr.visible_instance_count > 1_000);
            assert!(
                hdr.visible_instance_count < STRESS_TOTAL_ENTITIES,
                "6-plane SIMD frustum culling must cull off-screen entities (visible={})",
                hdr.visible_instance_count
            );
            assert!(hdr.active_bucket_count > 0 && hdr.active_bucket_count <= 32);

            // Verify strictly positive uniform scale & normalized unit quaternions on compacted records
            let instances = unsafe { &*RENDER_INSTANCES.0.get() };
            for rec in instances
                .iter()
                .take((hdr.visible_instance_count as usize).min(512))
            {
                assert!(
                    rec.pos_scale[3] > 0.0,
                    "RenderInstanceRecord pos_scale.w must be strictly positive"
                );
                let q = rec.rot_quat;
                let q_len = (q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3]).sqrt();
                assert!(
                    (q_len - 1.0).abs() < 1.0e-3,
                    "Quaternion not unit length: {q_len}"
                );
                assert!(
                    q[3] >= -1.0e-6,
                    "Quaternion must lie in canonical w >= 0 hemisphere"
                );
            }

            // Verify Bucket contiguity (`sum(instance_count) == visible_instance_count`)
            let buckets = unsafe { &*RENDER_BUCKETS.0.get() };
            let mut cursor = 0u32;
            for bkt in buckets.iter().take(hdr.active_bucket_count as usize) {
                assert_eq!(bkt.first_instance, cursor);
                assert!(bkt.instance_count > 0);
                cursor += bkt.instance_count;
            }
            assert_eq!(cursor, hdr.visible_instance_count);

            // Step 120 Hz even frame (`dt = 1/120 s` -> 0 physics ticks, interpolation-only `alpha ~ 0.5`)
            // WITH a sub-frame `< 2 ms` primary-fire click tap latched!
            unsafe {
                let inp = &mut *sim_input_ptr();
                inp.buttons_held = 1u64 << ACTION_MOVE_FORWARD;
                inp.buttons_pressed_latch = 1u64 << ACTION_PRIMARY_FIRE;
                inp.mouse_dx_accum = (12.5 * INPUT_FIXED_SCALE) as i32;
            }
            let pkts_even = sim_step_frame(1.0 / 120.0);
            assert_eq!(sim_tick_count(), 0);
            assert_eq!(pkts_even, 0);
            let hdr_even = unsafe { *sim_render_header_ptr() };
            assert!((hdr_even.interp_alpha - 0.5).abs() < 0.02);

            // Step 120 Hz odd frame (`dt = 1/120 s` -> accumulator reaches `1/60 s`, 1 physics tick runs!)
            // Must consume the preserved sub-frame `ACTION_PRIMARY_FIRE` latch, fire projectile `0`,
            // emit `AUDIO_OP_PLAY_VOICE`, and run <= 200 acoustic rays!
            let pkts_odd = sim_step_frame(1.0 / 120.0);
            assert_eq!(sim_tick_count(), 1);
            assert!(
                pkts_odd >= 3,
                "Expected ListenerPos + ListenerRot + PlayVoice + Spatial updates"
            );
            assert!(sim_last_acoustic_rays_cast() <= MAX_ACOUSTIC_RAYS_PER_TICK);
            assert!(sim_frame_arena_used_bytes() > 0 && sim_frame_arena_used_bytes() < 256 * 1024);

            let outbox = unsafe { &*AUDIO_OUTBOX.0.get() };
            let fired_play_pkt = outbox[0..(pkts_odd as usize)].iter().any(|p| {
                p.opcode == AUDIO_OP_PLAY_VOICE
                    && p.asset_or_tick == crate::acoustics::SFX_ASSET_PROJECTILE_FIRE
            });
            assert!(
            fired_play_pkt,
            "Sub-frame click tap across 120Hz half-tick must emit projectile AUDIO_OP_PLAY_VOICE!"
        );
        }

        #[test]
        fn acoustic_5ray_aperture_distinguishes_open_crouch_vs_pillar_vs_chamber() {
            let _guard = C_ABI_TEST_LOCK.lock().unwrap();
            sim_init();
            let sim = unsafe { (*WORLD_SIM.0.get()).as_ref().unwrap() };

            // 1. Open line-of-sight (`(0, 2, 5) -> (0, 2, 10)`)
            let open = probe_5ray_cross_aperture(
                &sim.physics,
                Vec3::new(0.0, 2.0, 5.0),
                Vec3::new(0.0, 2.0, 10.0),
            );
            assert_eq!(open.obstruction, 0.0);
            assert_eq!(open.occlusion, 0.0);
            assert!(open.reverb_send > 0.35);

            // 1B. Crouching open line-of-sight (`y = 1.2m` -> floor emitter `y = 0.45m`):
            // `-up` aperture ray MUST clamp above floor `y = 0.0` so zero phantom floor occlusion occurs!
            let crouch_open = probe_5ray_cross_aperture(
                &sim.physics,
                Vec3::new(0.0, 1.2, 30.0),
                Vec3::new(0.0, 0.45, 25.0),
            );
            assert_eq!(
                crouch_open.obstruction, 0.0,
                "Crouching open-LOS must not self-hit floor (got obs={})",
                crouch_open.obstruction
            );
            assert_eq!(
                crouch_open.occlusion, 0.0,
                "Crouching open-LOS must not self-hit floor (got occ={})",
                crouch_open.occlusion
            );

            // 2. Behind Inner Pillar #0 at `(22.0, 4.0, 0.0)` (`half_z = 1.10m < 1.45m` aperture):
            // Center ray hits pillar, lateral aperture rays diffract cleanly around it!
            let pillar = probe_5ray_cross_aperture(
                &sim.physics,
                Vec3::new(14.0, 2.0, 0.0),
                Vec3::new(28.0, 2.0, 0.0),
            );
            assert!(
                pillar.obstruction > 0.55,
                "Expected strong direct-path pillar obstruction, got {}",
                pillar.obstruction
            );
            assert!(
                pillar.occlusion < 0.25,
                "Expected low room occlusion for thin pillar diffraction, got {}",
                pillar.occlusion
            );
            assert!(
                pillar.reverb_send > 0.30,
                "Obstruction must preserve room reverb send ({})",
                pillar.reverb_send
            );

            // 3. Inside Concrete Occlusion Chamber at `(30.0, 2.0, -30.0)` from West side `(15.0, 2.0, -30.0)`:
            // All 5 cross-aperture rays hit the `12m x 5.2m` West enclosure wall -> high Occlusion + reverb cut!
            let chamber = probe_5ray_cross_aperture(
                &sim.physics,
                Vec3::new(15.0, 2.0, -30.0),
                Vec3::new(30.0, 2.0, -30.0),
            );
            assert!(
                chamber.occlusion > 0.80,
                "Expected sealed chamber occlusion > 0.80, got {}",
                chamber.occlusion
            );
            assert!(
                chamber.reverb_send < 0.16,
                "Sealed chamber occlusion must attenuate reverb send, got {}",
                chamber.reverb_send
            );

            // 4. Facing the `+Z` Doorway Portal `(30.0, 2.0, -18.0)` into `(30.0, 2.0, -30.0)`:
            // Center ray passes cleanly through the doorway opening -> open/partially-diffracted portal!
            let doorway = probe_5ray_cross_aperture(
                &sim.physics,
                Vec3::new(30.0, 2.0, -18.0),
                Vec3::new(30.0, 2.0, -30.0),
            );
            assert!(
                doorway.occlusion < chamber.occlusion * 0.35,
                "Doorway portal view ({}) must be drastically less occluded than solid wall ({})",
                doorway.occlusion,
                chamber.occlusion
            );
        }
    }
}

#[cfg(any(feature = "dim3", feature = "dim2"))]
pub use runtime::*;
