'use client';

import * as React from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useFieldArray, useForm } from 'react-hook-form';
import { zodResolver } from '@hookform/resolvers/zod';
import { z } from 'zod';
import { useQuery } from '@tanstack/react-query';
import { toast } from 'sonner';
import { ArrowLeft, ArrowRight, Check, ChevronDown, Code2, Cpu, FileArchive, GitBranch, Globe2, Layers, Lock, Plus, Puzzle, Rocket, Server, Settings2, Sparkles, Trash2, Unlock, UploadCloud } from 'lucide-react';
import { cn, DEPLOYMENT_METHODS, getErrorMessage } from '@cloud-panel/shared';
import { addonsApi, ApiError, domainsApi, nodesApi, projectsApi, templatesApi } from '@/lib/api';
import { useAuth } from '@/components/providers';
import { AddonPicker, addonLabel, addonsSupportedFor } from '@/components/addon-picker';
import { PageHeader, RuntimeMark } from '@/components/shared';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Field, Input, NativeSelect, PasswordInput, Switch, Textarea } from '@/components/ui/forms';

const schema = z.object({
  name: z.string().min(2, 'Name must be at least 2 characters').max(120),
  description: z.string().max(2000).optional(),
  type: z.enum(['application', 'static', 'custom']),
  runtime: z.string().min(1),
  runtime_version: z.string().optional(),
  deployment_method: z.enum(['github', 'gitlab', 'git', 'zip', 'local', 'dockerfile', 'docker_compose', 'image']),
  repo_url: z.string().optional(),
  repo_branch: z.string().optional(),
  source_token: z.string().optional(),
  image: z.string().optional(),
  dockerfile_path: z.string().optional(),
  compose_file: z.string().optional(),
  service_name: z.string().optional(),
  build_command: z.string().optional(),
  output_directory: z.string().optional(),
  package_manager: z.string().optional(),
  start_command: z.string().optional(),
  working_directory: z.string().optional(),
  port: z.coerce.number().int().min(1, 'Port is required').max(65535),
  host_port: z.string().regex(/^\d*$/, 'Enter a port number').refine((v) => v === '' || (Number(v) >= 1024 && Number(v) <= 65535), 'Port must be between 1024 and 65535').optional(),
  expose_host_port: z.boolean().optional(),
  health_path: z.string().optional(),
  health_check_grace_seconds: z.coerce.number().int().min(10).max(600),
  cpu_limit: z.coerce.number().min(0.1).max(64),
  memory_limit_mb: z.coerce.number().int().min(64).max(262144),
  storage_limit_mb: z.coerce.number().int().min(128).max(1048576),
  node_id: z.string().optional(),
  auto_deploy: z.boolean().optional(),
  backup_schedule: z.string().optional(),
  backup_retention_days: z.coerce.number().int().min(1).max(365),
  no_cache: z.boolean().optional(),
  migrations: z.boolean().optional(),
  queue_worker: z.boolean().optional(),
  scheduler: z.boolean().optional(),
  spa_fallback: z.boolean().optional(),
  registry_server: z.string().optional(),
  registry_username: z.string().optional(),
  registry_password: z.string().optional(),
  domain: z.string().optional(),
  domain_protocol: z.enum(['https', 'http']).optional(),
  auto_domain: z.boolean().optional(),
  deploy_now: z.boolean().optional(),
  addons: z.array(z.string()),
  environment_variables: z.array(z.object({ key: z.string(), value: z.string(), is_secret: z.boolean() })),
});

function normalizeDomain(value: string): string {
  return value.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/\.$/, '');
}

function isValidHostname(host: string): boolean {
  return /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/.test(host);
}

type Values = z.infer<typeof schema>;

const VERSION_KIND: Record<string, string> = {
  laravel: 'PHP', php: 'PHP', node: 'Node.js', next: 'Node.js', react: 'Node.js', vue: 'Node.js',
  python: 'Python', django: 'Python', fastapi: 'Python', flask: 'Python', go: 'Go',
  telegram_bot_node: 'Node.js', discord_bot_node: 'Node.js',
  telegram_bot_python: 'Python', discord_bot_python: 'Python',
};

const BASE_RUNTIME: Record<string, string> = {
  telegram_bot_node: 'node', discord_bot_node: 'node',
  telegram_bot_python: 'python', discord_bot_python: 'python',
};

const VERSION_HINT: Record<string, string> = {
  PHP: 'PHP-FPM Alpine base image. Composer dependencies are installed in an isolated build stage; Nginx + PHP-FPM serve the app.',
  'Node.js': 'Node.js Alpine image used to install dependencies, run the build and serve the app.',
  Python: 'Python slim base image. Gunicorn or Uvicorn is installed automatically for Django, Flask and FastAPI.',
  Go: 'Go Alpine toolchain image used to compile the static binary, copied into a minimal Alpine runtime.',
};

const NO_VERSION_NOTE: Record<string, string> = {
  static: 'Bundled Nginx 1.27 (no language runtime build)',
  dockerfile: 'Defined by your Dockerfile',
  docker_compose: 'Defined by your Compose services',
  image: 'Defined by the selected Docker image',
};

const STEPS = [
  { id: 1, title: 'Basics & runtime', description: 'What are you deploying?', icon: Layers },
  { id: 2, title: 'Source & build', description: 'Where the code comes from', icon: Code2 },
  { id: 3, title: 'Resources & launch', description: 'Limits, environment, node', icon: Cpu },
];

