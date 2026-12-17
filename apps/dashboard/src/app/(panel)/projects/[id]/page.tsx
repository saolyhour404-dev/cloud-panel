'use client';

import * as React from 'react';
import Link from 'next/link';
import { useParams, useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  AlertTriangle, ArrowLeft, ArrowUpRight, CheckCircle2, Clock, Copy, Cpu, Database, Download, ExternalLink, FileArchive, FileCode2, FolderKanban, GitBranch,
  Globe2, HardDrive, History, KeyRound, Layers, Lock, MemoryStick, MoreHorizontal, Play, Plus, Puzzle, RefreshCw, Rocket, RotateCw, ScrollText,
  Settings2, ShieldCheck, Sparkles, Square, SquareTerminal, Terminal, Trash2, Unlock, Upload, UploadCloud, XCircle,
} from 'lucide-react';
import {
  cn, DEPLOYMENT_STATUS_LABELS, formatBytes, formatCpu, formatDate, formatDuration, formatMb, getErrorMessage, PROJECT_STATUS_LABELS,
  PROJECT_STATUS_TONES, relativeTime,
} from '@cloud-panel/shared';
import type { Addon, Deployment, EnvironmentVariable, Project } from '@cloud-panel/types';
import { addonsApi, ApiError, domainsApi, nodesApi, projectsApi, templatesApi } from '@/lib/api';
import { AddonPicker, addonLabel, addonsSupportedFor } from '@/components/addon-picker';
import { ConnectDomainDialog, EditDomainDialog, SslCertificateDialog, type DomainWithExtra } from '@/components/domain-dialogs';
import { PageHeader, EmptyState, ErrorState, RuntimeMark, StatCard, KeyValue, CopyButton, ConfirmDialog, NameConfirmDialog, CodeBlock } from '@/components/shared';
import { FileManager } from '@/components/file-manager';
import { AutoScrollLogBox } from '@/components/log-viewer';
import { DeployHookCard, ProjectEnvGroupsCard } from '@/components/project-extras';
import { ScheduledTasksPanel } from '@/components/scheduled-tasks-panel';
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
  { value: 'cron', label: 'Cron Jobs', icon: Clock },
  { value: 'terminal', label: 'Terminal', icon: SquareTerminal },
  { value: 'settings', label: 'Settings', icon: Settings2 },
];

const ACTIVE_STATUSES = ['queued', 'preparing', 'building', 'deploying', 'healthcheck'];

