'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ArrowLeft, Gamepad2, Plus, Server, Settings2, ShieldCheck, Sparkles } from 'lucide-react';
import { cn, formatMb, getErrorMessage, RUNTIME_LOGOS } from '@cloud-panel/shared';
import type { GameTemplate } from '@cloud-panel/types';
import { ApiError, gameServersApi, nodesApi } from '@/lib/api';
import { PageHeader, ErrorState, CardsSkeleton } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, Input, NativeSelect, Switch, Textarea } from '@/components/ui/forms';

export default function NewGameServerPage() {
  const router = useRouter();
  const templatesQuery = useQuery({ queryKey: ['game-templates'], queryFn: gameServersApi.templates });
  const nodesQuery = useQuery({ queryKey: ['nodes'], queryFn: nodesApi.list });
  const templates = templatesQuery.data ?? [];
  const nodes = (nodesQuery.data ?? []).filter((n) => (n.roles ?? []).some((r) => ['game', 'general'].includes(r)) && n.status === 'online' && !n.maintenance_mode);

  const [selected, setSelected] = React.useState<GameTemplate | null>(null);
  const [form, setForm] = React.useState({ name: '', node_id: '', image: '', version: '', port: '', host_port: '', cpu_limit: '2', memory_limit_mb: '2048', disk_limit_mb: '10240', startup_command: '', sftp_enabled: true, sftp_port: '', backup_schedule: '', backup_retention_days: '14' });
  const [variables, setVariables] = React.useState<Record<string, string>>({});

  React.useEffect(() => { if (nodes.length > 0 && !form.node_id) setForm((f) => ({ ...f, node_id: nodes[0].id })); }, [nodes, form.node_id]);

  const choose = (template: GameTemplate) => {
    setSelected(template);
    const defaults: Record<string, string> = {};
    (template.variables ?? []).forEach((v) => { defaults[v.key] = String(v.default ?? ''); });
    setVariables(defaults);
    const versionKey = Object.keys(template.docker_images || {})[0] || 'latest';
    setForm((f) => ({ ...f, name: f.name || `${template.name} server`, image: template.default_image, version: template.default_version || '', port: String(template.default_port), host_port: '', startup_command: template.startup_command || '', sftp_enabled: true, sftp_port: '' }));
    void versionKey;
  };

  const create = useMutation({
    mutationFn: () => gameServersApi.create({
      name: form.name.trim(), node_id: form.node_id, game_template_id: selected!.id, image: form.image.trim() || selected!.default_image, version: form.version.trim() || null,
      port: Number(form.port) || selected!.default_port, host_port: form.host_port ? Number(form.host_port) : null, cpu_limit: Number(form.cpu_limit), memory_limit_mb: Number(form.memory_limit_mb), disk_limit_mb: Number(form.disk_limit_mb),
      startup_command: form.startup_command.trim() || null, variables, sftp_enabled: form.sftp_enabled, sftp_port: form.sftp_enabled && form.sftp_port ? Number(form.sftp_port) : null,
      backup_schedule: form.backup_schedule || null, backup_retention_days: Number(form.backup_retention_days),
    }),
    onSuccess: (res) => { toast.success('Installation started', { description: res.message }); router.push(`/game-servers/${res.data.id}`); },
    onError: (error) => toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)),
  });

  if (templatesQuery.isLoading) return <div className="space-y-4"><div className="h-12 w-72 animate-pulse rounded-xl bg-muted/60" /><CardsSkeleton count={6} /></div>;
  if (templatesQuery.error) return <ErrorState error={templatesQuery.error} onRetry={() => void templatesQuery.refetch()} />;

  return (
    <div className="space-y-5">
      <PageHeader title={selected ? `Configure ${selected.name}` : 'New game server'} description={selected ? selected.description || 'Configure resources, ports, variables and SFTP.' : 'Pick a game template. Every template is stored in the database and can be customized or extended in Settings → Templates.'} actions={<Button variant="secondary" asChild><Link href="/game-servers"><ArrowLeft /> Back to game servers</Link></Button>} />

      {!selected ? (
        <>
          {nodes.length === 0 ? <div className="mb-4 flex items-start gap-3 rounded-2xl border border-warning/25 bg-warning/[0.05] px-4 py-3 text-[13px] text-warning"><Server className="mt-0.5 size-4 shrink-0" /><span>No healthy node with the <span className="font-medium">game</span> role is online. You can prepare a template, but creation will fail until a game node is available.</span></div> : null}
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {templates.map((template) => (
              <button key={template.id} type="button" onClick={() => choose(template)} className="card-hover group rounded-2xl border border-border bg-card p-5 text-left">
                <div className="flex items-start justify-between gap-3">
                  <span className="flex size-11 items-center justify-center rounded-xl border border-primary/15 bg-primary/[0.06] text-primary"><Gamepad2 className="size-5" /></span>
                  <Badge variant={template.is_builtin ? 'secondary' : 'purple'}>{template.is_builtin ? template.game.replace('-', ' ') : 'Custom template'}</Badge>
                </div>
                <h3 className="mt-3 text-[15px] font-semibold group-hover:text-primary">{template.name}</h3>
                <p className="mt-1.5 line-clamp-2 text-[12.5px] leading-relaxed text-muted-foreground">{template.description || 'Configurable game server image.'}</p>
                <div className="mt-4 flex flex-wrap gap-1.5 text-[11px] text-muted-foreground"><Badge variant="outline">Port {template.default_port}/{template.protocol === 'both' ? 'tcp+udp' : template.protocol}</Badge>{template.supports_players ? <Badge variant="outline">Player count</Badge> : null}{template.supports_rcon ? <Badge variant="outline">RCON</Badge> : null}</div>
                <div className="mt-4 flex items-center justify-between border-t border-border pt-3 text-xs"><span className="truncate font-mono text-[11px] text-muted-foreground">{template.default_image}</span><span className="flex items-center gap-1 font-medium text-primary opacity-0 transition-opacity group-hover:opacity-100">Configure <Plus className="size-3.5" /></span></div>
              </button>
            ))}
          </div>
        </>
      ) : (
        <form onSubmit={(e) => { e.preventDefault(); if (!form.name.trim() || !form.node_id) { toast.error('Name and node are required'); return; } create.mutate(); }} className="grid gap-5 xl:grid-cols-[1fr_340px]">
          <div className="space-y-5">
            <Card>
              <CardHeader><CardTitle className="flex items-center gap-2"><Sparkles className="size-4 text-primary" /> Server details</CardTitle><CardDescription>Choose where the server runs and how players reach it.</CardDescription></CardHeader>
              <CardContent className="grid gap-4 sm:grid-cols-2">
                <Field label="Server name" htmlFor="gs-name" required><Input id="gs-name" placeholder="Survival world" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
                <Field label="Node" htmlFor="gs-node" required hint="Only nodes with the game or general role are listed."><NativeSelect id="gs-node" value={form.node_id} onChange={(e) => setForm({ ...form, node_id: e.target.value })}><option value="">Select node…</option>{nodes.map((n) => <option key={n.id} value={n.id}>{n.name} — {n.location || 'no location'}</option>)}</NativeSelect></Field>
                <Field label="Game port" htmlFor="gs-port" required hint="Container port players connect to."><Input id="gs-port" type="number" value={form.port} onChange={(e) => setForm({ ...form, port: e.target.value })} /></Field>
                <Field label="Public host port" htmlFor="gs-host-port" hint="Leave empty to publish the same port on the host. Must be free on the node."><Input id="gs-host-port" type="number" placeholder={form.port || String(selected.default_port)} value={form.host_port} onChange={(e) => setForm({ ...form, host_port: e.target.value })} /></Field>
                <Field label="Docker image" htmlFor="gs-image" className="sm:col-span-2" hint="Pre-filled from the template. You can override it with another compatible image."><Input id="gs-image" className="font-mono text-[12.5px]" value={form.image} onChange={(e) => setForm({ ...form, image: e.target.value })} /></Field>
                <Field label="Version" htmlFor="gs-version" hint="Passed to the template or listed as metadata; use the VERSION variable for Minecraft."><Input id="gs-version" placeholder={selected.default_version || 'latest'} value={form.version} onChange={(e) => setForm({ ...form, version: e.target.value })} /></Field>
                <Field label="Startup command override" htmlFor="gs-start" hint="Leave empty to use the template/image default."><Input id="gs-start" className="font-mono text-[12.5px]" placeholder={selected.startup_command || 'Image default'} value={form.startup_command} onChange={(e) => setForm({ ...form, startup_command: e.target.value })} /></Field>
              </CardContent>
            </Card>

            <Card>
              <CardHeader><CardTitle className="flex items-center gap-2"><Settings2 className="size-4 text-primary" /> Template variables</CardTitle><CardDescription>Environment variables used by the server image. Defaults come from the template; secrets are stored encrypted with the server configuration.</CardDescription></CardHeader>
              <CardContent className="grid gap-4 sm:grid-cols-2">
                {(selected.variables ?? []).map((v) => (
                  <Field key={v.key} label={<span className="flex items-center gap-1.5">{v.label}<code className="rounded bg-surface-2 px-1 py-0.5 font-mono text-[10px] text-muted-foreground">{v.key}</code>{v.secret ? <Badge variant="warning">secret</Badge> : null}</span>} htmlFor={`var-${v.key}`} hint={v.description}>
                    {v.type === 'select' && v.options?.length ? <NativeSelect id={`var-${v.key}`} value={variables[v.key] ?? ''} onChange={(e) => setVariables({ ...variables, [v.key]: e.target.value })}>{v.options.map((o) => <option key={o} value={o}>{o}</option>)}</NativeSelect> : v.type === 'boolean' ? <NativeSelect id={`var-${v.key}`} value={variables[v.key] ?? 'false'} onChange={(e) => setVariables({ ...variables, [v.key]: e.target.value })}><option value="true">true</option><option value="false">false</option></NativeSelect> : <><Input id={`var-${v.key}`} list={v.type === 'text' && v.options?.length ? `var-${v.key}-list` : undefined} type={v.secret ? 'password' : v.type === 'number' ? 'number' : 'text'} value={variables[v.key] ?? ''} onChange={(e) => setVariables({ ...variables, [v.key]: e.target.value })} />{v.type === 'text' && v.options?.length ? <datalist id={`var-${v.key}-list`}>{v.options.map((o) => <option key={o} value={o} />)}</datalist> : null}</>}
                  </Field>
                ))}
                {selected.slug === 'custom' ? <div className="rounded-xl border border-border bg-surface/50 p-3.5 text-xs leading-relaxed text-muted-foreground sm:col-span-2">Custom template: set the Docker image to any dedicated game server image that reads configuration from environment variables and listens on the configured port. If the image needs a command, set a startup command above. Files are stored in the mounted working directory and can be managed from the Files tab after creation.</div> : null}
              </CardContent>
            </Card>

            <Card>
              <CardHeader><CardTitle className="flex items-center gap-2"><ShieldCheck className="size-4 text-primary" /> Limits, SFTP &amp; backups</CardTitle><CardDescription>CPU, memory and ports are enforced by Docker. SFTP runs as an isolated sidecar container with its own credentials.</CardDescription></CardHeader>
              <CardContent className="grid gap-4 sm:grid-cols-3">
                <Field label="CPU limit (vCPU)" htmlFor="gs-cpu"><Input id="gs-cpu" type="number" step="0.25" value={form.cpu_limit} onChange={(e) => setForm({ ...form, cpu_limit: e.target.value })} /></Field>
                <Field label="Memory limit (MB)" htmlFor="gs-mem" hint="Keep the Java heap (MEMORY variable) below this."><Input id="gs-mem" type="number" step="128" value={form.memory_limit_mb} onChange={(e) => setForm({ ...form, memory_limit_mb: e.target.value })} /></Field>
                <Field label="Disk limit (MB)" htmlFor="gs-disk" hint="Tracked and alerted; not a hard quota."><Input id="gs-disk" type="number" step="512" value={form.disk_limit_mb} onChange={(e) => setForm({ ...form, disk_limit_mb: e.target.value })} /></Field>
                <div className="sm:col-span-3 grid gap-4 sm:grid-cols-3">
                  <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3.5"><span><span className="block text-[13px] font-medium">SFTP access</span><span className="block text-xs text-muted-foreground">Sidecar container</span></span><Switch checked={form.sftp_enabled} onCheckedChange={(v) => setForm({ ...form, sftp_enabled: v })} /></label>
                  <Field label="SFTP port" htmlFor="gs-sftp-port" hint="Leave empty to allocate 2022–2999."><Input id="gs-sftp-port" type="number" disabled={!form.sftp_enabled} placeholder="Auto" value={form.sftp_port} onChange={(e) => setForm({ ...form, sftp_port: e.target.value })} /></Field>
                  <Field label="Backup schedule" htmlFor="gs-schedule"><NativeSelect id="gs-schedule" value={form.backup_schedule} onChange={(e) => setForm({ ...form, backup_schedule: e.target.value })}><option value="">Manual only</option><option value="hourly">Every hour</option><option value="every_6_hours">Every 6 hours</option><option value="daily">Daily</option><option value="weekly">Weekly</option></NativeSelect></Field>
                </div>
              </CardContent>
            </Card>
          </div>

          <div className="space-y-4 xl:sticky xl:top-24 xl:self-start">
            <Card className="overflow-hidden">
              <div className="relative border-b border-border bg-surface-2/50 p-5"><div className="relative flex items-center gap-3"><span className="flex size-11 items-center justify-center rounded-xl border border-primary/25 bg-primary/10 text-primary"><Gamepad2 className="size-5" /></span><div className="min-w-0"><p className="truncate text-sm font-semibold">{form.name || selected.name}</p><p className="truncate text-xs text-muted-foreground">{selected.name} · {selected.game}</p></div></div></div>
              <CardContent className="space-y-3 p-5 pt-5 text-[13px]">
                <div className="flex justify-between gap-3"><span className="text-muted-foreground">Node</span><span className="text-right font-medium">{nodes.find((n) => n.id === form.node_id)?.name || 'Not selected'}</span></div>
                <div className="flex justify-between gap-3"><span className="text-muted-foreground">Players connect</span><span className="text-right font-mono">{form.host_port || form.port || selected.default_port}:{form.port || selected.default_port} / {selected.protocol}</span></div>
                <div className="flex justify-between gap-3"><span className="text-muted-foreground">Resources</span><span className="text-right font-medium">{form.cpu_limit} vCPU · {formatMb(Number(form.memory_limit_mb))} · {formatMb(Number(form.disk_limit_mb))}</span></div>
                <div className="flex justify-between gap-3"><span className="text-muted-foreground">SFTP</span><span className="text-right font-medium">{form.sftp_enabled ? `Port ${form.sftp_port || 'auto'}` : 'Disabled'}</span></div>
                <div className="rounded-lg border border-border bg-surface/50 px-3 py-2 font-mono text-[10.5px] text-muted-foreground">{form.image || selected.default_image}</div>
              </CardContent>
            </Card>
            <Button type="submit" size="lg" className="w-full" loading={create.isPending} disabled={nodes.length === 0}><Gamepad2 /> Install game server</Button>
            <Button type="button" variant="ghost" className="w-full" onClick={() => setSelected(null)}>← Choose another template</Button>
            <p className="px-2 text-center text-[11.5px] leading-relaxed text-muted-foreground">The container is created with restricted capabilities, no privileged mode and a persistent volume. You can change startup settings later without losing world data.</p>
          </div>
        </form>
      )}
    </div>
  );
}
