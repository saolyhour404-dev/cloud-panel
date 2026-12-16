'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { CheckCircle2, ChevronLeft, ChevronRight, History, RefreshCw, Rocket, ScrollText, Search, XCircle } from 'lucide-react';
import { cn, DEPLOYMENT_STATUS_LABELS, formatDate, formatDuration, getErrorMessage, PROJECT_STATUS_TONES, relativeTime } from '@cloud-panel/shared';
import type { Deployment } from '@cloud-panel/types';
import { deploymentsApi, projectsApi } from '@/lib/api';
import { PageHeader, EmptyState, ErrorState, TableSkeleton, RuntimeMark, ConfirmDialog } from '@/components/shared';
import { AutoScrollLogBox } from '@/components/log-viewer';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { StatusBadge } from '@/components/ui/badge';
import { Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Progress, Skeleton, Table, TBody, TD, TH, THead, TR } from '@/components/ui/overlays';

const ACTIVE = ['queued', 'preparing', 'building', 'deploying', 'healthcheck'];

export default function DeploymentsPage() {
  const queryClient = useQueryClient();
  const [page, setPage] = React.useState(1);
  const [status, setStatus] = React.useState('all');
  const [search, setSearch] = React.useState('');
  const [debounced, setDebounced] = React.useState('');
  const [selected, setSelected] = React.useState<Deployment | null>(null);
  const [rollbackTarget, setRollbackTarget] = React.useState<Deployment | null>(null);

  React.useEffect(() => { const t = setTimeout(() => { setDebounced(search); setPage(1); }, 300); return () => clearTimeout(t); }, [search]);

  const query = useQuery({
    queryKey: ['deployments', { page, status, search: debounced }],
    queryFn: () => deploymentsApi.global({ page, status: status === 'all' ? undefined : status, search: debounced, per_page: 15 }),
    refetchInterval: (q) => {
      const rows = (q.state.data as { data?: Deployment[] } | undefined)?.data ?? [];
      return rows.some((d) => ACTIVE.includes(d.status)) ? 3000 : false;
    },
    refetchIntervalInBackground: false,
  });
  const [showFullLog, setShowFullLog] = React.useState(false);
  const [autoScroll, setAutoScroll] = React.useState(true);
  const detail = useQuery({
    queryKey: ['deployment', selected?.id, selected?.project_id],
    queryFn: () => projectsApi.deployment(selected!.project_id, selected!.id),
    enabled: Boolean(selected),
    refetchInterval: (q) => (ACTIVE.includes((q.state.data as Deployment | undefined)?.status || '') ? 2500 : false),
    refetchIntervalInBackground: false,
  });
  const rollback = useMutation({
    mutationFn: (d: Deployment) => projectsApi.rollback(d.project_id, d.id),
    onSuccess: () => { toast.success('Rollback queued'); setRollbackTarget(null); void queryClient.invalidateQueries({ queryKey: ['deployments'] }); void queryClient.invalidateQueries({ queryKey: ['overview'] }); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const items = query.data?.data ?? [];
  const meta = query.data?.meta;

  return (
    <div className="space-y-5">
      <PageHeader title="Deployments" description="Every build across all projects with live progress, isolated build logs and one-click rollback to a healthy release." actions={<Button variant="secondary" onClick={() => void query.refetch()}><RefreshCw className={query.isFetching ? 'animate-spin' : ''} /> Refresh</Button>} />
      <Card><CardContent className="flex flex-col gap-3 p-4 pt-4 sm:flex-row sm:items-center">
        <Input icon={<Search />} placeholder="Search by project name…" value={search} onChange={(e) => setSearch(e.target.value)} className="sm:max-w-sm" />
        <Select value={status} onValueChange={(v) => { setStatus(v); setPage(1); }}>
          <SelectTrigger className="sm:w-[180px]"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All statuses</SelectItem><SelectItem value="success">Live / success</SelectItem><SelectItem value="failed">Failed</SelectItem><SelectItem value="queued">Queued</SelectItem><SelectItem value="building">Building</SelectItem><SelectItem value="deploying">Deploying</SelectItem><SelectItem value="healthcheck">Health check</SelectItem><SelectItem value="rolled_back">Rolled back</SelectItem>
          </SelectContent>
        </Select>
        <span className="ml-auto text-xs text-muted-foreground">{meta ? `${meta.total} deployments` : ''}</span>
      </CardContent></Card>
      <Card className="overflow-hidden">
        {query.isLoading ? <TableSkeleton rows={7} cols={6} /> : query.error ? <div className="p-5"><ErrorState error={query.error} onRetry={() => void query.refetch()} /></div> : items.length === 0 ? (
          <div className="p-5"><EmptyState icon={Rocket} title="No deployments found" description="Deploy a project and its build pipeline, live progress and logs will show up here." action={<Button asChild><Link href="/projects/new">Create a project</Link></Button>} /></div>
        ) : (
          <>
            <Table>
              <THead><TR className="hover:bg-transparent"><TH className="pl-5">Project</TH><TH>Deployment</TH><TH>Status</TH><TH>Trigger</TH><TH>Started</TH><TH>Duration</TH><TH className="pr-5 text-right">Actions</TH></TR></THead>
              <TBody>
                {items.map((d) => (
                  <TR key={d.id}>
                    <TD className="pl-5"><Link href={`/projects/${d.project_id}`} className="flex items-center gap-2.5 hover:text-primary"><RuntimeMark runtime={d.project?.runtime || 'auto'} className="size-8 rounded-lg text-[9px]" /><span className="text-[13px] font-medium">{d.project?.name || 'Unknown'}</span></Link></TD>
                    <TD><span className="font-mono text-[13px] font-medium">#{d.number}</span>{d.rollback_of_id ? <StatusBadge label="Rollback" tone="warning" className="ml-2" /> : null}{d.commit_sha ? <span className="ml-2 font-mono text-[11px] text-muted-foreground">{d.commit_sha.slice(0, 7)}</span> : null}</TD>
                    <TD><StatusBadge label={DEPLOYMENT_STATUS_LABELS[d.status] || d.status} tone={PROJECT_STATUS_TONES[d.status] || 'neutral'} pulse={ACTIVE.includes(d.status)} /></TD>
                    <TD><span className="text-xs text-muted-foreground">{d.triggered_by || 'System'}</span></TD>
                    <TD><span className="whitespace-nowrap text-xs text-muted-foreground">{relativeTime(d.created_at)}</span></TD>
                    <TD><span className="font-mono text-xs text-muted-foreground">{d.duration_seconds !== null && d.duration_seconds !== undefined ? formatDuration(d.duration_seconds) : ACTIVE.includes(d.status) ? 'running' : '—'}</span></TD>
                    <TD className="pr-5 text-right"><div className="flex justify-end gap-1.5"><Button variant="secondary" size="sm" onClick={() => { setAutoScroll(true); setSelected(d); }}><ScrollText /> Logs</Button>{d.status === 'success' && d.image_tag ? <Button variant="outline" size="sm" onClick={() => setRollbackTarget(d)}><History /> Rollback</Button> : null}</div></TD>
                  </TR>
                ))}
              </TBody>
            </Table>
            {meta && meta.last_page > 1 ? <div className="flex items-center justify-between border-t border-border px-5 py-3"><span className="text-xs text-muted-foreground">Page {meta.current_page} of {meta.last_page}</span><div className="flex gap-2"><Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}><ChevronLeft /> Previous</Button><Button variant="secondary" size="sm" disabled={page >= meta.last_page} onClick={() => setPage((p) => p + 1)}>Next <ChevronRight /></Button></div></div> : null}
          </>
        )}
      </Card>

      <Dialog open={Boolean(selected)} onOpenChange={(open) => { if (!open) { setSelected(null); setShowFullLog(false); } }}>
        <DialogContent size="xl" className="h-[86vh]">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">Deployment #{selected?.number} — {selected?.project?.name} {detail.data ? <StatusBadge label={DEPLOYMENT_STATUS_LABELS[detail.data.status] || detail.data.status} tone={PROJECT_STATUS_TONES[detail.data.status] || 'neutral'} pulse={ACTIVE.includes(detail.data.status)} /> : null}</DialogTitle>
            <DialogDescription>{formatDate(selected?.created_at || null)} · triggered by {selected?.triggered_by || 'system'}{selected?.commit_message ? ` · ${selected.commit_message}` : ''}</DialogDescription>
          </DialogHeader>
          {detail.data && ACTIVE.includes(detail.data.status) ? <div className="border-b border-border bg-primary/[0.04] px-6 py-3"><div className="mb-2 flex items-center justify-between text-xs"><span className="font-medium text-primary">{detail.data.step || 'In progress'}</span><span className="font-mono text-muted-foreground">{detail.data.progress}%</span></div><Progress value={detail.data.progress} /></div> : null}
          <DialogBody className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#07080d] p-0">
            {detail.isLoading ? <div className="space-y-3 p-5">{[...Array(8)].map((_, i) => <Skeleton key={i} className="h-4 w-full bg-white/10" />)}</div> : detail.data ? (() => {
              const fullLog = detail.data.build_logs || '';
              const isLarge = fullLog.length > 60000;
              const displayedLog = !showFullLog && isLarge ? fullLog.slice(-60000) : fullLog;
              return (
                <AutoScrollLogBox
                  watchValue={displayedLog}
                  autoScroll={autoScroll}
                  onAutoScrollChange={setAutoScroll}
                  scrollClassName="p-5 font-mono text-[12.5px] leading-relaxed text-slate-300"
                >
                  {detail.data.error_message ? <div className="mb-4 rounded-xl border border-red-400/25 bg-red-400/10 px-4 py-3 text-red-300"><span className="font-semibold">Error:</span> {detail.data.error_message}</div> : null}
                  {isLarge && !showFullLog ? (
                    <div className="mb-3 flex items-center justify-between rounded-lg border border-white/10 bg-white/[0.04] px-3 py-2 text-xs text-slate-400">
                      <span>Showing latest 60 KB of {Math.round(fullLog.length / 1024)} KB to keep the browser fast.</span>
                      <Button size="xs" variant="secondary" onClick={() => setShowFullLog(true)}>Show full log</Button>
                    </div>
                  ) : null}
                  <pre className="whitespace-pre-wrap break-words">{displayedLog || 'No build logs recorded.'}</pre>
                </AutoScrollLogBox>
              );
            })() : <div className="p-5 text-sm text-red-300">{getErrorMessage(detail.error)}</div>}
          </DialogBody>
          <DialogFooter>
            <label className="mr-auto flex h-8 cursor-pointer items-center gap-2 rounded-lg border border-border bg-surface/60 px-2.5 text-xs text-muted-foreground">
              <input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} className="size-3.5 accent-[#7c5cff]" />
              Auto-scroll
            </label>
            <Button variant="secondary" onClick={() => setSelected(null)}>Close</Button>
            {detail.data?.status === 'success' && detail.data.image_tag ? <Button onClick={() => { setRollbackTarget(detail.data!); setSelected(null); }}><History /> Roll back to this version</Button> : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog open={Boolean(rollbackTarget)} onOpenChange={(open) => !open && setRollbackTarget(null)} title={`Roll back ${rollbackTarget?.project?.name || 'project'} to #${rollbackTarget?.number}?`} description="A new deployment will start from the previous image, wait for its health check, then replace the live container. Environment variables stay as currently configured." confirmLabel="Start rollback" destructive={false} loading={rollback.isPending} onConfirm={() => rollbackTarget && rollback.mutate(rollbackTarget)} />
    </div>
  );
}
