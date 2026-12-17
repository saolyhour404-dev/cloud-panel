'use client';

import * as React from 'react';
import { useMutation } from '@tanstack/react-query';
import { Play, Terminal, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { getErrorMessage } from '@cloud-panel/shared';
import type { DatabaseInstance, DatabaseQueryResult } from '@cloud-panel/types';
import { databaseQueryApi } from '@/lib/api';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { CopyButton } from '@/components/shared';

function sampleQueries(engine: string): Array<{ label: string; query: string }> {
  if (engine === 'postgresql') {
    return [
      { label: 'List tables', query: '\\dt' },
      { label: 'Version', query: 'SELECT version();' },
      { label: 'DB size', query: 'SELECT pg_size_pretty(pg_database_size(current_database())) AS size;' },
      { label: 'Active connections', query: 'SELECT pid, usename, state, left(query, 80) AS query FROM pg_stat_activity LIMIT 20;' },
    ];
  }
  if (engine === 'redis') {
    return [
      { label: 'Keyspace', query: 'INFO keyspace' },
      { label: 'Memory', query: 'INFO memory' },
      { label: 'List keys (50)', query: 'SCAN 0 COUNT 50' },
      { label: 'Ping', query: 'PING' },
    ];
  }
  return [
    { label: 'Show tables', query: 'SHOW TABLES;' },
    { label: 'Version', query: 'SELECT VERSION();' },
    { label: 'Process list', query: 'SHOW PROCESSLIST;' },
  ];
}

export function DatabaseQueryPanel({ database }: { database: DatabaseInstance }) {
  const presets = sampleQueries(database.engine);
  const [query, setQuery] = React.useState(presets[0]?.query ?? '');
  const [result, setResult] = React.useState<DatabaseQueryResult | null>(null);

  const run = useMutation({
    mutationFn: () => databaseQueryApi.execute(database.id, { query }),
    onSuccess: (res) => {
      setResult(res);
      if (res.exit_code !== 0) toast.error(`Query exited with code ${res.exit_code}`);
    },
    onError: (e) => toast.error(getErrorMessage(e)),
  });

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && query.trim() && database.status === 'running') {
      e.preventDefault();
      run.mutate();
    }
  };

  return (
    <Card className="overflow-hidden">
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2 space-y-0">
        <div>
          <CardTitle className="flex items-center gap-2">
            <Terminal className="size-4 text-primary" />
            {database.engine === 'redis' ? 'Redis Command Inspector' : 'SQL Query Console'}
          </CardTitle>
          <CardDescription>
            Execute {database.engine === 'redis' ? 'redis-cli commands' : 'SQL statements'} directly inside the running container. Press <kbd className="rounded border border-border px-1 font-mono text-[10px]">Ctrl+Enter</kbd> to run.
          </CardDescription>
        </div>
        <Button size="sm" loading={run.isPending} disabled={database.status !== 'running' || !query.trim()} onClick={() => run.mutate()}>
          <Play className="size-3.5" /> Run
        </Button>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap gap-1.5">
          {presets.map((p) => (
            <button
              key={p.label}
              type="button"
              onClick={() => setQuery(p.query)}
              className="rounded-lg border border-border bg-surface-2/70 px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
            >
              {p.label}
            </button>
          ))}
        </div>

        <textarea
          rows={5}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={onKeyDown}
          placeholder={database.engine === 'redis' ? 'INFO keyspace' : 'SELECT * FROM users LIMIT 20;'}
          className="w-full rounded-xl border border-border bg-[#07080d] p-3.5 font-mono text-[13px] text-slate-200 outline-none placeholder:text-slate-600 focus:border-primary/60"
        />

        {result ? (
          <div className="overflow-hidden rounded-xl border border-border bg-[#07080d]">
            <div className="flex items-center justify-between border-b border-white/10 px-3.5 py-2 text-xs text-slate-400">
              <div className="flex items-center gap-2">
                <Badge variant={result.exit_code === 0 ? 'success' : 'danger'}>
                  {result.exit_code === 0 ? 'OK' : `Exit ${result.exit_code}`}
                </Badge>
                <span className="font-mono">{result.duration_ms} ms</span>
              </div>
              <div className="flex items-center gap-1.5">
                <CopyButton value={result.output} label="Copy" size="sm" className="h-7 text-slate-400 hover:bg-white/10 hover:text-white" />
                <Button variant="ghost" size="icon-sm" className="h-7 text-slate-400 hover:bg-white/10 hover:text-white" onClick={() => setResult(null)}>
                  <Trash2 className="size-3.5" />
                </Button>
              </div>
            </div>
            <pre className="max-h-[420px] overflow-auto whitespace-pre p-4 font-mono text-[12.5px] leading-relaxed text-slate-200">
              {result.output || '(empty output)'}
            </pre>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
