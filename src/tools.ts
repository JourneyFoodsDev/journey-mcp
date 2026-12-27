import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { DEV_API_KEY_URL, HOSTED_MCP_URL, PRICE_API_KEY_URL } from './config.js';
import { JourneyError, NotConnectedError } from './errors.js';
import type { BillingHold, BillingMeter } from './billing/meter.js';
import { EntitlementError } from './billing/meter.js';
import { assertToolScope, hasWriteAccess } from './auth/scopes.js';
import { getRegistryAction, REGISTRY_ACTIONS } from './actions/registry.js';
import { capNotice, type Enforcer } from './policy/enforcer.js';
import type { Logger } from './logger.js';
import type { Account } from './auth/account.js';
import { backendPlan } from './auth/end-user.js';
import type { Entity } from './policy/policy.js';
import { classifyClient, type UsageEvent, type UsageSink } from './telemetry/usage-events.js';
import {
  IngredientSchema,
  IngredientSummarySchema,
  LabResultSchema,
  PriceForecastSchema,
  PriceSchema,
  PriceSeriesSummarySchema,
  ProductSchema,
  ProductSummarySchema,
  SupplierSchema,
  type Ingredient,
  type JourneyData,
  type PriceForecast,
  type LabSubjectType,
} from './api/types.js';
import { GET_INGREDIENT_NAME_CANDIDATES, GET_INGREDIENT_NUTRIENT_PROBES, hasPopulatedNutrients } from './api/ingredient-search.js';

export interface ToolContext {
  account: Account;
  data: JourneyData;
  enforcer: Enforcer;
  log: Logger;
  /** Where usage events go. Optional so tests and embedders can leave it out. */
  usage?: UsageSink;
  /** Client identity for usage reporting: MCP clientInfo (when known) and the HTTP user agent. */
  client?: () => { name?: string; version?: string; userAgent?: string };
  transport?: UsageEvent['transport'];
  /** Runs before each call (the Worker refreshes the user's session and tier here). */
  prepare?: () => Promise<void>;
  /**
   * Hosted mcprush gateway: Journey master/public reads only.
   * Company product tools and write tools are not registered.
   */
  publicReadOnly?: boolean;
  /** Weighted prepaid and monthly call metering. Hosted requests always attach this. */
  billing?: BillingMeter;
  /** When true, settle after the gateway accepts the response instead of inside the tool wrapper. */
  billingDeferSettle?: boolean;
  billingPending?: BillingHold[];
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const PROPOSED_WRITE = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const notice = z.string().optional().describe('Present when results were limited by the account data access policy.');

function ok(structured: Record<string, unknown>): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(structured, null, 2) }], structuredContent: structured };
}

function fail(e: unknown): CallToolResult {
  const message = e instanceof JourneyError ? e.message : 'Journey request failed. No data was returned.';
  const code = e instanceof JourneyError ? e.code : 'internal_error';
  const extra = e instanceof EntitlementError && e.snapshot
    ? {
        plan: e.snapshot.plan,
        mode: e.snapshot.mode,
        balance_cents: e.snapshot.balanceCents,
        month_calls: e.snapshot.monthCalls,
        included_calls: Number.isFinite(e.snapshot.includedCallsPerMonth) ? e.snapshot.includedCallsPerMonth : null,
        minimum_prepaid_usd: '5.00',
      }
    : {};
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: code, message, ...extra }) }] };
}

/** Per-call wrapper around the enforcer that tallies the records each call returns and withholds. */
function tallying(ctx: ToolContext) {
  const records: Record<string, number> = {};
  let withheld = 0;
  const enforcer: Enforcer = {
    checkRate: (a) => ctx.enforcer.checkRate(a),
    authorizeDataCall: (a) => ctx.enforcer.authorizeDataCall(a),
    refundDataCall: (a) => ctx.enforcer.refundDataCall?.(a) ?? Promise.resolve(),
    assertCapacity: (a, e) => ctx.enforcer.assertCapacity(a, e),
    capErrorFor: (a, d) => ctx.enforcer.capErrorFor(a, d),
    usage: (a) => ctx.enforcer.usage(a),
    async admit(a, e, items, idOf) {
      const r = await ctx.enforcer.admit(a, e, items, idOf);
      records[e] = (records[e] ?? 0) + r.allowed.length;
      withheld += r.withheld;
      return r;
    },
  };
  // Object.create keeps lazy getters on ctx (the Worker resolves account and data per call).
  const call = Object.create(ctx, { enforcer: { value: enforcer } }) as ToolContext;
  return { call, records, withheld: () => withheld };
}

function outcomeOf(e: unknown): UsageEvent['outcome'] {
  const code = e instanceof JourneyError ? e.code : 'internal_error';
  if (code === 'cap_exceeded') return 'cap_exceeded';
  if (code === 'rate_limited') return 'rate_limited';
  if (code === 'not_connected') return 'not_connected';
  if (code === 'entitlement_exhausted') return 'cap_exceeded';
  return 'error';
}

