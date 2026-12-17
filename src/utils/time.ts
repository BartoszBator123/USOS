import { DayIndex, TravelModeOption, WeekParity } from '../types/schedule';

export const DAY_NAMES_PL: Record<DayIndex, string> = {
  0: 'Poniedziałek',
  1: 'Wtorek',
  2: 'Środa',
  3: 'Czwartek',
  4: 'Piątek',
  5: 'Sobota',
};

export const DAY_SHORT_PL: Record<DayIndex, string> = {
  0: 'Pn',
  1: 'Wt',
  2: 'Śr',
  3: 'Cz',
  4: 'Pt',
  5: 'Sb',
};

export const TRAVEL_MODE_LABELS_PL: Record<TravelModeOption, string> = {
  TRANSIT: 'Komunikacja miejska',
  WALKING: 'Pieszo',
  BICYCLING: 'Rower',
  DRIVING: 'Samochód',
};

export function formatMinutes(totalMinutes: number): string {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export function formatDurationPl(totalMinutes: number): string {
  const h = Math.floor(totalMinutes / 60);
  const m = totalMinutes % 60;
  if (h === 0) return `${m} min`;
  if (m === 0) return `${h} h`;
  return `${h} h ${m} min`;
}

export function normalizeWeekParity(frequency?: string): WeekParity {
  if (!frequency) return 'every';
  const f = frequency.toLowerCase();
  if (f.includes('odd') || f.includes('nieparz')) return 'odd';
  if (f.includes('even') || f.includes('parz')) return 'even';
  return 'every';
}

export function formatFrequencyShortPl(frequency?: string): string | null {
  const parity = normalizeWeekParity(frequency);
  if (parity === 'even') return 'tyg. parz.';
  if (parity === 'odd') return 'tyg. nieparz.';
  return null;
}

export function frequenciesOverlap(f1?: string, f2?: string): boolean {
  const p1 = normalizeWeekParity(f1);
  const p2 = normalizeWeekParity(f2);
  if (p1 === 'every' || p2 === 'every') return true;
  return p1 === p2;
}

export interface MeetingDateOverlapInfo {
  overlaps: boolean;
  overlappingDates: string[];
  totalReferenceDates: number;
  ratio: number; // 0..1 fraction of meetings in semester that collide
}

export function computeMeetingDateOverlapInfo(
  a: { frequency?: string; occurrenceDates?: string[] },
  b: { frequency?: string; occurrenceDates?: string[] }
): MeetingDateOverlapInfo {
  const datesA = a.occurrenceDates;
  const datesB = b.occurrenceDates;
  if (datesA && datesA.length > 0 && datesB && datesB.length > 0) {
    const setB = new Set(datesB);
    const overlappingDates: string[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < datesA.length; i++) {
      const da = datesA[i];
      if (setB.has(da) && !seen.has(da)) {
        seen.add(da);
        overlappingDates.push(da);
      }
    }
    if (overlappingDates.length === 0) {
      return { overlaps: false, overlappingDates: [], totalReferenceDates: 0, ratio: 0 };
    }
    overlappingDates.sort();
    const totalReferenceDates = Math.max(1, Math.min(datesA.length, datesB.length));
    const ratio = Math.min(1, overlappingDates.length / totalReferenceDates);
    return { overlaps: true, overlappingDates, totalReferenceDates, ratio };
  }

  const p1 = normalizeWeekParity(a.frequency);
  const p2 = normalizeWeekParity(b.frequency);
  if (p1 !== 'every' && p2 !== 'every' && p1 !== p2) {
    return { overlaps: false, overlappingDates: [], totalReferenceDates: 0, ratio: 0 };
  }
  const ratio = p1 === 'every' && p2 === 'every' ? 1 : 0.5;
  return { overlaps: true, overlappingDates: [], totalReferenceDates: 0, ratio };
}

export function meetingsTemporalOverlap(
  a: { frequency?: string; occurrenceDates?: string[] },
  b: { frequency?: string; occurrenceDates?: string[] }
): boolean {
  return computeMeetingDateOverlapInfo(a, b).overlaps;
}
