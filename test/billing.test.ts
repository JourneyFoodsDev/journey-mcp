import { createHmac } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { connect, account, MockData } from './helpers.js';
import { DEFAULT_POLICY } from '../src/policy/policy.js';
import { PolicyEnforcer } from '../src/policy/enforcer.js';
import { MemoryUsageStore } from '../src/policy/usage-store.js';
import { DEFAULT_PRICING, loadPricing, pricingManifest, toolCostCents } from '../src/billing/pricing.js';
import { resolvePlan } from '../src/billing/plans.js';
import { MemoryBillingStore } from '../src/billing/store.js';
import { BillingMeter, EntitlementError } from '../src/billing/meter.js';
import { handleBillingRequest, verifyStripeSignature } from '../src/billing/http.js';
import { DurableBillingStore } from '../src/policy/durable-ledger.js';
import { BILLING_HOLD_TTL_MS, MemoryBillingStore as HoldStore } from '../src/billing/store.js';
import { ApiKeyResolver } from '../src/auth/api-key.js';
import { silentLogger } from '../src/logger.js';
import { createMemoryLedgerNamespace } from './memory-ledger.js';
import worker, { FALLBACK_DEV_API_BASE, FALLBACK_MCP_API_BASE, resetWorkerRuntimeForTests } from '../worker/index.js';
import { TOOL_NAMES, WRITE_TOOL_NAMES } from '../src/tools.js';

const pricing = loadPricing();

function meter(store = new MemoryBillingStore()) {
  return { store, billing: new BillingMeter(pricing, store) };
}

