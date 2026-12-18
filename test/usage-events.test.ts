import { describe, expect, it } from 'vitest';
import { account, connect } from './helpers.js';
import { createMcpServer } from '../src/server.js';
import { DEFAULT_POLICY } from '../src/policy/policy.js';
import { PolicyEnforcer } from '../src/policy/enforcer.js';
import { MemoryUsageStore } from '../src/policy/usage-store.js';
import { AnalyticsEngineUsageSink, USAGE_ANALYTICS_SCHEMA, classifyClient, usageDataPoint, type UsageEvent } from '../src/telemetry/usage-events.js';
import { MockData } from './helpers.js';
import { silentLogger } from '../src/logger.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

async function withSink(tier = 'free', id = 'acct:ev', clientName = 'claude-ai') {
  const events: UsageEvent[] = [];
  let t = 1_000_000;
  const enforcer = new PolicyEnforcer(DEFAULT_POLICY, new MemoryUsageStore(), () => (t += 7000));
  const server = createMcpServer({
    account: account(tier, id), data: new MockData(), enforcer, log: silentLogger, transport: 'stdio',
    usage: { emit: (e) => void events.push(e) },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: clientName, version: '1.2.3' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return { client, events, enforcer };
}

describe('usage events', () => {
  it('emits one event per call with records, cap use, client and latency, and no arguments', async () => {
    const { client, events } = await withSink();
    await client.callTool({ name: 'search_suppliers', arguments: { query: 'secret-query', limit: 5 } });
    expect(events).toHaveLength(1);
    const e = events[0];
    expect(e).toMatchObject({ v: 1, account: 'acct:ev', tier: 'free', tool: 'search_suppliers', outcome: 'ok', records: { supplier: 5 }, withheld: 0, client: 'Claude', client_version: '1.2.3', transport: 'stdio' });
    expect(e.cap_used_max).toBe(0.5); // 5 of 10 free suppliers
    expect(e.cap_entity_max).toBe('supplier');
    expect(e.latency_ms).toBeGreaterThanOrEqual(0);
    expect(JSON.stringify(e)).not.toContain('secret-query');
  });

  it('records withheld rows and cap_exceeded outcomes', async () => {
    const { client, events } = await withSink('free', 'acct:ev2', 'Cursor');
    await client.callTool({ name: 'search_suppliers', arguments: { query: 'abc', limit: 25 } });
    await client.callTool({ name: 'get_supplier', arguments: { supplier_id: 's20' } });
    expect(events[0]).toMatchObject({ records: { supplier: 10 }, withheld: 15, cap_used_max: 1, client: 'Cursor' });
    expect(events[1]).toMatchObject({ outcome: 'cap_exceeded', error_code: 'cap_exceeded' });
  });

  it('labels not_connected product calls', async () => {
    const { client, events } = await withSink('startup', 'acct:ev3', 'openai-mcp');
    await client.callTool({ name: 'search_products', arguments: {} });
    expect(events[0]).toMatchObject({ outcome: 'not_connected', client: 'ChatGPT' });
  });

  it('classifies common clients', () => {
    expect(classifyClient('claude-code')).toBe('Claude Code');
    expect(classifyClient(undefined, 'openai-mcp/1.0 (ChatGPT)')).toBe('ChatGPT');
    expect(classifyClient('Visual Studio Code')).toBe('VS Code');
    expect(classifyClient(undefined, 'Perplexity-User/1.0')).toBe('Perplexity');
    expect(classifyClient('my-agent')).toBe('my-agent');
    expect(classifyClient()).toBe('unknown');
  });

  it('writes a stable Analytics Engine row', () => {
    const rows: any[] = [];
    new AnalyticsEngineUsageSink({ writeDataPoint: (p) => void rows.push(p) }).emit({
      v: 1, ts: 'x', account: 'user:1', tier: 'free', auth: 'oauth', tool: 'get_product', outcome: 'ok', records: { product: 1 }, withheld: 0,
      cap_used_max: 0.005, client: 'Claude', transport: 'worker', latency_ms: 42,
    });
    expect(rows[0].indexes).toEqual(['user:1']);
    expect(rows[0].blobs.slice(0, 5)).toEqual(['get_product', 'free', 'ok', 'Claude', 'oauth']);
    expect(rows[0].blobs.at(-1)).toBe('');
    expect(rows[0].doubles).toEqual([42, 1, 0, 0.005, 1, 0, 0, 0, 0, 0]);
    expect(rows[0].blobs).toHaveLength(USAGE_ANALYTICS_SCHEMA.blobs.length);
    expect(rows[0].doubles).toHaveLength(USAGE_ANALYTICS_SCHEMA.doubles.length);
  });

  it('keeps the journey_mcp_usage column order and drops a failed write', () => {
    const event: UsageEvent = {
      v: 1, ts: 'x', account: 'acct:co-1', tier: 'explore', auth: 'api_key', tool: 'search_suppliers', outcome: 'error',
      error_code: 'account_lookup_failed', records: { supplier: 2 }, withheld: 1, cap_used_max: 0.2, cap_entity_max: 'supplier',
      client: 'Cursor', client_version: '1.2.3', transport: 'worker', latency_ms: 15, http_status: 503,
    };
    const point = usageDataPoint(event);
    expect(USAGE_ANALYTICS_SCHEMA).toMatchObject({ dataset: 'journey_mcp_usage', binding: 'USAGE_EVENTS', index1: 'account' });
    expect(point.indexes).toEqual(['acct:co-1']);
    expect(point.blobs).toEqual(['search_suppliers', 'explore', 'error', 'Cursor', 'api_key', 'account_lookup_failed', 'supplier', '1.2.3', 'worker', '']);
    expect(point.doubles).toEqual([15, 2, 1, 0.2, 0, 2, 0, 0, 0, 503]);
    const secret = 'jf_live_super_secret_key';
    expect(JSON.stringify(point)).not.toContain(secret);
    expect(() => new AnalyticsEngineUsageSink({ writeDataPoint() { throw new Error(`analytics down ${secret}`); } }).emit(event)).not.toThrow();
    expect(() => new AnalyticsEngineUsageSink({ writeDataPoint: () => Promise.reject(new Error(secret)) }).emit(event)).not.toThrow();
  });
});
