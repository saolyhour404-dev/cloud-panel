'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Area, AreaChart, CartesianGrid, ResponsiveContainer, Tooltip as RechartsTooltip, XAxis, YAxis } from 'recharts';
import { Activity, AlertTriangle, Bell, Check, CheckCircle2, Container, Cpu, HardDrive, MemoryStick, Network, RefreshCw, Server } from 'lucide-react';
import { cn, formatBytes, formatPercent, getErrorMessage, relativeTime } from '@cloud-panel/shared';
import type { Alert, MetricSeries, MonitoringOverview } from '@cloud-panel/types';
import { overviewApi } from '@/lib/api';
import { useTheme } from '@/components/providers';
import { PageHeader, EmptyState, ErrorState, StatCard, TableSkeleton } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Tabs, TabsContent, TabsList, TabsTrigger, Table, TBody, TD, TH, THead, TR } from '@/components/ui/overlays';

const RANGES = [
  { value: '15m', label: '15 min' }, { value: '1h', label: '1 hour' }, { value: '6h', label: '6 hours' }, { value: '24h', label: '24 hours' }, { value: '7d', label: '7 days' }, { value: '30d', label: '30 days' },
];

const CHART_COLORS: Record<string, string> = { cpu_percent: '#7c5cff', memory_percent: '#34d399', disk_percent: '#fbbf24', network_rx_bytes: '#22d3ee', network_tx_bytes: '#f472b6' };

