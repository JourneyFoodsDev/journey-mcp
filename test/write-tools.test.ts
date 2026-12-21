import { describe, expect, it } from 'vitest';
import { ApiKeyResolver } from '../src/auth/api-key.js';
import { RestJourneyData } from '../src/api/rest-adapter.js';
import { loadConfig } from '../src/config.js';
import { silentLogger } from '../src/logger.js';
import { WRITE_TOOL_NAMES } from '../src/tools.js';
import { account, connect, MockData } from './helpers.js';

const writeAccount = (companyId: string, scopes = ['journey:read', 'journey:write']) =>
  account('startup', `acct:${companyId}`, { companyId, scopes, upstreamApiKey: `key-${companyId}` });

describe('write tool availability', () => {
  it('hides write tools from a read-only key and from a write key with no company', async () => {
    const read = await connect();
    const unscoped = await connect({ account: account('startup', 'acct:x', { scopes: ['journey:read', 'journey:write'] }) });
    for (const client of [read.client, unscoped.client]) {
      const names = (await client.listTools()).tools.map((tool) => tool.name);
      for (const tool of WRITE_TOOL_NAMES) expect(names).not.toContain(tool);
    }
  });

  it('lists write tools only for a company key that can write', async () => {
    const { client } = await connect({ account: writeAccount('co-a') });
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const tool of WRITE_TOOL_NAMES) expect(names).toContain(tool);
    const quote = (await client.listTools()).tools.find((tool) => tool.name === 'request_quotes');
    expect(quote?.annotations?.readOnlyHint).toBe(false);
    expect(quote?.description).toContain('Nothing is emailed or sent');
    expect(JSON.stringify(quote).includes('Journey AI')).toBe(false);
  });
});

describe('company isolation for writes', () => {
  it('proposes a quote draft and does not send it', async () => {
    const data = new MockData();
    const { call } = await connect({ account: writeAccount('co-a'), data });
    const result = await call('request_quotes', { ingredient: 'Oat flour', quantity: '1000 kg', idempotency_key: 'quote-oat-1' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: 'pending_confirmation', emailed: false, sent: false });
    expect(result.structuredContent.message).toContain('I need your confirmation before I change anything.');
    expect(result.structuredContent.pendingAction.tool).toBe('request_quotes');
    expect(data.sends).toBe(0);
  });

  it('does not reveal or change another company formula', async () => {
    const data = new MockData();
    const original = [{ id: 'existing', weight: 40, unit: 'g', percentage: 80, price: 1.25 }];
    data.formulas.set('bar-a', { companyId: 'co-a', name: 'Alpha Bar', ingredients: original.map((row) => ({ ...row })) });
    data.formulas.set('bar-b', { companyId: 'co-b', name: 'Beta Bar', ingredients: [{ id: 'secret', weight: 10 }] });
    data.privateIngredients.set('house-b', 'co-b');
    const { call } = await connect({ account: writeAccount('co-a'), data });

    const foreign = await call('add_to_product', { product_id: 'bar-b', ingredient_id: 'oats', weight: 5 });
    expect(foreign.isError).toBe(true);
    expect(foreign.json.error).toBe('not_found');
    expect(JSON.stringify(foreign.json)).not.toContain('Beta');
    expect(data.formulas.get('bar-b')?.ingredients).toEqual([{ id: 'secret', weight: 10 }]);

    const privateIngredient = await call('add_to_product', { product_id: 'bar-a', ingredient_id: 'house-b' });
    expect(privateIngredient.json.error).toBe('not_found');
    expect(JSON.stringify(privateIngredient.json)).not.toContain('house-b');

    const proposed = await call('add_to_product', { product_id: 'bar-a', ingredient_id: 'oats', weight: 12, unit: 'g' });
    expect(proposed.isError).toBeFalsy();
    expect(proposed.structuredContent.pendingAction.summary).toContain('Alpha Bar');
    expect(data.formulas.get('bar-a')?.ingredients).toEqual(original);

    const watch = await call('create_watch', { ingredient_id: 'house-b', signals: ['recall'] });
    expect(watch.json.error).toBe('not_found');
    expect(data.sends).toBe(0);
  });

  it('returns another company product as not found on read', async () => {
    const data = new MockData();
    data.formulas.set('bbbbbbbbbbbbbbbbbbbbbbb2', { companyId: 'co-b', name: 'Beta Bar', ingredients: [{ id: 'secret' }] });
    const { call } = await connect({
      account: account('startup', 'acct:co-a', { companyId: 'co-a', appToken: 'session', scopes: ['journey:read'] }),
      data,
    });
    const result = await call('get_product', { product_id: 'bbbbbbbbbbbbbbbbbbbbbbb2' });
    expect(result.isError).toBe(true);
    expect(result.json.error).toBe('not_found');
    expect(JSON.stringify(result.json)).not.toContain('Beta');
  });
});

