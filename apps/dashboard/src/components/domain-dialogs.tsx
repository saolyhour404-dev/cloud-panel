'use client';

import * as React from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import {
  AlertTriangle, CheckCircle2, Cloud, Globe2, Loader2, Lock, Plus, RefreshCw, Settings2, ShieldCheck, Trash2, Unlock,
} from 'lucide-react';
import { getErrorMessage } from '@cloud-panel/shared';
import type { CloudflareAccount, CloudflareZone, Domain, Project } from '@cloud-panel/types';
import { ApiError, cloudflareApi, domainsApi } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Field, Input, NativeSelect, PasswordInput, Switch, Textarea } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/overlays';
import { CopyButton } from '@/components/shared';

export type DomainPropagation = {
  txt_name: string;
  txt_value: string;
  txt_verified: boolean;
  txt_found: string[];
  expected: string | null;
  observed: string[];
  routing_ok: boolean;
  routing_matches_target?: boolean;
  wildcard: boolean;
};

export type DomainWithExtra = Domain & {
  dns_target_resolved?: string | null;
  dns_target?: string | null;
  is_internal?: boolean;
  propagation?: DomainPropagation;
  dns_instructions?: string[];
};

export function domainErrorText(error: unknown): string {
  if (error instanceof ApiError) return Object.values(error.errors)[0]?.[0] || error.message;
  return getErrorMessage(error);
}

export function certBadge(domain: DomainWithExtra) {
  if (domain.status === 'disabled') return <StatusBadge label="Paused" tone="neutral" />;
  if (!domain.ssl_enabled) return <StatusBadge label="HTTP only" tone="neutral" />;
  const cert = domain.certificate;
  if (!cert) return <StatusBadge label={domain.verified_at ? 'SSL pending' : 'Awaiting verification'} tone={domain.verified_at ? 'warning' : 'neutral'} />;
  const tone = cert.status === 'active' ? 'success' : cert.status === 'internal' ? 'info' : cert.status === 'expired' || cert.status === 'error' ? 'danger' : 'warning';
  const label = cert.status === 'active' ? 'SSL active' : cert.status === 'issuing' ? 'Issuing SSL' : cert.status === 'internal' ? 'Internal HTTP' : cert.status === 'expired' ? 'SSL expired' : cert.status === 'expiring' ? 'Renewing soon' : cert.status === 'error' ? 'SSL error' : 'SSL pending';
  return <StatusBadge label={label} tone={tone} pulse={cert.status === 'pending' || cert.status === 'issuing'} />;
}

/* -------------------------------------------------------------------------- */
/* Add domain                                                                 */
/* -------------------------------------------------------------------------- */

type AddForm = {
  project_id: string;
  host: string;
  target_port: string;
  type: Domain['type'];
  dns_mode: 'manual' | 'cloudflare';
  cloudflare_account_id: string;
  cloudflare_zone_id: string;
  dns_target: string;
  ssl_enabled: boolean;
  redirect_https: boolean;
  websocket: boolean;
  proxied: boolean;
  path_prefix: string;
  redirect_to: string;
  health_path: string;
};

const EMPTY_ADD_FORM: AddForm = {
  project_id: '', host: '', target_port: '', type: 'custom', dns_mode: 'manual', cloudflare_account_id: '', cloudflare_zone_id: '',
  dns_target: '', ssl_enabled: true, redirect_https: true, websocket: true, proxied: false, path_prefix: '', redirect_to: '', health_path: '',
};

