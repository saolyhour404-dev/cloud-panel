'use client';

import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ChevronRight, Clock, Pause, Play, Plus, Terminal, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { getErrorMessage, relativeTime } from '@cloud-panel/shared';
import type { ScheduledTask } from '@cloud-panel/types';
import { scheduledTasksApi } from '@/lib/api';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, Input } from '@/components/ui/forms';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/overlays';
import { ConfirmDialog, EmptyState } from '@/components/shared';

const CRON_PRESETS = [
  { label: 'Every 5 min', expr: '*/5 * * * *' },
  { label: 'Hourly', expr: '0 * * * *' },
  { label: 'Daily 03:00', expr: '0 3 * * *' },
  { label: 'Weekly Sun 04:00', expr: '0 4 * * 0' },
];

export function ScheduledTasksPanel({ targetType, targetId }: { targetType: 'project' | 'game_server'; targetId: string }) {
  const queryClient = useQueryClient();
  const [open, setOpen] = React.useState(false);
  const [expanded, setExpanded] = React.useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = React.useState<ScheduledTask | null>(null);
  const [form, setForm] = React.useState({
    name: '',
    command: targetType === 'project' ? 'php artisan schedule:run' : 'rcon-cli save-all',
    cron_expression: '0 * * * *',
    timeout_seconds: '120',
  });

  const qk = ['scheduled-tasks', targetType, targetId];
  const query = useQuery({
    queryKey: qk,
    queryFn: () => scheduledTasksApi.list({ target_type: targetType, target_id: targetId }),
  });

  const refresh = () => void queryClient.invalidateQueries({ queryKey: qk });

  const create = useMutation({
    mutationFn: () =>
      scheduledTasksApi.create({
        name: form.name.trim(),
        target_type: targetType,
        target_id: targetId,
        command: form.command.trim(),
        cron_expression: form.cron_expression.trim(),
        timeout_seconds: Number(form.timeout_seconds) || 120,
      }),
    onSuccess: () => {
      toast.success('Scheduled task created');
      setOpen(false);
      setForm({ name: '', command: '', cron_expression: '0 * * * *', timeout_seconds: '120' });
      refresh();
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const runNow = useMutation({
    mutationFn: (id: string) => scheduledTasksApi.runNow(id),
    onSuccess: (res) => {
      toast.success(res.run.status === 'succeeded' ? `Task succeeded (${res.run.duration_ms}ms)` : `Task failed (exit ${res.run.exit_code})`);
      setExpanded(res.task.id);
      refresh();
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const toggle = useMutation({
    mutationFn: (t: ScheduledTask) => scheduledTasksApi.update(t.id, { enabled: !t.enabled }),
    onSuccess: () => { toast.success('Task updated'); refresh(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const remove = useMutation({
    mutationFn: (id: string) => scheduledTasksApi.remove(id),
    onSuccess: () => { toast.success('Task deleted'); setDeleteTarget(null); refresh(); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const tasks = query.data ?? [];

  return (
    <Card className="overflow-hidden">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div>
          <CardTitle>Scheduled tasks (Cron jobs)</CardTitle>
          <CardDescription>Run recurring shell commands inside the active container on a 5-field cron schedule.</CardDescription>
        </div>
        <Button size="sm" onClick={() => setOpen(true)}>
          <Plus /> Add cron job
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        {query.isLoading ? (
          <div className="h-24 animate-pulse rounded-xl bg-muted/60" />
        ) : tasks.length === 0 ? (
          <EmptyState
            icon={Clock}
            title="No scheduled tasks"
            description="Automate maintenance commands, cache clears, database cleanups, or scheduled server commands."
            action={<Button size="sm" variant="secondary" onClick={() => setOpen(true)}><Plus /> Create first cron job</Button>}
            className="py-8"
          />
        ) : (
          tasks.map((task) => {
            const isOpen = expanded === task.id;
            const latest = task.runs?.[0];
            return (
              <div key={task.id} className="rounded-xl border border-border bg-surface/50">
                <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
                  <button
                    type="button"
                    onClick={() => setExpanded(isOpen ? null : task.id)}
                    className="flex min-w-0 flex-1 items-start gap-2.5 text-left"
                  >
                    {isOpen ? <ChevronDown className="mt-0.5 size-4 shrink-0 text-muted-foreground" /> : <ChevronRight className="mt-0.5 size-4 shrink-0 text-muted-foreground" />}
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">{task.name}</span>
                        <Badge variant="outline" className="font-mono text-[11px]">{task.cron_expression}</Badge>
                        {!task.enabled ? (
                          <StatusBadge label="paused" tone="neutral" />
                        ) : task.last_status ? (
                          <StatusBadge label={task.last_status} tone={task.last_status === 'succeeded' ? 'success' : 'danger'} />
                        ) : (
                          <StatusBadge label="scheduled" tone="info" />
                        )}
                      </div>
                      <p className="mt-1 truncate font-mono text-xs text-muted-foreground">$ {task.command}</p>
                      <p className="mt-1 text-[11.5px] text-muted-foreground">
                        {task.last_run_at ? `Last run ${relativeTime(task.last_run_at)}` : 'Never run yet'}
                        {task.next_run_at && task.enabled ? ` · Next ${relativeTime(task.next_run_at)}` : ''}
                      </p>
                    </div>
                  </button>

                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="secondary"
                      loading={runNow.isPending && runNow.variables === task.id}
                      onClick={() => runNow.mutate(task.id)}
                    >
                      <Play className="size-3.5" /> Run now
                    </Button>
                    <Button size="icon-sm" variant="ghost" onClick={() => toggle.mutate(task)} title={task.enabled ? 'Pause' : 'Enable'}>
                      {task.enabled ? <Pause className="size-3.5" /> : <Play className="size-3.5" />}
                    </Button>
                    <Button size="icon-sm" variant="ghost" className="text-muted-foreground hover:text-danger" onClick={() => setDeleteTarget(task)}>
                      <Trash2 className="size-3.5" />
                    </Button>
                  </div>
                </div>

                {isOpen ? (
                  <div className="border-t border-border bg-[#07080d] p-4 font-mono text-xs text-slate-300">
                    <div className="mb-2 flex items-center justify-between text-[11px] text-slate-400">
                      <span className="inline-flex items-center gap-1.5"><Terminal className="size-3.5" /> Recent run output</span>
                      {latest ? <span>Exit {latest.exit_code ?? '—'} · {latest.duration_ms ?? 0}ms · {relativeTime(latest.started_at)}</span> : null}
                    </div>
                    {latest ? (
                      <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-white/10 bg-black/40 p-3">{latest.output || '(no output)'}</pre>
                    ) : (
                      <p className="text-slate-500">No executions recorded yet. Click “Run now” to test.</p>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })
        )}
      </CardContent>

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="md">
          <DialogHeader>
            <DialogTitle>New scheduled task</DialogTitle>
            <DialogDescription>Commands execute via <code className="font-mono">/bin/sh -lc</code> inside the running container.</DialogDescription>
          </DialogHeader>
          <DialogBody className="space-y-4">
            <Field label="Task name" htmlFor="cron-name" required>
              <Input id="cron-name" placeholder="Nightly cleanup" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            </Field>
            <Field label="Command" htmlFor="cron-cmd" required>
              <Input id="cron-cmd" className="font-mono" placeholder="php artisan schedule:run" value={form.command} onChange={(e) => setForm({ ...form, command: e.target.value })} />
            </Field>
            <Field label="Cron expression (5 fields)" htmlFor="cron-expr" required hint="Format: minute hour day-of-month month day-of-week (UTC).">
              <Input id="cron-expr" className="font-mono" value={form.cron_expression} onChange={(e) => setForm({ ...form, cron_expression: e.target.value })} />
              <div className="mt-2 flex flex-wrap gap-1.5">
                {CRON_PRESETS.map((p) => (
                  <button
                    key={p.expr}
                    type="button"
                    onClick={() => setForm({ ...form, cron_expression: p.expr })}
                    className="rounded-md border border-border bg-surface-2 px-2 py-1 text-[11px] text-muted-foreground hover:border-primary/50 hover:text-foreground"
                  >
                    {p.label} <span className="font-mono text-[10px]">({p.expr})</span>
                  </button>
                ))}
              </div>
            </Field>
            <Field label="Timeout (seconds)" htmlFor="cron-to">
              <Input id="cron-to" type="number" min={5} max={600} value={form.timeout_seconds} onChange={(e) => setForm({ ...form, timeout_seconds: e.target.value })} />
            </Field>
          </DialogBody>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
            <Button loading={create.isPending} disabled={!form.name.trim() || !form.command.trim() || !form.cron_expression.trim()} onClick={() => create.mutate()}>
              <Plus /> Create task
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={Boolean(deleteTarget)}
        onOpenChange={(o) => !o && setDeleteTarget(null)}
        title={`Delete task "${deleteTarget?.name}"?`}
        description="Scheduled runs and execution history for this task will be deleted."
        confirmLabel="Delete task"
        loading={remove.isPending}
        onConfirm={() => deleteTarget && remove.mutate(deleteTarget.id)}
      />
    </Card>
  );
}
