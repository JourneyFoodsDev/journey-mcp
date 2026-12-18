import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { buildRuntime } from '../src/runtime.js';
import { createMcpServer } from '../src/server.js';
import { readSecretBinding } from '../src/auth/end-user.js';
import type { Account } from '../src/auth/account.js';
import { AuthError } from '../src/errors.js';
import { DurableLedgerStore, isLedgerNamespace } from '../src/policy/durable-ledger.js';
import { PolicyEnforcer } from '../src/policy/enforcer.js';
import { accountFromAgentToken, isAgentAccessToken, maybeIssueAgentToken } from './agent-grant.js';
import { createOAuthProvider, mcpResource, resourceMetadataUrl } from './oauth.js';
export { AccountLedger, JourneyMcp } from './durable-objects.js';

/**
 * Cloudflare fallback for the Nov 2 2026 Atlas outage.
 * Rollback (mcp_rollback_vars.json): supplier and app bases return to the Cloud Run API,
 * and JOURNEY_API_BASE_URL returns to https://devapi.journeyfoods.io.
 */
export const FALLBACK_DEV_API_BASE = 'https://journey-fallback.journeyfoods.workers.dev/x/devapi';
export const FALLBACK_MCP_API_BASE = 'https://journey-fallback.journeyfoods.workers.dev/x/mcp';

/** Bindings the Worker receives. Secrets Store values are objects with get(), not strings. */
export interface WorkerEnv {
  /** This repo's developer API base. Live Worker name: JOURNEY_DEV_API_BASE. */
  JOURNEY_API_BASE_URL?: string;
  /** Live Worker name for the developer API. Mapped onto JOURNEY_API_BASE_URL when that is unset. */
  JOURNEY_DEV_API_BASE?: string;
  /** This repo's supplier API base. Live Worker name: JOURNEY_API_BASE. */
  JOURNEY_SUPPLIER_API_BASE_URL?: string;
  /** This repo's app API base. Live Worker sets this from JOURNEY_API_BASE. */
  JOURNEY_APP_API_BASE_URL?: string;
  /** Live Worker name for the Node API (suppliers, products, labs). */
  JOURNEY_API_BASE?: string;
  JOURNEY_PRICE_API_BASE_URL?: string;
  /** Live Worker name. Mapped onto JOURNEY_PRICE_API_BASE_URL when that is unset. */
  JOURNEY_PRICE_API_BASE?: string;
  JOURNEY_APP_URL?: string;
  MCP_RESOURCE?: string;
  OAUTH_KV?: unknown;
  MCP_OBJECT?: unknown;
  ACCOUNT_LEDGER?: unknown;
  USAGE_EVENTS?: unknown;
  FIREBASE_WEB_API_KEY?: unknown;
  JOURNEY_PRICE_API_KEY?: unknown;
  SESSION_SECRET?: unknown;
  JOURNEY_SUPPLIER_API_KEY?: unknown;
  JOURNEY_END_USER_SIGNING_SECRET?: unknown;
  /** Private ES256 JWK for per-agent access tokens. Unset leaves x-api-key and the OAuth code flow unchanged. */
  JOURNEY_AGENT_SIGNING_JWK?: unknown;
  /** Trusted assertion issuers (public keys or jwks_uri). Not a secret. */
  JOURNEY_TRUSTED_ASSERTION_ISSUERS?: unknown;
  /** Which issuer+subject may act for which company, and the hash of any bridge secret. */
  JOURNEY_AGENT_POLICY?: unknown;
  JOURNEY_AGENT_ISSUER?: unknown;
  [key: string]: unknown;
}

function stringEnv(env: WorkerEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') out[k] = v;
  return out;
}

