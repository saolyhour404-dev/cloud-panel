'use client';

import * as React from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import { Clock, Container, Gamepad2, History, LockKeyhole, Rocket, Server, ShieldCheck, SquareTerminal } from 'lucide-react';
import { cn, formatDate, relativeTime } from '@cloud-panel/shared';
import type { GameServer, Project } from '@cloud-panel/types';
import { gameServersApi, projectsApi, terminalApi } from '@/lib/api';
import { PageHeader, EmptyState } from '@/components/shared';
import { TerminalPane } from '@/components/terminal-pane';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

type Target = { key: string; kind: 'project' | 'game'; id: string; name: string; subtitle: string; running: boolean };

export default function TerminalPage() {
  const [selected, setSelected] = React.useState<Target | null>(null);
  const projectsQuery = useQuery({ queryKey: ['terminal-projects'], queryFn: () => projectsApi.list({ per_page: 50 }), refetchInterval: 20_000 });
  const gamesQuery = useQuery({ queryKey: ['game-servers'], queryFn: () => gameServersApi.list(), refetchInterval: 20_000 });
  const sessionsQuery = useQuery({ queryKey: ['terminal-sessions'], queryFn: terminalApi.sessions, refetchInterval: 15_000 });

  const targets: Target[] = [
    ...(projectsQuery.data?.data ?? []).filter((p: Project) => p.active_deployment_id).map((p) => ({ key: `project:${p.id}`, kind: 'project' as const, id: p.id, name: p.name, subtitle: `${p.runtime} · ${p.node?.name || 'node'}`, running: p.status === 'running' })),
    ...(gamesQuery.data ?? []).filter((g: GameServer) => g.container_name).map((g) => ({ key: `game:${g.id}`, kind: 'game' as const, id: g.id, name: g.name, subtitle: `${g.template?.name || 'Game'} · ${g.node?.name || 'node'}`, running: g.status === 'running' })),
  ];
  const sessions = sessionsQuery.data ?? [];

  return (
    <div className="space-y-5">
      <PageHeader title="Terminal" description="Secure web terminals and game server consoles through the node agents. Every session uses a single-use ticket, expires after inactivity and is recorded in the audit log." />

      <div className="grid gap-4 xl:grid-cols-[340px_1fr]">
        <div className="space-y-4">
          <Card className="overflow-hidden">
            <CardHeader><CardTitle className="flex items-center gap-2"><Container className="size-4 text-primary" /> Choose a target</CardTitle><CardDescription>Only running containers can be attached.</CardDescription></CardHeader>
            <CardContent className="max-h-[420px] space-y-2 overflow-y-auto pt-1">
              {targets.length === 0 ? <EmptyState icon={SquareTerminal} title="Nothing to connect to" description="Deploy a project or start a game server and it will appear here." className="border-0 py-8" action={<Button size="sm" asChild><Link href="/projects/new">New project</Link></Button>} /> : targets.map((target) => (
                <button key={target.key} type="button" disabled={!target.running} onClick={() => setSelected(target)} className={cn('flex w-full items-center justify-between gap-3 rounded-xl border p-3 text-left transition-all disabled:cursor-not-allowed disabled:opacity-50', selected?.key === target.key ? 'border-primary/50 bg-primary/[0.07] ring-2 ring-primary/15' : 'border-border bg-surface/40 hover:border-border-strong')}>
                  <div className="flex min-w-0 items-center gap-2.5">
                    <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg border', target.kind === 'game' ? 'border-accent/20 bg-accent/10 text-accent' : 'border-primary/20 bg-primary/10 text-primary')}>{target.kind === 'game' ? <Gamepad2 className="size-4" /> : <Rocket className="size-4" />}</span>
                    <div className="min-w-0"><p className="truncate text-[13px] font-medium">{target.name}</p><p className="truncate text-[11px] text-muted-foreground">{target.subtitle}</p></div>
                  </div>
                  <StatusBadge label={target.running ? (target.kind === 'game' ? 'Console' : 'Shell') : 'Stopped'} tone={target.running ? 'success' : 'neutral'} />
                </button>
              ))}
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle className="flex items-center gap-2 text-sm"><ShieldCheck className="size-4 text-success" /> Security model</CardTitle></CardHeader>
            <CardContent className="space-y-2.5 text-[12px] leading-relaxed text-muted-foreground">
              <p className="flex gap-2"><LockKeyhole className="mt-0.5 size-3.5 shrink-0 text-primary" /> Tickets are random, single-use, hashed at rest and expire after 60 seconds.</p>
              <p className="flex gap-2"><Server className="mt-0.5 size-3.5 shrink-0 text-primary" /> The browser connects to the API WebSocket gateway; only the gateway talks to the node agent with HMAC-signed requests.</p>
              <p className="flex gap-2"><ShieldCheck className="mt-0.5 size-3.5 shrink-0 text-primary" /> Shells run inside the workload container, never on the host. No Docker socket is exposed to the browser.</p>
              <p className="flex gap-2"><Clock className="mt-0.5 size-3.5 shrink-0 text-primary" /> Sessions close after 15 minutes of inactivity or 4 hours maximum.</p>
            </CardContent>
          </Card>
        </div>

        <div className="min-w-0 space-y-4">
          {selected ? (
            <TerminalPane key={selected.key} target={selected.kind === 'project' ? { project_id: selected.id } : { game_server_id: selected.id }} mode={selected.kind === 'project' ? 'shell' : 'console'} title={`${selected.name} · ${selected.kind === 'project' ? 'container shell' : 'game console'}`} heightClass="h-[560px]" hint="Type 'exit' to close the shell. Resize is forwarded to the remote PTY. Reconnect opens a fresh authorized session." />
          ) : (
            <div className="flex h-[620px] flex-col items-center justify-center rounded-2xl border border-dashed border-border-strong bg-[#07080d] text-center">
              <div className="flex size-14 items-center justify-center rounded-2xl border border-white/10 bg-white/[0.04] text-[#a78bfa]"><SquareTerminal className="size-6" /></div>
              <p className="mt-4 text-sm font-medium text-slate-200">Select a running project or game server</p>
              <p className="mt-1.5 max-w-sm text-xs leading-relaxed text-slate-500">A container shell or game console will open here. Each connection is authorized separately and logged with your account, IP and target container.</p>
            </div>
          )}

          <Card className="overflow-hidden">
            <CardHeader><CardTitle className="flex items-center gap-2"><History className="size-4 text-primary" /> Recent sessions</CardTitle><CardDescription>Audit of terminal and console sessions, newest first</CardDescription></CardHeader>
            <CardContent className="pt-0">
              {sessions.length === 0 ? <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-xs text-muted-foreground">No terminal sessions yet.</p> : (
                <div className="divide-y divide-border">
                  {sessions.slice(0, 10).map((s) => {
                    const ses = s as { id: string; label?: string | null; container_name: string; mode: string; status: string; started_at?: string | null; ended_at?: string | null; end_reason?: string | null; created_at: string; project?: { name: string } | null; game_server?: { name: string } | null; node?: { name: string } | null };
                    return (
                      <div key={ses.id} className="flex flex-col gap-1.5 py-3 sm:flex-row sm:items-center sm:justify-between">
                        <div className="min-w-0"><p className="flex flex-wrap items-center gap-2 text-[13px] font-medium"><span>{ses.project?.name || ses.game_server?.name || ses.label || 'Session'}</span><Badge variant="secondary">{ses.mode}</Badge><StatusBadge label={ses.status} tone={ses.status === 'active' ? 'success' : ses.status === 'failed' ? 'danger' : 'neutral'} /></p><p className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">{ses.container_name} · {ses.node?.name || 'node'}{ses.end_reason ? ` · ended: ${ses.end_reason.replace(/_/g, ' ')}` : ''}</p></div>
                        <span className="shrink-0 text-[11px] text-muted-foreground">{ses.started_at ? `started ${relativeTime(ses.started_at)}` : `requested ${relativeTime(ses.created_at)}`}{ses.ended_at ? ` · ended ${relativeTime(ses.ended_at)}` : ''}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
