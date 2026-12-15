import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn, type StatusTone } from '@cloud-panel/shared';

const badgeVariants = cva(
  'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium leading-5 tracking-wide transition-colors whitespace-nowrap [&_svg]:size-3 [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'border-primary/25 bg-primary/10 text-primary',
        secondary: 'border-border bg-surface-2 text-muted-foreground',
        outline: 'border-border-strong bg-transparent text-foreground',
        success: 'border-success/25 bg-success/10 text-success',
        warning: 'border-warning/25 bg-warning/10 text-warning',
        danger: 'border-danger/25 bg-danger/10 text-danger',
        info: 'border-accent/25 bg-accent/10 text-accent',
        purple: 'border-[#a78bfa]/25 bg-[#a78bfa]/10 text-[#a78bfa]',
        neutral: 'border-border bg-muted/60 text-muted-foreground',
      },
    },
    defaultVariants: { variant: 'secondary' },
  },
);

export interface BadgeProps extends React.HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}

const toneToVariant: Record<StatusTone, NonNullable<BadgeProps['variant']>> = {
  success: 'success',
  warning: 'warning',
  danger: 'danger',
  info: 'info',
  neutral: 'neutral',
  purple: 'purple',
};

export function StatusDot({ tone = 'neutral', pulse = false, className }: { tone?: StatusTone; pulse?: boolean; className?: string }) {
  const colors: Record<StatusTone, string> = {
    success: 'bg-success shadow-[0_0_0_3px_color-mix(in_srgb,var(--success)_18%,transparent)]',
    warning: 'bg-warning shadow-[0_0_0_3px_color-mix(in_srgb,var(--warning)_18%,transparent)]',
    danger: 'bg-danger shadow-[0_0_0_3px_color-mix(in_srgb,var(--danger)_18%,transparent)]',
    info: 'bg-accent shadow-[0_0_0_3px_color-mix(in_srgb,var(--accent)_18%,transparent)]',
    neutral: 'bg-muted-foreground/50',
    purple: 'bg-[#a78bfa] shadow-[0_0_0_3px_color-mix(in_srgb,#a78bfa_18%,transparent)]',
  };
  return <span className={cn('inline-block size-1.5 shrink-0 rounded-full', colors[tone], pulse && 'animate-pulse', className)} />;
}

export function StatusBadge({ label, tone = 'neutral', pulse = false, className }: { label: string; tone?: StatusTone; pulse?: boolean; className?: string }) {
  return (
    <Badge variant={toneToVariant[tone] ?? 'secondary'} className={className}>
      <StatusDot tone={tone} pulse={pulse} />
      {label}
    </Badge>
  );
}
