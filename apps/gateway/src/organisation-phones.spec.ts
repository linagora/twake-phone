import '../test/own-database.mjs'
import { describe, expect, it } from 'vitest'
import { SubscriberProvisioner } from '@twake/provider-opensips'
import type { MediaProvider, TelephonyProvider } from '@twake/telephony-provider-sdk'
import { parseKey } from './crypto.js'
import { MemberAccounts } from './member-events.js'
import { OrganisationPhones, consumeOrganisationEvents, opensipsSettingsFor } from './organisation-phones.js'
import type { PlatformQueueClient } from './platform-queue.js'
import { storedOpensipsFactory, type StoredOpensipsConfig } from './providers.js'
import { ProviderRegistry } from './registry.js'
import { MemoryStore } from './store/memory.js'
import { PgStore } from './store/pg.js'
import type { Store } from './store/types.js'

const deployment: StoredOpensipsConfig = {
  websocketUrl: 'wss://sip.example.test/ws',
  domain: 'sip.example.test',
  subscriberDbUrlRef: 'env:OPENSIPS_DB_URL',
  events: { miUrl: 'udp:127.0.0.1:8080', listen: '0.0.0.0:9900', advertise: 'gateway:9900', from: ['10.0.0.1'] }
}
const withoutEvents = (({ events: _, ...rest }) => rest)(deployment)
const browser = { id: 'b', type: 'browser' as const, label: 'Browser' }
const versions = { rows: [{ table_name: 'subscriber', table_version: 8 }, { table_name: 'acc', table_version: 7 }, { table_name: 'missed_calls', table_version: 5 }] }
const mediaOf = (registry: ProviderRegistry, tenantId: string) => registry.forTenant(tenantId) as TelephonyProvider & MediaProvider

const setup = async (mainDomain = 'sip.example.test', store: Store = new MemoryStore()) => {
  const main = { ...withoutEvents, domain: mainDomain }
  const queries: [string, unknown[]][] = []
  const pool = {
    query: async (text: string, params?: unknown[]) => {
      queries.push([text, params ?? []])
      return /SELECT table_name, table_version/.test(text) ? versions : { rows: [], rowCount: 1 }
    }
  }
  const factory = storedOpensipsFactory({ store, key: parseKey('0'.repeat(64)), env: { OPENSIPS_DB_URL: 'postgres://x' }, provisionerFor: opts => new SubscriberProvisioner({ pool, realm: opts.realm }) })
  await store.upsertProvider({ tenantId: 'main', type: 'opensips', config: main })
  const registry = new ProviderRegistry(await store.listProviders(), [factory])
  const stopped: string[] = []
  registry.onStop = tenantId => void stopped.push(tenantId)
  registry.startAll()
  const warnings: string[] = []
  const log = { warn: (_: object, msg: string) => void warnings.push(msg), error: (_: object, msg: string) => void warnings.push(msg) }
  const phones = new OrganisationPhones({ store, registry, settingsFor: opensipsSettingsFor(main, 'sip.example.test'), log })
  let minute = 0
  const seats = (organizationId: string, phoneSeats: number, at = `2026-12-24T10:${String(minute++).padStart(2, '0')}:00.000Z`) => phones.apply('b2b.organization.updated', { organizationId, phoneSeats, timestamp: at })
  const ran = (what: RegExp) => queries.filter(([text]) => what.test(text)).map(([, params]) => params)
  const providerOf = async (tenantId: string) => (await store.listProviders()).find(p => p.tenantId === tenantId)
  return { store, registry, phones, seats, ran, providerOf, stopped, warnings, queries }
}

describe('opensipsSettingsFor', () => {
  it("gives an organisation the deployment's settings on its own SIP domain, its event listener on a free port", () => {
    expect(opensipsSettingsFor(deployment, 'SIP.example.test')('Acme')).toEqual({
      type: 'opensips',
      config: { ...withoutEvents, domain: 'acme.sip.example.test', events: { miUrl: 'udp:127.0.0.1:8080', listen: '0.0.0.0', advertise: 'gateway', from: ['10.0.0.1'] } }
    })
  })

  it('builds the domain on the platform domain, not on the one the deployment has under it', () => {
    const own = { ...withoutEvents, domain: 'main.sip.example.test' }
    expect(opensipsSettingsFor(own, 'sip.example.test')('acme')?.config.domain).toBe('acme.sip.example.test')
  })

  it('gives nothing to an organisation whose id is no DNS label, or whose domain the account table cannot hold', () => {
    const settings = opensipsSettingsFor(deployment, 'sip.example.test')
    for (const id of ['a.b', 'a_b', '-a', 'a-', '', "a'b", 'x'.repeat(48)]) expect(settings(id), id).toBeUndefined()
    expect(settings('x'.repeat(47))?.config.domain).toHaveLength(64)
  })
})

