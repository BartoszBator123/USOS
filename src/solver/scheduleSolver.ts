import {
  BlockedHourOverride,
  BlockedTimeSlot,
  CommuteDurationMap,
  CommuteShortfall,
  CourseData,
  DayIndex,
  GroupOption,
  LunchBreakConfig,
  OptimizationStrategy,
  ScheduledBlock,
  ScheduleMetrics,
  ScheduleVariant,
  SolverConstraints,
  SolverResult,
  TimeMeeting,
  TimeOverlapCollision,
  TravelModeOption,
} from '../types/schedule';
import {
  estimateHeuristicTravelMinutes,
  makeCommuteKey,
  normalizeBuildingName,
} from '../services/googleMapsTravel';
import {
  computeMeetingDateOverlapInfo,
  DAY_NAMES_PL,
  DAY_SHORT_PL,
  formatMinutes,
  meetingsTemporalOverlap,
  normalizeWeekParity,
} from '../utils/time';

// Safety-only guard limits: algorithm runs exhaustively until optimum or runaway guard
const PASS1_TIME_BUDGET_MS = 600_000;
const PASS1_ELITE_CAP = 3000;
const SINGLE_OBJ_TIME_BUDGET_MS = 180_000;
const SINGLE_OBJ_NODE_LIMIT = 15_000_000;
const EPSILON_TIME_BUDGET_MS = 180_000;
const EPSILON_NODE_LIMIT = 15_000_000;
const PASS2_TIME_BUDGET_MS = 240_000;
const PASS2_ELITE_CAP = 1500;
const PASS3_TIME_BUDGET_MS = 240_000;
const PASS3_ELITE_CAP = 1000;
const LOCAL_SEARCH_BUDGET_MS = 120_000;
const SUBPASS_LOCAL_SEARCH_MS = 60_000;
const MAX_SEARCH_NODES = 60_000_000;

interface CompressedOption {
  groupNumber: number;
  equivalentGroupNumbers: number[];
  lecturer?: string;
  lecturerPenalty: number;
  meetings: TimeMeeting[];
  blockedOverrides: BlockedHourOverride[];
  blockedPenalty: number;
  evenDayMask: number;
  oddDayMask: number;
  evenMinStart: Int16Array;
  evenMaxEnd: Int16Array;
  evenDayMins: Int16Array;
  evenDayBlocks: Int16Array;
  oddMinStart: Int16Array;
  oddMaxEnd: Int16Array;
  oddDayMins: Int16Array;
  oddDayBlocks: Int16Array;
}

interface DecisionVariable {
  varKey: string; // `${courseId}::${unitKey}`
  courseId: string;
  courseName: string;
  unitKey: string;
  classType: string;
  colorIndex: number;
  priorityWeight: number;
  options: CompressedOption[];
}

interface RawCandidate {
  selections: Record<string, number>;
  blocks: ScheduledBlock[];
  metrics: ScheduleMetrics;
  omittedUnits: string[];
  commuteShortfalls: CommuteShortfall[];
  blockedHourOverrides: BlockedHourOverride[];
  blockedPenalty: number;
  lecturerPenalty: number;
  includedUtility: number;
  relaxedMinBreakUsed?: boolean;
  chosenOptIndices: number[]; // indexed by orderedVars position (-1 if omitted)
}

interface EvalContext {
  strategies: OptimizationStrategy[];
  strategyWeights: Record<OptimizationStrategy, number>;
  strategyScales: Record<OptimizationStrategy, number>;
  strategyCalibration: Record<OptimizationStrategy, number>;
  freeDays: DayIndex[];
  preferredLecturers: Set<string>;
  avoidedLecturers: Set<string>;
  morningThresholdMin: number | null;
  eveningThresholdMin: number | null;
  minBreakMinutes: number;
  preferredMinBreakMinutes?: number;
  useTravelTimes: boolean;
  enforceTravelAsHardConstraint: boolean;
  travelMode: TravelModeOption;
  commuteMap: CommuteDurationMap;
  maxConsecutiveMinutes: number;
  lunchBreak?: LunchBreakConfig;
}

function normalizeLecturerName(name?: string): string {
  return (name || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function lecturerMatchesSet(lecturer: string | undefined, targets: Set<string>): boolean {
  if (!lecturer || targets.size === 0) return false;
  const parts = lecturer.split(',').map((p) => normalizeLecturerName(p)).filter(Boolean);
  for (const part of parts) {
    if (targets.has(part)) return true;
  }
  return targets.has(normalizeLecturerName(lecturer));
}

function computeGapFatigue(gapAboveBufferMinutes: number): number {
  if (gapAboveBufferMinutes <= 0) return 0;
  if (gapAboveBufferMinutes <= 30) {
    return gapAboveBufferMinutes;
  }
  if (gapAboveBufferMinutes <= 75) {
    return 30 + (gapAboveBufferMinutes - 30) * 1.5;
  }
  return 30 + 45 * 1.5 + (gapAboveBufferMinutes - 75) * 2.25;
}

function normalizeActiveStrategies(
  strategy: OptimizationStrategy,
  strategies?: OptimizationStrategy[]
): OptimizationStrategy[] {
  const raw = strategies && strategies.length > 0 ? strategies : [strategy];
  const unique: OptimizationStrategy[] = [];
  for (const s of raw) {
    if (!unique.includes(s)) {
      unique.push(s);
    }
  }
  return unique.length > 0 ? unique : ['balanced'];
}

function buildStrategyWeightsAndScales(
  strategies: OptimizationStrategy[],
  rawWeights?: Partial<Record<OptimizationStrategy, number>>
): {
  strategyWeights: Record<OptimizationStrategy, number>;
  strategyScales: Record<OptimizationStrategy, number>;
} {
  const allKeys: OptimizationStrategy[] = [
    'balanced',
    'min_collisions',
    'min_gaps',
    'min_days',
    'late_start',
    'early_end',
    'free_day',
  ];
  const strategyWeights = {} as Record<OptimizationStrategy, number>;
  const strategyScales = {} as Record<OptimizationStrategy, number>;

  let sumPower = 0;
  for (const k of allKeys) {
    const raw = rawWeights?.[k];
    const clamped =
      typeof raw === 'number' && Number.isFinite(raw)
        ? Math.min(5, Math.max(1, Math.round(raw)))
        : 3;
    strategyWeights[k] = clamped;
    if (strategies.includes(k)) {
      sumPower += Math.pow(clamped, 1.5);
    }
  }

  for (const k of allKeys) {
    if (!strategies.includes(k) || sumPower <= 0) {
      strategyScales[k] = 0;
    } else if (strategies.length === 1) {
      strategyScales[k] = 0.7 + (strategyWeights[k] / 5) * 0.6;
    } else {
      strategyScales[k] = (Math.pow(strategyWeights[k], 1.5) / sumPower) * 1.28;
    }
  }

  return { strategyWeights, strategyScales };
}

function analyzeBlockedHourViolations(
  courseName: string,
  classType: string,
  meetings: TimeMeeting[],
  dayStartLimits: Partial<Record<DayIndex, number>>,
  blockedSlots: BlockedTimeSlot[]
): { overrides: BlockedHourOverride[]; penalty: number } {
  const overrides: BlockedHourOverride[] = [];
  let penalty = 0;

  for (const m of meetings) {
    const minAllowed = dayStartLimits[m.day];
    if (minAllowed !== undefined && m.startMin < minAllowed) {
      const overlap = Math.min(m.endMin, minAllowed) - m.startMin;
      const reason =
        minAllowed >= 24 * 60
          ? `dzień wyłączony (${DAY_NAMES_PL[m.day]})`
          : `początek dnia od ${formatMinutes(minAllowed)}`;
      overrides.push({
        courseName,
        classType,
        day: m.day,
        startMin: m.startMin,
        endMin: m.endMin,
        reason,
      });
      penalty += 3500 + Math.max(15, overlap) * 15;
    }

    for (const slot of blockedSlots) {
      if (
        slot.day === m.day &&
        slot.endMin > slot.startMin &&
        m.startMin < slot.endMin &&
        slot.startMin < m.endMin
      ) {
        const overlap = Math.min(m.endMin, slot.endMin) - Math.max(m.startMin, slot.startMin);
        overrides.push({
          courseName,
          classType,
          day: m.day,
          startMin: m.startMin,
          endMin: m.endMin,
          reason: `wyłączone godziny ${formatMinutes(slot.startMin)}–${formatMinutes(slot.endMin)}`,
        });
        penalty += 3500 + Math.max(15, overlap) * 15;
      }
    }
  }

  return { overrides, penalty };
}

function buildOptionMeetingSig(opt: GroupOption): string {
  return [...opt.meetings]
    .map((m) => {
      const datesKey =
        m.occurrenceDates && m.occurrenceDates.length > 0
          ? `@${m.occurrenceDates.join(',')}`
          : '';
      return `${m.day}:${m.startMin}-${m.endMin}:${normalizeBuildingName(m.building)}:${normalizeWeekParity(m.frequency)}${datesKey}`;
    })
    .sort()
    .join('|');
}

function groupOptionSymmetryKey(
  opt: GroupOption,
  blockedPenalty: number,
  lecturerPenalty: number,
  meetingSig?: string
): string {
  const sig = meetingSig ?? buildOptionMeetingSig(opt);
  return `${sig}#bp=${blockedPenalty}#lp=${lecturerPenalty}`;
}

function computeOptionDayStats(meetings: TimeMeeting[]): {
  evenDayMask: number;
  oddDayMask: number;
  evenMinStart: Int16Array;
  evenMaxEnd: Int16Array;
  evenDayMins: Int16Array;
  evenDayBlocks: Int16Array;
  oddMinStart: Int16Array;
  oddMaxEnd: Int16Array;
  oddDayMins: Int16Array;
  oddDayBlocks: Int16Array;
} {
  let evenDayMask = 0;
  let oddDayMask = 0;
  const evenMinStart = new Int16Array(6).fill(1440);
  const evenMaxEnd = new Int16Array(6);
  const evenDayMins = new Int16Array(6);
  const evenDayBlocks = new Int16Array(6);
  const oddMinStart = new Int16Array(6).fill(1440);
  const oddMaxEnd = new Int16Array(6);
  const oddDayMins = new Int16Array(6);
  const oddDayBlocks = new Int16Array(6);

  for (const m of meetings) {
    const p = normalizeWeekParity(m.frequency);
    const d = m.day;
    const bit = 1 << d;
    const dur = Math.max(0, m.endMin - m.startMin);
    if (p !== 'odd') {
      evenDayMask |= bit;
      if (m.startMin < evenMinStart[d]) evenMinStart[d] = m.startMin;
      if (m.endMin > evenMaxEnd[d]) evenMaxEnd[d] = m.endMin;
      evenDayMins[d] += dur;
      evenDayBlocks[d]++;
    }
    if (p !== 'even') {
      oddDayMask |= bit;
      if (m.startMin < oddMinStart[d]) oddMinStart[d] = m.startMin;
      if (m.endMin > oddMaxEnd[d]) oddMaxEnd[d] = m.endMin;
      oddDayMins[d] += dur;
      oddDayBlocks[d]++;
    }
  }
  return {
    evenDayMask,
    oddDayMask,
    evenMinStart,
    evenMaxEnd,
    evenDayMins,
    evenDayBlocks,
    oddMinStart,
    oddMaxEnd,
    oddDayMins,
    oddDayBlocks,
  };
}

function compressEquivalentOptions(
  courseName: string,
  classType: string,
  groups: GroupOption[],
  dayStartLimits: Partial<Record<DayIndex, number>>,
  blockedSlots: BlockedTimeSlot[],
  ctx: EvalContext,
  anchorDays: Set<number>,
  anchorBuildings: Set<string>
): CompressedOption[] {
  const unitHasPreferredLecturer =
    ctx.preferredLecturers.size > 0 &&
    groups.some((g) => lecturerMatchesSet(g.lecturer, ctx.preferredLecturers));

  const byKey = new Map<string, CompressedOption>();
  const minLecturerPenByMeetingSig = new Map<string, number>();
  const optMeetingSig = new Map<CompressedOption, string>();

  for (const g of groups) {
    const { overrides, penalty } = analyzeBlockedHourViolations(
      courseName,
      classType,
      g.meetings,
      dayStartLimits,
      blockedSlots
    );

    const isPreferred = lecturerMatchesSet(g.lecturer, ctx.preferredLecturers);
    const isAvoided = lecturerMatchesSet(g.lecturer, ctx.avoidedLecturers);
    let lecturerPenalty = 0;
    if (isAvoided) {
      lecturerPenalty += 650;
    } else if (unitHasPreferredLecturer && !isPreferred) {
      lecturerPenalty += 220;
    }

    const mSig = buildOptionMeetingSig(g);
    const prevMinLp = minLecturerPenByMeetingSig.get(mSig);
    if (prevMinLp === undefined || lecturerPenalty < prevMinLp) {
      minLecturerPenByMeetingSig.set(mSig, lecturerPenalty);
    }

    const key = groupOptionSymmetryKey(g, penalty, lecturerPenalty, mSig);
    const existing = byKey.get(key);
    if (existing) {
      existing.equivalentGroupNumbers.push(g.groupNumber);
      const preferNew =
        (!existing.lecturer && Boolean(g.lecturer)) ||
        (Boolean(existing.lecturer) === Boolean(g.lecturer) &&
          g.groupNumber < existing.groupNumber);
      if (preferNew) {
        existing.groupNumber = g.groupNumber;
        if (g.lecturer) existing.lecturer = g.lecturer;
      }
    } else {
      const stats = computeOptionDayStats(g.meetings);
      const compOpt: CompressedOption = {
        groupNumber: g.groupNumber,
        equivalentGroupNumbers: [g.groupNumber],
        lecturer: g.lecturer,
        lecturerPenalty,
        meetings: g.meetings,
        blockedOverrides: overrides,
        blockedPenalty: penalty,
        evenDayMask: stats.evenDayMask,
        oddDayMask: stats.oddDayMask,
        evenMinStart: stats.evenMinStart,
        evenMaxEnd: stats.evenMaxEnd,
        evenDayMins: stats.evenDayMins,
        evenDayBlocks: stats.evenDayBlocks,
        oddMinStart: stats.oddMinStart,
        oddMaxEnd: stats.oddMaxEnd,
        oddDayMins: stats.oddDayMins,
        oddDayBlocks: stats.oddDayBlocks,
      };
      byKey.set(key, compOpt);
      optMeetingSig.set(compOpt, mSig);
    }
  }

  // Option dominance pruning for identical meeting footprints:
  // drop strictly higher-lecturerPenalty groups when an identical-schedule better-lecturer group exists.
  const pruned: CompressedOption[] = [];
  for (const opt of byKey.values()) {
    const mSig = optMeetingSig.get(opt) || '';
    const minLp = minLecturerPenByMeetingSig.get(mSig);
    if (minLp !== undefined && opt.lecturerPenalty > minLp) {
      continue;
    }
    opt.equivalentGroupNumbers.sort((a, b) => a - b);
    pruned.push(opt);
  }

  return pruned.sort(
    (a, b) =>
      a.blockedPenalty - b.blockedPenalty ||
      a.lecturerPenalty - b.lecturerPenalty ||
      optionStrategyHint(a, ctx, anchorDays, anchorBuildings) -
        optionStrategyHint(b, ctx, anchorDays, anchorBuildings)
  );
}

function getTransitionTravelInfo(
  earlier: { day: DayIndex; endMin: number; building?: string },
  later: { building?: string },
  ctx: EvalContext
): { durationMinutes: number; edgeKey: string; source: 'google_maps' | 'heuristic' } {
  if (!ctx.useTravelTimes) {
    return { durationMinutes: 0, edgeKey: '', source: 'heuristic' };
  }
  const b1 = normalizeBuildingName(earlier.building);
  const b2 = normalizeBuildingName(later.building);
  if (!b1 || !b2 || b1 === b2) {
    return { durationMinutes: 0, edgeKey: '', source: 'heuristic' };
  }

  const key = makeCommuteKey(b1, b2, earlier.day, earlier.endMin, ctx.travelMode);
  const edge = ctx.commuteMap[key];
  if (edge) {
    return {
      durationMinutes: edge.durationMinutes,
      edgeKey: key,
      source: edge.source,
    };
  }
  return {
    durationMinutes: estimateHeuristicTravelMinutes(b1, b2, ctx.travelMode),
    edgeKey: key,
    source: 'heuristic',
  };
}

function getTransitionTravelMinutes(
  earlier: { day: DayIndex; endMin: number; building?: string },
  later: { building?: string },
  ctx: EvalContext
): number {
  return getTransitionTravelInfo(earlier, later, ctx).durationMinutes;
}

function pairHasConflict(
  a: TimeMeeting,
  b: TimeMeeting,
  ctx: EvalContext
): boolean {
  if (a.day !== b.day) return false;
  if (!meetingsTemporalOverlap(a, b)) return false;

  if (a.startMin < b.endMin && b.startMin < a.endMin) {
    return true;
  }

  if (a.endMin <= b.startMin) {
    const gap = b.startMin - a.endMin;
    const travel = ctx.enforceTravelAsHardConstraint
      ? getTransitionTravelMinutes(a, b, ctx)
      : 0;
    const required = Math.max(ctx.minBreakMinutes, travel);
    return gap < required;
  }

  const gap = a.startMin - b.endMin;
  const travel = ctx.enforceTravelAsHardConstraint
    ? getTransitionTravelMinutes(b, a, ctx)
    : 0;
  const required = Math.max(ctx.minBreakMinutes, travel);
  return gap < required;
}

function meetingsConflict(
  a: TimeMeeting[],
  b: TimeMeeting[],
  ctx: EvalContext
): boolean {
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      if (pairHasConflict(a[i], b[j], ctx)) {
        return true;
      }
    }
  }
  return false;
}

function internalGroupConflict(meetings: TimeMeeting[], ctx: EvalContext): boolean {
  for (let i = 0; i < meetings.length; i++) {
    for (let j = i + 1; j < meetings.length; j++) {
      if (pairHasConflict(meetings[i], meetings[j], ctx)) {
        return true;
      }
    }
  }
  return false;
}

// =========================================================================
// Bitset Compatibility Engine (32-bit packed domains + flat MAC-3 queue)
// =========================================================================

interface BitsetEngine {
  n: number;
  wordsPerVar: Int32Array;
  maxWords: number;
  compat: Uint32Array[][][]; // compat[i][oi][j][word]
  conflictCounts: Int32Array;
}

const POPCOUNT_BYTE = new Uint8Array(256);
for (let i = 0; i < 256; i++) {
  POPCOUNT_BYTE[i] = (i & 1) + POPCOUNT_BYTE[i >> 1];
}

function popcount32(x: number): number {
  return (
    POPCOUNT_BYTE[x & 0xff] +
    POPCOUNT_BYTE[(x >>> 8) & 0xff] +
    POPCOUNT_BYTE[(x >>> 16) & 0xff] +
    POPCOUNT_BYTE[(x >>> 24) & 0xff]
  );
}

function buildBitsetEngine(
  vars: DecisionVariable[],
  ctx: EvalContext
): BitsetEngine {
  const n = vars.length;
  const wordsPerVar = new Int32Array(n);
  let maxWords = 1;
  for (let i = 0; i < n; i++) {
    const w = Math.max(1, Math.ceil(vars[i].options.length / 32));
    wordsPerVar[i] = w;
    if (w > maxWords) maxWords = w;
  }

  const conflictCounts = new Int32Array(n);
  const compat: Uint32Array[][][] = Array.from({ length: n }, (_, i) =>
    vars[i].options.map(() =>
      Array.from({ length: n }, (_, j) => new Uint32Array(wordsPerVar[j]))
    )
  );

  for (let i = 0; i < n; i++) {
    const iLen = vars[i].options.length;
    for (let oi = 0; oi < iLen; oi++) {
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        const wLen = wordsPerVar[j];
        const jLen = vars[j].options.length;
        const arr = compat[i][oi][j];
        for (let w = 0; w < wLen; w++) {
          const validBitsInWord =
            w < wLen - 1 ? 32 : ((jLen - 1) & 31) + 1;
          arr[w] =
            validBitsInWord === 32 ? 0xffffffff : ((1 << validBitsInWord) - 1) >>> 0;
        }
      }
    }
  }

  for (let i = 0; i < n; i++) {
    const iOpts = vars[i].options;
    for (let j = i + 1; j < n; j++) {
      const jOpts = vars[j].options;
      for (let oi = 0; oi < iOpts.length; oi++) {
        for (let oj = 0; oj < jOpts.length; oj++) {
          if (meetingsConflict(iOpts[oi].meetings, jOpts[oj].meetings, ctx)) {
            compat[i][oi][j][oj >>> 5] &= ~(1 << (oj & 31));
            compat[j][oj][i][oi >>> 5] &= ~(1 << (oi & 31));
            conflictCounts[i]++;
            conflictCounts[j]++;
          }
        }
      }
    }
  }

  return { n, wordsPerVar, maxWords, compat, conflictCounts };
}

function initDomainWords(vars: DecisionVariable[], wordsPerVar: Int32Array): Uint32Array[] {
  return vars.map((v, i) => {
    const wLen = wordsPerVar[i];
    const arr = new Uint32Array(wLen);
    const len = v.options.length;
    for (let w = 0; w < wLen; w++) {
      const bits = w < wLen - 1 ? 32 : ((len - 1) & 31) + 1;
      arr[w] = len === 0 ? 0 : bits === 32 ? 0xffffffff : ((1 << bits) - 1) >>> 0;
    }
    return arr;
  });
}

function countDomainBits(words: Uint32Array): number {
  let c = 0;
  for (let w = 0; w < words.length; w++) {
    c += popcount32(words[w]);
  }
  return c;
}

function isOptAvail(avail: Uint32Array, oi: number): boolean {
  return (avail[oi >>> 5] & (1 << (oi & 31))) !== 0;
}

function isPairCompatibleBit(
  compat: Uint32Array[][][],
  i: number,
  oi: number,
  j: number,
  oj: number
): boolean {
  return (compat[i][oi][j][oj >>> 5] & (1 << (oj & 31))) !== 0;
}

function runAc3Bitset(
  engine: BitsetEngine,
  avail: Uint32Array[]
): boolean {
  const { n, wordsPerVar, compat } = engine;
  if (n <= 1) {
    return avail.every((w) => countDomainBits(w) > 0);
  }

  const cap = n * n + 4;
  const qA = new Int32Array(cap);
  const qB = new Int32Array(cap);
  const inQ = new Uint8Array(n * n);
  let head = 0;
  let tail = 0;

  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (i !== j) {
        qA[tail] = i;
        qB[tail] = j;
        tail = (tail + 1) % cap;
        inQ[i * n + j] = 1;
      }
    }
  }

  while (head !== tail) {
    const i = qA[head];
    const j = qB[head];
    head = (head + 1) % cap;
    inQ[i * n + j] = 0;

    let revised = false;
    const domI = avail[i];
    const domJ = avail[j];
    const wILen = wordsPerVar[i];
    const wJLen = wordsPerVar[j];

    for (let wi = 0; wi < wILen; wi++) {
      let word = domI[wi];
      while (word !== 0) {
        const lsb = word & -word;
        const bit = 31 - Math.clz32(lsb);
        const oi = (wi << 5) + bit;
        word ^= lsb;

        const compatRow = compat[i][oi][j];
        let hasSupport = false;
        for (let wj = 0; wj < wJLen; wj++) {
          if ((domJ[wj] & compatRow[wj]) !== 0) {
            hasSupport = true;
            break;
          }
        }
        if (!hasSupport) {
          domI[wi] &= ~lsb;
          revised = true;
        }
      }
    }

    if (revised) {
      if (countDomainBits(domI) === 0) return false;
      for (let k = 0; k < n; k++) {
        if (k !== i && k !== j) {
          const idx = k * n + i;
          if (!inQ[idx]) {
            qA[tail] = k;
            qB[tail] = i;
            tail = (tail + 1) % cap;
            inQ[idx] = 1;
          }
        }
      }
    }
  }

  return true;
}

// =========================================================================
// Parity & Student Satisfaction Evaluation
// =========================================================================

interface ParityEvalStats {
  totalMinutes: number;
  gapMinutes: number;
  gapFatigue: number;
  commuteMinutes: number;
  activeDays: number;
  singleClassDays: number;
  earliestStartMin: number;
  latestEndMin: number;
  dailyLoadStdDev: number;
  maxConsecutiveMinutes: number;
  lunchSatisfied: number;
  lunchChecked: number;
  earlyMorningPenalty: number;
  lateStartExcess: number;
  lateEveningPenalty: number;
  earlyEndExcess: number;
  tightTransferPenalty: number;
  totalSpanMinutes: number;
  freeDayViolations: number;
  freeDayBlocks: number;
  freeDayMinutes: number;
  freeWeekdaysCount: number;
}

interface DayFragmentEval {
  gapMinutes: number;
  gapFatigue: number;
  commuteMinutes: number;
  tightTransferPenalty: number;
  singleClassDay: number;
  shortfallCount: number;
  shortfallMinutes: number;
}

function evaluateSingleDayFragment(
  dayBlocks: ScheduledBlock[],
  ctx: EvalContext
): DayFragmentEval {
  if (dayBlocks.length === 0) {
    return {
      gapMinutes: 0,
      gapFatigue: 0,
      commuteMinutes: 0,
      tightTransferPenalty: 0,
      singleClassDay: 0,
      shortfallCount: 0,
      shortfallMinutes: 0,
    };
  }
  const sorted =
    dayBlocks.length > 1
      ? [...dayBlocks].sort((a, b) => a.startMin - b.startMin)
      : dayBlocks;

  let gapMinutes = 0;
  let gapFatigue = 0;
  let commuteMinutes = 0;
  let tightTransferPenalty = 0;
  let shortfallCount = 0;
  let shortfallMinutes = 0;

  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1];
    const cur = sorted[i];
    if (cur.startMin < prev.endMin) continue;

    const rawGap = cur.startMin - prev.endMin;
    const travel = getTransitionTravelMinutes(prev, cur, ctx);
    commuteMinutes += travel;

    const actualRest = Math.max(0, rawGap - travel);
    if (travel > 0 && rawGap - travel < 5) {
      tightTransferPenalty += (5 - Math.max(0, rawGap - travel)) * 7;
    }
    if (travel >= 15 && actualRest < 10) {
      tightTransferPenalty += (10 - actualRest) * 2.5;
    }
    if (actualRest > 15) {
      const g = actualRest - 15;
      gapMinutes += g;
      gapFatigue += computeGapFatigue(g);
    }

    const required = Math.max(ctx.minBreakMinutes, travel);
    if (travel > 0 && rawGap < required && travel > rawGap) {
      shortfallCount++;
      shortfallMinutes += travel - rawGap;
    }
  }

  return {
    gapMinutes,
    gapFatigue,
    commuteMinutes,
    tightTransferPenalty,
    singleClassDay: sorted.length === 1 ? 1 : 0,
    shortfallCount,
    shortfallMinutes,
  };
}

function evaluateParityBlocks(
  blocks: ScheduledBlock[],
  ctx: EvalContext
): ParityEvalStats {
  const byDay = new Map<DayIndex, ScheduledBlock[]>();
  let totalMinutes = 0;
  let earliestStartMin = 24 * 60;
  let latestEndMin = 0;

  for (const b of blocks) {
    totalMinutes += b.endMin - b.startMin;
    if (b.startMin < earliestStartMin) earliestStartMin = b.startMin;
    if (b.endMin > latestEndMin) latestEndMin = b.endMin;
    const list = byDay.get(b.day) || [];
    list.push(b);
    byDay.set(b.day, list);
  }

  let gapMinutes = 0;
  let gapFatigue = 0;
  let commuteMinutes = 0;
  let singleClassDays = 0;
  let earlyMorningPenalty = 0;
  let lateStartExcess = 0;
  let lateEveningPenalty = 0;
  let earlyEndExcess = 0;
  let tightTransferPenalty = 0;
  let maxConsecutiveMinutes = 0;
  let lunchSatisfied = 0;
  let lunchChecked = 0;
  let totalSpanMinutes = 0;
  const dailyTotals: number[] = [];

  const freeDaysSet = new Set(ctx.freeDays);
  let freeDayViolations = 0;
  let freeDayBlocks = 0;
  let freeDayMinutes = 0;
  let freeWeekdaysCount = 0;
  for (let d = 0; d < 5; d++) {
    if (!byDay.has(d as DayIndex)) {
      freeWeekdaysCount++;
    }
  }

  const morningCut = ctx.morningThresholdMin;
  const eveningCut = ctx.eveningThresholdMin;

  for (const [dayIdx, dayBlocks] of byDay.entries()) {
    dayBlocks.sort((a, b) => a.startMin - b.startMin);
    if (dayBlocks.length === 1) {
      singleClassDays++;
    }

    let dayLoad = 0;
    let streakStart = dayBlocks[0].startMin;
    let streakEnd = dayBlocks[0].endMin;
    dayLoad += dayBlocks[0].endMin - dayBlocks[0].startMin;
    if (streakEnd - streakStart > maxConsecutiveMinutes) {
      maxConsecutiveMinutes = streakEnd - streakStart;
    }

    for (let i = 1; i < dayBlocks.length; i++) {
      const prev = dayBlocks[i - 1];
      const cur = dayBlocks[i];
      dayLoad += cur.endMin - cur.startMin;

      const rawGap = Math.max(0, cur.startMin - prev.endMin);
      const travel = getTransitionTravelMinutes(prev, cur, ctx);
      commuteMinutes += travel;

      const actualRest = Math.max(0, rawGap - travel);
      if (
        ctx.preferredMinBreakMinutes &&
        ctx.preferredMinBreakMinutes > ctx.minBreakMinutes &&
        cur.startMin >= prev.endMin &&
        rawGap < ctx.preferredMinBreakMinutes
      ) {
        tightTransferPenalty += (ctx.preferredMinBreakMinutes - rawGap) * 4.5;
      }
      if (travel > 0 && rawGap - travel < 5) {
        tightTransferPenalty += (5 - Math.max(0, rawGap - travel)) * 7;
      }
      if (travel >= 15 && actualRest < 10) {
        tightTransferPenalty += (10 - actualRest) * 2.5;
      }
      if (actualRest > 15) {
        const g = actualRest - 15;
        gapMinutes += g;
        gapFatigue += computeGapFatigue(g);
      }

      if (actualRest < 30) {
        streakEnd = Math.max(streakEnd, cur.endMin);
      } else {
        streakStart = cur.startMin;
        streakEnd = cur.endMin;
      }
      if (streakEnd - streakStart > maxConsecutiveMinutes) {
        maxConsecutiveMinutes = streakEnd - streakStart;
      }
    }

    if (freeDaysSet.has(dayIdx)) {
      freeDayViolations++;
      freeDayBlocks += dayBlocks.length;
      freeDayMinutes += dayLoad;
    }

    dailyTotals.push(dayLoad);

    const firstStart = dayBlocks[0].startMin;
    const lastEnd = dayBlocks[dayBlocks.length - 1].endMin;
    totalSpanMinutes += Math.max(0, lastEnd - firstStart);

    if (morningCut !== null && firstStart < morningCut) {
      earlyMorningPenalty += morningCut - firstStart;
    }
    if (firstStart < 12 * 60) {
      lateStartExcess += 12 * 60 - firstStart;
    }
    if (eveningCut !== null && lastEnd > eveningCut) {
      lateEveningPenalty += lastEnd - eveningCut;
    }
    if (lastEnd > 15 * 60) {
      earlyEndExcess += lastEnd - 15 * 60;
    }

    if (
      ctx.lunchBreak?.enabled &&
      lastEnd - firstStart >= 240 &&
      firstStart < ctx.lunchBreak.windowEndMin &&
      lastEnd > ctx.lunchBreak.windowStartMin
    ) {
      lunchChecked++;
      const winStart = Math.max(firstStart, ctx.lunchBreak.windowStartMin);
      const winEnd = Math.min(lastEnd, ctx.lunchBreak.windowEndMin);
      let cursor = winStart;
      let maxFreeInsideWindow = 0;

      const findPrevBlock = (limitEnd: number): ScheduledBlock | null => {
        for (let k = dayBlocks.length - 1; k >= 0; k--) {
          if (dayBlocks[k].endMin <= limitEnd) return dayBlocks[k];
        }
        return null;
      };
      const findNextBlock = (limitStart: number): ScheduledBlock | null => {
        for (let k = 0; k < dayBlocks.length; k++) {
          if (dayBlocks[k].startMin >= limitStart) return dayBlocks[k];
        }
        return null;
      };

      for (let i = 0; i < dayBlocks.length; i++) {
        const b = dayBlocks[i];
        if (b.endMin <= winStart) continue;
        if (b.startMin >= winEnd) break;
        if (b.startMin > cursor) {
          const prevBlock = findPrevBlock(cursor);
          const travelCost = prevBlock ? getTransitionTravelMinutes(prevBlock, b, ctx) : 0;
          const freeSlot = Math.max(0, b.startMin - cursor - travelCost);
          if (freeSlot > maxFreeInsideWindow) maxFreeInsideWindow = freeSlot;
        }
        cursor = Math.max(cursor, b.endMin);
      }
      if (winEnd > cursor) {
        const prevBlock = findPrevBlock(cursor);
        const nextBlock = findNextBlock(winEnd);
        const travelCost =
          prevBlock && nextBlock ? getTransitionTravelMinutes(prevBlock, nextBlock, ctx) : 0;
        const tailSlot = Math.max(0, winEnd - cursor - travelCost);
        if (tailSlot > maxFreeInsideWindow) maxFreeInsideWindow = tailSlot;
      }

      if (maxFreeInsideWindow >= ctx.lunchBreak.minMinutes) {
        lunchSatisfied++;
      }
    }
  }

  const activeDays = byDay.size;
  const meanDaily =
    dailyTotals.length > 0
      ? dailyTotals.reduce((acc, v) => acc + v, 0) / dailyTotals.length
      : 0;
  const variance =
    dailyTotals.length > 0
      ? dailyTotals.reduce((acc, v) => acc + Math.pow(v - meanDaily, 2), 0) /
        dailyTotals.length
      : 0;

  if (blocks.length === 0) {
    earliestStartMin = 0;
    latestEndMin = 0;
  }

  return {
    totalMinutes,
    gapMinutes,
    gapFatigue,
    commuteMinutes,
    activeDays,
    singleClassDays,
    earliestStartMin,
    latestEndMin,
    dailyLoadStdDev: Math.round(Math.sqrt(variance)),
    maxConsecutiveMinutes,
    lunchSatisfied,
    lunchChecked,
    earlyMorningPenalty,
    lateStartExcess,
    lateEveningPenalty,
    earlyEndExcess,
    tightTransferPenalty,
    totalSpanMinutes,
    freeDayViolations,
    freeDayBlocks,
    freeDayMinutes,
    freeWeekdaysCount,
  };
}

function computeParityAwareStats(
  blocks: ScheduledBlock[],
  ctx: EvalContext
): ParityEvalStats {
  const hasBiweekly = blocks.some((b) => {
    const p = normalizeWeekParity(b.frequency);
    return p === 'even' || p === 'odd';
  });

  if (!hasBiweekly) {
    return evaluateParityBlocks(blocks, ctx);
  }

  const evenBlocks = blocks.filter((b) => normalizeWeekParity(b.frequency) !== 'odd');
  const oddBlocks = blocks.filter((b) => normalizeWeekParity(b.frequency) !== 'even');
  const e = evaluateParityBlocks(evenBlocks, ctx);
  const o = evaluateParityBlocks(oddBlocks, ctx);

  return {
    totalMinutes: Math.round((e.totalMinutes + o.totalMinutes) / 2),
    gapMinutes: Math.round((e.gapMinutes + o.gapMinutes) / 2),
    gapFatigue: Math.round((e.gapFatigue + o.gapFatigue) / 2),
    commuteMinutes: Math.round((e.commuteMinutes + o.commuteMinutes) / 2),
    activeDays: Math.max(e.activeDays, o.activeDays),
    singleClassDays: Math.round((e.singleClassDays + o.singleClassDays) / 2),
    earliestStartMin:
      e.earliestStartMin > 0 && o.earliestStartMin > 0
        ? Math.min(e.earliestStartMin, o.earliestStartMin)
        : Math.max(e.earliestStartMin, o.earliestStartMin),
    latestEndMin: Math.max(e.latestEndMin, o.latestEndMin),
    dailyLoadStdDev: Math.round((e.dailyLoadStdDev + o.dailyLoadStdDev) / 2),
    maxConsecutiveMinutes: Math.max(e.maxConsecutiveMinutes, o.maxConsecutiveMinutes),
    lunchSatisfied: Math.min(e.lunchSatisfied, o.lunchSatisfied),
    lunchChecked: Math.max(e.lunchChecked, o.lunchChecked),
    earlyMorningPenalty: Math.round((e.earlyMorningPenalty + o.earlyMorningPenalty) / 2),
    lateStartExcess: Math.round((e.lateStartExcess + o.lateStartExcess) / 2),
    lateEveningPenalty: Math.round((e.lateEveningPenalty + o.lateEveningPenalty) / 2),
    earlyEndExcess: Math.round((e.earlyEndExcess + o.earlyEndExcess) / 2),
    tightTransferPenalty: Math.round((e.tightTransferPenalty + o.tightTransferPenalty) / 2),
    totalSpanMinutes: Math.round((e.totalSpanMinutes + o.totalSpanMinutes) / 2),
    freeDayViolations: Math.max(e.freeDayViolations, o.freeDayViolations),
    freeDayBlocks: Math.max(e.freeDayBlocks, o.freeDayBlocks),
    freeDayMinutes: Math.max(e.freeDayMinutes, o.freeDayMinutes),
    freeWeekdaysCount: Math.min(e.freeWeekdaysCount, o.freeWeekdaysCount),
  };
}

