import { getFeedbackLabels } from '@linagora/twake-feedback'
import { makeFeedbackIntegration } from '@linagora/twake-feedback/sentry'
import * as Sentry from '@sentry/react'
import type { SentryConfig } from './config.js'
import type { OpenFeedback } from './feedback.js'

// A path can carry a phone number or an email, a query the sign-in code.
const cleanUrl = (url: string) =>
  url
    .replace(/[?#].*$/s, '')
    .replace(/[^/]*(?:@|%40)[^/]*/g, '*')
    .replace(/(?:\+|%2B)?\d{3,}(?=\/|$)/gi, '*')

/** What leaves the browser: the type and the stack of an error, never its text, which can name a person or a number. */
export const scrubEvent = <E extends Sentry.Event>(event: E): E => {
  const clean = { ...event }
  delete clean.extra
  delete clean.user
  if (event.exception?.values) clean.exception = { values: event.exception.values.map(({ value: _value, ...rest }) => rest) }
  if (event.request) clean.request = event.request.url ? { url: cleanUrl(event.request.url) } : {}
  if (typeof event.contexts?.feedback?.url === 'string') clean.contexts = { ...event.contexts, feedback: { ...event.contexts.feedback, url: cleanUrl(event.contexts.feedback.url) } }
  return clean
}

/** Clicks and console lines hold the names and numbers on the page: only the requests and the changes of page stay. */
export const scrubBreadcrumb = (breadcrumb: Sentry.Breadcrumb): Sentry.Breadcrumb | null => {
  if (/^(ui\.|console$)/.test(breadcrumb.category ?? '')) return null
  const data = { ...breadcrumb.data }
  for (const key of ['url', 'from', 'to']) if (typeof data[key] === 'string') data[key] = cleanUrl(data[key])
  return { ...breadcrumb, data }
}

/** Starts Sentry, for errors only. Answers what opens the feedback form, or null when it is off. */
export const startSentry = ({ dsn, environment, feedback }: SentryConfig): OpenFeedback | null => {
  const styleNonce = document.querySelector<HTMLMetaElement>('meta[name="csp-nonce"]')?.content
  const integration = feedback ? makeFeedbackIntegration({ ...(styleNonce ? { styleNonce } : {}) }) : null
  Sentry.init({
    dsn,
    ...(environment ? { environment } : {}),
    initialScope: { tags: { app: 'twake-phone-web' } },
    dataCollection: { userInfo: false, cookies: false, httpHeaders: false, httpBodies: [], urlQueryParams: false },
    integrations: integration ? [integration] : [],
    denyUrls: [/^(chrome|moz|safari(-web)?)-extension:\/\//],
    beforeBreadcrumb: scrubBreadcrumb
  })
  // Not `beforeSend`: the feedback does not go through it.
  Sentry.addEventProcessor(scrubEvent)
  if (!integration) return null

  let isOpen = false
  return (lang, dark) => {
    if (isOpen) return
    isOpen = true
    integration.setTheme(dark ? 'dark' : 'light')
    let form: Awaited<ReturnType<typeof integration.createForm>> | undefined
    const close = () => {
      form?.removeFromDom()
      isOpen = false
    }
    integration.createForm({ ...getFeedbackLabels(lang), onFormClose: close, onFormSubmitted: close }).then(
      created => {
        form = created
        created.appendToDom()
        created.open()
      },
      (err: unknown) => {
        isOpen = false
        Sentry.captureException(err)
      }
    )
  }
}
