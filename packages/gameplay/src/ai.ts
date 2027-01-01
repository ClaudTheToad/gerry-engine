import {
  AI_ABI_VERSION,
  AI_AGENT_FLAG_NAV,
  AI_AGENT_FLAG_TARGETABLE,
  AI_BUDGET_CONFIG_BYTE_OFFSETS,
  AI_COMMAND_BYTE_OFFSETS,
  AI_DEF_FIELD_COUNT,
  AI_FLIGHT_RECORD_BYTE_OFFSETS,
  AI_FLIGHT_RECORD_BYTES,
  AI_FLIGHT_RECORD_CAPACITY,
  AI_INFO_BYTE_OFFSETS,
  AI_INFO_BYTES,
  AI_INFO_MAGIC,
  AI_LOD_AUTO,
  AI_NO_TILED_GOAL,
  AI_STATS_BYTE_OFFSETS,
  AI_STATS_BYTES,
  AI_TUNE_FLAG_BT_TREE,
  AI_TUNE_FLAG_NAV_SLOT,
  AI_TUNE_FLAG_ORCA_HORIZON,
  AI_TUNE_FLAG_PERSONALITY,
  AI_TUNE_FLAG_ROLE,
  AI_TUNE_FLAG_TILED_GOAL,
  AiBrainKind,
  AiBudgetWord,
  AiDefField,
  AiFlightRecordKind,
  AiInfluenceLayer,
  AiQualityTier,
  AiRelation,
  AiRole as AiRoleCode,
  AiTacticalQueryKind,
  DEBUG_MASK_ALL,
  DEBUG_MASK_NONE,
  GAME_NONE_ENTITY,
  GameEventKind,
  NAV_INFO_BYTE_OFFSETS,
  NAV_INFO_BYTES,
  NAV_INFO_FLAG_TILED_CACHE,
  NAV_INFO_MAGIC,
  SimFeatureId,
  packAiAgentExtWord,
  packAiAgentWord,
} from '@gerry-engine/abi';
import type {
  AiQualityTierName,
  EngineAiBudgetSnapshot,
  EngineAiFlightRecord,
  EngineAiInfoSnapshot,
  EngineAiSnapshot,
  EngineAiStatsSnapshot,
  EngineGameHostContext,
  SimWasmExports,
} from '@gerry-engine/runtime';

import { mapAiQualityTierEnum, resolveAutoAiQualityTierEnum } from './ai-tier';
import type { GameCommandRingEncoder } from './commands';
import { type DiagnosticState, emitDiagnostic } from './diagnostics';
import type {
  AiAgentOptions,
  AiAgentTuneOptions,
  AiArchetypeDefSpec,
  AiBudgetOverrides,
  AiEvent,
  AiEventListener,
  AiFacade,
  AiRole,
  Entity,
  Nav2dSampleResult,
  NavSampleResult,
} from './types';
import type { WasmMemoryViews } from './views';
function resolveAiRoleCode(role?: AiRole | number): number {
  if (role === undefined) return AiRoleCode.Auto;
  if (typeof role === 'number') {
    return Number.isFinite(role) ? Math.max(0, Math.min(7, Math.trunc(role))) : AiRoleCode.Auto;
  }
  switch (role) {
    case 'vanguard':
      return AiRoleCode.Vanguard;
    case 'flanker':
      return AiRoleCode.Flanker;
    case 'suppressor':
      return AiRoleCode.Suppressor;
    case 'scout':
      return AiRoleCode.Scout;
    case 'guard':
      return AiRoleCode.Guard;
    case 'auto':
    default:
      return AiRoleCode.Auto;
  }
}

function encodeTiledGoalPlus1ForSet(tiledGoalId?: number | null): number {
  if (tiledGoalId === undefined) return 0;
  if (tiledGoalId === null || !Number.isFinite(tiledGoalId)) {
    return AI_NO_TILED_GOAL + 1;
  }
  const goal = Math.trunc(tiledGoalId);
  if (goal < 0 || goal >= AI_NO_TILED_GOAL) {
    return AI_NO_TILED_GOAL + 1;
  }
  return goal + 1;
}

function encodeNavSlotPlus1ForSet(navSlot?: number): number {
  if (navSlot === undefined || !Number.isFinite(navSlot)) return 0;
  return Math.max(0, Math.min(3, Math.trunc(navSlot))) + 1;
}

const NONE_ENTITY = GAME_NONE_ENTITY as Entity;
const GAMEPLAY_NAV_STAMP_NAMESPACE = 0xa000_0000;

export class GameplayAi implements AiFacade {
  private readonly encoder: GameCommandRingEncoder;
  private readonly views: WasmMemoryViews;
  private sim: SimWasmExports | null = null;
  private hostCtx: EngineGameHostContext | null = null;

  private cachedBuf: ArrayBufferLike | null = null;
  private cachedDv: DataView | null = null;

  private nextStampSeq = 1;
  private nextTacticalReqId = 1;
  private tiledNavEnabled = false;
  private pendingTiledSync = false;

  private readonly anyListeners: AiEventListener[] = [];
  private readonly kindListeners = new Map<number, AiEventListener[]>();
  private readonly scratchEvent: {
    kind: number;
    flags: number;
    aux16: number;
    a: number;
    b: number;
    x: number;
    y: number;
    z: number;
    magnitude: number;
    tick: number;
  } = {
    kind: 0,
    flags: 0,
    aux16: 0,
    a: 0,
    b: 0,
    x: 0,
    y: 0,
    z: 0,
    magnitude: 0,
    tick: 0,
  };

  private readonly scratchSampleDir: [number, number] = [0, 0];
  private readonly scratchSampleResult: {
    status: number;
    dx: number;
    dz: number;
    dir: readonly [number, number];
  } = {
    status: 0,
    dx: 0,
    dz: 0,
    dir: this.scratchSampleDir,
  };
  private readonly scratchNav2dDir: [number, number] = [0, 0];
  private readonly scratchNav2dResult: {
    status: number;
    dx: number;
    dy: number;
    dir: readonly [number, number];
  } = {
    status: 0,
    dx: 0,
    dy: 0,
    dir: this.scratchNav2dDir,
  };

