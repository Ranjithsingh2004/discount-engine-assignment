/**
 * catalogue.js
 *
 * The catalogue is the master list of brands, platforms and products that can
 * be sold, whether or not they are in today's cart (think of a product
 * information system). Rules are checked against it when they are written:
 *
 *   - a rule for something in the catalogue is valid even if no cart item
 *     matches yet. It waits, and applies automatically once such an item is in
 *     the cart (the engine matches at checkout time, like catalogue price rules
 *     in commerce platforms);
 *   - a rule for something NOT in the catalogue is held back: the user picks a
 *     suggested spelling or adds the new entry first. A typo can't silently
 *     become a rule that never applies.
 *
 * Name matching is done here, deterministically, not by the LLM: the model
 * only extracts the name the user wrote.
 *
 * Pure functions; the catalogue is a plain array of CatalogueEntry (models.js).
 */

import { normalizeCatalogueEntry } from './models.js'
import { ruleMatchesItem } from './discountEngine.js'

/** "  Natura   CASA " → "natura casa" (case, spacing and punctuation don't matter) */
export function nameKey(name) {
  return String(name ?? '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
}

function editDistance(a, b) {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]
    prev[0] = i
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j]
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1))
      diag = up
    }
  }
  return prev[b.length]
}

export function entriesOfKind(catalogue, kind) {
  return catalogue.filter((e) => e.kind === kind)
}

/**
 * Finds a catalogue entry by kind and name.
 * Returns { match: CatalogueEntry | null, suggestions: string[] }.
 * Suggestions are close spellings (small typos, or one name containing the other).
 */
export function resolveEntity(catalogue, kind, name) {
  const key = nameKey(name)
  const candidates = entriesOfKind(catalogue, kind)
  const match = candidates.find((e) => nameKey(e.name) === key) ?? null
  if (match || !key) return { match, suggestions: [] }

  const suggestions = candidates
    .map((e) => {
      const other = nameKey(e.name)
      const distance = editDistance(key, other)
      const allowed = Math.max(1, Math.floor(Math.max(key.length, other.length) * 0.3))
      const contains = key.length >= 3 && other.length >= 3 && (other.includes(key) || key.includes(other))
      return { name: e.name, distance, close: distance <= allowed || contains }
    })
    .filter((c) => c.close)
    .sort((a, b) => a.distance - b.distance)
    .slice(0, 3)
    .map((c) => c.name)

  return { match: null, suggestions }
}

/**
 * Checks what a rule refers to.
 *   { status: 'ok', canonical }             found (canonical = catalogue spelling), or a cart rule
 *   { status: 'unknown', suggestions }      brand / platform / product not in the catalogue
 *   { status: 'unchecked' }                 no catalogue loaded: nothing to check against
 */
export function checkRuleReferences(rule, catalogue) {
  if (rule.scope === 'cart') return { status: 'ok', canonical: null }
  if (!catalogue || catalogue.length === 0) return { status: 'unchecked' }
  const { match, suggestions } = resolveEntity(catalogue, rule.scope, rule.appliesTo)
  return match ? { status: 'ok', canonical: match.name } : { status: 'unknown', suggestions }
}

/** How many cart items a brand / platform / product rule matches right now. */
export function cartMatches(rule, cartItems) {
  if (rule.scope === 'cart') return null
  return cartItems.filter((item) => ruleMatchesItem(item, rule)).length
}

/**
 * Validates new entries against the existing catalogue.
 * Returns { added, existing, errors }:
 *   added     entries to append (validated, product brands in catalogue spelling)
 *   existing  names that are already in the catalogue (not an error)
 *   errors    one message per entry that can't be added
 * A product's brand must already be in the catalogue or be added in the same batch.
 */
export function mergeCatalogue(catalogue, rawEntries) {
  const added = []
  const existing = []
  const errors = []
  const all = () => [...catalogue, ...added]

  // Brands and platforms first, so a product can name a brand added in the same batch.
  const order = { brand: 0, platform: 1, product: 2 }
  const sorted = [...rawEntries].sort((a, b) => (order[a?.kind] ?? 3) - (order[b?.kind] ?? 3))

  for (const raw of sorted) {
    const { entry, errors: entryErrors } = normalizeCatalogueEntry(raw)
    if (!entry) {
      errors.push(`${raw?.name || 'Entry'}: ${entryErrors.join('; ')}`)
      continue
    }
    if (resolveEntity(all(), entry.kind, entry.name).match) {
      existing.push(entry.name)
      continue
    }
    if (entry.kind === 'product') {
      const brand = resolveEntity(all(), 'brand', entry.brand)
      if (!brand.match) {
        const hint = brand.suggestions.length ? ` Did you mean ${brand.suggestions.join(' or ')}?` : ''
        errors.push(`${entry.name}: brand "${entry.brand}" is not in the catalogue. Add the brand first.${hint}`)
        continue
      }
      entry.brand = brand.match.name
    }
    added.push(entry)
  }

  return { added, existing, errors }
}

/** Unique, sorted names of one kind, for display and for the LLM's hints. */
export function catalogueNames(catalogue, kind) {
  return [...new Set(entriesOfKind(catalogue, kind).map((e) => e.name))].sort((a, b) => a.localeCompare(b))
}
