import {
  useParams,
} from 'react-router-dom';
import { useLanguage } from '../../context/LanguageContext';

import {
  useProblem,
} from './hooks/useProblem';

import {
  ProblemWorkspace,
} from './problem/ProblemWorkspace';

import {
  SandboxWorkspace,
} from './sandbox/SandboxWorkspace';

const WorkspaceLoading = () => {
  const { t } = useLanguage();

  return (
    <div className="h-screen w-full flex items-center justify-center bg-slate-50">
      <div className="text-center">
        <div className="h-8 w-8 border-2 border-slate-300 border-t-black rounded-full animate-spin mx-auto" />

        <p className="mt-3 text-sm text-slate-500">
          {t('Đang tải bài tập...', 'Loading problem...')}
        </p>
      </div>
    </div>
  );
};

const WorkspaceNotFound =
  () => {
    const { t } = useLanguage();

    return (
      <div className="h-screen w-full flex items-center justify-center bg-slate-50">
        <div className="text-center">
          <h2 className="text-lg font-semibold text-slate-900">
            {t('Không tìm thấy bài tập', 'Problem not found')}
          </h2>

          <p className="mt-1 text-sm text-slate-500">
            {t('Bài tập không tồn tại hoặc đã bị xóa.', 'This problem does not exist or has been removed.')}
          </p>
        </div>
      </div>
    );
  };

const Workspace: React.FC = () => {
  const {
    slug,
  } =
    useParams<{
      slug: string;
    }>();

  const isSandbox =
    !slug ||
    slug === 'sandbox';

  /**
   * Sandbox không fetch problem.
   */
  const {
    problem,
    loading,
  } = useProblem(
    isSandbox
      ? undefined
      : slug
  );

  if (isSandbox) {
    return (
      <SandboxWorkspace />
    );
  }

  if (loading) {
    return (
      <WorkspaceLoading />
    );
  }

  if (!problem) {
    return (
      <WorkspaceNotFound />
    );
  }

  return (
    <ProblemWorkspace
      problem={problem}
    />
  );
};

export default Workspace;
