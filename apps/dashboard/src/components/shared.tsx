'use client';

import * as React from 'react';
import Link from 'next/link';
import { AlertTriangle, Check, Copy, Inbox, RefreshCw, Sparkles, type LucideIcon } from 'lucide-react';
import {
  siDjango, siDocker, siFastapi, siFlask, siGo, siHtml5, siLaravel, siNextdotjs, siNodedotjs, siPhp, siPython, siReact,
  type SimpleIcon,
} from 'simple-icons';
import { cn, getErrorMessage, type StatusTone } from '@cloud-panel/shared';
import { Button, type ButtonProps } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/overlays';
import { Skeleton } from '@/components/ui/overlays';
import { Input } from '@/components/ui/forms';
import { toast } from 'sonner';

export function PageHeader({ title, description, actions, eyebrow }: { title: React.ReactNode; description?: React.ReactNode; actions?: React.ReactNode; eyebrow?: React.ReactNode }) {
  return (
    <div className="mb-6 flex flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
      <div className="min-w-0">
        {eyebrow ? <div className="mb-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-primary">{eyebrow}</div> : null}
        <h1 className="text-2xl font-semibold tracking-tight text-foreground sm:text-[28px]">{title}</h1>
        {description ? <p className="mt-1.5 max-w-2xl text-sm leading-relaxed text-muted-foreground">{description}</p> : null}
      </div>
      {actions ? <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

export function EmptyState({ icon: Icon = Inbox, title, description, action, className }: { icon?: LucideIcon; title: string; description?: React.ReactNode; action?: React.ReactNode; className?: string }) {
  return (
    <div className={cn('relative flex flex-col items-center justify-center overflow-hidden rounded-2xl border border-dashed border-border-strong bg-surface/40 px-6 py-14 text-center', className)}>
      <div className="pointer-events-none absolute inset-0 bg-dots opacity-40" />
      <div className="relative mb-4 flex size-14 items-center justify-center rounded-2xl border border-border bg-card text-primary shadow-[0_16px_40px_-16px_var(--primary)]">
        <Icon className="size-6" />
      </div>
      <h3 className="relative text-base font-semibold text-foreground">{title}</h3>
      {description ? <p className="relative mt-2 max-w-md text-sm leading-relaxed text-muted-foreground">{description}</p> : null}
      {action ? <div className="relative mt-5 flex flex-wrap justify-center gap-2">{action}</div> : null}
    </div>
  );
}

export function ErrorState({ error, onRetry, className }: { error: unknown; onRetry?: () => void; className?: string }) {
  return (
    <div className={cn('flex flex-col items-center justify-center rounded-2xl border border-danger/25 bg-danger/[0.04] px-6 py-10 text-center', className)}>
      <div className="mb-3 flex size-11 items-center justify-center rounded-xl bg-danger/10 text-danger">
        <AlertTriangle className="size-5" />
      </div>
      <p className="text-sm font-medium text-foreground">Something did not load correctly</p>
      <p className="mt-1 max-w-lg text-[13px] leading-relaxed text-muted-foreground">{getErrorMessage(error)}</p>
      {onRetry ? (
        <Button variant="secondary" size="sm" className="mt-4" onClick={onRetry}>
          <RefreshCw /> Try again
        </Button>
      ) : null}
    </div>
  );
}

export function TableSkeleton({ rows = 5, cols = 5 }: { rows?: number; cols?: number }) {
  return (
    <div className="space-y-2 p-4">
      {Array.from({ length: rows }).map((_, r) => (
        <div key={r} className="grid gap-4" style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}>
          {Array.from({ length: cols }).map((__, c) => (
            <Skeleton key={c} className={cn('h-5', c === 0 ? 'w-3/4' : 'w-1/2')} />
          ))}
        </div>
      ))}
    </div>
  );
}

export function CardsSkeleton({ count = 6 }: { count?: number }) {
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="rounded-2xl border border-border bg-card p-5">
          <div className="flex items-center gap-3">
            <Skeleton className="size-10 rounded-xl" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-4 w-1/2" />
              <Skeleton className="h-3 w-1/3" />
            </div>
          </div>
          <Skeleton className="mt-5 h-3 w-full" />
          <Skeleton className="mt-2 h-3 w-2/3" />
        </div>
      ))}
    </div>
  );
}

