/**
 * Billing & wallet.
 *  - Balance:   8002 GET /api/wallet/balance
 *  - History:   GET /api/customer/workspace → wallet_transactions
 *  - Add money: 8002 POST /api/wallet/transactions — a demo top-up of the customer's own wallet.
 *    No payment is taken (there is no payment gateway); the service allows it only while
 *    WALLET_SELF_RECHARGE_ENABLED is on, and labels each one "Demo top-up" in the history.
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react'
import { useLocation, useSearchParams } from 'react-router-dom'
import { ArrowDownLeft, ArrowRight, ArrowUpRight, CreditCard, Info, Plus, Receipt, RefreshCw, Wallet } from 'lucide-react'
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
import { usePageMeta } from '../../../lib/hooks'
import { CustomerApiError } from '../data/http'
import {
  MAX_DEMO_TOPUP,
  addMoneyToWallet,
  announceNotificationsChanged,
  createPaytmOrder,
  fetchPaymentOrderStatus,
  fetchPaymentOrders,
  fetchPaytmPaymentConfig,
  fetchWalletBalance,
  fetchWalletTransactionHistory,
  type PaymentOrderSummary,
  type PaytmPaymentConfigStatus,
} from '../data/serviceClients'
import { useAsyncResource, useRefreshWhenVisible } from '../data/useAsyncResource'
import { useCustomerWorkspace } from '../data/WorkspaceContext'
import {
  formatCurrency,
  formatDateTime,
  formatInteger,
  formatRelativeTime,
  humaniseCode,
  selectLedger,
  selectLedgerTotals,
  type LedgerEntry,
} from '../data/selectors'
import { getSection, sectionHref } from '../navigation'
import { signOutToLogin } from '../shell/CustomerShell'
import { Field, Segmented, Select, TextInput } from '../ui/controls'
import { Dialog } from '../ui/Dialog'
import { RewardsSection } from '../ui/RewardsSection'
import { Button, ButtonLink, Card, CardHeader, DataTable, Notice, PageHeader, Stat, StatusPill, type Column } from '../ui/primitives'
import { EmptyState, ErrorState, LoadingBlock, Skeleton } from '../ui/states'

type Filter = 'all' | 'credit' | 'debit'
const PAGE_SIZE = 15

function statusTone(status: string | null): 'success' | 'warning' | 'danger' | 'neutral' {
  const s = (status ?? '').toLowerCase()
  if (s === 'completed') return 'success'
  if (s === 'failed' || s === 'cancelled' || s === 'rejected') return 'danger'
  if (s === 'pending' || s === 'processing') return 'warning'
  return 'neutral'
}

/** The amount typed into "Add money", or the reason it cannot be used. */
export function parseTopUpAmount(raw: string, currency: CurrencyCode = 'INR'): { amount: number } | { error: string } {
  const text = raw.trim().replace(/,/g, '')
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return { error: 'Enter a valid amount, for example 500 or 1250.50.' }
  const amount = Number(text)
  if (amount <= 0) return { error: 'Enter an amount greater than zero.' }
  const maxAllowed = maxTopUpInCurrency(currency, MAX_DEMO_TOPUP)
  if (amount > maxAllowed) return { error: `You can add at most ${formatMoney(maxAllowed, currency)} at a time.` }
  return { amount }
}

function formatDisplayedAmount(
  amount: number | null,
  sourceCurrency: string | null,
  displayCurrency: CurrencyCode,
): string | null {
  if (amount === null || !sourceCurrency) return null
  const from = normalizeCurrency(sourceCurrency, displayCurrency)
  if (from === displayCurrency) return formatCurrency(amount, sourceCurrency)
  return formatMoney(convertCurrency(amount, from, displayCurrency), displayCurrency)
}

function AmountCell({ entry, displayCurrency }: { entry: LedgerEntry; displayCurrency: CurrencyCode }) {
  if (entry.amount === null || !entry.currency) return <span className="cx-muted">—</span>
  const sign = entry.direction === 'credit' ? '+' : entry.direction === 'debit' ? '−' : ''
  const formatted = formatDisplayedAmount(Math.abs(entry.amount), entry.currency, displayCurrency) ?? '—'
  return (
    <span className={`cx-amount${entry.direction === 'credit' ? ' cx-amount--credit' : ''}`}>
      {sign}
      {formatted}
    </span>
  )
}

