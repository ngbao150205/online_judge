import React from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Code2 } from 'lucide-react';
import { logout } from '../../services/session';
import { useLanguage } from '../../context/LanguageContext';
import PillNavigation from './PillNavigation';
import SettingsMenu from './SettingsMenu';
import type { CurrentUser } from '../types';

interface AppHeaderProps {
  user: CurrentUser | null;
  onUserChange: (user: CurrentUser | null) => void;
}

const AppHeader: React.FC<AppHeaderProps> = ({ user, onUserChange }) => {
  const location = useLocation();
  const navigate = useNavigate();
  const { t } = useLanguage();
  const isAdminRoute = location.pathname === '/admin' || location.pathname.startsWith('/admin/');
  const isAdmin = user?.role === 'ADMIN';

  const handleLogout = async () => {
    try {
      await logout();
    } catch {
      alert(t('Không thể đăng xuất khỏi máy chủ. Vui lòng thử lại.', 'Unable to sign out. Please try again.'));
      return;
    }
    onUserChange(null);
    navigate('/');
  };

  return (
    <header className="sticky top-0 z-40 w-full bg-white/95 dark:bg-[#0B1220]/95 backdrop-blur-md border-b border-[#165B72]/20 dark:border-[#3A6676]/40 transition-colors duration-200">
      <div className="max-w-[1600px] mx-auto px-4 sm:px-6 grid grid-cols-2 xl:grid-cols-3 items-center gap-x-4 gap-y-2 py-3">
        <Link to={isAdminRoute ? '/admin/dashboard' : '/'} className="inline-flex items-center gap-2.5 justify-self-start font-extrabold text-base sm:text-lg tracking-tight text-slate-900 dark:text-[#F1F5F9]">
          <span className="w-9 h-9 shrink-0 rounded-xl bg-[#165B72] text-white flex items-center justify-center shadow-2xs">
            <Code2 className="w-5 h-5" />
          </span>
          <span className="hidden sm:inline whitespace-nowrap">ONLINE JUDGE</span>
          {isAdminRoute && <span className="px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase bg-[#165B72]/10 dark:bg-[#165B72]/20 text-[#165B72] dark:text-[#65B6C6] border border-[#165B72]/25 dark:border-[#3A6676]/50">Admin</span>}
        </Link>

        <PillNavigation isAdminRoute={isAdminRoute} />
        <SettingsMenu user={user} isAdmin={isAdmin} isAdminRoute={isAdminRoute} onLogout={handleLogout} />
      </div>
    </header>
  );
};

export default AppHeader;
