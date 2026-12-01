import { Clock3, Cpu, X } from 'lucide-react';
import type { Problem, Testcase } from '../types';
import { useLanguage } from '../../../context/LanguageContext';

interface ProblemDrawerProps {
  problem: Problem;
  open: boolean;
  onClose: () => void;
}

const parseJSON = <T,>(value: T | string | undefined): T | undefined => {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value) as T;
  } catch {
    return undefined;
  }
};

const getTestcases = (problem: Problem): Testcase[] => {
  if (Array.isArray(problem.testcases) && problem.testcases.length > 0) {
    return problem.testcases;
  }

  const samples = parseJSON<Testcase[]>(problem.sampleTestcases);
  return Array.isArray(samples) ? samples : [];
};

const difficultyClass = (difficulty?: string) => {
  switch (difficulty?.toLowerCase()) {
    case 'easy':
    case 'dễ':
      return 'border-emerald-500/25 bg-emerald-500/15 text-emerald-800 dark:text-emerald-300';
    case 'medium':
    case 'trung bình':
      return 'border-amber-500/30 bg-amber-500/15 text-amber-800 dark:text-amber-300';
    case 'hard':
    case 'khó':
      return 'border-rose-500/65 bg-[#131E31] text-slate-50 dark:border-rose-500/65 dark:bg-rose-500/15 dark:text-rose-300';
    default:
      return 'border-[#165B72]/20 bg-[#E8F1F4] text-[#165B72] dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200';
  }
};

const difficultyLabel = (difficulty: string, t: (vi: string, en: string) => string) => {
  switch (difficulty.toUpperCase()) {
    case 'EASY':
    case 'DỄ': return t('Dễ', 'Easy');
    case 'MEDIUM':
    case 'TRUNG BÌNH': return t('Trung bình', 'Medium');
    case 'HARD':
    case 'KHÓ': return t('Khó', 'Hard');
    default: return difficulty;
  }
};

const metaClass = 'inline-flex items-center gap-1.5 rounded-full border border-[#165B72]/20 bg-[#F5F9FA] px-3 py-1 text-xs text-slate-600 dark:border-slate-700 dark:bg-[#0D1522] dark:text-[#A8B5C5]';
const sectionTitleClass = 'mb-2 text-sm font-semibold text-slate-900 dark:text-[#F1F5F9]';
const infoBoxClass = 'whitespace-pre-wrap rounded-xl border border-[#165B72]/15 bg-[#F5F9FA] p-3 text-sm leading-6 text-slate-700 dark:border-slate-800 dark:bg-[#0B111D] dark:text-[#D6E0E8]';