export default function MonitoringPage() {
  const queryClient = useQueryClient();
  const { theme } = useTheme();
  const [range, setRange] = React.useState('1h');
  const [alertTab, setAlertTab] = React.useState('open');
  const monitoring = useQuery({ queryKey: ['monitoring', range], queryFn: () => overviewApi.monitoring(range), refetchInterval: 30_000 });
  const alertsQuery = useQuery({ queryKey: ['alerts', alertTab], queryFn: () => overviewApi.alerts({ status: alertTab === 'open' ? 'open' : 'resolved' }), refetchInterval: 20_000 });
  const data = monitoring.data as MonitoringOverview | undefined;
  const alerts = alertsQuery.data?.data ?? [];

  const alertAction = useMutation({
    mutationFn: ({ alert, action }: { alert: Alert; action: 'ack' | 'resolve' }) => (action === 'ack' ? overviewApi.acknowledgeAlert(alert.id) : overviewApi.resolveAlert(alert.id)),
    onSuccess: (_d, v) => { toast.success(v.action === 'ack' ? 'Alert acknowledged' : 'Alert resolved'); void queryClient.invalidateQueries({ queryKey: ['alerts'] }); void queryClient.invalidateQueries({ queryKey: ['overview'] }); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const gridColor = theme === 'dark' ? 'rgba(255,255,255,0.06)' : 'rgba(15,23,42,0.07)';
  const axisColor = theme === 'dark' ? '#8b92a7' : '#667085';

  return (
    <div className="space-y-5">
      <PageHeader title="Monitoring" description="Historical CPU, memory, disk and network metrics collected from your node agents every minute, plus application health, alerts and capacity warnings." actions={<Button variant="secondary" onClick={() => { void monitoring.refetch(); void alertsQuery.refetch(); }}><RefreshCw className={cn(monitoring.isFetching && 'animate-spin')} /> Refresh</Button>} />

      <div className="flex flex-wrap items-center gap-2">
        {RANGES.map((r) => <Button key={r.value} size="sm" variant={range === r.value ? 'default' : 'secondary'} onClick={() => setRange(r.value)}>{r.label}</Button>)}
        <span className="ml-auto text-[11.5px] text-muted-foreground">{data ? `Updated ${relativeTime(data.generated_at)}` : ''}</span>
      </div>

      {monitoring.isLoading ? <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">{[...Array(4)].map((_, i) => <div key={i} className="h-32 animate-pulse rounded-2xl bg-muted/60" />)}</div> : monitoring.error || !data ? <ErrorState error={monitoring.error} onRetry={() => void monitoring.refetch()} /> : (
        <>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-5">
            <StatCard label="CPU usage" value={formatPercent(data.current.cpu_percent, 1)} icon={Cpu} tone="purple" hint={<span>Weighted across online nodes</span>} />
            <StatCard label="Memory usage" value={formatPercent(data.current.memory_percent, 1)} icon={MemoryStick} tone="success" hint={<span>Used / total across nodes</span>} />
            <StatCard label="Disk usage" value={formatPercent(data.current.disk_percent, 1)} icon={HardDrive} tone="warning" hint={<span>Root filesystem of each node</span>} />
            <StatCard label="Network transferred" value={formatBytes(data.current.network_rx_bytes + data.current.network_tx_bytes)} icon={Network} tone="info" hint={<span>↓ {formatBytes(data.current.network_rx_bytes)} · ↑ {formatBytes(data.current.network_tx_bytes)}</span>} />
            <StatCard label="Containers running" value={<>{data.current.running_containers}<span className="ml-1 text-base font-medium text-muted-foreground">/ {data.current.total_containers}</span></>} icon={Container} tone="neutral" hint={<span>Tracked across all nodes</span>} />
          </div>

          <div className="grid gap-4 xl:grid-cols-2">
            {data.series.map((series: MetricSeries & { label?: string }) => {
              const isNetwork = series.metric.startsWith('network');
              const chartData = series.points.map((p) => ({ ...p, label: new Date(p.recorded_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) }));
              const color = CHART_COLORS[series.metric] || '#7c5cff';
              const latest = chartData[chartData.length - 1]?.value;
              return (
                <Card key={series.metric} className="overflow-hidden">
                  <CardHeader className="flex-row items-center justify-between space-y-0 pb-1">
                    <div><CardTitle>{series.label || series.metric}</CardTitle><CardDescription>{isNetwork ? 'Cumulative bytes transferred since node boot' : 'Average across all online nodes'}</CardDescription></div>
                    <div className="text-right"><p className="text-xl font-semibold tracking-tight">{latest === undefined ? '—' : isNetwork ? formatBytes(latest) : `${latest.toFixed(1)}%`}</p><p className="text-[11px] text-muted-foreground">{series.points.length} data points</p></div>
                  </CardHeader>
                  <CardContent className="h-[240px] pt-3">
                    {chartData.length === 0 ? <div className="flex h-full items-center justify-center rounded-xl border border-dashed border-border text-xs text-muted-foreground">No data in this time range yet. Metrics appear after the first agent poll.</div> : (
                      <ResponsiveContainer width="100%" height="100%">
                        <AreaChart data={chartData} margin={{ top: 8, right: 8, left: isNetwork ? 4 : -2, bottom: 0 }}>
                          <defs><linearGradient id={`grad-${series.metric}`} x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor={color} stopOpacity={0.35} /><stop offset="100%" stopColor={color} stopOpacity={0.02} /></linearGradient></defs>
                          <CartesianGrid stroke={gridColor} vertical={false} />
                          <XAxis dataKey="label" tick={{ fill: axisColor, fontSize: 11 }} axisLine={false} tickLine={false} minTickGap={36} />
                          <YAxis tick={{ fill: axisColor, fontSize: 11 }} axisLine={false} tickLine={false} width={isNetwork ? 64 : 46} domain={isNetwork ? [0, (dataMax: number) => Math.max(dataMax * 1.15, 1024)] : [0, 100]} tickFormatter={(v: number) => (isNetwork ? formatBytes(v, 0) : `${v}%`)} />
                          <RechartsTooltip contentStyle={{ background: 'var(--card)', border: '1px solid var(--border-strong)', borderRadius: 12, fontSize: 12 }} labelStyle={{ color: 'var(--muted-foreground)' }} formatter={(value) => [isNetwork ? formatBytes(Number(value)) : `${Number(value).toFixed(2)}%`, series.label || series.metric]} />
                          <Area type="monotone" dataKey="value" stroke={color} strokeWidth={2} fill={`url(#grad-${series.metric})`} isAnimationActive={false} dot={false} />
                        </AreaChart>
                      </ResponsiveContainer>
                    )}
                  </CardContent>
                </Card>
              );
            })}
          </div>

          <Card className="overflow-hidden">
            <CardHeader><CardTitle>Node metrics</CardTitle><CardDescription>Live gauges reported by each agent&apos;s heartbeat</CardDescription></CardHeader>
            <CardContent className="px-0 pb-2 pt-0">
              {data.nodes.length === 0 ? <EmptyState icon={Server} title="No nodes connected" description="Add a node agent to start collecting real metrics." className="m-5 border-0" action={<Button size="sm" asChild><Link href="/nodes">Add node</Link></Button>} /> : (
                <Table><THead><TR className="hover:bg-transparent"><TH className="pl-5">Node</TH><TH>Status</TH><TH>CPU</TH><TH>Memory</TH><TH>Disk</TH><TH className="pr-5">Last heartbeat</TH></TR></THead>
                  <TBody>{data.nodes.map((n) => <TR key={n.id}><TD className="pl-5"><Link href={`/nodes/${n.id}`} className="flex items-center gap-2 text-[13px] font-medium hover:text-primary"><Server className="size-3.5 text-muted-foreground" /> {n.name}</Link></TD><TD><StatusBadge label={n.status} tone={n.status === 'online' ? 'success' : n.status === 'maintenance' ? 'warning' : 'danger'} pulse={n.status === 'online'} /></TD><TD><span className="font-mono text-xs">{formatPercent(n.cpu_percent, 1)}</span></TD><TD><span className="font-mono text-xs">{formatPercent(n.memory_percent, 1)}</span></TD><TD><span className="font-mono text-xs">{formatPercent(n.disk_percent, 1)}</span></TD><TD className="pr-5"><span className="text-xs text-muted-foreground">{n.last_heartbeat_at ? relativeTime(n.last_heartbeat_at) : 'never'}</span></TD></TR>)}</TBody>
                </Table>
              )}
            </CardContent>
          </Card>
        </>
      )}

      <div id="alerts" className="scroll-mt-24">
        <Card className="overflow-hidden">
          <CardHeader className="flex-col gap-3 space-y-0 sm:flex-row sm:items-center sm:justify-between">
            <div><CardTitle className="flex items-center gap-2"><Bell className="size-4 text-primary" /> Alerts &amp; notifications</CardTitle><CardDescription>Deployment failures, node downtime, CPU/memory thresholds, disk capacity, SSL expiry and health check failures. Optionally delivered to a webhook configured in Settings.</CardDescription></div>
            <Button variant="secondary" size="sm" asChild><Link href="/settings">Notification settings</Link></Button>
          </CardHeader>
          <CardContent className="pt-0">
            <Tabs value={alertTab} onValueChange={setAlertTab}>
              <TabsList><TabsTrigger value="open">Active</TabsTrigger><TabsTrigger value="resolved">Resolved history</TabsTrigger></TabsList>
              <TabsContent value="open" className="space-y-2.5">
                {alertsQuery.isLoading ? <TableSkeleton rows={3} cols={3} /> : alerts.length === 0 ? <EmptyState icon={CheckCircle2} title="No active alerts" description="Everything is healthy. Cloud Panel will raise an alert here when something needs attention." className="py-10" /> : alerts.map((alert) => (
                  <div key={alert.id} className={cn('flex flex-col gap-3 rounded-xl border p-4 sm:flex-row sm:items-start', alert.severity === 'critical' ? 'border-danger/25 bg-danger/[0.04]' : alert.severity === 'warning' ? 'border-warning/25 bg-warning/[0.04]' : 'border-border bg-surface/40')}>
                    <span className={cn('mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl', alert.severity === 'critical' ? 'bg-danger/10 text-danger' : alert.severity === 'warning' ? 'bg-warning/10 text-warning' : 'bg-accent/10 text-accent')}><AlertTriangle className="size-4" /></span>
                    <div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><p className="text-[13.5px] font-medium">{alert.title}</p><Badge variant={alert.severity === 'critical' ? 'danger' : alert.severity === 'warning' ? 'warning' : 'info'} className="capitalize">{alert.severity}</Badge>{alert.status === 'acknowledged' ? <Badge variant="secondary">Acknowledged</Badge> : null}</div><p className="mt-1 text-[12.5px] leading-relaxed text-muted-foreground">{alert.message}</p><p className="mt-1.5 text-[11px] text-muted-foreground">{relativeTime(alert.triggered_at)} · {alert.type.replace(/_/g, ' ')}</p></div>
                    <div className="flex shrink-0 gap-1.5">{alert.status === 'open' ? <Button variant="ghost" size="sm" loading={alertAction.isPending && alertAction.variables?.alert.id === alert.id && alertAction.variables.action === 'ack'} onClick={() => alertAction.mutate({ alert, action: 'ack' })}><Check /> Acknowledge</Button> : null}<Button variant="secondary" size="sm" loading={alertAction.isPending && alertAction.variables?.alert.id === alert.id && alertAction.variables.action === 'resolve'} onClick={() => alertAction.mutate({ alert, action: 'resolve' })}>Resolve</Button></div>
                  </div>
                ))}
              </TabsContent>
              <TabsContent value="resolved" className="space-y-2">
                {alertsQuery.isLoading ? <TableSkeleton rows={3} cols={3} /> : alerts.length === 0 ? <EmptyState icon={CheckCircle2} title="No resolved alerts yet" description="Resolved alerts are kept for 90 days as history." className="py-10" /> : alerts.map((alert) => (
                  <div key={alert.id} className="flex flex-col gap-2 rounded-xl border border-border bg-surface/30 p-3.5 sm:flex-row sm:items-center sm:justify-between"><div className="min-w-0"><div className="flex flex-wrap items-center gap-2"><p className="text-[13px] font-medium text-foreground/85">{alert.title}</p><Badge variant="success">Resolved</Badge></div><p className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">{alert.message}</p></div><span className="shrink-0 text-[11px] text-muted-foreground">{alert.resolved_at ? relativeTime(alert.resolved_at) : ''}</span></div>
                ))}
              </TabsContent>
            </Tabs>
          </CardContent>
        </Card>
      </div>
    </div>
  );
}
