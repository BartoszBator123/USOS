import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { APIProvider, useMapsLibrary } from '@vis.gl/react-google-maps';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  Clock,
  Loader2,
  Lock,
  Navigation,
  Plus,
  RefreshCw,
  RotateCcw,
  Star,
  Unlock,
  X,
} from 'lucide-react';
import { AlgorithmView } from './components/AlgorithmView';
import { CoursesPanel } from './components/CoursesPanel';
import { RoutePreviewModal } from './components/RoutePreviewModal';
import { TimetableGrid } from './components/TimetableGrid';
import { DEFAULT_SUBJECT_CODES } from './data/fallbackCourses';
import {
  DEFAULT_UW_TERMS,
  fetchUsosTerms,
  pickNearestTerm,
  pickTeachingWeekMonday,
  syncCoursesWithUsos,
} from './data/usosApi';
import {
  buildHeuristicCommuteMap,
  collectRelevantCommuteTransitions,
  fetchSingleRouteTravelTime,
  getDepartureBucketMin,
  isQuotaOrFatalMapsError,
} from './services/googleMapsTravel';
import { solveSchedule } from './solver/scheduleSolver';
import type {
  SolverWorkerRequest,
  SolverWorkerResponse,
} from './solver/solverWorker';
import {
  BlockedTimeSlot,
  CommuteDurationMap,
  CommuteEdgeInfo,
  CourseData,
  DayIndex,
  LunchBreakConfig,
  OptimizationStrategy,
  SolverConstraints,
  SolverResult,
  TravelModeOption,
  UsosTerm,
} from './types/schedule';
import {
  DAY_NAMES_PL,
  DAY_SHORT_PL,
  TRAVEL_MODE_LABELS_PL,
  formatDurationPl,
  formatMinutes,
} from './utils/time';

type ActiveView = 'timetable' | 'courses' | 'algorithm';
type ConnectionStatus = 'idle' | 'loading' | 'connected' | 'error';

const MAPS_API_KEY = (import.meta.env.VITE_GOOGLE_MAPS_API_KEY || '').trim();

const EMPTY_SOLVER_RESULT: SolverResult = {
  variants: [],
  stats: {
    totalVariables: 0,
    totalCombinationsSpace: 0,
    nodesVisited: 0,
    prunedBranches: 0,
    validFound: 0,
    variantsReturned: 0,
    elapsedMs: 0,
    isPartialFallback: false,
    searchExhausted: true,
    localSearchImprovements: 0,
  },
};

const STRATEGIES: Array<{ id: OptimizationStrategy; label: string }> = [
  { id: 'balanced', label: 'Zbalansowany' },
  { id: 'min_collisions', label: 'Najmniej kolizji' },
  { id: 'min_gaps', label: 'Minimum okienek' },
  { id: 'min_days', label: 'Najmniej dni' },
  { id: 'late_start', label: 'Późne poranki' },
  { id: 'early_end', label: 'Wcześniejsze końce' },
  { id: 'free_day', label: 'Dzień wolny' },
];

const WEIGHT_LABELS_PL: Record<number, string> = {
  1: 'Niska',
  2: 'Lekka',
  3: 'Średnia',
  4: 'Wysoka',
  5: 'Najwyższa',
};

const TRAVEL_MODES: TravelModeOption[] = ['TRANSIT', 'WALKING', 'BICYCLING', 'DRIVING'];

const MAX_CONSECUTIVE_OPTIONS = [
  { value: 0, label: 'Bez limitu' },
  { value: 180, label: 'Maks. 3 h' },
  { value: 270, label: 'Maks. 4 h 30 min' },
  { value: 360, label: 'Maks. 6 h' },
];

const LUNCH_OPTIONS = [
  { value: 0, label: 'Wyłączona' },
  { value: 30, label: '30 min' },
  { value: 45, label: '45 min' },
  { value: 60, label: '60 min' },
];

const LUNCH_WINDOW_OPTIONS = [
  { key: '11:00-14:00', label: '11:00–14:00', startMin: 11 * 60, endMin: 14 * 60 },
  { key: '12:00-15:00', label: '12:00–15:00', startMin: 12 * 60, endMin: 15 * 60 },
  { key: '13:00-16:00', label: '13:00–16:00', startMin: 13 * 60, endMin: 16 * 60 },
  { key: '11:30-15:30', label: '11:30–15:30', startMin: 11 * 60 + 30, endMin: 15 * 60 + 30 },
];

const MORNING_THRESHOLD_OPTIONS = [
  { value: 8 * 60 + 30, label: 'od 08:30' },
  { value: 9 * 60, label: 'od 09:00' },
  { value: 9 * 60 + 30, label: 'od 09:30' },
  { value: 10 * 60, label: 'od 10:00' },
  { value: 10 * 60 + 30, label: 'od 10:30' },
  { value: 11 * 60, label: 'od 11:00' },
  { value: 12 * 60, label: 'od 12:00' },
];

const EVENING_THRESHOLD_OPTIONS = [
  { value: 15 * 60, label: 'do 15:00' },
  { value: 16 * 60, label: 'do 16:00' },
  { value: 17 * 60, label: 'do 17:00' },
  { value: 18 * 60, label: 'do 18:00' },
  { value: 19 * 60, label: 'do 19:00' },
  { value: 20 * 60, label: 'do 20:00' },
];

const WEEKDAYS: DayIndex[] = [0, 1, 2, 3, 4];
const ALL_DAYS: DayIndex[] = [0, 1, 2, 3, 4, 5];

// 15-minute start options from 08:15 to 18:00 plus full-day exclusion (1440)
const START_HOUR_OPTIONS: Array<{ value: number; label: string }> = [
  ...Array.from({ length: (18 * 60 - (8 * 60 + 15)) / 15 + 1 }, (_, i) => {
    const mins = 8 * 60 + 15 + i * 15;
    return { value: mins, label: `od ${formatMinutes(mins)}` };
  }),
  { value: 24 * 60, label: 'Wolny dzień' },
];

// 15-minute slots from 08:00 to 21:30 for custom hour exclusions
const BLOCK_TIME_OPTIONS: number[] = Array.from(
  { length: (21 * 60 + 30 - 8 * 60) / 15 + 1 },
  (_, i) => 8 * 60 + i * 15
);

const STORAGE_KEY = 'planer_usos_uw_state_v2';

interface PersistedState {
  subjectCodes: string[];
  enabledCodes: string[];
  priorityCodes?: string[];
  strategy: OptimizationStrategy;
  strategies?: OptimizationStrategy[];
  strategyWeights?: Partial<Record<OptimizationStrategy, number>>;
  freeDays?: DayIndex[];
  blockedTimeSlots?: BlockedTimeSlot[];
  minBreakMinutes: number;
  pinnedGroups: Record<string, number>;
  excludedGroups: Record<string, number[]>;
  dayStartLimits?: Partial<Record<DayIndex, number>>;
  useTravelTimes?: boolean;
  travelMode?: TravelModeOption;
  maxConsecutiveMinutes?: number;
  lunchBreakMinutes?: number;
  lunchWindowKey?: string;
  useComfortHours?: boolean;
  morningThresholdMin?: number;
  eveningThresholdMin?: number;
  preferredLecturers?: string[];
  avoidedLecturers?: string[];
  defaultsVersion?: number;
}

function loadPersistedState(): PersistedState | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY) || localStorage.getItem('planer_usos_uw_state_v1');
    if (!raw) return null;
    return JSON.parse(raw) as PersistedState;
  } catch {
    return null;
  }
}

interface GoogleMapsCommuteSyncProps {
  activeCourses: CourseData[];
  travelMode: TravelModeOption;
  enabled: boolean;
  quotaExceeded: boolean;
  commuteMap: CommuteDurationMap;
  onUpdateCommuteMap: (updater: (prev: CommuteDurationMap) => CommuteDurationMap) => void;
  onStatusText: (text: string) => void;
}

const GoogleMapsCommuteSync: React.FC<GoogleMapsCommuteSyncProps> = ({
  activeCourses,
  travelMode,
  enabled,
  quotaExceeded,
  commuteMap,
  onUpdateCommuteMap,
  onStatusText,
}) => {
  const routesLib = useMapsLibrary('routes');
  const lastBatchKeyRef = useRef<string | null>(null);
  const fatalLatchedKeysRef = useRef<Set<string>>(new Set());
  const inFlightBatchRef = useRef<{ key: string; promise: Promise<void> } | null>(null);
  const commuteMapRef = useRef(commuteMap);
  commuteMapRef.current = commuteMap;
  const onUpdateRef = useRef(onUpdateCommuteMap);
  onUpdateRef.current = onUpdateCommuteMap;
  const onStatusRef = useRef(onStatusText);
  onStatusRef.current = onStatusText;

  const queries = useMemo(
    () => (enabled ? collectRelevantCommuteTransitions(activeCourses, travelMode) : []),
    [activeCourses, travelMode, enabled]
  );

  const queriesKey = useMemo(
    () => queries.map((q) => q.key).sort().join(','),
    [queries]
  );

  useEffect(() => {
    if (!enabled || queries.length === 0) {
      onStatusRef.current('');
      return;
    }

    // Seed heuristic values immediately so solver never waits on network
    const heuristics = buildHeuristicCommuteMap(queries);
    onUpdateRef.current((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const [k, v] of Object.entries(heuristics)) {
        if (!next[k]) {
          next[k] = v;
          changed = true;
        }
      }
      return changed ? next : prev;
    });

    if (!routesLib || quotaExceeded) {
      onStatusRef.current(
        quotaExceeded
          ? 'Limit Google Maps — użyto szacunków lokalnych'
          : 'Szacowanie lokalne dojazdów'
      );
      return;
    }

    const pending = queries.filter(
      (q) =>
        commuteMapRef.current[q.key]?.source !== 'google_maps' &&
        !fatalLatchedKeysRef.current.has(q.key)
    );

    if (pending.length === 0) {
      const liveCount = queries.filter(
        (q) => commuteMapRef.current[q.key]?.source === 'google_maps'
      ).length;
      if (liveCount > 0) {
        onStatusRef.current(`Google Maps: ${liveCount} tras (${TRAVEL_MODE_LABELS_PL[travelMode].toLowerCase()})`);
      }
      return;
    }

    const batchKey = `${travelMode}::${queriesKey}`;
    if (lastBatchKeyRef.current === batchKey) return;

    let cancelled = false;
    let activePromise: Promise<void>;

    if (inFlightBatchRef.current?.key === batchKey) {
      activePromise = inFlightBatchRef.current.promise;
    } else {
      onStatusRef.current(`Sprawdzanie ${pending.length} tras w Google Maps...`);
      activePromise = (async () => {
        const updates: CommuteDurationMap = {};
        let liveCount = 0;

        for (const q of pending) {
          if (fatalLatchedKeysRef.current.has(q.key)) continue;
          try {
            const info = await fetchSingleRouteTravelTime(routesLib, q);
            updates[q.key] = info;
            if (info.source === 'google_maps') liveCount++;
          } catch (err) {
            const { isQuota, isFatalClientError } = isQuotaOrFatalMapsError(err);
            if (isFatalClientError) {
              fatalLatchedKeysRef.current.add(q.key);
            }
            if (isQuota) {
              window.dispatchEvent(new CustomEvent('gmp-quota-exceeded'));
              break;
            }
          }
        }

        if (Object.keys(updates).length > 0) {
          onUpdateRef.current((prev) => ({ ...prev, ...updates }));
        }
        onStatusRef.current(
          liveCount > 0
            ? `Google Maps: pobrano ${liveCount} tras dla konkretnych godzin`
            : 'Użyto lokalnych szacunków dojazdów między budynkami'
        );
      })();
      inFlightBatchRef.current = { key: batchKey, promise: activePromise };
    }

    activePromise
      .then(() => {
        if (cancelled) return;
        if (inFlightBatchRef.current?.key === batchKey) {
          inFlightBatchRef.current = null;
        }
        lastBatchKeyRef.current = batchKey;
      })
      .catch(() => {
        if (cancelled) return;
        if (inFlightBatchRef.current?.key === batchKey) {
          inFlightBatchRef.current = null;
        }
        lastBatchKeyRef.current = batchKey;
      });

    return () => {
      cancelled = true;
    };
  }, [enabled, queries, queriesKey, routesLib, quotaExceeded, travelMode]);

  return null;
};

