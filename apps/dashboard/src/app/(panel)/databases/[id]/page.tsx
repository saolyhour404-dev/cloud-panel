'use client';

import * as React from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, Archive, ArrowLeft, CheckCircle2, Copy, Database, Eye, EyeOff, KeyRound, Link2, Play, Plus, RefreshCw, RotateCw, ScrollText, Settings2, Square, Terminal, Trash2, Unlink, Users, Zap } from 'lucide-react';
import { cn, formatBytes, formatDate, formatMb, getErrorMessage, relativeTime } from '@cloud-panel/shared';
import type { Backup, DatabaseCredential, DatabaseInstance } from '@cloud-panel/types';
import { ApiError, backupsApi, databasesApi, projectsApi } from '@/lib/api';
import { PageHeader, EmptyState, ErrorState, ConfirmDialog, NameConfirmDialog, CopyButton, KeyValue, StatCard } from '@/components/shared';
import { DatabaseQueryPanel } from '@/components/database-query-panel';
import { engineTone } from '../page';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, Input, NativeSelect, Switch, Textarea } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/overlays';

const TABS = [
  { value: 'overview', label: 'Overview', icon: Database },
  { value: 'query', label: 'Query', icon: Terminal },
  { value: 'users', label: 'Users & credentials', icon: Users },
  { value: 'backups', label: 'Backups', icon: Archive },
  { value: 'logs', label: 'Logs', icon: ScrollText },
];

