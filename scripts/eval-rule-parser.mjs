/**
 * Live check of the natural-language rule parser against the real LLM (Gemini by default).
 * Sends each phrasing through the real server handler and the browser-side
 * validator, then compares the outcome with what we expect.
 *
 *   npm run eval:rules        (reads GEMINI_API_KEY from .env or the environment)
 *
 * Uses about 20 requests of the free-tier quota per run.
 */

import { readFileSync, existsSync } from 'node:fs'
import { handleParseRule } from '../server/parseRule.js'
import { interpretRuleParse } from '../src/inputs/naturalLanguage.js'
import { parseCatalogueCSV } from '../src/inputs/csv.js'

const envFile = new URL('../.env', import.meta.url)
if (existsSync(envFile)) {
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '')
  }
}

const catalogue = parseCatalogueCSV(readFileSync(new URL('../sample-data/catalogue.csv', import.meta.url), 'utf8')).data
const context = {
  brands: catalogue.filter((e) => e.kind === 'brand').map((e) => e.name),
  platforms: catalogue.filter((e) => e.kind === 'platform').map((e) => e.name),
  products: catalogue.filter((e) => e.kind === 'product').map((e) => ({ name: e.name, brand: e.brand })),
}

// expect: 'clarify' | 'unsupported' | partial rule fields (ready rule)
//       | { unknown: name } (rule held back: not in catalogue) | { catalogue: ['kind:Name', ...] }
const CASES = [
  ['20% off for Natura Casa brand, stackable with other offers', { scope: 'brand', appliesTo: 'Natura Casa', type: 'percentage', value: 20, stackable: true }],
  ['Rs.100 flat discount on all Flipkart items', { scope: 'platform', appliesTo: 'Flipkart', type: 'flat', value: 100, stackable: false }],
  ['10% off if cart value is more than Rs.5,000', { scope: 'cart', type: 'percentage', value: 10, minCartValue: 5000 }],
  ['Give a discount for big orders', 'clarify'],
  ['Rs.200 off Nordic Basics, can be combined with other offers', { scope: 'brand', appliesTo: 'Nordic Basics', type: 'flat', value: 200, stackable: true }],
  ['flipkart 5 percent', { scope: 'platform', appliesTo: 'Flipkart', type: 'percentage', value: 5, stackable: false }],
  ['natura kasa 12% off', { scope: 'brand', appliesTo: 'Natura Casa', value: 12 }],
  ['15% off on all orders above 3k', { scope: 'cart', value: 15, minCartValue: 3000 }],
  ['Buy 2 cushion covers, get 1 free', 'unsupported'],
  ['10% off Flipkart every weekend', 'unsupported'],
  ['A discount on Noon', 'clarify'],
  // catalogue cases
  ['Add 20% discount on apple products', { scope: 'brand', appliesTo: 'Apple', type: 'percentage', value: 20 }],
  ['10% off the iPhone 16', { scope: 'product', appliesTo: 'iPhone 16', type: 'percentage', value: 10 }],
  ['Rs.300 off Cushion Cover', { scope: 'product', appliesTo: 'Cushion Cover', type: 'flat', value: 300 }],
  ['15% off Samsung products', { unknown: 'Samsung' }],
  ['Add Samsung as a brand', { catalogue: ['brand:Samsung'] }],
  ['We now sell the Galaxy S25 by Samsung', { catalogue: ['brand:Samsung', 'product:Galaxy S25'] }],
  ['Add Myntra as a platform', { catalogue: ['platform:Myntra'] }],
  ['Add Desk Lamp to the catalogue', 'clarify'],
]

if (!process.env.GEMINI_API_KEY && !process.env.LLM_API_KEY) {
  console.error('Set GEMINI_API_KEY (in .env or the environment) to run the live eval.')
  process.exit(1)
}

let passed = 0
for (const [text, expected] of CASES) {
  const started = Date.now()
  const { status, body } = await handleParseRule({ text, ...context }, process.env)
  const ms = Date.now() - started

  let outcome
  let ok = false
  if (status !== 200) {
    outcome = `HTTP ${status}: ${body.message}`
  } else {
    const out = interpretRuleParse(body.result, { text, rules: [], cartItems: [], catalogue })
    if (out.kind === 'ready') outcome = JSON.stringify(out.rule)
    else if (out.kind === 'catalogue') outcome = `catalogue: ${out.added.map((e) => `${e.kind}:${e.name}`).join(', ') || '(nothing new)'}`
    else if (out.kind === 'unknown_entity') outcome = `not in catalogue: ${out.entity.kind} "${out.entity.name}"`
    else outcome = `${out.kind}: ${out.message}${out.errors ? ` ${out.errors.join('; ')}` : ''}`

    if (typeof expected === 'string') ok = out.kind === expected
    else if (expected.unknown) ok = out.kind === 'unknown_entity' && out.entity.name.toLowerCase() === expected.unknown.toLowerCase()
    else if (expected.catalogue) ok = out.kind === 'catalogue' && [...out.added.map((e) => `${e.kind}:${e.name}`)].sort().join() === [...expected.catalogue].sort().join()
    else ok = out.kind === 'ready' && Object.entries(expected).every(([k, v]) => out.rule[k] === v)
  }
  if (ok) passed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${String(ms).padStart(5)}ms  "${text}"\n        → ${outcome}`)
  await new Promise((r) => setTimeout(r, 1200)) // stay well inside the free tier's per-minute limit
}

console.log(`\n${passed}/${CASES.length} passed`)
process.exit(passed === CASES.length ? 0 : 1)
