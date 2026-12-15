/**
 * Shared API contracts for the Cloud Panel dashboard, CLI and agent.
 * These mirror the JSON resources returned by apps/api.
 */

export type ISODate = string;

export type Paginated<T> = {
  data: T[];
  meta: {
    current_page: number;
    last_page: number;
    per_page: number;
    total: number;
  };
  links?: { next?: string | null; prev?: string | null };
};

export type ApiEnvelope<T> = {
  data: T;
  message?: string;
};

export type ApiError = {
  message: string;
  errors?: Record<string, string[]>;
  code?: string;
};

export type User = {
  id: number;
  name: string;
  email: string;
  is_admin: boolean;
  two_factor_enabled: boolean;
  created_at: ISODate;
};

export type ProjectStatus =
  | 'draft'
  | 'deploying'
  | 'running'
  | 'stopped'
  | 'failed'
  | 'degraded';

export type ProjectType = 'application' | 'static' | 'game' | 'database' | 'custom';

export type DeploymentMethod =
  | 'github'
  | 'gitlab'
  | 'git'
  | 'zip'
  | 'local'
  | 'dockerfile'
  | 'docker_compose'
  | 'image';

export type Project = {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  type: ProjectType;
  runtime: string;
  runtime_version: string | null;
  deployment_method: DeploymentMethod;
  repo_url: string | null;
  repo_branch: string | null;
  image: string | null;
  build_config: BuildConfig;
  start_command: string | null;
  working_directory: string | null;
  port: number;
  health_path: string | null;
  health_check_grace_seconds: number;
  auto_deploy: boolean;
  webhook_url?: string;
  domains_count?: number;
  backup_schedule: string | null;
  backup_retention_days: number | null;
  cpu_limit: number;
  memory_limit_mb: number;
  storage_limit_mb: number;
  status: ProjectStatus;
  desired_state: 'running' | 'stopped';
  node_id: string | null;
  node?: Pick<Node, 'id' | 'name' | 'status' | 'location'> | null;
  active_deployment_id: string | null;
  active_deployment?: Deployment | null;
  latest_deployment?: Deployment | null;
  domains?: Domain[];
  environment_variables?: EnvironmentVariable[];
  databases?: DatabaseInstance[];
  created_at: ISODate;
  updated_at: ISODate;
  stats?: ContainerStats | null;
};

export type BuildConfig = {
  install_command?: string | null;
  build_command?: string | null;
  start_command?: string | null;
  output_directory?: string | null;
  dockerfile_path?: string | null;
  compose_file?: string | null;
  service_name?: string | null;
  build_args?: Record<string, string>;
  base_image?: string | null;
  env?: Record<string, string>;
  [key: string]: unknown;
};

export type EnvironmentVariable = {
  id: string;
  key: string;
  value: string;
  is_secret: boolean;
  build_time: boolean;
  created_at?: ISODate;
};

export type DeploymentStatus =
  | 'queued'
  | 'preparing'
  | 'building'
  | 'deploying'
  | 'healthcheck'
  | 'success'
  | 'failed'
  | 'cancelled'
  | 'rolled_back';

export type Deployment = {
  id: string;
  project_id: string;
  number: number;
  status: DeploymentStatus;
  step: string | null;
  progress: number;
  commit_sha: string | null;
  commit_message: string | null;
  image_tag: string | null;
  container_name: string | null;
  build_logs: string | null;
  error_message: string | null;
  rollback_of_id: string | null;
  meta?: Record<string, unknown> | null;
  triggered_by: string | null;
  started_at: ISODate | null;
  finished_at: ISODate | null;
  created_at: ISODate;
  duration_seconds?: number | null;
  project?: Pick<Project, 'id' | 'name' | 'slug' | 'runtime'>;
};

export type RuntimeTemplate = {
  id: number;
  slug: string;
  name: string;
  category: 'application' | 'static' | 'database' | 'game' | 'custom';
  description: string | null;
  icon: string | null;
  dockerfile: string | null;
  build_command: string | null;
  start_command: string | null;
  default_port: number;
  health_path: string | null;
  version_options: string[];
  default_version: string | null;
  is_builtin: boolean;
  config: Record<string, unknown>;
};

