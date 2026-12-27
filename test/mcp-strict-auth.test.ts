import { afterEach, describe, expect, it } from 'vitest';
import worker, { FALLBACK_DEV_API_BASE, FALLBACK_MCP_API_BASE, resetWorkerRuntimeForTests } from '../worker/index.js';
import { createMemoryLedgerNamespace } from './memory-ledger.js';

const MCP_HEADERS = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
const KEY = 'verified-journey-key';
const TOKEN = 'mcprush-gateway-token-test';

const env = {
  JOURNEY_DEV_API_BASE: FALLBACK_DEV_API_BASE,
  JOURNEY_API_BASE: FALLBACK_MCP_API_BASE,
  JOURNEY_PRICE_API_BASE: 'https://price.journeyfoods.io',
  MCP_RESOURCE: 'https://mcp.journeyfoods.io/mcp',
  JOURNEY_PRICE_API_KEY: { async get() { return 'price-from-store'; } },
  JOURNEY_SUPPLIER_API_KEY: { async get() { return 'supplier-from-store'; } },
  MCPRUSH_TOKEN: TOKEN,
  MCPRUSH_JOURNEY_API_KEY: 'mcprush-journey-read-key',
  ACCOUNT_LEDGER: createMemoryLedgerNamespace(),
};

const init = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } } };
const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
const listPrices = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_price_series', arguments: {} } };
const ping = { jsonrpc: '2.0', id: 3, method: 'ping', params: {} };
const methods = [
  ['initialize', init],
  ['tools/list', listTools],
  ['tools/call', listPrices],
  ['ping', ping],
] as const;

afterEach(() => {
  Reflect.deleteProperty(globalThis, 'fetch');
  resetWorkerRuntimeForTests();
});

function installFetch() {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    if (url.includes('/api/v1/account')) {
      if (headers.get('x-api-key') !== KEY && !url.includes(`k=${KEY}`)) return new Response('{}', { status: 401 });
      return Response.json({ data: { companyId: 'co-strict', tier: 'explore', status: 'active' } });
    }
    if (url.includes('/api/v1/commodities')) return Response.json({ data: [{ symbol: 'COCOA', name: 'Cocoa', unit: 'index', currency: 'USD' }] });
    return new Response('{"error":"nf"}', { status: 404 });
  }) as typeof fetch;
}

function post(path: string, body: unknown, headers: Record<string, string> = {}) {
  return worker.fetch(new Request(`https://mcp.journeyfoods.io${path}`, {
    method: 'POST',
    headers: { ...MCP_HEADERS, ...headers },
    body: JSON.stringify(body),
  }), env);
}

describe('POST /mcp requires credentials for every JSON-RPC method', () => {
  const denied: Array<{ name: string; path: string; headers?: Record<string, string> }> = [
    { name: 'no credentials', path: '/mcp' },
    { name: 'empty x-api-key', path: '/mcp', headers: { 'x-api-key': '' } },
    { name: 'fake x-api-key', path: '/mcp', headers: { 'x-api-key': 'fake-key-test-123' } },
    { name: 'fake Bearer', path: '/mcp', headers: { Authorization: 'Bearer fake-token' } },
    { name: 'fake api_key query', path: '/mcp?api_key=fake-key-test-123' },
  ];

  for (const [method, body] of methods) {
    for (const cred of denied) {
      it(`returns 401 for ${method} with ${cred.name}`, async () => {
        installFetch();
        const res = await post(cred.path, body, cred.headers);
        expect(res.status).toBe(401);
        expect(res.headers.get('www-authenticate')).toContain('resource_metadata="https://mcp.journeyfoods.io/.well-known/oauth-protected-resource/mcp"');
        const payload = await res.json() as { result?: unknown; error?: { code?: number } };
        expect(payload.result).toBeUndefined();
        expect(payload.error?.code).toBe(-32001);
      });
    }
  }

  it('succeeds for initialize, tools/list, and tools/call with a verified x-api-key', async () => {
    installFetch();
    const hello = await post('/mcp', init, { 'x-api-key': KEY });
    expect(hello.status).toBe(200);
    expect(await hello.json()).toMatchObject({ result: { serverInfo: { title: 'Journey' } } });

    const listed = await post('/mcp', listTools, { 'x-api-key': KEY });
    expect(listed.status).toBe(200);
    const tools = ((await listed.json()) as { result?: { tools?: unknown[] } }).result?.tools ?? [];
    expect(tools.length).toBeGreaterThan(0);

    const prices = await post('/mcp', listPrices, { 'x-api-key': KEY });
    expect(prices.status).toBe(200);
    const priceBody = await prices.json() as { result?: { isError?: boolean; structuredContent?: { series?: { symbol: string }[] } } };
    expect(priceBody.result?.isError).toBeFalsy();
    expect(priceBody.result?.structuredContent?.series?.[0]?.symbol).toBe('COCOA');
  });
});

describe('POST /mcprush/mcp keeps x-mcprush-token authentication', () => {
  for (const [method, body] of methods) {
    it(`returns 401 for ${method} with no x-mcprush-token`, async () => {
      installFetch();
      const res = await post('/mcprush/mcp', body);
      expect(res.status).toBe(401);
    });

    it(`returns 401 for ${method} with a fake x-mcprush-token`, async () => {
      installFetch();
      const res = await post('/mcprush/mcp', body, { 'x-mcprush-token': 'fake-mcprush-token' });
      expect(res.status).toBe(401);
    });

    it(`returns 200 for ${method} with a valid x-mcprush-token`, async () => {
      installFetch();
      const res = await post('/mcprush/mcp', body, { 'x-mcprush-token': TOKEN });
      expect(res.status).toBe(200);
      const payload = await res.json() as { result?: unknown; error?: unknown };
      expect(payload.error).toBeUndefined();
      expect(payload.result).toBeTruthy();
    });
  }
});
