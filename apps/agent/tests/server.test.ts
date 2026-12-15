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
});
