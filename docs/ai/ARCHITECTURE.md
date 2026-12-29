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
| `NavWorld` (`crates/gerry-sim/src/nav`) | `2,392,176 B` (`2.281 MiB`) | `0` allocs / `0` reallocs | Fixed `512` Wasm pages (`32.0 MiB`) |
| `AiWorld` (`crates/gerry-sim/src/ai`) | `2,657,344 B` (`2.53 MiB`) | `0` allocs / `0` reallocs | Fixed `512` Wasm pages (`32.0 MiB`) |
| `FrameBumpArena` scratch (`.bss`) | `262,144 B` (`256 KiB`) | `mark()` / `rewind()` per subsystem | Reused cleanly across AI, Nav, and Culling |

Per-agent state uses **Hot/Cold SoA splitting**:
- **Hot Arrays (`51,200` entities)**: `archetype`, `faction`, `brain_kind`, `state`, `prev_state`, `lod_tier`, `flags`, `target_handle`, `hp`, `max_hp`, `attack_cd`, `desired_vel`, `rich_slot` (`u16`).
- **Rich Pool (`2,048` concurrent rich agents)**: `LKP` / `TLS` sensory memory, home anchor + leash radius, Behavior Tree active-node cursor stack, Utility decision momentum, and resumable A*/Theta* waypoint cache.

---

## 3. Navigation Stack (`crates/gerry-sim/src/nav`)

1. **Weighted Octile Dijkstra & Smooth Flow (`field.rs`, `grid.rs`)**:
   - Integer cardinal (`10`) / diagonal (`14`) traversal scaled by cell cost (`1..253`), enforcing diagonal corner-cutting guards and treating stamp costs as genuine terrain weights.
   - Ring-capacity check happens **before** marking `integ[nb]`, preventing unexpanded holes, with overflow/unreachable/queue-drop telemetry exposed in `NavInfo.flags` and `NavStats`.
   - `sample_flow_smooth()` performs wall-masked bilinear vector interpolation plus deterministic integer DDA grid line-of-sight shortcuts.
2. **Tiled Sectors, Portals, Islands & Multi-Goal LRU Cache (`tiles.rs`)**:
   - Grids up to `256×256` decompose into `16×16` sectors (`<= 256` tiles) with boundary portals and `O(1)` `island_field` connectivity checks (`are_points_connected`).
   - Dynamic stamps and `StaticScene` door toggles invalidate only dirty tiles and affected portals incrementally, plus a pre-allocated multi-goal LRU cache (`NavGoalCache`) serving squad/target destinations beyond the 4 primary ABI macro slots.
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
   - Distance² check → FOV cone (with close peripheral awareness) → budgeted `StaticScene::segment_blocked()` via round-robin rover.
   - `TLS` (Time Last Seen) + `LKP` (Last Known Position) memory with TTL decay.
   - Fixed `NoiseEvent` ring (`push`/`step_noise_events`) propagates weapon shots, footsteps, and alerts with optional BVH occlusion attenuation.
4. **Decision Brains (`brain.rs`)**:
   - `AI_BRAIN_CROWD_FSM`: Compact `u8` state machine (`Idle`, `Alert`, `Pursue`, `Attack`, `Retreat`, `Dead`) for up to `51,200` entities.
   - `AI_BRAIN_FSM`: Full per-archetype FSM with leash/memory transitions.
   - `AI_BRAIN_BEHAVIOR_TREE`: Flat indexed node trees with an active node cursor (event-driven resumption without root-down polling).
   - `AI_BRAIN_UTILITY`: Infinite-Axis Utility System (Linear, Quadratic, Logistic, Logit response curves) with multiplicative compensation and decision momentum to eliminate target/action flicker.
5. **Tactical Influence Maps, Queries & Resumable A\*/Theta\* (`tactical.rs`)**:
   - Coarse `64×64` multi-layer influence maps (threat, ally density, danger) propagated by row slices (`16` rows/tick).
   - Budgeted `Cover`, `Flank`, `Retreat`, and `Ambush` spatial queries emitting `GAME_EVENT_AI_TACTICAL_RESULT`.
   - Resumable Grid **A\* + Theta\*** any-angle pathfinder bounded by `astar_expansions_per_tick`.
6. **Dual-Path Locomotion (`locomotion.rs`)**:
   - **Crowd / Dormant Path**: `Chunk4` IEEE-754 vectorized steering (`15 Hz` staggered crowd / `3.75 Hz` dormant, algebraic quaternion yaw without trig).
   - **Rich / Tactical Path**: 16-slot **Context Steering** (interest + danger context rings) + **ORCA-lite** velocity-obstacle solver with linear relaxation and wall repulsion.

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
    });
    g.ai.debug.enable(DEBUG_MASK_ALL);

    g.ai.events.onTacticalResult((ev) => {
      // Tactical query response (Cover / Flank / Retreat / Ambush) at (ev.x, ev.y, ev.z)
      void ev;
    });
  },
);
```

- **Mode A / Mode B Parity (`@gerry-engine/runtime`)**: Typed discriminated `NAV_COMMAND` IPC, disjoint MSB auto-stamp namespaces (`0x8000_0000` / `0xa000_0000` / `0xc000_0000`), async `requestNavSnapshot()` / `requestAiSnapshot()`, and zero-alloc `AiFlightRecord` post-mortem ring inspection.
- **WebGPU Debug Overlays (`@gerry-engine/renderer-webgpu`)**: `DebugDrawOverlay` renders up to `4,096` live AI/perception/path primitives (`Line`, `Sphere`, `AABB`, `Arrow`, `Point`, `Circle`) in **one pre-allocated `THREE.LineSegments` draw call** (`0` steady-state JS allocations), paired with `NavDebugOverlay` (`grid_hash` dirty check + `Cost`/`Flow`/`Integ`/`Overlay` layer selectors).
