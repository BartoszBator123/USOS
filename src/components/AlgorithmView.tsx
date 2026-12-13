import React from 'react';
import { Check } from 'lucide-react';
import {
  OptimizationStrategy,
  ScheduleVariant,
  SolverStats,
} from '../types/schedule';
import { formatDurationPl, formatMinutes } from '../utils/time';

interface AlgorithmViewProps {
  variants: ScheduleVariant[];
  activeVariantId: string;
  stats: SolverStats;
  strategy: OptimizationStrategy;
  minBreakMinutes: number;
  onSelectVariant: (id: string) => void;
}

const STRATEGY_LABELS: Record<OptimizationStrategy, string> = {
  balanced: 'Zbalansowany (okienka + dni + godziny)',
  min_gaps: 'Ścisła minimalizacja okienek',
  min_days: 'Minimalizacja liczby dni na uczelni',
  late_start: 'Preferencja późniejszych poranków',
  early_end: 'Preferencja wcześniejszych końców',
};

export const AlgorithmView: React.FC<AlgorithmViewProps> = ({
  variants,
  activeVariantId,
  stats,
  strategy,
  minBreakMinutes,
  onSelectVariant,
}) => {
  return (
    <div className="space-y-8">
      {/* 4-column unboxed solver KPI strip */}
      <div className="bg-white border border-zinc-200 rounded-lg grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-zinc-200">
        <div className="p-5">
          <div className="text-xs text-zinc-500">Zmienne decyzyjne</div>
          <div className="font-mono text-2xl font-semibold text-zinc-900 tabular-nums mt-1">
            {stats.totalVariables}
          </div>
          <div className="text-xs text-zinc-500 mt-1">
            Przestrzeń: {stats.totalCombinationsSpace.toLocaleString('pl-PL')} kombinacji
          </div>
        </div>

        <div className="p-5">
          <div className="text-xs text-zinc-500">Odwiedzone węzły CSP</div>
          <div className="font-mono text-2xl font-semibold text-zinc-900 tabular-nums mt-1">
            {stats.nodesVisited.toLocaleString('pl-PL')}
          </div>
          <div className="text-xs text-zinc-500 mt-1">
            Przycięto {stats.prunedBranches.toLocaleString('pl-PL')} gałęzi kolizyjnych
          </div>
        </div>

        <div className="p-5">
          <div className="text-xs text-zinc-500">Bezkolizyjne plany</div>
          <div className="font-mono text-2xl font-semibold text-zinc-900 tabular-nums mt-1">
            {stats.validFound.toLocaleString('pl-PL')}
          </div>
          <div className="text-xs text-zinc-500 mt-1">
            Wybrano {stats.variantsReturned} zróżnicowanych wariantów
          </div>
        </div>

        <div className="p-5">
          <div className="text-xs text-zinc-500">Czas obliczeń</div>
          <div className="font-mono text-2xl font-semibold text-zinc-900 tabular-nums mt-1">
            {stats.elapsedMs.toFixed(1)} ms
          </div>
          <div className="text-xs text-zinc-500 mt-1">
            Min. przerwa: {minBreakMinutes} min
          </div>
        </div>
      </div>

      {/* Variant comparison table */}
      <div className="bg-white border border-zinc-200 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-zinc-200 flex flex-wrap items-baseline justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold text-zinc-900">
              Porównanie wygenerowanych wariantów
            </h2>
            <p className="text-xs text-zinc-500 mt-0.5">
              Aktywna funkcja celu: {STRATEGY_LABELS[strategy]}
            </p>
          </div>
          <span className="font-mono text-xs text-zinc-500 tabular-nums">
            Niższy wynik kary = lepsze dopasowanie
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-zinc-200 bg-zinc-50/70 text-xs text-zinc-500">
                <th className="py-2.5 px-4 font-medium">Wariant</th>
                <th className="py-2.5 px-4 font-medium">Charakterystyka</th>
                <th className="py-2.5 px-4 font-medium text-right">Dni</th>
                <th className="py-2.5 px-4 font-medium text-right">Okienka / tydz.</th>
                <th className="py-2.5 px-4 font-medium text-right">Okno godzinowe</th>
                <th className="py-2.5 px-4 font-medium text-right">Odchylenie dnia</th>
                <th className="py-2.5 px-4 font-medium text-right">Kara</th>
                <th className="py-2.5 px-4 font-medium text-right">Podgląd</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 text-xs">
              {variants.map((v) => {
                const isActive = v.id === activeVariantId;
                return (
                  <tr
                    key={v.id}
                    className={isActive ? 'bg-blue-50/40' : 'hover:bg-zinc-50/80'}
                  >
                    <td className="py-3 px-4 font-semibold text-zinc-900 whitespace-nowrap">
                      {v.label}
                    </td>
                    <td className="py-3 px-4 text-zinc-600 whitespace-nowrap">{v.tag}</td>
                    <td className="py-3 px-4 font-mono tabular-nums text-right text-zinc-800">
                      {v.metrics.activeDays}
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-right text-zinc-800">
                      {formatDurationPl(v.metrics.gapMinutes)}
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-right text-zinc-600 whitespace-nowrap">
                      {v.metrics.earliestStartMin > 0
                        ? `${formatMinutes(v.metrics.earliestStartMin)}–${formatMinutes(v.metrics.latestEndMin)}`
                        : '—'}
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-right text-zinc-600">
                      ±{v.metrics.dailyLoadStdDev} min
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-right font-semibold text-zinc-900">
                      {v.metrics.score}
                    </td>
                    <td className="py-3 px-4 text-right whitespace-nowrap">
                      <button
                        type="button"
                        onClick={() => onSelectVariant(v.id)}
                        className={`inline-flex items-center gap-1 px-3 py-1 rounded text-xs font-medium transition-colors cursor-pointer ${
                          isActive
                            ? 'bg-blue-700 text-white'
                            : 'border border-zinc-200 bg-white text-zinc-700 hover:border-zinc-400'
                        }`}
                      >
                        {isActive && <Check className="w-3 h-3" />}
                        {isActive ? 'Aktywny' : 'Wybierz'}
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Transparent 3-stage algorithm documentation */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
        <div className="bg-white border border-zinc-200 rounded-lg p-5">
          <h3 className="text-sm font-semibold text-zinc-900">
            01. Kolejność MRV i stopień kolizji
          </h3>
          <p className="text-xs text-zinc-600 leading-relaxed mt-2">
            Algorytm traktuje każdą formę zajęć (wykład, ćwiczenia, laboratorium) jako
            zmienną decyzyjną. Najpierw układa przedmioty o najmniejszej liczbie grup i
            największej liczbie potencjalnych konfliktów, co drastycznie skraca drzewo
            przeszukiwań.
          </p>
        </div>

        <div className="bg-white border border-zinc-200 rounded-lg p-5">
          <h3 className="text-sm font-semibold text-zinc-900">
            02. Backtracking z Forward Checking
          </h3>
          <p className="text-xs text-zinc-600 leading-relaxed mt-2">
            Przed wyborem grupy sprawdzana jest macierz rozłączności przedziałów
            czasowych z dokładnością do minuty. Każde przypisanie natychmiast usuwa
            kolidujące grupy z domen kolejnych przedmiotów i cofa się, gdy którykolwiek
            przedmiot traci wszystkie opcje.
          </p>
        </div>

        <div className="bg-white border border-zinc-200 rounded-lg p-5">
          <h3 className="text-sm font-semibold text-zinc-900">
            03. Selekcja różnorodnych wariantów
          </h3>
          <p className="text-xs text-zinc-600 leading-relaxed mt-2">
            Z puli bezkolizyjnych rozwiązań algorytm wybiera nie tylko najlepszy wynik
            punktowy, lecz także odrębne archetypy (np. wolny piątek, minimum okienek,
            późne poranki) oraz warianty maksymalizujące odległość Hamminga między
            wybranymi grupami.
          </p>
        </div>
      </div>
    </div>
  );
};
