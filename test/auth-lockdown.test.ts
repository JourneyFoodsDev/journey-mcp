import { afterEach, describe, expect, it } from 'vitest';
import worker, { FALLBACK_DEV_API_BASE, FALLBACK_MCP_API_BASE, resetWorkerRuntimeForTests } from '../worker/index.js';
import { ApiKeyResolver } from '../src/auth/api-key.js';
import { AuthError } from '../src/errors.js';
import { FREE_TRIAL_CALL_LIMIT, FREE_TRIAL_WINDOW_MS } from '../src/auth/account.js';
import { completeSignIn } from '../src/auth/sign-in.js';
import { MemorySessionStore } from '../src/auth/sessions.js';
import { silentLogger } from '../src/logger.js';
import { PolicyEnforcer } from '../src/policy/enforcer.js';
import { DurableLedgerStore } from '../src/policy/durable-ledger.js';
import { DEFAULT_POLICY } from '../src/policy/policy.js';
import { createMemoryLedgerNamespace } from './memory-ledger.js';
import { account } from './helpers.js';

const MCP_HEADERS = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
const ledger = createMemoryLedgerNamespace();
const kv = new Map<string, string>();

const env = {
  JOURNEY_DEV_API_BASE: FALLBACK_DEV_API_BASE,
  JOURNEY_API_BASE: FALLBACK_MCP_API_BASE,
  JOURNEY_PRICE_API_BASE: 'https://price.journeyfoods.io',
  MCP_RESOURCE: 'https://mcp.journeyfoods.io/mcp',
  JOURNEY_PRICE_API_KEY: { async get() { return 'price-from-store'; } },
  JOURNEY_SUPPLIER_API_KEY: { async get() { return 'supplier-from-store'; } },
  ACCOUNT_LEDGER: ledger,
  OAUTH_KV: {
    async get(key: string) { return kv.get(key) ?? null; },
    async put(key: string, value: string) { kv.set(key, value); },
  },
};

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
    if (mode === 'down' || url.includes('/api/v1/account') && mode === 'down') throw new Error('upstream timeout');
    if (url.includes('/api/v1/account')) {
      if (mode === 'down') return new Response('nope', { status: 503 });
      if (key !== 'verified-journey-key') return new Response('{}', { status: 401 });
      if (mode === 'inactive') return Response.json({ data: { companyId: 'co-1', status: 'revoked', tier: 'explore' } });
      if (mode === 'quota') return Response.json({ data: { companyId: 'co-quota', status: 'active', tier: 'explore', callLimit: 1, callsUsed: 0 } });
      return Response.json({ data: { companyId: 'co-1', status: 'active', tier: 'explore' } });
    }
    if (url.includes('__journey_auth_probe__')) return new Response('{}', { status: 401 });
    if (url.includes('/api/v1/supplier/profiles')) {
      const page = Number(new URL(url).searchParams.get('page') ?? '1');
      const start = page === 1 ? 1 : 21;
      const data = Array.from({ length: 20 }, (_, i) => ({ slug: `s${start + i}`, displayName: `Supplier ${start + i}`, ingredients: ['oat'] }));
      return Response.json({ data: { mongo: true, data } });
    }
    if (url.includes('/api/v1/commodities')) return Response.json({ data: [{ symbol: 'COCOA', name: 'Cocoa', unit: 'index', currency: 'USD' }] });
    return new Response('{}', { status: 401 });
  }) as typeof fetch;
}

afterEach(() => {
  seen.length = 0;
  kv.clear();
  Reflect.deleteProperty(globalThis, 'fetch');
  resetWorkerRuntimeForTests();
});

function post(body: unknown, headers: Record<string, string> = {}) {
  return worker.fetch(new Request('https://mcp.journeyfoods.io/mcp', {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...headers },
    body: JSON.stringify(body),
  }), env);
}

const supplierCall = (page: number) => ({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_suppliers', arguments: { query: 'oat', limit: 25, page } } });
const priceCall = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'get_ingredient_price', arguments: { ingredient: 'cocoa' } } };

function supplierHits() {
  return seen.filter((s) => s.url.includes('/api/v1/supplier/profiles') || s.url.includes('/api/v1/commodities'));
}

