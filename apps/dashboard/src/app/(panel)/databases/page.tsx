'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Database, MoreHorizontal, Plus, RefreshCw, Server, Zap } from 'lucide-react';
import { cn, DATABASE_ENGINES, formatBytes, formatMb, getErrorMessage, relativeTime } from '@cloud-panel/shared';
import type { DatabaseInstance } from '@cloud-panel/types';
import { ApiError, databasesApi, nodesApi } from '@/lib/api';
import { PageHeader, EmptyState, ErrorState, CardsSkeleton } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { Field, Input, NativeSelect, Switch } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/overlays';

function engineMeta(engine: string) {
  return DATABASE_ENGINES.find((e) => e.value === engine) || DATABASE_ENGINES[0];
}

export function engineTone(status: string): 'success' | 'danger' | 'info' | 'warning' | 'neutral' {
  return status === 'running' ? 'success' : status === 'error' ? 'danger' : status === 'provisioning' || status === 'restarting' ? 'info' : 'neutral';
}

export default function DatabasesPage() {
  const queryClient = useQueryClient();
  const [open, setOpen] = React.useState(false);
  const query = useQuery({ queryKey: ['databases'], queryFn: databasesApi.list, refetchInterval: 10_000 });
  const nodesQuery = useQuery({ queryKey: ['nodes'], queryFn: nodesApi.list });
  const databases = query.data ?? [];
  const nodes = (nodesQuery.data ?? []).filter((n) => (n.roles ?? []).some((r) => ['database', 'general'].includes(r)) && n.status === 'online' && !n.maintenance_mode);

  return (
    <div className="space-y-5">
      <PageHeader title="Databases" description="Self-hosted PostgreSQL, MySQL, MariaDB and Redis on private Docker networking. Ports stay private unless you explicitly publish them." actions={<><Button variant="secondary" onClick={() => void query.refetch()}><RefreshCw className={cn(query.isFetching && 'animate-spin')} /> Refresh</Button><Button onClick={() => setOpen(true)}><Plus /> New database</Button></>} />
      {query.isLoading ? <CardsSkeleton count={4} /> : query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : databases.length === 0 ? (
        <EmptyState icon={Database} title="No databases provisioned" description="Create a managed PostgreSQL, MySQL, MariaDB or Redis instance. Your applications connect over the private cloud-panel Docker network — no host ports are published unless you choose to." action={<Button onClick={() => setOpen(true)}><Plus /> Create your first database</Button>} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
          {databases.map((db) => {
            const meta = engineMeta(db.engine);
            return (
              <Card key={db.id} className="card-hover overflow-hidden">
                <CardContent className="p-5 pt-5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <span className={cn('flex size-11 shrink-0 items-center justify-center rounded-xl border', db.engine === 'redis' ? 'border-danger/20 bg-danger/10 text-danger' : 'border-accent/20 bg-accent/10 text-accent')}>{db.engine === 'redis' ? <Zap className="size-5" /> : <Database className="size-5" />}</span>
                      <div className="min-w-0"><Link href={`/databases/${db.id}`} className="block truncate text-[15px] font-semibold hover:text-primary">{db.name}</Link><p className="mt-0.5 text-xs text-muted-foreground">{meta.label} {db.version} · {db.node?.name || 'unknown node'}</p></div>
                    </div>
                    <StatusBadge label={db.status} tone={engineTone(db.status)} pulse={['provisioning', 'restarting'].includes(db.status)} />
                  </div>
                  {db.last_error ? <p className="mt-3 line-clamp-2 rounded-lg border border-danger/20 bg-danger/[0.05] px-3 py-2 text-[11.5px] text-danger">{db.last_error}</p> : null}
                  <div className="mt-4 grid grid-cols-2 gap-2.5 text-xs">
                    <div className="rounded-xl border border-border bg-surface/50 p-3"><p className="text-[11px] text-muted-foreground">Private host</p><p className="mt-1 truncate font-mono text-[11.5px]">{db.internal_host || db.container_name || '—'}:{db.internal_port}</p></div>
                    <div className="rounded-xl border border-border bg-surface/50 p-3"><p className="text-[11px] text-muted-foreground">Public access</p><p className="mt-1 text-[12px] font-medium">{db.public_exposed ? <span className="text-warning">Port {db.public_port} exposed</span> : <span className="text-success">Private only</span>}</p></div>
                    <div className="rounded-xl border border-border bg-surface/50 p-3"><p className="text-[11px] text-muted-foreground">Resources</p><p className="mt-1 text-[12px] font-medium">{db.cpu_limit} vCPU · {formatMb(db.memory_limit_mb)}</p></div>
                    <div className="rounded-xl border border-border bg-surface/50 p-3"><p className="text-[11px] text-muted-foreground">Storage limit</p><p className="mt-1 text-[12px] font-medium">{formatMb(db.storage_limit_mb)}</p></div>
                  </div>
                  <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-[11.5px] text-muted-foreground">
                    <span>{db.projects?.length ?? 0} connected app{(db.projects?.length ?? 0) === 1 ? '' : 's'} · {db.credentials?.length ?? 0} user{(db.credentials?.length ?? 0) === 1 ? '' : 's'}</span>
                    <span>{db.last_backup_at ? `Last backup ${relativeTime(db.last_backup_at)}` : db.backup_schedule ? `Backup ${db.backup_schedule.replace('_', ' ')}` : 'Manual backups'}</span>
                  </div>
                  <div className="mt-3 flex items-center justify-between">
                    <Badge variant={db.health_status === 'healthy' ? 'success' : db.health_status === 'unhealthy' ? 'danger' : 'secondary'}>Health: {db.health_status}</Badge>
                    <Button variant="secondary" size="sm" asChild><Link href={`/databases/${db.id}`}>Open database</Link></Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
      <CreateDatabaseDialog open={open} onOpenChange={setOpen} nodes={nodes} onCreated={(db) => { void queryClient.invalidateQueries({ queryKey: ['databases'] }); void queryClient.invalidateQueries({ queryKey: ['overview'] }); setOpen(false); toast.success('Provisioning started', { description: `${db.name} will be available once its container is healthy.` }); }} />
    </div>
  );
}

function CreateDatabaseDialog({ open, onOpenChange, nodes, onCreated }: { open: boolean; onOpenChange: (open: boolean) => void; nodes: Array<{ id: string; name: string; location: string | null }>; onCreated: (db: DatabaseInstance) => void }) {
  const [form, setForm] = React.useState({ name: '', engine: 'postgresql', version: '16', node_id: '', cpu_limit: '1', memory_limit_mb: '512', storage_limit_mb: '5120', public_exposed: false, public_port: '', backup_schedule: '', backup_retention_days: '14' });
  const [saving, setSaving] = React.useState(false);
  const meta = engineMeta(form.engine);

  React.useEffect(() => { if (open) { setForm((f) => ({ ...f, name: '', node_id: nodes[0]?.id || '', engine: 'postgresql', version: '16', public_exposed: false, public_port: '' })); } }, [open, nodes]);

  const submit = async () => {
    if (!form.name.trim() || !form.node_id) { toast.error('Name and a database node are required'); return; }
    setSaving(true);
    try {
      const res = await databasesApi.create({ name: form.name.trim(), engine: form.engine, version: form.version, node_id: form.node_id, cpu_limit: Number(form.cpu_limit), memory_limit_mb: Number(form.memory_limit_mb), storage_limit_mb: Number(form.storage_limit_mb), public_exposed: form.public_exposed, public_port: form.public_exposed && form.public_port ? Number(form.public_port) : null, backup_schedule: form.backup_schedule || null, backup_retention_days: Number(form.backup_retention_days) });
      onCreated(res.data);
    } catch (error) { toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)); } finally { setSaving(false); }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg">
        <DialogHeader><DialogTitle>Create a database instance</DialogTitle><DialogDescription>A dedicated container with a persistent volume, generated root password and a private app user. Nothing is published publicly unless you opt in.</DialogDescription></DialogHeader>
        <DialogBody className="space-y-4">
          {nodes.length === 0 ? <div className="rounded-xl border border-warning/25 bg-warning/[0.05] p-3.5 text-[13px] leading-relaxed text-warning">No healthy node with the <span className="font-medium">database</span> or <span className="font-medium">general</span> role is online. Add a node first.</div> : null}
          <div className="grid gap-3 sm:grid-cols-4">
            {DATABASE_ENGINES.map((engine) => (
              <button key={engine.value} type="button" onClick={() => setForm((f) => ({ ...f, engine: engine.value, version: engine.versions[0] }))} className={cn('rounded-xl border p-3 text-left transition-all', form.engine === engine.value ? 'border-primary/50 bg-primary/[0.06] ring-2 ring-primary/15' : 'border-border bg-surface/40 hover:border-border-strong')}>
                <div className="flex items-center gap-2">{engine.value === 'redis' ? <Zap className="size-4 text-danger" /> : <Database className="size-4 text-accent" />}<span className="text-[13px] font-medium">{engine.label}</span></div>
                <p className="mt-1 text-[11px] text-muted-foreground">Port {engine.port} · {engine.versions[0]}</p>
              </button>
            ))}
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Instance name" htmlFor="db-name" required hint="Lowercase letters, digits, spaces, dashes and underscores."><Input id="db-name" placeholder="app-production" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
            <Field label="Node" htmlFor="db-node" required><NativeSelect id="db-node" value={form.node_id} onChange={(e) => setForm({ ...form, node_id: e.target.value })}><option value="">Select a node…</option>{nodes.map((n) => <option key={n.id} value={n.id}>{n.name}{n.location ? ` · ${n.location}` : ''}</option>)}</NativeSelect></Field>
            <Field label="Version" htmlFor="db-version"><NativeSelect id="db-version" value={form.version} onChange={(e) => setForm({ ...form, version: e.target.value })}>{meta.versions.map((v) => <option key={v} value={v}>{meta.label} {v}</option>)}</NativeSelect></Field>
            <Field label="CPU limit (vCPU)" htmlFor="db-cpu"><Input id="db-cpu" type="number" step="0.1" min="0.1" value={form.cpu_limit} onChange={(e) => setForm({ ...form, cpu_limit: e.target.value })} /></Field>
            <Field label="Memory limit (MB)" htmlFor="db-mem"><Input id="db-mem" type="number" step="64" value={form.memory_limit_mb} onChange={(e) => setForm({ ...form, memory_limit_mb: e.target.value })} /></Field>
            <Field label="Storage limit (MB)" htmlFor="db-disk" hint="Tracked and alerted; Docker local volumes do not enforce hard quotas."><Input id="db-disk" type="number" step="256" value={form.storage_limit_mb} onChange={(e) => setForm({ ...form, storage_limit_mb: e.target.value })} /></Field>
            <Field label="Backup schedule" htmlFor="db-schedule"><NativeSelect id="db-schedule" value={form.backup_schedule} onChange={(e) => setForm({ ...form, backup_schedule: e.target.value })}><option value="">Manual only</option><option value="hourly">Every hour</option><option value="every_6_hours">Every 6 hours</option><option value="daily">Daily</option><option value="weekly">Weekly</option></NativeSelect></Field>
            <Field label="Backup retention (days)" htmlFor="db-retention"><Input id="db-retention" type="number" value={form.backup_retention_days} onChange={(e) => setForm({ ...form, backup_retention_days: e.target.value })} /></Field>
          </div>
          <div className="rounded-xl border border-border bg-surface/50 p-3.5">
            <label className="flex items-start justify-between gap-3"><span><span className="block text-[13px] font-medium">Expose publicly on a host port</span><span className="block text-xs leading-relaxed text-muted-foreground">Not recommended. Databases are reachable by linked projects over the private <span className="font-mono">cloud-panel</span> Docker network without any published port. {form.engine === 'redis' ? 'Redis has no built-in TLS — only expose it behind a firewall or private network.' : 'If exposed, secure it with strong credentials and a host firewall.'}</span></span><Switch checked={form.public_exposed} onCheckedChange={(v) => setForm({ ...form, public_exposed: v })} /></label>
            {form.public_exposed ? <div className="mt-3 max-w-xs"><Field label="Public port" htmlFor="db-port" hint="Leave empty to allocate a free port between 20000–29999."><Input id="db-port" type="number" placeholder="Auto" value={form.public_port} onChange={(e) => setForm({ ...form, public_port: e.target.value })} /></Field></div> : null}
          </div>
        </DialogBody>
        <DialogFooter><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button loading={saving} disabled={!form.name.trim() || !form.node_id} onClick={() => void submit()}><Plus /> Provision database</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
