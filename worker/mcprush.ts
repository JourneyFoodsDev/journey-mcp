import { createHash, timingSafeEqual } from 'node:crypto';
import { readSecretBinding } from '../src/auth/end-user.js';
import type { Account } from '../src/auth/account.js';
import { PUBLIC_READ_TOOL_NAMES, WRITE_TOOL_NAMES, COMPANY_READ_TOOL_NAMES } from '../src/tools.js';

/** Streamable HTTP path for the mcprush Protected Gateway. Existing /mcp auth is unchanged. */
export const MCPRUSH_MCP_PATH = '/mcprush/mcp';
/** Stay inside mcprush's 44-second scan limit. */
export const MCPRUSH_TIMEOUT_MS = 42_000;
/** mcprush drops oversized bodies; keep every response at or under 256 KiB. */
export const MCPRUSH_MAX_RESPONSE_BYTES = 262_144;

const PUBLIC_READ = new Set<string>(PUBLIC_READ_TOOL_NAMES);
const BLOCKED = new Set<string>([...WRITE_TOOL_NAMES, ...COMPANY_READ_TOOL_NAMES]);

export interface McprushSecrets {
  MCPRUSH_TOKEN?: unknown;
  MCPRUSH_JOURNEY_API_KEY?: unknown;
}

export function jsonRpcError(status: number, code: number, message: string, id: unknown = null): Response {
  return new Response(JSON.stringify({ jsonrpc: '2.0', error: { code, message }, id: id ?? null }), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });
}

export function mcprushUnauthorized(message = 'Authentication required. Send the mcprush gateway token in the x-mcprush-token header.'): Response {
  return jsonRpcError(401, -32001, message);
}

export function mcprushUnavailable(message: string): Response {
  return jsonRpcError(503, -32001, message);
}

/**
 * Compare gateway tokens without leaking length or content through timing.
 * SHA-256 first so the buffers are always 32 bytes, then timingSafeEqual.
 */
export function timingSafeTokenEqual(provided: string, expected: string): boolean {
  const left = createHash('sha256').update(provided, 'utf8').digest();
  const right = createHash('sha256').update(expected, 'utf8').digest();
  return timingSafeEqual(left, right);
}

export async function readMcprushToken(env: McprushSecrets): Promise<string | undefined> {
  return readSecretBinding(env.MCPRUSH_TOKEN, { optional: true });
}

export async function readMcprushJourneyApiKey(env: McprushSecrets): Promise<string | undefined> {
  return readSecretBinding(env.MCPRUSH_JOURNEY_API_KEY, { optional: true });
}

/** Fail closed: missing/empty Worker secret, missing header, or mismatch is unauthorized. */
export async function authorizeMcprushRequest(request: Request, env: McprushSecrets): Promise<boolean> {
  const expected = await readMcprushToken(env);
  const provided = request.headers.get('x-mcprush-token')?.trim() ?? '';
  if (!expected || !provided) {
    if (expected) timingSafeTokenEqual(provided, expected);
    else timingSafeTokenEqual(provided, provided || 'missing');
    return false;
  }
  return timingSafeTokenEqual(provided, expected);
}

/** Server-side Journey identity. No buyer key, company, or user is copied from the request. */
export function mcprushAccount(journeyApiKey: string, billingPlan = 'developer', includedCalls?: number): Account {
  return {
    id: 'acct:mcprush',
    tier: 'enterprise',
    status: 'active',
    authMethod: 'api_key',
    scopes: ['journey:read'],
    upstreamApiKey: journeyApiKey,
    billingPlan,
    billingMode: 'subscription',
    ...(includedCalls != null ? { includedCalls } : {}),
  };
}

export function rpcId(body: unknown): unknown {
  if (body && typeof body === 'object' && !Array.isArray(body) && 'id' in body) return (body as { id: unknown }).id;
  return null;
}

function toolCalls(body: unknown): { name: string; id: unknown }[] {
  const msgs = Array.isArray(body) ? body : [body];
  const out: { name: string; id: unknown }[] = [];
  for (const msg of msgs) {
    if (!msg || typeof msg !== 'object') continue;
    const rec = msg as { method?: unknown; id?: unknown; params?: { name?: unknown } };
    if (rec.method === 'tools/call' && typeof rec.params?.name === 'string') {
      out.push({ name: rec.params.name.trim(), id: rec.id ?? null });
    }
  }
  return out;
}

/** Write tools and company product tools are rejected before the MCP server runs. */
export function blockedMcprushCall(body: unknown): { name: string; id: unknown } | undefined {
  for (const call of toolCalls(body)) {
    if (!call.name || BLOCKED.has(call.name) || !PUBLIC_READ.has(call.name)) return call;
  }
  return undefined;
}

export function stripBuyerCredentials(request: Request, rawBody: string): Request {
  const headers = new Headers(request.headers);
  headers.delete('authorization');
  headers.delete('x-api-key');
  headers.delete('x-mcprush-token');
  return new Request(request.url, { method: 'POST', headers, body: rawBody });
}

function timeoutError(): Error {
  return Object.assign(new Error('timeout'), { code: 'timeout' });
}

function combineAbortSignals(signals: AbortSignal[]): AbortSignal {
  const live = signals.filter(Boolean);
  if (live.length === 1) return live[0];
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(live);
  const controller = new AbortController();
  for (const signal of live) {
    if (signal.aborted) {
      controller.abort(signal.reason);
      return controller.signal;
    }
    signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
  }
  return controller.signal;
}

/** Fetch wrapper that cancels upstream Journey calls when the gateway timeout fires. */
export function abortableFetch(signal: AbortSignal, fetchImpl: typeof fetch = (input, init) => fetch(input, init)): typeof fetch {
  return ((input: RequestInfo | URL, init?: RequestInit) => {
    const combined = combineAbortSignals([signal, init?.signal].filter((s): s is AbortSignal => Boolean(s)));
    return fetchImpl(input, { ...init, signal: combined });
  }) as typeof fetch;
}

export async function withMcprushTimeout<T>(work: (signal: AbortSignal) => Promise<T>, ms = MCPRUSH_TIMEOUT_MS): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(controller.signal),
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(timeoutError());
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function throwIfAborted(signal: AbortSignal): void {
  if (signal.aborted) throw timeoutError();
}

export async function capMcprushResponse(response: Response, id: unknown = null): Promise<Response> {
  const buf = new Uint8Array(await response.arrayBuffer());
  if (buf.byteLength > MCPRUSH_MAX_RESPONSE_BYTES) {
    return jsonRpcError(502, -32000, 'Response exceeds the 256 KiB mcprush gateway limit. No data was returned.', id);
  }
  return new Response(buf, { status: response.status, statusText: response.statusText, headers: response.headers });
}

export function isTimeoutError(e: unknown): boolean {
  return Boolean(e && typeof e === 'object' && (e as { code?: unknown }).code === 'timeout');
}