describe('weighted tool pricing', () => {
  it('maps every registered tool to a published tier and keeps discovery free', () => {
    const expected: Record<string, number> = {
      list_actions: 0,
      list_price_series: 0,
      search_ingredients: 1,
      get_ingredient: 1,
      verify_lab_result: 2,
      search_suppliers: 5,
      get_supplier: 5,
      compare_suppliers: 5,
      request_quotes: 5,
      get_ingredient_price: 10,
      create_watch: 10,
      search_products: 25,
      get_product: 25,
      add_to_product: 25,
      draft_spec: 25,
    };
    for (const name of [...TOOL_NAMES, ...WRITE_TOOL_NAMES]) {
      if (name === 'execute_action') continue;
      expect(toolCostCents(pricing, name)).toBe(expected[name]);
    }
    expect(toolCostCents(pricing, 'execute_action', { action_id: 'nutrition.forProduct' })).toBe(2);
    expect(toolCostCents(pricing, 'execute_action', { action_id: 'formulation.detail' })).toBe(25);
    expect(toolCostCents(pricing, 'execute_action', { action_id: 'supplier.list' })).toBe(5);
    expect(DEFAULT_PRICING.tiers.ingredient.cents).toBe(1);
    expect(pricingManifest(pricing).minimumPrepaidUsd).toBe('5.00');
    expect(JSON.stringify(pricingManifest(pricing))).not.toMatch(/[—–]/);
    expect(JSON.stringify(pricingManifest(pricing))).not.toContain('Journey AI');
  });

  it('resolves Explore, prepaid, and monthly plans from the account', () => {
    expect(resolvePlan(pricing, account('explore')).includedCallsPerMonth).toBe(50);
    expect(resolvePlan(pricing, account('supplier')).includedCallsPerMonth).toBe(500);
    expect(resolvePlan(pricing, account('fresh')).includedCallsPerMonth).toBe(2500);
    expect(resolvePlan(pricing, account('growth')).includedCallsPerMonth).toBe(10000);
    expect(resolvePlan(pricing, account('group')).includedCallsPerMonth).toBe(25000);
    expect(resolvePlan(pricing, account('payg')).mode).toBe('payg');
    expect(resolvePlan(pricing, account('enterprise')).includedCallsPerMonth).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('prepaid and subscription metering', () => {
  it('deducts the weighted cost only after a successful pay-per-call tool', async () => {
    const { billing, store } = meter();
    const payg = account('payg', 'acct:payg-1', { billingMode: 'payg' });
    await billing.credit(payg.id, 'topup-1', 500);
    const { call } = await connect({ account: payg, billing, data: new MockData() });
    const ok = await call('search_ingredients', { query: 'i1' });
    expect(ok.isError).toBeFalsy();
    expect((await store.snapshot(payg.id, '2026-12', 0, 'payg', 'payg')).balanceCents).toBe(499);
    const supplier = await call('search_suppliers', { query: 'pea', limit: 2 });
    expect(supplier.isError).toBeFalsy();
    expect((await store.snapshot(payg.id, '2026-12', 0, 'payg', 'payg')).balanceCents).toBe(494);
  });

  it('does not charge failed calls, validation errors, or missing records', async () => {
    const { billing, store } = meter();
    const payg = account('payg', 'acct:payg-fail', { billingMode: 'payg' });
    await billing.credit(payg.id, 'topup-fail', 500);
    const { call } = await connect({ account: payg, billing, data: new MockData() });
    const invalid = await call('get_ingredient', {});
    expect(invalid.json.error).toBe('invalid_arguments');
    const missing = await call('get_supplier', { supplier_id: 'no-such' });
    expect(missing.json.error).toBe('not_found');
    const badSearch = await call('search_suppliers', {});
    expect(badSearch.json.error).toBe('invalid_arguments');
    expect((await store.snapshot(payg.id, '2026-12', 0, 'payg', 'payg')).balanceCents).toBe(500);
  });

  it('blocks a pay-per-call account with no prepaid balance and explains the $5 minimum', async () => {
    const { billing } = meter();
    const payg = account('payg', 'acct:payg-empty', { billingMode: 'payg' });
    const { call } = await connect({ account: payg, billing, data: new MockData() });
    const blocked = await call('search_ingredients', { query: 'i1' });
    expect(blocked.json.error).toBe('entitlement_exhausted');
    expect(blocked.json.message).toContain('$5.00');
    expect(blocked.json.message).toContain('No data was returned.');
    expect(blocked.json.message).not.toMatch(/[—–]/);
    expect(blocked.json.minimum_prepaid_usd).toBe('5.00');
  });

  it('enforces the Explore hard cap of 50 included calls per month', async () => {
    const { billing, store } = meter();
    const explore = account('explore', 'acct:explore-cap');
    const fast = {
      ...DEFAULT_POLICY,
      tiers: { ...DEFAULT_POLICY.tiers, free: { ...DEFAULT_POLICY.tiers.free, requestsPerMinute: 1000 } },
    };
    const { call } = await connect({
      account: explore,
      billing,
      data: new MockData(),
      enforcer: new PolicyEnforcer(fast, new MemoryUsageStore()),
    });
    for (let i = 0; i < 50; i++) {
      const r = await call('search_ingredients', { query: 'i1', limit: 1 });
      expect(r.isError).toBeFalsy();
    }
    const blocked = await call('search_ingredients', { query: 'i1', limit: 1 });
    expect(blocked.json.error).toBe('entitlement_exhausted');
    expect(blocked.json.message).toContain('50 included calls');
    expect((await store.snapshot(explore.id, new Date().toISOString().slice(0, 7), 50, 'explore', 'explore')).monthCalls).toBe(50);
    const free = await call('list_actions', {});
    expect(free.isError).toBeFalsy();
  });

  it('credits a top-up once and ignores a duplicate credit id', async () => {
    const { billing, store } = meter();
    const first = await billing.credit('acct:credit', 'pi_123', 500);
    const second = await billing.credit('acct:credit', 'pi_123', 500);
    expect(first.credited).toBe(true);
    expect(second.duplicate).toBe(true);
    expect(second.credited).toBe(false);
    expect((await store.snapshot('acct:credit', '2026-12', 0, 'payg', 'payg')).balanceCents).toBe(500);
    await expect(billing.credit('acct:credit', 'pi_small', 100)).rejects.toMatchObject({ code: 'minimum_prepaid' });
  });

  it('keeps balances isolated per account', async () => {
    const { billing, store } = meter();
    await billing.credit('acct:co-a', 'a-1', 500);
    await billing.credit('acct:co-b', 'b-1', 1000);
    const a = account('payg', 'acct:co-a', { billingMode: 'payg' });
    const b = account('payg', 'acct:co-b', { billingMode: 'payg' });
    const hold = await billing.reserve(a, 'get_ingredient_price', { ingredient: 'cocoa' });
    await billing.settle(a, hold);
    expect((await store.snapshot('acct:co-a', '2026-12', 0, 'payg', 'payg')).balanceCents).toBe(490);
    expect((await store.snapshot('acct:co-b', '2026-12', 0, 'payg', 'payg')).balanceCents).toBe(1000);
    await billing.reserve(b, 'search_ingredients');
    expect((await store.snapshot('acct:co-a', '2026-12', 0, 'payg', 'payg')).balanceCents).toBe(490);
  });

  it('stores automatic replenishment metadata and flags a low balance after settle', async () => {
    const { billing } = meter();
    const payg = account('payg', 'acct:replenish', { billingMode: 'payg' });
    await billing.credit(payg.id, 'seed', 500);
    await billing.setAutoReplenish(payg, true, 500, 500);
    const hold = await billing.reserve(payg, 'search_ingredients');
    const snap = await billing.settle(payg, hold);
    expect(snap?.autoReplenish).toBe(true);
    expect(snap?.replenishThresholdCents).toBe(500);
    expect(snap?.balanceCents).toBe(499);
    expect(snap?.replenishAmountCents).toBe(500);
    expect(snap?.replenishNeeded).toBe(true);
  });
});

describe('durable ledger billing isolation', () => {
  it('uses one AccountLedger per account id and credits idempotently', async () => {
    const ns = createMemoryLedgerNamespace();
    const billing = new BillingMeter(pricing, new DurableBillingStore(ns));
    await billing.credit('acct:ledger-a', 'evt_1', 500);
    await billing.credit('acct:ledger-a', 'evt_1', 500);
    await billing.credit('acct:ledger-b', 'evt_2', 700);
    const a = account('payg', 'acct:ledger-a', { billingMode: 'payg' });
    const hold = await billing.reserve(a, 'search_suppliers');
    await billing.settle(a, hold);
    expect((await billing.snapshot(a)).balanceCents).toBe(495);
    expect((await billing.snapshot(account('payg', 'acct:ledger-b', { billingMode: 'payg' }))).balanceCents).toBe(700);
  });
});

describe('billing HTTP endpoints', () => {
  it('serves the pricing manifest and credits a portal top-up once', async () => {
    const { billing } = meter();
    const pricingRes = await handleBillingRequest(new Request('https://mcp.journeyfoods.io/billing/pricing'), {
      pricing,
      meter: billing,
      secrets: {},
    });
    expect(pricingRes?.status).toBe(200);
    const manifest = await pricingRes!.json() as { tools: { search_ingredients: { cents: number } } };
    expect(manifest.tools.search_ingredients.cents).toBe(1);

    const denied = await handleBillingRequest(new Request('https://mcp.journeyfoods.io/billing/top-up', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account_id: 'acct:portal', credit_id: 'c1', amount_cents: 500 }),
    }), { pricing, meter: billing, secrets: { creditSecret: 'portal-secret' } });
    expect(denied?.status).toBe(401);

    const credited = await handleBillingRequest(new Request('https://mcp.journeyfoods.io/billing/top-up', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-journey-billing-secret': 'portal-secret' },
      body: JSON.stringify({ account_id: 'acct:portal', credit_id: 'c1', amount_cents: 500 }),
    }), { pricing, meter: billing, secrets: { creditSecret: 'portal-secret' } });
    expect(credited?.status).toBe(200);
    const again = await handleBillingRequest(new Request('https://mcp.journeyfoods.io/billing/top-up', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer portal-secret' },
      body: JSON.stringify({ account_id: 'acct:portal', credit_id: 'c1', amount_cents: 500 }),
    }), { pricing, meter: billing, secrets: { creditSecret: 'portal-secret' } });
    const body = await again!.json() as { duplicate: boolean; snapshot: { balanceCents: number } };
    expect(body.duplicate).toBe(true);
    expect(body.snapshot.balanceCents).toBe(500);
  });

  it('verifies a Stripe webhook and credits checkout.session.completed once', async () => {
    const { billing } = meter();
    const payload = JSON.stringify({
      id: 'evt_checkout_1',
      type: 'checkout.session.completed',
      data: { object: { amount_total: 500, payment_status: 'paid', payment_intent: 'pi_shared_1', client_reference_id: 'acct:stripe', metadata: { journey_account_id: 'acct:stripe' } } },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = createHmac('sha256', 'whsec_test').update(`${ts}.${payload}`).digest('hex');
    expect(verifyStripeSignature(payload, `t=${ts},v1=${sig}`, 'whsec_test', ts)).toBe(true);
    const res = await handleBillingRequest(new Request('https://mcp.journeyfoods.io/billing/stripe/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': `t=${ts},v1=${sig}` },
      body: payload,
    }), { pricing, meter: billing, secrets: { stripeWebhookSecret: 'whsec_test' } });
    expect(res?.status).toBe(200);
    const replay = await handleBillingRequest(new Request('https://mcp.journeyfoods.io/billing/stripe/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': `t=${ts},v1=${sig}` },
      body: payload,
    }), { pricing, meter: billing, secrets: { stripeWebhookSecret: 'whsec_test' } });
    const body = await replay!.json() as { duplicate: boolean };
    expect(body.duplicate).toBe(true);
    expect((await billing.snapshot(account('payg', 'acct:stripe', { billingMode: 'payg' }))).balanceCents).toBe(500);

    const unpaid = JSON.stringify({
      id: 'evt_unpaid',
      type: 'checkout.session.completed',
      data: { object: { amount_total: 500, payment_status: 'unpaid', payment_intent: 'pi_unpaid', metadata: { journey_account_id: 'acct:stripe' } } },
    });
    const unpaidSig = createHmac('sha256', 'whsec_test').update(`${ts}.${unpaid}`).digest('hex');
    const unpaidRes = await handleBillingRequest(new Request('https://mcp.journeyfoods.io/billing/stripe/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': `t=${ts},v1=${unpaidSig}` },
      body: unpaid,
    }), { pricing, meter: billing, secrets: { stripeWebhookSecret: 'whsec_test' } });
    expect(await unpaidRes!.json()).toMatchObject({ credited: false });
    expect((await billing.snapshot(account('payg', 'acct:stripe', { billingMode: 'payg' }))).balanceCents).toBe(500);

    const intent = JSON.stringify({
      id: 'evt_pi_1',
      type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_shared_1', amount_received: 500, metadata: { journey_account_id: 'acct:stripe' } } },
    });
    const intentSig = createHmac('sha256', 'whsec_test').update(`${ts}.${intent}`).digest('hex');
    const intentRes = await handleBillingRequest(new Request('https://mcp.journeyfoods.io/billing/stripe/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': `t=${ts},v1=deadbeef,v1=${intentSig}` },
      body: intent,
    }), { pricing, meter: billing, secrets: { stripeWebhookSecret: 'whsec_test' } });
    expect(await intentRes!.json()).toMatchObject({ duplicate: true });
    expect((await billing.snapshot(account('payg', 'acct:stripe', { billingMode: 'payg' }))).balanceCents).toBe(500);

    const small = JSON.stringify({
      id: 'evt_small',
      type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_small', amount_received: 100, metadata: { journey_account_id: 'acct:stripe' } } },
    });
    const smallSig = createHmac('sha256', 'whsec_test').update(`${ts}.${small}`).digest('hex');
    const smallRes = await handleBillingRequest(new Request('https://mcp.journeyfoods.io/billing/stripe/webhook', {
      method: 'POST',
      headers: { 'stripe-signature': `t=${ts},v1=${smallSig}` },
      body: small,
    }), { pricing, meter: billing, secrets: { stripeWebhookSecret: 'whsec_test' } });
    expect(smallRes?.status).toBe(200);
    expect(await smallRes!.json()).toMatchObject({ credited: false, reason: 'below_minimum' });
  });
});

