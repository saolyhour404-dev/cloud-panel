'use client';

import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { QRCodeSVG } from 'qrcode.react';
import {
  Activity, Bell, CheckCircle2, Code2, Copy, Cpu, ExternalLink, Gamepad2, KeyRound, Layers, Lock, MonitorSmartphone, Plus, RefreshCw,
  Save, Server, Settings2, ShieldCheck, Smartphone, Trash2, Webhook,
} from 'lucide-react';
import { cn, DEPLOYMENT_STATUS_LABELS, formatDate, getErrorMessage, relativeTime } from '@cloud-panel/shared';
import type { ApiToken, GameTemplate, Passkey, RuntimeTemplate, ServerSettings, SessionInfo } from '@cloud-panel/types';
import { ApiError, authApi, settingsApi, templatesApi, tokensApi, type MeResponse } from '@/lib/api';
import { createPasskeyCredential, passkeysSupported } from '@/lib/webauthn';
import { useAuth } from '@/components/providers';
import { PageHeader, EmptyState, ErrorState, CopyButton, ConfirmDialog, CodeBlock, RuntimeMark } from '@/components/shared';
import { SharedEnvGroupsPanel } from '@/components/project-extras';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, Input, NativeSelect, PasswordInput, Switch, Textarea } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/overlays';

const TABS = [
  { value: 'general', label: 'General', icon: Settings2 },
  { value: 'alerts', label: 'Alerts & notifications', icon: Bell },
  { value: 'templates', label: 'Templates', icon: Code2 },
  { value: 'env-groups', label: 'Env groups', icon: Layers },
  { value: 'tokens', label: 'API tokens', icon: KeyRound },
  { value: 'security', label: 'Security', icon: ShieldCheck },
  { value: 'system', label: 'System', icon: Server },
];

export default function SettingsPage() {
  const { refresh } = useAuth();
  const [tab, setTab] = React.useState('general');
  return (
    <div className="space-y-5">
      <PageHeader title="Settings" description="Configure panel defaults, alert thresholds, runtime and game templates, personal API tokens, account security and inspect system information." />
      <Tabs value={tab} onValueChange={setTab}>
        <TabsList className="flex-wrap h-auto">{TABS.map((t) => <TabsTrigger key={t.value} value={t.value}><t.icon /> {t.label}</TabsTrigger>)}</TabsList>
        <TabsContent value="general"><GeneralSettings onSaved={() => void refresh()} /></TabsContent>
        <TabsContent value="alerts"><AlertSettings onSaved={() => void refresh()} /></TabsContent>
        <TabsContent value="templates"><TemplatesSettings /></TabsContent>
        <TabsContent value="env-groups"><SharedEnvGroupsPanel /></TabsContent>
        <TabsContent value="tokens"><TokensSettings /></TabsContent>
        <TabsContent value="security"><SecuritySettings onChanged={() => void refresh()} /></TabsContent>
        <TabsContent value="system"><SystemInfo /></TabsContent>
      </Tabs>
    </div>
  );
}

// ---- General & Alerts ----------------------------------------------------

function useSettingsQuery() {
  return useQuery({ queryKey: ['settings'], queryFn: settingsApi.get });
}

function GeneralSettings({ onSaved }: { onSaved: () => void }) {
  const query = useSettingsQuery();
  if (query.isLoading) return <div className="h-64 animate-pulse rounded-2xl bg-muted/60" />;
  if (query.error || !query.data) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  return <GeneralSettingsForm settings={query.data.settings} onSaved={onSaved} />;
}

function GeneralSettingsForm({ settings, onSaved }: { settings: ServerSettings; onSaved: () => void }) {
  const queryClient = useQueryClient();
  const [form, setForm] = React.useState(() => ({
    panel_name: settings.panel_name || '',
    panel_url: settings.panel_url || '',
    acme_email: settings.acme_email || '',
    default_domain: settings.default_domain || '',
    auto_domain_enabled: settings.auto_domain_enabled !== false,
    auto_domain_sslip_fallback: settings.auto_domain_sslip_fallback !== false,
    internal_domain: settings.internal_domain || '',
    default_dns_target: settings.default_dns_target || '',
    traefik_network: settings.traefik_network || 'cloud-panel',
  }));
  const save = useMutation({
    mutationFn: () => settingsApi.update({
      panel_name: form.panel_name,
      panel_url: form.panel_url,
      acme_email: form.acme_email || null,
      default_domain: form.default_domain || null,
      auto_domain_enabled: form.auto_domain_enabled,
      auto_domain_sslip_fallback: form.auto_domain_sslip_fallback,
      internal_domain: form.internal_domain || null,
      default_dns_target: form.default_dns_target || null,
      traefik_network: form.traefik_network,
    }),
    onSuccess: () => { toast.success('Panel settings saved'); void queryClient.invalidateQueries({ queryKey: ['settings'] }); onSaved(); },
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }} className="grid gap-4 xl:grid-cols-[1.4fr_1fr]">
      <Card>
        <CardHeader><CardTitle>Panel identity &amp; routing defaults</CardTitle><CardDescription>Used in the dashboard, generated links, Traefik label generation and DNS suggestions.</CardDescription></CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <Field label="Panel name" htmlFor="s-name"><Input id="s-name" value={form.panel_name} onChange={(e) => setForm({ ...form, panel_name: e.target.value })} /></Field>
          <Field label="Panel URL" htmlFor="s-url" hint="Public URL of the dashboard, used for webhook URLs and agent snippets."><Input id="s-url" value={form.panel_url} onChange={(e) => setForm({ ...form, panel_url: e.target.value })} /></Field>
          <Field label="ACME email" htmlFor="s-acme" hint="Contact address for Let's Encrypt (configured on Traefik as well)."><Input id="s-acme" type="email" placeholder="admin@example.com" value={form.acme_email} onChange={(e) => setForm({ ...form, acme_email: e.target.value })} /></Field>
          <Field label="Traefik network" htmlFor="s-net" hint="Docker network shared by Traefik, the agent and workloads."><Input id="s-net" className="font-mono text-[12.5px]" value={form.traefik_network} onChange={(e) => setForm({ ...form, traefik_network: e.target.value })} /></Field>
          <Field label="Public default domain" htmlFor="s-domain" hint="Point wildcard *.apps.example.com at this server to give every deployed project an instant https://<slug>.apps.example.com domain."><Input id="s-domain" placeholder="apps.example.com" value={form.default_domain} onChange={(e) => setForm({ ...form, default_domain: e.target.value })} /></Field>
          <Field label="Internal development domain" htmlFor="s-internal" hint="Hosts under this suffix (and *.test / *.localhost / *.internal) are served over HTTP only with no ACME attempt."><Input id="s-internal" placeholder="dev.internal" value={form.internal_domain} onChange={(e) => setForm({ ...form, internal_domain: e.target.value })} /></Field>
          <Field label="Default DNS origin target" htmlFor="s-target" className="sm:col-span-2" hint="Public IP or hostname of your edge server. Suggested as the DNS target for new domains and game servers; each node's public_ip label overrides it."><Input id="s-target" placeholder="203.0.113.10" value={form.default_dns_target} onChange={(e) => setForm({ ...form, default_dns_target: e.target.value })} /></Field>
          <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3.5 sm:col-span-2">
            <span>
              <span className="block text-[13px] font-medium">Auto-generate HTTPS domain on deploy</span>
              <span className="block text-xs text-muted-foreground">When a web project deploys with no domains attached, automatically create <code className="font-mono text-[11px]">https://&lt;slug&gt;.{form.default_domain || '&lt;default-domain&gt;'}</code> and request Let&apos;s Encrypt SSL.</span>
            </span>
            <Switch checked={form.auto_domain_enabled} onCheckedChange={(v) => setForm({ ...form, auto_domain_enabled: v })} />
          </label>
          <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3.5 sm:col-span-2">
            <span>
              <span className="block text-[13px] font-medium">Use sslip.io fallback when no default domain is set</span>
              <span className="block text-xs text-muted-foreground">Generates <code className="font-mono text-[11px]">https://&lt;slug&gt;.&lt;ip&gt;.sslip.io</code> automatically for nodes with a public IPv4 address. Setting your own wildcard default domain above is recommended for production.</span>
            </span>
            <Switch checked={form.auto_domain_sslip_fallback} disabled={!form.auto_domain_enabled} onCheckedChange={(v) => setForm({ ...form, auto_domain_sslip_fallback: v })} />
          </label>
          <div className="sm:col-span-2 flex justify-end"><Button type="submit" loading={save.isPending}><Save /> Save general settings</Button></div>
        </CardContent>
      </Card>
      <Card className="h-fit">
        <CardHeader><CardTitle>How routing &amp; certificates work</CardTitle></CardHeader>
        <CardContent className="space-y-3 text-[13px] leading-relaxed text-muted-foreground">
          <p><span className="font-medium text-foreground">Traefik</span> watches Docker labels on the cloud-panel network. Deploying or verifying a domain applies labels to the project container, then a zero-downtime replacement container picks them up.</p>
          <p><span className="font-medium text-foreground">HTTPS</span> is requested automatically for verified public domains. The certificate is only reported as active after the agent reads it from Traefik&apos;s ACME storage and checks the expiry date.</p>
          <p><span className="font-medium text-foreground">Wildcard domains</span> require the Cloudflare DNS-01 challenge. Set <code className="font-mono text-xs">CF_DNS_API_TOKEN</code> in the Traefik environment for a token that can edit DNS in those zones.</p>
          <p><span className="font-medium text-foreground">Internal hosts</span> such as <code className="font-mono text-xs">app.test</code> skip public DNS and ACME entirely — useful for local development behind a split-horizon resolver.</p>
        </CardContent>
      </Card>
    </form>
  );
}

