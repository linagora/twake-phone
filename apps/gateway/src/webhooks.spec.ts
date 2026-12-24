import '../test/own-database.mjs'
import { randomBytes } from 'node:crypto'
import pg from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { encrypt } from './crypto.js'
import { MemoryStore } from './store/memory.js'
import { PgStore } from './store/pg.js'
import { BlockList } from 'node:net'
import { WEBHOOK_STATE_ROLE, type Store, type WebhookDeliveryRecord, type WebhookSubscriptionRecord } from './store/types.js'
import { DeliveryError, verifyWebhookSignature, type PostOptions } from './webhook-delivery.js'
import { presenceEvent, type PublishedWebhookEvent } from './webhook-events.js'
import { WebhookHub, parseSubscription, pauseMs, retryDelayMs, secretContext, type WebhookHubOptions } from './webhooks.js'

const key = randomBytes(32)
const SECRET = 'whsec_test-secret'
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined }
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const until = async <T>(what: string, fn: () => Promise<T | undefined | false> | T | undefined | false, timeout = 3000): Promise<T> => {
  const end = Date.now() + timeout
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await sleep(10)
  }
}

const subscription = (over: Partial<WebhookSubscriptionRecord> = {}): WebhookSubscriptionRecord => {
  const tenantId = over.tenantId ?? 'acme'
  const id = over.id ?? 'wh_00000000000000a1'
  return {
    tenantId,
    id,
    url: 'https://crm.example.org/in',
    events: ['call.missed'],
    enabled: true,
    secretEnc: encrypt(SECRET, key, secretContext(tenantId, id)),
    failures: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    ...over
  }
}

const missed = (id = 'evt_00000000000000000000000000000001'): Extract<PublishedWebhookEvent, { call: unknown }> => ({
  id,
  type: 'call.missed',
  occurred_at: '2026-10-16T10:00:00.000Z',
  tenant: 'acme',
  call: { id: 'c1', direction: 'inbound', from: '101', to: '102', user: 'jdupont', extension: '102', duration_sec: 0, outcome: 'missed', source: ['opensips'] }
})

/** What a subscriber got: each request's url, headers and body, and what the hub asked of the request. */
type Got = { url: string; headers: Record<string, string>; body: string; opts: PostOptions }

/** A promise the test settles when it wants (a subscriber that answers when told). */
const gate = () => {
  let open: () => void = () => undefined
  const opened = new Promise<void>(r => (open = r))
  return { opened, open }
}

const hubs: WebhookHub[] = []
afterEach(async () => {
  for (const h of hubs.splice(0)) await h.stop()
})
const hubOn = (store: Store, answer: (got: Got, n: number) => Promise<number> | number, over: Partial<WebhookHubOptions> = {}) => {
  const got: Got[] = []
  const hub = new WebhookHub({
    store,
    key,
    pollMs: 20,
    retryBaseMs: 30,
    pauseBaseMs: 5,
    stateLeaseMs: 300,
    logger: quiet,
    post: async (url, body, headers, opts) => {
      const g = { url, headers, body, opts }
      got.push(g)
      return { status: await answer(g, got.length) }
    },
    ...over
  })
  hubs.push(hub)
  return { hub, got }
}

describe('retries', () => {
  it('wait twice as long each time from 30 s, 8 times (about two hours in all), spread by up to 10 %', () => {
    const waits = Array.from({ length: 8 }, (_, i) => retryDelayMs(i + 1, 30_000, 0))
    expect(waits).toEqual([30_000, 60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_840_000])
    expect(waits.reduce((a, b) => a + b, 0) / 60_000).toBeCloseTo(127.5)
    expect(retryDelayMs(1, 30_000, 1)).toBe(33_000)
  })
  it('pause a subscription failing 5 times in a row 30 s, twice as long each failure after, an hour at most', () => {
    expect([5, 6, 7, 11, 12, 40].map(f => pauseMs(f))).toEqual([30_000, 60_000, 120_000, 1_920_000, 3_600_000, 3_600_000])
  })
})

describe('a subscription as written', () => {
  const domains = ['crm.example.org']
  it('takes the events TwakePhone emits, each once in the order of the model, and a one-line description', () => {
    expect(parseSubscription({ url: 'https://crm.example.org/in', events: ['call.missed', 'call.ringing', 'call.missed'], description: ' CRM ' }, domains, {})).toEqual({ url: 'https://crm.example.org/in', events: ['call.ringing', 'call.missed'], description: 'CRM' })
    expect(parseSubscription({ url: 'https://crm.example.org/in', events: ['trunk.degraded'], enabled: false }, domains, {})).toEqual({ url: 'https://crm.example.org/in', events: ['trunk.degraded'], enabled: false })
  })
  it('refuses no event, an unknown one, one kept for later, and a description of several lines', () => {
    const code = (body: unknown) => {
      try {
        parseSubscription(body, domains, {})
        return 'ok'
      } catch (err) {
        return (err as { code?: string }).code
      }
    }
    expect(code({ url: 'https://crm.example.org/in', events: [] })).toBe('WEBHOOK_EVENTS')
    expect(code({ url: 'https://crm.example.org/in', events: ['call.everything'] })).toBe('WEBHOOK_EVENTS')
    expect(code({ url: 'https://crm.example.org/in', events: ['quality.alert'] })).toBe('WEBHOOK_EVENTS')
    // Emitted since step 11b: taken.
    expect(parseSubscription({ url: 'https://crm.example.org/in', events: ['voicemail.transcribed', 'voicemail.created'] }, domains, {}).events).toEqual(['voicemail.created', 'voicemail.transcribed'])
    expect(code({ url: 'https://crm.example.org/in', events: ['webhook.test'] })).toBe('WEBHOOK_EVENTS')
    expect(code({ url: 'https://crm.example.org/in', events: ['call.missed'], description: 'a\nb' })).toBe('WEBHOOK_DESCRIPTION')
    expect(code({ url: 'https://crm.example.org/in', events: ['call.missed'], enabled: 'yes' })).toBe('WEBHOOK_INVALID')
    expect(code({ url: 'https://other.example.org/in', events: ['call.missed'] })).toBe('WEBHOOK_DOMAIN')
    expect(code(null)).toBe('WEBHOOK_INVALID')
  })
})

