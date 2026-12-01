import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, RefreshCw, X } from 'lucide-react';
import { API_BASE_URL } from '../config/api';
import { useLanguage } from '../context/LanguageContext';
import { apiFetch } from '../services/api';

type PlaygroundRun = {
  id: string;
  problemTitle: string | null;
  language: string;
  status: string;
  executionTime: number | null;
  memoryUsed: number | null;
  createdAt: string;
  completedAt: string | null;
  sourceCode?: string;
  customInput?: string;
  output?: string | null;
  error?: string | null;
  cpuTime?: number | null;
  compileTime?: number | null;
};

const pendingStatuses = new Set(['PENDING', 'RUNNING', 'IN_PROGRESS']);

function isPending(status: string) {
  return pendingStatuses.has(status);
}

function statusLabel(status: string, t: (vi: string, en: string) => string) {
  const labels: Record<string, string> = {
    PENDING: t('Đang chờ', 'Pending'),
    RUNNING: t('Đang chạy', 'Running'),
    RUN_SUCCESS: t('Thành công', 'Success'),
    CE: t('Lỗi biên dịch', 'Compile error'),
    RE: t('Lỗi thực thi', 'Runtime error'),
    TLE: t('Quá thời gian', 'Time limit exceeded'),
    MLE: t('Vượt bộ nhớ', 'Memory limit exceeded'),
    SYSTEM_ERROR: t('Lỗi hệ thống', 'System error'),
  };
  return labels[status] || status;
}

function statusClass(status: string) {
  if (status === 'RUN_SUCCESS') return 'border-emerald-500/30 bg-emerald-500/15 text-emerald-800 dark:border-emerald-400/40 dark:bg-emerald-400/15 dark:text-emerald-200';
  if (isPending(status)) return 'border-amber-500/35 bg-amber-500/15 text-amber-900 dark:border-amber-400/40 dark:bg-amber-400/15 dark:text-amber-200';
  return 'border-rose-500/30 bg-rose-500/10 text-rose-800 dark:border-rose-400/40 dark:bg-rose-400/10 dark:text-rose-200';
}

