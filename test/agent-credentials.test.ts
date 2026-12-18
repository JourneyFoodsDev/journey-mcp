import { generateKeyPair, exportJWK, SignJWT, decodeJwt, type CryptoKey, type JWK } from 'jose';
import { beforeAll, describe, expect, it } from 'vitest';
import { bridgeSecretHash, clearIssuerKeyCache, exchangeAgentGrant, MemoryReplayStore, verifyAgentAccessToken, type AgentTokenConfig } from '../src/auth/agent-token.js';
import type { AgentDirectory } from '../src/auth/agent-policy.js';
import { createMcpServer } from '../src/server.js';
import { loadConfig } from '../src/config.js';
import { RestJourneyData } from '../src/api/rest-adapter.js';
import { silentLogger } from '../src/logger.js';
import { PolicyEnforcer } from '../src/policy/enforcer.js';
import { DEFAULT_POLICY } from '../src/policy/policy.js';
import { MemoryUsageStore } from '../src/policy/usage-store.js';
import type { Account } from '../src/auth/account.js';
import type { UsageEvent } from '../src/telemetry/usage-events.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { account, connect, type MockData } from './helpers.js';

const IDP = 'https://idp.example.test';
const AS = 'https://as.example.test';
const TOKEN_URL = 'https://as.example.test/token';
const RESOURCE = 'https://as.example.test/mcp';
const NOW = 1_800_000_000;

let idpPrivate: CryptoKey;
let otherPrivate: CryptoKey;
let idpPublicJwk: JWK;
let signingJwk: JWK;

beforeAll(async () => {
  const idp = await generateKeyPair('ES256', { extractable: true });
  idpPrivate = idp.privateKey;
  idpPublicJwk = { ...(await exportJWK(idp.publicKey)), kid: 'idp-1', alg: 'ES256', use: 'sig' };
  otherPrivate = (await generateKeyPair('ES256', { extractable: true })).privateKey;
  const asKey = await generateKeyPair('ES256', { extractable: true });
  signingJwk = { ...(await exportJWK(asKey.privateKey)), kid: 'as-1', alg: 'ES256' };
});

function directory(over: Partial<AgentDirectory> = {}): AgentDirectory {
  return {
    issuers: [{ iss: IDP, jwks: { keys: [idpPublicJwk] } }],
    agents: [
      { iss: IDP, sub: 'agent/catalog', companyId: 'co-a', scopes: ['journey:suppliers:read', 'journey:prices:read'], tier: 'startup' },
      { iss: IDP, sub: 'agent/formulas', companyId: 'co-a', scopes: ['journey:products:read', 'journey:labs:read'] },
      { iss: IDP, sub: 'agent/other', companyId: 'co-b', scopes: ['journey:products:read', 'journey:suppliers:read'] },
    ],
    bridge: [{ id: 'bridge-1', companyId: 'co-a', scopes: ['journey:ingredients:read'], secretSha256: bridgeSecretHash('bridge-secret-demo'), tier: 'startup' }],
    ...over,
  };
}

function config(replay = new MemoryReplayStore(() => NOW), over: Partial<AgentTokenConfig> = {}): AgentTokenConfig {
  return { issuer: AS, tokenEndpoint: TOKEN_URL, resource: RESOURCE, directory: directory(), signingJwk, now: () => NOW, replay, ...over };
}

async function assertion(over: {
  iss?: string; sub?: string; aud?: string; exp?: number; iat?: number; nbf?: number; jti?: string;
  scope?: string | null; typ?: string; key?: CryptoKey; extra?: Record<string, unknown>; alg?: string;
} = {}) {
  const iat = over.iat ?? NOW;
  const exp = over.exp ?? iat + 120;
  const claims: Record<string, unknown> = { ...(over.extra ?? {}) };
  if (over.scope !== null) claims.scope = over.scope ?? 'journey:suppliers:read';
  let builder = new SignJWT(claims)
    .setProtectedHeader({ alg: over.alg ?? 'ES256', typ: over.typ ?? 'oauth-wag+jwt', kid: 'idp-1' })
    .setIssuer(over.iss ?? IDP)
    .setSubject(over.sub ?? 'agent/catalog')
    .setAudience(over.aud ?? AS)
    .setIssuedAt(iat)
    .setExpirationTime(exp)
    .setJti(over.jti ?? `jti-${iat}-${over.sub ?? 'catalog'}`);
  if (over.nbf !== undefined) builder = builder.setNotBefore(over.nbf);
  return builder.sign(over.key ?? idpPrivate);
}

