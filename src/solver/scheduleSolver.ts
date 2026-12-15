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
  TravelModeOption,
} from '../types/schedule';
import {
  estimateHeuristicTravelMinutes,
  makeCommuteKey,
  normalizeBuildingName,
} from '../services/googleMapsTravel';
import {
  DAY_NAMES_PL,
  DAY_SHORT_PL,
  formatMinutes,
  meetingsTemporalOverlap,
  normalizeWeekParity,
} from '../utils/time';

// High safety guard limits: algorithm runs exhaustively until optimum or safety guard
const PASS1_TIME_BUDGET_MS = 240_000;
const PASS1_ELITE_CAP = 3000;
const SINGLE_OBJ_TIME_BUDGET_MS = 45_000;
const SINGLE_OBJ_NODE_LIMIT = 4_000_000;
const EPSILON_TIME_BUDGET_MS = 45_000;
const EPSILON_NODE_LIMIT = 4_000_000;
const PASS2_TIME_BUDGET_MS = 90_000;
const PASS2_ELITE_CAP = 1500;
const PASS3_TIME_BUDGET_MS = 60_000;
const PASS3_ELITE_CAP = 1000;
const LOCAL_SEARCH_BUDGET_MS = 45_000;
const SUBPASS_LOCAL_SEARCH_MS = 12_000;
const MAX_SEARCH_NODES = 15_000_000;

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

function groupOptionSymmetryKey(
  opt: GroupOption,
  blockedPenalty: number,
  lecturerPenalty: number
): string {
  const meetingSig = [...opt.meetings]
    .map((m) => {
      const datesKey =
        m.occurrenceDates && m.occurrenceDates.length > 0
          ? `@${m.occurrenceDates.join(',')}`
          : '';
      return `${m.day}:${m.startMin}-${m.endMin}:${normalizeBuildingName(m.building)}:${normalizeWeekParity(m.frequency)}${datesKey}`;
    })
    .sort()
    .join('|');
  return `${meetingSig}#bp=${blockedPenalty}#lp=${lecturerPenalty}`;
}

