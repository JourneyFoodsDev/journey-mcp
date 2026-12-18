/**
 * Local staging demo for per-agent credentials.
 *
 * Run: npm run demo:agent-credentials
 *
 * The demo talks to the Worker fetch handler in this process. Upstream calls are stubbed
 * at upstream.example.test. It refuses any request to mcp.journeyfoods.io or another
 * Journey production host. Keys are generated in the test and are not printed.
 */
import { createHash } from 'node:crypto';
import { exportJWK, generateKeyPair, SignJWT, decodeJwt, type JWK } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import worker from '../worker/index.js';
import { createMemoryLedgerNamespace } from './memory-ledger.js';
import { bridgeSecretHash } from '../src/auth/agent-token.js';

const ORIGIN = 'https://staging.example.test';
const IDP = 'https://idp.example.test';
const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext;
const lines: string[] = [];
const hosts: string[] = [];
const note = (line: string) => {
  lines.push(line);
};

class MemoryKV {
  store = new Map<string, { value: string; expires?: number }>();
  async get(key: string) {
    const hit = this.store.get(key);
    if (!hit || (hit.expires && hit.expires < Date.now())) return null;
    return hit.value;
  }
  async put(key: string, value: string, opts?: { expirationTtl?: number }) {
    const expires = opts?.expirationTtl ? Date.now() + opts.expirationTtl * 1000 : undefined;
    this.store.set(key, { value, expires });
  }
  async delete(key: string) {
    this.store.delete(key);
  }
  async list() {
    return { keys: [...this.store.keys()].map((name) => ({ name })), list_complete: true, cursor: '' };
  }
}

let signingJwk: JWK;
let idpPrivate: CryptoKey;
let idpPublicJwk: JWK;
let otherPrivate: CryptoKey;
let demoEnv: Record<string, unknown>;

const idA = 'a'.repeat(24);
const idB = 'b'.repeat(24);

beforeAll(async () => {
  const idp = await generateKeyPair('ES256', { extractable: true });
  idpPrivate = idp.privateKey;
  idpPublicJwk = { ...(await exportJWK(idp.publicKey)), kid: 'idp-1', alg: 'ES256', use: 'sig' };
  otherPrivate = (await generateKeyPair('ES256', { extractable: true })).privateKey;
  const asKey = await generateKeyPair('ES256', { extractable: true });
  signingJwk = { ...(await exportJWK(asKey.privateKey)), kid: 'as-1', alg: 'ES256' };
  demoEnv = {
    MCP_RESOURCE: `${ORIGIN}/mcp`,
    JOURNEY_AGENT_ISSUER: ORIGIN,
    JOURNEY_AGENT_SIGNING_JWK: JSON.stringify(signingJwk),
    JOURNEY_TRUSTED_ASSERTION_ISSUERS: JSON.stringify([{ iss: IDP, jwks: { keys: [idpPublicJwk] } }]),
    JOURNEY_AGENT_POLICY: JSON.stringify({
      agents: [
        { iss: IDP, sub: 'agent/catalog', companyId: 'co-a', scopes: ['journey:suppliers:read'], tier: 'startup' },
        { iss: IDP, sub: 'agent/formulas', companyId: 'co-a', scopes: ['journey:products:read'], tier: 'startup' },
        { iss: IDP, sub: 'agent/other', companyId: 'co-b', scopes: ['journey:products:read'], tier: 'startup' },
      ],
      bridge: [{ id: 'bridge-1', companyId: 'co-a', scopes: ['journey:ingredients:read'], secretSha256: bridgeSecretHash('bridge-secret-demo'), tier: 'startup' }],
    }),
    JOURNEY_SUPPLIER_API_BASE_URL: 'https://upstream.example.test',
    JOURNEY_APP_API_BASE_URL: 'https://upstream.example.test',
    JOURNEY_API_BASE_URL: 'https://upstream.example.test',
    JOURNEY_PRICE_API_BASE_URL: 'https://upstream.example.test',
    JOURNEY_API_KEY: 'demo-dev-key',
    OAUTH_KV: new MemoryKV(),
    ACCOUNT_LEDGER: createMemoryLedgerNamespace(),
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    const host = new URL(url).hostname;
    hosts.push(host);
    if (host === 'mcp.journeyfoods.io' || host.endsWith('.journeyfoods.io') || host.endsWith('.workers.dev')) {
      throw new Error(`demo refused a call to ${host}`);
    }
    if (host !== 'upstream.example.test') throw new Error(`unexpected demo fetch ${url}`);
    if (url.includes('/api/v1/supplier/profiles')) {
      return Response.json({ data: [{ slug: 'acme', displayName: 'Acme Mills', country: 'US', categories: ['Food Ingredients'], certifications: [], ingredients: ['oats'] }] });
    }
    if (url.includes('/api/v1/product/product-list')) {
      return Response.json({ data: { data: [
        { _id: idA, name: 'Alpha Bar', companyId: 'co-a', status: 'active' },
        { _id: idB, name: 'Beta Bar', companyId: 'co-b', status: 'active' },
      ], total: 2 } });
    }
    if (url.includes('/product-detail/')) {
      const companyId = url.includes(idB) ? 'co-b' : 'co-a';
      return Response.json({ data: { name: companyId === 'co-b' ? 'Beta Bar' : 'Alpha Bar', companyId, status: 'active' } });
    }
    if (url.includes('/ingredients/search')) return Response.json({ data: [{ id: 'ing-oat', name: 'Oats' }] });
    if (url.includes('/api/v1/account')) return new Response('{}', { status: 404 });
    throw new Error(`unexpected demo fetch ${url}`);
  }) as typeof fetch;
});

