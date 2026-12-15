'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { ArrowRight, CheckCircle2, Cloud, Database, Gamepad2, LockKeyhole, Mail, Moon, Server, ShieldCheck, Sun } from 'lucide-react';
import { ApiError, authApi } from '@/lib/api';
import { useAuth, useTheme } from '@/components/providers';
import { Button } from '@/components/ui/button';
import { Field, Input, PasswordInput } from '@/components/ui/forms';
import { cn } from '@cloud-panel/shared';

const loginSchema = z.object({
  email: z.string().email('Enter a valid email address'),
  password: z.string().min(1, 'Password is required'),
  remember: z.boolean().optional(),
});
type LoginValues = z.infer<typeof loginSchema>;

const codeSchema = z.object({ code: z.string().min(6, 'Enter the 6-digit code or a recovery code') });
type CodeValues = z.infer<typeof codeSchema>;

export default function LoginPage() {
  const router = useRouter();
  const { user, loading, login, verifyTwoFactor } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const [challenge, setChallenge] = React.useState<string | null>(null);
  const [challengeEmail, setChallengeEmail] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!loading && user) router.replace('/');
  }, [loading, user, router]);

  const loginForm = useForm<LoginValues>({ resolver: zodResolver(loginSchema), defaultValues: { email: '', password: '', remember: true } });
  const codeForm = useForm<CodeValues>({ resolver: zodResolver(codeSchema), defaultValues: { code: '' } });

  const onLogin = async (values: LoginValues) => {
    setSubmitting(true);
    setFormError(null);
    try {
      const result = await login(values);
      if (result.two_factor_required && result.challenge) {
        setChallenge(result.challenge);
        setChallengeEmail(values.email);
        toast.info('Two-factor authentication required');
      } else {
        toast.success('Welcome back');
        router.replace('/');
      }
    } catch (error) {
      setFormError(error instanceof ApiError ? error.message : 'Unable to sign in right now. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const onVerify = async (values: CodeValues) => {
    if (!challenge) return;
    setSubmitting(true);
    setFormError(null);
    try {
      await verifyTwoFactor({ challenge, code: values.code.trim() });
      toast.success('Identity verified');
      router.replace('/');
    } catch (error) {
      setFormError(error instanceof ApiError ? error.message : 'Verification failed. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const features = [
    { icon: Server, title: 'Deploy anything', text: 'Laravel, Node, Python, Go, static sites and Docker images with isolated builds.' },
    { icon: Gamepad2, title: 'Game servers on demand', text: 'Minecraft, Bedrock, SA-MP, FiveM and Terraria with consoles, files and SFTP.' },
    { icon: Database, title: 'Databases in one click', text: 'PostgreSQL, MySQL, MariaDB and Redis on private networking with backups.' },
    { icon: ShieldCheck, title: 'Private by design', text: 'Single-operator access, scoped Cloudflare tokens, encrypted secrets and full audit logs.' },
  ];

  return (
    <div className="relative flex min-h-screen bg-background">
      <div className="pointer-events-none absolute inset-0 overflow-hidden">
        <div className="absolute -left-32 -top-32 size-[560px] rounded-full bg-primary/20 blur-[140px]" />
        <div className="absolute bottom-0 right-0 size-[460px] rounded-full bg-accent/10 blur-[140px]" />
      </div>

      {/* Brand panel */}
      <div className="relative hidden w-[52%] flex-col justify-between overflow-hidden border-r border-border bg-[#07080d] p-12 text-white lg:flex xl:p-16">
        <div className="absolute inset-0 bg-grid opacity-[0.35]" />
        <div className="absolute inset-0 bg-gradient-to-br from-primary/20 via-transparent to-accent/10" />
        <div className="relative flex items-center gap-3">
          <span className="flex size-10 items-center justify-center rounded-xl bg-gradient-to-br from-[#8b6cff] via-[#6d4aff] to-[#22d3ee] shadow-[0_14px_40px_-10px_rgba(109,74,255,0.9)]">
            <Cloud className="size-5" strokeWidth={2.4} />
          </span>
          <div>
            <p className="text-[15px] font-semibold tracking-tight">Cloud Panel</p>
            <p className="text-[10.5px] font-medium uppercase tracking-[0.18em] text-white/45">Personal cloud infrastructure</p>
          </div>
        </div>

        <div className="relative max-w-xl">
          <span className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-3 py-1.5 text-xs font-medium text-white/70 backdrop-blur">
            <span className="size-1.5 animate-pulse rounded-full bg-emerald-400" /> Private operator console
          </span>
          <h1 className="mt-6 text-[42px] font-semibold leading-[1.08] tracking-[-0.03em] xl:text-[52px]">
            Your entire cloud,
            <br />
            <span className="text-gradient">under one roof.</span>
          </h1>
          <p className="mt-5 max-w-md text-[15px] leading-relaxed text-white/55">
            One private dashboard for every project, game server, database and VPS node you run. No tenants, no billing, no noise — just infrastructure you own.
          </p>

          <div className="mt-10 grid gap-4 sm:grid-cols-2">
            {features.map((feature) => (
              <div key={feature.title} className="rounded-2xl border border-white/[0.07] bg-white/[0.03] p-4 backdrop-blur-sm transition-colors hover:border-white/15 hover:bg-white/[0.05]">
                <feature.icon className="size-5 text-[#a78bfa]" />
                <p className="mt-3 text-sm font-medium text-white">{feature.title}</p>
                <p className="mt-1 text-xs leading-relaxed text-white/45">{feature.text}</p>
              </div>
            ))}
          </div>
        </div>

        <div className="relative flex items-center gap-6 text-xs text-white/35">
          <span className="flex items-center gap-2"><CheckCircle2 className="size-3.5 text-emerald-400/80" /> Self-hosted control plane</span>
          <span className="flex items-center gap-2"><CheckCircle2 className="size-3.5 text-emerald-400/80" /> Encrypted secrets</span>
          <span className="flex items-center gap-2"><CheckCircle2 className="size-3.5 text-emerald-400/80" /> Audit logged</span>
        </div>
      </div>

      {/* Form panel */}
      <div className="relative flex flex-1 flex-col">
        <div className="flex items-center justify-between p-5 sm:p-7">
          <div className="flex items-center gap-2.5 lg:hidden">
            <span className="flex size-8 items-center justify-center rounded-lg bg-gradient-to-br from-[#8b6cff] to-[#22d3ee] text-white">
              <Cloud className="size-4" />
            </span>
            <span className="text-sm font-semibold">Cloud Panel</span>
          </div>
          <div className="hidden lg:block" />
          <button onClick={toggleTheme} className="flex size-9 items-center justify-center rounded-lg border border-border bg-surface text-muted-foreground transition-colors hover:text-foreground" aria-label="Toggle theme">
            {theme === 'dark' ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </button>
        </div>

        <div className="flex flex-1 items-center justify-center px-5 pb-10 sm:px-8">
          <div className="w-full max-w-[420px] animate-fade-up">
            <div className="mb-8">
              <div className="mb-4 flex size-12 items-center justify-center rounded-2xl border border-primary/25 bg-primary/10 text-primary">
                {challenge ? <ShieldCheck className="size-6" /> : <LockKeyhole className="size-6" />}
              </div>
              <h2 className="text-[26px] font-semibold tracking-tight">{challenge ? 'Two-factor verification' : 'Sign in to your cloud'}</h2>
              <p className="mt-2 text-sm leading-relaxed text-muted-foreground">
                {challenge ? (
                  <>Enter the 6-digit code from your authenticator app for <span className="font-medium text-foreground">{challengeEmail}</span>, or use a recovery code.</>
                ) : (
                  'This panel is private. Only the administrator account can sign in — there is no public registration.'
                )}
              </p>
            </div>

            {formError ? (
              <div className="mb-5 flex items-start gap-2.5 rounded-xl border border-danger/25 bg-danger/[0.06] px-4 py-3 text-[13px] leading-relaxed text-danger">
                <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-danger" />
                <span>{formError}</span>
              </div>
            ) : null}

            {challenge ? (
              <form onSubmit={codeForm.handleSubmit(onVerify)} className="space-y-5">
                <Field label="Authentication code" htmlFor="code" error={codeForm.formState.errors.code?.message}>
                  <Input
                    id="code"
                    autoFocus
                    inputMode="text"
                    autoComplete="one-time-code"
                    placeholder="000000 or recovery code"
                    className="h-11 text-center font-mono text-lg tracking-[0.35em] placeholder:tracking-normal placeholder:text-sm"
                    {...codeForm.register('code')}
                  />
                </Field>
                <Button type="submit" size="lg" className="w-full" loading={submitting}>
                  Verify and continue <ArrowRight />
                </Button>
                <button
                  type="button"
                  className="w-full text-center text-[13px] text-muted-foreground transition-colors hover:text-foreground"
                  onClick={() => {
                    setChallenge(null);
                    setFormError(null);
                    codeForm.reset();
                  }}
                >
                  ← Use a different account
                </button>
              </form>
            ) : (
              <form onSubmit={loginForm.handleSubmit(onLogin)} className="space-y-5">
                <Field label="Email address" htmlFor="email" error={loginForm.formState.errors.email?.message}>
                  <Input id="email" type="email" autoComplete="username" placeholder="you@example.com" className="h-11" icon={<Mail />} {...loginForm.register('email')} />
                </Field>
                <Field label="Password" htmlFor="password" error={loginForm.formState.errors.password?.message}>
                  <PasswordInput id="password" autoComplete="current-password" placeholder="Enter your password" className="h-11" {...loginForm.register('password')} />
                </Field>
                <div className="flex items-center justify-between">
                  <label className="flex cursor-pointer items-center gap-2 text-[13px] text-muted-foreground">
                    <input type="checkbox" className="size-4 rounded border-border accent-[var(--primary)]" {...loginForm.register('remember')} />
                    Keep me signed in
                  </label>
                  <span className="text-xs text-muted-foreground" title="Password resets are performed from the server CLI for security">Reset via server CLI</span>
                </div>
                <Button type="submit" size="lg" className="w-full" loading={submitting}>
                  Sign in to Cloud Panel <ArrowRight />
                </Button>
              </form>
            )}

            <div className="mt-8 rounded-xl border border-border bg-surface/60 px-4 py-3 text-xs leading-relaxed text-muted-foreground">
              <span className="font-medium text-foreground">Forgot your password?</span> Run <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] text-foreground">php artisan cloud:user you@example.com --reset</code> on the API container. Password resets never require a public endpoint.
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
