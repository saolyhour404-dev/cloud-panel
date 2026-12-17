'use client';

import * as React from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity, Archive, Bell, Boxes, ChevronRight, Cloud, Command, Container, Database, FolderKanban, Gamepad2, Globe2,
  HeartPulse, LayoutDashboard, LogOut, Menu, Moon, Network, Plus, Rocket, Search, Server, Settings, SquareTerminal, Sun, X,
} from 'lucide-react';
import { cn } from '@cloud-panel/shared';
import type { Overview } from '@cloud-panel/types';
import { databasesApi, domainsApi, gameServersApi, nodesApi, overviewApi, projectsApi } from '@/lib/api';
import { useAuth, useTheme } from '@/components/providers';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '@/components/ui/overlays';

type NavItem = { href: string; label: string; icon: React.ComponentType<{ className?: string }> };

const NAV_GROUPS: { label: string; items: NavItem[] }[] = [
  {
    label: 'Workspace',
    items: [
      { href: '/', label: 'Overview', icon: LayoutDashboard },
      { href: '/projects', label: 'Projects', icon: FolderKanban },
      { href: '/catalog', label: 'App Catalog', icon: Boxes },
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
      { href: '/uptime', label: 'Uptime', icon: HeartPulse },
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
  { prefix: '/catalog', title: 'App Catalog', section: 'Workspace' },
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
  { prefix: '/uptime', title: 'Uptime Monitor', section: 'Infrastructure' },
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
    <Link href="/" className="flex items-center gap-2.5 px-1.5">
      <span className="flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-primary text-primary-foreground shadow-[0_2px_6px_rgba(79,70,229,0.30)]">
        <Cloud className="size-[17px]" strokeWidth={2.2} />
      </span>
      <span className="flex flex-col leading-none">
        <span className="text-[14.5px] font-semibold tracking-[-0.01em] text-foreground">Cloud Panel</span>
        <span className="mt-1 text-[10.5px] font-medium text-muted-foreground">Personal cloud</span>
      </span>
    </Link>
  );
}

function SidebarContent({ pathname, onNavigate, user, alertCount, onLogout }: { pathname: string; onNavigate: () => void; user: { name: string; email: string }; alertCount: number; onLogout: () => void }) {
  const initials = user.name.split(' ').map((p) => p[0]).slice(0, 2).join('').toUpperCase() || 'A';
  return (
    <div className="flex h-full flex-col bg-sidebar">
      <div className="flex h-[60px] items-center px-4">
        <Brand />
      </div>

      <div className="px-4 pb-3">
        <div className="flex items-center justify-between rounded-lg border border-border bg-surface-2/70 px-3 py-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="flex size-5 items-center justify-center rounded-md bg-primary/10 text-[10px] font-semibold text-primary">P</span>
            <span className="truncate text-[12.5px] font-medium text-foreground">Personal cloud</span>
          </div>
          <span className="flex items-center gap-1.5 text-[10.5px] font-medium text-muted-foreground">
            <span className="size-1.5 rounded-full bg-success" /> Private
          </span>
        </div>
      </div>

      <nav className="flex-1 space-y-5 overflow-y-auto px-3 pb-4 scrollbar-none">
        {NAV_GROUPS.map((group) => (
          <div key={group.label}>
            <p className="mb-1.5 px-3 text-[10.5px] font-semibold uppercase tracking-[0.11em] text-muted-foreground/70">{group.label}</p>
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
                      'group relative flex h-9 items-center gap-2.5 rounded-lg px-3 text-[13px] font-medium transition-colors duration-150',
                      active
                        ? 'bg-primary/[0.08] text-primary'
                        : 'text-sidebar-foreground hover:bg-muted/70 hover:text-foreground',
                    )}
                  >
                    <Icon className={cn('size-[16.5px] shrink-0 transition-colors', active ? 'text-primary' : 'text-muted-foreground/80 group-hover:text-foreground')} />
                    <span className="flex-1 truncate">{item.label}</span>
                    {item.href === '/monitoring' && alertCount > 0 ? (
                      <span className="flex h-[18px] min-w-[18px] items-center justify-center rounded-full bg-danger/10 px-1.5 text-[10.5px] font-semibold text-danger">{alertCount}</span>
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
            <button className="flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition-colors hover:bg-muted/70">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-[11px] font-semibold text-foreground">{initials}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-[12.5px] font-medium leading-tight text-foreground">{user.name}</span>
                <span className="mt-0.5 block truncate text-[11px] leading-tight text-muted-foreground">{user.email}</span>
              </span>
              <ChevronRight className="size-3.5 -rotate-90 text-muted-foreground/70" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="top" align="start" className="w-[228px]">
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
  const [shellState, setShellState] = React.useState({ path: pathname, mobileOpen: false, paletteOpen: false, paletteQuery: '' });
  const atCurrentPath = shellState.path === pathname;
  const mobileOpen = atCurrentPath && shellState.mobileOpen;
  const paletteOpen = atCurrentPath && shellState.paletteOpen;
  const paletteQuery = atCurrentPath ? shellState.paletteQuery : '';
  const setMobileOpen = (open: boolean) => setShellState((state) => ({ ...state, path: pathname, mobileOpen: open }));
  const setPaletteOpen = (open: boolean) => setShellState((state) => ({ ...state, path: pathname, paletteOpen: open }));
  const setPaletteQuery = (value: string) => setShellState((state) => ({ ...state, path: pathname, paletteQuery: value }));

  React.useEffect(() => {
    if (loading) return;
    if (!user) router.replace('/login');
  }, [loading, user, router]);

  React.useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setShellState((state) => ({ ...state, path: pathname, paletteOpen: true }));
      }
      if (event.key === 'Escape') setShellState((state) => ({ ...state, paletteOpen: false }));
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [pathname]);

  const overview = useQuery({ queryKey: ['overview'], queryFn: overviewApi.overview, enabled: Boolean(user), refetchInterval: 30_000 });
  const paletteProjects = useQuery({ queryKey: ['palette-projects'], queryFn: () => projectsApi.list({ per_page: 25 }), enabled: Boolean(user) && paletteOpen, staleTime: 30_000 });
  const paletteDbs = useQuery({ queryKey: ['palette-databases'], queryFn: () => databasesApi.list(), enabled: Boolean(user) && paletteOpen, staleTime: 30_000 });
  const paletteGames = useQuery({ queryKey: ['palette-games'], queryFn: () => gameServersApi.list(), enabled: Boolean(user) && paletteOpen, staleTime: 30_000 });
  const paletteNodes = useQuery({ queryKey: ['palette-nodes'], queryFn: () => nodesApi.list(), enabled: Boolean(user) && paletteOpen, staleTime: 30_000 });
  const paletteDomains = useQuery({ queryKey: ['palette-domains'], queryFn: () => domainsApi.list(), enabled: Boolean(user) && paletteOpen, staleTime: 30_000 });

  const handleLogout = async () => {
    await logout();
    queryClient.clear();
    router.replace('/login');
  };

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background">
        <div className="flex flex-col items-center gap-4">
          <span className="flex size-11 items-center justify-center rounded-xl bg-primary text-primary-foreground shadow-[0_4px_12px_rgba(79,70,229,0.3)]">
            <Cloud className="size-5" />
          </span>
          <div className="flex items-center gap-2 text-[13px] text-muted-foreground">
            <span className="size-1.5 animate-pulse rounded-full bg-primary" />
            <span className="size-1.5 animate-pulse rounded-full bg-primary [animation-delay:150ms]" />
            <span className="size-1.5 animate-pulse rounded-full bg-primary [animation-delay:300ms]" />
            <span className="ml-1">Loading your cloud…</span>
          </div>
        </div>
      </div>
    );
  }

  if (!user) return null;

  const meta = PAGE_META.find((m) => pathname === m.prefix || (m.prefix !== '/' && pathname.startsWith(`${m.prefix}/`))) || PAGE_META[PAGE_META.length - 1];
  const overviewData = overview.data as Overview | undefined;
  const alerts = overviewData?.alerts ?? [];
  const stats = overviewData?.stats;
  const nodesOk = stats ? stats.nodes_online === stats.nodes_total && stats.nodes_total > 0 : false;
  const q = paletteQuery.trim().toLowerCase();
  const navLinks = NAV_GROUPS.flatMap((g) => g.items).filter((i) => !q || i.label.toLowerCase().includes(q));
  const createItems = [
    { href: '/projects/new', label: 'New project', icon: Plus },
    { href: '/game-servers/new', label: 'New game server', icon: Gamepad2 },
    { href: '/databases', label: 'Create database', icon: Database },
    { href: '/domains', label: 'Add domain', icon: Globe2 },
  ].filter((i) => !q || i.label.toLowerCase().includes(q));
  const resourceHits = [
    ...(paletteProjects.data?.data ?? []).map((p) => ({ href: `/projects/${p.id}`, label: p.name, sub: p.runtime || p.status, kind: 'Project', icon: FolderKanban })),
    ...(paletteDbs.data ?? []).map((d) => ({ href: `/databases/${d.id}`, label: d.name, sub: `${d.engine} ${d.version}`, kind: 'Database', icon: Database })),
    ...(paletteGames.data ?? []).map((g) => ({ href: `/game-servers/${g.id}`, label: g.name, sub: g.status, kind: 'Game', icon: Gamepad2 })),
    ...(paletteNodes.data ?? []).map((n) => ({ href: `/nodes/${n.id}`, label: n.name, sub: n.status, kind: 'Node', icon: Server })),
    ...(paletteDomains.data ?? []).map((d) => ({ href: '/domains', label: d.host, sub: d.protocol, kind: 'Domain', icon: Globe2 })),
  ].filter((r) => !q ? false : r.label.toLowerCase().includes(q) || (r.sub || '').toLowerCase().includes(q) || r.kind.toLowerCase().includes(q)).slice(0, 10);
  const totalPaletteMatches = createItems.length + navLinks.length + resourceHits.length;
  const initials = user.name.split(' ').map((p) => p[0]).slice(0, 2).join('').toUpperCase() || 'A';

  return (
    <div className="min-h-screen bg-background">
      <aside className="fixed inset-y-0 left-0 z-40 hidden w-[248px] border-r border-border bg-sidebar lg:block">
        <SidebarContent pathname={pathname} onNavigate={() => undefined} user={{ name: user.name, email: user.email }} alertCount={alerts.length} onLogout={handleLogout} />
      </aside>

      {mobileOpen ? (
        <div className="fixed inset-0 z-50 lg:hidden">
          <button className="absolute inset-0 bg-slate-950/40 backdrop-blur-[2px] animate-fade-in dark:bg-black/65" aria-label="Close navigation" onClick={() => setMobileOpen(false)} />
          <aside className="absolute inset-y-0 left-0 w-[272px] border-r border-border bg-sidebar shadow-xl animate-fade-in">
            <button className="absolute right-3 top-4 z-10 flex size-8 items-center justify-center rounded-lg text-muted-foreground hover:bg-muted hover:text-foreground" onClick={() => setMobileOpen(false)} aria-label="Close navigation">
              <X className="size-4" />
            </button>
            <SidebarContent pathname={pathname} onNavigate={() => setMobileOpen(false)} user={{ name: user.name, email: user.email }} alertCount={alerts.length} onLogout={handleLogout} />
          </aside>
        </div>
      ) : null}

      <div className="flex min-h-screen flex-col lg:pl-[248px]">
        <header className="sticky top-0 z-30 flex h-[60px] items-center gap-3 border-b border-border bg-card/85 px-4 backdrop-blur-xl sm:px-6 lg:px-8">
          <button className="flex size-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground lg:hidden" onClick={() => setMobileOpen(true)} aria-label="Open navigation">
            <Menu className="size-[18px]" />
          </button>
          <div className="hidden min-w-0 items-center gap-1.5 text-[13px] sm:flex">
            <span className="text-muted-foreground">{meta.section}</span>
            <ChevronRight className="size-3.5 text-muted-foreground/50" />
            <span className="truncate font-medium text-foreground">{meta.title}</span>
          </div>
          <div className="ml-auto flex items-center gap-1.5">
            <button
              onClick={() => { setPaletteQuery(''); setPaletteOpen(true); }}
              className="hidden h-9 w-[200px] items-center gap-2 rounded-lg border border-border bg-surface-2/60 px-3 text-[12.5px] text-muted-foreground transition-colors hover:border-border-strong hover:bg-card hover:text-foreground md:flex"
            >
              <Search className="size-3.5" />
              <span>Search…</span>
              <kbd className="ml-auto flex items-center gap-0.5 rounded border border-border bg-card px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">
                <Command className="size-2.5" />K
              </kbd>
            </button>
            <Link
              href="/monitoring#alerts"
              className="relative flex size-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
              aria-label="Alerts"
            >
              <Bell className="size-[17px]" />
              {alerts.length > 0 ? <span className="absolute right-1.5 top-1.5 flex size-4 items-center justify-center rounded-full bg-danger text-[9px] font-bold text-white">{alerts.length > 9 ? '9+' : alerts.length}</span> : null}
            </Link>
            <button onClick={toggleTheme} className="flex size-9 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground" aria-label="Toggle theme">
              {theme === 'dark' ? <Sun className="size-[17px]" /> : <Moon className="size-[17px]" />}
            </button>
            <span className="mx-1 hidden h-5 w-px bg-border sm:block" />
            <Button asChild size="sm" className="hidden sm:inline-flex">
              <Link href="/projects/new"><Plus /> New project</Link>
            </Button>
            <Link href="/settings" className="ml-0.5 flex size-8 items-center justify-center rounded-full border border-border bg-muted text-[11px] font-semibold text-foreground sm:hidden">
              {initials}
            </Link>
          </div>
        </header>

        <main className="flex-1 px-4 py-6 sm:px-6 lg:px-8 lg:py-7">
          <div key={pathname} className="mx-auto w-full max-w-[1440px] animate-fade-up">{children}</div>
        </main>

        <footer className="border-t border-border/70 px-4 py-4 text-[11.5px] text-muted-foreground sm:px-6 lg:px-8">
          <div className="mx-auto flex max-w-[1440px] flex-col items-start justify-between gap-1.5 sm:flex-row sm:items-center">
            <span>Cloud Panel · private personal cloud</span>
            <span className="flex items-center gap-1.5">
              <span className={cn('size-1.5 rounded-full', nodesOk ? 'bg-success' : stats && stats.nodes_total === 0 ? 'bg-muted-foreground/50' : 'bg-warning')} />
              {nodesOk ? 'All systems operational' : stats && stats.nodes_total === 0 ? 'No nodes connected' : 'Some nodes need attention'}
            </span>
          </div>
        </footer>
      </div>

      {paletteOpen ? (
        <div className="fixed inset-0 z-[130] flex items-start justify-center px-4 pt-[14vh]">
          <button className="absolute inset-0 bg-slate-950/35 backdrop-blur-[2px] animate-fade-in dark:bg-black/65" aria-label="Close quick jump" onClick={() => setPaletteOpen(false)} />
          <div className="relative w-full max-w-[520px] overflow-hidden rounded-2xl border border-border bg-card shadow-[0_24px_60px_-16px_rgba(15,23,42,0.25)] animate-fade-up dark:shadow-2xl">
            <div className="flex items-center gap-3 border-b border-border px-4">
              <Search className="size-4 text-muted-foreground" />
              <input
                autoFocus
                value={paletteQuery}
                onChange={(e) => setPaletteQuery(e.target.value)}
                placeholder="Search projects, databases, game servers, nodes, or pages…"
                className="h-12 flex-1 bg-transparent text-sm outline-none placeholder:text-muted-foreground/65"
              />
              <kbd className="rounded border border-border bg-surface-2 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground">ESC</kbd>
            </div>
            <div className="max-h-[56vh] overflow-y-auto p-2">
              {resourceHits.length > 0 ? (
                <>
                  <p className="px-3 pb-1.5 pt-2 text-[10.5px] font-semibold uppercase tracking-[0.1em] text-muted-foreground/70">Resources</p>
                  {resourceHits.map((item) => (
                    <button key={`${item.kind}-${item.href}-${item.label}`} onClick={() => { setPaletteOpen(false); router.push(item.href); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[13px] text-foreground transition-colors hover:bg-muted">
                      <item.icon className="size-4 shrink-0 text-primary" />
                      <span className="min-w-0 flex-1 truncate font-medium">{item.label}</span>
                      <span className="rounded-md bg-muted px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground">{item.kind}</span>
                    </button>
                  ))}
                </>
              ) : null}
              {createItems.length > 0 ? (
                <>
                  <p className="mt-1 px-3 pb-1.5 pt-2 text-[10.5px] font-semibold uppercase tracking-[0.1em] text-muted-foreground/70">Create</p>
                  {createItems.map((item) => (
                    <button key={item.href} onClick={() => { setPaletteOpen(false); router.push(item.href); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[13px] text-foreground transition-colors hover:bg-muted">
                      <item.icon className="size-4 text-muted-foreground" /> {item.label}
                    </button>
                  ))}
                </>
              ) : null}
              {navLinks.length > 0 ? (
                <>
                  <p className="mt-2 px-3 pb-1.5 pt-2 text-[10.5px] font-semibold uppercase tracking-[0.1em] text-muted-foreground/70">Navigate</p>
                  {navLinks.map((item) => (
                    <button key={item.href} onClick={() => { setPaletteOpen(false); router.push(item.href); }} className="flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-[13px] text-sidebar-foreground transition-colors hover:bg-muted hover:text-foreground">
                      <item.icon className="size-4 text-muted-foreground" /> {item.label}
                    </button>
                  ))}
                </>
              ) : null}
              {totalPaletteMatches === 0 ? <p className="px-3 py-6 text-center text-sm text-muted-foreground">No matches for “{paletteQuery}”</p> : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
