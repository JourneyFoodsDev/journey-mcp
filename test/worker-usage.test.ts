import { createHash, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import worker, { FALLBACK_DEV_API_BASE, FALLBACK_MCP_API_BASE, resetWorkerRuntimeForTests } from '../worker/index.js';
import { fingerprint } from '../src/auth/account.js';
import { USAGE_ANALYTICS_SCHEMA } from '../src/telemetry/usage-events.js';
import { createMemoryLedgerNamespace } from './memory-ledger.js';

const KEY = 'verified-journey-key';
const PRICE_SECRET = 'price-from-store';
const SUPPLIER_SECRET = 'supplier-from-store';
const ORIGIN = 'https://mcp.journeyfoods.io';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';
const MCP_HEADERS = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };

type Point = { indexes?: string[]; blobs?: string[]; doubles?: number[] };

class MemoryKV {
  store = new Map<string, { value: string; expires?: number }>();
  async get(key: string, opts?: { type?: string } | string) {
    const hit = this.store.get(key);
    if (!hit || (hit.expires && hit.expires < Date.now())) return null;
    const type = typeof opts === 'string' ? opts : opts?.type;
    return type === 'json' ? JSON.parse(hit.value) : hit.value;
  }
  async put(key: string, value: string, opts?: { expirationTtl?: number; expiration?: number }) {
    const expires = opts?.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : opts?.expiration ? opts.expiration * 1000 : undefined;
    this.store.set(key, { value, expires });
  }
  async delete(key: string) {
    this.store.delete(key);
  }
  async list() {
    return { keys: [...this.store.keys()].map((name) => ({ name })), list_complete: true, cursor: '' };
  }
}

function headersOf(init?: RequestInit): Record<string, string> {
  const h = init?.headers;
  if (!h) return {};
  if (h instanceof Headers) return Object.fromEntries(h.entries());
  if (Array.isArray(h)) return Object.fromEntries(h);
  return h as Record<string, string>;
}

function installFetch(mode: 'ok' | 'down' | 'quota' = 'ok') {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const key = headersOf(init)['x-api-key'];
    if (url.includes('/api/v1/account')) {
      if (mode === 'down') return new Response('unavailable', { status: 503 });
      if (key !== KEY) return new Response('{}', { status: 401 });
      if (mode === 'quota') return Response.json({ data: { companyId: 'co-quota', status: 'active', tier: 'explore', callLimit: 1, callsUsed: 0 } });
      return Response.json({ data: { companyId: 'co-1', status: 'active', tier: 'explore' } });
    }
    if (url.includes('/api/v1/supplier/profiles')) {
      const data = [1, 2, 3].map((i) => ({ slug: `s${i}`, displayName: `Supplier ${i}`, ingredients: ['oat'] }));
      return Response.json({ data: { mongo: true, data } });
    }
    return new Response('{}', { status: 401 });
  }) as typeof fetch;
}

function assertNoSecrets(value: unknown, extra: string[] = []) {
  const text = JSON.stringify(value);
  for (const secret of [KEY, PRICE_SECRET, SUPPLIER_SECRET, ...extra]) expect(text).not.toContain(secret);
}

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'fetch');
  resetWorkerRuntimeForTests();
});

function baseEnv(points: Point[], writeDataPoint?: (p: Point) => void) {
  return {
    JOURNEY_DEV_API_BASE: FALLBACK_DEV_API_BASE,
    JOURNEY_API_BASE: FALLBACK_MCP_API_BASE,
    JOURNEY_PRICE_API_BASE: 'https://price.journeyfoods.io',
    JOURNEY_PRICE_API_KEY: { async get() { return PRICE_SECRET; } },
    JOURNEY_SUPPLIER_API_KEY: { async get() { return SUPPLIER_SECRET; } },
    ACCOUNT_LEDGER: createMemoryLedgerNamespace(),
    USAGE_EVENTS: {
      writeDataPoint(p: Point) {
        points.push(p);
        writeDataPoint?.(p);
      },
    },
  };
}

