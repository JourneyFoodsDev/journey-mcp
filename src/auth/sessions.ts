import { applyFreeTrialLimits, type Account } from './account.js';

export const SESSION_TTL_SEC = 12 * 60 * 60;

/** Verified account claims. The API key is not stored. */
export interface SessionRecord {
  exp: number;
  id: string;
  tier?: string | null;
  status?: string | null;
  role?: string | null;
  userId?: string;
  companyId?: string;
  callLimit?: number;
  trialStartedAt?: number;
  trialWindowMs?: number;
  accessUntil?: number;
  billingMode?: 'explore' | 'payg' | 'subscription';
  billingPlan?: string;
  includedCalls?: number;
}

export interface SessionStore {
  issue(account: Account, now?: number): Promise<string>;
  read(token: string, now?: number): Promise<Account | undefined>;
}

export function sessionFromAccount(account: Account, now = Date.now()): SessionRecord {
  return {
    exp: now + SESSION_TTL_SEC * 1000,
    id: account.id,
    tier: account.tier,
    status: account.status,
    role: account.role,
    userId: account.userId,
    companyId: account.companyId,
    callLimit: account.callLimit,
    trialStartedAt: account.trialStartedAt,
    trialWindowMs: account.trialWindowMs,
    accessUntil: account.accessUntil,
    billingMode: account.billingMode,
    billingPlan: account.billingPlan,
    includedCalls: account.includedCalls,
  };
}

export function accountFromSession(record: SessionRecord): Account {
  return applyFreeTrialLimits({
    id: record.id,
    tier: record.tier,
    status: record.status,
    role: record.role,
    userId: record.userId,
    companyId: record.companyId,
    authMethod: 'oauth',
    scopes: ['journey:read'],
    callLimit: record.callLimit,
    trialStartedAt: record.trialStartedAt,
    trialWindowMs: record.trialWindowMs,
    accessUntil: record.accessUntil,
    billingMode: record.billingMode,
    billingPlan: record.billingPlan,
    includedCalls: record.includedCalls,
  });
}

function newToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `jny_${Buffer.from(bytes).toString('base64url')}`;
}

export class MemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, SessionRecord>();
  async issue(account: Account, now = Date.now()): Promise<string> {
    const token = newToken();
    this.sessions.set(token, sessionFromAccount(account, now));
    return token;
  }
  async read(token: string, now = Date.now()): Promise<Account | undefined> {
    const record = this.sessions.get(token);
    if (!record || record.exp <= now) {
      if (record) this.sessions.delete(token);
      return undefined;
    }
    return accountFromSession(record);
  }
}

interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, opts?: { expirationTtl?: number }): Promise<void>;
}

export class KvSessionStore implements SessionStore {
  constructor(private readonly kv: KvLike) {}
  async issue(account: Account, now = Date.now()): Promise<string> {
    const token = newToken();
    await this.kv.put(`sess:${token}`, JSON.stringify(sessionFromAccount(account, now)), { expirationTtl: SESSION_TTL_SEC });
    return token;
  }
  async read(token: string, now = Date.now()): Promise<Account | undefined> {
    const raw = await this.kv.get(`sess:${token}`);
    if (!raw) return undefined;
    try {
      const record = JSON.parse(raw) as SessionRecord;
      if (!record?.id || !record.exp || record.exp <= now) return undefined;
      return accountFromSession(record);
    } catch {
      return undefined;
    }
  }
}
