'use client';

import * as React from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { AlertTriangle, ArrowLeft, Clock, Copy, Eye, FolderKanban, Gamepad2, KeyRound, Play, Puzzle, RefreshCw, RotateCw, Save, ScrollText, Settings2, ShieldCheck, Square, SquareTerminal, Terminal, Trash2, Users, Wrench } from 'lucide-react';
import { cn, formatDate, formatMb, getErrorMessage, relativeTime } from '@cloud-panel/shared';
import type { Backup, GameServer, GameVariable } from '@cloud-panel/types';
import { ApiError, backupsApi, gameServersApi } from '@/lib/api';
import { PageHeader, EmptyState, ErrorState, ConfirmDialog, NameConfirmDialog, CopyButton, StatCard } from '@/components/shared';
import { FileManager } from '@/components/file-manager';
import { MinecraftModrinthTab } from '@/components/minecraft-modrinth';
import { MinecraftToolsPanel } from '@/components/minecraft-tools-panel';
import { ScheduledTasksPanel } from '@/components/scheduled-tasks-panel';
import { TerminalPane } from '@/components/terminal-pane';
import { gameTone } from '../page';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, Input, NativeSelect, Switch } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/overlays';

const TABS = [
  { value: 'console', label: 'Console', icon: SquareTerminal },
  { value: 'files', label: 'Files', icon: FolderKanban },
  { value: 'modrinth', label: 'Plugins & Mods', icon: Puzzle },
  { value: 'mc-tools', label: 'Players & Config', icon: Users },
  { value: 'cron', label: 'Cron Jobs', icon: Clock },
  { value: 'logs', label: 'Logs', icon: ScrollText },
  { value: 'backups', label: 'Backups', icon: ShieldCheck },
  { value: 'settings', label: 'Startup & settings', icon: Settings2 },
];

