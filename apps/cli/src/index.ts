#!/usr/bin/env node
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import archiver from 'archiver';

const VERSION = '1.0.0';

const C = {
  reset: '\x1b[0m', bold: '\x1b[1m', dim: '\x1b[2m', purple: '\x1b[38;5;141m', green: '\x1b[32m', red: '\x1b[31m',
  yellow: '\x1b[33m', cyan: '\x1b[36m', gray: '\x1b[90m',
};

const DEFAULT_IGNORE = [
  '.git', '.gitignore', 'node_modules', 'vendor', '.env', '.env.*', '!.env.example', 'dist', 'build', '.next', '.nuxt',
  '__pycache__', '*.pyc', '.venv', 'venv', 'coverage', '.turbo', '.cache', '*.log', 'tmp', '.DS_Store', 'Thumbs.db', '.cloudctlignore',
];

const VALUE_FLAGS = new Set(['project', 'dir', 'tail', 'port', 'dns-mode', 'account', 'zone', 'target', 'token', 'email', 'password', 'type', 'runtime', 'name', 'health-path', 'redirection', 'interval', 'addons']);

type ParsedArgs = { positionals: string[]; flags: Record<string, string | boolean> };

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      if (eq > -1) {
        flags[token.slice(2, eq)] = token.slice(eq + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (VALUE_FLAGS.has(key) && next !== undefined && !next.startsWith('--')) {
          flags[key] = next;
          i += 1;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(token);
    }
  }
  return { positionals, flags };
}

function flagString(flags: Record<string, string | boolean>, key: string): string | undefined {
  const value = flags[key];
  return typeof value === 'string' ? value : undefined;
}

// ---- Config -----------------------------------------------------------------

type Config = { url: string; token: string };

function configPath(): string {
  return process.env.CLOUDCTL_CONFIG || path.join(os.homedir(), '.cloudctl', 'config.json');
}

