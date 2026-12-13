import {
  CourseData,
  CourseUnit,
  DayIndex,
  GroupOption,
  TimeMeeting,
  UsosTerm,
} from '../types/schedule';

const USOS_BASES = [
  'https://usosapps.uw.edu.pl/services',
  'https://apps.usos.uw.edu.pl/services',
];

export const DEFAULT_UW_TERMS: UsosTerm[] = [
  { id: '2026L', name: 'Semestr letni 2026/27', startDate: '2027-02-15', endDate: '2027-06-06', isActive: true },
  { id: '2026Z', name: 'Semestr zimowy 2026/27', startDate: '2026-10-01', endDate: '2027-01-24', isActive: true },
  { id: '2025L', name: 'Semestr letni 2025/26', startDate: '2026-02-16', endDate: '2026-06-07', isActive: true },
  { id: '2025Z', name: 'Semestr zimowy 2025/26', startDate: '2025-10-01', endDate: '2026-01-25', isActive: true },
  { id: '2024L', name: 'Semestr letni 2024/25', startDate: '2025-02-17', endDate: '2025-06-08' },
  { id: '2024Z', name: 'Semestr zimowy 2024/25', startDate: '2024-10-01', endDate: '2025-01-26' },
];

class UsosHttpError extends Error {
  status: number;
  constructor(status: number) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

interface LangDict {
  pl?: string;
  en?: string;
}

interface UsosActivityRaw {
  start_time: string;
  end_time: string;
  name?: LangDict;
  classtype_name?: LangDict;
  group_number?: number;
  unit_id?: number;
  building_name?: LangDict;
  room_number?: string;
  frequency?: string;
}

interface UsosCourseRaw {
  id: string;
  name?: LangDict;
  profile_url?: string;
}

interface UsosTermRaw {
  id: string;
  name?: LangDict;
  start_date?: string;
  end_date?: string;
  is_active?: boolean;
}

function buildUrl(base: string, path: string, params: Record<string, string | number>): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    qs.set(k, String(v));
  }
  const suffix = qs.toString();
  return suffix ? `${base}/${path}?${suffix}` : `${base}/${path}`;
}

let proxyAvailable: boolean | null =
  typeof window !== 'undefined' && window.location.hostname.endsWith('.github.io')
    ? false
    : null;

async function callUsosEndpoint<T>(
  path: string,
  params: Record<string, string | number>,
  timeoutMs = 8000
): Promise<T> {
  // 1. Try same-origin backend proxy when available (e.g. local/Cloud Run Express)
  if (proxyAvailable !== false) {
    const proxyUrl = buildUrl('/api/usos', path, params);
    try {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetch(proxyUrl, { signal: controller.signal });
      window.clearTimeout(timer);

      const contentType = res.headers.get('content-type') || '';
      if (res.ok && contentType.includes('application/json')) {
        proxyAvailable = true;
        return (await res.json()) as T;
      }
      if (res.status === 502) {
        proxyAvailable = true;
        throw new Error('USOS_UNREACHABLE');
      }
      if (res.status >= 400 && contentType.includes('application/json')) {
        proxyAvailable = true;
        throw new UsosHttpError(res.status);
      }
      // Static host (e.g. GitHub Pages) returns text/html 404/200 SPA fallback
      proxyAvailable = false;
    } catch (err) {
      if (err instanceof UsosHttpError) {
        throw err;
      }
      if (err instanceof Error && err.message === 'USOS_UNREACHABLE') {
        throw err;
      }
      proxyAvailable = false;
    }
  }

  // 2. Direct CORS fetch to UW USOS API (works directly from GitHub Pages)
  let lastError: unknown;
  for (const base of USOS_BASES) {
    const url = buildUrl(base, path, params);
    try {
      const controller = new AbortController();
      const timer = window.setTimeout(() => controller.abort(), timeoutMs);
      const res = await fetch(url, { mode: 'cors', signal: controller.signal });
      window.clearTimeout(timer);
      if (res.ok) {
        return (await res.json()) as T;
      }
      const contentType = res.headers.get('content-type') || '';
      if (res.status >= 400 && contentType.includes('application/json')) {
        throw new UsosHttpError(res.status);
      }
    } catch (err) {
      if (err instanceof UsosHttpError) {
        throw err;
      }
      lastError = err;
    }
  }

  throw lastError instanceof Error ? lastError : new Error('Nie udało się połączyć z USOS API UW');
}

