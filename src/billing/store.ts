import type { BillingMode } from './pricing.js';

export interface BillingSnapshot {
  accountId: string;
  mode: BillingMode;
  plan: string;
  balanceCents: number;
  reservedCents: number;
  monthKey: string;
  monthCalls: number;
  reservedCalls: number;
  includedCallsPerMonth: number;
  autoReplenish: boolean;
  replenishThresholdCents: number;
  replenishAmountCents: number;
  replenishNeeded: boolean;
}

export interface ReserveRequest {
  holdId: string;
  tool: string;
  costCents: number;
  mode: BillingMode;
  plan: string;
  includedCallsPerMonth: number;
  monthKey: string;
  now: number;
}

export interface ReserveResult {
  allowed: boolean;
  holdId?: string;
  kind?: 'call' | 'cents' | 'free';
  snapshot: BillingSnapshot;
}

export interface CreditRequest {
  creditId: string;
  cents: number;
  now: number;
}

export interface CreditResult {
  credited: boolean;
  duplicate: boolean;
  snapshot: BillingSnapshot;
}

export interface AutoReplenishSettings {
  enabled: boolean;
  thresholdCents: number;
  amountCents: number;
}

/**
 * Per-account prepaid balance and monthly call allowance.
 * Hosted metering lives on AccountLedger so two isolates cannot spend the same cent.
 */
export interface BillingStore {
  snapshot(accountId: string, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string): Promise<BillingSnapshot>;
  reserve(accountId: string, req: ReserveRequest): Promise<ReserveResult>;
  settle(accountId: string, holdId: string, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string): Promise<BillingSnapshot>;
  release(accountId: string, holdId: string, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string): Promise<BillingSnapshot>;
  credit(accountId: string, req: CreditRequest): Promise<CreditResult>;
  setAutoReplenish(accountId: string, settings: AutoReplenishSettings, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string): Promise<BillingSnapshot>;
}

export const BILLING_HOLD_TTL_MS = 120_000;

interface Hold {
  holdId: string;
  kind: 'call' | 'cents';
  amount: number;
  createdAt: number;
  monthKey: string;
}

interface AccountBilling {
  mode: BillingMode;
  plan: string;
  balanceCents: number;
  reservedCents: number;
  monthKey: string;
  monthCalls: number;
  reservedCalls: number;
  autoReplenish: boolean;
  replenishThresholdCents: number;
  replenishAmountCents: number;
  replenishNeeded: boolean;
  credits: Set<string>;
  holds: Map<string, Hold>;
}

function empty(monthKey: string, mode: BillingMode, plan: string): AccountBilling {
  return {
    mode,
    plan,
    balanceCents: 0,
    reservedCents: 0,
    monthKey,
    monthCalls: 0,
    reservedCalls: 0,
    autoReplenish: false,
    replenishThresholdCents: 0,
    replenishAmountCents: 0,
    replenishNeeded: false,
    credits: new Set(),
    holds: new Map(),
  };
}

function expireHolds(row: AccountBilling, now: number) {
  for (const [id, hold] of [...row.holds.entries()]) {
    if (now - hold.createdAt < BILLING_HOLD_TTL_MS) continue;
    row.holds.delete(id);
    if (hold.kind === 'call' && hold.monthKey === row.monthKey) row.reservedCalls = Math.max(0, row.reservedCalls - 1);
    if (hold.kind === 'cents') row.reservedCents = Math.max(0, row.reservedCents - hold.amount);
  }
}

function rotate(row: AccountBilling, monthKey: string, mode: BillingMode, plan: string, now = Date.now()) {
  expireHolds(row, now);
  row.mode = mode;
  row.plan = plan;
  if (row.monthKey !== monthKey) {
    row.monthKey = monthKey;
    row.monthCalls = 0;
    row.reservedCalls = [...row.holds.values()].filter((hold) => hold.kind === 'call').length;
  }
}

function view(accountId: string, row: AccountBilling, included: number): BillingSnapshot {
  return {
    accountId,
    mode: row.mode,
    plan: row.plan,
    balanceCents: row.balanceCents,
    reservedCents: row.reservedCents,
    monthKey: row.monthKey,
    monthCalls: row.monthCalls,
    reservedCalls: row.reservedCalls,
    includedCallsPerMonth: included,
    autoReplenish: row.autoReplenish,
    replenishThresholdCents: row.replenishThresholdCents,
    replenishAmountCents: row.replenishAmountCents,
    replenishNeeded: row.replenishNeeded,
  };
}

function availableCents(row: AccountBilling): number {
  return row.balanceCents - row.reservedCents;
}

function remainingCalls(row: AccountBilling, included: number): number {
  if (!Number.isFinite(included)) return Number.POSITIVE_INFINITY;
  return included - row.monthCalls - row.reservedCalls;
}

