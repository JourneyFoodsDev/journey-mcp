import { describe, it, expect, beforeAll } from 'vitest';
import request from 'supertest';
import { generateKeyPair, SignJWT, exportJWK, createLocalJWKSet } from 'jose';
import { createHttpApp } from '../src/http.js';
import { loadConfig } from '../src/config.js';
import { silentLogger, createLogger } from '../src/logger.js';
import { PolicyEnforcer } from '../src/policy/enforcer.js';
import { DEFAULT_POLICY } from '../src/policy/policy.js';
import { MemoryUsageStore } from '../src/policy/usage-store.js';
import { ApiKeyResolver } from '../src/auth/api-key.js';
import { JwtVerifier, IntrospectionVerifier } from '../src/auth/oauth.js';
import { MockData } from './helpers.js';

const RESOURCE = 'https://mcp.example.test/mcp';
const ISSUER = 'https://auth.example.test';
const cfg = loadConfig({ MCP_RESOURCE_URL: RESOURCE, OAUTH_ISSUER: ISSUER, OAUTH_JWKS_URL: 'https://auth.example.test/jwks' });
const MCP_HEADERS = { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' };
const listTools = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
const init = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } } };
const callSupplier = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_supplier', arguments: { supplier_id: 's1' } } };

let sign: (claims: Record<string, unknown>, aud?: string) => Promise<string>;
let app: ReturnType<typeof createHttpApp>;

beforeAll(async () => {
  const { publicKey, privateKey } = await generateKeyPair('ES256');
  const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256' };
  const jwks = createLocalJWKSet({ keys: [jwk] });
  sign = (claims, aud = RESOURCE) => new SignJWT(claims).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setIssuer(ISSUER).setAudience(aud).setSubject('user-1').setExpirationTime('5m').sign(privateKey);
  const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    if (headers.get('x-api-key') === 'local-test-key') {
      return new Response(JSON.stringify({ data: { companyId: 'co-local', tier: 'startup', status: 'active' } }), { status: 200 });
    }
    return new Response('{}', { status: 401 });
  }) as typeof fetch;
  app = createHttpApp({
    cfg,
    log: silentLogger,
    data: new MockData(),
    enforcer: new PolicyEnforcer(DEFAULT_POLICY, new MemoryUsageStore()),
    verifier: new JwtVerifier(cfg.oauth, RESOURCE, jwks as never),
    keys: new ApiKeyResolver(undefined, silentLogger, fetchImpl, 60_000, 'https://price.example.test'),
  });
});

