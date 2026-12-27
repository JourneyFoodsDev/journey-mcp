import { DurableObject } from 'cloudflare:workers';
import type { AdmissionCommit } from '../src/policy/usage-store.js';
import { BILLING_HOLD_TTL_MS, type AutoReplenishSettings, type BillingSnapshot, type CreditRequest, type CreditResult, type ReserveRequest, type ReserveResult } from '../src/billing/store.js';
import type { BillingMode } from '../src/billing/pricing.js';

interface SqlExec {
  exec(query: string, ...params: unknown[]): Iterable<Record<string, unknown>>;
}

/**
 * Live sqlite classes. Exported so a deploy keeps the existing namespaces
 * (journey-mcp_JourneyMcp, journey-mcp_AccountLedger).
 * AccountLedger stores per-account usage. Schema is created on first use.
 * It does not delete the namespace or wipe existing sqlite storage.
 * The HTTP entrypoint is the default fetch handler, not these objects.
 */
export class JourneyMcp extends DurableObject {
  async fetch(): Promise<Response> {
    return Response.json({ error: 'not_served_here' }, { status: 501 });
  }
}

export class AccountLedger extends DurableObject {
  private ready = false;

  async fetch(): Promise<Response> {
    return Response.json({ error: 'not_served_here' }, { status: 501 });
  }

  async counts(): Promise<Record<string, number>> {
    const out: Record<string, number> = {};
    for (const row of this.rows('SELECT entity, COUNT(*) AS n FROM seen GROUP BY entity')) {
      out[String(row.entity)] = Number(row.n ?? 0);
    }
    return out;
  }

  async hasMany(entity: string, ids: string[]): Promise<string[]> {
    const found: string[] = [];
    for (const id of ids) {
      if (this.rows('SELECT 1 AS x FROM seen WHERE entity = ? AND record_id = ?', entity, id).length) found.push(id);
    }
    return found;
  }

  async add(entity: string, ids: string[]): Promise<void> {
    for (const id of ids) this.sql().exec('INSERT OR IGNORE INTO seen (entity, record_id) VALUES (?, ?)', entity, id);
  }

  /** Admit a page of ids under the account caps. One call, so concurrent requests cannot both pass. */
  async admit(req: { entity: string; ids: string[]; entityLimit: number; totalLimit: number; groups: { name: string; entities: string[]; limit: number }[] }): Promise<AdmissionCommit> {
    const counts = await this.counts();
    const seenCount = counts[req.entity] ?? 0;
    const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
    const entityRoom = req.entityLimit - seenCount;
    const totalRoom = req.totalLimit - total;
    let groupRoom = Number.MAX_SAFE_INTEGER;
    let groupName: string | undefined;
    for (const g of req.groups) {
      if (!g.entities.includes(req.entity)) continue;
      const used = g.entities.reduce((sum, e) => sum + (counts[e] ?? 0), 0);
      const room = g.limit - used;
      if (room < groupRoom) {
        groupRoom = room;
        groupName = g.name;
      }
    }
    let room = Math.min(entityRoom, totalRoom, groupRoom);
    let blocked: AdmissionCommit['blocked'];
    if (room <= 0) {
      if (entityRoom <= 0) blocked = 'entity';
      else if (groupRoom <= 0) blocked = 'group';
      else blocked = 'total';
      room = 0;
    }
    const allowed: string[] = [];
    const fresh: string[] = [];
    let withheld = 0;
    for (const id of req.ids) {
      const already = this.rows('SELECT 1 AS x FROM seen WHERE entity = ? AND record_id = ?', req.entity, id).length > 0;
      if (already || fresh.includes(id)) allowed.push(id);
      else if (room > 0) {
        allowed.push(id);
        fresh.push(id);
        room--;
      } else withheld++;
    }
    for (const id of fresh) this.sql().exec('INSERT OR IGNORE INTO seen (entity, record_id) VALUES (?, ?)', req.entity, id);
    return { allowedIds: allowed, withheld, remaining: Math.max(0, room), ...(blocked && withheld > 0 && allowed.length === 0 ? { blocked, groupName } : {}) };
  }