export type NodeStatus = 'online' | 'offline' | 'degraded' | 'maintenance' | 'pending';
export type NodeRole = 'web' | 'game' | 'database' | 'general';

export type NodeMetrics = {
  cpu_percent: number;
  memory_used_mb: number;
  memory_total_mb: number;
  disk_used_gb: number;
  disk_total_gb: number;
  network_rx_bytes: number;
  network_tx_bytes: number;
  load_average?: number[];
  containers_running?: number;
  containers_total?: number;
  cpu_cores?: number;
  hostname?: string;
  uptime_seconds?: number;
  docker_connected?: boolean;
  collected_at?: string;
};

export type Node = {
  id: string;
  name: string;
  hostname: string | null;
  agent_url: string;
  status: NodeStatus;
  roles: NodeRole[];
  labels: Record<string, string>;
  location: string | null;
  cpu_cores: number | null;
  memory_total_mb: number | null;
  disk_total_mb: number | null;
  is_local: boolean;
  maintenance_mode: boolean;
  last_heartbeat_at: ISODate | null;
  agent_version: string | null;
  metrics: NodeMetrics | null;
  projects_count?: number;
  game_servers_count?: number;
  databases_count?: number;
  created_at: ISODate;
};

export type ContainerStats = {
  cpu_percent: number;
  memory_usage_mb: number;
  memory_limit_mb: number;
  memory_percent: number;
  network_rx_bytes: number;
  network_tx_bytes: number;
  pids?: number;
};

export type Container = {
  id: string;
  node_id: string | null;
  project_id: string | null;
  game_server_id: string | null;
  database_instance_id: string | null;
  name: string;
  docker_id: string | null;
  image: string | null;
  status: 'running' | 'stopped' | 'restarting' | 'exited' | 'paused' | 'unknown';
  state: string | null;
  ports: { container: number; host?: number; protocol?: string }[];
  stats: ContainerStats | null;
  node?: Pick<Node, 'id' | 'name' | 'status'>;
  project?: Pick<Project, 'id' | 'name' | 'slug'>;
  game_server?: Pick<GameServer, 'id' | 'name'> | null;
  database?: Pick<DatabaseInstance, 'id' | 'name' | 'engine'> | null;
  last_seen_at: ISODate | null;
};

export type DomainType = 'custom' | 'subdomain' | 'alias' | 'wildcard';

export type Domain = {
  id: string;
  project_id: string;
  host: string;
  type: DomainType;
  target_port: number;
  protocol: 'http' | 'https' | 'ws' | 'wss';
  redirect_to: string | null;
  redirect_https: boolean;
  ssl_enabled: boolean;
  path_prefix: string | null;
  custom_headers: Record<string, string>;
  websocket: boolean;
  health_path: string | null;
  verification_token: string | null;
  verified_at: ISODate | null;
  status: 'pending' | 'verifying' | 'active' | 'error' | 'disabled';
  dns_mode: 'cloudflare' | 'manual';
  cloudflare_account_id: string | null;
  cloudflare_zone_id: string | null;
  cloudflare_zone_name?: string | null;
  proxied: boolean;
  router_name: string | null;
  error_message: string | null;
  certificate?: SslCertificate | null;
  project?: Pick<Project, 'id' | 'name' | 'slug' | 'status'>;
  created_at: ISODate;
};

export type DnsRecord = {
  id: string;
  domain_id: string | null;
  cloudflare_account_id: string | null;
  zone_id: string;
  cloudflare_record_id: string | null;
  type: 'A' | 'AAAA' | 'CNAME' | 'TXT';
  name: string;
  content: string;
  ttl: number;
  proxied: boolean;
  status: 'pending' | 'active' | 'error';
  synced_at: ISODate | null;
};

export type SslCertificate = {
  id: string;
  domain_id: string | null;
  primary_domain: string;
  domains: string[];
  issuer: string | null;
  status: 'pending' | 'issuing' | 'active' | 'expiring' | 'expired' | 'error' | 'internal';
  expires_at: ISODate | null;
  issued_at: ISODate | null;
  renewal_status: 'idle' | 'scheduled' | 'renewing' | 'failed';
  days_remaining: number | null;
  last_checked_at: ISODate | null;
  error_message: string | null;
};