function computeCommuteShortfalls(
  blocks: ScheduledBlock[],
  ctx: EvalContext
): CommuteShortfall[] {
  if (!ctx.useTravelTimes || blocks.length === 0) return [];

  const hasBiweekly = blocks.some((b) => {
    const p = normalizeWeekParity(b.frequency);
    return p === 'even' || p === 'odd';
  });

  const streams: ScheduledBlock[][] = hasBiweekly
    ? [
        blocks.filter((b) => normalizeWeekParity(b.frequency) !== 'odd'),
        blocks.filter((b) => normalizeWeekParity(b.frequency) !== 'even'),
      ]
    : [blocks];

  const seen = new Set<string>();
  const shortfalls: CommuteShortfall[] = [];

  for (const stream of streams) {
    const byDay = new Map<DayIndex, ScheduledBlock[]>();
    for (const b of stream) {
      const list = byDay.get(b.day) || [];
      list.push(b);
      byDay.set(b.day, list);
    }

    for (const [dayIdx, dayBlocks] of byDay.entries()) {
      dayBlocks.sort((a, b) => a.startMin - b.startMin);
      for (let i = 1; i < dayBlocks.length; i++) {
        const prev = dayBlocks[i - 1];
        const cur = dayBlocks[i];
        if (cur.startMin < prev.endMin) continue;

        const gap = cur.startMin - prev.endMin;
        const info = getTransitionTravelInfo(prev, cur, ctx);
        const required = Math.max(ctx.minBreakMinutes, info.durationMinutes);
        if (info.durationMinutes > 0 && gap < required && info.durationMinutes > gap) {
          const uniq = `${dayIdx}:${prev.courseId}:${prev.endMin}->${cur.courseId}:${cur.startMin}`;
          if (!seen.has(uniq)) {
            seen.add(uniq);
            shortfalls.push({
              day: dayIdx,
              fromCourseName: prev.courseName,
              fromClassType: prev.classType,
              fromBuilding: prev.building || '',
              fromEndMin: prev.endMin,
              toCourseName: cur.courseName,
              toClassType: cur.classType,
              toBuilding: cur.building || '',
              toStartMin: cur.startMin,
              gapMinutes: gap,
              travelMinutes: info.durationMinutes,
              deficitMinutes: info.durationMinutes - gap,
              edgeKey: info.edgeKey,
              travelMode: ctx.travelMode,
              source: info.source,
            });
          }
        }
      }
    }
  }

  return shortfalls.sort((a, b) => a.day - b.day || a.fromEndMin - b.fromEndMin);
}

function isLectureClassType(classType: string): boolean {
  const lower = classType.toLowerCase();
  return lower.includes('wykład') || lower.includes('wyklad');
}

function computeTimeOverlapCollisions(
  blocks: ScheduledBlock[],
  ctx?: EvalContext
): TimeOverlapCollision[] {
  const overlaps: TimeOverlapCollision[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const a = blocks[i];
    for (let j = i + 1; j < blocks.length; j++) {
      const b = blocks[j];
      if (a.day !== b.day) continue;
      const dateInfo = computeMeetingDateOverlapInfo(a, b);
      if (!dateInfo.overlaps) continue;
      if (a.startMin < b.endMin && b.startMin < a.endMin) {
        const overlapStart = Math.max(a.startMin, b.startMin);
        const overlapEnd = Math.min(a.endMin, b.endMin);
        const overlapMinutes = overlapEnd - overlapStart;
        const minBlockLen = Math.max(1, Math.min(a.endMin - a.startMin, b.endMin - b.startMin));
        const touchesEdge =
          overlapStart === a.startMin ||
          overlapStart === b.startMin ||
          overlapEnd === a.endMin ||
          overlapEnd === b.endMin;
        const notNestedInside =
          !(a.startMin >= b.startMin && a.endMin <= b.endMin) &&
          !(b.startMin >= a.startMin && b.endMin <= a.endMin);
        const isEdgeOverlap =
          touchesEdge && notNestedInside && overlapMinutes <= minBlockLen * 0.45;

        let commuteExtraMinutes = 0;
        if (ctx?.useTravelTimes) {
          const bA = normalizeBuildingName(a.building);
          const bB = normalizeBuildingName(b.building);
          if (bA && bB && bA !== bB) {
            commuteExtraMinutes = Math.max(
              getTransitionTravelMinutes(a, b, ctx),
              getTransitionTravelMinutes(b, a, ctx)
            );
          }
        }

        overlaps.push({
          day: a.day,
          overlapMinutes,
          firstCourseName: a.courseName,
          firstClassType: a.classType,
          firstGroupNumber: a.groupNumber,
          firstStartMin: a.startMin,
          firstEndMin: a.endMin,
          secondCourseName: b.courseName,
          secondClassType: b.classType,
          secondGroupNumber: b.groupNumber,
          secondStartMin: b.startMin,
          secondEndMin: b.endMin,
          isLectureInvolved:
            isLectureClassType(a.classType) || isLectureClassType(b.classType),
          overlappingDatesCount:
            dateInfo.overlappingDates.length > 0 ? dateInfo.overlappingDates.length : undefined,
          totalDatesCount:
            dateInfo.totalReferenceDates > 0 ? dateInfo.totalReferenceDates : undefined,
          overlapDates:
            dateInfo.overlappingDates.length > 0 ? dateInfo.overlappingDates : undefined,
          dateRatio: dateInfo.ratio,
          commuteExtraMinutes: commuteExtraMinutes > 0 ? commuteExtraMinutes : undefined,
          isEdgeOverlap,
        });
      }
    }
  }
  return overlaps.sort(
    (x, y) => x.day - y.day || x.firstStartMin - y.firstStartMin || y.overlapMinutes - x.overlapMinutes
  );
}

function optionsHaveTravelShortfall(
  aMeetings: TimeMeeting[],
  bMeetings: TimeMeeting[],
  ctx: EvalContext
): boolean {
  if (!ctx.useTravelTimes) return false;
  for (let i = 0; i < aMeetings.length; i++) {
    const a = aMeetings[i];
    for (let j = 0; j < bMeetings.length; j++) {
      const b = bMeetings[j];
      if (a.day !== b.day || !meetingsTemporalOverlap(a, b)) continue;
      if (a.endMin <= b.startMin) {
        const gap = b.startMin - a.endMin;
        const travel = getTransitionTravelMinutes(a, b, ctx);
        const required = Math.max(ctx.minBreakMinutes, travel);
        if (travel > 0 && gap < required && travel > gap) return true;
      } else if (b.endMin <= a.startMin) {
        const gap = a.startMin - b.endMin;
        const travel = getTransitionTravelMinutes(b, a, ctx);
        const required = Math.max(ctx.minBreakMinutes, travel);
        if (travel > 0 && gap < required && travel > gap) return true;
      }
    }
  }
  return false;
}

function computeSingleStrategyPenalty(
  strategy: OptimizationStrategy,
  stats: ParityEvalStats,
  commuteShortfallCount: number,
  commuteShortfallMinutes: number,
  freeDaysLen: number,
  hasMorningThreshold = true,
  hasEveningThreshold = true
): number {
  switch (strategy) {
    case 'min_collisions':
      return (
        commuteShortfallCount * 700 +
        commuteShortfallMinutes * 20 +
        stats.tightTransferPenalty * 2.2 +
        stats.gapFatigue * 0.8 +
        stats.activeDays * 45
      );
    case 'min_gaps':
      return (
        stats.gapFatigue * 3.2 +
        stats.activeDays * 45 +
        stats.dailyLoadStdDev * 0.25
      );
    case 'min_days':
      return (
        stats.activeDays * 290 +
        stats.gapFatigue * 1.15 +
        stats.lateEveningPenalty * 0.25
      );
    case 'late_start':
      return (
        stats.earlyMorningPenalty * 2.8 +
        stats.lateStartExcess * (hasMorningThreshold ? 0.35 : 1.15) +
        stats.gapFatigue * 1.1 +
        stats.activeDays * 45
      );
    case 'early_end':
      return (
        stats.lateEveningPenalty * 2.6 +
        stats.earlyEndExcess * (hasEveningThreshold ? 0.35 : 1.15) +
        stats.gapFatigue * 1.1 +
        stats.activeDays * 45
      );
    case 'free_day':
      if (freeDaysLen > 0) {
        return (
          stats.freeDayViolations * 1200 +
          stats.freeDayBlocks * 220 +
          stats.freeDayMinutes * 2.5 +
          stats.activeDays * 45 +
          stats.gapFatigue * 1.0
        );
      }
      return (
        (5 - stats.freeWeekdaysCount) * 320 +
        stats.activeDays * 140 +
        stats.gapFatigue * 1.0
      );
    case 'balanced':
    default:
      return (
        stats.gapFatigue * 1.7 +
        stats.activeDays * 90 +
        stats.dailyLoadStdDev * 0.55 +
        stats.earlyMorningPenalty * 0.45 +
        stats.lateEveningPenalty * 0.45 +
        stats.totalSpanMinutes * 0.12
      );
  }
}

function computeMetrics(
  blocks: ScheduledBlock[],
  ctx: EvalContext,
  commuteShortfalls: CommuteShortfall[],
  blockedPenalty = 0,
  lecturerPenalty = 0
): ScheduleMetrics {
  const stats = computeParityAwareStats(blocks, ctx);

  const consecutiveExcessPenalty =
    ctx.maxConsecutiveMinutes > 0 && stats.maxConsecutiveMinutes > ctx.maxConsecutiveMinutes
      ? (stats.maxConsecutiveMinutes - ctx.maxConsecutiveMinutes) * 3.5 + 240
      : 0;

  const lunchMissedCount = Math.max(0, stats.lunchChecked - stats.lunchSatisfied);
  const lunchPenalty = lunchMissedCount * 190;

  const commuteShortfallCount = commuteShortfalls.length;
  const commuteShortfallMinutes = commuteShortfalls.reduce(
    (sum, s) => sum + s.deficitMinutes,
    0
  );

  const sharedPenalty =
    stats.commuteMinutes * 1.45 +
    stats.singleClassDays * 135 +
    stats.tightTransferPenalty +
    consecutiveExcessPenalty +
    lunchPenalty +
    commuteShortfallMinutes * 0.4 +
    blockedPenalty +
    lecturerPenalty;

  const strategyScore = ctx.strategies.reduce(
    (sum, s) =>
      sum +
      computeSingleStrategyPenalty(
        s,
        stats,
        commuteShortfallCount,
        commuteShortfallMinutes,
        ctx.freeDays.length,
        ctx.morningThresholdMin !== null,
        ctx.eveningThresholdMin !== null
      ) *
        ctx.strategyScales[s] *
        ctx.strategyCalibration[s],
    0
  );

  const score = strategyScore + sharedPenalty;

  return {
    totalMinutes: stats.totalMinutes,
    gapMinutes: stats.gapMinutes,
    commuteMinutes: stats.commuteMinutes,
    commuteShortfallCount,
    commuteShortfallMinutes,
    activeDays: stats.activeDays,
    singleClassDays: stats.singleClassDays,
    earliestStartMin: stats.earliestStartMin,
    latestEndMin: stats.latestEndMin,
    dailyLoadStdDev: stats.dailyLoadStdDev,
    maxConsecutiveMinutes: stats.maxConsecutiveMinutes,
    lunchBreakSatisfiedDays: stats.lunchSatisfied,
    lunchBreakCheckedDays: stats.lunchChecked,
    score: Math.round(score),
  };
}

function buildBlocksForSelection(
  variables: DecisionVariable[],
  chosenIdx: number[],
  pinnedGroups: Record<string, number>,
  ctx: EvalContext
): RawCandidate {
  const selections: Record<string, number> = {};
  const blocks: ScheduledBlock[] = [];
  const omittedUnits: string[] = [];
  const blockedHourOverrides: BlockedHourOverride[] = [];
  let blockedPenalty = 0;
  let lecturerPenalty = 0;
  let includedUtility = 0;

  for (let i = 0; i < variables.length; i++) {
    const v = variables[i];
    const optIdx = chosenIdx[i];
    if (optIdx === undefined || optIdx < 0) {
      omittedUnits.push(`${v.courseName} (${v.classType})`);
      continue;
    }
    includedUtility += v.priorityWeight;
    const opt = v.options[optIdx];
    selections[v.varKey] = opt.groupNumber;
    const isLocked = pinnedGroups[v.varKey] === opt.groupNumber;

    if (opt.blockedOverrides.length > 0) {
      blockedHourOverrides.push(...opt.blockedOverrides);
      blockedPenalty += opt.blockedPenalty;
    }
    lecturerPenalty += opt.lecturerPenalty;

    for (const m of opt.meetings) {
      blocks.push({
        courseId: v.courseId,
        courseName: v.courseName,
        unitKey: v.unitKey,
        classType: v.classType,
        groupNumber: opt.groupNumber,
        lecturer: opt.lecturer,
        day: m.day,
        startMin: m.startMin,
        endMin: m.endMin,
        room: m.room,
        building: m.building,
        frequency: m.frequency,
        occurrenceDates: m.occurrenceDates,
        colorIndex: v.colorIndex,
        locked: isLocked,
        equivalentGroupNumbers:
          opt.equivalentGroupNumbers.length > 1 ? opt.equivalentGroupNumbers : undefined,
      });
    }
  }

  const commuteShortfalls = computeCommuteShortfalls(blocks, ctx);
  let relaxedMinBreakUsed = false;
  if (ctx.preferredMinBreakMinutes && ctx.preferredMinBreakMinutes > ctx.minBreakMinutes) {
    for (let i = 0; i < blocks.length && !relaxedMinBreakUsed; i++) {
      for (let j = i + 1; j < blocks.length; j++) {
        const a = blocks[i];
        const b = blocks[j];
        if (a.day !== b.day || !meetingsTemporalOverlap(a, b)) continue;
        if (a.endMin <= b.startMin && b.startMin - a.endMin < ctx.preferredMinBreakMinutes) {
          relaxedMinBreakUsed = true;
          break;
        }
        if (b.endMin <= a.startMin && a.startMin - b.endMin < ctx.preferredMinBreakMinutes) {
          relaxedMinBreakUsed = true;
          break;
        }
      }
    }
  }
  return {
    selections,
    blocks,
    metrics: computeMetrics(blocks, ctx, commuteShortfalls, blockedPenalty, lecturerPenalty),
    omittedUnits,
    commuteShortfalls,
    blockedHourOverrides,
    blockedPenalty,
    lecturerPenalty,
    includedUtility,
    relaxedMinBreakUsed,
    chosenOptIndices: [...chosenIdx],
  };
}

function getUnitTimeMap(cand: RawCandidate): Map<string, string> {
  const map = new Map<string, string[]>();
  for (const b of cand.blocks) {
    const k = `${b.courseId}::${b.unitKey}`;
    const list = map.get(k) || [];
    list.push(`${b.day}:${b.startMin}-${b.endMin}:${b.building || ''}:${b.frequency || ''}`);
    map.set(k, list);
  }
  const out = new Map<string, string>();
  for (const [k, list] of map.entries()) {
    out.set(k, list.sort().join(','));
  }
  return out;
}

function candidateTimeSignature(cand: RawCandidate, keys: string[]): string {
  const map = getUnitTimeMap(cand);
  return keys.map((k) => `${k}=${map.get(k) ?? 'x'}`).join('|');
}

function candidateTimeDistance(
  aMap: Map<string, string>,
  bMap: Map<string, string>,
  keys: string[]
): number {
  let diff = 0;
  for (const k of keys) {
    if (aMap.get(k) !== bMap.get(k)) diff++;
  }
  return diff;
}

function describeVariantTag(
  candidate: RawCandidate,
  index: number,
  allCandidates: RawCandidate[],
  usedTags: Set<string>,
  ctx: EvalContext
): string {
  const tryPick = (tag: string) => {
    if (!usedTags.has(tag)) {
      usedTags.add(tag);
      return tag;
    }
    return null;
  };

  if (index === 0) return tryPick('Optymalny wynik')!;

  const daysPresent = new Set(candidate.blocks.map((b) => b.day));
  if (
    ctx.strategies.includes('free_day') &&
    ctx.freeDays.length > 0 &&
    ctx.freeDays.every((d) => !daysPresent.has(d))
  ) {
    const label = ctx.freeDays.map((d) => DAY_SHORT_PL[d]).join(', ');
    const t = tryPick(`Wolne: ${label}`);
    if (t) return t;
  }

  if (!daysPresent.has(4)) {
    const t = tryPick('Wolny piątek');
    if (t) return t;
  }
  if (!daysPresent.has(0)) {
    const t = tryPick('Wolny poniedziałek');
    if (t) return t;
  }

  const minGap = Math.min(...allCandidates.map((c) => c.metrics.gapMinutes));
  if (candidate.metrics.gapMinutes === minGap) {
    const t = tryPick('Minimum okienek');
    if (t) return t;
  }

  const minCommute = Math.min(...allCandidates.map((c) => c.metrics.commuteMinutes));
  if (candidate.metrics.commuteMinutes === minCommute && minCommute > 0) {
    const t = tryPick('Najkrótsze dojazdy');
    if (t) return t;
  }

  const maxStart = Math.max(...allCandidates.map((c) => c.metrics.earliestStartMin));
  if (candidate.metrics.earliestStartMin === maxStart) {
    const t = tryPick('Późniejsze poranki');
    if (t) return t;
  }

  const minEnd = Math.min(...allCandidates.map((c) => c.metrics.latestEndMin));
  if (candidate.metrics.latestEndMin === minEnd) {
    const t = tryPick('Wcześniejsze końce');
    if (t) return t;
  }

  const minStd = Math.min(...allCandidates.map((c) => c.metrics.dailyLoadStdDev));
  if (candidate.metrics.dailyLoadStdDev === minStd) {
    const t = tryPick('Równomierny tydzień');
    if (t) return t;
  }

  return `Alternatywa ${index + 1} (${formatMinutes(candidate.metrics.earliestStartMin)}–${formatMinutes(candidate.metrics.latestEndMin)})`;
}

function getParetoVector(c: RawCandidate, ctx: EvalContext): number[] {
  const objs = [
    -c.includedUtility,
    c.omittedUnits.length,
    c.metrics.gapMinutes,
    c.metrics.activeDays,
    -c.metrics.earliestStartMin,
    c.metrics.latestEndMin,
    c.blockedPenalty,
    c.lecturerPenalty,
  ];
  if (ctx.useTravelTimes) {
    objs.push(c.metrics.commuteMinutes, c.metrics.commuteShortfallMinutes);
  }
  if (ctx.strategies.includes('free_day') && ctx.freeDays.length > 0) {
    const freeSet = new Set(ctx.freeDays);
    const occupied = new Set(
      c.blocks.filter((b) => freeSet.has(b.day)).map((b) => b.day)
    ).size;
    objs.push(occupied);
  }
  return objs;
}

function vectorDominates(va: number[], vb: number[]): boolean {
  let allLeq = true;
  let strictlyBetter = false;
  for (let d = 0; d < va.length; d++) {
    if (va[d] > vb[d]) {
      allLeq = false;
      break;
    }
    if (va[d] < vb[d]) {
      strictlyBetter = true;
    }
  }
  return allLeq && strictlyBetter;
}

function extractParetoFront(
  candidates: RawCandidate[],
  ctx: EvalContext
): RawCandidate[] {
  if (candidates.length <= 1) return candidates;
  const subset = candidates.slice(0, Math.min(candidates.length, 600));
  const vectors = subset.map((c) => getParetoVector(c, ctx));
  const front: RawCandidate[] = [];

  for (let i = 0; i < subset.length; i++) {
    let dominated = false;
    const vi = vectors[i];
    for (let j = 0; j < subset.length; j++) {
      if (i === j) continue;
      if (vectorDominates(vectors[j], vi)) {
        dominated = true;
        break;
      }
    }
    if (!dominated) {
      front.push(subset[i]);
    }
  }

  return front.length > 0 ? front : [subset[0]];
}

function selectDiverseCandidates(
  pool: RawCandidate[],
  variables: DecisionVariable[],
  maxVariants: number,
  ctx: EvalContext
): RawCandidate[] {
  if (pool.length === 0) return [];

  const maxIncludedUtil = Math.max(...pool.map((c) => c.includedUtility));
  const bestUtilPool = pool.filter((c) => c.includedUtility === maxIncludedUtil);
  const workingPool = bestUtilPool.length >= maxVariants ? bestUtilPool : pool;

  const compareUtilityThenScore = (a: RawCandidate, b: RawCandidate): number =>
    b.includedUtility - a.includedUtility || a.metrics.score - b.metrics.score;

  const sorted = [...workingPool].sort(compareUtilityThenScore);
  const paretoFront = extractParetoFront(sorted, ctx);
  const keys = variables.map((v) => v.varKey);
  const chosen: RawCandidate[] = [sorted[0]];
  const chosenMaps: Array<Map<string, string>> = [getUnitTimeMap(sorted[0])];
  const usedSignatures = new Set<string>([candidateTimeSignature(sorted[0], keys)]);

  const weightedStrategies = [...ctx.strategies].sort(
    (a, b) => (ctx.strategyWeights[b] ?? 3) - (ctx.strategyWeights[a] ?? 3)
  );

  const utilPenalty = (c: RawCandidate) => (maxIncludedUtil - c.includedUtility) * 100;

  const priorityPickers: Array<(c: RawCandidate) => number> = [];
  for (const s of weightedStrategies) {
    if (s === 'min_collisions') {
      priorityPickers.push(
        (c) =>
          utilPenalty(c) +
          c.omittedUnits.length * 100000 +
          c.metrics.commuteShortfallCount * 2000 +
          c.metrics.commuteShortfallMinutes * 40 +
          c.metrics.score * 0.01
      );
    } else if (s === 'free_day' && ctx.freeDays.length > 0) {
      const freeSet = new Set(ctx.freeDays);
      priorityPickers.push((c) => {
        const occupied = new Set(c.blocks.filter((b) => freeSet.has(b.day)).map((b) => b.day)).size;
        return utilPenalty(c) + occupied * 100000 + c.metrics.score * 0.01;
      });
    } else if (s === 'min_days') {
      priorityPickers.push((c) => utilPenalty(c) + c.metrics.activeDays * 10000 + c.metrics.score * 0.01);
    } else if (s === 'min_gaps') {
      priorityPickers.push((c) => utilPenalty(c) + c.metrics.gapMinutes * 1000 + c.metrics.score * 0.01);
    } else if (s === 'late_start') {
      priorityPickers.push((c) => utilPenalty(c) - c.metrics.earliestStartMin * 1000 + c.metrics.score * 0.01);
    } else if (s === 'early_end') {
      priorityPickers.push((c) => utilPenalty(c) + c.metrics.latestEndMin * 1000 + c.metrics.score * 0.01);
    }
  }

  const archetypePickers: Array<(c: RawCandidate) => number> = [
    ...priorityPickers,
    (c) => utilPenalty(c) + c.metrics.activeDays * 10000 + c.metrics.score * 0.01,
    (c) => utilPenalty(c) + c.metrics.gapMinutes * 1000 + c.metrics.score * 0.01,
    (c) => utilPenalty(c) + c.metrics.commuteMinutes * 1000 + c.metrics.score * 0.01,
    (c) => utilPenalty(c) - c.metrics.earliestStartMin * 1000 + c.metrics.score * 0.01,
    (c) => utilPenalty(c) + c.metrics.latestEndMin * 1000 + c.metrics.score * 0.01,
    (c) => utilPenalty(c) + c.metrics.dailyLoadStdDev * 1000 + c.metrics.score * 0.01,
  ];

  const tryAddCandidate = (cand: RawCandidate) => {
    if (chosen.length >= maxVariants) return;
    const sig = candidateTimeSignature(cand, keys);
    if (!usedSignatures.has(sig)) {
      usedSignatures.add(sig);
      chosen.push(cand);
      chosenMaps.push(getUnitTimeMap(cand));
    }
  };

  // In partial mode, diversify which collided units are omitted first (when tied/close in utility)
  if (sorted.some((c) => c.omittedUnits.length > 0)) {
    const byOmittedSig = new Map<string, RawCandidate>();
    for (const c of sorted) {
      const oSig = [...c.omittedUnits].sort().join('||');
      if (!byOmittedSig.has(oSig)) {
        byOmittedSig.set(oSig, c);
      }
    }
    if (byOmittedSig.size > 1) {
      for (const c of byOmittedSig.values()) {
        if (chosen.length >= maxVariants) break;
        tryAddCandidate(c);
      }
    }
  }

  for (const keyFn of archetypePickers) {
    if (chosen.length >= maxVariants) break;
    const bestFromPareto = [...paretoFront].sort((a, b) => keyFn(a) - keyFn(b))[0];
    if (bestFromPareto) tryAddCandidate(bestFromPareto);
  }

  const mmrSource = paretoFront.length >= maxVariants ? paretoFront : sorted;
  const scoreMin = sorted[0].metrics.score;
  const scoreMax = sorted[sorted.length - 1].metrics.score;
  const scoreSpan = Math.max(1, scoreMax - scoreMin);

  while (chosen.length < maxVariants && chosen.length < sorted.length) {
    let bestCand: RawCandidate | null = null;
    let bestMap: Map<string, string> | null = null;
    let bestMmr = -Infinity;

    const poolToScan = mmrSource.length > chosen.length ? mmrSource : sorted;
    const limit = Math.min(poolToScan.length, 600);
    for (let i = 0; i < limit; i++) {
      const cand = poolToScan[i];
      const sig = candidateTimeSignature(cand, keys);
      if (usedSignatures.has(sig)) continue;

      const candMap = getUnitTimeMap(cand);
      let minDist = Infinity;
      for (const prevMap of chosenMaps) {
        const d = candidateTimeDistance(candMap, prevMap, keys);
        if (d < minDist) minDist = d;
      }

      const normQuality = 1 - (cand.metrics.score - scoreMin) / scoreSpan;
      const normDiversity = keys.length > 0 ? minDist / keys.length : 0;
      const utilDropBoost = cand.includedUtility === maxIncludedUtil ? 10 : 0;
      const mmr = utilDropBoost + 0.56 * normQuality + 0.44 * normDiversity;

      if (mmr > bestMmr) {
        bestMmr = mmr;
        bestCand = cand;
        bestMap = candMap;
      }
    }

    if (!bestCand || !bestMap) break;
    usedSignatures.add(candidateTimeSignature(bestCand, keys));
    chosen.push(bestCand);
    chosenMaps.push(bestMap);
  }

  return chosen;
}

function optionStrategyHint(
  opt: { meetings: TimeMeeting[]; lecturerPenalty?: number },
  ctx: EvalContext,
  anchorDays: Set<number>,
  anchorBuildings: Set<string>
): number {
  if (opt.meetings.length === 0) return 0;
  let minStart = 24 * 60;
  let maxEnd = 0;
  let newDayPenalty = 0;
  let freeDayHits = 0;
  let offCampusPenalty = 0;
  const freeSet = new Set(ctx.freeDays);
  for (const m of opt.meetings) {
    if (m.startMin < minStart) minStart = m.startMin;
    if (m.endMin > maxEnd) maxEnd = m.endMin;
    if (!anchorDays.has(m.day)) newDayPenalty += 120;
    if (freeSet.has(m.day)) freeDayHits++;
    const normB = normalizeBuildingName(m.building);
    if (normB && anchorBuildings.size > 0 && !anchorBuildings.has(normB)) {
      offCampusPenalty += 15;
    }
  }

  const singleHint = (strategy: OptimizationStrategy): number => {
    switch (strategy) {
      case 'min_collisions':
        return newDayPenalty * 0.25 + opt.meetings.length * 10;
      case 'late_start':
        return -minStart;
      case 'early_end':
        return maxEnd;
      case 'min_days':
        return newDayPenalty + minStart * 0.05;
      case 'free_day':
        return freeDayHits * 2000 + newDayPenalty * 0.6;
      case 'min_gaps':
      case 'balanced':
      default:
        return newDayPenalty * 0.4 + Math.abs(12 * 60 - (minStart + maxEnd) / 2) * 0.2;
    }
  };

  let weightedSum = 0;
  let totalW = 0;
  for (const s of ctx.strategies) {
    const w = ctx.strategyWeights[s] ?? 3;
    weightedSum += singleHint(s) * w;
    totalW += w;
  }
  return (totalW > 0 ? weightedSum / totalW : 0) + offCampusPenalty + (opt.lecturerPenalty ?? 0);
}

function computePriorityWeight(
  courseId: string,
  classType: string,
  priorityCoursesSet: Set<string>
): number {
  const base = 1_000_000;
  const starBonus = priorityCoursesSet.has(courseId) ? 1000 : 0;
  const lower = classType.toLowerCase();
  let typeBonus = 150;
  if (lower.includes('laborator') || lower.includes('pracown')) {
    typeBonus = 400;
  } else if (
    lower.includes('ćwiczen') ||
    lower.includes('cwiczen') ||
    lower.includes('warsztat') ||
    lower.includes('konwersator') ||
    lower.includes('lektorat') ||
    lower.includes('projekt')
  ) {
    typeBonus = 300;
  } else if (lower.includes('seminari')) {
    typeBonus = 200;
  } else if (lower.includes('wykład') || lower.includes('wyklad')) {
    typeBonus = 100;
  }
  return base + starBonus + typeBonus;
}

function candidateTotalUtility(
  chosenIdx: number[],
  orderedVars: DecisionVariable[]
): number {
  let u = 0;
  for (let i = 0; i < chosenIdx.length; i++) {
    if (chosenIdx[i] >= 0) u += orderedVars[i].priorityWeight;
  }
  return u;
}

// =========================================================================
// Problem-Scale Weight Calibration (normalized across 1..5 priorities)
// =========================================================================

function calibrateStrategyScales(
  vars: DecisionVariable[],
  pinnedGroups: Record<string, number>,
  ctx: EvalContext
): Record<OptimizationStrategy, number> {
  const calibration: Record<OptimizationStrategy, number> = {
    balanced: 1,
    min_collisions: 1,
    min_gaps: 1,
    min_days: 1,
    late_start: 1,
    early_end: 1,
    free_day: 1,
  };

  if (ctx.strategies.length <= 1 || vars.length <= 1) {
    return calibration;
  }

  const engine = buildBitsetEngine(vars, ctx);
  const baseAvail = initDomainWords(vars, engine.wordsPerVar);
  runAc3Bitset(engine, baseAvail);

  const freeSet = new Set(ctx.freeDays);
  const buildBlocksFromChoice = (chosen: number[]): ScheduledBlock[] => {
    const blocks: ScheduledBlock[] = [];
    for (let i = 0; i < vars.length; i++) {
      const oi = chosen[i];
      if (oi < 0) continue;
      const v = vars[i];
      const opt = v.options[oi];
      const isLocked = pinnedGroups[v.varKey] === opt.groupNumber;
      for (const m of opt.meetings) {
        blocks.push({
          courseId: v.courseId,
          courseName: v.courseName,
          unitKey: v.unitKey,
          classType: v.classType,
          groupNumber: opt.groupNumber,
          lecturer: opt.lecturer,
          day: m.day,
          startMin: m.startMin,
          endMin: m.endMin,
          room: m.room,
          building: m.building,
          frequency: m.frequency,
          occurrenceDates: m.occurrenceDates,
          colorIndex: v.colorIndex,
          locked: isLocked,
        });
      }
    }
    return blocks;
  };

  const singleStratScore = (target: OptimizationStrategy, blocks: ScheduledBlock[]): number => {
    const stats = computeParityAwareStats(blocks, ctx);
    const shortfalls = computeCommuteShortfalls(blocks, ctx);
    const shortMin = shortfalls.reduce((acc, x) => acc + x.deficitMinutes, 0);
    return computeSingleStrategyPenalty(
      target,
      stats,
      shortfalls.length,
      shortMin,
      ctx.freeDays.length,
      ctx.morningThresholdMin !== null,
      ctx.eveningThresholdMin !== null
    );
  };

  const sampleRecords: Array<{
    included: number;
    penalties: Record<OptimizationStrategy, number>;
  }> = [];

  const recordSample = (chosen: number[]) => {
    const included = chosen.reduce((acc, x) => acc + (x >= 0 ? 1 : 0), 0);
    if (included === 0) return;
    const blocks = buildBlocksFromChoice(chosen);
    if (blocks.length === 0) return;
    const stats = computeParityAwareStats(blocks, ctx);
    const shortfalls = computeCommuteShortfalls(blocks, ctx);
    const shortMin = shortfalls.reduce((acc, x) => acc + x.deficitMinutes, 0);
    const penalties = {} as Record<OptimizationStrategy, number>;
    for (const s of ctx.strategies) {
      penalties[s] = computeSingleStrategyPenalty(
        s,
        stats,
        shortfalls.length,
        shortMin,
        ctx.freeDays.length,
        ctx.morningThresholdMin !== null,
        ctx.eveningThresholdMin !== null
      );
    }
    sampleRecords.push({ included, penalties });
  };

  // Deterministic PRNG for reproducible calibration
  let seed = 0x517cc1b7;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  // 1. Greedy + 1-pass coordinate-descent polished samples targeting each active strategy extreme
  const hintForStrategy = (opt: CompressedOption, target: OptimizationStrategy, activeMask: number): number => {
    let minStart = 1440;
    let maxEnd = 0;
    let newDays = 0;
    let freeHits = 0;
    for (const m of opt.meetings) {
      if (m.startMin < minStart) minStart = m.startMin;
      if (m.endMin > maxEnd) maxEnd = m.endMin;
      if ((activeMask & (1 << m.day)) === 0) newDays++;
      if (freeSet.has(m.day)) freeHits++;
    }
    switch (target) {
      case 'late_start':
        return -minStart + newDays * 20;
      case 'early_end':
        return maxEnd + newDays * 20;
      case 'min_days':
        return newDays * 300 + minStart * 0.05;
      case 'free_day':
        return freeHits * 2000 + newDays * 150;
      case 'min_gaps':
        return newDays * 120 + opt.meetings.length * 10;
      default:
        return newDays * 80 + Math.abs(720 - (minStart + maxEnd) / 2) * 0.25;
    }
  };

  const probeStrategies: OptimizationStrategy[] = Array.from(
    new Set([...ctx.strategies, 'balanced' as OptimizationStrategy])
  );
  for (const target of probeStrategies) {
    for (let rep = 0; rep < 2; rep++) {
      const avail = baseAvail.map((w) => new Uint32Array(w));
      const chosen = new Array<number>(vars.length).fill(-1);
      const order = Array.from({ length: vars.length }, (_, i) => i).sort((a, b) => {
        if (rep === 0) return vars[a].options.length - vars[b].options.length;
        return engine.conflictCounts[b] - engine.conflictCounts[a];
      });
      if (rep === 1) {
        for (let k = order.length - 1; k > 0; k--) {
          if (nextRand() < 0.35) {
            const r = Math.floor(nextRand() * (k + 1));
            const tmp = order[k];
            order[k] = order[r];
            order[r] = tmp;
          }
        }
      }

      let activeMask = 0;
      for (const vi of order) {
        const validOpts: number[] = [];
        for (let oi = 0; oi < vars[vi].options.length; oi++) {
          if (isOptAvail(avail[vi], oi)) validOpts.push(oi);
        }
        if (validOpts.length === 0) continue;
        validOpts.sort(
          (a, b) =>
            hintForStrategy(vars[vi].options[a], target, activeMask) -
            hintForStrategy(vars[vi].options[b], target, activeMask)
        );
        const pick = validOpts[0];
        chosen[vi] = pick;
        activeMask |= vars[vi].options[pick].evenDayMask | vars[vi].options[pick].oddDayMask;
        for (let u = 0; u < vars.length; u++) {
          if (u === vi || chosen[u] >= 0) continue;
          const wLen = engine.wordsPerVar[u];
          const comp = engine.compat[vi][pick][u];
          for (let w = 0; w < wLen; w++) avail[u][w] &= comp[w];
        }
      }

      // Fast 1-pass 1-opt coordinate descent optimizing target strategy
      let curObj = singleStratScore(target, buildBlocksFromChoice(chosen));
      for (let i = 0; i < vars.length; i++) {
        if (vars[i].options.length <= 1) continue;
        const orig = chosen[i];
        let bestOi = orig;
        for (let oi = 0; oi < vars[i].options.length; oi++) {
          if (oi === orig) continue;
          let ok = true;
          for (let j = 0; j < vars.length; j++) {
            if (i === j || chosen[j] < 0) continue;
            if (!isPairCompatibleBit(engine.compat, i, oi, j, chosen[j])) {
              ok = false;
              break;
            }
          }
          if (!ok) continue;
          chosen[i] = oi;
          const nextObj = singleStratScore(target, buildBlocksFromChoice(chosen));
          if (nextObj < curObj) {
            curObj = nextObj;
            bestOi = oi;
          }
        }
        chosen[i] = bestOi;
      }

      recordSample(chosen);
    }
  }

  // 2. Randomized feasible walks for broad distribution baseline
  const RANDOM_SAMPLES = 24;
  for (let sample = 0; sample < RANDOM_SAMPLES; sample++) {
    const avail = baseAvail.map((w) => new Uint32Array(w));
    const chosen = new Array<number>(vars.length).fill(-1);
    const varOrder = Array.from({ length: vars.length }, (_, i) => i);
    for (let k = varOrder.length - 1; k > 0; k--) {
      const r = Math.floor(nextRand() * (k + 1));
      const tmp = varOrder[k];
      varOrder[k] = varOrder[r];
      varOrder[r] = tmp;
    }

    for (const vi of varOrder) {
      const validOpts: number[] = [];
      for (let oi = 0; oi < vars[vi].options.length; oi++) {
        if (isOptAvail(avail[vi], oi)) validOpts.push(oi);
      }
      if (validOpts.length === 0) continue;
      const pick = validOpts[Math.floor(nextRand() * validOpts.length)];
      chosen[vi] = pick;
      for (let u = 0; u < vars.length; u++) {
        if (u === vi || chosen[u] >= 0) continue;
        const wLen = engine.wordsPerVar[u];
        const comp = engine.compat[vi][pick][u];
        for (let w = 0; w < wLen; w++) {
          avail[u][w] &= comp[w];
        }
      }
    }
    recordSample(chosen);
  }

  const maxIncludedInSamples = sampleRecords.reduce((mx, r) => Math.max(mx, r.included), 0);
  const filteredRecords =
    maxIncludedInSamples >= 3
      ? sampleRecords.filter((r) => r.included >= maxIncludedInSamples - 1)
      : sampleRecords;
  const activeSamples = filteredRecords.length >= 4 ? filteredRecords : sampleRecords;

  const spreads: Array<{ s: OptimizationStrategy; spread: number }> = [];
  for (const s of ctx.strategies) {
    const arr = activeSamples.map((r) => r.penalties[s]).sort((a, b) => a - b);
    if (arr.length < 4) {
      spreads.push({ s, spread: 0 });
      continue;
    }
    const lo = arr[Math.floor(arr.length * 0.1)];
    const hi = arr[Math.min(arr.length - 1, Math.ceil(arr.length * 0.9))];
    spreads.push({ s, spread: Math.max(0, hi - lo) });
  }

  const positiveSpreads = spreads.map((x) => x.spread).filter((sp) => sp > 25);
  if (positiveSpreads.length >= 2) {
    positiveSpreads.sort((a, b) => a - b);
    const medianSpread = positiveSpreads[Math.floor(positiveSpreads.length / 2)];
    for (const { s, spread } of spreads) {
      if (spread > 25) {
        const ratio = medianSpread / spread;
        calibration[s] = Math.min(1.85, Math.max(0.55, 0.4 + 0.6 * ratio));
      }
    }
  }

  return calibration;
}