export default function NewProjectPage() {
  const router = useRouter();
  const { settings } = useAuth();
  const [step, setStep] = React.useState(1);
  const [zipFile, setZipFile] = React.useState<File | null>(null);
  const [zipDragging, setZipDragging] = React.useState(false);
  const [detectingZip, setDetectingZip] = React.useState(false);
  const [detectedArchive, setDetectedArchive] = React.useState<import('@cloud-panel/types').DetectedRuntimeMeta | null>(null);
  const [botToken, setBotToken] = React.useState('');
  const [submitting, setSubmitting] = React.useState(false);
  const [serverError, setServerError] = React.useState<string | null>(null);

  const templatesQuery = useQuery({ queryKey: ['runtime-templates'], queryFn: templatesApi.runtime });
  const nodesQuery = useQuery({ queryKey: ['nodes'], queryFn: nodesApi.list });
  const addonsQuery = useQuery({ queryKey: ['addons'], queryFn: addonsApi.catalog, staleTime: 5 * 60 * 1000 });
  const templates = templatesQuery.data ?? [];
  const nodes = nodesQuery.data ?? [];
  const addonCatalog = addonsQuery.data ?? [];

  const form = useForm<Values>({
    resolver: zodResolver(schema),
    mode: 'onTouched',
    defaultValues: {
      name: '', description: '', type: 'application', runtime: 'auto', runtime_version: '', deployment_method: 'github',
      repo_url: '', repo_branch: 'main', source_token: '', image: '', dockerfile_path: 'Dockerfile', compose_file: 'docker-compose.yml', service_name: '',
      build_command: '', output_directory: '', package_manager: 'npm', start_command: '', working_directory: '', port: 3000, host_port: '', expose_host_port: true, health_path: '/',
      health_check_grace_seconds: 60, cpu_limit: 1, memory_limit_mb: 512, storage_limit_mb: 1024, node_id: '', auto_deploy: false,
      backup_schedule: '', backup_retention_days: 14, no_cache: false, migrations: false, queue_worker: false, scheduler: false, spa_fallback: false,
      registry_server: 'https://index.docker.io/v1/', registry_username: '', registry_password: '', domain: '', domain_protocol: 'https', auto_domain: true, deploy_now: true, addons: [], environment_variables: [],
    },
  });
  const { register, handleSubmit, watch, setValue, trigger, control, formState: { errors } } = form;
  const { fields: envFields, append: appendEnv, remove: removeEnv } = useFieldArray({ control, name: 'environment_variables' });
  const values = watch();

  const selectedTemplate = templates.find((t) => t.slug === values.runtime);
  const method = values.deployment_method;
  const configuredBaseRuntime = selectedTemplate?.config && typeof selectedTemplate.config.base_runtime === 'string' ? selectedTemplate.config.base_runtime : '';
  const baseRuntime = BASE_RUNTIME[values.runtime] ?? (configuredBaseRuntime || values.runtime);
  const isBotPreset = Boolean(selectedTemplate?.config?.process_only);
  const botTokenKey = isBotPreset ? (String(selectedTemplate?.config?.bot || '') === 'discord' ? 'DISCORD_TOKEN' : 'BOT_TOKEN') : null;
  const isNativeRuntime = ['laravel', 'php', 'node', 'next', 'react', 'vue', 'python', 'django', 'fastapi', 'flask', 'go', 'static'].includes(baseRuntime);
  const addonsSupported = addonsSupportedFor(values.runtime, method, selectedTemplate);
  const selectedAddons = values.addons ?? [];
  const hasBrowserAddon = selectedAddons.some((id) => id === 'chromium' || id === 'firefox');

  React.useEffect(() => {
    if (!addonsSupported && (values.addons?.length ?? 0) > 0) {
      setValue('addons', []);
    }
  }, [addonsSupported, values.addons, setValue]);

  const applyDetectedMeta = (detected: import('@cloud-panel/types').DetectedRuntimeMeta) => {
    setDetectedArchive(detected);
    if (detected.runtime && detected.runtime !== 'auto' && !['dockerfile', 'docker_compose', 'image'].includes(method)) {
      chooseRuntime(detected.runtime);
    }
    if (detected.default_port) setValue('port', detected.default_port);
    if (detected.health_path !== undefined && detected.health_path !== null) setValue('health_path', detected.health_path);
    if (detected.build_command) setValue('build_command', detected.build_command);
    if (detected.start_command) setValue('start_command', detected.start_command);
    else setValue('start_command', '');
    if (detected.output_directory) setValue('output_directory', detected.output_directory);
    if (detected.package_manager) setValue('package_manager', detected.package_manager);
    if (detected.runtime === 'react' || detected.runtime === 'vue') setValue('spa_fallback', true);
    if (detected.runtime === 'docker_compose' && detected.entrypoint) setValue('service_name', detected.entrypoint);
    toast.success(`Auto-detected: ${detected.framework || detected.runtime}`, {
      description: detected.effective_start_command
        ? `Startup command: ${detected.effective_start_command}`
        : detected.build_command
          ? `Build command: ${detected.build_command}`
          : 'Runtime and port configured automatically.',
    });
  };

  const handleZipSelected = async (file: File | null) => {
    setZipFile(file);
    setDetectedArchive(null);
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.zip')) {
      toast.error('Please drop a .zip archive');
      setZipFile(null);
      return;
    }
    if (!values.name.trim()) {
      const inferredName = file.name.replace(/\.zip$/i, '').replace(/[-_]+/g, ' ').trim();
      if (inferredName.length >= 2) setValue('name', inferredName.slice(0, 60));
    }
    setDetectingZip(true);
    try {
      const detected = await projectsApi.detectArchive(file);
      applyDetectedMeta(detected);
    } catch {
      // Non-fatal: full detection also runs on deploy.
    } finally {
      setDetectingZip(false);
    }
  };

  const detectFromRepo = async () => {
    if (!values.repo_url?.trim()) {
      toast.error('Enter a repository URL first');
      return;
    }
    setDetectingZip(true);
    setDetectedArchive(null);
    try {
      const detected = await projectsApi.detectSource({
        deployment_method: method,
        repo_url: values.repo_url.trim(),
        repo_branch: values.repo_branch?.trim() || 'main',
        source_token: values.source_token?.trim() || undefined,
      });
      applyDetectedMeta(detected);
    } catch (error) {
      toast.error(error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error));
    } finally {
      setDetectingZip(false);
    }
  };

  const chooseRuntime = (slug: string) => {
    if (slug !== values.runtime) setBotToken('');
    setValue('runtime', slug, { shouldValidate: true });
    const template = templates.find((t) => t.slug === slug);
    if (template) {
      if (template.default_port) setValue('port', template.default_port);
      setValue('health_path', template.health_path ?? '/');
      setValue('runtime_version', template.default_version || '');
      setValue('type', template.category === 'static' ? 'static' : template.category === 'custom' ? 'custom' : 'application');
      if (template.category === 'bot') {
        // Bots are lightweight long-running processes: start with modest limits
        // that can still be raised manually under Resource limits.
        setValue('cpu_limit', 0.5);
        setValue('memory_limit_mb', 256);
        setValue('storage_limit_mb', 512);
        setValue('auto_domain', false);
      } else {
        setValue('auto_domain', true);
      }
    } else {
      // Auto-detect: reset to the neutral application defaults so a previously
      // selected template (for example a static site on port 8080) cannot leak in.
      setValue('runtime_version', '');
      setValue('port', 3000);
      setValue('health_path', '/');
      setValue('type', 'application');
    }
  };

  const chooseMethod = (value: Values['deployment_method']) => {
    setValue('deployment_method', value);
    const customRuntimes = ['image', 'dockerfile', 'docker_compose'];
    if (value === 'image') chooseRuntime('image');
    else if (value === 'dockerfile') chooseRuntime('dockerfile');
    else if (value === 'docker_compose') chooseRuntime('docker_compose');
    // A runtime that only makes sense for its own deployment method must not stay
    // selected after switching to git/source methods, otherwise the backend would
    // try to render a runtime that has no generated Dockerfile.
    else if (['zip', 'local'].includes(value) && customRuntimes.includes(values.runtime)) chooseRuntime('static');
    else if (customRuntimes.includes(values.runtime)) chooseRuntime('auto');
  };

  const next = async () => {
    const stepFields: (keyof Values)[][] = [
      ['name', 'runtime', 'deployment_method', 'type'],
      ['repo_url', 'image', 'port', 'host_port', 'health_path', 'start_command', 'health_check_grace_seconds', 'build_command', 'dockerfile_path', 'compose_file'],
      ['cpu_limit', 'memory_limit_mb', 'storage_limit_mb', 'backup_retention_days'],
    ];
    const valid = await trigger(stepFields[step - 1] as never);
    if (!valid) return;
    if (step === 2) {
      if (['github', 'gitlab', 'git', 'dockerfile'].includes(method) && !values.repo_url?.trim()) {
        form.setError('repo_url', { message: 'Repository URL is required for this deployment method' });
        return;
      }
      if (method === 'docker_compose' && !values.repo_url?.trim()) {
        form.setError('repo_url', { message: 'Repository URL is required for Compose deployments' });
        return;
      }
      if (method === 'image' && !values.image?.trim()) {
        form.setError('image', { message: 'Docker image reference is required' });
        return;
      }
      if (method === 'zip' && !zipFile) {
        toast.error('Attach a ZIP archive', { description: 'Upload your project as a .zip file before continuing.' });
        return;
      }
    }
    setStep((s) => Math.min(3, s + 1));
  };

  const onSubmit = async (data: Values) => {
    const domainHost = normalizeDomain(data.domain || '');
    if (domainHost && !isValidHostname(domainHost)) {
      setServerError('Enter a valid domain such as app.example.com (no https:// or path), or leave the domain empty.');
      toast.error('Invalid domain', { description: 'Use a hostname like app.example.com.' });
      return;
    }
    setSubmitting(true);
    setServerError(null);
    const buildConfig: Record<string, unknown> = {};
    const put = (key: string, value: unknown) => {
      if (value !== undefined && value !== null && value !== '') buildConfig[key] = value;
    };
    const dataBaseRuntime = BASE_RUNTIME[data.runtime] ?? data.runtime;
    if (data.build_command) put('build_command', data.build_command);
    if (['react', 'vue', 'next'].includes(dataBaseRuntime)) put('output_directory', data.output_directory || 'dist');
    if (['node', 'next', 'react', 'vue'].includes(dataBaseRuntime) && data.package_manager && data.package_manager !== 'auto') put('package_manager', data.package_manager);
    if (['laravel', 'php'].includes(data.runtime)) {
      buildConfig.migrations = Boolean(data.migrations);
      buildConfig.queue_worker = Boolean(data.queue_worker);
      buildConfig.scheduler = Boolean(data.scheduler);
    }
    if (data.runtime === 'dockerfile') put('dockerfile_path', data.dockerfile_path || 'Dockerfile');
    if (data.runtime === 'docker_compose') {
      put('compose_file', data.compose_file || 'docker-compose.yml');
      put('service_name', data.service_name);
    }
    if (['react', 'vue', 'static'].includes(data.runtime)) buildConfig.spa_fallback = Boolean(data.spa_fallback);
    if (data.runtime === 'image' && data.registry_username) {
      put('registry_server', data.registry_server || 'https://index.docker.io/v1/');
      put('registry_username', data.registry_username);
      if (data.registry_password) buildConfig.registry_password = data.registry_password;
    }
    buildConfig.no_cache = Boolean(data.no_cache);

    const envVars = data.environment_variables
      .filter((v) => v.key.trim() !== '')
      .map((v) => ({ key: v.key.trim(), value: v.value ?? '', is_secret: Boolean(v.is_secret), build_time: false }));
    if (botTokenKey && botToken.trim() && !envVars.some((v) => v.key === botTokenKey)) {
      envVars.push({ key: botTokenKey, value: botToken.trim(), is_secret: true, build_time: false });
    }

    const payload: Record<string, unknown> = {
      name: data.name,
      description: data.description || null,
      type: data.type,
      runtime: data.runtime,
      runtime_version: data.runtime_version || null,
      deployment_method: data.deployment_method,
      repo_url: ['github', 'gitlab', 'git', 'dockerfile', 'docker_compose'].includes(data.deployment_method) ? data.repo_url : null,
      repo_branch: data.repo_branch || 'main',
      source_token: data.source_token || null,
      image: data.deployment_method === 'image' ? data.image : null,
      build_config: buildConfig,
      start_command: data.start_command || null,
      working_directory: data.working_directory || null,
      port: data.port,
      expose_host_port: data.expose_host_port !== false,
      host_port: data.expose_host_port !== false && data.host_port ? Number(data.host_port) : null,
      health_path: data.health_path ?? '',
      health_check_grace_seconds: data.health_check_grace_seconds,
      cpu_limit: data.cpu_limit,
      memory_limit_mb: data.memory_limit_mb,
      storage_limit_mb: data.storage_limit_mb,
      node_id: data.node_id || null,
      auto_deploy: Boolean(data.auto_deploy),
      auto_domain: data.auto_domain !== false,
      backup_schedule: data.backup_schedule || null,
      backup_retention_days: data.backup_retention_days,
      addons: addonsSupported ? (data.addons ?? []) : [],
      environment_variables: envVars,
    };

    try {
      let created;
      if (zipFile) {
        // Create the project first, then stream the archive through the dedicated upload endpoint.
        // When deploy_now is enabled, let the background deployment worker sync the Files volume
        // so large ZIP uploads finish immediately without risking proxy timeouts.
        created = await projectsApi.create(payload);
        await projectsApi.uploadSource(created.id, zipFile, { skip_sync: Boolean(data.deploy_now) });
      } else {
        created = await projectsApi.create(payload);
      }

      if (domainHost) {
        try {
          const useHttps = (data.domain_protocol ?? 'https') === 'https';
          await domainsApi.create({
            project_id: created.id,
            host: domainHost,
            type: domainHost.startsWith('*.') ? 'wildcard' : 'custom',
            target_port: data.port,
            dns_mode: 'manual',
            ssl_enabled: useHttps,
            redirect_https: useHttps,
            websocket: true,
            health_path: data.health_path || null,
          });
        } catch (error) {
          toast.error('Project created, but the domain could not be added', {
            description: error instanceof ApiError ? Object.values(error.errors)[0]?.[0] || error.message : getErrorMessage(error),
          });
        }
      }

      let deployQueued = false;
      const shouldDeploy = Boolean(data.deploy_now) && !(data.deployment_method === 'local' && !zipFile);
      if (shouldDeploy) {
        try {
          await projectsApi.deploy(created.id);
          deployQueued = true;
        } catch (error) {
          toast.error('Project created, but automatic deployment could not be queued', { description: getErrorMessage(error) });
        }
      }
      toast.success('Project created', {
        description: deployQueued
          ? 'First deployment is starting. Connect a domain after deploy to serve it publicly with HTTPS.'
          : 'Trigger the first deployment from the project page.',
      });
      router.push(`/projects/${created.id}`);
    } catch (error) {
      if (error instanceof ApiError) {
        setServerError(error.message);
        const firstField = Object.keys(error.errors)[0];
        if (firstField) {
          toast.error('Please review the form', { description: error.errors[firstField]?.[0] || error.message });
        } else {
          toast.error(error.message);
        }
      } else {
        setServerError('Unable to create project.');
        toast.error(getErrorMessage(error));
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Create a project"
        description="Pick a runtime, connect your source and launch an isolated container on one of your nodes."
        actions={<Button variant="secondary" asChild><Link href="/projects"><ArrowLeft /> Back to projects</Link></Button>}
      />

      {/* Stepper */}
      <div className="grid gap-3 sm:grid-cols-3">
        {STEPS.map((s) => {
          const Icon = s.icon;
          const active = step === s.id;
          const done = step > s.id;
          return (
            <button key={s.id} type="button" onClick={() => s.id < step && setStep(s.id)} className={cn('flex items-center gap-3 rounded-2xl border p-4 text-left transition-all', active ? 'border-primary/35 bg-primary/[0.04]' : done ? 'border-success/25 bg-success/[0.03]' : 'border-border bg-card opacity-75')}>
              <span className={cn('flex size-9 shrink-0 items-center justify-center rounded-xl border text-sm font-semibold', active ? 'border-primary/30 bg-primary/15 text-primary' : done ? 'border-success/30 bg-success/10 text-success' : 'border-border bg-surface-2 text-muted-foreground')}>
                {done ? <Check className="size-4" /> : <Icon className="size-4" />}
              </span>
              <span className="min-w-0">
                <span className="block text-[10.5px] font-medium uppercase tracking-[0.14em] text-muted-foreground">Step {s.id}</span>
                <span className="block truncate text-sm font-medium text-foreground">{s.title}</span>
              </span>
            </button>
          );
        })}
      </div>

      {serverError ? <div className="rounded-xl border border-danger/25 bg-danger/[0.06] px-4 py-3 text-sm text-danger">{serverError}</div> : null}

      <form
        onSubmit={(event) => {
          // Never submit while on a previous step. Clicking "Continue" swaps that
          // button for the submit button in the same spot; without this guard the
          // click's default action could submit the whole wizard early (or pressing
          // Enter in a text field would create the project from step 1/2).
          if (step !== 3) {
            event.preventDefault();
            return;
          }
          void handleSubmit(onSubmit)(event);
        }}
      >
        <div className="grid gap-5 xl:grid-cols-[1fr_340px]">
          <div className="min-w-0 space-y-5">
            {step === 1 ? (
              <>
                <Card>
                  <CardHeader><CardTitle>Project details</CardTitle><CardDescription>Give this project a name you will recognise in the dashboard.</CardDescription></CardHeader>
                  <CardContent className="grid gap-4 sm:grid-cols-2">
                    <Field label="Project name" htmlFor="name" required error={errors.name?.message} className="sm:col-span-2">
                      <Input id="name" placeholder="e.g. Personal portfolio, Discord bot API, Inventory tracker" {...register('name')} />
                    </Field>
                    <Field label="Description" htmlFor="description" error={errors.description?.message} className="sm:col-span-2" hint="Optional. A short note about what this project does.">
                      <Textarea id="description" placeholder="What does this project do?" rows={2} {...register('description')} />
                    </Field>
                    <Field label="Project type" htmlFor="type" error={errors.type?.message}>
                      <NativeSelect id="type" {...register('type')}>
                        <option value="application">Application / API</option>
                        <option value="static">Static website</option>
                        <option value="custom">Custom / container</option>
                      </NativeSelect>
                    </Field>
                    <Field label="Deployment method" htmlFor="method" error={errors.deployment_method?.message}>
                      <NativeSelect id="method" value={method} onChange={(e) => chooseMethod(e.target.value as Values['deployment_method'])}>
                        {DEPLOYMENT_METHODS.map((m) => <option key={m.value} value={m.value}>{m.label}</option>)}
                      </NativeSelect>
                    </Field>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader><CardTitle>Runtime</CardTitle><CardDescription>Choose a template or let Cloud Panel auto-detect the framework from your repository.</CardDescription></CardHeader>
                  <CardContent>
                    <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                      <button type="button" onClick={() => chooseRuntime('auto')} className={cn('flex items-center gap-3 rounded-xl border p-3 text-left transition-all', values.runtime === 'auto' ? 'border-primary/50 bg-primary/[0.07] ring-2 ring-primary/15' : 'border-border bg-surface/40 hover:border-border-strong')}>
                        <RuntimeMark runtime="auto" />
                        <div className="min-w-0"><p className="text-[13px] font-medium">Auto-detect</p><p className="truncate text-[11.5px] text-muted-foreground">Inspect files and choose</p></div>
                      </button>
                      {templates.map((t) => (
                        <button key={t.slug} type="button" onClick={() => chooseRuntime(t.slug)} disabled={['dockerfile', 'docker_compose', 'image'].includes(t.slug)} className={cn('flex items-center gap-3 rounded-xl border p-3 text-left transition-all disabled:cursor-not-allowed disabled:opacity-40', values.runtime === t.slug ? 'border-primary/50 bg-primary/[0.07] ring-2 ring-primary/15' : 'border-border bg-surface/40 hover:border-border-strong')}>
                          <RuntimeMark runtime={t.slug} />
                          <div className="min-w-0"><p className="truncate text-[13px] font-medium">{t.name}</p><p className="truncate text-[11.5px] text-muted-foreground">{t.category === 'static' ? 'Static hosting' : t.category === 'bot' ? 'Bot preset · process health' : t.version_options.length > 1 ? `Default ${t.default_version} · ${t.version_options.length} versions` : t.default_version ? `Default ${t.default_version}` : 'Custom build'}</p></div>
                        </button>
                      ))}
                    </div>
                    {selectedTemplate?.description ? <p className="mt-4 rounded-xl border border-border bg-surface/50 px-3.5 py-3 text-[12.5px] leading-relaxed text-muted-foreground">{selectedTemplate.description}</p> : null}
                    {isBotPreset ? <p className="mt-3 rounded-xl border border-info/25 bg-info/[0.05] px-3.5 py-3 text-[12.5px] leading-relaxed text-info">No HTTP server or domain is needed. Add the bot token (for example <code className="font-mono">BOT_TOKEN</code> or <code className="font-mono">DISCORD_TOKEN</code>) under Environment variables on step 3. The bot runs as a persistent process and the deployment succeeds when the container stays up without restarting; crashes show the container logs in the deployment view.</p> : null}
                    {selectedTemplate && selectedTemplate.version_options.length > 0 ? (
                      <div className="mt-4 grid gap-4 sm:grid-cols-2">
                        <Field
                          label={`Runtime version${VERSION_KIND[selectedTemplate.slug] ? ` — ${VERSION_KIND[selectedTemplate.slug]}` : ''}`}
                          htmlFor="runtime_version"
                          hint={`${selectedTemplate.version_options.length} versions available (${selectedTemplate.version_options.join(', ')}). ${VERSION_HINT[VERSION_KIND[selectedTemplate.slug]] || 'The version is baked into the image at build time.'}`}
                        >
                          <NativeSelect id="runtime_version" {...register('runtime_version')}>
                            {selectedTemplate.version_options.map((v) => (
                              <option key={v} value={v}>{VERSION_KIND[selectedTemplate.slug] ? `${VERSION_KIND[selectedTemplate.slug]} ${v}` : v}{v === selectedTemplate.default_version ? ' (recommended)' : ''}</option>
                            ))}
                          </NativeSelect>
                        </Field>
                        <div className="rounded-xl border border-border bg-surface/50 p-3.5 text-[12px] leading-relaxed text-muted-foreground sm:self-start">
                          <span className="font-medium text-foreground">Every version is a real, maintained base image.</span> The selected version is written into the rendered Dockerfile (`FROM …:version`) and used for every deploy and rebuild of this project.
                        </div>
                      </div>
                    ) : selectedTemplate ? (
                      <div className="mt-4 grid gap-4 sm:grid-cols-2">
                        <Field label="Runtime version" htmlFor="runtime_version_fixed" hint="This runtime does not select a language version at deploy time.">
                          <Input id="runtime_version_fixed" disabled value={NO_VERSION_NOTE[selectedTemplate.slug] || 'Defined by the template / image'} />
                        </Field>
                      </div>
                    ) : values.runtime === 'auto' ? (
                      <p className="mt-4 rounded-xl border border-border bg-surface/50 px-3.5 py-3 text-[12.5px] leading-relaxed text-muted-foreground">Auto-detect chooses the framework from your files and uses its recommended runtime version. Pick a specific template above to choose any supported version.</p>
                    ) : null}
                  </CardContent>
                </Card>
              </>
            ) : null}

            {step === 2 ? (
              <>
                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2"><GitBranch className="size-4 text-primary" /> Source</CardTitle>
                    <CardDescription>{DEPLOYMENT_METHODS.find((m) => m.value === method)?.description}</CardDescription>
                  </CardHeader>
                  <CardContent className="grid gap-4 sm:grid-cols-2">
                    {['github', 'gitlab', 'git', 'dockerfile', 'docker_compose'].includes(method) ? (
                      <>
                        <Field label={method === 'github' ? 'Repository' : 'Repository URL'} htmlFor="repo_url" required error={errors.repo_url?.message} className="sm:col-span-2" hint={method === 'github' ? 'Use owner/repo or a full https://github.com/owner/repo.git URL.' : method === 'gitlab' ? 'Use group/project or a full GitLab repository URL.' : 'HTTPS Git URL. Private repositories can authenticate with an access token.'}>
                          <Input id="repo_url" placeholder={method === 'github' ? 'octocat/hello-world' : method === 'gitlab' ? 'group/project' : 'https://git.example.com/team/app.git'} {...register('repo_url')} />
                        </Field>
                        <Field label="Branch" htmlFor="repo_branch" error={errors.repo_branch?.message}>
                          <Input id="repo_branch" placeholder="main" {...register('repo_branch')} />
                        </Field>
                        <Field label="Access token" htmlFor="source_token" hint="Optional. Stored encrypted and never logged.">
                          <PasswordInput id="source_token" placeholder="ghp_… or glpat-…" autoComplete="off" {...register('source_token')} />
                        </Field>
                        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 px-4 py-3 sm:col-span-2">
                          <div className="min-w-0">
                            <p className="text-[13px] font-medium">Auto-detect framework &amp; startup command</p>
                            <p className="text-xs text-muted-foreground">Inspect repository files to pre-fill runtime, build command, startup command and port.</p>
                          </div>
                          <Button type="button" size="sm" variant="secondary" loading={detectingZip} disabled={!values.repo_url?.trim()} onClick={() => void detectFromRepo()}>
                            <Sparkles className="size-3.5" /> Auto-detect from repo
                          </Button>
                        </div>
                        {detectedArchive ? (
                          <div className="rounded-xl border border-success/30 bg-success/[0.05] p-3.5 text-xs sm:col-span-2">
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge variant="success">Auto-detected: {detectedArchive.framework || detectedArchive.runtime}</Badge>
                              {detectedArchive.package_manager ? <Badge variant="secondary">{detectedArchive.package_manager}</Badge> : null}
                              {detectedArchive.default_port ? <Badge variant="secondary" className="font-mono">port :{detectedArchive.default_port}</Badge> : null}
                            </div>
                            <div className="mt-2 grid gap-1 text-muted-foreground sm:grid-cols-2">
                              {detectedArchive.build_command ? <p>Build: <code className="font-mono text-foreground">{detectedArchive.build_command}</code></p> : null}
                              {(detectedArchive.effective_start_command || detectedArchive.start_command) ? <p>Startup: <code className="font-mono text-foreground">{detectedArchive.effective_start_command || detectedArchive.start_command}</code></p> : null}
                              {detectedArchive.output_directory ? <p>Output: <code className="font-mono text-foreground">{detectedArchive.output_directory}</code></p> : null}
                              {detectedArchive.entrypoint ? <p>Entry: <code className="font-mono text-foreground">{detectedArchive.entrypoint}</code></p> : null}
                            </div>
                          </div>
                        ) : null}
                        {method === 'github' ? (
                          <label className="flex items-center justify-between gap-4 rounded-xl border border-border bg-surface/50 p-3.5 sm:col-span-2">
                            <span><span className="block text-[13px] font-medium">Auto-deploy on push</span><span className="block text-xs text-muted-foreground">A signed GitHub webhook URL is generated after creation. Only pushes to this branch deploy.</span></span>
                            <Switch checked={Boolean(values.auto_deploy)} onCheckedChange={(v) => setValue('auto_deploy', v)} />
                          </label>
                        ) : null}
                      </>
                    ) : null}

                    {method === 'image' ? (
                      <>
                        <Field label="Docker image" htmlFor="image" required error={errors.image?.message} className="sm:col-span-2" hint="Any public or private registry image, e.g. ghcr.io/you/app:latest or nginx:1.27-alpine.">
                          <Input id="image" placeholder="ghcr.io/username/app:latest" {...register('image')} />
                        </Field>
                        <Field label="Registry server" htmlFor="registry_server"><Input id="registry_server" placeholder="https://index.docker.io/v1/" {...register('registry_server')} /></Field>
                        <Field label="Registry username" htmlFor="registry_username"><Input id="registry_username" autoComplete="off" {...register('registry_username')} /></Field>
                        <Field label="Registry password / token" htmlFor="registry_password" className="sm:col-span-2" hint="Encrypted at rest. Leave empty for public images."><PasswordInput id="registry_password" autoComplete="new-password" {...register('registry_password')} /></Field>
                      </>
                    ) : null}

                    {['zip', 'local'].includes(method) ? (
                      <div className="space-y-3 sm:col-span-2">
                        <label
                          onDragEnter={(e) => { e.preventDefault(); setZipDragging(true); }}
                          onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; setZipDragging(true); }}
                          onDragLeave={(e) => { e.preventDefault(); setZipDragging(false); }}
                          onDrop={(e) => {
                            e.preventDefault();
                            setZipDragging(false);
                            const dropped = e.dataTransfer.files?.[0] || null;
                            if (dropped) void handleZipSelected(dropped);
                          }}
                          className={cn(
                            'flex cursor-pointer flex-col items-center justify-center rounded-2xl border-2 border-dashed p-8 text-center transition-all',
                            zipDragging
                              ? 'scale-[1.01] border-primary bg-primary/[0.08] ring-4 ring-primary/15'
                              : zipFile
                                ? 'border-primary/40 bg-primary/[0.04]'
                                : 'border-border-strong bg-surface/40 hover:border-primary/40 hover:bg-primary/[0.03]',
                          )}
                        >
                          <input type="file" accept=".zip,application/zip" className="sr-only" onChange={(e) => void handleZipSelected(e.target.files?.[0] || null)} />
                          {zipFile ? <FileArchive className="size-8 text-primary" /> : <UploadCloud className={cn('size-8', zipDragging ? 'text-primary' : 'text-muted-foreground')} />}
                          <p className="mt-3 text-sm font-medium">
                            {detectingZip ? 'Inspecting archive & auto-detecting framework…' : zipDragging ? 'Release to drop ZIP archive' : zipFile ? zipFile.name : 'Drag & drop or click to select a ZIP archive'}
                          </p>
                          <p className="mt-1 text-xs text-muted-foreground">
                            {zipFile
                              ? `${(zipFile.size / 1024 / 1024).toFixed(2)} MB selected · drop or click to replace`
                              : 'Up to 512 MB. Auto-detects Laravel, Next.js, React, Vue.js, Node, Python, Go & startup commands.'}
                          </p>
                        </label>
                        {detectedArchive ? (
                          <div className="rounded-xl border border-success/30 bg-success/[0.05] p-3.5 text-xs">
                            <div className="flex flex-wrap items-center gap-2">
                              <Badge variant="success">Auto-detected: {detectedArchive.framework || detectedArchive.runtime}</Badge>
                              {detectedArchive.package_manager ? <Badge variant="secondary">{detectedArchive.package_manager}</Badge> : null}
                              {detectedArchive.default_port ? <Badge variant="secondary" className="font-mono">port :{detectedArchive.default_port}</Badge> : null}
                            </div>
                            <div className="mt-2 grid gap-1 text-muted-foreground sm:grid-cols-2">
                              {detectedArchive.build_command ? <p>Build: <code className="font-mono text-foreground">{detectedArchive.build_command}</code></p> : null}
                              {detectedArchive.start_command ? <p>Start: <code className="font-mono text-foreground">{detectedArchive.start_command}</code></p> : null}
                              {detectedArchive.output_directory ? <p>Output: <code className="font-mono text-foreground">{detectedArchive.output_directory}</code></p> : null}
                              {detectedArchive.entrypoint ? <p>Entry: <code className="font-mono text-foreground">{detectedArchive.entrypoint}</code></p> : null}
                            </div>
                          </div>
                        ) : null}
                        {method === 'local' ? <p className="mt-2 text-xs text-muted-foreground">You can also leave this empty and deploy later with <code className="rounded bg-surface-2 px-1.5 py-0.5 font-mono">cloudctl deploy</code> from your machine.</p> : null}
                      </div>
                    ) : null}
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader><CardTitle className="flex items-center gap-2"><Settings2 className="size-4 text-primary" /> Build &amp; startup</CardTitle><CardDescription>Override commands only when your project needs something different from the runtime defaults.</CardDescription></CardHeader>
                  <CardContent className="grid gap-4 sm:grid-cols-2">
                    {['dockerfile', 'docker_compose'].includes(method) || !isNativeRuntime ? (
                      <>
                        {method === 'dockerfile' ? <Field label="Dockerfile path" htmlFor="dockerfile_path" hint="Relative to the repository root."><Input id="dockerfile_path" placeholder="Dockerfile" {...register('dockerfile_path')} /></Field> : null}
                        {method === 'docker_compose' ? (
                          <>
                            <Field label="Compose file" htmlFor="compose_file"><Input id="compose_file" placeholder="docker-compose.yml" {...register('compose_file')} /></Field>
                            <Field label="Primary service" htmlFor="service_name" hint="Leave empty to use the first service in the compose file."><Input id="service_name" placeholder="web" {...register('service_name')} /></Field>
                          </>
                        ) : null}
                      </>
                    ) : null}

                    {['node', 'next', 'react', 'vue', 'python', 'django', 'fastapi', 'flask', 'go'].includes(baseRuntime) || method === 'dockerfile' || method === 'image' ? (
                      <>
                        {['node', 'next', 'react', 'vue'].includes(baseRuntime) ? (
                          <Field label="Package manager" htmlFor="package_manager">
                            <NativeSelect id="package_manager" {...register('package_manager')}>
                              <option value="auto">Auto-detect from lockfile</option><option value="npm">npm</option><option value="pnpm">pnpm</option><option value="yarn">yarn</option>
                            </NativeSelect>
                          </Field>
                        ) : null}
                        {!['node', 'next', 'react', 'vue', 'static', 'laravel', 'php'].includes(baseRuntime) || method === 'dockerfile' || method === 'image' ? (
                          <Field label="Build command" htmlFor="build_command" hint={baseRuntime === 'go' ? 'Default: CGO_ENABLED=0 GOOS=linux go build -o /out/app .' : 'Run inside the isolated Docker build environment.'} error={errors.build_command?.message}>
                            <Input id="build_command" placeholder={baseRuntime === 'go' ? 'go build -o /out/app ./cmd/server' : 'e.g. npm run build'} {...register('build_command')} />
                          </Field>
                        ) : null}
                        {['react', 'vue', 'next'].includes(values.runtime) ? (
                          <Field label="Build output directory" htmlFor="output_directory" hint="React/Vue/Vite: dist (or build for CRA). Next.js serves the full build and ignores this."><Input id="output_directory" placeholder="dist" {...register('output_directory')} /></Field>
                        ) : null}
                      </>
                    ) : null}

                    {!['static', 'react', 'vue'].includes(values.runtime) ? (
                      <Field label="Start command" htmlFor="start_command" hint="Executed inside the container. Leave empty to auto-detect from your project files. Use {{PORT}} for the app port." className="sm:col-span-2" error={errors.start_command?.message}>
                        <Input id="start_command" className="font-mono text-[12.5px]" placeholder={baseRuntime === 'next' ? 'npm run start -- -p {{PORT}} -H 0.0.0.0 (auto-detected)' : baseRuntime === 'node' ? 'npm run start (auto-detected)' : isBotPreset ? 'python bot.py (auto-detected)' : 'Auto-detected from framework'} {...register('start_command')} />
                      </Field>
                    ) : null}

                    {['laravel', 'php'].includes(values.runtime) ? (
                      <div className="grid gap-2.5 sm:col-span-2 sm:grid-cols-3">
                        {[
                          { key: 'migrations' as const, label: 'Run migrations', hint: 'php artisan migrate --force on boot' },
                          { key: 'queue_worker' as const, label: 'Queue worker', hint: 'php artisan queue:work in background' },
                          { key: 'scheduler' as const, label: 'Scheduler', hint: 'php artisan schedule:work in background' },
                        ].map((item) => (
                          <label key={item.key} className="flex cursor-pointer items-start gap-3 rounded-xl border border-border bg-surface/50 p-3.5">
                            <Switch checked={Boolean(values[item.key])} onCheckedChange={(v) => setValue(item.key, v)} />
                            <span><span className="block text-[13px] font-medium">{item.label}</span><span className="mt-0.5 block text-[11.5px] leading-snug text-muted-foreground">{item.hint}</span></span>
                          </label>
                        ))}
                      </div>
                    ) : null}

                    {['react', 'vue', 'static'].includes(values.runtime) ? (
                      <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3.5 sm:col-span-2">
                        <span><span className="block text-[13px] font-medium">SPA fallback routing</span><span className="block text-xs text-muted-foreground">Serve index.html for unknown paths (React Router / Vue Router). Disable for multi-page static sites.</span></span>
                        <Switch checked={Boolean(values.spa_fallback)} onCheckedChange={(v) => setValue('spa_fallback', v)} />
                      </label>
                    ) : null}

                    <Field label="Container port" htmlFor="port" required error={errors.port?.message} hint="The port your app listens on inside the container. Traefik routes domains to it."><Input id="port" type="number" {...register('port')} /></Field>
                    <Field label="Public HTTP port (optional)" htmlFor="host_port" error={errors.host_port?.message} hint={values.expose_host_port !== false ? 'Direct access on http://<vps-ip>:<port>. Leave empty to auto-assign a random free port.' : 'Direct host port is disabled — traffic is routed only through Traefik domains.'}><Input id="host_port" type="number" min={1024} max={65535} disabled={values.expose_host_port === false} placeholder={values.expose_host_port !== false ? 'Auto (random 10000-19999)' : 'Closed (Traefik only)'} {...register('host_port')} /></Field>
                    <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface/50 p-3.5 sm:col-span-2">
                      <span>
                        <span className="block text-[13px] font-medium">Expose direct public HTTP port</span>
                        <span className="block text-xs text-muted-foreground">Publishes <code className="font-mono text-[11px]">http://&lt;vps-ip&gt;:&lt;port&gt;</code> for quick testing or Cloudflare Tunnel. Turn off to allow traffic only through Traefik domains.</span>
                      </span>
                      <Switch checked={values.expose_host_port !== false} onCheckedChange={(v) => setValue('expose_host_port', v)} />
                    </label>
                    <Field label="Health check path" htmlFor="health_path" error={errors.health_path?.message} hint="HTTP path checked from inside the container. Leave empty for Telegram/Discord bots and background workers that do not listen on HTTP."><Input id="health_path" placeholder="/ (leave empty for bots/workers)" {...register('health_path')} /></Field>
                    <Field label="Health check grace period (seconds)" htmlFor="grace" error={errors.health_check_grace_seconds?.message} hint="How long to wait for the app to become healthy before failing the deployment."><Input id="grace" type="number" {...register('health_check_grace_seconds')} /></Field>
                    <Field label="Working directory" htmlFor="working_directory" error={errors.working_directory?.message} hint="Optional absolute path inside the container, e.g. /app."><Input id="working_directory" placeholder="/app" {...register('working_directory')} /></Field>
                    <label className="flex items-center gap-3 rounded-xl border border-border bg-surface/50 p-3.5 sm:col-span-2">
                      <input type="checkbox" className="size-4 accent-[var(--primary)]" {...register('no_cache')} />
                      <span><span className="block text-[13px] font-medium">Build without Docker cache</span><span className="block text-xs text-muted-foreground">Slower, but guarantees fresh dependencies. Recommended after dependency changes.</span></span>
                    </label>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2"><Puzzle className="size-4 text-primary" /> Add-ons</CardTitle>
                    <CardDescription>Install extra system tools into the runtime image at build time. Great for media bots and headless-browser web apps.</CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    {addonsSupported ? (
                      <>
                        <AddonPicker addons={addonCatalog} selected={selectedAddons} onChange={(next) => setValue('addons', next)} loading={addonsQuery.isLoading} />
                        <div className="rounded-xl border border-border bg-surface/50 px-3.5 py-3 text-[12px] leading-relaxed text-muted-foreground">
                          Add-ons are baked into the image during the Docker build and reapplied on every deploy.{values.runtime === 'auto' ? ' With Auto-detect, they are applied only when the detected runtime is a bot or server app (Node.js, Next.js, Python, Laravel/PHP, Go).' : ''} Headless browsers ship with Docker-safe flags: Puppeteer and whatsapp-web.js pick up <code className="font-mono">PUPPETEER_EXECUTABLE_PATH</code> automatically; for Playwright Chromium pass <code className="font-mono">executablePath: process.env.CHROME_BIN</code>. Firefox automation can launch <code className="font-mono">FIREFOX_BIN</code> with <code className="font-mono">MOZ_HEADLESS=1</code>.
                        </div>
                        {hasBrowserAddon && Number(values.memory_limit_mb) < 1024 ? (
                          <div className="rounded-xl border border-warning/25 bg-warning/[0.05] px-3.5 py-3 text-[12px] leading-relaxed text-warning">
                            Headless browsers usually need at least 1 GB RAM. The current memory limit is {values.memory_limit_mb} MB — raise it under Resource limits on step 3.
                          </div>
                        ) : null}
                      </>
                    ) : (
                      <div className="rounded-xl border border-dashed border-border px-4 py-4 text-[12.5px] leading-relaxed text-muted-foreground">
                        {['image', 'dockerfile', 'docker_compose'].includes(method)
                          ? 'Custom Dockerfile, Compose and prebuilt image projects install their own system packages. Choose a Cloud Panel runtime (Node.js, Python, PHP, Go or a bot preset) to use add-ons.'
                          : 'Add-ons are available for bot and server runtimes (Node.js, Next.js, Python, Django, FastAPI, Flask, Laravel, PHP, Go). Static, React and Vue sites are served as prebuilt files and cannot run system tools.'}
                      </div>
                    )}
                  </CardContent>
                </Card>
              </>
            ) : null}

            {step === 3 ? (
              <>
                <Card>
                  <CardHeader><CardTitle className="flex items-center gap-2"><Cpu className="size-4 text-primary" /> Resource limits</CardTitle><CardDescription>CPU and memory are enforced by Docker cgroups. Storage limits are tracked and alerted on the node.</CardDescription></CardHeader>
                  <CardContent className="grid gap-4 sm:grid-cols-3">
                    <Field label="CPU limit (vCPU)" htmlFor="cpu_limit" error={errors.cpu_limit?.message}><Input id="cpu_limit" type="number" step="0.1" min="0.1" {...register('cpu_limit')} /></Field>
                    <Field label="Memory limit (MB)" htmlFor="memory_limit_mb" error={errors.memory_limit_mb?.message}><Input id="memory_limit_mb" type="number" min="64" step="64" {...register('memory_limit_mb')} /></Field>
                    <Field label="Storage limit (MB)" htmlFor="storage_limit_mb" error={errors.storage_limit_mb?.message}><Input id="storage_limit_mb" type="number" min="128" step="128" {...register('storage_limit_mb')} /></Field>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader><CardTitle>Environment variables</CardTitle><CardDescription>Injected at container start. Secret values are encrypted in the database and masked in API responses.</CardDescription></CardHeader>
                  <CardContent className="space-y-2.5">
                    {botTokenKey ? (
                      <div className="rounded-xl border border-primary/25 bg-primary/[0.04] p-3.5">
                        <Field
                          label={`${botTokenKey} — bot token`}
                          htmlFor="bot-token"
                          hint={`Optional now — saved encrypted as a secret environment variable named ${botTokenKey} and injected into the bot at runtime. Leave empty to configure it later under Environment.`}
                        >
                          <PasswordInput
                            id="bot-token"
                            value={botToken}
                            onChange={(e) => setBotToken(e.target.value)}
                            placeholder={botTokenKey === 'DISCORD_TOKEN' ? 'Paste the bot token from the Discord Developer Portal' : 'Paste the bot token from @BotFather'}
                            autoComplete="off"
                          />
                        </Field>
                      </div>
                    ) : null}
                    {envFields.length === 0 ? <p className="rounded-xl border border-dashed border-border px-4 py-5 text-center text-[13px] text-muted-foreground">No variables yet. Add APP_KEY, API tokens or feature flags — you can also add them after creating the project.</p> : null}
                    {envFields.map((field, index) => (
                      <div key={field.id} className="grid gap-2 sm:grid-cols-[1fr_1.4fr_auto_auto]">
                        <Input placeholder="KEY_NAME" className="font-mono text-[12.5px]" {...register(`environment_variables.${index}.key`)} />
                        <Input placeholder="value" className="font-mono text-[12.5px]" {...register(`environment_variables.${index}.value`)} />
                        <label className="flex items-center gap-2 rounded-lg border border-border bg-surface px-3 text-xs text-muted-foreground">
                          <input type="checkbox" className="size-3.5 accent-[var(--primary)]" {...register(`environment_variables.${index}.is_secret`)} /> Secret
                        </label>
                        <Button type="button" variant="ghost" size="icon" onClick={() => removeEnv(index)} aria-label="Remove variable"><Trash2 /></Button>
                      </div>
                    ))}
                    <Button type="button" variant="secondary" size="sm" onClick={() => appendEnv({ key: '', value: '', is_secret: false })}><Plus /> Add variable</Button>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader>
                    <CardTitle className="flex items-center gap-2"><Globe2 className="size-4 text-primary" /> Public domain &amp; launch</CardTitle>
                    <CardDescription>Make the app reachable on the internet with automatic Let&apos;s Encrypt HTTPS.</CardDescription>
                  </CardHeader>
                  <CardContent className="grid gap-4 sm:grid-cols-2">
                    <Field label="Custom domain (optional)" htmlFor="domain" hint="Leave empty to use an auto-generated HTTPS domain on deploy, or enter your own domain / Cloudflare hostname." className="sm:col-span-2">
                      <Input id="domain" className="font-mono text-[12.5px]" placeholder="app.example.com" {...register('domain')} />
                    </Field>
                    {values.domain?.trim() ? (
                      <div className="grid gap-2.5 sm:col-span-2 sm:grid-cols-2">
                        <button
                          type="button"
                          onClick={() => setValue('domain_protocol', 'https')}
                          className={cn('flex items-start gap-2.5 rounded-xl border p-3 text-left transition-all', (values.domain_protocol ?? 'https') === 'https' ? 'border-primary bg-primary/[0.06]' : 'border-border bg-surface/50 hover:border-border-strong')}
                        >
                          <Lock className="mt-0.5 size-4 shrink-0 text-success" />
                          <span>
                            <span className="block text-xs font-semibold">HTTPS (Auto SSL)</span>
                            <span className="block text-[11px] text-muted-foreground">Let&apos;s Encrypt + HTTPS redirect. Best for direct domains &amp; Cloudflare Full (Strict).</span>
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setValue('domain_protocol', 'http')}
                          className={cn('flex items-start gap-2.5 rounded-xl border p-3 text-left transition-all', values.domain_protocol === 'http' ? 'border-primary bg-primary/[0.06]' : 'border-border bg-surface/50 hover:border-border-strong')}
                        >
                          <Unlock className="mt-0.5 size-4 shrink-0 text-warning" />
                          <span>
                            <span className="block text-xs font-semibold">HTTP only (Cloudflare / Proxy)</span>
                            <span className="block text-[11px] text-muted-foreground">No HTTPS redirect loop. Use for Cloudflare Flexible SSL or external reverse proxy.</span>
                          </span>
                        </button>
                      </div>
                    ) : !isBotPreset ? (
                      <label className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface-2/40 p-3.5 sm:col-span-2">
                        <span>
                          <span className="block text-[13px] font-medium">Auto-generate HTTPS domain on deploy</span>
                          <span className="block text-xs leading-relaxed text-muted-foreground">
                            {settings?.default_domain
                              ? <>Creates <code className="font-mono text-[11px]">https://&lt;slug&gt;.{settings.default_domain}</code> automatically with Let&apos;s Encrypt SSL when deployment completes.</>
                              : <>Creates an automatic <code className="font-mono text-[11px]">https://&lt;slug&gt;.&lt;ip&gt;.sslip.io</code> domain (or uses your Settings default domain) when deployment completes.</>}
                          </span>
                        </span>
                        <Switch checked={values.auto_domain !== false} onCheckedChange={(v) => setValue('auto_domain', v)} />
                      </label>
                    ) : null}
                    <label className="flex items-start gap-3 rounded-xl border border-border bg-surface-2/40 p-3.5 sm:col-span-2">
                      <input type="checkbox" className="mt-0.5 size-4 accent-[var(--primary)]" {...register('deploy_now')} />
                      <span>
                        <span className="block text-[13px] font-medium">Deploy immediately after creating</span>
                        <span className="block text-xs leading-relaxed text-muted-foreground">Builds the image and starts the container right away. When deployment finishes, connect a domain if you did not enter one here. Clear this to create a draft first.</span>
                      </span>
                    </label>
                  </CardContent>
                </Card>

                <Card>
                  <CardHeader><CardTitle>Placement &amp; protection</CardTitle><CardDescription>Choose where the project runs and how it should be protected.</CardDescription></CardHeader>
                  <CardContent className="grid gap-4 sm:grid-cols-2">
                    <Field label="Node" htmlFor="node_id" hint="Auto-select picks the least loaded healthy web/general node. Unhealthy nodes are never used." className="sm:col-span-2">
                      <NativeSelect id="node_id" {...register('node_id')}>
                        <option value="">Auto-select a healthy node</option>
                        {nodes.map((n) => <option key={n.id} value={n.id} disabled={n.status !== 'online' || n.maintenance_mode}>{n.name} — {n.maintenance_mode ? 'maintenance' : n.status}{n.location ? ` · ${n.location}` : ''}</option>)}
                      </NativeSelect>
                    </Field>
                    <Field label="Scheduled backups" htmlFor="backup_schedule" hint="Backups are stored outside the project container.">
                      <NativeSelect id="backup_schedule" {...register('backup_schedule')}>
                        <option value="">Manual only</option><option value="hourly">Every hour</option><option value="every_6_hours">Every 6 hours</option><option value="daily">Daily</option><option value="weekly">Weekly</option>
                      </NativeSelect>
                    </Field>
                    <Field label="Backup retention (days)" htmlFor="backup_retention_days" error={errors.backup_retention_days?.message}><Input id="backup_retention_days" type="number" min="1" max="365" {...register('backup_retention_days')} /></Field>
                    {!nodes.some((n) => n.status === 'online' && !n.maintenance_mode) ? (
                      <div className="rounded-xl border border-warning/25 bg-warning/[0.05] p-3.5 text-[12.5px] leading-relaxed text-warning sm:col-span-2">
                        No healthy nodes are available right now. You can still create the project as a draft, but deployments will wait until a node agent comes online.
                      </div>
                    ) : null}
                  </CardContent>
                </Card>
              </>
            ) : null}
          </div>

          {/* Summary sidebar */}
          <div className="space-y-4 xl:sticky xl:top-24 xl:self-start">
            <Card className="overflow-hidden">
              <div className="relative border-b border-border bg-surface-2/50 p-5">
                <div className="relative flex items-center gap-3">
                  <RuntimeMark runtime={values.runtime} className="size-11 rounded-xl" />
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold">{values.name || 'Untitled project'}</p>
                    <p className="truncate text-xs text-muted-foreground">{DEPLOYMENT_METHODS.find((m) => m.value === method)?.label}</p>
                  </div>
                </div>
              </div>
              <CardContent className="space-y-3 p-5 pt-5 text-[13px]">
                <div className="flex justify-between gap-3"><span className="text-muted-foreground">Runtime</span><span className="text-right font-medium">{values.runtime === 'auto' ? 'Auto-detect' : selectedTemplate?.name || values.runtime}{values.runtime_version ? ` ${values.runtime_version}` : ''}</span></div>
                <div className="flex justify-between gap-3"><span className="text-muted-foreground">Container port</span><span className="font-mono">{values.port || '—'}</span></div>
                <div className="flex justify-between gap-3"><span className="text-muted-foreground">Direct URL</span><span className="font-mono text-[11.5px]">{values.expose_host_port !== false ? `http://${nodes.find((n) => n.id === values.node_id)?.labels?.public_ip || 'your-vps-ip'}:${values.host_port || 'auto'}` : 'Closed (Traefik only)'}</span></div>
                <div className="flex justify-between gap-3"><span className="text-muted-foreground">Resources</span><span className="text-right font-medium">{values.cpu_limit} vCPU · {values.memory_limit_mb} MB</span></div>
                <div className="flex justify-between gap-3"><span className="text-muted-foreground">Health check</span><span className="text-right font-mono">{values.health_path ? values.health_path : isBotPreset ? 'Process stability' : 'Process stability (no HTTP)'}</span></div>
                {selectedAddons.length > 0 ? <div className="flex justify-between gap-3"><span className="shrink-0 text-muted-foreground">Add-ons</span><span className="text-right font-medium">{selectedAddons.map((addonId) => addonLabel(addonCatalog, addonId)).join(', ')}</span></div> : null}
                <div className="flex justify-between gap-3"><span className="text-muted-foreground">Node</span><span className="text-right font-medium">{nodes.find((n) => n.id === values.node_id)?.name || 'Auto-select'}</span></div>
                {method === 'image' ? <Badge variant="info" className="w-fit">Prebuilt image — no build step</Badge> : null}
                {['zip', 'local'].includes(method) ? <Badge variant={zipFile ? 'success' : 'warning'} className="w-fit">{zipFile ? `Archive: ${zipFile.name}` : 'Archive not attached yet'}</Badge> : null}
                {values.runtime === 'laravel' ? <Badge variant="purple" className="w-fit">PHP-FPM + Nginx + Composer</Badge> : null}
              </CardContent>
            </Card>

            <div className="flex flex-col gap-2">
              {step > 1 ? <Button type="button" variant="secondary" onClick={() => setStep((s) => s - 1)}><ArrowLeft /> Previous step</Button> : null}
              {step < 3 ? (
                <Button key="continue" type="button" onClick={() => void next()}>Continue <ArrowRight /></Button>
              ) : (
                <Button key="submit" type="submit" size="lg" loading={submitting}><Rocket /> {values.deploy_now ? 'Create & deploy' : 'Create project'}</Button>
              )}
              <Button type="button" variant="ghost" asChild><Link href="/projects">Cancel</Link></Button>
            </div>
            <p className="px-2 text-center text-[11.5px] leading-relaxed text-muted-foreground">{values.deploy_now ? 'The first deployment starts as soon as the project is created. Live logs are on the project page.' : 'Nothing is built until you trigger the first deployment.'}{values.domain?.trim() ? ` Domain: ${normalizeDomain(values.domain)}` : ''}</p>
          </div>
        </div>
      </form>
    </div>
  );
}
