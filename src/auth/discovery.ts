import { AuthError } from '../errors.js';
import type { Account } from './account.js';
import type { JourneyData } from '../api/types.js';

/** MCP methods that describe the server and return no Journey records. */
const PUBLIC_METHODS = new Set([
  'initialize',
  'tools/list',
  'ping',
  'notifications/initialized',
  'notifications/cancelled',
  'logging/setLevel',
]);

/** Account used only to answer discovery. It has no key and cannot be charged against a customer. */
export const DISCOVERY_ACCOUNT: Account = {
  id: 'discovery',
  tier: 'free',
  authMethod: 'api_key',
  scopes: [],
};

export function rpcMethods(body: unknown): string[] {
  const msgs = Array.isArray(body) ? body : [body];
  return msgs.map((m) => (m && typeof m === 'object' && typeof (m as { method?: unknown }).method === 'string' ? (m as { method: string }).method : ''));
}

/** True when every JSON-RPC message is a discovery method. Mixed batches fail closed. */
export function isDiscoveryRpc(body: unknown): boolean {
  const methods = rpcMethods(body);
  return methods.length > 0 && methods.every((method) => PUBLIC_METHODS.has(method));
}

/** Data adapter that cannot reach Journey. Discovery uses it so a routed tool call still returns nothing. */
export function sealedJourneyData(): JourneyData {
  const deny = async (): Promise<never> => {
    throw new AuthError('Authentication required before Journey data can be returned.', 'missing_credentials', 401);
  };
  return {
    searchSuppliers: deny,
    getSupplier: deny,
    searchIngredients: deny,
    getIngredient: deny,
    getIngredientPrice: deny,
    verifyLabResult: deny,
    listPriceSeries: deny,
    getPriceForecast: deny,
    searchProducts: deny,
    getProduct: deny,
    requestQuotes: deny,
    createWatch: deny,
    addToProduct: deny,
    draftSpec: deny,
    available: () => false,
  };
}
