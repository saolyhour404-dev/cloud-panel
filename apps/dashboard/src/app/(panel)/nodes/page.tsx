'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Activity, CheckCircle2, ClipboardPaste, Cpu, HardDrive, MemoryStick, MoreHorizontal, Plus, RefreshCw, Server, Settings2, Terminal, Trash2, Wrench } from 'lucide-react';
import { cn, formatDate, formatMb, formatPercent, getErrorMessage, NODE_ROLES, relativeTime } from '@cloud-panel/shared';
import type { Node, NodeRole } from '@cloud-panel/types';
import { ApiError, nodesApi, type NodeJoinTokenResponse, type NodePayload } from '@/lib/api';
import { PageHeader, EmptyState, ErrorState, CardsSkeleton, ConfirmDialog, CopyButton } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox, Field, Input, NativeSelect, PasswordInput, Switch, Textarea } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, Progress } from '@/components/ui/overlays';

export default function NodesPage() {
  const queryClient = useQueryClient();
  const [dialog, setDialog] = React.useState<{ open: boolean; node?: Node }>({ open: false });
  const [installOpen, setInstallOpen] = React.useState(false);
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
        actions={<><Button variant="secondary" onClick={() => void query.refetch()}><RefreshCw className={query.isFetching ? 'animate-spin' : ''} /> Refresh</Button><Button variant="secondary" onClick={() => setInstallOpen(true)}><Terminal /> One-Command Install</Button><Button onClick={() => setDialog({ open: true })}><Plus /> Add node</Button></>}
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
      <InstallNodeDialog open={installOpen} onOpenChange={setInstallOpen} />
      <ConfirmDialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)} title={`Remove ${deleteTarget?.name}?`} description="Removing a node only removes it from the panel. The agent keeps running on the VPS until you stop it. Nodes hosting projects, game servers or databases cannot be removed." confirmLabel="Remove node" loading={remove.isPending} onConfirm={() => deleteTarget && remove.mutate(deleteTarget)} />
    </div>
  );
}

function NodeDialog({ open, node, onOpenChange, onSaved }: { open: boolean; node?: Node; onOpenChange: (open: boolean) => void; onSaved: () => void }) {
  if (!open) return null;

  return <NodeDialogContent node={node} onOpenChange={onOpenChange} onSaved={onSaved} />;
}

