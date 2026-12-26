import { JourneyError, NotConnectedError, UpstreamError } from '../errors.js';
import type { JourneyConfig } from '../config.js';
import type { Logger } from '../logger.js';
import { signEndUser } from '../auth/end-user.js';
import { JourneyHttpClient, unwrap } from './client.js';
import { INGREDIENT_SEARCH_UPSTREAM_LIMIT, ingredientQueryVariants, normalizeNutrientValue, rankIngredientCandidates } from './ingredient-search.js';
import { INDEX_BASE, indexForecast, indexHistory, indexLevel, omitRawPrices, readIndex, readRawLevel } from './prices.js';
import type { Credential, Ingredient, JourneyData, LabLookupOptions, LabResult, Price, PriceForecast, PriceSeriesSummary, Product, ProductQuery, ProductSummary, Supplier, SupplierQuery } from './types.js';

/**
 * Endpoint map. Base URLs come from the environment, with production defaults in loadConfig.
 *
 * Suppliers  -> Internal backend only (x-journey-service-key, never a user's x-api-key). No default base URL.
 *               GET /api/v1/supplier/profiles?search=  and  /api/v1/supplier/profiles/:slug
 * Ingredients-> Developer API https://devapi.journeyfoods.io (x-api-key): GET /ingredients/search?q=, /ingredients/:id, /nutrients/:id, /allergens/:id
 * Prices     -> Price feed https://price.journeyfoods.io (x-api-key): GET /api/v1/commodities, /api/v1/commodities/:symbol/quote|history|forecast
 *               Tool results are a base-100 index and P10–P90 ranges. Raw levels are not returned.
 *               Ingredient -> commodity mapping is a name/symbol match.
 * Products   -> Journey app API, the signed-in user's own products (remote OAuth only):
 *               GET /api/v1/product/product-list, /api/v1/product/product-detail/:id
 * Labs       -> Journey app API: GET /api/v1/lab-results/verify (set JOURNEY_LABS_VERIFY_PATH to enable)
 */
export const ENDPOINTS = {
  supplierList: '/api/v1/supplier/profiles',
  supplierBySlug: (slug: string) => `/api/v1/supplier/profiles/${encodeURIComponent(slug)}`,
  ingredientSearch: '/ingredients/search',
  ingredientById: (id: string) => `/ingredients/${encodeURIComponent(id)}`,
  nutrientsById: (id: string) => `/nutrients/${encodeURIComponent(id)}`,
  allergensById: (id: string) => `/allergens/${encodeURIComponent(id)}`,
  commodityList: '/api/v1/commodities',
  productList: '/api/v1/product/product-list',
  productDetail: (id: string) => `/api/v1/product/product-detail/${encodeURIComponent(id)}`,
  commodity: (symbol: string, resource: 'quote' | 'history' | 'forecast') => `/api/v1/commodities/${encodeURIComponent(symbol)}/${resource}`,
};

const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const num = (v: unknown) => {
  if (typeof v === 'string' && v.trim() === '') return null;
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
};
const strs = (v: unknown): string[] =>
  Array.isArray(v)
    ? v
        .map((x) => (typeof x === 'string' ? x : x && typeof x === 'object' ? str((x as Record<string, unknown>).name) ?? str((x as Record<string, unknown>).city) ?? str((x as Record<string, unknown>).country) : null))
        .filter((x): x is string => Boolean(x))
    : [];

export function normalizeSupplier(row: Record<string, unknown>): Supplier {
  const id = str(row.slug) ?? str(row.id) ?? str(row._id);
  if (!id) throw new UpstreamError('Supplier record has no id.', 502, ENDPOINTS.supplierList);
  return {
    id,
    name: str(row.displayName) ?? str(row.name) ?? id,
    legal_name: str(row.legalName),
    website: str(row.website),
    country: str(row.country),
    country_code: str(row.countryCode),
    role: str(row.role),
    categories: strs(row.categories),
    certifications: strs(row.certifications),
    ingredients: strs(row.ingredients),
    locations: strs(row.locations),
    verification_status: str(row.verificationStatus),
    domain_verified: typeof row.domainVerified === 'boolean' ? row.domainVerified : null,
  };
}

