/* eslint-disable @next/next/no-img-element */
'use client';

import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
  AlertTriangle, Blocks, Check, ChevronLeft, ChevronRight, Download, ExternalLink, FolderOpen, History, Info, PackageOpen, PackageSearch,
  Puzzle, RefreshCw, RotateCw, Search, Trash2,
} from 'lucide-react';
import { cn, formatBytes, getErrorMessage, relativeTime } from '@cloud-panel/shared';
import type {
  ModpackInstall, ModrinthContext, ModrinthInstalledItem, ModrinthProject, ModrinthProjectDetail, ModrinthProjectType,
  ModrinthSearchHit, ModrinthVersion,
} from '@cloud-panel/types';
import { ApiError, modrinthApi } from '@/lib/api';
import { ConfirmDialog, EmptyState, ErrorState } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input, NativeSelect, Switch } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, Progress, Skeleton, Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/overlays';

const PAGE_SIZE = 20;

function errorText(error: unknown): string {
  if (error instanceof ApiError) return Object.values(error.errors)[0]?.[0] || error.message;
  return getErrorMessage(error);
}

function compactNumber(value: number): string {
  return new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 }).format(value);
}

function typeNoun(type: ModrinthProjectType): string {
  return type === 'plugin' ? 'plugins' : type === 'modpack' ? 'modpacks' : 'mods';
}

function modrinthUrl(type: ModrinthProjectType, slugOrId: string | null | undefined): string | null {
  if (!slugOrId) return null;
  return `https://modrinth.com/${type === 'plugin' ? 'plugin' : type === 'modpack' ? 'modpack' : 'mod'}/${slugOrId}`;
}

function ProjectIcon({ src, title, className }: { src: string | null | undefined; title: string; className?: string }) {
  const [failedSrc, setFailedSrc] = React.useState<string | null>(null);
  if (src && failedSrc !== src) {
    return (
      <img
        src={src}
        alt=""
        loading="lazy"
        referrerPolicy="no-referrer"
        onError={() => setFailedSrc(src)}
        className={cn('size-11 shrink-0 rounded-xl border border-border bg-surface-2 object-cover', className)}
      />
    );
  }
  return (
    <span className={cn('flex size-11 shrink-0 items-center justify-center rounded-xl border border-primary/15 bg-primary/[0.06] text-[15px] font-semibold uppercase text-primary', className)} aria-hidden="true">
      {(title || '?').slice(0, 1)}
    </span>
  );
}

/**
 * Plugins & Mods tab for Minecraft Java game servers. Talks to the panel's
 * Modrinth endpoints which proxy api.modrinth.com, verify downloads and upload
 * them into the server volume automatically.
 */
export function MinecraftModrinthTab({ serverId }: { serverId: string; serverStatus?: string }) {
  const contextQuery = useQuery({ queryKey: ['modrinth-context', serverId], queryFn: () => modrinthApi.context(serverId), staleTime: 30_000 });

  if (contextQuery.isLoading) {
    return (
      <div className="space-y-4">
        <Skeleton className="h-24 rounded-2xl" />
        <Skeleton className="h-10 w-72 rounded-xl" />
        <div className="space-y-2.5"><Skeleton className="h-24 rounded-2xl" /><Skeleton className="h-24 rounded-2xl" /><Skeleton className="h-24 rounded-2xl" /></div>
      </div>
    );
  }
  if (contextQuery.error || !contextQuery.data) {
    return <ErrorState error={contextQuery.error} onRetry={() => void contextQuery.refetch()} />;
  }

  const context = contextQuery.data;
  if (!context.supported) {
    return (
      <Card>
        <CardContent className="p-6">
          <EmptyState
            icon={Puzzle}
            title="Modrinth installer is not available for this server"
            description={context.reason || 'This server type does not support Modrinth plugins, mods or modpacks.'}
            className="border-0 bg-transparent py-6"
          />
        </CardContent>
      </Card>
    );
  }

  return <ModrinthBrowser key={`${context.loader}-${context.game_version ?? 'any'}`} context={context} serverId={serverId} />;
}

