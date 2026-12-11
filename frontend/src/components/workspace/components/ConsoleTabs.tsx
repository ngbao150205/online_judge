import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Sparkles,
  Terminal,
} from 'lucide-react';
import type { WorkspaceTab } from '../types';
import { useLanguage } from '../../../context/LanguageContext';

interface ConsoleTabsProps {
  activeTab: WorkspaceTab;
  collapsed: boolean;
  onTabChange: (tab: WorkspaceTab) => void;
  onAIDebug?: () => void;
  onToggleCollapsed: () => void;
}

const tabClass = (active: boolean) => `inline-flex h-full shrink-0 items-center gap-2 border-b-2 px-3 text-xs font-semibold transition-colors sm:px-4 ${active ? 'border-[#165B72] text-[#165B72] dark:border-[#38BDF8] dark:text-[#38BDF8]' : 'border-transparent text-slate-500 hover:text-[#165B72] dark:text-[#A8B5C5] dark:hover:text-[#D6E8EE]'}`;

export const ConsoleTabs = ({
  activeTab,
  collapsed,
  onTabChange,
  onAIDebug,
  onToggleCollapsed,
}: ConsoleTabsProps) => {
  const { t } = useLanguage();

  return (
  <div className="flex h-11 shrink-0 items-center justify-between border-b border-[#165B72]/20 px-2 dark:border-slate-800 bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] dark:from-[#102B2E] dark:to-[#122536]">
    <div role="tablist" aria-label={t('Bảng điều khiển Workspace', 'Workspace console')} className="flex h-full min-w-0 items-center">
      <button type="button" role="tab" aria-selected={activeTab === 'input'} onClick={() => onTabChange('input')} className={tabClass(activeTab === 'input')}>
        <Terminal className="h-4 w-4" />
        <span>{t('Dữ liệu tùy chỉnh', 'Custom Input')}</span>
      </button>
      <button type="button" role="tab" aria-selected={activeTab === 'result'} onClick={() => onTabChange('result')} className={tabClass(activeTab === 'result')}>
        <CheckCircle2 className="h-4 w-4" />
        <span>{t('Kết quả thực thi', 'Execution results')}</span>
      </button>
      <button type="button" role="tab" aria-selected={activeTab === 'ai'} onClick={() => onAIDebug ? onAIDebug() : onTabChange('ai')} className={tabClass(activeTab === 'ai')}>
        <Sparkles className="h-4 w-4 text-amber-500 dark:text-amber-300" />
        <span>{t('Trợ giảng AI', 'AI Assistant')}</span>
      </button>
    </div>
    <button type="button" onClick={onToggleCollapsed} aria-label={collapsed ? t('Hiện terminal', 'Show terminal') : t('Ẩn terminal', 'Hide terminal')} aria-expanded={!collapsed} title={collapsed ? t('Hiện terminal', 'Show terminal') : t('Ẩn terminal', 'Hide terminal')} className="ml-2 inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-slate-600 transition-colors hover:bg-[#165B72]/5 dark:text-[#D6E0E8] dark:hover:bg-[#165B72]/15">
      {collapsed ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
    </button>
  </div>
  );
};

export default ConsoleTabs;