interface PlannerShellProps {
  hasMapsKey: boolean;
  quotaExceeded: boolean;
}

const PlannerShell: React.FC<PlannerShellProps> = ({ hasMapsKey, quotaExceeded }) => {
  const saved = useMemo(() => loadPersistedState(), []);

  const [activeView, setActiveView] = useState<ActiveView>('timetable');
  const [subjectCodes, setSubjectCodes] = useState<string[]>(
    saved?.subjectCodes?.length ? saved.subjectCodes : DEFAULT_SUBJECT_CODES
  );
  const [enabledCodes, setEnabledCodes] = useState<Set<string>>(
    () => new Set(saved?.enabledCodes?.length ? saved.enabledCodes : DEFAULT_SUBJECT_CODES)
  );
  const [priorityCodes, setPriorityCodes] = useState<Set<string>>(
    () => new Set(saved?.priorityCodes || [])
  );
  const initialDefaultTerm = useMemo(() => pickNearestTerm(DEFAULT_UW_TERMS), []);
  const [courses, setCourses] = useState<Record<string, CourseData>>({});
  const [terms, setTerms] = useState<UsosTerm[]>(DEFAULT_UW_TERMS);
  const [selectedTermId, setSelectedTermId] = useState<string>(initialDefaultTerm.id);
  const [weekMonday, setWeekMonday] = useState<string>(() =>
    pickTeachingWeekMonday(initialDefaultTerm)
  );

  const [strategies, setStrategies] = useState<OptimizationStrategy[]>(() => {
    const validIds = new Set<OptimizationStrategy>(STRATEGIES.map((s) => s.id));
    if (saved?.strategies && saved.strategies.length > 0) {
      const filtered = Array.from(new Set(saved.strategies.filter((s) => validIds.has(s))));
      if (filtered.length > 0) return filtered;
    }
    if (saved?.strategy && validIds.has(saved.strategy)) {
      return [saved.strategy];
    }
    return ['balanced'];
  });
  const [strategyWeights, setStrategyWeights] = useState<
    Partial<Record<OptimizationStrategy, number>>
  >(() => saved?.strategyWeights || {});
  const [freeDays, setFreeDays] = useState<DayIndex[]>(() =>
    Array.isArray(saved?.freeDays) ? saved.freeDays : []
  );
  const [freeDaysDropdownOpen, setFreeDaysDropdownOpen] = useState<boolean>(false);
  const [blockedTimeSlots, setBlockedTimeSlots] = useState<BlockedTimeSlot[]>(() =>
    Array.isArray(saved?.blockedTimeSlots) ? saved.blockedTimeSlots : []
  );
  const [draftBlockDay, setDraftBlockDay] = useState<DayIndex>(0);
  const [draftBlockStart, setDraftBlockStart] = useState<number>(12 * 60);
  const [draftBlockEnd, setDraftBlockEnd] = useState<number>(14 * 60);

  const [minBreakMinutes, setMinBreakMinutes] = useState<number>(
    typeof saved?.minBreakMinutes === 'number' ? saved.minBreakMinutes : 0
  );
  const [pinnedGroups, setPinnedGroups] = useState<Record<string, number>>(
    saved?.pinnedGroups || {}
  );
  const [excludedGroups, setExcludedGroups] = useState<Record<string, number[]>>(
    saved?.excludedGroups || {}
  );
  const [dayStartLimits, setDayStartLimits] = useState<Partial<Record<DayIndex, number>>>(
    saved?.dayStartLimits || {}
  );
  const [useTravelTimes, setUseTravelTimes] = useState<boolean>(
    typeof saved?.useTravelTimes === 'boolean' ? saved.useTravelTimes : true
  );
  // Google Maps is strictly OFF by default until the user opts in
  const [useGoogleMaps, setUseGoogleMaps] = useState<boolean>(false);
  const [travelMode, setTravelMode] = useState<TravelModeOption>(
    saved?.travelMode || 'TRANSIT'
  );
  const [maxConsecutiveMinutes, setMaxConsecutiveMinutes] = useState<number>(() => {
    if (typeof saved?.maxConsecutiveMinutes === 'number') {
      // One-time migration from previous auto-saved default (270 -> 0 = Bez limitu)
      if ((!saved.defaultsVersion || saved.defaultsVersion < 3) && saved.maxConsecutiveMinutes === 270) {
        return 0;
      }
      return saved.maxConsecutiveMinutes;
    }
    return 0;
  });
  const [lunchBreakMinutes, setLunchBreakMinutes] = useState<number>(
    typeof saved?.lunchBreakMinutes === 'number' ? saved.lunchBreakMinutes : 0
  );
  const [lunchWindowKey, setLunchWindowKey] = useState<string>(
    saved?.lunchWindowKey || '12:00-15:00'
  );
  const [useComfortHours, setUseComfortHours] = useState<boolean>(
    typeof saved?.useComfortHours === 'boolean' ? saved.useComfortHours : false
  );
  const [morningThresholdMin, setMorningThresholdMin] = useState<number>(
    typeof saved?.morningThresholdMin === 'number' ? saved.morningThresholdMin : 9 * 60 + 30
  );
  const [eveningThresholdMin, setEveningThresholdMin] = useState<number>(
    typeof saved?.eveningThresholdMin === 'number' ? saved.eveningThresholdMin : 17 * 60
  );
  const [preferredLecturers, setPreferredLecturers] = useState<string[]>(() =>
    Array.isArray(saved?.preferredLecturers) ? saved.preferredLecturers : []
  );
  const [avoidedLecturers, setAvoidedLecturers] = useState<string[]>(() =>
    Array.isArray(saved?.avoidedLecturers) ? saved.avoidedLecturers : []
  );

  const [commuteMap, setCommuteMap] = useState<CommuteDurationMap>({});
  const [mapsStatusText, setMapsStatusText] = useState<string>('');
  const [inspectedEdge, setInspectedEdge] = useState<CommuteEdgeInfo | null>(null);

  const [activeVariantId, setActiveVariantId] = useState<string>('variant-1');
  const [hasGeneratedPlan, setHasGeneratedPlan] = useState<boolean>(false);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('idle');
  const [isSyncing, setIsSyncing] = useState<boolean>(false);
  const [syncNotice, setSyncNotice] = useState<string>(
    'Gotowy do pobrania terminów z USOS API UW.'
  );
  const [solveTick, setSolveTick] = useState<number>(0);
  const [solverResult, setSolverResult] = useState<SolverResult>(EMPTY_SOLVER_RESULT);
  const [isSolving, setIsSolving] = useState<boolean>(false);
  const [solverElapsedSec, setSolverElapsedSec] = useState<number>(0);
  const [solverError, setSolverError] = useState<string | null>(null);
  const solverWorkerRef = useRef<Worker | null>(null);
  const solverRequestIdRef = useRef<number>(0);
  const userPickedTermRef = useRef<boolean>(false);

  // Persist user preferences locally
  useEffect(() => {
    try {
      const payload: PersistedState = {
        subjectCodes,
        enabledCodes: Array.from(enabledCodes),
        priorityCodes: Array.from(priorityCodes),
        strategy: strategies[0] || 'balanced',
        strategies,
        strategyWeights,
        freeDays,
        blockedTimeSlots,
        minBreakMinutes,
        pinnedGroups,
        excludedGroups,
        dayStartLimits,
        useTravelTimes,
        travelMode,
        maxConsecutiveMinutes,
        lunchBreakMinutes,
        lunchWindowKey,
        useComfortHours,
        morningThresholdMin,
        eveningThresholdMin,
        preferredLecturers,
        avoidedLecturers,
        defaultsVersion: 3,
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage quota errors
    }
  }, [
    subjectCodes,
    enabledCodes,
    priorityCodes,
    strategies,
    strategyWeights,
    freeDays,
    blockedTimeSlots,
    minBreakMinutes,
    pinnedGroups,
    excludedGroups,
    dayStartLimits,
    useTravelTimes,
    travelMode,
    maxConsecutiveMinutes,
    lunchBreakMinutes,
    lunchWindowKey,
    useComfortHours,
    morningThresholdMin,
    eveningThresholdMin,
    preferredLecturers,
    avoidedLecturers,
  ]);

  // Manual USOS fetch (never runs automatically on page visit)
  const handleFetchUsos = async (termOverride?: string, mondayOverride?: string) => {
    setIsSyncing(true);
    setConnectionStatus('loading');
    setSyncNotice('Łączenie z usosapps.uw.edu.pl...');

    // If user hasn't explicitly chosen a term yet, pick the active UW term with live classes
    if (!termOverride && !userPickedTermRef.current) {
      const { terms: loadedTerms, live: termsLive } = await fetchUsosTerms();
      setTerms(loadedTerms);

      if (!termsLive) {
        setIsSyncing(false);
        setConnectionStatus('error');
        setCourses({});
        setSyncNotice('brak połączeń z usos');
        return;
      }

      const todayIso = new Date().toISOString().slice(0, 10);
      const currentOrLatest = pickNearestTerm(loadedTerms, todayIso);

      if (!currentOrLatest) {
        setIsSyncing(false);
        setConnectionStatus('error');
        setCourses({});
        setSyncNotice('brak połączeń z usos');
        return;
      }

      let chosenTerm = currentOrLatest;
      let chosenMonday = pickTeachingWeekMonday(currentOrLatest);
      let result = await syncCoursesWithUsos(subjectCodes, chosenTerm.id, chosenMonday);

      if (result.networkReachable && result.liveCoursesCount === 0) {
        const todayMs = new Date(`${todayIso}T12:00:00`).getTime();
        const candidateTerms = [...loadedTerms]
          .filter((t) => t.id !== currentOrLatest.id)
          .sort((a, b) => {
            const dist = (t: UsosTerm) => {
              const s = new Date(`${t.startDate}T12:00:00`).getTime();
              const e = new Date(`${t.endDate}T12:00:00`).getTime();
              if (!Number.isFinite(s) || !Number.isFinite(e)) return Infinity;
              return todayMs < s ? s - todayMs : todayMs > e ? todayMs - e : 0;
            };
            return dist(a) - dist(b);
          })
          .slice(0, 5);
        for (const altTerm of candidateTerms) {
          const altMonday = pickTeachingWeekMonday(altTerm);
          const altRes = await syncCoursesWithUsos(subjectCodes, altTerm.id, altMonday);
          if (altRes.liveCoursesCount > 0) {
            chosenTerm = altTerm;
            chosenMonday = altMonday;
            result = altRes;
            break;
          }
        }
      }

      setSelectedTermId(chosenTerm.id);
      setWeekMonday(chosenMonday);
      setIsSyncing(false);

      if (!result.networkReachable) {
        setConnectionStatus('error');
        setCourses({});
        setSyncNotice('brak połączeń z usos');
        return;
      }

      setConnectionStatus('connected');
      setCourses(result.courses);
      setHasGeneratedPlan(true);
      setActiveVariantId('variant-1');
      if (result.liveCoursesCount > 0) {
        setSyncNotice(
          `USOS API UW (${chosenTerm.id}) · Pobrano ${result.liveCoursesCount}/${subjectCodes.length} przedmiotów`
        );
      } else {
        setSyncNotice(
          `Połączono z USOS API UW (${chosenTerm.id}), brak zajęć w tygodniu od ${chosenMonday}`
        );
      }
      return;
    }

    const termToUse = termOverride || selectedTermId;
    const mondayToUse = mondayOverride || weekMonday;
    setSyncNotice(`Łączenie z usosapps.uw.edu.pl (${termToUse})...`);

    const result = await syncCoursesWithUsos(subjectCodes, termToUse, mondayToUse);
    setIsSyncing(false);

    if (!result.networkReachable) {
      setConnectionStatus('error');
      setCourses({});
      setSyncNotice('brak połączeń z usos');
      return;
    }

    setConnectionStatus('connected');
    setCourses(result.courses);
    setHasGeneratedPlan(true);
    setActiveVariantId('variant-1');

    if (result.liveCoursesCount > 0) {
      setSyncNotice(
        `USOS API UW (${termToUse}) · Pobrano na żywo: ${result.liveCoursesCount}/${subjectCodes.length} przedmiotów`
      );
    } else {
      setSyncNotice(
        `Połączono z USOS API UW (${termToUse}), brak zajęć w tygodniu od ${mondayToUse}`
      );
    }
  };

  const handleGeneratePlan = async () => {
    setActiveVariantId('variant-1');
    setActiveView('timetable');
    if (connectionStatus !== 'connected' || Object.keys(courses).length === 0) {
      await handleFetchUsos();
      return;
    }
    setHasGeneratedPlan(true);
    setSolveTick((t) => t + 1);
  };

  const activeCoursesList = useMemo(() => {
    return subjectCodes
      .filter((code) => enabledCodes.has(code))
      .map((code) => courses[code])
      .filter((c): c is CourseData => Boolean(c) && c.units.length > 0);
  }, [subjectCodes, enabledCodes, courses]);

  // Seed local UW faculty travel estimates whenever travel analysis is enabled without active Google Maps
  useEffect(() => {
    if (!hasGeneratedPlan || !useTravelTimes || activeCoursesList.length === 0) return;
    if (hasMapsKey && useGoogleMaps && !quotaExceeded) return;
    const queries = collectRelevantCommuteTransitions(activeCoursesList, travelMode);
    if (queries.length === 0) return;
    const heuristics = buildHeuristicCommuteMap(queries);
    setCommuteMap((prev) => {
      const next = { ...prev };
      for (const [k, v] of Object.entries(heuristics)) {
        if (!next[k] || !useGoogleMaps) {
          next[k] = v;
        }
      }
      return next;
    });
  }, [hasGeneratedPlan, hasMapsKey, useGoogleMaps, quotaExceeded, useTravelTimes, activeCoursesList, travelMode]);

  const effectiveCommuteMap = useMemo(() => {
    if (!useTravelTimes) return {};
    if (useGoogleMaps && hasMapsKey && !quotaExceeded) {
      return commuteMap;
    }
    // In non-Google-Maps mode, enforce pure local UW coordinate estimates
    const filtered: CommuteDurationMap = {};
    for (const [k, v] of Object.entries(commuteMap)) {
      if (v.source === 'heuristic') {
        filtered[k] = v;
      }
    }
    return filtered;
  }, [useTravelTimes, useGoogleMaps, hasMapsKey, quotaExceeded, commuteMap]);

  const lunchBreakConfig: LunchBreakConfig = useMemo(() => {
    const win =
      LUNCH_WINDOW_OPTIONS.find((w) => w.key === lunchWindowKey) || LUNCH_WINDOW_OPTIONS[1];
    return {
      enabled: lunchBreakMinutes > 0,
      minMinutes: lunchBreakMinutes,
      windowStartMin: win.startMin,
      windowEndMin: win.endMin,
    };
  }, [lunchBreakMinutes, lunchWindowKey]);

  const priorityCoursesArr = useMemo(() => Array.from(priorityCodes), [priorityCodes]);

  const solverConstraints: SolverConstraints = useMemo(
    () => ({
      strategy: strategies[0] || 'balanced',
      strategies,
      strategyWeights,
      freeDays: strategies.includes('free_day') ? freeDays : [],
      blockedTimeSlots,
      minBreakMinutes,
      pinnedGroups,
      excludedGroups,
      dayStartLimits,
      priorityCourses: priorityCoursesArr,
      preferredLecturers,
      avoidedLecturers,
      useComfortHours,
      morningThresholdMin: useComfortHours ? morningThresholdMin : undefined,
      eveningThresholdMin: useComfortHours ? eveningThresholdMin : undefined,
      maxConsecutiveMinutes,
      lunchBreak: lunchBreakConfig,
      useTravelTimes,
      travelMode,
      commuteMap: effectiveCommuteMap,
      maxVariants: 6,
    }),
    [
      strategies,
      strategyWeights,
      freeDays,
      blockedTimeSlots,
      minBreakMinutes,
      pinnedGroups,
      excludedGroups,
      dayStartLimits,
      priorityCoursesArr,
      preferredLecturers,
      avoidedLecturers,
      useComfortHours,
      morningThresholdMin,
      eveningThresholdMin,
      maxConsecutiveMinutes,
      lunchBreakConfig,
      useTravelTimes,
      travelMode,
      effectiveCommuteMap,
    ]
  );

  // Run solver asynchronously in Web Worker so UI and loading spinner never freeze
  useEffect(() => {
    void solveTick;
    if (!hasGeneratedPlan || activeCoursesList.length === 0) {
      if (solverWorkerRef.current) {
        solverWorkerRef.current.terminate();
        solverWorkerRef.current = null;
      }
      setIsSolving(false);
      setSolverElapsedSec(0);
      setSolverError(null);
      setSolverResult(EMPTY_SOLVER_RESULT);
      return;
    }

    if (solverWorkerRef.current) {
      solverWorkerRef.current.terminate();
      solverWorkerRef.current = null;
    }

    const requestId = ++solverRequestIdRef.current;
    setIsSolving(true);
    setSolverElapsedSec(0);
    setSolverError(null);

    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      if (solverRequestIdRef.current === requestId) {
        setSolverElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
      }
    }, 500);

    const finishWithSyncFallback = () => {
      try {
        const res = solveSchedule(activeCoursesList, solverConstraints);
        if (solverRequestIdRef.current !== requestId) return;
        setSolverResult(res);
      } catch (err) {
        if (solverRequestIdRef.current !== requestId) return;
        setSolverError(err instanceof Error ? err.message : 'Błąd układania planu');
      } finally {
        if (solverRequestIdRef.current === requestId) {
          window.clearInterval(timer);
          setIsSolving(false);
        }
      }
    };

    if (typeof Worker !== 'undefined') {
      try {
        const worker = new Worker(new URL('./solver/solverWorker.ts', import.meta.url), {
          type: 'module',
        });
        solverWorkerRef.current = worker;

        worker.onmessage = (event: MessageEvent<SolverWorkerResponse>) => {
          const payload = event.data;
          if (payload.requestId !== solverRequestIdRef.current) return;
          window.clearInterval(timer);
          worker.terminate();
          if (solverWorkerRef.current === worker) {
            solverWorkerRef.current = null;
          }
          if (payload.result) {
            setSolverResult(payload.result);
          } else {
            setSolverError(payload.error || 'Nie udało się wygenerować planu');
          }
          setIsSolving(false);
        };

        worker.onerror = () => {
          if (solverRequestIdRef.current !== requestId) return;
          worker.terminate();
          if (solverWorkerRef.current === worker) {
            solverWorkerRef.current = null;
          }
          finishWithSyncFallback();
        };

        const req: SolverWorkerRequest = {
          requestId,
          courses: activeCoursesList,
          constraints: solverConstraints,
        };
        worker.postMessage(req);

        return () => {
          window.clearInterval(timer);
          worker.terminate();
          if (solverWorkerRef.current === worker) {
            solverWorkerRef.current = null;
          }
        };
      } catch {
        const fallbackTimer = window.setTimeout(finishWithSyncFallback, 20);
        return () => {
          window.clearInterval(timer);
          window.clearTimeout(fallbackTimer);
        };
      }
    }

    const fallbackTimer = window.setTimeout(finishWithSyncFallback, 20);
    return () => {
      window.clearInterval(timer);
      window.clearTimeout(fallbackTimer);
    };
  }, [hasGeneratedPlan, activeCoursesList, solverConstraints, solveTick]);

  const activeVariant = useMemo(() => {
    return (
      solverResult.variants.find((v) => v.id === activeVariantId) ||
      solverResult.variants[0] ||
      null
    );
  }, [solverResult.variants, activeVariantId]);

  const activeCommuteEdges = useMemo(() => {
    return Object.values(effectiveCommuteMap).filter((e) => e.travelMode === travelMode);
  }, [effectiveCommuteMap, travelMode]);

  const handleUpdateCommuteMap = useCallback(
    (updater: (prev: CommuteDurationMap) => CommuteDurationMap) => {
      setCommuteMap(updater);
    },
    []
  );

  const handleToggleGoogleMaps = (checked: boolean) => {
    setUseGoogleMaps(checked);
    if (checked) {
      setUseTravelTimes(true);
    } else {
      setMapsStatusText('');
    }
    setActiveVariantId('variant-1');
    setSolveTick((t) => t + 1);
  };

  const handleTermChange = (termId: string) => {
    userPickedTermRef.current = true;
    setSelectedTermId(termId);
    const termObj = terms.find((t) => t.id === termId);
    if (termObj) {
      setWeekMonday(pickTeachingWeekMonday(termObj));
    }
  };

  const handleToggleCourse = (code: string) => {
    setEnabledCodes((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  };

  const handleTogglePriorityCourse = (code: string) => {
    setPriorityCodes((prev) => {
      const next = new Set(prev);
      if (next.has(code)) next.delete(code);
      else next.add(code);
      return next;
    });
  };

  const handleTogglePreferredLecturer = (name: string) => {
    const norm = name.trim().toLowerCase();
    setAvoidedLecturers((prev) => prev.filter((l) => l.trim().toLowerCase() !== norm));
    setPreferredLecturers((prev) =>
      prev.some((l) => l.trim().toLowerCase() === norm)
        ? prev.filter((l) => l.trim().toLowerCase() !== norm)
        : [...prev, name]
    );
    setActiveVariantId('variant-1');
  };

  const handleToggleAvoidedLecturer = (name: string) => {
    const norm = name.trim().toLowerCase();
    setPreferredLecturers((prev) => prev.filter((l) => l.trim().toLowerCase() !== norm));
    setAvoidedLecturers((prev) =>
      prev.some((l) => l.trim().toLowerCase() === norm)
        ? prev.filter((l) => l.trim().toLowerCase() !== norm)
        : [...prev, name]
    );
    setActiveVariantId('variant-1');
  };

  const handleAddCourseCode = async (code: string) => {
    if (!subjectCodes.includes(code)) {
      setSubjectCodes((prev) => [...prev, code]);
    }
    setEnabledCodes((prev) => new Set(prev).add(code));

    if (connectionStatus === 'connected' && !courses[code]) {
      setIsSyncing(true);
      const res = await syncCoursesWithUsos([code], selectedTermId, weekMonday);
      setIsSyncing(false);
      if (!res.networkReachable) {
        setConnectionStatus('error');
        setCourses({});
        setSyncNotice('brak połączeń z usos');
      } else {
        setConnectionStatus('connected');
        setCourses((prev) => ({ ...prev, ...res.courses }));
      }
    }
  };

  const handleRemoveCourseCode = (code: string) => {
    setSubjectCodes((prev) => prev.filter((c) => c !== code));
    setEnabledCodes((prev) => {
      const next = new Set(prev);
      next.delete(code);
      return next;
    });
    setPriorityCodes((prev) => {
      const next = new Set(prev);
      next.delete(code);
      return next;
    });
  };

  const handleResetDefaultCodes = () => {
    setSubjectCodes(DEFAULT_SUBJECT_CODES);
    setEnabledCodes(new Set(DEFAULT_SUBJECT_CODES));
    setPriorityCodes(new Set());
    setPinnedGroups({});
    setExcludedGroups({});
  };

  const handlePinGroup = (varKey: string, groupNumber: number | null) => {
    setPinnedGroups((prev) => {
      const next = { ...prev };
      if (groupNumber === null) {
        delete next[varKey];
      } else {
        next[varKey] = groupNumber;
      }
      return next;
    });
    if (groupNumber !== null) {
      setExcludedGroups((prev) => {
        const list = prev[varKey];
        if (!list || !list.includes(groupNumber)) return prev;
        return { ...prev, [varKey]: list.filter((g) => g !== groupNumber) };
      });
    }
    setActiveVariantId('variant-1');
  };

  const handleExcludeGroup = (varKey: string, groupNumber: number) => {
    setExcludedGroups((prev) => {
      const cur = prev[varKey] || [];
      if (cur.includes(groupNumber)) return prev;
      return { ...prev, [varKey]: [...cur, groupNumber] };
    });
    setPinnedGroups((prev) => {
      if (prev[varKey] !== groupNumber) return prev;
      const next = { ...prev };
      delete next[varKey];
      return next;
    });
    setActiveVariantId('variant-1');
  };

  const handleToggleExcludeGroup = (varKey: string, groupNumber: number) => {
    setExcludedGroups((prev) => {
      const cur = prev[varKey] || [];
      const exists = cur.includes(groupNumber);
      const updated = exists ? cur.filter((g) => g !== groupNumber) : [...cur, groupNumber];
      return { ...prev, [varKey]: updated };
    });
  };

  const handleToggleStrategy = (id: OptimizationStrategy) => {
    setStrategies((prev) => {
      if (prev.includes(id)) {
        if (prev.length === 1) {
          if (id === 'balanced') return prev;
          setFreeDaysDropdownOpen(false);
          return ['balanced'];
        }
        if (id === 'free_day') {
          setFreeDaysDropdownOpen(false);
        }
        return prev.filter((s) => s !== id);
      }
      if (id === 'free_day') {
        setFreeDaysDropdownOpen(true);
      }
      return [...prev, id];
    });
    setActiveVariantId('variant-1');
  };

  const handleToggleFreeDay = (day: DayIndex) => {
    setFreeDays((prev) =>
      prev.includes(day)
        ? prev.filter((d) => d !== day)
        : [...prev, day].sort((a, b) => a - b)
    );
    setActiveVariantId('variant-1');
  };

  const getStrategyWeight = (id: OptimizationStrategy) => {
    const raw = strategyWeights[id];
    return typeof raw === 'number' && Number.isFinite(raw) ? Math.min(5, Math.max(1, Math.round(raw))) : 3;
  };

  const handleSetStrategyWeight = (id: OptimizationStrategy, weight: number) => {
    setStrategyWeights((prev) => ({
      ...prev,
      [id]: Math.min(5, Math.max(1, Math.round(weight))),
    }));
    setActiveVariantId('variant-1');
  };

  const totalActiveWeight = strategies.reduce(
    (acc, s) => acc + Math.pow(getStrategyWeight(s), 1.5),
    0
  );

  const handleAddBlockedSlot = () => {
    if (draftBlockEnd <= draftBlockStart) return;
    setBlockedTimeSlots((prev) => {
      const exists = prev.some(
        (s) =>
          s.day === draftBlockDay &&
          s.startMin === draftBlockStart &&
          s.endMin === draftBlockEnd
      );
      if (exists) return prev;
      const next: BlockedTimeSlot[] = [
        ...prev,
        {
          id: `${draftBlockDay}-${draftBlockStart}-${draftBlockEnd}-${Date.now()}`,
          day: draftBlockDay,
          startMin: draftBlockStart,
          endMin: draftBlockEnd,
        },
      ];
      return next.sort((a, b) => a.day - b.day || a.startMin - b.startMin);
    });
    setActiveVariantId('variant-1');
  };

  const handleRemoveBlockedSlot = (id: string) => {
    setBlockedTimeSlots((prev) => prev.filter((s) => s.id !== id));
    setActiveVariantId('variant-1');
  };

  const handleToggleDayStartLimit = (day: DayIndex) => {
    setDayStartLimits((prev) => {
      const next = { ...prev };
      if (next[day] !== undefined) {
        delete next[day];
      } else {
        next[day] = 10 * 60;
      }
      return next;
    });
    setActiveVariantId('variant-1');
  };

  const handleSetDayStartHour = (day: DayIndex, minutes: number) => {
    setDayStartLimits((prev) => ({
      ...prev,
      [day]: minutes,
    }));
    setActiveVariantId('variant-1');
  };

  const pinnedCount = Object.keys(pinnedGroups).length;
  const excludedCount = Object.values(excludedGroups).reduce((a, b) => a + b.length, 0);
  const dayLimitCount = Object.keys(dayStartLimits).length;
  const isFreeDaySelected = strategies.includes('free_day');
  const isBetaTravelMode = travelMode === 'WALKING' || travelMode === 'BICYCLING';

  return (
    <div className="min-h-screen bg-[#FAFAFA] text-[#09090B] flex flex-col">
      {/* Headless Google Maps Routes API provider mounted ONLY when user opts into Google Maps */}
      {hasMapsKey && useGoogleMaps && !quotaExceeded && (
        <APIProvider
          apiKey={MAPS_API_KEY}
          libraries={['routes', 'marker']}
          language="pl"
          region="PL"
        >
          {hasGeneratedPlan && connectionStatus === 'connected' && (
            <GoogleMapsCommuteSync
              activeCourses={activeCoursesList}
              travelMode={travelMode}
              enabled={useTravelTimes}
              quotaExceeded={quotaExceeded}
              commuteMap={commuteMap}
              onUpdateCommuteMap={handleUpdateCommuteMap}
              onStatusText={setMapsStatusText}
            />
          )}
          {inspectedEdge && (
            <RoutePreviewModal
              edge={inspectedEdge}
              hasMapsKey={true}
              useGoogleMaps={true}
              onEnableGoogleMaps={() => handleToggleGoogleMaps(true)}
              onClose={() => setInspectedEdge(null)}
            />
          )}
        </APIProvider>
      )}

      {/* Mandatory Demo Key Quota Exceeded Banner (Section 8 Case A) */}
      {quotaExceeded && (
        <div className="bg-amber-50 border-b border-amber-200 text-amber-900 px-4 py-2.5 text-xs md:text-sm text-center sticky top-0 z-50 shadow-sm">
          <span>
            Google Maps Platform quota reached. If you are the app owner, visit{' '}
            <a
              href="https://developers.google.com/maps/ai/ai-studio?utm_campaign=gmp_mcp_codeassist_v1_aistudio#quota_exceeded_errors"
              target="_blank"
              rel="noopener noreferrer"
              className="underline font-semibold text-amber-950 hover:text-amber-800"
            >
              maps developer site
            </a>{' '}
            for instructions to update your account.
          </span>
        </div>
      )}

      {/* Top Bar Contract: 3 zones separated by gap-8 */}
      <header className="bg-white border-b border-zinc-200">
        <div className="max-w-[1440px] mx-auto px-6 h-14 flex items-center justify-between gap-8">
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              setActiveView('timetable');
            }}
            className="text-base font-bold tracking-tight text-zinc-950 whitespace-nowrap shrink-0"
          >
            Planer USOS UW
          </a>

          <nav className="flex items-center gap-6 text-sm font-medium overflow-x-auto">
            <button
              type="button"
              onClick={() => setActiveView('timetable')}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer border-b-2 ${
                activeView === 'timetable'
                  ? 'text-zinc-950 border-blue-700'
                  : 'text-zinc-500 border-transparent hover:text-zinc-900'
              }`}
            >
              Plan tygodniowy
            </button>
            <button
              type="button"
              onClick={() => setActiveView('courses')}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer border-b-2 ${
                activeView === 'courses'
                  ? 'text-zinc-950 border-blue-700'
                  : 'text-zinc-500 border-transparent hover:text-zinc-900'
              }`}
            >
              Przedmioty i grupy
            </button>
            <button
              type="button"
              onClick={() => setActiveView('algorithm')}
              className={`py-1 transition-colors whitespace-nowrap shrink-0 cursor-pointer border-b-2 ${
                activeView === 'algorithm'
                  ? 'text-zinc-950 border-blue-700'
                  : 'text-zinc-500 border-transparent hover:text-zinc-900'
              }`}
            >
              Algorytm
            </button>
          </nav>

          <div className="shrink-0">
            <button
              type="button"
              disabled={isSyncing}
              onClick={() => handleGeneratePlan()}
              className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-blue-700 rounded-md hover:bg-blue-800 disabled:opacity-60 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {(isSyncing || isSolving) && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
              {isSyncing ? 'Pobieranie...' : isSolving ? 'Tworzenie planu...' : 'Ułóż plan'}
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1 max-w-[1440px] w-full mx-auto px-6 py-6">
        {activeView === 'timetable' && (
          <div className="grid grid-cols-1 lg:grid-cols-[310px_minmax(0,1fr)] gap-6 items-start">
            {/* Left Sidebar Controls */}
            <aside className="bg-white border border-zinc-200 rounded-lg divide-y divide-zinc-200">
              {/* USOS API UW Connection */}
              <div className="p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-semibold text-zinc-900">
                    USOS API Uniwersytetu Warszawskiego
                  </h2>
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label
                      htmlFor="term-select"
                      className="block text-[11px] text-zinc-500 mb-1"
                    >
                      Semestr
                    </label>
                    <select
                      id="term-select"
                      value={selectedTermId}
                      onChange={(e) => handleTermChange(e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs font-mono bg-zinc-50 border border-zinc-200 rounded focus:outline-none focus:border-blue-600"
                    >
                      {terms.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.id}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label
                      htmlFor="week-date"
                      className="block text-[11px] text-zinc-500 mb-1"
                    >
                      Tydzień od
                    </label>
                    <input
                      id="week-date"
                      type="date"
                      value={weekMonday}
                      onChange={(e) => {
                        userPickedTermRef.current = true;
                        setWeekMonday(e.target.value);
                      }}
                      className="w-full px-2 py-1.5 text-xs font-mono bg-zinc-50 border border-zinc-200 rounded focus:outline-none focus:border-blue-600"
                    />
                  </div>
                </div>

                <button
                  type="button"
                  disabled={isSyncing}
                  onClick={() => handleFetchUsos()}
                  className="w-full inline-flex items-center justify-center gap-2 px-3 py-2 text-xs font-medium bg-zinc-900 text-white rounded-md hover:bg-zinc-800 disabled:opacity-60 transition-colors cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                  {isSyncing ? 'Pobieranie z USOS...' : 'Pobierz z USOS API'}
                </button>

                <p
                  className={`text-[11px] leading-snug ${
                    connectionStatus === 'error'
                      ? 'font-semibold text-red-700'
                      : 'text-zinc-500'
                  }`}
                >
                  {syncNotice}
                </p>
              </div>

              {/* Optimization Strategy (arbitrary multi-select priorities + unlockable Free Day multi-select) & Break */}
              <div className="p-4 space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-xs font-semibold text-zinc-900">
                    Priorytet algorytmu
                  </h2>
                  <span className="font-mono text-[11px] text-zinc-500 tabular-nums">
                    Wybrano: {strategies.length}
                  </span>
                </div>
                <p className="text-[11px] text-zinc-500 leading-snug">
                  Zaznacz dowolną liczbę priorytetów i ustaw ich wagę (1–5), gdy jeden cel jest dla Ciebie ważniejszy od innego.
                </p>

                <div className="grid grid-cols-1 gap-1.5">
                  {STRATEGIES.map((s) => {
                    const active = strategies.includes(s.id);
                    const weight = getStrategyWeight(s.id);
                    const sharePct =
                      active && totalActiveWeight > 0
                        ? Math.round((Math.pow(weight, 1.5) / totalActiveWeight) * 100)
                        : 0;
                    return (
                      <div
                        key={s.id}
                        className={`rounded border transition-colors ${
                          active
                            ? 'bg-blue-50/70 border-blue-600'
                            : 'bg-white border-zinc-200 hover:border-zinc-300'
                        }`}
                      >
                        <button
                          type="button"
                          aria-pressed={active}
                          onClick={() => handleToggleStrategy(s.id)}
                          className={`w-full px-3 py-1.5 text-left text-xs cursor-pointer flex items-center justify-between gap-2 ${
                            active ? 'text-blue-950 font-semibold' : 'text-zinc-700'
                          }`}
                        >
                          <span className="flex items-center gap-2 min-w-0">
                            <span
                              className={`w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0 ${
                                active
                                  ? 'bg-blue-700 border-blue-700 text-white'
                                  : 'bg-white border-zinc-300'
                              }`}
                            >
                              {active && <Check className="w-2.5 h-2.5" />}
                            </span>
                            <span className="truncate">{s.label}</span>
                          </span>
                          {active && strategies.length > 1 && (
                            <span className="font-mono text-[10.5px] text-blue-700 tabular-nums shrink-0">
                              {weight}/5 · {sharePct}%
                            </span>
                          )}
                        </button>

                        {active && (
                          <div className="px-3 pb-2 pt-1 border-t border-blue-200/70 space-y-1">
                            <div className="flex items-center justify-between text-[10.5px] text-blue-900">
                              <span>
                                Waga: <span className="font-medium">{WEIGHT_LABELS_PL[weight]}</span>
                              </span>
                              <span className="font-mono tabular-nums">{weight} / 5</span>
                            </div>
                            <input
                              type="range"
                              min={1}
                              max={5}
                              step={1}
                              value={weight}
                              aria-label={`Waga priorytetu ${s.label}`}
                              onChange={(e) => handleSetStrategyWeight(s.id, Number(e.target.value))}
                              className="w-full h-1 bg-blue-200 rounded-lg appearance-none cursor-pointer accent-blue-700"
                            />
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {/* Unlockable multi-select dropdown for Free Day priority */}
                <div className="space-y-1.5 pt-0.5">
                  <button
                    type="button"
                    disabled={!isFreeDaySelected}
                    aria-expanded={isFreeDaySelected && freeDaysDropdownOpen}
                    onClick={() => setFreeDaysDropdownOpen((open) => !open)}
                    className={`w-full px-2.5 py-1.5 text-left text-xs rounded border flex items-center justify-between gap-2 transition-colors ${
                      isFreeDaySelected
                        ? 'bg-white border-blue-300 text-zinc-900 hover:border-blue-500 cursor-pointer'
                        : 'bg-zinc-50 border-zinc-200 text-zinc-400 cursor-not-allowed'
                    }`}
                  >
                    <span className="flex items-center gap-1.5 min-w-0 truncate">
                      {!isFreeDaySelected && <Lock className="w-3 h-3 shrink-0 text-zinc-400" />}
                      <span className="truncate">
                        {!isFreeDaySelected
                          ? 'Wybierz dni wolne (odblokuj opcją „Dzień wolny”)'
                          : freeDays.length > 0
                          ? `Wolne dni: ${freeDays.map((d) => DAY_SHORT_PL[d]).join(', ')}`
                          : 'Wybierz dni wolne z listy'}
                      </span>
                    </span>
                    <ChevronDown
                      className={`w-3.5 h-3.5 shrink-0 transition-transform ${
                        isFreeDaySelected && freeDaysDropdownOpen ? 'rotate-180' : ''
                      }`}
                    />
                  </button>

                  {isFreeDaySelected && freeDaysDropdownOpen && (
                    <div className="border border-zinc-200 rounded-md bg-zinc-50/70 p-2 space-y-1">
                      <div className="flex items-center justify-between px-1 pb-1 border-b border-zinc-200/80">
                        <span className="text-[11px] font-medium text-zinc-600">
                          Zaznacz dni wolne ({freeDays.length})
                        </span>
                        {freeDays.length > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setFreeDays([]);
                              setActiveVariantId('variant-1');
                            }}
                            className="text-[11px] text-blue-700 hover:underline cursor-pointer"
                          >
                            Wyczyść
                          </button>
                        )}
                      </div>
                      <div className="grid grid-cols-2 gap-1 pt-0.5">
                        {ALL_DAYS.map((dayIdx) => {
                          const checked = freeDays.includes(dayIdx);
                          return (
                            <label
                              key={dayIdx}
                              className="flex items-center gap-2 px-1.5 py-1 rounded hover:bg-white text-xs text-zinc-700 cursor-pointer select-none"
                            >
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => handleToggleFreeDay(dayIdx)}
                                className="h-3.5 w-3.5 rounded border-zinc-300 text-blue-700 focus:ring-blue-600 cursor-pointer"
                              />
                              <span className={checked ? 'font-medium text-zinc-900' : ''}>
                                {DAY_NAMES_PL[dayIdx]}
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    </div>
                  )}
                </div>

                <div className="pt-2 space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="min-break-slider"
                      className="text-xs text-zinc-600"
                    >
                      Przerwa między zajęciami
                    </label>
                    <span className="font-mono text-xs font-semibold text-zinc-900 tabular-nums">
                      {minBreakMinutes} min
                    </span>
                  </div>
                  <input
                    id="min-break-slider"
                    type="range"
                    min={0}
                    max={60}
                    step={5}
                    value={minBreakMinutes}
                    onChange={(e) => {
                      setMinBreakMinutes(Number(e.target.value));
                      setActiveVariantId('variant-1');
                    }}
                    className="w-full h-1.5 bg-zinc-200 rounded-lg appearance-none cursor-pointer accent-blue-700"
                  />
                  <div className="flex items-center justify-between text-[10px] font-mono text-zinc-400 tabular-nums">
                    <span>0 min</span>
                    <span>30 min</span>
                    <span>60 min</span>
                  </div>
                </div>
              </div>

              {/* Travel Times (Google Maps) & Day Comfort Preferences */}
              <div className="p-4 space-y-3">
                <h2 className="text-xs font-semibold text-zinc-900">
                  Dojazdy i komfort dnia
                </h2>

                <label className="flex items-center gap-2 text-xs text-zinc-700 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={useTravelTimes}
                    onChange={(e) => {
                      const next = e.target.checked;
                      setUseTravelTimes(next);
                      if (!next) {
                        setUseGoogleMaps(false);
                        setMapsStatusText('');
                      }
                      setActiveVariantId('variant-1');
                    }}
                    className="h-3.5 w-3.5 rounded border-zinc-300 text-blue-700 focus:ring-blue-600 cursor-pointer"
                  />
                  <span>Uwzględniaj czas przejścia między wydziałami</span>
                </label>

                {useTravelTimes && (
                  <div className="space-y-2">
                    <div className="flex items-center justify-between gap-2">
                      <label htmlFor="travel-mode-select" className="text-[11px] text-zinc-500">
                        Transport
                      </label>
                      <select
                        id="travel-mode-select"
                        value={travelMode}
                        onChange={(e) => {
                          setTravelMode(e.target.value as TravelModeOption);
                          setActiveVariantId('variant-1');
                        }}
                        className="px-2 py-1 text-xs bg-zinc-50 border border-zinc-200 rounded focus:outline-none focus:border-blue-600 cursor-pointer"
                      >
                        {TRAVEL_MODES.map((m) => (
                          <option key={m} value={m}>
                            {TRAVEL_MODE_LABELS_PL[m]}
                          </option>
                        ))}
                      </select>
                    </div>

                    {hasMapsKey && (
                      <div className="pt-1 space-y-1">
                        <label className="flex items-start gap-2 text-xs text-zinc-700 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={useGoogleMaps}
                            onChange={(e) => handleToggleGoogleMaps(e.target.checked)}
                            className="mt-0.5 h-3.5 w-3.5 rounded border-zinc-300 text-blue-700 focus:ring-blue-600 cursor-pointer"
                          />
                          <span className="leading-snug">
                            Użyj Google Maps (dokładne godziny)
                          </span>
                        </label>
                        {!useGoogleMaps && (
                          <p className="text-[10.5px] text-zinc-500 leading-snug pl-5">
                            Domyślnie używa dokładnego modelu odległości między wydziałami UW. Włącz, aby pobrać czasy z Google Maps i przeliczyć plany.
                          </p>
                        )}
                      </div>
                    )}

                    {useGoogleMaps && isBetaTravelMode && (
                      <p className="text-[10.5px] text-amber-800 flex items-start gap-1 leading-snug">
                        <AlertTriangle className="w-3 h-3 shrink-0 mt-0.5" />
                        <span>
                          Trasy piesze i rowerowe w Google Maps są w wersji beta i mogą pomijać niektóre ścieżki.
                        </span>
                      </p>
                    )}
                    {useGoogleMaps && mapsStatusText && (
                      <p className="text-[11px] text-zinc-500 leading-snug">
                        {mapsStatusText}
                      </p>
                    )}
                  </div>
                )}

                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="max-consec-select" className="text-xs text-zinc-600">
                    Zajęcia ciągiem
                  </label>
                  <select
                    id="max-consec-select"
                    value={maxConsecutiveMinutes}
                    onChange={(e) => {
                      setMaxConsecutiveMinutes(Number(e.target.value));
                      setActiveVariantId('variant-1');
                    }}
                    className="px-2 py-1 text-xs bg-zinc-50 border border-zinc-200 rounded focus:outline-none focus:border-blue-600 cursor-pointer"
                  >
                    {MAX_CONSECUTIVE_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <label htmlFor="lunch-break-select" className="text-xs text-zinc-600">
                    Przerwa na obiad
                  </label>
                  <select
                    id="lunch-break-select"
                    value={lunchBreakMinutes}
                    onChange={(e) => {
                      setLunchBreakMinutes(Number(e.target.value));
                      setActiveVariantId('variant-1');
                    }}
                    className="px-2 py-1 text-xs bg-zinc-50 border border-zinc-200 rounded focus:outline-none focus:border-blue-600 cursor-pointer"
                  >
                    {LUNCH_OPTIONS.map((opt) => (
                      <option key={opt.value} value={opt.value}>
                        {opt.label}
                      </option>
                    ))}
                  </select>
                </div>

                {lunchBreakMinutes > 0 && (
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="lunch-window-select" className="text-xs text-zinc-600">
                      Okno obiadowe
                    </label>
                    <select
                      id="lunch-window-select"
                      value={lunchWindowKey}
                      onChange={(e) => {
                        setLunchWindowKey(e.target.value);
                        setActiveVariantId('variant-1');
                      }}
                      className="px-2 py-1 text-xs font-mono bg-zinc-50 border border-zinc-200 rounded focus:outline-none focus:border-blue-600 cursor-pointer"
                    >
                      {LUNCH_WINDOW_OPTIONS.map((w) => (
                        <option key={w.key} value={w.key}>
                          {w.label}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="pt-1 space-y-2">
                  <label className="flex items-start gap-2 text-xs text-zinc-700 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={useComfortHours}
                      onChange={(e) => {
                        setUseComfortHours(e.target.checked);
                        setActiveVariantId('variant-1');
                      }}
                      className="mt-0.5 h-3.5 w-3.5 rounded border-zinc-300 text-blue-700 focus:ring-blue-600 cursor-pointer"
                    />
                    <span className="leading-snug">
                      Wybierz komfortowe godziny startu i końca
                    </span>
                  </label>

                  {useComfortHours && (
                    <div className="space-y-2 pl-5">
                      <div className="flex items-center justify-between gap-2">
                        <label htmlFor="morning-threshold-select" className="text-xs text-zinc-600">
                          Komfortowy start
                        </label>
                        <select
                          id="morning-threshold-select"
                          value={morningThresholdMin}
                          onChange={(e) => {
                            setMorningThresholdMin(Number(e.target.value));
                            setActiveVariantId('variant-1');
                          }}
                          className="px-2 py-1 text-xs font-mono bg-zinc-50 border border-zinc-200 rounded focus:outline-none focus:border-blue-600 cursor-pointer"
                        >
                          {MORNING_THRESHOLD_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="flex items-center justify-between gap-2">
                        <label htmlFor="evening-threshold-select" className="text-xs text-zinc-600">
                          Komfortowy koniec
                        </label>
                        <select
                          id="evening-threshold-select"
                          value={eveningThresholdMin}
                          onChange={(e) => {
                            setEveningThresholdMin(Number(e.target.value));
                            setActiveVariantId('variant-1');
                          }}
                          className="px-2 py-1 text-xs font-mono bg-zinc-50 border border-zinc-200 rounded focus:outline-none focus:border-blue-600 cursor-pointer"
                        >
                          {EVENING_THRESHOLD_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* Per-Day Earliest Start Hour */}
              <div className="p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-xs font-semibold text-zinc-900">
                    Początek zajęć w dniu
                  </h2>
                  {dayLimitCount > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setDayStartLimits({});
                        setActiveVariantId('variant-1');
                      }}
                      className="text-[11px] font-medium text-blue-700 hover:underline cursor-pointer"
                    >
                      Wyczyść
                    </button>
                  )}
                </div>

                <div className="space-y-1.5">
                  {WEEKDAYS.map((dayIdx) => {
                    const limit = dayStartLimits[dayIdx];
                    const isChecked = limit !== undefined;
                    return (
                      <div
                        key={dayIdx}
                        className="flex items-center justify-between gap-2"
                      >
                        <label className="inline-flex items-center gap-2 text-xs text-zinc-700 cursor-pointer select-none min-w-0">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => handleToggleDayStartLimit(dayIdx)}
                            className="h-3.5 w-3.5 rounded border-zinc-300 text-blue-700 focus:ring-blue-600 cursor-pointer"
                          />
                          <span className={isChecked ? 'font-medium text-zinc-900' : 'text-zinc-600'}>
                            {DAY_NAMES_PL[dayIdx]}
                          </span>
                        </label>

                        <select
                          aria-label={`Najwcześniejsza godzina: ${DAY_NAMES_PL[dayIdx]}`}
                          value={isChecked ? limit : 10 * 60}
                          disabled={!isChecked}
                          onChange={(e) =>
                            handleSetDayStartHour(dayIdx, Number(e.target.value))
                          }
                          className={`px-2 py-1 text-[11px] font-mono tabular-nums rounded border transition-colors ${
                            isChecked
                              ? 'bg-blue-50/70 border-blue-300 text-blue-950 focus:outline-none focus:border-blue-600 cursor-pointer'
                              : 'bg-zinc-50 border-zinc-200 text-zinc-400 cursor-not-allowed'
                          }`}
                        >
                          {START_HOUR_OPTIONS.map((opt) => (
                            <option key={opt.value} value={opt.value}>
                              {opt.label}
                            </option>
                          ))}
                        </select>
                      </div>
                    );
                  })}
                </div>
              </div>

              {/* Exclude Specific Hours on Any Day */}
              <div className="p-4 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-xs font-semibold text-zinc-900">
                    Wyłączone godziny w dniu
                  </h2>
                  {blockedTimeSlots.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        setBlockedTimeSlots([]);
                        setActiveVariantId('variant-1');
                      }}
                      className="text-[11px] font-medium text-blue-700 hover:underline cursor-pointer"
                    >
                      Wyczyść
                    </button>
                  )}
                </div>
                <p className="text-[11px] text-zinc-500 leading-snug">
                  Zablokuj wybrane przedziały godzinowe (np. praca lub dojazd) — algorytm nie umieści tam zajęć.
                </p>

                <div className="space-y-1.5">
                  <select
                    aria-label="Dzień wyłączenia godzin"
                    value={draftBlockDay}
                    onChange={(e) => setDraftBlockDay(Number(e.target.value) as DayIndex)}
                    className="w-full px-2.5 py-1.5 text-xs bg-zinc-50 border border-zinc-200 rounded focus:outline-none focus:border-blue-600 cursor-pointer"
                  >
                    {ALL_DAYS.map((dayIdx) => (
                      <option key={dayIdx} value={dayIdx}>
                        {DAY_NAMES_PL[dayIdx]}
                      </option>
                    ))}
                  </select>

                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <label htmlFor="block-start-select" className="block text-[10.5px] text-zinc-500 mb-0.5">
                        Od
                      </label>
                      <select
                        id="block-start-select"
                        value={draftBlockStart}
                        onChange={(e) => {
                          const nextStart = Number(e.target.value);
                          setDraftBlockStart(nextStart);
                          if (draftBlockEnd <= nextStart) {
                            setDraftBlockEnd(Math.min(21 * 60 + 30, nextStart + 60));
                          }
                        }}
                        className="w-full px-2 py-1 text-xs font-mono tabular-nums bg-zinc-50 border border-zinc-200 rounded focus:outline-none focus:border-blue-600 cursor-pointer"
                      >
                        {BLOCK_TIME_OPTIONS.slice(0, -1).map((mins) => (
                          <option key={mins} value={mins}>
                            {formatMinutes(mins)}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label htmlFor="block-end-select" className="block text-[10.5px] text-zinc-500 mb-0.5">
                        Do
                      </label>
                      <select
                        id="block-end-select"
                        value={draftBlockEnd}
                        onChange={(e) => setDraftBlockEnd(Number(e.target.value))}
                        className="w-full px-2 py-1 text-xs font-mono tabular-nums bg-zinc-50 border border-zinc-200 rounded focus:outline-none focus:border-blue-600 cursor-pointer"
                      >
                        {BLOCK_TIME_OPTIONS.filter((mins) => mins > draftBlockStart).map((mins) => (
                          <option key={mins} value={mins}>
                            {formatMinutes(mins)}
                          </option>
                        ))}
                      </select>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={handleAddBlockedSlot}
                    disabled={draftBlockEnd <= draftBlockStart}
                    className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-zinc-100 text-zinc-800 border border-zinc-200 rounded hover:bg-zinc-200/80 disabled:opacity-50 transition-colors cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Wyłącz godziny
                  </button>
                </div>

                {blockedTimeSlots.length > 0 && (
                  <ul className="divide-y divide-zinc-100 border-t border-zinc-100 pt-1">
                    {blockedTimeSlots.map((slot) => (
                      <li
                        key={slot.id}
                        className="py-1.5 flex items-center justify-between gap-2 text-xs"
                      >
                        <span className="text-zinc-700 truncate">
                          <span className="font-medium text-zinc-900">{DAY_NAMES_PL[slot.day]}</span>
                          {' · '}
                          <span className="font-mono tabular-nums">
                            {formatMinutes(slot.startMin)}–{formatMinutes(slot.endMin)}
                          </span>
                        </span>
                        <button
                          type="button"
                          onClick={() => handleRemoveBlockedSlot(slot.id)}
                          aria-label={`Usuń wyłączenie ${DAY_NAMES_PL[slot.day]} ${formatMinutes(slot.startMin)}-${formatMinutes(slot.endMin)}`}
                          className="p-0.5 text-zinc-400 hover:text-red-600 rounded transition-colors cursor-pointer shrink-0"
                        >
                          <X className="w-3.5 h-3.5" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>

              {/* Subject List (Proper Names Prominent, Priority Star) */}
              <div className="p-4 space-y-2.5">
                <div className="flex items-center justify-between">
                  <h2 className="text-xs font-semibold text-zinc-900">
                    Przedmioty ({enabledCodes.size}/{subjectCodes.length})
                  </h2>
                  <button
                    type="button"
                    onClick={() => setActiveView('courses')}
                    className="text-xs font-medium text-blue-700 hover:underline cursor-pointer"
                  >
                    Edytuj listę
                  </button>
                </div>

                <div className="divide-y divide-zinc-100 max-h-[340px] overflow-y-auto pr-1">
                  {subjectCodes.map((code) => {
                    const course = courses[code];
                    const checked = enabledCodes.has(code);
                    const isPriority = priorityCodes.has(code);
                    return (
                      <div
                        key={code}
                        className="py-2 flex items-start gap-2 group"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => handleToggleCourse(code)}
                          aria-label={`Uwzględnij ${course?.name || code}`}
                          className="mt-0.5 h-3.5 w-3.5 rounded border-zinc-300 text-blue-700 focus:ring-blue-600 cursor-pointer"
                        />
                        <div
                          onClick={() => handleToggleCourse(code)}
                          className="min-w-0 flex-1 cursor-pointer"
                        >
                          <div className="text-xs font-medium text-zinc-800 group-hover:text-zinc-950 truncate">
                            {course?.name ||
                              (connectionStatus === 'loading'
                                ? 'Ładowanie...'
                                : code)}
                          </div>
                          <div className="font-mono text-[11px] text-zinc-400 truncate">
                            {code}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => handleTogglePriorityCourse(code)}
                          title={
                            isPriority
                              ? 'Usuń priorytet przy kolizji'
                              : 'Priorytet w trybie kolizji'
                          }
                          className={`p-1 rounded transition-colors shrink-0 cursor-pointer ${
                            isPriority
                              ? 'text-amber-600'
                              : 'text-zinc-300 hover:text-amber-500'
                          }`}
                        >
                          <Star className={`w-3.5 h-3.5 ${isPriority ? 'fill-amber-500' : ''}`} />
                        </button>
                      </div>
                    );
                  })}
                </div>

                {(pinnedCount > 0 || excludedCount > 0 || preferredLecturers.length > 0 || avoidedLecturers.length > 0) && (
                  <div className="pt-2 border-t border-zinc-100 flex items-center justify-between gap-2 text-[11px] text-zinc-500">
                    <span className="truncate">
                      Przypięte: {pinnedCount} · Wykluczone: {excludedCount}
                      {(preferredLecturers.length > 0 || avoidedLecturers.length > 0) &&
                        ` · Prow.: +${preferredLecturers.length}/-${avoidedLecturers.length}`}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setPinnedGroups({});
                        setExcludedGroups({});
                        setPreferredLecturers([]);
                        setAvoidedLecturers([]);
                      }}
                      className="inline-flex items-center gap-1 text-blue-700 hover:underline cursor-pointer shrink-0"
                    >
                      <Unlock className="w-3 h-3" />
                      Wyczyść
                    </button>
                  </div>
                )}
              </div>
            </aside>

            {/* Main Timetable Workspace */}
            <section className="space-y-4 min-w-0">
              {connectionStatus === 'error' ? (
                <div className="bg-white border border-zinc-200 rounded-lg px-6 py-16 text-center space-y-3">
                  <h2 className="text-base font-semibold text-zinc-900">
                    brak połączeń z usos
                  </h2>
                  <p className="text-xs text-zinc-500 max-w-md mx-auto">
                    Nie udało się połączyć z bazą USOS API Uniwersytetu Warszawskiego, dlatego aktualny rozkład zajęć nie może zostać wyświetlony.
                  </p>
                  <div className="pt-1">
                    <button
                      type="button"
                      onClick={() => handleFetchUsos()}
                      className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-blue-700 rounded-md hover:bg-blue-800 transition-colors cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Spróbuj ponownie
                    </button>
                  </div>
                </div>
              ) : connectionStatus === 'loading' ? (
                <div className="bg-white border border-zinc-200 rounded-lg px-6 py-16 text-center space-y-2">
                  <p className="text-sm font-medium text-zinc-800">
                    Pobieranie aktualnego rozkładu zajęć z USOS API UW...
                  </p>
                  <p className="text-xs text-zinc-500 font-mono">
                    Semestr {selectedTermId} · Tydzień od {weekMonday}
                  </p>
                </div>
              ) : !hasGeneratedPlan ? (
                <div className="bg-white border border-zinc-200 rounded-lg px-6 py-16 text-center space-y-4">
                  <div className="space-y-1.5 max-w-lg mx-auto">
                    <h2 className="text-base font-semibold text-zinc-900">
                      Plan zajęć nie został jeszcze wygenerowany
                    </h2>
                    <p className="text-xs text-zinc-500 leading-relaxed">
                      Skonfiguruj preferencje po lewej stronie lub edytuj kody przedmiotów, a następnie kliknij przycisk poniżej, aby pobrać aktualne terminy z USOS API UW i ułożyć optymalne warianty planu.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
                    <button
                      type="button"
                      onClick={() => handleGeneratePlan()}
                      className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-blue-700 rounded-md hover:bg-blue-800 transition-colors cursor-pointer"
                    >
                      <RefreshCw className="w-3.5 h-3.5" />
                      Pobierz dane i ułóż plan
                    </button>
                    <button
                      type="button"
                      onClick={() => setActiveView('courses')}
                      className="px-4 py-2 text-xs font-medium text-zinc-700 bg-white border border-zinc-200 rounded-md hover:bg-zinc-50 transition-colors cursor-pointer"
                    >
                      Zarządzaj przedmiotami ({subjectCodes.length})
                    </button>
                  </div>
                </div>
              ) : isSolving && solverResult.variants.length === 0 ? (
                <div className="bg-white border border-zinc-200 rounded-lg px-6 py-16 text-center space-y-4">
                  <div className="flex justify-center">
                    <Loader2 className="w-8 h-8 text-blue-700 animate-spin" />
                  </div>
                  <div className="space-y-1.5 max-w-lg mx-auto">
                    <h2 className="text-base font-semibold text-zinc-900">
                      Plan się tworzy...
                    </h2>
                    <p className="text-xs text-zinc-600 leading-relaxed">
                      Algorytm dokładnie analizuje kombinacje bez ścisłego limitu czasu, aby znaleźć najlepszy możliwy wariant planu. Przy większej liczbie przedmiotów może to potrwać kilka minut.
                    </p>
                  </div>
                  <div className="text-xs font-mono text-zinc-500 tabular-nums">
                    Czas obliczeń: {solverElapsedSec} s · Przedmioty: {activeCoursesList.length}
                  </div>
                </div>
              ) : solverError && solverResult.variants.length === 0 ? (
                <div className="bg-white border border-red-200 rounded-lg px-6 py-12 text-center space-y-3">
                  <h2 className="text-sm font-semibold text-red-900">
                    Nie udało się obliczyć planu
                  </h2>
                  <p className="text-xs text-red-700 max-w-md mx-auto">{solverError}</p>
                </div>
              ) : solverResult.variants.length === 0 ? (
                <div className="bg-white border border-zinc-200 rounded-lg px-6 py-16 text-center space-y-2">
                  <h2 className="text-sm font-semibold text-zinc-900">
                    Brak zajęć do wyświetlenia
                  </h2>
                  <p className="text-xs text-zinc-500 max-w-md mx-auto">
                    Połączono z USOS API UW, ale wybrane przedmioty nie mają terminów w semestrze {selectedTermId} (tydzień od {weekMonday}) lub żaden przedmiot nie jest zaznaczony.
                  </p>
                </div>
              ) : (
                <>
                  {/* Active async solver notice when recalculating existing variants */}
                  {isSolving && (
                    <div className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-blue-950">
                      <div className="flex items-center gap-2.5">
                        <Loader2 className="w-4 h-4 text-blue-700 animate-spin shrink-0" />
                        <span>
                          <span className="font-semibold">Plan się tworzy</span> — trwa dokładne przeszukiwanie najlepszych wariantów (przy większej liczbie przedmiotów może to potrwać kilka minut).
                        </span>
                      </div>
                      <span className="font-mono text-blue-800 tabular-nums shrink-0">
                        Czas: {solverElapsedSec} s
                      </span>
                    </div>
                  )}

                  {/* Variant Selector & Active Plan Metrics */}
                  <div className="bg-white border border-zinc-200 rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-4">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {solverResult.variants.map((variant) => {
                        const isActive = activeVariant?.id === variant.id;
                        const hasShortfall = variant.commuteShortfalls.length > 0;
                        const isBlockedAlt = Boolean(variant.isBlockedHourAlternative);
                        const isOverlapAlt = Boolean(variant.isOverlapAlternative && (variant.timeOverlaps?.length ?? 0) > 0);
                        const isTravelAlt = Boolean(
                          variant.isTravelAlternative && !hasShortfall && !isBlockedAlt && !isOverlapAlt
                        );
                        return (
                          <button
                            key={variant.id}
                            type="button"
                            onClick={() => setActiveVariantId(variant.id)}
                            title={
                              isOverlapAlt
                                ? `${variant.label}: zawiera wszystkie przedmioty z minimalnym nakładaniem godzin`
                                : hasShortfall
                                ? `${variant.label}: czas przejścia/przejazdu może być niewystarczający`
                                : isBlockedAlt
                                ? `${variant.label}: wariant alternatywny z naruszeniem wyłączonych godzin`
                                : isTravelAlt
                                ? `${variant.label}: alternatywa uwzględniająca czas dojazdu`
                                : variant.label
                            }
                            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                              isActive
                                ? 'bg-blue-700 text-white font-semibold'
                                : isOverlapAlt
                                ? 'bg-rose-50 text-rose-950 border border-rose-200 hover:bg-rose-100/80 font-medium'
                                : hasShortfall
                                ? 'bg-amber-50 text-amber-950 border border-amber-200 hover:bg-amber-100/80 font-medium'
                                : isBlockedAlt
                                ? 'bg-indigo-50 text-indigo-950 border border-indigo-200 hover:bg-indigo-100/80 font-medium'
                                : isTravelAlt
                                ? 'bg-emerald-50 text-emerald-900 border border-emerald-200 hover:bg-emerald-100/80 font-medium'
                                : 'bg-zinc-100 text-zinc-700 hover:bg-zinc-200/80 font-medium'
                            }`}
                          >
                            {isOverlapAlt && (
                              <AlertTriangle
                                className={`w-3.5 h-3.5 shrink-0 ${
                                  isActive ? 'text-rose-200' : 'text-rose-600'
                                }`}
                              />
                            )}
                            {!isOverlapAlt && hasShortfall && (
                              <AlertTriangle
                                className={`w-3.5 h-3.5 shrink-0 ${
                                  isActive ? 'text-amber-200' : 'text-amber-600'
                                }`}
                              />
                            )}
                            {!isOverlapAlt && !hasShortfall && isBlockedAlt && (
                              <Clock
                                className={`w-3.5 h-3.5 shrink-0 ${
                                  isActive ? 'text-indigo-200' : 'text-indigo-600'
                                }`}
                              />
                            )}
                            {isTravelAlt && (
                              <CheckCircle2
                                className={`w-3.5 h-3.5 shrink-0 ${
                                  isActive ? 'text-emerald-200' : 'text-emerald-600'
                                }`}
                              />
                            )}
                            <span>{variant.label}</span>
                          </button>
                        );
                      })}
                    </div>

                    {activeVariant && (
                      <div className="flex flex-wrap items-center gap-2 text-xs text-zinc-600 tabular-nums">
                        <span className="font-semibold text-zinc-900">
                          {activeVariant.tag}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span>
                          {activeVariant.omittedUnits.length > 0
                            ? `Pominięto ${activeVariant.omittedUnits.length}`
                            : (activeVariant.timeOverlaps?.length ?? 0) > 0
                            ? `Kolizja ${activeVariant.timeOverlaps!.reduce((acc, o) => acc + o.overlapMinutes, 0)} min`
                            : '0 kolizji'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono">
                          {activeVariant.metrics.activeDays}{' '}
                          {activeVariant.metrics.activeDays === 1 ? 'dzień' : 'dni'}
                        </span>
                        <span aria-hidden="true">·</span>
                        <span className="font-mono">
                          Okienka: {formatDurationPl(activeVariant.metrics.gapMinutes)}
                        </span>
                        {activeVariant.metrics.commuteMinutes > 0 && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="font-mono">
                              Dojazdy: {formatDurationPl(activeVariant.metrics.commuteMinutes)}
                            </span>
                          </>
                        )}
                        <span aria-hidden="true">·</span>
                        <span className="font-mono">
                          {formatMinutes(activeVariant.metrics.earliestStartMin)}–
                          {formatMinutes(activeVariant.metrics.latestEndMin)}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Insufficient inter-building travel warning (.1 variant) */}
                  {activeVariant && activeVariant.commuteShortfalls.length > 0 && (() => {
                    const altVariant = activeVariant.shortfallAltId
                      ? solverResult.variants.find((v) => v.id === activeVariant.shortfallAltId)
                      : undefined;
                    return (
                      <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 space-y-2.5 text-xs text-amber-950">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="flex items-start gap-2">
                            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                            <div>
                              <span className="font-semibold">
                                Czas przejścia/przejazdu pomiędzy budynkami może być niewystarczający.
                              </span>{' '}
                              <span className="text-amber-900">
                                Możesz ocenić poniżej, czy zdążysz na zajęcia (lub akceptujesz lekkie spóźnienie), albo wybrać wersję alternatywną z zapasem na dojazd.
                              </span>
                            </div>
                          </div>
                          {altVariant && (
                            <button
                              type="button"
                              onClick={() => setActiveVariantId(altVariant.id)}
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-white border border-amber-300 rounded text-amber-950 font-semibold hover:bg-amber-100 transition-colors cursor-pointer shrink-0"
                            >
                              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-700" />
                              Przełącz na {altVariant.label}
                            </button>
                          )}
                        </div>

                        <ul className="space-y-1.5 pl-6">
                          {activeVariant.commuteShortfalls.map((s, sIdx) => {
                            const edge: CommuteEdgeInfo = commuteMap[s.edgeKey] || {
                              key: s.edgeKey,
                              fromBuilding: s.fromBuilding,
                              toBuilding: s.toBuilding,
                              day: s.day,
                              departureMin: getDepartureBucketMin(s.fromEndMin),
                              durationMinutes: s.travelMinutes,
                              travelMode: s.travelMode,
                              source: s.source,
                            };
                            return (
                              <li
                                key={`${s.edgeKey}-${s.fromEndMin}-${sIdx}`}
                                className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-amber-900"
                              >
                                <span>
                                  <span className="font-semibold">{DAY_NAMES_PL[s.day]}:</span>{' '}
                                  {s.fromCourseName} ({s.fromBuilding.split(' - ')[0]}, koniec{' '}
                                  <span className="font-mono">{formatMinutes(s.fromEndMin)}</span>) →{' '}
                                  {s.toCourseName} ({s.toBuilding.split(' - ')[0]}, start{' '}
                                  <span className="font-mono">{formatMinutes(s.toStartMin)}</span>){' '}
                                  <span className="font-mono font-semibold text-amber-950">
                                    — przerwa {s.gapMinutes} min, dojazd ok. {s.travelMinutes} min (brakuje {s.deficitMinutes} min)
                                  </span>
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setInspectedEdge(edge)}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-amber-300 bg-white text-amber-950 hover:border-amber-500 text-[11px] font-medium cursor-pointer shrink-0"
                                >
                                  <Navigation className="w-3 h-3 text-blue-700" />
                                  Zobacz trasę
                                </button>
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    );
                  })()}

                  {/* Safe travel alternative banner (.2 variant) */}
                  {activeVariant?.isTravelAlternative && activeVariant.shortfallParentId && (() => {
                    const parentVariant = solverResult.variants.find(
                      (v) => v.id === activeVariant.shortfallParentId
                    );
                    if (!parentVariant) return null;
                    return (
                      <div className="bg-emerald-50 border border-emerald-200 rounded-lg px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs text-emerald-950">
                        <div className="flex items-center gap-2">
                          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                          <span>
                            <span className="font-semibold">{activeVariant.label}</span> to alternatywa dla{' '}
                            <span className="font-semibold">{parentVariant.label}</span> — uwzględnia wymagany czas przejścia/przejazdu między budynkami.
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setActiveVariantId(parentVariant.id)}
                          className="px-2.5 py-1 bg-white border border-emerald-300 rounded text-emerald-950 font-medium hover:bg-emerald-100 transition-colors cursor-pointer shrink-0"
                        >
                          Porównaj z {parentVariant.label}
                        </button>
                      </div>
                    );
                  })()}

                  {/* Blocked-hour alternative banner (.2/.3 variant) */}
                  {activeVariant?.isBlockedHourAlternative && (activeVariant.blockedHourOverrides?.length ?? 0) > 0 && (() => {
                    const parentVariant = activeVariant.blockedParentId
                      ? solverResult.variants.find((v) => v.id === activeVariant.blockedParentId)
                      : undefined;
                    return (
                      <div className="bg-indigo-50 border border-indigo-200 rounded-lg px-4 py-3 space-y-2 text-xs text-indigo-950">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="flex items-start gap-2">
                            <Clock className="w-4 h-4 text-indigo-700 shrink-0 mt-0.5" />
                            <div>
                              <span className="font-semibold">
                                {activeVariant.label}
                              </span>{' '}
                              zawiera zajęcia, które wcześniej były wykluczone przez ustawione wyłączone godziny lub limit poranny — dzięki temu plan mieści więcej przedmiotów.
                            </div>
                          </div>
                          {parentVariant && (
                            <button
                              type="button"
                              onClick={() => setActiveVariantId(parentVariant.id)}
                              className="px-2.5 py-1 bg-white border border-indigo-300 rounded text-indigo-950 font-medium hover:bg-indigo-100 transition-colors cursor-pointer shrink-0"
                            >
                              Porównaj z {parentVariant.label}
                            </button>
                          )}
                        </div>
                        <ul className="space-y-1 pl-6 text-[11.5px] text-indigo-900">
                          {activeVariant.blockedHourOverrides!.map((ov, ovIdx) => (
                            <li key={`${ov.courseName}-${ov.day}-${ov.startMin}-${ovIdx}`}>
                              <span className="font-semibold">{ov.courseName}</span> ({ov.classType}) ·{' '}
                              <span>{DAY_NAMES_PL[ov.day]}</span>{' '}
                              <span className="font-mono tabular-nums">
                                {formatMinutes(ov.startMin)}–{formatMinutes(ov.endMin)}
                              </span>{' '}
                              — {ov.reason}
                            </li>
                          ))}
                        </ul>
                      </div>
                    );
                  })()}

                  {/* Minimal-overlap collision alternative banner */}
                  {activeVariant?.isOverlapAlternative && (activeVariant.timeOverlaps?.length ?? 0) > 0 && (() => {
                    const parentVariant = activeVariant.overlapParentId
                      ? solverResult.variants.find((v) => v.id === activeVariant.overlapParentId)
                      : undefined;
                    const totalMin = activeVariant.timeOverlaps!.reduce((acc, o) => acc + o.overlapMinutes, 0);
                    return (
                      <div className="bg-rose-50 border border-rose-200 rounded-lg px-4 py-3 space-y-2 text-xs text-rose-950">
                        <div className="flex flex-wrap items-center justify-between gap-3">
                          <div className="flex items-start gap-2">
                            <AlertTriangle className="w-4 h-4 text-rose-700 shrink-0 mt-0.5" />
                            <div>
                              <span className="font-semibold">
                                {activeVariant.label} mieści wszystkie przedmioty z minimalną kolizją czasową ({totalMin} min).
                              </span>{' '}
                              Algorytm przestawił pozostałe grupy tak, aby ograniczyć nakładanie się zajęć do minimum (preferując kolizje z udziałem wykładu).
                            </div>
                          </div>
                          {parentVariant && (
                            <button
                              type="button"
                              onClick={() => setActiveVariantId(parentVariant.id)}
                              className="px-2.5 py-1 bg-white border border-rose-300 rounded text-rose-950 font-medium hover:bg-rose-100 transition-colors cursor-pointer shrink-0"
                            >
                              Porównaj z {parentVariant.label} (0 nakładek)
                            </button>
                          )}
                        </div>
                        <ul className="space-y-1 pl-6 text-[11.5px] text-rose-900">
                          {activeVariant.timeOverlaps!.map((ov, ovIdx) => (
                            <li key={`${ov.day}-${ov.firstStartMin}-${ov.secondStartMin}-${ovIdx}`}>
                              <span className="font-semibold">{DAY_NAMES_PL[ov.day]}:</span>{' '}
                              {ov.firstCourseName} ({ov.firstClassType} gr. {ov.firstGroupNumber},{' '}
                              <span className="font-mono">{formatMinutes(ov.firstStartMin)}–{formatMinutes(ov.firstEndMin)}</span>)
                              {' × '}
                              {ov.secondCourseName} ({ov.secondClassType} gr. {ov.secondGroupNumber},{' '}
                              <span className="font-mono">{formatMinutes(ov.secondStartMin)}–{formatMinutes(ov.secondEndMin)}</span>)
                              {' — '}
                              <span className="font-mono font-semibold">nakładka {ov.overlapMinutes} min</span>
                              {ov.isEdgeOverlap && (
                                <span className="text-rose-700"> (na brzegu zajęć)</span>
                              )}
                              {ov.overlappingDatesCount !== undefined && ov.totalDatesCount !== undefined && (
                                <span className="text-rose-800 font-medium">
                                  {' · '}tylko {ov.overlappingDatesCount} z {ov.totalDatesCount} terminów
                                  {ov.overlapDates && ov.overlapDates.length <= 3
                                    ? ` (${ov.overlapDates.join(', ')})`
                                    : ''}
                                </span>
                              )}
                              {ov.commuteExtraMinutes && ov.commuteExtraMinutes > 0 && (
                                <span className="text-rose-700">
                                  {' · '}+{ov.commuteExtraMinutes} min dojazdu między budynkami
                                </span>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    );
                  })()}

                  {activeVariant?.relaxedMinBreakUsed && activeVariant.requestedMinBreakMinutes && (
                    <div className="bg-sky-50 border border-sky-200 rounded-lg px-4 py-2.5 flex items-center gap-2 text-xs text-sky-900">
                      <Clock className="w-4 h-4 text-sky-700 shrink-0" />
                      <span>
                        Aby zmieścić więcej przedmiotów bez nakładek, algorytm złagodził minimalną przerwę ({activeVariant.requestedMinBreakMinutes} min) w wybranych przejściach.
                      </span>
                    </div>
                  )}

                  {/* Partial conflict fallback notice if hard constraint couldn't fit 100% */}
                  {activeVariant && activeVariant.omittedUnits.length > 0 && (() => {
                    const blockedAltVariant = activeVariant.blockedAltId
                      ? solverResult.variants.find((v) => v.id === activeVariant.blockedAltId)
                      : undefined;
                    const overlapAltVariant = activeVariant.overlapAltId
                      ? solverResult.variants.find((v) => v.id === activeVariant.overlapAltId)
                      : undefined;
                    const overlapTotalMin = overlapAltVariant?.timeOverlaps
                      ? overlapAltVariant.timeOverlaps.reduce((acc, o) => acc + o.overlapMinutes, 0)
                      : 0;
                    return (
                      <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-900">
                        <div>
                          <span className="font-semibold">
                            Wykryto nieuniknioną kolizję przy obecnych ograniczeniach.
                          </span>{' '}
                          Algorytm ułożył maksymalny bezkolizyjny zestaw z uwzględnieniem priorytetów, pomijając:{' '}
                          <span className="font-medium">
                            {activeVariant.omittedUnits.join(', ')}
                          </span>
                          .
                        </div>
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                          {overlapAltVariant && (
                            <button
                              type="button"
                              onClick={() => setActiveVariantId(overlapAltVariant.id)}
                              className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-white border border-rose-300 rounded text-rose-950 font-semibold hover:bg-rose-50 cursor-pointer"
                            >
                              <AlertTriangle className="w-3.5 h-3.5 text-rose-600" />
                              Pokaż {overlapAltVariant.label} (wszystkie przedmioty, kolizja {overlapTotalMin} min)
                            </button>
                          )}
                          {blockedAltVariant && (
                            <button
                              type="button"
                              onClick={() => setActiveVariantId(blockedAltVariant.id)}
                              className="inline-flex items-center gap-1.5 px-2.5 py-1 bg-white border border-indigo-300 rounded text-indigo-950 font-semibold hover:bg-indigo-50 cursor-pointer"
                            >
                              <Clock className="w-3.5 h-3.5 text-indigo-600" />
                              Pokaż {blockedAltVariant.label} (z naruszeniem wyłączonych godzin)
                            </button>
                          )}
                          {(pinnedCount > 0 || excludedCount > 0 || dayLimitCount > 0 || blockedTimeSlots.length > 0) && (
                            <button
                              type="button"
                              onClick={() => {
                                setPinnedGroups({});
                                setExcludedGroups({});
                                setDayStartLimits({});
                                setBlockedTimeSlots([]);
                              }}
                              className="inline-flex items-center gap-1 px-2.5 py-1 bg-white border border-amber-300 rounded text-amber-900 font-medium hover:bg-amber-100 cursor-pointer"
                            >
                              <RotateCcw className="w-3 h-3" />
                              Resetuj ograniczenia
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })()}

                  {/* 15-minute Timetable Grid */}
                  <div className={isSolving ? 'opacity-60 pointer-events-none transition-opacity' : ''}>
                    <TimetableGrid
                      blocks={activeVariant?.blocks || []}
                      courses={courses}
                      pinnedGroups={pinnedGroups}
                      dayStartLimits={dayStartLimits}
                      blockedTimeSlots={blockedTimeSlots}
                      commuteMap={effectiveCommuteMap}
                      useTravelTimes={useTravelTimes}
                      travelMode={travelMode}
                      onPinGroup={handlePinGroup}
                      onExcludeGroup={handleExcludeGroup}
                      onInspectCommute={setInspectedEdge}
                    />
                  </div>

                  <p className="text-xs text-zinc-500">
                    Wskazówka: kliknij dowolny blok na siatce, aby zobaczyć alternatywne terminy grup, przypiąć grupę lub ją wykluczyć. Kliknięcie przycisku przejazdu między budynkami pozwala podejrzeć szczegóły trasy.
                  </p>
                </>
              )}
            </section>
          </div>
        )}

        {activeView === 'courses' && (
          connectionStatus === 'error' ? (
            <div className="bg-white border border-zinc-200 rounded-lg px-6 py-16 text-center space-y-3">
              <h2 className="text-base font-semibold text-zinc-900">
                brak połączeń z usos
              </h2>
              <p className="text-xs text-zinc-500">
                Nie udało się połączyć z bazą USOS API UW. Spróbuj odświeżyć połączenie.
              </p>
              <button
                type="button"
                onClick={() => handleFetchUsos()}
                className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-white bg-blue-700 rounded-md hover:bg-blue-800 transition-colors cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                Spróbuj ponownie
              </button>
            </div>
          ) : (
            <CoursesPanel
              subjectCodes={subjectCodes}
              enabledCodes={enabledCodes}
              priorityCodes={priorityCodes}
              courses={courses}
              pinnedGroups={pinnedGroups}
              excludedGroups={excludedGroups}
              preferredLecturers={preferredLecturers}
              avoidedLecturers={avoidedLecturers}
              onToggleCourse={handleToggleCourse}
              onTogglePriorityCourse={handleTogglePriorityCourse}
              onTogglePreferredLecturer={handleTogglePreferredLecturer}
              onToggleAvoidedLecturer={handleToggleAvoidedLecturer}
              onAddCourseCode={handleAddCourseCode}
              onRemoveCourseCode={handleRemoveCourseCode}
              onResetDefaultCodes={handleResetDefaultCodes}
              onPinGroup={handlePinGroup}
              onToggleExcludeGroup={handleToggleExcludeGroup}
            />
          )
        )}

        {activeView === 'algorithm' && (
          connectionStatus === 'error' ? (
            <div className="bg-white border border-zinc-200 rounded-lg px-6 py-16 text-center space-y-3">
              <h2 className="text-base font-semibold text-zinc-900">
                brak połączeń z usos
              </h2>
              <p className="text-xs text-zinc-500">
                Brak aktualnych danych z USOS API UW do uruchomienia algorytmu.
              </p>
            </div>
          ) : (
            <AlgorithmView
              variants={solverResult.variants}
              activeVariantId={activeVariant?.id || ''}
              stats={solverResult.stats}
              strategies={strategies}
              strategyWeights={strategyWeights}
              freeDays={strategies.includes('free_day') ? freeDays : []}
              minBreakMinutes={minBreakMinutes}
              travelMode={travelMode}
              useTravelTimes={useTravelTimes}
              useGoogleMaps={useGoogleMaps && hasMapsKey && !quotaExceeded}
              hasGeneratedPlan={hasGeneratedPlan}
              isSolving={isSolving}
              solverElapsedSec={solverElapsedSec}
              commuteEdges={activeCommuteEdges}
              onSelectVariant={(id) => {
                setActiveVariantId(id);
                setActiveView('timetable');
              }}
              onInspectCommute={setInspectedEdge}
            />
          )
        )}
      </main>

      {/* Non-Google-Maps route preview modal fallback */}
      {inspectedEdge && (!hasMapsKey || !useGoogleMaps || quotaExceeded) && (
        <RoutePreviewModal
          edge={inspectedEdge}
          hasMapsKey={hasMapsKey && !quotaExceeded}
          useGoogleMaps={false}
          onEnableGoogleMaps={() => handleToggleGoogleMaps(true)}
          onClose={() => setInspectedEdge(null)}
        />
      )}
    </div>
  );
};

export default function App() {
  const [quotaExceeded, setQuotaExceeded] = useState(false);

  useEffect(() => {
    const handler = () => setQuotaExceeded(true);
    window.addEventListener('gmp-quota-exceeded', handler);
    return () => window.removeEventListener('gmp-quota-exceeded', handler);
  }, []);

  return <PlannerShell hasMapsKey={Boolean(MAPS_API_KEY)} quotaExceeded={quotaExceeded} />;
}
