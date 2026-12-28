import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { buildRuntime } from '../src/runtime.js';
import { createMcpServer } from '../src/server.js';
import { publicDiscovery, SERVER_CARD } from '../src/metadata.js';
import { readSecretBinding } from '../src/auth/end-user.js';
import { AuthError } from '../src/errors.js';
import { fingerprint } from '../src/auth/account.js';
import { classifyClient, safeEmit, usageWithAnalytics, type AnalyticsEngineDataset, type UsageEvent, type UsageSink } from '../src/telemetry/usage-events.js';
import { completeSignIn, signInPage } from '../src/auth/sign-in.js';
import { KvSessionStore, type SessionStore } from '../src/auth/sessions.js';
import { openaiAppsChallengeResponse } from '../src/auth/openai-challenge.js';
import { createOAuthProvider, hostedProtectedResourceMetadata, isOAuthProviderToken, mcpResource, resourceMetadataUrl } from './oauth.js';
import type { Account } from '../src/auth/account.js';
import type { JourneyData } from '../src/api/types.js';
import { RestJourneyData } from '../src/api/rest-adapter.js';
import { DurableBillingStore, DurableLedgerStore, isLedgerNamespace } from '../src/policy/durable-ledger.js';
import { PolicyEnforcer } from '../src/policy/enforcer.js';
import { BillingMeter } from '../src/billing/meter.js';
import { handleBillingRequest } from '../src/billing/http.js';
import { loadPricing } from '../src/billing/pricing.js';
import {
  MCPRUSH_MCP_PATH,
  abortableFetch,
  authorizeMcprushRequest,
  blockedMcprushCall,
  capMcprushResponse,
  isTimeoutError,
  jsonRpcError,
  mcprushAccount,
  mcprushUnauthorized,
  mcprushUnavailable,
  throwIfAborted,
  readMcprushJourneyApiKey,
  rpcId,
  stripBuyerCredentials,
  withMcprushTimeout,
} from './mcprush.js';
export { AccountLedger, JourneyMcp } from './durable-objects.js';
export {
  MCPRUSH_MCP_PATH,
  MCPRUSH_MAX_RESPONSE_BYTES,
  MCPRUSH_TIMEOUT_MS,
} from './mcprush.js';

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
  /** Analytics Engine dataset `journey_mcp_usage`. Writes are best-effort and never required for a tool call. */
  USAGE_EVENTS?: AnalyticsEngineDataset;
  FIREBASE_WEB_API_KEY?: unknown;
  JOURNEY_PRICE_API_KEY?: unknown;
  SESSION_SECRET?: unknown;
  JOURNEY_SUPPLIER_API_KEY?: unknown;
  JOURNEY_END_USER_SIGNING_SECRET?: unknown;
  /** Worker secret for the mcprush Protected Gateway. Compared with x-mcprush-token. */
  MCPRUSH_TOKEN?: unknown;
  /** Dedicated server-side Journey read-only key for /mcprush/mcp upstream calls. */
  MCPRUSH_JOURNEY_API_KEY?: unknown;
  /** Optional OpenAI Apps domain-verification token. Served at /.well-known/openai-apps-challenge when set. */
  OPENAI_APPS_CHALLENGE_TOKEN?: unknown;
  /** Shared secret for developer-portal prepaid credits at POST /billing/top-up. */
  BILLING_CREDIT_SECRET?: unknown;
  /** Stripe webhook signing secret for POST /billing/stripe/webhook. */
  STRIPE_WEBHOOK_SECRET?: unknown;
  JOURNEY_PRICING_FILE?: string;
  MCPRUSH_BILLING_PLAN?: string;
  MCPRUSH_INCLUDED_CALLS?: string;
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
  if (!proc.JOURNEY_PRICING_FILE && typeof env.JOURNEY_PRICING_FILE === 'string') proc.JOURNEY_PRICING_FILE = env.JOURNEY_PRICING_FILE;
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

