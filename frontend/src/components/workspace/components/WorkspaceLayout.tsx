import { useRef, useState } from 'react';
import { GripHorizontal } from 'lucide-react';
import { useLanguage } from '../../../context/LanguageContext';
import type {
  RunResult,
  SubmissionResult,
  WorkspaceTab,
} from '../types';
import { WorkspaceHeader } from './WorkspaceHeader';
import { CodeEditor } from './CodeEditor';
import { WorkspaceConsole } from './WorkspaceConsole';

interface WorkspaceLayoutProps {
  isSandbox?: boolean;
  title: string;
  difficulty?: string;
  language: string;
  code: string;
  customInput: string;
  publicInputs?: string[];
  activeTab: WorkspaceTab;
  runResult: RunResult | SubmissionResult | null;
  aiSuggestion: string;
  loading?: boolean;
  onLanguageChange: (language: string) => void;
  onCodeChange: (code: string) => void;
  onCustomInputChange: (value: string) => void;
  onTabChange: (tab: WorkspaceTab) => void;
  onRun: () => void;
  onSubmit?: () => void;
  onAIDebug?: () => void;
  onOpenProblem?: () => void;
  onBack: () => void;
}

export const WorkspaceLayout = ({
  isSandbox = false,
  title,
  difficulty,
  language,
  code,
  customInput,
  publicInputs = [],
  activeTab,
  runResult,
  aiSuggestion,
  loading = false,
  onLanguageChange,
  onCodeChange,
  onCustomInputChange,
  onTabChange,
  onRun,
  onSubmit,
  onAIDebug,
  onOpenProblem,
  onBack,
}: WorkspaceLayoutProps) => {
  const { t } = useLanguage();
  const [consoleCollapsed, setConsoleCollapsed] = useState(false);
  const [consoleHeight, setConsoleHeight] = useState<number | null>(null);
  const mainRef = useRef<HTMLElement>(null);

  const clampConsoleHeight = (height: number) => {
    const main = mainRef.current;
    if (!main) return height;

    const availableHeight = main.clientHeight - 24;
    const minHeight = 160;
    const maxHeight = Math.max(minHeight, availableHeight - 150);
    return Math.min(maxHeight, Math.max(minHeight, height));
  };

  const resizeConsole = (clientY: number) => {
    const main = mainRef.current;
    if (!main) return;

    const bounds = main.getBoundingClientRect();
    const nextHeight = bounds.bottom - clientY - 8;

    setConsoleHeight(clampConsoleHeight(nextHeight));
  };

  const adjustConsoleHeight = (amount: number) => {
    const currentHeight = consoleHeight ?? Math.round(window.innerHeight * 0.36);
    setConsoleHeight(clampConsoleHeight(currentHeight + amount));
  };

  return (
    <div className="fixed inset-0 z-40 flex h-screen w-screen flex-col overflow-hidden bg-[#F5F9FA] text-slate-900 transition-colors duration-200 dark:bg-[#0D1522] dark:text-[#F1F5F9]">
      <WorkspaceHeader
        isSandbox={isSandbox}
        title={title}
        difficulty={difficulty}
        language={language}
        loading={loading}
        onLanguageChange={onLanguageChange}
        onRun={onRun}
        onSubmit={onSubmit}
        onOpenProblem={onOpenProblem}
        onBack={onBack}
      />

      <main ref={mainRef} className="flex min-h-0 flex-1 flex-col gap-2 p-2">
        <section className="min-h-[140px] min-w-0 flex-1 overflow-hidden rounded-xl border border-[#165B72]/20 bg-[#0B111D] shadow-2xs dark:border-slate-800">
          <CodeEditor language={language} value={code} onChange={onCodeChange} />
        </section>

        {!consoleCollapsed && (
          <div
            role="separator"
            aria-label={t('Kéo để thay đổi chiều cao editor và terminal', 'Drag to resize the editor and terminal')}
            aria-orientation="horizontal"
            aria-valuenow={consoleHeight ?? undefined}
            tabIndex={0}
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId);
              resizeConsole(event.clientY);
            }}
            onPointerMove={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                resizeConsole(event.clientY);
              }
            }}
            onPointerUp={(event) => {
              if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                event.currentTarget.releasePointerCapture(event.pointerId);
              }
            }}
            onKeyDown={(event) => {
              if (event.key === 'ArrowUp') {
                event.preventDefault();
                adjustConsoleHeight(24);
              } else if (event.key === 'ArrowDown') {
                event.preventDefault();
                adjustConsoleHeight(-24);
              }
            }}
            className="group flex h-2 shrink-0 cursor-row-resize touch-none items-center justify-center rounded-full outline-none hover:bg-[#165B72]/10 focus-visible:bg-[#165B72]/15 dark:hover:bg-[#38BDF8]/10 dark:focus-visible:bg-[#38BDF8]/15"
          >
            <GripHorizontal className="h-4 w-8 text-[#165B72]/45 transition-colors group-hover:text-[#165B72] dark:text-[#38BDF8]/45 dark:group-hover:text-[#38BDF8]" />
          </div>
        )}

        <section
          className={`w-full shrink-0 overflow-hidden rounded-xl border border-[#165B72]/20 bg-white shadow-2xs dark:border-slate-800 dark:bg-[#131D2E] ${consoleCollapsed ? 'h-11' : 'min-h-40'}`}
          style={!consoleCollapsed ? { height: consoleHeight ? `${consoleHeight}px` : '36vh' } : undefined}
        >
          <WorkspaceConsole
            activeTab={activeTab}
            onTabChange={onTabChange}
            customInput={customInput}
            publicInputs={publicInputs}
            onCustomInputChange={onCustomInputChange}
            runResult={runResult}
            aiSuggestion={aiSuggestion}
            onAIDebug={onAIDebug}
            loading={loading}
            collapsed={consoleCollapsed}
            onToggleCollapsed={() => setConsoleCollapsed((collapsed) => !collapsed)}
          />
        </section>
      </main>
    </div>
  );
};

export default WorkspaceLayout;
