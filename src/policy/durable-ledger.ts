import type { Entity } from './policy.js';
import type { AdmissionBudget, AdmissionCommit, UsageStore } from './usage-store.js';

/** RPC surface of the AccountLedger Durable Object. One instance per account id. */
export interface AccountLedgerApi {
  admit(req: { entity: string; ids: string[]; entityLimit: number; totalLimit: number; groups: AdmissionBudget['groups'] }): Promise<AdmissionCommit>;
  counts(): Promise<Record<string, number>>;
  hasMany(entity: string, ids: string[]): Promise<string[]>;
  add(entity: string, ids: string[]): Promise<void>;
  hitRate(limit: number, now: number): Promise<{ allowed: boolean; retryAfterSeconds: number }>;
  consumeCall(limit: number, reportedUsed?: number): Promise<{ allowed: boolean; used: number }>;
  assertWindow(startedAt: number | undefined, windowMs: number, now: number): Promise<{ ok: boolean }>;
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

  consumeCall(accountId: string, limit: number, reportedUsed?: number) {
    return this.stub(accountId).consumeCall(limit, reportedUsed);
  }

  assertWindow(accountId: string, startedAt: number | undefined, windowMs: number, now: number) {
    return this.stub(accountId).assertWindow(startedAt, windowMs, now);
  }
}

export function isLedgerNamespace(value: unknown): value is LedgerNamespace {
  return Boolean(value && typeof value === 'object' && typeof (value as LedgerNamespace).idFromName === 'function' && typeof (value as LedgerNamespace).get === 'function');
}
