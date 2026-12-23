/** The 12 Journey catalog actions. All of them read. Writes are not in this list. */
export interface RegistryAction {
  id: string;
  name: string;
  description: string;
  inputs: { key: string; label: string; required: boolean }[];
}

export const REGISTRY_ACTIONS: RegistryAction[] = [
  { id: 'ingredient.search', name: 'Search ingredients', description: 'Search the Journey ingredient graph by name.', inputs: [{ key: 'name', label: 'Ingredient name', required: true }] },
  { id: 'ingredient.detail', name: 'Get ingredient detail', description: 'Fetch one ingredient by id.', inputs: [{ key: 'id', label: 'Ingredient id', required: true }] },
  { id: 'ingredient.list', name: 'List ingredients', description: 'Search the ingredient catalog by name.', inputs: [{ key: 'name', label: 'Ingredient name', required: true }] },
  { id: 'supplier.list', name: 'List suppliers', description: 'List suppliers for an ingredient or name.', inputs: [{ key: 'query', label: 'Search', required: true }] },
  { id: 'supplier.ingredients', name: 'Get supplier ingredients', description: 'List ingredients a supplier offers.', inputs: [{ key: 'supplier_id', label: 'Supplier id', required: true }] },
  { id: 'formulation.list', name: 'List products', description: 'List the signed-in account products.', inputs: [] },
  { id: 'formulation.detail', name: 'Get product detail', description: 'Fetch one product by id.', inputs: [{ key: 'id', label: 'Product id', required: true }] },
  { id: 'nutrition.forProduct', name: 'Get product nutrition', description: 'Return nutrition for one product.', inputs: [{ key: 'id', label: 'Product id', required: true }] },
  { id: 'sustainability.forProduct', name: 'Get product sustainability', description: 'Return sustainability signals for one product.', inputs: [{ key: 'id', label: 'Product id', required: true }] },
  { id: 'guava.recentScans', name: 'Get recent scans', description: 'List recent ingredient scans.', inputs: [] },
  { id: 'guava.stats', name: 'Get scan stats', description: 'Return scan statistics.', inputs: [] },
  { id: 'guava.topIngredients', name: 'Get top scanned ingredients', description: 'Return the most scanned ingredients.', inputs: [] },
];

export function getRegistryAction(id: string): RegistryAction | undefined {
  return REGISTRY_ACTIONS.find((action) => action.id === id);
}