describe('agent API transport', () => {
  it('posts the caller key to the agent API and does not ask the API to send mail', async () => {
    const seen: { url: string; headers: Record<string, string>; body?: string }[] = [];
    const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
      seen.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string>, body: typeof init?.body === 'string' ? init.body : undefined });
      return new Response(JSON.stringify({
        status: 'pending_confirmation',
        message: 'I need your confirmation before I change anything. Save a quote draft for Oat flour.',
        pendingAction: { id: 'a1', tool: 'request_quotes', summary: 'Save a quote draft for Oat flour.', args: {} },
        emailed: false,
        sent: false,
      }), { status: 201, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    const data = new RestJourneyData(loadConfig({
      JOURNEY_API_BASE_URL: 'https://dev.example.test',
      JOURNEY_AGENT_API_BASE_URL: 'https://api.example.test/',
    }), silentLogger, fetchImpl);
    const result = await data.requestQuotes(
      { ingredient: 'Oat flour', quantity: '1000 kg', idempotency_key: 'quote-oat-1' },
      { apiKey: 'company-key', endUser: { companyId: 'co-a' } },
    );
    expect(result).toMatchObject({ emailed: false, sent: false });
    expect(seen[0].url).toBe('https://api.example.test/api/v1/agent/quotes');
    expect(seen[0].headers['x-api-key']).toBe('company-key');
    expect(seen[0].headers['Idempotency-Key']).toBe('quote-oat-1');
    expect(seen[0].body).not.toContain('emailed');
    expect(seen[0].body).not.toContain('sent');
    expect(seen[0].headers['x-api-key']).not.toBe('test-key-not-real');
  });

  it('does not set an agent API base unless JOURNEY_AGENT_API_BASE_URL is set', () => {
    expect(loadConfig({}).agentApiBaseUrl).toBeUndefined();
    expect(loadConfig({ JOURNEY_APP_API_BASE_URL: 'https://fallback.example.test' }).agentApiBaseUrl).toBeUndefined();
  });
});

describe('agent session scopes', () => {
  it('binds the key to the company and scopes from the session, and ignores an invented scope', async () => {
    const fetchImpl = (async (input: URL | string) => {
      const url = String(input);
      if (url.endsWith('/api/v1/agent/session')) {
        return new Response(JSON.stringify({ companyId: 'co-a', scopes: ['journey:write', 'journey:admin', 'not-a-scope'] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    const resolver = new ApiKeyResolver(undefined, silentLogger, fetchImpl, 1, undefined, undefined, 15_000, 'https://api.example.test');
    const account = await resolver.resolve('company-key-not-logged');
    expect(account.companyId).toBe('co-a');
    expect(account.scopes).toEqual(['journey:write']);
    expect(account.upstreamApiKey).toBe('company-key-not-logged');
    expect(JSON.stringify(account)).not.toContain('journey:admin');
  });
});

describe('spec drafts and catalog actions', () => {
  it('proposes a spec draft and does not publish it', async () => {
    const data = new MockData();
    const { call } = await connect({ account: writeAccount('co-a'), data });
    const result = await call('draft_spec', { ingredient_id: 'oats', notes: 'Keep the allergen line.' });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ status: 'pending_confirmation', emailed: false, sent: false });
    expect(result.structuredContent.pendingAction.tool).toBe('draft_spec');
    expect(data.sends).toBe(0);
  });

  it('blocks quote drafts when the plan has no supplier network', async () => {
    const { call, data } = await connect({ account: account('fresh', 'acct:fresh', { companyId: 'co-a', scopes: ['journey:write'], upstreamApiKey: 'key' }) });
    const result = await call('request_quotes', { ingredient: 'Oat flour' });
    expect(result.isError).toBe(true);
    expect(result.json.error).toBe('plan_restricted');
    expect(data.calls.some((name) => name.startsWith('requestQuotes'))).toBe(false);
  });

  it('lists 12 read actions and runs ingredient search directly', async () => {
    const { call } = await connect();
    const listed = await call('list_actions', {});
    expect(listed.structuredContent.returned).toBe(12);
    const ran = await call('execute_action', { action_id: 'ingredient.search', input: { name: 'mango' } });
    expect(ran.isError).toBeFalsy();
    expect(ran.structuredContent.action_id).toBe('ingredient.search');
    expect(Array.isArray(ran.structuredContent.data)).toBe(true);
  });
});