type WorkerRuntime = Omit<ReturnType<typeof buildRuntime>, 'usage'> & { usage?: UsageSink };

let runtimePromise: Promise<WorkerRuntime> | undefined;

function runtime(env: WorkerEnv): Promise<WorkerRuntime> {
  if (!runtimePromise) {
    runtimePromise = loadWorkerConfig(env).then((cfg) => {
      const log = createLogger('info', (line) => console.log(line));
      const rt = buildRuntime(cfg, log);
      // Tool calls already emit through rt.usage. Attach Analytics Engine when the binding is present.
      return { ...rt, usage: usageWithAnalytics(rt.usage, env.USAGE_EVENTS, log) };
    });
  }
  return runtimePromise;
}

/** Tests replace the cached resolver. Production isolates keep one runtime. */
export function resetWorkerRuntimeForTests(): void {
  runtimePromise = undefined;
}

function wwwAuthenticate(resourceMetadata: string): string {
  return `Bearer realm="Journey", error="invalid_token", error_description="Send a verified Journey API key in x-api-key, or sign in at /oauth/sign-in. Keys are checked with Journey before any data is returned. Get a key at https://price.journeyfoods.io", resource_metadata="${resourceMetadata}"`;
}

function authResponse(status: number, message: string, resourceMetadata: string): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code: status === 403 ? -32003 : -32001, message }, id: null }), {
    status,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'www-authenticate': wwwAuthenticate(resourceMetadata),
    },
  });
}

function unauthorized(resourceMetadata: string, message = 'Authentication required. Send a verified Journey API key in the x-api-key header.'): Response {
  return authResponse(401, message, resourceMetadata);
}

function authStatus(e: unknown, resourceMetadata: string): Response {
  if (e instanceof AuthError) {
    const status = e.status === 403 ? 403 : e.status >= 500 ? 503 : 401;
    return authResponse(status, e.message, resourceMetadata);
  }
  return authResponse(503, 'Authentication is temporarily unavailable. No data was returned.', resourceMetadata);
}

/** CORS for browser-based MCP clients and connector setup. Credentials are headers, never cookies, on /mcp. */
export const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
  'access-control-allow-headers': 'Authorization, Content-Type, Accept, x-api-key, mcp-session-id, mcp-protocol-version, last-event-id, stripe-signature, x-journey-billing-secret',
  'access-control-expose-headers': 'WWW-Authenticate, mcp-session-id, mcp-protocol-version, Retry-After',
  'access-control-max-age': '86400',
};

function withCors(response: Response, request: Request): Response {
  const url = new URL(request.url);
  // The sign-in page is a top-level page, not an API.
  if (url.pathname === '/authorize') return response;
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(CORS_HEADERS)) if (!out.headers.has(k)) out.headers.set(k, v);
  return out;
}

