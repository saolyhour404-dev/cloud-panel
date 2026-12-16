'use client';

import * as React from 'react';
import { Eraser, PlugZap, RotateCw, Wifi, WifiOff } from 'lucide-react';
import type { Terminal as XTerm } from '@xterm/xterm';
import type { FitAddon as XFitAddon } from '@xterm/addon-fit';
import { terminalApi } from '@/lib/api';
import { getErrorMessage } from '@cloud-panel/shared';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { cn } from '@cloud-panel/shared';

type Props = {
  target: { project_id?: string; game_server_id?: string };
  mode?: 'shell' | 'console';
  className?: string;
  heightClass?: string;
  title?: string;
  hint?: string;
};

type Status = 'idle' | 'connecting' | 'connected' | 'closed' | 'error';

export function TerminalPane({ target, mode = 'shell', className, heightClass = 'h-[460px]', title, hint }: Props) {
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const termRef = React.useRef<XTerm | null>(null);
  const fitRef = React.useRef<XFitAddon | null>(null);
  const wsRef = React.useRef<WebSocket | null>(null);
  const [status, setStatus] = React.useState<Status>('idle');
  const [message, setMessage] = React.useState<string | null>(null);
  const [connectNonce, setConnectNonce] = React.useState(0);
  const targetKey = `${target.project_id || ''}:${target.game_server_id || ''}:${mode}`;

  React.useEffect(() => {
    let disposed = false;
    let resizeObserver: ResizeObserver | null = null;
    let dataDisposable: { dispose: () => void } | null = null;

    const boot = async () => {
      if (!containerRef.current) return;
      setStatus('connecting');
      setMessage(null);

      const [{ Terminal }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]);
      if (disposed || !containerRef.current) return;

      termRef.current?.dispose();
      const term = new Terminal({
        cursorBlink: true,
        cursorStyle: 'bar',
        fontSize: 13,
        lineHeight: 1.25,
        fontFamily: 'var(--font-geist-mono), ui-monospace, Menlo, monospace',
        allowTransparency: true,
        scrollback: 4000,
        theme: {
          background: '#07080d',
          foreground: '#e6e9f2',
          cursor: '#a78bfa',
          cursorAccent: '#07080d',
          selectionBackground: 'rgba(124, 92, 255, 0.35)',
          black: '#1c2030', red: '#f87171', green: '#34d399', yellow: '#fbbf24', blue: '#60a5fa', magenta: '#c084fc', cyan: '#22d3ee', white: '#e6e9f2',
          brightBlack: '#6b7280', brightRed: '#fca5a5', brightGreen: '#6ee7b7', brightYellow: '#fde68a', brightBlue: '#93c5fd', brightMagenta: '#d8b4fe', brightCyan: '#67e8f9', brightWhite: '#ffffff',
        },
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(containerRef.current);
      termRef.current = term;
      fitRef.current = fit;
      try {
        fit.fit();
      } catch {
        // container may briefly have zero dimensions during tab mount
      }
      term.writeln('\x1b[38;5;141mCloud Panel terminal\x1b[0m \x1b[90m— requesting a secure single-use session…\x1b[0m');

      try {
        const ticket = await terminalApi.issue({ ...target, mode });
        if (disposed) return;
        let url = ticket.websocket_url;
        if (typeof window !== 'undefined' && url.startsWith('/')) {
          url = `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}${url}`;
        } else if (typeof window !== 'undefined' && window.location.protocol === 'https:' && url.startsWith('ws://')) {
          url = url.replace(/^ws:\/\//, 'wss://');
        }
        url += `${url.includes('?') ? '&' : '?'}ticket=${encodeURIComponent(ticket.ticket)}`;
        const ws = new WebSocket(url);
        wsRef.current = ws;

        ws.onopen = () => {
          if (disposed) return;
          setStatus('connected');
          ws.send(JSON.stringify({ type: 'resize', cols: term.cols, rows: term.rows }));
        };
        ws.onmessage = (event) => {
          try {
            const payload = JSON.parse(String(event.data)) as { type: string; data?: string; message?: string; code?: string };
            if (payload.type === 'output' && payload.data !== undefined) {
              term.write(payload.data);
            } else if (payload.type === 'ready') {
              setStatus('connected');
            } else if (payload.type === 'exit') {
              term.writeln(`\r\n\x1b[90mProcess exited with code ${payload.code ?? 0}.\x1b[0m`);
              setStatus('closed');
              setMessage('Session ended. Reconnect to open a new shell.');
            } else if (payload.type === 'error') {
              term.writeln(`\r\n\x1b[31m${payload.message || payload.code || 'Terminal error'}\x1b[0m`);
              setStatus('error');
              setMessage(payload.message || 'Terminal error');
            }
          } catch {
            term.write(String(event.data));
          }
        };
        ws.onerror = () => {
          if (disposed) return;
          setStatus('error');
          setMessage('WebSocket connection failed. Check that the WS gateway is running and WS_PUBLIC_URL is reachable.');
        };
        ws.onclose = () => {
          if (disposed) return;
          setStatus((current) => (current === 'error' ? current : 'closed'));
        };

        dataDisposable = term.onData((data) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'input', data }));
        });
        term.onResize(({ cols, rows }) => {
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'resize', cols, rows }));
        });
      } catch (error) {
        if (disposed) return;
        setStatus('error');
        const msg = getErrorMessage(error);
        setMessage(msg);
        term.writeln(`\r\n\x1b[31m${msg}\x1b[0m`);
      }

      if (containerRef.current) {
        resizeObserver = new ResizeObserver(() => {
          try {
            fitRef.current?.fit();
          } catch {
            // ignore transient layout errors
          }
        });
        resizeObserver.observe(containerRef.current);
      }
    };

    void boot();

    return () => {
      disposed = true;
      resizeObserver?.disconnect();
      dataDisposable?.dispose();
      try {
        wsRef.current?.close();
      } catch {
        // ignore
      }
      wsRef.current = null;
      termRef.current?.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [targetKey, connectNonce]);

  const reconnect = () => {
    try {
      wsRef.current?.close();
    } catch {
      // ignore
    }
    setConnectNonce((n) => n + 1);
  };

  return (
    <div className={cn('overflow-hidden rounded-2xl border border-border bg-[#07080d] shadow-[0_24px_60px_-30px_rgba(0,0,0,0.8)]', className)}>
      <div className="flex items-center justify-between gap-3 border-b border-white/[0.07] bg-white/[0.025] px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2.5">
          <div className="flex items-center gap-1.5">
            <span className="size-2.5 rounded-full bg-[#ff5f57]/80" /><span className="size-2.5 rounded-full bg-[#febc2e]/80" /><span className="size-2.5 rounded-full bg-[#28c840]/80" />
          </div>
          <span className="truncate text-xs font-medium text-slate-300">{title || (mode === 'console' ? 'Server console' : 'Container shell')}</span>
          {status === 'connected' ? <Badge variant="success" className="hidden border-emerald-400/20 bg-emerald-400/10 text-emerald-300 sm:inline-flex"><Wifi /> Live</Badge> : status === 'connecting' ? <Badge variant="info" className="hidden sm:inline-flex">Connecting…</Badge> : status === 'error' ? <Badge variant="danger" className="hidden border-red-400/20 bg-red-400/10 text-red-300 sm:inline-flex"><WifiOff /> Disconnected</Badge> : null}
        </div>
        <div className="flex items-center gap-1">
          <Button type="button" variant="ghost" size="sm" className="h-7 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100" onClick={() => termRef.current?.clear()}><Eraser /> Clear</Button>
          <Button type="button" variant="ghost" size="sm" className="h-7 text-slate-400 hover:bg-white/[0.06] hover:text-slate-100" onClick={reconnect}><RotateCw /> Reconnect</Button>
        </div>
      </div>
      <div className={cn('relative w-full bg-[#07080d]', heightClass)}>
        <div ref={containerRef} className="absolute inset-0" />
        {message ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between gap-3 bg-gradient-to-t from-black/80 to-transparent px-4 pb-3 pt-8 text-[11.5px] text-slate-400">
            <span className="flex items-center gap-1.5"><PlugZap className="size-3.5" /> {message}</span>
          </div>
        ) : null}
      </div>
      {hint ? <div className="border-t border-white/[0.06] px-4 py-2 text-[11.5px] text-slate-500">{hint}</div> : null}
    </div>
  );
}
