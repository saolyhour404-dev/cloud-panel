'use client';

import * as React from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  AlertTriangle, ArrowLeft, ArrowUpRight, CheckCircle2, Clock, Copy, Cpu, Database, ExternalLink, FileCode2, FolderKanban, GitBranch,
  Globe2, HardDrive, History, KeyRound, Layers, MemoryStick, MoreHorizontal, Play, Plus, RefreshCw, Rocket, RotateCw, ScrollText,
  Settings2, Square, SquareTerminal, Terminal, Trash2, XCircle,
} from 'lucide-react';
import {
  cn, DEPLOYMENT_STATUS_LABELS, formatBytes, formatCpu, formatDate, formatDuration, formatMb, getErrorMessage, PROJECT_STATUS_LABELS,
  PROJECT_STATUS_TONES, relativeTime,
} from '@cloud-panel/shared';
import type { Deployment, EnvironmentVariable, Project } from '@cloud-panel/types';
import { ApiError, nodesApi, projectsApi } from '@/lib/api';
import { ConnectDomainDialog, EditDomainDialog, type DomainWithExtra } from '@/components/domain-dialogs';
import { PageHeader, EmptyState, ErrorState, RuntimeMark, StatCard, KeyValue, CopyButton, ConfirmDialog, NameConfirmDialog, CodeBlock } from '@/components/shared';
import { FileManager } from '@/components/file-manager';
import { TerminalPane } from '@/components/terminal-pane';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Checkbox, Field, Input, NativeSelect, PasswordInput, Switch, Textarea } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, Progress, Skeleton, Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/overlays';

const TABS = [
  { value: 'overview', label: 'Overview', icon: Layers },
  { value: 'deployments', label: 'Deployments', icon: Rocket },
  { value: 'logs', label: 'Logs', icon: ScrollText },
  { value: 'environment', label: 'Environment', icon: KeyRound },
  { value: 'files', label: 'Files', icon: FolderKanban },
  { value: 'terminal', label: 'Terminal', icon: SquareTerminal },
  { value: 'settings', label: 'Settings', icon: Settings2 },
];

const ACTIVE_STATUSES = ['queued', 'preparing', 'building', 'deploying', 'healthcheck'];

function deploymentTone(status: string) {
  return PROJECT_STATUS_TONES[status] || 'neutral';
}

