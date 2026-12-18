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
  passkeys_count?: number;
  created_at: ISODate;
};

export type Passkey = {
  id: number;
  name: string;
  aaguid: string | null;
  transports: string[] | null;
  sign_count: number;
  last_used_at: ISODate | null;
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

export type AddonId = 'ffmpeg' | 'aria2' | 'imagemagick' | 'chromium' | 'firefox';

export type Addon = {
  id: AddonId;
  name: string;
  category: string;
  icon: string;
  summary: string;
  description: string;
  binaries: string[];
  env_variables: string[];
  approx_size_mb: number;
  recommended_memory_mb: number | null;
};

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
  addons: AddonId[];
  start_command: string | null;
  working_directory: string | null;
  port: number;
  host_port: number | null;
  expose_host_port?: boolean;
  public_host?: string | null;
  direct_url?: string | null;
  auto_domain?: boolean;
  auto_domain_preview?: string | null;
  auto_domain_source?: 'default_domain' | 'sslip' | null;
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
  detected_meta?: DetectedRuntimeMeta | null;
  sftp_enabled?: boolean;
  sftp_username?: string | null;
  sftp_port?: number | null;
  sftp_container_name?: string | null;
  domains?: Domain[];
  environment_variables?: EnvironmentVariable[];
  databases?: DatabaseInstance[];
  created_at: ISODate;
  updated_at: ISODate;
  stats?: ContainerStats | null;
};

