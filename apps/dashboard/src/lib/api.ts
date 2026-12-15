import type {
  ActivityLog,
  Alert,
  ApiEnvelope,
  ApiToken,
  Backup,
  CloudflareAccount,
  CloudflareZone,
  Container,
  ContainerStats,
  DatabaseCredential,
  DatabaseEngine,
  DatabaseInstance,
  Deployment,
  DnsRecord,
  Domain,
  DomainType,
  EnvironmentVariable,
  FileEntry,
  GameServer,
  GameTemplate,
  MonitoringOverview,
  Node,
  NodeRole,
  Overview,
  Paginated,
  Project,
  RuntimeTemplate,
  ServerSettings,
  SessionInfo,
  SslCertificate,
  TerminalTicket,
  User,
} from '@cloud-panel/types';

export const API_BASE = (process.env.NEXT_PUBLIC_API_BASE || '/backend').replace(/\/$/, '');

export class ApiError extends Error {
  status: number;
  errors: Record<string, string[]>;
  code?: string;
  logs?: string;

  constructor(message: string, status: number, errors: Record<string, string[]> = {}, code?: string, logs?: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.errors = errors;
    this.code = code;
    this.logs = logs;
  }
}

let csrfLoadedAt = 0;
let csrfPromise: Promise<void> | null = null;

function readCookie(name: string): string | null {
  if (typeof document === 'undefined') return null;
  const match = document.cookie.split('; ').find((row) => row.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.slice(name.length + 1)) : null;
}

async function loadCsrf(force = false): Promise<void> {
  if (!force && Date.now() - csrfLoadedAt < 10 * 60 * 1000 && readCookie('XSRF-TOKEN')) return;
  if (csrfPromise) return csrfPromise;
  csrfPromise = fetch(`${API_BASE}/sanctum/csrf-cookie`, {
    method: 'GET',
    credentials: 'include',
    headers: { Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
  })
    .then(() => {
      csrfLoadedAt = Date.now();
    })
    .finally(() => {
      csrfPromise = null;
    });
  return csrfPromise;
}

type RequestOptions = Omit<RequestInit, 'body'> & {
  body?: unknown;
  formData?: FormData;
  skipAuthEvent?: boolean;
  retryCsrf?: boolean;
};

export async function apiFetch<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = (options.method || 'GET').toUpperCase();
  const mutating = !['GET', 'HEAD', 'OPTIONS'].includes(method);
  if (mutating) await loadCsrf();

  const headers = new Headers(options.headers);
  headers.set('Accept', 'application/json');
  headers.set('X-Requested-With', 'XMLHttpRequest');
  let body: BodyInit | undefined;

  if (options.formData) {
    body = options.formData;
  } else if (options.body !== undefined) {
    headers.set('Content-Type', 'application/json');
    body = JSON.stringify(options.body);
  }
  if (mutating) {
    const token = readCookie('XSRF-TOKEN');
    if (token) headers.set('X-XSRF-TOKEN', token);
  }

  let response: Response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...options,
      method,
      headers,
      body,
      credentials: 'include',
    });
  } catch {
    throw new ApiError('Unable to reach the Cloud Panel API. Check that the API service is running.', 0);
  }

  if (response.status === 419 && mutating && options.retryCsrf !== false) {
    await loadCsrf(true);
    return apiFetch<T>(path, { ...options, retryCsrf: false });
  }

  const contentType = response.headers.get('content-type') || '';
  let payload: unknown = null;
  if (response.status !== 204) {
    if (contentType.includes('application/json')) {
      payload = await response.json().catch(() => null);
    } else {
      const text = await response.text().catch(() => '');
      payload = text ? { message: text.slice(0, 300) } : null;
    }
  }

  if (!response.ok) {
    const data = (payload || {}) as { message?: string; errors?: Record<string, string[]>; code?: string; logs?: string };
    if (response.status === 401 && !options.skipAuthEvent && !path.startsWith('/api/auth/login') && !path.startsWith('/api/auth/two-factor')) {
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('cloud:unauthorized'));
    }
    throw new ApiError(data.message || `Request failed with status ${response.status}`, response.status, data.errors || {}, data.code, data.logs);
  }

  return payload as T;
}

