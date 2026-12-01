
import React from 'react';
import { NavLink } from 'react-router-dom';
import {
  BookOpen,
  GitBranch,
  History,
  Home,
  LayoutDashboard,
  Settings,
  Terminal,
  Trophy,
  Users,
  type LucideIcon,
} from 'lucide-react';

import { useLanguage } from '../../context/LanguageContext';

interface NavigationItem {
  path: string;
  label: string;
  icon: LucideIcon;
}

interface PillNavigationProps {
  isAdminRoute: boolean;
}

export const PillNavigation: React.FC<PillNavigationProps> = ({
  isAdminRoute,
}) => {
  const { t } = useLanguage();

  // ==========================================
  // STUDENT NAVIGATION
  // ==========================================

  const studentItems: NavigationItem[] = [
    {
      path: '/',
      label: t('Trang chủ', 'Home'),
      icon: Home,
    },
    {
      path: '/problems',
      label: t('Bài tập', 'Problems'),
      icon: BookOpen,
    },
    {
      path: '/roadmaps',
      label: t('Lộ trình', 'Roadmaps'),
      icon: GitBranch,
    },
    {
      path: '/history',
      label: t('Lịch sử', 'History'),
      icon: History,
    },
    {
      path: '/leaderboard',
      label: t('Bảng xếp hạng', 'Leaderboard'),
      icon: Trophy,
    },
    {
      path: '/workspace/sandbox',
      label: t('Trình soạn thảo', 'Workspace'),
      icon: Terminal,
    },
  ];

  // ==========================================
  // ADMIN NAVIGATION
  // ==========================================

  const adminItems: NavigationItem[] = [
    {
      path: '/admin/dashboard',
      label: t('Bảng giám sát', 'Dashboard'),
      icon: LayoutDashboard,
    },
    {
      path: '/admin/problems',
      label: t('Ngân hàng bài tập', 'Problems Bank'),
      icon: BookOpen,
    },
    {
      path: '/admin/roadmaps',
      label: t('Quản lý lộ trình', 'Roadmaps'),
      icon: GitBranch,
    },
    {
      path: '/admin/users',
      label: t('Người dùng', 'Users'),
      icon: Users,
    },
    {
      path: '/admin/settings',
      label: t('Cấu hình', 'Settings'),
      icon: Settings,
    },
  ];

  const items = isAdminRoute ? adminItems : studentItems;

  // ==========================================
  // PILL NAVIGATION
  // ==========================================

  return (
    <nav
      aria-label={t('Điều hướng chính', 'Main navigation')}
      className="col-span-2 row-start-2 xl:col-span-1 xl:col-start-2 xl:row-start-1 justify-self-center flex items-center gap-1 w-max max-w-full overflow-visible p-1.5 rounded-full bg-[#F5F9FA] dark:bg-[#101A2A] border border-[#165B72]/20 dark:border-[#3A6676]/40 shadow-2xs"
    >
      {items.map(({ path, label, icon: Icon }) => (
        <NavLink
          key={path}
          to={path}
          end={path === '/'}
          aria-label={label}
          className={({ isActive }) =>
            `group relative flex items-center justify-center w-9 h-9 sm:w-10 sm:h-10 shrink-0 rounded-full transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#165B72] dark:focus-visible:ring-[#65B6C6] ${
              isActive
                ? 'bg-[#165B72] text-white shadow-sm'
                : 'text-slate-600 dark:text-[#A8B5C5] hover:bg-white dark:hover:bg-[#165B72]/20 hover:text-[#165B72] dark:hover:text-[#F1F5F9]'
            }`
          }
        >
          {/* ICON - FIXED SIZE */}
          <Icon aria-hidden="true" className="w-[18px] h-[18px] shrink-0" />

          {/* TOOLTIP */}
          <span
            aria-hidden="true"
            className="pointer-events-none absolute top-full left-1/2 -translate-x-1/2 mt-3 z-50 px-3 py-1.5 rounded-lg bg-[#165B72] text-white text-[11px] font-medium whitespace-nowrap shadow-lg invisible opacity-0 translate-y-1 group-hover:visible group-hover:opacity-100 group-hover:translate-y-0 group-focus-visible:visible group-focus-visible:opacity-100 group-focus-visible:translate-y-0 transition-all duration-150 ease-out motion-reduce:transition-none"
          >
            {/* TOOLTIP ARROW */}
            <span className="absolute -top-1 left-1/2 -translate-x-1/2 rotate-45 w-2 h-2 bg-[#165B72]" />
            {label}
          </span>
        </NavLink>
      ))}
    </nav>
  );
};

export default PillNavigation;
