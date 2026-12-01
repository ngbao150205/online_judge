import { API_BASE_URL } from '../config/api';
import { useEffect, useState } from 'react';
import {
  X,
  RefreshCw,
  ChevronLeft,
  ChevronRight,
} from 'lucide-react';

import { useLanguage } from '../context/LanguageContext';
import { apiFetch } from '../services/api';

type Submission = {
  id: string;
  language: string;
  status: string;
  totalTestcases: number;
  totalTime: number | null;
  createdAt: string;
  completed: number;
  passed: number;
  failed: number;
  problem: {
    id: string;
    title: string;
    slug: string;
  };
};

type TestcaseResult = {
  id: string;
  testcaseId: string;
  number: number;
  isHidden: boolean;
  status: string;
  executionTime: number;
   input: string | null;
  output: string | null;
  errorLog: string | null;
};

type SubmissionDetail = Submission & {
  sourceCode: string;
  results: TestcaseResult[];
};

type Props = {
  apiBaseUrl?: string;

  // Truyền submissionId mới nhất từ response của nút Nộp bài.
  latestSubmissionId?: string;
};

const statusNames = (
  t:any
): Record<string,string> => ({
  PENDING: t('Đang chờ','Pending'),
  IN_PROGRESS: t('Đang chấm','Judging'),

  ACCEPTED: t('Đúng','Accepted'),
  AC: t('Đúng','Accepted'),

  WRONG_ANSWER: t('Sai đáp án','Wrong Answer'),
  WA: t('Sai đáp án','Wrong Answer'),

  TIME_LIMIT_EXCEEDED:
    t('Quá thời gian','Time Limit Exceeded'),

  TLE:
    t('Quá thời gian','Time Limit Exceeded'),

  MEMORY_LIMIT_EXCEEDED:
    t('Quá bộ nhớ','Memory Limit Exceeded'),

  MLE:
    t('Quá bộ nhớ','Memory Limit Exceeded'),

  RUNTIME_ERROR:
    t('Lỗi thực thi','Runtime Error'),

  RE:
    t('Lỗi thực thi','Runtime Error'),

  COMPILE_ERROR:
    t('Lỗi biên dịch','Compile Error'),

  CE:
    t('Lỗi biên dịch','Compile Error'),

  SYSTEM_ERROR:
    t('Lỗi hệ thống','System Error'),
});

function isPending(status: string) {
  return status === 'PENDING' || status === 'IN_PROGRESS';
}

