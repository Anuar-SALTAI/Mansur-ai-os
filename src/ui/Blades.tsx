import { useId, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { useStore } from '../store'

export function Blade({ area, title, actions, children }: {
  area: 'history' | 'chat'
  title: string
  actions?: ReactNode
  children: ReactNode
}) {
  const heading = useId()
  return (
    <section className={`bl mansur-blade mansur-${area}`} aria-labelledby={heading}>
      <header className="bl-head">
        <h2 className="bl-title" id={heading}>{title}</h2>
        <div className="bl-acts">{actions}</div>
      </header>
      {children}
    </section>
  )
}

const sweeps = [1, 2, 3, 4, 5, 6]

export function BladeSweep() {
  const phase = useStore((s) => s.phase)
  const lite = useStore((s) => s.lite)
  return (
    <AnimatePresence>
      {phase === 'thinking' && !lite && (
        <motion.div className="blades" aria-hidden="true" initial={{ opacity: 0 }} animate={{ opacity: 1 }}
          exit={{ opacity: 0 }} transition={{ duration: 0.3 }}>
          <div className="blade-field">
            {sweeps.map((n) => <span key={n} className={`blade blade-${n}`} />)}
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}
