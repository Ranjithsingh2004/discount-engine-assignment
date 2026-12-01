/**
 * naturalLanguage.js — natural-language input adapter (browser side)
 *
 * One text box, one forced JSON schema, two intents:
 *   "add_rule"               → a discount rule
 *   "add_catalogue_entries"  → brands / platforms / products for the catalogue
 *
 * Flow:  text ──► POST /api/parse-rule (LLM, structured output)
 *             ──► interpretRuleParse(): validate with the same functions every
 *                 other input uses (normalizeRule, mergeCatalogue), then check
 *                 the rule's brand / platform / product against the catalogue
 *             ──► confirmation card ──► user confirms ──► rules or catalogue
 *
 * The LLM output is untrusted input, and the LLM does not decide whether a
 * name exists: the catalogue lookup in engine/catalogue.js does.
 */

import { normalizeRule, nextRuleId } from '../engine/models.js'
import { describeRule, formatRs } from '../engine/copy.js'
import { checkRuleReferences, cartMatches, mergeCatalogue } from '../engine/catalogue.js'

export class RuleParseError extends Error {
  constructor(message, code) {
    super(message)
    this.code = code
  }
}

/**
 * Calls the server-side parser. Resolves to the raw LLM result; throws RuleParseError on transport problems.
 * names: { brands: string[], platforms: string[], products: { name, brand }[] } — hints for spelling.
 */
export async function requestRuleParse(text, { brands = [], platforms = [], products = [] } = {}, { fetchImpl = fetch, signal } = {}) {
  let response
  try {
    response = await fetchImpl('/api/parse-rule', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, brands, platforms, products }),
      signal,
    })
  } catch (error) {
    if (error?.name === 'AbortError') throw error
    throw new RuleParseError('Could not reach the rule parser. Check your connection and try again.', 'network')
  }

  let body = null
  try {
    body = await response.json()
  } catch {
    // fall through: a non-JSON body (e.g. a platform error page) is handled below
  }

  if (!response.ok) {
    throw new RuleParseError(body?.message || `The rule parser failed (HTTP ${response.status}).`, body?.error || 'http')
  }
  if (!body || typeof body.result !== 'object' || body.result === null) {
    throw new RuleParseError('The rule parser returned an empty response. Try again.', 'empty')
  }
  return body.result
}

/** All numbers written in the text, with "5k" read as 5000 and "1,299" as 1299. */
export function numbersInText(text) {
  const found = []
  for (const m of text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|lakh)?\b/gi)) {
    let n = parseFloat(m[1].replace(/,/g, ''))
    const unit = (m[2] || '').toLowerCase()
    if (unit === 'k' || unit === 'thousand') n *= 1000
    if (unit === 'lakh') n *= 100000
    if (Number.isFinite(n)) found.push(n)
  }
  return found
}

/**
 * Turns the raw LLM result into one of:
 *   { kind: 'ready',          rule, readback, assumptions, warnings, notes }
 *   { kind: 'unknown_entity', rule, entity: { kind, name }, suggestions, assumptions }
 *   { kind: 'catalogue',      added, existing, errors, assumptions }
 *   { kind: 'clarify',        message, missing }
 *   { kind: 'unsupported',    message }
 *   { kind: 'invalid',        message, errors }
 *
 * @param result   raw object from requestRuleParse()
 * @param context  { text, rules, cartItems, catalogue } — current state
 */
export function interpretRuleParse(result, { text = '', rules = [], cartItems = [], catalogue = [] } = {}) {
  const status = result?.status
  const assumptions = Array.isArray(result?.assumptions) ? result.assumptions.filter(nonEmpty) : []

  if (status === 'needs_clarification') {
    const missing = Array.isArray(result.missing) ? result.missing : []
    return {
      kind: 'clarify',
      missing,
      message:
        nonEmpty(result.message) ||
        `That is missing ${missing.length ? missing.join(', ').replace(/_/g, ' ') : 'some details'}. Try something like "10% off if the cart total is above Rs.5,000".`,
    }
  }

  if (status === 'unsupported') {
    return {
      kind: 'unsupported',
      message: nonEmpty(result.message) || 'This engine supports brand, platform, product and cart-total discounts only.',
    }
  }

  if (status !== 'ok') return invalid(['the AI did not return a usable answer'])

  if (result.intent === 'add_catalogue_entries') return interpretCatalogue(result, catalogue, assumptions)

  if (!result.rule || typeof result.rule !== 'object') return invalid(['the AI did not return a rule'])

  const raw = result.rule
  const { rule, errors } = normalizeRule({
    ruleId: nextRuleId(rules),
    scope: raw.scope,
    appliesTo: raw.applies_to,
    type: raw.type,
    value: raw.value,
    stackable: raw.stackable,
    minCartValue: raw.min_cart_value, // a threshold on a non-cart rule is rejected, never silently dropped
  })
  if (!rule) return invalid(errors)

  return checkRule(rule, { text, rules, cartItems, catalogue, assumptions })
}

