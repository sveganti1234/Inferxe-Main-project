import { useEffect, useMemo, useState } from 'react'
import { ArrowDownUp, ChevronLeft, ChevronRight, Eye, Loader2, RefreshCw, Search, Wallet } from 'lucide-react'
import { Button } from '../../../components/ui/Button'
import { usePageMeta } from '../../../lib/hooks'
import { CustomerApiError, defaultMessage } from '../../customer/data/http'
import {
  fetchPaymentOrders,
  fetchWalletTransactionPage,
  type PaymentOrderSummary,
  type WalletTransactionPage,
} from '../data/ordersHistoryClient'
import type { InferenceUsageRecord, UsageSummary } from '../data/chatClient'
import { fetchUsage } from '../data/chatClient'
import { Dialog } from '../../customer/ui/Dialog'

const PAGE_SIZE = 20
const TRANSACTION_PAGE_SIZE = 20

type UsageState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; data: UsageSummary }

type PaymentState = {
  loading: boolean
  transactionPage: WalletTransactionPage | null
  transactionsError: string | null
  paymentOrders: PaymentOrderSummary[] | null
  paymentOrdersReady: boolean
  paymentOrdersError: string | null
}

type Filters = {
  search: string
  from: string
  to: string
  status: 'all' | 'success' | 'failed' | 'pending'
  model: string
  provider: string
}

const emptyFilters: Filters = { search: '', from: '', to: '', status: 'all', model: '', provider: '' }

function messageFor(error: unknown): string {
  if (error instanceof CustomerApiError) return error.message
  if (error instanceof Error && error.message) return error.message
  return defaultMessage('server')
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat('en-IN', { maximumFractionDigits: 0 }).format(value)
}

function formatMoney(value: number, currency = 'INR'): string {
  try {
    return new Intl.NumberFormat('en-IN', { style: 'currency', currency, maximumFractionDigits: 4 }).format(value)
  } catch {
    return `${value.toFixed(2)} ${currency}`
  }
}

function formatDate(value: string | null | undefined): string {
  if (!value) return '—'
  const date = new Date(value)
  return Number.isNaN(date.getTime())
    ? '—'
    : new Intl.DateTimeFormat('en-IN', { dateStyle: 'medium', timeStyle: 'short' }).format(date)
}

function statusLabel(status: string): string {
  const normalized = status.toLowerCase()
  if (normalized === 'success' || normalized === 'completed') return 'Successful'
  if (normalized === 'failed' || normalized === 'timeout' || normalized === 'reversed') return 'Failed'
  if (normalized === 'pending' || normalized === 'created') return 'Pending'
  return status || 'Unknown'
}

function statusClass(status: string): string {
  const label = statusLabel(status)
  if (label === 'Successful') return 'llm-history-status--success'
  if (label === 'Failed') return 'llm-history-status--failed'
  return 'llm-history-status--pending'
}

function rowMatches(row: InferenceUsageRecord, filters: Filters): boolean {
  const query = filters.search.trim().toLowerCase()
  if (query && ![row.id, row.model, row.provider].some((value) => value.toLowerCase().includes(query))) return false
  if (filters.status !== 'all') {
    const status = row.status.toLowerCase()
    if (filters.status === 'success' && status !== 'success') return false
    if (filters.status === 'failed' && status !== 'failed' && status !== 'timeout') return false
    if (filters.status === 'pending' && status !== 'pending') return false
  }
  if (filters.model && !row.model.toLowerCase().includes(filters.model.trim().toLowerCase())) return false
  if (filters.provider && !row.provider.toLowerCase().includes(filters.provider.trim().toLowerCase())) return false
  if (filters.from || filters.to) {
    if (!row.createdAt) return false
    const created = new Date(row.createdAt).getTime()
    if (!Number.isFinite(created)) return false
    if (filters.from && created < new Date(`${filters.from}T00:00:00`).getTime()) return false
    if (filters.to && created > new Date(`${filters.to}T23:59:59.999`).getTime()) return false
  }
  return true
}

