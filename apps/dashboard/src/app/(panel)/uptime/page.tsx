'use client';

import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Activity, CheckCircle2, Clock, ExternalLink, Globe2, Pause, Play, Plus, RefreshCw, ShieldCheck, Trash2, XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import { cn, getErrorMessage, relativeTime } from '@cloud-panel/shared';
import type { UptimeMonitor } from '@cloud-panel/types';
import { projectsApi, uptimeApi } from '@/lib/api';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Field, Input, NativeSelect } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/overlays';
import { ConfirmDialog, EmptyState, ErrorState, PageHeader, StatCard } from '@/components/shared';

function daysUntil(iso: string | null): number | null {
  if (!iso) return null;
  const diff = new Date(iso).getTime() - Date.now();
  return Math.ceil(diff / (1000 * 60 * 60 * 24));
}

export default function UptimePage() {
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = React.useState(false);
  const [deleteTarget, setDeleteTarget] = React.useState<UptimeMonitor | null>(null);
  const [form, setForm] = React.useState({
    name: '',
    url: 'https://',
    method: 'GET' as 'GET' | 'HEAD' | 'POST',
    interval_seconds: '60',
    timeout_seconds: '10',
    expected_status: '200',
    keyword: '',
    project_id: '',
  });

  const monitorsQuery = useQuery({
    queryKey: ['uptime-monitors'],
    queryFn: uptimeApi.list,
    refetchInterval: 30_000,
  });
  const projectsQuery = useQuery({
    queryKey: ['projects-mini'],
    queryFn: () => projectsApi.list({ per_page: 50 }),
    enabled: createOpen,
  });

  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['uptime-monitors'] });

  const create = useMutation({
    mutationFn: () =>
      uptimeApi.create({
        name: form.name.trim(),
        url: form.url.trim(),
        method: form.method,
        interval_seconds: Number(form.interval_seconds) || 60,
        timeout_seconds: Number(form.timeout_seconds) || 10,
        expected_status: Number(form.expected_status) || 200,
        keyword: form.keyword.trim() || null,
        project_id: form.project_id || null,
      }),
    onSuccess: () => {
      toast.success('Uptime monitor created');
      setCreateOpen(false);
      setForm({ name: '', url: 'https://', method: 'GET', interval_seconds: '60', timeout_seconds: '10', expected_status: '200', keyword: '', project_id: '' });
      refresh();
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const checkNow = useMutation({
    mutationFn: (id: string) => uptimeApi.checkNow(id),
    onSuccess: (res) => {
      toast.success(res.check.status === 'up' ? `Online (${res.check.status_code} · ${res.check.latency_ms}ms)` : `Check failed: ${res.check.error_message || 'Down'}`);
      refresh();
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const toggle = useMutation({
    mutationFn: (m: UptimeMonitor) => uptimeApi.update(m.id, { enabled: !m.enabled }),
    onSuccess: () => { toast.success('Monitor updated'); refresh(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const remove = useMutation({
    mutationFn: (id: string) => uptimeApi.remove(id),
    onSuccess: () => { toast.success('Monitor removed'); setDeleteTarget(null); refresh(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const monitors = monitorsQuery.data ?? [];
  const upCount = monitors.filter((m) => m.status === 'up').length;
  const downCount = monitors.filter((m) => m.status === 'down').length;
  const latencies = monitors.map((m) => m.last_latency_ms).filter((v): v is number => typeof v === 'number');
  const avgLatency = latencies.length > 0 ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : null;
  const uptimes = monitors.map((m) => m.uptime_24h).filter((v): v is number => typeof v === 'number');
  const avgUptime = uptimes.length > 0 ? (uptimes.reduce((a, b) => a + b, 0) / uptimes.length).toFixed(2) : null;

  return (
    <div className="space-y-6">
      <PageHeader
        title="Uptime Monitor"
        description="Continuous HTTP/HTTPS endpoint monitoring with latency tracking, SSL expiry checks, and automatic downtime alerts."
        actions={
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={() => void monitorsQuery.refetch()}>
              <RefreshCw className={cn(monitorsQuery.isFetching && 'animate-spin')} /> Refresh
            </Button>
            <Button size="sm" onClick={() => setCreateOpen(true)}>
              <Plus /> Add monitor
            </Button>
          </div>
        }
      />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard label="Endpoints up" value={String(upCount)} icon={CheckCircle2} tone="success" hint={`${monitors.length} total monitors`} />
        <StatCard label="Endpoints down" value={String(downCount)} icon={XCircle} tone={downCount > 0 ? 'danger' : 'neutral'} hint={downCount > 0 ? 'Alerts active' : 'All healthy'} />
        <StatCard label="Avg 24h uptime" value={avgUptime ? `${avgUptime}%` : '—'} icon={Activity} tone="purple" hint="Across monitored endpoints" />
        <StatCard label="Avg response" value={avgLatency !== null ? `${avgLatency} ms` : '—'} icon={Clock} tone="info" hint="Latest HTTP latency" />
      </div>

      {monitorsQuery.error ? (
        <ErrorState error={monitorsQuery.error} onRetry={() => void monitorsQuery.refetch()} />
      ) : monitorsQuery.isLoading ? (
        <div className="space-y-3">
          {[...Array(3)].map((_, i) => <div key={i} className="h-28 animate-pulse rounded-2xl bg-muted/60" />)}
        </div>
      ) : monitors.length === 0 ? (
        <Card>
          <CardContent className="p-8">
            <EmptyState
              icon={Activity}
              title="No uptime monitors yet"
              description="Add any public website or API endpoint to track availability, response time, and SSL expiry every minute."
              action={<Button size="sm" onClick={() => setCreateOpen(true)}><Plus /> Add first monitor</Button>}
            />
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {monitors.map((m) => {
            const checks = [...(m.checks ?? [])].reverse();
            const sslDays = daysUntil(m.ssl_expires_at);
            return (
              <Card key={m.id} className="overflow-hidden transition-colors hover:border-border-strong">
                <CardContent className="p-5">
                  <div className="flex flex-col gap-4 lg:flex-row lg:items-center">
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <StatusBadge
                          label={!m.enabled ? 'paused' : m.status}
                          tone={!m.enabled ? 'neutral' : m.status === 'up' ? 'success' : m.status === 'down' ? 'danger' : 'info'}
                          pulse={m.enabled && m.status === 'down'}
                        />
                        <h3 className="truncate text-[15px] font-semibold text-foreground">{m.name}</h3>
                        <Badge variant="outline" className="font-mono text-[10.5px]">{m.method}</Badge>
                        {m.uptime_24h !== null ? (
                          <Badge variant={m.uptime_24h >= 99 ? 'success' : m.uptime_24h >= 95 ? 'warning' : 'danger'}>
                            {m.uptime_24h.toFixed(2)}% (24h)
                          </Badge>
                        ) : null}
                        {m.last_latency_ms !== null ? (
                          <span className="font-mono text-xs text-muted-foreground">{m.last_latency_ms} ms</span>
                        ) : null}
                        {sslDays !== null ? (
                          <span className={cn('inline-flex items-center gap-1 text-xs', sslDays <= 14 ? 'text-warning' : 'text-muted-foreground')}>
                            <ShieldCheck className="size-3.5" /> SSL {sslDays}d
                          </span>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center gap-3 text-xs text-muted-foreground">
                        <a href={m.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono hover:text-primary">
                          <Globe2 className="size-3.5" /> {m.url} <ExternalLink className="size-3" />
                        </a>
                        <span>Every {m.interval_seconds}s</span>
                        {m.last_checked_at ? <span>Checked {relativeTime(m.last_checked_at)}</span> : null}
                      </div>
                      {m.last_error ? (
                        <p className="text-xs text-danger">{m.last_error}</p>
                      ) : null}
                    </div>

                    {/* 30-check heartbeat strip */}
                    <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center lg:gap-4">
                      <div className="flex h-7 items-end gap-[3px]" title="Recent check history (oldest → latest)">
                        {checks.length === 0 ? (
                          <span className="text-xs text-muted-foreground">No checks yet</span>
                        ) : (
                          checks.map((c) => (
                            <span
                              key={c.id}
                              title={`${c.status.toUpperCase()} · ${c.status_code ?? 'ERR'} · ${c.latency_ms ?? 0}ms · ${relativeTime(c.checked_at)}`}
                              className={cn(
                                'w-1.5 rounded-full transition-all',
                                c.status === 'up' ? 'h-6 bg-success/85 hover:bg-success' : 'h-4 bg-danger/90 hover:bg-danger',
                              )}
                            />
                          ))
                        )}
                      </div>

                      <div className="flex shrink-0 items-center gap-1.5">
                        <Button
                          variant="secondary"
                          size="sm"
                          loading={checkNow.isPending && checkNow.variables === m.id}
                          onClick={() => checkNow.mutate(m.id)}
                        >
                          <RefreshCw className="size-3.5" /> Check
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          onClick={() => toggle.mutate(m)}
                          title={m.enabled ? 'Pause monitor' : 'Resume monitor'}
                        >
                          {m.enabled ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon-sm"
                          className="text-muted-foreground hover:text-danger"
                          onClick={() => setDeleteTarget(m)}
                          title="Delete monitor"
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </div>
                    </div>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent size="md">
          <DialogHeader>
            <DialogTitle>Add uptime monitor</DialogTitle>
            <DialogDescription>Monitor any public HTTP/HTTPS endpoint. Two consecutive failures trigger a critical alert across your configured channels.</DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-4">
            <Field label="Name" htmlFor="up-name" required>
              <Input id="up-name" placeholder="Production API" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </Field>
            <Field label="Endpoint URL" htmlFor="up-url" required>
              <Input id="up-url" className="font-mono" placeholder="https://api.example.com/health" value={form.url} onChange={(e) => setForm({ ...form, url: e.target.value })} />
            </Field>
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Method" htmlFor="up-method">
                <NativeSelect id="up-method" value={form.method} onChange={(e) => setForm({ ...form, method: e.target.value as 'GET' | 'HEAD' | 'POST' })}>
                  <option value="GET">GET</option>
                  <option value="HEAD">HEAD</option>
                  <option value="POST">POST</option>
                </NativeSelect>
              </Field>
              <Field label="Expected status" htmlFor="up-status">
                <Input id="up-status" type="number" value={form.expected_status} onChange={(e) => setForm({ ...form, expected_status: e.target.value })} />
              </Field>
              <Field label="Interval (sec)" htmlFor="up-int">
                <Input id="up-int" type="number" min={30} value={form.interval_seconds} onChange={(e) => setForm({ ...form, interval_seconds: e.target.value })} />
              </Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Response keyword (optional)" htmlFor="up-kw" hint="Fail if this string is missing from the body.">
                <Input id="up-kw" placeholder="ok" value={form.keyword} onChange={(e) => setForm({ ...form, keyword: e.target.value })} />
              </Field>
              <Field label="Linked project (optional)" htmlFor="up-proj">
                <NativeSelect id="up-proj" value={form.project_id} onChange={(e) => setForm({ ...form, project_id: e.target.value })}>
                  <option value="">None</option>
                  {(projectsQuery.data?.data ?? []).map((p) => (
                    <option key={p.id} value={p.id}>{p.name}</option>
                  ))}
                </NativeSelect>
              </Field>
            </div>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCreateOpen(false)}>Cancel</Button>
            <Button loading={create.isPending} disabled={!form.name.trim() || !form.url.startsWith('http')} onClick={() => create.mutate()}>
              <Plus /> Create monitor
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
        title={`Delete monitor "${deleteTarget?.name}"?`}
        description="All check history for this endpoint will be permanently removed."
        confirmLabel="Delete monitor"
        loading={remove.isPending}
        onConfirm={() => deleteTarget && remove.mutate(deleteTarget.id)}
      />
    </div>
  );
}
