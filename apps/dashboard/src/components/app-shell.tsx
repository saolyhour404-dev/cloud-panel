'use client';

import * as React from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity, Archive, Bell, Boxes, ChevronRight, Cloud, Command, Container, Database, FolderKanban, Gamepad2,
  Globe2, LayoutDashboard, LogOut, Menu, Moon, Network, Plus, Rocket, Search, Server, Settings, SquareTerminal, Sun, X,
} from 'lucide-react';
import { cn } from '@cloud-panel/shared';
import type { Overview } from '@cloud-panel/types';
import { overviewApi } from '@/lib/api';
import { useAuth, useTheme } from '@/components/providers';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/overlays';

type NavItem = { href: string; label: string; icon: React.ComponentType<{ className?: string }>; badge?: string };

const NAV_GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: 'Workspace',
    items: [
      { href: '/', label: 'Overview', icon: LayoutDashboard },
      { href: '/projects', label: 'Projects', icon: FolderKanban },
      { href: '/game-servers', label: 'Game Servers', icon: Gamepad2 },
      { href: '/databases', label: 'Databases', icon: Database },
      { href: '/domains', label: 'Domains', icon: Globe2 },
      { href: '/deployments', label: 'Deployments', icon: Rocket },
      { href: '/containers', label: 'Docker Containers', icon: Container },
    ],
  },
  {
    label: 'Infrastructure',
    items: [
      { href: '/infrastructure', label: 'Infrastructure', icon: Network },
      { href: '/nodes', label: 'Nodes', icon: Server },
      { href: '/backups', label: 'Backups', icon: Archive },
      { href: '/monitoring', label: 'Monitoring', icon: Activity },
      { href: '/terminal', label: 'Terminal', icon: SquareTerminal },
    ],
  },
  {
    label: 'System',
    items: [{ href: '/settings', label: 'Settings', icon: Settings }],
  },
];

const PAGE_META: { prefix: string; title: string; section: string }[] = [
  { prefix: '/projects/new', title: 'New Project', section: 'Projects' },
  { prefix: '/projects', title: 'Projects', section: 'Workspace' },
  { prefix: '/game-servers/new', title: 'New Game Server', section: 'Game Servers' },
  { prefix: '/game-servers', title: 'Game Servers', section: 'Workspace' },
  { prefix: '/databases', title: 'Databases', section: 'Workspace' },
  { prefix: '/domains', title: 'Domains', section: 'Workspace' },
  { prefix: '/deployments', title: 'Deployments', section: 'Workspace' },
  { prefix: '/containers', title: 'Docker Containers', section: 'Workspace' },
  { prefix: '/infrastructure', title: 'Infrastructure', section: 'Infrastructure' },
  { prefix: '/nodes', title: 'Nodes', section: 'Infrastructure' },
  { prefix: '/backups', title: 'Backups', section: 'Infrastructure' },
  { prefix: '/monitoring', title: 'Monitoring', section: 'Infrastructure' },
  { prefix: '/terminal', title: 'Terminal', section: 'Infrastructure' },
  { prefix: '/settings', title: 'Settings', section: 'System' },
  { prefix: '/', title: 'Overview', section: 'Workspace' },
];

function isActive(pathname: string, href: string): boolean {
  if (href === '/') return pathname === '/';
  return pathname === href || pathname.startsWith(`${href}/`);
}

function Brand() {
  return (
    <Link href="/" className="group flex items-center gap-3 px-2">
      <span className="relative flex size-9 items-center justify-center rounded-xl bg-gradient-to-br from-[#8b6cff] via-[#6d4aff] to-[#22d3ee] text-white shadow-[0_10px_30px_-8px_rgba(109,74,255,0.8)]">
        <Cloud className="size-[18px]" strokeWidth={2.4} />
        <span className="absolute -right-0.5 -top-0.5 size-2.5 rounded-full border-2 border-sidebar bg-success" />
      </span>
      <span className="flex flex-col">
        <span className="text-[15px] font-semibold tracking-tight text-foreground">Cloud Panel</span>
        <span className="text-[10.5px] font-medium uppercase tracking-[0.16em] text-muted-foreground">Personal cloud</span>
      </span>
    </Link>
  );
}

