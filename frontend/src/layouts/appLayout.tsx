import React, { useEffect, useState } from 'react';
import { Outlet } from 'react-router-dom';
import api from '../services/api';
import AppHeader from './components/AppHeader';
import type { CurrentUser } from './types';

export const AppLayout: React.FC = () => {
  const [user, setUser] = useState<CurrentUser | null>(null);

  useEffect(() => {
    let isMounted = true;

    api.get('/auth/me')
      .then((response) => {
        const currentUser = response?.data?.data || response?.data;
        if (isMounted) setUser(currentUser || null);
      })
      .catch(() => {
        if (isMounted) setUser(null);
      });

    return () => {
      isMounted = false;
    };
  }, []);

  return (
    <div className="min-h-screen flex flex-col bg-[#F5F9FA] dark:bg-[#0B1220] text-slate-900 dark:text-[#F1F5F9] font-sans transition-colors duration-200">
      <AppHeader user={user} onUserChange={setUser} />
      <main className="flex-1 min-w-0 w-full bg-[#F5F9FA] dark:bg-[#0B1220] transition-colors duration-200">
        <div className="w-full max-w-[1600px] mx-auto px-2 sm:px-4 py-4">
          <Outlet />
        </div>
      </main>
    </div>
  );
};

export default AppLayout;
