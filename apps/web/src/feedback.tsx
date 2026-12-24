import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import type { SentryConfig } from './config.js'
import { useT } from './i18n/useT.js'

export type OpenFeedback = (lang: string) => void

const FeedbackContext = createContext<OpenFeedback | null>(null)

/** Loads Sentry when the deployment has one. The app never waits for it: a browser that blocks it has no feedback entry. */
export const ReportingProvider = ({ sentry, children }: { sentry: SentryConfig | undefined; children: ReactNode }) => {
  const [open, setOpen] = useState<OpenFeedback | null>(null)
  useEffect(() => {
    if (!sentry) return
    import('./sentry.js').then(({ startSentry }) => setOpen(() => startSentry(sentry))).catch(() => undefined)
  }, [sentry])
  return <FeedbackContext.Provider value={open}>{children}</FeedbackContext.Provider>
}

/** Opens the feedback form in the language of the app, or null when the deployment has none. */
export const useFeedback = (): (() => void) | null => {
  const open = useContext(FeedbackContext)
  const { lang } = useT()
  return open && (() => open(lang))
}