export async function loadWorkerConfig(env: WorkerEnv) {
  const proc = stringEnv(env);
  // Prefer this repo's names. Fall back to the live Worker's names, then to the Cloudflare copy.
  // An explicit rollback URL (Cloud Run or devapi) still wins over the fallback.
  if (!proc.JOURNEY_API_BASE_URL) proc.JOURNEY_API_BASE_URL = proc.JOURNEY_DEV_API_BASE || FALLBACK_DEV_API_BASE;
  if (!proc.JOURNEY_SUPPLIER_API_BASE_URL) proc.JOURNEY_SUPPLIER_API_BASE_URL = proc.JOURNEY_API_BASE || FALLBACK_MCP_API_BASE;
  // App reads follow the supplier base. An explicit supplier URL wins over the live JOURNEY_API_BASE name.
  if (!proc.JOURNEY_APP_API_BASE_URL) proc.JOURNEY_APP_API_BASE_URL = proc.JOURNEY_SUPPLIER_API_BASE_URL;
  if (!proc.JOURNEY_PRICE_API_BASE_URL && proc.JOURNEY_PRICE_API_BASE) proc.JOURNEY_PRICE_API_BASE_URL = proc.JOURNEY_PRICE_API_BASE;
  const supplier = await readSecretBinding(env.JOURNEY_SUPPLIER_API_KEY);
  // Missing signing secret: leave it unset so backend calls omit the end-user headers instead of 401ing.
  const signing = await readSecretBinding(env.JOURNEY_END_USER_SIGNING_SECRET, { optional: true });
  // Same Secrets Store get() as the supplier key. A string env value is accepted too.
  const priceKey = await readSecretBinding(env.JOURNEY_PRICE_API_KEY);
  if (supplier) proc.JOURNEY_SUPPLIER_API_KEY = supplier;
  if (signing) proc.JOURNEY_END_USER_SIGNING_SECRET = signing;
  else delete proc.JOURNEY_END_USER_SIGNING_SECRET;
  if (priceKey) proc.JOURNEY_PRICE_API_KEY = priceKey;
  return loadConfig(proc);
}

let runtimePromise: Promise<ReturnType<typeof buildRuntime>> | undefined;

function runtime(env: WorkerEnv) {
  runtimePromise ??= loadWorkerConfig(env).then((cfg) => buildRuntime(cfg, createLogger('info', (line) => console.log(line))));
  return runtimePromise;
}

/** Tests replace the cached resolver. Production isolates keep one runtime. */
export function resetWorkerRuntimeForTests(): void {
  runtimePromise = undefined;
}

function unauthorized(message = 'Authentication required. Send a Journey API key in the x-api-key header.', resourceMetadata?: string): Response {
  const meta = resourceMetadata ? `, resource_metadata="${resourceMetadata}"` : '';
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: -32001, message }, id: null }), {
    status: 401,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'www-authenticate': `Bearer realm="Journey AI", error="invalid_token", error_description="Sign in with OAuth or send a Journey API key in x-api-key. Get a free trial key at https://price.journeyfoods.io"${meta}`,
    },
  });
}

/** CORS for browser-based MCP clients and connector setup. Credentials are headers, never cookies, on /mcp. */
export const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'Authorization, Content-Type, Accept, x-api-key, mcp-session-id, mcp-protocol-version, last-event-id',
  'access-control-expose-headers': 'WWW-Authenticate, mcp-session-id, mcp-protocol-version, Retry-After',
  'access-control-max-age': '86400',
};

function authStatus(e: unknown, resourceMetadata?: string): Response {
  if (e instanceof AuthError) {
    const status = e.code === 'insufficient_scope' || e.status === 403 ? 403 : e.status >= 500 ? 503 : 401;
    const error = e.code === 'insufficient_scope' ? 'insufficient_scope' : 'invalid_token';
    return authResponse(status, e.message, resourceMetadata, error);
  }
  return authResponse(503, 'Authentication is temporarily unavailable. No data was returned.', resourceMetadata, 'invalid_token');
}

function authResponse(status: number, message: string, resourceMetadata?: string, error = 'invalid_token'): Response {
  const meta = resourceMetadata ? `, resource_metadata="${resourceMetadata}"` : '';
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: status === 403 ? -32003 : status >= 500 ? -32000 : -32001, message }, id: null }), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'www-authenticate': `Bearer realm="Journey AI", error="${error}", error_description="Sign in with OAuth or send a verified Journey API key in x-api-key. Keys are checked with Journey before any data is returned. Get a key at https://price.journeyfoods.io"${meta}`,
    },
  });
}

function ledgerEnforcer(env: WorkerEnv, policy: Awaited<ReturnType<typeof runtime>>['policy']): PolicyEnforcer | undefined {
  if (!isLedgerNamespace(env.ACCOUNT_LEDGER)) return undefined;
  return new PolicyEnforcer(policy, new DurableLedgerStore(env.ACCOUNT_LEDGER));
}

/** Data tools are tools/call. initialize and tools/list stay behind auth and return no Journey records. */
function isDataRpc(body: unknown): boolean {
  const msgs = Array.isArray(body) ? body : [body];
  return msgs.some((m) => Boolean(m && typeof m === 'object' && (m as { method?: unknown }).method === 'tools/call'));
}

function withCors(response: Response, request: Request): Response {
  const url = new URL(request.url);
  // The sign-in page is a top-level page, not an API.
  if (url.pathname === '/authorize') return response;
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(CORS_HEADERS)) if (!out.headers.has(k)) out.headers.set(k, v);
  return out;
}

