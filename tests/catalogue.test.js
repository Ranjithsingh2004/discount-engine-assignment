import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { parseCatalogueCSV, parseRulesCSV, parseCartCSV } from '../src/inputs/csv.js'
import { normalizeCatalogueEntry, normalizeRule } from '../src/engine/models.js'
import { resolveEntity, checkRuleReferences, mergeCatalogue, cartMatches, nameKey } from '../src/engine/catalogue.js'
import { calculateCart, applyDiscounts } from '../src/engine/discountEngine.js'

const read = (name) => readFileSync(new URL(`../sample-data/${name}`, import.meta.url), 'utf8')
const catalogue = parseCatalogueCSV(read('catalogue.csv')).data
const rules = parseRulesCSV(read('rules.csv')).data
const cart = parseCartCSV(read('cart.csv')).data

const appleRule = { ruleId: 'RULE-05', scope: 'brand', appliesTo: 'Apple', type: 'percentage', value: 20, stackable: false, minCartValue: null }

describe('catalogue entries and catalogue.csv', () => {
  it('loads the sample catalogue without errors', () => {
    const { data, errors } = parseCatalogueCSV(read('catalogue.csv'))
    expect(errors).toEqual([])
    expect(data.filter((e) => e.kind === 'brand').map((e) => e.name)).toEqual(['Natura Casa', 'LivSpace Pro', 'Nordic Basics', 'Apple'])
    expect(data.filter((e) => e.kind === 'product')).toHaveLength(8)
  })

  it('validates a single entry', () => {
    expect(normalizeCatalogueEntry({ kind: 'Brand', name: '  Apple  ' }).entry).toEqual({ kind: 'brand', name: 'Apple', brand: null })
    expect(normalizeCatalogueEntry({ kind: 'product', name: 'iPhone 17' }).errors).toEqual(['a product needs the brand it belongs to'])
    expect(normalizeCatalogueEntry({ kind: 'category', name: 'Phones' }).errors[0]).toMatch(/kind must be one of/)
  })

  it('reports duplicates and products whose brand is missing', () => {
    const { errors } = parseCatalogueCSV('kind,name,brand\nbrand,Apple,\nbrand, APPLE ,\nproduct,Galaxy S25,Samsung')
    expect(errors).toEqual([
      'APPLE: listed more than once — duplicate skipped',
      'Galaxy S25: brand "Samsung" is not in the catalogue. Add the brand first.',
    ])
  })
})

describe('resolving names against the catalogue', () => {
  it('ignores case, spacing and punctuation', () => {
    expect(nameKey('  Natura   CASA. ')).toBe('natura casa')
    expect(resolveEntity(catalogue, 'brand', 'apple').match.name).toBe('Apple')
    expect(resolveEntity(catalogue, 'product', 'iphone 16').match.name).toBe('iPhone 16')
  })

  it('suggests close spellings for typos instead of guessing', () => {
    expect(resolveEntity(catalogue, 'platform', 'Flipkrt')).toEqual({ match: null, suggestions: ['Flipkart'] })
    expect(resolveEntity(catalogue, 'brand', 'Natura')).toEqual({ match: null, suggestions: ['Natura Casa'] })
  })

  it('gives no suggestions for something genuinely new', () => {
    expect(resolveEntity(catalogue, 'brand', 'Samsung')).toEqual({ match: null, suggestions: [] })
  })

  it('checks what a rule refers to', () => {
    expect(checkRuleReferences(appleRule, catalogue)).toEqual({ status: 'ok', canonical: 'Apple' })
    expect(checkRuleReferences({ ...appleRule, appliesTo: 'Samsung' }, catalogue)).toEqual({ status: 'unknown', suggestions: [] })
    expect(checkRuleReferences({ ...appleRule, scope: 'cart', appliesTo: null }, catalogue).status).toBe('ok')
    expect(checkRuleReferences(appleRule, []).status).toBe('unchecked')
  })
})

describe('adding entries', () => {
  it('adds new entries, skips existing ones, and lets a product use a brand added in the same batch', () => {
    const { added, existing, errors } = mergeCatalogue(catalogue, [
      { kind: 'product', name: 'Galaxy S25', brand: 'samsung' },
      { kind: 'brand', name: 'Samsung' },
      { kind: 'platform', name: 'flipkart' },
    ])
    expect(added).toEqual([
      { kind: 'brand', name: 'Samsung', brand: null },
      { kind: 'product', name: 'Galaxy S25', brand: 'Samsung' },
    ])
    expect(existing).toEqual(['flipkart'])
    expect(errors).toEqual([])
  })

  it('refuses a product whose brand is not in the catalogue, with a suggestion', () => {
    const { added, errors } = mergeCatalogue(catalogue, [{ kind: 'product', name: 'Watch', brand: 'Aple' }])
    expect(added).toEqual([])
    expect(errors[0]).toMatch(/brand "Aple" is not in the catalogue.*Did you mean Apple\?/)
  })
})

