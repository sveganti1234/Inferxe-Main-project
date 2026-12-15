/** Control: pick a role and see which areas of the platform it reaches. Mirrors ACCESS_AREAS exactly; nothing is implied beyond it. */
import { AnimatePresence, motion } from 'framer-motion'
import { Check, Lock } from 'lucide-react'
import { useState } from 'react'
import { ACCESS_AREAS, ACCESS_ROLES, type AccessRole } from '../../data/content'

const ROLES: { id: AccessRole; label: string }[] = [
  { id: 'customer', label: 'Customer' },
  { id: 'admin', label: 'Admin' },
  { id: 'superadmin', label: 'Super admin' },
]
const CONSOLES = [...new Set(ACCESS_AREAS.map((a) => a.console))]

export function AccessMap() {
  const [role, setRole] = useState<AccessRole>('customer')
  const index = ROLES.findIndex((r) => r.id === role)
  return (
    <div className="sec-access">
      <div className="sec-access__roles" role="group" aria-label="Show access for a role">
        {ROLES.map((r) => (
          <button key={r.id} type="button" aria-pressed={role === r.id} className="sec-access__role" onClick={() => setRole(r.id)}>
            {role === r.id && (
              <motion.span
                layoutId="sec-access-pill"
                className="sec-access__pill"
                transition={{ type: 'spring', stiffness: 380, damping: 32 }}
              />
            )}
            <span>{r.label}</span>
          </button>
        ))}
      </div>

      <div className="sec-access__window">
        <div className="sec-access__chrome" aria-hidden>
          <i />
          <i />
          <i />
          <span>inferxe · access</span>
        </div>
        <div className="sec-access__panels">
          {CONSOLES.map((c, ci) => (
            <div key={c} className="sec-access__panel" style={{ ['--ci' as string]: ci }}>
              <span className="sec-access__console">{c}</span>
              <ul>
                {ACCESS_AREAS.filter((a) => a.console === c).map((a) => {
                  const ok = a.roles.includes(role)
                  return (
                    <li key={a.area} className={ok ? 'is-on' : undefined}>
                      {ok ? <Check aria-hidden /> : <Lock aria-hidden />}
                      <span>{a.area}</span>
                      <span className="sr-only">{ok ? ': allowed' : ': no access'}</span>
                    </li>
                  )
                })}
              </ul>
            </div>
          ))}
        </div>
      </div>

      <AnimatePresence mode="wait" initial={false}>
        <motion.p
          key={role}
          className="sec-access__note"
          aria-live="polite"
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          exit={{ opacity: 0, y: -6 }}
          transition={{ duration: 0.25 }}
        >
          <b>{ACCESS_ROLES[index].role}.</b> {ACCESS_ROLES[index].body}
        </motion.p>
      </AnimatePresence>
    </div>
  )
}