async function loadConfig(): Promise<Config> {
  try {
    const raw = await fsp.readFile(configPath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<Config>;
    return {
      url: (process.env.CLOUDCTL_URL || parsed.url || '').replace(/\/+$/, ''),
      token: process.env.CLOUDCTL_TOKEN || parsed.token || '',
    };
  } catch {
    return { url: (process.env.CLOUDCTL_URL || '').replace(/\/+$/, ''), token: process.env.CLOUDCTL_TOKEN || '' };
  }
}

async function saveConfig(config: Config): Promise<void> {
  const file = configPath();
  await fsp.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fsp.writeFile(file, JSON.stringify(config, null, 2), { mode: 0o600 });
  try {
    await fsp.chmod(file, 0o600);
  } catch {
    // Windows does not support POSIX modes; ignore.
  }
}

// ---- HTTP -------------------------------------------------------------------

class CliError extends Error {
  constructor(message: string, public status = 0) {
    super(message);
  }
}

type ApiEnvelope<T> = { data: T; message?: string };

async function api<T = unknown>(method: string, apiPath: string, options: { body?: unknown; formData?: FormData; config?: Config; raw?: boolean } = {}): Promise<T> {
  const config = options.config || (await loadConfig());
  if (!config.url) throw new CliError('Not logged in. Run: cloudctl login <panel-url>');
  if (!config.token) throw new CliError('No API token configured. Run: cloudctl login <panel-url>');
  const headers: Record<string, string> = { Authorization: `Bearer ${config.token}`, Accept: 'application/json' };
  let body: BodyInit | undefined;
  if (options.formData) body = options.formData;
  else if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  let response: Response;
  try {
    response = await fetch(`${config.url}${apiPath}`, { method, headers, body });
  } catch (error) {
    throw new CliError(`Unable to reach ${config.url}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const isJson = (response.headers.get('content-type') || '').includes('application/json');
  const payload = response.status === 204 ? null : isJson ? await response.json().catch(() => null) : await response.text();
  if (!response.ok) {
    const p = payload as { message?: string; errors?: Record<string, string[]> } | null;
    const detail = p?.errors ? Object.values(p.errors).flat()[0] : undefined;
    throw new CliError(detail || p?.message || `Request failed with HTTP ${response.status}`, response.status);
  }
  if (options.raw) return payload as T;
  return ((payload as ApiEnvelope<T> | null)?.data ?? payload) as T;
}

// ---- Interactive login ------------------------------------------------------

async function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input, output });
  try {
    return (await rl.question(question)).trim();
  } finally {
    rl.close();
  }
}

async function askHidden(question: string): Promise<string> {
  if (!input.isTTY) {
    return ask(question);
  }
  output.write(question);
  return new Promise((resolve) => {
    const wasRaw = input.isRaw;
    input.setRawMode(true);
    input.resume();
    input.setEncoding('utf8');
    let value = '';
    const finish = (result: string) => {
      input.removeListener('data', onData);
      input.setRawMode(Boolean(wasRaw));
      input.pause();
      output.write('\n');
      resolve(result);
    };
    const onData = (char: string) => {
      if (char === '\r' || char === '\n') finish(value);
      else if (char === '\u0003') { output.write('\n'); process.exit(130); }
      else if (char === '\u007f' || char === '\b') { value = value.slice(0, -1); }
      else if (char >= ' ') { value += char; output.write('*'); }
    };
    input.on('data', onData);
  });
}

function parseSetCookies(headers: Headers): Map<string, { value: string; raw: string }> {
  const cookies = new Map<string, { value: string; raw: string }>();
  const list = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : (headers.get('set-cookie') ? [headers.get('set-cookie') as string] : []);
  for (const header of list) {
    const first = header.split(';')[0];
    const eq = first.indexOf('=');
    if (eq > 0) cookies.set(first.slice(0, eq).trim(), { value: first.slice(eq + 1).trim(), raw: first.trim() });
  }
  return cookies;
}

async function interactiveLogin(baseUrl: string, presetToken?: string, presetEmail?: string, presetPassword?: string): Promise<void> {
  const url = baseUrl.replace(/\/+$/, '');
  if (!/^https?:\/\//.test(url)) throw new CliError('Panel URL must start with http:// or https://');
  if (presetToken) {
    await saveConfig({ url, token: presetToken });
    try {
      const me = await api<{ user: { email: string } }>('GET', '/api/auth/me');
      console.log(`${C.green}✓${C.reset} Authenticated as ${C.bold}${me.user.email}${C.reset} at ${url}`);
    } catch (error) {
      await fsp.rm(configPath(), { force: true });
      throw error;
    }
    return;
  }

  const email = presetEmail || (await ask('Email: '));
  const password = presetPassword || (await askHidden('Password: '));

  const jar = new Map<string, { value: string; raw: string }>();
  const cookieHeader = () => Array.from(jar.values()).map((c) => c.raw).join('; ');
  const absorb = (res: Response) => { for (const [name, cookie] of parseSetCookies(res.headers)) jar.set(name, cookie); };

  // 1. CSRF cookie for Sanctum SPA authentication.
  let res = await fetch(`${url}/sanctum/csrf-cookie`, { headers: { Accept: 'application/json' } });
  absorb(res);
  const xsrf = () => decodeURIComponent(jar.get('XSRF-TOKEN')?.value || '').replace(/^"|"$/g, '');
  const postWeb = async (endpoint: string, body: unknown) => {
    res = await fetch(`${url}${endpoint}`, {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Cookie: cookieHeader(), 'X-XSRF-TOKEN': xsrf(), Origin: url, Referer: `${url}/` },
      body: JSON.stringify(body),
    });
    absorb(res);
    return { ok: res.ok, status: res.status, json: (await res.json().catch(() => ({}))) as Record<string, unknown> };
  };

  // 2. Password login (returns a 2FA challenge when enabled).
  let login = await postWeb('/api/auth/login', { email, password, remember: false });
  if (!login.ok) {
    const json = login.json as { message?: string; errors?: Record<string, string[]> };
    throw new CliError(Object.values(json.errors || {})[0]?.[0] || json.message || 'Login failed.');
  }
  let data = (login.json.data || {}) as { two_factor_required?: boolean; challenge?: string };
  if (data.two_factor_required && data.challenge) {
    const code = await ask('Two-factor code (or recovery code): ');
    const challenge = await postWeb('/api/auth/two-factor-challenge', { challenge: data.challenge, code });
    if (!challenge.ok) {
      const json = challenge.json as { message?: string; errors?: Record<string, string[]> };
      throw new CliError(Object.values(json.errors || {})[0]?.[0] || json.message || 'Two-factor verification failed.');
    }
    if (jar.has('XSRF-TOKEN')) {
      res = await fetch(`${url}/sanctum/csrf-cookie`, { headers: { Accept: 'application/json', Cookie: cookieHeader() } });
      // Some session drivers rotate the XSRF token on login; refresh the cookie if the server sent a new one.
      const rotated = parseSetCookies(res.headers);
      for (const [name, cookie] of rotated) if (name === 'XSRF-TOKEN') jar.set(name, cookie);
    }
  }

  // 3. Mint a personal API token to store locally.
  res = await fetch(`${url}/sanctum/csrf-cookie`, { headers: { Accept: 'application/json', Cookie: cookieHeader() } });
  absorb(res);
  res = await fetch(`${url}/api/tokens`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json', Cookie: cookieHeader(), 'X-XSRF-TOKEN': xsrf(), Origin: url, Referer: `${url}/` },
    body: JSON.stringify({ name: `cloudctl — ${os.hostname()}`, abilities: ['*'] }),
  });
  const tokenJson = (await res.json().catch(() => ({}))) as { data?: { token?: string }; message?: string };
  if (!res.ok || !tokenJson.data?.token) throw new CliError(tokenJson.message || 'Signed in, but could not create an API token for the CLI.');
  await saveConfig({ url, token: tokenJson.data.token });

  // 4. Sign the browser session out; the CLI only keeps the personal token.
  await fetch(`${url}/api/auth/logout`, { method: 'POST', headers: { Accept: 'application/json', 'X-XSRF-TOKEN': xsrf(), Origin: url, Referer: `${url}/`, Authorization: `Bearer ${tokenJson.data.token}` } }).catch(() => undefined);
  console.log(`${C.green}✓${C.reset} Logged in to ${C.bold}${url}${C.reset}. API token saved to ${configPath()}`);
}

// ---- Project helpers --------------------------------------------------------

type ProjectRow = { id: string; name: string; slug: string; status: string; runtime: string; deployment_method: string; port: number; addons?: string[]; node?: { name: string } | null; latest_deployment?: { status: string; number: number } | null };

async function listProjects(search?: string): Promise<ProjectRow[]> {
  const q = new URLSearchParams({ per_page: '50' });
  if (search) q.set('search', search);
  const res = await api<{ data: ProjectRow[] }>('GET', `/api/projects?${q.toString()}`).catch(async () => api<ProjectRow[]>('GET', `/api/projects?${q.toString()}`));
  return Array.isArray(res) ? res : res.data;
}

async function findProject(ref?: string): Promise<ProjectRow> {
  const projects = await listProjects(ref);
  if (ref) {
    const needle = ref.toLowerCase();
    const match = projects.find((p) => p.id === ref || p.slug.toLowerCase() === needle || p.name.toLowerCase() === needle);
    if (match) return match;
    // search=name may not match by id prefix; fetch all when a UUID-ish argument is passed.
    const all = await listProjects();
    const fallback = all.find((p) => p.id === ref || p.slug.toLowerCase() === needle || p.name.toLowerCase() === needle || p.slug.toLowerCase().startsWith(needle));
    if (fallback) return fallback;
    throw new CliError(`Project "${ref}" was not found. Run "cloudctl status" to list projects.`);
  }
  const cwd = path.basename(process.cwd());
  const all = await listProjects();
  const needle = cwd.toLowerCase();
  const match = all.find((p) => p.slug.toLowerCase() === needle || p.name.toLowerCase() === needle || p.slug.toLowerCase() === needle.replace(/[^a-z0-9]+/g, '-'));
  if (!match) throw new CliError(`No project matches this folder ("${cwd}"). Pass --project <name|id> or create one in the dashboard first.`);
  return match;
}

// ---- Local packaging & ignore rules -----------------------------------------

function globToRegex(pattern: string): RegExp {
  let re = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') { re += '.*'; i += 1; }
      else re += '[^/]*';
    } else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

type IgnoreRule = { negated: boolean; regex: RegExp; dirOnly: boolean };

async function loadIgnoreRules(root: string, includeEnv: boolean): Promise<IgnoreRule[]> {
  const patterns = DEFAULT_IGNORE.filter((p) => includeEnv || (p !== '.env' && p !== '.env.*' && p !== '!.env.example'));
  let extra: string[] = [];
  try {
    extra = (await fsp.readFile(path.join(root, '.cloudctlignore'), 'utf8')).split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  } catch {
    // optional file
  }
  const rules: IgnoreRule[] = [];
  for (const raw of [...patterns, ...extra]) {
    let pattern = raw;
    const negated = pattern.startsWith('!');
    if (negated) pattern = pattern.slice(1);
    const dirOnly = pattern.endsWith('/');
    pattern = pattern.replace(/\/+$/, '').replace(/^\.\//, '').replace(/^\/+/, '');
    if (!pattern) continue;
    const anchored = pattern.includes('/') || raw.startsWith('/') || raw.startsWith('./');
    // A pattern without a slash matches at any depth (like gitignore).
    const body = pattern.split('/').map((seg) => globToRegex(seg).source.replace(/^\^/, '').replace(/\$$/, '')).join('/');
    rules.push({ negated, dirOnly, regex: new RegExp(anchored ? `^${body}$` : `(^|/)${body}$`) });
  }
  return rules;
}

function isIgnored(relPath: string, isDir: boolean, rules: IgnoreRule[]): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) {
      // A directory-only rule also ignores everything inside that directory.
      const dirMatch = rule.regex.test(relPath);
      if (dirMatch) ignored = !rule.negated;
      continue;
    }
    if (rule.regex.test(relPath)) ignored = !rule.negated;
  }
  return ignored;
}

async function collectFiles(root: string, rules: IgnoreRule[]): Promise<{ rel: string; abs: string; size: number }[]> {
  const files: { rel: string; abs: string; size: number }[] = [];
  const walk = async (dir: string, relDir: string) => {
    const entries = await fsp.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      const abs = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (isIgnored(rel, true, rules)) continue;
        await walk(abs, rel);
      } else if (entry.isFile()) {
        if (isIgnored(rel, false, rules)) continue;
        const stat = await fsp.stat(abs);
        files.push({ rel, abs, size: stat.size });
      }
    }
  };
  await walk(root, '');
  return files;
}

async function createZip(root: string, rules: IgnoreRule[]): Promise<{ buffer: Buffer; files: number; bytes: number }> {
  const files = await collectFiles(root, rules);
  if (files.length === 0) throw new CliError('No files to upload after applying ignore rules. Check .cloudctlignore.');
  const buffer = await new Promise<Buffer>((resolve, reject) => {
    const archive = archiver('zip', { zlib: { level: 6 } });
    const chunks: Buffer[] = [];
    archive.on('data', (chunk: Buffer) => chunks.push(chunk));
    archive.on('warning', (err) => { if (err.code !== 'ENOENT') reject(err); });
    archive.on('error', reject);
    archive.on('end', () => resolve(Buffer.concat(chunks)));
    for (const file of files) archive.file(file.abs, { name: file.rel });
    void archive.finalize();
  });
  return { buffer, files: files.length, bytes: files.reduce((sum, f) => sum + f.size, 0) };
}

async function detectLocal(root: string): Promise<{ runtime: string; port: number; health_path: string; type: string }> {
  const exists = (name: string) => fs.existsSync(path.join(root, name));
  const pkg = exists('package.json') ? JSON.parse(await fsp.readFile(path.join(root, 'package.json'), 'utf8').catch(() => '{}')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } : {};
  const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  if (exists('next.config.js') || exists('next.config.mjs') || exists('next.config.ts') || deps.next) return { runtime: 'next', port: 3000, health_path: '/', type: 'application' };
  if (pkg.dependencies || pkg.devDependencies) {
    if (deps.react) return { runtime: 'react', port: 8080, health_path: '/', type: 'application' };
    const nodeWorkerLibraries = ['telegraf', 'grammy', 'node-telegram-bot-api', 'telegram', 'discord.js', '@discordjs/core', '@discordjs/voice', 'whatsapp-web.js', 'venom-bot', 'mineflayer', '@slack/bolt', 'slack-bolt'];
    const nodeWebLibraries = ['express', 'fastify', 'koa', 'hono', '@hapi/hapi', 'restify'];
    if (nodeWorkerLibraries.some((name) => deps[name]) && !nodeWebLibraries.some((name) => deps[name])) {
      const discord = Boolean(deps['discord.js'] || deps['@discordjs/core'] || deps['@discordjs/voice']);
      const telegram = Boolean(deps.telegraf || deps.grammy || deps['node-telegram-bot-api'] || deps.telegram);
      const runtime = discord ? 'discord_bot_node' : telegram ? 'telegram_bot_node' : 'node';
      return { runtime, port: Number(process.env.PORT) || 3000, health_path: '', type: 'application' };
    }
    return { runtime: 'node', port: Number(process.env.PORT) || 3000, health_path: '/', type: 'application' };
  }
  if (exists('artisan') && exists('composer.json')) return { runtime: 'laravel', port: 8080, health_path: '/up', type: 'application' };
  if (exists('composer.json')) return { runtime: 'php', port: 8080, health_path: '/', type: 'application' };
  if (exists('go.mod')) return { runtime: 'go', port: 8080, health_path: '/', type: 'application' };
  if (exists('manage.py')) return { runtime: 'django', port: 8000, health_path: '/', type: 'application' };
  const readOptional = async (name: string) => { try { return await fsp.readFile(path.join(root, name), 'utf8'); } catch { return ''; } };
  const requirements = `${await readOptional('requirements.txt')} ${await readOptional('pyproject.toml')} ${await readOptional('Pipfile')}`.toLowerCase();
  const pyEntry = ['main.py', 'app.py', 'server.py', 'api.py', 'run.py', 'application.py', 'bot.py', 'worker.py'].find((name) => exists(name)) || null;
  const pySource = pyEntry ? (await readOptional(pyEntry)).toLowerCase() : '';
  const rootEntries = await fsp.readdir(root).catch(() => [] as string[]);
  const hasPython = exists('requirements.txt') || exists('pyproject.toml') || exists('Pipfile') || pyEntry !== null || rootEntries.some((name) => name.endsWith('.py'));
  if (hasPython) {
    const usesFastApi = requirements.includes('fastapi') || /\bfastapi\s*\(|from\s+fastapi|import\s+fastapi/.test(pySource);
    const usesFlask = requirements.includes('flask') || /\bflask\s*\(|from\s+flask|import\s+flask/.test(pySource);
    if (usesFastApi) return { runtime: 'fastapi', port: 8000, health_path: '/', type: 'application' };
    if (usesFlask) return { runtime: 'flask', port: 8000, health_path: '/', type: 'application' };
    const evidence = `${requirements} ${pySource}`;
    const workerLibraries = ['aiogram', 'python-telegram-bot', 'telegram.ext', 'from telegram import', 'telebot', 'discord', 'nextcord', 'disnake', 'py-cord', 'pycord', 'hikari', 'pyrogram', 'telethon', 'slack_bolt', 'celery', 'dramatiq'];
    const workerEntry = pyEntry !== null && /^(bot|worker|consumer|scheduler|daemon|listener)\.py$/.test(pyEntry) && !/http\.server|socketserver|aiohttp\.web|uvicorn\.run/.test(pySource);
    const isWorker = workerLibraries.some((library) => evidence.includes(library)) || workerEntry;
    if (isWorker) {
      const discord = /discord|nextcord|disnake|py-cord|pycord|hikari/.test(evidence);
      const telegram = /aiogram|python-telegram-bot|telegram\.ext|from telegram import|telebot|pytelegrambotapi/.test(evidence);
      const runtime = discord ? 'discord_bot_python' : telegram ? 'telegram_bot_python' : 'python';
      return { runtime, port: 8000, health_path: '', type: 'application' };
    }
    return { runtime: 'python', port: 8000, health_path: '/', type: 'application' };
  }
  return { runtime: 'static', port: 8080, health_path: '/', type: 'static' };
}

// ---- Commands ---------------------------------------------------------------

async function cmdDeploy(args: ParsedArgs): Promise<void> {
  const projectRef = flagString(args.flags, 'project');
  const dir = path.resolve(flagString(args.flags, 'dir') || process.cwd());
  const stat = await fsp.stat(dir).catch(() => null);
  if (!stat?.isDirectory()) throw new CliError(`Directory not found: ${dir}`);
  const includeEnv = Boolean(args.flags['include-env']);
  const addonsFlag = flagString(args.flags, 'addons');
  const requestedAddons = addonsFlag === undefined
    ? null
    : Array.from(new Set(addonsFlag.split(',').map((value) => value.trim().toLowerCase()).filter(Boolean)));

  let project: ProjectRow;
  const explicit = await (async () => {
    try { return await findProject(projectRef); } catch { return null; }
  })();
  if (explicit) {
    project = explicit;
    if (requestedAddons !== null) {
      project = await api<ProjectRow>('PATCH', `/api/projects/${project.id}`, { body: { addons: requestedAddons } });
      console.log(`${C.green}✓${C.reset} Add-ons for ${C.bold}${project.name}${C.reset}: ${requestedAddons.length > 0 ? requestedAddons.join(', ') : 'none'}`);
    }
  } else if (projectRef) {
    throw new CliError(`Project "${projectRef}" was not found.`);
  } else {
    const detected = await detectLocal(dir);
    const name = flagString(args.flags, 'name') || path.basename(dir);
    console.log(`${C.gray}No project named "${name}" exists yet — creating one (${detected.runtime}, port ${detected.port}).${C.reset}`);
    const botLimits = detected.runtime.includes('_bot_') ? { cpu_limit: 0.5, memory_limit_mb: 256, storage_limit_mb: 512 } : {};
    const created = await api<ProjectRow>('POST', '/api/projects', { body: { name, description: `Deployed from ${os.hostname()} with cloudctl`, type: detected.type, runtime: detected.runtime, deployment_method: 'local', port: detected.port, health_path: detected.health_path, addons: requestedAddons ?? [], ...botLimits } });
    project = created;
  }

  if (!includeEnv && fs.existsSync(path.join(dir, '.env'))) {
    const envKeys = (await fsp.readFile(path.join(dir, '.env'), 'utf8').catch(() => ''))
      .split(/\r?\n/)
      .map((line) => line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/)?.[1])
      .filter((key): key is string => Boolean(key));
    if (envKeys.length > 0) {
      console.log(`${C.yellow}!${C.reset} .env is not uploaded (${C.dim}${envKeys.join(', ')}${C.reset}).`);
      console.log(`  Store those values in the panel so they are injected at runtime: ${C.bold}cloudctl env set KEY=VALUE --project "${project.name}"${C.reset} ${C.dim}(add --secret for tokens)${C.reset}`);
      console.log(`  Or pass ${C.bold}--include-env${C.reset} to bake the .env file into the image.`);
    }
  }

  const rules = await loadIgnoreRules(dir, includeEnv);
  console.log(`${C.dim}Packaging ${dir}…${C.reset}`);
  const zip = await createZip(dir, rules);
  console.log(`${C.green}✓${C.reset} Packaged ${zip.files} files (${(zip.bytes / 1024).toFixed(1)} KB uncompressed → ${(zip.buffer.length / 1024).toFixed(1)} KB zip)${includeEnv ? ` ${C.yellow}[.env included explicitly]${C.reset}` : ` ${C.dim}(.env excluded; use --include-env to include)${C.reset}`}`);

  const form = new FormData();
  form.append('source', new Blob([new Uint8Array(zip.buffer)], { type: 'application/zip' }), 'source.zip');
  await api('POST', `/api/projects/${project.id}/source`, { formData: form, raw: true });
  console.log(`${C.green}✓${C.reset} Source uploaded to ${C.bold}${project.name}${C.reset}`);

  if (project.deployment_method !== 'zip' && project.deployment_method !== 'local') {
    console.log(`${C.yellow}!${C.reset} Source archive uploaded, but "${project.name}" uses deployment method "${project.deployment_method}". Change it to "local" (or ZIP) to deploy uploaded files.`);
    return;
  }

  const deployment = await api<{ id: string; number: number; status: string }>('POST', `/api/projects/${project.id}/deploy`, { body: {} });
  console.log(`${C.purple}➜${C.reset} Deployment ${C.bold}#${deployment.number}${C.reset} queued. Streaming progress…\n`);
  if (args.flags.detach) {
    console.log(`Detached. Check status with: cloudctl status`);
    return;
  }
  await followDeployment(project.id, deployment.id);
}

async function followDeployment(projectId: string, deploymentId: string): Promise<void> {
  let printedLines = 0;
  let lastStep = '';
  let lastProgress = -1;
  const started = Date.now();
  const statusColors: Record<string, string> = { success: '\x1b[32m', failed: '\x1b[31m', cancelled: '\x1b[33m' };
  for (;;) {
    const d = await api<{ status: string; step?: string; progress: number; build_logs?: string; error_message?: string; number: number }>('GET', `/api/projects/${projectId}/deployments/${deploymentId}`);
    const logs = (d.build_logs || '').split('\n').filter(Boolean);
    if (logs.length < printedLines) printedLines = 0;
    for (const line of logs.slice(printedLines)) console.log(`${C.gray}│${C.reset} ${line}`);
    printedLines = logs.length;
    if (d.step !== lastStep || d.progress !== lastProgress) {
      lastStep = d.step || '';
      lastProgress = d.progress;
      console.log(`${C.purple}●${C.reset} [${String(d.progress).padStart(3)}%] ${d.step || d.status}`);
    }
    if (['success', 'failed', 'cancelled'].includes(d.status)) {
      console.log('');
      if (d.status === 'success') {
        console.log(`${C.green}${C.bold}✓ Deployment #${d.number} is live${C.reset} (${Math.round((Date.now() - started) / 1000)}s)`);
        return;
      }
      console.log(`${C.red}${C.bold}✗ Deployment #${d.number} ${d.status}${C.reset}${d.error_message ? `: ${d.error_message}` : ''}`);
      process.exitCode = 1;
      return;
    }
    if (Date.now() - started > 45 * 60 * 1000) throw new CliError('Timed out waiting for the deployment. Check the dashboard for its status.');
    await new Promise((r) => setTimeout(r, 2000));
  }
}

async function cmdLogs(args: ParsedArgs): Promise<void> {
  const project = await findProject(flagString(args.flags, 'project') || args.positionals[1]);
  const tail = Number(flagString(args.flags, 'tail') || 200);
  let previous = '';
  for (;;) {
    const result = await api<{ logs: string; available: boolean; message?: string | null; container?: string | null }>('GET', `/api/projects/${project.id}/logs?tail=${tail}`);
    if (!result.available) {
      console.log(`${C.yellow}${result.message || 'Logs are not available.'}${C.reset}`);
    } else {
      const lines = result.logs.split('\n');
      if (args.flags.follow) {
        let start = 0;
        if (previous) {
          const prevLines = previous.split('\n').slice(-50);
          const lastPrev = prevLines[prevLines.length - 1];
          const idx = lines.lastIndexOf(lastPrev);
          start = idx >= 0 ? idx + 1 : Math.max(0, lines.length - 20);
        }
        for (const line of lines.slice(start)) if (line) console.log(line);
        previous = result.logs;
      } else {
        console.log(result.logs || 'No logs written yet.');
      }
    }
    if (!args.flags.follow) return;
    await new Promise((r) => setTimeout(r, 2500));
  }
}

async function cmdStatus(args: ParsedArgs): Promise<void> {
  const ref = args.positionals[1] || flagString(args.flags, 'project');
  if (ref) {
    const project = await findProject(ref);
    const detail = await api<ProjectRow & { description?: string; node?: { name: string } | null; active_deployment?: { number: number; image_tag?: string | null; container_name?: string | null } | null; cpu_limit?: number; memory_limit_mb?: number; domains?: Array<{ host: string; status: string }> }>('GET', `/api/projects/${project.id}`);
    console.log(`${C.bold}${detail.name}${C.reset} ${C.gray}(${detail.slug})${C.reset}`);
    console.log(`  Status      ${colorStatus(detail.status)}`);
    console.log(`  Runtime     ${detail.runtime} · port ${detail.port} · ${detail.deployment_method}`);
    console.log(`  Node        ${detail.node?.name || 'auto-select'}`);
    console.log(`  Resources   ${detail.cpu_limit} vCPU · ${detail.memory_limit_mb} MB RAM`);
    console.log(`  Release     ${detail.active_deployment ? `#${detail.active_deployment.number} · ${detail.active_deployment.container_name || ''}` : 'not deployed'}`);
    console.log(`  Domains     ${(detail.domains || []).length > 0 ? detail.domains!.map((d) => `${d.host} (${d.status})`).join(', ') : 'none'}`);
    return;
  }
  const projects = await listProjects();
  if (projects.length === 0) {
    console.log('No projects yet. Run "cloudctl deploy" in a project folder or create one in the dashboard.');
    return;
  }
  const nameWidth = Math.max(12, ...projects.map((p) => p.name.length)) + 2;
  console.log(`${C.bold}${'PROJECT'.padEnd(nameWidth)}${'STATUS'.padEnd(12)}${'RUNTIME'.padEnd(12)}${'PORT'.padEnd(7)}${'RELEASE'.padEnd(10)}NODE${C.reset}`);
  for (const p of projects) {
    console.log(`${p.name.padEnd(nameWidth)}${p.status.padEnd(12)}${p.runtime.padEnd(12)}${String(p.port).padEnd(7)}${(p.latest_deployment ? `#${p.latest_deployment.number} ${p.latest_deployment.status}` : '—').padEnd(10)}${p.node?.name || 'auto'}`);
  }
}

function colorStatus(status: string): string {
  const color = status === 'running' || status === 'success' ? C.green : status === 'failed' || status === 'error' ? C.red : status === 'deploying' ? C.cyan : C.yellow;
  return `${color}${status}${C.reset}`;
}

async function cmdAction(name: 'restart' | 'stop' | 'start', args: ParsedArgs): Promise<void> {
  const project = await findProject(flagString(args.flags, 'project') || args.positionals[1]);
  const result = await api<{ status: string }>('POST', `/api/projects/${project.id}/${name}`, { body: {} });
  console.log(`${C.green}✓${C.reset} ${project.name}: ${name} completed — ${colorStatus(result.status)}`);
}

async function cmdDomain(args: ParsedArgs): Promise<void> {
  const sub = args.positionals[1];
  if (sub === 'add') {
    const host = args.positionals[2];
    if (!host) throw new CliError('Usage: cloudctl domain add <host> [--project name] [--port N] [--dns-mode manual|cloudflare] [--target IP]');
    const project = await findProject(flagString(args.flags, 'project'));
    const payload: Record<string, unknown> = {
      project_id: project.id, host, target_port: flagString(args.flags, 'port') ? Number(flagString(args.flags, 'port')) : project.port,
      dns_mode: flagString(args.flags, 'dns-mode') || 'manual', dns_target: flagString(args.flags, 'target') || null,
    };
    if (payload.dns_mode === 'cloudflare') { payload.cloudflare_account_id = flagString(args.flags, 'account'); payload.cloudflare_zone_id = flagString(args.flags, 'zone'); }
    const res = await api<{ data?: Record<string, unknown>; message?: string } & Record<string, unknown>>('POST', '/api/domains', { body: payload, raw: true });
    const domain = (res.data || res) as { host?: string; id?: string; status?: string; dns_mode?: string; verification_token?: string };
    console.log(`${C.green}✓${C.reset} Domain ${C.bold}${domain.host || host}${C.reset} added for ${project.name}.`);
    if (res.message) console.log(`  ${res.message}`);
    if (domain.status !== 'active' && domain.id) {
      console.log(`${C.gray}  Next: configure DNS as shown in the dashboard, then run "cloudctl domain verify ${host}".${C.reset}`);
    }
  } else if (sub === 'verify') {
    const host = args.positionals[2];
    if (!host) throw new CliError('Usage: cloudctl domain verify <host>');
    const domains = await api<Array<{ id: string; host: string }>>('GET', '/api/domains');
    const domain = domains.find((d) => d.host === host.toLowerCase());
    if (!domain) throw new CliError(`Domain "${host}" was not found.`);
    const res = await api<{ data?: Record<string, unknown>; message?: string } & Record<string, unknown>>('POST', `/api/domains/${domain.id}/verify`, { body: {}, raw: true });
    console.log(`${C.green}✓${C.reset} ${res.message || 'Domain verified.'}`);
  } else if (sub === 'list') {
    const domains = await api<Array<{ host: string; status: string; project?: { name: string }; dns_mode: string; ssl_enabled: boolean; certificate?: { status: string } | null }>>('GET', '/api/domains');
    for (const d of domains) console.log(`${d.host.padEnd(34)} ${d.status.padEnd(10)} ${d.dns_mode.padEnd(11)} ${d.ssl_enabled ? d.certificate?.status || 'pending' : 'http-only'}  → ${d.project?.name || ''}`);
    if (domains.length === 0) console.log('No domains configured.');
  } else {
    console.log('Usage: cloudctl domain <add|verify|list> ...');
  }
}

async function cmdEnv(args: ParsedArgs): Promise<void> {
  const sub = args.positionals[1];
  const project = await findProject(flagString(args.flags, 'project'));
  const vars = await api<Array<{ id: string; key: string; value: string; is_secret: boolean; build_time: boolean }>>('GET', `/api/projects/${project.id}/environment`);
  if (sub === 'list') {
    for (const v of vars) console.log(`${v.key.padEnd(30)} ${v.is_secret ? '••••••••' : v.value}`);
    if (vars.length === 0) console.log('No environment variables.');
  } else if (sub === 'set') {
    const assignment = args.positionals[2];
    if (!assignment || !assignment.includes('=')) throw new CliError('Usage: cloudctl env set KEY=VALUE [--project name] [--secret]');
    const eq = assignment.indexOf('=');
    const key = assignment.slice(0, eq).trim();
    const value = assignment.slice(eq + 1);
    const existing = vars.find((v) => v.key === key);
    if (existing) await api('PATCH', `/api/projects/${project.id}/environment/${existing.id}`, { body: { value, ...(args.flags.secret ? { is_secret: true } : {}) } });
    else await api('POST', `/api/projects/${project.id}/environment`, { body: { key, value, is_secret: Boolean(args.flags.secret), build_time: false } });
    console.log(`${C.green}✓${C.reset} ${key} ${existing ? 'updated' : 'added'} on ${project.name}. Redeploy to apply: cloudctl restart ${project.name}`);
  } else if (sub === 'unset' || sub === 'remove') {
    const key = args.positionals[2];
    const existing = vars.find((v) => v.key === key);
    if (!existing) throw new CliError(`Variable ${key} was not found.`);
    await api('DELETE', `/api/projects/${project.id}/environment/${existing.id}`);
    console.log(`${C.green}✓${C.reset} ${key} removed from ${project.name}.`);
  } else {
    console.log('Usage: cloudctl env <list|set KEY=VALUE|unset KEY> [--project name]');
  }
}

function printHelp(): void {
  console.log(`
${C.purple}${C.bold}cloudctl${C.reset} ${C.gray}v${VERSION} — Cloud Panel command line${C.reset}

${C.bold}USAGE${C.reset}
  cloudctl login <panel-url> [--token <personal-token>]
  cloudctl deploy [--project <name|id>] [--dir <folder>] [--include-env] [--detach]
                  [--addons ffmpeg,aria2,imagemagick,chromium,firefox]
  cloudctl logs [project] [--follow] [--tail 200]
  cloudctl restart|stop|start [project]
  cloudctl status [project]
  cloudctl domain add <host> [--project name] [--port N] [--dns-mode manual|cloudflare] [--target IP]
  cloudctl domain verify <host> | domain list
  cloudctl env list | env set KEY=VALUE [--secret] | env unset KEY
  cloudctl whoami | logout | version

${C.bold}DEPLOY${C.reset}
  Packages the current folder as a ZIP, uploads it to the project's local/zip source and triggers
  a real deployment. Ignores .git, node_modules, vendor, build caches and .env files by default
  (add a .cloudctlignore file for custom rules). Pass --include-env only when you intend to upload
  local secrets. If no project matches the folder name and --project is omitted, a new "local"
  project is created using a best-effort runtime/port guess.

${C.bold}EXAMPLES${C.reset}
  cloudctl login https://panel.example.com
  cloudctl deploy --project myapp
  cloudctl logs myapp --follow
  cloudctl env set APP_ENV=production --project myapp
  cloudctl domain add app.example.com --project myapp --target 203.0.113.10

${C.gray}Config: ~/.cloudctl/config.json (override with CLOUDCTL_CONFIG, CLOUDCTL_URL, CLOUDCTL_TOKEN)${C.reset}
`);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const args = parseArgs(argv);
  const command = args.positionals[0];
  if (args.flags.version || command === 'version') { console.log(VERSION); return; }
  if (!command || args.flags.help || command === 'help') { printHelp(); return; }
  switch (command) {
    case 'login': {
      const url = args.positionals[1];
      if (!url) throw new CliError('Usage: cloudctl login <panel-url> [--token <personal-token>]');
      await interactiveLogin(url, flagString(args.flags, 'token'), flagString(args.flags, 'email'), flagString(args.flags, 'password'));
      break;
    }
    case 'logout':
      await fsp.rm(configPath(), { force: true });
      console.log(`${C.green}✓${C.reset} Logged out. Local token removed.`);
      break;
    case 'whoami': {
      const me = await api<{ user: { name: string; email: string }; settings?: { panel_name?: string } }>('GET', '/api/auth/me');
      const config = await loadConfig();
      console.log(`${me.user.name} <${me.user.email}> @ ${config.url}`);
      break;
    }
    case 'deploy': await cmdDeploy(args); break;
    case 'logs': await cmdLogs(args); break;
    case 'status': await cmdStatus(args); break;
    case 'restart':
    case 'stop':
    case 'start': await cmdAction(command, args); break;
    case 'domain': await cmdDomain(args); break;
    case 'env': await cmdEnv(args); break;
    default:
      console.error(`${C.red}Unknown command: ${command}${C.reset}\nRun "cloudctl --help" for usage.`);
      process.exitCode = 2;
  }
}

main().catch((error) => {
  if (error instanceof CliError) {
    console.error(`${C.red}✗ ${error.message}${C.reset}`);
    process.exitCode = 1;
  } else {
    console.error(`${C.red}✗ Unexpected error:${C.reset}`, error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
});
