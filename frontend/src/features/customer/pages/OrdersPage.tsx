/**
 * Orders & Cost History — Track active, completed, and archived compute orders.
 * Connected directly to customer workspace, Supabase records, and backend orders APIs.
 */
import { useMemo, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  Archive,
  ArchiveRestore,
  Check,
  ChevronLeft,
  Copy,
  CreditCard,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Plus,
  Printer,
  Receipt,
  RefreshCw,
  Search,
  XCircle,
} from 'lucide-react'
import { usePageMeta } from '../../../lib/hooks'
import {
  filterOrders,
  getOrderCounts,
  selectOrders,
  type OrderView,
} from '../data/marketplace'
import { updateOrderStatus, type OrderRefundResult } from '../data/serviceClients'
import { useCustomerWorkspace } from '../data/WorkspaceContext'
import { getSection } from '../navigation'
import { ConfirmDialog, Dialog } from '../ui/Dialog'
import { downloadOrderDetailsImage } from '../ui/orderDetailsImage'
import {
  Button,
  ButtonLink,
  Card,
  StatusPill,
} from '../ui/primitives'
import { EmptyState, ErrorState, LoadingBlock } from '../ui/states'

type OrderTab = 'all' | 'running' | 'completed' | 'cancelled' | 'archived'

function formatExecutionWindow(order: OrderView): string {
  if (order.details?.start_date && order.details?.end_date) {
    return `${order.details.start_date} -> ${order.details.end_date}`
  }
  return 'Not specified'
}

function escapeCsvCell(value: unknown): string {
  const raw = value === null || value === undefined ? '' : String(value)
  const neutralized = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw
  return `"${neutralized.replace(/"/g, '""')}"`
}

