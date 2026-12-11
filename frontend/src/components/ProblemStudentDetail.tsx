import { API_BASE_URL } from '../config/api';
import React, { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import axios from 'axios';
import { useLanguage } from '../context/LanguageContext';
import { 
  X, 
  Clock, 
  HardDrive, 
  Code2, 
  Play, 
  Layers, 
  Tag, 
  Loader2, 
  AlertCircle 
} from 'lucide-react';

interface TestCase {
  id: string;
  inputData: string;
  expectedOutput: string;
  orderIndex: number;
}

interface ProblemDetail {
  id: string;
  title: string;
  slug: string;
  description: string;
  difficulty: 'EASY' | 'MEDIUM' | 'HARD';
  timeLimit: number;
  memoryLimit: number;
  categories: { category: { id: string; name: string } }[];
  testcases: TestCase[];
}

interface ProblemDetailModalProps {
  slug: string | null;
  isOpen: boolean;
  onClose: () => void;

  roadmapId?: string;
}

export const ProblemDetailModal: React.FC<ProblemDetailModalProps> = ({
  slug,
  isOpen,
  onClose,
  roadmapId,
}) => {
  const { t } = useLanguage() as any;
  const navigate = useNavigate();
  const [problem, setProblem] = useState<ProblemDetail | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const API_BASE = API_BASE_URL;

  useEffect(() => {
    if (!isOpen || !slug) return;

    const fetchProblemDetail = async () => {
      try {
        setLoading(true);
        setError(null);
        const res = await axios.get(`${API_BASE}/problems/${slug}`);
        const data = res.data?.data || res.data;
        setProblem(data);
      } catch (err: any) {
        console.error('Lỗi tải chi tiết bài tập:', err);
        setError(
          err.response?.data?.message || 
          t('Không thể tải thông tin bài tập này.', 'Unable to load details for this problem.')
        );
      } finally {
        setLoading(false);
      }
    };

    fetchProblemDetail();
  }, [isOpen, slug]);

  if (!isOpen) return null;

  const handleStartCoding = () => {
  if (!problem) return;

  onClose();

  navigate(
    `/workspace/${problem.slug}`,
    {
      state: {
        fromRoadmap: Boolean(roadmapId),
        roadmapId: roadmapId ?? null,
      },
    }
  );
};

  return (
    <div 
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/45 p-4 backdrop-blur-sm transition-opacity sm:p-6 dark:bg-slate-950/75"
      onClick={onClose}
    >
      <div 
        className="flex max-h-[90vh] w-full max-w-3xl flex-col overflow-hidden rounded-2xl border border-[#165B72]/20 bg-white text-slate-900 shadow-2xl transition-colors dark:border-slate-800 dark:bg-[#131D2E] dark:text-[#F1F5F9]"
        onClick={(e) => e.stopPropagation()}
      >
        
        {/* HEADER MODAL */}
        <div className="flex shrink-0 items-center justify-between border-b border-[#165B72]/20 bg-gradient-to-r from-[#D9F2EA] to-[#DDF0F6] p-5 dark:border-slate-800 dark:from-[#102B2E] dark:to-[#122536] sm:p-6">
          <div className="flex items-center gap-3 pr-4">
            <div className="shrink-0 rounded-xl border border-[#165B72]/20 bg-white/70 p-2 text-[#165B72] dark:border-[#3A6676]/40 dark:bg-[#101A2A] dark:text-[#38BDF8]">
              <Code2 className="w-5 h-5" />
            </div>
            <h3 className="line-clamp-1 text-base font-bold text-slate-900 dark:text-[#F1F5F9] sm:text-lg">
              {t('Chi Tiết Bài Tập', 'Problem Details')}
            </h3>
          </div>
          <button 
            onClick={onClose} 
            className="shrink-0 rounded-full p-2 text-[#165B72] transition-colors hover:bg-white/70 dark:text-[#D6E8EE] dark:hover:bg-slate-800"
            title={t('Đóng', 'Close')}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* BODY MODAL */}
        <div className="flex-1 space-y-6 overflow-y-auto p-5 text-xs leading-relaxed sm:p-6 sm:text-sm">
          {loading ? (
            <div className="flex flex-col items-center justify-center space-y-3 py-16 text-slate-500 dark:text-[#A8B5C5]">
              <Loader2 className="h-8 w-8 animate-spin text-[#165B72] dark:text-[#38BDF8]" />
              <p className="text-xs font-medium">{t('Đang tải thông tin đề bài...', 'Loading problem details...')}</p>
            </div>
          ) : error ? (
            <div className="flex items-center gap-3 rounded-xl border border-rose-500/30 bg-rose-500/10 p-4 text-rose-800 dark:border-rose-500/40 dark:text-rose-300">
              <AlertCircle className="w-5 h-5 shrink-0" />
              <span className="text-xs font-medium">{error}</span>
            </div>
          ) : problem ? (
            <>
              {/* Tên bài tập & Độ khó */}
              <div className="flex flex-col justify-between gap-3 border-b border-[#165B72]/15 pb-4 dark:border-slate-800 sm:flex-row sm:items-center">
                <div>
                  <h2 className="text-base font-bold text-slate-900 dark:text-[#F1F5F9] sm:text-lg">{problem.title}</h2>
                </div>
                <span
                  className={`self-start sm:self-auto px-3 py-1 rounded-full text-[10px] font-bold border ${
                    problem.difficulty === 'EASY'
                      ? 'bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border-emerald-600/25 dark:border-emerald-400/35'
                      : problem.difficulty === 'MEDIUM'
                      ? 'bg-amber-500/15 text-amber-800 dark:text-amber-300 border-amber-500/30 dark:border-amber-400/40'
                      : 'bg-[#131E31] text-white border-rose-500/65 dark:bg-rose-500/15 dark:text-rose-300 dark:border-rose-500/65'
                  }`}
                >
                  {problem.difficulty}
                </span>
              </div>

              {/* Giới hạn Kỹ thuật & Danh mục */}
              <div className="grid grid-cols-1 gap-3 rounded-2xl border border-[#165B72]/20 bg-[#F5F9FA] p-3.5 text-xs dark:border-[#3A6676]/40 dark:bg-[#0D1522] sm:grid-cols-3">
                <div className="flex items-center gap-2 text-slate-600 dark:text-[#D6E0E8]">
                  <Clock className="h-4 w-4 shrink-0 text-[#165B72] dark:text-[#38BDF8]" />
                  <div>
                    <div className="text-[10px] font-bold uppercase text-slate-500 dark:text-[#A8B5C5]">{t('Thời gian', 'Time Limit')}</div>
                    <div className="font-bold text-slate-900 dark:text-[#F1F5F9]">{problem.timeLimit} ms</div>
                  </div>
                </div>

                <div className="flex items-center gap-2 text-slate-600 dark:text-[#D6E0E8]">
                  <HardDrive className="h-4 w-4 shrink-0 text-[#165B72] dark:text-[#38BDF8]" />
                  <div>
                    <div className="text-[10px] font-bold uppercase text-slate-500 dark:text-[#A8B5C5]">{t('Bộ nhớ', 'Memory Limit')}</div>
                    <div className="font-bold text-slate-900 dark:text-[#F1F5F9]">{problem.memoryLimit} MB</div>
                  </div>
                </div>

                <div className="flex items-center gap-2 text-slate-600 dark:text-[#D6E0E8]">
                  <Tag className="h-4 w-4 shrink-0 text-[#165B72] dark:text-[#38BDF8]" />
                  <div className="overflow-hidden">
                    <div className="text-[10px] font-bold uppercase text-slate-500 dark:text-[#A8B5C5]">{t('Danh mục', 'Categories')}</div>
                    <div className="mt-1 flex flex-wrap items-center gap-1.5">
                      {problem.categories && problem.categories.length > 0 ? (
                        problem.categories.map((c, i) => (
                          <span key={i} className="max-w-full truncate rounded-full border border-[#165B72]/20 bg-white px-2.5 py-1 text-[10px] font-semibold text-[#165B72] dark:border-[#3A6676]/40 dark:bg-[#101A2A] dark:text-[#D6E8EE]">
                            {c.category?.name}
                          </span>
                        ))
                      ) : (
                        <span className="italic text-slate-500 dark:text-[#7C8DA3]">{t('Chưa phân loại', 'Uncategorized')}</span>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Mô tả chi tiết đề bài */}
              <div className="space-y-2">
                <h4 className="text-xs font-bold uppercase tracking-wider text-[#165B72] dark:text-[#F5F9FA]">
                  {t('Mô tả đề bài', 'Problem Description')}
                </h4>
                <div className="whitespace-pre-line rounded-2xl border border-[#165B72]/15 bg-[#F5F9FA] p-4 leading-relaxed text-slate-700 dark:border-slate-800 dark:bg-[#0B111D] dark:text-[#D6E0E8]">
                  {problem.description}
                </div>
              </div>

              {/* Testcase mẫu */}
              <div className="space-y-3 pt-2">
                <h4 className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-[#165B72] dark:text-[#F5F9FA]">
                  <Layers className="h-4 w-4 text-[#165B72] dark:text-[#F5F9FA]" />
                  <span>{t('Ví dụ minh họa (Testcase mẫu)', 'Sample Testcases')}</span>
                </h4>

                {problem.testcases && problem.testcases.length > 0 ? (
                  <div className="space-y-3">
                    {problem.testcases.map((tc, idx) => (
                      <div key={tc.id || idx} className="space-y-2 rounded-2xl border border-[#165B72]/20 bg-white p-3 dark:border-slate-800 dark:bg-[#131D2E]">
                        <p className="text-[10px] font-bold uppercase text-slate-500 dark:text-[#A8B5C5]">
                          {t('Ví dụ #', 'Example #')}{idx + 1}
                        </p>
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                          <div>
                            <span className="mb-1 block text-[10px] font-bold text-slate-600 dark:text-[#A8B5C5]">Input:</span>
                            <pre className="overflow-x-auto whitespace-pre-wrap rounded-xl border border-[#165B72]/15 bg-[#EEF5F7] p-2.5 font-mono text-xs text-slate-800 dark:border-slate-800 dark:bg-[#0B111D] dark:text-[#D6E0E8]">
                              {tc.inputData || t('(Trống)', '(Empty)')}
                            </pre>
                          </div>
                          <div>
                            <span className="mb-1 block text-[10px] font-bold text-slate-600 dark:text-[#A8B5C5]">Expected Output:</span>
                            <pre className="overflow-x-auto whitespace-pre-wrap rounded-xl border border-emerald-600/20 bg-emerald-500/10 p-2.5 font-mono text-xs text-emerald-800 dark:border-emerald-400/25 dark:bg-emerald-500/10 dark:text-emerald-300">
                              {tc.expectedOutput || t('(Trống)', '(Empty)')}
                            </pre>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="italic text-slate-500 dark:text-[#7C8DA3]">
                    {t('Bài tập này chưa cập nhật ví dụ minh họa.', 'No sample testcases available for this problem.')}
                  </p>
                )}
              </div>
            </>
          ) : null}
        </div>

        {/* FOOTER MODAL - NÚT THAO TÁC */}
        <div className="flex shrink-0 items-center justify-end gap-3 border-t border-[#165B72]/20 bg-gradient-to-r from-[#D9F2EA]/60 to-[#DDF0F6]/70 p-4 dark:border-slate-800 dark:from-[#102B2E]/70 dark:to-[#122536]/70 sm:p-5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-full border border-[#165B72]/20 bg-white px-5 py-2 text-xs font-bold text-[#165B72] transition-colors hover:bg-[#165B72]/5 dark:border-[#3A6676]/40 dark:bg-[#101A2A] dark:text-[#D6E8EE] dark:hover:bg-[#165B72]/15"
          >
            {t('Đóng', 'Close')}
          </button>
          
          <button
            type="button"
            disabled={loading || !problem}
            onClick={handleStartCoding}
            className="flex items-center gap-2 rounded-full bg-[#165B72] px-5 py-2 text-xs font-bold text-white shadow-2xs transition-colors hover:bg-[#15576E] disabled:cursor-not-allowed disabled:opacity-50 dark:bg-[#165B72] dark:hover:bg-[#38BDF8]"
          >
            <Play className="w-3.5 h-3.5 fill-current" />
            <span>{t('Làm Bài Ngay', 'Start Coding')}</span>
          </button>
        </div>

      </div>
    </div>
  );
};

export default ProblemDetailModal;