export function AddDomainDialog({
  open, onOpenChange, projects, accounts, defaultTarget, initialProjectId, initialHost, onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projects: Project[];
  accounts: CloudflareAccount[];
  defaultTarget: string;
  initialProjectId?: string;
  initialHost?: string;
  onCreated: (domain: DomainWithExtra, message: string) => void;
}) {
  const [form, setForm] = React.useState<AddForm>(EMPTY_ADD_FORM);
  const [zones, setZones] = React.useState<CloudflareZone[]>([]);
  const [zonesLoading, setZonesLoading] = React.useState(false);
  const [showAdvanced, setShowAdvanced] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);
  const selectedProject = projects.find((p) => p.id === form.project_id);
  const set = <K extends keyof AddForm>(key: K, value: AddForm[K]) => setForm((f) => ({ ...f, [key]: value }));

  // Reset the form only when the dialog opens (or its preset target changes), never
  // when the parent re-renders with a new `projects` array from a background refetch.
  const projectsRef = React.useRef(projects);
  React.useEffect(() => { projectsRef.current = projects; }, [projects]);
  const wasOpenRef = React.useRef(false);
  React.useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    const project = projectsRef.current.find((p) => p.id === initialProjectId);
    setForm({
      ...EMPTY_ADD_FORM,
      project_id: initialProjectId || '',
      host: (initialHost || '').toLowerCase(),
      dns_target: defaultTarget,
      target_port: project ? String(project.port) : '',
      health_path: project?.health_path || '',
    });
    setZones([]);
    setShowAdvanced(false);
  }, [open, defaultTarget, initialProjectId, initialHost]);

  const projectChange = (id: string) => {
    const project = projects.find((p) => p.id === id);
    setForm((f) => ({ ...f, project_id: id, target_port: project ? String(project.port) : '', health_path: project?.health_path || '' }));
  };

  const accountChange = async (id: string) => {
    set('cloudflare_account_id', id);
    set('cloudflare_zone_id', '');
    setZones([]);
    if (!id) return;
    setZonesLoading(true);
    try {
      const list = await cloudflareApi.zones(id);
      setZones(list);
      const host = form.host.trim().toLowerCase();
      const match = host ? list.find((z) => host === z.name || host.endsWith(`.${z.name}`)) : undefined;
      if (match) set('cloudflare_zone_id', match.id);
      else if (list.length === 1) set('cloudflare_zone_id', list[0].id);
    } catch (error) {
      toast.error(domainErrorText(error));
    } finally {
      setZonesLoading(false);
    }
  };

  const selectMatchingZone = (hostValue: string, accountId = form.cloudflare_account_id, currentZoneId = form.cloudflare_zone_id) => {
    if (!accountId || zones.length === 0 || currentZoneId) return;
    const host = hostValue.trim().toLowerCase();
    const match = host ? zones.find((z) => host === z.name || host.endsWith(`.${z.name}`)) : undefined;
    if (match) set('cloudflare_zone_id', match.id);
  };

  const dnsModeChange = async (mode: AddForm['dns_mode']) => {
    set('dns_mode', mode);
    if (mode === 'cloudflare') {
      if (!form.cloudflare_account_id) {
        const active = accounts.find((a) => a.status === 'active');
        if (active) await accountChange(active.id);
      } else {
        selectMatchingZone(form.host, form.cloudflare_account_id, form.cloudflare_zone_id);
      }
    }
  };

  const submit = async () => {
    if (!form.project_id || !form.host.trim()) { toast.error('Choose a project and enter a hostname'); return; }
    if (form.dns_mode === 'cloudflare' && (!form.cloudflare_account_id || !form.cloudflare_zone_id)) { toast.error('Select a Cloudflare account and zone'); return; }
    setSubmitting(true);
    try {
      const payload: Record<string, unknown> = {
        project_id: form.project_id, host: form.host.trim(), type: form.type,
        target_port: form.target_port ? Number(form.target_port) : selectedProject?.port,
        dns_mode: form.dns_mode, ssl_enabled: form.ssl_enabled, redirect_https: form.redirect_https, websocket: form.websocket,
        dns_target: form.dns_target.trim() || null,
        path_prefix: form.path_prefix.trim() || null, redirect_to: form.redirect_to.trim() || null, health_path: form.health_path.trim() || null,
      };
      if (form.dns_mode === 'cloudflare') { payload.cloudflare_account_id = form.cloudflare_account_id; payload.cloudflare_zone_id = form.cloudflare_zone_id; payload.proxied = form.proxied; }
      const res = await domainsApi.create(payload);
      onCreated(res.data as DomainWithExtra, res.message);
    } catch (error) {
      toast.error(domainErrorText(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>Add a domain</DialogTitle>
          <DialogDescription>Connect a domain to a project. When its DNS points at this server, routing activates immediately and Traefik requests a Let&apos;s Encrypt certificate automatically.</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Project" htmlFor="dom-project" required>
              <NativeSelect id="dom-project" value={form.project_id} onChange={(e) => projectChange(e.target.value)}>
                <option value="">Select a project…</option>
                {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </NativeSelect>
            </Field>
            <Field label="Domain or subdomain" htmlFor="dom-host" required hint="No https:// or path. Wildcards like *.example.com are supported.">
              <Input id="dom-host" className="font-mono text-[12.5px]" placeholder="app.example.com" value={form.host} onChange={(e) => { const value = e.target.value.toLowerCase(); set('host', value); selectMatchingZone(value); }} />
            </Field>
            <Field label="Route to container port" htmlFor="dom-port" hint="Defaults to the project's port."><Input id="dom-port" type="number" placeholder={String(selectedProject?.port || 3000)} value={form.target_port} onChange={(e) => set('target_port', e.target.value)} /></Field>
            <Field label="Domain type" htmlFor="dom-type"><NativeSelect id="dom-type" value={form.type} onChange={(e) => set('type', e.target.value as Domain['type'])}><option value="custom">Custom domain</option><option value="subdomain">Subdomain</option><option value="alias">Alias</option><option value="wildcard">Wildcard</option></NativeSelect></Field>
            <Field label="DNS management" htmlFor="dom-dns" className="sm:col-span-2" hint="Cloudflare API creates/verifies records automatically when a scoped account is connected.">
              <NativeSelect id="dom-dns" value={form.dns_mode} onChange={(e) => void dnsModeChange(e.target.value as AddForm['dns_mode'])}>
                <option value="manual">Manual DNS — point an A record at this server</option>
                <option value="cloudflare">Cloudflare API — create DNS records automatically</option>
              </NativeSelect>
            </Field>
            {form.dns_mode === 'cloudflare' ? (
              <>
                <Field label="Cloudflare account" htmlFor="dom-cf-account" required>
                  <NativeSelect id="dom-cf-account" value={form.cloudflare_account_id} onChange={(e) => void accountChange(e.target.value)}>
                    <option value="">Select account…</option>
                    {accounts.filter((a) => a.status === 'active').map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                  </NativeSelect>
                </Field>
                <Field label="Cloudflare zone" htmlFor="dom-cf-zone" required hint={zonesLoading ? 'Loading zones from Cloudflare…' : 'Only zones visible to the scoped token are listed.'}>
                  <NativeSelect id="dom-cf-zone" value={form.cloudflare_zone_id} onChange={(e) => set('cloudflare_zone_id', e.target.value)} disabled={!form.cloudflare_account_id || zonesLoading}>
                    <option value="">{zonesLoading ? 'Loading…' : 'Select zone…'}</option>
                    {zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
                  </NativeSelect>
                </Field>
              </>
            ) : null}
            <Field label="DNS target (origin)" htmlFor="dom-target" hint="Public IP or hostname of this server. Pre-filled from panel defaults; override per domain if needed." className={form.dns_mode === 'manual' ? 'sm:col-span-2' : ''}>
              <Input id="dom-target" className="font-mono text-[12.5px]" placeholder="203.0.113.10 or origin.example.com" value={form.dns_target} onChange={(e) => set('dns_target', e.target.value)} />
            </Field>
            {form.dns_mode === 'cloudflare' ? (
              <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-2/40 p-3 sm:col-span-2">
                <span><span className="block text-[13px] font-medium">Proxy through Cloudflare</span><span className="block text-[11.5px] text-muted-foreground">Orange cloud. Use Full (strict) TLS once the origin certificate is issued. Leave off for direct Let&apos;s Encrypt validation.</span></span>
                <Switch id="dom-proxied" checked={form.proxied} onCheckedChange={(v) => set('proxied', v)} />
              </label>
            ) : null}
            <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-2/40 p-3.5 sm:col-span-2">
              <span><span className="block text-[13px] font-medium">Automatic HTTPS (Let&apos;s Encrypt)</span><span className="block text-xs text-muted-foreground">Public domains get a trusted certificate through Traefik. Internal hosts (*.test, *.localhost, *.internal) stay HTTP-only.</span></span>
              <Switch checked={form.ssl_enabled} onCheckedChange={(v) => set('ssl_enabled', v)} />
            </label>
            <button type="button" onClick={() => setShowAdvanced((v) => !v)} className="flex w-fit items-center gap-1.5 text-xs font-medium text-primary transition-colors hover:text-primary/80 sm:col-span-2">
              <Settings2 className="size-3.5" /> {showAdvanced ? 'Hide' : 'Show'} vhost options (redirects, path prefix, health check)
            </button>
            {showAdvanced ? (
              <div className="grid gap-4 rounded-xl border border-border bg-surface-2/30 p-4 sm:col-span-2 sm:grid-cols-2">
                <Field label="Forward this domain to" htmlFor="dom-redirect" className="sm:col-span-2" hint="Optional. Visitors are redirected instead of reaching the project (e.g. https://example.com)."><Input id="dom-redirect" placeholder="https://example.com" value={form.redirect_to} onChange={(e) => set('redirect_to', e.target.value)} /></Field>
                <Field label="Path prefix" htmlFor="dom-prefix" hint="Optional. Only route requests below this path."><Input id="dom-prefix" className="font-mono" placeholder="/app" value={form.path_prefix} onChange={(e) => set('path_prefix', e.target.value)} /></Field>
                <Field label="Health check path" htmlFor="dom-health"><Input id="dom-health" className="font-mono" placeholder={selectedProject?.health_path || '/'} value={form.health_path} onChange={(e) => set('health_path', e.target.value)} /></Field>
                <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-card p-3"><span><span className="block text-[13px] font-medium">Redirect HTTP → HTTPS</span><span className="block text-xs text-muted-foreground">When TLS is enabled</span></span><Switch checked={form.redirect_https} onCheckedChange={(v) => set('redirect_https', v)} /></label>
                <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-card p-3"><span><span className="block text-[13px] font-medium">WebSocket support</span><span className="block text-xs text-muted-foreground">Enabled by Traefik</span></span><Switch checked={form.websocket} onCheckedChange={(v) => set('websocket', v)} /></label>
              </div>
            ) : null}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button loading={submitting} disabled={!form.project_id || !form.host.trim()} onClick={() => void submit()}><Plus /> Add domain</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* -------------------------------------------------------------------------- */
/* Edit vhost & HTTPS                                                          */
/* -------------------------------------------------------------------------- */

type HeaderRow = { name: string; value: string };

export function EditDomainDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  domain: DomainWithExtra | null;
  onUpdated: (domain: DomainWithExtra, message: string) => void;
}) {
  if (!props.open || !props.domain) return null;

  return <EditDomainDialogContent onOpenChange={props.onOpenChange} domain={props.domain} onUpdated={props.onUpdated} />;
}

function EditDomainDialogContent({
  onOpenChange, domain, onUpdated,
}: {
  onOpenChange: (open: boolean) => void;
  domain: DomainWithExtra;
  onUpdated: (domain: DomainWithExtra, message: string) => void;
}) {
  const [targetPort, setTargetPort] = React.useState(() => String(domain.target_port));
  const [sslEnabled, setSslEnabled] = React.useState(() => Boolean(domain.ssl_enabled));
  const [redirectHttps, setRedirectHttps] = React.useState(() => Boolean(domain.redirect_https));
  const [pathPrefix, setPathPrefix] = React.useState(() => domain.path_prefix || '');
  const [redirectTo, setRedirectTo] = React.useState(() => domain.redirect_to || '');
  const [healthPath, setHealthPath] = React.useState(() => domain.health_path || '');
  const [dnsTarget, setDnsTarget] = React.useState(() => domain.dns_target || '');
  const [headers, setHeaders] = React.useState<HeaderRow[]>(() => Object.entries(domain.custom_headers || {}).map(([name, value]) => ({ name, value: String(value) })));
  const [basicAuthEnabled, setBasicAuthEnabled] = React.useState(() => Boolean(domain.basic_auth_enabled));
  const [basicAuthUsername, setBasicAuthUsername] = React.useState('');
  const [basicAuthPassword, setBasicAuthPassword] = React.useState('');
  const [rateLimitAvg, setRateLimitAvg] = React.useState(() => domain.rate_limit_avg ? String(domain.rate_limit_avg) : '');
  const [rateLimitBurst, setRateLimitBurst] = React.useState(() => domain.rate_limit_burst ? String(domain.rate_limit_burst) : '');
  const [ipAllowlistText, setIpAllowlistText] = React.useState(() => (domain.ip_allowlist || []).join(', '));
  const [compressionEnabled, setCompressionEnabled] = React.useState(() => Boolean(domain.compression_enabled));
  const [submitting, setSubmitting] = React.useState(false);

  const setHeader = (index: number, key: keyof HeaderRow, value: string) => setHeaders((rows) => rows.map((row, i) => (i === index ? { ...row, [key]: value } : row)));

  const submit = async () => {
    const port = Number(targetPort);
    if (!Number.isInteger(port) || port < 1 || port > 65535) { toast.error('Enter a container port between 1 and 65535'); return; }
    if (redirectTo.trim()) {
      try {
        const url = new URL(redirectTo.trim());
        if (!['http:', 'https:'].includes(url.protocol)) throw new Error('scheme');
      } catch {
        toast.error('Forward URL must start with http:// or https://');
        return;
      }
    }
    const headerMap: Record<string, string> = {};
    for (const row of headers) {
      const name = row.name.trim();
      if (!name) continue;
      if (!/^[A-Za-z0-9-]{1,64}$/.test(name)) { toast.error(`Invalid header name "${name}" (letters, digits and hyphens only).`); return; }
      headerMap[name] = row.value.replace(/[\r\n]/g, '');
    }
    setSubmitting(true);
    try {
      const allowlist = ipAllowlistText
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const payload: Record<string, unknown> = {
        target_port: port,
        ssl_enabled: sslEnabled,
        redirect_https: redirectHttps,
        path_prefix: pathPrefix.trim() || null,
        redirect_to: redirectTo.trim() || null,
        health_path: healthPath.trim() || null,
        custom_headers: headerMap,
        dns_target: dnsTarget.trim() || null,
        basic_auth_enabled: basicAuthEnabled,
        rate_limit_avg: rateLimitAvg.trim() ? Number(rateLimitAvg) : null,
        rate_limit_burst: rateLimitBurst.trim() ? Number(rateLimitBurst) : null,
        ip_allowlist: allowlist.length > 0 ? allowlist : null,
        compression_enabled: compressionEnabled,
      };
      if (basicAuthUsername.trim() && basicAuthPassword) {
        payload.basic_auth_username = basicAuthUsername.trim();
        payload.basic_auth_password = basicAuthPassword;
      }
      const res = await domainsApi.update(domain.id, payload);
      onUpdated(res.data as DomainWithExtra, res.message);
    } catch (error) {
      toast.error(domainErrorText(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Settings2 className="size-4 text-primary" /> Edit vhost &amp; HTTPS</DialogTitle>
          <DialogDescription>
            <span className="font-mono text-foreground">{domain.host}</span> → container port {domain.target_port}. Changes are applied to the live container without downtime through Traefik.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Target container port" htmlFor="edit-port" required hint="The port your app listens on inside the container.">
              <Input id="edit-port" type="number" value={targetPort} onChange={(e) => setTargetPort(e.target.value)} />
            </Field>
            <Field label="Path prefix" htmlFor="edit-prefix" hint="Optional. Only route requests below this path (e.g. /app).">
              <Input id="edit-prefix" className="font-mono" placeholder="/" value={pathPrefix} onChange={(e) => setPathPrefix(e.target.value)} />
            </Field>
            <Field label="Forward this domain to" htmlFor="edit-redirect" className="sm:col-span-2" hint="Optional. Redirect all traffic instead of reaching the project.">
              <Input id="edit-redirect" placeholder="https://example.com" value={redirectTo} onChange={(e) => setRedirectTo(e.target.value)} />
            </Field>
            <Field label="Health check path" htmlFor="edit-health" hint="Optional. Traefik checks this path for container health.">
              <Input id="edit-health" className="font-mono" placeholder={domain?.health_path || '/'} value={healthPath} onChange={(e) => setHealthPath(e.target.value)} />
            </Field>
            <Field label="DNS origin target" htmlFor="edit-dns-target" hint="Public IP or hostname of the node. Changing this re-verifies the domain.">
              <Input id="edit-dns-target" className="font-mono" placeholder="203.0.113.10" value={dnsTarget} onChange={(e) => setDnsTarget(e.target.value)} />
            </Field>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-2/40 p-3.5">
              <span><span className="block text-[13px] font-medium">Automatic HTTPS (TLS)</span><span className="block text-xs text-muted-foreground">Let&apos;s Encrypt certificate via Traefik. Disable for HTTP-only.</span></span>
              <Switch checked={sslEnabled} onCheckedChange={setSslEnabled} />
            </label>
            <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-2/40 p-3.5">
              <span><span className="block text-[13px] font-medium">Force HTTPS</span><span className="block text-xs text-muted-foreground">Redirect HTTP traffic to HTTPS when TLS is enabled.</span></span>
              <Switch checked={redirectHttps} onCheckedChange={setRedirectHttps} />
            </label>
          </div>

          <div className="space-y-3 rounded-xl border border-border bg-surface-2/30 p-4">
            <p className="text-[13px] font-semibold">Security &amp; traffic protection (Traefik middlewares)</p>
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-card p-3">
                <span><span className="block text-[12.5px] font-medium">HTTP Basic Auth</span><span className="block text-[11px] text-muted-foreground">{domain?.basic_auth_configured ? 'Credentials stored · toggle or replace below' : 'Require username & password'}</span></span>
                <Switch checked={basicAuthEnabled} onCheckedChange={setBasicAuthEnabled} />
              </label>
              <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-card p-3">
                <span><span className="block text-[12.5px] font-medium">Gzip / Brotli compression</span><span className="block text-[11px] text-muted-foreground">Compress HTTP responses at edge</span></span>
                <Switch checked={compressionEnabled} onCheckedChange={setCompressionEnabled} />
              </label>
            </div>
            {basicAuthEnabled ? (
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Basic Auth username" htmlFor="edit-ba-user" hint={domain?.basic_auth_configured ? 'Leave blank to keep existing credentials.' : 'Required when enabling Basic Auth.'}>
                  <Input id="edit-ba-user" placeholder="admin" autoComplete="off" value={basicAuthUsername} onChange={(e) => setBasicAuthUsername(e.target.value)} />
                </Field>
                <Field label="Basic Auth password" htmlFor="edit-ba-pass">
                  <PasswordInput id="edit-ba-pass" autoComplete="new-password" placeholder={domain?.basic_auth_configured ? '•••••••• (unchanged)' : 'Enter password'} value={basicAuthPassword} onChange={(e) => setBasicAuthPassword(e.target.value)} />
                </Field>
              </div>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Rate limit (req/sec)" htmlFor="edit-rl-avg" hint="Empty = unlimited.">
                <Input id="edit-rl-avg" type="number" min={1} placeholder="e.g. 60" value={rateLimitAvg} onChange={(e) => setRateLimitAvg(e.target.value)} />
              </Field>
              <Field label="Rate burst" htmlFor="edit-rl-burst" hint="Defaults to 2× average.">
                <Input id="edit-rl-burst" type="number" min={1} placeholder="e.g. 120" value={rateLimitBurst} onChange={(e) => setRateLimitBurst(e.target.value)} />
              </Field>
              <Field label="IP allowlist (CIDRs)" htmlFor="edit-ip-allow" hint="Comma-separated, e.g. 1.2.3.4/32">
                <Input id="edit-ip-allow" className="font-mono text-xs" placeholder="Any IP" value={ipAllowlistText} onChange={(e) => setIpAllowlistText(e.target.value)} />
              </Field>
            </div>
          </div>

          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="text-[13px] font-medium">Custom response headers</p>
                <p className="text-xs text-muted-foreground">Add headers Traefik returns with every response for this vhost (for example HSTS, X-Frame-Options or CORS).</p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setHeaders((rows) => {
                    const existing = new Set(rows.map((r) => r.name.toLowerCase()));
                    const presets: HeaderRow[] = [
                      { name: 'Strict-Transport-Security', value: 'max-age=31536000; includeSubDomains' },
                      { name: 'X-Content-Type-Options', value: 'nosniff' },
                      { name: 'X-Frame-Options', value: 'SAMEORIGIN' },
                      { name: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
                    ].filter((p) => !existing.has(p.name.toLowerCase()));
                    return [...rows, ...presets];
                  })}
                >
                  + Security preset
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setHeaders((rows) => {
                    const existing = new Set(rows.map((r) => r.name.toLowerCase()));
                    const cors: HeaderRow[] = [
                      { name: 'Access-Control-Allow-Origin', value: '*' },
                      { name: 'Access-Control-Allow-Methods', value: 'GET, POST, PUT, PATCH, DELETE, OPTIONS' },
                    ].filter((p) => !existing.has(p.name.toLowerCase()));
                    return [...rows, ...cors];
                  })}
                >
                  + CORS
                </Button>
                <Button type="button" variant="secondary" size="xs" onClick={() => setHeaders((rows) => [...rows, { name: '', value: '' }])}><Plus /> Add header</Button>
              </div>
            </div>
            {headers.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">No custom response headers.</p>
            ) : (
              <div className="space-y-2">
                {headers.map((row, index) => (
                  <div key={index} className="grid gap-2 sm:grid-cols-[1fr_1.4fr_auto]">
                    <Input aria-label="Header name" placeholder="X-Frame-Options" className="font-mono text-[12.5px]" value={row.name} onChange={(e) => setHeader(index, 'name', e.target.value)} />
                    <Input aria-label="Header value" placeholder="SAMEORIGIN" className="font-mono text-[12.5px]" value={row.value} onChange={(e) => setHeader(index, 'value', e.target.value)} />
                    <Button type="button" variant="ghost" size="icon" aria-label="Remove header" onClick={() => setHeaders((rows) => rows.filter((_, i) => i !== index))}><Trash2 /></Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button loading={submitting} onClick={() => void submit()}><ShieldCheck /> Save vhost</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* -------------------------------------------------------------------------- */
/* Quick connect domain from a project                                         */
/* -------------------------------------------------------------------------- */

export function ConnectDomainDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  project: { id: string; name: string; port: number; health_path?: string | null; auto_domain_preview?: string | null };
  initialProtocol?: 'https' | 'http';
  onChanged: () => void;
}) {
  if (!props.open) return null;

  return (
    <ConnectDomainDialogContent
      onOpenChange={props.onOpenChange}
      project={props.project}
      initialProtocol={props.initialProtocol ?? 'https'}
      onChanged={props.onChanged}
    />
  );
}

function ConnectDomainDialogContent({
  onOpenChange, project, initialProtocol, onChanged,
}: {
  onOpenChange: (open: boolean) => void;
  project: { id: string; name: string; port: number; health_path?: string | null; auto_domain_preview?: string | null };
  initialProtocol: 'https' | 'http';
  onChanged: () => void;
}) {
  const [host, setHost] = React.useState('');
  const [protocolMode, setProtocolMode] = React.useState<'https' | 'http'>(initialProtocol);
  const [dnsMode, setDnsMode] = React.useState<'manual' | 'cloudflare'>('manual');
  const [accounts, setAccounts] = React.useState<CloudflareAccount[]>([]);
  const [accountId, setAccountId] = React.useState('');
  const [zones, setZones] = React.useState<CloudflareZone[]>([]);
  const [zoneId, setZoneId] = React.useState('');
  const [zonesLoading, setZonesLoading] = React.useState(false);
  const [proxied, setProxied] = React.useState(false);
  const [busy, setBusy] = React.useState<'create' | 'verify' | null>(null);
  const [domain, setDomain] = React.useState<DomainWithExtra | null>(null);
  const [message, setMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    void cloudflareApi.accounts().then((list) => setAccounts(list)).catch(() => undefined);
  }, []);

  const loadZonesForAccount = async (id: string, hostValue = host) => {
    setAccountId(id);
    setZoneId('');
    setZones([]);
    if (!id) return;
    setZonesLoading(true);
    try {
      const list = await cloudflareApi.zones(id);
      setZones(list);
      const clean = hostValue.trim().toLowerCase();
      const match = clean ? list.find((z) => clean === z.name || clean.endsWith(`.${z.name}`)) : undefined;
      if (match) setZoneId(match.id);
      else if (list.length === 1) setZoneId(list[0].id);
    } catch (err) {
      setError(domainErrorText(err));
    } finally {
      setZonesLoading(false);
    }
  };

  const handleDnsModeChange = async (next: 'manual' | 'cloudflare') => {
    setDnsMode(next);
    setError(null);
    if (next === 'cloudflare' && !accountId) {
      const active = accounts.find((a) => a.status === 'active');
      if (active) await loadZonesForAccount(active.id, host);
    }
  };

  const handleHostChange = (value: string) => {
    const lower = value.toLowerCase();
    setHost(lower);
    if (dnsMode === 'cloudflare' && zones.length > 0) {
      const clean = lower.trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      const match = clean ? zones.find((z) => clean === z.name || clean.endsWith(`.${z.name}`)) : undefined;
      if (match) setZoneId(match.id);
    }
  };

  const verify = async (target: DomainWithExtra) => {
    setBusy('verify');
    setError(null);
    try {
      const res = await domainsApi.verify(target.id);
      const verified = res.data as DomainWithExtra;
      setDomain(verified);
      setMessage(res.message);
      onChanged();
      if (verified.verified_at) toast.success('Domain connected', { description: verified.ssl_enabled ? 'HTTPS certificate requested — it activates automatically once issued.' : 'Routing is active over HTTP.' });
      else { toast.info('Still waiting for DNS', { description: 'Update the DNS record and verify again.' }); void refreshDetail(verified.id); }
    } catch (err) {
      const text = domainErrorText(err);
      setError(text);
      try { const fresh = await domainsApi.get(target.id); setDomain(fresh as DomainWithExtra); } catch { /* keep existing */ }
    } finally {
      setBusy(null);
    }
  };

  const refreshDetail = async (id: string) => {
    try { const fresh = await domainsApi.get(id); setDomain(fresh as DomainWithExtra); } catch { /* ignore */ }
  };

  const connect = async () => {
    const value = host.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '');
    if (!value) { setError('Enter a domain such as app.example.com'); return; }
    if (!/^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(value)) { setError('Enter a valid hostname without https:// or path, e.g. app.example.com'); return; }
    if (dnsMode === 'cloudflare' && (!accountId || !zoneId)) { setError('Select a connected Cloudflare account and zone, or switch to Manual DNS.'); return; }
    setBusy('create');
    setError(null);
    setMessage(null);
    try {
      const useHttps = protocolMode === 'https';
      const payload: Record<string, unknown> = {
        project_id: project.id,
        host: value,
        type: value.startsWith('*.') ? 'wildcard' : 'custom',
        target_port: project.port,
        dns_mode: dnsMode,
        ssl_enabled: useHttps,
        redirect_https: useHttps,
        websocket: true,
        health_path: project.health_path || null,
      };
      if (dnsMode === 'cloudflare') {
        payload.cloudflare_account_id = accountId;
        payload.cloudflare_zone_id = zoneId;
        payload.proxied = proxied;
      }
      const res = await domainsApi.create(payload);
      const created = res.data as DomainWithExtra;
      setDomain(created);
      setMessage(res.message);
      onChanged();
      if (created.verified_at) {
        toast.success('Domain connected', { description: created.ssl_enabled ? 'Routing is active and your HTTPS certificate is being requested.' : 'HTTP routing is active (ready for Cloudflare or reverse proxy).' });
      } else {
        toast.info('Domain saved', { description: 'Point its DNS record at this server, then verify again.' });
      }
    } catch (err) {
      setError(domainErrorText(err));
      setBusy(null);
    } finally {
      setBusy(null);
    }
  };

  const activeAccounts = accounts.filter((a) => a.status === 'active');
  const propagation = domain?.propagation;
  const target = propagation?.expected || domain?.dns_target_resolved || (domain?.dns_target ?? '') || 'your server public IP';

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Globe2 className="size-4 text-primary" /> Connect a domain</DialogTitle>
          <DialogDescription>Route a custom or Cloudflare domain to <span className="font-medium text-foreground">{project.name}</span> over automatic HTTPS or plaintext HTTP.</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {!domain ? (
            <>
              <div className="grid gap-2.5 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setProtocolMode('https')}
                  className={`flex items-start gap-3 rounded-xl border p-3.5 text-left transition-all ${protocolMode === 'https' ? 'border-primary bg-primary/[0.06] ring-1 ring-primary/30' : 'border-border bg-surface-2/30 hover:border-border-strong'}`}
                >
                  <span className={`mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg ${protocolMode === 'https' ? 'bg-primary/15 text-primary' : 'bg-surface-2 text-muted-foreground'}`}><Lock className="size-4" /></span>
                  <span>
                    <span className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">HTTPS (Auto SSL) <Badge variant="success" className="px-1.5 py-0 text-[10px]">Recommended</Badge></span>
                    <span className="mt-0.5 block text-[11.5px] leading-snug text-muted-foreground">Traefik issues a free Let&apos;s Encrypt certificate and redirects HTTP → HTTPS. Best for direct domains and Cloudflare Full (Strict).</span>
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setProtocolMode('http')}
                  className={`flex items-start gap-3 rounded-xl border p-3.5 text-left transition-all ${protocolMode === 'http' ? 'border-primary bg-primary/[0.06] ring-1 ring-primary/30' : 'border-border bg-surface-2/30 hover:border-border-strong'}`}
                >
                  <span className={`mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg ${protocolMode === 'http' ? 'bg-primary/15 text-primary' : 'bg-surface-2 text-muted-foreground'}`}><Unlock className="size-4" /></span>
                  <span>
                    <span className="block text-[13px] font-semibold text-foreground">HTTP only (Cloudflare / Proxy)</span>
                    <span className="mt-0.5 block text-[11.5px] leading-snug text-muted-foreground">Serves HTTP on port 80 with no HTTPS redirect loop. Ideal for Cloudflare Flexible SSL, Cloudflare Tunnel, or external proxies.</span>
                  </span>
                </button>
              </div>

              <Field label="Domain or subdomain" htmlFor="connect-domain" required hint="Examples: app.example.com, shop.example.com or www.example.com. No https:// or path.">
                <Input id="connect-domain" className="h-10 font-mono text-[13px]" placeholder="app.example.com" value={host} onChange={(e) => handleHostChange(e.target.value)} autoFocus />
              </Field>

              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="DNS setup" htmlFor="connect-dns-mode" className="sm:col-span-2">
                  <NativeSelect id="connect-dns-mode" value={dnsMode} onChange={(e) => void handleDnsModeChange(e.target.value as 'manual' | 'cloudflare')}>
                    <option value="manual">Manual DNS — point an A/CNAME record at this server</option>
                    <option value="cloudflare">Cloudflare API — create DNS records automatically {activeAccounts.length > 0 ? `(${activeAccounts.length} connected)` : '(connect in Domains → Cloudflare)'}</option>
                  </NativeSelect>
                </Field>
                {dnsMode === 'cloudflare' ? (
                  activeAccounts.length > 0 ? (
                    <>
                      <Field label="Cloudflare account" htmlFor="connect-cf-account" required>
                        <NativeSelect id="connect-cf-account" value={accountId} onChange={(e) => void loadZonesForAccount(e.target.value)}>
                          <option value="">Select account…</option>
                          {activeAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
                        </NativeSelect>
                      </Field>
                      <Field label="Cloudflare zone" htmlFor="connect-cf-zone" required>
                        <NativeSelect id="connect-cf-zone" value={zoneId} onChange={(e) => setZoneId(e.target.value)} disabled={!accountId || zonesLoading}>
                          <option value="">{zonesLoading ? 'Loading zones…' : 'Select zone…'}</option>
                          {zones.map((z) => <option key={z.id} value={z.id}>{z.name}</option>)}
                        </NativeSelect>
                      </Field>
                      <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-2/40 p-3 sm:col-span-2">
                        <span>
                          <span className="flex items-center gap-1.5 text-[13px] font-medium"><Cloud className="size-3.5 text-warning" /> Proxy through Cloudflare (Orange cloud)</span>
                          <span className="block text-[11.5px] text-muted-foreground">
                            {protocolMode === 'http'
                              ? 'HTTP origin mode selected — set Cloudflare SSL/TLS to Flexible, or switch to HTTPS mode for Full (Strict).'
                              : 'HTTPS origin mode selected — set Cloudflare SSL/TLS to Full (Strict) once the certificate is issued.'}
                          </span>
                        </span>
                        <Switch checked={proxied} onCheckedChange={setProxied} />
                      </label>
                    </>
                  ) : (
                    <div className="rounded-xl border border-warning/25 bg-warning/[0.06] px-3.5 py-3 text-xs leading-relaxed text-warning sm:col-span-2">
                      No active Cloudflare API account connected yet. Add a scoped API token under <Link href="/domains" className="font-medium underline">Domains → Cloudflare DNS</Link>, or use Manual DNS.
                    </div>
                  )
                ) : null}
              </div>

              <div className="rounded-xl border border-border bg-surface-2/40 p-3.5 text-xs leading-relaxed text-muted-foreground">
                <p className="flex items-center gap-1.5 font-medium text-foreground"><ShieldCheck className="size-3.5 text-success" /> What happens automatically</p>
                <ul className="mt-1.5 space-y-1">
                  <li>• Traefik routes <span className="font-mono text-foreground">{protocolMode}://{host || 'your-domain.com'}</span> to container port <span className="font-mono text-foreground">{project.port}</span>.</li>
                  {protocolMode === 'https' ? (
                    <li>• HTTP redirects to HTTPS and Let&apos;s Encrypt issues the TLS certificate automatically.</li>
                  ) : (
                    <li>• Served over HTTP (port 80) with redirect-to-HTTPS disabled so Cloudflare Flexible / reverse proxies never hit a redirect loop.</li>
                  )}
                  <li>• WebSockets are enabled and you can edit headers, rate limits, Basic Auth, or Custom SSL later.</li>
                </ul>
              </div>
              {error ? <div className="flex items-start gap-2.5 rounded-xl border border-danger/25 bg-danger/[0.06] px-3.5 py-3 text-[13px] leading-relaxed text-danger"><AlertTriangle className="mt-0.5 size-4 shrink-0" /><span>{error}</span></div> : null}
            </>
          ) : domain.verified_at ? (
            <div className="space-y-4">
              <div className="flex items-start gap-3 rounded-xl border border-success/25 bg-success/[0.06] p-4">
                <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-success" />
                <div className="min-w-0">
                  <p className="text-[13.5px] font-medium text-foreground">Domain connected</p>
                  <p className="mt-0.5 break-all font-mono text-xs text-foreground/80">{domain.ssl_enabled ? 'https' : 'http'}://{domain.host}</p>
                  <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">{message || (domain.ssl_enabled ? 'Routing is active. Your HTTPS certificate is requested automatically and activates once issued.' : 'HTTP routing is active and ready for Cloudflare or direct traffic.')}</p>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 text-xs">
                {certBadge(domain)}
                {domain.ssl_enabled ? <span className="text-muted-foreground">Certificate status updates automatically as soon as Let&apos;s Encrypt finishes.</span> : <span className="text-muted-foreground">HTTP-only origin (no HTTPS redirect loop).</span>}
              </div>
              <div className="rounded-xl border border-border bg-surface-2/40 p-3.5 text-xs leading-relaxed text-muted-foreground">
                Want to tweak the vhost? Use <span className="font-medium text-foreground">Edit vhost</span> on the Domains page to change the port, redirects, path prefix, headers, Custom SSL, or HTTPS mode.
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex items-start gap-3 rounded-xl border border-warning/25 bg-warning/[0.06] p-4">
                <AlertTriangle className="mt-0.5 size-5 shrink-0 text-warning" />
                <div className="min-w-0">
                  <p className="text-[13.5px] font-medium text-foreground">Domain saved — DNS is not pointing here yet</p>
                  <p className="mt-0.5 break-all font-mono text-xs text-foreground/80">{domain.host}</p>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{error || message || 'Update the DNS record below and verify again.'}</p>
                </div>
              </div>
              <div className="overflow-hidden rounded-xl border border-border">
                <div className="grid grid-cols-[64px_1fr_1fr] gap-2 bg-surface-2/60 px-3 py-2 text-[10.5px] font-semibold uppercase tracking-wider text-muted-foreground"><span>Type</span><span>Name</span><span>Value</span></div>
                <div className="grid grid-cols-[64px_1fr_1fr] items-center gap-2 border-t border-border px-3 py-2.5 text-xs">
                  <Badge variant="secondary">A</Badge>
                  <code className="break-all font-mono">{domain.host.replace(/^\*\./, '')}</code>
                  <div className="flex min-w-0 items-center gap-1"><code className="break-all font-mono">{target}</code><CopyButton value={target} /></div>
                </div>
                {propagation ? (
                  <div className="grid grid-cols-[64px_1fr_1fr] items-center gap-2 border-t border-border px-3 py-2.5 text-xs">
                    <Badge variant="secondary">TXT</Badge>
                    <code className="break-all font-mono">{propagation.txt_name}</code>
                    <div className="flex min-w-0 items-center gap-1"><code className="break-all font-mono">{propagation.txt_value}</code><CopyButton value={propagation.txt_value} /></div>
                  </div>
                ) : null}
              </div>
              <p className="text-xs leading-relaxed text-muted-foreground">The A record is all you need — the TXT record is optional when the hostname resolves to this server. DNS can take a few minutes to propagate.</p>
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          {!domain ? (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
              <Button loading={busy !== null} disabled={!host.trim() || (dnsMode === 'cloudflare' && (!accountId || !zoneId))} onClick={() => void connect()}>
                {protocolMode === 'https' ? <><Lock /> Connect &amp; enable HTTPS</> : <><Globe2 /> Connect over HTTP</>}
              </Button>
            </>
          ) : domain.verified_at ? (
            <>
              <Button variant="secondary" asChild><Link href="/domains"><Settings2 /> Manage domains</Link></Button>
              <Button onClick={() => onOpenChange(false)}>Done</Button>
            </>
          ) : (
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)}>Close</Button>
              <Button variant="secondary" asChild><Link href="/domains"><Settings2 /> Open domains</Link></Button>
              <Button loading={busy === 'verify'} onClick={() => void verify(domain)}><RefreshCw /> Verify again</Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

