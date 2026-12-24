import { afterEach, describe, expect, it } from 'vitest';
import worker, { FALLBACK_DEV_API_BASE, FALLBACK_MCP_API_BASE, MCPRUSH_MAX_RESPONSE_BYTES, resetWorkerRuntimeForTests } from '../worker/index.js';
import { abortableFetch, withMcprushTimeout } from '../worker/mcprush.js';
import { WRITE_TOOL_NAMES } from '../src/tools.js';
import { createMemoryLedgerNamespace } from './memory-ledger.js';

const MCP_HEADERS = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
const TOKEN = 'mcprush-gateway-token-test';
const JOURNEY_KEY = 'mcprush-journey-read-key';

const env = {
  JOURNEY_DEV_API_BASE: FALLBACK_DEV_API_BASE,
  JOURNEY_API_BASE: FALLBACK_MCP_API_BASE,
  JOURNEY_PRICE_API_BASE: 'https://price.journeyfoods.io',
  MCP_RESOURCE: 'https://mcp.journeyfoods.io/mcp',
  JOURNEY_PRICE_API_KEY: { async get() { return 'price-from-store'; } },
  JOURNEY_SUPPLIER_API_KEY: { async get() { return 'supplier-from-store'; } },
  MCPRUSH_TOKEN: TOKEN,
  MCPRUSH_JOURNEY_API_KEY: JOURNEY_KEY,
  ACCOUNT_LEDGER: createMemoryLedgerNamespace(),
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

afterEach(() => {
  seen.length = 0;
  Reflect.deleteProperty(globalThis, 'fetch');
  resetWorkerRuntimeForTests();
});

function installFetch(opts?: { hugePrices?: boolean }) {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, headers: headersOf(init) });
    if (url.includes('/api/v1/account')) {
      return Response.json({ data: { companyId: 'co-buyer', tier: 'explore', status: 'active' } });
    }
    if (url.includes('/ingredients/search')) return Response.json([{ id: 'o1', name: 'Oat' }]);
    if (url.includes('/api/v1/supplier/profiles')) {
      return Response.json({ data: { mongo: true, data: [{ slug: 'acme', displayName: 'Acme', ingredients: ['oat'] }] } });
    }
    if (url.includes('/api/v1/commodities')) {
      if (opts?.hugePrices) {
        const data = Array.from({ length: 4000 }, (_, i) => ({
          symbol: `SYM${i}`,
          name: `Commodity ${i} ${'n'.repeat(80)}`,
          unit: 'index',
          currency: 'USD',
        }));
        return Response.json({ data });
      }
      return Response.json({ data: [{ symbol: 'COCOA', name: 'Cocoa', unit: 'index', currency: 'USD' }] });
    }
    return new Response('{"error":"nf"}', { status: 404 });
  }) as typeof fetch;
}

function post(path: string, body: unknown, headers: Record<string, string> = {}, workerEnv: Record<string, unknown> = env) {
  return worker.fetch(new Request(`https://mcp.journeyfoods.io${path}`, {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...headers },
    body: JSON.stringify(body),
  }), workerEnv);
}

const init = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } } };
const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
const listPrices = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_price_series', arguments: {} } };
const searchIngredients = { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_ingredients', arguments: { query: 'oat' } } };
const searchSuppliers = { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'search_suppliers', arguments: { query: 'oat' } } };

