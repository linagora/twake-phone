import '../test/own-database.mjs'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { ProviderFactory, RoutedEvent, TelephonyProvider } from '@twake/telephony-provider-sdk'
import type { Call, TelephonyEvent } from '@twake/telephony-types'
import { buildApp } from './app.js'
import { StoreDirectory } from './directory.js'
import { PgEventBus } from './events.js'
import { createMetrics, type Metrics } from './metrics.js'
import { WebPush } from './push.js'
import { ProviderRegistry } from './registry.js'
import { PgStore } from './store/pg.js'
import { startPushService } from '../test/push-service.mjs'

const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
const until = async (what: string, fn: () => boolean | Promise<boolean>, timeout = 3_000) => {
  const start = Date.now()
  while (!(await fn())) {
    if (Date.now() - start > timeout) throw new Error(`timeout waiting for ${what}`)
    await wait(20)
  }
}
/** Short enough for a test; the Gateway takes it as BuildOptions.providerLeaseMs. */
const LEASE_MS = 400

type PushService = Awaited<ReturnType<typeof startPushService>>
let service: PushService
beforeAll(async () => {
  service = await startPushService()
})
afterAll(async () => service.stop())

const call = (id: string, remoteNumber: string, state: Call['state'] = 'ringing'): Call => ({ id, direction: 'inbound', state, remoteNumber, startedAt: new Date().toISOString() })

const presence = (status: 'available' | 'busy'): TelephonyEvent => ({ type: 'presence.changed', timestamp: new Date().toISOString(), payload: { userId: 'jean', presence: { status, source: 'telephony', since: new Date().toISOString() } } })