/** In-memory billing store for tests and local HTTP. Isolation is by account id. */
export class MemoryBillingStore implements BillingStore {
  private readonly accounts = new Map<string, AccountBilling>();
  constructor(private readonly now: () => number = Date.now) {}

  private row(accountId: string, monthKey: string, mode: BillingMode, plan: string): AccountBilling {
    let row = this.accounts.get(accountId);
    if (!row) {
      row = empty(monthKey, mode, plan);
      this.accounts.set(accountId, row);
    }
    rotate(row, monthKey, mode, plan, this.now());
    return row;
  }

  async snapshot(accountId: string, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string) {
    return view(accountId, this.row(accountId, monthKey, mode, plan), includedCallsPerMonth);
  }

  async reserve(accountId: string, req: ReserveRequest): Promise<ReserveResult> {
    const row = this.row(accountId, req.monthKey, req.mode, req.plan);
    if (row.holds.has(req.holdId)) {
      return { allowed: true, holdId: req.holdId, kind: row.holds.get(req.holdId)!.kind, snapshot: view(accountId, row, req.includedCallsPerMonth) };
    }
    if (req.costCents <= 0) {
      return { allowed: true, kind: 'free', snapshot: view(accountId, row, req.includedCallsPerMonth) };
    }
    const callsLeft = remainingCalls(row, req.includedCallsPerMonth);
    if ((req.mode === 'explore' || req.mode === 'subscription') && callsLeft > 0) {
      row.reservedCalls += 1;
      row.holds.set(req.holdId, { holdId: req.holdId, kind: 'call', amount: 1, createdAt: req.now, monthKey: req.monthKey });
      return { allowed: true, holdId: req.holdId, kind: 'call', snapshot: view(accountId, row, req.includedCallsPerMonth) };
    }
    if (availableCents(row) >= req.costCents && (req.mode === 'payg' || req.mode === 'explore' || req.mode === 'subscription')) {
      row.reservedCents += req.costCents;
      row.holds.set(req.holdId, { holdId: req.holdId, kind: 'cents', amount: req.costCents, createdAt: req.now, monthKey: req.monthKey });
      return { allowed: true, holdId: req.holdId, kind: 'cents', snapshot: view(accountId, row, req.includedCallsPerMonth) };
    }
    return { allowed: false, snapshot: view(accountId, row, req.includedCallsPerMonth) };
  }

  async settle(accountId: string, holdId: string, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string) {
    const row = this.row(accountId, monthKey, mode, plan);
    const hold = row.holds.get(holdId);
    if (hold) {
      row.holds.delete(holdId);
      if (hold.kind === 'call') {
        if (hold.monthKey === row.monthKey) {
          row.reservedCalls = Math.max(0, row.reservedCalls - 1);
          row.monthCalls += 1;
        }
      } else {
        row.reservedCents = Math.max(0, row.reservedCents - hold.amount);
        row.balanceCents = Math.max(0, row.balanceCents - hold.amount);
      }
      if (row.autoReplenish && row.balanceCents < row.replenishThresholdCents) row.replenishNeeded = true;
    }
    return view(accountId, row, includedCallsPerMonth);
  }

  async release(accountId: string, holdId: string, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string) {
    const row = this.row(accountId, monthKey, mode, plan);
    const hold = row.holds.get(holdId);
    if (hold) {
      row.holds.delete(holdId);
      if (hold.kind === 'call' && hold.monthKey === row.monthKey) row.reservedCalls = Math.max(0, row.reservedCalls - 1);
      else if (hold.kind === 'cents') row.reservedCents = Math.max(0, row.reservedCents - hold.amount);
    }
    return view(accountId, row, includedCallsPerMonth);
  }

  async credit(accountId: string, req: CreditRequest): Promise<CreditResult> {
    let row = this.accounts.get(accountId);
    if (!row) {
      row = empty(monthKeyNow(), 'payg', 'payg');
      this.accounts.set(accountId, row);
    }
    if (row.credits.has(req.creditId)) {
      return { credited: false, duplicate: true, snapshot: view(accountId, row, 0) };
    }
    row.credits.add(req.creditId);
    row.balanceCents += req.cents;
    if (row.balanceCents >= row.replenishThresholdCents) row.replenishNeeded = false;
    return { credited: true, duplicate: false, snapshot: view(accountId, row, 0) };
  }

  async setAutoReplenish(accountId: string, settings: AutoReplenishSettings, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string) {
    const row = this.row(accountId, monthKey, mode, plan);
    row.autoReplenish = settings.enabled;
    row.replenishThresholdCents = Math.max(0, Math.floor(settings.thresholdCents));
    row.replenishAmountCents = Math.max(0, Math.floor(settings.amountCents));
    if (!row.autoReplenish || row.balanceCents >= row.replenishThresholdCents) row.replenishNeeded = false;
    return view(accountId, row, includedCallsPerMonth);
  }
}

function monthKeyNow(): string {
  const d = new Date();
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}
