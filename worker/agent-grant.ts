/**
 * Per-agent access tokens identify the caller. They sit in front of the three shared
 * upstream secrets every MCP caller already uses: JOURNEY_PRICE_API_KEY, the supplier
 * service key (binding JOURNEY_SUPPLIER_API_KEY, secret JOURNEY_SUPPLIER_KEY_MCP, sent
 * as x-journey-service-key), and JOURNEY_END_USER_SIGNING_SECRET. They do not replace
 * those secrets, the per-caller supplier keys on other surfaces, or x-api-key.
 * The signing key is a distinct ES256 JWK. It is not the end-user HMAC, and not an HS256
 * secret shared with another service. Do not put it in a directory every agent can read.
 */
import { createHash } from 'node:crypto';
import type { JWK } from 'jose';
import type { Account } from '../src/auth/account.js';
import { AgentConfigError, parseAgentDirectory, type AgentDirectory } from '../src/auth/agent-policy.js';
import {
  exchangeAgentGrant,
  isAgentAccessToken,
  isAgentGrant,
  verifyAgentAccessToken,
  type GrantFailure,
  type GrantSuccess,
  type ReplayStore,
} from '../src/auth/agent-token.js';
interface AgentEnv {
  OAUTH_KV?: unknown;
  MCP_RESOURCE?: unknown;
  JOURNEY_AGENT_ISSUER?: unknown;
  JOURNEY_AGENT_SIGNING_JWK?: unknown;
  JOURNEY_TRUSTED_ASSERTION_ISSUERS?: unknown;
  JOURNEY_AGENT_POLICY?: unknown;
}

interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<unknown>;
}

function tokenJson(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', pragma: 'no-cache' },
  });
}

function oauthError(error: GrantFailure['error'], error_description: string, status: number): Response {
  return tokenJson({ error, error_description }, status);
}

function readJson(value: unknown): unknown {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  return JSON.parse(value);
}

function kvReplay(kv: KvLike): ReplayStore {
  return {
    async remember(iss, jti, exp) {
      const key = `agent-jti:${createHash('sha256').update(iss).update('\0').update(jti).digest('hex')}`;
      const hit = await kv.get(key);
      if (hit) return false;
      const ttl = Math.max(60, Math.min(600, exp - Math.floor(Date.now() / 1000)));
      await kv.put(key, '1', { expirationTtl: ttl });
      return true;
    },
  };
}

function loadDirectory(env: AgentEnv): AgentDirectory {
  const issuersDoc = readJson(env.JOURNEY_TRUSTED_ASSERTION_ISSUERS);
  const policyDoc = readJson(env.JOURNEY_AGENT_POLICY);
  const issuers = issuersDoc && typeof issuersDoc === 'object' && Array.isArray((issuersDoc as { issuers?: unknown }).issuers)
    ? (issuersDoc as { issuers: unknown[] }).issuers
    : Array.isArray(issuersDoc)
      ? issuersDoc
      : [];
  const policy = policyDoc && typeof policyDoc === 'object' ? (policyDoc as Record<string, unknown>) : {};
  return parseAgentDirectory({
    issuers: [...issuers, ...(Array.isArray(policy.issuers) ? policy.issuers : [])],
    agents: policy.agents,
    bridge: policy.bridge,
  });
}

function loadSigningJwk(env: AgentEnv): JWK {
  let parsed: unknown;
  try {
    parsed = readJson(env.JOURNEY_AGENT_SIGNING_JWK);
  } catch {
    throw new AgentConfigError('signing key');
  }
  if (!parsed || typeof parsed !== 'object') throw new AgentConfigError('signing key');
  return parsed as JWK;
}

/**
 * Handles jwt-bearer and the registered-agent bridge on POST /token.
 * Returns null for every other grant so the existing authorization-code flow is unchanged.
 * The request body is cloned; the caller can still hand the original request to the OAuth provider.
 */
export async function maybeIssueAgentToken(request: Request, env: AgentEnv): Promise<Response | null> {
  const url = new URL(request.url);
  if (url.pathname !== '/token' || request.method !== 'POST') return null;
  let raw = '';
  try {
    raw = await request.clone().text();
  } catch {
    return null;
  }
  const params = new URLSearchParams(raw);
  if (!isAgentGrant(params.get('grant_type'))) return null;
  if (raw.length > 16_000) return oauthError('invalid_request', 'The platform must send a smaller token request.', 400);
  try {
    if (!env.OAUTH_KV || typeof (env.OAUTH_KV as KvLike).get !== 'function') {
      return oauthError('server_error', 'An administrator of the authorization server must configure replay protection.', 500);
    }
    const origin = url.origin;
    const issuer = typeof env.JOURNEY_AGENT_ISSUER === 'string' && env.JOURNEY_AGENT_ISSUER.trim() ? env.JOURNEY_AGENT_ISSUER.trim() : origin;
    const resource = typeof env.MCP_RESOURCE === 'string' && env.MCP_RESOURCE.trim() ? env.MCP_RESOURCE.trim() : `${origin}/mcp`;
    const result: GrantSuccess | GrantFailure = await exchangeAgentGrant(params, {
      issuer,
      tokenEndpoint: `${origin}/token`,
      resource,
      directory: loadDirectory(env),
      signingJwk: loadSigningJwk(env),
      replay: kvReplay(env.OAUTH_KV as KvLike),
    });
    if (!result.ok) return oauthError(result.error, result.error_description, result.status);
    console.log(JSON.stringify({ event: 'agent_token_issued', scope: result.body.scope, expires_in: result.body.expires_in }));
    return tokenJson(result.body, 200);
  } catch (e) {
    if (e instanceof AgentConfigError || e instanceof SyntaxError) {
      return oauthError('server_error', 'An administrator of the authorization server must configure agent token signing.', 500);
    }
    console.log(JSON.stringify({ event: 'agent_token_failed', error: e instanceof Error ? e.name : 'unknown' }));
    return oauthError('server_error', 'Agent tokens are not available right now.', 500);
  }
}

export async function accountFromAgentToken(token: string, env: AgentEnv, origin: string): Promise<Account> {
  const issuer = typeof env.JOURNEY_AGENT_ISSUER === 'string' && env.JOURNEY_AGENT_ISSUER.trim() ? env.JOURNEY_AGENT_ISSUER.trim() : origin;
  const resource = typeof env.MCP_RESOURCE === 'string' && env.MCP_RESOURCE.trim() ? env.MCP_RESOURCE.trim() : `${origin}/mcp`;
  return verifyAgentAccessToken(token, { signingJwk: loadSigningJwk(env), issuer, resource });
}

export { isAgentAccessToken };
