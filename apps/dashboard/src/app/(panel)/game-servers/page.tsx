'use client';

import * as React from 'react';
import Link from 'next/link';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { Gamepad2, MoreHorizontal, Play, Plus, RefreshCw, RotateCw, Square, Users } from 'lucide-react';
import { cn, formatMb, getErrorMessage, relativeTime } from '@cloud-panel/shared';
import type { GameServer } from '@cloud-panel/types';
import { gameServersApi } from '@/lib/api';
import { PageHeader, EmptyState, ErrorState, CardsSkeleton } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Badge, StatusBadge } from '@/components/ui/badge';
import { Card, CardContent } from '@/components/ui/card';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from '@/components/ui/overlays';

export function gameTone(status: string): 'success' | 'danger' | 'info' | 'warning' | 'neutral' {
  return status === 'running' ? 'success' : status === 'error' ? 'danger' : ['installing', 'starting', 'stopping'].includes(status) ? 'info' : status === 'offline' ? 'neutral' : 'warning';
}

export default function GameServersPage() {
  const queryClient = useQueryClient();
  const query = useQuery({ queryKey: ['game-servers'], queryFn: () => gameServersApi.list(), refetchInterval: 12_000 });
  const servers = query.data ?? [];
  const invalidate = () => { void queryClient.invalidateQueries({ queryKey: ['game-servers'] }); void queryClient.invalidateQueries({ queryKey: ['overview'] }); };
  const action = useMutation({
    mutationFn: ({ server, act }: { server: GameServer; act: 'start' | 'stop' | 'restart' | 'kill' }) => gameServersApi.action(server.id, act),
    onSuccess: (_d, v) => { toast.success(`${v.server.name}: ${v.act} requested`); invalidate(); },
    onError: (e) => toast.error(errorText(e)),
  });

  return (
    <div className="space-y-5">
      <PageHeader title="Game Servers" description="Minecraft Java & Bedrock, Paper, Purpur, Fabric, Forge, NeoForge, Velocity, Waterfall, SA-MP, FiveM, Terraria and custom images — each with a console, file manager, SFTP and backups." actions={<><Button variant="secondary" onClick={() => void query.refetch()}><RefreshCw className={cn(query.isFetching && 'animate-spin')} /> Refresh</Button><Button asChild><Link href="/game-servers/new"><Plus /> New game server</Link></Button></>} />
      {query.isLoading ? <CardsSkeleton count={4} /> : query.error ? <ErrorState error={query.error} onRetry={() => void query.refetch()} /> : servers.length === 0 ? (
        <EmptyState icon={Gamepad2} title="No game servers yet" description="Spin up a Minecraft, Bedrock, SA-MP, FiveM or Terraria server from a template, or bring your own Docker image. Ports are published on the game node so players can connect directly." action={<Button asChild><Link href="/game-servers/new"><Plus /> Create your first game server</Link></Button>} />
      ) : (
        <div className="grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
          {servers.map((server) => {
            const busy = action.isPending || ['installing', 'starting', 'stopping'].includes(server.status);
            return (
              <Card key={server.id} className="card-hover overflow-hidden">
                <CardContent className="p-5 pt-5">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex min-w-0 items-center gap-3">
                      <span className={cn('flex size-11 shrink-0 items-center justify-center rounded-xl border', server.status === 'running' ? 'border-success/20 bg-success/10 text-success' : server.status === 'error' ? 'border-danger/20 bg-danger/10 text-danger' : 'border-border bg-surface-2 text-muted-foreground')}><Gamepad2 className="size-5" /></span>
                      <div className="min-w-0"><Link href={`/game-servers/${server.id}`} className="block truncate text-[15px] font-semibold hover:text-primary">{server.name}</Link><p className="mt-0.5 truncate text-xs text-muted-foreground">{server.template?.name || 'Custom'} {server.version ? `· ${server.version}` : ''} · {server.node?.name || 'unknown node'}</p></div>
                    </div>
                    <StatusBadge label={server.status} tone={gameTone(server.status)} pulse={server.status === 'running' || ['installing', 'starting'].includes(server.status)} />
                  </div>
                  {server.last_error ? <p className="mt-3 line-clamp-2 rounded-lg border border-danger/20 bg-danger/[0.05] px-3 py-2 text-[11.5px] text-danger">{server.last_error}</p> : null}
                  <div className="mt-4 grid grid-cols-3 gap-2.5 text-xs">
                    <div className="rounded-xl border border-border bg-surface/50 p-3"><p className="text-[11px] text-muted-foreground">Address</p><p className="mt-1 truncate font-mono text-[11.5px]">{server.public_host || '—'}:{server.host_port || server.port}</p></div>
                    <div className="rounded-xl border border-border bg-surface/50 p-3"><p className="text-[11px] text-muted-foreground">Players</p><p className="mt-1 flex items-center gap-1.5 font-medium"><Users className="size-3.5 text-primary" /> {server.player_count ?? '—'}{server.max_players ? ` / ${server.max_players}` : ''}</p></div>
                    <div className="rounded-xl border border-border bg-surface/50 p-3"><p className="text-[11px] text-muted-foreground">Limits</p><p className="mt-1 font-medium">{server.cpu_limit} vCPU · {formatMb(server.memory_limit_mb)}</p></div>
                  </div>
                  <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-[11.5px] text-muted-foreground">
                    <span>{server.sftp_username ? `SFTP ${server.sftp_username} :${server.sftp_port}` : 'SFTP disabled'} · {formatMb(server.disk_limit_mb)} disk</span>
                    <span>{server.last_status_at ? relativeTime(server.last_status_at) : 'not started yet'}</span>
                  </div>
                  <div className="mt-3 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      {server.status === 'running' ? <Button variant="secondary" size="sm" disabled={busy} onClick={() => action.mutate({ server, act: 'stop' })}><Square /> Stop</Button> : <Button variant="secondary" size="sm" disabled={busy || server.status === 'installing' || server.status === 'error'} onClick={() => action.mutate({ server, act: 'start' })}><Play /> Start</Button>}
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label="More actions"><MoreHorizontal /></Button></DropdownMenuTrigger>
                        <DropdownMenuContent align="start"><DropdownMenuLabel>{server.name}</DropdownMenuLabel><DropdownMenuItem disabled={busy} onSelect={() => action.mutate({ server, act: 'restart' })}><RotateCw /> Restart</DropdownMenuItem><DropdownMenuItem disabled={busy || server.status === 'offline' || server.status === 'error'} onSelect={() => action.mutate({ server, act: 'kill' })}><Square /> Force kill</DropdownMenuItem></DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                    <Button size="sm" asChild><Link href={`/game-servers/${server.id}`}>Open console</Link></Button>
                  </div>
                </CardContent>
              </Card>
            );
          })}
        </div>
      )}
    </div>
  );
}

function errorText(error: unknown): string {
  const e = error as { response?: { data?: { message?: string; errors?: Record<string, string[]> } }; message?: string };
  const first = e?.response?.data?.errors ? Object.values(e.response.data.errors)[0]?.[0] : null;
  return first || e?.response?.data?.message || e?.message || getErrorMessage(error);
}