describe('the webhook hub', () => {
  /** `now`: the store's clock (the database's), one the test moves on its own (shared with the hubs: no drift). */
  const setup = async (over: Partial<WebhookSubscriptionRecord> = {}, now?: () => number) => {
    const store = new MemoryStore(now)
    await store.setWebhookDomains('acme', ['crm.example.org'])
    await store.addWebhookSubscription(subscription(over), 20)
    return store
  }

  it('delivers an event signed on the exact body, with its id as the idempotency key, to the subscriptions that take it', async () => {
    const store = await setup()
    await store.addWebhookSubscription(subscription({ id: 'wh_00000000000000a2', events: ['call.ringing'] }), 20)
    const { hub, got } = hubOn(store, () => 204)
    hub.start()
    expect(await hub.publish('acme', missed())).toBe(1)
    await until('the delivery', () => got.length === 1)
    const g = got[0]!
    expect(g.url).toBe('https://crm.example.org/in')
    expect(JSON.parse(g.body)).toEqual(missed())
    expect(verifyWebhookSignature(SECRET, g.headers['x-twakephone-signature'], g.body)).toBe(true)
    expect(g.headers).toMatchObject({ 'content-type': 'application/json', 'x-twakephone-event': 'call.missed', 'x-twakephone-event-id': missed().id, 'idempotency-key': missed().id })
    expect(g.headers['x-twakephone-delivery']).toMatch(/^dlv_[0-9a-f]{32}$/)
    const d = await until('delivered', async () => (await store.listWebhookDeliveries('acme', 'wh_00000000000000a1')).find(x => x.status === 'delivered'))
    expect([d.attempts, d.lastStatus]).toEqual([1, 204])
    // Nobody takes it: nothing written. The same event again: not queued again.
    expect(await hub.publish('acme', { ...missed('evt_00000000000000000000000000000002'), type: 'call.ended' })).toBe(0)
    expect(await hub.publish('acme', missed())).toBe(0)
    expect((await store.listWebhookDeliveries('acme', 'wh_00000000000000a1')).map(x => x.status)).toEqual(['delivered'])
    expect(got).toHaveLength(1)
    // The request bounded to 5 s by default: a subscriber slower than that fails (and is paused by its breaker).
    expect(got[0]!.opts.timeoutMs).toBe(5_000)
  })

  it('retries what is not answered 2xx, 8 times at most, then fails it', async () => {
    const store = await setup()
    const { hub, got } = hubOn(store, () => 503)
    hub.start()
    await hub.publish('acme', missed())
    const d = await until('failed', async () => (await store.listWebhookDeliveries('acme', 'wh_00000000000000a1')).find(x => x.status === 'failed'), 30_000)
    expect([d.attempts, d.lastStatus, d.lastError]).toEqual([9, 503, 'http'])
    expect(got).toHaveLength(9)
    // The same body and the same event id at each attempt: a subscriber ignores the repeats.
    expect(new Set(got.map(g => g.body)).size).toBe(1)
    expect(new Set(got.map(g => g.headers['idempotency-key'])).size).toBe(1)
  }, 40_000)

  it('delivers once the subscriber answers again, and says the failures meanwhile', async () => {
    const store = await setup()
    const { hub } = hubOn(store, (_g, n) => (n < 3 ? 500 : 200))
    hub.start()
    await hub.publish('acme', missed())
    const d = await until('delivered', async () => (await store.listWebhookDeliveries('acme', 'wh_00000000000000a1')).find(x => x.status === 'delivered'))
    expect([d.attempts, d.lastStatus, d.lastError]).toEqual([3, 200, undefined])
  })

  it('refuses for good, without a request, a domain no longer allowed and an address the network keeps out', async () => {
    const store = await setup()
    const { hub, got } = hubOn(store, () => 204)
    await store.setWebhookDomains('acme', ['other.example.org'])
    hub.start()
    await hub.publish('acme', missed())
    let d = await until('failed', async () => (await store.listWebhookDeliveries('acme', 'wh_00000000000000a1')).find(x => x.status === 'failed'))
    expect([d.attempts, d.lastError]).toEqual([1, 'domain-not-allowed'])
    expect(got).toHaveLength(0)
    await hub.stop()

    const refusing = hubOn(store, () => {
      throw new DeliveryError('destination-refused', 'private')
    })
    await store.setWebhookDomains('acme', ['crm.example.org'])
    refusing.hub.start()
    await refusing.hub.publish('acme', missed('evt_00000000000000000000000000000003'))
    d = await until('failed', async () => (await store.listWebhookDeliveries('acme', 'wh_00000000000000a1')).find(x => x.status === 'failed' && x.eventId.endsWith('3')))
    expect([d.attempts, d.lastError]).toEqual([1, 'destination-refused'])
  })

  it('retries a timeout or a refused connection, which pass, the log saying `unreachable` and the server why', async () => {
    const store = await setup()
    const reasons: string[] = []
    const logger = { ...quiet, warn: (o: { reason?: string }) => void (o.reason && reasons.push(o.reason)) }
    const errors: (string | undefined)[] = []
    const { hub } = hubOn(
      store,
      async (_g, n) => {
        errors.push((await store.listWebhookDeliveries('acme', 'wh_00000000000000a1'))[0]?.lastError)
        if (n === 1) throw new DeliveryError('timeout', 'slow')
        if (n === 2) throw new DeliveryError('connection', 'down')
        if (n === 3) throw new DeliveryError('dns', 'no such host')
        if (n === 4) throw new DeliveryError('tls', 'bad certificate')
        return 202
      },
      { logger }
    )
    hub.start()
    await hub.publish('acme', missed())
    const d = await until('delivered', async () => (await store.listWebhookDeliveries('acme', 'wh_00000000000000a1')).find(x => x.status === 'delivered'))
    expect([d.attempts, d.lastStatus]).toEqual([5, 202])
    // What an administrator reads: one category, no oracle of what listens where; the details in the server's log.
    expect(errors).toEqual([undefined, 'unreachable', 'unreachable', 'unreachable', 'unreachable'])
    expect(reasons).toEqual(['timeout', 'connection', 'dns', 'tls'])
  })

  it('opens the networks the operator opened to an organisation to its deliveries only', async () => {
    const store = await setup()
    await store.setWebhookDomains('other', ['crm.example.net'])
    await store.addWebhookSubscription(subscription({ tenantId: 'other', id: 'wh_00000000000000b1', url: 'https://crm.example.net/in' }), 20)
    const acme = new BlockList()
    acme.addSubnet('10.20.0.0', 16, 'ipv4')
    const { hub, got } = hubOn(store, () => 204, { open: new Map([['acme', acme]]) })
    hub.start()
    await hub.publish('acme', missed())
    await hub.publish('other', { ...missed(), tenant: 'other' })
    await until('both delivered', () => got.length === 2)
    const opened = (host: string) => got.find(g => g.url.includes(host))!.opts.open
    expect(opened('example.org')?.check('10.20.0.5', 'ipv4')).toBe(true)
    expect(opened('example.net')).toBeUndefined()
  })

  it('takes a delivery back when the Gateway that held it stopped before its outcome (the end of its lease)', async () => {
    const store = await setup()
    const LEASE = 400
    // This one takes it and answers nothing (stopped mid-request): it stops looking at the queue meanwhile.
    let release: (status: number) => void = () => undefined
    const first = hubOn(store, () => new Promise<number>(r => (release = r)), { leaseMs: LEASE })
    first.hub.start()
    await first.hub.publish('acme', missed())
    await until('taken', () => first.got.length === 1)
    const takenAt = Date.parse((await store.listWebhookDeliveries('acme', 'wh_00000000000000a1'))[0]!.lastAttemptAt!)
    const stopping = first.hub.stop()
    // Another Gateway: nothing to take while the lease holds (however slow this machine), then the delivery.
    const second = hubOn(store, () => 204, { leaseMs: LEASE })
    second.hub.start()
    await until('taken again', () => second.got.length === 1)
    const retakenAt = Date.parse((await store.listWebhookDeliveries('acme', 'wh_00000000000000a1'))[0]!.lastAttemptAt!)
    expect(retakenAt - takenAt).toBeGreaterThanOrEqual(LEASE)
    const d = await until('delivered', async () => (await store.listWebhookDeliveries('acme', 'wh_00000000000000a1')).find(x => x.status === 'delivered'))
    expect([d.attempts, d.lastStatus]).toEqual([2, 204])
    // The first one's answer, come too late, changes nothing: its claim is no longer the delivery's.
    release(500)
    await stopping
    const after = (await store.listWebhookDeliveries('acme', 'wh_00000000000000a1'))[0]
    expect([after?.status, after?.attempts, after?.lastStatus]).toEqual(['delivered', 2, 204])
  })

  it('sends a test to one subscription whatever events it takes, and hears a subscription made since', async () => {
    const store = await setup({ events: ['trunk.degraded'] })
    const { hub, got } = hubOn(store, () => 204)
    hub.start()
    const delivery = (await hub.test('acme', 'wh_00000000000000a1')) as WebhookDeliveryRecord
    expect(delivery.eventType).toBe('webhook.test')
    await until('the test', () => got.length === 1)
    expect(JSON.parse(got[0]!.body)).toMatchObject({ type: 'webhook.test', tenant: 'acme', subscription: 'wh_00000000000000a1' })
    expect(await hub.test('other', 'wh_00000000000000a1')).toBeNull()
    // What the tenant's subscriptions take was read: a new one is heard once the hub is told (or after a few seconds).
    expect(await hub.publish('acme', missed())).toBe(0)
    await store.addWebhookSubscription(subscription({ id: 'wh_00000000000000a3' }), 20)
    expect(await hub.publish('acme', missed())).toBe(0)
    hub.forget('acme')
    expect(await hub.publish('acme', missed())).toBe(1)
  })

  it('sends nothing a subscription disabled was owed', async () => {
    const store = await setup()
    const { hub, got } = hubOn(store, () => 204)
    await hub.publish('acme', missed())
    await store.updateWebhookSubscription(subscription({ enabled: false }))
    hub.start()
    await sleep(100)
    expect(got).toHaveLength(0)
  })

  it('fails a redirect for good, and retries an error it cannot classify instead of leaving it to its lease', async () => {
    const store = await setup()
    const { hub } = hubOn(store, (_g, n) => {
      if (n === 1) throw new DeliveryError('redirect', 'moved')
      if (n === 2) throw new Error('something nobody foresaw')
      return 204
    })
    hub.start()
    await hub.publish('acme', missed())
    let d = await until('failed', async () => (await store.listWebhookDeliveries('acme', 'wh_00000000000000a1')).find(x => x.status === 'failed'))
    expect([d.attempts, d.lastError]).toEqual([1, 'redirect'])
    await hub.publish('acme', missed('evt_00000000000000000000000000000004'))
    d = await until('delivered', async () => (await store.listWebhookDeliveries('acme', 'wh_00000000000000a1')).find(x => x.status === 'delivered'))
    expect([d.attempts, d.lastStatus]).toEqual([2, 204])
  })

  it('signs with the secret it replaced as well while that one is still accepted', async () => {
    const store = await setup()
    const NEW = 'whsec_the-new-one'
    const { hub, got } = hubOn(store, () => 204)
    await store.renewWebhookSecret('acme', 'wh_00000000000000a1', encrypt(NEW, key, secretContext('acme', 'wh_00000000000000a1')), new Date(Date.now() + 60_000).toISOString(), new Date().toISOString())
    hub.start()
    await hub.publish('acme', missed())
    await until('the delivery', () => got.length === 1)
    const header = got[0]!.headers['x-twakephone-signature']!
    expect(header.match(/v1=/g)).toHaveLength(2)
    expect(verifyWebhookSignature(NEW, header, got[0]!.body)).toBe(true)
    expect(verifyWebhookSignature(SECRET, header, got[0]!.body)).toBe(true)
    expect(verifyWebhookSignature('whsec_another', header, got[0]!.body)).toBe(false)
    // A secret copied from another subscription does not decrypt there (bound to its own): refused, never sent.
    await store.addWebhookSubscription(subscription({ id: 'wh_00000000000000a9', secretEnc: subscription().secretEnc }), 20)
    await hub.publish('acme', missed('evt_00000000000000000000000000000005'))
    const d = await until('refused', async () => (await store.listWebhookDeliveries('acme', 'wh_00000000000000a9')).find(x => x.status === 'failed'))
    expect(d.lastError).toBe('secret-unreadable')
  })

  it('never lets a subscriber that never answers delay another tenant: its share of what is sent at once, then paused', async () => {
    const store = await setup()
    // Acme's five subscriptions point to a host that drops the packets: each attempt waits for its timeout.
    for (let i = 2; i <= 5; i++) await store.addWebhookSubscription(subscription({ id: `wh_00000000000000a${i}` }), 20)
    await store.setWebhookDomains('other', ['crm.example.net'])
    await store.addWebhookSubscription(subscription({ tenantId: 'other', id: 'wh_00000000000000b1', url: 'https://crm.example.net/in' }), 20)
    let inFlight = 0
    let most = 0
    // Acme's attempts time out when the test says (after the other tenant was delivered).
    const timeouts = gate()
    const { hub, got } = hubOn(
      store,
      async g => {
        if (g.url.includes('example.net')) return 204
        most = Math.max(most, ++inFlight)
        await timeouts.opened
        inFlight--
        throw new DeliveryError('timeout', 'no answer')
      },
      { concurrency: 6, perSubscription: 2, perTenant: 4 }
    )
    hub.start()
    for (let i = 10; i < 40; i++) await hub.publish('acme', missed(`evt_${String(i).padStart(32, '0')}`))
    await until('acme holding what it may', () => inFlight >= 4)
    await hub.publish('other', { ...missed('evt_000000000000000000000000000000ff'), tenant: 'other' })
    // Delivered while every place acme may hold is still held: it waited for none of them.
    await until('the other tenant delivered', () => got.some(g => g.url.includes('example.net')))
    expect(inFlight).toBe(4)
    timeouts.open()
    // Five failures in a row: the subscription is paused, its deliveries wait.
    const paused = await until('paused', async () => (await store.listWebhookSubscriptions('acme')).find(w => w.pausedUntil && w.failures >= 5), 10_000)
    expect(Date.parse(paused.pausedUntil!)).toBeGreaterThan(Date.now() - 1000)
    // Acme never had more than its share in flight (4 of the 6), whatever it had queued (150 deliveries).
    expect(most).toBe(4)
  }, 20_000)

  it('disables a subscription that failed for long enough, and alerts the administrators once', async () => {
    const store = await setup()
    const { hub } = hubOn(store, () => 500, { disableAfterMs: 0 })
    hub.start()
    for (let i = 50; i < 56; i++) await hub.publish('acme', missed(`evt_${String(i).padStart(32, '0')}`))
    const w = await until('disabled', async () => (await store.listWebhookSubscriptions('acme')).find(x => !x.enabled), 10_000)
    expect(w.disabledReason).toBe('failing')
    await until('its pending ones failed', async () => (await store.listWebhookDeliveries('acme', 'wh_00000000000000a1', { status: 'pending' })).length === 0)
    const alerts = await store.listAlerts('acme')
    expect(alerts.map(a => [a.alert.kind, a.alert.param, a.count])).toEqual([['webhook', 'disabled', 1]])
    // Nothing queued for it any more.
    hub.forget('acme')
    expect(await hub.publish('acme', missed('evt_000000000000000000000000000000ee'))).toBe(0)
  }, 20_000)

  it('dates the queue on the store clock, whatever its own', async () => {
    // A database an hour ahead of this Gateway: what it queues is due on the database's clock.
    const store = new MemoryStore(() => Date.now() + 3_600_000)
    await store.setWebhookDomains('acme', ['crm.example.org'])
    await store.addWebhookSubscription(subscription(), 20)
    const { hub, got } = hubOn(store, () => 204)
    hub.start()
    await until('the lease taken', () => hub.leading)
    await hub.publish('acme', missed())
    await until('the delivery', () => got.length === 1)
    const [d] = await store.listWebhookDeliveries('acme', 'wh_00000000000000a1')
    expect(Math.abs(Date.parse(d!.createdAt) - (Date.now() + 3_600_000))).toBeLessThan(5_000)
    expect(Math.abs(hub.clock() - (Date.now() + 3_600_000))).toBeLessThan(1_000)
  })

  it('tells a presence once though two Gateways hear it, and never the state before after the state since (review 10a, n°2)', async () => {
    const store = await setup({ events: ['presence.changed'] })
    const first = hubOn(store, () => 204)
    const second = hubOn(store, () => 204)
    first.hub.start()
    await until('the first one tells the changes', () => first.hub.leading)
    second.hub.start()
    await second.hub.renewLease()
    expect(second.hub.leading).toBe(false)
    const change = (hub: WebhookHub, status: 'busy' | 'available') => hub.publishChange('acme', 'presence:jdupont', status, ['presence.changed'], (_p, at) => presenceEvent('acme', 'jdupont', '102', status, at))
    // The first Gateway hears busy then available; the second, later, the same two.
    expect(await change(first.hub, 'busy')).toBe(1)
    expect(await change(first.hub, 'available')).toBe(1)
    expect(await change(second.hub, 'busy')).toBeNull()
    expect(await change(second.hub, 'available')).toBeNull()
    await until('both delivered', () => first.got.length + second.got.length === 2)
    await sleep(100)
    const told = [...first.got, ...second.got].map(g => JSON.parse(g.body) as { presence: { status: string }; occurred_at: string }).sort((a, b) => a.occurred_at.localeCompare(b.occurred_at))
    expect(told.map(e => e.presence.status)).toEqual(['busy', 'available'])
    // The first one stops and gives its lease back: the second tells the changes from its next renewal (once what the
    // first could still write is done: a third of the lease), never one older than the last told.
    await first.hub.stop()
    await until(
      'the second one tells',
      async () => {
        await second.hub.renewLease()
        return second.hub.leading
      },
      3_000
    )
    expect(await change(second.hub, 'available')).toBe(0)
    expect(await change(second.hub, 'busy')).toBe(1)
  })

  it('never lets two tenants whose subscribers answer 204 slowly delay a third, at the default settings (review 10a, second, n°2)', async () => {
    const store = new MemoryStore()
    // Two tenants of 20 subscriptions each, whose subscribers answer 204 in 9 s (here: when the test says).
    const slow = ['slow1', 'slow2']
    for (const tenantId of [...slow, 'third']) await store.setWebhookDomains(tenantId, ['crm.example.org'])
    for (const tenantId of slow) for (let i = 0; i < 20; i++) await store.addWebhookSubscription(subscription({ tenantId, id: `wh_${tenantId === 'slow1' ? 'a' : 'b'}${String(i).padStart(15, '0')}` }), 20)
    await store.addWebhookSubscription(subscription({ tenantId: 'third', id: 'wh_c000000000000000' }), 20)
    const answers = gate()
    const held = new Map<string, number>()
    const delivered: string[] = []
    const hub = new WebhookHub({
      store,
      key,
      logger: quiet,
      post: async (_url, body) => {
        const tenant = (JSON.parse(body) as { tenant: string }).tenant
        if (tenant === 'third') {
          delivered.push(tenant)
          return { status: 204 }
        }
        held.set(tenant, (held.get(tenant) ?? 0) + 1)
        await answers.opened
        return { status: 204 }
      }
    })
    hubs.push(hub)
    hub.start()
    // Each of the slow tenants has an event for each of its subscriptions, then more (a busy call centre).
    for (const tenantId of slow) for (let i = 0; i < 3; i++) await hub.publish(tenantId, { ...missed(`evt_${tenantId === 'slow1' ? 'a' : 'b'}${String(i).padStart(31, '0')}`), tenant: tenantId })
    await until('the slow tenants holding what they may', () => (held.get('slow1') ?? 0) + (held.get('slow2') ?? 0) >= 2 * hub.perTenant)
    // A quarter of the Gateway each (4 of 16), whatever they have queued: the rest is free for the others.
    expect(hub.perTenant).toBe(4)
    expect([held.get('slow1'), held.get('slow2')]).toEqual([4, 4])
    await hub.publish('third', { ...missed('evt_c0000000000000000000000000000001'), tenant: 'third' })
    await until('the third tenant delivered while the slow ones still hold their places', () => delivered.length === 1)
    expect([held.get('slow1'), held.get('slow2')]).toEqual([4, 4])
    answers.open()
  })

  it('serves the event of a tenant within a second whatever the tenants whose slow subscribers keep their places busy (review 10a, third, n°1)', async () => {
    const store = new MemoryStore()
    // The review's case, at the default settings: six tenants of two subscriptions each, whose subscribers answer 204
    // in 2 to 4.9 s (never failing), 15 events each; then a seventh with one. Before, it waited 27 s.
    const slow = ['slow1', 'slow2', 'slow3', 'slow4', 'slow5', 'slow6']
    for (const tenantId of [...slow, 'seventh']) await store.setWebhookDomains(tenantId, ['crm.example.org'])
    for (const [i, tenantId] of slow.entries()) for (let k = 0; k < 2; k++) await store.addWebhookSubscription(subscription({ tenantId, id: `wh_${i}${k}${'0'.repeat(14)}` }), 20)
    await store.addWebhookSubscription(subscription({ tenantId: 'seventh', id: 'wh_7000000000000000' }), 20)
    let delivered = 0
    let inFlight = 0
    let most = 0
    let n = 0
    const hub = new WebhookHub({
      store,
      key,
      logger: quiet,
      post: async (_url, body) => {
        const tenant = (JSON.parse(body) as { tenant: string }).tenant
        if (tenant === 'seventh') {
          delivered = Date.now()
          return { status: 204 }
        }
        most = Math.max(most, ++inFlight)
        await sleep(2_000 + ((n++ * 397) % 2_900))
        inFlight--
        return { status: 204 }
      }
    })
    hubs.push(hub)
    hub.start()
    for (const [i, tenantId] of slow.entries()) for (let k = 0; k < 15; k++) await hub.publish(tenantId, { ...missed(`evt_${i}${String(k).padStart(31, '0')}`), tenant: tenantId })
    // Once some of theirs ended, the slow tenants keep busy all the places but the reserve (2 of 16).
    await sleep(5_500)
    expect(hub.reserve).toBe(2)
    expect(inFlight).toBe(16 - hub.reserve)
    expect(most).toBeLessThanOrEqual(16)
    const published = Date.now()
    await hub.publish('seventh', { ...missed('evt_7000000000000000000000000000000'), tenant: 'seventh' })
    await until('the seventh tenant delivered', () => delivered > 0, 6_000)
    expect(delivered - published).toBeLessThan(1_000)
  }, 30_000)

  it('lifts the pause of a subscription it sends a test to, and resumes one without closing what it waits to send', async () => {
    const store = await setup()
    const { hub, got } = hubOn(store, () => 204)
    hub.start()
    const later = new Date(Date.now() + 3_600_000).toISOString()
    await store.pauseWebhookSubscription('acme', 'wh_00000000000000a1', later)
    await hub.publish('acme', missed())
    // A test lifts the pause: it and what waited go now, not in an hour.
    await hub.test('acme', 'wh_00000000000000a1')
    await until('both delivered', () => got.length === 2)
    expect((await store.getWebhookSubscription('acme', 'wh_00000000000000a1'))?.pausedUntil).toBeUndefined()
    // Paused again and failing: resumed, its failures forgotten, what waits sent.
    await store.pauseWebhookSubscription('acme', 'wh_00000000000000a1', later)
    await hub.publish('acme', missed('evt_00000000000000000000000000000006'))
    expect(await hub.resume('acme', 'wh_00000000000000a1')).toBe(true)
    expect(await hub.resume('other', 'wh_00000000000000a1')).toBe(false)
    await until('sent once resumed', () => got.length === 3)
  })

  it('alerts the administrators when a subscription has too many waiting, once, and counts what it did not queue', async () => {
    const store = await setup()
    const answers = gate()
    const { hub } = hubOn(store, async () => (await answers.opened, 204), { maxPending: 2 })
    hub.start()
    for (let i = 60; i < 66; i++) await hub.publish('acme', missed(`evt_${String(i).padStart(32, '0')}`))
    const alerts = await until('alerted', async () => {
      const list = await store.listAlerts('acme')
      return list.length ? list : undefined
    })
    expect(alerts.map(a => [a.alert.kind, a.alert.param, a.count])).toEqual([['webhook', 'backlog', 1]])
    const w = await store.getWebhookSubscription('acme', 'wh_00000000000000a1')
    expect(w?.backlog).toBe(4)
    answers.open()
  })

  it('fails what was abandoned by a Gateway that stopped on its last attempt, apart from the claims', async () => {
    const store = await setup()
    const { hub } = hubOn(store, () => 204, { maxAttempts: 1 })
    await store.enqueueWebhookEvent('acme', 'evt_x', 'call.missed', '{}', undefined)
    const [d] = await store.claimWebhookDeliveries(1, { perSubscription: 2, perTenant: 4, maxAttempts: 1, leaseMs: 0 })
    expect(d?.attempts).toBe(1)
    expect(await hub.sweep()).toBe(1)
    const [after] = await store.listWebhookDeliveries('acme', 'wh_00000000000000a1')
    expect([after?.status, after?.lastError]).toEqual(['failed', 'abandoned'])
  })

  it('drops what it cannot queue soon enough rather than piling it up, and says so', async () => {
    const store = await setup()
    const warned: string[] = []
    const enqueue = store.enqueueWebhookEvent.bind(store)
    const slowDb = gate()
    store.enqueueWebhookEvent = async (...args) => (await slowDb.opened, enqueue(...args))
    const { hub } = hubOn(store, () => 204, { publishConcurrency: 1, publishQueue: 2, logger: { ...quiet, warn: (_o, msg) => void warned.push(msg ?? '') } })
    const all = [10, 11, 12, 13].map(i => hub.publish('acme', missed(`evt_${String(i).padStart(32, '0')}`)))
    // The fourth: one being queued, two waiting; dropped at once.
    expect(await all[3]).toBe(0)
    expect(warned).toEqual(['webhook events dropped: too many waiting to be queued'])
    slowDb.open()
    expect(await Promise.all(all.slice(0, 3))).toEqual([1, 1, 1])
  })

  it('gives back a lease it gained while it stopped, at once (review 10a, third, n°11; fourth, n°7)', async () => {
    const store = await setup()
    const take = store.takeWebhookLease.bind(store)
    const slowTake = gate()
    let asked = 0
    store.takeWebhookLease = async (...args) => {
      if (args[2] > 0) {
        asked++
        await slowTake.opened
      }
      return take(...args)
    }
    const { hub } = hubOn(store, () => 204, { stateLeaseMs: 60_000 })
    hub.start()
    // Its first renewal asks the lease of a slow database, and gets it (nobody held it) once the hub is stopping.
    await until('the lease asked', () => asked === 1)
    const stopping = hub.stop()
    slowTake.open()
    await stopping
    expect(hub.leading).toBe(false)
    // Given back: another Gateway takes it at once.
    expect(await take(WEBHOOK_STATE_ROLE, 'gw_next', 60_000)).toBeTruthy()
  })

  it('takes no lease back after it stopped, however late the renewal under way ends (review 10a, second, n°6)', async () => {
    // A clock a millisecond further at each reading, the store's too: the hub's reckoning of it comes out exact, its
    // window open at once (never a fraction of a millisecond late, which would put off what it tells).
    let t = Date.parse('2026-01-05T09:00:00.000Z')
    const now = () => t++
    const store = await setup({}, now)
    const clock = store.clock.bind(store)
    const slowClock = gate()
    let reads = 0
    store.clock = async () => {
      if (++reads > 1) await slowClock.opened
      return clock()
    }
    let leads = 0
    const { hub } = hubOn(store, () => 204, { stateLeaseMs: 60_000, now })
    hub.onLead(() => void leads++)
    await hub.renewLease()
    expect([hub.leading, leads]).toEqual([true, 1])
    // A renewal waits on a slow database; the hub stops meanwhile.
    hub.start()
    const renewal = hub.renewLease()
    const stopping = hub.stop()
    slowClock.open()
    await Promise.all([renewal, stopping])
    expect(hub.leading).toBe(false)
    expect(leads).toBe(1)
    // The lease was given back after the renewal ended: another Gateway takes it at once.
    expect(await store.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_next', 60_000)).toBeTruthy()
    // One renewal at a time: asked twice, run once.
    const once = new WebhookHub({ store, key, logger: quiet })
    let taken = 0
    const take = store.takeWebhookLease.bind(store)
    store.takeWebhookLease = (...args) => (taken++, take(...args))
    once.start()
    await Promise.all([once.renewLease(), once.renewLease()])
    expect(taken).toBe(1)
    await once.stop()
  })

  it('gives the lease to a Gateway that hears more tenants, and tells again what it knows of a tenant it hears again, that one only (review 10a, third, n°6)', async () => {
    // One clock for the store and the hubs, moved by the test: nothing here depends on how fast the machine is.
    let now = Date.parse('2026-10-16T10:00:00.000Z')
    const store = await setup({ events: ['presence.changed'] }, () => now)
    const streams = { first: new Map([['acme', true], ['beta', false]]), second: new Map([['acme', true], ['beta', true]]) }
    const first = hubOn(store, () => 204, { streams: () => streams.first, streamSettleMs: 0, stateLeaseMs: 600, now: () => now })
    const second = hubOn(store, () => 204, { streams: () => streams.second, streamSettleMs: 0, stateLeaseMs: 600, now: () => now })
    const told: (readonly string[] | undefined)[] = []
    first.hub.onLead(tenants => void told.push(tenants))
    // Alone, the one that hears fewer takes the lease (better than nobody), and tells what it knows...
    await first.hub.renewLease()
    expect(first.hub.leading).toBe(true)
    await until('told', () => told.length === 1)
    // ...and gives it to one that hears more at its next renewal; never the other way round.
    await second.hub.renewLease()
    await first.hub.renewLease()
    expect(first.hub.leading).toBe(false)
    // That one gives it back: the first takes it again, and writes once what the other could write is past (a third
    // of the lease later), then tells again what it knows.
    await second.hub.stop()
    await first.hub.renewLease()
    expect([first.hub.leading, told.length]).toEqual([false, 1])
    now += 200
    await first.hub.renewLease()
    expect(first.hub.leading).toBe(true)
    await until('all told', () => told.length === 2)
    expect(told).toEqual([undefined, undefined])
    // beta heard again: what is known of beta, and of beta only, is told again.
    streams.first.set('beta', true)
    await first.hub.renewLease()
    await until('beta told again', () => told.length === 3)
    expect(told[2]).toEqual(['beta'])
  })

  it('counts a stream as down, or up again, only once it stayed so: one that flaps tells nothing again (review 10a, third, n°6)', async () => {
    let now = Date.parse('2026-10-16T10:00:00.000Z')
    const store = await setup({ events: ['presence.changed'] }, () => now)
    const streams = new Map([['acme', true]])
    const { hub } = hubOn(store, () => 204, { streams: () => streams, streamSettleMs: 10_000, stateLeaseMs: 60_000, now: () => now })
    const told: (readonly string[] | undefined)[] = []
    hub.onLead(tenants => void told.push(tenants))
    await hub.renewLease()
    await until('told once', () => told.length === 1)
    // Heard once its stream stayed up 10 s from the start (not before): what it knows of acme told again.
    now += 9_000
    await hub.renewLease()
    expect(told).toHaveLength(1)
    now += 1_000
    await hub.renewLease()
    await until('told as heard', () => told.length === 2)
    expect(told[1]).toEqual(['acme'])
    // Down 4 s, then up: nothing.
    streams.set('acme', false)
    await hub.renewLease()
    now += 4_000
    streams.set('acme', true)
    await hub.renewLease()
    now += 20_000
    await hub.renewLease()
    expect(told).toHaveLength(2)
    // Down 12 s: not heard; then up 12 s: heard again, told again.
    streams.set('acme', false)
    await hub.renewLease()
    now += 12_000
    await hub.renewLease()
    streams.set('acme', true)
    await hub.renewLease()
    now += 5_000
    await hub.renewLease()
    expect(told).toHaveLength(2)
    now += 7_000
    await hub.renewLease()
    await until('told again', () => told.length === 3)
    expect(told[2]).toEqual(['acme'])
  })

  it('claims to hear no tenant when it starts until its stream stayed up: it takes no lease from one that hears one (review 10a, fourth, n°2)', async () => {
    let now = Date.parse('2026-10-16T10:00:00.000Z')
    const store = await setup({ events: ['presence.changed'] }, () => now)
    const options = { streamSettleMs: 10_000, stateLeaseMs: 60_000, now: () => now }
    const holder = hubOn(store, () => 204, { ...options, streams: () => new Map([['acme', true], ['beta', false]]) })
    const starting = hubOn(store, () => 204, { ...options, streams: () => new Map([['acme', true], ['beta', true]]) })
    await holder.hub.renewLease()
    now += 10_000
    // It hears acme now (one tenant).
    await holder.hub.renewLease()
    // The other starts, both its streams up: none heard yet, it takes nothing.
    await starting.hub.renewLease()
    now += 5_000
    await starting.hub.renewLease()
    await holder.hub.renewLease()
    expect([holder.hub.leading, starting.hub.leading]).toEqual([true, false])
    // Both stayed up 10 s: it hears two, more than the holder, and takes the lease.
    now += 5_000
    await starting.hub.renewLease()
    await holder.hub.renewLease()
    expect(holder.hub.leading).toBe(false)
    now += 20_000
    await starting.hub.renewLease()
    expect(starting.hub.leading).toBe(true)
  })

  it('tells again what it knows once it may write, whatever its reckoning of the clock did meanwhile (review 10a, fourth, n°1)', async () => {
    let now = Date.parse('2026-10-16T10:00:00.000Z')
    const store = await setup({ events: ['presence.changed'] }, () => now)
    const first = hubOn(store, () => 204, { stateLeaseMs: 60_000, now: () => now })
    const second = hubOn(store, () => 204, { stateLeaseMs: 60_000, now: () => now })
    const told: number[] = []
    second.hub.onLead(() => void told.push(now))
    await first.hub.renewLease()
    // The first one gives the lease back (a rolling deployment): the second takes it, and writes a third of the lease
    // later (what the first could still write by then is past).
    await first.hub.stop()
    await second.hub.renewLease()
    expect([second.hub.leading, told.length]).toEqual([false, 0])
    // Then, a renewal reads the database's clock 2 ms behind: it reckons it may not write yet, and tells nothing...
    now += 20_000
    const clock = store.clock.bind(store)
    store.clock = async () => new Date(Date.parse(await clock()) - 2).toISOString()
    await second.hub.renewLease()
    expect([second.hub.leading, told.length]).toEqual([false, 0])
    // ...until its reckoning reaches its window, without waiting for another renewal.
    store.clock = clock
    now += 3
    await until('told again', () => told.length === 1)
    expect(told).toEqual([now])
  })

  it('tells again in full a round cut short, once it may write again (review 10a, fourth, n°1)', async () => {
    let now = Date.parse('2026-10-16T10:00:00.000Z')
    const store = await setup({ events: ['presence.changed'] }, () => now)
    const { hub } = hubOn(store, () => 204, { stateLeaseMs: 60_000, now: () => now })
    // Another Gateway held the lease and gives it back: this one takes it, and writes a third of the lease later.
    expect(await store.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_other', 60_000)).toBeTruthy()
    await store.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_other', 0)
    const clock = store.clock.bind(store)
    const rounds: boolean[] = []
    let shift = true
    hub.onLead(async () => {
      // During the first round, a renewal reads the database's clock 5 ms behind, just as the window opens: this
      // Gateway reckons it may not write for now, and its round stops there (as the app's does).
      if (shift) {
        shift = false
        store.clock = async () => new Date(Date.parse(await clock()) - 5).toISOString()
        // (once the renewal that started this round ended: one renewal at a time)
        await new Promise(r => setImmediate(r))
        await hub.renewLease()
        store.clock = clock
      }
      rounds.push(hub.leading)
    })
    await hub.renewLease()
    now += 20_000
    await hub.renewLease()
    await until('a first round', () => rounds.length === 1)
    expect(rounds).toEqual([false])
    // Told again in full once its reckoning reaches the window.
    now += 10
    await until('told again', () => rounds.length === 2)
    expect(rounds).toEqual([false, true])
  })

  it('does not say it tells the changes while the store may still refuse them, its reading of the clock being off', async () => {
    let now = Date.parse('2026-10-16T10:00:00.000Z')
    const opens = now + 20_000
    const store = await setup({ events: ['presence.changed'] }, () => now)
    const { hub } = hubOn(store, () => 204, { stateLeaseMs: 60_000, now: () => now })
    await store.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_other', 60_000)
    await store.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_other', 0)
    // The request takes 10 ms to reach the database and its answer none: the clock read is 5 ms ahead.
    const clock = store.clock.bind(store)
    store.clock = () => {
      now += 10
      return clock()
    }
    await hub.renewLease()
    const change = () => hub.publishChange('acme', 'presence:jdupont', 'busy', ['presence.changed'], (_p, at) => presenceEvent('acme', 'jdupont', '102', 'busy', at))
    now = opens - 3
    expect([hub.leading, await change()]).toEqual([false, null])
    now = opens
    expect([hub.leading, await change()]).toEqual([true, 1])
  })

  it('does not count as told a change the store refused because the lease was renewed late', async () => {
    let now = Date.parse('2026-10-16T10:00:00.000Z')
    const store = await setup({ events: ['presence.changed'] }, () => now)
    const { hub } = hubOn(store, () => 204, { stateLeaseMs: 60_000, now: () => now })
    await hub.renewLease()
    const change = (status: 'busy' | 'available') => hub.publishChange('acme', 'presence:jdupont', status, ['presence.changed'], (_p, at) => presenceEvent('acme', 'jdupont', '102', status, at))
    expect(await change('busy')).toBe(1)
    // Past what its holder may write, the lease not lapsed yet: the store refuses, and the change is asked again.
    now += 45_000
    expect(await change('available')).toBeNull()
    await hub.renewLease()
    expect(await change('available')).toBe(1)
    // The same again is no change: asked of the store, nothing to tell.
    expect(await change('available')).toBe(0)
  })

  it('tells the changes of a lease that changed hands between two of them, with a second Gateway whose clock lags (review 10a, second, n°14)', async () => {
    const store = await setup({ events: ['presence.changed'] })
    const first = hubOn(store, () => 204)
    // Its clock a minute behind the store's: the changes it tells are dated by the store, after the first one's.
    const second = hubOn(store, () => 204, { now: () => Date.now() - 60_000 })
    const change = (hub: WebhookHub, status: 'busy' | 'available' | 'away') => hub.publishChange('acme', 'presence:jdupont', status, ['presence.changed'], (_p, at) => presenceEvent('acme', 'jdupont', '102', status, at))
    await first.hub.renewLease()
    await second.hub.renewLease()
    expect(await change(first.hub, 'busy')).toBe(1)
    expect(await change(second.hub, 'available')).toBeNull()
    await first.hub.stop()
    await until('the second one tells', async () => {
      await second.hub.renewLease()
      return second.hub.leading
    })
    expect(await change(second.hub, 'available')).toBe(1)
    expect(await change(first.hub, 'away')).toBeNull()
    expect(await change(second.hub, 'away')).toBe(1)
    const log = (await store.listWebhookDeliveries('acme', 'wh_00000000000000a1')).reverse().map(d => JSON.parse(d.body) as { presence: { status: string }; occurred_at: string })
    expect(log.map(e => e.presence.status)).toEqual(['busy', 'available', 'away'])
    // Dated in the order they were told, whatever the second one's clock.
    expect(log.map(e => e.occurred_at)).toEqual(log.map(e => e.occurred_at).sort())
  })
})

if (process.env.TEST_DATABASE_URL) {
  describe('the webhook hub on PostgreSQL, two Gateways', () => {
    // A database of its own: these workers claim what is due in any tenant, and the store contract (run at the same
    // time against TEST_DATABASE_URL) empties its tables between its tests.
    const base = new URL(process.env.TEST_DATABASE_URL!)
    const name = `${decodeURIComponent(base.pathname.slice(1)) || 'postgres'}_webhooks_spec`
    const own = new URL(base.toString())
    own.pathname = `/${name}`
    let server: pg.Pool
    const stores: PgStore[] = []
    const store = () => {
      const s = new PgStore(own.toString())
      stores.push(s)
      return s
    }
    beforeAll(async () => {
      server = new pg.Pool({ connectionString: base.toString(), max: 1 })
      await server.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
      await server.query(`CREATE DATABASE "${name}"`)
      await store().migrate()
    })
    afterAll(async () => {
      for (const h of hubs.splice(0)) await h.stop()
      for (const s of stores.splice(0)) await s.close()
      // Not WITH (FORCE): the backends of the pools just closed may not have exited yet, and killing them sends a
      // FATAL to sockets this process still reads. Retried until they are gone; the next run drops it anyway.
      for (let i = 0; i < 50; i++) {
        try {
          await server.query(`DROP DATABASE IF EXISTS "${name}"`)
          break
        } catch {
          await sleep(100)
        }
      }
      await server.end()
    })

    it('delivers each event once, shared between them (SKIP LOCKED), whichever queued it', async () => {
      const [a, b] = [store(), store()]
      const tenant = `two-${Date.now()}`
      await a.setWebhookDomains(tenant, ['crm.example.org'])
      const sub = `wh_${randomBytes(8).toString('hex')}`
      await a.addWebhookSubscription(subscription({ tenantId: tenant, id: sub }), 20)
      const seen: string[] = []
      const answer = async (g: Got) => {
        seen.push(JSON.parse(g.body).id as string)
        await sleep(5)
        return 204
      }
      const one = hubOn(a, answer, { concurrency: 4, perSubscription: 8 })
      const two = hubOn(b, answer, { concurrency: 4, perSubscription: 8 })
      one.hub.start()
      two.hub.start()
      const ids = Array.from({ length: 40 }, (_, i) => `evt_${String(i).padStart(32, '0')}`)
      // Each event heard by both Gateways (both subscribe to OpenSIPS): queued once.
      await Promise.all(ids.flatMap(id => [one.hub.publish(tenant, { ...missed(id), tenant }), two.hub.publish(tenant, { ...missed(id), tenant })]))
      // All delivered in the store: none can be sent again (each held until its lease, a minute, and done since).
      await until('all delivered', async () => (await a.listWebhookDeliveries(tenant, sub, { limit: 200, status: 'delivered' })).length === ids.length, 10_000)
      expect(seen.sort()).toEqual(ids)
      expect(one.got.length).toBeGreaterThan(0)
      expect(two.got.length).toBeGreaterThan(0)
      for (const h of [one.hub, two.hub]) await h.stop()
    }, 20_000)

    it('tells a presence two Gateways hear once, in its order, the second one hearing it later (review 10a, n°2)', async () => {
      const [a, b] = [store(), store()]
      const tenant = `presence-${Date.now()}`
      await a.setWebhookDomains(tenant, ['crm.example.org'])
      await a.addWebhookSubscription(subscription({ tenantId: tenant, id: `wh_${randomBytes(8).toString('hex')}`, events: ['presence.changed'] }), 20)
      const one = hubOn(a, () => 204)
      const two = hubOn(b, () => 204)
      // The lease of the test before lapses first (its Gateways stopped).
      await until('the first one tells', async () => {
        await one.hub.renewLease()
        return one.hub.leading
      })
      await two.hub.renewLease()
      expect([one.hub.leading, two.hub.leading]).toEqual([true, false])
      one.hub.start()
      two.hub.start()
      const change = (hub: WebhookHub, status: 'busy' | 'available') => hub.publishChange(tenant, 'presence:jdupont', status, ['presence.changed'], (_p, at) => presenceEvent(tenant, 'jdupont', '102', status, at))
      // Interleaved as the reviewer heard them: the first Gateway busy, available; the second busy, available, after.
      const queued = [await change(one.hub, 'busy'), await change(two.hub, 'busy'), await change(one.hub, 'available'), await change(two.hub, 'busy'), await change(two.hub, 'available')]
      expect(queued).toEqual([1, null, 1, null, null])
      await until('both delivered', () => one.got.length + two.got.length === 2)
      await sleep(200)
      const told = [...one.got, ...two.got].map(g => JSON.parse(g.body) as { presence: { status: string }; occurred_at: string }).sort((x, y) => x.occurred_at.localeCompare(y.occurred_at))
      expect(told.map(e => e.presence.status)).toEqual(['busy', 'available'])
      for (const h of [one.hub, two.hub]) await h.stop()
    }, 20_000)

    it('lets the next holder write from the very date it is given, not a fraction of a millisecond later', async () => {
      const a = store()
      await a.takeWebhookLease('exact', 'gw_1', 60_000)
      await a.takeWebhookLease('exact', 'gw_1', 0)
      const lease = await a.takeWebhookLease('exact', 'gw_2', 60_000)
      const db = new pg.Pool({ connectionString: own.toString(), max: 1 })
      const { rows } = await db.query<{ same: boolean }>("SELECT write_from = $1::timestamptz AS same FROM webhook_leases WHERE role = 'exact'", [lease!.writeFrom])
      await db.end()
      expect(rows).toEqual([{ same: true }])
    })

    it('tells the changes in order across a lease changing hands, the second Gateway\u2019s clock lagging (review 10a, second, n°14)', async () => {
      const [a, b] = [store(), store()]
      const tenant = `handoff-${Date.now()}`
      const sub = `wh_${randomBytes(8).toString('hex')}`
      await a.setWebhookDomains(tenant, ['crm.example.org'])
      await a.addWebhookSubscription(subscription({ tenantId: tenant, id: sub, events: ['presence.changed'] }), 20)
      // Nothing renews the lease between the changes: long enough for them on a slow machine.
      const stateLeaseMs = 3000
      const one = hubOn(a, () => 204, { stateLeaseMs })
      const two = hubOn(b, () => 204, { stateLeaseMs, now: () => Date.now() - 60_000 })
      await until('the first one tells', async () => {
        await one.hub.renewLease()
        return one.hub.leading
      })
      await two.hub.renewLease()
      const change = (hub: WebhookHub, status: 'busy' | 'available' | 'away') => hub.publishChange(tenant, 'presence:jdupont', status, ['presence.changed'], (_p, at) => presenceEvent(tenant, 'jdupont', '102', status, at))
      expect(await change(one.hub, 'busy')).toBe(1)
      await one.hub.stop()
      // It writes once what the first could still write is done (a third of the lease).
      await until('the second one tells', async () => {
        await two.hub.renewLease()
        return two.hub.leading
      })
      expect(await change(two.hub, 'available')).toBe(1)
      expect(await change(two.hub, 'away')).toBe(1)
      const log = (await a.listWebhookDeliveries(tenant, sub)).reverse().map(d => JSON.parse(d.body) as { presence: { status: string }; occurred_at: string })
      expect(log.map(e => e.presence.status)).toEqual(['busy', 'available', 'away'])
      expect(log.map(e => e.occurred_at)).toEqual(log.map(e => e.occurred_at).sort())
      await two.hub.stop()
    }, 20_000)
  })
}
