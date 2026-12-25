import { describe, expect, it } from 'vitest'
import type { OpensipsEvents } from './events.js'
import { StateReader } from './state-reader.js'

/** A client of an OpenSIPS that follows `calls`; `asked` runs before each of its answers. */
const client = (calls: string[], asked: (index: number, self: { closed: boolean }) => void = () => undefined) => {
  const events = {
    closed: false,
    requests: 0,
    call: async (_method: string, { index }: { index: number }) => {
      events.requests++
      asked(index, events)
      await Promise.resolve()
      if (events.closed) throw new Error('OpenSIPS events stopped')
      return { count: calls.length, Dialogs: calls.slice(index, index + 1).map(callid => ({ callid, state: 4 })) }
    }
  }
  return events as typeof events & OpensipsEvents
}

describe('StateReader', () => {
  it('gives an organisation that asks during a reading one that starts after its request', async () => {
    const calls = ['c1', 'c2', 'c3']
    const reader = new StateReader()
    const first: string[] = []
    const late: string[] = []
    let second: Promise<number> | undefined
    let down = false
    const events = client(calls, index => {
      if (index === 2) down = true
      // The last page of the way down: a call that begins now is not in what is left of this reading.
      if (!down || index !== 0 || second) return
      calls.push('c4')
      second = reader.dialogs(client(calls), d => late.push(d.callid))
    })
    await reader.dialogs(events, d => first.push(d.callid))
    await second
    expect(first).toEqual(['c1', 'c2', 'c3'])
    expect(late).toEqual(['c1', 'c2', 'c3', 'c4'])
  })

  it('goes on for the others when the organisation it reads through closes', async () => {
    const calls = ['c1', 'c2']
    const reader = new StateReader()
    const heard = { b: new Set<string>(), c: new Set<string>() }
    const closes = client(calls, (index, self) => {
      if (index === 1) self.closed = true
    })
    const c = client(calls)
    // The three wait for the end of a first reading, and share the next one.
    const results = await Promise.allSettled([
      reader.dialogs(client(calls), () => undefined),
      reader.dialogs(closes, () => undefined),
      reader.dialogs(client(calls), d => heard.b.add(d.callid)),
      reader.dialogs(c, d => heard.c.add(d.callid))
    ])
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled'])
    expect([...heard.b]).toEqual(calls)
    expect([...heard.c]).toEqual(calls)
    expect(c.requests).toBe(0)
  })

  it('goes on for the others when several organisations close together', async () => {
    const calls = ['c1', 'c2']
    const reader = new StateReader()
    const gone = () => {
      const events = client(calls)
      events.closed = true
      return events
    }
    const heard: string[] = []
    const results = await Promise.allSettled([
      reader.dialogs(client(calls), () => undefined),
      ...[gone(), gone(), gone()].map(events => reader.dialogs(events, () => undefined)),
      reader.dialogs(client(calls), d => heard.push(d.callid))
    ])
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected', 'rejected', 'rejected', 'fulfilled'])
    expect(heard).toEqual(calls)
  })

  it('hands over both dialogs of a Call-ID that two organisations share', async () => {
    const dialogs = ['a', 'b'].map(tenant => ({ callid: 'c1', state: 4, context: { values: [{ tenant }] } }))
    const events = { closed: false, call: async (_method: string, { index }: { index: number }) => ({ count: 2, Dialogs: dialogs.slice(index, index + 1) }) } as unknown as OpensipsEvents
    const heard: unknown[] = []
    await new StateReader().dialogs(events, d => heard.push(d.tenant))
    expect(heard).toEqual(['a', 'b'])
  })

  it('fails only the organisation that cannot take a call in', async () => {
    const calls = ['c1', 'c2']
    const reader = new StateReader()
    const heard: string[] = []
    const results = await Promise.allSettled([
      reader.dialogs(client(calls), () => undefined),
      reader.dialogs(client(calls), () => {
        throw new Error('not taken')
      }),
      reader.dialogs(client(calls), d => heard.push(d.callid))
    ])
    expect(results.map(r => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled'])
    expect(heard).toEqual(calls)
  })
})
