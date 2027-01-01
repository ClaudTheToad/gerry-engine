# Gerry Engine — AI, Pathfinding & Tactical Systems Architecture

Technical architecture guide for Gerry Engine's deterministic, zero-steady-state-allocation AI, navigation, perception, tactical reasoning, locomotion, and debug visualization stack across Rust/Wasm (`gerry-abi`, `gerry-sim`) and TypeScript (`@gerry-engine/abi`, `@gerry-engine/runtime`, `@gerry-engine/gameplay`, `@gerry-engine/renderer-webgpu`).

- **Empirical Baseline (Pre-Upgrade)**: [BASELINE.md](./BASELINE.md)
- **Empirical Verification & Benchmarks (Post-Upgrade)**: [RESULTS.md](./RESULTS.md)

---

## 1. End-to-End Pipeline

```mermaid
flowchart LR
  S["StaticScene BVH + Acoustics"] --> P["Perception: Range² -> FOV -> segment_blocked + TLS/LKP + NoiseEvent"]
  P --> B["Brains: CrowdFSM (u8) / RichFSM / Event-Driven BT / Utility AI"]
  B --> T["Tactics: 64x64 Influence Maps + Position Queries + Attack Tokens"]
  T --> G["Goal & Pathing: Tiled Octile Flow Fields + LRU Cache / Resumable A* + Theta*"]
  G --> L["Locomotion: Chunk4 SIMD Crowd (15 Hz) / Context Steering + ORCA-lite"]
  L --> W["AoSoAWorld (51,200 entities) + DebugDrawOverlay + AiFlightRecord"]
  SCH["Scheduler: Prime-Frequency + Phase + Criticality LOD (Mobile -> Ultra)"] --> P
  SCH --> B
```

---

## 2. Memory Budget & Zero-Allocation Guarantees

All AI and navigation worlds reside **outside `.bss`** (`0 B` static overhead in Legacy Stress / Empty modes) and are heap-allocated once on demand via `std::alloc::alloc_zeroed` + `Box::from_raw` (avoiding 1 MiB Wasm/Windows stack staging) under `WorldSimulation::init_configured` drop-before-allocate discipline:

| Component | Heap Footprint (`Box<T>`) | Steady-State Allocs | Wasm Ceiling Context |
| --- | --- | --- | --- |
| `NavWorld` (`crates/gerry-sim/src/nav`) | `1,759,360 B` (`1.678 MiB`) | `0` allocs / `0` reallocs | Fixed `512` Wasm pages (`32.0 MiB`) |
| `AiWorld` (`crates/gerry-sim/src/ai`) | `2,593,856 B` (`2.47 MiB`) | `0` allocs / `0` reallocs | Fixed `512` Wasm pages (`32.0 MiB`; verified `<= 2,595,000 B` `AI_WORLD_MAX_BYTES` via `ai_world_footprint_within_2_6_mib_budget`) |
| `FrameBumpArena` scratch (`.bss`) | `262,144 B` (`256 KiB`) | `mark()` / `rewind()` per subsystem | Reused cleanly across AI, Nav, and Culling |

Per-agent state uses **Hot/Cold SoA splitting**:
- **Hot Arrays (`51,200` entities)**: `archetype`, `faction`, `brain_nav` (`brain_kind` + `nav_slot` `0..3`/`NO_NAV_SLOT`), `goal_role` (`51,200 B`: bits `0..=4` = `tiled_goal` `0..=30` or `31 = AI_NO_TILED_GOAL`, bits `5..=7` = tactical role `AI_ROLE_AUTO | VANGUARD | FLANKER | SUPPRESSOR | SCOUT | GUARD`), `state`, `prev_state`, `lod_meta`, `flags`, `target_handle`, `hp`, `state_timer`, `attack_cd`, `desired_vel_q` (Q8.8), `rich_slot` (`u16`).
- **Rich Pool (`2,048` concurrent rich agents, `<= 232 B` each)**: `cached_grid_hash`, `LKP` / `TLS` sensory memory, home anchor + leash radius, Behavior Tree active-node cursor + `bt_stack` (`u8`) + `bt_tree_id`, IAUS Utility decision momentum + `utility_scores` (`bf16`) + Q6 `personality_weights` (seeded via `splitmix64`), `orca_horizon_s`, `prev_ctx_dir_q`, and resumable A*/Theta* waypoint cache.

---

