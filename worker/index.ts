import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { buildRuntime } from '../src/runtime.js';
import { createMcpServer } from '../src/server.js';
import { publicDiscovery, SERVER_CARD } from '../src/metadata.js';
import { readSecretBinding } from '../src/auth/end-user.js';
import { AuthError } from '../src/errors.js';
import { DISCOVERY_ACCOUNT, isDiscoveryRpc, sealedJourneyData } from '../src/auth/discovery.js';
import { completeSignIn, signInPage } from '../src/auth/sign-in.js';
import { KvSessionStore, type SessionStore } from '../src/auth/sessions.js';
import { protectedResourceMetadata } from '../src/auth/oauth.js';
import type { Account } from '../src/auth/account.js';
import type { JourneyData } from '../src/api/types.js';
import { DurableLedgerStore, isLedgerNamespace } from '../src/policy/durable-ledger.js';
import { PolicyEnforcer } from '../src/policy/enforcer.js';
import { DEFAULT_POLICY } from '../src/policy/policy.js';
import { MemoryUsageStore } from '../src/policy/usage-store.js';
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
  if (!proc.MCP_RESOURCE_URL && proc.MCP_RESOURCE) proc.MCP_RESOURCE_URL = proc.MCP_RESOURCE;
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

const AUTH_HEADER = 'Bearer realm="Journey Foods", error="invalid_token", error_description="Send a verified Journey API key in x-api-key, or sign in at /oauth/sign-in. Keys are checked with Journey before any data is returned. Get a key at https://price.journeyfoods.io"';

function authResponse(status: number, message: string): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: status === 403 ? -32003 : -32001, message }, id: null }), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'www-authenticate': AUTH_HEADER,
    },
  });
}

function unauthorized(message = 'Authentication required. Send a verified Journey API key in the x-api-key header.'): Response {
  return authResponse(401, message);
}

function authStatus(e: unknown): Response {
  if (e instanceof AuthError) {
    const status = e.status === 403 ? 403 : e.status >= 500 ? 503 : 401;
    return authResponse(status, e.message);
  }
  return authResponse(503, 'Authentication is temporarily unavailable. No data was returned.');
}

function sessionsOf(env: WorkerEnv): SessionStore | undefined {
  const kv = env.OAUTH_KV as { get?: unknown; put?: unknown } | undefined;
  if (!kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') return undefined;
  return new KvSessionStore(kv as { get(key: string): Promise<string | null>; put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void> });
}

function ledgerEnforcer(env: WorkerEnv, policy: ReturnType<typeof buildRuntime>['policy']): PolicyEnforcer | undefined {
  if (!isLedgerNamespace(env.ACCOUNT_LEDGER)) return undefined;
  return new PolicyEnforcer(policy, new DurableLedgerStore(env.ACCOUNT_LEDGER));
}

async function authenticate(request: Request, env: WorkerEnv, rt: Awaited<ReturnType<typeof runtime>>): Promise<Account> {
  const bearer = request.headers.get('authorization');
  const apiKey = request.headers.get('x-api-key')?.trim();
  if (bearer?.toLowerCase().startsWith('bearer ')) {
    const token = bearer.slice(7).trim();
    if (!token) throw new AuthError('Access token is not active.', 'invalid_token', 401);
    if (rt.verifier && token.split('.').length === 3) return rt.verifier.verify(token);
    const session = await sessionsOf(env)?.read(token);
    if (!session) throw new AuthError('Access token is not active.', 'invalid_token', 401);
    return session;
  }
  if (!apiKey) throw new AuthError('Authentication required. Send a verified Journey API key in the x-api-key header.', 'missing_credentials', 401);
  return rt.keys.resolve(apiKey);
}

async function handleMcp(request: Request, account: Account, data: JourneyData, enforcer: PolicyEnforcer, rt: Awaited<ReturnType<typeof runtime>>): Promise<Response> {
  const server = createMcpServer({
    account,
    data,
    enforcer,
    log: rt.log,
    usage: rt.usage,
    transport: 'worker',
    client: () => ({ userAgent: request.headers.get('user-agent') ?? undefined }),
  });
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    await transport.close();
    await server.close();
  }
}

async function readJson(request: Request): Promise<{ raw: string; body: unknown } | undefined> {
  const raw = await request.text();
  if (!raw.trim()) return undefined;
  try {
    return { raw, body: JSON.parse(raw) as unknown };
  } catch {
    return undefined;
  }
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/') {
      return Response.json({ ...publicDiscovery(`${url.origin}/mcp`, true), signIn: `${url.origin}/oauth/sign-in` });
    }
    if (request.method === 'GET' && url.pathname === '/healthz') {
      return Response.json({ ok: true });
    }
    if (request.method === 'GET' && url.pathname === '/.well-known/mcp/server-card.json') {
      return Response.json(SERVER_CARD);
    }
    if (request.method === 'GET' && (url.pathname === '/.well-known/oauth-protected-resource' || url.pathname.startsWith('/.well-known/oauth-protected-resource/'))) {
      const rt = await runtime(env);
      return Response.json(protectedResourceMetadata(rt.cfg));
    }
    if (url.pathname === '/oauth/sign-in') {
      if (request.method === 'GET') return signInPage();
      if (request.method !== 'POST') return Response.json({ error: 'method_not_allowed' }, { status: 405 });
      const rt = await runtime(env);
      const contentType = request.headers.get('content-type') ?? '';
      let apiKey: string | undefined;
      if (contentType.includes('application/json')) {
        const parsed = await readJson(request);
        const body = parsed?.body as { api_key?: unknown } | undefined;
        apiKey = typeof body?.api_key === 'string' ? body.api_key : undefined;
      } else {
        const form = await request.formData().catch(() => undefined);
        const value = form?.get('api_key');
        apiKey = typeof value === 'string' ? value : undefined;
      }
      return completeSignIn(apiKey, { resolve: (key) => rt.keys.resolve(key), sessions: sessionsOf(env) });
    }
    // Discovery paths return no Journey records. Data tools are under POST /mcp.
    if (url.pathname !== '/mcp') return Response.json({ error: 'not_found' }, { status: 404 });
    if (request.method !== 'POST') {
      return Response.json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed. This server is stateless; use POST.' }, id: null }, { status: 405 });
    }
    const parsed = await readJson(request);
    if (!parsed) return unauthorized('The MCP request body must be JSON. No data was returned.');
    const replay = new Request(request.url, { method: 'POST', headers: request.headers, body: parsed.raw });
    const rt = await runtime(env);
    if (isDiscoveryRpc(parsed.body)) {
      return handleMcp(replay, DISCOVERY_ACCOUNT, sealedJourneyData(), new PolicyEnforcer(DEFAULT_POLICY, new MemoryUsageStore()), rt);
    }
    let account: Account;
    try {
      account = await authenticate(replay, env, rt);
    } catch (e) {
      return authStatus(e);
    }
    const enforcer = ledgerEnforcer(env, rt.policy);
    if (!enforcer) return authResponse(503, 'Usage limits are temporarily unavailable. No data was returned.');
    try {
      await enforcer.authorizeDataCall(account);
    } catch (e) {
      return authStatus(e);
    }
    return handleMcp(replay, account, rt.data, enforcer, rt);
  },
};
