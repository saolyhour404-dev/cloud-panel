'use client';

import * as React from 'react';
import { ArrowDown, Download, Search, X } from 'lucide-react';
import { cn } from '@cloud-panel/shared';

type LogLevelFilter = 'all' | 'error' | 'warn';

type AutoScrollLogBoxProps = {
  /** Watch value that triggers auto-scrolling whenever new log output arrives. */
  watchValue: string | number;
  /** Controlled auto-scroll toggle. Defaults to true when omitted. */
  autoScroll?: boolean;
  onAutoScrollChange?: (enabled: boolean) => void;
  /** When provided, enables built-in search, level filter (ALL/ERROR/WARN), and .txt download. */
  rawText?: string;
  /** Filename used when downloading logs (default: "logs.txt"). */
  downloadName?: string;
  className?: string;
  scrollClassName?: string;
  children?: React.ReactNode;
};

const ERROR_RE = /\b(error|err|fatal|exception|panic|traceback|failed|critical)\b/i;
const WARN_RE = /\b(warn|warning|deprecated)\b/i;

/**
 * Scrollable log container that stays pinned to the bottom as new log lines
 * stream in, pauses automatically when the user scrolls up to read earlier
 * lines, and provides a floating "Jump to bottom" button.
 *
 * When `rawText` is passed, renders a sleek search/filter/download toolbar and
 * highlights matching lines automatically.
 */
export function AutoScrollLogBox({
  watchValue,
  autoScroll,
  onAutoScrollChange,
  rawText,
  downloadName = 'logs.txt',
  className,
  scrollClassName,
  children,
}: AutoScrollLogBoxProps) {
  const [internalAutoScroll, setInternalAutoScroll] = React.useState(true);
  const [query, setQuery] = React.useState('');
  const [level, setLevel] = React.useState<LogLevelFilter>('all');
  const isFollowing = autoScroll ?? internalAutoScroll;
  const setFollowing = React.useCallback(
    (next: boolean) => {
      if (autoScroll === undefined) setInternalAutoScroll(next);
      onAutoScrollChange?.(next);
    },
    [autoScroll, onAutoScrollChange],
  );

  const scrollRef = React.useRef<HTMLDivElement | null>(null);
  const programmaticScrollRef = React.useRef(false);

  const scrollToBottom = React.useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = scrollRef.current;
    if (!el) return;
    programmaticScrollRef.current = true;
    el.scrollTo({ top: el.scrollHeight, behavior });
    window.requestAnimationFrame(() => {
      programmaticScrollRef.current = false;
    });
  }, []);

  React.useEffect(() => {
    if (!isFollowing) return;
    const raf = window.requestAnimationFrame(() => {
      scrollToBottom('auto');
    });
    return () => window.cancelAnimationFrame(raf);
  }, [watchValue, isFollowing, scrollToBottom]);

  const handleScroll = () => {
    if (programmaticScrollRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (distanceFromBottom > 48 && isFollowing) {
      setFollowing(false);
    } else if (distanceFromBottom <= 24 && !isFollowing) {
      setFollowing(true);
    }
  };

  const hasFilterToolbar = typeof rawText === 'string';
  const filteredLines = React.useMemo(() => {
    if (!hasFilterToolbar) return null;
    const lines = rawText.split(/\r?\n/);
    const q = query.trim().toLowerCase();
    return lines.filter((line) => {
      if (level === 'error' && !ERROR_RE.test(line)) return false;
      if (level === 'warn' && !WARN_RE.test(line) && !ERROR_RE.test(line)) return false;
      if (q && !line.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [hasFilterToolbar, rawText, query, level]);

  const isFiltering = hasFilterToolbar && (query.trim().length > 0 || level !== 'all');

  const handleDownload = () => {
    const content = isFiltering && filteredLines ? filteredLines.join('\n') : (rawText ?? '');
    const blob = new Blob([content], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = downloadName;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className={cn('relative flex min-h-0 flex-1 flex-col', className)}>
      {hasFilterToolbar ? (
        <div className="flex flex-wrap items-center gap-2 border-b border-white/10 bg-[#0c0e17] px-3 py-2 text-xs text-slate-300">
          <div className="relative flex min-w-[180px] flex-1 items-center">
            <Search className="pointer-events-none absolute left-2.5 size-3.5 text-slate-500" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter logs…"
              className="h-7 w-full rounded-md border border-white/10 bg-white/[0.04] pl-8 pr-7 text-xs text-slate-200 outline-none placeholder:text-slate-500 focus:border-primary/60"
            />
            {query ? (
              <button
                type="button"
                onClick={() => setQuery('')}
                className="absolute right-2 text-slate-500 hover:text-slate-200"
                aria-label="Clear filter"
              >
                <X className="size-3" />
              </button>
            ) : null}
          </div>
          <div className="inline-flex overflow-hidden rounded-md border border-white/10 bg-white/[0.03] p-0.5">
            {(['all', 'warn', 'error'] as const).map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => setLevel(lvl)}
                className={cn(
                  'rounded px-2 py-0.5 text-[11px] font-medium uppercase tracking-wide transition-colors',
                  level === lvl
                    ? lvl === 'error'
                      ? 'bg-red-500/20 text-red-300'
                      : lvl === 'warn'
                        ? 'bg-amber-500/20 text-amber-300'
                        : 'bg-primary/20 text-primary'
                    : 'text-slate-400 hover:text-slate-200',
                )}
              >
                {lvl}
              </button>
            ))}
          </div>
          {isFiltering && filteredLines ? (
            <span className="font-mono text-[11px] text-slate-400">{filteredLines.length} lines</span>
          ) : null}
          <button
            type="button"
            onClick={handleDownload}
            disabled={!rawText}
            className="inline-flex h-7 items-center gap-1 rounded-md border border-white/10 bg-white/[0.04] px-2 text-[11px] font-medium text-slate-300 transition-colors hover:border-white/20 hover:bg-white/[0.08] hover:text-white disabled:opacity-40"
            title="Download logs as .txt"
          >
            <Download className="size-3" />
            <span className="hidden sm:inline">Download</span>
          </button>
        </div>
      ) : null}
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className={cn('min-h-0 flex-1 overflow-y-auto', scrollClassName)}
      >
        {isFiltering && filteredLines ? (
          filteredLines.length > 0 ? (
            <pre className="whitespace-pre-wrap break-words">
              {filteredLines.map((line, i) => (
                <div
                  key={i}
                  className={cn(
                    ERROR_RE.test(line)
                      ? 'text-red-300'
                      : WARN_RE.test(line)
                        ? 'text-amber-300'
                        : 'text-slate-300',
                  )}
                >
                  {line || ' '}
                </div>
              ))}
            </pre>
          ) : (
            <p className="py-6 text-center text-xs text-slate-500">No log lines match the current filter.</p>
          )
        ) : (
          children
        )}
      </div>
      {!isFollowing ? (
        <button
          type="button"
          onClick={() => {
            setFollowing(true);
            scrollToBottom('smooth');
          }}
          className="absolute bottom-4 right-5 z-10 inline-flex items-center gap-1.5 rounded-full border border-white/15 bg-[#121420]/95 px-3 py-1.5 text-xs font-medium text-slate-200 shadow-lg backdrop-blur transition-colors hover:border-primary/60 hover:bg-primary/20 hover:text-white"
        >
          <ArrowDown className="size-3.5 text-primary" />
          Jump to bottom
        </button>
      ) : null}
    </div>
  );
}