export type DetectedRuntimeMeta = {
  runtime?: string;
  framework?: string | null;
  package_manager?: string | null;
  install_command?: string | null;
  build_command?: string | null;
  start_command?: string | null;
  effective_start_command?: string | null;
  output_directory?: string | null;
  entrypoint?: string | null;
  default_port?: number | null;
  default_version?: string | null;
  health_path?: string | null;
  is_worker?: boolean;
  detected_files?: string[];
  [key: string]: unknown;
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
  custom_nginx_config?: string | null;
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
  category: 'application' | 'bot' | 'static' | 'database' | 'game' | 'custom';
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

export type DomainProxyRoute = {
  path: string;
  target: string;
  read_timeout?: number | null;
  strip_prefix?: boolean;
  pass_host_header?: boolean;
  websocket?: boolean;
};

export type Domain = {
  id: string;
  project_id: string;
  host: string;
  aliases?: string[] | null;
  type: DomainType;
  target_port: number;
  protocol: 'http' | 'https' | 'ws' | 'wss';
  redirect_to: string | null;
  redirect_https: boolean;
  ssl_enabled: boolean;
  path_prefix: string | null;
  proxy_routes?: DomainProxyRoute[] | null;
  custom_headers: Record<string, string>;
  websocket: boolean;
  basic_auth_enabled?: boolean;
  basic_auth_configured?: boolean;
  rate_limit_avg?: number | null;
  rate_limit_burst?: number | null;
  ip_allowlist?: string[] | null;
  compression_enabled?: boolean;
  has_custom_ssl?: boolean;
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

export type LiveSslCheck = {
  host?: string;
  reachable: boolean;
  valid: boolean;
  trusted?: boolean;
  self_signed: boolean;
  issuer: string | null;
  subject: string | null;
  sans: string[];
  valid_from: ISODate | null;
  valid_to: ISODate | null;
  days_remaining: number | null;
  hostname_matches: boolean;
  http_redirects_to_https: boolean | null;
  protocol?: string | null;
  error: string | null;
  checked_at: ISODate;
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

// ---- Modrinth (Minecraft plugins, mods & modpacks) ------------------------

export type ModrinthProjectType = 'plugin' | 'mod' | 'modpack';

export type ModrinthContext = {
  minecraft_java: boolean;
  supported: boolean;
  reason: string | null;
  type: string | null;
  loader: string | null;
  loader_label: string | null;
  kind: 'plugin' | 'mod' | null;
  loaders: string[];
  project_types: ModrinthProjectType[];
  default_project_type: 'plugin' | 'mod' | null;
  install_folder: 'plugins' | 'mods' | null;
  modpack: boolean;
  game_version: string | null;
  game_version_source: 'variable' | 'logs' | 'unknown';
  note: string | null;
  game_versions: string[];
  folders: string[];
  api?: string;
};

export type ModrinthSearchHit = {
  project_id: string;
  slug: string | null;
  title: string;
  description: string;
  author: string;
  icon_url: string | null;
  downloads: number;
  follows: number;
  categories: string[];
  project_type: ModrinthProjectType;
  date_modified: string | null;
  license: string | null;
};

export type ModrinthSearchResponse = {
  hits: ModrinthSearchHit[];
  total_hits: number;
  offset: number;
  limit: number;
  filters: {
    query: string;
    project_type: ModrinthProjectType;
    loader: string;
    loaders: string[];
    game_version: string | null;
    index: string;
  };
};

export type ModrinthVersionFile = {
  id: string | null;
  filename: string;
  primary: boolean;
  size: number;
  hashes: { sha1: string | null; sha512: string | null };
};

export type ModrinthDependency = {
  version_id: string | null;
  project_id: string | null;
  dependency_type: 'required' | 'optional' | 'incompatible' | 'embedded' | string;
};

export type ModrinthVersion = {
  id: string;
  name: string;
  version_number: string;
  version_type: 'release' | 'beta' | 'alpha' | string;
  game_versions: string[];
  loaders: string[];
  date_published: string | null;
  downloads: number;
  files: ModrinthVersionFile[];
  dependencies: ModrinthDependency[];
};

export type ModrinthProject = {
  id: string;
  slug: string | null;
  title: string;
  description: string;
  icon_url: string | null;
  project_type: ModrinthProjectType;
  loaders: string[];
  game_versions: string[];
  downloads: number;
  followers: number;
  license: string | null;
  published: string | null;
  updated: string | null;
  source_url: string | null;
  issues_url: string | null;
  wiki_url: string | null;
  discord_url: string | null;
};

export type ModrinthProjectDetail = {
  project: ModrinthProject;
  versions: ModrinthVersion[];
  filters: {
    loader: string;
    loaders: string[];
    game_version: string | null;
    project_type: ModrinthProjectType;
  };
  install: {
    mode: 'file' | 'modpack';
    folder: 'plugins' | 'mods' | null;
    allowed: boolean;
    compatible: boolean;
    reason: string | null;
  };
};

export type ModrinthInstalledItem = {
  path: string;
  name: string;
  size: number;
  modified_at: string | null;
  tracked: boolean;
  install_id: number | null;
  project_id: string | null;
  project_slug: string | null;
  project_title: string | null;
  project_type: string | null;
  version_id: string | null;
  version_number: string | null;
  version_name: string | null;
  icon_url: string | null;
  installed_at: string | null;
  sha1: string | null;
  update_available: boolean;
  latest_version: {
    id: string;
    version_number: string;
    version_name: string | null;
    version_type: string | null;
    date_published: string | null;
  } | null;
};

export type ModrinthInstalledResponse = {
  supported: boolean;
  reason?: string | null;
  folder: 'plugins' | 'mods' | null;
  folders?: string[];
  loader?: string;
  loader_label?: string;
  game_version?: string | null;
  items: ModrinthInstalledItem[];
  checked_updates?: boolean;
};

export type ModrinthInstalledEntry = {
  id: number;
  project_id: string;
  project_slug: string | null;
  project_title: string;
  project_type: 'plugin' | 'mod';
  version_id: string;
  version_number: string;
  version_name: string | null;
  file_name: string;
  file_path: string;
  folder: 'plugins' | 'mods';
  size: number;
  sha1: string;
  sha512: string;
  icon_url: string | null;
  dependency: boolean;
};

export type ModrinthInstallResult = {
  installed: ModrinthInstalledEntry[];
  warnings: string[];
  removed: string[];
  restart_required: boolean;
  folder: string;
  message: string;
};

export type ModpackInstall = {
  id: string;
  game_server_id: string;
  project_id: string;
  project_slug: string | null;
  project_title: string;
  version_id: string;
  version_number: string;
  version_name: string | null;
  icon_url: string | null;
  file_name: string | null;
  status: 'queued' | 'installing' | 'completed' | 'failed';
  total_files: number;
  completed_files: number;
  current_step: string | null;
  log: string | null;
  error: string | null;
  summary: {
    files_installed?: number;
    overrides_applied?: number;
    skipped_client_files?: number;
    warnings?: string[];
  } | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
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
  auto_domain_enabled?: boolean;
  auto_domain_sslip_fallback?: boolean;
  internal_domain: string | null;
  default_dns_target: string | null;
  alert_webhook_url?: string | null;
  alert_webhook_secret_set?: boolean;
  telegram_bot_token_set?: boolean;
  telegram_chat_id?: string | null;
  discord_webhook_set?: boolean;
  smtp_host?: string | null;
  smtp_port?: number;
  smtp_username?: string | null;
  smtp_password_set?: boolean;
  smtp_encryption?: 'tls' | 'ssl' | 'none';
  mail_from_address?: string | null;
  mail_from_name?: string | null;
  alert_email_to?: string | null;
  email_configured?: boolean;
  notify_on_deploy_success?: boolean;
  notify_on_deploy_failed?: boolean;
  notify_on_alerts?: boolean;
  notify_telegram_enabled?: boolean;
  notify_discord_enabled?: boolean;
  notify_webhook_enabled?: boolean;
  notify_email_enabled?: boolean;
  notify_telegram_min_severity?: 'info' | 'warning' | 'critical';
  notify_discord_min_severity?: 'info' | 'warning' | 'critical';
  notify_webhook_min_severity?: 'info' | 'warning' | 'critical';
  notify_email_min_severity?: 'info' | 'warning' | 'critical';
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

export type DeployHookInfo = {
  enabled: boolean;
  url: string | null;
  webhook_secret?: string | null;
  deployment_method?: string;
  auto_deploy?: boolean;
  repo_branch?: string | null;
  github_url?: string;
  gitlab_url?: string;
  generic_url?: string;
};

export type FirewallRule = {
  id: string;
  to: string;
  action: string;
  direction: string;
  from: string;
  raw: string;
};

export type FirewallStatus = {
  managed: boolean;
  backend: 'ufw' | 'firewalld' | 'none';
  active: boolean;
  rules: FirewallRule[];
  raw: string;
  message?: string;
};

export type Fail2banJail = {
  name: string;
  currently_banned: number;
  total_banned: number;
  banned_ips: string[];
};

export type Fail2banStatus = {
  installed: boolean;
  running: boolean;
  jails: Fail2banJail[];
  message?: string;
};

export type EnvGroupVariable = {
  id: string;
  env_group_id: string;
  key: string;
  masked_value: string;
  is_secret: boolean;
  build_time: boolean;
  created_at?: ISODate;
  updated_at?: ISODate;
};

export type EnvGroup = {
  id: string;
  name: string;
  description: string | null;
  variables?: EnvGroupVariable[];
  projects?: Array<{ id: string; name: string; slug: string }>;
  created_at?: ISODate;
  updated_at?: ISODate;
};

export type CatalogApp = {
  id: string;
  name: string;
  category: string;
  tagline: string;
  image: string;
  port: number;
  start_command?: string | null;
  health_path: string;
  memory_limit_mb: number;
  cpu_limit: number;
  env: Array<{ key: string; value?: string; generate?: string; is_secret: boolean }>;
  docs_url?: string;
};

export type UptimeCheck = {
  id: number;
  uptime_monitor_id: string;
  status: 'up' | 'down';
  status_code: number | null;
  latency_ms: number | null;
  error_message: string | null;
  checked_at: ISODate;
};

export type UptimeMonitor = {
  id: string;
  name: string;
  url: string;
  method: 'GET' | 'HEAD' | 'POST';
  interval_seconds: number;
  timeout_seconds: number;
  expected_status: number;
  keyword: string | null;
  enabled: boolean;
  status: 'up' | 'down' | 'pending';
  last_status_code: number | null;
  last_latency_ms: number | null;
  last_error: string | null;
  ssl_expires_at: ISODate | null;
  uptime_24h: number | null;
  consecutive_failures: number;
  last_checked_at: ISODate | null;
  project_id: string | null;
  project?: { id: string; name: string; slug: string } | null;
  checks?: UptimeCheck[];
  created_at?: ISODate;
  updated_at?: ISODate;
};

export type ScheduledTaskRun = {
  id: string;
  scheduled_task_id: string;
  status: 'running' | 'succeeded' | 'failed';
  exit_code: number | null;
  output: string | null;
  duration_ms: number | null;
  triggered_by: string;
  started_at: ISODate;
  finished_at: ISODate | null;
};

export type ScheduledTask = {
  id: string;
  name: string;
  target_type: 'project' | 'game_server';
  target_id: string;
  command: string;
  cron_expression: string;
  enabled: boolean;
  timeout_seconds: number;
  last_status: string | null;
  last_run_at: ISODate | null;
  next_run_at: ISODate | null;
  runs?: ScheduledTaskRun[];
  created_at?: ISODate;
  updated_at?: ISODate;
};

export type DatabaseQueryResult = {
  exit_code: number;
  output: string;
  duration_ms: number;
};

export type MinecraftProperties = {
  exists: boolean;
  properties: Record<string, string>;
  raw: string;
};

export type MinecraftPlayers = {
  online: number;
  max: number;
  players: string[];
  raw: string;
};
