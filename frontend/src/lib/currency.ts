/**
 * Shared 5-currency conversion and formatting utility for Inferxe pricing & wallet top-up.
 *
 * Canonical platform storage and planning rates are in INR. Display and wallet top-up inputs
 * support INR, USD, EUR, GBP, and AED using consistent reference conversion rates.
 */
import { useEffect, useState } from 'react'

export const SUPPORTED_CURRENCIES = ['INR', 'USD', 'EUR', 'GBP', 'AED'] as const
export type CurrencyCode = (typeof SUPPORTED_CURRENCIES)[number]

export interface CurrencyMeta {
  code: CurrencyCode
  label: string
  symbol: string
  locale: string
  /** Number of INR per 1 unit of this currency (approximate reference rate). */
  inrPerUnit: number
}

export const CURRENCIES: Record<CurrencyCode, CurrencyMeta> = {
  INR: { code: 'INR', label: 'Indian Rupee', symbol: '₹', locale: 'en-IN', inrPerUnit: 1 },
  USD: { code: 'USD', label: 'US Dollar', symbol: '$', locale: 'en-US', inrPerUnit: 85 },
  EUR: { code: 'EUR', label: 'Euro', symbol: '€', locale: 'en-IE', inrPerUnit: 92 },
  GBP: { code: 'GBP', label: 'British Pound', symbol: '£', locale: 'en-GB', inrPerUnit: 108 },
  AED: { code: 'AED', label: 'UAE Dirham', symbol: 'AED', locale: 'en-AE', inrPerUnit: 23.15 },
}

export const CURRENCY_OPTIONS: CurrencyMeta[] = SUPPORTED_CURRENCIES.map((code) => CURRENCIES[code])

const CURRENCY_STORAGE_KEY = 'inferxe_currency_v1'
const CURRENCY_CHANGE_EVENT = 'inferxe_currency_change'

export function isSupportedCurrency(value: string | null | undefined): value is CurrencyCode {
  if (!value) return false
  return (SUPPORTED_CURRENCIES as readonly string[]).includes(value.trim().toUpperCase())
}

export function normalizeCurrency(value: string | null | undefined, fallback: CurrencyCode = 'INR'): CurrencyCode {
  if (!value) return fallback
  const upper = value.trim().toUpperCase()
  return isSupportedCurrency(upper) ? upper : fallback
}

export function convertFromInr(amountInr: number, to: CurrencyCode): number {
  if (!Number.isFinite(amountInr)) return 0
  if (to === 'INR') return amountInr
  return amountInr / CURRENCIES[to].inrPerUnit
}

export function convertToInr(amount: number, from: CurrencyCode): number {
  if (!Number.isFinite(amount)) return 0
  if (from === 'INR') return amount
  return amount * CURRENCIES[from].inrPerUnit
}

export function convertCurrency(amount: number, from: CurrencyCode, to: CurrencyCode): number {
  if (from === to) return amount
  return convertFromInr(convertToInr(amount, from), to)
}

/** Floor the INR top-up ceiling in the target currency to 2 decimals so conversion stays within limit. */
export function maxTopUpInCurrency(currency: CurrencyCode, maxInr = 100_000): number {
  if (currency === 'INR') return maxInr
  return Math.floor((maxInr / CURRENCIES[currency].inrPerUnit) * 100) / 100
}

export interface FormatMoneyOptions {
  minimumFractionDigits?: number
  maximumFractionDigits?: number
  compact?: boolean
}

export function formatMoney(
  amount: number | null | undefined,
  currency: string | null | undefined = 'INR',
  options: FormatMoneyOptions = {},
): string {
  if (amount === null || amount === undefined || !Number.isFinite(amount)) return '—'
  const code = normalizeCurrency(currency)
  const meta = CURRENCIES[code]
  const minDigits = options.minimumFractionDigits ?? (options.maximumFractionDigits !== undefined ? Math.min(2, options.maximumFractionDigits) : 2)
  const maxDigits = options.maximumFractionDigits ?? 2
  try {
    return new Intl.NumberFormat(meta.locale, {
      style: 'currency',
      currency: code,
      minimumFractionDigits: minDigits,
      maximumFractionDigits: maxDigits,
      ...(options.compact ? { notation: 'compact' as const } : {}),
    }).format(amount)
  } catch {
    const fixed = amount.toFixed(maxDigits)
    return code === 'AED' ? `AED ${fixed}` : `${meta.symbol}${fixed}`
  }
}

export function formatInrAs(
  amountInr: number | null | undefined,
  targetCurrency: CurrencyCode = 'INR',
  options: FormatMoneyOptions = {},
): string {
  if (amountInr === null || amountInr === undefined || !Number.isFinite(amountInr)) return '—'
  return formatMoney(convertFromInr(amountInr, targetCurrency), targetCurrency, options)
}

/** Compact hourly/axis label in target currency (omits .00 for whole numbers, keeps 2 decimals when fractional). */
export function formatCompactRateFromInr(amountInr: number, targetCurrency: CurrencyCode): string {
  const converted = convertFromInr(amountInr, targetCurrency)
  const isWhole = Math.abs(converted - Math.round(converted)) < 0.005
  if (targetCurrency === 'INR' || isWhole) {
    return formatMoney(Math.round(converted), targetCurrency, { minimumFractionDigits: 0, maximumFractionDigits: 0 })
  }
  return formatMoney(converted, targetCurrency, { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

export function readPreferredCurrency(): CurrencyCode {
  try {
    return normalizeCurrency(localStorage.getItem(CURRENCY_STORAGE_KEY), 'INR')
  } catch {
    return 'INR'
  }
}

export function setPreferredCurrency(currency: CurrencyCode): void {
  const next = normalizeCurrency(currency, 'INR')
  try {
    localStorage.setItem(CURRENCY_STORAGE_KEY, next)
  } catch {
    /* localStorage unavailable in restricted environments */
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent<CurrencyCode>(CURRENCY_CHANGE_EVENT, { detail: next }))
  }
}

export function usePreferredCurrency(): [CurrencyCode, (next: CurrencyCode) => void] {
  const [currency, setCurrency] = useState<CurrencyCode>(readPreferredCurrency)

  useEffect(() => {
    const onCustom = (e: Event) => {
      const detail = (e as CustomEvent<CurrencyCode>).detail
      setCurrency(normalizeCurrency(detail, readPreferredCurrency()))
    }
    const onStorage = (e: StorageEvent) => {
      if (e.key === CURRENCY_STORAGE_KEY) {
        setCurrency(normalizeCurrency(e.newValue, 'INR'))
      }
    }
    window.addEventListener(CURRENCY_CHANGE_EVENT, onCustom)
    window.addEventListener('storage', onStorage)
    return () => {
      window.removeEventListener(CURRENCY_CHANGE_EVENT, onCustom)
      window.removeEventListener('storage', onStorage)
    }
  }, [])

  return [currency, setPreferredCurrency]
}
