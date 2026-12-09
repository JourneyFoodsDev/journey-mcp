import { isKnownScope } from './scopes.js';

/** One workload the authorization server is willing to grant. Keyed by issuer and subject, never by subject alone. */
export interface AgentRule {
  iss: string;
  sub: string;
  companyId: string;
  scopes: string[];
  accountId?: string;
  tier?: string | null;
  status?: string | null;
  role?: string | null;
  userId?: string;
}

/**
 * An agent that cannot present a workload assertion. The secret is stored only as sha256 hex.
 * Exchanging it returns the same short-lived access token as an assertion grant.
 */
export interface BridgeRule {
  id: string;
  companyId: string;
  scopes: string[];
  secretSha256: string;
  accountId?: string;
  tier?: string | null;
  status?: string | null;
  role?: string | null;
}

/** A workload identity provider this server trusts. Keys come from inline JWKS, jwks_uri, or the issuer's own metadata. */
export interface IssuerRegistration {
  iss: string;
  jwks?: { keys: unknown[] };
  jwks_uri?: string;
  /** When several providers share one issuer, both the claim name and its value must match. */
  tenantClaim?: string;
  tenantValue?: string;
}

export interface AgentDirectory {
  issuers: IssuerRegistration[];
  agents: AgentRule[];
  bridge: BridgeRule[];
}

export class AgentConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentConfigError';
  }
}

const text = (v: unknown, max: number): string | undefined => {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  if (!s || s.length > max) return undefined;
  return s;
};

function httpsUrl(value: unknown, label: string): string {
  const raw = text(value, 300);
  if (!raw) throw new AgentConfigError(`${label} must be an https URL.`);
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new AgentConfigError(`${label} must be an https URL.`);
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new AgentConfigError(`${label} must be an https URL.`);
  return raw;
}

function scopesOf(value: unknown, label: string): string[] {
  if (!Array.isArray(value) || value.length === 0) throw new AgentConfigError(`${label} needs at least one scope.`);
  const scopes = [...new Set(value.map((s) => String(s).trim()).filter(Boolean))];
  if (!scopes.length || scopes.some((s) => !isKnownScope(s))) throw new AgentConfigError(`${label} has a scope this server does not grant.`);
  return scopes;
}

function companyOf(value: unknown, label: string): string {
  const companyId = text(value, 200);
  if (!companyId) throw new AgentConfigError(`${label} must name the company it acts for.`);
  return companyId;
}

export function parseAgentDirectory(input: unknown): AgentDirectory {
  const root = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const issuers = Array.isArray(root.issuers) ? root.issuers.map(parseIssuer) : [];
  const agents = Array.isArray(root.agents) ? root.agents.map(parseAgent) : [];
  const bridge = Array.isArray(root.bridge) ? root.bridge.map(parseBridge) : [];
  assertUniqueIssuers(issuers);
  const seen = new Set<string>();
  for (const agent of agents) {
    const key = `${agent.iss}\n${agent.sub}`;
    if (seen.has(key)) throw new AgentConfigError('Two agent rules share an issuer and subject.');
    seen.add(key);
  }
  const bridgeIds = new Set<string>();
  for (const rule of bridge) {
    if (bridgeIds.has(rule.id)) throw new AgentConfigError('Two bridge agents share an id.');
    bridgeIds.add(rule.id);
  }
  return { issuers, agents, bridge };
}

