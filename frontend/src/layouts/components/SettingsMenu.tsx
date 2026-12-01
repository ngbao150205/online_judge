import React, { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import {
  ChevronRight,
  Globe,
  Home,
  LayoutDashboard,
  LogIn,
  LogOut,
  Moon,
  Settings,
  Sun,
  User,
} from 'lucide-react';
import { useTheme } from '../../context/ThemeContext';
import { useLanguage } from '../../context/LanguageContext';
import type { CurrentUser } from '../types';

interface SettingsMenuProps {
  user: CurrentUser | null;
  isAdmin: boolean;
  isAdminRoute: boolean;
  onLogout: () => void;
}

const SettingsMenu: React.FC<SettingsMenuProps> = ({ user, isAdmin, isAdminRoute, onLogout }) => {
  const location = useLocation();
  const { theme, toggleTheme } = useTheme();
  const { lang, toggleLang, t } = useLanguage();
  const [isOpen, setIsOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const displayName = user?.name || user?.fullName || user?.username || user?.email || 'User';
  const initial = displayName.charAt(0).toUpperCase();

  useEffect(() => {
    const closeOnOutsideClick = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setIsOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setIsOpen(false);
    };
    document.addEventListener('mousedown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, []);

  useEffect(() => setIsOpen(false), [location.pathname]);

  return (
    <div ref={menuRef} className="relative col-start-2 row-start-1 xl:col-start-3 justify-self-end">
      <button
        type="button"
        onClick={() => setIsOpen((open) => !open)}
        aria-expanded={isOpen}
        aria-controls="app-settings-dropdown"
        aria-label={t('Cài đặt hệ thống', 'System settings')}
        className="inline-flex items-center gap-2.5 h-11 px-3 rounded-full bg-[#F5F9FA] dark:bg-[#101A2A] hover:bg-[#165B72]/10 dark:hover:bg-[#165B72]/20 border border-[#165B72]/20 dark:border-[#3A6676]/40 text-[#165B72] dark:text-[#D6E8EE] transition-colors duration-200 cursor-pointer"
      >
        {user ? (
          <span className="w-7 h-7 rounded-full bg-[#165B72] text-white flex items-center justify-center text-xs font-bold">{initial}</span>
        ) : <User className="w-4 h-4" />}
        <Settings className={`w-[18px] h-[18px] transition-transform duration-300 ${isOpen ? 'rotate-90' : ''}`} />
      </button>

      {isOpen && (
        <div id="app-settings-dropdown" className="absolute right-0 top-full mt-3 w-72 max-w-[calc(100vw-2rem)] rounded-2xl bg-white dark:bg-[#101A2A] border border-[#165B72]/20 dark:border-[#3A6676]/40 shadow-xl p-2 space-y-1 z-50">
          {user ? (
            <Link to="/profile" className="flex items-center gap-3 p-3 rounded-xl hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/15 transition-colors">
              <div className="w-11 h-11 shrink-0 rounded-full bg-[#165B72] flex items-center justify-center text-white text-base font-bold">{initial}</div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-bold text-slate-900 dark:text-[#F1F5F9] truncate">{displayName}</p>
                {user.studentId && <p className="text-[11px] text-slate-500 dark:text-[#A8B5C5]">{user.studentId}</p>}
                {user.email && <p className="text-[11px] text-slate-500 dark:text-[#A8B5C5] truncate">{user.email}</p>}
                <p className="text-xs mt-1 text-[#165B72] dark:text-[#65B6C6] font-semibold">{t('Hồ sơ cá nhân', 'View profile')}</p>
              </div>
              <ChevronRight className="w-4 h-4 text-slate-400 dark:text-[#7C8DA3]" />
            </Link>
          ) : (
            <Link to="/login" className="flex items-center gap-3 p-3 rounded-xl text-sm font-semibold text-slate-900 dark:text-[#F1F5F9] hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/15 transition-colors">
              <LogIn className="w-4 h-4 text-[#165B72] dark:text-[#65B6C6]" />
              <span>{t('Đăng nhập', 'Login')}</span>
            </Link>
          )}

          <Divider />
          <SettingRow icon={<Globe className="w-4 h-4 text-[#165B72] dark:text-[#65B6C6]" />} label={t('Ngôn ngữ', 'Language')}>
            <SegmentButton active={lang === 'vi'} onClick={() => lang !== 'vi' && toggleLang()}>VI</SegmentButton>
            <SegmentButton active={lang === 'en'} onClick={() => lang !== 'en' && toggleLang()}>EN</SegmentButton>
          </SettingRow>

          <SettingRow icon={theme === 'dark' ? <Moon className="w-4 h-4 text-[#165B72] dark:text-[#65B6C6]" /> : <Sun className="w-4 h-4 text-[#165B72] dark:text-[#65B6C6]" />} label={t('Giao diện', 'Theme')}>
            <SegmentButton active={theme === 'light'} onClick={() => theme !== 'light' && toggleTheme()}><Sun className="w-3 h-3" /></SegmentButton>
            <SegmentButton active={theme === 'dark'} onClick={() => theme !== 'dark' && toggleTheme()}><Moon className="w-3 h-3" /></SegmentButton>
          </SettingRow>

          {isAdmin && (
            <>
              <Divider />
              <MenuLink to={isAdminRoute ? '/' : '/admin/dashboard'} icon={isAdminRoute ? <Home className="w-4 h-4 text-[#165B72] dark:text-[#65B6C6]" /> : <LayoutDashboard className="w-4 h-4 text-[#165B72] dark:text-[#65B6C6]" />}>
                {isAdminRoute ? t('Giao diện sinh viên', 'Student UI') : t('Giao diện quản trị', 'Admin UI')}
              </MenuLink>
            </>
          )}

          {user && (
            <>
              <Divider />
              <button type="button" onClick={onLogout} className="w-full flex items-center gap-3 px-3 py-3 rounded-xl text-xs font-semibold text-slate-700 dark:text-[#D6E8EE] hover:bg-rose-500/10 dark:hover:bg-rose-400/10 hover:text-rose-600 dark:hover:text-rose-400 transition-colors cursor-pointer">
                <LogOut className="w-4 h-4" />
                {t('Đăng xuất', 'Sign out')}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
};

const Divider: React.FC = () => <div className="border-t border-[#165B72]/15 dark:border-[#3A6676]/35 mx-2" />;

const SettingRow: React.FC<{
  icon: React.ReactNode;
  label: string;
  children: React.ReactNode;
}> = ({ icon, label, children }) => (
  <div className="flex items-center justify-between gap-3 px-3 py-3">
    <span className="flex items-center gap-2 text-xs font-medium text-slate-600 dark:text-[#A8B5C5]">
      {icon}{label}
    </span>
    <div className="flex items-center gap-0.5 p-1 rounded-lg bg-[#F5F9FA] dark:bg-[#0B1220] border border-[#165B72]/15 dark:border-[#3A6676]/35">{children}</div>
  </div>
);

const SegmentButton: React.FC<{
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}> = ({ active, onClick, children }) => (
  <button
    type="button"
    aria-pressed={active}
    onClick={onClick}
    className={`flex items-center gap-1.5 px-2.5 py-1.5 rounded-md text-[11px] font-bold transition-colors cursor-pointer ${active ? 'bg-[#165B72] text-white' : 'text-slate-500 dark:text-[#A8B5C5] hover:text-[#165B72] dark:hover:text-[#F1F5F9]'}`}
  >
    {children}
  </button>
);

const MenuLink: React.FC<{
  to: string;
  icon: React.ReactNode;
  children: React.ReactNode;
}> = ({ to, icon, children }) => (
  <Link to={to} className="flex items-center gap-3 px-3 py-3 rounded-xl text-xs font-semibold text-slate-700 dark:text-[#D6E8EE] hover:bg-[#165B72]/5 dark:hover:bg-[#165B72]/15 hover:text-[#165B72] dark:hover:text-[#65B6C6] transition-colors">
    {icon}{children}<ChevronRight className="w-4 h-4 ml-auto" />
  </Link>
);

export default SettingsMenu;