export const ProblemDrawer = ({ problem, open, onClose }: ProblemDrawerProps) => {
  const { t } = useLanguage();
  if (!open) return null;

  const testcases = getTestcases(problem);

  return (
    <>
      <button
        type="button"
        aria-label={t('Đóng ngăn đề bài', 'Close problem panel')}
        className="fixed inset-0 z-40 cursor-default bg-slate-950/35 backdrop-blur-[1px]"
        onClick={onClose}
      />

      <aside className="workspace-drawer-enter fixed inset-y-0 right-0 z-50 flex w-full max-w-xl flex-col border-l border-[#165B72]/20 bg-white text-slate-900 shadow-2xl dark:border-slate-800 dark:bg-[#131D2E] dark:text-[#F1F5F9]">
        <header className="flex h-16 shrink-0 items-center justify-between gap-3 border-b border-[#165B72]/15 bg-[#E8F1F4] px-5 dark:border-slate-800 dark:bg-[#131D2E]">
          <h2 className="truncate text-base font-bold">{problem.title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('Đóng', 'Close')}
            className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-[#165B72]/20 text-[#165B72] transition hover:bg-[#165B72]/10 dark:border-slate-700 dark:text-[#38BDF8] dark:hover:bg-slate-800"
          >
            <X size={18} />
          </button>
        </header>

        <div className="flex-1 overflow-y-auto p-5 sm:p-6">
          <div className="mb-7 flex flex-wrap items-center gap-2">
            <span className={`rounded-full border px-3 py-1 text-xs font-semibold ${difficultyClass(problem.difficulty)}`}>
              {difficultyLabel(problem.difficulty, t)}
            </span>
            <span className={metaClass}><Clock3 size={13} />{problem.timeLimit} ms</span>
            <span className={metaClass}><Cpu size={13} />{problem.memoryLimit} MB</span>
          </div>

          <section className="mb-7">
            <h3 className={sectionTitleClass}>{t('Đề bài', 'Problem')}</h3>
            <div className="whitespace-pre-wrap text-sm leading-6 text-slate-700 dark:text-[#D6E0E8]">
              {problem.description || t('Không có mô tả.', 'No description available.')}
            </div>
          </section>

          {problem.inputFormat && (
            <section className="mb-7">
              <h3 className={sectionTitleClass}>{t('Dữ liệu vào', 'Input')}</h3>
              <div className={infoBoxClass}>{problem.inputFormat}</div>
            </section>
          )}

          {problem.outputFormat && (
            <section className="mb-7">
              <h3 className={sectionTitleClass}>{t('Dữ liệu ra', 'Output')}</h3>
              <div className={infoBoxClass}>{problem.outputFormat}</div>
            </section>
          )}

          {testcases.length > 0 && (
            <section>
              <h3 className="mb-3 text-sm font-semibold text-slate-900 dark:text-[#F1F5F9]">{t('Ví dụ minh họa', 'Examples')}</h3>
              <div className="space-y-4">
                {testcases.map((testcase, index) => (
                  <article key={testcase.id || index} className="overflow-hidden rounded-xl border border-[#165B72]/20 dark:border-slate-800">
                    <div className="border-b border-[#165B72]/15 bg-[#E8F1F4] px-4 py-2.5 dark:border-slate-800 dark:bg-[#0D1522]">
                      <span className="text-xs font-semibold text-[#165B72] dark:text-[#38BDF8]">{t('Ví dụ', 'Example')} {index + 1}</span>
                    </div>
                    <div className="grid grid-cols-1 divide-y divide-[#165B72]/15 dark:divide-slate-800 sm:grid-cols-2 sm:divide-x sm:divide-y-0">
                      <div className="min-w-0 p-4">
                        <div className="mb-2 text-xs font-medium text-slate-500 dark:text-[#A8B5C5]">{t('Dữ liệu vào', 'Input')}</div>
                        <pre className="whitespace-pre-wrap break-words font-mono text-xs text-slate-800 dark:text-[#D6E0E8]">{testcase.inputData || t('(Trống)', '(Empty)')}</pre>
                      </div>
                      <div className="min-w-0 p-4">
                        <div className="mb-2 text-xs font-medium text-slate-500 dark:text-[#A8B5C5]">{t('Dữ liệu ra', 'Output')}</div>
                        <pre className="whitespace-pre-wrap break-words font-mono text-xs text-slate-800 dark:text-[#D6E0E8]">{testcase.expectedOutput || t('(Trống)', '(Empty)')}</pre>
                      </div>
                    </div>
                    {testcase.explanation && (
                      <div className="border-t border-[#165B72]/15 bg-[#F5F9FA] px-4 py-3 dark:border-slate-800 dark:bg-[#0D1522]">
                        <div className="mb-1 text-xs font-medium text-slate-500 dark:text-[#A8B5C5]">{t('Giải thích', 'Explanation')}</div>
                        <p className="whitespace-pre-wrap text-xs leading-5 text-slate-700 dark:text-[#D6E0E8]">{testcase.explanation}</p>
                      </div>
                    )}
                  </article>
                ))}
              </div>
            </section>
          )}
        </div>
      </aside>
    </>
  );
};

export default ProblemDrawer;