export function CopyButton({ value, label = 'Copy', size = 'icon-sm', variant = 'ghost', className }: { value: string; label?: string; size?: ButtonProps['size']; variant?: ButtonProps['variant']; className?: string }) {
  const [copied, setCopied] = React.useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      toast.success('Copied to clipboard');
      setTimeout(() => setCopied(false), 1600);
    } catch {
      toast.error('Clipboard access was denied by the browser');
    }
  };
  return (
    <Button type="button" size={size} variant={variant} className={cn('shrink-0', className)} onClick={copy} aria-label={label}>
      {copied ? <Check className="text-success" /> : <Copy />}
      {size !== 'icon' && size !== 'icon-sm' ? <span>{copied ? 'Copied' : label}</span> : null}
    </Button>
  );
}

export function StatCard({ label, value, hint, icon: Icon, tone = 'purple', href, className }: { label: string; value: React.ReactNode; hint?: React.ReactNode; icon: LucideIcon; tone?: StatusTone; href?: string; className?: string }) {
  const tones: Record<StatusTone, string> = {
    success: 'from-success/20 to-success/5 text-success border-success/20',
    warning: 'from-warning/20 to-warning/5 text-warning border-warning/20',
    danger: 'from-danger/20 to-danger/5 text-danger border-danger/20',
    info: 'from-accent/20 to-accent/5 text-accent border-accent/20',
    neutral: 'from-muted to-muted/30 text-muted-foreground border-border',
    purple: 'from-primary/25 to-primary/5 text-primary border-primary/20',
  };
  const inner = (
    <>
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[12.5px] font-medium text-muted-foreground">{label}</p>
          <p className="mt-1.5 truncate text-[26px] font-semibold leading-none tracking-tight text-foreground">{value}</p>
        </div>
        <span className={cn('flex size-10 shrink-0 items-center justify-center rounded-xl border bg-gradient-to-br', tones[tone])}>
          <Icon className="size-[18px]" />
        </span>
      </div>
      {hint ? <div className="mt-3 text-xs text-muted-foreground">{hint}</div> : null}
    </>
  );
  const cls = cn('card-hover block rounded-2xl border border-border bg-card p-5', href && 'cursor-pointer', className);
  return href ? <Link href={href} className={cls}>{inner}</Link> : <div className={cls}>{inner}</div>;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = 'Confirm',
  onConfirm,
  loading = false,
  destructive = true,
  children,
  confirmDisabled = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: React.ReactNode;
  confirmLabel?: string;
  onConfirm: () => unknown;
  loading?: boolean;
  destructive?: boolean;
  children?: React.ReactNode;
  confirmDisabled?: boolean;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description ? <DialogDescription>{description}</DialogDescription> : null}
        </DialogHeader>
        {children ? <DialogBody className="py-4">{children}</DialogBody> : null}
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={loading}>Cancel</Button>
          <Button variant={destructive ? 'destructive' : 'default'} loading={loading} disabled={confirmDisabled} onClick={() => void onConfirm()}>{confirmLabel}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function NameConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  expectedName,
  confirmLabel,
  onConfirm,
  loading,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: React.ReactNode;
  expectedName: string;
  confirmLabel: string;
  onConfirm: () => unknown;
  loading?: boolean;
  children?: React.ReactNode;
}) {
  const [value, setValue] = React.useState('');
  React.useEffect(() => {
    if (open) setValue('');
  }, [open]);
  return (
    <ConfirmDialog open={open} onOpenChange={onOpenChange} title={title} description={description} confirmLabel={confirmLabel} onConfirm={onConfirm} loading={loading} confirmDisabled={value !== expectedName}>
      <div className="space-y-3">
        {children}
        <p className="text-[13px] text-muted-foreground">
          Type <span className="font-mono font-semibold text-foreground">{expectedName}</span> to confirm.
        </p>
        <Input value={value} onChange={(e) => setValue(e.target.value)} placeholder={expectedName} autoComplete="off" />
      </div>
    </ConfirmDialog>
  );
}

