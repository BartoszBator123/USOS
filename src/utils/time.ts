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
  if (f.includes('even')) return 'even';
  if (f.includes('odd')) return 'odd';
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

export function meetingsTemporalOverlap(
  a: { frequency?: string; occurrenceDates?: string[] },
  b: { frequency?: string; occurrenceDates?: string[] }
): boolean {
  const datesA = a.occurrenceDates;
  const datesB = b.occurrenceDates;
  if (datesA && datesA.length > 0 && datesB && datesB.length > 0) {
    for (let i = 0; i < datesA.length; i++) {
      const da = datesA[i];
      for (let j = 0; j < datesB.length; j++) {
        if (da === datesB[j]) return true;
      }
    }
    return false;
  }
  return frequenciesOverlap(a.frequency, b.frequency);
}
