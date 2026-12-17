/**
 * LLM Portal Billing & Credits (`/llm/billing`).
 * - Balance:       GET  /api/wallet/balance (8002)
 * - Transactions:  GET  /api/wallet/transactions/history (8002)
 * - Top-ups/Paytm: POST /api/wallet/transactions & /api/wallet/payments/* (8002)
 * - Budget:        GET/POST /api/workspace/settings (8002)
 * - Token pricing: GET  /api/v1/models (8001)
 * - LLM spend:     GET  /api/v1/usage (8001)
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { Link, useOutletContext, useSearchParams } from 'react-router-dom'
import {
  ArrowDownLeft,
  ArrowUpRight,
  Coins,
  CreditCard,
  Info,
  Plus,
  Receipt,
  RefreshCw,
  Search,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Wallet,
} from 'lucide-react'
import {
  CURRENCIES,
  CURRENCY_OPTIONS,
  convertCurrency,
  convertToInr,
  formatMoney,
  maxTopUpInCurrency,
  normalizeCurrency,
  usePreferredCurrency,
  type CurrencyCode,
} from '../../../lib/currency'
import { performSignOut } from '../../../lib/authStore'
import { usePageMeta } from '../../../lib/hooks'
import { CustomerApiError, kindForStatus } from '../../customer/data/http'
import { formatCurrency, formatDateTime, formatInteger, formatRelativeTime, humaniseCode } from '../../customer/data/selectors'
import type { WalletBalance } from '../../customer/data/types'
import type { ConsoleTheme } from '../../customer/shell/useConsoleTheme'
import { Field, Segmented, Select, TextInput } from '../../customer/ui/controls'
import { Dialog } from '../../customer/ui/Dialog'
import { Button, Card, CardHeader, DataTable, Notice, PageHeader, Stat, StatusPill, type Column } from '../../customer/ui/primitives'
import { EmptyState, ErrorState, LoadingBlock, Skeleton } from '../../customer/ui/states'
import '../../customer/styles/customer.css'
import {
  MAX_DEMO_TOPUP,
  addMoneyToWallet,
  announceNotificationsChanged,
  createPaytmOrder,
  fetchPaymentOrderStatus,
  fetchPaymentOrders,
  fetchPaytmPaymentConfig,
  fetchWalletBalance,
  fetchWalletTransactionsHistory,
  fetchWorkspaceBillingSettings,
  parseTopUpAmount,
  saveWorkspaceBillingBudget,
  type BillingBudgetSettings,
  type PaymentOrderSummary,
  type PaytmPaymentConfigStatus,
  type WalletLedgerTransaction,
} from '../data/billingClient'
import {
  ChatError,
  fetchDetailedUsage,
  fetchEndpoints,
  formatPrice,
  modelName,
  type DetailedUsageSummary,
  type Endpoint,
  type ModelUsageEntry,
} from '../data/chatClient'
import { LLM_PATHS, LLM_PORTAL_LOGIN_PATH } from '../paths'

type TxFilter = 'all' | 'credit' | 'debit'
type PricingFilter = 'all' | 'paid' | 'free'

const PAGE_SIZE = 20

const TX_TYPE_LABELS: Record<string, string> = {
  llm_usage: 'LLM usage',
  usage_charge: 'Usage charge',
  top_up: 'Top-up',
  wallet_recharge: 'Top-up',
  admin_credit: 'Admin credit',
  refund: 'Refund',
}

function statusTone(status: string | null): 'success' | 'warning' | 'danger' | 'neutral' {
  const s = (status ?? '').toLowerCase()
  if (s === 'completed' || s === 'success') return 'success'
  if (s === 'failed' || s === 'cancelled' || s === 'rejected') return 'danger'
  if (s === 'pending' || s === 'processing' || s === 'created') return 'warning'
  return 'neutral'
}

function alertTone(level: string | null | undefined): 'success' | 'warning' | 'danger' | 'neutral' {
  const l = (level ?? '').toUpperCase()
  if (l === 'EXHAUSTED' || l === 'CRITICAL') return 'danger'
  if (l === 'WARNING') return 'warning'
  return 'neutral'
}

function formatDisplayedAmount(amount: number | null, sourceCurrency: string | null, displayCurrency: CurrencyCode): string | null {
  if (amount === null || !Number.isFinite(amount)) return null
  const from = normalizeCurrency(sourceCurrency, displayCurrency)
  if (from === displayCurrency) return formatCurrency(amount, from)
  return formatMoney(convertCurrency(amount, from, displayCurrency), displayCurrency)
}

function formatDisplayedMicroAmount(amountInr: number, displayCurrency: CurrencyCode): string {
  const converted = displayCurrency === 'INR' ? amountInr : convertCurrency(amountInr, 'INR', displayCurrency)
  return formatPrice(converted, displayCurrency)
}

function toCustomerApiError(err: unknown, fallback: string): CustomerApiError {
  if (err instanceof CustomerApiError) return err
  if (err instanceof ChatError) {
    return new CustomerApiError(err.status ? kindForStatus(err.status) : 'unavailable', err.message, err.status ?? null)
  }
  return new CustomerApiError('unavailable', err instanceof Error ? err.message : fallback)
}

export default function BillingPage() {
  usePageMeta('Billing · LLM Portal', 'Credits, per-token model pricing, spend limits and wallet transactions.')
  const theme = useOutletContext<ConsoleTheme | undefined>() ?? 'forest'
  const [displayCurrency, setDisplayCurrency] = usePreferredCurrency()
  const [params, setParams] = useSearchParams()

  // Wallet balance & ledger
  const [wallet, setWallet] = useState<WalletBalance | null>(null)
  const [walletLoading, setWalletLoading] = useState(true)
  const [walletError, setWalletError] = useState<string | null>(null)

  const [transactions, setTransactions] = useState<WalletLedgerTransaction[] | null>(null)
  const [txLoading, setTxLoading] = useState(true)
  const [txLoadingMore, setTxLoadingMore] = useState(false)
  const [txError, setTxError] = useState<CustomerApiError | null>(null)
  const [txHasMore, setTxHasMore] = useState(false)
  const [txFilter, setTxFilter] = useState<TxFilter>('all')

  // Usage & live model pricing
  const [usage, setUsage] = useState<DetailedUsageSummary | null>(null)
  const [usageLoading, setUsageLoading] = useState(true)
  const [usageError, setUsageError] = useState<CustomerApiError | null>(null)

  const [endpoints, setEndpoints] = useState<Endpoint[] | null>(null)
  const [pricingLoading, setPricingLoading] = useState(true)
  const [pricingError, setPricingError] = useState<CustomerApiError | null>(null)
  const [pricingFilter, setPricingFilter] = useState<PricingFilter>('all')
  const [pricingQuery, setPricingQuery] = useState('')

  // Budget settings
  const [budget, setBudget] = useState<BillingBudgetSettings | null>(null)
  const [budgetOpen, setBudgetOpen] = useState(false)
  const [budgetInput, setBudgetInput] = useState('')
  const [alertsEnabled, setAlertsEnabled] = useState(true)
  const [budgetSaving, setBudgetSaving] = useState(false)
  const [budgetError, setBudgetError] = useState<string | null>(null)

  // Add credits & Paytm
  const [addOpen, setAddOpen] = useState(() => params.get('add') === 'money')
  const [topUpCurrency, setTopUpCurrency] = useState<CurrencyCode>(() => displayCurrency)
  const [amountText, setAmountText] = useState('')
  const [addError, setAddError] = useState<string | null>(null)
  const [adding, setAdding] = useState(false)
  const [attemptKey, setAttemptKey] = useState(() => crypto.randomUUID())
  const [added, setAdded] = useState<{ amountInr: number; originalAmount: number; currency: CurrencyCode } | null>(null)

  const [paytmConfig, setPaytmConfig] = useState<PaytmPaymentConfigStatus | null>(null)
  const [paymentOrders, setPaymentOrders] = useState<PaymentOrderSummary[]>([])
  const [activePaytmOrderId, setActivePaytmOrderId] = useState<string | null>(null)
  const [paytmError, setPaytmError] = useState<string | null>(null)
  const [paytmNotice, setPaytmNotice] = useState<string | null>(null)
  const [paytmSubmitting, setPaytmSubmitting] = useState(false)

  const loadWalletAndHistory = useCallback(async (signal?: AbortSignal) => {
    setWalletLoading(true)
    setTxLoading(true)
    setWalletError(null)
    setTxError(null)

    const [balRes, histRes] = await Promise.allSettled([
      fetchWalletBalance(signal),
      fetchWalletTransactionsHistory({ limit: PAGE_SIZE, offset: 0 }, signal),
    ])

    if (signal?.aborted) return

    if (balRes.status === 'fulfilled') {
      setWallet(balRes.value)
    } else {
      setWalletError(balRes.reason instanceof Error ? balRes.reason.message : 'Wallet balance could not be loaded.')
    }
    setWalletLoading(false)

    if (histRes.status === 'fulfilled') {
      setTransactions(histRes.value.transactions)
      setTxHasMore(histRes.value.transactions.length >= PAGE_SIZE)
    } else {
      setTxError(toCustomerApiError(histRes.reason, 'Transaction history could not be loaded.'))
    }
    setTxLoading(false)
  }, [])

  const loadGatewayState = useCallback(async (signal?: AbortSignal) => {
    try {
      const cfg = await fetchPaytmPaymentConfig(signal)
      if (!signal?.aborted) setPaytmConfig(cfg)
    } catch {
      // Gateway config probe may be unavailable in tests
    }
    try {
      const res = await fetchPaymentOrders(signal)
      if (!signal?.aborted) setPaymentOrders(res.orders)
    } catch {
      // Payment orders unavailable
    }
  }, [])

  const loadUsageAndPricing = useCallback(async (signal?: AbortSignal) => {
    setUsageLoading(true)
    setPricingLoading(true)
    setUsageError(null)
    setPricingError(null)

    const [usageRes, endpointsRes, budgetRes] = await Promise.allSettled([
      fetchDetailedUsage(signal),
      fetchEndpoints(signal),
      fetchWorkspaceBillingSettings(signal),
    ])

    if (signal?.aborted) return

    if (usageRes.status === 'fulfilled') {
      setUsage(usageRes.value)
    } else {
      setUsageError(toCustomerApiError(usageRes.reason, 'LLM usage could not be loaded.'))
    }
    setUsageLoading(false)

    if (endpointsRes.status === 'fulfilled') {
      setEndpoints(endpointsRes.value)
    } else {
      setPricingError(toCustomerApiError(endpointsRes.reason, 'Model pricing could not be loaded.'))
    }
    setPricingLoading(false)

    if (budgetRes.status === 'fulfilled') {
      setBudget(budgetRes.value)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void loadWalletAndHistory(controller.signal)
    void loadGatewayState(controller.signal)
    void loadUsageAndPricing(controller.signal)
    return () => controller.abort()
  }, [loadWalletAndHistory, loadGatewayState, loadUsageAndPricing])

  const refreshAll = () => {
    void loadWalletAndHistory()
    void loadGatewayState()
    void loadUsageAndPricing()
  }

  const loadMoreTransactions = async () => {
    if (!transactions || txLoadingMore) return
    setTxLoadingMore(true)
    try {
      const page = await fetchWalletTransactionsHistory({ limit: PAGE_SIZE, offset: transactions.length })
      setTransactions((prev) => {
        const existing = new Set((prev ?? []).map((t) => t.id))
        const next = page.transactions.filter((t) => !existing.has(t.id))
        return [...(prev ?? []), ...next]
      })
      setTxHasMore(page.transactions.length >= PAGE_SIZE)
    } catch (err) {
      setTxError(toCustomerApiError(err, 'Could not load older transactions.'))
    } finally {
      setTxLoadingMore(false)
    }
  }

  const openAdd = () => {
    setTopUpCurrency(displayCurrency)
    setAmountText('')
    setAddError(null)
    setAttemptKey(crypto.randomUUID())
    setAddOpen(true)
  }

  const closeAdd = () => {
    setAddOpen(false)
    if (params.has('add')) setParams({}, { replace: true })
  }

  const checkPaytmOrder = useCallback(
    async (orderId: string) => {
      try {
        const updated = await fetchPaymentOrderStatus(orderId)
        setPaymentOrders((prev) => {
          const exists = prev.some((o) => o.order_id === updated.order_id)
          return exists ? prev.map((o) => (o.order_id === updated.order_id ? updated : o)) : [updated, ...prev]
        })
        if (updated.status === 'success') {
          setPaytmNotice(`Payment ${updated.order_id} confirmed (₹${updated.amount}). Your wallet has been credited.`)
          setPaytmError(null)
          setActivePaytmOrderId(null)
          void loadWalletAndHistory()
        } else if (updated.status === 'failed') {
          setPaytmError(updated.result_message || `Payment ${updated.order_id} failed. No funds were added.`)
          setPaytmNotice(null)
          setActivePaytmOrderId(null)
        } else {
          setPaytmNotice(`Payment ${updated.order_id} is ${updated.status}. Checking confirmation from Paytm…`)
        }
      } catch (err) {
        setPaytmError(err instanceof CustomerApiError ? err.message : 'Could not check payment status.')
      }
    },
    [loadWalletAndHistory],
  )

  const startPaytmCheckout = async (amount: number) => {
    setPaytmSubmitting(true)
    setPaytmError(null)
    setPaytmNotice(null)
    try {
      const order = await createPaytmOrder(amount)
      setActivePaytmOrderId(order.order_id)
      closeAdd()
      setPaytmNotice(`Payment order ${order.order_id} initiated for ₹${order.amount}. Complete checkout to credit your wallet.`)
      await loadGatewayState()

      const launchCheckoutJs = () =>
        new Promise<void>((resolve, reject) => {
          const w = window as unknown as {
            Paytm?: { CheckoutJS?: { init: (cfg: unknown) => Promise<void>; invoke: () => void } }
          }
          const runInvoke = () => {
            const checkout = w.Paytm?.CheckoutJS
            if (!checkout) {
              reject(new Error('Paytm checkout script failed to initialize.'))
              return
            }
            checkout
              .init({
                root: '',
                flow: 'DEFAULT',
                data: {
                  orderId: order.order_id,
                  token: order.txn_token,
                  tokenType: 'TXN_TOKEN',
                  amount: order.amount,
                },
                merchant: { mid: order.mid, redirect: true },
                handler: {
                  notifyMerchant: (eventName: string) => {
                    if (eventName === 'APP_CLOSED') void checkPaytmOrder(order.order_id)
                  },
                  transactionStatus: () => {
                    void checkPaytmOrder(order.order_id)
                  },
                },
              })
              .then(() => {
                checkout.invoke()
                resolve()
              })
              .catch(reject)
          }
          if (w.Paytm?.CheckoutJS) {
            runInvoke()
            return
          }
          const script = document.createElement('script')
          script.src = `${order.checkout_host}/merchantpgpui/checkoutjs/merchants/${encodeURIComponent(order.mid)}.js`
          script.async = true
          script.crossOrigin = 'anonymous'
          script.onload = runInvoke
          script.onerror = () => reject(new Error('Unable to load Paytm JS Checkout script.'))
          document.head.appendChild(script)
        })

      await launchCheckoutJs()
    } catch (err) {
      setPaytmError(err instanceof CustomerApiError ? err.message : err instanceof Error ? err.message : 'Unable to start Paytm checkout.')
      announceNotificationsChanged()
    } finally {
      setPaytmSubmitting(false)
    }
  }

  const submitAdd = async (e: FormEvent) => {
    e.preventDefault()
    const parsed = parseTopUpAmount(amountText, topUpCurrency)
    if ('error' in parsed) {
      setAddError(parsed.error)
      return
    }
    setAdding(true)
    setAddError(null)
    try {
      const res = await addMoneyToWallet(parsed.amount, attemptKey, topUpCurrency)
      closeAdd()
      setAdded(res)
      announceNotificationsChanged()
      void loadWalletAndHistory()
    } catch (err) {
      setAddError(err instanceof CustomerApiError ? err.message : 'Credits could not be added. Please try again.')
    } finally {
      setAdding(false)
    }
  }

  const openBudgetDialog = () => {
    setBudgetInput(budget?.monthlyBudget !== null && budget?.monthlyBudget !== undefined ? String(budget.monthlyBudget) : '')
    setAlertsEnabled(budget?.spendingAlertsEnabled ?? true)
    setBudgetError(null)
    setBudgetOpen(true)
  }

  const submitBudget = async (e: FormEvent) => {
    e.preventDefault()
    const numeric = Number(budgetInput.trim().replace(/,/g, ''))
    if (!Number.isFinite(numeric) || numeric < 0) {
      setBudgetError('Enter a valid non-negative INR spend limit (e.g. 2500).')
      return
    }
    setBudgetSaving(true)
    setBudgetError(null)
    try {
      const saved = await saveWorkspaceBillingBudget({
        monthlyBudget: Math.round(numeric * 100) / 100,
        spendingAlertsEnabled: alertsEnabled,
        weeklyReportEnabled: budget?.weeklyReportEnabled ?? false,
        corsOrigins: budget?.corsOrigins,
      })
      setBudget(saved)
      setBudgetOpen(false)
    } catch (err) {
      setBudgetError(err instanceof CustomerApiError ? err.message : 'Could not save monthly spend limit.')
    } finally {
      setBudgetSaving(false)
    }
  }

  // Derived wallet & ledger stats
  const allTx = transactions ?? []
  const creditsCount = allTx.filter((t) => t.direction === 'credit').length
  const debitsCount = allTx.filter((t) => t.direction === 'debit').length
  const filteredTx = txFilter === 'all' ? allTx : allTx.filter((t) => t.direction === txFilter)

  const totalCreditedInr = allTx
    .filter((t) => t.direction === 'credit' && t.status.toLowerCase() === 'completed')
    .reduce((acc, t) => acc + t.amount, 0)
  const totalDebitedInr = allTx
    .filter((t) => t.direction === 'debit' && t.status.toLowerCase() === 'completed')
    .reduce((acc, t) => acc + t.amount, 0)

  // Filtered per-token endpoints
  const enabledEndpoints = useMemo(
    () =>
      (endpoints ?? [])
        .filter((e) => e.enabled)
        .filter((e) => {
          if (pricingFilter === 'paid') return !e.free && (e.inputPer1m > 0 || e.outputPer1m > 0)
          if (pricingFilter === 'free') return e.free || (e.inputPer1m === 0 && e.outputPer1m === 0)
          return true
        })
        .filter((e) => {
          const q = pricingQuery.trim().toLowerCase()
          if (!q) return true
          return (
            e.id.toLowerCase().includes(q) ||
            e.model.toLowerCase().includes(q) ||
            e.provider.toLowerCase().includes(q) ||
            e.tags.some((t) => t.toLowerCase().includes(q))
          )
        })
        .sort((a, b) => (a.free ? 1 : 0) - (b.free ? 1 : 0) || a.inputPer1m + a.outputPer1m - (b.inputPer1m + b.outputPer1m) || a.id.localeCompare(b.id)),
    [endpoints, pricingFilter, pricingQuery],
  )

  const balanceValue = wallet ? formatDisplayedAmount(wallet.balance, wallet.currency, displayCurrency) : null
  const balanceHint = walletError
    ? 'Wallet service unavailable'
    : wallet
      ? wallet.updatedAt
        ? `Updated ${formatRelativeTime(wallet.updatedAt)}`
        : 'Ready for credits'
      : 'Loading…'

  const maxTopUpSelected = maxTopUpInCurrency(topUpCurrency, MAX_DEMO_TOPUP)
  const typedNumeric = Number(amountText.trim().replace(/,/g, ''))
  const topUpHint =
    topUpCurrency === 'INR'
      ? `Up to ${formatMoney(maxTopUpSelected, 'INR')} at a time.`
      : Number.isFinite(typedNumeric) && typedNumeric > 0
        ? `Credits ≈ ${formatMoney(convertToInr(typedNumeric, topUpCurrency), 'INR')} to your INR wallet · Max ${formatMoney(maxTopUpSelected, topUpCurrency)}.`
        : `Up to ${formatMoney(maxTopUpSelected, topUpCurrency)} at a time (1 ${topUpCurrency} = ${formatMoney(CURRENCIES[topUpCurrency].inrPerUnit, 'INR')}).`

  const presetAmounts = topUpCurrency === 'INR' ? [250, 500, 1000, 5000] : [10, 25, 50, 100]

  const txColumns: Column<WalletLedgerTransaction>[] = [
    { key: 'date', header: 'Date', render: (t) => <span className="cx-nowrap">{formatDateTime(t.createdAt)}</span> },
    {
      key: 'type',
      header: 'Type',
      render: (t) => (
        <span className="cx-ledger-type">
          <span className={`cx-activity__icon cx-activity__icon--${t.direction === 'credit' ? 'success' : 'neutral'}`} aria-hidden="true">
            {t.direction === 'credit' ? <ArrowDownLeft size={15} /> : <ArrowUpRight size={15} />}
          </span>
          <span>
            {TX_TYPE_LABELS[t.type.toLowerCase()] ?? humaniseCode(t.type)}
            {t.status.toLowerCase() !== 'completed' ? (
              <>
                {' '}
                <StatusPill tone={statusTone(t.status)}>{humaniseCode(t.status)}</StatusPill>
              </>
            ) : null}
          </span>
        </span>
      ),
    },
    { key: 'desc', header: 'Description', render: (t) => t.description || <span className="cx-muted">—</span> },
    {
      key: 'amount',
      header: 'Amount',
      numeric: true,
      render: (t) => {
        const sign = t.direction === 'credit' ? '+' : '−'
        const formatted = formatDisplayedAmount(t.amount, t.currency, displayCurrency) ?? '—'
        return (
          <span className={`cx-amount${t.direction === 'credit' ? ' cx-amount--credit' : ''}`}>
            {sign}
            {formatted}
          </span>
        )
      },
    },
    {
      key: 'balanceAfter',
      header: 'Balance after',
      numeric: true,
      render: (t) =>
        t.balanceAfter !== null ? (
          <span className="cx-muted">{formatDisplayedAmount(t.balanceAfter, t.currency, displayCurrency)}</span>
        ) : (
          <span className="cx-muted">—</span>
        ),
    },
  ]

  const usageColumns: Column<ModelUsageEntry>[] = [
    { key: 'model', header: 'Model', render: (m) => <span className="cx-mono">{m.model}</span> },
    { key: 'requests', header: 'Requests', numeric: true, render: (m) => formatInteger(m.requests) },
    {
      key: 'tokens',
      header: 'Tokens (in / out)',
      numeric: true,
      render: (m) => `${formatInteger(m.inputTokens)} / ${formatInteger(m.outputTokens)}`,
    },
    {
      key: 'cost',
      header: 'Cost',
      numeric: true,
      render: (m) => formatDisplayedMicroAmount(m.cost, displayCurrency),
    },
  ]

  const pricingColumns: Column<Endpoint>[] = [
    {
      key: 'model',
      header: 'Model',
      render: (e) => (
        <div className="llm-billing-model-cell">
          <strong>{modelName(e)}</strong>
          <span className="cx-mono cx-small cx-muted">{e.id}</span>
        </div>
      ),
    },
    {
      key: 'provider',
      header: 'Provider',
      render: (e) => <span className="llm-model-detail__provider">{e.provider}</span>,
    },
    {
      key: 'tags',
      header: 'Capabilities',
      render: (e) =>
        e.free ? (
          <StatusPill tone="info">Free pool</StatusPill>
        ) : e.tags.length > 0 ? (
          <div className="llm-billing-tags">
            {e.tags.map((t) => (
              <StatusPill key={t}>{t}</StatusPill>
            ))}
          </div>
        ) : (
          <span className="cx-muted">General</span>
        ),
    },
    {
      key: 'input',
      header: 'Input / 1M tok',
      numeric: true,
      render: (e) => (e.free ? 'Free' : formatDisplayedMicroAmount(e.inputPer1m, displayCurrency)),
    },
    {
      key: 'output',
      header: 'Output / 1M tok',
      numeric: true,
      render: (e) => (e.free ? 'Free' : formatDisplayedMicroAmount(e.outputPer1m, displayCurrency)),
    },
    {
      key: 'action',
      header: '',
      numeric: true,
      render: (e) => (
        <Link to={`${LLM_PATHS.playground}?model=${encodeURIComponent(e.id)}`} className="llm-billing-try-link">
          Try
        </Link>
      ),
    },
  ]

  const budgetPct =
    budget?.budgetConfigured && budget.monthlyBudget && budget.monthlyBudget > 0
      ? Math.min(100, Math.round((budget.currentMonthSpend / budget.monthlyBudget) * 100))
      : null

  return (
    <div className="llm-page">
      <div className="cx-app llm-models-host" data-cx-theme={theme}>
        <div className="cx-content llm-models-content">
          <PageHeader
            title="Billing & credits"
            description="Credit balance, per-token LLM pricing, monthly spend limits and wallet transactions."
            actions={
              <>
                <Select
                  aria-label="Display currency"
                  value={displayCurrency}
                  onChange={(e) => setDisplayCurrency(e.target.value as CurrencyCode)}
                  style={{ width: 'auto', minWidth: 112 }}
                >
                  {CURRENCY_OPTIONS.map((c) => (
                    <option key={c.code} value={c.code}>
                      {c.code} ({c.symbol})
                    </option>
                  ))}
                </Select>
                <Button variant="secondary" onClick={refreshAll} disabled={walletLoading || txLoading || usageLoading}>
                  <RefreshCw size={15} /> Refresh
                </Button>
                <Button variant="primary" onClick={openAdd}>
                  <Plus size={15} /> Add credits
                </Button>
              </>
            }
          />

          <Notice icon={<Info size={17} />}>
            {added !== null ? (
              <>
                <strong>
                  {added.currency === 'INR'
                    ? `${formatMoney(added.amountInr, 'INR')} added to your wallet.`
                    : `${formatMoney(added.originalAmount, added.currency)} (${formatMoney(added.amountInr, 'INR')}) added to your wallet.`}
                </strong>{' '}
              </>
            ) : null}
            {paytmConfig?.configured ? (
              <>
                <strong>Paytm online payments active ({paytmConfig.env}).</strong> Credits are added server-side after
                Paytm verifies your transaction. Paid LLM calls debit your wallet automatically in INR.
              </>
            ) : (
              <>
                <strong>Per-token LLM metering active.</strong> Paid model calls deduct from your credit balance in INR
                (free-tier models remain free at ₹0).{' '}
                {paytmConfig && !paytmConfig.configured
                  ? `Paytm live checkout requires ${paytmConfig.missing.join(', ') || 'PAYTM_*'}${paytmConfig.table_ready ? '' : ' and migration 018_payment_orders.sql'}; demo top-ups are available when enabled.`
                  : 'Use Add credits to top up your balance.'}
              </>
            )}
          </Notice>

          {paytmNotice ? <Notice icon={<CreditCard size={17} />}>{paytmNotice}</Notice> : null}
          {paytmError ? (
            <Notice icon={<Info size={17} />} tone="danger">
              {paytmError}
            </Notice>
          ) : null}

          <div className="cx-grid cx-grid--4" role="list" aria-label="LLM billing summary">
            <Card as="div">
              <div role="listitem">
                {walletLoading && !wallet ? (
                  <Skeleton height={68} />
                ) : (
                  <Stat
                    icon={<Wallet size={15} />}
                    label="Credit balance"
                    value={balanceValue}
                    hint={
                      <span className="llm-billing-stat-hint">
                        {wallet?.lowBalanceAlertLevel && wallet.lowBalanceAlertLevel !== 'NORMAL' ? (
                          <StatusPill tone={alertTone(wallet.lowBalanceAlertLevel)}>
                            {humaniseCode(wallet.lowBalanceAlertLevel)}
                          </StatusPill>
                        ) : null}
                        <span>{balanceHint}</span>
                      </span>
                    }
                  />
                )}
              </div>
            </Card>

            <Card as="div">
              <div role="listitem">
                {usageLoading && !usage ? (
                  <Skeleton height={68} />
                ) : (
                  <Stat
                    icon={<Sparkles size={15} />}
                    label="Recorded LLM spend"
                    value={usage ? formatDisplayedMicroAmount(usage.cost, displayCurrency) : null}
                    hint={
                      usage
                        ? `${formatInteger(usage.requests)} reqs · ${formatInteger(usage.tokens)} tokens${
                            usage.unbilledInr > 0 ? ` · ${formatDisplayedMicroAmount(usage.unbilledInr, displayCurrency)} pending` : ''
                          }`
                        : (usageError?.message ?? 'Unavailable')
                    }
                  />
                )}
              </div>
            </Card>

            <Card as="div">
              <div role="listitem">
                <Stat
                  icon={<ShieldCheck size={15} />}
                  label="Monthly spend limit"
                  value={
                    budget?.budgetConfigured && budget.monthlyBudget !== null
                      ? formatDisplayedAmount(budget.monthlyBudget, 'INR', displayCurrency)
                      : 'Not set'
                  }
                  valueSize={budget?.budgetConfigured ? undefined : 'sm'}
                  hint={
                    <span className="llm-billing-budget-hint">
                      {budget?.budgetConfigured && budgetPct !== null ? (
                        <span>
                          {formatDisplayedAmount(budget.currentMonthSpend, 'INR', displayCurrency)} used ({budgetPct}%)
                        </span>
                      ) : (
                        <span>Optional alert cap</span>
                      )}
                      <button type="button" className="llm-billing-inline-btn" onClick={openBudgetDialog}>
                        <SlidersHorizontal size={12} aria-hidden /> {budget?.budgetConfigured ? 'Edit' : 'Set limit'}
                      </button>
                    </span>
                  }
                />
                {budgetPct !== null ? (
                  <div className="llm-billing-progress" aria-hidden="true">
                    <div
                      className={`llm-billing-progress__fill${budgetPct >= 90 ? ' is-warn' : ''}`}
                      style={{ width: `${budgetPct}%` }}
                    />
                  </div>
                ) : null}
              </div>
            </Card>

            <Card as="div">
              <div role="listitem">
                {txLoading && transactions === null ? (
                  <Skeleton height={68} />
                ) : (
                  <Stat
                    icon={<Coins size={15} />}
                    label="Wallet activity"
                    value={formatInteger(allTx.length)}
                    hint={
                      allTx.length > 0
                        ? `+${formatDisplayedAmount(totalCreditedInr, 'INR', displayCurrency)} · −${formatDisplayedAmount(totalDebitedInr, 'INR', displayCurrency)}`
                        : 'No transactions yet'
                    }
                  />
                )}
              </div>
            </Card>
          </div>

          <section className="cx-section" aria-labelledby="llm-billing-usage-title">
            <Card flush>
              <div className="cx-card__pad">
                <CardHeader
                  id="llm-billing-usage-title"
                  title="LLM spend by model"
                  description="Token consumption and INR cost across your Playground and API key calls"
                />
              </div>
              {usageError && !usage ? (
                <div className="cx-card__pad">
                  <ErrorState
                    error={usageError}
                    onRetry={() => void loadUsageAndPricing()}
                    onSignIn={() => void performSignOut(LLM_PORTAL_LOGIN_PATH)}
                    what="your LLM usage"
                  />
                </div>
              ) : usageLoading && !usage ? (
                <div className="cx-card__pad">
                  <LoadingBlock lines={3} label="Loading LLM spend breakdown" />
                </div>
              ) : (
                <DataTable
                  caption="LLM spend by model"
                  stackOnMobile
                  columns={usageColumns}
                  rows={usage?.byModel ?? []}
                  rowKey={(m) => m.model}
                  empty={
                    <EmptyState
                      icon={<Sparkles size={22} />}
                      title="No LLM usage recorded yet"
                      body="Send a prompt in the Playground or call POST /api/v1/chat/completions with an API key to see per-model costs here."
                    />
                  }
                />
              )}
            </Card>
          </section>

          <section className="cx-section" aria-labelledby="llm-billing-pricing-title">
            <Card flush>
              <div className="cx-card__pad">
                <CardHeader
                  id="llm-billing-pricing-title"
                  title="Per-token model pricing"
                  description="Live gateway rates per 1M tokens (Inferxe platform commission included)"
                  action={
                    <div className="llm-billing-pricing-controls">
                      <div className="llm-billing-search">
                        <Search size={14} aria-hidden />
                        <TextInput
                          aria-label="Filter priced models"
                          placeholder="Filter model or provider…"
                          value={pricingQuery}
                          onChange={(e) => setPricingQuery(e.target.value)}
                        />
                      </div>
                      <Segmented
                        label="Filter endpoint pricing"
                        value={pricingFilter}
                        onChange={setPricingFilter}
                        options={[
                          { value: 'all', label: 'All' },
                          { value: 'paid', label: 'Paid' },
                          { value: 'free', label: 'Free' },
                        ]}
                      />
                    </div>
                  }
                />
              </div>
              {pricingError && !endpoints ? (
                <div className="cx-card__pad">
                  <ErrorState
                    error={pricingError}
                    onRetry={() => void loadUsageAndPricing()}
                    onSignIn={() => void performSignOut(LLM_PORTAL_LOGIN_PATH)}
                    what="live model pricing"
                  />
                </div>
              ) : pricingLoading && !endpoints ? (
                <div className="cx-card__pad">
                  <LoadingBlock lines={4} label="Loading live model pricing" />
                </div>
              ) : (
                <DataTable
                  caption="Per-token model pricing"
                  stackOnMobile
                  columns={pricingColumns}
                  rows={enabledEndpoints}
                  rowKey={(e) => e.id}
                  empty={
                    <EmptyState
                      compact
                      icon={<Coins size={20} />}
                      title="No matching endpoints"
                      body="Try clearing the search filter or check whether any providers are enabled on the gateway."
                    />
                  }
                />
              )}
            </Card>
          </section>

          <section className="cx-section" aria-labelledby="llm-billing-ledger-title">
            <Card flush>
              <div className="cx-card__pad">
                <CardHeader
                  id="llm-billing-ledger-title"
                  title="Wallet transactions"
                  description="Credits, top-ups and settled LLM usage charges"
                  action={
                    <Segmented
                      label="Filter wallet transactions"
                      value={txFilter}
                      onChange={setTxFilter}
                      options={[
                        { value: 'all', label: `All · ${allTx.length}` },
                        { value: 'credit', label: `Credits · ${creditsCount}` },
                        { value: 'debit', label: `Charges · ${debitsCount}` },
                      ]}
                    />
                  }
                />
              </div>
              {txError && transactions === null ? (
                <div className="cx-card__pad">
                  <ErrorState
                    error={txError}
                    onRetry={() => void loadWalletAndHistory()}
                    onSignIn={() => void performSignOut(LLM_PORTAL_LOGIN_PATH)}
                    what="your wallet transactions"
                  />
                </div>
              ) : txLoading && transactions === null ? (
                <div className="cx-card__pad">
                  <LoadingBlock lines={5} label="Loading wallet transactions" />
                </div>
              ) : (
                <>
                  <DataTable
                    caption="Wallet transactions"
                    stackOnMobile
                    columns={txColumns}
                    rows={filteredTx}
                    rowKey={(t) => t.id}
                    empty={
                      allTx.length === 0 ? (
                        <EmptyState
                          icon={<Receipt size={24} />}
                          title="No transactions yet"
                          body="When you add credits or use paid LLM models, each transaction will appear here with its date, type and balance."
                        />
                      ) : (
                        <EmptyState
                          compact
                          icon={<Receipt size={22} />}
                          title={txFilter === 'credit' ? 'No credits in your history' : 'No charges in your history'}
                        />
                      )
                    }
                  />
                  {txHasMore ? (
                    <div className="cx-inbox__more">
                      <Button variant="secondary" onClick={() => void loadMoreTransactions()} disabled={txLoadingMore}>
                        {txLoadingMore ? 'Loading…' : 'Load older transactions'}
                      </Button>
                    </div>
                  ) : null}
                </>
              )}
            </Card>
          </section>

          {paymentOrders.length > 0 ? (
            <section className="cx-section" aria-labelledby="llm-pay-orders-title">
              <Card flush>
                <div className="cx-card__pad">
                  <CardHeader
                    id="llm-pay-orders-title"
                    title="Payment gateway orders"
                    description="Paytm top-up attempts verified server-side"
                  />
                </div>
                <DataTable
                  caption="Payment gateway orders"
                  stackOnMobile
                  rows={paymentOrders}
                  rowKey={(o) => o.order_id}
                  empty={<EmptyState compact icon={<CreditCard size={20} />} title="No payment gateway orders yet" />}
                  columns={[
                    { key: 'order', header: 'Order ID', render: (o) => <span className="cx-mono">{o.order_id}</span> },
                    {
                      key: 'amount',
                      header: 'Amount',
                      numeric: true,
                      render: (o) => formatCurrency(Number(o.amount) || 0, o.currency || 'INR'),
                    },
                    {
                      key: 'status',
                      header: 'Status',
                      render: (o) => (
                        <StatusPill tone={statusTone(o.status === 'success' ? 'completed' : o.status)}>
                          {humaniseCode(o.status)}
                        </StatusPill>
                      ),
                    },
                    {
                      key: 'gateway_txn',
                      header: 'Gateway TXN / Detail',
                      render: (o) => (
                        <span>
                          {o.gateway_txn_id ? <span className="cx-mono">{o.gateway_txn_id}</span> : <span className="cx-muted">—</span>}
                          {o.result_message ? ` · ${o.result_message}` : ''}
                        </span>
                      ),
                    },
                    {
                      key: 'action',
                      header: '',
                      render: (o) =>
                        o.status === 'created' || o.status === 'pending' ? (
                          <Button variant="secondary" size="sm" onClick={() => void checkPaytmOrder(o.order_id)}>
                            Check status
                          </Button>
                        ) : activePaytmOrderId === o.order_id ? (
                          <span className="cx-muted">Settled</span>
                        ) : null,
                    },
                  ]}
                />
              </Card>
            </section>
          ) : null}

          <Dialog
            open={addOpen}
            title="Add credits"
            description={
              paytmConfig?.configured
                ? 'Pay online via Paytm or add demo credits in INR, USD, EUR, GBP, or AED.'
                : 'Choose a currency and amount to credit your wallet for paid LLM inference.'
            }
            onClose={closeAdd}
            dismissible={!adding && !paytmSubmitting}
          >
            <form onSubmit={submitAdd} className="cx-form" noValidate>
              <Field label="Currency">
                {({ inputId }) => (
                  <Select
                    id={inputId}
                    aria-label="Top-up currency"
                    value={topUpCurrency}
                    onChange={(e) => {
                      setTopUpCurrency(e.target.value as CurrencyCode)
                      setAddError(null)
                    }}
                  >
                    {CURRENCY_OPTIONS.map((c) => (
                      <option key={c.code} value={c.code}>
                        {c.code} ({c.symbol}) — {c.label}
                      </option>
                    ))}
                  </Select>
                )}
              </Field>
              <div className="llm-billing-presets" role="group" aria-label="Quick credit amounts">
                {presetAmounts.map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    className={`llm-billing-preset${amountText === String(preset) ? ' is-active' : ''}`}
                    onClick={() => {
                      setAmountText(String(preset))
                      setAddError(null)
                    }}
                  >
                    {formatMoney(preset, topUpCurrency)}
                  </button>
                ))}
              </div>
              <Field label={`Amount (${CURRENCIES[topUpCurrency].symbol})`} error={addError ?? undefined} hint={topUpHint}>
                {({ inputId, describedBy, invalid }) => (
                  <TextInput
                    id={inputId}
                    value={amountText}
                    onChange={(e) => {
                      setAmountText(e.target.value)
                      setAddError(null)
                    }}
                    inputMode="decimal"
                    autoComplete="off"
                    aria-describedby={describedBy}
                    aria-invalid={invalid}
                    data-autofocus
                    placeholder={topUpCurrency === 'INR' ? 'e.g. 500' : 'e.g. 25'}
                  />
                )}
              </Field>
              <div className="cx-dialog__foot cx-dialog__foot--inline">
                <Button variant="ghost" onClick={closeAdd} disabled={adding || paytmSubmitting}>
                  Cancel
                </Button>
                {paytmConfig?.configured ? (
                  <Button
                    variant="secondary"
                    type="button"
                    disabled={adding || paytmSubmitting}
                    onClick={() => {
                      const parsed = parseTopUpAmount(amountText, topUpCurrency)
                      if ('error' in parsed) {
                        setAddError(parsed.error)
                        return
                      }
                      const inrAmount = topUpCurrency === 'INR' ? parsed.amount : convertToInr(parsed.amount, topUpCurrency)
                      void startPaytmCheckout(inrAmount)
                    }}
                  >
                    <CreditCard size={14} /> {paytmSubmitting ? 'Starting Paytm…' : 'Pay with Paytm'}
                  </Button>
                ) : null}
                <Button variant="primary" type="submit" disabled={adding || paytmSubmitting}>
                  {adding ? 'Adding…' : 'Add credits'}
                </Button>
              </div>
            </form>
          </Dialog>

          <Dialog
            open={budgetOpen}
            title="Monthly spend limit"
            description="Set a monthly INR target for spending alerts across your account."
            onClose={() => setBudgetOpen(false)}
            dismissible={!budgetSaving}
          >
            <form onSubmit={submitBudget} className="cx-form" noValidate>
              <Field label="Monthly limit (₹ INR)" error={budgetError ?? undefined}>
                {({ inputId, describedBy, invalid }) => (
                  <TextInput
                    id={inputId}
                    value={budgetInput}
                    onChange={(e) => setBudgetInput(e.target.value)}
                    inputMode="decimal"
                    aria-describedby={describedBy}
                    aria-invalid={invalid}
                    data-autofocus
                    placeholder="2500"
                  />
                )}
              </Field>
              <label className="llm-billing-checkbox">
                <input
                  type="checkbox"
                  checked={alertsEnabled}
                  onChange={(e) => setAlertsEnabled(e.target.checked)}
                />
                <span>Enable low-balance &amp; spending alerts</span>
              </label>
              <div className="cx-dialog__foot cx-dialog__foot--inline">
                <Button variant="ghost" onClick={() => setBudgetOpen(false)} disabled={budgetSaving}>
                  Cancel
                </Button>
                <Button variant="primary" type="submit" disabled={budgetSaving}>
                  {budgetSaving ? 'Saving…' : 'Save limit'}
                </Button>
              </div>
            </form>
          </Dialog>
        </div>
      </div>
    </div>
  )
}
