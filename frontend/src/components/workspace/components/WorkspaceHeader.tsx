import {
  ArrowLeft,
  BookOpen,
  Globe,
  Play,
  Send,
} from 'lucide-react';
import { useLanguage } from '../../../context/LanguageContext';

interface WorkspaceHeaderProps {
  isSandbox?: boolean;
  title: string;
  difficulty?: string;
  language: string;
  onLanguageChange: (language: string) => void;
  onRun: () => void;
  onSubmit?: () => void;
  onOpenProblem?: () => void;
  loading?: boolean;
  onBack: () => void;
}

const LANGUAGES = [
  { value: 'cpp', label: 'C++ (GCC 11.2)' },
  { value: 'python', label: 'Python (3.10)' },
  { value: 'java', label: 'Java (JDK 17)', disabled: true },
];

const getDifficultyLabel = (difficulty: string | undefined, t: (vi: string, en: string) => string) => {
  switch (difficulty?.toUpperCase()) {
    case 'EASY': return t('Dễ', 'Easy');
    case 'MEDIUM': return t('Trung bình', 'Medium');
    case 'HARD': return t('Khó', 'Hard');
    default: return difficulty ?? '';
  }
};

const getDifficultyClass = (difficulty?: string) => {
  switch (difficulty?.toUpperCase()) {
    case 'EASY':
      return 'border-emerald-500/30 bg-emerald-500/15 text-emerald-800 dark:border-emerald-400/40 dark:bg-emerald-400/15 dark:text-emerald-300';
    case 'MEDIUM':
      return 'border-amber-500/35 bg-amber-500/15 text-amber-900 dark:border-amber-400/40 dark:bg-amber-400/15 dark:text-amber-300';
    case 'HARD':
      return 'border-rose-500/65 bg-[#131E31] text-white dark:border-rose-500/65 dark:bg-rose-500/15 dark:text-rose-300';
    default:
      return 'border-[#165B72]/20 bg-[#165B72]/5 text-[#165B72] dark:border-[#3A6676]/40 dark:bg-[#165B72]/12 dark:text-[#D6E8EE]';
  }
};