// =========================================================================
// Incremental Admissible Lower-Bound Tracker (including Closed-Day exact costs)
// =========================================================================

interface PartialBoundState {
  evenMask: number;
  oddMask: number;
  evenFirstStart: Int16Array;
  evenLastEnd: Int16Array;
  oddFirstStart: Int16Array;
  oddLastEnd: Int16Array;
  evenDayBlocks: Int16Array;
  oddDayBlocks: Int16Array;
  evenDayMins: Int16Array;
  oddDayMins: Int16Array;
  blockedPenalty: number;
  lecturerPenalty: number;
}

function createPartialBoundState(): PartialBoundState {
  return {
    evenMask: 0,
    oddMask: 0,
    evenFirstStart: new Int16Array(6).fill(1440),
    evenLastEnd: new Int16Array(6).fill(0),
    oddFirstStart: new Int16Array(6).fill(1440),
    oddLastEnd: new Int16Array(6).fill(0),
    evenDayBlocks: new Int16Array(6),
    oddDayBlocks: new Int16Array(6),
    evenDayMins: new Int16Array(6),
    oddDayMins: new Int16Array(6),
    blockedPenalty: 0,
    lecturerPenalty: 0,
  };
}

interface BoundSnapshot {
  evenMask: number;
  oddMask: number;
  blockedPenalty: number;
  lecturerPenalty: number;
  evenChanged: Array<[number, number, number, number, number]>;
  oddChanged: Array<[number, number, number, number, number]>;
}

function pushOptionToBound(
  state: PartialBoundState,
  opt: CompressedOption
): BoundSnapshot {
  const snap: BoundSnapshot = {
    evenMask: state.evenMask,
    oddMask: state.oddMask,
    blockedPenalty: state.blockedPenalty,
    lecturerPenalty: state.lecturerPenalty,
    evenChanged: [],
    oddChanged: [],
  };
  state.blockedPenalty += opt.blockedPenalty;
  state.lecturerPenalty += opt.lecturerPenalty;

  for (const m of opt.meetings) {
    const p = normalizeWeekParity(m.frequency);
    const d = m.day;
    const dur = m.endMin - m.startMin;

    if (p !== 'odd') {
      snap.evenChanged.push([
        d,
        state.evenFirstStart[d],
        state.evenLastEnd[d],
        state.evenDayBlocks[d],
        state.evenDayMins[d],
      ]);
      state.evenMask |= 1 << d;
      if (m.startMin < state.evenFirstStart[d]) state.evenFirstStart[d] = m.startMin;
      if (m.endMin > state.evenLastEnd[d]) state.evenLastEnd[d] = m.endMin;
      state.evenDayBlocks[d]++;
      state.evenDayMins[d] += dur;
    }

    if (p !== 'even') {
      snap.oddChanged.push([
        d,
        state.oddFirstStart[d],
        state.oddLastEnd[d],
        state.oddDayBlocks[d],
        state.oddDayMins[d],
      ]);
      state.oddMask |= 1 << d;
      if (m.startMin < state.oddFirstStart[d]) state.oddFirstStart[d] = m.startMin;
      if (m.endMin > state.oddLastEnd[d]) state.oddLastEnd[d] = m.endMin;
      state.oddDayBlocks[d]++;
      state.oddDayMins[d] += dur;
    }
  }
  return snap;
}

function popOptionFromBound(state: PartialBoundState, snap: BoundSnapshot) {
  state.evenMask = snap.evenMask;
  state.oddMask = snap.oddMask;
  state.blockedPenalty = snap.blockedPenalty;
  state.lecturerPenalty = snap.lecturerPenalty;
  for (let i = snap.evenChanged.length - 1; i >= 0; i--) {
    const [d, fs, le, db, dm] = snap.evenChanged[i];
    state.evenFirstStart[d] = fs;
    state.evenLastEnd[d] = le;
    state.evenDayBlocks[d] = db;
    state.evenDayMins[d] = dm;
  }
  for (let i = snap.oddChanged.length - 1; i >= 0; i--) {
    const [d, fs, le, db, dm] = snap.oddChanged[i];
    state.oddFirstStart[d] = fs;
    state.oddLastEnd[d] = le;
    state.oddDayBlocks[d] = db;
    state.oddDayMins[d] = dm;
  }
}

interface DomainLookaheadInput {
  avail: Uint32Array[];
  wordsPerVar: Int32Array;
  mandatoryVarsMask?: Uint8Array;
}

interface LowerBoundComponents {
  activeDays: number;
  earlyMorning: number;
  lateStartExcess: number;
  lateEvening: number;
  earlyEndExcess: number;
  totalSpan: number;
  freeDayViolations: number;
  freeDayBlocks: number;
  freeDayMinutes: number;
  activeWeekdays: number;
  gapMinutes: number;
  commuteMinutes: number;
  consecutiveExcessPenalty: number;
  lunchPenalty: number;
  weightedScoreLB: number;
}

function checkDayLunchSatisfied(
  dayBlocks: ScheduledBlock[],
  lunch: LunchBreakConfig,
  ctx: EvalContext,
  useTravel: boolean
): boolean {
  const firstStart = dayBlocks[0].startMin;
  const lastEnd = dayBlocks[dayBlocks.length - 1].endMin;
  const winStart = Math.max(firstStart, lunch.windowStartMin);
  const winEnd = Math.min(lastEnd, lunch.windowEndMin);
  let cursor = winStart;
  let maxFreeInsideWindow = 0;

  const findPrevBlock = (limitEnd: number): ScheduledBlock | null => {
    for (let k = dayBlocks.length - 1; k >= 0; k--) {
      if (dayBlocks[k].endMin <= limitEnd) return dayBlocks[k];
    }
    return null;
  };
  const findNextBlock = (limitStart: number): ScheduledBlock | null => {
    for (let k = 0; k < dayBlocks.length; k++) {
      if (dayBlocks[k].startMin >= limitStart) return dayBlocks[k];
    }
    return null;
  };

  for (let i = 0; i < dayBlocks.length; i++) {
    const b = dayBlocks[i];
    if (b.endMin <= winStart) continue;
    if (b.startMin >= winEnd) break;
    if (b.startMin > cursor) {
      const prevBlock = useTravel ? findPrevBlock(cursor) : null;
      const travelCost = prevBlock ? getTransitionTravelMinutes(prevBlock, b, ctx) : 0;
      const freeSlot = Math.max(0, b.startMin - cursor - travelCost);
      if (freeSlot > maxFreeInsideWindow) maxFreeInsideWindow = freeSlot;
    }
    cursor = Math.max(cursor, b.endMin);
  }
  if (winEnd > cursor) {
    const prevBlock = useTravel ? findPrevBlock(cursor) : null;
    const nextBlock = useTravel ? findNextBlock(winEnd) : null;
    const travelCost =
      prevBlock && nextBlock ? getTransitionTravelMinutes(prevBlock, nextBlock, ctx) : 0;
    const tailSlot = Math.max(0, winEnd - cursor - travelCost);
    if (tailSlot > maxFreeInsideWindow) maxFreeInsideWindow = tailSlot;
  }

  return maxFreeInsideWindow >= lunch.minMinutes;
}

function computePartialDayDetailedStats(
  orderedVars: DecisionVariable[],
  chosenIdx: number[],
  closedEvenMask: number,
  closedOddMask: number,
  ctx: EvalContext
): {
  gapMinutes: number;
  gapFatigue: number;
  commuteMinutes: number;
  tightTransferPenalty: number;
  singleClassDays: number;
  shortfallCount: number;
  shortfallMinutes: number;
  maxConsecutiveMinutes: number;
  lunchMissedCount: number;
} {
  const needStreakOrLunch =
    ctx.maxConsecutiveMinutes > 0 || Boolean(ctx.lunchBreak?.enabled);
  if (closedEvenMask === 0 && closedOddMask === 0 && !needStreakOrLunch) {
    return {
      gapMinutes: 0,
      gapFatigue: 0,
      commuteMinutes: 0,
      tightTransferPenalty: 0,
      singleClassDays: 0,
      shortfallCount: 0,
      shortfallMinutes: 0,
      maxConsecutiveMinutes: 0,
      lunchMissedCount: 0,
    };
  }

  let eGapMin = 0;
  let oGapMin = 0;
  let eGapFat = 0;
  let oGapFat = 0;
  let eCom = 0;
  let oCom = 0;
  let eTight = 0;
  let oTight = 0;
  let eSingle = 0;
  let oSingle = 0;
  let eShortCount = 0;
  let oShortCount = 0;
  let eShortMin = 0;
  let oShortMin = 0;
  let eMaxConsec = 0;
  let oMaxConsec = 0;
  let eLunchMissed = 0;
  let oLunchMissed = 0;

  const evenByDay: ScheduledBlock[][] = [[], [], [], [], [], []];
  const oddByDay: ScheduledBlock[][] = [[], [], [], [], [], []];

  for (let i = 0; i < orderedVars.length; i++) {
    const oi = chosenIdx[i];
    if (oi < 0) continue;
    const v = orderedVars[i];
    const opt = v.options[oi];
    for (const m of opt.meetings) {
      const p = normalizeWeekParity(m.frequency);
      const blk: ScheduledBlock = {
        courseId: v.courseId,
        courseName: v.courseName,
        unitKey: v.unitKey,
        classType: v.classType,
        groupNumber: opt.groupNumber,
        day: m.day,
        startMin: m.startMin,
        endMin: m.endMin,
        building: m.building,
        frequency: m.frequency,
        colorIndex: v.colorIndex,
      };
      if (p !== 'odd') evenByDay[m.day].push(blk);
      if (p !== 'even') oddByDay[m.day].push(blk);
    }
  }

  const evalStreamDay = (dayBlocks: ScheduledBlock[], isClosed: boolean) => {
    if (dayBlocks.length === 0) return { consec: 0, lunchMissed: 0 };
    if (dayBlocks.length > 1) {
      dayBlocks.sort((a, b) => a.startMin - b.startMin);
    }

    let consecMax = dayBlocks[0].endMin - dayBlocks[0].startMin;
    if (ctx.maxConsecutiveMinutes > 0 && dayBlocks.length > 1) {
      let streakStart = dayBlocks[0].startMin;
      let streakEnd = dayBlocks[0].endMin;
      for (let i = 1; i < dayBlocks.length; i++) {
        const prev = dayBlocks[i - 1];
        const cur = dayBlocks[i];
        const rawGap = Math.max(0, cur.startMin - prev.endMin);
        // On closed days, travel-aware actualRest is final; on open days only rawGap < 30 is strictly monotone
        const actualRest = isClosed
          ? Math.max(0, rawGap - getTransitionTravelMinutes(prev, cur, ctx))
          : rawGap;
        if (actualRest < 30) {
          streakEnd = Math.max(streakEnd, cur.endMin);
        } else {
          streakStart = cur.startMin;
          streakEnd = cur.endMin;
        }
        if (streakEnd - streakStart > consecMax) {
          consecMax = streakEnd - streakStart;
        }
      }
    }

    let lunchMissed = 0;
    if (ctx.lunchBreak?.enabled) {
      const firstStart = dayBlocks[0].startMin;
      const lastEnd = dayBlocks[dayBlocks.length - 1].endMin;
      if (lastEnd - firstStart >= 240) {
        if (isClosed) {
          if (
            firstStart < ctx.lunchBreak.windowEndMin &&
            lastEnd > ctx.lunchBreak.windowStartMin &&
            !checkDayLunchSatisfied(dayBlocks, ctx.lunchBreak, ctx, true)
          ) {
            lunchMissed = 1;
          }
        } else if (
          firstStart <= ctx.lunchBreak.windowStartMin &&
          lastEnd >= ctx.lunchBreak.windowEndMin &&
          !checkDayLunchSatisfied(dayBlocks, ctx.lunchBreak, ctx, false)
        ) {
          // Window bounds already saturated and raw gaps without travel already too short
          lunchMissed = 1;
        }
      }
    }

    return { consec: consecMax, lunchMissed };
  };

  for (let d = 0; d < 6; d++) {
    const bit = 1 << d;
    if (evenByDay[d].length > 0) {
      const isClosedEven = (closedEvenMask & bit) !== 0;
      if (isClosedEven) {
        const frag = evaluateSingleDayFragment(evenByDay[d], ctx);
        eGapMin += frag.gapMinutes;
        eGapFat += frag.gapFatigue;
        eCom += frag.commuteMinutes;
        eTight += frag.tightTransferPenalty;
        eSingle += frag.singleClassDay;
        eShortCount += frag.shortfallCount;
        eShortMin += frag.shortfallMinutes;
      }
      if (needStreakOrLunch) {
        const sl = evalStreamDay(evenByDay[d], isClosedEven);
        if (sl.consec > eMaxConsec) eMaxConsec = sl.consec;
        eLunchMissed += sl.lunchMissed;
      }
    }
    if (oddByDay[d].length > 0) {
      const isClosedOdd = (closedOddMask & bit) !== 0;
      if (isClosedOdd) {
        const frag = evaluateSingleDayFragment(oddByDay[d], ctx);
        oGapMin += frag.gapMinutes;
        oGapFat += frag.gapFatigue;
        oCom += frag.commuteMinutes;
        oTight += frag.tightTransferPenalty;
        oSingle += frag.singleClassDay;
        oShortCount += frag.shortfallCount;
        oShortMin += frag.shortfallMinutes;
      }
      if (needStreakOrLunch) {
        const sl = evalStreamDay(oddByDay[d], isClosedOdd);
        if (sl.consec > oMaxConsec) oMaxConsec = sl.consec;
        oLunchMissed += sl.lunchMissed;
      }
    }
  }

  return {
    gapMinutes: Math.floor((eGapMin + oGapMin) / 2),
    gapFatigue: Math.floor((eGapFat + oGapFat) / 2),
    commuteMinutes: Math.floor((eCom + oCom) / 2),
    tightTransferPenalty: Math.floor((eTight + oTight) / 2),
    singleClassDays: Math.floor((eSingle + oSingle) / 2),
    shortfallCount: Math.max(eShortCount, oShortCount),
    shortfallMinutes: Math.max(eShortMin, oShortMin),
    maxConsecutiveMinutes: Math.max(eMaxConsec, oMaxConsec),
    lunchMissedCount: Math.max(eLunchMissed, oLunchMissed),
  };
}

function computeAdmissibleLowerBound(
  state: PartialBoundState,
  ctx: EvalContext,
  freeDayMask: number,
  targetStrategy?: OptimizationStrategy,
  orderedVars?: DecisionVariable[],
  chosenIdx?: number[],
  pendingEvenMask = 63,
  pendingOddMask = 63,
  domainLookahead?: DomainLookaheadInput,
  customTargetKind?: 'min_commute' | 'consec_lunch'
): LowerBoundComponents {
  let lbEvenMask = state.evenMask;
  let lbOddMask = state.oddMask;
  let lbBlockedPen = state.blockedPenalty;
  let lbLecturerPen = state.lecturerPenalty;
  let lbEvenFS: Int16Array | number[] = state.evenFirstStart;
  let lbEvenLE: Int16Array | number[] = state.evenLastEnd;
  let lbOddFS: Int16Array | number[] = state.oddFirstStart;
  let lbOddLE: Int16Array | number[] = state.oddLastEnd;
  let lbEvenBlocks: Int16Array | number[] = state.evenDayBlocks;
  let lbOddBlocks: Int16Array | number[] = state.oddDayBlocks;
  let lbEvenMins: Int16Array | number[] = state.evenDayMins;
  let lbOddMins: Int16Array | number[] = state.oddDayMins;

  // Admissible look-ahead from surviving domains of mandatory unassigned variables
  if (domainLookahead && orderedVars && chosenIdx) {
    const { avail, wordsPerVar, mandatoryVarsMask } = domainLookahead;
    const eFS = new Int16Array(state.evenFirstStart);
    const eLE = new Int16Array(state.evenLastEnd);
    const oFS = new Int16Array(state.oddFirstStart);
    const oLE = new Int16Array(state.oddLastEnd);
    const eB = new Int16Array(state.evenDayBlocks);
    const oB = new Int16Array(state.oddDayBlocks);
    const eM = new Int16Array(state.evenDayMins);
    const oM = new Int16Array(state.oddDayMins);

    const dayWorstEvenStart = new Int16Array(6);
    const dayBestEvenEnd = new Int16Array(6);
    const dayMinEvenBlocks = new Int16Array(6);
    const dayMinEvenMins = new Int16Array(6);
    const dayWorstOddStart = new Int16Array(6);
    const dayBestOddEnd = new Int16Array(6);
    const dayMinOddBlocks = new Int16Array(6);
    const dayMinOddMins = new Int16Array(6);

    for (let u = 0; u < orderedVars.length; u++) {
      if (chosenIdx[u] !== -1) continue;
      if (mandatoryVarsMask && !mandatoryVarsMask[u]) continue;
      const uOpts = orderedVars[u].options;
      const wLen = wordsPerVar[u];

      let hasAny = false;
      let mandEven = 63;
      let mandOdd = 63;
      let minBp = Infinity;
      let minLp = Infinity;
      dayWorstEvenStart.fill(0);
      dayBestEvenEnd.fill(1440);
      dayMinEvenBlocks.fill(32767);
      dayMinEvenMins.fill(32767);
      dayWorstOddStart.fill(0);
      dayBestOddEnd.fill(1440);
      dayMinOddBlocks.fill(32767);
      dayMinOddMins.fill(32767);

      for (let w = 0; w < wLen; w++) {
        let word = avail[u][w];
        while (word !== 0) {
          const lsb = word & -word;
          const oi = (w << 5) + (31 - Math.clz32(lsb));
          word ^= lsb;
          hasAny = true;

          const opt = uOpts[oi];
          mandEven &= opt.evenDayMask;
          mandOdd &= opt.oddDayMask;
          if (opt.blockedPenalty < minBp) minBp = opt.blockedPenalty;
          if (opt.lecturerPenalty < minLp) minLp = opt.lecturerPenalty;

          for (let d = 0; d < 6; d++) {
            const bit = 1 << d;
            if ((mandEven & bit) !== 0) {
              if (opt.evenMinStart[d] > dayWorstEvenStart[d]) dayWorstEvenStart[d] = opt.evenMinStart[d];
              if (opt.evenMaxEnd[d] < dayBestEvenEnd[d]) dayBestEvenEnd[d] = opt.evenMaxEnd[d];
              if (opt.evenDayBlocks[d] < dayMinEvenBlocks[d]) dayMinEvenBlocks[d] = opt.evenDayBlocks[d];
              if (opt.evenDayMins[d] < dayMinEvenMins[d]) dayMinEvenMins[d] = opt.evenDayMins[d];
            }
            if ((mandOdd & bit) !== 0) {
              if (opt.oddMinStart[d] > dayWorstOddStart[d]) dayWorstOddStart[d] = opt.oddMinStart[d];
              if (opt.oddMaxEnd[d] < dayBestOddEnd[d]) dayBestOddEnd[d] = opt.oddMaxEnd[d];
              if (opt.oddDayBlocks[d] < dayMinOddBlocks[d]) dayMinOddBlocks[d] = opt.oddDayBlocks[d];
              if (opt.oddDayMins[d] < dayMinOddMins[d]) dayMinOddMins[d] = opt.oddDayMins[d];
            }
          }
        }
      }

      if (!hasAny) continue;
      if (minBp < Infinity) lbBlockedPen += minBp;
      if (minLp < Infinity) lbLecturerPen += minLp;
      lbEvenMask |= mandEven;
      lbOddMask |= mandOdd;

      for (let d = 0; d < 6; d++) {
        const bit = 1 << d;
        if ((mandEven & bit) !== 0) {
          if (dayWorstEvenStart[d] < eFS[d]) eFS[d] = dayWorstEvenStart[d];
          if (dayBestEvenEnd[d] > eLE[d]) eLE[d] = dayBestEvenEnd[d];
          if ((freeDayMask & bit) !== 0) {
            if (dayMinEvenBlocks[d] < 32767) eB[d] += dayMinEvenBlocks[d];
            if (dayMinEvenMins[d] < 32767) eM[d] += dayMinEvenMins[d];
          }
        }
        if ((mandOdd & bit) !== 0) {
          if (dayWorstOddStart[d] < oFS[d]) oFS[d] = dayWorstOddStart[d];
          if (dayBestOddEnd[d] > oLE[d]) oLE[d] = dayBestOddEnd[d];
          if ((freeDayMask & bit) !== 0) {
            if (dayMinOddBlocks[d] < 32767) oB[d] += dayMinOddBlocks[d];
            if (dayMinOddMins[d] < 32767) oM[d] += dayMinOddMins[d];
          }
        }
      }
    }

    lbEvenFS = eFS;
    lbEvenLE = eLE;
    lbOddFS = oFS;
    lbOddLE = oLE;
    lbEvenBlocks = eB;
    lbOddBlocks = oB;
    lbEvenMins = eM;
    lbOddMins = oM;
  }

  let eDays = 0;
  let oDays = 0;
  let eWeekdays = 0;
  let oWeekdays = 0;
  let eEarly = 0;
  let oEarly = 0;
  let eLateStart = 0;
  let oLateStart = 0;
  let eLate = 0;
  let oLate = 0;
  let eEarlyEnd = 0;
  let oEarlyEnd = 0;
  let eSpan = 0;
  let oSpan = 0;
  let eFreeV = 0;
  let oFreeV = 0;
  let eFreeB = 0;
  let oFreeB = 0;
  let eFreeM = 0;
  let oFreeM = 0;

  const morningCut = ctx.morningThresholdMin;
  const eveningCut = ctx.eveningThresholdMin;

  for (let d = 0; d < 6; d++) {
    const bit = 1 << d;
    const isFree = (freeDayMask & bit) !== 0;

    if ((lbEvenMask & bit) !== 0) {
      eDays++;
      if (d < 5) eWeekdays++;
      const fs = lbEvenFS[d];
      const le = lbEvenLE[d];
      if (morningCut !== null && fs < morningCut) eEarly += morningCut - fs;
      if (fs < 720) eLateStart += 720 - fs;
      if (eveningCut !== null && le > eveningCut) eLate += le - eveningCut;
      if (le > 900) eEarlyEnd += le - 900;
      if (le > fs) eSpan += le - fs;
      if (isFree) {
        eFreeV++;
        eFreeB += lbEvenBlocks[d];
        eFreeM += lbEvenMins[d];
      }
    }

    if ((lbOddMask & bit) !== 0) {
      oDays++;
      if (d < 5) oWeekdays++;
      const fs = lbOddFS[d];
      const le = lbOddLE[d];
      if (morningCut !== null && fs < morningCut) oEarly += morningCut - fs;
      if (fs < 720) oLateStart += 720 - fs;
      if (eveningCut !== null && le > eveningCut) oLate += le - eveningCut;
      if (le > 900) oEarlyEnd += le - 900;
      if (le > fs) oSpan += le - fs;
      if (isFree) {
        oFreeV++;
        oFreeB += lbOddBlocks[d];
        oFreeM += lbOddMins[d];
      }
    }
  }

  const activeDays = Math.max(eDays, oDays);
  const activeWeekdays = Math.max(eWeekdays, oWeekdays);
  const earlyMorning = Math.floor((eEarly + oEarly) / 2);
  const lateStartExcess = Math.floor((eLateStart + oLateStart) / 2);
  const lateEvening = Math.floor((eLate + oLate) / 2);
  const earlyEndExcess = Math.floor((eEarlyEnd + oEarlyEnd) / 2);
  const totalSpan = Math.floor((eSpan + oSpan) / 2);
  const freeDayViolations = Math.max(eFreeV, oFreeV);
  const freeDayBlocks = Math.max(eFreeB, oFreeB);
  const freeDayMinutes = Math.max(eFreeM, oFreeM);

  const closedEvenMask = state.evenMask & ~pendingEvenMask;
  const closedOddMask = state.oddMask & ~pendingOddMask;
  const closed =
    orderedVars && chosenIdx
      ? computePartialDayDetailedStats(
          orderedVars,
          chosenIdx,
          closedEvenMask,
          closedOddMask,
          ctx
        )
      : {
          gapMinutes: 0,
          gapFatigue: 0,
          commuteMinutes: 0,
          tightTransferPenalty: 0,
          singleClassDays: 0,
          shortfallCount: 0,
          shortfallMinutes: 0,
          maxConsecutiveMinutes: 0,
          lunchMissedCount: 0,
        };

  const consecutiveExcessPenalty =
    ctx.maxConsecutiveMinutes > 0 && closed.maxConsecutiveMinutes > ctx.maxConsecutiveMinutes
      ? (closed.maxConsecutiveMinutes - ctx.maxConsecutiveMinutes) * 3.5 + 240
      : 0;
  const lunchPenalty = closed.lunchMissedCount * 190;

  const singleLB = (s: OptimizationStrategy): number => {
    switch (s) {
      case 'min_collisions':
        return (
          closed.shortfallCount * 700 +
          closed.shortfallMinutes * 20 +
          closed.tightTransferPenalty * 2.2 +
          closed.gapFatigue * 0.8 +
          activeDays * 45
        );
      case 'min_gaps':
        return closed.gapFatigue * 3.2 + activeDays * 45;
      case 'min_days':
        return (
          activeDays * 290 +
          closed.gapFatigue * 1.15 +
          lateEvening * 0.25
        );
      case 'late_start':
        return (
          earlyMorning * 2.8 +
          lateStartExcess * (ctx.morningThresholdMin !== null ? 0.35 : 1.15) +
          closed.gapFatigue * 1.1 +
          activeDays * 45
        );
      case 'early_end':
        return (
          lateEvening * 2.6 +
          earlyEndExcess * (ctx.eveningThresholdMin !== null ? 0.35 : 1.15) +
          closed.gapFatigue * 1.1 +
          activeDays * 45
        );
      case 'free_day':
        if (ctx.freeDays.length > 0) {
          return (
            freeDayViolations * 1200 +
            freeDayBlocks * 220 +
            freeDayMinutes * 2.5 +
            activeDays * 45 +
            closed.gapFatigue * 1.0
          );
        }
        return (
          activeWeekdays * 320 +
          activeDays * 140 +
          closed.gapFatigue * 1.0
        );
      case 'balanced':
      default:
        return (
          closed.gapFatigue * 1.7 +
          activeDays * 90 +
          earlyMorning * 0.45 +
          lateEvening * 0.45 +
          totalSpan * 0.12
        );
    }
  };

  let fullWeightedLB =
    lbBlockedPen +
    lbLecturerPen +
    closed.commuteMinutes * 1.45 +
    closed.singleClassDays * 135 +
    closed.tightTransferPenalty +
    consecutiveExcessPenalty +
    lunchPenalty +
    closed.shortfallMinutes * 0.4;

  for (const s of ctx.strategies) {
    fullWeightedLB += singleLB(s) * ctx.strategyScales[s] * ctx.strategyCalibration[s];
  }

  let weightedScoreLB = fullWeightedLB;
  if (customTargetKind === 'min_commute') {
    weightedScoreLB =
      closed.commuteMinutes * 10 +
      closed.shortfallCount * 700 +
      closed.shortfallMinutes * 20 +
      Math.max(0, fullWeightedLB - 5) * 0.05;
  } else if (customTargetKind === 'consec_lunch') {
    weightedScoreLB =
      (consecutiveExcessPenalty + lunchPenalty) * 100 +
      Math.max(0, fullWeightedLB - 5) * 0.1;
  } else if (targetStrategy) {
    weightedScoreLB = lbBlockedPen + lbLecturerPen + singleLB(targetStrategy);
  }

  return {
    activeDays,
    earlyMorning,
    lateStartExcess,
    lateEvening,
    earlyEndExcess,
    totalSpan,
    freeDayViolations,
    freeDayBlocks,
    freeDayMinutes,
    activeWeekdays,
    gapMinutes: closed.gapMinutes,
    commuteMinutes: closed.commuteMinutes,
    consecutiveExcessPenalty,
    lunchPenalty,
    weightedScoreLB: Math.max(0, weightedScoreLB - 5),
  };
}

// =========================================================================
// Post-Search Local Search: Pareto Seeds + Smart LNS + Chain Swap-Rescue
// =========================================================================

function computeVariableContributionScore(
  varIdx: number,
  optIdx: number,
  allVars: DecisionVariable[],
  current: number[],
  ctx: EvalContext
): number {
  if (optIdx < 0) return 5000;
  const opt = allVars[varIdx].options[optIdx];
  let score = opt.blockedPenalty + opt.lecturerPenalty;
  const freeSet = new Set(ctx.freeDays);
  const needStreakOrLunch = ctx.maxConsecutiveMinutes > 0 || Boolean(ctx.lunchBreak?.enabled);

  for (const m of opt.meetings) {
    if (freeSet.has(m.day)) score += 1000;
    if (ctx.morningThresholdMin !== null && m.startMin < ctx.morningThresholdMin) {
      score += (ctx.morningThresholdMin - m.startMin) * 2;
    }
    if (ctx.eveningThresholdMin !== null && m.endMin > ctx.eveningThresholdMin) {
      score += (m.endMin - ctx.eveningThresholdMin) * 2;
    }
    const bNorm = normalizeBuildingName(m.building);

    const dayBlocks: ScheduledBlock[] = needStreakOrLunch
      ? [
          {
            courseId: allVars[varIdx].courseId,
            courseName: allVars[varIdx].courseName,
            unitKey: allVars[varIdx].unitKey,
            classType: allVars[varIdx].classType,
            groupNumber: opt.groupNumber,
            day: m.day,
            startMin: m.startMin,
            endMin: m.endMin,
            building: m.building,
            frequency: m.frequency,
            colorIndex: allVars[varIdx].colorIndex,
          },
        ]
      : [];

    // Check gaps/commutes caused against neighboring blocks on the same day
    for (let j = 0; j < allVars.length; j++) {
      if (j === varIdx || current[j] < 0) continue;
      const otherOpt = allVars[j].options[current[j]];
      for (const om of otherOpt.meetings) {
        if (om.day !== m.day || !meetingsTemporalOverlap(m, om)) continue;
        if (needStreakOrLunch) {
          dayBlocks.push({
            courseId: allVars[j].courseId,
            courseName: allVars[j].courseName,
            unitKey: allVars[j].unitKey,
            classType: allVars[j].classType,
            groupNumber: otherOpt.groupNumber,
            day: om.day,
            startMin: om.startMin,
            endMin: om.endMin,
            building: om.building,
            frequency: om.frequency,
            colorIndex: allVars[j].colorIndex,
          });
        }
        if (om.endMin <= m.startMin) {
          const gap = m.startMin - om.endMin;
          const travel = getTransitionTravelMinutes(om, m, ctx);
          score += travel * 2;
          if (gap > 15 + travel) score += (gap - 15 - travel) * 2;
          if (travel > gap) score += (travel - gap) * 15;
        } else if (m.endMin <= om.startMin) {
          const gap = om.startMin - m.endMin;
          const travel = getTransitionTravelMinutes(m, om, ctx);
          score += travel * 2;
          if (gap > 15 + travel) score += (gap - 15 - travel) * 2;
          if (travel > gap) score += (travel - gap) * 15;
        }
        if (bNorm && normalizeBuildingName(om.building) !== bNorm) {
          score += 20;
        }
      }
    }

    if (needStreakOrLunch && dayBlocks.length > 0) {
      dayBlocks.sort((a, b) => a.startMin - b.startMin);
      if (ctx.maxConsecutiveMinutes > 0) {
        let sStart = dayBlocks[0].startMin;
        let sEnd = dayBlocks[0].endMin;
        let maxS = sEnd - sStart;
        for (let k = 1; k < dayBlocks.length; k++) {
          const rawGap = Math.max(0, dayBlocks[k].startMin - dayBlocks[k - 1].endMin);
          const rest = Math.max(0, rawGap - getTransitionTravelMinutes(dayBlocks[k - 1], dayBlocks[k], ctx));
          if (rest < 30) {
            sEnd = Math.max(sEnd, dayBlocks[k].endMin);
          } else {
            sStart = dayBlocks[k].startMin;
            sEnd = dayBlocks[k].endMin;
          }
          if (sEnd - sStart > maxS) maxS = sEnd - sStart;
        }
        if (maxS > ctx.maxConsecutiveMinutes) {
          score += (maxS - ctx.maxConsecutiveMinutes) * 3.5 + 150;
        }
      }
      if (ctx.lunchBreak?.enabled) {
        const fs = dayBlocks[0].startMin;
        const le = dayBlocks[dayBlocks.length - 1].endMin;
        if (
          le - fs >= 240 &&
          fs < ctx.lunchBreak.windowEndMin &&
          le > ctx.lunchBreak.windowStartMin &&
          !checkDayLunchSatisfied(dayBlocks, ctx.lunchBreak, ctx, true)
        ) {
          score += 180;
        }
      }
    }
  }
  return score;
}

