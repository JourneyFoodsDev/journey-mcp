import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import worker, { FALLBACK_DEV_API_BASE, FALLBACK_MCP_API_BASE, resetWorkerRuntimeForTests } from '../worker/index.js';
import { ApiKeyResolver } from '../src/auth/api-key.js';
import { FREE_TRIAL_CALL_LIMIT, FREE_TRIAL_WINDOW_MS } from '../src/auth/account.js';
import { silentLogger } from '../src/logger.js';
import { PolicyEnforcer } from '../src/policy/enforcer.js';
import { DurableLedgerStore } from '../src/policy/durable-ledger.js';
import { FileUsageStore } from '../src/policy/usage-store.js';
import { DEFAULT_POLICY } from '../src/policy/policy.js';
import { createMemoryLedgerNamespace } from './memory-ledger.js';
import { account } from './helpers.js';

const MCP_HEADERS = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
const ORIGIN = 'https://mcp.journeyfoods.io';
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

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

let ledger = createMemoryLedgerNamespace();
let kv = new MemoryKV();

function makeEnv() {
  return {
    JOURNEY_DEV_API_BASE: FALLBACK_DEV_API_BASE,
    JOURNEY_API_BASE: FALLBACK_MCP_API_BASE,
    JOURNEY_PRICE_API_BASE: 'https://price.journeyfoods.io',
    MCP_RESOURCE: `${ORIGIN}/mcp`,
    JOURNEY_PRICE_API_KEY: { async get() { return 'price-from-store'; } },
    JOURNEY_SUPPLIER_API_KEY: { async get() { return 'supplier-from-store'; } },
    ACCOUNT_LEDGER: ledger,
    OAUTH_KV: kv,
  };
}

type Seen = { url: string; headers: Record<string, string> };
const seen: Seen[] = [];

function headersOf(init?: RequestInit): Record<string, string> {
  const h = init?.headers;
  if (!h) return {};
  if (h instanceof Headers) return Object.fromEntries(h.entries());
  if (Array.isArray(h)) return Object.fromEntries(h);
  return h as Record<string, string>;
}

function keyOf(init?: RequestInit): string | undefined {
  return headersOf(init)['x-api-key'];
}

/** Verified key is `verified-journey-key`. Every other key is rejected by both upstreams. */
function installFetch(mode: 'verify' | 'down' | 'inactive' | 'quota' = 'verify') {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, headers: headersOf(init) });
    const key = keyOf(init);
    if (mode === 'down') throw new Error('upstream timeout');
    if (url.includes('/api/v1/account')) {
      if (key !== 'verified-journey-key') return new Response('{}', { status: 401 });
      if (mode === 'inactive') return Response.json({ data: { companyId: 'co-1', status: 'revoked', tier: 'explore' } });
      if (mode === 'quota') return Response.json({ data: { companyId: 'co-quota', status: 'active', tier: 'explore', callLimit: 1, callsUsed: 0 } });
      return Response.json({ data: { companyId: 'co-1', status: 'active', tier: 'explore' } });
    }
    if (url.includes('__journey_auth_probe__')) return new Response('{}', { status: 401 });
    if (url.includes('/api/v1/supplier/profiles')) {
      const page = Number(new URL(url).searchParams.get('page') ?? '1');
      const start = (page - 1) * 20 + 1;
      const data = Array.from({ length: 20 }, (_, i) => ({ slug: `s${start + i}`, displayName: `Supplier ${start + i}`, ingredients: ['oat'] }));
      return Response.json({ data: { mongo: true, data } });
    }
    if (url.includes('/api/v1/commodities')) return Response.json({ data: [{ symbol: 'COCOA', name: 'Cocoa', unit: 'index', currency: 'USD' }] });
    return new Response('{}', { status: 401 });
  }) as typeof fetch;
}

afterEach(() => {
  seen.length = 0;
  ledger = createMemoryLedgerNamespace();
  kv = new MemoryKV();
  Reflect.deleteProperty(globalThis, 'fetch');
  resetWorkerRuntimeForTests();
});

function post(body: unknown, headers: Record<string, string> = {}) {
  return worker.fetch(new Request(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...headers },
    body: JSON.stringify(body),
  }), makeEnv());
}

const supplierCall = (page: number) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_suppliers', arguments: { query: 'oat', limit: 25, page } } });
const priceCall = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_ingredient_price', arguments: { ingredient: 'cocoa' } } };

function supplierHits() {
  return seen.filter((s) => s.url.includes('/api/v1/supplier/profiles') || s.url.includes('/api/v1/commodities'));
}

const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;

