'use client';

import * as React from 'react';
import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Activity, ArrowLeft, Container as ContainerIcon, Cpu, HardDrive, MemoryStick, Network, RefreshCw, Server, Shield, Trash2, Wrench } from 'lucide-react';
import { cn, formatBytes, formatDate, formatMb, formatPercent, getErrorMessage, relativeTime } from '@cloud-panel/shared';
import type { Node } from '@cloud-panel/types';
import { ApiError, nodesApi } from '@/lib/api';
import { ConfirmDialog, PageHeader, ErrorState, EmptyState, StatCard, TableSkeleton } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input, NativeSelect } from '@/components/ui/forms';
import { Progress, Table, TBody, TD, TH, THead, TR } from '@/components/ui/overlays';

type LiveContainer = { id: string; name: string; image: string; state: string; status: string; labels: Record<string, string>; ports: Array<{ container: number; host?: number; protocol: string }> };

export default function NodeDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const queryClient = useQueryClient();
  const nodeQuery = useQuery({ queryKey: ['node', id], queryFn: () => nodesApi.get(id), refetchInterval: 15_000, refetchIntervalInBackground: false });
  const node = nodeQuery.data as (Node & { agents?: unknown[] }) | undefined;
  const online = node?.status === 'online';
  const containersQuery = useQuery({ queryKey: ['node-containers', id], queryFn: () => nodesApi.containers(id), refetchInterval: 15_000, refetchIntervalInBackground: false });
  const dockerDiskQuery = useQuery({ queryKey: ['node-docker-disk', id], queryFn: () => nodesApi.dockerDisk(id), refetchOnWindowFocus: false });
  const firewallQuery = useQuery({ queryKey: ['node-firewall', id], queryFn: () => nodesApi.firewall(id), enabled: online, refetchOnWindowFocus: false, retry: 1 });
  const fail2banQuery = useQuery({ queryKey: ['node-fail2ban', id], queryFn: () => nodesApi.fail2ban(id), enabled: online, refetchOnWindowFocus: false, retry: 1 });
  const [pruneOpen, setPruneOpen] = React.useState(false);
  const [pruneAll, setPruneAll] = React.useState(false);
  const [pruneVolumes, setPruneVolumes] = React.useState(false);
  const [fwAction, setFwAction] = React.useState<'allow' | 'deny'>('allow');
  const [fwPort, setFwPort] = React.useState('');
  const [fwProtocol, setFwProtocol] = React.useState<'tcp' | 'udp'>('tcp');
  const [fwFrom, setFwFrom] = React.useState('');
  const heartbeat = useMutation({ mutationFn: () => nodesApi.heartbeat(id), onSuccess: (res) => { toast(res.reached ? 'Agent responded' : 'Agent unreachable', { description: res.message }); void queryClient.invalidateQueries({ queryKey: ['node', id] }); void queryClient.invalidateQueries({ queryKey: ['node-containers', id] }); void queryClient.invalidateQueries({ queryKey: ['node-docker-disk', id] }); void queryClient.invalidateQueries({ queryKey: ['node-firewall', id] }); void queryClient.invalidateQueries({ queryKey: ['node-fail2ban', id] }); }, onError: (e) => toast.error(errorText(e)) });
  const maintenance = useMutation({ mutationFn: () => nodesApi.update(id, { maintenance_mode: !node?.maintenance_mode }), onSuccess: () => { toast.success(node?.maintenance_mode ? 'Node returned to service' : 'Node placed in maintenance mode'); void queryClient.invalidateQueries({ queryKey: ['node', id] }); void queryClient.invalidateQueries({ queryKey: ['nodes'] }); }, onError: (e) => toast.error(errorText(e)) });
  const pruneMutation = useMutation({
    mutationFn: () => nodesApi.prune(id, pruneAll, pruneVolumes),
    onSuccess: (res) => {
      toast.success('Docker cleanup complete', { description: res.message, duration: 6000 });
      setPruneOpen(false);
      void queryClient.invalidateQueries({ queryKey: ['node', id] });
      void queryClient.invalidateQueries({ queryKey: ['node-containers', id] });
      void queryClient.invalidateQueries({ queryKey: ['node-docker-disk', id] });
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const addFirewallRule = useMutation({
    mutationFn: () => nodesApi.addFirewallRule(id, { action: fwAction, port: Number(fwPort), protocol: fwProtocol, from: fwFrom.trim() || null }),
    onSuccess: (res) => {
      toast.success(res.message);
      setFwPort('');
      setFwFrom('');
      void queryClient.invalidateQueries({ queryKey: ['node-firewall', id] });
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const deleteFirewallRule = useMutation({
    mutationFn: (rule: string) => nodesApi.deleteFirewallRule(id, rule),
    onSuccess: (res) => { toast.success(res.message); void queryClient.invalidateQueries({ queryKey: ['node-firewall', id] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const unbanIp = useMutation({
    mutationFn: (payload: { jail: string; ip: string }) => nodesApi.fail2banUnban(id, payload),
    onSuccess: (res) => { toast.success(res.message); void queryClient.invalidateQueries({ queryKey: ['node-fail2ban', id] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const fail2banAction = useMutation({
    mutationFn: (action: 'start' | 'stop' | 'restart') => nodesApi.fail2banAction(id, action),
    onSuccess: (res) => { toast.success(res.message); void queryClient.invalidateQueries({ queryKey: ['node-fail2ban', id] }); },
    onError: (e) => toast.error(errorText(e)),
  });

  if (nodeQuery.isLoading) return <div className="space-y-4"><div className="h-16 animate-pulse rounded-2xl bg-muted/60" /><div className="grid gap-4 sm:grid-cols-4">{[...Array(4)].map((_, i) => <div key={i} className="h-32 animate-pulse rounded-2xl bg-muted/60" />)}</div></div>;
  if (nodeQuery.error || !node) return <div className="space-y-4"><Button variant="ghost" size="sm" asChild><Link href="/nodes"><ArrowLeft /> Nodes</Link></Button><ErrorState error={nodeQuery.error} onRetry={() => void nodeQuery.refetch()} /></div>;

  const m = node.metrics;
  const memPct = m && m.memory_total_mb > 0 ? (m.memory_used_mb / m.memory_total_mb) * 100 : 0;
  const diskPct = m && m.disk_total_gb > 0 ? (m.disk_used_gb / m.disk_total_gb) * 100 : 0;
  const containers = (containersQuery.data ?? []) as LiveContainer[];
  const firewall = firewallQuery.data;
  const fail2ban = fail2banQuery.data;

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><Link href="/nodes" className="inline-flex items-center gap-1.5 hover:text-foreground"><ArrowLeft className="size-3.5" /> Nodes</Link><span>/</span><span className="font-mono">{node.name}</span></div>
      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="flex items-start gap-4"><span className={cn('flex size-13 shrink-0 items-center justify-center rounded-2xl border', online ? 'border-success/25 bg-success/10 text-success' : 'border-danger/25 bg-danger/10 text-danger')}><Server className="size-6" /></span><div><div className="flex flex-wrap items-center gap-2.5"><h1 className="text-2xl font-semibold tracking-tight sm:text-[28px]">{node.name}</h1><StatusBadge label={node.maintenance_mode ? 'Maintenance' : node.status} tone={node.maintenance_mode ? 'warning' : online ? 'success' : 'danger'} pulse={online && !node.maintenance_mode} />{node.is_local ? <Badge variant="purple">Local node</Badge> : null}</div><p className="mt-1.5 text-sm text-muted-foreground">{node.location || 'No location set'} · <span className="font-mono">{node.agent_url}</span> · agent {node.agent_version || 'unknown'}</p></div></div>
        <div className="flex flex-wrap gap-2">
          <Button variant="secondary" loading={heartbeat.isPending} onClick={() => heartbeat.mutate()}><RefreshCw /> Poll agent</Button>
          <Button variant="secondary" disabled={!online} onClick={() => { setPruneAll(false); setPruneVolumes(false); setPruneOpen(true); }}><Trash2 /> Prune Docker cache</Button>
          <Button variant={node.maintenance_mode ? 'default' : 'secondary'} loading={maintenance.isPending} onClick={() => maintenance.mutate()}><Wrench /> {node.maintenance_mode ? 'Exit maintenance' : 'Maintenance mode'}</Button>
        </div>
      </div>

      {!online ? <div className="rounded-2xl border border-danger/25 bg-danger/[0.05] px-4 py-3 text-[13px] text-danger">This node is not reporting. New deployments will not be scheduled on it and existing workloads may be unreachable. Check the agent container and network on the VPS. {node.last_heartbeat_at ? `Last heartbeat ${relativeTime(node.last_heartbeat_at)}.` : 'It has never reported.'}</div> : null}

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard label="CPU usage" value={formatPercent(m?.cpu_percent ?? 0, 1)} icon={Cpu} tone="purple" hint={<span>{node.cpu_cores || m?.cpu_cores || '—'} cores · load {Array.isArray(m?.load_average) ? m!.load_average.map((l) => l.toFixed(2)).join(' / ') : '—'}</span>} />
        <StatCard label="Memory usage" value={formatMb(m?.memory_used_mb ?? 0)} icon={MemoryStick} tone="success" hint={<span>of {formatMb(m?.memory_total_mb ?? node.memory_total_mb ?? 0)} ({memPct.toFixed(1)}%)</span>} />
        <StatCard label="Disk usage" value={`${(m?.disk_used_gb ?? 0).toFixed(1)} GB`} icon={HardDrive} tone="warning" hint={<span>of {(m?.disk_total_gb ?? 0).toFixed(1)} GB ({diskPct.toFixed(1)}%)</span>} />
        <StatCard label="Network transferred" value={`${(((m?.network_rx_bytes ?? 0) + (m?.network_tx_bytes ?? 0)) / 1024 ** 3).toFixed(1)} GB`} icon={Network} tone="info" hint={<span>↓ {((m?.network_rx_bytes ?? 0) / 1024 ** 3).toFixed(1)} GB · ↑ {((m?.network_tx_bytes ?? 0) / 1024 ** 3).toFixed(1)} GB</span>} />
      </div>

      <div className="grid gap-4 xl:grid-cols-[1.5fr_1fr]">
        <Card>
          <CardHeader><CardTitle>Live resource usage</CardTitle><CardDescription>Latest heartbeat samples from the agent</CardDescription></CardHeader>
          <CardContent className="space-y-5">
            {[{ label: 'CPU', value: m?.cpu_percent ?? 0, text: formatPercent(m?.cpu_percent ?? 0, 1), color: 'bg-primary' }, { label: 'Memory', value: memPct, text: `${formatMb(m?.memory_used_mb ?? 0)} of ${formatMb(m?.memory_total_mb ?? 0)}`, color: 'bg-success' }, { label: 'Disk', value: diskPct, text: `${(m?.disk_used_gb ?? 0).toFixed(1)} GB of ${(m?.disk_total_gb ?? 0).toFixed(1)} GB`, color: 'bg-warning' }].map((x) => (
              <div key={x.label}><div className="mb-2 flex items-center justify-between text-[13px]"><span className="font-medium">{x.label}</span><span className="font-mono text-xs text-muted-foreground">{x.text}</span></div><Progress value={x.value} className="h-2" indicatorClassName={x.value > 85 ? 'bg-danger' : x.color} /></div>
            ))}
            <div className="grid gap-2 border-t border-border pt-4 text-[12.5px] sm:grid-cols-2">
              {[['Hostname', node.hostname || m?.hostname || '—'], ['Agent version', node.agent_version || '—'], ['Roles', (node.roles ?? []).join(', ') || '—'], ['Containers running', m ? `${m.containers_running ?? 0} / ${m.containers_total ?? 0}` : '—'], ['Last heartbeat', node.last_heartbeat_at ? formatDate(node.last_heartbeat_at) : 'Never'], ['Uptime', m?.uptime_seconds ? `${Math.floor(m.uptime_seconds / 86400)}d ${Math.floor((m.uptime_seconds % 86400) / 3600)}h` : '—']].map(([k, v]) => <div key={k} className="flex justify-between gap-3 border-b border-border/60 py-1.5 last:border-0"><span className="text-muted-foreground">{k}</span><span className="text-right font-mono text-xs text-foreground">{v}</span></div>)}
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Labels &amp; record</CardTitle><CardDescription>Metadata used for placement and DNS suggestions</CardDescription></CardHeader>
          <CardContent className="space-y-2.5">
            {Object.entries(node.labels ?? {}).length === 0 ? <p className="rounded-xl border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">No labels configured. Edit the node to add a <code className="font-mono">public_ip</code> label for DNS targets.</p> : Object.entries(node.labels ?? {}).map(([k, v]) => <div key={k} className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 px-3 py-2.5"><code className="font-mono text-xs text-muted-foreground">{k}</code><code className="break-all text-right font-mono text-xs">{String(v)}</code></div>)}
            <div className="pt-2 text-xs leading-relaxed text-muted-foreground">This node currently hosts <span className="font-medium text-foreground">{node.projects_count ?? 0}</span> project(s), <span className="font-medium text-foreground">{node.game_servers_count ?? 0}</span> game server(s) and <span className="font-medium text-foreground">{node.databases_count ?? 0}</span> database(s).</div>
          </CardContent>
        </Card>
      </div>

      <Card className="overflow-hidden">
        <CardHeader className="flex-row items-center justify-between space-y-0"><div><CardTitle>Containers on this node</CardTitle><CardDescription>Read live from the Docker daemon through the signed agent API</CardDescription></div><Button variant="secondary" size="sm" onClick={() => void containersQuery.refetch()}><RefreshCw className={cn(containersQuery.isFetching && 'animate-spin')} /> Refresh</Button></CardHeader>
        <CardContent className="px-0 pb-2 pt-0">
          {containersQuery.isLoading ? <TableSkeleton rows={4} cols={5} /> : containersQuery.error ? <div className="p-5"><ErrorState error={containersQuery.error} onRetry={() => void containersQuery.refetch()} /></div> : containers.length === 0 ? <EmptyState icon={ContainerIcon} title="No containers on this node" description="Deploy a project, database or game server to this node, or run any Docker container directly on the VPS." className="m-5 border-0" /> : (
            <Table><THead><TR className="hover:bg-transparent"><TH className="pl-5">Container</TH><TH>State</TH><TH>Image</TH><TH>Ports</TH><TH>Role</TH></TR></THead><TBody>{containers.map((c) => <TR key={c.id}><TD className="pl-5"><span className="font-mono text-[12.5px] font-medium">{c.name}</span></TD><TD><StatusBadge label={c.state} tone={c.state === 'running' ? 'success' : 'neutral'} /></TD><TD><span className="block max-w-[280px] truncate font-mono text-[11.5px] text-muted-foreground">{c.image}</span></TD><TD><div className="flex flex-wrap gap-1">{(c.ports ?? []).slice(0, 3).map((p, i) => <Badge key={i} variant="outline" className="font-mono text-[10.5px]">{p.host ? `${p.host}→` : ''}{p.container}/{p.protocol}</Badge>)}</div></TD><TD><Badge variant="secondary">{c.labels?.['cloud-panel.role'] || 'unmanaged'}</Badge></TD></TR>)}</TBody></Table>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
          <div><CardTitle className="flex items-center gap-2"><Shield className="size-4 text-primary" /> Host security: firewall &amp; fail2ban</CardTitle><CardDescription>Inspect and manage the host UFW/firewalld rules and fail2ban jails through the signed agent.</CardDescription></div>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" disabled={!online} loading={firewallQuery.isFetching || fail2banQuery.isFetching} onClick={() => { void firewallQuery.refetch(); void fail2banQuery.refetch(); }}><RefreshCw /> Refresh</Button>
          </div>
        </CardHeader>
        <CardContent className="grid gap-5 xl:grid-cols-2">
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[13px] font-semibold">Host firewall</p>
              {firewall ? <div className="flex items-center gap-1.5"><Badge variant={firewall.managed ? 'success' : 'secondary'}>{firewall.backend === 'none' ? 'Not detected' : firewall.backend.toUpperCase()}</Badge>{firewall.active ? <Badge variant="outline">Active</Badge> : null}</div> : null}
            </div>
            {!online ? <p className="rounded-xl border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">Node is offline.</p> : firewallQuery.isLoading ? <div className="h-24 animate-pulse rounded-xl bg-muted/60" /> : firewallQuery.error ? <p className="rounded-xl border border-danger/25 bg-danger/[0.04] px-3 py-2.5 text-xs text-danger">{errorText(firewallQuery.error)}</p> : firewall ? (
              <>
                {!firewall.managed ? <p className="rounded-xl border border-dashed border-border px-3 py-2.5 text-xs text-muted-foreground">{firewall.message || 'No active UFW or firewalld was detected on the host.'}</p> : null}
                {firewall.managed && firewall.rules.length === 0 ? <p className="rounded-xl border border-dashed border-border px-3 py-3 text-center text-xs text-muted-foreground">No firewall rules are configured.</p> : null}
                {firewall.rules.length > 0 ? (
                  <div className="max-h-64 space-y-1.5 overflow-auto pr-1">
                    {firewall.rules.map((rule) => (
                      <div key={rule.id} className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface/50 px-3 py-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant={rule.action === 'ALLOW' ? 'success' : 'danger'} className="text-[10px]">{rule.action}</Badge>
                            <span className="font-mono text-[12px] font-medium">{rule.to}</span>
                            <span className="text-[11px] text-muted-foreground">from {rule.from}</span>
                          </div>
                          <p className="mt-0.5 text-[10.5px] text-muted-foreground">{rule.direction === 'IN' ? 'Inbound' : rule.direction} · rule #{rule.id}</p>
                        </div>
                        <Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-danger" disabled={deleteFirewallRule.isPending} onClick={() => deleteFirewallRule.mutate(rule.id)} aria-label="Delete rule"><Trash2 /></Button>
                      </div>
                    ))}
                  </div>
                ) : null}
                {firewall.managed ? (
                  <div className="space-y-2 rounded-xl border border-border bg-surface/50 p-3">
                    <p className="text-[12.5px] font-medium">Add firewall rule</p>
                    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                      <NativeSelect className="h-8 text-xs" value={fwAction} onChange={(e) => setFwAction(e.target.value as 'allow' | 'deny')} aria-label="Rule action"><option value="allow">Allow</option><option value="deny">Deny</option></NativeSelect>
                      <Input className="h-8 text-xs" type="number" min={1} max={65535} placeholder="Port" value={fwPort} onChange={(e) => setFwPort(e.target.value)} />
                      <NativeSelect className="h-8 text-xs" value={fwProtocol} onChange={(e) => setFwProtocol(e.target.value as 'tcp' | 'udp')} aria-label="Protocol"><option value="tcp">TCP</option><option value="udp">UDP</option></NativeSelect>
                      <Input className="h-8 text-xs" placeholder="Source (optional)" value={fwFrom} onChange={(e) => setFwFrom(e.target.value)} />
                    </div>
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-[11px] text-muted-foreground">Source accepts an IP or CIDR like <code className="font-mono">203.0.113.0/24</code>. Leave empty for any.</p>
                      <Button size="sm" loading={addFirewallRule.isPending} disabled={!fwPort || Number(fwPort) < 1 || Number(fwPort) > 65535} onClick={() => addFirewallRule.mutate()}>Add rule</Button>
                    </div>
                  </div>
                ) : null}
              </>
            ) : null}
          </div>
          <div className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-[13px] font-semibold">fail2ban</p>
              <div className="flex flex-wrap items-center gap-1.5">
                {fail2ban ? <><Badge variant={fail2ban.installed ? 'secondary' : 'outline'}>{fail2ban.installed ? 'Installed' : 'Not installed'}</Badge><Badge variant={fail2ban.running ? 'success' : 'secondary'}>{fail2ban.running ? 'Running' : 'Stopped'}</Badge></> : null}
              </div>
            </div>
            {!online ? <p className="rounded-xl border border-dashed border-border px-3 py-3 text-xs text-muted-foreground">Node is offline.</p> : fail2banQuery.isLoading ? <div className="h-24 animate-pulse rounded-xl bg-muted/60" /> : fail2banQuery.error ? <p className="rounded-xl border border-danger/25 bg-danger/[0.04] px-3 py-2.5 text-xs text-danger">{errorText(fail2banQuery.error)}</p> : fail2ban ? (
              <>
                {fail2ban.message ? <p className="rounded-xl border border-dashed border-border px-3 py-2.5 text-xs text-muted-foreground">{fail2ban.message}</p> : null}
                {fail2ban.installed ? (
                  <div className="flex flex-wrap gap-2">
                    <Button variant="secondary" size="sm" disabled={fail2banAction.isPending} onClick={() => fail2banAction.mutate('start')}>Start</Button>
                    <Button variant="secondary" size="sm" disabled={fail2banAction.isPending} onClick={() => fail2banAction.mutate('restart')}>Restart</Button>
                    <Button variant="secondary" size="sm" disabled={fail2banAction.isPending} onClick={() => fail2banAction.mutate('stop')}>Stop</Button>
                  </div>
                ) : null}
                {fail2ban.installed && fail2ban.running && fail2ban.jails.length === 0 ? <p className="rounded-xl border border-dashed border-border px-3 py-3 text-center text-xs text-muted-foreground">No fail2ban jails are configured.</p> : null}
                {fail2ban.installed && fail2ban.running ? fail2ban.jails.map((jail) => (
                  <div key={jail.name} className="rounded-xl border border-border bg-surface/50 p-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-mono text-[12.5px] font-medium">{jail.name}</span>
                      <span className="text-[11.5px] text-muted-foreground">{jail.currently_banned} banned · {jail.total_banned} total</span>
                    </div>
                    {jail.banned_ips.length === 0 ? <p className="mt-1.5 text-[11.5px] text-muted-foreground">No IPs are currently banned.</p> : (
                      <div className="mt-2 flex flex-wrap gap-1.5">
                        {jail.banned_ips.map((ip) => (
                          <span key={ip} className="inline-flex items-center gap-1 rounded-lg border border-border bg-card px-2 py-1 font-mono text-[11px]">
                            {ip}
                            <button type="button" className="ml-1 text-muted-foreground hover:text-danger" title="Unban IP" disabled={unbanIp.isPending} onClick={() => unbanIp.mutate({ jail: jail.name, ip })}><Trash2 className="size-3" /></button>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )) : null}
              </>
            ) : null}
          </div>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={pruneOpen}
        onOpenChange={setPruneOpen}
        title={`Prune Docker images & build cache on ${node.name}?`}
        description={pruneVolumes ? 'Removes stopped containers, dangling build layers, unused build cache, all unused images when deep prune is enabled, and unused Docker volumes. Review the volume warning before continuing.' : 'Safely removes stopped containers, dangling build layers, and unused build cache to free VPS disk space. Running containers and persistent volumes are never touched.'}
        confirmLabel="Run cleanup"
        destructive={pruneVolumes}
        loading={pruneMutation.isPending}
        onConfirm={() => pruneMutation.mutate()}
      >
        <div className="space-y-3 text-xs">
          {dockerDiskQuery.data ? (
            <div className="grid grid-cols-2 gap-2 rounded-xl border border-border bg-surface/50 p-3">
              <div><span className="text-muted-foreground">Images:</span> <span className="font-mono font-medium">{formatBytes(dockerDiskQuery.data.images_bytes)}</span></div>
              <div><span className="text-muted-foreground">Build cache:</span> <span className="font-mono font-medium">{formatBytes(dockerDiskQuery.data.build_cache_bytes)}</span></div>
              <div><span className="text-muted-foreground">Volumes:</span> <span className="font-mono font-medium">{formatBytes(dockerDiskQuery.data.volumes_bytes)}</span></div>
              <div><span className="text-muted-foreground">Total Docker:</span> <span className="font-mono font-medium">{formatBytes(dockerDiskQuery.data.total_bytes)}</span></div>
            </div>
          ) : null}
          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border bg-surface/50 p-3">
            <input type="checkbox" className="mt-0.5 size-4 accent-[var(--primary)]" checked={pruneAll} onChange={(e) => setPruneAll(e.target.checked)} />
            <span>
              <span className="block font-medium text-foreground">Deep prune (remove all unused images &amp; cache)</span>
              <span className="text-muted-foreground">Frees maximum space; future builds may need to re-download base layers.</span>
            </span>
          </label>
          <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-danger/25 bg-danger/[0.04] p-3">
            <input type="checkbox" className="mt-0.5 size-4 accent-[var(--danger)]" checked={pruneVolumes} onChange={(e) => setPruneVolumes(e.target.checked)} />
            <span>
              <span className="block font-medium text-danger">Also remove unused Docker volumes</span>
              <span className="text-muted-foreground">Removes volumes not referenced by any container. Back up anything important first — volume data cannot be recovered.</span>
            </span>
          </label>
        </div>
      </ConfirmDialog>
    </div>
  );
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return Object.values(error.errors)[0]?.[0] || error.message;
  return getErrorMessage(error);
}
