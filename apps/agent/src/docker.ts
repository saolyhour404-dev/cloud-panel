import { PassThrough, Readable } from 'node:stream';
import { spawn } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Docker from 'dockerode';
import tar from 'tar-stream';
import type { AgentConfig } from './config.js';
import { DockerOperationError, HttpError, NotFoundError, ValidationError, dockerErrorStatus, errorMessage, isPortAllocationError } from './errors.js';

export const MANAGED_LABEL = 'cloud-panel.managed';
export const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{1,127}$/;
export const IMAGE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,300}$/;
const VOLUME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;

/** Capabilities kept for ordinary application/database/game containers. */
const SAFE_CAPABILITIES = [
  'CHOWN',
  'DAC_OVERRIDE',
  'FSETID',
  'FOWNER',
  'KILL',
  'SETGID',
  'SETUID',
  'SETPCAP',
  'NET_BIND_SERVICE',
  'SYS_CHROOT',
];

export type RunContainerSpec = {
  name: string;
  image: string;
  env?: Record<string, string>;
  labels?: Record<string, string>;
  cmd?: string[] | null;
  entrypoint?: string[] | null;
  workingDir?: string | null;
  cpuLimit?: number | null;
  memoryLimitMb?: number | null;
  storageLimitMb?: number | null;
  ports?: { container: number; host?: number | null; protocol?: 'tcp' | 'udp' }[];
  network?: string | null;
  networkAliases?: string[];
  restartPolicy?: 'no' | 'always' | 'unless-stopped' | 'on-failure';
  healthcheck?: {
    test: string[];
    intervalMs?: number;
    timeoutMs?: number;
    retries?: number;
    startPeriodMs?: number;
  } | null;
  volumes?: { name: string; target: string; readOnly?: boolean }[];
  tty?: boolean;
  openStdin?: boolean;
  readOnlyRootfs?: boolean;
  user?: string | null;
  registry?: { server?: string; username: string; password: string } | null;
};

export type ContainerStatus = {
  name: string;
  id: string;
  image: string;
  imageId: string;
  state: string;
  running: boolean;
  status: string;
  health: string | null;
  restartCount: number;
  exitCode: number;
  startedAt: string | null;
  finishedAt: string | null;
  created: string | null;
  ports: { container: number; host?: number; protocol: string }[];
  labels: Record<string, string>;
};

export type BuildSpec = {
  tag: string;
  tarPath: string;
  dockerfile?: string | null;
  buildArgs?: Record<string, string>;
  labels?: Record<string, string>;
  noCache?: boolean;
  pull?: boolean;
  onLog?: (line: string) => void;
};

export type BuildResult = { imageId: string; tag: string; logs: string };

function authConfig(registry?: { server?: string; username: string; password: string } | null) {
  if (!registry?.username) return undefined;
  return {
    username: registry.username,
    password: registry.password,
    serveraddress: registry.server || 'https://index.docker.io/v1/',
  };
}

export class DockerService {
  readonly docker: Docker;

  constructor(readonly config: AgentConfig) {
    this.docker = new Docker({ socketPath: config.dockerSocket });
  }

  async ping(): Promise<{ version: string; apiVersion: string; os: string; cpus: number; memoryTotalMb: number }> {
    await this.docker.ping();
    const version = await this.docker.version();
    const info = await this.docker.info();
    return {
      version: version.Version,
      apiVersion: version.ApiVersion,
      os: info.OperatingSystem,
      cpus: info.NCPU,
      memoryTotalMb: Math.round(info.MemTotal / 1024 / 1024),
    };
  }

  async listContainers(all = true) {
    const list = await this.docker.listContainers({ all });
    return list.map((c) => ({
      id: c.Id,
      name: (c.Names?.[0] || '').replace(/^\//, ''),
      names: (c.Names || []).map((n) => n.replace(/^\//, '')),
      image: c.Image,
      imageId: c.ImageID,
      state: c.State,
      status: c.Status,
      created: c.Created,
      labels: c.Labels || {},
      ports: (c.Ports || []).map((p) => ({
        container: p.PrivatePort,
        host: p.PublicPort || undefined,
        protocol: p.Type,
        public: p.PublicPort || undefined,
      })),
    }));
  }

  private async findContainer(name: string) {
    if (!NAME_PATTERN.test(name)) throw new ValidationError('Invalid container name');
    return this.docker.getContainer(name);
  }

  async inspect(name: string) {
    try {
      const container = await this.findContainer(name);
      const info = await container.inspect();
      return info;
    } catch (error) {
      const status = dockerErrorStatus(error);
      if (status === 404) throw new NotFoundError(`Container ${name} was not found`);
      throw error;
    }
  }

  async status(name: string): Promise<ContainerStatus> {
    const info = await this.inspect(name);
    const state = info.State || {};
    return {
      name: info.Name.replace(/^\//, ''),
      id: info.Id,
      image: info.Config?.Image || '',
      imageId: info.Image || '',
      state: state.Status || 'unknown',
      running: Boolean(state.Running),
      status: state.Status || 'unknown',
      health: state.Health?.Status ?? null,
      restartCount: info.RestartCount ?? 0,
      exitCode: state.ExitCode ?? 0,
      startedAt: state.StartedAt ?? null,
      finishedAt: state.FinishedAt ?? null,
      created: info.Created ?? null,
      ports: Object.entries(info.NetworkSettings?.Ports || {}).map(([key, bindings]) => {
        const [port, protocol] = key.split('/');
        const binding = Array.isArray(bindings) ? bindings[0] : null;
        return {
          container: Number.parseInt(port, 10),
          host: binding?.HostPort ? Number.parseInt(binding.HostPort, 10) : undefined,
          protocol: protocol || 'tcp',
        };
      }),
      labels: info.Config?.Labels || {},
    };
  }

  async logs(name: string, tail = 200, timestamps = true): Promise<string> {
    const info = await this.inspect(name);
    const container = this.docker.getContainer(info.Id);
    const safeTail = Math.min(Math.max(tail, 1), 5000);
    const raw = (await container.logs({
      stdout: true,
      stderr: true,
      tail: safeTail,
      timestamps,
      follow: false,
    })) as unknown as Buffer;
    const text = await this.demuxLogs(Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw)), Boolean(info.Config?.Tty));
    // Keep log responses bounded so a chatty container cannot exhaust the API.
    return text.length > 2_000_000 ? text.slice(-2_000_000) : text;
  }

  private demuxLogs(buffer: Buffer, isTty: boolean): Promise<string> {
    if (isTty) return Promise.resolve(buffer.toString('utf8'));
    return new Promise((resolve) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      stdout.on('data', (chunk: Buffer) => out.push(chunk));
      stderr.on('data', (chunk: Buffer) => err.push(chunk));
      let pending = 2;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(fallbackTimer);
        resolve(Buffer.concat([...out, ...err]).toString('utf8'));
      };
      const done = () => {
        pending -= 1;
        if (pending === 0) finish();
      };
      stdout.on('end', done);
      stderr.on('end', done);
      this.docker.modem.demuxStream(Readable.from(buffer), stdout, stderr);
      // Fallback in case demux emits no end events on empty streams.
      const fallbackTimer = setTimeout(finish, 250);
    });
  }

