//! `crates/gerry-sim`: Zero-Glue Wasm `cdylib` Simulation, AoSoA World, Tiered Rapier/Parry
//! Physics, SIMD128 / Relaxed-SIMD Frustum Culling & Wright-Phased 5-Ray Acoustic Occlusion.
//!
//! Exports raw `#[no_mangle] pub extern "C"` entrypoints over a fixed `32.0 MiB` (`512` pages)
//! non-shared Wasm linear memory (`0` `wasm-bindgen` JS glue, `0` steady-state heap allocations,
//! `0` `memory.grow()` calls).

#[cfg(not(any(feature = "dim3", feature = "dim2")))]
compile_error!("Enable either `dim3` or `dim2` feature on `gerry-sim`.");

#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod acoustics;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod ai;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod anim;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod aosoa;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod arena;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod commands;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod entities;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod hibitset;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod hierarchy;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod nav;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod physics;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod simd_kernels;
#[cfg(feature = "vertical-slice")]
pub mod slice;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod static_scene;
#[cfg(any(feature = "dim3", feature = "dim2"))]
pub mod world_sim;

#[cfg(any(feature = "dim3", feature = "dim2"))]
mod runtime {
    use crate::aosoa::{AoSoAWorld, WORLD_MAX_ENTITIES};
    use crate::arena::FrameBumpArena;
    use crate::nav::grid::NavGridDesc;
    use crate::nav::{FlowQuery, GoalKey, NavCmdQueue, NavCommand};
    use crate::physics::{build_static_scene_boxes, DefaultPhysicsBackend, PhysicsBackend};
    use crate::static_scene::StaticScene;
    use crate::world_sim::{ApiRuntimeBuffers, CameraProjection, WorldSimulation};
    use core::cell::UnsafeCell;
    use gerry_abi::bytemuck;
    #[cfg(feature = "deterministic")]
    use gerry_abi::SIM_CAP_DETERMINISTIC;
    #[cfg(all(target_arch = "wasm32", feature = "relaxed-simd"))]
    use gerry_abi::SIM_CAP_RELAXED_SIMD;
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    use gerry_abi::SIM_CAP_SIMD128;
    #[cfg(feature = "vertical-slice")]
    use gerry_abi::SIM_CAP_SLICE;
    #[cfg(target_arch = "wasm32")]
    use gerry_abi::SIM_CAP_WASM32;
    #[cfg(not(target_arch = "wasm32"))]
    use gerry_abi::SIM_WASM_MEMORY_PAGES;
    use gerry_abi::{
        AiFlightRecord, AiInfo, AiStats, AudioCommandPacket, DebugDrawBuffer, DebugDrawPrimitive,
        GameCommand, GameCommandBuffer, GameEventBuffer, GameUiStateBuffer, HierarchyInfo,
        InputFrameState, NavInfo, NavStats, PhysicsQueryBuffer, PhysicsQueryRequest,
        PolishCmdRingBuffer, PolishCmdRingHeader, PolishResidencyCmd, PolishSnapshot,
        RenderAnimHeader, RenderBucketDescriptor, RenderFrameHeader, RenderHeroTable,
        RenderInstanceRecord, SceneInfo, SimDiagnostics, SimFeatureTableEntry,
        StaticBoxColliderDesc, WorldBuildTables, WorldConfig, AI_ABI_VERSION,
        AI_FLIGHT_RECORD_CAPACITY, AUDIO_WASM_INBOX_CAPACITY, DEBUG_DRAW_MAX_PRIMITIVES,
        FEATURE_AI, FEATURE_AI_FLIGHT, FEATURE_ANIM, FEATURE_COLLISION, FEATURE_DEBUG_DRAW,
        FEATURE_DIAGNOSTICS, FEATURE_GAME, FEATURE_HERO, FEATURE_HIERARCHY, FEATURE_NAV,
        FEATURE_PHYSICS_QUERY, FEATURE_POLISH, FEATURE_POLISH_CMD_RING, FEATURE_RENDER_ENTITY_META,
        GAME_CMD_CAPACITY, GAME_MAX_COHORTS, GAME_MAX_DYNAMIC_SHAPES, GAME_NONE_ENTITY,
        GCOL_MAX_BLOB_BYTES, GCOL_STATUS_LIMIT_EXCEEDED, GCOL_STATUS_OK, GCOL_STATUS_OOM,
        GCOL_STATUS_SIZE_MISMATCH, GERRY_ABI_LAYOUT_HASH_HI, GERRY_ABI_LAYOUT_HASH_LO,
        GERRY_ABI_VERSION, HIERARCHY_ABI_VERSION, NAV_AT_GOAL, NAV_INFO_FLAG_QUEUE_DROPPED,
        NAV_INFO_MAGIC, NAV_MAX_SLOTS, NAV_SAMPLE_AT_GOAL, NAV_SAMPLE_DIR, NAV_SAMPLE_UNREACHED,
        NAV_SAMPLE_WALL, NAV_WALL, PHYSICS_QUERY_HIT_CAP, PHYSICS_QUERY_MAGIC,
        PHYSICS_QUERY_REQ_CAP, POLISH_ABI_VERSION, POLISH_BOOT_PHASE_READY, POLISH_CMD_RING_MAGIC,
        POLISH_MAGIC, POLISH_MAX_RESIDENCY_CMDS, POLISH_SNAPSHOT_FLAG_CURTAIN_DROPPED,
        POLISH_SNAPSHOT_FLAG_DETERMINISTIC_LOCK, POLISH_SNAPSHOT_FLAG_ENABLED,
        POLISH_SNAPSHOT_FLAG_LOCK_CULL, RENDER_MAX_BUCKETS, RENDER_MAX_INSTANCES,
        RENDER_META_ABI_VERSION, SIM_CAP_AUDIO_OCCLUSION, SIM_CAP_POLISH,
        SIM_DIAGNOSTICS_ABI_VERSION, SIM_DIAGNOSTICS_MAGIC, SIM_ERR_ABI_VERSION, SIM_ERR_BAD_MAGIC,
        SIM_ERR_INVALID_CAPACITY, SIM_ERR_LAYOUT_HASH, SIM_ERR_OOM, SIM_ERR_STRUCT_BYTES,
        SIM_FEATURE_FLAG_ACTIVE, SIM_FEATURE_FLAG_ON_DEMAND, SIM_FEATURE_FLAG_READ_ONLY,
        SIM_FEATURE_TABLE_MAX_ENTRIES, SIM_STATUS_OK, STATIC_BOX_CAPACITY, WORLD_CONFIG_MAGIC,
        WORLD_FLAG_STRICT_ABI_HASH,
    };
    #[cfg(feature = "vertical-slice")]
    use gerry_abi::{SliceStateHeader, FEATURE_SLICE, SLICE_STATE_MAGIC};
    use gerry_polish::{BootPhase, CompileStage, PolishWorld, ResidencyCommand};

    struct SyncArena<T>(UnsafeCell<T>);

    // SAFETY:
    // - `T: Send` ensures transferring ownership/dropping `T` across threads via `NATIVE_SIM_LOCK`
    //   is sound (*The Rustonomicon* §8.2).
    // - On single-threaded `wasm32` (`not(target_feature = "atomics")`), `gerry-sim.wasm` executes
    //   exclusively on a single thread over private non-shared linear memory (`shared: false`).
    // - On native multi-threaded `rlib` hosts (and any atomic target), every C-ABI entrypoint that
    //   reads or mutates the global arena state acquires `NATIVE_SIM_LOCK`. Raw-pointer exports
    //   (`sim_*_ptr`) follow the single-threaded Wasm linear-memory protocol and must be externally
    //   synchronized with `sim_init`/`sim_step_frame` by any multi-threaded native host.
    unsafe impl<T: Send> Sync for SyncArena<T> {}

