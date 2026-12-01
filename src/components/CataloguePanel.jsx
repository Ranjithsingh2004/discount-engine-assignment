/**
 * CataloguePanel.jsx
 *
 * Shows the catalogue (master list of brands, platforms and products) and
 * which entries are in today's cart. Rules for entries that are not in the
 * cart are valid: they wait and apply once a matching item is added.
 */

import FileUploader from './FileUploader.jsx'
import ErrorBanner from './ErrorBanner.jsx'
import { C, S } from './theme.js'
import { nameKey } from '../engine/catalogue.js'

const GROUPS = [
  { kind: 'brand', label: 'Brands', cartField: 'brand' },
  { kind: 'platform', label: 'Platforms', cartField: 'platform' },
  { kind: 'product', label: 'Products', cartField: 'product' },
]

export default function CataloguePanel({ catalogue, cartItems, report, onFile }) {
  const inCart = (kind, name) => {
    const field = GROUPS.find((g) => g.kind === kind).cartField
    return cartItems.some((item) => nameKey(item[field]) === nameKey(name))
  }

  return (
    <section style={S.section} aria-labelledby="catalogue-title">
      <div style={S.sectionTitle} id="catalogue-title">
        Catalogue
      </div>
      <p style={{ ...S.hint, margin: '0 0 8px' }}>
        The master list of brands, platforms and products you sell. Plain-English rules are checked against it: a rule
        for something in the catalogue but not in today's cart waits and applies automatically once that item is added;
        a rule for something unknown is held back until you pick the right name or add it here.
      </p>

      <FileUploader
        label="catalogue.csv"
        description="Upload a catalogue CSV: kind, name, brand (replaces the current catalogue)"
        accept=".csv"
        onFile={onFile}
        hasData={catalogue.length > 0}
        fileName={report?.fileName}
      />
      {report && (
        <ErrorBanner
          errors={report.errors}
          variant={report.replaced ? 'warning' : 'error'}
          title={report.replaced ? `${report.errors.length} row${report.errors.length > 1 ? 's' : ''} skipped` : 'No valid entries in this file — current catalogue kept'}
        />
      )}

      {catalogue.length === 0 ? (
        <div style={{ ...S.hint, marginTop: 8 }}>No catalogue loaded. Plain-English rules are not checked against master data until one is.</div>
      ) : (
        <div style={{ marginTop: 10, display: 'grid', gap: 8 }} data-testid="catalogue-list">
          {GROUPS.map(({ kind, label }) => {
            const entries = catalogue.filter((e) => e.kind === kind)
            if (entries.length === 0) return null
            return (
              <div key={kind} style={{ display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: C.navy, width: 70, flexShrink: 0 }}>
                  {label} <span style={{ color: C.muted, fontWeight: 400 }}>{entries.length}</span>
                </div>
                <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', flex: 1, minWidth: 0 }}>
                  {entries.map((e) => (
                    <Chip key={`${kind}:${e.name}`} entry={e} active={inCart(kind, e.name)} />
                  ))}
                </div>
              </div>
            )
          })}
          <div style={{ ...S.hint, display: 'flex', gap: 14, flexWrap: 'wrap' }}>
            <span>
              <Dot filled /> in today's cart
            </span>
            <span>
              <Dot /> not in the cart: rules for it wait
            </span>
          </div>
        </div>
      )}
    </section>
  )
}

function Dot({ filled = false }) {
  return (
    <span
      aria-hidden
      style={{
        display: 'inline-block',
        width: 7,
        height: 7,
        borderRadius: '50%',
        marginRight: 4,
        background: filled ? C.green : 'transparent',
        border: `1.5px solid ${filled ? C.green : '#9a9db0'}`,
      }}
    />
  )
}

function Chip({ entry, active }) {
  const ai = entry.origin === 'ai'
  return (
    <span
      title={ai && entry.sourceText ? `Added from: “${entry.sourceText}”` : undefined}
      style={{
        display: 'inline-flex',
        alignItems: 'center',
        gap: 4,
        fontSize: 11,
        padding: '2px 8px',
        borderRadius: 20,
        background: active ? '#e6f4ea' : '#fff',
        border: `1px solid ${ai ? C.blue : active ? '#b7dcc2' : C.line}`,
        color: C.navy,
        whiteSpace: 'nowrap',
      }}
    >
      <Dot filled={active} />
      {entry.name}
      {entry.brand && <span style={{ color: C.muted }}>· {entry.brand}</span>}
      {ai && <span style={{ fontSize: 9, fontWeight: 700, color: C.blue }}>AI</span>}
    </span>
  )
}
