import { DeadLetterError } from '@linagora/rabbitmq-client'
import { describe, expect, it, vi } from 'vitest'
import { MemberAccounts, consumeMemberEvents } from './member-events.js'
import type { PlatformQueueClient } from './platform-queue.js'
import { MemoryStore } from './store/memory.js'

const setup = (groups: string[] = []) => {
  const store = new MemoryStore()
  const accounts = new MemberAccounts({ store, reserved: async () => groups, now: () => new Date('2026-12-23T10:00:00.000Z') })
  const changes: [string, string[]][] = []
  accounts.onChange((tenantId, extensions) => changes.push([tenantId, extensions]))
  const send = (event: string, username: string, fields: object = {}) => accounts.apply(`b2b.member.${event}`, { organizationId: 'acme', username, uuid: `uuid-${username}`, ...fields })
  const extensionOf = async (username: string) => (await store.getMappingByUser('acme', `uuid-${username}`))?.extension
  return { store, accounts, changes, send, extensionOf }
}

describe('MemberAccounts', () => {
  it('gives a member the extension they are created with, under the id the SSO knows them by', async () => {
    const { store, send, changes } = setup()
    expect(await send('created', 'alice', { extension: '201', workPhone: '+33199000101', role: 'member' })).toBe('applied')
    expect(await store.getMappingByUser('acme', 'uuid-alice')).toEqual({ tenantId: 'acme', userId: 'uuid-alice', extension: '201', displayName: 'alice', source: 'event', syncedAt: '2026-12-23T10:00:00.000Z' })
    expect(changes).toEqual([['acme', ['201']]])
  })

  it('gives nothing to a member created without an extension', async () => {
    const { send, extensionOf, changes } = setup()
    expect(await send('created', 'alice')).toBe('unchanged')
    expect(await extensionOf('alice')).toBeUndefined()
    expect(changes).toEqual([])
  })

  it('moves a member to another extension, and says both changed hands', async () => {
    const { send, extensionOf, changes } = setup()
    await send('created', 'alice', { extension: '201' })
    await send('updated', 'alice', { extension: '202' })
    expect(await extensionOf('alice')).toBe('202')
    expect(changes.at(-1)).toEqual(['acme', ['201', '202']])
  })

  it('leaves the extension alone when only the work number changed', async () => {
    const { send, extensionOf, changes } = setup()
    await send('created', 'alice', { extension: '201' })
    expect(await send('updated', 'alice', { workPhone: '+33199000101' })).toBe('unchanged')
    expect(await extensionOf('alice')).toBe('201')
    expect(changes).toHaveLength(1)
  })

  it('says when who has which work number may have changed, and only then', async () => {
    const { accounts, send } = setup()
    const told: string[] = []
    accounts.onNumbersChange(tenantId => told.push(tenantId))
    const tells = async (event: string, username: string, fields: object = {}) => {
      told.length = 0
      await send(event, username, fields)
      return told
    }
    expect(await tells('created', 'alice', { extension: '201', workPhone: '+33199000101' })).toEqual(['acme'])
    expect(await tells('updated', 'alice', { displayName: 'Alice Martin', workPhone: '+33199000101' })).toEqual([])
    expect(await tells('updated', 'alice', { workPhone: '+33199000102' })).toEqual(['acme'])
    expect(await tells('updated', 'alice', { extension: '202' })).toEqual(['acme'])
    // Bob has no extension: his number is no longer shared once he is disabled.
    expect(await tells('created', 'bob', { workPhone: '+33199000102' })).toEqual(['acme'])
    expect(await tells('disabled', 'bob')).toEqual(['acme'])
    expect(await tells('enabled', 'bob')).toEqual(['acme'])
    expect(await tells('deleted', 'bob')).toEqual(['acme'])
  })

  it('keeps the extension a member had before their first event, until an event says otherwise', async () => {
    const { store, send, extensionOf } = setup()
    await store.upsertMapping({ tenantId: 'acme', userId: 'uuid-alice', extension: '201' })
    expect(await send('updated', 'alice', { workPhone: '+33199000101' })).toBe('unchanged')
    expect(await extensionOf('alice')).toBe('201')
    await send('disabled', 'alice')
    expect(await extensionOf('alice')).toBeUndefined()
    await send('enabled', 'alice')
    expect(await extensionOf('alice')).toBe('201')
  })

  it('takes the extension back when it is removed, for someone else to have', async () => {
    const { send, extensionOf } = setup()
    await send('created', 'alice', { extension: '201' })
    await send('updated', 'alice', { extension: '' })
    expect(await extensionOf('alice')).toBeUndefined()
    expect(await send('created', 'bob', { extension: '201' })).toBe('applied')
    expect(await extensionOf('bob')).toBe('201')
  })

  it('takes the phone from a disabled member, and gives the same extension back when enabled', async () => {
    const { send, extensionOf } = setup()
    await send('created', 'alice', { extension: '201' })
    await send('disabled', 'alice')
    expect(await extensionOf('alice')).toBeUndefined()
    await send('enabled', 'alice')
    expect(await extensionOf('alice')).toBe('201')
  })

  it('keeps a change made while the member is disabled for when they are enabled', async () => {
    const { send, extensionOf } = setup()
    await send('created', 'alice', { extension: '201' })
    await send('disabled', 'alice')
    await send('updated', 'alice', { extension: '205' })
    expect(await extensionOf('alice')).toBeUndefined()
    await send('enabled', 'alice')
    expect(await extensionOf('alice')).toBe('205')
  })

  it('forgets a deleted member, and lists the others', async () => {
    const { accounts, send, extensionOf } = setup()
    await send('created', 'alice', { extension: '201' })
    await send('created', 'bob')
    await send('deleted', 'alice')
    await send('deleted', 'alice')
    expect(await extensionOf('alice')).toBeUndefined()
    expect(await accounts.lists('acme', 'uuid-alice')).toBe(false)
    expect(await accounts.lists('acme', 'uuid-bob')).toBe(true)
  })

  it('applies the same event twice as once', async () => {
    const { send, extensionOf, changes } = setup()
    await send('created', 'alice', { extension: '201' })
    expect(await send('created', 'alice', { extension: '201' })).toBe('unchanged')
    expect(await extensionOf('alice')).toBe('201')
    expect(changes).toHaveLength(1)
  })

  it('refuses an extension that rings a group, reaches a public service, is no extension, or is someone else’s', async () => {
    const { send, extensionOf, changes } = setup(['300'])
    await send('created', 'bob', { extension: '201' })
    for (const extension of ['300', '112', '012', '201']) expect(await send('updated', 'alice', { extension }), extension).toBe('refused')
    expect(await extensionOf('alice')).toBeUndefined()
    expect(await extensionOf('bob')).toBe('201')
    expect(changes).toHaveLength(1)
  })

  it('takes the previous extension back even when the new one is refused', async () => {
    const { send, extensionOf } = setup(['300'])
    await send('created', 'alice', { extension: '201' })
    expect(await send('updated', 'alice', { extension: '300' })).toBe('refused')
    expect(await extensionOf('alice')).toBeUndefined()
  })

  it('gives two members who swap their extensions the other’s, whichever event comes first', async () => {
    const { send, extensionOf } = setup()
    await send('created', 'alice', { extension: '201' })
    await send('created', 'bob', { extension: '202' })
    expect(await send('updated', 'alice', { extension: '202' })).toBe('refused')
    await send('updated', 'bob', { extension: '201' })
    expect([await extensionOf('alice'), await extensionOf('bob')]).toEqual(['202', '201'])
  })

  it('leaves a freed extension to nobody when the one who asked for it is disabled', async () => {
    const { store, send } = setup()
    await send('created', 'alice', { extension: '201' })
    await send('created', 'bob', { extension: '201' })
    await send('disabled', 'bob')
    await send('deleted', 'alice')
    expect(await store.getMappingByExtension('acme', '201')).toBeNull()
  })

  it('follows a new username without saying that an extension changed hands', async () => {
    const { store, accounts, send, changes } = setup()
    await send('created', 'alice', { extension: '201' })
    await accounts.apply('b2b.member.updated', { organizationId: 'acme', username: 'alice.martin', uuid: 'uuid-alice' })
    expect(await store.getMappingByUser('acme', 'uuid-alice')).toMatchObject({ extension: '201', displayName: 'alice.martin' })
    expect(changes).toEqual([['acme', ['201']], ['acme', []]])
  })

  it('names a member as the platform does, by their username only when it gives no name', async () => {
    const { store, send, changes } = setup()
    const nameOf = async () => (await store.getMappingByUser('acme', 'uuid-alice'))?.displayName
    await send('created', 'alice', { extension: '201', displayName: 'Alice Martin' })
    expect(await nameOf()).toBe('Alice Martin')
    await send('updated', 'alice', { workPhone: '+33199000101' })
    expect(await nameOf()).toBe('Alice Martin')
    expect(await send('updated', 'alice', { displayName: 'Alice Durand' })).toBe('applied')
    expect(await nameOf()).toBe('Alice Durand')
    await send('updated', 'alice', { displayName: '' })
    expect(await nameOf()).toBe('alice')
    expect(changes).toEqual([['acme', ['201']], ['acme', []], ['acme', []]])
  })

  it('takes the extension of a deleted member back when the event is given again after a failure', async () => {
    const { store, send, extensionOf, changes } = setup()
    await send('created', 'alice', { extension: '201' })
    vi.spyOn(store, 'applyMappings').mockRejectedValueOnce(new Error('connection lost'))
    await expect(send('deleted', 'alice')).rejects.toThrow('connection lost')
    expect(await extensionOf('alice')).toBe('201')
    await send('deleted', 'alice')
    expect(await extensionOf('alice')).toBeUndefined()
    expect(changes.at(-1)).toEqual(['acme', ['201']])
  })

  describe('with events out of order', () => {
    const at = (minute: number) => ({ timestamp: `2026-12-23T09:0${minute}:00.000Z` })

    it('leaves the newest extension, whatever comes after it', async () => {
      const { send, extensionOf } = setup()
      await send('created', 'alice', { extension: '201', ...at(0) })
      await send('updated', 'alice', { extension: '203', ...at(2) })
      expect(await send('updated', 'alice', { extension: '202', ...at(1) })).toBe('unchanged')
      expect(await extensionOf('alice')).toBe('203')
    })

    it('dates the extension and the work number apart: both removed are two messages', async () => {
      const { store, send, extensionOf } = setup()
      await send('created', 'alice', { extension: '201', workPhone: '+33199000101', ...at(0) })
      await send('updated', 'alice', { workPhone: '', ...at(2) })
      await send('updated', 'alice', { extension: '', ...at(1) })
      expect(await extensionOf('alice')).toBeUndefined()
      const record = await store.getOperatorState('acme', 'member:uuid-alice')
      expect(record).not.toHaveProperty('extension')
      expect(record).not.toHaveProperty('workPhone')
    })

    it('keeps the newest email and workplace, which any event says and no silence removes', async () => {
      const { store, send } = setup()
      await send('created', 'alice', { email: 'alice@acme.test', ...at(0) })
      await send('enabled', 'alice', { email: 'alice.martin@acme.test', workspaceUrl: 'alice.workplace.test', ...at(2) })
      await send('updated', 'alice', { email: 'old@acme.test', workspaceUrl: 'old.workplace.test', ...at(1) })
      await send('updated', 'alice', { displayName: 'Alice Martin', ...at(3) })
      expect(await store.getOperatorState('acme', 'member:uuid-alice')).toMatchObject({ email: 'alice.martin@acme.test', workspaceUrl: 'alice.workplace.test' })
    })

    it('gives nothing back to a deleted member, and keeps nothing that names them', async () => {
      const { store, accounts, send, extensionOf } = setup()
      await send('created', 'alice', { extension: '201', workPhone: '+33199000101', displayName: 'Alice Martin', email: 'alice@acme.test', workspaceUrl: 'alice.workplace.test', ...at(0) })
      await send('deleted', 'alice', at(2))
      await send('created', 'alice', { extension: '201', ...at(0) })
      await send('updated', 'alice', { extension: '202', ...at(1) })
      expect(await extensionOf('alice')).toBeUndefined()
      expect(await accounts.lists('acme', 'uuid-alice')).toBe(false)
      const deletedAt = Date.parse(at(2).timestamp)
      expect(await store.getOperatorState('acme', 'member:uuid-alice')).toEqual({ deleted: true, at: { account: deletedAt, username: deletedAt, email: deletedAt, workspaceUrl: deletedAt, displayName: deletedAt, extension: deletedAt, workPhone: deletedAt } })
    })

    it('knows a deletion that comes before the creation', async () => {
      const { send, extensionOf } = setup()
      await send('deleted', 'alice', at(1))
      await send('created', 'alice', { extension: '201', ...at(0) })
      expect(await extensionOf('alice')).toBeUndefined()
    })

    it('takes back a member created again after their deletion, and not what was said before it', async () => {
      const { accounts, send, extensionOf } = setup()
      await send('created', 'alice', { extension: '201', ...at(0) })
      await send('deleted', 'alice', at(2))
      await send('created', 'alice', at(3))
      await send('updated', 'alice', { extension: '202', ...at(1) })
      await send('deleted', 'alice', at(2))
      expect(await accounts.lists('acme', 'uuid-alice')).toBe(true)
      expect(await extensionOf('alice')).toBeUndefined()
      await send('updated', 'alice', { extension: '203', ...at(4) })
      expect(await extensionOf('alice')).toBe('203')
    })

    it('takes back a deleted member only when they are created again, not on a later update or enabling', async () => {
      const { accounts, send, extensionOf } = setup()
      await send('created', 'alice', { extension: '201', ...at(0) })
      await send('deleted', 'alice', at(1))
      await send('updated', 'alice', { extension: '202', ...at(2) })
      await send('enabled', 'alice', at(3))
      expect(await extensionOf('alice')).toBeUndefined()
      expect(await accounts.lists('acme', 'uuid-alice')).toBe(false)
      await send('created', 'alice', { extension: '203', ...at(4) })
      expect(await extensionOf('alice')).toBe('203')
    })

    it('counts a message without a valid time as the oldest, and says so', async () => {
      const { store, send, extensionOf } = setup()
      const warn = vi.fn()
      const accounts = new MemberAccounts({ store, reserved: async () => [], log: { warn, error: vi.fn() } })
      await send('created', 'alice', { extension: '201', ...at(0) })
      for (const timestamp of [undefined, 'yesterday'])
        expect(await accounts.apply('b2b.member.updated', { organizationId: 'acme', uuid: 'uuid-alice', extension: '202', timestamp })).toBe('unchanged')
      expect(await extensionOf('alice')).toBe('201')
      expect(warn).toHaveBeenCalledTimes(2)
    })

    it('takes the phone from a member disabled or deleted by a message without a valid time, and follows what is said later', async () => {
      const { accounts, send, extensionOf } = setup()
      await send('created', 'alice', { extension: '201', ...at(0) })
      await send('updated', 'alice', { extension: '202', ...at(1) })
      expect(await send('disabled', 'alice', { timestamp: 'yesterday' })).toBe('applied')
      expect(await extensionOf('alice')).toBeUndefined()
      await send('enabled', 'alice', at(2))
      expect(await extensionOf('alice')).toBe('202')
      await send('deleted', 'alice')
      expect([await extensionOf('alice'), await accounts.lists('acme', 'uuid-alice')]).toEqual([undefined, false])
    })

    it('counts a message dated after now as said now: what is said later is followed', async () => {
      const { store, send, extensionOf } = setup()
      const warn = vi.fn()
      const accounts = new MemberAccounts({ store, reserved: async () => [], now: () => new Date('2026-12-23T10:00:00.000Z'), log: { warn, error: vi.fn() } })
      await send('created', 'alice', { extension: '201', ...at(0) })
      const later = (event: string, timestamp: string) => accounts.apply(`b2b.member.${event}`, { organizationId: 'acme', uuid: 'uuid-alice', timestamp })
      expect(await later('disabled', '2027-01-01T00:00:00.000Z')).toBe('applied')
      expect(await extensionOf('alice')).toBeUndefined()
      // A clock a few seconds ahead is no date in the future.
      expect(await later('enabled', '2026-12-23T10:00:20.000Z')).toBe('applied')
      expect(await extensionOf('alice')).toBe('201')
      expect(warn).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(warn.mock.calls)).not.toContain('uuid-alice')
    })

    it('leaves a disabled member without a phone when the enabling before it comes late', async () => {
      const { send, extensionOf } = setup()
      await send('created', 'alice', { extension: '201', ...at(0) })
      await send('disabled', 'alice', at(2))
      await send('enabled', 'alice', at(1))
      expect(await extensionOf('alice')).toBeUndefined()
    })
  })

  it('tells the store that a deleted member left, even one who had no extension any more', async () => {
    const { store, send } = setup()
    const applyMappings = vi.spyOn(store, 'applyMappings')
    await send('created', 'alice', { extension: '201' })
    await send('disabled', 'alice')
    await send('deleted', 'alice')
    expect(applyMappings).toHaveBeenLastCalledWith('acme', { remove: [{ userId: 'uuid-alice', left: true }], write: [] })
  })

  it('removes the browser subscriptions of a deleted member at once, not those of a disabled one, a colleague or another organisation', async () => {
    const { store, send } = setup()
    const of = async (...who: [string, string][]) => (await Promise.all(who.map(([tenantId, userId]) => store.listPushSubscriptions(tenantId, userId)))).flat().map(s => s.endpoint)
    const everyone: [string, string][] = [['acme', 'uuid-alice'], ['acme', 'uuid-bob'], ['globex', 'uuid-alice']]
    for (const [tenantId, userId] of everyone) await store.savePushSubscription({ tenantId, userId, endpoint: `https://push.example.test/${tenantId}/${userId}`, p256dh: 'BKey', auth: 'secret', createdAt: '2026-12-23T09:00:00.000Z' })
    await store.savePushSubscription({ tenantId: 'acme', userId: 'uuid-alice', endpoint: 'https://push.example.test/second', p256dh: 'BKey', auth: 'secret', createdAt: '2026-12-23T09:01:00.000Z' })
    await send('created', 'alice', { extension: '201' })
    await send('disabled', 'alice')
    expect(await of(...everyone)).toHaveLength(4)
    await send('deleted', 'alice')
    expect(await of(...everyone)).toEqual(['https://push.example.test/acme/uuid-bob', 'https://push.example.test/globex/uuid-alice'])
  })

  it('warns of an extension given where no provider serves the organisation', async () => {
    const warn = vi.fn()
    const accounts = new MemberAccounts({ store: new MemoryStore(), reserved: async () => [], serves: t => t === 'acme', log: { warn, error: vi.fn() } })
    for (const organizationId of ['acme', 'globex']) await accounts.apply('b2b.member.created', { organizationId, username: 'alice', uuid: 'uuid-alice', extension: '201', timestamp: '2026-12-23T09:00:00.000Z' })
    expect(warn.mock.calls.map(([o]) => (o as { tenantId: string }).tenantId)).toEqual(['globex'])
  })

  it('keeps organisations apart', async () => {
    const { store, accounts } = setup()
    for (const organizationId of ['acme', 'globex']) await accounts.apply('b2b.member.created', { organizationId, username: 'alice', uuid: 'uuid-alice', extension: '201' })
    await accounts.apply('b2b.member.deleted', { organizationId: 'globex', username: 'alice', uuid: 'uuid-alice' })
    expect(await store.getMappingByUser('acme', 'uuid-alice')).toMatchObject({ extension: '201' })
    expect(await store.getMappingByUser('globex', 'uuid-alice')).toBeNull()
  })

  it('ignores the events it does not know and the messages that name nobody', async () => {
    const { accounts } = setup()
    expect(await accounts.apply('b2b.member.role.changed', { organizationId: 'acme', uuid: 'uuid-alice' })).toBe('ignored')
    for (const message of [undefined, 'x', {}, { organizationId: 'acme' }, { organizationId: 'acme', uuid: '' }, { organizationId: 1, uuid: 'uuid-alice' }])
      expect(await accounts.apply('b2b.member.created', message)).toBe('ignored')
  })

  it('waits for its turn in the organisation, so that no group takes the number between its check and its write', async () => {
    const groups: string[] = []
    const { accounts, send, extensionOf } = setup(groups)
    accounts.useTurns(async (tenantId, run) => {
      expect(tenantId).toBe('acme')
      groups.push('201')
      return run()
    })
    expect(await send('created', 'alice', { extension: '201' })).toBe('refused')
    expect(await extensionOf('alice')).toBeUndefined()
  })
})

