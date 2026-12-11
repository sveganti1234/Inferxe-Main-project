/** Icon + label for notification types emitted by the 8002 notification service. */
import { AlertTriangle, ArrowDownLeft, ArrowUpRight, Bell, Clock, CreditCard, Key, Megaphone, RotateCcw, Server, Sliders, Tag, Wrench } from 'lucide-react'
import type { ReactNode } from 'react'
import { humaniseCode } from '../data/selectors'

export function notificationVisual(type: string | null | undefined): { icon: ReactNode; label: string; tone: 'success' | 'warning' | 'info' | 'neutral' } {
  const t = (type ?? '').toUpperCase()
  if (t.includes('EXHAUST')) return { icon: <AlertTriangle size={16} />, label: 'Balance exhausted', tone: 'warning' }
  if (t === 'WALLET_ADMIN_CREDIT') return { icon: <ArrowDownLeft size={16} />, label: 'Admin credit', tone: 'success' }
  if (t === 'WALLET_TRANSACTION_FAILED') return { icon: <AlertTriangle size={16} />, label: 'Transaction failed', tone: 'warning' }
  if (t === 'PAYMENT_VERIFICATION_FAILED') return { icon: <AlertTriangle size={16} />, label: 'Verification failed', tone: 'warning' }
  if (t === 'PAYMENT_DECLINED') return { icon: <AlertTriangle size={16} />, label: 'Payment declined', tone: 'warning' }
  if (t === 'PAYMENT_FAILED') return { icon: <AlertTriangle size={16} />, label: 'Payment failed', tone: 'warning' }
  if (t === 'PAYMENT_PENDING') return { icon: <Clock size={16} />, label: 'Payment pending', tone: 'info' }
  if (t === 'PAYMENT_INITIATED') return { icon: <CreditCard size={16} />, label: 'Payment initiated', tone: 'info' }
  if (t === 'PAYMENT_SUCCESS') return { icon: <CreditCard size={16} />, label: 'Payment successful', tone: 'success' }
  if (t === 'REFUND_INITIATED') return { icon: <RotateCcw size={16} />, label: 'Refund initiated', tone: 'info' }
  if (t === 'REFUND_FAILED') return { icon: <AlertTriangle size={16} />, label: 'Refund failed', tone: 'warning' }
  if (t.includes('FAIL') || t.includes('ERROR')) return { icon: <AlertTriangle size={16} />, label: 'Deployment failed', tone: 'warning' }
  if (t.includes('RECHARGE') || t.includes('CREDIT')) return { icon: <ArrowDownLeft size={16} />, label: 'Wallet credit', tone: 'success' }
  if (t.includes('REFUND')) return { icon: <RotateCcw size={16} />, label: 'Wallet refund', tone: 'success' }
  if (t.includes('LOW_BALANCE') || t.includes('BALANCE')) return { icon: <AlertTriangle size={16} />, label: 'Low balance', tone: 'warning' }
  if (t.includes('DEBIT')) return { icon: <ArrowUpRight size={16} />, label: 'Wallet debit', tone: 'neutral' }
  if (t.includes('MAINTENANCE')) return { icon: <Wrench size={16} />, label: 'Maintenance', tone: 'warning' }
  if (t.includes('PRICE')) return { icon: <Tag size={16} />, label: 'Pricing', tone: 'info' }
  if (t.includes('KEY') || t.includes('SECURITY')) return { icon: <Key size={16} />, label: 'Security & Access', tone: 'neutral' }
  if (t.includes('PLAN') || t.includes('LIMIT') || t.includes('TIER') || t.includes('POLICY')) return { icon: <Sliders size={16} />, label: 'Plan & Quotas', tone: 'info' }
  if (t.includes('DEPLOY') || t.includes('GPU')) return { icon: <Server size={16} />, label: 'Infrastructure', tone: 'info' }
  if (t.includes('ANNOUNCE') || t.includes('SYSTEM') || t.includes('BROADCAST')) return { icon: <Megaphone size={16} />, label: 'Announcement', tone: 'info' }
  return { icon: <Bell size={16} />, label: humaniseCode(type) || 'Notification', tone: 'neutral' }
}
