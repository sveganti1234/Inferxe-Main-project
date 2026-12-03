import type { CSSProperties, ReactNode } from 'react'
import { useTilt } from '../../features/customer/ui/useTilt'

/**
 * Same cursor tilt + edge glow as the GPU marketplace cards. Wraps exactly one card element;
 * `strength` scales the angle (1 = marketplace card, lower for large surfaces).
 */
export function Tilt({ children, strength = 0.6, className = '' }: { children: ReactNode; strength?: number; className?: string }) {
  const tilt = useTilt()
  return (
    <div className={`pf-tilt ${className}`} style={{ '--k': strength } as CSSProperties} {...tilt}>
      {children}
    </div>
  )
}
