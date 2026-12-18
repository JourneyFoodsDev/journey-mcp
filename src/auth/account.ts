import { createHash } from 'node:crypto';
import type { Entity } from '../policy/policy.js';

/**
 * Every call is tied to a Journey company or account, never to an API key.
 * The tier comes from the account, never from the client.
 * companyId owns the backend allowance. Enterprise is uncapped only when tier is enterprise and status is active or trialing.
 */
export interface Account {
  id: string;
  tier?: string | null;
  /** Subscription status from Journey (active, trialing, ...). */
  status?: string | null;
  role?: string | null;
  /** Journey user. Sent as x-journey-end-user userId under OAuth. */
  userId?: string;
  /** Company or price-feed account that owns the allowance. Sent as companyId. */
  companyId?: string;
  authMethod: 'oauth' | 'api_key' | 'local' | 'agent';
  scopes: string[];
  /** Set for a per-agent token. Caps stay on the company. Usage events name this agent. */
  agent?: { iss: string; sub: string };
  /** Credential to forward upstream when the caller authenticated with their own Journey API key. Never logged. */
  upstreamApiKey?: string;
  /** Journey app session token for the signed-in user (remote OAuth server only). Never logged. */
  appToken?: string;
  contractLimits?: Partial<Record<Entity, number>> & { requestsPerMinute?: number; lifetimeTotal?: number };
  /** Absolute data-call ceiling from Journey. The ledger counts toward this, it is not a remaining balance. */
  callLimit?: number;
  /** Calls Journey already reported. The ledger rises to this once, then keeps its own count. */
  callsReported?: number;
  /** Epoch ms the free trial started, when Journey sent one. */
  trialStartedAt?: number;
  /** Free-trial length. The ledger anchors the start on first use when trialStartedAt is absent. */
  trialWindowMs?: number;
  /** Epoch ms after which this key must be rejected. */
  accessUntil?: number;
}

/** Free-trial keys: 100 data calls or 14 days, whichever Journey's payload does not already tighten. */
export const FREE_TRIAL_CALL_LIMIT = 100;
export const FREE_TRIAL_WINDOW_MS = 14 * 24 * 60 * 60 * 1000;

const INACTIVE = new Set(['inactive', 'revoked', 'suspended', 'cancelled', 'canceled', 'expired', 'disabled', 'past_due', 'unpaid']);
const PAID_TIER = /enterprise|startup|growth|supplier|group|fresh|pro|starter/;

export function isInactiveStatus(status?: string | null): boolean {
  return INACTIVE.has((status ?? '').toLowerCase().trim());
}

/** Explore / missing tier while the subscription is still a trial. Paid plans are not capped at 100 calls. */
export function isFreeTrial(status?: string | null, tier?: string | null): boolean {
  if (isInactiveStatus(status)) return false;
  const s = (status ?? '').toLowerCase().trim();
  if (s !== 'trialing' && s !== 'trial') return false;
  const t = (tier ?? '').toLowerCase().trim();
  if (t && PAID_TIER.test(t)) return false;
  return true;
}

/** Fill the free-trial call cap and 14-day window when the account did not already set them. */
export function applyFreeTrialLimits(account: Account): Account {
  if (!isFreeTrial(account.status, account.tier)) return account;
  return {
    ...account,
    callLimit: account.callLimit ?? FREE_TRIAL_CALL_LIMIT,
    trialWindowMs: account.trialWindowMs ?? FREE_TRIAL_WINDOW_MS,
  };
}

export const fingerprint = (secret: string) => createHash('sha256').update(secret).digest('hex').slice(0, 16);
