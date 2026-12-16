'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ChevronLeft, ChevronRight, ExternalLink, FolderKanban, MoreHorizontal, Play, Plus, RefreshCw, Rocket, Search, Square, Trash2, RotateCw } from 'lucide-react';
import { formatDate, getErrorMessage, PROJECT_STATUS_LABELS, PROJECT_STATUS_TONES, relativeTime } from '@cloud-panel/shared';
import type { Project } from '@cloud-panel/types';
import { projectsApi } from '@/lib/api';
import { PageHeader, EmptyState, ErrorState, TableSkeleton, RuntimeMark, NameConfirmDialog } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { StatusBadge, Badge } from '@/components/ui/badge';
import { Input, Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/forms';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger, Table, TBody, TD, TH, THead, TR } from '@/components/ui/overlays';

const RUNTIME_OPTIONS = [
  { value: 'laravel', label: 'Laravel' }, { value: 'php', label: 'PHP' }, { value: 'node', label: 'Node.js' }, { value: 'next', label: 'Next.js' },
  { value: 'react', label: 'React / Vite' }, { value: 'python', label: 'Python' }, { value: 'django', label: 'Django' }, { value: 'fastapi', label: 'FastAPI' },
  { value: 'flask', label: 'Flask' }, { value: 'go', label: 'Go' }, { value: 'static', label: 'Static' }, { value: 'dockerfile', label: 'Dockerfile' },
  { value: 'docker_compose', label: 'Docker Compose' }, { value: 'image', label: 'Docker image' },
];

const ADDON_SHORT: Record<string, string> = {
  ffmpeg: 'FFmpeg', aria2: 'aria2', imagemagick: 'ImageMagick', chromium: 'Chromium', firefox: 'Firefox',
};

export default function ProjectsPage() {
  const queryClient = useQueryClient();
  const [search, setSearch] = React.useState('');
  const [debouncedSearch, setDebouncedSearch] = React.useState('');
  const [status, setStatus] = React.useState('all');
  const [runtime, setRuntime] = React.useState('all');
  const [page, setPage] = React.useState(1);
  const [deleteTarget, setDeleteTarget] = React.useState<Project | null>(null);
  const [deleteVolume, setDeleteVolume] = React.useState(false);

  React.useEffect(() => {
    const t = setTimeout(() => { setDebouncedSearch(search); setPage(1); }, 300);
    return () => clearTimeout(t);
  }, [search]);

  const query = useQuery({
    queryKey: ['projects', { page, search: debouncedSearch, status, runtime }],
    queryFn: () => projectsApi.list({ page, search: debouncedSearch, status: status === 'all' ? undefined : status, runtime: runtime === 'all' ? undefined : runtime, per_page: 12 }),
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['projects'] });
    void queryClient.invalidateQueries({ queryKey: ['overview'] });
  };

  const actionMutation = useMutation({
    mutationFn: async ({ project, action }: { project: Project; action: 'deploy' | 'restart' | 'stop' | 'start' }) => {
      if (action === 'deploy') return projectsApi.deploy(project.id);
      return projectsApi[action](project.id);
    },
    onSuccess: (_data, vars) => {
      const labels = { deploy: 'Deployment queued', restart: 'Project restarted', stop: 'Project stopped', start: 'Project started' };
      toast.success(labels[vars.action], { description: vars.project.name });
      invalidate();
    },
    onError: (error) => toast.error(getErrorMessage(error)),
  });

  const deleteMutation = useMutation({
    mutationFn: async (project: Project) => projectsApi.remove(project.id, { remove_volume: deleteVolume }),
    onSuccess: () => {
      toast.success('Project deleted');
      setDeleteTarget(null);
      setDeleteVolume(false);
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
      void queryClient.invalidateQueries({ queryKey: ['deployments'] });
    },
    onError: (error) => toast.error(getErrorMessage(error)),
  });

  const projects = query.data?.data ?? [];
  const meta = query.data?.meta;

  return (
    <div className="space-y-5">
      <PageHeader
        title="Projects"
        description="Applications, APIs and websites deployed to your nodes as isolated Docker containers."
        actions={<Button asChild><Link href="/projects/new"><Plus /> New project</Link></Button>}
      />

      <Card>
        <CardContent className="flex flex-col gap-3 p-4 pt-4 lg:flex-row lg:items-center">
          <Input icon={<Search />} placeholder="Search projects by name, slug or description…" value={search} onChange={(e) => setSearch(e.target.value)} className="lg:max-w-sm" />
          <div className="flex flex-1 flex-wrap items-center gap-2">
            <Select value={status} onValueChange={(v) => { setStatus(v); setPage(1); }}>
              <SelectTrigger className="w-[150px]"><SelectValue placeholder="Status" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All statuses</SelectItem>
                <SelectItem value="running">Running</SelectItem>
                <SelectItem value="deploying">Deploying</SelectItem>
                <SelectItem value="stopped">Stopped</SelectItem>
                <SelectItem value="failed">Failed</SelectItem>
                <SelectItem value="degraded">Degraded</SelectItem>
                <SelectItem value="draft">Draft</SelectItem>
              </SelectContent>
            </Select>
            <Select value={runtime} onValueChange={(v) => { setRuntime(v); setPage(1); }}>
              <SelectTrigger className="w-[160px]"><SelectValue placeholder="Runtime" /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All runtimes</SelectItem>
                {RUNTIME_OPTIONS.map((r) => <SelectItem key={r.value} value={r.value}>{r.label}</SelectItem>)}
              </SelectContent>
            </Select>
            {(status !== 'all' || runtime !== 'all' || search) ? (
              <Button variant="ghost" size="sm" onClick={() => { setStatus('all'); setRuntime('all'); setSearch(''); }}>Clear filters</Button>
            ) : null}
            <span className="ml-auto text-xs text-muted-foreground">{meta ? `${meta.total} project${meta.total === 1 ? '' : 's'}` : ''}</span>
          </div>
        </CardContent>
      </Card>

      <Card className="overflow-hidden">
        {query.isLoading ? (
          <TableSkeleton rows={6} cols={5} />
        ) : query.error ? (
          <div className="p-5"><ErrorState error={query.error} onRetry={() => void query.refetch()} /></div>
        ) : projects.length === 0 ? (
          <div className="p-5">
            <EmptyState
              icon={FolderKanban}
              title={search || status !== 'all' || runtime !== 'all' ? 'No projects match these filters' : 'Deploy your first project'}
              description={search || status !== 'all' || runtime !== 'all' ? 'Try a different search term or clear the filters to see all projects.' : 'Connect a Git repository, upload a ZIP archive or point to a Docker image. Cloud Panel builds it in isolation and keeps the previous release live if anything fails.'}
              action={search || status !== 'all' || runtime !== 'all' ? <Button variant="secondary" onClick={() => { setSearch(''); setStatus('all'); setRuntime('all'); }}>Clear filters</Button> : <Button asChild><Link href="/projects/new"><Plus /> New project</Link></Button>}
            />
          </div>
        ) : (
          <>
            <Table>
              <THead>
                <TR className="hover:bg-transparent">
                  <TH className="pl-5">Project</TH>
                  <TH>Runtime</TH>
                  <TH>Status</TH>
                  <TH>Node</TH>
                  <TH>Domains</TH>
                  <TH>Last deployment</TH>
                  <TH className="w-12 pr-5" />
                </TR>
              </THead>
              <TBody>
                {projects.map((project) => (
                  <TR key={project.id} className="group">
                    <TD className="pl-5">
                      <Link href={`/projects/${project.id}`} className="flex items-center gap-3">
                        <RuntimeMark runtime={project.runtime} />
                        <div className="min-w-0">
                          <p className="truncate text-[13.5px] font-medium text-foreground transition-colors group-hover:text-primary">{project.name}</p>
                          <p className="max-w-[300px] truncate text-xs text-muted-foreground">{project.description || project.repo_url || project.image || `Slug: ${project.slug}`}</p>
                        </div>
                      </Link>
                    </TD>
                    <TD>
                      <div className="flex flex-col gap-0.5">
                        <span className="text-[13px] capitalize">{project.runtime === 'auto' ? 'Auto-detect' : RUNTIME_OPTIONS.find((r) => r.value === project.runtime)?.label || project.runtime}</span>
                        <span className="text-[11px] text-muted-foreground">{project.runtime_version ? `v${project.runtime_version}` : `port ${project.port}`}</span>
                        {project.addons && project.addons.length > 0 ? <span className="text-[10.5px] text-primary/90" title="Installed image add-ons">+ {project.addons.map((addonId) => ADDON_SHORT[addonId] || addonId).join(', ')}</span> : null}
                      </div>
                    </TD>
                    <TD><StatusBadge label={PROJECT_STATUS_LABELS[project.status] || project.status} tone={PROJECT_STATUS_TONES[project.status] || 'neutral'} pulse={['deploying', 'building'].includes(project.status)} /></TD>
                    <TD><span className="text-[13px] text-muted-foreground">{project.node?.name || <span className="italic opacity-60">Auto-select</span>}</span></TD>
                    <TD><Badge variant="secondary">{project.domains_count ?? 0} {(project.domains_count ?? 0) === 1 ? 'domain' : 'domains'}</Badge></TD>
                    <TD>
                      {project.latest_deployment ? (
                        <div>
                          <p className="text-[13px]"><span className="font-mono text-muted-foreground">#{project.latest_deployment.number}</span> <span className="text-muted-foreground">{relativeTime(project.latest_deployment.created_at)}</span></p>
                          <p className="text-[11px] text-muted-foreground">{project.latest_deployment.finished_at ? formatDate(project.latest_deployment.finished_at) : 'in progress'}</p>
                        </div>
                      ) : (
                        <span className="text-xs italic text-muted-foreground">Never deployed</span>
                      )}
                    </TD>
                    <TD className="pr-5 text-right">
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${project.name}`}><MoreHorizontal /></Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuLabel>{project.name}</DropdownMenuLabel>
                          <DropdownMenuItem asChild><Link href={`/projects/${project.id}`}><ExternalLink /> Open project</Link></DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem disabled={actionMutation.isPending || project.status === 'deploying'} onSelect={() => actionMutation.mutate({ project, action: 'deploy' })}><Rocket /> {project.active_deployment_id ? 'Redeploy' : 'Deploy'}</DropdownMenuItem>
                          <DropdownMenuItem disabled={actionMutation.isPending || project.status === 'draft'} onSelect={() => actionMutation.mutate({ project, action: 'restart' })}><RotateCw /> Restart</DropdownMenuItem>
                          {project.status === 'stopped' || project.status === 'draft' ? (
                            <DropdownMenuItem disabled={actionMutation.isPending || !project.active_deployment_id} onSelect={() => actionMutation.mutate({ project, action: 'start' })}><Play /> Start</DropdownMenuItem>
                          ) : (
                            <DropdownMenuItem disabled={actionMutation.isPending || project.status === 'deploying'} onSelect={() => actionMutation.mutate({ project, action: 'stop' })}><Square /> Stop</DropdownMenuItem>
                          )}
                          <DropdownMenuSeparator />
                          <DropdownMenuItem destructive disabled={project.status === 'deploying'} onSelect={() => { setDeleteTarget(project); setDeleteVolume(false); }}><Trash2 /> Delete project</DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </TD>
                  </TR>
                ))}
              </TBody>
            </Table>
            {meta && meta.last_page > 1 ? (
              <div className="flex items-center justify-between border-t border-border px-5 py-3">
                <p className="text-xs text-muted-foreground">Page {meta.current_page} of {meta.last_page}</p>
                <div className="flex gap-2">
                  <Button variant="secondary" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}><ChevronLeft /> Previous</Button>
                  <Button variant="secondary" size="sm" disabled={page >= meta.last_page} onClick={() => setPage((p) => p + 1)}>Next <ChevronRight /></Button>
                </div>
              </div>
            ) : null}
          </>
        )}
      </Card>

      <NameConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(open) => { if (!open) { setDeleteTarget(null); setDeleteVolume(false); } }}
        title="Delete project"
        description="The active container and routing will be removed. This cannot be undone. Backups already created are kept."
        expectedName={deleteTarget?.name || ''}
        confirmLabel="Delete project"
        loading={deleteMutation.isPending}
        onConfirm={() => deleteTarget && deleteMutation.mutate(deleteTarget)}
      >
        <label className="flex items-start gap-2.5 rounded-xl border border-border bg-surface/60 p-3 text-[13px]">
          <input type="checkbox" checked={deleteVolume} onChange={(e) => setDeleteVolume(e.target.checked)} className="mt-0.5 size-4 accent-[var(--danger)]" />
          <span><span className="font-medium text-foreground">Also delete the persistent volume</span><span className="block text-xs text-muted-foreground">Removes /data for this project. Leave unchecked to keep your files for a future project with the same slug.</span></span>
        </label>
      </NameConfirmDialog>
    </div>
  );
}