describe('consumeMemberEvents', () => {
  const settled = () => new Promise(resolve => setTimeout(resolve, 10))
  const fakeClient = (failures: number) => {
    const subscriptions: Parameters<PlatformQueueClient['subscribe']>[] = []
    let attempts = 0
    const client: PlatformQueueClient = {
      init: async () => {
        if (attempts++ < failures) throw new Error('unreachable')
      },
      subscribe: async (...args) => void subscriptions.push(args),
      close: async () => undefined
    }
    return { client, subscriptions, attempts: () => attempts }
  }

  it('applies each message by its routing key, one at a time, and never gives one up', async () => {
    const { accounts, extensionOf } = setup()
    const { client, subscriptions } = fakeClient(0)
    consumeMemberEvents(client, accounts)
    await settled()
    const [exchange, routingKey, , handler, options] = subscriptions[0]!
    expect([exchange, routingKey]).toEqual(['b2b', 'b2b.member.*'])
    expect(options).toMatchObject({ concurrency: 1, maxRetries: Infinity, queueArguments: { 'x-single-active-consumer': true } })
    await handler({ organizationId: 'acme', username: 'alice', uuid: 'uuid-alice', extension: '201' }, { exchange, routingKey: 'b2b.member.created', headers: {} })
    expect(await extensionOf('alice')).toBe('201')
  })

  it('sets aside a message whose values the database refuses, and only that one', async () => {
    const { store, accounts } = setup()
    const { client, subscriptions } = fakeClient(0)
    consumeMemberEvents(client, accounts)
    await settled()
    const [exchange, , , handler] = subscriptions[0]!
    const give = () => handler({ organizationId: 'acme', uuid: 'uuid-alice', extension: '201' }, { exchange, routingKey: 'b2b.member.created', headers: {} })
    vi.spyOn(store, 'putOperatorState')
      .mockRejectedValueOnce(Object.assign(new Error('unsupported Unicode escape sequence'), { code: '22P05' }))
      .mockRejectedValueOnce(Object.assign(new Error('terminating connection'), { code: '57P01' }))
    await expect(give()).rejects.toBeInstanceOf(DeadLetterError)
    await expect(give()).rejects.not.toBeInstanceOf(DeadLetterError)
  })

  it('tries again when RabbitMQ is not there at the start', async () => {
    const { client, subscriptions } = fakeClient(2)
    consumeMemberEvents(client, setup().accounts, { retryMs: 1 })
    await settled()
    expect(subscriptions).toHaveLength(1)
  })

  it('stops trying once closed', async () => {
    const { client, subscriptions, attempts } = fakeClient(Infinity)
    const consumer = consumeMemberEvents(client, setup().accounts, { retryMs: 5 })
    await consumer.close()
    const made = attempts()
    await settled()
    expect(attempts()).toBe(made)
    expect(subscriptions).toHaveLength(0)
  })
})
