import { CustomerApiError, customerRequest, defaultMessage } from '../../customer/data/http'
import {
  fetchPaymentOrderStatus,
  fetchPaymentOrders,
  type PaymentOrderSummary,
} from '../../customer/data/serviceClients'

export interface WalletTransactionRecord {
  id: string
  type: string
  direction: 'credit' | 'debit'
  amount: number
  currency: string
  status: string
  description: string
  balanceAfter: number | null
  createdAt: string
  source?: string | null
  transactionReference?: string | null
  usageCategory?: string | null
}

export interface WalletTransactionPage {
  transactions: WalletTransactionRecord[]
  count: number
  limit: number
  offset: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value : null
}

function parseWalletTransaction(value: unknown): WalletTransactionRecord {
  if (!isRecord(value)) throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  const {
    id,
    type,
    direction,
    amount,
    currency,
    status,
    description,
    balance_after,
    created_at,
    source,
    transaction_reference,
    usage_category,
  } = value
  if (
    typeof id !== 'string' ||
    typeof type !== 'string' ||
    (direction !== 'credit' && direction !== 'debit') ||
    typeof amount !== 'number' ||
    !Number.isFinite(amount) ||
    typeof currency !== 'string' ||
    typeof status !== 'string' ||
    typeof description !== 'string' ||
    (balance_after !== null && (typeof balance_after !== 'number' || !Number.isFinite(balance_after))) ||
    typeof created_at !== 'string'
  ) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }
  return {
    id,
    type,
    direction,
    amount,
    currency,
    status,
    description,
    balanceAfter: balance_after,
    createdAt: created_at,
    source: optionalString(source),
    transactionReference: optionalString(transaction_reference),
    usageCategory: optionalString(usage_category),
  }
}

export async function fetchWalletTransactionPage(
  limit: number,
  offset: number,
  signal?: AbortSignal,
): Promise<WalletTransactionPage> {
  const body = await customerRequest<unknown>('/api/wallet/transactions/history', {
    query: { limit, offset },
    signal,
  })
  if (
    !isRecord(body) ||
    !Array.isArray(body.transactions) ||
    typeof body.count !== 'number' ||
    typeof body.limit !== 'number' ||
    typeof body.offset !== 'number'
  ) {
    throw new CustomerApiError('invalid_response', defaultMessage('invalid_response'))
  }
  return {
    transactions: body.transactions.map(parseWalletTransaction),
    count: body.count,
    limit: body.limit,
    offset: body.offset,
  }
}

export { fetchPaymentOrderStatus, fetchPaymentOrders, type PaymentOrderSummary }