describe('OrganisationPhones', () => {
  it('gives an organisation that gets seats its SIP domain and its provider, once', async () => {
    const { registry, seats, ran, providerOf } = await setup()
    expect(await seats('acme', 5)).toBe('applied')
    expect(await providerOf('acme')).toEqual({ tenantId: 'acme', site: 'default', type: 'opensips', config: { ...withoutEvents, domain: 'acme.sip.example.test' } })
    expect(registry.serves('acme')).toBe(true)
    await expect.poll(() => ran(/INSERT INTO sip_domains/)).toEqual([
      ['sip.example.test', 'main'],
      ['acme.sip.example.test', 'acme']
    ])
    expect(await seats('acme', 8)).toBe('unchanged')
    expect(ran(/INSERT INTO sip_domains/)).toHaveLength(2)
    await registry.closeAll()
  })

  it('writes nothing for an organisation without seats, nor for an event that says nothing of them', async () => {
    const { registry, phones, seats, providerOf, queries } = await setup()
    expect(await seats('acme', 0)).toBe('unchanged')
    expect(await phones.apply('b2b.organization.updated', { organizationId: 'acme', timestamp: '2026-12-24T11:00:00.000Z' })).toBe('ignored')
    expect(await phones.apply('b2b.organization.updated', { phoneSeats: 3 })).toBe('ignored')
    expect(await providerOf('acme')).toBeUndefined()
    expect(registry.serves('acme')).toBe(false)
    expect(queries.filter(([text, params]) => /WITH released AS/.test(text) || params.some(p => String(p).includes('acme')))).toEqual([])
    await registry.closeAll()
  })

  it('refuses seats for an organisation that cannot have a SIP domain of its own, and says so', async () => {
    const { registry, seats, providerOf, warnings } = await setup()
    expect(await seats('acme.corp', 5)).toBe('refused')
    expect(await providerOf('acme.corp')).toBeUndefined()
    expect(warnings).toEqual([expect.stringMatching(/cannot have a SIP domain/)])
    await registry.closeAll()
  })

  it('leaves no working SIP account to an organisation that loses its seats, keeps its settings, and serves it again when they come back', async () => {
    const { store, registry, phones, seats, ran, providerOf, stopped } = await setup()
    await seats('acme', 5)
    await store.upsertMapping({ tenantId: 'acme', userId: 'alice', extension: '101' })
    const user = { id: 'alice', tenantId: 'acme', displayName: 'Alice', extension: '101' }
    await mediaOf(registry, 'acme').getSession(user, browser)
    expect(ran(/INSERT INTO subscriber/)).toEqual([expect.arrayContaining(['101', 'acme.sip.example.test', 'alice'])])

    expect(await seats('acme', 0)).toBe('applied')
    expect(stopped).toEqual(['acme'])
    expect(await providerOf('acme')).toMatchObject({ suspended: true, config: { domain: 'acme.sip.example.test' } })
    expect(registry.serves('acme')).toBe(false)
    expect(() => registry.forTenant('acme')).toThrow(/No provider/)
    expect(ran(/WITH released AS/)).toEqual([['acme.sip.example.test', 'acme']])
    // Given again (a crash before the answer): released again, nothing else.
    expect(await phones.apply('b2b.organization.updated', { organizationId: 'acme', phoneSeats: 0, timestamp: '2026-12-24T10:01:00.000Z' })).toBe('unchanged')
    expect(ran(/WITH released AS/)).toHaveLength(2)
    expect(registry.serves('main')).toBe(true)

    expect(await seats('acme', 2)).toBe('applied')
    expect((await providerOf('acme'))?.suspended).toBeUndefined()
    await mediaOf(registry, 'acme').getSession(user, browser)
    expect(ran(/INSERT INTO sip_domains/).filter(([domain]) => domain === 'acme.sip.example.test')).toHaveLength(2)
    expect(ran(/INSERT INTO subscriber/)).toHaveLength(2)
    await registry.closeAll()
  })

  it('suspends a deleted organisation, and an older event changes nothing', async () => {
    const { registry, phones, seats, providerOf } = await setup()
    await seats('acme', 5, '2026-12-24T10:00:00.000Z')
    expect(await phones.apply('b2b.organization.deleted', { organizationId: 'acme', timestamp: '2026-12-24T12:00:00.000Z' })).toBe('applied')
    expect((await providerOf('acme'))?.suspended).toBe(true)
    expect(await seats('acme', 5, '2026-12-24T11:00:00.000Z')).toBe('unchanged')
    expect(registry.serves('acme')).toBe(false)
    await registry.closeAll()
  })

  const stores: [string, () => Promise<Store & { close?: () => Promise<void> }>][] = [['memory', async () => new MemoryStore()]]
  if (process.env.TEST_DATABASE_URL) {
    stores.push(['PostgreSQL', async () => {
      const store = new PgStore(process.env.TEST_DATABASE_URL!)
      await store.migrate()
      return store
    }])
  }
  it.each(stores)('counts an event dated after now as said now: what is said later is followed (%s)', async (_, open) => {
    const store = await open()
    const { registry, seats, providerOf, warnings } = await setup(undefined, store)
    expect(await seats('acme', 5, '2099-01-01T00:00:00.000Z')).toBe('applied')
    expect(warnings).toEqual(['organisation event: dated after now, counted as said now'])
    expect(await seats('acme', 0, new Date(Date.now() + 5_000).toISOString())).toBe('applied')
    expect((await providerOf('acme'))?.suspended).toBe(true)
    expect(warnings).toHaveLength(1)
    await registry.closeAll()
    await store.close?.()
  })

  it('keeps the extension of a member told of before the organisation got its seats: it works once it has them', async () => {
    const { store, registry, seats, ran } = await setup()
    const accounts = new MemberAccounts({ store, reserved: async () => [], serves: t => registry.serves(t) })
    expect(await accounts.apply('b2b.member.created', { organizationId: 'acme', uuid: 'alice', username: 'alice', extension: '101', timestamp: '2026-12-24T09:00:00.000Z' })).toBe('applied')
    expect(registry.serves('acme')).toBe(false)
    await seats('acme', 5)
    const mapping = await store.getMappingByUser('acme', 'alice')
    expect(mapping?.extension).toBe('101')
    const session = await mediaOf(registry, 'acme').getSession({ id: 'alice', tenantId: 'acme', displayName: 'alice', extension: '101' }, browser)
    expect(session).toMatchObject({ domain: 'acme.sip.example.test', username: '101' })
    expect(ran(/INSERT INTO subscriber/)).toEqual([expect.arrayContaining(['101', 'acme.sip.example.test', 'alice'])])
    await registry.closeAll()
  })

  it('puts a new organisation beside a deployment whose own domain is under the platform domain, and leaves that one alone', async () => {
    const { registry, seats, ran, providerOf } = await setup('main.sip.example.test')
    expect(await seats('acme', 5)).toBe('applied')
    expect(await seats('main', 5)).toBe('unchanged')
    expect((await providerOf('acme'))?.config).toMatchObject({ domain: 'acme.sip.example.test' })
    expect((await providerOf('main'))?.config).toMatchObject({ domain: 'main.sip.example.test' })
    await expect.poll(() => ran(/INSERT INTO sip_domains/)).toEqual([
      ['main.sip.example.test', 'main'],
      ['acme.sip.example.test', 'acme']
    ])
    await registry.closeAll()
  })

  it('follows what another Gateway stored', async () => {
    const { store, registry, phones, stopped } = await setup()
    await store.upsertProvider({ tenantId: 'beta', type: 'opensips', config: { ...withoutEvents, domain: 'beta.sip.example.test' } })
    await phones.follow()
    expect(registry.tenants()).toEqual(['main', 'beta'])
    expect(registry.all()).toHaveLength(2)
    await store.upsertProvider({ tenantId: 'beta', type: 'opensips', config: { ...withoutEvents, domain: 'beta.sip.example.test' }, suspended: true })
    await phones.follow()
    expect(stopped).toEqual(['beta'])
    expect(registry.all()).toHaveLength(1)
    await registry.closeAll()
  })

  it('reads the organisation events on a queue of its own', async () => {
    const { registry, phones, providerOf } = await setup()
    const subscribed: unknown[][] = []
    let handle: ((message: unknown, meta: { routingKey: string }) => Promise<void>) | undefined
    const client = {
      init: async () => undefined,
      subscribe: async (exchange: string, routingKey: string, queue: string, handler: typeof handle) => {
        subscribed.push([exchange, routingKey, queue])
        handle = handler
      },
      close: async () => undefined
    } as unknown as PlatformQueueClient
    const events = consumeOrganisationEvents(client, phones)
    await expect.poll(() => subscribed).toEqual([['b2b', 'b2b.organization.*', 'twake-phone.organizations']])
    await handle!({ organizationId: 'acme', phoneSeats: 1, timestamp: '2026-12-24T10:00:00.000Z' }, { routingKey: 'b2b.organization.updated' })
    expect(await providerOf('acme')).toBeDefined()
    await events.close()
    await registry.closeAll()
  })
})