  async stats(name: string) {
    const info = await this.inspect(name);
    if (!info.State?.Running) {
      return { cpu_percent: 0, memory_usage_mb: 0, memory_limit_mb: 0, memory_percent: 0, network_rx_bytes: 0, network_tx_bytes: 0, pids: 0 };
    }
    const container = this.docker.getContainer(info.Id);
    const s = (await container.stats({ stream: false })) as unknown as DockerStats;
    const cpuDelta = (s.cpu_stats?.cpu_usage?.total_usage || 0) - (s.precpu_stats?.cpu_usage?.total_usage || 0);
    const systemDelta = (s.cpu_stats?.system_cpu_usage || 0) - (s.precpu_stats?.system_cpu_usage || 0);
    const onlineCpus = s.cpu_stats?.online_cpus || s.cpu_stats?.cpu_usage?.percpu_usage?.length || 1;
    const cpuPercent = systemDelta > 0 && cpuDelta > 0 ? (cpuDelta / systemDelta) * onlineCpus * 100 : 0;
    const memUsage = Math.max(0, (s.memory_stats?.usage || 0) - (s.memory_stats?.stats?.cache || s.memory_stats?.stats?.inactive_file || 0));
    const memLimit = s.memory_stats?.limit || 0;
    let rx = 0;
    let tx = 0;
    for (const iface of Object.values(s.networks || {})) {
      rx += iface.rx_bytes || 0;
      tx += iface.tx_bytes || 0;
    }
    return {
      cpu_percent: Math.round(cpuPercent * 100) / 100,
      memory_usage_mb: Math.round((memUsage / 1024 / 1024) * 10) / 10,
      memory_limit_mb: Math.round((memLimit / 1024 / 1024) * 10) / 10,
      memory_percent: memLimit > 0 ? Math.round((memUsage / memLimit) * 10000) / 100 : 0,
      network_rx_bytes: rx,
      network_tx_bytes: tx,
      pids: s.pids_stats?.current || 0,
    };
  }

  async ensureNetwork(name: string, labels: Record<string, string> = {}): Promise<string> {
    if (!NAME_PATTERN.test(name)) throw new ValidationError('Invalid network name');
    const lower = name.toLowerCase();
    if (lower === 'host' || lower === 'default' || lower.startsWith('container:')) {
      throw new ValidationError('Host and container-shared network modes are not allowed');
    }
    try {
      const network = await this.docker.getNetwork(name).inspect();
      if (!network.Attachable && network.Name === name) {
        // Existing compose networks are used as-is; do not modify Docker-managed networks.
      }
      return network.Name;
    } catch (error) {
      if (dockerErrorStatus(error) !== 404) throw error;
      await this.docker.createNetwork({
        Name: name,
        Driver: 'bridge',
        CheckDuplicate: true,
        Labels: { [MANAGED_LABEL]: 'true', ...labels },
      });
      return name;
    }
  }

  async ensureVolume(name: string, labels: Record<string, string> = {}): Promise<string> {
    if (!VOLUME_PATTERN.test(name)) throw new ValidationError('Invalid volume name');
    try {
      await this.docker.getVolume(name).inspect();
      return name;
    } catch (error) {
      if (dockerErrorStatus(error) !== 404) throw error;
      await this.docker.createVolume({ Name: name, Labels: { [MANAGED_LABEL]: 'true', ...labels } });
      return name;
    }
  }

  async removeVolume(name: string, force = false): Promise<void> {
    if (!VOLUME_PATTERN.test(name) || name.length < 3) throw new ValidationError('Invalid volume name');
    try {
      await this.docker.getVolume(name).remove({ force });
    } catch (error) {
      if (dockerErrorStatus(error) !== 404) throw error;
    }
  }

  async imageExists(image: string): Promise<boolean> {
    try {
      await this.docker.getImage(image).inspect();
      return true;
    } catch (error) {
      if (dockerErrorStatus(error) === 404) return false;
      throw error;
    }
  }

