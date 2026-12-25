import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useOutletContext } from 'react-router-dom'
import {
  Activity,
  AlertCircle,
  ArrowDownLeft,
  ArrowDownUp,
  ArrowUpRight,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Coins,
  Copy,
  CreditCard,
  Download,
  ExternalLink,
  Eye,
  Gauge,
  Info,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  Wallet,
  X,
  XCircle,
} from 'lucide-react'
import {
  CURRENCY_OPTIONS,
  convertCurrency,
  formatMoney as formatConvertedMoney,
  normalizeCurrency,
  usePreferredCurrency,
  type CurrencyCode,
} from '../../../lib/currency'
import { usePageMeta } from '../../../lib/hooks'
import { CustomerApiError, defaultMessage } from '../../customer/data/http'
import { formatRelativeTime, humaniseCode } from '../../customer/data/selectors'
import type { ConsoleTheme } from '../../customer/shell/useConsoleTheme'
import { Dialog } from '../../customer/ui/Dialog'
import {
  fetchPaymentOrderStatus,
  fetchPaymentOrders,
  fetchWalletTransactionPage,
  type PaymentOrderSummary,
  type WalletTransactionPage,
  type WalletTransactionRecord,
} from '../data/ordersHistoryClient'
import {
  fetchUsage,
  formatPrice,
  type InferenceUsageRecord,
  type UsageSummary,
} from '../data/chatClient'
import { LLM_PATHS } from '../paths'

const PAGE_SIZE = 20
const TRANSACTION_PAGE_SIZE = 20

type UsageState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: UsageSummary; fetchedAt: string }

type PaymentState = {
  loading: boolean
  transactionPage: WalletTransactionPage | null
  transactionsError: string | null
  paymentOrders: PaymentOrderSummary[] | null
  paymentOrdersReady: boolean
  paymentOrdersError: string | null
}

type StatusFilter = 'all' | 'success' | 'failed' | 'pending' | 'interrupted' | 'not_started'
type SortOption = 'newest' | 'oldest' | 'cost_desc' | 'tokens_desc' | 'latency_desc'
type DatePreset = 'all' | 'today' | '7d' | '30d' | 'custom'
type TxDirectionFilter = 'all' | 'credit' | 'debit'

type Filters = {
  search: string
  from: string
  to: string
  status: StatusFilter
  model: string
  provider: string
}

const emptyFilters: Filters = {
  search: '',
  from: '',
  to: '',
  status: 'all',
  model: '',
  provider: '',
}

function messageFor(error: unknown): string {
  if (error instanceof CustomerApiError) return error.message
  if (error instanceof Error && error.message) return error.message
  return defaultMessage('server')
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(value)
}

function formatInferenceCost(amountInr: number, currency: CurrencyCode): string {
  const converted = currency === 'INR' ? amountInr : convertCurrency(amountInr, 'INR', currency)
  try {
    return formatPrice(converted, currency)
  } catch {
    return `${converted.toFixed(4)} ${currency}`
  }
}

function formatWalletMoney(amount: number, sourceCurrency: string, displayCurrency: CurrencyCode): string {
  const from = normalizeCurrency(sourceCurrency, displayCurrency)
  const converted = from === displayCurrency ? amount : convertCurrency(amount, from, displayCurrency)
  try {
    return formatConvertedMoney(converted, displayCurrency)
  } catch {
    return `${converted.toFixed(2)} ${displayCurrency}`
  }
}

function formatDate(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? '—'
    : new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}