function StatusBadge({ status, t }: { status: string; t: any }) {
  const success = status === 'AC' || status === 'ACCEPTED' || status === 'RUN_SUCCESS';
  const pending = status === 'PENDING' || status === 'IN_PROGRESS' || status === 'RUNNING';
  const colorClass = success
    ? 'border-emerald-500/30 bg-emerald-500/15 text-emerald-800 dark:border-emerald-400/40 dark:bg-emerald-400/15 dark:text-emerald-200'
    : pending
      ? 'border-amber-500/35 bg-amber-500/15 text-amber-900 dark:border-amber-400/40 dark:bg-amber-400/15 dark:text-amber-200'
      : 'border-rose-500/30 bg-rose-500/10 text-rose-800 dark:border-rose-400/40 dark:bg-rose-400/10 dark:text-rose-200';

  return (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-[11px] font-bold ${colorClass}`}>
      {statusNames(t)[status] || status}
    </span>
  );
}

export default function SubmissionHistory({
  apiBaseUrl = API_BASE_URL,
  latestSubmissionId,
}: Props) {
  const [items, setItems] = useState<Submission[]>([]);
  const [detail, setDetail] = useState<SubmissionDetail | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [itemsPerPage, setItemsPerPage] = useState(10);
  const [totalItems, setTotalItems] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [refreshKey, setRefreshKey] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const { t } = useLanguage() as any;

  useEffect(() => {
    if (!latestSubmissionId) return;

    setPage(1);
    setDetail(null);
    setSelectedId(latestSubmissionId);
    setRefreshKey((value) => value + 1);
  }, [latestSubmissionId]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    const base = apiBaseUrl.replace(/\/$/, '');

    async function request<T>(path: string): Promise<T> {
      const response = await apiFetch(`${base}${path}`, {
        signal: controller.signal,
      });

      const body = await response.json();

      if (!response.ok || !body.success) {
        throw new Error(body.message || 'Không thể tải dữ liệu');
      }

      return body as T;
    }

    async function load(firstLoad: boolean) {
      if (firstLoad) setLoading(true);

      try {
        const [history, detailResponse] = await Promise.all([
          request<{
            data: Submission[];
            pagination: { total: number; totalPages: number };
          }>(`/submissions/history?page=${page}&limit=${itemsPerPage}`),

          selectedId
            ? request<{ data: SubmissionDetail }>(
                `/submissions/history/${encodeURIComponent(selectedId)}`,
              )
            : Promise.resolve(null),
        ]);

        if (stopped) return;

        setItems(history.data);
        setTotalItems(history.pagination.total);
        setTotalPages(history.pagination.totalPages);
        setDetail(detailResponse?.data ?? null);
        setError('');

        const waiting =
          history.data.some((item) => isPending(item.status)) ||
          (detailResponse !== null &&
            isPending(detailResponse.data.status));

        // Chỉ hẹn lượt tiếp theo sau khi lượt hiện tại hoàn tất.
        if (waiting) {
          timer = setTimeout(() => {
            void load(false);
          }, 2000);
        }
      } catch (cause) {
        if (!stopped) {
          setError(
            cause instanceof Error ? cause.message : 'Không thể tải dữ liệu',
          );
        }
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
  }, [apiBaseUrl, page, itemsPerPage, selectedId, refreshKey]);

  return (
    <section className="space-y-5 rounded-xl border border-[#165B72]/20 bg-white p-4 shadow-2xs transition-colors dark:border-[#3A6676]/40 dark:bg-[#101A2A] sm:p-6">
      <header className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-extrabold text-slate-900 dark:text-[#F1F5F9]">
          {t('Lịch sử nộp bài', 'Submission History')}
        </h2>
        <button
          type="button"
          disabled={loading}
          onClick={() => {
            setDetail(null);
            setSelectedId(null);
            setRefreshKey((value) => value + 1);
          }}
          className="inline-flex items-center gap-2 rounded-full border border-[#165B72]/20 bg-[#165B72]/5 px-4 py-2 text-xs font-bold text-[#165B72] transition-colors hover:bg-[#165B72]/10 disabled:cursor-not-allowed disabled:opacity-50 dark:border-[#3A6676]/40 dark:bg-[#165B72]/12 dark:text-[#D6E8EE] dark:hover:bg-[#165B72]/20"
        >
          <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
          {t('Làm mới', 'Refresh')}
        </button>
      </header>

      {error && <p role="alert" className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-800 dark:border-rose-400/40 dark:text-rose-200">{error}</p>}
      {loading && <p className="text-sm text-slate-500 dark:text-[#A8B5C5]">{t('Đang tải kết quả...', 'Loading results...')}</p>}
      {!loading && !error && items.length === 0 && (
        <p className="rounded-xl border border-[#165B72]/15 bg-[#F5F9FA] px-4 py-8 text-center text-sm text-slate-500 dark:border-[#3A6676]/30 dark:bg-[#080E19] dark:text-[#A8B5C5]">
          {t('Chưa có bài nộp trong trang này.', 'No submissions on this page yet.')}
        </p>
      )}

      {items.length > 0 && (
        <div className="overflow-x-auto rounded-xl border border-[#165B72]/15 dark:border-[#3A6676]/30">
          <table className="w-full min-w-[760px] border-collapse text-left text-xs">
            <thead>
              <tr className="bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] text-[11px] font-bold uppercase text-slate-950 dark:from-[#102B2E] dark:to-[#122536] dark:text-[#F1F5F9]">
                {[t('Bài tập', 'Problem'), t('Ngôn ngữ', 'Language'), t('Trạng thái', 'Status'), t('Testcase', 'Testcases'), t('Thời điểm', 'Submitted At')].map((title, index) => (
                  <th key={index} className="border-b border-[#165B72]/20 px-3 py-3 dark:border-[#3A6676]/40 sm:px-4">{title}</th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#165B72]/10 font-medium text-slate-700 dark:divide-[#3A6676]/25 dark:text-[#D6E0E8]">
              {items.map((item) => (
                <tr
                  key={item.id}
                  role="button"
                  tabIndex={0}
                  aria-label={t(`Xem chi tiết bài nộp ${item.problem.title}`, `View submission details for ${item.problem.title}`)}
                  onClick={() => {
                    setDetail(null);
                    setSelectedId(item.id);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      setDetail(null);
                      setSelectedId(item.id);
                    }
                  }}
                  className="cursor-pointer transition-colors hover:bg-[#165B72]/5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[#165B72] dark:hover:bg-[#165B72]/12 dark:focus-visible:ring-[#65B6C6]"
                >
                  <td className="px-3 py-3.5 font-bold text-slate-900 dark:text-[#F1F5F9] sm:px-4">{item.problem.title}</td>
                  <td className="px-3 py-3.5 sm:px-4">{item.language}</td>
                  <td className="px-3 py-3.5 sm:px-4"><StatusBadge status={item.status} t={t} /></td>
                  <td className="px-3 py-3.5 sm:px-4">
                    {item.totalTestcases > 0
                      ? `${item.passed}/${item.totalTestcases} ${t('đúng', 'passed')} · ${item.completed} ${t('đã chấm', 'completed')}`
                      : t('Dữ liệu lịch sử cũ', 'Legacy history data')}
                  </td>
                  <td className="whitespace-nowrap px-3 py-3.5 text-slate-500 dark:text-[#A8B5C5] sm:px-4">{new Date(item.createdAt).toLocaleString('vi-VN')}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {totalItems > 0 && (
        <nav aria-label={t('Phân trang lịch sử', 'History pagination')} className="flex flex-col items-center justify-between gap-3 rounded-xl border-t border-[#165B72]/20 bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] px-4 py-3 text-xs text-slate-600 dark:border-[#3A6676]/40 dark:from-[#102B2E] dark:to-[#122536] dark:text-[#A8B5C5] sm:flex-row">
          <div className="flex items-center gap-2">
            <span>{t('Hiển thị', 'Show')}</span>
            <select
              value={itemsPerPage}
              onChange={(event) => {
                setItemsPerPage(Number(event.target.value));
                setPage(1);
              }}
              className="rounded-full border border-[#165B72]/20 bg-white px-3 py-1 font-semibold text-slate-700 outline-none focus:ring-2 focus:ring-[#165B72]/30 dark:border-[#3A6676]/40 dark:bg-[#101A2A] dark:text-[#F1F5F9] dark:focus:ring-[#65B6C6]/35"
            >
              {[5, 10, 20, 50].map((size) => <option key={size} value={size}>{size}</option>)}
            </select>
            <span>{t('bài/trang (Tổng ', 'per page (Total ')}<strong className="text-slate-900 dark:text-[#F1F5F9]">{totalItems}</strong>{t(' bài nộp)', ' submissions)')}</span>
          </div>

          <div className="flex items-center gap-1">
            <button type="button" onClick={() => setPage((value) => Math.max(value - 1, 1))} disabled={page === 1 || loading} className="rounded-full border border-[#165B72]/20 bg-white p-2 text-[#165B72] transition-colors hover:bg-[#165B72]/5 disabled:cursor-not-allowed disabled:opacity-40 dark:border-[#3A6676]/40 dark:bg-[#101A2A] dark:text-[#D6E8EE] dark:hover:bg-[#165B72]/15" title={t('Trang trước', 'Previous page')}><ChevronLeft className="h-4 w-4" /></button>
            {Array.from({ length: totalPages }, (_, index) => index + 1)
              .filter((pageNumber) => pageNumber === 1 || pageNumber === totalPages || Math.abs(pageNumber - page) <= 1)
              .map((pageNumber, index, pages) => (
                <span key={pageNumber} className="contents">
                  {index > 0 && pageNumber - pages[index - 1] > 1 && <span className="px-1 text-slate-400 dark:text-[#7C8DA3]">...</span>}
                  <button type="button" onClick={() => setPage(pageNumber)} disabled={loading} aria-current={page === pageNumber ? 'page' : undefined} className={`min-w-8 rounded-full border px-2.5 py-1.5 font-bold transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${page === pageNumber ? 'border-[#165B72] bg-[#165B72] text-white shadow-2xs dark:border-[#65B6C6]' : 'border-[#165B72]/20 bg-white text-slate-700 hover:bg-[#165B72]/5 dark:border-[#3A6676]/40 dark:bg-[#101A2A] dark:text-[#F1F5F9] dark:hover:bg-[#165B72]/15'}`}>{pageNumber}</button>
                </span>
              ))}
            <button type="button" onClick={() => setPage((value) => Math.min(value + 1, totalPages))} disabled={page === totalPages || loading} className="rounded-full border border-[#165B72]/20 bg-white p-2 text-[#165B72] transition-colors hover:bg-[#165B72]/5 disabled:cursor-not-allowed disabled:opacity-40 dark:border-[#3A6676]/40 dark:bg-[#101A2A] dark:text-[#D6E8EE] dark:hover:bg-[#165B72]/15" title={t('Trang kế tiếp', 'Next page')}><ChevronRight className="h-4 w-4" /></button>
          </div>
        </nav>
      )}

      {detail && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-[#080E19]/70 p-4 backdrop-blur-sm" role="dialog" aria-modal="true" aria-label={detail.problem.title}>
          <div className="max-h-[90vh] w-full max-w-4xl overflow-y-auto rounded-2xl border border-[#165B72]/20 bg-white shadow-xl dark:border-[#3A6676]/40 dark:bg-[#101A2A]">
            <header className="flex items-center justify-between gap-4 border-b border-[#165B72]/15 px-5 py-4 dark:border-[#3A6676]/30 sm:px-6">
              <div>
                <h3 className="font-bold text-slate-900 dark:text-[#F1F5F9]">{detail.problem.title}</h3>
                <p className="mt-1 text-xs text-slate-500 dark:text-[#A8B5C5]">{new Date(detail.createdAt).toLocaleString('vi-VN')}</p>
              </div>
              <button type="button" aria-label={t('Đóng', 'Close')} onClick={() => { setDetail(null); setSelectedId(null); }} className="rounded-full p-2 text-slate-600 transition-colors hover:bg-[#165B72]/5 dark:text-[#A8B5C5] dark:hover:bg-[#165B72]/15"><X className="h-5 w-5" /></button>
            </header>

            <div className="space-y-5 p-4 sm:p-6">
              <div className="flex flex-wrap items-center gap-3">
                <StatusBadge status={detail.status} t={t} />
                <span className="text-xs text-slate-500 dark:text-[#A8B5C5]">{detail.passed}/{detail.totalTestcases} {t('testcase đúng', 'testcases passed')}</span>
              </div>

              <div className="overflow-x-auto rounded-xl border border-[#165B72]/15 dark:border-[#3A6676]/30">
                <table className="w-full min-w-[680px] border-collapse text-xs">
                  <thead>
                    <tr className="bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] text-left font-bold text-slate-950 dark:from-[#102B2E] dark:to-[#122536] dark:text-[#F1F5F9]">
                      {[t('Testcase', 'Testcase'), t('Trạng thái', 'Status'), 'Input', t('Output', 'Output'), t('Thông báo', 'Message')].map((label) => <th key={label} className="border-b border-[#165B72]/20 px-3 py-3 dark:border-[#3A6676]/40">{label}</th>)}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#165B72]/10 text-slate-700 dark:divide-[#3A6676]/25 dark:text-[#D6E0E8]">
                    {detail.results.map((item) => (
                      <tr key={item.id} className="align-top">
                        <td className="px-3 py-3">#{item.number} {item.isHidden ? t('(ẩn)', '(hidden)') : t('(công khai)', '(public)')}</td>
                        <td className="px-3 py-3"><StatusBadge status={item.status} t={t} /></td>
                        <td className="px-3 py-3"><pre className="whitespace-pre-wrap font-mono text-xs">{item.input || '—'}</pre></td>
                        <td className="px-3 py-3"><pre className="whitespace-pre-wrap font-mono text-xs">{item.output || (item.isHidden ? t('Output ẩn', 'Hidden output') : '—')}</pre></td>
                        <td className="max-w-xs whitespace-pre-wrap px-3 py-3">{item.errorLog || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div>
                <h4 className="mb-2 text-sm font-bold text-slate-900 dark:text-[#F1F5F9]">{t('Mã nguồn', 'Source Code')}</h4>
                <pre className="max-h-96 overflow-auto whitespace-pre-wrap rounded-xl border border-[#3A6676]/30 bg-[#080E19] p-4 font-mono text-xs text-slate-100">{detail.sourceCode}</pre>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
