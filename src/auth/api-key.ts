import { AuthError } from '../errors.js';
import type { Logger } from '../logger.js';
import { fingerprint, isInactiveStatus, isFreeTrial, FREE_TRIAL_CALL_LIMIT, FREE_TRIAL_WINDOW_MS, type Account } from './account.js';
import { knownScopes } from './scopes.js';
import { allowanceOwner, parsePriceAccount, readAccountQuota, type AccountQuota, type PriceAccountIdentity } from './end-user.js';

export interface KeyLookupResponse {
  account_id: string;
  tier?: string | null;
  limits?: Account['contractLimits'];
}

/** A key Journey has confirmed. Anything else must not become a free-tier account. */
const KEY_SHAPE = /^[A-Za-z0-9._~+\-=]{8,256}$/;

/**
 * API key identity. The allowance belongs to the company or account, not the key.
 * The price feed GET /api/v1/account is checked first. A company id or account id there is the usage bucket,
 * so rotating or issuing another key for the same account does not reset caps.
 * Without a stable id, the bucket is a hash of the key (the public account payload is key status and trial
 * usage and may not include one). A key is accepted only after Journey confirms it. Lookup errors fail closed.
 */
export class ApiKeyResolver {
  private cache = new Map<string, { account: Account; until: number }>();
  constructor(
    private readonly lookupUrl: string | undefined,
    private readonly log: Logger,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly ttlMs = 5 * 60_000,
    private readonly priceApiBaseUrl?: string,
    private readonly devApiBaseUrl?: string,
    private readonly timeoutMs = 15_000,
    private readonly agentApiBaseUrl?: string,
  ) {}

  async resolve(key: string, authMethod: Account['authMethod'] = 'api_key'): Promise<Account> {
    const trimmed = key.trim();
    if (!KEY_SHAPE.test(trimmed)) {
      throw new AuthError('The Journey API key is invalid.', 'invalid_api_key', 401);
    }
    const fp = fingerprint(trimmed);
    const hit = this.cache.get(fp);
    if (hit && hit.until > Date.now()) return hit.account;
    const session = await this.lookupAgentSession(trimmed, fp);
    if (session) {
      let account: Account = {
        id: `acct:${session.companyId}`,
        companyId: session.companyId,
        tier: session.tier ?? null,
        status: session.status ?? null,
        authMethod,
        scopes: session.scopes,
        upstreamApiKey: trimmed,
        billingMode: session.billingMode,
        billingPlan: session.billingPlan,
        includedCalls: session.includedCalls,
      };
      try {
        const price = await this.lookupPrice(trimmed, fp);
        if (price) {
          const enriched = this.finish(this.fromIdentity(price.identity, trimmed, authMethod), price.quota);
          account = {
            ...enriched,
            id: `acct:${session.companyId}`,
            companyId: session.companyId,
            scopes: session.scopes,
            billingMode: session.billingMode ?? enriched.billingMode,
            billingPlan: session.billingPlan ?? enriched.billingPlan,
            includedCalls: session.includedCalls ?? enriched.includedCalls,
          };
        }
      } catch (e) {
        if (e instanceof AuthError && e.status < 500) throw e;
        this.log.warn('agent session plan lookup failed', { key_fp: fp, error: (e as Error).message });
      }
      this.cache.set(fp, { account, until: Date.now() + this.ttlMs });
      return account;
    }

    const price = await this.lookupPrice(trimmed, fp);
    let account: Account;
    if (price) {
      account = this.finish(this.fromIdentity(price.identity, trimmed, authMethod), price.quota);
    } else if (this.lookupUrl) {
      const looked = await this.lookupAccount(trimmed, authMethod);
      account = this.finish(looked.account, looked.quota);
    } else if (this.devApiBaseUrl) {
      await this.probeDeveloperKey(trimmed, fp);
      account = this.finish(
        {
          id: `key:${fp}`,
          tier: null,
          status: 'active',
          authMethod,
          scopes: ['journey:read'],
          upstreamApiKey: trimmed,
        },
        undefined,
      );
    } else if (this.priceApiBaseUrl) {
      throw new AuthError('The Journey API key is invalid or revoked.', 'invalid_api_key', 401);
    } else {
      this.log.warn('api key verification is not configured', { key_fp: fp });
      throw new AuthError('Journey could not verify this API key. No data was returned.', 'account_lookup_failed', 503);
    }
    this.cache.set(fp, { account, until: Date.now() + this.ttlMs });
    return account;
  }

