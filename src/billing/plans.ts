import type { Account } from '../auth/account.js';
import type { BillingMode, PlanDef, PricingConfig } from './pricing.js';

export interface ResolvedPlan {
  plan: string;
  mode: BillingMode;
  includedCallsPerMonth: number;
  monthlyPriceCents: number | null;
  label: string;
}

const PLAN_ALIASES: Record<string, string> = {
  none: 'explore',
  trial: 'explore',
  basic: 'explore',
  free: 'explore',
  explore: 'explore',
  free_trial: 'explore',
  'app:explore': 'explore',
  'app:free_trial': 'explore',
  payg: 'payg',
  prepaid: 'payg',
  pay_as_you_go: 'payg',
  'pay-per-call': 'payg',
  developer: 'developer',
  'app:developer': 'developer',
  supplier: 'supplier',
  'app:supplier': 'supplier',
  startup: 'supplier',
  starter: 'supplier',
  pro: 'supplier',
  fresh: 'fresh',
  'app:fresh': 'fresh',
  growth: 'growth',
  'app:growth': 'growth',
  group: 'group',
  'app:group': 'group',
  enterprise: 'enterprise',
  custom: 'enterprise',
  'app:enterprise': 'enterprise',
};

function canon(value?: string | null): string {
  return (value ?? '').toLowerCase().trim();
}

export function resolvePlanName(account: Pick<Account, 'tier' | 'billingPlan' | 'billingMode'>): string {
  const explicit = canon(account.billingPlan);
  if (explicit && PLAN_ALIASES[explicit]) return PLAN_ALIASES[explicit];
  if (explicit) return explicit;
  const mode = canon(account.billingMode);
  if (mode === 'payg' || mode === 'prepaid') return 'payg';
  const tier = canon(account.tier);
  if (tier && PLAN_ALIASES[tier]) return PLAN_ALIASES[tier];
  if (tier.startsWith('app:') && PLAN_ALIASES[tier]) return PLAN_ALIASES[tier];
  return 'explore';
}

export function resolvePlan(pricing: PricingConfig, account: Account): ResolvedPlan {
  const plan = resolvePlanName(account);
  const def: PlanDef = pricing.plans[plan] ?? pricing.plans.explore;
  const included =
    account.includedCalls != null && Number.isFinite(account.includedCalls)
      ? Math.max(0, Math.floor(account.includedCalls))
      : def.includedCallsPerMonth == null
        ? Number.POSITIVE_INFINITY
        : def.includedCallsPerMonth;
  const mode = account.billingMode === 'payg' || account.billingMode === 'explore' || account.billingMode === 'subscription'
    ? account.billingMode
    : def.mode;
  return {
    plan: pricing.plans[plan] ? plan : 'explore',
    mode,
    includedCallsPerMonth: included,
    monthlyPriceCents: def.monthlyPriceCents,
    label: def.label,
  };
}

export function monthKey(now = Date.now()): string {
  const d = new Date(now);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export const TOP_UP_HINT =
  'Add a prepaid balance of at least $5.00, or upgrade the Journey plan. Details are on https://www.journeyfoods.io/mcp and https://dev.journeyfoods.io.';

export function exhaustedMessage(plan: ResolvedPlan): string {
  if (plan.mode === 'payg') {
    return `This Journey account does not have enough prepaid balance for this call. ${TOP_UP_HINT} No data was returned.`;
  }
  if (plan.plan === 'enterprise') {
    return `This Journey Enterprise account has reached its custom monthly call limit. Contact Journey Foods for high-volume Journey MCP access. Operational data licensing is available for Enterprise. No data was returned.`;
  }
  if (plan.mode === 'explore') {
    return `This Journey Explore account has used its 50 included calls for this month. ${TOP_UP_HINT} No data was returned.`;
  }
  return `This Journey ${plan.label} account has used its included calls for this month. ${TOP_UP_HINT} No data was returned.`;
}