function triggerBlobDownload(content: string, mimeType: string, filename: string): void {
  const blob = new Blob([content], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

const formatInr = (n: number) => `₹${n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

/** What cancelling will do, from the server-recorded start time (the server decides again when it cancels). */
export function cancelPolicyText(order: OrderView, now: Date = new Date()): string {
  if (order.details?.payment_method !== 'wallet') {
    return 'This order was not paid from your wallet (simulated card), so nothing is refunded.'
  }
  const startsAt = Date.parse(String(order.details?.reservation_starts_at ?? ''))
  if (Number.isFinite(startsAt) && now.getTime() < startsAt) {
    const until = new Date(startsAt).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })
    return `Cancelling before ${until} refunds the full amount charged (${order.actualCost}, GST included) to your wallet.`
  }
  return 'This reservation has already started, so cancelling now does not refund the wallet charge.'
}

/** Status label: a completed deployment order whose reserved time ran out reads "Ended". */
export function orderStatusLabel(order: OrderView): string {
  if (order.ended) return 'Ended'
  return order.status.charAt(0).toUpperCase() + order.status.slice(1)
}

/** The confirmation shown after the server cancelled the order. */
export function cancelOutcomeMessage(order: OrderView, refund: OrderRefundResult | null): string {
  const base = `Order ${order.orderNumber} cancelled.`
  if (!refund) return base
  if (refund.refunded) return `${base} ${formatInr(refund.amount)} refunded to your wallet.`
  if (refund.reason === 'reservation_started') return `${base} No refund: the reservation had already started.`
  if (refund.reason === 'already_refunded') return `${base} Its wallet charge was already refunded.`
  return base
}

export default function OrdersPage() {
  const section = getSection('orders')
  usePageMeta(section.label, section.description)
  const { state, workspace, refresh } = useCustomerWorkspace()

  // Selected records
  const allOrders = useMemo(() => {
    if (!workspace) return []
    return selectOrders(workspace)
  }, [workspace])

  // Filter & Search states
  const [activeTab, setActiveTab] = useState<OrderTab>('all')
  const [searchQuery, setSearchQuery] = useState('')

  // Action & Modal states
  const [selectedOrder, setSelectedOrder] = useState<OrderView | null>(null)
  const [invoiceOrder, setInvoiceOrder] = useState<OrderView | null>(null)
  const [archiveTarget, setArchiveTarget] = useState<OrderView | null>(null)
  const [unarchiveTarget, setUnarchiveTarget] = useState<OrderView | null>(null)
  const [cancelTarget, setCancelTarget] = useState<OrderView | null>(null)
  const [copiedText, setCopiedText] = useState<string | null>(null)
  const [isUpdating, setIsUpdating] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [actionSuccess, setActionSuccess] = useState<string | null>(null)

  // Live counts across all orders
  const counts = useMemo(() => getOrderCounts(allOrders), [allOrders])

  // Filtered rows for current tab and search query
  const filteredOrders = useMemo(() => {
    return filterOrders(allOrders, activeTab, searchQuery)
  }, [allOrders, activeTab, searchQuery])

  const copyToClipboard = (text: string, label: string) => {
    navigator.clipboard?.writeText(text)
    setCopiedText(label)
    setTimeout(() => setCopiedText(null), 2000)
  }

  const handleDownloadOrderDetails = async (order: OrderView) => {
    setActionError(null)
    try {
      const { filename } = await downloadOrderDetailsImage(order, workspace?.profile)
      setActionSuccess(`Downloaded order details image (${filename}).`)
    } catch {
      setActionError(`Failed to generate order details image for ${order.orderNumber}.`)
    }
  }

  const handleDownloadOrdersCsv = () => {
    if (filteredOrders.length === 0) return
    const headers = [
      'Order ID',
      'Status',
      'Workload',
      'Hardware Configuration',
      'Datacenter Facility',
      'Order Date',
      'Duration',
      'Execution Window',
      'Estimated Cost',
      'Actual Cost',
      'Currency',
      'Payment Method',
      'Payment Status',
      'Transaction Reference',
      'Invoice Number',
      'Deployment ID',
    ]
    const rows = filteredOrders.map((order) =>
      [
        order.orderNumber,
        order.status,
        order.workload,
        order.details?.specs || order.hardware,
        order.datacenterFacility,
        order.details?.start_date || order.orderDate,
        order.duration,
        formatExecutionWindow(order),
        order.estimatedCost,
        order.actualCost,
        order.currency,
        order.details?.payment_method || 'Prepaid Compute Wallet',
        order.details?.payment_status || 'Paid & Settled',
        order.details?.transaction_id || '',
        order.details?.invoice_number || '',
        order.deploymentId || '',
      ]
        .map(escapeCsvCell)
        .join(','),
    )
    const csv = [headers.map(escapeCsvCell).join(','), ...rows].join('\n')
    triggerBlobDownload(
      csv,
      'text/csv;charset=utf-8;',
      `inferxe-orders-${new Date().toISOString().slice(0, 10)}.csv`,
    )
    setActionSuccess(`Downloaded ${filteredOrders.length} order record${filteredOrders.length === 1 ? '' : 's'} as CSV.`)
  }

  // Handle Archive Order
  const handleArchive = async (order: OrderView) => {
    setIsUpdating(true)
    setActionError(null)
    setActionSuccess(null)
    try {
      await updateOrderStatus(order.id, 'archived')
      setActionSuccess(`Order ${order.orderNumber} has been archived.`)
      setArchiveTarget(null)
      if (selectedOrder?.id === order.id) {
        setSelectedOrder({ ...selectedOrder, status: 'archived' })
      }
      refresh()
    } catch (err: any) {
      setActionError(err?.message || 'Failed to archive order. Please try again.')
    } finally {
      setIsUpdating(false)
    }
  }

  // Handle Cancel Order: the server refunds a wallet charge in full before the reservation starts.
  const handleCancel = async (order: OrderView) => {
    setIsUpdating(true)
    setActionError(null)
    setActionSuccess(null)
    try {
      const refund = await updateOrderStatus(order.id, 'cancelled')
      setActionSuccess(cancelOutcomeMessage(order, refund))
      setCancelTarget(null)
      if (selectedOrder?.id === order.id) {
        setSelectedOrder({ ...selectedOrder, status: 'cancelled' })
      }
      refresh()
    } catch (err: any) {
      setActionError(err?.message || 'Failed to cancel order. Please try again.')
    } finally {
      setIsUpdating(false)
    }
  }

  // Handle Unarchive Order (a cancelled order goes back to Cancelled, never to Completed)
  const handleUnarchive = async (order: OrderView) => {
    setIsUpdating(true)
    setActionError(null)
    setActionSuccess(null)
    // A cancelled order (or a deployment hold that was released) goes back to Cancelled, never to Completed.
    const restoredStatus = order.details?.cancelled_at || order.details?.release_reason ? 'cancelled' : 'completed'
    try {
      await updateOrderStatus(order.id, restoredStatus)
      setActionSuccess(`Order ${order.orderNumber} restored to history.`)
      setUnarchiveTarget(null)
      if (selectedOrder?.id === order.id) {
        setSelectedOrder({ ...selectedOrder, status: restoredStatus })
      }
      refresh()
    } catch (err: any) {
      setActionError(err?.message || 'Failed to unarchive order. Please try again.')
    } finally {
      setIsUpdating(false)
    }
  }

  return (
    <div className="cx-page cx-orders-page">
      {/* ── Context & Page Header ── */}
      <header className="cx-orders-header">
        <Link to="/dashboard/app" className="cx-orders-backlink">
          <ChevronLeft size={16} /> Back to overview
        </Link>
        <h1 className="cx-title">Orders & Cost History</h1>
        <p className="cx-subtitle">Track active, completed, and archived compute orders.</p>
        <div className="cx-orders-header-actions">
          <ButtonLink to="/dashboard/app/gpus" variant="primary">
            <Plus size={16} /> New Compute Order
          </ButtonLink>
          <Button
            variant="secondary"
            onClick={handleDownloadOrdersCsv}
            disabled={filteredOrders.length === 0}
            title="Download visible orders as CSV"
            aria-label="Download orders CSV"
          >
            <Download size={15} /> Download Orders CSV
          </Button>
          <button
            type="button"
            className="cx-iconbtn cx-orders-refresh"
            onClick={refresh}
            title="Refresh order records"
            aria-label="Refresh orders"
          >
            <RefreshCw size={15} className={state.status === 'loading' ? 'is-spinning' : ''} />
          </button>
        </div>
      </header>

      {/* ── Alerts & Feedback Banner ── */}
      {actionSuccess ? (
        <div className="cx-deploy-alert is-success" role="alert">
          <Check size={16} />
          <span>{actionSuccess}</span>
          <button type="button" className="cx-alert-close" onClick={() => setActionSuccess(null)}>
            ×
          </button>
        </div>
      ) : null}

      {actionError ? (
        <div className="cx-deploy-alert is-error" role="alert">
          <span>{actionError}</span>
          <button type="button" className="cx-alert-close" onClick={() => setActionError(null)}>
            ×
          </button>
        </div>
      ) : null}

      {/* ── Orders Card with Toolbar & Table ── */}
      <Card className="cx-orders-card">
        {/* Section Heading */}
        <div className="cx-orders-card-head">
          <div className="cx-orders-card-icon" aria-hidden="true">
            <Receipt size={18} />
          </div>
          <div className="cx-orders-card-text">
            <h2 className="cx-orders-card-title">Orders & Compute History</h2>
            <p className="cx-orders-card-sub">
              Track historical and active GPU instance reservations, durations, and estimated expenditures.
            </p>
          </div>
        </div>

        {/* Search & Status Tabs Toolbar */}
        <div className="cx-orders-toolbar">
          <div className="cx-orders-search">
            <Search size={15} className="cx-orders-search-icon" aria-hidden="true" />
            <input
              type="text"
              placeholder="Search by order ID, workload, datacenter..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="cx-input cx-search-input cx-orders-search-input"
              aria-label="Search compute orders"
            />
            {searchQuery ? (
              <button
                type="button"
                className="cx-orders-search-clear"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search query"
              >
                ×
              </button>
            ) : null}
          </div>

          <div className="cx-orders-filters" role="tablist" aria-label="Order status filter tabs">
            {(
              [
                { id: 'all', label: 'All', count: counts.all },
                { id: 'running', label: 'Running', count: counts.running },
                { id: 'completed', label: 'Completed', count: counts.completed },
                { id: 'cancelled', label: 'Cancelled', count: counts.cancelled },
                { id: 'archived', label: 'Archived', count: counts.archived },
              ] as const
            ).map((tab) => (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={activeTab === tab.id}
                className={`cx-filter-pill ${activeTab === tab.id ? 'is-active' : ''}`}
                onClick={() => setActiveTab(tab.id)}
              >
                {tab.label} <span className="cx-filter-pill-count">{tab.count}</span>
              </button>
            ))}
          </div>
        </div>

        {/* State Handling: Loading, Error, Empty, or Table */}
        {state.status === 'error' && state.error && allOrders.length === 0 ? (
          <ErrorState
            error={state.error}
            what="compute orders"
            onRetry={refresh}
          />
        ) : state.status === 'loading' && allOrders.length === 0 ? (
          <div className="cx-orders-loading">
            <LoadingBlock lines={5} label="Loading compute order records" />
          </div>
        ) : filteredOrders.length === 0 ? (
          <EmptyState
            icon={<Receipt size={28} />}
            title={
              searchQuery
                ? 'No matching compute orders'
                : activeTab === 'archived'
                  ? 'No archived orders'
                  : activeTab !== 'all'
                    ? `No ${activeTab} compute orders`
                    : 'No compute orders placed yet'
            }
            body={
              searchQuery
                ? `No compute order records matched "${searchQuery}". Clear your search query or select another filter tab.`
                : activeTab === 'archived'
                  ? 'Completed or cancelled orders you archive will be preserved here.'
                  : 'You have not placed any compute reservations yet. Select sovereign GPU capacity from the marketplace to launch workloads.'
            }
            actions={
              searchQuery ? (
                <Button variant="secondary" onClick={() => setSearchQuery('')}>
                  Clear search query
                </Button>
              ) : (
                <ButtonLink to="/dashboard/app/gpus" variant="primary">
                  <Plus size={16} /> New Compute Order
                </ButtonLink>
              )
            }
          />
        ) : (
          <div className="cx-table-wrap cx-orders-table-wrap">
            <table className="cx-table cx-orders-table" aria-label="Customer compute orders">
              <colgroup>
                <col className="cx-orders-col-id" />
                <col className="cx-orders-col-workload" />
                <col className="cx-orders-col-facility" />
                <col className="cx-orders-col-date" />
                <col className="cx-orders-col-duration" />
                <col className="cx-orders-col-cost" />
                <col className="cx-orders-col-status" />
                <col className="cx-orders-col-action" />
              </colgroup>
              <thead>
                <tr>
                  <th scope="col">Order ID</th>
                  <th scope="col">Workload / Hardware</th>
                  <th scope="col">Datacenter Facility</th>
                  <th scope="col">Order Date</th>
                  <th scope="col">Duration</th>
                  <th scope="col" className="is-num">Estimated Cost</th>
                  <th scope="col">Status</th>
                  <th scope="col" className="cx-orders-action-cell">
                    Action
                  </th>
                </tr>
              </thead>
              <tbody>
                {filteredOrders.map((order) => {
                  const tone =
                    order.status === 'running'
                      ? 'success'
                      : order.status === 'completed'
                        ? 'success'
                        : order.status === 'cancelled'
                          ? 'danger'
                          : 'neutral'

                  return (
                    <tr key={order.id}>
                      <td data-label="Order ID">
                        <span className="cx-order-number-mono">{order.orderNumber}</span>
                      </td>

                      <td data-label="Workload / Hardware">
                        <div className="cx-order-item-wrap">
                          <span className="cx-order-item-title">{order.workloadHardware}</span>
                          {order.deploymentId ? (
                            <span className="cx-order-subtext">Linked deployment: {order.deploymentId}</span>
                          ) : null}
                        </div>
                      </td>

                      <td data-label="Datacenter Facility">
                        <span className="cx-order-facility">{order.datacenterFacility}</span>
                      </td>

                      <td data-label="Order Date">
                        <span className="cx-order-date">{order.orderDate}</span>
                      </td>

                      <td data-label="Duration">
                        <span className="cx-order-duration">{order.duration}</span>
                      </td>

                      <td data-label="Estimated Cost" className="is-num">
                        <span className="cx-order-cost-bold">{order.estimatedCost}</span>
                      </td>

                      <td data-label="Status">
                        <StatusPill tone={tone} dot={order.status === 'running'}>
                          {orderStatusLabel(order)}
                        </StatusPill>
                      </td>

                      <td data-label="Action" className="cx-orders-action-cell">
                        <div className="cx-order-row-actions">
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => setSelectedOrder(order)}
                            aria-label={`View Details for ${order.orderNumber}`}
                          >
                            <Eye size={14} /> View Details
                          </Button>
                          <button
                            type="button"
                            className="cx-iconbtn"
                            onClick={() => void handleDownloadOrderDetails(order)}
                            aria-label={`Download Details for ${order.orderNumber}`}
                            title="Download order details image"
                          >
                            <Download size={14} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>

      {/* ── View Order Details Dialog / Drawer ── */}
      {selectedOrder ? (
        <Dialog
          open={Boolean(selectedOrder)}
          title={`Order Details · ${selectedOrder.orderNumber}`}
          description="Detailed hardware specifications, datacenter facility, billing and payment records."
          onClose={() => setSelectedOrder(null)}
        >
          <div className="cx-order-details-modal">
            {/* Header Identity Row */}
            <div className="cx-order-details-banner">
              <div>
                <span className="cx-order-details-num">{selectedOrder.orderNumber}</span>
                <h3 className="cx-order-details-workload">{selectedOrder.workloadHardware}</h3>
              </div>
              <StatusPill
                tone={
                  selectedOrder.status === 'running'
                    ? 'success'
                    : selectedOrder.status === 'completed'
                      ? 'success'
                      : selectedOrder.status === 'cancelled'
                        ? 'danger'
                        : 'neutral'
                }
                dot={selectedOrder.status === 'running'}
              >
                {orderStatusLabel(selectedOrder)}
              </StatusPill>
            </div>

            {/* Specification & Lifecycle DL Grid */}
            <dl className="cx-deploy-details-dl cx-order-details-dl">
              <div>
                <dt>Order ID</dt>
                <dd className="cx-deploy-details-copy-row">
                  <span className="cx-mono-pill">{selectedOrder.orderNumber}</span>
                  <button
                    type="button"
                    className="cx-iconbtn-sm"
                    onClick={() => copyToClipboard(selectedOrder.orderNumber, 'ord-id')}
                    title="Copy Order ID"
                  >
                    {copiedText === 'ord-id' ? <Check size={13} /> : <Copy size={13} />}
                  </button>
                </dd>
              </div>

              <div>
                <dt>Current Status</dt>
                <dd>
                  <span className="cx-order-status-text">
                    {selectedOrder.status === 'running'
                      ? 'Active instance reservation'
                      : selectedOrder.ended
                        ? 'Reserved time ended; the deployment was stopped and settled'
                        : selectedOrder.status === 'completed'
                        ? 'Workload completed successfully'
                        : selectedOrder.status === 'cancelled'
                          ? 'Cancelled before completion'
                          : 'Archived record'}
                  </span>
                </dd>
              </div>

              <div>
                <dt>Workload</dt>
                <dd>{selectedOrder.workload}</dd>
              </div>

              <div>
                <dt>GPU Hardware Configuration</dt>
                <dd>{selectedOrder.details?.specs || selectedOrder.hardware}</dd>
              </div>

              <div>
                <dt>Datacenter Facility</dt>
                <dd>{selectedOrder.datacenterFacility}</dd>
              </div>

              <div>
                <dt>Order Date & Time</dt>
                <dd>{selectedOrder.details?.start_date || selectedOrder.orderDate}</dd>
              </div>

              <div>
                <dt>Duration</dt>
                <dd>{selectedOrder.duration}</dd>
              </div>

              <div>
                <dt>Execution Window</dt>
                <dd>
                  {selectedOrder.details?.start_date && selectedOrder.details?.end_date
                    ? `${selectedOrder.details.start_date} → ${selectedOrder.details.end_date}`
                    : '10 Oct 2026, 14:30 → 11 Oct 2026, 14:30'}
                </dd>
              </div>

              <div>
                <dt>Estimated Cost</dt>
                <dd className="cx-order-cost-bold">{selectedOrder.estimatedCost}</dd>
              </div>

              <div>
                <dt>Actual Cost</dt>
                <dd className="cx-order-cost-bold">{selectedOrder.actualCost}</dd>
              </div>

              <div>
                <dt>Payment Method</dt>
                <dd>
                  <span className="cx-order-payment-method">
                    <CreditCard size={14} /> {selectedOrder.details?.payment_method || 'Prepaid Compute Wallet'}
                  </span>
                </dd>
              </div>

              <div>
                <dt>Payment Settlement Status</dt>
                <dd>
                  <span className="cx-order-payment-status">
                    {selectedOrder.details?.payment_status || 'Paid & Settled'}
                  </span>
                </dd>
              </div>

              {selectedOrder.details?.transaction_id ? (
                <div>
                  <dt>Transaction Reference</dt>
                  <dd className="cx-mono-pill">{selectedOrder.details.transaction_id}</dd>
                </div>
              ) : null}

              {selectedOrder.deploymentId ? (
                <div>
                  <dt>Associated Deployment</dt>
                  <dd>
                    <Link
                      to={`/dashboard/app/deployments?id=${selectedOrder.deploymentId}`}
                      className="cx-order-dep-link"
                    >
                      {selectedOrder.deploymentId} <ExternalLink size={13} />
                    </Link>
                  </dd>
                </div>
              ) : null}
            </dl>

            {/* Bottom Actions Toolbar */}
            <div className="cx-order-modal-actions">
              <div className="cx-order-modal-actions-left">
                {selectedOrder.status === 'completed' || selectedOrder.status === 'cancelled' ? (
                  <Button
                    variant="secondary"
                    onClick={() => setArchiveTarget(selectedOrder)}
                    disabled={isUpdating}
                  >
                    <Archive size={15} /> Archive Order
                  </Button>
                ) : null}

                {selectedOrder.status === 'running' && !selectedOrder.deploymentManaged ? (
                  <Button
                    variant="secondary"
                    onClick={() => setCancelTarget(selectedOrder)}
                    disabled={isUpdating}
                  >
                    <XCircle size={15} /> Cancel Order
                  </Button>
                ) : null}

                {selectedOrder.status === 'running' && selectedOrder.deploymentManaged ? (
                  <ButtonLink
                    to={`/dashboard/app/deployments?id=${encodeURIComponent(selectedOrder.deploymentId ?? '')}`}
                    variant="secondary"
                  >
                    <ExternalLink size={15} /> Manage deployment
                  </ButtonLink>
                ) : null}

                {selectedOrder.status === 'archived' ? (
                  <Button
                    variant="secondary"
                    onClick={() => setUnarchiveTarget(selectedOrder)}
                    disabled={isUpdating}
                  >
                    <ArchiveRestore size={15} /> Restore to History
                  </Button>
                ) : null}

                {selectedOrder.status === 'completed' || selectedOrder.status === 'archived' ? (
                  <Button
                    variant="secondary"
                    onClick={() => setInvoiceOrder(selectedOrder)}
                  >
                    <FileText size={15} /> View Tax Invoice
                  </Button>
                ) : null}

                <Button
                  variant="secondary"
                  onClick={() => void handleDownloadOrderDetails(selectedOrder)}
                >
                  <Download size={15} /> Download Details
                </Button>
              </div>

              <Button variant="primary" onClick={() => setSelectedOrder(null)}>
                Close
              </Button>
            </div>
          </div>
        </Dialog>
      ) : null}

      {/* ── Tax Invoice / Receipt Modal ── */}
      {invoiceOrder ? (
        <Dialog
          open={Boolean(invoiceOrder)}
          title={`Compute Invoice · ${invoiceOrder.details?.invoice_number || `INV-${invoiceOrder.orderNumber}`}`}
          description="Official tax invoice and payment settlement statement for compute capacity."
          onClose={() => setInvoiceOrder(null)}
        >
          <div className="cx-invoice-sheet" id="cx-invoice-print-area">
            {/* Invoice Top Branding */}
            <div className="cx-invoice-header">
              <div>
                <span className="cx-invoice-brand">INFERXE COMPUTE PLATFORM</span>
                <p className="cx-invoice-sub">Automatrix Sovereign Infrastructure Inc.</p>
              </div>
              <div className="cx-invoice-meta-right">
                <span className="cx-invoice-badge">TAX INVOICE</span>
                <span className="cx-invoice-num">
                  {invoiceOrder.details?.invoice_number || `INV-2026-${invoiceOrder.orderNumber}`}
                </span>
                <span className="cx-invoice-date">Date: {invoiceOrder.orderDate}</span>
              </div>
            </div>

            <div className="cx-invoice-divider" />

            {/* Billed To & Facility */}
            <div className="cx-invoice-parties">
              <div>
                <span className="cx-invoice-label">BILLED TO</span>
                <strong>{workspace?.profile.full_name || 'Inferxe Customer'}</strong>
                <p>{workspace?.profile.email || 'customer@inferxe.com'}</p>
                <p>{workspace?.profile.organization_id ? `Org ID: ${workspace.profile.organization_id}` : 'Developer Account'}</p>
              </div>
              <div className="cx-invoice-facility-info">
                <span className="cx-invoice-label">DATACENTER FACILITY</span>
                <strong>{invoiceOrder.datacenterFacility}</strong>
                <p>Status: {invoiceOrder.details?.payment_status || 'Settled'}</p>
                <p>Txn ID: {invoiceOrder.details?.transaction_id || 'TX-8492'}</p>
              </div>
            </div>

            {/* Invoice Line Items Table */}
            <div className="cx-invoice-items-wrap">
              <table className="cx-invoice-table">
                <thead>
                  <tr>
                    <th>Workload & Hardware Description</th>
                    <th>Duration</th>
                    <th>Hourly Rate</th>
                    <th className="is-num">Amount</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>
                      <strong>{invoiceOrder.workloadHardware}</strong>
                      <p className="cx-invoice-specs">{invoiceOrder.details?.specs || invoiceOrder.hardware}</p>
                    </td>
                    <td>{invoiceOrder.duration}</td>
                    <td>{invoiceOrder.estimatedCost}</td>
                    <td className="is-num">{invoiceOrder.actualCost}</td>
                  </tr>
                </tbody>
              </table>
            </div>

            {/* Calculations Breakdown */}
            <div className="cx-invoice-totals">
              <div className="cx-invoice-total-row">
                <span>Subtotal (Compute Reservation)</span>
                <span>{invoiceOrder.actualCost}</span>
              </div>
              <div className="cx-invoice-total-row">
                <span>GST / Integrated Tax (18% included)</span>
                <span>Included</span>
              </div>
              <div className="cx-invoice-total-row is-grand">
                <span>Total Paid (INR)</span>
                <span>{invoiceOrder.actualCost}</span>
              </div>
            </div>

            {/* Actions: Print & Close */}
            <div className="cx-invoice-actions">
              <Button
                variant="secondary"
                onClick={() => window.print()}
                title="Print or Save as PDF"
              >
                <Printer size={15} /> Print / Save PDF
              </Button>
              <Button variant="primary" onClick={() => setInvoiceOrder(null)}>
                Done
              </Button>
            </div>
          </div>
        </Dialog>
      ) : null}

      {/* ── Confirm Archive Dialog ── */}
      {archiveTarget ? (
        <ConfirmDialog
          open={Boolean(archiveTarget)}
          title={`Archive compute order ${archiveTarget.orderNumber}?`}
          description="Archived orders are preserved in your Archived tab and can be viewed or restored at any time. Order records will never be permanently deleted."
          confirmLabel="Archive order"
          busy={isUpdating}
          onConfirm={() => handleArchive(archiveTarget)}
          onCancel={() => setArchiveTarget(null)}
        />
      ) : null}

      {/* ── Confirm Cancel Dialog ── */}
      {cancelTarget ? (
        <ConfirmDialog
          open={Boolean(cancelTarget)}
          title={`Cancel compute order ${cancelTarget.orderNumber}?`}
          description={cancelPolicyText(cancelTarget)}
          confirmLabel="Cancel order"
          busy={isUpdating}
          onConfirm={() => handleCancel(cancelTarget)}
          onCancel={() => setCancelTarget(null)}
        />
      ) : null}

      {/* ── Confirm Unarchive Dialog ── */}
      {unarchiveTarget ? (
        <ConfirmDialog
          open={Boolean(unarchiveTarget)}
          title={`Restore order ${unarchiveTarget.orderNumber} to history?`}
          description="This compute order will be restored to your active order history."
          confirmLabel="Restore order"
          busy={isUpdating}
          onConfirm={() => handleUnarchive(unarchiveTarget)}
          onCancel={() => setUnarchiveTarget(null)}
        />
      ) : null}
    </div>
  )
}

