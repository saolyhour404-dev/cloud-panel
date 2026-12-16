import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { signRequest } from '../src/auth.js';
import { loadConfig } from '../src/config.js';
import { createApp } from '../src/server.js';

const TOKEN = 'test-agent-token-0123456789abcdefghijklmnop';
const config = loadConfig({
  token: TOKEN,
  stateDir: './tmp-test-state',
  helperImage: 'alpine:3.20',
  hostRoot: '/',
});

function signed(method: string, path: string, body?: unknown) {
  const raw = body === undefined ? '' : JSON.stringify(body);
  const timestamp = String(Math.floor(Date.now() / 1000));
  return {
    headers: {
      'x-agent-timestamp': timestamp,
      'x-agent-signature': signRequest(TOKEN, timestamp, method, path, raw),
      'content-type': 'application/json',
    },
    raw,
  };
}

describe('agent http api', () => {
  const dockerStub = {
    ping: async () => ({ version: '29.0.0', apiVersion: '1.47', os: 'linux', cpus: 4, memoryTotalMb: 8192 }),
    listContainers: async () => [{ id: 'abc', name: 'demo', image: 'nginx', state: 'running' }],
    traefikCertificates: async () => ({ certificates: [] }),
  } as never;
  const app = createApp({ config, dockerService: dockerStub }).app;

  it('exposes an unauthenticated liveness probe only', async () => {
    const res = await request(app).get('/livez');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ok');
  });

  it('rejects unsigned and incorrectly signed API requests', async () => {
    expect((await request(app).get('/v1/containers')).status).toBe(401);
    expect((await request(app).get('/metrics')).status).toBe(401);
    const res = await request(app).get('/v1/containers').set('x-agent-timestamp', '1').set('x-agent-signature', 'a'.repeat(64));
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('invalid_agent_signature');
  });

  it('accepts a correctly signed health request', async () => {
    const { headers } = signed('GET', '/health');
    const res = await request(app).get('/health').set(headers);
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('ok');
    expect(res.body.data.docker_connected).toBe(true);
  });

  it('validates signed container specs and returns descriptive 422 errors', async () => {
    const path = '/v1/containers/run';
    const { headers, raw } = signed('POST', path, { name: '-invalid name', image: 'nginx:alpine' });
    const res = await request(app).post(path).set(headers).send(raw);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('validation_error');
    expect(res.body.errors[0].path).toBe('name');
  });

  it('does not allow unsigned archive uploads', async () => {
    const res = await request(app).post('/v1/builds?tag=evil').set('content-type', 'application/octet-stream').send(Buffer.from('not signed'));
    expect(res.status).toBe(401);
  });

  it('does not leave upload temp files behind when an upload is rejected or badly signed', async () => {
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-agent-'));
    const isolatedApp = createApp({ config: { ...config, stateDir }, dockerService: dockerStub }).app;
    try {
      const unsigned = await request(isolatedApp)
        .post('/v1/builds?tag=cp%2Fevil%3Alatest')
        .set('content-type', 'application/octet-stream')
        .send(Buffer.from('not signed'));
      expect(unsigned.status).toBe(401);

      const timestamp = String(Math.floor(Date.now() / 1000));
      const badSignature = await request(isolatedApp)
        .post('/v1/builds?tag=cp%2Fevil%3Alatest')
        .set('x-agent-timestamp', timestamp)
        .set('x-agent-signature', 'a'.repeat(64))
        .set('content-type', 'application/octet-stream')
        .send(Buffer.from('invalid signature body'));
      expect(badSignature.status).toBe(401);

      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(fs.readdirSync(path.join(stateDir, 'tmp'))).toEqual([]);
    } finally {
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('validates signed firewall allow/revoke requests and delegates them to the firewall service', async () => {
    const calls: unknown[] = [];
    const firewallStub = {
      allow: async (ports: unknown) => {
        calls.push(['allow', ports]);
        return { managed: true, backend: 'ufw', action: 'allow', ports: ['25565/tcp'] };
      },
      revoke: async (ports: unknown) => {
        calls.push(['revoke', ports]);
        return { managed: true, backend: 'ufw', action: 'revoke', ports: ['25565/tcp'] };
      },
    } as never;
    const firewallApp = createApp({ config, dockerService: dockerStub, firewallService: firewallStub }).app;

    const allowPath = '/v1/firewall/allow';
    const allow = signed('POST', allowPath, { ports: [{ port: 25565, protocol: 'tcp' }] });
    const allowRes = await request(firewallApp).post(allowPath).set(allow.headers).send(allow.raw);
    expect(allowRes.status).toBe(200);
    expect(allowRes.body.data).toMatchObject({ managed: true, backend: 'ufw' });

    const revokePath = '/v1/firewall/revoke';
    const revoke = signed('POST', revokePath, { ports: [{ port: 25565, protocol: 'tcp' }] });
    const revokeRes = await request(firewallApp).post(revokePath).set(revoke.headers).send(revoke.raw);
    expect(revokeRes.status).toBe(200);
    expect(calls).toEqual([
      ['allow', [{ port: 25565, protocol: 'tcp' }]],
      ['revoke', [{ port: 25565, protocol: 'tcp' }]],
    ]);

    const unsigned = await request(firewallApp).post(allowPath).send({ ports: [{ port: 25565, protocol: 'tcp' }] });
    expect(unsigned.status).toBe(401);

    const invalid = signed('POST', allowPath, { ports: [{ port: 70000, protocol: 'tcp' }] });
    const invalidRes = await request(firewallApp).post(allowPath).set(invalid.headers).send(invalid.raw);
    expect(invalidRes.status).toBe(422);
  });

  it('streams build logs as NDJSON when stream=1 is requested', async () => {
    const buildStub = {
      buildImage: async (spec: { onLog?: (line: string) => void }) => {
        spec.onLog?.('Step 1/2 : FROM node:24-alpine\n');
        spec.onLog?.(' ---> using cache\n');
        return { imageId: 'sha256:streamed', tag: 'cp/app:stream', logs: 'Step 1/2 : FROM node:24-alpine\n ---> using cache\n' };
      },
    } as never;
    const streamApp = createApp({ config, dockerService: buildStub }).app;
    const raw = 'fake-tar-body';
    const path = '/v1/builds?tag=cp%2Fapp%3Astream&stream=1';
    const timestamp = String(Math.floor(Date.now() / 1000));
    const res = await request(streamApp)
      .post(path)
      .set('x-agent-timestamp', timestamp)
      .set('x-agent-signature', signRequest(TOKEN, timestamp, 'POST', path, raw))
      .set('content-type', 'application/octet-stream')
      .send(raw);
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('application/x-ndjson');
    const lines = res.text.trim().split('\n').map((line) => JSON.parse(line) as { type: string; line?: string; data?: { imageId?: string } });
    const logLines = lines.filter((l) => l.type === 'log').map((l) => l.line).join('');
    expect(logLines).toContain('Step 1/2');
    expect(lines.find((l) => l.type === 'result')?.data?.imageId).toBe('sha256:streamed');
  });

  it('verifies HMAC signatures on raw backup import streams after upload hashing', async () => {
    const imported: Array<{ volume: string; filename: string }> = [];
    const backupStub = {
      importVolume: async (volume: string, _uploadPath: string, filename: string) => {
        imported.push({ volume, filename });
        return { bytes: 18 };
      },
    } as never;
    const backupApp = createApp({ config, backupService: backupStub }).app;
    const raw = 'signed-backup-body';
    const path = '/v1/volumes/cp-proj-demo/backup/import?filename=backup.tar.gz';
    const timestamp = String(Math.floor(Date.now() / 1000));
    const res = await request(backupApp)
      .post(path)
      .set('x-agent-timestamp', timestamp)
      .set('x-agent-signature', signRequest(TOKEN, timestamp, 'POST', path, raw))
      .set('content-type', 'application/octet-stream')
      .send(raw);
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ restored: true, bytes: 18 });
    expect(imported).toEqual([{ volume: 'cp-proj-demo', filename: 'backup.tar.gz' }]);
  });

  it('rejects host network mode in /v1/containers/run and invalid compose/down inputs', async () => {
    const hostNet = signed('POST', '/v1/containers/run', {
      name: 'cp-evil-host',
      image: 'nginx:alpine',
      network: 'host',
    });
    const hostRes = await request(app).post('/v1/containers/run').set(hostNet.headers).send(hostNet.raw);
    expect(hostRes.status).toBe(422);

    const badCompose = signed('POST', '/v1/compose/down', {
      project: '--help',
      directory: '/tmp/compose/foo',
      composeFile: '../evil.yml',
    });
    const composeRes = await request(app).post('/v1/compose/down').set(badCompose.headers).send(badCompose.raw);
    expect(composeRes.status).toBe(422);
  });

  it('requires signature and delegates Traefik dynamic sync/delete requests', async () => {
    const calls: unknown[] = [];
    const dynDocker = {
      syncTraefikDynamicConfig: async (spec: unknown) => {
        calls.push(['sync', spec]);
        return { key: 'cp-domain-1', configPath: '/etc/traefik/dynamic/cp-domain-1.yml', certPath: null, keyPath: null, removed: false };
      },
      removeTraefikDynamicConfig: async (key: string) => {
        calls.push(['remove', key]);
        return { key, removed: true };
      },
    } as never;
    const dynApp = createApp({ config, dockerService: dynDocker }).app;

    const unsigned = await request(dynApp).put('/v1/traefik/dynamic/cp-domain-1').send({ yaml: 'http: {}' });
    expect(unsigned.status).toBe(401);

    const putReq = signed('PUT', '/v1/traefik/dynamic/cp-domain-1', { yaml: 'http: {}', cert_pem: null, key_pem: null });
    const putRes = await request(dynApp).put('/v1/traefik/dynamic/cp-domain-1').set(putReq.headers).send(putReq.raw);
    expect(putRes.status).toBe(200);
    expect(putRes.body.data.key).toBe('cp-domain-1');

    const delReq = signed('DELETE', '/v1/traefik/dynamic/cp-domain-1');
    const delRes = await request(dynApp).delete('/v1/traefik/dynamic/cp-domain-1').set(delReq.headers);
    expect(delRes.status).toBe(200);
    expect(delRes.body.data.removed).toBe(true);
    expect(calls).toHaveLength(2);
  });
});
