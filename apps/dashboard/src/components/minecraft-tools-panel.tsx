'use client';

import * as React from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, RefreshCw, Save, Shield, SlidersHorizontal, UserMinus, Users } from 'lucide-react';
import { toast } from 'sonner';
import { getErrorMessage } from '@cloud-panel/shared';
import type { GameServer } from '@cloud-panel/types';
import { minecraftToolsApi } from '@/lib/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Field, Input, NativeSelect } from '@/components/ui/forms';

const COMMON_KEYS = [
  { key: 'motd', label: 'MOTD', type: 'text' },
  { key: 'max-players', label: 'Max players', type: 'number' },
  { key: 'gamemode', label: 'Gamemode', type: 'select', options: ['survival', 'creative', 'adventure', 'spectator'] },
  { key: 'difficulty', label: 'Difficulty', type: 'select', options: ['peaceful', 'easy', 'normal', 'hard'] },
  { key: 'view-distance', label: 'View distance', type: 'number' },
  { key: 'simulation-distance', label: 'Simulation distance', type: 'number' },
  { key: 'level-seed', label: 'World seed', type: 'text' },
  { key: 'pvp', label: 'PvP enabled', type: 'bool' },
  { key: 'online-mode', label: 'Online mode (Mojang auth)', type: 'bool' },
  { key: 'white-list', label: 'Whitelist enabled', type: 'bool' },
  { key: 'hardcore', label: 'Hardcore mode', type: 'bool' },
  { key: 'allow-flight', label: 'Allow flight', type: 'bool' },
] as const;

