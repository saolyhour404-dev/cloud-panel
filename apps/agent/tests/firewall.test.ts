import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { DockerService } from '../src/docker.js';
import { FirewallService } from '../src/firewall.js';

function setup(output: string, statusCode = 0, overrides: Record<string, unknown> = {}) {
  const created: Record<string, unknown>[] = [];
  const removed: string[] = [];
  const docker = {
    getImage: () => ({ inspect: async () => ({ Id: 'sha256:helper' }) }),
    createContainer: async (options: Record<string, unknown>) => {
      created.push(options);
      return {
        start: async () => undefined,
        wait: async () => ({ StatusCode: statusCode }),
        logs: async () => Buffer.from(output, 'utf8'),
        remove: async () => {
          removed.push(String(options.name));
        },
      };
    },
  };
  const dockerService = new DockerService(loadConfig({ token: 'x'.repeat(32), helperImage: 'cloud-panel-agent:latest', ...overrides }));
  (dockerService as unknown as { docker: unknown }).docker = docker;
  return { firewall: new FirewallService(dockerService), created, removed };
}

describe('FirewallService', () => {
  it('opens deduplicated ports through UFW with a transient host-networked helper container', async () => {
    const { firewall, created, removed } = setup('BACKEND=ufw\n');

    const result = await firewall.allow([
      { port: 25565, protocol: 'tcp' },
      { port: 19132, protocol: 'udp' },
      { port: 25565, protocol: 'tcp' },
    ]);

    expect(result).toMatchObject({ managed: true, backend: 'ufw', action: 'allow', ports: ['25565/tcp', '19132/udp'] });
    expect(created).toHaveLength(1);
    const options = created[0] as { Cmd: string[]; HostConfig: Record<string, unknown>; Labels: Record<string, string> };
    expect(options.Cmd.slice(-3)).toEqual(['allow', '25565/tcp', '19132/udp']);
    expect(options.HostConfig.NetworkMode).toBe('host');
    expect(options.HostConfig.Binds).toEqual(['/:/host:rw,rslave']);
    expect(options.HostConfig.CapAdd).toEqual(expect.arrayContaining(['NET_ADMIN', 'SYS_CHROOT', 'DAC_OVERRIDE']));
    expect(options.Labels['cloud-panel.helper']).toBe('firewall');
    expect(removed).toHaveLength(1);
  });

  it('revokes ports through the host firewall and cleans up the helper', async () => {
    const { firewall, created, removed } = setup('BACKEND=ufw\n');

    const result = await firewall.revoke([{ port: 25575, protocol: 'tcp' }]);

    expect(result).toMatchObject({ managed: true, backend: 'ufw', action: 'revoke', ports: ['25575/tcp'] });
    const options = created[0] as { Cmd: string[] };
    expect(options.Cmd.slice(-2)).toEqual(['revoke', '25575/tcp']);
    expect(removed).toHaveLength(1);
  });

  it('reports unmanaged hosts when neither UFW nor firewalld is active', async () => {
    const { firewall } = setup('BACKEND=none\n');

    const result = await firewall.allow([{ port: 25565, protocol: 'tcp' }]);

    expect(result).toMatchObject({ managed: false, backend: 'none' });
  });

  it('raises a descriptive error when the firewall rejects a port and still removes the helper', async () => {
    const { firewall, removed } = setup('BACKEND=ufw\nFAILED=25565/tcp\n', 1);

    await expect(firewall.allow([{ port: 25565, protocol: 'tcp' }])).rejects.toMatchObject({
      status: 500,
      message: expect.stringContaining('25565/tcp'),
    });
    expect(removed).toHaveLength(1);
  });

  it('does not start a helper container when firewall management is disabled', async () => {
    const { firewall, created } = setup('BACKEND=ufw\n', 0, { firewallEnabled: false });

    const result = await firewall.allow([{ port: 25565, protocol: 'tcp' }]);

    expect(result.managed).toBe(false);
    expect(created).toHaveLength(0);
  });

  it('rejects invalid ports and protocols', async () => {
    const { firewall, created } = setup('BACKEND=ufw\n');

    await expect(firewall.allow([{ port: 70000 }])).rejects.toThrow('Invalid firewall port');
    await expect(firewall.allow([{ port: 25565, protocol: 'icmp' as never }])).rejects.toThrow('Invalid firewall protocol');
    expect(created).toHaveLength(0);
  });

  it('reads and parses live UFW rules from the host', async () => {
    const output = [
      'BACKEND=ufw',
      'Status: active',
      'To                         Action      From',
      '--                         ------      ----',
      '[ 1] 22/tcp                     ALLOW IN    Anywhere',
      '[ 2] 8080/tcp                   DENY IN     203.0.113.0/24',
      '[ 3] 443/tcp (v6)               ALLOW IN    Anywhere (v6)',
      '',
    ].join('\n');
    const { firewall } = setup(output);

    const status = await firewall.status();

    expect(status.managed).toBe(true);
    expect(status.backend).toBe('ufw');
    expect(status.rules).toHaveLength(3);
    expect(status.rules[0]).toMatchObject({ id: '1', to: '22/tcp', action: 'ALLOW', direction: 'IN', from: 'Anywhere' });
    expect(status.rules[1]).toMatchObject({ id: '2', to: '8080/tcp', action: 'DENY', from: '203.0.113.0/24' });
  });

  it('applies firewall rules and validates source addresses', async () => {
    const { firewall, created } = setup('BACKEND=ufw\n');
    const result = await firewall.addRule({ action: 'allow', port: 8080, protocol: 'tcp', from: '203.0.113.0/24' });
    expect(result).toMatchObject({ managed: true, backend: 'ufw', action: 'allow' });
    const options = created[0] as { Cmd: string[] };
    expect(options.Cmd.slice(-5)).toEqual(['allow', '8080', 'tcp', '203.0.113.0/24', '-']);

    await expect(firewall.addRule({ action: 'deny', port: 80, from: 'not-an-ip' })).rejects.toThrow('Invalid source address');
    await expect(firewall.deleteRule('../../etc')).rejects.toThrow('Invalid firewall rule identifier');
  });

  it('parses fail2ban jails and banned IPs from the host', async () => {
    const output = [
      'INSTALLED=1',
      'RUNNING=1',
      'JAIL=sshd',
      'BANNED=2',
      'TOTAL=7',
      'IPS=198.51.100.7 203.0.113.9',
      'JAIL=nginx-limit-req',
      'BANNED=0',
      'TOTAL=1',
      'IPS=',
      '',
    ].join('\n');
    const { firewall } = setup(output);

    const status = await firewall.fail2banStatus();

    expect(status.installed).toBe(true);
    expect(status.running).toBe(true);
    expect(status.jails).toHaveLength(2);
    expect(status.jails[0]).toMatchObject({ name: 'sshd', currently_banned: 2, total_banned: 7 });
    expect(status.jails[0].banned_ips).toEqual(['198.51.100.7', '203.0.113.9']);
    expect(status.jails[1].banned_ips).toEqual([]);

    await expect(firewall.fail2banUnban('sshd', 'not-an-ip')).rejects.toThrow('Invalid IP address');
    await expect(firewall.fail2banAction('destroy')).rejects.toThrow('Invalid fail2ban action');
  });
});
