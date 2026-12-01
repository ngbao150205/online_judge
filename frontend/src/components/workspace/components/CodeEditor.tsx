import { useState } from 'react';
import Editor from '@monaco-editor/react';
import { Moon, Sun } from 'lucide-react';
import { useLanguage } from '../../../context/LanguageContext';

interface CodeEditorProps {
  language: string;
  value: string;

  onChange: (
    value: string
  ) => void;
}

const getMonacoLanguage = (
  language: string
) => {
  switch (language) {
    case 'cpp':
      return 'cpp';

    case 'java':
      return 'java';

    case 'python':
      return 'python';

    case 'javascript':
      return 'javascript';

    case 'typescript':
      return 'typescript';

    default:
      return language;
  }
};

export const CodeEditor = ({
  language,
  value,
  onChange,
}: CodeEditorProps) => {
  const [editorTheme, setEditorTheme] = useState<'dark' | 'light'>('dark');
  const isDark = editorTheme === 'dark';
  const { t } = useLanguage();

  return (
    <div className={`flex h-full w-full flex-col overflow-hidden ${isDark ? 'bg-[#0B111D]' : 'bg-[#F8FBFC]'}`}>
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-[#165B72]/15 px-4 dark:border-slate-800 bg-gradient-to-br from-[#D9F2EA] to-[#DDF0F6] dark:from-[#102B2E] dark:to-[#122536]">
        <div className="flex items-center gap-2 text-[11px] font-bold tracking-wide text-slate-700 dark:text-[#D6E0E8]">
          <Code2Icon />
          <span>{t('TRÌNH SOẠN THẢO CODE', 'CODE EDITOR')}</span>
        </div>
        <button
          type="button"
          onClick={() => setEditorTheme(isDark ? 'light' : 'dark')}
          aria-label={isDark ? t('Chuyển sang nền sáng', 'Switch to light theme') : t('Chuyển sang nền tối', 'Switch to dark theme')}
          aria-pressed={!isDark}
          title={isDark ? t('Chuyển sang nền sáng', 'Switch to light theme') : t('Chuyển sang nền tối', 'Switch to dark theme')}
          className="inline-flex items-center gap-1.5 rounded-full border border-[#165B72]/15 bg-white/70 px-2.5 py-1 text-[10px] font-semibold text-slate-600 transition-colors hover:bg-white dark:border-[#3A6676]/40 dark:bg-[#0D1522] dark:text-[#A8B5C5] dark:hover:bg-slate-800"
        >
          {isDark ? <Sun className="h-3.5 w-3.5 text-amber-500" /> : <Moon className="h-3.5 w-3.5 text-[#165B72] dark:text-[#38BDF8]" />}
          <span>{t('Giao diện', 'Theme')}: {isDark ? 'VS-Dark' : 'VS-Light'}</span>
        </button>
      </div>
      <div className={`min-h-0 flex-1 ${isDark ? 'bg-[#0B111D]' : 'bg-[#F8FBFC]'}`}>
        <Editor
          height="100%"
          width="100%"
          language={getMonacoLanguage(language)}
          value={value}
          theme={isDark ? 'judge-vs-dark' : 'judge-vs-light'}
          beforeMount={(monaco) => {
            monaco.editor.defineTheme('judge-vs-dark', {
              base: 'vs-dark',
              inherit: true,
              rules: [],
              colors: {
                'editor.background': '#0B111D',
                'editorGutter.background': '#0B111D',
              },
            });
            monaco.editor.defineTheme('judge-vs-light', {
              base: 'vs',
              inherit: true,
              rules: [],
              colors: {
                'editor.background': '#F8FBFC',
                'editor.foreground': '#0F172A',
                'editorGutter.background': '#F8FBFC',
                'editorLineNumber.foreground': '#64748B',
                'editorLineNumber.activeForeground': '#165B72',
                'editorCursor.foreground': '#165B72',
                'editor.selectionBackground': '#165B7228',
                'editor.lineHighlightBackground': '#E8F1F4',
              },
            });
          }}
          onChange={(newValue) => onChange(newValue ?? '')}
          options={{
            fontSize: 13,
            minimap: { enabled: false },
            automaticLayout: true,
            scrollBeyondLastLine: false,
            smoothScrolling: true,
            wordWrap: 'off',
            padding: { top: 12, bottom: 12 },
            tabSize: 4,
            insertSpaces: true,
            renderWhitespace: 'selection',
            lineNumbers: 'on',
            folding: true,
            bracketPairColorization: { enabled: true },
            cursorBlinking: 'smooth',
            formatOnPaste: false,
            formatOnType: false,
            suggestOnTriggerCharacters: true,
          }}
        />
      </div>
    </div>
  );
};

const Code2Icon = () => (
  <svg aria-hidden="true" viewBox="0 0 24 24" className="h-4 w-4 text-[#165B72] dark:text-[#38BDF8]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="m16 18 6-6-6-6M8 6l-6 6 6 6m6-16-4 20" />
  </svg>
);

export default CodeEditor;
