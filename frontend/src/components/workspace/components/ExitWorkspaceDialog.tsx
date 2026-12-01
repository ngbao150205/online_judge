import { AlertTriangle } from 'lucide-react';
import { useLanguage } from '../../../context/LanguageContext';

interface ExitWorkspaceDialogProps {
  onStay: () => void;
  onExit: () => void;
}

export const ExitWorkspaceDialog = ({ onStay, onExit }: ExitWorkspaceDialogProps) => {
  const { t } = useLanguage();

  return (
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onStay();
      }}
      onKeyDown={(event) => {
        if (event.key === 'Escape') onStay();
      }}
    >
      <section
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="exit-workspace-title"
        aria-describedby="exit-workspace-description"
        className="w-full max-w-sm rounded-2xl border border-[#165B72]/20 bg-white p-5 text-slate-900 shadow-2xl dark:border-slate-700 dark:bg-[#131D2E] dark:text-[#F1F5F9]"
      >
        <div className="mb-3 flex items-center gap-3">
          <span className="flex h-9 w-9 items-center justify-center rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300">
            <AlertTriangle className="h-4 w-4" />
          </span>
          <h2 id="exit-workspace-title" className="text-base font-bold">
          {t('Thoát Workspace?', 'Leave workspace?')}
          </h2>
        </div>

        <p id="exit-workspace-description" className="text-sm leading-6 text-slate-600 dark:text-[#C3CFDA]">
          {t('Bạn sẽ mất toàn bộ code hiện tại nếu thoát.', 'Your current code will be lost if you leave.')}
        </p>

        <div className="mt-5 flex justify-end gap-2">
          <button
            type="button"
            onClick={onStay}
            autoFocus
            className="rounded-full border border-[#165B72]/20 bg-white px-4 py-2 text-xs font-bold text-[#165B72] transition hover:bg-[#165B72]/5 dark:border-slate-700 dark:bg-[#101A2A] dark:text-[#D6E8EE] dark:hover:bg-slate-800"
          >
            {t('Ở lại', 'Stay')}
          </button>
          <button
            type="button"
            onClick={onExit}
            className="rounded-full bg-rose-700 px-4 py-2 text-xs font-bold text-white transition hover:bg-rose-800 dark:bg-rose-600 dark:hover:bg-rose-500"
          >
            {t('Thoát', 'Leave')}
          </button>
        </div>
      </section>
    </div>
  );
};

export default ExitWorkspaceDialog;