const FALLBACK_RUNTIME_VERSIONS: Record<string, { defaultVersion: string; options: string[] }> = {
  laravel: { defaultVersion: '8.5', options: ['8.6', '8.5', '8.4', '8.3', '8.2'] },
  php: { defaultVersion: '8.5', options: ['8.6', '8.5', '8.4', '8.3', '8.2', '8.1'] },
  node: { defaultVersion: '24', options: ['26', '24', '22', '20', '18'] },
  next: { defaultVersion: '24', options: ['26', '24', '22', '20', '18'] },
  react: { defaultVersion: '24', options: ['26', '24', '22', '20', '18'] },
  vue: { defaultVersion: '24', options: ['26', '24', '22', '20', '18'] },
  telegram_bot_node: { defaultVersion: '24', options: ['26', '24', '22', '20', '18'] },
  discord_bot_node: { defaultVersion: '24', options: ['26', '24', '22', '20', '18'] },
  python: { defaultVersion: '3.13', options: ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10'] },
  django: { defaultVersion: '3.13', options: ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10'] },
  fastapi: { defaultVersion: '3.13', options: ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10'] },
  flask: { defaultVersion: '3.13', options: ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10'] },
  telegram_bot_python: { defaultVersion: '3.13', options: ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10'] },
  discord_bot_python: { defaultVersion: '3.13', options: ['3.15', '3.14', '3.13', '3.12', '3.11', '3.10'] },
  go: { defaultVersion: '1.27', options: ['1.27', '1.26', '1.25', '1.24', '1.23', '1.22'] },
};

function resolveRuntimeVersionInfo(
  runtime: string,
  deploymentMethod: string,
  detectedRuntime: string | null | undefined,
  templates: import('@cloud-panel/types').RuntimeTemplate[] | undefined,
) {
  const effectiveRuntime = (runtime === 'auto' ? (detectedRuntime || '') : runtime).toLowerCase();
  const template = (templates ?? []).find((t) => t.slug.toLowerCase() === effectiveRuntime);
  const fallback = FALLBACK_RUNTIME_VERSIONS[effectiveRuntime];
  const versionOptions = (template?.version_options && template.version_options.length > 0)
    ? template.version_options
    : (fallback?.options ?? []);
  const defaultVersion = template?.default_version || fallback?.defaultVersion || 'auto';
  const canChangeVersion = !['image', 'dockerfile', 'docker_compose'].includes(deploymentMethod)
    && !['image', 'dockerfile', 'docker_compose', 'static'].includes(effectiveRuntime);
  return { effectiveRuntime, template, versionOptions, defaultVersion, canChangeVersion };
}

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
  const [logsAutoScroll, setLogsAutoScroll] = React.useState(true);
  const [buildLogAutoScroll, setBuildLogAutoScroll] = React.useState(true);
  const [logsTail, setLogsTail] = React.useState(250);
  const [filesEdited, setFilesEdited] = React.useState(false);
  const [openDeployment, setOpenDeployment] = React.useState<Deployment | null>(null);
  const [rollbackTarget, setRollbackTarget] = React.useState<Deployment | null>(null);
  const [deleteOpen, setDeleteOpen] = React.useState(false);
  const [deleteVolume, setDeleteVolume] = React.useState(false);
  const [deleteForce, setDeleteForce] = React.useState(false);
  const [envDialog, setEnvDialog] = React.useState<{ open: boolean; variable?: EnvironmentVariable }>({ open: false });
  const [envForm, setEnvForm] = React.useState({ key: '', value: '', is_secret: false, build_time: false });
  const [envImportOpen, setEnvImportOpen] = React.useState(false);
  const [envImportText, setEnvImportText] = React.useState('');
  const [envImportOverwrite, setEnvImportOverwrite] = React.useState(true);
  const [envImportAutoSecret, setEnvImportAutoSecret] = React.useState(true);
  const [envDelete, setEnvDelete] = React.useState<EnvironmentVariable | null>(null);
  const [connectDomainOpen, setConnectDomainOpen] = React.useState(false);
  const [connectDomainProtocol, setConnectDomainProtocol] = React.useState<'https' | 'http'>('https');
  const [editDomain, setEditDomain] = React.useState<DomainWithExtra | null>(null);
  const [sslDomain, setSslDomain] = React.useState<DomainWithExtra | null>(null);
  const [terminalMode, setTerminalMode] = React.useState<'shell' | 'console'>('shell');
  const [versionDialogOpen, setVersionDialogOpen] = React.useState(false);
  const [selectedVersion, setSelectedVersion] = React.useState('');

  const projectQuery = useQuery({
    queryKey: ['project', id],
    queryFn: () => projectsApi.get(id),
    refetchInterval: (query) => (['deploying', 'building'].includes((query.state.data as Project | undefined)?.status || '') ? 2500 : false),
    refetchIntervalInBackground: false,
  });
  const project = projectQuery.data;
  const nodesQuery = useQuery({ queryKey: ['nodes'], queryFn: nodesApi.list });
  const templatesQuery = useQuery({ queryKey: ['runtime-templates'], queryFn: templatesApi.runtime, staleTime: 5 * 60 * 1000 });
  const addonsQuery = useQuery({ queryKey: ['addons'], queryFn: addonsApi.catalog, staleTime: 5 * 60 * 1000 });
  const addonCatalog = addonsQuery.data ?? [];
  const deploymentsQuery = useQuery({ queryKey: ['project-deployments', id], queryFn: () => projectsApi.deployments(id), enabled: Boolean(project) });
  const logsQuery = useQuery({ queryKey: ['project-logs', id, logsTail], queryFn: () => projectsApi.logs(id, logsTail), enabled: tab === 'logs', refetchInterval: tab === 'logs' && logsAutoRefresh ? 4000 : false, refetchIntervalInBackground: false });
  const envQuery = useQuery({ queryKey: ['project-env', id], queryFn: () => projectsApi.env(id), enabled: tab === 'environment' });
  const [showFullBuildLog, setShowFullBuildLog] = React.useState(false);
  const deploymentDetailQuery = useQuery({
    queryKey: ['deployment', openDeployment?.id, openDeployment?.project_id],
    queryFn: () => projectsApi.deployment(openDeployment!.project_id, openDeployment!.id),
    enabled: Boolean(openDeployment),
    refetchInterval: (query) => (ACTIVE_STATUSES.includes((query.state.data as Deployment | undefined)?.status || '') ? 2500 : false),
    refetchIntervalInBackground: false,
  });

  const refreshProject = () => {
    void queryClient.invalidateQueries({ queryKey: ['project', id] });
    void queryClient.invalidateQueries({ queryKey: ['project-deployments', id] });
    void queryClient.invalidateQueries({ queryKey: ['files', `project:${id}`] });
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
  };

  const prevStatusRef = React.useRef<string | undefined>(undefined);
  React.useEffect(() => {
    const currentStatus = project?.status;
    if (prevStatusRef.current === 'deploying' && currentStatus && currentStatus !== 'deploying') {
      void queryClient.invalidateQueries({ queryKey: ['files', `project:${id}`] });
      void queryClient.invalidateQueries({ queryKey: ['project-deployments', id] });
    }
    prevStatusRef.current = currentStatus;
  }, [project?.status, id, queryClient]);

  const deployFromFilesMutation = useMutation({
    mutationFn: () => projectsApi.deployFromFiles(id),
    onSuccess: (res) => {
      setFilesEdited(false);
      toast.success('Deployment queued from edited files', { description: res.message });
      refreshProject();
      setTab('deployments');
      if (res.data) {
        setBuildLogAutoScroll(true);
        setOpenDeployment(res.data);
      }
    },
    onError: (error) => toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)),
  });

  const updateVersionMutation = useMutation({
    mutationFn: async ({ version, redeploy }: { version: string; redeploy: boolean }) => {
      await projectsApi.update(id, { runtime_version: version || null });
      if (redeploy) {
        const deployment = await projectsApi.deploy(id);
        return { redeploy: true, deployment: deployment ?? null };
      }
      return { redeploy: false, deployment: null };
    },
    onSuccess: ({ redeploy, deployment }) => {
      setVersionDialogOpen(false);
      refreshProject();
      if (redeploy) {
        toast.success('Runtime version updated & deploy queued');
        setTab('deployments');
        if (deployment) {
          setBuildLogAutoScroll(true);
          setOpenDeployment(deployment);
        }
      } else {
        toast.success('Runtime version updated', { description: 'Redeploy the project to build with the new runtime version.' });
      }
    },
    onError: (error) => toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)),
  });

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

  const cancelDeployMutation = useMutation({
    mutationFn: (deploymentId: string) => projectsApi.cancelDeployment(id, deploymentId),
    onSuccess: (res) => { toast.success(res.message); refreshProject(); void queryClient.invalidateQueries({ queryKey: ['deployment'] }); },
    onError: (error) => toast.error(getErrorMessage(error)),
  });

  const detectProjectMutation = useMutation({
    mutationFn: (apply: boolean) => projectsApi.detectProject(id, apply),
    onSuccess: (res) => {
      toast.success('Auto-detection complete', { description: res.message, duration: 5000 });
      refreshProject();
    },
    onError: (error) => toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)),
  });

  const envImportMutation = useMutation({
    mutationFn: () => projectsApi.importEnv(id, { content: envImportText, overwrite: envImportOverwrite, auto_secret: envImportAutoSecret }),
    onSuccess: (res) => {
      toast.success('Environment variables imported', { description: res.message });
      setEnvImportOpen(false);
      setEnvImportText('');
      void queryClient.invalidateQueries({ queryKey: ['project-env', id] });
      refreshProject();
    },
    onError: (error) => toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)),
  });

  const exportEnv = async () => {
    try {
      const res = await projectsApi.exportEnv(id, false);
      const blob = new Blob([res.content], { type: 'text/plain;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = res.filename || `${p?.slug || 'project'}.env`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success(`Exported ${res.count} variable(s)`);
    } catch (error) {
      toast.error(getErrorMessage(error));
    }
  };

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

  const autoDomainMutation = useMutation({
    mutationFn: (protocol: 'https' | 'http') => domainsApi.autoProvision(id, protocol),
    onSuccess: (res) => {
      toast.success('Auto domain created', { description: res.message, duration: 6000 });
      refreshProject();
    },
    onError: (error) => toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)),
  });

  const toggleDirectPortMutation = useMutation({
    mutationFn: (expose: boolean) => projectsApi.update(id, { expose_host_port: expose }),
    onSuccess: (_updated, expose) => {
      toast.success(expose ? 'Direct HTTP port enabled' : 'Direct HTTP port closed', {
        description: expose
          ? 'The container is being updated to expose the direct http://<vps-ip>:<port> URL.'
          : 'The container is being updated to close the direct port. Traffic is served only through Traefik domains.',
      });
      refreshProject();
    },
    onError: (error) => toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)),
  });

  if (projectQuery.isLoading) {
    return <div className="space-y-5"><Skeleton className="h-16 w-full rounded-2xl" /><Skeleton className="h-10 w-[520px] max-w-full rounded-xl" /><div className="grid gap-4 lg:grid-cols-3">{[...Array(3)].map((_, i) => <Skeleton key={i} className="h-64 rounded-2xl" />)}</div></div>;
  }
  if (projectQuery.error || !project) {
    return <div className="space-y-4"><Button variant="ghost" size="sm" asChild><Link href="/projects"><ArrowLeft /> Projects</Link></Button><ErrorState error={projectQuery.error} onRetry={() => void projectQuery.refetch()} /></div>;
  }

  const p = project;
  const { effectiveRuntime, template: runtimeTemplate, versionOptions, defaultVersion, canChangeVersion } = resolveRuntimeVersionInfo(
    p.runtime,
    p.deployment_method,
    p.detected_meta?.runtime || p.detected_meta?.framework,
    templatesQuery.data,
  );
  const openVersionDialog = () => {
    setSelectedVersion(p.runtime_version || '');
    setVersionDialogOpen(true);
  };
  const latest = p.latest_deployment;
  const isActive = Boolean(latest && ACTIVE_STATUSES.includes(latest.status) && p.status === 'deploying');
  const envVars: EnvironmentVariable[] = envQuery.data ?? p.environment_variables ?? [];
  const isInternalHost = (host: string) => /\.(test|localhost|local|internal)$/.test(host.replace(/^\*\./, ''));
  const firstHttpsDomain = p.domains?.find((d) => d.status !== 'disabled' && d.ssl_enabled && !isInternalHost(d.host));
  const firstHttpDomain = p.domains?.find((d) => d.status !== 'disabled' && (!d.ssl_enabled || isInternalHost(d.host)));
  const firstDomain = firstHttpsDomain || p.domains?.find((d) => d.verified_at && d.status !== 'disabled');
  const exposeDirectPort = p.expose_host_port !== false;
  const directUrl = exposeDirectPort ? (p.direct_url || (p.host_port ? `http://${p.public_host || 'your-vps-ip'}:${p.host_port}` : null)) : null;
  const httpsDomainUrl = firstHttpsDomain ? `https://${firstHttpsDomain.host.replace(/^\*\./, 'www.')}` : null;
  const httpDomainUrl = firstHttpDomain ? `http://${firstHttpDomain.host.replace(/^\*\./, 'www.')}` : null;
  const appUrl = firstDomain ? `${firstDomain.ssl_enabled && !isInternalHost(firstDomain.host) ? 'https' : 'http'}://${firstDomain.host.replace(/^\*\./, 'www.')}` : directUrl;
  const openConnectDomain = (protocol: 'https' | 'http' = 'https') => {
    setConnectDomainProtocol(protocol);
    setConnectDomainOpen(true);
  };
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
              <span className="flex items-center gap-1.5">
                <Layers className="size-3.5" /> {p.runtime === 'auto' ? (effectiveRuntime ? `Auto (${effectiveRuntime})` : 'Auto-detect') : p.runtime}{p.runtime_version ? ` ${p.runtime_version}` : (defaultVersion !== 'auto' ? ` (${defaultVersion})` : '')}
                {canChangeVersion ? (
                  <button type="button" onClick={openVersionDialog} className="ml-1 rounded-md border border-border bg-surface px-1.5 py-0.5 text-[11px] font-medium text-primary hover:bg-muted">
                    Change version
                  </button>
                ) : null}
              </span>
              <span className="flex items-center gap-1.5"><ServerIcon /> {p.node?.name || 'No node assigned'}</span>
              <span className="flex items-center gap-1.5 font-mono">container :{p.port}</span>
              {exposeDirectPort && p.host_port ? <span className="flex items-center gap-1.5 font-mono">public :{p.host_port}</span> : !exposeDirectPort ? <span className="flex items-center gap-1.5 text-success"><ShieldCheck className="size-3.5" /> direct port closed</span> : null}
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
              <div className="flex items-center gap-2.5">
                <span className="font-mono text-sm font-semibold text-primary">{latest.progress}%</span>
                <Button size="sm" variant="secondary" onClick={() => { setTab('deployments'); setBuildLogAutoScroll(true); setOpenDeployment(latest); }}>View live logs</Button>
                <Button size="sm" variant="destructive-outline" loading={cancelDeployMutation.isPending} onClick={() => cancelDeployMutation.mutate(latest.id)}><XCircle /> Cancel</Button>
              </div>
            </div>
            <Progress value={latest.progress} className="mt-3 h-1.5" />
          </CardContent>
        </Card>
      ) : null}

      {p.status === 'running' && p.active_deployment && !isActive ? (
        <Card className="border-primary/25 bg-primary/[0.03]">
          <CardContent className="space-y-3 p-4 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2.5">
                <span className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-success/10 text-success"><CheckCircle2 className="size-4" /></span>
                <div>
                  <p className="text-[13.5px] font-medium text-foreground">Deployment #{p.active_deployment.number} is live — choose how to access it</p>
                  <p className="text-xs text-muted-foreground">Use the HTTPS domain for public users, or HTTP origin / direct URL to connect Cloudflare or your own domain.</p>
                </div>
              </div>
              <Button size="sm" variant="secondary" onClick={() => openConnectDomain('https')}><Globe2 /> Connect custom / Cloudflare domain</Button>
            </div>

            <div className="grid gap-3 md:grid-cols-2">
              {/* Option 1: HTTPS Domain */}
              <div className="flex flex-col justify-between gap-2.5 rounded-xl border border-border bg-card/85 p-3.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="flex items-center gap-1.5 text-xs font-semibold text-foreground"><Lock className="size-3.5 text-success" /> HTTPS domain (Auto SSL)</p>
                    {httpsDomainUrl && firstHttpsDomain ? (
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <a href={httpsDomainUrl} target="_blank" rel="noreferrer" className="truncate font-mono text-xs font-medium text-primary underline underline-offset-2">{httpsDomainUrl}</a>
                        <CopyButton value={httpsDomainUrl} />
                      </div>
                    ) : (
                      <p className="mt-1 text-xs text-muted-foreground">
                        {p.auto_domain_preview
                          ? <>Ready to generate <span className="font-mono text-foreground">https://{p.auto_domain_preview}</span></>
                          : 'Connect a domain or configure a default domain in Settings for automatic HTTPS.'}
                      </p>
                    )}
                  </div>
                  {firstHttpsDomain ? (
                    <StatusBadge
                      label={firstHttpsDomain.certificate?.status === 'active' ? 'SSL active' : firstHttpsDomain.verified_at ? 'SSL pending' : 'Pending DNS'}
                      tone={firstHttpsDomain.certificate?.status === 'active' ? 'success' : 'warning'}
                    />
                  ) : null}
                </div>
                <div className="flex flex-wrap gap-2">
                  {httpsDomainUrl ? (
                    <Button size="xs" asChild><a href={httpsDomainUrl} target="_blank" rel="noreferrer"><ExternalLink /> Open HTTPS</a></Button>
                  ) : p.auto_domain_preview ? (
                    <Button size="xs" loading={autoDomainMutation.isPending} onClick={() => autoDomainMutation.mutate('https')}><Sparkles /> Generate Auto HTTPS</Button>
                  ) : null}
                  <Button size="xs" variant="secondary" onClick={() => openConnectDomain('https')}><Globe2 /> {httpsDomainUrl ? 'Add HTTPS domain' : 'Connect custom HTTPS'}</Button>
                </div>
              </div>

              {/* Option 2: HTTP Direct / Cloudflare Origin */}
              <div className="flex flex-col justify-between gap-2.5 rounded-xl border border-border bg-card/85 p-3.5">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="flex items-center gap-1.5 text-xs font-semibold text-foreground"><Unlock className="size-3.5 text-warning" /> HTTP origin / Direct URL (Cloudflare &amp; Proxy)</p>
                    {httpDomainUrl ? (
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <a href={httpDomainUrl} target="_blank" rel="noreferrer" className="truncate font-mono text-xs font-medium text-primary underline underline-offset-2">{httpDomainUrl}</a>
                        <CopyButton value={httpDomainUrl} />
                      </div>
                    ) : directUrl ? (
                      <div className="mt-1.5 flex items-center gap-1.5">
                        <a href={directUrl} target="_blank" rel="noreferrer" className="truncate font-mono text-xs font-medium text-primary underline underline-offset-2">{directUrl}</a>
                        <CopyButton value={directUrl} />
                      </div>
                    ) : (
                      <p className="mt-1 text-xs text-muted-foreground">Direct VPS port is closed — traffic goes only through Traefik domains.</p>
                    )}
                    {httpDomainUrl && directUrl ? (
                      <p className="mt-1 truncate font-mono text-[11px] text-muted-foreground">Direct port: {directUrl}</p>
                    ) : null}
                  </div>
                  <Badge variant={exposeDirectPort ? 'secondary' : 'success'}>{exposeDirectPort ? 'Port open' : 'Port closed'}</Badge>
                </div>
                <div className="flex flex-wrap gap-2">
                  {(httpDomainUrl || directUrl) ? (
                    <Button size="xs" variant="secondary" asChild><a href={httpDomainUrl || directUrl || '#'} target="_blank" rel="noreferrer"><ExternalLink /> Open HTTP</a></Button>
                  ) : null}
                  <Button size="xs" variant="secondary" onClick={() => openConnectDomain('http')}><Globe2 /> Connect HTTP / Cloudflare</Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    loading={toggleDirectPortMutation.isPending}
                    onClick={() => toggleDirectPortMutation.mutate(!exposeDirectPort)}
                  >
                    {exposeDirectPort ? 'Close direct port' : 'Open direct port'}
                  </Button>
                </div>
              </div>
            </div>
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
              <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
                <div><CardTitle>Runtime configuration</CardTitle><CardDescription>How this project is built, started and routed</CardDescription></div>
                <div className="flex items-center gap-1.5">
                  {canChangeVersion ? (
                    <Button variant="secondary" size="sm" onClick={openVersionDialog}>
                      <Layers className="size-3.5" /> Change version
                    </Button>
                  ) : null}
                  {p.deployment_method !== 'image' ? (
                    <Button variant="secondary" size="sm" loading={detectProjectMutation.isPending} onClick={() => detectProjectMutation.mutate(true)}>
                      <Sparkles className="size-3.5" /> Auto-detect startup
                    </Button>
                  ) : null}
                  <Button variant="ghost" size="sm" onClick={() => setTab('settings')}><Settings2 /> Edit</Button>
                </div>
              </CardHeader>
              <CardContent>
                <dl className="grid gap-x-8 sm:grid-cols-2 lg:grid-cols-3">
                  <KeyValue label="Runtime"><span className="capitalize">{p.runtime === 'auto' ? 'Auto-detect' : p.runtime.replace('_', ' ')}</span>{p.runtime_version ? ` · ${p.runtime_version}` : ''}</KeyValue>
                  <KeyValue label="Deployment method"><span className="capitalize">{p.deployment_method.replace('_', ' ')}</span></KeyValue>
                  <KeyValue label="Container port"><span className="font-mono">{p.port}</span></KeyValue>
                  <KeyValue label="Public direct URL">
                    {!exposeDirectPort ? (
                      <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">Closed (Traefik domains only)</span>
                    ) : directUrl ? (
                      <span className="inline-flex max-w-full items-center gap-1.5">
                        <a href={directUrl} target="_blank" rel="noreferrer" className="truncate font-mono text-xs text-primary underline underline-offset-2">{directUrl}</a>
                        <CopyButton value={directUrl} />
                      </span>
                    ) : <span className="text-muted-foreground">Allocated when deployed</span>}
                  </KeyValue>
                  <KeyValue label="Start command"><span className="break-all font-mono text-xs">{p.start_command || (p.build_config.start_command as string) || p.detected_meta?.effective_start_command || p.detected_meta?.start_command || 'Image / runtime default'}</span></KeyValue>
                  <KeyValue label="Add-ons">
                    {p.addons && p.addons.length > 0 ? (
                      <span className="flex flex-wrap gap-1.5">{p.addons.map((addonId) => <Badge key={addonId} variant="secondary">{addonLabel(addonCatalog, addonId)}</Badge>)}</span>
                    ) : <span className="text-muted-foreground">None</span>}
                  </KeyValue>
                  <KeyValue label="Detected runtime"><span className="capitalize">{p.detected_meta?.runtime || (p.runtime === 'auto' ? 'Detected on first deploy' : p.runtime)}</span>{p.detected_meta?.package_manager ? ` · ${p.detected_meta.package_manager}` : ''}</KeyValue>
                  <KeyValue label="Install command"><span className="break-all font-mono text-xs">{p.detected_meta?.install_command || 'Runtime default'}</span></KeyValue>
                  <KeyValue label="Build command"><span className="break-all font-mono text-xs">{(p.build_config.build_command as string) || p.detected_meta?.build_command || 'None / runtime default'}</span></KeyValue>
                  {p.detected_meta?.entrypoint ? <KeyValue label="Entrypoint"><span className="break-all font-mono text-xs">{p.detected_meta.entrypoint}</span></KeyValue> : null}
                  {p.detected_meta?.detected_files && p.detected_meta.detected_files.length > 0 ? <KeyValue label="Detected from"><span className="break-all font-mono text-xs">{p.detected_meta.detected_files.join(', ')}</span></KeyValue> : null}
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
                  <Button variant="ghost" size="sm" onClick={() => openConnectDomain('https')}><Plus /> Connect</Button>
                </CardHeader>
                <CardContent className="space-y-2 pt-1">
                  {p.domains && p.domains.length > 0 ? p.domains.map((domain) => {
                    const scheme = domain.ssl_enabled && !isInternalHost(domain.host) ? 'https' : 'http';
                    const url = `${scheme}://${domain.host.replace(/^\*\./, 'www.')}`;
                    return (
                    <div key={domain.id} className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface-2/40 px-3 py-2.5">
                      <div className="min-w-0">
                        <a href={url} target="_blank" rel="noreferrer" className="inline-flex max-w-full items-center gap-1 truncate font-mono text-xs font-medium hover:text-primary hover:underline">
                          <span className="truncate">{scheme}://{domain.host}</span>
                          <ExternalLink className="size-3 shrink-0 opacity-60" />
                        </a>
                        <p className="mt-0.5 text-[11px] text-muted-foreground">→ port {domain.target_port} · {domain.dns_mode === 'cloudflare' ? 'Cloudflare DNS' : 'Manual DNS'}{domain.proxy_routes && domain.proxy_routes.length > 0 ? ` · ${domain.proxy_routes.length} proxy` : ''}</p>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <StatusBadge label={domain.ssl_enabled ? domain.certificate?.status === 'active' ? 'SSL active' : domain.certificate?.status === 'internal' ? 'Internal' : domain.verified_at ? 'SSL pending' : 'Pending' : 'HTTP'} tone={domain.certificate?.status === 'active' ? 'success' : domain.certificate?.status === 'internal' ? 'info' : domain.status === 'active' ? 'warning' : 'neutral'} />
                        {!isInternalHost(domain.host) ? (
                          <Button variant="ghost" size="icon-sm" aria-label={`SSL certificate for ${domain.host}`} title="SSL certificate (Let's Encrypt / Import)" onClick={() => setSslDomain(domain as DomainWithExtra)}><Lock /></Button>
                        ) : null}
                        <Button variant="ghost" size="icon-sm" aria-label={`Edit vhost for ${domain.host}`} title="Edit vhost & HTTPS" onClick={() => setEditDomain(domain as DomainWithExtra)}><Settings2 /></Button>
                      </div>
                    </div>
                  );}) : (
                    <div className="rounded-xl border border-dashed border-border px-3 py-5 text-center">
                      <p className="text-xs leading-relaxed text-muted-foreground">No public domain yet. Generate an automatic HTTPS subdomain or connect your custom / Cloudflare domain.</p>
                      <div className="mt-3 flex flex-wrap justify-center gap-2">
                        {p.auto_domain_preview ? (
                          <Button size="sm" loading={autoDomainMutation.isPending} onClick={() => autoDomainMutation.mutate('https')}><Sparkles /> Auto HTTPS</Button>
                        ) : null}
                        <Button size="sm" variant="secondary" onClick={() => openConnectDomain('https')}><Globe2 /> Connect domain</Button>
                      </div>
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
          {['zip', 'local'].includes(p.deployment_method) ? (
            <DropDeployCard
              project={p}
              disabled={p.status === 'deploying'}
              onDeployed={(deployment) => {
                refreshProject();
                if (deployment) {
                  setBuildLogAutoScroll(true);
                  setOpenDeployment(deployment);
                }
              }}
            />
          ) : null}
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
                          <Button variant="secondary" size="sm" onClick={() => { setBuildLogAutoScroll(true); setOpenDeployment(d); }}><ScrollText /> Logs</Button>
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
                <label className="flex h-8 cursor-pointer items-center gap-2 rounded-lg border border-white/10 bg-white/[0.04] px-2.5 text-xs text-slate-300"><input type="checkbox" checked={logsAutoScroll} onChange={(e) => setLogsAutoScroll(e.target.checked)} className="size-3.5 accent-[#7c5cff]" /> Auto-scroll</label>
                <Button variant="ghost" size="sm" className="h-8 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100" onClick={() => void logsQuery.refetch()}><RefreshCw className={logsQuery.isFetching ? 'animate-spin' : ''} /> Refresh</Button>
                <CopyButton value={logsQuery.data?.logs || ''} label="Copy" size="sm" className="h-8 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100" />
              </div>
            </div>
            <AutoScrollLogBox
              watchValue={logsQuery.data?.logs || ''}
              rawText={logsQuery.data?.available ? (logsQuery.data.logs || '') : undefined}
              downloadName={`${project.slug}-logs.txt`}
              autoScroll={logsAutoScroll}
              onAutoScrollChange={setLogsAutoScroll}
              className="h-[540px]"
              scrollClassName="p-4 font-mono text-[12.5px] leading-relaxed text-slate-300"
            >
              {logsQuery.isLoading ? <p className="text-slate-500">Loading logs…</p> : logsQuery.error ? <p className="text-red-400">{getErrorMessage(logsQuery.error)}</p> : logsQuery.data?.available ? (
                logsQuery.data.logs ? <pre className="whitespace-pre-wrap break-words">{logsQuery.data.logs}</pre> : <p className="text-slate-500">The container has not written any logs yet.</p>
              ) : <p className="text-slate-400">{logsQuery.data?.message || 'Logs are not available for this project yet. Deploy it first.'}</p>}
            </AutoScrollLogBox>
          </Card>
        </TabsContent>

        {/* Environment */}
        <TabsContent value="environment" className="space-y-4">
          <ProjectEnvGroupsCard projectId={id} />
          <Card className="overflow-hidden">
            <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
              <div><CardTitle>Environment variables</CardTitle><CardDescription>Encrypted at rest. Paste a full <code className="font-mono">.env</code> file or edit individual keys. Redeploy after changes.</CardDescription></div>
              <div className="flex flex-wrap gap-2">
                <Button size="sm" variant="secondary" onClick={() => { setEnvImportText(''); setEnvImportOpen(true); }}><Upload /> Bulk import .env</Button>
                {envVars.length > 0 ? <Button size="sm" variant="secondary" onClick={() => void exportEnv()}><Download /> Export .env</Button> : null}
                <Button size="sm" onClick={() => { setEnvForm({ key: '', value: '', is_secret: false, build_time: false }); setEnvDialog({ open: true }); }}><Plus /> Add variable</Button>
              </div>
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
        <TabsContent value="files" className="space-y-4">
          {['zip', 'local'].includes(p.deployment_method) ? (
            <DropDeployCard
              project={p}
              disabled={p.status === 'deploying'}
              onDeployed={(deployment) => {
                refreshProject();
                if (deployment) {
                  setTab('deployments');
                  setBuildLogAutoScroll(true);
                  setOpenDeployment(deployment);
                }
              }}
            />
          ) : null}
          {filesEdited && p.deployment_method !== 'image' ? (
            <Card className="border-primary/30 bg-primary/[0.04]">
              <CardContent className="flex flex-col gap-3 p-4 pt-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="text-xs leading-relaxed">
                  <p className="font-semibold text-foreground">You have edited project files in the volume</p>
                  <p className="text-muted-foreground">Rebuild &amp; deploy from Files to make your code edits live in the running container.</p>
                </div>
                <Button size="sm" loading={deployFromFilesMutation.isPending} disabled={p.status === 'deploying'} onClick={() => deployFromFilesMutation.mutate()}>
                  <Rocket /> Deploy edited files
                </Button>
              </CardContent>
            </Card>
          ) : null}
          <FileManager
            target={{ kind: 'project', id }}
            title={`Project files — ${p.name}`}
            subtitle="Project source files are synced here automatically after upload and deploy across all runtimes. Edit any file directly and click Deploy edited files to push changes live."
            emptyTitle="No project files synced yet"
            emptyDescription="Upload/drop a ZIP archive above or deploy this project once — all project files will appear here automatically for browsing and editing."
            onSaved={() => {
              if (p.deployment_method !== 'image') {
                setFilesEdited(true);
              }
            }}
            headerActions={
              p.deployment_method !== 'image' ? (
                <Button
                  size="sm"
                  loading={deployFromFilesMutation.isPending}
                  disabled={p.status === 'deploying'}
                  onClick={() => deployFromFilesMutation.mutate()}
                >
                  <Rocket /> Deploy edited files
                </Button>
              ) : undefined
            }
          />
          <ProjectSftpCard project={p} onChanged={refreshProject} />
        </TabsContent>

        {/* Terminal */}
        <TabsContent value="terminal" className="space-y-3">
          {!p.active_deployment?.container_name ? (
            <EmptyState icon={SquareTerminal} title="No container yet" description="Deploy the project first. After the first deployment you can open a shell here even while the project is stopped." action={p.status === 'draft' || p.status === 'failed' ? <Button loading={actionMutation.isPending} onClick={() => actionMutation.mutate('deploy')}><Rocket /> Deploy now</Button> : null} />
          ) : (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant={terminalMode === 'shell' ? 'default' : 'secondary'} size="sm" onClick={() => setTerminalMode('shell')}><SquareTerminal /> Shell</Button>
                <Button variant={terminalMode === 'console' ? 'default' : 'secondary'} size="sm" onClick={() => setTerminalMode('console')}><Terminal /> Console</Button>
                <span className="text-xs text-muted-foreground">{terminalMode === 'shell' ? 'Interactive shell inside the container (bash/sh). Works even while the project is stopped.' : 'Attach to the main process stdin/stdout as an interactive console.'}</span>
              </div>
              {terminalMode === 'console' && p.status !== 'running' ? (
                <EmptyState icon={SquareTerminal} title="Start the project for the process console" description="The process console attaches to the main application process, so it is only available while the project is running. Switch to Shell to run commands or install packages while the project is stopped." action={<Button loading={actionMutation.isPending} onClick={() => actionMutation.mutate('start')}><Play /> Start project</Button>} />
              ) : (
                <>
                  <TerminalPane
                    key={`${terminalMode}-${p.status === 'running' ? 'running' : 'stopped'}`}
                    target={{ project_id: id }}
                    mode={terminalMode}
                    title={terminalMode === 'console' ? `${p.name} - process console` : `${p.name} - container shell`}
                    quickCommands={
                      ['laravel', 'php'].includes(effectiveRuntime)
                        ? [
                            { label: 'migrate --force', command: 'php artisan migrate --force' },
                            { label: 'db:show', command: 'php artisan db:show' },
                            { label: 'laravel.log', command: 'tail -n 60 storage/logs/laravel.log' },
                            { label: 'optimize:clear', command: 'php artisan optimize:clear' },
                            { label: 'storage:link', command: 'php artisan storage:link' },
                            { label: 'about', command: 'php artisan about' },
                          ]
                        : undefined
                    }
                    hint={terminalMode === 'console'
                      ? 'Console input is sent to the container main process stdin. Apps that read commands or lines from stdin (bots, REPLs, CLIs) work here; plain web servers may not echo input. Sessions are single-use, time-limited and audited.'
                      : p.status === 'running'
                        ? 'Every session is authorized with a single-use ticket, expires after inactivity and is written to the audit log. Changes inside the container filesystem disappear on redeploy unless stored in /data.'
                        : 'This project is stopped. Opening the shell temporarily starts its container so you can install packages or edit files, then stops it again when the last terminal disconnects. The project stays stopped in the panel; container filesystem changes persist until the next redeploy and /data is always persistent.'}
                  />
                  <p className="text-xs text-muted-foreground">Container: <span className="font-mono">{p.active_deployment?.container_name}</span> - connected through the node agent.{p.status !== 'running' && terminalMode === 'shell' ? ' The stopped project container is started on demand for this shell and stopped again on disconnect.' : ''}</p>
                </>
              )}
            </>
          )}
        </TabsContent>

        {/* Cron Jobs */}
        <TabsContent value="cron" className="space-y-4">
          <ScheduledTasksPanel targetType="project" targetId={id} />
        </TabsContent>

        {/* Settings */}
        <TabsContent value="settings" className="space-y-4">
          <DeployHookCard projectId={id} />
          <ProjectSettings project={p} nodes={nodesQuery.data ?? []} addonCatalog={addonCatalog} addonsLoading={addonsQuery.isLoading} onSaved={refreshProject} onDelete={() => { setDeleteVolume(false); setDeleteForce(false); setDeleteOpen(true); }} />
        </TabsContent>
      </Tabs>

      {/* Deployment logs modal */}
      <Dialog open={Boolean(openDeployment)} onOpenChange={(open) => { if (!open) { setOpenDeployment(null); setShowFullBuildLog(false); } }}>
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
          <DialogBody className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#07080d] p-0">
            {deploymentDetailQuery.isLoading ? <div className="space-y-3 p-5">{[...Array(8)].map((_, i) => <Skeleton key={i} className="h-4 w-full bg-white/10" />)}</div> : deploymentDetailQuery.data ? (() => {
              const fullLog = deploymentDetailQuery.data.build_logs || '';
              const isLarge = fullLog.length > 60000;
              const displayedLog = !showFullBuildLog && isLarge ? fullLog.slice(-60000) : fullLog;
              return (
                <AutoScrollLogBox
                  watchValue={displayedLog}
                  rawText={fullLog}
                  downloadName={`${project.slug}-deploy-${deploymentDetailQuery.data.number}.txt`}
                  autoScroll={buildLogAutoScroll}
                  onAutoScrollChange={setBuildLogAutoScroll}
                  scrollClassName="p-5 font-mono text-[12.5px] leading-relaxed text-slate-300"
                >
                  {deploymentDetailQuery.data.error_message ? <div className="mb-4 rounded-xl border border-red-400/25 bg-red-400/10 px-4 py-3 text-red-300"><span className="font-semibold">Error:</span> {deploymentDetailQuery.data.error_message}</div> : null}
                  {isLarge && !showFullBuildLog ? (
                    <div className="mb-3 flex items-center justify-between rounded-lg border border-white/10 bg-white/[0.04] px-3 py-2 text-xs text-slate-400">
                      <span>Showing latest 60 KB of {formatBytes(fullLog.length)} to keep the browser fast.</span>
                      <Button size="xs" variant="secondary" onClick={() => setShowFullBuildLog(true)}>Show full log</Button>
                    </div>
                  ) : null}
                  <pre className="whitespace-pre-wrap break-words">{displayedLog || 'No logs recorded for this deployment.'}</pre>
                </AutoScrollLogBox>
              );
            })() : deploymentDetailQuery.error ? <div className="p-5 text-sm text-red-300">{getErrorMessage(deploymentDetailQuery.error)}</div> : null}
          </DialogBody>
          <DialogFooter>
            <div className="mr-auto flex flex-wrap items-center gap-2">
              <label className="flex h-8 cursor-pointer items-center gap-2 rounded-lg border border-border bg-surface/60 px-2.5 text-xs text-muted-foreground">
                <input type="checkbox" checked={buildLogAutoScroll} onChange={(e) => setBuildLogAutoScroll(e.target.checked)} className="size-3.5 accent-[#7c5cff]" />
                Auto-scroll
              </label>
              {deploymentDetailQuery.data?.build_logs ? (
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    const blob = new Blob([deploymentDetailQuery.data?.build_logs || ''], { type: 'text/plain;charset=utf-8' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = `${p.slug}-deploy-${openDeployment?.number || 'log'}.txt`;
                    a.click();
                    URL.revokeObjectURL(url);
                  }}
                >
                  <Download /> Download log
                </Button>
              ) : null}
            </div>
            {deploymentDetailQuery.data && ACTIVE_STATUSES.includes(deploymentDetailQuery.data.status) ? (
              <Button variant="destructive-outline" loading={cancelDeployMutation.isPending} onClick={() => cancelDeployMutation.mutate(deploymentDetailQuery.data!.id)}><XCircle /> Cancel build</Button>
            ) : null}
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

      {/* Bulk .env import dialog */}
      <Dialog open={envImportOpen} onOpenChange={setEnvImportOpen}>
        <DialogContent size="md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2"><Upload className="size-4 text-primary" /> Bulk import .env</DialogTitle>
            <DialogDescription>Paste your <span className="font-mono">.env</span> file below. Comments and blank lines are ignored, and sensitive keys (<span className="font-mono">*_KEY, *_SECRET, *_PASSWORD, *_TOKEN</span>) can be auto-encrypted.</DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-4">
            <Textarea
              rows={10}
              spellCheck={false}
              className="font-mono text-xs leading-relaxed"
              placeholder={"APP_ENV=production\nAPP_URL=https://app.example.com\nAPI_SECRET=super-secret-token"}
              value={envImportText}
              onChange={(e) => setEnvImportText(e.target.value)}
            />
            <div className="grid gap-2.5 sm:grid-cols-2">
              <label className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface/50 p-3 text-xs">
                <span><span className="block font-medium text-foreground">Overwrite existing</span><span className="text-muted-foreground">Update matching keys</span></span>
                <Switch checked={envImportOverwrite} onCheckedChange={setEnvImportOverwrite} />
              </label>
              <label className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface/50 p-3 text-xs">
                <span><span className="block font-medium text-foreground">Auto-encrypt secrets</span><span className="text-muted-foreground">Mask keys/tokens/passwords</span></span>
                <Switch checked={envImportAutoSecret} onCheckedChange={setEnvImportAutoSecret} />
              </label>
            </div>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setEnvImportOpen(false)}>Cancel</Button>
            <Button loading={envImportMutation.isPending} disabled={!envImportText.trim()} onClick={() => envImportMutation.mutate()}><Upload /> Import variables</Button>
          </DialogFooter>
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
        project={{ id: p.id, name: p.name, port: p.port, health_path: p.health_path, auto_domain_preview: p.auto_domain_preview }}
        initialProtocol={connectDomainProtocol}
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
      <Dialog open={versionDialogOpen} onOpenChange={setVersionDialogOpen}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle>Change runtime version</DialogTitle>
            <DialogDescription>
              Select the {runtimeTemplate?.name || effectiveRuntime} runtime version for <span className="font-medium text-foreground">{p.name}</span>. The new version is baked into the container image on the next deploy.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-4">
            <Field
              label="Runtime version"
              htmlFor="quick-runtime-version"
              hint={`Current: ${p.runtime_version || `Default (${defaultVersion})`}`}
            >
              {versionOptions.length > 0 ? (
                <NativeSelect
                  id="quick-runtime-version"
                  value={selectedVersion}
                  onChange={(e) => setSelectedVersion(e.target.value)}
                >
                  <option value="">Default ({defaultVersion})</option>
                  {versionOptions.map((v) => (
                    <option key={v} value={v}>{v}{v === defaultVersion ? ' (default)' : ''}</option>
                  ))}
                </NativeSelect>
              ) : (
                <Input
                  id="quick-runtime-version"
                  value={selectedVersion}
                  onChange={(e) => setSelectedVersion(e.target.value)}
                  placeholder="e.g. 8.4, 22, 3.13 (leave blank for default)"
                />
              )}
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setVersionDialogOpen(false)} disabled={updateVersionMutation.isPending}>Cancel</Button>
            <Button
              variant="secondary"
              loading={updateVersionMutation.isPending}
              onClick={() => updateVersionMutation.mutate({ version: selectedVersion, redeploy: false })}
            >
              Save only
            </Button>
            <Button
              loading={updateVersionMutation.isPending}
              onClick={() => updateVersionMutation.mutate({ version: selectedVersion, redeploy: true })}
            >
              <Rocket className="size-3.5" /> Save &amp; Redeploy
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <SslCertificateDialog
        domain={sslDomain}
        open={Boolean(sslDomain)}
        onOpenChange={(open) => { if (!open) setSslDomain(null); }}
        onChanged={(updated) => {
          if (updated) setSslDomain(updated);
          refreshProject();
        }}
      />
    </div>
  );
}

