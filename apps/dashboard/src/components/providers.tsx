'use client';

import * as React from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Toaster } from 'sonner';
import type { ServerSettings, User } from '@cloud-panel/types';
import { ApiError, authApi } from '@/lib/api';
import { TooltipProvider } from '@/components/ui/overlays';

type Theme = 'dark' | 'light';

type ThemeContextValue = { theme: Theme; setTheme: (theme: Theme) => void; toggleTheme: () => void };
const ThemeContext = React.createContext<ThemeContextValue>({ theme: 'light', setTheme: () => {}, toggleTheme: () => {} });

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  const [theme, setThemeState] = React.useState<Theme>('light');
  const hydratedRef = React.useRef(false);

  React.useEffect(() => {
    const stored = (localStorage.getItem('cloud-panel-theme') as Theme | null) || 'light';
    const next: Theme = stored === 'dark' ? 'dark' : 'light';
    hydratedRef.current = true;
    document.documentElement.classList.toggle('dark', next === 'dark');
    // eslint-disable-next-line react-hooks/set-state-in-effect -- apply the persisted client theme after hydration
    setThemeState(next);
  }, []);

  React.useEffect(() => {
    if (!hydratedRef.current) return;
    document.documentElement.classList.toggle('dark', theme === 'dark');
    localStorage.setItem('cloud-panel-theme', theme);
  }, [theme]);

  const value = React.useMemo<ThemeContextValue>(
    () => ({
      theme,
      setTheme: (next) => setThemeState(next),
      toggleTheme: () => setThemeState((current) => (current === 'dark' ? 'light' : 'dark')),
    }),
    [theme],
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme() {
  return React.useContext(ThemeContext);
}

type AuthContextValue = {
  user: User | null;
  settings: ServerSettings | null;
  loading: boolean;
  login: (payload: { email: string; password: string; remember?: boolean }) => Promise<{ two_factor_required: boolean; challenge?: string }>;
  verifyTwoFactor: (payload: { challenge: string; code: string }) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<void>;
};

const AuthContext = React.createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = React.useState<User | null>(null);
  const [settings, setSettings] = React.useState<ServerSettings | null>(null);
  const [loading, setLoading] = React.useState(true);

  const refresh = React.useCallback(async () => {
    try {
      const data = await authApi.me();
      setUser(data.user);
      setSettings(data.settings);
    } catch {
      setUser(null);
    } finally {
      setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    const timer = window.setTimeout(() => void refresh(), 0);
    const onUnauthorized = () => setUser(null);
    window.addEventListener('cloud:unauthorized', onUnauthorized);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('cloud:unauthorized', onUnauthorized);
    };
  }, [refresh]);

  const login = React.useCallback(async (payload: { email: string; password: string; remember?: boolean }) => {
    const result = await authApi.login(payload);
    if (!result.two_factor_required) {
      await refresh();
    }
    return { two_factor_required: result.two_factor_required, challenge: result.challenge };
  }, [refresh]);

  const verifyTwoFactor = React.useCallback(async (payload: { challenge: string; code: string }) => {
    await authApi.twoFactorChallenge(payload);
    await refresh();
  }, [refresh]);

  const logout = React.useCallback(async () => {
    try {
      await authApi.logout();
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401) throw error;
    }
    setUser(null);
    setSettings(null);
  }, []);

  const value = React.useMemo<AuthContextValue>(() => ({ user, settings, loading, login, verifyTwoFactor, logout, refresh }), [user, settings, loading, login, verifyTwoFactor, logout, refresh]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = React.useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = React.useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 15_000,
            refetchOnWindowFocus: false,
            retry: (failureCount, error) => {
              if (error instanceof ApiError && error.status >= 400 && error.status < 500) return false;
              return failureCount < 1;
            },
          },
        },
      }),
  );
  return (
    <ThemeProvider>
      <ThemeToaster />
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <TooltipProvider>{children}</TooltipProvider>
        </AuthProvider>
      </QueryClientProvider>
    </ThemeProvider>
  );
}

function ThemeToaster() {
  // Toaster lives inside ThemeProvider so it follows the active theme.
  return <ThemeAwareToaster />;
}

function ThemeAwareToaster() {
  const { theme } = useTheme();
  return (
    <Toaster
      theme={theme}
      position="bottom-right"
      toastOptions={{
        style: {
          background: 'var(--card)',
          border: '1px solid var(--border-strong)',
          color: 'var(--foreground)',
          borderRadius: '14px',
        },
      }}
    />
  );
}
