import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, importJWK, jwtVerify, SignJWT, type JWK, type JWTPayload, type JWTVerifyGetKey } from 'jose';
import { AuthError } from '../errors.js';
import type { Account } from './account.js';
import { AgentConfigError, findAgent, findBridge, matchIssuer, type AgentDirectory, type IssuerRegistration } from './agent-policy.js';
import { grantableScopes, parseScopeList } from './scopes.js';

/** RFC 7523 jwt-bearer grant. Workload assertions use this grant and the oauth-wag+jwt type. */
export const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer';
/** Agents that cannot present a workload assertion exchange a registered secret for the same access token. */
export const AGENT_BRIDGE_GRANT = 'urn:journeyfoods:oauth:grant-type:agent-bridge';
export const BRIDGE_ISSUER = 'urn:journeyfoods:agent-bridge';
export const WAG_TYP = 'oauth-wag+jwt';
export const ACCESS_TYP = 'at+jwt';
/** Access tokens live a few minutes and never outlive the assertion. */
export const ACCESS_TOKEN_TTL_SECONDS = 180;
/** Assertions themselves must be short-lived. */
export const ASSERTION_MAX_SECONDS = 600;
export const CLOCK_SKEW_SECONDS = 60;

export interface ReplayStore {
  /** @returns false when this issuer and jti were already accepted and are still current. */
  remember(iss: string, jti: string, expEpochSec: number): Promise<boolean>;
}

export class MemoryReplayStore implements ReplayStore {
  private seen = new Map<string, number>();
  constructor(private readonly now: () => number = () => Math.floor(Date.now() / 1000)) {}
  async remember(iss: string, jti: string, expEpochSec: number): Promise<boolean> {
    const key = `${iss}\n${jti}`;
    const now = this.now();
    const prev = this.seen.get(key);
    if (prev !== undefined && prev > now) return false;
    this.seen.set(key, expEpochSec);
    return true;
  }
}

export interface AgentTokenConfig {
  /** Authorization server issuer. Assertions must use this, or the token endpoint URL, as aud. */
  issuer: string;
  tokenEndpoint: string;
  /** Access-token audience. This is the MCP resource. */
  resource: string;
  directory: AgentDirectory;
  /** Private ES256 JWK. Never logged. */
  signingJwk: JWK;
  now?: () => number;
  replay?: ReplayStore;
  fetchImpl?: typeof fetch;
}

export interface GrantSuccess {
  ok: true;
  status: 200;
  body: { access_token: string; token_type: 'Bearer'; expires_in: number; scope: string };
}

export interface GrantFailure {
  ok: false;
  status: number;
  error: 'invalid_request' | 'invalid_grant' | 'invalid_scope' | 'invalid_target' | 'server_error';
  error_description: string;
}

const PLATFORM = 'The platform must send a valid assertion.';
const ADMIN_ISSUER = 'An administrator of the authorization server must trust this issuer.';
const ADMIN_AGENT = 'An administrator of the authorization server must allow this agent.';

function fail(error: GrantFailure['error'], error_description: string, status = 400): GrantFailure {
  return { ok: false, status, error, error_description };
}

