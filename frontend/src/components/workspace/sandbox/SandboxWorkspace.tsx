import {
  useState,
} from 'react';

import {
  useNavigate,
} from 'react-router-dom';
import { useLanguage } from '../../../context/LanguageContext';

import type {
  WorkspaceTab,
} from '../types';

import {
  useCodeExecution,
} from '../hooks/useCodeExecution';

import {
  explainCode,
} from '../services/aiService';

import {
  WorkspaceLayout,
} from '../components/WorkspaceLayout';

import { LanguageChangeDialog } from '../components/LanguageChangeDialog';
import { ExitWorkspaceDialog } from '../components/ExitWorkspaceDialog';



export const SandboxWorkspace =
  () => {
    const { t } = useLanguage();
    const navigate =
      useNavigate();

    const [
      language,
      setLanguage,
    ] = useState('cpp');

    const [pendingLanguage, setPendingLanguage] = useState<string | null>(null);
    const [showExitDialog, setShowExitDialog] = useState(false);

    const [code, setCode] =
      useState(''
      );

    const [
      customInput,
      setCustomInput,
    ] = useState('');

    const [
      activeTab,
      setActiveTab,
    ] = useState<WorkspaceTab>(
      'input'
    );

    const [
      aiSuggestion,
      setAiSuggestion,
    ] = useState('');

    const [
      aiLoading,
      setAiLoading,
    ] = useState(false);

    const {
      runResult,
      loading: runLoading,
      runCustomCode,
    } = useCodeExecution();

    const applyLanguageChange = (newLanguage: string) => {
      setLanguage(
        newLanguage
      );
      setCode('');
    };

    const handleLanguageChange = (newLanguage: string) => {
      if (newLanguage === language) return;

      if (code.trim()) {
        setPendingLanguage(newLanguage);
        return;
      }

      applyLanguageChange(newLanguage);
    };

    const handleBack = () => {
      if (code.trim()) {
        setShowExitDialog(true);
        return;
      }

      navigate('/problems');
    };

    const handleRun = async () => {
      setActiveTab(
        'result'
      );

      await runCustomCode({
        /**
         * Sandbox không có problemId.
         */
        problemId: undefined,

        language,

        sourceCode: code,

        customInput,
      });
    };

    const handleAIDebug =
      async () => {
        setActiveTab('ai');

        if (aiLoading) {
          return;
        }

        setAiLoading(true);

        try {
          const suggestion =
            await explainCode({
              sourceCode: code,
              language,
              errorMessage:
                runResult?.stdout ||
                t('Không có thông tin lỗi thực thi', 'No execution error details'),
            });

          setAiSuggestion(
            suggestion
          );
        } catch (error) {
          console.error(
            'Lỗi AI:',
            error
          );

          setAiSuggestion(
            error instanceof Error
              ? error.message
              : t('Không thể kết nối Trợ giảng AI.', 'Could not connect to the AI assistant.')
          );
        } finally {
          setAiLoading(false);
        }
      };

    return (
      <>
      <WorkspaceLayout
        isSandbox={true}
        title=""
        language={language}
        code={code}
        customInput={customInput}
        activeTab={activeTab}
        runResult={runResult}
        aiSuggestion={
          aiSuggestion
        }
        loading={
          runLoading ||
          aiLoading
        }
        onLanguageChange={
          handleLanguageChange
        }
        onCodeChange={setCode}
        onCustomInputChange={
          setCustomInput
        }
        onTabChange={
          setActiveTab
        }
        onRun={handleRun}
        onAIDebug={
          handleAIDebug
        }
        onBack={handleBack}
      />
      {pendingLanguage && (
        <LanguageChangeDialog
          onCancel={() => setPendingLanguage(null)}
          onConfirm={() => {
            applyLanguageChange(pendingLanguage);
            setPendingLanguage(null);
          }}
        />
      )}
      {showExitDialog && (
        <ExitWorkspaceDialog
          onStay={() => setShowExitDialog(false)}
          onExit={() => navigate('/problems')}
        />
      )}
      </>
    );
  };

export default SandboxWorkspace;