describe('hosted authentication fails closed', () => {
  it('returns 401 for a data call with no key and no supplier or price data', async () => {
    installFetch();
    const res = await post(supplierCall(1));
    expect(res.status).toBe(401);
    expect(supplierHits()).toHaveLength(0);
    expect(JSON.stringify(await res.json())).not.toMatch(/Supplier /);
  });

  it('rejects made-up api keys', async () => {
    installFetch();
    for (const key of ['fake-key-test-123', 'jf_live_notreal']) {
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
  });

  it('rejects an unvalidated key on the sign-in page', async () => {
    installFetch();
    const res = await worker.fetch(new Request('https://mcp.journeyfoods.io/oauth/sign-in', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: 'fake-key-test-123' }),
    }), env);
    expect(res.status).toBe(401);
    const body = await res.json() as { access_token?: string };
    expect(body.access_token).toBeUndefined();
    expect(supplierHits()).toHaveLength(0);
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

  it('accepts a verified key and enforces the supplier cap across pages', async () => {
    installFetch();
    const first = await post(supplierCall(1), { 'x-api-key': 'verified-journey-key' });
    expect(first.status).toBe(200);
    const page1 = await first.json() as { result?: { structuredContent?: { returned?: number; suppliers?: { id: string }[] } } };
    expect(page1.result?.structuredContent?.returned).toBe(10);
    expect(page1.result?.structuredContent?.suppliers).toHaveLength(10);
    const second = await post(supplierCall(2), { 'x-api-key': 'verified-journey-key' });
    expect(second.status).toBe(200);
    const page2 = await second.json() as { result?: { isError?: boolean; content?: { text: string }[]; structuredContent?: { suppliers?: unknown[] } } };
    expect(page2.result?.isError).toBe(true);
    expect(page2.result?.content?.[0].text).toContain('10 suppliers');
    expect(page2.result?.structuredContent?.suppliers).toBeUndefined();
    expect(seen.filter((s) => s.url.includes('/api/v1/supplier/profiles'))).toHaveLength(1);
  });

  it('issues a bearer token only after the key is verified, then enforces the call cap', async () => {
    installFetch('quota');
    const denied = await worker.fetch(new Request('https://mcp.journeyfoods.io/oauth/sign-in', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: 'jf_live_notreal' }),
    }), env);
    expect(denied.status).toBe(401);
    const created = await worker.fetch(new Request('https://mcp.journeyfoods.io/oauth/sign-in', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ api_key: 'verified-journey-key' }),
    }), env);
    expect(created.status).toBe(200);
    const session = await created.json() as { access_token?: string; account_id?: string };
    expect(session.access_token?.startsWith('jny_')).toBe(true);
    expect(JSON.stringify(session)).not.toContain('verified-journey-key');
    const ok = await post(supplierCall(1), { Authorization: `Bearer ${session.access_token}` });
    expect(ok.status).toBe(200);
    const limited = await post(supplierCall(1), { Authorization: `Bearer ${session.access_token}` });
    expect(limited.status).toBe(403);
    expect(seen.filter((s) => s.url.includes('/api/v1/supplier/profiles'))).toHaveLength(1);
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

describe('sign-in helper', () => {
  it('does not issue a token when resolve rejects', async () => {
    const sessions = new MemorySessionStore();
    const res = await completeSignIn('fake-key-test-123', {
      sessions,
      resolve: async () => { throw new AuthError('The Journey API key is invalid or revoked.', 'invalid_api_key', 401); },
    });
    expect(res.status).toBe(401);
    expect(JSON.stringify(await res.json())).not.toContain('access_token');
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

describe('free trial defaults', () => {
  it('applies 100 calls and 14 days when Journey marks the key trialing', async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ status: 'trialing', callLimit: FREE_TRIAL_CALL_LIMIT, callsUsed: 0 }), { status: 200 })) as typeof fetch;
    const account = await new ApiKeyResolver(undefined, silentLogger, fetchImpl, 60_000, 'https://price.example.test').resolve('trial-key-ok');
    expect(account.callLimit).toBe(100);
    expect(account.trialWindowMs).toBe(FREE_TRIAL_WINDOW_MS);
    expect(account.id).toMatch(/^key:/);
  });
});
