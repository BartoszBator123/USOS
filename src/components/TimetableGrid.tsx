import React, { useMemo, useState } from 'react';
import { Lock, Unlock, Ban, X, ArrowRightLeft } from 'lucide-react';
import { CourseData, DayIndex, ScheduledBlock } from '../types/schedule';
import { DAY_NAMES_PL, DAY_SHORT_PL, formatMinutes } from '../utils/time';

interface TimetableGridProps {
  blocks: ScheduledBlock[];
  courses: Record<string, CourseData>;
  pinnedGroups: Record<string, number>;
  dayStartLimits?: Partial<Record<DayIndex, number>>;
  onPinGroup: (varKey: string, groupNumber: number | null) => void;
  onExcludeGroup: (varKey: string, groupNumber: number) => void;
}

const COURSE_PALETTES = [
  { bg: 'bg-blue-50/90', border: 'border-blue-200', title: 'text-blue-950', meta: 'text-blue-700', hover: 'hover:border-blue-400' },
  { bg: 'bg-emerald-50/90', border: 'border-emerald-200', title: 'text-emerald-950', meta: 'text-emerald-700', hover: 'hover:border-emerald-400' },
  { bg: 'bg-amber-50/90', border: 'border-amber-200', title: 'text-amber-950', meta: 'text-amber-800', hover: 'hover:border-amber-400' },
  { bg: 'bg-violet-50/90', border: 'border-violet-200', title: 'text-violet-950', meta: 'text-violet-700', hover: 'hover:border-violet-400' },
  { bg: 'bg-rose-50/90', border: 'border-rose-200', title: 'text-rose-950', meta: 'text-rose-700', hover: 'hover:border-rose-400' },
  { bg: 'bg-cyan-50/90', border: 'border-cyan-200', title: 'text-cyan-950', meta: 'text-cyan-700', hover: 'hover:border-cyan-400' },
  { bg: 'bg-indigo-50/90', border: 'border-indigo-200', title: 'text-indigo-950', meta: 'text-indigo-700', hover: 'hover:border-indigo-400' },
  { bg: 'bg-teal-50/90', border: 'border-teal-200', title: 'text-teal-950', meta: 'text-teal-700', hover: 'hover:border-teal-400' },
  { bg: 'bg-orange-50/90', border: 'border-orange-200', title: 'text-orange-950', meta: 'text-orange-800', hover: 'hover:border-orange-400' },
  { bg: 'bg-fuchsia-50/90', border: 'border-fuchsia-200', title: 'text-fuchsia-950', meta: 'text-fuchsia-700', hover: 'hover:border-fuchsia-400' },
  { bg: 'bg-lime-50/90', border: 'border-lime-300', title: 'text-lime-950', meta: 'text-lime-800', hover: 'hover:border-lime-500' },
];

// 15 minutes = 17px -> 1 hour = 68px -> 90 min block = 102px (clean readability)
const PX_PER_15_MIN = 17;
const PX_PER_MIN = PX_PER_15_MIN / 15;

