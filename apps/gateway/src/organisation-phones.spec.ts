import '../test/own-database.mjs'
import { createSocket } from 'node:dgram'
import { describe, expect, it, vi } from 'vitest'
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
  const errors: [object, string][] = []
  const log = {
    warn: (_: object, msg: string) => void warnings.push(msg),
    error: (about: object, msg: string) => {
      warnings.push(msg)
      errors.push([about, msg])
    }
  }
  const phones = new OrganisationPhones({ store, registry, settingsFor: opensipsSettingsFor(main, 'sip.example.test'), log })
  let minute = 0
  const seats = (organizationId: string, phoneSeats: number, at = `2026-12-24T10:${String(minute++).padStart(2, '0')}:00.000Z`) => phones.apply('b2b.organization.updated', { organizationId, phoneSeats, timestamp: at })
  const ran = (what: RegExp) => queries.filter(([text]) => what.test(text)).map(([, params]) => params)
  const providerOf = async (tenantId: string) => (await store.listProviders()).find(p => p.tenantId === tenantId)
  return { store, registry, phones, seats, ran, providerOf, stopped, warnings, errors, queries }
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

  it("ends the registration of a suspended organisation's trunk at the SIP server, and fails the event while that server does not", async () => {
    const line = { id: 7, aor: 'sip:line@operator.example', contact: 'sip:line@192.0.2.1:5070', registrar: 'sip:operator.example' }
    const mi = createSocket('udp4')
    const asked: unknown[] = []
    let error: object | undefined = { code: 500, message: 'Internal error' }
    mi.on('message', (raw, from) => {
      const { id, method, params } = JSON.parse(raw.toString())
      asked.push({ method, params })
      mi.send(JSON.stringify({ jsonrpc: '2.0', id, ...(error ? { error } : { result: 'OK' }) }), from.port, from.address)
    })
    await new Promise<void>(resolve => mi.bind(0, '127.0.0.1', resolve))
    const updates: unknown[] = []
    const pool = {
      query: async (text: string, params?: unknown[]) => {
        if (/UPDATE registrant/.test(text)) updates.push(params)
        return { rows: /FROM registrant/.test(text) ? [line] : [] }
      }
    }
    const factory = storedOpensipsFactory({ store: new MemoryStore(), env: { OPENSIPS_DB_URL: 'postgres://x' }, provisionerFor: opts => new SubscriberProvisioner({ pool, realm: opts.realm }) })
    const config = { ...withoutEvents, domain: 'acme.sip.example.test', events: { miUrl: `udp:127.0.0.1:${mi.address().port}` } }
    const registry = new ProviderRegistry([{ tenantId: 'acme', type: 'opensips', config, suspended: true }], [factory])
    try {
      await expect(registry.release('acme')).rejects.toThrow('Internal error')
      expect(updates.flat(2)).toEqual([])
      error = undefined
      await registry.release('acme')
      const { id: _, ...params } = line
      expect(asked).toEqual([{ method: 'reg_disable', params }, { method: 'reg_disable', params }])
      expect(updates.flat(2)).toEqual([7])
      // An MI address the provider cannot use (IPv6): failing here would bring the event back for ever.
      const without = new ProviderRegistry([{ tenantId: 'acme', type: 'opensips', config: { ...config, events: { miUrl: 'udp:[::1]:8080' } }, suspended: true }], [factory])
      await expect(without.release('acme')).resolves.toBeUndefined()
      expect(asked).toHaveLength(2)
    } finally {
      mi.close()
    }
  })

  it("has the SIP server drop the trunks of a deleted organisation before its numbers go, and fails while that server does not", async () => {
    const mi = createSocket('udp4')
    const steps: string[] = []
    let error: object | undefined = { code: 500, message: 'Internal error' }
    const states = ['UNREGISTERING_STATE', 'NOT_REGISTERED_STATE']
    mi.on('message', (raw, from) => {
      const { id, method } = JSON.parse(raw.toString())
      steps.push(method)
      const answer = method === 'reg_list' ? { result: { Registrant: { state: states.shift() } } } : error ? { error } : { result: 'OK' }
      mi.send(JSON.stringify({ jsonrpc: '2.0', id, ...answer }), from.port, from.address)
    })
    await new Promise<void>(resolve => mi.bind(0, '127.0.0.1', resolve))
    const line = { trunkId: 'main', aor: 'sip:line@operator.example', contact: 'sip:line@192.0.2.1:5070', registrar: 'sip:operator.example' }
    let registrations = [line]
    const pool = {
      query: async (text: string) => {
        const deleted = /^DELETE FROM (registrant|dispatcher|dids|trunks)\b/.exec(text)
        if (deleted) steps.push(deleted[1]!)
        if (deleted?.[1] === 'registrant') registrations = []
        return { rows: /AS held/.test(text) ? [{ held: 1, registered: 1 }] : /AS contact/.test(text) ? registrations : [] }
      }
    }
    const factory = storedOpensipsFactory({ store: new MemoryStore(), env: { OPENSIPS_DB_URL: 'postgres://x' }, provisionerFor: opts => new SubscriberProvisioner({ pool, realm: opts.realm }) })
    const config = { ...withoutEvents, domain: 'acme.sip.example.test', events: { miUrl: `udp:127.0.0.1:${mi.address().port}` } }
    const registry = new ProviderRegistry([{ tenantId: 'acme', type: 'opensips', config, suspended: true }], [factory])
    try {
      await expect(registry.forget('acme')).rejects.toThrow('Internal error')
      expect(steps.splice(0)).toEqual(['reg_list', 'reg_list', 'registrant', 'dispatcher', 'ds_reload'])
      error = undefined
      await registry.forget('acme')
      expect(steps).toEqual(['registrant', 'dispatcher', 'ds_reload', 'reg_reload', 'dids', 'trunks'])
    } finally {
      mi.close()
    }
  })

  it('goes on without the answer of an operator that takes too long, and says for which trunk', async () => {
    const mi = createSocket('udp4')
    let later = 0
    const now = Date.now
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + later)
    mi.on('message', (raw, from) => {
      const { id, method } = JSON.parse(raw.toString())
      if (method === 'reg_list') later += 6_000
      mi.send(JSON.stringify({ jsonrpc: '2.0', id, result: method === 'reg_list' ? { Registrant: { state: 'UNREGISTERING_STATE' } } : 'OK' }), from.port, from.address)
    })
    await new Promise<void>(resolve => mi.bind(0, '127.0.0.1', resolve))
    const line = { trunkId: 'main', aor: 'sip:line@operator.example', contact: 'sip:line@192.0.2.1:5070', registrar: 'sip:operator.example' }
    const deleted: string[] = []
    const pool = {
      query: async (text: string) => {
        if (text.startsWith('DELETE FROM trunks')) deleted.push('trunks')
        return { rows: /AS held/.test(text) ? [{ held: 1, registered: 1 }] : /AS contact/.test(text) ? [line] : [] }
      }
    }
    const warnings: string[] = []
    const logger = { info: () => undefined, warn: (message: string) => void warnings.push(message) }
    const factory = storedOpensipsFactory({ store: new MemoryStore(), env: { OPENSIPS_DB_URL: 'postgres://x' }, logger, provisionerFor: opts => new SubscriberProvisioner({ pool, realm: opts.realm }) })
    const config = { ...withoutEvents, domain: 'acme.sip.example.test', events: { miUrl: `udp:127.0.0.1:${mi.address().port}` } }
    try {
      await new ProviderRegistry([{ tenantId: 'acme', type: 'opensips', config, suspended: true }], [factory]).forget('acme')
      expect(deleted).toEqual(['trunks'])
      expect(warnings).toEqual([expect.stringMatching(/tenant acme, trunk main: .*un-REGISTER/)])
      expect(warnings[0]).not.toContain('line')
    } finally {
      clock.mockRestore()
      mi.close()
    }
  })

  it('says which organisation holds the events that follow, and why, when its suspension fails', async () => {
    const { registry, seats, errors } = await setup()
    await seats('acme', 5)
    registry.release = () => Promise.reject(new Error('no reply'))
    await expect(seats('acme', 0)).rejects.toThrow('no reply')
    expect(errors).toEqual([[{ err: new Error('no reply'), tenantId: 'acme' }, expect.stringMatching(/not released.*events after it wait/)]])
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
  it.each(stores)('removes the browser subscriptions of a deleted organisation, not at 0 seats, nor those of another one (%s)', async (_, open) => {
    const store = await open()
    const { registry, phones, seats } = await setup(undefined, store)
    const [acme, globex] = [`acme-${Date.now()}`, `globex-${Date.now()}`]
    const people: [string, string][] = [[acme, 'alice'], [acme, 'bob'], [globex, 'alice']]
    const left = async () => (await Promise.all(people.map(([tenantId, userId]) => store.listPushSubscriptions(tenantId, userId)))).map(s => s.length)
    for (const [tenantId, userId] of people) await store.savePushSubscription({ tenantId, userId, endpoint: `https://push.example.test/${tenantId}/${userId}`, p256dh: 'BKey', auth: 'secret', createdAt: '2026-12-24T09:00:00.000Z' })
    await seats(acme, 5)
    await seats(globex, 5)
    await seats(acme, 0)
    expect(await left()).toEqual([1, 1, 1])
    // Even when the SIP server does not answer: they need nothing of it.
    const release = registry.release.bind(registry)
    registry.release = () => Promise.reject(new Error('no reply'))
    const deletion = { organizationId: acme, timestamp: '2026-12-24T12:00:00.000Z' }
    await expect(phones.apply('b2b.organization.deleted', deletion)).rejects.toThrow('no reply')
    expect(await left()).toEqual([0, 0, 1])
    registry.release = release
    await phones.apply('b2b.organization.deleted', deletion)
    expect(await left()).toEqual([0, 0, 1])
    await registry.closeAll()
    await store.close?.()
  })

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