describe('mcprush Protected Gateway at /mcprush/mcp', () => {
  it('returns 401 JSON-RPC when x-mcprush-token is missing', async () => {
    installFetch();
    for (const body of [init, listTools, listPrices]) {
      const res = await post('/mcprush/mcp', body);
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32001 }, id: null });
    }
    expect(seen).toHaveLength(0);
  });

  it('returns 401 JSON-RPC when x-mcprush-token is wrong', async () => {
    installFetch();
    for (const body of [init, listTools, listPrices]) {
      const res = await post('/mcprush/mcp', body, { 'x-mcprush-token': 'wrong-token-value' });
      expect(res.status).toBe(401);
      expect(await res.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32001 } });
    }
    expect(seen.filter((s) => s.url.includes('/api/v1/commodities'))).toHaveLength(0);
  });

  it('returns 401 JSON-RPC when MCPRUSH_TOKEN is unset', async () => {
    installFetch();
    const { MCPRUSH_TOKEN: _omit, ...without } = env;
    const res = await post('/mcprush/mcp', listPrices, { 'x-mcprush-token': TOKEN }, without);
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32001 } });
    expect(seen).toHaveLength(0);
  });

  it('allows initialize, tools/list, and read-only data tools when x-mcprush-token is valid', async () => {
    installFetch();
    const hello = await post('/mcprush/mcp', init, { 'x-mcprush-token': TOKEN });
    expect(hello.status).toBe(200);
    const helloBody = await hello.json() as { result?: { serverInfo?: { title?: string } } };
    expect(helloBody.result?.serverInfo?.title).toBe('Journey');

    const listed = await post('/mcprush/mcp', listTools, { 'x-mcprush-token': TOKEN });
    expect(listed.status).toBe(200);
    const tools = ((await listed.json()) as { result?: { tools?: { name: string }[] } }).result?.tools ?? [];
    expect(tools.map((t) => t.name)).toContain('list_price_series');
    expect(tools.map((t) => t.name)).toContain('search_suppliers');
    expect(tools.map((t) => t.name)).toContain('search_ingredients');

    const prices = await post('/mcprush/mcp', listPrices, { 'x-mcprush-token': TOKEN });
    expect(prices.status).toBe(200);
    const priceBody = await prices.json() as { result?: { isError?: boolean; structuredContent?: { series?: { symbol: string }[] } } };
    expect(priceBody.result?.isError).toBeFalsy();
    expect(priceBody.result?.structuredContent?.series?.[0]?.symbol).toBe('COCOA');

    const suppliers = await post('/mcprush/mcp', searchSuppliers, { 'x-mcprush-token': TOKEN });
    expect(suppliers.status).toBe(200);
    const supplierBody = await suppliers.json() as { result?: { structuredContent?: { suppliers?: { id: string }[] } } };
    expect(supplierBody.result?.structuredContent?.suppliers?.[0]?.id).toBe('acme');
  });

  it('uses the server-side Journey key and does not forward buyer credentials', async () => {
    installFetch();
    const res = await post('/mcprush/mcp', searchIngredients, {
      'x-mcprush-token': TOKEN,
      'x-api-key': 'buyer-company-key',
      Authorization: 'Bearer buyer-oauth-token',
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { result?: { isError?: boolean; structuredContent?: { ingredients?: { id: string }[] } } };
    expect(body.result?.isError).toBeFalsy();
    expect(body.result?.structuredContent?.ingredients?.[0]?.id).toBe('o1');
    const dev = seen.find((s) => s.url.startsWith(`${FALLBACK_DEV_API_BASE}/ingredients/search`));
    expect(dev?.headers['x-api-key']).toBe(JOURNEY_KEY);
    expect(dev?.headers['x-api-key']).not.toBe('buyer-company-key');
    expect(dev?.headers.authorization).toBeUndefined();
    expect(seen.some((s) => s.url.includes('/api/v1/account'))).toBe(false);
  });

  it('returns 503 JSON-RPC when MCPRUSH_JOURNEY_API_KEY is unset', async () => {
    installFetch();
    const { MCPRUSH_JOURNEY_API_KEY: _omit, ...without } = env;
    const res = await post('/mcprush/mcp', listPrices, { 'x-mcprush-token': TOKEN }, without);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32001 } });
    expect(seen).toHaveLength(0);
  });

  it('blocks write tools and company product tools in tools/list and tools/call', async () => {
    installFetch();
    const listed = await post('/mcprush/mcp', listTools, { 'x-mcprush-token': TOKEN });
    const names = (((await listed.json()) as { result?: { tools?: { name: string }[] } }).result?.tools ?? []).map((t) => t.name);
    for (const name of [...WRITE_TOOL_NAMES, 'search_products', 'get_product']) {
      expect(names).not.toContain(name);
    }

    for (const name of WRITE_TOOL_NAMES) {
      const res = await post('/mcprush/mcp', { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name, arguments: { ingredient: 'oat', ingredient_id: 'i1', product_id: 'p1' } } }, { 'x-mcprush-token': TOKEN });
      const body = await res.json() as { error?: { code: number; message: string }; result?: unknown };
      expect(body.error).toBeTruthy();
      expect(body.result).toBeUndefined();
      expect(JSON.stringify(body)).toMatch(/not available|No change was made/i);
    }

    const products = await post('/mcprush/mcp', { jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'search_products', arguments: {} } }, { 'x-mcprush-token': TOKEN });
    expect((await products.json() as { error?: unknown }).error).toBeTruthy();
    expect(seen.some((s) => s.url.includes('/api/v1/agent/') || s.url.includes('/api/v1/product/'))).toBe(false);
  });

  it('returns 503 JSON-RPC when ACCOUNT_LEDGER is missing', async () => {
    installFetch();
    const { ACCOUNT_LEDGER: _omit, ...without } = env;
    const res = await post('/mcprush/mcp', listPrices, { 'x-mcprush-token': TOKEN }, without);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32001 } });
    expect(seen.filter((s) => s.url.includes('/api/v1/commodities'))).toHaveLength(0);
  });

  it('aborts in-flight upstream work when the gateway timeout fires', async () => {
    let aborted = false;
    const hanging = withMcprushTimeout(async (signal) => {
      const fetchImpl = abortableFetch(signal, (async (_input, init) => {
        await new Promise((_, reject) => {
          init?.signal?.addEventListener('abort', () => {
            aborted = true;
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        });
        return new Response('{}');
      }) as typeof fetch);
      await fetchImpl('https://price.journeyfoods.io/api/v1/commodities');
      return 'done';
    }, 20);
    await expect(hanging).rejects.toMatchObject({ code: 'timeout' });
    expect(aborted).toBe(true);
  });

  it('enforces the 256 KiB max response size guard', async () => {
    installFetch({ hugePrices: true });
    const res = await post('/mcprush/mcp', listPrices, { 'x-mcprush-token': TOKEN });
    const text = await res.text();
    expect(text.length).toBeLessThanOrEqual(MCPRUSH_MAX_RESPONSE_BYTES);
    const body = JSON.parse(text) as { error?: { message?: string }; result?: unknown };
    expect(body.error?.message).toMatch(/256 KiB/);
    expect(body.result).toBeUndefined();
    expect(text).not.toContain('SYM3999');
  });
});

describe('existing /mcp auth stays locked', () => {
  it('still returns 401 without x-api-key or OAuth and rejects x-mcprush-token', async () => {
    installFetch();
    const missing = await post('/mcp', searchSuppliers);
    expect(missing.status).toBe(401);
    expect(seen.filter((s) => s.url.includes('/api/v1/supplier/profiles'))).toHaveLength(0);

    const tokenOnly = await post('/mcp', searchSuppliers, { 'x-mcprush-token': TOKEN });
    expect(tokenOnly.status).toBe(401);
    expect(await tokenOnly.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32001 } });
    expect(seen.filter((s) => s.url.includes('/api/v1/supplier/profiles'))).toHaveLength(0);
  });

  it('does not open /mcp/, /sse, /api/mcp, or /open/mcp', async () => {
    installFetch();
    for (const path of ['/mcp/', '/sse', '/api/mcp', '/open/mcp']) {
      const res = await post(path, searchSuppliers, { 'x-mcprush-token': TOKEN, 'x-api-key': 'verified-journey-key' });
      expect(res.status).toBe(404);
    }
  });
});