## 3. Navigation Stack (`crates/gerry-sim/src/nav`)

1. **Weighted Octile Dijkstra & Smooth Flow (`field.rs`, `grid.rs`)**:
   - Integer cardinal (`10`) / diagonal (`14`) traversal scaled by cell cost (`1..253`), enforcing diagonal corner-cutting guards and treating stamp costs as genuine terrain weights.
   - Ring-capacity check happens **before** marking `integ[nb]`, preventing unexpanded holes, with overflow/unreachable/queue-drop telemetry exposed in `NavInfo.flags` and `NavStats`.
   - `sample_flow_smooth()` performs wall-masked bilinear vector interpolation plus deterministic integer DDA grid line-of-sight shortcuts; `NavFastView::sample_bilinear_dir()` also incorporates Listing 13.1 congestion penalties (`LocomotionNeighborIndex`) to spread crowds naturally across parallel lanes.
2. **Tiled Sectors, Portals, Islands & Multi-Goal LRU Cache (`tiles.rs`)**:
   - Grids up to `256×256` decompose into `16×16` sectors (`<= 256` tiles) with boundary portals and `O(1)` `island_field` connectivity checks (`are_points_connected`).
   - Dynamic stamps and `StaticScene` door toggles invalidate only dirty tiles and affected portals incrementally, plus a pre-allocated multi-goal LRU cache (`NavTileCache` / `NavGoalCache`) serving squad/target destinations (`HotAgentArrays::goal_role` + `sample_goal_id_flow_synced`) alongside all `4` primary `NavFieldSolver` slots (`GAME_OP_NAV_ASSIGN` -> `ai.hot.set_nav_slot` sync + `NavChunk4::speed_q` `0.70..=1.35×` speed scaling), while `GAME_OP_SCENE_GROUP_SET` (`door_main`) notifies `AiWorld::on_nav_grid_changed` to invalidate stale `TacticalAStar` paths via `cached_grid_hash`.
3. **Fair & Camera-Tracked Avoidance (`avoid.rs`, `hash.rs`, `steer.rs`, `simd_kernels.rs`)**:
   - `avoid_focus` tracks `camera.curr_pos` every tick (clamped within the `93 m` hash window).
   - Neighbor candidate `K_CAND` row iteration rotates by tick (`(tick >> 2) % 3`) and separation lanes advance via monotonic `avoid_step_seq` (eliminating lane starvation under Fiedler catch-up substeps) while preserving bitwise parity (`to_bits()`) between `nav_separation_simd` and `nav_separation_scalar_ref`.

---

## 4. Generic AI, Targets, Perception & Tactical Systems (`crates/gerry-sim/src/ai`)

1. **Fast BVH Line-of-Sight (`static_scene.rs`)**:
   - `raycast_any()` uses `Some(0.0)` early-out pruning in Parry's BVH traversal (plus `dim2` point-query fallback); `segment_blocked()` and `has_line_of_sight()` verify visibility without acoustic thickness overhead.
2. **Scalable Targets, Factions & Attack Tokens (`factions.rs`)**:
   - `64` factions with `O(1)` `[u64; 64]` hostility/ally bitmasks (`AI_RELATION_NEUTRAL | HOSTILE | FRIENDLY`).
   - Any live entity (`0..51,200`, players, decoys, squad leaders, turrets, props) can be marked targetable. Target acquisition automatically switches between a dense arena gather (`<= 64` targets) and a counting-sort `64×64` **Target Spatial Hash** (`> 64` targets).
   - `AttackTokenPool` arbitrates simultaneous melee/ranged attackers per target (Kung-Fu Circle pattern) with priority preemption and automatic timeout release.
3. **3-Stage Perception & Hearing (`perception.rs`)**:
   - Distance² check → FOV cone (with close peripheral awareness) → budgeted `StaticScene::segment_blocked()` via round-robin rover (evaluated ahead of noise occlusion, rejecting over-budget noise rays rather than letting listeners hear unattenuated through walls).
   - `TLS` (Time Last Seen) + `LKP` (Last Known Position) memory with TTL decay.
   - Fixed `NoiseEvent` ring (`push`/`step_noise_events`) propagates weapon shots, footsteps, and alerts with BVH occlusion attenuation.
