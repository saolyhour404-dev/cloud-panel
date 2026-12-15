'use client';

import * as React from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { Loader2 } from 'lucide-react';
import { cn } from '@cloud-panel/shared';

const buttonVariants = cva(
  'inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-lg text-sm font-medium transition-all duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/60 focus-visible:ring-offset-2 focus-visible:ring-offset-background disabled:pointer-events-none disabled:opacity-50 active:scale-[0.98] [&_svg]:size-4 [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground shadow-[0_8px_24px_-10px_var(--primary)] hover:bg-primary-hover',
        secondary: 'bg-surface-2 text-foreground border border-border hover:border-border-strong hover:bg-muted',
        outline: 'border border-border bg-transparent text-foreground hover:bg-surface-2 hover:border-border-strong',
        ghost: 'text-muted-foreground hover:bg-surface-2 hover:text-foreground',
        destructive: 'bg-danger/90 text-white shadow-[0_8px_24px_-10px_var(--danger)] hover:bg-danger',
        'destructive-outline': 'border border-danger/35 text-danger bg-danger/5 hover:bg-danger/10',
        success: 'bg-success/90 text-[#04140b] hover:bg-success',
        link: 'text-primary underline-offset-4 hover:underline',
      },
      size: {
        xs: 'h-7 px-2.5 text-xs rounded-md [&_svg]:size-3.5',
        sm: 'h-8 px-3 text-xs rounded-lg [&_svg]:size-3.5',
        default: 'h-9 px-4',
        lg: 'h-11 px-5 text-[15px] rounded-xl',
        icon: 'h-9 w-9',
        'icon-sm': 'h-8 w-8 rounded-lg [&_svg]:size-3.5',
      },
    },
    defaultVariants: { variant: 'default', size: 'default' },
  },
);

export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  loading?: boolean;
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, loading = false, children, disabled, ...props }, ref) => {
    const classes = cn(buttonVariants({ variant, size, className }));
    if (asChild) {
      // Radix Slot requires exactly one child element; never inject a spinner beside it.
      return (
        <Slot className={classes} ref={ref} {...props}>
          {children}
        </Slot>
      );
    }
    return (
      <button className={classes} ref={ref} disabled={disabled || loading} {...props}>
        {loading ? <Loader2 className="animate-spin" /> : null}
        {children}
      </button>
    );
  },
);
Button.displayName = 'Button';

export { buttonVariants };
