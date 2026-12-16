'use client';

import * as React from 'react';
import { ArrowDown } from 'lucide-react';
import { cn } from '@cloud-panel/shared';

type AutoScrollLogBoxProps = {
  /** Watch value that triggers auto-scrolling whenever new log output arrives. */
  watchValue: string | number;
  /** Controlled auto-scroll toggle. Defaults to true when omitted. */
  autoScroll?: boolean;
  onAutoScrollChange?: (enabled: boolean) => void;
  className?: string;
  scrollClassName?: string;
  children: React.ReactNode;
};

/**
 * Scrollable log container that stays pinned to the bottom as new log lines
 * stream in, pauses automatically when the user scrolls up to read earlier
 * lines, and provides a floating "Jump to bottom" button.
 */
export function AutoScrollLogBox({
  watchValue,
  autoScroll,
  onAutoScrollChange,
  className,
  scrollClassName,
  children,
}: AutoScrollLogBoxProps) {
  const [internalAutoScroll, setInternalAutoScroll] = React.useState(true);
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

  return (
    <div className={cn('relative flex min-h-0 flex-1 flex-col', className)}>
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        className={cn('min-h-0 flex-1 overflow-y-auto', scrollClassName)}
      >
        {children}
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