export type CloudflareAccount = {
  id: string;
  name: string;
  account_email: string | null;
  status: 'unverified' | 'active' | 'error';
  last_verified_at: ISODate | null;
  token_last_four: string | null;
  zones?: CloudflareZone[];
  created_at: ISODate;
};

export type CloudflareZone = {
  id: string;
  name: string;
  status: string;
  name_servers?: string[];
};

export type GameTemplate = {
  id: number;
  slug: string;
  name: string;
  game: string;
  description: string | null;
  icon: string | null;
  docker_images: Record<string, string>;
  default_image: string;
  default_port: number;
  additional_ports: number[];
  protocol: 'tcp' | 'udp' | 'both';
  startup_command: string | null;
  stop_command: string | null;
  working_dir: string | null;
  version_options: string[];
  variables: GameVariable[];
  is_builtin: boolean;
  supports_players: boolean;
  supports_rcon: boolean;
  default_version: string | null;
};

export type GameVariable = {
  key: string;
  label: string;
  description?: string;
  default?: string;
  required?: boolean;
  secret?: boolean;
  type?: 'string' | 'text' | 'number' | 'boolean' | 'select';
  options?: string[];
};

export type GameServerStatus = 'installing' | 'starting' | 'running' | 'stopping' | 'offline' | 'error';

export type GameServer = {
  id: string;
  name: string;
  node_id: string;
  game_template_id: number;
  template?: GameTemplate;
  node?: Pick<Node, 'id' | 'name' | 'status' | 'location'>;
  container_name: string | null;
  volume_name: string | null;
  image: string | null;
  version: string | null;
  working_dir: string | null;
  host_port: number | null;
  public_host: string | null;
  sftp_port: number | null;
  backup_schedule: string | null;
  backup_retention_days: number | null;
  last_error: string | null;
  updated_at: ISODate;
  status: GameServerStatus;
  install_status: 'pending' | 'installing' | 'installed' | 'failed';
  cpu_limit: number;
  memory_limit_mb: number;
  disk_limit_mb: number;
  port: number;
  additional_ports: { port: number; protocol: string }[];
  startup_command: string | null;
  environment: Record<string, string>;
  variables: Record<string, string>;
  player_count: number | null;
  max_players: number | null;
  sftp_username: string | null;
  last_status_at: ISODate | null;
  created_at: ISODate;
  stats?: ContainerStats | null;
};

export type DatabaseEngine = 'mysql' | 'mariadb' | 'postgresql' | 'redis';
export type DatabaseStatus = 'provisioning' | 'running' | 'stopped' | 'restarting' | 'error';

export type DatabaseInstance = {
  id: string;
  name: string;
  engine: DatabaseEngine;
  version: string;
  node_id: string;
  node?: Pick<Node, 'id' | 'name' | 'status'>;
  status: DatabaseStatus;
  container_name: string | null;
  volume_name: string | null;
  last_error: string | null;
  last_health_check_at: ISODate | null;
  internal_host: string | null;
  internal_port: number;
  public_exposed: boolean;
  public_port: number | null;
  cpu_limit: number;
  memory_limit_mb: number;
  storage_limit_mb: number;
  health_status: 'healthy' | 'unhealthy' | 'unknown';
  backup_schedule: string | null;
  backup_retention_days: number;
  last_backup_at: ISODate | null;
  credentials?: DatabaseCredential[];
  projects?: Pick<Project, 'id' | 'name' | 'slug'>[];
  created_at: ISODate;
  stats?: ContainerStats | null;
};

export type DatabaseCredential = {
  id: string;
  username: string | null;
  password?: string;
  database_name: string | null;
  privileges: string | null;
  is_default: boolean;
  revealed?: boolean;
  connection_string?: string;
};

export type BackupStatus = 'pending' | 'running' | 'completed' | 'failed' | 'restoring' | 'restored' | 'verified';

export type Backup = {
  id: string;
  name: string;
  type: 'project' | 'database' | 'game_server' | 'volume' | 'configuration';
  status: BackupStatus;
  project_id: string | null;
  database_instance_id: string | null;
  game_server_id: string | null;
  filename: string | null;
  disk: string;
  size_bytes: number | null;
  checksum: string | null;
  verified_at: ISODate | null;
  restored_at: ISODate | null;
  error_message: string | null;
  notes: string | null;
  triggered_by: string;
  created_at: ISODate;
  completed_at: ISODate | null;
  project?: Pick<Project, 'id' | 'name'>;
  database?: Pick<DatabaseInstance, 'id' | 'name' | 'engine'>;
  game_server?: Pick<GameServer, 'id' | 'name'>;
};