/**
 * Catalogue check for a validated rule. Exported so the UI can re-run it after
 * the user picks a suggested spelling or adds the missing entry.
 */
export function checkRule(rule, { text = '', rules = [], cartItems = [], catalogue = [], assumptions = [] } = {}) {
  const ref = checkRuleReferences(rule, catalogue)
  if (ref.status === 'unknown') {
    return {
      kind: 'unknown_entity',
      rule,
      entity: { kind: rule.scope, name: rule.appliesTo },
      suggestions: ref.suggestions,
      assumptions,
    }
  }

  const finalRule = ref.canonical ? { ...rule, appliesTo: ref.canonical } : rule
  const catalogueLoaded = ref.status !== 'unchecked'
  return {
    kind: 'ready',
    rule: finalRule,
    readback: describeRule(finalRule),
    assumptions,
    warnings: ruleWarnings(finalRule, { text, rules, cartItems, catalogueLoaded }),
    notes: ruleNotes(finalRule, { cartItems, catalogueLoaded }),
  }
}

function interpretCatalogue(result, catalogue, assumptions) {
  const entries = Array.isArray(result.catalogue_entries) ? result.catalogue_entries : []
  if (entries.length === 0) return invalid(['the AI did not return any catalogue entries'], 'Nothing was added to the catalogue. Try rephrasing.')

  const { added, existing, errors } = mergeCatalogue(catalogue, entries)
  if (added.length === 0 && errors.length > 0) {
    return invalid(errors, 'These entries could not be added to the catalogue, so nothing changed.')
  }
  return { kind: 'catalogue', added, existing, errors, assumptions }
}

/** Checks that don't make a rule invalid but that the user should see before confirming. */
export function ruleWarnings(rule, { text = '', rules = [], cartItems = [], catalogueLoaded = false }) {
  const warnings = []
  const numbers = numbersInText(text)

  // Hallucination guard: every number in the rule should come from the user's text.
  if (rule.type === 'flat' || !/half/i.test(text)) {
    if (!numbers.includes(rule.value)) {
      const shown = rule.type === 'percentage' ? `${rule.value}%` : formatRs(rule.value)
      warnings.push(`The value ${shown} is not written in your text. Check it before adding the rule.`)
    }
  }
  if (rule.scope === 'cart' && rule.minCartValue > 0 && !numbers.includes(rule.minCartValue)) {
    warnings.push(`The minimum cart value ${formatRs(rule.minCartValue)} is not written in your text. Check it before adding the rule.`)
  }

  // Without a catalogue there is nothing to tell a future product from a typo, so warn.
  if (!catalogueLoaded && rule.scope !== 'cart' && cartItems.length > 0 && cartMatches(rule, cartItems) === 0) {
    warnings.push(`No item in the current cart has ${rule.scope} "${rule.appliesTo}". The rule will be added but won't change any price until such items are in the cart.`)
  }

  const duplicate = rules.find(
    (r) =>
      r.scope === rule.scope &&
      (r.appliesTo ?? '').toLowerCase() === (rule.appliesTo ?? '').toLowerCase() &&
      r.type === rule.type &&
      r.value === rule.value &&
      r.stackable === rule.stackable &&
      (r.minCartValue ?? null) === (rule.minCartValue ?? null)
  )
  if (duplicate) warnings.push(`This is the same as ${duplicate.ruleId}, which is already active.`)

  return warnings
}

/** Neutral information: a valid catalogue rule that nothing in today's cart matches yet. */
export function ruleNotes(rule, { cartItems = [], catalogueLoaded = false }) {
  if (!catalogueLoaded || rule.scope === 'cart' || cartMatches(rule, cartItems) > 0) return []
  const what =
    rule.scope === 'brand'
      ? `No ${rule.appliesTo} items are`
      : rule.scope === 'platform'
        ? `No items from ${rule.appliesTo} are`
        : `No ${rule.appliesTo} is`
  return [`${what} in the cart yet. ${rule.appliesTo} is in the catalogue, so the rule is saved and applies automatically once a matching item is added.`]
}

const nonEmpty = (s) => (typeof s === 'string' && s.trim() ? s.trim() : '')

function invalid(errors, message = 'The AI returned a rule that the engine cannot use, so nothing was added. Try rephrasing.') {
  return { kind: 'invalid', errors, message }
}