4. **Decision Brains (`brain.rs`)**:
   - `AI_BRAIN_CROWD_FSM`: Compact `u8` state machine (`Idle`, `Alert`, `Pursue`, `Attack`, `Retreat`, `Dead`) for up to `51,200` entities with `state_timer`-bounded `INVESTIGATE` dwell (`180` ticks), seeded `15..30%` flee-threshold jitter, and optional attack-token participation.
   - `AI_BRAIN_FSM`: Full per-archetype FSM with leash/memory transitions and token-denied fallback redirection.
   - `AI_BRAIN_BEHAVIOR_TREE`: `3` static flat indexed node trees (`DEFAULT_TACTICAL_BT` `0`, `FLANKER_TACTICAL_BT` `1`, `OVERWATCH_TACTICAL_BT` `2`) with an active node cursor (emitting `BT_SUCCESS` to parent cleanly on `bt_wait_ticks` expiry, plus `RICH_MEM_BT_INTERRUPTED` edge triggers on perception/range/leash changes).
   - `AI_BRAIN_UTILITY`: Infinite-Axis Utility System (Linear, Quadratic, Logistic, Logit response curves) with multiplicative compensation, role-modulated curves (`x^2` bold vs `sqrt(x)` cautious), target-finish *"Finish Him!"* curve, seeded Q6 `personality_weights` (`splitmix64`), Dual Utility priority buckets + top-25% weighted roulette among `< 10%` near-ties, decision momentum, and strict `AI_AGENT_FLAG_USES_ATTACK_TOKENS` redirection to `Flank`/`Cover`.
5. **Tactical Influence Maps, Queries & Resumable A\*/Theta\* (`tactical.rs`)**:
   - Coarse `64×64` multi-layer influence maps (threat, ally density, danger) propagated by row slices (`16` rows/tick) and writable on demand via `GAME_OP_AI_INFLUENCE_STAMP` (`148`).
   - Budgeted `Cover`, `Flank`, `Retreat` (enforcing `directness <= -0.5` away from threat), and `Ambush` spatial queries emitting `GAME_EVENT_AI_TACTICAL_RESULT`.
   - Resumable Grid **A\* + Theta\*** any-angle pathfinder bounded by `astar_expansions_per_tick` with `cached_grid_hash` door-toggle invalidation and `O(1)` island short-circuit.
6. **Dual-Path Locomotion & Physics Sync (`locomotion.rs`, `physics.rs`, `simd_kernels.rs`)**:
   - **Crowd / Dormant Path**: `Chunk4` IEEE-754 vectorized steering (`15 Hz` staggered crowd / `3.75 Hz` dormant, algebraic quaternion yaw without trig), wall-safe local neighbor repulsion in `steer_crowd_lane` (preserving `nav_separation_simd`), `t=0` `NAV_WALL` depenetration, and `NavGrid` wall-sliding (`step_tier_b_nav_entities_filtered_simd` for overflow Tier-B crowd entities).
   - **Rich / Tactical Path**: 16-slot **Context Steering** (interest + danger context rings + temporal context blending) + **ORCA-lite** velocity-obstacle solver with normalized `inv_c = 1.0 / (orca_cnt as f32).max(1.0)`, heterogeneous `orca_horizon_s`, post-ORCA `NavGrid` passability clamping, post-wall-slide `stuck_ticks`, and `PhysicsBackend::sync_ai_velocities` pushing `desired_vel` into Rapier2D/3D dynamic bodies before `step_and_sync_awake`.

---

## 5. Deterministic Hardware Scaling: Pixel 6 (`Mobile`) to Ryzen 9 7950X3D (`Ultra`)

Simulations stay **bit-identical** across devices within a selected preset because every ceiling in `AiBudgetConfig` (`crates/gerry-abi/src/ai.rs`) is expressed in **integer work units** (never wall-clock timers). Hosts select presets at boot (`?preset=mobile`, `createGame({ aiQuality: 'mobile' | 'balanced' | 'desktop' | 'ultra' })`) or live via `g.ai.budget.applyPreset(...)`:

| Tier | Target Hardware Class | `los_rays` | `ai_think` | `astar_exp` | `nav_slice` | `max_agents` | `lod_period_ticks` |
| --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| `mobile` (`1`) | Pixel 6 / Mobile WebView | `48` | `256` | `1,024` | `2,048` | `2,048` | `[2, 8, 16, 64]` |
| `balanced` (`2`) | Steam Deck / Mid Laptop (`auto`) | `128` | `1,024` | `4,096` | `4,096` | `8,192` | `[1, 4, 8, 32]` |
| `desktop` (`3`) | Modern 8-Core Desktop WebGPU | `256` | `4,096` | `8,192` | `4,096` | `32,768` | `[1, 2, 8, 32]` |
| `ultra` (`4`) | Ryzen 9 7950X3D WebGPU | `1,024` | `16,384` | `32,768` | `8,192` | `51,200` | `[1, 2, 4, 16]` |