function parseIssuer(value: unknown): IssuerRegistration {
  const row = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const iss = httpsUrl(row.iss, 'Issuer');
  const jwksUri = row.jwks_uri === undefined ? undefined : httpsUrl(row.jwks_uri, 'jwks_uri');
  const jwks = row.jwks && typeof row.jwks === 'object' && Array.isArray((row.jwks as { keys?: unknown }).keys)
    ? { keys: (row.jwks as { keys: unknown[] }).keys }
    : undefined;
  if (!jwks && !jwksUri && row.jwks_uri === undefined && row.jwks !== undefined) throw new AgentConfigError('Issuer JWKS is not a key set.');
  const tenantClaim = text(row.tenantClaim, 64);
  const tenantValue = text(row.tenantValue, 200);
  if (Boolean(tenantClaim) !== Boolean(tenantValue)) throw new AgentConfigError('A shared issuer needs both a tenant claim and a value.');
  return { iss, ...(jwks ? { jwks } : {}), ...(jwksUri ? { jwks_uri: jwksUri } : {}), ...(tenantClaim && tenantValue ? { tenantClaim, tenantValue } : {}) };
}

function parseAgent(value: unknown): AgentRule {
  const row = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const iss = httpsUrl(row.iss, 'Agent issuer');
  const sub = text(row.sub, 200);
  if (!sub) throw new AgentConfigError('Agent subject must be a non-empty string.');
  return {
    iss,
    sub,
    companyId: companyOf(row.companyId, 'Agent'),
    scopes: scopesOf(row.scopes, 'Agent'),
    accountId: text(row.accountId, 200),
    tier: text(row.tier, 64) ?? null,
    status: text(row.status, 64) ?? null,
    role: text(row.role, 64) ?? null,
    userId: text(row.userId, 200),
  };
}

function parseBridge(value: unknown): BridgeRule {
  const row = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const id = text(row.id, 200);
  if (!id) throw new AgentConfigError('Bridge agent id must be a non-empty string.');
  const secretSha256 = text(row.secretSha256, 64)?.toLowerCase();
  if (!secretSha256 || !/^[0-9a-f]{64}$/.test(secretSha256)) throw new AgentConfigError('Bridge agent secret must be a sha256 hex digest.');
  return {
    id,
    companyId: companyOf(row.companyId, 'Bridge agent'),
    scopes: scopesOf(row.scopes, 'Bridge agent'),
    secretSha256,
    accountId: text(row.accountId, 200),
    tier: text(row.tier, 64) ?? null,
    status: text(row.status, 64) ?? null,
    role: text(row.role, 64) ?? null,
  };
}

/** An assertion may match at most one registration. A plain issuer cannot share its identifier with a tenant-scoped one. */
function assertUniqueIssuers(issuers: IssuerRegistration[]): void {
  const byIss = new Map<string, IssuerRegistration[]>();
  for (const reg of issuers) {
    const list = byIss.get(reg.iss) ?? [];
    list.push(reg);
    byIss.set(reg.iss, list);
  }
  for (const [iss, list] of byIss) {
    const plain = list.filter((r) => !r.tenantClaim);
    if (plain.length > 1 || (plain.length === 1 && list.length > 1)) {
      throw new AgentConfigError(`Issuer ${iss} matches more than one registration.`);
    }
    const tenants = new Set(list.filter((r) => r.tenantClaim).map((r) => `${r.tenantClaim}=${r.tenantValue}`));
    if (tenants.size !== list.filter((r) => r.tenantClaim).length) throw new AgentConfigError(`Issuer ${iss} has two registrations with the same tenant.`);
  }
}

export function matchIssuer(directory: AgentDirectory, claims: Record<string, unknown>): IssuerRegistration | undefined {
  const iss = typeof claims.iss === 'string' ? claims.iss : '';
  const list = directory.issuers.filter((r) => r.iss === iss);
  if (!list.length) return undefined;
  const plain = list.find((r) => !r.tenantClaim);
  if (plain) return list.length === 1 ? plain : undefined;
  const hits = list.filter((r) => r.tenantClaim && claims[r.tenantClaim] === r.tenantValue);
  return hits.length === 1 ? hits[0] : undefined;
}

export function findAgent(directory: AgentDirectory, iss: string, sub: string): AgentRule | undefined {
  return directory.agents.find((a) => a.iss === iss && a.sub === sub);
}

export function findBridge(directory: AgentDirectory, id: string): BridgeRule | undefined {
  return directory.bridge.find((a) => a.id === id);
}