async function emitUsage(ctx: ToolContext, tool: string, started: number, outcome: UsageEvent['outcome'], errorCode: string | undefined, t: ReturnType<typeof tallying>) {
  if (!ctx.usage) return;
  try {
    let capMax = 0;
    let capEntity: string | undefined;
    try {
      const u = await ctx.enforcer.usage(ctx.account);
      for (const [e, n] of Object.entries(u.used)) {
        const lim = u.limits.lifetime[e as Entity];
        if (lim && lim > 0 && n / lim > capMax) {
          capMax = n / lim;
          capEntity = e;
        }
      }
    } catch {
      /* usage lookup is best effort */
    }
    const c = ctx.client?.() ?? {};
    const secrets = [ctx.account.upstreamApiKey, ctx.account.appToken].filter((s): s is string => Boolean(s));
    const userAgent = c.userAgent && secrets.some((s) => c.userAgent!.includes(s)) ? undefined : c.userAgent;
    await ctx.usage.emit({
      v: 1,
      ts: new Date().toISOString(),
      account: ctx.account.id,
      tier: ctx.account.tier ?? 'default',
      auth: ctx.account.authMethod,
      tool,
      outcome,
      ...(errorCode ? { error_code: errorCode } : {}),
      records: t.records,
      withheld: t.withheld(),
      cap_used_max: Math.round(capMax * 1000) / 1000,
      ...(capEntity ? { cap_entity_max: capEntity } : {}),
      client: classifyClient(c.name, userAgent),
      ...(c.version ? { client_version: c.version.slice(0, 40) } : {}),
      ...(userAgent ? { user_agent: userAgent.slice(0, 200) } : {}),
      transport: ctx.transport ?? 'http',
      latency_ms: Date.now() - started,
    });
  } catch (e) {
    ctx.log.warn('usage event failed', { tool, detail: (e as Error).message });
  }
}

/** Wraps every tool: rate limit, request logging, usage events, uniform error handling. */
function run<A>(ctx: ToolContext, tool: string, fn: (args: A, ctx: ToolContext) => Promise<CallToolResult>) {
  return async (args: A): Promise<CallToolResult> => {
    const started = Date.now();
    const t = tallying(ctx);
    let hold: BillingHold | undefined;
    let settled = false;
    try {
      if (ctx.prepare) await ctx.prepare();
      assertToolScope(ctx.account, tool);
      await ctx.enforcer.checkRate(ctx.account);
      if (ctx.billing) {
        try {
          hold = await ctx.billing.reserve(ctx.account, tool, args as Record<string, unknown>);
        } catch (e) {
          if (e instanceof EntitlementError) await ctx.enforcer.refundDataCall?.(ctx.account);
          throw e;
        }
      }
      const result = await fn(args, t.call);
      ctx.log.info('tool call', { tool, account: ctx.account.id, tier: ctx.account.tier ?? 'default', auth: ctx.account.authMethod, ms: Date.now() - started, outcome: result.isError ? 'error' : 'ok' });
      let code: string | undefined;
      if (result.isError) {
        try {
          code = JSON.parse((result.content[0] as { text: string }).text).error;
        } catch {
          code = 'error';
        }
        if (ctx.billing) await ctx.billing.release(ctx.account, hold);
      } else if (ctx.billing && hold) {
        if (ctx.billingDeferSettle && ctx.billingPending) {
          ctx.billingPending.push(hold);
          settled = true;
        } else {
          try {
            await ctx.billing.settle(ctx.account, hold);
            settled = true;
          } catch (settleError) {
            settled = true;
            ctx.log.error('billing settle failed after a successful tool call', { tool, account: ctx.account.id, detail: (settleError as Error).message });
          }
        }
      }
      await emitUsage(ctx, tool, started, result.isError ? (code === 'not_connected' ? 'not_connected' : 'error') : 'ok', code, t);
      return result;
    } catch (e) {
      if (!settled && ctx.billing) await ctx.billing.release(ctx.account, hold).catch(() => undefined);
      const level = e instanceof JourneyError && e.status < 500 ? 'warn' : 'error';
      ctx.log[level]('tool call failed', { tool, account: ctx.account.id, ms: Date.now() - started, error: e instanceof JourneyError ? e.code : 'internal_error', detail: (e as Error).message });
      await emitUsage(ctx, tool, started, outcomeOf(e), e instanceof JourneyError ? e.code : 'internal_error', t);
      return fail(e);
    }
  };
}

const FEATURE_LABEL = {
  ingredients: 'Journey ingredient data (developer API)',
  labs: 'Journey Labs verification lookup',
  products: 'Product data needs a signed-in Journey app account (connect with OAuth). Product lookup',
  prices: 'Journey price data',
  suppliers: 'Journey supplier data',
  writes: 'Journey write tools',
} as const;

/**
 * The price feed and the developer API do not accept each other's keys, and there is no public supplier route.
 * Say which key to set, or point at the hosted server, instead of a generic "not connected".
 */
const UNAVAILABLE_DETAIL: Partial<Record<keyof typeof FEATURE_LABEL, string>> = {
  ingredients:
    `Journey ingredient data needs JOURNEY_API_KEY. Create a developer API key at ${DEV_API_KEY_URL} and set JOURNEY_API_KEY. ` +
    `JOURNEY_PRICE_API_KEY is only for the price feed at ${PRICE_API_KEY_URL} and is not accepted by the developer API. No data was returned.`,
  prices:
    `Journey price data needs JOURNEY_PRICE_API_KEY. Get a free trial key at ${PRICE_API_KEY_URL} and set JOURNEY_PRICE_API_KEY. No data was returned.`,
  suppliers:
    `Journey supplier data is on the hosted Journey MCP server at ${HOSTED_MCP_URL}. Send your API key in the x-api-key header. ` +
    `Local npx does not call the internal supplier backend unless JOURNEY_SUPPLIER_API_BASE_URL is set, and a user API key is not sent there. No data was returned.`,
  writes:
    'Journey write tools need JOURNEY_AGENT_API_BASE_URL set to the Journey API and a company-scoped key with journey:write. ' +
    'request_quotes saves a draft and does not send it. No change was made.',
};

