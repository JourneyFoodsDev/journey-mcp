import { describe, expect, it } from 'vitest';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { account, connect } from './helpers.js';
import { createActionService } from '../src/actions/service.js';
import { silentLogger } from '../src/logger.js';
import { REGISTRY_ACTIONS } from '../src/actions/registry.js';

const sc = (r: { structuredContent?: unknown; json: any }) => (r.structuredContent ?? r.json) as any;
const pid = (i: number) => i.toString(16).padStart(24, '0');

describe('confirmed write tools', () => {
  it('request_quotes returns a pending token and does not save until confirm_action', async () => {
    const { call, data, actions } = await connect();
    const pending = await call('request_quotes', { ingredient: 'pea protein', supplier_ids: ['s1', 's2'], quantity: '1000', unit: 'kg' });
    expect(pending.isError).toBeFalsy();
    expect(sc(pending).status).toBe('pending_confirmation');
    expect(sc(pending).confirm_with).toBe('confirm_action');
    expect(sc(pending).summary).toContain('pea protein');
    expect(sc(pending).summary).toContain('does not send');
    expect(sc(pending).preview.sent).toBe(false);
    expect(data.writes).toHaveLength(0);
    expect(actions.audits()).toHaveLength(0);

    const done = await call('confirm_action', { confirmation_token: sc(pending).confirmation_token });
    expect(done.isError).toBeFalsy();
    expect(sc(done).status).toBe('executed');
    expect(sc(done).confirmation).toBe('token');
    expect(sc(done).result.status).toBe('draft');
    expect(sc(done).result.sent).toBe(false);
    expect(sc(done).result.suppliers).toHaveLength(2);
    expect(sc(done).audit_id).toMatch(/^aud_/);
    expect(data.writes).toHaveLength(1);
    expect(actions.audits()).toHaveLength(1);
    expect(actions.audits()[0]).toMatchObject({ action: 'request_quotes', confirmation: 'token', account_id: 'acct:test' });

    const again = await call('confirm_action', { confirmation_token: sc(pending).confirmation_token });
    expect(again.isError).toBe(true);
    expect(again.json.error).toBe('confirmation_used');
    expect(data.writes).toHaveLength(1);
  });

  it('rejects a token from another account and a tampered token', async () => {
    const actions = createActionService({ secret: 'test-secret', log: silentLogger });
    const a = await connect({ actions, account: account('startup', 'acct:a') });
    const b = await connect({ actions, account: account('startup', 'acct:b') });
    const pending = await a.call('create_watch', { ingredient: 'mango', watch: 'recall' });
    const stolen = await b.call('confirm_action', { confirmation_token: sc(pending).confirmation_token });
    expect(stolen.json.error).toBe('confirmation_invalid');
    const tampered = sc(pending).confirmation_token.slice(0, -3) + 'xxx';
    const bad = await a.call('confirm_action', { confirmation_token: tampered });
    expect(bad.json.error).toBe('confirmation_invalid');
    expect(a.data.writes).toHaveLength(0);
  });

  it('expires a confirmation token', async () => {
    let t = 1_000_000;
    const actions = createActionService({ secret: 'test-secret', log: silentLogger, now: () => t, ttlMs: 1000 });
    const { call, data } = await connect({ actions });
    const pending = await call('draft_spec', { ingredient: 'mango', sections: ['identity'] });
    expect(sc(pending).preview.sections[0].heading).toBe('Identity');
    t += 5_000;
    const expired = await call('confirm_action', { confirmation_token: sc(pending).confirmation_token });
    expect(expired.json.error).toBe('confirmation_expired');
    expect(data.writes).toHaveLength(0);
  });

  it('blocks quote drafts on a plan without the supplier network', async () => {
    const { call, data } = await connect({ account: account('fresh', 'acct:fresh') });
    const r = await call('request_quotes', { ingredient: 'pea protein', supplier_count: 2 });
    expect(r.isError).toBe(true);
    expect(r.json.error).toBe('plan_restricted');
    expect(data.writes).toHaveLength(0);
  });

  it('saves a watch, a product ingredient, and a spec only after confirm', async () => {
    const { call, data, actions } = await connect({ account: account('startup', 'acct:w', { appToken: 'session' }) });
    const watch = await call('create_watch', { ingredient: 'mango', watch: 'price', threshold_pct: 5 });
    expect(sc(watch).summary).toContain('price index');
    await call('confirm_action', { confirmation_token: sc(watch).confirmation_token });

    const add = await call('add_to_product', { product_id: pid(1), ingredient_name: 'mango', percentage: 12 });
    expect(sc(add).summary).toContain('Granola Bar 1');
    const added = await call('confirm_action', { confirmation_token: sc(add).confirmation_token });
    expect(sc(added).result.status).toBe('added');
    expect(data.products.get(pid(1))?.ingredients?.some((i) => (i as { name?: string }).name === 'Ingredient i1' || (i as { name?: string }).name === 'mango' || (i as { id?: string }).id === 'i1')).toBe(true);

    const spec = await call('draft_spec', { ingredient: 'mango' });
    const saved = await call('confirm_action', { confirmation_token: sc(spec).confirmation_token });
    expect(sc(saved).result.sections.length).toBeGreaterThan(1);
    expect(JSON.stringify(sc(saved).result)).not.toContain('USDA');
    expect(data.writes.map((w) => (w as { kind: string }).kind)).toEqual(['watch', 'product', 'spec']);
    expect(actions.audits()).toHaveLength(3);
  });

  it('refuses add_to_product without an app session', async () => {
    const { call } = await connect();
    const r = await call('add_to_product', { product_id: pid(1), ingredient_name: 'mango' });
    expect(r.isError).toBe(true);
    expect(r.json.error).toBe('not_connected');
  });

  it('lists 12 catalog actions and executes one through the same confirmation path', async () => {
    const { call, data, actions } = await connect();
    const list = await call('list_actions', {});
    expect(sc(list).returned).toBe(12);
    expect(sc(list).actions.map((a: { id: string }) => a.id).sort()).toEqual(REGISTRY_ACTIONS.map((a) => a.id).sort());
    const pending = await call('execute_action', { action_id: 'ingredient.search', input: { name: 'mango' } });
    expect(sc(pending).status).toBe('pending_confirmation');
    expect(data.writes).toHaveLength(0);
    const done = await call('confirm_action', { confirmation_token: sc(pending).confirmation_token });
    expect(sc(done).status).toBe('executed');
    expect(sc(done).result.action_id).toBe('ingredient.search');
    expect(Array.isArray(sc(done).result.data)).toBe(true);
    expect(actions.audits()[0].action).toBe('registry_execute');
    const missing = await call('execute_action', { action_id: 'ingredient.search', input: {} });
    expect(missing.json.error).toBe('invalid_arguments');
  });

  it('does not save when write tools are switched off', async () => {
    const { call, data } = await connect({ writesEnabled: false });
    const r = await call('request_quotes', { ingredient: 'pea protein', supplier_count: 1 });
    expect(r.json.error).toBe('writes_disabled');
    expect(data.writes).toHaveLength(0);
  });

  it('executes in the same call when the client accepts an elicitation prompt', async () => {
    const { call, data, actions } = await connect({
      clientOptions: { capabilities: { elicitation: { form: {} } } },
      prepareClient(client) {
        client.setRequestHandler(ElicitRequestSchema, async (req) => {
          expect(req.params.message).toContain('does not send');
          return { action: 'accept', content: { confirm: true } };
        });
      },
    });
    const r = await call('request_quotes', { ingredient: 'pea protein', supplier_count: 1 });
    expect(r.isError).toBeFalsy();
    expect(sc(r).status).toBe('executed');
    expect(sc(r).confirmation).toBe('elicitation');
    expect(sc(r).confirmation_token).toBeUndefined();
    expect(data.writes).toHaveLength(1);
    expect(actions.audits()[0].confirmation).toBe('elicitation');
  });

  it('does not save when the client declines the confirmation prompt', async () => {
    const { call, data, actions } = await connect({
      clientOptions: { capabilities: { elicitation: { form: {} } } },
      prepareClient(client) {
        client.setRequestHandler(ElicitRequestSchema, async () => ({ action: 'decline' }));
      },
    });
    const r = await call('create_watch', { ingredient: 'mango', watch: 'both' });
    expect(sc(r).status).toBe('cancelled');
    expect(data.writes).toHaveLength(0);
    expect(actions.audits()).toHaveLength(0);
  });
});