export function pickTeachingWeekMonday(term: UsosTerm): string {
  // Choose a Monday ~2 weeks after term start to skip organizational/holiday days
  const start = new Date(`${term.startDate}T12:00:00`);
  if (Number.isNaN(start.getTime())) {
    return '2026-03-09';
  }
  start.setDate(start.getDate() + 14);
  const day = start.getDay(); // 0=Sun, 1=Mon...
  const diffToMon = day === 0 ? 1 : day === 1 ? 0 : 8 - day;
  start.setDate(start.getDate() + diffToMon);
  return start.toISOString().slice(0, 10);
}

export async function fetchUsosTerms(): Promise<{ terms: UsosTerm[]; live: boolean }> {
  try {
    const raw = await callUsosEndpoint<UsosTermRaw[]>('terms/terms_index', {
      term_type: 'semester',
    });
    if (!Array.isArray(raw) || raw.length === 0) {
      return { terms: DEFAULT_UW_TERMS, live: false };
    }
    const filtered = raw
      .filter((t) => /^(\d{4}[ZL]|\d{4}\/\d{2}-[ZL])$/.test(t.id) && t.start_date && t.end_date)
      .map((t) => ({
        id: t.id,
        name: t.name?.pl || t.name?.en || t.id,
        startDate: t.start_date!,
        endDate: t.end_date!,
        isActive: Boolean(t.is_active),
      }))
      .sort((a, b) => b.startDate.localeCompare(a.startDate))
      .slice(0, 12);

    return {
      terms: filtered.length > 0 ? filtered : DEFAULT_UW_TERMS,
      live: true,
    };
  } catch {
    return { terms: DEFAULT_UW_TERMS, live: false };
  }
}

function parseUsosDateTime(dateTimeStr: string): { day: DayIndex; minutes: number } | null {
  // Expected format: "YYYY-MM-DD HH:MM:SS"
  const [datePart, timePart] = dateTimeStr.split(' ');
  if (!datePart || !timePart) return null;
  const dateObj = new Date(`${datePart}T12:00:00`);
  if (Number.isNaN(dateObj.getTime())) return null;
  const jsDay = dateObj.getDay(); // 0=Sun, 1=Mon ... 6=Sat
  if (jsDay === 0) return null; // Skip Sunday
  const day = (jsDay - 1) as DayIndex; // 0=Mon .. 5=Sat
  const [hh, mm] = timePart.split(':').map(Number);
  if (Number.isNaN(hh) || Number.isNaN(mm)) return null;
  return { day, minutes: hh * 60 + mm };
}

function inferFacultyFromCode(code: string): string {
  if (code.startsWith('1200-')) return 'Wydział Chemii UW';
  if (code.startsWith('1100-')) return 'Wydział Fizyki UW';
  if (code.startsWith('1000-')) return 'Wydział Matematyki, Informatyki i Mechaniki UW';
  if (code.startsWith('1400-')) return 'Wydział Biologii UW';
  return 'Uniwersytet Warszawski';
}

function normalizeActivitiesToUnits(activities: UsosActivityRaw[]): CourseUnit[] {
  const unitMap = new Map<
    string,
    {
      unitId?: number;
      classType: string;
      groups: Map<number, TimeMeeting[]>;
    }
  >();

  for (const act of activities) {
    const startParsed = parseUsosDateTime(act.start_time);
    const endParsed = parseUsosDateTime(act.end_time);
    if (!startParsed || !endParsed) continue;
    if (endParsed.minutes <= startParsed.minutes) continue;

    const classType = act.classtype_name?.pl || act.classtype_name?.en || 'Zajęcia';
    const unitKey = act.unit_id ? `${act.unit_id}` : classType;
    const groupNumber = typeof act.group_number === 'number' ? act.group_number : 1;

    if (!unitMap.has(unitKey)) {
      unitMap.set(unitKey, {
        unitId: act.unit_id,
        classType,
        groups: new Map(),
      });
    }
    const unitEntry = unitMap.get(unitKey)!;
    if (!unitEntry.groups.has(groupNumber)) {
      unitEntry.groups.set(groupNumber, []);
    }

    const meeting: TimeMeeting = {
      day: startParsed.day,
      startMin: startParsed.minutes,
      endMin: endParsed.minutes,
      building: act.building_name?.pl || act.building_name?.en,
      room: act.room_number || undefined,
      frequency: act.frequency || undefined,
    };

    const existing = unitEntry.groups.get(groupNumber)!;
    const isDup = existing.some(
      (m) =>
        m.day === meeting.day &&
        m.startMin === meeting.startMin &&
        m.endMin === meeting.endMin
    );
    if (!isDup) {
      existing.push(meeting);
    }
  }

  const units: CourseUnit[] = [];
  for (const [unitKey, entry] of unitMap.entries()) {
    const groups: GroupOption[] = Array.from(entry.groups.entries())
      .sort(([a], [b]) => a - b)
      .map(([groupNumber, meetings]) => ({
        groupNumber,
        meetings: meetings.sort((a, b) => a.day - b.day || a.startMin - b.startMin),
      }));

    if (groups.length > 0) {
      units.push({
        unitKey,
        unitId: entry.unitId,
        classType: entry.classType,
        groups,
      });
    }
  }

  return units;
}

