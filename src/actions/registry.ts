import type { Entity } from '../policy/policy.js';

/** The 12 Journey capability actions. Same ids as the portal catalog. Execute goes through confirmation. */
export interface RegistryInput {
  key: string;
  label: string;
  required: boolean;
}

export interface RegistryAction {
  id: string;
  name: string;
  capability: 'ingredient' | 'supplier' | 'formulation' | 'nutrition' | 'sustainability' | 'guava';
  description: string;
  /** Data cap this action spends when it is confirmed. */
  entity: Entity;
  inputs: RegistryInput[];
}

export const REGISTRY_ACTIONS: RegistryAction[] = [
  {
    id: 'ingredient.search',
    name: 'Search ingredients',
    capability: 'ingredient',
    description: 'Full-text search across the Journey ingredient graph by name.',
    entity: 'ingredient',
    inputs: [{ key: 'name', label: 'Ingredient name', required: true }],
  },
  {
    id: 'ingredient.detail',
    name: 'Get ingredient detail',
    capability: 'ingredient',
    description: 'Fetch ingredient attributes, nutrition, and sourcing by id.',
    entity: 'ingredient',
    inputs: [{ key: 'id', label: 'Ingredient id', required: true }],
  },
  {
    id: 'ingredient.list',
    name: 'List ingredients',
    capability: 'ingredient',
    description: "List the caller's ingredient catalog.",
    entity: 'ingredient',
    inputs: [],
  },
  {
    id: 'supplier.list',
    name: 'List suppliers',
    capability: 'supplier',
    description: "List suppliers available to the caller's company.",
    entity: 'supplier',
    inputs: [],
  },
  {
    id: 'supplier.ingredients',
    name: 'Get supplier ingredients',
    capability: 'supplier',
    description: 'List ingredients offered by suppliers, with sourcing stats.',
    entity: 'supplier',
    inputs: [],
  },
  {
    id: 'formulation.list',
    name: 'List products',
    capability: 'formulation',
    description: "List the caller's products.",
    entity: 'product',
    inputs: [],
  },
  {
    id: 'formulation.detail',
    name: 'Get product detail',
    capability: 'formulation',
    description: 'Fetch a product, its ingredients, and readiness by id.',
    entity: 'product',
    inputs: [{ key: 'id', label: 'Product id', required: true }],
  },
  {
    id: 'nutrition.forProduct',
    name: 'Get product nutrition',
    capability: 'nutrition',
    description: 'Return the nutrition profile for a product.',
    entity: 'product',
    inputs: [{ key: 'id', label: 'Product id', required: true }],
  },
  {
    id: 'sustainability.forProduct',
    name: 'Get product sustainability',
    capability: 'sustainability',
    description: 'Return sustainability signals for a product.',
    entity: 'product',
    inputs: [{ key: 'id', label: 'Product id', required: true }],
  },
  {
    id: 'guava.recentScans',
    name: 'Get recent scans',
    capability: 'guava',
    description: 'List recent ingredient scans for the caller.',
    entity: 'ingredient',
    inputs: [],
  },
  {
    id: 'guava.stats',
    name: 'Get scan stats',
    capability: 'guava',
    description: 'Return aggregate scan statistics.',
    entity: 'ingredient',
    inputs: [],
  },
  {
    id: 'guava.topIngredients',
    name: 'Get top scanned ingredients',
    capability: 'guava',
    description: 'Return the most-scanned ingredients.',
    entity: 'ingredient',
    inputs: [],
  },
];

export function getRegistryAction(id: string): RegistryAction | undefined {
  return REGISTRY_ACTIONS.find((a) => a.id === id);
}

export function missingRegistryInputs(action: RegistryAction, input: Record<string, unknown>): string[] {
  return action.inputs
    .filter((f) => f.required)
    .filter((f) => input[f.key] === undefined || input[f.key] === null || String(input[f.key]).trim() === '')
    .map((f) => f.key);
}
