/** Enough of Durable Object SQL for the AccountLedger statements. Tests fail if a statement drifts. */
export function createMemorySql() {
  const seen: { entity: string; record_id: string }[] = [];
  const hits: { ts: number }[] = [];
  const calls: { id: number; n: number }[] = [];
  const trial: { id: number; started: number }[] = [];
  let billing: Record<string, unknown> | undefined;
  const credits = new Set<string>();
  const holds = new Map<string, { kind: string; amount: number; tool: string; created_at: number; month_key?: string }>();

  function billingSelect() {
    return billing ? [{ ...billing }] : [];
  }

  function exec(query: string, ...params: unknown[]): Record<string, unknown>[] {
    const q = query.replace(/\s+/g, ' ').trim();
    if (q.startsWith('CREATE TABLE')) return [];
    if (q.startsWith('SELECT entity, COUNT(*)')) {
      const map = new Map<string, number>();
      for (const row of seen) map.set(row.entity, (map.get(row.entity) ?? 0) + 1);
      return [...map.entries()].map(([entity, n]) => ({ entity, n }));
    }
    if (q.startsWith('SELECT 1 AS x FROM seen')) {
      const [entity, recordId] = params as string[];
      return seen.some((row) => row.entity === entity && row.record_id === recordId) ? [{ x: 1 }] : [];
    }
    if (q.startsWith('INSERT OR IGNORE INTO seen')) {
      const [entity, recordId] = params as string[];
      if (!seen.some((row) => row.entity === entity && row.record_id === recordId)) seen.push({ entity, record_id: recordId });
      return [];
    }
    if (q.startsWith('DELETE FROM hits')) {
      const cutoff = Number(params[0]);
      for (let i = hits.length - 1; i >= 0; i--) if (hits[i].ts < cutoff) hits.splice(i, 1);
      return [];
    }
    if (q.startsWith('SELECT COUNT(*) AS n, MIN(ts) AS oldest FROM hits')) {
      if (!hits.length) return [{ n: 0, oldest: null }];
      return [{ n: hits.length, oldest: Math.min(...hits.map((hit) => hit.ts)) }];
    }
    if (q.startsWith('INSERT INTO hits')) {
      hits.push({ ts: Number(params[0]) });
      return [];
    }
    if (q.startsWith('SELECT n FROM calls')) {
      const row = calls.find((call) => call.id === 1);
      return row ? [{ n: row.n }] : [];
    }
    if (q.startsWith('INSERT INTO calls')) {
      const row = calls.find((call) => call.id === 1);
      if (row) row.n += 1;
      else calls.push({ id: 1, n: 1 });
      return [];
    }
    if (q.startsWith('UPDATE calls SET n = MAX(0, n - 1)')) {
      const row = calls.find((call) => call.id === 1);
      if (row) row.n = Math.max(0, row.n - 1);
      return [];
    }
    if (q.startsWith('SELECT started FROM trial')) {
      const row = trial.find((item) => item.id === 1);
      return row ? [{ started: row.started }] : [];
    }
    if (q.startsWith('INSERT INTO trial')) {
      if (!trial.some((item) => item.id === 1)) trial.push({ id: 1, started: Number(params[0]) });
      return [];
    }
    if (q.startsWith('UPDATE trial')) {
      const row = trial.find((item) => item.id === 1);
      if (row) row.started = Number(params[0]);
      return [];
    }
    if (q.startsWith('SELECT mode FROM billing') || q.startsWith('SELECT plan FROM billing') || q.startsWith('SELECT mode, plan FROM billing') || q.startsWith('SELECT mode, plan, balance_cents')) {
      return billingSelect();
    }
    if (q.startsWith('INSERT INTO billing ')) {
      if (!billing) {
        billing = {
          id: 1,
          mode: params[0],
          plan: params[1],
          balance_cents: 0,
          reserved_cents: 0,
          month_key: params[2],
          month_calls: 0,
          reserved_calls: 0,
          auto_replenish: 0,
          replenish_threshold_cents: 0,
          replenish_amount_cents: 0,
          replenish_needed: 0,
        };
      }
      return [];
    }
    if (q.startsWith('UPDATE billing SET reserved_calls = reserved_calls + 1')) {
      if (billing) billing.reserved_calls = Number(billing.reserved_calls ?? 0) + 1;
      return [];
    }
    if (q.startsWith('UPDATE billing SET reserved_cents = reserved_cents +')) {
      if (billing) billing.reserved_cents = Number(billing.reserved_cents ?? 0) + Number(params[0]);
      return [];
    }
    if (q.startsWith('UPDATE billing SET reserved_calls = MAX(0, reserved_calls - 1), month_calls = month_calls + 1')) {
      if (billing) {
        billing.reserved_calls = Math.max(0, Number(billing.reserved_calls ?? 0) - 1);
        billing.month_calls = Number(billing.month_calls ?? 0) + 1;
      }
      return [];
    }
    if (q.startsWith('UPDATE billing SET reserved_cents = MAX(0, reserved_cents - ?), balance_cents = MAX(0, balance_cents - ?)')) {
      if (billing) {
        billing.reserved_cents = Math.max(0, Number(billing.reserved_cents ?? 0) - Number(params[0]));
        billing.balance_cents = Math.max(0, Number(billing.balance_cents ?? 0) - Number(params[1]));
      }
      return [];
    }
    if (q.startsWith('UPDATE billing SET reserved_calls = MAX(0, reserved_calls - 1)')) {
      if (billing) billing.reserved_calls = Math.max(0, Number(billing.reserved_calls ?? 0) - 1);
      return [];
    }
    if (q.startsWith('UPDATE billing SET reserved_cents = MAX(0, reserved_cents - ?)')) {
      if (billing) billing.reserved_cents = Math.max(0, Number(billing.reserved_cents ?? 0) - Number(params[0]));
      return [];
    }
    if (q.startsWith('UPDATE billing SET replenish_needed = 1')) {
      if (billing) billing.replenish_needed = 1;
      return [];
    }
    if (q.startsWith('UPDATE billing SET replenish_needed = 0')) {
      if (billing) billing.replenish_needed = 0;
      return [];
    }
    if (q.startsWith('UPDATE billing SET balance_cents = balance_cents +')) {
      if (billing) billing.balance_cents = Number(billing.balance_cents ?? 0) + Number(params[0]);
      return [];
    }
    if (q.startsWith('UPDATE billing SET mode = ?, plan = ?, month_key = ?, month_calls = 0, reserved_calls = ?')) {
      if (billing) {
        billing.mode = params[0];
        billing.plan = params[1];
        billing.month_key = params[2];
        billing.month_calls = 0;
        billing.reserved_calls = Number(params[3] ?? 0);
      }
      return [];
    }
    if (q.startsWith('UPDATE billing SET mode = ?, plan = ? WHERE')) {
      if (billing) {
        billing.mode = params[0];
        billing.plan = params[1];
      }
      return [];
    }
    if (q.startsWith('UPDATE billing SET auto_replenish')) {
      if (billing) {
        billing.auto_replenish = params[0];
        billing.replenish_threshold_cents = params[1];
        billing.replenish_amount_cents = params[2];
        billing.replenish_needed = params[3];
      }
      return [];
    }
    if (q.startsWith('SELECT kind, amount FROM billing_holds') || q.startsWith('SELECT kind, amount, month_key FROM billing_holds')) {
      const hold = holds.get(String(params[0]));
      return hold ? [{ kind: hold.kind, amount: hold.amount, month_key: hold.month_key }] : [];
    }
    if (q.startsWith('SELECT hold_id, kind, amount, created_at, month_key FROM billing_holds')) {
      return [...holds.entries()].map(([hold_id, hold]) => ({ hold_id, ...hold }));
    }
    if (q.startsWith('SELECT hold_id FROM billing_holds WHERE kind')) {
      return [...holds.entries()].filter(([, hold]) => hold.kind === params[0]).map(([hold_id]) => ({ hold_id }));
    }
    if (q.startsWith('INSERT INTO billing_holds')) {
      holds.set(String(params[0]), { kind: String(params[1]), amount: Number(params[2]), tool: String(params[3]), created_at: Number(params[4]), month_key: params[5] ? String(params[5]) : undefined });
      return [];
    }
    if (q.startsWith('ALTER TABLE billing_holds')) return [];
    if (q.startsWith('DELETE FROM billing_holds')) {
      holds.delete(String(params[0]));
      return [];
    }
    if (q.startsWith('SELECT credit_id FROM billing_credits')) {
      return credits.has(String(params[0])) ? [{ credit_id: params[0] }] : [];
    }
    if (q.startsWith('INSERT INTO billing_credits')) {
      credits.add(String(params[0]));
      return [];
    }
    throw new Error(`Unexpected SQL: ${q}`);
  }

  return { exec };
}
