import React, { useState } from 'react';
import { ExternalLink, Lock, Unlock, Plus, Trash2, RotateCcw } from 'lucide-react';
import { CourseData } from '../types/schedule';
import { DAY_SHORT_PL, formatMinutes } from '../utils/time';

interface CoursesPanelProps {
  subjectCodes: string[];
  enabledCodes: Set<string>;
  courses: Record<string, CourseData>;
  pinnedGroups: Record<string, number>;
  excludedGroups: Record<string, number[]>;
  onToggleCourse: (code: string) => void;
  onAddCourseCode: (code: string) => void;
  onRemoveCourseCode: (code: string) => void;
  onResetDefaultCodes: () => void;
  onPinGroup: (varKey: string, groupNumber: number | null) => void;
  onToggleExcludeGroup: (varKey: string, groupNumber: number) => void;
}

export const CoursesPanel: React.FC<CoursesPanelProps> = ({
  subjectCodes,
  enabledCodes,
  courses,
  pinnedGroups,
  excludedGroups,
  onToggleCourse,
  onAddCourseCode,
  onRemoveCourseCode,
  onResetDefaultCodes,
  onPinGroup,
  onToggleExcludeGroup,
}) => {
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
                      {course?.source === 'usos_live' ? 'USOS API UW' : 'Brak danych z USOS'}
                    </span>
                  </div>
                  <h3 className="text-sm font-semibold text-zinc-900 mt-1">
                    {course?.name || code}
                  </h3>
                </div>

                <div className="flex items-center gap-2 shrink-0">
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

              {!course || course.units.length === 0 ? (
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
                                  <div className="flex flex-wrap items-center gap-x-2 text-zinc-600 truncate">
                                    {g.meetings.map((m, idx) => (
                                      <span key={idx} className="font-mono tabular-nums">
                                        {DAY_SHORT_PL[m.day]} {formatMinutes(m.startMin)}–{formatMinutes(m.endMin)}
                                        {m.room ? ` (${m.room})` : ''}
                                      </span>
                                    ))}
                                  </div>
                                </div>

                                <div className="flex items-center gap-1 shrink-0">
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