export default function BillingPage() {
  const section = getSection('billing')
  usePageMeta(section.label, section.description)
  const { state, workspace, refresh } = useCustomerWorkspace()
  const wallet = useAsyncResource(fetchWalletBalance, { cacheKey: 'wallet' })
  useRefreshWhenVisible(wallet.refresh)
  const txHistory = useAsyncResource(fetchWalletTransactionHistory, { cacheKey: 'wallet-transactions' })
  const refreshWallet = wallet.refresh
  const refreshTxHistory = txHistory.refresh
  const [filter, setFilter] = useState<Filter>('all')
  const [visible, setVisible] = useState(PAGE_SIZE)

  const [displayCurrency, setDisplayCurrency] = usePreferredCurrency()

  // "Add money" dialog; ?add=money (the overview's Add money link) opens it on arrival.
  const { hash } = useLocation()
  const [params, setParams] = useSearchParams()
  const [addOpen, setAddOpen] = useState(() => params.get('add') === 'money')

  useEffect(() => {
    if (hash === '#rewards-discounts') {
      document.getElementById('rewards-discounts')?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    }
  }, [hash])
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

  const loadGatewayState = useCallback(async (signal?: AbortSignal) => {
    try {
      const cfg = await fetchPaytmPaymentConfig(signal)
      if (!signal?.aborted) setPaytmConfig(cfg)
    } catch {
      // Gateway status probe unavailable in offline tests or when unmounted
    }
    try {
      const res = await fetchPaymentOrders(signal)
      if (!signal?.aborted) setPaymentOrders(res.orders)
    } catch {
      // Gateway orders unavailable
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void loadGatewayState(controller.signal)
    return () => controller.abort()
  }, [loadGatewayState])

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
          refresh()
          refreshWallet()
          refreshTxHistory()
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
    [refresh, refreshWallet, refreshTxHistory],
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
            Paytm?: {
              CheckoutJS?: {
                init: (cfg: unknown) => Promise<void>
                invoke: () => void
              }
            }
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
                    if (eventName === 'APP_CLOSED') {
                      void checkPaytmOrder(order.order_id)
                    }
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
      refresh()
      wallet.refresh()
      txHistory.refresh()
    } catch (err) {
      setAddError(err instanceof CustomerApiError ? err.message : 'The money could not be added. Please try again.')
    } finally {
      setAdding(false)
    }
  }

  const hasLedgerSource = Boolean(workspace) || txHistory.state.status === 'ready'
  const mergedTransactions = useMemo(() => {
    const byId = new Map<string, NonNullable<typeof workspace>['wallet_transactions'][number]>()
    for (const row of workspace?.wallet_transactions ?? []) {
      if (row?.id) byId.set(row.id, row)
    }
    for (const row of txHistory.state.data ?? []) {
      if (row?.id) byId.set(row.id, row)
    }
    return [...byId.values()]
  }, [workspace?.wallet_transactions, txHistory.state.data])
  const entries = useMemo(
    () => (hasLedgerSource ? selectLedger({ wallet_transactions: mergedTransactions } as NonNullable<typeof workspace>) : []),
    [hasLedgerSource, mergedTransactions],
  )
  const totals = useMemo(() => selectLedgerTotals(entries), [entries])
  const primary = totals[0] ?? null
  const otherCurrencies = totals.length > 1 ? totals.slice(1).map((t) => t.currency).join(', ') : null

  const credits = entries.filter((e) => e.direction === 'credit').length
  const debits = entries.filter((e) => e.direction === 'debit').length
  const filtered = filter === 'all' ? entries : entries.filter((e) => e.direction === filter)
  const shown = filtered.slice(0, visible)

  const refreshAll = () => {
    refresh()
    wallet.refresh()
    txHistory.refresh()
    void loadGatewayState()
  }

  // Cached balance stays visible while refreshing; after a failed refresh it is not shown as current.
  const walletData = wallet.state.status !== 'error' ? wallet.state.data : null
  const balanceValue = walletData ? formatDisplayedAmount(walletData.balance, walletData.currency, displayCurrency) : null
  const balanceHint =
    wallet.state.status === 'error'
      ? 'Wallet service unavailable'
      : walletData
        ? walletData.heldAmount && walletData.heldAmount > 0 && walletData.availableBalance != null
          ? `${formatDisplayedAmount(walletData.availableBalance, walletData.currency, displayCurrency)} available · ${formatDisplayedAmount(walletData.heldAmount, walletData.currency, displayCurrency)} reserved for requests in progress`
          : walletData.updatedAt
          ? `Updated ${formatRelativeTime(walletData.updatedAt)}`
          : 'No wallet activity yet'
        : 'Loading…'

  const maxTopUpSelected = maxTopUpInCurrency(topUpCurrency, MAX_DEMO_TOPUP)
  const typedNumeric = Number(amountText.trim().replace(/,/g, ''))
  const topUpHint =
    topUpCurrency === 'INR'
      ? `Up to ${formatMoney(maxTopUpSelected, 'INR')} at a time.`
      : Number.isFinite(typedNumeric) && typedNumeric > 0
        ? `Credits ≈ ${formatMoney(convertToInr(typedNumeric, topUpCurrency), 'INR')} to your INR wallet · Max ${formatMoney(maxTopUpSelected, topUpCurrency)}.`
        : `Up to ${formatMoney(maxTopUpSelected, topUpCurrency)} at a time (1 ${topUpCurrency} = ${formatMoney(CURRENCIES[topUpCurrency].inrPerUnit, 'INR')}).`

  const columns: Column<LedgerEntry>[] = [
    { key: 'date', header: 'Date', render: (e) => <span className="cx-nowrap">{formatDateTime(e.at)}</span> },
    {
      key: 'type',
      header: 'Type',
      render: (e) => (
        <span className="cx-ledger-type">
          <span className={`cx-activity__icon cx-activity__icon--${e.direction === 'credit' ? 'success' : 'neutral'}`} aria-hidden="true">
            {e.direction === 'credit' ? <ArrowDownLeft size={15} /> : <ArrowUpRight size={15} />}
          </span>
          <span>
            {e.typeLabel}
            {e.status && e.status.toLowerCase() !== 'completed' ? (
              <>
                {' '}
                <StatusPill tone={statusTone(e.status)}>{humaniseCode(e.status)}</StatusPill>
              </>
            ) : null}
          </span>
        </span>
      ),
    },
    { key: 'desc', header: 'Description', render: (e) => e.description ?? <span className="cx-muted">—</span> },
    { key: 'amount', header: 'Amount', numeric: true, render: (e) => <AmountCell entry={e} displayCurrency={displayCurrency} /> },
  ]

  const historyBody = () => {
    if (state.status === 'error' && !workspace && txHistory.state.status !== 'ready') {
      return <ErrorState error={state.error} onRetry={refreshAll} onSignIn={() => void signOutToLogin()} what="your transaction history" />
    }
    if (!hasLedgerSource) {
      return <div className="cx-card__pad"><LoadingBlock lines={5} label="Loading transactions" /></div>
    }
    return (
      <>
        <DataTable
          caption="Wallet transactions"
          stackOnMobile
          columns={columns}
          rows={shown}
          rowKey={(e) => e.id}
          empty={
            entries.length === 0 ? (
              <EmptyState
                icon={<Receipt size={24} />}
                title="No transactions yet"
                body="When your wallet is credited or charged, each transaction will be listed here with its date, type and amount."
              />
            ) : (
              <EmptyState compact icon={<Receipt size={24} />} title={filter === 'credit' ? 'No credits in your history' : 'No charges in your history'} />
            )
          }
        />
        {filtered.length > shown.length ? (
          <div className="cx-inbox__more">
            <Button variant="secondary" onClick={() => setVisible((v) => v + PAGE_SIZE)}>
              Show more ({formatInteger(filtered.length - shown.length)} remaining)
            </Button>
          </div>
        ) : null}
      </>
    )
  }

  return (
    <>
      <PageHeader
        title="Billing & wallet"
        description="Your wallet balance and every recorded transaction."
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
            <Button variant="secondary" onClick={refreshAll} disabled={state.status === 'loading' || wallet.state.status === 'loading'}>
              <RefreshCw size={15} /> Refresh
            </Button>
            <Button variant="primary" onClick={openAdd}>
              <Plus size={15} /> Add money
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
            <strong>Paytm online payments active ({paytmConfig.env}).</strong> Wallet credits are confirmed server-side after
            Paytm verifies the transaction.
          </>
        ) : (
          <>
            <strong>Demo payments.</strong> Add money credits your wallet straight away. No real payment is taken, and each
            top-up appears in your history as a demo top-up.
            {paytmConfig && !paytmConfig.configured ? (
              <>
                {' '}
                Live Paytm gateway requires configuration ({paytmConfig.missing.join(', ') || 'PAYTM_*'}
                {paytmConfig.table_ready ? '' : ' and migration 018_payment_orders.sql'}).
              </>
            ) : null}
          </>
        )}
      </Notice>

      {paytmNotice ? <Notice icon={<CreditCard size={17} />}>{paytmNotice}</Notice> : null}
      {paytmError ? (
        <Notice icon={<Info size={17} />} tone="danger">
          {paytmError}
        </Notice>
      ) : null}

      <div className="cx-grid cx-grid--4" role="list" aria-label="Wallet summary">
        <Card as="div">
          <div role="listitem">
            <Stat icon={<Wallet size={15} />} label="Wallet balance" value={balanceValue} hint={balanceHint} />
          </div>
        </Card>
        <Card as="div">
          <div role="listitem">
            {!hasLedgerSource ? (
              <Skeleton height={64} />
            ) : (
              <Stat
                label="Total credited"
                value={primary ? formatDisplayedAmount(primary.credited, primary.currency, displayCurrency) : null}
                hint={primary ? `${formatInteger(credits)} credit${credits === 1 ? '' : 's'} · completed only` : 'No transactions yet'}
              />
            )}
          </div>
        </Card>
        <Card as="div">
          <div role="listitem">
            {!hasLedgerSource ? (
              <Skeleton height={64} />
            ) : (
              <Stat
                label="Total charged"
                value={primary ? formatDisplayedAmount(primary.debited, primary.currency, displayCurrency) : null}
                hint={primary ? `${formatInteger(debits)} charge${debits === 1 ? '' : 's'} · completed only` : 'No transactions yet'}
              />
            )}
          </div>
        </Card>
        <Card as="div">
          <div role="listitem">
            {!hasLedgerSource ? (
              <Skeleton height={64} />
            ) : (
              <Stat
                label="Transactions"
                value={formatInteger(entries.length)}
                hint={otherCurrencies ? `Totals shown in ${primary?.currency}; also recorded in ${otherCurrencies}` : 'All time'}
              />
            )}
          </div>
        </Card>
      </div>

      <section className="cx-section" aria-labelledby="cx-ledger-title">
        <Card flush>
          <div className="cx-card__pad">
            <CardHeader
              id="cx-ledger-title"
              title="Transaction history"
              description="Dates, types and amounts exactly as recorded"
              action={
                <Segmented
                  label="Filter transactions"
                  value={filter}
                  onChange={(f) => {
                    setFilter(f)
                    setVisible(PAGE_SIZE)
                  }}
                  options={[
                    { value: 'all', label: `All · ${entries.length}` },
                    { value: 'credit', label: `Credits · ${credits}` },
                    { value: 'debit', label: `Charges · ${debits}` },
                  ]}
                />
              }
            />
          </div>
          {historyBody()}
        </Card>
        <p className="cx-footnote">
          Totals add up completed transactions in each recorded currency. They describe the history above and are not a reconciliation of your balance.
        </p>
      </section>

      {paymentOrders.length > 0 ? (
        <section className="cx-section" aria-labelledby="cx-pay-orders-title">
          <Card flush>
            <div className="cx-card__pad">
              <CardHeader
                id="cx-pay-orders-title"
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
                  render: (o) => <StatusPill tone={statusTone(o.status === 'success' ? 'completed' : o.status)}>{humaniseCode(o.status)}</StatusPill>,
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
        title="Add money"
        description={
          paytmConfig?.configured
            ? 'Pay online via Paytm or use a demo top-up in INR, USD, EUR, GBP, or AED.'
            : 'Demo top-up: choose a currency (INR, USD, EUR, GBP, or AED) and the converted amount is credited to your wallet straight away.'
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
          <Field label={`Amount (${CURRENCIES[topUpCurrency].symbol})`} error={addError ?? undefined} hint={topUpHint}>
            {({ inputId, describedBy, invalid }) => (
              <TextInput
                id={inputId}
                value={amountText}
                onChange={(e) => setAmountText(e.target.value)}
                inputMode="decimal"
                autoComplete="off"
                aria-describedby={describedBy}
                aria-invalid={invalid}
                data-autofocus
                placeholder={topUpCurrency === 'INR' ? '500' : '50'}
              />
            )}
          </Field>
          <div className="cx-dialog__foot cx-dialog__foot--inline">
            <Button variant="ghost" onClick={closeAdd} disabled={adding || paytmSubmitting}>Cancel</Button>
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
            <Button variant="primary" type="submit" disabled={adding || paytmSubmitting}>{adding ? 'Adding…' : 'Add money'}</Button>
          </div>
        </form>
      </Dialog>

      <RewardsSection id="rewards-discounts" />

      <section className="cx-section" aria-labelledby="cx-pricing-title">
        <Card>
          <CardHeader id="cx-pricing-title" title="Pricing" description="How inference usage relates to your wallet" />
          <p className="cx-prose">
            <strong>Pricing is not configured.</strong> Per-model pricing has not been set up yet, so inference requests
            are recorded without a cost and are not charged to your wallet. Charges that do appear above are wallet
            transactions recorded by the platform.
          </p>
          <div className="cx-form__actions cx-form__actions--start">
            <ButtonLink to={`${sectionHref(getSection('overview'))}#usage-analytics`} variant="secondary" size="sm">
              Usage &amp; analytics <ArrowRight size={14} />
            </ButtonLink>
          </div>
        </Card>
      </section>
    </>
  )
}