export default function PlaygroundHistory() {
  const { t } = useLanguage() as { t: (vi: string, en: string) => string };
  const [items, setItems] = useState<PlaygroundRun[]>([]);
  const [detail, setDetail] = useState<PlaygroundRun | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [itemsPerPage, setItemsPerPage] = useState(10);
  const [totalItems, setTotalItems] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [refreshKey, setRefreshKey] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const base = API_BASE_URL.replace(/\/$/, '');

    async function request<T>(path: string): Promise<T> {
      const response = await apiFetch(`${base}${path}`, { signal: controller.signal });
      const body = await response.json();
      if (!response.ok || !body.success) throw new Error(body.message || 'Không thể tải dữ liệu');
      return body as T;
    }

    async function load(firstLoad: boolean) {
      if (firstLoad) setLoading(true);
      try {
        const [history, selected] = await Promise.all([
          request<{ data: PlaygroundRun[]; pagination: { total: number; totalPages: number } }>(`/submissions/playground-history?page=${page}&limit=${itemsPerPage}`),
          selectedId
            ? request<{ data: PlaygroundRun }>(`/submissions/playground-history/${encodeURIComponent(selectedId)}`)
            : Promise.resolve(null),
        ]);
        if (stopped) return;
        setItems(history.data);
        setTotalItems(history.pagination.total);
        setTotalPages(history.pagination.totalPages);
        setDetail(selected?.data ?? null);
        setError('');
        if (history.data.some(run => isPending(run.status)) || (selected && isPending(selected.data.status))) {
          timer = setTimeout(() => { void load(false); }, 2000);
        }
      } catch (cause) {
        if (!stopped) setError(cause instanceof Error ? cause.message : 'Không thể tải lịch sử chạy.');
      } finally {
        if (!stopped) setLoading(false);
      }
    }

    void load(true);
    return () => {
      stopped = true;
      controller.abort();
      if (timer) clearTimeout(timer);
    };
  }, [page, itemsPerPage, selectedId, refreshKey]);

  return (
    <section className="space-y-5 rounded-xl border border-[#165B72]/20 bg-white p-4 shadow-2xs transition-colors dark:border-[#3A6676]/40 dark:bg-[#101A2A] sm:p-6">
      <div className="flex items-center justify-between gap-3">
        <div>
          <h2 className="text-lg font-extrabold text-slate-900 dark:text-[#F1F5F9]">{t('Lịch sử Playground', 'Playground history')}</h2>
          <p className="mt-1 text-sm text-slate-500 dark:text-[#A8B5C5]">{t('Các lần chạy với stdin riêng được lưu trong tài khoản của bạn.', 'Runs with custom stdin are saved to your account.')}</p>
        </div>
        <button type="button" disabled={loading} onClick={() => setRefreshKey(value => value + 1)} className="flex items-center gap-2 rounded-full border border-[#165B72]/20 bg-[#165B72]/5 px-4 py-2 text-xs font-bold text-[#165B72] transition-colors hover:bg-[#165B72]/10 disabled:opacity-50 dark:border-[#3A6676]/40 dark:bg-[#165B72]/12 dark:text-[#D6E8EE] dark:hover:bg-[#165B72]/20">
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />{t('Làm mới', 'Refresh')}
        </button>
      </div>

      {error && <p role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-800 dark:border-rose-400/40 dark:text-rose-200">{error}</p>}
      {loading && <p className="text-sm text-slate-500 dark:text-[#A8B5C5]">{t('Đang tải lịch sử...', 'Loading history...')}</p>}
      {!loading && !error && items.length === 0 && <p className="rounded-xl border border-[#165B72]/15 bg-[#F5F9FA] px-4 py-8 text-center text-sm text-slate-500 dark:border-[#3A6676]/30 dark:bg-[#080E19] dark:text-[#A8B5C5]">{t('Chưa có lượt chạy Playground nào.', 'No Playground runs yet.')}</p>}

      {items.length > 0 && <div className="overflow-x-auto">
        <table className="w-full min-w-[700px] border-collapse text-left text-xs">
          <thead><tr className="bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] text-[11px] font-bold uppercase text-slate-950 dark:from-[#102B2E] dark:to-[#122536] dark:text-[#F1F5F9]">
            {[t('Ngữ cảnh', 'Context'), t('Ngôn ngữ', 'Language'), t('Trạng thái', 'Status'), t('Thời gian', 'Runtime'), t('Thời điểm', 'Created')].map((heading, index) => <th key={index} className="border-b border-[#165B72]/20 px-3 py-3 dark:border-[#3A6676]/40">{heading}</th>)}
          </tr></thead>
          <tbody className="divide-y divide-[#165B72]/10 font-medium text-slate-700 dark:divide-[#3A6676]/25 dark:text-[#D6E0E8]">{items.map(run => <tr
            key={run.id}
            role="button"
            tabIndex={0}
            aria-label={t(`Xem chi tiết lượt chạy ${run.problemTitle || ''}`, `View run details for ${run.problemTitle || 'playground'}`)}
            onClick={() => setSelectedId(run.id)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                setSelectedId(run.id);
              }
            }}
            className="cursor-pointer transition-colors hover:bg-[#165B72]/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#165B72] dark:hover:bg-[#165B72]/12 dark:focus-visible:ring-[#65B6C6]"
          >
            <td className="px-3 py-3.5 font-bold text-slate-900 dark:text-[#F1F5F9]">{run.problemTitle || t('Trình chạy độc lập', 'Standalone playground')}</td>
            <td className="px-3 py-3.5">{run.language}</td>
            <td className="px-3 py-3.5"><span className={`inline-flex rounded-full border px-2.5 py-1 text-[11px] font-bold ${statusClass(run.status)}`}>{statusLabel(run.status, t)}</span></td>
            <td className="px-3 py-3.5">{run.executionTime == null ? '—' : `${run.executionTime} ms`}</td>
            <td className="whitespace-nowrap px-3 py-3.5 text-slate-500 dark:text-[#A8B5C5]">{new Date(run.createdAt).toLocaleString()}</td>
          </tr>)}</tbody>
        </table>
      </div>}

      {totalItems > 0 && <nav aria-label={t('Phân trang lịch sử', 'History pagination')} className="flex flex-col items-center justify-between gap-3 rounded-xl border-t border-[#165B72]/20 bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] px-4 py-3 text-xs text-slate-600 dark:border-[#3A6676]/40 dark:from-[#102B2E] dark:to-[#122536] dark:text-[#A8B5C5] sm:flex-row">
        <div className="flex items-center gap-2">
          <span>{t('Hiển thị', 'Show')}</span>
          <select value={itemsPerPage} onChange={(event) => { setItemsPerPage(Number(event.target.value)); setPage(1); }} className="rounded-full border border-[#165B72]/20 bg-white px-3 py-1 font-semibold text-slate-700 outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:border-[#3A6676]/40 dark:bg-[#101A2A] dark:text-[#F1F5F9] dark:focus:ring-[#65B6C6]/35">
            {[5, 10, 20, 50].map((size) => <option key={size} value={size}>{size}</option>)}
          </select>
          <span>{t('lượt/trang (Tổng ', 'runs per page (Total ')}<strong className="text-slate-900 dark:text-[#F1F5F9]">{totalItems}</strong>{t(' lượt chạy)', ' runs)')}</span>
        </div>
        <div className="flex items-center gap-1">
          <button type="button" aria-label={t('Trang trước', 'Previous page')} disabled={page <= 1 || loading} onClick={() => setPage(value => Math.max(value - 1, 1))} className="rounded-full border border-[#165B72]/20 bg-white p-2 text-[#165B72] transition-colors hover:bg-[#165B72]/5 disabled:cursor-not-allowed disabled:opacity-40 dark:border-[#3A6676]/40 dark:bg-[#101A2A] dark:text-[#D6E8EE] dark:hover:bg-[#165B72]/15"><ChevronLeft className="h-4 w-4" /></button>
          {Array.from({ length: totalPages }, (_, index) => index + 1).filter(pageNumber => pageNumber === 1 || pageNumber === totalPages || Math.abs(pageNumber - page) <= 1).map((pageNumber, index, pages) => <span key={pageNumber} className="contents">
            {index > 0 && pageNumber - pages[index - 1] > 1 && <span className="px-1 text-slate-400 dark:text-[#7C8DA3]">...</span>}
            <button type="button" aria-current={page === pageNumber ? 'page' : undefined} disabled={loading} onClick={() => setPage(pageNumber)} className={`min-w-8 rounded-full border px-2.5 py-1.5 font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${page === pageNumber ? 'border-[#165B72] bg-[#165B72] text-white shadow-2xs dark:border-[#65B6C6]' : 'border-[#165B72]/20 bg-white text-slate-700 hover:bg-[#165B72]/5 dark:border-[#3A6676]/40 dark:bg-[#101A2A] dark:text-[#F1F5F9] dark:hover:bg-[#165B72]/15'}`}>{pageNumber}</button>
          </span>)}
          <button type="button" aria-label={t('Trang sau', 'Next page')} disabled={page >= totalPages || loading} onClick={() => setPage(value => Math.min(value + 1, totalPages))} className="rounded-full border border-[#165B72]/20 bg-white p-2 text-[#165B72] transition-colors hover:bg-[#165B72]/5 disabled:cursor-not-allowed disabled:opacity-40 dark:border-[#3A6676]/40 dark:bg-[#101A2A] dark:text-[#D6E8EE] dark:hover:bg-[#165B72]/15"><ChevronRight className="h-4 w-4" /></button>
        </div>
      </nav>}

      {detail && <div role="dialog" aria-modal="true" className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-sm">
        <div className="max-h-[90vh] w-full max-w-4xl space-y-5 overflow-y-auto rounded-2xl border border-[#165B72]/20 bg-white p-5 shadow-xl dark:border-[#3A6676]/40 dark:bg-[#101A2A]">
          <div className="flex items-center justify-between gap-4">
            <div><h3 className="font-bold text-slate-900 dark:text-[#F1F5F9]">{detail.problemTitle || t('Lượt chạy Playground', 'Playground run')}</h3><p className="text-xs text-slate-500 dark:text-[#A8B5C5]">{new Date(detail.createdAt).toLocaleString()}</p></div>
            <button type="button" aria-label={t('Đóng', 'Close')} onClick={() => { setSelectedId(null); setDetail(null); }} className="rounded-full p-2 text-slate-600 hover:bg-[#165B72]/5 dark:text-[#A8B5C5] dark:hover:bg-[#165B72]/15"><X className="h-5 w-5" /></button>
          </div>
          <div className="flex flex-wrap items-center gap-3 text-sm">
            <span className={`rounded-full px-2 py-1 text-xs font-bold ${statusClass(detail.status)}`}>{statusLabel(detail.status, t)}</span>
            <span>{detail.language}</span>
            {detail.executionTime != null && <span>{t('Thời gian', 'Runtime')}: {detail.executionTime} ms</span>}
            {detail.memoryUsed != null && <span>{t('Bộ nhớ', 'Memory')}: {detail.memoryUsed} KiB</span>}
            {detail.cpuTime != null && <span>CPU: {detail.cpuTime} ms</span>}
            {detail.compileTime != null && <span>{t('Biên dịch', 'Compile')}: {detail.compileTime} ms</span>}
          </div>
          {detail.error && <div><h4 className="mb-2 text-sm font-bold">{t('Lỗi', 'Error')}</h4><pre className="whitespace-pre-wrap rounded-xl bg-rose-50 p-3 text-sm text-rose-800 dark:bg-rose-950/30 dark:text-rose-200">{detail.error}</pre></div>}
          <div><h4 className="mb-2 text-sm font-bold text-slate-900 dark:text-[#F1F5F9]">{t('Mã nguồn', 'Source code')}</h4><pre className="max-h-72 overflow-auto whitespace-pre-wrap rounded-xl border border-[#3A6676]/30 bg-[#080E19] p-3 text-xs text-slate-100">{detail.sourceCode}</pre></div>
          <div><h4 className="mb-2 text-sm font-bold text-slate-900 dark:text-[#F1F5F9]">stdin</h4><pre className="max-h-40 overflow-auto whitespace-pre-wrap rounded-xl border border-[#3A6676]/30 bg-[#080E19] p-3 text-xs text-slate-100">{detail.customInput || t('(đầu vào rỗng)', '(empty input)')}</pre></div>
          <div><h4 className="mb-2 text-sm font-bold text-slate-900 dark:text-[#F1F5F9]">{t('Output', 'Output')}</h4><pre className="max-h-60 overflow-auto whitespace-pre-wrap rounded-xl border border-[#3A6676]/30 bg-[#080E19] p-3 text-xs text-slate-100">{detail.output || t('(không có output)', '(no output)')}</pre></div>
        </div>
      </div>}
    </section>
  );
}