describe('hosted worker independent metering', () => {
  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'fetch');
    resetWorkerRuntimeForTests();
  });

  it('meters an authenticated hosted call on the Journey ledger and blocks an empty prepaid account', async () => {
    const ledger = createMemoryLedgerNamespace();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const key = init?.headers && typeof init.headers === 'object' && !Array.isArray(init.headers) && !(init.headers instanceof Headers)
        ? (init.headers as Record<string, string>)['x-api-key']
        : init?.headers instanceof Headers ? init.headers.get('x-api-key') : undefined;
      if (url.includes('/api/v1/account')) {
        if (key === 'payg-key-aaaa') return Response.json({ data: { companyId: 'co-payg', status: 'active', tier: 'payg', billingMode: 'payg' } });
        return Response.json({ data: { companyId: 'co-explore', status: 'active', tier: 'explore' } });
      }
      if (url.includes('/ingredients/search')) return Response.json([{ id: 'o1', name: 'Oat' }]);
      return new Response('{}', { status: 401 });
    }) as typeof fetch;

    const env = {
      JOURNEY_DEV_API_BASE: FALLBACK_DEV_API_BASE,
      JOURNEY_API_BASE: FALLBACK_MCP_API_BASE,
      JOURNEY_PRICE_API_BASE: 'https://price.journeyfoods.io',
      JOURNEY_PRICE_API_KEY: { async get() { return 'price-from-store'; } },
      JOURNEY_SUPPLIER_API_KEY: { async get() { return 'supplier-from-store'; } },
      ACCOUNT_LEDGER: ledger,
      BILLING_CREDIT_SECRET: 'portal-secret',
    };

    const empty = await worker.fetch(new Request('https://mcp.journeyfoods.io/mcp', {
      method: 'POST',
      headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', 'x-api-key': 'payg-key-aaaa' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'search_ingredients', arguments: { query: 'oat' } } }),
    }), env);
    const emptyBody = await empty.json() as { result?: { isError?: boolean; content?: { text: string }[] } };
    expect(emptyBody.result?.isError).toBe(true);
    expect(emptyBody.result?.content?.[0]?.text).toContain('entitlement_exhausted');

    const credit = await worker.fetch(new Request('https://mcp.journeyfoods.io/billing/top-up', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-journey-billing-secret': 'portal-secret' },
      body: JSON.stringify({ account_id: 'acct:co-payg', credit_id: 'worker-1', amount_cents: 500 }),
    }), env);
    expect(credit.status).toBe(200);

    const paid = await worker.fetch(new Request('https://mcp.journeyfoods.io/mcp', {
      method: 'POST',
      headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json', 'x-api-key': 'payg-key-aaaa' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'search_ingredients', arguments: { query: 'oat' } } }),
    }), env);
    const paidBody = await paid.json() as { result?: { isError?: boolean } };
    expect(paidBody.result?.isError).toBeFalsy();

    const balance = await worker.fetch(new Request('https://mcp.journeyfoods.io/billing/account', {
      headers: { 'x-api-key': 'payg-key-aaaa' },
    }), env);
    const snap = await balance.json() as { balanceCents: number; account: string };
    expect(snap.account).toBe('acct:co-payg');
    expect(snap.balanceCents).toBe(499);

    const other = await worker.fetch(new Request('https://mcp.journeyfoods.io/billing/account', {
      headers: { 'x-api-key': 'explore-key-bbbb' },
    }), env);
    expect(other.status).toBe(200);
    const otherSnap = await other.json() as { balanceCents: number; account: string };
    expect(otherSnap.account).toBe('acct:co-explore');
    expect(otherSnap.balanceCents).toBe(0);
    expect(otherSnap.account).not.toBe(snap.account);
  });
});

