'use client';

import * as React from 'react';
import Link from 'next/link';
import { useQuery } from '@tanstack/react-query';
import {
  Activity, AlertTriangle, ArrowDownRight, ArrowUpRight, CheckCircle2, Clock, Container, Cpu, Database, FolderKanban,
  Gamepad2, Globe2, HardDrive, MemoryStick, Network, Plus, Rocket, Server, ShieldAlert, Sparkles, SquareTerminal, Zap,
} from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { DEPLOYMENT_STATUS_LABELS, PROJECT_STATUS_TONES, cn, formatBytes, formatMb, formatPercent, relativeTime, type StatusTone } from '@cloud-panel/shared';
import type { ActivityLog, Overview } from '@cloud-panel/types';
import { overviewApi } from '@/lib/api';
import { useAuth } from '@/components/providers';
import { PageHeader, StatCard, RuntimeMark, ErrorState, EmptyState } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge, StatusBadge, StatusDot } from '@/components/ui/badge';
import { Progress, Skeleton, Table, TBody, TD, TH, THead, TR } from '@/components/ui/overlays';

function actionIcon(action: string) {
  if (action.startsWith('deployment')) return Rocket;
  if (action.startsWith('game')) return Gamepad2;
  if (action.startsWith('database')) return Database;
  if (action.startsWith('domain') || action.startsWith('dns') || action.startsWith('cloudflare')) return Globe2;
  if (action.startsWith('backup')) return HardDrive;
  if (action.startsWith('project')) return FolderKanban;
  if (action.startsWith('terminal')) return SquareTerminal;
  if (action.startsWith('auth')) return ShieldAlert;
  return Activity;
}

function UsageCard({ label, value, sub, percent, icon: Icon, colorClass, barClass }: { label: string; value: string; sub: string; percent?: number; icon: React.ComponentType<{ className?: string }>; colorClass: string; barClass: string }) {
  return (
    <Card className="card-hover overflow-hidden">
      <CardContent className="p-5 pt-5">
        <div className="flex items-start justify-between">
          <div>
            <p className="text-[12.5px] font-medium text-muted-foreground">{label}</p>
            <p className="mt-1.5 text-2xl font-semibold tracking-tight">{value}</p>
          </div>
          <span className={cn('flex size-9 items-center justify-center rounded-xl', colorClass)}>
            <Icon className="size-[17px]" />
          </span>
        </div>
        {typeof percent === 'number' ? (
          <div className="mt-4">
            <Progress value={percent} indicatorClassName={barClass} />
            <div className="mt-2 flex items-center justify-between text-[11.5px] text-muted-foreground">
              <span>{sub}</span>
              <span className="font-medium text-foreground/80">{percent.toFixed(1)}%</span>
            </div>
          </div>
        ) : (
          <p className="mt-4 text-[11.5px] text-muted-foreground">{sub}</p>
        )}
      </CardContent>
    </Card>
  );
}