function NodeDialogContent({ node, onOpenChange, onSaved }: { node?: Node; onOpenChange: (open: boolean) => void; onSaved: () => void }) {
  const [form, setForm] = React.useState(() => ({
    name: node?.name || '', agent_url: node?.agent_url || 'http://agent:9090', agent_token: '', location: node?.location || '',
    roles: (node?.roles as NodeRole[]) || ['web', 'game', 'database', 'general'], public_ip: String(node?.labels?.public_ip || ''), is_local: Boolean(node?.is_local), maintenance_mode: Boolean(node?.maintenance_mode),
  }));
  const [saving, setSaving] = React.useState(false);
  const [pasteOpen, setPasteOpen] = React.useState(false);
  const [pasteJson, setPasteJson] = React.useState('');

  const applyConnectionJson = () => {
    try {
      const parsed = JSON.parse(pasteJson) as Record<string, unknown>;
      const roles = Array.isArray(parsed.roles)
        ? parsed.roles.filter((r): r is NodeRole => ['web', 'game', 'database', 'general'].includes(String(r)))
        : undefined;
      setForm((f) => ({
        ...f,
        name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : f.name,
        agent_url: typeof parsed.agent_url === 'string' && parsed.agent_url.trim() ? parsed.agent_url.trim() : f.agent_url,
        agent_token: typeof parsed.agent_token === 'string' && parsed.agent_token.trim() ? parsed.agent_token.trim() : f.agent_token,
        public_ip: typeof parsed.public_ip === 'string' ? parsed.public_ip.trim() : f.public_ip,
        location: typeof parsed.location === 'string' ? parsed.location.trim() : f.location,
        roles: roles && roles.length > 0 ? roles : f.roles,
        is_local: false,
      }));
      setPasteOpen(false);
      setPasteJson('');
      toast.success('Connection details imported from install-node.sh output');
    } catch {
      toast.error('Invalid JSON — paste the JSON block printed at the end of install-node.sh');
    }
  };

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
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent size="lg">
        <DialogHeader><DialogTitle>{node ? `Edit ${node.name}` : 'Add a node'}</DialogTitle><DialogDescription>The agent should only be reachable over your private network or a VPN. It authenticates every request with HMAC-SHA256 using the shared token.</DialogDescription></DialogHeader>
        <DialogBody className="space-y-4">
          {!node ? (
            <div className="rounded-xl border border-border bg-surface-2/40 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs text-muted-foreground">Ran <code className="font-mono text-foreground">install-node.sh</code> manually on your VPS? Paste its JSON output to auto-fill every field.</span>
                <Button type="button" size="xs" variant="secondary" onClick={() => setPasteOpen((v) => !v)}><ClipboardPaste className="size-3.5" /> {pasteOpen ? 'Hide JSON box' : 'Quick Paste JSON'}</Button>
              </div>
              {pasteOpen ? (
                <div className="mt-3 space-y-2">
                  <Textarea rows={5} className="font-mono text-xs" placeholder='{"name":"vps-02","agent_url":"http://100.64.0.5:9090","agent_token":"...","public_ip":"203.0.113.10"}' value={pasteJson} onChange={(e) => setPasteJson(e.target.value)} />
                  <div className="flex justify-end"><Button type="button" size="xs" disabled={!pasteJson.trim()} onClick={applyConnectionJson}>Apply connection JSON</Button></div>
                </div>
              ) : null}
            </div>
          ) : null}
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

function InstallNodeDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [form, setForm] = React.useState({
    name: '',
    location: '',
    repo_url: '',
    panel_ip: '',
    roles: ['web', 'game', 'database', 'general'] as NodeRole[],
    tailscale: false,
    allow_public_agent: false,
    ttl_minutes: '30',
  });
  const [showAdvanced, setShowAdvanced] = React.useState(false);
  const [result, setResult] = React.useState<NodeJoinTokenResponse | null>(null);
  const [loading, setLoading] = React.useState(false);

  const toggleRole = (role: NodeRole) =>
    setForm((f) => ({ ...f, roles: f.roles.includes(role) ? f.roles.filter((r) => r !== role) : [...f.roles, role] }));

  const generate = async () => {
    setLoading(true);
    try {
      const origin = typeof window !== 'undefined' ? window.location.origin : undefined;
      const res = await nodesApi.createJoinToken({
        name: form.name.trim() || null,
        location: form.location.trim() || null,
        repo_url: form.repo_url.trim() || null,
        panel_ip: form.panel_ip.trim() || null,
        panel_url: origin,
        roles: form.roles.length > 0 ? form.roles : ['web', 'game', 'database', 'general'],
        tailscale: form.tailscale,
        allow_public_agent: form.allow_public_agent,
        ttl_minutes: Number(form.ttl_minutes) || 30,
      });
      setResult(res.data);
      toast.success('1-line VPS installer ready', { description: res.message });
    } catch (error) {
      toast.error(errorText(error));
    } finally {
      setLoading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) { setResult(null); setShowAdvanced(false); } onOpenChange(next); }}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Terminal className="size-4 text-primary" /> One-Command VPS Node Installer</DialogTitle>
          <DialogDescription>No Git repo, no Docker Hub, and no manual tokens required. Paste a single short command on any fresh Ubuntu/Debian VPS — it downloads the agent directly from this panel, generates a random 64-char token, and auto-connects the node.</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {!result ? (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label="Node name (optional)" htmlFor="inst-name" hint="Leave empty to use the VPS hostname automatically."><Input id="inst-name" placeholder="vps-sg-02" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
                <Field label="Location (optional)" htmlFor="inst-loc" hint="Shown in the dashboard, e.g. Singapore, SG."><Input id="inst-loc" placeholder="Singapore, SG" value={form.location} onChange={(e) => setForm({ ...form, location: e.target.value })} /></Field>
              </div>
              <div>
                <p className="mb-2 text-[13px] font-medium">Node roles</p>
                <div className="grid gap-2 sm:grid-cols-2">
                  {NODE_ROLES.map((role) => (
                    <label key={role.value} className={cn('flex cursor-pointer items-start gap-2.5 rounded-xl border p-2.5 transition-colors', form.roles.includes(role.value) ? 'border-primary/35 bg-primary/[0.05]' : 'border-border bg-surface/40')}>
                      <Checkbox checked={form.roles.includes(role.value)} onCheckedChange={() => toggleRole(role.value)} />
                      <span><span className="block text-xs font-medium">{role.label}</span><span className="block text-[11px] text-muted-foreground">{role.description}</span></span>
                    </label>
                  ))}
                </div>
              </div>
              <div className="grid gap-2.5 sm:grid-cols-2">
                <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3">
                  <span><span className="block text-xs font-medium">Install Tailscale VPN</span><span className="block text-[11px] text-muted-foreground">Recommended for private agent networking</span></span>
                  <Switch checked={form.tailscale} onCheckedChange={(v) => setForm({ ...form, tailscale: v })} />
                </label>
                <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3">
                  <span><span className="block text-xs font-medium">Open port 9090 in UFW</span><span className="block text-[11px] text-muted-foreground">Only if panel IP is dynamic (no VPN)</span></span>
                  <Switch checked={form.allow_public_agent} onCheckedChange={(v) => setForm({ ...form, allow_public_agent: v })} />
                </label>
              </div>
              <button type="button" onClick={() => setShowAdvanced((v) => !v)} className="flex items-center gap-1.5 text-xs font-medium text-primary transition-colors hover:text-primary/80">
                <Settings2 className="size-3.5" /> {showAdvanced ? 'Hide' : 'Show'} advanced options (Panel IP, custom Git repo, expiry)
              </button>
              {showAdvanced ? (
                <div className="grid gap-4 rounded-xl border border-border bg-surface-2/30 p-4 sm:grid-cols-2">
                  <Field label="Panel VPS IP (for UFW firewall)" htmlFor="inst-panel-ip" hint="Auto-detected from Panel URL/settings when empty."><Input id="inst-panel-ip" className="font-mono text-[12.5px]" placeholder="203.0.113.5" value={form.panel_ip} onChange={(e) => setForm({ ...form, panel_ip: e.target.value })} /></Field>
                  <Field label="Join link expiry (minutes)" htmlFor="inst-ttl"><Input id="inst-ttl" type="number" min={5} max={1440} value={form.ttl_minutes} onChange={(e) => setForm({ ...form, ttl_minutes: e.target.value })} /></Field>
                  <Field label="Custom Git Repo URL (optional)" htmlFor="inst-repo" className="sm:col-span-2" hint="Leave empty — the VPS automatically downloads the agent source directly from this Cloud Panel server.">
                    <Input id="inst-repo" className="font-mono text-[12.5px]" placeholder="Not needed (downloaded directly from panel)" value={form.repo_url} onChange={(e) => setForm({ ...form, repo_url: e.target.value })} />
                  </Field>
                </div>
              ) : null}
            </>
          ) : (
            <div className="space-y-4">
              <div className="flex items-start gap-3 rounded-xl border border-success/25 bg-success/[0.06] p-3.5 text-xs leading-relaxed">
                <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
                <div>
                  <p className="font-semibold text-foreground">Copy &amp; paste this 1 line on your new VPS</p>
                  <p className="mt-0.5 text-muted-foreground">No Git repo or flags needed. The script downloads the agent bundle from this panel, installs Docker + Traefik + UFW, generates a random 64-char token, prints all connection details &amp; JSON, and auto-connects the node. Expires {relativeTime(result.expires_at)}.</p>
                </div>
              </div>
              <div className="rounded-xl border border-border bg-[#07080d] p-4">
                <div className="mb-2 flex items-center justify-between">
                  <span className="text-[11px] font-medium uppercase tracking-wider text-slate-400">Run as root on your Ubuntu / Debian VPS</span>
                  <CopyButton value={result.command} label="Copy command" size="sm" className="h-7 text-slate-300 hover:bg-white/[0.08] hover:text-white" />
                </div>
                <pre className="whitespace-pre-wrap break-all font-mono text-[12.5px] leading-relaxed text-emerald-300">{result.command}</pre>
              </div>
              <div className="rounded-xl border border-border bg-surface-2/40 p-3.5 text-xs leading-relaxed text-muted-foreground">
                <p className="font-medium text-foreground">What happens automatically:</p>
                <ul className="mt-1 space-y-1">
                  <li>• Pulls the agent source directly from this Cloud Panel server (no Git repo or Docker Hub needed).</li>
                  <li>• Generates a random 64-character token, prints all connection details &amp; JSON, and saves <code className="font-mono text-foreground">/opt/cloud-panel-node/connection-info.json</code>.</li>
                  <li>• Auto-registers the node right onto this <span className="font-medium text-foreground">Nodes</span> page (refresh after ~1–2 minutes).</li>
                </ul>
              </div>
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          {!result ? (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button loading={loading} onClick={() => void generate()}><Terminal /> Generate 1-Line Command</Button>
            </>
          ) : (
            <>
              <Button variant="secondary" onClick={() => setResult(null)}>Generate another</Button>
              <Button onClick={() => onOpenChange(false)}>Done</Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return Object.values(error.errors)[0]?.[0] || error.message;
  return getErrorMessage(error);
}