export default function OrdersHistoryPage() {
  usePageMeta('Orders & History · LLM Portal', 'Review inference activity, usage costs and wallet transactions.')
  const [usage, setUsage] = useState<UsageState>({ status: 'loading' })
  const [refreshKey, setRefreshKey] = useState(0)
  const [activeTab, setActiveTab] = useState<'inference' | 'payments'>('inference')
  const [filters, setFilters] = useState<Filters>(emptyFilters)
  const [page, setPage] = useState(0)
  const [selectedRecord, setSelectedRecord] = useState<InferenceUsageRecord | null>(null)
  const [transactionPageNumber, setTransactionPageNumber] = useState(0)
  const [paymentRefreshKey, setPaymentRefreshKey] = useState(0)
  const [payments, setPayments] = useState<PaymentState>({
    loading: false,
    transactionPage: null,
    transactionsError: null,
    paymentOrders: null,
    paymentOrdersReady: false,
    paymentOrdersError: null,
  })

  useEffect(() => {
    const controller = new AbortController()
    setUsage({ status: 'loading' })
    fetchUsage(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setUsage({ status: 'ready', data })
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted) setUsage({ status: 'error', message: messageFor(error) })
      })
    return () => controller.abort()
  }, [refreshKey])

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

  const usageData = usage.status === 'ready' ? usage.data : null
  const filteredRows = useMemo(
    () => (usageData?.records ?? []).filter((row) => rowMatches(row, filters)),
    [usageData, filters],
  )
  const pageCount = Math.max(1, Math.ceil(filteredRows.length / PAGE_SIZE))
  const pageRows = filteredRows.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE)

  const updateFilter = <K extends keyof Filters>(key: K, value: Filters[K]) => {
    setFilters((current) => ({ ...current, [key]: value }))
    setPage(0)
  }

  const changeTab = (tab: 'inference' | 'payments') => {
    setActiveTab(tab)
  }

  return (
    <div className="llm-page llm-orders-page">
      <header className="llm-page-header">
        <div className="llm-page-header__main">
          <h1 className="llm-page-header__title">Orders &amp; History</h1>
          <p className="llm-page-header__sub">Review your inference records, usage costs and wallet activity.</p>
        </div>
        <Button
          size="sm"
          variant="glass"
          icon={<RefreshCw size={15} aria-hidden />}
          disabled={usage.status === 'loading'}
          onClick={() => setRefreshKey((current) => current + 1)}
        >
          Refresh
        </Button>
      </header>

      {usage.status === 'ready' ? (
        <div className="llm-alert llm-alert--success" role="status">History refreshed from the inference service.</div>
      ) : null}
      {usage.status === 'error' ? (
        <div className="llm-alert llm-alert--error" role="alert">
          <span>{usage.message}</span>
          <button type="button" className="llm-history-inline-action" onClick={() => setRefreshKey((current) => current + 1)}>
            Try again
          </button>
        </div>
      ) : null}

      {usageData ? (
        <>
          <section className="llm-history-stats" aria-label="Inference order summary">
            <SummaryCard label="Total Orders" value={formatNumber(usageData.requests)} />
            <SummaryCard label="Successful" value={formatNumber(usageData.successful)} tone="success" />
            <SummaryCard label="Failed" value={formatNumber(usageData.failed)} tone={usageData.failed ? 'failed' : undefined} />
            <SummaryCard label="Total Tokens Used" value={formatNumber(usageData.tokens)} />
            <SummaryCard label="Total Amount Spent" value={formatMoney(usageData.cost)} detail="Recorded inference cost" />
          </section>
          <p className="llm-history-disclaimer">
            Summary and inference history include up to the latest 1,000 recorded requests. Recorded inference costs are not wallet charges; wallet activity is listed separately.
          </p>
        </>
      ) : usage.status === 'loading' ? (
        <div className="llm-history-loading" role="status"><Loader2 className="spin" aria-hidden /> Loading inference history…</div>
      ) : null}

      <div className="llm-history-tabs" role="tablist" aria-label="History type">
        <button
          type="button"
          role="tab"
          id="llm-inference-tab"
          aria-selected={activeTab === 'inference'}
          aria-controls="llm-inference-panel"
          className={activeTab === 'inference' ? 'is-active' : ''}
          onClick={() => changeTab('inference')}
        >
          <ArrowDownUp size={15} aria-hidden /> Inference History
        </button>
        <button
          type="button"
          role="tab"
          id="llm-payments-tab"
          aria-selected={activeTab === 'payments'}
          aria-controls="llm-payments-panel"
          className={activeTab === 'payments' ? 'is-active' : ''}
          onClick={() => changeTab('payments')}
        >
          <Wallet size={15} aria-hidden /> Payment / Transaction History
        </button>
      </div>

      {activeTab === 'inference' ? (
        <section className="llm-panel llm-page-card llm-history-panel" id="llm-inference-panel" role="tabpanel" aria-labelledby="llm-inference-tab">
          <header className="llm-page-card__head">
            <div>
              <h2 className="llm-page-card__title"><ArrowDownUp size={17} aria-hidden /> Inference History</h2>
              <p className="llm-page-card__sub">Each row is an existing inference request record; no duplicate orders are created.</p>
            </div>
            {usageData ? <span className="llm-pill">{formatNumber(filteredRows.length)} matching</span> : null}
          </header>

          <div className="llm-history-filters" aria-label="Inference history filters">
            <label className="llm-history-search">
              <span>Search</span>
              <span className="llm-history-input-wrap"><Search size={15} aria-hidden /><input value={filters.search} onChange={(event) => updateFilter('search', event.target.value)} placeholder="Order ID, model or provider" /></span>
            </label>
            <label>
              <span>From</span>
              <input type="date" value={filters.from} onChange={(event) => updateFilter('from', event.target.value)} />
            </label>
            <label>
              <span>To</span>
              <input type="date" value={filters.to} onChange={(event) => updateFilter('to', event.target.value)} />
            </label>
            <label>
              <span>Status</span>
              <select value={filters.status} onChange={(event) => updateFilter('status', event.target.value as Filters['status'])}>
                <option value="all">All statuses</option>
                <option value="success">Successful</option>
                <option value="failed">Failed</option>
                <option value="pending">Pending</option>
              </select>
            </label>
            <label>
              <span>Model</span>
              <input value={filters.model} onChange={(event) => updateFilter('model', event.target.value)} placeholder="Filter model" />
            </label>
            <label>
              <span>Provider</span>
              <input value={filters.provider} onChange={(event) => updateFilter('provider', event.target.value)} placeholder="Filter provider" />
            </label>
            <button type="button" className="llm-history-inline-action" onClick={() => { setFilters(emptyFilters); setPage(0) }} disabled={JSON.stringify(filters) === JSON.stringify(emptyFilters)}>
              Clear filters
            </button>
          </div>

          {usage.status === 'loading' ? (
            <div className="llm-history-loading" role="status"><Loader2 className="spin" aria-hidden /> Loading inference records…</div>
          ) : usage.status === 'error' ? (
            <div className="llm-empty llm-empty--inline"><ArrowDownUp aria-hidden /><strong>Inference history is unavailable.</strong><p className="dim">Retry when the inference service is reachable.</p></div>
          ) : usageData && filteredRows.length === 0 ? (
            <div className="llm-empty llm-empty--inline"><Search aria-hidden /><strong>{usageData.records.length ? 'No records match these filters.' : 'No inference records yet.'}</strong><p className="dim">{usageData.records.length ? 'Adjust the search or filters to see other records.' : 'Inference requests made with your account will appear here.'}</p></div>
          ) : usageData ? (
            <>
              <div className="cx-table-wrap">
                <table className="cx-table llm-history-table">
                  <thead>
                    <tr>
                      <th scope="col">Order ID</th>
                      <th scope="col">Date</th>
                      <th scope="col">Model</th>
                      <th scope="col">Provider</th>
                      <th scope="col">Tokens Used</th>
                      <th scope="col">Amount</th>
                      <th scope="col">Payment Method</th>
                      <th scope="col">Status</th>
                      <th scope="col">View Details</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pageRows.map((row) => (
                      <tr key={row.id}>
                        <td><code title={row.id}>{row.id.slice(0, 8)}…</code></td>
                        <td>{formatDate(row.createdAt)}</td>
                        <td>{row.model}</td>
                        <td>{row.provider}</td>
                        <td>{formatNumber(row.totalTokens)}</td>
                        <td>{formatMoney(row.cost)}</td>
                        <td><span title="Inference usage is recorded but not deducted from the wallet.">Usage only</span></td>
                        <td><span className={`llm-history-status ${statusClass(row.status)}`}>{statusLabel(row.status)}</span></td>
                        <td><button type="button" className="llm-history-view" onClick={() => setSelectedRecord(row)} aria-label={`View details for order ${row.id}`}><Eye size={15} aria-hidden /> Details</button></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <Pagination page={page} pageCount={pageCount} onPage={setPage} count={filteredRows.length} />
            </>
          ) : null}
        </section>
      ) : (
        <section className="llm-panel llm-page-card llm-history-panel" id="llm-payments-panel" role="tabpanel" aria-labelledby="llm-payments-tab">
          <header className="llm-page-card__head">
            <div>
              <h2 className="llm-page-card__title"><Wallet size={17} aria-hidden /> Payment / Transaction History</h2>
              <p className="llm-page-card__sub">Wallet ledger entries and verified Paytm payment orders from existing billing records.</p>
            </div>
            <Button
              size="sm"
              variant="glass"
              icon={<RefreshCw size={15} aria-hidden />}
              disabled={payments.loading}
              onClick={() => {
                setPaymentRefreshKey((current) => current + 1)
                setTransactionPageNumber(0)
              }}
            >
              Refresh
            </Button>
          </header>

          {payments.loading && !payments.transactionPage && payments.paymentOrders === null ? (
            <div className="llm-history-loading" role="status"><Loader2 className="spin" aria-hidden /> Loading wallet and payment history…</div>
          ) : (
            <div className="llm-payment-history">
              <section className="llm-history-subsection" aria-labelledby="llm-wallet-transactions-title">
                <h3 id="llm-wallet-transactions-title">Wallet transactions</h3>
                {payments.transactionsError ? <div className="llm-alert llm-alert--error" role="alert">{payments.transactionsError}</div> : null}
                {!payments.transactionsError && payments.transactionPage?.transactions.length === 0 ? (
                  <div className="llm-empty llm-empty--inline"><Wallet aria-hidden /><strong>No wallet transactions yet.</strong><p className="dim">Wallet credits, debits and refunds will appear here.</p></div>
                ) : null}
                {payments.transactionPage?.transactions.length ? (
                  <>
                    <div className="cx-table-wrap">
                      <table className="cx-table">
                        <thead><tr><th scope="col">Transaction ID</th><th scope="col">Date</th><th scope="col">Description</th><th scope="col">Type</th><th scope="col">Amount</th><th scope="col">Balance After</th><th scope="col">Status</th></tr></thead>
                        <tbody>
                          {payments.transactionPage.transactions.map((transaction) => (
                            <tr key={transaction.id}>
                              <td><code title={transaction.id}>{transaction.id.slice(0, 8)}…</code></td>
                              <td>{formatDate(transaction.createdAt)}</td>
                              <td>{transaction.description || transaction.type}</td>
                              <td>{transaction.direction === 'credit' ? 'Credit' : 'Debit'}</td>
                              <td>{formatMoney(transaction.amount, transaction.currency)}</td>
                              <td>{transaction.balanceAfter === null ? '—' : formatMoney(transaction.balanceAfter, transaction.currency)}</td>
                              <td><span className={`llm-history-status ${statusClass(transaction.status)}`}>{statusLabel(transaction.status)}</span></td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                    <Pagination
                      page={transactionPageNumber}
                      pageCount={transactionPageNumber + (payments.transactionPage.transactions.length === TRANSACTION_PAGE_SIZE ? 2 : 1)}
                      onPage={setTransactionPageNumber}
                      count={payments.transactionPage.count}
                      hasMore={payments.transactionPage.transactions.length === TRANSACTION_PAGE_SIZE}
                    />
                  </>
                ) : null}
              </section>

              <section className="llm-history-subsection" aria-labelledby="llm-payment-orders-title">
                <h3 id="llm-payment-orders-title">Payment orders</h3>
                {payments.paymentOrdersError ? <div className="llm-alert llm-alert--error" role="alert">{payments.paymentOrdersError}</div> : null}
                {!payments.paymentOrdersError && !payments.paymentOrdersReady ? (
                  <p className="llm-history-muted">Payment-order records are not configured on this service. Wallet transactions remain available above.</p>
                ) : null}
                {payments.paymentOrdersReady && payments.paymentOrders?.length === 0 ? (
                  <div className="llm-empty llm-empty--inline"><Wallet aria-hidden /><strong>No payment orders yet.</strong><p className="dim">Verified payment attempts will appear here.</p></div>
                ) : null}
                {payments.paymentOrders?.length ? (
                  <div className="cx-table-wrap">
                    <table className="cx-table">
                      <thead><tr><th scope="col">Payment Order ID</th><th scope="col">Date</th><th scope="col">Method</th><th scope="col">Amount</th><th scope="col">Status</th><th scope="col">Credited At</th></tr></thead>
                      <tbody>
                        {payments.paymentOrders.map((order) => (
                          <tr key={order.order_id}>
                            <td><code title={order.order_id}>{order.order_id}</code></td>
                            <td>{formatDate(order.created_at)}</td>
                            <td>Paytm</td>
                            <td>{Number.isFinite(Number(order.amount)) ? formatMoney(Number(order.amount), order.currency || 'INR') : '—'}</td>
                            <td><span className={`llm-history-status ${statusClass(order.status)}`}>{statusLabel(order.status)}</span></td>
                            <td>{formatDate(order.credited_at)}</td>
                          </tr>
                        ))}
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
      >
        {selectedRecord ? (
          <div className="llm-history-details">
            <Detail label="Model" value={selectedRecord.model} />
            <Detail label="Provider" value={selectedRecord.provider} />
            <Detail label="Status" value={statusLabel(selectedRecord.status)} />
            <Detail label="Recorded at" value={formatDate(selectedRecord.createdAt)} />
            <Detail label="Input tokens" value={formatNumber(selectedRecord.inputTokens)} />
            <Detail label="Output tokens" value={formatNumber(selectedRecord.outputTokens)} />
            <Detail label="Total tokens" value={formatNumber(selectedRecord.totalTokens)} />
            <Detail label="Recorded cost" value={formatMoney(selectedRecord.cost)} />
            <Detail label="Payment method" value="Usage record; no wallet debit" />
            <Detail label="Latency" value={selectedRecord.latencyMs === null ? 'Not recorded' : `${formatNumber(selectedRecord.latencyMs)} ms`} />
            {selectedRecord.errorMessage ? <div className="llm-history-error"><strong>Sanitized error</strong><p>{selectedRecord.errorMessage}</p></div> : null}
            {!selectedRecord.errorMessage && statusLabel(selectedRecord.status) === 'Failed' ? <p className="llm-history-muted">No error details were recorded for this request.</p> : null}
          </div>
        ) : null}
      </Dialog>
    </div>
  )
}

function SummaryCard({ label, value, detail, tone }: { label: string; value: string; detail?: string; tone?: 'success' | 'failed' }) {
  return (
    <div className="llm-history-stat">
      <span>{label}</span>
      <strong className={tone ? `llm-history-stat__value--${tone}` : undefined}>{value}</strong>
      {detail ? <small>{detail}</small> : null}
    </div>
  )
}

function Pagination({
  page,
  pageCount,
  onPage,
  count,
  hasMore,
}: {
  page: number
  pageCount: number
  onPage: (page: number) => void
  count: number
  hasMore?: boolean
}) {
  const canGoNext = hasMore ?? page < pageCount - 1
  return (
    <nav className="llm-history-pagination" aria-label="History pagination">
      <span>Page {page + 1}{hasMore === undefined ? ` of ${pageCount}` : ''} · {formatNumber(count)} on this page</span>
      <div>
        <button type="button" className="llm-history-page-button" onClick={() => onPage(Math.max(0, page - 1))} disabled={page === 0}>
          <ChevronLeft size={15} aria-hidden /> Previous
        </button>
        <button type="button" className="llm-history-page-button" onClick={() => onPage(page + 1)} disabled={!canGoNext}>
          Next <ChevronRight size={15} aria-hidden />
        </button>
      </div>
    </nav>
  )
}

function Detail({ label, value }: { label: string; value: string }) {
  return <div className="llm-history-detail"><span>{label}</span><strong>{value}</strong></div>
}