function form(fields: Record<string, string>) {
  return new URLSearchParams(fields);
}

const idA = 'a'.repeat(24);
const idB = 'b'.repeat(24);

function agentAccount(companyId: string, scopes: string[], sub: string): Account {
  return { id: `acct:${companyId}`, companyId, tier: 'startup', authMethod: 'agent', scopes, agent: { iss: IDP, sub } };
}

describe('workload assertion grant', () => {
  it('issues a short-lived token for the intersection of the assertion and the agent policy', async () => {
    const replay = new MemoryReplayStore(() => NOW);
    const assertionJwt = await assertion({ scope: 'journey:suppliers:read journey:products:read', jti: 'ok-1', extra: { journey_company_id: 'co-victim', journey_user_id: 'customer-99', nickname: 'not-used' } });
    const result = await exchangeAgentGrant(form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: assertionJwt, resource: RESOURCE }), config(replay));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body.token_type).toBe('Bearer');
    expect(result.body.expires_in).toBeLessThanOrEqual(180);
    expect(result.body.scope).toBe('journey:suppliers:read');
    expect(result.body.access_token.includes(String(signingJwk.d))).toBe(false);
    expect(JSON.stringify(result.body)).not.toContain('co-victim');
    expect(JSON.stringify(result.body)).not.toContain('customer-99');
    expect(JSON.stringify(result.body)).not.toContain('bridge-secret');
    const claims = decodeJwt(result.body.access_token);
    expect(claims.journey_company_id).toBe('co-a');
    expect(claims.sub).toBe('agent/catalog');
    expect(claims.agent_iss).toBe(IDP);
    expect(claims.aud).toBe(RESOURCE);
    const account = await verifyAgentAccessToken(result.body.access_token, config(replay));
    expect(account).toMatchObject({ id: 'acct:co-a', companyId: 'co-a', userId: 'agent/catalog', authMethod: 'agent', scopes: ['journey:suppliers:read'], agent: { iss: IDP, sub: 'agent/catalog' } });
    expect(account.upstreamApiKey).toBeUndefined();
    expect(account.appToken).toBeUndefined();
  });

  it('accepts the token endpoint as the assertion audience and grants policy scopes when none are requested', async () => {
    const result = await exchangeAgentGrant(form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await assertion({ aud: TOKEN_URL, scope: null, jti: 'aud-token' }) }), config());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.body.scope).toBe('journey:suppliers:read journey:prices:read');
  });

  it('rejects an unknown issuer, a bad signature, the wrong typ, the wrong audience, an expired assertion, and a replayed jti', async () => {
    const cases: Array<[string, () => Promise<string>, string]> = [
      ['wrong issuer', () => assertion({ iss: 'https://evil.example.test', key: otherPrivate, jti: 'bad-iss' }), 'administrator'],
      ['bad signature', () => assertion({ key: otherPrivate, jti: 'bad-sig' }), 'sign'],
      ['wrong typ', () => assertion({ typ: 'JWT', jti: 'bad-typ' }), 'oauth-wag+jwt'],
      ['wrong audience', () => assertion({ aud: 'https://other.example.test', jti: 'bad-aud' }), 'address'],
      ['expired', () => assertion({ iat: NOW - 200, exp: NOW - 120, jti: 'expired' }), 'expired'],
    ];
    for (const [label, mint, detail] of cases) {
      const result = await exchangeAgentGrant(form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await mint() }), config());
      expect(result.ok, label).toBe(false);
      if (result.ok) continue;
      expect(result.error, label).toBe('invalid_grant');
      expect(result.error_description.toLowerCase(), label).toContain(detail);
    }
    const replay = new MemoryReplayStore(() => NOW);
    const jwt = await assertion({ jti: 'replay-me' });
    const body = form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt });
    expect((await exchangeAgentGrant(body, config(replay))).ok).toBe(true);
    const again = await exchangeAgentGrant(body, config(replay));
    expect(again.ok).toBe(false);
    if (!again.ok) expect(again.error_description.toLowerCase()).toContain('replay');
  });

  it('rejects a future nbf, a future iat, and an assertion that lives too long', async () => {
    const nbf = await exchangeAgentGrant(form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await assertion({ nbf: NOW + 300, exp: NOW + 400, jti: 'nbf' }) }), config());
    const iat = await exchangeAgentGrant(form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await assertion({ iat: NOW + 120, exp: NOW + 200, jti: 'future-iat' }) }), config());
    const long = await exchangeAgentGrant(form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await assertion({ iat: NOW - 30, exp: NOW + 900, jti: 'long' }) }), config());
    for (const result of [nbf, iat, long]) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toBe('invalid_grant');
    }
  });

  it('rejects an agent the policy does not list and a scope the policy does not allow', async () => {
    const unknown = await exchangeAgentGrant(form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await assertion({ sub: 'agent/stranger', jti: 'stranger' }) }), config());
    const scope = await exchangeAgentGrant(form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await assertion({ scope: 'journey:products:read', jti: 'scope' }) }), config());
    expect(unknown.ok).toBe(false);
    expect(scope.ok).toBe(false);
    if (!unknown.ok) expect(unknown.error_description.toLowerCase()).toContain('administrator');
    if (!scope.ok) expect(scope.error).toBe('invalid_scope');
  });

  it('refuses an HS256 signing key, so a shared symmetric secret cannot mint agent tokens', async () => {
    const result = await exchangeAgentGrant(
      form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await assertion({ jti: 'hs256-key' }) }),
      config(new MemoryReplayStore(() => NOW), { signingJwk: { kty: 'oct', k: 'c2hhcmVk', alg: 'HS256' } }),
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toBe('server_error');
  });

  it('rejects the wrong resource and refuses an RS256 assertion before trusting it', async () => {
    const target = await exchangeAgentGrant(form({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: await assertion({ jti: 'target' }),
      resource: 'https://other.example.test/mcp',
    }), config());
    expect(target.ok).toBe(false);
    if (!target.ok) expect(target.error).toBe('invalid_target');
    const rsa = await generateKeyPair('RS256', { extractable: true });
    const rsJwt = await new SignJWT({ scope: 'journey:suppliers:read' })
      .setProtectedHeader({ alg: 'RS256', typ: 'oauth-wag+jwt' })
      .setIssuer(IDP)
      .setSubject('agent/catalog')
      .setAudience(AS)
      .setIssuedAt(NOW)
      .setExpirationTime(NOW + 60)
      .setJti('rs256')
      .sign(rsa.privateKey);
    const alg = await exchangeAgentGrant(form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: rsJwt }), config());
    expect(alg.ok).toBe(false);
    if (!alg.ok) expect(alg.error_description).toContain('ES256');
  });

  it('loads issuer keys from metadata whose issuer matches, and rejects metadata that does not', async () => {
    clearIssuerKeyCache();
    const calls: string[] = [];
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url.includes('/.well-known/oauth-authorization-server')) return Response.json({ issuer: IDP, jwks_uri: 'https://idp.example.test/jwks.json' });
      if (url.endsWith('/jwks.json')) return Response.json({ keys: [idpPublicJwk] });
      return new Response('no', { status: 404 });
    }) as typeof fetch;
    const result = await exchangeAgentGrant(
      form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await assertion({ jti: 'meta' }) }),
      config(new MemoryReplayStore(() => NOW), { directory: { ...directory(), issuers: [{ iss: IDP }] }, fetchImpl }),
    );
    expect(result.ok).toBe(true);
    expect(calls.some((u) => u.endsWith('/jwks.json'))).toBe(true);

    clearIssuerKeyCache();
    const jwksCalls: string[] = [];
    const mismatch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      jwksCalls.push(url);
      if (url.includes('/.well-known/')) return Response.json({ issuer: 'https://evil.example.test', jwks_uri: 'https://idp.example.test/jwks.json' });
      return new Response('no', { status: 404 });
    }) as typeof fetch;
    const rejected = await exchangeAgentGrant(
      form({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: await assertion({ jti: 'meta-bad' }) }),
      config(new MemoryReplayStore(() => NOW), { directory: { ...directory(), issuers: [{ iss: IDP }] }, fetchImpl: mismatch }),
    );
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error).toBe('invalid_grant');
    expect(jwksCalls.some((u) => u.endsWith('/jwks.json'))).toBe(false);
  });

  it('exchanges a registered agent secret for the same kind of token and rejects a wrong secret', async () => {
    const ok = await exchangeAgentGrant(form({
      grant_type: 'urn:journeyfoods:oauth:grant-type:agent-bridge',
      agent_id: 'bridge-1',
      agent_secret: 'bridge-secret-demo',
      scope: 'journey:ingredients:read journey:suppliers:read',
    }), config());
    expect(ok.ok).toBe(true);
    if (!ok.ok) return;
    expect(ok.body.scope).toBe('journey:ingredients:read');
    expect(ok.body.expires_in).toBe(180);
    expect(decodeJwt(ok.body.access_token).agent_iss).toBe('urn:journeyfoods:agent-bridge');
    const bad = await exchangeAgentGrant(form({ grant_type: 'urn:journeyfoods:oauth:grant-type:agent-bridge', agent_id: 'bridge-1', agent_secret: 'nope' }), config());
    const missing = await exchangeAgentGrant(form({ grant_type: 'urn:journeyfoods:oauth:grant-type:agent-bridge', agent_id: 'nobody', agent_secret: 'bridge-secret-demo' }), config());
    expect(bad.ok).toBe(false);
    expect(missing.ok).toBe(false);
    if (!bad.ok && !missing.ok) expect(bad.error_description).toBe(missing.error_description);
  });
});

