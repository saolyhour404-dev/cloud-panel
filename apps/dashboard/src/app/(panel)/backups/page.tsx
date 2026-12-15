'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Archive, CheckCircle2, ChevronLeft, ChevronRight, Database, Download, FolderKanban, Gamepad2, HardDrive, MoreHorizontal, Plus, RefreshCw, RotateCw, Search, ShieldCheck, Trash2 } from 'lucide-react';
import { cn, formatBytes, formatDate, getErrorMessage, relativeTime } from '@cloud-panel/shared';
import type { Backup } from '@cloud-panel/types';
import { ApiError, backupsApi, databasesApi, gameServersApi, projectsApi } from '@/lib/api';
import { PageHeader, EmptyState, ErrorState, TableSkeleton, ConfirmDialog, StatCard } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { Field, Input, NativeSelect, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, Table, TBody, TD, TH, THead, TR } from '@/components/ui/overlays';

const TYPE_META: Record<string, { label: string; icon: React.ComponentType<{ className?: string }> }> = {
  project: { label: 'Project', icon: FolderKanban },
  database: { label: 'Database', icon: Database },
  game_server: { label: 'Game server', icon: Gamepad2 },
  configuration: { label: 'Configuration', icon: ShieldCheck },
};

function backupTone(status: string): 'success' | 'danger' | 'info' | 'warning' | 'neutral' {
  if (status === 'completed') return 'success';
  if (status === 'failed') return 'danger';
  if (['pending', 'running', 'restoring', 'verified'].includes(status)) return 'info';
  return 'neutral';
}