const RUNTIME_BRAND: Record<string, { icon: SimpleIcon; color: string }> = {
  laravel: { icon: siLaravel, color: '#FF2D20' },
  php: { icon: siPhp, color: '#8C93D6' },
  node: { icon: siNodedotjs, color: '#5FA04E' },
  next: { icon: siNextdotjs, color: 'var(--foreground)' },
  react: { icon: siReact, color: '#61DAFB' },
  python: { icon: siPython, color: '#4B8BBE' },
  django: { icon: siDjango, color: '#44B78B' },
  fastapi: { icon: siFastapi, color: '#12B8A6' },
  flask: { icon: siFlask, color: '#3BABC3' },
  go: { icon: siGo, color: '#00ADD8' },
  static: { icon: siHtml5, color: '#E34F26' },
  nginx: { icon: siDocker, color: '#009639' },
  dockerfile: { icon: siDocker, color: '#6172FF' },
  docker_compose: { icon: siDocker, color: '#6172FF' },
  image: { icon: siDocker, color: '#6172FF' },
};

/** Runtime mark with the official brand logo, tinted tile and accessible label. */
export function RuntimeMark({ runtime, className }: { runtime: string; className?: string }) {
  const brand = RUNTIME_BRAND[runtime];
  if (brand) {
    const color = brand.color;
    return (
      <span
        role="img"
        aria-label={`${brand.icon.title} runtime`}
        title={brand.icon.title}
        className={cn('flex size-10 shrink-0 items-center justify-center rounded-xl border', className)}
        style={{
          color,
          borderColor: `color-mix(in srgb, ${color} 32%, var(--border))`,
          background: `linear-gradient(140deg, color-mix(in srgb, ${color} 22%, var(--card)), color-mix(in srgb, ${color} 6%, var(--card)))`,
          boxShadow: `inset 0 1px 0 0 color-mix(in srgb, #ffffff 10%, transparent), 0 8px 20px -14px ${color}`,
        }}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" className="size-[56%] shrink-0" fill="currentColor">
          <path d={brand.icon.path} />
        </svg>
      </span>
    );
  }
  if (runtime === 'auto') {
    return (
      <span
        role="img"
        aria-label="Auto-detect runtime"
        title="Auto-detect runtime"
        className={cn('flex size-10 shrink-0 items-center justify-center rounded-xl border border-primary/25 bg-gradient-to-br from-primary/20 to-primary/5 text-primary', className)}
      >
        <Sparkles className="size-[52%]" />
      </span>
    );
  }
  const label = runtime.replace(/[^a-z0-9]/gi, '').slice(0, 2).toUpperCase() || 'RT';
  return (
    <span
      role="img"
      aria-label={`${runtime} runtime`}
      title={runtime}
      className={cn('flex size-10 shrink-0 items-center justify-center rounded-xl border border-border-strong bg-gradient-to-br from-surface-2 to-muted text-[11px] font-bold tracking-tight text-muted-foreground', className)}
    >
      {label}
    </span>
  );
}

export function CodeBlock({ children, className }: { children: React.ReactNode; className?: string }) {
  return <pre className={cn('overflow-x-auto rounded-xl border border-border bg-[#07080d] p-4 font-mono text-[12.5px] leading-relaxed text-slate-200', className)}>{children}</pre>;
}

export function KeyValue({ label, children, className }: { label: React.ReactNode; children: React.ReactNode; className?: string }) {
  return (
    <div className={cn('flex flex-col gap-1 py-2.5', className)}>
      <dt className="text-[11.5px] font-medium uppercase tracking-wide text-muted-foreground">{label}</dt>
      <dd className="break-words text-[13.5px] text-foreground">{children}</dd>
    </div>
  );
}