async function submitAuthorizeKey(apiKey: string) {
  const env = makeEnv();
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
  const form = new URLSearchParams({ handle, api_key: apiKey, decision: 'approve', client_name: 'Claude', redirect_host: 'claude.ai' });
  const done = await worker.fetch(new Request(`${ORIGIN}/authorize?${q}`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/x-www-form-urlencoded' },
    body: form,
  }), env, ctx);
  return { done, html, verifier, clientId: client.client_id!, env };
}

describe('hosted authentication fails closed', () => {
  it('returns 401 for a data call with no key and no supplier or price data', async () => {
    installFetch();
    const res = await post(supplierCall(1));
    expect(res.status).toBe(401);
    expect(supplierHits()).toHaveLength(0);
    expect(JSON.stringify(await res.json())).not.toMatch(/Supplier /);
  });

  it('rejects made-up api keys and scoped credentials', async () => {
    installFetch();
    for (const key of ['fake-key-test-123', 'jf_live_notreal', 'jf_agent_notreal']) {
      seen.length = 0;
      const res = await post(supplierCall(1), { 'x-api-key': key });
      expect(res.status).toBe(401);
      expect(seen.some((s) => s.url.includes('/api/v1/account'))).toBe(true);
      expect(supplierHits()).toHaveLength(0);
      const price = await post(priceCall, { 'x-api-key': key });
      expect(price.status).toBe(401);
      expect(seen.filter((s) => s.url.includes('/api/v1/commodities'))).toHaveLength(0);
    }
  });

  it('rejects a made-up bearer token', async () => {
    installFetch();
    const res = await post(supplierCall(1), { Authorization: 'Bearer not-a-real-token' });
    expect(res.status).toBe(401);
    expect(supplierHits()).toHaveLength(0);
    const agent = await post(supplierCall(1), { Authorization: 'Bearer jf_agent_notreal' });
    expect(agent.status).toBe(401);
    expect(supplierHits()).toHaveLength(0);
  });

  it('rejects an unvalidated key on the OAuth sign-in page', async () => {
    installFetch();
    const { done } = await submitAuthorizeKey('fake-key-test-123');
    expect(done.status).toBe(401);
    const html = await done.text();
    expect(html).toContain('not accepted');
    expect(done.headers.get('location')).toBeNull();
    expect(html).not.toContain('fake-key-test-123');
    expect(supplierHits()).toHaveLength(0);
  });

  it('issues an authorization redirect only after Journey accepts the key', async () => {
    installFetch();
    const { done } = await submitAuthorizeKey('verified-journey-key');
    expect(done.status).toBe(302);
    const loc = new URL(done.headers.get('location')!);
    expect(loc.searchParams.get('code')).toBeTruthy();
    expect(loc.searchParams.get('state')).toBe('st1');
    expect(done.headers.get('location')).not.toContain('verified-journey-key');
  });

  it('fails closed when upstream key verification errors', async () => {
    installFetch('down');
    const res = await post(supplierCall(1), { 'x-api-key': 'verified-journey-key' });
    expect(res.status).toBe(503);
    expect(supplierHits()).toHaveLength(0);
    const body = JSON.stringify(await res.json());
    expect(body).not.toMatch(/Supplier /);
  });

  it('rejects an inactive key with 403', async () => {
    installFetch('inactive');
    const res = await post(supplierCall(1), { 'x-api-key': 'verified-journey-key' });
    expect(res.status).toBe(403);
    expect(supplierHits()).toHaveLength(0);
  });

  it('accepts a verified key and enforces the supplier cap across pages 1-4', async () => {
    installFetch();
    const first = await post(supplierCall(1), { 'x-api-key': 'verified-journey-key' });
    expect(first.status).toBe(200);
    const page1 = await first.json() as { result?: { structuredContent?: { returned?: number; suppliers?: { id: string }[] } } };
    expect(page1.result?.structuredContent?.returned).toBe(10);
    expect(page1.result?.structuredContent?.suppliers).toHaveLength(10);
    for (const page of [2, 3, 4]) {
      const next = await post(supplierCall(page), { 'x-api-key': 'verified-journey-key' });
      expect(next.status).toBe(200);
      const body = await next.json() as { result?: { isError?: boolean; content?: { text: string }[]; structuredContent?: { suppliers?: unknown[] } } };
      expect(body.result?.isError).toBe(true);
      expect(body.result?.content?.[0].text).toContain('10 suppliers');
      expect(body.result?.structuredContent?.suppliers).toBeUndefined();
    }
    expect(seen.filter((s) => s.url.includes('/api/v1/supplier/profiles'))).toHaveLength(1);
  });

  it('rejects the second data call when the verified key is over its call cap', async () => {
    installFetch('quota');
    const ok = await post(supplierCall(1), { 'x-api-key': 'verified-journey-key' });
    expect(ok.status).toBe(200);
    const limited = await post(supplierCall(1), { 'x-api-key': 'verified-journey-key' });
    expect(limited.status).toBe(403);
    expect(limited.headers.get('www-authenticate')).toContain('error="invalid_token"');
    expect(limited.headers.get('www-authenticate')).not.toContain('insufficient_scope');
    expect(seen.filter((s) => s.url.includes('/api/v1/supplier/profiles'))).toHaveLength(1);
  });

  it('serves OAuth metadata and health without returning Journey data', async () => {
    const env = makeEnv();
    const health = await worker.fetch(new Request(`${ORIGIN}/healthz`), env);
    expect(health.status).toBe(200);
    expect(await health.json()).toEqual({ ok: true });
    const as = await worker.fetch(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`), env, ctx);
    expect(as.status).toBe(200);
    expect(await as.json()).toMatchObject({
      issuer: ORIGIN,
      authorization_endpoint: `${ORIGIN}/authorize`,
      token_endpoint: `${ORIGIN}/token`,
      registration_endpoint: `${ORIGIN}/register`,
    });
  });
});

describe('api key resolver never grants a free tier by default', () => {
  it('returns 401 when the price feed rejects the key and the developer API does too', async () => {
    const fetchImpl = (async () => new Response('{}', { status: 401 })) as typeof fetch;
    const resolver = new ApiKeyResolver(undefined, silentLogger, fetchImpl, 60_000, 'https://price.example.test', 'https://dev.example.test');
    await expect(resolver.resolve('fake-key-test-123')).rejects.toMatchObject({ status: 401 });
  });

  it('lets a local operator key start when verification is unreachable, and still rejects it for request auth', async () => {
    const fetchImpl = (async () => { throw new Error('timed out'); }) as typeof fetch;
    const resolver = new ApiKeyResolver(undefined, silentLogger, fetchImpl, 60_000, 'https://price.example.test', 'https://dev.example.test');
    const local = await resolver.resolveLocalOperator('operator-price-key');
    expect(local).toMatchObject({ authMethod: 'local', tier: null });
    expect(local.id).toMatch(/^key:[0-9a-f]{16}$/);
    await expect(resolver.resolve('operator-price-key')).rejects.toMatchObject({ status: 503, code: 'account_lookup_failed' });
  });

  it('still rejects a local operator key that Journey says is invalid', async () => {
    const fetchImpl = (async () => new Response('{}', { status: 401 })) as typeof fetch;
    const resolver = new ApiKeyResolver(undefined, silentLogger, fetchImpl, 60_000, 'https://price.example.test');
    await expect(resolver.resolveLocalOperator('operator-price-key')).rejects.toMatchObject({ status: 401 });
  });

  it('returns 503 when verification throws and does not fall through', async () => {
    const fetchImpl = (async () => { throw new Error('timed out'); }) as typeof fetch;
    const resolver = new ApiKeyResolver(undefined, silentLogger, fetchImpl, 60_000, 'https://price.example.test', 'https://dev.example.test');
    await expect(resolver.resolve('verified-journey-key')).rejects.toMatchObject({ status: 503, code: 'account_lookup_failed' });
  });

  it('treats an upstream 429 as unavailable so local stdio can still start', async () => {
    const fetchImpl = (async () => new Response('slow', { status: 429 })) as typeof fetch;
    const resolver = new ApiKeyResolver(undefined, silentLogger, fetchImpl, 60_000, 'https://price.example.test', 'https://dev.example.test');
    await expect(resolver.resolve('verified-journey-key')).rejects.toMatchObject({ status: 503, code: 'account_lookup_failed' });
    const local = await resolver.resolveLocalOperator('operator-price-key');
    expect(local.authMethod).toBe('local');
  });

  it('returns 503 when the price feed is unavailable instead of probing further', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (input: URL | string) => {
      urls.push(String(input));
      return new Response('bad', { status: 503 });
    }) as typeof fetch;
    const resolver = new ApiKeyResolver(undefined, silentLogger, fetchImpl, 60_000, 'https://price.example.test', 'https://dev.example.test');
    await expect(resolver.resolve('verified-journey-key')).rejects.toMatchObject({ status: 503 });
    expect(urls).toEqual(['https://price.example.test/api/v1/account']);
  });
});

describe('AccountLedger caps hold across enforcers', () => {
  it('stops a second isolate from admitting an 11th supplier', async () => {
    const ns = createMemoryLedgerNamespace();
    const store = new DurableLedgerStore(ns);
    const a = new PolicyEnforcer(DEFAULT_POLICY, store);
    const b = new PolicyEnforcer(DEFAULT_POLICY, store);
    const acct = account('free', 'acct:shared');
    const first = await a.admit(acct, 'supplier', Array.from({ length: 10 }, (_, i) => `s${i + 1}`), (id) => id);
    expect(first.allowed).toHaveLength(10);
    await expect(b.admit(acct, 'supplier', ['s11', 's12'], (id) => id)).rejects.toThrow(/10 suppliers/);
    const again = await b.admit(acct, 'supplier', ['s1'], (id) => id);
    expect(again.allowed).toEqual(['s1']);
    expect((await store.counts('acct:shared')).supplier).toBe(10);
  });

  it('keeps the absolute call cap when Journey later reports calls this ledger already counted', async () => {
    const ns = createMemoryLedgerNamespace();
    const store = new DurableLedgerStore(ns);
    const enforcer = new PolicyEnforcer(DEFAULT_POLICY, store);
    const acct = (callsReported: number) => account('free', 'acct:refresh', { status: 'active', callLimit: 100, callsReported });
    await enforcer.authorizeDataCall(acct(0));
    await enforcer.authorizeDataCall(acct(0));
    const refreshed = new PolicyEnforcer(DEFAULT_POLICY, store);
    await refreshed.authorizeDataCall(acct(2));
    await refreshed.authorizeDataCall(acct(99));
    await expect(refreshed.authorizeDataCall(acct(100))).rejects.toMatchObject({ status: 403, code: 'key_quota' });
  });

  it('keeps a free-trial call budget and a 14-day window', async () => {
    const ns = createMemoryLedgerNamespace();
    const store = new DurableLedgerStore(ns);
    const start = 1_700_000_000_000;
    const acct = account('free', 'acct:trial', { status: 'trialing', callLimit: 2, trialWindowMs: FREE_TRIAL_WINDOW_MS, trialStartedAt: start });
    const enforcer = new PolicyEnforcer(DEFAULT_POLICY, store, () => start + 1_000);
    await enforcer.authorizeDataCall(acct);
    await enforcer.authorizeDataCall(account('free', 'acct:trial', { status: 'trialing', callLimit: 2, trialWindowMs: FREE_TRIAL_WINDOW_MS, trialStartedAt: start }));
    const third = new PolicyEnforcer(DEFAULT_POLICY, store, () => start + 2_000);
    await expect(third.authorizeDataCall(acct)).rejects.toMatchObject({ status: 403, code: 'key_quota' });
    const expired = new PolicyEnforcer(DEFAULT_POLICY, store, () => start + FREE_TRIAL_WINDOW_MS + 1);
    await expect(expired.authorizeDataCall(account('free', 'acct:trial-b', { status: 'trialing', callLimit: 100, trialWindowMs: FREE_TRIAL_WINDOW_MS, trialStartedAt: start }))).rejects.toMatchObject({ status: 403, code: 'key_revoked' });
  });
});

describe('file usage store', () => {
  it('reloads the trial call count and window after a restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'journey-ledger-'));
    const file = join(dir, 'usage.json');
    try {
      const start = 1_700_000_000_000;
      const first = new FileUsageStore(file);
      const enforcer = new PolicyEnforcer(DEFAULT_POLICY, first, () => start);
      const acct = account('free', 'acct:file', { status: 'trialing', callLimit: 2, callsReported: 0, trialWindowMs: FREE_TRIAL_WINDOW_MS });
      await enforcer.authorizeDataCall(acct);
      await enforcer.authorizeDataCall(acct);
      const restarted = new FileUsageStore(file);
      const again = new PolicyEnforcer(DEFAULT_POLICY, restarted, () => start + 1_000);
      await expect(again.authorizeDataCall(acct)).rejects.toMatchObject({ status: 403, code: 'key_quota' });
      const expired = new PolicyEnforcer(DEFAULT_POLICY, new FileUsageStore(file), () => start + FREE_TRIAL_WINDOW_MS + 1);
      await expect(expired.authorizeDataCall(account('free', 'acct:file', { status: 'trialing', callLimit: 100, trialWindowMs: FREE_TRIAL_WINDOW_MS }))).rejects.toMatchObject({ status: 403, code: 'key_revoked' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('free trial defaults', () => {
  it('applies 100 calls and 14 days when Journey marks the key trialing', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ status: 'trialing', callLimit: FREE_TRIAL_CALL_LIMIT, callsUsed: 0 }), { status: 200 })) as typeof fetch;
    const resolved = await new ApiKeyResolver(undefined, silentLogger, fetchImpl, 60_000, 'https://price.example.test').resolve('trial-key-ok');
    expect(resolved.callLimit).toBe(100);
    expect(resolved.trialWindowMs).toBe(FREE_TRIAL_WINDOW_MS);
    expect(resolved.id).toMatch(/^key:/);
  });
});