export default function BackupsPage() {
  const queryClient = useQueryClient();
  const [page, setPage] = React.useState(1);
  const [type, setType] = React.useState('all');
  const [search, setSearch] = React.useState('');
  const [debounced, setDebounced] = React.useState('');
  const [createOpen, setCreateOpen] = React.useState(false);
  const [form, setForm] = React.useState({ type: 'project', target: '' });
  const [restoreTarget, setRestoreTarget] = React.useState<Backup | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<Backup | null>(null);

  React.useEffect(() => { const t = setTimeout(() => { setDebounced(search); setPage(1); }, 300); return () => clearTimeout(t); }, [search]);

  const query = useQuery({ queryKey: ['backups', { page, type, search: debounced }], queryFn: () => backupsApi.list({ page, type: type === 'all' ? undefined : type, per_page: 15 }), refetchInterval: (q) => ((q.state.data?.data ?? []).some((b) => ['pending', 'running', 'restoring'].includes(b.status)) ? 2500 : 15_000) });
  const projectsQuery = useQuery({ queryKey: ['projects-all'], queryFn: () => projectsApi.list({ per_page: 50 }), enabled: createOpen });
  const dbsQuery = useQuery({ queryKey: ['databases'], queryFn: databasesApi.list, enabled: createOpen });
  const gamesQuery = useQuery({ queryKey: ['game-servers'], queryFn: () => gameServersApi.list(), enabled: createOpen });
  const allQuery = useQuery({ queryKey: ['backup-stats'], queryFn: () => backupsApi.list({ per_page: 50 }), refetchInterval: 30_000 });

  const items = (query.data?.data ?? []).filter((b) => b.name.toLowerCase().includes(debounced.toLowerCase()));
  const meta = query.data?.meta;
  const all = allQuery.data?.data ?? [];
  const totalSize = all.reduce((sum, b) => sum + (b.size_bytes || 0), 0);
  const verified = all.filter((b) => b.verified_at).length;

  const create = useMutation({
    mutationFn: () => backupsApi.create({ type: form.type as 'project' | 'database' | 'game_server' | 'configuration', project_id: form.type === 'project' ? form.target : undefined, database_instance_id: form.type === 'database' ? form.target : undefined, game_server_id: form.type === 'game_server' ? form.target : undefined }),
    onSuccess: () => { toast.success('Backup started', { description: 'Status updates automatically as the archive is created and verified.' }); setCreateOpen(false); setForm({ type: 'project', target: '' }); void queryClient.invalidateQueries({ queryKey: ['backups'] }); void queryClient.invalidateQueries({ queryKey: ['backup-stats'] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const restore = useMutation({ mutationFn: (b: Backup) => backupsApi.restore(b.id), onSuccess: (res) => { toast.success('Restore started', { description: res.message }); setRestoreTarget(null); void queryClient.invalidateQueries({ queryKey: ['backups'] }); }, onError: (e) => toast.error(errorText(e)) });
  const verify = useMutation({ mutationFn: (b: Backup) => backupsApi.verify(b.id), onSuccess: (res) => { toast.success('Backup verified', { description: res.message }); void queryClient.invalidateQueries({ queryKey: ['backups'] }); }, onError: (e) => toast.error(errorText(e)) });
  const remove = useMutation({ mutationFn: (b: Backup) => backupsApi.remove(b.id), onSuccess: () => { toast.success('Backup deleted'); setDeleteTarget(null); void queryClient.invalidateQueries({ queryKey: ['backups'] }); void queryClient.invalidateQueries({ queryKey: ['backup-stats'] }); }, onError: (e) => toast.error(errorText(e)) });

  const targetOptions = form.type === 'project' ? (projectsQuery.data?.data ?? []).map((p) => ({ id: p.id, label: p.name })) : form.type === 'database' ? (dbsQuery.data ?? []).map((d) => ({ id: d.id, label: `${d.name} (${d.engine})` })) : form.type === 'game_server' ? (gamesQuery.data ?? []).map((g) => ({ id: g.id, label: g.name })) : [];

  return (
    <div className="space-y-5">
      <PageHeader title="Backups" description="Automatic and manual backups of project volumes, databases, game servers and panel configuration. Archives are checksummed, verified and stored outside the workloads they protect." actions={<><Button variant="secondary" onClick={() => { void query.refetch(); void allQuery.refetch(); }}><RefreshCw className={cn(query.isFetching && 'animate-spin')} /> Refresh</Button><Button onClick={() => { setForm({ type: 'project', target: '' }); setCreateOpen(true); }}><Plus /> Create backup</Button></>} />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard label="Stored backups" value={all.length} icon={Archive} tone="purple" hint={<span>Across projects, databases and game servers</span>} />
        <StatCard label="Backup storage used" value={formatBytes(totalSize)} icon={HardDrive} tone="info" hint={<span>Backup disk · {String((allQuery.data as unknown as { disk?: string })?.disk || 'configured storage')}</span>} />
        <StatCard label="Verified archives" value={`${verified} / ${all.length}`} icon={ShieldCheck} tone="success" hint={<span>SHA-256 checksums recorded on completion</span>} />
        <StatCard label="Last backup" value={all[0] ? relativeTime(all[0].created_at) : '—'} icon={CheckCircle2} tone="warning" hint={<span>{all[0] ? `${all[0].name} · ${all[0].status}` : 'No backups yet'}</span>} />
      </div>

      <Card><CardContent className="flex flex-col gap-3 p-4 pt-4 sm:flex-row sm:items-center">
        <Input icon={<Search />} placeholder="Search backups…" value={search} onChange={(e) => setSearch(e.target.value)} className="sm:max-w-xs" />
        <Select value={type} onValueChange={(v) => { setType(v); setPage(1); }}><SelectTrigger className="sm:w-[170px]"><SelectValue /></SelectTrigger><SelectContent><SelectItem value="all">All types</SelectItem><SelectItem value="project">Projects</SelectItem><SelectItem value="database">Databases</SelectItem><SelectItem value="game_server">Game servers</SelectItem><SelectItem value="configuration">Configuration</SelectItem></SelectContent></Select>
        <span className="ml-auto text-xs text-muted-foreground">{meta ? `${meta.total} backups` : ''}</span>
      </CardContent></Card>

      <Card className="overflow-hidden">
        {query.isLoading ? <TableSkeleton rows={6} cols={6} /> : query.error ? <div className="p-5"><ErrorState error={query.error} onRetry={() => void query.refetch()} /></div> : items.length === 0 ? (
          <div className="p-5"><EmptyState icon={Archive} title="No backups yet" description="Create a backup of a project volume, database dump, game server files or panel configuration. Configure schedules per resource to keep them coming automatically." action={<Button onClick={() => setCreateOpen(true)}><Plus /> Create your first backup</Button>} /></div>
        ) : (
          <>
            <Table>
              <THead><TR className="hover:bg-transparent"><TH className="pl-5">Backup</TH><TH>Type</TH><TH>Status</TH><TH>Size</TH><TH>Created</TH><TH>Verified</TH><TH className="pr-5 text-right">Actions</TH></TR></THead>
              <TBody>
                {items.map((b) => {
                  const Icon = TYPE_META[b.type]?.icon || Archive;
                  const busy = ['pending', 'running', 'restoring'].includes(b.status);
                  return (
                    <TR key={b.id}>
                      <TD className="pl-5"><div className="flex items-center gap-2.5"><span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-2 text-primary"><Icon className="size-4" /></span><div className="min-w-0"><p className="truncate text-[13px] font-medium">{b.name}</p><p className="truncate text-[11px] text-muted-foreground">{b.project?.name || b.database?.name || b.game_server?.name || (b.type === 'configuration' ? 'Panel settings, projects, domains, nodes (no secrets)' : '—')}</p></div></div></TD>
                      <TD><Badge variant="secondary">{TYPE_META[b.type]?.label || b.type}</Badge></TD>
                      <TD><StatusBadge label={b.status} tone={backupTone(b.status)} pulse={busy} />{b.error_message ? <p className="mt-1 max-w-[200px] truncate text-[11px] text-danger" title={b.error_message}>{b.error_message}</p> : null}</TD>
                      <TD><span className="whitespace-nowrap font-mono text-xs text-muted-foreground">{b.size_bytes ? formatBytes(b.size_bytes) : '—'}</span></TD>
                      <TD><span className="whitespace-nowrap text-xs text-muted-foreground">{formatDate(b.created_at)}</span></TD>
                      <TD>{b.verified_at ? <span className="flex items-center gap-1.5 text-xs text-success"><CheckCircle2 className="size-3.5" /> {relativeTime(b.verified_at)}</span> : <span className="text-xs text-muted-foreground">—</span>}{b.restored_at ? <p className="mt-0.5 text-[11px] text-muted-foreground">Restored {relativeTime(b.restored_at)}</p> : null}</TD>
                      <TD className="pr-5 text-right">
                        <DropdownMenu><DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={`Actions for ${b.name}`} disabled={!b.status}><MoreHorizontal /></Button></DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-[220px]"><DropdownMenuLabel className="truncate">{b.name}</DropdownMenuLabel>
                            {b.status === 'completed' ? <DropdownMenuItem asChild><a href={backupsApi.downloadUrl(b.id)}><Download /> Download archive</a></DropdownMenuItem> : null}
                            {b.status === 'completed' && b.type !== 'configuration' ? <DropdownMenuItem onSelect={() => setRestoreTarget(b)}><RotateCw /> Restore backup</DropdownMenuItem> : null}
                            {b.status === 'completed' ? <DropdownMenuItem disabled={verify.isPending} onSelect={() => verify.mutate(b)}><ShieldCheck /> Verify checksum</DropdownMenuItem> : null}
                            {b.project_id ? <DropdownMenuItem asChild><Link href={`/projects/${b.project_id}`}><FolderKanban /> Open project</Link></DropdownMenuItem> : null}
                            {b.database_instance_id ? <DropdownMenuItem asChild><Link href={`/databases/${b.database_instance_id}`}><Database /> Open database</Link></DropdownMenuItem> : null}
                            {b.game_server_id ? <DropdownMenuItem asChild><Link href={`/game-servers/${b.game_server_id}`}><Gamepad2 /> Open game server</Link></DropdownMenuItem> : null}
                            <DropdownMenuSeparator /><DropdownMenuItem destructive disabled={busy} onSelect={() => setDeleteTarget(b)}><Trash2 /> Delete backup</DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </TD>
                    </TR>
                  );
                })}
              </TBody>
            </Table>
            {meta && meta.last_page > 1 ? <div className="flex items-center justify-between border-t border-border px-5 py-3"><span className="text-xs text-muted-foreground">Page {meta.current_page} of {meta.last_page}</span><div className="flex gap-2"><Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}><ChevronLeft /> Previous</Button><Button variant="secondary" size="sm" disabled={page >= meta.last_page} onClick={() => setPage((p) => p + 1)}>Next <ChevronRight /></Button></div></div> : null}
          </>
        )}
      </Card>

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent size="md">
          <DialogHeader><DialogTitle>Create a backup</DialogTitle><DialogDescription>Choose what to protect. The archive is written to the backup store, never inside the resource container. Verification is automatic.</DialogDescription></DialogHeader>
          <DialogBody className="space-y-4">
            <div className="grid gap-2.5 sm:grid-cols-4">
              {(['project', 'database', 'game_server', 'configuration'] as const).map((t) => { const Icon = TYPE_META[t].icon; return <button key={t} type="button" onClick={() => setForm({ type: t, target: '' })} className={cn('rounded-xl border p-3 text-center transition-all', form.type === t ? 'border-primary/50 bg-primary/[0.06] ring-2 ring-primary/15' : 'border-border bg-surface/40 hover:border-border-strong')}><Icon className="mx-auto size-4 text-primary" /><span className="mt-1.5 block text-xs font-medium">{TYPE_META[t].label}</span></button>; })}
            </div>
            {form.type !== 'configuration' ? (
              <Field label={`Select ${TYPE_META[form.type].label.toLowerCase()}`} htmlFor="backup-target" required>
                <NativeSelect id="backup-target" value={form.target} onChange={(e) => setForm({ ...form, target: e.target.value })}><option value="">Select…</option>{targetOptions.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}</NativeSelect>
              </Field>
            ) : <p className="rounded-xl border border-border bg-surface/50 p-3.5 text-xs leading-relaxed text-muted-foreground">Exports panel settings, nodes (without tokens), projects, domains, database and game server definitions as JSON. Secrets and environment variable values are intentionally excluded — this export is for documentation and disaster recovery reference, not automatic restore.</p>}
            {form.type === 'database' ? <p className="rounded-xl border border-warning/20 bg-warning/[0.04] p-3 text-xs leading-relaxed text-warning">The database must be running. MySQL/MariaDB use mysqldump, PostgreSQL uses pg_dump and Redis exports its data volume.</p> : null}
            {form.type === 'project' || form.type === 'game_server' ? <p className="rounded-xl border border-border bg-surface/50 p-3 text-xs leading-relaxed text-muted-foreground">Exports the persistent <code className="font-mono">/data</code> volume as a compressed tar archive and records a configuration snapshot (image, port, domains, variable keys).</p> : null}
          </DialogBody>
          <DialogFooter><Button variant="ghost" onClick={() => setCreateOpen(false)}>Cancel</Button><Button loading={create.isPending} disabled={form.type !== 'configuration' && !form.target} onClick={() => create.mutate()}><Archive /> Start backup</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog open={Boolean(restoreTarget)} onOpenChange={(open) => !open && setRestoreTarget(null)} title={`Restore “${restoreTarget?.name}”?`} description={restoreTarget?.type === 'database' ? 'The database is modified in place. Existing tables/data are replaced or updated; stop writes from applications before continuing.' : 'The target volume is stopped, replaced with the archive contents, then the workload is started again. Anything written after this backup is lost.'} confirmLabel="Restore backup" destructive={false} loading={restore.isPending} onConfirm={() => restoreTarget && restore.mutate(restoreTarget)}>
        <div className="rounded-xl border border-border bg-surface/60 p-3 text-xs text-muted-foreground">Checksum is validated before restore. {restoreTarget?.restored_at ? `This backup was previously restored ${relativeTime(restoreTarget.restored_at)}.` : ''}</div>
      </ConfirmDialog>
      <ConfirmDialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)} title={`Delete backup?`} description="The stored archive and its record are permanently removed from backup storage. This cannot be undone." confirmLabel="Delete backup" loading={remove.isPending} onConfirm={() => deleteTarget && remove.mutate(deleteTarget)} />
    </div>
  );
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return Object.values(error.errors)[0]?.[0] || error.message;
  return getErrorMessage(error);
}