  private diagState: DiagnosticState | null = null;
  private inGameSetupPhase = false;
  private onAgentNavMeta?: (entity: Entity, hasNavAi: boolean) => void;

  public readonly nav: AiFacade['nav'];
  public readonly nav2d: AiFacade['nav2d'];
  public readonly factions: AiFacade['factions'];
  public readonly targets: AiFacade['targets'];
  public readonly agents: AiFacade['agents'];
  public readonly defs: AiFacade['defs'];
  public readonly influence: AiFacade['influence'];
  public readonly noise: AiFacade['noise'];
  public readonly tactical: AiFacade['tactical'];
  public readonly budget: AiFacade['budget'];
  public readonly debug: AiFacade['debug'];
  public readonly events: AiFacade['events'];

  constructor(encoder: GameCommandRingEncoder, views: WasmMemoryViews) {
    this.encoder = encoder;
    this.views = views;

    this.nav = {
      configure: (originX, originZ, cellM, w, h) => {
        this.guardSetupMutation('ai.nav.configure');
        if (this.tiledNavEnabled) this.pendingTiledSync = true;
        return this.encoder.encodeNavConfigure(originX, originZ, cellM, w, h);
      },
      setGoal: (slot, x, z, flags = 0) => {
        this.guardSetupMutation('ai.nav.setGoal');
        return this.encoder.encodeNavSetGoal(slot, x, z, flags);
      },
      addGoal: (slot, x, z) => {
        this.guardSetupMutation('ai.nav.addGoal');
        return this.encoder.encodeNavGoalAdd(slot, x, z);
      },
      releaseGoal: (slot) => {
        this.guardSetupMutation('ai.nav.releaseGoal');
        return this.encoder.encodeNavRelease(slot);
      },
      assign: (entity, slot, speed) => {
        this.guardSetupMutation('ai.nav.assign');
        return this.encoder.encodeNavAssign(entity, slot, speed);
      },
      stampCircle: (x, z, radius, cost, id): number => {
        this.guardSetupMutation('ai.nav.stampCircle');
        let stampId: number;
        if (id !== undefined) {
          stampId = id >>> 0;
        } else {
          const seq = this.nextStampSeq;
          this.nextStampSeq = seq >= 0x1fff_ffff ? 1 : seq + 1;
          stampId = (GAMEPLAY_NAV_STAMP_NAMESPACE | seq) >>> 0;
        }
        this.encoder.encodeNavStampCircle(stampId, x, z, radius, cost);
        return stampId;
      },
      unstamp: (id) => {
        this.guardSetupMutation('ai.nav.unstamp');
        return this.encoder.encodeNavUnstamp(id);
      },
      setAvoidance: (enabled, focusX = 0, focusZ = 0, radius = 38, maxNear = 4096) => {
        this.guardSetupMutation('ai.nav.setAvoidance');
        return this.encoder.encodeNavSetAvoidance(enabled, focusX, focusZ, radius, maxNear);
      },
      sample: (slot, x, z): NavSampleResult | null => this.sampleNavFlow(slot, x, z),
      setTiledGoal: (goalId, x, z) => {
        this.guardSetupMutation('ai.nav.setTiledGoal');
        return this.encoder.encodeNavSetTiledGoal(goalId, x, z);
      },
      areConnected: (x0, z0, x1, z1): boolean =>
        this.sim && typeof this.sim.sim_nav_are_connected === 'function'
          ? this.sim.sim_nav_are_connected(x0, z0, x1, z1) !== 0
          : false,
      sampleTiled: (goalId, gx, gz, ax, az): NavSampleResult | null =>
        this.sampleNavTiled(goalId, gx, gz, ax, az),
    };

    this.nav2d = {
      configure: (originX, originY, cellM, w, h) => {
        this.guardSetupMutation('ai.nav2d.configure');
        if (this.tiledNavEnabled) this.pendingTiledSync = true;
        return this.encoder.encodeNavConfigure(originX, originY, cellM, w, h);
      },
      setGoal: (x, y, slot = 0, flags = 0) => {
        this.guardSetupMutation('ai.nav2d.setGoal');
        return this.encoder.encodeNavSetGoal(slot, x, y, flags);
      },
      addGoal: (slot, x, y) => {
        this.guardSetupMutation('ai.nav2d.addGoal');
        return this.encoder.encodeNavGoalAdd(slot, x, y);
      },
      releaseGoal: (slot) => {
        this.guardSetupMutation('ai.nav2d.releaseGoal');
        return this.encoder.encodeNavRelease(slot);
      },
      assign: (entity, slot, speed) => {
        this.guardSetupMutation('ai.nav2d.assign');
        return this.encoder.encodeNavAssign(entity, slot, speed);
      },
      stampCircle: (cx, cy, r, cost, id): number => {
        this.guardSetupMutation('ai.nav2d.stampCircle');
        let stampId: number;
        if (id !== undefined) {
          stampId = id >>> 0;
        } else {
          const seq = this.nextStampSeq;
          this.nextStampSeq = seq >= 0x1fff_ffff ? 1 : seq + 1;
          stampId = (GAMEPLAY_NAV_STAMP_NAMESPACE | seq) >>> 0;
        }
        this.encoder.encodeNavStampCircle(stampId, cx, cy, r, cost);
        return stampId;
      },
      unstamp: (id) => {
        this.guardSetupMutation('ai.nav2d.unstamp');
        return this.encoder.encodeNavUnstamp(id);
      },
      setAvoidance: (enabled, focusX = 0, focusY = 0, nearRadius = 38, maxAgents = 4096) => {
        this.guardSetupMutation('ai.nav2d.setAvoidance');
        return this.encoder.encodeNavSetAvoidance(enabled, focusX, focusY, nearRadius, maxAgents);
      },
      areConnected: (x0, y0, x1, y1): boolean =>
        this.sim && typeof this.sim.sim_nav_are_connected === 'function'
          ? this.sim.sim_nav_are_connected(x0, y0, x1, y1) !== 0
          : false,
      sample: (slot, x, y): Nav2dSampleResult | null => this.sampleNav2dFlow(slot, x, y),
    };

    this.factions = {
      setRelation: (factionA, factionB, relation, symmetric = true) => {
        this.guardSetupMutation('ai.factions.setRelation');
        return this.encoder.encodeAiFactionRelation(factionA, factionB, relation, symmetric);
      },
      hostile: (factionA, factionB, symmetric = true) => {
        this.guardSetupMutation('ai.factions.hostile');
        return this.encoder.encodeAiFactionRelation(
          factionA,
          factionB,
          AiRelation.Hostile,
          symmetric,
        );
      },
      friendly: (factionA, factionB, symmetric = true) => {
        this.guardSetupMutation('ai.factions.friendly');
        return this.encoder.encodeAiFactionRelation(
          factionA,
          factionB,
          AiRelation.Friendly,
          symmetric,
        );
      },
      neutral: (factionA, factionB, symmetric = true) => {
        this.guardSetupMutation('ai.factions.neutral');
        return this.encoder.encodeAiFactionRelation(
          factionA,
          factionB,
          AiRelation.Neutral,
          symmetric,
        );
      },
    };

    this.targets = {
      mark: (entity, faction = 0, targetable = true, threatWeight = 1.0) => {
        this.guardSetupMutation('ai.targets.mark');
        return this.encoder.encodeAiMarkTargetable(entity, faction, targetable, threatWeight);
      },
      unmark: (entity, faction = 0) => {
        this.guardSetupMutation('ai.targets.unmark');
        return this.encoder.encodeAiMarkTargetable(entity, faction, false, 0);
      },
      setTarget: (
        agent,
        target,
        priority = 0,
        fallbackX = 0,
        fallbackY = 0,
        fallbackZ = 0,
      ) => {
        this.guardSetupMutation('ai.targets.setTarget');
        return this.encoder.encodeAiSetTarget(
          agent,
          target,
          priority,
          fallbackX,
          fallbackY,
          fallbackZ,
        );
      },
      clearTarget: (agent) => {
        this.guardSetupMutation('ai.targets.clearTarget');
        return this.encoder.encodeAiSetTarget(agent, NONE_ENTITY, 0, 0, 0, 0);
      },
    };

    this.agents = {
      set: (agent: Entity, opts: AiAgentOptions = {}) => {
        this.guardSetupMutation('ai.agents.set');
        const tiledGoalPlus1 = encodeTiledGoalPlus1ForSet(opts.tiledGoalId);
        const role = resolveAiRoleCode(opts.role);
        const btTreeId =
          opts.btTreeId !== undefined && Number.isFinite(opts.btTreeId)
            ? Math.max(0, Math.min(7, Math.trunc(opts.btTreeId)))
            : 0;
        const personalityBias =
          opts.personalityBias !== undefined && Number.isFinite(opts.personalityBias)
            ? Math.max(0, Math.min(15, Math.trunc(opts.personalityBias)))
            : 0;
        const navSlotPlus1 = encodeNavSlotPlus1ForSet(opts.navSlot);
        const extWord =
          tiledGoalPlus1 !== 0 ||
          role !== 0 ||
          btTreeId !== 0 ||
          personalityBias !== 0 ||
          navSlotPlus1 !== 0
            ? packAiAgentExtWord(
                tiledGoalPlus1,
                role,
                btTreeId,
                personalityBias,
                navSlotPlus1,
              )
            : 0;
        const resolvedFlags = opts.flags ?? (AI_AGENT_FLAG_TARGETABLE | AI_AGENT_FLAG_NAV);
        this.onAgentNavMeta?.(agent, (resolvedFlags & AI_AGENT_FLAG_NAV) !== 0);
        return this.encoder.encodeAiAgentSet(
          agent,
          opts.archetype ?? 0,
          opts.brain ?? AiBrainKind.Fsm,
          opts.faction ?? 0,
          opts.lod === undefined ? AI_LOD_AUTO & 0xff : opts.lod,
          resolvedFlags,
          opts.homeX ?? 0,
          opts.homeY ?? 0,
          opts.homeZ ?? 0,
          opts.leashRadiusM ?? 0,
          extWord,
        );
      },
      tune: (agent: Entity, opts: AiAgentTuneOptions): boolean => {
        this.guardSetupMutation('ai.agents.tune');
        let tuneFlags = 0;
        let tiledGoalPlus1 = 0;
        let role = 0;
        let btTreeId = 0;
        let personalityBias = 0;
        let navSlotPlus1 = 0;
        let orcaHorizonS = 0;

        if (opts.tiledGoalId !== undefined) {
          tuneFlags |= AI_TUNE_FLAG_TILED_GOAL;
          if (
            opts.tiledGoalId !== null &&
            Number.isFinite(opts.tiledGoalId) &&
            Math.trunc(opts.tiledGoalId) >= 0 &&
            Math.trunc(opts.tiledGoalId) < AI_NO_TILED_GOAL
          ) {
            tiledGoalPlus1 = Math.trunc(opts.tiledGoalId) + 1;
          }
        }
        if (opts.role !== undefined) {
          tuneFlags |= AI_TUNE_FLAG_ROLE;
          role = resolveAiRoleCode(opts.role);
        }
        if (opts.btTreeId !== undefined) {
          tuneFlags |= AI_TUNE_FLAG_BT_TREE;
          btTreeId = Number.isFinite(opts.btTreeId)
            ? Math.max(0, Math.min(7, Math.trunc(opts.btTreeId)))
            : 0;
        }
        if (opts.navSlot !== undefined) {
          tuneFlags |= AI_TUNE_FLAG_NAV_SLOT;
          if (opts.navSlot !== null && Number.isFinite(opts.navSlot)) {
            const slot = Math.trunc(opts.navSlot);
            if (slot >= 0 && slot <= 3) {
              navSlotPlus1 = slot + 1;
            }
          }
        }
        if (opts.personalityBias !== undefined) {
          tuneFlags |= AI_TUNE_FLAG_PERSONALITY;
          personalityBias = Number.isFinite(opts.personalityBias)
            ? Math.max(0, Math.min(15, Math.trunc(opts.personalityBias)))
            : 0;
        }
        if (opts.orcaHorizonS !== undefined) {
          tuneFlags |= AI_TUNE_FLAG_ORCA_HORIZON;
          orcaHorizonS = Number.isFinite(opts.orcaHorizonS) ? opts.orcaHorizonS : 0;
        }
        if (tuneFlags === 0) return true;
        const extWord = packAiAgentExtWord(
          tiledGoalPlus1,
          role,
          btTreeId,
          personalityBias,
          navSlotPlus1,
        );
        return this.encoder.encodeAiTuneAgent(agent, tuneFlags, extWord, orcaHorizonS);
      },
      remove: (agent: Entity) => {
        this.guardSetupMutation('ai.agents.remove');
        this.onAgentNavMeta?.(agent, false);
        return this.encoder.encodeAiAgentRemove(agent);
      },
      setLod: (agent: Entity, lod: number | 'auto') => {
        this.guardSetupMutation('ai.agents.setLod');
        return this.encoder.encodeAiSetLodTier(
          agent,
          lod === 'auto' ? AI_LOD_AUTO : lod & 0xff,
        );
      },
    };

    this.influence = {
      stamp: (layer, x, y, z, radius, strength = 10.0) => {
        this.guardSetupMutation('ai.influence.stamp');
        return this.encoder.encodeAiInfluenceStamp(layer, x, y, z, radius, strength);
      },
      stampDanger: (x, y, z, radius, strength = 10.0) => {
        this.guardSetupMutation('ai.influence.stampDanger');
        return this.encoder.encodeAiInfluenceStamp(
          AiInfluenceLayer.Danger,
          x,
          y,
          z,
          radius,
          strength,
        );
      },
      stampThreat: (x, y, z, radius, strength = 10.0) => {
        this.guardSetupMutation('ai.influence.stampThreat');
        return this.encoder.encodeAiInfluenceStamp(
          AiInfluenceLayer.Threat,
          x,
          y,
          z,
          radius,
          strength,
        );
      },
      stampAlly: (x, y, z, radius, strength = 10.0) => {
        this.guardSetupMutation('ai.influence.stampAlly');
        return this.encoder.encodeAiInfluenceStamp(
          AiInfluenceLayer.Ally,
          x,
          y,
          z,
          radius,
          strength,
        );
      },
    };

    this.defs = {
      setField: (archetypeId, fieldId, value, isFloat = false) => {
        this.guardSetupMutation('ai.defs.setField');
        if (fieldId < 0 || fieldId >= AI_DEF_FIELD_COUNT) return false;
        return isFloat
          ? this.encoder.encodeAiDefSetF32(archetypeId, fieldId, value)
          : this.encoder.encodeAiDefSetU32(archetypeId, fieldId, value);
      },
      configure: (archetypeId: number, spec: AiArchetypeDefSpec): boolean => {
        this.guardSetupMutation('ai.defs.configure');
        let ok = true;
        if (spec.brainKind !== undefined) {
          ok =
            this.encoder.encodeAiDefSetU32(
              archetypeId,
              AiDefField.BrainKind,
              spec.brainKind,
            ) && ok;
        }
        if (spec.moveSpeed !== undefined) {
          ok =
            this.encoder.encodeAiDefSetF32(
              archetypeId,
              AiDefField.MoveSpeed,
              spec.moveSpeed,
            ) && ok;
        }
        if (spec.sightRange !== undefined) {
          ok =
            this.encoder.encodeAiDefSetF32(
              archetypeId,
              AiDefField.SightRange,
              spec.sightRange,
            ) && ok;
        }
        if (spec.sightFovCos !== undefined) {
          ok =
            this.encoder.encodeAiDefSetF32(
              archetypeId,
              AiDefField.SightFovCos,
              spec.sightFovCos,
            ) && ok;
        }
        if (spec.hearingRange !== undefined) {
          ok =
            this.encoder.encodeAiDefSetF32(
              archetypeId,
              AiDefField.HearingRange,
              spec.hearingRange,
            ) && ok;
        }
        if (spec.attackRange !== undefined) {
          ok =
            this.encoder.encodeAiDefSetF32(
              archetypeId,
              AiDefField.AttackRange,
              spec.attackRange,
            ) && ok;
        }
        if (spec.attackCooldownTicks !== undefined) {
          ok =
            this.encoder.encodeAiDefSetU32(
              archetypeId,
              AiDefField.AttackCooldownTicks,
              spec.attackCooldownTicks,
            ) && ok;
        }
        if (spec.maxHp !== undefined) {
          ok =
            this.encoder.encodeAiDefSetF32(
              archetypeId,
              AiDefField.MaxHp,
              spec.maxHp,
            ) && ok;
        }
        if (spec.preferredRange !== undefined) {
          ok =
            this.encoder.encodeAiDefSetF32(
              archetypeId,
              AiDefField.PreferredRange,
              spec.preferredRange,
            ) && ok;
        }
        if (spec.flags !== undefined) {
          ok =
            this.encoder.encodeAiDefSetU32(
              archetypeId,
              AiDefField.Flags,
              spec.flags,
            ) && ok;
        }
        if (spec.attackTokenCost !== undefined) {
          ok =
            this.encoder.encodeAiDefSetU32(
              archetypeId,
              AiDefField.AttackTokenCost,
              spec.attackTokenCost,
            ) && ok;
        }
        if (spec.strafeWeight !== undefined) {
          ok =
            this.encoder.encodeAiDefSetF32(
              archetypeId,
              AiDefField.StrafeWeight,
              spec.strafeWeight,
            ) && ok;
        }
        if (spec.separationRadius !== undefined) {
          ok =
            this.encoder.encodeAiDefSetF32(
              archetypeId,
              AiDefField.SeparationRadius,
              spec.separationRadius,
            ) && ok;
        }
        if (spec.tacticalCooldownTicks !== undefined) {
          ok =
            this.encoder.encodeAiDefSetU32(
              archetypeId,
              AiDefField.TacticalCooldownTicks,
              spec.tacticalCooldownTicks,
            ) && ok;
        }
        if (spec.forgetTtlTicks !== undefined) {
          ok =
            this.encoder.encodeAiDefSetU32(
              archetypeId,
              AiDefField.ForgetTtlTicks,
              spec.forgetTtlTicks,
            ) && ok;
        }
        return ok;
      },
    };

    this.noise = {
      emit: (x, y, z, loudnessM, opts) => {
        this.guardSetupMutation('ai.noise.emit');
        return this.encoder.encodeAiEmitNoise(
          opts?.source ?? GAME_NONE_ENTITY,
          opts?.faction ?? 0,
          x,
          y,
          z,
          loudnessM,
          opts?.kind ?? 0,
        );
      },
    };

    this.tactical = {
      query: (agent, queryKind, threatX, threatY, threatZ, searchRadiusM, requestId): number => {
        this.guardSetupMutation('ai.tactical.query');
        let reqId: number;
        if (requestId !== undefined) {
          reqId = requestId >>> 0;
        } else {
          reqId = this.nextTacticalReqId++;
          if (this.nextTacticalReqId > 0xffff_fffe) this.nextTacticalReqId = 1;
        }
        this.encoder.encodeAiTacticalQuery(
          agent,
          queryKind,
          threatX,
          threatY,
          threatZ,
          searchRadiusM,
          reqId,
        );
        return reqId;
      },
      cover: (agent, threatX, threatY, threatZ, searchRadiusM, requestId) =>
        this.tactical.query(
          agent,
          AiTacticalQueryKind.Cover,
          threatX,
          threatY,
          threatZ,
          searchRadiusM,
          requestId,
        ),
      flank: (agent, threatX, threatY, threatZ, searchRadiusM, requestId) =>
        this.tactical.query(
          agent,
          AiTacticalQueryKind.Flank,
          threatX,
          threatY,
          threatZ,
          searchRadiusM,
          requestId,
        ),
      retreat: (agent, threatX, threatY, threatZ, searchRadiusM, requestId) =>
        this.tactical.query(
          agent,
          AiTacticalQueryKind.Retreat,
          threatX,
          threatY,
          threatZ,
          searchRadiusM,
          requestId,
        ),
      ambush: (agent, threatX, threatY, threatZ, searchRadiusM, requestId) =>
        this.tactical.query(
          agent,
          AiTacticalQueryKind.Ambush,
          threatX,
          threatY,
          threatZ,
          searchRadiusM,
          requestId,
        ),
    };

    this.budget = {
      applyPreset: (tier: AiQualityTierName) => {
        this.guardSetupMutation('ai.budget.applyPreset');
        const enumVal =
          tier === 'auto'
            ? resolveAutoAiQualityTierEnum()
            : mapAiQualityTierEnum(tier);
        return this.encoder.encodeAiApplyPreset(enumVal);
      },
      setWord: (wordIndex, valueBits, isFloat = false) => {
        this.guardSetupMutation('ai.budget.setWord');
        return isFloat
          ? this.encoder.encodeAiConfigureFloatWord(wordIndex, valueBits)
          : this.encoder.encodeAiConfigureWord(wordIndex, valueBits);
      },
      setLimits: (overrides: AiBudgetOverrides): boolean => {
        this.guardSetupMutation('ai.budget.setLimits');
        let ok = true;
        if (overrides.qualityTier !== undefined) {
          const tierVal =
            typeof overrides.qualityTier === 'string'
              ? mapAiQualityTierEnum(overrides.qualityTier)
              : overrides.qualityTier;
          ok = this.encoder.encodeAiConfigureWord(AiBudgetWord.QualityTier, tierVal) && ok;
        }
        if (overrides.losRaysPerTick !== undefined) {
          ok =
            this.encoder.encodeAiConfigureWord(
              AiBudgetWord.LosRaysPerTick,
              overrides.losRaysPerTick,
            ) && ok;
        }
        if (overrides.aiThinkPerTick !== undefined) {
          ok =
            this.encoder.encodeAiConfigureWord(
              AiBudgetWord.AiThinkPerTick,
              overrides.aiThinkPerTick,
            ) && ok;
        }
        if (overrides.astarExpansionsPerTick !== undefined) {
          ok =
            this.encoder.encodeAiConfigureWord(
              AiBudgetWord.AstarExpansionsPerTick,
              overrides.astarExpansionsPerTick,
            ) && ok;
        }
        if (overrides.navSliceCells !== undefined) {
          ok =
            this.encoder.encodeAiConfigureWord(
              AiBudgetWord.NavSliceCells,
              overrides.navSliceCells,
            ) && ok;
        }
        if (overrides.avoidMaxNear !== undefined) {
          ok =
            this.encoder.encodeAiConfigureWord(
              AiBudgetWord.AvoidMaxNear,
              overrides.avoidMaxNear,
            ) && ok;
        }
        if (overrides.avoidKCand !== undefined) {
          ok =
            this.encoder.encodeAiConfigureWord(AiBudgetWord.AvoidKCand, overrides.avoidKCand) &&
            ok;
        }
        if (overrides.maxAgents !== undefined) {
          ok =
            this.encoder.encodeAiConfigureWord(AiBudgetWord.MaxAgents, overrides.maxAgents) && ok;
        }
        if (overrides.noiseEventsPerTick !== undefined) {
          ok =
            this.encoder.encodeAiConfigureWord(
              AiBudgetWord.NoiseEventsPerTick,
              overrides.noiseEventsPerTick,
            ) && ok;
        }
        if (overrides.attackTokens !== undefined) {
          ok =
            this.encoder.encodeAiConfigureWord(
              AiBudgetWord.AttackTokens,
              overrides.attackTokens,
            ) && ok;
        }
        if (overrides.lodFullRadiusM !== undefined) {
          ok =
            this.encoder.encodeAiConfigureFloatWord(
              AiBudgetWord.LodFullRadiusM,
              overrides.lodFullRadiusM,
            ) && ok;
        }
        if (overrides.lodReducedRadiusM !== undefined) {
          ok =
            this.encoder.encodeAiConfigureFloatWord(
              AiBudgetWord.LodReducedRadiusM,
              overrides.lodReducedRadiusM,
            ) && ok;
        }
        if (overrides.lodCrowdRadiusM !== undefined) {
          ok =
            this.encoder.encodeAiConfigureFloatWord(
              AiBudgetWord.LodCrowdRadiusM,
              overrides.lodCrowdRadiusM,
            ) && ok;
        }
        if (overrides.debugMask !== undefined) {
          ok =
            this.encoder.encodeAiConfigureWord(AiBudgetWord.DebugMask, overrides.debugMask) && ok;
        }
        return ok;
      },
      readInfo: () => this.readInfo(),
      readStats: () => this.readStats(),
    };

    this.debug = {
      setMask: (mask, agentFilter = GAME_NONE_ENTITY) =>
        this.encoder.encodeAiSetDebugMask(mask, agentFilter),
      enable: (mask = DEBUG_MASK_ALL, agentFilter = GAME_NONE_ENTITY) =>
        this.encoder.encodeAiSetDebugMask(mask, agentFilter),
      disable: () => this.encoder.encodeAiSetDebugMask(DEBUG_MASK_NONE, GAME_NONE_ENTITY),
      readFlightRecords: (out) => this.readFlightRecords(out),
    };

    const subscribeKind = (kind: number, listener: AiEventListener): (() => void) => {
      let arr = this.kindListeners.get(kind);
      if (!arr) {
        arr = [];
        this.kindListeners.set(kind, arr);
      }
      arr.push(listener);
      return () => {
        const list = this.kindListeners.get(kind);
        if (!list) return;
        const idx = list.indexOf(listener);
        if (idx >= 0) list.splice(idx, 1);
      };
    };

    this.events = {
      on: subscribeKind,
      onAny: (listener) => {
        this.anyListeners.push(listener);
        return () => {
          const idx = this.anyListeners.indexOf(listener);
          if (idx >= 0) this.anyListeners.splice(idx, 1);
        };
      },
      onTargetAcquired: (fn) => subscribeKind(GameEventKind.AiTargetAcquired, fn),
      onTargetLost: (fn) => subscribeKind(GameEventKind.AiTargetLost, fn),
      onStateChanged: (fn) => subscribeKind(GameEventKind.AiStateChanged, fn),
      onAttackStarted: (fn) => subscribeKind(GameEventKind.AiAttackStarted, fn),
      onDamaged: (fn) => subscribeKind(GameEventKind.AiDamaged, fn),
      onKilled: (fn) => subscribeKind(GameEventKind.AiKilled, fn),
      onNoiseHeard: (fn) => subscribeKind(GameEventKind.AiNoiseHeard, fn),
      onTacticalResult: (fn) => subscribeKind(GameEventKind.AiTacticalResult, fn),
    };
  }

