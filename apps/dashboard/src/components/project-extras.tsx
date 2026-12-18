'use client';

import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Check, KeyRound, Layers, Plus, RefreshCw, Trash2, Webhook } from 'lucide-react';
import { toast } from 'sonner';
import { cn, getErrorMessage } from '@cloud-panel/shared';
import type { EnvGroup } from '@cloud-panel/types';
import { deployHookApi, envGroupsApi } from '@/lib/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, Input } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/overlays';
import { ConfirmDialog, CopyButton, EmptyState } from '@/components/shared';

export function DeployHookCard({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const hookQuery = useQuery({ queryKey: ['deploy-hook', projectId], queryFn: () => deployHookApi.get(projectId) });

  const rotate = useMutation({
    mutationFn: () => deployHookApi.rotate(projectId),
    onSuccess: (res) => { toast.success(res.message); void queryClient.invalidateQueries({ queryKey: ['deploy-hook', projectId] }); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const disable = useMutation({
    mutationFn: () => deployHookApi.disable(projectId),
    onSuccess: (res) => { toast.success(res.message); void queryClient.invalidateQueries({ queryKey: ['deploy-hook', projectId] }); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const hook = hookQuery.data;

  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div>
          <CardTitle className="flex items-center gap-2"><Webhook className="size-4 text-primary" /> Deploy Hook URL (CI/CD)</CardTitle>
          <CardDescription>Trigger a zero-downtime deployment from GitHub Actions, GitLab CI, or any script with a single HTTP POST.</CardDescription>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" loading={rotate.isPending} onClick={() => rotate.mutate()}>
            <RefreshCw className="size-3.5" /> {hook?.enabled ? 'Rotate URL' : 'Generate URL'}
          </Button>
          {hook?.enabled ? (
            <Button size="sm" variant="ghost" className="text-danger hover:text-danger" loading={disable.isPending} onClick={() => disable.mutate()}>
              Disable
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        {hook?.enabled && hook.url ? (
          <div className="space-y-2.5">
            <div className="flex items-center gap-2 rounded-xl border border-border bg-surface-2/70 px-3 py-2">
              <code className="min-w-0 flex-1 truncate font-mono text-xs text-foreground">{hook.url}</code>
              <CopyButton value={hook.url} label="Copy URL" size="sm" variant="secondary" />
            </div>
            <p className="font-mono text-[11.5px] text-muted-foreground">
              curl -X POST &quot;{hook.url}&quot;
            </p>
          </div>
        ) : (
          <p className="text-xs text-muted-foreground">Deploy hook is currently disabled. Generate a secret URL to enable external CI/CD triggers.</p>
        )}

        {hook?.webhook_secret ? (
          <div className="space-y-3 border-t border-border pt-4">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-[13px] font-medium">Automatic push webhooks</p>
              <Badge variant="outline" className="font-mono text-[10.5px]">{hook.deployment_method || 'zip'}</Badge>
              <Badge variant={hook.auto_deploy ? 'success' : 'secondary'} className="text-[10.5px]">{hook.auto_deploy ? 'Auto-deploy on' : 'Auto-deploy off'}</Badge>
              {hook.repo_branch ? <Badge variant="outline" className="text-[10.5px]">Branch: {hook.repo_branch}</Badge> : null}
            </div>
            {!hook.auto_deploy ? <p className="text-xs text-muted-foreground">Enable auto-deploy in project settings to let these webhooks trigger deployments.</p> : null}
            {hook.deployment_method === 'gitlab' || hook.deployment_method === 'git' ? hook.gitlab_url ? (
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-foreground">GitLab push webhook</p>
                <div className="flex items-center gap-2 rounded-xl border border-border bg-surface-2/70 px-3 py-2">
                  <code className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{hook.gitlab_url}</code>
                  <CopyButton value={hook.gitlab_url} label="Copy URL" size="sm" variant="secondary" />
                </div>
                <div className="flex items-center gap-2 rounded-xl border border-border bg-surface-2/70 px-3 py-2">
                  <span className="shrink-0 text-[11px] text-muted-foreground">Secret token</span>
                  <code className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{hook.webhook_secret}</code>
                  <CopyButton value={hook.webhook_secret} label="Copy secret" size="sm" variant="secondary" />
                </div>
                <p className="text-[11.5px] leading-relaxed text-muted-foreground">GitLab project → Settings → Webhooks: paste the URL and secret token, select <span className="font-medium text-foreground">Push events</span>. Pushes to <code className="font-mono">{hook.repo_branch || 'main'}</code> deploy automatically.</p>
              </div>
            ) : null : null}
            {hook.deployment_method === 'github' && hook.github_url ? (
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-foreground">GitHub push webhook</p>
                <div className="flex items-center gap-2 rounded-xl border border-border bg-surface-2/70 px-3 py-2">
                  <code className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{hook.github_url}</code>
                  <CopyButton value={hook.github_url} label="Copy URL" size="sm" variant="secondary" />
                </div>
                <div className="flex items-center gap-2 rounded-xl border border-border bg-surface-2/70 px-3 py-2">
                  <span className="shrink-0 text-[11px] text-muted-foreground">Secret</span>
                  <code className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{hook.webhook_secret}</code>
                  <CopyButton value={hook.webhook_secret} label="Copy secret" size="sm" variant="secondary" />
                </div>
                <p className="text-[11.5px] leading-relaxed text-muted-foreground">GitHub repository → Settings → Webhooks: payload URL, content type <code className="font-mono">application/json</code>, paste the secret. Pushes to <code className="font-mono">{hook.repo_branch || 'main'}</code> deploy automatically.</p>
              </div>
            ) : null}
            {hook.generic_url ? (
              <div className="space-y-1.5">
                <p className="text-xs font-medium text-foreground">Generic signed webhook</p>
                <div className="flex items-center gap-2 rounded-xl border border-border bg-surface-2/70 px-3 py-2">
                  <code className="min-w-0 flex-1 truncate font-mono text-[11.5px]">{hook.generic_url}</code>
                  <CopyButton value={hook.generic_url} label="Copy URL" size="sm" variant="secondary" />
                </div>
                <p className="text-[11.5px] leading-relaxed text-muted-foreground">POST any JSON body (optional <code className="font-mono">ref</code>/<code className="font-mono">branch</code>) and sign the raw body with HMAC-SHA256 using the secret above in the <code className="font-mono">X-Cloud-Panel-Signature: sha256=&lt;hex&gt;</code> header.</p>
              </div>
            ) : null}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

export function ProjectEnvGroupsCard({ projectId }: { projectId: string }) {
  const queryClient = useQueryClient();
  const allGroupsQuery = useQuery({ queryKey: ['env-groups'], queryFn: envGroupsApi.list });
  const attachedQuery = useQuery({ queryKey: ['project-env-groups', projectId], queryFn: () => envGroupsApi.projectGroups(projectId) });

  const sync = useMutation({
    mutationFn: (ids: string[]) => envGroupsApi.syncProject(projectId, ids),
    onSuccess: () => {
      toast.success('Shared environment groups updated (redeploy to apply)');
      void queryClient.invalidateQueries({ queryKey: ['project-env-groups', projectId] });
      void queryClient.invalidateQueries({ queryKey: ['env-groups'] });
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const allGroups = allGroupsQuery.data ?? [];
  const attachedIds = new Set((attachedQuery.data ?? []).map((g) => g.id));

  const toggleGroup = (groupId: string) => {
    const next = new Set(attachedIds);
    if (next.has(groupId)) next.delete(groupId);
    else next.add(groupId);
    sync.mutate(Array.from(next));
  };

  if (allGroups.length === 0) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm"><Layers className="size-4 text-primary" /> Shared environment groups</CardTitle>
        <CardDescription>Attach reusable secret sets defined in Settings. Project-specific variables override shared group keys.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-wrap gap-2">
        {allGroups.map((g) => {
          const active = attachedIds.has(g.id);
          return (
            <button
              key={g.id}
              type="button"
              disabled={sync.isPending}
              onClick={() => toggleGroup(g.id)}
              className={cn(
                'inline-flex items-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium transition-colors',
                active
                  ? 'border-primary/50 bg-primary/10 text-primary'
                  : 'border-border bg-surface/50 text-muted-foreground hover:border-border-strong hover:text-foreground',
              )}
            >
              {active ? <Check className="size-3.5" /> : <Plus className="size-3.5" />}
              <span>{g.name}</span>
              <Badge variant="outline" className="text-[10px]">{g.variables?.length ?? 0} vars</Badge>
            </button>
          );
        })}
      </CardContent>
    </Card>
  );
}

export function SharedEnvGroupsPanel() {
  const queryClient = useQueryClient();
  const [groupDialog, setGroupDialog] = React.useState(false);
  const [varGroup, setVarGroup] = React.useState<EnvGroup | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<EnvGroup | null>(null);
  const [groupForm, setGroupForm] = React.useState({ name: '', description: '' });
  const [varForm, setVarForm] = React.useState({ key: '', value: '', is_secret: true });

  const groupsQuery = useQuery({ queryKey: ['env-groups'], queryFn: envGroupsApi.list });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: ['env-groups'] });

  const createGroup = useMutation({
    mutationFn: () => envGroupsApi.create({ name: groupForm.name.trim(), description: groupForm.description.trim() || undefined }),
    onSuccess: () => { toast.success('Environment group created'); setGroupDialog(false); setGroupForm({ name: '', description: '' }); refresh(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const saveVar = useMutation({
    mutationFn: () => envGroupsApi.saveVariable(varGroup!.id, { key: varForm.key.trim().toUpperCase(), value: varForm.value, is_secret: varForm.is_secret }),
    onSuccess: () => { toast.success('Variable saved'); setVarGroup(null); setVarForm({ key: '', value: '', is_secret: true }); refresh(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const removeVar = useMutation({
    mutationFn: ({ groupId, varId }: { groupId: string; varId: string }) => envGroupsApi.removeVariable(groupId, varId),
    onSuccess: () => { toast.success('Variable removed'); refresh(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const removeGroup = useMutation({
    mutationFn: (id: string) => envGroupsApi.remove(id),
    onSuccess: () => { toast.success('Environment group deleted'); setDeleteTarget(null); refresh(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const groups = groupsQuery.data ?? [];

  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div>
          <CardTitle className="flex items-center gap-2"><Layers className="size-4 text-primary" /> Shared environment groups</CardTitle>
          <CardDescription>Create reusable encrypted environment variable sets (e.g. SMTP, S3, API keys) and attach them to multiple projects.</CardDescription>
        </div>
        <Button size="sm" onClick={() => setGroupDialog(true)}><Plus /> New group</Button>
      </CardHeader>
      <CardContent className="space-y-4">
        {groups.length === 0 ? (
          <EmptyState
            icon={KeyRound}
            title="No shared environment groups"
            description="Group common secrets once and reuse them across projects without copy-pasting."
            action={<Button size="sm" variant="secondary" onClick={() => setGroupDialog(true)}><Plus /> Create group</Button>}
            className="py-6"
          />
        ) : (
          groups.map((g) => (
            <div key={g.id} className="rounded-xl border border-border bg-surface/50 p-4">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <h4 className="font-semibold text-foreground">{g.name}</h4>
                    <Badge variant="outline">{g.variables?.length ?? 0} vars</Badge>
                    <Badge variant="neutral">{g.projects?.length ?? 0} projects</Badge>
                  </div>
                  {g.description ? <p className="mt-0.5 text-xs text-muted-foreground">{g.description}</p> : null}
                </div>
                <div className="flex items-center gap-1.5">
                  <Button size="sm" variant="secondary" onClick={() => { setVarGroup(g); setVarForm({ key: '', value: '', is_secret: true }); }}>
                    <Plus className="size-3.5" /> Add variable
                  </Button>
                  <Button size="icon-sm" variant="ghost" className="text-muted-foreground hover:text-danger" onClick={() => setDeleteTarget(g)}>
                    <Trash2 className="size-3.5" />
                  </Button>
                </div>
              </div>
              {(g.variables ?? []).length > 0 ? (
                <div className="mt-3 divide-y divide-border rounded-lg border border-border bg-card">
                  {(g.variables ?? []).map((v) => (
                    <div key={v.id} className="flex items-center justify-between gap-3 px-3 py-2 text-xs">
                      <div className="flex min-w-0 items-center gap-2">
                        <code className="font-mono font-semibold text-foreground">{v.key}</code>
                        <span className="truncate font-mono text-muted-foreground">{v.masked_value}</span>
                      </div>
                      <Button size="icon-sm" variant="ghost" className="text-muted-foreground hover:text-danger" onClick={() => removeVar.mutate({ groupId: g.id, varId: v.id })}>
                        <Trash2 className="size-3" />
                      </Button>
                    </div>
                  ))}
                </div>
              ) : null}
            </div>
          ))
        )}
      </CardContent>

      <Dialog open={groupDialog} onOpenChange={setGroupDialog}>
        <DialogContent size="sm">
          <DialogHeader><DialogTitle>New environment group</DialogTitle><DialogDescription>Group related secrets or configuration variables.</DialogDescription></DialogHeader>
          <DialogBody className="space-y-4">
            <Field label="Group name" htmlFor="eg-name" required><Input id="eg-name" placeholder="Shared SMTP" value={groupForm.name} onChange={(e) => setGroupForm({ ...groupForm, name: e.target.value })} /></Field>
            <Field label="Description" htmlFor="eg-desc"><Input id="eg-desc" placeholder="Mailgun credentials for transactional emails" value={groupForm.description} onChange={(e) => setGroupForm({ ...groupForm, description: e.target.value })} /></Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setGroupDialog(false)}>Cancel</Button>
            <Button loading={createGroup.isPending} disabled={!groupForm.name.trim()} onClick={() => createGroup.mutate()}>Create group</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={Boolean(varGroup)} onOpenChange={(o) => !o && setVarGroup(null)}>
        <DialogContent size="sm">
          <DialogHeader><DialogTitle>Add variable to {varGroup?.name}</DialogTitle><DialogDescription>Values are encrypted at rest.</DialogDescription></DialogHeader>
          <DialogBody className="space-y-4">
            <Field label="Key" htmlFor="egv-key" required><Input id="egv-key" className="font-mono" placeholder="SMTP_HOST" value={varForm.key} onChange={(e) => setVarForm({ ...varForm, key: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, '') })} /></Field>
            <Field label="Value" htmlFor="egv-val" required><Input id="egv-val" className="font-mono" type={varForm.is_secret ? 'password' : 'text'} value={varForm.value} onChange={(e) => setVarForm({ ...varForm, value: e.target.value })} /></Field>
            <label className="flex items-center gap-2 text-xs text-muted-foreground">
              <input type="checkbox" checked={varForm.is_secret} onChange={(e) => setVarForm({ ...varForm, is_secret: e.target.checked })} className="size-3.5 accent-[#7c5cff]" />
              Mask value in UI (secret)
            </label>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setVarGroup(null)}>Cancel</Button>
            <Button loading={saveVar.isPending} disabled={!varForm.key.trim()} onClick={() => saveVar.mutate()}>Save variable</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(o) => !o && setDeleteTarget(null)}
        title={`Delete group "${deleteTarget?.name}"?`}
        description="Projects using this group will stop receiving its variables on their next deploy."
        confirmLabel="Delete group"
        loading={removeGroup.isPending}
        onConfirm={() => deleteTarget && removeGroup.mutate(deleteTarget.id)}
      />
    </Card>
  );
}