    #[cfg(not(all(target_arch = "wasm32", not(target_feature = "atomics"))))]
    static NATIVE_SIM_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[cfg(not(all(target_arch = "wasm32", not(target_feature = "atomics"))))]
    #[inline]
    fn lock_sim_host() -> std::sync::MutexGuard<'static, ()> {
        match NATIVE_SIM_LOCK.lock() {
            Ok(guard) => guard,
            Err(poisoned) => {
                // Recover from unwinding panic by resetting global state to a clean uninitialized
                // state before releasing the lock, preventing callers from observing torn invariants.
                let guard = poisoned.into_inner();
                // SAFETY: Exclusive access is held via `guard`; no references into statics are live.
                unsafe {
                    drop((*WORLD_SIM.0.get()).take());
                    (*AOSOA_WORLD.0.get()).clear();
                    (*FRAME_ARENA.0.get()).reset();
                    (*RENDER_HEADER.0.get()) = RenderFrameHeader::zeroed();
                    (*RENDER_ENTITY_META.0.get()).0.fill(0);
                    *LIVE_STATIC_BOX_COUNT.0.get() = 0;
                    *SCENE_INFO.0.get() = SceneInfo::zeroed();
                    *NAV_INFO.0.get() = NavInfo::zeroed();
                    *NAV_STATS.0.get() = NavStats::zeroed();
                    *AI_INFO.0.get() = AiInfo::zeroed();
                    *AI_STATS.0.get() = AiStats::zeroed();
                    *GAME_COMMAND_BUFFER.0.get() = GameCommandBuffer::zeroed();
                    *GAME_EVENT_BUFFER.0.get() = GameEventBuffer::zeroed();
                    *GAME_UI_STATE_BUFFER.0.get() = GameUiStateBuffer::zeroed();
                    *RENDER_ANIM_HEADER.0.get() = RenderAnimHeader::zeroed();
                    #[cfg(feature = "vertical-slice")]
                    {
                        *SLICE_STATE_HEADER.0.get() = SliceStateHeader::zeroed();
                    }
                    *SIM_FEATURE_TABLE_LEN.0.get() = 0;
                    *PHYSICS_QUERY_BUFFER.0.get() = PhysicsQueryBuffer::zeroed();
                    *POLISH_SNAPSHOT.0.get() = PolishSnapshot::zeroed();
                    *POLISH_CMD_RING.0.get() = PolishCmdRingBuffer::zeroed();
                    *SIM_DIAGNOSTICS.0.get() = SimDiagnostics::zeroed();
                    *HIERARCHY_INFO.0.get() = HierarchyInfo::zeroed();
                    *DIAG_DROPPED_COMMANDS.0.get() = 0;
                    *DIAG_INVALID_FFI_CALLS.0.get() = 0;
                    *DIAG_OOM_MASK.0.get() = 0;
                    *DIAG_LAST_STATUS.0.get() = SIM_STATUS_OK;
                    (*PENDING_NAV_QUEUE.0.get()).clear();
                }
                NATIVE_SIM_LOCK.clear_poison();
                guard
            }
        }
    }

    #[cfg(all(target_arch = "wasm32", not(target_feature = "atomics")))]
    struct WasmSimGuard;

    #[cfg(all(target_arch = "wasm32", not(target_feature = "atomics")))]
    #[inline(always)]
    fn lock_sim_host() -> WasmSimGuard {
        WasmSimGuard
    }

    // ============================================================================
    // Pre-Allocated Strictly All-Zero `.bss` Arenas (0 Bytes in `.wasm` `.data`!)
    // ============================================================================

    static INPUT_FRAME: SyncArena<InputFrameState> =
        SyncArena(UnsafeCell::new(InputFrameState::zeroed()));
    static RENDER_HEADER: SyncArena<RenderFrameHeader> =
        SyncArena(UnsafeCell::new(RenderFrameHeader::zeroed()));
    #[repr(C, align(64))]
    struct RenderEntityMetaBuffer([u32; RENDER_MAX_INSTANCES]);

    impl RenderEntityMetaBuffer {
        const fn zeroed() -> Self {
            Self([0u32; RENDER_MAX_INSTANCES])
        }
    }

    static RENDER_INSTANCES: SyncArena<[RenderInstanceRecord; RENDER_MAX_INSTANCES]> = SyncArena(
        UnsafeCell::new([RenderInstanceRecord::zeroed(); RENDER_MAX_INSTANCES]),
    );
    static RENDER_ENTITY_META: SyncArena<RenderEntityMetaBuffer> =
        SyncArena(UnsafeCell::new(RenderEntityMetaBuffer::zeroed()));
    static RENDER_BUCKETS: SyncArena<[RenderBucketDescriptor; RENDER_MAX_BUCKETS]> = SyncArena(
        UnsafeCell::new([RenderBucketDescriptor::zeroed(); RENDER_MAX_BUCKETS]),
    );
    static AUDIO_OUTBOX: SyncArena<[AudioCommandPacket; AUDIO_WASM_INBOX_CAPACITY]> = SyncArena(
        UnsafeCell::new([AudioCommandPacket::nop(); AUDIO_WASM_INBOX_CAPACITY]),
    );
    static STATIC_BOXES: SyncArena<[StaticBoxColliderDesc; STATIC_BOX_CAPACITY]> = SyncArena(
        UnsafeCell::new([StaticBoxColliderDesc::zeroed(); STATIC_BOX_CAPACITY]),
    );
    static LIVE_STATIC_BOX_COUNT: SyncArena<u32> = SyncArena(UnsafeCell::new(0));
    static SCENE_INFO: SyncArena<SceneInfo> = SyncArena(UnsafeCell::new(SceneInfo::zeroed()));
    static NAV_INFO: SyncArena<NavInfo> = SyncArena(UnsafeCell::new(NavInfo::zeroed()));
    static NAV_STATS: SyncArena<NavStats> = SyncArena(UnsafeCell::new(NavStats::zeroed()));
    static AI_INFO: SyncArena<AiInfo> = SyncArena(UnsafeCell::new(AiInfo::zeroed()));
    static AI_STATS: SyncArena<AiStats> = SyncArena(UnsafeCell::new(AiStats::zeroed()));
    static SIM_FEATURE_TABLE: SyncArena<[SimFeatureTableEntry; SIM_FEATURE_TABLE_MAX_ENTRIES]> =
        SyncArena(UnsafeCell::new(
            [SimFeatureTableEntry::zeroed(); SIM_FEATURE_TABLE_MAX_ENTRIES],
        ));
    static SIM_FEATURE_TABLE_LEN: SyncArena<u32> = SyncArena(UnsafeCell::new(0));
    static WORLD_CONFIG: SyncArena<WorldConfig> = SyncArena(UnsafeCell::new(WorldConfig::zeroed()));
    static WORLD_BUILD_TABLES: SyncArena<WorldBuildTables> =
        SyncArena(UnsafeCell::new(WorldBuildTables::zeroed()));
    static GAME_COMMAND_BUFFER: SyncArena<GameCommandBuffer> =
        SyncArena(UnsafeCell::new(GameCommandBuffer::zeroed()));
    static GAME_EVENT_BUFFER: SyncArena<GameEventBuffer> =
        SyncArena(UnsafeCell::new(GameEventBuffer::zeroed()));
    static GAME_UI_STATE_BUFFER: SyncArena<GameUiStateBuffer> =
        SyncArena(UnsafeCell::new(GameUiStateBuffer::zeroed()));
    static RENDER_ANIM_HEADER: SyncArena<RenderAnimHeader> =
        SyncArena(UnsafeCell::new(RenderAnimHeader::zeroed()));
    static EMPTY_HERO_TABLE: SyncArena<RenderHeroTable> =
        SyncArena(UnsafeCell::new(RenderHeroTable::zeroed()));
    #[cfg(feature = "vertical-slice")]
    static SLICE_STATE_HEADER: SyncArena<SliceStateHeader> =
        SyncArena(UnsafeCell::new(SliceStateHeader::zeroed()));
    static PHYSICS_QUERY_BUFFER: SyncArena<PhysicsQueryBuffer> =
        SyncArena(UnsafeCell::new(PhysicsQueryBuffer::zeroed()));
    static POLISH_SNAPSHOT: SyncArena<PolishSnapshot> =
        SyncArena(UnsafeCell::new(PolishSnapshot::zeroed()));
    static POLISH_CMD_RING: SyncArena<PolishCmdRingBuffer> =
        SyncArena(UnsafeCell::new(PolishCmdRingBuffer::zeroed()));
    static SIM_DIAGNOSTICS: SyncArena<SimDiagnostics> =
        SyncArena(UnsafeCell::new(SimDiagnostics::zeroed()));
    static HIERARCHY_INFO: SyncArena<HierarchyInfo> =
        SyncArena(UnsafeCell::new(HierarchyInfo::zeroed()));
    static DIAG_DROPPED_COMMANDS: SyncArena<u32> = SyncArena(UnsafeCell::new(0));
    static DIAG_INVALID_FFI_CALLS: SyncArena<u32> = SyncArena(UnsafeCell::new(0));
    static DIAG_OOM_MASK: SyncArena<u32> = SyncArena(UnsafeCell::new(0));
    static DIAG_LAST_STATUS: SyncArena<u32> = SyncArena(UnsafeCell::new(SIM_STATUS_OK));

    #[repr(C, align(16))]
    struct SimScratchBuffer([f32; 1024]);

    impl SimScratchBuffer {
        const fn zeroed() -> Self {
            Self([0.0f32; 1024])
        }
    }

    static SIM_SCRATCH: SyncArena<SimScratchBuffer> =
        SyncArena(UnsafeCell::new(SimScratchBuffer::zeroed()));

    /// Fixed `.bss` AoSoA World (`~4.15 MiB`, strictly zero-initialized at link time!).
    static AOSOA_WORLD: SyncArena<AoSoAWorld> = SyncArena(UnsafeCell::new(AoSoAWorld::zeroed()));
    /// Fixed `.bss` 1 MiB Per-Frame Bump Arena (`0` runtime heap allocs!).
    static FRAME_ARENA: SyncArena<FrameBumpArena> =
        SyncArena(UnsafeCell::new(FrameBumpArena::new()));
    /// Lazily initialized monomorphized `WorldSimulation<DefaultPhysicsBackend>`.
    static WORLD_SIM: SyncArena<Option<Box<WorldSimulation<DefaultPhysicsBackend>>>> =
        SyncArena(UnsafeCell::new(None));
    /// Persisted camera projection applied on `sim_init()` so pre-init resize calls are never lost.
    static PENDING_CAMERA_PROJ: SyncArena<Option<CameraProjection>> =
        SyncArena(UnsafeCell::new(None));
    /// Pre-init queued navigation setup commands applied on `sim_init()` when non-empty.
    static PENDING_NAV_QUEUE: SyncArena<NavCmdQueue> =
        SyncArena(UnsafeCell::new(NavCmdQueue::new()));
    /// Staged GCOL v1 upload buffer (dropped immediately inside `sim_scene_commit`).
    static STAGED_GCOL: SyncArena<Vec<u8>> = SyncArena(UnsafeCell::new(Vec::new()));
    /// Validated GCOL v1 scene template consumed cleanly on `sim_init()`.
    static COMMITTED_SCENE: SyncArena<Option<StaticScene>> = SyncArena(UnsafeCell::new(None));

    #[inline]
    unsafe fn sync_nav_telemetry_unlocked() {
        if let Some(sim) = (*WORLD_SIM.0.get()).as_ref() {
            if let Some(nav) = sim.nav.as_ref() {
                let mut info = nav.info();
                let mut stats = nav.stats();
                let pending_dropped = (*PENDING_NAV_QUEUE.0.get()).dropped();
                let total_dropped = nav.cmd_queue_dropped.saturating_add(pending_dropped);
                stats.set_cmd_queue_dropped(total_dropped);
                if total_dropped > 0 {
                    info.flags |= NAV_INFO_FLAG_QUEUE_DROPPED;
                }
                *NAV_INFO.0.get() = info;
                *NAV_STATS.0.get() = stats;
                return;
            }
        }
        *NAV_INFO.0.get() = NavInfo::zeroed();
        *NAV_STATS.0.get() = NavStats::zeroed();
    }

    #[inline]
    unsafe fn sync_ai_telemetry_unlocked() {
        if let Some(sim) = (*WORLD_SIM.0.get()).as_ref() {
            if let Some(ai) = sim.ai.as_ref() {
                *AI_INFO.0.get() = ai.info();
                *AI_STATS.0.get() = ai.stats();
                return;
            }
        }
        *AI_INFO.0.get() = AiInfo::zeroed();
        *AI_STATS.0.get() = AiStats::zeroed();
    }

    #[inline]
    fn write_polish_snapshot_from_world(
        dst: &mut PolishSnapshot,
        polish: &PolishWorld,
        cmd_ring_count: u32,
    ) {
        let sum = polish.summary();
        dst.magic = POLISH_MAGIC;
        dst.version = POLISH_ABI_VERSION;
        let mut flags = 0u32;
        if sum.enabled {
            flags |= POLISH_SNAPSHOT_FLAG_ENABLED;
        }
        if sum.deterministic_lock {
            flags |= POLISH_SNAPSHOT_FLAG_DETERMINISTIC_LOCK;
        }
        if sum.lock_cull {
            flags |= POLISH_SNAPSHOT_FLAG_LOCK_CULL;
        }
        if sum.curtain_dropped {
            flags |= POLISH_SNAPSHOT_FLAG_CURTAIN_DROPPED;
        }
        dst.flags = flags;
        dst.boot_phase = sum.boot_phase.as_u32();
        dst.boot_progress_bps = sum.boot_progress_bps;
        dst.compile_canvas_2d = sum.compile_counts[0];
        dst.compile_mesh_load = sum.compile_counts[1];
        dst.compile_surface_add = sum.compile_counts[2];
        dst.compile_draw_miss = sum.compile_counts[3];
        dst.compile_async_spec = sum.compile_counts[4];
        dst.frame_p50_us = sum.telemetry.p50_us;
        dst.frame_p95_us = sum.telemetry.p95_us;
        dst.frame_p99_us = sum.telemetry.p99_us;
        dst.frame_max_us = sum.telemetry.max_us;
        dst.gpu_p95_us = sum.telemetry.gpu_p95_us;
        dst.hitch_count = sum.telemetry.hitch_count;
        dst.render_scale_q8 = sum.render_scale_q8;
        dst.lod_bias_q8 = sum.lod_bias_q8;
        dst.vfx_budget_q8 = sum.vfx_budget_q8;
        dst.governor_tier = sum.governor_tier;
        dst.bound_classification = sum.bound_classification as u8;
        dst.vram_used_kib = sum.vram_used_kib;
        dst.vram_budget_kib = sum.vram_budget_kib;
        dst.residency_evictions = sum.residency_evictions;
        dst.residency_in_flight = sum.residency_in_flight;
        dst.subpixel_culled_count = sum.subpixel_culled_count;
        dst.lod_transitions_frame = sum.lod_transitions_frame;
        dst.pending_cmd_count = cmd_ring_count;
        dst.sim_p95_us = sum.telemetry.sim_p95_us;
        dst.encode_p95_us = sum.telemetry.encode_p95_us;
        dst.post_rebuild_miss_count = sum.post_rebuild_miss_count;
        dst._reserved_tail = [0; 36];
        dst.bucket_lod_tier = sum.bucket_lod_tier;
    }

    #[allow(unused_mut)]
    #[inline]
    const fn compute_build_caps() -> u32 {
        let mut caps = SIM_CAP_POLISH | SIM_CAP_AUDIO_OCCLUSION;
        #[cfg(target_arch = "wasm32")]
        {
            caps |= SIM_CAP_WASM32;
        }
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        {
            caps |= SIM_CAP_SIMD128;
        }
        #[cfg(all(target_arch = "wasm32", feature = "relaxed-simd"))]
        {
            caps |= SIM_CAP_RELAXED_SIMD;
        }
        #[cfg(feature = "deterministic")]
        {
            caps |= SIM_CAP_DETERMINISTIC;
        }
        #[cfg(feature = "vertical-slice")]
        {
            caps |= SIM_CAP_SLICE;
        }
        caps
    }

    #[inline]
    unsafe fn heap_used_bytes_unlocked() -> u32 {
        let sim_bytes = (*WORLD_SIM.0.get())
            .as_ref()
            .map_or(0u64, |s| s.estimated_heap_bytes() as u64);
        let staged_bytes = (*STAGED_GCOL.0.get()).capacity() as u64;
        let committed_bytes = (*COMMITTED_SCENE.0.get())
            .as_ref()
            .map_or(0u64, |sc| (sc.shape_count() * 256) as u64);
        (sim_bytes + staged_bytes + committed_bytes).min(u32::MAX as u64) as u32
    }

    #[inline]
    unsafe fn sync_diagnostics_unlocked() {
        let dst = &mut *SIM_DIAGNOSTICS.0.get();
        *dst = SimDiagnostics {
            magic: SIM_DIAGNOSTICS_MAGIC,
            abi_version: GERRY_ABI_VERSION,
            last_status_code: *DIAG_LAST_STATUS.0.get(),
            oom_subsystem_mask: *DIAG_OOM_MASK.0.get(),
            heap_used_bytes: heap_used_bytes_unlocked(),
            heap_limit_bytes: current_wasm_memory_pages().saturating_mul(65_536),
            dropped_commands: *DIAG_DROPPED_COMMANDS.0.get(),
            invalid_ffi_calls: *DIAG_INVALID_FFI_CALLS.0.get(),
            build_caps: compute_build_caps(),
            layout_hash_lo: GERRY_ABI_LAYOUT_HASH_LO,
            layout_hash_hi: GERRY_ABI_LAYOUT_HASH_HI,
            _reserved: [0; 5],
        };
    }

    #[inline]
    unsafe fn sync_hierarchy_info_unlocked() {
        let info = &mut *HIERARCHY_INFO.0.get();
        if let Some(sim) = (*WORLD_SIM.0.get()).as_ref() {
            if let Some(h) = sim.hierarchy.as_ref() {
                h.fill_info(info);
                info.max_entities = WORLD_MAX_ENTITIES as u32;
                return;
            }
        }
        *info = HierarchyInfo::zeroed();
    }

    #[inline]
    fn validate_wasm_ptr(ptr: *const u8, bytes: usize, align: usize) -> bool {
        if ptr.is_null() || bytes == 0 || !align.is_power_of_two() {
            return false;
        }
        let addr = ptr as usize;
        if (addr & (align - 1)) != 0 {
            return false;
        }
        let Some(end) = addr.checked_add(bytes) else {
            return false;
        };
        #[cfg(target_arch = "wasm32")]
        {
            let mem_bytes = (core::arch::wasm32::memory_size(0) as usize).saturating_mul(65_536);
            addr >= align && end <= mem_bytes
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            let _ = end;
            addr >= 4096
        }
    }

    #[inline]
    unsafe fn note_invalid_ffi_unlocked() {
        let slot = &mut *DIAG_INVALID_FFI_CALLS.0.get();
        *slot = slot.saturating_add(1);
        sync_diagnostics_unlocked();
    }

    #[inline]
    unsafe fn consume_sim_diagnostics_deltas_unlocked(
        sim: &mut WorldSimulation<DefaultPhysicsBackend>,
    ) {
        if sim.last_command_dropped > 0 || sim.last_command_invalid {
            let dropped = &mut *DIAG_DROPPED_COMMANDS.0.get();
            *dropped = dropped.saturating_add(sim.last_command_dropped);
            if sim.last_command_invalid {
                let bad = &mut *DIAG_INVALID_FFI_CALLS.0.get();
                *bad = bad.saturating_add(1);
            }
            sim.last_command_dropped = 0;
            sim.last_command_invalid = false;
        }
        sync_diagnostics_unlocked();
    }

    #[inline]
    unsafe fn sync_polish_snapshot_unlocked() {
        let dst = &mut *POLISH_SNAPSHOT.0.get();
        if let Some(sim) = (*WORLD_SIM.0.get()).as_ref() {
            if let Some(polish) = sim.polish.as_ref() {
                let ring_count = (*POLISH_CMD_RING.0.get()).header.count;
                write_polish_snapshot_from_world(dst, polish, ring_count);
                return;
            }
        }
        *dst = PolishSnapshot::initial();
        dst.bucket_lod_tier.fill(255);
    }

    #[inline]
    unsafe fn init_polish_bss_unlocked() {
        let ring = &mut *POLISH_CMD_RING.0.get();
        *ring = PolishCmdRingBuffer::zeroed();
        ring.header = PolishCmdRingHeader::initial();
        sync_polish_snapshot_unlocked();
    }

    #[inline]
    unsafe fn sync_feature_table_unlocked() {
        sync_hierarchy_info_unlocked();
        sync_diagnostics_unlocked();
        let table = &mut *SIM_FEATURE_TABLE.0.get();
        table.fill(SimFeatureTableEntry::zeroed());
        let mut count = 0usize;

        let mut push_entry = |feature_id: u32,
                              version: u32,
                              ptr: usize,
                              len: u32,
                              flags: u32,
                              stride: u32,
                              capacity: u32| {
            if count < SIM_FEATURE_TABLE_MAX_ENTRIES {
                table[count] = SimFeatureTableEntry {
                    feature_id,
                    version,
                    ptr: ptr as u32,
                    len,
                    flags,
                    stride,
                    capacity,
                    _reserved: 0,
                };
                count += 1;
            }
        };

        push_entry(
            FEATURE_GAME,
            GERRY_ABI_VERSION,
            GAME_COMMAND_BUFFER.0.get() as usize,
            GameCommandBuffer::SIZE as u32,
            SIM_FEATURE_FLAG_ACTIVE,
            GameCommand::SIZE as u32,
            GAME_CMD_CAPACITY as u32,
        );
        push_entry(
            FEATURE_COLLISION,
            GERRY_ABI_VERSION,
            SCENE_INFO.0.get() as usize,
            SceneInfo::SIZE as u32,
            SIM_FEATURE_FLAG_ACTIVE | SIM_FEATURE_FLAG_READ_ONLY,
            SceneInfo::SIZE as u32,
            1,
        );
        push_entry(
            FEATURE_PHYSICS_QUERY,
            GERRY_ABI_VERSION,
            PHYSICS_QUERY_BUFFER.0.get() as usize,
            PhysicsQueryBuffer::SIZE as u32,
            SIM_FEATURE_FLAG_ACTIVE,
            PhysicsQueryRequest::SIZE as u32,
            PHYSICS_QUERY_REQ_CAP as u32,
        );
        push_entry(
            FEATURE_DIAGNOSTICS,
            SIM_DIAGNOSTICS_ABI_VERSION,
            SIM_DIAGNOSTICS.0.get() as usize,
            SimDiagnostics::SIZE as u32,
            SIM_FEATURE_FLAG_ACTIVE | SIM_FEATURE_FLAG_READ_ONLY,
            SimDiagnostics::SIZE as u32,
            1,
        );

        if let Some(sim) = (*WORLD_SIM.0.get()).as_ref() {
            if let Some(anim) = sim.anim.as_ref() {
                push_entry(
                    FEATURE_ANIM,
                    GERRY_ABI_VERSION,
                    RENDER_ANIM_HEADER.0.get() as usize,
                    RenderAnimHeader::SIZE as u32,
                    SIM_FEATURE_FLAG_ACTIVE
                        | SIM_FEATURE_FLAG_ON_DEMAND
                        | SIM_FEATURE_FLAG_READ_ONLY,
                    RenderAnimHeader::SIZE as u32,
                    1,
                );
                push_entry(
                    FEATURE_HERO,
                    GERRY_ABI_VERSION,
                    (&anim.hero_table as *const RenderHeroTable) as usize,
                    RenderHeroTable::SIZE as u32,
                    SIM_FEATURE_FLAG_ACTIVE
                        | SIM_FEATURE_FLAG_ON_DEMAND
                        | SIM_FEATURE_FLAG_READ_ONLY,
                    RenderHeroTable::SIZE as u32,
                    1,
                );
            }
            if sim.nav.is_some() {
                push_entry(
                    FEATURE_NAV,
                    GERRY_ABI_VERSION,
                    NAV_INFO.0.get() as usize,
                    NavInfo::SIZE as u32,
                    SIM_FEATURE_FLAG_ACTIVE
                        | SIM_FEATURE_FLAG_ON_DEMAND
                        | SIM_FEATURE_FLAG_READ_ONLY,
                    NavInfo::SIZE as u32,
                    1,
                );
            }
            #[cfg(feature = "vertical-slice")]
            if sim.slice.is_some() {
                push_entry(
                    FEATURE_SLICE,
                    GERRY_ABI_VERSION,
                    SLICE_STATE_HEADER.0.get() as usize,
                    SliceStateHeader::SIZE as u32,
                    SIM_FEATURE_FLAG_ACTIVE
                        | SIM_FEATURE_FLAG_ON_DEMAND
                        | SIM_FEATURE_FLAG_READ_ONLY,
                    SliceStateHeader::SIZE as u32,
                    1,
                );
            }
            if let Some(ai) = sim.ai.as_ref() {
                push_entry(
                    FEATURE_AI,
                    AI_ABI_VERSION,
                    AI_INFO.0.get() as usize,
                    AiInfo::SIZE as u32,
                    SIM_FEATURE_FLAG_ACTIVE
                        | SIM_FEATURE_FLAG_ON_DEMAND
                        | SIM_FEATURE_FLAG_READ_ONLY,
                    AiInfo::SIZE as u32,
                    1,
                );
                push_entry(
                    FEATURE_AI_FLIGHT,
                    AI_ABI_VERSION,
                    ai.flight_records().as_ptr() as usize,
                    (AI_FLIGHT_RECORD_CAPACITY * AiFlightRecord::SIZE) as u32,
                    SIM_FEATURE_FLAG_ACTIVE
                        | SIM_FEATURE_FLAG_ON_DEMAND
                        | SIM_FEATURE_FLAG_READ_ONLY,
                    AiFlightRecord::SIZE as u32,
                    AI_FLIGHT_RECORD_CAPACITY as u32,
                );
            }
            if let Some(dbg) = sim.debug_draw.as_ref() {
                push_entry(
                    FEATURE_DEBUG_DRAW,
                    AI_ABI_VERSION,
                    (dbg.as_ref() as *const DebugDrawBuffer) as usize,
                    DebugDrawBuffer::SIZE as u32,
                    SIM_FEATURE_FLAG_ACTIVE
                        | SIM_FEATURE_FLAG_ON_DEMAND
                        | SIM_FEATURE_FLAG_READ_ONLY,
                    DebugDrawPrimitive::SIZE as u32,
                    DEBUG_DRAW_MAX_PRIMITIVES as u32,
                );
            }
            if sim.hierarchy.is_some() {
                push_entry(
                    FEATURE_HIERARCHY,
                    HIERARCHY_ABI_VERSION,
                    HIERARCHY_INFO.0.get() as usize,
                    HierarchyInfo::SIZE as u32,
                    SIM_FEATURE_FLAG_ACTIVE
                        | SIM_FEATURE_FLAG_ON_DEMAND
                        | SIM_FEATURE_FLAG_READ_ONLY,
                    HierarchyInfo::SIZE as u32,
                    1,
                );
            }
            if sim.polish.is_some() {
                push_entry(
                    FEATURE_POLISH,
                    POLISH_ABI_VERSION,
                    POLISH_SNAPSHOT.0.get() as usize,
                    PolishSnapshot::SIZE as u32,
                    SIM_FEATURE_FLAG_ACTIVE
                        | SIM_FEATURE_FLAG_ON_DEMAND
                        | SIM_FEATURE_FLAG_READ_ONLY,
                    PolishSnapshot::SIZE as u32,
                    1,
                );
                push_entry(
                    FEATURE_POLISH_CMD_RING,
                    POLISH_ABI_VERSION,
                    POLISH_CMD_RING.0.get() as usize,
                    PolishCmdRingBuffer::SIZE as u32,
                    SIM_FEATURE_FLAG_ACTIVE | SIM_FEATURE_FLAG_ON_DEMAND,
                    PolishResidencyCmd::SIZE as u32,
                    POLISH_MAX_RESIDENCY_CMDS as u32,
                );
            }
        }
        push_entry(
            FEATURE_RENDER_ENTITY_META,
            RENDER_META_ABI_VERSION,
            RENDER_ENTITY_META.0.get() as usize,
            (RENDER_MAX_INSTANCES * core::mem::size_of::<u32>()) as u32,
            SIM_FEATURE_FLAG_ACTIVE | SIM_FEATURE_FLAG_READ_ONLY,
            core::mem::size_of::<u32>() as u32,
            RENDER_MAX_INSTANCES as u32,
        );
        *SIM_FEATURE_TABLE_LEN.0.get() = count as u32;
    }

    #[inline]
    unsafe fn compute_world_state_hash_unlocked() -> u64 {
        let Some(sim) = (*WORLD_SIM.0.get()).as_ref() else {
            return 0;
        };
        sim.compute_state_hash(&*AOSOA_WORLD.0.get())
    }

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
    unsafe fn sim_init_unlocked(preserve_input: bool) {
        if !preserve_input {
            *INPUT_FRAME.0.get() = InputFrameState::zeroed();
        }
        (*RENDER_INSTANCES.0.get()).fill(RenderInstanceRecord::identity());
        (*RENDER_ENTITY_META.0.get()).0.fill(0);

        // CRITICAL 32 MiB FIXED-MEMORY GUARD: Drop any previous solver instance BEFORE
        // constructing/re-initializing so two ~11 MiB Rapier worlds + NavWorlds never coexist in RAM!
        let sim_slot = &mut *WORLD_SIM.0.get();
        drop(sim_slot.take());

        let scene = if let Some(committed) = (*COMMITTED_SCENE.0.get()).as_ref() {
            committed.clone_reset()
        } else {
            StaticScene::from_default_boxes(&build_static_scene_boxes())
        };
        let box_count = scene.write_box_descs(&mut *STATIC_BOXES.0.get());
        *LIVE_STATIC_BOX_COUNT.0.get() = box_count as u32;
        *SCENE_INFO.0.get() = scene.info();

        let mut sim = Box::new(WorldSimulation::new(DefaultPhysicsBackend::new()));
        let nav_q = &mut *PENDING_NAV_QUEUE.0.get();
        let nav_opt = if nav_q.is_empty() { None } else { Some(nav_q) };
        sim.init_world_with_scene_and_meta(
            &scene,
            *PENDING_CAMERA_PROJ.0.get(),
            nav_opt,
            &mut *AOSOA_WORLD.0.get(),
            &mut *FRAME_ARENA.0.get(),
            &mut *RENDER_HEADER.0.get(),
            &mut *RENDER_INSTANCES.0.get(),
            &mut *RENDER_BUCKETS.0.get(),
            Some(&mut (*RENDER_ENTITY_META.0.get()).0),
            &mut *AUDIO_OUTBOX.0.get(),
            current_wasm_memory_pages(),
        );
        *sim_slot = Some(sim);
        *DIAG_OOM_MASK.0.get() = 0;
        *DIAG_LAST_STATUS.0.get() = SIM_STATUS_OK;
        sync_nav_telemetry_unlocked();
        sync_ai_telemetry_unlocked();
        init_polish_bss_unlocked();
        sync_feature_table_unlocked();
    }

    #[inline(never)]
    unsafe fn sim_init_configured_unlocked() -> u32 {
        let cfg = *WORLD_CONFIG.0.get();
        if cfg.magic != WORLD_CONFIG_MAGIC {
            *DIAG_LAST_STATUS.0.get() = SIM_ERR_BAD_MAGIC;
            let bad = &mut *DIAG_INVALID_FFI_CALLS.0.get();
            *bad = bad.saturating_add(1);
            sync_diagnostics_unlocked();
            return SIM_ERR_BAD_MAGIC;
        }
        if cfg.abi_version != GERRY_ABI_VERSION {
            *DIAG_LAST_STATUS.0.get() = SIM_ERR_ABI_VERSION;
            let bad = &mut *DIAG_INVALID_FFI_CALLS.0.get();
            *bad = bad.saturating_add(1);
            sync_diagnostics_unlocked();
            return SIM_ERR_ABI_VERSION;
        }
        if cfg.struct_bytes != WorldConfig::SIZE as u32 {
            *DIAG_LAST_STATUS.0.get() = SIM_ERR_STRUCT_BYTES;
            let bad = &mut *DIAG_INVALID_FFI_CALLS.0.get();
            *bad = bad.saturating_add(1);
            sync_diagnostics_unlocked();
            return SIM_ERR_STRUCT_BYTES;
        }
        let strict_hash = (cfg.flags & WORLD_FLAG_STRICT_ABI_HASH) != 0
            || cfg.layout_hash_lo != 0
            || cfg.layout_hash_hi != 0;
        if strict_hash
            && (cfg.layout_hash_lo != GERRY_ABI_LAYOUT_HASH_LO
                || cfg.layout_hash_hi != GERRY_ABI_LAYOUT_HASH_HI)
        {
            *DIAG_LAST_STATUS.0.get() = SIM_ERR_LAYOUT_HASH;
            let bad = &mut *DIAG_INVALID_FFI_CALLS.0.get();
            *bad = bad.saturating_add(1);
            sync_diagnostics_unlocked();
            return SIM_ERR_LAYOUT_HASH;
        }
        if cfg.body_capacity as usize > crate::entities::MAX_ENTITY_BODY_POOL
            || cfg.static_box_count as usize > STATIC_BOX_CAPACITY
            || cfg.dynamic_shape_count as usize > GAME_MAX_DYNAMIC_SHAPES
            || cfg.cohort_count as usize > GAME_MAX_COHORTS
        {
            *DIAG_LAST_STATUS.0.get() = SIM_ERR_INVALID_CAPACITY;
            let bad = &mut *DIAG_INVALID_FFI_CALLS.0.get();
            *bad = bad.saturating_add(1);
            sync_diagnostics_unlocked();
            return SIM_ERR_INVALID_CAPACITY;
        }

        (*RENDER_INSTANCES.0.get()).fill(RenderInstanceRecord::identity());
        (*RENDER_ENTITY_META.0.get()).0.fill(0);
        let sim_slot = &mut *WORLD_SIM.0.get();
        drop(sim_slot.take());

        let tables = *WORLD_BUILD_TABLES.0.get();
        let committed_ref = (*COMMITTED_SCENE.0.get()).as_ref();
        let default_boxes = build_static_scene_boxes();

        let mut sim = Box::new(WorldSimulation::new(DefaultPhysicsBackend::new()));
        let nav_q = &mut *PENDING_NAV_QUEUE.0.get();
        let nav_opt = if nav_q.is_empty() { None } else { Some(nav_q) };

        sim.init_configured(
            &cfg,
            &tables,
            committed_ref,
            &default_boxes,
            *PENDING_CAMERA_PROJ.0.get(),
            nav_opt,
            &mut *AOSOA_WORLD.0.get(),
            &mut *FRAME_ARENA.0.get(),
            &mut *RENDER_HEADER.0.get(),
            &mut *RENDER_INSTANCES.0.get(),
            &mut *RENDER_BUCKETS.0.get(),
            &mut *AUDIO_OUTBOX.0.get(),
            &mut *RENDER_ANIM_HEADER.0.get(),
            #[cfg(feature = "vertical-slice")]
            &mut *SLICE_STATE_HEADER.0.get(),
            &mut *GAME_UI_STATE_BUFFER.0.get(),
            &mut *GAME_COMMAND_BUFFER.0.get(),
            &mut *GAME_EVENT_BUFFER.0.get(),
            current_wasm_memory_pages(),
        );

        let oom_mask = sim.last_oom_mask;
        let status = if oom_mask != 0 {
            SIM_ERR_OOM
        } else {
            SIM_STATUS_OK
        };
        *DIAG_OOM_MASK.0.get() = oom_mask;
        *DIAG_LAST_STATUS.0.get() = status;

        let box_count = sim
            .physics
            .static_scene()
            .write_box_descs(&mut *STATIC_BOXES.0.get());
        *LIVE_STATIC_BOX_COUNT.0.get() = box_count as u32;
        *SCENE_INFO.0.get() = sim.physics.static_scene().info();
        *sim_slot = Some(sim);
        sync_nav_telemetry_unlocked();
        sync_ai_telemetry_unlocked();
        init_polish_bss_unlocked();
        sync_feature_table_unlocked();
        status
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
            sim_init_unlocked(false);
        }
    }

    /// Canonical pointer to the 64-byte `InputFrameState` in `gerry-sim.wasm` linear memory.
    ///
    /// Follows the single-threaded Wasm linear-memory protocol; multi-threaded native `rlib`
    /// hosts must externally synchronize dereferences against `sim_init()` / `sim_step_frame()`.
    #[no_mangle]
    pub extern "C" fn sim_input_state_ptr() -> *mut InputFrameState {
        INPUT_FRAME.0.get()
    }

    /// Alias to `sim_input_state_ptr` matching the C-ABI export list.
    #[no_mangle]
    pub extern "C" fn sim_input_ptr() -> *mut InputFrameState {
        INPUT_FRAME.0.get()
    }

    /// Pointer to the 64-byte `RenderFrameHeader` in `gerry-sim.wasm` linear memory.
    ///
    /// Multi-threaded native `rlib` hosts must externally synchronize reads against `sim_step_frame()`.
    #[no_mangle]
    pub extern "C" fn sim_render_header_ptr() -> *const RenderFrameHeader {
        RENDER_HEADER.0.get()
    }

    /// Pointer to the 256-slot (`8,192 B`) outgoing `AudioCommandPacket` staging buffer.
    ///
    /// Multi-threaded native `rlib` hosts must externally synchronize reads against `sim_step_frame()`.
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
            let auto_initialized = if (*WORLD_SIM.0.get()).is_none() {
                sim_init_unlocked(true);
                true
            } else {
                false
            };
            let Some(sim) = (*WORLD_SIM.0.get()).as_mut() else {
                return 0;
            };
            let had_ai = sim.ai.is_some();
            let had_nav = sim.nav.is_some();
            let had_dbg = sim.debug_draw.is_some();
            let had_hierarchy = sim.hierarchy.is_some();
            let had_polish = sim.polish.is_some();
            let cmd_hdr = (*GAME_COMMAND_BUFFER.0.get()).header;
            let has_api = sim.entities.is_some()
                || sim.anim.is_some()
                || sim.hierarchy.is_some()
                || sim.polish.is_some()
                || sim.debug_draw.is_some()
                || sim.debug_draw_mask != 0
                || sim.is_slice_active()
                || sim.ai.is_some()
                || cmd_hdr.count != 0
                || (cmd_hdr.magic != 0 && cmd_hdr.abi_version != GERRY_ABI_VERSION);
            let out = if has_api {
                sim.step_frame_with_api(
                    dt_seconds,
                    &mut *INPUT_FRAME.0.get(),
                    &mut *AOSOA_WORLD.0.get(),
                    &mut *FRAME_ARENA.0.get(),
                    &mut *RENDER_HEADER.0.get(),
                    &mut *RENDER_INSTANCES.0.get(),
                    &mut *RENDER_BUCKETS.0.get(),
                    Some(&mut (*RENDER_ENTITY_META.0.get()).0),
                    &mut *AUDIO_OUTBOX.0.get(),
                    current_wasm_memory_pages(),
                    auto_initialized,
                    ApiRuntimeBuffers {
                        cmd_buf: &mut *GAME_COMMAND_BUFFER.0.get(),
                        event_buf: &mut *GAME_EVENT_BUFFER.0.get(),
                        ui_state: &mut *GAME_UI_STATE_BUFFER.0.get(),
                        anim_header: &mut *RENDER_ANIM_HEADER.0.get(),
                        #[cfg(feature = "vertical-slice")]
                        slice_header: &mut *SLICE_STATE_HEADER.0.get(),
                    },
                )
            } else if auto_initialized {
                sim.step_frame_preserving_outbox(
                    dt_seconds,
                    &mut *INPUT_FRAME.0.get(),
                    &mut *AOSOA_WORLD.0.get(),
                    &mut *FRAME_ARENA.0.get(),
                    &mut *RENDER_HEADER.0.get(),
                    &mut *RENDER_INSTANCES.0.get(),
                    &mut *RENDER_BUCKETS.0.get(),
                    Some(&mut (*RENDER_ENTITY_META.0.get()).0),
                    &mut *AUDIO_OUTBOX.0.get(),
                    current_wasm_memory_pages(),
                )
            } else {
                sim.step_frame_with_meta(
                    dt_seconds,
                    &mut *INPUT_FRAME.0.get(),
                    &mut *AOSOA_WORLD.0.get(),
                    &mut *FRAME_ARENA.0.get(),
                    &mut *RENDER_HEADER.0.get(),
                    &mut *RENDER_INSTANCES.0.get(),
                    &mut *RENDER_BUCKETS.0.get(),
                    Some(&mut (*RENDER_ENTITY_META.0.get()).0),
                    &mut *AUDIO_OUTBOX.0.get(),
                    current_wasm_memory_pages(),
                )
            };
            *SCENE_INFO.0.get() = sim.physics.static_scene().info();
            consume_sim_diagnostics_deltas_unlocked(sim);
            sync_nav_telemetry_unlocked();
            sync_ai_telemetry_unlocked();
            if sim.polish.is_some() || had_polish {
                sync_polish_snapshot_unlocked();
            }
            if had_ai != sim.ai.is_some()
                || had_nav != sim.nav.is_some()
                || had_dbg != sim.debug_draw.is_some()
                || had_hierarchy != sim.hierarchy.is_some()
                || had_polish != sim.polish.is_some()
            {
                sync_feature_table_unlocked();
            }
            out
        }
    }

    /// Backwards-compatible alias to `sim_step_frame(dt_seconds)`.
    #[no_mangle]
    pub extern "C" fn sim_step(dt_seconds: f32) -> u32 {
        sim_step_frame(dt_seconds)
    }

    /// Updates camera perspective projection parameters used for 6-plane Gribb-Hartmann frustum culling.
    ///
    /// Validates all four parameters atomically before mutating state and persists valid projections
    /// across `sim_init()`, ensuring pre-init resize calls are never lost and invalid `(near, far)`
    /// pairs can never corrupt `near > far`.
    #[no_mangle]
    pub extern "C" fn sim_set_camera_projection(
        fov_y_radians: f32,
        aspect_ratio: f32,
        near_plane: f32,
        far_plane: f32,
    ) {
        let Some(proj) =
            CameraProjection::try_new(fov_y_radians, aspect_ratio, near_plane, far_plane)
        else {
            return;
        };
        let _guard = lock_sim_host();
        unsafe {
            *PENDING_CAMERA_PROJ.0.get() = Some(proj);
            if let Some(sim) = (*WORLD_SIM.0.get()).as_mut() {
                sim.camera.apply_projection(proj);
                if let Some(polish) = sim.polish.as_deref_mut() {
                    let half = 0.5 * proj.fov_y_rad;
                    let sc = glam::Vec2::from_angle(half);
                    let tan_half = (sc.y / sc.x.max(1.0e-6)).max(1.0e-4);
                    polish.set_projection(polish.viewport_height_px, tan_half);
                    polish.lod_state.trigger_full_eval(1);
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

    /// Number of active live box-kind static collider descriptors (`24` on default arena, `0` pre-init).
    #[no_mangle]
    pub extern "C" fn sim_static_collider_count() -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            if (*WORLD_SIM.0.get()).is_some() {
                *LIVE_STATIC_BOX_COUNT.0.get()
            } else {
                0
            }
        }
    }

    /// Bytes consumed in the 256 KiB zero-alloc `FrameBumpArena` during the last frame.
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

    /// Returns the unified cross-layer simulation ABI version (`GERRY_ABI_VERSION`).
    #[no_mangle]
    pub extern "C" fn sim_abi_version() -> u32 {
        GERRY_ABI_VERSION
    }

    /// Low 32 bits of compile-time FNV-1a ABI struct layout hash (`GERRY_ABI_LAYOUT_HASH`). Valid pre-init.
    #[no_mangle]
    pub extern "C" fn sim_abi_layout_hash_lo() -> u32 {
        GERRY_ABI_LAYOUT_HASH_LO
    }

    /// High 32 bits of compile-time FNV-1a ABI struct layout hash (`GERRY_ABI_LAYOUT_HASH`). Valid pre-init.
    #[no_mangle]
    pub extern "C" fn sim_abi_layout_hash_hi() -> u32 {
        GERRY_ABI_LAYOUT_HASH_HI
    }

    /// Compiled capability bitmask (`SIM_CAP_*`). Valid pre-init.
    #[no_mangle]
    pub extern "C" fn sim_build_caps() -> u32 {
        compute_build_caps()
    }

    /// Pointer to the 64-byte (`align(64)`) pre-init & runtime [`SimDiagnostics`] block (`FEATURE_DIAGNOSTICS`).
    #[no_mangle]
    pub extern "C" fn sim_diagnostics_ptr() -> *const SimDiagnostics {
        let _guard = lock_sim_host();
        unsafe {
            sync_diagnostics_unlocked();
        }
        SIM_DIAGNOSTICS.0.get()
    }

    /// Pointer to the 32-byte-aligned `.bss` `SimFeatureTableEntry` table.
    #[no_mangle]
    pub extern "C" fn sim_feature_table_ptr() -> *const SimFeatureTableEntry {
        let _guard = lock_sim_host();
        unsafe {
            if *SIM_FEATURE_TABLE_LEN.0.get() == 0 {
                sync_feature_table_unlocked();
            }
        }
        SIM_FEATURE_TABLE.0.get() as *const SimFeatureTableEntry
    }

    /// Number of active entries populated in `sim_feature_table_ptr()`.
    #[no_mangle]
    pub extern "C" fn sim_feature_table_len() -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            if *SIM_FEATURE_TABLE_LEN.0.get() == 0 {
                sync_feature_table_unlocked();
            }
            *SIM_FEATURE_TABLE_LEN.0.get()
        }
    }

    // ============================================================================
    // Gameplay API, Animation / Hero Skinning & Vertical Slice Exports
    // ============================================================================

    #[no_mangle]
    pub extern "C" fn sim_config_ptr() -> *mut WorldConfig {
        let _guard = lock_sim_host();
        unsafe {
            let cfg = &mut *WORLD_CONFIG.0.get();
            if cfg.magic == 0 && cfg.abi_version == 0 && cfg.struct_bytes == 0 {
                *cfg = WorldConfig::initial();
            }
        }
        WORLD_CONFIG.0.get()
    }

    #[no_mangle]
    pub extern "C" fn sim_build_tables_ptr() -> *mut WorldBuildTables {
        WORLD_BUILD_TABLES.0.get()
    }

    #[inline(never)]
    #[no_mangle]
    pub extern "C" fn sim_init_configured() -> u32 {
        let _guard = lock_sim_host();
        unsafe { sim_init_configured_unlocked() }
    }

    #[no_mangle]
    pub extern "C" fn sim_cmd_ptr() -> *mut GameCommandBuffer {
        GAME_COMMAND_BUFFER.0.get()
    }

    #[no_mangle]
    pub extern "C" fn sim_event_ptr() -> *const GameEventBuffer {
        GAME_EVENT_BUFFER.0.get()
    }

    #[no_mangle]
    pub extern "C" fn sim_ui_state_ptr() -> *mut GameUiStateBuffer {
        GAME_UI_STATE_BUFFER.0.get()
    }

    #[no_mangle]
    pub extern "C" fn sim_scratch_ptr() -> *mut f32 {
        unsafe { core::ptr::addr_of_mut!((*SIM_SCRATCH.0.get()).0) as *mut f32 }
    }

    #[no_mangle]
    pub extern "C" fn sim_entity_alloc() -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            let Some(sim) = (*WORLD_SIM.0.get()).as_mut() else {
                return GAME_NONE_ENTITY;
            };
            sim.entities
                .as_mut()
                .map_or(GAME_NONE_ENTITY, |r| r.alloc())
        }
    }

    #[no_mangle]
    pub extern "C" fn sim_entity_alive(id: u32) -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            let Some(sim) = (*WORLD_SIM.0.get()).as_ref() else {
                return 0;
            };
            u32::from(sim.entities.as_ref().is_some_and(|r| r.is_alive(id)))
        }
    }

    #[allow(clippy::not_unsafe_ptr_arg_deref)]
    #[no_mangle]
    pub extern "C" fn sim_entity_pose(id: u32, out_ptr: *mut f32) -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            if !out_ptr.is_null() && !validate_wasm_ptr(out_ptr as *const u8, 7 * 4, 4) {
                note_invalid_ffi_unlocked();
                return 0;
            }
            let Some(sim) = (*WORLD_SIM.0.get()).as_ref() else {
                return 0;
            };
            let Some(reg) = sim.entities.as_ref() else {
                return 0;
            };
            let mut pose = [0.0f32; 7];
            if !reg.read_pose(id, &*AOSOA_WORLD.0.get(), &mut pose) {
                return 0;
            }
            if out_ptr.is_null() {
                (&mut (*SIM_SCRATCH.0.get()).0)[..7].copy_from_slice(&pose);
                return 1;
            }
            let raw = core::slice::from_raw_parts_mut(out_ptr as *mut u8, 7 * 4);
            let Ok(dst) = bytemuck::checked::try_from_bytes_mut::<[f32; 7]>(raw) else {
                note_invalid_ffi_unlocked();
                return 0;
            };
            *dst = pose;
            1
        }
    }

    #[no_mangle]
    pub extern "C" fn sim_anim_header_ptr() -> *const RenderAnimHeader {
        RENDER_ANIM_HEADER.0.get()
    }

    #[no_mangle]
    pub extern "C" fn sim_hero_table_ptr() -> *const RenderHeroTable {
        let _guard = lock_sim_host();
        unsafe {
            if let Some(sim) = (*WORLD_SIM.0.get()).as_ref() {
                if let Some(anim) = sim.anim.as_ref() {
                    return &anim.hero_table as *const RenderHeroTable;
                }
            }
            EMPTY_HERO_TABLE.0.get()
        }
    }

    #[cfg(feature = "vertical-slice")]
    #[no_mangle]
    pub extern "C" fn sim_slice_state_ptr() -> *const SliceStateHeader {
        SLICE_STATE_HEADER.0.get()
    }

    #[cfg(feature = "vertical-slice")]
    #[inline(never)]
    #[no_mangle]
    pub extern "C" fn sim_slice_restart() {
        let _guard = lock_sim_host();
        unsafe {
            let Some(sim) = (*WORLD_SIM.0.get()).as_mut() else {
                return;
            };
            sim.restart_slice(
                &mut *AOSOA_WORLD.0.get(),
                &mut *FRAME_ARENA.0.get(),
                &mut *AUDIO_OUTBOX.0.get(),
                &mut *SLICE_STATE_HEADER.0.get(),
                &mut *GAME_UI_STATE_BUFFER.0.get(),
                &mut *GAME_EVENT_BUFFER.0.get(),
            );
            *SCENE_INFO.0.get() = sim.physics.static_scene().info();
            sync_nav_telemetry_unlocked();
            sync_ai_telemetry_unlocked();
            if sim.polish.is_some() {
                sync_polish_snapshot_unlocked();
            }
            sync_feature_table_unlocked();
        }
    }

    #[inline(never)]
    #[no_mangle]
    pub extern "C" fn sim_step_ticks(n: u32) -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            let Some(sim) = (*WORLD_SIM.0.get()).as_mut() else {
                return 0;
            };
            let had_ai = sim.ai.is_some();
            let had_nav = sim.nav.is_some();
            let had_dbg = sim.debug_draw.is_some();
            let had_hierarchy = sim.hierarchy.is_some();
            let had_polish = sim.polish.is_some();
            let ticks = sim.step_ticks_configured(
                n,
                &mut *INPUT_FRAME.0.get(),
                &mut *AOSOA_WORLD.0.get(),
                &mut *FRAME_ARENA.0.get(),
                &mut *AUDIO_OUTBOX.0.get(),
                ApiRuntimeBuffers {
                    cmd_buf: &mut *GAME_COMMAND_BUFFER.0.get(),
                    event_buf: &mut *GAME_EVENT_BUFFER.0.get(),
                    ui_state: &mut *GAME_UI_STATE_BUFFER.0.get(),
                    anim_header: &mut *RENDER_ANIM_HEADER.0.get(),
                    #[cfg(feature = "vertical-slice")]
                    slice_header: &mut *SLICE_STATE_HEADER.0.get(),
                },
            );
            *SCENE_INFO.0.get() = sim.physics.static_scene().info();
            consume_sim_diagnostics_deltas_unlocked(sim);
            sync_nav_telemetry_unlocked();
            sync_ai_telemetry_unlocked();
            if sim.polish.is_some() || had_polish {
                sync_polish_snapshot_unlocked();
            }
            if had_ai != sim.ai.is_some()
                || had_nav != sim.nav.is_some()
                || had_dbg != sim.debug_draw.is_some()
                || had_hierarchy != sim.hierarchy.is_some()
                || had_polish != sim.polish.is_some()
            {
                sync_feature_table_unlocked();
            }
            ticks
        }
    }

    #[no_mangle]
    pub extern "C" fn sim_state_hash_lo() -> u32 {
        let _guard = lock_sim_host();
        unsafe { compute_world_state_hash_unlocked() as u32 }
    }

    #[no_mangle]
    pub extern "C" fn sim_state_hash_hi() -> u32 {
        let _guard = lock_sim_host();
        unsafe { (compute_world_state_hash_unlocked() >> 32) as u32 }
    }

    #[no_mangle]
    pub extern "C" fn sim_set_seed(seed: u32) {
        let _guard = lock_sim_host();
        unsafe {
            (*WORLD_CONFIG.0.get()).seed = seed;
            if let Some(sim) = (*WORLD_SIM.0.get()).as_mut() {
                sim.seed = seed.max(1);
                #[cfg(feature = "vertical-slice")]
                if let Some(sw) = sim.slice.as_mut() {
                    sw.set_seed(seed.max(1));
                }
            }
        }
    }

    /// Unused helper guard keeping `SLICE_STATE_MAGIC` imported when `vertical-slice` is enabled.
    #[cfg(feature = "vertical-slice")]
    #[inline(always)]
    fn _check_slice_magic_imported() -> u32 {
        SLICE_STATE_MAGIC
    }

    /// Read-only inspection helper returning `(player_pos, nearest_enemy_pos)` for integration tests.
    #[cfg(feature = "vertical-slice")]
    #[doc(hidden)]
    pub fn slice_debug_player_and_target() -> Option<([f32; 3], Option<[f32; 3]>)> {
        let _guard = lock_sim_host();
        unsafe {
            let sim = (*WORLD_SIM.0.get()).as_ref()?;
            let sw = sim.slice.as_ref()?;
            Some((sw.player.pos, sw.enemies.nearest_target_pos(sw.player.pos)))
        }
    }

    // ============================================================================
    // GCOL v1 StaticScene Staging & Runtime Group Toggle Exports
    // ============================================================================

    /// Allocates a temporary GCOL v1 staging buffer (`0 < len <= GCOL_MAX_BLOB_BYTES`).
    /// Returns null on invalid size or allocation failure without panicking.
    #[inline(never)]
    #[no_mangle]
    pub extern "C" fn sim_scene_stage_alloc(len: u32) -> *mut u8 {
        let _guard = lock_sim_host();
        unsafe {
            let staged = &mut *STAGED_GCOL.0.get();
            *staged = Vec::new();
            if len == 0 || (len as usize) > GCOL_MAX_BLOB_BYTES {
                *SCENE_INFO.0.get() = SceneInfo {
                    status: GCOL_STATUS_LIMIT_EXCEEDED,
                    ..SceneInfo::zeroed()
                };
                return core::ptr::null_mut();
            }
            let target = len as usize;
            let mut buf = Vec::new();
            if buf.try_reserve_exact(target).is_err() {
                *SCENE_INFO.0.get() = SceneInfo {
                    status: GCOL_STATUS_OOM,
                    ..SceneInfo::zeroed()
                };
                return core::ptr::null_mut();
            }
            buf.resize(target, 0);
            *staged = buf;
            staged.as_mut_ptr()
        }
    }

    /// Validates the staged GCOL v1 blob, updates `SceneInfo`, commits `StaticScene` for the next
    /// `sim_init()`, and unconditionally drops the temporary staging buffer (`0` = `GCOL_STATUS_OK`).
    #[inline(never)]
    #[no_mangle]
    pub extern "C" fn sim_scene_commit(len: u32) -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            let staged = core::mem::take(&mut *STAGED_GCOL.0.get());
            if len == 0 || staged.is_empty() || (len as usize) != staged.len() {
                let mut info = SceneInfo::zeroed();
                info.status = GCOL_STATUS_SIZE_MISMATCH;
                *SCENE_INFO.0.get() = info;
                return GCOL_STATUS_SIZE_MISMATCH;
            }
            // Drop any previously committed StaticScene BEFORE building the new one so
            // consecutive level swaps never peak at `old_scene + new_scene + staged_gcol`.
            *COMMITTED_SCENE.0.get() = None;
            match StaticScene::from_gcol(&staged) {
                Ok(scene) => {
                    *SCENE_INFO.0.get() = scene.info();
                    *COMMITTED_SCENE.0.get() = Some(scene);
                    GCOL_STATUS_OK
                }
                Err(code) => {
                    let mut info = SceneInfo::zeroed();
                    info.status = code;
                    *SCENE_INFO.0.get() = info;
                    code
                }
            }
        }
    }

    /// Clears staged and committed GCOL scenes so the next `sim_init()` reverts to the default 24-box arena.
    #[no_mangle]
    pub extern "C" fn sim_scene_clear() {
        let _guard = lock_sim_host();
        unsafe {
            *STAGED_GCOL.0.get() = Vec::new();
            *COMMITTED_SCENE.0.get() = None;
            *SCENE_INFO.0.get() = SceneInfo::zeroed();
        }
    }

    /// Pointer to the 48-byte `SceneInfo` summary in static `.bss`.
    #[no_mangle]
    pub extern "C" fn sim_scene_info_ptr() -> *const SceneInfo {
        SCENE_INFO.0.get()
    }

    /// Low 32 bits of the active/committed scene hash (`0` on default arena).
    #[no_mangle]
    pub extern "C" fn sim_scene_hash_lo() -> u32 {
        let _guard = lock_sim_host();
        unsafe { (*SCENE_INFO.0.get()).hash_lo }
    }

    /// High 32 bits of the active/committed scene hash (`0` on default arena).
    #[no_mangle]
    pub extern "C" fn sim_scene_hash_hi() -> u32 {
        let _guard = lock_sim_host();
        unsafe { (*SCENE_INFO.0.get()).hash_hi }
    }

    /// Toggles all shapes in `group_id != 0` across Rapier (waking resting sleeping bodies),
    /// acoustic occlusion BVH (`gain_q8`), and navigation flow grids (`epoch` / dirty AABB).
    #[no_mangle]
    pub extern "C" fn sim_scene_group_set(group_id: u32, enabled: u32, gain_q8: u32) {
        if group_id == 0 || group_id > (u16::MAX as u32) {
            return;
        }
        let _guard = lock_sim_host();
        unsafe {
            let Some(sim) = (*WORLD_SIM.0.get()).as_mut() else {
                return;
            };
            let nav_changed = sim.physics.set_static_group_enabled(
                group_id as u16,
                enabled != 0,
                gain_q8.min(255) as u8,
            );
            sim.acoustics.mark_all_dirty();
            if nav_changed {
                if let Some(nav) = sim.nav.as_mut() {
                    nav.on_group_set(sim.physics.static_scene_mut());
                    if let Some(ai) = sim.ai.as_mut() {
                        ai.on_nav_grid_changed(nav.grid.grid_hash);
                    }
                }
            }
            *SCENE_INFO.0.get() = sim.physics.static_scene().info();
            sync_nav_telemetry_unlocked();
        }
    }

    // ============================================================================
    // Flow-Field Navigation & Crowd Avoidance Exports (`sim_nav_*`)
    // ============================================================================

    #[inline(never)]
    #[no_mangle]
    pub extern "C" fn sim_nav_configure(
        origin_x: f32,
        origin_z: f32,
        cell_m: f32,
        w: u32,
        h: u32,
    ) -> u32 {
        if w > (u16::MAX as u32) || h > (u16::MAX as u32) {
            return 1;
        }
        let desc = NavGridDesc {
            origin: [origin_x, origin_z],
            cell_m,
            w: w as u16,
            h: h as u16,
            y_lo: 0.05,
            y_hi: 2.2,
            inflate_m: crate::nav::grid::NAV_DEFAULT_INFLATE_M,
            flags_mask: crate::nav::grid::NAV_MASK_DEFAULT,
        };
        if !desc.is_valid() {
            return 1;
        }
        let _guard = lock_sim_host();
        unsafe {
            let cmd = NavCommand::Configure(desc);
            if let Some(sim) = (*WORLD_SIM.0.get()).as_mut() {
                let WorldSimulation { physics, nav, .. } = sim.as_mut();
                if nav.is_none() {
                    let mut nw = crate::nav::NavWorld::boxed_new();
                    nw.apply_command(cmd, physics.static_scene_mut(), &*AOSOA_WORLD.0.get());
                    *nav = Some(nw);
                } else if let Some(nw) = nav.as_mut() {
                    nw.apply_command(cmd, physics.static_scene_mut(), &*AOSOA_WORLD.0.get());
                }
                sync_nav_telemetry_unlocked();
                0
            } else if (*PENDING_NAV_QUEUE.0.get()).push(cmd) {
                0
            } else {
                1
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn sim_nav_set_goal(slot: u32, x: f32, z: f32, flags: u32) -> u32 {
        if (slot as usize) >= NAV_MAX_SLOTS || !x.is_finite() || !z.is_finite() {
            return 1;
        }
        let _guard = lock_sim_host();
        unsafe {
            let cmd = NavCommand::SetGoal {
                slot: slot as u8,
                x,
                z,
                flags,
            };
            if let Some(sim) = (*WORLD_SIM.0.get()).as_mut() {
                sim.ensure_nav();
                let WorldSimulation { physics, nav, .. } = sim.as_mut();
                if let Some(nw) = nav.as_mut() {
                    nw.apply_command(cmd, physics.static_scene_mut(), &*AOSOA_WORLD.0.get());
                }
                sync_nav_telemetry_unlocked();
                0
            } else if (*PENDING_NAV_QUEUE.0.get()).push(cmd) {
                0
            } else {
                1
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn sim_nav_goal_add(slot: u32, x: f32, z: f32) -> u32 {
        if (slot as usize) >= NAV_MAX_SLOTS || !x.is_finite() || !z.is_finite() {
            return 1;
        }
        let _guard = lock_sim_host();
        unsafe {
            let cmd = NavCommand::GoalAdd {
                slot: slot as u8,
                x,
                z,
            };
            if let Some(sim) = (*WORLD_SIM.0.get()).as_mut() {
                sim.ensure_nav();
                let WorldSimulation { physics, nav, .. } = sim.as_mut();
                if let Some(nw) = nav.as_mut() {
                    nw.apply_command(cmd, physics.static_scene_mut(), &*AOSOA_WORLD.0.get());
                }
                sync_nav_telemetry_unlocked();
                0
            } else if (*PENDING_NAV_QUEUE.0.get()).push(cmd) {
                0
            } else {
                1
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn sim_nav_release(slot: u32) {
        if (slot as usize) >= NAV_MAX_SLOTS {
            return;
        }
        let _guard = lock_sim_host();
        unsafe {
            let cmd = NavCommand::Release { slot: slot as u8 };
            if let Some(sim) = (*WORLD_SIM.0.get()).as_mut() {
                let WorldSimulation { physics, nav, .. } = sim.as_mut();
                if let Some(nw) = nav.as_mut() {
                    nw.apply_command(cmd, physics.static_scene_mut(), &*AOSOA_WORLD.0.get());
                }
                sync_nav_telemetry_unlocked();
            } else {
                (*PENDING_NAV_QUEUE.0.get()).push(cmd);
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn sim_nav_assign(first_entity: u32, count: u32, slot: u32, speed_q: u32) {
        if (slot as usize) >= NAV_MAX_SLOTS || count == 0 {
            return;
        }
        let speed = (speed_q.min(255) as f32) * 0.1;
        let _guard = lock_sim_host();
        unsafe {
            if let Some(sim) = (*WORLD_SIM.0.get()).as_mut() {
                let end = first_entity.saturating_add(count);
                {
                    let nw = sim.ensure_nav();
                    for eid in first_entity..end {
                        nw.assign_entity(eid, slot as u8, speed);
                    }
                }
                if let Some(ai) = sim.ai.as_mut() {
                    for eid in first_entity..(end.min(WORLD_MAX_ENTITIES as u32)) {
                        ai.hot.set_nav_slot(eid as usize, Some(slot as u8));
                    }
                }
                sync_nav_telemetry_unlocked();
            } else {
                let cap = count.min(32);
                for i in 0..cap {
                    (*PENDING_NAV_QUEUE.0.get()).push(NavCommand::Assign {
                        entity_id: first_entity + i,
                        slot: slot as u8,
                        speed,
                    });
                }
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn sim_nav_assign_bucket(bucket_id: u32, slot: u32, speed: f32) {
        if bucket_id >= 32 || (slot as usize) >= NAV_MAX_SLOTS || !speed.is_finite() {
            return;
        }
        let _guard = lock_sim_host();
        unsafe {
            let cmd = NavCommand::AssignBucket {
                bucket_id: bucket_id as u8,
                slot: slot as u8,
                speed,
            };
            if let Some(sim) = (*WORLD_SIM.0.get()).as_mut() {
                sim.ensure_nav();
                let aosoa = &*AOSOA_WORLD.0.get();
                let WorldSimulation {
                    physics, nav, ai, ..
                } = sim.as_mut();
                if let Some(nw) = nav.as_mut() {
                    nw.apply_command(cmd, physics.static_scene_mut(), aosoa);
                }
                if let Some(ai_world) = ai.as_mut() {
                    let s_opt = Some(slot as u8);
                    aosoa.mask_active.for_each_entity(|eid| {
                        let idx = eid as usize;
                        if idx < WORLD_MAX_ENTITIES && aosoa.entity_bucket[idx] == bucket_id as u8 {
                            ai_world.hot.set_nav_slot(idx, s_opt);
                        }
                    });
                }
                sync_nav_telemetry_unlocked();
            } else {
                (*PENDING_NAV_QUEUE.0.get()).push(cmd);
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn sim_nav_stamp_circle(id: u32, x: f32, z: f32, r: f32, cost: u32) {
        let _guard = lock_sim_host();
        unsafe {
            let cmd = NavCommand::StampCircle {
                stamp_id: id,
                x,
                z,
                radius: r,
                cost: cost.min(NAV_WALL as u32) as u8,
            };
            if let Some(sim) = (*WORLD_SIM.0.get()).as_mut() {
                sim.ensure_nav();
                let WorldSimulation {
                    physics, nav, ai, ..
                } = sim.as_mut();
                if let Some(nw) = nav.as_mut() {
                    nw.apply_command(cmd, physics.static_scene_mut(), &*AOSOA_WORLD.0.get());
                    if let Some(ai_world) = ai.as_mut() {
                        ai_world.on_nav_grid_changed(nw.grid.grid_hash);
                    }
                }
                sync_nav_telemetry_unlocked();
            } else {
                (*PENDING_NAV_QUEUE.0.get()).push(cmd);
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn sim_nav_unstamp(id: u32) {
        let _guard = lock_sim_host();
        unsafe {
            let cmd = NavCommand::Unstamp { stamp_id: id };
            if let Some(sim) = (*WORLD_SIM.0.get()).as_mut() {
                let WorldSimulation { physics, nav, .. } = sim.as_mut();
                if let Some(nw) = nav.as_mut() {
                    nw.apply_command(cmd, physics.static_scene_mut(), &*AOSOA_WORLD.0.get());
                }
                sync_nav_telemetry_unlocked();
            } else {
                (*PENDING_NAV_QUEUE.0.get()).push(cmd);
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn sim_nav_set_avoidance(near_radius: f32, max_agents: u32, flags: u32) {
        let _guard = lock_sim_host();
        unsafe {
            let focus = (*WORLD_SIM.0.get())
                .as_ref()
                .map(|s| {
                    if s.physics.static_scene().ground_axes()[1] == 1 {
                        [s.camera.curr_pos.x, s.camera.curr_pos.y]
                    } else {
                        [s.camera.curr_pos.x, s.camera.curr_pos.z]
                    }
                })
                .unwrap_or([0.0, 0.0]);
            let cmd = NavCommand::SetAvoidance {
                enabled: flags != 0 && max_agents != 0,
                focus_x: focus[0],
                focus_z: focus[1],
                radius: near_radius,
                max_near: max_agents,
            };
            if let Some(sim) = (*WORLD_SIM.0.get()).as_mut() {
                sim.ensure_nav();
                let WorldSimulation { physics, nav, .. } = sim.as_mut();
                if let Some(nw) = nav.as_mut() {
                    nw.apply_command(cmd, physics.static_scene_mut(), &*AOSOA_WORLD.0.get());
                }
                sync_nav_telemetry_unlocked();
            } else {
                (*PENDING_NAV_QUEUE.0.get()).push(cmd);
            }
        }
    }

    #[no_mangle]
    pub extern "C" fn sim_nav_info_ptr() -> *const NavInfo {
        let _guard = lock_sim_host();
        unsafe {
            if (*NAV_INFO.0.get()).magic != NAV_INFO_MAGIC {
                sync_nav_telemetry_unlocked();
            }
        }
        NAV_INFO.0.get()
    }

    #[no_mangle]
    pub extern "C" fn sim_nav_stats_ptr() -> *const NavStats {
        let _guard = lock_sim_host();
        unsafe {
            sync_nav_telemetry_unlocked();
        }
        NAV_STATS.0.get()
    }

    #[no_mangle]
    pub extern "C" fn sim_nav_debug_layer_ptr(slot: u32, layer: u32) -> *const u8 {
        let _guard = lock_sim_host();
        unsafe {
            if let Some(sim) = (*WORLD_SIM.0.get()).as_mut() {
                if let Some(nav) = sim.nav.as_mut() {
                    return nav.debug_layer_ptr(slot as usize, layer);
                }
            }
        }
        core::ptr::null()
    }

    /// Samples navigation direction `[dx, dz]` for world `(x, z)` into caller-provided `out[0..2]`.
    #[allow(clippy::not_unsafe_ptr_arg_deref)]
    #[no_mangle]
    pub extern "C" fn sim_nav_sample(slot: u32, x: f32, z: f32, out: *mut f32) -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            if !out.is_null() && !validate_wasm_ptr(out as *const u8, 8, 4) {
                note_invalid_ffi_unlocked();
                return NAV_SAMPLE_UNREACHED;
            }
            let (status, dir) = if let Some(sim) = (*WORLD_SIM.0.get()).as_ref() {
                if let Some(nav) = sim.nav.as_ref() {
                    nav.sample_status(slot as usize, x, z)
                } else {
                    (NAV_SAMPLE_UNREACHED, [0.0, 0.0])
                }
            } else {
                (NAV_SAMPLE_UNREACHED, [0.0, 0.0])
            };
            if !out.is_null() {
                let raw = core::slice::from_raw_parts_mut(out as *mut u8, 8);
                let Ok(dst) = bytemuck::checked::try_from_bytes_mut::<[f32; 2]>(raw) else {
                    note_invalid_ffi_unlocked();
                    return NAV_SAMPLE_UNREACHED;
                };
                *dst = dir;
            }
            status
        }
    }

    /// Batch-samples navigation directions for `n` `(x, z)` pairs into caller-provided `out`.
    #[allow(clippy::not_unsafe_ptr_arg_deref)]
    #[no_mangle]
    pub extern "C" fn sim_nav_sample_batch(
        slot: u32,
        xz_in: *const f32,
        n: u32,
        out: *mut f32,
    ) -> u32 {
        if n == 0 {
            return 0;
        }
        let count = (n as usize).min(65_536);
        let bytes = count * 8;
        let _guard = lock_sim_host();
        unsafe {
            if !validate_wasm_ptr(xz_in as *const u8, bytes, 4)
                || !validate_wasm_ptr(out as *const u8, bytes, 4)
            {
                note_invalid_ffi_unlocked();
                return 0;
            }
            let in_addr = xz_in as usize;
            let out_addr = out as usize;
            let non_overlapping = in_addr.saturating_add(bytes) <= out_addr
                || out_addr.saturating_add(bytes) <= in_addr;
            if !non_overlapping {
                note_invalid_ffi_unlocked();
                return 0;
            }
            let in_raw = core::slice::from_raw_parts(xz_in as *const u8, bytes);
            let out_raw = core::slice::from_raw_parts_mut(out as *mut u8, bytes);
            let (Ok(in_pairs), Ok(out_pairs)) = (
                bytemuck::checked::try_cast_slice::<u8, [f32; 2]>(in_raw),
                bytemuck::checked::try_cast_slice_mut::<u8, [f32; 2]>(out_raw),
            ) else {
                note_invalid_ffi_unlocked();
                return 0;
            };
            if let Some(sim) = (*WORLD_SIM.0.get()).as_ref() {
                if let Some(nav) = sim.nav.as_ref() {
                    for (pair, dst) in in_pairs.iter().zip(out_pairs.iter_mut()) {
                        let (_code, dir) = nav.sample_flow(slot as usize, pair[0], pair[1]);
                        *dst = dir;
                    }
                    return count as u32;
                }
            }
            for dst in out_pairs.iter_mut() {
                *dst = [0.0, 0.0];
            }
        }
        0
    }

    // ============================================================================
    // Generic AI Director & Debug-Draw Telemetry Exports (`sim_ai_*`, `sim_debug_draw_ptr`)
    // ============================================================================

    #[no_mangle]
    pub extern "C" fn sim_ai_info_ptr() -> *const AiInfo {
        let _guard = lock_sim_host();
        unsafe {
            sync_ai_telemetry_unlocked();
        }
        AI_INFO.0.get()
    }

    #[no_mangle]
    pub extern "C" fn sim_ai_stats_ptr() -> *const AiStats {
        let _guard = lock_sim_host();
        unsafe {
            sync_ai_telemetry_unlocked();
        }
        AI_STATS.0.get()
    }

    #[no_mangle]
    pub extern "C" fn sim_ai_flight_ptr() -> *const AiFlightRecord {
        let _guard = lock_sim_host();
        unsafe {
            if let Some(sim) = (*WORLD_SIM.0.get()).as_ref() {
                if let Some(ai) = sim.ai.as_ref() {
                    return ai.flight_records().as_ptr();
                }
            }
        }
        core::ptr::null()
    }

    #[no_mangle]
    pub extern "C" fn sim_ai_flight_len() -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            if let Some(sim) = (*WORLD_SIM.0.get()).as_ref() {
                if let Some(ai) = sim.ai.as_ref() {
                    return ai
                        .flight_record_cursor()
                        .min(AI_FLIGHT_RECORD_CAPACITY as u32);
                }
            }
        }
        0
    }

    #[no_mangle]
    pub extern "C" fn sim_debug_draw_ptr() -> *const DebugDrawBuffer {
        let _guard = lock_sim_host();
        unsafe {
            if let Some(sim) = (*WORLD_SIM.0.get()).as_ref() {
                if let Some(dbg) = sim.debug_draw.as_deref() {
                    return dbg as *const DebugDrawBuffer;
                }
            }
        }
        core::ptr::null()
    }

    // ============================================================================
    // Wave 2 Physics Queries, KCC State, Tiled Nav, Heap & Occlusion Exports
    // ============================================================================

    /// Pointer to `.bss`-resident [`PhysicsQueryBuffer`] (`49,216 B`, `FEATURE_PHYSICS_QUERY`).
    #[no_mangle]
    pub extern "C" fn sim_physics_query_ptr() -> *mut PhysicsQueryBuffer {
        let _guard = lock_sim_host();
        unsafe {
            let buf = &mut *PHYSICS_QUERY_BUFFER.0.get();
            if buf.header.magic != PHYSICS_QUERY_MAGIC {
                buf.header.magic = PHYSICS_QUERY_MAGIC;
                buf.header.abi_version = GERRY_ABI_VERSION;
                buf.header.req_cap = PHYSICS_QUERY_REQ_CAP as u32;
                buf.header.hit_cap = PHYSICS_QUERY_HIT_CAP as u32;
            }
        }
        PHYSICS_QUERY_BUFFER.0.get()
    }

    /// Executes `count` batched spatial queries in [`PhysicsQueryBuffer`] with zero heap allocs.
    #[no_mangle]
    pub extern "C" fn sim_physics_query_exec(count: u32) -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            let Some(sim) = (*WORLD_SIM.0.get()).as_mut() else {
                return 0;
            };
            let buf = &mut *PHYSICS_QUERY_BUFFER.0.get();
            if buf.header.magic != PHYSICS_QUERY_MAGIC
                || buf.header.abi_version != GERRY_ABI_VERSION
            {
                note_invalid_ffi_unlocked();
                buf.header.hit_count = 0;
                return 0;
            }
            buf.header.req_count = count.min(PHYSICS_QUERY_REQ_CAP as u32);
            sim.physics.execute_physics_queries(
                buf,
                sim.entities.as_deref(),
                sim.hierarchy.as_deref(),
                &mut *FRAME_ARENA.0.get(),
                sim.tick_count,
            )
        }
    }

    /// Single-shot zero-alloc raycast writing the 64-byte `PhysicsQueryHit` to `out_ptr`
    /// (or `sim_scratch_ptr()` when null). Returns `1` on hit, `0` on miss.
    #[allow(clippy::not_unsafe_ptr_arg_deref, clippy::too_many_arguments)]
    #[no_mangle]
    pub extern "C" fn sim_physics_raycast(
        ox: f32,
        oy: f32,
        oz: f32,
        dx: f32,
        dy: f32,
        dz: f32,
        max_toi: f32,
        flags: u32,
        groups_u32: u32,
        exclude_entity: u32,
        out_ptr: *mut f32,
    ) -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            const HIT_WORDS: usize = gerry_abi::PhysicsQueryHit::SIZE / 4;
            if !out_ptr.is_null()
                && !validate_wasm_ptr(out_ptr as *const u8, gerry_abi::PhysicsQueryHit::SIZE, 4)
            {
                note_invalid_ffi_unlocked();
                return 0;
            }
            let Some(sim) = (*WORLD_SIM.0.get()).as_mut() else {
                return 0;
            };
            let Some(hit) = sim.physics.raycast_single(
                [ox, oy, oz],
                [dx, dy, dz],
                max_toi,
                flags,
                groups_u32,
                exclude_entity,
                sim.entities.as_deref(),
                sim.hierarchy.as_deref(),
            ) else {
                return 0;
            };
            let words = bytemuck::bytes_of(&hit);
            if out_ptr.is_null() {
                let scratch_bytes = core::slice::from_raw_parts_mut(
                    core::ptr::addr_of_mut!((*SIM_SCRATCH.0.get()).0) as *mut u8,
                    HIT_WORDS * 4,
                );
                scratch_bytes.copy_from_slice(words);
                return 1;
            }
            let raw = core::slice::from_raw_parts_mut(out_ptr as *mut u8, HIT_WORDS * 4);
            let Ok(dst) = bytemuck::checked::try_from_bytes_mut::<[u32; HIT_WORDS]>(raw) else {
                note_invalid_ffi_unlocked();
                return 0;
            };
            let Ok(src) = bytemuck::checked::try_from_bytes::<[u32; HIT_WORDS]>(words) else {
                return 0;
            };
            *dst = *src;
            1
        }
    }

    /// Writes `[pos_x, pos_y, pos_z, trans_x, trans_y, trans_z, grounded, sliding]` (`8 * f32`)
    /// for character controller bound to `entity_handle` into `out_ptr` (or `sim_scratch_ptr()`).
    #[allow(clippy::not_unsafe_ptr_arg_deref)]
    #[no_mangle]
    pub extern "C" fn sim_char_state(entity_handle: u32, out_ptr: *mut f32) -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            if !out_ptr.is_null() && !validate_wasm_ptr(out_ptr as *const u8, 8 * 4, 4) {
                note_invalid_ffi_unlocked();
                return 0;
            }
            let Some(sim) = (*WORLD_SIM.0.get()).as_ref() else {
                return 0;
            };
            let Some(reg) = sim.entities.as_ref() else {
                return 0;
            };
            let Some(slot) = reg
                .index_of_live(entity_handle)
                .and_then(|idx| reg.body_slot(idx))
            else {
                return 0;
            };
            let Some((pos, trans, grounded, sliding)) = sim.physics.char_state(slot) else {
                return 0;
            };
            let vals = [
                pos[0],
                pos[1],
                pos[2],
                trans[0],
                trans[1],
                trans[2],
                if grounded { 1.0 } else { 0.0 },
                if sliding { 1.0 } else { 0.0 },
            ];
            if out_ptr.is_null() {
                (&mut (*SIM_SCRATCH.0.get()).0)[..8].copy_from_slice(&vals);
                return 1;
            }
            let raw = core::slice::from_raw_parts_mut(out_ptr as *mut u8, 8 * 4);
            let Ok(dst) = bytemuck::checked::try_from_bytes_mut::<[f32; 8]>(raw) else {
                note_invalid_ffi_unlocked();
                return 0;
            };
            *dst = vals;
            1
        }
    }

    /// O(1) topological reachability query (`1` = connected, `0` = disconnected/wall/missing nav).
    #[no_mangle]
    pub extern "C" fn sim_nav_are_connected(x0: f32, z0: f32, x1: f32, z1: f32) -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            let Some(sim) = (*WORLD_SIM.0.get()).as_mut() else {
                return 0;
            };
            let Some(nav) = sim.nav.as_mut() else {
                return 0;
            };
            if !nav.tiled_enabled
                || nav.tiles.sector_count == 0
                || nav.tiles.seen_grid_hash != nav.grid.grid_hash
            {
                nav.sync_tiles();
            }
            u32::from(nav.are_points_connected(x0, z0, x1, z1))
        }
    }

    /// Samples hierarchical on-demand flow tile `(goal_id, gx, gz)` at agent `(ax, az)`.
    /// Writes `[dx, dz]` into `out` (or `sim_scratch_ptr()`), returns `NAV_SAMPLE_*` status code.
    #[allow(clippy::not_unsafe_ptr_arg_deref)]
    #[no_mangle]
    pub extern "C" fn sim_nav_sample_tiled(
        goal_id: u32,
        gx: f32,
        gz: f32,
        ax: f32,
        az: f32,
        out: *mut f32,
    ) -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            if !out.is_null() && !validate_wasm_ptr(out as *const u8, 8, 4) {
                note_invalid_ffi_unlocked();
                return NAV_SAMPLE_UNREACHED;
            }
            let (status, dir) = if let Some(sim) = (*WORLD_SIM.0.get()).as_mut() {
                if let Some(nav) = sim.nav.as_mut() {
                    if let Some(key) = GoalKey::from_world(goal_id as u64, gx, gz, &nav.grid) {
                        let (code, dir) = nav.sample_cached_goal_flow(key, ax, az);
                        let st = if code < 8 {
                            NAV_SAMPLE_DIR
                        } else if code == NAV_AT_GOAL {
                            NAV_SAMPLE_AT_GOAL
                        } else if code == NAV_WALL {
                            NAV_SAMPLE_WALL
                        } else {
                            NAV_SAMPLE_UNREACHED
                        };
                        (st, dir)
                    } else {
                        (NAV_SAMPLE_UNREACHED, [0.0, 0.0])
                    }
                } else {
                    (NAV_SAMPLE_UNREACHED, [0.0, 0.0])
                }
            } else {
                (NAV_SAMPLE_UNREACHED, [0.0, 0.0])
            };
            if out.is_null() {
                (&mut (*SIM_SCRATCH.0.get()).0)[..2].copy_from_slice(&dir);
                return status;
            }
            let raw = core::slice::from_raw_parts_mut(out as *mut u8, 8);
            let Ok(dst) = bytemuck::checked::try_from_bytes_mut::<[f32; 2]>(raw) else {
                note_invalid_ffi_unlocked();
                return NAV_SAMPLE_UNREACHED;
            };
            *dst = dir;
            status
        }
    }

    /// Returns estimated dynamic heap bytes currently held by simulation subsystems & staging.
    #[no_mangle]
    pub extern "C" fn sim_heap_used_bytes() -> u32 {
        let _guard = lock_sim_host();
        unsafe { heap_used_bytes_unlocked() }
    }

    /// Reads the latest 5-ray BVH acoustic occlusion factor (`0.0..=1.0`) for `voice_token_or_id`.
    #[no_mangle]
    pub extern "C" fn sim_voice_occlusion(voice_token_or_id: u32) -> f32 {
        let _guard = lock_sim_host();
        unsafe {
            (*WORLD_SIM.0.get()).as_ref().map_or(0.0, |s| {
                s.acoustics.occlusion_for_token_or_id(voice_token_or_id)
            })
        }
    }

    // ============================================================================
    // `gerry-polish` Zero-Glue Wasm Exports (Never Reachable from `relaxed-simd`)
    // ============================================================================

    /// Returns a read-only native pointer to the `.bss` [`PolishSnapshot`] (for integration tests).
    #[doc(hidden)]
    pub fn polish_snapshot_host_ptr() -> *const PolishSnapshot {
        polish_snapshot_ptr()
    }

    /// Returns a read-only native pointer to the `.bss` [`PolishCmdRingBuffer`] (for integration tests).
    #[doc(hidden)]
    pub fn polish_cmd_ring_host_ptr() -> *const PolishCmdRingBuffer {
        polish_cmd_ring_ptr()
    }

    /// Pointer to the 512-byte `.bss` [`PolishSnapshot`] (`FEATURE_POLISH`).
    /// On `wasm32`, this returns the 32-bit linear-memory byte offset directly without truncating on 64-bit native hosts.
    #[no_mangle]
    pub extern "C" fn polish_snapshot_ptr() -> *const PolishSnapshot {
        let _guard = lock_sim_host();
        unsafe {
            let snap = &mut *POLISH_SNAPSHOT.0.get();
            if snap.magic != POLISH_MAGIC {
                *snap = PolishSnapshot::initial();
                snap.bucket_lod_tier.fill(255);
            }
            POLISH_SNAPSHOT.0.get()
        }
    }

    /// Pointer to the 2,064-byte `.bss` [`PolishCmdRingBuffer`] (`FEATURE_POLISH_CMD_RING`).
    #[no_mangle]
    pub extern "C" fn polish_cmd_ring_ptr() -> *mut PolishCmdRingBuffer {
        let _guard = lock_sim_host();
        unsafe {
            let ring = &mut *POLISH_CMD_RING.0.get();
            if ring.header.magic != POLISH_CMD_RING_MAGIC {
                ring.header = PolishCmdRingHeader::initial();
            }
            POLISH_CMD_RING.0.get()
        }
    }

    /// Advances boot progression phase/basis-points monotonically and optionally drops the loading curtain.
    #[no_mangle]
    pub extern "C" fn polish_boot_advance(
        phase: u32,
        progress_bps: u32,
        curtain_dropped: u32,
    ) -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            if let Some(sim) = (*WORLD_SIM.0.get()).as_mut() {
                let had_polish = sim.polish.is_some();
                let pw = sim.ensure_polish();
                if let Some(bp) = BootPhase::from_u32(phase) {
                    pw.boot_dag.advance_milestone(bp, progress_bps.min(10_000));
                }
                if curtain_dropped != 0 {
                    pw.mark_curtain_dropped();
                }
                let bps = pw.boot_dag.boot_progress_bps();
                sync_polish_snapshot_unlocked();
                if !had_polish {
                    sync_feature_table_unlocked();
                }
                return bps;
            }
            let snap = &mut *POLISH_SNAPSHOT.0.get();
            if snap.magic != POLISH_MAGIC {
                *snap = PolishSnapshot::initial();
                snap.bucket_lod_tier.fill(255);
            }
            if let Some(bp) = BootPhase::from_u32(phase) {
                if bp.as_u32() > snap.boot_phase {
                    snap.boot_phase = bp.as_u32();
                }
                let clamped = progress_bps.min(10_000);
                if clamped > snap.boot_progress_bps {
                    snap.boot_progress_bps = clamped;
                }
                if snap.boot_phase == POLISH_BOOT_PHASE_READY {
                    snap.boot_progress_bps = 10_000;
                }
            }
            if curtain_dropped != 0 {
                snap.flags |= POLISH_SNAPSHOT_FLAG_CURTAIN_DROPPED;
                snap.hitch_count = 0;
            }
            snap.boot_progress_bps
        }
    }

    /// Records `count` pipeline compilation events for `stage` (`0..=4`).
    #[no_mangle]
    pub extern "C" fn polish_record_compile_stage(stage: u32, count: u32) -> u32 {
        let Some(cs) = CompileStage::from_u32(stage) else {
            return 0;
        };
        let _guard = lock_sim_host();
        unsafe {
            if let Some(sim) = (*WORLD_SIM.0.get()).as_mut() {
                let had_polish = sim.polish.is_some();
                let pw = sim.ensure_polish();
                let _ = pw.compile_monitor.record(cs, count);
                let total = pw.compile_monitor.count(cs);
                sync_polish_snapshot_unlocked();
                if !had_polish {
                    sync_feature_table_unlocked();
                }
                return total;
            }
            let snap = &mut *POLISH_SNAPSHOT.0.get();
            if snap.magic != POLISH_MAGIC {
                *snap = PolishSnapshot::initial();
                snap.bucket_lod_tier.fill(255);
            }
            let field = match cs {
                CompileStage::Canvas2d => &mut snap.compile_canvas_2d,
                CompileStage::MeshLoad => &mut snap.compile_mesh_load,
                CompileStage::SurfaceAdd => &mut snap.compile_surface_add,
                CompileStage::RuntimeDrawMiss => &mut snap.compile_draw_miss,
                CompileStage::AsyncSpec => &mut snap.compile_async_spec,
            };
            *field = field.saturating_add(count);
            *field
        }
    }

    /// Records frame/sim/GPU timings into the rolling 256-frame telemetry ring and steps the governor.
    #[no_mangle]
    pub extern "C" fn polish_record_frame_timing(frame_us: u32, sim_us: u32, gpu_us: u32) -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            let Some(sim) = (*WORLD_SIM.0.get()).as_mut() else {
                return 0;
            };
            let had_polish = sim.polish.is_some();
            let pw = sim.ensure_polish();
            let changed = pw.record_frame_timing(frame_us, sim_us, gpu_us);
            sync_polish_snapshot_unlocked();
            if !had_polish {
                sync_feature_table_unlocked();
            }
            u32::from(changed)
        }
    }

    /// Configures `2Q-SIEVE!` streaming residency VRAM budget and upload concurrency.
    #[no_mangle]
    pub extern "C" fn polish_residency_configure(
        vram_budget_kib: u32,
        is_mobile: u32,
        max_in_flight: u32,
    ) -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            let Some(sim) = (*WORLD_SIM.0.get()).as_mut() else {
                return 0;
            };
            let had_polish = sim.polish.is_some();
            let pw = sim.ensure_polish();
            if vram_budget_kib > 0 {
                pw.residency
                    .set_vram_budget_bytes((vram_budget_kib as u64).saturating_mul(1024));
            }
            pw.residency.set_mobile(is_mobile != 0);
            if max_in_flight > 0 {
                pw.residency.set_max_in_flight_uploads(max_in_flight);
            }
            let budget_kib = (pw.residency.vram_budget_bytes() / 1024).min(u32::MAX as u64) as u32;
            sync_polish_snapshot_unlocked();
            if !had_polish {
                sync_feature_table_unlocked();
            }
            budget_kib
        }
    }

    /// Touches an asset in the residency planner and optionally flushes frame commands into `POLISH_CMD_RING`.
    #[no_mangle]
    pub extern "C" fn polish_residency_touch_and_plan(
        asset_id: u32,
        est_bytes: u32,
        flags: u16,
        target_tier: u8,
        priority_q16: u32,
        flush_frame: u32,
    ) -> u32 {
        let _guard = lock_sim_host();
        unsafe {
            let Some(sim) = (*WORLD_SIM.0.get()).as_mut() else {
                return 0;
            };
            let had_polish = sim.polish.is_some();
            let pw = sim.ensure_polish();
            if est_bytes > 0 || flush_frame == 0 {
                let _ = pw.residency.touch(
                    asset_id,
                    est_bytes,
                    target_tier.min(2),
                    flags,
                    priority_q16,
                );
            }
            let mut written = 0u32;
            if flush_frame != 0 {
                let _ = pw.residency.step_frame();
                let ring = &mut *POLISH_CMD_RING.0.get();
                *ring = PolishCmdRingBuffer::zeroed();
                ring.header = PolishCmdRingHeader::initial();
                let mut tmp = [ResidencyCommand::ZEROED; POLISH_MAX_RESIDENCY_CMDS];
                let count = pw.residency.drain_commands(&mut tmp);
                for i in 0..count {
                    let c = tmp[i];
                    ring.cmds[i] = PolishResidencyCmd {
                        asset_id: c.asset_id,
                        op: c.op as u8,
                        target_tier: c.target_tier,
                        flags: c.flags,
                        est_bytes: c.est_bytes,
                        priority_q16: c.priority_q16,
                    };
                }
                ring.header.count = count as u32;
                written = count as u32;
            }
            sync_polish_snapshot_unlocked();
            if !had_polish {
                sync_feature_table_unlocked();
            }
            written
        }
    }

    /// Marks an in-flight residency upload completed (`ok != 0`) or cancelled (`ok == 0`).
    #[no_mangle]
    pub extern "C" fn polish_residency_complete(
        asset_id: u32,
        actual_bytes: u32,
        target_tier: u8,
        flags: u16,
        ok: u32,
    ) -> u32 {
        let _ = (target_tier, flags);
        let _guard = lock_sim_host();
        unsafe {
            let Some(sim) = (*WORLD_SIM.0.get()).as_mut() else {
                return 0;
            };
            let had_polish = sim.polish.is_some();
            let pw = sim.ensure_polish();
            let done = if ok != 0 {
                let actual = if actual_bytes > 0 {
                    Some(actual_bytes)
                } else {
                    None
                };
                pw.residency.complete_upload(asset_id, actual)
            } else {
                pw.residency.cancel_upload(asset_id)
            };
            sync_polish_snapshot_unlocked();
            if !had_polish {
                sync_feature_table_unlocked();
            }
            u32::from(done)
        }
    }

    // ============================================================================
    // Unit & Empirical Invariant Verification Suite (`cargo test -p gerry-sim`)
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
        use gerry_abi::{
            ACTION_MOVE_FORWARD, ACTION_PRIMARY_FIRE, AUDIO_OP_PLAY_VOICE,
            AUDIO_TRANSFER_BATCH_CAPACITY, INPUT_FIXED_SCALE, RENDER_FRAME_MAGIC,
            STATIC_SCENE_BOX_COUNT,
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
            AoSoAWorld::boxed_initialized()
        }

        fn new_test_arena() -> Box<FrameBumpArena> {
            FrameBumpArena::boxed_zeroed()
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
            // Reset global slot to None, stage first-frame input, then call sim_step_frame directly.
            unsafe {
                let _l = lock_sim_host();
                drop((*WORLD_SIM.0.get()).take());
                *INPUT_FRAME.0.get() = InputFrameState::zeroed();
                let inp = &mut *INPUT_FRAME.0.get();
                inp.buttons_pressed_latch = 1u64 << ACTION_PRIMARY_FIRE;
                inp.mouse_dx_accum = (10.0 * INPUT_FIXED_SCALE) as i32;
            }
            // P2-4: Static collider count must report 0 prior to initialization.
            assert_eq!(sim_static_collider_count(), 0);

            let pkts = sim_step_frame(1.0 / 60.0);
            assert_eq!(sim_static_collider_count(), STATIC_SCENE_BOX_COUNT as u32);
            assert_eq!(sim_total_entity_count(), STRESS_TOTAL_ENTITIES);
            assert!(sim_visible_instance_count() > 1_000);

            // P1-2: Auto-init MUST preserve all 24 seeded persistent PLAY_VOICE beacons AND staged
            // primary-fire input, and P2-6 requires listener pose packets before projectile fire!
            let outbox = unsafe { &*AUDIO_OUTBOX.0.get() };
            let slice = &outbox[0..(pkts as usize)];
            let seeded_beacons = slice
                .iter()
                .filter(|p| p.opcode == AUDIO_OP_PLAY_VOICE && p.voice_id < 24)
                .count();
            assert_eq!(
                seeded_beacons, 24,
                "Auto-init sim_step_frame must preserve all 24 seeded PLAY_VOICE beacon packets"
            );
            let proj_fire_idx = slice
                .iter()
                .position(|p| {
                    p.opcode == AUDIO_OP_PLAY_VOICE
                        && p.asset_or_tick == crate::acoustics::SFX_ASSET_PROJECTILE_FIRE
                })
                .expect("Auto-init sim_step_frame must preserve staged ACTION_PRIMARY_FIRE input");
            let listener_pos_idx = slice
                .iter()
                .position(|p| p.opcode == gerry_abi::AUDIO_OP_SET_LISTENER_POS)
                .expect("Expected SET_LISTENER_POS in auto-init frame");
            let listener_rot_idx = slice
                .iter()
                .position(|p| p.opcode == gerry_abi::AUDIO_OP_SET_LISTENER_ROT)
                .expect("Expected SET_LISTENER_ROT in auto-init frame");
            assert!(
                listener_pos_idx < proj_fire_idx && listener_rot_idx < proj_fire_idx,
                "SET_LISTENER_POS/ROT must precede projectile PLAY_VOICE"
            );

            // Repeated sim_init must drop prior world cleanly and report accurate Frame-0 awake count
            sim_init();
            assert_eq!(sim_tick_count(), 0);
            assert_eq!(sim_awake_body_count(), INITIAL_AWAKE_DYNAMIC_COUNT);
            assert_eq!(sim_static_collider_count(), STATIC_SCENE_BOX_COUNT as u32);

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

            // Step one more tick (`T+1`): `just_slept` MUST pin `prev == curr` so settled sleeping
            // bodies never permanently jitter-oscillate at 60 Hz under 120Hz+ `alpha` interpolation!
            physics.step_and_sync_awake(1.0 / 60.0, &mut world);
            let chunk = idx >> 2;
            let lane = idx & 3;
            assert_eq!(
                world.transforms[chunk].prev_px[lane],
                world.bounds[chunk].curr_px[lane]
            );
            assert_eq!(
                world.transforms[chunk].prev_py[lane],
                world.bounds[chunk].curr_py[lane]
            );
            assert_eq!(
                world.transforms[chunk].prev_pz[lane],
                world.bounds[chunk].curr_pz[lane]
            );
            assert_eq!(
                world.transforms[chunk].prev_qx[lane],
                world.transforms[chunk].curr_qx[lane]
            );
            assert_eq!(
                world.transforms[chunk].prev_qy[lane],
                world.transforms[chunk].curr_qy[lane]
            );
            assert_eq!(
                world.transforms[chunk].prev_qz[lane],
                world.transforms[chunk].curr_qz[lane]
            );
            assert_eq!(
                world.transforms[chunk].prev_qw[lane],
                world.transforms[chunk].curr_qw[lane]
            );
        }

        #[cfg(all(feature = "dim2", not(feature = "dim3")))]
        #[test]
        fn rapier2d_sleep_transition_pins_prev_to_curr_and_projectile_parity() {
            let mut world = new_test_world();
            let boxes = build_static_scene_boxes();
            let mut physics = crate::physics::backend_2d::Rapier2DBackend::new();
            physics.init_stress_world(&boxes, &mut world);

            // 1. Projectile parity: 3D default forward aim `-Z` maps to full horizontal XY speed & 0.35 gravity
            let pid = physics.fire_projectile([0.0, 7.5, 28.65], [0.0, -5.7, -43.3], &mut world);
            let (vel2, grav) = physics.test_projectile_velocity_and_gravity(pid as usize);
            assert!(
                vel2[0] > 43.0,
                "2D projectile firing along -Z must retain horizontal XY velocity, got {vel2:?}"
            );
            assert!((grav - 0.35).abs() < 1e-6);
            assert_eq!(world.entity_position(pid)[2], 0.0);

            // 1B. Smooth continuity around yaw == 0 (tiny negative vx along -Z must NOT sign-flip to -X)
            let pid_l =
                physics.fire_projectile([0.0, 7.5, 28.65], [-0.0044, -5.7, -43.3], &mut world);
            let (vel_l, _) = physics.test_projectile_velocity_and_gravity(pid_l as usize);
            assert!(
                vel_l[0] > 43.0,
                "Tiny yaw perturbation around 0 must not flip 2D projectile sign (got {vel_l:?})"
            );
            let pid_xy = physics.fire_projectile([0.0, 7.5, 0.0], [-12.0, 3.0, 0.0], &mut world);
            let (vel_xy, _) = physics.test_projectile_velocity_and_gravity(pid_xy as usize);
            assert!((vel_xy[0] - (-12.0)).abs() < 1e-4 && (vel_xy[1] - 3.0).abs() < 1e-4);

            // 2. Sleep transition & next-tick zero-jitter `prev == curr` pinning
            physics.step_and_sync_awake(1.0 / 60.0, &mut world);
            let entity_id = 64u32;
            let idx = entity_id as usize;
            // Isolated zero-gravity settled pose well clear of the 88x22 awake grid (`y <= 39.4`)
            let settled = [0.25, 150.75];
            assert!(physics.test_put_body_to_sleep_at(entity_id, settled));

            physics.step_and_sync_awake(1.0 / 60.0, &mut world);
            let pos = world.entity_position(entity_id);
            assert!((pos[0] - settled[0]).abs() < 1e-4);
            assert!((pos[1] - settled[1]).abs() < 1e-4);

            physics.step_and_sync_awake(1.0 / 60.0, &mut world);
            let chunk = idx >> 2;
            let lane = idx & 3;
            assert_eq!(
                world.transforms[chunk].prev_px[lane],
                world.bounds[chunk].curr_px[lane]
            );
            assert_eq!(
                world.transforms[chunk].prev_py[lane],
                world.bounds[chunk].curr_py[lane]
            );
            assert_eq!(
                world.transforms[chunk].prev_qz[lane],
                world.transforms[chunk].curr_qz[lane]
            );
            assert_eq!(
                world.transforms[chunk].prev_qw[lane],
                world.transforms[chunk].curr_qw[lane]
            );
        }

        #[cfg(all(feature = "dim2", not(feature = "dim3")))]
        #[test]
        fn rapier2d_initial_spawn_has_zero_pillar_sleeping_or_awake_overlaps() {
            let mut world = new_test_world();
            let boxes = build_static_scene_boxes();
            let mut physics = crate::physics::backend_2d::Rapier2DBackend::new();
            physics.init_stress_world(&boxes, &mut world);

            let awake_start = crate::physics::PROJECTILE_POOL_COUNT;
            let awake_end = awake_start + INITIAL_AWAKE_DYNAMIC_COUNT;
            let mut awake_aabbs = Vec::with_capacity(INITIAL_AWAKE_DYNAMIC_COUNT as usize);

            // Static boxes intersecting the 2D Z = 0 plane
            let static_2d: Vec<_> = boxes
                .iter()
                .enumerate()
                .filter(|(_, sb)| {
                    (sb.center[2] - sb.half_extents[2]) <= 0.0
                        && (sb.center[2] + sb.half_extents[2]) >= 0.0
                })
                .collect();

            for eid in awake_start..awake_end {
                let p = world.entity_position(eid);
                let half = 0.40f32;
                assert!(
                    p[0].abs() < 95.0,
                    "2D awake body {eid} spawned too close to sleeping banks at x={}",
                    p[0]
                );
                for &(bi, sb) in &static_2d {
                    let overlaps = (p[0] - sb.center[0]).abs() < (sb.half_extents[0] + half)
                        && (p[1] - sb.center[1]).abs() < (sb.half_extents[1] + half);
                    assert!(
                        !overlaps,
                        "2D awake body {eid} at {p:?} interpenetrates static box #{bi} (c={:?}, h={:?})",
                        sb.center, sb.half_extents
                    );
                }
                awake_aabbs.push((eid, p, half));
            }

            for i in 0..awake_aabbs.len() {
                let (ea, pa, ha) = awake_aabbs[i];
                for &(eb, pb, hb) in &awake_aabbs[(i + 1)..] {
                    let sum = ha + hb;
                    if (pa[0] - pb[0]).abs() < sum && (pa[1] - pb[1]).abs() < sum {
                        panic!("2D awake bodies {ea} ({pa:?}) and {eb} ({pb:?}) overlap at t=0!");
                    }
                }
            }
        }

        #[cfg(feature = "dim3")]
        #[test]
        fn rapier3d_initial_spawn_has_zero_pillar_chamber_sleeping_or_awake_overlaps() {
            let mut world = new_test_world();
            let boxes = build_static_scene_boxes();
            let mut physics = crate::physics::backend_3d::Rapier3DBackend::new();
            physics.init_stress_world(&boxes, &mut world);

            let awake_start = crate::physics::PROJECTILE_POOL_COUNT;
            let awake_end = awake_start + INITIAL_AWAKE_DYNAMIC_COUNT;
            let mut awake_aabbs = Vec::with_capacity(INITIAL_AWAKE_DYNAMIC_COUNT as usize);

            for eid in awake_start..awake_end {
                let p = world.entity_position(eid);
                let half = if ((eid - awake_start) & 1) == 0 {
                    0.45
                } else {
                    0.42
                };
                // Must stay clear of sleeping target Z-bands (`|z| >= 44.58`)
                assert!(
                    p[2].abs() < 40.0,
                    "Awake body {eid} spawned too close to sleeping bank at z={}",
                    p[2]
                );
                // Zero static box overlaps (floor, 16 pillars, 7 chamber slabs)
                for (bi, sb) in boxes.iter().enumerate() {
                    let overlaps = (p[0] - sb.center[0]).abs() < (sb.half_extents[0] + half)
                        && (p[1] - sb.center[1]).abs() < (sb.half_extents[1] + half)
                        && (p[2] - sb.center[2]).abs() < (sb.half_extents[2] + half);
                    assert!(
                        !overlaps,
                        "Awake body {eid} at {p:?} interpenetrates static box #{bi} (c={:?}, h={:?})",
                        sb.center, sb.half_extents
                    );
                }
                awake_aabbs.push((eid, p, half));
            }

            // Zero awake-vs-awake overlaps
            for i in 0..awake_aabbs.len() {
                let (ea, pa, ha) = awake_aabbs[i];
                for &(eb, pb, hb) in &awake_aabbs[(i + 1)..] {
                    let sum = ha + hb;
                    if (pa[0] - pb[0]).abs() < sum
                        && (pa[1] - pb[1]).abs() < sum
                        && (pa[2] - pb[2]).abs() < sum
                    {
                        panic!("Awake bodies {ea} ({pa:?}) and {eb} ({pb:?}) overlap at t=0!");
                    }
                }
            }
        }

        #[test]
        fn sim_abi_version_and_feature_table_are_valid() {
            let _guard = C_ABI_TEST_LOCK.lock().unwrap();
            assert_eq!(sim_abi_version(), GERRY_ABI_VERSION);
            let ptr = sim_feature_table_ptr();
            assert!(!ptr.is_null());
            assert_eq!((ptr as usize) % 16, 0);
            sim_init();
            let len = sim_feature_table_len();
            assert!(
                (2..=SIM_FEATURE_TABLE_MAX_ENTRIES as u32).contains(&len),
                "expected active feature table length in 2..=16, got {len}"
            );
            let slice = unsafe { core::slice::from_raw_parts(ptr, len as usize) };
            assert!(slice
                .iter()
                .any(|e| e.feature_id == FEATURE_GAME && e.ptr != 0));
            assert!(slice
                .iter()
                .any(|e| e.feature_id == FEATURE_COLLISION && e.ptr != 0));
        }

        #[test]
        fn sim_abi_50k_hybrid_world_culls_and_steps_within_invariants() {
            let _guard = C_ABI_TEST_LOCK.lock().unwrap();
            sim_init();

            let hdr = unsafe { *sim_render_header_ptr() };
            assert_eq!(hdr.magic, RENDER_FRAME_MAGIC);
            assert_eq!(hdr.abi_version, GERRY_ABI_VERSION);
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
            // WITH a sub-frame `< 2 ms` primary-fire click tap latched AND mouse look delta!
            // Mouse look rotation must immediately flush 2 listener packets (`SetListenerPos` + `SetListenerRot`).
            unsafe {
                let inp = &mut *sim_input_ptr();
                inp.buttons_held = 1u64 << ACTION_MOVE_FORWARD;
                inp.buttons_pressed_latch = 1u64 << ACTION_PRIMARY_FIRE;
                inp.mouse_dx_accum = (12.5 * INPUT_FIXED_SCALE) as i32;
            }
            let pkts_even = sim_step_frame(1.0 / 120.0);
            assert_eq!(sim_tick_count(), 0);
            assert_eq!(
                pkts_even, 2,
                "120Hz even frame with camera rotation must emit SetListenerPos + SetListenerRot"
            );
            let outbox_even = unsafe { &*AUDIO_OUTBOX.0.get() };
            assert_eq!(outbox_even[0].opcode, gerry_abi::AUDIO_OP_SET_LISTENER_POS);
            assert_eq!(outbox_even[1].opcode, gerry_abi::AUDIO_OP_SET_LISTENER_ROT);
            // Stationary 0-dt presentation frame with unchanged camera pose must emit 0 packets
            assert_eq!(sim_step_frame(0.0), 0);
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
            // P2-6: Listener pose packets must occupy outbox[0..2] ahead of tick-emitted PLAY_VOICE!
            assert_eq!(outbox[0].opcode, gerry_abi::AUDIO_OP_SET_LISTENER_POS);
            assert_eq!(outbox[1].opcode, gerry_abi::AUDIO_OP_SET_LISTENER_ROT);
            let fired_play_pkt = outbox[2..(pkts_odd as usize)].iter().any(|p| {
                p.opcode == AUDIO_OP_PLAY_VOICE
                    && p.asset_or_tick == crate::acoustics::SFX_ASSET_PROJECTILE_FIRE
            });
            assert!(
                fired_play_pkt,
                "Sub-frame click tap across 120Hz half-tick must emit projectile AUDIO_OP_PLAY_VOICE after listener pose!"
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

            // 5. Behind Outer Monolithic Pillar #0 (`half = 1.6m > 1.45m` aperture, `enclosure_wall = false`):
            // All 5 rays hit the wide standalone pillar, yet it MUST be classified as heavy
            // Obstruction (preserving diffuse room reverb), NOT a sealed concrete enclosure!
            let (c0, s0) = crate::physics::det_cos_sin(0.5 * (core::f32::consts::TAU / 8.0));
            let outer_dir = Vec3::new(c0, 0.0, s0);
            let outer_pillar = probe_5ray_cross_aperture(
                &sim.physics,
                outer_dir * 38.0 + Vec3::new(0.0, 3.0, 0.0),
                outer_dir * 54.0 + Vec3::new(0.0, 3.0, 0.0),
            );
            assert!(
                outer_pillar.obstruction > 0.65,
                "Expected strong direct obstruction behind outer pillar, got {}",
                outer_pillar.obstruction
            );
            assert!(
                outer_pillar.occlusion <= 0.22,
                "Standalone outer pillar must NOT trigger sealed-chamber occlusion (got {})",
                outer_pillar.occlusion
            );
            assert!(
                outer_pillar.reverb_send > 0.28,
                "Standalone outer pillar must preserve diffuse reverb send (got {})",
                outer_pillar.reverb_send
            );

            // 6A. Wall-embedded lateral offset on open LOS: listener at `(22.2, 2.0, -30.0)`
            // looking along clear corridor `(22.2, 2.0, -22.0)` puts `-right` (`x=23.65`) directly
            // inside the West chamber wall `[23.2, 24.0]` -> `toi == 0.0` guard prevents self-hit!
            let wall_embedded = probe_5ray_cross_aperture(
                &sim.physics,
                Vec3::new(22.2, 2.0, -30.0),
                Vec3::new(22.2, 2.0, -22.0),
            );
            assert_eq!(wall_embedded.obstruction, 0.0);
            assert_eq!(wall_embedded.occlusion, 0.0);

            // 6B. Grazing corridor outside West wall `(22.8, 2.0, -30.0) -> (22.8, 2.0, -22.0)`:
            // subtle lateral edge grazing only, zero phantom enclosure occlusion.
            let wall_hug = probe_5ray_cross_aperture(
                &sim.physics,
                Vec3::new(22.8, 2.0, -30.0),
                Vec3::new(22.8, 2.0, -22.0),
            );
            assert!(wall_hug.obstruction <= 0.06);
            assert!(wall_hug.occlusion <= 0.02);

            // 6C. Wall-embedded lateral offset WITH `has_center == true`: listener at `(22.2, 2.0, -24.0)`
            // looking `+Z` at `(22.2, 2.0, 6.0)` is blocked by inner pillar #0 `(22.0, 4.0, 0.0)` while
            // `-right` (`x = 23.65`) starts embedded inside West chamber wall `[23.2, 24.0]` (`toi == 0`).
            // Must remain pillar Obstruction (reverb preserved), NOT sealed-chamber Occlusion!
            let pillar_near_wall = probe_5ray_cross_aperture(
                &sim.physics,
                Vec3::new(22.2, 2.0, -24.0),
                Vec3::new(22.2, 2.0, 6.0),
            );
            assert!(
                pillar_near_wall.obstruction > 0.55,
                "Expected pillar obstruction, got {}",
                pillar_near_wall.obstruction
            );
            assert!(
                pillar_near_wall.occlusion <= 0.22,
                "Embedded lateral wall self-hit with has_center==true must not trigger chamber occlusion (got {})",
                pillar_near_wall.occlusion
            );
            assert!(
                pillar_near_wall.reverb_send > 0.30,
                "Expected preserved reverb send, got {}",
                pillar_near_wall.reverb_send
            );

            // 6D. NaN listener/emitter guard casts 0 rays safely
            let nan_probe = probe_5ray_cross_aperture(
                &sim.physics,
                Vec3::new(f32::NAN, 2.0, 0.0),
                Vec3::new(0.0, 2.0, 10.0),
            );
            assert_eq!(nan_probe.rays_cast, 0);
            assert_eq!(nan_probe.obstruction, 0.0);
            assert_eq!(nan_probe.occlusion, 0.0);

            // 6E. P2-3 Oblique wall-hug regression: listener 0.5 m outside West chamber wall
            // `(22.7, 2.0, -25.0)` looking obliquely (45°) into chamber emitter `(30.0, 2.0, -32.3)`
            // puts `+right` inside the SAME West wall (`toi == 0`) that blocks center (`toi = 0.71m`).
            // Same-leaf lateral hit MUST be retained -> full sealed-chamber occlusion (`> 0.80`)!
            let oblique_wall_hug = probe_5ray_cross_aperture(
                &sim.physics,
                Vec3::new(22.7, 2.0, -25.0),
                Vec3::new(30.0, 2.0, -32.3),
            );
            assert!(
                oblique_wall_hug.occlusion > 0.80,
                "Oblique wall-hug against same chamber slab must retain full occlusion (got {})",
                oblique_wall_hug.occlusion
            );
            assert!(
                oblique_wall_hug.reverb_send < 0.16,
                "Oblique wall-hug against same chamber slab must keep reverb attenuated (got {})",
                oblique_wall_hug.reverb_send
            );
        }

        #[test]
        fn frame_bump_arena_exhaustion_cursor_cap_and_zst_guards() {
            let mut arena = new_test_arena();
            // Requesting more than 256 KiB fails cleanly with `None`
            assert!(arena
                .alloc_slice_fill::<u8>(crate::arena::FRAME_ARENA_BYTES + 1, 0)
                .is_none());
            // ZST `len > isize::MAX` returns `None` immediately for BOTH slice and uninit cursor
            assert!(arena.alloc_slice_fill::<()>(usize::MAX, ()).is_none());
            assert!(arena.alloc_uninit_cursor::<()>(usize::MAX).is_none());
            // Reasonable ZST allocation succeeds in O(1) without consuming arena bytes
            let zst = arena.alloc_slice_fill::<()>(1024, ()).unwrap();
            assert_eq!(zst.len(), 1024);
            assert_eq!(arena.used_bytes(), 0);
            let mut zst_cur = arena.alloc_uninit_cursor::<()>(4).unwrap();
            assert!(zst_cur.push(()));
            assert!(zst_cur.push(()));
            assert_eq!(zst_cur.as_slice().len(), 2);
            assert_eq!(arena.used_bytes(), 0);
            // Zero-length slice succeeds
            assert!(arena.alloc_slice_fill::<u32>(0, 99).unwrap().is_empty());

            // ArenaCursor enforces capacity cleanly (`push` returns `false` on overflow)
            let mut cursor = arena.alloc_uninit_cursor::<u32>(3).unwrap();
            assert!(cursor.push(10));
            assert!(cursor.push(20));
            assert!(cursor.push(30));
            assert!(!cursor.push(40));
            assert_eq!(cursor.as_slice(), &[10, 20, 30]);

            // Exhaust remaining space and confirm next allocation returns `None`
            let rem = arena.capacity_bytes() - arena.used_bytes();
            let _ = arena.alloc_slice_fill::<u8>(rem - 64, 0xAA).unwrap();
            assert!(arena.alloc_slice_fill::<u8>(128, 0).is_none());
        }

        #[test]
        fn hibitset64_for_each_entity_unaligned_range_and_full_remove_cascade() {
            let mut set = HiBitSet64::new();
            set.insert_range(61, 134); // Spans partial word 0, full word 1, partial word 2 & 3
            assert_eq!(set.len(), 134);

            let mut collected = Vec::new();
            set.for_each_entity(|id| collected.push(id));
            let expected: Vec<u32> = (61..195).collect();
            assert_eq!(collected, expected);

            for id in 61..195 {
                assert!(set.remove(id));
            }
            assert!(set.is_empty());
            assert_eq!(set.len(), 0);
            let mut any_left = false;
            set.for_each_entity(|_| any_left = true);
            set.for_each_chunk4(|_, _| any_left = true);
            assert!(
                !any_left,
                "Full remove must cascade all L1/L2 summary bits to 0"
            );
        }

        #[test]
        fn frustum_nan_infinite_far_and_camera_projection_persistence_atomicity() {
            let _guard = C_ABI_TEST_LOCK.lock().unwrap();
            let mut world = new_test_world();
            world.spawn_entity_at(
                0,
                [0.0, 5.0, -50.0],
                [0.0, 0.0, 0.0, 1.0],
                1.0,
                1.0,
                [0.0; 3],
                0.0,
                0,
                true,
            );
            // Very distant entity at `z = -5000m`: visible under infinite far, culled under finite `far = 300m`
            world.spawn_entity_at(
                1,
                [0.0, 5.0, -5_000.0],
                [0.0, 0.0, 0.0, 1.0],
                1.0,
                1.0,
                [0.0; 3],
                0.0,
                0,
                true,
            );

            let mut arena = new_test_arena();
            let mut out_inst: Box<[RenderInstanceRecord; RENDER_MAX_INSTANCES]> =
                unsafe { alloc_boxed_zeroed() };
            let mut out_bkt = [RenderBucketDescriptor::zeroed(); RENDER_MAX_BUCKETS];

            // 1. NaN frustum input must safely cull 0 visible instances without panicking
            let nan_frustum = FrustumPlanes::from_camera(
                Vec3::new(0.0, 5.0, 0.0),
                Quat::IDENTITY,
                f32::NAN,
                16.0 / 9.0,
                0.15,
                300.0,
                0.0,
            );
            let (vis_nan, _) = crate::simd_kernels::cull_and_compact_visible_instances(
                &world,
                &nan_frustum,
                0.0,
                &mut arena,
                &mut out_inst,
                &mut out_bkt,
            );
            assert_eq!(vis_nan, 0);

            // 2. Infinite far plane (reversed-Z equivalent) keeps distant entity at -5000m visible
            //    even if a caller passes a negative `shadow_pad_meters` (must clamp to 0.0)!
            arena.reset();
            let inf_frustum = FrustumPlanes::from_camera(
                Vec3::new(0.0, 5.0, 0.0),
                Quat::IDENTITY,
                65.0f32.to_radians(),
                16.0 / 9.0,
                0.15,
                f32::INFINITY,
                -10.0,
            );
            let (vis_inf, _) = crate::simd_kernels::cull_and_compact_visible_instances(
                &world,
                &inf_frustum,
                0.0,
                &mut arena,
                &mut out_inst,
                &mut out_bkt,
            );
            assert_eq!(
                vis_inf, 2,
                "Infinite far frustum with negative shadow pad must still retain distant entity at -5000m"
            );

            // 2B. Zero camera rotation (`Quat::from_xyzw(0, 0, 0, 0)`) must NOT panic in debug builds
            //     and must safely cull 0 visible instances.
            arena.reset();
            let zero_rot_frustum = FrustumPlanes::from_camera(
                Vec3::new(0.0, 5.0, 0.0),
                Quat::from_xyzw(0.0, 0.0, 0.0, 0.0),
                65.0f32.to_radians(),
                16.0 / 9.0,
                0.15,
                300.0,
                0.0,
            );
            let (vis_zero_rot, _) = crate::simd_kernels::cull_and_compact_visible_instances(
                &world,
                &zero_rot_frustum,
                0.0,
                &mut arena,
                &mut out_inst,
                &mut out_bkt,
            );
            assert_eq!(vis_zero_rot, 0);

            // 2C. Zero-quaternion lane in AoSoA interpolates to identity `[0, 0, 0, 1]` (never `[0, 0, 0, 0]`)
            //     and `spawn_entity_at` sanitizes `Inf`/`NaN` inputs cleanly.
            world.spawn_entity_at(
                2,
                [0.0, 5.0, -25.0],
                [0.0, 0.0, 0.0, 0.0],
                f32::INFINITY,
                f32::NAN,
                [f32::NAN, 0.0, 0.0],
                f32::INFINITY,
                0,
                true,
            );
            assert!(world.transforms[0].uniform_scale[2].is_finite());
            assert_eq!(world.transforms[0].curr_qw[2], 1.0);
            // Manually inject degenerate all-zero quaternion to verify SIMD kernel fallback directly
            world.transforms[0].prev_qw[2] = 0.0;
            world.transforms[0].curr_qw[2] = 0.0;
            arena.reset();
            let (vis_dq, _) = crate::simd_kernels::cull_and_compact_visible_instances(
                &world,
                &inf_frustum,
                0.5,
                &mut arena,
                &mut out_inst,
                &mut out_bkt,
            );
            assert_eq!(vis_dq, 3);
            assert_eq!(out_inst[2].rot_quat, [0.0, 0.0, 0.0, 1.0]);

            // 3. Pre-init `sim_set_camera_projection` persists into `sim_init()`, and invalid
            // `(near=500, far=200)` is atomically rejected without collapsing visibility!
            unsafe {
                let _l = lock_sim_host();
                drop((*WORLD_SIM.0.get()).take());
                *PENDING_CAMERA_PROJ.0.get() = None;
            }
            sim_set_camera_projection(1.2, 2.0, 0.25, 450.0);
            sim_init();
            let hdr_pre = unsafe { *sim_render_header_ptr() };
            assert!((hdr_pre.camera_origin_and_far[3] - 450.0).abs() < 1e-4);

            // Attempt invalid pair `near=500 > far=200` -> MUST be atomically rejected!
            sim_set_camera_projection(1.1, 16.0 / 9.0, 500.0, 200.0);
            let _ = sim_step_frame(0.0);
            let hdr_after_bad = unsafe { *sim_render_header_ptr() };
            assert!(
                (hdr_after_bad.camera_origin_and_far[3] - 450.0).abs() < 1e-4,
                "Invalid projection pair must leave prior far intact"
            );
            assert!(
                hdr_after_bad.visible_instance_count > 1_000,
                "Invalid near>far must NEVER collapse visibility to 0 (got {})",
                hdr_after_bad.visible_instance_count
            );

            // Reset pending projection so subsequent tests see defaults
            unsafe {
                let _l = lock_sim_host();
                *PENDING_CAMERA_PROJ.0.get() = None;
            }
        }

        #[test]
        fn acoustic_scheduler_pitch_preservation_saturation_expiry_and_outbox_overflow() {
            let mut world = new_test_world();
            let boxes = build_static_scene_boxes();
            let mut physics = DefaultPhysicsBackend::new();
            physics.init_stress_world(&boxes, &mut world);

            let mut sched = crate::acoustics::AcousticScheduler::new();
            let mut outbox = [AudioCommandPacket::nop(); AUDIO_WASM_INBOX_CAPACITY];
            let listener = Vec3::new(0.0, 7.5, 30.0);

            sched.seed_scene_emitters(&physics, &world, listener, &mut outbox);
            sched.begin_frame_outbox();

            // Fire 40 projectiles filling all slots `24..64` (total 64 active voices!)
            let mut proj_vids = Vec::new();
            for i in 0..40u32 {
                let vid = sched.emit_projectile_fire_voice(i, [0.0, 4.0, 10.0], &mut outbox);
                proj_vids.push(vid);
            }

            // Step 1 tick + flush spatial packets: verify <= 200 ray budget AND preserved `4160` (`0x1040`) Q4.12 pitch!
            sched.begin_frame_outbox();
            sched.step_60hz_acoustics(1, listener, Quat::IDENTITY, &physics, &world, &mut outbox);
            assert!(sched.last_tick_rays_cast() <= MAX_ACOUSTIC_RAYS_PER_TICK);
            assert!(sched.last_tick_rays_cast() > 0);

            let mut saw_proj_pitch = false;
            for pkt in outbox.iter().take(sched.outbox_len() as usize) {
                if pkt.opcode == gerry_abi::AUDIO_OP_UPDATE_VOICE_SPATIAL
                    && proj_vids.contains(&pkt.voice_id)
                {
                    let pitch = unsafe { pkt.payload.voice.pitch_q4_12 };
                    assert_eq!(
                        pitch, 4160,
                        "Projectile spatial update must preserve 4160 Q4.12 pitch (got {pitch})"
                    );
                    saw_proj_pitch = true;
                }
            }
            assert!(
                saw_proj_pitch,
                "Expected at least one projectile spatial update"
            );

            // Step remaining 119 ticks -> one-shot projectile voices expire at tick 120 emitting STOP_VOICE
            let mut stop_count = 0usize;
            for tick in 2..=120u32 {
                sched.begin_frame_outbox();
                sched.step_60hz_acoustics_tick(tick, listener, &physics, &world, &mut outbox);
                for pkt in outbox.iter().take(sched.outbox_len() as usize) {
                    if pkt.opcode == gerry_abi::AUDIO_OP_STOP_VOICE {
                        stop_count += 1;
                    }
                }
            }
            assert_eq!(
                stop_count, 40,
                "All 40 one-shot projectile voices must emit STOP_VOICE"
            );

            // Outbox overflow (> 256 packets in one frame) increments dropped counter without panicking
            sched.begin_frame_outbox();
            for i in 0..300u32 {
                let _ = sched.emit_projectile_fire_voice(i % 64, [0.0, 2.0, 0.0], &mut outbox);
            }
            assert_eq!(sched.outbox_len() as usize, AUDIO_WASM_INBOX_CAPACITY);
            assert_eq!(
                sched.outbox_dropped_count(),
                300 - AUDIO_WASM_INBOX_CAPACITY as u32
            );
        }

        #[test]
        fn projectile_65th_shot_recycle_resets_rotation_and_forces() {
            let mut world = new_test_world();
            let boxes = build_static_scene_boxes();
            let mut physics = DefaultPhysicsBackend::new();
            physics.init_stress_world(&boxes, &mut world);

            // Fire 64 shots so slot 0 is next to be recycled on the 65th shot
            for _ in 0..crate::physics::PROJECTILE_POOL_COUNT {
                let _ = physics.fire_projectile([0.0, 5.0, 0.0], [10.0, 0.0, 0.0], &mut world);
            }
            // Dirty slot 0 with non-identity rotation, external force, and torque
            physics.test_apply_dirty_projectile_state(0);

            // 65th shot recycles slot 0 -> MUST reset rotation to identity and zero forces/torques!
            let recycled_id =
                physics.fire_projectile([1.0, 6.0, 2.0], [0.0, 0.0, -40.0], &mut world);
            assert_eq!(recycled_id, 0);

            #[cfg(feature = "dim3")]
            {
                let (rot, force, torque) = physics.test_projectile_rotation_and_force(0);
                assert!((rot[0]).abs() < 1e-6 && (rot[1]).abs() < 1e-6 && (rot[2]).abs() < 1e-6);
                assert!((rot[3] - 1.0).abs() < 1e-6);
                assert_eq!(force, [0.0, 0.0, 0.0]);
                assert_eq!(torque, [0.0, 0.0, 0.0]);
            }
            #[cfg(all(feature = "dim2", not(feature = "dim3")))]
            {
                let (rot, force, torque) = physics.test_projectile_rotation_and_force(0);
                assert!((rot[2]).abs() < 1e-6 && (rot[3] - 1.0).abs() < 1e-6);
                assert_eq!(force, [0.0, 0.0]);
                assert_eq!(torque, 0.0);
            }
        }

        #[test]
        fn sim_step_frame_clamps_nan_negative_and_spiral_of_death_dt() {
            let _guard = C_ABI_TEST_LOCK.lock().unwrap();
            sim_init();
            assert_eq!(sim_tick_count(), 0);

            let _ = sim_step_frame(f32::NAN);
            assert_eq!(sim_tick_count(), 0, "NaN dt must advance 0 ticks");
            let _ = sim_step_frame(-1.0);
            assert_eq!(sim_tick_count(), 0, "Negative dt must advance 0 ticks");
            let _ = sim_step_frame(f32::INFINITY);
            assert_eq!(sim_tick_count(), 0, "Infinite dt must advance 0 ticks");

            // Huge 10.0s stall must clamp to MAX_SIM_STEPS_PER_FRAME == 3 ticks
            let _ = sim_step_frame(10.0);
            assert_eq!(
                sim_tick_count(),
                crate::world_sim::MAX_SIM_STEPS_PER_FRAME,
                "10s lag spike must clamp to 3 fixed ticks"
            );
        }

        #[test]
        fn multi_tick_world_awake_stability_and_deterministic_pose_hash_repeatability() {
            fn run_scripted_sim_hash(ticks: u32) -> (u64, u32, u32) {
                let boxes = build_static_scene_boxes();
                let mut world = new_test_world();
                let mut arena = new_test_arena();
                let mut hdr = RenderFrameHeader::zeroed();
                let mut inst: Box<[RenderInstanceRecord; RENDER_MAX_INSTANCES]> =
                    unsafe { alloc_boxed_zeroed() };
                let mut bkt = [RenderBucketDescriptor::zeroed(); RENDER_MAX_BUCKETS];
                let mut outbox = [AudioCommandPacket::nop(); AUDIO_WASM_INBOX_CAPACITY];
                let mut input = InputFrameState::zeroed();

                let mut sim = WorldSimulation::new(DefaultPhysicsBackend::new());
                sim.init_world(
                    &boxes,
                    None,
                    &mut world,
                    &mut arena,
                    &mut hdr,
                    &mut inst,
                    &mut bkt,
                    &mut outbox,
                    SIM_WASM_MEMORY_PAGES,
                );

                let mut max_awake = sim.physics.awake_body_count();
                for t in 0..ticks {
                    input.buttons_held = 1u64 << ACTION_MOVE_FORWARD;
                    if t == 2 || t == 8 {
                        input.buttons_pressed_latch = 1u64 << ACTION_PRIMARY_FIRE;
                    }
                    input.mouse_dx_accum = (3.5 * INPUT_FIXED_SCALE) as i32;
                    let _ = sim.step_frame(
                        1.0 / 60.0,
                        &mut input,
                        &mut world,
                        &mut arena,
                        &mut hdr,
                        &mut inst,
                        &mut bkt,
                        &mut outbox,
                        SIM_WASM_MEMORY_PAGES,
                    );
                    max_awake = max_awake.max(sim.physics.awake_body_count());
                }

                // FNV-1a 64-bit hash across all 50,000 entity bounds + visible compacted records
                let mut h: u64 = 0xcbf2_9ce4_8422_2325;
                let mix = |hash: &mut u64, bits: u32| {
                    *hash ^= bits as u64;
                    *hash = hash.wrapping_mul(0x0100_0000_01b3);
                };
                for c in world
                    .bounds
                    .iter()
                    .take((STRESS_TOTAL_ENTITIES as usize) / 4)
                {
                    for lane in 0..4 {
                        mix(&mut h, c.curr_px[lane].to_bits());
                        mix(&mut h, c.curr_py[lane].to_bits());
                        mix(&mut h, c.curr_pz[lane].to_bits());
                    }
                }
                for rec in inst.iter().take(hdr.visible_instance_count as usize) {
                    for f in rec.pos_scale {
                        mix(&mut h, f.to_bits());
                    }
                    for f in rec.rot_quat {
                        mix(&mut h, f.to_bits());
                    }
                }
                (h, max_awake, hdr.visible_instance_count)
            }

            let (hash_a, max_awake_a, vis_a) = run_scripted_sim_hash(20);
            let (hash_b, max_awake_b, vis_b) = run_scripted_sim_hash(20);

            assert_eq!(
                hash_a, hash_b,
                "Two independent 20-tick runs must produce bit-exact identical pose hashes!"
            );
            assert_eq!(vis_a, vis_b);
            assert_eq!(max_awake_a, max_awake_b);
            assert!(
                max_awake_a <= 2_200,
                "Multi-tick awake body count ({max_awake_a}) must stay <= 2,200 budget (no sleeping detonation!)"
            );
        }

        #[test]
        fn gamepad_right_stick_look_is_60hz_vs_120hz_deterministic_and_stall_bounded() {
            fn run_gamepad_look(frames: u32, dt: f32) -> (f32, f32, Vec3, u32) {
                let boxes = build_static_scene_boxes();
                let mut world = new_test_world();
                let mut arena = new_test_arena();
                let mut hdr = RenderFrameHeader::zeroed();
                let mut inst: Box<[RenderInstanceRecord; RENDER_MAX_INSTANCES]> =
                    unsafe { alloc_boxed_zeroed() };
                let mut bkt = [RenderBucketDescriptor::zeroed(); RENDER_MAX_BUCKETS];
                let mut outbox = [AudioCommandPacket::nop(); AUDIO_WASM_INBOX_CAPACITY];
                let mut input = InputFrameState::zeroed();
                input.buttons_held = 1u64 << ACTION_MOVE_FORWARD;
                input.gamepad_axes_snorm16[gerry_abi::GAMEPAD_AXIS_RIGHT_X] = 24_000;
                input.gamepad_axes_snorm16[gerry_abi::GAMEPAD_AXIS_RIGHT_Y] = -8_000;

                let mut sim = WorldSimulation::new(DefaultPhysicsBackend::new());
                sim.init_world(
                    &boxes,
                    None,
                    &mut world,
                    &mut arena,
                    &mut hdr,
                    &mut inst,
                    &mut bkt,
                    &mut outbox,
                    SIM_WASM_MEMORY_PAGES,
                );

                for _ in 0..frames {
                    let _ = sim.step_frame(
                        dt,
                        &mut input,
                        &mut world,
                        &mut arena,
                        &mut hdr,
                        &mut inst,
                        &mut bkt,
                        &mut outbox,
                        SIM_WASM_MEMORY_PAGES,
                    );
                }
                (
                    sim.camera.yaw_rad,
                    sim.camera.pitch_rad,
                    sim.camera.curr_pos,
                    sim.tick_count,
                )
            }

            // 10 frames @ 60 Hz vs 20 frames @ 120 Hz -> identical 10 fixed ticks, bit-exact identical camera!
            let (yaw60, pitch60, pos60, ticks60) = run_gamepad_look(10, 1.0 / 60.0);
            let (yaw120, pitch120, pos120, ticks120) = run_gamepad_look(20, 1.0 / 120.0);
            assert_eq!(ticks60, 10);
            assert_eq!(ticks120, 10);
            assert_eq!(yaw60.to_bits(), yaw120.to_bits());
            assert_eq!(pitch60.to_bits(), pitch120.to_bits());
            assert_eq!(pos60, pos120);

            // 250 ms lag spike -> capped at 3 ticks (0.05s of turn, NOT 5x 0.25s over-rotation!)
            let (yaw_stall, _, _, ticks_stall) = run_gamepad_look(1, 0.25);
            let (yaw_3ticks, _, _, ticks_3) = run_gamepad_look(3, 1.0 / 60.0);
            assert_eq!(ticks_stall, 3);
            assert_eq!(ticks_3, 3);
            assert_eq!(yaw_stall.to_bits(), yaw_3ticks.to_bits());
        }

        #[test]
        fn gamepad_stick_120hz_interpolation_and_r2_double_fire_guard() {
            let boxes = build_static_scene_boxes();
            let mut world = new_test_world();
            let mut arena = new_test_arena();
            let mut hdr = RenderFrameHeader::zeroed();
            let mut inst: Box<[RenderInstanceRecord; RENDER_MAX_INSTANCES]> =
                unsafe { alloc_boxed_zeroed() };
            let mut bkt = [RenderBucketDescriptor::zeroed(); RENDER_MAX_BUCKETS];
            let mut outbox = [AudioCommandPacket::nop(); AUDIO_WASM_INBOX_CAPACITY];
            let mut input = InputFrameState::zeroed();
            input.gamepad_axes_snorm16[gerry_abi::GAMEPAD_AXIS_RIGHT_X] = 32_767;

            let mut sim = WorldSimulation::new(DefaultPhysicsBackend::new());
            sim.init_world(
                &boxes,
                None,
                &mut world,
                &mut arena,
                &mut hdr,
                &mut inst,
                &mut bkt,
                &mut outbox,
                SIM_WASM_MEMORY_PAGES,
            );

            // Step 1 full tick (`alpha = 0.0`), then 1 half-tick (`dt = 1/120`, `alpha = 0.5`).
            let _ = sim.step_frame(
                1.0 / 60.0,
                &mut input,
                &mut world,
                &mut arena,
                &mut hdr,
                &mut inst,
                &mut bkt,
                &mut outbox,
                SIM_WASM_MEMORY_PAGES,
            );
            let q_at_0 = Quat::from_array(hdr.camera_rot_quat);
            let q_prev = Quat::from_rotation_y(sim.camera.prev_yaw_rad)
                * Quat::from_rotation_x(sim.camera.prev_pitch_rad);
            let q_curr = sim.camera.orientation();
            assert!(
                q_at_0.dot(q_prev).abs() > 0.999_99,
                "At alpha=0.0, rendered rotation should match prev orientation"
            );

            let _ = sim.step_frame(
                1.0 / 120.0,
                &mut input,
                &mut world,
                &mut arena,
                &mut hdr,
                &mut inst,
                &mut bkt,
                &mut outbox,
                SIM_WASM_MEMORY_PAGES,
            );
            assert!((hdr.interp_alpha - 0.5).abs() < 0.02);
            let q_mid = Quat::from_array(hdr.camera_rot_quat);
            // Midpoint quaternion must strictly sit halfway between `q_prev` and `q_curr`!
            let d_prev = q_mid.angle_between(q_prev);
            let d_curr = q_mid.angle_between(q_curr);
            assert!(
                d_prev > 0.01 && d_curr > 0.01 && (d_prev - d_curr).abs() < 1e-3,
                "120Hz even frame must smoothly interpolate stick rotation (d_prev={d_prev}, d_curr={d_curr})"
            );

            // Shortest-angle yaw wrap-around across ±PI must interpolate through ±PI (not 0.0)
            sim.camera.prev_yaw_rad = core::f32::consts::PI - 0.02;
            sim.camera.yaw_rad = -core::f32::consts::PI + 0.02;
            sim.camera.prev_pitch_rad = 0.0;
            sim.camera.pitch_rad = 0.0;
            let q_wrap = sim.camera.interpolated_orientation(0.5);
            let fwd_wrap = q_wrap * (-Vec3::Z);
            assert!(
                fwd_wrap.z > 0.99,
                "Shortest-angle wrap across ±PI must face +Z (got {fwd_wrap:?})"
            );

            // R2 double-fire guard:
            // (a) Simultaneous button press latch + held + R2 > 0.45 fires exactly ONCE
            let count_fire_pkts = |out: &[AudioCommandPacket], n: u32| -> usize {
                out[0..(n as usize)]
                    .iter()
                    .filter(|p| {
                        p.opcode == AUDIO_OP_PLAY_VOICE
                            && p.asset_or_tick == crate::acoustics::SFX_ASSET_PROJECTILE_FIRE
                    })
                    .count()
            };
            input = InputFrameState::zeroed();
            input.buttons_held = 1u64 << ACTION_PRIMARY_FIRE;
            input.buttons_pressed_latch = 1u64 << ACTION_PRIMARY_FIRE;
            input.gamepad_axes_snorm16[gerry_abi::GAMEPAD_AXIS_RIGHT_TRIGGER] = 28_000;
            let n1 = sim.step_frame(
                1.0 / 60.0,
                &mut input,
                &mut world,
                &mut arena,
                &mut hdr,
                &mut inst,
                &mut bkt,
                &mut outbox,
                SIM_WASM_MEMORY_PAGES,
            );
            assert_eq!(count_fire_pkts(&outbox, n1), 1);

            // (b) Trigger released while button press/held started at R2 = 0.2, then R2 crosses 0.45 on next tick -> 0 extra shots!
            input = InputFrameState::zeroed();
            let _ = sim.step_frame(
                1.0 / 60.0,
                &mut input,
                &mut world,
                &mut arena,
                &mut hdr,
                &mut inst,
                &mut bkt,
                &mut outbox,
                SIM_WASM_MEMORY_PAGES,
            );
            input.buttons_held = 1u64 << ACTION_PRIMARY_FIRE;
            input.buttons_pressed_latch = 1u64 << ACTION_PRIMARY_FIRE;
            input.gamepad_axes_snorm16[gerry_abi::GAMEPAD_AXIS_RIGHT_TRIGGER] = 6_000; // ~0.18
            let n2 = sim.step_frame(
                1.0 / 60.0,
                &mut input,
                &mut world,
                &mut arena,
                &mut hdr,
                &mut inst,
                &mut bkt,
                &mut outbox,
                SIM_WASM_MEMORY_PAGES,
            );
            assert_eq!(count_fire_pkts(&outbox, n2), 1);
            // Next tick: button still held, R2 crosses > 0.45 -> MUST NOT double-fire!
            input.gamepad_axes_snorm16[gerry_abi::GAMEPAD_AXIS_RIGHT_TRIGGER] = 28_000;
            let n3 = sim.step_frame(
                1.0 / 60.0,
                &mut input,
                &mut world,
                &mut arena,
                &mut hdr,
                &mut inst,
                &mut bkt,
                &mut outbox,
                SIM_WASM_MEMORY_PAGES,
            );
            assert_eq!(
                count_fire_pkts(&outbox, n3),
                0,
                "Analog R2 crossing 0.45 while ACTION_PRIMARY_FIRE is already held must not double-fire"
            );

            // (c) Pure analog R2 (no button mask) still edge-triggers 1 shot cleanly
            input = InputFrameState::zeroed();
            let _ = sim.step_frame(
                1.0 / 60.0,
                &mut input,
                &mut world,
                &mut arena,
                &mut hdr,
                &mut inst,
                &mut bkt,
                &mut outbox,
                SIM_WASM_MEMORY_PAGES,
            );
            input.gamepad_axes_snorm16[gerry_abi::GAMEPAD_AXIS_RIGHT_TRIGGER] = 28_000;
            let n4 = sim.step_frame(
                1.0 / 60.0,
                &mut input,
                &mut world,
                &mut arena,
                &mut hdr,
                &mut inst,
                &mut bkt,
                &mut outbox,
                SIM_WASM_MEMORY_PAGES,
            );
            assert_eq!(count_fire_pkts(&outbox, n4), 1);
        }

        #[test]
        fn nan_inf_guards_on_pose_teleport_projectile_cull_tier_b_and_infinite_far() {
            let mut world = new_test_world();
            world.spawn_entity_at(
                0,
                [1.0, 2.0, -10.0],
                [0.0, 0.0, 0.0, 1.0],
                1.0,
                0.5,
                [1.0, 0.0, 0.0],
                1.0,
                0,
                true,
            );
            world.mask_tier_b_crowd.insert(0);

            // 1. write_awake_pose rejects NaN/Inf pos without corrupting prior valid pose,
            //    and sanitizes NaN quat & NaN speed_pad cleanly
            world.write_awake_pose(0, [f32::NAN, 2.0, -10.0], [0.0, 0.0, 0.0, 1.0], 0.5);
            assert_eq!(world.entity_position(0), [1.0, 2.0, -10.0]);
            world.write_awake_pose(0, [2.0, 3.0, -12.0], [f32::NAN, 0.0, 0.0, 0.0], f32::NAN);
            assert_eq!(world.entity_position(0), [2.0, 3.0, -12.0]);
            assert_eq!(world.transforms[0].curr_qw[0], 1.0);
            assert!(world.bounds[0].bound_radius_padded[0].is_finite());

            // 2. teleport_entity sanitizes NaN/Inf pos and degenerate quat
            world.teleport_entity(0, [f32::INFINITY, f32::NAN, -5.0], [0.0; 4], true);
            assert_eq!(world.entity_position(0), [0.0, 0.0, -5.0]);
            assert_eq!(world.transforms[0].curr_qw[0], 1.0);

            // 3. step_tier_b_entities_simd ignores NaN / negative dt cleanly
            step_tier_b_entities_simd(&mut world, f32::NAN);
            step_tier_b_entities_simd(&mut world, -0.5);
            assert_eq!(world.entity_position(0), [0.0, 0.0, -5.0]);

            // 4. cull_and_compact_visible_instances sanitizes NaN interp_alpha
            //    and infinite far plane stays exact even at huge camera distances
            let far_cam = FrustumPlanes::from_camera(
                Vec3::new(0.0, 5.0, 2_000_000.0),
                Quat::IDENTITY,
                65.0f32.to_radians(),
                16.0 / 9.0,
                0.15,
                f32::INFINITY,
                0.0,
            );
            assert_eq!(far_cam.planes[5], [0.0, 0.0, 0.0, 0.15]);

            let near_cam = FrustumPlanes::from_camera(
                Vec3::new(0.0, 0.0, 5.0),
                Quat::IDENTITY,
                65.0f32.to_radians(),
                16.0 / 9.0,
                0.15,
                300.0,
                0.0,
            );
            let mut arena = new_test_arena();
            let mut out_inst: Box<[RenderInstanceRecord; RENDER_MAX_INSTANCES]> =
                unsafe { alloc_boxed_zeroed() };
            let mut out_bkt = [RenderBucketDescriptor::zeroed(); RENDER_MAX_BUCKETS];
            let (vis, _) = crate::simd_kernels::cull_and_compact_visible_instances(
                &world,
                &near_cam,
                f32::NAN,
                &mut arena,
                &mut out_inst,
                &mut out_bkt,
            );
            assert_eq!(vis, 1);
            assert!(out_inst[0].pos_scale.iter().all(|v| v.is_finite()));
            assert!(out_inst[0].rot_quat.iter().all(|v| v.is_finite()));

            // 5. PhysicsBackend::fire_projectile sanitizes NaN/Inf origin & velocity before Rapier step
            let boxes = build_static_scene_boxes();
            let mut physics = DefaultPhysicsBackend::new();
            physics.init_stress_world(&boxes, &mut world);
            let pid = physics.fire_projectile(
                [f32::NAN, f32::INFINITY, f32::NEG_INFINITY],
                [f32::NAN, f32::INFINITY, -f32::INFINITY],
                &mut world,
            );
            physics.step_and_sync_awake(1.0 / 60.0, &mut world);
            assert!(world.entity_position(pid).iter().all(|v| v.is_finite()));
        }

        #[test]
        fn debug_draw_nav_portals_tactical_heatmap_and_acoustic_rays_respect_masks_and_cap() {
            let boxes = build_static_scene_boxes();
            let mut scene = StaticScene::from_default_boxes(&boxes);
            let world = new_test_world();
            let mut physics = DefaultPhysicsBackend::new();
            physics.init_static_scene(&scene);

            let mut nav = crate::nav::NavWorld::boxed_new();
            assert!(nav.grid.configure(NavGridDesc::default_stress()));
            nav.grid.bake_static(&mut scene);
            assert!(nav.sync_tiles() > 0);
            assert!(nav.tiles.sector_count > 0);

            let mut ai = crate::ai::AiWorld::boxed_new();
            // Fill ALL 4,096 cells across threat, ally, and danger to prove <= 256 cap holds!
            for idx in 0..crate::ai::tactical::TACTICAL_MAP_CELLS {
                ai.tactical.influence.threat[idx] = ((idx % 97) + 1) as f32 * 0.1;
                ai.tactical.influence.ally[idx] = ((idx % 53) + 1) as f32 * 0.05;
                ai.tactical.influence.danger[idx] = ((idx % 31) + 1) as f32 * 0.2;
            }

            let mut acoustics = crate::acoustics::AcousticScheduler::new();
            let mut outbox = [AudioCommandPacket::nop(); AUDIO_WASM_INBOX_CAPACITY];
            // Voice 10: clear LOS in open arena; Voice 11: blocked by West chamber wall
            let listener = Vec3::new(15.0, 2.0, -30.0);
            assert!(acoustics
                .register_voice(
                    10,
                    crate::acoustics::SFX_ASSET_PILLAR_BEACON,
                    gerry_abi::AUDIO_BUS_AMBIENCE,
                    5,
                    u32::MAX,
                    [15.0, 2.0, -20.0],
                    0.8,
                    gerry_abi::AUDIO_PITCH_Q4_12_ONE,
                    0,
                    0,
                    0,
                    &physics,
                    listener,
                    &mut outbox,
                )
                .is_some());
            assert!(acoustics
                .register_voice(
                    11,
                    crate::acoustics::SFX_ASSET_CHAMBER_HUM,
                    gerry_abi::AUDIO_BUS_AMBIENCE,
                    5,
                    u32::MAX,
                    [30.0, 2.0, -30.0],
                    0.85,
                    gerry_abi::AUDIO_PITCH_Q4_12_ONE,
                    0,
                    0,
                    0,
                    &physics,
                    listener,
                    &mut outbox,
                )
                .is_some());
            assert!(acoustics.vis_ray_count() > 0);
            assert!(acoustics.vis_ray_count() <= crate::acoustics::MAX_VIS_RAYS);

            let mut buf: Box<DebugDrawBuffer> = unsafe { alloc_boxed_zeroed() };
            let flow_cat = gerry_abi::DEBUG_MASK_FLOW_FIELD.trailing_zeros() as u16;
            let tactical_cat = gerry_abi::DEBUG_MASK_TACTICAL.trailing_zeros() as u16;
            let noise_cat = gerry_abi::DEBUG_MASK_NOISE.trailing_zeros() as u16;

            for use_xy in [false, true] {
                // 1. DEBUG_MASK_FLOW_FIELD: sector boundary grid lines + bright cyan portals (<= 256)
                ai.budget.debug_mask = gerry_abi::DEBUG_MASK_FLOW_FIELD;
                crate::ai::scheduler::emit_debug_draw(
                    &mut buf,
                    &world,
                    None,
                    Some((&ai.hot, &ai.rich, &ai.factions)),
                    ai.budget.debug_mask,
                    GAME_NONE_ENTITY,
                    Some(&nav),
                    Some(&ai.tactical.influence),
                    Some(&acoustics),
                    None,
                    1,
                    1,
                    use_xy,
                );
                let flow_cnt = buf.header.count as usize;
                assert!(flow_cnt > 0 && flow_cnt <= 256, "flow_cnt={flow_cnt}");
                assert_eq!(buf.header.dropped, 0);
                let flow_slice = &buf.prims[..flow_cnt];
                assert!(flow_slice
                    .iter()
                    .all(|p| { p.category == flow_cat && p.kind == gerry_abi::DEBUG_PRIM_LINE }));
                assert!(flow_slice.iter().any(|p| p.color_rgba8 == 0xFFFF_FF00));
                assert!(flow_slice.iter().any(|p| p.color_rgba8 == 0xFF66_6622));

                // 2. DEBUG_MASK_TACTICAL: top-K threat (red), ally (blue/cyan), danger (amber) (<= 256)
                ai.budget.debug_mask = gerry_abi::DEBUG_MASK_TACTICAL;
                crate::ai::scheduler::emit_debug_draw(
                    &mut buf,
                    &world,
                    None,
                    Some((&ai.hot, &ai.rich, &ai.factions)),
                    ai.budget.debug_mask,
                    GAME_NONE_ENTITY,
                    Some(&nav),
                    Some(&ai.tactical.influence),
                    Some(&acoustics),
                    None,
                    2,
                    2,
                    use_xy,
                );
                let tac_cnt = buf.header.count as usize;
                assert!(tac_cnt > 0 && tac_cnt <= 256, "tac_cnt={tac_cnt}");
                assert_eq!(buf.header.dropped, 0);
                let tac_slice = &buf.prims[..tac_cnt];
                let expected_kind = if use_xy {
                    gerry_abi::DEBUG_PRIM_POINT
                } else {
                    gerry_abi::DEBUG_PRIM_CIRCLE
                };
                assert!(tac_slice
                    .iter()
                    .all(|p| p.category == tactical_cat && p.kind == expected_kind));
                assert!(tac_slice.iter().any(|p| p.color_rgba8 == 0xFF22_22FF));
                assert!(tac_slice.iter().any(|p| p.color_rgba8 == 0xFFFF_BB22));
                assert!(tac_slice.iter().any(|p| p.color_rgba8 == 0xFF11_99FF));

                // 3. DEBUG_MASK_NOISE: emerald (clear) + crimson/amber (blocked) acoustic rays
                ai.budget.debug_mask = gerry_abi::DEBUG_MASK_NOISE;
                crate::ai::scheduler::emit_debug_draw(
                    &mut buf,
                    &world,
                    None,
                    Some((&ai.hot, &ai.rich, &ai.factions)),
                    ai.budget.debug_mask,
                    GAME_NONE_ENTITY,
                    Some(&nav),
                    Some(&ai.tactical.influence),
                    Some(&acoustics),
                    None,
                    3,
                    3,
                    use_xy,
                );
                let noise_cnt = buf.header.count as usize;
                assert!(
                    noise_cnt > 0 && noise_cnt <= crate::acoustics::MAX_VIS_RAYS,
                    "noise_cnt={noise_cnt}"
                );
                assert_eq!(buf.header.dropped, 0);
                let noise_slice = &buf.prims[..noise_cnt];
                assert!(noise_slice
                    .iter()
                    .all(|p| { p.category == noise_cat && p.kind == gerry_abi::DEBUG_PRIM_LINE }));
                assert!(noise_slice.iter().any(|p| p.color_rgba8 == 0xFF44_FF88));
                assert!(noise_slice.iter().any(|p| p.color_rgba8 == 0xFF33_66FF));

                // 4. Combined DEBUG_MASK_ALL remains well within 4096 primitive cap
                ai.budget.debug_mask = gerry_abi::DEBUG_MASK_ALL;
                crate::ai::scheduler::emit_debug_draw(
                    &mut buf,
                    &world,
                    None,
                    Some((&ai.hot, &ai.rich, &ai.factions)),
                    ai.budget.debug_mask,
                    GAME_NONE_ENTITY,
                    Some(&nav),
                    Some(&ai.tactical.influence),
                    Some(&acoustics),
                    None,
                    4,
                    4,
                    use_xy,
                );
                let all_cnt = buf.header.count as usize;
                assert!(all_cnt <= gerry_abi::DEBUG_DRAW_MAX_PRIMITIVES);
                assert_eq!(buf.header.dropped, 0);
                let all_slice = &buf.prims[..all_cnt];
                assert!(all_slice.iter().any(|p| p.category == flow_cat));
                assert!(all_slice.iter().any(|p| p.category == tactical_cat));
                assert!(all_slice.iter().any(|p| p.category == noise_cat));
            }

            // 5. Verify ring-buffer wraparound at MAX_VIS_RAYS = 64 without heap allocation
            for i in 0..20u16 {
                let _ = acoustics.register_voice(
                    100 + i,
                    crate::acoustics::SFX_ASSET_PILLAR_BEACON,
                    gerry_abi::AUDIO_BUS_AMBIENCE,
                    5,
                    u32::MAX,
                    [15.0 + (i as f32) * 0.5, 2.0, -20.0],
                    0.5,
                    gerry_abi::AUDIO_PITCH_Q4_12_ONE,
                    0,
                    0,
                    1,
                    &physics,
                    listener,
                    &mut outbox,
                );
            }
            assert_eq!(acoustics.vis_ray_count(), crate::acoustics::MAX_VIS_RAYS);

            // mark_all_dirty clears stale rays before re-probing on next tick
            acoustics.mark_all_dirty();
            assert_eq!(acoustics.vis_ray_count(), 0);
            acoustics.step_60hz_acoustics_tick(1, listener, &physics, &world, &mut outbox);
            assert!(acoustics.vis_ray_count() > 0);
            assert!(acoustics.vis_ray_count() <= crate::acoustics::MAX_VIS_RAYS);
        }

        #[test]
        fn debug_draw_world_sim_c_abi_hooks_and_presentation_frame_refresh() {
            let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            unsafe {
                sim_scene_clear();

                #[cfg(all(feature = "dim2", not(feature = "dim3")))]
                {
                    // Commit a DIM2 GCOL scene (`ground_axes == [0, 1]`) with a single interior box
                    // so 3-ray XY acoustic probes, XY NavTileCache portals, and XY tactical points run.
                    let mat = gerry_abi::GcolMaterial {
                        name_hash: 1,
                        absorption_u16: 60_000,
                        tau_mm: 0,
                        friction_u8: 80,
                        restitution_u8: 10,
                        mat_flags: gerry_abi::GCOL_MAT_FLAG_ENCLOSURE_WALL,
                        surface_class: 2,
                        _reserved: 0,
                    };
                    let shape = gerry_abi::GcolShape {
                        name_hash: 1,
                        kind: gerry_abi::GCOL_SHAPE_BOX,
                        material_id: 0,
                        flags: gerry_abi::GCOL_SHAPE_FLAG_PHYS
                            | gerry_abi::GCOL_SHAPE_FLAG_ACOUSTIC
                            | gerry_abi::GCOL_SHAPE_FLAG_AXIS_ALIGNED,
                        group_id: 0,
                        box_ref: 0,
                        aabb_min: [-1.0, -4.0, -1.0],
                        aabb_max: [1.0, 4.0, 1.0],
                        ..gerry_abi::GcolShape::zeroed()
                    };
                    let gbox = gerry_abi::GcolBox {
                        center: [0.0, 0.0, 0.0],
                        half_extents: [1.0, 4.0, 1.0],
                        quat_xyzw: [0.0, 0.0, 0.0, 1.0],
                        angle_rad: 0.0,
                        _reserved: 0,
                    };
                    let align16 = |v: usize| (v + 15) & !15;
                    let dir_start = gerry_abi::GCOL_HEADER_BYTES;
                    let off_matl = align16(dir_start + 3 * gerry_abi::GcolSectionEntry::SIZE);
                    let off_shap = align16(off_matl + gerry_abi::GcolMaterial::SIZE);
                    let off_boxs = align16(off_shap + gerry_abi::GcolShape::SIZE);
                    let total = align16(off_boxs + gerry_abi::GcolBox::SIZE);
                    let entries = [
                        gerry_abi::GcolSectionEntry {
                            tag: gerry_abi::GCOL_TAG_MATL,
                            offset: off_matl as u32,
                            size: gerry_abi::GcolMaterial::SIZE as u32,
                            count: 1,
                        },
                        gerry_abi::GcolSectionEntry {
                            tag: gerry_abi::GCOL_TAG_SHAP,
                            offset: off_shap as u32,
                            size: gerry_abi::GcolShape::SIZE as u32,
                            count: 1,
                        },
                        gerry_abi::GcolSectionEntry {
                            tag: gerry_abi::GCOL_TAG_BOXS,
                            offset: off_boxs as u32,
                            size: gerry_abi::GcolBox::SIZE as u32,
                            count: 1,
                        },
                    ];
                    let hdr = gerry_abi::GcolHeader {
                        magic: gerry_abi::GCOL_MAGIC,
                        version_major: gerry_abi::GCOL_VERSION_MAJOR,
                        version_minor: 0,
                        flags: gerry_abi::GCOL_FLAG_DIM2,
                        section_count: 3,
                        header_bytes: gerry_abi::GCOL_HEADER_BYTES as u16,
                        total_bytes: total as u32,
                        shape_count: 1,
                        world_aabb_min: [-32.0, -32.0, -4.0],
                        world_aabb_max: [32.0, 32.0, 4.0],
                        payload_hash: 0,
                        cook_info: 0,
                        _reserved: 0,
                    };
                    let mut blob = vec![0u8; total];
                    let pod = |ptr: *const u8, len: usize| core::slice::from_raw_parts(ptr, len);
                    blob[..gerry_abi::GCOL_HEADER_BYTES].copy_from_slice(pod(
                        (&hdr as *const gerry_abi::GcolHeader) as *const u8,
                        gerry_abi::GCOL_HEADER_BYTES,
                    ));
                    for (i, e) in entries.iter().enumerate() {
                        let off = dir_start + i * gerry_abi::GcolSectionEntry::SIZE;
                        blob[off..off + gerry_abi::GcolSectionEntry::SIZE].copy_from_slice(pod(
                            (e as *const gerry_abi::GcolSectionEntry) as *const u8,
                            gerry_abi::GcolSectionEntry::SIZE,
                        ));
                    }
                    blob[off_matl..off_matl + gerry_abi::GcolMaterial::SIZE].copy_from_slice(pod(
                        (&mat as *const gerry_abi::GcolMaterial) as *const u8,
                        gerry_abi::GcolMaterial::SIZE,
                    ));
                    blob[off_shap..off_shap + gerry_abi::GcolShape::SIZE].copy_from_slice(pod(
                        (&shape as *const gerry_abi::GcolShape) as *const u8,
                        gerry_abi::GcolShape::SIZE,
                    ));
                    blob[off_boxs..off_boxs + gerry_abi::GcolBox::SIZE].copy_from_slice(pod(
                        (&gbox as *const gerry_abi::GcolBox) as *const u8,
                        gerry_abi::GcolBox::SIZE,
                    ));
                    let hash = gerry_abi::gcol_compute_blob_hash(&blob);
                    blob[48..56].copy_from_slice(&hash.to_le_bytes());

                    let dst = sim_scene_stage_alloc(blob.len() as u32);
                    assert!(!dst.is_null());
                    core::ptr::copy_nonoverlapping(blob.as_ptr(), dst, blob.len());
                    assert_eq!(sim_scene_commit(blob.len() as u32), GCOL_STATUS_OK);
                }

                let cfg = &mut *sim_config_ptr();
                *cfg = WorldConfig::initial();
                cfg.mode = gerry_abi::GAME_WORLD_MODE_EMPTY;
                cfg.flags = gerry_abi::WORLD_FLAG_AI_ENABLED
                    | gerry_abi::WORLD_FLAG_NAV_ENABLED
                    | gerry_abi::WORLD_FLAG_BUILTIN_PLAYER
                    | gerry_abi::WORLD_FLAG_DEBUG_DRAW_ENABLED;
                cfg.body_capacity = 8;
                cfg.seed = 99;
                cfg.camera_pos = [-8.0, 2.0, 0.0];
                cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];
                *sim_build_tables_ptr() = WorldBuildTables::zeroed();
                sim_init_configured();

                let cmd = &mut *sim_cmd_ptr();
                cmd.header.magic = gerry_abi::GAME_CMD_MAGIC;
                cmd.header.abi_version = GERRY_ABI_VERSION;
                cmd.header.capacity = gerry_abi::GAME_CMD_CAPACITY as u32;

                let e0 = sim_entity_alloc();
                assert_ne!(e0, GAME_NONE_ENTITY);
                let mut n_cmds = 0usize;
                let mut push = |c: gerry_abi::GameCommand| {
                    cmd.slots[n_cmds] = c;
                    n_cmds += 1;
                };

                push(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_NAV_CONFIGURE,
                    flags: 0,
                    aux16: 0,
                    target: 0,
                    payload: gerry_abi::GameCommandPayload {
                        nav: gerry_abi::NavPayload {
                            coords: [-32.0, -32.0, 1.0, 0.0],
                            arg0: 64,
                            arg1: 64,
                        },
                    },
                });
                push(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_SPAWN_LIGHT,
                    flags: 0,
                    aux16: 0,
                    target: e0,
                    payload: gerry_abi::GameCommandPayload {
                        spawn: gerry_abi::SpawnPayload {
                            pos: [8.0, 2.0, 0.0],
                            scale: 1.0,
                            tags: 0,
                            cohort_bucket: 0,
                            phys_material: 0,
                            spawn_flags: gerry_abi::SPAWN_FLAG_RENDERABLE
                                | gerry_abi::SPAWN_FLAG_TIER_B,
                        },
                    },
                });
                push(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_AI_AGENT_SET,
                    flags: 0,
                    aux16: 0,
                    target: e0,
                    payload: gerry_abi::GameCommandPayload {
                        ai: gerry_abi::AiPayload {
                            pos: [8.0, 2.0, 0.0],
                            scalar: 20.0,
                            arg0: gerry_abi::pack_ai_agent_word(
                                gerry_abi::AI_BRAIN_FSM,
                                1,
                                gerry_abi::AI_LOD_FULL,
                                gerry_abi::AI_AGENT_FLAG_TARGETABLE,
                            ),
                            arg1: 0,
                        },
                    },
                });
                push(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_PLAY_SOUND_3D,
                    flags: gerry_abi::pack_bus_and_flags(
                        gerry_abi::AUDIO_BUS_COMBAT,
                        5,
                        true,
                        true,
                    ),
                    aux16: 0,
                    target: 77,
                    payload: gerry_abi::GameCommandPayload {
                        sound: gerry_abi::Sound3DPayload {
                            pos: [8.0, 2.0, 0.0],
                            gain_unorm16: 50_000,
                            pitch_q8_8: 256,
                            duration_ticks: 60,
                            fade_ms: 0,
                            attach_entity: GAME_NONE_ENTITY,
                        },
                    },
                });
                push(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_AI_SET_DEBUG_MASK,
                    flags: 0,
                    aux16: 0,
                    target: 0,
                    payload: gerry_abi::GameCommandPayload {
                        ai: gerry_abi::AiPayload {
                            pos: [0.0; 3],
                            scalar: 0.0,
                            arg0: gerry_abi::DEBUG_MASK_FLOW_FIELD
                                | gerry_abi::DEBUG_MASK_TACTICAL
                                | gerry_abi::DEBUG_MASK_NOISE,
                            arg1: GAME_NONE_ENTITY,
                        },
                    },
                });
                cmd.header.count = n_cmds as u32;

                // Fixed-timestep tick populates portals, tactical influence markers, and acoustic rays
                let _ = sim_step_frame(1.0 / 60.0);
                let flow_cat = gerry_abi::DEBUG_MASK_FLOW_FIELD.trailing_zeros() as u16;
                let tac_cat = gerry_abi::DEBUG_MASK_TACTICAL.trailing_zeros() as u16;
                let noise_cat = gerry_abi::DEBUG_MASK_NOISE.trailing_zeros() as u16;

                let dbg = sim_debug_draw_ptr()
                    .as_ref()
                    .expect("expected initialized DebugDrawBuffer");
                let count = dbg.header.count as usize;
                assert!(count > 0 && count <= gerry_abi::DEBUG_DRAW_MAX_PRIMITIVES);
                assert_eq!(dbg.header.dropped, 0);
                let prims = &dbg.prims[..count];
                assert!(prims.iter().any(|p| p.category == flow_cat));
                assert!(prims.iter().any(|p| p.category == tac_cat));
                assert!(prims.iter().any(|p| p.category == noise_cat));

                // 120Hz presentation-only frame (`steps_taken == 0`) also refreshes all 3 categories
                let _ = sim_step_frame(1.0 / 120.0);
                let dbg_pres = sim_debug_draw_ptr()
                    .as_ref()
                    .expect("expected initialized DebugDrawBuffer");
                let pres_count = dbg_pres.header.count as usize;
                assert!(pres_count > 0 && pres_count <= gerry_abi::DEBUG_DRAW_MAX_PRIMITIVES);
                let pres_prims = &dbg_pres.prims[..pres_count];
                assert!(pres_prims.iter().any(|p| p.category == flow_cat));
                assert!(pres_prims.iter().any(|p| p.category == tac_cat));
                assert!(pres_prims.iter().any(|p| p.category == noise_cat));

                sim_scene_clear();
            }
        }

        #[cfg(all(feature = "dim3", feature = "vertical-slice"))]
        #[test]
        fn debug_draw_slice_vault_door_shows_blocked_then_clear_acoustic_rays_and_portals() {
            let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            unsafe {
                sim_scene_clear();
                let cfg = &mut *sim_config_ptr();
                *cfg = WorldConfig::initial();
                cfg.mode = gerry_abi::GAME_WORLD_MODE_SLICE;
                cfg.flags = gerry_abi::WORLD_FLAG_BUILTIN_PLAYER;
                cfg.difficulty = 1;
                cfg.seed = 321;
                cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];
                *sim_build_tables_ptr() = WorldBuildTables::zeroed();
                sim_init_configured();

                let cmd = &mut *sim_cmd_ptr();
                cmd.header.magic = gerry_abi::GAME_CMD_MAGIC;
                cmd.header.abi_version = GERRY_ABI_VERSION;
                cmd.header.capacity = gerry_abi::GAME_CMD_CAPACITY as u32;
                cmd.slots[0] = gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_AI_SET_DEBUG_MASK,
                    flags: 0,
                    aux16: 0,
                    target: 0,
                    payload: gerry_abi::GameCommandPayload {
                        ai: gerry_abi::AiPayload {
                            pos: [0.0; 3],
                            scalar: 0.0,
                            arg0: gerry_abi::DEBUG_MASK_FLOW_FIELD | gerry_abi::DEBUG_MASK_NOISE,
                            arg1: GAME_NONE_ENTITY,
                        },
                    },
                };
                cmd.header.count = 1;

                // Before breach: Door D blocks Corridor B / Hall A -> Arena C beacons (`0xFF33_66FF`)
                let _ = sim_step_frame(1.0 / 60.0);
                let dbg_closed = sim_debug_draw_ptr()
                    .as_ref()
                    .expect("expected initialized DebugDrawBuffer");
                let cnt_closed = dbg_closed.header.count as usize;
                assert!(cnt_closed > 0 && cnt_closed <= gerry_abi::DEBUG_DRAW_MAX_PRIMITIVES);
                let noise_cat = gerry_abi::DEBUG_MASK_NOISE.trailing_zeros() as u16;
                let flow_cat = gerry_abi::DEBUG_MASK_FLOW_FIELD.trailing_zeros() as u16;
                assert!(dbg_closed.prims[..cnt_closed]
                    .iter()
                    .any(|p| p.category == flow_cat && p.color_rgba8 == 0xFFFF_FF00));
                assert!(dbg_closed.prims[..cnt_closed]
                    .iter()
                    .any(|p| p.category == noise_cat && p.color_rgba8 == 0xFF33_66FF));

                // Move player directly in front of Door D at `(-1.0, 1.6, -3.0)` and breach
                {
                    let _l = lock_sim_host();
                    let sim = (*WORLD_SIM.0.get()).as_mut().unwrap();
                    if let Some(sw) = sim.slice.as_mut() {
                        sw.player.pos = [-1.0, 1.6, -3.0];
                        sw.player.prev_pos = sw.player.pos;
                    }
                    sim.camera.curr_pos = Vec3::new(-1.0, 1.6, -3.0);
                    sim.camera.prev_pos = sim.camera.curr_pos;
                }
                cmd.slots[0] = gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_SLICE_BREACH_DOOR,
                    flags: 0,
                    aux16: 0,
                    target: 0,
                    payload: gerry_abi::GameCommandPayload { raw_words: [0; 6] },
                };
                cmd.header.count = 1;
                let _ = sim_step_ticks(55);

                let dbg_open = sim_debug_draw_ptr()
                    .as_ref()
                    .expect("expected initialized DebugDrawBuffer");
                let cnt_open = dbg_open.header.count as usize;
                assert!(cnt_open > 0 && cnt_open <= gerry_abi::DEBUG_DRAW_MAX_PRIMITIVES);
                assert!(
                    dbg_open.prims[..cnt_open]
                        .iter()
                        .any(|p| p.category == noise_cat && p.color_rgba8 == 0xFF44_FF88),
                    "Expected clear emerald acoustic rays through breached vault door"
                );
            }
        }

        #[test]
        fn rapier_ai_velocity_sync_hierarchy_exclude_and_dim2_debug_offsets() {
            let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            unsafe {
                sim_scene_clear();
                let use_xy = cfg!(all(feature = "dim2", not(feature = "dim3")));
                if use_xy {
                    // Stage a minimal GCOL_FLAG_DIM2 scene far off-origin so `use_xy == true` & rays run in XY
                    let mat = gerry_abi::GcolMaterial::zeroed();
                    let shape = gerry_abi::GcolShape {
                        name_hash: 1,
                        kind: gerry_abi::GCOL_SHAPE_BOX,
                        material_id: 0,
                        flags: gerry_abi::GCOL_SHAPE_FLAG_PHYS
                            | gerry_abi::GCOL_SHAPE_FLAG_AXIS_ALIGNED,
                        group_id: 0,
                        box_ref: 0,
                        aabb_min: [-30.0, -30.0, -2.0],
                        aabb_max: [30.0, -28.0, 2.0],
                        ..gerry_abi::GcolShape::zeroed()
                    };
                    let gbox = gerry_abi::GcolBox {
                        center: [0.0, -29.0, 0.0],
                        half_extents: [30.0, 1.0, 2.0],
                        quat_xyzw: [0.0, 0.0, 0.0, 1.0],
                        angle_rad: 0.0,
                        _reserved: 0,
                    };
                    let align16 = |v: usize| (v + 15) & !15;
                    let dir_start = gerry_abi::GCOL_HEADER_BYTES;
                    let off_matl = align16(dir_start + 3 * gerry_abi::GcolSectionEntry::SIZE);
                    let off_shap = align16(off_matl + gerry_abi::GcolMaterial::SIZE);
                    let off_boxs = align16(off_shap + gerry_abi::GcolShape::SIZE);
                    let total = align16(off_boxs + gerry_abi::GcolBox::SIZE);
                    let entries = [
                        gerry_abi::GcolSectionEntry {
                            tag: gerry_abi::GCOL_TAG_MATL,
                            offset: off_matl as u32,
                            size: gerry_abi::GcolMaterial::SIZE as u32,
                            count: 1,
                        },
                        gerry_abi::GcolSectionEntry {
                            tag: gerry_abi::GCOL_TAG_SHAP,
                            offset: off_shap as u32,
                            size: gerry_abi::GcolShape::SIZE as u32,
                            count: 1,
                        },
                        gerry_abi::GcolSectionEntry {
                            tag: gerry_abi::GCOL_TAG_BOXS,
                            offset: off_boxs as u32,
                            size: gerry_abi::GcolBox::SIZE as u32,
                            count: 1,
                        },
                    ];
                    let hdr = gerry_abi::GcolHeader {
                        magic: gerry_abi::GCOL_MAGIC,
                        version_major: gerry_abi::GCOL_VERSION_MAJOR,
                        version_minor: 0,
                        flags: gerry_abi::GCOL_FLAG_DIM2,
                        section_count: 3,
                        header_bytes: gerry_abi::GCOL_HEADER_BYTES as u16,
                        total_bytes: total as u32,
                        shape_count: 1,
                        world_aabb_min: [-32.0, -32.0, -4.0],
                        world_aabb_max: [32.0, 32.0, 4.0],
                        payload_hash: 0,
                        cook_info: 0,
                        _reserved: 0,
                    };
                    let mut blob = vec![0u8; total];
                    let pod = |ptr: *const u8, len: usize| core::slice::from_raw_parts(ptr, len);
                    blob[..gerry_abi::GCOL_HEADER_BYTES].copy_from_slice(pod(
                        (&hdr as *const gerry_abi::GcolHeader) as *const u8,
                        gerry_abi::GCOL_HEADER_BYTES,
                    ));
                    for (i, e) in entries.iter().enumerate() {
                        let off = dir_start + i * gerry_abi::GcolSectionEntry::SIZE;
                        blob[off..off + gerry_abi::GcolSectionEntry::SIZE].copy_from_slice(pod(
                            (e as *const gerry_abi::GcolSectionEntry) as *const u8,
                            gerry_abi::GcolSectionEntry::SIZE,
                        ));
                    }
                    blob[off_matl..off_matl + gerry_abi::GcolMaterial::SIZE].copy_from_slice(pod(
                        (&mat as *const gerry_abi::GcolMaterial) as *const u8,
                        gerry_abi::GcolMaterial::SIZE,
                    ));
                    blob[off_shap..off_shap + gerry_abi::GcolShape::SIZE].copy_from_slice(pod(
                        (&shape as *const gerry_abi::GcolShape) as *const u8,
                        gerry_abi::GcolShape::SIZE,
                    ));
                    blob[off_boxs..off_boxs + gerry_abi::GcolBox::SIZE].copy_from_slice(pod(
                        (&gbox as *const gerry_abi::GcolBox) as *const u8,
                        gerry_abi::GcolBox::SIZE,
                    ));
                    let hash = gerry_abi::gcol_compute_blob_hash(&blob);
                    blob[48..56].copy_from_slice(&hash.to_le_bytes());
                    let dst = sim_scene_stage_alloc(blob.len() as u32);
                    assert!(!dst.is_null());
                    core::ptr::copy_nonoverlapping(blob.as_ptr(), dst, blob.len());
                    assert_eq!(sim_scene_commit(blob.len() as u32), GCOL_STATUS_OK);
                }

                let cfg = &mut *sim_config_ptr();
                *cfg = WorldConfig::initial();
                cfg.mode = gerry_abi::GAME_WORLD_MODE_EMPTY;
                cfg.flags = gerry_abi::WORLD_FLAG_AI_ENABLED
                    | gerry_abi::WORLD_FLAG_NAV_ENABLED
                    | gerry_abi::WORLD_FLAG_HIERARCHY_ENABLED;
                cfg.body_capacity = 16;
                cfg.dynamic_shape_count = 2;
                cfg.cohort_count = 1;
                cfg.seed = 42;
                cfg.gravity = [0.0, 0.0, 0.0];
                cfg.camera_pos = [0.0, 2.0, 10.0];
                cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];

                let bt = &mut *sim_build_tables_ptr();
                *bt = WorldBuildTables::zeroed();
                bt.shapes[0] = gerry_abi::DynamicShapeSpec {
                    kind: gerry_abi::DYNAMIC_SHAPE_SPHERE,
                    cohort_bucket: 0,
                    flags: gerry_abi::SHAPE_FLAG_LOCK_ROT_Y,
                    half_extents: [0.5, 0.5, 0.5],
                    density: 1.0,
                    friction: 0.2,
                    restitution: 0.0,
                    collision_groups_u32: 0xFFFF_FFFF,
                    phys_material: 1,
                };
                bt.shapes[1] = gerry_abi::DynamicShapeSpec {
                    kind: gerry_abi::DYNAMIC_SHAPE_BOX,
                    cohort_bucket: 0,
                    flags: gerry_abi::SHAPE_FLAG_KINEMATIC_POS,
                    half_extents: [1.0, 1.0, 1.0],
                    density: 1.0,
                    friction: 0.2,
                    restitution: 0.0,
                    collision_groups_u32: 0x0001_0000, // membership 1, filter 0 (`filter == Group::NONE`)!
                    phys_material: 0,
                };
                sim_init_configured();

                let e_ai = sim_entity_alloc();
                let e_target = sim_entity_alloc();
                let e_kin_zero = sim_entity_alloc();
                let e_child = sim_entity_alloc();
                assert_ne!(e_ai, GAME_NONE_ENTITY);

                let cmd = &mut *sim_cmd_ptr();
                cmd.header.magic = gerry_abi::GAME_CMD_MAGIC;
                cmd.header.abi_version = GERRY_ABI_VERSION;
                cmd.header.capacity = gerry_abi::GAME_CMD_CAPACITY as u32;
                let mut n_cmds = 0usize;
                let mut push = |c: gerry_abi::GameCommand| {
                    cmd.slots[n_cmds] = c;
                    n_cmds += 1;
                };

                // Spawn dynamic sleeping AI body at (-5, 0, 0) / XY (-5, 0) chasing target at (5, 0, 0)
                push(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_SPAWN_BODY,
                    flags: 0,
                    aux16: 0,
                    target: e_ai,
                    payload: gerry_abi::GameCommandPayload {
                        spawn: gerry_abi::SpawnPayload {
                            pos: if use_xy {
                                [-5.0, 0.0, 0.0]
                            } else {
                                [-5.0, 0.5, 0.0]
                            },
                            scale: 1.0,
                            tags: 0,
                            cohort_bucket: 0,
                            phys_material: 1,
                            spawn_flags: gerry_abi::SPAWN_FLAG_RENDERABLE
                                | gerry_abi::SPAWN_FLAG_SLEEPING,
                        },
                    },
                });
                // Parent dynamic target at (5, 0, 0) + child dynamic collider at (2, 0, 0)
                push(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_SPAWN_BODY,
                    flags: 0,
                    aux16: 0,
                    target: e_target,
                    payload: gerry_abi::GameCommandPayload {
                        spawn: gerry_abi::SpawnPayload {
                            pos: if use_xy {
                                [5.0, 0.0, 0.0]
                            } else {
                                [5.0, 0.5, 0.0]
                            },
                            scale: 1.0,
                            tags: 0,
                            cohort_bucket: 0,
                            phys_material: 1,
                            spawn_flags: gerry_abi::SPAWN_FLAG_RENDERABLE,
                        },
                    },
                });
                push(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_SPAWN_BODY,
                    flags: 0,
                    aux16: 0,
                    target: e_child,
                    payload: gerry_abi::GameCommandPayload {
                        spawn: gerry_abi::SpawnPayload {
                            pos: if use_xy {
                                [2.0, 0.0, 0.0]
                            } else {
                                [2.0, 0.5, 0.0]
                            },
                            scale: 1.0,
                            tags: 0,
                            cohort_bucket: 0,
                            phys_material: 1,
                            spawn_flags: gerry_abi::SPAWN_FLAG_RENDERABLE,
                        },
                    },
                });
                push(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_SET_PARENT,
                    flags: 0,
                    aux16: 0,
                    target: e_child,
                    payload: gerry_abi::GameCommandPayload {
                        raw_words: [e_target, 0, 0, 0, 0, 0],
                    },
                });
                // Kinematic `filter == 0` marker placed directly at (0, 0) between e_ai and e_target
                push(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_SPAWN_BODY,
                    flags: 0,
                    aux16: 1,
                    target: e_kin_zero,
                    payload: gerry_abi::GameCommandPayload {
                        spawn: gerry_abi::SpawnPayload {
                            pos: if use_xy {
                                [0.0, 0.0, 0.0]
                            } else {
                                [0.0, 0.5, 0.0]
                            },
                            scale: 1.0,
                            tags: 0,
                            cohort_bucket: 0,
                            phys_material: 0,
                            spawn_flags: gerry_abi::SPAWN_FLAG_RENDERABLE,
                        },
                    },
                });
                // Register e_ai as FULL AI agent targeting e_target
                push(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_AI_AGENT_SET,
                    flags: 0,
                    aux16: 1,
                    target: e_ai,
                    payload: gerry_abi::GameCommandPayload {
                        ai: gerry_abi::AiPayload {
                            pos: if use_xy {
                                [-5.0, 0.0, 0.0]
                            } else {
                                [-5.0, 0.5, 0.0]
                            },
                            scalar: 30.0,
                            arg0: gerry_abi::pack_ai_agent_word(
                                gerry_abi::AI_BRAIN_FSM,
                                1,
                                gerry_abi::AI_LOD_FULL,
                                gerry_abi::AI_AGENT_FLAG_USES_ATTACK_TOKENS,
                            ),
                            arg1: 0,
                        },
                    },
                });
                push(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_AI_MARK_TARGETABLE,
                    flags: 0,
                    aux16: 2,
                    target: e_target,
                    payload: gerry_abi::GameCommandPayload {
                        ai: gerry_abi::AiPayload {
                            pos: [0.0; 3],
                            scalar: 1.0,
                            arg0: 1,
                            arg1: 0,
                        },
                    },
                });
                push(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_AI_FACTION_RELATION,
                    flags: 1,
                    aux16: 1,
                    target: 0,
                    payload: gerry_abi::GameCommandPayload {
                        ai: gerry_abi::AiPayload {
                            pos: [0.0; 3],
                            scalar: 0.0,
                            arg0: 2,
                            arg1: gerry_abi::AI_RELATION_HOSTILE,
                        },
                    },
                });
                push(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_AI_SET_TARGET,
                    flags: 0,
                    aux16: 0,
                    target: e_ai,
                    payload: gerry_abi::GameCommandPayload {
                        ai: gerry_abi::AiPayload {
                            pos: if use_xy {
                                [5.0, 0.0, 0.0]
                            } else {
                                [5.0, 0.5, 0.0]
                            },
                            scalar: 0.0,
                            arg0: e_target,
                            arg1: 0,
                        },
                    },
                });
                push(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_AI_SET_DEBUG_MASK,
                    flags: 0,
                    aux16: 0,
                    target: 0,
                    payload: gerry_abi::GameCommandPayload {
                        ai: gerry_abi::AiPayload {
                            pos: [0.0; 3],
                            scalar: 0.0,
                            arg0: gerry_abi::DEBUG_MASK_LOD | gerry_abi::DEBUG_MASK_LOS,
                            arg1: GAME_NONE_ENTITY,
                        },
                    },
                });
                cmd.header.count = n_cmds as u32;

                let _ = sim_step_ticks(20);

                // 1. Rapier sleeping dynamic AI body must have been woken by desired_vel and moved toward +X!
                let ai_idx = {
                    let _l = lock_sim_host();
                    let sim = (*WORLD_SIM.0.get()).as_ref().unwrap();
                    sim.entities.as_ref().unwrap().index_of_live(e_ai).unwrap()
                };
                let pos_after = (*AOSOA_WORLD.0.get()).entity_position(ai_idx);
                assert!(
                    pos_after[0] > -4.5,
                    "Rapier sleeping AI body should wake and move toward +X via sync_ai_velocities, got {:?}",
                    pos_after
                );

                // 2. Raycast with PQ_FLAG_DYNAMIC_ONLY & exclude_entity = e_target skips e_kin_zero AND e_child descendant, hitting e_ai (from +10 -> -X)!
                let mut hit = gerry_abi::PhysicsQueryHit::zeroed();
                let found = sim_physics_raycast(
                    10.0,
                    if use_xy { 0.0 } else { 0.5 },
                    0.0,
                    -1.0,
                    0.0,
                    0.0,
                    30.0,
                    (gerry_abi::PQ_FLAG_DYNAMIC_ONLY | gerry_abi::PQ_FLAG_SOLID) as u32,
                    0,
                    e_target,
                    &mut hit as *mut gerry_abi::PhysicsQueryHit as *mut f32,
                );
                assert_eq!(found, 1);
                assert_eq!(
                    hit.entity_handle, e_ai,
                    "PQ_FLAG_DYNAMIC_ONLY must skip filter==0 kinematic marker AND descendant e_child when excluding parent e_target"
                );

                // 3. Check debug draw LOD/LOS primitive coordinates preserve XY under dim2 vs Y-up under dim3
                let dbg = sim_debug_draw_ptr()
                    .as_ref()
                    .expect("expected initialized DebugDrawBuffer");
                let cnt = dbg.header.count as usize;
                let lod_cat = gerry_abi::DEBUG_MASK_LOD.trailing_zeros() as u16;
                let lod_prim = dbg.prims[..cnt]
                    .iter()
                    .find(|p| p.category == lod_cat)
                    .expect("expected LOD debug primitive");
                if use_xy {
                    assert!(
                        (lod_prim.p0[1] - pos_after[1]).abs() < 1.0e-3 && lod_prim.p0[2] > 0.1,
                        "dim2 LOD debug marker should offset Z (+0.25), not Y: {:?}",
                        lod_prim.p0
                    );
                } else {
                    assert!(lod_prim.p0[1] > pos_after[1] + 1.5);
                }

                sim_scene_clear();
            }
        }

        #[test]
        fn feature_render_entity_meta_zeroed_bss_and_abi_invariants() {
            // 1. GERRY_ABI_VERSION is v4.0 (0x0004_0000) and AiWorld <= 2,595,000 B
            assert_eq!(GERRY_ABI_VERSION, 0x0004_0000);
            assert_eq!(sim_abi_version(), 0x0004_0000);
            assert_eq!(FEATURE_RENDER_ENTITY_META, 11);
            assert_eq!(RENDER_META_ABI_VERSION, 0x0001_0000);
            assert!(core::mem::size_of::<crate::ai::AiWorld>() <= 2_595_000);

            // 2. RenderEntityMetaBuffer is 256 KiB, 64B-aligned, strictly all-zero (.bss)
            assert_eq!(
                core::mem::size_of::<RenderEntityMetaBuffer>(),
                RENDER_MAX_INSTANCES * 4
            );
            assert_eq!(core::mem::align_of::<RenderEntityMetaBuffer>(), 64);
            let zero_meta = RenderEntityMetaBuffer::zeroed();
            let meta_bytes = unsafe {
                core::slice::from_raw_parts(
                    (&zero_meta as *const RenderEntityMetaBuffer) as *const u8,
                    core::mem::size_of::<RenderEntityMetaBuffer>(),
                )
            };
            assert!(
                meta_bytes.iter().all(|&b| b == 0),
                "RenderEntityMetaBuffer::zeroed() must contain 0 non-zero bytes so static lands in .bss!"
            );

            // 3. Verify feature table registration after sim_init() + compacted entity meta
            let _guard = C_ABI_TEST_LOCK.lock().unwrap();
            sim_init();
            unsafe {
                let ft = core::slice::from_raw_parts(
                    sim_feature_table_ptr(),
                    sim_feature_table_len() as usize,
                );
                let entry = ft
                    .iter()
                    .find(|e| e.feature_id == FEATURE_RENDER_ENTITY_META)
                    .expect("FEATURE_RENDER_ENTITY_META must be registered in sim_feature_table");
                assert_eq!(entry.version, RENDER_META_ABI_VERSION);
                assert_eq!(entry.len, (RENDER_MAX_INSTANCES * 4) as u32);
                assert_eq!(entry.ptr % 64, 0);
                assert_eq!(entry.ptr, (RENDER_ENTITY_META.0.get() as usize) as u32);

                let hdr = *sim_render_header_ptr();
                assert!(hdr.visible_instance_count > 0);
                let aosoa = &*AOSOA_WORLD.0.get();
                let meta_buf = &(*RENDER_ENTITY_META.0.get()).0;
                let inst_buf = &*RENDER_INSTANCES.0.get();
                for dst in 0..(hdr.visible_instance_count as usize).min(256) {
                    let word = meta_buf[dst];
                    let eid = word & gerry_abi::RENDER_ENTITY_META_INDEX_MASK;
                    let epoch = (word >> gerry_abi::RENDER_ENTITY_META_EPOCH_SHIFT) as u16;
                    assert!((eid as usize) < WORLD_MAX_ENTITIES);
                    assert_eq!(epoch, aosoa.pose_epoch[eid as usize]);
                    assert!(epoch >= 1);
                    let pos = aosoa.entity_position(eid);
                    assert!(
                        (inst_buf[dst].pos_scale[0] - pos[0]).abs() < 1.0e-3
                            && (inst_buf[dst].pos_scale[1] - pos[1]).abs() < 1.0e-3
                            && (inst_buf[dst].pos_scale[2] - pos[2]).abs() < 1.0e-3
                    );
                }
            }
        }

        #[test]
        fn aosoa_pose_epoch_and_frustum_cull_scatter_entity_meta() {
            let mut world = new_test_world();
            assert_eq!(world.pose_epoch[5], 0);
            assert_eq!(world.pose_epoch[12], 0);

            // Spawn visible entities 5 (bucket 0) and 12 (bucket 3), plus offscreen entity 9 (bucket 0)
            world.spawn_entity_at(
                5,
                [-1.5, 0.0, -12.0],
                [0.0, 0.0, 0.0, 1.0],
                1.0,
                0.5,
                [0.0; 3],
                0.0,
                0,
                true,
            );
            assert_eq!(world.pose_epoch[5], 1);

            world.spawn_entity_at(
                9,
                [0.0, 0.0, 40.0], // Behind camera at origin looking -Z -> culled!
                [0.0, 0.0, 0.0, 1.0],
                1.0,
                0.5,
                [0.0; 3],
                0.0,
                0,
                true,
            );
            assert_eq!(world.pose_epoch[9], 1);

            world.spawn_entity_at(
                12,
                [2.5, 1.0, -15.0],
                [0.0, 0.0, 0.0, 1.0],
                1.0,
                0.5,
                [0.0; 3],
                0.0,
                3,
                true,
            );
            assert_eq!(world.pose_epoch[12], 1);

            // Teleport entity 12 -> bumps epoch 1 -> 2
            world.teleport_entity(12, [3.5, 1.0, -14.0], [0.0, 0.0, 0.0, 1.0], true);
            assert_eq!(world.pose_epoch[12], 2);

            // Hierarchy pose write: snap_prev=false keeps epoch 2; snap_prev=true bumps 2 -> 3
            world.write_hierarchy_pose(12, [3.5, 1.0, -14.0], [0.0, 0.0, 0.0, 1.0], 1.0, false);
            assert_eq!(world.pose_epoch[12], 2);
            world.write_hierarchy_pose(12, [4.5, 1.0, -14.0], [0.0, 0.0, 0.0, 1.0], 1.0, true);
            assert_eq!(world.pose_epoch[12], 3);

            // Despawn entity 9 and re-spawn in frustum -> epoch bumps on despawn (1 -> 2) and spawn (2 -> 3)
            world.despawn_entity(9);
            assert_eq!(world.pose_epoch[9], 2);
            world.spawn_entity_at(
                9,
                [0.5, -1.0, -10.0],
                [0.0, 0.0, 0.0, 1.0],
                1.0,
                0.5,
                [0.0; 3],
                0.0,
                0,
                true,
            );
            assert_eq!(world.pose_epoch[9], 3);

            // Toggle renderable off/on on entity 5 -> bumps 1 -> 2 -> 3
            world.set_renderable(5, false);
            assert_eq!(world.pose_epoch[5], 2);
            world.set_renderable(5, false); // Idempotent -> no bump
            assert_eq!(world.pose_epoch[5], 2);
            world.set_renderable(5, true);
            assert_eq!(world.pose_epoch[5], 3);

            // Despawn entity 5 cleanly -> epoch 3 -> 4 and culled from output
            world.despawn_entity(5);
            assert_eq!(world.pose_epoch[5], 4);

            let frustum = FrustumPlanes::from_camera(
                Vec3::ZERO,
                Quat::IDENTITY,
                65.0f32.to_radians(),
                16.0 / 9.0,
                0.1,
                100.0,
                0.0,
            );
            let mut arena = new_test_arena();
            let mut out_inst: Box<[RenderInstanceRecord; RENDER_MAX_INSTANCES]> =
                unsafe { alloc_boxed_zeroed() };
            let mut out_meta: Box<[u32; RENDER_MAX_INSTANCES]> = unsafe { alloc_boxed_zeroed() };
            let mut out_bkt = [RenderBucketDescriptor::zeroed(); RENDER_MAX_BUCKETS];

            let (vis, bkts) =
                crate::simd_kernels::cull_and_compact_visible_instances_with_anim_and_meta(
                    &world,
                    &frustum,
                    0.5,
                    [0.0; 3],
                    &mut arena,
                    &mut out_inst,
                    &mut out_bkt,
                    Some(&mut out_meta),
                    None,
                    None,
                    None,
                );
            assert_eq!(vis, 2);
            assert_eq!(bkts, 2);
            // Bucket 0 -> entity 9 (epoch 3); Bucket 3 -> entity 12 (epoch 3)
            assert_eq!(out_meta[0], gerry_abi::pack_render_entity_meta(9, 3));
            assert_eq!(out_meta[1], gerry_abi::pack_render_entity_meta(12, 3));
            assert!((out_inst[0].pos_scale[0] - 0.5).abs() < 1.0e-5);
            assert!((out_inst[1].pos_scale[0] - 4.5).abs() < 1.0e-5);
        }

        #[test]
        fn configured_world_c_abi_updates_render_entity_meta_on_spawn_teleport_and_despawn() {
            let _guard = C_ABI_TEST_LOCK.lock().unwrap();
            unsafe {
                sim_scene_clear();
                let cfg = &mut *sim_config_ptr();
                *cfg = gerry_abi::WorldConfig::initial();
                cfg.mode = gerry_abi::GAME_WORLD_MODE_EMPTY;
                cfg.flags = gerry_abi::WORLD_FLAG_BUILTIN_PLAYER;
                cfg.body_capacity = 16;
                cfg.dynamic_shape_count = 1;
                cfg.cohort_count = 1;
                cfg.seed = 7;
                cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];
                let tables = &mut *sim_build_tables_ptr();
                *tables = gerry_abi::WorldBuildTables::zeroed();
                tables.shapes[0] = gerry_abi::DynamicShapeSpec {
                    kind: gerry_abi::DYNAMIC_SHAPE_SPHERE,
                    phys_material: 0,
                    cohort_bucket: 0,
                    flags: 0,
                    half_extents: [0.5, 0.5, 0.5],
                    density: 1.0,
                    friction: 0.5,
                    restitution: 0.0,
                    collision_groups_u32: 0,
                };
                sim_init_configured();

                let ft = core::slice::from_raw_parts(
                    sim_feature_table_ptr(),
                    sim_feature_table_len() as usize,
                );
                assert!(ft.iter().any(|e| {
                    e.feature_id == FEATURE_RENDER_ENTITY_META
                        && e.version == RENDER_META_ABI_VERSION
                }));

                let e_handle = sim_entity_alloc();
                assert_ne!(e_handle, GAME_NONE_ENTITY);
                let e_slot = (*WORLD_SIM.0.get())
                    .as_ref()
                    .unwrap()
                    .entities
                    .as_ref()
                    .unwrap()
                    .index_of_live(e_handle)
                    .unwrap();

                let push_cmd = |cmd: gerry_abi::GameCommand| {
                    let buf = &mut *sim_cmd_ptr();
                    if buf.header.magic != gerry_abi::GAME_CMD_MAGIC {
                        buf.header.magic = gerry_abi::GAME_CMD_MAGIC;
                        buf.header.abi_version = GERRY_ABI_VERSION;
                        buf.header.capacity = gerry_abi::GAME_CMD_CAPACITY as u32;
                        buf.header.count = 0;
                    }
                    let idx = buf.header.count as usize;
                    buf.slots[idx] = cmd;
                    buf.header.count = (idx + 1) as u32;
                };

                // 1. Spawn visible entity dead-center in front of default camera `(0, 7.5, 30)`
                push_cmd(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_SPAWN_BODY,
                    flags: 0,
                    aux16: 0,
                    target: e_handle,
                    payload: gerry_abi::GameCommandPayload {
                        spawn: gerry_abi::SpawnPayload {
                            pos: [0.0, 2.0, 0.0],
                            scale: 1.0,
                            tags: 1,
                            cohort_bucket: 0,
                            phys_material: 0,
                            spawn_flags: gerry_abi::SPAWN_FLAG_RENDERABLE,
                        },
                    },
                });
                let _ = sim_step_frame(1.0 / 60.0);
                assert_eq!(sim_visible_instance_count(), 1);
                let word1 = (*RENDER_ENTITY_META.0.get()).0[0];
                let epoch1 = (word1 >> gerry_abi::RENDER_ENTITY_META_EPOCH_SHIFT) as u16;
                assert_eq!(word1 & gerry_abi::RENDER_ENTITY_META_INDEX_MASK, e_slot);
                assert_eq!(epoch1, 1);

                // 2. Teleport entity -> epoch bumps to 2
                push_cmd(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_TELEPORT,
                    flags: 0,
                    aux16: 0,
                    target: e_handle,
                    payload: gerry_abi::GameCommandPayload {
                        pose: gerry_abi::PoseQuatPayload {
                            pos: [1.0, 2.5, 0.0],
                            quat_snorm16: [0, 0, 0, i16::MAX],
                            _reserved: 0,
                        },
                    },
                });
                let _ = sim_step_frame(1.0 / 60.0);
                assert_eq!(sim_visible_instance_count(), 1);
                let word2 = (*RENDER_ENTITY_META.0.get()).0[0];
                assert_eq!(word2, gerry_abi::pack_render_entity_meta(e_slot, 2));

                // 3. Despawn entity -> visible count drops to 0 and pose_epoch bumps to 3
                push_cmd(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_DESPAWN,
                    flags: 0,
                    aux16: 0,
                    target: e_handle,
                    payload: gerry_abi::GameCommandPayload { raw_words: [0; 6] },
                });
                let _ = sim_step_frame(1.0 / 60.0);
                assert_eq!(sim_visible_instance_count(), 0);
                assert_eq!((*AOSOA_WORLD.0.get()).pose_epoch[e_slot as usize], 3);
            }
        }

        #[test]
        fn feature_polish_zeroed_bss_lazy_init_and_abi_invariants() {
            assert_eq!(PolishSnapshot::SIZE, 512);
            assert_eq!(PolishSnapshot::ALIGN, 64);
            assert_eq!(PolishCmdRingBuffer::SIZE, 2_064);
            assert_eq!(PolishCmdRingBuffer::ALIGN, 16);
            assert!(core::mem::size_of::<PolishWorld>() <= 131_072);
            assert!(core::mem::size_of::<AoSoAWorld>() <= 4_600_000);
            assert!(core::mem::size_of::<crate::ai::AiWorld>() <= 2_595_000);

            let zero_snap = PolishSnapshot::zeroed();
            let snap_bytes = unsafe {
                core::slice::from_raw_parts(
                    (&zero_snap as *const PolishSnapshot) as *const u8,
                    PolishSnapshot::SIZE,
                )
            };
            assert!(
                snap_bytes.iter().all(|&b| b == 0),
                "PolishSnapshot::zeroed() must contain 0 non-zero bytes (.bss)"
            );

            let zero_ring = PolishCmdRingBuffer::zeroed();
            let ring_bytes = unsafe {
                core::slice::from_raw_parts(
                    (&zero_ring as *const PolishCmdRingBuffer) as *const u8,
                    PolishCmdRingBuffer::SIZE,
                )
            };
            assert!(
                ring_bytes.iter().all(|&b| b == 0),
                "PolishCmdRingBuffer::zeroed() must contain 0 non-zero bytes (.bss)"
            );

            let _guard = C_ABI_TEST_LOCK.lock().unwrap();
            unsafe {
                sim_scene_clear();
                // 1. Disabled by default in Stress mode -> FEATURE_POLISH absent and 0 B Polish heap
                sim_init();
                let ft_stress = core::slice::from_raw_parts(
                    sim_feature_table_ptr(),
                    sim_feature_table_len() as usize,
                );
                assert!(!ft_stress.iter().any(|e| e.feature_id == FEATURE_POLISH));
                assert!((*WORLD_SIM.0.get()).as_ref().unwrap().polish.is_none());

                // 2. Empty mode without WORLD_FLAG_POLISH_ENABLED -> FEATURE_POLISH absent
                let cfg = &mut *sim_config_ptr();
                *cfg = WorldConfig::initial();
                cfg.mode = gerry_abi::GAME_WORLD_MODE_EMPTY;
                cfg.flags = gerry_abi::WORLD_FLAG_BUILTIN_PLAYER;
                cfg.body_capacity = 8;
                cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];
                *sim_build_tables_ptr() = WorldBuildTables::zeroed();
                sim_init_configured();
                let heap_without_polish = sim_heap_used_bytes();
                let ft_no_polish = core::slice::from_raw_parts(
                    sim_feature_table_ptr(),
                    sim_feature_table_len() as usize,
                );
                assert!(!ft_no_polish.iter().any(|e| e.feature_id == FEATURE_POLISH));

                // 3. Enabled via WORLD_FLAG_POLISH_ENABLED -> FEATURE_POLISH = 12 present + exports work
                cfg.flags =
                    gerry_abi::WORLD_FLAG_BUILTIN_PLAYER | gerry_abi::WORLD_FLAG_POLISH_ENABLED;
                sim_init_configured();
                let heap_with_polish = sim_heap_used_bytes();
                assert!(
                    heap_with_polish
                        >= heap_without_polish + core::mem::size_of::<PolishWorld>() as u32,
                    "Expected PolishWorld heap accounting"
                );
                let ft_polish = core::slice::from_raw_parts(
                    sim_feature_table_ptr(),
                    sim_feature_table_len() as usize,
                );
                let entry = ft_polish
                    .iter()
                    .find(|e| e.feature_id == FEATURE_POLISH)
                    .expect(
                        "FEATURE_POLISH must be registered when WORLD_FLAG_POLISH_ENABLED is set",
                    );
                assert_eq!(entry.version, POLISH_ABI_VERSION);
                assert_eq!(entry.len, PolishSnapshot::SIZE as u32);
                assert_eq!(entry.ptr % 64, 0);
                assert_eq!(entry.ptr, polish_snapshot_ptr() as usize as u32);

                let snap0 = *POLISH_SNAPSHOT.0.get();
                assert_eq!(snap0.magic, POLISH_MAGIC);
                assert_eq!(snap0.version, POLISH_ABI_VERSION);
                assert_ne!(snap0.flags & POLISH_SNAPSHOT_FLAG_ENABLED, 0);

                let ring_ptr = polish_cmd_ring_ptr();
                assert_eq!(ring_ptr, POLISH_CMD_RING.0.get());
                assert_eq!(
                    (*POLISH_CMD_RING.0.get()).header.magic,
                    POLISH_CMD_RING_MAGIC
                );

                // Boot + Compile monitor + Invalid input sanitization
                assert_eq!(polish_record_compile_stage(999, 5), 0);
                assert_eq!(
                    polish_record_compile_stage(gerry_abi::POLISH_COMPILE_STAGE_MESH_LOAD, 3),
                    3
                );
                assert_eq!(
                    polish_boot_advance(gerry_abi::POLISH_BOOT_PHASE_PIPELINE_WARMUP, 8_500, 0),
                    8_500
                );
                assert_eq!(polish_boot_advance(999, 15_000, 1), 8_500);
                assert_eq!(
                    polish_record_compile_stage(
                        gerry_abi::POLISH_COMPILE_STAGE_RUNTIME_DRAW_MISS,
                        2
                    ),
                    2
                );
                let snap1 = *POLISH_SNAPSHOT.0.get();
                assert_eq!(snap1.compile_mesh_load, 3);
                assert_eq!(snap1.compile_draw_miss, 2);
                assert_ne!(snap1.flags & POLISH_SNAPSHOT_FLAG_CURTAIN_DROPPED, 0);

                // Residency configure + touch/flush + complete + cancel
                assert_eq!(polish_residency_configure(100, 1, 1), 100);
                let emitted = polish_residency_touch_and_plan(
                    77,
                    4096,
                    gerry_abi::POLISH_RESIDENCY_FLAG_GLB_MESH,
                    1,
                    0x0002_0000,
                    1,
                );
                assert_eq!(emitted, 1);
                let ring = *POLISH_CMD_RING.0.get();
                assert_eq!(ring.header.count, 1);
                assert_eq!(ring.cmds[0].asset_id, 77);
                assert_eq!(ring.cmds[0].op, gerry_abi::POLISH_RESIDENCY_OP_LOAD);
                assert_eq!(ring.cmds[0].target_tier, 1);
                let snap2 = *POLISH_SNAPSHOT.0.get();
                assert_eq!(snap2.pending_cmd_count, 1);
                assert_eq!(snap2.residency_in_flight, 1);

                assert_eq!(polish_residency_complete(77, 4096, 1, 0, 1), 1);
                let snap3 = *POLISH_SNAPSHOT.0.get();
                assert_eq!(snap3.vram_used_kib, 4);
                assert_eq!(snap3.residency_in_flight, 0);

                // Touch second asset, flush, cancel (`ok = 0`)
                assert_eq!(polish_residency_touch_and_plan(88, 2048, 0, 0, 100, 1), 1);
                assert_eq!(polish_residency_complete(88, 0, 0, 0, 0), 1);
                assert_eq!((*POLISH_SNAPSHOT.0.get()).residency_in_flight, 0);

                // 4. Lazy initialization via GAME_OP_POLISH_* command when flag initially 0
                cfg.flags = gerry_abi::WORLD_FLAG_BUILTIN_PLAYER;
                sim_init_configured();
                let buf = &mut *sim_cmd_ptr();
                buf.header.magic = gerry_abi::GAME_CMD_MAGIC;
                buf.header.abi_version = GERRY_ABI_VERSION;
                buf.header.capacity = gerry_abi::GAME_CMD_CAPACITY as u32;
                buf.slots[0] = gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_POLISH_SET_GOVERNOR_CFG,
                    flags: 0,
                    aux16: 0,
                    target: 0,
                    payload: gerry_abi::GameCommandPayload {
                        polish_gov: gerry_abi::PolishGovernorCfgPayload {
                            mode: gerry_abi::POLISH_GOVERNOR_MODE_AUTO_ALL,
                            flags: 0,
                            render_scale_min_q8: 0,
                            target_frame_us: 16_667,
                            downgrade_frames: 10,
                            upgrade_frames: 20,
                            cooldown_frames: 5,
                            lod_bias_min_q8: 0,
                            lod_bias_max_q8: 0,
                            vfx_budget_min_q8: 0,
                            vram_budget_kib: 65_536,
                        },
                    },
                };
                buf.header.count = 1;
                let _ = sim_step_ticks(1);
                let ft_lazy = core::slice::from_raw_parts(
                    sim_feature_table_ptr(),
                    sim_feature_table_len() as usize,
                );
                assert!(ft_lazy.iter().any(|e| e.feature_id == FEATURE_POLISH));
                assert_eq!((*POLISH_SNAPSHOT.0.get()).vram_budget_kib, 65_536);
            }
        }

        #[test]
        fn polish_deterministic_state_hash_invariance_under_varying_frame_timings() {
            let _guard = C_ABI_TEST_LOCK.lock().unwrap();
            let run_with_frame_time = |frame_us: u32, gpu_us: u32| -> (u32, u32, u16) {
                unsafe {
                    sim_scene_clear();
                    let cfg = &mut *sim_config_ptr();
                    *cfg = WorldConfig::initial();
                    cfg.mode = gerry_abi::GAME_WORLD_MODE_EMPTY;
                    cfg.flags =
                        gerry_abi::WORLD_FLAG_BUILTIN_PLAYER | gerry_abi::WORLD_FLAG_POLISH_ENABLED;
                    cfg.body_capacity = 16;
                    cfg.dynamic_shape_count = 1;
                    cfg.cohort_count = 1;
                    cfg.seed = 777;
                    cfg.gravity = [0.0, -9.81, 0.0];
                    cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];
                    let tables = &mut *sim_build_tables_ptr();
                    *tables = WorldBuildTables::zeroed();
                    tables.shapes[0] = gerry_abi::DynamicShapeSpec {
                        kind: gerry_abi::DYNAMIC_SHAPE_SPHERE,
                        phys_material: 0,
                        cohort_bucket: 0,
                        flags: 0,
                        half_extents: [0.5, 0.5, 0.5],
                        density: 1.0,
                        friction: 0.5,
                        restitution: 0.4,
                        collision_groups_u32: 0,
                    };
                    sim_init_configured();

                    let cmd_buf = &mut *sim_cmd_ptr();
                    cmd_buf.header.magic = gerry_abi::GAME_CMD_MAGIC;
                    cmd_buf.header.abi_version = GERRY_ABI_VERSION;
                    cmd_buf.header.capacity = gerry_abi::GAME_CMD_CAPACITY as u32;
                    cmd_buf.slots[0] = gerry_abi::GameCommand {
                        opcode: gerry_abi::GAME_OP_POLISH_SET_GOVERNOR_CFG,
                        flags: 0,
                        aux16: 0,
                        target: 0,
                        payload: gerry_abi::GameCommandPayload {
                            polish_gov: gerry_abi::PolishGovernorCfgPayload {
                                mode: gerry_abi::POLISH_GOVERNOR_MODE_AUTO_ALL,
                                flags: 0,
                                render_scale_min_q8: 171,
                                target_frame_us: 16_667,
                                downgrade_frames: 5,
                                upgrade_frames: 30,
                                cooldown_frames: 2,
                                lod_bias_min_q8: 192,
                                lod_bias_max_q8: 384,
                                vfx_budget_min_q8: 64,
                                vram_budget_kib: 0,
                            },
                        },
                    };
                    let e = sim_entity_alloc();
                    cmd_buf.slots[1] = gerry_abi::GameCommand {
                        opcode: gerry_abi::GAME_OP_SPAWN_BODY,
                        flags: 0,
                        aux16: 0,
                        target: e,
                        payload: gerry_abi::GameCommandPayload {
                            spawn: gerry_abi::SpawnPayload {
                                pos: [0.0, 4.0, -5.0],
                                scale: 1.0,
                                tags: 1,
                                cohort_bucket: 0,
                                phys_material: 0,
                                spawn_flags: gerry_abi::SPAWN_FLAG_RENDERABLE,
                            },
                        },
                    };
                    cmd_buf.header.count = 2;

                    for _ in 0..30 {
                        let _ = polish_record_frame_timing(frame_us, 1_000, gpu_us);
                        let _ = sim_step_frame(1.0 / 60.0);
                    }
                    (
                        sim_state_hash_lo(),
                        sim_state_hash_hi(),
                        (*POLISH_SNAPSHOT.0.get()).render_scale_q8,
                    )
                }
            };

            let (lo_fast, hi_fast, scale_fast) = run_with_frame_time(8_000, 6_000);
            let (lo_slow, hi_slow, scale_slow) = run_with_frame_time(45_000, 40_000);
            assert_eq!((lo_fast, hi_fast), (lo_slow, hi_slow));
            assert_eq!(scale_fast, 256);
            if cfg!(feature = "deterministic") {
                assert_eq!(scale_slow, 256);
            } else {
                assert!(
                    scale_slow < 256,
                    "Expected governor to scale down on slow GPU"
                );
            }
        }

        #[test]
        fn polish_sse_lod_buckets_hysteresis_subpixel_cull_lock_cull_and_pose_epoch() {
            let _guard = C_ABI_TEST_LOCK.lock().unwrap();
            unsafe {
                sim_scene_clear();
                let cfg = &mut *sim_config_ptr();
                *cfg = WorldConfig::initial();
                cfg.mode = gerry_abi::GAME_WORLD_MODE_EMPTY;
                cfg.flags = gerry_abi::WORLD_FLAG_POLISH_ENABLED;
                cfg.body_capacity = 32;
                cfg.dynamic_shape_count = 1;
                cfg.cohort_count = 4;
                cfg.seed = 333;
                cfg.camera_pos = [0.0, 2.0, 0.0];
                cfg.camera_quat = [0.0, 0.0, 0.0, 1.0];
                let tables = &mut *sim_build_tables_ptr();
                *tables = WorldBuildTables::zeroed();
                tables.shapes[0] = gerry_abi::DynamicShapeSpec {
                    kind: gerry_abi::DYNAMIC_SHAPE_SPHERE,
                    phys_material: 0,
                    cohort_bucket: 0,
                    flags: 0,
                    half_extents: [0.5, 0.5, 0.5],
                    density: 1.0,
                    friction: 0.5,
                    restitution: 0.0,
                    collision_groups_u32: 0,
                };
                for b in 0..4u32 {
                    tables.cohorts[b as usize] = gerry_abi::CohortArchetype {
                        mesh_id: 100 + b,
                        material_id: 10 + b,
                        flags: 0,
                        ai_word: 0,
                        bound_radius: 0.0,
                        lod_policy: 0,
                        _reserved: [0; 2],
                    };
                }
                sim_init_configured();

                let push_cmd = |cmd: gerry_abi::GameCommand| {
                    let buf = &mut *sim_cmd_ptr();
                    if buf.header.magic != gerry_abi::GAME_CMD_MAGIC {
                        buf.header.magic = gerry_abi::GAME_CMD_MAGIC;
                        buf.header.abi_version = GERRY_ABI_VERSION;
                        buf.header.capacity = gerry_abi::GAME_CMD_CAPACITY as u32;
                        buf.header.count = 0;
                    }
                    let idx = buf.header.count as usize;
                    buf.slots[idx] = cmd;
                    buf.header.count = (idx + 1) as u32;
                };

                // Configure projection (`eff_height=1000, tan_half_fov=0.5 => px_per_m=1000`) & bucket specs:
                // Bucket 2: errors [0, 0.05, 0.15] => LOD0 < 50m, LOD1 [50..150m), LOD2 >= 150m
                // Bucket 3: tiny radius 0.2m + subpixel_min_px=1.5 => culled at 300m (`2*r_px ~= 1.33 < 1.5`)
                push_cmd(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_POLISH_SET_CULL_POLICY,
                    flags: 0,
                    aux16: 0,
                    target: 0,
                    payload: gerry_abi::GameCommandPayload {
                        polish_cull: gerry_abi::PolishCullPolicyPayload {
                            viewport_height_px: 1000.0,
                            tan_half_fov_y: 0.5,
                            subpixel_min_px: 1.5,
                            hysteresis_ratio: 0.20,
                            policy_flags: gerry_abi::POLISH_CULL_POLICY_FLAG_SUBPIXEL
                                | gerry_abi::POLISH_CULL_POLICY_FLAG_PER_ENTITY_LOD
                                | gerry_abi::POLISH_CULL_POLICY_FLAG_FORCE_EVAL,
                            min_dwell_frames: 16,
                        },
                    },
                });
                push_cmd(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_POLISH_SET_BUCKET_LOD_SPEC,
                    flags: 0,
                    aux16: 2000,
                    target: 2,
                    payload: gerry_abi::GameCommandPayload {
                        polish_lod: gerry_abi::PolishBucketLodSpec {
                            bound_radius: 1.0,
                            simplify_scale: 1.0,
                            lod1_error: 0.05,
                            lod2_error: 0.15,
                            subpixel_min_px: 1.5,
                            max_distance: 0.0,
                        },
                    },
                });
                push_cmd(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_POLISH_SET_BUCKET_LOD_SPEC,
                    flags: 0,
                    aux16: 2000,
                    target: 3,
                    payload: gerry_abi::GameCommandPayload {
                        polish_lod: gerry_abi::PolishBucketLodSpec {
                            bound_radius: 0.2,
                            simplify_scale: 1.0,
                            lod1_error: 0.05,
                            lod2_error: 0.15,
                            subpixel_min_px: 1.5,
                            max_distance: 0.0,
                        },
                    },
                });

                let e_near = sim_entity_alloc(); // bucket 2 @ z=-20 -> LOD 0
                let e_mid = sim_entity_alloc(); // bucket 2 @ z=-80 -> LOD 1
                let e_b3_near = sim_entity_alloc(); // bucket 3 @ z=-10 -> LOD 0 (non-colliding with bucket 2!)
                let e_tiny = sim_entity_alloc(); // bucket 3 @ z=-290 -> sub-pixel culled!
                for (e, b, x, z) in [
                    (e_near, 2u8, 0.0f32, -20.0f32),
                    (e_mid, 2u8, 5.0f32, -80.0f32),
                    (e_b3_near, 3u8, -5.0f32, -10.0f32),
                    (e_tiny, 3u8, 10.0f32, -290.0f32),
                ] {
                    push_cmd(gerry_abi::GameCommand {
                        opcode: gerry_abi::GAME_OP_SPAWN_BODY,
                        flags: 0,
                        aux16: 0,
                        target: e,
                        payload: gerry_abi::GameCommandPayload {
                            spawn: gerry_abi::SpawnPayload {
                                pos: [x, 2.0, z],
                                scale: 1.0,
                                tags: 1,
                                cohort_bucket: b,
                                phys_material: 0,
                                spawn_flags: gerry_abi::SPAWN_FLAG_RENDERABLE
                                    | gerry_abi::SPAWN_FLAG_SLEEPING,
                            },
                        },
                    });
                }
                let _ = sim_step_frame(1.0 / 60.0);

                // e_tiny must be sub-pixel culled -> 3 visible instances across 3 non-colliding buckets!
                assert_eq!(sim_visible_instance_count(), 3);
                assert_eq!(sim_active_bucket_count(), 3);
                let snap = *POLISH_SNAPSHOT.0.get();
                assert_eq!(snap.subpixel_culled_count, 1);
                let bkts = *RENDER_BUCKETS.0.get();
                assert_eq!((bkts[0].mesh_id(), snap.bucket_lod_tier[0]), (102, 0));
                assert_eq!((bkts[1].mesh_id(), snap.bucket_lod_tier[1]), (102, 1));
                assert_eq!((bkts[2].mesh_id(), snap.bucket_lod_tier[2]), (103, 0));
                assert_eq!(snap.bucket_lod_tier[3], 255);

                // Oscillate camera +/-0.1m around LOD0/1 boundary (`d = 50m -> dist_cam = 51m`)
                // across 300 frames: <= 1 transition and pose_epoch MUST NOT increment!
                let slot_near = (*WORLD_SIM.0.get())
                    .as_ref()
                    .unwrap()
                    .entities
                    .as_ref()
                    .unwrap()
                    .index_of_live(e_near)
                    .unwrap() as usize;
                let epoch_before = (*AOSOA_WORLD.0.get()).pose_epoch[slot_near];

                let mut near_transitions = 0u32;
                let mut prev_near_tier = snap.bucket_lod_tier[0];
                for f in 0..300u32 {
                    let osc = if (f & 1) == 0 { 0.1f32 } else { -0.1f32 };
                    push_cmd(gerry_abi::GameCommand {
                        opcode: gerry_abi::GAME_OP_SET_CAMERA_POSE,
                        flags: 0,
                        aux16: 0,
                        target: 0,
                        payload: gerry_abi::GameCommandPayload {
                            pose: gerry_abi::PoseQuatPayload {
                                pos: [0.0, 2.0, 31.0 + osc],
                                quat_snorm16: [0, 0, 0, i16::MAX],
                                _reserved: 0,
                            },
                        },
                    });
                    let _ = sim_step_frame(1.0 / 60.0);
                    let cur_tier = (*WORLD_SIM.0.get())
                        .as_ref()
                        .unwrap()
                        .polish
                        .as_ref()
                        .unwrap()
                        .lod_state
                        .get_tier(slot_near);
                    if cur_tier != prev_near_tier && cur_tier != gerry_polish::LOD_TIER_CULLED {
                        near_transitions += 1;
                        prev_near_tier = cur_tier;
                    }
                }
                assert!(
                    near_transitions <= 1,
                    "Expected <= 1 LOD transition over 300 frames of +/-0.1m oscillation, got {near_transitions}"
                );
                assert_eq!(
                    (*AOSOA_WORLD.0.get()).pose_epoch[slot_near],
                    epoch_before,
                    "LOD transitions MUST NEVER bump pose_epoch (preserves TAA history)"
                );

                // Verify GAME_OP_POLISH_LOCK_CULL keeps frustum frozen while live camera moves away
                push_cmd(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_SET_CAMERA_POSE,
                    flags: 0,
                    aux16: 0,
                    target: 0,
                    payload: gerry_abi::GameCommandPayload {
                        pose: gerry_abi::PoseQuatPayload {
                            pos: [0.0, 2.0, 0.0],
                            quat_snorm16: [0, 0, 0, i16::MAX],
                            _reserved: 0,
                        },
                    },
                });
                let _ = sim_step_frame(1.0 / 60.0);
                assert_eq!(sim_visible_instance_count(), 3);

                push_cmd(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_POLISH_LOCK_CULL,
                    flags: 0,
                    aux16: 0,
                    target: 1,
                    payload: gerry_abi::GameCommandPayload { raw_words: [0; 6] },
                });
                push_cmd(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_SET_CAMERA_POSE,
                    flags: 0,
                    aux16: 0,
                    target: 0,
                    payload: gerry_abi::GameCommandPayload {
                        pose: gerry_abi::PoseQuatPayload {
                            pos: [0.0, 2.0, -500.0],
                            quat_snorm16: [0, 0, 0, i16::MAX],
                            _reserved: 0,
                        },
                    },
                });
                let _ = sim_step_frame(1.0 / 60.0);
                assert_eq!(
                    sim_visible_instance_count(),
                    3,
                    "Locked cull frustum must keep original 3 instances visible even as live camera moves to z=-500"
                );
                let hdr = *sim_render_header_ptr();
                assert!((hdr.camera_origin_and_far[2] - (-500.0)).abs() < 1.0e-3);

                // Unlocking cull immediately applies the live camera at z=-500 (culling all entities at z=-10..-290 behind camera)
                push_cmd(gerry_abi::GameCommand {
                    opcode: gerry_abi::GAME_OP_POLISH_LOCK_CULL,
                    flags: 0,
                    aux16: 0,
                    target: 0,
                    payload: gerry_abi::GameCommandPayload { raw_words: [0; 6] },
                });
                let _ = sim_step_frame(1.0 / 60.0);
                assert_eq!(sim_visible_instance_count(), 0);
            }
        }

        #[test]
        fn abi_v4_handshake_diagnostics_ptr_guards_hierarchy_boxcast_and_debug_draw_without_ai() {
            let _guard = C_ABI_TEST_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            unsafe {
                sim_scene_clear();
                let _l = lock_sim_host();
                drop((*WORLD_SIM.0.get()).take());
                *WORLD_CONFIG.0.get() = WorldConfig::zeroed();
                *SIM_FEATURE_TABLE_LEN.0.get() = 0;
                drop(_l);

                // 1. Pre-init exports valid BEFORE `sim_init()` / `sim_init_configured()`
                assert_eq!(sim_abi_layout_hash_lo(), GERRY_ABI_LAYOUT_HASH_LO);
                assert_eq!(sim_abi_layout_hash_hi(), GERRY_ABI_LAYOUT_HASH_HI);
                let caps = sim_build_caps();
                assert_ne!(caps & SIM_CAP_POLISH, 0);
                assert_ne!(caps & SIM_CAP_AUDIO_OCCLUSION, 0);

                let diag0 = *sim_diagnostics_ptr();
                assert_eq!(diag0.magic, SIM_DIAGNOSTICS_MAGIC);
                assert_eq!(diag0.abi_version, GERRY_ABI_VERSION);
                assert_eq!(diag0.layout_hash_lo, GERRY_ABI_LAYOUT_HASH_LO);
                assert_eq!(diag0.layout_hash_hi, GERRY_ABI_LAYOUT_HASH_HI);

                let ft_pre = core::slice::from_raw_parts(
                    sim_feature_table_ptr(),
                    sim_feature_table_len() as usize,
                );
                let diag_entry = ft_pre
                    .iter()
                    .find(|e| e.feature_id == FEATURE_DIAGNOSTICS)
                    .expect("FEATURE_DIAGNOSTICS must be exposed pre-init");
                assert_eq!(diag_entry.len, SimDiagnostics::SIZE as u32);
                assert_eq!(diag_entry.stride, SimDiagnostics::SIZE as u32);
                assert_eq!(diag_entry.capacity, 1);

                // 2. Handshake failure modes on `sim_init_configured()`
                let cfg = &mut *sim_config_ptr();
                *cfg = WorldConfig::initial();
                cfg.magic = 0xDEAD_BEEF;
                assert_eq!(sim_init_configured(), SIM_ERR_BAD_MAGIC);

                *cfg = WorldConfig::initial();
                cfg.abi_version = 0x0003_0000;
                assert_eq!(sim_init_configured(), SIM_ERR_ABI_VERSION);

                *cfg = WorldConfig::initial();
                cfg.struct_bytes = 128;
                assert_eq!(sim_init_configured(), SIM_ERR_STRUCT_BYTES);

                *cfg = WorldConfig::initial();
                cfg.layout_hash_lo ^= 1;
                assert_eq!(sim_init_configured(), SIM_ERR_LAYOUT_HASH);

                *cfg = WorldConfig::initial();
                cfg.body_capacity = 100_000;
                assert_eq!(sim_init_configured(), SIM_ERR_INVALID_CAPACITY);

                // OOM guard with absurd heap_reserve_mib reserving entire linear slab
                *cfg = WorldConfig::initial();
                cfg.mode = gerry_abi::GAME_WORLD_MODE_EMPTY;
                cfg.flags = gerry_abi::WORLD_FLAG_AI_ENABLED
                    | gerry_abi::WORLD_FLAG_DEBUG_DRAW_ENABLED
                    | gerry_abi::WORLD_FLAG_HIERARCHY_ENABLED
                    | gerry_abi::WORLD_FLAG_POLISH_ENABLED;
                cfg.heap_reserve_mib = 1024;
                assert_eq!(sim_init_configured(), SIM_ERR_OOM);
                let diag_oom = *sim_diagnostics_ptr();
                assert_eq!(diag_oom.last_status_code, SIM_ERR_OOM);
                assert_ne!(diag_oom.oom_subsystem_mask & gerry_abi::SIM_OOM_AI, 0);

                // 3. Valid empty world with Hierarchy + Nav + DebugDraw (NO AiWorld!)
                *cfg = WorldConfig::initial();
                cfg.mode = gerry_abi::GAME_WORLD_MODE_EMPTY;
                cfg.flags = WORLD_FLAG_STRICT_ABI_HASH
                    | gerry_abi::WORLD_FLAG_HIERARCHY_ENABLED
                    | gerry_abi::WORLD_FLAG_NAV_ENABLED
                    | gerry_abi::WORLD_FLAG_DEBUG_DRAW_ENABLED;
                cfg.debug_draw_mask = gerry_abi::DEBUG_MASK_FLOW_FIELD
                    | gerry_abi::DEBUG_MASK_NOISE
                    | gerry_abi::DEBUG_MASK_LOS
                    | gerry_abi::DEBUG_MASK_TARGETS;
                cfg.body_capacity = 16;
                cfg.dynamic_shape_count = 1;
                cfg.seed = 42;
                let bt = &mut *sim_build_tables_ptr();
                *bt = WorldBuildTables::zeroed();
                bt.shapes[0] = gerry_abi::DynamicShapeSpec {
                    kind: gerry_abi::DYNAMIC_SHAPE_BOX,
                    phys_material: 0,
                    cohort_bucket: 0,
                    flags: gerry_abi::SHAPE_FLAG_KINEMATIC_POS,
                    half_extents: [0.4, 0.4, 0.4],
                    density: 1.0,
                    friction: 0.5,
                    restitution: 0.0,
                    collision_groups_u32: 0xFFFF_FFFF,
                };
                assert_eq!(sim_init_configured(), SIM_STATUS_OK);
                assert!((*WORLD_SIM.0.get()).as_ref().unwrap().ai.is_none());
                assert!(!sim_debug_draw_ptr().is_null());

                // FEATURE_HIERARCHY points to #[repr(C)] HierarchyInfo ("HIE1")
                let ft = core::slice::from_raw_parts(
                    sim_feature_table_ptr(),
                    sim_feature_table_len() as usize,
                );
                let h_entry = ft
                    .iter()
                    .find(|e| e.feature_id == FEATURE_HIERARCHY)
                    .expect("FEATURE_HIERARCHY");
                assert_eq!(h_entry.version, HIERARCHY_ABI_VERSION);
                assert_eq!(h_entry.len, HierarchyInfo::SIZE as u32);
                assert_eq!(
                    (*HIERARCHY_INFO.0.get()).magic,
                    gerry_abi::HIERARCHY_INFO_MAGIC
                );
                assert!(ft.iter().any(|e| e.feature_id == FEATURE_DEBUG_DRAW));

                // Reject bad ingress command buffer abi_version + count dropped
                let bad_errs_before = (*sim_diagnostics_ptr()).invalid_ffi_calls;
                let cmd = &mut *sim_cmd_ptr();
                cmd.header.magic = gerry_abi::GAME_CMD_MAGIC;
                cmd.header.abi_version = 0x0003_0000;
                cmd.header.capacity = GAME_CMD_CAPACITY as u32;
                cmd.header.count = 2;
                let _ = sim_step_frame(1.0 / 60.0);
                let diag_cmd = *sim_diagnostics_ptr();
                assert_eq!(diag_cmd.dropped_commands, 2);
                assert!(diag_cmd.invalid_ffi_calls > bad_errs_before);

                // DebugDrawBuffer populated by Physics/Nav/Acoustics even WITHOUT AiWorld!
                let dbg = sim_debug_draw_ptr()
                    .as_ref()
                    .expect("expected initialized DebugDrawBuffer");
                assert!(
                    dbg.header.count > 0,
                    "Physics/Nav/Acoustics DebugDraw must emit primitives even when AiWorld is None"
                );

                // 4. Raw-pointer guards on all 6 pointer exports (unaligned + bogus low pointers)
                let mut unaligned = [0u8; 128];
                let bad_align_ptr = unaligned.as_mut_ptr().add(1) as *mut f32;
                let bogus_ptr = 0x10usize as *mut f32;
                let e0 = sim_entity_alloc();
                assert_ne!(e0, GAME_NONE_ENTITY);

                let errs0 = (*sim_diagnostics_ptr()).invalid_ffi_calls;
                assert_eq!(sim_entity_pose(e0, bad_align_ptr), 0);
                assert_eq!(sim_entity_pose(e0, bogus_ptr), 0);
                assert_eq!(sim_nav_sample(0, 0.0, 0.0, bogus_ptr), NAV_SAMPLE_UNREACHED);
                assert_eq!(
                    sim_nav_sample_batch(0, bogus_ptr as *const f32, 2, bad_align_ptr),
                    0
                );
                assert_eq!(
                    sim_physics_raycast(
                        0.0,
                        5.0,
                        0.0,
                        0.0,
                        -1.0,
                        0.0,
                        20.0,
                        gerry_abi::PQ_FLAG_SOLID as u32,
                        0,
                        GAME_NONE_ENTITY,
                        bogus_ptr
                    ),
                    0
                );
                assert_eq!(sim_char_state(e0, bad_align_ptr), 0);
                assert_eq!(
                    sim_nav_sample_tiled(0, 0.0, 0.0, 0.0, 0.0, bogus_ptr),
                    NAV_SAMPLE_UNREACHED
                );
                let errs1 = (*sim_diagnostics_ptr()).invalid_ffi_calls;
                assert!(errs1 >= errs0 + 7);

                // Spawn dynamic collider at [4, 2, 0], test non-square BoxCast hx != hz + quat rotation,
                // and confirm RenderFrameHeader v4 state_hash reflects EntityRegistry
                let h_before = *sim_render_header_ptr();
                cmd.header.magic = gerry_abi::GAME_CMD_MAGIC;
                cmd.header.abi_version = GERRY_ABI_VERSION;
                cmd.header.capacity = GAME_CMD_CAPACITY as u32;
                cmd.slots[0] = GameCommand {
                    opcode: gerry_abi::GAME_OP_SPAWN_BODY,
                    flags: 0,
                    aux16: 0,
                    target: e0,
                    payload: gerry_abi::GameCommandPayload {
                        spawn: gerry_abi::SpawnPayload {
                            pos: [4.0, 2.0, 0.0],
                            scale: 1.0,
                            tags: 7,
                            cohort_bucket: 0,
                            phys_material: 0,
                            spawn_flags: gerry_abi::SPAWN_FLAG_RENDERABLE
                                | gerry_abi::SPAWN_FLAG_SLEEPING,
                        },
                    },
                };
                cmd.header.count = 1;
                let _ = sim_step_frame(1.0 / 60.0);
                let h_after = *sim_render_header_ptr();
                assert_eq!(h_after.magic, RENDER_FRAME_MAGIC);
                assert_eq!(h_after.abi_version, GERRY_ABI_VERSION);
                assert_ne!(
                    h_after.frame_flags & gerry_abi::RENDER_FRAME_FLAG_HASH_VALID,
                    0
                );
                let rh_before =
                    ((h_before.state_hash_hi as u64) << 32) | (h_before.state_hash_lo as u64);
                let rh_after =
                    ((h_after.state_hash_hi as u64) << 32) | (h_after.state_hash_lo as u64);
                assert_ne!(rh_before, rh_after);

                let qb = &mut *sim_physics_query_ptr();
                qb.requests[0] = PhysicsQueryRequest::zeroed();
                qb.requests[0].kind = gerry_abi::PHYSICS_QUERY_BOX_CAST;
                qb.requests[0].flags = gerry_abi::PQ_FLAG_DYNAMIC_ONLY | gerry_abi::PQ_FLAG_SOLID;
                qb.requests[0].origin = [0.0, 2.0, 0.0];
                qb.requests[0].dir = [1.0, 0.0, 0.0];
                qb.requests[0].shape_extents = [0.1, 0.2, 0.9]; // hx != hz!
                let angle = core::f32::consts::FRAC_PI_4;
                let (s, c) = (0.5 * angle).sin_cos();
                qb.requests[0].quat_snorm16 = [0, (s * 32767.0) as i16, 0, (c * 32767.0) as i16];
                qb.requests[0].max_toi = 10.0;
                qb.requests[0].exclude_entity = GAME_NONE_ENTITY;
                assert_eq!(sim_physics_query_exec(1), 1);
                assert_eq!(qb.hits[0].entity_handle, e0);

                // Verify `SIM_SCRATCH` exposes 4 KiB
                let scratch_slice = core::slice::from_raw_parts_mut(sim_scratch_ptr(), 1024);
                scratch_slice[1023] = 42.5;
                assert_eq!(scratch_slice[1023], 42.5);

                sim_scene_clear();
            }
        }
    }
}

#[cfg(any(feature = "dim3", feature = "dim2"))]
pub use runtime::*;