describe('scope enforcement and company isolation', () => {
  it('lets an API key call every read tool and blocks an agent outside its scopes', async () => {
    const open = await connect();
    const suppliers = await open.call('search_suppliers', { query: 'pea', limit: 2 });
    expect(suppliers.isError).toBeFalsy();
    expect(suppliers.json.suppliers.length).toBeGreaterThan(0);

    const { call, data } = await connect({ account: agentAccount('co-a', ['journey:prices:read'], 'agent/prices') });
    data.calls.length = 0;
    const denied = await call('search_suppliers', { query: 'pea' });
    expect(denied.isError).toBe(true);
    expect(denied.json.error).toBe('insufficient_scope');
    expect(data.calls).toEqual([]);
    const price = await call('get_ingredient_price', { ingredient: 'cocoa' });
    expect(price.isError).toBeFalsy();
    expect(price.json.price.symbol).toBe('COCOA');
  });

  it('attributes usage to the agent and keeps the company as the allowance bucket', async () => {
    const events: UsageEvent[] = [];
    const data = (await connect()).data;
    const server = createMcpServer({
      account: agentAccount('co-a', ['journey:suppliers:read'], 'agent/catalog'),
      data,
      enforcer: new PolicyEnforcer(DEFAULT_POLICY, new MemoryUsageStore()),
      log: silentLogger,
      usage: { emit: (e) => void events.push(e) },
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'catalog', version: '0' });
    await Promise.all([server.connect(a), client.connect(b)]);
    await client.callTool({ name: 'get_supplier', arguments: { supplier_id: 's1' } });
    expect(events[0]).toMatchObject({ account: 'acct:co-a', auth: 'agent', agent: `${IDP} agent/catalog`, tool: 'get_supplier', outcome: 'ok' });
  });

  it('shows each agent the shared catalog and only its own company products and labs', async () => {
    const seed = (data: MockData) => {
      data.products.clear();
      data.products.set(idA, { id: idA, name: 'Alpha Bar', company_id: 'co-a', status: 'active' });
      data.products.set(idB, { id: idB, name: 'Beta Bar', company_id: 'co-b', status: 'active' });
      data.products.set('c'.repeat(24), { id: 'c'.repeat(24), name: 'Unowned Bar', status: 'active' });
    };
    const a = await connect({ account: agentAccount('co-a', ['journey:products:read', 'journey:suppliers:read', 'journey:labs:read'], 'agent/formulas') });
    const b = await connect({ account: agentAccount('co-b', ['journey:products:read', 'journey:suppliers:read', 'journey:labs:read'], 'agent/other'), data: a.data });
    seed(a.data);

    const sharedA = await a.call('get_supplier', { supplier_id: 's1' });
    const sharedB = await b.call('get_supplier', { supplier_id: 's1' });
    expect(sharedA.json.supplier.id).toBe('s1');
    expect(sharedB.json.supplier.id).toBe('s1');

    const listA = await a.call('search_products', { limit: 10 });
    const listB = await b.call('search_products', { limit: 10 });
    expect(listA.json.products.map((p: { name: string }) => p.name)).toEqual(['Alpha Bar']);
    expect(listB.json.products.map((p: { name: string }) => p.name)).toEqual(['Beta Bar']);
    expect(JSON.stringify(listA.json)).not.toContain('Beta');
    expect(JSON.stringify(listB.json)).not.toContain('Alpha');
    expect(JSON.stringify(listA.json)).not.toContain('Unowned');

    const hidden = await a.call('get_product', { product_id: idB });
    expect(hidden.isError).toBe(true);
    expect(hidden.json.error).toBe('not_found');
    expect(JSON.stringify(hidden.json)).not.toContain('Beta');

    a.data.calls.length = 0;
    const labs = await a.call('verify_lab_result', { subject: 'co-b', subject_type: 'company' });
    expect(labs.json.result).toMatchObject({ verified: false, status: 'none' });
    expect(JSON.stringify(labs.json)).not.toContain('Private labs');
    expect(a.data.calls.some((c) => c.includes('co-b'))).toBe(false);
    const ownLab = await a.call('verify_lab_result', { subject: 'oats', subject_type: 'ingredient' });
    expect(ownLab.json.result.verified).toBe(true);

    const apiKey = await connect({ account: account('startup', 'acct:co-a', { appToken: 'session', companyId: 'co-a' }), data: a.data });
    const all = await apiKey.call('search_products', { limit: 10 });
    expect(all.json.products.map((p: { name: string }) => p.name).sort()).toEqual(['Alpha Bar', 'Beta Bar', 'Unowned Bar']);
  });

  it('filters upstream product rows to the agent company and does not send a user session', async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init?.headers));
      seen.push({ url, headers });
      if (url.includes('/product-list')) {
        return Response.json({ data: { data: [
          { _id: idA, name: 'Alpha Bar', companyId: 'co-a' },
          { _id: idB, name: 'Beta Bar', companyId: 'co-b' },
          { _id: 'c'.repeat(24), name: 'No Owner' },
        ], total: 3 } });
      }
      if (url.includes('/product-detail/' + idB)) return Response.json({ data: { name: 'Beta Bar', companyId: 'co-b' } });
      return new Response('no', { status: 404 });
    }) as typeof fetch;
    const data = new RestJourneyData(loadConfig({
      JOURNEY_APP_API_BASE_URL: 'https://upstream.example.test',
      JOURNEY_SUPPLIER_API_KEY: 'service-demo',
    }), silentLogger, fetchImpl);
    const cred = { endUser: { companyId: 'co-a', userId: 'agent/formulas' } };
    const list = await data.searchProducts({ page: 1, limit: 10 }, cred);
    expect(list.products.map((p) => p.name)).toEqual(['Alpha Bar']);
    expect(seen[0].url).toContain('companyId=co-a');
    expect(seen[0].headers.authorization).toBeUndefined();
    expect(seen[0].headers['x-journey-service-key']).toBe('service-demo');
    expect(await data.getProduct(idB, cred)).toBeNull();
    await expect(data.searchProducts({ page: 1, limit: 10 }, {})).rejects.toMatchObject({ code: 'not_connected' });
  });
});