function computeOptionDayMasks(meetings: TimeMeeting[]): {
  evenDayMask: number;
  oddDayMask: number;
} {
  let evenDayMask = 0;
  let oddDayMask = 0;
  for (const m of meetings) {
    const p = normalizeWeekParity(m.frequency);
    const bit = 1 << m.day;
    if (p !== 'odd') evenDayMask |= bit;
    if (p !== 'even') oddDayMask |= bit;
  }
  return { evenDayMask, oddDayMask };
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

    const key = groupOptionSymmetryKey(g, penalty, lecturerPenalty);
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
      const { evenDayMask, oddDayMask } = computeOptionDayMasks(g.meetings);
      byKey.set(key, {
        groupNumber: g.groupNumber,
        equivalentGroupNumbers: [g.groupNumber],
        lecturer: g.lecturer,
        lecturerPenalty,
        meetings: g.meetings,
        blockedOverrides: overrides,
        blockedPenalty: penalty,
        evenDayMask,
        oddDayMask,
      });
    }
  }

  for (const opt of byKey.values()) {
    opt.equivalentGroupNumbers.sort((a, b) => a - b);
  }

  return Array.from(byKey.values()).sort(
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

  for (let i = 0; i < variables.length; i++) {
    const v = variables[i];
    const optIdx = chosenIdx[i];
    if (optIdx === undefined || optIdx < 0) {
      omittedUnits.push(`${v.courseName} (${v.classType})`);
      continue;
    }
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
  return {
    selections,
    blocks,
    metrics: computeMetrics(blocks, ctx, commuteShortfalls, blockedPenalty, lecturerPenalty),
    omittedUnits,
    commuteShortfalls,
    blockedHourOverrides,
    blockedPenalty,
    lecturerPenalty,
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

  const sorted = [...pool].sort((a, b) => a.metrics.score - b.metrics.score);
  const paretoFront = extractParetoFront(sorted, ctx);
  const keys = variables.map((v) => v.varKey);
  const chosen: RawCandidate[] = [sorted[0]];
  const chosenMaps: Array<Map<string, string>> = [getUnitTimeMap(sorted[0])];
  const usedSignatures = new Set<string>([candidateTimeSignature(sorted[0], keys)]);

  const weightedStrategies = [...ctx.strategies].sort(
    (a, b) => (ctx.strategyWeights[b] ?? 3) - (ctx.strategyWeights[a] ?? 3)
  );

  const priorityPickers: Array<(c: RawCandidate) => number> = [];
  for (const s of weightedStrategies) {
    if (s === 'min_collisions') {
      priorityPickers.push(
        (c) =>
          c.omittedUnits.length * 100000 +
          c.metrics.commuteShortfallCount * 2000 +
          c.metrics.commuteShortfallMinutes * 40 +
          c.metrics.score * 0.01
      );
    } else if (s === 'free_day' && ctx.freeDays.length > 0) {
      const freeSet = new Set(ctx.freeDays);
      priorityPickers.push((c) => {
        const occupied = new Set(c.blocks.filter((b) => freeSet.has(b.day)).map((b) => b.day)).size;
        return occupied * 100000 + c.metrics.score * 0.01;
      });
    } else if (s === 'min_days') {
      priorityPickers.push((c) => c.metrics.activeDays * 10000 + c.metrics.score * 0.01);
    } else if (s === 'min_gaps') {
      priorityPickers.push((c) => c.metrics.gapMinutes * 1000 + c.metrics.score * 0.01);
    } else if (s === 'late_start') {
      priorityPickers.push((c) => -c.metrics.earliestStartMin * 1000 + c.metrics.score * 0.01);
    } else if (s === 'early_end') {
      priorityPickers.push((c) => c.metrics.latestEndMin * 1000 + c.metrics.score * 0.01);
    }
  }

  const archetypePickers: Array<(c: RawCandidate) => number> = [
    ...priorityPickers,
    (c) => c.metrics.activeDays * 10000 + c.metrics.score * 0.01,
    (c) => c.metrics.gapMinutes * 1000 + c.metrics.score * 0.01,
    (c) => c.metrics.commuteMinutes * 1000 + c.metrics.score * 0.01,
    (c) => -c.metrics.earliestStartMin * 1000 + c.metrics.score * 0.01,
    (c) => c.metrics.latestEndMin * 1000 + c.metrics.score * 0.01,
    (c) => c.metrics.dailyLoadStdDev * 1000 + c.metrics.score * 0.01,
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
      const mmr = 0.56 * normQuality + 0.44 * normDiversity;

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

  const SAMPLES = 48;
  const perStrategySamples = new Map<OptimizationStrategy, number[]>();
  for (const s of ctx.strategies) perStrategySamples.set(s, []);

  // Deterministic PRNG for reproducible calibration
  let seed = 0x517cc1b7;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };

  for (let sample = 0; sample < SAMPLES; sample++) {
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
    if (blocks.length === 0) continue;

    const stats = computeParityAwareStats(blocks, ctx);
    const shortfalls = computeCommuteShortfalls(blocks, ctx);
    const shortMin = shortfalls.reduce((acc, x) => acc + x.deficitMinutes, 0);

    for (const s of ctx.strategies) {
      perStrategySamples
        .get(s)!
        .push(
          computeSingleStrategyPenalty(
            s,
            stats,
            shortfalls.length,
            shortMin,
            ctx.freeDays.length,
            ctx.morningThresholdMin !== null,
            ctx.eveningThresholdMin !== null
          )
        );
    }
  }

  const spreads: Array<{ s: OptimizationStrategy; spread: number }> = [];
  for (const s of ctx.strategies) {
    const arr = perStrategySamples.get(s)!.sort((a, b) => a - b);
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
  weightedScoreLB: number;
}

function computeClosedDaysPartialStats(
  orderedVars: DecisionVariable[],
  chosenIdx: number[],
  closedEvenMask: number,
  closedOddMask: number,
  ctx: EvalContext
): {
  gapFatigue: number;
  commuteMinutes: number;
  tightTransferPenalty: number;
  singleClassDays: number;
  shortfallCount: number;
  shortfallMinutes: number;
} {
  if (closedEvenMask === 0 && closedOddMask === 0) {
    return {
      gapFatigue: 0,
      commuteMinutes: 0,
      tightTransferPenalty: 0,
      singleClassDays: 0,
      shortfallCount: 0,
      shortfallMinutes: 0,
    };
  }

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

  const evenByDay: ScheduledBlock[][] = [[], [], [], [], [], []];
  const oddByDay: ScheduledBlock[][] = [[], [], [], [], [], []];

  for (let i = 0; i < orderedVars.length; i++) {
    const oi = chosenIdx[i];
    if (oi < 0) continue;
    const v = orderedVars[i];
    const opt = v.options[oi];
    for (const m of opt.meetings) {
      const p = normalizeWeekParity(m.frequency);
      const bit = 1 << m.day;
      const touchEven = p !== 'odd' && (closedEvenMask & bit) !== 0;
      const touchOdd = p !== 'even' && (closedOddMask & bit) !== 0;
      if (!touchEven && !touchOdd) continue;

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
      if (touchEven) evenByDay[m.day].push(blk);
      if (touchOdd) oddByDay[m.day].push(blk);
    }
  }

  for (let d = 0; d < 6; d++) {
    const bit = 1 << d;
    if ((closedEvenMask & bit) !== 0 && evenByDay[d].length > 0) {
      const frag = evaluateSingleDayFragment(evenByDay[d], ctx);
      eGapFat += frag.gapFatigue;
      eCom += frag.commuteMinutes;
      eTight += frag.tightTransferPenalty;
      eSingle += frag.singleClassDay;
      eShortCount += frag.shortfallCount;
      eShortMin += frag.shortfallMinutes;
    }
    if ((closedOddMask & bit) !== 0 && oddByDay[d].length > 0) {
      const frag = evaluateSingleDayFragment(oddByDay[d], ctx);
      oGapFat += frag.gapFatigue;
      oCom += frag.commuteMinutes;
      oTight += frag.tightTransferPenalty;
      oSingle += frag.singleClassDay;
      oShortCount += frag.shortfallCount;
      oShortMin += frag.shortfallMinutes;
    }
  }

  return {
    gapFatigue: Math.floor((eGapFat + oGapFat) / 2),
    commuteMinutes: Math.floor((eCom + oCom) / 2),
    tightTransferPenalty: Math.floor((eTight + oTight) / 2),
    singleClassDays: Math.floor((eSingle + oSingle) / 2),
    shortfallCount: Math.max(eShortCount, oShortCount),
    shortfallMinutes: Math.max(eShortMin, oShortMin),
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
  pendingOddMask = 63
): LowerBoundComponents {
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

    if ((state.evenMask & bit) !== 0) {
      eDays++;
      if (d < 5) eWeekdays++;
      const fs = state.evenFirstStart[d];
      const le = state.evenLastEnd[d];
      if (morningCut !== null && fs < morningCut) eEarly += morningCut - fs;
      if (fs < 720) eLateStart += 720 - fs;
      if (eveningCut !== null && le > eveningCut) eLate += le - eveningCut;
      if (le > 900) eEarlyEnd += le - 900;
      if (le > fs) eSpan += le - fs;
      if (isFree) {
        eFreeV++;
        eFreeB += state.evenDayBlocks[d];
        eFreeM += state.evenDayMins[d];
      }
    }

    if ((state.oddMask & bit) !== 0) {
      oDays++;
      if (d < 5) oWeekdays++;
      const fs = state.oddFirstStart[d];
      const le = state.oddLastEnd[d];
      if (morningCut !== null && fs < morningCut) oEarly += morningCut - fs;
      if (fs < 720) oLateStart += 720 - fs;
      if (eveningCut !== null && le > eveningCut) oLate += le - eveningCut;
      if (le > 900) oEarlyEnd += le - 900;
      if (le > fs) oSpan += le - fs;
      if (isFree) {
        oFreeV++;
        oFreeB += state.oddDayBlocks[d];
        oFreeM += state.oddDayMins[d];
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
    orderedVars && chosenIdx && (closedEvenMask !== 0 || closedOddMask !== 0)
      ? computeClosedDaysPartialStats(
          orderedVars,
          chosenIdx,
          closedEvenMask,
          closedOddMask,
          ctx
        )
      : {
          gapFatigue: 0,
          commuteMinutes: 0,
          tightTransferPenalty: 0,
          singleClassDays: 0,
          shortfallCount: 0,
          shortfallMinutes: 0,
        };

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

  let weightedScoreLB = state.blockedPenalty + state.lecturerPenalty;
  if (targetStrategy) {
    weightedScoreLB += singleLB(targetStrategy);
  } else {
    weightedScoreLB +=
      closed.commuteMinutes * 1.45 +
      closed.singleClassDays * 135 +
      closed.tightTransferPenalty +
      closed.shortfallMinutes * 0.4;

    for (const s of ctx.strategies) {
      weightedScoreLB +=
        singleLB(s) * ctx.strategyScales[s] * ctx.strategyCalibration[s];
    }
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

  for (const m of opt.meetings) {
    if (freeSet.has(m.day)) score += 1000;
    if (ctx.morningThresholdMin !== null && m.startMin < ctx.morningThresholdMin) {
      score += (ctx.morningThresholdMin - m.startMin) * 2;
    }
    if (ctx.eveningThresholdMin !== null && m.endMin > ctx.eveningThresholdMin) {
      score += (m.endMin - ctx.eveningThresholdMin) * 2;
    }
    const bNorm = normalizeBuildingName(m.building);

    // Check gaps/commutes caused against neighboring blocks on the same day
    for (let j = 0; j < allVars.length; j++) {
      if (j === varIdx || current[j] < 0) continue;
      const otherOpt = allVars[j].options[current[j]];
      for (const om of otherOpt.meetings) {
        if (om.day !== m.day || !meetingsTemporalOverlap(m, om)) continue;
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

  const sortedByScalar = [...seeds].sort((a, b) => a.metrics.score - b.metrics.score);
  const paretoFront = extractParetoFront(sortedByScalar, ctx);

  // 1. Seed from top overall scalar plans
  for (let i = 0; i < Math.min(12, sortedByScalar.length); i++) {
    addSeed(sortedByScalar[i]);
  }

  // 2. Seed extremes for each active strategy from Pareto front & full pool
  for (const s of ctx.strategies) {
    const metricSorted = [...seeds].sort((a, b) => {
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

  for (const s of seeds) {
    const sig = candidateTimeSignature(s, keys);
    const existing = bySig.get(sig);
    if (!existing || evalCand(s) < evalCand(existing)) {
      bySig.set(sig, s);
    }
  }

  let improvements = 0;
  const topSeeds = selectLocalSearchSeeds(seeds, ctx, keys);
  const { compat } = engine;

  const recordCandidate = (cand: RawCandidate) => {
    if (maxAllowedActiveDays !== undefined && cand.metrics.activeDays > maxAllowedActiveDays) {
      return;
    }
    const sig = candidateTimeSignature(cand, keys);
    const prev = bySig.get(sig);
    if (!prev || evalCand(cand) < evalCand(prev)) {
      bySig.set(sig, cand);
    }
  };

  for (const seed of topSeeds) {
    if (performance.now() > deadline) break;
    const current = [...seed.chosenOptIndices];
    let bestCand = seed;
    let bestObj = evalCand(seed);
    let bestUtility = candidateTotalUtility(current, orderedVars);
    let improved = true;
    let passes = 0;

    // 1. 1-opt steepest descent over compatible group swaps
    while (improved && passes < 10 && performance.now() <= deadline) {
      improved = false;
      passes++;

      for (let i = 0; i < n; i++) {
        if (allowOmitted && current[i] < 0) continue;
        const origOpt = current[i];
        const v = orderedVars[i];
        if (v.options.length <= 1) continue;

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
          const cand = buildBlocksForSelection(orderedVars, current, pinnedGroups, ctx);
          const candObj = evalCand(cand);
          if (candObj < bestObj) {
            bestCand = cand;
            bestObj = candObj;
            improved = true;
            improvements++;
            recordCandidate(cand);
          } else {
            current[i] = origOpt;
          }
        }
      }
    }

    // 2. Augmenting-path Chain Swap-Rescue (depth <= 7, multi-conflict resolution + k-for-1 replacement)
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
            let chainBudget = 25_000;

            const resolveAllConflicts = (depth: number): boolean => {
              if (chainBudget-- <= 0) return false;

              // Find all conflicts among currently placed variables involving locked set or pairs
              const activeConflicts: number[] = [];
              for (const lk of lockedVars) {
                const lOpt = trial[lk];
                if (lOpt < 0) continue;
                for (let j = 0; j < n; j++) {
                  if (trial[j] < 0 || j === lk) continue;
                  if (!isPairCompatibleBit(compat, lk, lOpt, j, trial[j])) {
                    if (lockedVars.has(j)) return false;
                    if (!activeConflicts.includes(j)) activeConflicts.push(j);
                  }
                }
              }

              if (activeConflicts.length === 0) return true;
              if (depth >= 7 || activeConflicts.length > 4) return false;

              // Prioritize relocating variable with fewest conflicts / highest options
              const tryVarIdx = activeConflicts[0];
              const origOpt = trial[tryVarIdx];
              const tv = orderedVars[tryVarIdx];
              lockedVars.add(tryVarIdx);

              for (let altOpt = 0; altOpt < tv.options.length; altOpt++) {
                if (altOpt === origOpt) continue;
                let okLocked = true;
                for (const lk of lockedVars) {
                  if (lk === tryVarIdx || trial[lk] < 0) continue;
                  if (!isPairCompatibleBit(compat, tryVarIdx, altOpt, lk, trial[lk])) {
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
              return false;
            };

            if (resolveAllConflicts(0)) {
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

            // General k-for-1 higher-utility replacement (replace 1 or more weaker vars with higher-priority var)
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

    // 3. Uncapped 2-opt pair swap
    if (performance.now() <= deadline) {
      for (let i = 0; i < n; i++) {
        if (current[i] < 0 || orderedVars[i].options.length <= 1) continue;
        for (let j = i + 1; j < n; j++) {
          if (current[j] < 0 || orderedVars[j].options.length <= 1) continue;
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
              const cand = buildBlocksForSelection(orderedVars, current, pinnedGroups, ctx);
              const candObj = evalCand(cand);
              if (candObj < bestObj) {
                bestCand = cand;
                bestObj = candObj;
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

    // 4. Smart Structural Cluster LNS (k <= 9, ranked by cost contribution, bitset MAC-3 & LB pruning)
    const multiOptionIndices: number[] = [];
    for (let i = 0; i < n; i++) {
      if ((current[i] >= 0 || allowOmitted) && orderedVars[i].options.length > 1) {
        multiOptionIndices.push(i);
      }
    }

    if (multiOptionIndices.length >= 3 && performance.now() <= deadline) {
      const contribScore = new Float64Array(n);
      for (let i = 0; i < n; i++) {
        contribScore[i] = computeVariableContributionScore(i, current[i], orderedVars, current, ctx);
      }

      const MAX_CLUSTER_K = 9;
      const neighborhoods: number[][] = [];
      const seenClusterKey = new Set<string>();
      const addCluster = (varsList: number[]) => {
        const unique = Array.from(new Set(varsList)).filter(
          (idx) => orderedVars[idx].options.length > 1
        );
        // Rank cluster members by highest cost/problem contribution before capping
        unique.sort((a, b) => contribScore[b] - contribScore[a]);
        const capped = unique.slice(0, MAX_CLUSTER_K);
        if (capped.length < 3) return;
        const key = [...capped].sort((a, b) => a - b).join(',');
        if (!seenClusterKey.has(key)) {
          seenClusterKey.add(key);
          neighborhoods.push(capped);
        }
      };

      // (a) Highest problem-contribution global cluster
      addCluster(multiOptionIndices);

      // (b) Day-of-week clusters: prioritize days with actual classes or gaps
      for (let day = 0; day < 6; day++) {
        const touchingCurrent: number[] = [];
        const touchingAny: number[] = [];
        for (const idx of multiOptionIndices) {
          const curOpt = current[idx];
          if (curOpt >= 0 && orderedVars[idx].options[curOpt].meetings.some((m) => m.day === day)) {
            touchingCurrent.push(idx);
          } else if (
            orderedVars[idx].options.some((o) => o.meetings.some((m) => m.day === day))
          ) {
            touchingAny.push(idx);
          }
        }
        addCluster([...touchingCurrent, ...touchingAny]);
      }

      // (c) Building/campus clusters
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

      // (d) Sliding cost-ordered neighborhood windows
      const rankedVars = [...multiOptionIndices].sort((a, b) => contribScore[b] - contribScore[a]);
      const rounds = Math.min(24, rankedVars.length);
      for (let r = 0; r < rounds; r++) {
        const cluster: number[] = [];
        for (let t = 0; t < Math.min(7, rankedVars.length); t++) {
          cluster.push(rankedVars[(r + t) % rankedVars.length]);
        }
        addCluster(cluster);
      }

      for (const freeVars of neighborhoods) {
        if (performance.now() > deadline) break;

        const freeSet = new Set(freeVars);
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
        const baseFixedState = createPartialBoundState();
        for (let f = 0; f < n; f++) {
          if (!freeSet.has(f) && current[f] >= 0) {
            fixedUtility += orderedVars[f].priorityWeight;
            pushOptionToBound(baseFixedState, orderedVars[f].options[current[f]]);
          }
        }

        const freeSuffixMaxUtil = new Array<number>(k + 1).fill(0);
        for (let p = k - 1; p >= 0; p--) {
          const hasValidReal = validPerFree[p].some((oi) => oi >= 0);
          freeSuffixMaxUtil[p] =
            freeSuffixMaxUtil[p + 1] +
            (hasValidReal ? orderedVars[freeVars[p]].priorityWeight : 0);
        }

        let freeDayMask = 0;
        for (const d of ctx.freeDays) freeDayMask |= 1 << d;

        let bestLnsCand: RawCandidate | null = null;
        let bestLnsUtility = bestUtility;
        let bestLnsObj = bestObj;
        const lnsAssign = new Array<number>(k).fill(-1);
        let lnsLeaves = 0;

        // Track active options inside LNS for simple lookahead pruning
        const lnsMiniDfs = (pos: number, curFreeUtil: number) => {
          if (lnsLeaves > 80_000 || performance.now() > deadline) return;
          if (fixedUtility + curFreeUtil + freeSuffixMaxUtil[pos] < bestLnsUtility) return;

          if (!evalOverride && fixedUtility + curFreeUtil + freeSuffixMaxUtil[pos] === bestLnsUtility) {
            const lb = computeAdmissibleLowerBound(baseFixedState, ctx, freeDayMask);
            if (
              maxAllowedActiveDays !== undefined &&
              lb.activeDays > maxAllowedActiveDays
            ) {
              return;
            }
            if (!allowOmitted && bestLnsObj < Infinity && lb.weightedScoreLB >= bestLnsObj) {
              return;
            }
          }

          if (pos === k) {
            lnsLeaves++;
            for (let p = 0; p < k; p++) {
              current[freeVars[p]] = lnsAssign[p];
            }
            const candUtility = fixedUtility + curFreeUtil;
            const cand = buildBlocksForSelection(orderedVars, current, pinnedGroups, ctx);
            recordCandidate(cand);
            const candObj = evalCand(cand);
            if (
              candUtility > bestLnsUtility ||
              (candUtility === bestLnsUtility && candObj < bestLnsObj)
            ) {
              bestLnsUtility = candUtility;
              bestLnsCand = cand;
              bestLnsObj = candObj;
            }
            return;
          }

          const varIdx = freeVars[pos];
          const domain = validPerFree[pos];
          for (const oi of domain) {
            let ok = true;
            if (oi >= 0) {
              for (let prev = 0; prev < pos; prev++) {
                const prevOpt = lnsAssign[prev];
                if (prevOpt >= 0 && !isPairCompatibleBit(compat, varIdx, oi, freeVars[prev], prevOpt)) {
                  ok = false;
                  break;
                }
              }
            }
            if (!ok) continue;
            lnsAssign[pos] = oi;
            if (oi >= 0) {
              const snap = pushOptionToBound(baseFixedState, orderedVars[varIdx].options[oi]);
              lnsMiniDfs(pos + 1, curFreeUtil + orderedVars[varIdx].priorityWeight);
              popOptionFromBound(baseFixedState, snap);
            } else {
              lnsMiniDfs(pos + 1, curFreeUtil);
            }
          }
        };

        lnsMiniDfs(0, 0);

        if (bestLnsCand) {
          const found: RawCandidate = bestLnsCand;
          bestCand = found;
          bestObj = evalCand(found);
          bestUtility = bestLnsUtility;
          for (let i = 0; i < n; i++) {
            current[i] = found.chosenOptIndices[i];
          }
          improvements++;
        } else {
          for (let p = 0; p < k; p++) {
            current[freeVars[p]] = savedFree[p];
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
  maxAllowedActiveDays?: number;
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

  const updateElitePool = (cand: RawCandidate) => {
    totalValidExplored++;
    if (!passOpts.targetSingleStrategy && passOpts.maxAllowedActiveDays === undefined) {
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

    if (passOpts.targetSingleStrategy) {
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

  // Dynamic value ordering: LCV conflict count + immediate preference fit delta
  const orderCandidateOptions = (pickVar: number): number[] => {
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
      // LCV: count remaining neighbor options pruned by choosing oi
      let lcvLoss = 0;
      const compatRow = compat[pickVar][oi];
      for (let u = 0; u < n; u++) {
        if (chosenIdx[u] !== -1 || u === pickVar) continue;
        const uW = wordsPerVar[u];
        const compU = compatRow[u];
        for (let w = 0; w < uW; w++) {
          const eliminated = avail[u][w] & ~compU[w];
          if (eliminated !== 0) lcvLoss += popcount32(eliminated);
        }
      }

      // Partial schedule fit: reward overlapping existing active days and low penalty
      let fitCost = opt.blockedPenalty + opt.lecturerPenalty;
      for (const m of opt.meetings) {
        const bit = 1 << m.day;
        if ((freeDayMask & bit) !== 0 && ctx.strategies.includes('free_day')) {
          fitCost += 800;
        }
        const parity = normalizeWeekParity(m.frequency);
        const alreadyOnDay =
          (parity !== 'odd' && (boundState.evenMask & bit) !== 0) ||
          (parity !== 'even' && (boundState.oddMask & bit) !== 0);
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
      oddPending
    );

    if (
      passOpts.maxAllowedActiveDays !== undefined &&
      lb.activeDays > passOpts.maxAllowedActiveDays
    ) {
      prunedBranches++;
      return;
    }

    if (passOpts.targetSingleStrategy) {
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

  const ac3Possible = runAc3Bitset(engine, avail);
  refreshDomainCounts();
  if (ac3Possible) {
    backtrackMrvMac(0);
  }

  let isPartialFallback = false;

  // Upgraded Collision Fallback: Dynamic MRV + Forward Checking + Eager Utility Upper Bound + Score Pruning
  if (
    eliteMap.size === 0 &&
    !passOpts.targetSingleStrategy &&
    passOpts.maxAllowedActiveDays === undefined
  ) {
    isPartialFallback = true;
    searchExhausted = true;
    avail = initDomainWords(orderedVars, wordsPerVar);
    refreshDomainCounts();

    let bestUtility = 0;
    let bestScoreAtBestUtility = Infinity;
    const partialDeadline = performance.now() + Math.min(180_000, timeBudgetMs);
    const PARTIAL_ELITE_CAP = Math.min(1500, eliteCap);
    let worstPartialScore = Infinity;
    const partialDecided = new Uint8Array(n); // 0 = undecided, 1 = assigned or intentionally omitted
    trailStack.length = 0;

    const updatePartialPool = (cand: RawCandidate) => {
      totalValidExplored++;
      updateParetoBuffer(cand);
      const sig = candidateTimeSignature(cand, keys);
      const existing = eliteMap.get(sig);
      if (existing) {
        if (cand.metrics.score < existing.metrics.score) {
          eliteMap.set(sig, cand);
        }
        return;
      }
      if (eliteMap.size < PARTIAL_ELITE_CAP) {
        eliteMap.set(sig, cand);
        if (eliteMap.size === PARTIAL_ELITE_CAP) {
          let maxS = -Infinity;
          for (const c of eliteMap.values()) {
            if (c.metrics.score > maxS) maxS = c.metrics.score;
          }
          worstPartialScore = maxS;
        }
        return;
      }
      if (cand.metrics.score < worstPartialScore) {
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
        worstPartialScore = nextMax;
      }
    };

    const partialBoundState = createPartialBoundState();

    function backtrackPartialMrv(currentUtility: number) {
      if (
        (nodesVisited & 255) === 0 &&
        (nodesVisited >= nodeLimit || performance.now() > partialDeadline) &&
        eliteMap.size > 0
      ) {
        searchExhausted = false;
        return;
      }

      // Tighter admissible utility upper bound: only undecided vars with >0 compatible options can add utility
      let remainingPossibleUtil = 0;
      let pickVar = -1;
      let minDom = Infinity;
      let bestPrio = -1;
      let bestDeg = -1;

      for (let i = 0; i < n; i++) {
        if (partialDecided[i]) continue;
        const d = domainCounts[i];
        if (d > 0) {
          remainingPossibleUtil += orderedVars[i].priorityWeight;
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

      if (currentUtility + remainingPossibleUtil < bestUtility) {
        prunedBranches++;
        return;
      }

      if (pickVar === -1) {
        if (currentUtility === 0) return;
        if (currentUtility > bestUtility) {
          bestUtility = currentUtility;
          bestScoreAtBestUtility = Infinity;
          eliteMap.clear();
          paretoMap.clear();
          worstPartialScore = Infinity;
        }
        if (currentUtility === bestUtility) {
          const cand = buildBlocksForSelection(orderedVars, chosenIdx, pinnedGroups, ctx);
          if (cand.metrics.score < bestScoreAtBestUtility) {
            bestScoreAtBestUtility = cand.metrics.score;
          }
          updatePartialPool(cand);
        }
        return;
      }

      // Prune dominated ties when upper bound can only equal bestUtility and score LB already exceeds best
      if (
        currentUtility + remainingPossibleUtil === bestUtility &&
        bestScoreAtBestUtility < Infinity
      ) {
        const lb = computeAdmissibleLowerBound(partialBoundState, ctx, freeDayMask);
        if (lb.weightedScoreLB > bestScoreAtBestUtility * 1.15) {
          prunedBranches++;
          return;
        }
      }

      const v = orderedVars[pickVar];
      partialDecided[pickVar] = 1;

      const optsOrder = orderCandidateOptions(pickVar);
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

      if (searchExhausted) {
        // Branch where pickVar is intentionally omitted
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

  if (passOpts.skipLocalSearch || mergedSeeds.length === 0) {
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
    passOpts.targetSingleStrategy ? singleGoalScore : undefined,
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
  const rawVarsStrictHours: DecisionVariable[] = [];
  const rawVarsRelaxedHours: DecisionVariable[] = [];
  const forcedOmittedUnits: string[] = [];
  let hasHourBlockedUnits = false;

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

  activeCourses.forEach((course, courseIdx) => {
    course.units.forEach((unit) => {
      const varKey = `${course.id}::${unit.unitKey}`;
      const excluded = new Set(excludedGroups[varKey] || []);
      const pinned = pinnedGroups[varKey];

      let baseGroups = unit.groups.filter((g) => {
        if (pinned !== undefined && g.groupNumber !== pinned) return false;
        if (excluded.has(g.groupNumber)) return false;
        if (internalGroupConflict(g.meetings, relaxedCtx)) return false;
        return true;
      });

      if (baseGroups.length === 0 && pinned !== undefined) {
        baseGroups = unit.groups.filter((g) => g.groupNumber === pinned);
      }

      if (baseGroups.length === 0) {
        forcedOmittedUnits.push(`${course.name} (${unit.classType})`);
        return;
      }

      const allCompressed = compressEquivalentOptions(
        course.name,
        unit.classType,
        baseGroups,
        dayStartLimits,
        blockedTimeSlots,
        relaxedCtx,
        anchorDays,
        anchorBuildings
      );

      const strictHourOpts = allCompressed.filter((opt) => opt.blockedPenalty === 0);
      const priorityWeight = computePriorityWeight(course.id, unit.classType, priorityCoursesSet);

      rawVarsRelaxedHours.push({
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
        rawVarsStrictHours.push({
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
        hasHourBlockedUnits = true;
        forcedOmittedUnits.push(`${course.name} (${unit.classType})`);
      }
    });
  });

  if (rawVarsStrictHours.length === 0 && rawVarsRelaxedHours.length === 0) {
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
    relaxedCtx.strategyCalibration = calibrateStrategyScales(
      rawVarsStrictHours,
      pinnedGroups,
      relaxedCtx
    );
  }

  let totalNodes = 0;
  let totalPruned = 0;
  let totalValid = 0;
  let totalImprovements = 0;
  let combinedExhausted = true;

  // Pass 1A: Main weighted multi-objective bitset MRV+MAC+LCV pass with live Pareto buffer
  const pass1 =
    rawVarsStrictHours.length > 0
      ? runBranchAndBoundPass(
          rawVarsStrictHours,
          pinnedGroups,
          relaxedCtx,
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

  const pass1PoolMap = new Map<string, RawCandidate>();
  const p1Keys = pass1.orderedVars.map((v) => v.varKey);
  const mergeIntoPool = (cands: RawCandidate[]) => {
    for (const c of cands) {
      const sig = candidateTimeSignature(c, p1Keys);
      const prev = pass1PoolMap.get(sig);
      if (!prev || c.metrics.score < prev.metrics.score) {
        pass1PoolMap.set(sig, c);
      }
    }
  };
  mergeIntoPool(pass1.polished);

  // Pass 1B: Dedicated exact single-objective passes (now INCLUDING min_gaps & min_collisions + Local Search)
  if (!pass1.isPartialFallback && rawVarsStrictHours.length > 1) {
    const exactTargets = activeStrategies.filter(
      (s) =>
        s === 'min_collisions' ||
        s === 'min_gaps' ||
        s === 'min_days' ||
        s === 'late_start' ||
        s === 'early_end' ||
        s === 'free_day'
    );
    if (exactTargets.length > 0 && (activeStrategies.length > 1 || !pass1.searchExhausted)) {
      const sortedTargets = [...exactTargets].sort(
        (a, b) => (strategyWeights[b] ?? 3) - (strategyWeights[a] ?? 3)
      );
      for (const target of sortedTargets) {
        const singlePass = runBranchAndBoundPass(
          rawVarsStrictHours,
          pinnedGroups,
          relaxedCtx,
          SINGLE_OBJ_TIME_BUDGET_MS,
          350,
          {
            targetSingleStrategy: target,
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

    // Pass 1C: Multi-level ε-constraint active-days sweep + LNS polish
    const minDaysFound =
      pass1.polished.length > 0
        ? Math.min(...pass1.polished.map((c) => c.metrics.activeDays))
        : 6;
    if (minDaysFound >= 1 && minDaysFound <= 4) {
      const epsThresholds = [minDaysFound];
      if (minDaysFound + 1 <= 5) epsThresholds.push(minDaysFound + 1);
      if (activeStrategies.includes('min_days') && minDaysFound + 2 <= 5) {
        epsThresholds.push(minDaysFound + 2);
      }
      for (const maxDays of epsThresholds) {
        const epsPass = runBranchAndBoundPass(
          rawVarsStrictHours,
          pinnedGroups,
          relaxedCtx,
          EPSILON_TIME_BUDGET_MS,
          350,
          {
            maxAllowedActiveDays: maxDays,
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
    }
  }

  const enrichedPass1Pool = Array.from(pass1PoolMap.values());
  const baseChosen =
    enrichedPass1Pool.length > 0
      ? selectDiverseCandidates(enrichedPass1Pool, pass1.orderedVars, maxVariants, relaxedCtx)
      : [];

  // Pass 3: Soft blocked-hours override .2 alternative when strict hours forced omissions
  const hasAnyHourRestrictions =
    blockedTimeSlots.length > 0 || Object.keys(dayStartLimits).length > 0;
  let relaxedHoursPool: RawCandidate[] = [];
  if (
    (hasHourBlockedUnits || (pass1.isPartialFallback && hasAnyHourRestrictions)) &&
    rawVarsRelaxedHours.length > 0
  ) {
    const pass3 = runBranchAndBoundPass(
      rawVarsRelaxedHours,
      pinnedGroups,
      relaxedCtx,
      PASS3_TIME_BUDGET_MS,
      PASS3_ELITE_CAP
    );
    totalNodes += pass3.nodesVisited;
    totalPruned += pass3.prunedBranches;
    totalValid += pass3.validFound;
    totalImprovements += pass3.localSearchImprovements;
    combinedExhausted = combinedExhausted && pass3.searchExhausted;
    relaxedHoursPool = pass3.polished.filter((c) => c.blockedHourOverrides.length > 0);
  }

  if (rawVarsStrictHours.length === 0 && relaxedHoursPool.length > 0) {
    const fallbackChosen = selectDiverseCandidates(
      relaxedHoursPool,
      rawVarsRelaxedHours,
      maxVariants,
      relaxedCtx
    );
    const variants: ScheduleVariant[] = fallbackChosen.map((cand, idx) => ({
      id: `variant-${idx + 1}`,
      label: `Wariant ${idx + 1}`,
      tag: 'Narusza wyłączone godziny',
      selections: cand.selections,
      blocks: [...cand.blocks].sort((a, b) => a.day - b.day || a.startMin - b.startMin),
      metrics: cand.metrics,
      omittedUnits: cand.omittedUnits,
      commuteShortfalls: cand.commuteShortfalls,
      blockedHourOverrides: cand.blockedHourOverrides,
      isBlockedHourAlternative: true,
    }));
    return {
      variants,
      stats: {
        totalVariables: rawVarsRelaxedHours.length,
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

  // Pass 2: Strict inter-building travel constraint alternative (.2)
  let strictZeroShortfallPool: RawCandidate[] = [];
  if (hasAnyShortfall) {
    const strictCtx: EvalContext = {
      ...relaxedCtx,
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
  }

  const keys = pass1.orderedVars.map((v) => v.varKey);
  const allKeys = rawVarsRelaxedHours.map((v) => v.varKey);
  const usedTags = new Set<string>();
  const alreadyEmitted = new Set<string>();
  const baseSignatures = baseChosen.map((c) => candidateTimeSignature(c, keys));

  const variants: ScheduleVariant[] = [];

  const withForcedOmitted = (omitted: string[]) =>
    forcedOmittedUnits.length > 0 ? [...forcedOmittedUnits, ...omitted] : omitted;

  let slotNum = 0;

  baseChosen.forEach((cand, idx) => {
    const candSig = baseSignatures[idx];
    if (alreadyEmitted.has(candSig)) {
      return;
    }

    slotNum++;
    alreadyEmitted.add(candSig);
    const baseTag = describeVariantTag(cand, slotNum - 1, baseChosen, usedTags, relaxedCtx);
    const candMap = getUnitTimeMap(cand);

    let bestTravelAlt: RawCandidate | null = null;
    let isPartialShortfallFix = false;
    if (useTravelTimes && cand.commuteShortfalls.length > 0) {
      const sameOrBetterCoverage = strictZeroShortfallPool.filter(
        (alt) => alt.omittedUnits.length <= cand.omittedUnits.length
      );
      const candidatePool =
        sameOrBetterCoverage.length > 0
          ? sameOrBetterCoverage
          : activeStrategies.includes('min_collisions')
          ? []
          : strictZeroShortfallPool;

      let bestAltRank = Infinity;
      for (const alt of candidatePool) {
        const sig = candidateTimeSignature(alt, keys);
        const alreadyEmittedPenalty = alreadyEmitted.has(sig) ? 5000 : 0;
        const dist = candidateTimeDistance(candMap, getUnitTimeMap(alt), keys);
        const rank = alt.metrics.score + dist * 75 + alreadyEmittedPenalty;
        if (rank < bestAltRank) {
          bestAltRank = rank;
          bestTravelAlt = alt;
        }
      }

      if (!bestTravelAlt) {
        const reducedPool = enrichedPass1Pool.filter(
          (alt) =>
            alt.omittedUnits.length <= cand.omittedUnits.length &&
            alt.metrics.commuteShortfallMinutes < cand.metrics.commuteShortfallMinutes
        );
        for (const alt of reducedPool) {
          const sig = candidateTimeSignature(alt, keys);
          const alreadyEmittedPenalty = alreadyEmitted.has(sig) ? 5000 : 0;
          const dist = candidateTimeDistance(candMap, getUnitTimeMap(alt), keys);
          const rank =
            alt.metrics.score +
            alt.metrics.commuteShortfallMinutes * 25 +
            dist * 75 +
            alreadyEmittedPenalty;
          if (rank < bestAltRank) {
            bestAltRank = rank;
            bestTravelAlt = alt;
            isPartialShortfallFix = true;
          }
        }
      }
    }

    let bestBlockedAlt: RawCandidate | null = null;
    if ((hasHourBlockedUnits || pass1.isPartialFallback) && relaxedHoursPool.length > 0) {
      const totalStrictOmitted = withForcedOmitted(cand.omittedUnits).length;
      const rescuingPool = relaxedHoursPool.filter(
        (alt) => alt.omittedUnits.length < totalStrictOmitted
      );
      let bestBlockedRank = Infinity;
      for (const alt of rescuingPool) {
        const sig = candidateTimeSignature(alt, allKeys);
        const alreadyEmittedPenalty = alreadyEmitted.has(sig) ? 5000 : 0;
        const dist = candidateTimeDistance(candMap, getUnitTimeMap(alt), allKeys);
        const rank = alt.metrics.score + dist * 75 + alreadyEmittedPenalty;
        if (rank < bestBlockedRank) {
          bestBlockedRank = rank;
          bestBlockedAlt = alt;
        }
      }
    }

    const hasSubVariants = Boolean(bestTravelAlt || bestBlockedAlt);
    if (!hasSubVariants) {
      variants.push({
        id: `variant-${slotNum}`,
        label: `Wariant ${slotNum}`,
        tag: baseTag,
        selections: cand.selections,
        blocks: [...cand.blocks].sort((a, b) => a.day - b.day || a.startMin - b.startMin),
        metrics: cand.metrics,
        omittedUnits: withForcedOmitted(cand.omittedUnits),
        commuteShortfalls: cand.commuteShortfalls,
      });
      return;
    }

    const id1 = `variant-${slotNum}-1`;
    let subIdx = 2;
    const travelAltId = bestTravelAlt ? `variant-${slotNum}-${subIdx++}` : undefined;
    const blockedAltId = bestBlockedAlt ? `variant-${slotNum}-${subIdx++}` : undefined;

    variants.push({
      id: id1,
      label: `Wariant ${slotNum}.1`,
      tag: baseTag,
      selections: cand.selections,
      blocks: [...cand.blocks].sort((a, b) => a.day - b.day || a.startMin - b.startMin),
      metrics: cand.metrics,
      omittedUnits: withForcedOmitted(cand.omittedUnits),
      commuteShortfalls: cand.commuteShortfalls,
      shortfallAltId: travelAltId,
      blockedAltId,
    });

    if (bestTravelAlt && travelAltId) {
      alreadyEmitted.add(candidateTimeSignature(bestTravelAlt, keys));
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
        shortfallParentId: id1,
        isTravelAlternative: true,
      });
    }

    if (bestBlockedAlt && blockedAltId) {
      alreadyEmitted.add(candidateTimeSignature(bestBlockedAlt, allKeys));
      variants.push({
        id: blockedAltId,
        label: `Wariant ${slotNum}.${blockedAltId.split('-').pop()}`,
        tag:
          bestBlockedAlt.omittedUnits.length === 0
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
        blockedParentId: id1,
        isBlockedHourAlternative: true,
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