  public setDiagnosticState(diag: DiagnosticState | null): void {
    this.diagState = diag;
  }

  public setGameSetupPhase(active: boolean): void {
    this.inGameSetupPhase = active;
  }

  public setAgentNavMetaCallback(cb?: (entity: Entity, hasNavAi: boolean) => void): void {
    this.onAgentNavMeta = cb;
  }

  private guardSetupMutation(methodName: string): void {
    if (!this.inGameSetupPhase || !this.diagState) return;
    emitDiagnostic(
      this.diagState,
      {
        code: 'GE_E003',
        severity: 'warn',
        phase: 'setup',
        message: `${methodName}() was called inside setup() before world initialization (onInit).`,
        fix: `Move runtime mutations into g.behavior('init', { start() { ... } }).`,
        context: { method: methodName },
      },
      `GE_E003:${methodName}`,
    );
  }

  public bindContext(ctx: EngineGameHostContext | null): void {
    this.hostCtx = ctx;
    this.sim = ctx?.sim ?? null;
  }

  public bindSim(sim: SimWasmExports | null): void {
    this.sim = sim;
  }

  public setTiledNavEnabled(enabled: boolean): void {
    this.tiledNavEnabled = enabled;
    if (enabled) this.pendingTiledSync = true;
  }

  /** Lazily initializes Wasm tiled nav sector caches once `NavInfo` has a configured grid. */
  public syncTiledIfPending(): void {
    if (!this.tiledNavEnabled || !this.pendingTiledSync) return;
    const sim = this.sim;
    if (!sim || typeof sim.sim_nav_are_connected !== 'function') return;
    const infoPtr =
      (typeof sim.sim_nav_info_ptr === 'function' ? sim.sim_nav_info_ptr() >>> 0 : 0) ||
      (this.hostCtx?.features.get(SimFeatureId.Nav)?.ptr ?? 0);
    if (infoPtr <= 0 || infoPtr + NAV_INFO_BYTES > sim.memory.buffer.byteLength) return;
    const dv = this.getDataView(sim.memory.buffer);
    if (dv.getUint32(infoPtr + NAV_INFO_BYTE_OFFSETS.magic, true) !== NAV_INFO_MAGIC) return;
    const w = dv.getUint32(infoPtr + NAV_INFO_BYTE_OFFSETS.w, true);
    const h = dv.getUint32(infoPtr + NAV_INFO_BYTE_OFFSETS.h, true);
    if (w === 0 || h === 0) return;
    const flags = dv.getUint32(infoPtr + NAV_INFO_BYTE_OFFSETS.flags, true);
    if ((flags & NAV_INFO_FLAG_TILED_CACHE) === 0) {
      sim.sim_nav_are_connected(0, 0, 0, 0);
      sim.sim_nav_stats_ptr?.();
    }
    this.pendingTiledSync = false;
  }

