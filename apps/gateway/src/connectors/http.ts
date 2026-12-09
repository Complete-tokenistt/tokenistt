/**
 * connectors/http.ts — outbound HTTP for connectors with SSRF protection.
 *
 * Connector base URLs are user-supplied (Jira site, Salesforce instance, ...), so they
 * must be https and must not point at loopback / private / link-local / metadata hosts.
 * Tests (and local dev against fixtures) can opt out with CONNECTORS_ALLOW_PRIVATE_URLS=1.
 */
import type { LookupAddress } from 'node:dns';
import { lookup } from 'node:dns/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ConnectorError } from './types.js';

function isPrivateIp(ip: string): boolean {
  if (isIP(ip) === 6) {
    const first = Number.parseInt(ip.split(':')[0], 16);
    return !(first >= 0x2000 && first <= 0x3fff) ||
      /^2001:0?db8:/i.test(ip) || /^2002:/i.test(ip);
  }
  const [p, q, r] = ip.split('.').map(Number);
  return (
    p === 10 || p === 127 || p === 0 || p >= 224 ||
    (p === 169 && q === 254) ||
    (p === 172 && q >= 16 && q <= 31) ||
    (p === 192 && (q === 168 || (q === 0 && r <= 2))) ||
    (p === 198 && (q === 18 || q === 19 || (q === 51 && r === 100))) ||
    (p === 203 && q === 0 && r === 113) ||
    (p === 100 && q >= 64 && q <= 127)     // CGNAT
  );
}

async function resolveDestination(raw: string, signal = AbortSignal.timeout(15_000)): Promise<{ url: URL; address: LookupAddress }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConnectorError('Invalid connector URL.');
  }
  const allowPrivate = process.env.NODE_ENV !== 'production' && process.env.CONNECTORS_ALLOW_PRIVATE_URLS === '1';
  if (url.protocol !== 'https:' && (!allowPrivate || url.protocol !== 'http:')) {
    throw new ConnectorError('Connector URLs must use https.');
  }
  if (url.username || url.password) throw new ConnectorError('Credentials in URLs are not allowed.');

  const host = url.hostname.replace(/^\[|\]$/g, '');
  const family = isIP(host);
  const addrs = family ? [{ address: host, family }] : await new Promise<LookupAddress[]>((resolve, reject) => {
    const cancel = () => reject(new ConnectorError('Connector DNS resolution timed out.', 502));
    signal.addEventListener('abort', cancel, { once: true });
    lookup(host, { all: true }).then(resolve, () => resolve([]))
      .finally(() => signal.removeEventListener('abort', cancel));
  });
  if (addrs.length === 0) throw new ConnectorError(`Cannot resolve host ${host}.`);
  if (!allowPrivate && addrs.some(({ address }) => isPrivateIp(address))) {
    throw new ConnectorError(`Host ${host} resolves to a private address; refusing.`);
  }
  return { url, address: addrs.find((entry) => entry.family === 4) ?? addrs[0] };
}

export async function assertSafeUrl(raw: string): Promise<URL> {
  return (await resolveDestination(raw)).url;
}

export interface HttpOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
}

/** JSON request with timeout, SSRF check and readable errors (never echoes credentials). */
export async function httpJson<T = any>(rawUrl: string, opts: HttpOptions = {}): Promise<T> {
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 15_000);
  const { url, address } = await resolveDestination(rawUrl, signal);
  signal.throwIfAborted();
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const body = opts.body === undefined ? undefined : JSON.stringify(opts.body);
  const res = await new Promise<IncomingMessage>((resolve, reject) => {
    const outgoing = request(url, {
      method: opts.method ?? 'GET',
      headers: {
        Accept: 'application/json',
        ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }),
        ...opts.headers,
      },
      signal,
      agent: false,
      family: address.family,
      lookup: (_hostname, _options, callback) => callback(null, address.address, address.family),
    }, resolve);
    outgoing.on('error', reject);
    outgoing.end(body);
  });
  const status = res.statusCode ?? 502;
  if (status < 200 || status >= 300) {
    res.destroy();
    const hint = status === 401 || status === 403 ? ' (check the token and its scopes)' : '';
    throw new ConnectorError(`${url.hostname} responded ${status}${hint}`, 502);
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of res) {
    bytes += chunk.length;
    if (bytes > 4 * 1024 * 1024) {
      res.destroy();
      throw new ConnectorError('Connector response exceeded 4 MiB.', 502);
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as T;
  } catch {
    throw new ConnectorError(`${url.hostname} returned a non-JSON response.`, 502);
  }
}

/** Paginate with a callback that returns the next URL (or null). Capped to keep syncs bounded. */
export async function paginate<T>(
  first: string,
  fetchPage: (url: string) => Promise<{ items: T[]; next: string | null }>,
  maxPages = 20
): Promise<T[]> {
  const out: T[] = [];
  let url: string | null = first;
  for (let i = 0; url && i < maxPages; i++) {
    const page = await fetchPage(url);
    out.push(...page.items);
    url = page.next;
  }
  return out;
}

/** Constant-time HMAC-SHA256 check of `sha256=<hex>` style signatures. */
export function verifyHmac(secret: string, rawBody: Buffer, signature: string | undefined): boolean {
  if (!signature) return false;
  const provided = signature.replace(/^sha256=/i, '').trim().toLowerCase();
  const expected = createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function requireConfig(config: Record<string, any>, ...keys: string[]): void {
  const missing = keys.filter(k => !config[k]);
  if (missing.length) throw new ConnectorError(`Missing required config: ${missing.join(', ')}`);
}
