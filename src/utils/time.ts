import { DayIndex } from '../types/schedule';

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
