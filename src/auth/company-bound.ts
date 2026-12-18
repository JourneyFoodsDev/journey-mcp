import type { Credential, Ingredient, JourneyData, LabLookupOptions, LabResult, Price, PriceForecast, PriceSeriesSummary, Product, ProductQuery, ProductSummary, Supplier, SupplierQuery } from '../api/types.js';

/**
 * An agent sees the shared Journey catalog plus its own company's records.
 * Products and company-owned lab subjects that are not this company's are dropped.
 * A record with no company id is dropped too, so a missing owner never becomes a leak.
 */
export class CompanyBoundData implements JourneyData {
  constructor(private readonly inner: JourneyData, private readonly companyId: string) {}

  searchSuppliers(q: SupplierQuery, cred: Credential): Promise<Supplier[]> {
    return this.inner.searchSuppliers(q, cred);
  }
  getSupplier(id: string, cred: Credential): Promise<Supplier | null> {
    return this.inner.getSupplier(id, cred);
  }
  searchIngredients(q: string, limit: number, cred: Credential): Promise<Ingredient[]> {
    return this.inner.searchIngredients(q, limit, cred);
  }
  getIngredient(id: string, cred: Credential) {
    return this.inner.getIngredient(id, cred);
  }
  getIngredientPrice(ingredient: string, days: number, cred: Credential): Promise<Price | null> {
    return this.inner.getIngredientPrice(ingredient, days, cred);
  }
  listPriceSeries(cred: Credential): Promise<PriceSeriesSummary[]> {
    return this.inner.listPriceSeries(cred);
  }
  getPriceForecast(symbol: string, days: number, cred: Credential): Promise<PriceForecast | null> {
    return this.inner.getPriceForecast(symbol, days, cred);
  }

  async searchProducts(q: ProductQuery, cred: Credential): Promise<{ products: ProductSummary[]; total: number | null }> {
    const result = await this.inner.searchProducts(q, cred);
    const products = result.products.filter((p) => p.company_id === this.companyId);
    return { products, total: products.length };
  }

  async getProduct(id: string, cred: Credential): Promise<Product | null> {
    const product = await this.inner.getProduct(id, cred);
    if (!product || product.company_id !== this.companyId) return null;
    return product;
  }

  async verifyLabResult(subject: string, resultId: string | undefined, cred: Credential, opts?: LabLookupOptions): Promise<LabResult> {
    const subjectType = opts?.subjectType ?? 'ingredient';
    if (subjectType === 'company' && subject !== this.companyId) return hidden(subject, 'company');
    if (subjectType === 'product') {
      const product = await this.inner.getProduct(subject, cred);
      if (!product || product.company_id !== this.companyId) return hidden(subject, 'product');
    }
    const result = await this.inner.verifyLabResult(subject, resultId, cred, opts);
    const owner = result.company_id;
    if (owner && owner !== this.companyId) return hidden(subject, subjectType);
    if (!owner) return result;
    const { company_id: _company, ...rest } = result;
    return rest;
  }

  available(feature: 'ingredients' | 'labs' | 'products' | 'prices' | 'suppliers', cred: Credential): boolean {
    return this.inner.available?.(feature, cred) ?? true;
  }
}

function hidden(subject: string, subjectType: LabResult['subject_type']): LabResult {
  return { verified: false, subject, subject_type: subjectType, status: 'none' };
}