function selectLocalSearchSeeds(
  seeds: RawCandidate[],
  ctx: EvalContext,
  keys: string[]
): RawCandidate[] {
  const chosen: RawCandidate[] = [];
  const used = new Set<string>();
  const addSeed = (c: RawCandidate) => {
    const sig = candidateTimeSignature(c, keys);
    if (!used.has(sig)) {
      used.add(sig);
      chosen.push(c);
    }
  };

  const sortedByScalar = [...seeds].sort(
    (a, b) => b.includedUtility - a.includedUtility || a.metrics.score - b.metrics.score
  );
  const paretoFront = extractParetoFront(sortedByScalar, ctx);

  // 1. Seed from top overall scalar plans
  for (let i = 0; i < Math.min(12, sortedByScalar.length); i++) {
    addSeed(sortedByScalar[i]);
  }

  // 2. Seed extremes for each active strategy from Pareto front & full pool
  for (const s of ctx.strategies) {
    const metricSorted = [...seeds].sort((a, b) => {
      const utilDiff = b.includedUtility - a.includedUtility;
      if (utilDiff !== 0) return utilDiff;
      if (s === 'min_days') return a.metrics.activeDays - b.metrics.activeDays || a.metrics.score - b.metrics.score;
      if (s === 'min_gaps') return a.metrics.gapMinutes - b.metrics.gapMinutes || a.metrics.score - b.metrics.score;
      if (s === 'late_start') return b.metrics.earliestStartMin - a.metrics.earliestStartMin || a.metrics.score - b.metrics.score;
      if (s === 'early_end') return a.metrics.latestEndMin - b.metrics.latestEndMin || a.metrics.score - b.metrics.score;
      if (s === 'min_collisions') {
        return (
          a.omittedUnits.length - b.omittedUnits.length ||
          a.metrics.commuteShortfallMinutes - b.metrics.commuteShortfallMinutes ||
          a.metrics.score - b.metrics.score
        );
      }
      return a.metrics.score - b.metrics.score;
    });
    for (let i = 0; i < Math.min(3, metricSorted.length); i++) {
      addSeed(metricSorted[i]);
    }
  }

  // 3. Seed diverse points across the full Pareto front
  for (const pf of paretoFront) {
    if (chosen.length >= 36) break;
    addSeed(pf);
  }

  // 4. Fill remaining slots up to 36 with scalar runners-up
  for (const c of sortedByScalar) {
    if (chosen.length >= 36) break;
    addSeed(c);
  }

  return chosen;
}

function polishCandidatesWithLocalSearch(
  seeds: RawCandidate[],
  orderedVars: DecisionVariable[],
  engine: BitsetEngine,
  pinnedGroups: Record<string, number>,
  ctx: EvalContext,
  allowOmitted: boolean,
  deadline: number,
  evalOverride?: (cand: RawCandidate) => number,
  maxAllowedActiveDays?: number
): { polished: RawCandidate[]; improvements: number } {
  const n = orderedVars.length;
  const keys = orderedVars.map((v) => v.varKey);
  const bySig = new Map<string, RawCandidate>();
  const evalCand = (c: RawCandidate): number => {
    if (maxAllowedActiveDays !== undefined && c.metrics.activeDays > maxAllowedActiveDays) {
      return c.metrics.score + (c.metrics.activeDays - maxAllowedActiveDays) * 100_000;
    }
    return evalOverride ? evalOverride(c) : c.metrics.score;
  };

  let maxRecordedUtility = -Infinity;
  for (const s of seeds) {
    if (s.includedUtility > maxRecordedUtility) {
      maxRecordedUtility = s.includedUtility;
    }
  }

  for (const s of seeds) {
    if (s.includedUtility < maxRecordedUtility) continue;
    const sig = candidateTimeSignature(s, keys);
    const existing = bySig.get(sig);
    if (!existing || evalCand(s) < evalCand(existing)) {
      bySig.set(sig, s);
    }
  }

  let improvements = 0;
  const topSeeds = selectLocalSearchSeeds(seeds, ctx, keys);
  const { compat } = engine;

  const isBetterState = (utilA: number, objA: number, utilB: number, objB: number): boolean =>
    utilA > utilB || (utilA === utilB && objA < objB);

  const recordCandidate = (cand: RawCandidate) => {
    if (maxAllowedActiveDays !== undefined && cand.metrics.activeDays > maxAllowedActiveDays) {
      return;
    }
    if (cand.includedUtility < maxRecordedUtility) return;
    if (cand.includedUtility > maxRecordedUtility) {
      maxRecordedUtility = cand.includedUtility;
      bySig.clear();
    }
    const sig = candidateTimeSignature(cand, keys);
    const prev = bySig.get(sig);
    if (!prev || evalCand(cand) < evalCand(prev)) {
      bySig.set(sig, cand);
    }
  };

  const seenChainOptSigs = new Set<string>();
  const seenLnsStartSigs = new Set<string>();
  const solvedClusterBest = new Map<
    string,
    { util: number; obj: number; cand: RawCandidate } | null
  >();

  for (const seed of topSeeds) {
    if (performance.now() > deadline) break;
    const current = [...seed.chosenOptIndices];
    let bestCand = seed;
    let bestObj = evalCand(seed);
    let bestUtility = candidateTotalUtility(current, orderedVars);
    let improved = true;
    let passes = 0;

    // 1. 1-opt steepest descent (includes inserting omitted variables when possible)
    while (improved && passes < 12 && performance.now() <= deadline) {
      improved = false;
      passes++;

      for (let i = 0; i < n; i++) {
        const origOpt = current[i];
        if (!allowOmitted && origOpt < 0) continue;
        const v = orderedVars[i];
        if (origOpt >= 0 && v.options.length <= 1) continue;

        for (let oi = 0; oi < v.options.length; oi++) {
          if (oi === origOpt) continue;
          let compatible = true;
          for (let j = 0; j < n; j++) {
            if (i === j || current[j] < 0) continue;
            if (!isPairCompatibleBit(compat, i, oi, j, current[j])) {
              compatible = false;
              break;
            }
          }
          if (!compatible) continue;

          current[i] = oi;
          const candUtil = candidateTotalUtility(current, orderedVars);
          const cand = buildBlocksForSelection(orderedVars, current, pinnedGroups, ctx);
          const candObj = evalCand(cand);
          if (isBetterState(candUtil, candObj, bestUtility, bestObj)) {
            bestCand = cand;
            bestObj = candObj;
            bestUtility = candUtil;
            improved = true;
            improvements++;
            recordCandidate(cand);
          } else {
            current[i] = origOpt;
          }
        }
      }
    }

    // Shared augmenting-path chain relocator with conflict-sorted multi-branching
    const runChainRelocation = (
      trial: number[],
      lockedVars: Set<number>,
      requireStrictTravel: boolean,
      maxDepth = 7,
      initialBudget = 32_000
    ): boolean => {
      let chainBudget = initialBudget;

      const resolveAllConflicts = (depth: number): boolean => {
        if (chainBudget-- <= 0) return false;

        const conflictCountsMap = new Map<number, number>();
        for (const lk of lockedVars) {
          const lOpt = trial[lk];
          if (lOpt < 0) continue;
          const lMeetings = orderedVars[lk].options[lOpt].meetings;
          for (let j = 0; j < n; j++) {
            if (trial[j] < 0 || j === lk) continue;
            const timeClash = !isPairCompatibleBit(compat, lk, lOpt, j, trial[j]);
            const travelClash =
              !timeClash &&
              requireStrictTravel &&
              optionsHaveTravelShortfall(lMeetings, orderedVars[j].options[trial[j]].meetings, ctx);
            if (timeClash || travelClash) {
              if (lockedVars.has(j)) return false;
              conflictCountsMap.set(j, (conflictCountsMap.get(j) || 0) + 1);
            }
          }
        }

        if (conflictCountsMap.size === 0) return true;
        if (depth >= maxDepth || conflictCountsMap.size > 4) return false;

        const activeConflicts = Array.from(conflictCountsMap.keys()).sort((a, b) => {
          const pwDiff = orderedVars[a].priorityWeight - orderedVars[b].priorityWeight;
          if (pwDiff !== 0) return pwDiff;
          const cDiff = (conflictCountsMap.get(a) || 0) - (conflictCountsMap.get(b) || 0);
          if (cDiff !== 0) return cDiff;
          return orderedVars[b].options.length - orderedVars[a].options.length;
        });

        const branchLimit = depth <= 1 ? Math.min(activeConflicts.length, 3) : 1;
        for (let bi = 0; bi < branchLimit; bi++) {
          const tryVarIdx = activeConflicts[bi];
          const origOpt = trial[tryVarIdx];
          const tv = orderedVars[tryVarIdx];
          lockedVars.add(tryVarIdx);

          for (let altOpt = 0; altOpt < tv.options.length; altOpt++) {
            if (altOpt === origOpt) continue;
            let okLocked = true;
            const altMeetings = tv.options[altOpt].meetings;
            for (const lk of lockedVars) {
              if (lk === tryVarIdx || trial[lk] < 0) continue;
              if (!isPairCompatibleBit(compat, tryVarIdx, altOpt, lk, trial[lk])) {
                okLocked = false;
                break;
              }
              if (
                requireStrictTravel &&
                optionsHaveTravelShortfall(altMeetings, orderedVars[lk].options[trial[lk]].meetings, ctx)
              ) {
                okLocked = false;
                break;
              }
            }
            if (!okLocked) continue;

            const savedTrial = [...trial];
            trial[tryVarIdx] = altOpt;
            if (resolveAllConflicts(depth + 1)) {
              return true;
            }
            for (let k = 0; k < n; k++) trial[k] = savedTrial[k];
          }

          lockedVars.delete(tryVarIdx);
        }

        return false;
      };

      return resolveAllConflicts(0);
    };

    // 2A. Augmenting-path Chain Swap-Rescue for omitted units (depth <= 7 + k-for-1 replacement)
    if (allowOmitted && performance.now() <= deadline) {
      let rescued = true;
      while (rescued && performance.now() <= deadline) {
        rescued = false;
        for (let i = 0; i < n; i++) {
          if (current[i] >= 0) continue;
          const v = orderedVars[i];

          for (let oi = 0; oi < v.options.length; oi++) {
            const trial = [...current];
            trial[i] = oi;
            const lockedVars = new Set<number>([i]);

            if (runChainRelocation(trial, lockedVars, false)) {
              for (let k = 0; k < n; k++) current[k] = trial[k];
              const cand = buildBlocksForSelection(orderedVars, current, pinnedGroups, ctx);
              bestCand = cand;
              bestObj = evalCand(cand);
              bestUtility = candidateTotalUtility(current, orderedVars);
              improvements++;
              rescued = true;
              recordCandidate(cand);
              break;
            }

            // General k-for-1 higher-utility replacement
            const directConflicts: number[] = [];
            let conflictWeightSum = 0;
            for (let j = 0; j < n; j++) {
              if (current[j] >= 0 && !isPairCompatibleBit(compat, i, oi, j, current[j])) {
                directConflicts.push(j);
                conflictWeightSum += orderedVars[j].priorityWeight;
              }
            }
            if (directConflicts.length >= 1 && v.priorityWeight > conflictWeightSum) {
              for (const j of directConflicts) {
                current[j] = -1;
              }
              current[i] = oi;
              const cand = buildBlocksForSelection(orderedVars, current, pinnedGroups, ctx);
              bestCand = cand;
              bestObj = evalCand(cand);
              bestUtility += v.priorityWeight - conflictWeightSum;
              improvements++;
              rescued = true;
              recordCandidate(cand);
              break;
            }
          }
          if (rescued) break;
        }
      }
    }

    // 2B. Chain Swap-Rescue for commute/break shortfalls (moves conflicting groups even when 0 units omitted)
    if (
      ctx.useTravelTimes &&
      bestCand.commuteShortfalls.length > 0 &&
      performance.now() <= deadline
    ) {
      let travelRescued = true;
      let travelPasses = 0;
      while (
        travelRescued &&
        travelPasses < 4 &&
        bestCand.commuteShortfalls.length > 0 &&
        performance.now() <= deadline
      ) {
        travelRescued = false;
        travelPasses++;

        const shortfallVars = new Set<number>();
        for (const sf of bestCand.commuteShortfalls) {
          for (let vi = 0; vi < n; vi++) {
            const curOi = current[vi];
            if (curOi < 0) continue;
            const v = orderedVars[vi];
            const matchesFrom =
              v.courseName === sf.fromCourseName &&
              v.classType === sf.fromClassType &&
              v.options[curOi].meetings.some(
                (m) => m.day === sf.day && m.endMin === sf.fromEndMin
              );
            const matchesTo =
              v.courseName === sf.toCourseName &&
              v.classType === sf.toClassType &&
              v.options[curOi].meetings.some(
                (m) => m.day === sf.day && m.startMin === sf.toStartMin
              );
            if (matchesFrom || matchesTo) shortfallVars.add(vi);
          }
        }

        for (const vi of shortfallVars) {
          if (performance.now() > deadline) break;
          const v = orderedVars[vi];
          const origOi = current[vi];
          if (v.options.length <= 1) continue;

          for (let oi = 0; oi < v.options.length; oi++) {
            if (oi === origOi) continue;
            const trial = [...current];
            trial[vi] = oi;
            const lockedVars = new Set<number>([vi]);

            if (runChainRelocation(trial, lockedVars, true)) {
              const cand = buildBlocksForSelection(orderedVars, trial, pinnedGroups, ctx);
              const candUtil = candidateTotalUtility(trial, orderedVars);
              const candObj = evalCand(cand);
              const fewerShortfalls =
                cand.commuteShortfalls.length < bestCand.commuteShortfalls.length ||
                cand.metrics.commuteShortfallMinutes < bestCand.metrics.commuteShortfallMinutes;
              if (
                candUtil >= bestUtility &&
                (isBetterState(candUtil, candObj, bestUtility, bestObj) ||
                  (ctx.strategies.includes('min_collisions') && fewerShortfalls))
              ) {
                for (let k = 0; k < n; k++) current[k] = trial[k];
                bestCand = cand;
                bestObj = candObj;
                bestUtility = candUtil;
                improvements++;
                travelRescued = true;
                recordCandidate(cand);
                break;
              }
            }
          }
          if (travelRescued) break;
        }
      }
    }

    const post1OptSig = current.join(',');
    const alreadyChainPolished = seenChainOptSigs.has(post1OptSig);
    if (!alreadyChainPolished) {
      seenChainOptSigs.add(post1OptSig);
    }

    // 2C. General-Purpose Objective-Improving Chain Relocation (for min_days, free_day, min_gaps, comfort hours, consec/lunch)
    if (!alreadyChainPolished && performance.now() <= deadline) {
      let objChainImproved = true;
      let objChainPasses = 0;
      const freeSetLocal = new Set(ctx.freeDays);
      while (objChainImproved && objChainPasses < 2 && performance.now() <= deadline) {
        objChainImproved = false;
        objChainPasses++;

        const dayLoadCounts = new Int16Array(6);
        for (let i = 0; i < n; i++) {
          if (current[i] < 0) continue;
          const mask = orderedVars[i].options[current[i]].evenDayMask | orderedVars[i].options[current[i]].oddDayMask;
          for (let d = 0; d < 6; d++) {
            if ((mask & (1 << d)) !== 0) dayLoadCounts[d]++;
          }
        }

        const triggerScores: Array<{ vi: number; score: number }> = [];
        for (let vi = 0; vi < n; vi++) {
          if (current[vi] < 0 || orderedVars[vi].options.length <= 1) continue;
          let s = computeVariableContributionScore(vi, current[vi], orderedVars, current, ctx);
          const opt = orderedVars[vi].options[current[vi]];
          for (const m of opt.meetings) {
            if (dayLoadCounts[m.day] <= 2 && (ctx.strategies.includes('min_days') || ctx.strategies.includes('free_day'))) {
              s += 450;
            }
            if (freeSetLocal.has(m.day)) s += 1200;
          }
          triggerScores.push({ vi, score: s });
        }
        triggerScores.sort((a, b) => b.score - a.score);

        for (const { vi } of triggerScores.slice(0, 8)) {
          if (performance.now() > deadline) break;
          const v = orderedVars[vi];
          const origOi = current[vi];
          const altIndices: number[] = [];
          for (let oi = 0; oi < v.options.length; oi++) {
            if (oi !== origOi) altIndices.push(oi);
          }

          for (const oi of altIndices.slice(0, 10)) {
            const trial = [...current];
            trial[vi] = oi;
            if (runChainRelocation(trial, new Set<number>([vi]), false, 5, 1_500)) {
              const cand = buildBlocksForSelection(orderedVars, trial, pinnedGroups, ctx);
              const candUtil = candidateTotalUtility(trial, orderedVars);
              const candObj = evalCand(cand);
              if (candUtil >= bestUtility) {
                recordCandidate(cand);
              }
              if (isBetterState(candUtil, candObj, bestUtility, bestObj)) {
                for (let k = 0; k < n; k++) current[k] = trial[k];
                bestCand = cand;
                bestObj = candObj;
                bestUtility = candUtil;
                improvements++;
                objChainImproved = true;
                break;
              }
            }
          }
          if (objChainImproved) break;
        }
      }
    }

    // 3. Uncapped 2-opt pair swap (including 1-for-1 omitted-variable swap insertion when allowOmitted)
    if (!alreadyChainPolished && performance.now() <= deadline) {
      for (let i = 0; i < n; i++) {
        if (!allowOmitted && current[i] < 0) continue;
        if (current[i] >= 0 && orderedVars[i].options.length <= 1) continue;

        for (let j = i + 1; j < n; j++) {
          if (!allowOmitted && current[j] < 0) continue;
          if (current[j] >= 0 && orderedVars[j].options.length <= 1) continue;
          if (current[i] < 0 && current[j] < 0) continue;
          if (performance.now() > deadline) break;

          const origI = current[i];
          const origJ = current[j];

          for (let oi = 0; oi < orderedVars[i].options.length; oi++) {
            for (let oj = 0; oj < orderedVars[j].options.length; oj++) {
              if (oi === origI && oj === origJ) continue;
              if (!isPairCompatibleBit(compat, i, oi, j, oj)) continue;

              let ok = true;
              for (let k = 0; k < n; k++) {
                if (k === i || k === j || current[k] < 0) continue;
                if (
                  !isPairCompatibleBit(compat, i, oi, k, current[k]) ||
                  !isPairCompatibleBit(compat, j, oj, k, current[k])
                ) {
                  ok = false;
                  break;
                }
              }
              if (!ok) continue;

              current[i] = oi;
              current[j] = oj;
              const candUtil = candidateTotalUtility(current, orderedVars);
              const cand = buildBlocksForSelection(orderedVars, current, pinnedGroups, ctx);
              const candObj = evalCand(cand);
              if (isBetterState(candUtil, candObj, bestUtility, bestObj)) {
                bestCand = cand;
                bestObj = candObj;
                bestUtility = candUtil;
                improvements++;
                recordCandidate(cand);
              } else {
                current[i] = origI;
                current[j] = origJ;
              }
            }
          }
        }
      }
    }

    // 4. Smart Iterative Ruin & Recreate Cluster LNS (with MRV + full MAC-3 inside clusters)
    const multiOptionIndices: number[] = [];
    for (let i = 0; i < n; i++) {
      if (
        (current[i] >= 0 || allowOmitted) &&
        (orderedVars[i].options.length > 1 || (allowOmitted && current[i] < 0))
      ) {
        multiOptionIndices.push(i);
      }
    }

    if (multiOptionIndices.length >= 2 && performance.now() <= deadline) {
      let lnsSeedPrng = 0x9e3779b9;
      const nextLnsRand = () => {
        lnsSeedPrng = (lnsSeedPrng * 1664525 + 1013904223) >>> 0;
        return lnsSeedPrng / 4294967296;
      };

      for (let lnsRound = 0; lnsRound < 3 && performance.now() <= deadline; lnsRound++) {
        const lnsStartSig = current.join(',');
        if (seenLnsStartSigs.has(lnsStartSig)) break;
        seenLnsStartSigs.add(lnsStartSig);

        let roundImprovements = 0;
        let solvedFullMultiExact = false;
        const contribScore = new Float64Array(n);
        for (let i = 0; i < n; i++) {
          contribScore[i] = computeVariableContributionScore(i, current[i], orderedVars, current, ctx);
        }

        // Boost blockers of omitted units and endpoints of commute shortfalls
        if (allowOmitted) {
          for (let oiVar = 0; oiVar < n; oiVar++) {
            if (current[oiVar] >= 0) continue;
            const v = orderedVars[oiVar];
            for (let j = 0; j < n; j++) {
              if (current[j] < 0 || j === oiVar) continue;
              let blocksOpts = 0;
              for (let oi = 0; oi < v.options.length; oi++) {
                if (!isPairCompatibleBit(compat, oiVar, oi, j, current[j])) {
                  blocksOpts++;
                }
              }
              if (blocksOpts > 0) {
                contribScore[j] += 3200 + blocksOpts * 350;
              }
            }
          }
        }

        if (bestCand.commuteShortfalls.length > 0) {
          for (const sf of bestCand.commuteShortfalls) {
            for (let j = 0; j < n; j++) {
              const co = current[j];
              if (co < 0) continue;
              const v = orderedVars[j];
              if (
                (v.courseName === sf.fromCourseName && v.classType === sf.fromClassType) ||
                (v.courseName === sf.toCourseName && v.classType === sf.toClassType)
              ) {
                contribScore[j] += 2600;
              }
            }
          }
        }

        const hasActiveCollisions = allowOmitted || bestCand.commuteShortfalls.length > 0;
        const MAX_CLUSTER_K = hasActiveCollisions ? 13 : 11;
        const LNS_CLUSTER_LEAF_LIMIT = 15_000;
        const neighborhoods: number[][] = [];
        const seenClusterKey = new Set<string>();
        const addCluster = (varsList: number[], minSize = 3) => {
          const unique = Array.from(new Set(varsList)).filter(
            (idx) => orderedVars[idx].options.length > 1 || (allowOmitted && current[idx] < 0)
          );
          unique.sort((a, b) => contribScore[b] - contribScore[a]);
          const capped = unique.slice(0, MAX_CLUSTER_K);
          if (capped.length < minSize) return;
          const key = [...capped].sort((a, b) => a - b).join(',');
          if (!seenClusterKey.has(key)) {
            seenClusterKey.add(key);
            neighborhoods.push(capped);
          }
        };

        // (a) Highest problem-contribution global cluster
        addCluster(multiOptionIndices);

        // If all multi-option vars fit inside one cluster, subsets are only needed if the global cluster hits leaf cap
        if (multiOptionIndices.length > MAX_CLUSTER_K) {
          // (b) Targeted Omitted-Variable Conflict-Graph Clusters (variable + 1st & 2nd hop blockers)
          if (allowOmitted) {
            for (let oiVar = 0; oiVar < n; oiVar++) {
              if (current[oiVar] >= 0) continue;
              const hop1 = new Set<number>([oiVar]);
              const blockers: Array<{ j: number; score: number }> = [];
              for (let j = 0; j < n; j++) {
                if (j === oiVar) continue;
                let conflictPairs = 0;
                for (let oa = 0; oa < orderedVars[oiVar].options.length; oa++) {
                  for (let ob = 0; ob < orderedVars[j].options.length; ob++) {
                    if (!isPairCompatibleBit(compat, oiVar, oa, j, ob)) conflictPairs++;
                  }
                }
                if (conflictPairs > 0) {
                  blockers.push({ j, score: conflictPairs * 100 - orderedVars[j].priorityWeight * 0.001 });
                }
              }
              blockers.sort((a, b) => b.score - a.score);
              for (const b of blockers.slice(0, 6)) hop1.add(b.j);

              const hop2 = new Set<number>(hop1);
              for (const h1 of hop1) {
                if (h1 === oiVar) continue;
                for (let k = 0; k < n; k++) {
                  if (hop2.has(k) || orderedVars[k].options.length <= 1) continue;
                  if (current[k] >= 0 && current[h1] >= 0) {
                    const touchesSameDay = orderedVars[k].options[current[k]].meetings.some((mk) =>
                      orderedVars[h1].options.some((oh) => oh.meetings.some((mh) => mh.day === mk.day))
                    );
                    if (touchesSameDay) hop2.add(k);
                  }
                  if (hop2.size >= MAX_CLUSTER_K) break;
                }
                if (hop2.size >= MAX_CLUSTER_K) break;
              }
              addCluster(Array.from(hop2), 2);
            }
          }

          // (c) Targeted Commute-Shortfall Clusters
          if (bestCand.commuteShortfalls.length > 0) {
            for (const sf of bestCand.commuteShortfalls) {
              const cluster = new Set<number>();
              for (let j = 0; j < n; j++) {
                const co = current[j];
                if (co < 0) continue;
                const v = orderedVars[j];
                if (
                  (v.courseName === sf.fromCourseName && v.classType === sf.fromClassType) ||
                  (v.courseName === sf.toCourseName && v.classType === sf.toClassType)
                ) {
                  cluster.add(j);
                }
              }
              for (let j = 0; j < n; j++) {
                if (orderedVars[j].options.length <= 1 || current[j] < 0) continue;
                if (orderedVars[j].options[current[j]].meetings.some((m) => m.day === sf.day)) {
                  cluster.add(j);
                }
              }
              addCluster(Array.from(cluster), 2);
            }
          }

          // (d) Day-of-week clusters + Time-Window Ruin clusters
          for (let day = 0; day < 6; day++) {
            const touchingCurrent: number[] = [];
            const touchingAny: number[] = [];
            const morningWindowVars: number[] = [];
            const middayWindowVars: number[] = [];
            const afternoonWindowVars: number[] = [];
            for (const idx of multiOptionIndices) {
              const curOpt = current[idx];
              if (curOpt >= 0 && orderedVars[idx].options[curOpt].meetings.some((m) => m.day === day)) {
                touchingCurrent.push(idx);
                for (const m of orderedVars[idx].options[curOpt].meetings) {
                  if (m.day !== day) continue;
                  if (m.startMin < 11 * 60) morningWindowVars.push(idx);
                  if (m.startMin < 15 * 60 && m.endMin > 11 * 60) middayWindowVars.push(idx);
                  if (m.endMin > 14 * 60) afternoonWindowVars.push(idx);
                }
              } else if (
                orderedVars[idx].options.some((o) => o.meetings.some((m) => m.day === day))
              ) {
                touchingAny.push(idx);
              }
            }
            addCluster([...touchingCurrent, ...touchingAny]);
            if (morningWindowVars.length >= 3) addCluster([...morningWindowVars, ...touchingCurrent]);
            if (middayWindowVars.length >= 3) addCluster([...middayWindowVars, ...touchingCurrent]);
            if (afternoonWindowVars.length >= 3) addCluster([...afternoonWindowVars, ...touchingCurrent]);
          }

          // (e) Building/campus clusters
          const byBuilding = new Map<string, number[]>();
          for (const idx of multiOptionIndices) {
            for (const opt of orderedVars[idx].options) {
              for (const m of opt.meetings) {
                const bName = normalizeBuildingName(m.building);
                if (!bName) continue;
                const arr = byBuilding.get(bName) || [];
                if (!arr.includes(idx)) arr.push(idx);
                byBuilding.set(bName, arr);
              }
            }
          }
          for (const arr of byBuilding.values()) {
            if (arr.length >= 3) addCluster(arr);
          }

          // (f) Sliding cost-ordered neighborhood windows + deterministic Ruin & Recreate conflict walks
          const rankedVars = [...multiOptionIndices].sort((a, b) => contribScore[b] - contribScore[a]);
          const rounds = Math.min(20, rankedVars.length);
          for (let r = 0; r < rounds; r++) {
            const cluster: number[] = [];
            for (let t = 0; t < Math.min(8, rankedVars.length); t++) {
              cluster.push(rankedVars[(r + t) % rankedVars.length]);
            }
            addCluster(cluster);
          }

          const ruinWalks = Math.min(6, multiOptionIndices.length);
          for (let rw = 0; rw < ruinWalks; rw++) {
            const startIdx = multiOptionIndices[Math.floor(nextLnsRand() * multiOptionIndices.length)];
            const ruinSet = new Set<number>([startIdx]);
            const frontier = [startIdx];
            while (frontier.length > 0 && ruinSet.size < MAX_CLUSTER_K) {
              const curV = frontier.shift()!;
              const candidates: number[] = [];
              for (const candV of multiOptionIndices) {
                if (ruinSet.has(candV)) continue;
                let linked = false;
                for (let oa = 0; oa < orderedVars[curV].options.length && !linked; oa++) {
                  for (let ob = 0; ob < orderedVars[candV].options.length; ob++) {
                    if (!isPairCompatibleBit(compat, curV, oa, candV, ob)) {
                      linked = true;
                      break;
                    }
                  }
                }
                if (linked || nextLnsRand() < 0.25) candidates.push(candV);
              }
              for (let c = 0; c < candidates.length && ruinSet.size < MAX_CLUSTER_K; c++) {
                const pick = candidates[Math.floor(nextLnsRand() * candidates.length)];
                if (!ruinSet.has(pick)) {
                  ruinSet.add(pick);
                  frontier.push(pick);
                }
              }
            }
            addCluster(Array.from(ruinSet));
          }
        }

        for (let nbIdx = 0; nbIdx < neighborhoods.length; nbIdx++) {
          const freeVars = neighborhoods[nbIdx];
          if (performance.now() > deadline) break;

          const freeSet = new Set(freeVars);
          const sortedFreeKey = [...freeVars].sort((a, b) => a - b).join(',');
          let fixedOutsideSig = '';
          for (let f = 0; f < n; f++) {
            if (!freeSet.has(f)) fixedOutsideSig += `${f}:${current[f]},`;
          }
          const subCacheKey = `${sortedFreeKey}|${fixedOutsideSig}`;
          if (solvedClusterBest.has(subCacheKey)) {
            const cached = solvedClusterBest.get(subCacheKey);
            if (cached && isBetterState(cached.util, cached.obj, bestUtility, bestObj)) {
              bestCand = cached.cand;
              bestObj = cached.obj;
              bestUtility = cached.util;
              for (let i = 0; i < n; i++) current[i] = cached.cand.chosenOptIndices[i];
              improvements++;
              roundImprovements++;
            }
            continue;
          }

          const savedFree = freeVars.map((idx) => current[idx]);
          const k = freeVars.length;

          const validPerFree: number[][] = freeVars.map((idx) => {
            const valid: number[] = [];
            const opts = orderedVars[idx].options;
            for (let oi = 0; oi < opts.length; oi++) {
              let compatibleWithFixed = true;
              for (let fixed = 0; fixed < n; fixed++) {
                if (freeSet.has(fixed) || current[fixed] < 0) continue;
                if (!isPairCompatibleBit(compat, idx, oi, fixed, current[fixed])) {
                  compatibleWithFixed = false;
                  break;
                }
              }
              if (compatibleWithFixed) valid.push(oi);
            }
            if (allowOmitted) valid.push(-1);
            return valid;
          });

          let fixedUtility = 0;
          let outsideEvenPending = 0;
          let outsideOddPending = 0;
          const baseFixedState = createPartialBoundState();
          for (let f = 0; f < n; f++) {
            if (!freeSet.has(f) && current[f] >= 0) {
              const opt = orderedVars[f].options[current[f]];
              fixedUtility += orderedVars[f].priorityWeight;
              pushOptionToBound(baseFixedState, opt);
              outsideEvenPending |= opt.evenDayMask;
              outsideOddPending |= opt.oddDayMask;
            }
          }

          let freeDayMask = 0;
          for (const d of ctx.freeDays) freeDayMask |= 1 << d;

          let bestLnsCand: RawCandidate | null = null;
          let bestLnsUtility = bestUtility;
          let bestLnsObj = bestObj;
          const lnsAssign = new Array<number>(k).fill(-1);
          const lnsDone = new Uint8Array(k);
          let lnsLeaves = 0;

          const computeRemDayMasks = (domains: number[][]): { evenPending: number; oddPending: number } => {
            let eM = outsideEvenPending;
            let oM = outsideOddPending;
            for (let p = 0; p < k; p++) {
              if (lnsDone[p]) {
                if (lnsAssign[p] >= 0) {
                  const opt = orderedVars[freeVars[p]].options[lnsAssign[p]];
                  eM |= opt.evenDayMask;
                  oM |= opt.oddDayMask;
                }
              } else {
                const dom = domains[p];
                const vOpts = orderedVars[freeVars[p]].options;
                for (let idx = 0; idx < dom.length; idx++) {
                  const oi = dom[idx];
                  if (oi >= 0) {
                    eM |= vOpts[oi].evenDayMask;
                    oM |= vOpts[oi].oddDayMask;
                  }
                }
              }
            }
            return { evenPending: eM, oddPending: oM };
          };

          // MAC-3 propagation inside LNS cluster (safely handles optional -1 omission markers)
          const propagateLnsMac = (
            domains: number[][],
            fixedPlusCurUtil: number
          ): number[][] | null => {
            const next = domains.map((d, q) => (lnsDone[q] ? d : [...d]));
            const computeRemUtil = (): number => {
              let ru = 0;
              for (let q = 0; q < k; q++) {
                if (!lnsDone[q] && next[q].some((x) => x >= 0)) {
                  ru += orderedVars[freeVars[q]].priorityWeight;
                }
              }
              return ru;
            };

            let remUtil = computeRemUtil();
            if (fixedPlusCurUtil + remUtil < bestLnsUtility) return null;

            // Strip -1 omission marker wherever dropping that variable cannot reach bestLnsUtility
            for (let q = 0; q < k; q++) {
              if (lnsDone[q]) continue;
              const hasOmit = next[q].includes(-1);
              if (hasOmit && next[q].some((x) => x >= 0)) {
                const pw = orderedVars[freeVars[q]].priorityWeight;
                if (fixedPlusCurUtil + remUtil - pw < bestLnsUtility) {
                  next[q] = next[q].filter((x) => x >= 0);
                  if (next[q].length === 0) return null;
                }
              }
            }

            let changed = true;
            while (changed) {
              changed = false;
              for (let a = 0; a < k; a++) {
                if (lnsDone[a] || next[a].length === 0) continue;
                for (let b = 0; b < k; b++) {
                  if (a === b || lnsDone[b]) continue;
                  // If b still allows -1 (omitted), every option in a has support in b
                  if (next[b].includes(-1)) continue;

                  const filtered: number[] = [];
                  let lostAny = false;
                  for (const oa of next[a]) {
                    if (oa < 0) {
                      filtered.push(-1);
                      continue;
                    }
                    let hasSupport = false;
                    for (const ob of next[b]) {
                      if (ob >= 0 && isPairCompatibleBit(compat, freeVars[a], oa, freeVars[b], ob)) {
                        hasSupport = true;
                        break;
                      }
                    }
                    if (hasSupport) {
                      filtered.push(oa);
                    } else {
                      lostAny = true;
                    }
                  }

                  if (lostAny) {
                    if (filtered.length === 0) return null;
                    next[a] = filtered;
                    changed = true;
                    remUtil = computeRemUtil();
                    if (fixedPlusCurUtil + remUtil < bestLnsUtility) return null;
                  }
                }
              }
            }

            return next;
          };

          // MRV + MAC-3 + closed-day LB pruning inside LNS cluster
          const lnsMiniDfs = (
            assignedCount: number,
            curFreeUtil: number,
            domains: number[][]
          ) => {
            if (lnsLeaves > LNS_CLUSTER_LEAF_LIMIT || performance.now() > deadline) return;

            if (assignedCount === k) {
              lnsLeaves++;
              for (let p = 0; p < k; p++) {
                current[freeVars[p]] = lnsAssign[p];
              }
              const candUtility = fixedUtility + curFreeUtil;
              const cand = buildBlocksForSelection(orderedVars, current, pinnedGroups, ctx);
              if (candUtility >= bestLnsUtility) {
                recordCandidate(cand);
              }
              const candObj = evalCand(cand);
              if (isBetterState(candUtility, candObj, bestLnsUtility, bestLnsObj)) {
                bestLnsUtility = candUtility;
                bestLnsCand = cand;
                bestLnsObj = candObj;
              }
              return;
            }

            let remPossibleUtil = 0;
            let pickPos = -1;
            let minDomLen = Infinity;
            let bestPosPrio = -1;

            for (let p = 0; p < k; p++) {
              if (lnsDone[p]) continue;
              const dom = domains[p];
              const hasRealOpt = dom.some((oi) => oi >= 0);
              if (hasRealOpt) {
                remPossibleUtil += orderedVars[freeVars[p]].priorityWeight;
              }
              const domLen = dom.length;
              if (domLen === 0) return;
              if (
                domLen < minDomLen ||
                (domLen === minDomLen && orderedVars[freeVars[p]].priorityWeight > bestPosPrio)
              ) {
                minDomLen = domLen;
                bestPosPrio = orderedVars[freeVars[p]].priorityWeight;
                pickPos = p;
              }
            }

            if (pickPos === -1) return;
            if (fixedUtility + curFreeUtil + remPossibleUtil < bestLnsUtility) return;

            if (
              (maxAllowedActiveDays !== undefined || (!evalOverride && !allowOmitted && bestLnsObj < Infinity)) &&
              fixedUtility + curFreeUtil + remPossibleUtil === bestLnsUtility
            ) {
              const { evenPending, oddPending } = computeRemDayMasks(domains);
              const lb = computeAdmissibleLowerBound(
                baseFixedState,
                ctx,
                freeDayMask,
                undefined,
                undefined,
                undefined,
                evenPending,
                oddPending
              );
              if (
                maxAllowedActiveDays !== undefined &&
                lb.activeDays > maxAllowedActiveDays
              ) {
                return;
              }
              if (!evalOverride && !allowOmitted && bestLnsObj < Infinity && lb.weightedScoreLB >= bestLnsObj) {
                return;
              }
            }

            const varIdx = freeVars[pickPos];
            const pickHasRealOpt = domains[pickPos].some((x) => x >= 0);
            const remOtherUtil =
              remPossibleUtil - (pickHasRealOpt ? orderedVars[varIdx].priorityWeight : 0);
            lnsDone[pickPos] = 1;
            const domain = domains[pickPos];

            for (const oi of domain) {
              if (oi < 0 && fixedUtility + curFreeUtil + remOtherUtil < bestLnsUtility) {
                continue;
              }
              const rawNextDomains: number[][] = domains.map((d, q) => {
                if (q === pickPos || lnsDone[q]) return d;
                if (oi < 0) return d;
                return d.filter((oj) => oj < 0 || isPairCompatibleBit(compat, varIdx, oi, freeVars[q], oj));
              });
              const nextUtil =
                fixedUtility + curFreeUtil + (oi >= 0 ? orderedVars[varIdx].priorityWeight : 0);
              const macDomains = propagateLnsMac(rawNextDomains, nextUtil);
              if (!macDomains) continue;

              lnsAssign[pickPos] = oi;
              if (oi >= 0) {
                const snap = pushOptionToBound(baseFixedState, orderedVars[varIdx].options[oi]);
                lnsMiniDfs(assignedCount + 1, curFreeUtil + orderedVars[varIdx].priorityWeight, macDomains);
                popOptionFromBound(baseFixedState, snap);
              } else {
                lnsMiniDfs(assignedCount + 1, curFreeUtil, macDomains);
              }
            }

            lnsDone[pickPos] = 0;
            lnsAssign[pickPos] = -1;
          };

          lnsMiniDfs(0, 0, validPerFree);

          if (lnsLeaves <= LNS_CLUSTER_LEAF_LIMIT && performance.now() <= deadline) {
            solvedClusterBest.set(
              subCacheKey,
              bestLnsCand
                ? { util: bestLnsUtility, obj: bestLnsObj, cand: bestLnsCand }
                : null
            );
            if (nbIdx === 0 && multiOptionIndices.length <= MAX_CLUSTER_K) {
              solvedFullMultiExact = true;
            }
          }

          if (bestLnsCand) {
            const found: RawCandidate = bestLnsCand;
            bestCand = found;
            bestObj = evalCand(found);
            bestUtility = bestLnsUtility;
            for (let i = 0; i < n; i++) {
              current[i] = found.chosenOptIndices[i];
            }
            improvements++;
            roundImprovements++;
          } else {
            for (let p = 0; p < k; p++) {
              current[freeVars[p]] = savedFree[p];
            }
          }
          if (solvedFullMultiExact) break;
        }

        if (solvedFullMultiExact || roundImprovements === 0) break;

        // Post-LNS 1-opt polish before starting next LNS round
        let postPass = true;
        let postIter = 0;
        while (postPass && postIter < 4 && performance.now() <= deadline) {
          postPass = false;
          postIter++;
          for (let i = 0; i < n; i++) {
            const origOpt = current[i];
            if (!allowOmitted && origOpt < 0) continue;
            const v = orderedVars[i];
            if (origOpt >= 0 && v.options.length <= 1) continue;
            for (let oi = 0; oi < v.options.length; oi++) {
              if (oi === origOpt) continue;
              let compatible = true;
              for (let j = 0; j < n; j++) {
                if (i === j || current[j] < 0) continue;
                if (!isPairCompatibleBit(compat, i, oi, j, current[j])) {
                  compatible = false;
                  break;
                }
              }
              if (!compatible) continue;
              current[i] = oi;
              const candUtil = candidateTotalUtility(current, orderedVars);
              const cand = buildBlocksForSelection(orderedVars, current, pinnedGroups, ctx);
              const candObj = evalCand(cand);
              if (isBetterState(candUtil, candObj, bestUtility, bestObj)) {
                bestCand = cand;
                bestObj = candObj;
                bestUtility = candUtil;
                improvements++;
                postPass = true;
                recordCandidate(cand);
              } else {
                current[i] = origOpt;
              }
            }
          }
        }
      }
    }
  }

  return { polished: Array.from(bySig.values()), improvements };
}