function rejectSeeded(payload: unknown, endpoint: string) {
  const inner = payload && typeof payload === 'object' ? (payload as Record<string, unknown>).data : undefined;
  const rec = inner && typeof inner === 'object' ? (inner as Record<string, unknown>) : undefined;
  const rows = Array.isArray(rec?.data) ? (rec!.data as Record<string, unknown>[]) : [];
  if (rec?.mongo === false || rows.some((r) => r?.source === 'memory_seed')) {
    throw new UpstreamError('Live supplier data is unavailable right now, so no suppliers are listed.', 503, endpoint);
  }
}

export function normalizeIngredient(row: Record<string, unknown>): Ingredient {
  const id = str(row.id) ?? str(row._id);
  if (!id) throw new UpstreamError('Ingredient record has no id.', 502, ENDPOINTS.ingredientSearch);
  const macros: Record<string, number | null> = {};
  for (const k of ['energy', 'protein', 'fat', 'carbs', 'fiber', 'sodium', 'sugar']) if (k in row) macros[k] = num(row[k]);
  return {
    id,
    name: str(row.name) ?? id,
    image_url: str(row.image_url),
    nutrition_score: num(row.nutrition_score),
    sustainability_score: num(row.sustainability_score),
    nutrition_per_100g: Object.keys(macros).length ? macros : undefined,
  };
}

export function normalizeProduct(row: Record<string, unknown>, endpoint: string): ProductSummary {
  const id = str(row._id) ?? str(row.id);
  if (!id) throw new UpstreamError('Product record has no id.', 502, endpoint);
  const brand = row.brand && typeof row.brand === 'object' ? str((row.brand as Record<string, unknown>).name) : str(row.brand) ?? str(row.brandName);
  return {
    id,
    name: str(row.name) ?? id,
    status: str(row.status),
    category: str(row.category),
    sub_category: str(row.subCategory),
    brand,
    updated_at: str(row.updatedAt),
  };
}

const matches = (hay: string[], needle?: string) => !needle || hay.some((h) => h.toLowerCase().includes(needle.toLowerCase()));

/** Master catalog is shared. A product row that names a company is returned only for that company. */
function visibleToCaller(row: Record<string, unknown>, cred: Credential): boolean {
  const mine = cred.endUser?.companyId?.trim();
  const company = row.company && typeof row.company === 'object' ? (row.company as Record<string, unknown>) : undefined;
  const theirs = str(row.companyId) ?? str(row.company_id) ?? (company ? str(company.id) ?? str(company.companyId) : null);
  if (!mine || !theirs) return true;
  return mine === theirs;
}

export class RestJourneyData implements JourneyData {
  readonly dev: JourneyHttpClient;
  readonly suppliers: JourneyHttpClient;
  readonly prices: JourneyHttpClient;
  readonly labs: JourneyHttpClient;
  constructor(private readonly cfg: JourneyConfig, log: Logger, private readonly fetchImpl: typeof fetch = (input, init) => fetch(input, init)) {
    this.dev = new JourneyHttpClient(cfg.apiBaseUrl, cfg.apiKey, log, fetchImpl, cfg.requestTimeoutMs, 'journey-dev-api');
    // No default key: the internal supplier backend takes x-journey-service-key, not the caller's x-api-key.
    this.suppliers = new JourneyHttpClient(cfg.supplierApiBaseUrl, undefined, log, fetchImpl, cfg.requestTimeoutMs, 'journey-supplier-api');
    this.prices = new JourneyHttpClient(cfg.priceApiBaseUrl, cfg.priceApiKey, log, fetchImpl, cfg.requestTimeoutMs, 'journey-price-api');
    // No default key: the verification summary is public, and the developer API key is never sent to the app API.
    this.labs = new JourneyHttpClient(cfg.labsApiBaseUrl, undefined, log, fetchImpl, cfg.requestTimeoutMs, 'journey-labs-api');
    // No default key: product calls only ever carry the signed-in user's own session.
    this.app = new JourneyHttpClient(cfg.appApiBaseUrl, undefined, log, fetchImpl, cfg.requestTimeoutMs, 'journey-app-api');
  }
  readonly app: JourneyHttpClient;