// Several Gateways on one PostgreSQL: runs when TEST_DATABASE_URL points to a disposable database.
// Every Gateway listens to the provider and keeps its own state; the lease of the provider only decides which one does
// what must happen once (the Web Push of a call woken for, the writes).
describe.skipIf(!process.env.TEST_DATABASE_URL)('Gateways of one deployment, each listening to the provider', { timeout: 20_000 }, () => {
  const url = process.env.TEST_DATABASE_URL!
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    for (const c of cleanup.splice(0).reverse()) await c().catch(() => undefined)
  })

  /** The SIP server: it tells its events to every Gateway that subscribed, as OpenSIPS does to each address given to event_subscribe. */
  const sipServer = () => {
    const fakes: { subscribed: number; live: boolean; push(e: RoutedEvent): void }[] = []
    const emit = (extension: string, event: TelephonyEvent) => {
      for (const f of fakes) if (f.live) f.push({ extension, event })
    }
    const provider = () => {
      const queue: RoutedEvent[] = []
      const held: string[] = []
      let wakeUp: (() => void) | undefined
      const fake = {
        subscribed: 0,
        live: false,
        held,
        push: (e: RoutedEvent) => {
          queue.push(e)
          wakeUp?.()
        }
      }
      fakes.push(fake)
      const p = {
        getStatus: () => 'CONNECTED',
        getCapabilities: async () => ({ push: true, presence: { realtime: true } }),
        getPresence: async () => ({ status: 'available', source: 'telephony' }),
        setPresence: async () => undefined,
        setWakeable: async () => undefined,
        hold: async (id: string) => void held.push(id),
        subscribe: async function* () {
          fake.subscribed++
          fake.live = true
          while (fake.live) {
            while (queue.length) yield queue.shift()!
            await new Promise<void>(r => (wakeUp = r))
          }
        },
        close: async () => {
          fake.live = false
          wakeUp?.()
        }
      }
      return { p, fake }
    }
    return { emit, provider }
  }

  interface Replica {
    app: Awaited<ReturnType<typeof buildApp>>
    bus: PgEventBus
    store: PgStore
    metrics: Metrics
    fake: ReturnType<ReturnType<typeof sipServer>['provider']>['fake']
    /** What goes away with a Gateway that is stopped. */
    stop: () => Promise<void>
    /** A Gateway frozen: it hears nothing and says nothing, its connections to the database dropped, no goodbye. */
    freeze: () => Promise<void>
  }

  const deployment = async () => {
    const tenant = `ha-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const sip = sipServer()
    const replicas: Replica[] = []
    const seed = new PgStore(url)
    await seed.migrate()
    await seed.upsertMapping({ tenantId: tenant, userId: 'jean', extension: '102', displayName: 'Jean Dupont' })
    cleanup.push(() => seed.close())
    const replica = async () => {
      const store = new PgStore(url)
      await store.migrate()
      const bus = new PgEventBus(url)
      await bus.start()
      const { p, fake } = sip.provider()
      const factory: ProviderFactory<unknown> = { type: 'fake', create: () => p as unknown as TelephonyProvider }
      const registry = new ProviderRegistry([{ tenantId: tenant, type: 'fake', config: {} }], [factory])
      const metrics = createMetrics()
      const app = await buildApp(registry, {
        store,
        bus,
        directory: new StoreDirectory(store),
        push: new WebPush({ store, key: Buffer.alloc(32, 7), subject: 'mailto:admin@example.test', allowEndpoint: u => u.origin === service.origin, agent: service.agent }),
        providerLeaseMs: LEASE_MS,
        metrics,
        sharedPlatform: true
      })
      registry.startAll()
      let stopped = false
      const stop = async () => {
        if (stopped) return
        stopped = true
        await p.close()
        await app.close()
        await bus.close()
        await store.close()
      }
      cleanup.push(stop)
      const freeze = async () => {
        stopped = true
        await p.close()
        await bus.close()
        await store.close()
      }
      const r = { app, bus, store, metrics, fake, stop, freeze }
      replicas.push(r)
      return r
    }
    const as = (user: string) => ({ 'x-dev-user': user, 'x-dev-tenant': tenant })
    const both = async () => {
      const a = await replica()
      const b = await replica()
      await until('both to listen', () => a.fake.subscribed === 1 && b.fake.subscribed === 1)
      return [a, b] as const
    }
    return { tenant, seed, sip, both, as }
  }

  const pushed = (browserId: string) => service.messages.filter(m => m.id === browserId).map(m => `${m.data?.type}:${m.data?.callId}`)

  it('has every replica subscribe to the provider, and none again for as long as it lives', async () => {
    const { both } = await deployment()
    const [a, b] = await both()
    await wait(LEASE_MS * 3)
    expect([a.fake.subscribed, b.fake.subscribed]).toEqual([1, 1])
  })

  it('tells the screen of a person, on either replica, of a provider event once', async () => {
    const { tenant, sip, both } = await deployment()
    const [a, b] = await both()
    const onA: TelephonyEvent[] = []
    const onB: TelephonyEvent[] = []
    a.bus.subscribe(tenant, 'jean', e => onA.push(e))
    b.bus.subscribe(tenant, 'jean', e => onB.push(e))
    await wait(100)
    sip.emit('102', { type: 'call.ringing', timestamp: new Date().toISOString(), payload: { call: call('c1', '101') } })
    await until('both screens', () => onA.length >= 1 && onB.length >= 1)
    await wait(500)
    expect([onA.map(e => e.type), onB.map(e => e.type)]).toEqual([['call.ringing'], ['call.ringing']])
  })

  it('lets the person act on a call on the replica that does not hold the lease of the provider', async () => {
    const { tenant, sip, both, as } = await deployment()
    const replicas = await both()
    const heard = replicas.map(() => 0)
    replicas.forEach((r, i) => r.bus.subscribe(tenant, 'jean', () => void heard[i]!++))
    await wait(100)
    sip.emit('102', { type: 'call.ringing', timestamp: new Date().toISOString(), payload: { call: call('c1', '101') } })
    await until('both screens', () => heard.every(n => n >= 1))
    // Whichever of the two holds the lease, the call is known to both and the action reaches the provider.
    for (const r of replicas) {
      const res = await r.app.inject({ method: 'POST', url: '/api/v1/calls/c1/hold', headers: as('jean') })
      expect(res.statusCode, res.body).toBe(204)
      expect(r.fake.held).toEqual(['c1'])
    }
  })

  it('shows the presences as the provider told them, fresh on both replicas', async () => {
    const { tenant, sip, both, as } = await deployment()
    const replicas = await both()
    const heard = replicas.map(() => 0)
    replicas.forEach((r, i) => r.bus.subscribeTenant(tenant, () => void heard[i]!++))
    await wait(100)
    sip.emit('102', presence('busy'))
    await until('both screens', () => heard.every(n => n >= 1))
    for (const r of replicas) {
      const res = await r.app.inject({ url: '/api/v1/presence', headers: as('jean') })
      expect(res.json().items, res.body).toEqual([expect.objectContaining({ extension: '102', userId: 'jean', presence: expect.objectContaining({ status: 'busy' }) })])
    }
    sip.emit('102', presence('available'))
    await until('the change', () => heard.every(n => n >= 2))
    for (const r of replicas) expect((await r.app.inject({ url: '/api/v1/presence', headers: as('jean') })).json().items[0].presence.status).toBe('available')
  })

  it('sends one Web Push for one call.wake, whichever replica holds the lease', async () => {
    const { tenant, seed, sip, both } = await deployment()
    await both()
    const browser = service.subscribe()
    // Saved straight in the store: the route has its own specs.
    await seed.savePushSubscription({ tenantId: tenant, userId: 'jean', endpoint: browser.endpoint, p256dh: browser.keys.p256dh, auth: browser.keys.auth, createdAt: new Date().toISOString() })
    sip.emit('102', { type: 'call.wake', timestamp: new Date().toISOString(), payload: { call: call('w1', '101'), waitSec: 30 } })
    await service.next(browser.id, m => m.data?.callId === 'w1')
    await wait(600)
    expect(pushed(browser.id)).toEqual(['call:w1'])
  })

  it('logs an alert of the whole platform on both replicas and counts it on the holder of the lease, and still logs it while none holds it', async () => {
    const { seed, tenant, sip, both } = await deployment()
    const replicas = await both()
    const logged = replicas.map(() => 0)
    replicas.forEach((r, i) => {
      const warn = r.app.log.warn.bind(r.app.log)
      r.app.log.warn = (...args: Parameters<typeof warn>) => {
        if (String(args[1]).startsWith('platform alert')) logged[i]!++
        return warn(...args)
      }
    })
    const counted = async () => {
      const texts = await Promise.all(replicas.map(r => r.metrics.render()))
      return texts.reduce((n, text) => n + Number(/^twakephone_platform_alerts_total\{param="calls-all"\} (\d+)$/m.exec(text)![1]), 0)
    }
    const alert = (): TelephonyEvent => ({ type: 'alert.raised', timestamp: new Date().toISOString(), payload: { alert: { kind: 'voicemail', param: 'calls-all', scope: 'tenant', extension: '102', value: 30, threshold: 30 } } })
    // The holder writes once its lease is old enough.
    await wait(LEASE_MS * 3)
    sip.emit('102', alert())
    await until('the count', async () => (await counted()) === 1)
    await wait(200)
    expect([logged, await counted()]).toEqual([[1, 1], 1])

    // The database out of reach of both: no lease holds.
    for (const r of replicas) r.store.clock = async () => Promise.reject(new Error('database down'))
    await wait(LEASE_MS * 3)
    sip.emit('102', alert())
    await until('both logs', () => logged.every(n => n === 2))
    await wait(200)
    expect(await counted()).toBe(1)
    expect(await seed.listAlerts(tenant)).toEqual([])
  })

  describe.each([0, 1])('the replica %i of two goes away', gone => {
    it.each(['is stopped', 'freezes'] as const)('when it %s, the other takes the side effects over: one push for the next call.wake', async how => {
      const { tenant, seed, sip, both } = await deployment()
      const replicas = await both()
      const browser = service.subscribe()
      await seed.savePushSubscription({ tenantId: tenant, userId: 'jean', endpoint: browser.endpoint, p256dh: browser.keys.p256dh, auth: browser.keys.auth, createdAt: new Date().toISOString() })
      await (how === 'is stopped' ? replicas[gone]!.stop() : replicas[gone]!.freeze())
      // Within the lease: a holder that went away lets it lapse.
      await wait(LEASE_MS * 3)
      sip.emit('102', { type: 'call.wake', timestamp: new Date().toISOString(), payload: { call: call('w2', '101'), waitSec: 30 } })
      await service.next(browser.id, m => m.data?.callId === 'w2')
      await wait(600)
      expect(pushed(browser.id)).toEqual(['call:w2'])
    })
  })
})