// =========================================================================
// Main Bitset Branch-and-Bound Pass (Exact + Dynamic MRV + MAC-3 + LCV)
// =========================================================================

interface SearchPassResult {
  polished: RawCandidate[];
  orderedVars: DecisionVariable[];
  nodesVisited: number;
  prunedBranches: number;
  validFound: number;
  isPartialFallback: boolean;
  searchExhausted: boolean;
  localSearchImprovements: number;
}

interface PassOptions {
  targetSingleStrategy?: OptimizationStrategy;
  customTargetKind?: 'min_commute' | 'consec_lunch';
  maxAllowedActiveDays?: number;
  maxAllowedGapMinutes?: number;
  partialMinUtility?: number;
  skipLocalSearch?: boolean;
  localSearchBudgetMs?: number;
  nodeLimit?: number;
}

function runBranchAndBoundPass(
  rawVars: DecisionVariable[],
  pinnedGroups: Record<string, number>,
  ctx: EvalContext,
  timeBudgetMs: number,
  eliteCap: number,
  passOpts: PassOptions = {}
): SearchPassResult {
  const passStart = performance.now();
  const n = rawVars.length;
  const nodeLimit = passOpts.nodeLimit ?? MAX_SEARCH_NODES;

  const preEngine = buildBitsetEngine(rawVars, ctx);

  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
    const diffLen = rawVars[a].options.length - rawVars[b].options.length;
    if (diffLen !== 0) return diffLen;
    return preEngine.conflictCounts[b] - preEngine.conflictCounts[a];
  });

  const orderedVars = order.map((idx) => rawVars[idx]);
  const engine = buildBitsetEngine(orderedVars, ctx);
  const { wordsPerVar, compat, conflictCounts } = engine;

  let freeDayMask = 0;
  for (const d of ctx.freeDays) {
    freeDayMask |= 1 << d;
  }

  let nodesVisited = 0;
  let prunedBranches = 0;
  let totalValidExplored = 0;
  let searchExhausted = true;
  const deadline = passStart + timeBudgetMs;

  const keys = orderedVars.map((v) => v.varKey);
  const eliteMap = new Map<string, RawCandidate>();
  const paretoMap = new Map<string, { cand: RawCandidate; vec: number[] }>();
  let worstEliteScore = Infinity;

  let bestActiveDaysSeen = Infinity;
  let bestEarlyMorningSeen = Infinity;
  let bestLateEveningSeen = Infinity;
  let bestFreeDayViolSeen = Infinity;
  let bestSingleTargetScore = Infinity;

  const updateParetoBuffer = (cand: RawCandidate) => {
    const vec = getParetoVector(cand, ctx);
    for (const entry of paretoMap.values()) {
      if (vectorDominates(entry.vec, vec)) {
        return;
      }
    }
    const sig = candidateTimeSignature(cand, keys);
    for (const [k, entry] of paretoMap.entries()) {
      if (vectorDominates(vec, entry.vec)) {
        paretoMap.delete(k);
      }
    }
    paretoMap.set(sig, { cand, vec });
  };

  const singleGoalScore = (cand: RawCandidate): number => {
    if (passOpts.customTargetKind === 'min_commute') {
      return (
        cand.metrics.commuteMinutes * 10 +
        cand.metrics.commuteShortfallCount * 700 +
        cand.metrics.commuteShortfallMinutes * 20 +
        cand.metrics.score * 0.05
      );
    }
    if (passOpts.customTargetKind === 'consec_lunch') {
      const consecEx =
        ctx.maxConsecutiveMinutes > 0 &&
        cand.metrics.maxConsecutiveMinutes > ctx.maxConsecutiveMinutes
          ? (cand.metrics.maxConsecutiveMinutes - ctx.maxConsecutiveMinutes) * 3.5 + 240
          : 0;
      const lunchPen =
        Math.max(0, cand.metrics.lunchBreakCheckedDays - cand.metrics.lunchBreakSatisfiedDays) * 190;
      return (consecEx + lunchPen) * 100 + cand.metrics.score * 0.1;
    }
    const target = passOpts.targetSingleStrategy;
    if (!target) return cand.metrics.score;
    const stats = computeParityAwareStats(cand.blocks, ctx);
    const shortMin = cand.commuteShortfalls.reduce((s, x) => s + x.deficitMinutes, 0);
    return (
      computeSingleStrategyPenalty(
        target,
        stats,
        cand.commuteShortfalls.length,
        shortMin,
        ctx.freeDays.length,
        ctx.morningThresholdMin !== null,
        ctx.eveningThresholdMin !== null
      ) +
      cand.blockedPenalty +
      cand.lecturerPenalty
    );
  };

  const isCustomOrSingle = Boolean(passOpts.targetSingleStrategy || passOpts.customTargetKind);

  const updateElitePool = (cand: RawCandidate) => {
    totalValidExplored++;
    if (
      !isCustomOrSingle &&
      passOpts.maxAllowedActiveDays === undefined &&
      passOpts.maxAllowedGapMinutes === undefined
    ) {
      updateParetoBuffer(cand);
    }

    if (cand.metrics.activeDays < bestActiveDaysSeen) {
      bestActiveDaysSeen = cand.metrics.activeDays;
    }
    if (ctx.strategies.includes('late_start')) {
      const refStart = ctx.morningThresholdMin ?? 12 * 60;
      const em = Math.max(0, refStart - cand.metrics.earliestStartMin);
      if (em < bestEarlyMorningSeen) bestEarlyMorningSeen = em;
    }
    if (ctx.strategies.includes('early_end')) {
      const refEnd = ctx.eveningThresholdMin ?? 15 * 60;
      const le = Math.max(0, cand.metrics.latestEndMin - refEnd);
      if (le < bestLateEveningSeen) bestLateEveningSeen = le;
    }
    if (ctx.strategies.includes('free_day') && freeDayMask !== 0) {
      const occ = new Set(
        cand.blocks.filter((b) => (freeDayMask & (1 << b.day)) !== 0).map((b) => b.day)
      ).size;
      if (occ < bestFreeDayViolSeen) bestFreeDayViolSeen = occ;
    }

    if (isCustomOrSingle) {
      const sScore = singleGoalScore(cand);
      if (sScore < bestSingleTargetScore) {
        bestSingleTargetScore = sScore;
      }
    }

    const sig = candidateTimeSignature(cand, keys);
    const existing = eliteMap.get(sig);
    if (existing) {
      if (cand.metrics.score < existing.metrics.score) {
        eliteMap.set(sig, cand);
      }
      return;
    }

    if (eliteMap.size < eliteCap) {
      eliteMap.set(sig, cand);
      if (eliteMap.size === eliteCap) {
        let maxS = -Infinity;
        for (const c of eliteMap.values()) {
          if (c.metrics.score > maxS) maxS = c.metrics.score;
        }
        worstEliteScore = maxS;
      }
      return;
    }

    if (cand.metrics.score < worstEliteScore) {
      let worstKey = '';
      let maxS = -Infinity;
      for (const [k, c] of eliteMap.entries()) {
        if (c.metrics.score > maxS) {
          maxS = c.metrics.score;
          worstKey = k;
        }
      }
      if (worstKey) eliteMap.delete(worstKey);
      eliteMap.set(sig, cand);

      let nextMax = -Infinity;
      for (const c of eliteMap.values()) {
        if (c.metrics.score > nextMax) nextMax = c.metrics.score;
      }
      worstEliteScore = nextMax;
    }
  };

  const chosenIdx = new Array<number>(n).fill(-1);
  let avail = initDomainWords(orderedVars, wordsPerVar);
  const domainCounts = new Int16Array(n);
  const boundState = createPartialBoundState();

  const refreshDomainCounts = () => {
    for (let i = 0; i < n; i++) {
      domainCounts[i] = countDomainBits(avail[i]);
    }
  };

  // Preallocated scratch buffers for zero-GC MAC-3 propagation
  const qCap = Math.max(8, n * n + 4);
  const macQA = new Int32Array(qCap);
  const macQB = new Int32Array(qCap);
  const macInQ = new Uint8Array(Math.max(1, n * n));

  // Trail buffer storing [varIdx, wordIdx, prevWord] triples
  const trailStack: number[] = [];

  const recordAndMaskWord = (vi: number, wi: number, newVal: number): boolean => {
    const oldVal = avail[vi][wi];
    if (newVal === oldVal) return false;
    trailStack.push(vi, wi, oldVal);
    avail[vi][wi] = newVal;
    return true;
  };

  const restoreTrailTo = (mark: number) => {
    while (trailStack.length > mark) {
      const oldVal = trailStack.pop()!;
      const wi = trailStack.pop()!;
      const vi = trailStack.pop()!;
      avail[vi][wi] = oldVal;
    }
    refreshDomainCounts();
  };

  const propagateMacBitset = (sourceVar: number, chosenOpt: number): boolean => {
    let head = 0;
    let tail = 0;
    macInQ.fill(0);

    // 1. Forward check unassigned neighbors against sourceVar = chosenOpt
    const sourceCompat = compat[sourceVar][chosenOpt];
    for (let u = 0; u < n; u++) {
      if (chosenIdx[u] !== -1 || u === sourceVar) continue;
      const wLen = wordsPerVar[u];
      const uCompat = sourceCompat[u];
      let revised = false;
      for (let w = 0; w < wLen; w++) {
        const masked = avail[u][w] & uCompat[w];
        if (recordAndMaskWord(u, w, masked)) revised = true;
      }
      if (revised) {
        const cnt = countDomainBits(avail[u]);
        domainCounts[u] = cnt;
        if (cnt === 0) return false;
        for (let k = 0; k < n; k++) {
          if (k !== u && k !== sourceVar && chosenIdx[k] === -1) {
            const qIdx = k * n + u;
            if (!macInQ[qIdx]) {
              macQA[tail] = k;
              macQB[tail] = u;
              tail = (tail + 1) % qCap;
              macInQ[qIdx] = 1;
            }
          }
        }
      }
    }

    // 2. MAC-3 cascading consistency over unassigned neighbors
    while (head !== tail) {
      const a = macQA[head];
      const b = macQB[head];
      head = (head + 1) % qCap;
      macInQ[a * n + b] = 0;

      if (chosenIdx[a] !== -1 || chosenIdx[b] !== -1) continue;

      let revised = false;
      const domA = avail[a];
      const domB = avail[b];
      const wALen = wordsPerVar[a];
      const wBLen = wordsPerVar[b];

      for (let wa = 0; wa < wALen; wa++) {
        let word = domA[wa];
        let nextWord = word;
        while (word !== 0) {
          const lsb = word & -word;
          const bit = 31 - Math.clz32(lsb);
          const oa = (wa << 5) + bit;
          word ^= lsb;

          const compatRow = compat[a][oa][b];
          let hasSupport = false;
          for (let wb = 0; wb < wBLen; wb++) {
            if ((domB[wb] & compatRow[wb]) !== 0) {
              hasSupport = true;
              break;
            }
          }
          if (!hasSupport) {
            nextWord &= ~lsb;
            revised = true;
          }
        }
        if (nextWord !== domA[wa]) {
          recordAndMaskWord(a, wa, nextWord);
        }
      }

      if (revised) {
        const cnt = countDomainBits(domA);
        domainCounts[a] = cnt;
        if (cnt === 0) return false;
        for (let k = 0; k < n; k++) {
          if (k !== a && k !== b && chosenIdx[k] === -1) {
            const qIdx = k * n + a;
            if (!macInQ[qIdx]) {
              macQA[tail] = k;
              macQB[tail] = a;
              tail = (tail + 1) % qCap;
              macInQ[qIdx] = 1;
            }
          }
        }
      }
    }

    return true;
  };

  // Compute bitmasks of days still reachable by any remaining unassigned option
  const computePendingDayMasks = (): { evenPending: number; oddPending: number } => {
    let evenPending = 0;
    let oddPending = 0;
    for (let u = 0; u < n; u++) {
      if (chosenIdx[u] !== -1) continue;
      const wLen = wordsPerVar[u];
      const uOpts = orderedVars[u].options;
      for (let wu = 0; wu < wLen; wu++) {
        let word = avail[u][wu];
        while (word !== 0) {
          const lsb = word & -word;
          const oi = (wu << 5) + (31 - Math.clz32(lsb));
          word ^= lsb;
          evenPending |= uOpts[oi].evenDayMask;
          oddPending |= uOpts[oi].oddDayMask;
          if (evenPending === 63 && oddPending === 63) {
            return { evenPending, oddPending };
          }
        }
      }
    }
    return { evenPending, oddPending };
  };

  // Dynamic value ordering: bottleneck-weighted LCV + immediate preference fit delta
  const orderCandidateOptions = (
    pickVar: number,
    decidedFlags?: Uint8Array,
    activeBoundState: PartialBoundState = boundState
  ): number[] => {
    const opts = orderedVars[pickVar].options;
    const valid: number[] = [];
    const wLen = wordsPerVar[pickVar];
    for (let w = 0; w < wLen; w++) {
      let word = avail[pickVar][w];
      while (word !== 0) {
        const lsb = word & -word;
        valid.push((w << 5) + (31 - Math.clz32(lsb)));
        word ^= lsb;
      }
    }
    if (valid.length <= 1) return valid;

    const scored = valid.map((oi) => {
      const opt = opts[oi];
      // Bottleneck-weighted LCV: heavily penalize wiping out or choking high-priority neighbors
      let lcvLoss = 0;
      const compatRow = compat[pickVar][oi];
      for (let u = 0; u < n; u++) {
        if (u === pickVar) continue;
        if (decidedFlags ? decidedFlags[u] !== 0 : chosenIdx[u] !== -1) continue;
        const prevCnt = domainCounts[u];
        if (prevCnt <= 0) continue;
        const uW = wordsPerVar[u];
        const compU = compatRow[u];
        let remainingCnt = 0;
        for (let w = 0; w < uW; w++) {
          const kept = avail[u][w] & compU[w];
          if (kept !== 0) remainingCnt += popcount32(kept);
        }
        const eliminated = prevCnt - remainingCnt;
        if (eliminated > 0) {
          const prioFactor = orderedVars[u].priorityWeight / 1_000_000;
          lcvLoss += eliminated * prioFactor;
          if (remainingCnt === 0) {
            lcvLoss += 600 * prioFactor;
          } else if (remainingCnt === 1) {
            lcvLoss += 22 * prioFactor;
          } else if (remainingCnt === 2) {
            lcvLoss += 6 * prioFactor;
          }
        }
      }

      // Partial schedule fit: reward overlapping existing active days, low penalty, streak & lunch protection
      let fitCost = opt.blockedPenalty + opt.lecturerPenalty;
      const needLunchOrConsec = ctx.maxConsecutiveMinutes > 0 || Boolean(ctx.lunchBreak?.enabled);
      for (const m of opt.meetings) {
        const bit = 1 << m.day;
        if ((freeDayMask & bit) !== 0 && ctx.strategies.includes('free_day')) {
          fitCost += 800;
        }
        const parity = normalizeWeekParity(m.frequency);
        const alreadyOnDay =
          (parity !== 'odd' && (activeBoundState.evenMask & bit) !== 0) ||
          (parity !== 'even' && (activeBoundState.oddMask & bit) !== 0);
        if (!alreadyOnDay) {
          fitCost += ctx.strategies.includes('min_days') ? 160 : 40;
        }
        if (ctx.morningThresholdMin !== null && m.startMin < ctx.morningThresholdMin) {
          fitCost += (ctx.morningThresholdMin - m.startMin) * 1.5;
        }
        if (ctx.eveningThresholdMin !== null && m.endMin > ctx.eveningThresholdMin) {
          fitCost += (m.endMin - ctx.eveningThresholdMin) * 1.5;
        }
      }

      if (needLunchOrConsec) {
        const touchedDays = new Set<DayIndex>(opt.meetings.map((m) => m.day));
        for (const day of touchedDays) {
          const dayBlocks: ScheduledBlock[] = [];
          for (const m of opt.meetings) {
            if (m.day === day) {
              dayBlocks.push({
                courseId: orderedVars[pickVar].courseId,
                courseName: orderedVars[pickVar].courseName,
                unitKey: orderedVars[pickVar].unitKey,
                classType: orderedVars[pickVar].classType,
                groupNumber: opt.groupNumber,
                day: m.day,
                startMin: m.startMin,
                endMin: m.endMin,
                building: m.building,
                frequency: m.frequency,
                colorIndex: orderedVars[pickVar].colorIndex,
              });
            }
          }
          for (let j = 0; j < n; j++) {
            if (j === pickVar || chosenIdx[j] < 0) continue;
            const oOpt = orderedVars[j].options[chosenIdx[j]];
            for (const om of oOpt.meetings) {
              if (om.day === day) {
                dayBlocks.push({
                  courseId: orderedVars[j].courseId,
                  courseName: orderedVars[j].courseName,
                  unitKey: orderedVars[j].unitKey,
                  classType: orderedVars[j].classType,
                  groupNumber: oOpt.groupNumber,
                  day: om.day,
                  startMin: om.startMin,
                  endMin: om.endMin,
                  building: om.building,
                  frequency: om.frequency,
                  colorIndex: orderedVars[j].colorIndex,
                });
              }
            }
          }
          if (dayBlocks.length > 0) {
            dayBlocks.sort((a, b) => a.startMin - b.startMin);
            if (ctx.maxConsecutiveMinutes > 0) {
              let sStart = dayBlocks[0].startMin;
              let sEnd = dayBlocks[0].endMin;
              let maxS = sEnd - sStart;
              for (let k = 1; k < dayBlocks.length; k++) {
                const rawGap = Math.max(0, dayBlocks[k].startMin - dayBlocks[k - 1].endMin);
                const rest = Math.max(0, rawGap - getTransitionTravelMinutes(dayBlocks[k - 1], dayBlocks[k], ctx));
                if (rest < 30) {
                  sEnd = Math.max(sEnd, dayBlocks[k].endMin);
                } else {
                  sStart = dayBlocks[k].startMin;
                  sEnd = dayBlocks[k].endMin;
                }
                if (sEnd - sStart > maxS) maxS = sEnd - sStart;
              }
              if (maxS > ctx.maxConsecutiveMinutes) {
                fitCost += (maxS - ctx.maxConsecutiveMinutes) * 3.5 + 180;
              }
            }
            if (ctx.lunchBreak?.enabled) {
              const fs = dayBlocks[0].startMin;
              const le = dayBlocks[dayBlocks.length - 1].endMin;
              if (
                le - fs >= 240 &&
                fs < ctx.lunchBreak.windowEndMin &&
                le > ctx.lunchBreak.windowStartMin &&
                !checkDayLunchSatisfied(dayBlocks, ctx.lunchBreak, ctx, true)
              ) {
                fitCost += 140;
              }
            }
          }
        }
      }

      return { oi, rank: fitCost + lcvLoss * 6 };
    });

    scored.sort((a, b) => a.rank - b.rank);
    return scored.map((x) => x.oi);
  };

  function backtrackMrvMac(assignedCount: number) {
    if (
      (nodesVisited & 255) === 0 &&
      (nodesVisited >= nodeLimit || performance.now() > deadline) &&
      eliteMap.size > 0
    ) {
      searchExhausted = false;
      return;
    }

    const { evenPending, oddPending } = computePendingDayMasks();
    const lb = computeAdmissibleLowerBound(
      boundState,
      ctx,
      freeDayMask,
      passOpts.targetSingleStrategy,
      orderedVars,
      chosenIdx,
      evenPending,
      oddPending,
      { avail, wordsPerVar },
      passOpts.customTargetKind
    );

    if (
      passOpts.maxAllowedActiveDays !== undefined &&
      lb.activeDays > passOpts.maxAllowedActiveDays
    ) {
      prunedBranches++;
      return;
    }

    if (
      passOpts.maxAllowedGapMinutes !== undefined &&
      lb.gapMinutes > passOpts.maxAllowedGapMinutes
    ) {
      prunedBranches++;
      return;
    }

    if (isCustomOrSingle) {
      if (
        bestSingleTargetScore < Infinity &&
        lb.weightedScoreLB > bestSingleTargetScore
      ) {
        prunedBranches++;
        return;
      }
    } else if (eliteMap.size >= eliteCap) {
      const couldImproveExtreme =
        lb.activeDays < bestActiveDaysSeen ||
        (ctx.strategies.includes('late_start') &&
          (ctx.morningThresholdMin !== null ? lb.earlyMorning : lb.lateStartExcess) <
            bestEarlyMorningSeen) ||
        (ctx.strategies.includes('early_end') &&
          (ctx.eveningThresholdMin !== null ? lb.lateEvening : lb.earlyEndExcess) <
            bestLateEveningSeen) ||
        (ctx.strategies.includes('free_day') &&
          freeDayMask !== 0 &&
          lb.freeDayViolations < bestFreeDayViolSeen);

      if (!couldImproveExtreme && lb.weightedScoreLB > worstEliteScore * 1.25) {
        prunedBranches++;
        return;
      }
    }

    if (assignedCount === n) {
      const cand = buildBlocksForSelection(orderedVars, chosenIdx, pinnedGroups, ctx);
      if (
        passOpts.maxAllowedGapMinutes !== undefined &&
        cand.metrics.gapMinutes > passOpts.maxAllowedGapMinutes
      ) {
        return;
      }
      updateElitePool(cand);
      return;
    }

    // Dynamic MRV variable choice
    let pickVar = -1;
    let minDom = Infinity;
    let bestPrio = -1;
    let bestDeg = -1;
    for (let i = 0; i < n; i++) {
      if (chosenIdx[i] !== -1) continue;
      const d = domainCounts[i];
      if (d === 0) return;
      if (
        d < minDom ||
        (d === minDom &&
          (orderedVars[i].priorityWeight > bestPrio ||
            (orderedVars[i].priorityWeight === bestPrio && conflictCounts[i] > bestDeg)))
      ) {
        minDom = d;
        bestPrio = orderedVars[i].priorityWeight;
        bestDeg = conflictCounts[i];
        pickVar = i;
      }
    }
    if (pickVar === -1) return;

    const v = orderedVars[pickVar];
    const orderedOpts = orderCandidateOptions(pickVar);
    for (const oi of orderedOpts) {
      nodesVisited++;

      const trailMark = trailStack.length;
      chosenIdx[pickVar] = oi;
      const macOk = propagateMacBitset(pickVar, oi);

      if (macOk) {
        const snap = pushOptionToBound(boundState, v.options[oi]);
        backtrackMrvMac(assignedCount + 1);
        popOptionFromBound(boundState, snap);
      } else {
        prunedBranches++;
      }

      chosenIdx[pickVar] = -1;
      restoreTrailTo(trailMark);

      if (!searchExhausted) break;
    }
  }

  let ac3Possible = runAc3Bitset(engine, avail);
  refreshDomainCounts();

  // Pre-search exact option dominance pruning for isolated-day non-interacting options
  if (ac3Possible) {
    let anyDomPruned = false;
    const varDayReachEven = new Int32Array(n);
    const varDayReachOdd = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      let em = 0;
      let om = 0;
      for (let oi = 0; oi < orderedVars[i].options.length; oi++) {
        if (!isOptAvail(avail[i], oi)) continue;
        em |= orderedVars[i].options[oi].evenDayMask;
        om |= orderedVars[i].options[oi].oddDayMask;
      }
      varDayReachEven[i] = em;
      varDayReachOdd[i] = om;
    }

    const optStandaloneMetrics = (v: DecisionVariable, opt: CompressedOption) => {
      const dummy: ScheduledBlock[] = opt.meetings.map((m) => ({
        courseId: v.courseId,
        courseName: v.courseName,
        unitKey: v.unitKey,
        classType: v.classType,
        groupNumber: opt.groupNumber,
        day: m.day,
        startMin: m.startMin,
        endMin: m.endMin,
        building: m.building,
        frequency: m.frequency,
        colorIndex: v.colorIndex,
      }));
      const st = computeParityAwareStats(dummy, ctx);
      const sf = computeCommuteShortfalls(dummy, ctx);
      return {
        bp: opt.blockedPenalty,
        lp: opt.lecturerPenalty,
        days: st.activeDays,
        gap: st.gapMinutes,
        gapF: st.gapFatigue,
        com: st.commuteMinutes,
        early: st.earlyMorningPenalty,
        lateS: st.lateStartExcess,
        lateE: st.lateEveningPenalty,
        earlyE: st.earlyEndExcess,
        freeV: st.freeDayViolations,
        freeM: st.freeDayMinutes,
        span: st.totalSpanMinutes,
        consec: st.maxConsecutiveMinutes,
        lunchM: Math.max(0, st.lunchChecked - st.lunchSatisfied),
        sfC: sf.length,
        sfM: sf.reduce((s, x) => s + x.deficitMinutes, 0),
        tight: st.tightTransferPenalty,
      };
    };

    for (let i = 0; i < n; i++) {
      if (domainCounts[i] <= 1) continue;
      let otherEvenMask = 0;
      let otherOddMask = 0;
      for (let j = 0; j < n; j++) {
        if (i === j) continue;
        otherEvenMask |= varDayReachEven[j];
        otherOddMask |= varDayReachOdd[j];
      }

      const opts = orderedVars[i].options;
      const isolatedStats = new Map<number, ReturnType<typeof optStandaloneMetrics>>();
      for (let oi = 0; oi < opts.length; oi++) {
        if (!isOptAvail(avail[i], oi)) continue;
        const opt = opts[oi];
        if ((opt.evenDayMask & otherEvenMask) === 0 && (opt.oddDayMask & otherOddMask) === 0) {
          isolatedStats.set(oi, optStandaloneMetrics(orderedVars[i], opt));
        }
      }
      if (isolatedStats.size <= 1) continue;

      const surv = Array.from(isolatedStats.keys());
      for (const oa of surv) {
        if (!isOptAvail(avail[i], oa)) continue;
        const ma = isolatedStats.get(oa)!;
        for (const ob of surv) {
          if (oa === ob || !isOptAvail(avail[i], ob)) continue;
          const mb = isolatedStats.get(ob)!;
          if (
            mb.bp > ma.bp ||
            mb.lp > ma.lp ||
            mb.days > ma.days ||
            mb.gap > ma.gap ||
            mb.gapF > ma.gapF ||
            mb.com > ma.com ||
            mb.early > ma.early ||
            mb.lateS > ma.lateS ||
            mb.lateE > ma.lateE ||
            mb.earlyE > ma.earlyE ||
            mb.freeV > ma.freeV ||
            mb.freeM > ma.freeM ||
            mb.span > ma.span ||
            mb.consec > ma.consec ||
            mb.lunchM > ma.lunchM ||
            mb.sfC > ma.sfC ||
            mb.sfM > ma.sfM ||
            mb.tight > ma.tight
          ) {
            continue;
          }

          let compatSuperset = true;
          for (let j = 0; j < n && compatSuperset; j++) {
            if (i === j) continue;
            const wLen = wordsPerVar[j];
            for (let w = 0; w < wLen; w++) {
              if ((avail[j][w] & compat[i][oa][j][w] & ~compat[i][ob][j][w]) !== 0) {
                compatSuperset = false;
                break;
              }
            }
          }
          if (!compatSuperset) continue;

          // Tie-breaker: if metrics and compat equal, prefer strictly smaller index ob < oa
          const identicalCompat =
            mb.bp === ma.bp &&
            mb.lp === ma.lp &&
            mb.days === ma.days &&
            mb.gap === ma.gap &&
            mb.com === ma.com &&
            mb.early === ma.early &&
            mb.lateE === ma.lateE &&
            mb.freeV === ma.freeV &&
            mb.span === ma.span;
          if (!identicalCompat || ob < oa) {
            avail[i][oa >>> 5] &= ~(1 << (oa & 31));
            anyDomPruned = true;
            break;
          }
        }
      }
    }

    if (anyDomPruned) {
      ac3Possible = runAc3Bitset(engine, avail);
      refreshDomainCounts();
    }
  }

  if (ac3Possible) {
    backtrackMrvMac(0);
  }

  let isPartialFallback = false;

  // Upgraded Collision Fallback: Dynamic MRV + Forward Checking + Eager Utility Upper Bound + Score Pruning
  if (
    eliteMap.size === 0 &&
    (passOpts.partialMinUtility !== undefined ||
      (!isCustomOrSingle &&
        passOpts.maxAllowedActiveDays === undefined &&
        passOpts.maxAllowedGapMinutes === undefined))
  ) {
    isPartialFallback = true;
    searchExhausted = true;
    avail = initDomainWords(orderedVars, wordsPerVar);
    refreshDomainCounts();

    let bestUtility = passOpts.partialMinUtility ?? 0;
    let bestScoreAtBestUtility = Infinity;
    let partialBestActiveDays = Infinity;
    let partialBestFreeViol = Infinity;
    let partialBestEarly = Infinity;
    let partialBestLate = Infinity;
    const partialDeadline = performance.now() + timeBudgetMs;
    const PARTIAL_ELITE_CAP = Math.min(1500, eliteCap);
    let worstPartialScore = Infinity;
    const partialDecided = new Uint8Array(n); // 0 = undecided, 1 = assigned or intentionally omitted
    trailStack.length = 0;

    const resetPartialExtremes = () => {
      bestScoreAtBestUtility = Infinity;
      partialBestActiveDays = Infinity;
      partialBestFreeViol = Infinity;
      partialBestEarly = Infinity;
      partialBestLate = Infinity;
    };

    const partialObjScore = (cand: RawCandidate): number =>
      isCustomOrSingle ? singleGoalScore(cand) : cand.metrics.score;

    const updatePartialPool = (cand: RawCandidate) => {
      totalValidExplored++;
      if (!isCustomOrSingle) {
        updateParetoBuffer(cand);
      }

      if (cand.metrics.activeDays < partialBestActiveDays) {
        partialBestActiveDays = cand.metrics.activeDays;
      }
      if (ctx.strategies.includes('late_start')) {
        const refStart = ctx.morningThresholdMin ?? 12 * 60;
        const em = Math.max(0, refStart - cand.metrics.earliestStartMin);
        if (em < partialBestEarly) partialBestEarly = em;
      }
      if (ctx.strategies.includes('early_end')) {
        const refEnd = ctx.eveningThresholdMin ?? 15 * 60;
        const le = Math.max(0, cand.metrics.latestEndMin - refEnd);
        if (le < partialBestLate) partialBestLate = le;
      }
      if (ctx.strategies.includes('free_day') && freeDayMask !== 0) {
        const occ = new Set(
          cand.blocks.filter((b) => (freeDayMask & (1 << b.day)) !== 0).map((b) => b.day)
        ).size;
        if (occ < partialBestFreeViol) partialBestFreeViol = occ;
      }

      const cScore = partialObjScore(cand);
      const sig = candidateTimeSignature(cand, keys);
      const existing = eliteMap.get(sig);
      if (existing) {
        if (cScore < partialObjScore(existing)) {
          eliteMap.set(sig, cand);
        }
        return;
      }
      if (eliteMap.size < PARTIAL_ELITE_CAP) {
        eliteMap.set(sig, cand);
        if (eliteMap.size === PARTIAL_ELITE_CAP) {
          let maxS = -Infinity;
          for (const c of eliteMap.values()) {
            const cs = partialObjScore(c);
            if (cs > maxS) maxS = cs;
          }
          worstPartialScore = maxS;
        }
        return;
      }
      if (cScore < worstPartialScore) {
        let worstKey = '';
        let maxS = -Infinity;
        for (const [k, c] of eliteMap.entries()) {
          const cs = partialObjScore(c);
          if (cs > maxS) {
            maxS = cs;
            worstKey = k;
          }
        }
        if (worstKey) eliteMap.delete(worstKey);
        eliteMap.set(sig, cand);
        let nextMax = -Infinity;
        for (const c of eliteMap.values()) {
          const cs = partialObjScore(c);
          if (cs > nextMax) nextMax = cs;
        }
        worstPartialScore = nextMax;
      }
    };

    const partialBoundState = createPartialBoundState();

    // Conflict-graph connected-component pre-solver:
    // Isolates conflict-free components (skipping pointless omit branches there)
    // and computes exact per-component max utility to tighten global pruning immediately.
    const canFitAllByVar = new Uint8Array(n);
    const compVisited = new Uint8Array(n);
    const components: number[][] = [];
    for (let start = 0; start < n; start++) {
      if (compVisited[start]) continue;
      const comp: number[] = [];
      const stack = [start];
      compVisited[start] = 1;
      while (stack.length > 0) {
        const u = stack.pop()!;
        comp.push(u);
        for (let v = 0; v < n; v++) {
          if (compVisited[v] || u === v) continue;
          let hasEdge = false;
          for (let ou = 0; ou < orderedVars[u].options.length && !hasEdge; ou++) {
            for (let ov = 0; ov < orderedVars[v].options.length; ov++) {
              if (!isPairCompatibleBit(compat, u, ou, v, ov)) {
                hasEdge = true;
                break;
              }
            }
          }
          if (hasEdge) {
            compVisited[v] = 1;
            stack.push(v);
          }
        }
      }
      components.push(comp);
    }

    const compBestSolutions: number[][][] = [];
    const compFullFitFlags: boolean[] = [];

    for (const comp of components) {
      const m = comp.length;
      if (m === 1) {
        const vi = comp[0];
        canFitAllByVar[vi] = 1;
        compFullFitFlags.push(true);
        const topOpts = orderedVars[vi].options
          .slice(0, Math.min(8, orderedVars[vi].options.length))
          .map((_, oi) => [oi]);
        compBestSolutions.push(topOpts);
        continue;
      }

      let compMaxUtil = 0;
      let compExhausted = true;
      let compSols: number[][] = [];
      const compAssign = new Array<number>(m).fill(-1);
      const compDone = new Uint8Array(m);
      const compDeadline = performance.now() + 15_000;
      let compNodes = 0;

      const fullSum = comp.reduce((acc, vi) => acc + orderedVars[vi].priorityWeight, 0);
      // Component-internal conflict dominance pruning: exact for utility maximization
      const compDomains: number[][] = comp.map((vi, p) => {
        const vOpts = orderedVars[vi].options;
        const kept: number[] = [];
        for (let oa = 0; oa < vOpts.length; oa++) {
          let dominated = false;
          const penA = vOpts[oa].blockedPenalty + vOpts[oa].lecturerPenalty;
          for (let ob = 0; ob < vOpts.length; ob++) {
            if (oa === ob) continue;
            let obSuperset = true;
            let sameCompat = true;
            for (let q = 0; q < m; q++) {
              if (q === p) continue;
              const u = comp[q];
              const wLen = wordsPerVar[u];
              for (let w = 0; w < wLen; w++) {
                const ca = compat[vi][oa][u][w];
                const cb = compat[vi][ob][u][w];
                if ((ca & ~cb) !== 0) {
                  obSuperset = false;
                  break;
                }
                if (ca !== cb) sameCompat = false;
              }
              if (!obSuperset) break;
            }
            if (!obSuperset) continue;
            if (!sameCompat) {
              dominated = true;
              break;
            }
            const penB = vOpts[ob].blockedPenalty + vOpts[ob].lecturerPenalty;
            if (penB < penA || (penB === penA && ob < oa)) {
              dominated = true;
              break;
            }
          }
          if (!dominated) kept.push(oa);
        }
        return kept.length > 0 ? kept : vOpts.map((_, oi) => oi);
      });

      const solveComp = (curUtil: number, domains: number[][]) => {
        if ((compNodes & 255) === 0 && (compNodes > 2_000_000 || performance.now() > compDeadline)) {
          compExhausted = false;
          return;
        }
        let remUtil = 0;
        let pickPos = -1;
        let minD = Infinity;
        let bestPrio = -1;
        for (let p = 0; p < m; p++) {
          if (compDone[p]) continue;
          const dl = domains[p].length;
          if (dl > 0) {
            const vi = comp[p];
            remUtil += orderedVars[vi].priorityWeight;
            if (
              orderedVars[vi].priorityWeight > bestPrio ||
              (orderedVars[vi].priorityWeight === bestPrio && dl < minD)
            ) {
              bestPrio = orderedVars[vi].priorityWeight;
              minD = dl;
              pickPos = p;
            }
          }
        }
        if (curUtil + remUtil < compMaxUtil) return;
        if (pickPos === -1) {
          if (curUtil > compMaxUtil) {
            compMaxUtil = curUtil;
            compSols = [[...compAssign]];
          } else if (curUtil === compMaxUtil && compSols.length < 16) {
            compSols.push([...compAssign]);
          }
          return;
        }

        const vi = comp[pickPos];
        compDone[pickPos] = 1;
        for (const oi of domains[pickPos]) {
          compNodes++;
          const nextD = domains.map((d, q) => {
            if (q === pickPos || compDone[q]) return d;
            return d.filter((oj) => isPairCompatibleBit(compat, vi, oi, comp[q], oj));
          });
          compAssign[pickPos] = oi;
          solveComp(curUtil + orderedVars[vi].priorityWeight, nextD);
          if (!compExhausted) break;
        }
        if (compExhausted && compMaxUtil < fullSum) {
          compAssign[pickPos] = -1;
          solveComp(curUtil, domains);
        }
        compDone[pickPos] = 0;
        compAssign[pickPos] = -1;
      };

      solveComp(0, compDomains);
      const isFull = compExhausted && compMaxUtil === fullSum;
      compFullFitFlags.push(isFull);
      if (isFull) {
        for (const vi of comp) canFitAllByVar[vi] = 1;
      }
      compBestSolutions.push(compSols);
    }

    // Seed global eliteMap + bestUtility from cross-component best combinations
    if (compBestSolutions.every((s) => s.length > 0)) {
      const seedCombo = new Array<number>(n).fill(-1);
      const numCombos = Math.min(
        24,
        compBestSolutions.reduce((acc, s) => Math.min(24, acc * s.length), 1)
      );
      for (let cIdx = 0; cIdx < numCombos; cIdx++) {
        let div = cIdx;
        for (let ci = 0; ci < components.length; ci++) {
          const sols = compBestSolutions[ci];
          const pick = sols[div % sols.length];
          div = Math.floor(div / sols.length);
          const comp = components[ci];
          for (let p = 0; p < comp.length; p++) {
            seedCombo[comp[p]] = pick[p];
          }
        }
        const util = candidateTotalUtility(seedCombo, orderedVars);
        const cand = buildBlocksForSelection(orderedVars, seedCombo, pinnedGroups, ctx);
        const passesConstraints =
          (passOpts.maxAllowedActiveDays === undefined ||
            cand.metrics.activeDays <= passOpts.maxAllowedActiveDays) &&
          (passOpts.maxAllowedGapMinutes === undefined ||
            cand.metrics.gapMinutes <= passOpts.maxAllowedGapMinutes);

        if (util > bestUtility && passesConstraints) {
          bestUtility = util;
          resetPartialExtremes();
          eliteMap.clear();
          paretoMap.clear();
          worstPartialScore = Infinity;
        }
        if (util === bestUtility && passesConstraints) {
          const cScore = partialObjScore(cand);
          if (cScore < bestScoreAtBestUtility) {
            bestScoreAtBestUtility = cScore;
          }
          updatePartialPool(cand);
        }
      }
    }

    const extractSingleOption = (vi: number): number => {
      const wLen = wordsPerVar[vi];
      for (let w = 0; w < wLen; w++) {
        const word = avail[vi][w];
        if (word !== 0) {
          return (w << 5) + (31 - Math.clz32(word & -word));
        }
      }
      return -1;
    };

    const varsAllIncompatible = (u: number, v: number): boolean => {
      const wU = wordsPerVar[u];
      const wV = wordsPerVar[v];
      for (let wu = 0; wu < wU; wu++) {
        let wordU = avail[u][wu];
        while (wordU !== 0) {
          const lsb = wordU & -wordU;
          const ou = (wu << 5) + (31 - Math.clz32(lsb));
          wordU ^= lsb;
          const compV = compat[u][ou][v];
          for (let wv = 0; wv < wV; wv++) {
            if ((avail[v][wv] & compV[wv]) !== 0) {
              return false;
            }
          }
        }
      }
      return true;
    };

    const forcedSingleVars = new Int32Array(n);
    const forcedSingleOpts = new Int32Array(n);
    const boundVarUsed = new Uint8Array(n);
    const cliqueMembers = new Int32Array(n);

    function backtrackPartialMrv(currentUtility: number) {
      if (
        (nodesVisited & 255) === 0 &&
        (nodesVisited >= nodeLimit || performance.now() > partialDeadline) &&
        eliteMap.size > 0
      ) {
        searchExhausted = false;
        return;
      }

      // Tighter admissible utility upper bound: undecided vars with >0 compatible options
      // minus vertex-disjoint conflict cliques among 1-opt vars, 1-vs-multi wipeouts, and multi-opt K_{du,dv} cliques
      let rawRemainingPossibleUtil = 0;
      let pickVar = -1;
      let minDom = Infinity;
      let bestPrio = -1;
      let bestDeg = -1;
      let forcedCount = 0;
      const multiUndecided: number[] = [];

      for (let i = 0; i < n; i++) {
        if (partialDecided[i]) continue;
        const d = domainCounts[i];
        if (d > 0) {
          rawRemainingPossibleUtil += orderedVars[i].priorityWeight;
          if (d === 1) {
            forcedSingleVars[forcedCount] = i;
            forcedSingleOpts[forcedCount] = extractSingleOption(i);
            forcedCount++;
          } else {
            multiUndecided.push(i);
          }
          // MRV + highest priorityWeight first
          if (
            orderedVars[i].priorityWeight > bestPrio ||
            (orderedVars[i].priorityWeight === bestPrio &&
              (d < minDom || (d === minDom && conflictCounts[i] > bestDeg)))
          ) {
            bestPrio = orderedVars[i].priorityWeight;
            minDom = d;
            bestDeg = conflictCounts[i];
            pickVar = i;
          }
        }
      }

      let remainingPossibleUtil = rawRemainingPossibleUtil;

      if (currentUtility + remainingPossibleUtil >= bestUtility) {
        boundVarUsed.fill(0);

        if (forcedCount >= 1) {
          // (a) Greedy vertex-disjoint maximal conflict cliques among 1-option undecided variables
          for (let a = 0; a < forcedCount; a++) {
            const va = forcedSingleVars[a];
            const oa = forcedSingleOpts[a];
            if (boundVarUsed[va] || oa < 0) continue;

            let cliqueLen = 1;
            cliqueMembers[0] = a;
            let sumW = orderedVars[va].priorityWeight;
            let maxW = sumW;

            for (let b = a + 1; b < forcedCount; b++) {
              const vb = forcedSingleVars[b];
              const ob = forcedSingleOpts[b];
              if (boundVarUsed[vb] || ob < 0) continue;

              let clashesAllInClique = true;
              for (let c = 0; c < cliqueLen; c++) {
                const mIdx = cliqueMembers[c];
                const vm = forcedSingleVars[mIdx];
                const om = forcedSingleOpts[mIdx];
                if (isPairCompatibleBit(compat, vm, om, vb, ob)) {
                  clashesAllInClique = false;
                  break;
                }
              }
              if (clashesAllInClique) {
                cliqueMembers[cliqueLen++] = b;
                const wb = orderedVars[vb].priorityWeight;
                sumW += wb;
                if (wb > maxW) maxW = wb;
              }
            }

            if (cliqueLen >= 2) {
              for (let c = 0; c < cliqueLen; c++) {
                boundVarUsed[forcedSingleVars[cliqueMembers[c]]] = 1;
              }
              remainingPossibleUtil -= sumW - maxW;
            }
          }

          // (b) Disjoint 1-option vs multi-option full wipeout pairs
          for (let a = 0; a < forcedCount; a++) {
            const va = forcedSingleVars[a];
            const oa = forcedSingleOpts[a];
            if (boundVarUsed[va] || oa < 0) continue;
            const wa = orderedVars[va].priorityWeight;
            const compatRowA = compat[va][oa];

            let bestPartner = -1;
            let bestGain = 0;
            for (let u = 0; u < n; u++) {
              if (partialDecided[u] || boundVarUsed[u] || domainCounts[u] <= 1) continue;
              const gain = Math.min(wa, orderedVars[u].priorityWeight);
              if (gain <= bestGain) continue;

              const compU = compatRowA[u];
              const uW = wordsPerVar[u];
              let hasSupport = false;
              for (let w = 0; w < uW; w++) {
                if ((avail[u][w] & compU[w]) !== 0) {
                  hasSupport = true;
                  break;
                }
              }
              if (!hasSupport) {
                bestPartner = u;
                bestGain = gain;
              }
            }

            if (bestPartner !== -1) {
              boundVarUsed[va] = 1;
              boundVarUsed[bestPartner] = 1;
              remainingPossibleUtil -= bestGain;
            }
          }
        }

        // (c) Vertex-disjoint full bipartite incompatibility cliques (K_{du,dv}) among d >= 2 undecided pairs
        if (multiUndecided.length >= 2 && currentUtility + remainingPossibleUtil >= bestUtility) {
          multiUndecided.sort((a, b) => orderedVars[b].priorityWeight - orderedVars[a].priorityWeight);
          for (let a = 0; a < multiUndecided.length; a++) {
            const va = multiUndecided[a];
            if (boundVarUsed[va]) continue;
            const clique: number[] = [va];
            let sumW = orderedVars[va].priorityWeight;
            let maxW = sumW;

            for (let b = a + 1; b < multiUndecided.length; b++) {
              const vb = multiUndecided[b];
              if (boundVarUsed[vb]) continue;
              let clashesAll = true;
              for (let c = 0; c < clique.length; c++) {
                if (!varsAllIncompatible(clique[c], vb)) {
                  clashesAll = false;
                  break;
                }
              }
              if (clashesAll) {
                clique.push(vb);
                const wb = orderedVars[vb].priorityWeight;
                sumW += wb;
                if (wb > maxW) maxW = wb;
              }
            }

            if (clique.length >= 2) {
              for (const vm of clique) boundVarUsed[vm] = 1;
              remainingPossibleUtil -= sumW - maxW;
            }
          }
        }
      }

      if (currentUtility + remainingPossibleUtil < bestUtility) {
        prunedBranches++;
        return;
      }

      if (pickVar === -1) {
        if (currentUtility === 0 || currentUtility < bestUtility) return;
        const cand = buildBlocksForSelection(orderedVars, chosenIdx, pinnedGroups, ctx);
        if (
          passOpts.maxAllowedActiveDays !== undefined &&
          cand.metrics.activeDays > passOpts.maxAllowedActiveDays
        ) {
          return;
        }
        if (
          passOpts.maxAllowedGapMinutes !== undefined &&
          cand.metrics.gapMinutes > passOpts.maxAllowedGapMinutes
        ) {
          return;
        }
        if (currentUtility > bestUtility) {
          bestUtility = currentUtility;
          resetPartialExtremes();
          eliteMap.clear();
          paretoMap.clear();
          worstPartialScore = Infinity;
        }
        if (currentUtility === bestUtility) {
          const cScore = partialObjScore(cand);
          if (cScore < bestScoreAtBestUtility) {
            bestScoreAtBestUtility = cScore;
          }
          updatePartialPool(cand);
        }
        return;
      }

      const isMandatoryAll = currentUtility + rawRemainingPossibleUtil === bestUtility;
      if (
        passOpts.maxAllowedActiveDays !== undefined ||
        passOpts.maxAllowedGapMinutes !== undefined ||
        (currentUtility + remainingPossibleUtil === bestUtility &&
          ((isCustomOrSingle && bestScoreAtBestUtility < Infinity) ||
            (eliteMap.size >= PARTIAL_ELITE_CAP && worstPartialScore < Infinity)))
      ) {
        const { evenPending, oddPending } = computePendingDayMasks();
        const lb = computeAdmissibleLowerBound(
          partialBoundState,
          ctx,
          freeDayMask,
          passOpts.targetSingleStrategy,
          orderedVars,
          chosenIdx,
          evenPending,
          oddPending,
          isMandatoryAll ? { avail, wordsPerVar } : undefined,
          passOpts.customTargetKind
        );

        if (
          passOpts.maxAllowedActiveDays !== undefined &&
          lb.activeDays > passOpts.maxAllowedActiveDays
        ) {
          prunedBranches++;
          return;
        }
        if (
          isMandatoryAll &&
          passOpts.maxAllowedGapMinutes !== undefined &&
          lb.gapMinutes > passOpts.maxAllowedGapMinutes
        ) {
          prunedBranches++;
          return;
        }

        if (currentUtility + remainingPossibleUtil === bestUtility) {
          if (isCustomOrSingle) {
            if (bestScoreAtBestUtility < Infinity && lb.weightedScoreLB > bestScoreAtBestUtility) {
              prunedBranches++;
              return;
            }
          } else if (eliteMap.size >= PARTIAL_ELITE_CAP && worstPartialScore < Infinity) {
            const couldImproveExtreme =
              lb.activeDays < partialBestActiveDays ||
              (ctx.strategies.includes('late_start') &&
                (ctx.morningThresholdMin !== null ? lb.earlyMorning : lb.lateStartExcess) <
                  partialBestEarly) ||
              (ctx.strategies.includes('early_end') &&
                (ctx.eveningThresholdMin !== null ? lb.lateEvening : lb.earlyEndExcess) <
                  partialBestLate) ||
              (ctx.strategies.includes('free_day') &&
                freeDayMask !== 0 &&
                lb.freeDayViolations < partialBestFreeViol);

            const cutoffMult = ctx.strategies.includes('min_collisions') ? 1.5 : 1.35;
            if (!couldImproveExtreme && lb.weightedScoreLB > worstPartialScore * cutoffMult) {
              prunedBranches++;
              return;
            }
          }
        }
      }

      const v = orderedVars[pickVar];
      partialDecided[pickVar] = 1;

      const optsOrder = orderCandidateOptions(pickVar, partialDecided, partialBoundState);
      for (const oi of optsOrder) {
        nodesVisited++;
        const trailMark = trailStack.length;
        const sourceCompat = compat[pickVar][oi];

        for (let u = 0; u < n; u++) {
          if (partialDecided[u] || u === pickVar) continue;
          const wLen = wordsPerVar[u];
          const compU = sourceCompat[u];
          let changed = false;
          for (let w = 0; w < wLen; w++) {
            if (recordAndMaskWord(u, w, avail[u][w] & compU[w])) {
              changed = true;
            }
          }
          if (changed) {
            domainCounts[u] = countDomainBits(avail[u]);
          }
        }

        chosenIdx[pickVar] = oi;
        const snap = pushOptionToBound(partialBoundState, v.options[oi]);
        backtrackPartialMrv(currentUtility + v.priorityWeight);
        popOptionFromBound(partialBoundState, snap);
        chosenIdx[pickVar] = -1;
        restoreTrailTo(trailMark);

        if (!searchExhausted) break;
      }

      // Variables inside conflict-free / 100%-satisfiable components never need to be omitted
      if (searchExhausted && !canFitAllByVar[pickVar]) {
        chosenIdx[pickVar] = -1;
        backtrackPartialMrv(currentUtility);
      }

      partialDecided[pickVar] = 0;
    }

    backtrackPartialMrv(0);
  }

  // Merge live Pareto buffer with eliteMap so extreme non-dominated solutions are never lost
  const mergedMap = new Map<string, RawCandidate>(eliteMap);
  for (const [sig, entry] of paretoMap.entries()) {
    const existing = mergedMap.get(sig);
    if (!existing || entry.cand.metrics.score < existing.metrics.score) {
      mergedMap.set(sig, entry.cand);
    }
  }
  const mergedSeeds = Array.from(mergedMap.values());

  const activeEliteCap = isPartialFallback ? Math.min(1500, eliteCap) : eliteCap;
  const provablyExhaustedWithoutTruncation =
    searchExhausted && (isCustomOrSingle || eliteMap.size < activeEliteCap);

  if (passOpts.skipLocalSearch || mergedSeeds.length === 0 || provablyExhaustedWithoutTruncation) {
    return {
      polished: mergedSeeds,
      orderedVars,
      nodesVisited,
      prunedBranches,
      validFound: totalValidExplored,
      isPartialFallback,
      searchExhausted,
      localSearchImprovements: 0,
    };
  }

  const lsBudget = passOpts.localSearchBudgetMs ?? LOCAL_SEARCH_BUDGET_MS;
  const { polished, improvements } = polishCandidatesWithLocalSearch(
    mergedSeeds,
    orderedVars,
    engine,
    pinnedGroups,
    ctx,
    isPartialFallback,
    performance.now() + lsBudget,
    isCustomOrSingle
      ? singleGoalScore
      : passOpts.maxAllowedGapMinutes !== undefined
      ? (c) =>
          (c.metrics.gapMinutes > passOpts.maxAllowedGapMinutes!
            ? (c.metrics.gapMinutes - passOpts.maxAllowedGapMinutes!) * 100_000
            : 0) + c.metrics.score
      : undefined,
    passOpts.maxAllowedActiveDays
  );

  return {
    polished,
    orderedVars,
    nodesVisited,
    prunedBranches,
    validFound: totalValidExplored,
    isPartialFallback,
    searchExhausted,
    localSearchImprovements: improvements,
  };
}

