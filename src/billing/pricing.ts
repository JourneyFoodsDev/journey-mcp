import { readFileSync } from 'node:fs';
import { JourneyError } from '../errors.js';

export type PriceTier = 'free' | 'ingredient' | 'nutrition' | 'supplier' | 'commodity' | 'formulation';
export type BillingMode = 'explore' | 'payg' | 'subscription';

export interface PriceTierDef {
  cents: number;
  label: string;
  callsPerFiveDollars: number | null;
}

export interface PlanDef {
  mode: BillingMode;
  monthlyPriceCents: number | null;
  includedCallsPerMonth: number | null;
  label: string;
}

export interface PricingConfig {
  currency: string;
  unit: 'cents';
  minimumPrepaidCents: number;
  exploreIncludedCallsPerMonth: number;
  tiers: Record<PriceTier, PriceTierDef>;
  tools: Record<string, PriceTier>;
  actions: Record<string, PriceTier>;
  plans: Record<string, PlanDef>;
}

const PRICE_TIERS: PriceTier[] = ['free', 'ingredient', 'nutrition', 'supplier', 'commodity', 'formulation'];

/** Built-in weighted prices. Override with JOURNEY_PRICING_FILE so cents can change without a rewrite. */
export const DEFAULT_PRICING: PricingConfig = {
  currency: 'USD',
  unit: 'cents',
  minimumPrepaidCents: 500,
  exploreIncludedCallsPerMonth: 50,
  tiers: {
    free: { cents: 0, label: 'Discovery and metadata', callsPerFiveDollars: null },
    ingredient: { cents: 1, label: 'Ingredient lookup', callsPerFiveDollars: 500 },
    nutrition: { cents: 2, label: 'Nutrition and sustainability', callsPerFiveDollars: 250 },
    supplier: { cents: 5, label: 'Supplier intelligence', callsPerFiveDollars: 100 },
    commodity: { cents: 10, label: 'Commodity pricing and forecasts', callsPerFiveDollars: 50 },
    formulation: { cents: 25, label: 'Advanced formulation analysis', callsPerFiveDollars: 20 },
  },
  tools: {
    list_actions: 'free',
    list_price_series: 'free',
    search_ingredients: 'ingredient',
    get_ingredient: 'ingredient',
    verify_lab_result: 'nutrition',
    search_suppliers: 'supplier',
    get_supplier: 'supplier',
    compare_suppliers: 'supplier',
    request_quotes: 'supplier',
    get_ingredient_price: 'commodity',
    create_watch: 'commodity',
    search_products: 'formulation',
    get_product: 'formulation',
    add_to_product: 'formulation',
    draft_spec: 'formulation',
    execute_action: 'ingredient',
  },
  actions: {
    'ingredient.search': 'ingredient',
    'ingredient.detail': 'ingredient',
    'ingredient.list': 'ingredient',
    'supplier.list': 'supplier',
    'supplier.ingredients': 'supplier',
    'formulation.list': 'formulation',
    'formulation.detail': 'formulation',
    'nutrition.forProduct': 'nutrition',
    'sustainability.forProduct': 'nutrition',
    'guava.recentScans': 'nutrition',
    'guava.stats': 'nutrition',
    'guava.topIngredients': 'nutrition',
  },
  plans: {
    explore: { mode: 'explore', monthlyPriceCents: 0, includedCallsPerMonth: 50, label: 'Explore' },
    developer: { mode: 'subscription', monthlyPriceCents: 500, includedCallsPerMonth: 50, label: 'Developer' },
    supplier: { mode: 'subscription', monthlyPriceCents: 6900, includedCallsPerMonth: 500, label: 'Supplier' },
    fresh: { mode: 'subscription', monthlyPriceCents: 22900, includedCallsPerMonth: 2500, label: 'Fresh' },
    growth: { mode: 'subscription', monthlyPriceCents: 57500, includedCallsPerMonth: 10000, label: 'Growth' },
    group: { mode: 'subscription', monthlyPriceCents: 99900, includedCallsPerMonth: 25000, label: 'Group' },
    enterprise: { mode: 'subscription', monthlyPriceCents: null, includedCallsPerMonth: null, label: 'Enterprise' },
    payg: { mode: 'payg', monthlyPriceCents: 0, includedCallsPerMonth: 0, label: 'Prepaid pay per call' },
  },
};

