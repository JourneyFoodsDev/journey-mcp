import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { JourneyError } from '../errors.js';
import { capNotice } from '../policy/enforcer.js';
import type { Entity } from '../policy/policy.js';
import type { Credential } from '../api/types.js';
import type { ToolContext } from '../tools.js';
import type { ActionService } from './service.js';
import { getRegistryAction, missingRegistryInputs, REGISTRY_ACTIONS } from './registry.js';
import { writesEnabled } from './service.js';

export interface Prepared {
  action: string;
  summary: string;
  args: Record<string, unknown>;
  preview?: Record<string, unknown>;
}

function idsOf(value: unknown, fallback: string): string[] {
  const rows = Array.isArray(value) ? value : value && typeof value === 'object' ? [value] : [];
  const ids = rows
    .map((row) => (row && typeof row === 'object' && 'id' in row && (row as { id?: unknown }).id != null ? String((row as { id: unknown }).id) : ''))
    .filter(Boolean);
  return ids.length ? ids : [fallback];
}

async function admitAll(ctx: ToolContext, entity: Entity, ids: string[], detail: string) {
  if (!ids.length) return;
  const adm = await ctx.enforcer.admit(ctx.account, entity, ids, (id) => id);
  if (adm.withheld > 0 && adm.allowed.length < ids.length) {
    throw await ctx.enforcer.capErrorFor(ctx.account, detail);
  }
}

export function writesOn(ctx: ToolContext): boolean {
  if (ctx.writesEnabled === false) return false;
  if (ctx.writesEnabled === true) return true;
  return writesEnabled();
}

export function disabledResult(): CallToolResult {
  const message = 'Write tools are switched off on this server (JOURNEY_WRITE_TOOLS=off). Nothing was saved.';
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: 'writes_disabled', message }) }] };
}

export async function prepareQuotes(ctx: ToolContext, a: { ingredient: string; supplier_ids?: string[]; supplier_count?: number; quantity?: string; unit?: string; needed_by?: string; notes?: string }, cred: Credential): Promise<Prepared> {
  await ctx.enforcer.assertAction(ctx.account, 'request_quotes');
  if (!a.supplier_ids?.length && !a.supplier_count) {
    throw new JourneyError('Provide supplier_ids or supplier_count.', 'invalid_arguments', 400);
  }
  let suppliers: { id: string; name: string }[];
  if (a.supplier_ids?.length) {
    const found = await Promise.all(a.supplier_ids.map((id) => ctx.data.getSupplier(id, cred)));
    const missing = a.supplier_ids.filter((_, i) => !found[i]);
    if (missing.length) throw new JourneyError(`No supplier found with id ${missing.join(', ')}.`, 'not_found', 404);
    suppliers = found.filter((s): s is NonNullable<typeof s> => Boolean(s)).map((s) => ({ id: s.id, name: s.name }));
  } else {
    const rows = await ctx.data.searchSuppliers({ ingredient: a.ingredient, limit: a.supplier_count!, page: 1 }, cred);
    if (!rows.length) throw new JourneyError(`No suppliers found for "${a.ingredient}".`, 'not_found', 404);
    suppliers = rows.map((s) => ({ id: s.id, name: s.name }));
  }
  const names = suppliers.map((s) => s.name).join(', ');
  const summary = `Draft ${suppliers.length} quote request${suppliers.length === 1 ? '' : 's'} for ${a.ingredient} to ${names}. This saves drafts in Journey. It does not send anything to suppliers.`;
  const args = {
    ingredient: a.ingredient,
    suppliers,
    quantity: a.quantity ?? null,
    unit: a.unit ?? null,
    needed_by: a.needed_by ?? null,
    notes: a.notes ?? null,
  };
  return { action: 'request_quotes', summary, args, preview: { ...args, sent: false, status: 'draft' } };
}

export async function prepareWatch(ctx: ToolContext, a: { ingredient: string; watch?: 'price' | 'recall' | 'both'; threshold_pct?: number }, cred: Credential): Promise<Prepared> {
  await ctx.enforcer.assertAction(ctx.account, 'create_watch');
  const [hit] = await ctx.data.searchIngredients(a.ingredient, 1, cred);
  if (!hit) throw new JourneyError(`No ingredient found matching "${a.ingredient}".`, 'not_found', 404);
  const watch = a.watch ?? 'both';
  const price = watch === 'price' || watch === 'both';
  const recall = watch === 'recall' || watch === 'both';
  const parts = [price ? 'price index moves' : null, recall ? 'recalls' : null].filter(Boolean).join(' and ');
  const threshold = price && a.threshold_pct != null ? ` Alert when the index moves by at least ${a.threshold_pct} percent.` : '';
  const summary = `Watch ${hit.name} for ${parts}.${threshold} This saves a watch in Journey. It does not email anyone.`;
  const args = { ingredient_id: hit.id, ingredient_name: hit.name, price, recall, threshold_pct: price ? a.threshold_pct ?? null : null };
  return { action: 'create_watch', summary, args, preview: { ...args, status: 'active' } };
}