// =========================================================================
// Public Entry Point: Multi-Pass Optimizer
// =========================================================================

interface SoftOverlapEntry {
  cand: RawCandidate;
  overlaps: TimeOverlapCollision[];
  overlapOnlyCost: number;
  cost: number;
  sig: string;
}

function solveMinimalSoftOverlap(
  ovVars: DecisionVariable[],
  seedCandidates: RawCandidate[],
  pinnedGroups: Record<string, number>,
  priorityCoursesSet: Set<string>,
  ctx: EvalContext,
  budgetMs = 180_000,
  nodeLimit = 15_000_000
): {
  overlapAltByCandIdx: Map<number, { cand: RawCandidate; overlaps: TimeOverlapCollision[] }>;
  softPool: SoftOverlapEntry[];
  improvements: number;
  nodesVisited: number;
} {
  const overlapAltByCandIdx = new Map<
    number,
    { cand: RawCandidate; overlaps: TimeOverlapCollision[] }
  >();
  if (ovVars.length === 0 || seedCandidates.length === 0) {
    return { overlapAltByCandIdx, softPool: [], improvements: 0, nodesVisited: 0 };
  }

  const ovN = ovVars.length;
  const ovKeys = ovVars.map((v) => v.varKey);
  const prioByCourseName = new Map<string, boolean>();
  const prioFlags = new Uint8Array(ovN);
  for (let i = 0; i < ovN; i++) {
    if (priorityCoursesSet.has(ovVars[i].courseId)) {
      prioFlags[i] = 1;
      prioByCourseName.set(ovVars[i].courseName, true);
    }
  }

  const computeMeetingPairOverlapCost = (
    mA: TimeMeeting,
    mB: TimeMeeting,
    isLec: boolean,
    hasPrio: boolean
  ): number => {
    if (mA.day !== mB.day) return 0;
    const dateInfo = computeMeetingDateOverlapInfo(mA, mB);
    if (!dateInfo.overlaps) return 0;
    if (!(mA.startMin < mB.endMin && mB.startMin < mA.endMin)) return 0;

    const typeFactor = isLec ? 0.65 : 1.85;
    const prioFactor = hasPrio ? 1.55 : 1.0;
    const ovStart = Math.max(mA.startMin, mB.startMin);
    const ovEnd = Math.min(mA.endMin, mB.endMin);
    const ovMin = ovEnd - ovStart;
    const minLen = Math.max(1, Math.min(mA.endMin - mA.startMin, mB.endMin - mA.startMin));
    const touchesEdge =
      ovStart === mA.startMin ||
      ovStart === mB.startMin ||
      ovEnd === mA.endMin ||
      ovEnd === mB.endMin;
    const notNested =
      !(mA.startMin >= mB.startMin && mA.endMin <= mB.endMin) &&
      !(mB.startMin >= mA.startMin && mB.endMin <= mA.endMin);
    const isEdge = touchesEdge && notNested && ovMin <= minLen * 0.45;
    const edgeFactor = isEdge ? 0.78 : 1.35;

    let commuteExtra = 0;
    if (ctx.useTravelTimes) {
      const bA = normalizeBuildingName(mA.building);
      const bB = normalizeBuildingName(mB.building);
      if (bA && bB && bA !== bB) {
        commuteExtra = Math.max(
          getTransitionTravelMinutes(mA, mB, ctx),
          getTransitionTravelMinutes(mB, mA, ctx)
        );
      }
    }

    return (
      dateInfo.ratio *
      (100_000 +
        (!isLec ? 12_000 : 0) +
        (hasPrio ? 8_000 : 0) +
        ovMin * typeFactor * prioFactor * edgeFactor * 400 +
        commuteExtra * 260)
    );
  };

  const evalSoftOverlap = (
    cand: RawCandidate
  ): { overlaps: TimeOverlapCollision[]; overlapOnlyCost: number; cost: number } => {
    const overlaps = computeTimeOverlapCollisions(cand.blocks, ctx);
    let weightedCost = 0;
    for (const ov of overlaps) {
      const dateRatio = ov.dateRatio ?? 1;
      const typeFactor = ov.isLectureInvolved ? 0.65 : 1.85;
      const hasPrio =
        prioByCourseName.get(ov.firstCourseName) || prioByCourseName.get(ov.secondCourseName);
      const prioFactor = hasPrio ? 1.55 : 1.0;
      const edgeFactor = ov.isEdgeOverlap ? 0.78 : 1.35;
      const commuteExtra = ov.commuteExtraMinutes ?? 0;
      weightedCost +=
        dateRatio *
        (100_000 +
          (!ov.isLectureInvolved ? 12_000 : 0) +
          (hasPrio ? 8_000 : 0) +
          ov.overlapMinutes * typeFactor * prioFactor * edgeFactor * 400 +
          commuteExtra * 260);
    }
    const overlapOnlyCost = cand.omittedUnits.length * 10_000_000 + weightedCost;
    const cost =
      overlapOnlyCost +
      cand.metrics.commuteShortfallCount * 1500 +
      cand.metrics.commuteShortfallMinutes * 45 +
      cand.metrics.score * 0.02;
    return { overlaps, overlapOnlyCost, cost };
  };

  // Per-seed archetype profile so secondary variants (.2) stay faithful to their parent archetype when overlaps tie
  const minSeedDays = Math.min(...seedCandidates.map((c) => c.metrics.activeDays));
  const minSeedGap = Math.min(...seedCandidates.map((c) => c.metrics.gapMinutes));
  const maxSeedStart = Math.max(...seedCandidates.map((c) => c.metrics.earliestStartMin));
  const minSeedEnd = Math.min(...seedCandidates.map((c) => c.metrics.latestEndMin));
  const minSeedCommute = Math.min(...seedCandidates.map((c) => c.metrics.commuteMinutes));

  const seedArchetypes = seedCandidates.map((c) => {
    let occMask = 0;
    for (const b of c.blocks) {
      if (b.day >= 0 && b.day <= 4) occMask |= 1 << b.day;
    }
    const freeWeekdaysMask = 0b11111 & ~occMask;
    return {
      freeWeekdaysMask,
      isMinDays:
        c.metrics.activeDays === minSeedDays &&
        seedCandidates.some((other) => other.metrics.activeDays > minSeedDays),
      isMinGap:
        c.metrics.gapMinutes <= minSeedGap + 15 &&
        seedCandidates.some((other) => other.metrics.gapMinutes >= minSeedGap + 30),
      isLateStart:
        c.metrics.earliestStartMin >= maxSeedStart - 15 &&
        seedCandidates.some((other) => other.metrics.earliestStartMin <= maxSeedStart - 45),
      isEarlyEnd:
        c.metrics.latestEndMin <= minSeedEnd + 15 &&
        seedCandidates.some((other) => other.metrics.latestEndMin >= minSeedEnd + 45),
      isMinCommute:
        ctx.useTravelTimes &&
        c.metrics.commuteMinutes <= minSeedCommute + 5 &&
        seedCandidates.some((other) => other.metrics.commuteMinutes >= minSeedCommute + 15),
      targetActiveDays: c.metrics.activeDays,
      targetGapMinutes: c.metrics.gapMinutes,
      targetEarliestStartMin: c.metrics.earliestStartMin,
      targetLatestEndMin: c.metrics.latestEndMin,
      targetCommuteMinutes: c.metrics.commuteMinutes,
    };
  });

  const archetypePenalty = (cand: RawCandidate, bIdx: number): number => {
    const arch = seedArchetypes[bIdx];
    const scale = bIdx === 0 ? 0.15 : 1.0;
    let pen = 0;
    if (arch.freeWeekdaysMask !== 0) {
      let candOccMask = 0;
      for (const b of cand.blocks) {
        if (b.day >= 0 && b.day <= 4) candOccMask |= 1 << b.day;
      }
      const brokenFree = arch.freeWeekdaysMask & candOccMask;
      if (brokenFree !== 0) {
        for (let d = 0; d < 5; d++) {
          if ((brokenFree & (1 << d)) !== 0) pen += 2_800 * scale;
        }
      }
    }
    if (arch.isMinDays && cand.metrics.activeDays > arch.targetActiveDays) {
      pen += (cand.metrics.activeDays - arch.targetActiveDays) * 1_600 * scale;
    }
    if (arch.isMinGap && cand.metrics.gapMinutes > arch.targetGapMinutes) {
      pen += Math.min(1_500, (cand.metrics.gapMinutes - arch.targetGapMinutes) * 12) * scale;
    }
    if (arch.isLateStart && cand.metrics.earliestStartMin < arch.targetEarliestStartMin) {
      pen +=
        Math.min(1_500, (arch.targetEarliestStartMin - cand.metrics.earliestStartMin) * 12) *
        scale;
    }
    if (arch.isEarlyEnd && cand.metrics.latestEndMin > arch.targetLatestEndMin) {
      pen += Math.min(1_500, (cand.metrics.latestEndMin - arch.targetLatestEndMin) * 12) * scale;
    }
    if (arch.isMinCommute && cand.metrics.commuteMinutes > arch.targetCommuteMinutes) {
      pen +=
        Math.min(1_200, (cand.metrics.commuteMinutes - arch.targetCommuteMinutes) * 15) * scale;
    }
    return pen;
  };

  // Pure additive self + pairwise time-overlap costs (no non-adjacent travel inflation)
  const selfSoftCost: Float64Array[] = ovVars.map((v, i) => {
    const isLec = isLectureClassType(v.classType);
    const hasPrio = prioFlags[i] === 1;
    const arr = new Float64Array(v.options.length);
    for (let oi = 0; oi < v.options.length; oi++) {
      const opt = v.options[oi];
      let selfOv = opt.blockedPenalty * 0.1 + opt.lecturerPenalty * 0.5;
      for (let a = 0; a < opt.meetings.length; a++) {
        for (let b = a + 1; b < opt.meetings.length; b++) {
          selfOv += computeMeetingPairOverlapCost(opt.meetings[a], opt.meetings[b], isLec, hasPrio);
        }
      }
      arr[oi] = selfOv;
    }
    return arr;
  });

  const pairSoftMatrices: Array<Array<Float64Array | null>> = Array.from({ length: ovN }, () =>
    new Array<Float64Array | null>(ovN).fill(null)
  );
  const nonZeroSoftPairs: Array<{ u: number; v: number; minCost: number }> = [];

  for (let i = 0; i < ovN; i++) {
    const optsA = ovVars[i].options;
    const isLecA = isLectureClassType(ovVars[i].classType);
    for (let j = i + 1; j < ovN; j++) {
      const optsB = ovVars[j].options;
      const isLecB = isLectureClassType(ovVars[j].classType);
      const isLec = isLecA || isLecB;
      const hasPrio = prioFlags[i] === 1 || prioFlags[j] === 1;

      let anyNonZero = false;
      let minPairCost = Infinity;
      const mat = new Float64Array(optsA.length * optsB.length);
      for (let oi = 0; oi < optsA.length; oi++) {
        const mListA = optsA[oi].meetings;
        for (let oj = 0; oj < optsB.length; oj++) {
          const mListB = optsB[oj].meetings;
          let pairVal = 0;
          for (let aIdx = 0; aIdx < mListA.length; aIdx++) {
            for (let bIdx = 0; bIdx < mListB.length; bIdx++) {
              pairVal += computeMeetingPairOverlapCost(
                mListA[aIdx],
                mListB[bIdx],
                isLec,
                hasPrio
              );
            }
          }
          if (pairVal > 0) {
            anyNonZero = true;
            mat[oi * optsB.length + oj] = pairVal;
          }
          if (pairVal < minPairCost) minPairCost = pairVal;
        }
      }
      if (anyNonZero) {
        pairSoftMatrices[i][j] = mat;
        nonZeroSoftPairs.push({ u: i, v: j, minCost: minPairCost === Infinity ? 0 : minPairCost });
      }
    }
  }

  const getSoftPairCost = (i: number, oi: number, j: number, oj: number): number => {
    if (i < j) {
      const mat = pairSoftMatrices[i][j];
      return mat ? mat[oi * ovVars[j].options.length + oj] : 0;
    }
    const mat = pairSoftMatrices[j][i];
    return mat ? mat[oj * ovVars[i].options.length + oi] : 0;
  };

  const computeAssignPairCost = (assign: number[]): number => {
    let s = 0;
    for (let i = 0; i < ovN; i++) {
      if (assign[i] < 0) return Infinity;
      s += selfSoftCost[i][assign[i]];
      for (let j = i + 1; j < ovN; j++) {
        if (assign[j] < 0) return Infinity;
        s += getSoftPairCost(i, assign[i], j, assign[j]);
      }
    }
    return s;
  };

  const mapSeedToOvIndices = (seedCand: RawCandidate): number[] =>
    ovVars.map((v) => {
      const gNum = seedCand.selections[v.varKey];
      if (gNum === undefined) return -1;
      return v.options.findIndex(
        (o) => o.groupNumber === gNum || o.equivalentGroupNumbers.includes(gNum)
      );
    });

  const softPool: SoftOverlapEntry[] = [];
  const softPoolBySig = new Map<string, SoftOverlapEntry>();
  const recordSoftCandidate = (
    cand: RawCandidate,
    ev: { overlaps: TimeOverlapCollision[]; overlapOnlyCost: number; cost: number }
  ) => {
    const sig = candidateTimeSignature(cand, ovKeys);
    const prev = softPoolBySig.get(sig);
    if (!prev || ev.cost < prev.cost) {
      softPoolBySig.set(sig, {
        cand,
        overlaps: ev.overlaps,
        overlapOnlyCost: ev.overlapOnlyCost,
        cost: ev.cost,
        sig,
      });
    }
  };

  let bestBnbPairCostUB = Infinity;
  let improvements = 0;
  const softDeadline = performance.now() + budgetMs;

  // Step 1: Greedy + 1-opt/2-opt warm-start per seedCandidate (plus archetype-preserving secondary warm-start)
  const seedIndicesList = seedCandidates.map(mapSeedToOvIndices);
  seedCandidates.forEach((baseCand, bIdx) => {
    const cur = [...seedIndicesList[bIdx]];
    if (cur.every((x) => x >= 0) || performance.now() > softDeadline) return;

    const omittedOrder: number[] = [];
    for (let i = 0; i < ovN; i++) {
      if (cur[i] < 0) omittedOrder.push(i);
    }
    omittedOrder.sort((a, b) => ovVars[a].options.length - ovVars[b].options.length);
    for (const oiVar of omittedOrder) {
      let bestOi = 0;
      let bestCost = Infinity;
      for (let oi = 0; oi < ovVars[oiVar].options.length; oi++) {
        cur[oiVar] = oi;
        const trialCand = buildBlocksForSelection(ovVars, cur, pinnedGroups, ctx);
        const { cost } = evalSoftOverlap(trialCand);
        if (cost < bestCost) {
          bestCost = cost;
          bestOi = oi;
        }
      }
      cur[oiVar] = bestOi;
    }

    let bestCand = buildBlocksForSelection(ovVars, cur, pinnedGroups, ctx);
    let bestEval = evalSoftOverlap(bestCand);

    let softImproved = true;
    let softPasses = 0;
    while (softImproved && softPasses < 10 && performance.now() <= softDeadline) {
      softImproved = false;
      softPasses++;
      for (let i = 0; i < ovN; i++) {
        if (ovVars[i].options.length <= 1) continue;
        const orig = cur[i];
        for (let oi = 0; oi < ovVars[i].options.length; oi++) {
          if (oi === orig) continue;
          cur[i] = oi;
          const c = buildBlocksForSelection(ovVars, cur, pinnedGroups, ctx);
          const ev = evalSoftOverlap(c);
          if (ev.cost < bestEval.cost) {
            bestCand = c;
            bestEval = ev;
            softImproved = true;
            improvements++;
          } else {
            cur[i] = orig;
          }
        }
      }
    }

    if (bestEval.overlaps.length > 0 && performance.now() <= softDeadline) {
      const overlapDays = new Set(bestEval.overlaps.map((o) => o.day));
      const activeVars: number[] = [];
      for (let i = 0; i < ovN; i++) {
        if (ovVars[i].options.length <= 1) continue;
        const opt = ovVars[i].options[cur[i]];
        if (opt && opt.meetings.some((m) => overlapDays.has(m.day))) {
          activeVars.push(i);
        }
      }
      for (let a = 0; a < activeVars.length; a++) {
        const i = activeVars[a];
        for (let b = a + 1; b < activeVars.length; b++) {
          const j = activeVars[b];
          if (performance.now() > softDeadline) break;
          const origI = cur[i];
          const origJ = cur[j];
          for (let oi = 0; oi < ovVars[i].options.length; oi++) {
            for (let oj = 0; oj < ovVars[j].options.length; oj++) {
              if (oi === origI && oj === origJ) continue;
              cur[i] = oi;
              cur[j] = oj;
              const c = buildBlocksForSelection(ovVars, cur, pinnedGroups, ctx);
              const ev = evalSoftOverlap(c);
              if (ev.cost < bestEval.cost) {
                bestCand = c;
                bestEval = ev;
                improvements++;
              } else {
                cur[i] = origI;
                cur[j] = origJ;
              }
            }
          }
        }
      }
    }

    const pairUB = computeAssignPairCost(bestCand.chosenOptIndices);
    if (pairUB < bestBnbPairCostUB) bestBnbPairCostUB = pairUB;
    recordSoftCandidate(bestCand, bestEval);

    // For secondary archetypes (bIdx > 0), also run an archetype-preserving warm start directly from baseCand
    if (bIdx > 0 && performance.now() <= softDeadline) {
      const baseMap = getUnitTimeMap(baseCand);
      const archScore = (
        c: RawCandidate,
        ev: { overlapOnlyCost: number; cost: number }
      ): number => {
        const dist = candidateTimeDistance(baseMap, getUnitTimeMap(c), ovKeys);
        return (
          ev.overlapOnlyCost +
          archetypePenalty(c, bIdx) +
          dist * 180 +
          c.metrics.commuteShortfallCount * 1_500 +
          c.metrics.commuteShortfallMinutes * 45 +
          c.metrics.score * 0.02
        );
      };

      const archCur = [...seedIndicesList[bIdx]];
      for (const oiVar of omittedOrder) {
        let bestOi = 0;
        let bestRank = Infinity;
        for (let oi = 0; oi < ovVars[oiVar].options.length; oi++) {
          archCur[oiVar] = oi;
          const tc = buildBlocksForSelection(ovVars, archCur, pinnedGroups, ctx);
          const ev = evalSoftOverlap(tc);
          const rank = archScore(tc, ev);
          if (rank < bestRank) {
            bestRank = rank;
            bestOi = oi;
          }
        }
        archCur[oiVar] = bestOi;
      }

      let archBestCand = buildBlocksForSelection(ovVars, archCur, pinnedGroups, ctx);
      let archBestEv = evalSoftOverlap(archBestCand);
      let archBestRank = archScore(archBestCand, archBestEv);

      let archImproved = true;
      let archPasses = 0;
      while (archImproved && archPasses < 6 && performance.now() <= softDeadline) {
        archImproved = false;
        archPasses++;
        for (let i = 0; i < ovN; i++) {
          if (ovVars[i].options.length <= 1) continue;
          const orig = archCur[i];
          for (let oi = 0; oi < ovVars[i].options.length; oi++) {
            if (oi === orig) continue;
            archCur[i] = oi;
            const tc = buildBlocksForSelection(ovVars, archCur, pinnedGroups, ctx);
            const ev = evalSoftOverlap(tc);
            const rank = archScore(tc, ev);
            if (rank < archBestRank) {
              archBestCand = tc;
              archBestEv = ev;
              archBestRank = rank;
              archImproved = true;
              improvements++;
            } else {
              archCur[i] = orig;
            }
          }
        }
      }

      if (archBestEv.overlaps.length > 0 && performance.now() <= softDeadline) {
        const overlapDays = new Set(archBestEv.overlaps.map((o) => o.day));
        const activeVars: number[] = [];
        for (let i = 0; i < ovN; i++) {
          if (ovVars[i].options.length <= 1) continue;
          const opt = ovVars[i].options[archCur[i]];
          if (opt && opt.meetings.some((m) => overlapDays.has(m.day))) {
            activeVars.push(i);
          }
        }
        for (let a = 0; a < activeVars.length; a++) {
          const i = activeVars[a];
          for (let b = a + 1; b < activeVars.length; b++) {
            const j = activeVars[b];
            if (performance.now() > softDeadline) break;
            const origI = archCur[i];
            const origJ = archCur[j];
            for (let oi = 0; oi < ovVars[i].options.length; oi++) {
              for (let oj = 0; oj < ovVars[j].options.length; oj++) {
                if (oi === origI && oj === origJ) continue;
                archCur[i] = oi;
                archCur[j] = oj;
                const tc = buildBlocksForSelection(ovVars, archCur, pinnedGroups, ctx);
                const ev = evalSoftOverlap(tc);
                const rank = archScore(tc, ev);
                if (rank < archBestRank) {
                  archBestCand = tc;
                  archBestEv = ev;
                  archBestRank = rank;
                  improvements++;
                } else {
                  archCur[i] = origI;
                  archCur[j] = origJ;
                }
              }
            }
          }
        }
      }

      recordSoftCandidate(archBestCand, archBestEv);
    }
  });

  // Step 2: Global Exact Weighted Branch-and-Bound over all units (with futurePairsLB + wide tie slack)
  const bnbDeadline = softDeadline;
  const bnbAssign = new Array<number>(ovN).fill(-1);
  const bnbDone = new Uint8Array(ovN);
  let bnbNodes = 0;
  let baseFixedCost = 0;
  let remainingMultiCount = 0;

  for (let i = 0; i < ovN; i++) {
    if (ovVars[i].options.length === 1) {
      bnbAssign[i] = 0;
      bnbDone[i] = 1;
      baseFixedCost += selfSoftCost[i][0];
    } else {
      remainingMultiCount++;
    }
  }
  for (let i = 0; i < ovN; i++) {
    if (!bnbDone[i]) continue;
    for (let j = i + 1; j < ovN; j++) {
      if (bnbDone[j]) baseFixedCost += getSoftPairCost(i, 0, j, 0);
    }
  }

  const exactTopAssigns: Array<{ assign: number[]; pairCost: number }> = [];
  const slackMargin = 25_000;

  const softBnbDfs = (remLeft: number, curCost: number) => {
    if (
      (bnbNodes & 255) === 0 &&
      (bnbNodes >= nodeLimit || performance.now() > bnbDeadline)
    ) {
      return;
    }
    if (remLeft === 0) {
      if (curCost < bestBnbPairCostUB) {
        bestBnbPairCostUB = curCost;
      }
      if (curCost <= bestBnbPairCostUB + slackMargin) {
        exactTopAssigns.push({ assign: [...bnbAssign], pairCost: curCost });
        if (exactTopAssigns.length > 160) {
          exactTopAssigns.sort((a, b) => a.pairCost - b.pairCost);
          exactTopAssigns.length = 100;
        }
      }
      return;
    }

    // Admissible lower bound: undecided self + D-edges + non-overlapping future U-U pairs
    let sumMinOptCost = 0;
    let pickVar = -1;
    let pickMinOptCost = 0;
    let minZeroCount = Infinity;
    let bestSpread = -1;
    let pickOpts: Array<{ oi: number; incCost: number }> = [];
    const survivingOpts: number[][] = new Array(ovN);
    const maxAllowedTotal = bestBnbPairCostUB + slackMargin;

    for (let u = 0; u < ovN; u++) {
      if (bnbDone[u]) continue;
      const uLen = ovVars[u].options.length;
      let minOptCost = Infinity;
      let maxOptCost = -Infinity;
      let zeroCount = 0;
      const optCosts: Array<{ oi: number; incCost: number }> = [];
      const uSurv: number[] = [];

      for (let oi = 0; oi < uLen; oi++) {
        let inc = selfSoftCost[u][oi];
        for (let k = 0; k < ovN; k++) {
          if (bnbDone[k]) {
            inc += getSoftPairCost(k, bnbAssign[k], u, oi);
          }
        }
        optCosts.push({ oi, incCost: inc });
        if (curCost + inc <= maxAllowedTotal) {
          uSurv.push(oi);
        }
        if (inc < minOptCost) minOptCost = inc;
        if (inc > maxOptCost) maxOptCost = inc;
        if (inc <= 10) zeroCount++;
      }

      if (uSurv.length === 0) return;
      survivingOpts[u] = uSurv;

      sumMinOptCost += minOptCost;
      if (curCost + sumMinOptCost > maxAllowedTotal) {
        return;
      }

      const spread = maxOptCost - minOptCost;
      if (
        zeroCount < minZeroCount ||
        (zeroCount === minZeroCount && spread > bestSpread)
      ) {
        minZeroCount = zeroCount;
        bestSpread = spread;
        pickVar = u;
        pickMinOptCost = minOptCost;
        pickOpts = optCosts;
      }
    }

    // Disjoint U-U edge lower bound over pairs with soft-overlap potential
    let futurePairsLB = 0;
    for (let p = 0; p < nonZeroSoftPairs.length; p++) {
      const { u, v, minCost } = nonZeroSoftPairs[p];
      if (bnbDone[u] || bnbDone[v]) continue;
      const uSurv = survivingOpts[u];
      const vSurv = survivingOpts[v];
      if (uSurv.length * vSurv.length <= 36) {
        let dynMin = Infinity;
        for (let a = 0; a < uSurv.length; a++) {
          const oi = uSurv[a];
          for (let b = 0; b < vSurv.length; b++) {
            const c = getSoftPairCost(u, oi, v, vSurv[b]);
            if (c < dynMin) dynMin = c;
            if (dynMin === 0) break;
          }
          if (dynMin === 0) break;
        }
        futurePairsLB += dynMin;
      } else {
        futurePairsLB += minCost;
      }
      if (curCost + sumMinOptCost + futurePairsLB > maxAllowedTotal) {
        return;
      }
    }

    if (pickVar === -1) return;
    pickOpts.sort((a, b) => a.incCost - b.incCost);
    const remOtherMin = sumMinOptCost - pickMinOptCost;
    bnbDone[pickVar] = 1;
    for (const { oi, incCost } of pickOpts) {
      if (curCost + incCost + remOtherMin > bestBnbPairCostUB + slackMargin) break;
      bnbNodes++;
      bnbAssign[pickVar] = oi;
      softBnbDfs(remLeft - 1, curCost + incCost);
    }
    bnbDone[pickVar] = 0;
    bnbAssign[pickVar] = -1;
  };

  if (remainingMultiCount > 0) {
    softBnbDfs(remainingMultiCount, baseFixedCost);
  } else {
    const c = buildBlocksForSelection(ovVars, bnbAssign, pinnedGroups, ctx);
    const ev = evalSoftOverlap(c);
    recordSoftCandidate(c, ev);
  }

  for (const entry of exactTopAssigns) {
    if (entry.pairCost <= bestBnbPairCostUB + slackMargin) {
      const c = buildBlocksForSelection(ovVars, entry.assign, pinnedGroups, ctx);
      const ev = evalSoftOverlap(c);
      recordSoftCandidate(c, ev);
    }
  }

  // Step 2B: Per-Seed Anchored Soft-Overlap BnB (finds distinct parent-faithful .2 plans even when Global Step 2 ties fill from one DFS corner)
  const anchoredSeeds = seedIndicesList
    .map((seedCur, bIdx) => ({ seedCur, bIdx }))
    .filter(({ seedCur }) => seedCur.some((x) => x < 0));

  if (remainingMultiCount > 0 && anchoredSeeds.length > 0 && performance.now() < softDeadline) {
    const fixedAssign = new Array<number>(ovN).fill(-1);
    const fixedDone = new Uint8Array(ovN);
    for (let i = 0; i < ovN; i++) {
      if (ovVars[i].options.length === 1) {
        fixedAssign[i] = 0;
        fixedDone[i] = 1;
      }
    }

    for (let aIdx = 0; aIdx < anchoredSeeds.length; aIdx++) {
      if (performance.now() >= softDeadline) break;
      const { seedCur } = anchoredSeeds[aIdx];
      const remSeeds = anchoredSeeds.length - aIdx;
      const seedBudget = Math.max(150, (softDeadline - performance.now()) / remSeeds);
      const seedDeadline = Math.min(softDeadline, performance.now() + seedBudget);

      let fixedMismatches = 0;
      for (let i = 0; i < ovN; i++) {
        if (fixedDone[i] && seedCur[i] >= 0 && fixedAssign[i] !== seedCur[i]) {
          fixedMismatches++;
        }
      }

      let bestSeedLeafCost = Infinity;
      let foundUnseenForSeed = false;
      const stages = [0, 1, 2, 4, ovN];

      for (const swapCap of stages) {
        if (performance.now() >= seedDeadline) break;
        if (fixedMismatches > swapCap) continue;
        if (
          swapCap > 4 &&
          foundUnseenForSeed &&
          bestSeedLeafCost <= (bestBnbPairCostUB < Infinity ? bestBnbPairCostUB + 2_000 : Infinity)
        ) {
          break;
        }

        const anchoredAssign = [...fixedAssign];
        const anchoredDone = new Uint8Array(fixedDone);
        let anchoredNodes = 0;
        let stageLeaves = 0;

        const anchoredDfs = (remLeft: number, curCost: number, curMismatches: number) => {
          if (
            stageLeaves >= 12 ||
            ((anchoredNodes & 127) === 0 &&
              (anchoredNodes >= 15_000 || performance.now() > seedDeadline))
          ) {
            return;
          }
          const maxAllowedAnchored =
            bestBnbPairCostUB < Infinity ? bestBnbPairCostUB + 2_000 : Infinity;

          if (remLeft === 0) {
            if (curCost < bestBnbPairCostUB) {
              bestBnbPairCostUB = curCost;
            }
            if (curCost < bestSeedLeafCost) {
              bestSeedLeafCost = curCost;
            }
            const c = buildBlocksForSelection(ovVars, anchoredAssign, pinnedGroups, ctx);
            const ev = evalSoftOverlap(c);
            const sig = candidateTimeSignature(c, ovKeys);
            if (!softPoolBySig.has(sig)) {
              foundUnseenForSeed = true;
            }
            recordSoftCandidate(c, ev);
            stageLeaves++;
            return;
          }

          let sumMinOptCost = 0;
          let pickVar = -1;
          let pickMinOptCost = 0;
          let minZeroCount = Infinity;
          let bestSpread = -1;
          let pickOpts: Array<{ oi: number; incCost: number; mismatch: number }> = [];
          const survivingOpts: number[][] = new Array(ovN);

          for (let u = 0; u < ovN; u++) {
            if (anchoredDone[u]) continue;
            const uLen = ovVars[u].options.length;
            let minOptCost = Infinity;
            let maxOptCost = -Infinity;
            let zeroCount = 0;
            const optCosts: Array<{ oi: number; incCost: number; mismatch: number }> = [];
            const uSurv: number[] = [];

            for (let oi = 0; oi < uLen; oi++) {
              const mismatch = seedCur[u] >= 0 && oi !== seedCur[u] ? 1 : 0;
              if (curMismatches + mismatch > swapCap) continue;
              let inc = selfSoftCost[u][oi];
              for (let k = 0; k < ovN; k++) {
                if (anchoredDone[k]) {
                  inc += getSoftPairCost(k, anchoredAssign[k], u, oi);
                }
              }
              if (curCost + inc <= maxAllowedAnchored) {
                optCosts.push({ oi, incCost: inc, mismatch });
                uSurv.push(oi);
              }
              if (inc < minOptCost) minOptCost = inc;
              if (inc > maxOptCost) maxOptCost = inc;
              if (inc <= 10) zeroCount++;
            }

            if (uSurv.length === 0) return;
            survivingOpts[u] = uSurv;

            sumMinOptCost += minOptCost;
            if (curCost + sumMinOptCost > maxAllowedAnchored) {
              return;
            }

            const spread = maxOptCost - minOptCost;
            if (
              zeroCount < minZeroCount ||
              (zeroCount === minZeroCount && spread > bestSpread)
            ) {
              minZeroCount = zeroCount;
              bestSpread = spread;
              pickVar = u;
              pickMinOptCost = minOptCost;
              pickOpts = optCosts;
            }
          }

          let futurePairsLB = 0;
          for (let p = 0; p < nonZeroSoftPairs.length; p++) {
            const { u, v, minCost } = nonZeroSoftPairs[p];
            if (anchoredDone[u] || anchoredDone[v]) continue;
            const uSurv = survivingOpts[u];
            const vSurv = survivingOpts[v];
            if (uSurv.length * vSurv.length <= 36) {
              let dynMin = Infinity;
              for (let a = 0; a < uSurv.length; a++) {
                const oi = uSurv[a];
                for (let b = 0; b < vSurv.length; b++) {
                  const c = getSoftPairCost(u, oi, v, vSurv[b]);
                  if (c < dynMin) dynMin = c;
                  if (dynMin === 0) break;
                }
                if (dynMin === 0) break;
              }
              futurePairsLB += dynMin;
            } else {
              futurePairsLB += minCost;
            }
            if (curCost + sumMinOptCost + futurePairsLB > maxAllowedAnchored) {
              return;
            }
          }

          if (pickVar === -1) return;
          pickOpts.sort((a, b) => a.incCost - b.incCost || a.mismatch - b.mismatch);
          const remOtherMin = sumMinOptCost - pickMinOptCost;
          anchoredDone[pickVar] = 1;
          for (const { oi, incCost, mismatch } of pickOpts) {
            const curMax =
              bestBnbPairCostUB < Infinity ? bestBnbPairCostUB + 2_000 : Infinity;
            if (curCost + incCost + remOtherMin > curMax) break;
            if (stageLeaves >= 12 || anchoredNodes >= 15_000) break;
            anchoredNodes++;
            bnbNodes++;
            anchoredAssign[pickVar] = oi;
            anchoredDfs(remLeft - 1, curCost + incCost, curMismatches + mismatch);
          }
          anchoredDone[pickVar] = 0;
          anchoredAssign[pickVar] = -1;
        };

        anchoredDfs(remainingMultiCount, baseFixedCost, fixedMismatches);

        if (
          swapCap >= 1 &&
          foundUnseenForSeed &&
          bestSeedLeafCost <= (bestBnbPairCostUB < Infinity ? bestBnbPairCostUB : Infinity)
        ) {
          break;
        }
      }
    }
  }

  for (const item of softPoolBySig.values()) {
    softPool.push(item);
  }
  softPool.sort((a, b) => a.overlapOnlyCost - b.overlapOnlyCost || a.cost - b.cost);

  if (softPool.length > 0) {
    const usedOverlapSigs = new Set<string>();
    const minOverlapOnlyCost = softPool[0].overlapOnlyCost;
    const eligiblePool = softPool.filter(
      (item) => item.overlapOnlyCost <= minOverlapOnlyCost + 2_000
    );
    seedCandidates.forEach((baseCand, bIdx) => {
      const seedCur = seedIndicesList[bIdx];
      if (seedCur.every((x) => x >= 0)) return;
      const baseMap = getUnitTimeMap(baseCand);
      const unusedEligible = eligiblePool.filter((item) => !usedOverlapSigs.has(item.sig));
      const candidatePool = unusedEligible.length > 0 ? unusedEligible : eligiblePool;
      let chosenEntry = candidatePool[0];
      let bestRank = Infinity;
      for (const item of candidatePool) {
        const dist = candidateTimeDistance(baseMap, getUnitTimeMap(item.cand), ovKeys);
        const rank =
          (item.overlapOnlyCost - minOverlapOnlyCost) +
          archetypePenalty(item.cand, bIdx) +
          dist * 120 +
          item.cand.metrics.commuteShortfallCount * 1_500 +
          item.cand.metrics.commuteShortfallMinutes * 45 +
          item.cand.metrics.score * 0.02;
        if (rank < bestRank) {
          bestRank = rank;
          chosenEntry = item;
        }
      }
      usedOverlapSigs.add(chosenEntry.sig);
      if (
        chosenEntry.overlaps.length > 0 ||
        chosenEntry.cand.omittedUnits.length < seedCur.filter((x) => x < 0).length
      ) {
        overlapAltByCandIdx.set(bIdx, {
          cand: chosenEntry.cand,
          overlaps: chosenEntry.overlaps,
        });
      }
    });
  }

  return { overlapAltByCandIdx, softPool, improvements, nodesVisited: bnbNodes };
}