describe('remote server auth (MCP authorization spec)', () => {
  it('serves the server card with website, privacy and terms', async () => {
    const r = await request(app).get('/.well-known/mcp/server-card.json');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      serverInfo: { name: 'journey-ai', title: 'Journey', version: '0.2.2' },
      websiteUrl: 'https://journeyfoods.io',
      privacyPolicyUrl: 'https://www.journeyfoods.io/privacy-policy',
      termsOfServiceUrl: 'https://www.journeyfoods.io/terms-and-conditions',
    });
    expect(r.body.description).toContain('commodity and novel ingredient prices');
    expect(r.body.icons[0].src).toBe('https://www.journeyfoods.io/images/journey-logo.png');
  });
  it('serves RFC 9728 protected resource metadata', async () => {
    const r = await request(app).get('/.well-known/oauth-protected-resource/mcp');
    expect(r.body).toMatchObject({ resource: RESOURCE, authorization_servers: [ISSUER], scopes_supported: ['journey:read'], resource_name: 'Journey' });
  });
  it('returns 404 for the OpenAI challenge when the token is unset', async () => {
    const previous = process.env.OPENAI_APPS_CHALLENGE_TOKEN;
    delete process.env.OPENAI_APPS_CHALLENGE_TOKEN;
    const r = await request(app).get('/.well-known/openai-apps-challenge');
    expect(r.status).toBe(404);
    if (previous === undefined) delete process.env.OPENAI_APPS_CHALLENGE_TOKEN;
    else process.env.OPENAI_APPS_CHALLENGE_TOKEN = previous;
  });
  it('returns 401 for initialize, tools/list, and tools/call without valid credentials', async () => {
    const methods = [init, listTools, callSupplier];
    const cases: Array<{ headers?: Record<string, string>; query?: string }> = [
      {},
      { headers: { 'x-api-key': '' } },
      { headers: { 'x-api-key': 'fake-key-test-123' } },
      { headers: { Authorization: 'Bearer fake-token' } },
      { query: '?api_key=fake-key-test-123' },
    ];
    for (const body of methods) {
      for (const c of cases) {
        const req = request(app).post(`/mcp${c.query ?? ''}`).set(MCP_HEADERS);
        if (c.headers) req.set(c.headers);
        const denied = await req.send(body);
        expect(denied.status).toBe(401);
        expect(denied.headers['www-authenticate']).toContain('resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource/mcp"');
        expect(JSON.stringify(denied.body)).not.toContain('s1');
        expect(denied.body.result).toBeUndefined();
      }
    }
  });
  it('accepts a verified x-api-key for initialize and tools/list', async () => {
    const hello = await request(app).post('/mcp').set(MCP_HEADERS).set('x-api-key', 'local-test-key').send(init);
    expect(hello.status).toBe(200);
    expect(hello.body.result.serverInfo.title).toBe('Journey');
    const listed = await request(app).post('/mcp').set(MCP_HEADERS).set('x-api-key', 'local-test-key').send(listTools);
    expect(listed.status).toBe(200);
    expect(listed.body.result.tools).toHaveLength(12);
  });
  it('accepts a valid OAuth token for this resource and lists tools', async () => {
    const token = await sign({ scope: 'journey:read offline_access', journey_account_id: 'c-42', journey_tier: 'startup', journey_status: 'active' });
    const r = await request(app).post('/mcp').set(MCP_HEADERS).set('Authorization', `Bearer ${token}`).send(listTools);
    expect(r.status).toBe(200);
    expect(r.body.result.tools).toHaveLength(12);
    const call = await request(app).post('/mcp').set(MCP_HEADERS).set('Authorization', `Bearer ${token}`).send(callSupplier);
    expect(call.status).toBe(200);
    expect(call.body.result.structuredContent.supplier.id).toBe('s1');
  });
  it('rejects tokens issued for another resource (audience binding)', async () => {
    const token = await sign({ scope: 'journey:read' }, 'https://other.example.test/mcp');
    const r = await request(app).post('/mcp').set(MCP_HEADERS).set('Authorization', `Bearer ${token}`).send(callSupplier);
    expect(r.status).toBe(401);
    expect(r.headers['www-authenticate']).toContain('error="invalid_token"');
    expect(JSON.stringify(r.body)).not.toContain('s1');
  });
  it('rejects tokens without the journey:read scope with 403 insufficient_scope', async () => {
    const token = await sign({ scope: 'profile' });
    const r = await request(app).post('/mcp').set(MCP_HEADERS).set('Authorization', `Bearer ${token}`).send(callSupplier);
    expect(r.status).toBe(403);
    expect(r.headers['www-authenticate']).toContain('insufficient_scope');
  });
  it('accepts a verified x-api-key and calls a tool', async () => {
    const r = await request(app).post('/mcp').set(MCP_HEADERS).set('x-api-key', 'local-test-key').send(callSupplier);
    expect(r.status).toBe(200);
    expect(r.body.result.structuredContent.supplier.id).toBe('s1');
  });
  it('rejects a made-up x-api-key before any data is returned', async () => {
    const r = await request(app).post('/mcp').set(MCP_HEADERS).set('x-api-key', 'fake-key-test-123').send(callSupplier);
    expect(r.status).toBe(401);
    expect(JSON.stringify(r.body)).not.toContain('s1');
  });
  it('rejects GET on the stateless endpoint', async () => {
    const r = await request(app).get('/mcp');
    expect(r.status).toBe(405);
  });
});

