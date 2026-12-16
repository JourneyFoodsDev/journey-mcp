import { appendFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { Logger } from '../logger.js';
import { JourneyError } from '../errors.js';
import { newJti, readPending, signPending, type PendingPayload } from './tokens.js';

export interface AuditEvent {
  id: string;
  ts: string;
  account_id: string;
  tier: string;
  action: string;
  summary: string;
  confirmation: 'token' | 'elicitation';
  record_id?: string;
}

export interface ActionService {
  issue(accountId: string, action: string, summary: string, args: Record<string, unknown>): { confirmation_token: string; expires_at: string; jti: string };
  /** Verify the token. Does not consume it, so a failed execute can be retried. */
  take(accountId: string, token: string): PendingPayload;
  consume(jti: string): void;
  audit(event: Omit<AuditEvent, 'id' | 'ts'>): AuditEvent;
  audits(accountId?: string): AuditEvent[];
}

const DEFAULT_TTL_MS = 15 * 60 * 1000;

export function createActionService(opts: {
  secret?: string;
  log: Logger;
  now?: () => number;
  ttlMs?: number;
  auditFile?: string;
}): ActionService {
  const secret = opts.secret && opts.secret.trim() ? opts.secret.trim() : randomBytes(32).toString('hex');
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlMs ?? DEFAULT_TTL_MS;
  const used = new Set<string>();
  const log: AuditEvent[] = [];

  return {
    issue(accountId, action, summary, args) {
      const exp = now() + ttl;
      const payload: PendingPayload = {
        v: 1,
        jti: newJti(),
        account_id: accountId,
        action,
        summary,
        args,
        exp,
      };
      return {
        confirmation_token: signPending(payload, secret),
        expires_at: new Date(exp).toISOString(),
        jti: payload.jti,
      };
    },
    take(accountId, token) {
      const payload = readPending(token, secret, now());
      if (payload.account_id !== accountId) {
        throw new JourneyError('This confirmation token is not valid. Ask for the action again.', 'confirmation_invalid', 400);
      }
      if (used.has(payload.jti)) {
        throw new JourneyError('This confirmation was already used. Ask for the action again if you still want it.', 'confirmation_used', 409);
      }
      return payload;
    },
    consume(jti) {
      used.add(jti);
    },
    audit(event) {
      const row: AuditEvent = { id: `aud_${randomBytes(8).toString('hex')}`, ts: new Date(now()).toISOString(), ...event };
      log.push(row);
      opts.log.info('action audit', {
        audit_id: row.id,
        account_id: row.account_id,
        tier: row.tier,
        action: row.action,
        confirmation: row.confirmation,
        record_id: row.record_id,
        summary: row.summary,
      });
      if (opts.auditFile) {
        try {
          appendFileSync(opts.auditFile, JSON.stringify(row) + '\n', 'utf8');
        } catch (e) {
          opts.log.warn('action audit file failed', { detail: (e as Error).message });
        }
      }
      return row;
    },
    audits(accountId) {
      return accountId ? log.filter((e) => e.account_id === accountId) : [...log];
    },
  };
}

/** Off unless JOURNEY_WRITE_TOOLS is left on (the default). */
export function writesEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.JOURNEY_WRITE_TOOLS ?? 'on').trim().toLowerCase();
  return !['off', '0', 'false', 'no'].includes(v);
}
