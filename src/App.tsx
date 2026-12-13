import { useEffect, useMemo, useState } from 'react';
import { RefreshCw, RotateCcw, Unlock } from 'lucide-react';
import { AlgorithmView } from './components/AlgorithmView';
import { CoursesPanel } from './components/CoursesPanel';
import { TimetableGrid } from './components/TimetableGrid';
import { DEFAULT_SUBJECT_CODES } from './data/fallbackCourses';
import {
  DEFAULT_UW_TERMS,
  fetchUsosTerms,
  pickTeachingWeekMonday,
  syncCoursesWithUsos,
} from './data/usosApi';
import { solveSchedule } from './solver/scheduleSolver';
import {
  CourseData,
  DayIndex,
  OptimizationStrategy,
  UsosTerm,
} from './types/schedule';
import { DAY_NAMES_PL, formatDurationPl, formatMinutes } from './utils/time';

type ActiveView = 'timetable' | 'courses' | 'algorithm';
type ConnectionStatus = 'loading' | 'connected' | 'error';

const STRATEGIES: Array<{ id: OptimizationStrategy; label: string }> = [
  { id: 'balanced', label: 'Zbalansowany' },
  { id: 'min_gaps', label: 'Minimum okienek' },
  { id: 'min_days', label: 'Najmniej dni' },
  { id: 'late_start', label: 'Późne poranki' },
  { id: 'early_end', label: 'Wczesne końce' },
];

const WEEKDAYS: DayIndex[] = [0, 1, 2, 3, 4];

// 15-minute start options from 08:15 to 18:00 plus full-day exclusion (1440)
const START_HOUR_OPTIONS: Array<{ value: number; label: string }> = [
  ...Array.from({ length: (18 * 60 - (8 * 60 + 15)) / 15 + 1 }, (_, i) => {
    const mins = 8 * 60 + 15 + i * 15;
    return { value: mins, label: `od ${formatMinutes(mins)}` };
  }),
  { value: 24 * 60, label: 'Wolny dzień' },
];

const STORAGE_KEY = 'planer_usos_uw_state_v1';

interface PersistedState {
  subjectCodes: string[];
  enabledCodes: string[];
  strategy: OptimizationStrategy;
  minBreakMinutes: number;
  pinnedGroups: Record<string, number>;
  excludedGroups: Record<string, number[]>;
  dayStartLimits?: Partial<Record<DayIndex, number>>;
}

function loadPersistedState(): PersistedState | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    return JSON.parse(raw) as PersistedState;
  } catch {
    return null;
  }
}

