import {
  CourseData,
  DayIndex,
  GroupOption,
  OptimizationStrategy,
  ScheduledBlock,
  ScheduleMetrics,
  ScheduleVariant,
  SolverConstraints,
  SolverResult,
  TimeMeeting,
} from '../types/schedule';
import { formatMinutes } from '../utils/time';

interface DecisionVariable {
  varKey: string; // `${courseId}::${unitKey}`
  courseId: string;
  courseName: string;
  unitKey: string;
  classType: string;
  colorIndex: number;
  options: GroupOption[];
}

interface RawCandidate {
  selections: Record<string, number>;
  blocks: ScheduledBlock[];
  metrics: ScheduleMetrics;
  omittedUnits: string[];
}

function meetingsConflict(
  a: TimeMeeting[],
  b: TimeMeeting[],
  minBreakMinutes: number
): boolean {
  for (let i = 0; i < a.length; i++) {
    const ma = a[i];
    for (let j = 0; j < b.length; j++) {
      const mb = b[j];
      if (ma.day !== mb.day) continue;
      if (
        ma.startMin < mb.endMin + minBreakMinutes &&
        mb.startMin < ma.endMin + minBreakMinutes
      ) {
        return true;
      }
    }
  }
  return false;
}

function internalGroupConflict(meetings: TimeMeeting[], minBreakMinutes: number): boolean {
  for (let i = 0; i < meetings.length; i++) {
    for (let j = i + 1; j < meetings.length; j++) {
      const a = meetings[i];
      const b = meetings[j];
      if (a.day !== b.day) continue;
      if (
        a.startMin < b.endMin + minBreakMinutes &&
        b.startMin < a.endMin + minBreakMinutes
      ) {
        return true;
      }
    }
  }
  return false;
}

function computeMetrics(
  blocks: ScheduledBlock[],
  strategy: OptimizationStrategy
): ScheduleMetrics {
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
  let earlyMorningPenalty = 0;
  let lateEveningPenalty = 0;
  const dailyTotals: number[] = [];

  for (const dayBlocks of byDay.values()) {
    dayBlocks.sort((a, b) => a.startMin - b.startMin);
    let dayLoad = 0;
    for (let i = 0; i < dayBlocks.length; i++) {
      const cur = dayBlocks[i];
      dayLoad += cur.endMin - cur.startMin;
      if (i > 0) {
        const prev = dayBlocks[i - 1];
        const gap = Math.max(0, cur.startMin - prev.endMin);
        // Treat gaps >= 15 min as real idle wait time ("okienka")
        if (gap > 15) {
          gapMinutes += gap - 15;
        }
      }
    }
    dailyTotals.push(dayLoad);

    const firstStart = dayBlocks[0].startMin;
    const lastEnd = dayBlocks[dayBlocks.length - 1].endMin;
    if (firstStart < 9 * 60 + 30) {
      earlyMorningPenalty += 9 * 60 + 30 - firstStart;
    }
    if (lastEnd > 17 * 60) {
      lateEveningPenalty += lastEnd - 17 * 60;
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
  const dailyLoadStdDev = Math.round(Math.sqrt(variance));

  if (blocks.length === 0) {
    earliestStartMin = 0;
    latestEndMin = 0;
  }

  // Lower score is better (penalty minimization)
  let score = 0;
  switch (strategy) {
    case 'min_gaps':
      score = gapMinutes * 3.0 + activeDays * 45 + dailyLoadStdDev * 0.2;
      break;
    case 'min_days':
      score = activeDays * 260 + gapMinutes * 1.1 + lateEveningPenalty * 0.2;
      break;
    case 'late_start':
      score = earlyMorningPenalty * 2.6 + gapMinutes * 1.0 + activeDays * 40;
      break;
    case 'early_end':
      score = lateEveningPenalty * 2.4 + gapMinutes * 1.0 + activeDays * 40;
      break;
    case 'balanced':
    default:
      score =
        gapMinutes * 1.6 +
        activeDays * 85 +
        dailyLoadStdDev * 0.55 +
        earlyMorningPenalty * 0.45 +
        lateEveningPenalty * 0.45;
      break;
  }

  return {
    totalMinutes,
    gapMinutes,
    activeDays,
    earliestStartMin,
    latestEndMin,
    dailyLoadStdDev,
    score: Math.round(score),
  };
}

function buildBlocksForSelection(
  variables: DecisionVariable[],
  chosenOptionIdx: Map<string, number>,
  pinnedGroups: Record<string, number>
): { selections: Record<string, number>; blocks: ScheduledBlock[]; omittedUnits: string[] } {
  const selections: Record<string, number> = {};
  const blocks: ScheduledBlock[] = [];
  const omittedUnits: string[] = [];

  for (const v of variables) {
    const optIdx = chosenOptionIdx.get(v.varKey);
    if (optIdx === undefined || optIdx < 0) {
      omittedUnits.push(`${v.courseId} (${v.classType})`);
      continue;
    }
    const opt = v.options[optIdx];
    selections[v.varKey] = opt.groupNumber;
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
        colorIndex: v.colorIndex,
        locked: isLocked,
      });
    }
  }

  return { selections, blocks, omittedUnits };
}

