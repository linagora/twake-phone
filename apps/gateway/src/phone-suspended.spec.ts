import { afterEach, describe, expect, it } from 'vitest'
import type { ProviderFactory, TelephonyProvider } from '@twake/telephony-provider-sdk'
import { buildApp } from './app.js'
import { TicketStore } from './auth.js'
import { StoreDirectory } from './directory.js'
import { EventBus } from './events.js'
import { MemberAccounts } from './member-events.js'
import { OrganisationPhones, opensipsSettingsFor } from './organisation-phones.js'
import type { StoredOpensipsConfig } from './providers.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'

const deployment: StoredOpensipsConfig = { websocketUrl: 'wss://sip.example.test/ws', domain: 'main.sip.example.test', subscriberDbUrlRef: 'env:OPENSIPS_DB_URL' }

const closing: (() => Promise<unknown>)[] = []
afterEach(async () => {
  for (const close of closing.splice(0)) await close()
})

const start = async () => {
  process.env.AUTH_MODE = 'dev'
  const store = new MemoryStore()
  const factory: ProviderFactory<unknown> = {
    type: 'opensips',
    create: () => ({ getStatus: () => 'CONNECTED', getCapabilities: async () => ({}), subscribe: async function* () {}, close: async () => undefined }) as unknown as TelephonyProvider,
    release: async () => undefined
  }
  const registry = new ProviderRegistry([], [factory])
  const phones = new OrganisationPhones({ store, registry, settingsFor: opensipsSettingsFor(deployment, 'sip.example.test') })
  const accounts = new MemberAccounts({ store, reserved: async () => [], serves: t => registry.serves(t) })
  const app = await buildApp(registry, { store, bus: new EventBus(), directory: new StoreDirectory(store), tickets: new TicketStore(), memberAccounts: accounts })
  closing.push(() => app.close())
  let minute = 0
  const at = () => `2026-12-25T10:${String(minute++).padStart(2, '0')}:00.000Z`
  const seats = (phoneSeats: number) => phones.apply('b2b.organization.updated', { organizationId: 'A', organizationDomain: 'acme.example', phoneSeats, timestamp: at() })
  const deleted = () => phones.apply('b2b.organization.deleted', { organizationId: 'A', organizationDomain: 'acme.example', timestamp: at() })
  const ask = (url: string, method: 'GET' | 'POST' = 'GET') => app.inject({ method, url: `/api/v1${url}`, headers: { 'x-dev-user': 'alice', 'x-dev-tenant': 'A' } })
  await seats(5)
  await accounts.apply('b2b.member.created', { organizationId: 'A', uuid: 'alice', extension: '101', timestamp: at() })
  return { app, store, factory, seats, deleted, ask }
}

describe('an organisation whose phone is suspended', () => {
  it('is said by /me while it has no seat, and no longer once it has seats again', async () => {
    const { seats, ask } = await start()
    expect((await ask('/me')).json()).not.toHaveProperty('phone')
    await seats(0)
    expect((await ask('/me')).json()).toMatchObject({ id: 'alice', extension: '101', phone: 'suspended' })
    await seats(3)
    expect((await ask('/me')).json()).not.toHaveProperty('phone')
  })

  it('is said the same by another Gateway of the deployment that has not followed the record yet', async () => {
    const { store, factory, seats } = await start()
    const other = await buildApp(new ProviderRegistry([], [factory]), { store, bus: new EventBus(), directory: new StoreDirectory(store), tickets: new TicketStore() })
    closing.push(() => other.close())
    const me = async () => (await other.inject({ url: '/api/v1/me', headers: { 'x-dev-user': 'alice', 'x-dev-tenant': 'A' } })).json<object>()
    expect(await me()).not.toHaveProperty('phone')
    await seats(0)
    expect(await me()).toMatchObject({ phone: 'suspended' })
    await seats(3)
    expect(await me()).not.toHaveProperty('phone')
  })

  it('is asked to try again by another Gateway that has not started its provider yet, and only then', async () => {
    const { store, factory, seats, deleted } = await start()
    const registry = new ProviderRegistry([], [factory])
    const other = await buildApp(registry, { store, bus: new EventBus(), directory: new StoreDirectory(store), tickets: new TicketStore(), admin: { adminRole: 'none', adminUsers: new Set(['A:alice', 'B:alice', 'C:alice']) } })
    closing.push(() => other.close())
    const statuses = async (tenant = 'A') =>
      Promise.all(['/capabilities', '/me/forwarding', '/me/presence', '/me/media-session', '/admin/groups'].map(async url => (await other.inject({ url: `/api/v1${url}`, headers: { 'x-dev-user': 'alice', 'x-dev-tenant': tenant } })).statusCode))
    const all = (status: number) => Array<number>(5).fill(status)
    // Its very first seats, then those it gets back after a suspension.
    expect(await statuses()).toEqual(all(503))
    expect((await other.inject({ url: '/api/v1/capabilities', headers: { 'x-dev-user': 'alice', 'x-dev-tenant': 'A' } })).json()).toMatchObject({ code: 'PROVIDER_NOT_STARTED' })
    await registry.follow(await store.listProviders())
    expect((await statuses())[0]).toBe(200)
    await seats(0)
    await registry.follow(await store.listProviders())
    expect(await statuses()).toEqual(all(404))
    await seats(3)
    expect(await statuses()).toEqual(all(503))
    await deleted()
    expect(await statuses()).toEqual(all(404))
    expect(await statuses('B')).toEqual(all(404))
    // A provider no Gateway of this version can build never starts: not an outage.
    await store.upsertProvider({ tenantId: 'C', type: 'asterisk', config: {} })
    expect(await statuses('C')).toEqual(all(404))
  })

  it('is not said of an organisation that was deleted, nor of one that never had the phone', async () => {
    const { deleted, ask, app } = await start()
    await deleted()
    expect((await ask('/me')).json()).not.toHaveProperty('phone')
    expect((await app.inject({ url: '/api/v1/me', headers: { 'x-dev-user': 'bob', 'x-dev-tenant': 'B' } })).json()).not.toHaveProperty('phone')
  })

  it('tells the open pages of the organisation when it is suspended and when it comes back', async () => {
    const { app, seats, ask } = await start()
    await app.listen({ port: 0 })
    const port = (app.server.address() as { port: number }).port
    const { ticket } = (await ask('/ws-ticket', 'POST')).json<{ ticket: string }>()
    const got: string[] = []
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/v1/ws?ticket=${ticket}`)
    closing.push(async () => ws.close())
    await new Promise<void>(resolve => (ws.onmessage = e => (got.push((JSON.parse(String(e.data)) as { type: string }).type), resolve())))
    expect(got).toEqual(['stream.ready'])
    await seats(0)
    await expect.poll(() => got).toEqual(['stream.ready', 'phone.changed'])
    await seats(2)
    await expect.poll(() => got).toEqual(['stream.ready', 'phone.changed', 'phone.changed'])
  })
})
