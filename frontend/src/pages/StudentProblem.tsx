import React, { useEffect, useState } from 'react';
import { 
  CheckCircle2, 
  FileCode2, 
  Loader2, 
  Search, 
  Code2, 
  ChevronLeft,
  ChevronRight
} from 'lucide-react';
import {useLocation } from 'react-router-dom';
import api from '../services/api';
import { useLanguage } from '../context/LanguageContext';

// Modal xem chi tiết đề bài
import { ProblemDetailModal } from '../components/ProblemStudentDetail';

interface StudentProblem {
  id: string;
  title: string;
  slug: string;
  difficulty: string;
  isSolved: boolean;

  categories: {
    category: {
      id: string;
      name: string;
    } | null;
  }[];
}

const getDifficultyClass = (difficulty: string) => {
  if (difficulty === 'EASY') {
    return 'px-2 py-0.5 border border-emerald-500/30 dark:border-emerald-400/40 bg-emerald-500/15 dark:bg-emerald-400/15 text-emerald-800 dark:text-emerald-200 rounded-full text-[10px] font-bold';
  }
  if (difficulty === 'MEDIUM') {
    return 'px-2 py-0.5 border border-amber-500/35 dark:border-amber-400/40 bg-amber-500/15 dark:bg-amber-400/15 text-amber-900 dark:text-amber-200 rounded-full text-[10px] font-bold';
  }
  return 'px-2 py-0.5 bg-[#131E31] dark:bg-[#131E31] text-white dark:text-white border border-rose-500/65 dark:border-rose-500/65 rounded-full text-[10px] font-bold';
};