describe('rules for things not yet in the cart', () => {
  it('a rule for a catalogue brand waits without changing today\'s cart', () => {
    expect(cartMatches(appleRule, cart)).toBe(0)
    expect(calculateCart(cart, [...rules, appleRule]).total).toBe(5339)
  })

  it('applies automatically once a matching item is in the cart', () => {
    const iphone = { itemId: 'ITEM-07', product: 'iPhone 16', brand: 'Apple', platform: 'Amazon India', basePrice: 79900 }
    const result = applyDiscounts(iphone, [...rules, appleRule])
    // 20% Apple (Rs.15,980) beats 15% Amazon India (Rs.11,985)
    expect(result.appliedRules).toEqual(['RULE-05'])
    expect(result.finalPrice).toBe(63920)
    expect(result.reasoning).toBe('Apple offer: 20% off — better than Amazon India offer: 15% off')
  })
})

describe('product-scope rules', () => {
  it('validates and matches a single product', () => {
    const { rule } = normalizeRule({ ruleId: 'R', scope: 'product', appliesTo: 'Cushion Cover', type: 'flat', value: 300, stackable: false })
    expect(rule.scope).toBe('product')
    const [cushion, bedsheet] = calculateCart(cart, [...rules, rule]).items
    // Rs.300 product offer beats 15% Amazon India (Rs.195) and Rs.150 Natura Casa
    expect(cushion.finalPrice).toBe(999)
    expect(cushion.reasoning).toMatch(/^Cushion Cover offer: Rs\.300 off/)
    expect(bedsheet.finalPrice).toBe(629)
  })

  it('still requires a name', () => {
    expect(normalizeRule({ ruleId: 'R', scope: 'product', type: 'flat', value: 5, stackable: false }).errors[0]).toMatch(/needs the product name/)
  })
})

// ── Natural-language path with a catalogue ─────────────────────────────────
import { interpretRuleParse, checkRule } from '../src/inputs/naturalLanguage.js'
import { buildUserMessage, handleParseRule } from '../server/parseRule.js'
import { vi } from 'vitest'

const llmRule = (rule) => ({ intent: 'add_rule', status: 'ok', rule: { stackable: false, min_cart_value: null, ...rule }, catalogue_entries: [], missing: [], assumptions: [], message: '' })
const llmCatalogue = (entries) => ({ intent: 'add_catalogue_entries', status: 'ok', rule: null, catalogue_entries: entries, missing: [], assumptions: [], message: '' })
const ctx = (text) => ({ text, rules, cartItems: cart, catalogue })

describe('plain-English rules checked against the catalogue', () => {
  it('"Add 20% discount on apple products" is a valid rule that waits for Apple items', () => {
    const out = interpretRuleParse(llmRule({ scope: 'brand', applies_to: 'apple', type: 'percentage', value: 20 }), ctx('Add 20% discount on apple products'))
    expect(out.kind).toBe('ready')
    expect(out.rule.appliesTo).toBe('Apple') // catalogue spelling, decided in code
    expect(out.warnings).toEqual([])
    expect(out.notes[0]).toMatch(/^No Apple items are in the cart yet\. Apple is in the catalogue/)
  })

  it('a brand that is not in the catalogue is held back, not added', () => {
    const out = interpretRuleParse(llmRule({ scope: 'brand', applies_to: 'Samsung', type: 'percentage', value: 15 }), ctx('15% off Samsung'))
    expect(out).toMatchObject({ kind: 'unknown_entity', entity: { kind: 'brand', name: 'Samsung' }, suggestions: [] })
  })

  it('a typo gets a suggestion, and picking it produces a ready rule', () => {
    const out = interpretRuleParse(llmRule({ scope: 'platform', applies_to: 'Flipkrt', type: 'percentage', value: 15 }), ctx('15% off Flipkrt items'))
    expect(out).toMatchObject({ kind: 'unknown_entity', suggestions: ['Flipkart'] })
    const fixed = checkRule({ ...out.rule, appliesTo: out.suggestions[0] }, ctx('15% off Flipkrt items'))
    expect(fixed.kind).toBe('ready')
    expect(fixed.notes).toEqual([]) // Flipkart items are in the cart
  })

  it('after adding the missing brand, the same rule becomes ready', () => {
    const out = interpretRuleParse(llmRule({ scope: 'brand', applies_to: 'Samsung', type: 'flat', value: 500 }), ctx('Rs.500 off Samsung'))
    const { added } = mergeCatalogue(catalogue, [{ kind: 'brand', name: out.entity.name }])
    const again = checkRule(out.rule, { ...ctx('Rs.500 off Samsung'), catalogue: [...catalogue, ...added] })
    expect(again.kind).toBe('ready')
    expect(again.rule.appliesTo).toBe('Samsung')
  })

  it('a product rule resolves against catalogue products', () => {
    const out = interpretRuleParse(llmRule({ scope: 'product', applies_to: 'iphone 16', type: 'percentage', value: 10 }), ctx('10% off the iPhone 16'))
    expect(out.kind).toBe('ready')
    expect(out.rule).toMatchObject({ scope: 'product', appliesTo: 'iPhone 16' })
    expect(out.readback).toBe('10% off every iPhone 16. Competes with other non-stackable offers; the customer gets whichever saves more.')
  })

  it('without a catalogue, behaves as before (warning instead of a check)', () => {
    const out = interpretRuleParse(llmRule({ scope: 'brand', applies_to: 'Apple', type: 'percentage', value: 20 }), { ...ctx('20% off Apple'), catalogue: [] })
    expect(out.kind).toBe('ready')
    expect(out.warnings[0]).toMatch(/No item in the current cart has brand "Apple"/)
    expect(out.notes).toEqual([])
  })
})