describe('review follow-up metering fixes', () => {
  it('enriches an agent session key with the Journey billing plan', async () => {
    const fetchImpl = (async (input: URL | string) => {
      const url = String(input);
      if (url.endsWith('/api/v1/agent/session')) {
        return Response.json({ companyId: 'co-paid', scopes: ['journey:read', 'journey:write'] });
      }
      if (url.includes('/api/v1/account')) {
        return Response.json({ data: { companyId: 'co-paid', tier: 'growth', status: 'active' } });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    const resolver = new ApiKeyResolver(undefined, silentLogger, fetchImpl, 1, 'https://price.example.test', undefined, 15_000, 'https://api.example.test');
    const resolved = await resolver.resolve('company-growth-key');
    expect(resolved.companyId).toBe('co-paid');
    expect(resolved.tier).toBe('growth');
    expect(resolved.scopes).toContain('journey:write');
  });

  it('expires abandoned holds and refunds a blocked callLimit charge', async () => {
    let now = 1_000;
    const store = new HoldStore(() => now);
    const billing = new BillingMeter(pricing, store, () => now);
    const payg = account('payg', 'acct:hold-expire', { billingMode: 'payg' });
    await billing.credit(payg.id, 'seed-hold', 500);
    await billing.reserve(payg, 'search_ingredients');
    expect((await billing.snapshot(payg)).reservedCents).toBe(1);
    now += BILLING_HOLD_TTL_MS + 1;
    expect((await billing.snapshot(payg)).reservedCents).toBe(0);
    expect((await billing.snapshot(payg)).balanceCents).toBe(500);
  });
});

describe('EntitlementError', () => {
  it('is a 402 Journey error', () => {
    const err = new EntitlementError('blocked');
    expect(err.status).toBe(402);
    expect(err.code).toBe('entitlement_exhausted');
  });
});
