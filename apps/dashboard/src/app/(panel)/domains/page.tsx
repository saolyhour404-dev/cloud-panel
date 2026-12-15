'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  CheckCircle2, ChevronRight, Cloud, CloudCog, Copy, ExternalLink, Globe2, Info, Lock, MoreHorizontal, Plus, RefreshCw, Search,
  ShieldAlert, ShieldCheck, Trash2, Wand2,
} from 'lucide-react';
import { cn, formatDate, getErrorMessage, relativeTime } from '@cloud-panel/shared';
import type { CloudflareAccount, CloudflareZone, Domain, Project } from '@cloud-panel/types';
import { ApiError, cloudflareApi, domainsApi, projectsApi } from '@/lib/api';
import { useAuth } from '@/components/providers';
import { PageHeader, EmptyState, ErrorState, TableSkeleton, ConfirmDialog, CopyButton } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, Input, NativeSelect, PasswordInput, Switch, Textarea } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, Table, TBody, TD, TH, THead, TR, Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/overlays';

type DomainWithExtra = Domain & { dns_target_resolved?: string | null; is_internal?: boolean; propagation?: { txt_name: string; txt_value: string; txt_verified: boolean; txt_found: string[]; expected: string | null; observed: string[]; routing_ok: boolean; wildcard: boolean }; dns_instructions?: string[] };

function certBadge(domain: DomainWithExtra) {
  if (!domain.ssl_enabled) return <StatusBadge label="HTTP only" tone="neutral" />;
  const cert = domain.certificate;
  if (!cert) return <StatusBadge label={domain.verified_at ? 'SSL pending' : 'Awaiting verification'} tone={domain.verified_at ? 'warning' : 'neutral'} />;
  const tone = cert.status === 'active' ? 'success' : cert.status === 'internal' ? 'info' : cert.status === 'expired' ? 'danger' : cert.status === 'expiring' ? 'warning' : 'warning';
  const label = cert.status === 'active' ? 'SSL active' : cert.status === 'internal' ? 'Internal HTTP' : cert.status === 'expired' ? 'SSL expired' : cert.status === 'expiring' ? 'Renewing soon' : cert.status === 'error' ? 'SSL error' : 'SSL pending';
  return <StatusBadge label={label} tone={tone} pulse={cert.status === 'pending'} />;
}

