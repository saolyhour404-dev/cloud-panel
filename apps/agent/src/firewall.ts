import crypto from 'node:crypto';
import type Docker from 'dockerode';
import type { AgentConfig } from './config.js';
import type { DockerService } from './docker.js';
import { DockerOperationError, ValidationError } from './errors.js';

export type FirewallProtocol = 'tcp' | 'udp';
export type FirewallPort = { port: number; protocol?: FirewallProtocol };
export type FirewallBackend = 'ufw' | 'firewalld' | 'none';
export type FirewallResult = {
  managed: boolean;
  backend: FirewallBackend;
  action: 'allow' | 'revoke';
  ports: string[];
  failed?: string[];
  message?: string;
};

/**
 * Runs inside a short-lived helper container with host networking and the host
 * filesystem mounted at /host. It detects the active host firewall (UFW first,
 * then firewalld), chroots into the real root filesystem so the host's own
 * firewall tooling is used, and opens/closes the requested ports.
 *
 * Arguments: <allow|revoke> <port/proto>...
 * Ports are validated integers and protocols are tcp/udp, so specs are safe.
 */
const HOST_FIREWALL_SCRIPT = `
set -u
ACTION="$1"
shift
if [ -x /host/usr/sbin/ufw ] && chroot /host /usr/sbin/ufw status 2>/dev/null | grep -q "Status: active"; then
  echo "BACKEND=ufw"
  rc=0
  for spec in "$@"; do
    port=$(printf '%s' "$spec" | cut -d/ -f1)
    proto=$(printf '%s' "$spec" | cut -d/ -f2)
    if [ "$ACTION" = "allow" ]; then
      if ! chroot /host /usr/sbin/ufw allow "$port/$proto" >/dev/null 2>&1; then
        echo "FAILED=$spec"
        rc=1
      fi
    else
      chroot /host /usr/sbin/ufw delete allow "$port/$proto" >/dev/null 2>&1 || true
    fi
  done
  exit "$rc"
fi
if [ -x /host/usr/bin/firewall-cmd ] && chroot /host /usr/bin/firewall-cmd --state 2>/dev/null | grep -q running; then
  echo "BACKEND=firewalld"
  rc=0
  for spec in "$@"; do
    if [ "$ACTION" = "allow" ]; then
      if ! chroot /host /usr/bin/firewall-cmd --add-port="$spec" >/dev/null 2>&1; then
        echo "FAILED=$spec"
        rc=1
      fi
      chroot /host /usr/bin/firewall-cmd --permanent --add-port="$spec" >/dev/null 2>&1 || true
    else
      chroot /host /usr/bin/firewall-cmd --remove-port="$spec" >/dev/null 2>&1 || true
      chroot /host /usr/bin/firewall-cmd --permanent --remove-port="$spec" >/dev/null 2>&1 || true
    fi
  done
  exit "$rc"
fi
echo "BACKEND=none"
exit 0
`;

export class FirewallService {
  /** Serialises helper runs so concurrent requests cannot race on host firewall locks. */
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly dockerService: DockerService) {}

  private get docker(): Docker {
    return this.dockerService.docker;
  }

  private get config(): AgentConfig {
    return this.dockerService.config;
  }

  allow(ports: FirewallPort[], timeoutMs = 45_000): Promise<FirewallResult> {
    return this.enqueue(() => this.run('allow', this.normalize(ports), timeoutMs));
  }

  revoke(ports: FirewallPort[], timeoutMs = 45_000): Promise<FirewallResult> {
    return this.enqueue(() => this.run('revoke', this.normalize(ports), timeoutMs));
  }

  private normalize(ports: FirewallPort[]): string[] {
    const specs = new Set<string>();
    for (const entry of ports) {
      const port = Number(entry?.port);
      const protocol = entry?.protocol ?? 'tcp';
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ValidationError('Invalid firewall port');
      if (protocol !== 'tcp' && protocol !== 'udp') throw new ValidationError('Invalid firewall protocol');
      specs.add(`${port}/${protocol}`);
    }
    return Array.from(specs);
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async run(action: 'allow' | 'revoke', specs: string[], timeoutMs: number): Promise<FirewallResult> {
    if (specs.length === 0) {
      return { managed: false, backend: 'none', action, ports: [], message: 'No ports to update' };
    }
    if (!this.config.firewallEnabled) {
      return { managed: false, backend: 'none', action, ports: specs, message: 'Firewall management is disabled on this agent' };
    }

    const image = this.config.helperImage;
    await this.dockerService.ensureImage(image);
    const name = `cp-fw-${crypto.randomUUID().slice(0, 12)}`;
    let container: Docker.Container | null = null;
    let timer: NodeJS.Timeout | undefined;
    const baseOptions = {
      name,
      Image: image,
      Entrypoint: [],
      Cmd: ['/bin/sh', '-c', HOST_FIREWALL_SCRIPT, 'cloud-panel-firewall', action, ...specs],
      Tty: true,
      Labels: { 'cloud-panel.managed': 'true', 'cloud-panel.helper': 'firewall' },
      HostConfig: {
        NetworkMode: 'host' as const,
        AutoRemove: false,
        CapDrop: ['ALL'],
        CapAdd: ['NET_ADMIN', 'NET_RAW', 'SYS_CHROOT', 'DAC_OVERRIDE', 'CHOWN', 'FOWNER'],
        Init: false,
      },
    };
    try {
      try {
        // The helper needs the host root filesystem to run the host's own ufw/firewall-cmd.
        container = await this.docker.createContainer({ ...baseOptions, HostConfig: { ...baseOptions.HostConfig, Binds: ['/:/host:rw,rslave'] } });
      } catch (error) {
        // Hosts whose root mount is private reject mount propagation options.
        if (!/shared or slave|propagation/i.test(String((error as Error)?.message ?? error))) throw error;
        container = await this.docker.createContainer({ ...baseOptions, HostConfig: { ...baseOptions.HostConfig, Binds: ['/:/host:rw'] } });
      }
      await container.start();
      const waitPromise = container.wait() as Promise<{ StatusCode?: number }>;
      void waitPromise.catch(() => undefined);
      const wait = (await Promise.race([
        waitPromise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new DockerOperationError('Firewall helper timed out', '', 504)), timeoutMs);
        }),
      ])) as { StatusCode?: number };
      if (timer) clearTimeout(timer);

      const raw = (await container.logs({ stdout: true, stderr: true })) as unknown as Buffer;
      const output = (Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw))).toString('utf8');
      const backendMatch = output.match(/^BACKEND=(ufw|firewalld|none)\s*$/m);
      if (!backendMatch) {
        throw new DockerOperationError(`Firewall helper returned an unexpected response: ${output.trim().slice(0, 500)}`, output);
      }
      const backend = backendMatch[1] as FirewallBackend;
      const failed = Array.from(output.matchAll(/^FAILED=(\S+)\s*$/gm), (match) => match[1]);
      if (backend === 'none') {
        return { managed: false, backend, action, ports: specs, message: 'No active UFW or firewalld was detected on the host' };
      }
      if (action === 'allow' && ((wait.StatusCode ?? 1) !== 0 || failed.length > 0)) {
        throw new DockerOperationError(`Failed to open firewall port(s) ${failed.join(', ') || specs.join(', ')} via ${backend}`, output, 500);
      }
      return { managed: true, backend, action, ports: specs, ...(failed.length ? { failed } : {}) };
    } finally {
      if (timer) clearTimeout(timer);
      if (container) {
        try {
          await container.remove({ force: true });
        } catch {
          // best effort cleanup
        }
      }
    }
  }
}