export function apiUrl(path: string): string {
  return `${API_BASE}${path}`;
}

export function unwrap<T>(promise: Promise<ApiEnvelope<T>>): Promise<T> {
  return promise.then((r) => r.data);
}

// ---- Auth -------------------------------------------------------------

export type MeResponse = { user: User; settings: ServerSettings };

export const authApi = {
  me: () => apiFetch<ApiEnvelope<MeResponse>>('/api/auth/me', { skipAuthEvent: true }).then((r) => r.data),
  login: (payload: { email: string; password: string; remember?: boolean }) =>
    apiFetch<ApiEnvelope<{ two_factor_required: boolean; challenge?: string; user?: User }>>('/api/auth/login', { method: 'POST', body: payload, skipAuthEvent: true }).then((r) => r.data),
  twoFactorChallenge: (payload: { challenge: string; code: string }) =>
    apiFetch<ApiEnvelope<{ two_factor_required: boolean; user?: User }>>('/api/auth/two-factor-challenge', { method: 'POST', body: payload, skipAuthEvent: true }).then((r) => r.data),
  logout: () => apiFetch<ApiEnvelope<{ logged_out: boolean }>>('/api/auth/logout', { method: 'POST' }),
  changePassword: (payload: { current_password: string; password: string; password_confirmation: string }) =>
    apiFetch<ApiEnvelope<{ message: string }>>('/api/auth/password', { method: 'POST', body: payload }),
  setupTwoFactor: () => apiFetch<ApiEnvelope<{ secret: string; otpauth_uri: string; recovery_codes: string[] }>>('/api/auth/two-factor/setup', { method: 'POST' }).then((r) => r.data),
  enableTwoFactor: (code: string) => apiFetch<ApiEnvelope<{ two_factor_enabled: boolean }>>('/api/auth/two-factor/enable', { method: 'POST', body: { code } }),
  disableTwoFactor: (payload: { password: string; code: string }) => apiFetch<ApiEnvelope<{ two_factor_enabled: boolean }>>('/api/auth/two-factor/disable', { method: 'POST', body: payload }),
  sessions: () => apiFetch<ApiEnvelope<SessionInfo[]>>('/api/auth/sessions').then((r) => r.data),
  revokeSession: (id: string) => apiFetch(`/api/auth/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' }),
};

// ---- Overview / monitoring --------------------------------------------

export const overviewApi = {
  overview: () => apiFetch<ApiEnvelope<Overview>>('/api/overview').then((r) => r.data),
  monitoring: (range: string) => apiFetch<ApiEnvelope<MonitoringOverview>>(`/api/monitoring?range=${encodeURIComponent(range)}`).then((r) => r.data),
  alerts: (params: { status?: string; severity?: string; page?: number } = {}) => {
    const q = new URLSearchParams();
    if (params.status) q.set('status', params.status);
    if (params.severity) q.set('severity', params.severity);
    if (params.page) q.set('page', String(params.page));
    return apiFetch<Paginated<Alert>>(`/api/alerts?${q.toString()}`).then((r) => ({ ...r, data: r.data }));
  },
  acknowledgeAlert: (id: string) => apiFetch<ApiEnvelope<Alert>>(`/api/alerts/${id}/acknowledge`, { method: 'POST' }).then((r) => r.data),
  resolveAlert: (id: string) => apiFetch<ApiEnvelope<Alert>>(`/api/alerts/${id}/resolve`, { method: 'POST' }).then((r) => r.data),
  activity: (params: { page?: number; search?: string; action?: string } = {}) => {
    const q = new URLSearchParams();
    if (params.page) q.set('page', String(params.page));
    if (params.search) q.set('search', params.search);
    if (params.action) q.set('action', params.action);
    return apiFetch<Paginated<ActivityLog>>(`/api/activity?${q.toString()}`);
  },
};

// ---- Projects ---------------------------------------------------------

export type ProjectPayload = Record<string, unknown>;

export const projectsApi = {
  list: (params: { page?: number; search?: string; status?: string; runtime?: string; per_page?: number } = {}) => {
    const q = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== '') q.set(k, String(v));
    });
    return apiFetch<Paginated<Project>>(`/api/projects?${q.toString()}`);
  },
  get: (id: string) => apiFetch<ApiEnvelope<Project>>(`/api/projects/${id}`).then((r) => r.data),
  create: (payload: ProjectPayload | FormData) => {
    if (payload instanceof FormData) {
      return apiFetch<ApiEnvelope<Project>>('/api/projects', { method: 'POST', formData: payload }).then((r) => r.data);
    }
    return apiFetch<ApiEnvelope<Project>>('/api/projects', { method: 'POST', body: payload }).then((r) => r.data);
  },
  update: (id: string, payload: ProjectPayload) => apiFetch<ApiEnvelope<Project>>(`/api/projects/${id}`, { method: 'PATCH', body: payload }).then((r) => r.data),
  remove: (id: string, params: { remove_volume?: boolean; force?: boolean } = {}) => {
    const q = new URLSearchParams();
    if (params.remove_volume) q.set('remove_volume', '1');
    if (params.force) q.set('force', '1');
    return apiFetch(`/api/projects/${id}?${q.toString()}`, { method: 'DELETE' });
  },
  deploy: (id: string) => apiFetch<ApiEnvelope<Deployment>>(`/api/projects/${id}/deploy`, { method: 'POST' }).then((r) => r.data),
  rebuild: (id: string) => apiFetch<ApiEnvelope<Deployment>>(`/api/projects/${id}/rebuild`, { method: 'POST' }).then((r) => r.data),
  rollback: (id: string, deploymentId: string) => apiFetch<ApiEnvelope<Deployment>>(`/api/projects/${id}/rollback`, { method: 'POST', body: { deployment_id: deploymentId } }).then((r) => r.data),
  start: (id: string) => apiFetch<ApiEnvelope<Project>>(`/api/projects/${id}/start`, { method: 'POST' }).then((r) => r.data),
  stop: (id: string) => apiFetch<ApiEnvelope<Project>>(`/api/projects/${id}/stop`, { method: 'POST' }).then((r) => r.data),
  restart: (id: string) => apiFetch<ApiEnvelope<Project>>(`/api/projects/${id}/restart`, { method: 'POST' }).then((r) => r.data),
  logs: (id: string, tail = 200) => apiFetch<ApiEnvelope<{ logs: string; container: string | null; available: boolean; message: string | null }>>(`/api/projects/${id}/logs?tail=${tail}`).then((r) => r.data),
  deployments: (id: string, page = 1) => apiFetch<Paginated<Deployment>>(`/api/projects/${id}/deployments?page=${page}&per_page=10`),
  deployment: (id: string, deploymentId: string) => apiFetch<ApiEnvelope<Deployment>>(`/api/projects/${id}/deployments/${deploymentId}`).then((r) => r.data),
  uploadSource: (id: string, file: File) => {
    const fd = new FormData();
    fd.append('source', file);
    return apiFetch<ApiEnvelope<{ uploaded: boolean; size_bytes: number }>>(`/api/projects/${id}/source`, { method: 'POST', formData: fd }).then((r) => r.data);
  },
  env: (id: string) => apiFetch<ApiEnvelope<EnvironmentVariable[]>>(`/api/projects/${id}/environment`).then((r) => r.data),
  createEnv: (id: string, payload: { key: string; value: string; is_secret: boolean; build_time: boolean }) =>
    apiFetch<ApiEnvelope<EnvironmentVariable>>(`/api/projects/${id}/environment`, { method: 'POST', body: payload }).then((r) => r.data),
  updateEnv: (id: string, variableId: string, payload: { key?: string; value?: string; is_secret?: boolean; build_time?: boolean }) =>
    apiFetch<ApiEnvelope<EnvironmentVariable>>(`/api/projects/${id}/environment/${variableId}`, { method: 'PATCH', body: payload }).then((r) => r.data),
  deleteEnv: (id: string, variableId: string) => apiFetch(`/api/projects/${id}/environment/${variableId}`, { method: 'DELETE' }),
};

export const deploymentsApi = {
  global: (params: { page?: number; status?: string; project_id?: string; search?: string; per_page?: number } = {}) => {
    const q = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => {
      if (v !== undefined && v !== '') q.set(k, String(v));
    });
    return apiFetch<Paginated<Deployment>>(`/api/deployments?${q.toString()}`);
  },
  detail: (projectId: string, deploymentId: string) => projectsApi.deployment(projectId, deploymentId),
};

// ---- Files ------------------------------------------------------------

export type FileTarget = { kind: 'project'; id: string } | { kind: 'game'; id: string };

export function fileBase(target: FileTarget): string {
  return target.kind === 'project' ? `/api/projects/${target.id}/files` : `/api/game-servers/${target.id}/files`;
}

export const filesApi = {
  list: (target: FileTarget, path: string) => apiFetch<ApiEnvelope<FileEntry[]> & { meta: { path: string; volume: string } }>(`${fileBase(target)}?path=${encodeURIComponent(path)}`),
  content: (target: FileTarget, path: string) => apiFetch<ApiEnvelope<{ name: string; path: string; content: string | null; size: number; mime: string; editable: boolean }>>(`${fileBase(target)}/content?path=${encodeURIComponent(path)}`).then((r) => r.data),
  save: (target: FileTarget, path: string, content: string) => apiFetch<ApiEnvelope<{ saved: boolean; path: string; size: number }>>(`${fileBase(target)}/content`, { method: 'PUT', body: { path, content } }).then((r) => r.data),
  upload: (target: FileTarget, path: string, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('path', path);
    return apiFetch<ApiEnvelope<{ uploaded: boolean; path: string; size: number }>>(`${fileBase(target)}/upload`, { method: 'POST', formData: fd }).then((r) => r.data);
  },
  zipUpload: (target: FileTarget, destination: string, file: File) => {
    const fd = new FormData();
    fd.append('file', file);
    fd.append('destination', destination);
    return apiFetch<ApiEnvelope<{ extracted: boolean }>>(`${fileBase(target)}/zip-upload`, { method: 'POST', formData: fd }).then((r) => r.data);
  },
  downloadUrl: (target: FileTarget, path: string) => `${API_BASE}${fileBase(target)}/download?path=${encodeURIComponent(path)}`,
  mkdir: (target: FileTarget, path: string) => apiFetch(`${fileBase(target)}/mkdir`, { method: 'POST', body: { path } }),
  remove: (target: FileTarget, path: string) => apiFetch(`${fileBase(target)}/delete`, { method: 'POST', body: { path } }),
  move: (target: FileTarget, from: string, to: string) => apiFetch(`${fileBase(target)}/move`, { method: 'POST', body: { from, to } }),
  chmod: (target: FileTarget, path: string, mode: string) => apiFetch(`${fileBase(target)}/chmod`, { method: 'POST', body: { path, mode } }),
  unzip: (target: FileTarget, archive: string, destination = '') => apiFetch(`${fileBase(target)}/unzip`, { method: 'POST', body: { archive, destination } }),
};

// ---- Nodes ------------------------------------------------------------

export type NodePayload = { name?: string; agent_url?: string; agent_token?: string; roles?: NodeRole[]; labels?: Record<string, string>; location?: string | null; maintenance_mode?: boolean; is_local?: boolean };

export const nodesApi = {
  list: () => apiFetch<ApiEnvelope<Node[]>>('/api/nodes').then((r) => r.data),
  get: (id: string) => apiFetch<ApiEnvelope<Node & { agents?: unknown[] }>>(`/api/nodes/${id}`).then((r) => r.data),
  create: (payload: NodePayload) => apiFetch<{ data: Node; message: string }>('/api/nodes', { method: 'POST', body: payload }),
  update: (id: string, payload: NodePayload) => apiFetch<{ data: Node; message: string }>(`/api/nodes/${id}`, { method: 'PATCH', body: payload }),
  remove: (id: string) => apiFetch(`/api/nodes/${id}`, { method: 'DELETE' }),
  heartbeat: (id: string) => apiFetch<{ data: Node; reached: boolean; message: string }>(`/api/nodes/${id}/heartbeat`, { method: 'POST' }),
  containers: (id: string) => apiFetch<ApiEnvelope<Array<{ id: string; name: string; image: string; state: string; status: string; labels: Record<string, string>; ports: Array<{ container: number; host?: number; protocol: string }> }>>>(`/api/nodes/${id}/containers`).then((r) => r.data),
};

// ---- Domains / Cloudflare --------------------------------------------

export type DomainPayload = Record<string, unknown>;

export const domainsApi = {
  list: (params: { project_id?: string; status?: string; search?: string } = {}) => {
    const q = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => v && q.set(k, String(v)));
    return apiFetch<ApiEnvelope<Domain[]>>(`/api/domains?${q.toString()}`).then((r) => r.data);
  },
  get: (id: string) => apiFetch<ApiEnvelope<Domain>>(`/api/domains/${id}`).then((r) => r.data),
  create: (payload: DomainPayload) => apiFetch<{ data: Domain; message: string }>('/api/domains', { method: 'POST', body: payload }),
  update: (id: string, payload: DomainPayload) => apiFetch<{ data: Domain; message: string }>(`/api/domains/${id}`, { method: 'PATCH', body: payload }),
  remove: (id: string) => apiFetch(`/api/domains/${id}`, { method: 'DELETE' }),
  verify: (id: string) => apiFetch<{ data: Domain; message: string }>(`/api/domains/${id}/verify`, { method: 'POST' }),
  checkSsl: (id: string) => apiFetch<{ data: { certificate: SslCertificate | null; domain?: Domain }; message: string }>(`/api/domains/${id}/ssl`, { method: 'POST' }),
};

export const cloudflareApi = {
  accounts: () => apiFetch<ApiEnvelope<CloudflareAccount[]>>('/api/cloudflare/accounts').then((r) => r.data),
  createAccount: (payload: { name: string; account_email?: string; api_token: string }) => apiFetch<{ data: CloudflareAccount; message: string }>('/api/cloudflare/accounts', { method: 'POST', body: payload }),
  verifyAccount: (id: string) => apiFetch<{ data: CloudflareAccount; message: string }>(`/api/cloudflare/accounts/${id}/verify`, { method: 'POST' }),
  deleteAccount: (id: string) => apiFetch(`/api/cloudflare/accounts/${id}`, { method: 'DELETE' }),
  zones: (id: string) => apiFetch<ApiEnvelope<CloudflareZone[]>>(`/api/cloudflare/accounts/${id}/zones`).then((r) => r.data),
  records: (id: string, zone: string) => apiFetch<ApiEnvelope<DnsRecord[]>>(`/api/cloudflare/accounts/${id}/zones/${zone}/records`).then((r) => r.data),
  createRecord: (id: string, payload: Record<string, unknown>) => apiFetch<ApiEnvelope<DnsRecord>>(`/api/cloudflare/accounts/${id}/records`, { method: 'POST', body: payload }).then((r) => r.data),
  updateRecord: (recordId: string, payload: Record<string, unknown>) => apiFetch<ApiEnvelope<DnsRecord>>(`/api/cloudflare/records/${recordId}`, { method: 'PATCH', body: payload }).then((r) => r.data),
  deleteRecord: (recordId: string) => apiFetch(`/api/cloudflare/records/${recordId}`, { method: 'DELETE' }),
};

// ---- Databases --------------------------------------------------------

export type DatabasePayload = Record<string, unknown>;

export const databasesApi = {
  list: () => apiFetch<ApiEnvelope<DatabaseInstance[]>>('/api/databases').then((r) => r.data),
  get: (id: string) => apiFetch<ApiEnvelope<DatabaseInstance>>(`/api/databases/${id}`).then((r) => r.data),
  create: (payload: DatabasePayload) => apiFetch<{ data: DatabaseInstance; message: string }>('/api/databases', { method: 'POST', body: payload }),
  update: (id: string, payload: DatabasePayload) => apiFetch<{ data: DatabaseInstance; message: string }>(`/api/databases/${id}`, { method: 'PATCH', body: payload }),
  remove: (id: string, payload: { confirm_name: string; remove_volume?: boolean }) => apiFetch(`/api/databases/${id}`, { method: 'DELETE', body: payload }),
  action: (id: string, action: 'start' | 'stop' | 'restart') => apiFetch<ApiEnvelope<DatabaseInstance>>(`/api/databases/${id}/${action}`, { method: 'POST' }).then((r) => r.data),
  logs: (id: string, tail = 250) => apiFetch<ApiEnvelope<{ logs: string; available: boolean; message: string | null }>>(`/api/databases/${id}/logs?tail=${tail}`).then((r) => r.data),
  reveal: (id: string, credentialId: string) => apiFetch<ApiEnvelope<DatabaseCredential & { details?: Record<string, unknown> }>>(`/api/databases/${id}/credentials/${credentialId}/reveal`, { method: 'POST' }).then((r) => r.data),
  createCredential: (id: string, payload: { username: string; password?: string; database_name?: string; privileges: string }) =>
    apiFetch<ApiEnvelope<DatabaseCredential>>(`/api/databases/${id}/credentials`, { method: 'POST', body: payload }).then((r) => r.data),
  deleteCredential: (id: string, credentialId: string) => apiFetch(`/api/databases/${id}/credentials/${credentialId}`, { method: 'DELETE' }),
  attachProject: (id: string, payload: { project_id: string; env_prefix?: string }) => apiFetch<{ data: DatabaseInstance; message: string }>(`/api/databases/${id}/projects`, { method: 'POST', body: payload }),
  detachProject: (id: string, projectId: string) => apiFetch(`/api/databases/${id}/projects/${projectId}`, { method: 'DELETE' }),
};

// ---- Game servers -----------------------------------------------------

export type GameServerPayload = Record<string, unknown>;

export const gameServersApi = {
  templates: () => apiFetch<ApiEnvelope<GameTemplate[]>>('/api/game-templates').then((r) => r.data),
  list: (params: { search?: string; status?: string; node_id?: string } = {}) => {
    const q = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => v && q.set(k, String(v)));
    return apiFetch<ApiEnvelope<GameServer[]>>(`/api/game-servers?${q.toString()}`).then((r) => r.data);
  },
  get: (id: string) => apiFetch<ApiEnvelope<GameServer>>(`/api/game-servers/${id}`).then((r) => r.data),
  create: (payload: GameServerPayload) => apiFetch<{ data: GameServer; message: string }>('/api/game-servers', { method: 'POST', body: payload }),
  update: (id: string, payload: GameServerPayload) => apiFetch<{ data: GameServer; message: string }>(`/api/game-servers/${id}`, { method: 'PATCH', body: payload }),
  remove: (id: string, payload: { confirm_name: string; remove_volume?: boolean }) => apiFetch(`/api/game-servers/${id}`, { method: 'DELETE', body: payload }),
  action: (id: string, action: 'start' | 'stop' | 'restart' | 'kill') => apiFetch<ApiEnvelope<GameServer>>(`/api/game-servers/${id}/${action}`, { method: 'POST' }).then((r) => r.data),
  reinstall: (id: string, wipe = false) => apiFetch<{ data: GameServer; message: string }>(`/api/game-servers/${id}/reinstall`, { method: 'POST', body: { wipe } }),
  command: (id: string, command: string) => apiFetch<ApiEnvelope<{ sent: boolean }>>(`/api/game-servers/${id}/command`, { method: 'POST', body: { command } }).then((r) => r.data),
  logs: (id: string, tail = 250) => apiFetch<ApiEnvelope<{ logs: string; available: boolean; message: string | null }>>(`/api/game-servers/${id}/logs?tail=${tail}`).then((r) => r.data),
  revealSftp: (id: string) => apiFetch<ApiEnvelope<{ host: string | null; port: number | null; username: string | null; password: string | null; path: string }>>(`/api/game-servers/${id}/sftp/reveal`, { method: 'POST' }).then((r) => r.data),
};

// ---- Containers -------------------------------------------------------

export const containersApi = {
  list: (params: { page?: number; search?: string; status?: string; node_id?: string; per_page?: number } = {}) => {
    const q = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => v !== undefined && v !== '' && q.set(k, String(v)));
    return apiFetch<Paginated<Container>>(`/api/containers?${q.toString()}`);
  },
  get: (id: string) => apiFetch<ApiEnvelope<{ container: Container; live: Record<string, unknown> | null; message: string | null }>>(`/api/containers/${id}`).then((r) => r.data),
  action: (id: string, action: 'start' | 'stop' | 'restart' | 'kill') => apiFetch<ApiEnvelope<{ action: string; state: string; status: unknown }>>(`/api/containers/${id}/action`, { method: 'POST', body: { action } }).then((r) => r.data),
  logs: (id: string, tail = 300) => apiFetch<ApiEnvelope<{ logs: string; available: boolean; message: string | null }>>(`/api/containers/${id}/logs?tail=${tail}`).then((r) => r.data),
  stats: (id: string) => apiFetch<ApiEnvelope<ContainerStats>>(`/api/containers/${id}/stats`).then((r) => r.data),
  remove: (id: string) => apiFetch(`/api/containers/${id}`, { method: 'DELETE' }),
};

// ---- Backups ----------------------------------------------------------

export const backupsApi = {
  list: (params: { page?: number; type?: string; status?: string; project_id?: string; database_instance_id?: string; game_server_id?: string; per_page?: number } = {}) => {
    const q = new URLSearchParams();
    Object.entries(params).forEach(([k, v]) => v !== undefined && v !== '' && q.set(k, String(v)));
    return apiFetch<Paginated<Backup>>(`/api/backups?${q.toString()}`);
  },
  create: (payload: { type: 'project' | 'database' | 'game_server' | 'configuration'; project_id?: string; database_instance_id?: string; game_server_id?: string }) =>
    apiFetch<{ data: Backup; message: string }>('/api/backups', { method: 'POST', body: payload }),
  restore: (id: string) => apiFetch<{ data: Backup; message: string }>(`/api/backups/${id}/restore`, { method: 'POST' }),
  verify: (id: string) => apiFetch<{ data: Backup; message: string }>(`/api/backups/${id}/verify`, { method: 'POST' }),
  remove: (id: string) => apiFetch(`/api/backups/${id}`, { method: 'DELETE' }),
  downloadUrl: (id: string) => `${API_BASE}/api/backups/${id}/download`,
};

// ---- Terminal ---------------------------------------------------------

export const terminalApi = {
  issue: (payload: { project_id?: string; game_server_id?: string; mode: 'shell' | 'console' }) => apiFetch<ApiEnvelope<TerminalTicket>>('/api/terminal/tickets', { method: 'POST', body: payload }).then((r) => r.data),
  sessions: () => apiFetch<ApiEnvelope<Array<Record<string, unknown>>>>('/api/terminal/sessions').then((r) => r.data),
};

// ---- Settings / templates / tokens / infra ---------------------------

export const settingsApi = {
  get: () => apiFetch<ApiEnvelope<{ settings: ServerSettings; system: Record<string, unknown> }>>('/api/settings').then((r) => r.data),
  update: (payload: Record<string, unknown>) => apiFetch<{ data: { settings: ServerSettings; system: Record<string, unknown> }; message: string }>('/api/settings', { method: 'PUT', body: payload }),
  testWebhook: () => apiFetch<{ data: unknown; message: string }>('/api/settings/test-webhook', { method: 'POST' }),
};

export const templatesApi = {
  runtime: () => apiFetch<ApiEnvelope<RuntimeTemplate[]>>('/api/runtime-templates').then((r) => r.data),
  createRuntime: (payload: Record<string, unknown>) => apiFetch<ApiEnvelope<RuntimeTemplate>>('/api/runtime-templates', { method: 'POST', body: payload }).then((r) => r.data),
  updateRuntime: (id: number, payload: Record<string, unknown>) => apiFetch<ApiEnvelope<RuntimeTemplate>>(`/api/runtime-templates/${id}`, { method: 'PATCH', body: payload }),
  deleteRuntime: (id: number) => apiFetch(`/api/runtime-templates/${id}`, { method: 'DELETE' }),
  createGame: (payload: Record<string, unknown>) => apiFetch<{ data: GameTemplate; message?: string }>('/api/game-templates', { method: 'POST', body: payload }),
  updateGame: (id: number, payload: Record<string, unknown>) => apiFetch<{ data: GameTemplate; message: string }>(`/api/game-templates/${id}`, { method: 'PATCH', body: payload }),
  deleteGame: (id: number) => apiFetch(`/api/game-templates/${id}`, { method: 'DELETE' }),
};

export const tokensApi = {
  list: () => apiFetch<ApiEnvelope<ApiToken[]>>('/api/tokens').then((r) => r.data),
  create: (payload: { name: string; abilities?: string[]; expires_in_days?: number }) => apiFetch<ApiEnvelope<ApiToken>>('/api/tokens', { method: 'POST', body: payload }).then((r) => r.data),
  revoke: (id: number) => apiFetch(`/api/tokens/${id}`, { method: 'DELETE' }),
};

export const infrastructureApi = {
  providers: () => apiFetch<ApiEnvelope<Array<Record<string, unknown>>>>('/api/infrastructure/providers').then((r) => r.data),
  createProvider: (payload: Record<string, unknown>) => apiFetch<ApiEnvelope<Record<string, unknown>>>('/api/infrastructure/providers', { method: 'POST', body: payload }).then((r) => r.data),
  updateProvider: (id: string, payload: Record<string, unknown>) => apiFetch<ApiEnvelope<Record<string, unknown>>>(`/api/infrastructure/providers/${id}`, { method: 'PATCH', body: payload }).then((r) => r.data),
  deleteProvider: (id: string) => apiFetch(`/api/infrastructure/providers/${id}`, { method: 'DELETE' }),
  sshKeys: () => apiFetch<ApiEnvelope<Array<Record<string, unknown>>>>('/api/infrastructure/ssh-keys').then((r) => r.data),
  createSshKey: (payload: Record<string, unknown>) => apiFetch<ApiEnvelope<Record<string, unknown>>>('/api/infrastructure/ssh-keys', { method: 'POST', body: payload }).then((r) => r.data),
  deleteSshKey: (id: string) => apiFetch(`/api/infrastructure/ssh-keys/${id}`, { method: 'DELETE' }),
};

export type { DatabaseEngine, DomainType };
