import { API_BASE_URL } from '../config/api';
import { useState } from 'react';
import SubmissionHistory from '../components/SubmissionHistory';
import PlaygroundHistory from '../components/PlaygroundHistory';
import { useLanguage } from '../context/LanguageContext';

export default function SubmissionHistoryPage() {
  const [activeTab, setActiveTab] = useState<'submissions' | 'playground'>('submissions');
  const { t } = useLanguage() as any;

  return (
    <main className="min-h-screen w-full bg-[#F5F9FA] p-4 text-slate-900 transition-colors duration-200 dark:bg-[#0B1220] dark:text-[#F1F5F9] sm:p-6 font-sans">
      <div role="tablist" aria-label={t('Loại lịch sử', 'History type')} className="mb-5 inline-flex flex-wrap gap-1 rounded-full border border-[#165B72]/20 bg-white p-1 dark:border-[#3A6676]/40 dark:bg-[#101A2A]">
        <button type="button" role="tab" aria-selected={activeTab === 'submissions'} onClick={() => setActiveTab('submissions')} className={`rounded-full px-4 py-2 text-xs font-bold transition-colors ${activeTab === 'submissions' ? 'bg-[#165B72] text-white shadow-2xs' : 'text-slate-600 hover:bg-[#165B72]/5 dark:text-[#A8B5C5] dark:hover:bg-[#165B72]/15'}`}>
          {t('Bài nộp chính thức', 'Official submissions')}
        </button>
        <button type="button" role="tab" aria-selected={activeTab === 'playground'} onClick={() => setActiveTab('playground')} className={`rounded-full px-4 py-2 text-xs font-bold transition-colors ${activeTab === 'playground' ? 'bg-[#165B72] text-white shadow-2xs' : 'text-slate-600 hover:bg-[#165B72]/5 dark:text-[#A8B5C5] dark:hover:bg-[#165B72]/15'}`}>
          Playground
        </button>
      </div>
      {activeTab === 'submissions'
        ? <SubmissionHistory apiBaseUrl={API_BASE_URL} />
        : <PlaygroundHistory />}
    </main>
  );
}