function AlertSettings({ onSaved }: { onSaved: () => void }) {
  const query = useSettingsQuery();
  if (query.isLoading) return <div className="h-64 animate-pulse rounded-2xl bg-muted/60" />;
  if (query.error || !query.data) return <ErrorState error={query.error} onRetry={() => void query.refetch()} />;
  return <AlertSettingsForm settings={query.data.settings} onSaved={onSaved} />;
}

function AlertSettingsForm({ settings, onSaved }: { settings: ServerSettings; onSaved: () => void }) {
  const queryClient = useQueryClient();
  const s = settings;
  const [form, setForm] = React.useState(() => ({
    alert_cpu_threshold: String(settings.alert_cpu_threshold ?? 90),
    alert_memory_threshold: String(settings.alert_memory_threshold ?? 90),
    alert_disk_threshold: String(settings.alert_disk_threshold ?? 85),
    ssl_expiry_warning_days: String(settings.ssl_expiry_warning_days ?? 14),
    backup_retention_days: String(settings.backup_retention_days ?? 14),
    agent_heartbeat_interval: String(settings.agent_heartbeat_interval ?? 30),
    agent_offline_after: String(settings.agent_offline_after ?? 90),
    alert_webhook_url: settings.alert_webhook_url || '',
    alert_webhook_secret: '',
    telegram_bot_token: '',
    telegram_chat_id: settings.telegram_chat_id || '',
    discord_webhook_url: '',
    smtp_host: settings.smtp_host || '',
    smtp_port: String(settings.smtp_port ?? 587),
    smtp_username: settings.smtp_username || '',
    smtp_password: '',
    smtp_encryption: settings.smtp_encryption || 'tls',
    mail_from_address: settings.mail_from_address || '',
    mail_from_name: settings.mail_from_name || '',
    alert_email_to: settings.alert_email_to || '',
    notify_on_deploy_success: settings.notify_on_deploy_success !== false,
    notify_on_deploy_failed: settings.notify_on_deploy_failed !== false,
    notify_on_alerts: settings.notify_on_alerts !== false,
    notify_telegram_enabled: settings.notify_telegram_enabled !== false,
    notify_discord_enabled: settings.notify_discord_enabled !== false,
    notify_webhook_enabled: settings.notify_webhook_enabled !== false,
    notify_email_enabled: settings.notify_email_enabled !== false,
    notify_telegram_min_severity: settings.notify_telegram_min_severity || 'info',
    notify_discord_min_severity: settings.notify_discord_min_severity || 'info',
    notify_webhook_min_severity: settings.notify_webhook_min_severity || 'info',
    notify_email_min_severity: settings.notify_email_min_severity || 'info',
  }));
  const save = useMutation({
    mutationFn: () => {
      const payload: Record<string, unknown> = {
        alert_cpu_threshold: Number(form.alert_cpu_threshold),
        alert_memory_threshold: Number(form.alert_memory_threshold),
        alert_disk_threshold: Number(form.alert_disk_threshold),
        ssl_expiry_warning_days: Number(form.ssl_expiry_warning_days),
        backup_retention_days: Number(form.backup_retention_days),
        agent_heartbeat_interval: Number(form.agent_heartbeat_interval),
        agent_offline_after: Number(form.agent_offline_after),
        alert_webhook_url: form.alert_webhook_url.trim() || null,
        telegram_chat_id: form.telegram_chat_id.trim() || null,
        smtp_host: form.smtp_host.trim() || null,
        smtp_port: Number(form.smtp_port) || 587,
        smtp_username: form.smtp_username.trim() || null,
        smtp_encryption: form.smtp_encryption,
        mail_from_address: form.mail_from_address.trim() || null,
        mail_from_name: form.mail_from_name.trim() || null,
        alert_email_to: form.alert_email_to.trim() || null,
        notify_on_deploy_success: form.notify_on_deploy_success,
        notify_on_deploy_failed: form.notify_on_deploy_failed,
        notify_on_alerts: form.notify_on_alerts,
        notify_telegram_enabled: form.notify_telegram_enabled,
        notify_discord_enabled: form.notify_discord_enabled,
        notify_webhook_enabled: form.notify_webhook_enabled,
        notify_email_enabled: form.notify_email_enabled,
        notify_telegram_min_severity: form.notify_telegram_min_severity,
        notify_discord_min_severity: form.notify_discord_min_severity,
        notify_webhook_min_severity: form.notify_webhook_min_severity,
        notify_email_min_severity: form.notify_email_min_severity,
      };
      if (form.alert_webhook_secret) payload.alert_webhook_secret = form.alert_webhook_secret;
      if (form.telegram_bot_token) payload.telegram_bot_token = form.telegram_bot_token;
      if (form.discord_webhook_url) payload.discord_webhook_url = form.discord_webhook_url;
      if (form.smtp_password) payload.smtp_password = form.smtp_password;
      return settingsApi.update(payload);
    },
    onSuccess: () => {
      toast.success('Notification & alert settings saved');
      setForm((f) => ({ ...f, alert_webhook_secret: '', telegram_bot_token: '', discord_webhook_url: '', smtp_password: '' }));
      void queryClient.invalidateQueries({ queryKey: ['settings'] });
      onSaved();
    },
    onError: (e) => toast.error(errorText(e)),
  });
  const testChannel = useMutation({
    mutationFn: (channel: 'telegram' | 'discord' | 'webhook' | 'email') => settingsApi.testNotification(channel),
    onSuccess: (res) => toast.success('Test sent', { description: res.message }),
    onError: (e) => toast.error(errorText(e)),
  });
  return (
    <form onSubmit={(e) => { e.preventDefault(); save.mutate(); }} className="grid gap-4 xl:grid-cols-2">
      <div className="space-y-4">
        <Card>
          <CardHeader><CardTitle>Thresholds &amp; monitoring</CardTitle><CardDescription>Alerts are evaluated from real agent metrics on every poll. Active alerts appear on the Overview and Monitoring pages.</CardDescription></CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <Field label="High CPU threshold (%)" htmlFor="a-cpu"><Input id="a-cpu" type="number" min="50" max="100" value={form.alert_cpu_threshold} onChange={(e) => setForm({ ...form, alert_cpu_threshold: e.target.value })} /></Field>
            <Field label="High memory threshold (%)" htmlFor="a-mem"><Input id="a-mem" type="number" min="50" max="100" value={form.alert_memory_threshold} onChange={(e) => setForm({ ...form, alert_memory_threshold: e.target.value })} /></Field>
            <Field label="Disk capacity threshold (%)" htmlFor="a-disk"><Input id="a-disk" type="number" min="50" max="100" value={form.alert_disk_threshold} onChange={(e) => setForm({ ...form, alert_disk_threshold: e.target.value })} /></Field>
            <Field label="SSL expiry warning (days)" htmlFor="a-ssl"><Input id="a-ssl" type="number" min="1" max="60" value={form.ssl_expiry_warning_days} onChange={(e) => setForm({ ...form, ssl_expiry_warning_days: e.target.value })} /></Field>
            <Field label="Default backup retention (days)" htmlFor="a-ret"><Input id="a-ret" type="number" min="1" max="365" value={form.backup_retention_days} onChange={(e) => setForm({ ...form, backup_retention_days: e.target.value })} /></Field>
            <Field label="Agent heartbeat interval (seconds)" htmlFor="a-hb"><Input id="a-hb" type="number" min="10" max="300" value={form.agent_heartbeat_interval} onChange={(e) => setForm({ ...form, agent_heartbeat_interval: e.target.value })} /></Field>
            <Field label="Mark node offline after (seconds)" htmlFor="a-off"><Input id="a-off" type="number" min="30" max="3600" value={form.agent_offline_after} onChange={(e) => setForm({ ...form, agent_offline_after: e.target.value })} /></Field>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Notification triggers</CardTitle><CardDescription>Choose which events send messages to Telegram, Discord, email and your webhook.</CardDescription></CardHeader>
          <CardContent className="space-y-2.5">
            {([
              ['notify_on_deploy_success', 'Deployment succeeded', 'Notify when a build or rollback goes live'],
              ['notify_on_deploy_failed', 'Deployment failed', 'Notify immediately when a build or health check fails'],
              ['notify_on_alerts', 'Server & SSL alerts', 'High CPU/RAM/disk, node offline, SSL expiring/expired'],
            ] as const).map(([key, title, desc]) => (
              <label key={key} className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3">
                <span><span className="block text-[13px] font-medium">{title}</span><span className="block text-xs text-muted-foreground">{desc}</span></span>
                <Switch checked={form[key]} onCheckedChange={(v) => setForm({ ...form, [key]: v })} />
              </label>
            ))}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Channel filters</CardTitle><CardDescription>Enable each delivery channel and choose the minimum alert severity it receives. Deploy notifications are always info-level.</CardDescription></CardHeader>
          <CardContent className="space-y-2.5">
            {([
              ['telegram', 'Telegram'],
              ['discord', 'Discord'],
              ['email', 'Email (SMTP)'],
              ['webhook', 'Custom webhook'],
            ] as const).map(([channel, label]) => {
              const enabledKey = `notify_${channel}_enabled` as const;
              const severityKey = `notify_${channel}_min_severity` as const;
              return (
                <div key={channel} className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3">
                  <div className="flex items-center gap-3">
                    <Switch checked={Boolean(form[enabledKey])} onCheckedChange={(v) => setForm({ ...form, [enabledKey]: v })} />
                    <span className="text-[13px] font-medium">{label}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[11.5px] text-muted-foreground">Min severity</span>
                    <NativeSelect
                      className="h-8 w-[112px] text-xs"
                      value={form[severityKey]}
                      disabled={!form[enabledKey]}
                      onChange={(e) => setForm({ ...form, [severityKey]: e.target.value })}
                    >
                      <option value="info">Info</option>
                      <option value="warning">Warning</option>
                      <option value="critical">Critical</option>
                    </NativeSelect>
                  </div>
                </div>
              );
            })}
          </CardContent>
        </Card>
      </div>
      <div className="space-y-4">
        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <div><CardTitle className="flex items-center gap-2"><Bell className="size-4 text-[#2AABEE]" /> Telegram Bot notifications</CardTitle><CardDescription>Send deployment &amp; server alerts directly to a Telegram chat or group via <code className="font-mono text-[11px]">@BotFather</code>.</CardDescription></div>
            {s?.telegram_bot_token_set && s?.telegram_chat_id ? <Badge variant="success">Connected</Badge> : <Badge variant="secondary">Not set</Badge>}
          </CardHeader>
          <CardContent className="space-y-3">
            <Field label="Bot Token" htmlFor="a-tg-token" hint={s?.telegram_bot_token_set ? 'A bot token is saved. Leave blank to keep it.' : 'Format: 123456:ABC-DEF...'}>
              <PasswordInput id="a-tg-token" autoComplete="new-password" placeholder={s?.telegram_bot_token_set ? '•••••••• (saved)' : 'Paste Telegram bot token'} value={form.telegram_bot_token} onChange={(e) => setForm({ ...form, telegram_bot_token: e.target.value })} />
            </Field>
            <Field label="Chat ID" htmlFor="a-tg-chat" hint="User ID, group ID (-100...), or channel @username.">
              <Input id="a-tg-chat" className="font-mono text-[12.5px]" placeholder="-1001234567890" value={form.telegram_chat_id} onChange={(e) => setForm({ ...form, telegram_chat_id: e.target.value })} />
            </Field>
            <div className="flex justify-end">
              <Button type="button" size="sm" variant="secondary" loading={testChannel.isPending} onClick={() => testChannel.mutate('telegram')}><Bell /> Test Telegram</Button>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <div><CardTitle className="flex items-center gap-2"><Webhook className="size-4 text-[#5865F2]" /> Discord Webhook notifications</CardTitle><CardDescription>Rich color-coded embeds in your Discord channel for deployments, SSL certificates, and server alerts.</CardDescription></div>
            {s?.discord_webhook_set ? <Badge variant="success">Connected</Badge> : <Badge variant="secondary">Not set</Badge>}
          </CardHeader>
          <CardContent className="space-y-3">
            <Field label="Discord Webhook URL" htmlFor="a-discord" hint={s?.discord_webhook_set ? 'Webhook URL is saved. Leave blank to keep it.' : 'Server Settings → Integrations → Webhooks → Copy URL.'}>
              <PasswordInput id="a-discord" autoComplete="new-password" placeholder={s?.discord_webhook_set ? '•••••••• (saved)' : 'https://discord.com/api/webhooks/…'} value={form.discord_webhook_url} onChange={(e) => setForm({ ...form, discord_webhook_url: e.target.value })} />
            </Field>
            <div className="flex justify-end">
              <Button type="button" size="sm" variant="secondary" loading={testChannel.isPending} onClick={() => testChannel.mutate('discord')}><Bell /> Test Discord</Button>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <div><CardTitle className="flex items-center gap-2"><Bell className="size-4 text-success" /> Email (SMTP) notifications</CardTitle><CardDescription>Send deployment and server alerts by email through your own SMTP server (Gmail app password, Mailgun, Postmark, Brevo, self-hosted, etc.).</CardDescription></div>
            {s?.email_configured ? <Badge variant="success">Connected</Badge> : <Badge variant="secondary">Not set</Badge>}
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="grid gap-3 sm:grid-cols-[1fr_110px]">
              <Field label="SMTP host" htmlFor="a-smtp-host"><Input id="a-smtp-host" placeholder="smtp.example.com" value={form.smtp_host} onChange={(e) => setForm({ ...form, smtp_host: e.target.value })} /></Field>
              <Field label="Port" htmlFor="a-smtp-port"><Input id="a-smtp-port" type="number" min="1" max="65535" value={form.smtp_port} onChange={(e) => setForm({ ...form, smtp_port: e.target.value })} /></Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Username" htmlFor="a-smtp-user"><Input id="a-smtp-user" autoComplete="off" placeholder="Optional" value={form.smtp_username} onChange={(e) => setForm({ ...form, smtp_username: e.target.value })} /></Field>
              <Field label="Password" htmlFor="a-smtp-pass" hint={s?.smtp_password_set ? 'Password saved. Leave blank to keep it.' : undefined}><PasswordInput id="a-smtp-pass" autoComplete="new-password" placeholder={s?.smtp_password_set ? '•••••••• (saved)' : 'Optional app password'} value={form.smtp_password} onChange={(e) => setForm({ ...form, smtp_password: e.target.value })} /></Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Encryption" htmlFor="a-smtp-enc"><NativeSelect id="a-smtp-enc" value={form.smtp_encryption} onChange={(e) => setForm({ ...form, smtp_encryption: e.target.value as 'tls' | 'ssl' | 'none' })}><option value="tls">STARTTLS (port 587)</option><option value="ssl">SSL/TLS (port 465)</option><option value="none">None (port 25 / local relay)</option></NativeSelect></Field>
              <Field label="Send alerts to" htmlFor="a-mail-to" required><Input id="a-mail-to" type="email" placeholder="admin@example.com" value={form.alert_email_to} onChange={(e) => setForm({ ...form, alert_email_to: e.target.value })} /></Field>
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="From address" htmlFor="a-mail-from" hint="Defaults to the SMTP username or noreply@panel-host."><Input id="a-mail-from" type="email" placeholder="alerts@example.com" value={form.mail_from_address} onChange={(e) => setForm({ ...form, mail_from_address: e.target.value })} /></Field>
              <Field label="From name" htmlFor="a-mail-from-name"><Input id="a-mail-from-name" placeholder={s?.panel_name || 'Cloud Panel'} value={form.mail_from_name} onChange={(e) => setForm({ ...form, mail_from_name: e.target.value })} /></Field>
            </div>
            <div className="flex justify-end">
              <Button type="button" size="sm" variant="secondary" loading={testChannel.isPending} onClick={() => testChannel.mutate('email')}><Bell /> Test email</Button>
            </div>
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2"><Webhook className="size-4 text-primary" /> Custom JSON Webhook</CardTitle><CardDescription>POST JSON payloads to any public endpoint (Slack-compatible <code className="font-mono text-[11px]">text</code> field + optional HMAC-SHA256 signature).</CardDescription></CardHeader>
          <CardContent className="space-y-3">
            <Field label="Webhook URL" htmlFor="a-webhook"><Input id="a-webhook" placeholder="https://hooks.example.com/services/…" value={form.alert_webhook_url} onChange={(e) => setForm({ ...form, alert_webhook_url: e.target.value })} /></Field>
            <Field label="Signing secret (optional)" htmlFor="a-secret" hint={s?.alert_webhook_secret_set ? 'Secret stored. Leave blank to keep it.' : 'Adds X-Cloud-Panel-Signature header.'}>
              <PasswordInput id="a-secret" autoComplete="new-password" placeholder={s?.alert_webhook_secret_set ? '•••••••• (unchanged)' : 'Optional shared secret'} value={form.alert_webhook_secret} onChange={(e) => setForm({ ...form, alert_webhook_secret: e.target.value })} />
            </Field>
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" size="sm" variant="secondary" loading={testChannel.isPending} onClick={() => testChannel.mutate('webhook')}><Bell /> Test webhook</Button>
              <Button type="submit" loading={save.isPending}><Save /> Save all alert settings</Button>
            </div>
          </CardContent>
        </Card>
      </div>
    </form>
  );
}

