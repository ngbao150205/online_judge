import {
  AlertCircle,
  CheckCircle2,
  Clock3,
  Cpu,
  Loader2,
  Sparkles,
  XCircle,
} from 'lucide-react';

import type {
  RunResult,
  WorkspaceTab,
} from '../types';

import { ConsoleTabs } from './ConsoleTabs';
import { useLanguage } from '../../../context/LanguageContext';

interface WorkspaceConsoleProps {
  activeTab: WorkspaceTab;

  collapsed: boolean;

  onTabChange: (
    tab: WorkspaceTab
  ) => void;

  customInput: string;

  publicInputs?: string[];

  onCustomInputChange: (
    value: string
  ) => void;

  runResult: RunResult | null;

  aiSuggestion: string;

  onAIDebug?: () => void;

  loading?: boolean;

  onToggleCollapsed: () => void;

}

const isSuccessStatus = (
  status?: string
) => {
  if (!status) return false;

  return [
    'COMPLETED',
    'SUCCESS',
    'ACCEPTED',
    'PASSED',
  ].includes(
    status.toUpperCase()
  );
};

const isErrorStatus = (
  status?: string
) => {
  if (!status) return false;

  return [
    'ERROR',
    'FAILED',
    'COMPILE_ERROR',
    'RUNTIME_ERROR',
    'TIMEOUT',
    'WRONG_ANSWER',
  ].includes(
    status.toUpperCase()
  );
};

const getStatusClass = (status?: string) => {
  if (isSuccessStatus(status)) {
    return 'border-emerald-600/25 bg-emerald-500/15 text-emerald-800 dark:text-emerald-300';
  }
  if (isErrorStatus(status)) {
    return 'border-rose-500/65 bg-[#131E31] text-white dark:bg-rose-500/15 dark:text-rose-300';
  }
  return 'border-amber-500/30 bg-amber-500/15 text-amber-800 dark:text-amber-300';
};

const getStatusLabel = (status: string, t: (vi: string, en: string) => string) => {
  const labels: Record<string, string> = {
    AC: t('Chấp nhận', 'Accepted'),
    ACCEPTED: t('Chấp nhận', 'Accepted'),
    COMPLETED: t('Hoàn tất', 'Completed'),
    SUCCESS: t('Thành công', 'Success'),
    PASSED: t('Đạt', 'Passed'),
    PENDING: t('Đang chờ', 'Pending'),
    RUNNING: t('Đang chạy', 'Running'),
    EXECUTING: t('Đang thực thi', 'Executing'),
    IN_PROGRESS: t('Đang xử lý', 'In progress'),
    ERROR: t('Lỗi', 'Error'),
    FAILED: t('Thất bại', 'Failed'),
    CE: t('Lỗi biên dịch', 'Compile error'),
    COMPILE_ERROR: t('Lỗi biên dịch', 'Compile error'),
    RE: t('Lỗi thực thi', 'Runtime error'),
    RUNTIME_ERROR: t('Lỗi thực thi', 'Runtime error'),
    TLE: t('Vượt giới hạn thời gian', 'Time limit exceeded'),
    TIMEOUT: t('Hết thời gian', 'Timed out'),
    MLE: t('Vượt giới hạn bộ nhớ', 'Memory limit exceeded'),
    WA: t('Sai kết quả', 'Wrong answer'),
    WRONG_ANSWER: t('Sai kết quả', 'Wrong answer'),
  };

  return labels[status.toUpperCase()] ?? status;
};

