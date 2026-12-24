import { describe, expect, it } from 'vitest'
import { MemberAccounts } from './member-events.js'
import { MemberNames } from './member-names.js'
import { MemoryStore } from './store/memory.js'

const WORK = '+33199000101'

const setup = () => {
  const store = new MemoryStore()
  const accounts = new MemberAccounts({ store, reserved: async () => [] })
  const member = (event: string, username: string, fields: object = {}, organizationId = 'acme') => accounts.apply(`b2b.member.${event}`, { organizationId, username, uuid: `uuid-${username}`, ...fields })
  const names = async (...numbers: (string | undefined)[]) => Object.fromEntries([...(await new MemberNames(store).of('acme', numbers))].map(([number, { name }]) => [number, name]))
  return { store, member, names }
}

describe('MemberNames', () => {
  it('reads an organisation once for the numbers asked together, again later, and at once after a failed read', async () => {
    const { store, member } = setup()
    await member('created', 'alice', { displayName: 'Alice Martin', workPhone: WORK })
    const list = store.listOperatorState.bind(store)
    let reads = 0
    let down = true
    store.listOperatorState = async (tenantId, prefix) => {
      reads++
      if (down) throw new Error('down')
      return list(tenantId, prefix)
    }
    let now = 0
    const names = new MemberNames(store, () => now)
    const alice = new Map([[WORK, { name: 'Alice Martin' }]])
    await expect(names.of('acme', [WORK])).rejects.toThrow('down')
    down = false
    expect(await Promise.all([names.of('acme', [WORK]), names.of('acme', [WORK])])).toEqual([alice, alice])
    expect(reads).toBe(2)
    await member('updated', 'alice', { displayName: 'Alice Durand' })
    now = 10_000
    expect(await names.of('acme', [WORK])).toEqual(new Map([[WORK, { name: 'Alice Durand' }]]))
  })

  it('names a colleague by their extension and by their work number', async () => {
    const { member, names } = setup()
    await member('created', 'alice', { displayName: 'Alice Martin', extension: '201', workPhone: WORK })
    expect(await names('201', WORK, '202', '+33199000199')).toEqual({ '201': 'Alice Martin', [WORK]: 'Alice Martin' })
  })

  it('finds a work number however the call wrote it, and answers under what was asked', async () => {
    const { member, names } = setup()
    await member('created', 'alice', { displayName: 'Alice Martin', workPhone: WORK })
    expect(await names('0199000101', '0033199000101')).toEqual({ '0199000101': 'Alice Martin', '0033199000101': 'Alice Martin' })
  })

  it('names a member who has a work number and no extension', async () => {
    const { member, names } = setup()
    await member('created', 'alice', { displayName: 'Alice Martin', workPhone: WORK })
    expect(await names(WORK)).toEqual({ [WORK]: 'Alice Martin' })
  })

  it('names a member who has no display name by their username', async () => {
    const { member, names } = setup()
    await member('created', 'alice', { extension: '201', workPhone: WORK })
    expect(await names('201', WORK)).toEqual({ '201': 'alice', [WORK]: 'alice' })
  })

  it('names nobody for a number two members have, even when only one has a name', async () => {
    const { member, names, store } = setup()
    await member('created', 'alice', { displayName: 'Alice Martin', workPhone: WORK })
    await member('created', 'bob', { displayName: 'Bob Durand', workPhone: WORK })
    expect(await names(WORK)).toEqual({})
    await store.putOperatorState('acme', 'member:uuid-bob', { workPhone: WORK })
    expect(await names(WORK)).toEqual({})
  })

  it('leaves out the members deleted or disabled', async () => {
    const { member, names } = setup()
    await member('created', 'alice', { displayName: 'Alice Martin', extension: '201', workPhone: WORK })
    await member('disabled', 'alice')
    expect(await names('201', WORK)).toEqual({})
    await member('created', 'bob', { displayName: 'Bob Durand', workPhone: WORK })
    expect(await names(WORK)).toEqual({ [WORK]: 'Bob Durand' })
    await member('deleted', 'bob')
    expect(await names(WORK)).toEqual({})
  })

  it('never names someone of another organisation', async () => {
    const { member, names } = setup()
    await member('created', 'carol', { displayName: 'Carol Petit', extension: '201', workPhone: WORK }, 'other')
    expect(await names('201', WORK)).toEqual({})
  })

  it('names nobody for a hidden or absent number', async () => {
    const { member, names } = setup()
    await member('created', 'alice', { displayName: 'Alice Martin', extension: '201' })
    expect(await names('anonymous', undefined, '')).toEqual({})
  })

  it('gives the email of a colleague and the picture of their workplace', async () => {
    const { store, member } = setup()
    const alice = { name: 'Alice Martin', extension: '201', email: 'alice@acme.test', avatarUrl: 'https://alice.workplace.test/public/avatar?fallback=404' }
    await member('created', 'alice', { displayName: 'Alice Martin', extension: '201', workPhone: WORK, email: 'Alice@Acme.test' })
    await member('updated', 'alice', { workspaceUrl: 'alice.workplace.test' })
    expect(await new MemberNames(store).of('acme', ['201', WORK])).toEqual(new Map([['201', alice], [WORK, alice]]))
  })

  it.each(['alice', 'evil.test/x?', 'user@evil.test', 'https://alice.workplace.test', 'evil.test:8080'])('makes no picture from %s, which is not the address of a workplace', async workspaceUrl => {
    const { store, member } = setup()
    await member('created', 'alice', { displayName: 'Alice Martin', extension: '201', workspaceUrl })
    expect((await new MemberNames(store).of('acme', ['201'])).get('201')).toEqual({ name: 'Alice Martin', extension: '201' })
  })

  it('gives the extension a colleague really has, not the one they were refused', async () => {
    const { store, member } = setup()
    await member('created', 'alice', { displayName: 'Alice Martin', extension: '201' })
    await member('created', 'bob', { displayName: 'Bob Durand', extension: '201', workPhone: WORK })
    expect((await new MemberNames(store).of('acme', [WORK])).get(WORK)).toEqual({ name: 'Bob Durand' })
  })

  it('finds a colleague by their email, with the extension they really have', async () => {
    const { store, member } = setup()
    await member('created', 'alice', { displayName: 'Alice Martin', extension: '201', email: 'alice@acme.test' })
    await member('created', 'bob', { displayName: 'Bob Durand', extension: '201', email: 'bob@acme.test' })
    await member('created', 'carol', { email: 'carol@other.test', extension: '202' }, 'other')
    await member('created', 'dan', { email: 'dan@acme.test', extension: '203' })
    await member('disabled', 'dan')
    const byEmail = await new MemberNames(store).byEmail('acme')
    expect(byEmail).toEqual(
      new Map([
        ['alice@acme.test', { name: 'Alice Martin', email: 'alice@acme.test', extension: '201' }],
        ['bob@acme.test', { name: 'Bob Durand', email: 'bob@acme.test' }]
      ])
    )
  })

  it('finds nobody by an email two members have, and gives no username for a name', async () => {
    const { store, member } = setup()
    await member('created', 'alice', { displayName: 'Alice Martin', extension: '201', email: 'team@acme.test' })
    await member('created', 'bob', { displayName: 'Bob Durand', extension: '202', email: 'Team@acme.test' })
    await member('created', 'pdupont42', { extension: '203', email: 'paul@acme.test' })
    const byEmail = await new MemberNames(store).byEmail('acme')
    expect(byEmail.get('team@acme.test')).toBeUndefined()
    expect(byEmail.get('paul@acme.test')).toEqual({ email: 'paul@acme.test', extension: '203' })
  })
})