  /** GET {agent}/api/v1/agent/session. A miss leaves the price-feed identity unchanged. The key is not logged. */
  private async lookupAgentSession(key: string, fp: string): Promise<{ companyId: string; scopes: string[]; tier?: string | null; status?: string | null; billingMode?: Account['billingMode']; billingPlan?: string; includedCalls?: number } | undefined> {
    if (!this.agentApiBaseUrl) return undefined;
    const url = `${this.agentApiBaseUrl.replace(/\/+$/, '')}/api/v1/agent/session`;
    try {
      const res = await this.fetchImpl(url, {
        headers: { 'x-api-key': key, Accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) return undefined;
      const body = (await res.json()) as Record<string, unknown>;
      const companyId = typeof body.companyId === 'string' ? body.companyId.trim() : '';
      const scopes = knownScopes(Array.isArray(body.scopes) ? body.scopes.map((scope) => String(scope)) : []);
      if (!companyId || scopes.length === 0) return undefined;
      const identity = parsePriceAccount(body);
      const billingMode = identity.billingMode === 'payg' || identity.billingMode === 'explore' || identity.billingMode === 'subscription' ? identity.billingMode : undefined;
      return { companyId, scopes, tier: identity.tier, status: identity.status, billingMode, billingPlan: identity.billingPlan, includedCalls: identity.includedCalls };
    } catch (e) {
      this.log.warn('agent session lookup failed', { key_fp: fp, error: (e as Error).message });
      return undefined;
    }
  }

  /**
   * Stdio only. The key is the operator's own environment variable, not a request header.
   * A timeout or unreachable verifier must not stop the process from starting. 401 and 403 still throw.
   * The hosted Worker must keep using resolve(), which fails closed.
   */
  async resolveLocalOperator(key: string): Promise<Account> {
    try {
      return await this.resolve(key, 'local');
    } catch (e) {
      if (e instanceof AuthError && e.status >= 500) {
        const fp = fingerprint(key.trim());
        this.log.warn('local api key could not be confirmed; starting with the process key only', { key_fp: fp });
        return {
          id: `key:${fp}`,
          tier: null,
          authMethod: 'local',
          scopes: ['journey:read'],
          upstreamApiKey: key.trim(),
        };
      }
      throw e;
    }
  }

  /** Apply inactive, quota, and free-trial rules. Never called for an unconfirmed key. */
  private finish(account: Account, quota: AccountQuota | undefined): Account {
    if (isInactiveStatus(account.status)) {
      throw new AuthError('This Journey API key is inactive or revoked.', 'key_revoked', 403);
    }
    if (quota?.accessUntil !== undefined && quota.accessUntil <= Date.now()) {
      throw new AuthError('This Journey trial has ended.', 'key_revoked', 403);
    }
    let callLimit = quota?.callLimit;
    if (callLimit !== undefined && quota?.callsUsed !== undefined) callLimit = Math.max(0, callLimit - quota.callsUsed);
    if (callLimit === 0) throw new AuthError('This Journey API key is over its quota.', 'key_quota', 403);
    const trial = isFreeTrial(account.status, account.tier);
    return {
      ...account,
      callLimit: callLimit ?? (trial ? FREE_TRIAL_CALL_LIMIT : undefined),
      trialStartedAt: quota?.trialStartedAt,
      trialWindowMs: trial ? FREE_TRIAL_WINDOW_MS : undefined,
      accessUntil: quota?.accessUntil,
    };
  }

  /** Never treat the API key itself as an account id. */
  private sanitize(identity: PriceAccountIdentity, key: string): PriceAccountIdentity {
    const drop = (v?: string) => (v && v !== key ? v : undefined);
    const companyId = drop(identity.companyId);
    const accountId = drop(identity.accountId);
    const userId = drop(identity.userId);
    return { ...identity, companyId, accountId, userId, stable: Boolean(companyId || accountId || userId) };
  }

  private fromIdentity(identity: PriceAccountIdentity, key: string, authMethod: Account['authMethod']): Account {
    const owner = allowanceOwner(identity);
    const id = owner.id ? `acct:${owner.id}` : `key:${fingerprint(key)}`;
    return {
      id,
      tier: identity.tier ?? null,
      status: identity.status ?? null,
      role: identity.role ?? null,
      userId: owner.userId,
      companyId: owner.companyId,
      authMethod,
      scopes: ['journey:read'],
      upstreamApiKey: key,
      billingMode: identity.billingMode === 'payg' || identity.billingMode === 'explore' || identity.billingMode === 'subscription' ? identity.billingMode : undefined,
      billingPlan: identity.billingPlan,
      includedCalls: identity.includedCalls,
    };
  }

  private async lookupAccount(key: string, authMethod: Account['authMethod']): Promise<{ account: Account; quota: AccountQuota }> {
    const res = await this.verifiedFetch(this.lookupUrl!, key, 'key_lookup');
    if (res.status === 401) throw new AuthError('The Journey API key is invalid or revoked.', 'invalid_api_key', 401);
    if (res.status === 403 || res.status === 429) throw new AuthError('This Journey API key is inactive, revoked, or over its quota.', 'key_revoked', 403);
    if (!res.ok) throw new AuthError(`Journey account lookup failed (${res.status}). No data was returned.`, 'account_lookup_failed', 503);
    const body = (await res.json()) as KeyLookupResponse;
    const parsed = this.sanitize(parsePriceAccount(body), key);
    const quota = readAccountQuota(body);
    if (!body?.account_id && !parsed.stable && !parsed.status && !parsed.tier && quota.callLimit === undefined) {
      throw new AuthError('Journey account lookup returned no account.', 'account_lookup_failed', 401);
    }
    const owner = allowanceOwner(parsed).id ?? body.account_id;
    if (!owner && !parsed.status && !parsed.tier && quota.callLimit === undefined) {
      throw new AuthError('Journey account lookup returned no account.', 'account_lookup_failed', 401);
    }
    return {
      quota,
      account: {
        id: owner ? `acct:${owner}` : `key:${fingerprint(key)}`,
        tier: body.tier ?? parsed.tier ?? null,
        status: parsed.status ?? null,
        role: parsed.role ?? null,
        userId: parsed.userId,
        companyId: allowanceOwner(parsed).companyId ?? body.account_id,
        authMethod,
        scopes: ['journey:read'],
        upstreamApiKey: key,
        contractLimits: body.limits,
        billingMode: parsed.billingMode === 'payg' || parsed.billingMode === 'explore' || parsed.billingMode === 'subscription' ? parsed.billingMode : undefined,
        billingPlan: parsed.billingPlan,
        includedCalls: parsed.includedCalls,
      },
    };
  }

  /**
   * GET {price}/api/v1/account.
   * 401/404 means this is not a price-feed key (a developer key may still be real).
   * 403/429, 5xx, and network errors stop here. They never fall through to a free-tier account.
   * Returns undefined only for a definitive "not a price key".
   */
  private async lookupPrice(key: string, fp: string): Promise<{ identity: PriceAccountIdentity; quota: AccountQuota } | undefined> {
    if (!this.priceApiBaseUrl) return undefined;
    const url = `${this.priceApiBaseUrl.replace(/\/+$/, '')}/api/v1/account`;
    const res = await this.verifiedFetch(url, key, fp);
    if (res.status === 401 || res.status === 404) return undefined;
    if (res.status === 403 || res.status === 429) {
      throw new AuthError('This Journey API key is inactive, revoked, or over its quota.', 'key_revoked', 403);
    }
    if (!res.ok) throw new AuthError(`Journey account lookup failed (${res.status}). No data was returned.`, 'account_lookup_failed', 503);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      throw new AuthError('Journey account lookup returned an unreadable account. No data was returned.', 'account_lookup_failed', 503);
    }
    const identity = this.sanitize(parsePriceAccount(body), key);
    const quota = readAccountQuota(body);
    const confirmed = identity.stable || Boolean(identity.status || identity.tier) || quota.callLimit !== undefined;
    if (!confirmed) throw new AuthError('Journey account lookup returned no account.', 'account_lookup_failed', 401);
    return { identity, quota };
  }

  /** Developer API keys are active rows in dev_keys. A 200 confirms the key. The body is discarded. */
  private async probeDeveloperKey(key: string, fp: string): Promise<void> {
    const url = `${this.devApiBaseUrl!.replace(/\/+$/, '')}/ingredients/search?q=__journey_auth_probe__&limit=1`;
    const res = await this.verifiedFetch(url, key, fp);
    await res.body?.cancel().catch(() => undefined);
    if (res.status === 401 || res.status === 403 || res.status === 404) {
      throw new AuthError('The Journey API key is invalid or revoked.', res.status === 403 ? 'key_revoked' : 'invalid_api_key', res.status === 403 ? 403 : 401);
    }
    if (!res.ok) throw new AuthError(`Journey account lookup failed (${res.status}). No data was returned.`, 'account_lookup_failed', 503);
  }

  private async verifiedFetch(url: string, key: string, fp: string): Promise<Response> {
    try {
      return await this.fetchImpl(url, {
        headers: { 'x-api-key': key, Accept: 'application/json' },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      this.log.warn('api key verification failed', { key_fp: fp, error: (e as Error).message });
      throw new AuthError('Journey could not verify this API key. No data was returned.', 'account_lookup_failed', 503);
    }
  }
}