  async pullImage(image: string, registry?: RunContainerSpec['registry']): Promise<string> {
    if (!IMAGE_PATTERN.test(image)) throw new ValidationError('Invalid Docker image reference');
    const stream = await this.docker.pull(image, { authconfig: authConfig(registry) });
    const logs: string[] = [];
    await new Promise<void>((resolve, reject) => {
      this.docker.modem.followProgress(
        stream,
        (err: Error | null, output: { error?: string; errorDetail?: { message?: string } }[]) => {
          const failure = output?.find((o) => o.error || o.errorDetail);
          if (err) return reject(new DockerOperationError(`Failed to pull image ${image}: ${err.message}`, logs.join('')));
          if (failure) {
            const message = failure.errorDetail?.message || failure.error || 'unknown registry error';
            return reject(new DockerOperationError(`Failed to pull image ${image}: ${message}`, logs.join('')));
          }
          resolve();
        },
        (event: { status?: string; id?: string; progress?: string }) => {
          if (logs.length < 4000) logs.push(`${event.status || ''} ${event.id || ''} ${event.progress || ''}\n`);
        },
      );
    });
    const inspected = await this.docker.getImage(image).inspect();
    return inspected.Id;
  }

  async ensureImage(image: string, registry?: RunContainerSpec['registry']): Promise<void> {
    if (!IMAGE_PATTERN.test(image)) throw new ValidationError('Invalid Docker image reference');
    if (await this.imageExists(image)) return;
    await this.pullImage(image, registry);
  }