  /** Dispatches a raw `GameEvent` (`160..=191`) into subscribed `g.ai.events` listeners with 0 allocations. */
  public dispatchEvent(
    kind: number,
    flags: number,
    aux16: number,
    a: number,
    b: number,
    x: number,
    y: number,
    z: number,
    magnitude: number,
    tick: number,
  ): void {
    const kindList = this.kindListeners.get(kind);
    const hasKind = kindList !== undefined && kindList.length > 0;
    const hasAny = this.anyListeners.length > 0;
    if (!hasKind && !hasAny) return;

    const ev = this.scratchEvent;
    ev.kind = kind;
    ev.flags = flags;
    ev.aux16 = aux16;
    ev.a = a;
    ev.b = b;
    ev.x = x;
    ev.y = y;
    ev.z = z;
    ev.magnitude = magnitude;
    ev.tick = tick;

    if (kindList) {
      for (let i = 0; i < kindList.length; i++) {
        kindList[i]!(ev);
      }
    }
    for (let i = 0; i < this.anyListeners.length; i++) {
      this.anyListeners[i]!(ev);
    }
  }

  private getDataView(buf: ArrayBufferLike): DataView {
    if (this.cachedBuf !== buf || !this.cachedDv) {
      this.cachedBuf = buf;
      this.cachedDv = new DataView(buf);
    }
    return this.cachedDv;
  }