export default function DomainsPage() {
  const queryClient = useQueryClient();
  const { settings } = useAuth();
  const [tab, setTab] = React.useState('domains');
  const [search, setSearch] = React.useState('');
  const [addOpen, setAddOpen] = React.useState(false);
  const [instructionsDomain, setInstructionsDomain] = React.useState<DomainWithExtra | null>(null);
  const [deleteDomain, setDeleteDomain] = React.useState<DomainWithExtra | null>(null);

  const domainsQuery = useQuery({ queryKey: ['domains'], queryFn: () => domainsApi.list() });
  const projectsQuery = useQuery({ queryKey: ['projects-all'], queryFn: () => projectsApi.list({ per_page: 50 }) });
  const accountsQuery = useQuery({ queryKey: ['cloudflare-accounts'], queryFn: cloudflareApi.accounts });
  const domains = (domainsQuery.data ?? []) as DomainWithExtra[];
  const projects = projectsQuery.data?.data ?? [];
  const accounts = accountsQuery.data ?? [];
  const filtered = domains.filter((d) => d.host.includes(search.toLowerCase()) || (d.project?.name || '').toLowerCase().includes(search.toLowerCase()));

  const refresh = () => { void queryClient.invalidateQueries({ queryKey: ['domains'] }); void queryClient.invalidateQueries({ queryKey: ['overview'] }); };

  const verifyMutation = useMutation({
    mutationFn: (domain: DomainWithExtra) => domainsApi.verify(domain.id),
    onSuccess: (res) => { toast.success(res.message || 'Domain verified'); setInstructionsDomain(null); refresh(); },
    onError: (error) => toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)),
  });
  const sslMutation = useMutation({
    mutationFn: (domain: DomainWithExtra) => domainsApi.checkSsl(domain.id),
    onSuccess: (res) => { toast(res.message, { duration: 6000 }); refresh(); },
    onError: (error) => toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)),
  });
  const deleteMutation = useMutation({
    mutationFn: (domain: DomainWithExtra) => domainsApi.remove(domain.id),
    onSuccess: () => { toast.success('Domain removed'); setDeleteDomain(null); refresh(); },
    onError: (error) => toast.error(getErrorMessage(error)),
  });

  return (
    <div className="space-y-5">
      <PageHeader
        title="Domains & DNS"
        description="Route domains to your projects through Traefik, verify ownership, manage Cloudflare DNS with scoped tokens and track real certificate status."
        actions={<Button onClick={() => setAddOpen(true)}><Plus /> Add domain</Button>}
      />

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList>
            <TabsTrigger value="domains"><Globe2 /> Domains <span className="ml-1 rounded-full bg-surface-2 px-1.5 text-[10px] text-muted-foreground">{domains.length}</span></TabsTrigger>
            <TabsTrigger value="dns"><Cloud className="size-3.5" /> Cloudflare DNS</TabsTrigger>
          </TabsList>
        </Tabs>
        <div className="flex items-center gap-2">
          {tab === 'domains' ? <Input icon={<Search />} placeholder="Search domains…" value={search} onChange={(e) => setSearch(e.target.value)} className="h-9 w-full sm:w-64" /> : null}
          <Button variant="secondary" size="icon" onClick={() => { refresh(); void accountsQuery.refetch(); }} aria-label="Refresh"><RefreshCw className={cn(domainsQuery.isFetching && 'animate-spin')} /></Button>
        </div>
      </div>

      {tab === 'domains' ? (
        <Card className="overflow-hidden">
          {domainsQuery.isLoading ? <TableSkeleton rows={5} cols={6} /> : domainsQuery.error ? <div className="p-5"><ErrorState error={domainsQuery.error} onRetry={() => void domainsQuery.refetch()} /></div> : filtered.length === 0 ? (
            <div className="p-5"><EmptyState icon={Globe2} title={domains.length === 0 ? 'No domains configured' : 'No domains match your search'} description={domains.length === 0 ? 'Add a custom domain or subdomain, point it at your server, verify ownership and let Traefik issue a Let\'s Encrypt certificate automatically.' : 'Try a different hostname or project name.'} action={domains.length === 0 ? <Button onClick={() => setAddOpen(true)}><Plus /> Add your first domain</Button> : null} /></div>
          ) : (
            <Table>
              <THead><TR className="hover:bg-transparent"><TH className="pl-5">Domain</TH><TH>Project &amp; route</TH><TH>DNS</TH><TH>Verification</TH><TH>Certificate</TH><TH className="pr-5 text-right">Actions</TH></TR></THead>
              <TBody>
                {filtered.map((domain) => (
                  <TR key={domain.id}>
                    <TD className="pl-5">
                      <div className="flex items-center gap-2.5">
                        <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg border', domain.verified_at ? 'border-success/20 bg-success/10 text-success' : 'border-border bg-surface-2 text-muted-foreground')}><Globe2 className="size-4" /></span>
                        <div><p className="font-mono text-[13px] font-medium">{domain.host}</p><p className="text-[11px] text-muted-foreground">:{domain.target_port} · {domain.type}{domain.path_prefix ? ` · ${domain.path_prefix}` : ''}</p></div>
                      </div>
                    </TD>
                    <TD><Link href={`/projects/${domain.project_id}`} className="text-[13px] font-medium hover:text-primary">{domain.project?.name || 'Unknown project'}</Link><p className="text-[11px] text-muted-foreground">{domain.websocket ? 'WebSocket enabled' : 'HTTP only'}{domain.redirect_to ? ` · redirects → ${domain.redirect_to}` : ''}</p></TD>
                    <TD><Badge variant={domain.dns_mode === 'cloudflare' ? 'info' : 'secondary'}>{domain.dns_mode === 'cloudflare' ? <><Cloud /> Cloudflare</> : domain.is_internal ? 'Internal' : 'Manual'}</Badge></TD>
                    <TD>{domain.verified_at ? <StatusBadge label="Verified" tone="success" /> : <StatusBadge label={domain.status === 'error' ? 'Action needed' : 'Pending'} tone={domain.status === 'error' ? 'danger' : 'warning'} />}{domain.error_message ? <p className="mt-1 max-w-[220px] truncate text-[11px] text-danger" title={domain.error_message}>{domain.error_message}</p> : null}</TD>
                    <TD>
                      {certBadge(domain)}
                      {domain.certificate?.expires_at ? <p className="mt-1 text-[11px] text-muted-foreground">{domain.certificate.issuer ? `${domain.certificate.issuer} · ` : ''}expires {formatDate(domain.certificate.expires_at, false)}</p> : domain.is_internal ? <p className="mt-1 text-[11px] text-muted-foreground">Development host · no ACME</p> : null}
                    </TD>
                    <TD className="pr-5 text-right">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={`Actions for ${domain.host}`}><MoreHorizontal /></Button></DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-[230px]">
                          <DropdownMenuLabel>{domain.host}</DropdownMenuLabel>
                          {!domain.verified_at ? <DropdownMenuItem disabled={verifyMutation.isPending} onSelect={() => setInstructionsDomain(domain)}><Info /> DNS setup &amp; verify</DropdownMenuItem> : <DropdownMenuItem disabled={verifyMutation.isPending} onSelect={() => verifyMutation.mutate(domain)}><CheckCircle2 /> Re-verify domain</DropdownMenuItem>}
                          <DropdownMenuItem onSelect={() => setInstructionsDomain(domain)}><Wand2 /> DNS instructions</DropdownMenuItem>
                          <DropdownMenuItem disabled={sslMutation.isPending || !domain.ssl_enabled} onSelect={() => sslMutation.mutate(domain)}><ShieldCheck /> Check certificate status</DropdownMenuItem>
                          {domain.verified_at ? <DropdownMenuItem asChild><a href={`${domain.ssl_enabled && !domain.is_internal ? 'https' : 'http'}://${domain.host.replace(/^\*\./, 'www.')}`} target="_blank" rel="noreferrer"><ExternalLink /> Open site</a></DropdownMenuItem> : null}
                          <DropdownMenuSeparator />
                          <DropdownMenuItem destructive onSelect={() => setDeleteDomain(domain)}><Trash2 /> Remove domain</DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          )}
        </Card>
      ) : (
        <CloudflarePanel accounts={accounts} loading={accountsQuery.isLoading} onChanged={() => { void queryClient.invalidateQueries({ queryKey: ['cloudflare-accounts'] }); refresh(); }} />
      )}

      <AddDomainDialog open={addOpen} onOpenChange={setAddOpen} projects={projects} accounts={accounts} defaultTarget={settings?.default_dns_target || ''} onCreated={(domain, message) => { refresh(); setAddOpen(false); toast.success('Domain added', { description: message }); if (!domain.verified_at) setInstructionsDomain(domain); }} />

      {/* Instructions / verify dialog */}
      <Dialog open={Boolean(instructionsDomain)} onOpenChange={(open) => !open && setInstructionsDomain(null)}>
        <DialogContent size="lg">
          <DialogHeader><DialogTitle className="flex items-center gap-2"><Globe2 className="size-4 text-primary" /> {instructionsDomain?.verified_at ? 'DNS & routing details' : 'Verify your domain'}</DialogTitle><DialogDescription>{instructionsDomain?.host} · {instructionsDomain?.dns_mode === 'cloudflare' ? 'Cloudflare API managed' : 'Manual DNS'}</DialogDescription></DialogHeader>
          <DialogBody className="space-y-4">
            {instructionsDomain?.error_message ? <div className="rounded-xl border border-danger/25 bg-danger/[0.06] px-4 py-3 text-[13px] leading-relaxed text-danger">{instructionsDomain.error_message}</div> : null}
            {instructionsDomain?.propagation ? (
              <div className="space-y-3">
                {instructionsDomain.dns_mode === 'manual' ? (
                  <div className="space-y-2">
                    <p className="text-[13px] font-medium">1. Create these DNS records at your provider</p>
                    <div className="overflow-hidden rounded-xl border border-border">
                      <div className="grid grid-cols-[80px_1fr_1fr] gap-2 bg-surface-2/70 px-3 py-2 text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground"><span>Type</span><span>Name</span><span>Value</span></div>
                      <div className="grid grid-cols-[80px_1fr_1fr] items-center gap-2 border-t border-border px-3 py-2.5 text-xs">
                        <Badge variant="secondary">{instructionsDomain.propagation.expected ? (instructionsDomain.propagation.expected.includes(':') ? 'AAAA' : /^\d+\.\d+\.\d+\.\d+$/.test(instructionsDomain.propagation.expected) ? 'A' : 'CNAME') : 'A'}</Badge>
                        <code className="break-all font-mono">{instructionsDomain.host}</code>
                        <div className="flex min-w-0 items-center gap-1"><code className="break-all font-mono">{instructionsDomain.propagation.expected || 'your server public IP'}</code><CopyButton value={instructionsDomain.propagation.expected || ''} /></div>
                      </div>
                      <div className="grid grid-cols-[80px_1fr_1fr] items-center gap-2 border-t border-border px-3 py-2.5 text-xs">
                        <Badge variant="secondary">TXT</Badge>
                        <code className="break-all font-mono">{instructionsDomain.propagation.txt_name}</code>
                        <div className="flex min-w-0 items-center gap-1"><code className="break-all font-mono">{instructionsDomain.propagation.txt_value}</code><CopyButton value={instructionsDomain.propagation.txt_value} /></div>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <StatusBadge label={instructionsDomain.propagation.txt_verified ? 'TXT record found' : 'TXT record not found yet'} tone={instructionsDomain.propagation.txt_verified ? 'success' : 'warning'} />
                      {!instructionsDomain.propagation.wildcard ? <StatusBadge label={instructionsDomain.propagation.routing_ok ? 'Host resolves to target' : `Host resolves to ${instructionsDomain.propagation.observed.join(', ') || 'nothing'}`} tone={instructionsDomain.propagation.routing_ok ? 'success' : 'warning'} /> : <Badge variant="secondary">Wildcard: verified by TXT challenge</Badge>}
                    </div>
                  </div>
                ) : (
                  <div className="rounded-xl border border-border bg-surface/50 p-4 text-[13px] leading-relaxed text-muted-foreground">
                    <p className="font-medium text-foreground">Cloudflare DNS is managed through the API</p>
                    <p className="mt-1">Routing {instructionsDomain.propagation.expected ? <>to <code className="font-mono text-foreground">{instructionsDomain.propagation.expected}</code></> : null} and TXT verification records are created automatically. {instructionsDomain.proxied ? 'The routing record is proxied through Cloudflare (orange cloud) — use SSL/TLS mode “Full (strict)” once the origin certificate is active.' : 'The record is DNS-only (grey cloud) so Let us Encrypt can reach this server directly.'}</p>
                  </div>
                )}
                <div>
                  <p className="mb-2 text-[13px] font-medium">2. What happens next</p>
                  <ol className="space-y-1.5 text-[12.5px] leading-relaxed text-muted-foreground">
                    {(instructionsDomain.dns_instructions ?? []).map((line, i) => <li key={i} className="flex gap-2"><span className="text-primary">{i + 1}.</span><span>{line}</span></li>)}
                  </ol>
                </div>
                <div className="flex flex-wrap gap-2">
                  <Button loading={verifyMutation.isPending} onClick={() => instructionsDomain && verifyMutation.mutate(instructionsDomain)}><CheckCircle2 /> {instructionsDomain.verified_at ? 'Re-verify now' : 'Verify & activate routing'}</Button>
                  {instructionsDomain.verified_at && instructionsDomain.ssl_enabled ? <Button variant="secondary" loading={sslMutation.isPending} onClick={() => instructionsDomain && sslMutation.mutate(instructionsDomain)}><ShieldCheck /> Check SSL status</Button> : null}
                  {instructionsDomain.verified_at ? <Button variant="ghost" onClick={() => { refresh(); void domainsApi.get(instructionsDomain.id).then((fresh) => setInstructionsDomain(fresh as DomainWithExtra)); }}><RefreshCw /> Refresh status</Button> : null}
                </div>
                {instructionsDomain.certificate ? (
                  <div className="rounded-xl border border-border bg-surface/50 p-3.5 text-xs leading-relaxed text-muted-foreground">
                    <p className="font-medium text-foreground">Certificate: {instructionsDomain.certificate.status}</p>
                    <p className="mt-1">Issuer: {instructionsDomain.certificate.issuer || 'not issued yet'} · {instructionsDomain.certificate.expires_at ? `expires ${formatDate(instructionsDomain.certificate.expires_at)} (${instructionsDomain.certificate.days_remaining ?? '—'} days)` : 'no expiry date yet'} · renewal {instructionsDomain.certificate.renewal_status}</p>
                    <p className="mt-1">Covered domains: {(instructionsDomain.certificate.domains ?? [instructionsDomain.host]).join(', ')}</p>
                  </div>
                ) : null}
              </div>
            ) : null}
          </DialogBody>
          <DialogFooter><Button variant="secondary" onClick={() => setInstructionsDomain(null)}>Close</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog open={Boolean(deleteDomain)} onOpenChange={(open) => !open && setDeleteDomain(null)} title={`Remove ${deleteDomain?.host}?`} description="Traefik routing is removed without downtime for other domains. Cloudflare routing and verification records created by the panel are deleted from the zone." confirmLabel="Remove domain" loading={deleteMutation.isPending} onConfirm={() => deleteDomain && deleteMutation.mutate(deleteDomain)} />
    </div>
  );
}

function AddDomainDialog({ open, onOpenChange, projects, accounts, defaultTarget, onCreated }: { open: boolean; onOpenChange: (open: boolean) => void; projects: Project[]; accounts: CloudflareAccount[]; defaultTarget: string; onCreated: (domain: DomainWithExtra, message: string) => void }) {
  const [form, setForm] = React.useState({ project_id: '', host: '', target_port: '', type: 'custom', dns_mode: 'manual', cloudflare_account_id: '', cloudflare_zone_id: '', dns_target: '', ssl_enabled: true, redirect_https: true, websocket: true, proxied: false, path_prefix: '', redirect_to: '', health_path: '' });
  const [zones, setZones] = React.useState<CloudflareZone[]>([]);
  const [zonesLoading, setZonesLoading] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const selectedProject = projects.find((p) => p.id === form.project_id);
  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => setForm((f) => ({ ...f, [key]: value }));

  React.useEffect(() => {
    if (!open) return;
    setForm({ project_id: '', host: '', target_port: '', type: 'custom', dns_mode: 'manual', cloudflare_account_id: '', cloudflare_zone_id: '', dns_target: defaultTarget, ssl_enabled: true, redirect_https: true, websocket: true, proxied: false, path_prefix: '', redirect_to: '', health_path: '' });
    setZones([]);
  }, [open, defaultTarget]);

  const projectChange = (id: string) => {
    const project = projects.find((p) => p.id === id);
    setForm((f) => ({ ...f, project_id: id, target_port: project ? String(project.port) : '', health_path: project?.health_path || '' }));
  };

  const accountChange = async (id: string) => {
    set('cloudflare_account_id', id); set('cloudflare_zone_id', ''); setZones([]);
    if (!id) return;
    setZonesLoading(true);
    try { setZones(await cloudflareApi.zones(id)); } catch (error) { toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)); } finally { setZonesLoading(false); }
  };

  const submit = async () => {
    if (!form.project_id || !form.host.trim()) { toast.error('Choose a project and enter a hostname'); return; }
    if (form.dns_mode === 'cloudflare' && (!form.cloudflare_account_id || !form.cloudflare_zone_id)) { toast.error('Select a Cloudflare account and zone'); return; }
    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        project_id: form.project_id, host: form.host.trim(), type: form.type, target_port: form.target_port ? Number(form.target_port) : selectedProject?.port,
        dns_mode: form.dns_mode, ssl_enabled: form.ssl_enabled, redirect_https: form.redirect_https, websocket: form.websocket, dns_target: form.dns_target.trim() || null,
        path_prefix: form.path_prefix.trim() || null, redirect_to: form.redirect_to.trim() || null, health_path: form.health_path.trim() || null,
      };
      if (form.dns_mode === 'cloudflare') { payload.cloudflare_account_id = form.cloudflare_account_id; payload.cloudflare_zone_id = form.cloudflare_zone_id; payload.proxied = form.proxied; }
      const res = await domainsApi.create(payload);
      onCreated(res.data as DomainWithExtra, res.message);
    } catch (error) {
      toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error));
    } finally { setSubmitting(false); }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg">
        <DialogHeader><DialogTitle>Add a domain</DialogTitle><DialogDescription>Point a custom domain or subdomain at a project. A TXT verification record proves ownership before traffic is routed.</DialogDescription></DialogHeader>
        <DialogBody className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Project" htmlFor="dom-project" required>
              <NativeSelect id="dom-project" value={form.project_id} onChange={(e) => projectChange(e.target.value)}>
                <option value="">Select a project…</option>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </NativeSelect>
            </Field>
            <Field label="Domain or subdomain" htmlFor="dom-host" required hint="No https:// or path. Wildcards like *.example.com are supported.">
              <Input id="dom-host" className="font-mono text-[12.5px]" placeholder="app.example.com" value={form.host} onChange={(e) => set('host', e.target.value.toLowerCase())} />
            </Field>
            <Field label="Route to container port" htmlFor="dom-port" hint="Defaults to the project's port."><Input id="dom-port" type="number" placeholder={String(selectedProject?.port || 3000)} value={form.target_port} onChange={(e) => set('target_port', e.target.value)} /></Field>
            <Field label="Domain type" htmlFor="dom-type"><NativeSelect id="dom-type" value={form.type} onChange={(e) => set('type', e.target.value)}><option value="custom">Custom domain</option><option value="subdomain">Subdomain</option><option value="alias">Alias</option><option value="wildcard">Wildcard</option></NativeSelect></Field>
            <Field label="DNS management" htmlFor="dom-dns" className="sm:col-span-2">
              <NativeSelect id="dom-dns" value={form.dns_mode} onChange={(e) => set('dns_mode', e.target.value)}>
                <option value="manual">Manual DNS — show me the records to create</option>
                <option value="cloudflare">Cloudflare API — create and verify records automatically</option>
              </NativeSelect>
            </Field>
            {form.dns_mode === 'cloudflare' ? (
              <>
                <Field label="Cloudflare account" htmlFor="dom-cf-account" required>
                  <NativeSelect id="dom-cf-account" value={form.cloudflare_account_id} onChange={(e) => void accountChange(e.target.value)}>
                    <option value="">Select account…</option>{accounts.filter((a) => a.status === 'active').map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </NativeSelect>
                </Field>
                <Field label="Cloudflare zone" htmlFor="dom-cf-zone" required hint={zonesLoading ? 'Loading zones from Cloudflare…' : 'Only zones visible to the scoped token are listed.'}>
                  <NativeSelect id="dom-cf-zone" value={form.cloudflare_zone_id} onChange={(e) => set('cloudflare_zone_id', e.target.value)} disabled={!form.cloudflare_account_id || zonesLoading}>
                    <option value="">{zonesLoading ? 'Loading…' : 'Select zone…'}</option>{zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
                  </NativeSelect>
                </Field>
              </>
            ) : null}
            <Field label="DNS target (origin)" htmlFor="dom-target" hint="Public IP or hostname of the node running the project. Pre-filled from panel defaults; you can override it per domain." className={form.dns_mode === 'manual' ? 'sm:col-span-2' : ''}>
              <Input id="dom-target" className="font-mono text-[12.5px]" placeholder="203.0.113.10 or origin.example.com" value={form.dns_target} onChange={(e) => set('dns_target', e.target.value)} />
            </Field>
            {form.dns_mode === 'cloudflare' ? <Field label="Proxy through Cloudflare" htmlFor="dom-proxied" className="sm:col-span-2"><label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3"><span><span className="block text-[13px] font-medium">Orange cloud (proxied)</span><span className="block text-[11.5px] text-muted-foreground">Uses Cloudflare&apos;s proxy. Use Full (strict) TLS once the origin certificate is issued. Leave off for direct Let&apos;s Encrypt HTTP-01 validation.</span></span><Switch id="dom-proxied" checked={form.proxied} onCheckedChange={(v) => set('proxied', v)} /></label></Field> : null}
            <Field label="Forward this domain to" htmlFor="dom-redirect" className="sm:col-span-2" hint="Optional. Visitors are redirected to this URL instead of reaching the project (e.g. https://example.com)."><Input id="dom-redirect" placeholder="https://example.com" value={form.redirect_to} onChange={(e) => set('redirect_to', e.target.value)} /></Field>
            <Field label="Path prefix" htmlFor="dom-prefix" hint="Optional. Only route requests below this path."><Input id="dom-prefix" className="font-mono" placeholder="/app" value={form.path_prefix} onChange={(e) => set('path_prefix', e.target.value)} /></Field>
            <Field label="Health check path override" htmlFor="dom-health"><Input id="dom-health" className="font-mono" placeholder={selectedProject?.health_path || '/'} value={form.health_path} onChange={(e) => set('health_path', e.target.value)} /></Field>
            <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3.5 sm:col-span-2"><span><span className="block text-[13px] font-medium">Automatic HTTPS</span><span className="block text-xs text-muted-foreground">Public domains get a Let&apos;Encrypt certificate through Traefik. Internal hosts (*.test, *.localhost, *.internal) are served over HTTP only and never claim a public certificate.</span></span><Switch checked={form.ssl_enabled} onCheckedChange={(v) => set('ssl_enabled', v)} /></label>
            <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3.5"><span><span className="block text-[13px] font-medium">Redirect HTTP → HTTPS</span><span className="block text-xs text-muted-foreground">When TLS is enabled</span></span><Switch checked={form.redirect_https} onCheckedChange={(v) => set('redirect_https', v)} /></label>
            <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3.5"><span><span className="block text-[13px] font-medium">WebSocket support</span><span className="block text-xs text-muted-foreground">Enabled by Traefik automatically</span></span><Switch checked={form.websocket} onCheckedChange={(v) => set('websocket', v)} /></label>
          </div>
        </DialogBody>
        <DialogFooter><Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button><Button loading={submitting} disabled={!form.project_id || !form.host.trim()} onClick={() => void submit()}><Plus /> Add domain</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CloudflarePanel({ accounts, loading, onChanged }: { accounts: CloudflareAccount[]; loading: boolean; onChanged: () => void }) {
  const [selectedAccount, setSelectedAccount] = React.useState<string>('');
  const [zones, setZones] = React.useState<CloudflareZone[]>([]);
  const [zonesLoading, setZonesLoading] = React.useState(false);
  const [selectedZone, setSelectedZone] = React.useState('');
  const [records, setRecords] = React.useState<Array<Record<string, unknown>>>([]);
  const [recordsLoading, setRecordsLoading] = React.useState(false);
  const [recordDialog, setRecordDialog] = React.useState<{ open: boolean; editing?: Record<string, unknown> }>({ open: false });
  const [recordForm, setRecordForm] = React.useState({ type: 'A', name: '@', content: '', ttl: '1', proxied: false });
  const [saving, setSaving] = React.useState(false);
  const [accountDialog, setAccountDialog] = React.useState(false);
  const [accountForm, setAccountForm] = React.useState({ name: '', account_email: '', api_token: '' });
  const [accountSaving, setAccountSaving] = React.useState(false);

  React.useEffect(() => {
    if (!selectedAccount && accounts.length > 0) setSelectedAccount(accounts[0].id);
  }, [accounts, selectedAccount]);

  const loadZones = React.useCallback(async (accountId: string) => {
    if (!accountId) return;
    setZonesLoading(true); setZones([]); setSelectedZone(''); setRecords([]);
    try { const z = await cloudflareApi.zones(accountId); setZones(z); if (z[0]) { setSelectedZone(z[0].id); } } catch (error) { toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)); } finally { setZonesLoading(false); }
  }, []);

  React.useEffect(() => { if (selectedAccount) void loadZones(selectedAccount); }, [selectedAccount, loadZones]);

  const loadRecords = React.useCallback(async () => {
    if (!selectedAccount || !selectedZone) return;
    setRecordsLoading(true);
    try { setRecords((await cloudflareApi.records(selectedAccount, selectedZone)) as Array<Record<string, unknown>>); } catch (error) { toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)); } finally { setRecordsLoading(false); }
  }, [selectedAccount, selectedZone]);

  React.useEffect(() => { if (selectedZone) void loadRecords(); }, [selectedZone, loadRecords]);

  const connectAccount = async () => {
    if (!accountForm.name.trim() || accountForm.api_token.length < 20) { toast.error('Enter a name and a scoped Cloudflare API token'); return; }
    setAccountSaving(true);
    try {
      const res = await cloudflareApi.createAccount({ name: accountForm.name.trim(), account_email: accountForm.account_email.trim() || undefined, api_token: accountForm.api_token.trim() });
      toast(res.data.status === 'active' ? 'Cloudflare account connected' : 'Account saved', { description: res.message });
      setAccountDialog(false); setAccountForm({ name: '', account_email: '', api_token: '' }); onChanged();
      if (res.data.status === 'active') setSelectedAccount(res.data.id);
    } catch (error) { toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)); } finally { setAccountSaving(false); }
  };

  const saveRecord = async () => {
    if (!selectedAccount || !selectedZone) return;
    setSaving(true);
    try {
      const payload = { type: recordForm.type, name: recordForm.name.trim(), content: recordForm.content.trim(), ttl: Number(recordForm.ttl) || 1, proxied: recordForm.proxied };
      if (recordDialog.editing) await cloudflareApi.updateRecord(String(recordDialog.editing.id), payload);
      else await cloudflareApi.createRecord(selectedAccount, { zone_id: selectedZone, ...payload });
      toast.success(recordDialog.editing ? 'DNS record updated' : 'DNS record created');
      setRecordDialog({ open: false }); await loadRecords();
    } catch (error) { toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)); } finally { setSaving(false); }
  };

  const deleteRecord = async (record: Record<string, unknown>) => {
    try { await cloudflareApi.deleteRecord(String(record.id)); toast.success('DNS record deleted'); await loadRecords(); } catch (error) { toast.error(getErrorMessage(error)); }
  };

  if (loading) return <Card><div className="space-y-3 p-5"><TableSkeleton rows={4} cols={4} /></div></Card>;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex-row items-center justify-between space-y-0">
          <div><CardTitle className="flex items-center gap-2"><Cloud className="size-4 text-[#f6821f]" /> Cloudflare accounts</CardTitle><CardDescription>Connect with a scoped API token (Zone:Read + DNS:Edit). Global API keys are never requested or stored.</CardDescription></div>
          <Button size="sm" onClick={() => { setAccountForm({ name: '', account_email: '', api_token: '' }); setAccountDialog(true); }}><Plus /> Connect account</Button>
        </CardHeader>
        <CardContent className="space-y-3 pt-1">
          {accounts.length === 0 ? <EmptyState icon={CloudCog} title="No Cloudflare accounts connected" description="Create a scoped API token in the Cloudflare dashboard (My Profile → API Tokens → Create Token → Edit zone DNS template) and connect it here." action={<Button size="sm" onClick={() => setAccountDialog(true)}><Plus /> Connect Cloudflare</Button>} className="py-8" /> : (
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {accounts.map((account) => (
                <div key={account.id} className={cn('rounded-xl border p-4 transition-colors', selectedAccount === account.id ? 'border-primary/40 bg-primary/[0.04]' : 'border-border bg-surface/40')}>
                  <button className="w-full text-left" onClick={() => setSelectedAccount(account.id)}>
                    <div className="flex items-center justify-between gap-2"><p className="truncate text-[13.5px] font-medium">{account.name}</p><StatusBadge label={account.status} tone={account.status === 'active' ? 'success' : account.status === 'error' ? 'danger' : 'warning'} /></div>
                    <p className="mt-1 text-xs text-muted-foreground">{account.account_email || 'No email set'} · token ••••{account.token_last_four}</p>
                    <p className="mt-1 text-[11px] text-muted-foreground">{account.last_verified_at ? `Verified ${relativeTime(account.last_verified_at)}` : 'Not verified yet'}</p>
                  </button>
                  <div className="mt-3 flex items-center gap-1.5">
                    <Button variant="secondary" size="xs" onClick={async () => { try { const r = await cloudflareApi.verifyAccount(account.id); toast(r.data.status === 'active' ? 'Token verified' : 'Verification failed', { description: r.message }); onChanged(); } catch (e) { toast.error(getErrorMessage(e)); } }}><RefreshCw /> Verify token</Button>
                    <Button variant="ghost" size="xs" className="text-muted-foreground hover:text-danger" onClick={async () => { try { await cloudflareApi.deleteAccount(account.id); toast.success('Cloudflare account disconnected'); if (selectedAccount === account.id) setSelectedAccount(''); onChanged(); } catch (e) { toast.error(errorText(e)); } }}><Trash2 /> Remove</Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {accounts.length > 0 ? (
        <Card className="overflow-hidden">
          <CardHeader className="flex-col gap-3 space-y-0 lg:flex-row lg:items-end lg:justify-between">
            <div className="grid flex-1 gap-3 sm:grid-cols-2">
              <Field label="Account" htmlFor="cf-account"><NativeSelect id="cf-account" value={selectedAccount} onChange={(e) => setSelectedAccount(e.target.value)}>{accounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}</NativeSelect></Field>
              <Field label="Zone" htmlFor="cf-zone"><NativeSelect id="cf-zone" value={selectedZone} onChange={(e) => setSelectedZone(e.target.value)} disabled={zonesLoading || zones.length === 0}><option value="">{zonesLoading ? 'Loading zones…' : zones.length === 0 ? 'No zones available' : 'Select zone…'}</option>{zones.map((z) => <option key={z.id} value={z.id}>{z.name} · {z.status}</option>)}</NativeSelect></Field>
            </div>
            <div className="flex gap-2">
              <Button variant="secondary" size="sm" disabled={!selectedAccount} onClick={() => void loadZones(selectedAccount)}><RefreshCw className={zonesLoading ? 'animate-spin' : ''} /> Reload zones</Button>
              <Button size="sm" disabled={!selectedZone} onClick={() => { setRecordForm({ type: 'A', name: '@', content: '', ttl: '1', proxied: false }); setRecordDialog({ open: true }); }}><Plus /> Add record</Button>
            </div>
          </CardHeader>
          <CardContent className="px-0 pb-0 pt-0">
            {!selectedZone ? <div className="p-5"><EmptyState icon={Cloud} title="Select a zone" description="Choose one of the zones available to your scoped token to browse and edit its DNS records." className="py-8" /></div> : recordsLoading ? <TableSkeleton rows={5} cols={5} /> : records.length === 0 ? <div className="p-5"><EmptyState icon={Cloud} title="No DNS records" description="Create an A, AAAA, CNAME or TXT record — wildcard names like *.app are supported." action={<Button size="sm" onClick={() => { setRecordForm({ type: 'A', name: '@', content: '', ttl: '1', proxied: false }); setRecordDialog({ open: true }); }}><Plus /> Add record</Button>} /></div> : (
              <Table>
                <THead><TR className="hover:bg-transparent"><TH className="pl-5">Type</TH><TH>Name</TH><TH>Content</TH><TH>TTL</TH><TH>Proxy</TH><TH className="pr-5 text-right">Actions</TH></TR></THead>
                <TBody>
                  {records.map((record) => (
                    <TR key={String(record.id)}>
                      <TD className="pl-5"><Badge variant="secondary" className="font-mono">{String(record.type)}</Badge></TD>
                      <TD><span className="break-all font-mono text-xs">{String(record.name)}</span></TD>
                      <TD><span className="block max-w-[360px] truncate font-mono text-xs text-muted-foreground" title={String(record.content)}>{String(record.content)}</span></TD>
                      <TD><span className="font-mono text-xs text-muted-foreground">{Number(record.ttl) === 1 ? 'Auto' : `${record.ttl}s`}</span></TD>
                      <TD>{record.proxied ? <Badge variant="warning"><Cloud /> Proxied</Badge> : <Badge variant="secondary">DNS only</Badge>}</TD>
                      <TD className="pr-5 text-right"><div className="flex justify-end gap-1"><Button variant="ghost" size="sm" onClick={() => { setRecordForm({ type: String(record.type), name: String(record.name), content: String(record.content), ttl: String(record.ttl ?? 1), proxied: Boolean(record.proxied) }); setRecordDialog({ open: true, editing: record }); }}>Edit</Button><Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-danger" onClick={() => void deleteRecord(record)} aria-label="Delete DNS record"><Trash2 /></Button></div></TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            )}
          </CardContent>
        </Card>
      ) : null}

      {/* Connect account dialog */}
      <Dialog open={accountDialog} onOpenChange={setAccountDialog}>
        <DialogContent size="sm">
          <DialogHeader><DialogTitle>Connect Cloudflare</DialogTitle><DialogDescription>Use a scoped API token with <span className="font-mono">Zone:Read</span> and <span className="font-mono">DNS:Edit</span>. Never use a Global API Key.</DialogDescription></DialogHeader>
          <DialogBody className="space-y-4">
            <Field label="Account label" htmlFor="cf-name" required><Input id="cf-name" placeholder="Personal Cloudflare" value={accountForm.name} onChange={(e) => setAccountForm({ ...accountForm, name: e.target.value })} /></Field>
            <Field label="Account email (optional)" htmlFor="cf-email"><Input id="cf-email" type="email" placeholder="you@example.com" value={accountForm.account_email} onChange={(e) => setAccountForm({ ...accountForm, account_email: e.target.value })} /></Field>
            <Field label="Scoped API token" htmlFor="cf-token" required hint="Encrypted with the panel key. Only the last 4 characters are ever returned to the browser."><PasswordInput id="cf-token" placeholder="Paste your API token" value={accountForm.api_token} onChange={(e) => setAccountForm({ ...accountForm, api_token: e.target.value })} autoComplete="off" /></Field>
          </DialogBody>
          <DialogFooter><Button variant="ghost" onClick={() => setAccountDialog(false)}>Cancel</Button><Button loading={accountSaving} onClick={() => void connectAccount()}>Verify &amp; connect</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Record dialog */}
      <Dialog open={recordDialog.open} onOpenChange={(open) => setRecordDialog((s) => ({ ...s, open }))}>
        <DialogContent size="sm">
          <DialogHeader><DialogTitle>{recordDialog.editing ? 'Edit DNS record' : 'Add DNS record'}</DialogTitle><DialogDescription>Records are created in the selected zone through the Cloudflare API. Use <span className="font-mono">@</span> for the apex or <span className="font-mono">*.sub</span> for a wildcard.</DialogDescription></DialogHeader>
          <DialogBody className="grid gap-4 sm:grid-cols-2">
            <Field label="Type" htmlFor="rec-type"><NativeSelect id="rec-type" value={recordForm.type} onChange={(e) => setRecordForm({ ...recordForm, type: e.target.value, proxied: ['A', 'AAAA', 'CNAME'].includes(e.target.value) ? recordForm.proxied : false })}><option value="A">A</option><option value="AAAA">AAAA</option><option value="CNAME">CNAME</option><option value="TXT">TXT</option></NativeSelect></Field>
            <Field label="TTL" htmlFor="rec-ttl"><NativeSelect id="rec-ttl" value={recordForm.ttl} onChange={(e) => setRecordForm({ ...recordForm, ttl: e.target.value })}><option value="1">Auto</option><option value="60">1 minute</option><option value="300">5 minutes</option><option value="3600">1 hour</option><option value="86400">1 day</option></NativeSelect></Field>
            <Field label="Name" htmlFor="rec-name" required className="sm:col-span-2" hint="Relative to the zone: @, www, api, * or a full name inside this zone."><Input id="rec-name" className="font-mono text-[12.5px]" value={recordForm.name} onChange={(e) => setRecordForm({ ...recordForm, name: e.target.value })} /></Field>
            <Field label="Content" htmlFor="rec-content" required className="sm:col-span-2" hint={recordForm.type === 'A' ? 'IPv4 address' : recordForm.type === 'AAAA' ? 'IPv6 address' : recordForm.type === 'CNAME' ? 'Target hostname' : 'Text value'}><Textarea id="rec-content" className="font-mono text-[12.5px]" rows={2} value={recordForm.content} onChange={(e) => setRecordForm({ ...recordForm, content: e.target.value })} /></Field>
            {['A', 'AAAA', 'CNAME'].includes(recordForm.type) ? (
              <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3 sm:col-span-2"><span><span className="block text-[13px] font-medium">Proxy through Cloudflare</span><span className="block text-xs text-muted-foreground">Orange cloud — hides origin IP, requires Full (strict) TLS for HTTPS origins</span></span><Switch checked={recordForm.proxied} onCheckedChange={(v) => setRecordForm({ ...recordForm, proxied: v })} /></label>
            ) : null}
          </DialogBody>
          <DialogFooter><Button variant="ghost" onClick={() => setRecordDialog({ open: false })}>Cancel</Button><Button loading={saving} disabled={!recordForm.name.trim() || !recordForm.content.trim()} onClick={() => void saveRecord()}>{recordDialog.editing ? 'Save record' : 'Create record'}</Button></DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return Object.values(error.errors)[0]?.[0] || error.message;
  return getErrorMessage(error);
}
