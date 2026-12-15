import type {
  DeploymentStatus,
  DomainType,
  NodeRole,
  NodeStatus,
  ProjectStatus,
} from '@cloud-panel/types';

export * from './format';

export const PROJECT_STATUS_LABELS: Record<ProjectStatus, string> = {
  draft: 'Draft',
  deploying: 'Deploying',
  running: 'Running',
  stopped: 'Stopped',
  failed: 'Failed',
  degraded: 'Degraded',
};

export const DEPLOYMENT_STATUS_LABELS: Record<DeploymentStatus, string> = {
  queued: 'Queued',
  preparing: 'Preparing source',
  building: 'Building image',
  deploying: 'Starting container',
  healthcheck: 'Health check',
  success: 'Live',
  failed: 'Failed',
  cancelled: 'Cancelled',
  rolled_back: 'Rolled back',
};

export const DEPLOYMENT_STEPS = [
  'queued',
  'preparing',
  'building',
  'deploying',
  'healthcheck',
  'success',
] as const;

export const NODE_ROLES: { value: NodeRole; label: string; description: string }[] = [
  { value: 'web', label: 'Web applications', description: 'Runtimes, static sites and reverse-proxied apps' },
  { value: 'game', label: 'Game servers', description: 'Minecraft, SA-MP, FiveM and custom game images' },
  { value: 'database', label: 'Databases', description: 'MySQL, MariaDB, PostgreSQL and Redis' },
  { value: 'general', label: 'General workloads', description: 'Anything that does not fit another role' },
];

export const NODE_STATUSES: NodeStatus[] = ['online', 'offline', 'degraded', 'maintenance', 'pending'];
export const DOMAIN_TYPES: DomainType[] = ['custom', 'subdomain', 'alias', 'wildcard'];

export const DATABASE_ENGINES = [
  { value: 'postgresql', label: 'PostgreSQL', versions: ['17', '16', '15'], port: 5432, icon: 'Database' },
  { value: 'mysql', label: 'MySQL', versions: ['8.4', '8.0'], port: 3306, icon: 'Database' },
  { value: 'mariadb', label: 'MariaDB', versions: ['11.4', '10.11'], port: 3306, icon: 'Database' },
  { value: 'redis', label: 'Redis', versions: ['7.4', '7.2'], port: 6379, icon: 'Zap' },
] as const;

export const DEPLOYMENT_METHODS = [
  { value: 'github', label: 'GitHub repository', description: 'Clone a public or token-authenticated GitHub repository' },
  { value: 'gitlab', label: 'GitLab repository', description: 'Clone from gitlab.com or a self-hosted GitLab' },
  { value: 'git', label: 'Git repository URL', description: 'Any HTTP(S) or SSH-cloneable Git repository' },
  { value: 'zip', label: 'ZIP upload', description: 'Upload a project archive from your computer' },
  { value: 'local', label: 'Local folder (cloudctl)', description: 'Upload from your machine using the cloudctl CLI' },
  { value: 'dockerfile', label: 'Dockerfile', description: 'Build from a Dockerfile in a Git repository' },
  { value: 'docker_compose', label: 'Docker Compose', description: 'Deploy using an existing compose project' },
  { value: 'image', label: 'Prebuilt Docker image', description: 'Run an image from a registry without building' },
] as const;

export const DEFAULT_IGNORE_PATTERNS = [
  '.git',
  '.gitignore',
  'node_modules',
  'vendor',
  '.env',
  '.env.*',
  '!.env.example',
  'dist',
  'build',
  '.next',
  '.nuxt',
  '__pycache__',
  '*.pyc',
  '.venv',
  'venv',
  'coverage',
  '.turbo',
  '.cache',
  '*.log',
  'tmp',
  '.DS_Store',
];

export const METRIC_COLORS: Record<string, string> = {
  cpu: '#7c5cff',
  memory: '#22c55e',
  disk: '#f59e0b',
  network: '#38bdf8',
};

export type StatusTone = 'success' | 'warning' | 'danger' | 'info' | 'neutral' | 'purple';

export const PROJECT_STATUS_TONES: Record<string, StatusTone> = {
  running: 'success',
  success: 'success',
  online: 'success',
  active: 'success',
  healthy: 'success',
  completed: 'success',
  verified: 'success',
  installed: 'success',
  deploying: 'info',
  building: 'info',
  preparing: 'info',
  queued: 'info',
  healthcheck: 'info',
  provisioning: 'info',
  installing: 'info',
  starting: 'info',
  stopping: 'info',
  restarting: 'info',
  issuing: 'info',
  pending: 'warning',
  draft: 'neutral',
  stopped: 'neutral',
  offline: 'danger',
  failed: 'danger',
  error: 'danger',
  unhealthy: 'danger',
  expired: 'danger',
  expiring: 'warning',
  degraded: 'warning',
  maintenance: 'warning',
  warning: 'warning',
  critical: 'danger',
  open: 'danger',
  acknowledged: 'warning',
  resolved: 'success',
  rolled_back: 'warning',
  cancelled: 'neutral',
};

export const RUNTIME_LOGOS: Record<string, string> = {
  laravel: 'L',
  php: 'PHP',
  node: 'JS',
  next: 'N',
  react: 'R',
  python: 'Py',
  django: 'DJ',
  fastapi: 'FA',
  flask: 'FL',
  go: 'GO',
  static: 'WWW',
  nginx: 'NGINX',
  dockerfile: 'DOCKER',
  image: 'IMG',
};
