import { afterEach, describe, expect, it } from 'vitest';
import { openStdioAccount } from '../src/cli.js';
import { buildRuntime } from '../src/runtime.js';
import { ApiKeyResolver } from '../src/auth/api-key.js';
import { AuthError } from '../src/errors.js';
import { fingerprint } from '../src/auth/account.js';
import { silentLogger } from '../src/logger.js';
import worker, { resetWorkerRuntimeForTests } from '../worker/index.js';

const OPERATOR_KEY = 'operator-price-key';

function host(resolveLocalOperator: (key: string) => Promise<never>): Parameters<typeof openStdioAccount>[0] {
  return {
    cfg: { priceApiKey: OPERATOR_KEY, apiKey: undefined },
    keys: { resolveLocalOperator },
    log: silentLogger,
  };
}

describe('local stdio startup', () => {
  const envKeys = ['JOURNEY_PRICE_API_KEY', 'JOURNEY_API_KEY', 'JOURNEY_PRICE_API_BASE_URL', 'JOURNEY_USAGE_EVENTS'] as const;
  const previous = new Map<string, string | undefined>();

  afterEach(() => {
    for (const key of envKeys) {
      const value = previous.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    previous.clear();
    Reflect.deleteProperty(globalThis, 'fetch');
    resetWorkerRuntimeForTests();
  });

  function useEnv(values: Record<string, string | undefined>) {
    for (const key of envKeys) if (!previous.has(key)) previous.set(key, process.env[key]);
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  it('continues when resolveLocalOperator throws a timeout instead of exiting', async () => {
    const account = await openStdioAccount(host(async () => {
      throw new Error('The operation was aborted due to timeout');
    }));
    expect(account).toMatchObject({ authMethod: 'local', tier: null, id: `key:${fingerprint(OPERATOR_KEY)}` });
    expect(account.upstreamApiKey).toBeUndefined();
    expect(JSON.stringify(account)).not.toContain(OPERATOR_KEY);
  });

  it('still refuses a key Journey has rejected', async () => {
    await expect(openStdioAccount(host(async () => {
      throw new AuthError('The Journey API key is invalid or revoked.', 'invalid_api_key', 401);
    }))).rejects.toMatchObject({ status: 401, code: 'invalid_api_key' });
    await expect(openStdioAccount(host(async () => {
      throw new AuthError('This Journey API key is inactive or revoked.', 'key_revoked', 403);
    }))).rejects.toMatchObject({ status: 403 });
  });

  it('starts from the process key when the account endpoint returns 503 and does not cache it', async () => {
    useEnv({
      JOURNEY_PRICE_API_KEY: OPERATOR_KEY,
      JOURNEY_API_KEY: undefined,
      JOURNEY_PRICE_API_BASE_URL: 'https://price.example.test',
      JOURNEY_USAGE_EVENTS: 'off',
    });
    globalThis.fetch = (async () => new Response('unavailable', { status: 503 })) as typeof fetch;
    const rt = buildRuntime();
    const account = await openStdioAccount(rt);
    expect(account.authMethod).toBe('local');
    expect(account.id).toBe(`key:${fingerprint(OPERATOR_KEY)}`);
    expect(account.upstreamApiKey).toBeUndefined();
    expect(JSON.stringify(account)).not.toContain(OPERATOR_KEY);
    await expect(rt.keys.resolve(OPERATOR_KEY)).rejects.toMatchObject({ status: 503, code: 'account_lookup_failed' });
  });

  it('starts when the account endpoint times out at the resolver', async () => {
    useEnv({
      JOURNEY_PRICE_API_KEY: OPERATOR_KEY,
      JOURNEY_API_KEY: 'dev-operator-key',
      JOURNEY_PRICE_API_BASE_URL: 'https://price.example.test',
      JOURNEY_USAGE_EVENTS: 'off',
    });
    globalThis.fetch = (async () => { throw new Error('timed out'); }) as typeof fetch;
    const rt = buildRuntime();
    const account = await openStdioAccount(rt);
    expect(account).toMatchObject({ authMethod: 'local', upstreamApiKey: 'dev-operator-key' });
    expect(account.id).toBe(`key:${fingerprint(OPERATOR_KEY)}`);
    expect(JSON.stringify({ id: account.id, tier: account.tier, authMethod: account.authMethod })).not.toContain(OPERATOR_KEY);
    await expect(new ApiKeyResolver(undefined, silentLogger, globalThis.fetch, 60_000, 'https://price.example.test').resolve(OPERATOR_KEY)).rejects.toMatchObject({ status: 503 });
  });
});

describe('hosted worker stays fail-closed while stdio would start', () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'fetch');
    resetWorkerRuntimeForTests();
  });

  it('returns 503 for a tools/call when account verification is unavailable and does not serve data', async () => {
    globalThis.fetch = (async () => new Response('unavailable', { status: 502 })) as typeof fetch;
    const res = await worker.fetch(new Request('https://mcp.journeyfoods.io/mcp', {
      method: 'POST',
      headers: { Accept: 'application/json, text/event-stream', 'content-type': 'application/json', 'x-api-key': OPERATOR_KEY },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_suppliers', arguments: { query: 'oat' } } }),
    }), {
      JOURNEY_PRICE_API_BASE: 'https://price.example.test',
      JOURNEY_DEV_API_BASE: 'https://dev.example.test',
    });
    expect(res.status).toBe(503);
    const body = JSON.stringify(await res.json());
    expect(body).not.toContain(OPERATOR_KEY);
    expect(body).not.toMatch(/Supplier /);
  });
});