export default function DatabaseDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const router = useRouter();
  const queryClient = useQueryClient();
  const [tab, setTab] = React.useState('overview');
  const [revealed, setRevealed] = React.useState<Record<string, DatabaseCredential>>({});
  const [credDialog, setCredDialog] = React.useState(false);
  const [credForm, setCredForm] = React.useState({ username: '', password: '', database_name: '', privileges: 'readwrite' });
  const [credDelete, setCredDelete] = React.useState<DatabaseCredential | null>(null);
  const [settingsOpen, setSettingsOpen] = React.useState(false);
  const [settingsForm, setSettingsForm] = React.useState({ cpu_limit: '1', memory_limit_mb: '512', storage_limit_mb: '5120', public_exposed: false, public_port: '', backup_schedule: '', backup_retention_days: '14' });
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [removeVolume, setRemoveVolume] = React.useState(true);
  const [attachProjectId, setAttachProjectId] = React.useState('');

  const query = useQuery({ queryKey: ['database', id], queryFn: () => databasesApi.get(id), refetchInterval: (q) => (['provisioning', 'restarting'].includes((q.state.data as DatabaseInstance | undefined)?.status || '') ? 2500 : 10_000) });
  const projectsQuery = useQuery({ queryKey: ['projects-all'], queryFn: () => projectsApi.list({ per_page: 50 }) });
  const backupsQuery = useQuery({ queryKey: ['database-backups', id], queryFn: () => backupsApi.list({ database_instance_id: id, per_page: 20 }), enabled: tab === 'backups', refetchInterval: (q) => ((q.state.data?.data ?? []).some((b) => ['pending', 'running', 'restoring'].includes(b.status)) ? 2500 : false) });
  const logsQuery = useQuery({ queryKey: ['database-logs', id], queryFn: () => databasesApi.logs(id), enabled: tab === 'logs', refetchInterval: tab === 'logs' ? 5000 : false });

  const db = query.data;
  const refresh = () => { void queryClient.invalidateQueries({ queryKey: ['database', id] }); void queryClient.invalidateQueries({ queryKey: ['databases'] }); void queryClient.invalidateQueries({ queryKey: ['overview'] }); };

  const openSettings = () => {
    if (!db) return;
    setSettingsForm({
      cpu_limit: String(db.cpu_limit),
      memory_limit_mb: String(db.memory_limit_mb),
      storage_limit_mb: String(db.storage_limit_mb),
      public_exposed: Boolean(db.public_exposed),
      public_port: db.public_port ? String(db.public_port) : '',
      backup_schedule: db.backup_schedule || '',
      backup_retention_days: String(db.backup_retention_days ?? 14),
    });
    setSettingsOpen(true);
  };

  const action = useMutation({
    mutationFn: (act: 'start' | 'stop' | 'restart') => databasesApi.action(id, act),
    onSuccess: (_d, act) => { toast.success(`Database ${act === 'stop' ? 'stopped' : act === 'start' ? 'started' : 'restarted'}`); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const saveSettings = useMutation({
    mutationFn: () => databasesApi.update(id, { cpu_limit: Number(settingsForm.cpu_limit), memory_limit_mb: Number(settingsForm.memory_limit_mb), storage_limit_mb: Number(settingsForm.storage_limit_mb), public_exposed: settingsForm.public_exposed, public_port: settingsForm.public_exposed && settingsForm.public_port ? Number(settingsForm.public_port) : null, backup_schedule: settingsForm.backup_schedule || null, backup_retention_days: Number(settingsForm.backup_retention_days) }),
    onSuccess: (res) => { toast.success('Settings saved', { description: res.message }); setSettingsOpen(false); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const addCredential = useMutation({
    mutationFn: () => databasesApi.createCredential(id, { username: credForm.username.trim(), password: credForm.password || undefined, database_name: credForm.database_name.trim() || undefined, privileges: credForm.privileges }),
    onSuccess: (cred) => { toast.success('Database user created', { description: 'Copy the password now — it is shown until you close this page.' }); setRevealed((r) => ({ ...r, [cred.id]: cred })); setCredDialog(false); setCredForm({ username: '', password: '', database_name: '', privileges: 'readwrite' }); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const deleteCredential = useMutation({
    mutationFn: (cred: DatabaseCredential) => databasesApi.deleteCredential(id, cred.id),
    onSuccess: () => { toast.success('User removed'); setCredDelete(null); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const reveal = useMutation({
    mutationFn: (cred: DatabaseCredential) => databasesApi.reveal(id, cred.id),
    onSuccess: (data) => setRevealed((r) => ({ ...r, [data.id]: data })),
    onError: (e) => toast.error(errorText(e)),
  });
  const attach = useMutation({
    mutationFn: () => databasesApi.attachProject(id, { project_id: attachProjectId, env_prefix: db?.engine === 'redis' ? 'REDIS' : 'DB' }),
    onSuccess: (res) => { toast.success('Project connected', { description: res.message }); setAttachProjectId(''); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const detach = useMutation({
    mutationFn: (projectId: string) => databasesApi.detachProject(id, projectId),
    onSuccess: () => { toast.success('Project disconnected'); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const createBackup = useMutation({
    mutationFn: () => backupsApi.create({ type: 'database', database_instance_id: id }),
    onSuccess: () => { toast.success('Backup started'); setTab('backups'); void queryClient.invalidateQueries({ queryKey: ['database-backups', id] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const restoreBackup = useMutation({
    mutationFn: (backup: Backup) => backupsApi.restore(backup.id),
    onSuccess: (res) => { toast.success('Restore started', { description: res.message }); void queryClient.invalidateQueries({ queryKey: ['database-backups', id] }); setTimeout(refresh, 1500); },
    onError: (e) => toast.error(errorText(e)),
  });
  const destroy = useMutation({
    mutationFn: () => databasesApi.remove(id, { confirm_name: db?.name || '', remove_volume: removeVolume }),
    onSuccess: () => { toast.success('Database deleted'); void queryClient.invalidateQueries({ queryKey: ['databases'] }); void queryClient.invalidateQueries({ queryKey: ['overview'] }); router.push('/databases'); },
    onError: (e) => toast.error(errorText(e)),
  });

  if (query.isLoading) return <div className="space-y-4"><div className="h-16 animate-pulse rounded-2xl bg-muted/60" /><div className="h-64 animate-pulse rounded-2xl bg-muted/60" /></div>;
  if (query.error || !db) return <div className="space-y-4"><Button variant="ghost" size="sm" asChild><Link href="/databases"><ArrowLeft /> Databases</Link></Button><ErrorState error={query.error} onRetry={() => void query.refetch()} /></div>;

  const defaultCred = db.credentials?.find((c) => c.is_default) || db.credentials?.[0];
  const revealedDefault = defaultCred ? revealed[defaultCred.id] : undefined;
  const scheme = db.engine === 'postgresql' ? 'postgresql' : db.engine === 'redis' ? 'redis' : 'mysql';
  const connectionString = revealedDefault ? `${scheme}://${revealedDefault.username ? `${revealedDefault.username}:${revealedDefault.password}@` : `:${revealedDefault.password}@`}${db.internal_host}:${db.internal_port}${revealedDefault.database_name ? `/${revealedDefault.database_name}` : ''}` : `${scheme}://${db.internal_host}:${db.internal_port}`;
  const connectedIds = new Set((db.projects ?? []).map((p) => p.id));
  const availableProjects = (projectsQuery.data?.data ?? []).filter((p) => !connectedIds.has(p.id));
  const publicHost = (db.node as unknown as { labels?: Record<string, string> })?.labels?.public_ip || db.node?.name || '<node-public-ip>';

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><Link href="/databases" className="inline-flex items-center gap-1.5 hover:text-foreground"><ArrowLeft className="size-3.5" /> Databases</Link><span>/</span><span className="font-mono">{db.name}</span></div>
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="flex min-w-0 items-start gap-4">
          <span className={cn('flex size-13 shrink-0 items-center justify-center rounded-2xl border', db.engine === 'redis' ? 'border-danger/25 bg-danger/10 text-danger' : 'border-accent/25 bg-accent/10 text-accent')}>{db.engine === 'redis' ? <Zap className="size-6" /> : <Database className="size-6" />}</span>
          <div><div className="flex flex-wrap items-center gap-2.5"><h1 className="text-2xl font-semibold tracking-tight sm:text-[28px]">{db.name}</h1><StatusBadge label={db.status} tone={engineTone(db.status)} pulse={['provisioning', 'restarting'].includes(db.status)} /></div><p className="mt-1.5 text-sm text-muted-foreground"><span className="capitalize">{db.engine}</span> {db.version} · {db.node?.name || 'unknown node'} · created {relativeTime(db.created_at)}</p></div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" disabled={action.isPending || db.status === 'provisioning' || db.status === 'running'} onClick={() => action.mutate('start')}><Play /> Start</Button>
          <Button variant="secondary" disabled={action.isPending || db.status === 'provisioning' || db.status !== 'running'} onClick={() => action.mutate('stop')}><Square /> Stop</Button>
          <Button variant="secondary" loading={action.isPending && action.variables === 'restart'} disabled={db.status === 'provisioning'} onClick={() => action.mutate('restart')}><RotateCw /> Restart</Button>
          <Button variant="secondary" onClick={openSettings} disabled={db.status === 'provisioning'}><Settings2 /> Settings</Button>
          <Button variant="destructive-outline" onClick={() => { setRemoveVolume(true); setDeleteOpen(true); }} disabled={db.status === 'provisioning'}><Trash2 /> Delete</Button>
        </div>
      </div>

      {db.status === 'provisioning' ? <div className="flex items-center gap-3 rounded-2xl border border-accent/25 bg-accent/[0.05] px-4 py-3 text-[13px] text-accent"><RefreshCw className="size-4 animate-spin" /> Provisioning container and database user… this page updates automatically.</div> : null}
      {db.last_error ? <div className="flex items-start gap-3 rounded-2xl border border-danger/25 bg-danger/[0.05] px-4 py-3 text-[13px] text-danger"><AlertTriangle className="mt-0.5 size-4 shrink-0" /> <span className="break-words">{db.last_error}</span></div> : null}
      {db.public_exposed ? <div className="flex items-start gap-3 rounded-2xl border border-warning/25 bg-warning/[0.05] px-4 py-3 text-[13px] text-warning"><AlertTriangle className="mt-0.5 size-4 shrink-0" /><span>This database is published on <span className="font-mono">{publicHost}:{db.public_port}</span>. Make sure your host firewall restricts access to trusted IPs.</span></div> : null}

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>{TABS.map((t) => <TabsTrigger key={t.value} value={t.value}><t.icon /> {t.label}</TabsTrigger>)}</TabsList>

        <TabsContent value="overview" className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <StatCard label="CPU usage" value={db.stats ? `${db.stats.cpu_percent.toFixed(1)}%` : '—'} icon={Database} tone="purple" hint={<span>Limit {db.cpu_limit} vCPU</span>} />
            <StatCard label="Memory usage" value={db.stats ? formatMb(db.stats.memory_usage_mb) : '—'} icon={Database} tone="success" hint={<span>Limit {formatMb(db.memory_limit_mb)}</span>} />
            <StatCard label="Storage limit" value={formatMb(db.storage_limit_mb)} icon={Archive} tone="warning" hint={<span>Persistent Docker volume</span>} />
            <StatCard label="Health" value={db.health_status} icon={CheckCircle2} tone={db.health_status === 'healthy' ? 'success' : db.health_status === 'unhealthy' ? 'danger' : 'neutral'} hint={<span>{db.last_health_check_at ? `Checked ${relativeTime(db.last_health_check_at)}` : 'Checked every minute'}</span>} />
          </div>

          <div className="grid gap-4 xl:grid-cols-2">
            <Card>
              <CardHeader className="flex-row items-center justify-between space-y-0"><div><CardTitle>Connection details</CardTitle><CardDescription>Private Docker network hostname — reachable by linked projects only</CardDescription></div>{defaultCred && !revealedDefault ? <Button variant="secondary" size="sm" loading={reveal.isPending} onClick={() => reveal.mutate(defaultCred)}><Eye /> Reveal password</Button> : null}</CardHeader>
              <CardContent className="space-y-2">
                <div className="grid gap-2 sm:grid-cols-2">
                  <div className="rounded-xl border border-border bg-surface/50 px-3 py-2.5"><p className="text-[11px] text-muted-foreground">Internal host</p><div className="mt-1 flex items-center justify-between gap-2"><code className="truncate font-mono text-xs">{db.internal_host || db.container_name}</code><CopyButton value={db.internal_host || ''} /></div></div>
                  <div className="rounded-xl border border-border bg-surface/50 px-3 py-2.5"><p className="text-[11px] text-muted-foreground">Port</p><div className="mt-1 flex items-center justify-between gap-2"><code className="font-mono text-xs">{db.internal_port}</code><CopyButton value={String(db.internal_port)} /></div></div>
                  <div className="rounded-xl border border-border bg-surface/50 px-3 py-2.5"><p className="text-[11px] text-muted-foreground">Database</p><code className="mt-1 block truncate font-mono text-xs">{defaultCred?.database_name || '—'}</code></div>
                  <div className="rounded-xl border border-border bg-surface/50 px-3 py-2.5"><p className="text-[11px] text-muted-foreground">Username</p><code className="mt-1 block truncate font-mono text-xs">{defaultCred?.username || (db.engine === 'redis' ? '(default user)' : '—')}</code></div>
                </div>
                <div className="rounded-xl border border-border bg-surface/50 px-3 py-2.5">
                  <p className="text-[11px] text-muted-foreground">Password</p>
                  <div className="mt-1 flex items-center justify-between gap-2"><code className="min-w-0 flex-1 truncate font-mono text-xs">{revealed[defaultCred?.id || '']?.password || '••••••••••••••••••••••••'}</code>{revealed[defaultCred?.id || ''] ? <CopyButton value={revealed[defaultCred!.id].password || ''} /> : null}</div>
                </div>
                <div className="rounded-xl border border-border bg-surface/50 px-3 py-2.5">
                  <div className="flex items-center justify-between"><p className="text-[11px] text-muted-foreground">Connection string{revealedDefault ? '' : ' (reveal password to include credentials)'}</p><CopyButton value={connectionString} /></div>
                  <code className="mt-1 block break-all font-mono text-[11.5px] text-muted-foreground">{connectionString}</code>
                </div>
                {db.public_exposed ? <div className="rounded-xl border border-warning/20 bg-warning/[0.04] px-3 py-2.5 text-xs text-warning">Public endpoint: <span className="font-mono">{publicHost}:{db.public_port}</span></div> : <p className="text-xs leading-relaxed text-muted-foreground">No host port is published. Linked projects receive these values as <code className="font-mono">{db.engine === 'redis' ? 'REDIS_*' : 'DB_*'}</code> environment variables on their next deployment.</p>}
              </CardContent>
            </Card>

            <div className="space-y-4">
              <Card>
                <CardHeader className="flex-row items-center justify-between space-y-0"><div><CardTitle>Connected projects</CardTitle><CardDescription>Applications that receive generated connection variables</CardDescription></div></CardHeader>
                <CardContent className="space-y-3">
                  {(db.projects ?? []).length === 0 ? <p className="rounded-xl border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">No projects connected yet.</p> : (db.projects ?? []).map((p) => (
                    <div key={p.id} className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface/50 px-3 py-2.5"><Link href={`/projects/${p.id}`} className="flex min-w-0 items-center gap-2 text-[13px] font-medium hover:text-primary"><Link2 className="size-3.5 text-primary" /><span className="truncate">{p.name}</span></Link><Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-danger" disabled={detach.isPending} onClick={() => detach.mutate(p.id)} aria-label={`Disconnect ${p.name}`}><Unlink /></Button></div>
                  ))}
                  <div className="flex flex-col gap-2 sm:flex-row"><NativeSelect value={attachProjectId} onChange={(e) => setAttachProjectId(e.target.value)} className="flex-1"><option value="">Select a project to connect…</option>{availableProjects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}</NativeSelect><Button variant="secondary" disabled={!attachProjectId || attach.isPending} loading={attach.isPending} onClick={() => attach.mutate()}><Link2 /> Connect</Button></div>
                </CardContent>
              </Card>
              <Card>
                <CardHeader><CardTitle>Instance configuration</CardTitle></CardHeader>
                <CardContent><dl className="grid grid-cols-2 gap-x-6">
                  <KeyValue label="Engine">{db.engine} {db.version}</KeyValue><KeyValue label="Node">{db.node?.name || '—'}</KeyValue>
                  <KeyValue label="Container"><span className="break-all font-mono text-xs">{db.container_name}</span></KeyValue><KeyValue label="Volume"><span className="break-all font-mono text-xs">{db.volume_name}</span></KeyValue>
                  <KeyValue label="Backup schedule">{db.backup_schedule ? db.backup_schedule.replace('_', ' ') : 'Manual only'}</KeyValue><KeyValue label="Retention">{db.backup_retention_days} days</KeyValue>
                  <KeyValue label="Last backup">{db.last_backup_at ? formatDate(db.last_backup_at) : 'Never'}</KeyValue><KeyValue label="Created">{formatDate(db.created_at)}</KeyValue>
                </dl></CardContent>
              </Card>
            </div>
          </div>
        </TabsContent>

        <TabsContent value="users" className="space-y-4">
          <Card className="overflow-hidden">
            <CardHeader className="flex-row items-center justify-between space-y-0"><div><CardTitle>Database users</CardTitle><CardDescription>Credentials are encrypted at rest. Passwords are only shown when revealed or immediately after creation.</CardDescription></div><Button size="sm" onClick={() => { setCredForm({ username: '', password: '', database_name: defaultCred?.database_name || '', privileges: 'readwrite' }); setCredDialog(true); }} disabled={db.status !== 'running'}><Plus /> Add user</Button></CardHeader>
            <CardContent className="space-y-2.5">
              {(db.credentials ?? []).length === 0 ? <EmptyState icon={KeyRound} title="No credentials yet" description="The default application user is created as soon as provisioning finishes." className="py-8" /> : (db.credentials ?? []).map((cred) => {
                const shown = revealed[cred.id];
                return (
                  <div key={cred.id} className="flex flex-col gap-3 rounded-xl border border-border bg-surface/50 p-4 sm:flex-row sm:items-center">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2"><code className="font-mono text-[13px] font-semibold">{cred.username || '(default Redis user)'}</code>{cred.is_default ? <Badge variant="purple">Default app user</Badge> : null}<Badge variant={cred.privileges === 'admin' ? 'warning' : cred.privileges === 'readwrite' ? 'info' : 'secondary'}>{cred.privileges}</Badge></div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground"><span>Database: <span className="font-mono text-foreground/85">{cred.database_name || '—'}</span></span><span>Password: <span className="font-mono text-foreground/85">{shown ? shown.password : '••••••••••••'}</span></span></div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {shown ? <CopyButton value={shown.password || ''} label="Copy password" size="sm" variant="secondary" /> : <Button variant="secondary" size="sm" loading={reveal.isPending && reveal.variables?.id === cred.id} onClick={() => reveal.mutate(cred)}><Eye /> Reveal</Button>}
                      {!cred.is_default ? <Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-danger" onClick={() => setCredDelete(cred)} aria-label={`Delete ${cred.username}`}><Trash2 /></Button> : null}
                    </div>
                  </div>
                );
              })}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="backups" className="space-y-4">
          <Card className="overflow-hidden">
            <CardHeader className="flex-row items-center justify-between space-y-0"><div><CardTitle>Database backups</CardTitle><CardDescription>{db.engine === 'redis' ? 'Redis snapshots export the append-only data volume.' : `Logical dumps via ${db.engine === 'postgresql' ? 'pg_dump' : 'mysqldump'}, stored outside the database container on the backup disk.`}</CardDescription></div><Button size="sm" loading={createBackup.isPending} disabled={db.status !== 'running'} onClick={() => createBackup.mutate()}><Plus /> Back up now</Button></CardHeader>
            <CardContent className="space-y-2.5">
              {backupsQuery.isLoading ? <div className="h-24 animate-pulse rounded-xl bg-muted/60" /> : (backupsQuery.data?.data ?? []).length === 0 ? <EmptyState icon={Archive} title="No backups yet" description="Create a manual backup or enable a schedule in Settings. Backups are verified and checksummed before being marked completed." className="py-8" /> : (backupsQuery.data?.data ?? []).map((b) => (
                <div key={b.id} className="flex flex-col gap-3 rounded-xl border border-border bg-surface/50 p-4 sm:flex-row sm:items-center">
                  <div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><StatusBadge label={b.status} tone={b.status === 'completed' ? 'success' : b.status === 'failed' ? 'danger' : 'info'} pulse={['pending', 'running', 'restoring'].includes(b.status)} />{b.verified_at ? <Badge variant="success">Verified</Badge> : null}{b.restored_at ? <Badge variant="info">Restored {relativeTime(b.restored_at)}</Badge> : null}</div><p className="mt-1 text-[13px] font-medium">{b.name}</p><p className="mt-0.5 text-xs text-muted-foreground">{formatDate(b.created_at)} · {b.size_bytes ? formatBytes(b.size_bytes) : '—'} · {b.triggered_by}{b.error_message ? ` · ${b.error_message}` : ''}</p></div>
                  <div className="flex shrink-0 flex-wrap gap-1.5">{b.status === 'completed' ? <Button variant="ghost" size="sm" asChild><a href={backupsApi.downloadUrl(b.id)}><Archive /> Download</a></Button> : null}{b.status === 'completed' && !b.status.startsWith('restor') ? <Button variant="secondary" size="sm" loading={restoreBackup.isPending && restoreBackup.variables?.id === b.id} onClick={() => { if (window.confirm('Restore this backup? The database will be modified.')) restoreBackup.mutate(b); }}><RotateCw /> Restore</Button> : null}</div>
                </div>
              ))}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="query">
          <DatabaseQueryPanel database={db} />
        </TabsContent>

        <TabsContent value="logs">
          <Card className="overflow-hidden bg-[#07080d]"><div className="flex items-center justify-between border-b border-white/[0.07] px-4 py-3"><div className="flex items-center gap-2 text-[13px] font-medium text-slate-100"><ScrollText className="size-4 text-slate-400" /> Database container logs</div><div className="flex gap-2"><CopyButton value={logsQuery.data?.logs || ''} label="Copy" size="sm" className="h-8 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100" /><Button variant="ghost" size="sm" className="h-8 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100" onClick={() => void logsQuery.refetch()}><RefreshCw className={cn(logsQuery.isFetching && 'animate-spin')} /> Refresh</Button></div></div><div className="max-h-[520px] min-h-[280px] overflow-auto p-4 font-mono text-[12.5px] leading-relaxed text-slate-300">{logsQuery.isLoading ? 'Loading logs…' : logsQuery.data?.available ? <pre className="whitespace-pre-wrap break-words">{logsQuery.data.logs || 'No logs yet.'}</pre> : <p className="text-slate-400">{logsQuery.data?.message || 'Logs unavailable.'}</p>}</div></Card>
        </TabsContent>
      </Tabs>

      {/* Add credential */}
      <Dialog open={credDialog} onOpenChange={setCredDialog}>
        <DialogContent size="sm">
          <DialogHeader><DialogTitle>Add database user</DialogTitle><DialogDescription>A real role/user is created inside the running database with the privileges you select.</DialogDescription></DialogHeader>
          <DialogBody className="space-y-4">
            <Field label="Username" htmlFor="cred-user" required hint="Lowercase letters, digits and underscores; starts with a letter."><Input id="cred-user" className="font-mono" placeholder="reporting" value={credForm.username} onChange={(e) => setCredForm({ ...credForm, username: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') })} /></Field>
            <Field label="Database name" htmlFor="cred-db" hint="Leave as the default database unless you need a separate schema owner."><Input id="cred-db" className="font-mono" value={credForm.database_name} onChange={(e) => setCredForm({ ...credForm, database_name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') })} /></Field>
            <Field label="Privileges" htmlFor="cred-priv"><NativeSelect id="cred-priv" value={credForm.privileges} onChange={(e) => setCredForm({ ...credForm, privileges: e.target.value })}><option value="readonly">Read only</option><option value="readwrite">Read &amp; write</option><option value="admin">Admin (full privileges)</option></NativeSelect></Field>
            <Field label="Password (optional)" htmlFor="cred-pass" hint="Leave blank to generate a 40-character random password. Allowed: letters, digits and _ @ # % ^ + = . -"><Input id="cred-pass" className="font-mono text-[12.5px]" autoComplete="new-password" value={credForm.password} onChange={(e) => setCredForm({ ...credForm, password: e.target.value })} /></Field>
          </DialogBody>
          <DialogFooter><Button variant="ghost" onClick={() => setCredDialog(false)}>Cancel</Button><Button loading={addCredential.isPending} disabled={credForm.username.length < 2} onClick={() => addCredential.mutate()}><Users /> Create user</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog open={Boolean(credDelete)} onOpenChange={(open) => !open && setCredDelete(null)} title={`Remove user ${credDelete?.username}?`} description="The database role/user is dropped from the running instance. Applications using this credential will lose access immediately." confirmLabel="Remove user" loading={deleteCredential.isPending} onConfirm={() => credDelete && deleteCredential.mutate(credDelete)} />

      {/* Settings */}
      <Dialog open={settingsOpen} onOpenChange={setSettingsOpen}>
        <DialogContent size="md">
          <DialogHeader><DialogTitle>Database settings</DialogTitle><DialogDescription>Changing CPU, memory, storage or public exposure recreates the container with the same data volume. The database is briefly unavailable while it restarts.</DialogDescription></DialogHeader>
          <DialogBody className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="CPU limit (vCPU)" htmlFor="db-s-cpu"><Input id="db-s-cpu" type="number" step="0.1" value={settingsForm.cpu_limit} onChange={(e) => setSettingsForm({ ...settingsForm, cpu_limit: e.target.value })} /></Field>
              <Field label="Memory (MB)" htmlFor="db-s-mem"><Input id="db-s-mem" type="number" step="64" value={settingsForm.memory_limit_mb} onChange={(e) => setSettingsForm({ ...settingsForm, memory_limit_mb: e.target.value })} /></Field>
              <Field label="Storage (MB)" htmlFor="db-s-disk"><Input id="db-s-disk" type="number" step="256" value={settingsForm.storage_limit_mb} onChange={(e) => setSettingsForm({ ...settingsForm, storage_limit_mb: e.target.value })} /></Field>
              <Field label="Backup schedule" htmlFor="db-s-schedule"><NativeSelect id="db-s-schedule" value={settingsForm.backup_schedule} onChange={(e) => setSettingsForm({ ...settingsForm, backup_schedule: e.target.value })}><option value="">Manual only</option><option value="hourly">Every hour</option><option value="every_6_hours">Every 6 hours</option><option value="daily">Daily</option><option value="weekly">Weekly</option></NativeSelect></Field>
              <Field label="Retention (days)" htmlFor="db-s-ret"><Input id="db-s-ret" type="number" value={settingsForm.backup_retention_days} onChange={(e) => setSettingsForm({ ...settingsForm, backup_retention_days: e.target.value })} /></Field>
              {settingsForm.public_exposed ? <Field label="Public port" htmlFor="db-s-port"><Input id="db-s-port" type="number" placeholder="Auto" value={settingsForm.public_port} onChange={(e) => setSettingsForm({ ...settingsForm, public_port: e.target.value })} /></Field> : null}
            </div>
            <label className="flex items-start justify-between gap-3 rounded-xl border border-warning/25 bg-warning/[0.04] p-3.5"><span><span className="block text-[13px] font-medium">Publish on a public host port</span><span className="block text-xs leading-relaxed text-muted-foreground">Not recommended. Only enable behind a firewall or when a private network/VPN is not possible.</span></span><Switch checked={settingsForm.public_exposed} onCheckedChange={(v) => setSettingsForm({ ...settingsForm, public_exposed: v })} /></label>
          </DialogBody>
          <DialogFooter><Button variant="ghost" onClick={() => setSettingsOpen(false)}>Cancel</Button><Button loading={saveSettings.isPending} onClick={() => saveSettings.mutate()}>Save settings</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <NameConfirmDialog open={deleteOpen} onOpenChange={setDeleteOpen} title="Delete database" description="The database container is stopped and removed. Backup archives already stored on the backup disk are kept." expectedName={db.name} confirmLabel="Delete database permanently" loading={destroy.isPending} onConfirm={() => destroy.mutate()}>
        <label className="flex items-start gap-2.5 rounded-xl border border-border bg-surface/60 p-3 text-[13px]"><input type="checkbox" checked={removeVolume} onChange={(e) => setRemoveVolume(e.target.checked)} className="mt-0.5 size-4 accent-[var(--danger)]" /><span><span className="block font-medium">Delete the data volume</span><span className="block text-xs text-muted-foreground">Permanently destroys all data in <code className="font-mono">{db.volume_name}</code>. Uncheck only if you plan to recover the volume manually.</span></span></label>
      </NameConfirmDialog>
    </div>
  );
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return Object.values(error.errors)[0]?.[0] || error.message;
  return getErrorMessage(error);
}