function fallbackCtx(ctx?: ExecutionContext): ExecutionContext {
  return ctx ?? ({ waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext);
}

function oauthProtocolPath(pathname: string): boolean {
  return pathname === '/.well-known/oauth-authorization-server'
    || pathname === '/register'
    || pathname === '/authorize'
    || pathname === '/token';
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

function ledgerBilling(env: WorkerEnv, pricingFile?: string): BillingMeter | undefined {
  if (!isLedgerNamespace(env.ACCOUNT_LEDGER)) return undefined;
  return new BillingMeter(loadPricing(pricingFile), new DurableBillingStore(env.ACCOUNT_LEDGER));
}

async function billingSecrets(env: WorkerEnv) {
  return {
    creditSecret: await readSecretBinding(env.BILLING_CREDIT_SECRET, { optional: true }),
    stripeWebhookSecret: await readSecretBinding(env.STRIPE_WEBHOOK_SECRET, { optional: true }),
  };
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
  // Fail closed on every hosted request. Local stdio uses resolveLocalOperator and must not be used here.
  return rt.keys.resolve(apiKey);
}

function accountIndex(account: Account | undefined, apiKey: string | undefined): string {
  if (account?.id && (!apiKey || !leaksCredential(account.id, [apiKey]))) return account.id.slice(0, 96);
  if (apiKey) return `key:${fingerprint(apiKey)}`;
  return 'anonymous';
}

function bearerToken(request: Request): string | undefined {
  const header = request.headers.get('authorization');
  if (!header?.toLowerCase().startsWith('bearer ')) return undefined;
  const token = header.slice(7).trim();
  return token || undefined;
}

/** True when `value` is a credential or a long enough slice of one, including a slice taken before the check. */
function leaksCredential(value: string, secrets: string[]): boolean {
  const text = value.trim();
  if (!text) return false;
  return secrets.some((secret) => {
    if (!secret) return false;
    if (text.includes(secret) || (secret.includes(text) && text.length >= 8)) return true;
    return false;
  });
}

function callToolName(body: unknown, secrets: string[]): string {
  if (!body || typeof body !== 'object') return 'tools/call';
  const rec = body as { method?: unknown; params?: { name?: unknown } };
  const method = typeof rec.method === 'string' ? rec.method : '';
  if (method === 'tools/call' && typeof rec.params?.name === 'string') {
    const full = rec.params.name.trim();
    if (!full || leaksCredential(full, secrets)) return 'tools/call';
    const name = full.slice(0, 64);
    if (leaksCredential(name, secrets)) return 'tools/call';
    return name;
  }
  if (!method || leaksCredential(method, secrets)) return 'tools/call';
  const short = method.slice(0, 64);
  if (leaksCredential(short, secrets)) return 'tools/call';
  return short;
}

/** Auth and quota rejections never reach a tool handler, so they are recorded here. Failures are ignored. */
function recordRejection(
  rt: { usage?: UsageSink },
  request: Request,
  started: number,
  fields: { status: number; errorCode: string; accountId: string; tier: string; tool: string; auth: UsageEvent['auth']; secrets?: string[] },
): void {
  const secrets = (fields.secrets ?? []).filter((s) => s.length > 0);
  const rawUa = request.headers.get('user-agent') ?? undefined;
  const ua = rawUa && leaksCredential(rawUa, secrets) ? undefined : rawUa;
  const errorCode = leaksCredential(fields.errorCode, secrets) || leaksCredential(fields.errorCode.slice(0, 64), secrets) ? 'auth_error' : fields.errorCode.slice(0, 64);
  const tool = leaksCredential(fields.tool, secrets) || leaksCredential(fields.tool.slice(0, 64), secrets) ? 'tools/call' : fields.tool.slice(0, 64);
  safeEmit(rt.usage, {
    v: 1,
    ts: new Date().toISOString(),
    account: leaksCredential(fields.accountId, secrets) ? 'anonymous' : fields.accountId.slice(0, 96),
    tier: (fields.tier || 'unknown').slice(0, 64),
    auth: fields.auth,
    tool,
    outcome: 'error',
    error_code: errorCode,
    records: {},
    withheld: 0,
    cap_used_max: 0,
    client: classifyClient(undefined, ua),
    ...(ua ? { user_agent: ua.slice(0, 200) } : {}),
    transport: 'worker',
    latency_ms: Math.max(0, Date.now() - started),
    http_status: fields.status,
  });
}

async function handleMcp(
  request: Request,
  account: Account,
  data: JourneyData,
  enforcer: PolicyEnforcer,
  rt: Awaited<ReturnType<typeof runtime>>,
  opts?: { publicReadOnly?: boolean; billing?: BillingMeter; billingDeferSettle?: boolean; billingPending?: import('../src/billing/meter.js').BillingHold[] },
): Promise<Response> {
  const server = createMcpServer({
    account,
    data,
    enforcer,
    log: rt.log,
    usage: rt.usage,
    transport: 'worker',
    publicReadOnly: opts?.publicReadOnly,
    billing: opts?.billing,
    billingDeferSettle: opts?.billingDeferSettle,
    billingPending: opts?.billingPending,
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

/** One MCP request. x-api-key, session bearer tokens, and OAuth grants that unwrap to a key all end here. */
async function handleHostedMcp(request: Request, env: WorkerEnv): Promise<Response> {
  const resourceMetadata = resourceMetadataUrl(mcpResource(env));
  if (request.method !== 'POST') {
    return Response.json({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed. This server is stateless; use POST.' }, id: null }, { status: 405 });
  }
  const parsed = await readJson(request);
  if (!parsed) return unauthorized(resourceMetadata, 'The MCP request body must be JSON. No data was returned.');
  const replay = new Request(request.url, { method: 'POST', headers: request.headers, body: parsed.raw });
  const started = Date.now();
  const rt = await runtime(env);
  const apiKey = request.headers.get('x-api-key')?.trim();
  const bearer = bearerToken(request);
  const secrets = [apiKey, bearer].filter((s): s is string => Boolean(s));
  const tool = callToolName(parsed.body, secrets);
  const presentedAuth: UsageEvent['auth'] = bearer ? 'oauth' : 'api_key';
  let account: Account;
  try {
    account = await authenticate(replay, env, rt);
  } catch (e) {
    const status = e instanceof AuthError ? (e.status === 403 ? 403 : e.status >= 500 ? 503 : 401) : 503;
    recordRejection(rt, replay, started, {
      status,
      errorCode: e instanceof AuthError ? e.code : 'account_lookup_failed',
      accountId: accountIndex(undefined, apiKey),
      tier: 'unknown',
      tool,
      auth: presentedAuth,
      secrets,
    });
    return authStatus(e, resourceMetadata);
  }
  const enforcer = ledgerEnforcer(env, rt.policy);
  const billing = ledgerBilling(env, rt.cfg.pricingFile);
  if (!enforcer || !billing) {
    recordRejection(rt, replay, started, {
      status: 503,
      errorCode: 'ledger_unavailable',
      accountId: accountIndex(account, apiKey),
      tier: account.tier ?? 'unknown',
      tool,
      auth: account.authMethod,
      secrets,
    });
    return authResponse(503, 'Usage limits are temporarily unavailable. No data was returned.', resourceMetadata);
  }
  try {
    await enforcer.authorizeDataCall(account);
  } catch (e) {
    const status = e instanceof AuthError ? (e.status === 403 ? 403 : e.status >= 500 ? 503 : 401) : 503;
    recordRejection(rt, replay, started, {
      status,
      errorCode: e instanceof AuthError ? e.code : 'ledger_unavailable',
      accountId: accountIndex(account, apiKey),
      tier: account.tier ?? 'unknown',
      tool,
      auth: account.authMethod,
      secrets,
    });
    return authStatus(e, resourceMetadata);
  }
  return handleMcp(replay, account, rt.data, enforcer, rt, { billing });
}

function oauthProvider(env: WorkerEnv) {
  return createOAuthProvider(env, {
    serveMcp: async (request, apiEnv, apiKey) => {
      const billingPath = request.headers.get('x-journey-internal-billing');
      const raw = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.text();
      const headers = new Headers(request.headers);
      headers.set('x-api-key', apiKey);
      headers.delete('authorization');
      headers.delete('x-journey-internal-billing');
      if (billingPath === '/billing/account' || billingPath === '/billing/auto-replenish') {
        const origin = new URL(request.url).origin;
        return route(new Request(`${origin}${billingPath}`, { method: request.method, headers, body: raw }), apiEnv, fallbackCtx());
      }
      return handleHostedMcp(new Request(request.url, { method: request.method, headers, body: raw ?? '' }), apiEnv);
    },
    resolveKey: async (e, key) => (await runtime(e)).keys.resolve(key),
  });
}

async function route(request: Request, env: WorkerEnv, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS_HEADERS });
  if (request.method === 'GET' && url.pathname === '/') {
    return Response.json({
      ...publicDiscovery(`${url.origin}/mcp`, true),
      signIn: `${url.origin}/oauth/sign-in`,
      oauth: {
        protected_resource_metadata: resourceMetadataUrl(mcpResource(env)),
        authorization_server: `${url.origin}/.well-known/oauth-authorization-server`,
      },
    });
  }
  if (request.method === 'GET' && url.pathname === '/healthz') {
    return Response.json({ ok: true });
  }
  if (url.pathname === '/billing/pricing' || url.pathname.startsWith('/billing/')) {
    const billingBearer = bearerToken(request);
    if (billingBearer && isOAuthProviderToken(billingBearer) && env.OAUTH_KV && (url.pathname === '/billing/account' || url.pathname === '/billing/auto-replenish')) {
      const headers = new Headers(request.headers);
      headers.set('x-journey-internal-billing', url.pathname);
      const raw = request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.text();
      return oauthProvider(env).fetch(new Request(`${url.origin}/mcp`, { method: request.method, headers, body: raw }), env as never, ctx);
    }
    const rt = await runtime(env);
    let account: Account | undefined;
    if (url.pathname === '/billing/account' || url.pathname === '/billing/auto-replenish') {
      try {
        account = await authenticate(request, env, rt);
      } catch (e) {
        return authStatus(e, resourceMetadataUrl(mcpResource(env)));
      }
    }
    const billed = await handleBillingRequest(request, {
      pricing: rt.pricing,
      meter: ledgerBilling(env, rt.cfg.pricingFile),
      secrets: await billingSecrets(env),
      account,
    });
    if (billed) return billed;
  }
  if (request.method === 'GET' && url.pathname === '/.well-known/mcp/server-card.json') {
    return Response.json(SERVER_CARD);
  }
  if (request.method === 'GET' && url.pathname === '/.well-known/openai-apps-challenge') {
    return openaiAppsChallengeResponse(await readSecretBinding(env.OPENAI_APPS_CHALLENGE_TOKEN, { optional: true }));
  }
  if (request.method === 'GET' && (url.pathname === '/.well-known/oauth-protected-resource' || url.pathname.startsWith('/.well-known/oauth-protected-resource/'))) {
    return Response.json(hostedProtectedResourceMetadata(env));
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
    const started = Date.now();
    const res = await completeSignIn(apiKey, { resolve: (key) => rt.keys.resolve(key), sessions: sessionsOf(env) });
    if (res.status >= 400) {
      let errorCode = 'invalid_api_key';
      try {
        const body = await res.clone().json() as { error?: unknown };
        if (typeof body.error === 'string' && (!apiKey || !body.error.includes(apiKey))) errorCode = body.error.slice(0, 64);
      } catch {
        /* the status is enough when the body is not JSON */
      }
      recordRejection(rt, request, started, {
        status: res.status,
        errorCode,
        accountId: accountIndex(undefined, apiKey),
        tier: 'unknown',
        tool: 'oauth/sign-in',
        auth: 'api_key',
        secrets: apiKey ? [apiKey] : [],
      });
    }
    return res;
  }
  if (url.pathname === MCPRUSH_MCP_PATH) return handleMcprush(request, env);
  if (oauthProtocolPath(url.pathname)) {
    if (!env.OAUTH_KV) return Response.json({ error: 'not_found' }, { status: 404 });
    return oauthProvider(env).fetch(request, env as never, ctx);
  }
  // Every POST /mcp JSON-RPC method, including initialize and tools/list, requires credentials.
  const bearer = bearerToken(request);
  // OAuth grants unwrap to the pasted key, then follow the same verified x-api-key path.
  if (bearer && isOAuthProviderToken(bearer) && env.OAUTH_KV && (url.pathname === '/mcp' || url.pathname === '/billing/account' || url.pathname === '/billing/auto-replenish')) {
    return oauthProvider(env).fetch(request, env as never, ctx);
  }
  if (url.pathname !== '/mcp') return Response.json({ error: 'not_found' }, { status: 404 });
  return handleHostedMcp(request, env);
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx?: ExecutionContext): Promise<Response> {
    const headers = new Headers(request.headers);
    headers.delete('x-journey-internal-billing');
    const cleaned = new Request(request.url, { method: request.method, headers, body: request.method === 'GET' || request.method === 'HEAD' ? undefined : await request.text() });
    return withCors(await route(cleaned, env, fallbackCtx(ctx)), request);
  },
};

/**
 * mcprush Protected Gateway. Skips OAuth and x-api-key. Buyer identity is never forwarded.
 * /mcp authentication is not consulted and is not loosened.
 */
async function handleMcprush(request: Request, env: WorkerEnv): Promise<Response> {
  if (request.method !== 'POST') {
    return jsonRpcError(405, -32000, 'Method not allowed. This server is stateless; use POST.');
  }
  if (!(await authorizeMcprushRequest(request, env))) {
    return mcprushUnauthorized();
  }
  const journeyKey = await readMcprushJourneyApiKey(env);
  if (!journeyKey) {
    return mcprushUnavailable('The mcprush gateway is missing MCPRUSH_JOURNEY_API_KEY. No data was returned.');
  }
  const parsed = await readJson(request);
  if (!parsed) return jsonRpcError(401, -32001, 'The MCP request body must be JSON. No data was returned.');
  const id = rpcId(parsed.body);
  const blocked = blockedMcprushCall(parsed.body);
  if (blocked) {
    return jsonRpcError(200, -32601, `Tool ${blocked.name} is not available on the mcprush gateway. No change was made.`, blocked.id);
  }
  const replay = stripBuyerCredentials(request, parsed.raw);
  const pending: import('../src/billing/meter.js').BillingHold[] = [];
  let billing: BillingMeter | undefined;
  let account: Account | undefined;
  try {
    return await withMcprushTimeout(async (signal) => {
      const rt = await runtime(env);
      throwIfAborted(signal);
      const included = Number(typeof env.MCPRUSH_INCLUDED_CALLS === 'string' ? env.MCPRUSH_INCLUDED_CALLS : '');
      account = mcprushAccount(journeyKey, typeof env.MCPRUSH_BILLING_PLAN === 'string' ? env.MCPRUSH_BILLING_PLAN : 'developer', Number.isFinite(included) && included > 0 ? included : undefined);
      const enforcer = ledgerEnforcer(env, rt.policy);
      billing = ledgerBilling(env, rt.cfg.pricingFile);
      if (!enforcer || !billing) {
        return mcprushUnavailable('Usage limits are temporarily unavailable. No data was returned.');
      }
      // Request-scoped client so a timeout abort cannot cancel /mcp traffic on the shared runtime.
      const data = new RestJourneyData(rt.cfg, rt.log, abortableFetch(signal));
      const response = await handleMcp(replay, account, data, enforcer, rt, { publicReadOnly: true, billing, billingDeferSettle: true, billingPending: pending });
      throwIfAborted(signal);
      const capped = await capMcprushResponse(response, id);
      if (capped.status >= 400) {
        for (const hold of pending) await billing.release(account, hold);
        pending.length = 0;
        return capped;
      }
      for (const hold of pending) await billing.settle(account, hold);
      pending.length = 0;
      return capped;
    });
  } catch (e) {
    if (billing && account) {
      for (const hold of pending) await billing.release(account, hold).catch(() => undefined);
    }
    if (isTimeoutError(e)) {
      return jsonRpcError(504, -32000, 'The mcprush gateway timed out after 42 seconds. No data was returned.', id);
    }
    return jsonRpcError(503, -32603, 'The mcprush gateway is temporarily unavailable. No data was returned.', id);
  }
}