  async hitRate(limit: number, now: number): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
    this.sql().exec('DELETE FROM hits WHERE ts < ?', now - 60_000);
    const row = this.rows('SELECT COUNT(*) AS n, MIN(ts) AS oldest FROM hits')[0] ?? {};
    const n = Number(row.n ?? 0);
    if (n >= limit) {
      const oldest = Number(row.oldest ?? now);
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((60_000 - (now - oldest)) / 1000)) };
    }
    this.sql().exec('INSERT INTO hits (ts) VALUES (?)', now);
    return { allowed: true, retryAfterSeconds: 0 };
  }

  async consumeCall(limit: number): Promise<{ allowed: boolean; used: number }> {
    const row = this.rows('SELECT n FROM calls WHERE id = 1')[0];
    const used = Number(row?.n ?? 0);
    if (used >= limit) return { allowed: false, used };
    this.sql().exec('INSERT INTO calls (id, n) VALUES (1, 1) ON CONFLICT(id) DO UPDATE SET n = n + 1');
    return { allowed: true, used: used + 1 };
  }

  async refundCall(): Promise<void> {
    this.sql().exec('UPDATE calls SET n = MAX(0, n - 1) WHERE id = 1');
  }

  async billingSnapshot(monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string): Promise<BillingSnapshot> {
    const row = this.billingRow(monthKey, mode, plan);
    return this.billingView(row, includedCallsPerMonth);
  }

  async billingReserve(req: ReserveRequest): Promise<ReserveResult> {
    const row = this.billingRow(req.monthKey, req.mode, req.plan);
    const existing = this.rows('SELECT kind, amount FROM billing_holds WHERE hold_id = ?', req.holdId)[0];
    if (existing) {
      return { allowed: true, holdId: req.holdId, kind: String(existing.kind) as 'call' | 'cents', snapshot: this.billingView(row, req.includedCallsPerMonth) };
    }
    if (req.costCents <= 0) return { allowed: true, kind: 'free', snapshot: this.billingView(row, req.includedCallsPerMonth) };
    const included = req.includedCallsPerMonth;
    const callsLeft = Number.isFinite(included) ? included - row.monthCalls - row.reservedCalls : Number.POSITIVE_INFINITY;
    if ((req.mode === 'explore' || req.mode === 'subscription') && callsLeft > 0) {
      this.sql().exec('UPDATE billing SET reserved_calls = reserved_calls + 1 WHERE id = 1');
      this.sql().exec('INSERT INTO billing_holds (hold_id, kind, amount, tool, created_at, month_key) VALUES (?, ?, ?, ?, ?, ?)', req.holdId, 'call', 1, req.tool, req.now, req.monthKey);
      return { allowed: true, holdId: req.holdId, kind: 'call', snapshot: this.billingView(this.billingRow(req.monthKey, req.mode, req.plan), included) };
    }
    if (row.balanceCents - row.reservedCents >= req.costCents) {
      this.sql().exec('UPDATE billing SET reserved_cents = reserved_cents + ? WHERE id = 1', req.costCents);
      this.sql().exec('INSERT INTO billing_holds (hold_id, kind, amount, tool, created_at, month_key) VALUES (?, ?, ?, ?, ?, ?)', req.holdId, 'cents', req.costCents, req.tool, req.now, req.monthKey);
      return { allowed: true, holdId: req.holdId, kind: 'cents', snapshot: this.billingView(this.billingRow(req.monthKey, req.mode, req.plan), included) };
    }
    return { allowed: false, snapshot: this.billingView(row, included) };
  }

  async billingSettle(holdId: string, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string): Promise<BillingSnapshot> {
    const hold = this.rows('SELECT kind, amount, month_key FROM billing_holds WHERE hold_id = ?', holdId)[0];
    if (hold) {
      this.sql().exec('DELETE FROM billing_holds WHERE hold_id = ?', holdId);
      if (String(hold.kind) === 'call') {
        if (!hold.month_key || String(hold.month_key) === monthKey) {
          this.sql().exec('UPDATE billing SET reserved_calls = MAX(0, reserved_calls - 1), month_calls = month_calls + 1 WHERE id = 1');
        }
      } else {
        const amount = Number(hold.amount ?? 0);
        this.sql().exec('UPDATE billing SET reserved_cents = MAX(0, reserved_cents - ?), balance_cents = MAX(0, balance_cents - ?) WHERE id = 1', amount, amount);
      }
      const row = this.billingRow(monthKey, mode, plan);
      if (row.autoReplenish && row.balanceCents < row.replenishThresholdCents) {
        this.sql().exec('UPDATE billing SET replenish_needed = 1 WHERE id = 1');
      }
    }
    return this.billingView(this.billingRow(monthKey, mode, plan), includedCallsPerMonth);
  }

  async billingRelease(holdId: string, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string): Promise<BillingSnapshot> {
    const hold = this.rows('SELECT kind, amount, month_key FROM billing_holds WHERE hold_id = ?', holdId)[0];
    if (hold) {
      this.sql().exec('DELETE FROM billing_holds WHERE hold_id = ?', holdId);
      if (String(hold.kind) === 'call' && (!hold.month_key || String(hold.month_key) === monthKey)) this.sql().exec('UPDATE billing SET reserved_calls = MAX(0, reserved_calls - 1) WHERE id = 1');
      else if (String(hold.kind) !== 'call') this.sql().exec('UPDATE billing SET reserved_cents = MAX(0, reserved_cents - ?) WHERE id = 1', Number(hold.amount ?? 0));
    }
    return this.billingView(this.billingRow(monthKey, mode, plan), includedCallsPerMonth);
  }

  async billingCredit(req: CreditRequest): Promise<CreditResult> {
    const month = this.currentMonthKey();
    const existingRow = this.rows('SELECT mode, plan FROM billing WHERE id = 1')[0];
    const mode = existingRow ? this.readBillingMode() : 'payg';
    const plan = existingRow ? this.readBillingPlan() : 'payg';
    this.billingRow(month, mode, plan);
    const existing = this.rows('SELECT credit_id FROM billing_credits WHERE credit_id = ?', req.creditId);
    if (existing.length) return { credited: false, duplicate: true, snapshot: this.billingView(this.billingRow(month, mode, plan), 0) };
    this.sql().exec('INSERT INTO billing_credits (credit_id, cents, created_at) VALUES (?, ?, ?)', req.creditId, req.cents, req.now);
    this.sql().exec('UPDATE billing SET balance_cents = balance_cents + ? WHERE id = 1', req.cents);
    const next = this.billingRow(month, mode, plan);
    if (next.balanceCents >= next.replenishThresholdCents) this.sql().exec('UPDATE billing SET replenish_needed = 0 WHERE id = 1');
    return { credited: true, duplicate: false, snapshot: this.billingView(this.billingRow(month, mode, plan), 0) };
  }

  async billingSetAutoReplenish(settings: AutoReplenishSettings, monthKey: string, includedCallsPerMonth: number, mode: BillingMode, plan: string): Promise<BillingSnapshot> {
    this.billingRow(monthKey, mode, plan);
    this.sql().exec(
      'UPDATE billing SET auto_replenish = ?, replenish_threshold_cents = ?, replenish_amount_cents = ?, replenish_needed = ? WHERE id = 1',
      settings.enabled ? 1 : 0,
      Math.max(0, Math.floor(settings.thresholdCents)),
      Math.max(0, Math.floor(settings.amountCents)),
      0,
    );
    return this.billingView(this.billingRow(monthKey, mode, plan), includedCallsPerMonth);
  }

  async assertWindow(startedAt: number | undefined, windowMs: number, now: number): Promise<{ ok: boolean }> {
    const row = this.rows('SELECT started FROM trial WHERE id = 1')[0];
    let start = row ? Number(row.started) : undefined;
    if (startedAt !== undefined) start = start === undefined ? startedAt : Math.min(start, startedAt);
    if (start === undefined) {
      this.sql().exec('INSERT INTO trial (id, started) VALUES (1, ?)', now);
      start = now;
    } else if (!row) {
      this.sql().exec('INSERT INTO trial (id, started) VALUES (1, ?)', start);
    } else if (Number(row.started) !== start) {
      this.sql().exec('UPDATE trial SET started = ? WHERE id = 1', start);
    }
    return { ok: now <= start + windowMs };
  }

  private rows(query: string, ...params: unknown[]): Record<string, unknown>[] {
    return [...this.sql().exec(query, ...params)];
  }

  private currentMonthKey(): string {
    const d = new Date();
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
  }

  private readBillingMode(): BillingMode {
    const row = this.rows('SELECT mode FROM billing WHERE id = 1')[0];
    const mode = String(row?.mode ?? 'explore');
    return mode === 'payg' || mode === 'subscription' ? mode : 'explore';
  }

  private readBillingPlan(): string {
    return String(this.rows('SELECT plan FROM billing WHERE id = 1')[0]?.plan ?? 'explore');
  }

  private expireHolds(now: number, monthKey: string) {
    for (const hold of this.rows('SELECT hold_id, kind, amount, created_at, month_key FROM billing_holds')) {
      if (now - Number(hold.created_at ?? 0) < BILLING_HOLD_TTL_MS) continue;
      this.sql().exec('DELETE FROM billing_holds WHERE hold_id = ?', String(hold.hold_id));
      if (String(hold.kind) === 'call' && (!hold.month_key || String(hold.month_key) === monthKey)) {
        this.sql().exec('UPDATE billing SET reserved_calls = MAX(0, reserved_calls - 1) WHERE id = 1');
      } else if (String(hold.kind) !== 'call') {
        this.sql().exec('UPDATE billing SET reserved_cents = MAX(0, reserved_cents - ?) WHERE id = 1', Number(hold.amount ?? 0));
      }
    }
  }

  private billingRow(monthKey: string, mode: BillingMode, plan: string) {
    const existing = this.rows('SELECT mode, plan, balance_cents, reserved_cents, month_key, month_calls, reserved_calls, auto_replenish, replenish_threshold_cents, replenish_amount_cents, replenish_needed FROM billing WHERE id = 1')[0];
    if (!existing) {
      this.sql().exec(
        'INSERT INTO billing (id, mode, plan, balance_cents, reserved_cents, month_key, month_calls, reserved_calls, auto_replenish, replenish_threshold_cents, replenish_amount_cents, replenish_needed) VALUES (1, ?, ?, 0, 0, ?, 0, 0, 0, 0, 0, 0)',
        mode,
        plan,
        monthKey,
      );
    } else {
      this.expireHolds(Date.now(), String(existing.month_key ?? monthKey));
      if (String(existing.month_key) !== monthKey) {
        const openCalls = this.rows('SELECT hold_id FROM billing_holds WHERE kind = ?', 'call').length;
        this.sql().exec('UPDATE billing SET mode = ?, plan = ?, month_key = ?, month_calls = 0, reserved_calls = ? WHERE id = 1', mode, plan, monthKey, openCalls);
      } else if (String(existing.mode) !== mode || String(existing.plan) !== plan) {
        this.sql().exec('UPDATE billing SET mode = ?, plan = ? WHERE id = 1', mode, plan);
      }
    }
    const row = this.rows('SELECT mode, plan, balance_cents, reserved_cents, month_key, month_calls, reserved_calls, auto_replenish, replenish_threshold_cents, replenish_amount_cents, replenish_needed FROM billing WHERE id = 1')[0] ?? {};
    return {
      mode: (String(row.mode) === 'payg' || String(row.mode) === 'subscription' ? String(row.mode) : 'explore') as BillingMode,
      plan: String(row.plan ?? plan),
      balanceCents: Number(row.balance_cents ?? 0),
      reservedCents: Number(row.reserved_cents ?? 0),
      monthKey: String(row.month_key ?? monthKey),
      monthCalls: Number(row.month_calls ?? 0),
      reservedCalls: Number(row.reserved_calls ?? 0),
      autoReplenish: Number(row.auto_replenish ?? 0) === 1,
      replenishThresholdCents: Number(row.replenish_threshold_cents ?? 0),
      replenishAmountCents: Number(row.replenish_amount_cents ?? 0),
      replenishNeeded: Number(row.replenish_needed ?? 0) === 1,
    };
  }

  private billingView(row: ReturnType<AccountLedger['billingRow']>, includedCallsPerMonth: number): BillingSnapshot {
    return {
      accountId: '',
      mode: row.mode,
      plan: row.plan,
      balanceCents: row.balanceCents,
      reservedCents: row.reservedCents,
      monthKey: row.monthKey,
      monthCalls: row.monthCalls,
      reservedCalls: row.reservedCalls,
      includedCallsPerMonth,
      autoReplenish: row.autoReplenish,
      replenishThresholdCents: row.replenishThresholdCents,
      replenishAmountCents: row.replenishAmountCents,
      replenishNeeded: row.replenishNeeded,
    };
  }

  private sql(): SqlExec {
    const ctx = this.ctx as { storage?: { sql?: SqlExec } };
    const sql = ctx.storage?.sql;
    if (!sql) throw new Error('AccountLedger storage is unavailable.');
    if (!this.ready) {
      sql.exec('CREATE TABLE IF NOT EXISTS seen (entity TEXT NOT NULL, record_id TEXT NOT NULL, PRIMARY KEY (entity, record_id))');
      sql.exec('CREATE TABLE IF NOT EXISTS hits (ts INTEGER NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS calls (id INTEGER PRIMARY KEY, n INTEGER NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS trial (id INTEGER PRIMARY KEY, started INTEGER NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS billing (id INTEGER PRIMARY KEY, mode TEXT NOT NULL, plan TEXT NOT NULL, balance_cents INTEGER NOT NULL, reserved_cents INTEGER NOT NULL, month_key TEXT NOT NULL, month_calls INTEGER NOT NULL, reserved_calls INTEGER NOT NULL, auto_replenish INTEGER NOT NULL, replenish_threshold_cents INTEGER NOT NULL, replenish_amount_cents INTEGER NOT NULL, replenish_needed INTEGER NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS billing_credits (credit_id TEXT PRIMARY KEY, cents INTEGER NOT NULL, created_at INTEGER NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS billing_holds (hold_id TEXT PRIMARY KEY, kind TEXT NOT NULL, amount INTEGER NOT NULL, tool TEXT NOT NULL, created_at INTEGER NOT NULL, month_key TEXT)');
      try {
        sql.exec('ALTER TABLE billing_holds ADD COLUMN month_key TEXT');
      } catch {
        /* column already exists on a ledger created by this version */
      }
      this.ready = true;
    }
    return sql;
  }
}
