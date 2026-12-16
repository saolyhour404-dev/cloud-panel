'use client';

import * as React from 'react';
import Link from 'next/link';
import { toast } from 'sonner';
import {
  AlertTriangle, CheckCircle2, Cloud, Code2, FileCode2, Globe2, Loader2, Lock, Plus, RefreshCw, Route, Settings2, ShieldAlert, ShieldCheck, Trash2, Unlock, Upload,
} from 'lucide-react';
import { cn, formatDate, getErrorMessage, relativeTime } from '@cloud-panel/shared';
import type { CloudflareAccount, CloudflareZone, Domain, DomainProxyRoute, LiveSslCheck, Project } from '@cloud-panel/types';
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
type ProxyRouteRow = {
  path: string;
  target: string;
  read_timeout: string;
  strip_prefix: boolean;
  pass_host_header: boolean;
};

export function parseNginxVhostConfig(raw: string, primaryHost: string): {
  aliases: string[];
  ssl_enabled?: boolean;
  redirect_https?: boolean;
  proxy_routes: ProxyRouteRow[];
  custom_headers: HeaderRow[];
} {
  const aliases: string[] = [];
  const serverNameMatch = raw.match(/server_name\s+([^;]+);/i);
  if (serverNameMatch) {
    const primary = primaryHost.trim().toLowerCase();
    for (const token of serverNameMatch[1].trim().split(/\s+/)) {
      const clean = token.trim().toLowerCase().replace(/\.$/, '');
      if (clean && clean !== '_' && clean !== primary && !aliases.includes(clean) && /^(\*\.)?([a-z0-9-]+\.)+[a-z][a-z0-9-]{1,62}$/.test(clean)) {
        aliases.push(clean);
      }
    }
  }

  const hasSsl = /\blisten\s+(?:\[::\]:)?443\b|\bssl_certificate\b|\{\{ssl_certificate\}\}/i.test(raw);
  const hasHttpsRedirect = /if\s*\(\s*\$scheme\s*!=\s*["']?https["']?\s*\)|return\s+30[1278]\s+https:\/\//i.test(raw);

  const proxy_routes: ProxyRouteRow[] = [];
  const locRegex = /location\s+(?:(\^~|=|~\*|~)\s+)?([^\s{]+)\s*\{([^}]*)\}/gi;
  let m: RegExpExecArray | null;
  while ((m = locRegex.exec(raw)) !== null) {
    const locPath = m[2].trim();
    const body = m[3];
    const passMatch = body.match(/proxy_pass\s+(https?:\/\/[^\s;]+)\s*;/i);
    if (!passMatch) continue;
    if (!locPath.startsWith('/')) continue;
    const timeoutMatch = body.match(/proxy_read_timeout\s+(\d+)\s*s?\s*;/i);
    const hasHostHeader = !/proxy_set_header\s+Host\s+/i.test(body) || /proxy_set_header\s+Host\s+\$host/i.test(body);
    const target = passMatch[1].replace(/\/+$/, '');
    if (!proxy_routes.some((r) => r.path === locPath)) {
      proxy_routes.push({
        path: locPath,
        target,
        read_timeout: timeoutMatch ? timeoutMatch[1] : '120',
        strip_prefix: false,
        pass_host_header: hasHostHeader,
      });
    }
  }

  const custom_headers: HeaderRow[] = [];
  const headerRegex = /add_header\s+([A-Za-z0-9-]+)\s+["']?([^;"'\n]+)["']?(?:\s+always)?\s*;/gi;
  while ((m = headerRegex.exec(raw)) !== null) {
    const name = m[1].trim();
    const value = m[2].trim();
    if (name && !custom_headers.some((h) => h.name.toLowerCase() === name.toLowerCase())) {
      custom_headers.push({ name, value });
    }
  }

  return {
    aliases,
    ssl_enabled: hasSsl ? true : undefined,
    redirect_https: hasHttpsRedirect ? true : undefined,
    proxy_routes,
    custom_headers,
  };
}

function buildVhostPreview(opts: {
  host: string;
  aliases: string[];
  targetPort: string;
  sslEnabled: boolean;
  redirectHttps: boolean;
  hasCustomSsl?: boolean;
  proxyRoutes: ProxyRouteRow[];
  headers: HeaderRow[];
}): string {
  const names = [opts.host, ...opts.aliases].filter(Boolean).join(' ');
  const lines: string[] = ['server {', '  listen 80;', '  listen [::]:80;'];
  if (opts.sslEnabled) {
    lines.push('  listen 443 ssl http2;', '  listen [::]:443 ssl http2;');
    lines.push(opts.hasCustomSsl ? '  # SSL: Imported custom certificate (Traefik dynamic TLS)' : '  # SSL: Automatic Let\'s Encrypt (Traefik ACME)');
  }
  lines.push(`  server_name ${names};`);
  if (opts.sslEnabled && opts.redirectHttps) {
    lines.push('', '  if ($scheme != "https") {', '    rewrite ^ https://$host$request_uri permanent;', '  }');
  }
  for (const h of opts.headers) {
    if (h.name.trim()) lines.push(`  add_header ${h.name.trim()} "${h.value.trim()}";`);
  }
  for (const r of opts.proxyRoutes) {
    if (!r.path.trim() || !r.target.trim()) continue;
    lines.push('', `  location ^~ ${r.path.trim()} {`, `    proxy_pass ${r.target.trim()};`, '    proxy_http_version 1.1;');
    if (r.pass_host_header) lines.push('    proxy_set_header Host $host;');
    lines.push(
      '    proxy_set_header X-Real-IP $remote_addr;',
      '    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
      '    proxy_set_header X-Forwarded-Proto $scheme;',
      `    proxy_read_timeout ${Number(r.read_timeout) || 120}s;`,
      '  }',
    );
  }
  lines.push('', '  location / {', `    # Routed via Traefik to project container port ${opts.targetPort || '8080'}`, '  }', '}');
  return lines.join('\n');
}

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
  const [aliasesText, setAliasesText] = React.useState(() => (domain.aliases || []).join(', '));
  const [sslEnabled, setSslEnabled] = React.useState(() => Boolean(domain.ssl_enabled));
  const [redirectHttps, setRedirectHttps] = React.useState(() => Boolean(domain.redirect_https));
  const [pathPrefix, setPathPrefix] = React.useState(() => domain.path_prefix || '');
  const [redirectTo, setRedirectTo] = React.useState(() => domain.redirect_to || '');
  const [healthPath, setHealthPath] = React.useState(() => domain.health_path || '');
  const [dnsTarget, setDnsTarget] = React.useState(() => domain.dns_target || '');
  const [proxyRoutes, setProxyRoutes] = React.useState<ProxyRouteRow[]>(() =>
    (domain.proxy_routes || []).map((r: DomainProxyRoute) => ({
      path: r.path || '',
      target: r.target || '',
      read_timeout: String(r.read_timeout ?? 120),
      strip_prefix: Boolean(r.strip_prefix),
      pass_host_header: r.pass_host_header !== false,
    })),
  );
  const [headers, setHeaders] = React.useState<HeaderRow[]>(() => Object.entries(domain.custom_headers || {}).map(([name, value]) => ({ name, value: String(value) })));
  const [basicAuthEnabled, setBasicAuthEnabled] = React.useState(() => Boolean(domain.basic_auth_enabled));
  const [basicAuthUsername, setBasicAuthUsername] = React.useState('');
  const [basicAuthPassword, setBasicAuthPassword] = React.useState('');
  const [rateLimitAvg, setRateLimitAvg] = React.useState(() => domain.rate_limit_avg ? String(domain.rate_limit_avg) : '');
  const [rateLimitBurst, setRateLimitBurst] = React.useState(() => domain.rate_limit_burst ? String(domain.rate_limit_burst) : '');
  const [ipAllowlistText, setIpAllowlistText] = React.useState(() => (domain.ip_allowlist || []).join(', '));
  const [compressionEnabled, setCompressionEnabled] = React.useState(() => Boolean(domain.compression_enabled));
  const [importOpen, setImportOpen] = React.useState(false);
  const [nginxImportText, setNginxImportText] = React.useState('');
  const [previewOpen, setPreviewOpen] = React.useState(false);
  const [submitting, setSubmitting] = React.useState(false);

  const setHeader = (index: number, key: keyof HeaderRow, value: string) => setHeaders((rows) => rows.map((row, i) => (i === index ? { ...row, [key]: value } : row)));
  const setProxyRoute = <K extends keyof ProxyRouteRow>(index: number, key: K, value: ProxyRouteRow[K]) =>
    setProxyRoutes((rows) => rows.map((row, i) => (i === index ? { ...row, [key]: value } : row)));

  const parsedAliases = React.useMemo(
    () => aliasesText.split(/[\s,]+/).map((s) => s.trim().toLowerCase().replace(/\.$/, '')).filter((s) => Boolean(s) && s !== domain.host),
    [aliasesText, domain.host],
  );

  const applyNginxImport = () => {
    if (!nginxImportText.trim()) { toast.error('Paste an Nginx server { ... } block first'); return; }
    const parsed = parseNginxVhostConfig(nginxImportText, domain.host);
    if (parsed.aliases.length > 0) {
      const merged = Array.from(new Set([...parsedAliases, ...parsed.aliases]));
      setAliasesText(merged.join(', '));
    }
    if (parsed.ssl_enabled !== undefined) setSslEnabled(parsed.ssl_enabled);
    if (parsed.redirect_https !== undefined) setRedirectHttps(parsed.redirect_https);
    if (parsed.proxy_routes.length > 0) {
      setProxyRoutes((prev) => {
        const next = [...prev];
        for (const r of parsed.proxy_routes) {
          const idx = next.findIndex((item) => item.path === r.path);
          if (idx >= 0) next[idx] = r;
          else next.push(r);
        }
        return next;
      });
    }
    if (parsed.custom_headers.length > 0) {
      setHeaders((prev) => {
        const existing = new Set(prev.map((h) => h.name.toLowerCase()));
        return [...prev, ...parsed.custom_headers.filter((h) => !existing.has(h.name.toLowerCase()))];
      });
    }
    const parts: string[] = [];
    if (parsed.aliases.length) parts.push(`${parsed.aliases.length} alias(es)`);
    if (parsed.proxy_routes.length) parts.push(`${parsed.proxy_routes.length} proxy location(s)`);
    if (parsed.custom_headers.length) parts.push(`${parsed.custom_headers.length} header(s)`);
    toast.success('Parsed Nginx VHost config', {
      description: parts.length ? `Imported ${parts.join(', ')}. Review and click Save vhost.` : 'Applied HTTPS/redirect settings. Review and click Save vhost.',
    });
    setImportOpen(false);
  };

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
    const cleanProxyRoutes: DomainProxyRoute[] = [];
    for (const row of proxyRoutes) {
      const p = row.path.trim();
      const t = row.target.trim();
      if (!p && !t) continue;
      if (!p.startsWith('/')) { toast.error(`Proxy path "${p}" must start with / (e.g. /api/)`); return; }
      try {
        const u = new URL(t);
        if (!['http:', 'https:'].includes(u.protocol)) throw new Error('scheme');
      } catch {
        toast.error(`Proxy target "${t}" must be a valid http:// or https:// URL (e.g. http://167.254.241.39:50295)`);
        return;
      }
      const timeout = Number(row.read_timeout || 120);
      if (!Number.isInteger(timeout) || timeout < 1 || timeout > 3600) { toast.error('Read timeout must be between 1 and 3600 seconds'); return; }
      cleanProxyRoutes.push({
        path: p,
        target: t.replace(/\/+$/, ''),
        read_timeout: timeout,
        strip_prefix: row.strip_prefix,
        pass_host_header: row.pass_host_header,
        websocket: true,
      });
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
        aliases: parsedAliases,
        target_port: port,
        ssl_enabled: sslEnabled,
        redirect_https: redirectHttps,
        path_prefix: pathPrefix.trim() || null,
        proxy_routes: cleanProxyRoutes,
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
      <DialogContent size="xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <div>
              <DialogTitle className="flex items-center gap-2"><Settings2 className="size-4 text-primary" /> Edit vhost &amp; HTTPS</DialogTitle>
              <DialogDescription>
                <span className="font-mono text-foreground">{domain.host}</span> → container port {domain.target_port}. Changes apply live via Traefik without downtime.
              </DialogDescription>
            </div>
            <div className="flex items-center gap-1.5">
              <Button type="button" variant="secondary" size="xs" onClick={() => setImportOpen((v) => !v)}>
                <FileCode2 className="size-3.5" /> {importOpen ? 'Hide Nginx import' : 'Import Nginx VHost'}
              </Button>
              <Button type="button" variant="ghost" size="xs" onClick={() => setPreviewOpen((v) => !v)}>
                <Code2 className="size-3.5" /> {previewOpen ? 'Hide preview' : 'Preview config'}
              </Button>
            </div>
          </div>
        </DialogHeader>
        <DialogBody className="space-y-5">
          {importOpen ? (
            <div className="space-y-2.5 rounded-xl border border-primary/25 bg-primary/[0.04] p-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-[13px] font-semibold">Import from Nginx / CloudPanel VHost</p>
                  <p className="text-xs text-muted-foreground">Paste an Nginx <code className="font-mono">server {'{ ... }'}</code> block to auto-fill aliases, HTTPS redirect, <code className="font-mono">location /api/ {'{ proxy_pass ... }'}</code> routes, timeouts, and headers.</p>
                </div>
              </div>
              <Textarea
                rows={7}
                className="font-mono text-[11.5px]"
                placeholder={'server {\n  server_name example.com www.example.com;\n  location ^~ /api/ {\n    proxy_pass http://167.254.241.39:50295;\n    proxy_read_timeout 120s;\n  }\n}'}
                value={nginxImportText}
                onChange={(e) => setNginxImportText(e.target.value)}
              />
              <div className="flex justify-end gap-2">
                <Button type="button" variant="ghost" size="xs" onClick={() => setImportOpen(false)}>Cancel</Button>
                <Button type="button" size="xs" onClick={applyNginxImport}>Parse &amp; apply to form</Button>
              </div>
            </div>
          ) : null}

          {previewOpen ? (
            <div className="space-y-2 rounded-xl border border-border bg-surface-2/40 p-3.5">
              <div className="flex items-center justify-between">
                <p className="text-xs font-semibold text-foreground">Effective VHost summary (Nginx-equivalent view)</p>
                <CopyButton value={buildVhostPreview({ host: domain.host, aliases: parsedAliases, targetPort, sslEnabled, redirectHttps, hasCustomSsl: domain.has_custom_ssl, proxyRoutes, headers })} />
              </div>
              <pre className="max-h-56 overflow-auto rounded-lg border border-border bg-card p-3 font-mono text-[11px] leading-relaxed text-foreground/90">
                {buildVhostPreview({ host: domain.host, aliases: parsedAliases, targetPort, sslEnabled, redirectHttps, hasCustomSsl: domain.has_custom_ssl, proxyRoutes, headers })}
              </pre>
            </div>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Target container port" htmlFor="edit-port" required hint="The port your app listens on inside the container.">
              <Input id="edit-port" type="number" value={targetPort} onChange={(e) => setTargetPort(e.target.value)} />
            </Field>
            <Field label="Path prefix" htmlFor="edit-prefix" hint="Optional. Only route requests below this path (e.g. /app).">
              <Input id="edit-prefix" className="font-mono" placeholder="/" value={pathPrefix} onChange={(e) => setPathPrefix(e.target.value)} />
            </Field>
            <Field label="Domain aliases (server_name)" htmlFor="edit-aliases" className="sm:col-span-2" hint="Optional comma or space-separated extra hostnames served by this same vhost (e.g. www.ksnrscanner.com). Make sure DNS points here too.">
              <Input id="edit-aliases" className="font-mono text-[12.5px]" placeholder={`www.${domain.host.replace(/^www\./, '')}`} value={aliasesText} onChange={(e) => setAliasesText(e.target.value)} />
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
              <span><span className="block text-[13px] font-medium">Automatic HTTPS (TLS)</span><span className="block text-xs text-muted-foreground">{domain.has_custom_ssl ? 'Using imported custom certificate. Disable for HTTP-only.' : 'Let\'s Encrypt certificate via Traefik. Disable for HTTP-only.'}</span></span>
              <Switch checked={sslEnabled} onCheckedChange={setSslEnabled} />
            </label>
            <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-2/40 p-3.5">
              <span><span className="block text-[13px] font-medium">Force HTTPS</span><span className="block text-xs text-muted-foreground">Redirect HTTP traffic to HTTPS when TLS is enabled.</span></span>
              <Switch checked={redirectHttps} onCheckedChange={setRedirectHttps} />
            </label>
          </div>

          {/* Path-based Reverse Proxy Locations */}
          <div className="space-y-3 rounded-xl border border-border bg-surface-2/30 p-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <p className="flex items-center gap-1.5 text-[13px] font-semibold"><Route className="size-3.5 text-primary" /> Path reverse proxy locations (<code className="font-mono text-xs">proxy_pass</code>)</p>
                <p className="text-xs text-muted-foreground">Forward specific paths (like <code className="font-mono">/api/</code>) to an external IP:port or backend service while <code className="font-mono">/</code> stays on this project.</p>
              </div>
              <div className="flex flex-wrap gap-1.5">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  onClick={() => setProxyRoutes((rows) => [...rows, { path: '/api/', target: 'http://127.0.0.1:8000', read_timeout: '120', strip_prefix: false, pass_host_header: true }])}
                >
                  + /api/ preset
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="xs"
                  onClick={() => setProxyRoutes((rows) => [...rows, { path: '', target: '', read_timeout: '120', strip_prefix: false, pass_host_header: true }])}
                >
                  <Plus /> Add location
                </Button>
              </div>
            </div>
            {proxyRoutes.length === 0 ? (
              <p className="rounded-xl border border-dashed border-border px-3 py-4 text-center text-xs text-muted-foreground">No custom proxy locations. All paths route directly to container port {targetPort || domain.target_port}.</p>
            ) : (
              <div className="space-y-2.5">
                {proxyRoutes.map((row, index) => (
                  <div key={index} className="space-y-2.5 rounded-xl border border-border bg-card p-3">
                    <div className="grid gap-2 sm:grid-cols-[0.7fr_1.4fr_0.45fr_auto]">
                      <Input aria-label="Location path" placeholder="/api/" className="font-mono text-[12.5px]" value={row.path} onChange={(e) => setProxyRoute(index, 'path', e.target.value)} />
                      <Input aria-label="Proxy target URL" placeholder="http://167.254.241.39:50295" className="font-mono text-[12.5px]" value={row.target} onChange={(e) => setProxyRoute(index, 'target', e.target.value)} />
                      <Input aria-label="Read timeout seconds" type="number" min={1} max={3600} placeholder="120s" className="font-mono text-[12.5px]" value={row.read_timeout} onChange={(e) => setProxyRoute(index, 'read_timeout', e.target.value)} />
                      <Button type="button" variant="ghost" size="icon" aria-label="Remove location" onClick={() => setProxyRoutes((rows) => rows.filter((_, i) => i !== index))}><Trash2 /></Button>
                    </div>
                    <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
                      <label className="flex items-center gap-2">
                        <Switch checked={row.pass_host_header} onCheckedChange={(v) => setProxyRoute(index, 'pass_host_header', v)} />
                        <span>Preserve <code className="font-mono">Host</code> header</span>
                      </label>
                      <label className="flex items-center gap-2">
                        <Switch checked={row.strip_prefix} onCheckedChange={(v) => setProxyRoute(index, 'strip_prefix', v)} />
                        <span>Strip path prefix before proxying</span>
                      </label>
                      <span className="ml-auto font-mono text-[11px]">Timeout: {Number(row.read_timeout) || 120}s</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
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

/* -------------------------------------------------------------------------- */
/* SSL Certificate Manager (Let's Encrypt + Import Custom Certificate)         */
/* -------------------------------------------------------------------------- */

export function SslCertificateDialog({
  domain,
  open,
  onOpenChange,
  onChanged,
  initialLiveSsl = null,
}: {
  domain: DomainWithExtra | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onChanged: (updated?: DomainWithExtra) => void;
  initialLiveSsl?: LiveSslCheck | null;
}) {
  if (!open || !domain) return null;

  return (
    <SslCertificateDialogContent
      key={domain.id}
      domain={domain}
      onOpenChange={onOpenChange}
      onChanged={onChanged}
      initialLiveSsl={initialLiveSsl}
    />
  );
}

function SslCertificateDialogContent({
  domain: initialDomain,
  onOpenChange,
  onChanged,
  initialLiveSsl,
}: {
  domain: DomainWithExtra;
  onOpenChange: (open: boolean) => void;
  onChanged: (updated?: DomainWithExtra) => void;
  initialLiveSsl: LiveSslCheck | null;
}) {
  const [localDomain, setLocalDomain] = React.useState<DomainWithExtra | null>(null);
  const [mode, setMode] = React.useState<'letsencrypt' | 'import'>(() => (initialDomain.has_custom_ssl ? 'import' : 'letsencrypt'));
  const [localLiveSsl, setLocalLiveSsl] = React.useState<LiveSslCheck | null>(null);
  const [certPem, setCertPem] = React.useState('');
  const [keyPem, setKeyPem] = React.useState('');
  const [caBundlePem, setCaBundlePem] = React.useState('');
  const [busy, setBusy] = React.useState<'issue' | 'verify' | 'save-custom' | 'clear-custom' | null>(null);

  const domain = localDomain ?? initialDomain;
  const liveSsl = localLiveSsl ?? initialLiveSsl;

  const readFileInto = (file: File | undefined, setter: (val: string) => void, label: string) => {
    if (!file) return;
    if (file.size > 128 * 1024) {
      toast.error(`${label} file is too large (max 128 KB).`);
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setter(String(reader.result || ''));
      toast.success(`Loaded ${file.name}`);
    };
    reader.onerror = () => toast.error(`Could not read ${file.name}`);
    reader.readAsText(file);
  };

  const handleIssueLetsEncrypt = async (switchFromCustom = false) => {
    setBusy('issue');
    try {
      const res = await domainsApi.issueSsl(domain.id, { use_letsencrypt: switchFromCustom });
      toast.success(switchFromCustom ? 'Switched to Let\'s Encrypt' : 'SSL certificate requested', {
        description: res.message,
        duration: 6000,
      });
      if (res.data.domain) {
        setLocalDomain(res.data.domain as DomainWithExtra);
        onChanged(res.data.domain as DomainWithExtra);
      } else {
        onChanged();
      }
      setLocalLiveSsl(res.data.live_ssl ?? null);
      if (switchFromCustom) setMode('letsencrypt');
    } catch (error) {
      toast.error(domainErrorText(error));
    } finally {
      setBusy(null);
    }
  };

  const handleVerifyLive = async () => {
    setBusy('verify');
    try {
      const res = await domainsApi.verifySsl(domain.id);
      if (res.data.live_ssl?.valid) {
        toast.success('SSL verified', { description: res.message, duration: 6000 });
      } else {
        toast.info('SSL verification check', { description: res.message, duration: 6000 });
      }
      if (res.data.domain) {
        setLocalDomain(res.data.domain as DomainWithExtra);
        onChanged(res.data.domain as DomainWithExtra);
      } else {
        onChanged();
      }
      setLocalLiveSsl(res.data.live_ssl ?? null);
    } catch (error) {
      toast.error(domainErrorText(error));
    } finally {
      setBusy(null);
    }
  };

  const handleImportCustom = async () => {
    if (!certPem.trim() || !keyPem.trim()) {
      toast.error('Provide both a Certificate PEM and a Private Key PEM.');
      return;
    }
    setBusy('save-custom');
    try {
      const res = await domainsApi.saveCustomSsl(domain.id, {
        certificate: certPem.trim(),
        private_key: keyPem.trim(),
        ca_bundle: caBundlePem.trim() || undefined,
      });
      toast.success('Custom SSL certificate installed', { description: res.message, duration: 6000 });
      const updated = res.data as DomainWithExtra;
      setLocalDomain(updated);
      setCertPem('');
      setKeyPem('');
      setCaBundlePem('');
      onChanged(updated);
    } catch (error) {
      toast.error(domainErrorText(error));
    } finally {
      setBusy(null);
    }
  };

  const handleClearCustom = async () => {
    setBusy('clear-custom');
    try {
      const res = await domainsApi.saveCustomSsl(domain.id, { clear: true });
      toast.success('Custom certificate removed', { description: res.message });
      const updated = res.data as DomainWithExtra;
      setLocalDomain(updated);
      setMode('letsencrypt');
      onChanged(updated);
    } catch (error) {
      toast.error(domainErrorText(error));
    } finally {
      setBusy(null);
    }
  };

  const hosts = [domain.host, ...(domain.aliases || [])];

  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Lock className="size-4 text-primary" /> SSL Certificate Manager</DialogTitle>
          <DialogDescription>
            <span className="font-mono text-foreground">{hosts.join(', ')}</span> · Issue a free Let&apos;s Encrypt certificate or import your own X.509 PEM certificate &amp; private key.
          </DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-4">
          {/* Summary header */}
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface-2/40 p-4">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-sm font-medium">{domain.host}</span>
                {certBadge(domain)}
                {domain.has_custom_ssl ? <Badge variant="purple" className="px-1.5 py-0 text-[10px]">Imported Cert</Badge> : domain.ssl_enabled ? <Badge variant="info" className="px-1.5 py-0 text-[10px]">Let&apos;s Encrypt</Badge> : null}
              </div>
              <p className="text-xs text-muted-foreground">
                {domain.certificate?.issuer ? `Issuer: ${domain.certificate.issuer}` : 'No certificate active yet'}
                {domain.certificate?.expires_at ? ` · Expires ${formatDate(domain.certificate.expires_at, false)} (${domain.certificate.days_remaining ?? '—'} days left)` : ''}
              </p>
            </div>
            <Button size="sm" variant="secondary" disabled={!domain.ssl_enabled} loading={busy === 'verify'} onClick={() => void handleVerifyLive()}>
              <ShieldCheck /> Verify Live TLS
            </Button>
          </div>

          {domain.certificate?.error_message ? (
            <div className="flex items-start gap-2.5 rounded-xl border border-danger/25 bg-danger/[0.06] px-4 py-3 text-xs leading-relaxed text-danger">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" />
              <span>{domain.certificate.error_message}</span>
            </div>
          ) : null}

          {/* Mode selector: Let's Encrypt vs Import Certificate */}
          <div className="grid gap-2.5 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => setMode('letsencrypt')}
              className={cn(
                'flex items-start gap-3 rounded-xl border p-3.5 text-left transition-all',
                mode === 'letsencrypt' ? 'border-primary bg-primary/[0.06] ring-1 ring-primary/30' : 'border-border bg-surface-2/30 hover:border-border-strong',
              )}
            >
              <span className={cn('mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg', mode === 'letsencrypt' ? 'bg-primary/15 text-primary' : 'bg-surface-2 text-muted-foreground')}>
                <ShieldCheck className="size-4" />
              </span>
              <span>
                <span className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">Let&apos;s Encrypt (Auto SSL)</span>
                <span className="mt-0.5 block text-[11.5px] leading-snug text-muted-foreground">Free trusted certificate issued &amp; auto-renewed by Traefik ({domain.host.startsWith('*.') ? 'Cloudflare DNS-01' : 'HTTP-01'}).</span>
              </span>
            </button>
            <button
              type="button"
              onClick={() => setMode('import')}
              className={cn(
                'flex items-start gap-3 rounded-xl border p-3.5 text-left transition-all',
                mode === 'import' ? 'border-primary bg-primary/[0.06] ring-1 ring-primary/30' : 'border-border bg-surface-2/30 hover:border-border-strong',
              )}
            >
              <span className={cn('mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg', mode === 'import' ? 'bg-primary/15 text-primary' : 'bg-surface-2 text-muted-foreground')}>
                <Upload className="size-4" />
              </span>
              <span>
                <span className="flex items-center gap-1.5 text-[13px] font-semibold text-foreground">Import Certificate</span>
                <span className="mt-0.5 block text-[11.5px] leading-snug text-muted-foreground">Upload or paste your own PEM certificate &amp; private key (Cloudflare Origin CA, Sectigo, DigiCert, etc.).</span>
              </span>
            </button>
          </div>

          {mode === 'letsencrypt' ? (
            <div className="space-y-3 rounded-xl border border-border bg-surface/50 p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="text-[13px] font-semibold text-foreground">Automatic Let&apos;s Encrypt Certificate</p>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    Status: <span className="font-mono text-foreground">{domain.certificate?.status || 'not requested'}</span>
                    {' · '}Renewal: <span className="font-mono text-foreground">{domain.certificate?.renewal_status || 'idle'}</span>
                    {domain.certificate?.last_checked_at ? ` · Checked ${relativeTime(domain.certificate.last_checked_at)}` : ''}
                  </p>
                  {domain.certificate?.domains?.length ? (
                    <p className="mt-1 text-xs text-muted-foreground">Covered hosts: <span className="font-mono text-foreground">{domain.certificate.domains.join(', ')}</span></p>
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-2">
                  {domain.has_custom_ssl ? (
                    <Button size="sm" loading={busy === 'issue'} onClick={() => void handleIssueLetsEncrypt(true)}>
                      <Lock /> Switch to Let&apos;s Encrypt &amp; Issue
                    </Button>
                  ) : (
                    <Button size="sm" loading={busy === 'issue'} onClick={() => void handleIssueLetsEncrypt(false)}>
                      <Lock /> {domain.certificate?.status === 'active' ? 'Renew / Sync Let\'s Encrypt' : 'Issue Let\'s Encrypt Cert'}
                    </Button>
                  )}
                </div>
              </div>
              {domain.has_custom_ssl ? (
                <p className="rounded-lg border border-warning/25 bg-warning/[0.06] px-3 py-2 text-xs text-warning">
                  This domain is currently serving an imported custom certificate. Click <strong>Switch to Let&apos;s Encrypt &amp; Issue</strong> to remove the custom certificate and request a free Let&apos;s Encrypt certificate instead.
                </p>
              ) : (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  Make sure DNS for <span className="font-mono text-foreground">{hosts.join(', ')}</span> points to this server and ports 80/443 are reachable. Traefik renews Let&apos;s Encrypt certificates automatically before expiration.
                </p>
              )}
            </div>
          ) : (
            <div className="space-y-3 rounded-xl border border-border bg-surface/50 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-[13px] font-semibold text-foreground">Import Custom SSL Certificate (PEM)</p>
                  <p className="text-xs text-muted-foreground">
                    {domain.has_custom_ssl
                      ? 'An imported certificate & private key are installed and synced to Traefik. Upload/paste below to replace them.'
                      : 'Upload .crt/.pem and .key files or paste PEM blocks directly. Validated, encrypted at rest, and hot-loaded into Traefik.'}
                  </p>
                </div>
                {domain.has_custom_ssl ? (
                  <Button size="xs" variant="ghost" className="text-danger hover:text-danger" loading={busy === 'clear-custom'} onClick={() => void handleClearCustom()}>
                    Remove imported cert
                  </Button>
                ) : null}
              </div>

              <div className="space-y-3 border-t border-border pt-3">
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="ssl-import-cert" className="text-xs font-medium text-foreground">Certificate PEM (<code className="font-mono">-----BEGIN CERTIFICATE-----</code>)</label>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1 text-[11.5px] font-medium text-foreground transition-colors hover:bg-surface-2">
                      <Upload className="size-3" /> Upload .crt / .pem
                      <input type="file" accept=".crt,.pem,.cer,.txt" className="hidden" onChange={(e) => { readFileInto(e.target.files?.[0], setCertPem, 'Certificate'); e.target.value = ''; }} />
                    </label>
                  </div>
                  <Textarea id="ssl-import-cert" rows={4} className="font-mono text-[11.5px]" placeholder="-----BEGIN CERTIFICATE-----&#10;...&#10;-----END CERTIFICATE-----" value={certPem} onChange={(e) => setCertPem(e.target.value)} />
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="ssl-import-key" className="text-xs font-medium text-foreground">Private Key PEM (<code className="font-mono">-----BEGIN PRIVATE KEY-----</code>)</label>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1 text-[11.5px] font-medium text-foreground transition-colors hover:bg-surface-2">
                      <Upload className="size-3" /> Upload .key / .pem
                      <input type="file" accept=".key,.pem,.txt" className="hidden" onChange={(e) => { readFileInto(e.target.files?.[0], setKeyPem, 'Private key'); e.target.value = ''; }} />
                    </label>
                  </div>
                  <Textarea id="ssl-import-key" rows={4} className="font-mono text-[11.5px]" placeholder="-----BEGIN PRIVATE KEY-----&#10;...&#10;-----END PRIVATE KEY-----" value={keyPem} onChange={(e) => setKeyPem(e.target.value)} />
                </div>

                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label htmlFor="ssl-import-ca" className="text-xs font-medium text-foreground">CA Chain / Intermediate Bundle <span className="font-normal text-muted-foreground">(optional)</span></label>
                    <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-border bg-card px-2.5 py-1 text-[11.5px] font-medium text-foreground transition-colors hover:bg-surface-2">
                      <Upload className="size-3" /> Upload CA bundle
                      <input type="file" accept=".crt,.pem,.cer,.ca-bundle,.txt" className="hidden" onChange={(e) => { readFileInto(e.target.files?.[0], setCaBundlePem, 'CA bundle'); e.target.value = ''; }} />
                    </label>
                  </div>
                  <Textarea id="ssl-import-ca" rows={3} className="font-mono text-[11.5px]" placeholder="Optional intermediate CA certificate(s) appended to form fullchain.pem" value={caBundlePem} onChange={(e) => setCaBundlePem(e.target.value)} />
                </div>

                <div className="flex justify-end">
                  <Button size="sm" loading={busy === 'save-custom'} disabled={!certPem.trim() || !keyPem.trim()} onClick={() => void handleImportCustom()}>
                    <Lock /> Validate, import &amp; activate
                  </Button>
                </div>
              </div>
            </div>
          )}

          {/* Live TLS Verification result */}
          {liveSsl ? (
            <div className={cn('space-y-3 rounded-xl border p-4', liveSsl.valid ? 'border-success/30 bg-success/[0.04]' : 'border-warning/30 bg-warning/[0.04]')}>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="flex items-center gap-2 text-[13px] font-semibold">
                  {liveSsl.valid ? <ShieldCheck className="size-4 text-success" /> : <ShieldAlert className="size-4 text-warning" />}
                  Live TLS Verification ({liveSsl.host || domain.host}:443)
                </p>
                <div className="flex flex-wrap gap-1.5">
                  <StatusBadge label={liveSsl.reachable ? 'Port 443 open' : 'Port 443 unreachable'} tone={liveSsl.reachable ? 'success' : 'danger'} />
                  {liveSsl.reachable ? <StatusBadge label={liveSsl.valid ? (liveSsl.trusted ? 'Trusted CA' : 'Valid cert') : liveSsl.self_signed ? 'Self-signed / Default' : 'Invalid'} tone={liveSsl.valid ? 'success' : 'warning'} /> : null}
                  {liveSsl.http_redirects_to_https !== null ? (
                    <StatusBadge label={liveSsl.http_redirects_to_https ? 'HTTP → HTTPS redirect' : 'No HTTP→HTTPS redirect'} tone={liveSsl.http_redirects_to_https ? 'info' : 'neutral'} />
                  ) : null}
                </div>
              </div>
              {liveSsl.error ? <p className="text-xs leading-relaxed text-danger">{liveSsl.error}</p> : null}
              {liveSsl.reachable ? (
                <div className="grid gap-2.5 text-xs sm:grid-cols-2">
                  <div className="rounded-lg border border-border/70 bg-card/60 px-3 py-2">
                    <span className="text-muted-foreground">Issuer</span>
                    <p className="mt-0.5 font-medium">{liveSsl.issuer || '—'}</p>
                  </div>
                  <div className="rounded-lg border border-border/70 bg-card/60 px-3 py-2">
                    <span className="text-muted-foreground">Protocol / Hostname match</span>
                    <p className="mt-0.5 font-mono">{liveSsl.protocol || 'TLS'} · {liveSsl.hostname_matches ? 'Matched' : 'Mismatch'}</p>
                  </div>
                  <div className="rounded-lg border border-border/70 bg-card/60 px-3 py-2">
                    <span className="text-muted-foreground">Valid from</span>
                    <p className="mt-0.5 font-mono">{liveSsl.valid_from ? formatDate(liveSsl.valid_from, false) : '—'}</p>
                  </div>
                  <div className="rounded-lg border border-border/70 bg-card/60 px-3 py-2">
                    <span className="text-muted-foreground">Expires</span>
                    <p className="mt-0.5 font-mono">{liveSsl.valid_to ? `${formatDate(liveSsl.valid_to, false)} (${liveSsl.days_remaining ?? '—'}d)` : '—'}</p>
                  </div>
                  {liveSsl.sans && liveSsl.sans.length > 0 ? (
                    <div className="rounded-lg border border-border/70 bg-card/60 px-3 py-2 sm:col-span-2">
                      <span className="text-muted-foreground">Subject Alternative Names (SANs)</span>
                      <p className="mt-0.5 break-all font-mono">{liveSsl.sans.join(', ')}</p>
                    </div>
                  ) : null}
                </div>
              ) : null}
            </div>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" onClick={() => onOpenChange(false)}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

