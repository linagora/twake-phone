import '../test/own-database.mjs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TelephonyEvent } from '@twake/telephony-types'
import { EventBus, PgEventBus } from './events.js'

const ringing = (id: string): TelephonyEvent => ({ type: 'call.ringing', timestamp: '2026-12-16T10:00:00.000Z', payload: { call: { id } } }) as unknown as TelephonyEvent
const ids = (events: TelephonyEvent[]) => events.map(e => (e.payload as unknown as { call: { id: string } }).call.id)

describe('EventBus, in this process', () => {
  it('tells a subscriber of a tenant and user, and no other user, and no other tenant with the same user id', () => {
    const bus = new EventBus()
    const mine: TelephonyEvent[] = []
    const other: TelephonyEvent[] = []
    bus.subscribe('A', 'alice', e => mine.push(e))
    bus.subscribe('B', 'alice', e => other.push(e))
    bus.publish('A', 'alice', ringing('c1'))
    expect(ids(mine)).toEqual(['c1'])
    expect(other).toEqual([])
  })
})

// Two Gateways ("replicas") on the same PostgreSQL: runs when TEST_DATABASE_URL points to a disposable database.
describe.skipIf(!process.env.TEST_DATABASE_URL)('PgEventBus, two replicas on one database', () => {
  const open: { close(): Promise<void> }[] = []
  afterEach(async () => {
    await Promise.all(open.splice(0).map(b => b.close()))
  })
  const replica = async () => {
    const bus = new PgEventBus(process.env.TEST_DATABASE_URL!)
    await bus.start()
    open.push(bus)
    return bus
  }
  const heard = async (bus: EventBus, tenant: string, user: string) => {
    const got: TelephonyEvent[] = []
    bus.subscribe(tenant, user, e => got.push(e))
    return got
  }
  const arrived = (got: TelephonyEvent[], n: number) => vi.waitFor(() => expect(got).toHaveLength(n), { timeout: 5_000 })

  it('tells a person of a call that rings on another replica: published on A, heard on B', async () => {
    const a = await replica()
    const b = await replica()
    const got = await heard(b, 'acme', 'alice')
    a.publish('acme', 'alice', ringing('c1'))
    await arrived(got, 1)
    expect(got[0]).toEqual(ringing('c1'))
  })

  it('tells a screen on the replica that published it, once', async () => {
    const a = await replica()
    await replica()
    const got = await heard(a, 'acme', 'alice')
    a.publish('acme', 'alice', ringing('c1'))
    a.publish('acme', 'alice', ringing('c2'))
    await arrived(got, 2)
    await new Promise(r => setTimeout(r, 200))
    expect(ids(got)).toEqual(['c1', 'c2'])
  })

  it('tells that user of that tenant only: not another user, not the same user id of another tenant', async () => {
    const a = await replica()
    const b = await replica()
    const alice = await heard(b, 'acme', 'alice')
    const bob = await heard(b, 'acme', 'bob')
    const aliceOfOther = await heard(b, 'other', 'alice')
    const aliceHere = await heard(a, 'other', 'alice')
    a.publish('acme', 'alice', ringing('c1'))
    // What is sent after is heard after: when the last one arrived, the first one would have.
    a.publish('acme', 'alice', ringing('c2'))
    await arrived(alice, 2)
    await new Promise(r => setTimeout(r, 200))
    expect([bob, aliceOfOther, aliceHere]).toEqual([[], [], []])
  })

  it('keeps tenants apart even for a tenant id built to look like a user key', async () => {
    const a = await replica()
    const b = await replica()
    const tricky = await heard(b, 'acme\u0000alice', 'x')
    const real = await heard(b, 'acme', 'alice\u0000x')
    a.publish('acme', 'alice', ringing('c1'))
    a.publish('acme', 'alice', ringing('c2'))
    await new Promise(r => setTimeout(r, 300))
    expect([tricky, real]).toEqual([[], []])
  })

  it('tells nobody once the subscriber unsubscribed', async () => {
    const a = await replica()
    const b = await replica()
    const got: TelephonyEvent[] = []
    const stop = b.subscribe('acme', 'alice', e => got.push(e))
    stop()
    a.publish('acme', 'alice', ringing('c1'))
    await new Promise(r => setTimeout(r, 300))
    expect(got).toEqual([])
  })

  it("tells the whole tenant of a presence change on another replica, and not another tenant's", async () => {
    const a = await replica()
    const b = await replica()
    const mine: TelephonyEvent[] = []
    const other: TelephonyEvent[] = []
    b.subscribeTenant('acme', e => mine.push(e))
    b.subscribeTenant('other', e => other.push(e))
    a.broadcast('acme', ringing('p1'))
    await arrived(mine, 1)
    await new Promise(r => setTimeout(r, 200))
    expect(other).toEqual([])
  })

  it('carries an event larger than a NOTIFY payload allows (8000 bytes)', async () => {
    const a = await replica()
    const b = await replica()
    const got = await heard(b, 'acme', 'alice')
    const big = { ...ringing('c1'), payload: { call: { id: 'c1' }, text: 'x'.repeat(20_000) } } as unknown as TelephonyEvent
    a.publish('acme', 'alice', big)
    await arrived(got, 1)
    expect(got[0]).toEqual(big)
  })

  describe('listening: a screen open on any replica', () => {
    it('is true on A while a socket is open on B, and false after it closes', async () => {
      const a = await replica()
      const b = await replica()
      expect(await a.listening('acme', 'alice')).toBe(false)
      const stop = b.subscribe('acme', 'alice', () => {})
      await vi.waitFor(async () => expect(await a.listening('acme', 'alice')).toBe(true), { timeout: 5_000 })
      expect(await b.listening('acme', 'alice')).toBe(true)
      stop()
      await vi.waitFor(async () => expect(await a.listening('acme', 'alice')).toBe(false), { timeout: 20_000, interval: 100 })
    }, 30_000)

    it('is about that person of that tenant only', async () => {
      const a = await replica()
      const b = await replica()
      b.subscribe('acme', 'alice', () => {})
      await vi.waitFor(async () => expect(await a.listening('acme', 'alice')).toBe(true), { timeout: 5_000 })
      expect(await a.listening('acme', 'bob')).toBe(false)
      expect(await a.listening('other', 'alice')).toBe(false)
    })

    it('stays true while one of two sockets of the person is open', async () => {
      const a = await replica()
      const b = await replica()
      const first = a.subscribe('acme', 'alice', () => {})
      b.subscribe('acme', 'alice', () => {})
      await vi.waitFor(async () => expect(await a.listening('acme', 'alice')).toBe(true), { timeout: 5_000 })
      first()
      await new Promise(r => setTimeout(r, 500))
      expect(await a.listening('acme', 'alice')).toBe(true)
    })

    it('is false again when the replica that held the socket goes away', async () => {
      const a = await replica()
      const b = await replica()
      b.subscribe('acme', 'alice', () => {})
      await vi.waitFor(async () => expect(await a.listening('acme', 'alice')).toBe(true), { timeout: 5_000 })
      await b.close()
      await vi.waitFor(async () => expect(await a.listening('acme', 'alice')).toBe(false), { timeout: 20_000, interval: 100 })
    }, 30_000)
  })
})
