import type { Entity } from './policy.js';
import type { AdmissionBudget, AdmissionCommit, UsageStore } from './usage-store.js';
import type { BillingMode } from '../billing/pricing.js';
import type { AutoReplenishSettings, BillingSnapshot, BillingStore, CreditRequest, CreditResult, ReserveRequest, ReserveResult } from '../billing/store.js';

/** RPC surface of the AccountLedger Durable Object. One instance per account id. */
export interface AccountLedgerApi {
  admit(req: { entity: string; ids: string[]; entityLimit: number; totalLimit: number; groups: AdmissionBudget['groups'] }): Promise<AdmissionCommit>;
  counts(): Promise<Record<string, number>>;
  hasMany(entity: string, ids: string[]): Promise<string[]>;
  add(entity: string, ids: string[]): Promise<void>;
  hitRate(limit: number, now: number): Promise<{ allowed: boolean; retryAfterSeconds: number }>;
  consumeCall(limit: number): Promise<{ allowed: boolean; used: number }>;
  refundCall(): Promise<void>;
  assertWindow(startedAt: number | undefined, windowMs: number, now: number): Promise<{ ok: boolean }>;
  billingSnapshot(monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string): Promise<BillingSnapshot>;
  billingReserve(req: ReserveRequest): Promise<ReserveResult>;
  billingSettle(holdId: string, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string): Promise<BillingSnapshot>;
  billingRelease(holdId: string, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string): Promise<BillingSnapshot>;
  billingCredit(req: CreditRequest): Promise<CreditResult>;
  billingSetAutoReplenish(settings: AutoReplenishSettings, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string): Promise<BillingSnapshot>;
}

export interface LedgerNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): AccountLedgerApi;
}

/** UsageStore backed by the ACCOUNT_LEDGER binding. Caps survive isolates and paginated calls. */
export class DurableLedgerStore implements UsageStore {
  constructor(private readonly ns: LedgerNamespace) {}

  private stub(accountId: string): AccountLedgerApi {
    return this.ns.get(this.ns.idFromName(accountId));
  }

  async hasMany(accountId: string, entity: Entity, ids: string[]) {
    const found = await this.stub(accountId).hasMany(entity, ids);
    return new Set(found);
  }

  async add(accountId: string, entity: Entity, ids: string[]) {
    await this.stub(accountId).add(entity, ids);
  }

  counts(accountId: string) {
    return this.stub(accountId).counts();
  }

  commitAdmission(accountId: string, entity: Entity, ids: string[], budget: AdmissionBudget) {
    return this.stub(accountId).admit({ entity, ids, entityLimit: budget.entityLimit, totalLimit: budget.totalLimit, groups: budget.groups });
  }

  hitRate(accountId: string, limit: number, now: number) {
    return this.stub(accountId).hitRate(limit, now);
  }

  consumeCall(accountId: string, limit: number) {
    return this.stub(accountId).consumeCall(limit);
  }

  refundCall(accountId: string) {
    return this.stub(accountId).refundCall();
  }

  assertWindow(accountId: string, startedAt: number | undefined, windowMs: number, now: number) {
    return this.stub(accountId).assertWindow(startedAt, windowMs, now);
  }
}

/** BillingStore backed by the same per-account AccountLedger Durable Object. */
export class DurableBillingStore implements BillingStore {
  constructor(private readonly ns: LedgerNamespace) {}

  private stub(accountId: string): AccountLedgerApi {
    return this.ns.get(this.ns.idFromName(accountId));
  }

  private withAccount(accountId: string, snapshot: BillingSnapshot): BillingSnapshot {
    return { ...snapshot, accountId };
  }

  async snapshot(accountId: string, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string) {
    return this.withAccount(accountId, await this.stub(accountId).billingSnapshot(monthKey, includedCallsPerMonth, mode, plan));
  }

  async reserve(accountId: string, req: ReserveRequest) {
    const result = await this.stub(accountId).billingReserve(req);
    return { ...result, snapshot: this.withAccount(accountId, result.snapshot) };
  }

  async settle(accountId: string, holdId: string, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string) {
    return this.withAccount(accountId, await this.stub(accountId).billingSettle(holdId, monthKey, includedCallsPerMonth, mode, plan));
  }

  async release(accountId: string, holdId: string, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string) {
    return this.withAccount(accountId, await this.stub(accountId).billingRelease(holdId, monthKey, includedCallsPerMonth, mode, plan));
  }

  async credit(accountId: string, req: CreditRequest) {
    const result = await this.stub(accountId).billingCredit(req);
    return { ...result, snapshot: this.withAccount(accountId, result.snapshot) };
  }

  async setAutoReplenish(accountId: string, settings: AutoReplenishSettings, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string) {
    return this.withAccount(accountId, await this.stub(accountId).billingSetAutoReplenish(settings, monthKey, includedCallsPerMonth, mode, plan));
  }
}

export function isLedgerNamespace(value: unknown): value is LedgerNamespace {
  return Boolean(value && typeof value === 'object' && typeof (value as LedgerNamespace).idFromName === 'function' && typeof (value as LedgerNamespace).get === 'function');
}
