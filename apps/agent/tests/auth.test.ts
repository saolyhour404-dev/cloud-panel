import { describe, expect, it } from 'vitest';
import { bodyDigest, canonicalRequest, MAX_CLOCK_SKEW_SECONDS, signRequest, verifyRequest } from '../src/auth.js';
import { assertConfig, loadConfig } from '../src/config.js';

const TOKEN = 'test-agent-token-0123456789abcdefghijklmnop';

describe('agent request signing', () => {
  it('builds the canonical string shared with the Laravel AgentSigner', () => {
    const canonical = canonicalRequest('1700000000', 'post', '/v1/containers/run?x=1', '{"a":1}');
    expect(canonical).toBe(`1700000000\nPOST\n/v1/containers/run?x=1\n${bodyDigest('{"a":1}')}`);
  });

  it('accepts a valid signature produced by the API', () => {
    const body = JSON.stringify({ name: 'app', image: 'nginx:alpine' });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signRequest(TOKEN, timestamp, 'POST', '/v1/containers/run', body);
    const result = verifyRequest(TOKEN, { 'x-agent-timestamp': timestamp, 'x-agent-signature': signature }, 'POST', '/v1/containers/run', body);
    expect(result).toEqual({ ok: true });
  });

  it('rejects tampered bodies, wrong tokens, missing headers and stale timestamps', () => {
    const body = '{"port":80}';
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signRequest(TOKEN, timestamp, 'POST', '/v1/containers/run', body);
    const headers = { 'x-agent-timestamp': timestamp, 'x-agent-signature': signature };

    expect(verifyRequest(TOKEN, headers, 'POST', '/v1/containers/run', '{"port":81}').ok).toBe(false);
    expect(verifyRequest('another-token-0123456789abcdefghijkl', headers, 'POST', '/v1/containers/run', body).ok).toBe(false);
    expect(verifyRequest(TOKEN, {}, 'POST', '/v1/containers/run', body).ok).toBe(false);
    expect(verifyRequest(TOKEN, headers, 'GET', '/v1/containers/run', body).ok).toBe(false);
    const stale = String(Math.floor(Date.now() / 1000) - MAX_CLOCK_SKEW_SECONDS - 10);
    const staleSig = signRequest(TOKEN, stale, 'POST', '/v1/containers/run', body);
    expect(verifyRequest(TOKEN, { 'x-agent-timestamp': stale, 'x-agent-signature': staleSig }, 'POST', '/v1/containers/run', body).ok).toBe(false);
    expect(verifyRequest('short', headers, 'POST', '/v1/containers/run', body).ok).toBe(false);
  });
});

describe('agent configuration', () => {
  it('requires a strong token before startup', () => {
    const config = loadConfig({ token: 'too-short', hostRoot: '/', port: 9090 });
    expect(config.port).toBe(9090);
    expect(() => assertConfig(config)).toThrow(/AGENT_TOKEN/);
    expect(() => assertConfig({ ...config, token: 'a'.repeat(48) })).not.toThrow();
  });
});