export const WorkspaceConsole = ({
  activeTab,
  collapsed,
  onTabChange,
  customInput,
  publicInputs = [],
  onCustomInputChange,
  runResult,
  aiSuggestion,
  onAIDebug,
  loading = false,
  onToggleCollapsed,
}: WorkspaceConsoleProps) => {
  const { t } = useLanguage();

  return (
    <div className="flex h-full min-h-0 flex-col bg-white text-slate-900 dark:bg-[#131D2E] dark:text-[#F1F5F9]">
      <ConsoleTabs
  activeTab={activeTab}
  collapsed={collapsed}
  onTabChange={onTabChange}
  onAIDebug={onAIDebug}
  onToggleCollapsed={onToggleCollapsed}
/>

      <div className="min-h-0 flex-1 overflow-auto">

        {/* =========================================
            CUSTOM INPUT
        ========================================= */}
        {activeTab === 'input' && (
  <div className="h-full p-4 flex flex-col">

    {/* TESTCASE PUBLIC */}
    {publicInputs.length > 0 && (
      <div className="mb-4 space-y-2">

        <h4 className="text-sm font-semibold text-slate-900 dark:text-[#F1F5F9]">
          {t('Testcase công khai', 'Public test cases')}
        </h4>

        <p className="text-xs text-slate-500 dark:text-[#A8B5C5]">
          {t('Chọn testcase để nạp nhanh dữ liệu vào.', 'Select a test case to load its input.')}
        </p>


        <div className="space-y-2">
          {publicInputs.map((input, index) => (
            <button
              key={index}
              type="button"
              onClick={() =>
                onCustomInputChange(input)
              }
              className="
              w-full
              text-left
              rounded-lg
              border
              border-[#165B72]/20 dark:border-slate-800
              bg-[#F5F9FA] dark:bg-[#131D2E]
              hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/15
              p-3
              transition
              "
            >

              <div className="
                text-xs
                font-semibold
                text-slate-500 dark:text-[#A8B5C5]
                mb-1
              ">
                {t('Đầu vào', 'Input')} #{index + 1}
              </div>


              <pre
                className="
                font-mono
                text-sm
                text-slate-900 dark:text-[#F1F5F9]
                whitespace-pre-wrap
                "
              >
                {input}
              </pre>

            </button>
          ))}
        </div>

      </div>
    )}


    {/* CUSTOM INPUT */}
    <div className="flex-1 flex flex-col">

      <div className="mb-3">

        <h3 className="text-sm font-semibold text-slate-900 dark:text-[#F1F5F9]">
          {t('Dữ liệu tùy chỉnh', 'Custom Input')}
        </h3>

        <p className="text-xs text-slate-500 dark:text-[#A8B5C5] mt-1">
          {t('Nhập dữ liệu đầu vào để chạy thử chương trình.', 'Enter input data to run your program.')}
        </p>

      </div>


      <textarea
        value={customInput}
        onChange={(event) =>
          onCustomInputChange(
            event.target.value
          )
        }
        spellCheck={false}
        className="
        flex-1
        min-h-[160px]
        w-full
        resize-none
        rounded-lg
        border
        border-[#165B72]/20 dark:border-slate-800
        bg-[#F5F9FA] dark:bg-[#131D2E]
        p-4
        font-mono
        text-sm
        text-slate-900 dark:text-[#F1F5F9]
        outline-none
        focus:border-[#165B72] dark:focus:border-[#38BDF8]
        focus:bg-white dark:focus:bg-[#131D2E]
        transition
        "
      />

    </div>

  </div>
)}

        {/* =========================================
            RESULT
        ========================================= */}
        {activeTab === 'result' && (
          <div className="h-full p-4">

            {/* Loading */}
            {loading && (
              <div className="h-full flex items-center justify-center">
                <div className="text-center">
                  <Loader2
                    size={28}
                    className="animate-spin mx-auto text-slate-500 dark:text-[#A8B5C5]"
                  />

                  <p className="mt-3 text-sm text-slate-600 dark:text-[#A8B5C5]">
                    {t('Đang thực thi chương trình...', 'Running your program...')}
                  </p>

                  <p className="mt-1 text-xs text-slate-400 dark:text-[#7C8DA3]">
                    {t('Vui lòng chờ kết quả.', 'Please wait for the result.')}
                  </p>
                </div>
              </div>
            )}

            {/* Empty */}
            {!loading && !runResult && (
              <div className="h-full flex items-center justify-center">
                <div className="text-center text-slate-400 dark:text-[#7C8DA3]">
                  <AlertCircle
                    size={32}
                    className="mx-auto mb-3"
                  />

                  <p className="text-sm">
                    {t('Chưa có kết quả.', 'No results yet.')}
                  </p>

                  <p className="text-xs mt-1">
                    {t('Nhấn "Chạy thử" để thực thi code.', 'Select "Run" to execute your code.')}
                  </p>
                </div>
              </div>
            )}

            {/* Result */}
            {!loading && runResult && (
              <div className="space-y-4">

                {/* =========================================
                    OVERALL STATUS
                ========================================= */}
                <div className="flex items-center justify-between gap-4">

                  <div className="flex items-center gap-3">

                    {isSuccessStatus(
                      runResult.status
                    ) ? (
                      <div className="h-9 w-9 rounded-full bg-emerald-500/15 dark:bg-emerald-400/15 flex items-center justify-center">
                        <CheckCircle2
                          size={19}
                          className="text-emerald-700 dark:text-emerald-300"
                        />
                      </div>
                    ) : isErrorStatus(
                        runResult.status
                      ) ? (
                        <div className="h-9 w-9 rounded-full bg-rose-500/15 dark:bg-rose-500/15 flex items-center justify-center">
                          <XCircle
                            size={19}
                            className="text-rose-700 dark:text-rose-300"
                          />
                        </div>
                      ) : (
                        <div className="h-9 w-9 rounded-full bg-[#E8F1F4] dark:bg-[#131D2E] flex items-center justify-center">
                          <AlertCircle
                            size={19}
                            className="text-slate-500 dark:text-[#A8B5C5]"
                          />
                        </div>
                      )}

                    <div>
                      <div className="text-xs text-slate-500 dark:text-[#A8B5C5]">
                        {t('Trạng thái', 'Status')}
                      </div>

                      <div className={`mt-1 inline-flex rounded-full border px-2.5 py-1 text-xs font-bold ${getStatusClass(runResult.status)}`}>
                        {getStatusLabel(runResult.status, t)}
                      </div>
                    </div>
                  </div>
                </div>

                {/* =========================================
                    PROBLEM TESTCASE SUMMARY
                ========================================= */}
                {runResult.results &&
                  runResult.results.length > 0 && (
                    <div className="rounded-lg border border-[#165B72]/20 dark:border-slate-800 overflow-hidden">

                      <div className="px-4 py-3 border-b border-[#165B72]/20 dark:border-slate-800 bg-[#F5F9FA] dark:bg-[#131D2E]">
                        <div className="flex items-center justify-between">

                          <span className="text-sm font-semibold text-slate-900 dark:text-[#F1F5F9]">
                            {t('Kết quả testcase', 'Test case results')}
                          </span>

                          <div className="flex items-center gap-3 text-xs">
                            <span className="text-slate-500 dark:text-[#A8B5C5]">
                              {runResult.completed ?? 0}/
                              {runResult.total ??
                                runResult.results.length}
                            </span>

                            <span className="text-emerald-700 dark:text-emerald-300 font-medium">
                              {runResult.passed ?? 0} {t('đạt', 'passed')}
                            </span>

                            <span className="text-rose-700 dark:text-rose-300 font-medium">
                              {runResult.failed ?? 0} {t('lỗi', 'failed')}
                            </span>
                          </div>
                        </div>
                      </div>

                      <div className="divide-y divide-[#165B72]/10 dark:divide-slate-800">
                        {runResult.results.map(
                          (testcase, index) => {

                            const allPassed =
                            runResult.failed === 0 &&
                            runResult.completed === runResult.total;

                            const passed =
                              isSuccessStatus(
                                testcase.status
                              );

                            const failed =
                              isErrorStatus(
                                testcase.status
                              );

                            return (
                              <div
                                key={
                                  testcase.testcaseId ||
                                  index
                                }
                                className="px-4 py-3"
                              >
                                <div className="flex items-center justify-between gap-4">

                                  <div className="flex items-center gap-3">

                                    {passed ? (
                                      <CheckCircle2
                                        size={18}
                                        className="text-emerald-700 dark:text-emerald-300 shrink-0"
                                      />
                                    ) : failed ? (
                                      <XCircle
                                        size={18}
                                        className="text-rose-700 dark:text-rose-300 shrink-0"
                                      />
                                    ) : (
                                      <AlertCircle
                                        size={18}
                                        className="text-slate-400 dark:text-[#7C8DA3] shrink-0"
                                      />
                                    )}

                                    <div>
                                      <div className="text-sm font-medium text-slate-900 dark:text-[#F1F5F9]">
                                        {t('Testcase', 'Test case')} {index + 1}

                                        {testcase.isHidden && (
                                            <span className="
                                            ml-2
                                            text-xs
                                            text-slate-400 dark:text-[#7C8DA3]
                                            ">
                                            ({t('Ẩn', 'Hidden')})
                                            </span>
                                        )}
                                        </div>

                                      <div className="text-xs text-slate-400 dark:text-[#7C8DA3] font-mono">
                                        {testcase.testcaseId}
                                      </div>
                                    </div>
                                  </div>

                                  <div className="flex items-center gap-4">

                                    <span
                                      className={`text-xs font-semibold ${
                                        passed
                                          ? 'text-emerald-700 dark:text-emerald-300'
                                          : failed
                                          ? 'text-rose-700 dark:text-rose-300'
                                          : 'text-slate-500 dark:text-[#A8B5C5]'
                                      }`}
                                    >
                                      {getStatusLabel(testcase.status, t)}
                                    </span>

                                    <span className="text-xs text-slate-500 dark:text-[#A8B5C5] flex items-center gap-1">
                                      <Clock3 size={13} />
                                      {testcase.executionTime} ms
                                    </span>
                                  </div>
                                </div>

                                {/* Testcase output/error */}
                                {testcase.input && (
                                <div className="mt-3 ml-7">

                                    <div className="text-xs font-semibold text-slate-600 dark:text-[#A8B5C5] mb-1">
                                    {t('Dữ liệu vào', 'Input')}
                                    </div>

                                    <pre
                                    className="
                                    max-h-[120px]
                                    overflow-auto
                                    rounded-md
                                    bg-[#E8F1F4] dark:bg-[#131D2E]
                                    text-slate-900 dark:text-[#F1F5F9]
                                    p-3
                                    font-mono
                                    text-xs
                                    whitespace-pre-wrap
                                    "
                                    >
                                    {testcase.input}
                                    </pre>

                                </div>
                                )}


                                {/* Testcase output/error */}
                                {
                                (
                                !testcase.isHidden ||
                                allPassed
                                ) &&
                                (
                                testcase.output ||
                                testcase.error ||
                                testcase.status === 'WA' ||
                                testcase.status === 'WRONG_ANSWER'
                                ) && (

                                <div className="mt-3 ml-7">

                                <div className="text-xs font-semibold text-slate-600 dark:text-[#A8B5C5] mb-1">
                                    {testcase.error
                                    ? t('Lỗi', 'Error')
                                    : t('Kết quả', 'Output')}
                                </div>


                                <pre
                                    className="
                                    max-h-[180px]
                                    overflow-auto
                                    rounded-md
                                    bg-[#0B111D]
                                    text-slate-100
                                    p-3
                                    font-mono
                                    text-xs
                                    whitespace-pre-wrap
                                    "
                                >
                                    {
                                    testcase.error ||
                                    testcase.output ||
                                    t('(Không có kết quả)', '(No output)')
                                    }
                                </pre>

                                </div>

                                )}
                              </div>
                            );
                          }
                        )}
                      </div>
                    </div>
                  )}

                {/* =========================================
                    NORMAL / SANDBOX OUTPUT
                ========================================= */}
                {(!runResult.results ||
                  runResult.results.length === 0) && (
                  <div>
                    <div className="flex items-center justify-between mb-2">
                      <span className="text-xs font-semibold text-slate-700 dark:text-[#D6E0E8]">
                        {t('ĐẦU RA CHUẨN / NHẬT KÝ CONSOLE', 'STANDARD OUTPUT / CONSOLE LOG')}
                      </span>
                    </div>

                    <pre className="min-h-[140px] max-h-[450px] overflow-auto rounded-lg bg-[#0B111D] text-slate-100 p-4 font-mono text-sm whitespace-pre-wrap">
                      {runResult.stdout ||
                        t('(Không có kết quả)', '(No output)')}
                    </pre>
                  </div>
                )}

                <div className="flex justify-end gap-4 border-t border-[#165B72]/15 pt-3 text-xs text-slate-500 dark:border-slate-800 dark:text-[#A8B5C5]">
                  {runResult.executionTime && <span className="flex items-center gap-1.5"><Clock3 size={14} />{t('Thời gian', 'Time')}: {runResult.executionTime}</span>}
                  {runResult.memoryUsed && <span className="flex items-center gap-1.5"><Cpu size={14} />{t('Bộ nhớ', 'Memory')}: {runResult.memoryUsed}</span>}
                </div>
              </div>
            )}
          </div>
        )}

        {/* =========================================
            AI
        ========================================= */}
        {activeTab === 'ai' && (
          <div className="h-full p-4 overflow-auto">

            <div className="flex items-center gap-3 mb-5">
              <div className="flex h-9 w-9 items-center justify-center rounded-xl border border-amber-500/30 bg-amber-500/15 text-amber-700 dark:text-amber-300">
                <Sparkles size={17} />
              </div>

              <div>
                <h3 className="text-sm font-semibold text-slate-900 dark:text-[#F1F5F9]">
                  {t('Trợ giảng AI', 'AI Assistant')}
                </h3>

                <p className="text-xs text-slate-500 dark:text-[#A8B5C5]">
                  {t('Phân tích code và giải thích lỗi.', 'Analyze code and explain errors.')}
                </p>
              </div>
            </div>

            {!aiSuggestion && (
              <div className="rounded-lg border border-[#165B72]/20 dark:border-slate-800 bg-[#F5F9FA] dark:bg-[#131D2E] p-5 text-center">

                <Sparkles
                  size={28}
                  className="mx-auto mb-3 text-amber-600 dark:text-amber-300"
                />

                <p className="text-sm text-slate-600 dark:text-[#A8B5C5]">
                  {t('Chưa có phân tích từ AI.', 'No AI analysis yet.')}
                </p>

                <p className="text-xs text-slate-400 dark:text-[#7C8DA3] mt-1">
                  {t('Chạy code trước, sau đó mở tab Trợ giảng AI để phân tích.', 'Run your code first, then open the AI Assistant tab for analysis.')}
                </p>
              </div>
            )}

            {aiSuggestion && (
              <div className="rounded-lg border border-[#165B72]/20 dark:border-slate-800 bg-[#F5F9FA] dark:bg-[#131D2E] p-4">

                <div className="flex items-center gap-2 mb-3">
                  <Sparkles size={15} className="text-amber-600 dark:text-amber-300" />

                  <span className="text-sm font-semibold text-slate-900 dark:text-[#F1F5F9]">
                    {t('Gợi ý từ AI', 'AI suggestions')}
                  </span>
                </div>

                <div className="text-sm text-slate-700 dark:text-[#D6E0E8] leading-6 whitespace-pre-wrap">
                  {aiSuggestion}
                </div>
              </div>
            )}
          </div>
        )}

      </div>
    </div>
  );
};

export default WorkspaceConsole;