function ServerIcon() {
  return <Cpu className="size-3.5" />;
}

function DropDeployCard({
  project,
  disabled,
  onDeployed,
}: {
  project: Project;
  disabled?: boolean;
  onDeployed: (deployment: Deployment | null) => void;
}) {
  const [dragging, setDragging] = React.useState(false);
  const [autoDeploy, setAutoDeploy] = React.useState(true);
  const [uploading, setUploading] = React.useState(false);
  const [lastDetected, setLastDetected] = React.useState<import('@cloud-panel/types').DetectedRuntimeMeta | null>(null);
  const inputRef = React.useRef<HTMLInputElement | null>(null);

  const handleFile = async (file: File | null) => {
    if (!file || disabled || uploading) return;
    if (!file.name.toLowerCase().endsWith('.zip')) {
      toast.error('Please drop a .zip archive to deploy');
      return;
    }
    setUploading(true);
    try {
      const res = await projectsApi.uploadSource(project.id, file, { deploy: autoDeploy });
      if (res.data.detected) setLastDetected(res.data.detected);
      toast.success(
        autoDeploy ? 'Archive uploaded & deployment started' : 'Source archive uploaded',
        {
          description: res.data.detected
            ? `Auto-detected ${res.data.detected.framework || res.data.detected.runtime}${res.data.detected.start_command ? ` · ${res.data.detected.start_command}` : ''}`
            : res.message,
        },
      );
      onDeployed(res.data.deployment ?? null);
    } catch (error) {
      toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error));
    } finally {
      setUploading(false);
      if (inputRef.current) inputRef.current.value = '';
    }
  };

  return (
    <Card className={cn('overflow-hidden transition-colors', dragging && 'border-primary bg-primary/[0.04]')}>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0 pb-3">
        <div>
          <CardTitle className="flex items-center gap-2"><UploadCloud className="size-4 text-primary" /> Drop file to deploy</CardTitle>
          <CardDescription>Drag &amp; drop a <span className="font-mono">.zip</span> archive of your Laravel, Next.js, React, Vue.js, Node, Python, or Go project to upload, auto-detect commands, and deploy immediately.</CardDescription>
        </div>
        <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-border bg-surface/60 px-3 py-1.5 text-xs">
          <Switch checked={autoDeploy} onCheckedChange={setAutoDeploy} />
          <span className="font-medium">Auto-deploy on drop</span>
        </label>
      </CardHeader>
      <CardContent className="pt-0">
        <div
          role="button"
          tabIndex={0}
          onClick={() => !disabled && !uploading && inputRef.current?.click()}
          onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && !disabled && !uploading) inputRef.current?.click(); }}
          onDragEnter={(e) => { e.preventDefault(); if (!disabled && !uploading) setDragging(true); }}
          onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; if (!disabled && !uploading) setDragging(true); }}
          onDragLeave={(e) => { e.preventDefault(); setDragging(false); }}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            const dropped = e.dataTransfer.files?.[0] || null;
            if (dropped) void handleFile(dropped);
          }}
          className={cn(
            'flex cursor-pointer flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-7 text-center transition-all',
            disabled || uploading ? 'cursor-not-allowed opacity-60' : '',
            dragging ? 'border-primary bg-primary/[0.08] ring-4 ring-primary/15' : 'border-border-strong bg-surface/40 hover:border-primary/40 hover:bg-primary/[0.02]',
          )}
        >
          <input
            ref={inputRef}
            type="file"
            accept=".zip,application/zip"
            className="hidden"
            disabled={disabled || uploading}
            onChange={(e) => void handleFile(e.target.files?.[0] || null)}
          />
          {uploading ? <RefreshCw className="size-7 animate-spin text-primary" /> : dragging ? <FileArchive className="size-7 text-primary" /> : <UploadCloud className="size-7 text-muted-foreground" />}
          <p className="mt-2.5 text-[13.5px] font-medium">
            {uploading ? 'Uploading archive & queueing deployment…' : disabled ? 'Deployment already in progress…' : dragging ? 'Release to upload & deploy' : 'Drop a .zip archive here, or click to browse'}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">Up to 512 MB · automatically unwraps single root folder &amp; detects startup command</p>
        </div>
        {lastDetected ? (
          <div className="mt-3 flex flex-wrap items-center gap-2 rounded-xl border border-success/25 bg-success/[0.05] px-3.5 py-2.5 text-xs">
            <Badge variant="success">Detected: {lastDetected.framework || lastDetected.runtime}</Badge>
            {lastDetected.build_command ? <span className="text-muted-foreground">Build: <code className="font-mono text-foreground">{lastDetected.build_command}</code></span> : null}
            {lastDetected.start_command ? <span className="text-muted-foreground">Start: <code className="font-mono text-foreground">{lastDetected.start_command}</code></span> : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

type SftpCredentials = { host: string | null; port: number | null; username: string | null; password: string | null; path: string; url?: string };

function ProjectSftpCard({ project, onChanged }: { project: Project; onChanged: () => void }) {
  const [credentials, setCredentials] = React.useState<SftpCredentials | null>(null);
  const [port, setPort] = React.useState('');

  const enableMutation = useMutation({
    mutationFn: () => projectsApi.enableSftp(project.id, port.trim() ? { sftp_port: Number(port.trim()) } : {}),
    onSuccess: (response) => {
      toast.success('SFTP drop folder enabled', { description: response.message });
      setPort('');
      onChanged();
    },
    onError: (error) => toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)),
  });
  const revealMutation = useMutation({
    mutationFn: () => projectsApi.revealSftp(project.id),
    onSuccess: (data) => setCredentials(data),
    onError: (error) => toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)),
  });
  const rotateMutation = useMutation({
    mutationFn: () => projectsApi.rotateSftp(project.id),
    onSuccess: (response) => { toast.success('SFTP password rotated', { description: response.message }); setCredentials(null); onChanged(); },
    onError: (error) => toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)),
  });
  const disableMutation = useMutation({
    mutationFn: () => projectsApi.disableSftp(project.id),
    onSuccess: (response) => { toast.success('SFTP disabled', { description: response.message }); setCredentials(null); onChanged(); },
    onError: (error) => toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error)),
  });

  const enabled = Boolean(project.sftp_enabled ?? (project.sftp_username && project.sftp_port));
  const busy = enableMutation.isPending || revealMutation.isPending || rotateMutation.isPending || disableMutation.isPending;

  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0">
        <div>
          <CardTitle className="flex items-center gap-2"><HardDrive className="size-4 text-primary" /> SFTP drop folder</CardTitle>
          <CardDescription>Upload files remotely over SFTP. Everything dropped there lands in the project&apos;s persistent volume and appears in Files instantly.</CardDescription>
        </div>
        {enabled ? <Badge variant="success">Enabled</Badge> : <Badge variant="neutral">Disabled</Badge>}
      </CardHeader>
      <CardContent className="space-y-3 pt-1">
        {enabled ? (
          <>
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="rounded-xl border border-border bg-surface-2/40 px-3 py-2.5">
                <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Username</p>
                <p className="mt-0.5 break-all font-mono text-xs">{project.sftp_username || '—'}</p>
              </div>
              <div className="rounded-xl border border-border bg-surface-2/40 px-3 py-2.5">
                <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Port</p>
                <p className="mt-0.5 font-mono text-xs">{project.sftp_port || '—'}</p>
              </div>
              <div className="rounded-xl border border-border bg-surface-2/40 px-3 py-2.5">
                <p className="text-[11px] uppercase tracking-wide text-muted-foreground">Remote path</p>
                <p className="mt-0.5 font-mono text-xs">/</p>
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" variant="secondary" loading={revealMutation.isPending} onClick={() => revealMutation.mutate()}><KeyRound /> {credentials ? 'Refresh credentials' : 'Reveal credentials'}</Button>
              <Button size="sm" variant="secondary" loading={rotateMutation.isPending} disabled={busy} onClick={() => rotateMutation.mutate()}><RefreshCw /> Rotate password</Button>
              <Button size="sm" variant="ghost" className="text-danger hover:text-danger" loading={disableMutation.isPending} disabled={busy} onClick={() => disableMutation.mutate()}><Trash2 /> Disable SFTP</Button>
            </div>
            {credentials ? (
              <div className="space-y-2 rounded-xl border border-primary/25 bg-primary/[0.04] p-3.5 text-[12.5px]">
                {([
                  ['Host', credentials.host || '—'],
                  ['Port', credentials.port ? String(credentials.port) : '—'],
                  ['Username', credentials.username || '—'],
                  ['Password', credentials.password || '—'],
                  ['Path', credentials.path || '/'],
                ] as const).map(([label, value]) => (
                  <div key={label} className="flex items-center justify-between gap-3">
                    <span className="w-20 shrink-0 text-muted-foreground">{label}</span>
                    <code className="min-w-0 flex-1 truncate font-mono text-xs">{value}</code>
                    <CopyButton value={value} />
                  </div>
                ))}
                {credentials.url ? (
                  <div className="flex items-center justify-between gap-3 border-t border-border/70 pt-2">
                    <span className="w-20 shrink-0 text-muted-foreground">URL</span>
                    <code className="min-w-0 flex-1 truncate font-mono text-xs">{credentials.url}</code>
                    <CopyButton value={credentials.url} />
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        ) : (
          <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
            <Field label="SFTP port (optional)" htmlFor="project-sftp-port" className="w-full sm:w-[190px]" hint="Leave blank to allocate a free port automatically.">
              <Input id="project-sftp-port" type="number" min={1024} max={65535} value={port} onChange={(e) => setPort(e.target.value)} placeholder="Auto" />
            </Field>
            <Button loading={enableMutation.isPending} onClick={() => enableMutation.mutate()}><HardDrive /> Enable SFTP</Button>
            <p className="text-xs leading-relaxed text-muted-foreground sm:flex-1">Creates a small SFTP sidecar attached to this project&apos;s volume. New files show up in the file manager below — no redeploy needed.</p>
          </div>
        )}
      </CardContent>
    </Card>
  );
}

function ProjectSettings({ project, nodes, addonCatalog, addonsLoading, onSaved, onDelete }: { project: Project; nodes: import('@cloud-panel/types').Node[]; addonCatalog: Addon[]; addonsLoading: boolean; onSaved: () => void; onDelete: () => void }) {
  const build = project.build_config || {};
  const templatesQuery = useQuery({ queryKey: ['runtime-templates'], queryFn: templatesApi.runtime, staleTime: 5 * 60 * 1000 });
  const buildInitialForm = React.useCallback(() => {
    const cfg = project.build_config || {};
    return {
      name: project.name, description: project.description || '', runtime_version: project.runtime_version || '', port: String(project.port), host_port: project.host_port ? String(project.host_port) : '', expose_host_port: project.expose_host_port !== false, health_path: project.health_path || '',
      health_check_grace_seconds: String(project.health_check_grace_seconds ?? 60), cpu_limit: String(project.cpu_limit), memory_limit_mb: String(project.memory_limit_mb),
      storage_limit_mb: String(project.storage_limit_mb), start_command: project.start_command || '', working_directory: project.working_directory || '',
      node_id: project.node_id || '', backup_schedule: project.backup_schedule || '', backup_retention_days: String(project.backup_retention_days ?? 14),
      auto_deploy: Boolean(project.auto_deploy), auto_domain: project.auto_domain !== false, repo_url: project.repo_url || '', repo_branch: project.repo_branch || 'main', image: project.image || '',
      source_token: '', build_command: String(cfg.build_command || ''), output_directory: String(cfg.output_directory || ''), package_manager: String(cfg.package_manager || 'auto'),
      dockerfile_path: String(cfg.dockerfile_path || 'Dockerfile'), compose_file: String(cfg.compose_file || 'docker-compose.yml'), service_name: String(cfg.service_name || ''),
      registry_server: String(cfg.registry_server || 'https://index.docker.io/v1/'), registry_username: String(cfg.registry_username || ''), registry_password: '',
      no_cache: Boolean(cfg.no_cache), spa_fallback: Boolean(cfg.spa_fallback),
      migrations: (project.runtime === 'laravel' || project.detected_meta?.runtime === 'laravel') ? cfg.migrations !== false : Boolean(cfg.migrations),
      db_show: (project.runtime === 'laravel' || project.detected_meta?.runtime === 'laravel') ? cfg.db_show !== false : Boolean(cfg.db_show),
      queue_worker: Boolean(cfg.queue_worker), scheduler: Boolean(cfg.scheduler),
      build_assets: cfg.build_assets !== false,
      storage_link: (project.runtime === 'laravel' || project.detected_meta?.runtime === 'laravel') ? cfg.storage_link !== false : Boolean(cfg.storage_link),
      optimize_cache: Boolean(cfg.optimize_cache), auto_app_key: cfg.auto_app_key !== false,
      pre_deploy_command: String(cfg.pre_deploy_command || ''), post_deploy_command: String(cfg.post_deploy_command || ''),
      custom_nginx_config: String(cfg.custom_nginx_config || ''),
      addons: [...(project.addons ?? [])] as string[],
    };
  }, [project]);
  const [form, setForm] = React.useState(buildInitialForm);
  const [saving, setSaving] = React.useState(false);
  const addonsSupported = addonsSupportedFor(project.runtime, project.deployment_method, undefined, templatesQuery.data ?? []);
  const { effectiveRuntime: settingsEffectiveRuntime, versionOptions, defaultVersion, canChangeVersion } = resolveRuntimeVersionInfo(
    project.runtime,
    project.deployment_method,
    project.detected_meta?.runtime || project.detected_meta?.framework,
    templatesQuery.data,
  );
  const hasBrowserAddon = form.addons.some((addonId) => addonId === 'chromium' || addonId === 'firefox');

  const save = async () => {
    setSaving(true);
    try {
      const addonsChanged = [...form.addons].sort().join(',') !== [...(project.addons ?? [])].sort().join(',');
      const buildConfig: Record<string, unknown> = {
        ...build,
        build_command: form.build_command || null, output_directory: form.output_directory || null, package_manager: form.package_manager,
        dockerfile_path: form.dockerfile_path, compose_file: form.compose_file, service_name: form.service_name,
        registry_server: form.registry_server, registry_username: form.registry_username,
        no_cache: form.no_cache, spa_fallback: form.spa_fallback, migrations: form.migrations, db_show: form.db_show, queue_worker: form.queue_worker, scheduler: form.scheduler,
        build_assets: form.build_assets, storage_link: form.storage_link, optimize_cache: form.optimize_cache, auto_app_key: form.auto_app_key,
        pre_deploy_command: form.pre_deploy_command.trim() || null, post_deploy_command: form.post_deploy_command.trim() || null,
        custom_nginx_config: form.custom_nginx_config.trim() || null,
      };
      if (form.registry_password) buildConfig.registry_password = form.registry_password;
      const payload: Record<string, unknown> = {
        name: form.name, description: form.description || null, port: Number(form.port), expose_host_port: form.expose_host_port, host_port: form.expose_host_port ? (form.host_port.trim() ? Number(form.host_port) : null) : null, health_path: form.health_path, health_check_grace_seconds: Number(form.health_check_grace_seconds),
        cpu_limit: Number(form.cpu_limit), memory_limit_mb: Number(form.memory_limit_mb), storage_limit_mb: Number(form.storage_limit_mb),
        start_command: form.start_command || null, working_directory: form.working_directory || null, node_id: form.node_id || null,
        backup_schedule: form.backup_schedule || null, backup_retention_days: Number(form.backup_retention_days), auto_deploy: form.auto_deploy, auto_domain: form.auto_domain,
        build_config: buildConfig,
        addons: form.addons,
      };
      if (canChangeVersion || project.runtime_version) payload.runtime_version = form.runtime_version || null;
      if (['github', 'gitlab', 'git', 'dockerfile', 'docker_compose'].includes(project.deployment_method)) { payload.repo_url = form.repo_url || null; payload.repo_branch = form.repo_branch || 'main'; }
      if (form.source_token) payload.source_token = form.source_token;
      if (project.deployment_method === 'image') payload.image = form.image || null;
      await projectsApi.update(project.id, payload);
      toast.success('Project settings saved', {
        description: addonsChanged
          ? 'Redeploy or rebuild the project to bake the add-on changes into a new image.'
          : 'Redeploy the project to apply changes to the running container.',
      });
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
            <Field label="Public HTTP port" htmlFor="set-host-port" hint={form.expose_host_port ? 'Direct URL http://<vps-ip>:<port>. Leave empty to auto-assign a new random port.' : 'Disabled — container only accepts traffic through Traefik domains.'}><Input id="set-host-port" type="number" min={1024} max={65535} disabled={!form.expose_host_port} placeholder={form.expose_host_port ? 'Auto (random)' : 'Closed'} value={form.host_port} onChange={(e) => set('host_port', e.target.value)} /></Field>
            <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3.5">
              <span><span className="block text-[13px] font-medium">Expose direct HTTP port</span><span className="block text-xs text-muted-foreground">Disable once your HTTPS domain or Cloudflare route is active.</span></span>
              <Switch checked={form.expose_host_port} onCheckedChange={(v) => set('expose_host_port', v)} />
            </label>
            <Field label="Health check path" htmlFor="set-health" hint="Leave empty for bots/workers with no HTTP server."><Input id="set-health" value={form.health_path} onChange={(e) => set('health_path', e.target.value)} placeholder="/" /></Field>
            <Field label="Health grace (seconds)" htmlFor="set-grace"><Input id="set-grace" type="number" value={form.health_check_grace_seconds} onChange={(e) => set('health_check_grace_seconds', e.target.value)} /></Field>
            <Field label="Start command" htmlFor="set-start" className="sm:col-span-2" hint="Leave empty to auto-detect on every deploy, or click Auto-detect to inspect source now. Use {{PORT}} for the app port.">
              <div className="flex gap-2">
                <Input id="set-start" className="flex-1 font-mono text-[12.5px]" placeholder={project.detected_meta?.effective_start_command || 'Auto-detected on deploy'} value={form.start_command} onChange={(e) => set('start_command', e.target.value)} />
                {project.deployment_method !== 'image' ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    onClick={async () => {
                      try {
                        const res = await projectsApi.detectProject(project.id, false);
                        const d = res.data;
                        set('start_command', d.start_command || '');
                        if (d.build_command) set('build_command', d.build_command);
                        if (d.output_directory) set('output_directory', d.output_directory);
                        if (d.package_manager) set('package_manager', d.package_manager);
                        toast.success(`Detected: ${d.framework || d.runtime}`, { description: d.effective_start_command || 'Runtime default CMD' });
                      } catch (error) {
                        toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error));
                      }
                    }}
                  >
                    <Sparkles className="size-3.5" /> Auto-detect
                  </Button>
                ) : null}
              </div>
            </Field>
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
            <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3.5 sm:col-span-2 lg:col-span-1"><span><span className="block text-[13px] font-medium">Auto HTTPS domain</span><span className="block text-xs text-muted-foreground">Provision subdomain on deploy if none set</span></span><Switch checked={form.auto_domain} onCheckedChange={(v) => set('auto_domain', v)} /></label>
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
            {canChangeVersion ? (
              <Field label="Runtime version" htmlFor="set-runtime-version" hint="Applied on the next deploy (e.g. switch PHP 8.5 to 8.4 for older Laravel apps).">
                {versionOptions.length > 0 ? (
                  <NativeSelect id="set-runtime-version" value={form.runtime_version} onChange={(e) => set('runtime_version', e.target.value)}>
                    <option value="">Default ({defaultVersion})</option>
                    {versionOptions.map((v) => (
                      <option key={v} value={v}>{v}{v === defaultVersion ? ' (default)' : ''}</option>
                    ))}
                  </NativeSelect>
                ) : (
                  <Input id="set-runtime-version" value={form.runtime_version} onChange={(e) => set('runtime_version', e.target.value)} placeholder="e.g. 8.4, 22, 3.13" />
                )}
              </Field>
            ) : null}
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
            {['node', 'next', 'react', 'vue'].includes(project.runtime) ? (
              <>
                <Field label="Package manager" htmlFor="set-pm"><NativeSelect id="set-pm" value={form.package_manager} onChange={(e) => set('package_manager', e.target.value)} disabled={!canEditSource}><option value="auto">Auto-detect from lockfile</option><option value="npm">npm</option><option value="pnpm">pnpm</option><option value="yarn">yarn</option></NativeSelect></Field>
                <Field label="Build output directory" htmlFor="set-out"><Input id="set-out" value={form.output_directory} onChange={(e) => set('output_directory', e.target.value)} disabled={!canEditSource} placeholder="dist" /></Field>
              </>
            ) : null}
            {['laravel', 'php'].includes(settingsEffectiveRuntime) ? (
              <div className="grid gap-2.5 sm:col-span-2 sm:grid-cols-3">
                {([
                  ['build_assets', 'Build Vite assets'],
                  ['migrations', 'Auto migrate (--force)'],
                  ['db_show', 'Auto DB check (db:show)'],
                  ['storage_link', 'Auto storage:link'],
                  ['optimize_cache', 'Optimize cache'],
                  ['queue_worker', 'Queue worker'],
                  ['scheduler', 'Scheduler'],
                ] as const).map(([key, label]) => (
                  <label key={key} className="flex items-center justify-between gap-2 rounded-xl border border-border bg-surface/50 p-3 text-[13px]"><span className="font-medium">{label}</span><Switch checked={form[key]} onCheckedChange={(v) => set(key, v)} /></label>
                ))}
              </div>
            ) : null}
            <Field label="Pre-deploy hook command" htmlFor="set-pre-hook" hint="Runs inside the new container before going live (e.g. npx prisma migrate deploy). Failing aborts deploy.">
              <Input id="set-pre-hook" className="font-mono text-[12.5px]" placeholder="e.g. npx prisma migrate deploy" value={form.pre_deploy_command} onChange={(e) => set('pre_deploy_command', e.target.value)} />
            </Field>
            <Field label="Post-deploy hook command" htmlFor="set-post-hook" hint="Runs inside the container right after deployment goes live (e.g. php artisan optimize).">
              <Input id="set-post-hook" className="font-mono text-[12.5px]" placeholder="e.g. php artisan optimize" value={form.post_deploy_command} onChange={(e) => set('post_deploy_command', e.target.value)} />
            </Field>
            <div className="flex flex-wrap gap-2.5 sm:col-span-2">
              {(['no_cache', 'spa_fallback'] as const).map((key) => (
                <label key={key} className="flex cursor-pointer items-center gap-2.5 rounded-xl border border-border bg-surface/50 px-3.5 py-2.5 text-[13px]"><Checkbox checked={form[key]} onCheckedChange={(v) => set(key, Boolean(v))} /><span>{key === 'no_cache' ? 'Build without cache' : 'SPA fallback routing'}</span></label>
              ))}
            </div>
            {['auto', 'static', 'react', 'vue', 'php', 'laravel'].includes(project.runtime) && !['image', 'dockerfile', 'docker_compose'].includes(project.deployment_method) ? (
              <div className="space-y-2.5 rounded-xl border border-border bg-surface/50 p-4 sm:col-span-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="flex items-center gap-1.5 text-[13px] font-semibold"><FileCode2 className="size-3.5 text-primary" /> Custom Nginx VHost / Locations</p>
                    <p className="text-xs text-muted-foreground">Paste extra <code className="font-mono">location {'{ ... }'}</code> blocks or a full <code className="font-mono">server {'{ ... }'}</code> block (CloudPanel templates supported — Traefik handles ports 80/443 &amp; SSL in front). Applied on next deploy.</p>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <Button
                      type="button"
                      variant="secondary"
                      size="xs"
                      onClick={() => set('custom_nginx_config', [
                        'server {',
                        '  listen {{PORT}};',
                        '  listen [::]:{{PORT}};',
                        '  server_name _;',
                        '  {{root}}',
                        '  index index.html;',
                        '',
                        '  location ^~ /api/ {',
                        '    proxy_pass http://127.0.0.1:8000;',
                        '    proxy_http_version 1.1;',
                        '    proxy_set_header Host $host;',
                        '    proxy_set_header X-Real-IP $remote_addr;',
                        '    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
                        '    proxy_set_header X-Forwarded-Proto $scheme;',
                        '    proxy_read_timeout 120s;',
                        '  }',
                        '',
                        '  location / {',
                        '    try_files $uri $uri/ /index.html;',
                        '  }',
                        '',
                        '  location ~* ^.+\\.(css|js|jpg|jpeg|gif|png|ico|gz|svg|svgz|ttf|otf|woff|woff2|eot|mp4|ogg|ogv|webm|webp|zip|swf|map|mjs)$ {',
                        '    add_header Access-Control-Allow-Origin "*";',
                        '    expires max;',
                        '    access_log off;',
                        '  }',
                        '}',
                      ].join('\n'))}
                    >
                      Load SPA + /api/ proxy template
                    </Button>
                    {form.custom_nginx_config ? (
                      <Button type="button" variant="ghost" size="xs" onClick={() => set('custom_nginx_config', '')}>Clear</Button>
                    ) : null}
                  </div>
                </div>
                <Textarea
                  id="set-custom-nginx"
                  rows={10}
                  className="font-mono text-[11.5px]"
                  placeholder={'location ^~ /api/ {\n  proxy_pass http://167.254.241.39:50295;\n  proxy_http_version 1.1;\n  proxy_set_header Host $host;\n  proxy_read_timeout 120s;\n}'}
                  value={form.custom_nginx_config}
                  onChange={(e) => set('custom_nginx_config', e.target.value)}
                />
              </div>
            ) : null}
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2"><Puzzle className="size-4 text-primary" /> Add-ons &amp; system packages</CardTitle>
            <CardDescription>Extra tools baked into the generated image on the next deploy or rebuild. Ideal for media bots, downloaders and headless browser automation.</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3">
            {addonsSupported ? (
              <>
                <AddonPicker
                  addons={addonCatalog}
                  selected={form.addons}
                  onChange={(next) => set('addons', next)}
                  loading={addonsLoading}
                />
                <div className="rounded-xl border border-border bg-surface/50 px-3.5 py-3 text-[12px] leading-relaxed text-muted-foreground">
                  Add-on changes are saved immediately but only take effect after the next <span className="font-medium text-foreground">Redeploy</span> or <span className="font-medium text-foreground">Rebuild</span>. Puppeteer reads <code className="font-mono">PUPPETEER_EXECUTABLE_PATH</code> automatically; pass <code className="font-mono">CHROME_BIN</code> or <code className="font-mono">FIREFOX_BIN</code> as <code className="font-mono">executablePath</code> for other libraries. <code className="font-mono">MOZ_HEADLESS=1</code> is set with Firefox.
                </div>
                {hasBrowserAddon && Number(form.memory_limit_mb) < 1024 ? (
                  <div className="rounded-xl border border-warning/25 bg-warning/[0.05] px-3.5 py-3 text-[12px] leading-relaxed text-warning">
                    Headless browsers usually need at least 1 GB RAM. The current memory limit is {form.memory_limit_mb} MB — raise it under Resources above.
                  </div>
                ) : null}
              </>
            ) : (
              <div className="rounded-xl border border-dashed border-border px-4 py-4 text-[12.5px] leading-relaxed text-muted-foreground">
                {['image', 'dockerfile', 'docker_compose'].includes(project.deployment_method)
                  ? 'This project brings its own Dockerfile, Compose file or prebuilt image, so add-ons cannot be injected. Install packages directly in your image definition.'
                  : 'Add-ons are only available for bot and server runtimes (Node.js, Next.js, Python, Django, FastAPI, Flask, Laravel, PHP, Go). Static, React and Vue sites are served as prebuilt files.'}
              </div>
            )}
          </CardContent>
        </Card>

        <div className="flex justify-end gap-2">
          <Button type="button" variant="ghost" onClick={() => { setForm(buildInitialForm()); onSaved(); }}>Reset</Button>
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
