import { randomUUID } from 'node:crypto';
import type { Account } from '../auth/account.js';
import { JourneyError } from '../errors.js';
import { exhaustedMessage, monthKey, resolvePlan, type ResolvedPlan } from './plans.js';
import { toolCostCents, type PricingConfig } from './pricing.js';
import type { BillingSnapshot, BillingStore } from './store.js';

export class EntitlementError extends JourneyError {
  constructor(message: string, public readonly snapshot?: BillingSnapshot) {
    super(message, 'entitlement_exhausted', 402);
    this.name = 'EntitlementError';
  }
}

export interface BillingHold {
  holdId: string;
  tool: string;
  costCents: number;
  kind: 'call' | 'cents' | 'free';
}

/** Reserve before a tool runs, settle only after success, release on any failure. */
export class BillingMeter {
  constructor(
    readonly pricing: PricingConfig,
    private readonly store: BillingStore,
    private readonly now: () => number = Date.now,
  ) {}

  costCents(tool: string, args?: Record<string, unknown>): number {
    return toolCostCents(this.pricing, tool, args);
  }

  planFor(account: Account): ResolvedPlan {
    return resolvePlan(this.pricing, account);
  }

  async snapshot(account: Account): Promise<BillingSnapshot> {
    const plan = this.planFor(account);
    return this.store.snapshot(account.id, monthKey(this.now()), plan.includedCallsPerMonth, plan.mode, plan.plan);
  }

  async reserve(account: Account, tool: string, args?: Record<string, unknown>): Promise<BillingHold> {
    const costCents = this.costCents(tool, args);
    if (costCents <= 0) return { holdId: '', tool, costCents: 0, kind: 'free' };
    const plan = this.planFor(account);
    const holdId = randomUUID();
    const result = await this.store.reserve(account.id, {
      holdId,
      tool,
      costCents,
      mode: plan.mode,
      plan: plan.plan,
      includedCallsPerMonth: plan.includedCallsPerMonth,
      monthKey: monthKey(this.now()),
      now: this.now(),
    });
    if (!result.allowed || !result.holdId || !result.kind || result.kind === 'free') {
      throw new EntitlementError(exhaustedMessage(plan), result.snapshot);
    }
    return { holdId: result.holdId, tool, costCents, kind: result.kind };
  }

  async settle(account: Account, hold: BillingHold): Promise<BillingSnapshot | undefined> {
    if (!hold.holdId || hold.kind === 'free') return undefined;
    const plan = this.planFor(account);
    return this.store.settle(account.id, hold.holdId, monthKey(this.now()), plan.includedCallsPerMonth, plan.mode, plan.plan);
  }

  async release(account: Account, hold: BillingHold | undefined): Promise<void> {
    if (!hold?.holdId || hold.kind === 'free') return;
    const plan = this.planFor(account);
    await this.store.release(account.id, hold.holdId, monthKey(this.now()), plan.includedCallsPerMonth, plan.mode, plan.plan);
  }

  async credit(accountId: string, creditId: string, cents: number): Promise<{ credited: boolean; duplicate: boolean; snapshot: BillingSnapshot }> {
    if (!accountId.trim()) throw new JourneyError('A Journey account id is required to credit prepaid balance.', 'invalid_account', 400);
    if (!creditId.trim()) throw new JourneyError('An idempotency key is required to credit prepaid balance.', 'invalid_credit', 400);
    if (!Number.isInteger(cents) || cents < this.pricing.minimumPrepaidCents) {
      throw new JourneyError(`Prepaid top-up must be at least $${(this.pricing.minimumPrepaidCents / 100).toFixed(2)}.`, 'minimum_prepaid', 400);
    }
    return this.store.credit(accountId.trim(), { creditId: creditId.trim(), cents, now: this.now() });
  }

  async setAutoReplenish(account: Account, enabled: boolean, thresholdCents: number, amountCents: number): Promise<BillingSnapshot> {
    if (enabled) {
      if (!Number.isInteger(amountCents) || amountCents < this.pricing.minimumPrepaidCents) {
        throw new JourneyError(`Automatic replenishment top-up must be at least $${(this.pricing.minimumPrepaidCents / 100).toFixed(2)}.`, 'minimum_prepaid', 400);
      }
      if (!Number.isInteger(thresholdCents) || thresholdCents < 0) {
        throw new JourneyError('Automatic replenishment threshold must be a non-negative cent amount.', 'invalid_threshold', 400);
      }
    }
    const plan = this.planFor(account);
    return this.store.setAutoReplenish(
      account.id,
      { enabled, thresholdCents: enabled ? thresholdCents : 0, amountCents: enabled ? amountCents : 0 },
      monthKey(this.now()),
      plan.includedCallsPerMonth,
      plan.mode,
      plan.plan,
    );
  }
}