function toLocalDateInput(date: Date): string {
  const y = date.getFullYear()
  const m = String(date.getMonth() + 1).padStart(2, '0')
  const d = String(date.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

function presetDateRange(preset: Exclude<DatePreset, 'custom'>): { from: string; to: string } {
  if (preset === 'all') return { from: '', to: '' }
  const now = new Date()
  const to = toLocalDateInput(now)
  const start = new Date(now)
  if (preset === '7d') start.setDate(start.getDate() - 6)
  if (preset === '30d') start.setDate(start.getDate() - 29)
  return { from: toLocalDateInput(start), to }
}

function statusLabel(status: string): string {
  const normalized = status.toLowerCase()
  if (normalized === 'success' || normalized === 'completed') return 'Successful'
  if (normalized === 'timeout') return 'Timed out'
  if (normalized === 'reversed') return 'Reversed'
  if (normalized === 'failed') return 'Failed'
  if (normalized === 'interrupted') return 'Interrupted'
  if (normalized === 'not_started') return 'Not started'
  if (normalized === 'pending' || normalized === 'created' || normalized === 'processing') return 'Pending'
  return status ? humaniseCode(status) : 'Unknown'
}

function statusClass(status: string): string {
  const normalized = status.toLowerCase()
  if (normalized === 'success' || normalized === 'completed') return 'llm-history-status--success'
  if (normalized === 'failed' || normalized === 'timeout' || normalized === 'reversed') {
    return 'llm-history-status--failed'
  }
  if (normalized === 'interrupted') return 'llm-history-status--warning'
  if (normalized === 'not_started') return 'llm-history-status--neutral'
  return 'llm-history-status--pending'
}

function StatusIcon({ status }: { status: string }) {
  const normalized = status.toLowerCase()
  if (normalized === 'success' || normalized === 'completed') return <CheckCircle2 size={13} aria-hidden />
  if (normalized === 'failed' || normalized === 'timeout' || normalized === 'reversed') {
    return <XCircle size={13} aria-hidden />
  }
  if (normalized === 'interrupted') return <AlertCircle size={13} aria-hidden />
  return <Clock size={13} aria-hidden />
}

function rowMatches(row: InferenceUsageRecord, filters: Filters): boolean {
  const query = filters.search.trim().toLowerCase()
  if (query && ![row.id, row.model, row.provider].some((value) => value.toLowerCase().includes(query))) {
    return false
  }
  if (filters.status !== 'all') {
    const status = row.status.toLowerCase()
    if (filters.status === 'success' && status !== 'success') return false
    if (filters.status === 'failed' && status !== 'failed' && status !== 'timeout' && status !== 'reversed') {
      return false
    }
    if (filters.status === 'pending' && status !== 'pending' && status !== 'created' && status !== 'processing') {
      return false
    }
    if (filters.status === 'interrupted' && status !== 'interrupted') return false
    if (filters.status === 'not_started' && status !== 'not_started') return false
  }
  if (filters.model && row.model.toLowerCase() !== filters.model.toLowerCase()) {
    return false
  }
  if (filters.provider && row.provider.toLowerCase() !== filters.provider.toLowerCase()) {
    return false
  }
  if (filters.from || filters.to) {
    if (!row.createdAt) return false
    const created = new Date(row.createdAt).getTime()
    if (!Number.isFinite(created)) return false
    if (filters.from && created < new Date(`${filters.from}T00:00:00`).getTime()) return false
    if (filters.to && created > new Date(`${filters.to}T23:59:59.999`).getTime()) return false
  }
  return true
}

function sortRows(rows: InferenceUsageRecord[], sort: SortOption): InferenceUsageRecord[] {
  const copy = [...rows]
  copy.sort((a, b) => {
    if (sort === 'cost_desc') return b.cost - a.cost || b.totalTokens - a.totalTokens
    if (sort === 'tokens_desc') return b.totalTokens - a.totalTokens || b.cost - a.cost
    if (sort === 'latency_desc') return (b.latencyMs ?? -1) - (a.latencyMs ?? -1)
    const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0
    const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0
    const safeA = Number.isFinite(ta) ? ta : 0
    const safeB = Number.isFinite(tb) ? tb : 0
    return sort === 'oldest' ? safeA - safeB : safeB - safeA
  })
  return copy
}

function csvCell(value: string | number | null | undefined): string {
  const raw = value === null || value === undefined ? '' : String(value)
  const neutralized = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw
  return `"${neutralized.replace(/"/g, '""')}"`
}

function triggerCsvDownload(filename: string, headers: string[], rows: Array<Array<string | number | null | undefined>>) {
  const lines = [headers.map(csvCell).join(','), ...rows.map((row) => row.map(csvCell).join(','))]
  const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  URL.revokeObjectURL(url)
}

function truncateId(id: string): string {
  return id.length > 10 ? `${id.slice(0, 8)}…` : id
}

function txTypeLabel(tx: WalletTransactionRecord): string {
  const key = tx.type.toLowerCase()
  if (key === 'top_up' || key === 'wallet_recharge') return 'Top-up'
  if (key === 'llm_usage') return 'LLM usage'
  if (key === 'usage_charge') return 'Usage charge'
  if (key === 'admin_credit') return 'Admin credit'
  if (key === 'refund') return 'Refund'
  return humaniseCode(tx.type)
}

export default function OrdersHistoryPage() {
  usePageMeta('Orders & History · LLM Portal', 'Review inference activity, usage costs and wallet transactions.')
  const theme = useOutletContext<ConsoleTheme | undefined>() ?? 'forest'
  const [displayCurrency, setDisplayCurrency] = usePreferredCurrency()

  const [usage, setUsage] = useState<UsageState>({ status: 'loading' })
  const [refreshKey, setRefreshKey] = useState(0)
  const [refreshToast, setRefreshToast] = useState(false)
  const hasManualRefreshRef = useRef(false)

  const [activeTab, setActiveTab] = useState<'inference' | 'payments'>('inference')
  const [filters, setFilters] = useState<Filters>(emptyFilters)
  const [datePreset, setDatePreset] = useState<DatePreset>('all')
  const [sortBy, setSortBy] = useState<SortOption>('newest')
  const [page, setPage] = useState(0)
  const [selectedRecord, setSelectedRecord] = useState<InferenceUsageRecord | null>(null)

  const [copiedId, setCopiedId] = useState<string | null>(null)
  const copyTimerRef = useRef<number | null>(null)

  // Payment tab state
  const [transactionPageNumber, setTransactionPageNumber] = useState(0)
  const [paymentRefreshKey, setPaymentRefreshKey] = useState(0)
  const [txSearch, setTxSearch] = useState('')
  const [txDirection, setTxDirection] = useState<TxDirectionFilter>('all')
  const [checkingOrderId, setCheckingOrderId] = useState<string | null>(null)
  const [orderStatusNotice, setOrderStatusNotice] = useState<{ tone: 'success' | 'error' | 'info'; text: string } | null>(null)
  const [payments, setPayments] = useState<PaymentState>({
    loading: false,
    transactionPage: null,
    transactionsError: null,
    paymentOrders: null,
    paymentOrdersReady: false,
    paymentOrdersError: null,
  })

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    setUsage({ status: 'loading' })
    fetchUsage(controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return
        setUsage({ status: 'ready', data, fetchedAt: new Date().toISOString() })
        if (hasManualRefreshRef.current) {
          hasManualRefreshRef.current = false
          setRefreshToast(true)
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) {
          hasManualRefreshRef.current = false
          setUsage({ status: 'error', message: messageFor(error) })
        }
      })
    return () => controller.abort()
  }, [refreshKey])

  useEffect(() => {
    if (!refreshToast) return
    const timer = window.setTimeout(() => setRefreshToast(false), 3500)
    return () => window.clearTimeout(timer)
  }, [refreshToast])

  useEffect(() => {
    if (activeTab !== 'payments') return
    const controller = new AbortController()
    setPayments((current) => ({ ...current, loading: true, transactionsError: null, paymentOrdersError: null }))
    const offset = transactionPageNumber * TRANSACTION_PAGE_SIZE

    Promise.allSettled([
      fetchWalletTransactionPage(TRANSACTION_PAGE_SIZE, offset, controller.signal),
      fetchPaymentOrders(controller.signal),
    ]).then(([transactionResult, paymentResult]) => {
      if (controller.signal.aborted) return
      setPayments({
        loading: false,
        transactionPage: transactionResult.status === 'fulfilled' ? transactionResult.value : null,
        transactionsError: transactionResult.status === 'rejected' ? messageFor(transactionResult.reason) : null,
        paymentOrders: paymentResult.status === 'fulfilled' ? paymentResult.value.orders : null,
        paymentOrdersReady: paymentResult.status === 'fulfilled' && paymentResult.value.table_ready,
        paymentOrdersError: paymentResult.status === 'rejected' ? messageFor(paymentResult.reason) : null,
      })
    })
    return () => controller.abort()
  }, [activeTab, paymentRefreshKey, transactionPageNumber])

  const copyText = useCallback((value: string) => {
    if (!navigator.clipboard?.writeText) return
    navigator.clipboard
      .writeText(value)
      .then(() => {
        setCopiedId(value)
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current)
        copyTimerRef.current = window.setTimeout(() => setCopiedId(null), 1600)
      })
      .catch(() => {
        // Ignore clipboard denial silently
      })
  }, [])

  const handleManualRefresh = () => {
    hasManualRefreshRef.current = true
    setRefreshToast(false)
    setRefreshKey((current) => current + 1)
    if (activeTab === 'payments') {
      setPaymentRefreshKey((current) => current + 1)
      setTransactionPageNumber(0)
    }
  }

  const handleCheckPaymentOrder = useCallback(async (orderId: string) => {
    setCheckingOrderId(orderId)
    setOrderStatusNotice(null)
    try {
      const updated = await fetchPaymentOrderStatus(orderId)
      setPayments((current) => {
        if (!current.paymentOrders) return current
        return {
          ...current,
          paymentOrders: current.paymentOrders.map((order) => (order.order_id === updated.order_id ? updated : order)),
        }
      })
      const norm = updated.status.toLowerCase()
      if (norm === 'success' || norm === 'completed') {
        setOrderStatusNotice({ tone: 'success', text: `Payment order ${updated.order_id} confirmed.` })
        setPaymentRefreshKey((current) => current + 1)
      } else if (norm === 'failed' || norm === 'reversed') {
        setOrderStatusNotice({
          tone: 'error',
          text: updated.result_message || `Payment order ${updated.order_id} failed.`,
        })
      } else {
        setOrderStatusNotice({
          tone: 'info',
          text: `Payment order ${updated.order_id} is currently ${statusLabel(updated.status).toLowerCase()}.`,
        })
      }
    } catch (error) {
      setOrderStatusNotice({ tone: 'error', text: messageFor(error) })
    } finally {
      setCheckingOrderId(null)
    }
  }, [])

  const usageData = usage.status === 'ready' ? usage.data : null

  const availableModels = useMemo(() => {
    const models = new Set<string>()
    for (const row of usageData?.records ?? []) {
      if (row.model) models.add(row.model)
    }
    return [...models].sort((a, b) => a.localeCompare(b))
  }, [usageData])

  const availableProviders = useMemo(() => {
    const providers = new Set<string>()
    for (const row of usageData?.records ?? []) {
      if (row.provider) providers.add(row.provider)
    }
    return [...providers].sort((a, b) => a.localeCompare(b))
  }, [usageData])

  const statusBreakdown = useMemo(() => {
    const records = usageData?.records ?? []
    let interrupted = 0
    let notStarted = 0
    for (const row of records) {
      const s = row.status.toLowerCase()
      if (s === 'interrupted') interrupted += 1
      else if (s === 'not_started') notStarted += 1
    }
    return { interrupted, notStarted }
  }, [usageData])

  const filteredAndSortedRows = useMemo(() => {
    const matched = (usageData?.records ?? []).filter((row) => rowMatches(row, filters))
    return sortRows(matched, sortBy)
  }, [usageData, filters, sortBy])

  const pageCount = Math.max(1, Math.ceil(filteredAndSortedRows.length / PAGE_SIZE))
  const safePage = Math.min(page, pageCount - 1)
  const pageRows = filteredAndSortedRows.slice(safePage * PAGE_SIZE, (safePage + 1) * PAGE_SIZE)

  const activeFilterCount = useMemo(() => {
    let count = 0
    if (filters.search.trim()) count += 1
    if (filters.from) count += 1
    if (filters.to) count += 1
    if (filters.status !== 'all') count += 1
    if (filters.model) count += 1
    if (filters.provider) count += 1
    return count
  }, [filters])

  const updateFilter = <K extends keyof Filters>(key: K, value: Filters[K]) => {
    setFilters((current) => ({ ...current, [key]: value }))
    if (key === 'from' || key === 'to') setDatePreset('custom')
    setPage(0)
  }

  const applyDatePreset = (preset: Exclude<DatePreset, 'custom'>) => {
    const range = presetDateRange(preset)
    setDatePreset(preset)
    setFilters((current) => ({ ...current, from: range.from, to: range.to }))
    setPage(0)
  }

  const clearFilters = () => {
    setFilters(emptyFilters)
    setDatePreset('all')
    setPage(0)
  }

  const exportInferenceCsv = () => {
    if (!filteredAndSortedRows.length) return
    const headers = [
      'Order ID',
      'Date (ISO)',
      'Model',
      'Provider',
      'Input Tokens',
      'Output Tokens',
      'Total Tokens',
      'Latency (ms)',
      `Recorded Cost (${displayCurrency})`,
      'Payment Method',
      'Status',
      'Error Message',
    ]
    const rows = filteredAndSortedRows.map((row) => [
      row.id,
      row.createdAt ?? '',
      row.model,
      row.provider,
      row.inputTokens,
      row.outputTokens,
      row.totalTokens,
      row.latencyMs ?? '',
      (displayCurrency === 'INR' ? row.cost : convertCurrency(row.cost, 'INR', displayCurrency)).toFixed(6),
      'Usage only',
      statusLabel(row.status),
      row.errorMessage ?? '',
    ])
    triggerCsvDownload(`inferxe-llm-inference-history-${toLocalDateInput(new Date())}.csv`, headers, rows)
  }

  const walletTransactions = payments.transactionPage?.transactions ?? []
  const filteredTransactions = useMemo(() => {
    const q = txSearch.trim().toLowerCase()
    return walletTransactions.filter((tx) => {
      if (txDirection !== 'all' && tx.direction !== txDirection) return false
      if (!q) return true
      return [tx.id, tx.description, tx.type, tx.transactionReference ?? '', tx.usageCategory ?? ''].some((val) =>
        val.toLowerCase().includes(q),
      )
    })
  }, [walletTransactions, txDirection, txSearch])

  const walletPageSummary = useMemo(() => {
    let credits = 0
    let debits = 0
    let creditCount = 0
    let debitCount = 0
    for (const tx of walletTransactions) {
      const normalizedAmt = convertCurrency(tx.amount, normalizeCurrency(tx.currency, 'INR'), displayCurrency)
      if (tx.direction === 'credit') {
        creditCount += 1
        credits += normalizedAmt
      } else {
        debitCount += 1
        debits += normalizedAmt
      }
    }
    return { credits, debits, creditCount, debitCount, net: credits - debits }
  }, [walletTransactions, displayCurrency])

  const exportTransactionsCsv = () => {
    if (!filteredTransactions.length) return
    const headers = [
      'Transaction ID',
      'Date (ISO)',
      'Type',
      'Direction',
      'Description',
      'Amount',
      'Currency',
      'Balance After',
      'Status',
      'Reference',
    ]
    const rows = filteredTransactions.map((tx) => [
      tx.id,
      tx.createdAt,
      txTypeLabel(tx),
      tx.direction,
      tx.description,
      tx.amount,
      tx.currency,
      tx.balanceAfter ?? '',
      statusLabel(tx.status),
      tx.transactionReference ?? '',
    ])
    triggerCsvDownload(`inferxe-llm-wallet-transactions-${toLocalDateInput(new Date())}.csv`, headers, rows)
  }

  const successRate =
    usageData && usageData.requests > 0 ? Math.round((usageData.successful / usageData.requests) * 1000) / 10 : null

  const paymentTabCount =
    payments.transactionPage !== null || payments.paymentOrders !== null
      ? (payments.transactionPage?.transactions.length ?? 0) + (payments.paymentOrders?.length ?? 0)
      : null

  const selectedInputPct =
    selectedRecord && selectedRecord.totalTokens > 0
      ? Math.round((selectedRecord.inputTokens / selectedRecord.totalTokens) * 100)
      : 0

  return (
    <div className="llm-page">
      <div className="cx-app llm-models-host" data-cx-theme={theme}>
        <div className="cx-content llm-models-content llm-orders-page">
        <header className="llm-page-header llm-orders-header">
          <div className="llm-page-header__main">
            <h1 className="llm-page-header__title">Orders &amp; History</h1>
            <p className="llm-page-header__sub">
              Review your inference records, usage costs, latency and wallet activity.
            </p>
          </div>
          <div className="llm-orders-header__actions">
            {usage.status === 'ready' ? (
              <span className="llm-history-updated" title={formatDate(usage.fetchedAt)}>
                <Clock size={13} aria-hidden /> Updated {formatRelativeTime(usage.fetchedAt)}
              </span>
            ) : null}
            <button
              type="button"
              className="cx-btn cx-btn--secondary cx-btn--sm"
              disabled={usage.status === 'loading'}
              onClick={handleManualRefresh}
            >
              <RefreshCw size={15} className={usage.status === 'loading' ? 'spin' : undefined} aria-hidden />
              Refresh
            </button>
            <select
              className="cx-select llm-history-currency"
              aria-label="Display currency"
              value={displayCurrency}
              onChange={(event) => setDisplayCurrency(event.target.value as CurrencyCode)}
            >
              {CURRENCY_OPTIONS.map((option) => (
                <option key={option.code} value={option.code}>
                  {option.code} ({option.symbol})
                </option>
              ))}
            </select>
            <Link to={LLM_PATHS.billing} className="cx-btn cx-btn--ghost cx-btn--sm">
              <Coins size={14} aria-hidden /> Billing
            </Link>
          </div>
        </header>

        {refreshToast ? (
          <div className="llm-alert llm-alert--success" role="status">
            <CheckCircle2 size={16} aria-hidden />
            <span>History refreshed from the inference service.</span>
          </div>
        ) : null}

        {usage.status === 'error' ? (
          <div className="llm-alert llm-alert--error" role="alert">
            <XCircle size={16} aria-hidden />
            <span>{usage.message}</span>
            <button
              type="button"
              className="llm-history-inline-action"
              onClick={handleManualRefresh}
            >
              Try again
            </button>
          </div>
        ) : null}

        {usageData ? (
          <div className="llm-history-summary-wrap">
            <section className="llm-history-stats" aria-label="Inference order summary">
              <SummaryCard
                icon={<Activity size={15} aria-hidden />}
                label="Total Orders"
                value={formatNumber(usageData.requests)}
                detail={usageData.requests >= 1000 ? 'Latest 1,000 cap reached' : 'Recorded requests'}
              />
              <SummaryCard
                icon={<CheckCircle2 size={15} aria-hidden />}
                label="Successful"
                value={formatNumber(usageData.successful)}
                tone="success"
                detail={successRate !== null ? `${successRate}% success rate` : 'No requests yet'}
              />
              <SummaryCard
                icon={<XCircle size={15} aria-hidden />}
                label="Failed"
                value={formatNumber(usageData.failed)}
                tone={usageData.failed > 0 ? 'failed' : undefined}
                detail={
                  statusBreakdown.interrupted > 0 || statusBreakdown.notStarted > 0
                    ? `${statusBreakdown.interrupted} interrupted · ${statusBreakdown.notStarted} not started`
                    : usageData.failed > 0
                      ? 'Includes timeouts'
                      : 'All clean'
                }
              />
              <SummaryCard
                icon={<Sparkles size={15} aria-hidden />}
                label="Total Tokens Used"
                value={formatNumber(usageData.tokens)}
                detail={`${formatNumber(usageData.inputTokens)} in · ${formatNumber(usageData.outputTokens)} out`}
              />
              <SummaryCard
                icon={<Gauge size={15} aria-hidden />}
                label="Total Amount Spent"
                value={formatInferenceCost(usageData.cost, displayCurrency)}
                detail={
                  usageData.avgLatencyMs !== null
                    ? `Avg latency ${formatNumber(usageData.avgLatencyMs)} ms`
                    : 'Recorded inference cost'
                }
              />
            </section>
            <p className="llm-history-disclaimer">
              <Info size={14} aria-hidden />
              <span>
                Summary and inference history include up to the latest 1,000 recorded requests. Recorded inference costs are
                not wallet charges; wallet activity is listed separately.
              </span>
            </p>
          </div>
        ) : usage.status === 'loading' ? (
          <section className="llm-history-stats llm-history-stats--loading" role="status" aria-label="Loading inference history">
            {Array.from({ length: 5 }).map((_, index) => (
              <div key={index} className="llm-history-stat llm-history-stat--skeleton" aria-hidden="true">
                <span className="llm-history-skel llm-history-skel--label" />
                <span className="llm-history-skel llm-history-skel--value" />
                <span className="llm-history-skel llm-history-skel--sub" />
              </div>
            ))}
          </section>
        ) : null}

        <div className="llm-history-tabs" role="tablist" aria-label="History type">
          <button
            type="button"
            role="tab"
            id="llm-inference-tab"
            aria-selected={activeTab === 'inference'}
            aria-controls="llm-inference-panel"
            className={`llm-history-tab${activeTab === 'inference' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('inference')}
          >
            <ArrowDownUp size={15} aria-hidden />
            <span>Inference History</span>
            {usageData ? <span className="llm-history-tab__count">{formatNumber(usageData.requests)}</span> : null}
          </button>
          <button
            type="button"
            role="tab"
            id="llm-payments-tab"
            aria-selected={activeTab === 'payments'}
            aria-controls="llm-payments-panel"
            className={`llm-history-tab${activeTab === 'payments' ? ' is-active' : ''}`}
            onClick={() => setActiveTab('payments')}
          >
            <Wallet size={15} aria-hidden />
            <span>Payment / Transaction History</span>
            {paymentTabCount !== null ? <span className="llm-history-tab__count">{formatNumber(paymentTabCount)}</span> : null}
          </button>
        </div>

        {activeTab === 'inference' ? (
          <section
            className="llm-panel llm-page-card llm-history-panel"
            id="llm-inference-panel"
            role="tabpanel"
            aria-labelledby="llm-inference-tab"
          >
            <header className="llm-page-card__head llm-history-card-head">
              <div>
                <h2 className="llm-page-card__title">
                  <ArrowDownUp size={17} aria-hidden /> Inference History
                </h2>
                <p className="llm-page-card__sub">
                  Each row is an existing inference request record; no duplicate orders are created.
                </p>
              </div>
              <div className="llm-history-card-head__actions">
                {usageData ? <span className="llm-pill">{formatNumber(filteredAndSortedRows.length)} matching</span> : null}
                <button
                  type="button"
                  className="cx-btn cx-btn--secondary cx-btn--sm"
                  onClick={exportInferenceCsv}
                  disabled={!filteredAndSortedRows.length}
                >
                  <Download size={14} aria-hidden /> Export CSV
                </button>
              </div>
            </header>

            <div className="llm-history-filter-panel" aria-label="Inference history filters">
              <div className="llm-history-filter-top">
                <div className="llm-history-search">
                  <Search size={15} className="llm-history-search__icon" aria-hidden />
                  <input
                    aria-label="Search inference history"
                    value={filters.search}
                    onChange={(event) => updateFilter('search', event.target.value)}
                    placeholder="Search Order ID, model or provider…"
                  />
                  {filters.search ? (
                    <button
                      type="button"
                      className="llm-history-search__clear"
                      aria-label="Clear search"
                      onClick={() => updateFilter('search', '')}
                    >
                      <X size={14} aria-hidden />
                    </button>
                  ) : null}
                </div>

                <div className="llm-history-presets" role="group" aria-label="Quick date range">
                  {(
                    [
                      { id: 'all', label: 'All time' },
                      { id: 'today', label: 'Today' },
                      { id: '7d', label: '7d' },
                      { id: '30d', label: '30d' },
                    ] as const
                  ).map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={`llm-history-preset${datePreset === preset.id ? ' is-active' : ''}`}
                      onClick={() => applyDatePreset(preset.id)}
                    >
                      {preset.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="llm-history-filters">
                <label className="llm-history-field">
                  <span>From</span>
                  <input
                    type="date"
                    aria-label="From date"
                    value={filters.from}
                    onChange={(event) => updateFilter('from', event.target.value)}
                  />
                </label>
                <label className="llm-history-field">
                  <span>To</span>
                  <input
                    type="date"
                    aria-label="To date"
                    value={filters.to}
                    onChange={(event) => updateFilter('to', event.target.value)}
                  />
                </label>
                <label className="llm-history-field">
                  <span>Status</span>
                  <select
                    aria-label="Filter by status"
                    value={filters.status}
                    onChange={(event) => updateFilter('status', event.target.value as StatusFilter)}
                  >
                    <option value="all">All statuses</option>
                    <option value="success">Successful</option>
                    <option value="failed">Failed</option>
                    <option value="pending">Pending</option>
                    <option value="interrupted">Interrupted</option>
                    <option value="not_started">Not started</option>
                  </select>
                </label>
                <label className="llm-history-field">
                  <span>Model</span>
                  <select
                    aria-label="Filter by model"
                    value={filters.model}
                    onChange={(event) => updateFilter('model', event.target.value)}
                  >
                    <option value="">All models</option>
                    {availableModels.map((model) => (
                      <option key={model} value={model}>
                        {model}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="llm-history-field">
                  <span>Provider</span>
                  <select
                    aria-label="Filter by provider"
                    value={filters.provider}
                    onChange={(event) => updateFilter('provider', event.target.value)}
                  >
                    <option value="">All providers</option>
                    {availableProviders.map((provider) => (
                      <option key={provider} value={provider}>
                        {provider}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="llm-history-field">
                  <span>Sort</span>
                  <select
                    aria-label="Sort inference records"
                    value={sortBy}
                    onChange={(event) => {
                      setSortBy(event.target.value as SortOption)
                      setPage(0)
                    }}
                  >
                    <option value="newest">Newest first</option>
                    <option value="oldest">Oldest first</option>
                    <option value="cost_desc">Highest cost</option>
                    <option value="tokens_desc">Most tokens</option>
                    <option value="latency_desc">Slowest latency</option>
                  </select>
                </label>
                <button
                  type="button"
                  className="llm-history-clear-btn"
                  onClick={clearFilters}
                  disabled={activeFilterCount === 0}
                >
                  <X size={13} aria-hidden />
                  Clear{activeFilterCount > 0 ? ` (${activeFilterCount})` : ''}
                </button>
              </div>
            </div>

            {usage.status === 'loading' ? (
              <div className="llm-history-loading" role="status">
                <Loader2 size={16} className="spin" aria-hidden /> Loading inference records…
              </div>
            ) : usage.status === 'error' ? (
              <div className="llm-history-empty">
                <div className="llm-history-empty__icon llm-history-empty__icon--error">
                  <ArrowDownUp size={22} aria-hidden />
                </div>
                <strong>Inference history is unavailable.</strong>
                <p>Retry when the inference service is reachable.</p>
                <button type="button" className="cx-btn cx-btn--secondary cx-btn--sm" onClick={handleManualRefresh}>
                  <RefreshCw size={14} aria-hidden /> Try again
                </button>
              </div>
            ) : usageData && filteredAndSortedRows.length === 0 ? (
              <div className="llm-history-empty">
                <div className="llm-history-empty__icon">
                  <Search size={22} aria-hidden />
                </div>
                <strong>{usageData.records.length ? 'No records match these filters.' : 'No inference records yet.'}</strong>
                <p>
                  {usageData.records.length
                    ? 'Adjust the search or filters to see other records.'
                    : 'Inference requests made with your account will appear here.'}
                </p>
                {usageData.records.length ? (
                  <button type="button" className="cx-btn cx-btn--secondary cx-btn--sm" onClick={clearFilters}>
                    Clear filters
                  </button>
                ) : (
                  <Link to={LLM_PATHS.playground} className="cx-btn cx-btn--primary cx-btn--sm">
                    <Sparkles size={14} aria-hidden /> Open Playground
                  </Link>
                )}
              </div>
            ) : usageData ? (
              <>
                <div className="cx-table-wrap llm-history-table-wrap">
                  <table className="cx-table cx-table--stack llm-history-table">
                    <thead>
                      <tr>
                        <th scope="col">Order ID</th>
                        <th scope="col">Date</th>
                        <th scope="col">Model</th>
                        <th scope="col">Provider</th>
                        <th scope="col" className="is-num">Tokens Used</th>
                        <th scope="col" className="is-num">Latency</th>
                        <th scope="col" className="is-num">Amount</th>
                        <th scope="col">Payment Method</th>
                        <th scope="col">Status</th>
                        <th scope="col" className="is-num">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pageRows.map((row) => (
                        <tr key={row.id}>
                          <td data-label="Order ID">
                            <span className="llm-history-id-cell">
                              <code title={row.id}>{truncateId(row.id)}</code>
                              <CopyIdButton value={row.id} label={`Copy order ID ${row.id}`} copied={copiedId === row.id} onCopy={copyText} />
                            </span>
                          </td>
                          <td data-label="Date">
                            <div className="llm-history-date-cell">
                              <span className="cx-nowrap">{formatDate(row.createdAt)}</span>
                              {row.createdAt ? <small>{formatRelativeTime(row.createdAt)}</small> : null}
                            </div>
                          </td>
                          <td data-label="Model">
                            <span className="llm-history-model" title={row.model}>
                              {row.model}
                            </span>
                          </td>
                          <td data-label="Provider">
                            <span className="llm-history-provider">{row.provider}</span>
                          </td>
                          <td data-label="Tokens Used" className="is-num">
                            <div className="llm-history-num-cell">
                              <strong>{formatNumber(row.totalTokens)}</strong>
                              <small>
                                {formatNumber(row.inputTokens)} / {formatNumber(row.outputTokens)}
                              </small>
                            </div>
                          </td>
                          <td data-label="Latency" className="is-num">
                            <span className="llm-history-latency">
                              {row.latencyMs === null ? '—' : `${formatNumber(row.latencyMs)} ms`}
                            </span>
                          </td>
                          <td data-label="Amount" className="is-num">
                            <strong className="llm-history-amount">{formatInferenceCost(row.cost, displayCurrency)}</strong>
                          </td>
                          <td data-label="Payment Method">
                            <span
                              className="llm-history-method"
                              title="Inference usage is recorded but not deducted from the wallet."
                            >
                              Usage only
                            </span>
                          </td>
                          <td data-label="Status">
                            <span className={`llm-history-status ${statusClass(row.status)}`}>
                              <StatusIcon status={row.status} />
                              {statusLabel(row.status)}
                            </span>
                          </td>
                          <td data-label="" className="is-num">
                            <button
                              type="button"
                              className="llm-history-view"
                              onClick={() => setSelectedRecord(row)}
                              aria-label={`View details for order ${row.id}`}
                            >
                              <Eye size={14} aria-hidden /> Details
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <Pagination
                  page={safePage}
                  pageCount={pageCount}
                  onPage={setPage}
                  totalItems={filteredAndSortedRows.length}
                  pageSize={PAGE_SIZE}
                  itemsOnPage={pageRows.length}
                />
              </>
            ) : null}
          </section>
        ) : (
          <section
            className="llm-panel llm-page-card llm-history-panel"
            id="llm-payments-panel"
            role="tabpanel"
            aria-labelledby="llm-payments-tab"
          >
            <header className="llm-page-card__head llm-history-card-head">
              <div>
                <h2 className="llm-page-card__title">
                  <Wallet size={17} aria-hidden /> Payment / Transaction History
                </h2>
                <p className="llm-page-card__sub">
                  Wallet ledger entries and verified Paytm payment orders from existing billing records.
                </p>
              </div>
              <div className="llm-history-card-head__actions">
                <Link to={`${LLM_PATHS.billing}?add=money`} className="cx-btn cx-btn--primary cx-btn--sm">
                  <Coins size={14} aria-hidden /> Add credits
                </Link>
                <button
                  type="button"
                  className="cx-btn cx-btn--secondary cx-btn--sm"
                  disabled={payments.loading}
                  onClick={() => {
                    setOrderStatusNotice(null)
                    setPaymentRefreshKey((current) => current + 1)
                    setTransactionPageNumber(0)
                  }}
                >
                  <RefreshCw size={15} className={payments.loading ? 'spin' : undefined} aria-hidden />
                  Refresh
                </button>
              </div>
            </header>

            {orderStatusNotice ? (
              <div
                className={`llm-alert ${
                  orderStatusNotice.tone === 'error'
                    ? 'llm-alert--error'
                    : orderStatusNotice.tone === 'success'
                      ? 'llm-alert--success'
                      : 'llm-alert--info'
                }`}
                role={orderStatusNotice.tone === 'error' ? 'alert' : 'status'}
              >
                {orderStatusNotice.tone === 'error' ? (
                  <XCircle size={16} aria-hidden />
                ) : orderStatusNotice.tone === 'success' ? (
                  <CheckCircle2 size={16} aria-hidden />
                ) : (
                  <Info size={16} aria-hidden />
                )}
                <span>{orderStatusNotice.text}</span>
              </div>
            ) : null}

            {payments.loading && !payments.transactionPage && payments.paymentOrders === null ? (
              <div className="llm-history-loading" role="status">
                <Loader2 size={16} className="spin" aria-hidden /> Loading wallet and payment history…
              </div>
            ) : (
              <div className="llm-payment-history">
                <section className="llm-history-subsection" aria-labelledby="llm-wallet-transactions-title">
                  <div className="llm-history-subsection__head">
                    <div>
                      <h3 id="llm-wallet-transactions-title">Wallet transactions</h3>
                      <p>Ledger entries returned from your account wallet (newest first).</p>
                    </div>
                    <button
                      type="button"
                      className="cx-btn cx-btn--secondary cx-btn--sm"
                      onClick={exportTransactionsCsv}
                      disabled={!filteredTransactions.length}
                    >
                      <Download size={14} aria-hidden /> Export CSV
                    </button>
                  </div>

                  {payments.transactionsError ? (
                    <div className="llm-alert llm-alert--error" role="alert">
                      <XCircle size={16} aria-hidden />
                      <span>{payments.transactionsError}</span>
                    </div>
                  ) : null}

                  {!payments.transactionsError && walletTransactions.length > 0 ? (
                    <>
                      <div className="llm-wallet-summary" aria-label="Current page wallet summary">
                        <div className="llm-wallet-summary__item">
                          <span>Credits (this page)</span>
                          <strong className="is-credit">
                            +{formatConvertedMoney(walletPageSummary.credits, displayCurrency)}
                          </strong>
                          <small>{walletPageSummary.creditCount} entries</small>
                        </div>
                        <div className="llm-wallet-summary__item">
                          <span>Charges (this page)</span>
                          <strong className="is-debit">
                            −{formatConvertedMoney(walletPageSummary.debits, displayCurrency)}
                          </strong>
                          <small>{walletPageSummary.debitCount} entries</small>
                        </div>
                        <div className="llm-wallet-summary__item">
                          <span>Net flow (this page)</span>
                          <strong className={walletPageSummary.net >= 0 ? 'is-credit' : 'is-debit'}>
                            {walletPageSummary.net >= 0 ? '+' : '−'}
                            {formatConvertedMoney(Math.abs(walletPageSummary.net), displayCurrency)}
                          </strong>
                          <small>{walletTransactions.length} loaded</small>
                        </div>
                      </div>

                      <div className="llm-history-filter-top">
                        <div className="llm-history-search">
                          <Search size={15} className="llm-history-search__icon" aria-hidden />
                          <input
                            aria-label="Search wallet transactions"
                            value={txSearch}
                            onChange={(event) => setTxSearch(event.target.value)}
                            placeholder="Search transaction ID, description or reference…"
                          />
                          {txSearch ? (
                            <button
                              type="button"
                              className="llm-history-search__clear"
                              aria-label="Clear transaction search"
                              onClick={() => setTxSearch('')}
                            >
                              <X size={14} aria-hidden />
                            </button>
                          ) : null}
                        </div>

                        <div className="llm-history-presets" role="group" aria-label="Filter transaction direction">
                          {(
                            [
                              { id: 'all', label: `All (${walletTransactions.length})` },
                              { id: 'credit', label: `Credits (${walletPageSummary.creditCount})` },
                              { id: 'debit', label: `Charges (${walletPageSummary.debitCount})` },
                            ] as const
                          ).map((option) => (
                            <button
                              key={option.id}
                              type="button"
                              className={`llm-history-preset${txDirection === option.id ? ' is-active' : ''}`}
                              onClick={() => setTxDirection(option.id)}
                            >
                              {option.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </>
                  ) : null}

                  {!payments.transactionsError && walletTransactions.length === 0 ? (
                    <div className="llm-history-empty">
                      <div className="llm-history-empty__icon">
                        <Wallet size={22} aria-hidden />
                      </div>
                      <strong>No wallet transactions yet.</strong>
                      <p>Wallet credits, debits and refunds will appear here.</p>
                    </div>
                  ) : null}

                  {walletTransactions.length > 0 && filteredTransactions.length === 0 ? (
                    <div className="llm-history-empty">
                      <div className="llm-history-empty__icon">
                        <Search size={22} aria-hidden />
                      </div>
                      <strong>No transactions match your filter.</strong>
                      <p>Try clearing the search query or switching to All transactions.</p>
                    </div>
                  ) : null}

                  {filteredTransactions.length > 0 ? (
                    <>
                      <div className="cx-table-wrap llm-history-table-wrap">
                        <table className="cx-table cx-table--stack llm-history-table">
                          <thead>
                            <tr>
                              <th scope="col">Transaction ID</th>
                              <th scope="col">Date</th>
                              <th scope="col">Description</th>
                              <th scope="col">Type</th>
                              <th scope="col" className="is-num">Amount</th>
                              <th scope="col" className="is-num">Balance After</th>
                              <th scope="col">Status</th>
                            </tr>
                          </thead>
                          <tbody>
                            {filteredTransactions.map((transaction) => (
                              <tr key={transaction.id}>
                                <td data-label="Transaction ID">
                                  <span className="llm-history-id-cell">
                                    <code title={transaction.id}>{truncateId(transaction.id)}</code>
                                    <CopyIdButton
                                      value={transaction.id}
                                      label={`Copy transaction ID ${transaction.id}`}
                                      copied={copiedId === transaction.id}
                                      onCopy={copyText}
                                    />
                                  </span>
                                </td>
                                <td data-label="Date">
                                  <div className="llm-history-date-cell">
                                    <span className="cx-nowrap">{formatDate(transaction.createdAt)}</span>
                                    <small>{formatRelativeTime(transaction.createdAt)}</small>
                                  </div>
                                </td>
                                <td data-label="Description">
                                  <div className="llm-history-desc-cell">
                                    <span>{transaction.description || txTypeLabel(transaction)}</span>
                                    {transaction.usageCategory || transaction.transactionReference ? (
                                      <small>
                                        {[transaction.usageCategory, transaction.transactionReference]
                                          .filter(Boolean)
                                          .join(' · ')}
                                      </small>
                                    ) : null}
                                  </div>
                                </td>
                                <td data-label="Type">
                                  <span
                                    className={`llm-history-direction llm-history-direction--${transaction.direction}`}
                                  >
                                    {transaction.direction === 'credit' ? (
                                      <ArrowDownLeft size={13} aria-hidden />
                                    ) : (
                                      <ArrowUpRight size={13} aria-hidden />
                                    )}
                                    {transaction.direction === 'credit' ? 'Credit' : 'Debit'}
                                  </span>
                                </td>
                                <td data-label="Amount" className="is-num">
                                  <strong
                                    className={`llm-history-amount llm-history-amount--${transaction.direction}`}
                                  >
                                    {transaction.direction === 'credit' ? '+' : '−'}
                                    {formatWalletMoney(transaction.amount, transaction.currency, displayCurrency)}
                                  </strong>
                                </td>
                                <td data-label="Balance After" className="is-num">
                                  <span className="llm-history-balance">
                                    {transaction.balanceAfter === null
                                      ? '—'
                                      : formatWalletMoney(transaction.balanceAfter, transaction.currency, displayCurrency)}
                                  </span>
                                </td>
                                <td data-label="Status">
                                  <span className={`llm-history-status ${statusClass(transaction.status)}`}>
                                    <StatusIcon status={transaction.status} />
                                    {statusLabel(transaction.status)}
                                  </span>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <Pagination
                        page={transactionPageNumber}
                        pageCount={transactionPageNumber + (walletTransactions.length === TRANSACTION_PAGE_SIZE ? 2 : 1)}
                        onPage={setTransactionPageNumber}
                        itemsOnPage={walletTransactions.length}
                        hasMore={walletTransactions.length === TRANSACTION_PAGE_SIZE}
                      />
                    </>
                  ) : null}
                </section>

                <section className="llm-history-subsection" aria-labelledby="llm-payment-orders-title">
                  <div className="llm-history-subsection__head">
                    <div>
                      <h3 id="llm-payment-orders-title">Payment orders</h3>
                      <p>Online payment attempts verified server-side by Paytm.</p>
                    </div>
                  </div>

                  {payments.paymentOrdersError ? (
                    <div className="llm-alert llm-alert--error" role="alert">
                      <XCircle size={16} aria-hidden />
                      <span>{payments.paymentOrdersError}</span>
                    </div>
                  ) : null}

                  {!payments.paymentOrdersError && !payments.paymentOrdersReady ? (
                    <div className="llm-history-info-strip">
                      <Info size={15} aria-hidden />
                      <span>
                        Payment-order records are not configured on this service. Wallet transactions remain available above.
                      </span>
                    </div>
                  ) : null}

                  {payments.paymentOrdersReady && payments.paymentOrders?.length === 0 ? (
                    <div className="llm-history-empty">
                      <div className="llm-history-empty__icon">
                        <CreditCard size={22} aria-hidden />
                      </div>
                      <strong>No payment orders yet.</strong>
                      <p>Verified payment attempts will appear here.</p>
                    </div>
                  ) : null}

                  {payments.paymentOrders?.length ? (
                    <div className="cx-table-wrap llm-history-table-wrap">
                      <table className="cx-table cx-table--stack llm-history-table">
                        <thead>
                          <tr>
                            <th scope="col">Payment Order ID</th>
                            <th scope="col">Date</th>
                            <th scope="col">Method</th>
                            <th scope="col" className="is-num">Amount</th>
                            <th scope="col">Status</th>
                            <th scope="col">Gateway Details</th>
                            <th scope="col">Credited At</th>
                            <th scope="col" className="is-num">Action</th>
                          </tr>
                        </thead>
                        <tbody>
                          {payments.paymentOrders.map((order) => {
                            const statusLower = order.status.toLowerCase()
                            const isPending = statusLower === 'pending' || statusLower === 'created'
                            return (
                              <tr key={order.order_id}>
                                <td data-label="Payment Order ID">
                                  <span className="llm-history-id-cell">
                                    <code title={order.order_id}>{order.order_id}</code>
                                    <CopyIdButton
                                      value={order.order_id}
                                      label={`Copy payment order ID ${order.order_id}`}
                                      copied={copiedId === order.order_id}
                                      onCopy={copyText}
                                    />
                                  </span>
                                </td>
                                <td data-label="Date">
                                  <span className="cx-nowrap">{formatDate(order.created_at)}</span>
                                </td>
                                <td data-label="Method">
                                  <span className="llm-history-provider">
                                    <CreditCard size={12} aria-hidden /> Paytm
                                  </span>
                                </td>
                                <td data-label="Amount" className="is-num">
                                  <strong className="llm-history-amount">
                                    {Number.isFinite(Number(order.amount))
                                      ? formatWalletMoney(Number(order.amount), order.currency || 'INR', displayCurrency)
                                      : '—'}
                                  </strong>
                                </td>
                                <td data-label="Status">
                                  <span className={`llm-history-status ${statusClass(order.status)}`}>
                                    <StatusIcon status={order.status} />
                                    {statusLabel(order.status)}
                                  </span>
                                </td>
                                <td data-label="Gateway Details">
                                  <div className="llm-history-desc-cell">
                                    <span className="cx-mono">{order.gateway_txn_id || '—'}</span>
                                    {order.result_message ? <small>{order.result_message}</small> : null}
                                  </div>
                                </td>
                                <td data-label="Credited At">
                                  <span className="cx-nowrap">{formatDate(order.credited_at)}</span>
                                </td>
                                <td data-label="" className="is-num">
                                  {isPending ? (
                                    <button
                                      type="button"
                                      className="llm-history-view"
                                      disabled={checkingOrderId === order.order_id}
                                      onClick={() => void handleCheckPaymentOrder(order.order_id)}
                                    >
                                      {checkingOrderId === order.order_id ? (
                                        <Loader2 size={13} className="spin" aria-hidden />
                                      ) : (
                                        <RefreshCw size={13} aria-hidden />
                                      )}
                                      Check status
                                    </button>
                                  ) : (
                                    <span className="llm-history-muted">—</span>
                                  )}
                                </td>
                              </tr>
                            )
                          })}
                        </tbody>
                      </table>
                    </div>
                  ) : null}
                </section>
              </div>
            )}
          </section>
        )}

        <Dialog
          open={selectedRecord !== null}
          title="Inference order details"
          description={selectedRecord ? `Order ${selectedRecord.id}` : undefined}
          onClose={() => setSelectedRecord(null)}
          size="wide"
          footer={
            selectedRecord ? (
              <div className="llm-history-modal-foot">
                <Link
                  to={`${LLM_PATHS.playground}?model=${encodeURIComponent(selectedRecord.model)}`}
                  className="cx-btn cx-btn--secondary cx-btn--sm"
                >
                  <ExternalLink size={14} aria-hidden /> Try model in Playground
                </Link>
                <button
                  type="button"
                  className="cx-btn cx-btn--primary cx-btn--sm"
                  onClick={() => setSelectedRecord(null)}
                >
                  Done
                </button>
              </div>
            ) : undefined
          }
        >
          {selectedRecord ? (
            <div className="llm-history-modal-body">
              <div className="llm-history-modal-hero">
                <div className="llm-history-modal-hero__left">
                  <span className={`llm-history-status ${statusClass(selectedRecord.status)}`}>
                    <StatusIcon status={selectedRecord.status} />
                    {statusLabel(selectedRecord.status)}
                  </span>
                  <span className="llm-history-modal-id">
                    <code>{selectedRecord.id}</code>
                    <CopyIdButton
                      value={selectedRecord.id}
                      label={`Copy order ID ${selectedRecord.id}`}
                      copied={copiedId === selectedRecord.id}
                      onCopy={copyText}
                    />
                  </span>
                </div>
                <span className="llm-history-muted">{formatDate(selectedRecord.createdAt)}</span>
              </div>

              <div className="llm-history-modal-kpis">
                <div className="llm-history-modal-kpi">
                  <span>Recorded cost</span>
                  <strong>{formatInferenceCost(selectedRecord.cost, displayCurrency)}</strong>
                </div>
                <div className="llm-history-modal-kpi">
                  <span>Total tokens</span>
                  <strong>{formatNumber(selectedRecord.totalTokens)}</strong>
                </div>
                <div className="llm-history-modal-kpi">
                  <span>Latency</span>
                  <strong>
                    {selectedRecord.latencyMs === null ? 'Not recorded' : `${formatNumber(selectedRecord.latencyMs)} ms`}
                  </strong>
                </div>
              </div>

              {selectedRecord.totalTokens > 0 ? (
                <div className="llm-history-token-split" aria-label="Token split">
                  <div className="llm-history-token-split__head">
                    <span>Input tokens ({formatNumber(selectedRecord.inputTokens)} · {selectedInputPct}%)</span>
                    <span>Output tokens ({formatNumber(selectedRecord.outputTokens)} · {100 - selectedInputPct}%)</span>
                  </div>
                  <div className="llm-history-token-split__bar" aria-hidden="true">
                    <span className="is-input" style={{ width: `${selectedInputPct}%` }} />
                    <span className="is-output" style={{ width: `${100 - selectedInputPct}%` }} />
                  </div>
                </div>
              ) : null}

              <div className="llm-history-details">
                <Detail label="Model" value={selectedRecord.model} mono />
                <Detail label="Provider" value={selectedRecord.provider} />
                <Detail label="Status" value={statusLabel(selectedRecord.status)} />
                <Detail label="Recorded at" value={formatDate(selectedRecord.createdAt)} />
                <Detail label="Input tokens" value={formatNumber(selectedRecord.inputTokens)} />
                <Detail label="Output tokens" value={formatNumber(selectedRecord.outputTokens)} />
                <Detail label="Total tokens" value={formatNumber(selectedRecord.totalTokens)} />
                <Detail label="Recorded cost" value={formatInferenceCost(selectedRecord.cost, displayCurrency)} />
                <Detail label="Payment method" value="Usage record; no wallet debit" />
                <Detail
                  label="Latency"
                  value={selectedRecord.latencyMs === null ? 'Not recorded' : `${formatNumber(selectedRecord.latencyMs)} ms`}
                />
              </div>

              {selectedRecord.errorMessage ? (
                <div className="llm-history-error" role="alert">
                  <strong>
                    <AlertCircle size={14} aria-hidden /> Sanitized error
                  </strong>
                  <p>{selectedRecord.errorMessage}</p>
                </div>
              ) : statusLabel(selectedRecord.status) === 'Failed' || statusLabel(selectedRecord.status) === 'Timed out' ? (
                <p className="llm-history-muted">No error details were recorded for this request.</p>
              ) : null}
            </div>
          ) : null}
        </Dialog>
        </div>
      </div>
    </div>
  )
}

function SummaryCard({
  icon,
  label,
  value,
  detail,
  tone,
}: {
  icon: React.ReactNode
  label: string
  value: string
  detail?: string
  tone?: 'success' | 'failed'
}) {
  return (
    <div className="llm-history-stat">
      <span className="llm-history-stat__label">
        <span className={`llm-history-stat__icon${tone ? ` is-${tone}` : ''}`}>{icon}</span>
        {label}
      </span>
      <strong className={tone ? `llm-history-stat__value--${tone}` : undefined}>{value}</strong>
      {detail ? <small>{detail}</small> : null}
    </div>
  )
}

function CopyIdButton({
  value,
  label,
  copied,
  onCopy,
}: {
  value: string
  label: string
  copied: boolean
  onCopy: (value: string) => void
}) {
  return (
    <button
      type="button"
      className={`llm-history-copy${copied ? ' is-copied' : ''}`}
      onClick={() => onCopy(value)}
      aria-label={copied ? 'Copied' : label}
      title={copied ? 'Copied!' : 'Copy full ID'}
    >
      {copied ? <Check size={12} aria-hidden /> : <Copy size={12} aria-hidden />}
    </button>
  )
}

function Pagination({
  page,
  pageCount,
  onPage,
  totalItems,
  pageSize,
  itemsOnPage,
  hasMore,
}: {
  page: number
  pageCount: number
  onPage: (page: number) => void
  totalItems?: number
  pageSize?: number
  itemsOnPage: number
  hasMore?: boolean
}) {
  const canGoNext = hasMore ?? page < pageCount - 1
  const rangeLabel =
    totalItems !== undefined && pageSize !== undefined
      ? totalItems === 0
        ? '0 results'
        : `Showing ${formatNumber(page * pageSize + 1)}–${formatNumber(page * pageSize + itemsOnPage)} of ${formatNumber(totalItems)}`
      : `${formatNumber(itemsOnPage)} on this page`

  return (
    <nav className="llm-history-pagination" aria-label="History pagination">
      <span>
        {rangeLabel} · Page {page + 1}
        {hasMore === undefined ? ` of ${pageCount}` : ''}
      </span>
      <div>
        <button
          type="button"
          className="llm-history-page-button"
          onClick={() => onPage(Math.max(0, page - 1))}
          disabled={page === 0}
        >
          <ChevronLeft size={15} aria-hidden /> Previous
        </button>
        <button
          type="button"
          className="llm-history-page-button"
          onClick={() => onPage(page + 1)}
          disabled={!canGoNext}
        >
          Next <ChevronRight size={15} aria-hidden />
        </button>
      </div>
    </nav>
  )
}

function Detail({ label, value, mono }: { label: string; value: string; mono?: boolean }) {
  return (
    <div className="llm-history-detail">
      <span>{label}</span>
      <strong className={mono ? 'cx-mono' : undefined}>{value}</strong>
    </div>
  )
}
