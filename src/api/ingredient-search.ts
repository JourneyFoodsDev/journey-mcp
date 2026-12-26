/**
 * Client-side ranking for Journey ingredient search.
 *
 * The developer API currently returns an unranked case-insensitive substring
 * match, sorted alphabetically. Short queries such as "oat" therefore surface
 * chemical names like "butanoate" ahead of oat ingredients. This module fetches
 * a larger candidate set, ranks it, and trims to the caller's limit.
 */

export const INGREDIENT_SEARCH_UPSTREAM_LIMIT = 100;
export const GET_INGREDIENT_NAME_CANDIDATES = 10;
export const GET_INGREDIENT_NUTRIENT_PROBES = 5;

export type IngredientMatchRank = 0 | 1 | 2 | 3 | 4;

const RANK_EXACT: IngredientMatchRank = 0;
const RANK_PREFIX: IngredientMatchRank = 1;
const RANK_WORD: IngredientMatchRank = 2;
const RANK_SUBSTRING: IngredientMatchRank = 3;
const RANK_NONE: IngredientMatchRank = 4;

/** Lowercase alphanumeric tokens, dropping punctuation and extra whitespace. */
export function ingredientTokens(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** Case-insensitive form that ignores punctuation and whitespace. */
export function foldIngredientText(value: string): string {
  return ingredientTokens(value).join('');
}

function swapLastToken(query: string, swap: (token: string) => string | null): string | null {
  const tokens = ingredientTokens(query);
  if (!tokens.length) return null;
  const last = tokens[tokens.length - 1];
  const next = swap(last);
  if (!next || next === last) return null;
  tokens[tokens.length - 1] = next;
  return tokens.join(' ');
}

function singularToken(token: string): string | null {
  if (token.length > 4 && token.endsWith('ies')) return `${token.slice(0, -3)}y`;
  if (token.length > 3 && token.endsWith('s') && !token.endsWith('ss')) return token.slice(0, -1);
  return null;
}

function pluralToken(token: string): string | null {
  if (token.length > 2 && token.endsWith('y') && !/[aeiou]y$/.test(token)) return `${token.slice(0, -1)}ies`;
  if (token.endsWith('s')) return null;
  return `${token}s`;
}

/** Singular or plural rewrite of the query when that variant is a different searchable term. */
export function ingredientQueryVariant(query: string): string | null {
  const trimmed = query.trim();
  if (trimmed.length < 2) return null;
  const variant = swapLastToken(trimmed, (token) => singularToken(token) ?? pluralToken(token));
  if (!variant || variant.length < 2) return null;
  if (variant.toLowerCase() === trimmed.toLowerCase()) return null;
  return variant;
}

/** Raw query plus a singular/plural variant when that extra lookup can improve recall. */
export function ingredientQueryVariants(query: string): string[] {
  const raw = query.trim();
  const variant = ingredientQueryVariant(raw);
  return variant ? [raw, variant] : [raw];
}

function tokenForms(token: string): Set<string> {
  const forms = new Set<string>([token]);
  const singular = singularToken(token);
  const plural = pluralToken(token);
  if (singular) forms.add(singular);
  if (plural) forms.add(plural);
  return forms;
}

function tokensMatch(queryToken: string, nameToken: string): boolean {
  const queryForms = tokenForms(queryToken);
  const nameForms = tokenForms(nameToken);
  for (const q of queryForms) {
    for (const n of nameForms) {
      // Word or word-prefix: "oat" matches "oat", "oats", and "oatmeal", not "butanoate".
      if (n === q || n.startsWith(q)) return true;
    }
  }
  return false;
}

function nameStartsWithQuery(nameTokens: string[], queryTokens: string[]): boolean {
  if (!queryTokens.length || nameTokens.length < queryTokens.length) {
    if (queryTokens.length === 1 && nameTokens[0]?.startsWith(queryTokens[0])) return true;
    return false;
  }
  for (let i = 0; i < queryTokens.length; i++) {
    const nameToken = nameTokens[i];
    const queryToken = queryTokens[i];
    if (!nameToken) return false;
    if (i < queryTokens.length - 1) {
      if (![...tokenForms(queryToken)].some((form) => tokenForms(nameToken).has(form))) return false;
    } else if (!tokensMatch(queryToken, nameToken) && !nameToken.startsWith(queryToken)) {
      return false;
    }
  }
  return true;
}

function hasWordBoundaryMatch(nameTokens: string[], queryTokens: string[]): boolean {
  if (!queryTokens.length || !nameTokens.length) return false;
  if (queryTokens.length === 1) return nameTokens.some((token) => tokensMatch(queryTokens[0], token));
  for (let i = 0; i <= nameTokens.length - queryTokens.length; i++) {
    if (queryTokens.every((queryToken, offset) => tokensMatch(queryToken, nameTokens[i + offset]))) return true;
  }
  return queryTokens.every((queryToken) => nameTokens.some((nameToken) => tokensMatch(queryToken, nameToken)));
}

function rankAgainst(name: string, query: string): IngredientMatchRank {
  const foldedName = foldIngredientText(name);
  const foldedQuery = foldIngredientText(query);
  if (!foldedQuery) return RANK_NONE;
  if (foldedName === foldedQuery) return RANK_EXACT;
  const nameTokens = ingredientTokens(name);
  const queryTokens = ingredientTokens(query);
  if (nameStartsWithQuery(nameTokens, queryTokens) || (foldedName.startsWith(foldedQuery) && foldedQuery.length >= 2 && nameTokens[0]?.startsWith(queryTokens[0] ?? foldedQuery))) {
    return RANK_PREFIX;
  }
  if (hasWordBoundaryMatch(nameTokens, queryTokens)) return RANK_WORD;
  if (foldedName.includes(foldedQuery) || name.toLowerCase().includes(query.trim().toLowerCase())) return RANK_SUBSTRING;
  return RANK_NONE;
}

/** Best (lowest) rank of `name` against the query and its singular/plural variant. */
export function ingredientMatchRank(name: string, query: string): IngredientMatchRank {
  let best: IngredientMatchRank = RANK_NONE;
  for (const variant of ingredientQueryVariants(query)) {
    const rank = rankAgainst(name, variant);
    if (rank < best) best = rank;
    if (best === RANK_EXACT) break;
  }
  return best;
}

export function rankIngredientCandidates<T extends { name: string }>(candidates: T[], query: string): T[] {
  return candidates
    .map((candidate, index) => ({ candidate, index, rank: ingredientMatchRank(candidate.name, query) }))
    .sort((a, b) => a.rank - b.rank || a.candidate.name.length - b.candidate.name.length || a.index - b.index)
    .map((row) => row.candidate);
}

function filledNutrient(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return value.trim() !== '';
  return false;
}

/** True when a profile or search row has at least one populated nutrient or macro value. */
export function hasPopulatedNutrients(ingredient: {
  nutrients?: Record<string, string | number | null>;
  nutrition_per_100g?: Record<string, number | null>;
}): boolean {
  if (ingredient.nutrients && Object.values(ingredient.nutrients).some(filledNutrient)) return true;
  if (ingredient.nutrition_per_100g && Object.values(ingredient.nutrition_per_100g).some(filledNutrient)) return true;
  return false;
}

/** Map blank nutrient strings to null so empty upstream values match the schema's nulls. */
export function normalizeNutrientValue(value: string | number | null): string | number | null {
  if (typeof value === 'string' && value.trim() === '') return null;
  return value;
}
