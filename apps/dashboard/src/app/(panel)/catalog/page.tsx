'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Boxes, Cpu, ExternalLink, KeyRound, MemoryStick, Rocket, Search } from 'lucide-react';
import { toast } from 'sonner';
import { cn, getErrorMessage } from '@cloud-panel/shared';
import type { CatalogApp } from '@cloud-panel/types';
import { catalogApi, nodesApi } from '@/lib/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Field, Input, NativeSelect } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/overlays';
import { EmptyState, ErrorState, PageHeader } from '@/components/shared';

export default function AppCatalogPage() {
  const router = useRouter();
  const queryClient = useQueryClient();
  const [search, setSearch] = React.useState('');
  const [category, setCategory] = React.useState('All');
  const [selected, setSelected] = React.useState<CatalogApp | null>(null);
  const [deployForm, setDeployForm] = React.useState({ name: '', node_id: '', domain: '' });

  const catalogQuery = useQuery({ queryKey: ['app-catalog'], queryFn: catalogApi.list });
  const nodesQuery = useQuery({ queryKey: ['nodes'], queryFn: nodesApi.list, enabled: Boolean(selected) });

  const deploy = useMutation({
    mutationFn: () =>
      catalogApi.deploy(selected!.id, {
        name: deployForm.name.trim() || selected!.name,
        node_id: deployForm.node_id || undefined,
        domain: deployForm.domain.trim() || undefined,
      }),
    onSuccess: (res) => {
      toast.success(res.message);
      setSelected(null);
      void queryClient.invalidateQueries({ queryKey: ['projects'] });
      void queryClient.invalidateQueries({ queryKey: ['overview'] });
      router.push(`/projects/${res.data.project.id}`);
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const apps = catalogQuery.data ?? [];
  const categories = ['All', ...Array.from(new Set(apps.map((a) => a.category)))];
  const filtered = apps.filter((a) => {
    if (category !== 'All' && a.category !== category) return false;
    const q = search.trim().toLowerCase();
    if (!q) return true;
    return a.name.toLowerCase().includes(q) || a.tagline.toLowerCase().includes(q) || a.category.toLowerCase().includes(q);
  });

  const onlineNodes = (nodesQuery.data ?? []).filter((n) => n.status === 'online' && !n.maintenance_mode);

  return (
    <div className="space-y-6">
      <PageHeader
        title="One-Click App Catalog"
        description="Deploy popular self-hosted apps onto your personal cloud with preconfigured ports, health checks, and auto-generated secrets."
      />

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex flex-wrap gap-1.5">
          {categories.map((cat) => (
            <button
              key={cat}
              type="button"
              onClick={() => setCategory(cat)}
              className={cn(
                'rounded-lg px-3 py-1.5 text-xs font-medium transition-colors',
                category === cat
                  ? 'bg-primary text-primary-foreground shadow-sm'
                  : 'border border-border bg-card text-muted-foreground hover:text-foreground',
              )}
            >
              {cat}
            </button>
          ))}
        </div>
        <div className="relative w-full sm:w-64">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search apps…"
            className="pl-9"
          />
        </div>
      </div>

      {catalogQuery.error ? (
        <ErrorState error={catalogQuery.error} onRetry={() => void catalogQuery.refetch()} />
      ) : catalogQuery.isLoading ? (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {[...Array(6)].map((_, i) => <div key={i} className="h-48 animate-pulse rounded-2xl bg-muted/60" />)}
        </div>
      ) : filtered.length === 0 ? (
        <Card>
          <CardContent className="p-8">
            <EmptyState icon={Boxes} title="No matching apps" description="Try another search term or category." />
          </CardContent>
        </Card>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {filtered.map((app) => {
            const secretCount = app.env.filter((e) => e.is_secret).length;
            return (
              <Card key={app.id} className="flex flex-col justify-between transition-all hover:border-primary/40 hover:shadow-md">
                <CardContent className="flex flex-1 flex-col p-5">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <Badge variant="outline" className="mb-2 text-[10.5px]">{app.category}</Badge>
                      <h3 className="text-base font-semibold text-foreground">{app.name}</h3>
                    </div>
                    {app.docs_url ? (
                      <a href={app.docs_url} target="_blank" rel="noreferrer" className="text-muted-foreground hover:text-foreground" title="Documentation">
                        <ExternalLink className="size-4" />
                      </a>
                    ) : null}
                  </div>
                  <p className="mt-2 flex-1 text-[13px] leading-relaxed text-muted-foreground">{app.tagline}</p>

                  <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-border pt-3 text-[11.5px] text-muted-foreground">
                    <span className="inline-flex items-center gap-1"><MemoryStick className="size-3.5" /> {app.memory_limit_mb} MB</span>
                    <span className="inline-flex items-center gap-1"><Cpu className="size-3.5" /> {app.cpu_limit} vCPU</span>
                    <span className="font-mono">:{app.port}</span>
                    {secretCount > 0 ? (
                      <span className="inline-flex items-center gap-1 text-primary"><KeyRound className="size-3" /> Auto secrets</span>
                    ) : null}
                  </div>

                  <div className="mt-4 flex items-center justify-between gap-2">
                    <span className="truncate font-mono text-[11px] text-muted-foreground/80">{app.image}</span>
                    <Button
                      size="sm"
                      onClick={() => {
                        setSelected(app);
                        setDeployForm({ name: app.name, node_id: '', domain: '' });
                      }}
                    >
                      <Rocket className="size-3.5" /> Deploy
                    </Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}

      <Dialog open={Boolean(selected)} onOpenChange={(open) => !open && setSelected(null)}>
        <DialogContent size="md">
          <DialogHeader>
            <DialogTitle>Deploy {selected?.name}</DialogTitle>
            <DialogDescription>
              Creates a managed project using <span className="font-mono">{selected?.image}</span> with automatic secret generation and health checks.
            </DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-4">
            <Field label="Project name" htmlFor="cat-name" required>
              <Input id="cat-name" value={deployForm.name} onChange={(e) => setDeployForm({ ...deployForm, name: e.target.value })} />
            </Field>
            <Field label="Target node" htmlFor="cat-node" hint="Leave as auto to place on the first online node.">
              <NativeSelect id="cat-node" value={deployForm.node_id} onChange={(e) => setDeployForm({ ...deployForm, node_id: e.target.value })}>
                <option value="">Auto-select online node</option>
                {onlineNodes.map((n) => (
                  <option key={n.id} value={n.id}>{n.name} ({n.location || 'default'})</option>
                ))}
              </NativeSelect>
            </Field>
            <Field label="Domain (optional)" htmlFor="cat-domain" hint="Optional hostname to wire through Traefik immediately.">
              <Input id="cat-domain" className="font-mono" placeholder="n8n.example.com" value={deployForm.domain} onChange={(e) => setDeployForm({ ...deployForm, domain: e.target.value })} />
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setSelected(null)}>Cancel</Button>
            <Button loading={deploy.isPending} disabled={!deployForm.name.trim()} onClick={() => deploy.mutate()}>
              <Rocket /> Deploy now
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
