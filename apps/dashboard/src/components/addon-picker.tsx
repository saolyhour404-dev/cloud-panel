'use client';

import * as React from 'react';
import { Check, Download, Film, Flame, Globe2, Image as ImageIcon, type LucideIcon } from 'lucide-react';
import type { Addon, RuntimeTemplate } from '@cloud-panel/types';
import { cn } from '@cloud-panel/shared';
import { Badge } from '@/components/ui/badge';

const ADDON_BASE_RUNTIMES = ['laravel', 'php', 'node', 'next', 'python', 'django', 'fastapi', 'flask', 'go'];

const BOT_RUNTIME_BASES: Record<string, string> = {
  telegram_bot_node: 'node',
  discord_bot_node: 'node',
  telegram_bot_python: 'python',
  discord_bot_python: 'python',
};

const ADDON_ICONS: Record<string, LucideIcon> = {
  ffmpeg: Film,
  aria2: Download,
  imagemagick: ImageIcon,
  chromium: Globe2,
  firefox: Flame,
};

const CATEGORY_TONES: Record<string, string> = {
  media: 'border-warning/25 bg-warning/10 text-warning',
  download: 'border-info/25 bg-info/10 text-info',
  browser: 'border-primary/25 bg-primary/10 text-primary',
};

/** Whether a project runtime/method combination can use Cloud Panel managed add-ons. */
export function addonsSupportedFor(
  runtime: string,
  method: string,
  template?: Pick<RuntimeTemplate, 'config'> | null,
  templates?: RuntimeTemplate[],
): boolean {
  if (['image', 'dockerfile', 'docker_compose'].includes(method)) return false;
  if (runtime === 'auto') return true;
  if (['static', 'react', 'vue', 'image', 'dockerfile', 'docker_compose'].includes(runtime)) return false;
  const templateConfigBase = template?.config && typeof template.config.base_runtime === 'string' ? template.config.base_runtime : null;
  const resolvedTemplate = template ?? templates?.find((t) => t.slug === runtime);
  const resolvedConfigBase = resolvedTemplate?.config && typeof resolvedTemplate.config.base_runtime === 'string' ? resolvedTemplate.config.base_runtime : null;
  const base = resolvedConfigBase || templateConfigBase || BOT_RUNTIME_BASES[runtime] || runtime;

  return ADDON_BASE_RUNTIMES.includes(base);
}

export function addonLabel(catalog: Addon[], id: string): string {
  return catalog.find((addon) => addon.id === id)?.name || id;
}

export function AddonPicker({
  addons,
  selected,
  onChange,
  disabled = false,
  loading = false,
}: {
  addons: Addon[];
  selected: string[];
  onChange: (next: string[]) => void;
  disabled?: boolean;
  loading?: boolean;
}) {
  const toggle = (id: string) => {
    if (disabled) return;
    const nextSelected = new Set(selected);
    if (nextSelected.has(id)) nextSelected.delete(id);
    else nextSelected.add(id);
    // Keep catalog order so selections are stable and match the API normalisation.
    onChange(addons.filter((addon) => nextSelected.has(addon.id)).map((addon) => addon.id));
  };

  if (loading) {
    return (
      <div className="grid gap-2.5 sm:grid-cols-2">
        {[...Array(4)].map((_, index) => (
          <div key={index} className="h-[132px] animate-pulse rounded-xl border border-border bg-surface/50" />
        ))}
      </div>
    );
  }

  if (addons.length === 0) {
    return (
      <p className="rounded-xl border border-dashed border-border px-4 py-5 text-center text-[13px] text-muted-foreground">
        The add-on catalog is unavailable right now. Refresh the page or check that the API is running.
      </p>
    );
  }

  return (
    <div className="grid gap-2.5 sm:grid-cols-2">
      {addons.map((addon) => {
        const active = selected.includes(addon.id);
        const Icon = ADDON_ICONS[addon.id] || Globe2;
        const tone = CATEGORY_TONES[addon.category] || 'border-border bg-surface-2 text-muted-foreground';
        return (
          <button
            key={addon.id}
            type="button"
            aria-pressed={active}
            disabled={disabled}
            onClick={() => toggle(addon.id)}
            className={cn(
              'group flex h-full flex-col rounded-xl border p-3.5 text-left transition-all',
              active
                ? 'border-primary/50 bg-primary/[0.06] ring-2 ring-primary/15'
                : 'border-border bg-surface/40 hover:border-border-strong hover:bg-surface/70',
              disabled ? 'cursor-not-allowed opacity-50' : 'cursor-pointer',
            )}
          >
            <div className="flex items-start gap-3">
              <span className={cn('flex size-9 shrink-0 items-center justify-center rounded-xl border', tone)}>
                <Icon className="size-4" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-[13px] font-medium leading-tight">{addon.name}</p>
                <p className="mt-1 text-[11px] text-muted-foreground">{addon.summary}</p>
              </div>
              <span
                className={cn(
                  'mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md border transition-colors',
                  active ? 'border-primary bg-primary text-primary-foreground' : 'border-border-strong bg-surface',
                )}
              >
                {active ? <Check className="size-3.5" /> : null}
              </span>
            </div>
            <p className="mt-2.5 text-[12px] leading-relaxed text-muted-foreground">{addon.description}</p>
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              {addon.env_variables.map((env) => (
                <Badge key={env} variant="secondary" className="px-1.5 py-0 font-mono text-[10px] font-normal">{env}</Badge>
              ))}
              {addon.recommended_memory_mb ? (
                <Badge variant="outline" className="px-1.5 py-0 text-[10px] font-normal">
                  ~{addon.recommended_memory_mb >= 1024 ? `${(addon.recommended_memory_mb / 1024).toFixed(addon.recommended_memory_mb % 1024 === 0 ? 0 : 1)} GB` : `${addon.recommended_memory_mb} MB`} RAM recommended
                </Badge>
              ) : null}
              <span className="ml-auto text-[10.5px] text-muted-foreground">~{addon.approx_size_mb} MB</span>
            </div>
          </button>
        );
      })}
    </div>
  );
}