  /** End-user headers for one backend call. Empty when the signing secret or the identity is missing. */
  private endUserHeaders(cred: Credential, extra?: Record<string, string>): Record<string, string> {
    return { ...extra, ...signEndUser(cred.endUser ?? {}, this.cfg.endUserSigningSecret) };
  }

  private supplierHeaders(cred: Credential): Record<string, string> {
    return this.endUserHeaders(cred, this.cfg.supplierServiceKey ? { 'x-journey-service-key': this.cfg.supplierServiceKey } : undefined);
  }

  async searchSuppliers(q: SupplierQuery, cred: Credential): Promise<Supplier[]> {
    // Filters run server side (GET /api/v1/supplier/profiles with ingredient/category/region/certification).
    // The client-side filter below stays as a guard for API versions that ignore them.
    const payload = await this.suppliers.request(ENDPOINTS.supplierList, {
      query: { search: q.query, ingredient: q.ingredient, category: q.category, region: q.region, certification: q.certification, pageSize: q.limit, page: q.page },
      headers: this.supplierHeaders(cred),
    });
    rejectSeeded(payload, ENDPOINTS.supplierList);
    const rows = unwrap(payload);
    if (!Array.isArray(rows)) throw new UpstreamError('Supplier search returned an unexpected shape.', 502, ENDPOINTS.supplierList);
    return rows
      .map((r) => normalizeSupplier(r as Record<string, unknown>))
      .filter((s) => matches(s.ingredients, q.ingredient) || (q.ingredient ? matches([s.name], q.ingredient) : true))
      .filter((s) => matches(s.categories, q.category))
      .filter((s) => matches(s.certifications, q.certification))
      .filter((s) => matches([s.country ?? '', s.country_code ?? '', ...s.locations], q.region))
      .slice(0, q.limit);
  }

  async getSupplier(id: string, cred: Credential): Promise<Supplier | null> {
    const payload = await this.suppliers.request(ENDPOINTS.supplierBySlug(id), { headers: this.supplierHeaders(cred) });
    if (!payload) return null;
    const row = unwrap(payload);
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    if ((row as Record<string, unknown>).source === 'memory_seed') throw new UpstreamError('Live supplier data is unavailable right now.', 503, ENDPOINTS.supplierBySlug(id));
    return normalizeSupplier(row as Record<string, unknown>);
  }

  /**
   * Developer API key for ingredient calls.
   * The fallback devapi route accepts only the `x-api-key` header, and only when
   * SHA-256(key) is an active row in dev_keys. A price-feed key is not that credential.
   * `/x/mcp` supplier profiles do not check this header, so the same caller key can
   * succeed there and still be rejected here.
   */
  private devApiKey(cred: Credential): string | undefined {
    const caller = cred.apiKey;
    if (caller && caller !== this.cfg.priceApiKey) return caller;
    return this.cfg.apiKey;
  }

  private devHeaders(cred: Credential): Record<string, string> {
    const headers = this.endUserHeaders(cred);
    const key = this.devApiKey(cred);
    // Set the header here so a bearer on the same call cannot drop it. The fallback
    // ingredient routes do not read Authorization.
    if (key) headers['x-api-key'] = key;
    return headers;
  }

  /**
   * Developer API search is an unranked substring match. Fetch up to the upstream
   * max, optionally also the singular/plural variant, then rank and trim.
   */
  private async fetchIngredientSearchRows(q: string, cred: Credential): Promise<Record<string, unknown>[]> {
    const payload = await this.dev.request(ENDPOINTS.ingredientSearch, {
      query: { q, limit: INGREDIENT_SEARCH_UPSTREAM_LIMIT },
      apiKey: this.devApiKey(cred),
      headers: this.devHeaders(cred),
    });
    const rows = unwrap(payload);
    if (!Array.isArray(rows)) throw new UpstreamError('Ingredient search returned an unexpected shape.', 502, ENDPOINTS.ingredientSearch);
    return rows as Record<string, unknown>[];
  }

