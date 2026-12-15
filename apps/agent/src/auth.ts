import crypto from 'node:crypto';

export const TIMESTAMP_HEADER = 'x-agent-timestamp';
export const SIGNATURE_HEADER = 'x-agent-signature';

/** Maximum accepted clock skew between the API and agent, in seconds. */
export const MAX_CLOCK_SKEW_SECONDS = 300;

export function bodyDigest(body: Buffer | string): string {
  return crypto.createHash('sha256').update(body).digest('hex');
}

/**
 * Canonical string signed for every API -> agent request.
 * The exact same algorithm is implemented in apps/api/app/Services/Agent/AgentSigner.php.
 */
export function canonicalRequest(timestamp: string, method: string, pathWithQuery: string, body: Buffer | string = ''): string {
  return [timestamp, method.toUpperCase(), pathWithQuery, bodyDigest(body)].join('\n');
}

export function signRequest(token: string, timestamp: string, method: string, pathWithQuery: string, body: Buffer | string = ''): string {
  const canonical = canonicalRequest(timestamp, method, pathWithQuery, body);
  return crypto.createHmac('sha256', token).update(canonical).digest('hex');
}

export type VerifyResult = { ok: true } | { ok: false; reason: string };

export function verifyDigest(
  token: string,
  headers: Record<string, string | string[] | undefined>,
  method: string,
  pathWithQuery: string,
  digestHex: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): VerifyResult {
  if (!token || token.length < 24) return { ok: false, reason: 'Agent token is not configured' };
  const rawTimestamp = headers[TIMESTAMP_HEADER];
  const rawSignature = headers[SIGNATURE_HEADER];
  const timestamp = Array.isArray(rawTimestamp) ? rawTimestamp[0] : rawTimestamp;
  const signature = Array.isArray(rawSignature) ? rawSignature[0] : rawSignature;
  if (!timestamp || !signature) return { ok: false, reason: 'Missing signature headers' };
  if (!/^\d{9,12}$/.test(timestamp)) return { ok: false, reason: 'Invalid timestamp' };
  const ts = Number.parseInt(timestamp, 10);
  if (Math.abs(nowSeconds - ts) > MAX_CLOCK_SKEW_SECONDS) return { ok: false, reason: 'Request timestamp outside allowed window' };
  if (!/^[a-f0-9]{64}$/i.test(signature)) return { ok: false, reason: 'Malformed signature' };

  const canonical = [timestamp, method.toUpperCase(), pathWithQuery, digestHex].join('\n');
  const expected = crypto.createHmac('sha256', token).update(canonical).digest('hex');
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(signature.toLowerCase(), 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, reason: 'Invalid signature' };
  }
  return { ok: true };
}

export function verifyRequest(
  token: string,
  headers: Record<string, string | string[] | undefined>,
  method: string,
  pathWithQuery: string,
  body: Buffer | string = '',
  nowSeconds = Math.floor(Date.now() / 1000),
): VerifyResult {
  return verifyDigest(token, headers, method, pathWithQuery, bodyDigest(body), nowSeconds);
}
