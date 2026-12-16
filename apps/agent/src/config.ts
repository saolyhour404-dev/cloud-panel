import os from 'node:os';
import path from 'node:path';

export type AgentConfig = {
  host: string;
  port: number;
  token: string;
  nodeName: string;
  stateDir: string;
  hostRoot: string;
  dockerSocket: string;
  helperImage: string;
  panelNetwork: string;
  publicHost: string;
  version: string;
  maxUploadMb: number;
  maxBuildMinutes: number;
  terminalIdleTimeoutMs: number;
  terminalMaxDurationMs: number;
  traefikNetwork: string;
  traefikContainer: string;
  traefikDynamicDir: string;
  buildTimeoutMs: number;
  buildCpuLimit: number;
  firewallEnabled: boolean;
};

function intEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function floatEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
  const hostRoot = process.env.AGENT_HOST_ROOT || '/';
  const token = process.env.AGENT_TOKEN || '';
  const stateDir = path.resolve(process.env.AGENT_STATE_DIR || '/var/lib/cloud-panel/agent');
  return {
    host: process.env.AGENT_HOST || '0.0.0.0',
    port: intEnv('AGENT_PORT', 9090),
    token,
    nodeName: process.env.AGENT_NODE_NAME || 'local-node',
    stateDir,
    hostRoot,
    dockerSocket: process.env.DOCKER_SOCKET || '/var/run/docker.sock',
    helperImage: process.env.AGENT_HELPER_IMAGE || 'alpine:3.20',
    panelNetwork: process.env.PANEL_NETWORK || 'cloud-panel',
    publicHost: process.env.AGENT_PUBLIC_HOST || '127.0.0.1',
    version: process.env.AGENT_VERSION || '1.0.0',
    maxUploadMb: intEnv('AGENT_MAX_UPLOAD_MB', 512),
    maxBuildMinutes: intEnv('AGENT_MAX_BUILD_MINUTES', 30),
    terminalIdleTimeoutMs: intEnv('AGENT_TERMINAL_IDLE_TIMEOUT_MS', 15 * 60 * 1000),
    terminalMaxDurationMs: intEnv('AGENT_TERMINAL_MAX_DURATION_MS', 4 * 60 * 60 * 1000),
    traefikNetwork: process.env.TRAEFIK_NETWORK || 'cloud-panel',
    traefikContainer: process.env.AGENT_TRAEFIK_CONTAINER || 'cp-traefik',
    traefikDynamicDir: path.resolve(process.env.AGENT_TRAEFIK_DYNAMIC_DIR || path.join(stateDir, 'traefik-dynamic')),
    buildTimeoutMs: intEnv('AGENT_BUILD_TIMEOUT_MS', 30 * 60 * 1000),
    // Docker builds are CPU-bound (npm/composer/Go). Allow up to 75% of cores
    // (capped between 1 and 4 by default) so builds stay fast without starving live apps.
    buildCpuLimit: Math.max(0, floatEnv('AGENT_BUILD_CPU_LIMIT', Math.max(1, Math.min(Math.floor(os.cpus().length * 0.75) || 1, 4)))),
    // Open/close published workload ports in the host firewall (UFW or firewalld) automatically.
    firewallEnabled: !['0', 'false', 'off', 'no'].includes(String(process.env.AGENT_FIREWALL_ENABLED ?? 'true').trim().toLowerCase()),
    ...overrides,
  };
}

export function assertConfig(config: AgentConfig): void {
  if (!config.token || config.token.length < 24) {
    throw new Error(
      'AGENT_TOKEN must be set to a strong random value (at least 24 characters). Generate one with: openssl rand -hex 32',
    );
  }
}
