import React from 'react';
import { Check, Loader2, Navigation } from 'lucide-react';
import {
  CommuteEdgeInfo,
  DayIndex,
  OptimizationStrategy,
  ScheduleVariant,
  SolverStats,
  TravelModeOption,
} from '../types/schedule';
import { DAY_NAMES_PL, TRAVEL_MODE_LABELS_PL, formatDurationPl, formatMinutes } from '../utils/time';

interface AlgorithmViewProps {
  variants: ScheduleVariant[];
  activeVariantId: string;
  stats: SolverStats;
  strategies: OptimizationStrategy[];
  strategyWeights?: Partial<Record<OptimizationStrategy, number>>;
  freeDays: DayIndex[];
  minBreakMinutes: number;
  travelMode: TravelModeOption;
  useTravelTimes: boolean;
  useGoogleMaps: boolean;
  hasGeneratedPlan: boolean;
  isSolving?: boolean;
  solverElapsedSec?: number;
  commuteEdges: CommuteEdgeInfo[];
  onSelectVariant: (id: string) => void;
  onInspectCommute?: (edge: CommuteEdgeInfo) => void;
}

const STRATEGY_LABELS: Record<OptimizationStrategy, string> = {
  balanced: 'Zbalansowany (okienka + dojazdy + dni + godziny)',
  min_collisions: 'Najmniej kolizji (maks. kompletność planu i bezpieczne przejścia)',
  min_gaps: 'Ścisła minimalizacja okienek',
  min_days: 'Minimalizacja liczby dni na uczelni',
  late_start: 'Preferencja późniejszych poranków',
  early_end: 'Preferencja wcześniejszych końców',
  free_day: 'Dzień wolny od zajęć',
};