export async function prepareAdd(ctx: ToolContext, a: { product_id: string; ingredient_id?: string; ingredient_name?: string; percentage?: number }, cred: Credential): Promise<Prepared> {
  await ctx.enforcer.assertAction(ctx.account, 'add_to_product');
  if (!a.ingredient_id && !a.ingredient_name) throw new JourneyError('Provide ingredient_id or ingredient_name.', 'invalid_arguments', 400);
  const product = await ctx.data.getProduct(a.product_id, cred);
  if (!product) throw new JourneyError(`No product found with id "${a.product_id}".`, 'not_found', 404);
  let ingredientId = a.ingredient_id;
  let ingredientName = a.ingredient_name;
  if (!ingredientId) {
    const [hit] = await ctx.data.searchIngredients(a.ingredient_name!, 1, cred);
    if (!hit) throw new JourneyError(`No ingredient found matching "${a.ingredient_name}".`, 'not_found', 404);
    ingredientId = hit.id;
    ingredientName = hit.name;
  } else if (!ingredientName) {
    const ing = await ctx.data.getIngredient(ingredientId, cred);
    ingredientName = ing?.name ?? ingredientId;
  }
  const pct = a.percentage != null ? ` at ${a.percentage}%` : '';
  const summary = `Add ${ingredientName} to ${product.name}${pct}. This updates the product in Journey.`;
  const args = { product_id: product.id, product_name: product.name, ingredient_id: ingredientId, ingredient_name: ingredientName, percentage: a.percentage ?? null };
  return { action: 'add_to_product', summary, args, preview: args };
}

const SPEC_SECTIONS = ['identity', 'nutrition', 'allergens', 'sourcing', 'quality'] as const;

export async function prepareSpec(ctx: ToolContext, a: { ingredient: string; sections?: string[]; notes?: string }, cred: Credential): Promise<Prepared> {
  await ctx.enforcer.assertAction(ctx.account, 'draft_spec');
  const [hit] = await ctx.data.searchIngredients(a.ingredient, 1, cred);
  if (!hit) throw new JourneyError(`No ingredient found matching "${a.ingredient}".`, 'not_found', 404);
  const full = (await ctx.data.getIngredient(hit.id, cred)) ?? hit;
  const want = new Set(a.sections?.length ? a.sections : [...SPEC_SECTIONS]);
  const sections: { heading: string; body: string }[] = [];
  if (want.has('identity')) sections.push({ heading: 'Identity', body: `Name: ${full.name}\nJourney id: ${full.id}` });
  if (want.has('nutrition')) {
    const lines = Object.entries(full.nutrition_per_100g ?? {}).map(([k, v]) => `${k}: ${v ?? 'not on file'} per 100 g`);
    const score = full.nutrition_score != null ? `Nutrition score: ${full.nutrition_score}` : 'Nutrition score: not on file';
    sections.push({ heading: 'Nutrition per 100 g', body: [score, ...lines].join('\n') || 'Nutrition per 100 g is not on file.' });
  }
  if (want.has('allergens')) {
    const list = full.allergens?.length ? full.allergens.join(', ') : 'not on file';
    sections.push({ heading: 'Allergens', body: list });
  }
  if (want.has('sourcing')) sections.push({ heading: 'Sourcing', body: 'Sourcing detail is not on file. Add it before publishing this spec.' });
  if (want.has('quality')) {
    const score = full.sustainability_score != null ? `Sustainability score: ${full.sustainability_score}.` : 'Sustainability score: not on file.';
    sections.push({ heading: 'Quality', body: `${score}${a.notes ? `\nNotes: ${a.notes}` : ''}` });
  }
  const summary = `Draft a spec for ${full.name} covering ${sections.map((s) => s.heading.toLowerCase()).join(', ')}. This saves a draft. It does not publish the spec.`;
  const args = { ingredient_id: full.id, ingredient_name: full.name, title: `${full.name} spec`, sections, notes: a.notes ?? null };
  return { action: 'draft_spec', summary, args, preview: { title: args.title, sections, status: 'draft' } };
}

export function prepareRegistry(ctx: ToolContext, a: { action_id: string; input?: Record<string, unknown> }): Prepared {
  const action = getRegistryAction(a.action_id);
  if (!action) throw new JourneyError(`Unknown action "${a.action_id}". Call list_actions for the catalog.`, 'not_found', 404);
  const input = a.input ?? {};
  const missing = missingRegistryInputs(action, input);
  if (missing.length) throw new JourneyError(`Missing required input(s): ${missing.join(', ')}`, 'invalid_arguments', 400);
  const shown = action.inputs.length ? action.inputs.map((f) => `${f.key}=${String(input[f.key] ?? '')}`).join(', ') : 'no inputs';
  const summary = `Run ${action.name} (${action.id}) with ${shown}. This reads Journey data and counts toward the account data limits.`;
  return { action: 'registry_execute', summary, args: { action_id: action.id, input, entity: action.entity }, preview: { action_id: action.id, capability: action.capability } };
}

