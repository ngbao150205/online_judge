import { API_BASE_URL } from '../config/api';
import React, { useState, useEffect } from 'react';
import { 
  Plus, Search, Edit3, Trash2, BookOpen, Clock, HardDrive, 
  CheckCircle2, XCircle, X, Layers, PlusCircle, Trash, Code2, AlertCircle,
  ChevronLeft, ChevronRight, Filter
} from 'lucide-react';
import axios from 'axios';
import { useLanguage } from '../context/LanguageContext';

interface Category {
  id: string;
  name: string;
}

interface TestCaseInput {
  inputData: string;
  expectedOutput: string;
  isHidden: boolean;
}

interface Problem {
  id: string;
  title: string;
  slug: string;
  difficulty: 'EASY' | 'MEDIUM' | 'HARD';
  isActive: boolean;
  timeLimit: number;
  memoryLimit: number;
  categories: { category: { id: string; name: string } }[];
  testcases?: { isHidden: boolean }[];
  _count?: { testcases?: number; testCases?: number; submissions: number };
}

export const AdminProblems: React.FC = () => {
  const { t } = useLanguage() as any;
  const [problems, setProblems] = useState<Problem[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [isCategoryModalOpen, setIsCategoryModalOpen] = useState(false);
  const [categoryName, setCategoryName] = useState('');
  const [creatingCategory, setCreatingCategory] = useState(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  
  const [searchTerm, setSearchTerm] = useState<string>('');
  const [filterDifficulty, setFilterDifficulty] = useState<string>('ALL');
  const [filterCategory, setFilterCategory] = useState<string>('ALL');

  // STATE PHÂN TRANG (PAGINATION)
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [itemsPerPage, setItemsPerPage] = useState<number>(10);

  // Modal State
  const [isModalOpen, setIsModalOpen] = useState<boolean>(false);
  const [editingProblemId, setEditingProblemId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string } | null>(null);
  const [deleting, setDeleting] = useState<boolean>(false);

  // Form State
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [difficulty, setDifficulty] = useState<'EASY' | 'MEDIUM' | 'HARD'>('MEDIUM');
  const [timeLimit, setTimeLimit] = useState(1000);
  const [memoryLimit, setMemoryLimit] = useState(256);
  const [isActive, setIsActive] = useState(true);
  const [selectedCategoryIds, setSelectedCategoryIds] = useState<string[]>([]);
  const [testcases, setTestcases] = useState<TestCaseInput[]>([
    { inputData: '', expectedOutput: '', isHidden: false }
  ]);

  const API_BASE = API_BASE_URL;
  

  // Hàm tải dữ liệu bài tập & danh mục
  const fetchData = async () => {
    setLoading(true);
    setErrorMessage(null);

    try {
      // 1. Tải bài tập
      const problemsRes = await axios.get(`${API_BASE}/admin/problems`);
      const rawProblems = problemsRes.data?.data || problemsRes.data;
      setProblems(Array.isArray(rawProblems) ? rawProblems : []);

      // 2. Tải danh mục
      try {
        const categoriesRes = await axios.get(`${API_BASE}/admin/categories`);
        const rawCategories = categoriesRes.data?.data || categoriesRes.data;
        setCategories(Array.isArray(rawCategories) ? rawCategories : []);
      } catch (catErr) {
        console.warn('Chưa tải được danh mục (Có thể chưa tạo API categories)');
      }

    } catch (error: any) {
      console.error('Lỗi khi tải danh sách bài tập:', error);
      const status = error.response?.status;
      const msg = error.response?.data?.message || error.message;

      if (status === 401) {
        setErrorMessage(t('Phiên đăng nhập hết hạn (401). Vui lòng Đăng xuất và Đăng nhập lại.', 'Session expired (401). Please log out and log in again.'));
      } else if (status === 404) {
        setErrorMessage(t('Không tìm thấy Route API: GET /api/admin/problems (404). Kiểm tra Backend Route.', 'API Route not found: GET /api/admin/problems (404). Check Backend Route.'));
      } else {
        setErrorMessage(`${t('Lỗi máy chủ', 'Server Error')} (${status || 'Network Error'}): ${msg}`);
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, []);

  // RESET VỀ TRANG 1 KHI BỘ LỌC HOẶC TÌM KIẾM THAY ĐỔI
  useEffect(() => {
  setCurrentPage(1);
}, [searchTerm, filterDifficulty, filterCategory]);

  const handleCreateCategory = async () => {
  if (!categoryName.trim()) {
    alert(
      t(
        'Vui lòng nhập tên danh mục',
        'Please enter category name'
      )
    );
    return;
  }

  try {
    setCreatingCategory(true);

    await axios.post(
      `${API_BASE}/admin/categories`,
      {
        name: categoryName.trim(),
      },
    );


    alert(
      t(
        'Tạo danh mục thành công!',
        'Category created successfully!'
      )
    );


    setCategoryName('');
    setIsCategoryModalOpen(false);


    // reload category + problem
    fetchData();


  } catch(error:any){

    alert(
      error.response?.data?.message ||
      t(
        'Không thể tạo danh mục',
        'Unable to create category'
      )
    );

  } finally {
    setCreatingCategory(false);
  }
};

  // Mở modal tạo mới
  const handleOpenCreateModal = async () => {
    try {
      const res = await axios.get(`${API_BASE}/admin/categories`);

      const rawCategories = res.data?.data || res.data;

      setCategories(Array.isArray(rawCategories) ? rawCategories : []);

      setSelectedCategoryIds(
        rawCategories.length > 0 ? [rawCategories[0].id] : []
      );

    } catch (error) {
      console.error('Không thể tải lại categories:', error);
    }


    setEditingProblemId(null);

    setTitle('');

    setDescription('');

    setDifficulty('MEDIUM');

    setTimeLimit(1000);

    setMemoryLimit(256);

    setIsActive(true);

    setTestcases([
      { inputData: '', expectedOutput: '', isHidden: false }
    ]);

    setIsModalOpen(true);
  };

  // Mở modal sửa
  const handleOpenEditModal = async (problemId: string) => {
    try {
      const res = await axios.get(`${API_BASE}/admin/problems/${problemId}`);

      const data = res.data.data || res.data;
      setEditingProblemId(data.id);
      setTitle(data.title);
      setDescription(data.description || '');
      setDifficulty(data.difficulty);
      setTimeLimit(data.timeLimit);
      setMemoryLimit(data.memoryLimit);
      setIsActive(data.isActive ?? true);
      setSelectedCategoryIds(data.categories?.map((c: any) => c.category?.id || c.categoryId) || []);

      const tcData = data.testcases || data.testCases;
      if (tcData && tcData.length > 0) {
        setTestcases(tcData.map((tc: any) => ({
          inputData: tc.inputData,
          expectedOutput: tc.expectedOutput,
          isHidden: tc.isHidden
        })));
      } else {
        setTestcases([{ inputData: '', expectedOutput: '', isHidden: false }]);
      }

      setIsModalOpen(true);
    } catch (error) {
      alert(t('Không thể tải chi tiết bài tập để sửa!', 'Unable to load problem details for editing!'));
    }
  };

  const handleAddTestcase = () => {
    setTestcases([...testcases, { inputData: '', expectedOutput: '', isHidden: true }]);
  };

  const handleRemoveTestcase = (index: number) => {
    if (testcases.length === 1) return;
    setTestcases(testcases.filter((_, i) => i !== index));
  };

  const handleTestcaseChange = (index: number, field: keyof TestCaseInput, value: any) => {
    const updated = [...testcases];
    updated[index] = { ...updated[index], [field]: value };
    setTestcases(updated);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim() || !description.trim()) {
      alert(t('Vui lòng điền đầy đủ Tiêu đề và Mô tả bài tập', 'Please fill in Title and Description'));
      return;
    }

    if (selectedCategoryIds.length === 0) {
      alert(t('Vui lòng chọn ít nhất 1 danh mục', 'Please select at least 1 category'));
      return;
    }

    try {
      setSubmitting(true);
      const payload = {
        title,
        description,
        difficulty,
        timeLimit: Number(timeLimit),
        memoryLimit: Number(memoryLimit),
        isActive,
        categoryIds: selectedCategoryIds,
        testcases
      };

      if (editingProblemId) {
        await axios.put(`${API_BASE}/admin/problems/${editingProblemId}`, payload);
        alert(t('Cập nhật bài tập thành công!', 'Problem updated successfully!'));
      } else {
        await axios.post(`${API_BASE}/admin/problems`, payload);
        alert(t('Tạo bài tập mới thành công!', 'New problem created successfully!'));
      }

      setIsModalOpen(false);
      fetchData();
    } catch (error: any) {
      alert(error.response?.data?.message || t('Có lỗi xảy ra khi lưu bài tập', 'An error occurred while saving the problem'));
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeleteProblem = (id: string, problemTitle: string) => {
    setDeleteTarget({ id, title: problemTitle });
  };

  const confirmDeleteProblem = async () => {
    if (!deleteTarget) return;

    try {
      setDeleting(true);
      await axios.delete(`${API_BASE}/admin/problems/${deleteTarget.id}`);
      setDeleteTarget(null);
      fetchData();
    } catch (error: any) {
      alert(error.response?.data?.message || t('Lỗi khi xóa bài tập', 'Error deleting problem'));
    } finally {
      setDeleting(false);
    }
  };

  // DỮ LIỆU ĐÃ QUA BỘ LỌC
  const filteredProblems = problems.filter((item) => {

  const matchTitle =
    (item.title || '')
      .toLowerCase()
      .includes(searchTerm.toLowerCase()) ||
    (item.slug || '')
      .toLowerCase()
      .includes(searchTerm.toLowerCase());


  const matchDifficulty =
    filterDifficulty === 'ALL' ||
    item.difficulty === filterDifficulty;


  const matchCategory =
    filterCategory === 'ALL' ||
    item.categories?.some(
      (c) =>
        c.category.id === filterCategory
    );


  return (
    matchTitle &&
    matchDifficulty &&
    matchCategory
  );

});

  // TÍNH TOÁN PHÂN TRANG
  const totalPages = Math.ceil(filteredProblems.length / itemsPerPage) || 1;
  const startIndex = (currentPage - 1) * itemsPerPage;
  const currentProblems = filteredProblems.slice(startIndex, startIndex + itemsPerPage);

  return (
    <div className="w-full bg-[#F5F9FA] dark:bg-[#0B1220] text-slate-900 dark:text-[#F1F5F9] min-h-screen p-4 sm:p-6 space-y-6 transition-colors duration-200 font-sans">
      {/* HEADER PAGE */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-extrabold tracking-tight text-slate-900 dark:text-[#F1F5F9] flex items-center gap-2">
            <BookOpen className="w-5 h-5 text-[#165B72] dark:text-[#65B6C6]" />
            <span>{t('Ngân Hàng Bài Tập', 'Problems Bank')}</span>
          </h1>
          <p className="text-xs text-slate-500 dark:text-[#A8B5C5] mt-0.5">
            {t('Quản lý, tạo mới, cấu hình giới hạn và bộ testcases cho bài tập', 'Manage, create, configure limits and testcase sets for problems')}
          </p>
        </div>

        <div className="flex gap-2">
          <button
            onClick={() => setIsCategoryModalOpen(true)}
            className="flex items-center justify-center gap-2 px-4 py-2 bg-[#219675] hover:bg-[#1A7D60] text-white rounded-full text-xs font-bold shadow-2xs transition-colors cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>{t('Thêm Danh Mục', 'Add Category')}</span>
          </button>

          <button
            onClick={handleOpenCreateModal}
            className="flex items-center justify-center gap-2 px-4 py-2 bg-[#165B72] hover:bg-[#15576E] dark:hover:bg-[#1B6D82] text-white rounded-full text-xs font-bold shadow-2xs transition-colors cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>{t('Tạo Bài Tập Mới', 'Create New Problem')}</span>
          </button>
        </div>
      </div>

      {/* THÔNG BÁO LỖI NẾU KHÔNG LOAD ĐƯỢC DỮ LIỆU */}
      {errorMessage && (
        <div className="p-4 bg-rose-500/10 dark:bg-rose-400/10 border border-rose-500/35 dark:border-rose-400/40 rounded-xl text-xs text-rose-700 dark:text-rose-200 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0" />
            <span>{errorMessage}</span>
          </div>
          <button
            onClick={fetchData}
            className="px-3.5 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-full font-bold transition-colors cursor-pointer"
          >
            {t('Thử lại', 'Retry')}
          </button>
        </div>
      )}

      {/* THANH TÌM KIẾM & BỘ LỌC */}
      <div className="bg-white dark:bg-[#101A2A] p-4 rounded-xl border border-[#165B72]/20 dark:border-[#3A6676]/40 shadow-2xs flex flex-col sm:flex-row gap-3 transition-colors">
        <div className="relative flex-1">
          <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-[#165B72] dark:text-[#8BB8C6] pointer-events-none" />
          <input
            type="text"
            placeholder={t('Tìm kiếm bài tập theo tên hoặc slug...', 'Search problems by title or slug...')}
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="w-full pl-9 pr-4 py-2 bg-[#F5F9FA] dark:bg-[#0B1220] border border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-700 dark:text-[#F1F5F9] rounded-full text-xs font-medium outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 transition-colors"
          />
        </div>

        <div className="relative flex items-center">
          <Layers className="w-3.5 h-3.5 absolute left-3 text-[#165B72] dark:text-[#8BB8C6] pointer-events-none" />
          <select
            value={filterCategory}
            onChange={(e) => setFilterCategory(e.target.value)}
            className="pl-8 pr-4 py-2 bg-[#F5F9FA] dark:bg-[#0B1220] border border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-700 dark:text-[#F1F5F9] rounded-full text-xs font-medium outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 cursor-pointer transition-colors"
          >
            <option value="ALL">{t('Tất cả danh mục', 'All Categories')}</option>
            {categories.map((cat) => (
              <option key={cat.id} value={cat.id}>
                {cat.name}
              </option>
            ))}
          </select>
        </div>

        <div className="flex gap-2">
          <div className="relative flex items-center">
            <Filter className="w-3.5 h-3.5 absolute left-3 text-[#165B72] dark:text-[#8BB8C6] pointer-events-none" />
            <select
              value={filterDifficulty}
              onChange={(e) => setFilterDifficulty(e.target.value)}
              className="pl-8 pr-4 py-2 bg-[#F5F9FA] dark:bg-[#0B1220] border border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-700 dark:text-[#F1F5F9] rounded-full text-xs font-medium outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 cursor-pointer transition-colors"
            >
              <option value="ALL">{t('Tất cả độ khó', 'All Difficulties')}</option>
              <option value="EASY">{t('Dễ (Easy)', 'Easy')}</option>
              <option value="MEDIUM">{t('Trung bình (Medium)', 'Medium')}</option>
              <option value="HARD">{t('Khó (Hard)', 'Hard')}</option>
            </select>
          </div>
        </div>
      </div>

      {/* BẢNG DANH SÁCH BÀI TẬP */}
      <div className="bg-white dark:bg-[#101A2A] rounded-xl border border-[#165B72]/20 dark:border-[#3A6676]/40 shadow-2xs overflow-hidden transition-colors">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead>
              <tr className="bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] dark:from-[#102B2E] dark:to-[#122536] border-b border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-950 dark:text-[#F1F5F9] font-bold uppercase text-[11px]">
                <th className="p-3.5 pl-5">{t('Tên Bài Tập', 'Problem Title')}</th>
                <th className="p-3.5">{t('Danh Mục', 'Categories')}</th>
                <th className="p-3.5">{t('Độ Khó', 'Difficulty')}</th>
                <th className="p-3.5">{t('Giới Hạn', 'Limits')}</th>
                <th className="p-3.5">{t('Testcases / Lượt Nộp', 'Testcases / Submissions')}</th>
                <th className="p-3.5">{t('Trạng Thái', 'Status')}</th>
                <th className="p-3.5 pr-5 text-right">{t('Thao Tác', 'Actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#165B72]/10 dark:divide-[#3A6676]/25 font-medium text-slate-700 dark:text-[#D6E0E8]">
              {loading ? (
                <tr>
                  <td colSpan={7} className="p-8 text-center text-slate-500 dark:text-[#A8B5C5]">
                    {t('Đang tải danh sách bài tập từ hệ thống...', 'Loading problems list...')}
                  </td>
                </tr>
              ) : currentProblems.length > 0 ? (
                currentProblems.map((prob) => {
                  const tcCount = prob._count?.testcases ?? prob._count?.testCases ?? prob.testcases?.length ?? 0;
                  const subCount = prob._count?.submissions ?? 0;

                  return (
                    <tr key={prob.id} className="hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/12 hover:shadow-[inset_3px_0_0_#165B72] dark:hover:shadow-[inset_3px_0_0_#65B6C6] transition-all duration-200">
                      <td className="p-3.5 pl-5">
                        <p className="font-bold text-slate-900 dark:text-[#F1F5F9] text-sm">{prob.title}</p>
                      </td>

                      <td className="py-3.5 px-4 text-left text-slate-500 dark:text-[#A8B5C5] break-words">
                        {(() => {
                          if (Array.isArray(prob.categories) && prob.categories.length > 0) {
                            const names = prob.categories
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

                      <td className="p-3.5">
                        <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${
                          prob.difficulty === 'EASY' ? 'border-emerald-500/30 dark:border-emerald-400/40 bg-emerald-500/15 dark:bg-emerald-400/15 text-emerald-800 dark:text-emerald-200' :
                          prob.difficulty === 'MEDIUM' ? 'border-amber-500/35 dark:border-amber-400/40 bg-amber-500/15 dark:bg-amber-400/15 text-amber-900 dark:text-amber-200' : 
                          'bg-[#131E31] dark:bg-[#131E31] text-white dark:text-white border-rose-500/65 dark:border-rose-500/65'
                        }`}>
                          {prob.difficulty}
                        </span>
                      </td>

                      <td className="p-3.5 text-slate-500 dark:text-[#A8B5C5] space-y-0.5 text-[11px]">
                        <div className="flex items-center gap-1.5">
                          <Clock className="w-3 h-3 text-[#165B72] dark:text-[#65B6C6]" />
                          <span>{prob.timeLimit} ms</span>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <HardDrive className="w-3 h-3 text-[#165B72] dark:text-[#65B6C6]" />
                          <span>{prob.memoryLimit} MB</span>
                        </div>
                      </td>

                      <td className="p-3.5 text-slate-500 dark:text-[#A8B5C5] font-mono text-[11px]">
                        <div className="flex gap-3">
                          <span>TC: <b className="text-slate-900 dark:text-[#F1F5F9]">{tcCount}</b></span>
                          <span>Submits: <b className="text-slate-900 dark:text-[#F1F5F9]">{subCount}</b></span>
                        </div>
                      </td>

                      <td className="p-3.5">
                        {prob.isActive ? (
                          <span className="inline-flex items-center gap-1 text-[#219675] dark:text-[#55C39A] font-bold text-[11px]">
                            <CheckCircle2 className="w-3.5 h-3.5" /> {t('Hoạt động', 'Active')}
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-slate-400 dark:text-[#7C8DA3] font-bold text-[11px]">
                            <XCircle className="w-3.5 h-3.5" /> {t('Ẩn', 'Hidden')}
                          </span>
                        )}
                      </td>

                      <td className="p-3.5 pr-5 text-right">
                        <div className="flex items-center justify-end gap-1">
                          <button
                            onClick={() => handleOpenEditModal(prob.id)}
                            className="p-1.5 text-slate-500 dark:text-[#A8B5C5] hover:text-[#165B72] dark:hover:text-[#65B6C6] hover:bg-[#165B72]/10 dark:hover:bg-[#165B72]/20 rounded-lg transition-colors cursor-pointer"
                            title={t('Sửa bài tập', 'Edit problem')}
                          >
                            <Edit3 className="w-4 h-4" />
                          </button>
                          <button
                            onClick={() => handleDeleteProblem(prob.id, prob.title)}
                            className="p-1.5 text-slate-500 dark:text-[#A8B5C5] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 dark:hover:bg-rose-400/10 rounded-lg transition-colors cursor-pointer"
                            title={t('Xóa bài tập', 'Delete problem')}
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              ) : (
                <tr>
                  <td colSpan={7} className="p-8 text-center text-slate-500 dark:text-[#A8B5C5]">
                    {t('Chưa có bài tập nào hoặc không khớp bộ lọc.', 'No problems found or matching filter.')}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>

        {/* THANH PHÂN TRANG (PAGINATION CONTROLS) */}
        {!loading && filteredProblems.length > 0 && (
          <div className="px-5 py-3 bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] dark:from-[#102B2E] dark:to-[#122536] border-t border-[#165B72]/20 dark:border-[#3A6676]/40 flex flex-col sm:flex-row items-center justify-between gap-3 text-xs text-slate-600 dark:text-[#A8B5C5]">
            <div className="flex items-center gap-2">
              <span>{t('Hiển thị', 'Show')}</span>
              <select
                value={itemsPerPage}
                onChange={(e) => {
                  setItemsPerPage(Number(e.target.value));
                  setCurrentPage(1);
                }}
                className="bg-white dark:bg-[#101A2A] border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-full px-3 py-1 text-xs font-semibold text-slate-700 dark:text-[#F1F5F9] outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 cursor-pointer"
              >
                <option value={5}>5</option>
                <option value={10}>10</option>
                <option value={20}>20</option>
                <option value={50}>50</option>
              </select>
              <span>
                {t('bài/trang (Tổng', 'items/page (Total')} <strong className="text-slate-900 dark:text-[#F1F5F9]">{filteredProblems.length}</strong> {t('bài tập)', 'problems)')}
              </span>
            </div>

            <div className="flex items-center gap-1">
              <button
                onClick={() => setCurrentPage((prev) => Math.max(prev - 1, 1))}
                disabled={currentPage === 1}
                className="p-2 rounded-full border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] text-[#165B72] dark:text-[#D6E8EE] disabled:opacity-40 disabled:cursor-not-allowed hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/15 transition-colors cursor-pointer"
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
                        className={`min-w-8 px-2.5 py-1.5 rounded-full font-bold border transition-colors cursor-pointer ${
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
                className="p-2 rounded-full border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] text-[#165B72] dark:text-[#D6E8EE] disabled:opacity-40 disabled:cursor-not-allowed hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/15 transition-colors cursor-pointer"
                title={t('Trang kế tiếp', 'Next page')}
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        )}
      </div>

      {isCategoryModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#0B1220]/70 backdrop-blur-sm">
          <div className="bg-white dark:bg-[#101A2A] text-slate-900 dark:text-[#F1F5F9] w-full max-w-md rounded-xl shadow-2xl border border-[#165B72]/20 dark:border-[#3A6676]/40 overflow-hidden">
            <div className="px-6 py-4 bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] dark:from-[#102B2E] dark:to-[#122536] border-b border-[#165B72]/20 dark:border-[#3A6676]/40 flex justify-between items-center">
              <h3 className="font-bold text-sm text-slate-900 dark:text-[#F1F5F9]">
                {t('Thêm Danh Mục', 'Add Category')}
              </h3>
              <button
                onClick={() => setIsCategoryModalOpen(false)}
                className="text-slate-500 dark:text-[#A8B5C5] hover:text-[#165B72] dark:hover:text-[#65B6C6] p-1 rounded-lg transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6">
              <label className="block text-xs font-bold text-slate-800 dark:text-[#F1F5F9] mb-2">
                {t('Tên danh mục', 'Category Name')}
              </label>
              <input
                value={categoryName}
                onChange={(e) => setCategoryName(e.target.value)}
                placeholder={t('Ví dụ: Dynamic Programming', 'E.g., Dynamic Programming')}
                className="w-full px-3 py-2 rounded-xl border bg-[#F5F9FA] dark:bg-[#0B1220] border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-900 dark:text-[#F1F5F9] text-sm focus:outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35"
              />

              <div className="flex justify-end gap-2 mt-5">
                <button
                  onClick={() => setIsCategoryModalOpen(false)}
                  className="px-4 py-2 rounded-full text-xs font-bold border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/15 text-slate-700 dark:text-[#D6E8EE] transition-colors cursor-pointer"
                >
                  {t('Hủy', 'Cancel')}
                </button>
                <button
                  disabled={creatingCategory}
                  onClick={handleCreateCategory}
                  className="px-4 py-2 rounded-full bg-[#219675] hover:bg-[#1A7D60] text-white text-xs font-bold transition-colors disabled:opacity-50 cursor-pointer"
                >
                  {creatingCategory ? t('Đang tạo...', 'Creating...') : t('Tạo danh mục', 'Create')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* MODAL THÊM / SỬA BÀI TẬP */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#0B1220]/70 backdrop-blur-sm transition-all">
          <div className="bg-white dark:bg-[#101A2A] text-slate-900 dark:text-[#F1F5F9] w-full max-w-3xl max-h-[90vh] rounded-xl shadow-2xl flex flex-col overflow-hidden border border-[#165B72]/20 dark:border-[#3A6676]/40">
            
            <div className="px-6 py-4 border-b border-[#165B72]/20 dark:border-[#3A6676]/40 flex justify-between items-center bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] dark:from-[#102B2E] dark:to-[#122536]">
              <h3 className="font-bold text-slate-900 dark:text-[#F1F5F9] text-sm flex items-center gap-2">
                <Code2 className="w-4 h-4 text-[#165B72] dark:text-[#65B6C6]" />
                <span>{editingProblemId ? t('Chỉnh Sửa Bài Tập', 'Edit Problem') : t('Tạo Bài Tập Mới', 'Create New Problem')}</span>
              </h3>
              <button 
                onClick={() => setIsModalOpen(false)} 
                className="text-slate-500 dark:text-[#A8B5C5] hover:text-[#165B72] dark:hover:text-[#65B6C6] p-1 rounded-lg transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSubmit} className="p-6 overflow-y-auto space-y-5 flex-1 text-xs">
              
              <div>
                <label className="block font-bold text-slate-800 dark:text-[#F1F5F9] mb-1">
                  {t('Tiêu đề bài tập *', 'Problem Title *')}
                </label>
                <input
                  type="text"
                  required
                  placeholder={t('Ví dụ: Hai số có tổng bằng Target (Two Sum)', 'E.g., Two Sum')}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  className="w-full px-3 py-2 bg-[#F5F9FA] dark:bg-[#0B1220] border border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-900 dark:text-[#F1F5F9] rounded-xl focus:outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 font-medium"
                />
              </div>

              <div>
                <label className="block font-bold text-slate-800 dark:text-[#F1F5F9] mb-1">
                  {t('Mô tả chi tiết (Định dạng Markdown) *', 'Detailed Description (Markdown Format) *')}
                </label>
                <textarea
                  rows={6}
                  required
                  placeholder={t('Cho một mảng số nguyên nums và một số nguyên target...', 'Given an array of integers nums and an integer target...')}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  className="w-full px-3 py-2 bg-[#F5F9FA] dark:bg-[#0B1220] border border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-900 dark:text-[#F1F5F9] rounded-xl focus:outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 font-mono text-xs"
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div>
                  <label className="block font-bold text-slate-800 dark:text-[#F1F5F9] mb-1">
                    {t('Độ khó', 'Difficulty')}
                  </label>
                  <select
                    value={difficulty}
                    onChange={(e: any) => setDifficulty(e.target.value)}
                    className="w-full px-3 py-2 bg-[#F5F9FA] dark:bg-[#0B1220] border border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-900 dark:text-[#F1F5F9] rounded-xl focus:outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 font-semibold cursor-pointer"
                  >
                    <option value="EASY">{t('Dễ (Easy)', 'Easy')}</option>
                    <option value="MEDIUM">{t('Trung bình (Medium)', 'Medium')}</option>
                    <option value="HARD">{t('Khó (Hard)', 'Hard')}</option>
                  </select>
                </div>

                <div>
                  <label className="block font-bold text-slate-800 dark:text-[#F1F5F9] mb-1">
                    {t('Giới hạn thời gian (ms)', 'Time Limit (ms)')}
                  </label>
                  <input
                    type="number"
                    value={timeLimit}
                    onChange={(e) => setTimeLimit(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-[#F5F9FA] dark:bg-[#0B1220] border border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-900 dark:text-[#F1F5F9] rounded-xl focus:outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 font-mono"
                  />
                </div>

                <div>
                  <label className="block font-bold text-slate-800 dark:text-[#F1F5F9] mb-1">
                    {t('Giới hạn bộ nhớ (MB)', 'Memory Limit (MB)')}
                  </label>
                  <input
                    type="number"
                    value={memoryLimit}
                    onChange={(e) => setMemoryLimit(Number(e.target.value))}
                    className="w-full px-3 py-2 bg-[#F5F9FA] dark:bg-[#0B1220] border border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-900 dark:text-[#F1F5F9] rounded-xl focus:outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block font-bold text-slate-800 dark:text-[#F1F5F9] mb-1.5">
                  {t('Danh mục (Chọn ít nhất 1) *', 'Categories (Select at least 1) *')}
                </label>
                <div className="flex flex-wrap gap-2">
                  {categories.map((cat) => {
                    const isSelected = selectedCategoryIds.includes(cat.id);
                    return (
                      <button
                        type="button"
                        key={cat.id}
                        onClick={() => {
                          if (isSelected) {
                            setSelectedCategoryIds(selectedCategoryIds.filter(id => id !== cat.id));
                          } else {
                            setSelectedCategoryIds([...selectedCategoryIds, cat.id]);
                          }
                        }}
                        className={`px-3 py-1.5 rounded-full border font-semibold text-xs transition-all cursor-pointer ${
                          isSelected
                            ? 'bg-[#165B72] text-white border-[#165B72] dark:border-[#65B6C6]'
                            : 'bg-[#F5F9FA] dark:bg-[#0B1220] text-slate-600 dark:text-[#A8B5C5] border-[#165B72]/20 dark:border-[#3A6676]/40 hover:border-[#165B72]/50 dark:hover:border-[#65B6C6]'
                        }`}
                      >
                        {cat.name}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center gap-2 pt-2">
                <input
                  type="checkbox"
                  id="isActiveToggle"
                  checked={isActive}
                  onChange={(e) => setIsActive(e.target.checked)}
                  className="w-4 h-4 accent-[#165B72] rounded focus:ring-[#165B72] border-[#165B72]/30 dark:border-[#3A6676] bg-[#F5F9FA] dark:bg-[#0B1220] cursor-pointer"
                />
                <label htmlFor="isActiveToggle" className="font-bold text-slate-800 dark:text-[#F1F5F9] cursor-pointer">
                  {t('Hiển thị bài tập này cho Học sinh/Sinh viên', 'Show this problem to Students')}
                </label>
              </div>

              {/* QUẢN LÝ TẬP TESTCASES */}
              <div className="pt-4 border-t border-[#165B72]/20 dark:border-[#3A6676]/40 space-y-3">
                <div className="flex items-center justify-between">
                  <label className="font-bold text-slate-800 dark:text-[#F1F5F9] flex items-center gap-2 text-xs">
                    <Layers className="w-4 h-4 text-[#165B72] dark:text-[#65B6C6]" />
                    <span>{t('Bộ Testcases', 'Testcases Set')} ({testcases.length})</span>
                  </label>
                  <button
                    type="button"
                    onClick={handleAddTestcase}
                    className="flex items-center gap-1.5 px-3 py-1.5 bg-[#165B72]/10 dark:bg-[#165B72]/20 hover:bg-[#165B72]/20 dark:hover:bg-[#165B72]/30 text-[#165B72] dark:text-[#65B6C6] border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-full font-bold text-xs transition-colors cursor-pointer"
                  >
                    <PlusCircle className="w-3.5 h-3.5" />
                    <span>{t('Thêm Testcase', 'Add Testcase')}</span>
                  </button>
                </div>

                <div className="space-y-3">
                  {testcases.map((tc, idx) => (
                    <div key={idx} className="p-3 bg-[#F5F9FA] dark:bg-[#0B1220] border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-xl space-y-2.5 relative">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-[11px] text-slate-500 dark:text-[#A8B5C5]">
                          {t('Testcase #', 'Testcase #')}{idx + 1}
                        </span>
                        <div className="flex items-center gap-3">
                          <label className="flex items-center gap-1.5 cursor-pointer text-[11px] font-semibold text-slate-600 dark:text-[#A8B5C5]">
                            <input
                              type="checkbox"
                              checked={tc.isHidden}
                              onChange={(e) => handleTestcaseChange(idx, 'isHidden', e.target.checked)}
                              className="w-3.5 h-3.5 accent-[#165B72] rounded focus:ring-[#165B72] border-[#165B72]/30 dark:border-[#3A6676] bg-white dark:bg-[#101A2A] cursor-pointer"
                            />
                            <span>{t('Test ẩn', 'Hidden Test')}</span>
                          </label>

                          {testcases.length > 1 && (
                            <button
                              type="button"
                              onClick={() => handleRemoveTestcase(idx)}
                              className="p-1 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 rounded transition-colors cursor-pointer"
                              title={t('Xóa Testcase', 'Remove Testcase')}
                            >
                              <Trash className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </div>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <div>
                          <label className="block text-[10px] font-bold text-slate-500 dark:text-[#A8B5C5] mb-1 uppercase">
                            {t('Dữ liệu đầu vào (Input)', 'Input Data')}
                          </label>
                          <textarea
                            rows={2}
                            value={tc.inputData}
                            onChange={(e) => handleTestcaseChange(idx, 'inputData', e.target.value)}
                            placeholder={t('Dữ liệu Input mẫu...', 'Sample input data...')}
                            className="w-full p-2 bg-white dark:bg-[#101A2A] border border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-900 dark:text-[#F1F5F9] rounded-lg font-mono text-xs focus:outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35"
                          />
                        </div>

                        <div>
                          <label className="block text-[10px] font-bold text-slate-500 dark:text-[#A8B5C5] mb-1 uppercase">
                            {t('Kết quả mong đợi (Output)', 'Expected Output')}
                          </label>
                          <textarea
                            rows={2}
                            value={tc.expectedOutput}
                            onChange={(e) => handleTestcaseChange(idx, 'expectedOutput', e.target.value)}
                            placeholder={t('Kết quả Output mong đợi...', 'Expected output data...')}
                            className="w-full p-2 bg-white dark:bg-[#101A2A] border border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-900 dark:text-[#F1F5F9] rounded-lg font-mono text-xs focus:outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35"
                          />
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* FOOTER NÚT THAO TÁC MODAL */}
              <div className="pt-4 border-t border-[#165B72]/20 dark:border-[#3A6676]/40 flex items-center justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setIsModalOpen(false)}
                  className="px-4 py-2 border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/15 text-slate-700 dark:text-[#D6E8EE] font-bold text-xs rounded-full transition-colors cursor-pointer"
                >
                  {t('Hủy', 'Cancel')}
                </button>
                
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-5 py-2 bg-[#165B72] hover:bg-[#15576E] dark:hover:bg-[#1B6D82] text-white font-bold text-xs rounded-full transition-colors shadow-2xs disabled:opacity-50 cursor-pointer"
                >
                  {submitting 
                    ? t('Đang lưu...', 'Saving...') 
                    : editingProblemId 
                      ? t('Lưu Thay Đổi', 'Save Changes') 
                      : t('Tạo Bài Tập', 'Create Problem')}
                </button>
              </div>

            </form>
          </div>
        </div>
      )}

      {/* MODAL XÁC NHẬN XÓA BÀI TẬP */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#0B1220]/70 backdrop-blur-sm">
          <div className="bg-white dark:bg-[#101A2A] text-slate-900 dark:text-[#F1F5F9] w-full max-w-md rounded-xl shadow-2xl border border-[#165B72]/20 dark:border-[#3A6676]/40 overflow-hidden">
            <div className="px-6 py-4 bg-rose-500/10 dark:bg-rose-500/15 border-b border-rose-500/20 dark:border-rose-500/30 flex justify-between items-center">
              <h3 className="font-bold text-sm text-rose-700 dark:text-rose-300 flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{t('Xác nhận xóa bài tập', 'Confirm Delete Problem')}</span>
              </h3>
              <button
                type="button"
                onClick={() => !deleting && setDeleteTarget(null)}
                disabled={deleting}
                className="text-slate-500 dark:text-[#A8B5C5] hover:text-rose-600 dark:hover:text-rose-400 p-1 rounded-lg transition-colors cursor-pointer disabled:opacity-50"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-6 space-y-3 text-xs">
              <p className="text-slate-600 dark:text-[#A8B5C5] leading-relaxed">
                {t('Bạn có chắc chắn muốn xóa bài tập', 'Are you sure you want to delete the problem')}{' '}
                <strong className="text-slate-900 dark:text-[#F1F5F9]">"{deleteTarget.title}"</strong>?
              </p>
              <p className="text-[11px] text-rose-600 dark:text-rose-400 font-medium">
                {t('Hành động này không thể hoàn tác.', 'This action cannot be undone.')}
              </p>

              <div className="flex justify-end gap-2 pt-3">
                <button
                  type="button"
                  onClick={() => setDeleteTarget(null)}
                  disabled={deleting}
                  className="px-4 py-2 rounded-full text-xs font-bold border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/15 text-slate-700 dark:text-[#D6E8EE] transition-colors cursor-pointer disabled:opacity-50"
                >
                  {t('Hủy', 'Cancel')}
                </button>
                <button
                  type="button"
                  onClick={confirmDeleteProblem}
                  disabled={deleting}
                  className="px-4 py-2 rounded-full bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold transition-colors shadow-2xs cursor-pointer disabled:opacity-50"
                >
                  {deleting ? t('Đang xóa...', 'Deleting...') : t('Xóa bài tập', 'Delete Problem')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default AdminProblems;
