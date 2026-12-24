import { describe, expect, it } from 'vitest'
import { scrubBreadcrumb, scrubEvent } from './sentry.js'

describe('what the app sends to Sentry', () => {
  it('keeps the type and the stack of an error, not its text nor what surrounds it', () => {
    const stacktrace = { frames: [{ filename: 'index.js', lineno: 1 }] }
    const event = scrubEvent({
      exception: { values: [{ type: 'TypeError', value: 'no call with Alice Martin', stacktrace }] },
      extra: { __serialized__: { number: '+33142000001' } },
      user: { email: 'alice@example.org' },
      request: { url: 'https://phone.example.org/callback?code=secret', headers: { Referer: 'https://sso.example.org/?user=alice' } }
    })
    expect(event).toEqual({ exception: { values: [{ type: 'TypeError', stacktrace }] }, request: { url: 'https://phone.example.org/callback' } })
  })

  it('keeps the words of a feedback, and cleans the address of its page', () => {
    const event = scrubEvent({ type: 'feedback', contexts: { feedback: { message: 'The ringtone is too loud', url: 'https://phone.example.org/recents?q=alice' } } })
    expect(event.contexts?.feedback).toEqual({ message: 'The ringtone is too loud', url: 'https://phone.example.org/recents' })
  })

  it('takes the numbers, the emails and the query out of the addresses before an error', () => {
    const crumb = (url: string) => scrubBreadcrumb({ category: 'fetch', data: { url, status_code: 500 } })?.data ?? {}
    expect(crumb('https://api.example.org/api/v1/admin/dids/%2B33142000001?x=1')).toEqual({ url: 'https://api.example.org/api/v1/admin/dids/*', status_code: 500 })
    expect(crumb('/people/alice@example.org/calls').url).toBe('/people/*/calls')
    expect(crumb('/api/v1/recents').url).toBe('/api/v1/recents')
  })

  it('drops the clicks and the console, which hold the names on the page', () => {
    expect(scrubBreadcrumb({ category: 'ui.click', message: 'button[aria-label="Call Alice Martin"]' })).toBeNull()
    expect(scrubBreadcrumb({ category: 'console', message: 'INVITE sip:101@example.org' })).toBeNull()
  })
})
