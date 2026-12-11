import React from 'react';
import { Link } from 'react-router-dom';
import {
  Code2,
  Rocket,
  Map,
  Terminal,
  ArrowRight,
  Compass,
  Zap,
  Layers,
  BookOpen,
  Flame,
  HelpCircle,
  Check,
  Mail,
  MessageCircle,
} from 'lucide-react';
import { useLanguage } from '../context/LanguageContext';
import codeShowcase from '../assets/images.jpeg';

export const StudentHome: React.FC = () => {
  const { t } = useLanguage() as any;
  const stats = [
    { label: t('Ngân hàng bài tập', 'Problem Bank'), value: '500+', description: t('Phân loại từ cơ bản đến nâng cao', 'Categorized from basic to advanced'), icon: Code2, iconColor: 'text-[#165B72] dark:text-[#65B6C6]' },
    { label: t('Lộ trình đào tạo', 'Training Roadmaps'), value: '12+', description: t('Thiết kế theo chuẩn kỹ sư phần mềm', 'Designed to software engineer standards'), icon: Layers, iconColor: 'text-[#165B72] dark:text-[#65B6C6]' },
    { label: t('Trình biên dịch', 'Compilers'), value: 'C++, Python, Java', description: t('Hỗ trợ các ngôn ngữ phổ biến', 'Supports popular programming languages'), icon: Terminal, iconColor: 'text-[#E5A93B] dark:text-[#F0BE56]' },
    { label: t('Thời gian phản hồi', 'Response Time'), value: '< 1.0s', description: t('Chấm tự động tức thì', 'Instant automated evaluation'), icon: Zap, iconColor: 'text-[#219675] dark:text-[#55C39A]' },
  ];

  const renderStats = (isDuplicate = false) => stats.map(({ label, value, description, icon: Icon, iconColor }, index) => (
    <article
      key={`${label}-${isDuplicate ? 'duplicate' : 'original'}`}
      role="group"
      aria-roledescription="slide"
      aria-label={t(`Thẻ ${index + 1} trên ${stats.length}`, `Slide ${index + 1} of ${stats.length}`)}
      className="flex-none w-[min(82vw,360px)] lg:w-[400px] bg-white dark:bg-[#101A2A] border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-xl p-5 space-y-2 hover:border-[#165B72]/50 transition-colors"
    >
      <div className="flex items-center justify-between text-slate-500 dark:text-[#A8B5C5]">
        <span className="text-xs font-bold uppercase tracking-wider">{label}</span>
        <Icon aria-hidden="true" className={`w-4 h-4 ${iconColor}`} />
      </div>
      <div className="text-2xl font-extrabold text-slate-900 dark:text-[#F1F5F9]">{value}</div>
      <p className="text-[11px] text-slate-500 dark:text-[#A8B5C5]">{description}</p>
    </article>
  ));

  return (
    <div className="w-full bg-[#F5F9FA] dark:bg-[#0B1220] text-slate-900 dark:text-[#F1F5F9] min-h-screen p-6 space-y-8 transition-colors duration-200 font-sans">

      {/* 1. HERO SECTION */}
      <section className="bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] dark:from-[#102B2E] dark:to-[#122536] border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-xl p-8 sm:p-12 shadow-2xs transition-colors">
        <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.15fr)_minmax(280px,0.85fr)] items-center gap-8 lg:gap-10">
          <div className="min-w-0 space-y-6">
            <div className="inline-flex items-center gap-2 px-3 py-1 border border-[#165B72]/35 dark:border-[#3A6676]/50 rounded-full bg-white/45 dark:bg-[#165B72]/15 text-[#165B72] dark:text-[#D6E8EE] text-xs font-bold">
              <span>{t('Hệ thống Chấm bài & Lộ trình Học tập Tự động', 'Automated Grading & Learning Roadmap System')}</span>
            </div>

            <div className="max-w-3xl space-y-4">
              <h1 className="text-3xl sm:text-5xl font-extrabold text-slate-900 dark:text-[#F1F5F9] tracking-tight leading-tight">
                {t('Nâng Cao Kỹ Năng Lập Trình Với ', 'Enhance Programming Skills With ')}
                <span className="text-[#165B72] dark:text-[#65B6C6]">Online Judge</span>
              </h1>
              <p className="text-sm sm:text-base text-slate-500 dark:text-[#A8B5C5] leading-relaxed font-normal">
                {t(
                  'Nền tảng thực hành thuật toán chuyên nghiệp. Biên dịch và thực thi code trực tuyến, nhận kết quả kiểm thử tức thì và chinh phục các thử thách lập trình cùng cộng đồng sinh viên.',
                  'Professional algorithm practice platform. Compile and execute code online, receive instant test results, and conquer programming challenges with student community.'
                )}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-3 pt-2">
              <Link
                to="/problems"
                className="px-5 py-2.5 bg-[#165B72] dark:bg-[#165B72] dark:text-white hover:bg-[#15576E] dark:hover:bg-[#1B6D82] text-slate-50 font-bold text-xs sm:text-sm rounded-full transition-colors flex items-center gap-2 shadow-2xs"
              >
                <span>{t('Bắt Đầu Làm Bài Ngay', 'Start Practice Now')}</span>
              </Link>

              <Link
                to="/roadmaps"
                className="px-5 py-2.5 bg-white/45 dark:bg-[#165B72]/10 border border-[#165B72]/20 dark:border-[#3A6676]/50 hover:border-[#165B72]/50 dark:hover:border-[#65B6C6] hover:text-[#165B72] dark:hover:text-[#E5F0F3] text-[#165B72] dark:text-[#D6E8EE] font-bold text-xs sm:text-sm rounded-full transition-colors flex items-center gap-2"
              >
                <span>{t('Xem Lộ Trình Học Tập', 'View Learning Roadmaps')}</span>
              </Link>
            </div>
          </div>

          <figure className="w-full min-w-0">
            <img
              src={codeShowcase}
              alt={t('Minh họa mã nguồn lập trình', 'Programming code illustration')}
              className="w-full aspect-[800/420] object-cover rounded-2xl border border-[#165B72]/20 dark:border-[#3A6676]/40 shadow-lg"
              loading="lazy"
            />
          </figure>
        </div>
      </section>

      {/* 2. THỐNG KÊ TỔNG QUAN NỀN TẢNG */}
      <section aria-label={t('Thống kê tổng quan nền tảng', 'Platform overview statistics')} className="space-y-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-sm font-bold text-slate-900 dark:text-[#F1F5F9]">{t('Tổng quan nền tảng', 'Platform overview')}</h2>
        </div>

        <div
          role="region"
          aria-roledescription="carousel"
          aria-label={t('Các chỉ số nền tảng', 'Platform metrics')}
          tabIndex={0}
          className="stats-marquee overflow-hidden rounded-xl focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#165B72]"
          style={{
            WebkitMaskImage: 'linear-gradient(to right, transparent, black 6%, black 94%, transparent)',
            maskImage: 'linear-gradient(to right, transparent, black 6%, black 94%, transparent)',
          }}
        >
          <div className="stats-marquee-track flex w-max">
            <div className="stats-marquee-group flex w-max shrink-0 gap-4 pr-4">{renderStats()}</div>
            <div className="stats-marquee-group flex w-max shrink-0 gap-4 pr-4" aria-hidden="true">{renderStats(true)}</div>
          </div>
        </div>
      </section>

      {/* 3. HIGHLIGHT: BẮT ĐẦU THEO LỘ TRÌNH */}
      <section className="bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] dark:from-[#102B2E] dark:to-[#122536] border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-xl p-6 sm:p-8 flex flex-col md:flex-row items-start md:items-center justify-between gap-6 shadow-2xs transition-colors">
        <div className="space-y-2 max-w-2xl">
          <div className="inline-flex items-center gap-1.5 px-2.5 py-0.5 border border-amber-500/35 dark:border-amber-400/40 bg-amber-500/15 dark:bg-amber-400/15 text-amber-900 dark:text-amber-200 rounded-full text-[11px] font-bold">
            <span>{t('Dành cho Người mới bắt đầu', 'For Beginners')}</span>
          </div>
          <h2 className="text-xl font-bold text-slate-900 dark:text-[#F1F5F9]">
            {t('Bạn chưa biết nên bắt đầu luyện tập từ đâu?', "Don't know where to start practicing?")}
          </h2>
          <p className="text-xs sm:text-sm text-slate-500 dark:text-[#A8B5C5] leading-relaxed">
            {t('Hãy tham gia vào ', 'Join our ')}
            <strong className="text-slate-900 dark:text-[#F1F5F9] font-semibold">
              {t('Lộ trình Học tập Tuần tự', 'Sequential Learning Roadmaps')}
            </strong>
            {t(
              '. Các bài tập được sắp xếp theo cấp độ tăng dần, tự động mở khóa các thử thách tiếp theo khi bạn hoàn thành bài học trước.',
              '. Exercises are arranged in increasing difficulty, automatically unlocking next challenges as you complete previous ones.'
            )}
          </p>
        </div>

        <Link
          to="/roadmaps"
          className="shrink-0 px-5 py-2.5 bg-[#165B72] dark:bg-[#165B72] dark:text-white hover:bg-[#15576E] dark:hover:bg-[#1B6D82] text-slate-50 font-bold text-xs sm:text-sm rounded-full transition-colors flex items-center gap-2"
        >
          <span>{t('Khám Phá Lộ Trình', 'Explore Roadmaps')}</span>
          <ArrowRight className="w-4 h-4" />
        </Link>
      </section>

      {/* 4. BÀI TẬP ĐỀ XUẤT & QUY ĐỊNH NỘP BÀI */}
      <section className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        <div className="lg:col-span-2 bg-white dark:bg-[#101A2A] border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-xl p-6 space-y-4 shadow-2xs transition-colors">
          <div className="flex items-center justify-between border-b border-[#165B72]/20 dark:border-[#3A6676]/40 pb-3">
            <div className="flex items-center gap-2">
              <h3 className="font-bold text-slate-900 dark:text-[#F1F5F9] text-sm">
                {t('Gợi ý bài tập hôm nay', "Today's Recommended Problems")}
              </h3>
            </div>
            <Link to="/problems" className="text-xs font-bold text-[#165B72] dark:text-[#F1F5F9] hover:text-[#15576E] dark:hover:text-[#E5F0F3] hover:underline">
              {t('Xem tất cả →', 'View All →')}
            </Link>
          </div>

          <div className="space-y-3">
            <div className="p-3.5 border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] rounded-lg flex items-center justify-between hover:border-[#165B72]/50 dark:hover:border-[#65B6C6] transition-colors">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-slate-900 dark:text-[#F1F5F9] hover:text-slate-900 dark:hover:text-[#E5F0F3] cursor-pointer">
                    {t('Tính tổng mảng một chiều', 'Calculate 1D Array Sum')}
                  </span>
                  <span className="px-2 py-0.5 border border-emerald-500/30 dark:border-emerald-400/40 bg-emerald-500/15 dark:bg-emerald-400/15 text-emerald-800 dark:text-emerald-200 rounded-full text-[10px] font-bold">
                    {t('Dễ', 'Easy')}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-[#A8B5C5]">
                  {t('Mảng & Chuỗi • Giới hạn: 1.0s • 256MB', 'Arrays & Strings • Limit: 1.0s • 256MB')}
                </p>
              </div>
              <Link
                to="/problems"
                className="px-3 py-1.5 border border-[#165B72]/20 dark:border-[#3A6676]/50 bg-white dark:bg-[#165B72]/12 hover:border-[#165B72] dark:hover:border-[#65B6C6] hover:bg-[#165B72] hover:text-slate-50 dark:hover:bg-[#165B72] dark:hover:text-white text-[#165B72] dark:text-[#F1F5F9] rounded-full text-xs font-bold transition-colors"
              >
                {t('Giải bài', 'Solve')}
              </Link>
            </div>

            <div className="p-3.5 border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] rounded-lg flex items-center justify-between hover:border-[#165B72]/50 dark:hover:border-[#65B6C6] transition-colors">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-slate-900 dark:text-[#F1F5F9] hover:text-slate-900 dark:hover:text-[#E5F0F3] cursor-pointer">
                    {t('Tìm kiếm Nhị phân nâng cao', 'Advanced Binary Search')}
                  </span>
                  <span className="px-2 py-0.5 border border-amber-500/35 dark:border-amber-400/40 bg-amber-500/15 dark:bg-amber-400/15 text-amber-900 dark:text-amber-200 rounded-full text-[10px] font-bold">
                    {t('Trung bình', 'Medium')}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-[#A8B5C5]">
                  {t('Thuật toán Tìm kiếm • Giới hạn: 1.0s • 256MB', 'Search Algorithms • Limit: 1.0s • 256MB')}
                </p>
              </div>
              <Link
                to="/problems"
                className="px-3 py-1.5 border border-[#165B72]/20 dark:border-[#3A6676]/50 bg-white dark:bg-[#165B72]/12 hover:border-[#165B72] dark:hover:border-[#65B6C6] hover:bg-[#165B72] hover:text-slate-50 dark:hover:bg-[#165B72] dark:hover:text-white text-[#165B72] dark:text-[#F1F5F9] rounded-full text-xs font-bold transition-colors"
              >
                {t('Giải bài', 'Solve')}
              </Link>
            </div>

            <div className="p-3.5 border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] rounded-lg flex items-center justify-between hover:border-[#165B72]/50 dark:hover:border-[#65B6C6] transition-colors">
              <div className="space-y-1">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold text-slate-900 dark:text-[#F1F5F9] hover:text-slate-900 dark:hover:text-[#E5F0F3] cursor-pointer">
                    {t('Quy hoạch động: Bài toán Cái Túi', 'Dynamic Programming: Knapsack')}
                  </span>
                  <span className="px-2 py-0.5 bg-[#131E31] dark:bg-[#131E31] text-white dark:text-white border border-rose-500/65 dark:border-rose-500/65 rounded-full text-[10px] font-bold">
                    {t('Khó', 'Hard')}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-[#A8B5C5]">
                  {t('Quy hoạch động • Giới hạn: 2.0s • 512MB', 'Dynamic Programming • Limit: 2.0s • 512MB')}
                </p>
              </div>
              <Link
                to="/problems"
                className="px-3 py-1.5 border border-[#165B72]/20 dark:border-[#3A6676]/50 bg-white dark:bg-[#165B72]/12 hover:border-[#165B72] dark:hover:border-[#65B6C6] hover:bg-[#165B72] hover:text-slate-50 dark:hover:bg-[#165B72] dark:hover:text-white text-[#165B72] dark:text-[#F1F5F9] rounded-full text-xs font-bold transition-colors"
              >
                {t('Giải bài', 'Solve')}
              </Link>
            </div>
          </div>
        </div>

        {/* CẨM NANG NỘP BÀI */}
        <div id="submission-rules" className="bg-white dark:bg-[#101A2A] border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-xl p-6 space-y-4 shadow-2xs transition-colors">
          <div className="flex items-center gap-2 border-b border-[#165B72]/20 dark:border-[#3A6676]/40 pb-3">
            <h3 className="font-bold text-slate-900 dark:text-[#F1F5F9] text-sm">
              {t('Quy định nộp bài', 'Submission Rules')}
            </h3>
          </div>

          <ul className="space-y-3 text-xs text-slate-500 dark:text-[#A8B5C5]">
            <li className="flex items-start gap-2">
              <Check className="w-4 h-4 text-[#219675] dark:text-[#55C39A] shrink-0 mt-0.5" />
              <span>
                {t('Sử dụng chuẩn đầu vào/đầu ra (', 'Use standard input/output (')}
                <strong className="text-slate-900 dark:text-[#F1F5F9]">stdin / stdout</strong>).
              </span>
            </li>
            <li className="flex items-start gap-2">
              <Check className="w-4 h-4 text-[#219675] dark:text-[#55C39A] shrink-0 mt-0.5" />
              <span>
                {t('Không in thừa dòng thông báo như "Nhap n=", "Ket qua là:".', 'Do not print extra prompts like "Enter n=", "Result:".')}
              </span>
            </li>
            <li className="flex items-start gap-2">
              <Check className="w-4 h-4 text-[#219675] dark:text-[#55C39A] shrink-0 mt-0.5" />
              <span>
                {t('Đảm bảo tối ưu giải thuật tránh lỗi ', 'Optimize algorithms to avoid ')}
                <strong className="text-slate-500 dark:text-[#A8B5C5]">Time Limit Exceeded</strong>.
              </span>
            </li>
            <li className="flex items-start gap-2">
              <Check className="w-4 h-4 text-[#219675] dark:text-[#55C39A] shrink-0 mt-0.5" />
              <span>
                {t('Kiểm tra kỹ các trường hợp biên (Edge cases) trước khi gửi.', 'Thoroughly check edge cases before submitting.')}
              </span>
            </li>
          </ul>

          <div className="pt-2">
            <a
              href="#guide"
              className="inline-flex items-center gap-1 text-xs font-bold text-[#165B72] dark:text-[#F1F5F9] hover:text-[#15576E] dark:hover:text-[#E5F0F3] hover:underline"
            >
              <HelpCircle className="w-3.5 h-3.5" />
              <span>{t('Hướng dẫn xử lý lỗi biên dịch', 'Compilation error handling guide')}</span>
            </a>
          </div>
        </div>
      </section>

      {/* 5. TÍNH NĂNG CỐT LÕI */}
      <section className="space-y-4">
        <div className="border-b border-[#165B72]/20 dark:border-[#3A6676]/40 pb-3">
          <h2 className="text-lg font-bold text-slate-900 dark:text-[#F1F5F9]">
            {t('Tính năng hệ thống', 'System Features')}
          </h2>
          <p className="text-xs text-slate-500 dark:text-[#A8B5C5]">
            {t('Môi trường rèn luyện thuật toán tối ưu với các tính năng hàng đầu', 'Optimal algorithm training environment with top-notch features')}
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <div className="bg-white dark:bg-[#101A2A] p-5 rounded-xl border border-[#165B72]/20 dark:border-[#3A6676]/40 hover:border-[#165B72]/50 dark:hover:border-[#65B6C6] transition-colors space-y-2 shadow-2xs">
            <div className="w-8 h-8 rounded-full border border-[#219675]/35 dark:border-[#3A6676]/50 bg-emerald-500/15 dark:bg-[#165B72]/12 flex items-center justify-center font-bold text-[#219675] dark:text-[#F1F5F9] text-xs">
              01
            </div>
            <h3 className="font-bold text-slate-900 dark:text-[#F1F5F9] text-sm">
              {t('Chấm Bài Trực Tuyến', 'Online Evaluation')}
            </h3>
            <p className="text-xs text-slate-500 dark:text-[#A8B5C5] leading-relaxed">
              {t('Biên dịch mã nguồn tự động trong môi trường Sandbox an toàn, phản hồi kết quả cực nhanh.', 'Automated source code compilation in a secure Sandbox, with ultra-fast feedback.')}
            </p>
          </div>

          <div className="bg-white dark:bg-[#101A2A] p-5 rounded-xl border border-[#165B72]/20 dark:border-[#3A6676]/40 hover:border-[#165B72]/50 dark:hover:border-[#65B6C6] transition-colors space-y-2 shadow-2xs">
            <div className="w-8 h-8 rounded-full border border-[#219675]/35 dark:border-[#3A6676]/50 bg-emerald-500/15 dark:bg-[#165B72]/12 flex items-center justify-center font-bold text-[#219675] dark:text-[#F1F5F9] text-xs">
              02
            </div>
            <h3 className="font-bold text-slate-900 dark:text-[#F1F5F9] text-sm">
              {t('Mở Khóa Theo Tiến Độ', 'Progress-based Unlocking')}
            </h3>
            <p className="text-xs text-slate-500 dark:text-[#A8B5C5] leading-relaxed">
              {t('Bài tập mở khóa tuần tự giúp bạn tiến bộ bền vững từ cơ bản tới nâng cao.', 'Sequential exercise unlocking helps you make steady progress from basic to advanced.')}
            </p>
          </div>

          <div className="bg-white dark:bg-[#101A2A] p-5 rounded-xl border border-[#165B72]/20 dark:border-[#3A6676]/40 hover:border-[#165B72]/50 dark:hover:border-[#65B6C6] transition-colors space-y-2 shadow-2xs">
            <div className="w-8 h-8 rounded-full border border-[#219675]/35 dark:border-[#3A6676]/50 bg-emerald-500/15 dark:bg-[#165B72]/12 flex items-center justify-center font-bold text-[#219675] dark:text-[#F1F5F9] text-xs">
              03
            </div>
            <h3 className="font-bold text-slate-900 dark:text-[#F1F5F9] text-sm">
              {t('Phân Tích Chi Tiết', 'Detailed Analytics')}
            </h3>
            <p className="text-xs text-slate-500 dark:text-[#A8B5C5] leading-relaxed">
              {t('Thống kê thời gian thực thi, bộ nhớ và danh sách các Testcase đạt được.', 'Real-time execution stats, memory usage, and passed testcases list.')}
            </p>
          </div>

          <div className="bg-white dark:bg-[#101A2A] p-5 rounded-xl border border-[#165B72]/20 dark:border-[#3A6676]/40 hover:border-[#165B72]/50 dark:hover:border-[#65B6C6] transition-colors space-y-2 shadow-2xs">
            <div className="w-8 h-8 rounded-full border border-[#219675]/35 dark:border-[#3A6676]/50 bg-emerald-500/15 dark:bg-[#165B72]/12 flex items-center justify-center font-bold text-[#219675] dark:text-[#F1F5F9] text-xs">
              04
            </div>
            <h3 className="font-bold text-slate-900 dark:text-[#F1F5F9] text-sm">
              {t('Trình Soạn Thảo Đa Năng', 'Versatile Code Editor')}
            </h3>
            <p className="text-xs text-slate-500 dark:text-[#A8B5C5] leading-relaxed">
              {t('Tích hợp Editor hiện đại với tính năng tô màu cú pháp và tự động hoàn thành mã.', 'Modern built-in Editor featuring syntax highlighting and auto-completion.')}
            </p>
          </div>

          <div className="bg-white dark:bg-[#101A2A] p-5 rounded-xl border border-[#165B72]/20 dark:border-[#3A6676]/40 hover:border-[#165B72]/50 dark:hover:border-[#65B6C6] transition-colors space-y-2 shadow-2xs">
            <div className="w-8 h-8 rounded-full border border-[#219675]/35 dark:border-[#3A6676]/50 bg-emerald-500/15 dark:bg-[#165B72]/12 flex items-center justify-center font-bold text-[#219675] dark:text-[#F1F5F9] text-xs">
              05
            </div>
            <h3 className="font-bold text-slate-900 dark:text-[#F1F5F9] text-sm">
              {t('Lịch Sử Nộp Bài', 'Submission History')}
            </h3>
            <p className="text-xs text-slate-500 dark:text-[#A8B5C5] leading-relaxed">
              {t('Lưu giữ toàn bộ mã nguồn các lần nộp giúp dễ dàng theo dõi tiến trình làm bài.', 'Keeps full submission history to easily track your learning progress.')}
            </p>
          </div>

          <div className="bg-white dark:bg-[#101A2A] p-5 rounded-xl border border-[#165B72]/20 dark:border-[#3A6676]/40 hover:border-[#165B72]/50 dark:hover:border-[#65B6C6] transition-colors space-y-2 shadow-2xs">
            <div className="w-8 h-8 rounded-full border border-[#219675]/35 dark:border-[#3A6676]/50 bg-emerald-500/15 dark:bg-[#165B72]/12 flex items-center justify-center font-bold text-[#219675] dark:text-[#F1F5F9] text-xs">
              06
            </div>
            <h3 className="font-bold text-slate-900 dark:text-[#F1F5F9] text-sm">
              {t('Bảng Xếp Hạng', 'Leaderboard')}
            </h3>
            <p className="text-xs text-slate-500 dark:text-[#A8B5C5] leading-relaxed">
              {t('So sánh thứ hạng, tích lũy điểm số và thi đua cùng các bạn học trong trường.', 'Compare rankings, accumulate scores, and compete with fellow classmates.')}
            </p>
          </div>
        </div>
      </section>

      {/* 6. QUY TRÌNH LÀM BÀI 4 BƯỚC */}
      <section id="learning-workflow" className="bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] dark:from-[#102B2E] dark:to-[#122536] border border-[#165B72]/20 dark:border-[#3A6676]/40 rounded-xl p-6 space-y-4 shadow-2xs transition-colors">
        <h2 className="text-base font-bold text-slate-900 dark:text-[#F1F5F9]">
          {t('Quy trình 4 bước rèn luyện hiệu quả', '4-Step Effective Learning Workflow')}
        </h2>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4 text-xs">
              <div className="border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] p-4 rounded-lg space-y-1.5">
            <div className="font-mono text-slate-900 dark:text-[#F1F5F9] font-bold">
              01. {t('Chọn bài tập', 'Select Problem')}
            </div>
            <div className="font-bold text-slate-900 dark:text-[#F1F5F9]">
              {t('Lựa chọn chủ đề', 'Choose Topic')}
            </div>
            <p className="text-slate-500 dark:text-[#A8B5C5]">
              {t('Lựa chọn bài tập phù hợp từ danh sách hoặc lộ trình cá nhân.', 'Pick suitable exercises from problem list or personal roadmap.')}
            </p>
          </div>

          <div className="border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] p-4 rounded-lg space-y-1.5">
            <div className="font-mono text-slate-900 dark:text-[#F1F5F9] font-bold">
              02. {t('Viết mã nguồn', 'Write Source Code')}
            </div>
            <div className="font-bold text-slate-900 dark:text-[#F1F5F9]">
              {t('Soạn thảo & Thử nghiệm', 'Edit & Experiment')}
            </div>
            <p className="text-slate-500 dark:text-[#A8B5C5]">
              {t('Đọc kỹ mô tả, Input/Output và viết mã trên trình soạn thảo.', 'Read description, Input/Output carefully and code in the editor.')}
            </p>
          </div>

          <div className="border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] p-4 rounded-lg space-y-1.5">
            <div className="font-mono text-slate-900 dark:text-[#F1F5F9] font-bold">
              03. {t('Nộp bài', 'Submit')}
            </div>
            <div className="font-bold text-slate-900 dark:text-[#F1F5F9]">
              {t('Chấm tự động', 'Automated Grading')}
            </div>
            <p className="text-slate-500 dark:text-[#A8B5C5]">
              {t('Hệ thống biên dịch và chạy thử với tập testcase ẩn.', 'System compiles and executes code against hidden testcases.')}
            </p>
          </div>

          <div className="border border-[#165B72]/20 dark:border-[#3A6676]/40 bg-white dark:bg-[#101A2A] p-4 rounded-lg space-y-1.5">
            <div className="font-mono text-slate-900 dark:text-[#F1F5F9] font-bold">
              04. {t('Tối ưu', 'Optimize')}
            </div>
            <div className="font-bold text-slate-900 dark:text-[#F1F5F9]">
              {t('Cải thiện mã nguồn', 'Refine Code')}
            </div>
            <p className="text-slate-500 dark:text-[#A8B5C5]">
              {t('Tối ưu bộ nhớ và thời gian thực thi để đạt điểm tối đa.', 'Optimize memory and execution time to achieve maximum score.')}
            </p>
          </div>
        </div>
      </section>

      {/* SITE FOOTER */}
      <footer id="contact" className="-mx-6 bg-white dark:bg-[#080E19] border-y border-[#165B72]/20 dark:border-[#3A6676]/40 border-t-4 border-t-[#165B72] dark:border-t-[#65B6C6] overflow-hidden scroll-mt-6 transition-colors duration-200">
        <div className="max-w-6xl mx-auto px-4 sm:px-6 py-3 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="space-y-2">
            <Link to="/" className="inline-flex items-center gap-2 font-extrabold text-lg text-[#165B72] dark:text-[#F1F5F9]"><Code2 className="w-6 h-6 text-[#165B72] dark:text-[#F1F5F9]" /> Online Judge</Link>
            <p className="text-sm text-slate-500 dark:text-[#A8B5C5] leading-relaxed">{t('Nền tảng luyện tập lập trình và chấm bài tự động dành cho sinh viên.', 'A programming practice and automated grading platform for students.')}</p>
          </div>
          <div className="space-y-2">
            <h2 className="font-bold text-sm">{t('Khám phá', 'Explore')}</h2>
            <nav aria-label={t('Liên kết cuối trang', 'Footer navigation')} className="flex flex-col gap-2 text-sm text-slate-500 dark:text-[#A8B5C5]">
              <Link to="/" className="hover:text-[#165B72] dark:hover:text-[#E5F0F3]">{t('Trang chủ', 'Home')}</Link>
              <Link to="/problems" className="hover:text-[#165B72] dark:hover:text-[#E5F0F3]">{t('Ngân hàng bài tập', 'Problem Bank')}</Link>
              <Link to="/roadmaps" className="hover:text-[#165B72] dark:hover:text-[#E5F0F3]">{t('Lộ trình học tập', 'Learning Roadmaps')}</Link>
            </nav>
          </div>
          <div className="space-y-2">
            <h2 className="font-bold text-sm">{t('Hỗ trợ sinh viên', 'Student Support')}</h2>
            <div className="flex flex-col gap-2 text-sm text-slate-500 dark:text-[#A8B5C5]">
              <a href="#submission-rules" className="hover:text-[#165B72] dark:hover:text-[#E5F0F3]">{t('Quy định nộp bài', 'Submission Rules')}</a>
              <a href="#learning-workflow" className="hover:text-[#165B72] dark:hover:text-[#E5F0F3]">{t('Hướng dẫn sử dụng', 'Getting Started')}</a>
            </div>
          </div>
          <div className="space-y-2">
            <h2 className="font-bold text-sm">{t('Liên hệ', 'Contact')}</h2>
            <p className="text-sm text-slate-500 dark:text-[#A8B5C5]">{t('Cần hỗ trợ kỹ thuật hoặc muốn gửi góp ý?', 'Need technical support or want to share feedback?')}</p>
            {/* Replace example email with the actual support email before deployment. */}
            <a href="mailto:support@example.com" className="flex items-center gap-2 text-sm text-[#165B72] dark:text-[#F1F5F9] break-all hover:underline"><Mail className="w-4 h-4 shrink-0" /> support@example.com</a>
            <a href="mailto:support@example.com?subject=Online%20Judge%20Feedback" className="inline-flex items-center gap-2 text-sm font-medium hover:text-[#165B72] dark:hover:text-[#E5F0F3]"><MessageCircle className="w-4 h-4" />{t('Gửi góp ý', 'Send Feedback')}</a>
          </div>
        </div>
      </footer>
    </div>
  );
};

export default StudentHome;