export function solveSchedule(
  activeCourses: CourseData[],
  constraints: SolverConstraints
): SolverResult {
  const t0 = performance.now();
  const {
    strategy,
    strategies: rawStrategies,
    strategyWeights: rawStrategyWeights,
    freeDays: rawFreeDays = [],
    blockedTimeSlots = [],
    minBreakMinutes,
    pinnedGroups,
    excludedGroups,
    dayStartLimits = {},
    priorityCourses = [],
    preferredLecturers = [],
    avoidedLecturers = [],
    useComfortHours,
    morningThresholdMin,
    eveningThresholdMin,
    maxConsecutiveMinutes = 0,
    lunchBreak,
    useTravelTimes = true,
    travelMode = 'TRANSIT',
    commuteMap = {},
    maxVariants,
  } = constraints;

  const comfortActive =
    useComfortHours ??
    (morningThresholdMin !== undefined || eveningThresholdMin !== undefined);
  const resolvedMorningThresholdMin = comfortActive
    ? (morningThresholdMin ?? 9 * 60 + 30)
    : null;
  const resolvedEveningThresholdMin = comfortActive
    ? (eveningThresholdMin ?? 17 * 60)
    : null;

  const activeStrategies = normalizeActiveStrategies(strategy, rawStrategies);
  const { strategyWeights, strategyScales } = buildStrategyWeightsAndScales(
    activeStrategies,
    rawStrategyWeights
  );
  const activeFreeDays = Array.from(new Set(rawFreeDays));

  const relaxedCtx: EvalContext = {
    strategies: activeStrategies,
    strategyWeights,
    strategyScales,
    strategyCalibration: {
      balanced: 1,
      min_collisions: 1,
      min_gaps: 1,
      min_days: 1,
      late_start: 1,
      early_end: 1,
      free_day: 1,
    },
    freeDays: activeFreeDays,
    preferredLecturers: new Set(preferredLecturers.map(normalizeLecturerName).filter(Boolean)),
    avoidedLecturers: new Set(avoidedLecturers.map(normalizeLecturerName).filter(Boolean)),
    morningThresholdMin: resolvedMorningThresholdMin,
    eveningThresholdMin: resolvedEveningThresholdMin,
    minBreakMinutes,
    useTravelTimes,
    enforceTravelAsHardConstraint: false,
    travelMode,
    commuteMap,
    maxConsecutiveMinutes,
    lunchBreak,
  };

  const priorityCoursesSet = new Set(priorityCourses);
  const anchorDays = new Set<number>();
  const anchorBuildings = new Set<string>();
  for (const course of activeCourses) {
    for (const unit of course.units) {
      if (unit.groups.length === 1) {
        for (const m of unit.groups[0].meetings) {
          anchorDays.add(m.day);
          const bNorm = normalizeBuildingName(m.building);
          if (bNorm) anchorBuildings.add(bNorm);
        }
      }
    }
  }

  const buildVariablesForContext = (ctxForFilter: EvalContext) => {
    const strictVars: DecisionVariable[] = [];
    const relaxedVars: DecisionVariable[] = [];
    const strictInternalConflictVars: DecisionVariable[] = [];
    const relaxedInternalConflictVars: DecisionVariable[] = [];
    const forcedOmitted: string[] = [];
    const nonInternalForcedOmitted: string[] = [];
    const trulyUnschedulableOmitted: string[] = [];
    let hasHourBlocked = false;

    activeCourses.forEach((course, courseIdx) => {
      course.units.forEach((unit) => {
        const varKey = `${course.id}::${unit.unitKey}`;
        const excluded = new Set(excludedGroups[varKey] || []);
        const pinned = pinnedGroups[varKey];

        let baseGroups = unit.groups.filter((g) => {
          if (pinned !== undefined && g.groupNumber !== pinned) return false;
          if (excluded.has(g.groupNumber)) return false;
          if (internalGroupConflict(g.meetings, ctxForFilter)) return false;
          return true;
        });

        let rescuedFromInternal = false;
        if (baseGroups.length === 0 && pinned !== undefined) {
          baseGroups = unit.groups.filter((g) => g.groupNumber === pinned);
        }
        if (baseGroups.length === 0 && activeStrategies.includes('min_collisions')) {
          const rawCandidateGroups = unit.groups.filter((g) => {
            if (pinned !== undefined && g.groupNumber !== pinned) return false;
            if (excluded.has(g.groupNumber)) return false;
            return true;
          });
          if (rawCandidateGroups.length > 0) {
            baseGroups = rawCandidateGroups;
            rescuedFromInternal = true;
          }
        }

        const label = `${course.name} (${unit.classType})`;
        if (baseGroups.length === 0) {
          forcedOmitted.push(label);
          nonInternalForcedOmitted.push(label);
          trulyUnschedulableOmitted.push(label);
          return;
        }

        const allCompressed = compressEquivalentOptions(
          course.name,
          unit.classType,
          baseGroups,
          dayStartLimits,
          blockedTimeSlots,
          ctxForFilter,
          anchorDays,
          anchorBuildings
        );

        const strictHourOpts = allCompressed.filter((opt) => opt.blockedPenalty === 0);
        const priorityWeight = computePriorityWeight(course.id, unit.classType, priorityCoursesSet);

        if (rescuedFromInternal) {
          // Keep Pass 1 strictly overlap-free, but allow Pass 3/4 soft-overlap rescue to include this unit
          forcedOmitted.push(label);
          relaxedInternalConflictVars.push({
            varKey,
            courseId: course.id,
            courseName: course.name,
            unitKey: unit.unitKey,
            classType: unit.classType,
            colorIndex: courseIdx,
            priorityWeight,
            options: allCompressed,
          });
          if (strictHourOpts.length > 0) {
            strictInternalConflictVars.push({
              varKey,
              courseId: course.id,
              courseName: course.name,
              unitKey: unit.unitKey,
              classType: unit.classType,
              colorIndex: courseIdx,
              priorityWeight,
              options: strictHourOpts,
            });
          } else {
            hasHourBlocked = true;
            nonInternalForcedOmitted.push(label);
          }
          return;
        }

        relaxedVars.push({
          varKey,
          courseId: course.id,
          courseName: course.name,
          unitKey: unit.unitKey,
          classType: unit.classType,
          colorIndex: courseIdx,
          priorityWeight,
          options: allCompressed,
        });

        if (strictHourOpts.length > 0) {
          strictVars.push({
            varKey,
            courseId: course.id,
            courseName: course.name,
            unitKey: unit.unitKey,
            classType: unit.classType,
            colorIndex: courseIdx,
            priorityWeight,
            options: strictHourOpts,
          });
        } else {
          hasHourBlocked = true;
          forcedOmitted.push(label);
          nonInternalForcedOmitted.push(label);
        }
      });
    });

    return {
      strictVars,
      relaxedVars,
      strictInternalConflictVars,
      relaxedInternalConflictVars,
      forcedOmitted,
      nonInternalForcedOmitted,
      trulyUnschedulableOmitted,
      hasHourBlocked,
    };
  };

  let effectiveCtx = relaxedCtx;
  const initialBuilt = buildVariablesForContext(effectiveCtx);
  let rawVarsStrictHours = initialBuilt.strictVars;
  let rawVarsRelaxedHours = initialBuilt.relaxedVars;
  let strictInternalVars = initialBuilt.strictInternalConflictVars;
  let relaxedInternalVars = initialBuilt.relaxedInternalConflictVars;
  let forcedOmittedUnits = initialBuilt.forcedOmitted;
  let nonInternalForcedOmitted = initialBuilt.nonInternalForcedOmitted;
  let trulyUnschedulableOmitted = initialBuilt.trulyUnschedulableOmitted;
  let hasHourBlockedUnits = initialBuilt.hasHourBlocked;

  if (
    rawVarsStrictHours.length === 0 &&
    rawVarsRelaxedHours.length === 0 &&
    strictInternalVars.length === 0 &&
    relaxedInternalVars.length === 0
  ) {
    return {
      variants: [],
      stats: {
        totalVariables: forcedOmittedUnits.length,
        totalCombinationsSpace: 0,
        nodesVisited: 0,
        prunedBranches: 0,
        validFound: 0,
        variantsReturned: 0,
        elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
        isPartialFallback: forcedOmittedUnits.length > 0,
        searchExhausted: true,
        localSearchImprovements: 0,
      },
    };
  }

  // Calibrate multi-strategy scales against the real spread of this course set
  if (rawVarsStrictHours.length > 1 && activeStrategies.length > 1) {
    effectiveCtx.strategyCalibration = calibrateStrategyScales(
      rawVarsStrictHours,
      pinnedGroups,
      effectiveCtx
    );
  }

  let totalNodes = 0;
  let totalPruned = 0;
  let totalValid = 0;
  let totalImprovements = 0;
  let combinedExhausted = true;

  // Pass 1A: Main weighted multi-objective bitset MRV+MAC+LCV pass with live Pareto buffer
  let pass1 =
    rawVarsStrictHours.length > 0
      ? runBranchAndBoundPass(
          rawVarsStrictHours,
          pinnedGroups,
          effectiveCtx,
          PASS1_TIME_BUDGET_MS,
          PASS1_ELITE_CAP
        )
      : {
          polished: [],
          orderedVars: [],
          nodesVisited: 0,
          prunedBranches: 0,
          validFound: 0,
          isPartialFallback: true,
          searchExhausted: true,
          localSearchImprovements: 0,
        };

  totalNodes += pass1.nodesVisited;
  totalPruned += pass1.prunedBranches;
  totalValid += pass1.validFound;
  totalImprovements += pass1.localSearchImprovements;
  combinedExhausted = pass1.searchExhausted;

  // Gradual Break-Relaxation Rescue (when hard minBreakMinutes caused omissions in min_collisions mode)
  if (
    minBreakMinutes > 0 &&
    activeStrategies.includes('min_collisions') &&
    (pass1.isPartialFallback || forcedOmittedUnits.length > 0)
  ) {
    const relaxedBreakCtx: EvalContext = {
      ...effectiveCtx,
      minBreakMinutes: 0,
      preferredMinBreakMinutes: minBreakMinutes,
    };
    const breakBuilt = buildVariablesForContext(relaxedBreakCtx);
    if (breakBuilt.strictVars.length > 0) {
      if (breakBuilt.strictVars.length > 1 && activeStrategies.length > 1) {
        relaxedBreakCtx.strategyCalibration = calibrateStrategyScales(
          breakBuilt.strictVars,
          pinnedGroups,
          relaxedBreakCtx
        );
      }
      const breakPass = runBranchAndBoundPass(
        breakBuilt.strictVars,
        pinnedGroups,
        relaxedBreakCtx,
        PASS1_TIME_BUDGET_MS,
        2000
      );
      totalNodes += breakPass.nodesVisited;
      totalPruned += breakPass.prunedBranches;
      totalValid += breakPass.validFound;
      totalImprovements += breakPass.localSearchImprovements;
      combinedExhausted = combinedExhausted && breakPass.searchExhausted;

      const origBestUtil =
        pass1.polished.length > 0 ? Math.max(...pass1.polished.map((c) => c.includedUtility)) : 0;
      const breakBestUtil =
        breakPass.polished.length > 0
          ? Math.max(...breakPass.polished.map((c) => c.includedUtility))
          : 0;

      if (
        breakBestUtil > origBestUtil ||
        (breakBuilt.forcedOmitted.length < forcedOmittedUnits.length && breakBestUtil >= origBestUtil)
      ) {
        effectiveCtx = relaxedBreakCtx;
        rawVarsStrictHours = breakBuilt.strictVars;
        rawVarsRelaxedHours = breakBuilt.relaxedVars;
        strictInternalVars = breakBuilt.strictInternalConflictVars;
        relaxedInternalVars = breakBuilt.relaxedInternalConflictVars;
        forcedOmittedUnits = breakBuilt.forcedOmitted;
        nonInternalForcedOmitted = breakBuilt.nonInternalForcedOmitted;
        trulyUnschedulableOmitted = breakBuilt.trulyUnschedulableOmitted;
        hasHourBlockedUnits = breakBuilt.hasHourBlocked;
        pass1 = breakPass;
      }
    }
  }

  const pass1PoolMap = new Map<string, RawCandidate>();
  const p1Keys = pass1.orderedVars.map((v) => v.varKey);
  const mergeIntoPool = (cands: RawCandidate[]) => {
    for (const c of cands) {
      const sig = candidateTimeSignature(c, p1Keys);
      const prev = pass1PoolMap.get(sig);
      if (
        !prev ||
        c.includedUtility > prev.includedUtility ||
        (c.includedUtility === prev.includedUtility && c.metrics.score < prev.metrics.score)
      ) {
        pass1PoolMap.set(sig, c);
      }
    }
  };
  mergeIntoPool(pass1.polished);

  const getPass1BestUtilPool = () => {
    const all = Array.from(pass1PoolMap.values());
    const maxUtil = all.length > 0 ? Math.max(...all.map((c) => c.includedUtility)) : 0;
    return {
      all,
      maxUtil,
      bestUtilPool: all.filter((c) => c.includedUtility === maxUtil),
    };
  };

  // Pass 1B: Dedicated exact single-objective passes (both full-coverage and partial fallback + Local Search)
  if (rawVarsStrictHours.length > 1 && pass1PoolMap.size > 0) {
    const exactTargets = activeStrategies.filter(
      (s) =>
        s === 'min_collisions' ||
        s === 'min_gaps' ||
        s === 'min_days' ||
        s === 'late_start' ||
        s === 'early_end' ||
        s === 'free_day'
    );
    if (
      exactTargets.length > 0 &&
      (activeStrategies.length > 1 || !pass1.searchExhausted || pass1.isPartialFallback)
    ) {
      const sortedTargets = [...exactTargets].sort(
        (a, b) => (strategyWeights[b] ?? 3) - (strategyWeights[a] ?? 3)
      );
      for (const target of sortedTargets) {
        const curMaxUtil = pass1.isPartialFallback ? getPass1BestUtilPool().maxUtil : undefined;
        const singlePass = runBranchAndBoundPass(
          rawVarsStrictHours,
          pinnedGroups,
          effectiveCtx,
          SINGLE_OBJ_TIME_BUDGET_MS,
          350,
          {
            targetSingleStrategy: target,
            partialMinUtility: curMaxUtil,
            skipLocalSearch: false,
            localSearchBudgetMs: SUBPASS_LOCAL_SEARCH_MS,
            nodeLimit: SINGLE_OBJ_NODE_LIMIT,
          }
        );
        totalNodes += singlePass.nodesVisited;
        totalPruned += singlePass.prunedBranches;
        totalValid += singlePass.validFound;
        totalImprovements += singlePass.localSearchImprovements;
        mergeIntoPool(singlePass.polished);
      }
    }

    // Dedicated consecutive-minutes / lunch-break compliance pass when no max-utility candidate currently satisfies both
    if (maxConsecutiveMinutes > 0 || lunchBreak?.enabled) {
      const { maxUtil, bestUtilPool } = getPass1BestUtilPool();
      const hasConsecLunchCompliant = bestUtilPool.some(
        (c) =>
          (maxConsecutiveMinutes <= 0 ||
            c.metrics.maxConsecutiveMinutes <= maxConsecutiveMinutes) &&
          (!lunchBreak?.enabled ||
            c.metrics.lunchBreakSatisfiedDays >= c.metrics.lunchBreakCheckedDays)
      );
      if (bestUtilPool.length > 0 && !hasConsecLunchCompliant) {
        const consecLunchPass = runBranchAndBoundPass(
          rawVarsStrictHours,
          pinnedGroups,
          effectiveCtx,
          SINGLE_OBJ_TIME_BUDGET_MS,
          350,
          {
            customTargetKind: 'consec_lunch',
            partialMinUtility: pass1.isPartialFallback ? maxUtil : undefined,
            skipLocalSearch: false,
            localSearchBudgetMs: SUBPASS_LOCAL_SEARCH_MS,
            nodeLimit: SINGLE_OBJ_NODE_LIMIT,
          }
        );
        totalNodes += consecLunchPass.nodesVisited;
        totalPruned += consecLunchPass.prunedBranches;
        totalValid += consecLunchPass.validFound;
        totalImprovements += consecLunchPass.localSearchImprovements;
        mergeIntoPool(consecLunchPass.polished);
      }
    }

    // Pass 1C: Expanded ε-constraint active-days, commute, and gap sweeps (including partial fallback)
    const { maxUtil: post1BMaxUtil, bestUtilPool: bestAfter1B } = getPass1BestUtilPool();
    const partialMinUtil = pass1.isPartialFallback ? post1BMaxUtil : undefined;

    if (bestAfter1B.length > 0) {
      const minDaysFound = Math.min(...bestAfter1B.map((c) => c.metrics.activeDays));
      const maxDaysFound = Math.max(...bestAfter1B.map((c) => c.metrics.activeDays));
      const epsDaysSet = new Set<number>();
      if (minDaysFound >= 1 && minDaysFound <= 4) {
        epsDaysSet.add(minDaysFound);
        if (minDaysFound + 1 <= 5) epsDaysSet.add(minDaysFound + 1);
        if (activeStrategies.includes('min_days') && minDaysFound + 2 <= 5) {
          epsDaysSet.add(minDaysFound + 2);
        }
      } else if (minDaysFound === 5 && maxDaysFound > 5) {
        epsDaysSet.add(5);
      }
      for (const maxDays of epsDaysSet) {
        const epsPass = runBranchAndBoundPass(
          rawVarsStrictHours,
          pinnedGroups,
          effectiveCtx,
          EPSILON_TIME_BUDGET_MS,
          350,
          {
            maxAllowedActiveDays: maxDays,
            partialMinUtility: partialMinUtil,
            skipLocalSearch: false,
            localSearchBudgetMs: SUBPASS_LOCAL_SEARCH_MS,
            nodeLimit: EPSILON_NODE_LIMIT,
          }
        );
        totalNodes += epsPass.nodesVisited;
        totalPruned += epsPass.prunedBranches;
        totalValid += epsPass.validFound;
        totalImprovements += epsPass.localSearchImprovements;
        mergeIntoPool(epsPass.polished);
      }

      if (useTravelTimes && bestAfter1B.length > 1) {
        const minCom = Math.min(...bestAfter1B.map((c) => c.metrics.commuteMinutes));
        const maxCom = Math.max(...bestAfter1B.map((c) => c.metrics.commuteMinutes));
        if (maxCom - minCom >= 10) {
          const comPass = runBranchAndBoundPass(
            rawVarsStrictHours,
            pinnedGroups,
            effectiveCtx,
            EPSILON_TIME_BUDGET_MS,
            350,
            {
              customTargetKind: 'min_commute',
              partialMinUtility: partialMinUtil,
              skipLocalSearch: false,
              localSearchBudgetMs: SUBPASS_LOCAL_SEARCH_MS,
              nodeLimit: EPSILON_NODE_LIMIT,
            }
          );
          totalNodes += comPass.nodesVisited;
          totalPruned += comPass.prunedBranches;
          totalValid += comPass.validFound;
          totalImprovements += comPass.localSearchImprovements;
          mergeIntoPool(comPass.polished);
        }
      }

      if (bestAfter1B.length > 1) {
        const bestScalar = [...bestAfter1B].sort((a, b) => a.metrics.score - b.metrics.score)[0];
        const minGapFound = Math.min(...bestAfter1B.map((c) => c.metrics.gapMinutes));
        if (bestScalar.metrics.gapMinutes - minGapFound >= 20) {
          const gapPass = runBranchAndBoundPass(
            rawVarsStrictHours,
            pinnedGroups,
            effectiveCtx,
            EPSILON_TIME_BUDGET_MS,
            350,
            {
              maxAllowedGapMinutes: minGapFound + 10,
              partialMinUtility: partialMinUtil,
              skipLocalSearch: false,
              localSearchBudgetMs: SUBPASS_LOCAL_SEARCH_MS,
              nodeLimit: EPSILON_NODE_LIMIT,
            }
          );
          totalNodes += gapPass.nodesVisited;
          totalPruned += gapPass.prunedBranches;
          totalValid += gapPass.validFound;
          totalImprovements += gapPass.localSearchImprovements;
          mergeIntoPool(gapPass.polished);
        }
      }
    }
  }

  if (
    pass1.isPartialFallback &&
    activeStrategies.includes('min_collisions') &&
    pass1PoolMap.size > 0 &&
    pass1.orderedVars.length > 1
  ) {
    // Dedicated min_collisions local-search polish in partial fallback mode
    const partialEngine = buildBitsetEngine(pass1.orderedVars, effectiveCtx);
    const minColPolish = polishCandidatesWithLocalSearch(
      Array.from(pass1PoolMap.values()),
      pass1.orderedVars,
      partialEngine,
      pinnedGroups,
      effectiveCtx,
      true,
      performance.now() + SUBPASS_LOCAL_SEARCH_MS,
      (c) =>
        c.omittedUnits.length * 1_000_000 +
        c.metrics.commuteShortfallCount * 2_500 +
        c.metrics.commuteShortfallMinutes * 60 +
        c.metrics.score * 0.05
    );
    totalImprovements += minColPolish.improvements;
    mergeIntoPool(minColPolish.polished);
  }

  const enrichedPass1Pool = Array.from(pass1PoolMap.values());
  const baseChosen =
    enrichedPass1Pool.length > 0
      ? selectDiverseCandidates(enrichedPass1Pool, pass1.orderedVars, maxVariants, effectiveCtx)
      : [];

  // Pass 3: Soft blocked-hours override alternative + min_collisions polish + soft-overlap fallback
  const hasAnyHourRestrictions =
    blockedTimeSlots.length > 0 || Object.keys(dayStartLimits).length > 0;
  let relaxedHoursPool: RawCandidate[] = [];
  let relaxedHoursOverlapPool: SoftOverlapEntry[] = [];
  let pass3OrderedVars: DecisionVariable[] = rawVarsRelaxedHours;

  if (
    (hasHourBlockedUnits || (pass1.isPartialFallback && hasAnyHourRestrictions)) &&
    rawVarsRelaxedHours.length > 0
  ) {
    const pass3 = runBranchAndBoundPass(
      rawVarsRelaxedHours,
      pinnedGroups,
      effectiveCtx,
      PASS3_TIME_BUDGET_MS,
      PASS3_ELITE_CAP
    );
    totalNodes += pass3.nodesVisited;
    totalPruned += pass3.prunedBranches;
    totalValid += pass3.validFound;
    totalImprovements += pass3.localSearchImprovements;
    combinedExhausted = combinedExhausted && pass3.searchExhausted;
    pass3OrderedVars = pass3.orderedVars;

    const pass3PoolMap = new Map<string, RawCandidate>();
    const p3Keys = pass3.orderedVars.map((v) => v.varKey);
    for (const c of pass3.polished) {
      pass3PoolMap.set(candidateTimeSignature(c, p3Keys), c);
    }

    if (
      activeStrategies.includes('min_collisions') &&
      pass3.polished.length > 0 &&
      pass3.orderedVars.length > 1
    ) {
      const p3Engine = buildBitsetEngine(pass3.orderedVars, effectiveCtx);
      const p3Polish = polishCandidatesWithLocalSearch(
        pass3.polished,
        pass3.orderedVars,
        p3Engine,
        pinnedGroups,
        effectiveCtx,
        pass3.isPartialFallback,
        performance.now() + SUBPASS_LOCAL_SEARCH_MS,
        (c) =>
          c.omittedUnits.length * 1_000_000 +
          c.metrics.commuteShortfallCount * 2_500 +
          c.metrics.commuteShortfallMinutes * 60 +
          c.metrics.score * 0.05
      );
      totalImprovements += p3Polish.improvements;
      for (const c of p3Polish.polished) {
        const sig = candidateTimeSignature(c, p3Keys);
        const prev = pass3PoolMap.get(sig);
        if (
          !prev ||
          c.includedUtility > prev.includedUtility ||
          (c.includedUtility === prev.includedUtility && c.metrics.score < prev.metrics.score)
        ) {
          pass3PoolMap.set(sig, c);
        }
      }
    }

    const pass3All = Array.from(pass3PoolMap.values());
    relaxedHoursPool = pass3All.filter((c) => c.blockedHourOverrides.length > 0);

    // If Pass 3 STILL leaves omitted units (even after unlocking hours), also compute minimal soft-overlap rescue over Pass 3 vars
    if (
      activeStrategies.includes('min_collisions') &&
      (pass3.isPartialFallback ||
        relaxedInternalVars.length > 0 ||
        pass3All.some((c) => c.omittedUnits.length > 0))
    ) {
      const ovP3Vars = [...pass3.orderedVars, ...relaxedInternalVars];
      const p3OvSeeds = selectDiverseCandidates(
        pass3All,
        pass3.orderedVars,
        Math.max(maxVariants, 4),
        effectiveCtx
      );
      const p3SoftRes = solveMinimalSoftOverlap(
        ovP3Vars,
        p3OvSeeds,
        pinnedGroups,
        priorityCoursesSet,
        effectiveCtx
      );
      totalImprovements += p3SoftRes.improvements;
      totalNodes += p3SoftRes.nodesVisited;
      relaxedHoursOverlapPool = p3SoftRes.softPool.filter(
        (e) => e.cand.blockedHourOverrides.length > 0
      );
    }
  }

  if (rawVarsStrictHours.length === 0 && relaxedHoursPool.length > 0) {
    const fallbackChosen = selectDiverseCandidates(
      relaxedHoursPool,
      pass3OrderedVars,
      maxVariants,
      effectiveCtx
    );
    const allRelaxedOvVars = [...pass3OrderedVars, ...relaxedInternalVars];
    const extraOverlapRes =
      fallbackChosen.some((c) => c.omittedUnits.length > 0) || relaxedInternalVars.length > 0
        ? solveMinimalSoftOverlap(
            allRelaxedOvVars,
            fallbackChosen,
            pinnedGroups,
            priorityCoursesSet,
            effectiveCtx
          )
        : null;
    if (extraOverlapRes) {
      totalImprovements += extraOverlapRes.improvements;
      totalNodes += extraOverlapRes.nodesVisited;
    }

    const fallbackUnionKeys = Array.from(
      new Set([
        ...rawVarsRelaxedHours.map((v) => v.varKey),
        ...relaxedInternalVars.map((v) => v.varKey),
      ])
    );
    const fallbackEmittedSigToId = new Map<string, string>();
    const variants: ScheduleVariant[] = [];
    let fallbackSlotNum = 0;

    fallbackChosen.forEach((cand, idx) => {
      const baseSig = candidateTimeSignature(cand, fallbackUnionKeys);
      if (fallbackEmittedSigToId.has(baseSig)) return;

      fallbackSlotNum++;
      const ovEntry = extraOverlapRes?.overlapAltByCandIdx.get(idx);
      const ovSig = ovEntry ? candidateTimeSignature(ovEntry.cand, fallbackUnionKeys) : null;
      const ownsOv = Boolean(
        ovEntry &&
          ovSig &&
          ovSig !== baseSig &&
          !fallbackEmittedSigToId.has(ovSig)
      );
      const existingOvId =
        ovSig && ovSig !== baseSig ? fallbackEmittedSigToId.get(ovSig) : undefined;
      const baseId = ownsOv ? `variant-${fallbackSlotNum}-1` : `variant-${fallbackSlotNum}`;
      const ovId = ownsOv ? `variant-${fallbackSlotNum}-2` : existingOvId;
      fallbackEmittedSigToId.set(baseSig, baseId);
      if (ownsOv && ovSig && ovId) {
        fallbackEmittedSigToId.set(ovSig, ovId);
      }

      const combinedOmitted =
        trulyUnschedulableOmitted.length > 0
          ? [...trulyUnschedulableOmitted, ...cand.omittedUnits]
          : cand.omittedUnits;

      variants.push({
        id: baseId,
        label: ownsOv ? `Wariant ${fallbackSlotNum}.1` : `Wariant ${fallbackSlotNum}`,
        tag: 'Narusza wyłączone godziny',
        selections: cand.selections,
        blocks: [...cand.blocks].sort((a, b) => a.day - b.day || a.startMin - b.startMin),
        metrics: cand.metrics,
        omittedUnits: combinedOmitted,
        commuteShortfalls: cand.commuteShortfalls,
        blockedHourOverrides: cand.blockedHourOverrides,
        isBlockedHourAlternative: true,
        overlapAltId: ovId,
        relaxedMinBreakUsed: cand.relaxedMinBreakUsed,
        requestedMinBreakMinutes: cand.relaxedMinBreakUsed ? minBreakMinutes : undefined,
      });

      if (ownsOv && ovEntry && ovId) {
        const totalOvMin = ovEntry.overlaps.reduce((acc, o) => acc + o.overlapMinutes, 0);
        variants.push({
          id: ovId,
          label: `Wariant ${fallbackSlotNum}.2`,
          tag:
            ovEntry.overlaps.length === 0
              ? 'Wszystkie przedmioty (0 kolizji)'
              : `Wszystkie przedmioty (kolizja ${totalOvMin} min)`,
          selections: ovEntry.cand.selections,
          blocks: [...ovEntry.cand.blocks].sort(
            (a, b) => a.day - b.day || a.startMin - b.startMin
          ),
          metrics: ovEntry.cand.metrics,
          omittedUnits: ovEntry.cand.omittedUnits,
          commuteShortfalls: ovEntry.cand.commuteShortfalls,
          blockedHourOverrides: ovEntry.cand.blockedHourOverrides,
          isBlockedHourAlternative: ovEntry.cand.blockedHourOverrides.length > 0,
          timeOverlaps: ovEntry.overlaps,
          overlapParentId: baseId,
          isOverlapAlternative: true,
          relaxedMinBreakUsed: ovEntry.cand.relaxedMinBreakUsed,
          requestedMinBreakMinutes: ovEntry.cand.relaxedMinBreakUsed
            ? minBreakMinutes
            : undefined,
        });
      }
    });
    return {
      variants,
      stats: {
        totalVariables: rawVarsRelaxedHours.length + nonInternalForcedOmitted.length,
        totalCombinationsSpace: rawVarsRelaxedHours.reduce((acc, v) => acc * v.options.length, 1),
        nodesVisited: totalNodes,
        prunedBranches: totalPruned,
        validFound: totalValid,
        variantsReturned: variants.length,
        elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
        isPartialFallback: true,
        searchExhausted: combinedExhausted,
        localSearchImprovements: totalImprovements,
      },
    };
  }

  const hasAnyShortfall =
    useTravelTimes && baseChosen.some((c) => c.commuteShortfalls.length > 0);

  // Pass 2: Strict inter-building travel constraint alternative (.2) + shortfall-reduction polish
  let strictZeroShortfallPool: RawCandidate[] = [];
  let reducedShortfallPool: RawCandidate[] = [];
  if (hasAnyShortfall) {
    const strictCtx: EvalContext = {
      ...effectiveCtx,
      enforceTravelAsHardConstraint: true,
    };
    const strictForcedOmitted: string[] = [];
    const strictVars: DecisionVariable[] = [];
    for (const v of rawVarsStrictHours) {
      const opts = v.options.filter((opt) => !internalGroupConflict(opt.meetings, strictCtx));
      if (opts.length > 0) {
        strictVars.push({ ...v, options: opts });
      } else {
        strictForcedOmitted.push(`${v.courseName} (${v.classType})`);
      }
    }

    if (strictVars.length > 0) {
      const pass2 = runBranchAndBoundPass(
        strictVars,
        pinnedGroups,
        strictCtx,
        PASS2_TIME_BUDGET_MS,
        PASS2_ELITE_CAP
      );
      totalNodes += pass2.nodesVisited;
      totalPruned += pass2.prunedBranches;
      totalValid += pass2.validFound;
      totalImprovements += pass2.localSearchImprovements;
      combinedExhausted = combinedExhausted && pass2.searchExhausted;
      strictZeroShortfallPool = pass2.polished
        .filter((c) => c.commuteShortfalls.length === 0)
        .map((c) =>
          strictForcedOmitted.length > 0
            ? { ...c, omittedUnits: [...strictForcedOmitted, ...c.omittedUnits] }
            : c
        );
    }

    if (strictZeroShortfallPool.length === 0) {
      strictZeroShortfallPool = enrichedPass1Pool.filter(
        (c) => c.commuteShortfalls.length === 0
      );
    }

    // Active shortfall-minimizing rearrangement pass (seeded with baseChosen + top low-shortfall pool plans)
    if (pass1.orderedVars.length > 1) {
      const shortfallEngine = buildBitsetEngine(pass1.orderedVars, effectiveCtx);
      const topPoolLowShortfall = [...enrichedPass1Pool]
        .sort(
          (a, b) =>
            b.includedUtility - a.includedUtility ||
            a.metrics.commuteShortfallCount - b.metrics.commuteShortfallCount ||
            a.metrics.commuteShortfallMinutes - b.metrics.commuteShortfallMinutes ||
            a.metrics.score - b.metrics.score
        )
        .slice(0, 24);
      const sfPolish = polishCandidatesWithLocalSearch(
        [...baseChosen, ...topPoolLowShortfall],
        pass1.orderedVars,
        shortfallEngine,
        pinnedGroups,
        effectiveCtx,
        pass1.isPartialFallback,
        performance.now() + SUBPASS_LOCAL_SEARCH_MS,
        (c) =>
          c.omittedUnits.length * 1_000_000 +
          c.metrics.commuteShortfallCount * 4_000 +
          c.metrics.commuteShortfallMinutes * 120 +
          c.metrics.score * 0.05
      );
      totalImprovements += sfPolish.improvements;
      reducedShortfallPool = [...sfPolish.polished];
      for (const c of sfPolish.polished) {
        if (c.commuteShortfalls.length === 0) {
          strictZeroShortfallPool.push(c);
        }
      }

      // Per-seed anchored shortfall repair so each .1 variant finds its own distinct nearest safe-travel .2 sibling
      const pass1Keys = pass1.orderedVars.map((v) => v.varKey);
      for (const baseCand of baseChosen) {
        if (baseCand.commuteShortfalls.length === 0) continue;
        const baseMap = getUnitTimeMap(baseCand);
        const seedSfPolish = polishCandidatesWithLocalSearch(
          [baseCand],
          pass1.orderedVars,
          shortfallEngine,
          pinnedGroups,
          effectiveCtx,
          pass1.isPartialFallback,
          performance.now() + 250,
          (c) =>
            c.omittedUnits.length * 1_000_000 +
            c.metrics.commuteShortfallCount * 4_000 +
            c.metrics.commuteShortfallMinutes * 120 +
            candidateTimeDistance(baseMap, getUnitTimeMap(c), pass1Keys) * 220 +
            c.metrics.score * 0.02
        );
        totalImprovements += seedSfPolish.improvements;
        for (const c of seedSfPolish.polished) {
          if (c.commuteShortfalls.length === 0) {
            strictZeroShortfallPool.push(c);
          } else if (c.metrics.commuteShortfallMinutes < baseCand.metrics.commuteShortfallMinutes) {
            reducedShortfallPool.push(c);
          }
        }
      }
    }
  }

  // Pass 4: Exact + Local-Search Minimal-Overlap Soft-Collision Fallback over strict-hour variables + rescued internal-conflict units
  const ovStrictVars = [...pass1.orderedVars, ...strictInternalVars];
  let overlapAltByCandIdx = new Map<
    number,
    { cand: RawCandidate; overlaps: TimeOverlapCollision[] }
  >();
  if (
    ovStrictVars.length > 0 &&
    (baseChosen.some((c) => c.omittedUnits.length > 0) || strictInternalVars.length > 0)
  ) {
    const softRes = solveMinimalSoftOverlap(
      ovStrictVars,
      baseChosen,
      pinnedGroups,
      priorityCoursesSet,
      effectiveCtx
    );
    overlapAltByCandIdx = softRes.overlapAltByCandIdx;
    totalImprovements += softRes.improvements;
    totalNodes += softRes.nodesVisited;
  }

  const unionKeys = Array.from(
    new Set([
      ...pass1.orderedVars.map((v) => v.varKey),
      ...ovStrictVars.map((v) => v.varKey),
      ...rawVarsRelaxedHours.map((v) => v.varKey),
      ...relaxedInternalVars.map((v) => v.varKey),
    ])
  );
  const usedTags = new Set<string>();
  const emittedSigToId = new Map<string, string>();
  const baseSignatures = baseChosen.map((c) => candidateTimeSignature(c, unionKeys));

  const variants: ScheduleVariant[] = [];

  const withForcedOmitted = (omitted: string[]) =>
    forcedOmittedUnits.length > 0 ? [...forcedOmittedUnits, ...omitted] : omitted;
  const withNonInternalForcedOmitted = (omitted: string[]) =>
    nonInternalForcedOmitted.length > 0 ? [...nonInternalForcedOmitted, ...omitted] : omitted;

  let slotNum = 0;

  baseChosen.forEach((cand, idx) => {
    const candSig = baseSignatures[idx];
    if (emittedSigToId.has(candSig)) {
      return;
    }

    slotNum++;
    const baseTag = describeVariantTag(cand, slotNum - 1, baseChosen, usedTags, effectiveCtx);
    const candMap = getUnitTimeMap(cand);

    let bestTravelAlt: RawCandidate | null = null;
    let isPartialShortfallFix = false;
    if (useTravelTimes && cand.commuteShortfalls.length > 0) {
      const sameOrBetterCoverage = strictZeroShortfallPool.filter(
        (alt) => alt.omittedUnits.length <= cand.omittedUnits.length
      );
      const candidatePool = (
        sameOrBetterCoverage.length > 0
          ? sameOrBetterCoverage
          : activeStrategies.includes('min_collisions')
          ? []
          : strictZeroShortfallPool
      ).filter((alt) => candidateTimeSignature(alt, unionKeys) !== candSig);

      const unusedTravelPool = candidatePool.filter(
        (alt) => !emittedSigToId.has(candidateTimeSignature(alt, unionKeys))
      );
      const travelPoolToScan = unusedTravelPool.length > 0 ? unusedTravelPool : candidatePool;

      let bestAltRank = Infinity;
      for (const alt of travelPoolToScan) {
        const dist = candidateTimeDistance(candMap, getUnitTimeMap(alt), unionKeys);
        const rank = alt.metrics.score + dist * 75;
        if (rank < bestAltRank) {
          bestAltRank = rank;
          bestTravelAlt = alt;
        }
      }

      if (!bestTravelAlt) {
        const reducedPool = [...enrichedPass1Pool, ...reducedShortfallPool].filter(
          (alt) =>
            alt.omittedUnits.length <= cand.omittedUnits.length &&
            alt.metrics.commuteShortfallMinutes < cand.metrics.commuteShortfallMinutes &&
            candidateTimeSignature(alt, unionKeys) !== candSig
        );
        const unusedReducedPool = reducedPool.filter(
          (alt) => !emittedSigToId.has(candidateTimeSignature(alt, unionKeys))
        );
        const reducedToScan = unusedReducedPool.length > 0 ? unusedReducedPool : reducedPool;

        for (const alt of reducedToScan) {
          const dist = candidateTimeDistance(candMap, getUnitTimeMap(alt), unionKeys);
          const rank = alt.metrics.score + alt.metrics.commuteShortfallMinutes * 25 + dist * 75;
          if (rank < bestAltRank) {
            bestAltRank = rank;
            bestTravelAlt = alt;
            isPartialShortfallFix = true;
          }
        }
      }
    }

    let bestBlockedAlt: RawCandidate | null = null;
    if (
      (hasHourBlockedUnits || pass1.isPartialFallback) &&
      (relaxedHoursPool.length > 0 || relaxedHoursOverlapPool.length > 0)
    ) {
      const totalStrictOmitted = withForcedOmitted(cand.omittedUnits).length;
      const strictBlockedPool = relaxedHoursPool.filter(
        (alt) =>
          alt.omittedUnits.length < totalStrictOmitted &&
          candidateTimeSignature(alt, unionKeys) !== candSig
      );
      if (strictBlockedPool.length > 0) {
        const unusedStrictBlocked = strictBlockedPool.filter(
          (alt) => !emittedSigToId.has(candidateTimeSignature(alt, unionKeys))
        );
        const blockedPoolToScan =
          unusedStrictBlocked.length > 0 ? unusedStrictBlocked : strictBlockedPool;
        let bestBlockedRank = Infinity;
        for (const alt of blockedPoolToScan) {
          const dist = candidateTimeDistance(candMap, getUnitTimeMap(alt), unionKeys);
          const rank = alt.omittedUnits.length * 100_000 + alt.metrics.score + dist * 75;
          if (rank < bestBlockedRank) {
            bestBlockedRank = rank;
            bestBlockedAlt = alt;
          }
        }
      } else {
        const overlapBlockedPool = relaxedHoursOverlapPool.filter(
          (entry) =>
            entry.cand.omittedUnits.length < totalStrictOmitted &&
            candidateTimeSignature(entry.cand, unionKeys) !== candSig
        );
        const unusedOverlapBlocked = overlapBlockedPool.filter(
          (entry) => !emittedSigToId.has(candidateTimeSignature(entry.cand, unionKeys))
        );
        const overlapBlockedToScan =
          unusedOverlapBlocked.length > 0 ? unusedOverlapBlocked : overlapBlockedPool;
        let bestBlockedRank = Infinity;
        for (const entry of overlapBlockedToScan) {
          const alt = entry.cand;
          const dist = candidateTimeDistance(candMap, getUnitTimeMap(alt), unionKeys);
          const rank = entry.cost + dist * 60;
          if (rank < bestBlockedRank) {
            bestBlockedRank = rank;
            bestBlockedAlt = alt;
          }
        }
      }
    }

    const bestOverlapEntry = overlapAltByCandIdx.get(idx) || null;

    const travelSig = bestTravelAlt ? candidateTimeSignature(bestTravelAlt, unionKeys) : null;
    const blockedSig = bestBlockedAlt ? candidateTimeSignature(bestBlockedAlt, unionKeys) : null;
    const overlapSig = bestOverlapEntry
      ? candidateTimeSignature(bestOverlapEntry.cand, unionKeys)
      : null;

    const slotNewSigs = new Set<string>([candSig]);
    const ownsTravel = Boolean(
      bestTravelAlt && travelSig && !emittedSigToId.has(travelSig) && !slotNewSigs.has(travelSig)
    );
    if (ownsTravel && travelSig) slotNewSigs.add(travelSig);

    const ownsBlocked = Boolean(
      bestBlockedAlt &&
        blockedSig &&
        !emittedSigToId.has(blockedSig) &&
        !slotNewSigs.has(blockedSig)
    );
    if (ownsBlocked && blockedSig) slotNewSigs.add(blockedSig);

    const ownsOverlap = Boolean(
      bestOverlapEntry &&
        overlapSig &&
        !emittedSigToId.has(overlapSig) &&
        !slotNewSigs.has(overlapSig)
    );
    if (ownsOverlap && overlapSig) slotNewSigs.add(overlapSig);

    const hasOwnedSubVariants = ownsTravel || ownsBlocked || ownsOverlap;
    const baseId = hasOwnedSubVariants ? `variant-${slotNum}-1` : `variant-${slotNum}`;
    const baseLabel = hasOwnedSubVariants ? `Wariant ${slotNum}.1` : `Wariant ${slotNum}`;
    emittedSigToId.set(candSig, baseId);

    let subIdx = 2;
    let travelAltId: string | undefined;
    if (ownsTravel && travelSig) {
      travelAltId = `variant-${slotNum}-${subIdx++}`;
      emittedSigToId.set(travelSig, travelAltId);
    } else if (travelSig && travelSig !== candSig) {
      travelAltId = emittedSigToId.get(travelSig);
    }

    let blockedAltId: string | undefined;
    if (ownsBlocked && blockedSig) {
      blockedAltId = `variant-${slotNum}-${subIdx++}`;
      emittedSigToId.set(blockedSig, blockedAltId);
    } else if (blockedSig && blockedSig !== candSig) {
      blockedAltId = emittedSigToId.get(blockedSig);
    }

    let overlapAltId: string | undefined;
    if (ownsOverlap && overlapSig) {
      overlapAltId = `variant-${slotNum}-${subIdx++}`;
      emittedSigToId.set(overlapSig, overlapAltId);
    } else if (overlapSig && overlapSig !== candSig) {
      overlapAltId = emittedSigToId.get(overlapSig);
    }

    variants.push({
      id: baseId,
      label: baseLabel,
      tag: baseTag,
      selections: cand.selections,
      blocks: [...cand.blocks].sort((a, b) => a.day - b.day || a.startMin - b.startMin),
      metrics: cand.metrics,
      omittedUnits: withForcedOmitted(cand.omittedUnits),
      commuteShortfalls: cand.commuteShortfalls,
      shortfallAltId: travelAltId,
      blockedAltId,
      overlapAltId,
      relaxedMinBreakUsed: cand.relaxedMinBreakUsed,
      requestedMinBreakMinutes: cand.relaxedMinBreakUsed ? minBreakMinutes : undefined,
    });

    if (ownsTravel && bestTravelAlt && travelAltId) {
      const altDropsExtra = bestTravelAlt.omittedUnits.length > cand.omittedUnits.length;
      const altTag = isPartialShortfallFix
        ? 'Mniej zgrzytów dojazdu'
        : altDropsExtra
        ? `Bezpieczny dojazd (pomija ${bestTravelAlt.omittedUnits.length})`
        : 'Alternatywa z czasem dojazdu';

      variants.push({
        id: travelAltId,
        label: `Wariant ${slotNum}.${travelAltId.split('-').pop()}`,
        tag: altTag,
        selections: bestTravelAlt.selections,
        blocks: [...bestTravelAlt.blocks].sort((a, b) => a.day - b.day || a.startMin - b.startMin),
        metrics: bestTravelAlt.metrics,
        omittedUnits: withForcedOmitted(bestTravelAlt.omittedUnits),
        commuteShortfalls: bestTravelAlt.commuteShortfalls,
        shortfallParentId: baseId,
        isTravelAlternative: true,
        relaxedMinBreakUsed: bestTravelAlt.relaxedMinBreakUsed,
        requestedMinBreakMinutes: bestTravelAlt.relaxedMinBreakUsed ? minBreakMinutes : undefined,
      });
    }

    if (ownsBlocked && bestBlockedAlt && blockedAltId) {
      const blockedOvList = computeTimeOverlapCollisions(bestBlockedAlt.blocks, effectiveCtx);
      const blockedOvMin = blockedOvList.reduce((acc, o) => acc + o.overlapMinutes, 0);
      variants.push({
        id: blockedAltId,
        label: `Wariant ${slotNum}.${blockedAltId.split('-').pop()}`,
        tag:
          blockedOvList.length > 0
            ? `Z odblokowaniem godzin (kolizja ${blockedOvMin} min)`
            : bestBlockedAlt.omittedUnits.length === 0
            ? 'Pełny plan (narusza blokadę godzin)'
            : `Z odblokowaniem godzin (pomija ${bestBlockedAlt.omittedUnits.length})`,
        selections: bestBlockedAlt.selections,
        blocks: [...bestBlockedAlt.blocks].sort(
          (a, b) => a.day - b.day || a.startMin - b.startMin
        ),
        metrics: bestBlockedAlt.metrics,
        omittedUnits: bestBlockedAlt.omittedUnits,
        commuteShortfalls: bestBlockedAlt.commuteShortfalls,
        blockedHourOverrides: bestBlockedAlt.blockedHourOverrides,
        blockedParentId: baseId,
        isBlockedHourAlternative: true,
        timeOverlaps: blockedOvList.length > 0 ? blockedOvList : undefined,
        isOverlapAlternative: blockedOvList.length > 0 ? true : undefined,
        relaxedMinBreakUsed: bestBlockedAlt.relaxedMinBreakUsed,
        requestedMinBreakMinutes: bestBlockedAlt.relaxedMinBreakUsed ? minBreakMinutes : undefined,
      });
    }

    if (ownsOverlap && bestOverlapEntry && overlapAltId) {
      const ovCand = bestOverlapEntry.cand;
      const ovList = bestOverlapEntry.overlaps;
      const totalOvMin = ovList.reduce((acc, o) => acc + o.overlapMinutes, 0);
      variants.push({
        id: overlapAltId,
        label: `Wariant ${slotNum}.${overlapAltId.split('-').pop()}`,
        tag:
          ovList.length === 0
            ? 'Wszystkie przedmioty (0 kolizji)'
            : `Wszystkie przedmioty (kolizja ${totalOvMin} min)`,
        selections: ovCand.selections,
        blocks: [...ovCand.blocks].sort((a, b) => a.day - b.day || a.startMin - b.startMin),
        metrics: ovCand.metrics,
        omittedUnits: withNonInternalForcedOmitted(ovCand.omittedUnits),
        commuteShortfalls: ovCand.commuteShortfalls,
        timeOverlaps: ovList,
        overlapParentId: baseId,
        isOverlapAlternative: true,
        relaxedMinBreakUsed: ovCand.relaxedMinBreakUsed,
        requestedMinBreakMinutes: ovCand.relaxedMinBreakUsed ? minBreakMinutes : undefined,
      });
    }
  });

  const nTotal = rawVarsStrictHours.length;
  const totalCombinationsSpace = (
    rawVarsStrictHours.length > 0 ? rawVarsStrictHours : rawVarsRelaxedHours
  ).reduce((acc, v) => acc * v.options.length, 1);

  return {
    variants,
    stats: {
      totalVariables: nTotal + forcedOmittedUnits.length,
      totalCombinationsSpace,
      nodesVisited: totalNodes,
      prunedBranches: totalPruned,
      validFound: totalValid,
      variantsReturned: variants.length,
      elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
      isPartialFallback: pass1.isPartialFallback || forcedOmittedUnits.length > 0,
      searchExhausted: combinedExhausted,
      localSearchImprovements: totalImprovements,
    },
  };
}
