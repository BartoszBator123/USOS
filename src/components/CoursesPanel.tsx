import React, { useState } from 'react';
import { ExternalLink, Lock, Unlock, Plus, Trash2, RotateCcw, Star, ThumbsUp, ThumbsDown } from 'lucide-react';
import { CourseData } from '../types/schedule';
import { DAY_SHORT_PL, formatFrequencyShortPl, formatMinutes } from '../utils/time';

interface CoursesPanelProps {
  subjectCodes: string[];
  enabledCodes: Set<string>;
  priorityCodes: Set<string>;
  courses: Record<string, CourseData>;
  pinnedGroups: Record<string, number>;
  excludedGroups: Record<string, number[]>;
  preferredLecturers: string[];
  avoidedLecturers: string[];
  onToggleCourse: (code: string) => void;
  onTogglePriorityCourse: (code: string) => void;
  onTogglePreferredLecturer: (name: string) => void;
  onToggleAvoidedLecturer: (name: string) => void;
  onAddCourseCode: (code: string) => void;
  onRemoveCourseCode: (code: string) => void;
  onResetDefaultCodes: () => void;
  onPinGroup: (varKey: string, groupNumber: number | null) => void;
  onToggleExcludeGroup: (varKey: string, groupNumber: number) => void;
}

export const CoursesPanel: React.FC<CoursesPanelProps> = ({
  subjectCodes,
  enabledCodes,
  priorityCodes,
  courses,
  pinnedGroups,
  excludedGroups,
  preferredLecturers,
  avoidedLecturers,
  onToggleCourse,
  onTogglePriorityCourse,
  onTogglePreferredLecturer,
  onToggleAvoidedLecturer,
  onAddCourseCode,
  onRemoveCourseCode,
  onResetDefaultCodes,
  onPinGroup,
  onToggleExcludeGroup,
}) => {
  const prefSet = new Set(preferredLecturers.map((l) => l.trim().toLowerCase()));
  const avoidSet = new Set(avoidedLecturers.map((l) => l.trim().toLowerCase()));
  const [newCode, setNewCode] = useState('');

  const handleAdd = (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = newCode.trim().toUpperCase();
    if (!cleaned) return;
    onAddCourseCode(cleaned);
    setNewCode('');
  };

  return (
    <div className="space-y-6">
      {/* Add course code & reset bar */}
      <div className="bg-white border border-zinc-200 rounded-lg p-4 flex flex-wrap items-center justify-between gap-4">
        <form onSubmit={handleAdd} className="flex items-center gap-2 flex-1 min-w-[260px] max-w-md">
          <input
            type="text"
            value={newCode}
            onChange={(e) => setNewCode(e.target.value)}
            placeholder="Dodaj kod USOS, np. 1100-1AF25"
            className="flex-1 px-3 py-2 text-sm font-mono bg-zinc-50 border border-zinc-200 rounded-md focus:outline-none focus:border-blue-600 focus:bg-white"
          />
          <button
            type="submit"
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-medium bg-zinc-900 text-white rounded-md hover:bg-zinc-800 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" />
            Dodaj kod
          </button>
        </form>

        <button
          type="button"
          onClick={onResetDefaultCodes}
          className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium text-zinc-700 bg-white border border-zinc-200 rounded-md hover:bg-zinc-50 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
        >
          <RotateCcw className="w-3.5 h-3.5" />
          Przywróć 11 kodów z listy
        </button>
      </div>

      {/* Course cards grid */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {subjectCodes.map((code) => {
          const course = courses[code];
          const isEnabled = enabledCodes.has(code);
          const isPriority = priorityCodes.has(code);

          return (
            <div
              key={code}
              className={`bg-white border rounded-lg p-4 transition-opacity ${
                isEnabled ? 'border-zinc-200' : 'border-zinc-200/70 opacity-60'
              }`}
            >
              <div className="flex items-start justify-between gap-3 pb-3 border-b border-zinc-100">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-xs text-zinc-500">
                    <span className="font-mono font-semibold text-zinc-800">{code}</span>
                    <span aria-hidden="true">·</span>
                    <span className="truncate">{course?.faculty || 'Uniwersytet Warszawski'}</span>
                    <span aria-hidden="true">·</span>
                    <span>
                      {course?.source === 'usos_live' ? 'USOS API UW' : 'Nie pobrano jeszcze z USOS'}
                    </span>
                  </div>
                  <h3 className="text-sm font-semibold text-zinc-900 mt-1">
                    {course?.name || code}
                  </h3>
                </div>

                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => onTogglePriorityCourse(code)}
                    title={
                      isPriority
                        ? 'Usuń priorytet przedmiotu w trybie kolizji'
                        : 'Oznacz jako przedmiot priorytetowy (algorytm nie pominie go przy kolizji)'
                    }
                    className={`p-1.5 rounded transition-colors cursor-pointer ${
                      isPriority
                        ? 'text-amber-600 bg-amber-50 hover:bg-amber-100'
                        : 'text-zinc-400 hover:text-amber-600 hover:bg-zinc-100'
                    }`}
                  >
                    <Star className={`w-3.5 h-3.5 ${isPriority ? 'fill-amber-500' : ''}`} />
                  </button>
                  {course?.profileUrl && (
                    <a
                      href={course.profileUrl}
                      target="_blank"
                      rel="noreferrer"
                      title="Otwórz w USOSweb UW"
                      className="p-1.5 text-zinc-400 hover:text-blue-700 rounded hover:bg-zinc-100 transition-colors"
                    >
                      <ExternalLink className="w-3.5 h-3.5" />
                    </a>
                  )}
                  <label className="inline-flex items-center gap-1.5 text-xs font-medium text-zinc-700 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={isEnabled}
                      onChange={() => onToggleCourse(code)}
                      className="h-4 w-4 rounded border-zinc-300 text-blue-700 focus:ring-blue-600 cursor-pointer"
                    />
                    Uwzględnij
                  </label>
                  <button
                    type="button"
                    onClick={() => onRemoveCourseCode(code)}
                    title="Usuń przedmiot z listy"
                    className="p-1.5 text-zinc-400 hover:text-red-600 rounded hover:bg-red-50 transition-colors cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>

              {course?.fetchError && (
                <p className="text-xs text-amber-700 mt-2">{course.fetchError}</p>
              )}

              {!course ? (
                <p className="text-xs text-zinc-500 mt-3">
                  Kliknij „Pobierz z USOS API” lub „Ułóż plan”, aby pobrać terminy tego przedmiotu.
                </p>
              ) : course.units.length === 0 ? (
                <p className="text-xs text-zinc-500 mt-3">
                  Brak grup zajęciowych dla wybranego semestru.
                </p>
              ) : (
                <div className="mt-3 space-y-3">
                  {course.units.map((unit) => {
                    const varKey = `${code}::${unit.unitKey}`;
                    const pinned = pinnedGroups[varKey];
                    const excluded = new Set(excludedGroups[varKey] || []);

                    return (
                      <div key={unit.unitKey} className="text-xs">
                        <div className="flex items-center justify-between text-zinc-600 mb-1.5">
                          <span className="font-semibold text-zinc-800">{unit.classType}</span>
                          <span className="font-mono text-[11px] text-zinc-400 tabular-nums">
                            {unit.groups.length} {unit.groups.length === 1 ? 'grupa' : 'grupy/grup'}
                          </span>
                        </div>

                        <div className="divide-y divide-zinc-100 border border-zinc-100 rounded-md overflow-hidden">
                          {unit.groups.map((g) => {
                            const isPinned = pinned === g.groupNumber;
                            const isExcluded = excluded.has(g.groupNumber);

                            const lecturerName = g.lecturer?.trim();
                            const normLecturer = lecturerName?.toLowerCase() || '';
                            const isPrefLecturer = Boolean(normLecturer && prefSet.has(normLecturer));
                            const isAvoidLecturer = Boolean(normLecturer && avoidSet.has(normLecturer));

                            return (
                              <div
                                key={g.groupNumber}
                                className={`flex items-center justify-between gap-3 px-2.5 py-1.5 ${
                                  isExcluded ? 'bg-zinc-50 text-zinc-400 line-through' : 'bg-white'
                                }`}
                              >
                                <div className="flex items-center gap-2.5 min-w-0">
                                  <span className="font-mono font-semibold text-zinc-700 tabular-nums shrink-0">
                                    gr. {g.groupNumber}
                                  </span>
                                  <div className="min-w-0">
                                    <div className="flex flex-wrap items-center gap-x-2 text-zinc-600">
                                      {g.meetings.map((m, idx) => {
                                        const freq = formatFrequencyShortPl(m.frequency);
                                        return (
                                          <span key={idx} className="font-mono tabular-nums">
                                            {DAY_SHORT_PL[m.day]} {formatMinutes(m.startMin)}–{formatMinutes(m.endMin)}
                                            {freq ? ` · ${freq}` : ''}
                                            {m.room ? ` (${m.room})` : ''}
                                          </span>
                                        );
                                      })}
                                    </div>
                                    {lecturerName && (
                                      <div className="text-[11px] text-zinc-500 truncate mt-0.5">
                                        {lecturerName}
                                      </div>
                                    )}
                                  </div>
                                </div>

                                <div className="flex items-center gap-1 shrink-0">
                                  {lecturerName && (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() => onTogglePreferredLecturer(lecturerName)}
                                        title={
                                          isPrefLecturer
                                            ? `Usuń preferencję: ${lecturerName}`
                                            : `Preferuj prowadzącego: ${lecturerName}`
                                        }
                                        className={`p-1 rounded transition-colors cursor-pointer ${
                                          isPrefLecturer
                                            ? 'text-emerald-700 bg-emerald-50'
                                            : 'text-zinc-400 hover:text-emerald-700 hover:bg-zinc-100'
                                        }`}
                                      >
                                        <ThumbsUp className="w-3 h-3" />
                                      </button>
                                      <button
                                        type="button"
                                        onClick={() => onToggleAvoidedLecturer(lecturerName)}
                                        title={
                                          isAvoidLecturer
                                            ? `Przestań unikać: ${lecturerName}`
                                            : `Unikaj prowadzącego: ${lecturerName}`
                                        }
                                        className={`p-1 rounded transition-colors cursor-pointer ${
                                          isAvoidLecturer
                                            ? 'text-rose-700 bg-rose-50'
                                            : 'text-zinc-400 hover:text-rose-700 hover:bg-zinc-100'
                                        }`}
                                      >
                                        <ThumbsDown className="w-3 h-3" />
                                      </button>
                                    </>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onPinGroup(varKey, isPinned ? null : g.groupNumber)
                                    }
                                    title={isPinned ? 'Odepnij grupę' : 'Przypnij tę grupę'}
                                    className={`p-1 rounded transition-colors cursor-pointer ${
                                      isPinned
                                        ? 'text-blue-700 bg-blue-50'
                                        : 'text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100'
                                    }`}
                                  >
                                    {isPinned ? (
                                      <Lock className="w-3.5 h-3.5" />
                                    ) : (
                                      <Unlock className="w-3.5 h-3.5" />
                                    )}
                                  </button>
                                  {unit.groups.length > 1 && (
                                    <button
                                      type="button"
                                      onClick={() => onToggleExcludeGroup(varKey, g.groupNumber)}
                                      className={`px-2 py-0.5 text-[11px] rounded border transition-colors whitespace-nowrap cursor-pointer ${
                                        isExcluded
                                          ? 'border-zinc-300 text-zinc-600 bg-white'
                                          : 'border-zinc-200 text-zinc-500 hover:text-red-700 hover:border-red-200'
                                      }`}
                                    >
                                      {isExcluded ? 'Przywróć' : 'Wyklucz'}
                                    </button>
                                  )}
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
