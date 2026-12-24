import * as Sentry from '@sentry/node'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { scrub } from './sentry-scrub.js'

// Kept away from the calls to Sentry: a stack trace quotes the source lines around them.
const name = 'Alice Martin'
const number = '+33612345678'
const extension = '4217'
const personal = /Alice|Martin|33612345678|4217/

const sent: string[] = []

beforeAll(() => {
  const client = Sentry.init({
    dsn: 'http://key@127.0.0.1:9/1',
    release: 'test',
    transport: options =>
      Sentry.createTransport(options, async ({ body }) => {
        sent.push(typeof body === 'string' ? body : Buffer.from(body).toString())
        return { statusCode: 200 }
      })
  })
  client!.addEventProcessor(scrub)
})
beforeEach(() => {
  sent.length = 0
})
afterAll(() => Sentry.close())

// Without what is random or measured (ids, dates, memory), which could hold the digits looked for.
const payload = async () => {
  await Sentry.flush(2000)
  // With a release, which the SDK also reads from GITHUB_SHA, the first error comes with a session of its own.
  const events = sent.map(envelope => envelope.split('\n')).filter(([, item]) => (JSON.parse(item!) as { type: string }).type === 'event')
  expect(events).toHaveLength(1)
  const event = JSON.parse(events[0]![2]!) as Sentry.ErrorEvent
  const { trace: _trace, device: _device, app: _app, ...contexts } = event.contexts!
  return JSON.stringify({ ...event, event_id: undefined, timestamp: undefined, contexts })
}

describe('scrub', () => {
  it('sends neither a number nor a name, wherever the log line has them', async () => {
    const error = Object.assign(new Error(`${name} (${number}) cannot be reached`, { cause: new Error(`sip:${number}@example.test refused`) }), { code: 'ECONNREFUSED', detail: name })
    Sentry.withScope(scope => {
      scope.setUser({ username: name })
      scope.setExtra('caller', number)
      scope.addBreadcrumb({ category: 'http', data: { url: `https://example.test/directory?q=${name}` } })
      Sentry.captureException(error, {
        contexts: { pino: { tenantId: 'acme', extension, displayName: name, alert: { number }, req: { url: `/api/v1/calls/${number}` }, msg: 'could not record call history' } }
      })
    })

    const text = await payload()
    expect(text).not.toMatch(personal)
    expect(text).toContain('ECONNREFUSED')
    expect(text).toContain('could not record call history')
    expect(text).toContain('"tenantId":"acme"')
    expect(text).toContain('sentry-scrub.spec')
  })

  it('leaves out a message that repeats the text of the error', async () => {
    const message = `no voicemail for ${name}`
    Sentry.captureException(new Error(message), { contexts: { pino: { reqId: 'r1', msg: message } } })

    const text = await payload()
    expect(text).not.toMatch(personal)
    expect(text).toContain('"reqId":"r1"')
  })

  it('hides the numbers of a line logged without an error', async () => {
    const message = `the mailbox of ${extension} is taken`
    Sentry.captureMessage(message, { level: 'error', contexts: { pino: { msg: message } } })

    const text = await payload()
    expect(text).not.toMatch(personal)
    expect(text).toContain('the mailbox of # is taken')
  })
})