/** Refuse before any cap is touched when this server has no backend for the feature. */
function need(ctx: ToolContext, feature: keyof typeof FEATURE_LABEL) {
  if (ctx.data.available && !ctx.data.available(feature, cred(ctx))) {
    throw new NotConnectedError(FEATURE_LABEL[feature], UNAVAILABLE_DETAIL[feature]);
  }
}

const cred = (ctx: ToolContext): { apiKey?: string; appToken?: string; endUser?: { userId?: string; companyId?: string; tier?: string; status?: string; role?: string } } => ({
  apiKey: ctx.account.upstreamApiKey,
  appToken: ctx.account.appToken,
  endUser: {
    userId: ctx.account.userId,
    companyId: ctx.account.companyId,
    tier: backendPlan(ctx.account.tier),
    status: ctx.account.status ?? undefined,
    role: ctx.account.role ?? undefined,
  },
});

export function registerTools(server: McpServer, ctx: ToolContext) {
  server.registerTool(
    'search_suppliers',
    {
      title: 'Search suppliers',
      description:
        'Find food and CPG suppliers in the Journey network by ingredient, category, region (country or country code) or certification. Returns supplier summaries; use get_supplier for a full profile.',
      inputSchema: {
        query: z.string().min(2).max(200).optional().describe('Free-text search, e.g. supplier name or keyword'),
        ingredient: z.string().min(2).max(200).optional().describe('Ingredient the supplier provides, e.g. "pea protein"'),
        category: z.string().min(2).max(100).optional().describe('Supplier category, e.g. "Food Ingredients"'),
        region: z.string().min(2).max(100).optional().describe('Country name or ISO country code, e.g. "Brazil" or "BR"'),
        certification: z.string().min(2).max(100).optional().describe('Certification, e.g. "Organic", "Non-GMO", "Kosher"'),
        limit: z.number().int().min(1).max(25).default(10).describe('Maximum suppliers to return (1-25)'),
        page: z.number().int().min(1).max(40).default(1).describe('Result page (1-40)'),
      },
      outputSchema: { suppliers: z.array(SupplierSchema), returned: z.number().int(), notice },
      annotations: { title: 'Search suppliers', ...READ_ONLY },
    },
    run(ctx, 'search_suppliers', async (a: { query?: string; ingredient?: string; category?: string; region?: string; certification?: string; limit?: number; page?: number }, ctx) => {
      need(ctx, 'suppliers');
      if (!a.query && !a.ingredient && !a.category && !a.region && !a.certification) {
        return fail(new JourneyError('Provide at least one of query, ingredient, category, region or certification.', 'invalid_arguments', 400));
      }
      await ctx.enforcer.assertCapacity(ctx.account, 'supplier');
      const rows = await ctx.data.searchSuppliers({ ...a, limit: a.limit ?? 10, page: a.page ?? 1 }, cred(ctx));
      const adm = rows.length ? await ctx.enforcer.admit(ctx.account, 'supplier', rows, (s) => s.id) : { allowed: [], withheld: 0 };
      return ok({ suppliers: adm.allowed, returned: adm.allowed.length, notice: capNotice(adm.withheld) });
    }),
  );

  server.registerTool(
    'get_supplier',
    {
      title: 'Get supplier profile',
      description: 'Get the full Journey profile for one supplier: legal name, website, country, locations, categories, certifications, ingredients and verification status.',
      inputSchema: { supplier_id: z.string().min(1).max(200).describe('Supplier id (slug) from search_suppliers') },
      outputSchema: { supplier: SupplierSchema },
      annotations: { title: 'Get supplier profile', ...READ_ONLY },
    },
    run(ctx, 'get_supplier', async (a: { supplier_id: string }, ctx) => {
      need(ctx, 'suppliers');
      const s = await ctx.data.getSupplier(a.supplier_id, cred(ctx));
      if (!s) return fail(new JourneyError(`No supplier found with id "${a.supplier_id}".`, 'not_found', 404));
      const adm = await ctx.enforcer.admit(ctx.account, 'supplier', [s], (x) => x.id);
      return ok({ supplier: adm.allowed[0] });
    }),
  );

  server.registerTool(
    'search_ingredients',
    {
      title: 'Search ingredients',
      description: 'Search the Journey ingredient database by name and get matching ingredient ids with nutrition and sustainability scores. Use get_ingredient for the full profile.',
      inputSchema: {
        query: z.string().min(2).max(200).describe('Ingredient name or keyword, e.g. "oat" or "pea protein"'),
        limit: z.number().int().min(1).max(25).default(10).describe('Maximum ingredients to return (1-25)'),
      },
      outputSchema: { ingredients: z.array(IngredientSummarySchema), returned: z.number().int(), notice },
      annotations: { title: 'Search ingredients', ...READ_ONLY },
    },
    run(ctx, 'search_ingredients', async (a: { query: string; limit?: number }, ctx) => {
      need(ctx, 'ingredients');
      await ctx.enforcer.assertCapacity(ctx.account, 'ingredient');
      const rows = (await ctx.data.searchIngredients(a.query, a.limit ?? 10, cred(ctx))).map((i) => ({
        id: i.id,
        name: i.name,
        nutrition_score: i.nutrition_score ?? null,
        sustainability_score: i.sustainability_score ?? null,
      }));
      const adm = rows.length ? await ctx.enforcer.admit(ctx.account, 'ingredient', rows, (x) => x.id) : { allowed: [], withheld: 0 };
      return ok({ ingredients: adm.allowed, returned: adm.allowed.length, notice: capNotice(adm.withheld) });
    }),
  );

  server.registerTool(
    'get_ingredient',
    {
      title: 'Get ingredient profile',
      description: 'Get an ingredient profile from Journey: nutrition per 100 g, nutrition and sustainability scores, detailed nutrients, allergens and attributes. Look up by Journey ingredient id or by name.',
      inputSchema: {
        ingredient_id: z.string().min(1).max(100).optional().describe('Journey ingredient id'),
        name: z.string().min(2).max(200).optional().describe('Ingredient name, e.g. "mango" (best match is returned)'),
      },
      outputSchema: { ingredient: IngredientSchema, matched_by: z.enum(['id', 'name']) },
      annotations: { title: 'Get ingredient profile', ...READ_ONLY },
    },
    run(ctx, 'get_ingredient', async (a: { ingredient_id?: string; name?: string }, ctx) => {
      need(ctx, 'ingredients');
      if (!a.ingredient_id && !a.name) return fail(new JourneyError('Provide ingredient_id or name.', 'invalid_arguments', 400));
      if (a.ingredient_id) {
        // Count the ingredient before fetching its full profile so a capped account never receives it.
        await ctx.enforcer.admit(ctx.account, 'ingredient', [a.ingredient_id], (x) => x);
        const ing = await ctx.data.getIngredient(a.ingredient_id, cred(ctx));
        if (!ing) return fail(new JourneyError(`No ingredient found with id "${a.ingredient_id}".`, 'not_found', 404));
        return ok({ ingredient: ing, matched_by: 'id' });
      }
      await ctx.enforcer.assertCapacity(ctx.account, 'ingredient');
      const candidates = await ctx.data.searchIngredients(a.name!, GET_INGREDIENT_NAME_CANDIDATES, cred(ctx));
      if (!candidates.length) return fail(new JourneyError(`No ingredient found matching "${a.name}".`, 'not_found', 404));
      // Probe only the top ranked names. Prefer the first profile that actually has nutrients.
      let chosen: Ingredient | null = null;
      let fallback: Ingredient | null = null;
      for (const candidate of candidates.slice(0, GET_INGREDIENT_NUTRIENT_PROBES)) {
        const profile = await ctx.data.getIngredient(candidate.id, cred(ctx));
        if (!profile) continue;
        if (!fallback) fallback = profile;
        if (hasPopulatedNutrients(profile)) {
          chosen = profile;
          break;
        }
      }
      const ing = chosen ?? fallback;
      if (!ing) return fail(new JourneyError(`No ingredient found matching "${a.name}".`, 'not_found', 404));
      await ctx.enforcer.admit(ctx.account, 'ingredient', [ing.id], (x) => x);
      return ok({ ingredient: ing, matched_by: 'name' });
    }),
  );

  server.registerTool(
    'get_ingredient_price',
    {
      title: 'Get ingredient price index',
      description: 'Get the Journey price index (base 100) and recent index history for commodity and novel ingredient prices (e.g. cocoa, sugar, coffee). Values are indexes, not raw prices. Set include_forecast for the P10/P50/P90 range on the same index.',
      inputSchema: {
        ingredient: z.string().min(2).max(100).describe('Commodity or novel ingredient name or symbol, e.g. "cocoa" or "COCOA"'),
        days: z.number().int().min(1).max(3650).default(365).describe('History window in days (default 365). The earliest point in the window is index 100.'),
        include_forecast: z.boolean().default(false).describe('Also return the P10/P50/P90 forecast range on the same base-100 index (published only where it beats a naive backtest)'),
      },
      outputSchema: { price: PriceSchema, forecast: PriceForecastSchema.optional() },
      annotations: { title: 'Get ingredient price index', ...READ_ONLY },
    },
    run(ctx, 'get_ingredient_price', async (a: { ingredient: string; days?: number; include_forecast?: boolean }, ctx) => {
      need(ctx, 'prices');
      // A price lookup counts toward both the price series cap and the ingredient cap (one ingredient record per series).
      await ctx.enforcer.assertCapacity(ctx.account, 'price_series');
      await ctx.enforcer.assertCapacity(ctx.account, 'ingredient');
      const p = await ctx.data.getIngredientPrice(a.ingredient, a.days ?? 365, cred(ctx));
      if (!p) return fail(new JourneyError(`Journey does not publish a price series for "${a.ingredient}" yet.`, 'not_found', 404));
      await ctx.enforcer.admit(ctx.account, 'ingredient', [p], (x) => `price:${x.series_id}`);
      await ctx.enforcer.admit(ctx.account, 'price_series', [p], (x) => x.series_id);
      // The forecast belongs to the same series, so it adds no new record to the count.
      let forecast: PriceForecast | undefined;
      // Same history window as the index so the forecast shares its base of 100. The adapter caps the horizon at 90 days.
      if (a.include_forecast) forecast = (await ctx.data.getPriceForecast(p.symbol, a.days ?? 365, cred(ctx))) ?? undefined;
      return ok(forecast ? { price: p, forecast } : { price: p });
    }),
  );

  server.registerTool(
    'list_price_series',
    {
      title: 'List price series',
      description: 'List commodity and novel ingredient prices Journey publishes a price index for (symbol, name, unit, currency). No index levels and no raw prices are included; use get_ingredient_price for the index.',
      inputSchema: {},
      outputSchema: { series: z.array(PriceSeriesSummarySchema), returned: z.number().int() },
      annotations: { title: 'List price series', ...READ_ONLY },
    },
    run(ctx, 'list_price_series', async (_a: Record<string, never>, ctx) => {
      need(ctx, 'prices');
      const series = await ctx.data.listPriceSeries(cred(ctx));
      return ok({ series, returned: series.length });
    }),
  );

  server.registerTool(
    'compare_suppliers',
    {
      title: 'Compare suppliers',
      description: 'Compare two to five Journey suppliers side by side: countries, categories, certifications, ingredients and verification status, plus what they share.',
      inputSchema: { supplier_ids: z.array(z.string().min(1).max(200)).min(2).max(5).describe('Two to five supplier ids from search_suppliers') },
      outputSchema: {
        suppliers: z.array(SupplierSchema),
        comparison: z.object({
          shared_certifications: z.array(z.string()),
          shared_categories: z.array(z.string()),
          shared_ingredients: z.array(z.string()),
          by_supplier: z.array(z.object({ id: z.string(), unique_certifications: z.array(z.string()), country: z.string().nullable(), verification_status: z.string().nullable() })),
        }),
        not_found: z.array(z.string()),
        notice,
      },
      annotations: { title: 'Compare suppliers', ...READ_ONLY },
    },
    run(ctx, 'compare_suppliers', async (a: { supplier_ids: string[] }, ctx) => {
      need(ctx, 'suppliers');
      const ids = [...new Set(a.supplier_ids)];
      if (ids.length < 2) return fail(new JourneyError('Provide at least two different supplier ids.', 'invalid_arguments', 400));
      const found = await Promise.all(ids.map((id) => ctx.data.getSupplier(id, cred(ctx))));
      const present = found.filter((s): s is NonNullable<typeof s> => Boolean(s));
      const notFound = ids.filter((_, i) => !found[i]);
      if (present.length < 2) return fail(new JourneyError(`At least two suppliers are needed to compare. Not found: ${notFound.join(', ')}.`, 'not_found', 404));
      const adm = await ctx.enforcer.admit(ctx.account, 'supplier', present, (s) => s.id);
      if (adm.allowed.length < 2) throw await ctx.enforcer.capErrorFor(ctx.account, 'This account does not have enough remaining supplier allowance to compare.');
      const list = adm.allowed;
      const inter = (pick: (s: (typeof list)[number]) => string[]) => {
        const sets = list.map((s) => new Set(pick(s).map((x) => x.toLowerCase())));
        return pick(list[0]).filter((x) => sets.every((st) => st.has(x.toLowerCase())));
      };
      const sharedCerts = inter((s) => s.certifications);
      return ok({
        suppliers: list,
        comparison: {
          shared_certifications: sharedCerts,
          shared_categories: inter((s) => s.categories),
          shared_ingredients: inter((s) => s.ingredients),
          by_supplier: list.map((s) => ({
            id: s.id,
            unique_certifications: s.certifications.filter((c) => !sharedCerts.includes(c)),
            country: s.country ?? null,
            verification_status: s.verification_status ?? null,
          })),
        },
        not_found: notFound,
        notice: capNotice(adm.withheld),
      });
    }),
  );

  if (!ctx.publicReadOnly) server.registerTool(
    'search_products',
    {
      title: 'Search my products',
      description: "List or search the signed-in Journey account's own products (formulations) by name, optionally filtered by status. Needs a Journey app account connected with OAuth.",
      inputSchema: {
        query: z.string().min(1).max(200).optional().describe('Product name contains, case-insensitive'),
        status: z.enum(['active', 'concept', 'discontinued']).optional().describe('Product status filter'),
        page: z.number().int().min(1).max(40).default(1).describe('Result page (1-40)'),
        limit: z.number().int().min(1).max(25).default(10).describe('Products per page (1-25)'),
      },
      outputSchema: { products: z.array(ProductSummarySchema), returned: z.number().int(), total: z.number().int().nullable(), notice },
      annotations: { title: 'Search my products', ...READ_ONLY },
    },
    run(ctx, 'search_products', async (a: { query?: string; status?: 'active' | 'concept' | 'discontinued'; page?: number; limit?: number }, ctx) => {
      need(ctx, 'products');
      await ctx.enforcer.assertCapacity(ctx.account, 'product');
      const r = await ctx.data.searchProducts({ query: a.query, status: a.status, page: a.page ?? 1, limit: a.limit ?? 10 }, cred(ctx));
      const adm = r.products.length ? await ctx.enforcer.admit(ctx.account, 'product', r.products, (p) => p.id) : { allowed: [], withheld: 0 };
      return ok({ products: adm.allowed, returned: adm.allowed.length, total: r.total, notice: capNotice(adm.withheld) });
    }),
  );

  if (!ctx.publicReadOnly) server.registerTool(
    'get_product',
    {
      title: 'Get my product',
      description: "Get one of the signed-in account's products: summary, ingredient list and nutrition panel. Choose sections to keep the answer short. Needs a Journey app account connected with OAuth.",
      inputSchema: {
        product_id: z.string().regex(/^[a-f0-9]{24}$/i, 'Expected a 24-character Journey product id').describe('Product id from search_products'),
        sections: z.array(z.enum(['summary', 'ingredients', 'nutrition'])).min(1).max(3).default(['summary', 'ingredients', 'nutrition']).describe('Which parts to return'),
      },
      outputSchema: { product: ProductSchema },
      annotations: { title: 'Get my product', ...READ_ONLY },
    },
    run(ctx, 'get_product', async (a: { product_id: string; sections?: ('summary' | 'ingredients' | 'nutrition')[] }, ctx) => {
      need(ctx, 'products');
      await ctx.enforcer.assertCapacity(ctx.account, 'product');
      const p = await ctx.data.getProduct(a.product_id, cred(ctx));
      if (!p) return fail(new JourneyError(`No product found with id "${a.product_id}".`, 'not_found', 404));
      const adm = await ctx.enforcer.admit(ctx.account, 'product', [p], (x) => x.id);
      const [prod] = adm.allowed;
      const want = new Set(a.sections ?? ['summary', 'ingredients', 'nutrition']);
      const { ingredients, nutrition, nutrition_score, serving_size, serving_size_unit, ...summary } = prod;
      return ok({
        product: {
          ...summary,
          ...(want.has('ingredients') ? { ingredients } : {}),
          ...(want.has('nutrition') ? { nutrition, nutrition_score, serving_size, serving_size_unit } : {}),
        },
      });
    }),
  );

  server.registerTool(
    'verify_lab_result',
    {
      title: 'Verify Journey Labs result',
      description: 'Check whether a product or ingredient has a Journey Labs verified (accredited) test result and return its summary.',
      inputSchema: {
        subject: z.string().min(2).max(200).describe('Journey id of the ingredient, product, supplier or company'),
        subject_type: z.enum(['ingredient', 'product', 'supplier', 'company']).default('ingredient').describe('What the subject id refers to'),
        result_id: z.string().min(1).max(100).optional().describe('Journey Labs result id, if known'),
      },
      outputSchema: { result: LabResultSchema },
      annotations: { title: 'Verify Journey Labs result', ...READ_ONLY },
    },
    run(ctx, 'verify_lab_result', async (a: { subject: string; subject_type?: LabSubjectType; result_id?: string }, ctx) => {
      need(ctx, 'labs');
      await ctx.enforcer.assertCapacity(ctx.account, 'lab_result');
      // PDF reports are a paid feature: free accounts get the summary only.
      const tier = (await ctx.enforcer.usage(ctx.account)).tier;
      const r = await ctx.data.verifyLabResult(a.subject, a.result_id, cred(ctx), { subjectType: a.subject_type ?? 'ingredient', includePdf: tier !== 'free' });
      if (tier === 'free' && r.pdf_available) r.pdf_url = null;
      if (r.verified) await ctx.enforcer.admit(ctx.account, 'lab_result', [r], (x) => x.result_id ?? `subject:${x.subject.toLowerCase()}`);
      return ok({ result: r });
    }),
  );

  server.registerTool(
    'list_actions',
    {
      title: 'List Journey actions',
      description: 'List the 12 Journey catalog actions. This does not run them. Use execute_action to run one. Every catalog action is a read.',
      inputSchema: {},
      outputSchema: {
        actions: z.array(z.object({
          id: z.string(),
          name: z.string(),
          description: z.string(),
          inputs: z.array(z.object({ key: z.string(), label: z.string(), required: z.boolean() })),
        })),
        returned: z.number().int(),
      },
      annotations: { title: 'List Journey actions', ...READ_ONLY },
    },
    run(ctx, 'list_actions', async () => ok({ actions: REGISTRY_ACTIONS, returned: REGISTRY_ACTIONS.length })),
  );

  server.registerTool(
    'execute_action',
    {
      title: 'Run a catalog action',
      description: 'Run one read action from list_actions. Catalog actions only read Journey data. A write is not in this catalog. Writes use the write tools and stay pending until a person confirms them in the Journey app.',
      inputSchema: {
        action_id: z.string().min(3).max(80).describe('Action id from list_actions, e.g. ingredient.search'),
        input: z.record(z.unknown()).optional().describe('Action inputs, such as { "name": "oat" }'),
      },
      outputSchema: { action_id: z.string(), data: z.unknown(), notice },
      annotations: { title: 'Run a catalog action', ...READ_ONLY },
    },
    run(ctx, 'execute_action', async (a: { action_id: string; input?: Record<string, unknown> }, ctx) => {
      const action = getRegistryAction(a.action_id);
      if (!action) return fail(new JourneyError(`Unknown action "${a.action_id}". Call list_actions for the catalog.`, 'not_found', 404));
      if (ctx.publicReadOnly && /^(formulation|nutrition|sustainability)\./.test(action.id)) {
        return fail(new JourneyError('This gateway returns Journey master catalog data only. No data was returned.', 'insufficient_scope', 403));
      }
      const input = a.input ?? {};
      const missing = action.inputs.filter((field) => field.required && (input[field.key] == null || String(input[field.key]).trim() === '')).map((field) => field.key);
      if (missing.length) return fail(new JourneyError(`Missing required input(s): ${missing.join(', ')}`, 'invalid_arguments', 400));
      const text = (key: string) => String(input[key] ?? '').trim();
      if (action.id === 'ingredient.search' || action.id === 'ingredient.list') {
        need(ctx, 'ingredients');
        await ctx.enforcer.assertCapacity(ctx.account, 'ingredient');
        const rows = (await ctx.data.searchIngredients(text('name'), 10, cred(ctx))).map((row) => ({ id: row.id, name: row.name }));
        const adm = rows.length ? await ctx.enforcer.admit(ctx.account, 'ingredient', rows, (row) => row.id) : { allowed: [], withheld: 0 };
        return ok({ action_id: action.id, data: adm.allowed, notice: capNotice(adm.withheld) });
      }
      if (action.id === 'ingredient.detail') {
        need(ctx, 'ingredients');
        await ctx.enforcer.admit(ctx.account, 'ingredient', [text('id')], (id) => id);
        const ingredient = await ctx.data.getIngredient(text('id'), cred(ctx));
        if (!ingredient) return fail(new JourneyError(`No ingredient found with id "${text('id')}".`, 'not_found', 404));
        return ok({ action_id: action.id, data: ingredient });
      }
      if (action.id === 'supplier.list') {
        need(ctx, 'suppliers');
        await ctx.enforcer.assertCapacity(ctx.account, 'supplier');
        const rows = await ctx.data.searchSuppliers({ query: text('query'), limit: 10, page: 1 }, cred(ctx));
        const adm = rows.length ? await ctx.enforcer.admit(ctx.account, 'supplier', rows, (row) => row.id) : { allowed: [], withheld: 0 };
        return ok({ action_id: action.id, data: adm.allowed, notice: capNotice(adm.withheld) });
      }
      if (action.id === 'supplier.ingredients') {
        need(ctx, 'suppliers');
        const supplier = await ctx.data.getSupplier(text('supplier_id'), cred(ctx));
        if (!supplier) return fail(new JourneyError(`No supplier found with id "${text('supplier_id')}".`, 'not_found', 404));
        await ctx.enforcer.admit(ctx.account, 'supplier', [supplier], (row) => row.id);
        return ok({ action_id: action.id, data: { supplier_id: supplier.id, ingredients: supplier.ingredients } });
      }
      if (action.id === 'formulation.list') {
        need(ctx, 'products');
        await ctx.enforcer.assertCapacity(ctx.account, 'product');
        const listed = await ctx.data.searchProducts({ page: 1, limit: 10 }, cred(ctx));
        const adm = listed.products.length ? await ctx.enforcer.admit(ctx.account, 'product', listed.products, (row) => row.id) : { allowed: [], withheld: 0 };
        return ok({ action_id: action.id, data: adm.allowed, notice: capNotice(adm.withheld) });
      }
      if (action.id === 'formulation.detail' || action.id === 'nutrition.forProduct' || action.id === 'sustainability.forProduct') {
        need(ctx, 'products');
        const product = await ctx.data.getProduct(text('id'), cred(ctx));
        if (!product) return fail(new JourneyError(`No product found with id "${text('id')}".`, 'not_found', 404));
        await ctx.enforcer.admit(ctx.account, 'product', [product], (row) => row.id);
        return ok({ action_id: action.id, data: product });
      }
      return fail(new JourneyError(`${action.name} needs a signed-in Journey app session. No data was returned.`, 'not_connected', 501));
    }),
  );

  if (!ctx.publicReadOnly && ctx.account.companyId && hasWriteAccess(ctx.account.scopes)) registerWriteTools(server, ctx);
}