function ModrinthBrowser({ context, serverId }: { context: ModrinthContext; serverId: string }) {
  const isPlugin = context.kind === 'plugin';
  const [tab, setTab] = React.useState('browse');
  const sourceLabel = context.game_version_source === 'logs' ? 'detected from the server logs' : context.game_version_source === 'variable' ? 'from the server VERSION setting' : 'not detected';

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="flex flex-col gap-4 p-4 sm:p-5 lg:flex-row lg:items-start lg:justify-between">
          <div className="flex min-w-0 items-start gap-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl border border-primary/20 bg-primary/[0.07] text-primary"><Puzzle className="size-5" /></span>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm font-semibold">Modrinth for {context.loader_label}</p>
                <Badge variant="default"><Blocks className="size-3" /> {context.loader_label}</Badge>
                <Badge variant="secondary">Minecraft {context.game_version ?? 'version unknown'}</Badge>
                <Badge variant="outline"><FolderOpen className="size-3" /> {context.install_folder}/</Badge>
              </div>
              <p className="mt-1.5 max-w-3xl text-xs leading-relaxed text-muted-foreground">
                Search the public Modrinth API, pick a version and it is downloaded, hash-verified and uploaded automatically into <code className="font-mono text-foreground">{context.install_folder}/</code> inside this server&apos;s data volume. Restart the server after installing, updating or removing files.
              </p>
              <p className="mt-1 text-[11.5px] text-muted-foreground">
                {context.game_version
                  ? <>Targeting Minecraft <span className="font-medium text-foreground">{context.game_version}</span> ({sourceLabel}). You can change the filter in the version dropdown while browsing.</>
                  : <>The Minecraft version could not be detected yet. Set <code className="font-mono">VERSION</code> in Startup &amp; settings (or start the server once so it can be read from the boot logs) for exact compatibility filtering.</>}
              </p>
              {context.note ? <p className="mt-1 text-[11.5px] text-muted-foreground">{context.note}</p> : null}
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <Badge variant="outline"><History className="size-3" /> Modrinth API v2</Badge>
          </div>
        </CardContent>
      </Card>

      <Tabs value={tab} onValueChange={setTab}>
        <TabsList>
          <TabsTrigger value="browse"><Puzzle /> {isPlugin ? 'Plugins' : 'Mods'}</TabsTrigger>
          {context.modpack ? <TabsTrigger value="modpacks"><Blocks /> Modpacks</TabsTrigger> : null}
          <TabsTrigger value="installed"><PackageOpen /> Installed</TabsTrigger>
        </TabsList>

        <TabsContent value="browse">
          <BrowsePanel context={context} serverId={serverId} projectType={context.default_project_type ?? 'plugin'} />
        </TabsContent>

        {context.modpack ? (
          <TabsContent value="modpacks">
            <ModpackPanel context={context} serverId={serverId} />
          </TabsContent>
        ) : null}

        <TabsContent value="installed">
          <InstalledPanel context={context} serverId={serverId} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

type SelectedProject = {
  projectId: string;
  projectType: ModrinthProjectType;
  title: string;
  iconUrl: string | null;
  slug: string | null;
};

function BrowsePanel({ context, serverId, projectType }: { context: ModrinthContext; serverId: string; projectType: ModrinthProjectType }) {
  const noun = typeNoun(projectType);
  const detected = context.game_version;
  const [searchInput, setSearchInput] = React.useState('');
  const [query, setQuery] = React.useState('');
  const [versionFilter, setVersionFilter] = React.useState(detected ?? 'any');
  const [sort, setSort] = React.useState('relevance');
  const [offset, setOffset] = React.useState(0);
  const [selected, setSelected] = React.useState<SelectedProject | null>(null);

  const versionOptions = React.useMemo(() => {
    const list: { value: string; label: string }[] = [];
    const seen = new Set<string>();
    if (detected) {
      list.push({ value: detected, label: `Minecraft ${detected}${context.game_version_source === 'logs' ? ' (detected)' : ''}` });
      seen.add(detected);
    }
    list.push({ value: 'any', label: detected ? 'All versions' : 'All versions (version not detected)' });
    seen.add('any');
    context.game_versions.forEach((v) => {
      if (!seen.has(v)) {
        seen.add(v);
        list.push({ value: v, label: `Minecraft ${v}` });
      }
    });
    if (!seen.has(versionFilter)) list.push({ value: versionFilter, label: `Minecraft ${versionFilter}` });
    return list;
  }, [context.game_version_source, context.game_versions, detected, versionFilter]);

  const resultsQuery = useQuery({
    queryKey: ['modrinth-search', serverId, projectType, query, versionFilter, sort, offset],
    queryFn: () => modrinthApi.search(serverId, { query, project_type: projectType, game_version: versionFilter, index: sort, offset, limit: PAGE_SIZE }),
    placeholderData: (previous) => previous,
    staleTime: 60_000,
    retry: 1,
  });

  const results = resultsQuery.data;
  const hits = results?.hits ?? [];
  const total = results?.total_hits ?? 0;
  const page = Math.floor(offset / PAGE_SIZE) + 1;
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const versionLabel = versionFilter === 'any' ? 'all versions' : `Minecraft ${versionFilter}`;

  const openProject = (hit: ModrinthSearchHit) => setSelected({ projectId: hit.project_id, projectType, title: hit.title, iconUrl: hit.icon_url, slug: hit.slug });

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="space-y-3 p-4 pt-4 sm:p-5 sm:pt-5">
          <form onSubmit={(e) => { e.preventDefault(); setQuery(searchInput.trim()); setOffset(0); }} className="flex flex-col gap-2 lg:flex-row">
            <div className="min-w-0 flex-1">
              <Input
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder={`Search Modrinth ${noun} for ${context.loader_label}…`}
                icon={<Search />}
                aria-label={`Search Modrinth ${noun}`}
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <NativeSelect aria-label="Sort results" value={sort} onChange={(e) => { setSort(e.target.value); setOffset(0); }} className="w-[150px] max-w-full">
                <option value="relevance">Relevance</option>
                <option value="downloads">Downloads</option>
                <option value="follows">Followers</option>
                <option value="newest">Newest</option>
                <option value="updated">Recently updated</option>
              </NativeSelect>
              <NativeSelect aria-label="Minecraft version filter" value={versionFilter} onChange={(e) => { setVersionFilter(e.target.value); setOffset(0); }} className="w-[205px] max-w-full">
                {versionOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
              </NativeSelect>
              <Button type="submit" variant="secondary"><Search /> Search</Button>
            </div>
          </form>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>
              {resultsQuery.isLoading ? 'Loading results from Modrinth…' : resultsQuery.isError ? 'Could not load results.' : <>Showing <span className="font-medium text-foreground">{total > 0 ? `${offset + 1}–${Math.min(offset + hits.length, total)}` : '0'}</span> of <span className="font-medium text-foreground">{total.toLocaleString('en-US')}</span> {noun} compatible with <span className="font-medium text-foreground">{context.loader_label}</span> · <span className="font-medium text-foreground">{versionLabel}</span></>}
            </span>
            {query ? <span className="truncate">Query: <span className="font-medium text-foreground">&ldquo;{query}&rdquo;</span></span> : <span>Sorted by {sort === 'relevance' ? 'relevance' : sort === 'newest' ? 'newest' : sort === 'updated' ? 'recently updated' : sort}</span>}
          </div>
        </CardContent>
      </Card>

      {resultsQuery.isError ? (
        <ErrorState error={resultsQuery.error} onRetry={() => void resultsQuery.refetch()} />
      ) : resultsQuery.isLoading ? (
        <div className="space-y-2.5">{Array.from({ length: 4 }).map((_, i) => <div key={i} className="rounded-2xl border border-border bg-card p-4"><div className="flex gap-4"><Skeleton className="size-11 rounded-xl" /><div className="flex-1 space-y-2"><Skeleton className="h-4 w-1/3" /><Skeleton className="h-3 w-1/4" /><Skeleton className="h-3 w-full" /><Skeleton className="h-3 w-2/3" /></div></div></div>)}</div>
      ) : hits.length === 0 ? (
        <EmptyState
          icon={PackageSearch}
          title={`No ${noun} found`}
          description={<>No Modrinth {noun} matched this search for {context.loader_label} and {versionLabel}. Try a different search term, or switch the Minecraft version filter to &ldquo;All versions&rdquo;.</>}
        />
      ) : (
        <div className={cn('space-y-2.5 transition-opacity', resultsQuery.isFetching && 'opacity-60')}>
          {hits.map((hit) => (
            <div key={hit.project_id} className="card-hover rounded-2xl border border-border bg-card p-4">
              <div className="flex flex-col gap-3.5 sm:flex-row sm:items-start sm:gap-4">
                <ProjectIcon src={hit.icon_url} title={hit.title} className="size-12" />
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" onClick={() => openProject(hit)} className="text-left text-[14.5px] font-semibold leading-tight hover:text-primary focus:outline-none focus-visible:underline">{hit.title}</button>
                    {hit.license ? <Badge variant="outline">{hit.license}</Badge> : null}
                  </div>
                  <p className="mt-1 text-xs text-muted-foreground">by <span className="text-foreground/80">{hit.author || 'unknown author'}</span> · {compactNumber(hit.downloads)} downloads · {compactNumber(hit.follows)} followers{hit.date_modified ? ` · updated ${relativeTime(hit.date_modified)}` : ''}</p>
                  <p className="mt-2 line-clamp-2 text-[13px] leading-relaxed text-muted-foreground">{hit.description}</p>
                  {hit.categories.length > 0 ? <div className="mt-2.5 flex flex-wrap gap-1.5">{hit.categories.slice(0, 5).map((category) => <Badge key={category} variant="neutral">{category}</Badge>)}</div> : null}
                </div>
                <div className="flex shrink-0 items-center gap-2 sm:flex-col sm:items-stretch">
                  <Button size="sm" onClick={() => openProject(hit)}><Download /> Install</Button>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}

      {total > PAGE_SIZE ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">Page {page} of {pages}</span>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" disabled={offset === 0 || resultsQuery.isFetching} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}><ChevronLeft /> Previous</Button>
            <Button variant="secondary" size="sm" disabled={offset + PAGE_SIZE >= total || resultsQuery.isFetching} onClick={() => setOffset(offset + PAGE_SIZE)}>Next <ChevronRight /></Button>
          </div>
        </div>
      ) : null}

      {selected ? (
        <ProjectVersionsDialog
          serverId={serverId}
          context={context}
          project={selected}
          gameVersionFilter={versionFilter}
          defaultOnlyCompatible={versionFilter !== 'any'}
          onClose={() => setSelected(null)}
        />
      ) : null}
    </div>
  );
}

function ProjectVersionsDialog({
  serverId, context, project, gameVersionFilter, defaultOnlyCompatible, onClose,
}: {
  serverId: string;
  context: ModrinthContext;
  project: SelectedProject;
  gameVersionFilter: string;
  defaultOnlyCompatible: boolean;
  onClose: () => void;
}) {
  const queryClient = useQueryClient();
  const [onlyCompatible, setOnlyCompatible] = React.useState(defaultOnlyCompatible);
  const [showAll, setShowAll] = React.useState(false);
  const hasVersionFilter = gameVersionFilter !== 'any';
  const isModpackRequest = project.projectType === 'modpack';
  const effectiveGameVersion = onlyCompatible ? gameVersionFilter : 'any';

  const detailQuery = useQuery({
    queryKey: ['modrinth-project', serverId, project.projectId, project.projectType, effectiveGameVersion],
    queryFn: () => modrinthApi.project(serverId, project.projectId, { game_version: effectiveGameVersion, project_type: project.projectType }),
    staleTime: 60_000,
    retry: 1,
  });
  const installedQuery = useQuery({
    queryKey: ['modrinth-installed', serverId, false],
    queryFn: () => modrinthApi.installed(serverId, false),
    staleTime: 15_000,
  });

  const detail: ModrinthProjectDetail | undefined = detailQuery.data;
  const mode = detail?.install.mode ?? (isModpackRequest ? 'modpack' : 'file');
  const installedVersionIds = React.useMemo(() => {
    const projectId = detail?.project.id ?? project.projectId;
    return new Set((installedQuery.data?.items ?? []).filter((item) => item.project_id === projectId && item.version_id).map((item) => item.version_id as string));
  }, [detail?.project.id, installedQuery.data, project.projectId]);

  const installMutation = useMutation({
    mutationFn: async (version: ModrinthVersion) => {
      if (mode === 'modpack') {
        const res = await modrinthApi.installModpack(serverId, version.id);
        return { kind: 'modpack' as const, message: res.message, warnings: [] as string[] };
      }
      const res = await modrinthApi.install(serverId, { version_id: version.id, game_version: gameVersionFilter });
      return { kind: 'file' as const, message: res.message, warnings: res.data.warnings ?? [] };
    },
    onSuccess: (result) => {
      toast.success(result.kind === 'modpack' ? 'Modpack installation queued' : 'Installed', { description: result.message });
      result.warnings.slice(0, 4).forEach((warning) => toast.warning('Installation note', { description: warning }));
      if (result.kind === 'modpack') {
        void queryClient.invalidateQueries({ queryKey: ['modrinth-modpacks', serverId] });
        onClose();
      } else {
        void queryClient.invalidateQueries({ queryKey: ['modrinth-installed', serverId] });
      }
    },
    onError: (error) => toast.error(errorText(error)),
  });

  const projectInfo: ModrinthProject | undefined = detail?.project;
  const displayTitle = projectInfo?.title ?? project.title;
  const versions = detail?.versions ?? [];
  const visibleVersions = showAll ? versions : versions.slice(0, 40);
  const externalUrl = projectInfo ? modrinthUrl(projectInfo.project_type, projectInfo.slug ?? projectInfo.id) : modrinthUrl(project.projectType, project.slug ?? project.projectId);
  const currentVersionLabel = gameVersionFilter === 'any' ? 'this server' : `Minecraft ${gameVersionFilter}`;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle className="pr-2">{displayTitle}</DialogTitle>
          <DialogDescription>
            {isModpackRequest || mode === 'modpack'
              ? 'Choose a modpack version. Server files and overrides are downloaded, verified and written into the server data volume by a background job.'
              : <>Choose a version to upload into <code className="font-mono text-foreground">{detail?.install.folder ?? context.install_folder}/</code> on this server. Required dependencies are installed automatically.</>}
          </DialogDescription>
        </DialogHeader>

        <DialogBody className="space-y-4">
          <div className="flex items-start gap-3.5 rounded-xl border border-border bg-surface/50 p-3.5">
            <ProjectIcon src={projectInfo?.icon_url ?? project.iconUrl} title={displayTitle} className="size-12" />
            <div className="min-w-0 flex-1">
              <p className="text-[13px] leading-relaxed text-muted-foreground">{projectInfo?.description ?? 'Loading project details from Modrinth…'}</p>
              {projectInfo ? (
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-muted-foreground">
                  <span>{compactNumber(projectInfo.downloads)} downloads</span>
                  <span>{compactNumber(projectInfo.followers)} followers</span>
                  {projectInfo.license ? <span>{projectInfo.license}</span> : null}
                  {projectInfo.updated ? <span>Updated {relativeTime(projectInfo.updated)}</span> : null}
                  {externalUrl ? <a href={externalUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-primary hover:underline">View on Modrinth <ExternalLink className="size-3" /></a> : null}
                </div>
              ) : null}
            </div>
          </div>

          {detail ? (
            detail.install.compatible ? (
              <div className="flex items-start gap-2.5 rounded-xl border border-info/25 bg-accent/[0.05] px-3.5 py-3 text-xs leading-relaxed text-muted-foreground">
                <Info className="mt-0.5 size-4 shrink-0 text-accent" />
                <span>
                  {detail.install.mode === 'modpack'
                    ? <>This modpack is compatible with <span className="font-medium text-foreground">{context.loader_label}</span>{detail.filters.game_version ? <> for <span className="font-medium text-foreground">Minecraft {detail.filters.game_version}</span></> : null}. Mod files are placed relative to the server root (for example <code className="font-mono text-foreground">mods/</code>) and <code className="font-mono text-foreground">overrides/</code> + <code className="font-mono text-foreground">server-overrides/</code> are applied on top of existing files. Restart the server after installation.</>
                    : <>Files are uploaded to <code className="font-mono text-foreground">{detail.install.folder}/</code> in the server data volume. Required dependencies are installed automatically. Restart the server after installing.</>}
                </span>
              </div>
            ) : (
              <div className="flex items-start gap-2.5 rounded-xl border border-warning/30 bg-warning/[0.06] px-3.5 py-3 text-xs leading-relaxed text-warning">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                <span>{detail.install.reason || `This project cannot be installed on ${context.loader_label}.`}</span>
              </div>
            )
          ) : null}

          <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
            <div>
              <p className="text-[13px] font-medium">Versions</p>
              <p className="text-[11.5px] text-muted-foreground">
                {detail
                  ? detail.filters.game_version
                    ? `${versions.length} version${versions.length === 1 ? '' : 's'} for ${detail.filters.loader} · Minecraft ${detail.filters.game_version}`
                    : `${versions.length} version${versions.length === 1 ? '' : 's'} for ${detail.filters.loader} · all Minecraft versions`
                  : 'Loading versions from Modrinth…'}
              </p>
            </div>
            {hasVersionFilter ? (
              <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-border bg-surface/50 px-3 py-2 text-xs text-muted-foreground">
                <input type="checkbox" checked={onlyCompatible} onChange={(e) => { setOnlyCompatible(e.target.checked); setShowAll(false); }} className="size-3.5 accent-[var(--primary)]" />
                Only versions compatible with {context.loader_label} {currentVersionLabel}
              </label>
            ) : null}
          </div>

          {detailQuery.isLoading ? (
            <div className="space-y-2.5">{Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-20 rounded-xl" />)}</div>
          ) : detailQuery.isError ? (
            <ErrorState error={detailQuery.error} onRetry={() => void detailQuery.refetch()} />
          ) : !detail ? null : !detail.install.compatible ? (
            <EmptyState icon={AlertTriangle} title="Not installable on this server" description={detail.install.reason || `This project does not support ${context.loader_label}.`} className="py-8" />
          ) : versions.length === 0 ? (
            <EmptyState
              icon={PackageSearch}
              title="No matching versions"
              description={hasVersionFilter && onlyCompatible
                ? <>No version of this project matches {context.loader_label} on {currentVersionLabel}. Uncheck &ldquo;Only versions compatible…&rdquo; to see versions for other Minecraft versions.</>
                : 'Modrinth returned no versions for this project.'}
              className="py-8"
              action={hasVersionFilter && onlyCompatible ? <Button variant="secondary" size="sm" onClick={() => setOnlyCompatible(false)}>Show all versions</Button> : undefined}
            />
          ) : (
            <div className="space-y-2.5">
              {visibleVersions.map((version) => {
                const isInstalled = installedVersionIds.has(version.id);
                const requiredDeps = version.dependencies.filter((dep) => dep.dependency_type === 'required').length;
                const primaryFile = version.files.find((file) => file.primary) ?? version.files[0];
                const loadingThis = installMutation.isPending && installMutation.variables?.id === version.id;
                return (
                  <div key={version.id} className="rounded-xl border border-border bg-surface/40 p-3.5">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="text-[13.5px] font-semibold">{version.version_number}</p>
                          <Badge variant={version.version_type === 'release' ? 'success' : version.version_type === 'beta' ? 'info' : 'warning'}>{version.version_type}</Badge>
                          {isInstalled ? <Badge variant="success"><Check /> Installed</Badge> : null}
                          {requiredDeps > 0 ? <Badge variant="outline">{requiredDeps} required dependenc{requiredDeps === 1 ? 'y' : 'ies'} auto-installed</Badge> : null}
                        </div>
                        {version.name && version.name !== version.version_number ? <p className="mt-1 text-xs text-muted-foreground">{version.name}</p> : null}
                        <p className="mt-1.5 text-[11.5px] leading-relaxed text-muted-foreground">
                          Minecraft {version.game_versions.slice(0, 4).join(', ')}{version.game_versions.length > 4 ? ` +${version.game_versions.length - 4} more` : ''} · {version.loaders.join(', ')}
                          {primaryFile ? <> · <span className="font-mono">{primaryFile.filename}</span> ({formatBytes(primaryFile.size)})</> : null}
                          {version.date_published ? ` · ${relativeTime(version.date_published)}` : ''}
                        </p>
                      </div>
                      <div className="flex shrink-0 items-center gap-2">
                        <Button
                          size="sm"
                          variant={isInstalled ? 'secondary' : 'default'}
                          loading={loadingThis}
                          disabled={!detail.install.compatible || installMutation.isPending}
                          onClick={() => installMutation.mutate(version)}
                        >
                          {isInstalled ? <RotateCw /> : <Download />} {isInstalled ? 'Reinstall' : detail.install.mode === 'modpack' ? 'Install modpack' : 'Install'}
                        </Button>
                      </div>
                    </div>
                  </div>
                );
              })}
              {versions.length > 40 ? (
                <div className="flex justify-center pt-1">
                  <Button variant="ghost" size="sm" onClick={() => setShowAll((value) => !value)}>{showAll ? 'Show fewer versions' : `Show all ${versions.length} versions`}</Button>
                </div>
              ) : null}
            </div>
          )}
        </DialogBody>
        <DialogFooter>
          <span className="mr-auto hidden text-[11.5px] text-muted-foreground sm:block">Source: api.modrinth.com · downloads are verified with SHA-512 before upload.</span>
          <Button variant="secondary" onClick={onClose}>Close</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function InstalledPanel({ context, serverId }: { context: ModrinthContext; serverId: string }) {
  const queryClient = useQueryClient();
  const [checkUpdates, setCheckUpdates] = React.useState(true);
  const [removeTarget, setRemoveTarget] = React.useState<ModrinthInstalledItem | null>(null);
  const noun = context.kind === 'plugin' ? 'plugins' : 'mods';
  const folder = context.install_folder ?? 'plugins';

  const installedQuery = useQuery({
    queryKey: ['modrinth-installed', serverId, checkUpdates],
    queryFn: () => modrinthApi.installed(serverId, checkUpdates),
    staleTime: 15_000,
    retry: 1,
  });

  const invalidate = () => {
    void queryClient.invalidateQueries({ queryKey: ['modrinth-installed', serverId] });
    void queryClient.invalidateQueries({ queryKey: ['files', `game:${serverId}`] });
  };

  const updateMutation = useMutation({
    mutationFn: (item: ModrinthInstalledItem) => modrinthApi.install(serverId, { version_id: item.latest_version!.id, game_version: context.game_version ?? 'any' }),
    onSuccess: (res) => {
      toast.success('Updated', { description: res.message });
      (res.data.warnings ?? []).slice(0, 4).forEach((warning) => toast.warning('Installation note', { description: warning }));
      invalidate();
    },
    onError: (error) => toast.error(errorText(error)),
  });

  const uninstallMutation = useMutation({
    mutationFn: (item: ModrinthInstalledItem) => modrinthApi.uninstall(serverId, item.path),
    onSuccess: (res) => {
      toast.success('File removed', { description: res.message });
      setRemoveTarget(null);
      invalidate();
    },
    onError: (error) => toast.error(errorText(error)),
  });

  const items = installedQuery.data?.items ?? [];
  const managedCount = items.filter((item) => item.tracked).length;
  const updatesCount = items.filter((item) => item.update_available).length;

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader className="flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:space-y-0">
          <div>
            <CardTitle>Installed in {folder}/</CardTitle>
            <CardDescription>
              Files are read from <code className="font-mono text-foreground">{folder}/</code> in the server volume. Modrinth projects installed here are tracked with their version so they can be updated or removed. Restart the server to apply changes.
            </CardDescription>
            {installedQuery.data ? (
              <p className="mt-1.5 text-xs text-muted-foreground">
                <span className="font-medium text-foreground">{items.length}</span> file{items.length === 1 ? '' : 's'} · <span className="font-medium text-foreground">{managedCount}</span> managed by Modrinth
                {checkUpdates && updatesCount > 0 ? <> · <span className="font-medium text-accent">{updatesCount} update{updatesCount === 1 ? '' : 's'} available</span></> : null}
              </p>
            ) : null}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-3">
            <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
              <Switch checked={checkUpdates} onCheckedChange={setCheckUpdates} /> Check for updates
            </label>
            <Button variant="secondary" size="sm" onClick={() => void installedQuery.refetch()} disabled={installedQuery.isFetching}><RefreshCw className={cn(installedQuery.isFetching && 'animate-spin')} /> Refresh</Button>
          </div>
        </CardHeader>
        <CardContent>
          {installedQuery.isLoading ? (
            <div className="space-y-2.5">{Array.from({ length: 3 }).map((_, i) => <div key={i} className="flex items-center gap-3 rounded-xl border border-border p-3.5"><Skeleton className="size-11 rounded-xl" /><div className="flex-1 space-y-2"><Skeleton className="h-4 w-1/3" /><Skeleton className="h-3 w-1/2" /></div><Skeleton className="h-8 w-20" /></div>)}</div>
          ) : installedQuery.isError ? (
            <ErrorState error={installedQuery.error} onRetry={() => void installedQuery.refetch()} />
          ) : !installedQuery.data?.supported ? (
            <EmptyState icon={Puzzle} title="Not available" description={installedQuery.data?.reason || 'Installed files cannot be listed for this server.'} className="py-8" />
          ) : items.length === 0 ? (
            <EmptyState
              icon={PackageOpen}
              title={`No ${noun} installed yet`}
              description={<>Nothing is in <code className="font-mono">{folder}/</code> yet. Open the {context.kind === 'plugin' ? 'Plugins' : 'Mods'} tab to browse Modrinth — installed files are uploaded there automatically, and files you add through the Files tab or SFTP also show up here.</>}
              className="py-8"
            />
          ) : (
            <div className="space-y-2.5">
              {items.map((item) => {
                const updating = updateMutation.isPending && updateMutation.variables?.path === item.path;
                const externalUrl = item.tracked && item.project_slug ? modrinthUrl(item.project_type === 'plugin' ? 'plugin' : 'mod', item.project_slug) : null;
                return (
                  <div key={item.path} className="flex flex-col gap-3 rounded-xl border border-border bg-surface/40 p-3.5 sm:flex-row sm:items-center">
                    <div className="flex min-w-0 flex-1 items-start gap-3">
                      <ProjectIcon src={item.icon_url} title={item.project_title || item.name} />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <p className="truncate text-[13.5px] font-semibold">{item.project_title || item.name}</p>
                          {item.tracked && item.version_number ? <Badge variant="secondary">v{item.version_number}</Badge> : null}
                          {!item.tracked ? <Badge variant="outline">Manual file</Badge> : null}
                          {item.update_available && item.latest_version ? <Badge variant="info">Update {item.latest_version.version_number} available</Badge> : null}
                        </div>
                        <p className="mt-1 truncate font-mono text-[11.5px] text-muted-foreground" title={item.path}>{item.path}</p>
                        <p className="mt-0.5 text-[11.5px] text-muted-foreground">
                          {formatBytes(item.size)}
                          {item.installed_at ? ` · installed ${relativeTime(item.installed_at)}` : item.modified_at ? ` · modified ${relativeTime(item.modified_at)}` : ''}
                          {item.tracked && item.version_name && item.version_name !== item.version_number ? ` · ${item.version_name}` : ''}
                        </p>
                      </div>
                    </div>
                    <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                      {item.update_available && item.latest_version ? (
                        <Button size="sm" loading={updating} disabled={updateMutation.isPending} onClick={() => updateMutation.mutate(item)}><Download /> Update to {item.latest_version.version_number}</Button>
                      ) : null}
                      {externalUrl ? (
                        <Button variant="ghost" size="icon-sm" asChild>
                          <a href={externalUrl} target="_blank" rel="noreferrer" aria-label="Open project on Modrinth" title="Open project on Modrinth"><ExternalLink /></a>
                        </Button>
                      ) : null}
                      <Button variant="destructive-outline" size="sm" onClick={() => setRemoveTarget(item)} disabled={uninstallMutation.isPending}><Trash2 /> Remove</Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <ConfirmDialog
        open={removeTarget !== null}
        onOpenChange={(open) => { if (!open) setRemoveTarget(null); }}
        title={`Remove ${removeTarget?.project_title || removeTarget?.name || 'file'}?`}
        description={<>The file <code className="font-mono text-foreground">{removeTarget?.path}</code> will be deleted from the server volume. Restart the server afterwards to unload it. This cannot be undone.</>}
        confirmLabel="Remove file"
        loading={uninstallMutation.isPending}
        onConfirm={() => { if (removeTarget) uninstallMutation.mutate(removeTarget); }}
      />
    </div>
  );
}

function modpackTone(status: ModpackInstall['status']): 'info' | 'success' | 'danger' {
  return status === 'completed' ? 'success' : status === 'failed' ? 'danger' : 'info';
}

function ModpackPanel({ context, serverId }: { context: ModrinthContext; serverId: string }) {
  const queryClient = useQueryClient();
  const lastFinishedRef = React.useRef<string>('');

  const installsQuery = useQuery({
    queryKey: ['modrinth-modpacks', serverId],
    queryFn: () => modrinthApi.modpacks(serverId),
    refetchInterval: (query) => ((query.state.data ?? []).some((record) => ['queued', 'installing'].includes(record.status)) ? 2500 : false),
  });
  const installs = React.useMemo(() => installsQuery.data ?? [], [installsQuery.data]);

  // Refresh the Installed list when a background modpack installation finishes.
  React.useEffect(() => {
    const finished = installs.filter((record) => ['completed', 'failed'].includes(record.status)).map((record) => `${record.id}:${record.status}`).sort().join(',');
    if (finished && finished !== lastFinishedRef.current) {
      if (lastFinishedRef.current !== '' || installs.some((record) => record.status === 'completed')) {
        void queryClient.invalidateQueries({ queryKey: ['modrinth-installed', serverId] });
        void queryClient.invalidateQueries({ queryKey: ['files', `game:${serverId}`] });
      }
      lastFinishedRef.current = finished;
    }
  }, [installs, queryClient, serverId]);

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2"><Blocks className="size-4 text-primary" /> Modpack installations</CardTitle>
          <CardDescription>
            Modpacks are installed by downloading every server-side file listed in <code className="font-mono text-foreground">modrinth.index.json</code> (hash-verified), uploading it relative to the server root, then applying <code className="font-mono text-foreground">overrides/</code> and <code className="font-mono text-foreground">server-overrides/</code>. Client-only files and <code className="font-mono text-foreground">client-overrides/</code> are skipped. Match the server&apos;s TYPE and VERSION to the modpack before installing.
          </CardDescription>
        </CardHeader>
        <CardContent>
          {installsQuery.isLoading ? (
            <div className="space-y-2.5"><Skeleton className="h-20 rounded-xl" /><Skeleton className="h-20 rounded-xl" /></div>
          ) : installsQuery.isError ? (
            <ErrorState error={installsQuery.error} onRetry={() => void installsQuery.refetch()} />
          ) : installs.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border bg-surface-2/40 px-4 py-5 text-center text-[13px] text-muted-foreground">No modpack installations yet. Pick a modpack for {context.loader_label} {context.game_version ? `on Minecraft ${context.game_version}` : ''} below to install it into this server.</p>
          ) : (
            <div className="space-y-2.5">
              {installs.map((record) => {
                const active = record.status === 'queued' || record.status === 'installing';
                const percent = record.total_files > 0 ? Math.round((record.completed_files / record.total_files) * 100) : active ? 5 : 0;
                return (
                  <div key={record.id} className="rounded-xl border border-border bg-surface/40 p-4">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
                      <div className="flex min-w-0 items-start gap-3">
                        <ProjectIcon src={record.icon_url} title={record.project_title} />
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="text-[13.5px] font-semibold">{record.project_title}</p>
                            <Badge variant="secondary">v{record.version_number}</Badge>
                            <StatusBadge label={record.status} tone={modpackTone(record.status)} pulse={active} />
                          </div>
                          <p className="mt-1 text-xs text-muted-foreground">
                            Queued {relativeTime(record.created_at)}
                            {record.total_files > 0 ? ` · ${record.completed_files} / ${record.total_files} files` : ''}
                            {record.current_step ? ` · ${record.current_step}` : ''}
                          </p>
                        </div>
                      </div>
                      {active ? <Button variant="ghost" size="sm" onClick={() => void installsQuery.refetch()}><RefreshCw className={cn(installsQuery.isFetching && 'animate-spin')} /> Refresh</Button> : null}
                    </div>
                    {active ? <Progress className="mt-3" value={percent} /> : null}
                    {record.error ? <p className="mt-2.5 rounded-lg border border-danger/20 bg-danger/[0.05] px-3 py-2 text-xs leading-relaxed text-danger">{record.error}</p> : null}
                    {record.status === 'completed' && record.summary ? (
                      <p className="mt-2.5 text-xs text-muted-foreground">
                        Installed {record.summary.files_installed ?? 0} file{(record.summary.files_installed ?? 0) === 1 ? '' : 's'}, applied {record.summary.overrides_applied ?? 0} override{(record.summary.overrides_applied ?? 0) === 1 ? '' : 's'}{record.summary.skipped_client_files ? `, skipped ${record.summary.skipped_client_files} client-only file${record.summary.skipped_client_files === 1 ? '' : 's'}` : ''}. Restart the server to load the modpack.
                      </p>
                    ) : null}
                    {(record.summary?.warnings ?? []).length > 0 ? (
                      <div className="mt-2 space-y-1">{record.summary!.warnings!.map((warning, index) => <p key={index} className="flex items-start gap-2 text-xs text-warning"><AlertTriangle className="mt-0.5 size-3.5 shrink-0" /> {warning}</p>)}</div>
                    ) : null}
                    {record.log ? (
                      <details className="mt-2.5 text-xs text-muted-foreground">
                        <summary className="cursor-pointer select-none font-medium text-foreground/80">Installation log</summary>
                        <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-[#07080d] p-3 font-mono text-[11.5px] leading-relaxed text-slate-300">{record.log}</pre>
                      </details>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>

      <BrowsePanel context={context} serverId={serverId} projectType="modpack" />
    </div>
  );
}
