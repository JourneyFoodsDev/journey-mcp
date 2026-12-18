import { DurableObject } from 'cloudflare:workers';
import type { AdmissionCommit } from '../src/policy/usage-store.js';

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

  async consumeCall(limit: number, reportedUsed?: number): Promise<{ allowed: boolean; used: number }> {
    const row = this.rows('SELECT n FROM calls WHERE id = 1')[0];
    let used = Number(row?.n ?? 0);
    if (reportedUsed !== undefined && reportedUsed > used) used = reportedUsed;
    if (used >= limit) {
      this.writeCalls(used);
      return { allowed: false, used };
    }
    used += 1;
    this.writeCalls(used);
    return { allowed: true, used };
  }

  private writeCalls(n: number) {
    this.sql().exec('INSERT INTO calls (id, n) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET n = excluded.n', n);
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

  private sql(): SqlExec {
    const ctx = this.ctx as { storage?: { sql?: SqlExec } };
    const sql = ctx.storage?.sql;
    if (!sql) throw new Error('AccountLedger storage is unavailable.');
    if (!this.ready) {
      sql.exec('CREATE TABLE IF NOT EXISTS seen (entity TEXT NOT NULL, record_id TEXT NOT NULL, PRIMARY KEY (entity, record_id))');
      sql.exec('CREATE TABLE IF NOT EXISTS hits (ts INTEGER NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS calls (id INTEGER PRIMARY KEY, n INTEGER NOT NULL)');
      sql.exec('CREATE TABLE IF NOT EXISTS trial (id INTEGER PRIMARY KEY, started INTEGER NOT NULL)');
      this.ready = true;
    }
    return sql;
  }
}
