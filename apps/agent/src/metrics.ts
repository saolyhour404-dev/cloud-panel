import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type SystemMetrics = {
  cpu_percent: number;
  memory_used_mb: number;
  memory_total_mb: number;
  disk_used_gb: number;
  disk_total_gb: number;
  network_rx_bytes: number;
  network_tx_bytes: number;
  load_average: number[];
  uptime_seconds: number;
  cpu_cores: number;
  hostname: string;
  collected_at: string;
};

type CpuSample = { idle: number; total: number };
type NetSample = { rx: number; tx: number };

async function readText(file: string): Promise<string | null> {
  try {
    return await fs.readFile(file, 'utf8');
  } catch {
    return null;
  }
}

function parseCpuStat(stat: string | null): CpuSample | null {
  if (!stat) return null;
  const line = stat.split('\n').find((l) => l.startsWith('cpu '));
  if (!line) return null;
  const parts = line.trim().split(/\s+/).slice(1).map((n) => Number.parseInt(n, 10) || 0);
  // user, nice, system, idle, iowait, irq, softirq, steal, guest, guest_nice
  const idle = (parts[3] ?? 0) + (parts[4] ?? 0);
  const total = parts.slice(0, 8).reduce((sum, n) => sum + n, 0);
  return { idle, total };
}

function parseMemInfo(text: string | null): { totalMb: number; availableMb: number } | null {
  if (!text) return null;
  const get = (key: string): number => {
    const match = text.match(new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, 'm'));
    return match ? Number.parseInt(match[1], 10) : 0;
  };
  const total = get('MemTotal');
  const available = get('MemAvailable') || get('MemFree') + get('Buffers') + get('Cached');
  if (!total) return null;
  return { totalMb: total / 1024, availableMb: available / 1024 };
}

function parseNetDev(text: string | null): NetSample | null {
  if (!text) return null;
  let rx = 0;
  let tx = 0;
  for (const line of text.split('\n').slice(2)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('lo:')) continue;
    const [name, rest] = trimmed.split(':');
    if (!name || !rest) continue;
    const fields = rest.trim().split(/\s+/);
    rx += Number.parseInt(fields[0] ?? '0', 10) || 0;
    tx += Number.parseInt(fields[8] ?? '0', 10) || 0;
  }
  return { rx, tx };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Collects real Linux host metrics. In containers the host root filesystem is
 * mounted read-only at AGENT_HOST_ROOT (/host) so /proc/stat, /proc/meminfo,
 * /proc/net/dev and statfs reflect the VPS rather than the agent container.
 */
export class MetricsCollector {
  private previousCpu: CpuSample | null = null;
  private previousAt = 0;
  private previousNet: NetSample | null = null;
  private lastCpuPercent = 0;

  constructor(private readonly hostRoot: string = '/') {}

  private hostPath(relative: string): string {
    if (this.hostRoot === '/' || this.hostRoot === '') return path.posix.join('/', relative);
    return path.join(this.hostRoot, relative);
  }

  private async readCpuSample(): Promise<CpuSample | null> {
    return parseCpuStat(await readText(this.hostPath('proc/stat')));
  }

  private async readNetSample(): Promise<NetSample | null> {
    return parseNetDev(await readText(this.hostPath('proc/net/dev')));
  }

  async collect(): Promise<SystemMetrics> {
    const now = Date.now();
    if (this.previousCpu && now - this.previousAt < 300) {
      await sleep(300 - (now - this.previousAt));
    }
    let currentCpu = await this.readCpuSample();
    if (!currentCpu) {
      // Fallback for non-Linux development environments (e.g. Windows).
      const cpus = os.cpus();
      currentCpu = {
        idle: cpus.reduce((sum, c) => sum + c.times.idle, 0),
        total: cpus.reduce((sum, c) => sum + Object.values(c.times).reduce((a, b) => a + b, 0), 0),
      };
      if (!this.previousCpu) {
        await sleep(250);
        const next = os.cpus();
        currentCpu = {
          idle: next.reduce((sum, c) => sum + c.times.idle, 0),
          total: next.reduce((sum, c) => sum + Object.values(c.times).reduce((a, b) => a + b, 0), 0),
        };
      }
    }

    if (this.previousCpu) {
      const idleDelta = currentCpu.idle - this.previousCpu.idle;
      const totalDelta = currentCpu.total - this.previousCpu.total;
      if (totalDelta > 0) {
        this.lastCpuPercent = Math.min(100, Math.max(0, (1 - idleDelta / totalDelta) * 100));
      }
    } else {
      this.lastCpuPercent = 0;
    }
    // Round to one decimal for stable charting.
    const cpuPercent = Math.round(this.lastCpuPercent * 10) / 10;
    this.previousCpu = currentCpu;
    this.previousAt = Date.now();

    const memInfo = parseMemInfo(await readText(this.hostPath('proc/meminfo')));
    const totalMemMb = memInfo?.totalMb ?? os.totalmem() / 1024 / 1024;
    const usedMemMb = memInfo ? memInfo.totalMb - memInfo.availableMb : (os.totalmem() - os.freemem()) / 1024 / 1024;

    let diskTotalGb = 0;
    let diskUsedGb = 0;
    try {
      const fsStats = await fs.statfs(this.hostRoot || '/');
      const total = Number(fsStats.blocks) * Number(fsStats.bsize);
      const free = Number(fsStats.bavail) * Number(fsStats.bsize);
      diskTotalGb = total / 1024 ** 3;
      diskUsedGb = (total - free) / 1024 ** 3;
    } catch {
      // statfs unavailable; leave zeros and let the API flag degraded metrics.
    }

    let net = await this.readNetSample();
    if (!net) {
      net = this.previousNet ?? { rx: 0, tx: 0 };
    }
    this.previousNet = net;

    let loadAverage: number[] = [0, 0, 0];
    try {
      loadAverage = os.loadavg().map((n) => Math.round(n * 100) / 100);
    } catch {
      loadAverage = [0, 0, 0];
    }

    return {
      cpu_percent: cpuPercent,
      memory_used_mb: Math.round(usedMemMb),
      memory_total_mb: Math.round(totalMemMb),
      disk_used_gb: Math.round(diskUsedGb * 100) / 100,
      disk_total_gb: Math.round(diskTotalGb * 100) / 100,
      network_rx_bytes: net.rx,
      network_tx_bytes: net.tx,
      load_average: loadAverage,
      uptime_seconds: Math.round(os.uptime()),
      cpu_cores: os.cpus().length,
      hostname: os.hostname(),
      collected_at: new Date().toISOString(),
    };
  }
}