describe('plain-English catalogue additions (same schema, same validator)', () => {
  it('adds a new brand and a product for it in one instruction', () => {
    const out = interpretRuleParse(
      llmCatalogue([{ kind: 'product', name: 'Galaxy S25', brand: 'Samsung' }, { kind: 'brand', name: 'Samsung', brand: null }]),
      ctx('We now sell the Galaxy S25 by Samsung')
    )
    expect(out.kind).toBe('catalogue')
    expect(out.added.map((e) => `${e.kind}:${e.name}`)).toEqual(['brand:Samsung', 'product:Galaxy S25'])
  })

  it('reports entries that already exist instead of duplicating them', () => {
    const out = interpretRuleParse(llmCatalogue([{ kind: 'brand', name: 'apple', brand: null }]), ctx('Add Apple as a brand'))
    expect(out).toMatchObject({ kind: 'catalogue', added: [], existing: ['apple'] })
  })

  it('rejects a product whose brand is unknown, through the same validator as catalogue.csv', () => {
    const out = interpretRuleParse(llmCatalogue([{ kind: 'product', name: 'Pixel 9', brand: 'Google' }]), ctx('Add Pixel 9 by Google'))
    expect(out.kind).toBe('invalid')
    expect(out.errors[0]).toMatch(/brand "Google" is not in the catalogue/)
  })
})

describe('server request with catalogue hints', () => {
  it('lists catalogue products with their brand for the model', () => {
    expect(buildUserMessage('x', ['Apple'], ['Noon'], ['iPhone 16 (Apple)'])).toContain('Catalogue products: iPhone 16 (Apple)')
  })

  it('accepts a catalogue reply that matches the schema', async () => {
    const reply = llmCatalogue([{ kind: 'brand', name: 'Samsung', brand: null }])
    const fetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }] }) })
    const out = await handleParseRule({ text: 'Add Samsung as a brand', products: [{ name: 'iPhone 16', brand: 'Apple' }] }, { GEMINI_API_KEY: 'k' }, { fetch })
    expect(out.status).toBe(200)
    expect(out.body.result.intent).toBe('add_catalogue_entries')
    expect(JSON.parse(fetch.mock.calls[0][1].body).messages[1].content).toContain('Catalogue products: iPhone 16 (Apple)')
  })
})

describe('provider overload', () => {
  const env = { GEMINI_API_KEY: 'k' }
  const good = { ok: true, status: 200, json: async () => ({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(llmCatalogue([{ kind: 'brand', name: 'Samsung', brand: null }])) } }] }) }
  const busy = { ok: false, status: 503, json: async () => [{ error: { message: 'high demand' } }] }
  const quiet = () => [vi.spyOn(console, 'warn').mockImplementation(() => {}), vi.spyOn(console, 'error').mockImplementation(() => {})]

  it('retries once on a temporary 503 and succeeds', async () => {
    const spies = quiet()
    const fetch = vi.fn().mockResolvedValueOnce(busy).mockResolvedValueOnce(good)
    const out = await handleParseRule({ text: 'Add Samsung as a brand' }, env, { fetch, wait: async () => {} })
    spies.forEach((s) => s.mockRestore())
    expect(out.status).toBe(200)
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('gives a clear message if the provider is still busy, and never retries a quota error', async () => {
    const spies = quiet()
    const stillBusy = vi.fn().mockResolvedValue(busy)
    expect((await handleParseRule({ text: 'abc' }, env, { fetch: stillBusy, wait: async () => {} })).body.error).toBe('llm_busy')
    expect(stillBusy).toHaveBeenCalledTimes(2)
    const quota = vi.fn().mockResolvedValue({ ok: false, status: 429, json: async () => ({}) })
    expect((await handleParseRule({ text: 'abc' }, env, { fetch: quota })).body.error).toBe('llm_rate_limited')
    expect(quota).toHaveBeenCalledTimes(1)
    spies.forEach((s) => s.mockRestore())
  })
})
