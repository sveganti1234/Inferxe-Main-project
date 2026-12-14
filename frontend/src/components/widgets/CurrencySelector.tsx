import { CURRENCY_OPTIONS, usePreferredCurrency, type CurrencyCode } from '../../lib/currency'

/** Segmented 5-currency selector (INR, USD, EUR, GBP, AED) for public pricing & GPU pages. */
export function CurrencySelector({
  value,
  onChange,
  compact = false,
  label = 'Currency',
}: {
  value?: CurrencyCode
  onChange?: (next: CurrencyCode) => void
  compact?: boolean
  label?: string
}) {
  const [preferred, setPreferred] = usePreferredCurrency()
  const active = value ?? preferred
  const handleSelect = onChange ?? setPreferred

  return (
    <div className="seg" role="group" aria-label={label}>
      {CURRENCY_OPTIONS.map((c) => (
        <button
          key={c.code}
          type="button"
          aria-pressed={active === c.code}
          onClick={() => handleSelect(c.code)}
          title={`${c.label} (${c.code})`}
          style={compact ? { padding: '6px 10px', fontSize: '0.7rem' } : undefined}
        >
          {c.code === 'AED' ? 'AED' : `${c.symbol} ${c.code}`}
        </button>
      ))}
    </div>
  )
}