// ---- Templates ----------------------------------------------------------

const RUNTIME_DEFAULTS = { slug: '', name: '', category: 'application', description: '', icon: '', dockerfile: 'FROM alpine:3.20\nRUN apk add --no-cache curl\nWORKDIR /app\nCOPY . .\nEXPOSE {{PORT}}\nCMD ["sh","-c","sleep infinity"]', build_command: '', start_command: '', default_port: 3000, health_path: '/', default_version: '', version_options: '', config: '{}' };
const GAME_DEFAULTS = { slug: '', name: '', game: 'custom', description: '', icon: 'Puzzle', default_image: '', docker_images: '{}', default_port: 7777, additional_ports: '[]', protocol: 'tcp', startup_command: '', stop_command: '', working_dir: '/data', default_version: '', version_options: '', supports_players: false, supports_rcon: false, variables: '[]' };

function TemplatesSettings() {
  const queryClient = useQueryClient();
  const [subtab, setSubtab] = React.useState('runtime');
  const [runtimeDialog, setRuntimeDialog] = React.useState<{ open: boolean; template?: RuntimeTemplate }>({ open: false });
  const [runtimeForm, setRuntimeForm] = React.useState<Record<string, unknown>>(RUNTIME_DEFAULTS);
  const [gameDialog, setGameDialog] = React.useState<{ open: boolean; template?: GameTemplate }>({ open: false });
  const [gameForm, setGameForm] = React.useState<Record<string, unknown>>(GAME_DEFAULTS);
  const [deleteTarget, setDeleteTarget] = React.useState<{ kind: 'runtime' | 'game'; id: number; name: string } | null>(null);
  const runtimeQuery = useQuery({ queryKey: ['runtime-templates'], queryFn: templatesApi.runtime });
  const gamesQuery = useQuery({ queryKey: ['game-templates'], queryFn: () => import('@/lib/api').then((m) => m.gameServersApi.templates()) });

  const openRuntime = (template?: RuntimeTemplate) => {
    setRuntimeForm(template ? { slug: template.slug, name: template.name, category: template.category, description: template.description || '', icon: template.icon || '', dockerfile: template.dockerfile || '', build_command: template.build_command || '', start_command: template.start_command || '', default_port: template.default_port, health_path: template.health_path || '', default_version: template.default_version || '', version_options: (template.version_options || []).join(', '), config: JSON.stringify(template.config || {}, null, 2) } : RUNTIME_DEFAULTS);
    setRuntimeDialog({ open: true, template });
  };
  const openGame = (template?: GameTemplate) => {
    setGameForm(template ? { slug: template.slug, name: template.name, game: template.game, description: template.description || '', icon: template.icon || '', default_image: template.default_image, docker_images: JSON.stringify(template.docker_images || {}, null, 2), default_port: template.default_port, additional_ports: JSON.stringify(template.additional_ports || [], null, 2), protocol: template.protocol, startup_command: template.startup_command || '', stop_command: template.stop_command || '', working_dir: template.working_dir || '', default_version: template.default_version || '', version_options: (template.version_options || []).join(', '), supports_players: template.supports_players, supports_rcon: template.supports_rcon, variables: JSON.stringify(template.variables || [], null, 2) } : GAME_DEFAULTS);
    setGameDialog({ open: true, template });
  };
  const parseJson = (value: unknown): unknown => { if (typeof value !== 'string' || !value.trim()) return {}; try { return JSON.parse(value); } catch { throw new ApiError('Invalid JSON in one of the fields', 422); } };
  const saveRuntime = useMutation({
    mutationFn: async () => {
      const payload: Record<string, unknown> = { name: runtimeForm.name, category: runtimeForm.category, description: runtimeForm.description || null, icon: runtimeForm.icon || null, dockerfile: runtimeForm.dockerfile, build_command: runtimeForm.build_command || null, start_command: runtimeForm.start_command || null, default_port: Number(runtimeForm.default_port), health_path: runtimeForm.health_path || null, default_version: runtimeForm.default_version || null, version_options: String(runtimeForm.version_options || '').split(',').map((s) => s.trim()).filter(Boolean), config: parseJson(runtimeForm.config) };
      if (runtimeDialog.template) return templatesApi.updateRuntime(runtimeDialog.template.id, payload);
      return templatesApi.createRuntime({ ...payload, slug: String(runtimeForm.slug).toLowerCase() });
    },
    onSuccess: () => { toast.success('Runtime template saved'); setRuntimeDialog({ open: false }); void queryClient.invalidateQueries({ queryKey: ['runtime-templates'] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const saveGame = useMutation({
    mutationFn: async () => {
      const payload: Record<string, unknown> = { name: gameForm.name, game: gameForm.game, description: gameForm.description || null, icon: gameForm.icon || null, default_image: gameForm.default_image, docker_images: parseJson(gameForm.docker_images), default_port: Number(gameForm.default_port), additional_ports: parseJson(gameForm.additional_ports), protocol: gameForm.protocol, startup_command: gameForm.startup_command || null, stop_command: gameForm.stop_command || null, working_dir: gameForm.working_dir || null, default_version: gameForm.default_version || null, version_options: String(gameForm.version_options || '').split(',').map((s) => s.trim()).filter(Boolean), supports_players: Boolean(gameForm.supports_players), supports_rcon: Boolean(gameForm.supports_rcon), variables: parseJson(gameForm.variables) };
      if (gameDialog.template) return templatesApi.updateGame(gameDialog.template.id, payload);
      return templatesApi.createGame({ ...payload, slug: String(gameForm.slug).toLowerCase() });
    },
    onSuccess: () => { toast.success('Game template saved'); setGameDialog({ open: false }); void queryClient.invalidateQueries({ queryKey: ['game-templates'] }); },
    onError: (e) => toast.error(errorText(e)),
  });
  const removeTemplate = useMutation({
    mutationFn: async () => { if (!deleteTarget) return; if (deleteTarget.kind === 'runtime') await templatesApi.deleteRuntime(deleteTarget.id); else await templatesApi.deleteGame(deleteTarget.id); },
    onSuccess: () => { toast.success('Template deleted'); setDeleteTarget(null); void queryClient.invalidateQueries({ queryKey: ['runtime-templates'] }); void queryClient.invalidateQueries({ queryKey: ['game-templates'] }); },
    onError: (e) => toast.error(errorText(e)),
  });

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-xl border border-border bg-surface p-1"><button onClick={() => setSubtab('runtime')} className={cn('rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors', subtab === 'runtime' ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}>Runtime templates <span className="ml-1 text-[11px] text-muted-foreground">{runtimeQuery.data?.length ?? 0}</span></button><button onClick={() => setSubtab('game')} className={cn('rounded-lg px-3 py-1.5 text-[13px] font-medium transition-colors', subtab === 'game' ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground')}>Game templates <span className="ml-1 text-[11px] text-muted-foreground">{gamesQuery.data?.length ?? 0}</span></button></div>
        <Button size="sm" onClick={() => (subtab === 'runtime' ? openRuntime() : openGame())}><Plus /> {subtab === 'runtime' ? 'New runtime template' : 'New game template'}</Button>
      </div>
      <div className="rounded-xl border border-border bg-surface/50 px-4 py-3 text-xs leading-relaxed text-muted-foreground">{subtab === 'runtime' ? 'Runtime templates contain the Dockerfile and default commands used by the deployment engine. Placeholders: {{PHP_VERSION}}, {{NODE_VERSION}}, {{PYTHON_VERSION}}, {{GO_VERSION}}, {{PORT}}, {{BUILD_STEPS}}, {{BUILD_COMMAND}}, {{OUTPUT_DIR}}. Built-ins can be edited but not deleted.' : 'Game templates define the Docker image, ports, startup command and configurable variables for a game server. Built-ins can be edited but not deleted. Custom game templates let you add any Docker-based game without changing backend code.'}</div>
      {subtab === 'runtime' ? (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {(runtimeQuery.data ?? []).map((t) => (
            <Card key={t.id} className="card-hover flex flex-col"><CardContent className="flex flex-1 flex-col p-5 pt-5"><div className="flex items-start justify-between gap-2"><div className="flex items-center gap-3"><RuntimeMark runtime={t.slug} className="size-10 rounded-xl" /><div><p className="text-[14px] font-semibold">{t.name}</p><p className="font-mono text-[11px] text-muted-foreground">{t.slug}</p></div></div>{t.is_builtin ? <Badge variant="secondary">Built-in</Badge> : <Badge variant="purple">Custom</Badge>}</div><p className="mt-3 line-clamp-2 flex-1 text-[12px] leading-relaxed text-muted-foreground">{t.description || 'No description.'}</p><div className="mt-3 flex flex-wrap gap-1.5 text-[11px]"><Badge variant="outline">Port {t.default_port}</Badge>{t.default_version ? <Badge variant="outline">v{t.default_version}</Badge> : null}{t.category !== 'application' ? <Badge variant="outline">{t.category}</Badge> : null}</div><div className="mt-4 flex items-center justify-between border-t border-border pt-3"><Button variant="secondary" size="sm" onClick={() => openRuntime(t)} disabled={['dockerfile', 'docker_compose', 'image'].includes(t.slug)}>Edit template</Button>{!t.is_builtin ? <Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-danger" onClick={() => setDeleteTarget({ kind: 'runtime', id: t.id, name: t.name })}><Trash2 /></Button> : null}</div></CardContent></Card>
          ))}
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {(gamesQuery.data ?? []).map((t) => (
            <Card key={t.id} className="card-hover flex flex-col"><CardContent className="flex flex-1 flex-col p-5 pt-5"><div className="flex items-start justify-between gap-2"><div className="flex items-center gap-3"><span className="flex size-10 items-center justify-center rounded-xl border border-accent/20 bg-accent/10 text-accent"><Gamepad2 className="size-5" /></span><div><p className="text-[14px] font-semibold">{t.name}</p><p className="text-[11px] capitalize text-muted-foreground">{t.game.replace('-', ' ')}</p></div></div>{t.is_builtin ? <Badge variant="secondary">Built-in</Badge> : <Badge variant="purple">Custom</Badge>}</div><p className="mt-3 line-clamp-2 min-h-[36px] text-[12px] leading-relaxed text-muted-foreground">{t.description || 'No description.'}</p><div className="mt-3 flex flex-wrap gap-1.5 text-[11px]"><Badge variant="outline">Port {t.default_port}/{t.protocol}</Badge>{t.supports_players ? <Badge variant="outline">Players</Badge> : null}{t.supports_rcon ? <Badge variant="outline">RCON</Badge> : null}</div><p className="mt-2 truncate font-mono text-[10.5px] text-muted-foreground">{t.default_image}</p><div className="mt-4 flex items-center justify-between border-t border-border pt-3"><Button variant="secondary" size="sm" onClick={() => openGame(t)}>Edit template</Button>{!t.is_builtin ? <Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-danger" onClick={() => setDeleteTarget({ kind: 'game', id: t.id, name: t.name })}><Trash2 /></Button> : null}</div></CardContent></Card>
          ))}
        </div>
      )}

      <Dialog open={runtimeDialog.open} onOpenChange={(open) => setRuntimeDialog((s) => ({ ...s, open }))}>
        <DialogContent size="xl" className="h-[90vh]">
          <DialogHeader><DialogTitle>{runtimeDialog.template ? `Edit runtime template — ${runtimeDialog.template.name}` : 'New runtime template'}</DialogTitle><DialogDescription>Dockerfile placeholders: {'{{PHP_VERSION}}'}, {'{{NODE_VERSION}}'}, {'{{PYTHON_VERSION}}'}, {'{{GO_VERSION}}'}, {'{{PORT}}'}, {'{{BUILD_STEPS}}'}, {'{{BUILD_COMMAND}}'}, {'{{OUTPUT_DIR}}'}. Copy .cloud-panel support files only exist for PHP/Laravel/static/React; custom templates should be self-contained.</DialogDescription></DialogHeader>
          <DialogBody className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Name" htmlFor="rt-name" required><Input id="rt-name" value={String(runtimeForm.name || '')} onChange={(e) => setRuntimeForm({ ...runtimeForm, name: e.target.value })} /></Field>
              <Field label="Slug" htmlFor="rt-slug" required hint={runtimeDialog.template ? 'Slug is fixed after creation.' : 'Lowercase identifier, e.g. rust or bun.'}><Input id="rt-slug" className="font-mono text-[12.5px]" disabled={Boolean(runtimeDialog.template)} value={String(runtimeForm.slug || '')} onChange={(e) => setRuntimeForm({ ...runtimeForm, slug: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '') })} /></Field>
              <Field label="Category" htmlFor="rt-cat"><NativeSelect id="rt-cat" value={String(runtimeForm.category || 'application')} onChange={(e) => setRuntimeForm({ ...runtimeForm, category: e.target.value })}><option value="application">Application</option><option value="bot">Bot</option><option value="static">Static</option><option value="custom">Custom</option></NativeSelect></Field>
              <Field label="Default port" htmlFor="rt-port"><Input id="rt-port" type="number" value={String(runtimeForm.default_port ?? 3000)} onChange={(e) => setRuntimeForm({ ...runtimeForm, default_port: e.target.value })} /></Field>
              <Field label="Health path" htmlFor="rt-health"><Input id="rt-health" value={String(runtimeForm.health_path || '')} onChange={(e) => setRuntimeForm({ ...runtimeForm, health_path: e.target.value })} /></Field>
              <Field label="Default version" htmlFor="rt-ver"><Input id="rt-ver" value={String(runtimeForm.default_version || '')} onChange={(e) => setRuntimeForm({ ...runtimeForm, default_version: e.target.value })} /></Field>
              <Field label="Version options (comma separated)" htmlFor="rt-vers" className="sm:col-span-2"><Input id="rt-vers" value={String(runtimeForm.version_options || '')} onChange={(e) => setRuntimeForm({ ...runtimeForm, version_options: e.target.value })} /></Field>
              <Field label="Icon key (optional)" htmlFor="rt-icon"><Input id="rt-icon" value={String(runtimeForm.icon || '')} onChange={(e) => setRuntimeForm({ ...runtimeForm, icon: e.target.value })} /></Field>
              <Field label="Description" htmlFor="rt-desc" className="sm:col-span-3"><Input id="rt-desc" value={String(runtimeForm.description || '')} onChange={(e) => setRuntimeForm({ ...runtimeForm, description: e.target.value })} /></Field>
              <Field label="Default build command" htmlFor="rt-build" className="sm:col-span-2" hint="Single line, rendered into {{BUILD_STEPS}}. Leave empty for none."><Input id="rt-build" className="font-mono text-[12.5px]" value={String(runtimeForm.build_command || '')} onChange={(e) => setRuntimeForm({ ...runtimeForm, build_command: e.target.value })} /></Field>
              <Field label="Default start command" htmlFor="rt-start" hint="Use {{PORT}}; empty lets the image CMD run."><Input id="rt-start" className="font-mono text-[12.5px]" value={String(runtimeForm.start_command || '')} onChange={(e) => setRuntimeForm({ ...runtimeForm, start_command: e.target.value })} /></Field>
              <Field label="Dockerfile" htmlFor="rt-df" required className="sm:col-span-3" hint="Built in an isolated Docker build environment. Do not mount host paths or reference secrets."><Textarea id="rt-df" className="min-h-[240px] font-mono text-[12px] leading-relaxed" spellCheck={false} value={String(runtimeForm.dockerfile || '')} onChange={(e) => setRuntimeForm({ ...runtimeForm, dockerfile: e.target.value })} /></Field>
            </div>
          </DialogBody>
          <DialogFooter><Button variant="ghost" onClick={() => setRuntimeDialog({ open: false })}>Cancel</Button><Button loading={saveRuntime.isPending} disabled={!runtimeForm.name || !runtimeForm.slug || !runtimeForm.dockerfile} onClick={() => saveRuntime.mutate()}><Save /> Save template</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={gameDialog.open} onOpenChange={(open) => setGameDialog((s) => ({ ...s, open }))}>
        <DialogContent size="xl" className="h-[90vh]">
          <DialogHeader><DialogTitle>{gameDialog.template ? `Edit game template — ${gameDialog.template.name}` : 'New game template'}</DialogTitle><DialogDescription>Images are pulled by the node agent at install time. Environment variables are provided as JSON array: [{`{"key":"EULA","label":"Accept EULA","default":"TRUE","type":"boolean"}`}].</DialogDescription></DialogHeader>
          <DialogBody className="space-y-4">
            <div className="grid gap-4 sm:grid-cols-3">
              <Field label="Name" htmlFor="gt-name" required><Input id="gt-name" value={String(gameForm.name || '')} onChange={(e) => setGameForm({ ...gameForm, name: e.target.value })} /></Field>
              <Field label="Slug" htmlFor="gt-slug" required hint={gameDialog.template ? 'Fixed after creation.' : 'e.g. valheim or rust.'}><Input id="gt-slug" className="font-mono text-[12.5px]" disabled={Boolean(gameDialog.template)} value={String(gameForm.slug || '')} onChange={(e) => setGameForm({ ...gameForm, slug: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '') })} /></Field>
              <Field label="Game family" htmlFor="gt-game"><Input id="gt-game" value={String(gameForm.game || '')} onChange={(e) => setGameForm({ ...gameForm, game: e.target.value })} /></Field>
              <Field label="Default image" htmlFor="gt-image" required className="sm:col-span-2"><Input id="gt-image" className="font-mono text-[12.5px]" value={String(gameForm.default_image || '')} onChange={(e) => setGameForm({ ...gameForm, default_image: e.target.value })} /></Field>
              <Field label="Default port" htmlFor="gt-port"><Input id="gt-port" type="number" value={String(gameForm.default_port ?? 7777)} onChange={(e) => setGameForm({ ...gameForm, default_port: e.target.value })} /></Field>
              <Field label="Protocol" htmlFor="gt-proto"><NativeSelect id="gt-proto" value={String(gameForm.protocol || 'tcp')} onChange={(e) => setGameForm({ ...gameForm, protocol: e.target.value })}><option value="tcp">TCP</option><option value="udp">UDP</option><option value="both">TCP + UDP</option></NativeSelect></Field>
              <Field label="Working directory (volume mount)" htmlFor="gt-wd"><Input id="gt-wd" className="font-mono text-[12.5px]" value={String(gameForm.working_dir || '')} onChange={(e) => setGameForm({ ...gameForm, working_dir: e.target.value })} /></Field>
              <Field label="Default version" htmlFor="gt-ver"><Input id="gt-ver" value={String(gameForm.default_version || '')} onChange={(e) => setGameForm({ ...gameForm, default_version: e.target.value })} /></Field>
              <Field label="Version options (comma separated)" htmlFor="gt-vers"><Input id="gt-vers" value={String(gameForm.version_options || '')} onChange={(e) => setGameForm({ ...gameForm, version_options: e.target.value })} /></Field>
              <div className="flex items-center gap-4 sm:col-span-1"><label className="flex items-center gap-2 text-[13px]"><input type="checkbox" className="size-4 accent-[var(--primary)]" checked={Boolean(gameForm.supports_players)} onChange={(e) => setGameForm({ ...gameForm, supports_players: e.target.checked })} /> Player counts</label><label className="flex items-center gap-2 text-[13px]"><input type="checkbox" className="size-4 accent-[var(--primary)]" checked={Boolean(gameForm.supports_rcon)} onChange={(e) => setGameForm({ ...gameForm, supports_rcon: e.target.checked })} /> RCON</label></div>
              <Field label="Description" htmlFor="gt-desc" className="sm:col-span-3"><Input id="gt-desc" value={String(gameForm.description || '')} onChange={(e) => setGameForm({ ...gameForm, description: e.target.value })} /></Field>
              <Field label="Startup command override" htmlFor="gt-start" className="sm:col-span-2"><Input id="gt-start" className="font-mono text-[12.5px]" placeholder="Empty = image default" value={String(gameForm.startup_command || '')} onChange={(e) => setGameForm({ ...gameForm, startup_command: e.target.value })} /></Field>
              <Field label="Stop command" htmlFor="gt-stop"><Input id="gt-stop" className="font-mono text-[12.5px]" value={String(gameForm.stop_command || '')} onChange={(e) => setGameForm({ ...gameForm, stop_command: e.target.value })} /></Field>
              <Field label="Image map (JSON)" htmlFor="gt-images" hint='Optional tags, e.g. {"java25":"itzg/minecraft-server:java25","java21":"itzg/minecraft-server:java21"}'><Textarea id="gt-images" className="font-mono text-[12px]" rows={4} value={String(gameForm.docker_images || '{}')} onChange={(e) => setGameForm({ ...gameForm, docker_images: e.target.value })} /></Field>
              <Field label="Additional ports (JSON)" htmlFor="gt-ports" hint='e.g. [{"port":25575,"protocol":"tcp","purpose":"RCON"}]'><Textarea id="gt-ports" className="font-mono text-[12px]" rows={4} value={String(gameForm.additional_ports || '[]')} onChange={(e) => setGameForm({ ...gameForm, additional_ports: e.target.value })} /></Field>
              <Field label="Variables (JSON)" htmlFor="gt-vars" className="sm:col-span-3" hint="Each variable: key, label, default, description, type (string|number|boolean|select), options, secret, required."><Textarea id="gt-vars" className="min-h-[150px] font-mono text-[12px] leading-relaxed" spellCheck={false} value={String(gameForm.variables || '[]')} onChange={(e) => setGameForm({ ...gameForm, variables: e.target.value })} /></Field>
            </div>
          </DialogBody>
          <DialogFooter><Button variant="ghost" onClick={() => setGameDialog({ open: false })}>Cancel</Button><Button loading={saveGame.isPending} disabled={!gameForm.name || !gameForm.slug || !gameForm.default_image} onClick={() => saveGame.mutate()}><Save /> Save template</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog open={Boolean(deleteTarget)} onOpenChange={(open) => !open && setDeleteTarget(null)} title={`Delete template “${deleteTarget?.name}”?`} description="Only custom templates that are not used by any project or game server can be deleted." confirmLabel="Delete template" loading={removeTemplate.isPending} onConfirm={() => removeTemplate.mutate()} />
    </div>
  );
}

// ---- Tokens --------------------------------------------------------------

function TokensSettings() {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ['tokens'], queryFn: tokensApi.list });
  const [dialogOpen, setDialogOpen] = React.useState(false);
  const [form, setForm] = React.useState({ name: '', abilities: ['*'] as string[], expires_in_days: '' });
  const [created, setCreated] = React.useState<ApiToken | null>(null);
  const [revoke, setRevoke] = React.useState<ApiToken | null>(null);
  const create = useMutation({ mutationFn: () => tokensApi.create({ name: form.name.trim(), abilities: form.abilities, expires_in_days: form.expires_in_days ? Number(form.expires_in_days) : undefined }), onSuccess: (token) => { setCreated(token); setDialogOpen(false); void queryClient.invalidateQueries({ queryKey: ['tokens'] }); }, onError: (e) => toast.error(errorText(e)) });
  const revokeMutation = useMutation({ mutationFn: (t: ApiToken) => tokensApi.revoke(t.id), onSuccess: () => { toast.success('Token revoked'); setRevoke(null); void queryClient.invalidateQueries({ queryKey: ['tokens'] }); }, onError: (e) => toast.error(errorText(e)) });
  const toggleAbility = (ability: string) =>
    setForm((f) => {
      if (ability === '*') {
        return { ...f, abilities: f.abilities.includes('*') ? [] : ['*'] };
      }
      const scoped = f.abilities.filter((a: string) => a !== '*');
      return {
        ...f,
        abilities: scoped.includes(ability) ? scoped.filter((a: string) => a !== ability) : [...scoped, ability],
      };
    });

  return (
    <div className="space-y-4">
      {created ? (
        <Card className="border-success/25 bg-success/[0.03]"><CardHeader><CardTitle className="text-success">Token “{created.name}” created</CardTitle><CardDescription>Copy this token now. For security it is stored hashed and will not be shown again.</CardDescription></CardHeader><CardContent className="space-y-3"><div className="flex items-center gap-2 rounded-xl border border-border bg-surface px-3 py-2.5"><code className="min-w-0 flex-1 break-all font-mono text-xs">{created.token}</code><CopyButton value={created.token || ''} label="Copy token" /></div><p className="text-xs text-muted-foreground">Use it as <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono">Authorization: Bearer &lt;token&gt;</code> with the cloudctl CLI or any HTTP client. Treat it like a password.</p></CardContent></Card>
      ) : null}
      <Card className="overflow-hidden">
        <CardHeader className="flex-row items-center justify-between space-y-0"><div><CardTitle>Personal API tokens</CardTitle><CardDescription>Scoped bearer tokens for <code className="font-mono text-xs">cloudctl</code>, automation and scripts. They act as your admin account — keep them secret and revoke unused ones.</CardDescription></div><Button size="sm" onClick={() => { setForm({ name: '', abilities: ['*'], expires_in_days: '' }); setDialogOpen(true); }}><Plus /> Create token</Button></CardHeader>
        <CardContent className="space-y-2.5 pt-1">
          {query.isLoading ? <div className="h-24 animate-pulse rounded-xl bg-muted/60" /> : (query.data ?? []).length === 0 ? <EmptyState icon={KeyRound} title="No API tokens yet" description="Create a token to run cloudctl deploys, inspect monitors or integrate with your own scripts." className="border-0 py-8" /> : (query.data ?? []).map((token) => (
            <div key={token.id} className="flex flex-col gap-2 rounded-xl border border-border bg-surface/50 p-4 sm:flex-row sm:items-center sm:justify-between"><div className="min-w-0"><div className="flex flex-wrap items-center gap-2"><p className="text-[13px] font-medium">{token.name}</p>{(token.abilities || []).map((a) => <Badge key={a} variant="secondary" className="font-mono">{a}</Badge>)}</div><p className="mt-1 text-[11.5px] text-muted-foreground">Created {formatDate(token.created_at)} · last used {token.last_used_at ? relativeTime(token.last_used_at) : 'never'}{token.expires_at ? ` · expires ${formatDate(token.expires_at, false)}` : ' · no expiry'}</p></div><Button variant="ghost" size="sm" className="text-muted-foreground hover:text-danger" onClick={() => setRevoke(token)}><Trash2 /> Revoke</Button></div>
          ))}
        </CardContent>
      </Card>
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}><DialogContent size="sm"><DialogHeader><DialogTitle>Create personal API token</DialogTitle><DialogDescription>The token grants admin API access according to its abilities. Prefer expiring tokens for temporary automations.</DialogDescription></DialogHeader><DialogBody className="space-y-4"><Field label="Token name" htmlFor="tok-name" required><Input id="tok-name" placeholder="cloudctl — laptop" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field><div><p className="mb-2 text-[13px] font-medium">Abilities</p><div className="grid grid-cols-2 gap-2">{['*', 'read', 'deploy', 'manage'].map((a) => <label key={a} className="flex cursor-pointer items-center gap-2 rounded-lg border border-border bg-surface/50 px-3 py-2 text-[13px]"><input type="checkbox" className="size-4 accent-[var(--primary)]" checked={form.abilities.includes(a)} onChange={() => toggleAbility(a)} /><span className="font-mono text-xs">{a === '*' ? 'Full access (*)' : a}</span></label>)}</div><p className="mt-1.5 text-[11.5px] text-muted-foreground">Abilities are strictly enforced: <code className="font-mono">read</code> allows GET requests, <code className="font-mono">deploy</code> adds deploys &amp; container controls, and <code className="font-mono">manage</code> / <code className="font-mono">*</code> grants full access.</p></div><Field label="Expires after (days, optional)" htmlFor="tok-exp"><Input id="tok-exp" type="number" min="1" max="730" placeholder="No expiry" value={form.expires_in_days} onChange={(e) => setForm({ ...form, expires_in_days: e.target.value })} /></Field></DialogBody><DialogFooter><Button variant="ghost" onClick={() => setDialogOpen(false)}>Cancel</Button><Button loading={create.isPending} disabled={!form.name.trim() || form.abilities.length === 0} onClick={() => create.mutate()}><KeyRound /> Create token</Button></DialogFooter></DialogContent></Dialog>
      <ConfirmDialog open={Boolean(revoke)} onOpenChange={(open) => !open && setRevoke(null)} title={`Revoke token “${revoke?.name}”?`} description="Any CLI or script using this token will immediately receive 401 responses." confirmLabel="Revoke token" loading={revokeMutation.isPending} onConfirm={() => revoke && revokeMutation.mutate(revoke)} />
    </div>
  );
}

// ---- Security ------------------------------------------------------------

function SecuritySettings({ onChanged }: { onChanged: () => void }) {
  const { user } = useAuth();
  const [pw, setPw] = React.useState({ current_password: '', password: '', password_confirmation: '' });
  const [twoFaSetup, setTwoFaSetup] = React.useState<{ secret: string; otpauth_uri: string; recovery_codes: string[] } | null>(null);
  const [code, setCode] = React.useState('');
  const [disableForm, setDisableForm] = React.useState({ open: false, password: '', code: '' });
  const sessionsQuery = useQuery({ queryKey: ['auth-sessions'], queryFn: authApi.sessions });
  const sessions = sessionsQuery.data ?? [];

  const changePassword = useMutation({ mutationFn: () => authApi.changePassword(pw), onSuccess: () => { toast.success('Password changed', { description: 'Other sessions and tokens were signed out.' }); setPw({ current_password: '', password: '', password_confirmation: '' }); void sessionsQuery.refetch(); }, onError: (e) => toast.error(errorText(e)) });
  const setup = useMutation({ mutationFn: authApi.setupTwoFactor, onSuccess: (data) => setTwoFaSetup(data), onError: (e) => toast.error(errorText(e)) });
  const enable = useMutation({ mutationFn: () => authApi.enableTwoFactor(code.trim()), onSuccess: () => { toast.success('Two-factor authentication enabled'); setTwoFaSetup(null); setCode(''); onChanged(); }, onError: (e) => toast.error(errorText(e)) });
  const disable = useMutation({ mutationFn: () => authApi.disableTwoFactor({ password: disableForm.password, code: disableForm.code.trim() }), onSuccess: () => { toast.success('Two-factor authentication disabled'); setDisableForm({ open: false, password: '', code: '' }); onChanged(); }, onError: (e) => toast.error(errorText(e)) });
  const revokeSession = useMutation({ mutationFn: (id: string) => authApi.revokeSession(id), onSuccess: () => { toast.success('Session revoked'); void sessionsQuery.refetch(); }, onError: (e) => toast.error(errorText(e)) });

  const passkeysQuery = useQuery({ queryKey: ['auth-passkeys'], queryFn: authApi.passkeys });
  const passkeys = passkeysQuery.data ?? [];
  const [passkeySupported, setPasskeySupported] = React.useState(false);
  const [passkeyDialogOpen, setPasskeyDialogOpen] = React.useState(false);
  const [passkeyName, setPasskeyName] = React.useState('');
  const [removePasskeyTarget, setRemovePasskeyTarget] = React.useState<Passkey | null>(null);
  React.useEffect(() => { setPasskeySupported(passkeysSupported()); }, []);
  const registerPasskey = useMutation({
    mutationFn: async (name: string) => {
      const options = await authApi.passkeyRegisterOptions();
      const credential = await createPasskeyCredential(options);
      return authApi.passkeyRegister({ name, ...credential });
    },
    onSuccess: (res) => { toast.success(res.message); setPasskeyDialogOpen(false); setPasskeyName(''); void passkeysQuery.refetch(); onChanged(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const removePasskey = useMutation({
    mutationFn: (id: number) => authApi.deletePasskey(id),
    onSuccess: () => { toast.success('Passkey removed'); setRemovePasskeyTarget(null); void passkeysQuery.refetch(); onChanged(); },
    onError: (e) => toast.error(errorText(e)),
  });

  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <div className="space-y-4">
        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2"><Lock className="size-4 text-primary" /> Change password</CardTitle><CardDescription>Minimum 12 characters with upper and lower case letters, numbers and symbols. Changing it signs out all other sessions and API tokens.</CardDescription></CardHeader>
          <form onSubmit={(e) => { e.preventDefault(); changePassword.mutate(); }}><CardContent className="space-y-4">
            <Field label="Current password" htmlFor="pw-cur"><PasswordInput id="pw-cur" autoComplete="current-password" value={pw.current_password} onChange={(e) => setPw({ ...pw, current_password: e.target.value })} /></Field>
            <div className="grid gap-4 sm:grid-cols-2"><Field label="New password" htmlFor="pw-new"><PasswordInput id="pw-new" autoComplete="new-password" value={pw.password} onChange={(e) => setPw({ ...pw, password: e.target.value })} /></Field><Field label="Confirm new password" htmlFor="pw-conf"><PasswordInput id="pw-conf" autoComplete="new-password" value={pw.password_confirmation} onChange={(e) => setPw({ ...pw, password_confirmation: e.target.value })} /></Field></div>
            <div className="flex justify-end"><Button type="submit" loading={changePassword.isPending} disabled={!pw.current_password || pw.password.length < 12 || pw.password !== pw.password_confirmation}><Save /> Update password</Button></div>
          </CardContent></form>
        </Card>

        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2"><Smartphone className="size-4 text-primary" /> Two-factor authentication (TOTP)</CardTitle><CardDescription>Add a time-based one-time code from any authenticator app (Aegis, 1Password, Bitwarden, Google Authenticator). Recovery codes are shown once when you set it up.</CardDescription></CardHeader>
          <CardContent className="space-y-4">
            {user?.two_factor_enabled ? (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-success/25 bg-success/[0.05] p-3.5"><div className="flex items-center gap-2.5"><CheckCircle2 className="size-4 text-success" /><div><p className="text-[13px] font-medium">Two-factor authentication is enabled</p><p className="text-xs text-muted-foreground">A code is required after every password sign-in.</p></div></div><Button variant="destructive-outline" size="sm" onClick={() => setDisableForm({ open: true, password: '', code: '' })}>Disable 2FA</Button></div>
            ) : twoFaSetup ? (
              <div className="space-y-4">
                <div className="flex flex-col items-center gap-4 rounded-xl border border-border bg-surface/50 p-5 sm:flex-row sm:items-start">
                  <div className="rounded-xl bg-white p-3"><QRCodeSVG value={twoFaSetup.otpauth_uri} size={148} /></div>
                  <div className="min-w-0 flex-1 space-y-2.5">
                    <p className="text-[13px] font-medium">1. Scan the QR code or enter this secret manually</p>
                    <div className="flex items-center gap-2 rounded-lg border border-border bg-surface px-2.5 py-2"><code className="min-w-0 flex-1 break-all font-mono text-xs">{twoFaSetup.secret}</code><CopyButton value={twoFaSetup.secret} /></div>
                    <p className="text-[13px] font-medium">Recovery codes — store these somewhere safe</p>
                    <div className="grid grid-cols-2 gap-1.5 rounded-lg border border-border bg-surface p-2.5 font-mono text-[11.5px]">{twoFaSetup.recovery_codes.map((c) => <span key={c}>{c}</span>)}</div>
                  </div>
                </div>
                <form onSubmit={(e) => { e.preventDefault(); enable.mutate(); }} className="flex flex-col gap-2 sm:flex-row"><Input value={code} onChange={(e) => setCode(e.target.value.replace(/[^0-9A-Za-z-]/g, ''))} placeholder="2. Enter the 6-digit code from your app" className="flex-1 text-center font-mono tracking-[0.3em]" maxLength={9} /><Button type="submit" loading={enable.isPending} disabled={code.length < 6}>Verify &amp; enable</Button></form>
              </div>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-3"><p className="text-[13px] text-muted-foreground">Two-factor authentication is currently disabled. Strongly recommended for a panel that controls your infrastructure.</p><Button variant="secondary" loading={setup.isPending} onClick={() => setup.mutate()}><ShieldCheck /> Set up 2FA</Button></div>
            )}
          </CardContent>
        </Card>
      </div>

      <div className="space-y-4">
        <Card>
          <CardHeader className="flex-row flex-wrap items-start justify-between gap-2 space-y-0">
            <div><CardTitle className="flex items-center gap-2"><KeyRound className="size-4 text-primary" /> Passkeys (WebAuthn)</CardTitle><CardDescription>Sign in with Face ID, Touch ID, Windows Hello, a hardware security key or your password manager. Passkeys are phishing-resistant and never leave your device.</CardDescription></div>
            <Button size="sm" variant="secondary" disabled={!passkeySupported} onClick={() => { setPasskeyName(''); setPasskeyDialogOpen(true); }}><Plus /> Add passkey</Button>
          </CardHeader>
          <CardContent className="space-y-2.5">
            {!passkeySupported ? <p className="rounded-xl border border-dashed border-border px-3 py-2.5 text-xs text-muted-foreground">This browser or connection does not support passkeys (requires HTTPS or localhost).</p> : null}
            {passkeysQuery.isLoading ? <div className="h-20 animate-pulse rounded-xl bg-muted/60" /> : passkeys.length === 0 ? <p className="rounded-xl border border-dashed border-border px-4 py-5 text-center text-xs text-muted-foreground">No passkeys registered yet. Add one to sign in without typing your password.</p> : passkeys.map((passkey) => (
              <div key={passkey.id} className="flex flex-col gap-2 rounded-xl border border-border bg-surface/50 p-3.5 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="text-[13px] font-medium">{passkey.name}</p>
                  <p className="mt-0.5 text-[11.5px] text-muted-foreground">Added {relativeTime(passkey.created_at)} · last used {passkey.last_used_at ? relativeTime(passkey.last_used_at) : 'never'}</p>
                </div>
                <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-danger" onClick={() => setRemovePasskeyTarget(passkey)}><Trash2 /> Remove</Button>
              </div>
            ))}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle className="flex items-center gap-2"><MonitorSmartphone className="size-4 text-primary" /> Active sessions</CardTitle><CardDescription>Browser sessions signed in to your account. Revoking a session signs that device out immediately.</CardDescription></CardHeader>
          <CardContent className="space-y-2.5">
            {sessionsQuery.isLoading ? <div className="h-24 animate-pulse rounded-xl bg-muted/60" /> : sessions.length === 0 ? <p className="rounded-xl border border-dashed border-border px-4 py-6 text-center text-xs text-muted-foreground">Session tracking uses the database session driver. Only the current session is shown when another driver is active.</p> : sessions.map((s: SessionInfo) => (
              <div key={s.id} className="flex flex-col gap-2 rounded-xl border border-border bg-surface/50 p-3.5 sm:flex-row sm:items-center sm:justify-between"><div className="min-w-0"><div className="flex flex-wrap items-center gap-2"><p className="text-[13px] font-medium">{s.ip_address || 'Unknown IP'}</p>{s.is_current ? <Badge variant="success">This device</Badge> : null}</div><p className="mt-0.5 line-clamp-1 max-w-md text-[11.5px] text-muted-foreground">{s.user_agent || 'Unknown browser'}</p><p className="mt-0.5 text-[11px] text-muted-foreground">Last active {relativeTime(new Date(s.last_activity * 1000).toISOString())}</p></div>{!s.is_current ? <Button variant="ghost" size="sm" className="text-muted-foreground hover:text-danger" loading={revokeSession.isPending && revokeSession.variables === s.id} onClick={() => revokeSession.mutate(s.id)}>Sign out</Button> : null}</div>
            ))}
          </CardContent>
        </Card>
        <Card>
          <CardHeader><CardTitle>Private access model</CardTitle></CardHeader>
          <CardContent className="space-y-2.5 text-[13px] leading-relaxed text-muted-foreground">
            <p>Cloud Panel has no public registration, no customer billing, no reseller features and no hosting plans. Only administrator accounts can sign in, and admin-only middleware protects every API route.</p>
            <p>Password resets are performed from the server CLI with <code className="font-mono text-xs">php artisan cloud:user &lt;email&gt; --reset</code>, never through an unauthenticated public endpoint.</p>
            <p>For defence in depth, put the panel behind a VPN, WireGuard, Tailscale or an access gateway such as Cloudflare Access. Optional OAuth is intentionally left disabled so there is no second login path to protect.</p>
            <p>Login attempts are rate limited (5/minute per email+IP), 2FA challenges are single-use and expire after 5 minutes, and all sessions use HttpOnly cookies with CSRF protection.</p>
          </CardContent>
        </Card>
      </div>

      <Dialog open={disableForm.open} onOpenChange={(open) => setDisableForm((s) => ({ ...s, open }))}><DialogContent size="sm"><DialogHeader><DialogTitle>Disable two-factor authentication</DialogTitle><DialogDescription>Confirm your password and a current authenticator or recovery code.</DialogDescription></DialogHeader><DialogBody className="space-y-4"><Field label="Password" htmlFor="dis-pw"><PasswordInput id="dis-pw" value={disableForm.password} onChange={(e) => setDisableForm({ ...disableForm, password: e.target.value })} /></Field><Field label="Authentication code"><Input value={disableForm.code} onChange={(e) => setDisableForm({ ...disableForm, code: e.target.value })} placeholder="000000 or recovery code" className="text-center font-mono tracking-[0.25em]" /></Field></DialogBody><DialogFooter><Button variant="ghost" onClick={() => setDisableForm({ open: false, password: '', code: '' })}>Cancel</Button><Button variant="destructive" loading={disable.isPending} disabled={!disableForm.password || disableForm.code.length < 6} onClick={() => disable.mutate()}>Disable 2FA</Button></DialogFooter></DialogContent></Dialog>

      <Dialog open={passkeyDialogOpen} onOpenChange={setPasskeyDialogOpen}><DialogContent size="sm"><DialogHeader><DialogTitle>Add a passkey</DialogTitle><DialogDescription>Give this passkey a name so you can recognise it later (for example “Work laptop” or “Pixel phone”). Your browser will then ask you to create it with Face ID, Touch ID, Windows Hello or a security key.</DialogDescription></DialogHeader><DialogBody><Field label="Passkey name" htmlFor="passkey-name" required><Input id="passkey-name" autoFocus placeholder="Work laptop" value={passkeyName} onChange={(e) => setPasskeyName(e.target.value)} maxLength={100} /></Field></DialogBody><DialogFooter><Button variant="ghost" onClick={() => setPasskeyDialogOpen(false)}>Cancel</Button><Button loading={registerPasskey.isPending} disabled={!passkeyName.trim()} onClick={() => registerPasskey.mutate(passkeyName.trim())}><KeyRound /> Create passkey</Button></DialogFooter></DialogContent></Dialog>
      <ConfirmDialog open={Boolean(removePasskeyTarget)} onOpenChange={(open) => !open && setRemovePasskeyTarget(null)} title={`Remove passkey “${removePasskeyTarget?.name ?? ''}”?`} description="You will no longer be able to sign in with this passkey. Your password and other passkeys keep working." confirmLabel="Remove passkey" loading={removePasskey.isPending} onConfirm={() => removePasskeyTarget && removePasskey.mutate(removePasskeyTarget.id)} />
    </div>
  );
}

// ---- System --------------------------------------------------------------

function SystemInfo() {
  const query = useSettingsQuery();
  if (query.isLoading) return <div className="h-64 animate-pulse rounded-2xl bg-muted/60" />;
  const sys = (query.data?.system || {}) as Record<string, string | undefined>;
  const items: [string, React.ReactNode][] = [
    ['Panel version', sys.panel_version], ['API framework', `Laravel ${sys.laravel_version}`], ['PHP', sys.php_version], ['Queue connection', sys.queue_connection], ['Session driver', sys.session_driver], ['Backup driver', sys.backup_driver], ['WebSocket gateway URL', sys.ws_public_url], ['Public registration', 'Disabled (private, admin-only)'], ['OAuth login', 'Disabled by design'], ['Docker socket exposure', 'Never exposed to the browser or workloads'], ['Server time', sys.server_time ? formatDate(String(sys.server_time)) : '—'],
  ];
  return (
    <div className="grid gap-4 xl:grid-cols-2">
      <Card><CardHeader><CardTitle>System information</CardTitle><CardDescription>Runtime details reported by the control plane</CardDescription></CardHeader><CardContent className="divide-y divide-border">{items.map(([label, value]) => <div key={label} className="flex flex-col gap-1 py-3 sm:flex-row sm:items-center sm:justify-between"><span className="text-[12.5px] text-muted-foreground">{label}</span><span className="break-all font-mono text-xs text-foreground sm:text-right">{String(value ?? '—')}</span></div>)}</CardContent></Card>
      <div className="space-y-4">
        <Card><CardHeader><CardTitle>Background workers</CardTitle><CardDescription>These processes must be running for deployments, metrics, certificates and backups.</CardDescription></CardHeader><CardContent className="space-y-2.5 text-[13px]">
          {[['Queue worker', 'php artisan queue:work — runs deployments, provisioning, backups and restores'], ['Scheduler', 'php artisan schedule:work — polls agents, syncs certificates, schedules backups'], ['WebSocket gateway', 'php artisan panel:ws-gateway — proxies browser terminals to agents']].map(([name, cmd]) => <div key={name} className="rounded-xl border border-border bg-surface/50 p-3.5"><p className="font-medium">{name}</p><code className="mt-1 block font-mono text-[11.5px] text-muted-foreground">{cmd}</code></div>)}
          <p className="text-xs leading-relaxed text-muted-foreground">Docker Compose starts all three automatically. If deployments stay in <span className="font-mono">queued</span>, check the <span className="font-mono">queue</span> container logs.</p>
        </CardContent></Card>
        <Card><CardHeader><CardTitle>Developer CLI</CardTitle><CardDescription>Deploy folders from your machine with the future-ready cloudctl CLI.</CardDescription></CardHeader><CardContent><CodeBlock>{`cloudctl login ${(query.data?.settings.panel_url || 'https://cloud.example.com').replace(/\/$/, '')}
cloudctl deploy --project myapp
cloudctl logs myapp
cloudctl status`}</CodeBlock></CardContent></Card>
      </div>
    </div>
  );
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return Object.values(error.errors)[0]?.[0] || error.message;
  return getErrorMessage(error);
}
