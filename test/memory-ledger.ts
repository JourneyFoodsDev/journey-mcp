import { AccountLedger } from '../worker/durable-objects.js';
import { createMemorySql } from './memory-sql.js';

/** In-process AccountLedger namespace. One object per account id, shared across enforcers. */
export function createMemoryLedgerNamespace() {
  const objects = new Map<string, AccountLedger>();
  return {
    idFromName(name: string) {
      return name;
    },
    get(id: unknown) {
      const name = String(id);
      let obj = objects.get(name);
      if (!obj) {
        obj = new AccountLedger({ storage: { sql: createMemorySql() } } as never, {} as never);
        objects.set(name, obj);
      }
      return obj;
    },
  };
}