function describeVariantTag(
  candidate: RawCandidate,
  index: number,
  allCandidates: RawCandidate[],
  usedTags: Set<string>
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

function getUnitTimeMap(cand: RawCandidate): Map<string, string> {
  const map = new Map<string, string[]>();
  for (const b of cand.blocks) {
    const k = `${b.courseId}::${b.unitKey}`;
    const list = map.get(k) || [];
    list.push(`${b.day}:${b.startMin}-${b.endMin}`);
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

function selectDiverseVariants(
  pool: RawCandidate[],
  variables: DecisionVariable[],
  maxVariants: number
): ScheduleVariant[] {
  if (pool.length === 0) return [];

  const sorted = [...pool].sort((a, b) => a.metrics.score - b.metrics.score);
  const keys = variables.map((v) => v.varKey);
  const chosen: RawCandidate[] = [sorted[0]];
  const chosenMaps: Array<Map<string, string>> = [getUnitTimeMap(sorted[0])];
  const usedSignatures = new Set<string>([candidateTimeSignature(sorted[0], keys)]);

  // Also ensure structural archetypes (min days / min gaps / latest morning / earliest end / balanced) get a chance
  const archetypePickers: Array<(c: RawCandidate) => number> = [
    (c) => c.metrics.activeDays * 1000 + c.metrics.score * 0.01,
    (c) => c.metrics.gapMinutes * 1000 + c.metrics.score * 0.01,
    (c) => -c.metrics.earliestStartMin * 1000 + c.metrics.score * 0.01,
    (c) => c.metrics.latestEndMin * 1000 + c.metrics.score * 0.01,
    (c) => c.metrics.dailyLoadStdDev * 1000 + c.metrics.score * 0.01,
  ];

  for (const keyFn of archetypePickers) {
    if (chosen.length >= maxVariants) break;
    const bestArch = [...sorted].sort((a, b) => keyFn(a) - keyFn(b))[0];
    if (!bestArch) continue;
    const sig = candidateTimeSignature(bestArch, keys);
    if (!usedSignatures.has(sig)) {
      usedSignatures.add(sig);
      chosen.push(bestArch);
      chosenMaps.push(getUnitTimeMap(bestArch));
    }
  }

  // Fill remaining slots using Maximal Marginal Relevance (score + time-layout diversity)
  const scoreMin = sorted[0].metrics.score;
  const scoreMax = sorted[sorted.length - 1].metrics.score;
  const scoreSpan = Math.max(1, scoreMax - scoreMin);

  while (chosen.length < maxVariants && chosen.length < sorted.length) {
    let bestCand: RawCandidate | null = null;
    let bestMap: Map<string, string> | null = null;
    let bestMmr = -Infinity;

    // Inspect top 400 candidates by score to stay super fast
    const limit = Math.min(sorted.length, 400);
    for (let i = 0; i < limit; i++) {
      const cand = sorted[i];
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
      const mmr = 0.48 * normQuality + 0.52 * normDiversity;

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

  const usedTags = new Set<string>();
  return chosen.map((cand, idx) => ({
    id: `variant-${idx + 1}`,
    label: `Wariant ${idx + 1}`,
    tag: describeVariantTag(cand, idx, chosen, usedTags),
    selections: cand.selections,
    blocks: cand.blocks.sort((a, b) => a.day - b.day || a.startMin - b.startMin),
    metrics: cand.metrics,
    omittedUnits: cand.omittedUnits,
  }));
}

export function solveSchedule(
  activeCourses: CourseData[],
  constraints: SolverConstraints
): SolverResult {
  const t0 = performance.now();
  const {
    strategy,
    minBreakMinutes,
    pinnedGroups,
    excludedGroups,
    dayStartLimits = {},
    maxVariants,
  } = constraints;

  // Build CSP decision variables from active courses
  const rawVars: DecisionVariable[] = [];
  const forcedOmittedUnits: string[] = [];

  activeCourses.forEach((course, courseIdx) => {
    course.units.forEach((unit) => {
      const varKey = `${course.id}::${unit.unitKey}`;
      const excluded = new Set(excludedGroups[varKey] || []);
      const pinned = pinnedGroups[varKey];

      let validOptions = unit.groups.filter((g) => {
        if (pinned !== undefined && g.groupNumber !== pinned) return false;
        if (excluded.has(g.groupNumber)) return false;
        if (internalGroupConflict(g.meetings, minBreakMinutes)) return false;
        // Enforce per-day earliest allowed start hour
        for (const m of g.meetings) {
          const minAllowed = dayStartLimits[m.day];
          if (minAllowed !== undefined && m.startMin < minAllowed) {
            return false;
          }
        }
        return true;
      });

      // Fallback if user pinned an excluded group — honor pin unless blocked by day start limit
      if (validOptions.length === 0 && pinned !== undefined) {
        validOptions = unit.groups.filter((g) => {
          if (g.groupNumber !== pinned) return false;
          for (const m of g.meetings) {
            const minAllowed = dayStartLimits[m.day];
            if (minAllowed !== undefined && m.startMin < minAllowed) {
              return false;
            }
          }
          return true;
        });
      }

      if (validOptions.length > 0) {
        rawVars.push({
          varKey,
          courseId: course.id,
          courseName: course.name,
          unitKey: unit.unitKey,
          classType: unit.classType,
          colorIndex: courseIdx,
          options: validOptions,
        });
      } else {
        forcedOmittedUnits.push(`${course.id} (${unit.classType})`);
      }
    });
  });

  if (rawVars.length === 0) {
    return {
      variants: [],
      stats: {
        totalVariables: 0,
        totalCombinationsSpace: 0,
        nodesVisited: 0,
        prunedBranches: 0,
        validFound: 0,
        variantsReturned: 0,
        elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
        isPartialFallback: forcedOmittedUnits.length > 0,
      },
    };
  }

  // Precompute compatibility bit-matrix: compatible[v1][o1][v2][o2] === true if disjoint
  // Also calculate degree (how many conflicts a variable can have) for MRV + Degree heuristic
  const n = rawVars.length;
  const totalCombinationsSpace = rawVars.reduce((acc, v) => acc * v.options.length, 1);

  const conflictCounts = new Array<number>(n).fill(0);
  const compat: boolean[][][][] = Array.from({ length: n }, (_, i) =>
    rawVars[i].options.map(() =>
      Array.from({ length: n }, (_, j) =>
        new Array<boolean>(rawVars[j].options.length).fill(true)
      )
    )
  );

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      for (let oi = 0; oi < rawVars[i].options.length; oi++) {
        for (let oj = 0; oj < rawVars[j].options.length; oj++) {
          const conflicts = meetingsConflict(
            rawVars[i].options[oi].meetings,
            rawVars[j].options[oj].meetings,
            minBreakMinutes
          );
          if (conflicts) {
            compat[i][oi][j][oj] = false;
            compat[j][oj][i][oi] = false;
            conflictCounts[i]++;
            conflictCounts[j]++;
          }
        }
      }
    }
  }

  // Sort variables by MRV (fewest options first), then highest conflict degree
  const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
    const diffLen = rawVars[a].options.length - rawVars[b].options.length;
    if (diffLen !== 0) return diffLen;
    return conflictCounts[b] - conflictCounts[a];
  });

  const orderedVars = order.map((idx) => rawVars[idx]);
  // Remap compat matrix to orderedVars indices
  const orderedCompat: boolean[][][][] = Array.from({ length: n }, (_, i) =>
    orderedVars[i].options.map((_, oi) =>
      Array.from({ length: n }, (_, j) =>
        orderedVars[j].options.map((__, oj) => compat[order[i]][oi][order[j]][oj])
      )
    )
  );

  let nodesVisited = 0;
  let prunedBranches = 0;
  const MAX_SOLUTIONS = 2500;
  const TIME_BUDGET_MS = 140;
  const deadline = t0 + TIME_BUDGET_MS;

  const solutions: RawCandidate[] = [];
  const chosenIdx = new Array<number>(n).fill(-1);

  // Domain mask for forward checking: available[varIdx][optIdx]
  const available: boolean[][] = orderedVars.map((v) =>
    new Array<boolean>(v.options.length).fill(true)
  );

  function backtrack(depth: number) {
    if (solutions.length >= MAX_SOLUTIONS) return;
    if ((nodesVisited & 63) === 0 && performance.now() > deadline && solutions.length > 0) {
      return;
    }

    if (depth === n) {
      const map = new Map<string, number>();
      for (let i = 0; i < n; i++) {
        map.set(orderedVars[i].varKey, chosenIdx[i]);
      }
      const { selections, blocks, omittedUnits } = buildBlocksForSelection(
        orderedVars,
        map,
        pinnedGroups
      );
      solutions.push({
        selections,
        blocks,
        metrics: computeMetrics(blocks, strategy),
        omittedUnits,
      });
      return;
    }

    const v = orderedVars[depth];
    for (let oi = 0; oi < v.options.length; oi++) {
      if (!available[depth][oi]) continue;
      nodesVisited++;

      // Forward check all unassigned variables (depth + 1 .. n - 1)
      const disabled: Array<[number, number]> = [];
      let wipeout = false;

      for (let next = depth + 1; next < n; next++) {
        let remaining = 0;
        const nextOpts = orderedVars[next].options.length;
        for (let oj = 0; oj < nextOpts; oj++) {
          if (!available[next][oj]) continue;
          if (!orderedCompat[depth][oi][next][oj]) {
            available[next][oj] = false;
            disabled.push([next, oj]);
          } else {
            remaining++;
          }
        }
        if (remaining === 0) {
          wipeout = true;
          break;
        }
      }

      if (!wipeout) {
        chosenIdx[depth] = oi;
        backtrack(depth + 1);
        chosenIdx[depth] = -1;
      } else {
        prunedBranches++;
      }

      // Restore forward-checked domain flags
      for (let k = 0; k < disabled.length; k++) {
        const [ni, nj] = disabled[k];
        available[ni][nj] = true;
      }
    }
  }

  backtrack(0);

  let isPartialFallback = false;

  // If NO zero-conflict assignment covers all 100% of units, run Max-Cardinality fallback
  if (solutions.length === 0) {
    isPartialFallback = true;
    let bestIncludedCount = 0;
    const partialDeadline = performance.now() + 100;

    function backtrackPartial(depth: number, includedCount: number) {
      if (solutions.length >= 400 && includedCount + (n - depth) <= bestIncludedCount) return;
      if ((nodesVisited & 63) === 0 && performance.now() > partialDeadline && solutions.length > 0) {
        return;
      }
      if (includedCount + (n - depth) < bestIncludedCount) {
        prunedBranches++;
        return;
      }

      if (depth === n) {
        if (includedCount === 0) return;
        if (includedCount > bestIncludedCount) {
          bestIncludedCount = includedCount;
          solutions.length = 0;
        }
        if (includedCount === bestIncludedCount && solutions.length < 400) {
          const map = new Map<string, number>();
          for (let i = 0; i < n; i++) {
            map.set(orderedVars[i].varKey, chosenIdx[i]);
          }
          const { selections, blocks, omittedUnits } = buildBlocksForSelection(
            orderedVars,
            map,
            pinnedGroups
          );
          solutions.push({
            selections,
            blocks,
            metrics: computeMetrics(blocks, strategy),
            omittedUnits,
          });
        }
        return;
      }

      const v = orderedVars[depth];
      for (let oi = 0; oi < v.options.length; oi++) {
        if (!available[depth][oi]) continue;
        nodesVisited++;

        const disabled: Array<[number, number]> = [];
        for (let next = depth + 1; next < n; next++) {
          const nextOpts = orderedVars[next].options.length;
          for (let oj = 0; oj < nextOpts; oj++) {
            if (available[next][oj] && !orderedCompat[depth][oi][next][oj]) {
              available[next][oj] = false;
              disabled.push([next, oj]);
            }
          }
        }

        chosenIdx[depth] = oi;
        backtrackPartial(depth + 1, includedCount + 1);
        chosenIdx[depth] = -1;

        for (let k = 0; k < disabled.length; k++) {
          const [ni, nj] = disabled[k];
          available[ni][nj] = true;
        }
      }

      // Option to omit this unit if full placement isn't possible
      chosenIdx[depth] = -1;
      backtrackPartial(depth + 1, includedCount);
    }

    backtrackPartial(0, 0);
  }

  const variants = selectDiverseVariants(solutions, orderedVars, maxVariants).map(
    (v) =>
      forcedOmittedUnits.length > 0
        ? { ...v, omittedUnits: [...forcedOmittedUnits, ...v.omittedUnits] }
        : v
  );

  return {
    variants,
    stats: {
      totalVariables: n + forcedOmittedUnits.length,
      totalCombinationsSpace,
      nodesVisited,
      prunedBranches,
      validFound: solutions.length,
      variantsReturned: variants.length,
      elapsedMs: Math.round((performance.now() - t0) * 10) / 10,
      isPartialFallback: isPartialFallback || forcedOmittedUnits.length > 0,
    },
  };
}