afterAll(() => {
  if (process.env.AGENT_CREDENTIALS_DEMO === '1') {
    console.log(['', 'Local agent-credential demo (in-process, generated keys, no production host)', ...lines, ''].join('\n'));
  }
  Reflect.deleteProperty(globalThis, 'fetch');
});

async function wag(over: { sub?: string; aud?: string; scope?: string; typ?: string; jti?: string; exp?: number; iat?: number; key?: CryptoKey; iss?: string }) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({ scope: over.scope ?? 'journey:suppliers:read' })
    .setProtectedHeader({ alg: 'ES256', typ: over.typ ?? 'oauth-wag+jwt', kid: 'idp-1' })
    .setIssuer(over.iss ?? IDP)
    .setSubject(over.sub ?? 'agent/catalog')
    .setAudience(over.aud ?? ORIGIN)
    .setIssuedAt(over.iat ?? now)
    .setExpirationTime(over.exp ?? now + 120)
    .setJti(over.jti ?? `jti-${createHash('sha256').update(`${over.sub ?? 'catalog'}-${over.typ ?? ''}-${now}`).digest('hex').slice(0, 16)}`)
    .sign(over.key ?? idpPrivate);
}

async function postToken(fields: Record<string, string>) {
  const res = await worker.fetch(new Request(`${ORIGIN}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields),
  }), demoEnv, ctx);
  return { status: res.status, json: await res.json() as Record<string, string> };
}

async function mcp(headers: Record<string, string>, method: string, params: unknown) {
  const res = await worker.fetch(new Request(`${ORIGIN}/mcp`, {
    method: 'POST',
    headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  }), demoEnv, ctx);
  return { status: res.status, body: await res.json() as { result?: { isError?: boolean; tools?: unknown[]; structuredContent?: any; content?: { text: string }[] } } };
}

function toolJson(body: { result?: { structuredContent?: any; content?: { text: string }[] } }) {
  if (body.result?.structuredContent) return body.result.structuredContent;
  const text = body.result?.content?.[0]?.text;
  return text ? JSON.parse(text) : {};
}

describe('worker agent credentials', () => {
  it('exchanges a valid assertion and enforces the granted scope', async () => {
    const tok = await postToken({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await wag({ jti: 'demo-ok', scope: 'journey:suppliers:read journey:products:read' }), resource: `${ORIGIN}/mcp` });
    expect(tok.status).toBe(200);
    expect(tok.json.token_type).toBe('Bearer');
    expect(Number(tok.json.expires_in)).toBeLessThanOrEqual(180);
    expect(tok.json.scope).toBe('journey:suppliers:read');
    expect(tok.json.access_token.includes(String(signingJwk.d))).toBe(false);
    const claims = decodeJwt(tok.json.access_token);
    note(`valid assertion -> token sub=${claims.sub} company=${claims.journey_company_id} scope=${tok.json.scope} expires_in=${tok.json.expires_in}`);

    const suppliers = await mcp({ authorization: `Bearer ${tok.json.access_token}` }, 'tools/call', { name: 'search_suppliers', arguments: { query: 'oats' } });
    expect(suppliers.status).toBe(200);
    expect(toolJson(suppliers.body).suppliers[0].name).toBe('Acme Mills');
    note('  search_suppliers -> Acme Mills');

    const products = await mcp({ authorization: `Bearer ${tok.json.access_token}` }, 'tools/call', { name: 'search_products', arguments: { limit: 5 } });
    expect(products.body.result?.isError).toBe(true);
    expect(toolJson(products.body).error).toBe('insufficient_scope');
    note('  search_products -> insufficient_scope');
  });

  it('keeps company data on the agent company and shares the catalog', async () => {
    const formulas = await postToken({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await wag({ sub: 'agent/formulas', scope: 'journey:products:read', jti: 'demo-formulas' }) });
    const other = await postToken({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await wag({ sub: 'agent/other', scope: 'journey:products:read', jti: 'demo-other' }) });
    expect(formulas.status).toBe(200);
    expect(other.status).toBe(200);
    const listA = await mcp({ authorization: `Bearer ${formulas.json.access_token}` }, 'tools/call', { name: 'search_products', arguments: { limit: 10 } });
    const listB = await mcp({ authorization: `Bearer ${other.json.access_token}` }, 'tools/call', { name: 'search_products', arguments: { limit: 10 } });
    expect(toolJson(listA.body).products.map((p: { name: string }) => p.name)).toEqual(['Alpha Bar']);
    expect(toolJson(listB.body).products.map((p: { name: string }) => p.name)).toEqual(['Beta Bar']);
    const hidden = await mcp({ authorization: `Bearer ${formulas.json.access_token}` }, 'tools/call', { name: 'get_product', arguments: { product_id: idB } });
    expect(hidden.body.result?.isError).toBe(true);
    expect(JSON.stringify(hidden.body)).not.toContain('Beta');
    note('company isolation: co-a -> Alpha Bar; co-b -> Beta Bar; co-a get co-b product -> not_found');
  });

  it('rejects the assertion failure cases', async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases: Array<[string, Record<string, string>]> = [
      ['wrong issuer', { assertion: await wag({ iss: 'https://evil.example.test', key: otherPrivate, jti: 'demo-iss' }) }],
      ['bad signature', { assertion: await wag({ key: otherPrivate, jti: 'demo-sig' }) }],
      ['wrong typ', { assertion: await wag({ typ: 'JWT', jti: 'demo-typ' }) }],
      ['wrong audience', { assertion: await wag({ aud: 'https://other.example.test', jti: 'demo-aud' }) }],
      ['expired', { assertion: await wag({ iat: now - 300, exp: now - 120, jti: 'demo-exp' }) }],
    ];
    for (const [label, fields] of cases) {
      const res = await postToken({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', ...fields });
      expect(res.status, label).toBe(400);
      expect(res.json.error, label).toBe('invalid_grant');
      note(`${label} -> ${res.json.error}`);
    }
    const jwt = await wag({ jti: 'demo-replay' });
    expect((await postToken({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt })).status).toBe(200);
    const replay = await postToken({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt });
    expect(replay.status).toBe(400);
    expect(replay.json.error).toBe('invalid_grant');
    expect(replay.json.error_description.toLowerCase()).toContain('replay');
    note('replayed jti -> invalid_grant');
  });

  it('issues a bridge token for a registered agent and keeps x-api-key working', async () => {
    const bridge = await postToken({ grant_type: 'urn:journeyfoods:oauth:grant-type:agent-bridge', agent_id: 'bridge-1', agent_secret: 'bridge-secret-demo', scope: 'journey:ingredients:read' });
    expect(bridge.status).toBe(200);
    expect(bridge.json.scope).toBe('journey:ingredients:read');
    const ingredients = await mcp({ authorization: `Bearer ${bridge.json.access_token}` }, 'tools/call', { name: 'search_ingredients', arguments: { query: 'oat' } });
    expect(toolJson(ingredients.body).ingredients[0].name).toBe('Oats');
    note('bridge agent -> token scope=journey:ingredients:read; search_ingredients -> Oats');

    const key = await mcp({ 'x-api-key': 'claude-code-key' }, 'tools/list', {});
    expect(key.status).toBe(200);
    expect(key.body.result?.tools?.length).toBe(10);
    const root = await worker.fetch(new Request(`${ORIGIN}/`), demoEnv, ctx);
    const info = await root.json() as { name?: string; auth?: string[] };
    expect(info).toMatchObject({ name: 'Journey AI', auth: ['api_key', 'oauth'] });
    expect(JSON.stringify(info)).not.toContain('wag');
    note('x-api-key tools/list -> 200 (10 tools); info page unchanged');
    expect(hosts.every((host) => host === 'upstream.example.test')).toBe(true);
    note(`upstream hosts contacted: ${[...new Set(hosts)].join(', ') || 'none'}`);
  });
});