const pending = z.object({
  id: z.string(),
  tool: z.string(),
  summary: z.string(),
  args: z.record(z.unknown()),
});

function registerWriteTools(server: McpServer, ctx: ToolContext) {
  server.registerTool(
    'request_quotes',
    {
      title: 'Request a quote draft',
      description:
        'Propose a quote request for an ingredient. Journey saves a draft for a person at the company to approve. Nothing is emailed or sent to a supplier. The response is pending confirmation.',
      inputSchema: {
        ingredient: z.string().min(1).max(200).describe('Ingredient the quote is about, e.g. "oat flour"'),
        quantity: z.string().min(1).max(200).optional().describe('Quantity the buyer wants, e.g. "1000 kg"'),
        notes: z.string().min(1).max(1000).optional().describe('Notes for the buyer to review. Do not include a supplier email.'),
        supplier_id: z.string().min(1).max(80).optional().describe('Journey supplier id, when the buyer named one'),
        idempotency_key: z.string().min(1).max(200).optional().describe('Repeat-safe key. The same key and input return the original draft proposal.'),
      },
      outputSchema: {
        status: z.literal('pending_confirmation'),
        message: z.string(),
        pendingAction: pending,
        emailed: z.literal(false),
        sent: z.literal(false),
        idempotent: z.boolean().optional(),
      },
      annotations: { title: 'Request a quote draft', ...PROPOSED_WRITE },
    },
    run(ctx, 'request_quotes', async (a: { ingredient: string; quantity?: string; notes?: string; supplier_id?: string; idempotency_key?: string }, ctx) => {
      need(ctx, 'writes');
      const limits = (await ctx.enforcer.usage(ctx.account)).limits;
      if (limits.lifetime.supplier === 0) {
        return fail(new JourneyError('This plan does not include the Journey supplier network. No change was made.', 'plan_restricted', 403));
      }
      const result = await ctx.data.requestQuotes(a, cred(ctx));
      if (!result) return fail(new JourneyError('The quote draft could not be proposed. No change was made.', 'not_found', 404));
      return ok(result);
    }),
  );

  server.registerTool(
    'create_watch',
    {
      title: 'Watch an ingredient',
      description:
        'Propose a watch on an ingredient the company can see, for price, recall, or supplier changes. Nothing is saved until a person confirms it in the Journey app.',
      inputSchema: {
        ingredient_id: z.string().min(1).max(80).describe('Journey ingredient id from search_ingredients or get_ingredient'),
        signals: z.array(z.enum(['price', 'recall', 'supplier'])).min(1).max(3).optional().describe('What to watch. Defaults to price, recall, and supplier.'),
        idempotency_key: z.string().min(1).max(200).optional().describe('Repeat-safe key for this watch proposal.'),
      },
      outputSchema: {
        status: z.literal('pending_confirmation'),
        message: z.string(),
        pendingAction: pending,
        emailed: z.literal(false),
        sent: z.literal(false),
        idempotent: z.boolean().optional(),
      },
      annotations: { title: 'Watch an ingredient', ...PROPOSED_WRITE },
    },
    run(ctx, 'create_watch', async (a: { ingredient_id: string; signals?: Array<'price' | 'recall' | 'supplier'>; idempotency_key?: string }, ctx) => {
      need(ctx, 'writes');
      const result = await ctx.data.createWatch(a, cred(ctx));
      if (!result) return fail(new JourneyError('No ingredient with that id is available to this company. No change was made.', 'not_found', 404));
      return ok(result);
    }),
  );

  server.registerTool(
    'add_to_product',
    {
      title: 'Add ingredient to a product',
      description:
        'Propose adding one ingredient to a product formula the company owns. Existing ingredient rows are left as they are. Nothing changes until a person confirms it in the Journey app. Another company\'s product or private ingredient is not found.',
      inputSchema: {
        product_id: z.string().min(1).max(80).describe('Product id from search_products or get_product'),
        ingredient_id: z.string().min(1).max(80).describe('Ingredient id from the Journey catalog or this company'),
        weight: z.number().min(0).max(1_000_000).optional().describe('Amount to store on the new row'),
        unit: z.string().min(1).max(20).optional().describe('Unit for the new row, e.g. "g"'),
        percentage: z.number().min(0).max(100).optional().describe('Formula percentage for the new row'),
        idempotency_key: z.string().min(1).max(200).optional().describe('Repeat-safe key for this proposal.'),
      },
      outputSchema: {
        status: z.literal('pending_confirmation'),
        message: z.string(),
        pendingAction: pending,
        emailed: z.literal(false),
        sent: z.literal(false),
        idempotent: z.boolean().optional(),
      },
      annotations: { title: 'Add ingredient to a product', ...PROPOSED_WRITE },
    },
    run(ctx, 'add_to_product', async (a: { product_id: string; ingredient_id: string; weight?: number; unit?: string; percentage?: number; idempotency_key?: string }, ctx) => {
      need(ctx, 'writes');
      const result = await ctx.data.addToProduct(a, cred(ctx));
      if (!result) return fail(new JourneyError('No product with that id belongs to this company. No change was made.', 'not_found', 404));
      return ok(result);
    }),
  );

  server.registerTool(
    'draft_spec',
    {
      title: 'Draft an ingredient spec',
      description:
        'Propose an ingredient spec draft for an ingredient this company can see. Nothing is published. The response is pending confirmation until a person confirms it in the Journey app.',
      inputSchema: {
        ingredient_id: z.string().min(1).max(80).describe('Journey ingredient id from search_ingredients or get_ingredient'),
        notes: z.string().min(1).max(1000).optional().describe('Notes for the person who will confirm the draft'),
        idempotency_key: z.string().min(1).max(200).optional().describe('Repeat-safe key for this spec proposal.'),
      },
      outputSchema: {
        status: z.literal('pending_confirmation'),
        message: z.string(),
        pendingAction: pending,
        emailed: z.literal(false),
        sent: z.literal(false),
        idempotent: z.boolean().optional(),
      },
      annotations: { title: 'Draft an ingredient spec', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    run(ctx, 'draft_spec', async (a: { ingredient_id: string; notes?: string; idempotency_key?: string }, ctx) => {
      need(ctx, 'writes');
      const result = await ctx.data.draftSpec(a, cred(ctx));
      if (!result) return fail(new JourneyError('No ingredient with that id is available to this company. No change was made.', 'not_found', 404));
      return ok(result);
    }),
  );
}

export const TOOL_NAMES = [
  'search_suppliers',
  'get_supplier',
  'compare_suppliers',
  'search_ingredients',
  'get_ingredient',
  'get_ingredient_price',
  'list_price_series',
  'search_products',
  'get_product',
  'verify_lab_result',
  'list_actions',
  'execute_action',
] as const;

export const WRITE_TOOL_NAMES = ['request_quotes', 'create_watch', 'add_to_product', 'draft_spec'] as const;

/** Company-scoped product reads. These return a signed-in customer's own formulations. */
export const COMPANY_READ_TOOL_NAMES = ['search_products', 'get_product'] as const;

/** Journey master/public reads exposed on the mcprush gateway. */
export const PUBLIC_READ_TOOL_NAMES = TOOL_NAMES.filter(
  (name) => !(COMPANY_READ_TOOL_NAMES as readonly string[]).includes(name),
);
