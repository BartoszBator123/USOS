export type DayIndex = 0 | 1 | 2 | 3 | 4 | 5; // 0 = Poniedziałek ... 5 = Sobota

export type OptimizationStrategy =
  | 'balanced'
  | 'min_gaps'
  | 'min_days'
  | 'late_start'
  | 'early_end';

export interface TimeMeeting {
  day: DayIndex;
  startMin: number; // Minutes from midnight, e.g. 495 = 08:15
  endMin: number;   // Minutes from midnight, e.g. 585 = 09:45
  room?: string;
  building?: string;
  frequency?: string;
}

export interface GroupOption {
  groupNumber: number;
  lecturer?: string;
  meetings: TimeMeeting[];
}

export interface CourseUnit {
  unitKey: string;       // Unique per course, e.g. "unit_wyklad" or USOS unit_id
  unitId?: number;
  classType: string;     // e.g. "Wykład", "Ćwiczenia", "Laboratorium"
  groups: GroupOption[];
}

export interface CourseData {
  id: string;            // USOS course code e.g. "1200-1CHMPCHAL2"
  name: string;
  faculty: string;
  profileUrl?: string;
  source: 'usos_live' | 'uw_reference';
  units: CourseUnit[];
  fetchError?: string;
}

export interface ScheduledBlock {
  courseId: string;
  courseName: string;
  unitKey: string;
  classType: string;
  groupNumber: number;
  lecturer?: string;
  day: DayIndex;
  startMin: number;
  endMin: number;
  room?: string;
  building?: string;
  colorIndex: number;
  locked?: boolean;
}

export interface ScheduleMetrics {
  totalMinutes: number;
  gapMinutes: number;
  activeDays: number;
  earliestStartMin: number;
  latestEndMin: number;
  dailyLoadStdDev: number;
  score: number;
}

export interface ScheduleVariant {
  id: string;
  label: string;
  tag: string;
  selections: Record<string, number>; // key: `${courseId}::${unitKey}` -> groupNumber
  blocks: ScheduledBlock[];
  metrics: ScheduleMetrics;
  omittedUnits: string[]; // Non-empty only if strict zero-conflict solution was impossible for all units
}

export interface SolverStats {
  totalVariables: number;
  totalCombinationsSpace: number;
  nodesVisited: number;
  prunedBranches: number;
  validFound: number;
  variantsReturned: number;
  elapsedMs: number;
  isPartialFallback: boolean;
}

export interface SolverResult {
  variants: ScheduleVariant[];
  stats: SolverStats;
}

export interface SolverConstraints {
  strategy: OptimizationStrategy;
  minBreakMinutes: number;
  pinnedGroups: Record<string, number>;      // `${courseId}::${unitKey}` -> groupNumber
  excludedGroups: Record<string, number[]>;  // `${courseId}::${unitKey}` -> groupNumbers[]
  dayStartLimits?: Partial<Record<DayIndex, number>>; // day -> earliest allowed startMin
  maxVariants: number;
}

export interface UsosTerm {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  isActive?: boolean;
}