  private resolveAiInfoPtr(sim: SimWasmExports): number {
    const directPtr = typeof sim.sim_ai_info_ptr === 'function' ? sim.sim_ai_info_ptr() >>> 0 : 0;
    if (directPtr > 0) return directPtr;
    return this.hostCtx?.features.get(SimFeatureId.Ai)?.ptr ?? 0;
  }

  private sampleNavFlow(slot: number, x: number, z: number): NavSampleResult | null {
    const sim = this.sim;
    if (
      !sim ||
      typeof sim.sim_nav_sample !== 'function' ||
      typeof sim.sim_scratch_ptr !== 'function' ||
      !this.views.isBound()
    ) {
      return null;
    }
    const scratchPtr = sim.sim_scratch_ptr() >>> 0;
    if (scratchPtr === 0 || scratchPtr + 8 > this.views.u8.byteLength) return null;
    const status = sim.sim_nav_sample(slot & 0xff, x, z, scratchPtr);
    const w = scratchPtr >>> 2;
    this.scratchSampleDir[0] = this.views.f32[w] ?? 0;
    this.scratchSampleDir[1] = this.views.f32[w + 1] ?? 0;
    this.scratchSampleResult.status = status;
    this.scratchSampleResult.dx = this.scratchSampleDir[0];
    this.scratchSampleResult.dz = this.scratchSampleDir[1];
    return this.scratchSampleResult;
  }

