import { AsyncLocalStorage } from 'node:async_hooks';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { loadConfig } from '../src/config.js';
import { createLogger } from '../src/logger.js';
import { buildRuntime } from '../src/runtime.js';
import { createMcpServer } from '../src/server.js';
import { readSecretBinding } from '../src/auth/end-user.js';
import { fingerprint, type Account } from '../src/auth/account.js';
import { AuthError } from '../src/errors.js';
import { DurableLedgerStore, isLedgerNamespace } from '../src/policy/durable-ledger.js';
import { PolicyEnforcer } from '../src/policy/enforcer.js';
import { classifyClient, leaksCredential, safeEmit, usageWithAnalytics, type AnalyticsEngineDataset, type UsageEvent, type UsageSink } from '../src/telemetry/usage-events.js';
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
  /** Analytics Engine dataset `journey_mcp_usage`. Writes are best-effort and never required for a tool call. */
  USAGE_EVENTS?: AnalyticsEngineDataset;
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

function authHttpStatus(e: unknown): number {
  if (e instanceof AuthError) return e.code === 'insufficient_scope' || e.status === 403 ? 403 : e.status >= 500 ? 503 : 401;
  return 503;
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

function requestSecrets(request: Request, extra: Array<string | undefined> = []): string[] {
  return [request.headers.get('x-api-key')?.trim(), bearerToken(request), ...extra].filter((s): s is string => Boolean(s));
}

/** x-api-key stays an API-key call. A bearer with no x-api-key is OAuth, or an agent token when the account says so. */
function presentedAuth(request: Request, account?: Account): UsageEvent['auth'] {
  if (request.headers.get('x-api-key') !== null) return account?.authMethod ?? 'api_key';
  const bearer = bearerToken(request);
  if (bearer && (account?.authMethod === 'agent' || isAgentAccessToken(bearer))) return 'agent';
  if (bearer) return 'oauth';
  return account?.authMethod ?? 'api_key';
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

async function toolNameOf(request: Request, secrets: string[]): Promise<string> {
  try {
    const raw = await request.clone().text();
    return callToolName(raw.trim() ? JSON.parse(raw) : undefined, secrets);
  } catch {
    return 'tools/call';
  }
}

function safeCode(value: string, secrets: string[], fallback: string): string {
  if (leaksCredential(value, secrets) || leaksCredential(value.slice(0, 64), secrets)) return fallback;
  return value.slice(0, 64);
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
  const ua = rawUa && !leaksCredential(rawUa, secrets) && !leaksCredential(rawUa.slice(0, 200), secrets) ? rawUa : undefined;
  const errorCode = safeCode(fields.errorCode, secrets, 'auth_error');
  const tool = safeCode(fields.tool, secrets, 'tools/call');
  safeEmit(rt.usage, {
    v: 1,
    ts: new Date().toISOString(),
    account: leaksCredential(fields.accountId, secrets) || leaksCredential(fields.accountId.slice(0, 96), secrets) ? 'anonymous' : fields.accountId.slice(0, 96),
    tier: safeCode(fields.tier || 'unknown', secrets, 'unknown'),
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

/** AuthError.code from the sign-in key check. The HTML page collapses quota and revocation into one 403. */
const signInFailure = new AsyncLocalStorage<{ code?: string }>();

function noteSignInFailure(e: unknown): void {
  const slot = signInFailure.getStore();
  if (!slot || slot.code) return;
  slot.code = e instanceof AuthError ? e.code : 'account_lookup_failed';
}

async function emitRejection(env: WorkerEnv, request: Request, started: number, fields: Parameters<typeof recordRejection>[3]): Promise<void> {
  try {
    recordRejection(await runtime(env), request, started, fields);
  } catch {
    /* a usage write must not change the auth response */
  }
}

function withAuth(sink: UsageSink | undefined, auth: UsageEvent['auth']): UsageSink | undefined {
  if (!sink) return sink;
  return { emit: (event) => sink.emit({ ...event, auth }) };
}

/** Our auth and quota responses are JSON-RPC. The OAuth provider's own 401 is not, so it still needs a point. */
async function isRecordedAuthResponse(res: Response): Promise<boolean> {
  try {
    const body = await res.clone().json() as { jsonrpc?: unknown; error?: { code?: unknown } };
    return body?.jsonrpc === '2.0' && typeof body.error?.code === 'number';
  } catch {
    return false;
  }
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
export async function serveMcpAccount(request: Request, env: WorkerEnv, account: Account, started = Date.now()): Promise<Response> {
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
  const secrets = requestSecrets(request, [account.upstreamApiKey, account.appToken]);
  const tool = callToolName(body, secrets);
  const auth = presentedAuth(request, account);
  const indexKey = request.headers.get('x-api-key')?.trim() || account.upstreamApiKey;
  let enforcer = rt.enforcer;
  if (isDataRpc(body)) {
    const durable = ledgerEnforcer(env, rt.policy);
    if (!durable) {
      recordRejection(rt, request, started, {
        status: 503,
        errorCode: 'ledger_unavailable',
        accountId: accountIndex(account, indexKey),
        tier: account.tier ?? 'unknown',
        tool,
        auth,
        secrets,
      });
      return authResponse(503, 'Usage limits are temporarily unavailable. No data was returned.');
    }
    try {
      await durable.authorizeDataCall(account);
    } catch (e) {
      recordRejection(rt, request, started, {
        status: authHttpStatus(e),
        errorCode: e instanceof AuthError ? e.code : 'ledger_unavailable',
        accountId: accountIndex(account, indexKey),
        tier: account.tier ?? 'unknown',
        tool,
        auth,
        secrets,
      });
      return authStatus(e);
    }
    enforcer = durable;
  }
  const rawUa = request.headers.get('user-agent') ?? undefined;
  const userAgent = rawUa && !leaksCredential(rawUa, secrets) && !leaksCredential(rawUa.slice(0, 200), secrets) ? rawUa : undefined;
  const server = createMcpServer({
    account,
    data: rt.data,
    enforcer,
    log: rt.log,
    usage: withAuth(rt.usage, auth),
    transport: 'worker',
    client: () => ({ userAgent }),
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
  const started = Date.now();
  const rt = await runtime(env);
  const secrets = requestSecrets(request, [apiKey]);
  let account: Account;
  try {
    account = await rt.keys.resolve(apiKey);
  } catch (e) {
    recordRejection(rt, request, started, {
      status: authHttpStatus(e),
      errorCode: e instanceof AuthError ? e.code : 'account_lookup_failed',
      accountId: accountIndex(undefined, apiKey),
      tier: 'unknown',
      tool: await toolNameOf(request, secrets),
      auth: presentedAuth(request),
      secrets,
    });
    return authStatus(e);
  }
  return serveMcpAccount(request, env, account, started);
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
    const started = Date.now();
    // x-api-key: unchanged path for Claude Code, Cursor and scripts.
    const apiKey = request.headers.get('x-api-key');
    if (apiKey !== null) {
      if (!apiKey.trim()) {
        await emitRejection(env, request, started, {
          status: 401,
          errorCode: 'missing_credentials',
          accountId: 'anonymous',
          tier: 'unknown',
          tool: await toolNameOf(request, []),
          auth: 'api_key',
          secrets: [],
        });
        return unauthorized();
      }
      return serveMcp(request, env, apiKey.trim());
    }
    // No credential at all: point the client at OAuth discovery (MCP authorization spec, RFC 9728).
    const header = request.headers.get('authorization');
    const bearer = header?.match(/^Bearer\s+(\S+)/i)?.[1];
    if (bearer && isAgentAccessToken(bearer)) {
      try {
        const account = await accountFromAgentToken(bearer, env, url.origin);
        return serveMcpAccount(request, env, account, started);
      } catch (e) {
        const secrets = requestSecrets(request);
        await emitRejection(env, request, started, {
          status: authHttpStatus(e),
          errorCode: e instanceof AuthError ? e.code : 'invalid_token',
          accountId: 'anonymous',
          tier: 'unknown',
          tool: await toolNameOf(request, secrets),
          auth: 'agent',
          secrets,
        });
        return authStatus(e, resourceMetadataUrl(mcpResource(env)));
      }
    }
    if (bearer && (bearer.startsWith('jf_agent_') || bearer.startsWith('jf_live_'))) {
      const secrets = [bearer];
      await emitRejection(env, request, started, {
        status: 401,
        errorCode: 'invalid_api_key',
        accountId: accountIndex(undefined, bearer),
        tier: 'unknown',
        tool: await toolNameOf(request, secrets),
        auth: 'oauth',
        secrets,
      });
      return unauthorized('The Journey API key is invalid.', resourceMetadataUrl(mcpResource(env)));
    }
    if (!header) {
      await emitRejection(env, request, started, {
        status: 401,
        errorCode: 'missing_credentials',
        accountId: 'anonymous',
        tier: 'unknown',
        tool: await toolNameOf(request, []),
        auth: 'api_key',
        secrets: [],
      });
      return unauthorized(undefined, resourceMetadataUrl(mcpResource(env)));
    }
  }
  if (!env.OAUTH_KV) return Response.json({ error: 'not_found' }, { status: 404 });
  const provider = createOAuthProvider(env, {
    serveMcp,
    resolveKey: async (e, key) => {
      try {
        return await (await runtime(e)).keys.resolve(key);
      } catch (err) {
        noteSignInFailure(err);
        throw err;
      }
    },
  });
  // Some clients probe the root form of RFC 9728 metadata; serve the same document as the /mcp form.
  if (url.pathname === '/.well-known/oauth-protected-resource') {
    const canonical = new URL(resourceMetadataUrl(mcpResource(env)));
    if (canonical.pathname !== url.pathname) return provider.fetch(new Request(canonical.href, request), env as any, ctx);
  }
  // Bearer tokens on /mcp, OAuth metadata, /register, /authorize and /token.
  const started = Date.now();
  const peeked = request.method === 'POST' ? request.clone() : undefined;
  const res = await provider.fetch(request, env as any, ctx);
  const recordOauth = res.status >= 400 && (url.pathname === '/mcp' || (url.pathname === '/authorize' && request.method === 'POST'));
  if (recordOauth && !(url.pathname === '/mcp' && await isRecordedAuthResponse(res))) {
    await recordProviderRejection(env, request, res, started, peeked);
  }
  return res;
}

function htmlSlot(page: string, pattern: RegExp): string {
  return pattern.exec(page)?.[1] ?? '';
}

/**
 * Sign-in HTML does not carry AuthError.code. The key check uses the stashed code.
 * Page labels come only from `<title>` and the error alert. `client_name` and `redirect_host`
 * are echoed elsewhere on the page and must not decide the code.
 */
function authorizeFailureCode(status: number, fields: { apiKey?: string; handle: string; page: string }): string {
  const owned = `${htmlSlot(fields.page, /<title>([^<]*)<\/title>/i)}\n${htmlSlot(fields.page, /<div class="error"[^>]*>([^<]*)<\/div>/i)}`;
  if (owned.includes('Sign-in expired')) return 'sign_in_expired';
  if (owned.includes('Paste your Journey API key to continue')) return 'missing_credentials';
  if (owned.includes('Authorization error')) return 'authorization_error';
  if (owned.includes('could not be verified')) return 'client_unverified';
  if (status >= 500 || owned.includes('could not check that key')) return 'account_lookup_failed';
  if (status === 401 || owned.includes('was not accepted')) return 'invalid_api_key';
  if (!fields.handle) return 'sign_in_expired';
  if (!fields.apiKey) return 'missing_credentials';
  return 'auth_error';
}

async function recordProviderRejection(env: WorkerEnv, request: Request, res: Response, started: number, peeked: Request | undefined): Promise<void> {
  const url = new URL(request.url);
  if (url.pathname === '/authorize') {
    let apiKey: string | undefined;
    let handle = '';
    try {
      const form = await peeked?.formData();
      const value = form?.get('api_key');
      apiKey = typeof value === 'string' ? value.trim() || undefined : undefined;
      handle = String(form?.get('handle') ?? '');
    } catch {
      apiKey = undefined;
    }
    const secrets = apiKey ? [apiKey] : [];
    const noted = signInFailure.getStore()?.code;
    let page = '';
    try {
      page = await res.clone().text();
    } catch {
      page = '';
    }
    const errorCode = noted ?? authorizeFailureCode(res.status, { apiKey, handle, page });
    await emitRejection(env, request, started, {
      status: res.status,
      errorCode,
      accountId: accountIndex(undefined, noted ? apiKey : undefined),
      tier: 'unknown',
      tool: 'oauth/sign-in',
      auth: 'api_key',
      secrets,
    });
    return;
  }
  const apiKey = request.headers.get('x-api-key')?.trim();
  const secrets = requestSecrets(request);
  let body: unknown;
  try {
    const raw = peeked ? await peeked.text() : '';
    body = raw.trim() ? JSON.parse(raw) : undefined;
  } catch {
    body = undefined;
  }
  let errorCode = res.status >= 500 ? 'account_lookup_failed' : res.status === 403 ? 'key_revoked' : 'invalid_token';
  try {
    const parsed = await res.clone().json() as { error?: unknown };
    if (typeof parsed.error === 'string') errorCode = safeCode(parsed.error, secrets, errorCode);
  } catch {
    /* the status is enough when the body is not JSON */
  }
  await emitRejection(env, request, started, {
    status: res.status,
    errorCode,
    accountId: accountIndex(undefined, apiKey),
    tier: 'unknown',
    tool: callToolName(body, secrets),
    auth: presentedAuth(request),
    secrets,
  });
}

export default {
  async fetch(request: Request, env: WorkerEnv, ctx?: ExecutionContext): Promise<Response> {
    const fallbackCtx = ctx ?? ({ waitUntil() {}, passThroughOnException() {}, props: {} } as unknown as ExecutionContext);
    return signInFailure.run({}, async () => withCors(await route(request, env, fallbackCtx), request));
  },
};