export const WorkspaceHeader = ({
  isSandbox = false,
  title,
  difficulty,
  language,
  onLanguageChange,
  onRun,
  onSubmit,
  onOpenProblem,
  loading = false,
  onBack,
}: WorkspaceHeaderProps) => {
  const { lang, toggleLang, t } = useLanguage();

  return (
  <header className="z-20 flex h-[60px] shrink-0 items-center justify-between gap-3 border-b border-[#165B72]/20 bg-white px-3 dark:border-slate-800 dark:bg-[#131D2E] sm:px-5">
    <div className="flex min-w-0 items-center gap-2 sm:gap-3">
      <button
        type="button"
        onClick={onBack}
        title={isSandbox ? t('Quay lại', 'Go back') : t('Quay lại trang bài tập', 'Back to problem details')}
        className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-full px-2 text-xs font-semibold text-[#165B72] transition-colors hover:bg-[#165B72]/5 dark:text-[#D6E8EE] dark:hover:bg-[#165B72]/15 sm:px-3"
      >
        <ArrowLeft className="h-4 w-4" />
        <span className="hidden sm:inline">{isSandbox ? t('Quay lại', 'Back') : t('Chi tiết bài tập', 'Problem details')}</span>
      </button>

      <div aria-hidden="true" className="h-6 w-px shrink-0 bg-[#165B72]/20 dark:bg-[#3A6676]/50" />

      {onOpenProblem && (
        <button
          type="button"
          onClick={onOpenProblem}
          className="inline-flex h-9 shrink-0 items-center gap-2 rounded-full border border-[#165B72]/20 bg-white px-3 text-xs font-semibold text-[#165B72] transition-colors hover:bg-[#165B72]/5 dark:border-[#3A6676]/40 dark:bg-[#131D2E] dark:text-[#D6E8EE] dark:hover:bg-[#165B72]/15"
        >
          <BookOpen className="h-4 w-4" />
          <span className="hidden sm:inline">{t('Xem đề bài', 'View problem')}</span>
        </button>
      )}

      <div className="ml-1 flex min-w-0 items-center gap-2 sm:ml-2">
        <h1 className="max-w-[22vw] truncate text-sm font-bold text-slate-900 dark:text-[#F1F5F9] sm:max-w-[32vw]">{title}</h1>
        {difficulty && <span className={`hidden shrink-0 rounded-full border px-2.5 py-1 text-[10px] font-bold sm:inline-flex ${getDifficultyClass(difficulty)}`}>{getDifficultyLabel(difficulty, t)}</span>}
      </div>
    </div>

    <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
      <button
        type="button"
        onClick={toggleLang}
        aria-label={lang === 'vi' ? t('Chuyển sang tiếng Anh', 'Switch to English') : t('Chuyển sang tiếng Việt', 'Switch to Vietnamese')}
        title={lang === 'vi' ? t('Chuyển sang tiếng Anh', 'Switch to English') : t('Chuyển sang tiếng Việt', 'Switch to Vietnamese')}
        className="inline-flex h-9 items-center gap-1.5 rounded-full border border-[#165B72]/20 bg-white px-2.5 text-[10px] font-bold text-[#165B72] transition-colors hover:bg-[#165B72]/5 dark:border-[#3A6676]/40 dark:bg-[#131D2E] dark:text-[#D6E8EE] dark:hover:bg-[#165B72]/15 sm:text-xs"
      >
        <Globe className="h-3.5 w-3.5" />
        {lang.toUpperCase()}
      </button>

      <select
        value={language}
        onChange={(event) => onLanguageChange(event.target.value)}
        disabled={loading}
        aria-label={t('Chọn ngôn ngữ lập trình', 'Select programming language')}
        className="h-9 max-w-[132px] cursor-pointer rounded-full border border-[#165B72]/20 bg-white px-2 text-xs font-semibold text-slate-700 outline-none transition-colors focus:ring-2 focus:ring-[#165B72]/30 disabled:cursor-not-allowed disabled:opacity-50 dark:border-[#3A6676]/40 dark:bg-[#131D2E] dark:text-[#F1F5F9] dark:focus:ring-[#38BDF8]/35 sm:max-w-none sm:px-3"
      >
        {LANGUAGES.map((item) => (
          <option key={item.value} value={item.value} disabled={item.disabled}>
            {item.value === 'java' ? `${item.label} — ${t('chưa hỗ trợ', 'not supported')}` : item.label}
          </option>
        ))}
      </select>

      <button
        type="button"
        onClick={onRun}
        disabled={loading}
        className="inline-flex h-9 items-center gap-1.5 rounded-full border border-[#165B72]/20 bg-white px-3 text-xs font-bold text-[#165B72] transition-colors hover:bg-[#165B72]/5 disabled:cursor-not-allowed disabled:opacity-50 dark:border-[#3A6676]/40 dark:bg-[#131D2E] dark:text-[#D6E8EE] dark:hover:bg-[#165B72]/15 sm:gap-2 sm:px-4"
      >
        <Play className="h-3.5 w-3.5" />
        <span className="hidden sm:inline">{loading ? t('Đang chạy...', 'Running...') : t('Chạy thử', 'Run')}</span>
      </button>

      {onSubmit && (
        <button
          type="button"
          onClick={onSubmit}
          disabled={loading}
          className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[#165B72] px-3 text-xs font-bold text-white shadow-2xs transition-colors hover:bg-[#15576E] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-[#2684B8] dark:hover:bg-[#38BDF8] sm:gap-2 sm:px-4"
        >
          <Send className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">{loading ? t('Đang xử lý...', 'Submitting...') : t('Nộp bài', 'Submit')}</span>
        </button>
      )}
    </div>
  </header>
  );
};

export default WorkspaceHeader;
