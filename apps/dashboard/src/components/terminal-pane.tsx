'use client';

import * as React from 'react';
import {
  Check,
  ClipboardPaste,
  Copy,
  Eraser,
  Maximize2,
  Minimize2,
  Minus,
  PlugZap,
  Plus,
  RotateCw,
  Terminal as TerminalIcon,
} from 'lucide-react';
import type { Terminal as XTerm } from '@xterm/xterm';
import type { FitAddon as XFitAddon } from '@xterm/addon-fit';
import { toast } from 'sonner';
import { terminalApi } from '@/lib/api';
import { cn, getErrorMessage } from '@cloud-panel/shared';
import { Button } from '@/components/ui/button';

export type TerminalQuickCommand = {
  label: string;
  command: string;
};

type Props = {
  target: { project_id?: string; game_server_id?: string };
  mode?: 'shell' | 'console';
  className?: string;
  heightClass?: string;
  title?: string;
  hint?: string;
  quickCommands?: TerminalQuickCommand[];
};

type Status = 'idle' | 'connecting' | 'connected' | 'closed' | 'error';

async function writeClipboardText(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Fall back to execCommand for non-HTTPS contexts
  }
  try {
    const el = document.createElement('textarea');
    el.value = text;
    el.setAttribute('readonly', '');
    el.style.position = 'fixed';
    el.style.opacity = '0';
    el.style.pointerEvents = 'none';
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

export function TerminalPane({
  target,
  mode = 'shell',
  className,
  heightClass = 'h-[480px]',
  title,
  hint,
  quickCommands,
}: Props) {
  const containerRef = React.useRef<HTMLDivElement | null>(null);
  const termRef = React.useRef<XTerm | null>(null);
  const fitRef = React.useRef<XFitAddon | null>(null);
  const wsRef = React.useRef<WebSocket | null>(null);
  const [status, setStatus] = React.useState<Status>('idle');
  const [message, setMessage] = React.useState<string | null>(null);
  const [connectNonce, setConnectNonce] = React.useState(0);
  const [hasSelection, setHasSelection] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [fontSize, setFontSize] = React.useState(13);
  const [expanded, setExpanded] = React.useState(false);
  const targetKey = `${target.project_id || ''}:${target.game_server_id || ''}:${mode}`;

  const sendInput = React.useCallback((data: string) => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      toast.error('Terminal is not connected');
      return false;
    }
    ws.send(JSON.stringify({ type: 'input', data }));
    return true;
  }, []);

  const copySelection = React.useCallback(async (silent = false) => {
    const selection = termRef.current?.getSelection() ?? '';
    if (!selection) {
      if (!silent) toast.info('Select text in the terminal first to copy');
      return false;
    }
    const ok = await writeClipboardText(selection);
    if (ok) {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
      termRef.current?.focus();
    } else if (!silent) {
      toast.error('Clipboard copy was blocked by the browser');
    }
    return ok;
  }, []);

  const pasteFromClipboard = React.useCallback(async () => {
    try {
      if (typeof navigator === 'undefined' || !navigator.clipboard?.readText) {
        toast.info('Use Ctrl+V (or Cmd+V) directly inside the terminal to paste');
        termRef.current?.focus();
        return;
      }
      const text = await navigator.clipboard.readText();
      if (!text) return;
      const normalized = text.replace(/\r?\n/g, '\r');
      sendInput(normalized);
      termRef.current?.focus();
    } catch {
      toast.info('Clipboard read blocked — press Ctrl+V (or Cmd+V) directly in the terminal');
      termRef.current?.focus();
    }
  }, [sendInput]);

  const runQuickCommand = React.useCallback((command: string) => {
    if (sendInput(`${command}\r`)) {
      termRef.current?.focus();
    }
  }, [sendInput]);

  React.useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    term.options.fontSize = fontSize;
    try {
      fitRef.current?.fit();
    } catch {
      // ignore transient layout errors
    }
  }, [fontSize]);

  React.useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        fitRef.current?.fit();
      } catch {
        // ignore
      }
    }, 60);
    return () => window.clearTimeout(timer);
  }, [expanded]);

  React.useEffect(() => {
    let disposed = false;
    let resizeObserver: ResizeObserver | null = null;
    let dataDisposable: { dispose: () => void } | null = null;
    let selectionDisposable: { dispose: () => void } | null = null;

    const boot = async () => {
      if (!containerRef.current) return;
      setStatus('connecting');
      setMessage(null);

      const [{ Terminal }, { FitAddon }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
      ]);
      if (disposed || !containerRef.current) return;

      termRef.current?.dispose();
      const term = new Terminal({
        cursorBlink: true,
        cursorStyle: 'bar',
        cursorWidth: 2,
        fontSize,
        lineHeight: 1.35,
        letterSpacing: 0.2,
        fontFamily: 'var(--font-geist-mono), ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
        allowTransparency: true,
        scrollback: 5000,
        rightClickSelectsWord: false,
        theme: {
          background: '#0b0e14',
          foreground: '#e2e8f0',
          cursor: '#38bdf8',
          cursorAccent: '#0b0e14',
          selectionBackground: 'rgba(56, 189, 248, 0.28)',
          selectionForeground: '#f8fafc',
          black: '#1e2430',
          red: '#f87171',
          green: '#34d399',
          yellow: '#fbbf24',
          blue: '#60a5fa',
          magenta: '#c084fc',
          cyan: '#22d3ee',
          white: '#e2e8f0',
          brightBlack: '#64748b',
          brightRed: '#fca5a5',
          brightGreen: '#6ee7b7',
          brightYellow: '#fde68a',
          brightBlue: '#93c5fd',
          brightMagenta: '#d8b4fe',
          brightCyan: '#67e8f9',
          brightWhite: '#ffffff',
        },
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(containerRef.current);
      termRef.current = term;
      fitRef.current = fit;

      // Enable native copy/paste shortcuts inside xterm:
      // - Ctrl+C / Cmd+C copies when text is selected, otherwise sends SIGINT (^C)
      // - Ctrl+Shift+C always copies selection
      // - Ctrl+V / Cmd+V / Ctrl+Shift+V lets the browser's native paste flow run
      //   so pasting works over both HTTPS and HTTP without sending ^V to the PTY.
      term.attachCustomKeyEventHandler((event) => {
        if (event.type !== 'keydown') return true;
        const mod = event.ctrlKey || event.metaKey;
        const key = event.key.toLowerCase();

        if (mod && !event.altKey && key === 'c') {
          if (event.shiftKey || term.hasSelection()) {
            void copySelection(true);
            return false;
          }
          return true;
        }

        if (mod && !event.altKey && key === 'v') {
          if (event.shiftKey) {
            event.preventDefault();
            void pasteFromClipboard();
          }
          return false;
        }

        return true;
      });

      selectionDisposable = term.onSelectionChange(() => {
        setHasSelection(term.hasSelection());
      });

      try {
        fit.fit();
      } catch {
        // container may briefly have zero dimensions during tab mount
      }
      term.writeln('\x1b[36mCloud Panel\x1b[0m \x1b[90m— connecting to session…\x1b[0m');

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
          term.focus();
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
              setMessage('Session ended. Click Reconnect to open a new shell.');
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
      selectionDisposable?.dispose();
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

  const handleContextMenu = (event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (termRef.current?.hasSelection()) {
      void copySelection(true);
    } else {
      void pasteFromClipboard();
    }
  };

  const statusMeta =
    status === 'connected'
      ? { dot: 'bg-emerald-400', label: 'Connected', tone: 'text-emerald-300 bg-emerald-500/10 border-emerald-500/20' }
      : status === 'connecting'
        ? { dot: 'bg-amber-400 animate-pulse', label: 'Connecting', tone: 'text-amber-200 bg-amber-500/10 border-amber-500/20' }
        : status === 'error'
          ? { dot: 'bg-red-400', label: 'Error', tone: 'text-red-300 bg-red-500/10 border-red-500/20' }
          : { dot: 'bg-slate-500', label: 'Closed', tone: 'text-slate-300 bg-white/[0.05] border-white/10' };

  return (
    <div
      className={cn(
        'flex flex-col overflow-hidden rounded-xl border border-slate-800/90 bg-[#0b0e14] shadow-[0_18px_50px_-24px_rgba(0,0,0,0.75)]',
        expanded && 'fixed inset-4 z-50 h-auto',
        className,
      )}
    >
      {/* Clean header toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.07] bg-[#11151f] px-3.5 py-2">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-sky-500/10 text-sky-400">
            <TerminalIcon className="size-3.5" />
          </span>
          <span className="truncate text-[12.5px] font-medium text-slate-200">
            {title || (mode === 'console' ? 'Server console' : 'Container shell')}
          </span>
          <span className={cn('inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium', statusMeta.tone)}>
            <span className={cn('size-1.5 rounded-full', statusMeta.dot)} />
            {statusMeta.label}
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className={cn(
              'h-7 px-2 text-xs text-slate-300 hover:bg-white/[0.07] hover:text-white',
              hasSelection && 'bg-sky-500/15 text-sky-300 hover:bg-sky-500/25 hover:text-sky-200',
            )}
            onClick={() => void copySelection(false)}
            title="Copy selected text (Ctrl+C)"
          >
            {copied ? <Check className="size-3.5 text-emerald-400" /> : <Copy className="size-3.5" />}
            {copied ? 'Copied' : 'Copy'}
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-slate-300 hover:bg-white/[0.07] hover:text-white"
            onClick={() => void pasteFromClipboard()}
            disabled={status !== 'connected'}
            title="Paste from clipboard (Ctrl+V)"
          >
            <ClipboardPaste className="size-3.5" />
            Paste
          </Button>

          <span className="mx-1 hidden h-4 w-px bg-white/10 sm:inline-block" />

          <div className="hidden items-center rounded-md border border-white/[0.07] bg-white/[0.02] sm:flex">
            <button
              type="button"
              onClick={() => setFontSize((s) => Math.max(11, s - 1))}
              className="flex h-6 w-6 items-center justify-center text-slate-400 transition-colors hover:bg-white/[0.07] hover:text-white"
              title="Decrease font size"
              aria-label="Decrease font size"
            >
              <Minus className="size-3" />
            </button>
            <span className="px-1.5 font-mono text-[10.5px] text-slate-400">{fontSize}</span>
            <button
              type="button"
              onClick={() => setFontSize((s) => Math.min(18, s + 1))}
              className="flex h-6 w-6 items-center justify-center text-slate-400 transition-colors hover:bg-white/[0.07] hover:text-white"
              title="Increase font size"
              aria-label="Increase font size"
            >
              <Plus className="size-3" />
            </button>
          </div>

          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-slate-400 hover:bg-white/[0.07] hover:text-white"
            onClick={() => termRef.current?.clear()}
            title="Clear terminal"
          >
            <Eraser className="size-3.5" />
            <span className="hidden sm:inline">Clear</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-slate-400 hover:bg-white/[0.07] hover:text-white"
            onClick={reconnect}
            title="Reconnect session"
          >
            <RotateCw className="size-3.5" />
            <span className="hidden sm:inline">Reconnect</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-7 px-2 text-xs text-slate-400 hover:bg-white/[0.07] hover:text-white"
            onClick={() => setExpanded((v) => !v)}
            title={expanded ? 'Exit fullscreen' : 'Expand terminal'}
            aria-label={expanded ? 'Exit fullscreen' : 'Expand terminal'}
          >
            {expanded ? <Minimize2 className="size-3.5" /> : <Maximize2 className="size-3.5" />}
          </Button>
        </div>
      </div>

      {/* Quick command bar (e.g. Laravel artisan helpers) */}
      {mode === 'shell' && quickCommands && quickCommands.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-white/[0.06] bg-[#0e121a] px-3.5 py-2">
          <span className="mr-1 text-[11px] font-medium text-slate-500">Quick run:</span>
          {quickCommands.map((item) => (
            <button
              key={item.label}
              type="button"
              disabled={status !== 'connected'}
              onClick={() => runQuickCommand(item.command)}
              title={item.command}
              className="rounded-md border border-white/[0.08] bg-white/[0.03] px-2 py-0.5 font-mono text-[11px] text-slate-300 transition-colors hover:border-sky-500/40 hover:bg-sky-500/10 hover:text-sky-200 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}

      {/* Terminal viewport */}
      <div
        className={cn('relative w-full flex-1 bg-[#0b0e14] p-3', expanded ? 'min-h-0' : heightClass)}
        onContextMenu={handleContextMenu}
        onClick={() => termRef.current?.focus()}
      >
        <div ref={containerRef} className="h-full w-full" />
        {message ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 flex items-center justify-between gap-3 bg-gradient-to-t from-[#0b0e14] via-[#0b0e14]/90 to-transparent px-4 pb-3 pt-8 text-[11.5px] text-slate-400">
            <span className="flex items-center gap-1.5"><PlugZap className="size-3.5" /> {message}</span>
          </div>
        ) : null}
      </div>

      {/* Subtle footer with shortcut guide */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] bg-[#0e121a] px-3.5 py-1.5 text-[11px] text-slate-500">
        <span className="truncate">{hint || 'Interactive container terminal'}</span>
        <span className="shrink-0 font-mono text-[10.5px] text-slate-500">
          Ctrl+C copy · Ctrl+V paste · Right-click copy/paste
        </span>
      </div>
    </div>
  );
}