export default function OverviewPage() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const { data, isLoading, error, refetch, dataUpdatedAt } = useQuery({ queryKey: ['overview'], queryFn: overviewApi.overview, refetchInterval: 20_000 });

  if (isLoading) {
    return (
      <div className="space-y-6">
        <div className="space-y-2"><Skeleton className="h-8 w-64" /><Skeleton className="h-4 w-96" /></div>
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">{[...Array(4)].map((_, i) => <Skeleton key={i} className="h-32 rounded-2xl" />)}</div>
        <div className="grid gap-4 lg:grid-cols-3">{[...Array(3)].map((_, i) => <Skeleton key={i} className="h-72 rounded-2xl" />)}</div>
      </div>
    );
  }
  if (error || !data) return <ErrorState error={error} onRetry={() => void refetch()} />;

  const o = data as Overview;
  const alerts = o.alerts.filter((a) => a.status !== 'resolved');
  const critical = alerts.filter((a) => a.severity === 'critical');
  const totalNodes = o.stats.nodes_total;
  const healthyNodes = o.stats.nodes_online;
  const firstName = user?.name?.split(' ')[0] || 'there';

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Command center"
        title={<>Welcome back, {firstName} <span className="ml-1 inline-block align-middle">👋</span></>}
        description="A live view of everything running on your personal cloud. All metrics come directly from your node agents."
        actions={
          <>
            <Button variant="secondary" asChild><Link href="/terminal"><SquareTerminal /> Open terminal</Link></Button>
            <Button asChild><Link href="/projects/new"><Plus /> New project</Link></Button>
          </>
        }
      />

      {alerts.length > 0 ? (
        <div className={cn('flex flex-col gap-3 rounded-2xl border p-4 sm:flex-row sm:items-center sm:justify-between', critical.length > 0 ? 'border-danger/25 bg-danger/[0.05]' : 'border-warning/25 bg-warning/[0.05]')}>
          <div className="flex items-start gap-3">
            <span className={cn('mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl', critical.length > 0 ? 'bg-danger/10 text-danger' : 'bg-warning/10 text-warning')}>
              <AlertTriangle className="size-[18px]" />
            </span>
            <div>
              <p className="text-sm font-medium text-foreground">
                {alerts.length} active {alerts.length === 1 ? 'alert needs' : 'alerts need'} your attention
              </p>
              <p className="mt-0.5 line-clamp-1 text-[13px] text-muted-foreground">{alerts[0].title} — {alerts[0].message}</p>
            </div>
          </div>
          <Button variant="secondary" size="sm" asChild><Link href="/monitoring#alerts">Review alerts</Link></Button>
        </div>
      ) : null}

      {totalNodes === 0 ? (
        <Card className="overflow-hidden border-primary/20">
          <div className="relative p-6 sm:p-8">
            <div className="pointer-events-none absolute inset-0 bg-grid opacity-30" />
            <div className="relative flex flex-col gap-6 lg:flex-row lg:items-center lg:justify-between">
              <div className="max-w-xl">
                <Badge variant="purple" className="mb-3"><Sparkles /> Getting started</Badge>
                <h2 className="text-xl font-semibold tracking-tight">Connect your first node agent</h2>
                <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                  Cloud Panel orchestrates Docker through a small Node.js agent on each VPS. Install the agent, add the node here, and you can start deploying projects, databases and game servers.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button asChild><Link href="/nodes"><Server /> Add your first node</Link></Button>
                <Button variant="secondary" asChild><Link href="/infrastructure">View installation guide</Link></Button>
              </div>
            </div>
          </div>
        </Card>
      ) : null}

      {/* Primary stats */}
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard label="Total projects" value={o.stats.projects_total} icon={FolderKanban} tone="purple" href="/projects" hint={<span className="flex items-center gap-1.5"><Zap className="size-3 text-primary" /> {o.stats.applications_running} running right now</span>} />
        <StatCard label="Running applications" value={o.stats.applications_running} icon={Rocket} tone="success" href="/projects?status=running" hint={<span>{Math.max(0, o.stats.projects_total - o.stats.applications_running)} stopped or awaiting deployment</span>} />
        <StatCard label="Game servers" value={<>{o.stats.game_servers_running}<span className="ml-1 text-base font-medium text-muted-foreground">/ {o.stats.game_servers_total}</span></>} icon={Gamepad2} tone="info" href="/game-servers" hint={<span>Minecraft, SA-MP, FiveM &amp; more</span>} />
        <StatCard label="Database instances" value={o.stats.databases_total} icon={Database} tone="warning" href="/databases" hint={<span>{o.stats.databases_running} running · {o.stats.domains_active} active domains</span>} />
      </div>

      {/* Usage + node health */}
      <div className="grid gap-4 xl:grid-cols-[1.7fr_1fr]">
        <div className="grid gap-4 sm:grid-cols-2">
          <UsageCard label="CPU usage" value={formatPercent(o.usage.cpu_percent, 1)} sub={`${healthyNodes} node${healthyNodes === 1 ? '' : 's'} reporting`} percent={o.usage.cpu_percent} icon={Cpu} colorClass="bg-primary/10 text-primary" barClass="bg-gradient-to-r from-[#7c5cff] to-[#a78bfa]" />
          <UsageCard label="Memory usage" value={formatPercent(o.usage.memory_percent, 1)} sub={`${formatMb(o.usage.memory_used_mb)} of ${formatMb(o.usage.memory_total_mb)}`} percent={o.usage.memory_percent} icon={MemoryStick} colorClass="bg-success/10 text-success" barClass="bg-gradient-to-r from-emerald-500 to-emerald-300" />
          <UsageCard label="Disk usage" value={formatPercent(o.usage.disk_percent, 1)} sub={`${o.usage.disk_used_gb.toFixed(1)} GB of ${o.usage.disk_total_gb.toFixed(1)} GB`} percent={o.usage.disk_percent} icon={HardDrive} colorClass="bg-warning/10 text-warning" barClass="bg-gradient-to-r from-amber-500 to-amber-300" />
          <UsageCard label="Network transferred" value={formatBytes(o.usage.network_rx_bytes + o.usage.network_tx_bytes)} sub={`↓ ${formatBytes(o.usage.network_rx_bytes)} received · ↑ ${formatBytes(o.usage.network_tx_bytes)} sent`} icon={Network} colorClass="bg-accent/10 text-accent" barClass="bg-accent" />
        </div>

        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <div>
              <CardTitle>Node health</CardTitle>
              <CardDescription>{healthyNodes} of {totalNodes} nodes online</CardDescription>
            </div>
            <Button variant="ghost" size="sm" asChild><Link href="/nodes">Manage <ArrowUpRight /></Link></Button>
          </CardHeader>
          <CardContent className="space-y-2.5 pt-1">
            {o.nodes.length === 0 ? (
              <EmptyState icon={Server} title="No nodes yet" description="Add an agent to start measuring CPU, memory and disk." action={<Button size="sm" asChild><Link href="/nodes"><Plus /> Add node</Link></Button>} className="py-8" />
            ) : (
              o.nodes.map((node) => {
                const m = node.metrics;
                const memPct = m && m.memory_total_mb > 0 ? (m.memory_used_mb / m.memory_total_mb) * 100 : 0;
                const diskPct = m && m.disk_total_gb > 0 ? (m.disk_used_gb / m.disk_total_gb) * 100 : 0;
                const tone: StatusTone = node.maintenance_mode ? 'warning' : node.status === 'online' ? 'success' : 'danger';
                return (
                  <Link key={node.id} href={`/nodes/${node.id}`} className="block rounded-xl border border-border bg-surface/50 p-3.5 transition-all hover:border-border-strong hover:bg-surface-2/60">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg border', node.status === 'online' ? 'border-success/20 bg-success/10 text-success' : 'border-danger/20 bg-danger/10 text-danger')}>
                          <Server className="size-4" />
                        </span>
                        <div className="min-w-0">
                          <p className="truncate text-[13px] font-medium">{node.name}</p>
                          <p className="truncate text-[11px] text-muted-foreground">{node.location || node.hostname || 'No location'} · {node.last_heartbeat_at ? relativeTime(node.last_heartbeat_at) : 'never seen'}</p>
                        </div>
                      </div>
                      <StatusBadge label={node.maintenance_mode ? 'Maintenance' : node.status} tone={tone} pulse={node.status === 'online' && !node.maintenance_mode} />
                    </div>
                    <div className="mt-3 grid grid-cols-3 gap-3">
                      {[{ label: 'CPU', value: m?.cpu_percent ?? 0 }, { label: 'RAM', value: memPct }, { label: 'Disk', value: diskPct }].map((x) => (
                        <div key={x.label}>
                          <div className="mb-1 flex justify-between text-[10.5px] text-muted-foreground"><span>{x.label}</span><span>{x.value.toFixed(0)}%</span></div>
                          <Progress value={x.value} className="h-1" indicatorClassName={x.value > 85 ? 'bg-danger' : x.label === 'CPU' ? 'bg-primary' : x.label === 'RAM' ? 'bg-success' : 'bg-warning'} />
                        </div>
                      ))}
                    </div>
                  </Link>
                );
              })
            )}
          </CardContent>
        </Card>
      </div>

      {/* Deployments + Alerts */}
      <div className="grid gap-4 xl:grid-cols-[1.7fr_1fr]">
        <Card className="overflow-hidden">
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <div>
              <CardTitle>Recent deployments</CardTitle>
              <CardDescription>The latest build and release activity across your projects</CardDescription>
            </div>
            <Button variant="ghost" size="sm" asChild><Link href="/deployments">View all <ArrowUpRight /></Link></Button>
          </CardHeader>
          <CardContent className="px-0 pb-2 pt-0">
            {o.recent_deployments.length === 0 ? (
              <EmptyState icon={Rocket} title="No deployments yet" description="Create a project and trigger your first deployment — build logs and status will show up here." action={<Button size="sm" asChild><Link href="/projects/new"><Plus /> Create a project</Link></Button>} className="mx-5 my-3" />
            ) : (
              <Table>
                <THead>
                  <TR className="hover:bg-transparent">
                    <TH className="pl-5">Project</TH>
                    <TH>Deployment</TH>
                    <TH>Status</TH>
                    <TH>Triggered</TH>
                    <TH className="pr-5 text-right">Duration</TH>
                  </TR>
                </THead>
                <TBody>
                  {o.recent_deployments.map((d) => (
                    <TR key={d.id}>
                      <TD className="pl-5">
                        <Link href={`/projects/${d.project_id}`} className="flex items-center gap-2.5 hover:text-primary">
                          <RuntimeMark runtime={d.project?.runtime || 'auto'} className="size-8 rounded-lg text-[9px]" />
                          <div className="min-w-0">
                            <p className="truncate text-[13px] font-medium">{d.project?.name || 'Unknown project'}</p>
                            <p className="truncate font-mono text-[11px] text-muted-foreground">#{d.number} {d.commit_sha ? `· ${d.commit_sha.slice(0, 7)}` : ''}</p>
                          </div>
                        </Link>
                      </TD>
                      <TD>
                        <span className="text-[12.5px] text-muted-foreground">{d.commit_message || (d.rollback_of_id ? 'Rollback' : d.triggered_by ? `by ${d.triggered_by}` : '—')}</span>
                      </TD>
                      <TD><StatusBadge label={DEPLOYMENT_STATUS_LABELS[d.status] || d.status} tone={PROJECT_STATUS_TONES[d.status] || 'neutral'} pulse={['queued', 'preparing', 'building', 'deploying', 'healthcheck'].includes(d.status)} /></TD>
                      <TD><span className="whitespace-nowrap text-[12.5px] text-muted-foreground">{relativeTime(d.created_at)}</span></TD>
                      <TD className="pr-5 text-right font-mono text-[12px] text-muted-foreground">{d.duration_seconds !== null && d.duration_seconds !== undefined ? `${d.duration_seconds}s` : d.started_at ? 'running' : '—'}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            )}
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <div>
              <CardTitle>Alerts &amp; warnings</CardTitle>
              <CardDescription>Deployments, node health, capacity and SSL</CardDescription>
            </div>
            <Badge variant={alerts.length > 0 ? 'danger' : 'success'}>{alerts.length > 0 ? `${alerts.length} active` : 'All clear'}</Badge>
          </CardHeader>
          <CardContent className="space-y-2.5 pt-1">
            {alerts.length === 0 ? (
              <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-border px-4 py-10 text-center">
                <span className="flex size-11 items-center justify-center rounded-full bg-success/10 text-success"><CheckCircle2 className="size-5" /></span>
                <p className="mt-3 text-sm font-medium">Everything looks healthy</p>
                <p className="mt-1 text-xs leading-relaxed text-muted-foreground">No active alerts. We&apos;ll flag failed deployments, offline nodes, high resource usage and certificate expiry here.</p>
              </div>
            ) : (
              alerts.slice(0, 5).map((alert) => (
                <div key={alert.id} className="flex items-start gap-3 rounded-xl border border-border bg-surface/50 p-3">
                  <span className={cn('mt-0.5 size-2 shrink-0 rounded-full', alert.severity === 'critical' ? 'bg-danger' : alert.severity === 'warning' ? 'bg-warning' : 'bg-accent')} />
                  <div className="min-w-0 flex-1">
                    <p className="text-[13px] font-medium leading-snug">{alert.title}</p>
                    <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">{alert.message}</p>
                    <div className="mt-1.5 flex items-center gap-2 text-[11px] text-muted-foreground"><Clock className="size-3" /> {relativeTime(alert.triggered_at)}</div>
                  </div>
                </div>
              ))
            )}
            {o.certificates_expiring.length > 0 ? (
              <div className="mt-3 rounded-xl border border-warning/20 bg-warning/[0.05] p-3">
                <p className="flex items-center gap-2 text-xs font-medium text-warning"><ShieldAlert className="size-3.5" /> Certificates needing attention</p>
                {o.certificates_expiring.slice(0, 3).map((cert) => (
                  <p key={cert.id} className="mt-1.5 text-xs text-muted-foreground">{cert.primary_domain} — {cert.expires_at ? relativeTime(cert.expires_at) : 'pending'}</p>
                ))}
              </div>
            ) : null}
          </CardContent>
        </Card>
      </div>

      {/* Activity */}
      <Card>
        <CardHeader className="flex-row items-center justify-between space-y-0">
          <div>
            <CardTitle>Recent activity</CardTitle>
            <CardDescription>Audit trail of actions performed on your cloud</CardDescription>
          </div>
          <span className="text-[11px] text-muted-foreground">Updated {dataUpdatedAt ? relativeTime(new Date(dataUpdatedAt).toISOString()) : 'just now'}</span>
        </CardHeader>
        <CardContent className="pt-1">
          {o.recent_activity.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border px-4 py-8 text-center text-sm text-muted-foreground">Activity will appear here as you deploy and manage resources.</p>
          ) : (
            <div className="grid gap-x-8 gap-y-1 lg:grid-cols-2">
              {o.recent_activity.map((log: ActivityLog) => {
                const Icon = actionIcon(log.action);
                return (
                  <div key={log.id} className="flex items-start gap-3 rounded-xl px-1 py-2.5 transition-colors hover:bg-surface-2/40">
                    <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-2/70 text-muted-foreground">
                      <Icon className="size-3.5" />
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="text-[13px] leading-snug text-foreground/90">{log.description}</p>
                      <p className="mt-0.5 text-[11px] text-muted-foreground">{log.user?.name || 'System'} · {relativeTime(log.created_at)}</p>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
