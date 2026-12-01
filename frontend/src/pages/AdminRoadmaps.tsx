import { API_BASE_URL } from '../config/api';
import React, { useEffect, useState } from 'react';
import axios from 'axios';
import { 
  Plus, Edit3, Trash2, BookOpen, Layers, 
  ArrowUp, ArrowDown, X, Loader2, CheckCircle2, XCircle, Search,
  ChevronLeft, ChevronRight, AlertCircle
} from 'lucide-react';
import { useLanguage } from '../context/LanguageContext';

interface Problem {
  id: string;
  _id?: string;
  title: string;
  difficulty: string;
}

interface SelectedProblem {
  problemId: string;
  title: string;
  difficulty?: string;
  orderIndex: number;
}

interface Roadmap {
  id: string;
  title: string;
  description: string;
  isActive: boolean;
  problems: {
    problemId: string;
    orderIndex: number;
    problem?: Problem;
  }[];
  createdAt?: string;
}

export const AdminRoadmaps: React.FC = () => {
  const { t } = useLanguage();
  const [roadmaps, setRoadmaps] = useState<Roadmap[]>([]);
  const [availableProblems, setAvailableProblems] = useState<Problem[]>([]);
  const [loading, setLoading] = useState(true);

  // STATE TÌM KIẾM & PHÂN TRANG DANH SÁCH LỘ TRÌNH
  const [roadmapSearchQuery, setRoadmapSearchQuery] = useState<string>('');
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [itemsPerPage, setItemsPerPage] = useState<number>(6);

  // Modal State
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ id: string; title: string } | null>(null);
  const [deleting, setDeleting] = useState(false);

  // Form State
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [isActive, setIsActive] = useState(true);
  const [selectedProblems, setSelectedProblems] = useState<SelectedProblem[]>([]);
  const [selectedProblemToAdd, setSelectedProblemToAdd] = useState('');
  
  // State Tìm kiếm bài tập trong Modal
  const [problemSearchQuery, setProblemSearchQuery] = useState('');
  const [saving, setSaving] = useState(false);

  const API_BASE = API_BASE_URL;

  // Tải danh sách lộ trình & tất cả bài tập để chọn
  const fetchData = async () => {
    try {
      setLoading(true);
      const [resRoadmaps, resProblems] = await Promise.all([
        axios.get(`${API_BASE}/admin/roadmaps`),
        axios.get(`${API_BASE}/problems`),
      ]);

      setRoadmaps(resRoadmaps.data?.data || []);
      const probData = resProblems.data?.data || resProblems.data?.problems || resProblems.data || [];
      setAvailableProblems(Array.isArray(probData) ? probData : []);
    } catch (error) {
      console.error('Lỗi khi tải dữ liệu:', error);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchData();
  }, []);

  // TỰ ĐỘNG RESET VỀ TRANG 1 KHI TÌM KIẾM LỘ TRÌNH
  useEffect(() => {
    setCurrentPage(1);
  }, [roadmapSearchQuery]);

  // LỌC LỘ TRÌNH DỰA TRÊN TỪ KHÓA
  const filteredRoadmaps = roadmaps.filter((r) =>
    r.title.toLowerCase().includes(roadmapSearchQuery.toLowerCase()) ||
    (r.description && r.description.toLowerCase().includes(roadmapSearchQuery.toLowerCase()))
  );

  // TÍNH TOÁN PHÂN TRANG LỘ TRÌNH
  const totalPages = Math.ceil(filteredRoadmaps.length / itemsPerPage) || 1;
  const startIndex = (currentPage - 1) * itemsPerPage;
  const currentRoadmaps = filteredRoadmaps.slice(startIndex, startIndex + itemsPerPage);

  // Lọc bài tập trong Modal
  const filteredProblems = availableProblems.filter((p) =>
    p.title.toLowerCase().includes(problemSearchQuery.toLowerCase())
  );

  // Mở modal tạo mới
  const handleOpenCreateModal = () => {
    setEditingId(null);
    setTitle('');
    setDescription('');
    setIsActive(true);
    setSelectedProblems([]);
    setProblemSearchQuery('');
    setSelectedProblemToAdd('');
    setIsModalOpen(true);
  };

  // Mở modal chỉnh sửa
  const handleOpenEditModal = (roadmap: Roadmap) => {
    setEditingId(roadmap.id);
    setTitle(roadmap.title);
    setDescription(roadmap.description || '');
    setIsActive(roadmap.isActive);
    setProblemSearchQuery('');
    setSelectedProblemToAdd('');

    const formattedList = roadmap.problems.map((item, idx) => ({
      problemId: item.problemId,
      title: item.problem?.title || `${t('Bài tập ID:', 'Problem ID:')} ${item.problemId}`,
      difficulty: item.problem?.difficulty,
      orderIndex: item.orderIndex ?? idx + 1,
    }));

    setSelectedProblems(formattedList);
    setIsModalOpen(true);
  };

  // Thêm bài tập vào lộ trình hiện tại
  const handleAddProblem = () => {
    if (!selectedProblemToAdd) return;
    const target = availableProblems.find((p) => (p.id || p._id) === selectedProblemToAdd);
    if (!target) return;

    const targetId = target.id || target._id || '';

    if (selectedProblems.some((p) => p.problemId === targetId)) {
      alert(t('Bài tập này đã có trong lộ trình!', 'This problem is already in the roadmap!'));
      return;
    }

    const newList = [
      ...selectedProblems,
      {
        problemId: targetId,
        title: target.title,
        difficulty: target.difficulty,
        orderIndex: selectedProblems.length + 1,
      },
    ];

    setSelectedProblems(newList);
    setSelectedProblemToAdd('');
  };

  // Xóa bài tập khỏi danh sách đã chọn
  const handleRemoveProblem = (problemId: string) => {
    const filtered = selectedProblems.filter((p) => p.problemId !== problemId);
    const reordered = filtered.map((item, idx) => ({ ...item, orderIndex: idx + 1 }));
    setSelectedProblems(reordered);
  };

  // Di chuyển thứ tự bài tập (Lên/Xuống)
  const handleMoveOrder = (index: number, direction: 'UP' | 'DOWN') => {
    const newIndex = direction === 'UP' ? index - 1 : index + 1;
    if (newIndex < 0 || newIndex >= selectedProblems.length) return;

    const list = [...selectedProblems];
    const temp = list[index];
    list[index] = list[newIndex];
    list[newIndex] = temp;

    const reordered = list.map((item, idx) => ({ ...item, orderIndex: idx + 1 }));
    setSelectedProblems(reordered);
  };

  // Lưu lộ trình (Tạo mới hoặc Cập nhật)
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return alert(t('Vui lòng nhập tên lộ trình', 'Please enter roadmap title'));

    try {
      setSaving(true);
      const payload = {
        title,
        description,
        isActive,
        problems: selectedProblems.map((p, idx) => ({
          problemId: p.problemId,
          orderIndex: idx + 1,
        })),
      };

      if (editingId) {
        await axios.put(`${API_BASE}/admin/roadmaps/${editingId}`, payload);
      } else {
        await axios.post(`${API_BASE}/admin/roadmaps`, payload);
      }

      setIsModalOpen(false);
      fetchData();
    } catch (error) {
      console.error('Lỗi khi lưu lộ trình:', error);
      alert(t('Không thể lưu lộ trình. Vui lòng thử lại.', 'Unable to save roadmap. Please try again.'));
    } finally {
      setSaving(false);
    }
  };

  // Xóa lộ trình
  const handleDeleteRoadmap = (id: string, roadmapTitle: string) => {
    setDeleteTarget({ id, title: roadmapTitle });
  };

  const confirmDeleteRoadmap = async () => {
    if (!deleteTarget) return;
    try {
      setDeleting(true);
      await axios.delete(`${API_BASE}/admin/roadmaps/${deleteTarget.id}`);
      setDeleteTarget(null);
      fetchData();
    } catch (error) {
      console.error('Lỗi khi xóa lộ trình:', error);
      alert(t('Không thể xóa lộ trình', 'Unable to delete roadmap'));
    } finally {
      setDeleting(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-[400px] flex flex-col items-center justify-center text-slate-500 dark:text-[#A8B5C5] font-sans">
        <Loader2 className="w-8 h-8 text-[#165B72] dark:text-[#65B6C6] animate-spin mb-2" />
        <span className="text-xs font-medium">{t('Đang tải dữ liệu lộ trình...', 'Loading roadmap data...')}</span>
      </div>
    );
  }

  return (
    <div className="w-full bg-[#F5F9FA] dark:bg-[#0B1220] text-slate-900 dark:text-[#F1F5F9] min-h-screen p-4 sm:p-6 space-y-6 transition-colors duration-200 font-sans">
      {/* HEADER PAGE */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-xl font-extrabold tracking-tight text-slate-900 dark:text-[#F1F5F9] flex items-center gap-2">
            <BookOpen className="w-5 h-5 text-[#165B72] dark:text-[#65B6C6]" />
            <span>{t('Quản Lý Lộ Trình Học Tập', 'Roadmap Management')} ({roadmaps.length})</span>
          </h1>
          <p className="text-xs text-slate-500 dark:text-[#A8B5C5] mt-0.5">
            {t('Tạo và sắp xếp thứ tự bài tập theo từng lộ trình chuẩn hóa cho sinh viên', 'Create and order problems for standardized student learning paths')}
          </p>
        </div>

        <button
          onClick={handleOpenCreateModal}
          className="flex items-center justify-center gap-2 px-4 py-2 bg-[#165B72] hover:bg-[#15576E] dark:hover:bg-[#1B6D82] text-white rounded-full text-xs font-bold shadow-2xs transition-colors shrink-0 cursor-pointer"
        >
          <Plus className="w-4 h-4" />
          <span>{t('Tạo Lộ Trình Mới', 'Create New Roadmap')}</span>
        </button>
      </div>

      {/* THANH TÌM KIẾM VÀ BỘ LỌC LỘ TRÌNH */}
      <div className="bg-white dark:bg-[#101A2A] p-4 rounded-xl border border-[#165B72]/20 dark:border-[#3A6676]/40 shadow-2xs flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-4 transition-colors">
        <div className="relative flex-1 max-w-md">
          <Search className="w-4 h-4 text-[#165B72] dark:text-[#8BB8C6] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            placeholder={t('Tìm kiếm lộ trình theo tên hoặc mô tả...', 'Search roadmaps by title or description...')}
            value={roadmapSearchQuery}
            onChange={(e) => setRoadmapSearchQuery(e.target.value)}
            className="w-full bg-[#F5F9FA] dark:bg-[#0B1220] border border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-900 dark:text-[#F1F5F9] placeholder-slate-400 dark:placeholder-[#7C8DA3] rounded-full pl-9 pr-8 py-2 text-xs outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 transition-colors"
          />
          {roadmapSearchQuery && (
            <button
              onClick={() => setRoadmapSearchQuery('')}
              className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-[#165B72] dark:hover:text-[#65B6C6] transition-colors cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>

        <div className="text-xs font-bold text-slate-500 dark:text-[#A8B5C5] self-end sm:self-center">
          {t('Tổng cộng:', 'Total:')} <span className="text-[#165B72] dark:text-[#65B6C6]">{filteredRoadmaps.length}</span> {t('lộ trình', 'roadmaps')}
        </div>
      </div>

      {/* DANH SÁCH LỘ TRÌNH */}
      {currentRoadmaps.length > 0 ? (
        <>
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {currentRoadmaps.map((roadmap) => (
              <div
                key={roadmap.id}
                className="bg-white dark:bg-[#101A2A] rounded-2xl border border-[#165B72]/20 dark:border-[#3A6676]/40 shadow-2xs hover:shadow-md hover:border-[#165B72]/50 dark:hover:border-[#65B6C6] transition-all p-5 flex flex-col justify-between group"
              >
                <div className="space-y-3">
                  <div className="flex justify-between items-start gap-2">
                    <span
                      className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[10px] font-bold border ${
                        roadmap.isActive
                          ? 'border-emerald-500/30 dark:border-emerald-400/40 bg-emerald-500/15 dark:bg-emerald-400/15 text-[#219675] dark:text-[#55C39A]'
                          : 'bg-[#165B72]/10 dark:bg-[#165B72]/20 text-slate-500 dark:text-[#A8B5C5] border-[#165B72]/20 dark:border-[#3A6676]/40'
                      }`}
                    >
                      {roadmap.isActive ? <CheckCircle2 className="w-3 h-3" /> : <XCircle className="w-3 h-3" />}
                      <span>{roadmap.isActive ? t('Đang hiển thị', 'Visible') : t('Đã ẩn', 'Hidden')}</span>
                    </span>

                    <span className="inline-flex items-center gap-1 text-[11px] font-bold text-[#165B72] dark:text-[#D6E8EE] bg-[#165B72]/5 dark:bg-[#165B72]/12 px-2.5 py-0.5 rounded-full border border-[#165B72]/20 dark:border-[#3A6676]/40">
                      <Layers className="w-3 h-3 text-[#165B72] dark:text-[#65B6C6]" />
                      <span>{roadmap.problems?.length || 0} {t('Bài tập', 'Problems')}</span>
                    </span>
                  </div>

                  <div>
                    <h3 className="font-extrabold text-slate-900 dark:text-[#F1F5F9] text-base group-hover:text-[#165B72] dark:group-hover:text-[#65B6C6] transition-colors">{roadmap.title}</h3>
                    <p className="text-xs text-slate-500 dark:text-[#A8B5C5] line-clamp-2 mt-1 leading-relaxed">
                      {roadmap.description || t('Chưa có mô tả.', 'No description available.')}
                    </p>
                  </div>
                </div>

                <div className="pt-4 border-t border-[#165B72]/15 dark:border-[#3A6676]/30 flex items-center justify-end gap-1 mt-4">
                  <button
                    onClick={() => handleOpenEditModal(roadmap)}
                    className="p-1.5 text-slate-500 dark:text-[#A8B5C5] hover:text-[#165B72] dark:hover:text-[#65B6C6] hover:bg-[#165B72]/10 dark:hover:bg-[#165B72]/20 rounded-lg transition-colors cursor-pointer"
                    title={t('Chỉnh sửa lộ trình', 'Edit roadmap')}
                  >
                    <Edit3 className="w-4 h-4" />
                  </button>
                  <button
                    onClick={() => handleDeleteRoadmap(roadmap.id, roadmap.title)}
                    className="p-1.5 text-slate-500 dark:text-[#A8B5C5] hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-500/10 dark:hover:bg-rose-400/10 rounded-lg transition-colors cursor-pointer"
                    title={t('Xóa lộ trình', 'Delete roadmap')}
                  >
                    <Trash2 className="w-4 h-4" />
                  </button>
                </div>
              </div>
            ))}
          </div>

          {/* BỘ PHÂN TRANG (PAGINATION) */}
          <div className="bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] dark:from-[#102B2E] dark:to-[#122536] rounded-full border border-[#165B72]/20 dark:border-[#3A6676]/40 p-4 flex flex-col sm:flex-row items-center justify-between gap-4 text-xs text-slate-600 dark:text-[#A8B5C5] shadow-2xs transition-colors">
            <div className="flex items-center gap-2">
              <span>{t('Hiển thị', 'Show')}</span>
              <select
                value={itemsPerPage}
                onChange={(e) => {
                  setItemsPerPage(Number(e.target.value));
                  setCurrentPage(1);
                }}
                className="bg-white dark:bg-[#101A2A] border border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-800 dark:text-[#F1F5F9] rounded-full px-3 py-1 text-xs font-semibold outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 cursor-pointer"
              >
                <option value={6}>6</option>
                <option value={12}>12</option>
                <option value={24}>24</option>
              </select>
              <span>{t('lộ trình/trang', 'roadmaps/page')}</span>
            </div>

            <div className="flex items-center gap-1">
              <button
                onClick={() => setCurrentPage((prev) => Math.max(prev - 1, 1))}
                disabled={currentPage === 1}
                className="p-1.5 rounded-full border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] text-[#165B72] dark:text-[#D6E8EE] disabled:opacity-40 disabled:cursor-not-allowed hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/15 transition-colors cursor-pointer"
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
                        className={`px-3 py-1 rounded-full font-bold border transition-colors cursor-pointer ${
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
                className="p-1.5 rounded-full border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] text-[#165B72] dark:text-[#D6E8EE] disabled:opacity-40 disabled:cursor-not-allowed hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/15 transition-colors cursor-pointer"
                title={t('Trang kế tiếp', 'Next page')}
              >
                <ChevronRight className="w-4 h-4" />
              </button>
            </div>
          </div>
        </>
      ) : (
        <div className="bg-white dark:bg-[#101A2A] rounded-2xl border border-[#165B72]/20 dark:border-[#3A6676]/40 p-12 text-center space-y-3 transition-colors">
          <BookOpen className="w-10 h-10 text-[#165B72]/35 dark:text-[#65B6C6]/50 mx-auto" />
          <h3 className="text-sm font-bold text-slate-700 dark:text-[#D6E0E8]">{t('Không tìm thấy lộ trình nào', 'No roadmaps found')}</h3>
          <p className="text-xs text-slate-400 dark:text-[#7C8DA3]">{t('Thử thay đổi từ khóa tìm kiếm hoặc tạo thêm lộ trình mới.', 'Try changing the search keyword or create a new roadmap.')}</p>
        </div>
      )}

      {/* MODAL CREATION / EDITING */}
      {isModalOpen && (
        <div className="fixed inset-0 z-50 bg-[#0B1220]/70 backdrop-blur-sm flex items-center justify-center p-4 transition-all">
          <div className="bg-white dark:bg-[#101A2A] text-slate-900 dark:text-[#F1F5F9] w-full max-w-2xl rounded-xl shadow-2xl flex flex-col max-h-[90vh] overflow-hidden border border-[#165B72]/20 dark:border-[#3A6676]/40">
            
            {/* Header Modal */}
            <div className="px-6 py-4 border-b border-[#165B72]/20 dark:border-[#3A6676]/40 flex justify-between items-center bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] dark:from-[#102B2E] dark:to-[#122536]">
              <h3 className="font-bold text-slate-900 dark:text-[#F1F5F9] text-sm flex items-center gap-2">
                <Layers className="w-4 h-4 text-[#165B72] dark:text-[#65B6C6]" />
                <span>{editingId ? t('Cập Nhật Lộ Trình', 'Update Roadmap') : t('Tạo Lộ Trình Mới', 'Create New Roadmap')}</span>
              </h3>
              <button 
                onClick={() => setIsModalOpen(false)} 
                className="text-slate-500 dark:text-[#A8B5C5] hover:text-[#165B72] dark:hover:text-[#65B6C6] p-1 rounded-lg transition-colors cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {/* Body Form */}
            <form id="roadmapForm" onSubmit={handleSubmit} className="p-6 space-y-4 overflow-y-auto flex-1 text-xs">
              <div>
                <label className="block font-bold text-slate-800 dark:text-[#F1F5F9] mb-1">{t('Tên Lộ Trình *', 'Roadmap Title *')}</label>
                <input
                  type="text"
                  required
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder={t('Ví dụ: Lập trình C++ từ Cơ bản đến Nâng cao', 'E.g., C++ Programming from Basic to Advanced')}
                  className="w-full px-3 py-2 bg-[#F5F9FA] dark:bg-[#0B1220] border border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-900 dark:text-[#F1F5F9] rounded-xl outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 font-medium"
                />
              </div>

              <div>
                <label className="block font-bold text-slate-800 dark:text-[#F1F5F9] mb-1">{t('Mô Tả', 'Description')}</label>
                <textarea
                  rows={3}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder={t('Mô tả ngắn gọn về định hướng của lộ trình...', 'Short description about roadmap orientation...')}
                  className="w-full px-3 py-2 bg-[#F5F9FA] dark:bg-[#0B1220] border border-[#165B72]/20 dark:border-[#3A6676]/40 text-slate-900 dark:text-[#F1F5F9] rounded-xl outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35"
                />
              </div>

              <div className="flex items-center gap-2 pt-1">
                <input
                  type="checkbox"
                  id="isActiveToggle"
                  checked={isActive}
                  onChange={(e) => setIsActive(e.target.checked)}
                  className="w-4 h-4 accent-[#165B72] rounded focus:ring-[#165B72] border-[#165B72]/30 dark:border-[#3A6676] bg-[#F5F9FA] dark:bg-[#0B1220] cursor-pointer"
                />
                <label htmlFor="isActiveToggle" className="font-bold text-slate-800 dark:text-[#F1F5F9] cursor-pointer">
                  {t('Kích hoạt hiển thị cho sinh viên', 'Activate visibility for students')}
                </label>
              </div>

              {/* THÊM BÀI TẬP VÀO LỘ TRÌNH (KÈM KHU VỰC TÌM KIẾM) */}
              <div className="pt-4 border-t border-[#165B72]/20 dark:border-[#3A6676]/40 space-y-3">
                <label className="block font-bold text-slate-800 dark:text-[#F1F5F9]">{t('Danh Sách Bài Tập Theo Thứ Tự', 'Ordered Problem List')}</label>

                {/* KHU VỰC TÌM KIẾM VÀ CHỌN BÀI TẬP */}
                <div className="space-y-2 bg-[#F5F9FA] dark:bg-[#0B1220] p-3 rounded-xl border border-[#165B72]/20 dark:border-[#3A6676]/40">
                  {/* Thanh tìm kiếm bài tập */}
                  <div className="relative">
                    <Search className="w-3.5 h-3.5 text-[#165B72] dark:text-[#8BB8C6] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      type="text"
                      placeholder={t('Tìm kiếm tên bài tập để thêm nhanh...', 'Search problem title to add quickly...')}
                      value={problemSearchQuery}
                      onChange={(e) => setProblemSearchQuery(e.target.value)}
                      className="w-full pl-8 pr-8 py-1.5 border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-full outline-none text-xs bg-white dark:bg-[#101A2A] text-slate-900 dark:text-[#F1F5F9] focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35"
                    />
                    {problemSearchQuery && (
                      <button
                        type="button"
                        onClick={() => setProblemSearchQuery('')}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-[#165B72] dark:hover:text-[#65B6C6] cursor-pointer"
                      >
                        <X className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>

                  {/* Dropdown danh sách bài tập đã được lọc */}
                  <div className="flex gap-2">
                    <select
                      value={selectedProblemToAdd}
                      onChange={(e) => setSelectedProblemToAdd(e.target.value)}
                      className="flex-1 px-3 py-2 border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-full outline-none text-xs bg-white dark:bg-[#101A2A] text-slate-800 dark:text-[#F1F5F9] focus:ring-2 focus:ring-[#165B72]/30 dark:focus:ring-[#65B6C6]/35 cursor-pointer"
                    >
                      <option value="">
                        -- {t('Chọn bài tập', 'Select problem')} ({filteredProblems.length} {t('kết quả', 'results')}) --
                      </option>
                      {filteredProblems.map((p) => {
                        const problemId = p.id || p._id || '';
                        const isAlreadyAdded = selectedProblems.some((sp) => sp.problemId === problemId);

                        return (
                          <option key={problemId} value={problemId} disabled={isAlreadyAdded}>
                            {p.title} ({p.difficulty || 'MEDIUM'}) {isAlreadyAdded ? `✓ ${t('Đã chọn', 'Selected')}` : ''}
                          </option>
                        );
                      })}
                    </select>

                    <button
                      type="button"
                      onClick={handleAddProblem}
                      disabled={!selectedProblemToAdd}
                      className="px-4 py-2 bg-[#165B72] hover:bg-[#15576E] dark:hover:bg-[#1B6D82] disabled:opacity-40 text-white rounded-full font-bold transition-colors flex items-center gap-1 shrink-0 cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      <span>{t('Thêm', 'Add')}</span>
                    </button>
                  </div>
                </div>

                {/* DANH SÁCH BÀI TẬP ĐÃ CHỌN + SẮP XẾP */}
                <div className="space-y-2 max-h-48 overflow-y-auto pr-1">
                  {selectedProblems.length > 0 ? (
                    selectedProblems.map((prob, idx) => (
                      <div
                        key={prob.problemId}
                        className="flex items-center justify-between p-2.5 bg-[#F5F9FA] dark:bg-[#0B1220] border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-xl"
                      >
                        <div className="flex items-center gap-3">
                          <span className="w-5 h-5 rounded-full bg-[#165B72]/10 dark:bg-[#165B72]/20 border border-[#165B72]/20 dark:border-[#3A6676]/40 text-[#165B72] dark:text-[#D6E8EE] text-[10px] font-bold flex items-center justify-center">
                            {idx + 1}
                          </span>
                          <span className="font-bold text-slate-900 dark:text-[#F1F5F9]">{prob.title}</span>
                        </div>

                        <div className="flex items-center gap-1">
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => handleMoveOrder(idx, 'UP')}
                            className="p-1 text-[#165B72] dark:text-[#65B6C6] hover:bg-[#165B72]/10 dark:hover:bg-[#165B72]/20 rounded disabled:opacity-30 cursor-pointer"
                            title={t('Di chuyển lên', 'Move up')}
                          >
                            <ArrowUp className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === selectedProblems.length - 1}
                            onClick={() => handleMoveOrder(idx, 'DOWN')}
                            className="p-1 text-[#165B72] dark:text-[#65B6C6] hover:bg-[#165B72]/10 dark:hover:bg-[#165B72]/20 rounded disabled:opacity-30 cursor-pointer"
                            title={t('Di chuyển xuống', 'Move down')}
                          >
                            <ArrowDown className="w-3.5 h-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => handleRemoveProblem(prob.problemId)}
                            className="p-1 text-rose-500 hover:bg-rose-500/10 dark:hover:bg-rose-400/10 rounded cursor-pointer"
                            title={t('Bỏ khỏi lộ trình', 'Remove from roadmap')}
                          >
                            <X className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    ))
                  ) : (
                    <p className="text-center py-4 text-slate-400 dark:text-[#7C8DA3] italic">{t('Chưa chọn bài tập nào cho lộ trình này.', 'No problems selected for this roadmap yet.')}</p>
                  )}
                </div>
              </div>
            </form>

            {/* Footer Modal */}
            <div className="px-6 py-3.5 border-t border-[#165B72]/20 dark:border-[#3A6676]/40 bg-[#F5F9FA] dark:bg-[#0B1220] flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setIsModalOpen(false)}
                className="px-4 py-2 border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/15 text-slate-700 dark:text-[#D6E8EE] rounded-full font-bold text-xs transition-colors cursor-pointer"
              >
                {t('Hủy bỏ', 'Cancel')}
              </button>
              <button
                type="submit"
                form="roadmapForm"
                disabled={saving}
                className="px-5 py-2 bg-[#165B72] hover:bg-[#15576E] dark:hover:bg-[#1B6D82] text-white rounded-full font-bold text-xs flex items-center gap-2 shadow-2xs transition-colors disabled:opacity-50 cursor-pointer"
              >
                {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                <span>{editingId ? t('Cập Nhật', 'Update') : t('Lưu Lộ Trình', 'Save Roadmap')}</span>
              </button>
            </div>

          </div>
        </div>
      )}

      {/* MODAL XÁC NHẬN XÓA LỘ TRÌNH */}
      {deleteTarget && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-[#0B1220]/70 backdrop-blur-sm">
          <div className="bg-white dark:bg-[#101A2A] text-slate-900 dark:text-[#F1F5F9] w-full max-w-md rounded-xl shadow-2xl border border-[#165B72]/20 dark:border-[#3A6676]/40 overflow-hidden">
            <div className="px-6 py-4 bg-rose-500/10 dark:bg-rose-500/15 border-b border-rose-500/20 dark:border-rose-500/30 flex justify-between items-center">
              <h3 className="font-bold text-sm text-rose-700 dark:text-rose-300 flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{t('Xác nhận xóa lộ trình', 'Confirm Delete Roadmap')}</span>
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
                {t('Bạn có chắc chắn muốn xóa lộ trình', 'Are you sure you want to delete the roadmap')}{' '}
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
                  onClick={confirmDeleteRoadmap}
                  disabled={deleting}
                  className="px-4 py-2 rounded-full bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold transition-colors shadow-2xs cursor-pointer disabled:opacity-50"
                >
                  {deleting ? t('Đang xóa...', 'Deleting...') : t('Xóa lộ trình', 'Delete Roadmap')}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export default AdminRoadmaps;
