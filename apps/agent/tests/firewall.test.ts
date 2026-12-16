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
});