export default function ProjectDetailPage() {
  const params = useParams<{ id: string }>();
  const id = params.id;
  const router = useRouter();
  const queryClient = useQueryClient();
  const [tab, setTab] = React.useState('overview');
  const [logsAutoRefresh, setLogsAutoRefresh] = React.useState(true);
  const [logsTail, setLogsTail] = React.useState(250);
  const [openDeployment, setOpenDeployment] = React.useState<Deployment | null>(null);
  const [rollbackTarget, setRollbackTarget] = React.useState<Deployment | null>(null);
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [deleteVolume, setDeleteVolume] = React.useState(false);
  const [deleteForce, setDeleteForce] = React.useState(false);
  const [envDialog, setEnvDialog] = React.useState<{ open: boolean; variable?: EnvironmentVariable }>({ open: false });
  const [envForm, setEnvForm] = React.useState({ key: '', value: '', is_secret: false, build_time: false });
  const [envDelete, setEnvDelete] = React.useState<EnvironmentVariable | null>(null);
  const [connectDomainOpen, setConnectDomainOpen] = React.useState(false);
  const [editDomain, setEditDomain] = React.useState<DomainWithExtra | null>(null);

  const projectQuery = useQuery({
    queryKey: ['project', id],
    queryFn: () => projectsApi.get(id),
    refetchInterval: (query) => (['deploying', 'building'].includes((query.state.data as Project | undefined)?.status || '') ? 2500 : false),
  });
  const project = projectQuery.data;
  const nodesQuery = useQuery({ queryKey: ['nodes'], queryFn: nodesApi.list });
  const deploymentsQuery = useQuery({ queryKey: ['project-deployments', id], queryFn: () => projectsApi.deployments(id), enabled: Boolean(project) });
  const logsQuery = useQuery({ queryKey: ['project-logs', id, logsTail], queryFn: () => projectsApi.logs(id, logsTail), enabled: tab === 'logs', refetchInterval: tab === 'logs' && logsAutoRefresh ? 4000 : false });
  const envQuery = useQuery({ queryKey: ['project-env', id], queryFn: () => projectsApi.env(id), enabled: tab === 'environment' });
  const deploymentDetailQuery = useQuery({
    queryKey: ['deployment', openDeployment?.id, openDeployment?.project_id],
    queryFn: () => projectsApi.deployment(openDeployment!.project_id, openDeployment!.id),
    enabled: Boolean(openDeployment),
    refetchInterval: (query) => (ACTIVE_STATUSES.includes((query.state.data as Deployment | undefined)?.status || '') ? 2000 : false),
  });

  const refreshProject = () => {
    void queryClient.invalidateQueries({ queryKey: ['project', id] });
    void queryClient.invalidateQueries({ queryKey: ['project-deployments', id] });
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
  };

  const actionMutation = useMutation({
    mutationFn: async (action: 'deploy' | 'rebuild' | 'restart' | 'start' | 'stop') => {
      if (action === 'deploy') return projectsApi.deploy(id);
      if (action === 'rebuild') return projectsApi.rebuild(id);
      return projectsApi[action](id);
    },
    onSuccess: (_d, action) => {
      const labels = { deploy: 'Deployment queued', rebuild: 'Rebuild queued', restart: 'Container restarted', start: 'Project started', stop: 'Project stopped' };
      toast.success(labels[action]);
      refreshProject();
      if (action === 'deploy' || action === 'rebuild') setTab('deployments');
    },
    onError: (error) => toast.error(getErrorMessage(error)),
  });

  const rollbackMutation = useMutation({
    mutationFn: (deployment: Deployment) => projectsApi.rollback(id, deployment.id),
    onSuccess: () => { toast.success('Rollback queued', { description: 'The previous image is being started as a new deployment.' }); setRollbackTarget(null); refreshProject(); setTab('deployments'); },
    onError: (error) => toast.error(getErrorMessage(error)),
  });

  const deleteMutation = useMutation({
    mutationFn: () => projectsApi.remove(id, { remove_volume: deleteVolume, force: deleteForce }),
    onSuccess: () => { toast.success('Project deleted'); void queryClient.invalidateQueries({ queryKey: ['projects'] }); void queryClient.invalidateQueries({ queryKey: ['overview'] }); router.push('/projects'); },
    onError: (error) => toast.error(getErrorMessage(error)),
  });

  const envSaveMutation = useMutation({
    mutationFn: async () => {
      const payload = { key: envForm.key.trim(), value: envForm.value, is_secret: envForm.is_secret, build_time: envForm.build_time };
      if (envDialog.variable) {
        const update: { key?: string; value?: string; is_secret?: boolean; build_time?: boolean } = { key: payload.key, is_secret: payload.is_secret, build_time: payload.build_time };
        if (!(envDialog.variable.is_secret && envForm.value === '')) update.value = payload.value;
        return projectsApi.updateEnv(id, envDialog.variable.id, update);
      }
      return projectsApi.createEnv(id, payload);
    },
    onSuccess: () => { toast.success(envDialog.variable ? 'Variable updated' : 'Variable added', { description: 'Redeploy the project to apply environment changes.' }); setEnvDialog({ open: false }); void queryClient.invalidateQueries({ queryKey: ['project-env', id] }); refreshProject(); },
    onError: (error) => toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)),
  });

  const envDeleteMutation = useMutation({
    mutationFn: (variable: EnvironmentVariable) => projectsApi.deleteEnv(id, variable.id),
    onSuccess: () => { toast.success('Variable removed'); setEnvDelete(null); void queryClient.invalidateQueries({ queryKey: ['project-env', id] }); refreshProject(); },
    onError: (error) => toast.error(getErrorMessage(error)),
  });

  if (projectQuery.isLoading) {
    return <div className="space-y-5"><Skeleton className="h-16 w-full rounded-2xl" /><Skeleton className="h-10 w-[520px] max-w-full rounded-xl" /><div className="grid gap-4 lg:grid-cols-3">{[...Array(3)].map((_, i) => <Skeleton key={i} className="h-64 rounded-2xl" />)}</div></div>;
  }
  if (projectQuery.error || !project) {
    return <div className="space-y-4"><Button variant="ghost" size="sm" asChild><Link href="/projects"><ArrowLeft /> Projects</Link></Button><ErrorState error={projectQuery.error} onRetry={() => void projectQuery.refetch()} /></div>;
  }

  const p = project;
  const latest = p.latest_deployment;
  const isActive = Boolean(latest && ACTIVE_STATUSES.includes(latest.status) && p.status === 'deploying');
  const envVars: EnvironmentVariable[] = envQuery.data ?? p.environment_variables ?? [];
  const firstDomain = p.domains?.find((d) => d.verified_at);
  const appUrl = firstDomain ? `${firstDomain.ssl_enabled && !/\.(test|localhost|local|internal)$/.test(firstDomain.host.replace(/^\*\./, '')) ? 'https' : 'http'}://${firstDomain.host.replace(/^\*\./, 'www.')}` : null;
  const deployments = deploymentsQuery.data?.data ?? [];

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <Link href="/projects" className="inline-flex items-center gap-1.5 transition-colors hover:text-foreground"><ArrowLeft className="size-3.5" /> Projects</Link>
        <span>/</span><span className="font-mono">{p.slug}</span>
      </div>

      <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
        <div className="flex min-w-0 items-start gap-4">
          <RuntimeMark runtime={p.runtime} className="size-13 rounded-2xl text-xs" />
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <h1 className="truncate text-2xl font-semibold tracking-tight sm:text-[28px]">{p.name}</h1>
              <StatusBadge label={PROJECT_STATUS_LABELS[p.status] || p.status} tone={PROJECT_STATUS_TONES[p.status] || 'neutral'} pulse={p.status === 'deploying' || p.status === 'running'} />
            </div>
            <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-muted-foreground">{p.description || 'No description yet — add one in Settings.'}</p>
            <div className="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
              <span className="flex items-center gap-1.5"><Layers className="size-3.5" /> {p.runtime === 'auto' ? 'Auto-detect' : p.runtime}{p.runtime_version ? ` ${p.runtime_version}` : ''}</span>
              <span className="flex items-center gap-1.5"><ServerIcon /> {p.node?.name || 'No node assigned'}</span>
              <span className="flex items-center gap-1.5 font-mono">:{p.port}</span>
              <span className="flex items-center gap-1.5"><Clock className="size-3.5" /> Updated {relativeTime(p.updated_at)}</span>
            </div>
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {appUrl && p.status === 'running' ? <Button variant="secondary" asChild><a href={appUrl} target="_blank" rel="noreferrer"><ExternalLink /> Open app</a></Button> : null}
          {p.status === 'stopped' || p.status === 'draft' || p.status === 'failed' ? (
            <>
              {p.active_deployment_id ? <Button variant="secondary" loading={actionMutation.isPending} onClick={() => actionMutation.mutate('start')}><Play /> Start</Button> : null}
              <Button loading={actionMutation.isPending} disabled={(p.status as string) === 'deploying'} onClick={() => actionMutation.mutate('deploy')}><Rocket /> {p.active_deployment_id ? 'Redeploy' : 'Deploy now'}</Button>
            </>
          ) : (
            <Button loading={actionMutation.isPending} disabled={p.status === 'deploying'} onClick={() => actionMutation.mutate('deploy')}><Rocket /> Redeploy</Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button variant="secondary" size="icon" aria-label="More project actions"><MoreHorizontal /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-[210px]">
              <DropdownMenuLabel>Project actions</DropdownMenuLabel>
              <DropdownMenuItem disabled={actionMutation.isPending || p.status === 'deploying'} onSelect={() => actionMutation.mutate('rebuild')}><RefreshCw /> Rebuild without cache</DropdownMenuItem>
              <DropdownMenuItem disabled={actionMutation.isPending || p.status === 'deploying' || !p.active_deployment_id} onSelect={() => actionMutation.mutate('restart')}><RotateCw /> Restart container</DropdownMenuItem>
              {p.status !== 'stopped' && p.status !== 'draft' ? <DropdownMenuItem disabled={actionMutation.isPending || p.status === 'deploying'} onSelect={() => actionMutation.mutate('stop')}><Square /> Stop project</DropdownMenuItem> : null}
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={() => setTab('logs')}><ScrollText /> View runtime logs</DropdownMenuItem>
              <DropdownMenuItem onSelect={() => setTab('terminal')}><Terminal /> Open terminal</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem destructive disabled={p.status === 'deploying'} onSelect={() => { setDeleteVolume(false); setDeleteForce(false); setDeleteOpen(true); }}><Trash2 /> Delete project</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {isActive && latest ? (
        <Card className="overflow-hidden border-primary/25 bg-primary/[0.035]">
          <CardContent className="p-4 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-3">
                <span className="flex size-9 items-center justify-center rounded-xl bg-primary/15 text-primary"><RefreshCw className="size-4 animate-spin" /></span>
                <div>
                  <p className="text-[13.5px] font-medium">Deployment #{latest.number} in progress — {latest.step || 'working'}</p>
                  <p className="text-xs text-muted-foreground">The current production container stays live until the new one passes its health check.</p>
                </div>
              </div>
              <div className="flex items-center gap-3">
                <span className="font-mono text-sm font-semibold text-primary">{latest.progress}%</span>
                <Button size="sm" variant="secondary" onClick={() => { setTab('deployments'); setOpenDeployment(latest); }}>View live logs</Button>
              </div>
            </div>
            <Progress value={latest.progress} className="mt-3 h-1.5" />
          </CardContent>
        </Card>
      ) : null}

      {p.status === 'running' && p.active_deployment && !isActive && (!p.domains || p.domains.length === 0) ? (
        <Card className="border-primary/25 bg-primary/[0.03]">
          <CardContent className="flex flex-col gap-3 p-4 pt-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="flex items-start gap-3">
              <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-success/10 text-success"><CheckCircle2 className="size-4" /></span>
              <div>
                <p className="text-[13.5px] font-medium text-foreground">Deployment #{p.active_deployment.number} is live internally</p>
                <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">Connect a domain to serve this app publicly with a free Let&apos;s Encrypt HTTPS certificate. You can edit the port, redirects, path prefix and headers any time.</p>
              </div>
            </div>
            <Button size="sm" className="shrink-0" onClick={() => setConnectDomainOpen(true)}><Globe2 /> Connect domain</Button>
          </CardContent>
        </Card>
      ) : null}

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          {TABS.map((t) => <TabsTrigger key={t.value} value={t.value}><t.icon /> {t.label}{t.value === 'deployments' && latest ? <span className="ml-0.5 rounded-full bg-surface-2 px-1.5 text-[10px] text-muted-foreground">{deploymentsQuery.data?.meta?.total ?? ''}</span> : null}</TabsTrigger>)}
        </TabsList>

        {/* Overview */}
        <TabsContent value="overview" className="space-y-4">
          {!p.active_deployment ? (
            <Card className="overflow-hidden">
              <div className="relative p-6 sm:p-7">
                <div className="relative flex flex-col gap-5 lg:flex-row lg:items-center lg:justify-between">
                  <div className="max-w-2xl">
                    <Badge variant="purple" className="mb-3">Ready to launch</Badge>
                    <h2 className="text-xl font-semibold tracking-tight">This project hasn&apos;t been deployed yet</h2>
                    <p className="mt-2 text-sm leading-relaxed text-muted-foreground">Cloud Panel will fetch your source, detect the framework, build an isolated image, start the container with your limits and verify its health before sending traffic to it. If anything fails, the logs stay here and nothing in production is touched.</p>
                  </div>
                  <Button size="lg" loading={actionMutation.isPending} onClick={() => actionMutation.mutate('deploy')}><Rocket /> Deploy now</Button>
                </div>
              </div>
            </Card>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <StatCard label="CPU usage" value={p.stats ? `${p.stats.cpu_percent.toFixed(1)}%` : '—'} icon={Cpu} tone="purple" hint={<span>Limit {formatCpu(p.cpu_limit)}</span>} />
              <StatCard label="Memory usage" value={p.stats ? formatMb(p.stats.memory_usage_mb) : '—'} icon={MemoryStick} tone="success" hint={<span>Limit {formatMb(p.memory_limit_mb)} · {p.stats?.memory_percent ? `${p.stats.memory_percent.toFixed(0)}%` : 'idle'}</span>} />
              <StatCard label="Active release" value={`#${p.active_deployment.number}`} icon={Rocket} tone="info" hint={<span>{p.active_deployment.image_tag || 'Compose stack'}</span>} />
              <StatCard label="Deployed" value={p.active_deployment.finished_at ? formatDate(p.active_deployment.finished_at, false) : '—'} icon={Clock} tone="warning" hint={<span>{p.active_deployment.finished_at ? relativeTime(p.active_deployment.finished_at) : 'Not finished yet'}</span>} />
            </div>
          )}

          <div className="grid gap-4 xl:grid-cols-3">
            <Card className="xl:col-span-2">
              <CardHeader className="flex-row items-center justify-between space-y-0">
                <div><CardTitle>Runtime configuration</CardTitle><CardDescription>How this project is built, started and routed</CardDescription></div>
                <Button variant="ghost" size="sm" onClick={() => setTab('settings')}><Settings2 /> Edit</Button>
              </CardHeader>
              <CardContent>
                <dl className="grid gap-x-8 sm:grid-cols-2 lg:grid-cols-3">
                  <KeyValue label="Runtime"><span className="capitalize">{p.runtime === 'auto' ? 'Auto-detect' : p.runtime.replace('_', ' ')}</span>{p.runtime_version ? ` · ${p.runtime_version}` : ''}</KeyValue>
                  <KeyValue label="Deployment method"><span className="capitalize">{p.deployment_method.replace('_', ' ')}</span></KeyValue>
                  <KeyValue label="Container port"><span className="font-mono">{p.port}</span></KeyValue>
                  <KeyValue label="Start command"><span className="break-all font-mono text-xs">{p.start_command || (p.build_config.start_command as string) || 'Image / runtime default'}</span></KeyValue>
                  <KeyValue label="Health check"><span className="font-mono text-xs">{p.health_path || 'Running state only'}</span> <span className="text-xs text-muted-foreground">· {p.health_check_grace_seconds}s grace</span></KeyValue>
                  <KeyValue label="Source">
                    {p.repo_url ? <span className="inline-flex max-w-full items-center gap-1.5"><GitBranch className="size-3.5 shrink-0" /><span className="truncate text-xs">{p.repo_url}</span></span> : p.image ? <span className="break-all font-mono text-xs">{p.image}</span> : <span className="text-muted-foreground">Uploaded archive</span>}
                  </KeyValue>
                  <KeyValue label="Persistent volume"><span className="font-mono text-xs">cp-proj-{p.slug}</span> <span className="text-xs text-muted-foreground">→ /data</span></KeyValue>
                  <KeyValue label="Resource limits"><span>{formatCpu(p.cpu_limit)}</span> · <span>{formatMb(p.memory_limit_mb)}</span> · <span>{p.storage_limit_mb >= 1024 ? `${(p.storage_limit_mb / 1024).toFixed(1)} GB` : `${p.storage_limit_mb} MB`}</span></KeyValue>
                  <KeyValue label="Active container">{p.active_deployment?.container_name ? <span className="break-all font-mono text-xs">{p.active_deployment.container_name}</span> : <span className="text-muted-foreground">Not created yet</span>}</KeyValue>
                  <KeyValue label="Working directory"><span className="font-mono text-xs">{p.working_directory || 'Image default'}</span></KeyValue>
                  <KeyValue label="Backups">{p.backup_schedule ? <span className="capitalize">{p.backup_schedule.replace('_', ' ')}</span> : 'Manual only'} <span className="text-xs text-muted-foreground">· keep {p.backup_retention_days ?? 14} days</span></KeyValue>
                  <KeyValue label="Auto-deploy"><span>{p.auto_deploy ? 'Enabled for branch pushes' : 'Disabled'}</span></KeyValue>
                </dl>
              </CardContent>
            </Card>

            <div className="space-y-4">
              <Card>
                <CardHeader className="flex-row items-center justify-between space-y-0">
                  <div><CardTitle>Domains</CardTitle><CardDescription>Public vhosts &amp; HTTPS certificates</CardDescription></div>
                  <Button variant="ghost" size="sm" onClick={() => setConnectDomainOpen(true)}><Plus /> Connect</Button>
                </CardHeader>
                <CardContent className="space-y-2 pt-1">
                  {p.domains && p.domains.length > 0 ? p.domains.map((domain) => (
                    <div key={domain.id} className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface-2/40 px-3 py-2.5">
                      <div className="min-w-0">
                        <p className="truncate font-mono text-xs font-medium">{domain.host}</p>
                        <p className="mt-0.5 text-[11px] text-muted-foreground">→ port {domain.target_port} · {domain.dns_mode === 'cloudflare' ? 'Cloudflare DNS' : 'Manual DNS'}</p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <StatusBadge label={domain.ssl_enabled ? domain.certificate?.status === 'active' ? 'SSL active' : domain.certificate?.status === 'internal' ? 'Internal' : domain.verified_at ? 'SSL pending' : 'Pending' : 'HTTP'} tone={domain.certificate?.status === 'active' ? 'success' : domain.certificate?.status === 'internal' ? 'info' : domain.status === 'active' ? 'warning' : 'neutral'} />
                        <Button variant="ghost" size="icon-sm" aria-label={`Edit vhost for ${domain.host}`} title="Edit vhost & HTTPS" onClick={() => setEditDomain(domain as DomainWithExtra)}><Settings2 /></Button>
                      </div>
                    </div>
                  )) : (
                    <div className="rounded-xl border border-dashed border-border px-3 py-5 text-center">
                      <p className="text-xs leading-relaxed text-muted-foreground">No public domain yet. Connect one to get automatic HTTPS, then edit its vhost any time.</p>
                      <Button size="sm" variant="secondary" className="mt-3" onClick={() => setConnectDomainOpen(true)}><Globe2 /> Connect domain</Button>
                    </div>
                  )}
                </CardContent>
              </Card>

              <Card>
                <CardHeader><CardTitle>Connected databases</CardTitle><CardDescription>Injected into the container on the private network</CardDescription></CardHeader>
                <CardContent className="space-y-2 pt-1">
                  {p.databases && p.databases.length > 0 ? p.databases.map((db) => (
                    <Link key={db.id} href={`/databases/${db.id}`} className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface/50 px-3 py-2.5 transition-colors hover:border-border-strong">
                      <div className="flex items-center gap-2.5"><Database className="size-4 text-warning" /><div><p className="text-[13px] font-medium">{db.name}</p><p className="text-[11px] text-muted-foreground">{db.engine} {db.version} · internal :{db.internal_port}</p></div></div>
                      <ArrowUpRight className="size-3.5 text-muted-foreground" />
                    </Link>
                  )) : <p className="rounded-xl border border-dashed border-border px-3 py-5 text-center text-xs leading-relaxed text-muted-foreground">Connect a database from its detail page to inject DB_* variables automatically on the next deploy.</p>}
                </CardContent>
              </Card>
            </div>
          </div>

          {p.auto_deploy && p.webhook_url ? (
            <Card>
              <CardHeader><CardTitle>GitHub auto-deploy webhook</CardTitle><CardDescription>Point a GitHub repository webhook at this URL, set the content type to application/json and use the project secret as the webhook secret. Only pushes to <span className="font-mono">{p.repo_branch}</span> deploy.</CardDescription></CardHeader>
              <CardContent>
                <div className="flex items-center gap-2 rounded-xl border border-border bg-surface px-3 py-2">
                  <code className="min-w-0 flex-1 truncate font-mono text-xs">{p.webhook_url}</code>
                  <CopyButton value={p.webhook_url} />
                </div>
              </CardContent>
            </Card>
          ) : null}
        </TabsContent>

        {/* Deployments */}
        <TabsContent value="deployments" className="space-y-4">
          <Card className="overflow-hidden">
            <CardHeader className="flex-row items-center justify-between space-y-0">
              <div><CardTitle>Deployment history</CardTitle><CardDescription>Every build is isolated. A failed deployment never replaces the live container.</CardDescription></div>
              <Button size="sm" variant="secondary" onClick={() => void deploymentsQuery.refetch()}><RefreshCw className={deploymentsQuery.isFetching ? 'animate-spin' : ''} /> Refresh</Button>
            </CardHeader>
            <CardContent className="px-0 pb-0 pt-0">
              {deploymentsQuery.isLoading ? (
                <div className="space-y-2 p-5">{[...Array(4)].map((_, i) => <Skeleton key={i} className="h-14 w-full" />)}</div>
              ) : deployments.length === 0 ? (
                <EmptyState className="m-5 border-0" icon={Rocket} title="No deployments yet" description="Your first deployment will appear here with live progress, build logs and a rollback option." action={<Button size="sm" loading={actionMutation.isPending} onClick={() => actionMutation.mutate('deploy')}><Rocket /> Deploy now</Button>} />
              ) : (
                <div className="divide-y divide-border">
                  {deployments.map((d) => {
                    const active = ACTIVE_STATUSES.includes(d.status);
                    const isCurrent = p.active_deployment_id === d.id;
                    return (
                      <div key={d.id} className="flex flex-col gap-3 px-5 py-4 transition-colors hover:bg-surface-2/30 sm:flex-row sm:items-center">
                        <div className="flex min-w-0 flex-1 items-start gap-3">
                          <span className={cn('mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-xl border', d.status === 'success' ? 'border-success/20 bg-success/10 text-success' : d.status === 'failed' ? 'border-danger/20 bg-danger/10 text-danger' : 'border-primary/20 bg-primary/10 text-primary')}>
                            {d.status === 'success' ? <CheckCircle2 className="size-4" /> : d.status === 'failed' ? <XCircle className="size-4" /> : <RefreshCw className={cn('size-4', active && 'animate-spin')} />}
                          </span>
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-mono text-[13px] font-semibold">#{d.number}</span>
                              <StatusBadge label={DEPLOYMENT_STATUS_LABELS[d.status] || d.status} tone={deploymentTone(d.status)} pulse={active} />
                              {isCurrent ? <Badge variant="success">Live</Badge> : null}
                              {d.rollback_of_id ? <Badge variant="warning">Rollback</Badge> : null}
                              {d.commit_sha ? <span className="font-mono text-[11px] text-muted-foreground">{d.commit_sha.slice(0, 7)}</span> : null}
                            </div>
                            <p className="mt-1 line-clamp-1 text-[12.5px] text-muted-foreground">{d.error_message || d.commit_message || `${d.triggered_by ? `Triggered by ${d.triggered_by}` : 'System'} · ${formatDate(d.created_at)}`}</p>
                            {active ? <Progress value={d.progress} className="mt-2 h-1 max-w-xs" /> : null}
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-3 sm:justify-end">
                          <div className="hidden text-right text-[11.5px] text-muted-foreground sm:block">
                            <p>{relativeTime(d.created_at)}</p>
                            <p className="font-mono">{d.duration_seconds !== null && d.duration_seconds !== undefined ? formatDuration(d.duration_seconds) : active ? 'in progress' : '—'}</p>
                          </div>
                          <Button variant="secondary" size="sm" onClick={() => setOpenDeployment(d)}><ScrollText /> Logs</Button>
                          {d.status === 'success' && !isCurrent && d.image_tag ? (
                            <Button variant="outline" size="sm" onClick={() => setRollbackTarget(d)}><History /> Rollback</Button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* Logs */}
        <TabsContent value="logs">
          <Card className="overflow-hidden bg-[#07080d]">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-white/[0.07] px-4 py-3">
              <div className="flex items-center gap-2.5">
                <span className="flex size-8 items-center justify-center rounded-lg bg-white/[0.05] text-slate-300"><ScrollText className="size-4" /></span>
                <div><p className="text-[13px] font-medium text-slate-100">Runtime logs</p><p className="text-[11px] text-slate-500">{p.active_deployment?.container_name || 'No container yet'} · stdout &amp; stderr via Docker</p></div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <select value={logsTail} onChange={(e) => setLogsTail(Number(e.target.value))} className="h-8 rounded-lg border border-white/10 bg-white/[0.04] px-2 text-xs text-slate-300 outline-none">
                  <option value={100}>Last 100 lines</option><option value={250}>Last 250 lines</option><option value={500}>Last 500 lines</option><option value={1000}>Last 1000 lines</option><option value={2000}>Last 2000 lines</option>
                </select>
                <label className="flex h-8 cursor-pointer items-center gap-2 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 text-xs text-slate-300"><input type="checkbox" checked={logsAutoRefresh} onChange={(e) => setLogsAutoRefresh(e.target.checked)} className="size-3.5 accent-[#7c5cff]" /> Auto-refresh</label>
                <Button variant="ghost" size="sm" className="h-8 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100" onClick={() => void logsQuery.refetch()}><RefreshCw className={logsQuery.isFetching ? 'animate-spin' : ''} /> Refresh</Button>
                <CopyButton value={logsQuery.data?.logs || ''} label="Copy" size="sm" className="h-8 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100" />
              </div>
            </div>
            <div className="max-h-[560px] min-h-[320px] overflow-auto p-4 font-mono text-[12.5px] leading-relaxed text-slate-300">
              {logsQuery.isLoading ? <p className="text-slate-500">Loading logs…</p> : logsQuery.error ? <p className="text-red-400">{getErrorMessage(logsQuery.error)}</p> : logsQuery.data?.available ? (
                logsQuery.data.logs ? <pre className="whitespace-pre-wrap break-words">{logsQuery.data.logs}</pre> : <p className="text-slate-500">The container has not written any logs yet.</p>
              ) : <p className="text-slate-400">{logsQuery.data?.message || 'Logs are not available for this project yet. Deploy it first.'}</p>}
            </div>
          </Card>
        </TabsContent>

        {/* Environment */}
        <TabsContent value="environment" className="space-y-4">
          <Card className="overflow-hidden">
            <CardHeader className="flex-row items-center justify-between space-y-0">
              <div><CardTitle>Environment variables</CardTitle><CardDescription>Encrypted at rest. Redeploy the project after changing values to apply them.</CardDescription></div>
              <Button size="sm" onClick={() => { setEnvForm({ key: '', value: '', is_secret: false, build_time: false }); setEnvDialog({ open: true }); }}><Plus /> Add variable</Button>
            </CardHeader>
            <CardContent className="px-0 pb-2 pt-0">
              {envQuery.isLoading ? <div className="space-y-2 p-5">{[...Array(3)].map((_, i) => <Skeleton key={i} className="h-11 w-full" />)}</div> : envVars.length === 0 ? (
                <EmptyState className="m-5 border-0" icon={KeyRound} title="No environment variables" description="Add configuration such as APP_KEY, API credentials or feature flags. Secrets are encrypted with the panel key." action={<Button size="sm" onClick={() => { setEnvForm({ key: '', value: '', is_secret: false, build_time: false }); setEnvDialog({ open: true }); }}><Plus /> Add variable</Button>} />
              ) : (
                <div className="divide-y divide-border">
                  {envVars.map((v) => (
                    <div key={v.id} className="flex flex-col gap-2 px-5 py-3.5 sm:flex-row sm:items-center">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <code className="font-mono text-[13px] font-medium">{v.key}</code>
                          {v.is_secret ? <Badge variant="warning"><KeyRound /> Secret</Badge> : null}
                          {v.build_time ? <Badge variant="info">Build time</Badge> : null}
                        </div>
                        <code className="mt-1 block truncate font-mono text-xs text-muted-foreground">{v.value}</code>
                      </div>
                      <div className="flex items-center gap-1">
                        <Button variant="ghost" size="sm" onClick={() => { setEnvForm({ key: v.key, value: v.is_secret ? '' : v.value, is_secret: v.is_secret, build_time: v.build_time }); setEnvDialog({ open: true, variable: v }); }}><FileCode2 /> Edit</Button>
                        <Button variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-danger" onClick={() => setEnvDelete(v)} aria-label={`Delete ${v.key}`}><Trash2 /></Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
          <div className="rounded-xl border border-border bg-surface/50 px-4 py-3 text-xs leading-relaxed text-muted-foreground">Linked databases automatically inject <code className="rounded bg-surface-2 px-1 py-0.5 font-mono">DB_*</code> or <code className="rounded bg-surface-2 px-1 py-0.5 font-mono">REDIS_*</code> variables. Values defined here always take precedence over generated connection settings.</div>
        </TabsContent>

        {/* Files */}
        <TabsContent value="files">
          <FileManager target={{ kind: 'project', id }} title={`Persistent files — ${p.name}`} />
        </TabsContent>

        {/* Terminal */}
        <TabsContent value="terminal" className="space-y-3">
          {p.status !== 'running' ? (
            <EmptyState icon={SquareTerminal} title="Project is not running" description="Start or deploy the project to open an interactive shell inside its container. Terminals are isolated to this container and never touch the host." action={p.active_deployment_id ? <Button onClick={() => actionMutation.mutate('start')}><Play /> Start project</Button> : null} />
          ) : (
            <>
              <TerminalPane target={{ project_id: id }} mode="shell" title={`${p.name} · container shell`} hint="Every session is authorized with a single-use ticket, expires after inactivity and is written to the audit log. Changes inside the container filesystem disappear on redeploy unless stored in /data." />
              <p className="text-xs text-muted-foreground">Container: <span className="font-mono">{p.active_deployment?.container_name}</span> · connected as the container&apos;s default user through the node agent.</p>
            </>
          )}
        </TabsContent>

        {/* Settings */}
        <TabsContent value="settings">
          <ProjectSettings project={p} nodes={nodesQuery.data ?? []} onSaved={refreshProject} onDelete={() => { setDeleteVolume(false); setDeleteForce(false); setDeleteOpen(true); }} />
        </TabsContent>
      </Tabs>

      {/* Deployment logs modal */}
      <Dialog open={Boolean(openDeployment)} onOpenChange={(open) => !open && setOpenDeployment(null)}>
        <DialogContent size="xl" className="h-[86vh]">
          <DialogHeader>
            <DialogTitle className="flex flex-wrap items-center gap-2">Deployment #{openDeployment?.number} {deploymentDetailQuery.data ? <StatusBadge label={DEPLOYMENT_STATUS_LABELS[deploymentDetailQuery.data.status] || deploymentDetailQuery.data.status} tone={deploymentTone(deploymentDetailQuery.data.status)} pulse={ACTIVE_STATUSES.includes(deploymentDetailQuery.data.status)} /> : null}</DialogTitle>
            <DialogDescription>{openDeployment?.project?.name} · {formatDate(openDeployment?.created_at || null)} {openDeployment?.duration_seconds !== null && openDeployment?.duration_seconds !== undefined ? `· ${formatDuration(openDeployment.duration_seconds)}` : ''}</DialogDescription>
          </DialogHeader>
          {deploymentDetailQuery.data && ACTIVE_STATUSES.includes(deploymentDetailQuery.data.status) ? (
            <div className="border-b border-border bg-primary/[0.04] px-6 py-3">
              <div className="mb-2 flex items-center justify-between text-xs"><span className="font-medium text-primary">{deploymentDetailQuery.data.step || 'In progress'}</span><span className="font-mono text-muted-foreground">{deploymentDetailQuery.data.progress}%</span></div>
              <Progress value={deploymentDetailQuery.data.progress} />
            </div>
          ) : null}
          <DialogBody className="min-h-0 flex-1 bg-[#07080d] p-0">
            {deploymentDetailQuery.isLoading ? <div className="space-y-3 p-5">{[...Array(8)].map((_, i) => <Skeleton key={i} className="h-4 w-full bg-white/10" />)}</div> : deploymentDetailQuery.data ? (
              <div className="p-5 font-mono text-[12.5px] leading-relaxed text-slate-300">
                {deploymentDetailQuery.data.error_message ? <div className="mb-4 rounded-xl border border-red-400/25 bg-red-400/10 px-4 py-3 text-red-300"><span className="font-semibold">Error:</span> {deploymentDetailQuery.data.error_message}</div> : null}
                <pre className="whitespace-pre-wrap break-words">{deploymentDetailQuery.data.build_logs || 'No logs recorded for this deployment.'}</pre>
              </div>
            ) : deploymentDetailQuery.error ? <div className="p-5 text-sm text-red-300">{getErrorMessage(deploymentDetailQuery.error)}</div> : null}
          </DialogBody>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setOpenDeployment(null)}>Close</Button>
            {deploymentDetailQuery.data?.status === 'success' && openDeployment?.id !== p.active_deployment_id && deploymentDetailQuery.data.image_tag ? <Button onClick={() => { setRollbackTarget(deploymentDetailQuery.data!); setOpenDeployment(null); }}><History /> Roll back to this version</Button> : null}
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Rollback confirm */}
      <ConfirmDialog open={Boolean(rollbackTarget)} onOpenChange={(open) => !open && setRollbackTarget(null)} title={`Roll back to deployment #${rollbackTarget?.number}?`} description="Cloud Panel starts a new container from the previous image, waits for it to become healthy, then replaces the current container. The rollback is recorded in deployment history." confirmLabel="Start rollback" destructive={false} loading={rollbackMutation.isPending} onConfirm={() => rollbackTarget && rollbackMutation.mutate(rollbackTarget)}>
        <div className="rounded-xl border border-border bg-surface/60 p-3 text-xs leading-relaxed text-muted-foreground">
          <p>Image: <span className="font-mono text-foreground">{rollbackTarget?.image_tag}</span></p>
          <p className="mt-1">The rollback uses the current environment variables and resource limits. Database migrations are not reversed automatically.</p>
        </div>
      </ConfirmDialog>

      {/* Env variable dialog */}
      <Dialog open={envDialog.open} onOpenChange={(open) => setEnvDialog((s) => ({ ...s, open }))}>
        <DialogContent size="sm">
          <DialogHeader><DialogTitle>{envDialog.variable ? `Edit ${envDialog.variable.key}` : 'Add environment variable'}</DialogTitle><DialogDescription>Variables are injected when the container starts. Redeploy to apply changes.</DialogDescription></DialogHeader>
          <form onSubmit={(e) => { e.preventDefault(); envSaveMutation.mutate(); }}>
            <DialogBody className="space-y-4">
              <Field label="Key" htmlFor="env-key" required><Input id="env-key" className="font-mono text-[12.5px]" placeholder="APP_KEY" value={envForm.key} onChange={(e) => setEnvForm({ ...envForm, key: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '_') })} /></Field>
              <Field label="Value" htmlFor="env-value" hint={envDialog.variable?.is_secret ? 'Leave empty to keep the current secret value.' : undefined}><Textarea id="env-value" className="font-mono text-[12.5px]" placeholder={envDialog.variable?.is_secret ? '•••••••• (unchanged)' : 'Value'} value={envForm.value} onChange={(e) => setEnvForm({ ...envForm, value: e.target.value })} rows={3} /></Field>
              <div className="grid gap-2.5 sm:grid-cols-2">
                <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3 text-[13px]"><span><span className="block font-medium">Secret value</span><span className="block text-[11px] text-muted-foreground">Encrypt and mask</span></span><Switch checked={envForm.is_secret} onCheckedChange={(v) => setEnvForm({ ...envForm, is_secret: v })} /></label>
                <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3 text-[13px]"><span><span className="block font-medium">Build time</span><span className="block text-[11px] text-muted-foreground">Mark for builds</span></span><Switch checked={envForm.build_time} onCheckedChange={(v) => setEnvForm({ ...envForm, build_time: v })} /></label>
              </div>
            </DialogBody>
            <DialogFooter><Button type="button" variant="ghost" onClick={() => setEnvDialog({ open: false })}>Cancel</Button><Button type="submit" loading={envSaveMutation.isPending} disabled={!envForm.key.trim()}>{envDialog.variable ? 'Save changes' : 'Add variable'}</Button></DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      <ConfirmDialog open={Boolean(envDelete)} onOpenChange={(open) => !open && setEnvDelete(null)} title={`Delete ${envDelete?.key}?`} description="The variable is removed from future deployments. The currently running container keeps its existing environment until redeployed." confirmLabel="Delete variable" loading={envDeleteMutation.isPending} onConfirm={() => envDelete && envDeleteMutation.mutate(envDelete)} />

      {/* Delete project */}
      <NameConfirmDialog open={deleteOpen} onOpenChange={setDeleteOpen} title="Delete project" description="The active container, routing and panel records are removed. Existing backups are preserved." expectedName={p.name} confirmLabel="Delete project permanently" loading={deleteMutation.isPending} onConfirm={() => deleteMutation.mutate()}>
        <label className="flex items-start gap-2.5 rounded-xl border border-border bg-surface/60 p-3 text-[13px]"><input type="checkbox" checked={deleteVolume} onChange={(e) => setDeleteVolume(e.target.checked)} className="mt-0.5 size-4 accent-[var(--danger)]" /><span><span className="block font-medium">Also delete persistent volume</span><span className="block text-xs text-muted-foreground">Permanently removes <code className="font-mono">cp-proj-{p.slug}</code> and everything in /data.</span></span></label>
        <label className="flex items-start gap-2.5 rounded-xl border border-border bg-surface/60 p-3 text-[13px]"><input type="checkbox" checked={deleteForce} onChange={(e) => setDeleteForce(e.target.checked)} className="mt-0.5 size-4 accent-[var(--warning)]" /><span><span className="block font-medium">Force removal if the node is offline</span><span className="block text-xs text-muted-foreground">Deletes the panel record even when the container cannot be removed from the node.</span></span></label>
      </NameConfirmDialog>

      <ConnectDomainDialog
        open={connectDomainOpen}
        onOpenChange={setConnectDomainOpen}
        project={{ id: p.id, name: p.name, port: p.port, health_path: p.health_path }}
        onChanged={refreshProject}
      />
      <EditDomainDialog
        open={Boolean(editDomain)}
        onOpenChange={(open) => { if (!open) setEditDomain(null); }}
        domain={editDomain}
        onUpdated={(_domain, message) => {
          setEditDomain(null);
          refreshProject();
          toast.success('VHost updated', { description: message || 'Routing changes are being applied to the live container.' });
        }}
      />
    </div>
  );
}

function ServerIcon() {
  return <Cpu className="size-3.5" />;
}

function ProjectSettings({ project, nodes, onSaved, onDelete }: { project: Project; nodes: import('@cloud-panel/types').Node[]; onSaved: () => void; onDelete: () => void }) {
  const build = project.build_config || {};
  const [form, setForm] = React.useState({
    name: project.name, description: project.description || '', port: String(project.port), health_path: project.health_path || '',
    health_check_grace_seconds: String(project.health_check_grace_seconds ?? 60), cpu_limit: String(project.cpu_limit), memory_limit_mb: String(project.memory_limit_mb),
    storage_limit_mb: String(project.storage_limit_mb), start_command: project.start_command || '', working_directory: project.working_directory || '',
    node_id: project.node_id || '', backup_schedule: project.backup_schedule || '', backup_retention_days: String(project.backup_retention_days ?? 14),
    auto_deploy: Boolean(project.auto_deploy), repo_url: project.repo_url || '', repo_branch: project.repo_branch || 'main', image: project.image || '',
    source_token: '', build_command: String(build.build_command || ''), output_directory: String(build.output_directory || ''), package_manager: String(build.package_manager || 'auto'),
    dockerfile_path: String(build.dockerfile_path || 'Dockerfile'), compose_file: String(build.compose_file || 'docker-compose.yml'), service_name: String(build.service_name || ''),
    registry_server: String(build.registry_server || 'https://index.docker.io/v1/'), registry_username: String(build.registry_username || ''), registry_password: '',
    no_cache: Boolean(build.no_cache), spa_fallback: Boolean(build.spa_fallback), migrations: Boolean(build.migrations), queue_worker: Boolean(build.queue_worker), scheduler: Boolean(build.scheduler),
  });
  const [saving, setSaving] = React.useState(false);

  const save = async () => {
    setSaving(true);
    try {
      const buildConfig: Record<string, unknown> = {
        ...build,
        build_command: form.build_command || null, output_directory: form.output_directory || null, package_manager: form.package_manager,
        dockerfile_path: form.dockerfile_path, compose_file: form.compose_file, service_name: form.service_name,
        registry_server: form.registry_server, registry_username: form.registry_username,
        no_cache: form.no_cache, spa_fallback: form.spa_fallback, migrations: form.migrations, queue_worker: form.queue_worker, scheduler: form.scheduler,
      };
      if (form.registry_password) buildConfig.registry_password = form.registry_password;
      const payload: Record<string, unknown> = {
        name: form.name, description: form.description || null, port: Number(form.port), health_path: form.health_path, health_check_grace_seconds: Number(form.health_check_grace_seconds),
        cpu_limit: Number(form.cpu_limit), memory_limit_mb: Number(form.memory_limit_mb), storage_limit_mb: Number(form.storage_limit_mb),
        start_command: form.start_command || null, working_directory: form.working_directory || null, node_id: form.node_id || null,
        backup_schedule: form.backup_schedule || null, backup_retention_days: Number(form.backup_retention_days), auto_deploy: form.auto_deploy,
        build_config: buildConfig,
      };
      if (['github', 'gitlab', 'git', 'dockerfile', 'docker_compose'].includes(project.deployment_method)) { payload.repo_url = form.repo_url || null; payload.repo_branch = form.repo_branch || 'main'; }
      if (form.source_token) payload.source_token = form.source_token;
      if (project.deployment_method === 'image') payload.image = form.image || null;
      await projectsApi.update(project.id, payload);
      toast.success('Project settings saved', { description: 'Redeploy the project to apply changes to the running container.' });
      setForm((f) => ({ ...f, source_token: '', registry_password: '' }));
      onSaved();
    } catch (error) {
      toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error));
    } finally {
      setSaving(false);
    }
  };

  const set = <K extends keyof typeof form>(key: K, value: (typeof form)[K]) => setForm((f) => ({ ...f, [key]: value }));
  const canEditSource = ['draft', 'stopped', 'failed'].includes(project.status);
  const isSourceMethod = ['github', 'gitlab', 'git', 'dockerfile', 'docker_compose'].includes(project.deployment_method);

  return (
    <div className="space-y-4">
      <form onSubmit={(e) => { e.preventDefault(); void save(); }} className="space-y-4">
        <Card>
          <CardHeader><CardTitle>General</CardTitle><CardDescription>Rename the project, update its description or change how it is routed and checked.</CardDescription></CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            <Field label="Project name" htmlFor="set-name" className="sm:col-span-2 lg:col-span-1"><Input id="set-name" value={form.name} onChange={(e) => set('name', e.target.value)} /></Field>
            <Field label="Description" htmlFor="set-desc" className="sm:col-span-2"><Input id="set-desc" value={form.description} onChange={(e) => set('description', e.target.value)} /></Field>
            <Field label="Container port" htmlFor="set-port"><Input id="set-port" type="number" value={form.port} onChange={(e) => set('port', e.target.value)} /></Field>
            <Field label="Health check path" htmlFor="set-health"><Input id="set-health" value={form.health_path} onChange={(e) => set('health_path', e.target.value)} placeholder="/" /></Field>
            <Field label="Health grace (seconds)" htmlFor="set-grace"><Input id="set-grace" type="number" value={form.health_check_grace_seconds} onChange={(e) => set('health_check_grace_seconds', e.target.value)} /></Field>
            <Field label="Start command" htmlFor="set-start" className="sm:col-span-2" hint="Single line, executed inside the container. Use {{PORT}} for the app port."><Input id="set-start" className="font-mono text-[12.5px]" value={form.start_command} onChange={(e) => set('start_command', e.target.value)} /></Field>
            <Field label="Working directory" htmlFor="set-wd" hint="Absolute path inside the container."><Input id="set-wd" className="font-mono text-[12.5px]" value={form.working_directory} onChange={(e) => set('working_directory', e.target.value)} placeholder="/app" /></Field>
            <Field label="Node" htmlFor="set-node" hint={project.status === 'running' ? 'Stop the project before moving it to another node.' : 'Only healthy nodes can be selected.'}>
              <NativeSelect id="set-node" value={form.node_id} onChange={(e) => set('node_id', e.target.value)} disabled={project.status === 'running' || project.status === 'deploying'}>
                <option value="">Auto-select a healthy node</option>
                {nodes.map((n) => <option key={n.id} value={n.id} disabled={n.status !== 'online' || n.maintenance_mode || (n.id !== project.node_id && project.status === 'running')}>{n.name} — {n.maintenance_mode ? 'maintenance' : n.status}</option>)}
              </NativeSelect>
            </Field>
            <Field label="Backup schedule" htmlFor="set-schedule"><NativeSelect id="set-schedule" value={form.backup_schedule} onChange={(e) => set('backup_schedule', e.target.value)}><option value="">Manual only</option><option value="hourly">Every hour</option><option value="every_6_hours">Every 6 hours</option><option value="daily">Daily</option><option value="weekly">Weekly</option></NativeSelect></Field>
            <Field label="Backup retention (days)" htmlFor="set-retention"><Input id="set-retention" type="number" value={form.backup_retention_days} onChange={(e) => set('backup_retention_days', e.target.value)} /></Field>
            <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3.5 sm:col-span-2 lg:col-span-1"><span><span className="block text-[13px] font-medium">Auto-deploy on push</span><span className="block text-xs text-muted-foreground">GitHub webhook</span></span><Switch checked={form.auto_deploy} onCheckedChange={(v) => set('auto_deploy', v)} /></label>
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle>Resources</CardTitle><CardDescription>Limits are applied the next time a container is created (deploy, rebuild or rollback).</CardDescription></CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-3">
            <Field label="CPU limit (vCPU)" htmlFor="set-cpu"><Input id="set-cpu" type="number" step="0.1" value={form.cpu_limit} onChange={(e) => set('cpu_limit', e.target.value)} /></Field>
            <Field label="Memory limit (MB)" htmlFor="set-mem"><Input id="set-mem" type="number" step="64" value={form.memory_limit_mb} onChange={(e) => set('memory_limit_mb', e.target.value)} /></Field>
            <Field label="Storage limit (MB)" htmlFor="set-sto"><Input id="set-sto" type="number" step="128" value={form.storage_limit_mb} onChange={(e) => set('storage_limit_mb', e.target.value)} /></Field>
          </CardContent>
        </Card>

        <Card>
          <CardHeader><CardTitle>Source &amp; build</CardTitle><CardDescription>{canEditSource ? 'Adjust how the image is fetched and built.' : 'Stop the project to change its source, deployment method or build commands.'}</CardDescription></CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            {isSourceMethod ? (
              <>
                <Field label="Repository URL" htmlFor="set-repo" className="sm:col-span-2"><Input id="set-repo" value={form.repo_url} onChange={(e) => set('repo_url', e.target.value)} disabled={!canEditSource} /></Field>
                <Field label="Branch" htmlFor="set-branch"><Input id="set-branch" value={form.repo_branch} onChange={(e) => set('repo_branch', e.target.value)} disabled={!canEditSource} /></Field>
                <Field label="Replace access token" htmlFor="set-token" hint="Leave blank to keep the stored token."><PasswordInput id="set-token" value={form.source_token} onChange={(e) => set('source_token', e.target.value)} autoComplete="off" disabled={!canEditSource} /></Field>
              </>
            ) : null}
            {project.deployment_method === 'image' ? (
              <>
                <Field label="Docker image" htmlFor="set-image" className="sm:col-span-2"><Input id="set-image" value={form.image} onChange={(e) => set('image', e.target.value)} disabled={!canEditSource} /></Field>
                <Field label="Registry server" htmlFor="set-reg-server"><Input id="set-reg-server" value={form.registry_server} onChange={(e) => set('registry_server', e.target.value)} disabled={!canEditSource} /></Field>
                <Field label="Registry username" htmlFor="set-reg-user"><Input id="set-reg-user" value={form.registry_username} onChange={(e) => set('registry_username', e.target.value)} disabled={!canEditSource} /></Field>
                <Field label="Replace registry password" htmlFor="set-reg-pass" className="sm:col-span-2" hint="Leave blank to keep the stored password."><PasswordInput id="set-reg-pass" value={form.registry_password} onChange={(e) => set('registry_password', e.target.value)} autoComplete="new-password" disabled={!canEditSource} /></Field>
              </>
            ) : null}
            {project.deployment_method === 'dockerfile' ? <Field label="Dockerfile path" htmlFor="set-df"><Input id="set-df" value={form.dockerfile_path} onChange={(e) => set('dockerfile_path', e.target.value)} disabled={!canEditSource} /></Field> : null}
            {project.deployment_method === 'docker_compose' ? (
              <>
                <Field label="Compose file" htmlFor="set-compose"><Input id="set-compose" value={form.compose_file} onChange={(e) => set('compose_file', e.target.value)} disabled={!canEditSource} /></Field>
                <Field label="Primary service" htmlFor="set-service"><Input id="set-service" value={form.service_name} onChange={(e) => set('service_name', e.target.value)} disabled={!canEditSource} /></Field>
              </>
            ) : null}
            {!['image', 'docker_compose'].includes(project.deployment_method) || project.runtime === 'dockerfile' ? (
              <Field label="Build command override" htmlFor="set-build" className="sm:col-span-2" hint="Leave empty to use the runtime template default."><Input id="set-build" className="font-mono text-[12.5px]" value={form.build_command} onChange={(e) => set('build_command', e.target.value)} disabled={!canEditSource} placeholder="e.g. npm run build" /></Field>
            ) : null}
            {['node', 'next', 'react'].includes(project.runtime) ? (
              <>
                <Field label="Package manager" htmlFor="set-pm"><NativeSelect id="set-pm" value={form.package_manager} onChange={(e) => set('package_manager', e.target.value)} disabled={!canEditSource}><option value="auto">Auto-detect from lockfile</option><option value="npm">npm</option><option value="pnpm">pnpm</option><option value="yarn">yarn</option></NativeSelect></Field>
                <Field label="Build output directory" htmlFor="set-out"><Input id="set-out" value={form.output_directory} onChange={(e) => set('output_directory', e.target.value)} disabled={!canEditSource} placeholder="dist" /></Field>
              </>
            ) : null}
            {['laravel', 'php'].includes(project.runtime) ? (
              <div className="grid gap-2.5 sm:col-span-2 sm:grid-cols-3">
                {([['migrations', 'Run migrations'], ['queue_worker', 'Queue worker'], ['scheduler', 'Scheduler']] as const).map(([key, label]) => (
                  <label key={key} className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface/50 p-3 text-[13px]"><span className="font-medium">{label}</span><Switch checked={form[key]} onCheckedChange={(v) => set(key, v)} /></label>
                ))}
              </div>
            ) : null}
            <div className="flex flex-wrap gap-2.5 sm:col-span-2">
              {(['no_cache', 'spa_fallback'] as const).map((key) => (
                <label key={key} className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-border bg-surface/50 px-3.5 py-2.5 text-[13px]"><Checkbox checked={form[key]} onCheckedChange={(v) => set(key, Boolean(v))} /><span>{key === 'no_cache' ? 'Build without cache' : 'SPA fallback routing'}</span></label>
              ))}
            </div>
          </CardContent>
        </Card>

        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => onSaved()}>Reset</Button>
          <Button type="submit" loading={saving}>Save settings</Button>
        </div>
      </form>

      <Card className="border-danger/25">
        <CardHeader><CardTitle className="text-danger">Danger zone</CardTitle><CardDescription>Deleting a project removes its container, routing and panel records. This cannot be undone.</CardDescription></CardHeader>
        <CardContent className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-[13px] text-muted-foreground">Backups are kept; the persistent volume is optional.</p>
          <Button variant="destructive-outline" onClick={onDelete} disabled={project.status === 'deploying'}><Trash2 /> Delete this project</Button>
        </CardContent>
      </Card>
    </div>
  );
}