export default function GameServerDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const router = useRouter();
  const queryClient = useQueryClient();
  const [tab, setTab] = React.useState('console');
  const [quickCommand, setQuickCommand] = React.useState('');
  const [reinstallOpen, setReinstallOpen] = React.useState(false);
  const [wipe, setWipe] = React.useState(false);
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [deleteVolume, setDeleteVolume] = React.useState(true);
  const [sftp, setSftp] = React.useState<{ host: string | null; port: number | null; username: string | null; password: string | null; path: string } | null>(null);

  const query = useQuery({ queryKey: ['game-server', id], queryFn: () => gameServersApi.get(id), refetchInterval: (q) => (['installing', 'starting', 'stopping'].includes((q.state.data as GameServer | undefined)?.status || '') ? 2500 : 10_000) });
  const server = query.data;
  const logsQuery = useQuery({ queryKey: ['game-logs', id], queryFn: () => gameServersApi.logs(id), enabled: tab === 'logs', refetchInterval: tab === 'logs' ? 5000 : false });
  const backupsQuery = useQuery({ queryKey: ['game-backups', id], queryFn: () => backupsApi.list({ game_server_id: id, per_page: 20 }), enabled: tab === 'backups', refetchInterval: (q) => ((q.state.data?.data ?? []).some((b) => ['pending', 'running', 'restoring'].includes(b.status)) ? 2500 : false) });

  const refresh = () => { void queryClient.invalidateQueries({ queryKey: ['game-server', id] }); void queryClient.invalidateQueries({ queryKey: ['game-servers'] }); void queryClient.invalidateQueries({ queryKey: ['overview'] }); };

  const action = useMutation({
    mutationFn: (act: 'start' | 'stop' | 'restart' | 'kill') => gameServersApi.action(id, act),
    onSuccess: (_d, act) => { toast.success(`Server ${act === 'kill' ? 'killed' : act + 'ed'}`); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const reinstall = useMutation({
    mutationFn: (shouldWipe?: boolean) => gameServersApi.reinstall(id, shouldWipe ?? wipe),
    onSuccess: (res) => { toast.success('Reinstall started', { description: res.message }); setReinstallOpen(false); setWipe(false); refresh(); },
    onError: (e) => toast.error(errorText(e)),
  });
  const destroy = useMutation({
    mutationFn: () => gameServersApi.remove(id, { confirm_name: server?.name || '', remove_volume: deleteVolume }),
    onSuccess: () => { toast.success('Game server deleted'); void queryClient.invalidateQueries({ queryKey: ['game-servers'] }); void queryClient.invalidateQueries({ queryKey: ['overview'] }); router.push('/game-servers'); },
    onError: (e) => toast.error(errorText(e)),
  });
  const sendCommand = useMutation({
    mutationFn: (command: string) => gameServersApi.command(id, command),
    onSuccess: () => { setQuickCommand(''); toast.success('Command sent'); },
    onError: (e) => toast.error(errorText(e)),
  });
  const revealSftp = useMutation({ mutationFn: () => gameServersApi.revealSftp(id), onSuccess: (data) => setSftp(data), onError: (e) => toast.error(errorText(e)) });
  const backup = useMutation({ mutationFn: () => backupsApi.create({ type: 'game_server', game_server_id: id }), onSuccess: () => { toast.success('Backup started'); setTab('backups'); void queryClient.invalidateQueries({ queryKey: ['game-backups', id] }); }, onError: (e) => toast.error(errorText(e)) });
  const restore = useMutation({ mutationFn: (b: Backup) => backupsApi.restore(b.id), onSuccess: () => { toast.success('Restore started'); void queryClient.invalidateQueries({ queryKey: ['game-backups', id] }); setTimeout(refresh, 1500); }, onError: (e) => toast.error(errorText(e)) });

  if (query.isLoading) return <div className="space-y-4"><div className="h-20 animate-pulse rounded-2xl bg-muted/60" /><div className="h-80 animate-pulse rounded-2xl bg-muted/60" /></div>;
  if (query.error || !server) return <div className="space-y-4"><Button variant="ghost" size="sm" asChild><Link href="/game-servers"><ArrowLeft /> Game servers</Link></Button><ErrorState error={query.error} onRetry={() => void query.refetch()} /></div>;

  const s = server;
  const isMinecraftJava = s.template?.game === 'minecraft-java' || (Boolean(s.image?.startsWith('itzg/minecraft-server')) && s.template?.game !== 'minecraft-bedrock');
  const tabs = TABS.filter((t) => (t.value !== 'modrinth' && t.value !== 'mc-tools') || isMinecraftJava);
  const busy = action.isPending || ['installing', 'stopping'].includes(s.status);
  const address = `${s.public_host || 'your-server-ip'}:${s.host_port || s.port}`;
  const quickCommands = s.template?.game === 'minecraft-java' ? ['list', 'say Hello from Cloud Panel', 'save-all'] : s.template?.game === 'minecraft-bedrock' ? ['list', 'say Hello from Cloud Panel', 'save hold'] : ['status', 'help'];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><Link href="/game-servers" className="inline-flex items-center gap-1.5 hover:text-foreground"><ArrowLeft className="size-3.5" /> Game Servers</Link><span>/</span><span className="font-mono">{s.name}</span></div>
      <div className="flex flex-col gap-4 xl:flex-row xl:items-start xl:justify-between">
        <div className="flex min-w-0 items-start gap-4">
          <span className={cn('flex size-13 shrink-0 items-center justify-center rounded-2xl border', s.status === 'running' ? 'border-success/25 bg-success/10 text-success' : s.status === 'error' ? 'border-danger/25 bg-danger/10 text-danger' : 'border-primary/20 bg-primary/10 text-primary')}><Gamepad2 className="size-6" /></span>
          <div className="min-w-0"><div className="flex flex-wrap items-center gap-2.5"><h1 className="text-2xl font-semibold tracking-tight sm:text-[28px]">{s.name}</h1><StatusBadge label={s.status} tone={gameTone(s.status)} pulse={s.status === 'running' || ['installing', 'starting'].includes(s.status)} /></div><p className="mt-1.5 text-sm text-muted-foreground">{s.template?.name || 'Custom'} {s.version ? `· ${s.version}` : ''} · {s.node?.name || 'unknown node'} · <span className="font-mono">{s.image}</span></p></div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {s.status === 'running' ? <Button variant="secondary" loading={action.isPending && action.variables === 'stop'} disabled={busy} onClick={() => action.mutate('stop')}><Square /> Stop</Button> : s.status === 'offline' ? <Button loading={action.isPending && action.variables === 'start'} disabled={busy} onClick={() => action.mutate('start')}><Play /> Start</Button> : null}
          <Button variant="secondary" loading={action.isPending && action.variables === 'restart'} disabled={busy || s.status !== 'running'} onClick={() => action.mutate('restart')}><RotateCw /> Restart</Button>
          <Button variant="secondary" disabled={busy || s.status !== 'running'} onClick={() => action.mutate('kill')}><Square /> Kill</Button>
          <Button variant="secondary" disabled={busy} onClick={() => { setWipe(false); setReinstallOpen(true); }}><Wrench /> Reinstall</Button>
          <Button variant="destructive-outline" disabled={busy} onClick={() => { setDeleteVolume(true); setDeleteOpen(true); }}><Trash2 /> Delete</Button>
        </div>
      </div>

      {['installing', 'starting', 'stopping'].includes(s.status) ? <div className="flex items-center gap-3 rounded-2xl border border-accent/25 bg-accent/[0.05] px-4 py-3 text-[13px] text-accent"><RefreshCw className="size-4 animate-spin" /> {s.status === 'installing' ? 'Installing game server files and starting the container…' : `${s.status} server…`} This page updates automatically.</div> : null}
      {s.last_error ? (
        <div className="flex flex-wrap items-start justify-between gap-3 rounded-2xl border border-danger/25 bg-danger/[0.05] px-4 py-3 text-[13px] text-danger">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <span className="break-words">{s.last_error}</span>
          </div>
          {s.status === 'error' ? (
            <Button size="sm" variant="secondary" loading={reinstall.isPending} disabled={busy} onClick={() => reinstall.mutate(false)}>
              <Wrench /> Reinstall (keep files)
            </Button>
          ) : null}
        </div>
      ) : null}
      {s.template?.game === 'samp' ? <div className="rounded-2xl border border-border bg-surface/50 px-4 py-3 text-xs leading-relaxed text-muted-foreground"><span className="font-medium text-foreground">SA-MP note:</span> the game runtime container is running. Upload your <code className="font-mono">samp03svr</code> binaries, <code className="font-mono">server.cfg</code>, gamemodes and scripts via the Files tab or SFTP, then restart the server.</div> : null}
      {s.template?.game === 'fivem' ? <div className="rounded-2xl border border-border bg-surface/50 px-4 py-3 text-xs leading-relaxed text-muted-foreground"><span className="font-medium text-foreground">FiveM note:</span> set your Cfx.re license key in the FS_KEY variable and upload a server data directory through SFTP or the Files tab before players can connect.</div> : null}

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard label="Server address" value={<span className="font-mono">{s.public_host || 'your-server-ip'}</span>} icon={Gamepad2} tone="purple" hint={<span>Port {s.host_port || s.port} · {s.template?.protocol === 'both' ? 'TCP + UDP' : s.template?.protocol || 'tcp'} · extra ports {s.additional_ports?.map((p) => p.port).join(', ') || 'none'}</span>} />
        <StatCard label="Players online" value={s.player_count !== null && s.player_count !== undefined ? `${s.player_count}${s.max_players ? ` / ${s.max_players}` : ''}` : '—'} icon={Users} tone="success" hint={<span>{s.template?.supports_players ? (s.template?.supports_rcon ? 'Queried through RCON when enabled' : 'Reported by the server when supported') : 'Not supported by this template'}</span>} />
        <StatCard label="Resources" value={`${s.cpu_limit} vCPU`} icon={ShieldCheck} tone="info" hint={<span>{formatMb(s.memory_limit_mb)} RAM · {formatMb(s.disk_limit_mb)} disk limit</span>} />
        <StatCard label="SFTP" value={s.sftp_username ? `Port ${s.sftp_port}` : 'Disabled'} icon={Terminal} tone="warning" hint={<span>{s.sftp_username ? `${s.public_host || 'server'} · user ${s.sftp_username}` : 'Reinstall with SFTP fields to enable'}</span>} />
      </div>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>{tabs.map((t) => <TabsTrigger key={t.value} value={t.value}><t.icon /> {t.label}</TabsTrigger>)}</TabsList>

        <TabsContent value="console" className="space-y-3">
          {s.status !== 'running' ? (
            <EmptyState icon={SquareTerminal} title={s.status === 'installing' ? 'Installing…' : s.status === 'error' ? 'Server needs attention' : 'Server is offline'} description={s.status === 'error' ? 'Check the error above and the Logs tab. Reinstall recreates the container while keeping your world data unless you choose to wipe it.' : 'Start the server to attach to its live console. The console writes commands directly to the server process stdin and streams its output.'} action={s.status === 'offline' ? <Button loading={action.isPending} onClick={() => action.mutate('start')}><Play /> Start server</Button> : s.status === 'error' ? <Button variant="secondary" onClick={() => { setWipe(false); setReinstallOpen(true); }}><Wrench /> Reinstall</Button> : null} />
          ) : (
            <>
              <TerminalPane target={{ game_server_id: id }} mode="console" title={`${s.name} · live console`} heightClass="h-[440px]" hint="Live stdin/stdout attached to the server process. Every command and session is audit logged; sessions expire after inactivity." />
              <Card><CardContent className="p-4 pt-4">
                <form onSubmit={(e) => { e.preventDefault(); if (quickCommand.trim()) sendCommand.mutate(quickCommand.trim()); }} className="flex flex-col gap-2 sm:flex-row">
                  <Input value={quickCommand} onChange={(e) => setQuickCommand(e.target.value)} placeholder="Send a command to the server console, e.g. say Hello players!" className="flex-1 font-mono text-[12.5px]" icon={<Terminal />} />
                  <Button type="submit" loading={sendCommand.isPending} disabled={!quickCommand.trim()}>Send command</Button>
                </form>
                <div className="mt-3 flex flex-wrap gap-1.5">{quickCommands.map((c) => <Button key={c} type="button" variant="secondary" size="xs" onClick={() => sendCommand.mutate(c)} disabled={sendCommand.isPending} className="font-mono">{c}</Button>)}</div>
                <p className="mt-2 text-[11.5px] text-muted-foreground">Commands are written to the server container&apos;s stdin. Images that read console commands from stdin (Minecraft, Paper, Purpur, Fabric, Forge, NeoForge, Velocity, Waterfall, Bedrock) respond immediately.</p>
              </CardContent></Card>
            </>
          )}
        </TabsContent>

        <TabsContent value="files">
          <FileManager target={{ kind: 'game', id }} title={`Server files — ${s.name}`} />
        </TabsContent>

        {isMinecraftJava ? (
          <TabsContent value="modrinth">
            <MinecraftModrinthTab serverId={id} serverStatus={s.status} />
          </TabsContent>
        ) : null}

        <TabsContent value="logs">
          <Card className="overflow-hidden bg-[#07080d]"><div className="flex items-center justify-between border-b border-white/[0.07] px-4 py-3"><div className="flex items-center gap-2 text-[13px] font-medium text-slate-100"><ScrollText className="size-4 text-slate-400" /> Server logs</div><div className="flex gap-2"><CopyButton value={logsQuery.data?.logs || ''} label="Copy" size="sm" className="h-8 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100" /><Button variant="ghost" size="sm" className="h-8 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100" onClick={() => void logsQuery.refetch()}><RefreshCw className={cn(logsQuery.isFetching && 'animate-spin')} /> Refresh</Button></div></div><div className="max-h-[540px] min-h-[280px] overflow-auto p-4 font-mono text-[12.5px] leading-relaxed text-slate-300">{logsQuery.isLoading ? 'Loading logs…' : logsQuery.data?.available ? <pre className="whitespace-pre-wrap break-words">{logsQuery.data.logs || 'No logs yet.'}</pre> : <p className="text-slate-400">{logsQuery.data?.message || 'Logs unavailable.'}</p>}</div></Card>
        </TabsContent>

        <TabsContent value="backups" className="space-y-4">
          <Card><CardHeader className="flex-row items-center justify-between space-y-0"><div><CardTitle>Server backups</CardTitle><CardDescription>World data is archived from the server&apos;s persistent volume and stored on the backup disk, outside the game container.</CardDescription></div><Button size="sm" loading={backup.isPending} onClick={() => backup.mutate()}><PlusIcon /> Back up now</Button></CardHeader>
            <CardContent className="space-y-2.5">
              {backupsQuery.isLoading ? <div className="h-24 animate-pulse rounded-xl bg-muted/60" /> : (backupsQuery.data?.data ?? []).length === 0 ? <EmptyState icon={ShieldCheck} title="No backups yet" description="Create a manual backup or schedule automatic ones in Startup & settings. Restores stop the server, replace files and start it again." className="py-8" /> : (backupsQuery.data?.data ?? []).map((b) => (
                <div key={b.id} className="flex flex-col gap-3 rounded-xl border border-border bg-surface/50 p-4 sm:flex-row sm:items-center"><div className="min-w-0 flex-1"><div className="flex flex-wrap items-center gap-2"><StatusBadge label={b.status} tone={b.status === 'completed' ? 'success' : b.status === 'failed' ? 'danger' : 'info'} pulse={['pending', 'running', 'restoring'].includes(b.status)} />{b.verified_at ? <Badge variant="success">Verified</Badge> : null}{b.restored_at ? <Badge variant="info">Restored {relativeTime(b.restored_at)}</Badge> : null}</div><p className="mt-1 text-[13px] font-medium">{b.name}</p><p className="text-xs text-muted-foreground">{formatDate(b.created_at)} · {b.size_bytes ? `${(b.size_bytes / 1024 / 1024).toFixed(2)} MB` : '—'} · {b.triggered_by}{b.error_message ? ` · ${b.error_message}` : ''}</p></div><div className="flex shrink-0 gap-1.5">{b.status === 'completed' ? <Button variant="ghost" size="sm" asChild><a href={backupsApi.downloadUrl(b.id)}>Download</a></Button> : null}{b.status === 'completed' ? <Button variant="secondary" size="sm" loading={restore.isPending && restore.variables?.id === b.id} onClick={() => { if (window.confirm('Restore this backup? The server will be stopped and its files replaced.')) restore.mutate(b); }}><RotateCw /> Restore</Button> : null}</div></div>
              ))}
            </CardContent>
          </Card>
        </TabsContent>

        <TabsContent value="settings" className="space-y-4">
          <GameServerSettingsCard key={s.id} server={s} onSaved={refresh} />

          <div className="grid gap-4 lg:grid-cols-2">
            <Card>
              <CardHeader><CardTitle>SFTP access</CardTitle><CardDescription>A dedicated SFTP sidecar serves the same persistent volume with its own credentials.</CardDescription></CardHeader>
              <CardContent>
                {s.sftp_username ? (
                  sftp ? (
                    <div className="space-y-2.5">
                      {[['Host', sftp.host || '—'], ['Port', String(sftp.port || '—')], ['Username', sftp.username || '—'], ['Password', sftp.password || '—']].map(([label, value]) => (
                        <div key={label} className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface/50 px-3 py-2.5"><span className="text-xs text-muted-foreground">{label}</span><div className="flex min-w-0 items-center gap-1"><code className="truncate font-mono text-xs">{value}</code>{label !== 'Port' ? <CopyButton value={value} /> : null}</div></div>
                      ))}
                      <p className="text-[11.5px] text-muted-foreground">Connect with any SFTP client and browse directly to the game volume. Changes are visible immediately to the server.</p>
                    </div>
                  ) : <div className="flex flex-col items-start gap-3"><p className="text-[13px] text-muted-foreground">SFTP user <code className="font-mono text-foreground">{s.sftp_username}</code> · port <code className="font-mono text-foreground">{s.sftp_port}</code></p><Button variant="secondary" loading={revealSftp.isPending} onClick={() => revealSftp.mutate()}><Eye /> Reveal password</Button></div>
                ) : <p className="text-[13px] text-muted-foreground">SFTP is disabled for this server. Delete and recreate it with SFTP enabled, or use the Files tab.</p>}
              </CardContent>
            </Card>
            <Card>
              <CardHeader><CardTitle>Game details</CardTitle></CardHeader>
              <CardContent className="space-y-2 text-[13px]">
                {[['Template', s.template?.name || '—'], ['Game', s.template?.game || '—'], ['Image', s.image || '—'], ['Node', s.node?.name || '—'], ['Container', s.container_name || '—'], ['Volume', s.volume_name || '—'], ['Container port', `${s.port} / ${s.template?.protocol || 'tcp'}`], ['Public host port', String(s.host_port || s.port)]].map(([k, v]) => (
                  <div key={k} className="flex items-start justify-between gap-3 border-b border-border/60 py-1.5 last:border-0"><span className="shrink-0 text-muted-foreground">{k}</span><code className="break-all text-right font-mono text-[11.5px] text-foreground">{v}</code></div>
                ))}
              </CardContent>
            </Card>
          </div>
        </TabsContent>

        {isMinecraftJava ? (
          <TabsContent value="mc-tools">
            <MinecraftToolsPanel server={s} />
          </TabsContent>
        ) : null}

        <TabsContent value="cron">
          <ScheduledTasksPanel targetType="game_server" targetId={id} />
        </TabsContent>
      </Tabs>

      <Dialog open={reinstallOpen} onOpenChange={setReinstallOpen}>
        <DialogContent size="sm">
          <DialogHeader><DialogTitle>Reinstall {s.name}</DialogTitle><DialogDescription>The game container and SFTP sidecar are recreated. By default the existing data volume is kept so worlds and configurations survive.</DialogDescription></DialogHeader>
          <DialogBody><label className="flex items-start gap-2.5 rounded-xl border border-danger/25 bg-danger/[0.04] p-3.5 text-[13px]"><input type="checkbox" checked={wipe} onChange={(e) => setWipe(e.target.checked)} className="mt-0.5 size-4 accent-[var(--danger)]" /><span><span className="block font-medium text-danger">Wipe all server files first</span><span className="block text-xs leading-relaxed text-muted-foreground">Deletes the data volume before reinstalling. Worlds, configs and plugins are permanently lost unless you have a backup.</span></span></label></DialogBody>
          <DialogFooter><Button variant="ghost" onClick={() => setReinstallOpen(false)}>Cancel</Button><Button variant={wipe ? 'destructive' : 'default'} loading={reinstall.isPending} onClick={() => reinstall.mutate(wipe)}><Wrench /> {wipe ? 'Wipe & reinstall' : 'Reinstall (keep files)'}</Button></DialogFooter>
        </DialogContent>
      </Dialog>

      <NameConfirmDialog open={deleteOpen} onOpenChange={setDeleteOpen} title="Delete game server" description="The game container and SFTP sidecar are removed immediately. Stored backups remain available." expectedName={s.name} confirmLabel="Delete game server" loading={destroy.isPending} onConfirm={() => destroy.mutate()}>
        <label className="flex items-start gap-2.5 rounded-xl border border-border bg-surface/60 p-3 text-[13px]"><input type="checkbox" checked={deleteVolume} onChange={(e) => setDeleteVolume(e.target.checked)} className="mt-0.5 size-4 accent-[var(--danger)]" /><span><span className="block font-medium">Delete server files (data volume)</span><span className="block text-xs text-muted-foreground">Uncheck to preserve the volume for manual recovery.</span></span></label>
      </NameConfirmDialog>
    </div>
  );
}

function GameServerSettingsCard({ server, onSaved }: { server: GameServer; onSaved: () => void }) {
  const [settings, setSettings] = React.useState(() => ({
    image: server.image || server.template?.default_image || '',
    cpu_limit: String(server.cpu_limit),
    memory_limit_mb: String(server.memory_limit_mb),
    disk_limit_mb: String(server.disk_limit_mb),
    startup_command: server.startup_command || server.template?.startup_command || '',
    backup_schedule: server.backup_schedule || '',
    backup_retention_days: String(server.backup_retention_days ?? 14),
  }));
  const [variables, setVariables] = React.useState<Record<string, string>>(() => {
    const defaults: Record<string, string> = {};
    (server.template?.variables ?? []).forEach((v) => { defaults[v.key] = String(server.variables?.[v.key] ?? v.default ?? ''); });
    return defaults;
  });

  const saveSettings = useMutation({
    mutationFn: () => gameServersApi.update(server.id, {
      image: settings.image.trim() || undefined,
      cpu_limit: Number(settings.cpu_limit),
      memory_limit_mb: Number(settings.memory_limit_mb),
      disk_limit_mb: Number(settings.disk_limit_mb),
      startup_command: settings.startup_command || null,
      backup_schedule: settings.backup_schedule || null,
      backup_retention_days: Number(settings.backup_retention_days),
      variables,
    }),
    onSuccess: (res) => { toast.success('Settings saved', { description: res.message }); onSaved(); },
    onError: (e) => toast.error(errorText(e)),
  });

  return (
    <Card>
      <CardHeader><CardTitle>Startup configuration</CardTitle><CardDescription>Saving changed startup settings or variables recreates the container with the same data volume and restarts the server.</CardDescription></CardHeader>
      <CardContent className="space-y-5">
        <div className="grid gap-4 sm:grid-cols-3">
          <Field label="CPU limit (vCPU)" htmlFor="g-s-cpu"><Input id="g-s-cpu" type="number" step="0.25" value={settings.cpu_limit} onChange={(e) => setSettings({ ...settings, cpu_limit: e.target.value })} /></Field>
          <Field label="Memory limit (MB)" htmlFor="g-s-mem"><Input id="g-s-mem" type="number" step="128" value={settings.memory_limit_mb} onChange={(e) => setSettings({ ...settings, memory_limit_mb: e.target.value })} /></Field>
          <Field label="Disk limit (MB)" htmlFor="g-s-disk"><Input id="g-s-disk" type="number" step="512" value={settings.disk_limit_mb} onChange={(e) => setSettings({ ...settings, disk_limit_mb: e.target.value })} /></Field>
          <Field label="Docker image" htmlFor="g-s-image" className="sm:col-span-3" hint="Change runtime without losing world data, e.g. itzg/minecraft-server:java25 for Minecraft 26.x, java21 or java17 for older versions. Saving recreates the container."><Input id="g-s-image" className="font-mono text-[12.5px]" value={settings.image} onChange={(e) => setSettings({ ...settings, image: e.target.value })} /></Field>
          <Field label="Startup command" htmlFor="g-s-start" className="sm:col-span-2" hint="Single line. Leave as template default unless the image needs a custom launch command."><Input id="g-s-start" className="font-mono text-[12.5px]" placeholder={server.template?.startup_command || 'Image default'} value={settings.startup_command} onChange={(e) => setSettings({ ...settings, startup_command: e.target.value })} /></Field>
          <Field label="Backup schedule" htmlFor="g-s-schedule"><NativeSelect id="g-s-schedule" value={settings.backup_schedule} onChange={(e) => setSettings({ ...settings, backup_schedule: e.target.value })}><option value="">Manual only</option><option value="hourly">Every hour</option><option value="every_6_hours">Every 6 hours</option><option value="daily">Daily</option><option value="weekly">Weekly</option></NativeSelect></Field>
          <Field label="Backup retention (days)" htmlFor="g-s-ret"><Input id="g-s-ret" type="number" value={settings.backup_retention_days} onChange={(e) => setSettings({ ...settings, backup_retention_days: e.target.value })} /></Field>
        </div>
        <div>
          <p className="mb-2 text-[13px] font-medium">Template variables</p>
          <div className="grid gap-4 sm:grid-cols-2">
            {(server.template?.variables ?? []).map((v: GameVariable) => (
              <Field key={v.key} label={<span className="flex items-center gap-1.5">{v.label}<code className="rounded bg-surface-2 px-1 py-0.5 font-mono text-[10px] text-muted-foreground">{v.key}</code>{v.secret ? <Badge variant="warning">secret</Badge> : null}</span>} htmlFor={`g-var-${v.key}`} hint={v.description}>
                {v.type === 'select' && v.options?.length ? <NativeSelect id={`g-var-${v.key}`} value={variables[v.key] ?? ''} onChange={(e) => setVariables({ ...variables, [v.key]: e.target.value })}>{v.options.map((o) => <option key={o} value={o}>{o}</option>)}</NativeSelect> : v.type === 'boolean' ? <NativeSelect id={`g-var-${v.key}`} value={variables[v.key] ?? 'false'} onChange={(e) => setVariables({ ...variables, [v.key]: e.target.value })}><option value="true">true</option><option value="false">false</option></NativeSelect> : <><Input id={`g-var-${v.key}`} list={v.type === 'text' && v.options?.length ? `g-var-${v.key}-list` : undefined} type={v.secret ? 'password' : v.type === 'number' ? 'number' : 'text'} value={variables[v.key] ?? ''} onChange={(e) => setVariables({ ...variables, [v.key]: e.target.value })} />{v.type === 'text' && v.options?.length ? <datalist id={`g-var-${v.key}-list`}>{v.options.map((o) => <option key={o} value={o} />)}</datalist> : null}</>}
              </Field>
            ))}
          </div>
        </div>
        <div className="flex justify-end"><Button loading={saveSettings.isPending} onClick={() => saveSettings.mutate()}><Save /> Save &amp; reinstall container</Button></div>
      </CardContent>
    </Card>
  );
}

function PlusIcon() {
  return <span className="text-base leading-none">+</span>;
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return Object.values(error.errors)[0]?.[0] || error.message;
  return getErrorMessage(error);
}