/** One MCP request for an already resolved account. API keys, OAuth grants, and agent tokens all end here. */
export async function serveMcpAccount(request: Request, env: WorkerEnv, account: Account): Promise<Response> {
  if (request.method !== 'POST') {
    return Response.json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed. This server is stateless; use POST.' }, id: null }, { status: 405, headers: { allow: 'POST, OPTIONS' } });
  }
  const raw = await request.text();
  const replay = new Request(request.url, { method: 'POST', headers: request.headers, body: raw });
  let body: unknown;
  try {
    body = raw.trim() ? JSON.parse(raw) : undefined;
  } catch {
    body = undefined;
  }
  const rt = await runtime(env);
  let enforcer = rt.enforcer;
  if (isDataRpc(body)) {
    const durable = ledgerEnforcer(env, rt.policy);
    if (!durable) return authResponse(503, 'Usage limits are temporarily unavailable. No data was returned.');
    try {
      await durable.authorizeDataCall(account);
    } catch (e) {
      return authStatus(e);
    }
    enforcer = durable;
  }
  const server = createMcpServer({
    account,
    data: rt.data,
    enforcer,
    log: rt.log,
    usage: rt.usage,
    transport: 'worker',
    client: () => ({ userAgent: request.headers.get('user-agent') ?? undefined }),
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(replay);
  } finally {
    await transport.close();
    await server.close();
  }
}

/** One MCP request for a Journey API key. x-api-key and the pasted-key OAuth grant both end here. */
export async function serveMcp(request: Request, env: WorkerEnv, apiKey: string): Promise<Response> {
  if (request.method !== 'POST') {
    return Response.json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed. This server is stateless; use POST.' }, id: null }, { status: 405, headers: { allow: 'POST, OPTIONS' } });
  }
  const rt = await runtime(env);
  let account;
  try {
    account = await rt.keys.resolve(apiKey);
  } catch (e) {
    return authStatus(e);
  }
  return serveMcpAccount(request, env, account);
}

async function route(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (request.method === 'GET' && url.pathname === '/healthz') return Response.json({ ok: true });
  if (request.method === 'GET' && url.pathname === '/') {
    return Response.json({
      name: 'Journey AI',
      mcp: `${url.origin}/mcp`,
      auth: ['api_key', 'oauth'],
      oauth: { protected_resource_metadata: resourceMetadataUrl(mcpResource(env)), authorization_server: `${url.origin}/.well-known/oauth-authorization-server` },
      docs: 'https://journeyfoods.io/mcp',
    });
  }
  if (url.pathname === '/token' && request.method === 'POST') {
    const issued = await maybeIssueAgentToken(request, env);
    if (issued) return issued;
  }
  if (url.pathname === '/mcp') {
    // x-api-key: unchanged path for Claude Code, Cursor and scripts.
    const apiKey = request.headers.get('x-api-key');
    if (apiKey !== null) {
      if (!apiKey.trim()) return unauthorized();
      return serveMcp(request, env, apiKey.trim());
    }
    // No credential at all: point the client at OAuth discovery (MCP authorization spec, RFC 9728).
    const header = request.headers.get('authorization');
    const bearer = header?.match(/^Bearer\s+(\S+)/i)?.[1];
    if (bearer && isAgentAccessToken(bearer)) {
      try {
        const account = await accountFromAgentToken(bearer, env, url.origin);
        return serveMcpAccount(request, env, account);
      } catch (e) {
        return authStatus(e, resourceMetadataUrl(mcpResource(env)));
      }
    }
    if (bearer && (bearer.startsWith('jf_agent_') || bearer.startsWith('jf_live_'))) {
      return unauthorized('The Journey API key is invalid.', resourceMetadataUrl(mcpResource(env)));
    }
    if (!header) return unauthorized(undefined, resourceMetadataUrl(mcpResource(env)));
  }
  if (!env.OAUTH_KV) return Response.json({ error: 'not_found' }, { status: 404 });
  const provider = createOAuthProvider(env, { serveMcp, resolveKey: async (e, key) => (await runtime(e)).keys.resolve(key) });
  // Some clients probe the root form of RFC 9728 metadata; serve the same document as the /mcp form.
  if (url.pathname === '/.well-known/oauth-protected-resource') {
    const canonical = new URL(resourceMetadataUrl(mcpResource(env)));
    if (canonical.pathname !== url.pathname) return provider.fetch(new Request(canonical.href, request), env as any, ctx);
  }
  // Bearer tokens on /mcp, OAuth metadata, /register, /authorize and /token.
  return provider.fetch(request, env as any, ctx);
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx?: ExecutionContext): Promise<Response> {
    const fallbackCtx = ctx ?? ({ waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext);
    return withCors(await route(request, env, fallbackCtx), request);
  },
};