describe('introspection verifier', () => {
  const fetchWith = (body: unknown) => (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
  const ocfg = { ...cfg.oauth, introspectionUrl: 'https://auth.example.test/introspect' };
  it('maps an active token to the account and tier', async () => {
    const v = new IntrospectionVerifier(ocfg, RESOURCE, fetchWith({ active: true, aud: RESOURCE, iss: ISSUER, sub: 'u', journey_account_id: 'c-1', journey_tier: 'enterprise', scope: 'journey:read' }));
    expect(await v.verify('t')).toMatchObject({ id: 'acct:c-1', tier: 'enterprise', authMethod: 'oauth', companyId: 'c-1', userId: 'u' });
  });
  it('rejects inactive tokens and wrong audiences', async () => {
    await expect(new IntrospectionVerifier(ocfg, RESOURCE, fetchWith({ active: false })).verify('t')).rejects.toThrow(/not active/);
    await expect(new IntrospectionVerifier(ocfg, RESOURCE, fetchWith({ active: true, aud: 'https://x', scope: 'journey:read' })).verify('t')).rejects.toThrow(/not issued/);
  });
});

describe('api key resolver', () => {
  it('reads account and tier from the Journey lookup endpoint', async () => {
    const f = (async () => new Response(JSON.stringify({ account_id: 'c-9', tier: 'pro' }), { status: 200 })) as unknown as typeof fetch;
    const a = await new ApiKeyResolver('https://lookup.example.test', silentLogger, f).resolve('lookup-key');
    expect(a).toMatchObject({ id: 'acct:c-9', tier: 'pro' });
  });
  it('uses the price-feed company id so a second key does not reset the account', async () => {
    const calls: string[] = [];
    const f = (async (input: URL | string) => {
      calls.push(String(input));
      const key = new URL(String(input)).searchParams.get('k');
      return new Response(JSON.stringify({ data: { companyId: 'co-77', accountId: 'acct-9', userId: 'user-3', tier: 'growth', status: 'active' } }), { status: 200, headers: key ? {} : {} });
    }) as unknown as typeof fetch;
    const resolver = new ApiKeyResolver(undefined, silentLogger, f, 60_000, 'https://price.example.test');
    const a = await resolver.resolve('price-key-1');
    const b = await resolver.resolve('price-key-2');
    expect(a).toMatchObject({ id: 'acct:co-77', companyId: 'co-77', userId: 'user-3', tier: 'growth', status: 'active' });
    expect(b.id).toBe(a.id);
    expect(a.id).not.toMatch(/^key:/);
    expect(calls.every((u) => u.endsWith('/api/v1/account'))).toBe(true);
  });
  it('does not treat a key-status payload as a stable account id', async () => {
    const f = (async () => new Response(JSON.stringify({ id: 'key_123', status: 'trialing', callLimit: 100, callsUsed: 1 }), { status: 200 })) as unknown as typeof fetch;
    const a = await new ApiKeyResolver(undefined, silentLogger, f, 60_000, 'https://price.example.test').resolve('trial-key');
    expect(a.id).toMatch(/^key:[0-9a-f]{16}$/);
    expect(a.companyId).toBeUndefined();
    expect(a.status).toBe('trialing');
  });
  it('fails closed when no verifier is configured', async () => {
    await expect(new ApiKeyResolver(undefined, silentLogger).resolve('not-configured-key')).rejects.toMatchObject({ status: 503, code: 'account_lookup_failed' });
  });
  it('rejects a malformed key before calling upstream', async () => {
    const fetchImpl = (async () => {
      throw new Error('should not be called');
    }) as typeof fetch;
    await expect(new ApiKeyResolver(undefined, silentLogger, fetchImpl, 60_000, 'https://price.example.test').resolve('nope')).rejects.toMatchObject({ status: 401 });
  });
  it('rejects revoked keys', async () => {
    const f = (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch;
    await expect(new ApiKeyResolver('https://lookup.example.test', silentLogger, f).resolve('revoked-key')).rejects.toThrow(/invalid or revoked/);
  });
});

describe('logging', () => {
  it('redacts secret-looking fields', () => {
    const lines: string[] = [];
    createLogger('info', (l) => lines.push(l)).info('x', { apiKey: 'abc', nested: { authorization: 'Bearer t' }, tool: 'get_supplier' });
    expect(lines[0]).not.toContain('abc');
    expect(lines[0]).not.toContain('Bearer t');
    expect(lines[0]).toContain('get_supplier');
  });
});