export const AlgorithmView: React.FC<AlgorithmViewProps> = ({
  variants,
  activeVariantId,
  stats,
  strategies,
  strategyWeights = {},
  freeDays,
  minBreakMinutes,
  travelMode,
  useTravelTimes,
  useGoogleMaps,
  hasGeneratedPlan,
  isSolving = false,
  solverElapsedSec = 0,
  commuteEdges,
  onSelectVariant,
  onInspectCommute,
}) => {
  const totalWeight = strategies.reduce(
    (acc, s) => acc + Math.pow(strategyWeights[s] ?? 3, 1.5),
    0
  );
  const activeStrategyLabel = strategies
    .map((s) => {
      const w = strategyWeights[s] ?? 3;
      const pct =
        strategies.length > 1 && totalWeight > 0
          ? ` [${w}/5 · ${Math.round((Math.pow(w, 1.5) / totalWeight) * 100)}%]`
          : '';
      if (s === 'free_day' && freeDays.length > 0) {
        return `Dzień wolny (${freeDays.map((d) => DAY_NAMES_PL[d]).join(', ')})${pct}`;
      }
      return `${STRATEGY_LABELS[s]}${pct}`;
    })
    .join(' + ');
  return (
    <div className="space-y-8">
      {isSolving && (
        <div className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 flex flex-wrap items-center justify-between gap-3 text-xs text-blue-950">
          <div className="flex items-center gap-2.5">
            <Loader2 className="w-4 h-4 text-blue-700 animate-spin shrink-0" />
            <span>
              <span className="font-semibold">Plan się tworzy...</span> Algorytm przeszukuje warianty bez ścisłego limitu czasu (przy większej liczbie przedmiotów może to potrwać kilka minut).
            </span>
          </div>
          <span className="font-mono tabular-nums text-blue-800">
            Czas: {solverElapsedSec} s
          </span>
        </div>
      )}

      {!hasGeneratedPlan && (
        <div className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 text-xs text-blue-950">
          Plan nie został jeszcze wygenerowany. Wróć do widoku planu lub kliknij <span className="font-semibold">„Ułóż plan”</span> w górnym pasku, aby pobrać dane z USOS i zobaczyć statystyki wygenerowanych wariantów.
        </div>
      )}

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
          <div className="text-xs text-zinc-500">Przeszukane węzły i przycięcia</div>
          <div className="font-mono text-2xl font-semibold text-zinc-900 tabular-nums mt-1">
            {stats.nodesVisited.toLocaleString('pl-PL')}
          </div>
          <div className="text-xs text-zinc-500 mt-1">
            Przycięto {stats.prunedBranches.toLocaleString('pl-PL')} gałęzi (Branch & Bound)
          </div>
        </div>

        <div className="p-5">
          <div className="text-xs text-zinc-500">Jakość optymalizacji</div>
          <div className="font-mono text-2xl font-semibold text-zinc-900 tabular-nums mt-1">
            {hasGeneratedPlan ? (stats.searchExhausted ? 'Optimum' : 'Heurystyka') : 'Oczekuje'}
          </div>
          <div className="text-xs text-zinc-500 mt-1">
            {stats.validFound.toLocaleString('pl-PL')} ocenionych · {stats.localSearchImprovements} ulepszeń lokalnych
          </div>
        </div>

        <div className="p-5">
          <div className="text-xs text-zinc-500">Czas i bufor dojazdów</div>
          <div className="font-mono text-2xl font-semibold text-zinc-900 tabular-nums mt-1">
            {stats.elapsedMs.toFixed(1)} ms
          </div>
          <div className="text-xs text-zinc-500 mt-1">
            Przerwa: {minBreakMinutes} min · {useTravelTimes ? `${TRAVEL_MODE_LABELS_PL[travelMode]} (${useGoogleMaps ? 'Google Maps' : 'szacunki UW'})` : 'Bez dojazdów'}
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
              Aktywna funkcja celu: {activeStrategyLabel}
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
                <th className="py-2.5 px-4 font-medium text-right">Dojazdy / tydz.</th>
                <th className="py-2.5 px-4 font-medium text-right">Maks. ciąg</th>
                <th className="py-2.5 px-4 font-medium text-right">Okno godzinowe</th>
                <th className="py-2.5 px-4 font-medium text-right">Kara</th>
                <th className="py-2.5 px-4 font-medium text-right">Podgląd</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-100 text-xs">
              {variants.map((v) => {
                const isActive = v.id === activeVariantId;
                const hasShortfall = v.commuteShortfalls.length > 0;
                return (
                  <tr
                    key={v.id}
                    className={isActive ? 'bg-blue-50/40' : 'hover:bg-zinc-50/80'}
                  >
                    <td className="py-3 px-4 font-semibold text-zinc-900 whitespace-nowrap">
                      <span>{v.label}</span>
                      {(v.timeOverlaps?.length ?? 0) > 0 && (
                        <span className="ml-2 text-[10.5px] font-medium text-rose-700">
                          (kolizja {v.timeOverlaps!.reduce((acc, o) => acc + o.overlapMinutes, 0)} min)
                        </span>
                      )}
                      {hasShortfall && (
                        <span className="ml-2 text-[10.5px] font-medium text-amber-700">
                          (zgrzyt dojazdu -{v.metrics.commuteShortfallMinutes} min)
                        </span>
                      )}
                      {v.isBlockedHourAlternative && (
                        <span className="ml-2 text-[10.5px] font-medium text-indigo-700">
                          (narusza wyłączone godziny)
                        </span>
                      )}
                      {!hasShortfall &&
                        !v.isBlockedHourAlternative &&
                        !v.isOverlapAlternative &&
                        v.isTravelAlternative && (
                          <span className="ml-2 text-[10.5px] font-medium text-emerald-700">
                            (bezpieczny dojazd)
                          </span>
                        )}
                    </td>
                    <td className="py-3 px-4 text-zinc-600 whitespace-nowrap">{v.tag}</td>
                    <td className="py-3 px-4 font-mono tabular-nums text-right text-zinc-800">
                      {v.metrics.activeDays}
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-right text-zinc-800">
                      {formatDurationPl(v.metrics.gapMinutes)}
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-right text-zinc-700">
                      {formatDurationPl(v.metrics.commuteMinutes)}
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-right text-zinc-700">
                      {formatDurationPl(v.metrics.maxConsecutiveMinutes)}
                    </td>
                    <td className="py-3 px-4 font-mono tabular-nums text-right text-zinc-600 whitespace-nowrap">
                      {v.metrics.earliestStartMin > 0
                        ? `${formatMinutes(v.metrics.earliestStartMin)}–${formatMinutes(v.metrics.latestEndMin)}`
                        : '—'}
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

      {/* Analyzed Google Maps travel transitions */}
      {commuteEdges.length > 0 && (
        <div className="bg-white border border-zinc-200 rounded-lg overflow-hidden">
          <div className="px-5 py-4 border-b border-zinc-200 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-semibold text-zinc-900 inline-flex items-center gap-2">
                <Navigation className="w-4 h-4 text-blue-700" />
                Analiza czasów przejazdu między budynkami
              </h3>
              <p className="text-xs text-zinc-500 mt-0.5">
                Czasy sprawdzane dla konkretnych godzin zakończenia zajęć ({TRAVEL_MODE_LABELS_PL[travelMode]})
              </p>
            </div>
          </div>

          <div className="divide-y divide-zinc-100">
            {commuteEdges.map((edge) => (
              <div
                key={edge.key}
                className="px-5 py-2.5 flex flex-wrap items-center justify-between gap-3 text-xs"
              >
                <div className="min-w-0">
                  <span className="font-medium text-zinc-900">
                    {edge.fromBuilding} → {edge.toBuilding}
                  </span>
                  <span className="text-zinc-500 ml-2 font-mono tabular-nums">
                    ok. {formatMinutes(edge.departureMin)}
                  </span>
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <span className="font-mono font-semibold text-zinc-900 tabular-nums">
                    {edge.localizedDuration || `${edge.durationMinutes} min`}
                  </span>
                  <span className="text-[11px] text-zinc-500">
                    {edge.source === 'google_maps' ? 'Google Maps' : 'Szacunek'}
                  </span>
                  <button
                    type="button"
                    onClick={() => onInspectCommute?.(edge)}
                    className="px-2.5 py-1 rounded border border-zinc-200 bg-white text-zinc-700 hover:border-blue-400 hover:text-blue-700 transition-colors cursor-pointer"
                  >
                    Mapa trasy
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Plain-language algorithm explanation */}
      <div className="bg-white border border-zinc-200 rounded-lg p-6 space-y-4">
        <div>
          <h3 className="text-base font-semibold text-zinc-900">
            Jak działa ulepszony algorytm doboru zajęć
          </h3>
          <p className="text-xs text-zinc-600 leading-relaxed mt-1">
            Priorytetem algorytmu jest znalezienie obiektywnie najlepszego planu tygodnia z użyciem pełnej optymalizacji i rzeczywistych czasów dojazdu:
          </p>
        </div>

        <ol className="space-y-3 text-xs text-zinc-700 leading-relaxed list-decimal list-outside pl-4">
          <li>
            <span className="font-semibold text-zinc-900">Silnik na maskach bitowych, MRV + MAC-3 + LCV i dolne ograniczenia dla domkniętych dni</span>
            {' — '}
            Sprawdzanie kolizji i propagacja spójności łukowej (MAC-3) działają na spakowanych maskach bitowych, a opcje są dynamicznie sortowane pod kątem najmniejszego ograniczania innych przedmiotów (LCV). Gdy dla danego dnia tygodnia żaden pozostały przedmiot nie ma już tam terminów, jego okienka i dojazdy trafiają bezpośrednio do dokładnego dolnego oszacowania.
          </li>
          <li>
            <span className="font-semibold text-zinc-900">Autokalibracja wag 1–5, pełne przebiegi 1B i wielopoziomowe ε-constraint</span>
            {' — '}
            Wagi priorytetów (1–5) są automatycznie kalibrowane pod realną rozpiętość wybranych przedmiotów, aby relacja ważności działała tak samo przy 4, jak i 12 przedmiotach. Przebiegi jednokryterialne (w tym dla okienek i najmniejszej liczby kolizji) oraz siatka ε-constraint po liczbie dni aktywnych przechodzą następnie przez pełne doszlifowanie lokalne.
          </li>
          <li>
            <span className="font-semibold text-zinc-900">Inteligentny LNS (k ≤ 9), ziarna z całego Frontu Pareto i Swap-Rescue do głębokości 7</span>
            {' — '}
            Do fazy LNS trafiają nie tylko liderzy punktacji, ale reprezentanci z całego Frontu Pareto. Klastry przebudowy (do 9 przedmiotów) wybierane są według najwyższego kosztu okienek i dojazdów, a łańcuchowy Swap-Rescue (do głębokości 7 i zamian k-za-1) potrafi wepchnąć kolizyjny przedmiot kaskadowo.
          </li>
          <li>
            <span className="font-semibold text-zinc-900">Kalendarz 4 tygodni z USOS, preferencje prowadzących i własne progi godzinowe</span>
            {' — '}
            Terminy pobierane są z 4 kolejnych tygodni z dokładnymi datami spotkań i nazwiskami prowadzących. W zakładce przedmiotów możesz oznaczyć preferowanych lub unikanych prowadzących, a w panelu bocznym dopasować własne progi poranka, końca dnia i okna obiadowego.
          </li>
          <li>
            <span className="font-semibold text-zinc-900">Nieliniowe zmęczenie okienkami, hierarchia kolizji i pary .1 / .2</span>
            {' — '}
            Długie, kilkugodzinne dziury są karane mocniej niż krótkie przerwy, a przy kolizjach najpierw chronione są <span className="font-semibold text-zinc-900">przedmioty z gwiazdką</span>, a dalej: <span className="font-semibold text-zinc-900">Laboratoria → Ćwiczenia → Seminaria → Wykłady</span>.
          </li>
        </ol>
      </div>
    </div>
  );
};
