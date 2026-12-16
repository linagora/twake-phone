import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import type { ProviderFactory, RoutedEvent, TelephonyProvider } from '@twake/telephony-provider-sdk'
import type { Call, TelephonyEvent } from '@twake/telephony-types'
import { buildApp } from './app.js'
import { StoreDirectory } from './directory.js'
import { PgEventBus } from './events.js'
import { WebPush } from './push.js'
import { ProviderRegistry } from './registry.js'
import { PgStore } from './store/pg.js'
import { startPushService } from '../test/push-service.mjs'

const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
const until = async (what: string, fn: () => boolean | Promise<boolean>, timeout = 10_000) => {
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

// Several Gateways on one PostgreSQL: runs when TEST_DATABASE_URL points to a disposable database.
describe.skipIf(!process.env.TEST_DATABASE_URL)('one Gateway of several listens to the events of a provider', () => {
  const url = process.env.TEST_DATABASE_URL!
  const cleanup: (() => Promise<unknown>)[] = []
  afterEach(async () => {
    for (const c of cleanup.splice(0).reverse()) await c().catch(() => undefined)
  })

  /** The SIP server: it tells its events to the Gateways that subscribed, as OpenSIPS does to each address given to event_subscribe. */
  const sipServer = () => {
    const fakes: { subscribed: number; live: boolean; push(e: RoutedEvent): void; wake(): void }[] = []
    const emit = (extension: string, event: TelephonyEvent) => {
      for (const f of fakes) if (f.live) f.push({ extension, event })
    }
    const provider = () => {
      const queue: RoutedEvent[] = []
      let wakeUp: (() => void) | undefined
      const fake = {
        subscribed: 0,
        live: false,
        push: (e: RoutedEvent) => {
          queue.push(e)
          wakeUp?.()
        },
        wake: () => wakeUp?.()
      }
      fakes.push(fake)
      const p = {
        getStatus: () => 'CONNECTED',
        getCapabilities: async () => ({ push: true }),
        getPresence: async () => ({ status: 'available', source: 'telephony' }),
        setPresence: async () => undefined,
        setWakeable: async () => undefined,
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

  const deployment = async () => {
    const tenant = `ha-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`
    const sip = sipServer()
    const replicas: { app: Awaited<ReturnType<typeof buildApp>>; bus: PgEventBus; fake: ReturnType<ReturnType<typeof sipServer>['provider']>['fake']; provider: TelephonyProvider; stop: () => Promise<void> }[] = []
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
      const app = await buildApp(registry, {
        store,
        bus,
        directory: new StoreDirectory(store),
        push: new WebPush({ store, key: Buffer.alloc(32, 7), subject: 'mailto:admin@example.test', allowEndpoint: u => u.origin === service.origin, agent: service.agent }),
        providerLeaseMs: LEASE_MS
      } as Parameters<typeof buildApp>[1])
      registry.startAll()
      let stopped = false
      const stop = async () => {
        if (stopped) return
        stopped = true
        await app.close()
        await p.close()
        await bus.close()
        await store.close()
      }
      cleanup.push(stop)
      const r = { app, bus, fake, provider: p as unknown as TelephonyProvider, stop }
      replicas.push(r)
      return r
    }
    return { tenant, seed, sip, replica, replicas }
  }

  it('subscribes to the provider on one replica only', async () => {
    const { replica, replicas } = await deployment()
    await replica()
    await replica()
    await until('one subscription', () => replicas.reduce((n, r) => n + r.fake.subscribed, 0) >= 1)
    // Time for a second one to show, if there is a bug.
    await wait(LEASE_MS * 2)
    expect(replicas.map(r => r.fake.subscribed).sort()).toEqual([0, 1])
  })

  it('tells a screen on the other replica of a provider event, once', async () => {
    const { tenant, sip, replica, replicas } = await deployment()
    const a = await replica()
    const b = await replica()
    await until('a subscription', () => replicas.some(r => r.fake.subscribed > 0))
    const got: TelephonyEvent[] = []
    // The screen of Jean is on the replica that does not listen to the provider.
    const screen = replicas.find(r => r.fake.subscribed === 0) ?? b
    screen.bus.subscribe(tenant, 'jean', e => got.push(e))
    await wait(100)
    sip.emit('102', { type: 'call.ringing', timestamp: new Date().toISOString(), payload: { call: call('c1', '101') } })
    await until('the event', () => got.length >= 1)
    await wait(500)
    expect(got.map(e => e.type)).toEqual(['call.ringing'])
    expect(a).not.toBe(b)
  })

  it('sends one Web Push for one call.wake', async () => {
    const { tenant, seed, sip, replica, replicas } = await deployment()
    await replica()
    await replica()
    await until('a subscription', () => replicas.some(r => r.fake.subscribed > 0))
    const browser = service.subscribe()
    // Saved straight in the store: the route has its own specs.
    await seed.savePushSubscription({ tenantId: tenant, userId: 'jean', endpoint: browser.endpoint, p256dh: browser.keys.p256dh, auth: browser.keys.auth, createdAt: new Date().toISOString() })
    sip.emit('102', { type: 'call.wake', timestamp: new Date().toISOString(), payload: { call: call('w1', '101'), waitSec: 30 } })
    await service.next(browser.id, m => m.data?.callId === 'w1')
    await wait(600)
    expect(service.messages.filter(m => m.id === browser.id).map(m => `${m.data?.type}:${m.data?.callId}`)).toEqual(['call:w1'])
  })

  it('lets the other replica subscribe once the holder is closed, within the lease', async () => {
    const { tenant, sip, replica, replicas } = await deployment()
    await replica()
    await replica()
    await until('a subscription', () => replicas.some(r => r.fake.subscribed > 0))
    const holder = replicas.find(r => r.fake.subscribed > 0)!
    const other = replicas.find(r => r !== holder)!
    await wait(LEASE_MS)
    expect(other.fake.subscribed).toBe(0)
    await holder.stop()
    await until('the other to subscribe', () => other.fake.subscribed === 1, LEASE_MS * 5)
    const got: TelephonyEvent[] = []
    other.bus.subscribe(tenant, 'jean', e => got.push(e))
    await wait(100)
    sip.emit('102', { type: 'call.ringing', timestamp: new Date().toISOString(), payload: { call: call('c2', '101') } })
    await until('the event', () => got.length >= 1)
    await wait(300)
    expect(got).toHaveLength(1)
  })

  it('lets the other replica subscribe when the holder stops renewing without closing', async () => {
    const { replica, replicas } = await deployment()
    await replica()
    await replica()
    await until('a subscription', () => replicas.some(r => r.fake.subscribed > 0))
    const holder = replicas.find(r => r.fake.subscribed > 0)!
    const other = replicas.find(r => r !== holder)!
    await wait(LEASE_MS)
    expect(other.fake.subscribed).toBe(0)
    // A frozen process: its connections to the database drop, nothing says goodbye.
    await holder.bus.close()
    const store = (holder.app as unknown as { store?: PgStore }).store
    await store?.close()
    await until('the other to subscribe', () => other.fake.subscribed === 1, LEASE_MS * 6)
  })
})
