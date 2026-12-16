'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ArrowUpRight, Cloud, Cpu, KeyRound, Network, Plus, RefreshCw, Server, ShieldCheck, Terminal, Trash2, Wrench } from 'lucide-react';
import { cn, formatMb, formatPercent, getErrorMessage } from '@cloud-panel/shared';
import type { Node } from '@cloud-panel/types';
import { ApiError, infrastructureApi, nodesApi, settingsApi } from '@/lib/api';
import { PageHeader, EmptyState, ErrorState, CardsSkeleton, CopyButton, CodeBlock, ConfirmDialog } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, Input, NativeSelect, PasswordInput, Textarea } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/overlays';

type AnyRecord = Record<string, unknown>;

export default function InfrastructurePage() {
  const queryClient = useQueryClient();
  const [sshOpen, setSshOpen] = React.useState(false);
  const [providerOpen, setProviderOpen] = React.useState(false);
  const [sshForm, setSshForm] = React.useState({ name: '', node_id: '', username: 'root', port: '22', host: '' });
  const [providerForm, setProviderForm] = React.useState({ name: '', driver: 'hetzner', status: 'inactive', config: '{}', credentials: '{}' });
  const [generatedKey, setGeneratedKey] = React.useState<{ public_key: string; name: string } | null>(null);
  const [deleteSsh, setDeleteSsh] = React.useState<AnyRecord | null>(null);
  const [deleteProvider, setDeleteProvider] = React.useState<AnyRecord | null>(null);

  const nodesQuery = useQuery({ queryKey: ['nodes'], queryFn: nodesApi.list });
  const sshQuery = useQuery({ queryKey: ['ssh-keys'], queryFn: infrastructureApi.sshKeys });
  const providersQuery = useQuery({ queryKey: ['providers'], queryFn: infrastructureApi.providers });
  const settingsQuery = useQuery({ queryKey: ['settings'], queryFn: settingsApi.get });
  const nodes = nodesQuery.data ?? [];
  const sshKeys = sshQuery.data ?? [];
  const providers = providersQuery.data ?? [];
  const panelUrl = String((settingsQuery.data?.settings as unknown as Record<string, unknown>)?.panel_url || (typeof window !== 'undefined' ? window.location.origin : 'https://panel.example.com'));

  const addSsh = useMutation({
    mutationFn: () => infrastructureApi.createSshKey({ name: sshForm.name.trim(), node_id: sshForm.node_id || null, username: sshForm.username, port: Number(sshForm.port) || 22, host: sshForm.host.trim() || null }),
    onSuccess: (key) => { setGeneratedKey({ public_key: String(key.public_key || ''), name: String(key.name || '') }); setSshOpen(false); void queryClient.invalidateQueries({ queryKey: ['ssh-keys'] }); toast.success('SSH key generated', { description: 'Add the public key to the node before using it.' }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const removeSsh = useMutation({ mutationFn: (key: AnyRecord) => infrastructureApi.deleteSshKey(String(key.id)), onSuccess: () => { toast.success('SSH key deleted'); setDeleteSsh(null); void queryClient.invalidateQueries({ queryKey: ['ssh-keys'] }); }, onError: (e) => toast.error(errorText(e)) });
  const addProvider = useMutation({
    mutationFn: () => {
      let config: AnyRecord = {}; let credentials: AnyRecord = {};
      try { config = JSON.parse(providerForm.config || '{}'); } catch { throw new ApiError('Provider config must be valid JSON', 422); }
      try { credentials = JSON.parse(providerForm.credentials || '{}'); } catch { throw new ApiError('Provider credentials must be valid JSON', 422); }
      return infrastructureApi.createProvider({ name: providerForm.name.trim(), driver: providerForm.driver, status: providerForm.status, config, credentials });
    },
    onSuccess: () => { toast.success('Infrastructure provider saved', { description: 'Credentials are encrypted at rest.' }); setProviderOpen(false); void queryClient.invalidateQueries({ queryKey: ['providers'] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const removeProvider = useMutation({ mutationFn: (p: AnyRecord) => infrastructureApi.deleteProvider(String(p.id)), onSuccess: () => { toast.success('Provider removed'); setDeleteProvider(null); void queryClient.invalidateQueries({ queryKey: ['providers'] }); }, onError: (e) => toast.error(errorText(e)) });

  const healthy = nodes.filter((n) => n.status === 'online' && !n.maintenance_mode).length;
  const totalCpu = nodes.reduce((s, n) => s + (n.cpu_cores || 0), 0);
  const totalMem = nodes.reduce((s, n) => s + (n.memory_total_mb || 0), 0);
  const installCommand = `curl -fsSL ${panelUrl.replace(/\/$/, '')}/join/<token-from-nodes-page> | sudo bash`;

  return (
    <div className="space-y-5">
      <PageHeader title="Infrastructure" description="Fleet health, SSH keys, infrastructure provider credentials and the agent installation runbook for your VPS nodes. The panel never opens a direct Docker connection." actions={<Button variant="secondary" onClick={() => { void nodesQuery.refetch(); void sshQuery.refetch(); void providersQuery.refetch(); }}><RefreshCw className={cn(nodesQuery.isFetching && 'animate-spin')} /> Refresh</Button>} />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <Card className="card-hover"><CardContent className="p-5 pt-5"><div className="flex items-center justify-between"><div><p className="text-[12.5px] text-muted-foreground">Fleet nodes</p><p className="mt-1.5 text-2xl font-semibold">{healthy}<span className="text-base font-medium text-muted-foreground"> / {nodes.length} healthy</span></p></div><span className="flex size-10 items-center justify-center rounded-xl border border-success/20 bg-success/10 text-success"><Server className="size-5" /></span></div><p className="mt-3 text-xs text-muted-foreground">Online and not in maintenance mode</p></CardContent></Card>
        <Card className="card-hover"><CardContent className="p-5 pt-5"><div className="flex items-center justify-between"><div><p className="text-[12.5px] text-muted-foreground">Aggregate vCPU</p><p className="mt-1.5 text-2xl font-semibold">{totalCpu || '—'}</p></div><span className="flex size-10 items-center justify-center rounded-xl border border-primary/20 bg-primary/10 text-primary"><Cpu className="size-5" /></span></div><p className="mt-3 text-xs text-muted-foreground">Across all connected nodes</p></CardContent></Card>
        <Card className="card-hover"><CardContent className="p-5 pt-5"><div className="flex items-center justify-between"><div><p className="text-[12.5px] text-muted-foreground">Aggregate memory</p><p className="mt-1.5 text-2xl font-semibold">{totalMem ? formatMb(totalMem) : '—'}</p></div><span className="flex size-10 items-center justify-center rounded-xl border border-accent/20 bg-accent/10 text-accent"><Network className="size-5" /></span></div><p className="mt-3 text-xs text-muted-foreground">Usable RAM reported by agents</p></CardContent></Card>
        <Card className="card-hover"><CardContent className="p-5 pt-5"><div className="flex items-center justify-between"><div><p className="text-[12.5px] text-muted-foreground">SSH keys &amp; providers</p><p className="mt-1.5 text-2xl font-semibold">{sshKeys.length}<span className="text-base font-medium text-muted-foreground"> / {providers.length}</span></p></div><span className="flex size-10 items-center justify-center rounded-xl border border-warning/20 bg-warning/10 text-warning"><KeyRound className="size-5" /></span></div><p className="mt-3 text-xs text-muted-foreground">Encrypted credentials stored in the panel</p></CardContent></Card>
      </div>

      <div className="grid gap-4 xl:grid-cols-[1.2fr_1fr]">
        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0"><div><CardTitle>Fleet overview</CardTitle><CardDescription>Resource headroom per node from the latest heartbeat</CardDescription></div><Button variant="ghost" size="sm" asChild><Link href="/nodes">Manage nodes <ArrowUpRight /></Link></Button></CardHeader>
          <CardContent className="space-y-2 pt-1">
            {nodesQuery.isLoading ? <div className="h-32 animate-pulse rounded-xl bg-muted/60" /> : nodes.length === 0 ? <EmptyState icon={Server} title="No nodes yet" description="Install the agent on a VPS and add the node to start building your private cloud." className="border-0 py-8" action={<Button size="sm" asChild><Link href="/nodes"><Plus /> Add node</Link></Button>} /> : nodes.map((node: Node) => {
              const m = node.metrics; const mem = m && m.memory_total_mb > 0 ? (m.memory_used_mb / m.memory_total_mb) * 100 : 0; const disk = m && m.disk_total_gb > 0 ? (m.disk_used_gb / m.disk_total_gb) * 100 : 0;
              return (
                <div key={node.id} className="flex flex-col gap-3 rounded-xl border border-border bg-surface/50 p-3.5 sm:flex-row sm:items-center">
                  <div className="flex min-w-0 flex-1 items-center gap-3"><span className={cn('flex size-9 shrink-0 items-center justify-center rounded-xl border', node.status === 'online' ? 'border-success/20 bg-success/10 text-success' : 'border-danger/20 bg-danger/10 text-danger')}><Server className="size-4" /></span><div className="min-w-0"><Link href={`/nodes/${node.id}`} className="block truncate text-[13px] font-medium hover:text-primary">{node.name}</Link><p className="truncate text-[11.5px] text-muted-foreground">{(node.roles ?? []).join(' · ')} · {node.location || 'no location'}</p></div></div>
                  <div className="flex shrink-0 flex-wrap items-center gap-3 text-[11.5px] text-muted-foreground"><span><span className="text-foreground">{formatPercent(m?.cpu_percent ?? 0, 0)}</span> CPU</span><span><span className="text-foreground">{mem.toFixed(0)}%</span> RAM</span><span><span className="text-foreground">{disk.toFixed(0)}%</span> disk</span><StatusBadge label={node.maintenance_mode ? 'Maintenance' : node.status} tone={node.maintenance_mode ? 'warning' : node.status === 'online' ? 'success' : 'danger'} /></div>
                </div>
              );
            })}
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2"><Terminal className="size-4 text-primary" /> Install a node agent</CardTitle><CardDescription>Ubuntu LTS with Docker Engine and Docker Compose. The agent needs the Docker socket and host metrics, so it runs only on your private network.</CardDescription></CardHeader>
          <CardContent className="space-y-3">
            <ol className="space-y-1.5 text-[12.5px] leading-relaxed text-muted-foreground">
              <li><span className="font-medium text-foreground">1.</span> Run the one-command installer below on a fresh Ubuntu/Debian VPS — it installs Docker Engine, Traefik, UFW firewall, and builds the agent with a randomly generated 64-char token.</li>
              <li><span className="font-medium text-foreground">2.</span> For automatic registration directly into Cloud Panel, open <Link href="/nodes" className="font-medium text-primary underline underline-offset-2">Nodes → One-Command Install</Link> to generate a single-use join command.</li>
              <li><span className="font-medium text-foreground">3.</span> When setup completes, every connection detail (Agent URL, random token, Public IP, and copy-pasteable JSON) is printed and saved to <code className="font-mono">/opt/cloud-panel-node/connection-info.json</code>.</li>
            </ol>
            <div className="rounded-xl border border-border bg-[#07080d] p-4"><div className="mb-2 flex items-center justify-between"><span className="text-[11px] font-medium uppercase tracking-wider text-slate-500">On the VPS</span><CopyButton value={installCommand.replace(/\\\n\s*/g, ' ')} label="Copy" size="sm" className="h-7 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100" /></div><pre className="whitespace-pre-wrap break-all font-mono text-[11.5px] leading-relaxed text-slate-300">{installCommand}</pre></div>
            <p className="text-[11.5px] leading-relaxed text-muted-foreground">The installer script lives in <code className="font-mono">install-node.sh</code> and is served automatically at <code className="font-mono">/install-node.sh</code>. See <code className="font-mono">docs/vps-preparation.md</code> for firewall and VPN recommendations.</p>
          </CardContent>
        </Card>
      </div>

      <Tabs defaultValue="ssh">
        <TabsList><TabsTrigger value="ssh"><KeyRound /> SSH keys</TabsTrigger><TabsTrigger value="providers"><Cloud /> Infrastructure providers</TabsTrigger><TabsTrigger value="architecture"><ShieldCheck /> Architecture &amp; trust boundaries</TabsTrigger></TabsList>

        <TabsContent value="ssh" className="space-y-4">
          {generatedKey ? (
            <Card className="border-success/25 bg-success/[0.03]"><CardHeader className="flex-row items-center justify-between space-y-0"><div><CardTitle className="text-success">Public key for {generatedKey.name}</CardTitle><CardDescription>The private key is encrypted in the panel and never shown again. Add this public key to <code className="font-mono">~/.ssh/authorized_keys</code> on the node.</CardDescription></div><CopyButton value={generatedKey.public_key} label="Copy public key" variant="secondary" /></CardHeader><CardContent><CodeBlock className="whitespace-pre-wrap break-all">{generatedKey.public_key}</CodeBlock></CardContent></Card>
          ) : null}
          <Card className="overflow-hidden">
            <CardHeader className="flex-row items-center justify-between space-y-0"><div><CardTitle>Node SSH keys</CardTitle><CardDescription>RSA-3072 key pairs generated on the API server. Private keys are encrypted at rest and never returned to the browser. SSH key authentication is used for node maintenance and future automated provisioning.</CardDescription></div><Button size="sm" onClick={() => { setSshForm({ name: '', node_id: '', username: 'root', port: '22', host: '' }); setSshOpen(true); }}><Plus /> Generate key</Button></CardHeader>
            <CardContent className="space-y-2.5 pt-1">
              {sshKeys.length === 0 ? <EmptyState icon={KeyRound} title="No SSH keys stored" description="Generate a dedicated key pair for each VPS node. Remove keys when a node is decommissioned." className="border-0 py-8" action={<Button size="sm" onClick={() => setSshOpen(true)}><Plus /> Generate SSH key</Button>} /> : sshKeys.map((key) => (
                <div key={String(key.id)} className="flex flex-col gap-2 rounded-xl border border-border bg-surface/50 p-4 sm:flex-row sm:items-center sm:justify-between"><div className="min-w-0"><div className="flex flex-wrap items-center gap-2"><p className="text-[13px] font-medium">{String(key.name)}</p><Badge variant="secondary">{String(key.username)}@{String(key.host || (key.node as AnyRecord | null)?.name || 'any host')}:{String(key.port)}</Badge>{key.node ? <Badge variant="purple">Node: {String((key.node as AnyRecord).name)}</Badge> : null}</div><p className="mt-1 break-all font-mono text-[11px] text-muted-foreground">{String(key.public_key_fingerprint || 'No fingerprint')}</p></div><Button variant="ghost" size="sm" className="text-muted-foreground hover:text-danger" onClick={() => setDeleteSsh(key)}><Trash2 /> Delete</Button></div>
              ))}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="providers" className="space-y-4">
          <Card className="overflow-hidden">
            <CardHeader className="flex-row items-center justify-between space-y-0"><div><CardTitle>Infrastructure providers</CardTitle><CardDescription>Store API credentials and defaults for the provider that hosts your VPS nodes. Drivers are extension points: credentials are encrypted at rest and never returned by the API. Node installation always goes through the agent.</CardDescription></div><Button size="sm" onClick={() => { setProviderForm({ name: '', driver: 'hetzner', status: 'inactive', config: '{}', credentials: '{}' }); setProviderOpen(true); }}><Plus /> Add provider</Button></CardHeader>
            <CardContent className="space-y-2.5 pt-1">
              {providers.length === 0 ? <EmptyState icon={Cloud} title="No infrastructure providers yet" description="Add the provider account that hosts your VPS nodes (Hetzner, DigitalOcean, Vultr, Linode or generic SSH). This keeps billing/driver credentials separate from runtime nodes." className="border-0 py-8" /> : providers.map((p) => (
                <div key={String(p.id)} className="flex flex-col gap-2 rounded-xl border border-border bg-surface/50 p-4 sm:flex-row sm:items-center sm:justify-between"><div className="min-w-0"><div className="flex flex-wrap items-center gap-2"><p className="text-[13px] font-medium">{String(p.name)}</p><Badge variant="secondary" className="capitalize">{String(p.driver).replace('_', ' ')}</Badge><StatusBadge label={String(p.status)} tone={p.status === 'active' ? 'success' : 'neutral'} /><Badge variant="outline">{String(p.nodes_count ?? 0)} node(s)</Badge></div><p className="mt-1 text-[11.5px] text-muted-foreground">Credentials encrypted · driver record only, no provisioning call is made automatically</p></div><div className="flex gap-1.5"><Button variant="ghost" size="sm" onClick={async () => { try { const next = p.status === 'active' ? 'inactive' : 'active'; await infrastructureApi.updateProvider(String(p.id), { status: next }); toast.success(`Provider ${next === 'active' ? 'activated' : 'deactivated'}`); void queryClient.invalidateQueries({ queryKey: ['providers'] }); } catch (e) { toast.error(errorText(e)); } }}>{p.status === 'active' ? 'Deactivate' : 'Activate'}</Button><Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-danger" onClick={() => setDeleteProvider(p)}><Trash2 /></Button></div></div>
              ))}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="architecture">
          <div className="grid gap-4 lg:grid-cols-3">
            {[
              { icon: Cloud, title: 'Dashboard (Next.js)', text: 'Browser UI only. Talks exclusively to the Laravel API through same-origin /backend rewrites using an HttpOnly session cookie and CSRF token. No infrastructure credentials or Docker access ever reach the browser.' },
              { icon: ShieldCheck, title: 'Control plane (Laravel API)', text: 'Owns the database, encrypted secrets, auth, deployment orchestration, domains, billing-free private access, audit logs and queues. Every agent call is signed with HMAC-SHA256 using a per-node token.' },
              { icon: Server, title: 'Agent + Docker on each node', text: 'A small Node.js agent on each VPS holds the Docker socket, builds isolated images, runs containers with restricted capabilities, and exposes signed endpoints for logs, stats, files, backups and terminal streams.' },
              { icon: EndpointIcon, title: 'Traefik edge router', text: 'The only public entry point for web traffic. It discovers containers through Docker labels generated by the panel, terminates TLS with Let\'s Encrypt (HTTP-01 or Cloudflare DNS-01) and never routes database ports unless explicitly published.' },
              { icon: Terminal, title: 'WebSocket gateway', text: 'A separate Laravel process validates single-use terminal tickets, then proxies JSON frames between the browser and the signed agent WebSocket. Idle and maximum session timers are enforced server-side.' },
              { icon: Network, title: 'Private workload network', text: 'Applications, databases and game servers share the cloud-panel Docker network. Databases are reachable by container name without publishing host ports; linked projects receive generated DB_* or REDIS_* variables.' },
            ].map((item) => (
              <Card key={item.title}><CardHeader><CardTitle className="flex items-center gap-2"><item.icon className="size-4 text-primary" /> {item.title}</CardTitle></CardHeader><CardContent><p className="text-[13px] leading-relaxed text-muted-foreground">{item.text}</p></CardContent></Card>
            ))}
          </div>
        </TabsContent>
      </Tabs>

      <Dialog open={sshOpen} onOpenChange={setSshOpen}>
        <DialogContent size="md">
          <DialogHeader><DialogTitle>Generate an SSH key pair</DialogTitle><DialogDescription>A new RSA-3072 key pair is generated on the API server. The private key is encrypted and never returned to the browser.</DialogDescription></DialogHeader>
          <DialogBody className="grid gap-4 sm:grid-cols-2">
            <Field label="Key name" htmlFor="ssh-name" required className="sm:col-span-2"><Input id="ssh-name" placeholder="hetzner-fsn1-root" value={sshForm.name} onChange={(e) => setSshForm({ ...sshForm, name: e.target.value })} /></Field>
            <Field label="Attach to node" htmlFor="ssh-node"><NativeSelect id="ssh-node" value={sshForm.node_id} onChange={(e) => setSshForm({ ...sshForm, node_id: e.target.value })}><option value="">No specific node</option>{nodes.map((n) => <option key={n.id} value={n.id}>{n.name}</option>)}</NativeSelect></Field>
            <Field label="Host (optional)" htmlFor="ssh-host"><Input id="ssh-host" placeholder="203.0.113.10" value={sshForm.host} onChange={(e) => setSshForm({ ...sshForm, host: e.target.value })} /></Field>
            <Field label="SSH username" htmlFor="ssh-user"><Input id="ssh-user" value={sshForm.username} onChange={(e) => setSshForm({ ...sshForm, username: e.target.value })} /></Field>
            <Field label="Port" htmlFor="ssh-port"><Input id="ssh-port" type="number" value={sshForm.port} onChange={(e) => setSshForm({ ...sshForm, port: e.target.value })} /></Field>
          </DialogBody>
          <DialogFooter><Button variant="ghost" onClick={() => setSshOpen(false)}>Cancel</Button><Button loading={addSsh.isPending} disabled={!sshForm.name.trim()} onClick={() => addSsh.mutate()}><KeyRound /> Generate key pair</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={providerOpen} onOpenChange={setProviderOpen}>
        <DialogContent size="md">
          <DialogHeader><DialogTitle>Add infrastructure provider</DialogTitle><DialogDescription>Credentials are encrypted with the panel key. They are never included in API responses or logs.</DialogDescription></DialogHeader>
          <DialogBody className="grid gap-4 sm:grid-cols-2">
            <Field label="Display name" htmlFor="prov-name" required><Input id="prov-name" placeholder="Hetzner Cloud — personal" value={providerForm.name} onChange={(e) => setProviderForm({ ...providerForm, name: e.target.value })} /></Field>
            <Field label="Driver" htmlFor="prov-driver"><NativeSelect id="prov-driver" value={providerForm.driver} onChange={(e) => setProviderForm({ ...providerForm, driver: e.target.value })}><option value="hetzner">Hetzner Cloud</option><option value="digitalocean">DigitalOcean</option><option value="vultr">Vultr</option><option value="linode">Linode / Akamai</option><option value="generic_ssh">Generic SSH</option></NativeSelect></Field>
            <Field label="Default configuration (JSON)" htmlFor="prov-config" className="sm:col-span-2" hint='Optional defaults such as {"location":"fsn1","image":"ubuntu-24.04"}.'><Textarea id="prov-config" className="font-mono text-[12px]" rows={3} value={providerForm.config} onChange={(e) => setProviderForm({ ...providerForm, config: e.target.value })} /></Field>
            <Field label="Credentials (JSON)" htmlFor="prov-creds" className="sm:col-span-2" hint='For Hetzner: {"api_token":"..."} — encrypted at rest, never returned.'><Textarea id="prov-creds" className="font-mono text-[12px]" rows={3} placeholder='{"api_token":"..."}' value={providerForm.credentials} onChange={(e) => setProviderForm({ ...providerForm, credentials: e.target.value })} /></Field>
          </DialogBody>
          <DialogFooter><Button variant="ghost" onClick={() => setProviderOpen(false)}>Cancel</Button><Button loading={addProvider.isPending} disabled={!providerForm.name.trim()} onClick={() => addProvider.mutate()}><Cloud /> Save provider</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog open={Boolean(deleteSsh)} onOpenChange={(open) => !open && setDeleteSsh(null)} title={`Delete SSH key ${String(deleteSsh?.name || '')}?`} description="The encrypted private key is removed from the panel. The public key remains on any server where you installed it, so remove it there too." confirmLabel="Delete key" loading={removeSsh.isPending} onConfirm={() => deleteSsh && removeSsh.mutate(deleteSsh)} />
      <ConfirmDialog open={Boolean(deleteProvider)} onOpenChange={(open) => !open && setDeleteProvider(null)} title={`Remove provider ${String(deleteProvider?.name || '')}?`} description="Stored credentials are permanently deleted. Nodes linked to this provider must be reassigned first." confirmLabel="Remove provider" loading={removeProvider.isPending} onConfirm={() => deleteProvider && removeProvider.mutate(deleteProvider)} />
    </div>
  );
}

function EndpointIcon({ className }: { className?: string }) {
  return <Network className={className} />;
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return Object.values(error.errors)[0]?.[0] || error.message;
  return getErrorMessage(error);
}