  async runContainer(spec: RunContainerSpec): Promise<ContainerStatus> {
    if (!NAME_PATTERN.test(spec.name)) throw new ValidationError('Invalid container name');
    if (!IMAGE_PATTERN.test(spec.image)) throw new ValidationError('Invalid Docker image reference');
    const networkName = spec.network || this.config.panelNetwork;
    await this.ensureImage(spec.image, spec.registry);
    await this.ensureNetwork(networkName);

    const binds: string[] = [];
    for (const volume of spec.volumes || []) {
      if (!VOLUME_PATTERN.test(volume.name)) throw new ValidationError(`Invalid volume name: ${volume.name}`);
      if (!volume.target.startsWith('/') || volume.target.includes('..')) throw new ValidationError('Volume target must be an absolute container path');
      await this.ensureVolume(volume.name);
      binds.push(`${volume.name}:${volume.target}${volume.readOnly ? ':ro' : ''}`);
    }

    const exposedPorts: Record<string, Record<string, never>> = {};
    const portBindings: Record<string, { HostIp?: string; HostPort: string }[]> = {};
    for (const port of spec.ports || []) {
      if (!Number.isInteger(port.container) || port.container < 1 || port.container > 65535) throw new ValidationError('Invalid container port');
      const key = `${port.container}/${port.protocol || 'tcp'}`;
      exposedPorts[key] = {};
      if (port.host) {
        if (port.host < 1 || port.host > 65535) throw new ValidationError('Invalid host port');
        portBindings[key] = [{ HostIp: '0.0.0.0', HostPort: String(port.host) }];
      }
    }

    const env = Object.entries(spec.env || {}).map(([key, value]) => `${key}=${value}`);
    const labels: Record<string, string> = {
      ...(spec.labels || {}),
      [MANAGED_LABEL]: 'true',
    };
    if (spec.storageLimitMb) labels['cloud-panel.storage_limit_mb'] = String(spec.storageLimitMb);

    const memoryBytes = spec.memoryLimitMb && spec.memoryLimitMb > 0 ? Math.round(spec.memoryLimitMb * 1024 * 1024) : 0;
    const nanoCpus = spec.cpuLimit && spec.cpuLimit > 0 ? Math.round(spec.cpuLimit * 1_000_000_000) : 0;

    const hostConfig: Record<string, unknown> = {
      Binds: binds,
      NetworkMode: networkName,
      PortBindings: portBindings,
      RestartPolicy: { Name: spec.restartPolicy || 'unless-stopped' },
      LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '3' } },
      Privileged: false,
      CapDrop: ['ALL'],
      CapAdd: SAFE_CAPABILITIES,
      SecurityOpt: ['no-new-privileges:true'],
      Init: false,
      PublishAllPorts: false,
    };
    if (memoryBytes > 0) {
      hostConfig.Memory = memoryBytes;
      hostConfig.MemorySwap = memoryBytes;
    }
    if (nanoCpus > 0) hostConfig.NanoCpus = nanoCpus;
    if (spec.readOnlyRootfs) {
      hostConfig.ReadonlyRootfs = true;
      hostConfig.Tmpfs = { '/tmp': 'rw,noexec,nosuid,size=64m' };
    }

    const healthcheck = spec.healthcheck
      ? {
          Test: spec.healthcheck.test,
          Interval: (spec.healthcheck.intervalMs || 15000) * 1_000_000,
          Timeout: (spec.healthcheck.timeoutMs || 5000) * 1_000_000,
          Retries: spec.healthcheck.retries || 5,
          StartPeriod: (spec.healthcheck.startPeriodMs || 10000) * 1_000_000,
        }
      : undefined;

    const createOptions: Docker.ContainerCreateOptions = {
      name: spec.name,
      Image: spec.image,
      Env: env,
      Labels: labels,
      ExposedPorts: exposedPorts,
      Tty: Boolean(spec.tty),
      OpenStdin: Boolean(spec.openStdin || spec.tty),
      StdinOnce: false,
      AttachStdin: false,
      AttachStdout: false,
      AttachStderr: false,
      ...(spec.cmd && spec.cmd.length ? { Cmd: spec.cmd } : {}),
      ...(spec.entrypoint && spec.entrypoint.length ? { Entrypoint: spec.entrypoint } : {}),
      ...(spec.workingDir ? { WorkingDir: spec.workingDir } : {}),
      ...(spec.user ? { User: spec.user } : {}),
      ...(healthcheck ? { Healthcheck: healthcheck } : {}),
      HostConfig: hostConfig,
      NetworkingConfig: {
        EndpointsConfig: {
          [networkName]: { Aliases: spec.networkAliases || [] },
        },
      },
    };

    let container: Docker.Container;
    try {
      container = await this.docker.createContainer(createOptions);
    } catch (error) {
      const status = dockerErrorStatus(error);
      if (status === 409) throw new HttpError(409, `A container named ${spec.name} already exists`, 'conflict');
      throw new DockerOperationError(`Failed to create container ${spec.name}: ${errorMessage(error)}`, '', status);
    }

    try {
      await container.start();
    } catch (error) {
      let logs = '';
      try {
        logs = await this.logs(spec.name, 100, false);
      } catch {
        // ignore log read failure while reporting the start failure
      }
      try {
        await container.remove({ force: true });
      } catch {
        // keep original error
      }
      const message = errorMessage(error);
      if (isPortAllocationError(message)) {
        // Tag the failure so the panel can move the workload to a free public port and retry.
        throw new DockerOperationError(`Failed to start container ${spec.name}: ${message}`, logs, 409, undefined, 'port_conflict');
      }
      throw new DockerOperationError(`Failed to start container ${spec.name}: ${message}`, logs, 500);
    }

    return this.status(spec.name);
  }

  async start(name: string): Promise<ContainerStatus> {
    const info = await this.inspect(name);
    if (!info.State?.Running) {
      try {
        await this.docker.getContainer(info.Id).start();
      } catch (error) {
        const message = errorMessage(error);
        if (isPortAllocationError(message)) {
          throw new DockerOperationError(`Failed to start container ${name}: ${message}`, '', 409, undefined, 'port_conflict');
        }
        throw error;
      }
    }
    return this.status(name);
  }

  async stop(name: string, timeoutSeconds = 15): Promise<ContainerStatus> {
    const info = await this.inspect(name);
    if (info.State?.Running) {
      try {
        await this.docker.getContainer(info.Id).stop({ t: timeoutSeconds });
      } catch (error) {
        if (dockerErrorStatus(error) !== 304) throw error;
      }
    }
    return this.status(name);
  }

  async restart(name: string, timeoutSeconds = 15): Promise<ContainerStatus> {
    const info = await this.inspect(name);
    await this.docker.getContainer(info.Id).restart({ t: timeoutSeconds });
    return this.status(name);
  }

  async kill(name: string): Promise<ContainerStatus> {
    const info = await this.inspect(name);
    if (info.State?.Running) {
      try {
        await this.docker.getContainer(info.Id).kill();
      } catch (error) {
        if (dockerErrorStatus(error) !== 409) throw error;
      }
    }
    return this.status(name);
  }

  async remove(name: string, force = true, removeVolumes = false): Promise<void> {
    const info = await this.inspect(name);
    try {
      await this.docker.getContainer(info.Id).remove({ force, v: removeVolumes });
    } catch (error) {
      if (dockerErrorStatus(error) !== 404) throw error;
    }
  }

  async exec(name: string, cmd: string[], options: { env?: Record<string, string>; input?: Buffer; timeoutMs?: number } = {}) {
    const info = await this.inspect(name);
    if (!info.State?.Running) throw new HttpError(409, `Container ${name} is not running`, 'container_not_running');
    const container = this.docker.getContainer(info.Id);
    const exec = await container.exec({
      Cmd: cmd,
      AttachStdout: true,
      AttachStderr: true,
      AttachStdin: options.input !== undefined,
      Tty: false,
      Env: Object.entries(options.env || {}).map(([k, v]) => `${k}=${v}`),
    });

    const stream = (await exec.start({ hijack: true, stdin: options.input !== undefined, Tty: false })) as NodeJS.ReadWriteStream;
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const maxCaptureBytes = 10 * 1024 * 1024;
    let outBytes = 0;
    let errBytes = 0;
    const out = new PassThrough();
    const err = new PassThrough();
    out.on('data', (chunk: Buffer) => {
      if (outBytes < maxCaptureBytes) {
        stdout.push(chunk);
        outBytes += chunk.length;
      }
    });
    err.on('data', (chunk: Buffer) => {
      if (errBytes < maxCaptureBytes) {
        stderr.push(chunk);
        errBytes += chunk.length;
      }
    });
    this.docker.modem.demuxStream(stream, out, err);

    const timeout = options.timeoutMs || 10 * 60 * 1000;
    let timer: NodeJS.Timeout;
    const completion = new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => {
        try {
          (stream as unknown as { destroy?: () => void }).destroy?.();
        } catch {
          // ignore
        }
        reject(new HttpError(504, `Command timed out after ${Math.round(timeout / 1000)}s`, 'exec_timeout'));
      }, timeout);
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        // Give demux a moment to flush remaining data.
        setTimeout(resolve, 40);
      };
      stream.on('end', finish);
      stream.on('close', finish);
      stream.on('error', (e: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        reject(e);
      });
    });

    if (options.input !== undefined) {
      stream.write(options.input);
      stream.end();
    }

    await completion;

    let exitCode = -1;
    for (let i = 0; i < 30; i += 1) {
      const infoExec = await exec.inspect();
      if (!infoExec.Running) {
        exitCode = infoExec.ExitCode ?? -1;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    return {
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
      exitCode,
    };
  }

  /** Write a line to the main process stdin of a running container (game console commands). */
  async sendStdin(name: string, input: string): Promise<void> {
    if (input.length > 8192) throw new ValidationError('Console command is too long');
    const info = await this.inspect(name);
    if (!info.State?.Running) throw new HttpError(409, `Container ${name} is not running`, 'container_not_running');
    if (!info.Config?.OpenStdin) throw new HttpError(409, `Container ${name} was not started with an interactive stdin`, 'stdin_unavailable');
    const container = this.docker.getContainer(info.Id);
    const stream = (await container.attach({ stream: true, stdin: true, stdout: false, stderr: false, hijack: true })) as unknown as NodeJS.ReadWriteStream & { destroy?: () => void; end?: () => void };
    stream.on('error', () => undefined);
    stream.write(input.endsWith('\n') ? input : `${input}\n`);
    await new Promise((resolve) => setTimeout(resolve, 150));
    try {
      stream.destroy?.();
    } catch {
      // ignore
    }
  }

  async buildImage(spec: BuildSpec): Promise<BuildResult> {
    if (!IMAGE_PATTERN.test(spec.tag)) throw new ValidationError('Invalid image tag');
    const logs: string[] = [];
    const log = (line: string) => {
      if (line.trim() === '') return;
      const normalized = line.endsWith('\n') ? line : `${line}\n`;
      logs.push(normalized);
      if (logs.length > 4000) logs.splice(0, 1000);
      try {
        spec.onLog?.(normalized);
      } catch {
        // Log streaming callbacks must never interfere with the build itself.
      }
    };

    const tarStream = createReadStream(spec.tarPath);
    tarStream.on('error', () => undefined);
    const buildCpus = this.config.buildCpuLimit;
    const cpuOptions = buildCpus > 0
      ? {
          // Docker build API expects quota/period in microseconds. A quota of
          // 100000 with a 100000 period equals one full CPU; lower shares keep
          // the build at lower scheduling priority than live workloads.
          cpuperiod: 100_000,
          cpuquota: Math.max(10_000, Math.round(buildCpus * 100_000)),
          cpushares: 512,
        }
      : {};

    let stream: NodeJS.ReadableStream;
    try {
      stream = (await this.docker.buildImage(tarStream, {
        t: spec.tag,
        ...(spec.dockerfile ? { dockerfile: spec.dockerfile } : {}),
        buildargs: spec.buildArgs || {},
        labels: { ...(spec.labels || {}), [MANAGED_LABEL]: 'true' },
        nocache: Boolean(spec.noCache),
        pull: Boolean(spec.pull),
        rm: true,
        forcerm: true,
        ...cpuOptions,
      })) as NodeJS.ReadableStream;
    } catch (error) {
      tarStream.destroy();
      throw new DockerOperationError(`Docker build could not start: ${errorMessage(error)}`, '', dockerErrorStatus(error));
    }

    let failureMessage: string | null = null;
    await new Promise<void>((resolve) => {
      let settled = false;
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        failureMessage = `Build timed out after ${Math.round(this.config.buildTimeoutMs / 60000)} minutes`;
        tarStream.destroy();
        (stream as unknown as { destroy?: () => void }).destroy?.();
        resolve();
      }, this.config.buildTimeoutMs);

      this.docker.modem.followProgress(
        stream,
        (err: Error | null, output: { error?: string; errorDetail?: { message?: string }; stream?: string; status?: string; id?: string; progress?: string }[]) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          for (const event of output || []) {
            if (event.error || event.errorDetail) {
              failureMessage = event.errorDetail?.message || event.error || 'Docker build failed';
            }
          }
          if (failureMessage) log(failureMessage as string);
          if (err) failureMessage = failureMessage || err.message;
          resolve();
        },
        (event: { stream?: string; error?: string; errorDetail?: { message?: string }; status?: string; id?: string; progress?: string; aux?: { ID?: string } }) => {
          if (event.stream) log(event.stream);
          else if (event.error || event.errorDetail) {
            failureMessage = event.errorDetail?.message || event.error || 'Docker build failed';
            log(failureMessage);
          } else if (event.status) {
            log(`${event.status}${event.id ? ` ${event.id}` : ''}${event.progress ? ` ${event.progress}` : ''}`);
          }
        },
      );
    });

    if (failureMessage) {
      throw new DockerOperationError(failureMessage, logs.join(''), 422, { logs: logs.join('') });
    }

    let imageId = '';
    try {
      const inspected = await this.docker.getImage(spec.tag).inspect();
      imageId = inspected.Id;
    } catch (error) {
      throw new DockerOperationError(`Build finished but image ${spec.tag} was not found: ${errorMessage(error)}`, logs.join(''), 500);
    }
    return { imageId, tag: spec.tag, logs: logs.join('') };
  }

  async removeImage(tag: string, force = false): Promise<void> {
    if (!IMAGE_PATTERN.test(tag)) return;
    try {
      await this.docker.getImage(tag).remove({ force });
    } catch (error) {
      if (![404, 409].includes(dockerErrorStatus(error))) throw error;
    }
  }

  /**
   * Prune unused Docker images, stopped containers, and build cache to reclaim
   * VPS disk space safely (never removes named volumes or running containers).
   */
  async pruneSystem(all = false, volumes = false): Promise<{
    reclaimed_bytes: number;
    images_deleted: number;
    containers_deleted: number;
    builder_reclaimed_bytes: number;
    volumes_deleted: number;
  }> {
    let reclaimed = 0;
    let imagesDeleted = 0;
    let containersDeleted = 0;
    let builderReclaimed = 0;
    let volumesDeleted = 0;

    try {
      const cRes = (await this.docker.pruneContainers()) as { ContainersDeleted?: string[] | null; SpaceReclaimed?: number };
      containersDeleted = Array.isArray(cRes?.ContainersDeleted) ? cRes.ContainersDeleted.length : 0;
      reclaimed += Number(cRes?.SpaceReclaimed || 0);
    } catch {
      // ignore if daemon returns empty
    }

    try {
      const filters = all ? { dangling: ['false'] } : { dangling: ['true'] };
      const iRes = (await this.docker.pruneImages({ filters })) as { ImagesDeleted?: unknown[] | null; SpaceReclaimed?: number };
      imagesDeleted = Array.isArray(iRes?.ImagesDeleted) ? iRes.ImagesDeleted.length : 0;
      reclaimed += Number(iRes?.SpaceReclaimed || 0);
    } catch {
      // ignore
    }

    try {
      const bRes = await this.spawnCommand('docker', ['builder', 'prune', '-f', ...(all ? ['-a'] : [])], { timeoutMs: 120_000 });
      const match = bRes.stdout.match(/Total reclaimed space:\s*([0-9.]+)\s*(B|kB|KB|MB|GB|TB)/i);
      if (match) {
        const val = Number.parseFloat(match[1]);
        const unit = match[2].toUpperCase();
        const mult: Record<string, number> = { B: 1, KB: 1000, MB: 1e6, GB: 1e9, TB: 1e12 };
        builderReclaimed = Math.round(val * (mult[unit] || 1));
        reclaimed += builderReclaimed;
      }
    } catch {
      // docker CLI may not be installed inside minimal agent image; image/container prune still succeeded
    }

    if (volumes) {
      try {
        const vRes = (await this.docker.pruneVolumes()) as { VolumesDeleted?: string[] | null; SpaceReclaimed?: number };
        volumesDeleted = Array.isArray(vRes?.VolumesDeleted) ? vRes.VolumesDeleted.length : 0;
        reclaimed += Number(vRes?.SpaceReclaimed || 0);
      } catch {
        // ignore if volume prune is unavailable
      }
    }

    return {
      reclaimed_bytes: reclaimed,
      images_deleted: imagesDeleted,
      containers_deleted: containersDeleted,
      builder_reclaimed_bytes: builderReclaimed,
      volumes_deleted: volumesDeleted,
    };
  }

  async dockerDiskUsage(): Promise<{
    images_bytes: number;
    containers_bytes: number;
    volumes_bytes: number;
    build_cache_bytes: number;
    total_bytes: number;
  }> {
    const df = (await this.docker.df()) as {
      Images?: Array<{ Size?: number }>;
      Containers?: Array<{ SizeRw?: number }>;
      Volumes?: Array<{ UsageData?: { Size?: number } }>;
      BuildCache?: Array<{ Size?: number }>;
    };
    const sum = <T>(arr: T[] | undefined, fn: (item: T) => number) =>
      (Array.isArray(arr) ? arr : []).reduce((acc, item) => acc + Math.max(0, fn(item)), 0);
    const imagesBytes = sum(df.Images, (i) => Number(i.Size || 0));
    const containersBytes = sum(df.Containers, (c) => Number(c.SizeRw || 0));
    const volumesBytes = sum(df.Volumes, (v) => Number(v.UsageData?.Size || 0));
    const buildCacheBytes = sum(df.BuildCache, (b) => Number(b.Size || 0));
    return {
      images_bytes: imagesBytes,
      containers_bytes: containersBytes,
      volumes_bytes: volumesBytes,
      build_cache_bytes: buildCacheBytes,
      total_bytes: imagesBytes + containersBytes + volumesBytes + buildCacheBytes,
    };
  }

  /**
   * Run Docker Compose against a source directory. This is used only by the
   * compose deployment path. The compose binary is spawned directly (never a shell).
   */
  /**
   * Read Traefik's ACME storage and return public certificate metadata only.
   * Private keys never leave the Traefik container through this endpoint.
   */
  async traefikCertificates(): Promise<{ certificates: Array<Record<string, unknown>>; warning?: string }> {
    let info: Docker.ContainerInspectInfo;
    try {
      info = await this.docker.getContainer(this.config.traefikContainer).inspect();
    } catch (error) {
      if (dockerErrorStatus(error) === 404) return { certificates: [], warning: `Traefik container ${this.config.traefikContainer} was not found` };
      throw error;
    }
    if (!info.State?.Running) return { certificates: [], warning: 'Traefik container is not running' };

    let archive: NodeJS.ReadableStream;
    try {
      archive = await this.docker.getContainer(info.Id).getArchive({ path: '/letsencrypt/acme.json' });
    } catch (error) {
      return { certificates: [], warning: `Unable to read issuer storage: ${errorMessage(error)}` };
    }

    const content = await new Promise<Buffer>((resolve, reject) => {
      const extract = tar.extract();
      let found = false;
      const chunks: Buffer[] = [];
      extract.on('entry', (header, stream, next) => {
        if (header.type === 'file' && !found) {
          found = true;
          stream.on('data', (c: unknown) => chunks.push(Buffer.from(c as Uint8Array)));
          stream.on('end', () => {
            next();
            resolve(Buffer.concat(chunks));
          });
        } else {
          stream.resume();
          next();
        }
      });
      extract.on('finish', () => {
        if (!found) resolve(Buffer.alloc(0));
      });
      extract.on('error', reject);
      archive.on('error', reject);
      archive.pipe(extract);
    });

    if (content.length === 0) return { certificates: [] };
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(content.toString('utf8')) as Record<string, unknown>;
    } catch {
      return { certificates: [], warning: 'Traefik ACME storage is not valid JSON yet' };
    }

    const certificates: Array<Record<string, unknown>> = [];
    let parseErrors = 0;
    for (const [resolver, value] of Object.entries(parsed || {})) {
      const certs = (value as { Certificates?: Array<{ domain?: { main?: string; sans?: string[] }; certificate?: string }> })?.Certificates || [];
      for (const cert of certs) {
        if (!cert.certificate) continue;
        try {
          const x509 = parseAcmeCertificate(cert.certificate);
          const san = String(x509.subjectAltName || '')
            .split(',')
            .map((s) => s.trim().replace(/^DNS:/, ''))
            .filter(Boolean);
          certificates.push({
            resolver,
            main: cert.domain?.main || san[0] || '',
            domains: Array.from(new Set([...(cert.domain?.sans || []), ...san, cert.domain?.main].filter(Boolean) as string[])),
            subject: x509.subject,
            issuer: x509.issuer,
            valid_from: new Date(x509.validFrom).toISOString(),
            valid_to: new Date(x509.validTo).toISOString(),
            serial_number: x509.serialNumber,
          });
        } catch (error) {
          parseErrors++;
          certificates.push({ resolver, main: cert.domain?.main || '', domains: cert.domain?.sans || [], error: errorMessage(error) });
        }
      }
    }
    if (parseErrors > 0) {
      return { certificates, warning: `Failed to parse ${parseErrors} certificate(s) from Traefik ACME storage` };
    }
    return { certificates };
  }

  /**
   * Write or remove a Traefik dynamic YAML config and optional custom TLS
   * certificate/key pair inside the shared Traefik file-provider directory.
   * Traefik watches this directory and hot-reloads without downtime.
   */
  async syncTraefikDynamicConfig(spec: {
    key: string;
    yaml?: string | null;
    certPem?: string | null;
    keyPem?: string | null;
  }): Promise<{ key: string; configPath: string | null; certPath: string | null; keyPath: string | null; removed: boolean }> {
    const key = spec.key.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/.test(key) || key.includes('..') || key === 'panel-tls') {
      throw new ValidationError('Invalid Traefik dynamic config key');
    }

    const dynamicDir = path.resolve(this.config.traefikDynamicDir);
    const certsDir = path.join(dynamicDir, 'certs');
    await fs.mkdir(dynamicDir, { recursive: true });
    await fs.mkdir(certsDir, { recursive: true, mode: 0o700 });

    const yamlPath = path.join(dynamicDir, `${key}.yml`);
    const certPath = path.join(certsDir, `${key}.crt`);
    const keyPath = path.join(certsDir, `${key}.key`);

    const writeAtomic = async (target: string, contents: string, mode: number) => {
      const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
      await fs.writeFile(tmp, contents, { encoding: 'utf8', mode });
      await fs.chmod(tmp, mode).catch(() => undefined);
      await fs.rename(tmp, target);
    };

    const hasCert = Boolean(spec.certPem && spec.certPem.trim() && spec.keyPem && spec.keyPem.trim());
    if (hasCert) {
      await writeAtomic(certPath, `${spec.certPem!.trim()}\n`, 0o644);
      await writeAtomic(keyPath, `${spec.keyPem!.trim()}\n`, 0o600);
    } else {
      await fs.rm(certPath, { force: true });
      await fs.rm(keyPath, { force: true });
    }

    const hasYaml = Boolean(spec.yaml && spec.yaml.trim());
    if (hasYaml) {
      await writeAtomic(yamlPath, `${spec.yaml!.trim()}\n`, 0o644);
    } else {
      await fs.rm(yamlPath, { force: true });
    }

    return {
      key,
      configPath: hasYaml ? yamlPath : null,
      certPath: hasCert ? certPath : null,
      keyPath: hasCert ? keyPath : null,
      removed: !hasYaml && !hasCert,
    };
  }

  async removeTraefikDynamicConfig(key: string): Promise<{ key: string; removed: boolean }> {
    const result = await this.syncTraefikDynamicConfig({ key, yaml: null, certPem: null, keyPem: null });
    return { key: result.key, removed: result.removed };
  }

  /**
   * Build a minimal allowlisted environment for child `docker compose` invocations
   * so agent secrets (such as AGENT_TOKEN) are never exposed to Compose variable
   * interpolation and user project variables cannot hijack PATH/DOCKER_HOST/LD_PRELOAD.
   */
  private safeDockerCliEnv(): NodeJS.ProcessEnv {
    const allowed = [
      'PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CERT_PATH', 'DOCKER_TLS_VERIFY',
      'USERPROFILE', 'SYSTEMROOT', 'COMSPEC', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA',
    ];
    const clean: NodeJS.ProcessEnv = {};
    for (const key of allowed) {
      if (process.env[key] !== undefined) clean[key] = process.env[key];
    }
    return clean;
  }

  private assertSafeComposeYaml(content: string): void {
    const blocked: Array<[RegExp, string]> = [
      [/^\s*privileged\s*:\s*true\b/im, 'privileged containers are not allowed in Compose deployments'],
      [/^\s*network_mode\s*:\s*["']?(host|container:)/im, 'host/container network_mode is not allowed in Compose deployments'],
      [/^\s*pid\s*:\s*["']?host["']?\s*$/im, 'host PID namespace is not allowed in Compose deployments'],
      [/^\s*ipc\s*:\s*["']?host["']?\s*$/im, 'host IPC namespace is not allowed in Compose deployments'],
      [/^\s*cap_add\s*:/im, 'custom Linux capabilities (cap_add) are not allowed in Compose deployments'],
      [/^\s*-\s*["']?(\/|~\/|\.\.\/|[A-Za-z]:\\)[^:\n]+:/m, 'host filesystem bind mounts are not allowed in Compose deployments'],
    ];
    for (const [pattern, message] of blocked) {
      if (pattern.test(content)) throw new ValidationError(message);
    }
  }

  async composeUp(projectName: string, filesDir: string, composeFile: string, overrideContent: string, env: Record<string, string>): Promise<{ containers: ContainerStatus[]; logs: string }> {
    if (!/^[a-z0-9][a-z0-9_-]{1,40}$/.test(projectName)) throw new ValidationError('Invalid compose project name');
    const resolvedDir = await fs.realpath(filesDir);
    const resolvedCompose = await fs.realpath(path.join(resolvedDir, composeFile)).catch(() => {
      throw new ValidationError('Compose file was not found in the archive');
    });
    if (!resolvedCompose.startsWith(resolvedDir + path.sep)) {
      throw new ValidationError('Compose file path escapes project directory');
    }
    const composeRaw = await fs.readFile(resolvedCompose, 'utf8');
    this.assertSafeComposeYaml(composeRaw);

    const overridePath = path.join(resolvedDir, 'cloud-panel.override.yml');
    const envFilePath = path.join(resolvedDir, '.cloud-panel.env');
    await fs.writeFile(overridePath, overrideContent, 'utf8');
    const envLines = Object.entries(env)
      .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(k))
      .map(([k, v]) => `${k}=${String(v).replace(/[\r\n]/g, '')}`);
    await fs.writeFile(envFilePath, envLines.join('\n') + (envLines.length ? '\n' : ''), { mode: 0o600 });

    const cliEnv = this.safeDockerCliEnv();
    const args = ['compose', '-p', projectName, '-f', resolvedCompose, '-f', overridePath, '--env-file', envFilePath, 'up', '-d', '--build', '--remove-orphans'];
    const result = await this.spawnCommand('docker', args, { cwd: resolvedDir, env: cliEnv, timeoutMs: 30 * 60 * 1000 });
    if (result.code !== 0) {
      throw new DockerOperationError(`Docker Compose failed: ${result.stderr || result.stdout || 'unknown error'}`, `${result.stdout}\n${result.stderr}`, 422);
    }
    const ps = await this.spawnCommand('docker', ['compose', '-p', projectName, '-f', resolvedCompose, '-f', overridePath, '--env-file', envFilePath, 'ps', '--format', 'json'], { cwd: resolvedDir, env: cliEnv });
    const statuses: ContainerStatus[] = [];
    for (const line of ps.stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed) as { Name?: string };
        if (parsed.Name) {
          try {
            statuses.push(await this.status(parsed.Name));
          } catch {
            // container may have exited/been renamed
          }
        }
      } catch {
        // ignore non-JSON lines
      }
    }
    return { containers: statuses, logs: `${result.stdout}\n${result.stderr}`.trim() };
  }

  async composeDown(projectName: string, filesDir: string, composeFile: string): Promise<void> {
    if (!/^[a-z0-9][a-z0-9_-]{1,40}$/.test(projectName)) throw new ValidationError('Invalid compose project name');
    if (!/^[a-zA-Z0-9_./-]{1,200}$/.test(composeFile) || composeFile.includes('..') || path.isAbsolute(composeFile)) {
      throw new ValidationError('Invalid compose file path');
    }
    const resolvedDir = await fs.realpath(filesDir);
    const resolvedCompose = await fs.realpath(path.join(resolvedDir, composeFile));
    if (!resolvedCompose.startsWith(resolvedDir + path.sep)) {
      throw new ValidationError('Compose file path escapes project directory');
    }
    const result = await this.spawnCommand('docker', ['compose', '-p', projectName, '-f', resolvedCompose, 'down', '--remove-orphans'], { cwd: resolvedDir, env: this.safeDockerCliEnv(), timeoutMs: 120_000 });
    if (result.code !== 0) throw new DockerOperationError(`Docker Compose down failed: ${result.stderr || result.stdout}`, result.stderr);
  }

  async spawnCommand(command: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<{ stdout: string; stderr: string; code: number }> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: options.cwd || os.tmpdir(),
        env: options.env || process.env,
        windowsHide: true,
      });
      let stdout = '';
      let stderr = '';
      const limit = 1_000_000;
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
      }, options.timeoutMs || 60_000);
      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < limit) stdout += chunk.toString('utf8');
      });
      child.stderr.on('data', (chunk: Buffer) => {
        if (stderr.length < limit) stderr += chunk.toString('utf8');
      });
      child.on('error', (error) => {
        clearTimeout(timer);
        reject(new DockerOperationError(`Failed to execute ${command}: ${error.message}`));
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        resolve({ stdout, stderr, code: code ?? -1 });
      });
    });
  }
}