function SidebarContent({ pathname, onNavigate, user, alertCount, onLogout }: { pathname: string; onNavigate: () => void; user: { name: string; email: string }; alertCount: number; onLogout: () => void }) {
  const initials = user.name.split(' ').map((p) => p[0]).slice(0, 2).join('').toUpperCase() || 'A';
  return (
    <div className="flex h-full flex-col">
      <div className="flex h-16 items-center justify-between px-4">
        <Brand />
      </div>
      <div className="mx-4 mb-3 rounded-xl border border-border bg-surface-2/60 px-3 py-2.5">
        <div className="flex items-center justify-between">
          <span className="text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground">Private cloud</span>
          <span className="flex items-center gap-1.5 text-[11px] font-medium text-success">
            <span className="size-1.5 animate-pulse rounded-full bg-success" /> Online
          </span>
        </div>
        <div className="mt-1.5 flex items-center gap-1.5 text-xs text-sidebar-foreground">
          <span className="truncate font-medium text-foreground">admin@personal</span>
          <ChevronRight className="size-3.5 text-muted-foreground" />
        </div>
      </div>
      <nav className="flex-1 space-y-5 overflow-y-auto px-3 pb-4 scrollbar-none">
        {NAV_GROUPS.map((group) => (
          <div key={group.label}>
            <p className="mb-1.5 px-3 text-[10.5px] font-semibold uppercase tracking-[0.15em] text-muted-foreground/70">{group.label}</p>
            <div className="space-y-0.5">
              {group.items.map((item) => {
                const active = isActive(pathname, item.href);
                const Icon = item.icon;
                return (
                  <Link
                    key={item.href}
                    href={item.href}
                    onClick={onNavigate}
                    className={cn(
                      'group relative flex items-center gap-3 rounded-xl px-3 py-2 text-[13.5px] font-medium transition-all duration-150',
                      active
                        ? 'bg-primary/10 text-foreground shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--primary)_22%,transparent)]'
                        : 'text-sidebar-foreground hover:bg-surface-2 hover:text-foreground',
                    )}
                  >
                    {active ? <span className="absolute left-0 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-primary shadow-[0_0_12px_var(--primary)]" /> : null}
                    <Icon className={cn('size-[17px] shrink-0 transition-colors', active ? 'text-primary' : 'text-muted-foreground group-hover:text-foreground')} />
                    <span className="flex-1 truncate">{item.label}</span>
                    {item.href === '/monitoring' && alertCount > 0 ? (
                      <span className="flex h-5 min-w-5 items-center justify-center rounded-full bg-danger/15 px-1.5 text-[10.5px] font-semibold text-danger">{alertCount}</span>
                    ) : null}
                  </Link>
                );
              })}
            </div>
          </div>
        ))}
      </nav>
      <div className="border-t border-border p-3">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button className="flex w-full items-center gap-3 rounded-xl px-2 py-2 text-left transition-colors hover:bg-surface-2">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-primary/80 to-accent/70 text-xs font-semibold text-white">{initials}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[13px] font-medium text-foreground">{user.name}</span>
                <span className="block truncate text-[11.5px] text-muted-foreground">{user.email}</span>
              </span>
              <ChevronRight className="size-4 rotate-[-90deg] text-muted-foreground" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" className="w-[230px]">
            <DropdownMenuLabel>Account</DropdownMenuLabel>
            <DropdownMenuItem asChild>
              <Link href="/settings"><Settings /> Account &amp; security</Link>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem destructive onSelect={onLogout}><LogOut /> Sign out</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

export function AppShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { user, loading, logout } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const queryClient = useQueryClient();
  const [mobileOpen, setMobileOpen] = React.useState(false);
  const [paletteOpen, setPaletteOpen] = React.useState(false);
  const [paletteQuery, setPaletteQuery] = React.useState('');

  React.useEffect(() => {
    if (loading) return;
    if (!user) router.replace('/login');
  }, [loading, user, router]);

  React.useEffect(() => {
    setMobileOpen(false);
    setPaletteOpen(false);
  }, [pathname]);

  React.useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPaletteOpen(true);
      }
      if (event.key === 'Escape') setPaletteOpen(false);
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, []);

  const overview = useQuery({
    queryKey: ['overview'],
    queryFn: overviewApi.overview,
    enabled: Boolean(user),
    refetchInterval: 30_000,
  });

  const handleLogout = async () => {
    await logout();
    queryClient.clear();
    router.replace('/login');
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <div className="flex flex-col items-center gap-4">
          <span className="flex size-12 items-center justify-center rounded-2xl bg-gradient-to-br from-[#8b6cff] to-[#22d3ee] text-white shadow-[0_18px_50px_-12px_rgba(109,74,255,0.8)]">
            <Cloud className="size-6" />
          </span>
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <span className="size-1.5 animate-pulse rounded-full bg-primary" />
            <span className="size-1.5 animate-pulse rounded-full bg-primary [animation-delay:150ms]" />
            <span className="size-1.5 animate-pulse rounded-full bg-primary [animation-delay:300ms]" />
            <span className="ml-1">Connecting to your cloud…</span>
          </div>
        </div>
      </div>
    );
  }

  if (!user) return null;

  const meta = PAGE_META.find((m) => pathname === m.prefix || (m.prefix !== '/' && pathname.startsWith(`${m.prefix}/`))) || PAGE_META[PAGE_META.length - 1];
  const alerts = (overview.data as Overview | undefined)?.alerts ?? [];
  const nodesOnline = (overview.data as Overview | undefined)?.stats;
  const isHealthy = nodesOnline ? nodesOnline.nodes_online === nodesOnline.nodes_total && nodesOnline.nodes_total > 0 : false;

  const navLinks = NAV_GROUPS.flatMap((g) => g.items).filter((i) => i.label.toLowerCase().includes(paletteQuery.toLowerCase()));
  const currentInitials = user.name.split(' ').map((p) => p[0]).slice(0, 2).join('').toUpperCase() || 'A';

  return (
    <div className="min-h-screen bg-background">
      {/* Ambient background glows */}
      <div className="pointer-events-none fixed inset-0 -z-10 overflow-hidden">
        <div className="absolute -left-40 -top-48 size-[520px] rounded-full bg-primary/10 blur-[130px]" />
        <div className="absolute -right-40 top-1/3 size-[440px] rounded-full bg-accent/[0.06] blur-[130px]" />
      </div>

      {/* Desktop sidebar */}
      <aside className="fixed inset-y-0 left-0 z-40 hidden w-[264px] border-r border-border bg-sidebar lg:block">
        <SidebarContent pathname={pathname} onNavigate={() => undefined} user={{ name: user.name, email: user.email }} alertCount={alerts.length} onLogout={handleLogout} />
      </aside>

      {/* Mobile sidebar */}
      {mobileOpen ? (
        <div className="fixed inset-0 z-50 lg:hidden">
          <button className="absolute inset-0 bg-black/65 backdrop-blur-sm animate-fade-in" aria-label="Close navigation" onClick={() => setMobileOpen(false)} />
          <aside className="absolute inset-y-0 left-0 w-[280px] border-r border-border-strong bg-sidebar shadow-2xl animate-fade-in">
            <button className="absolute right-3 top-5 z-10 flex size-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-surface-2 hover:text-foreground" onClick={() => setMobileOpen(false)} aria-label="Close navigation">
              <X className="size-4" />
            </button>
            <SidebarContent pathname={pathname} onNavigate={() => setMobileOpen(false)} user={{ name: user.name, email: user.email }} alertCount={alerts.length} onLogout={handleLogout} />
          </aside>
        </div>
      ) : null}

      <div className="flex min-h-screen flex-col lg:pl-[264px]">
        <header className="sticky top-0 z-30 flex h-16 items-center gap-3 border-b border-border bg-background/80 px-4 backdrop-blur-xl sm:px-6 lg:px-8">
          <button className="flex size-9 items-center justify-center rounded-lg text-muted-foreground hover:bg-surface-2 hover:text-foreground lg:hidden" onClick={() => setMobileOpen(true)} aria-label="Open navigation">
            <Menu className="size-5" />
          </button>
          <div className="hidden min-w-0 items-center gap-2 text-sm sm:flex">
            <span className="text-muted-foreground">{meta.section}</span>
            <ChevronRight className="size-3.5 text-muted-foreground/60" />
            <span className="truncate font-medium text-foreground">{meta.title}</span>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <button
              onClick={() => setPaletteOpen(true)}
              className="hidden h-9 items-center gap-2 rounded-lg border border-border bg-surface px-3 text-[13px] text-muted-foreground transition-colors hover:border-border-strong hover:text-foreground md:flex"
            >
              <Search className="size-3.5" />
              <span>Quick jump…</span>
              <kbd className="ml-3 flex items-center gap-0.5 rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                <Command className="size-2.5" />K
              </kbd>
            </button>
            <Link
              href="/monitoring#alerts"
              className="relative flex size-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground"
              aria-label="Alerts"
            >
              <Bell className="size-[18px]" />
              {alerts.length > 0 ? <span className="absolute right-1.5 top-1.5 flex size-4 items-center justify-center rounded-full bg-danger text-[9px] font-bold text-white">{alerts.length > 9 ? '9+' : alerts.length}</span> : null}
            </Link>
            <button onClick={toggleTheme} className="flex size-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground" aria-label="Toggle theme">
              {theme === 'dark' ? <Sun className="size-[18px]" /> : <Moon className="size-[18px]" />}
            </button>
            <Button asChild size="sm" className="hidden sm:inline-flex">
              <Link href="/projects/new"><Plus /> New project</Link>
            </Button>
            <Link href="/settings" className="ml-1 flex size-8 items-center justify-center rounded-full bg-gradient-to-br from-primary/80 to-accent/70 text-[11px] font-semibold text-white sm:hidden">
              {currentInitials}
            </Link>
          </div>
        </header>

        <main className="flex-1 px-4 py-6 sm:px-6 lg:px-8 lg:py-7">
          <div className="mx-auto w-full max-w-[1560px] animate-fade-up">{children}</div>
        </main>

        <footer className="border-t border-border/60 px-4 py-4 text-[11.5px] text-muted-foreground sm:px-6 lg:px-8">
          <div className="mx-auto flex max-w-[1560px] flex-col items-start justify-between gap-2 sm:flex-row sm:items-center">
            <span>Cloud Panel · private personal cloud · no public registration</span>
            <span className="flex items-center gap-2">
              <span className={cn('size-1.5 rounded-full', isHealthy ? 'bg-success' : 'bg-warning')} />
              {isHealthy ? 'All nodes reporting' : nodesOnline && nodesOnline.nodes_total === 0 ? 'No nodes connected yet' : 'Some nodes need attention'}
            </span>
          </div>
        </footer>
      </div>

      {/* Quick jump palette */}
      {paletteOpen ? (
        <div className="fixed inset-0 z-[130] flex items-start justify-center px-4 pt-[12vh]">
          <button className="absolute inset-0 bg-black/65 backdrop-blur-sm animate-fade-in" aria-label="Close quick jump" onClick={() => setPaletteOpen(false)} />
          <div className="relative w-full max-w-lg overflow-hidden rounded-2xl border border-border-strong bg-card shadow-2xl animate-fade-up">
            <div className="flex items-center gap-3 border-b border-border px-4">
              <Search className="size-4 text-muted-foreground" />
              <input
                autoFocus
                value={paletteQuery}
                onChange={(e) => setPaletteQuery(e.target.value)}
                placeholder="Jump to a page or create something…"
                className="h-13 flex-1 bg-transparent py-4 text-sm outline-none placeholder:text-muted-foreground/70"
              />
              <kbd className="rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">ESC</kbd>
            </div>
            <div className="max-h-[52vh] overflow-y-auto p-2">
              <p className="px-3 py-2 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground/70">Create</p>
              {[
                { href: '/projects/new', label: 'New project', icon: Plus },
                { href: '/game-servers/new', label: 'New game server', icon: Gamepad2 },
                { href: '/databases', label: 'Create database', icon: Database },
                { href: '/domains', label: 'Add domain', icon: Globe2 },
              ].filter((i) => i.label.toLowerCase().includes(paletteQuery.toLowerCase())).map((item) => (
                <button key={item.href} onClick={() => router.push(item.href)} className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm text-foreground transition-colors hover:bg-surface-2">
                  <item.icon className="size-4 text-primary" /> {item.label}
                </button>
              ))}
              <p className="mt-2 px-3 py-2 text-[10.5px] font-semibold uppercase tracking-[0.14em] text-muted-foreground/70">Navigate</p>
              {navLinks.map((item) => (
                <button key={item.href} onClick={() => router.push(item.href)} className="flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left text-sm text-sidebar-foreground transition-colors hover:bg-surface-2 hover:text-foreground">
                  <item.icon className="size-4 text-muted-foreground" /> {item.label}
                </button>
              ))}
              {navLinks.length === 0 ? <p className="px-3 py-6 text-center text-sm text-muted-foreground">No matches for “{paletteQuery}”</p> : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
