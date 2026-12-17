'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ChevronLeft, ChevronRight, Container as ContainerIcon, MoreHorizontal, Play, RefreshCw, RotateCw, ScrollText, Search, Square, Trash2 } from 'lucide-react';
import { cn, formatBytes, formatDate, formatMb, getErrorMessage, relativeTime } from '@cloud-panel/shared';
import type { Container } from '@cloud-panel/types';
import { containersApi } from '@/lib/api';
import { PageHeader, EmptyState, ErrorState, TableSkeleton, ConfirmDialog, CopyButton } from '@/components/shared';
import { AutoScrollLogBox } from '@/components/log-viewer';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge, type BadgeProps } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, Table, TBody, TD, TH, THead, TR } from '@/components/ui/overlays';

function containerTone(status: string): 'success' | 'danger' | 'info' | 'warning' | 'neutral' {
  if (status === 'running') return 'success';
  if (status === 'restarting') return 'info';
  if (status === 'paused') return 'warning';
  return 'neutral';
}

export default function ContainersPage() {
  const queryClient = useQueryClient();
  const [page, setPage] = React.useState(1);
  const [search, setSearch] = React.useState('');
  const [debounced, setDebounced] = React.useState('');
  const [status, setStatus] = React.useState('all');
  const [logContainer, setLogContainer] = React.useState<Container | null>(null);
  const [logAutoScroll, setLogAutoScroll] = React.useState(true);
  const [deleteTarget, setDeleteTarget] = React.useState<Container | null>(null);

  React.useEffect(() => { const t = setTimeout(() => { setDebounced(search); setPage(1); }, 300); return () => clearTimeout(t); }, [search]);

  const query = useQuery({ queryKey: ['containers', { page, search: debounced, status }], queryFn: () => containersApi.list({ page, search: debounced, status: status === 'all' ? undefined : status, per_page: 25 }), refetchInterval: 15_000 });
  const logsQuery = useQuery({ queryKey: ['container-logs', logContainer?.id], queryFn: () => containersApi.logs(logContainer!.id, 300), enabled: Boolean(logContainer), refetchInterval: logContainer ? 4000 : false });

  const action = useMutation({
    mutationFn: ({ c, act }: { c: Container; act: 'start' | 'stop' | 'restart' | 'kill' }) => containersApi.action(c.id, act),
    onSuccess: (_d, v) => { toast.success(`${v.c.name}: ${v.act} completed`); void queryClient.invalidateQueries({ queryKey: ['containers'] }); void queryClient.invalidateQueries({ queryKey: ['overview'] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const remove = useMutation({
    mutationFn: (c: Container) => containersApi.remove(c.id),
    onSuccess: () => { toast.success('Container removed'); setDeleteTarget(null); void queryClient.invalidateQueries({ queryKey: ['containers'] }); },
    onError: (e) => toast.error(errorText(e)),
  });

  const items = query.data?.data ?? [];
  const meta = query.data?.meta;

  return (
    <div className="space-y-5">
      <PageHeader title="Docker Containers" description="Live view of every container across your nodes, reconciled directly from the Docker daemons by the agents. Managed workload containers must be removed from their resource pages." actions={<Button variant="secondary" onClick={() => void query.refetch()}><RefreshCw className={cn(query.isFetching && 'animate-spin')} /> Refresh from nodes</Button>} />
      <Card><CardContent className="flex flex-col gap-3 p-4 pt-4 sm:flex-row sm:items-center">
        <Input icon={<Search />} placeholder="Search by container name or image…" value={search} onChange={(e) => setSearch(e.target.value)} className="sm:max-w-sm" />
        <Select value={status} onValueChange={(v) => { setStatus(v); setPage(1); }}><SelectTrigger className="sm:w-[160px]"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">All states</SelectItem><SelectItem value="running">Running</SelectItem><SelectItem value="exited">Exited</SelectItem><SelectItem value="paused">Paused</SelectItem><SelectItem value="restarting">Restarting</SelectItem></SelectContent></Select>
        <span className="ml-auto text-xs text-muted-foreground">{meta ? `${meta.total} containers` : ''}</span>
      </CardContent></Card>
      <Card className="overflow-hidden">
        {query.isLoading ? <TableSkeleton rows={7} cols={6} /> : query.error ? <div className="p-5"><ErrorState error={query.error} onRetry={() => void query.refetch()} /></div> : items.length === 0 ? (
          <div className="p-5"><EmptyState icon={ContainerIcon} title="No containers found" description="Deploy a project, database or game server — or run any container on a connected node — and it will appear here." action={<Button asChild><Link href="/projects/new">Create a project</Link></Button>} /></div>
        ) : (
          <>
            <Table>
              <THead><TR className="hover:bg-transparent"><TH className="pl-5">Container</TH><TH>State</TH><TH>Owner</TH><TH>Node</TH><TH>Ports</TH><TH>CPU / RAM</TH><TH className="pr-5 text-right">Actions</TH></TR></THead>
              <TBody>
                {items.map((c) => (
                  <TR key={c.id}>
                    <TD className="pl-5"><div className="flex items-center gap-2.5"><span className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg border', c.status === 'running' ? 'border-success/20 bg-success/10 text-success' : 'border-border bg-surface-2 text-muted-foreground')}><ContainerIcon className="size-4" /></span><div className="min-w-0"><p className="max-w-[240px] truncate font-mono text-[12.5px] font-medium">{c.name}</p><p className="max-w-[240px] truncate text-[11px] text-muted-foreground">{c.image || '—'}</p></div></div></TD>
                    <TD><StatusBadge label={c.status} tone={containerTone(c.status)} pulse={c.status === 'restarting'} /></TD>
                    <TD>{c.project ? <Link href={`/projects/${c.project.id}`} className="text-[13px] font-medium hover:text-primary">{c.project.name}</Link> : c.game_server ? <Link href={`/game-servers/${c.game_server.id}`} className="text-[13px] font-medium hover:text-primary">{c.game_server.name}</Link> : c.database ? <Link href={`/databases/${c.database.id}`} className="text-[13px] font-medium hover:text-primary">{c.database.name}</Link> : <Badge variant="secondary">Unmanaged</Badge>}</TD>
                    <TD><span className="text-[13px] text-muted-foreground">{c.node?.name || '—'}</span></TD>
                    <TD><div className="flex max-w-[220px] flex-wrap gap-1">{(c.ports ?? []).length === 0 ? <span className="text-xs text-muted-foreground">internal only</span> : (c.ports ?? []).slice(0, 3).map((p, i) => <Badge key={i} variant="outline" className="font-mono text-[10.5px]">{p.host ? `${p.host}→` : ''}{p.container}/{p.protocol || 'tcp'}</Badge>)}</div></TD>
                    <TD><span className="whitespace-nowrap font-mono text-[11.5px] text-muted-foreground">{c.stats ? `${c.stats.cpu_percent.toFixed(1)}% · ${formatMb(c.stats.memory_usage_mb)}` : '—'}</span></TD>
                    <TD className="pr-5 text-right">
                      <DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={`Actions for ${c.name}`}><MoreHorizontal /></Button></DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-[200px]"><DropdownMenuLabel className="truncate">{c.name}</DropdownMenuLabel>
                          <DropdownMenuItem disabled={action.isPending || c.status === 'running'} onSelect={() => action.mutate({ c, act: 'start' })}><Play /> Start</DropdownMenuItem>
                          <DropdownMenuItem disabled={action.isPending || c.status !== 'running'} onSelect={() => action.mutate({ c, act: 'restart' })}><RotateCw /> Restart</DropdownMenuItem>
                          <DropdownMenuItem disabled={action.isPending || c.status !== 'running'} onSelect={() => action.mutate({ c, act: 'stop' })}><Square /> Stop</DropdownMenuItem>
                          <DropdownMenuItem disabled={action.isPending || c.status !== 'running'} onSelect={() => action.mutate({ c, act: 'kill' })}><Square /> Kill</DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => { setLogAutoScroll(true); setLogContainer(c); }}><ScrollText /> View logs</DropdownMenuItem>
                          {!c.project_id && !c.game_server_id && !c.database_instance_id ? <><DropdownMenuSeparator /><DropdownMenuItem destructive onSelect={() => setDeleteTarget(c)}><Trash2 /> Remove container</DropdownMenuItem></> : null}
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
            {meta && meta.last_page > 1 ? <div className="flex items-center justify-between border-t border-border px-5 py-3"><span className="text-xs text-muted-foreground">Page {meta.current_page} of {meta.last_page}</span><div className="flex gap-2"><Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}><ChevronLeft /> Previous</Button><Button variant="secondary" size="sm" disabled={page >= meta.last_page} onClick={() => setPage((p) => p + 1)}>Next <ChevronRight /></Button></div></div> : null}
          </>
        )}
      </Card>

      <Dialog open={Boolean(logContainer)} onOpenChange={(open) => !open && setLogContainer(null)}>
        <DialogContent size="xl" className="h-[82vh]">
          <DialogHeader><DialogTitle className="flex items-center gap-2"><ScrollText className="size-4 text-primary" /> <span className="truncate font-mono">{logContainer?.name}</span></DialogTitle><DialogDescription>{logContainer?.image} · live container logs (last 300 lines, refreshes while open)</DialogDescription></DialogHeader>
          <DialogBody className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#07080d] p-0">
            <AutoScrollLogBox
              watchValue={logsQuery.data?.logs || ''}
              rawText={logsQuery.data?.available ? (logsQuery.data.logs || '') : undefined}
              downloadName={`${logContainer?.name || 'container'}-logs.txt`}
              autoScroll={logAutoScroll}
              onAutoScrollChange={setLogAutoScroll}
              scrollClassName="p-5 font-mono text-[12.5px] leading-relaxed text-slate-300"
            >
              {logsQuery.isLoading ? 'Loading logs…' : logsQuery.error ? <span className="text-red-300">{getErrorMessage(logsQuery.error)}</span> : logsQuery.data?.available ? <pre className="whitespace-pre-wrap break-words">{logsQuery.data.logs || 'No logs written yet.'}</pre> : <span className="text-slate-400">{logsQuery.data?.message || 'Logs unavailable.'}</span>}
            </AutoScrollLogBox>
          </DialogBody>
          <DialogFooter>
            <label className="mr-auto flex h-8 cursor-pointer items-center gap-2 rounded-lg border border-border bg-surface/60 px-2.5 text-xs text-muted-foreground">
              <input type="checkbox" checked={logAutoScroll} onChange={(e) => setLogAutoScroll(e.target.checked)} className="size-3.5 accent-[#7c5cff]" />
              Auto-scroll
            </label>
            <CopyButton value={logsQuery.data?.logs || ''} label="Copy logs" variant="secondary" />
            <Button variant="secondary" onClick={() => setLogContainer(null)}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)} title={`Remove ${deleteTarget?.name}?`} description="The agent force-removes this unmanaged container from Docker. Named volumes attached to it are kept." confirmLabel="Remove container" loading={remove.isPending} onConfirm={() => deleteTarget && remove.mutate(deleteTarget)} />
    </div>
  );
}

function errorText(error: unknown): string {
  const e = error as { errors?: Record<string, string[]>; message?: string };
  const first = e?.errors ? Object.values(e.errors)[0]?.[0] : null;
  return first || e?.message || getErrorMessage(error);
}