  private sampleNav2dFlow(slot: number, x: number, y: number): Nav2dSampleResult | null {
    const res = this.sampleNavFlow(slot, x, y);
    if (!res) return null;
    this.scratchNav2dDir[0] = res.dx;
    this.scratchNav2dDir[1] = res.dz;
    this.scratchNav2dResult.status = res.status;
    this.scratchNav2dResult.dx = res.dx;
    this.scratchNav2dResult.dy = res.dz;
    return this.scratchNav2dResult;
  }

  private sampleNavTiled(
    goalId: number,
    gx: number,
    gz: number,
    ax: number,
    az: number,
  ): NavSampleResult | null {
    const sim = this.sim;
    if (
      !sim ||
      typeof sim.sim_nav_sample_tiled !== 'function' ||
      typeof sim.sim_scratch_ptr !== 'function' ||
      !this.views.isBound()
    ) {
      return null;
    }
    const scratchPtr = sim.sim_scratch_ptr() >>> 0;
    if (scratchPtr === 0 || scratchPtr + 8 > this.views.u8.byteLength) return null;
    const status = sim.sim_nav_sample_tiled(goalId >>> 0, gx, gz, ax, az, scratchPtr);
    const w = scratchPtr >>> 2;
    this.scratchSampleDir[0] = this.views.f32[w] ?? 0;
    this.scratchSampleDir[1] = this.views.f32[w + 1] ?? 0;
    this.scratchSampleResult.status = status;
    this.scratchSampleResult.dx = this.scratchSampleDir[0];
    this.scratchSampleResult.dz = this.scratchSampleDir[1];
    return this.scratchSampleResult;
  }