export function MinecraftToolsPanel({ server }: { server: GameServer }) {
  const queryClient = useQueryClient();
  const [propsState, setPropsState] = React.useState<Record<string, string>>({});
  const [manualPlayer, setManualPlayer] = React.useState('');
  const [manualAction, setManualAction] = React.useState<'kick' | 'ban' | 'pardon' | 'op' | 'deop' | 'whitelist_add' | 'whitelist_remove'>('whitelist_add');

  const propsQuery = useQuery({
    queryKey: ['mc-props', server.id],
    queryFn: () => minecraftToolsApi.properties(server.id),
  });

  const playersQuery = useQuery({
    queryKey: ['mc-players', server.id],
    queryFn: () => minecraftToolsApi.players(server.id),
    refetchInterval: server.status === 'running' ? 15_000 : false,
  });

  React.useEffect(() => {
    if (propsQuery.data?.properties) {
      setPropsState(propsQuery.data.properties);
    }
  }, [propsQuery.data]);

  const saveProps = useMutation({
    mutationFn: () => minecraftToolsApi.saveProperties(server.id, propsState),
    onSuccess: (res) => { toast.success(res.message); void queryClient.invalidateQueries({ queryKey: ['mc-props', server.id] }); },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const playerAction = useMutation({
    mutationFn: (payload: { action: 'kick' | 'ban' | 'pardon' | 'op' | 'deop' | 'whitelist_add' | 'whitelist_remove'; player: string }) =>
      minecraftToolsApi.playerAction(server.id, payload),
    onSuccess: (res) => {
      toast.success(res.message);
      setManualPlayer('');
      void queryClient.invalidateQueries({ queryKey: ['mc-players', server.id] });
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const players = playersQuery.data;

  return (
    <div className="space-y-5">
      {/* Players (RCON) */}
      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
          <div>
            <CardTitle className="flex items-center gap-2">
              <Users className="size-4 text-primary" /> Players (RCON)
              {players ? <Badge variant={players.online > 0 ? 'success' : 'neutral'}>{players.online} / {players.max} online</Badge> : null}
            </CardTitle>
            <CardDescription>Manage online players, operators, bans, and whitelist via RCON.</CardDescription>
          </div>
          <Button variant="secondary" size="sm" onClick={() => void playersQuery.refetch()}>
            <RefreshCw className={playersQuery.isFetching ? 'animate-spin' : ''} /> Refresh
          </Button>
        </CardHeader>
        <CardContent className="space-y-4">
          {players && players.players.length > 0 ? (
            <div className="divide-y divide-border rounded-xl border border-border">
              {players.players.map((p) => (
                <div key={p} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5">
                  <span className="font-mono text-sm font-medium text-foreground">{p}</span>
                  <div className="flex flex-wrap gap-1.5">
                    <Button size="xs" variant="secondary" onClick={() => playerAction.mutate({ action: 'op', player: p })}><Shield className="size-3" /> OP</Button>
                    <Button size="xs" variant="secondary" onClick={() => playerAction.mutate({ action: 'kick', player: p })}><UserMinus className="size-3" /> Kick</Button>
                    <Button size="xs" variant="ghost" className="text-danger hover:text-danger" onClick={() => playerAction.mutate({ action: 'ban', player: p })}><Ban className="size-3" /> Ban</Button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <p className="text-xs text-muted-foreground">{players?.raw || 'No players currently online.'}</p>
          )}

          <div className="flex flex-col gap-2 border-t border-border pt-4 sm:flex-row">
            <Input
              placeholder="Player username…"
              className="font-mono sm:max-w-xs"
              value={manualPlayer}
              onChange={(e) => setManualPlayer(e.target.value)}
            />
            <NativeSelect value={manualAction} onChange={(e) => setManualAction(e.target.value as typeof manualAction)} className="sm:max-w-[200px]">
              <option value="whitelist_add">Whitelist add</option>
              <option value="whitelist_remove">Whitelist remove</option>
              <option value="op">Grant OP</option>
              <option value="deop">Revoke OP</option>
              <option value="kick">Kick</option>
              <option value="ban">Ban</option>
              <option value="pardon">Unban (Pardon)</option>
            </NativeSelect>
            <Button
              size="sm"
              loading={playerAction.isPending}
              disabled={server.status !== 'running' || !manualPlayer.trim()}
              onClick={() => playerAction.mutate({ action: manualAction, player: manualPlayer.trim() })}
            >
              Execute
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* server.properties editor */}
      <Card>
        <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
          <div>
            <CardTitle className="flex items-center gap-2"><SlidersHorizontal className="size-4 text-primary" /> server.properties</CardTitle>
            <CardDescription>Visual editor for Minecraft configuration. Restart the server after saving.</CardDescription>
          </div>
          <Button size="sm" loading={saveProps.isPending} onClick={() => saveProps.mutate()}>
            <Save className="size-3.5" /> Save properties
          </Button>
        </CardHeader>
        <CardContent>
          {propsQuery.isLoading ? (
            <div className="h-32 animate-pulse rounded-xl bg-muted/60" />
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {COMMON_KEYS.map((item) => {
                const val = propsState[item.key] ?? '';
                if (item.type === 'bool') {
                  const checked = val === 'true';
                  return (
                    <label key={item.key} className="flex cursor-pointer items-center justify-between rounded-xl border border-border bg-surface/50 px-3.5 py-2.5 text-sm">
                      <span className="font-medium text-foreground">{item.label}</span>
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={(e) => setPropsState((prev) => ({ ...prev, [item.key]: e.target.checked ? 'true' : 'false' }))}
                        className="size-4 accent-[#7c5cff]"
                      />
                    </label>
                  );
                }
                if (item.type === 'select') {
                  return (
                    <Field key={item.key} label={item.label} htmlFor={`mc-${item.key}`}>
                      <NativeSelect
                        id={`mc-${item.key}`}
                        value={val || item.options[0]}
                        onChange={(e) => setPropsState((prev) => ({ ...prev, [item.key]: e.target.value }))}
                      >
                        {item.options.map((opt) => <option key={opt} value={opt}>{opt}</option>)}
                      </NativeSelect>
                    </Field>
                  );
                }
                return (
                  <Field key={item.key} label={item.label} htmlFor={`mc-${item.key}`}>
                    <Input
                      id={`mc-${item.key}`}
                      type={item.type === 'number' ? 'number' : 'text'}
                      value={val}
                      onChange={(e) => setPropsState((prev) => ({ ...prev, [item.key]: e.target.value }))}
                    />
                  </Field>
                );
              })}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