export type MetricPoint = {
  value: number;
  recorded_at: ISODate;
};

export type MetricSeries = {
  metric: string;
  unit: string;
  points: MetricPoint[];
};

export type MonitoringOverview = {
  current: {
    cpu_percent: number;
    memory_percent: number;
    disk_percent: number;
    network_rx_bytes: number;
    network_tx_bytes: number;
    running_containers: number;
    total_containers: number;
  };
  series: MetricSeries[];
  nodes: Array<{
    id: string;
    name: string;
    status: NodeStatus;
    cpu_percent: number;
    memory_percent: number;
    disk_percent: number;
    last_heartbeat_at: ISODate | null;
  }>;
  range: string;
  generated_at: ISODate;
};

export type Alert = {
  id: string;
  type: string;
  severity: 'info' | 'warning' | 'critical';
  title: string;
  message: string;
  status: 'open' | 'acknowledged' | 'resolved';
  triggered_at: ISODate;
  resolved_at: ISODate | null;
  metadata: Record<string, unknown> | null;
};

export type ActivityLog = {
  id: number;
  action: string;
  description: string;
  subject_type: string | null;
  subject_id: string | null;
  user?: Pick<User, 'id' | 'name'> | null;
  ip_address: string | null;
  properties: Record<string, unknown> | null;
  created_at: ISODate;
};

export type Overview = {
  stats: {
    projects_total: number;
    applications_running: number;
    game_servers_running: number;
    game_servers_total: number;
    databases_total: number;
    databases_running: number;
    nodes_online: number;
    nodes_total: number;
    domains_active: number;
    deployments_total: number;
  };
  usage: {
    cpu_percent: number;
    memory_percent: number;
    memory_used_mb: number;
    memory_total_mb: number;
    disk_percent: number;
    disk_used_gb: number;
    disk_total_gb: number;
    network_rx_bytes: number;
    network_tx_bytes: number;
  };
  nodes: Node[];
  recent_deployments: Deployment[];
  recent_activity: ActivityLog[];
  alerts: Alert[];
  certificates_expiring: SslCertificate[];
  generated_at: ISODate;
};

export type ApiToken = {
  id: number;
  name: string;
  abilities: string[];
  last_used_at: ISODate | null;
  expires_at: ISODate | null;
  created_at: ISODate;
  token?: string;
};

export type SessionInfo = {
  id: string;
  ip_address: string | null;
  user_agent: string | null;
  last_activity: number;
  is_current: boolean;
};

export type TerminalTicket = {
  ticket: string;
  expires_at: ISODate;
  websocket_url: string;
  session_id: string;
};

export type ServerSettings = {
  panel_name: string;
  panel_url: string;
  default_domain: string | null;
  internal_domain: string | null;
  default_dns_target: string | null;
  alert_webhook_url?: string | null;
  alert_webhook_secret_set?: boolean;
  acme_email: string | null;
  traefik_network: string;
  docker_socket_proxy: boolean;
  alert_cpu_threshold: number;
  alert_memory_threshold: number;
  alert_disk_threshold: number;
  ssl_expiry_warning_days: number;
  backup_retention_days: number;
  agent_heartbeat_interval: number;
  agent_offline_after: number;
  updated_at?: ISODate;
};

export type FileEntry = {
  name: string;
  path: string;
  type: 'file' | 'directory' | 'symlink';
  size: number;
  mode: string;
  modified_at: ISODate | null;
  mime_type?: string | null;
};

export type ServiceHealth = {
  status: 'ok' | 'degraded' | 'down';
  checks: Record<string, { ok: boolean; message?: string; latency_ms?: number }>;
  timestamp: ISODate;
};

export type AgentContainer = {
  id: string;
  name: string;
  names: string[];
  image: string;
  imageId?: string;
  state: string;
  status: string;
  created: number;
  labels: Record<string, string>;
  ports: { container: number; host?: number; protocol: string; public?: number }[];
};