export default function App() {
  const saved = useMemo(() => loadPersistedState(), []);

  const [activeView, setActiveView] = useState<ActiveView>('timetable');
  const [subjectCodes, setSubjectCodes] = useState<string[]>(
    saved?.subjectCodes?.length ? saved.subjectCodes : DEFAULT_SUBJECT_CODES
  );
  const [enabledCodes, setEnabledCodes] = useState<Set<string>>(
    () => new Set(saved?.enabledCodes?.length ? saved.enabledCodes : DEFAULT_SUBJECT_CODES)
  );
  const [courses, setCourses] = useState<Record<string, CourseData>>({});
  const [terms, setTerms] = useState<UsosTerm[]>(DEFAULT_UW_TERMS);
  const [selectedTermId, setSelectedTermId] = useState<string>(DEFAULT_UW_TERMS[2].id);
  const [weekMonday, setWeekMonday] = useState<string>(() =>
    pickTeachingWeekMonday(DEFAULT_UW_TERMS[2])
  );

  const [strategy, setStrategy] = useState<OptimizationStrategy>(
    saved?.strategy || 'balanced'
  );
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
  const [activeVariantId, setActiveVariantId] = useState<string>('variant-1');

  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>('loading');
  const [isSyncing, setIsSyncing] = useState<boolean>(true);
  const [syncNotice, setSyncNotice] = useState<string>('Łączenie z usosapps.uw.edu.pl...');
  const [solveTick, setSolveTick] = useState<number>(0);

  // Persist user preferences locally
  useEffect(() => {
    try {
      const payload: PersistedState = {
        subjectCodes,
        enabledCodes: Array.from(enabledCodes),
        strategy,
        minBreakMinutes,
        pinnedGroups,
        excludedGroups,
        dayStartLimits,
      };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(payload));
    } catch {
      // Ignore storage quota errors
    }
  }, [
    subjectCodes,
    enabledCodes,
    strategy,
    minBreakMinutes,
    pinnedGroups,
    excludedGroups,
    dayStartLimits,
  ]);

  // Load live timetable from UW USOS API on mount
  useEffect(() => {
    let cancelled = false;
    async function initUsos() {
      setConnectionStatus('loading');
      setIsSyncing(true);
      setSyncNotice('Łączenie z usosapps.uw.edu.pl...');

      const { terms: loadedTerms, live: termsLive } = await fetchUsosTerms();
      if (cancelled) return;
      setTerms(loadedTerms);

      if (!termsLive) {
        setIsSyncing(false);
        setConnectionStatus('error');
        setCourses({});
        setSyncNotice('brak połączeń z usos');
        return;
      }

      const todayIso = new Date().toISOString().slice(0, 10);
      const currentOrLatest =
        loadedTerms.find((t) => t.startDate <= todayIso && t.endDate >= todayIso) ||
        loadedTerms.find((t) => t.id === '2025L') ||
        loadedTerms.find((t) => t.isActive) ||
        loadedTerms[0];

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
      if (cancelled) return;

      // If active term returned 0 classes (e.g. summer -L courses queried during winter -Z),
      // probe recent semesters so the user sees actual scheduled classes if available in USOS
      if (result.networkReachable && result.liveCoursesCount === 0) {
        const candidateTerms = loadedTerms
          .filter((t) => t.id !== currentOrLatest.id)
          .slice(0, 5);
        for (const altTerm of candidateTerms) {
          const altMonday = pickTeachingWeekMonday(altTerm);
          const altRes = await syncCoursesWithUsos(subjectCodes, altTerm.id, altMonday);
          if (cancelled) return;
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
      if (result.liveCoursesCount > 0) {
        setSyncNotice(
          `USOS API UW (${chosenTerm.id}) · Pobrano ${result.liveCoursesCount}/${subjectCodes.length} przedmiotów`
        );
      } else {
        setSyncNotice(
          `Połączono z USOS API UW (${chosenTerm.id}), brak zajęć w tygodniu od ${chosenMonday}`
        );
      }
    }
    initUsos();
    return () => {
      cancelled = true;
    };
    // Run only once on initial mount
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleFetchUsos = async (termOverride?: string, mondayOverride?: string) => {
    const termToUse = termOverride || selectedTermId;
    const mondayToUse = mondayOverride || weekMonday;
    setIsSyncing(true);
    setConnectionStatus('loading');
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

  const activeCoursesList = useMemo(() => {
    return subjectCodes
      .filter((code) => enabledCodes.has(code))
      .map((code) => courses[code])
      .filter((c): c is CourseData => Boolean(c) && c.units.length > 0);
  }, [subjectCodes, enabledCodes, courses]);

  const solverResult = useMemo(() => {
    void solveTick;
    return solveSchedule(activeCoursesList, {
      strategy,
      minBreakMinutes,
      pinnedGroups,
      excludedGroups,
      dayStartLimits,
      maxVariants: 6,
    });
  }, [
    activeCoursesList,
    strategy,
    minBreakMinutes,
    pinnedGroups,
    excludedGroups,
    dayStartLimits,
    solveTick,
  ]);

  const activeVariant = useMemo(() => {
    return (
      solverResult.variants.find((v) => v.id === activeVariantId) ||
      solverResult.variants[0] ||
      null
    );
  }, [solverResult.variants, activeVariantId]);

  const handleTermChange = (termId: string) => {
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

  const handleAddCourseCode = async (code: string) => {
    if (!subjectCodes.includes(code)) {
      setSubjectCodes((prev) => [...prev, code]);
    }
    setEnabledCodes((prev) => new Set(prev).add(code));

    if (!courses[code]) {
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
  };

  const handleResetDefaultCodes = () => {
    setSubjectCodes(DEFAULT_SUBJECT_CODES);
    setEnabledCodes(new Set(DEFAULT_SUBJECT_CODES));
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
    // Ensure pinned group is not simultaneously excluded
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

  const handleToggleDayStartLimit = (day: DayIndex) => {
    setDayStartLimits((prev) => {
      const next = { ...prev };
      if (next[day] !== undefined) {
        delete next[day];
      } else {
        next[day] = 10 * 60; // Default 10:00 when enabling a day filter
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

  return (
    <div className="min-h-screen bg-[#FAFAFA] text-[#09090B] flex flex-col">
      {/* Top Bar Contract: 3 zones separated by gap-8 */}
      <header className="bg-white border-b border-zinc-200">
        <div className="max-w-[1440px] mx-auto px-6 h-14 flex items-center justify-between gap-8">
          {/* Zone 1: Brand wordmark */}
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

          {/* Zone 2: Clean single-line text navigation links */}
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

          {/* Zone 3: 1 Primary Action */}
          <div className="shrink-0">
            <button
              type="button"
              onClick={() => {
                setSolveTick((t) => t + 1);
                setActiveVariantId('variant-1');
                setActiveView('timetable');
              }}
              className="px-4 py-2 text-xs font-semibold text-white bg-blue-700 rounded-md hover:bg-blue-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              Ułóż plan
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
                      onChange={(e) => setWeekMonday(e.target.value)}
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

              {/* Optimization Strategy */}
              <div className="p-4 space-y-3">
                <h2 className="text-xs font-semibold text-zinc-900">
                  Priorytet algorytmu
                </h2>
                <div className="grid grid-cols-1 gap-1.5">
                  {STRATEGIES.map((s) => {
                    const active = strategy === s.id;
                    return (
                      <button
                        key={s.id}
                        type="button"
                        onClick={() => {
                          setStrategy(s.id);
                          setActiveVariantId('variant-1');
                        }}
                        className={`px-3 py-1.5 text-left text-xs rounded border transition-colors cursor-pointer ${
                          active
                            ? 'bg-blue-50 border-blue-600 text-blue-900 font-semibold'
                            : 'bg-white border-zinc-200 text-zinc-700 hover:border-zinc-300'
                        }`}
                      >
                        {s.label}
                      </button>
                    );
                  })}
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

              {/* Subject Codes List */}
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
                    return (
                      <label
                        key={code}
                        className="py-2 flex items-start gap-2.5 cursor-pointer group"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => handleToggleCourse(code)}
                          className="mt-0.5 h-3.5 w-3.5 rounded border-zinc-300 text-blue-700 focus:ring-blue-600 cursor-pointer"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="font-mono text-[11px] font-medium text-zinc-700 group-hover:text-zinc-950 truncate">
                            {code}
                          </div>
                          <div className="text-xs text-zinc-500 truncate">
                            {course?.name || 'Ładowanie...'}
                          </div>
                        </div>
                      </label>
                    );
                  })}
                </div>

                {(pinnedCount > 0 || excludedCount > 0) && (
                  <div className="pt-2 border-t border-zinc-100 flex items-center justify-between gap-2 text-[11px] text-zinc-500">
                    <span>
                      Przypięte: {pinnedCount} · Wykluczone: {excludedCount}
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setPinnedGroups({});
                        setExcludedGroups({});
                      }}
                      className="inline-flex items-center gap-1 text-blue-700 hover:underline cursor-pointer"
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
                  {/* Variant Selector & Active Plan Metrics */}
                  <div className="bg-white border border-zinc-200 rounded-lg p-3.5 flex flex-wrap items-center justify-between gap-4">
                    <div className="flex flex-wrap items-center gap-1.5">
                      {solverResult.variants.map((variant) => {
                        const isActive = activeVariant?.id === variant.id;
                        return (
                          <button
                            key={variant.id}
                            type="button"
                            onClick={() => setActiveVariantId(variant.id)}
                            className={`px-3 py-1.5 rounded-md text-xs transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                              isActive
                                ? 'bg-blue-700 text-white font-semibold'
                                : 'bg-zinc-100 text-zinc-700 hover:bg-zinc-200/80 font-medium'
                            }`}
                          >
                            {variant.label}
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
                          {solverResult.stats.isPartialFallback
                            ? `Pominięto ${activeVariant.omittedUnits.length}`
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
                        <span aria-hidden="true">·</span>
                        <span className="font-mono">
                          {formatMinutes(activeVariant.metrics.earliestStartMin)}–
                          {formatMinutes(activeVariant.metrics.latestEndMin)}
                        </span>
                      </div>
                    )}
                  </div>

                  {/* Partial conflict fallback notice if hard constraint couldn't fit 100% */}
                  {solverResult.stats.isPartialFallback && activeVariant && (
                    <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-amber-900">
                      <div>
                        <span className="font-semibold">
                          Wykryto nieuniknioną kolizję przy obecnych ograniczeniach.
                        </span>{' '}
                        Algorytm ułożył maksymalny bezkolizyjny zestaw, pomijając:{' '}
                        <span className="font-mono font-medium">
                          {activeVariant.omittedUnits.join(', ')}
                        </span>
                        .
                      </div>
                      {(pinnedCount > 0 || excludedCount > 0 || dayLimitCount > 0) && (
                        <button
                          type="button"
                          onClick={() => {
                            setPinnedGroups({});
                            setExcludedGroups({});
                            setDayStartLimits({});
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-1 bg-white border border-amber-300 rounded text-amber-900 font-medium hover:bg-amber-100 cursor-pointer shrink-0"
                        >
                          <RotateCcw className="w-3 h-3" />
                          Resetuj ograniczenia
                        </button>
                      )}
                    </div>
                  )}

                  {/* 15-minute Timetable Grid */}
                  <TimetableGrid
                    blocks={activeVariant?.blocks || []}
                    courses={courses}
                    pinnedGroups={pinnedGroups}
                    dayStartLimits={dayStartLimits}
                    onPinGroup={handlePinGroup}
                    onExcludeGroup={handleExcludeGroup}
                  />

                  <p className="text-xs text-zinc-500">
                    Wskazówka: kliknij dowolny blok na siatce, aby zobaczyć alternatywne terminy grup tego przedmiotu, przypiąć grupę lub ją wykluczyć — algorytm natychmiast przeliczy warianty.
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
              courses={courses}
              pinnedGroups={pinnedGroups}
              excludedGroups={excludedGroups}
              onToggleCourse={handleToggleCourse}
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
              strategy={strategy}
              minBreakMinutes={minBreakMinutes}
              onSelectVariant={(id) => {
                setActiveVariantId(id);
                setActiveView('timetable');
              }}
            />
          )
        )}
      </main>
    </div>
  );
}
