import { AuthError } from '../errors.js';
import type { Account } from './account.js';

/** Umbrella read scope. Existing API keys and OAuth grants carry this and can call every read tool. */
export const JOURNEY_READ_SCOPE = 'journey:read';

/**
 * Finer read scopes. Each tool requires its own scope unless the credential has journey:read.
 * There are no write scopes: every tool is read-only.
 */
export const TOOL_SCOPES = {
  search_suppliers: 'journey:suppliers:read',
  get_supplier: 'journey:suppliers:read',
  compare_suppliers: 'journey:suppliers:read',
  search_ingredients: 'journey:ingredients:read',
  get_ingredient: 'journey:ingredients:read',
  get_ingredient_price: 'journey:prices:read',
  list_price_series: 'journey:prices:read',
  search_products: 'journey:products:read',
  get_product: 'journey:products:read',
  verify_lab_result: 'journey:labs:read',
} as const;

export type ToolName = keyof typeof TOOL_SCOPES;
export const FINE_READ_SCOPES = [...new Set(Object.values(TOOL_SCOPES))] as string[];
const CATALOG = new Set<string>([JOURNEY_READ_SCOPE, ...FINE_READ_SCOPES]);

export function scopeForTool(tool: string): string | undefined {
  return TOOL_SCOPES[tool as ToolName];
}

export function isKnownScope(scope: string): boolean {
  return CATALOG.has(scope);
}

/** journey:read satisfies every current read tool. A fine scope satisfies only its own tools. */
export function allowsTool(scopes: readonly string[], tool: string): boolean {
  const need = scopeForTool(tool);
  if (!need) return false;
  if (scopes.includes(JOURNEY_READ_SCOPE)) return true;
  return scopes.includes(need);
}

/**
 * Resource-server gate. journey:read still works. A token that only has finer read scopes
 * is also allowed in; each tool call checks its own scope after that.
 */
export function hasJourneyReadAccess(scopes: readonly string[], required = JOURNEY_READ_SCOPE): boolean {
  if (scopes.includes(required)) return true;
  if (required === JOURNEY_READ_SCOPE) return scopes.some((s) => FINE_READ_SCOPES.includes(s));
  return false;
}

export function assertToolScope(account: Account, tool: string): void {
  if (account.authMethod === 'agent' && !account.companyId) {
    throw new AuthError('This agent is not bound to a company.', 'insufficient_scope');
  }
  const need = scopeForTool(tool);
  if (!need) return;
  if (!allowsTool(account.scopes, tool)) {
    throw new AuthError(`This credential does not include ${need}.`, 'insufficient_scope');
  }
}

/** Space-separated scope claim or parameter. Undefined means the caller did not send one. */
export function parseScopeList(value: unknown): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) return value.map((s) => String(s).trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(/[\s+]+/).map((s) => s.trim()).filter(Boolean);
  return [];
}

/**
 * Intersection of what the caller asked for and what policy allows.
 * journey:read in policy allows any finer scope. Asking for journey:read against a
 * narrower policy grants that narrower set, not the umbrella.
 * Undefined `requested` means the caller named no scopes; policy's scopes are granted.
 */
export function grantableScopes(requested: string[] | undefined, policyScopes: readonly string[]): string[] {
  const policy = [...new Set(policyScopes.filter((s) => CATALOG.has(s)))];
  const allowed = new Set(policy);
  if (allowed.has(JOURNEY_READ_SCOPE)) for (const s of FINE_READ_SCOPES) allowed.add(s);
  if (!requested) return policy;
  const out: string[] = [];
  for (const scope of requested) {
    if (!CATALOG.has(scope)) continue;
    if (scope === JOURNEY_READ_SCOPE) {
      if (allowed.has(JOURNEY_READ_SCOPE) && policy.includes(JOURNEY_READ_SCOPE)) out.push(JOURNEY_READ_SCOPE);
      else out.push(...policy.filter((s) => s !== JOURNEY_READ_SCOPE));
      continue;
    }
    if (allowed.has(scope)) out.push(scope);
  }
  return [...new Set(out)];
}
