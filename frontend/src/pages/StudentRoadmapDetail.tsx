import React, { useEffect, useState } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import api from '../services/api';
import { useLanguage } from '../context/LanguageContext';
import ProblemDetailModal from '../components/ProblemStudentDetail';

interface Problem {
  id: string;
  _id?: string;
  title: string;
  slug: string;
  orderIndex: number;
  isSolved?: boolean;
}

import {
  ArrowLeft,
  RotateCw,
  CheckCircle2,
  LockKeyhole,
  LockKeyholeOpen,
} from 'lucide-react';

interface RoadmapDetail {
  id: string;
  title: string;
  description: string;
  problems: Problem[];
}

export const StudentRoadmapDetail: React.FC = () => {
  const { t } = useLanguage() as any;
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const [roadmap, setRoadmap] = useState<RoadmapDetail | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const [selectedSlug, setSelectedSlug] = useState<string | null>(null);
  const [isDetailModalOpen, setIsDetailModalOpen] = useState(false);

  useEffect(() => {
    const fetchRoadmapDetail = async () => {
      if (!id) return;
      try {
        setLoading(true);
        setError(null);

        const res = await api.get(`/roadmaps/${id}`);
        const data = res.data?.data || res.data;

        setRoadmap(data);
      } catch (err: any) {
        console.error('Lỗi khi tải chi tiết lộ trình:', err);
        setError(
          t(
            'Không thể tải lộ trình học tập này hoặc bạn chưa đăng nhập.',
            'Unable to load this learning roadmap or you are not logged in.'
          )
        );
      } finally {
        setLoading(false);
      }
    };

    fetchRoadmapDetail();
  }, [id]);

  if (loading) {
    return (
      <div className="py-20 flex flex-col items-center justify-center text-slate-500 dark:text-[#A8B5C5] space-y-3 font-sans">
        <span aria-hidden="true" className="w-8 h-8 rounded-full border-2 border-[#165B72]/20 border-t-[#165B72] dark:border-[#3A6676]/40 dark:border-t-[#65B6C6] animate-spin" />
        <span className="text-xs font-medium">
          {t('Đang tải dữ liệu lộ trình...', 'Loading roadmap data...')}
        </span>
      </div>
    );
  }

  if (error || !roadmap) {
    return (
      <div className="max-w-xl mx-auto my-12 p-6 bg-white dark:bg-[#101A2A] border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-3xl text-center space-y-4 font-sans">
        <p role="alert" className="text-sm font-bold text-slate-800 dark:text-[#F1F5F9]">
          {error || t('Không tìm thấy dữ liệu lộ trình.', 'Roadmap data not found.')}
        </p>
        <button
          onClick={() => navigate('/roadmaps')}
          className="inline-flex items-center justify-center gap-2 px-5 py-2 bg-[#165B72] hover:bg-[#15576E] dark:hover:bg-[#1B6D82] text-white rounded-full text-xs font-bold transition-colors"
        >
          <span>{t('Quay lại danh sách lộ trình', 'Back to roadmap list')}</span>
        </button>
      </div>
    );
  }

  // TÍNH TOÁN TIẾN ĐỘ VÀ TRẠNG THÁI KHÓA/MỞ KHÓA TUẦN TỰ
  const problemsList = (roadmap.problems || []).sort((a, b) => a.orderIndex - b.orderIndex);
  
  let previousCompleted = true; // Bài đầu tiên luôn được mở khóa
  const processedProblems = problemsList.map((problem, index) => {
    const isSolved = Boolean(problem.isSolved);
    // Bài hiện tại unlocked nếu là bài đầu tiên HOẶC bài trước đó đã hoàn thành
    const isUnlocked = index === 0 || previousCompleted;
    previousCompleted = isSolved;

    return {
      ...problem,
      isSolved,
      isUnlocked,
    };
  });

  const completedCount = processedProblems.filter((p) => p.isSolved).length;
  const totalCount = processedProblems.length;
  const progressPercent = totalCount > 0 ? Math.round((completedCount / totalCount) * 100) : 0;

  return (
    <div className="w-full min-h-screen bg-[#F5F9FA] dark:bg-[#0B1220] transition-colors duration-200">
      <div className="max-w-5xl mx-auto px-4 sm:px-6 py-8 space-y-8 font-sans text-slate-900 dark:text-[#F1F5F9]">
      {/* NÚT BACK */}
      <Link
        to="/roadmaps"
        className="inline-flex items-center px-4 py-2 rounded-full border border-[#165B72]/20 dark:border-[#3A6676]/40 text-xs font-bold text-[#165B72] dark:text-[#D6E8EE] hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/15 transition-colors"
      >

        <ArrowLeft className="w-3.5 h-3.5 shrink-0" />
        <span>{t('Quay lại danh sách Lộ trình', 'Back to Roadmap List')}</span>
      </Link>

      {/* HEADER & THANH TIẾN ĐỘ (PROGRESS CARD) */}
      <div className="bg-white dark:bg-[#101A2A] rounded-3xl border border-[#165B72]/20 dark:border-[#3A6676]/40 p-6 sm:p-8 shadow-2xs space-y-6 transition-colors">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
          <div className="space-y-2 max-w-2xl">
            <span className="inline-flex items-center px-3 py-1 bg-[#165B72]/5 dark:bg-[#165B72]/12 text-[#165B72] dark:text-[#D6E8EE] rounded-full text-xs font-bold border border-[#165B72]/20 dark:border-[#3A6676]/40">
              {t('Lộ trình đang thực hiện', 'In-progress Roadmap')}
            </span>
            <h1 className="text-2xl font-black text-slate-900 dark:text-[#F1F5F9]">{roadmap.title}</h1>
            <p className="text-xs sm:text-sm text-slate-500 dark:text-[#A8B5C5] leading-relaxed">
              {roadmap.description || t('Chưa có thông tin mô tả chi tiết cho lộ trình này.', 'No detailed description available for this roadmap.')}
            </p>
          </div>

          {/* KHU VỰC TIẾN ĐỘ HỌC TẬP */}
          <div className="bg-[#F5F9FA] dark:bg-[#080E19] p-4 rounded-2xl border border-[#165B72]/20 dark:border-[#3A6676]/40 shrink-0 min-w-[220px] text-center space-y-2.5">
            <div className="flex items-center justify-between text-xs font-bold text-slate-800 dark:text-[#F1F5F9]">
              <span>{t('Tiến độ', 'Progress')}</span>
              <span className="text-slate-600 dark:text-[#A8B5C5]">
                {completedCount} / {totalCount} {t('Bài', 'Problems')}
              </span>
            </div>

            {/* Thanh Progress */}
            <div className="w-full bg-[#165B72]/10 dark:bg-[#3A6676]/35 h-2.5 rounded-full overflow-hidden">
              <div
                className="bg-[#219675] dark:bg-[#55C39A] h-full rounded-full transition-all duration-500"
                style={{ width: `${progressPercent}%` }}
              />
            </div>
            <p className="text-[11px] font-bold text-slate-500 dark:text-[#A8B5C5] text-right">
              {progressPercent}% {t('Hoàn thành', 'Completed')}
            </p>
          </div>
        </div>
      </div>

      {/* DANH SÁCH BÀI TẬP (TIMELINE STEPS) */}
      <div className="space-y-4">
        <h2 className="text-base font-bold text-slate-900 dark:text-[#F1F5F9]">
          {t('Danh Sách Thử Thách Mở Khóa Tuần Tự', 'Sequential Unlock Challenges')}
        </h2>

        <div className="space-y-3">
          {processedProblems.map((prob, idx) => {
            const problemSlug = prob.slug || prob.id || prob._id || '';
            const openProblemDetails = () => {
              if (!prob.isUnlocked || !problemSlug) return;
              setSelectedSlug(problemSlug);
              setIsDetailModalOpen(true);
            };

            return (
              <div
                key={prob.id || prob._id || idx}
                role={prob.isUnlocked ? 'button' : undefined}
                tabIndex={prob.isUnlocked ? 0 : undefined}
                aria-label={prob.isUnlocked ? t(`Mở chi tiết bài ${prob.title}`, `Open details for ${prob.title}`) : t(`Bài ${prob.title} đang bị khóa`, `${prob.title} is locked`)}
                onClick={prob.isUnlocked ? openProblemDetails : undefined}
                onKeyDown={prob.isUnlocked ? (event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    openProblemDetails();
                  }
                } : undefined}
                className={`rounded-3xl border transition-all p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 outline-none focus-visible:ring-2 focus-visible:ring-[#165B72] dark:focus-visible:ring-[#65B6C6] ${
                  prob.isSolved || prob.isUnlocked
                    ? 'bg-white dark:bg-[#101A2A] border-[#165B72]/20 dark:border-[#3A6676]/40 cursor-pointer hover:border-[#165B72]/50 dark:hover:border-[#65B6C6] hover:shadow-md'
                    : 'bg-[#F5F9FA] dark:bg-[#080E19] border-[#165B72]/10 dark:border-[#3A6676]/25 opacity-60'
                }`}
              >
                {/* THÔNG TIN BÀI TẬP */}
                <div className="flex items-start gap-4 min-w-0">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-xs font-bold text-slate-500 dark:text-[#A8B5C5]">
                        {t('Bài', 'Problem')} {idx + 1}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 min-w-0">
                      {prob.isSolved && (
                        <CheckCircle2
                          aria-label={t('Đã giải', 'Solved')}
                          className="w-5 h-5 shrink-0 text-[#219675] dark:text-[#55C39A]"
                        />
                      )}
                      <h3 className="font-extrabold text-slate-900 dark:text-[#F1F5F9] text-sm sm:text-base break-words">{prob.title}</h3>
                    </div>
                  </div>
                </div>

                <div className="shrink-0 flex items-center justify-end">
                  {prob.isSolved ? (
                    <RotateCw aria-hidden="true" className="w-5 h-5 text-[#165B72] dark:text-[#65B6C6]" />
                  ) : prob.isUnlocked ? (
                    <LockKeyholeOpen aria-hidden="true" className="w-5 h-5 text-[#165B72] dark:text-[#65B6C6]" />
                  ) : (
                    <LockKeyhole aria-label={t('Bài tập đang bị khóa', 'Problem is locked')} className="w-5 h-5 text-slate-500 dark:text-[#7C8DA3]" />
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
      <ProblemDetailModal
        isOpen={isDetailModalOpen}
        slug={selectedSlug}
        onClose={() => setIsDetailModalOpen(false)}
        roadmapId={roadmap.id}
      />
      </div>
    </div>
  );
};

export default StudentRoadmapDetail;
