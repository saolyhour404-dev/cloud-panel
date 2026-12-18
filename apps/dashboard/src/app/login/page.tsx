'use client';

import * as React from 'react';
import { useRouter } from 'next/navigation';
import { useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { toast } from 'sonner';
import { ArrowRight, CheckCircle2, Cloud, Database, Fingerprint, Gamepad2, LockKeyhole, Mail, Moon, Server, ShieldCheck, Sun } from 'lucide-react';
import { useAuth, useTheme } from '@/components/providers';
import { Button } from '@/components/ui/button';
import { Field, Input, PasswordInput } from '@/components/ui/forms';
import { authApi } from '@/lib/api';
import { getPasskeyAssertion, passkeysSupported } from '@/lib/webauthn';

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
  const { user, loading, login, verifyTwoFactor, refresh } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const [challenge, setChallenge] = React.useState<string | null>(null);
  const [challengeEmail, setChallengeEmail] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);
  const [formError, setFormError] = React.useState<string | null>(null);
  const [canUsePasskey, setCanUsePasskey] = React.useState(false);

  React.useEffect(() => {
    if (!loading && user) router.replace('/');
  }, [loading, user, router]);

  React.useEffect(() => {
    setCanUsePasskey(passkeysSupported());
  }, []);

  const onPasskeyLogin = async () => {
    setSubmitting(true);
    setFormError(null);
    try {
      const options = await authApi.passkeyLoginOptions();
      const assertion = await getPasskeyAssertion(options);
      await authApi.passkeyLogin(assertion);
      await refresh();
      toast.success('Welcome back');
      router.replace('/');
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'NotAllowedError' || name === 'AbortError') {
        setFormError('Passkey sign-in was cancelled or timed out. Try again when you are ready.');
      } else {
        setFormError(error instanceof Error ? error.message : 'Passkey sign-in failed. Please try again.');
      }
    } finally {
      setSubmitting(false);
    }
  };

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
      setFormError(error instanceof Error ? error.message : 'Unable to sign in right now. Please try again.');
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
      setFormError(error instanceof Error ? error.message : 'Verification failed. Please try again.');
    } finally {
      setSubmitting(false);
    }
  };

  const features = [
    { icon: Server, title: 'Deploy anything', text: 'Laravel, Node, Python, Go, static sites and Docker images with isolated builds.' },
    { icon: Gamepad2, title: 'Game servers', text: 'Minecraft, Bedrock, SA-MP, FiveM and more with consoles, files and SFTP.' },
    { icon: Database, title: 'Managed databases', text: 'PostgreSQL, MySQL, MariaDB and Redis on private networking with backups.' },
    { icon: ShieldCheck, title: 'Private by design', text: 'Admin-only access, scoped Cloudflare tokens and encrypted secrets.' },
  ];

  return (
    <div className="relative flex min-h-screen bg-background">
      {/* Brand panel */}
      <div className="relative hidden w-[50%] flex-col justify-between overflow-hidden border-r border-border bg-card p-12 lg:flex xl:p-16">
        <div className="pointer-events-none absolute inset-0 bg-grid opacity-60 [mask-image:linear-gradient(to_bottom,black,transparent_75%)]" />
        <div className="pointer-events-none absolute -left-32 -top-32 size-[420px] rounded-full bg-primary/[0.08] blur-[100px]" />
        <div className="relative flex items-center gap-2.5">
          <span className="flex size-9 items-center justify-center rounded-[10px] bg-primary text-primary-foreground shadow-[0_2px_8px_rgba(79,70,229,0.28)]">
            <Cloud className="size-[18px]" strokeWidth={2.2} />
          </span>
          <div>
            <p className="text-[15px] font-semibold tracking-[-0.01em] text-foreground">Cloud Panel</p>
            <p className="text-[11px] font-medium text-muted-foreground">Personal cloud infrastructure</p>
          </div>
        </div>

        <div className="relative max-w-[520px]">
          <span className="inline-flex items-center gap-2 rounded-full border border-border bg-surface-2/70 px-3 py-1 text-[11.5px] font-medium text-muted-foreground">
            <span className="size-1.5 rounded-full bg-success" /> Private operator console
          </span>
          <h1 className="mt-6 text-[40px] font-semibold leading-[1.1] tracking-[-0.035em] text-foreground xl:text-[46px]">
            Your entire cloud,
            <br />
            <span className="text-primary">simple and under control.</span>
          </h1>
          <p className="mt-5 max-w-[440px] text-[14.5px] leading-relaxed text-muted-foreground">
            One clean dashboard for every project, game server, database and VPS node you run. No tenants, no billing, no noise — just infrastructure you own.
          </p>

          <div className="mt-10 grid gap-x-8 gap-y-6 sm:grid-cols-2">
            {features.map((feature) => (
              <div key={feature.title} className="flex gap-3">
                <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-surface-2 text-primary">
                  <feature.icon className="size-4" />
                </span>
                <div>
                  <p className="text-[13.5px] font-medium text-foreground">{feature.title}</p>
                  <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{feature.text}</p>
                </div>
              </div>
            ))}
          </div>
        </div>

        <div className="relative flex items-center gap-6 text-xs text-muted-foreground">
          <span className="flex items-center gap-1.5"><CheckCircle2 className="size-3.5 text-success" /> Self-hosted</span>
          <span className="flex items-center gap-1.5"><CheckCircle2 className="size-3.5 text-success" /> Encrypted secrets</span>
          <span className="flex items-center gap-1.5"><CheckCircle2 className="size-3.5 text-success" /> Audit logged</span>
        </div>
      </div>

      {/* Form panel */}
      <div className="relative flex flex-1 flex-col">
        <div className="flex items-center justify-between p-5 sm:p-7">
          <div className="flex items-center gap-2.5 lg:hidden">
            <span className="flex size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground"><Cloud className="size-4" /></span>
            <span className="text-sm font-semibold text-foreground">Cloud Panel</span>
          </div>
          <div className="hidden lg:block" />
          <button onClick={toggleTheme} className="flex size-9 items-center justify-center rounded-lg border border-border bg-card text-muted-foreground transition-colors hover:bg-surface-2 hover:text-foreground" aria-label="Toggle theme">
            {theme === 'dark' ? <Sun className="size-4" /> : <Moon className="size-4" />}
          </button>
        </div>

        <div className="flex flex-1 items-center justify-center px-5 pb-12 sm:px-8">
          <div className="w-full max-w-[390px] animate-fade-up">
            <div className="mb-8">
              <div className="mb-5 flex size-11 items-center justify-center rounded-xl border border-border bg-card text-primary shadow-[0_1px_2px_rgba(15,23,42,0.04)]">
                {challenge ? <ShieldCheck className="size-5" /> : <LockKeyhole className="size-5" />}
              </div>
              <h2 className="text-[24px] font-semibold tracking-[-0.025em] text-foreground">{challenge ? 'Two-factor verification' : 'Sign in to Cloud Panel'}</h2>
              <p className="mt-2 text-[13.5px] leading-relaxed text-muted-foreground">
                {challenge ? (
                  <>Enter the 6-digit code from your authenticator app for <span className="font-medium text-foreground">{challengeEmail}</span>, or use a recovery code.</>
                ) : (
                  'This panel is private. Only the administrator account can sign in — there is no public registration.'
                )}
              </p>
            </div>

            {formError ? (
              <div className="mb-5 flex items-start gap-2.5 rounded-lg border border-danger/20 bg-danger/[0.05] px-3.5 py-3 text-[13px] leading-relaxed text-danger">
                <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-danger" />
                <span>{formError}</span>
              </div>
            ) : null}

            {challenge ? (
              <form onSubmit={codeForm.handleSubmit(onVerify)} className="space-y-5">
                <Field label="Authentication code" htmlFor="code" error={codeForm.formState.errors.code?.message}>
                  <Input id="code" autoFocus autoComplete="one-time-code" placeholder="000000 or recovery code" className="h-11 text-center font-mono text-base tracking-[0.3em] placeholder:text-[13px] placeholder:tracking-normal" {...codeForm.register('code')} />
                </Field>
                <Button type="submit" size="lg" className="w-full" loading={submitting}>
                  Verify and continue <ArrowRight />
                </Button>
                <button type="button" className="w-full text-center text-[13px] text-muted-foreground transition-colors hover:text-foreground" onClick={() => { setChallenge(null); setFormError(null); codeForm.reset(); }}>
                  ← Use a different account
                </button>
              </form>
            ) : (
              <form onSubmit={loginForm.handleSubmit(onLogin)} className="space-y-4">
                <Field label="Email address" htmlFor="email" error={loginForm.formState.errors.email?.message}>
                  <Input id="email" type="email" autoComplete="username" placeholder="you@example.com" className="h-11" icon={<Mail />} {...loginForm.register('email')} />
                </Field>
                <Field label="Password" htmlFor="password" error={loginForm.formState.errors.password?.message}>
                  <PasswordInput id="password" autoComplete="current-password" placeholder="Enter your password" className="h-11" {...loginForm.register('password')} />
                </Field>
                <div className="flex items-center justify-between pt-0.5">
                  <label className="flex cursor-pointer items-center gap-2 text-[13px] text-muted-foreground">
                    <input type="checkbox" className="size-3.5 rounded border-border accent-[var(--primary)]" {...loginForm.register('remember')} />
                    Keep me signed in
                  </label>
                  <span className="text-xs text-muted-foreground/80" title="Password resets are performed from the server CLI for security">Reset via server CLI</span>
                </div>
                <Button type="submit" size="lg" className="mt-2 w-full" loading={submitting}>
                  Sign in <ArrowRight />
                </Button>
                {canUsePasskey ? (
                  <>
                    <div className="flex items-center gap-3 py-1 text-[11px] uppercase tracking-[0.12em] text-muted-foreground/70">
                      <span className="h-px flex-1 bg-border" />
                      or
                      <span className="h-px flex-1 bg-border" />
                    </div>
                    <Button type="button" size="lg" variant="secondary" className="w-full" disabled={submitting} onClick={() => void onPasskeyLogin()}>
                      <Fingerprint /> Sign in with a passkey
                    </Button>
                  </>
                ) : null}
              </form>
            )}

            <div className="mt-8 border-t border-border pt-5 text-xs leading-relaxed text-muted-foreground">
              <span className="font-medium text-foreground">Forgot your password?</span> Run <code className="rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-foreground">php artisan cloud:user you@example.com --reset</code> on the API container. There is no public reset endpoint.
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