function nowSec(cfg: { now?: () => number }): number {
  return cfg.now ? cfg.now() : Math.floor(Date.now() / 1000);
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function hashesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function isAgentGrant(grantType: string | null | undefined): boolean {
  return grantType === JWT_BEARER_GRANT || grantType === AGENT_BRIDGE_GRANT;
}

export function isAgentAccessToken(token: string): boolean {
  if (token.split('.').length !== 3) return false;
  try {
    const header = decodeProtectedHeader(token);
    return String(header.typ ?? '').toLowerCase() === ACCESS_TYP && header.alg === 'ES256';
  } catch {
    return false;
  }
}

const keyCache = new Map<string, Promise<JWTVerifyGetKey>>();

function metadataUrls(iss: string): string[] {
  const url = new URL(iss);
  const path = url.pathname === '/' ? '' : url.pathname.replace(/\/$/, '');
  return [
    `${url.origin}/.well-known/oauth-authorization-server${path}`,
    `${iss.replace(/\/$/, '')}/.well-known/openid-configuration`,
  ];
}

async function issuerKeys(reg: IssuerRegistration, fetchImpl: typeof fetch): Promise<JWTVerifyGetKey> {
  if (reg.jwks) return createLocalJWKSet(reg.jwks as { keys: JWK[] });
  const cacheKey = `${reg.iss}\n${reg.jwks_uri ?? ''}`;
  const cached = keyCache.get(cacheKey);
  if (cached) return cached;
  const pending = resolveRemoteKeys(reg, fetchImpl);
  keyCache.set(cacheKey, pending);
  try {
    return await pending;
  } catch (e) {
    keyCache.delete(cacheKey);
    throw e;
  }
}

async function resolveRemoteKeys(reg: IssuerRegistration, fetchImpl: typeof fetch): Promise<JWTVerifyGetKey> {
  let uri = reg.jwks_uri;
  if (!uri) {
    let mismatch = false;
    let found: string | undefined;
    for (const candidate of metadataUrls(reg.iss)) {
      const res = await fetchImpl(candidate, { headers: { accept: 'application/json' } });
      if (!res.ok) continue;
      const body = (await res.json()) as { issuer?: unknown; jwks_uri?: unknown };
      if (body.issuer !== reg.iss) {
        mismatch = true;
        break;
      }
      if (typeof body.jwks_uri === 'string' && body.jwks_uri) {
        found = body.jwks_uri;
        break;
      }
    }
    if (mismatch || !found) throw new Error('issuer metadata rejected');
    uri = found;
  }
  const url = new URL(uri);
  if (url.protocol !== 'https:') throw new Error('jwks url rejected');
  const res = await fetchImpl(uri, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error('jwks fetch failed');
  const body = (await res.json()) as { keys?: unknown };
  if (!body || !Array.isArray(body.keys)) throw new Error('jwks rejected');
  return createLocalJWKSet(body as { keys: JWK[] });
}

function mapVerifyError(e: unknown): GrantFailure {
  const claim = (e as { claim?: string }).claim;
  const message = e instanceof Error ? e.message : '';
  if (message.includes('issuer metadata') || message.includes('jwks')) return fail('invalid_grant', ADMIN_ISSUER);
  if (claim === 'typ' || message.includes('"typ"')) return fail('invalid_grant', 'The platform must set the assertion typ to oauth-wag+jwt.');
  if (claim === 'aud' || message.includes('"aud"')) return fail('invalid_grant', 'The platform must address the assertion to this authorization server.');
  if (claim === 'exp' || message.includes('"exp"')) return fail('invalid_grant', 'The platform must send an assertion that has not expired.');
  if (claim === 'nbf') return fail('invalid_grant', 'The platform must send an assertion whose nbf is current.');
  if (claim === 'iat') return fail('invalid_grant', 'The platform must send an assertion whose iat is current.');
  if (/signature/i.test(message)) return fail('invalid_grant', 'The platform must sign the assertion with the registered issuer key.');
  return fail('invalid_grant', PLATFORM);
}

function requestedScopes(params: URLSearchParams, assertionScope: unknown): string[] | undefined {
  const raw = params.get('scope');
  const fromParam = raw === null || raw.trim() === '' ? undefined : parseScopeList(raw);
  const fromAssertion = assertionScope === undefined ? undefined : parseScopeList(assertionScope);
  if (fromAssertion && fromParam) return fromAssertion.filter((s) => fromParam.includes(s));
  return fromAssertion ?? fromParam;
}

function resourceOk(params: URLSearchParams, resource: string): GrantFailure | undefined {
  const values = params.getAll('resource').map((s) => s.trim()).filter(Boolean);
  if (values.length > 1) return fail('invalid_target', 'The platform must request a single resource.');
  if (!values.length) return undefined;
  const norm = (u: string) => u.replace(/\/+$/, '');
  if (norm(values[0]) !== norm(resource)) return fail('invalid_target', 'The platform must request the Journey MCP resource.');
  return undefined;
}

async function signingKeys(jwk: JWK): Promise<{ privateKey: CryptoKey; publicKey: CryptoKey; kid: string }> {
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || (jwk.alg && jwk.alg !== 'ES256') || typeof jwk.d !== 'string') {
    throw new AgentConfigError('Agent token signing key must be an ES256 private JWK.');
  }
  const kid = typeof jwk.kid === 'string' && jwk.kid ? jwk.kid : 'agent';
  const { d: _d, ...pub } = jwk;
  const privateKey = (await importJWK({ ...jwk, alg: 'ES256' }, 'ES256')) as CryptoKey;
  const publicKey = (await importJWK({ ...pub, alg: 'ES256' }, 'ES256')) as CryptoKey;
  return { privateKey, publicKey, kid };
}

async function issueAccessToken(
  cfg: AgentTokenConfig,
  rule: { companyId: string; accountId?: string; tier?: string | null; status?: string | null; role?: string | null },
  agentIss: string,
  sub: string,
  scopes: string[],
  assertionExp?: number,
): Promise<GrantSuccess | GrantFailure> {
  const now = nowSec(cfg);
  let ttl = ACCESS_TOKEN_TTL_SECONDS;
  if (assertionExp !== undefined) ttl = Math.min(ttl, assertionExp - now);
  if (ttl < 1) return fail('invalid_grant', 'The platform must send an assertion that has not expired.');
  const { privateKey, kid } = await signingKeys(cfg.signingJwk);
  const access = await new SignJWT({
    scope: scopes.join(' '),
    journey_company_id: rule.companyId,
    journey_account_id: rule.accountId ?? rule.companyId,
    journey_tier: rule.tier ?? 'free',
    ...(rule.status ? { journey_status: rule.status } : {}),
    ...(rule.role ? { journey_role: rule.role } : {}),
    agent_iss: agentIss,
    token_use: 'agent',
  })
    .setProtectedHeader({ alg: 'ES256', typ: ACCESS_TYP, kid })
    .setIssuer(cfg.issuer)
    .setSubject(sub)
    .setAudience(cfg.resource)
    .setIssuedAt(now)
    .setExpirationTime(now + ttl)
    .setJti(randomUUID())
    .sign(privateKey);
  return { ok: true, status: 200, body: { access_token: access, token_type: 'Bearer', expires_in: ttl, scope: scopes.join(' ') } };
}

export async function exchangeAgentGrant(params: URLSearchParams, cfg: AgentTokenConfig): Promise<GrantSuccess | GrantFailure> {
  const grant = params.get('grant_type');
  if (grant === AGENT_BRIDGE_GRANT) return exchangeBridge(params, cfg);
  if (grant !== JWT_BEARER_GRANT) return fail('invalid_request', 'The platform must request the jwt-bearer grant.');
  const assertion = params.get('assertion')?.trim() ?? '';
  if (!assertion) return fail('invalid_request', 'The platform must include an assertion.');
  if (assertion.length > 12_000) return fail('invalid_grant', PLATFORM);

  let header: ReturnType<typeof decodeProtectedHeader>;
  let unverified: JWTPayload;
  try {
    header = decodeProtectedHeader(assertion);
    unverified = decodeJwt(assertion);
  } catch {
    return fail('invalid_grant', PLATFORM);
  }
  if (String(header.typ ?? '').toLowerCase() !== WAG_TYP) return fail('invalid_grant', 'The platform must set the assertion typ to oauth-wag+jwt.');
  if (header.alg !== 'ES256') return fail('invalid_grant', 'The platform must sign the assertion with ES256.');

  const registration = matchIssuer(cfg.directory, unverified as Record<string, unknown>);
  if (!registration) return fail('invalid_grant', ADMIN_ISSUER);

  const target = resourceOk(params, cfg.resource);
  if (target) return target;

  let payload: JWTPayload;
  try {
    const keys = await issuerKeys(registration, cfg.fetchImpl ?? fetch);
    ({ payload } = await jwtVerify(assertion, keys, {
      algorithms: ['ES256'],
      issuer: registration.iss,
      audience: [cfg.issuer, cfg.tokenEndpoint],
      typ: WAG_TYP,
      clockTolerance: CLOCK_SKEW_SECONDS,
      maxTokenAge: ASSERTION_MAX_SECONDS,
      currentDate: new Date(nowSec(cfg) * 1000),
      requiredClaims: ['iss', 'sub', 'aud', 'exp', 'iat', 'jti'],
    }));
  } catch (e) {
    return mapVerifyError(e);
  }

  const sub = typeof payload.sub === 'string' ? payload.sub : '';
  const jti = typeof payload.jti === 'string' ? payload.jti : '';
  if (!sub || sub.length > 200 || !jti || jti.length > 128) return fail('invalid_grant', PLATFORM);
  if (typeof payload.exp !== 'number' || typeof payload.iat !== 'number' || payload.exp - payload.iat > ASSERTION_MAX_SECONDS) {
    return fail('invalid_grant', 'The platform must send a short-lived assertion.');
  }
  if (registration.tenantClaim && payload[registration.tenantClaim] !== registration.tenantValue) {
    return fail('invalid_grant', ADMIN_ISSUER);
  }

  // Company and scopes come from our policy. Claims in the assertion do not choose the company.
  const rule = findAgent(cfg.directory, registration.iss, sub);
  if (!rule) return fail('invalid_grant', ADMIN_AGENT);

  const requested = requestedScopes(params, payload.scope);
  const scopes = grantableScopes(requested, rule.scopes);
  if (!scopes.length) return fail('invalid_scope', 'An administrator of the authorization server has not allowed the requested scope.');

  const fresh = await replayFor(cfg).remember(registration.iss, jti, payload.exp);
  if (!fresh) return fail('invalid_grant', 'The platform must not replay an assertion jti.');

  return issue(cfg, rule, registration.iss, sub, scopes, payload.exp);
}

async function exchangeBridge(params: URLSearchParams, cfg: AgentTokenConfig): Promise<GrantSuccess | GrantFailure> {
  const id = params.get('agent_id')?.trim() ?? '';
  const secret = params.get('agent_secret') ?? '';
  if (!id || !secret) return fail('invalid_request', 'The agent id and secret are required.');
  const target = resourceOk(params, cfg.resource);
  if (target) return target;
  const rule = findBridge(cfg.directory, id);
  const given = sha256Hex(secret);
  const expected = rule?.secretSha256 ?? sha256Hex('agent-bridge-mismatch');
  if (!rule || !hashesEqual(given, expected)) return fail('invalid_grant', 'The agent credential was not accepted.');
  const requested = requestedScopes(params, undefined);
  const scopes = grantableScopes(requested, rule.scopes);
  if (!scopes.length) return fail('invalid_scope', 'An administrator of the authorization server has not allowed the requested scope.');
  return issue(cfg, rule, BRIDGE_ISSUER, rule.id, scopes);
}

async function issue(
  cfg: AgentTokenConfig,
  rule: Parameters<typeof issueAccessToken>[1],
  agentIss: string,
  sub: string,
  scopes: string[],
  assertionExp?: number,
): Promise<GrantSuccess | GrantFailure> {
  try {
    return await issueAccessToken(cfg, rule, agentIss, sub, scopes, assertionExp);
  } catch (e) {
    if (e instanceof AgentConfigError) return fail('server_error', 'An administrator of the authorization server must configure agent token signing.', 500);
    throw e;
  }
}

export async function verifyAgentAccessToken(token: string, cfg: Pick<AgentTokenConfig, 'signingJwk' | 'issuer' | 'resource' | 'now'>): Promise<Account> {
  if (!isAgentAccessToken(token)) throw new AuthError('Access token is not an agent token.');
  let payload: JWTPayload;
  try {
    const { publicKey } = await signingKeys(cfg.signingJwk);
    ({ payload } = await jwtVerify(token, publicKey, {
      algorithms: ['ES256'],
      issuer: cfg.issuer,
      audience: cfg.resource,
      typ: ACCESS_TYP,
      clockTolerance: CLOCK_SKEW_SECONDS,
      currentDate: new Date(nowSec(cfg) * 1000),
      requiredClaims: ['sub', 'exp', 'iat', 'scope'],
    }));
  } catch (e) {
    throw new AuthError(`Access token rejected: ${(e as Error).message}`);
  }
  if (payload.token_use !== 'agent') throw new AuthError('Access token is not an agent token.');
  const companyId = typeof payload.journey_company_id === 'string' ? payload.journey_company_id : '';
  const sub = typeof payload.sub === 'string' ? payload.sub : '';
  const agentIss = typeof payload.agent_iss === 'string' ? payload.agent_iss : '';
  if (!companyId || !sub || !agentIss) throw new AuthError('Access token is missing the agent identity.');
  const scopes = parseScopeList(payload.scope) ?? [];
  if (!scopes.length) throw new AuthError('Access token is missing a Journey read scope.', 'insufficient_scope');
  return {
    id: `acct:${companyId}`,
    tier: typeof payload.journey_tier === 'string' ? payload.journey_tier : 'free',
    status: typeof payload.journey_status === 'string' ? payload.journey_status : null,
    role: typeof payload.journey_role === 'string' ? payload.journey_role : null,
    // Agent subject, not a Journey user. Callers cannot name a user to impersonate.
    userId: sub,
    companyId,
    authMethod: 'agent',
    scopes,
    agent: { iss: agentIss, sub },
  };
}

const replays = new WeakMap<AgentTokenConfig, ReplayStore>();

function replayFor(cfg: AgentTokenConfig): ReplayStore {
  if (cfg.replay) return cfg.replay;
  let store = replays.get(cfg);
  if (!store) {
    store = new MemoryReplayStore(() => nowSec(cfg));
    replays.set(cfg, store);
  }
  return store;
}

export function bridgeSecretHash(secret: string): string {
  return sha256Hex(secret);
}

/** Tests that swap issuer metadata need a fresh key cache. */
export function clearIssuerKeyCache(): void {
  keyCache.clear();
}
