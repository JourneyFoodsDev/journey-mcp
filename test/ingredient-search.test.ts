import { describe, expect, it } from 'vitest';
import {
  foldIngredientText,
  hasPopulatedNutrients,
  ingredientMatchRank,
  ingredientQueryVariant,
  ingredientQueryVariants,
  normalizeNutrientValue,
  rankIngredientCandidates,
} from '../src/api/ingredient-search.js';
import { RestJourneyData } from '../src/api/rest-adapter.js';
import { loadConfig } from '../src/config.js';
import { silentLogger } from '../src/logger.js';
import { connect, MockData } from './helpers.js';
import type { Ingredient } from '../src/api/types.js';

const oatCatalog = [
  { id: 'chem-1', name: '(+/-)-Ethyl 3-Mercapto-2-Methylbutanoate' },
  { id: 'chem-2', name: 'Ethyl hexanoate' },
  { id: 'chem-3', name: 'Methyl benzoate' },
  { id: 'chem-4', name: 'Butyl butanoate' },
  { id: 'oat-empty', name: 'Oats', protein: '', energy: '' },
  { id: 'oat-flour', name: 'Oat flour', protein: 13.2, energy: 404 },
  { id: 'oat-rolled', name: 'Rolled oats', protein: 13.5, energy: 379 },
  { id: 'oat-bran', name: 'Cereal (with oat bran)', protein: 10.1, energy: 360 },
  { id: 'oat-instant', name: '100% organic whole grain instant oats.', protein: '', energy: '' },
  { id: 'oatmeal', name: 'Oatmeal', protein: 11.0, energy: 370 },
];