The `AiScheduler` (`scheduler.rs`) scores agent criticality (`dist_sq`, combat state, priority flags) into 4 LOD tiers (`Full`, `Reduced`, `Crowd`, `Dormant`) using single-pass `HiBitSet64` chunk scans and Lemire fast-range phase spreading.

---

## 6. TypeScript SDK (`g.ai`) & WebGPU Debug Tooling

Author gameplay on the simulation thread using `@gerry-engine/gameplay`:

```ts
import { AiBrainKind, AiLodTier, DEBUG_MASK_ALL } from '@gerry-engine/abi';
import { defineGame } from '@gerry-engine/gameplay';

export default defineGame(
  { world: { nav: true, ai: true, quality: 'desktop' } },
  (g) => {
    g.ai.nav.configure(-64, -64, 1.0, 128, 128);
    g.ai.factions.hostile(1, 2, true);
    g.ai.defs.configure(0, {
      brainKind: AiBrainKind.Utility,
      moveSpeed: 4.5,
      sightRange: 28,
      attackRange: 14,
      maxHp: 120,
      attackTokenCost: 1,
      strafeWeight: 0.85,
      separationRadius: 1.4,
      tacticalCooldownTicks: 30,
      forgetTtlTicks: 360,
    });
    g.ai.agents.set(bot, {
      archetype: 0,
      faction: 2,
      navSlot: 0,
      tiledGoalId: 1,
      role: 'flanker',
      btTreeId: 1,
      personalityBias: 11,
    });
    g.ai.agents.tune(bot, { orcaHorizonS: 0.9, role: 'suppressor' }); // GAME_OP_AI_TUNE_AGENT (147)
    g.ai.influence.stampDanger(0, 0, 0, 12.0, 16.0);                 // GAME_OP_AI_INFLUENCE_STAMP (148)
    g.ai.debug.enable(DEBUG_MASK_ALL);

    g.ai.events.onTacticalResult((ev) => {
      // Tactical query response (Cover / Flank / Retreat / Ambush) at (ev.x, ev.y, ev.z)
      void ev;
    });
  },
);
```

- **ABI Commands & Extended Fields (`crates/gerry-abi/src/ai.rs`, `@gerry-engine/abi`)**: `GAME_OP_AI_AGENT_SET` (`137`) accepts optional packed `arg1` (`tiledGoalPlus1 | role << 6 | btTreeId << 9 | personalityBias << 12 | navSlotPlus1 << 16`), `GAME_OP_AI_TUNE_AGENT` (`147`) updates `navSlot`/`tiledGoal`/`role`/`btTreeId`/`personalityBias`/`orcaHorizonS` at runtime (`AI_TUNE_FLAG_*`), `GAME_OP_AI_INFLUENCE_STAMP` (`148`) stamps `AI_INFLUENCE_LAYER_{DANGER,THREAT,ALLY}`, and `AI_DEF_FIELD_*` (`0..=14`) exposes `AttackTokenCost`, `StrafeWeight`, `SeparationRadius`, `TacticalCooldownTicks`, and `ForgetTtlTicks`.
- **Mode A / Mode B Parity (`@gerry-engine/runtime`)**: Typed discriminated `NAV_COMMAND` IPC, disjoint MSB auto-stamp namespaces (`0x8000_0000` / `0xa000_0000` / `0xc000_0000`), async `requestNavSnapshot()` / `requestAiSnapshot()`, and zero-alloc `AiFlightRecord` post-mortem ring inspection.
- **WebGPU Debug Overlays (`@gerry-engine/renderer-webgpu`)**: `DebugDrawOverlay` renders up to `4,096` live AI/perception/path primitives (`Line`, `Sphere`, `AABB`, `Arrow`, `Point`, `Circle` across both `dim: 3` XZ and `dim: 2` XY) in **one pre-allocated `THREE.LineSegments` draw call** (`0` steady-state JS allocations), paired with `NavDebugOverlay` (`grid_hash` dirty check + `Cost`/`Flow`/`Integ`/`Overlay` layer selectors).