type DockerStats = {
  cpu_stats?: {
    cpu_usage?: { total_usage?: number; percpu_usage?: number[] };
    system_cpu_usage?: number;
    online_cpus?: number;
  };
  precpu_stats?: {
    cpu_usage?: { total_usage?: number };
    system_cpu_usage?: number;
  };
  memory_stats?: { usage?: number; limit?: number; stats?: { cache?: number; inactive_file?: number } };
  networks?: Record<string, { rx_bytes?: number; tx_bytes?: number }>;
  pids_stats?: { current?: number };
};

const PEM_CERT_BLOCK_RE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/;

/**
 * Parse a certificate entry from Traefik's acme.json.
 * Traefik stores `certificate` as base64-encoded PEM (often a full chain of
 * leaf + intermediate certificates), though raw PEM or base64 DER are also
 * handled as fallbacks.
 */
export function parseAcmeCertificate(raw: string): X509Certificate {
  const trimmed = raw.trim();
  const directPem = trimmed.match(PEM_CERT_BLOCK_RE);
  if (directPem) {
    return new X509Certificate(directPem[0]);
  }
  const decoded = Buffer.from(trimmed.replace(/\s+/g, ''), 'base64');
  const decodedText = decoded.toString('utf8');
  const decodedPem = decodedText.match(PEM_CERT_BLOCK_RE);
  if (decodedPem) {
    return new X509Certificate(decodedPem[0]);
  }
  return new X509Certificate(decoded);
}
