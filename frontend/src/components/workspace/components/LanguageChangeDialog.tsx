import { AlertTriangle } from 'lucide-react';
import { useLanguage } from '../../../context/LanguageContext';

interface LanguageChangeDialogProps {
  onCancel: () => void;
  onConfirm: () => void;
}

export const LanguageChangeDialog = ({
  onCancel,
  onConfirm,
}: LanguageChangeDialogProps) => {
  const { t } = useLanguage();

  return (
  <div
    className="fixed inset-0 z-[70] flex items-center justify-center bg-slate-950/50 p-4 backdrop-blur-sm"
    onMouseDown={(event) => {
      if (event.target === event.currentTarget) onCancel();
    }}
    onKeyDown={(event) => {
      if (event.key === 'Escape') onCancel();
    }}
  >
    <section
      role="alertdialog"
      aria-modal="true"
      aria-labelledby="language-change-title"
      aria-describedby="language-change-description"
      className="w-full max-w-sm rounded-2xl border border-[#165B72]/20 bg-white p-5 text-slate-900 shadow-2xl dark:border-slate-700 dark:bg-[#131D2E] dark:text-[#F1F5F9]"
    >
      <div className="mb-3 flex items-center gap-3">
        <span className="flex h-9 w-9 items-center justify-center rounded-full bg-amber-500/15 text-amber-700 dark:text-amber-300">
          <AlertTriangle className="h-4 w-4" />
        </span>
        <h2 id="language-change-title" className="text-base font-bold">
          {t('Đổi ngôn ngữ?', 'Change language?')}
        </h2>
      </div>

      <p id="language-change-description" className="text-sm leading-6 text-slate-600 dark:text-[#C3CFDA]">
        {t('Đổi ngôn ngữ sẽ làm mất code hiện tại. Bạn có muốn tiếp tục không?', 'Changing the language will erase your current code. Do you want to continue?')}
      </p>

      <div className="mt-5 flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          autoFocus
          className="rounded-full border border-[#165B72]/20 bg-white px-4 py-2 text-xs font-bold text-[#165B72] transition hover:bg-[#165B72]/5 dark:border-slate-700 dark:bg-[#101A2A] dark:text-[#D6E8EE] dark:hover:bg-slate-800"
        >
          {t('Hủy', 'Cancel')}
        </button>
        <button
          type="button"
          onClick={onConfirm}
          className="rounded-full bg-[#165B72] px-4 py-2 text-xs font-bold text-white transition hover:bg-[#15576E] dark:bg-[#2684B8] dark:hover:bg-[#38BDF8]"
        >
          {t('Đồng ý', 'Continue')}
        </button>
      </div>
    </section>
  </div>
  );
}

export default LanguageChangeDialog;
