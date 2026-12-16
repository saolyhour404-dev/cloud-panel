'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  AlertTriangle, CheckCircle2, Cloud, CloudCog, ExternalLink, Globe2, Info, Lock, MoreHorizontal, Pause, Play, Plus, RefreshCw, Search,
  Settings2, ShieldAlert, ShieldCheck, Trash2, Wand2,
} from 'lucide-react';
import { cn, formatDate, getErrorMessage, relativeTime } from '@cloud-panel/shared';
import type { CloudflareAccount, CloudflareZone, Domain, LiveSslCheck, Project } from '@cloud-panel/types';
import { ApiError, cloudflareApi, domainsApi, projectsApi } from '@/lib/api';
import { useAuth } from '@/components/providers';
import { PageHeader, EmptyState, ErrorState, TableSkeleton, ConfirmDialog, CopyButton } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, Input, NativeSelect, PasswordInput, Switch, Textarea } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, Table, TBody, TD, TH, THead, TR, Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/overlays';
import { AddDomainDialog, EditDomainDialog, certBadge, type DomainWithExtra } from '@/components/domain-dialogs';

export default function DomainsPage() {
  const queryClient = useQueryClient();
  const { settings } = useAuth();
  const [tab, setTab] = React.useState('domains');
  const [search, setSearch] = React.useState('');
  const [addOpen, setAddOpen] = React.useState(false);
  const [initialProjectId, setInitialProjectId] = React.useState('');
  const [initialHost, setInitialHost] = React.useState('');
  const [editDomain, setEditDomain] = React.useState<DomainWithExtra | null>(null);
  const [pendingEditId, setPendingEditId] = React.useState('');
  const [instructionsDomain, setInstructionsDomain] = React.useState<DomainWithExtra | null>(null);
  const [sslDialogDomain, setSslDialogDomain] = React.useState<DomainWithExtra | null>(null);
  const [liveSslResult, setLiveSslResult] = React.useState<LiveSslCheck | null>(null);
  const [customSslOpen, setCustomSslOpen] = React.useState(false);
  const [customCertPem, setCustomCertPem] = React.useState('');
  const [customKeyPem, setCustomKeyPem] = React.useState('');
  const [deleteDomain, setDeleteDomain] = React.useState<DomainWithExtra | null>(null);

  const domainsQuery = useQuery({ queryKey: ['domains'], queryFn: () => domainsApi.list() });
  const projectsQuery = useQuery({ queryKey: ['projects-all'], queryFn: () => projectsApi.list({ per_page: 50 }) });
  const accountsQuery = useQuery({ queryKey: ['cloudflare-accounts'], queryFn: cloudflareApi.accounts });
  const domains = (domainsQuery.data ?? []) as DomainWithExtra[];
  const projects = projectsQuery.data?.data ?? [];
  const accounts = accountsQuery.data ?? [];
  const filtered = domains.filter((d) => d.host.includes(search.toLowerCase()) || (d.project?.name || '').toLowerCase().includes(search.toLowerCase()));

  const refresh = React.useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['domains'] });
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
    void queryClient.invalidateQueries({ queryKey: ['project'] });
  }, [queryClient]);

  // Open prefilled dialog when coming from a project page (?project=...&host=...).
  React.useEffect(() => {
    if (typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const project = params.get('project') || '';
    const host = params.get('host') || '';
    const edit = params.get('edit') || '';
    /* eslint-disable react-hooks/set-state-in-effect -- URL query params are read once after hydration */
    if (project || host) {
      setInitialProjectId(project);
      setInitialHost(host);
      setAddOpen(true);
    }
    if (edit) setPendingEditId(edit);
    /* eslint-enable react-hooks/set-state-in-effect */
  }, []);

  const resolvedEditDomain = editDomain ?? (pendingEditId ? domains.find((d) => d.id === pendingEditId) ?? null : null);

  // Poll certificate status in the background while Let's Encrypt issuance is pending.
  React.useEffect(() => {
    const pending = domains.find((d) => d.verified_at && d.ssl_enabled && !d.is_internal && (!d.certificate || d.certificate.status === 'pending'));
    if (!pending) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void domainsApi.checkSsl(pending.id).then(() => refresh()).catch(() => undefined);
    }, 10000);
    return () => window.clearInterval(timer);
  }, [domains, refresh]);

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
  const issueSslMutation = useMutation({
    mutationFn: (domain: DomainWithExtra) => domainsApi.issueSsl(domain.id),
    onSuccess: (res) => {
      toast.success('SSL certificate requested', { description: res.message, duration: 6000 });
      if (res.data.domain) setSslDialogDomain(res.data.domain as DomainWithExtra);
      setLiveSslResult(res.data.live_ssl ?? null);
      refresh();
    },
    onError: (error) => toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)),
  });
  const verifySslMutation = useMutation({
    mutationFn: (domain: DomainWithExtra) => domainsApi.verifySsl(domain.id),
    onSuccess: (res) => {
      if (res.data.live_ssl?.valid) {
        toast.success('SSL verified', { description: res.message, duration: 6000 });
      } else {
        toast.info('SSL verification check', { description: res.message, duration: 6000 });
      }
      if (res.data.domain) setSslDialogDomain(res.data.domain as DomainWithExtra);
      setLiveSslResult(res.data.live_ssl ?? null);
      refresh();
    },
    onError: (error) => toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)),
  });
  const toggleMutation = useMutation({
    mutationFn: ({ domain, enabled }: { domain: DomainWithExtra; enabled: boolean }) => domainsApi.toggle(domain.id, enabled),
    onSuccess: (res) => { toast.success(res.message); refresh(); },
    onError: (error) => toast.error(errorText(error)),
  });
  const wwwRedirectMutation = useMutation({
    mutationFn: (domain: DomainWithExtra) => domainsApi.createWwwRedirect(domain.id),
    onSuccess: (res) => { toast.success('Redirect created', { description: res.message }); refresh(); },
    onError: (error) => toast.error(errorText(error)),
  });
  const customSslMutation = useMutation({
    mutationFn: ({ domain, clear }: { domain: DomainWithExtra; clear?: boolean }) =>
      domainsApi.saveCustomSsl(domain.id, clear ? { clear: true } : { certificate: customCertPem, private_key: customKeyPem }),
    onSuccess: (res) => {
      toast.success(res.message);
      setSslDialogDomain(res.data as DomainWithExtra);
      setCustomSslOpen(false);
      setCustomCertPem('');
      setCustomKeyPem('');
      refresh();
    },
    onError: (error) => toast.error(errorText(error)),
  });
  const deleteMutation = useMutation({
    mutationFn: (domain: DomainWithExtra) => domainsApi.remove(domain.id),
    onSuccess: () => { toast.success('Domain removed'); setDeleteDomain(null); refresh(); },
    onError: (error) => toast.error(getErrorMessage(error)),
  });

  const activeSslCount = domains.filter((d) => d.certificate?.status === 'active').length;
  const pendingSslCount = domains.filter((d) => d.ssl_enabled && !d.is_internal && (!d.certificate || ['pending', 'issuing', 'expiring', 'expired'].includes(d.certificate.status))).length;
  const verifiedCount = domains.filter((d) => Boolean(d.verified_at)).length;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Domains & DNS"
        description="Route domains to your projects through Traefik, issue and verify SSL certificates, manage Cloudflare DNS and control vhost routing."
        actions={<Button onClick={() => setAddOpen(true)}><Plus /> Add domain</Button>}
      />

      {domains.length > 0 ? (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <div className="rounded-xl border border-border bg-card px-4 py-3">
            <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Total domains</p>
            <p className="mt-1 text-xl font-semibold">{domains.length}</p>
          </div>
          <div className="rounded-xl border border-border bg-card px-4 py-3">
            <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Verified routes</p>
            <p className="mt-1 text-xl font-semibold text-success">{verifiedCount}</p>
          </div>
          <div className="rounded-xl border border-border bg-card px-4 py-3">
            <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Active SSL certs</p>
            <p className="mt-1 text-xl font-semibold text-primary">{activeSslCount}</p>
          </div>
          <div className="rounded-xl border border-border bg-card px-4 py-3">
            <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">Pending / renewing SSL</p>
            <p className="mt-1 text-xl font-semibold text-warning">{pendingSslCount}</p>
          </div>
        </div>
      ) : null}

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
            <div className="p-5"><EmptyState icon={Globe2} title={domains.length === 0 ? 'No domains configured' : 'No domains match your search'} description={domains.length === 0 ? 'Connect a domain to a project, point its A record at this server and Traefik issues a free Let\'s Encrypt certificate automatically.' : 'Try a different hostname or project name.'} action={domains.length === 0 ? <Button onClick={() => setAddOpen(true)}><Plus /> Add your first domain</Button> : null} /></div>
          ) : (
            <Table>
              <THead><TR className="hover:bg-transparent"><TH className="pl-5">Domain</TH><TH>Project &amp; route</TH><TH>DNS</TH><TH>Verification</TH><TH>Certificate</TH><TH className="pr-5 text-right">Actions</TH></TR></THead>
              <TBody>
                {filtered.map((domain) => (
                  <TR key={domain.id}>
                    <TD className="pl-5">
                      <div className="flex items-center gap-2.5">
                        <span className={cn('flex size-8 shrink-0 items-center justify-center rounded-lg border', domain.verified_at ? 'border-success/20 bg-success/10 text-success' : 'border-border bg-surface-2 text-muted-foreground')}><Globe2 className="size-4" /></span>
                        <div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <p className="font-mono text-[13px] font-medium">{domain.host}</p>
                            {domain.basic_auth_enabled ? <Badge variant="warning" className="px-1.5 py-0 text-[10px]">Auth</Badge> : null}
                            {domain.rate_limit_avg ? <Badge variant="secondary" className="px-1.5 py-0 text-[10px]">{domain.rate_limit_avg}/s</Badge> : null}
                            {domain.has_custom_ssl ? <Badge variant="purple" className="px-1.5 py-0 text-[10px]">Custom SSL</Badge> : null}
                          </div>
                          <p className="text-[11px] text-muted-foreground">:{domain.target_port} · {domain.type}{domain.path_prefix ? ` · ${domain.path_prefix}` : ''}</p>
                        </div>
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
                      <div className="flex items-center justify-end gap-1">
                        {!domain.is_internal ? (
                          <Button
                            variant="secondary"
                            size="xs"
                            onClick={() => {
                              setLiveSslResult(null);
                              setSslDialogDomain(domain);
                            }}
                          >
                            <Lock className="size-3" /> SSL
                          </Button>
                        ) : null}
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label={`Actions for ${domain.host}`}><MoreHorizontal /></Button></DropdownMenuTrigger>
                          <DropdownMenuContent align="end" className="w-[240px]">
                            <DropdownMenuLabel>{domain.host}</DropdownMenuLabel>
                            {!domain.verified_at ? <DropdownMenuItem disabled={verifyMutation.isPending} onSelect={() => setInstructionsDomain(domain)}><Info /> DNS setup &amp; verify</DropdownMenuItem> : <DropdownMenuItem disabled={verifyMutation.isPending} onSelect={() => verifyMutation.mutate(domain)}><CheckCircle2 /> Re-verify domain</DropdownMenuItem>}
                            <DropdownMenuItem onSelect={() => setInstructionsDomain(domain)}><Wand2 /> DNS instructions</DropdownMenuItem>
                            <DropdownMenuItem onSelect={() => setEditDomain(domain)}><Settings2 /> Edit vhost &amp; HTTPS</DropdownMenuItem>
                            {!domain.host.startsWith('*.') && !domain.redirect_to ? (
                              <DropdownMenuItem disabled={wwwRedirectMutation.isPending} onSelect={() => wwwRedirectMutation.mutate(domain)}>
                                <Globe2 /> {domain.host.startsWith('www.') ? `Redirect apex → ${domain.host}` : `Redirect www.${domain.host}`}
                              </DropdownMenuItem>
                            ) : null}
                            {!domain.is_internal ? (
                              <>
                                <DropdownMenuSeparator />
                                <DropdownMenuItem disabled={issueSslMutation.isPending} onSelect={() => { setLiveSslResult(null); setSslDialogDomain(domain); issueSslMutation.mutate(domain); }}><Lock /> Issue / renew SSL cert</DropdownMenuItem>
                                <DropdownMenuItem disabled={verifySslMutation.isPending || !domain.ssl_enabled} onSelect={() => { setLiveSslResult(null); setSslDialogDomain(domain); verifySslMutation.mutate(domain); }}><ShieldCheck /> Verify SSL (Live TLS)</DropdownMenuItem>
                              </>
                            ) : null}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem disabled={toggleMutation.isPending} onSelect={() => toggleMutation.mutate({ domain, enabled: domain.status === 'disabled' })}>
                              {domain.status === 'disabled' ? <><Play /> Resume routing</> : <><Pause /> Pause routing</>}
                            </DropdownMenuItem>
                            {domain.verified_at && domain.status !== 'disabled' ? <DropdownMenuItem asChild><a href={`${domain.ssl_enabled && !domain.is_internal ? 'https' : 'http'}://${domain.host.replace(/^\*\./, 'www.')}`} target="_blank" rel="noreferrer"><ExternalLink /> Open site</a></DropdownMenuItem> : null}
                            <DropdownMenuSeparator />
                            <DropdownMenuItem destructive onSelect={() => setDeleteDomain(domain)}><Trash2 /> Remove domain</DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </div>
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

      <AddDomainDialog
        open={addOpen}
        onOpenChange={(open) => { setAddOpen(open); if (!open) { setInitialProjectId(''); setInitialHost(''); } }}
        projects={projects}
        accounts={accounts}
        defaultTarget={settings?.default_dns_target || ''}
        initialProjectId={initialProjectId}
        initialHost={initialHost}
        onCreated={(domain, message) => {
          refresh();
          setAddOpen(false);
          setInitialProjectId('');
          setInitialHost('');
          toast.success(domain.verified_at ? 'Domain added and verified' : 'Domain added', { description: message });
          if (!domain.verified_at) setInstructionsDomain(domain);
        }}
      />

      <EditDomainDialog
        open={Boolean(resolvedEditDomain)}
        onOpenChange={(open) => { if (!open) { setEditDomain(null); setPendingEditId(''); } }}
        domain={resolvedEditDomain}
        onUpdated={(_domain, message) => {
          setEditDomain(null);
          setPendingEditId('');
          refresh();
          toast.success('VHost updated', { description: message });
        }}
      />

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
                    <p className="text-[13px] font-medium">1. Point your domain at this server</p>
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
                      {!instructionsDomain.propagation.wildcard ? <StatusBadge label={instructionsDomain.propagation.routing_ok ? 'Host resolves to target' : `Host resolves to ${instructionsDomain.propagation.observed.join(', ') || 'nothing yet'}`} tone={instructionsDomain.propagation.routing_ok ? 'success' : 'warning'} /> : <Badge variant="secondary">Wildcard: verified by TXT challenge</Badge>}
                      {instructionsDomain.propagation.txt_verified ? <StatusBadge label="TXT record verified" tone="success" /> : null}
                    </div>
                    <p className="text-xs leading-relaxed text-muted-foreground">The A record is all you need when the hostname resolves to this server. The TXT record is an optional ownership fallback and is required for wildcard domains.</p>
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

      {/* SSL Certificate & Live TLS Verification dialog */}
      <Dialog open={Boolean(sslDialogDomain)} onOpenChange={(open) => { if (!open) { setSslDialogDomain(null); setLiveSslResult(null); } }}>
        <DialogContent size="lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><Lock className="size-4 text-primary" /> SSL Certificate &amp; Verification</DialogTitle>
            <DialogDescription>{sslDialogDomain?.host} · Issue Let&apos;s Encrypt certificates and run a live TLS handshake verification on port 443.</DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-4">
            {sslDialogDomain ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface-2/40 p-4">
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-sm font-medium">{sslDialogDomain.host}</span>
                      {certBadge(sslDialogDomain)}
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {sslDialogDomain.certificate?.issuer ? `Issuer: ${sslDialogDomain.certificate.issuer}` : 'No certificate issued yet'}
                      {sslDialogDomain.certificate?.expires_at ? ` · Expires ${formatDate(sslDialogDomain.certificate.expires_at, false)} (${sslDialogDomain.certificate.days_remaining ?? '—'} days left)` : ''}
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button size="sm" loading={issueSslMutation.isPending} onClick={() => issueSslMutation.mutate(sslDialogDomain)}>
                      <Lock /> {sslDialogDomain.certificate?.status === 'active' ? 'Renew / Sync Cert' : 'Issue SSL Cert'}
                    </Button>
                    <Button size="sm" variant="secondary" disabled={!sslDialogDomain.ssl_enabled} loading={verifySslMutation.isPending} onClick={() => verifySslMutation.mutate(sslDialogDomain)}>
                      <ShieldCheck /> Verify SSL
                    </Button>
                  </div>
                </div>

                {sslDialogDomain.certificate?.error_message ? (
                  <div className="flex items-start gap-2.5 rounded-xl border border-danger/25 bg-danger/[0.06] px-4 py-3 text-xs leading-relaxed text-danger">
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                    <span>{sslDialogDomain.certificate.error_message}</span>
                  </div>
                ) : null}

                {liveSslResult ? (
                  <div className={cn('space-y-3 rounded-xl border p-4', liveSslResult.valid ? 'border-success/30 bg-success/[0.04]' : 'border-warning/30 bg-warning/[0.04]')}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="flex items-center gap-2 text-[13px] font-semibold">
                        {liveSslResult.valid ? <ShieldCheck className="size-4 text-success" /> : <ShieldAlert className="size-4 text-warning" />}
                        Live TLS Verification ({liveSslResult.host || sslDialogDomain.host}:443)
                      </p>
                      <div className="flex flex-wrap gap-1.5">
                        <StatusBadge label={liveSslResult.reachable ? 'Port 443 open' : 'Port 443 unreachable'} tone={liveSslResult.reachable ? 'success' : 'danger'} />
                        {liveSslResult.reachable ? <StatusBadge label={liveSslResult.valid ? (liveSslResult.trusted ? 'Trusted CA' : 'Valid cert') : liveSslResult.self_signed ? 'Self-signed / Default' : 'Invalid'} tone={liveSslResult.valid ? 'success' : 'warning'} /> : null}
                        {liveSslResult.http_redirects_to_https !== null ? (
                          <StatusBadge label={liveSslResult.http_redirects_to_https ? 'HTTP → HTTPS redirect' : 'No HTTP→HTTPS redirect'} tone={liveSslResult.http_redirects_to_https ? 'info' : 'neutral'} />
                        ) : null}
                      </div>
                    </div>

                    {liveSslResult.error ? (
                      <p className="text-xs leading-relaxed text-danger">{liveSslResult.error}</p>
                    ) : null}

                    {liveSslResult.reachable ? (
                      <div className="grid gap-2.5 text-xs sm:grid-cols-2">
                        <div className="rounded-lg border border-border/70 bg-card/60 px-3 py-2">
                          <span className="text-muted-foreground">Issuer</span>
                          <p className="mt-0.5 font-medium">{liveSslResult.issuer || '—'}</p>
                        </div>
                        <div className="rounded-lg border border-border/70 bg-card/60 px-3 py-2">
                          <span className="text-muted-foreground">Protocol / Hostname match</span>
                          <p className="mt-0.5 font-mono">{liveSslResult.protocol || 'TLS'} · {liveSslResult.hostname_matches ? 'Matched' : 'Mismatch'}</p>
                        </div>
                        <div className="rounded-lg border border-border/70 bg-card/60 px-3 py-2">
                          <span className="text-muted-foreground">Valid from</span>
                          <p className="mt-0.5 font-mono">{liveSslResult.valid_from ? formatDate(liveSslResult.valid_from, false) : '—'}</p>
                        </div>
                        <div className="rounded-lg border border-border/70 bg-card/60 px-3 py-2">
                          <span className="text-muted-foreground">Expires</span>
                          <p className="mt-0.5 font-mono">{liveSslResult.valid_to ? `${formatDate(liveSslResult.valid_to, false)} (${liveSslResult.days_remaining ?? '—'}d)` : '—'}</p>
                        </div>
                        {liveSslResult.sans && liveSslResult.sans.length > 0 ? (
                          <div className="rounded-lg border border-border/70 bg-card/60 px-3 py-2 sm:col-span-2">
                            <span className="text-muted-foreground">Subject Alternative Names (SANs)</span>
                            <p className="mt-0.5 break-all font-mono">{liveSslResult.sans.join(', ')}</p>
                          </div>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                ) : (
                  <div className="rounded-xl border border-dashed border-border p-4 text-center text-xs text-muted-foreground">
                    Click <span className="font-medium text-foreground">Verify SSL</span> to run a live TLS handshake against <span className="font-mono">{sslDialogDomain.host}:443</span> and inspect the active certificate, SANs, expiry, and HTTP→HTTPS redirect.
                  </div>
                )}

                <div className="rounded-xl border border-border bg-surface/50 p-3.5 text-xs leading-relaxed text-muted-foreground">
                  <p className="font-medium text-foreground">Certificate details (Traefik ACME)</p>
                  <p className="mt-1">
                    Status: <span className="font-mono text-foreground">{sslDialogDomain.certificate?.status || 'not requested'}</span>
                    {' · '}Renewal: <span className="font-mono text-foreground">{sslDialogDomain.certificate?.renewal_status || 'idle'}</span>
                    {sslDialogDomain.certificate?.last_checked_at ? ` · Checked ${relativeTime(sslDialogDomain.certificate.last_checked_at)}` : ''}
                  </p>
                  {sslDialogDomain.certificate?.domains?.length ? (
                    <p className="mt-1">Covered hosts: <span className="font-mono">{sslDialogDomain.certificate.domains.join(', ')}</span></p>
                  ) : null}
                </div>

                {/* Custom SSL / Cloudflare Origin Certificate */}
                <div className="space-y-3 rounded-xl border border-border bg-surface/40 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <p className="text-[13px] font-medium">Custom SSL / Cloudflare Origin Certificate</p>
                      <p className="text-xs text-muted-foreground">{sslDialogDomain.has_custom_ssl ? 'A custom PEM certificate & private key are stored encrypted for this domain.' : 'Optional. Paste a custom X.509 PEM certificate and private key (e.g. Cloudflare Origin CA).'}</p>
                    </div>
                    <div className="flex gap-1.5">
                      {sslDialogDomain.has_custom_ssl ? (
                        <Button size="xs" variant="ghost" className="text-danger hover:text-danger" loading={customSslMutation.isPending} onClick={() => customSslMutation.mutate({ domain: sslDialogDomain, clear: true })}>Remove custom cert</Button>
                      ) : null}
                      <Button size="xs" variant="secondary" onClick={() => setCustomSslOpen((v) => !v)}>{customSslOpen ? 'Hide' : sslDialogDomain.has_custom_ssl ? 'Replace cert' : 'Upload custom cert'}</Button>
                    </div>
                  </div>
                  {customSslOpen ? (
                    <div className="space-y-3 border-t border-border pt-3">
                      <Field label="Certificate PEM (-----BEGIN CERTIFICATE-----)" htmlFor="custom-cert-pem">
                        <Textarea id="custom-cert-pem" rows={4} className="font-mono text-[11.5px]" placeholder="-----BEGIN CERTIFICATE-----&#10;...&#10;-----END CERTIFICATE-----" value={customCertPem} onChange={(e) => setCustomCertPem(e.target.value)} />
                      </Field>
                      <Field label="Private Key PEM (-----BEGIN PRIVATE KEY-----)" htmlFor="custom-key-pem">
                        <Textarea id="custom-key-pem" rows={4} className="font-mono text-[11.5px]" placeholder="-----BEGIN PRIVATE KEY-----&#10;...&#10;-----END PRIVATE KEY-----" value={customKeyPem} onChange={(e) => setCustomKeyPem(e.target.value)} />
                      </Field>
                      <div className="flex justify-end">
                        <Button size="sm" loading={customSslMutation.isPending} disabled={!customCertPem.trim() || !customKeyPem.trim()} onClick={() => customSslMutation.mutate({ domain: sslDialogDomain })}><Lock /> Validate &amp; save certificate</Button>
                      </div>
                    </div>
                  ) : null}
                </div>
              </>
            ) : null}
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={() => { setSslDialogDomain(null); setLiveSslResult(null); }}>Close</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog open={Boolean(deleteDomain)} onOpenChange={(open) => !open && setDeleteDomain(null)} title={`Remove ${deleteDomain?.host}?`} description="Traefik routing is removed without downtime for other domains. Cloudflare routing and verification records created by the panel are deleted from the zone." confirmLabel="Remove domain" loading={deleteMutation.isPending} onConfirm={() => deleteDomain && deleteMutation.mutate(deleteDomain)} />
    </div>
  );
}

function CloudflarePanel({ accounts, loading, onChanged }: { accounts: CloudflareAccount[]; loading: boolean; onChanged: () => void }) {
  const [selectedAccountId, setSelectedAccount] = React.useState<string>('');
  const selectedAccount = accounts.some((a) => a.id === selectedAccountId) ? selectedAccountId : (accounts[0]?.id || '');
  const [selectedZoneId, setSelectedZone] = React.useState('');
  const [recordDialog, setRecordDialog] = React.useState<{ open: boolean; editing?: Record<string, unknown> }>({ open: false });
  const [recordForm, setRecordForm] = React.useState({ type: 'A', name: '@', content: '', ttl: '1', proxied: false });
  const [saving, setSaving] = React.useState(false);
  const [accountDialog, setAccountDialog] = React.useState(false);
  const [accountForm, setAccountForm] = React.useState({ name: '', account_email: '', api_token: '' });
  const [accountSaving, setAccountSaving] = React.useState(false);

  const zonesQuery = useQuery({
    queryKey: ['cloudflare-zones', selectedAccount],
    queryFn: () => cloudflareApi.zones(selectedAccount),
    enabled: Boolean(selectedAccount),
    staleTime: 30_000,
  });
  const zones = (zonesQuery.data ?? []) as CloudflareZone[];
  const zonesLoading = zonesQuery.isLoading || zonesQuery.isFetching;
  const selectedZone = zones.some((z) => z.id === selectedZoneId) ? selectedZoneId : (zones[0]?.id || '');

  const recordsQuery = useQuery({
    queryKey: ['cloudflare-records', selectedAccount, selectedZone],
    queryFn: () => cloudflareApi.records(selectedAccount, selectedZone),
    enabled: Boolean(selectedAccount && selectedZone),
    staleTime: 15_000,
  });
  const records = (recordsQuery.data ?? []) as Array<Record<string, unknown>>;
  const recordsLoading = recordsQuery.isLoading || recordsQuery.isFetching;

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
      setRecordDialog({ open: false });
      await recordsQuery.refetch();
    } catch (error) { toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)); } finally { setSaving(false); }
  };

  const deleteRecord = async (record: Record<string, unknown>) => {
    try { await cloudflareApi.deleteRecord(String(record.id)); toast.success('DNS record deleted'); await recordsQuery.refetch(); } catch (error) { toast.error(getErrorMessage(error)); }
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
              <Button variant="secondary" size="sm" disabled={!selectedAccount} onClick={() => void zonesQuery.refetch()}><RefreshCw className={zonesLoading ? 'animate-spin' : ''} /> Reload zones</Button>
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
