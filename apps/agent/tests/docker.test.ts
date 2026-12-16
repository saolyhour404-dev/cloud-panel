import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { DockerService } from '../src/docker.js';

describe('DockerService.buildImage', () => {
  it('caps Docker build CPU so deployments cannot saturate every host core', async () => {
    const tarPath = path.join(os.tmpdir(), `cp-agent-build-${Date.now()}.tar`);
    fs.writeFileSync(tarPath, 'fake-context');
    let captured: Record<string, unknown> | null = null;
    const docker = {
      buildImage: async (_stream: unknown, options: Record<string, unknown>) => {
        captured = options;
        return Readable.from([JSON.stringify({ stream: 'Step 1/1 : FROM alpine\n' }) + '\n']);
      },
      modem: {
        followProgress: (stream: Readable, onFinished: (err: Error | null, output: unknown[]) => void) => {
          stream.resume();
          stream.on('end', () => onFinished(null, []));
        },
      },
      getImage: () => ({ inspect: async () => ({ Id: 'sha256:test' }) }),
    };
    const config = loadConfig({ token: 'x'.repeat(32), helperImage: 'alpine:3.20', buildCpuLimit: 1 });
    const service = new DockerService(config);
    (service as unknown as { docker: unknown }).docker = docker;

    try {
      const result = await service.buildImage({ tag: 'cp/test:1', tarPath });
      expect(result.imageId).toBe('sha256:test');
      expect(captured).not.toBeNull();
      expect(captured?.cpuperiod).toBe(100_000);
      expect(captured?.cpuquota).toBe(100_000);
      expect(captured?.cpushares).toBe(512);
    } finally {
      fs.unlinkSync(tarPath);
    }
  });

  it('defaults the build CPU limit within a balanced multi-core range', () => {
    const config = loadConfig({ token: 'x'.repeat(32) });
    expect(config.buildCpuLimit).toBeGreaterThanOrEqual(1);
    expect(config.buildCpuLimit).toBeLessThanOrEqual(4);
  });
});

describe('DockerService.runContainer', () => {
  it('tags port binding failures as port_conflict so the panel can reassign the public port', async () => {
    const createError = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
    const docker = {
      getImage: () => ({ inspect: async () => ({ Id: 'sha256:image' }) }),
      getNetwork: () => ({ inspect: async () => ({ Name: 'cloud-panel', Attachable: false }) }),
      getVolume: () => ({ inspect: async () => ({ Name: 'vol' }) }),
      createContainer: async () => ({
        start: async () => {
          throw createError(500, 'driver failed programming external connectivity: Bind for 0.0.0.0:25565 failed: port is already allocated');
        },
        remove: async () => undefined,
      }),
      getContainer: () => ({
        inspect: async () => {
          throw createError(404, 'No such container');
        },
      }),
    };
    const service = new DockerService(loadConfig({ token: 'x'.repeat(32) }));
    (service as unknown as { docker: unknown }).docker = docker;

    await expect(
      service.runContainer({
        name: 'cp-game-test',
        image: 'itzg/minecraft-server:java25',
        ports: [{ container: 25565, host: 25565, protocol: 'tcp' }],
      }),
    ).rejects.toMatchObject({
      status: 409,
      code: 'port_conflict',
      message: expect.stringContaining('port is already allocated'),
    });
  });
});

describe('DockerService.syncTraefikDynamicConfig', () => {
  it('writes and removes dynamic YAML and custom TLS certificate files safely', async () => {
    const dynamicDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-traefik-dyn-'));
    const service = new DockerService(loadConfig({ token: 'x'.repeat(32), traefikDynamicDir: dynamicDir }));

    try {
      const written = await service.syncTraefikDynamicConfig({
        key: 'cp-domain-1234',
        yaml: 'http:\n  routers:\n    demo:\n      rule: Host(`example.com`)\n',
        certPem: '-----BEGIN CERTIFICATE-----\nFAKECERT\n-----END CERTIFICATE-----',
        keyPem: '-----BEGIN PRIVATE KEY-----\nFAKEKEY\n-----END PRIVATE KEY-----',
      });
      expect(written.removed).toBe(false);
      expect(written.configPath).toBe(path.join(dynamicDir, 'cp-domain-1234.yml'));
      expect(fs.readFileSync(path.join(dynamicDir, 'cp-domain-1234.yml'), 'utf8')).toContain('Host(`example.com`)');
      expect(fs.readFileSync(path.join(dynamicDir, 'certs', 'cp-domain-1234.crt'), 'utf8')).toContain('FAKECERT');
      expect(fs.readFileSync(path.join(dynamicDir, 'certs', 'cp-domain-1234.key'), 'utf8')).toContain('FAKEKEY');

      const removed = await service.removeTraefikDynamicConfig('cp-domain-1234');
      expect(removed.removed).toBe(true);
      expect(fs.existsSync(path.join(dynamicDir, 'cp-domain-1234.yml'))).toBe(false);
      expect(fs.existsSync(path.join(dynamicDir, 'certs', 'cp-domain-1234.crt'))).toBe(false);
      expect(fs.existsSync(path.join(dynamicDir, 'certs', 'cp-domain-1234.key'))).toBe(false);

      await expect(service.syncTraefikDynamicConfig({ key: 'panel-tls', yaml: 'tls: {}' })).rejects.toThrow(/Invalid Traefik dynamic config key/i);
      await expect(service.syncTraefikDynamicConfig({ key: '../escape', yaml: 'tls: {}' })).rejects.toThrow(/Invalid Traefik dynamic config key/i);
    } finally {
      fs.rmSync(dynamicDir, { recursive: true, force: true });
    }
  });
});