export function listRegistry() {
  return {
    actions: REGISTRY_ACTIONS.map(({ id, name, capability, description, inputs }) => ({ id, name, capability, description, inputs })),
    returned: REGISTRY_ACTIONS.length,
  };
}

async function finish(ctx: ToolContext, actions: ActionService, prepared: Prepared, confirmation: 'token' | 'elicitation', result: object) {
  const row = result as Record<string, unknown>;
  const recordId = typeof row.id === 'string' ? row.id : typeof row.product_id === 'string' ? row.product_id : typeof row.action_id === 'string' ? row.action_id : undefined;
  const audit = actions.audit({
    account_id: ctx.account.id,
    tier: ctx.account.tier ?? 'default',
    action: prepared.action,
    summary: prepared.summary,
    confirmation,
    record_id: recordId,
  });
  return {
    status: 'executed' as const,
    action: prepared.action,
    summary: prepared.summary,
    confirmation,
    result,
    audit_id: audit.id,
    notice: typeof row.notice === 'string' ? row.notice : undefined,
  };
}

export async function executePrepared(ctx: ToolContext, actions: ActionService, prepared: Prepared, confirmation: 'token' | 'elicitation', cred: Credential) {
  if (prepared.action === 'request_quotes') {
    await ctx.enforcer.assertAction(ctx.account, 'request_quotes');
    const suppliers = prepared.args.suppliers as { id: string; name: string }[];
    const adm = await ctx.enforcer.admit(ctx.account, 'supplier', suppliers, (s) => s.id);
    if (!adm.allowed.length) throw await ctx.enforcer.capErrorFor(ctx.account, 'This account does not have enough remaining supplier allowance to draft these quote requests.');
    const saved = await ctx.data.createQuoteDrafts({ ...(prepared.args as object), suppliers: adm.allowed } as Parameters<typeof ctx.data.createQuoteDrafts>[0], cred);
    const notice = capNotice(adm.withheld);
    return finish(ctx, actions, prepared, confirmation, { ...saved, ...(notice ? { notice } : {}) });
  }
  if (prepared.action === 'create_watch') {
    await ctx.enforcer.assertAction(ctx.account, 'create_watch');
    await admitAll(ctx, 'ingredient', [`watch:${String(prepared.args.ingredient_id)}`], 'This account does not have enough remaining ingredient allowance to save this watch.');
    const saved = await ctx.data.createWatch(prepared.args as unknown as Parameters<typeof ctx.data.createWatch>[0], cred);
    return finish(ctx, actions, prepared, confirmation, saved);
  }
  if (prepared.action === 'add_to_product') {
    await ctx.enforcer.assertAction(ctx.account, 'add_to_product');
    await admitAll(ctx, 'product', [String(prepared.args.product_id)], 'This account does not have enough remaining product allowance to update this product.');
    const saved = await ctx.data.addIngredientToProduct(prepared.args as unknown as Parameters<typeof ctx.data.addIngredientToProduct>[0], cred);
    return finish(ctx, actions, prepared, confirmation, saved);
  }
  if (prepared.action === 'draft_spec') {
    await ctx.enforcer.assertAction(ctx.account, 'draft_spec');
    await admitAll(ctx, 'ingredient', [`spec:${String(prepared.args.ingredient_id)}`], 'This account does not have enough remaining ingredient allowance to save this spec.');
    const saved = await ctx.data.draftIngredientSpec(prepared.args as unknown as Parameters<typeof ctx.data.draftIngredientSpec>[0], cred);
    return finish(ctx, actions, prepared, confirmation, saved);
  }
  if (prepared.action === 'registry_execute') {
    await ctx.enforcer.assertAction(ctx.account, 'registry_execute');
    const action = getRegistryAction(String(prepared.args.action_id));
    if (!action) throw new JourneyError(`Unknown action "${String(prepared.args.action_id)}".`, 'not_found', 404);
    await ctx.enforcer.assertCapacity(ctx.account, action.entity);
    const data = await ctx.data.runRegistryAction(action.id, (prepared.args.input as Record<string, unknown>) ?? {}, cred);
    const ids = idsOf(data, `registry:${action.id}`);
    const adm = await ctx.enforcer.admit(ctx.account, action.entity, ids, (id) => id);
    const notice = capNotice(adm.withheld);
    return finish(ctx, actions, prepared, confirmation, { action_id: action.id, data, ...(notice ? { notice } : {}) });
  }
  throw new JourneyError(`Unknown action "${prepared.action}".`, 'invalid_arguments', 400);
}

export function pendingBody(actions: ActionService, accountId: string, prepared: Prepared) {
  const issued = actions.issue(accountId, prepared.action, prepared.summary, prepared.args);
  return {
    status: 'pending_confirmation' as const,
    action: prepared.action,
    summary: prepared.summary,
    confirmation_token: issued.confirmation_token,
    expires_at: issued.expires_at,
    confirm_with: 'confirm_action',
    preview: prepared.preview,
  };
}

export function cancelledBody(prepared: Prepared) {
  return { status: 'cancelled' as const, action: prepared.action, summary: prepared.summary };
}