  public readInfo(): EngineAiInfoSnapshot | null {
    const sim = this.sim;
    if (!sim) return null;
    const ptr = this.resolveAiInfoPtr(sim);
    const memBuf = sim.memory.buffer;
    if (ptr <= 0 || ptr + AI_INFO_BYTES > memBuf.byteLength) return null;
    const dv = this.getDataView(memBuf);
    const magic = dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.magic, true);
    const version = dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.version, true);
    if (magic !== AI_INFO_MAGIC || version !== AI_ABI_VERSION) return null;

    return {
      magic,
      version,
      flags: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.flags, true),
      agentCapacity: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.agentCapacity, true),
      factionCount: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.factionCount, true),
      archetypeCount: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.archetypeCount, true),
      debugMask: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.debugMask, true),
      flightRecordCapacity: dv.getUint32(ptr + AI_INFO_BYTE_OFFSETS.flightRecordCapacity, true),
      budget: this.readBudgetAt(dv, ptr + AI_INFO_BYTE_OFFSETS.budget),
      stats: this.readStatsAt(dv, ptr + AI_INFO_BYTE_OFFSETS.stats),
    };
  }

  public readStats(): EngineAiStatsSnapshot | null {
    const sim = this.sim;
    if (!sim) return null;
    const memBuf = sim.memory.buffer;
    const directStatsPtr =
      typeof sim.sim_ai_stats_ptr === 'function' ? sim.sim_ai_stats_ptr() >>> 0 : 0;
    if (directStatsPtr > 0 && directStatsPtr + AI_STATS_BYTES <= memBuf.byteLength) {
      return this.readStatsAt(this.getDataView(memBuf), directStatsPtr);
    }
    const info = this.readInfo();
    return info ? info.stats : null;
  }

  public readFlightRecords(out: EngineAiFlightRecord[] = []): EngineAiFlightRecord[] {
    out.length = 0;
    const sim = this.sim;
    if (!sim) return out;
    const memBuf = sim.memory.buffer;
    const info = this.readInfo();
    const stats = info?.stats ?? this.readStats();

    let ringPtr = typeof sim.sim_ai_flight_ptr === 'function' ? sim.sim_ai_flight_ptr() >>> 0 : 0;
    let cap = Math.min(
      info && info.flightRecordCapacity > 0
        ? info.flightRecordCapacity
        : AI_FLIGHT_RECORD_CAPACITY,
      AI_FLIGHT_RECORD_CAPACITY,
    );

    if (ringPtr === 0) {
      const feat = this.hostCtx?.features.get(SimFeatureId.Ai);
      if (feat && feat.ptr > 0 && feat.len >= AI_INFO_BYTES + AI_FLIGHT_RECORD_BYTES) {
        ringPtr = feat.ptr + AI_INFO_BYTES;
        cap = Math.min(cap, Math.floor((feat.len - AI_INFO_BYTES) / AI_FLIGHT_RECORD_BYTES));
      }
    }

    if (ringPtr <= 0 || cap <= 0 || ringPtr + cap * AI_FLIGHT_RECORD_BYTES > memBuf.byteLength) {
      return out;
    }

    const dv = this.getDataView(memBuf);
    const cursor = stats ? stats.flightRecordCursor >>> 0 : cap;
    const valid = Math.min(cursor, cap);
    const startIdx = cursor - valid;

    for (let i = 0; i < valid; i++) {
      const slot = (startIdx + i) % cap;
      const off = ringPtr + slot * AI_FLIGHT_RECORD_BYTES;
      const kind = dv.getUint8(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.kind);
      if (kind === AiFlightRecordKind.None) continue;
      const posOff = off + AI_FLIGHT_RECORD_BYTE_OFFSETS.pos;
      out.push({
        tick: dv.getUint32(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.tick, true),
        entity: dv.getUint32(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.entity, true),
        kind,
        brainKind: dv.getUint8(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.brainKind),
        fromState: dv.getUint8(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.fromState),
        toState: dv.getUint8(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.toState),
        target: dv.getUint32(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.target, true),
        pos: [
          dv.getFloat32(posOff, true),
          dv.getFloat32(posOff + 4, true),
          dv.getFloat32(posOff + 8, true),
        ],
        value: dv.getFloat32(off + AI_FLIGHT_RECORD_BYTE_OFFSETS.value, true),
      });
    }
    return out;
  }

  private readBudgetAt(dv: DataView, budgetOff: number): EngineAiBudgetSnapshot {
    const pOff = budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.lodPeriodTicks;
    return {
      qualityTier: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.qualityTier, true),
      losRaysPerTick: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.losRaysPerTick, true),
      aiThinkPerTick: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.aiThinkPerTick, true),
      astarExpansionsPerTick: dv.getUint32(
        budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.astarExpansionsPerTick,
        true,
      ),
      navSliceCells: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.navSliceCells, true),
      avoidMaxNear: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.avoidMaxNear, true),
      avoidKCand: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.avoidKCand, true),
      maxAgents: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.maxAgents, true),
      noiseEventsPerTick: dv.getUint32(
        budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.noiseEventsPerTick,
        true,
      ),
      attackTokens: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.attackTokens, true),
      lodFullRadiusM: dv.getFloat32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.lodFullRadiusM, true),
      lodReducedRadiusM: dv.getFloat32(
        budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.lodReducedRadiusM,
        true,
      ),
      lodCrowdRadiusM: dv.getFloat32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.lodCrowdRadiusM, true),
      lodPeriodTicks: [
        dv.getUint8(pOff),
        dv.getUint8(pOff + 1),
        dv.getUint8(pOff + 2),
        dv.getUint8(pOff + 3),
      ],
      debugMask: dv.getUint32(budgetOff + AI_BUDGET_CONFIG_BYTE_OFFSETS.debugMask, true),
    };
  }

  private readStatsAt(dv: DataView, statsOff: number): EngineAiStatsSnapshot {
    const lOff = statsOff + AI_STATS_BYTE_OFFSETS.lodCounts;
    return {
      activeAgents: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.activeAgents, true),
      targetableEntities: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.targetableEntities, true),
      thinksThisTick: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.thinksThisTick, true),
      losRaysThisTick: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.losRaysThisTick, true),
      noiseEventsThisTick: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.noiseEventsThisTick, true),
      astarExpansionsThisTick: dv.getUint32(
        statsOff + AI_STATS_BYTE_OFFSETS.astarExpansionsThisTick,
        true,
      ),
      attackTokensActive: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.attackTokensActive, true),
      tick: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.tick, true),
      lodCounts: [
        dv.getUint32(lOff, true),
        dv.getUint32(lOff + 4, true),
        dv.getUint32(lOff + 8, true),
        dv.getUint32(lOff + 12, true),
      ],
      flightRecordCursor: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.flightRecordCursor, true),
      debugPrimitivesWritten: dv.getUint32(
        statsOff + AI_STATS_BYTE_OFFSETS.debugPrimitivesWritten,
        true,
      ),
      thinksDeferred: dv.getUint32(statsOff + AI_STATS_BYTE_OFFSETS.thinksDeferred, true),
    };
  }
}

export {
  AI_COMMAND_BYTE_OFFSETS,
  AI_NO_TILED_GOAL,
  AI_TUNE_FLAG_BT_TREE,
  AI_TUNE_FLAG_NAV_SLOT,
  AI_TUNE_FLAG_ORCA_HORIZON,
  AI_TUNE_FLAG_PERSONALITY,
  AI_TUNE_FLAG_ROLE,
  AI_TUNE_FLAG_TILED_GOAL,
  AiBrainKind,
  AiBudgetWord,
  AiDefField,
  AiInfluenceLayer,
  AiQualityTier,
  AiRelation,
  AiTacticalQueryKind,
  packAiAgentExtWord,
  packAiAgentWord,
  type EngineAiSnapshot,
};