export function validatePricing(p: PricingConfig): PricingConfig {
  if (p.unit !== 'cents') throw new JourneyError('Pricing unit must be cents.', 'pricing_invalid');
  if (!(p.minimumPrepaidCents >= 500)) throw new JourneyError('Pricing minimumPrepaidCents must be at least 500.', 'pricing_invalid');
  if (!(p.exploreIncludedCallsPerMonth >= 0)) throw new JourneyError('Pricing exploreIncludedCallsPerMonth is invalid.', 'pricing_invalid');
  for (const tier of PRICE_TIERS) {
    const def = p.tiers[tier];
    if (!def || !(def.cents >= 0) || !Number.isInteger(def.cents)) {
      throw new JourneyError(`Pricing tier "${tier}" needs a non-negative integer cent price.`, 'pricing_invalid');
    }
  }
  for (const [tool, tier] of Object.entries(p.tools)) {
    if (!PRICE_TIERS.includes(tier)) throw new JourneyError(`Pricing tool "${tool}" maps to unknown tier "${tier}".`, 'pricing_invalid');
  }
  for (const [action, tier] of Object.entries(p.actions)) {
    if (!PRICE_TIERS.includes(tier)) throw new JourneyError(`Pricing action "${action}" maps to unknown tier "${tier}".`, 'pricing_invalid');
  }
  if (!p.plans.explore || !p.plans.payg || !p.plans.enterprise) {
    throw new JourneyError('Pricing plans must include explore, payg, and enterprise.', 'pricing_invalid');
  }
  return p;
}

export function loadPricing(file?: string): PricingConfig {
  if (!file) return validatePricing(structuredClone(DEFAULT_PRICING));
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<PricingConfig>;
  return validatePricing({
    ...DEFAULT_PRICING,
    ...parsed,
    tiers: { ...DEFAULT_PRICING.tiers, ...(parsed.tiers ?? {}) },
    tools: { ...DEFAULT_PRICING.tools, ...(parsed.tools ?? {}) },
    actions: { ...DEFAULT_PRICING.actions, ...(parsed.actions ?? {}) },
    plans: { ...DEFAULT_PRICING.plans, ...(parsed.plans ?? {}) },
  });
}

export function priceTierForCall(pricing: PricingConfig, tool: string, args?: Record<string, unknown>): PriceTier {
  if (tool === 'execute_action') {
    const actionId = typeof args?.action_id === 'string' ? args.action_id.trim() : '';
    if (actionId && pricing.actions[actionId]) return pricing.actions[actionId];
    return pricing.tools.execute_action ?? 'ingredient';
  }
  return pricing.tools[tool] ?? 'formulation';
}

export function toolCostCents(pricing: PricingConfig, tool: string, args?: Record<string, unknown>): number {
  return pricing.tiers[priceTierForCall(pricing, tool, args)].cents;
}

export function pricingManifest(pricing: PricingConfig) {
  return {
    name: 'Journey',
    currency: pricing.currency,
    unit: pricing.unit,
    minimumPrepaidCents: pricing.minimumPrepaidCents,
    minimumPrepaidUsd: (pricing.minimumPrepaidCents / 100).toFixed(2),
    exploreIncludedCallsPerMonth: pricing.exploreIncludedCallsPerMonth,
    chargeOn: 'successful_tool_call',
    failedCalls: 'zero_charge',
    tiers: pricing.tiers,
    tools: Object.fromEntries(
      Object.entries(pricing.tools).map(([tool, tier]) => [tool, { tier, cents: pricing.tiers[tier].cents, usd: (pricing.tiers[tier].cents / 100).toFixed(2) }]),
    ),
    actions: Object.fromEntries(
      Object.entries(pricing.actions).map(([action, tier]) => [action, { tier, cents: pricing.tiers[tier].cents, usd: (pricing.tiers[tier].cents / 100).toFixed(2) }]),
    ),
    plans: pricing.plans,
    notes: [
      'Journey meters every authenticated tool call on the Journey backend.',
      'Failed calls, validation errors, and upstream errors are not charged.',
      'Prepaid pay per call needs a minimum prepaid balance of $5.00.',
      'Enterprise plans use custom monthly limits for high-volume Journey MCP access. Operational data licensing is available for Enterprise.',
    ],
  };
}
