'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Activity, Cpu, HardDrive, MemoryStick, MoreHorizontal, Plus, RefreshCw, Server, Settings2, Trash2, Wrench } from 'lucide-react';
import { cn, formatDate, formatMb, formatPercent, getErrorMessage, NODE_ROLES, relativeTime } from '@cloud-panel/shared';
import type { Node, NodeRole } from '@cloud-panel/types';
import { ApiError, nodesApi, type NodePayload } from '@/lib/api';
import { PageHeader, EmptyState, ErrorState, CardsSkeleton, ConfirmDialog } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox, Field, Input, NativeSelect, PasswordInput, Switch, Textarea } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, Progress } from '@/components/ui/overlays';

export default function NodesPage() {
  const queryClient = useQueryClient();
  const [dialog, setDialog] = React.useState<{ open: boolean; node?: Node }>({ open: false });
  const [deleteTarget, setDeleteTarget] = React.useState<Node | null>(null);
  const query = useQuery({ queryKey: ['nodes'], queryFn: nodesApi.list, refetchInterval: 20_000 });
  const nodes = query.data ?? [];

  const invalidate = () => { void queryClient.invalidateQueries({ queryKey: ['nodes'] }); void queryClient.invalidateQueries({ queryKey: ['overview'] }); };
  const heartbeat = useMutation({
    mutationFn: (node: Node) => nodesApi.heartbeat(node.id),
    onSuccess: (res) => { toast(res.reached ? 'Agent online' : 'Agent unreachable', { description: res.message }); invalidate(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const maintenance = useMutation({
    mutationFn: (node: Node) => nodesApi.update(node.id, { maintenance_mode: !node.maintenance_mode }),
    onSuccess: (res, node) => { toast.success(node.maintenance_mode ? `${node.name} returned to service` : `${node.name} placed in maintenance`); invalidate(); void res; },
    onError: (e) => toast.error(getErrorMessage(e)),
  });
  const remove = useMutation({
    mutationFn: (node: Node) => nodesApi.remove(node.id),
    onSuccess: () => { toast.success('Node removed'); setDeleteTarget(null); invalidate(); },
    onError: (e) => toast.error(errorText(e)),
  });

  return (
    <div className="space-y-5">
      <PageHeader
        title="Nodes"
        description="VPS nodes running the Cloud Panel agent. Heartbeats, CPU, memory, disk and container state are reported by real agents and never simulated."
        actions={<><Button variant="secondary" onClick={() => void query.refetch()}><RefreshCw className={query.isFetching ? 'animate-spin' : ''} /> Refresh</Button><Button onClick={() => setDialog({ open: true })}><Plus /> Add node</Button></>}
      />

      {query.isLoading ? <CardsSkeleton count={3} /> : query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : nodes.length === 0 ? (
        <EmptyState icon={Server} title="No nodes connected yet" description="Install the Cloud Panel agent on your Linux VPS with Docker, then add its private URL and shared token here. The agent executes Docker operations; the panel never talks to Docker directly." action={<><Button onClick={() => setDialog({ open: true })}><Plus /> Add your first node</Button><Button variant="secondary" asChild><Link href="/infrastructure">View agent installation</Link></Button></>} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
          {nodes.map((node) => {
            const m = node.metrics;
            const memPct = m && m.memory_total_mb > 0 ? (m.memory_used_mb / m.memory_total_mb) * 100 : 0;
            const diskPct = m && m.disk_total_gb > 0 ? (m.disk_used_gb / m.disk_total_gb) * 100 : 0;
            const isOnline = node.status === 'online';
            const tone = node.maintenance_mode ? 'warning' : isOnline ? 'success' : node.status === 'offline' ? 'danger' : 'neutral';
            return (
              <Card key={node.id} className={cn('card-hover overflow-hidden', node.maintenance_mode && 'border-warning/30')}>
                <CardContent className="p-5 pt-5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <span className={cn('flex size-11 shrink-0 items-center justify-center rounded-xl border', isOnline ? 'border-success/20 bg-success/10 text-success' : node.status === 'offline' ? 'border-danger/20 bg-danger/10 text-danger' : 'border-border bg-surface-2 text-muted-foreground')}><Server className="size-5" /></span>
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2"><Link href={`/nodes/${node.id}`} className="truncate text-[15px] font-semibold hover:text-primary">{node.name}</Link>{node.is_local ? <Badge variant="purple">Local</Badge> : null}</div>
                        <p className="mt-0.5 truncate text-xs text-muted-foreground">{node.location || 'No location set'}{node.hostname ? ` · ${node.hostname}` : ''}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-1">
                      <StatusBadge label={node.maintenance_mode ? 'Maintenance' : node.status} tone={tone} pulse={isOnline && !node.maintenance_mode} />
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={`Actions for ${node.name}`}><MoreHorizontal /></Button></DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-[220px]">
                          <DropdownMenuLabel>{node.name}</DropdownMenuLabel>
                          <DropdownMenuItem asChild><Link href={`/nodes/${node.id}`}><Activity /> Open node</Link></DropdownMenuItem>
                          <DropdownMenuItem disabled={heartbeat.isPending} onSelect={() => heartbeat.mutate(node)}><RefreshCw /> Poll agent now</DropdownMenuItem>
                          <DropdownMenuItem onSelect={() => setDialog({ open: true, node })}><Settings2 /> Edit node</DropdownMenuItem>
                          <DropdownMenuItem disabled={maintenance.isPending} onSelect={() => maintenance.mutate(node)}><Wrench /> {node.maintenance_mode ? 'Exit maintenance mode' : 'Enter maintenance mode'}</DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem destructive onSelect={() => setDeleteTarget(node)}><Trash2 /> Remove node</DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </div>

                  <div className="mt-4 grid grid-cols-3 gap-2.5">
                    {[{ label: 'CPU', value: m?.cpu_percent ?? 0, text: formatPercent(m?.cpu_percent ?? 0, 0), Icon: Cpu, color: 'bg-primary' }, { label: 'Memory', value: memPct, text: m ? `${formatMb(m.memory_used_mb)} / ${formatMb(m.memory_total_mb)}` : '—', Icon: MemoryStick, color: 'bg-success' }, { label: 'Disk', value: diskPct, text: m ? `${m.disk_used_gb.toFixed(0)} / ${m.disk_total_gb.toFixed(0)} GB` : '—', Icon: HardDrive, color: 'bg-warning' }].map((x) => (
                      <div key={x.label} className="rounded-xl border border-border bg-surface/50 p-3">
                        <div className="flex items-center justify-between text-[11px] text-muted-foreground"><span className="flex items-center gap-1"><x.Icon className="size-3" /> {x.label}</span><span className="font-medium text-foreground">{x.text}</span></div>
                        <Progress value={x.value} className="mt-2 h-1" indicatorClassName={x.value > 85 ? 'bg-danger' : x.color} />
                      </div>
                    ))}
                  </div>

                  <div className="mt-4 flex flex-wrap gap-1.5">
                    {(node.roles ?? []).map((role) => <Badge key={role} variant="secondary" className="capitalize">{role}</Badge>)}
                    {Object.entries(node.labels ?? {}).filter(([k]) => k === 'public_ip').map(([k, v]) => <Badge key={k} variant="outline" className="font-mono">{v}</Badge>)}
                  </div>

                  <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-[11.5px] text-muted-foreground">
                    <span className="flex items-center gap-1.5"><span className={cn('size-1.5 rounded-full', isOnline ? 'bg-success' : 'bg-danger')} /> {node.last_heartbeat_at ? `Heartbeat ${relativeTime(node.last_heartbeat_at)}` : 'Never reported'}</span>
                    <span>{node.projects_count ?? 0} apps · {node.game_servers_count ?? 0} games · {node.databases_count ?? 0} DBs</span>
                  </div>
                  <div className="mt-2 flex items-center justify-between text-[11px] text-muted-foreground">
                    <span className="truncate font-mono">{node.agent_url}</span>
                    <span>{node.agent_version ? `agent v${node.agent_version}` : ''}</span>
                  </div>
                  {m && m.containers_total !== undefined ? <p className="mt-1.5 text-[11px] text-muted-foreground">{m.containers_running ?? 0} of {m.containers_total} containers running · load {Array.isArray(m.load_average) ? m.load_average.map((l) => l.toFixed(2)).join(' / ') : '—'}</p> : null}
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <NodeDialog open={dialog.open} node={dialog.node} onOpenChange={(open) => setDialog((s) => ({ ...s, open }))} onSaved={() => { invalidate(); setDialog({ open: false }); }} />
      <ConfirmDialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)} title={`Remove ${deleteTarget?.name}?`} description="Removing a node only removes it from the panel. The agent keeps running on the VPS until you stop it. Nodes hosting projects, game servers or databases cannot be removed." confirmLabel="Remove node" loading={remove.isPending} onConfirm={() => deleteTarget && remove.mutate(deleteTarget)} />
    </div>
  );
}

function NodeDialog({ open, node, onOpenChange, onSaved }: { open: boolean; node?: Node; onOpenChange: (open: boolean) => void; onSaved: () => void }) {
  const [form, setForm] = React.useState({ name: '', agent_url: '', agent_token: '', location: '', roles: ['web', 'game', 'database', 'general'] as NodeRole[], public_ip: '', is_local: false, maintenance_mode: false });
  const [saving, setSaving] = React.useState(false);

  React.useEffect(() => {
    if (!open) return;
    setForm({
      name: node?.name || '', agent_url: node?.agent_url || 'http://agent:9090', agent_token: '', location: node?.location || '',
      roles: (node?.roles as NodeRole[]) || ['web', 'game', 'database', 'general'], public_ip: String(node?.labels?.public_ip || ''), is_local: Boolean(node?.is_local), maintenance_mode: Boolean(node?.maintenance_mode),
    });
  }, [open, node]);

  const toggleRole = (role: NodeRole) => setForm((f) => ({ ...f, roles: f.roles.includes(role) ? f.roles.filter((r) => r !== role) : [...f.roles, role] }));

  const save = async () => {
    if (!form.name.trim() || !form.agent_url.trim()) { toast.error('Name and agent URL are required'); return; }
    if (!node && form.agent_token.length < 24) { toast.error('Agent token must be at least 24 characters'); return; }
    setSaving(true);
    try {
      const payload: NodePayload = { name: form.name.trim(), agent_url: form.agent_url.trim(), location: form.location.trim() || null, roles: form.roles, labels: form.public_ip.trim() ? { public_ip: form.public_ip.trim() } : {}, is_local: form.is_local };
      if (form.agent_token) payload.agent_token = form.agent_token;
      if (node) { payload.maintenance_mode = form.maintenance_mode; const res = await nodesApi.update(node.id, payload); toast.success('Node updated', { description: res.message }); }
      else { const res = await nodesApi.create(payload); toast(res.data.status === 'online' ? 'Node connected' : 'Node saved', { description: res.message, duration: 6000 }); }
      onSaved();
    } catch (error) { toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)); } finally { setSaving(false); }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg">
        <DialogHeader><DialogTitle>{node ? `Edit ${node.name}` : 'Add a node'}</DialogTitle><DialogDescription>The agent should only be reachable over your private network or a VPN. It authenticates every request with HMAC-SHA256 using the shared token.</DialogDescription></DialogHeader>
        <DialogBody className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Node name" htmlFor="node-name" required><Input id="node-name" placeholder="hetzner-fsn1" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
            <Field label="Location" htmlFor="node-location" hint="Optional. Shown in the dashboard, e.g. Falkenstein, DE."><Input id="node-location" placeholder="Falkenstein, DE" value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} /></Field>
            <Field label="Agent URL" htmlFor="node-url" required className="sm:col-span-2" hint="Private address of the agent, e.g. http://10.0.0.5:9090. For a local agent inside Docker Compose use http://agent:9090."><Input id="node-url" className="font-mono text-[12.5px]" placeholder="http://10.0.0.5:9090" value={form.agent_url} onChange={(e) => setForm({ ...form, agent_url: e.target.value })} /></Field>
            <Field label={node ? 'Replace agent token' : 'Agent token'} htmlFor="node-token" required={!node} className="sm:col-span-2" hint={node ? 'Leave blank to keep the existing token.' : 'Must match AGENT_TOKEN on the node (at least 24 characters).'}><PasswordInput id="node-token" placeholder={node ? '••••••••••••••••' : 'openssl rand -hex 32'} value={form.agent_token} onChange={(e) => setForm({ ...form, agent_token: e.target.value })} autoComplete="off" /></Field>
            <Field label="Public IP (optional)" htmlFor="node-public-ip" hint="Used as the DNS target for domains pointing at this node."><Input id="node-public-ip" className="font-mono text-[12.5px]" placeholder="203.0.113.10" value={form.public_ip} onChange={(e) => setForm({ ...form, public_ip: e.target.value })} /></Field>
            <div className="flex flex-col gap-1.5"><span className="text-[13px] font-medium">Flags</span><div className="grid gap-2"><label className="flex items-center gap-2.5 rounded-lg border border-border bg-surface/50 px-3 py-2 text-[13px]"><Checkbox checked={form.is_local} onCheckedChange={(v) => setForm({ ...form, is_local: Boolean(v) })} /> Runs on the panel host (local node)</label>{node ? <label className="flex items-center gap-2.5 rounded-lg border border-border bg-surface/50 px-3 py-2 text-[13px]"><Checkbox checked={form.maintenance_mode} onCheckedChange={(v) => setForm({ ...form, maintenance_mode: Boolean(v) })} /> Maintenance mode — block new deployments</label> : null}</div></div>
          </div>
          <div>
            <p className="mb-2 text-[13px] font-medium">Roles</p>
            <div className="grid gap-2 sm:grid-cols-2">{NODE_ROLES.map((role) => <label key={role.value} className={cn('flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 transition-colors', form.roles.includes(role.value) ? 'border-primary/35 bg-primary/[0.05]' : 'border-border bg-surface/40')}><Checkbox checked={form.roles.includes(role.value)} onCheckedChange={() => toggleRole(role.value)} /><span><span className="block text-[13px] font-medium">{role.label}</span><span className="mt-0.5 block text-[11.5px] leading-snug text-muted-foreground">{role.description}</span></span></label>)}</div>
          </div>
        </DialogBody>
        <DialogFooter><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button loading={saving} onClick={() => void save()}><Server /> {node ? 'Save changes' : 'Add node & test connection'}</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return Object.values(error.errors)[0]?.[0] || error.message;
  return getErrorMessage(error);
}