function mockFetch(handler: (url: URL) => unknown) {
  return (async (input: URL | string) => {
    const url = new URL(String(input));
    const body = handler(url);
    if (body === undefined) return new Response('{"error":"nf"}', { status: 404 });
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
}

const env = {
  JOURNEY_API_BASE_URL: 'https://dev.example.test',
  JOURNEY_API_KEY: 'test-key-not-real',
};

describe('ingredient query variants', () => {
  it('rewrites oat/oats and keeps multi-word last tokens', () => {
    expect(ingredientQueryVariant('oat')).toBe('oats');
    expect(ingredientQueryVariant('oats')).toBe('oat');
    expect(ingredientQueryVariant('rolled oats')).toBe('rolled oat');
    expect(ingredientQueryVariants('mango')).toEqual(['mango', 'mangos']);
    expect(ingredientQueryVariant('ss')).toBeNull();
  });

  it('folds punctuation and whitespace for exact comparison', () => {
    expect(foldIngredientText('Oats.')).toBe('oats');
    expect(foldIngredientText('  Pea-Protein ')).toBe('peaprotein');
  });
});

describe('ingredient relevance ranking', () => {
  it('ranks exact, prefix, word-boundary, then substring-only matches', () => {
    expect(ingredientMatchRank('Oats', 'oats')).toBe(0);
    expect(ingredientMatchRank('Oat flour', 'oat')).toBe(1);
    expect(ingredientMatchRank('Oatmeal', 'oat')).toBe(1);
    expect(ingredientMatchRank('Rolled oats', 'oat')).toBe(2);
    expect(ingredientMatchRank('Cereal (with oat bran)', 'oat')).toBe(2);
    expect(ingredientMatchRank('(+/-)-Ethyl 3-Mercapto-2-Methylbutanoate', 'oat')).toBe(3);
    expect(ingredientMatchRank('Ethyl hexanoate', 'oat')).toBe(3);
    expect(ingredientMatchRank('Methyl benzoate', 'oat')).toBe(3);
  });

  it('treats oat and oats as the same word for ranking', () => {
    expect(ingredientMatchRank('Oats', 'oat')).toBeLessThan(3);
    expect(ingredientMatchRank('Oat flour', 'oats')).toBeLessThan(3);
    expect(ingredientMatchRank('Rolled oats', 'oats')).toBe(2);
  });

  it('puts oat ingredients ahead of butanoate substring hits', () => {
    const ranked = rankIngredientCandidates(oatCatalog, 'oat').map((row) => row.name);
    expect(ranked.slice(0, 5)).toEqual(['Oats', 'Oatmeal', 'Oat flour', 'Rolled oats', 'Cereal (with oat bran)']);
    expect(ranked.slice(0, 5).every((name) => /oat/i.test(name))).toBe(true);
    expect(ranked.at(-1)).toMatch(/butanoate|hexanoate|benzoate/i);
    expect(ranked.findIndex((name) => /butanoate/i.test(name))).toBeGreaterThan(ranked.findIndex((name) => name === 'Rolled oats'));
  });
});

describe('nutrient helpers', () => {
  it('treats empty strings as unpopulated and keeps numeric zero', () => {
    expect(hasPopulatedNutrients({ nutrients: { protein: '', fat: '', energy: '' } })).toBe(false);
    expect(hasPopulatedNutrients({ nutrients: { protein: null, fat: null } })).toBe(false);
    expect(hasPopulatedNutrients({ nutrition_per_100g: { protein: null, energy: null } })).toBe(false);
    expect(hasPopulatedNutrients({ nutrients: { protein: '12.4' } })).toBe(true);
    expect(hasPopulatedNutrients({ nutrition_per_100g: { protein: 0 } })).toBe(true);
  });

  it('normalizes blank nutrient strings to null', () => {
    expect(normalizeNutrientValue('')).toBeNull();
    expect(normalizeNutrientValue('  ')).toBeNull();
    expect(normalizeNutrientValue('232.4')).toBe('232.4');
    expect(normalizeNutrientValue(0)).toBe(0);
    expect(normalizeNutrientValue(null)).toBeNull();
  });
});

describe('searchIngredients re-ranking', () => {
  it('fetches a large upstream candidate set, queries the plural variant, and trims after ranking', async () => {
    const seen: URL[] = [];
    const d = new RestJourneyData(loadConfig(env), silentLogger, mockFetch((url) => {
      seen.push(url);
      if (url.pathname !== '/ingredients/search') return undefined;
      const q = url.searchParams.get('q');
      if (q === 'oat' || q === 'oats') return oatCatalog;
      return [];
    }));
    const rows = await d.searchIngredients('oat', 3, {});
    expect(seen.length).toBe(2);
    expect(seen.every((url) => url.searchParams.get('limit') === '100')).toBe(true);
    expect(seen.map((url) => url.searchParams.get('q')).sort()).toEqual(['oat', 'oats']);
    expect(rows.map((row) => row.name)).toEqual(['Oats', 'Oatmeal', 'Oat flour']);
    expect(rows.some((row) => /butanoate/i.test(row.name))).toBe(false);
  });

  it('uses the singular variant so oats still recalls oat flour', async () => {
    const seen: string[] = [];
    const d = new RestJourneyData(loadConfig(env), silentLogger, mockFetch((url) => {
      if (url.pathname !== '/ingredients/search') return undefined;
      const q = url.searchParams.get('q') ?? '';
      seen.push(q);
      if (q === 'oats') return [{ id: 'oat-empty', name: 'Oats' }];
      if (q === 'oat') return [{ id: 'oat-flour', name: 'Oat flour' }, { id: 'chem-1', name: 'Ethyl butanoate' }];
      return [];
    }));
    const rows = await d.searchIngredients('oats', 5, {});
    expect(seen.sort()).toEqual(['oat', 'oats']);
    expect(rows.map((row) => row.name)).toEqual(['Oats', 'Oat flour', 'Ethyl butanoate']);
  });

  it('still returns substring matches when they are the only hits, ranked last behind word matches', async () => {
    const d = new RestJourneyData(loadConfig(env), silentLogger, mockFetch((url) => {
      if (url.pathname !== '/ingredients/search') return undefined;
      return oatCatalog;
    }));
    const rows = await d.searchIngredients('oat', 10, {});
    const names = rows.map((row) => row.name);
    const firstSubstring = names.findIndex((name) => /butanoate|hexanoate|benzoate/i.test(name));
    expect(names.slice(0, 6)).toEqual(['Oats', 'Oatmeal', 'Oat flour', 'Rolled oats', 'Cereal (with oat bran)', '100% organic whole grain instant oats.']);
    expect(firstSubstring).toBeGreaterThan(names.findIndex((name) => name === '100% organic whole grain instant oats.'));
    expect(names.slice(firstSubstring).every((name) => /butanoate|hexanoate|benzoate/i.test(name))).toBe(true);
  });
});

describe('get_ingredient name lookup prefers populated nutrients', () => {
  it('normalizes empty nutrient strings to null on the profile', async () => {
    const d = new RestJourneyData(loadConfig(env), silentLogger, mockFetch((url) => {
      if (url.pathname === '/ingredients/empty') return { id: 'empty', name: 'Instant oats', protein: '' };
      if (url.pathname === '/nutrients/empty') return { id: 'empty', protein: '', fat: '', energy: '' };
      if (url.pathname === '/allergens/empty') return { allergens_flat: [] };
      return undefined;
    }));
    const ing = await d.getIngredient('empty', {});
    expect(ing?.nutrients).toEqual({ protein: null, fat: null, energy: null });
    expect(ing?.nutrition_per_100g).toEqual({ protein: null });
  });

  it('skips the empty-nutrient oats record and returns a ranked match with nutrients', async () => {
    const profiles: Record<string, { ingredient: Record<string, unknown>; nutrients: Record<string, unknown> }> = {
      'oat-empty': {
        ingredient: { id: 'oat-empty', name: 'Oats', protein: '', energy: '' },
        nutrients: { id: 'oat-empty', protein: '', fat: '', carbs: '', energy: '' },
      },
      'oat-flour': {
        ingredient: { id: 'oat-flour', name: 'Oat flour', protein: 13.2, energy: 404 },
        nutrients: { id: 'oat-flour', protein: '13.2', fat: '6.5', energy: '404' },
      },
      oatmeal: {
        ingredient: { id: 'oatmeal', name: 'Oatmeal', protein: 11, energy: 370 },
        nutrients: { id: 'oatmeal', protein: '11.0', energy: '370' },
      },
    };
    const d = new RestJourneyData(loadConfig(env), silentLogger, mockFetch((url) => {
      if (url.pathname === '/ingredients/search') return oatCatalog;
      const id = url.pathname.split('/').pop()!;
      if (url.pathname.startsWith('/ingredients/')) return profiles[id]?.ingredient ?? { id, name: id, protein: 1 };
      if (url.pathname.startsWith('/nutrients/')) return profiles[id]?.nutrients ?? { id, protein: '1' };
      if (url.pathname.startsWith('/allergens/')) return { allergens_flat: [] };
      return undefined;
    }));

    class RankedData extends MockData {
      constructor() {
        super(0, 0);
      }
      override async searchIngredients(q: string, limit: number) {
        return d.searchIngredients(q, limit, {});
      }
      override async getIngredient(id: string) {
        return d.getIngredient(id, {});
      }
    }

    const { call } = await connect({ data: new RankedData() });
    const r = await call('get_ingredient', { name: 'oats' });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent.matched_by).toBe('name');
    expect(r.structuredContent.ingredient.id).toBe('oatmeal');
    expect(r.structuredContent.ingredient.name).toBe('Oatmeal');
    expect(r.structuredContent.ingredient.nutrients.protein).toBe('11.0');
    expect(hasPopulatedNutrients(r.structuredContent.ingredient)).toBe(true);
  });

  it('falls back to the top ranked match when no probed candidate has nutrients', async () => {
    const empty = (id: string, name: string): Ingredient => ({
      id,
      name,
      nutrition_per_100g: { protein: null, energy: null },
      nutrients: { protein: null, energy: null },
    });
    const data = new MockData(0, 0);
    data.searchIngredients = async () => [empty('a', 'Oats'), empty('b', 'Oat flour')];
    data.getIngredient = async (id: string) => empty(id, id === 'a' ? 'Oats' : 'Oat flour');
    const { call } = await connect({ data });
    const r = await call('get_ingredient', { name: 'oats' });
    expect(r.structuredContent.ingredient.id).toBe('a');
  });
});
