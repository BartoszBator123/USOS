export type DayIndex = 0 | 1 | 2 | 3 | 4 | 5; // 0 = Poniedziałek ... 5 = Sobota

export type OptimizationStrategy =
  | 'balanced'
  | 'min_collisions'
  | 'min_gaps'
  | 'min_days'
  | 'late_start'
  | 'early_end'
  | 'free_day';

export interface BlockedTimeSlot {
  id: string;
  day: DayIndex;
  startMin: number;
  endMin: number;
}

export type TravelModeOption = 'TRANSIT' | 'WALKING' | 'BICYCLING' | 'DRIVING';

export type WeekParity = 'every' | 'even' | 'odd';

export interface TimeMeeting {
  day: DayIndex;
  startMin: number; // Minutes from midnight, e.g. 495 = 08:15
  endMin: number;   // Minutes from midnight, e.g. 585 = 09:45
  room?: string;
  building?: string;
  frequency?: string;
  occurrenceDates?: string[]; // Concrete YYYY-MM-DD dates from multi-week USOS fetch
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
  frequency?: string;
  occurrenceDates?: string[];
  colorIndex: number;
  locked?: boolean;
  equivalentGroupNumbers?: number[];
}

export interface CommuteEdgeInfo {
  key: string;
  fromBuilding: string;
  toBuilding: string;
  day: DayIndex;
  departureMin: number;
  durationMinutes: number;
  distanceMeters?: number;
  localizedDuration?: string;
  travelMode: TravelModeOption;
  source: 'google_maps' | 'heuristic';
}

export type CommuteDurationMap = Record<string, CommuteEdgeInfo>;

export interface LunchBreakConfig {
  enabled: boolean;
  minMinutes: number;
  windowStartMin: number; // e.g. 12:00 = 720
  windowEndMin: number;   // e.g. 15:00 = 900
}

export interface CommuteShortfall {
  day: DayIndex;
  fromCourseName: string;
  fromClassType: string;
  fromBuilding: string;
  fromEndMin: number;
  toCourseName: string;
  toClassType: string;
  toBuilding: string;
  toStartMin: number;
  gapMinutes: number;
  travelMinutes: number;
  deficitMinutes: number;
  edgeKey: string;
  travelMode: TravelModeOption;
  source: 'google_maps' | 'heuristic';
}

export interface ScheduleMetrics {
  totalMinutes: number;
  gapMinutes: number;
  commuteMinutes: number;
  commuteShortfallCount: number;
  commuteShortfallMinutes: number;
  activeDays: number;
  singleClassDays: number;
  earliestStartMin: number;
  latestEndMin: number;
  dailyLoadStdDev: number;
  maxConsecutiveMinutes: number;
  lunchBreakSatisfiedDays: number;
  lunchBreakCheckedDays: number;
  score: number;
}

export interface BlockedHourOverride {
  courseName: string;
  classType: string;
  day: DayIndex;
  startMin: number;
  endMin: number;
  reason: string;
}

export interface TimeOverlapCollision {
  day: DayIndex;
  overlapMinutes: number;
  firstCourseName: string;
  firstClassType: string;
  firstGroupNumber: number;
  firstStartMin: number;
  firstEndMin: number;
  secondCourseName: string;
  secondClassType: string;
  secondGroupNumber: number;
  secondStartMin: number;
  secondEndMin: number;
  isLectureInvolved: boolean;
  overlappingDatesCount?: number;
  totalDatesCount?: number;
  overlapDates?: string[];
  dateRatio?: number;
  commuteExtraMinutes?: number;
  isEdgeOverlap?: boolean;
}

export interface ScheduleVariant {
  id: string;
  label: string;
  tag: string;
  selections: Record<string, number>; // key: `${courseId}::${unitKey}` -> groupNumber
  blocks: ScheduledBlock[];
  metrics: ScheduleMetrics;
  omittedUnits: string[]; // Non-empty only if strict zero-conflict solution was impossible for all units
  commuteShortfalls: CommuteShortfall[];
  shortfallParentId?: string;
  shortfallAltId?: string;
  isTravelAlternative?: boolean;
  blockedHourOverrides?: BlockedHourOverride[];
  blockedParentId?: string;
  blockedAltId?: string;
  isBlockedHourAlternative?: boolean;
  timeOverlaps?: TimeOverlapCollision[];
  overlapParentId?: string;
  overlapAltId?: string;
  isOverlapAlternative?: boolean;
  relaxedMinBreakUsed?: boolean;
  requestedMinBreakMinutes?: number;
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
  searchExhausted: boolean;
  localSearchImprovements: number;
}

export interface SolverResult {
  variants: ScheduleVariant[];
  stats: SolverStats;
}

export interface SolverConstraints {
  strategy: OptimizationStrategy;
  strategies?: OptimizationStrategy[];
  strategyWeights?: Partial<Record<OptimizationStrategy, number>>;
  freeDays?: DayIndex[];
  blockedTimeSlots?: BlockedTimeSlot[];
  minBreakMinutes: number;
  pinnedGroups: Record<string, number>;      // `${courseId}::${unitKey}` -> groupNumber
  excludedGroups: Record<string, number[]>;  // `${courseId}::${unitKey}` -> groupNumbers[]
  dayStartLimits?: Partial<Record<DayIndex, number>>; // day -> earliest allowed startMin
  priorityCourses?: string[];
  preferredLecturers?: string[];
  avoidedLecturers?: string[];
  useComfortHours?: boolean;
  morningThresholdMin?: number; // Active when useComfortHours is true (default 09:30 / 570)
  eveningThresholdMin?: number; // Active when useComfortHours is true (default 17:00 / 1020)
  maxConsecutiveMinutes?: number; // 0 = no limit
  lunchBreak?: LunchBreakConfig;
  useTravelTimes?: boolean;
  travelMode?: TravelModeOption;
  commuteMap?: CommuteDurationMap;
  maxVariants: number;
}

export interface UsosTerm {
  id: string;
  name: string;
  startDate: string;
  endDate: string;
  isActive?: boolean;
}
