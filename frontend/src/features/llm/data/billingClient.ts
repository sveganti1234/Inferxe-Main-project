/**
 * Billing client for the LLM Portal (`/llm/billing`).
 * Shares the authoritative wallet & Paytm payment endpoints on Port 8002 (`/api/wallet/*`, `/api/workspace/settings`)
 * without coupling to the GPU customer console's `/api/customer/workspace`.
 */
import { formatMoney, maxTopUpInCurrency, type CurrencyCode } from '../../../lib/currency'
import { customerRequest } from '../../customer/data/http'
import {
  MAX_DEMO_TOPUP,
  addMoneyToWallet,
  announceNotificationsChanged,
  createPaytmOrder,
  fetchPaymentOrderStatus,
  fetchPaymentOrders,
  fetchPaytmPaymentConfig,
  fetchWalletBalance,
  type PaymentOrderSummary,
  type PaytmInitiatedOrder,
  type PaytmPaymentConfigStatus,
} from '../../customer/data/serviceClients'

export {
  MAX_DEMO_TOPUP,
  addMoneyToWallet,
  announceNotificationsChanged,
  createPaytmOrder,
  fetchPaymentOrderStatus,
  fetchPaymentOrders,
  fetchPaytmPaymentConfig,
  fetchWalletBalance,
  type PaymentOrderSummary,
  type PaytmInitiatedOrder,
  type PaytmPaymentConfigStatus,
}

export interface WalletLedgerTransaction {
  id: string
  type: string
  direction: 'credit' | 'debit'
  amount: number
  currency: string
  status: string
  description: string
  balanceAfter: number | null
  createdAt: string | null
}

export interface WalletHistoryPage {
  transactions: WalletLedgerTransaction[]
  count: number
  limit: number
  offset: number
}

export interface BillingBudgetSettings {
  monthlyBudget: number | null
  budgetConfigured: boolean
  spendingAlertsEnabled: boolean
  weeklyReportEnabled: boolean
  corsOrigins: string
  currentMonthSpend: number
  updatedAt: string | null
}

const num = (value: unknown, fallback = 0): number => {
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  return Number.isFinite(n) ? n : fallback
}

const nullableNum = (value: unknown): number | null => {
  if (value === null || value === undefined || value === '') return null
  const n = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN
  return Number.isFinite(n) ? n : null
}

export function parseTopUpAmount(raw: string, currency: CurrencyCode = 'INR'): { amount: number } | { error: string } {
  const text = raw.trim().replace(/,/g, '')
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return { error: 'Enter a valid amount, for example 500 or 1250.50.' }
  const amount = Number(text)
  if (amount <= 0) return { error: 'Enter an amount greater than zero.' }
  const maxAllowed = maxTopUpInCurrency(currency, MAX_DEMO_TOPUP)
  if (amount > maxAllowed) return { error: `You can add at most ${formatMoney(maxAllowed, currency)} at a time.` }
  return { amount }
}

export function inferTransactionDirection(rawType: unknown, rawDirection: unknown, rawAmount: number): 'credit' | 'debit' {
  const dir = typeof rawDirection === 'string' ? rawDirection.trim().toLowerCase() : ''
  if (dir === 'credit' || dir === 'debit') return dir
  const txType = typeof rawType === 'string' ? rawType.trim().toLowerCase() : ''
  if (txType.includes('recharge') || txType.includes('top_up') || txType.includes('credit') || txType.includes('refund')) {
    return 'credit'
  }
  return rawAmount < 0 ? 'debit' : 'credit'
}

export async function fetchWalletTransactionsHistory(
  params: { limit?: number; offset?: number } = {},
  signal?: AbortSignal,
): Promise<WalletHistoryPage> {
  const limit = Math.min(Math.max(params.limit ?? 50, 1), 200)
  const offset = Math.max(params.offset ?? 0, 0)
  const body = await customerRequest<{
    transactions?: unknown[]
    count?: unknown
    limit?: unknown
    offset?: unknown
  }>('/api/wallet/transactions/history', {
    query: { limit, offset },
    signal,
  })
  const rows = Array.isArray(body?.transactions) ? body.transactions : []
  const transactions: WalletLedgerTransaction[] = rows
    .filter((r): r is Record<string, unknown> => !!r && typeof r === 'object')
    .map((r, idx) => {
      const rawAmount = num(r.amount)
      const direction = inferTransactionDirection(r.type, r.direction, rawAmount)
      return {
        id: typeof r.id === 'string' && r.id ? r.id : `tx_${offset + idx}`,
        type: typeof r.type === 'string' && r.type ? r.type : direction === 'credit' ? 'top_up' : 'usage_charge',
        direction,
        amount: Math.abs(rawAmount),
        currency: typeof r.currency === 'string' && r.currency.trim() ? r.currency.trim().toUpperCase() : 'INR',
        status: typeof r.status === 'string' && r.status ? r.status : 'completed',
        description: typeof r.description === 'string' && r.description ? r.description : 'Wallet transaction',
        balanceAfter: nullableNum(r.balance_after),
        createdAt: typeof r.created_at === 'string' ? r.created_at : null,
      }
    })
  return {
    transactions,
    count: num(body?.count, transactions.length),
    limit: num(body?.limit, limit),
    offset: num(body?.offset, offset),
  }
}

export async function fetchWorkspaceBillingSettings(signal?: AbortSignal): Promise<BillingBudgetSettings> {
  const body = await customerRequest<Record<string, unknown>>('/api/workspace/settings', { signal })
  const configured = body?.budget_configured === true
  return {
    monthlyBudget: configured ? nullableNum(body?.monthly_budget) : null,
    budgetConfigured: configured,
    spendingAlertsEnabled: body?.spending_alerts_enabled !== false,
    weeklyReportEnabled: body?.weekly_report_enabled === true,
    corsOrigins:
      typeof body?.cors_origins === 'string' && body.cors_origins.trim()
        ? body.cors_origins
        : 'https://app.novatech.ai, http://localhost:3000',
    currentMonthSpend: num(body?.current_month_spend, 0),
    updatedAt: typeof body?.updated_at === 'string' ? body.updated_at : null,
  }
}

export async function saveWorkspaceBillingBudget(params: {
  monthlyBudget: number
  spendingAlertsEnabled: boolean
  weeklyReportEnabled?: boolean
  corsOrigins?: string
}): Promise<BillingBudgetSettings> {
  const body = await customerRequest<Record<string, unknown>>('/api/workspace/settings', {
    method: 'POST',
    body: {
      monthly_budget: params.monthlyBudget,
      spending_alerts_enabled: params.spendingAlertsEnabled,
      weekly_report_enabled: params.weeklyReportEnabled ?? false,
      cors_origins: params.corsOrigins ?? 'https://app.novatech.ai, http://localhost:3000',
    },
  })
  return {
    monthlyBudget: body?.budget_configured === true ? nullableNum(body?.monthly_budget) : params.monthlyBudget,
    budgetConfigured: body?.budget_configured !== false,
    spendingAlertsEnabled: body?.spending_alerts_enabled !== false,
    weeklyReportEnabled: body?.weekly_report_enabled === true,
    corsOrigins: typeof body?.cors_origins === 'string' ? body.cors_origins : params.corsOrigins ?? '',
    currentMonthSpend: num(body?.current_month_spend, 0),
    updatedAt: typeof body?.updated_at === 'string' ? body.updated_at : null,
  }
}