export interface UsosSyncResult {
  courses: Record<string, CourseData>;
  liveCoursesCount: number;
  emptyCourses: string[];
  networkReachable: boolean;
}

export async function syncCoursesWithUsos(
  courseCodes: string[],
  termId: string,
  weekStartMonday: string
): Promise<UsosSyncResult> {
  const courses: Record<string, CourseData> = {};
  let liveCoursesCount = 0;
  const emptyCourses: string[] = [];
  let anySuccess = false;

  // Compute second week date to capture biweekly activities too
  const week2Date = new Date(`${weekStartMonday}T12:00:00`);
  week2Date.setDate(week2Date.getDate() + 7);
  const week2Monday = week2Date.toISOString().slice(0, 10);

  await Promise.all(
    courseCodes.map(async (code) => {
      const trimmed = code.trim();
      if (!trimmed) return;
      try {
        const [courseMeta, ttWeek1, ttWeek2] = await Promise.all([
          callUsosEndpoint<UsosCourseRaw>('courses/course', {
            course_id: trimmed,
            fields: 'id|name|profile_url',
          }),
          callUsosEndpoint<UsosActivityRaw[]>('tt/course_edition', {
            course_id: trimmed,
            term_id: termId,
            start: weekStartMonday,
            days: 7,
            fields:
              'start_time|end_time|name|classtype_name|group_number|unit_id|building_name|room_number|frequency',
          }).catch((e) => {
            if (e instanceof UsosHttpError) return [] as UsosActivityRaw[];
            throw e;
          }),
          callUsosEndpoint<UsosActivityRaw[]>('tt/course_edition', {
            course_id: trimmed,
            term_id: termId,
            start: week2Monday,
            days: 7,
            fields:
              'start_time|end_time|name|classtype_name|group_number|unit_id|building_name|room_number|frequency',
          }).catch((e) => {
            if (e instanceof UsosHttpError) return [] as UsosActivityRaw[];
            throw e;
          }),
        ]);

        anySuccess = true;
        const combined = [
          ...(Array.isArray(ttWeek1) ? ttWeek1 : []),
          ...(Array.isArray(ttWeek2) ? ttWeek2 : []),
        ];
        const units = normalizeActivitiesToUnits(combined);

        if (units.length > 0) {
          liveCoursesCount++;
          courses[trimmed] = {
            id: trimmed,
            name: courseMeta?.name?.pl || courseMeta?.name?.en || trimmed,
            faculty: inferFacultyFromCode(trimmed),
            profileUrl:
              courseMeta?.profile_url ||
              `https://usosweb.uw.edu.pl/kontroler.php?_action=katalog2/przedmioty/pokazPrzedmiot&prz_kod=${encodeURIComponent(trimmed)}`,
            source: 'usos_live',
            units,
          };
          return;
        }

        emptyCourses.push(trimmed);
        courses[trimmed] = {
          id: trimmed,
          name: courseMeta?.name?.pl || courseMeta?.name?.en || trimmed,
          faculty: inferFacultyFromCode(trimmed),
          profileUrl: courseMeta?.profile_url,
          source: 'usos_live',
          units: [],
          fetchError: `Brak terminów w USOS API dla semestru ${termId} (tydzień od ${weekStartMonday}).`,
        };
      } catch (err) {
        if (err instanceof UsosHttpError) {
          anySuccess = true;
          emptyCourses.push(trimmed);
          courses[trimmed] = {
            id: trimmed,
            name: trimmed,
            faculty: inferFacultyFromCode(trimmed),
            source: 'usos_live',
            units: [],
            fetchError: `Nie znaleziono kodu przedmiotu ${trimmed} w USOS UW.`,
          };
        }
      }
    })
  );

  return {
    courses,
    liveCoursesCount,
    emptyCourses,
    networkReachable: anySuccess,
  };
}
