/** Enough of Durable Object SQL for the AccountLedger statements. Tests fail if a statement drifts. */
export function createMemorySql() {
  const seen: { entity: string; record_id: string }[] = [];
  const hits: { ts: number }[] = [];
  const calls: { id: number; n: number }[] = [];
  const trial: { id: number; started: number }[] = [];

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
      const n = Number(params[0]);
      const row = calls.find((call) => call.id === 1);
      if (row) row.n = n;
      else calls.push({ id: 1, n });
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
    throw new Error(`Unexpected SQL: ${q}`);
  }

  return { exec };
}
