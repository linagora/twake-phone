import '../test/own-database.mjs'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { ERASURE_START, MemberErasure, memberErasureDaysOf } from './member-erasure.js'
import { MEMBER, MemberAccounts } from './member-events.js'
import { ORGANISATION } from './organisation-phones.js'
import { MemoryStore } from './store/memory.js'
import { PgStore } from './store/pg.js'
import type { Store } from './store/types.js'

const DAY = 86_400_000
// In the past with everything the tests date after it: an event dated after now is counted as said now.
const T0 = Date.parse('2026-01-01T00:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()

const stores: [string, () => Promise<Store>][] = [['memory', async () => new MemoryStore()]]
if (process.env.TEST_DATABASE_URL)
  stores.push(['PostgreSQL', async () => {
    const store = new PgStore(process.env.TEST_DATABASE_URL!)
    await store.migrate()
    return store
  }])

/** An organisation of its own for each test, with alice and bob, who called each other, and what each of them keeps. */
const setup = async (open: () => Promise<Store>, days = 30) => {
  const store = await open()
  const tenantId = `org-${randomUUID()}`
  const clock = { now: T0 }
  const accounts = new MemberAccounts({ store, reserved: async () => [], serves: () => true })
  const said = (event: string, uuid: string, at: number, fields: object = {}) => accounts.apply(`b2b.member.${event}`, { organizationId: tenantId, uuid, timestamp: iso(at), ...fields })
  const open_: string[] = []
  const hooks: { beforeErasing?: () => Promise<unknown> } = {}
  const erasure = new MemberErasure({
    store,
    days,
    batch: 1000,
    now: () => clock.now,
    openRooms: async (_, rooms) => {
      await hooks.beforeErasing?.()
      return new Set(rooms.filter(r => open_.includes(r)))
    }
  })
  for (const [userId, extension, other] of [['alice', '101', '102'], ['bob', '102', '101']] as const) {
    await said('created', userId, T0 - 100 * DAY, { extension })
    await store.addHistory({ tenantId, userId, callId: 'call-1', direction: userId === 'alice' ? 'outbound' : 'inbound', remoteNumber: other, startedAt: iso(T0 - 50 * DAY), durationSec: 12, state: 'ended', answered: true })
    await store.setUserPresence({ tenantId, userId, status: 'dnd', since: iso(T0 - 40 * DAY), message: 'Away' })
    await store.setSipSecret(tenantId, userId, 'enc')
    await store.claimConference({ tenantId, meetingId: `room-${tenantId}-${userId}`, ownerUserId: userId, createdAt: iso(T0 - 40 * DAY) })
  }
  const keeps = async (userId: string) => ({
    history: (await store.listHistory(tenantId, userId)).items.length,
    status: (await store.getUserPresence(tenantId, userId)) ? 1 : 0,
    secret: (await store.getSipSecret(tenantId, userId)) ? 1 : 0,
    rooms: (await store.listConferences(tenantId, userId)).length
  })
  const record = async (userId: string) => (await store.getOperatorState(tenantId, `${MEMBER}${userId}`)) as { deleted?: boolean; erased?: number }
  return { store, tenantId, clock, said, erasure, keeps, record, hooks, underWay: open_ }
}
const ALL = { history: 1, status: 1, secret: 1, rooms: 1 }
const NOTHING = { history: 0, status: 0, secret: 0, rooms: 0 }

describe.each(stores)('what a deleted member left (%s)', (_, open) => {
  it('is erased once the delay has passed since their deletion, and not before; what the others keep stays', async () => {
    const { clock, said, erasure, keeps, record } = await setup(open)
    await erasure.round()
    clock.now = T0 + DAY
    await said('deleted', 'alice', clock.now)
    clock.now = T0 + 30 * DAY
    expect(await erasure.round()).toBe(0)
    expect(await keeps('alice')).toEqual(ALL)
    clock.now = T0 + 31 * DAY
    expect(await erasure.round()).toBe(1)
    expect(await keeps('alice')).toEqual(NOTHING)
    expect(await keeps('bob')).toEqual(ALL)
    expect(await record('alice')).toMatchObject({ deleted: true, erased: T0 + DAY })
    expect(await erasure.round()).toBe(0)
  })

  it('counts from the first round of this version, never from a deletion older than it', async () => {
    const { store, tenantId, clock, said, erasure, keeps } = await setup(open)
    await said('deleted', 'alice', T0 - 90 * DAY)
    expect(await erasure.round()).toBe(0)
    expect(await store.getOperatorState(tenantId, ERASURE_START)).toEqual({ at: T0 })
    clock.now = T0 + 30 * DAY - 1
    expect(await erasure.round()).toBe(0)
    clock.now = T0 + 30 * DAY
    expect(await erasure.round()).toBe(1)
    expect(await keeps('alice')).toEqual(NOTHING)
  })

  it('keeps everything of a disabled member, and of one who came back within the delay, whose count starts again at their next deletion', async () => {
    const { clock, said, erasure, keeps } = await setup(open)
    await erasure.round()
    await said('disabled', 'bob', T0 + DAY)
    await said('deleted', 'alice', T0 + DAY)
    await said('created', 'alice', T0 + 10 * DAY, { extension: '101' })
    clock.now = T0 + 60 * DAY
    expect(await erasure.round()).toBe(0)
    expect([await keeps('alice'), await keeps('bob')]).toEqual([ALL, ALL])
    await said('deleted', 'alice', T0 + 60 * DAY)
    clock.now = T0 + 90 * DAY
    expect(await erasure.round()).toBe(1)
    expect(await keeps('alice')).toEqual(NOTHING)
  })

  it('erases nothing of a member who comes back while the round is at them', async () => {
    const { clock, said, erasure, keeps, record, hooks } = await setup(open)
    await erasure.round()
    await said('deleted', 'alice', T0 + DAY)
    clock.now = T0 + 40 * DAY
    hooks.beforeErasing = () => said('created', 'alice', T0 + 39 * DAY, { extension: '101' })
    expect(await erasure.round()).toBe(0)
    expect(await keeps('alice')).toEqual(ALL)
    expect(await record('alice')).not.toHaveProperty('erased')
  })

  it('leaves a room under way for a later round, and is not marked done until it is gone', async () => {
    const { tenantId, clock, said, erasure, keeps, record, underWay } = await setup(open)
    await erasure.round()
    await said('deleted', 'alice', T0 + DAY)
    clock.now = T0 + 40 * DAY
    underWay.push(`room-${tenantId}-alice`)
    expect(await erasure.round()).toBe(1)
    expect(await keeps('alice')).toEqual({ ...NOTHING, rooms: 1 })
    expect(await record('alice')).not.toHaveProperty('erased')
    underWay.length = 0
    expect(await erasure.round()).toBe(1)
    expect(await keeps('alice')).toEqual(NOTHING)
    expect(await record('alice')).toMatchObject({ erased: T0 + DAY })
  })

  it('goes on at the next round with the members a round that stopped did not reach', async () => {
    const { clock, said, erasure, keeps, hooks } = await setup(open)
    await erasure.round()
    await said('deleted', 'alice', T0 + DAY)
    await said('deleted', 'bob', T0 + 2 * DAY)
    clock.now = T0 + 40 * DAY
    let asked = 0
    hooks.beforeErasing = async () => {
      if (++asked === 2) throw new Error('the conference server does not answer')
    }
    expect(await erasure.round()).toBe(1)
    expect([await keeps('alice'), await keeps('bob')]).toEqual([NOTHING, ALL])
    delete hooks.beforeErasing
    expect(await erasure.round()).toBe(1)
    expect(await keeps('bob')).toEqual(NOTHING)
  })

  it('counts the members of a deleted organisation from its deletion, and erases nothing of a suspended one', async () => {
    const { store, tenantId, clock, erasure, keeps } = await setup(open)
    await erasure.round()
    await store.putOperatorState(tenantId, ORGANISATION, { seats: 0, at: T0 + DAY, deleted: false })
    clock.now = T0 + 60 * DAY
    expect(await erasure.round()).toBe(0)
    await store.putOperatorState(tenantId, ORGANISATION, { seats: 0, at: T0 + 60 * DAY, deleted: true })
    clock.now = T0 + 90 * DAY - 1
    expect(await erasure.round()).toBe(0)
    clock.now = T0 + 90 * DAY
    expect(await erasure.round()).toBe(2)
    expect([await keeps('alice'), await keeps('bob')]).toEqual([NOTHING, NOTHING])
  })

  it('erases at the next round with a delay of 0, and a few members a round', async () => {
    const { store, clock, said, keeps } = await setup(open, 0)
    const erasure = new MemberErasure({ store, days: 0, batch: 1, now: () => clock.now })
    // A round takes the oldest of the whole database, which the tests share: these two tests date theirs before
    // everybody else's, each at its own dates, and leave nobody to erase behind them.
    await said('deleted', 'alice', T0 - 5 * DAY)
    await said('deleted', 'bob', T0 - 6 * DAY)
    expect(await erasure.round()).toBe(1)
    expect([await keeps('alice'), await keeps('bob')]).toEqual([ALL, NOTHING])
    expect(await erasure.round()).toBe(1)
    expect(await keeps('alice')).toEqual(NOTHING)
  })

  it('tries the others before a member a round could not finish, whose room never ends', async () => {
    const { store, tenantId, clock, said, keeps } = await setup(open, 0)
    const erasure = new MemberErasure({ store, days: 0, batch: 1, now: () => clock.now, openRooms: async () => new Set([`room-${tenantId}-alice`]) })
    await said('deleted', 'alice', T0 - 4 * DAY)
    await said('deleted', 'bob', T0 - 3 * DAY)
    await erasure.round()
    expect([await keeps('alice'), await keeps('bob')]).toEqual([{ ...NOTHING, rooms: 1 }, ALL])
    await erasure.round()
    expect(await keeps('bob')).toEqual(NOTHING)
    // Nobody else is due: the one who waits is tried again.
    expect(await erasure.round()).toBe(1)
    await new MemberErasure({ store, days: 0, batch: 1, now: () => clock.now }).round()
    expect(await keeps('alice')).toEqual(NOTHING)
  })
})

describe('MEMBER_ERASURE_DAYS', () => {
  it('is 30 days without a value, takes 0, and refuses what is not a whole number', () => {
    expect(memberErasureDaysOf({})).toBe(30)
    expect(['', '0', '90'].map(v => memberErasureDaysOf({ MEMBER_ERASURE_DAYS: v }))).toEqual([30, 0, 90])
    for (const bad of ['30.5', '-1', 'never', '3 0', '1e2']) expect(() => memberErasureDaysOf({ MEMBER_ERASURE_DAYS: bad }), bad).toThrow(/whole number/)
  })
})
