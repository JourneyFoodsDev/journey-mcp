import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import type { Entity } from './policy.js';

/** Limits the ledger needs to admit a page without a second round trip. */
export interface AdmissionBudget {
  entityLimit: number;
  totalLimit: number;
  groups: { name: string; entities: Entity[]; limit: number }[];
}

export interface AdmissionCommit {
  allowedIds: string[];
  withheld: number;
  remaining: number;
  blocked?: 'entity' | 'group' | 'total';
  groupName?: string;
}

/**
 * Lifetime usage per account: the distinct record ids each account has received.
 * The interface only needs counts and membership checks, so it can be backed by a
 * Durable Object, Postgres or Redis as well as memory or a local file.
 * The hosted Worker uses AccountLedger so caps hold across isolates.
 */
export interface UsageStore {
  /** The subset of `ids` this account has already received for `entity`. */
  hasMany(accountId: string, entity: Entity, ids: string[]): Promise<Set<string>>;
  add(accountId: string, entity: Entity, ids: string[]): Promise<void>;
  counts(accountId: string): Promise<Record<string, number>>;
  /** Atomic admit. When present, the enforcer uses it so two isolates cannot both pass a cap. */
  commitAdmission?(accountId: string, entity: Entity, ids: string[], budget: AdmissionBudget): Promise<AdmissionCommit>;
  /** Durable per-minute window. When present, the in-process window is not used. */
  hitRate?(accountId: string, limit: number, now: number): Promise<{ allowed: boolean; retryAfterSeconds: number }>;
  /**
   * Count one data call against the absolute callLimit.
   * reportedUsed is Journey's own count. The store rises to it and never counts those calls again.
   * Does not increment when the account is already at the limit.
   */
  consumeCall?(accountId: string, limit: number, reportedUsed?: number): Promise<{ allowed: boolean; used: number }>;
  /** Free-trial clock. Anchors on startedAt, or on the first call when Journey did not send one. */
  assertWindow?(accountId: string, startedAt: number | undefined, windowMs: number, now: number): Promise<{ ok: boolean }>;
}

export class MemoryUsageStore implements UsageStore {
  protected data = new Map<string, Map<Entity, Set<string>>>();
  protected calls = new Map<string, number>();
  protected trials = new Map<string, number>();
  protected bucket(accountId: string, entity: Entity) {
    let a = this.data.get(accountId);
    if (!a) this.data.set(accountId, (a = new Map()));
    let s = a.get(entity);
    if (!s) a.set(entity, (s = new Set()));
    return s;
  }
  async hasMany(accountId: string, entity: Entity, ids: string[]) {
    const s = this.bucket(accountId, entity);
    return new Set(ids.filter((id) => s.has(id)));
  }
  async add(accountId: string, entity: Entity, ids: string[]) {
    const s = this.bucket(accountId, entity);
    for (const id of ids) s.add(id);
  }
  async counts(accountId: string) {
    const out: Record<string, number> = {};
    for (const [e, s] of this.data.get(accountId) ?? []) out[e] = s.size;
    return out;
  }
  async consumeCall(accountId: string, limit: number, reportedUsed?: number) {
    let used = this.calls.get(accountId) ?? 0;
    if (reportedUsed !== undefined && reportedUsed > used) used = reportedUsed;
    if (used >= limit) {
      this.calls.set(accountId, used);
      return { allowed: false, used };
    }
    used += 1;
    this.calls.set(accountId, used);
    return { allowed: true, used };
  }
  async assertWindow(accountId: string, startedAt: number | undefined, windowMs: number, now: number) {
    const known = this.trials.get(accountId);
    const start = startedAt === undefined ? known ?? now : known === undefined ? startedAt : Math.min(known, startedAt);
    this.trials.set(accountId, start);
    return { ok: now <= start + windowMs };
  }
}

interface UsageFile {
  records?: Record<string, Record<string, string[]>>;
  calls?: Record<string, number>;
  trials?: Record<string, number>;
}

/** Single-process JSON file store for local/stdio use. Not safe for multiple instances. */
export class FileUsageStore extends MemoryUsageStore {
  constructor(private readonly file: string) {
    super();
    if (!existsSync(file)) return;
    const raw = JSON.parse(readFileSync(file, 'utf8')) as UsageFile & Record<string, Record<string, string[]>>;
    const records = raw.records ?? raw;
    for (const [acct, ents] of Object.entries(records)) {
      if (!ents || typeof ents !== 'object' || Array.isArray(ents)) continue;
      for (const [e, ids] of Object.entries(ents)) if (Array.isArray(ids)) for (const id of ids) this.bucket(acct, e as Entity).add(id);
    }
    for (const [acct, n] of Object.entries(raw.calls ?? {})) if (typeof n === 'number') this.calls.set(acct, n);
    for (const [acct, started] of Object.entries(raw.trials ?? {})) if (typeof started === 'number') this.trials.set(acct, started);
  }
  override async add(accountId: string, entity: Entity, ids: string[]) {
    await super.add(accountId, entity, ids);
    this.persist();
  }
  override async consumeCall(accountId: string, limit: number, reportedUsed?: number) {
    const result = await super.consumeCall(accountId, limit, reportedUsed);
    this.persist();
    return result;
  }
  override async assertWindow(accountId: string, startedAt: number | undefined, windowMs: number, now: number) {
    const result = await super.assertWindow(accountId, startedAt, windowMs, now);
    this.persist();
    return result;
  }
  private persist() {
    const records: Record<string, Record<string, string[]>> = {};
    for (const [acct, ents] of this.data) {
      records[acct] = {};
      for (const [e, s] of ents) records[acct][e] = [...s];
    }
    const calls: Record<string, number> = {};
    for (const [acct, n] of this.calls) calls[acct] = n;
    const trials: Record<string, number> = {};
    for (const [acct, started] of this.trials) trials[acct] = started;
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ records, calls, trials } satisfies UsageFile), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}