export const StudentProblem: React.FC = () => {
  const { t } = useLanguage() as any;
  const location = useLocation();
  const getDifficultyLabel = (difficulty: string) => {
    if (difficulty === 'EASY') return t('Dễ', 'Easy');
    if (difficulty === 'MEDIUM') return t('Trung bình', 'Medium');
    if (difficulty === 'HARD') return t('Khó', 'Hard');
    return difficulty;
  };
  const [problems, setProblems] = useState<StudentProblem[]>([]);
  const [categories, setCategories] = useState<any[]>([]);
  const [stats, setStats] = useState({ solvedCount: 0, totalProblems: 0, totalSubmissions: 0 });
  const [loading, setLoading] = useState(true);

  // Bộ lọc bài tập
  const [searchTerm, setSearchTerm] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('ALL');
  const [selectedDifficulty, setSelectedDifficulty] = useState('ALL');
  const [selectedSolveStatus, setSelectedSolveStatus] = useState<'ALL' | 'SOLVED' | 'UNSOLVED'>('ALL');

  // STATE PHÂN TRANG (PAGINATION)
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [itemsPerPage, setItemsPerPage] = useState<number>(10);

  // State điều khiển Modal chi tiết bài tập
  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [isDetailModalOpen, setIsDetailModalOpen] = useState<boolean>(false);

  useEffect(() => {
    const fetchAllData = async () => {
      try {
        const [resCat, resProblems] = await Promise.all([
          api.get('/categories').catch(() => null),
          api.get('/problems?limit=100').catch(() => null),
        ]);

        if (resCat?.data) {
          const rawCategories = resCat.data.data || resCat.data.categories || resCat.data;
          setCategories(Array.isArray(rawCategories) ? rawCategories : []);
        }

        if (resProblems?.data) {
          const payload = resProblems.data.data || resProblems.data;
          const probList = Array.isArray(payload) ? payload : payload.problems || [];
          setProblems(probList);
          
          const solved =
          probList.filter(
            (p: StudentProblem) => p.isSolved
          ).length;
          setStats({
            solvedCount: solved,
            totalProblems: probList.length,
            totalSubmissions: 0,
          });
        }
      } catch (error) {
        console.error('Lỗi khi tải danh sách bài tập:', error);
      } finally {
        setLoading(false);
      }
    };

    fetchAllData();
  }, []);

  // TỰ ĐỘNG RESET VỀ TRANG 1 KHI THAY ĐỔI BỘ LỌC HOẶC TÌM KIẾM
  useEffect(() => {
    setCurrentPage(1);
  }, [searchTerm, selectedCategory, selectedDifficulty, selectedSolveStatus]);

  // Hàm mở Modal xem chi tiết
  const handleOpenDetailModal = (slug: string) => {
    setSelectedSlug(slug);
    setIsDetailModalOpen(true);
  };

  useEffect(() => {
    const state = location.state as { openDetailSlug?: string };
    if (state?.openDetailSlug) {
      handleOpenDetailModal(state.openDetailSlug);
      
      // Xóa state trong lịch sử duyệt để tránh lặp lại popup khi F5
      window.history.replaceState({}, document.title);
    }
  }, [location]);

  // DỮ LIỆU ĐÃ QUA BỘ LỌC
  const filteredProblems = problems.filter((p) => {
    const matchSearch = p.title?.toLowerCase().includes(searchTerm.toLowerCase());
    const categoryNames =
    p.categories
      ?.map(item => item.category?.name)
      .filter(Boolean) || [];

    const matchCategory = selectedCategory === 'ALL' || categoryNames.includes(selectedCategory);
    const matchDifficulty = selectedDifficulty === 'ALL' || p.difficulty === selectedDifficulty;
    const matchSolveStatus =
      selectedSolveStatus === 'ALL' ||
      (selectedSolveStatus === 'SOLVED' ? p.isSolved : !p.isSolved);

    return matchSearch && matchCategory && matchDifficulty && matchSolveStatus;
  });

  // TÍNH TOÁN PHÂN TRANG
  const totalPages = Math.ceil(filteredProblems.length / itemsPerPage) || 1;
  const startIndex = (currentPage - 1) * itemsPerPage;
  const currentProblems = filteredProblems.slice(startIndex, startIndex + itemsPerPage);

  if (loading) {
    return (
      <div className="py-20 flex flex-col items-center justify-center text-slate-500 dark:text-[#A8B5C5] font-sans">
        <Loader2 className="w-8 h-8 text-[#165B72] dark:text-[#65B6C6] animate-spin mb-2" />
        <span className="text-xs font-medium">{t('Đang tải danh sách bài tập...', 'Loading problem list...')}</span>
      </div>
    );
  }

  return (
    <div className="w-full bg-[#F5F9FA] dark:bg-[#0B1220] text-slate-900 dark:text-[#F1F5F9] min-h-screen p-4 sm:p-6 space-y-6 transition-colors duration-200 font-sans">

      {/* 2. BÀI TẬP TỰ DO */}
      <section className="space-y-4">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <h2 className="text-lg font-bold text-slate-900 dark:text-[#F1F5F9] flex items-center gap-2">
            <span>{t('Ngân hàng bài tập tự do', 'Problem Bank')}</span>
          </h2>

          <div className="flex flex-wrap items-center gap-3">
            <div className="relative">
              <Search className="w-4 h-4 text-[#165B72] dark:text-[#8BB8C6] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                placeholder={t('Tìm bài tập...', 'Search problems...')}
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="bg-white dark:bg-[#101A2A] border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-full pl-9 pr-4 py-2 text-xs text-slate-700 dark:text-[#F1F5F9] font-medium outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 transition-colors"
              />
            </div>

            <select
              value={selectedCategory}
              onChange={(e) => setSelectedCategory(e.target.value)}
              className="bg-white dark:bg-[#101A2A] border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-full px-4 py-2 text-xs text-slate-700 dark:text-[#F1F5F9] font-medium outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 transition-colors"
            >
              <option value="ALL">{t('Tất cả danh mục', 'All Categories')}</option>
              {categories.map((cat: any) => (
                <option key={cat.id || cat.name} value={cat.name || cat}>
                  {cat.name || cat}
                </option>
              ))}
            </select>

            <select
              value={selectedDifficulty}
              onChange={(e) => setSelectedDifficulty(e.target.value)}
              aria-label={t('Lọc theo độ khó', 'Filter by difficulty')}
              className="bg-white dark:bg-[#101A2A] border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-full px-4 py-2 text-xs text-slate-700 dark:text-[#F1F5F9] font-medium outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 transition-colors"
            >
              <option value="ALL">{t('Mọi độ khó', 'All Difficulties')}</option>
              <option value="EASY">{t('Dễ', 'Easy')}</option>
              <option value="MEDIUM">{t('Trung bình', 'Medium')}</option>
              <option value="HARD">{t('Khó', 'Hard')}</option>
            </select>

            <select
              value={selectedSolveStatus}
              onChange={(e) => setSelectedSolveStatus(e.target.value as 'ALL' | 'SOLVED' | 'UNSOLVED')}
              aria-label={t('Lọc theo trạng thái bài tập', 'Filter problems by solve status')}
              className="bg-white dark:bg-[#101A2A] border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-full px-4 py-2 text-xs text-slate-700 dark:text-[#F1F5F9] font-medium outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 transition-colors"
            >
              <option value="ALL">{t('Tất cả trạng thái', 'All statuses')}</option>
              <option value="SOLVED">{t('Đã giải', 'Solved')}</option>
              <option value="UNSOLVED">{t('Chưa giải', 'Unsolved')}</option>
            </select>
          </div>
        </div>

        {/* BẢNG BÀI TẬP */}
        <div className="bg-white dark:bg-[#101A2A] rounded-xl border border-[#165B72]/20 dark:border-[#3A6676]/40 shadow-2xs overflow-hidden w-full transition-colors">
          <table className="w-full table-fixed text-left border-collapse text-xs">
            <thead>
              <tr className="bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] dark:from-[#102B2E] dark:to-[#122536] border-b border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-950 dark:text-[#F1F5F9] font-bold uppercase text-[12px]">
                <th className="w-1/3 py-3 px-4 text-left">{t('Tên bài tập', 'Problem Title')}</th>
                <th className="w-1/3 py-3 px-4 text-left">{t('Danh mục', 'Categories')}</th>
                <th className="w-1/3 py-3 px-4 text-left">{t('Độ khó', 'Difficulty')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#165B72]/10 dark:divide-[#3A6676]/25 font-medium text-slate-700 dark:text-[#D6E0E8]">
              {currentProblems.length > 0 ? (
                currentProblems.map((problem) => {
                  const targetSlug = problem.slug || problem.id;

                  return (
                    <tr
                      key={problem.id}
                      onClick={() => handleOpenDetailModal(targetSlug)}
                      className="cursor-pointer hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/12 hover:shadow-[inset_3px_0_0_#165B72] dark:hover:shadow-[inset_3px_0_0_#65B6C6] focus-within:bg-[#165B72]/5 dark:focus-within:bg-[#165B72]/12 transition-all duration-200"
                    >
                      <td className="pl-8 py-3.5 px-4 text-left font-bold text-slate-900 dark:text-[#F1F5F9]">
                        <div className="relative inline-flex max-w-full items-start">
                          {problem.isSolved && (
                            <span
                              title={t('Đã giải', 'Solved')}
                              className="absolute -left-7 top-0 text-[#219675] dark:text-[#55C39A]"
                            >
                              <CheckCircle2
                                aria-label={t('Đã giải', 'Solved')}
                                className="w-5 h-5"
                              />
                            </span>
                          )}
                          <button
                            aria-label={t('Mở bài tập: ', 'Open problem: ') + problem.title}
                            className="text-left break-words hover:text-[#165B72] dark:hover:text-[#65B6C6] transition-colors"
                          >
                            {problem.title}
                          </button>
                        </div>
                      </td>

                      <td className="py-3.5 px-4 text-left text-slate-500 dark:text-[#A8B5C5] break-words">
                        {(() => {
                          if (Array.isArray(problem.categories) && problem.categories.length > 0) {
                            const names = problem.categories
                              .map((item: any) => item.category?.name || item.name)
                              .filter(Boolean);
                            if (names.length > 0) return names.join(', ');
                          }
                          return (
                            <span className="text-slate-400 dark:text-[#7C8DA3] italic">
                              {t('Chưa phân loại', 'Uncategorized')}
                            </span>
                          );
                        })()}
                      </td>

                      <td className="py-3.5 px-4 text-left">
                        <span className={`inline-flex items-center px-3 py-1 rounded-full text-[10px] font-bold border  ${getDifficultyClass(problem.difficulty)}`}>
                          {getDifficultyLabel(problem.difficulty)}
                        </span>
                      </td>

                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={3} className="text-center py-8 text-slate-500 dark:text-[#A8B5C5]">
                    {t('Chưa có dữ liệu bài tập trong Database hoặc không khớp bộ lọc.', 'No problem data available or matching filters.')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>

          {/* KHU VỰC PHÂN TRANG (PAGINATION CONTROLS) */}
          {filteredProblems.length > 0 && (
            <div className="px-4 py-3 bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] dark:from-[#102B2E] dark:to-[#122536] border-t border-[#165B72]/20 dark:border-[#3A6676]/40 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-600 dark:text-[#A8B5C5]">
              <div className="flex items-center gap-2">
                <span>{t('Hiển thị', 'Show')}</span>
                <select
                  value={itemsPerPage}
                  onChange={(e) => {
                    setItemsPerPage(Number(e.target.value));
                    setCurrentPage(1);
                  }}
                  className="bg-white dark:bg-[#101A2A] border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-full px-3 py-1 text-xs font-semibold text-slate-700 dark:text-[#F1F5F9] outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35"
                >
                  <option value={5}>5</option>
                  <option value={10}>10</option>
                  <option value={20}>20</option>
                  <option value={50}>50</option>
                </select>
                <span>
                  {t('bài/trang (Tổng ', 'per page (Total ')}
                  <strong className="text-slate-900 dark:text-[#F1F5F9]">{filteredProblems.length}</strong>
                  {t(' bài tập)', ' problems)')}
                </span>
              </div>

              <div className="flex items-center gap-1">
                <button
                  onClick={() => setCurrentPage((prev) => Math.max(prev - 1, 1))}
                  disabled={currentPage === 1}
                  className="p-2 rounded-full border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] text-[#165B72] dark:text-[#D6E8EE] disabled:opacity-40 disabled:cursor-not-allowed hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/15 transition-colors"
                  title={t('Trang trước', 'Previous page')}
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>

                {Array.from({ length: totalPages }, (_, i) => i + 1)
                  .filter((page) => page === 1 || page === totalPages || Math.abs(page - currentPage) <= 1)
                  .map((page, index, array) => {
                    const prevPage = array[index - 1];
                    const showEllipsis = prevPage && page - prevPage > 1;

                    return (
                      <React.Fragment key={page}>
                        {showEllipsis && <span className="px-1 text-slate-400 dark:text-[#7C8DA3]">...</span>}
                        <button
                          onClick={() => setCurrentPage(page)}
                          className={`min-w-8 px-2.5 py-1.5 rounded-full font-bold border transition-colors ${
                            currentPage === page
                              ? 'bg-[#165B72] dark:bg-[#165B72] border-[#165B72] dark:border-[#65B6C6] text-white shadow-2xs'
                              : 'bg-white dark:bg-[#101A2A] border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-700 dark:text-[#F1F5F9] hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/15'
                          }`}
                        >
                          {page}
                        </button>
                      </React.Fragment>
                    );
                  })}

                <button
                  onClick={() => setCurrentPage((prev) => Math.min(prev + 1, totalPages))}
                  disabled={currentPage === totalPages}
                  className="p-2 rounded-full border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] text-[#165B72] dark:text-[#D6E8EE] disabled:opacity-40 disabled:cursor-not-allowed hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/15 transition-colors"
                  title={t('Trang kế tiếp', 'Next page')}
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}
        </div>
      </section>

      {/* MODAL CHI TIẾT BÀI TẬP */}
     <ProblemDetailModal
        isOpen={isDetailModalOpen}
        slug={selectedSlug}
        onClose={() => setIsDetailModalOpen(false)}
      /> 
    </div>
  );
};

export default StudentProblem;
