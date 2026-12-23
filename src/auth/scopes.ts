import { AuthError } from '../errors.js';
import type { Account } from './account.js';

/**
 * Scope catalog.
 * Read scopes follow the per-agent credential work: journey:read still allows every read tool,
 * and a finer read scope allows only its tools. Write scopes are separate. journey:read does not
 * allow a write, and a write is never granted to the anonymous public preview.
 */
export const JOURNEY_READ_SCOPE = 'journey:read';
export const JOURNEY_WRITE_SCOPE = 'journey:write';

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
  request_quotes: 'journey:quotes:write',
  create_watch: 'journey:watches:write',
  add_to_product: 'journey:products:write',
  draft_spec: 'journey:specs:write',
  list_actions: 'journey:read',
  execute_action: 'journey:read',
} as const;

export type ToolName = keyof typeof TOOL_SCOPES;
const FINE_READ_SCOPES = [
  'journey:suppliers:read',
  'journey:ingredients:read',
  'journey:prices:read',
  'journey:products:read',
  'journey:labs:read',
];
const FINE_WRITE_SCOPES = ['journey:quotes:write', 'journey:watches:write', 'journey:products:write', 'journey:specs:write'];
const CATALOG = new Set<string>([JOURNEY_READ_SCOPE, JOURNEY_WRITE_SCOPE, ...FINE_READ_SCOPES, ...FINE_WRITE_SCOPES]);

export function scopeForTool(tool: string): string | undefined {
  return TOOL_SCOPES[tool as ToolName];
}

export function isKnownScope(scope: string): boolean {
  return CATALOG.has(scope);
}

export function hasWriteAccess(scopes: readonly string[]): boolean {
  if (scopes.includes(JOURNEY_WRITE_SCOPE)) return true;
  return scopes.some((scope) => FINE_WRITE_SCOPES.includes(scope));
}

/** journey:read covers read tools only. journey:write covers write tools only. */
export function allowsTool(scopes: readonly string[], tool: string): boolean {
  const need = scopeForTool(tool);
  if (!need) return false;
  const write = need.endsWith(':write');
  if (write) return scopes.includes(JOURNEY_WRITE_SCOPE) || scopes.includes(need);
  if (scopes.includes(JOURNEY_READ_SCOPE)) return true;
  return scopes.includes(need);
}

export function assertToolScope(account: Account, tool: string): void {
  const need = scopeForTool(tool);
  if (!need) return;
  if (need.endsWith(':write') && !account.companyId) {
    throw new AuthError('This key is not bound to a company. No change was made.', 'company_required');
  }
  if (!allowsTool(account.scopes, tool)) {
    throw new AuthError(`This credential does not include ${need}. No change was made.`, 'insufficient_scope');
  }
}

/** Keep only scopes this server knows. A session payload cannot invent one. */
export function knownScopes(scopes: readonly string[]): string[] {
  return [...new Set(scopes.filter((scope) => CATALOG.has(scope)))];
}
