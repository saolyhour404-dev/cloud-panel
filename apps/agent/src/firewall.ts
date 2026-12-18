import crypto from 'node:crypto';
import net from 'node:net';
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
  backend: FirewallBackend;
  active: boolean;
  rules: FirewallRule[];
  raw: string;
  message?: string;
};
export type FirewallRuleInput = {
  action: 'allow' | 'deny';
  port: number;
  protocol?: FirewallProtocol;
  from?: string | null;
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

const F2B_LOCATE = `
F2B=""
for bin in /usr/bin/fail2ban-client /usr/sbin/fail2ban-client /usr/local/bin/fail2ban-client; do
  if [ -x "/host$bin" ]; then F2B="$bin"; break; fi
done
`;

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

const FIREWALL_STATUS_SCRIPT = `
set -u
if [ -x /host/usr/sbin/ufw ] && chroot /host /usr/sbin/ufw status 2>/dev/null | grep -q "Status: active"; then
  echo "BACKEND=ufw"
  chroot /host /usr/sbin/ufw status numbered 2>&1
  exit 0
fi
if [ -x /host/usr/bin/firewall-cmd ] && chroot /host /usr/bin/firewall-cmd --state 2>/dev/null | grep -q running; then
  echo "BACKEND=firewalld"
  chroot /host /usr/bin/firewall-cmd --list-all 2>&1
  exit 0
fi
echo "BACKEND=none"
exit 0
`;

/**
 * Arguments: <allow|deny|delete> <port> <proto> <from-or-dash> <rule-number-or-dash>
 * All arguments are validated in TypeScript before they reach the shell.
 */
const FIREWALL_RULE_SCRIPT = `
set -u
ACTION="$1"
PORT="$2"
PROTO="$3"
FROM="$4"
RULE_NO="$5"
if [ -x /host/usr/sbin/ufw ] && chroot /host /usr/sbin/ufw status 2>/dev/null | grep -q "Status: active"; then
  echo "BACKEND=ufw"
  if [ "$ACTION" = "delete" ]; then
    if ! chroot /host /usr/sbin/ufw --force delete "$RULE_NO" 2>&1; then
      echo "FAILED=delete"
      exit 1
    fi
    exit 0
  fi
  if [ "$FROM" = "-" ]; then
    if chroot /host /usr/sbin/ufw "$ACTION" "$PORT/$PROTO" >/dev/null 2>&1; then
      exit 0
    fi
  else
    if chroot /host /usr/sbin/ufw "$ACTION" from "$FROM" to any port "$PORT" proto "$PROTO" >/dev/null 2>&1; then
      exit 0
    fi
  fi
  echo "FAILED=$PORT/$PROTO"
  exit 1
fi
if [ -x /host/usr/bin/firewall-cmd ] && chroot /host /usr/bin/firewall-cmd --state 2>/dev/null | grep -q running; then
  echo "BACKEND=firewalld"
  if [ "$ACTION" = "delete" ]; then
    chroot /host /usr/bin/firewall-cmd --remove-port="$PORT/$PROTO" >/dev/null 2>&1 || true
    chroot /host /usr/bin/firewall-cmd --permanent --remove-port="$PORT/$PROTO" >/dev/null 2>&1 || true
    exit 0
  fi
  VERB="accept"
  [ "$ACTION" = "deny" ] && VERB="reject"
  FAMILY="ipv4"
  case "$FROM" in *:*) FAMILY="ipv6" ;; esac
  if [ "$FROM" = "-" ]; then
    if [ "$ACTION" = "allow" ]; then
      if ! chroot /host /usr/bin/firewall-cmd --add-port="$PORT/$PROTO" >/dev/null 2>&1; then
        echo "FAILED=$PORT/$PROTO"
        exit 1
      fi
      chroot /host /usr/bin/firewall-cmd --permanent --add-port="$PORT/$PROTO" >/dev/null 2>&1 || true
      exit 0
    fi
    RULE="rule family=\\"$FAMILY\\" port port=\\"$PORT\\" protocol=\\"$PROTO\\" reject"
  else
    RULE="rule family=\\"$FAMILY\\" source address=\\"$FROM\\" port port=\\"$PORT\\" protocol=\\"$PROTO\\" $VERB"
  fi
  if ! chroot /host /usr/bin/firewall-cmd --add-rich-rule="$RULE" >/dev/null 2>&1; then
    echo "FAILED=$PORT/$PROTO"
    exit 1
  fi
  chroot /host /usr/bin/firewall-cmd --permanent --add-rich-rule="$RULE" >/dev/null 2>&1 || true
  exit 0
fi
echo "BACKEND=none"
exit 0
`;

const FAIL2BAN_STATUS_SCRIPT = `
set -u
${F2B_LOCATE}
if [ -z "$F2B" ]; then
  echo "INSTALLED=0"
  echo "RUNNING=0"
  exit 0
fi
echo "INSTALLED=1"
if ! chroot /host "$F2B" ping >/dev/null 2>&1; then
  echo "RUNNING=0"
  exit 0
fi
echo "RUNNING=1"
jails=$(chroot /host "$F2B" status 2>/dev/null | sed -n 's/.*Jail list:[[:space:]]*//p' | tr ',' ' ')
for jail in $jails; do
  [ -z "$jail" ] && continue
  echo "JAIL=$jail"
  out=$(chroot /host "$F2B" status "$jail" 2>/dev/null)
  banned=$(printf '%s\\n' "$out" | sed -n 's/.*Currently banned:[[:space:]]*//p' | head -n1 | tr -d '\\r')
  total=$(printf '%s\\n' "$out" | sed -n 's/.*Total banned:[[:space:]]*//p' | head -n1 | tr -d '\\r')
  ips=$(printf '%s\\n' "$out" | sed -n 's/.*Banned IP list:[[:space:]]*//p' | head -n1 | tr -d '\\r')
  echo "BANNED=$banned"
  echo "TOTAL=$total"
  echo "IPS=$ips"
done
exit 0
`;

const FAIL2BAN_UNBAN_SCRIPT = `
set -u
${F2B_LOCATE}
if [ -z "$F2B" ]; then
  echo "INSTALLED=0"
  exit 1
fi
if ! chroot /host "$F2B" ping >/dev/null 2>&1; then
  echo "RUNNING=0"
  exit 1
fi
chroot /host "$F2B" set "$1" unbanip "$2" 2>&1
exit $?
`;

const FAIL2BAN_ACTION_SCRIPT = `
set -u
ACTION="$1"
${F2B_LOCATE}
if [ -z "$F2B" ] && [ ! -x /host/etc/init.d/fail2ban ]; then
  echo "INSTALLED=0"
  exit 1
fi
if [ -x /host/usr/bin/systemctl ]; then
  chroot /host /usr/bin/systemctl "$ACTION" fail2ban >/dev/null 2>&1 && echo "RESULT=ok" && exit 0
elif [ -x /host/bin/systemctl ]; then
  chroot /host /bin/systemctl "$ACTION" fail2ban >/dev/null 2>&1 && echo "RESULT=ok" && exit 0
fi
if [ -x /host/etc/init.d/fail2ban ]; then
  chroot /host /etc/init.d/fail2ban "$ACTION" >/dev/null 2>&1 && echo "RESULT=ok" && exit 0
fi
echo "RESULT=failed"
exit 1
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

  status(timeoutMs = 45_000): Promise<FirewallStatus> {
    return this.enqueue(async () => {
      if (!this.config.firewallEnabled) {
        return { managed: false, backend: 'none', active: false, rules: [], raw: '', message: 'Firewall management is disabled on this agent' };
      }
      const { output } = await this.runHelper(FIREWALL_STATUS_SCRIPT, [], timeoutMs, 'firewall');
      const backendMatch = output.match(/^BACKEND=(ufw|firewalld|none)\s*$/m);
      const backend = (backendMatch?.[1] ?? 'none') as FirewallBackend;
      if (backend === 'none') {
        return { managed: false, backend, active: false, rules: [], raw: output.trim(), message: 'No active UFW or firewalld was detected on the host' };
      }
      const raw = output
        .split(/\r?\n/)
        .filter((line) => !line.startsWith('BACKEND='))
        .join('\n')
        .trim();
      const rules = backend === 'ufw' ? this.parseUfwRules(raw) : this.parseFirewalldRules(raw);
      return { managed: true, backend, active: true, rules, raw };
    });
  }

  addRule(input: FirewallRuleInput, timeoutMs = 45_000): Promise<{ managed: boolean; backend: FirewallBackend; action: string; message?: string }> {
    return this.enqueue(async () => {
      const port = Number(input?.port);
      const protocol = input?.protocol ?? 'tcp';
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ValidationError('Invalid firewall port');
      if (protocol !== 'tcp' && protocol !== 'udp') throw new ValidationError('Invalid firewall protocol');
      const action = input.action;
      if (action !== 'allow' && action !== 'deny') throw new ValidationError('Invalid firewall rule action');
      const from = input.from ? String(input.from).trim() : '';
      if (from !== '' && !this.validSource(from)) throw new ValidationError('Invalid source address or CIDR');
      if (!this.config.firewallEnabled) {
        return { managed: false, backend: 'none', action, message: 'Firewall management is disabled on this agent' };
      }
      const { output, statusCode } = await this.runHelper(FIREWALL_RULE_SCRIPT, [action, String(port), protocol, from || '-', '-'], timeoutMs, 'firewall');
      const backend = (output.match(/^BACKEND=(ufw|firewalld|none)\s*$/m)?.[1] ?? 'none') as FirewallBackend;
      if (backend === 'none') {
        return { managed: false, backend, action, message: 'No active UFW or firewalld was detected on the host' };
      }
      if (statusCode !== 0 || /^FAILED=/m.test(output)) {
        throw new DockerOperationError(`Failed to apply firewall rule (${action} ${port}/${protocol}) via ${backend}`, output, 500);
      }
      return { managed: true, backend, action };
    });
  }

  deleteRule(ruleId: string, timeoutMs = 45_000): Promise<{ managed: boolean; backend: FirewallBackend; action: string; rule: string; message?: string }> {
    return this.enqueue(async () => {
      const rule = String(ruleId ?? '').trim();
      if (!/^\d{1,4}$/.test(rule) && !/^\d{1,5}\/(tcp|udp)$/.test(rule)) {
        throw new ValidationError('Invalid firewall rule identifier');
      }
      if (!this.config.firewallEnabled) {
        return { managed: false, backend: 'none', action: 'delete', rule, message: 'Firewall management is disabled on this agent' };
      }
      let port = '-';
      let proto = '-';
      if (rule.includes('/')) {
        [port, proto] = rule.split('/');
      }
      const { output, statusCode } = await this.runHelper(FIREWALL_RULE_SCRIPT, ['delete', port, proto, '-', rule], timeoutMs, 'firewall');
      const backend = (output.match(/^BACKEND=(ufw|firewalld|none)\s*$/m)?.[1] ?? 'none') as FirewallBackend;
      if (backend === 'none') {
        return { managed: false, backend, action: 'delete', rule, message: 'No active UFW or firewalld was detected on the host' };
      }
      if (statusCode !== 0 || /^FAILED=/m.test(output)) {
        throw new DockerOperationError(`Failed to delete firewall rule ${rule} via ${backend}`, output, 500);
      }
      return { managed: true, backend, action: 'delete', rule };
    });
  }

  fail2banStatus(timeoutMs = 45_000): Promise<Fail2banStatus> {
    return this.enqueue(async () => {
      if (!this.config.firewallEnabled) {
        return { installed: false, running: false, jails: [], message: 'Host firewall management is disabled on this agent' };
      }
      const { output } = await this.runHelper(FAIL2BAN_STATUS_SCRIPT, [], timeoutMs, 'fail2ban');
      if (/^INSTALLED=0\s*$/m.test(output)) {
        return { installed: false, running: false, jails: [], message: 'fail2ban is not installed on the host' };
      }
      const running = /^RUNNING=1\s*$/m.test(output);
      const jails: Fail2banJail[] = [];
      let current: Fail2banJail | null = null;
      for (const line of output.split(/\r?\n/)) {
        if (line.startsWith('JAIL=')) {
          current = { name: line.slice(5).trim(), currently_banned: 0, total_banned: 0, banned_ips: [] };
          jails.push(current);
        } else if (current && line.startsWith('BANNED=')) {
          current.currently_banned = Number.parseInt(line.slice(7).trim(), 10) || 0;
        } else if (current && line.startsWith('TOTAL=')) {
          current.total_banned = Number.parseInt(line.slice(6).trim(), 10) || 0;
        } else if (current && line.startsWith('IPS=')) {
          const ips = line.slice(4).trim();
          current.banned_ips = ips && ips !== '-' ? ips.split(/\s+/).filter(Boolean) : [];
        }
      }
      return { installed: true, running, jails, ...(running ? {} : { message: 'fail2ban is installed but not running' }) };
    });
  }

  fail2banUnban(jail: string, ip: string, timeoutMs = 30_000): Promise<{ unbanned: boolean; jail: string; ip: string }> {
    return this.enqueue(async () => {
      const cleanJail = String(jail ?? '').trim();
      const cleanIp = String(ip ?? '').trim();
      if (!/^[A-Za-z0-9_.-]{1,64}$/.test(cleanJail)) throw new ValidationError('Invalid fail2ban jail name');
      if (net.isIP(cleanIp) === 0) throw new ValidationError('Invalid IP address');
      const { output, statusCode } = await this.runHelper(FAIL2BAN_UNBAN_SCRIPT, [cleanJail, cleanIp], timeoutMs, 'fail2ban');
      if (statusCode !== 0) {
        throw new DockerOperationError(`fail2ban could not unban ${cleanIp} from ${cleanJail}`, output, 500);
      }
      return { unbanned: true, jail: cleanJail, ip: cleanIp };
    });
  }

  fail2banAction(action: string, timeoutMs = 45_000): Promise<{ action: string; success: boolean }> {
    return this.enqueue(async () => {
      if (!['start', 'stop', 'restart'].includes(action)) throw new ValidationError('Invalid fail2ban action');
      const { output, statusCode } = await this.runHelper(FAIL2BAN_ACTION_SCRIPT, [action], timeoutMs, 'fail2ban');
      if (/^INSTALLED=0\s*$/m.test(output)) {
        throw new DockerOperationError('fail2ban is not installed on the host', output, 422);
      }
      if (statusCode !== 0 || /^RESULT=failed\s*$/m.test(output)) {
        throw new DockerOperationError(`Could not ${action} fail2ban on the host`, output, 500);
      }
      return { action, success: true };
    });
  }

  private parseUfwRules(raw: string): FirewallRule[] {
    const rules: FirewallRule[] = [];
    for (const line of raw.split(/\r?\n/)) {
      const match = line.match(/^\[\s*(\d+)\]\s+(.+?)\s{2,}(ALLOW|DENY|REJECT|LIMIT)(?:\s+(IN|OUT))?\s+(.+?)\s*$/);
      if (!match) continue;
      rules.push({
        id: match[1],
        to: match[2].trim(),
        action: match[3],
        direction: match[4] ?? 'IN',
        from: match[5].trim(),
        raw: line.trim(),
      });
    }
    return rules;
  }

  private parseFirewalldRules(raw: string): FirewallRule[] {
    const rules: FirewallRule[] = [];
    const portsLine = raw.split(/\r?\n/).find((line) => /^\s*ports:\s*/.test(line));
    if (portsLine) {
      for (const spec of portsLine.replace(/^\s*ports:\s*/, '').trim().split(/\s+/).filter(Boolean)) {
        if (!/^\d{1,5}\/(tcp|udp)$/.test(spec)) continue;
        rules.push({ id: spec, to: spec, action: 'ALLOW', direction: 'IN', from: 'Anywhere', raw: spec });
      }
    }
    return rules;
  }

  private validSource(value: string): boolean {
    const [ip, prefix] = value.split('/');
    const version = net.isIP(ip);
    if (version === 0) return false;
    if (prefix === undefined) return true;
    if (!/^\d{1,3}$/.test(prefix)) return false;
    const max = version === 4 ? 32 : 128;
    const bits = Number.parseInt(prefix, 10);
    return bits >= 0 && bits <= max;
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

    const { output, statusCode } = await this.runHelper(HOST_FIREWALL_SCRIPT, [action, ...specs], timeoutMs, 'firewall');
    const backendMatch = output.match(/^BACKEND=(ufw|firewalld|none)\s*$/m);
    if (!backendMatch) {
      throw new DockerOperationError(`Firewall helper returned an unexpected response: ${output.trim().slice(0, 500)}`, output);
    }
    const backend = backendMatch[1] as FirewallBackend;
    const failed = Array.from(output.matchAll(/^FAILED=(\S+)\s*$/gm), (match) => match[1]);
    if (backend === 'none') {
      return { managed: false, backend, action, ports: specs, message: 'No active UFW or firewalld was detected on the host' };
    }
    if (action === 'allow' && (statusCode !== 0 || failed.length > 0)) {
      throw new DockerOperationError(`Failed to open firewall port(s) ${failed.join(', ') || specs.join(', ')} via ${backend}`, output, 500);
    }
    return { managed: true, backend, action, ports: specs, ...(failed.length ? { failed } : {}) };
  }

  private async runHelper(script: string, args: string[], timeoutMs: number, helper: string): Promise<{ statusCode: number; output: string }> {
    const image = this.config.helperImage;
    await this.dockerService.ensureImage(image);
    const name = `cp-fw-${crypto.randomUUID().slice(0, 12)}`;
    let container: Docker.Container | null = null;
    let timer: NodeJS.Timeout | undefined;
    const baseOptions = {
      name,
      Image: image,
      Entrypoint: [],
      Cmd: ['/bin/sh', '-c', script, 'cloud-panel-firewall', ...args],
      Tty: true,
      Labels: { 'cloud-panel.managed': 'true', 'cloud-panel.helper': helper },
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
        // The helper needs the host root filesystem to run the host's own ufw/firewall-cmd/fail2ban-client.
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

      return { statusCode: wait.StatusCode ?? 1, output };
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