export const TimetableGrid: React.FC<TimetableGridProps> = ({
  blocks,
  courses,
  pinnedGroups,
  dayStartLimits = {},
  onPinGroup,
  onExcludeGroup,
}) => {
  const [selectedBlock, setSelectedBlock] = useState<ScheduledBlock | null>(null);

  const hasSaturday = useMemo(() => blocks.some((b) => b.day === 5), [blocks]);
  const days: DayIndex[] = useMemo(
    () => (hasSaturday ? [0, 1, 2, 3, 4, 5] : [0, 1, 2, 3, 4]),
    [hasSaturday]
  );

  const { gridStartMin, gridEndMin } = useMemo(() => {
    let minStart = 8 * 60; // 08:00
    let maxEnd = 20 * 60;  // 20:00
    for (const b of blocks) {
      if (b.startMin < minStart) minStart = Math.floor(b.startMin / 60) * 60;
      if (b.endMin > maxEnd) maxEnd = Math.ceil(b.endMin / 60) * 60;
    }
    return { gridStartMin: minStart, gridEndMin: maxEnd };
  }, [blocks]);

  const timeTicks = useMemo(() => {
    const ticks: number[] = [];
    for (let m = gridStartMin; m <= gridEndMin; m += 15) {
      ticks.push(m);
    }
    return ticks;
  }, [gridStartMin, gridEndMin]);

  const totalHeightPx = (gridEndMin - gridStartMin) * PX_PER_MIN;

  // Alternative groups for currently inspected block (shown as dashed ghost outlines)
  const alternativeMeetings = useMemo(() => {
    if (!selectedBlock) return [];
    const course = courses[selectedBlock.courseId];
    const unit = course?.units.find((u) => u.unitKey === selectedBlock.unitKey);
    if (!unit) return [];
    const alts: Array<{
      groupNumber: number;
      day: DayIndex;
      startMin: number;
      endMin: number;
      room?: string;
    }> = [];
    for (const g of unit.groups) {
      if (g.groupNumber === selectedBlock.groupNumber) continue;
      for (const m of g.meetings) {
        alts.push({
          groupNumber: g.groupNumber,
          day: m.day,
          startMin: m.startMin,
          endMin: m.endMin,
          room: m.room,
        });
      }
    }
    return alts;
  }, [selectedBlock, courses]);

  const selectedVarKey = selectedBlock
    ? `${selectedBlock.courseId}::${selectedBlock.unitKey}`
    : null;
  const isSelectedLocked = selectedVarKey
    ? pinnedGroups[selectedVarKey] === selectedBlock?.groupNumber
    : false;

  const selectedUnitOptions = useMemo(() => {
    if (!selectedBlock) return [];
    const course = courses[selectedBlock.courseId];
    const unit = course?.units.find((u) => u.unitKey === selectedBlock.unitKey);
    return unit?.groups || [];
  }, [selectedBlock, courses]);

  return (
    <div className="flex flex-col bg-white border border-zinc-200 rounded-lg overflow-hidden">
      {/* Header row with days */}
      <div className="flex border-b border-zinc-200 bg-zinc-50/70">
        <div className="w-16 shrink-0 border-r border-zinc-200 px-2 py-2.5 flex items-center justify-end">
          <span className="font-mono text-[11px] text-zinc-500 tabular-nums">15 min</span>
        </div>
        <div
          className="flex-1 grid"
          style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}
        >
          {days.map((dayIdx) => {
            const dayCount = blocks.filter((b) => b.day === dayIdx).length;
            return (
              <div
                key={dayIdx}
                className="px-3 py-2.5 border-r last:border-r-0 border-zinc-200 flex items-baseline justify-between gap-2 min-w-0"
              >
                <span className="text-xs font-semibold text-zinc-900 truncate hidden sm:inline">
                  {DAY_NAMES_PL[dayIdx]}
                </span>
                <span className="text-xs font-semibold text-zinc-900 sm:hidden">
                  {DAY_SHORT_PL[dayIdx]}
                </span>
                <span className="font-mono text-[11px] text-zinc-400 tabular-nums shrink-0">
                  {dayCount > 0 ? `${dayCount} zaj.` : 'Wolne'}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* Main 15-minute timetable canvas */}
      <div className="overflow-x-auto">
        <div className="min-w-[740px] flex relative" style={{ height: `${totalHeightPx + 16}px` }}>
          {/* Left 15-minute time axis */}
          <div className="w-16 shrink-0 border-r border-zinc-200 bg-zinc-50/40 relative select-none">
            {timeTicks.map((m) => {
              const top = (m - gridStartMin) * PX_PER_MIN + 8;
              const mod = m % 60;
              const isHour = mod === 0;
              const isHalf = mod === 30;
              return (
                <div
                  key={m}
                  className="absolute left-0 right-0 flex items-center justify-end pr-2"
                  style={{ top: `${top - 7}px`, height: '14px' }}
                >
                  <span
                    className={`font-mono tabular-nums leading-none ${
                      isHour
                        ? 'text-[11px] font-semibold text-zinc-700'
                        : isHalf
                        ? 'text-[10px] font-medium text-zinc-500'
                        : 'text-[9.5px] text-zinc-400'
                    }`}
                  >
                    {formatMinutes(m)}
                  </span>
                </div>
              );
            })}
          </div>

          {/* Day columns + horizontal 15-min gridlines */}
          <div
            className="flex-1 grid relative"
            style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }}
          >
            {/* Horizontal 15-min gridlines spanning all day columns */}
            <div className="absolute inset-0 pointer-events-none">
              {timeTicks.map((m) => {
                const top = (m - gridStartMin) * PX_PER_MIN + 8;
                const mod = m % 60;
                const borderClass =
                  mod === 0
                    ? 'border-t border-zinc-200'
                    : mod === 30
                    ? 'border-t border-zinc-100'
                    : 'border-t border-dashed border-zinc-100';
                return (
                  <div
                    key={m}
                    className={`absolute left-0 right-0 ${borderClass}`}
                    style={{ top: `${top}px` }}
                  />
                );
              })}
            </div>

            {days.map((dayIdx) => {
              const dayBlocks = blocks.filter((b) => b.day === dayIdx);
              const dayAlts = alternativeMeetings.filter((a) => a.day === dayIdx);
              const dayLimitMin = dayStartLimits[dayIdx];
              const blockedEndMin =
                dayLimitMin !== undefined ? Math.min(dayLimitMin, gridEndMin) : null;
              const blockedHeight =
                blockedEndMin !== null && blockedEndMin > gridStartMin
                  ? (blockedEndMin - gridStartMin) * PX_PER_MIN
                  : 0;

              return (
                <div
                  key={dayIdx}
                  className="relative border-r last:border-r-0 border-zinc-200/80"
                >
                  {/* Restricted morning hours overlay for this day */}
                  {blockedHeight > 0 && dayLimitMin !== undefined && (
                    <div
                      className="absolute left-0 right-0 z-[5] pointer-events-none bg-zinc-100/80 border-b border-dashed border-zinc-300 px-2 py-1 flex items-end justify-between"
                      style={{ top: '8px', height: `${blockedHeight}px` }}
                    >
                      <span className="font-mono text-[10px] text-zinc-400 tabular-nums">
                        {dayLimitMin >= 24 * 60
                          ? 'Dzień wyłączony'
                          : `Zajęcia od ${formatMinutes(dayLimitMin)}`}
                      </span>
                    </div>
                  )}

                  {/* Ghost outlines for alternative groups of selected course */}
                  {dayAlts.map((alt) => {
                    const top = (alt.startMin - gridStartMin) * PX_PER_MIN + 8;
                    const height = Math.max(22, (alt.endMin - alt.startMin) * PX_PER_MIN);
                    return (
                      <button
                        key={`alt-${alt.groupNumber}-${alt.startMin}`}
                        type="button"
                        onClick={() => {
                          if (selectedVarKey) {
                            onPinGroup(selectedVarKey, alt.groupNumber);
                            setSelectedBlock(null);
                          }
                        }}
                        title={`Przełącz na grupę ${alt.groupNumber} (${formatMinutes(alt.startMin)}–${formatMinutes(alt.endMin)})`}
                        className="absolute left-1 right-1 z-20 rounded-md border border-dashed border-blue-500 bg-blue-50/40 px-2 py-1 text-left transition-colors hover:bg-blue-100/60 cursor-pointer"
                        style={{ top: `${top}px`, height: `${height}px` }}
                      >
                        <div className="font-mono text-[10px] font-semibold text-blue-700 tabular-nums truncate">
                          gr. {alt.groupNumber} · {formatMinutes(alt.startMin)}–{formatMinutes(alt.endMin)}
                        </div>
                        <div className="text-[10px] text-blue-600 truncate">
                          Kliknij, aby przypiąć alternatywę
                        </div>
                      </button>
                    );
                  })}

                  {/* Scheduled non-overlapping class blocks */}
                  {dayBlocks.map((block) => {
                    const top = (block.startMin - gridStartMin) * PX_PER_MIN + 8;
                    const height = Math.max(24, (block.endMin - block.startMin) * PX_PER_MIN);
                    const palette = COURSE_PALETTES[block.colorIndex % COURSE_PALETTES.length];
                    const isSelected =
                      selectedBlock?.courseId === block.courseId &&
                      selectedBlock?.unitKey === block.unitKey &&
                      selectedBlock?.day === block.day &&
                      selectedBlock?.startMin === block.startMin;

                    const compact = height < 62;

                    return (
                      <button
                        key={`${block.courseId}-${block.unitKey}-${block.day}-${block.startMin}`}
                        type="button"
                        onClick={() => setSelectedBlock(isSelected ? null : block)}
                        className={`absolute left-1 right-1 z-10 rounded-md border px-2 py-1.5 text-left transition-all cursor-pointer overflow-hidden flex flex-col justify-between ${
                          palette.bg
                        } ${palette.border} ${palette.hover} ${
                          isSelected ? 'ring-2 ring-blue-600 ring-offset-1 z-30' : ''
                        }`}
                        style={{ top: `${top}px`, height: `${height - 1}px` }}
                      >
                        <div className="min-w-0">
                          <div className="flex items-center justify-between gap-1">
                            <span
                              className={`font-mono text-[10px] tabular-nums truncate ${palette.meta}`}
                            >
                              {block.courseId} · gr. {block.groupNumber}
                            </span>
                            {block.locked && (
                              <Lock className={`w-3 h-3 shrink-0 ${palette.meta}`} aria-label="Przypięta grupa" />
                            )}
                          </div>
                          <div
                            className={`text-xs font-semibold leading-tight mt-0.5 ${palette.title} ${
                              compact ? 'truncate' : 'line-clamp-2'
                            }`}
                          >
                            {block.courseName}
                          </div>
                        </div>

                        {!compact && (
                          <div className={`flex items-center justify-between gap-1 text-[10.5px] ${palette.meta} mt-1`}>
                            <span className="font-mono tabular-nums shrink-0">
                              {formatMinutes(block.startMin)}–{formatMinutes(block.endMin)}
                            </span>
                            <span className="truncate text-right">
                              {block.classType}
                              {block.room ? ` · ${block.room}` : ''}
                            </span>
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Selected block quick inspector bar */}
      {selectedBlock && selectedVarKey && (
        <div className="border-t border-zinc-200 bg-zinc-50 px-4 py-3 flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-xs text-zinc-500">
              <span className="font-mono font-medium text-zinc-700">{selectedBlock.courseId}</span>
              <span aria-hidden="true">·</span>
              <span>{selectedBlock.classType}</span>
              <span aria-hidden="true">·</span>
              <span className="font-mono tabular-nums">
                {DAY_NAMES_PL[selectedBlock.day]} {formatMinutes(selectedBlock.startMin)}–{formatMinutes(selectedBlock.endMin)}
              </span>
              {selectedBlock.building && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="truncate">
                    {selectedBlock.building}
                    {selectedBlock.room ? `, ${selectedBlock.room}` : ''}
                  </span>
                </>
              )}
            </div>
            <div className="text-sm font-semibold text-zinc-900 mt-0.5">
              {selectedBlock.courseName} — Grupa {selectedBlock.groupNumber}
              {selectedBlock.lecturer ? ` (${selectedBlock.lecturer})` : ''}
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {selectedUnitOptions.length > 1 && (
              <div className="flex items-center gap-1 mr-1">
                <ArrowRightLeft className="w-3.5 h-3.5 text-zinc-400 mr-1" />
                {selectedUnitOptions.map((opt) => {
                  const active = opt.groupNumber === selectedBlock.groupNumber;
                  return (
                    <button
                      key={opt.groupNumber}
                      type="button"
                      onClick={() => {
                        onPinGroup(selectedVarKey, opt.groupNumber);
                        setSelectedBlock(null);
                      }}
                      className={`px-2.5 py-1 text-xs font-mono tabular-nums rounded border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                        active
                          ? 'bg-blue-700 text-white border-blue-700'
                          : 'bg-white text-zinc-700 border-zinc-200 hover:border-zinc-400'
                      }`}
                    >
                      gr. {opt.groupNumber}
                    </button>
                  );
                })}
              </div>
            )}

            <button
              type="button"
              onClick={() => {
                onPinGroup(
                  selectedVarKey,
                  isSelectedLocked ? null : selectedBlock.groupNumber
                );
                setSelectedBlock(null);
              }}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border border-zinc-300 bg-white text-zinc-800 hover:bg-zinc-100 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              {isSelectedLocked ? (
                <>
                  <Unlock className="w-3.5 h-3.5" />
                  Odepnij grupę
                </>
              ) : (
                <>
                  <Lock className="w-3.5 h-3.5" />
                  Przypnij grupę
                </>
              )}
            </button>

            {selectedUnitOptions.length > 1 && (
              <button
                type="button"
                onClick={() => {
                  onExcludeGroup(selectedVarKey, selectedBlock.groupNumber);
                  setSelectedBlock(null);
                }}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded border border-red-200 bg-white text-red-700 hover:bg-red-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Ban className="w-3.5 h-3.5" />
                Wyklucz gr. {selectedBlock.groupNumber}
              </button>
            )}

            <button
              type="button"
              onClick={() => setSelectedBlock(null)}
              aria-label="Zamknij szczegóły zajęć"
              className="p-1.5 text-zinc-400 hover:text-zinc-700 rounded hover:bg-zinc-200/60 transition-colors cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
      )}
    </div>
  );
};