  async searchIngredients(q: string, limit: number, cred: Credential): Promise<Ingredient[]> {
    const variants = ingredientQueryVariants(q);
    const settled = await Promise.allSettled(variants.map((variant) => this.fetchIngredientSearchRows(variant, cred)));
    if (settled[0].status === 'rejected') throw settled[0].reason;
    const merged = new Map<string, Ingredient>();
    for (const result of settled) {
      if (result.status !== 'fulfilled') continue;
      for (const row of result.value) {
        const ingredient = normalizeIngredient(row);
        if (!merged.has(ingredient.id)) merged.set(ingredient.id, ingredient);
      }
    }
    return rankIngredientCandidates([...merged.values()], q).slice(0, limit);
  }

  async getIngredient(id: string, cred: Credential): Promise<Ingredient | null> {
    const headers = this.devHeaders(cred);
    const payload = await this.dev.request(ENDPOINTS.ingredientById(id), { apiKey: this.devApiKey(cred), headers });
    if (!payload) return null;
    const row = unwrap(payload) as Record<string, unknown>;
    const base = normalizeIngredient(row);
    // Optional enrichments. Plan-gated upstream; a failure here does not fail the profile.
    const [nut, all] = await Promise.allSettled([
      this.dev.request(ENDPOINTS.nutrientsById(id), { apiKey: this.devApiKey(cred), headers }),
      this.dev.request(ENDPOINTS.allergensById(id), { apiKey: this.devApiKey(cred), headers }),
    ]);
    if (nut.status === 'fulfilled' && nut.value) {
      const n = unwrap(nut.value) as Record<string, unknown>;
      const nutrients: Record<string, string | number | null> = {};
      for (const [k, v] of Object.entries(n ?? {})) if (!['id', 'name', '_id'].includes(k) && (typeof v === 'string' || typeof v === 'number' || v === null)) nutrients[k] = normalizeNutrientValue(v);
      base.nutrients = nutrients;
    }
    if (all.status === 'fulfilled' && all.value) {
      const a = unwrap(all.value) as Record<string, unknown>;
      base.allergens = strs(a?.allergens_flat);
      base.allergens_by_country = strs(a?.allergens_by_country);
    }
    const attrs: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(row)) if (!(k in base) && !['_id', 'energy', 'protein', 'fat', 'carbs', 'fiber', 'sodium', 'sugar'].includes(k)) attrs[k] = v;
    const safe = omitRawPrices(attrs);
    if (Object.keys(safe).length) base.attributes = safe;
    return base;
  }

  async getIngredientPrice(ingredient: string, days: number, _cred: Credential): Promise<Price | null> {
    const list = unwrap(await this.prices.request(ENDPOINTS.commodityList));
    if (!Array.isArray(list)) throw new UpstreamError('Price list returned an unexpected shape.', 502, ENDPOINTS.commodityList);
    const want = ingredient.trim().toLowerCase();
    const hit = (list as Record<string, unknown>[]).find((c) => {
      const sym = String(c.symbol ?? '').toLowerCase();
      const name = String(c.name ?? '').toLowerCase();
      return sym === want || name === want || (want.length > 2 && name.includes(want));
    });
    if (!hit) return null;
    const symbol = String(hit.symbol);
    const [quoteRaw, histRaw] = await Promise.all([
      this.prices.request(ENDPOINTS.commodity(symbol, 'quote')),
      this.prices.request(ENDPOINTS.commodity(symbol, 'history'), { query: { days } }),
    ]);
    const quote = (unwrap(quoteRaw) ?? {}) as Record<string, unknown>;
    const histObj = (histRaw ?? {}) as Record<string, unknown>;
    const series = Array.isArray(histObj.data) ? (histObj.data as Record<string, unknown>[]) : [];
    const history = indexHistory(series, num, str);
    const quoteIndex = readIndex(quote, num);
    const quoteRawLevel = readRawLevel(quote, num);
    const alreadyIndex = history.alreadyIndex || quoteIndex !== null;
    const rawBase = alreadyIndex ? null : (history.rawBase ?? quoteRawLevel);
    // A raw quote is never copied. It is scaled onto the history base, or omitted when the series is already an index.
    const currentIndex = quoteIndex !== null
      ? indexLevel(quoteIndex, null, true)
      : alreadyIndex
        ? null
        : indexLevel(quoteRawLevel, rawBase, false);
    return {
      series_id: `commodity:${symbol}`,
      ingredient,
      symbol,
      unit: 'index' as const,
      base: INDEX_BASE,
      current: { index: currentIndex, as_of: str(quote.date ?? quote.asOf), change_pct: num(quote.changePct ?? quote.change_pct) },
      history: history.points,
      source: str(histObj.source),
      methodology_url: str(histObj.methodologyUrl),
    };
  }

  /**
   * Journey Labs verification summary from the Journey app API (GET /api/v1/lab-results/verify).
   * The summary counts only results Journey staff marked verified. PDF links are for paid tiers only,
   * through a service-key endpoint that returns a 15-minute signed URL.
   */
  async verifyLabResult(subject: string, resultId: string | undefined, cred: Credential, opts: LabLookupOptions = {}): Promise<LabResult> {
    if (!this.cfg.labsVerifyPath) throw new NotConnectedError('Journey Labs verification lookup');
    const subjectType = opts.subjectType ?? 'ingredient';
    const payload = await this.labs.request(this.cfg.labsVerifyPath, { query: { subjectType, subjectId: subject }, headers: this.endUserHeaders(cred) });
    // Unwrap only the { data } envelope: the generic unwrap would descend into `results`.
    const body = (payload ?? {}) as Record<string, unknown>;
    const r = ((body.data && typeof body.data === 'object' ? body.data : body) ?? {}) as Record<string, unknown>;
    const results = (Array.isArray(r.results) ? r.results : []) as Record<string, unknown>[];
    const hit = resultId ? results.find((x) => String(x.id) === resultId) : results[0];
    const subj = (r.subject ?? {}) as Record<string, unknown>;
    const status = (['verified', 'revoked', 'none'] as const).find((x) => x === r.status) ?? 'none';
    const out: LabResult = {
      verified: Boolean(hit) && r.verified === true,
      result_id: hit ? str(hit.id) : null,
      subject: str(subj.name) ?? subject,
      subject_type: subjectType,
      status: hit ? 'verified' : status === 'verified' ? 'none' : status,
      tested_at: hit ? str(hit.testedOn) : null,
      lab: hit ? str(hit.lab) : null,
      accreditation: hit ? str(hit.accreditation) : null,
      summary: hit ? [str(hit.test), num(hit.analytes) ? `${num(hit.analytes)} analytes` : null].filter(Boolean).join(', ') || null : null,
      verification_url: null,
      pdf_available: Boolean(hit?.hasPdf),
    };
    if (hit?.hasPdf && opts.includePdf && this.cfg.labsServiceKey) {
      try {
        const link = unwrap(await this.labs.request(`/api/v1/lab-results/${encodeURIComponent(String(hit.id))}/pdf`, {
          headers: this.endUserHeaders(cred, { 'x-journey-service-key': this.cfg.labsServiceKey }),
        })) as Record<string, unknown> | null;
        out.pdf_url = str(link?.url);
      } catch {
        out.pdf_url = null;
      }
    }
    return out;
  }

  async listPriceSeries(_cred: Credential): Promise<PriceSeriesSummary[]> {
    const list = unwrap(await this.prices.request(ENDPOINTS.commodityList));
    if (!Array.isArray(list)) throw new UpstreamError('Price list returned an unexpected shape.', 502, ENDPOINTS.commodityList);
    // Names and units only: the list never includes prices, so it does not count toward any cap.
    return (list as Record<string, unknown>[])
      .map((c) => omitRawPrices({ symbol: String(c.symbol ?? ''), name: str(c.name) ?? String(c.symbol ?? ''), category: str(c.category), unit: str(c.unit), currency: str(c.currency) }))
      .filter((c) => c.symbol);
  }

  /**
   * Forecast ranges on the same base-100 index as getIngredientPrice's history window.
   * The upstream forecast query stays capped at 90 days. Raw levels are not returned.
   */
  async getPriceForecast(symbol: string, days: number, _cred: Credential): Promise<PriceForecast | null> {
    const histRaw = await this.prices.request(ENDPOINTS.commodity(symbol, 'history'), { query: { days } });
    const histObj = (histRaw ?? {}) as Record<string, unknown>;
    const series = Array.isArray(histObj.data) ? (histObj.data as Record<string, unknown>[]) : [];
    const history = indexHistory(series, num, str);
    const raw = (await this.prices.request(ENDPOINTS.commodity(symbol, 'forecast'), { query: { days: Math.min(days, 90) } })) as Record<string, unknown> | null;
    if (!raw) return null;
    const payloadIndex = raw.base === INDEX_BASE || raw.unit === 'index' || raw.kind === 'index';
    const pts = Array.isArray(raw.data) ? (raw.data as Record<string, unknown>[]) : [];
    return omitRawPrices({
      published: raw.published === true,
      base: INDEX_BASE,
      unit: 'index' as const,
      horizon_unit: str(raw.horizonUnit),
      model: str(raw.model),
      beats_naive_by_pct: num(raw.beatsNaiveByPct),
      points: indexForecast(pts, num, str, history.rawBase, payloadIndex || history.alreadyIndex),
    });
  }

  available(feature: 'ingredients' | 'labs' | 'products' | 'prices' | 'suppliers' | 'writes', cred: Credential): boolean {
    switch (feature) {
      case 'ingredients':
        return Boolean(this.cfg.apiBaseUrl && this.devApiKey(cred));
      case 'labs':
        return Boolean(this.cfg.labsVerifyPath && this.cfg.labsApiBaseUrl);
      case 'products':
        return Boolean(this.cfg.appApiBaseUrl && cred.appToken);
      case 'prices':
        return Boolean(this.cfg.priceApiBaseUrl && this.cfg.priceApiKey);
      case 'suppliers':
        return Boolean(this.cfg.supplierApiBaseUrl);
      case 'writes':
        return Boolean(this.cfg.agentApiBaseUrl && cred.apiKey && cred.endUser?.companyId);
    }
  }

  /** Company write calls use the caller's key only. The service key is not sent, and the body cannot ask to send mail. */
  private async postAgent(path: string, cred: Credential, body: Record<string, unknown>, idempotencyKey?: string): Promise<Record<string, unknown> | null> {
    if (!this.cfg.agentApiBaseUrl || !cred.apiKey || !cred.endUser?.companyId) {
      throw new NotConnectedError(
        'Journey write tools',
        'Journey write tools need JOURNEY_AGENT_API_BASE_URL and a company-scoped key. No change was made.',
      );
    }
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'journey-mcp/0.2',
      'x-api-key': cred.apiKey,
    };
    if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    let res: Response;
    try {
      res = await this.fetchImpl(`${this.cfg.agentApiBaseUrl.replace(/\/+$/, '')}${path}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(this.cfg.requestTimeoutMs),
      });
    } catch {
      throw new UpstreamError('Journey data service is unreachable right now. No change was made.', 503, path);
    }
    const text = await res.text();
    let payload: Record<string, unknown> | null = null;
    try {
      payload = text ? (JSON.parse(text) as Record<string, unknown>) : null;
    } catch {
      throw new UpstreamError(`Journey data service returned a non-JSON response (${res.status}). No change was made.`, 502, path);
    }
    if (res.status === 404) return null;
    if (!res.ok) {
      const code = typeof payload?.error === 'string' ? payload.error : 'upstream_error';
      const message = typeof payload?.message === 'string' ? payload.message : `Journey write was refused (${res.status}). No change was made.`;
      throw new JourneyError(message, code, res.status);
    }
    return payload ?? {};
  }

  async requestQuotes(input: { ingredient: string; quantity?: string; notes?: string; supplier_id?: string; idempotency_key?: string }, cred: Credential) {
    return this.postAgent(
      '/api/v1/agent/quotes',
      cred,
      { ingredient: input.ingredient, quantity: input.quantity, notes: input.notes, supplierId: input.supplier_id },
      input.idempotency_key,
    );
  }

  async createWatch(input: { ingredient_id: string; signals?: string[]; idempotency_key?: string }, cred: Credential) {
    return this.postAgent('/api/v1/agent/watches', cred, { ingredientId: input.ingredient_id, signals: input.signals }, input.idempotency_key);
  }

  async draftSpec(input: { ingredient_id: string; notes?: string; idempotency_key?: string }, cred: Credential) {
    return this.postAgent('/api/v1/agent/specs', cred, { ingredientId: input.ingredient_id, notes: input.notes }, input.idempotency_key);
  }

  async addToProduct(input: { product_id: string; ingredient_id: string; weight?: number; unit?: string; percentage?: number; idempotency_key?: string }, cred: Credential) {
    return this.postAgent(
      `/api/v1/agent/products/${encodeURIComponent(input.product_id)}/ingredients`,
      cred,
      { ingredientId: input.ingredient_id, weight: input.weight, unit: input.unit, percentage: input.percentage },
      input.idempotency_key,
    );
  }

  private requireSession(cred: Credential): string {
    if (!cred.appToken) {
      throw new NotConnectedError('Product data needs a signed-in Journey app account (connect through the remote server with OAuth). Product lookup');
    }
    return cred.appToken;
  }

  async searchProducts(q: ProductQuery, cred: Credential): Promise<{ products: ProductSummary[]; total: number | null }> {
    const bearer = this.requireSession(cred);
    const payload = (await this.app.request(ENDPOINTS.productList, { query: { search: q.query, page: q.page, limit: q.limit, status: q.status }, bearer, headers: this.endUserHeaders(cred) })) as Record<string, unknown> | null;
    const inner = payload && typeof payload === 'object' && payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data) ? (payload.data as Record<string, unknown>) : payload;
    const rows = unwrap(inner);
    if (!Array.isArray(rows)) throw new UpstreamError('Product list returned an unexpected shape.', 502, ENDPOINTS.productList);
    const own = rows.filter((r) => r && typeof r === 'object' && visibleToCaller(r as Record<string, unknown>, cred));
    return { products: own.slice(0, q.limit).map((r) => normalizeProduct(r as Record<string, unknown>, ENDPOINTS.productList)), total: num(inner?.total) };
  }

  async getProduct(id: string, cred: Credential): Promise<Product | null> {
    const bearer = this.requireSession(cred);
    const endpoint = ENDPOINTS.productDetail(id);
    const payload = await this.app.request(endpoint, { bearer, headers: this.endUserHeaders(cred) });
    if (!payload) return null;
    const row = unwrap(payload);
    if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
    const r = row as Record<string, unknown>;
    if (!visibleToCaller(r, cred)) return null;
    const base = normalizeProduct({ _id: id, ...r }, endpoint);
    const ingredients = Array.isArray(r.ingredients)
      ? (r.ingredients as unknown[]).map((x) => (x && typeof x === 'object' ? (x as Record<string, unknown>) : { name: String(x) }))
      : undefined;
    const nutrition = r.nutrition && typeof r.nutrition === 'object' ? (r.nutrition as Record<string, unknown>) : null;
    return omitRawPrices({
      ...base,
      ingredients,
      nutrition,
      nutrition_score: r.Nutrition,
      serving_size: r['Serving Size'],
      serving_size_unit: str(r.unitServingSize),
    });
  }
}