const supplierCall = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_suppliers', arguments: { query: 'oat', limit: 25 } } };
const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;

function post(env: object, headers: Record<string, string> = {}, body: unknown = supplierCall) {
  return worker.fetch(new Request(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: { ...MCP_HEADERS, 'user-agent': 'Cursor/1.0', ...headers },
    body: JSON.stringify(body),
  }), env, ctx);
}

describe('USAGE_EVENTS analytics', () => {
  it('writes a structured tool-call point and keeps serving when the write throws', async () => {
    const points: Point[] = [];
    let thrown = 0;
    const env = baseEnv(points, () => {
      thrown += 1;
      throw new Error(`analytics hiccup ${KEY}`);
    });
    installFetch();
    const res = await post(env, { 'x-api-key': KEY });
    expect(res.status).toBe(200);
    const payload = await res.json() as { result?: { isError?: boolean; structuredContent?: { returned?: number } } };
    expect(payload.result?.isError).toBeUndefined();
    expect(payload.result?.structuredContent?.returned).toBe(3);
    expect(thrown).toBe(1);
    expect(points).toHaveLength(1);
    const point = points[0];
    expect(point.indexes).toEqual(['acct:co-1']);
    expect(point.blobs).toEqual(['search_suppliers', 'explore', 'ok', 'Cursor', 'api_key', '', 'supplier', '', 'worker', '']);
    expect(point.blobs).toHaveLength(USAGE_ANALYTICS_SCHEMA.blobs.length);
    expect(point.doubles).toHaveLength(USAGE_ANALYTICS_SCHEMA.doubles.length);
    expect(point.doubles?.slice(1, 3)).toEqual([3, 0]);
    expect(point.doubles?.[5]).toBe(3);
    expect(point.doubles?.[9]).toBe(0);
    expect((point.doubles?.[0] ?? 0) >= 0).toBe(true);
    assertNoSecrets(point);
    expect(JSON.stringify(payload)).not.toContain(KEY);
  });

  it('records auth and quota rejections without the raw API key', async () => {
    const points: Point[] = [];
    const env = baseEnv(points);
    installFetch('down');
    const down = await post(env, { 'x-api-key': KEY });
    expect(down.status).toBe(503);
    expect(points).toHaveLength(1);
    expect(points[0].indexes).toEqual([`key:${fingerprint(KEY)}`]);
    expect(points[0].blobs?.slice(0, 6)).toEqual(['search_suppliers', 'unknown', 'error', 'Cursor', 'api_key', 'account_lookup_failed']);
    expect(points[0].doubles?.[9]).toBe(503);
    assertNoSecrets(points);

    resetWorkerRuntimeForTests();
    points.length = 0;
    installFetch();
    const missing = await post(env);
    expect(missing.status).toBe(401);
    expect(points[0].indexes).toEqual(['anonymous']);
    expect(points[0].blobs?.[5]).toBe('missing_credentials');
    expect(points[0].doubles?.[9]).toBe(401);

    resetWorkerRuntimeForTests();
    points.length = 0;
    installFetch('quota');
    const first = await post(env, { 'x-api-key': KEY });
    expect(first.status).toBe(200);
    const limited = await post(env, { 'x-api-key': KEY });
    expect(limited.status).toBe(403);
    const quota = points.find((p) => p.blobs?.[5] === 'key_quota');
    expect(quota?.indexes).toEqual(['acct:co-quota']);
    expect(quota?.blobs?.[0]).toBe('search_suppliers');
    expect(quota?.blobs?.[2]).toBe('error');
    expect(quota?.doubles?.[9]).toBe(403);
    assertNoSecrets(points);
    expect(JSON.stringify(await limited.json())).not.toContain(KEY);
  });

  it('does not store a key prefix or a bearer token in the tool name', async () => {
    const points: Point[] = [];
    const env = baseEnv(points);
    installFetch();
    const longKey = `k${'a'.repeat(88)}Z`;
    const prefixed = await post(env, { 'x-api-key': longKey }, {
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: longKey.slice(0, 70), arguments: { query: 'oat' } },
    });
    expect(prefixed.status).toBe(401);
    expect(points[0].blobs?.[0]).toBe('tools/call');
    expect(JSON.stringify(points)).not.toContain(longKey.slice(0, 64));

    points.length = 0;
    const named = await post(env, { 'x-api-key': longKey });
    expect(named.status).toBe(401);
    expect(points[0].blobs?.[0]).toBe('search_suppliers');
    expect(JSON.stringify(points)).not.toContain(longKey.slice(0, 16));

    points.length = 0;
    const token = 'jny_this-is-a-bearer-token-value';
    const bearer = await worker.fetch(new Request(`${ORIGIN}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, Authorization: `Bearer ${token}`, 'user-agent': token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: token, arguments: {} } }),
    }), { ...env, OAUTH_KV: new MemoryKV() }, ctx);
    expect(bearer.status).toBe(401);
    expect(points[0].blobs?.[0]).toBe('tools/call');
    expect(points[0].blobs?.[3]).toBe('unknown');
    expect(points[0].blobs?.[4]).toBe('oauth');
    expect(JSON.stringify(points)).not.toContain(token);
    expect(JSON.stringify(points)).not.toContain(token.slice(0, 16));
  });

  it('records a ledger failure separately from an exhausted quota', async () => {
    const points: Point[] = [];
    installFetch('quota');
    const env = {
      ...baseEnv(points),
      ACCOUNT_LEDGER: {
        idFromName(name: string) { return name; },
        get() {
          return { async consumeCall() { throw new Error('durable object unavailable'); } };
        },
      },
    };
    const res = await post(env, { 'x-api-key': KEY });
    expect(res.status).toBe(503);
    expect(points[0].blobs?.[5]).toBe('ledger_unavailable');
    expect(points[0].doubles?.[9]).toBe(503);
    expect(points.some((p) => p.blobs?.[5] === 'key_quota')).toBe(false);
    assertNoSecrets(points);
  });

  it('serves a tool call when USAGE_EVENTS is not bound', async () => {
    installFetch();
    const env = baseEnv([]);
    delete (env as { USAGE_EVENTS?: unknown }).USAGE_EVENTS;
    const res = await post(env, { 'x-api-key': KEY });
    expect(res.status).toBe(200);
    const payload = await res.json() as { result?: { structuredContent?: { returned?: number } } };
    expect(payload.result?.structuredContent?.returned).toBe(3);
  });

  it('writes a sanitized point for an OAuth bearer tool call and a rejected sign-in', async () => {
    const points: Point[] = [];
    const env = { ...baseEnv(points), MCP_RESOURCE: `${ORIGIN}/mcp`, OAUTH_KV: new MemoryKV() };
    installFetch();
    const registered = await worker.fetch(new Request(`${ORIGIN}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CALLBACK], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
    }), env, ctx);
    const client = (await registered.json()) as { client_id?: string };
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const q = new URLSearchParams({ response_type: 'code', client_id: client.client_id!, redirect_uri: CALLBACK, state: 'st1', code_challenge: challenge, code_challenge_method: 'S256', resource: `${ORIGIN}/mcp` });
    const page = await worker.fetch(new Request(`${ORIGIN}/authorize?${q}`), env, ctx);
    const html = await page.text();
    const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? '';
    const cookie = page.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');

    const rejected = await worker.fetch(new Request(`${ORIGIN}/authorize?${q}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ handle, api_key: 'not-a-real-journey-key', decision: 'approve', client_name: 'Claude', redirect_host: 'claude.ai' }),
    }), env, ctx);
    expect(rejected.status).toBe(401);
    expect(points).toHaveLength(1);
    expect(points[0].blobs?.[0]).toBe('oauth/sign-in');
    expect(points[0].blobs?.[5]).toBe('invalid_api_key');
    expect(points[0].indexes).toEqual([`key:${fingerprint('not-a-real-journey-key')}`]);
    expect(points[0].doubles?.[9]).toBe(401);
    assertNoSecrets(points, ['not-a-real-journey-key']);
    points.length = 0;

    const approved = await worker.fetch(new Request(`${ORIGIN}/authorize?${q}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ handle, api_key: KEY, decision: 'approve', client_name: 'Claude', redirect_host: 'claude.ai' }),
    }), env, ctx);
    expect(approved.status).toBe(302);
    expect(points).toHaveLength(0);
    const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
    const tok = await worker.fetch(new Request(`${ORIGIN}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: CALLBACK, client_id: client.client_id!, code_verifier: verifier, resource: `${ORIGIN}/mcp` }),
    }), env, ctx);
    expect(tok.status).toBe(200);
    const access = ((await tok.json()) as { access_token?: string }).access_token!;
    const res = await post(env, { authorization: `Bearer ${access}` });
    expect(res.status).toBe(200);
    expect(points).toHaveLength(1);
    expect(points[0].indexes).toEqual(['acct:co-1']);
    expect(points[0].blobs?.slice(0, 5)).toEqual(['search_suppliers', 'explore', 'ok', 'Cursor', 'oauth']);
    expect(points[0].doubles?.[9]).toBe(0);
    assertNoSecrets(points, [access, 'not-a-real-journey-key']);
  });

  it('labels sign-in failures with the key-check code, not the shared HTTP status', async () => {
    const points: Point[] = [];
    const env = { ...baseEnv(points), MCP_RESOURCE: `${ORIGIN}/mcp`, OAUTH_KV: new MemoryKV() };
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      if (String(input).includes('/api/v1/account')) {
        return Response.json({ data: { companyId: 'co-quota', status: 'active', tier: 'explore', callLimit: 1, callsUsed: 1 } });
      }
      return new Response('{}', { status: 401 });
    }) as typeof fetch;
    const registered = await worker.fetch(new Request(`${ORIGIN}/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_name: 'Claude', redirect_uris: [CALLBACK], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' }),
    }), env, ctx);
    const client = (await registered.json()) as { client_id?: string };
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    const q = new URLSearchParams({ response_type: 'code', client_id: client.client_id!, redirect_uri: CALLBACK, state: 'st1', code_challenge: challenge, code_challenge_method: 'S256', resource: `${ORIGIN}/mcp` });
    const page = await worker.fetch(new Request(`${ORIGIN}/authorize?${q}`), env, ctx);
    const html = await page.text();
    const handle = /name="handle" value="([^"]+)"/.exec(html)?.[1] ?? '';
    const cookie = page.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ');
    const overQuota = await worker.fetch(new Request(`${ORIGIN}/authorize?${q}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ handle, api_key: KEY, decision: 'approve', client_name: 'Claude', redirect_host: 'claude.ai' }),
    }), env, ctx);
    expect(overQuota.status).toBe(403);
    expect(points[0].blobs?.[5]).toBe('key_quota');
    expect(points[0].doubles?.[9]).toBe(403);
    assertNoSecrets(points);

    points.length = 0;
    const echoed = await worker.fetch(new Request(`${ORIGIN}/authorize?${q}`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        handle,
        api_key: '',
        decision: 'approve',
        client_name: 'Sign-in expired Authorization error could not be verified',
        redirect_host: 'Paste your Journey API key to continue',
      }),
    }), env, ctx);
    expect(echoed.status).toBe(400);
    expect(await echoed.text()).toContain('Sign-in expired');
    expect(points[0].blobs?.[5]).toBe('missing_credentials');

    points.length = 0;
    resetWorkerRuntimeForTests();
    const expired = await worker.fetch(new Request(`${ORIGIN}/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ api_key: KEY, decision: 'approve' }),
    }), env, ctx);
    expect(expired.status).toBe(400);
    expect(points[0].blobs?.[5]).toBe('sign_in_expired');
    expect(points[0].indexes).toEqual(['anonymous']);
    assertNoSecrets(points);
  });
});
