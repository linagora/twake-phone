import { createHmac } from 'node:crypto'
import dgram from 'node:dgram'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RoutedEvent } from '@twake/telephony-provider-sdk'
import type { ForwardingRules } from '@twake/telephony-types'
import { AsyncQueue, OpensipsProvider, SUBSCRIBED_EVENTS, type CallRules, type DialOutGrants, type DndRule, type OutboundTables, type PushTargets, type TrunkTables } from './index.js'
import { fakeOpensips } from '../test/fake-opensips.js'

const user = { id: 'alice', tenantId: 't', displayName: 'Alice', extension: '101' }
const browser = { id: 'b', type: 'browser' as const, label: 'Browser' }
const quiet = { info: () => undefined, warn: () => undefined }

const until = async (what: string, fn: () => boolean, timeout = 3_000) => {
  const start = Date.now()
  while (!fn()) {
    if (Date.now() - start > timeout) throw new Error(`timeout waiting for ${what}`)
    await new Promise(r => setTimeout(r, 10))
  }
}

describe('OpensipsProvider', () => {
  const make = () => new OpensipsProvider({ websocketUrl: 'wss://sip.example.test:443', domain: 'sip.example.test', sipSecretFor: async ext => `secret-${ext}` })
  const cleanups: (() => void | Promise<void>)[] = []
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c()
  })

  it('hands the browser where to register and as whom, with the per-user secret', async () => {
    const session = await make().getSession(user, browser)
    expect(session).toEqual({ type: 'sip-webrtc', websocketUrl: 'wss://sip.example.test:443', domain: 'sip.example.test', username: '101', credential: 'secret-101', iceServers: [] })
  })

  it('adds the relay with a credential for the person that ends, as coturn checks it', async () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 })
    cleanups.push(() => void vi.useRealTimers())
    const secret = 's'.repeat(32)
    const provider = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test:443', domain: 'sip.example.test', sipSecretFor: async ext => `secret-${ext}`, iceServers: [{ urls: ['stun:stun.example.test'] }], turn: { urls: ['turns:turn.example.test:443?transport=tcp'], secret, ttlSec: 3600 } })
    const session = await provider.getSession(user, browser)
    expect(session).toMatchObject({
      iceServers: [
        { urls: ['stun:stun.example.test'] },
        { urls: ['turns:turn.example.test:443?transport=tcp'], username: '1700003600:101', credential: createHmac('sha1', secret).update('1700003600:101').digest('base64') }
      ],
      iceServersTtlSec: 3600
    })
    expect(JSON.stringify(session)).not.toContain(secret)
  })

  it('gives no session to a user without extension, nor to a non-browser endpoint', async () => {
    await expect(make().getSession({ ...user, extension: undefined }, browser)).rejects.toMatchObject({ statusCode: 404 })
    expect(await make().getSession(user, { ...browser, type: 'desk-phone' })).toEqual({ type: 'external' })
  })

  it('says the browser does the calling and the Gateway cannot originate', async () => {
    const caps = await make().getCapabilities()
    expect(caps.media.browserAudio).toBe(true)
    expect(caps.calling.outbound).toBe(false)
    expect(caps.presence.realtime).toBe(false)
    expect(caps.history).toBe(false)
    await expect(make().originate({ user, target: '102' })).rejects.toMatchObject({ statusCode: 501 })
  })

  it('refuses a configuration without a WebSocket URL or domain', () => {
    expect(() => new OpensipsProvider({ websocketUrl: 'http://x', domain: 'd', sipSecretFor: async () => '' })).toThrow(/ws:\/\//)
    expect(() => new OpensipsProvider({ websocketUrl: 'ws://x', domain: '', sipSecretFor: async () => '' })).toThrow(/domain/)
  })

  it('without events, a user with an extension is offline (nobody told the Gateway otherwise); one without keeps what they set', async () => {
    const p = make()
    expect((await p.getPresence(user)).status).toBe('offline')
    const noExtension = { ...user, extension: undefined }
    expect((await p.getPresence(noExtension)).status).toBe('available')
    await p.setPresence(noExtension, { status: 'dnd', source: 'user' })
    expect((await p.getPresence(noExtension)).status).toBe('dnd')
    expect((await p.getPresence({ ...noExtension, tenantId: 'other' })).status).toBe('available')
  })

  it('with events: subscribes to OpenSIPS, reads who is registered, and streams presence and calls to the Gateway', async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    sips.state.dump.Domains[0]!.AORs.push({ AOR: '102', Contacts: [{ Contact: 'sip:b@y.invalid', Expires: 3000 }] })
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url }, logger: quiet })
    cleanups.push(() => p.close())
    const got: RoutedEvent[] = []
    void (async () => {
      for await (const e of p.subscribe()) got.push(e)
    })()
    expect(() => p.subscribe()).toThrow(/one consumer/)
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    expect(sips.subscriptions.map(s => s.event)).toEqual(SUBSCRIBED_EVENTS)
    expect((await p.getCapabilities()).presence.realtime).toBe(true)
    expect((await p.getCapabilities()).history).toBe(true)
    await until('the seeded presence', () => got.length === 1)
    expect(got[0]).toMatchObject({ extension: '102', event: { type: 'presence.changed', payload: { presence: { status: 'available', source: 'telephony' } } } })
    expect((await p.getPresence({ ...user, extension: '102' })).status).toBe('available')
    expect((await p.getPresence(user)).status).toBe('offline')
    sips.push('E_UL_CONTACT_INSERT', { domain: 'location', aor: '101', uri: 'sip:a@x.invalid' })
    sips.push('E_TWAKEPHONE_CALLING', { callid: 'c1', caller: '101', callee: '102' })
    sips.push('E_TWAKEPHONE_RINGING', { callid: 'c1', caller: '101', callee: '102' })
    await until('the call', () => got.length >= 7)
    expect(got.slice(1).map(e => `${e.extension}:${e.event.type}`)).toEqual(['101:presence.changed', '101:call.created', '101:presence.changed', '101:call.ringing', '102:call.ringing', '102:presence.changed'])
    expect([...p.presences().entries()].map(([ext, pr]) => `${ext}:${pr.status}`)).toEqual(['102:busy', '101:busy'])
    // What the user sets shows once the call is over.
    await p.setPresence(user, { status: 'away', source: 'user' })
    expect((await p.getPresence(user)).status).toBe('busy')
    sips.push('E_ACC_CDR', { callid: 'c1', caller: '101', callee: '102', duration: 3, ms_duration: 2500, time: 1792002800, setuptime: 3, created: 1792002797 })
    await until('the end', () => got.some(e => e.event.type === 'call.ended'))
    expect((await p.getPresence(user))).toMatchObject({ status: 'away', source: 'user' })
    await p.close()
    expect(p.getStatus()).toBe('DEGRADED')
    // Unsubscribed on the way out.
    expect(sips.subscriptions).toEqual([])
  })

  it('is DEGRADED once an attempt to reach OpenSIPS failed, and not realtime', async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    sips.state.down = true
    const warnings: string[] = []
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url, timeoutMs: 50 }, logger: { info: () => undefined, warn: m => warnings.push(m) } })
    cleanups.push(() => p.close())
    await until('a failed attempt', () => warnings.some(w => /no reply within 50 ms; retrying/.test(w)))
    expect(sips.state.received).toBeGreaterThan(0)
    expect(p.getStatus()).toBe('DEGRADED')
    expect(p.getStatusReason()).toMatch(/MI does not answer/)
    expect((await p.getCapabilities()).presence.realtime).toBe(false)
  })

  it('keeps what OpenSIPS told through a failed renewal, forgets the registrations once the subscription lapsed, and ends the lost calls when it is back', async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url, expireSec: 1, timeoutMs: 50 }, logger: quiet })
    cleanups.push(() => p.close())
    const got: string[] = []
    void (async () => {
      for await (const e of p.subscribe()) got.push(`${e.extension}:${e.event.type}:${e.event.type === 'presence.changed' ? e.event.payload.presence.status : (e.event.payload as { call: { state: string } }).call.state}`)
    })()
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    for (const aor of ['101', '102', '103']) sips.push('E_UL_CONTACT_INSERT', { aor, uri: `sip:${aor}@x.invalid`, expires: Math.floor(Date.now() / 1000) + 300 })
    for (const [callid, callee] of [['c1', '102'], ['c2', '103']]) {
      sips.push('E_TWAKEPHONE_CALLING', { callid, caller: '101', callee })
      sips.push('E_TWAKEPHONE_ANSWERED', { callid, caller: '101', callee })
    }
    await until('both calls', () => got.filter(g => g.endsWith(':call.connected:connected')).length === 4)
    got.splice(0)
    // One lost MI reply: degraded, but the subscription still lives and nothing is forgotten.
    sips.state.down = true
    await p['events']!['renew']()
    expect(p.getStatus()).toBe('DEGRADED')
    expect((await p.getCapabilities()).presence.realtime).toBe(true)
    expect(got).toEqual([])
    // A call ends meanwhile: its CDR still makes its history.
    sips.push('E_ACC_CDR', { callid: 'c1', caller: '101', callee: '102', time: Math.floor(Date.now() / 1000) - 3, duration: 3, ms_duration: 3000, created: Math.floor(Date.now() / 1000) - 4 })
    await until('the end of c1', () => got.includes('101:call.ended:ended'))
    expect(got).toEqual(['101:call.ended:ended', '102:call.ended:ended', '102:presence.changed:available'])
    got.splice(0)
    // No renewal for the whole life of the subscription: the registrations no longer hold; c2 is kept, not dropped.
    await until('the expiry', () => got.length > 0, 3_000)
    expect(got.sort()).toEqual(['102:presence.changed:offline'])
    expect((await p.getCapabilities()).presence.realtime).toBe(false)
    expect(p['tracker'].activeCalls().map(c => c.id)).toEqual(['c2'])
    got.splice(0)
    // Back, with 101 and 103 registered and c2 gone while nobody listened: it ends, with its history.
    sips.state.dump.Domains[0]!.AORs.push(...['101', '103'].map(aor => ({ AOR: aor, Contacts: [{ Contact: `sip:${aor}@x.invalid`, Expires: 300 }] })))
    sips.state.down = false
    await until('the resync', () => p.getStatus() === 'CONNECTED', 5_000)
    expect(got.sort()).toEqual(['101:call.ended:ended', '101:presence.changed:available', '103:call.ended:ended', '103:presence.changed:available'])
    expect(p['tracker'].activeCalls()).toEqual([])
  })

  it('settles at its renewals an answered call OpenSIPS no longer has, and releases the minutes set aside for it', async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const released: string[][] = []
    const warnings: string[] = []
    let refuse = false
    const outbound = {
      release: async (ids: string[]) => {
        released.push(ids)
        if (refuse) throw new Error('no database')
      }
    } as unknown as OutboundTables
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', outbound, events: { miUrl: sips.url }, logger: { info: () => undefined, warn: m => void warnings.push(m) } })
    cleanups.push(() => p.close())
    const ended: string[] = []
    void (async () => {
      for await (const e of p.subscribe()) if (e.event.type === 'call.ended') ended.push(e.extension)
    })()
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    const renew = async () => {
      await p['events']!['renew']()
      await new Promise(r => setTimeout(r, 50))
    }
    const answer = async (callid: string, caller: string) => {
      sips.push('E_TWAKEPHONE_CALLING', { callid, caller, callee: '+33199000201' })
      sips.push('E_TWAKEPHONE_ANSWERED', { callid, caller, callee: '+33199000201' })
      await until('the answer', () => p['tracker'].answeredCalls().includes(callid))
    }
    await answer('c1', '101')
    // Another MI error than "no such dialog" says nothing of the call, nor does an answer without a dialog.
    for (const says of ['fail', {}, { callid: 'c1', state: 4 }]) {
      sips.state.dialogContexts.set('c1', says)
      await renew()
      await renew()
    }
    expect(ended).toEqual([])
    expect(warnings.filter(w => /calls not settled/.test(w))).toHaveLength(2)
    // Deleted (state 5), then forgotten: gone in two reads in a row.
    sips.state.dialogContexts.set('c1', { callid: 'c1', state: 5 })
    await renew()
    expect(ended).toEqual([])
    sips.state.dialogContexts.delete('c1')
    refuse = true
    await renew()
    expect(ended).toEqual(['101'])
    expect(warnings.some(w => /no database/.test(w))).toBe(true)
    // The minutes that could not be released are at the next renewal, then no more.
    refuse = false
    await renew()
    await renew()
    expect(released).toEqual([['c1'], ['c1']])
    expect(p.getStatus()).toBe('CONNECTED')
  })

  it('reads OpenSIPS again when it restarted between two renewals, and lets unrefreshed registrations lapse', async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url }, logger: quiet })
    cleanups.push(() => p.close())
    const got: string[] = []
    void (async () => {
      for await (const e of p.subscribe()) if (e.event.type === 'presence.changed') got.push(`${e.extension}:${e.event.payload.presence.status}`)
    })()
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    // 102 registered for a moment that is already over (its deletion was lost); 103 for long.
    const now = Math.floor(Date.now() / 1000)
    sips.push('E_UL_CONTACT_INSERT', { aor: '102', uri: 'sip:b@x.invalid', expires: now - 60 })
    sips.push('E_UL_CONTACT_INSERT', { aor: '103', uri: 'sip:c@x.invalid', expires: now + 3600 })
    await until('both available', () => got.length === 2)
    await p['events']!['renew']()
    expect(got.slice(2)).toEqual(['102:offline'])
    // OpenSIPS restarted (registrations in memory: none left) without any renewal failing.
    const reads = sips.requests.filter(r => r.method === 'ul_dump').length
    sips.restart('Wed Oct 14 18:20:00 2026')
    await p['events']!['renew']()
    expect(sips.requests.filter(r => r.method === 'ul_dump').length).toBe(reads + 1)
    expect(got.slice(3)).toEqual(['103:offline'])
  })

  it('tries again to listen when the address is not free yet', async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const squatter = dgram.createSocket('udp4')
    await new Promise<void>(r => squatter.bind(0, '127.0.0.1', r))
    const port = squatter.address().port
    const warnings: string[] = []
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url, listen: `127.0.0.1:${port}` }, logger: { info: () => undefined, warn: m => warnings.push(m) } })
    cleanups.push(() => p.close())
    await until('the failure', () => warnings.some(w => /not started: .*EADDRINUSE.*retrying in 1 s/.test(w)))
    await new Promise<void>(r => squatter.close(() => r()))
    expect(p.getStatusReason()).toMatch(/cannot listen/)
    await until('the subscription', () => p.getStatus() === 'CONNECTED', 5_000)
    expect(p.getStatusReason()).toBeUndefined()
    expect(sips.subscriptions[0]!.socket).toBe(`udp:127.0.0.1:${port}`)
  })
})

describe('OpensipsProvider call rules', () => {
  /** A `call_rules` table in memory, recording what the provider asks of it. */
  const fakeRules = () => {
    const calls: string[] = []
    const forwards = new Map<string, ForwardingRules>()
    const dnd = new Map<string, DndRule>()
    const rules = {
      getForwarding: async (ext: string) => forwards.get(ext) ?? {},
      setForwarding: async (ext: string, r: ForwardingRules, holder: string) => void (calls.push(`forward ${ext} by ${holder}`), forwards.set(ext, r)),
      setDnd: async (ext: string, d: DndRule | null, holder: string) => void (calls.push(`dnd ${ext} ${JSON.stringify(d)}${holder === user.id ? '' : ` by ${holder}`}`), d ? dnd.set(ext, d) : dnd.delete(ext)),
      clearDndExcept: async (keep: string[]) => void (calls.push(`clear except ${keep.join(',')}`), [...dnd.keys()].filter(e => !keep.includes(e)).forEach(e => dnd.delete(e))),
      reconcile: async (holders: { extension: string; userId: string }[]) => void calls.push(`reconcile ${holders.map(h => `${h.extension}=${h.userId}`).join(',')}`)
    }
    return { calls, dnd, rules: rules as unknown as CallRules }
  }
  const make = (callRules?: CallRules) => new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', callRules })
  const cleanups: (() => Promise<void>)[] = []
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c()
  })

  it('forwards only with the call rules table, and only for a user with an extension', async () => {
    expect((await make().getCapabilities()).forwarding).toBe(false)
    await expect(make().setForwarding(user, { always: '103' })).rejects.toMatchObject({ statusCode: 501 })
    expect(await make().getForwarding(user)).toEqual({})
    const db = fakeRules()
    const p = make(db.rules)
    expect((await p.getCapabilities()).forwarding).toBe(true)
    await p.setForwarding(user, { busy: '103', noAnswer: { target: '104', delaySec: 10 } })
    expect(await p.getForwarding(user)).toEqual({ busy: '103', noAnswer: { target: '104', delaySec: 10 } })
    expect(db.calls).toEqual(['forward 101 by alice'])
    await expect(p.getForwarding({ ...user, extension: undefined })).rejects.toMatchObject({ statusCode: 404 })
    await expect(p.setForwarding({ ...user, extension: undefined }, {})).rejects.toMatchObject({ statusCode: 404 })
  })

  it('writes a "do not disturb" in the table OpenSIPS reads, with its end and message, and lifts it when it is left', async () => {
    const db = fakeRules()
    const p = make(db.rules)
    cleanups.push(() => p.close())
    await p.setPresence(user, { status: 'dnd', source: 'user', until: '2099-01-01T00:00:00.000Z', message: 'En réunion' })
    await p.setPresence(user, { status: 'dnd', source: 'user' })
    await p.setPresence(user, { status: 'away', source: 'user', message: 'Au déjeuner' })
    // Away to available: nothing for OpenSIPS.
    await p.setPresence(user, { status: 'available', source: 'user' })
    await p.setPresence({ ...user, extension: undefined }, { status: 'dnd', source: 'user' })
    expect(db.calls).toEqual(['dnd 101 {"until":"2099-01-01T00:00:00.000Z","message":"En réunion"}', 'dnd 101 {}', 'dnd 101 null'])
    // A "do not disturb" past its end may still be in the table: leaving it lifts it there too.
    await p.setPresence(user, { status: 'dnd', source: 'user', until: new Date(Date.now() - 1_000).toISOString() })
    await p.setPresence(user, { status: 'away', source: 'user' })
    expect(db.calls.slice(3)).toEqual([expect.stringMatching(/^dnd 101 \{"until"/), 'dnd 101 null'])
  })

  it("changes any other presence without OpenSIPS's database, even when it is down", async () => {
    const down = () => Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }))
    const p = make({ setDnd: down, clearDndExcept: down, reconcile: down } as unknown as CallRules)
    cleanups.push(() => p.close())
    await p.setPresence(user, { status: 'away', source: 'user', message: 'Au déjeuner' })
    await p.setPresence(user, { status: 'available', source: 'user' })
    expect((await p.getPresence(user)).status).toBe('offline')
    expect(p['tracker'].userPresences().get('101')).toMatchObject({ status: 'available' })
    // Entering a "do not disturb" needs it: refused, the choice not kept.
    await expect(p.setPresence(user, { status: 'dnd', source: 'user' })).rejects.toMatchObject({ code: 'ECONNREFUSED' })
    expect(p['tracker'].userPresences().get('101')).toMatchObject({ status: 'available' })
  })

  it('hands who holds each extension to the table, for the rules to follow the person', async () => {
    const db = fakeRules()
    const p = make(db.rules)
    await p.syncExtensions([{ extension: '101', userId: 'alice' }, { extension: '102', userId: 'bob' }])
    expect(db.calls).toEqual(['reconcile 101=alice,102=bob'])
    await make().syncExtensions([])
  })

  it('removes the accounts no longer held, and their windows from OpenSIPS at once (MI ul_rm)', async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    // With use_domain 1 (ADR 0036), OpenSIPS keeps each window under extension@domain.
    sips.state.dump.Domains[0]!.AORs.push({ AOR: '102@sip.example.test', Contacts: [{ Contact: 'sip:b@y.invalid', Expires: 3000 }] }, { AOR: '103@sip.example.test', Contacts: [{ Contact: 'sip:c@y.invalid', Expires: 3000 }] })
    const given: { extension: string; userId: string }[][] = []
    const accounts = { reconcile: async (holders: { extension: string; userId: string }[]) => (given.push(holders), ['102']) }
    const warnings: string[] = []
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url, timeoutMs: 300 }, accounts, logger: { info: () => undefined, warn: m => void warnings.push(m) } })
    cleanups.push(() => p.close())
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    await p.syncExtensions([{ extension: '101', userId: 'alice', displayName: 'Alice' }, { extension: '103', userId: 'carol' }])
    expect(given).toEqual([[{ extension: '101', userId: 'alice' }, { extension: '103', userId: 'carol' }]])
    expect(sips.requests.filter(r => r.method === 'ul_rm').map(r => r.params)).toEqual([['location', '102@sip.example.test']])
    expect(sips.state.dump.Domains[0]!.AORs.map(a => (a as { AOR: string }).AOR)).toEqual(['103@sip.example.test'])
    // OpenSIPS not answering: the account is gone all the same, said so; the windows go when their registration ends.
    sips.state.down = true
    await p.syncExtensions([{ extension: '101', userId: 'alice' }])
    expect(warnings).toEqual([expect.stringMatching(/^OpenSIPS: the windows of 102 not removed \(.*\); they go when their registration ends$/)])
    // Without the MI, nothing more than the accounts.
    const bare = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', accounts })
    await bare.syncExtensions([])
    expect(given).toHaveLength(3)
  })

  it('writes the trunks where OpenSIPS reads them, and has it reload only what changed, its numbering plan once', async () => {
    const trunk = { id: 'operator', auth: 'register' as const, domain: 'operator.example', proxies: ['192.0.2.20'], username: '0033199000100', password: 'not-a-real-one', codecs: ['PCMA' as const], numberFormat: 'e164' as const, defaultNumber: '+33199000100' }
    const dids = [{ id: 'd1', trunkId: 'operator', first: '+33199000101', last: '+33199000101', target: '101' }]
    const writes: unknown[] = []
    const number = '*did_org:*+33199000101'
    let changed = { dispatcher: true, registrant: true, forget: ['*did_org:*'] }
    const trunks = { set: async (t: unknown, d: unknown) => (writes.push([t, d]), changed) } as unknown as TrunkTables
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const warnings: string[] = []
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url, timeoutMs: 300 }, trunks, logger: { info: () => undefined, warn: m => void warnings.push(m) } })
    cleanups.push(() => p.close())
    expect((await p.getCapabilities()).trunks).toBe(true)
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    const reloads = () => sips.requests.map(r => r.method).filter(m => m.endsWith('_reload'))
    await p.setTrunks([trunk], dids)
    expect(writes).toEqual([[[trunk], dids]])
    expect(reloads()).toEqual(['ds_reload', 'reg_reload', 'dp_reload'])
    // The direct numbers only: nothing to reload (OpenSIPS reads them call by call).
    changed = { dispatcher: false, registrant: false, forget: [number] }
    await p.setTrunks([trunk], [])
    expect(reloads()).toHaveLength(3)
    // Whose the numbers that changed hands were is forgotten, reload or not, and with it the copy for when the database is down.
    const forgotten = () => sips.requests.filter(r => r.method === 'cache_remove_chunk').map(r => (r.params as unknown as { glob: string }).glob)
    expect(forgotten()).toEqual(['*did_org:*', number])
    // Another server: the dispatcher only, never a registration again for nothing.
    changed = { dispatcher: true, registrant: false, forget: [] }
    await p.setTrunks([{ ...trunk, proxies: ['192.0.2.21'] }], [])
    expect(reloads()).toEqual(['ds_reload', 'reg_reload', 'dp_reload', 'ds_reload'])
    // OpenSIPS not answering: written, not applied: the change fails (502), and is reloaded at the next one, even one
    // that changes nothing OpenSIPS reloads.
    sips.state.down = true
    changed = { dispatcher: true, registrant: false, forget: [number] }
    await expect(p.setTrunks([trunk], [])).rejects.toMatchObject({ statusCode: 502, code: 'TRUNK_RELOAD_FAILED' })
    expect(warnings).toEqual([expect.stringMatching(/^OpenSIPS: trunks written, ds_reload \(.*\) failed: not applied until it reloads them or restarts$/)])
    sips.state.down = false
    changed = { dispatcher: false, registrant: false, forget: [] }
    await p.setTrunks([trunk], [])
    expect(reloads()).toEqual(['ds_reload', 'reg_reload', 'dp_reload', 'ds_reload', 'ds_reload'])
    await p.setTrunks([trunk], [])
    expect(reloads()).toHaveLength(5)
    // What it was not made to forget then is asked at the next change too, once.
    expect(forgotten()).toEqual(['*did_org:*', number, number])
    changed = { dispatcher: true, registrant: false, forget: [] }
    // Without the MI: written, read at OpenSIPS's next start.
    const bare = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', trunks, logger: { info: () => undefined, warn: m => void warnings.push(m) } })
    await bare.setTrunks([trunk], [])
    expect(warnings.at(-1)).toMatch(/^OpenSIPS: trunks written, ds_reload, dp_reload not asked \(no MI\)/)
    // Without the tables: no trunk on this platform.
    expect((await make().getCapabilities()).trunks).toBe(false)
    await expect(make().setTrunks([trunk], [])).rejects.toMatchObject({ statusCode: 501 })
  })

  it("grants a room's call through the grants table, or says it cannot (step 8, review n°1)", async () => {
    const given: unknown[] = []
    const dialOutGrants = { grant: async (...a: unknown[]) => (given.push(['grant', ...a]), 'ab'.repeat(16)), revoke: async (t: string) => void given.push(['revoke', t]) } as unknown as DialOutGrants
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', dialOutGrants })
    const grant = await p.grantRoomCall({ extension: '101', number: '+33612345678' })
    expect(grant.token).toBe('ab'.repeat(16))
    await grant.revoke()
    expect(given).toEqual([['grant', '101', '+33612345678', undefined, {}], ['revoke', 'ab'.repeat(16)]])
    // A conference's (step 8b): what the grant says of it goes to the table.
    await p.grantRoomCall({ extension: '101', number: '102', replaces: 'c1;to-tag=b;from-tag=a' })
    await p.grantRoomCall({ extension: '101', number: '101', join: 'cd'.repeat(16) })
    expect(given.slice(2)).toEqual([
      ['grant', '101', '102', undefined, { replaces: 'c1;to-tag=b;from-tag=a' }],
      ['grant', '101', '101', undefined, { join: 'cd'.repeat(16) }]
    ])
    // Without the table: no room calls anybody.
    await expect(make().grantRoomCall({ extension: '101', number: '102' })).rejects.toMatchObject({ statusCode: 501 })
  })

  it("takes the calls of its own organisation only when it reads OpenSIPS's state, with the same extensions in another", async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const inProgress = (callid: string, tenant: string, callee: string) => {
      const at = `@${tenant}.example.test`
      const dialog = { callid, state: 4, timestart: 1792002800, from_uri: `sip:101${at}`, to_uri: `sip:${callee}${at}`, caller_tag: 'tag-a' }
      sips.state.dialogs.Dialogs.push(dialog)
      sips.state.dialogContexts.set(callid, { ...dialog, context: { values: [{ tenant }, { callee }, { callee_tag: 'tag-b' }] } })
    }
    inProgress('call-of-a', 'a', '102')
    inProgress('call-of-b', 'b', '103')
    // Over between the list and the question about it.
    sips.state.dialogs.Dialogs.push({ callid: 'over', state: 4, from_uri: 'sip:104', to_uri: 'sip:105' })
    const start = async (tenantId: string) => {
      const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: `${tenantId}.example.test`, tenantId, sipSecretFor: async () => 's', events: { miUrl: sips.url }, logger: quiet })
      cleanups.push(() => p.close())
      const calls: string[] = []
      void (async () => {
        for await (const { extension, event } of p.subscribe()) if ('call' in event.payload) calls.push(`${extension}:${event.type}:${event.payload.call.id}`)
      })()
      await until('the subscription', () => p.getStatus() === 'CONNECTED')
      return { p, calls }
    }
    for (const [a, b] of [[await start('a'), await start('b')], await Promise.all([start('a'), start('b')])] as const) {
      await until('the calls', () => a.calls.length >= 2 && b.calls.length >= 2)
      expect(a.calls).toEqual(['101:call.connected:call-of-a', '102:call.connected:call-of-a'])
      expect(b.calls).toEqual(['101:call.connected:call-of-b', '103:call.connected:call-of-b'])
      expect([...a.p.presences()].map(([ext, { status }]) => `${ext}:${status}`)).toEqual(['101:busy', '102:busy'])
      expect([...b.p.presences()].map(([ext, { status }]) => `${ext}:${status}`)).toEqual(['101:busy', '103:busy'])
    }
  })

  it('names the parties of a call it reads from OpenSIPS as the events do: who it reached, and "anonymous" for a hidden number', async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const fromOperator = (callid: string, state: number, values: Record<string, string>[]) => {
      const dialog = { callid, state, timestart: state === 4 ? 1792002800 : 0, from_uri: 'sip:0612345678@operator.example.test', to_uri: 'sip:0142000000@operator.example.test', caller_tag: 'tag-a' }
      sips.state.dialogs.Dialogs.push(dialog)
      sips.state.dialogContexts.set(callid, { ...dialog, context: { values: [{ tenant: 'a' }, { trunk: 'caller' }, { dialled: '+33142000000' }, ...values] } })
    }
    fromOperator('answered', 4, [{ callee: '101' }, { cli: '+33612345678' }])
    fromOperator('hidden', 4, [{ callee: '102' }])
    fromOperator('ringing', 2, [{ callee: '103' }])
    fromOperator('mailbox', 4, [{ callee: '104' }, { voicemail: '1' }])
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'a.example.test', tenantId: 'a', sipSecretFor: async () => 's', events: { miUrl: sips.url }, logger: quiet })
    cleanups.push(() => p.close())
    const calls: string[] = []
    void (async () => {
      for await (const { extension, event } of p.subscribe()) if ('call' in event.payload) calls.push(`${extension}:${event.type}:${event.payload.call.remoteNumber}`)
    })()
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    await until('the calls', () => calls.length >= 3)
    expect(calls.splice(0)).toEqual(['101:call.connected:+33612345678', '102:call.connected:anonymous', '103:call.ringing:anonymous'])
    expect((await p.getPresence({ ...user, extension: '104' })).status).toBe('offline')
    const event = { callid: 'ringing', caller: 'anonymous', dialled: '+33142000000', tenant_id: 'a' }
    sips.push('E_TWAKEPHONE_FORWARDED', { ...event, callee: '105', code: '480' })
    sips.push('E_TWAKEPHONE_WAKE', { ...event, callee: '105', wait: '20' })
    sips.push('E_TWAKEPHONE_VOICEMAIL', { ...event, callee: '103', code: '480' })
    await until('the missed calls', () => calls.length >= 3)
    expect(calls).toEqual(['103:call.ended:anonymous', '105:call.wake:anonymous', '105:call.ended:anonymous'])
  })

  describe('reading the state of OpenSIPS in small answers', () => {
    const inProgress = (sips: Awaited<ReturnType<typeof fakeOpensips>>, callid: string, caller: string, callee: string, tenant = 'a') => {
      const dialog = { callid, state: 4, timestart: 1792002800, from_uri: `sip:${caller}`, to_uri: `sip:${callee}`, caller_tag: 'tag-a' }
      sips.state.dialogs.Dialogs.push(dialog)
      sips.state.dialogContexts.set(callid, { ...dialog, context: { values: [{ tenant }, { callee }] } })
    }
    const hangUp = (sips: Awaited<ReturnType<typeof fakeOpensips>>, callid: string) => {
      const dialogs = sips.state.dialogs.Dialogs as { callid: string }[]
      dialogs.splice(dialogs.findIndex(d => d.callid === callid), 1)
      sips.state.dialogContexts.delete(callid)
    }
    const windows = (...extensions: string[]) => extensions.map(ext => ({ AOR: `${ext}@a.example.test`, Contacts: [{ Contact: `sip:${ext}@x.invalid`, Expires: 3000 }] }))
    const start = (sips: Awaited<ReturnType<typeof fakeOpensips>>, extensions: string[], warnings: string[] = []) => {
      const accounts = { reconcile: async () => [], extensions: async () => extensions }
      const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'a.example.test', tenantId: 'a', sipSecretFor: async () => 's', accounts, events: { miUrl: sips.url, expireSec: 1 }, logger: { info: () => undefined, warn: m => void warnings.push(m) } })
      cleanups.push(() => p.close())
      const calls: string[] = []
      void (async () => {
        for await (const { extension, event } of p.subscribe()) if ('call' in event.payload) calls.push(`${extension}:${event.type}:${event.payload.call.id}`)
      })()
      return { p, calls }
    }
    const statuses = (p: OpensipsProvider) => [...p.presences()].map(([ext, { status }]) => `${ext}:${status}`).sort()

    it('asks for the windows of its own extensions one by one, never for the list of the platform', async () => {
      const sips = await fakeOpensips()
      cleanups.push(sips.close)
      sips.state.unreadable.add('ul_dump').add('dlg_list')
      sips.state.dump.Domains[0]!.AORs.push(...windows('101', '102'))
      const accounts = ['101', '102', '103']
      const { p } = start(sips, accounts)
      await until('the subscription', () => p.getStatus() === 'CONNECTED')
      expect(statuses(p)).toEqual(['101:available', '102:available'])
      expect(sips.requests.filter(r => r.method === 'ul_show_contact').map(r => (r.params as unknown as { aor: string }).aor)).toEqual(['101', '102', '103'].map(ext => `${ext}@a.example.test`))
      // Without an account, 101 is still asked for: its window was known.
      accounts.shift()
      sips.state.dump.Domains[0]!.AORs.splice(0, 2, ...windows('103'))
      sips.restart('Wed Oct 14 18:05:00 2026')
      await until('the resync', () => statuses(p).includes('103:available'), 3_000)
      expect(statuses(p)).toEqual(['103:available'])
    })

    it('reads the phones from the list of the platform when the database does not give its extensions', async () => {
      const sips = await fakeOpensips()
      cleanups.push(sips.close)
      sips.state.dump.Domains[0]!.AORs.push(...windows('101'), { AOR: `102@${'b.example.test'}`, Contacts: [{ Contact: 'sip:b.invalid', Expires: 3000 }] })
      const warnings: string[] = []
      const accounts = { reconcile: async () => [], extensions: () => Promise.reject(new Error('database down')) }
      const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'a.example.test', tenantId: 'a', sipSecretFor: async () => 's', accounts, events: { miUrl: sips.url }, logger: { info: () => undefined, warn: m => void warnings.push(m) } })
      cleanups.push(() => p.close())
      await until('the subscription', () => p.getStatus() === 'CONNECTED')
      expect(statuses(p)).toEqual(['101:available'])
      expect(warnings.filter(w => w.includes('database down'))).toHaveLength(1)
    })

    it('keeps what an event says while the windows are read', async () => {
      const sips = await fakeOpensips()
      cleanups.push(sips.close)
      sips.state.dump.Domains[0]!.AORs.push(...windows('101', '102'))
      const contact = (ext: string) => ({ domain: 'location', aor: `${ext}@a.example.test`, uri: `sip:${ext}@x.invalid` })
      sips.state.answered = what => {
        if (what !== contact('102').aor) return
        sips.push('E_UL_CONTACT_DELETE', contact('101'))
        sips.push('E_UL_CONTACT_INSERT', contact('103'))
      }
      const { p } = start(sips, ['101', '102', '103', '104'])
      await until('the subscription', () => p.getStatus() === 'CONNECTED')
      expect(statuses(p)).toEqual(['102:available', '103:available'])
    })

    it('misses no call when others end or start between two pages, and tells each one once', async () => {
      const sips = await fakeOpensips()
      cleanups.push(sips.close)
      for (const [i, id] of ['c1', 'c2', 'c3', 'c4'].entries()) inProgress(sips, id, `11${i}`, `12${i}`)
      inProgress(sips, 'other', '110', '120', 'b')
      let pages = 0
      sips.state.answered = what => {
        if (what !== 0 || pages++) return
        // The next calls move down one place: the page asked next is one further.
        hangUp(sips, 'c1')
        sips.push('E_ACC_CDR', { callid: 'c1', caller: '110', callee: '120', time: 1792002800, duration: 3, created: 1792002790, sip_code: '200', tenant_id: 'a' })
      }
      const { p, calls } = start(sips, [])
      await until('the subscription', () => p.getStatus() === 'CONNECTED')
      await until('the calls', () => calls.length >= 10)
      expect(calls.sort()).toEqual(['110:call.connected:c1', '110:call.ended:c1', '111:call.connected:c2', '112:call.connected:c3', '113:call.connected:c4', '120:call.connected:c1', '120:call.ended:c1', '121:call.connected:c2', '122:call.connected:c3', '123:call.connected:c4'])
      expect(sips.requests.every(r => (r.params as { counter?: number }).counter === undefined || (r.params as { counter?: number }).counter === 1)).toBe(true)
    })

    it('reads the calls once for all the organisations that start together, each told of its own', async () => {
      const sips = await fakeOpensips()
      cleanups.push(sips.close)
      const tenants = Array.from({ length: 20 }, (_, i) => `t${i}`)
      for (const tenant of tenants) inProgress(sips, `call-${tenant}`, '110', '120', tenant)
      const heard = tenants.map(tenantId => {
        const accounts = { reconcile: async () => [], extensions: async () => ['110', '120'] }
        const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: `${tenantId}.example.test`, tenantId, sipSecretFor: async () => 's', accounts, events: { miUrl: sips.url }, logger: quiet })
        return { tenantId, p }
      })
      cleanups.push(async () => void (await Promise.all(heard.map(({ p }) => p.close()))))
      await until('the subscriptions', () => heard.every(({ p }) => p.getStatus() === 'CONNECTED'), 5_000)
      for (const { tenantId, p } of heard) expect(p['tracker'].activeCalls().map(c => c.id)).toEqual([`call-${tenantId}`])
      // 41 requests a reading (the number of calls, then each one twice); one for each organisation would be 820.
      expect(sips.requests.filter(r => r.method === 'dlg_list_ctx').length).toBeLessThan(410)
    })

    it('leaves out a call whose entry does not fit in one datagram, says so, and never ends it for that', async () => {
      const sips = await fakeOpensips()
      cleanups.push(sips.close)
      for (const [i, id] of ['c1', 'c2', 'c3'].entries()) inProgress(sips, id, `11${i}`, `12${i}`)
      const warnings: string[] = []
      const { p, calls } = start(sips, [], warnings)
      await until('the calls', () => calls.length === 6)
      calls.splice(0)
      sips.state.oversized.add('c1')
      hangUp(sips, 'c3')
      sips.restart('Wed Oct 14 18:05:00 2026')
      await until('the resync', () => calls.length >= 2, 3_000)
      expect(calls.sort()).toEqual(['112:call.ended:c3', '122:call.ended:c3'])
      expect(p.getStatus()).toBe('CONNECTED')
      expect(p['tracker'].activeCalls().map(c => c.id)).toEqual(['c1', 'c2'])
      expect(warnings.filter(w => /1 call in progress not read/.test(w))).toHaveLength(1)
    })
  })

  it('answers for a call by its Call-ID only when it is of its own organisation', async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'a.example.test', tenantId: 'a', sipSecretFor: async () => 's', events: { miUrl: sips.url }, logger: quiet })
    cleanups.push(() => p.close())
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    const answered = (callid: string, tenant: string, more: Record<string, string>[] = []) =>
      sips.state.dialogContexts.set(callid, { callid, state: 4, from_uri: `sip:101@${tenant}.example.test`, caller_tag: 'tag-a', context: { values: [{ tenant }, { callee: '102' }, { callee_tag: 'tag-b' }, ...more] } })
    answered('own', 'a')
    answered('own-room', 'a', [{ meet: 'caller' }])
    answered('other', 'b')
    answered('other-room', 'b', [{ meet: 'caller' }])
    expect(await p.callBetweenExtensions('own')).toMatchObject({ callId: 'own', callee: '102' })
    expect(await p.callBetweenExtensions('other')).toBeUndefined()
    expect(await p.roomCallParties('own-room')).toMatchObject({ callId: 'own-room', callee: '102' })
    expect(await p.roomCallParties('other-room')).toBeUndefined()
    expect(await p.endRoomCall('other-room')).toBeUndefined()
    expect(sips.requests.some(r => r.method === 'dlg_end_dlg')).toBe(false)
    expect(await p.endRoomCall('own-room')).toBe('answered')
  })

  it('reads a call between two extensions from its dialog in OpenSIPS (MI dlg_list_ctx, step 8b): answered, its parties and tags; a call with the operator or a room is external; anything else is no such call', async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url, timeoutMs: 300 }, logger: quiet })
    cleanups.push(() => p.close())
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    const dialog = (callid: string, over: Record<string, unknown> = {}, values: Record<string, unknown>[] = [{ callee: '103' }, { dialled: '102' }, { callee_tag: 'tag-b' }]) => ({
      callid,
      state: 4,
      from_uri: 'sip:101@sip.example.test',
      to_uri: 'sip:102@sip.example.test',
      caller_tag: 'tag-a',
      CALLEES: [{ callee_tag: 'tag-b' }, { callee_tag: 'tag-c' }],
      context: { values },
      ...over
    })
    sips.state.dialogContexts.set('c1', dialog('c1'))
    // Forwarded from 102 to 103: the extension it reached, and the tag of the phone that answered.
    expect(await p.callBetweenExtensions('c1')).toEqual({ callId: 'c1', caller: '101', callerTag: 'tag-a', callee: '103', calleeTag: 'tag-b' })
    expect(sips.requests.filter(r => r.method === 'dlg_list_ctx').map(r => r.params)).toContainEqual({ callid: 'c1' })
    sips.state.dialogContexts.set('room', dialog('room', {}, [{ callee: '103' }, { callee_tag: 'b' }, { meet: 'caller' }]))
    expect(await p.callBetweenExtensions('room')).toBe('external')
    // With the operator (step 8c). Placed (`trunk: callee`): the caller's extension and the number dialled. Received
    // (`trunk: caller`): the extension that answered and the number shown (`cli`), never the From of the dialog.
    const operator = (from: string, values: Record<string, unknown>[]) => dialog('op', { from_uri: `sip:${from}@sip.example.test` }, [{ callee_tag: 'b' }, ...values])
    sips.state.dialogContexts.set('op', operator('101', [{ trunk: 'callee' }, { callee: '+33612345678' }, { dialled: '+33612345678' }]))
    expect(await p.callBetweenExtensions('op')).toEqual({ callId: 'op', extension: '101', number: '+33612345678' })
    sips.state.dialogContexts.set('op', operator('+33142000000', [{ trunk: 'caller' }, { callee: '103' }, { cli: '+33142000000' }]))
    expect(await p.callBetweenExtensions('op')).toEqual({ callId: 'op', extension: '103', number: '+33142000000' })
    // Hidden number (no `cli`, the From still has it), a mailbox, a number that is not one, an extension that is not: external.
    sips.state.dialogContexts.set('op', operator('+33142000000', [{ trunk: 'caller' }, { callee: '103' }]))
    expect(await p.callBetweenExtensions('op')).toBe('external')
    sips.state.dialogContexts.set('op', operator('+33142000000', [{ trunk: 'caller' }, { callee: '103' }, { cli: '+33142000000' }, { voicemail: '1' }]))
    expect(await p.callBetweenExtensions('op')).toBe('external')
    sips.state.dialogContexts.set('op', operator('101', [{ trunk: 'callee' }, { dialled: '112' }]))
    expect(await p.callBetweenExtensions('op')).toBe('external')
    sips.state.dialogContexts.set('op', operator('101', [{ trunk: 'callee' }, { dialled: '+33 6;12' }]))
    expect(await p.callBetweenExtensions('op')).toBe('external')
    sips.state.dialogContexts.set('op', operator('+33142000000', [{ trunk: 'caller' }, { callee: 'ab' }, { cli: '+33142000000' }]))
    expect(await p.callBetweenExtensions('op')).toBe('external')
    // Ringing; answered before OpenSIPS kept the tag of the answer; to oneself; a name no extension has; unknown.
    sips.state.dialogContexts.set('early', dialog('early', { state: 2 }))
    sips.state.dialogContexts.set('untagged', dialog('untagged', {}, [{ callee: '103' }]))
    sips.state.dialogContexts.set('self', dialog('self', { from_uri: 'sip:103@sip.example.test' }))
    sips.state.dialogContexts.set('odd', dialog('odd', { from_uri: '<sip:alice;x@sip.example.test>' }))
    for (const id of ['early', 'untagged', 'self', 'odd', 'nope']) expect(await p.callBetweenExtensions(id), id).toBeUndefined()
    // Without the MI: no such call.
    expect(await make().callBetweenExtensions('c1')).toBeUndefined()
    // An MI that answers another error, or none at all, cannot say: not "no such call" (review 8b, n°10).
    sips.state.dialogContexts.set('broken', 'fail')
    await expect(p.callBetweenExtensions('broken')).rejects.toMatchObject({ statusCode: 503, code: 'SIP_SERVER_UNAVAILABLE' })
    sips.state.down = true
    await expect(p.callBetweenExtensions('c1')).rejects.toMatchObject({ statusCode: 503, code: 'SIP_SERVER_UNAVAILABLE' })
    sips.state.down = false
  })

  it("reads the dialog of a call a room placed to an extension (step 8d): who it was placed for, who answered, the tags; any other call, one not answered, a phone call is nothing", async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url, timeoutMs: 300 }, logger: quiet })
    cleanups.push(() => p.close())
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    const dialog = (callid: string, over: Record<string, unknown> = {}, values: Record<string, unknown>[] = [{ meet: 'caller' }, { callee: '102' }, { callee_tag: 'tag-b' }]) => ({
      callid, state: 4, from_uri: 'sip:101@sip.example.test', to_uri: 'sip:102@sip.example.test', caller_tag: 'SCL_abc', context: { values }, ...over
    })
    sips.state.dialogContexts.set('r1', dialog('r1'))
    expect(await p.roomCallParties('r1')).toEqual({ callId: 'r1', caller: '101', callerTag: 'SCL_abc', callee: '102', calleeTag: 'tag-b' })
    sips.state.dialogContexts.set('phone', dialog('phone', {}, [{ callee: '102' }, { callee_tag: 'tag-b' }]))
    sips.state.dialogContexts.set('ringing', dialog('ringing', { state: 2 }))
    sips.state.dialogContexts.set('trunk', dialog('trunk', {}, [{ meet: 'caller' }, { callee: '+33612345678' }, { callee_tag: 'b' }]))
    for (const id of ['phone', 'ringing', 'trunk', 'nope']) expect(await p.roomCallParties(id), id).toBeUndefined()
    sips.state.dialogContexts.set('broken', 'fail')
    await expect(p.roomCallParties('broken')).rejects.toMatchObject({ statusCode: 503 })
    expect(await make().roomCallParties('r1')).toBeUndefined()
  })

  it('ends a call OpenSIPS has by its Call-ID (MI dlg_end_dlg, review 8b, n°3), saying whether it was answered or still ringing (third review 8b, n°1); one it no longer has is no error, and said (second review 8b, n°1)', async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url, timeoutMs: 300 }, logger: quiet })
    cleanups.push(() => p.close())
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    sips.state.dialogContexts.set('diverted@192.0.2.30', { callid: 'diverted@192.0.2.30', state: 4, caller_tag: 'x', from_uri: 'sip:101@sip.example.test', context: { values: [] } })
    expect(await p.endRoomCall('diverted@192.0.2.30')).toBe('answered')
    expect(sips.requests.filter(r => r.method === 'dlg_list_ctx').map(r => r.params)).toContainEqual({ callid: 'diverted@192.0.2.30' })
    expect(sips.requests.find(r => r.method === 'dlg_end_dlg')?.params).toEqual({ dialog_id: 'diverted@192.0.2.30' })
    expect(sips.state.dialogContexts.has('diverted@192.0.2.30')).toBe(false)
    expect(await p.endRoomCall('diverted@192.0.2.30')).toBeUndefined()
    // Still ringing (early, 2): cancelled, and said so.
    sips.state.dialogContexts.set('early@192.0.2.30', { callid: 'early@192.0.2.30', state: 2, caller_tag: 'x', from_uri: 'sip:101@sip.example.test', context: { values: [] } })
    expect(await p.endRoomCall('early@192.0.2.30')).toBe('ringing')
    expect(sips.state.dialogContexts.has('early@192.0.2.30')).toBe(false)
    // An MI that answers another error than "no such dialog" is no answer.
    sips.state.dialogContexts.set('broken@192.0.2.30', 'fail')
    await expect(p.endRoomCall('broken@192.0.2.30')).rejects.toBeTruthy()
    await expect(make().endRoomCall('x')).rejects.toMatchObject({ statusCode: 501 })
  })

  it("reads the access number of Meet's rooms OpenSIPS was started with, or says it cannot (step 8, review n°12)", async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url, timeoutMs: 300 }, logger: { info: () => undefined, warn: () => undefined } })
    cleanups.push(() => p.close())
    await p.getCapabilities()
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    sips.state.shv = [{ name: 'meet_on', type: 1, value: 1 }, { name: 'meet_number', type: 2, value: '8000' }, { name: 'other', type: 1, value: 3 }]
    expect(await p.getMeetAccess()).toEqual({ number: '8000' })
    sips.state.shv = [{ name: 'meet_on', type: 1, value: 0 }, { name: 'meet_number', type: 2, value: '8000' }]
    expect(await p.getMeetAccess()).toEqual({})
    // An OpenSIPS of before step 8: it cannot say.
    sips.state.shv = [{ name: 'other', type: 1, value: 3 }]
    expect(await p.getMeetAccess()).toBeUndefined()
    sips.state.shv = undefined
    await expect(p.getMeetAccess()).rejects.toThrow()
    // Without the MI: it cannot say.
    expect(await make().getMeetAccess()).toBeUndefined()
  })

  it('reads whether OpenSIPS sends calls to the mailboxes, or says it cannot (step 11a)', async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url, timeoutMs: 300 }, logger: { info: () => undefined, warn: () => undefined } })
    cleanups.push(() => p.close())
    await p.getCapabilities()
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    sips.state.shv = [{ name: 'wazo_on', type: 1, value: 1 }, { name: 'meet_on', type: 1, value: 0 }]
    expect(await p.getVoicemailAccess()).toBe(true)
    sips.state.shv = [{ name: 'wazo_on', type: 1, value: 0 }]
    expect(await p.getVoicemailAccess()).toBe(false)
    // The shape of other versions of OpenSIPS, read as well.
    sips.state.shvAs = 'VARs'
    expect(await p.getVoicemailAccess()).toBe(false)
    sips.state.shv = [{ name: 'wazo_on', type: 1, value: 1 }]
    expect(await p.getVoicemailAccess()).toBe(true)
    sips.state.shvAs = 'lists'
    // An OpenSIPS of before step 11a: it cannot say.
    sips.state.shv = [{ name: 'meet_on', type: 1, value: 1 }]
    expect(await p.getVoicemailAccess()).toBeUndefined()
    expect(await make().getVoicemailAccess()).toBeUndefined()
    // With the longest call to a mailbox, as the Gateway compares it at its start.
    sips.state.shv = [{ name: 'wazo_on', type: 1, value: 1 }, { name: 'vm_max_sec', type: 1, value: 120 }]
    expect(await p.getVoicemailSettings()).toEqual({ on: true, maxCallSec: 120 })
    sips.state.shv = [{ name: 'wazo_on', type: 1, value: 0 }]
    expect(await p.getVoicemailSettings()).toEqual({ on: false })
    sips.state.shv = [{ name: 'wazo_on', type: 1, value: 1 }, { name: 'vm_max_sec', type: 1, value: 'x' }]
    expect(await p.getVoicemailSettings()).toEqual({ on: true })
    sips.state.shv = [{ name: 'meet_on', type: 1, value: 1 }]
    expect(await p.getVoicemailSettings()).toBeUndefined()
    expect(await make().getVoicemailSettings()).toBeUndefined()
  })

  it('asks OpenSIPS how the trunks are doing (step 7): its servers and registrations, nothing else of its answers', async () => {
    const registration = { aor: 'sip:0033199000100@operator.example', contact: 'sip:0033199000100@192.0.2.10:5070', registrar: 'sip:operator.example' }
    let sets: Awaited<ReturnType<TrunkTables['sets']>> = [
      { id: 'operator', setid: 1, registration },
      { id: 'backup', setid: 2 }
    ]
    const trunks = { set: async () => ({ dispatcher: false, registrant: false }), sets: async () => sets } as unknown as TrunkTables
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    sips.state.dispatcher.PARTITIONS[0]!.SETS.push(
      { id: 1, Destinations: [{ URI: 'sip:192.0.2.20:5060', state: 'Active', first_hit_counter: 3, socket: 'udp:127.0.0.1:5070' }, { URI: 'sip:192.0.2.21', state: 'Probing', first_hit_counter: 0 }] },
      { id: 1001, Destinations: [{ URI: 'sip:192.0.2.30', state: 'Active' }] },
      { id: 2, Destinations: [{ URI: 'sip:backup.operator.example', state: 'Inactive' }] }
    )
    sips.state.registrants.set(registration.aor, ['REGISTERED_STATE'])
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url, timeoutMs: 300 }, trunks, logger: quiet })
    cleanups.push(() => p.close())
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    const status = await p.getTrunkStatus()
    expect(status).toEqual([
      { id: 'operator', registration: { state: 'registered' }, servers: [{ address: '192.0.2.20:5060', state: 'up' }, { address: '192.0.2.21', state: 'probing' }] },
      { id: 'backup', servers: [{ address: 'backup.operator.example', state: 'disabled' }] }
    ])
    // Nothing of the address of record, the binding or the sockets goes out.
    expect(JSON.stringify(status)).not.toMatch(/0033199000100|5070|192\.0\.2\.30/)
    // Only the tenant's registration is asked for: all those of the platform do not fit in one answer of the MI.
    expect(sips.requests.filter(r => r.method === 'reg_list').map(r => r.params)).toEqual([registration])
    // OpenSIPS has not loaded it yet: the servers alone.
    sips.state.registrants.clear()
    expect((await p.getTrunkStatus())![0]).toEqual({ id: 'operator', servers: status![0]!.servers })
    // Without a trunk that registers, reg_list is not asked; without trunks, nothing is.
    sets = [{ id: 'backup', setid: 2 }]
    const asked = sips.requests.length
    await p.getTrunkStatus()
    expect(sips.requests.slice(asked).map(r => r.method)).toEqual(['ds_list'])
    sets = []
    expect(await p.getTrunkStatus()).toEqual([])
    expect(sips.requests.length).toBe(asked + 1)
    // OpenSIPS not answering: it fails, not a status made up.
    sets = [{ id: 'backup', setid: 2 }]
    sips.state.down = true
    await expect(p.getTrunkStatus()).rejects.toThrow()
    // Without the MI: unknown; without the tables: no trunk on this platform.
    expect(await new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', trunks }).getTrunkStatus()).toBeUndefined()
    await expect(make().getTrunkStatus()).rejects.toMatchObject({ statusCode: 501 })
  })

  it('writes the outbound rules where OpenSIPS reads them, and has it reload its thresholds only when they changed (step 6b)', async () => {
    const writes: unknown[] = []
    let changed = { fraud: true }
    const outbound = { set: async (...args: unknown[]) => (writes.push(args), changed) } as unknown as OutboundTables
    const trunks = { set: async () => ({ dispatcher: false, registrant: false }) } as unknown as TrunkTables
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const warnings: string[] = []
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url, timeoutMs: 300 }, trunks, outbound, logger: { info: () => undefined, warn: m => void warnings.push(m) } })
    cleanups.push(() => p.close())
    expect((await p.getCapabilities()).outboundPolicy).toBe(true)
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    const reloads = () => sips.requests.map(r => r.method).filter(m => m === 'fraud_reload')
    const profiles = [{ id: 'national', allowed: ['fixed' as const, 'mobile' as const] }]
    await p.setOutboundPolicy({ defaultProfile: 'national' }, profiles, [{ userId: 'alice', profileId: 'national' }])
    expect(writes).toEqual([[{ defaultProfile: 'national' }, profiles, [{ userId: 'alice', profileId: 'national' }]]])
    expect(reloads()).toHaveLength(1)
    // Profiles, caps, who has which: read call by call, nothing to reload.
    changed = { fraud: false }
    await p.setOutboundPolicy({}, profiles, [])
    expect(reloads()).toHaveLength(1)
    // OpenSIPS not answering: written, not applied (502), asked again at the next change whatever it changes.
    sips.state.down = true
    changed = { fraud: true }
    await expect(p.setOutboundPolicy({}, [], [])).rejects.toMatchObject({ statusCode: 502, code: 'OUTBOUND_RELOAD_FAILED' })
    expect(warnings.at(-1)).toMatch(/^OpenSIPS: thresholds written, fraud_reload failed/)
    sips.state.down = false
    changed = { fraud: false }
    await p.setOutboundPolicy({}, [], [])
    expect(reloads().length).toBeGreaterThanOrEqual(2)
    const after = reloads().length
    await p.setOutboundPolicy({}, [], [])
    expect(reloads()).toHaveLength(after)
    // Without the tables, or without trunks: no outbound rules on this platform.
    expect((await make().getCapabilities()).outboundPolicy).toBe(false)
    await expect(make().setOutboundPolicy({}, [], [])).rejects.toMatchObject({ statusCode: 501 })
  })

  it('a new fraud profile applies at once: OpenSIPS drops the cached tenant of the domain after reloading the thresholds, and a refusal of it does not fail the change (step 6b)', async () => {
    const outbound = { set: async () => ({ fraud: true }) } as unknown as OutboundTables
    const trunks = { set: async () => ({ dispatcher: false, registrant: false }) } as unknown as TrunkTables
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const warnings: string[] = []
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'Sip.Example.TEST', sipSecretFor: async () => 's', events: { miUrl: sips.url, timeoutMs: 300 }, trunks, outbound, logger: { info: () => undefined, warn: m => void warnings.push(m) } })
    cleanups.push(() => p.close())
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    await p.setOutboundPolicy({}, [], [])
    const methods = sips.requests.map(r => r.method)
    expect(methods.lastIndexOf('cache_remove')).toBeGreaterThan(methods.indexOf('fraud_reload'))
    expect(sips.requests.find(r => r.method === 'cache_remove')!.params).toEqual({ system: 'local', attr: 'dom:sip.example.test' })
    // The cache refusing: the thresholds are applied (within 30 s), the change stands.
    sips.state.cacheError = { code: 500, message: 'Internal error' }
    await expect(p.setOutboundPolicy({}, [], [])).resolves.toBeUndefined()
    expect(warnings.at(-1)).toMatch(/not removed/)
  })

  it('subscribes to the thresholds and caps of the calls to the public network, and hands their alerts on, never as a call', async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url }, logger: quiet })
    cleanups.push(() => p.close())
    const got: RoutedEvent[] = []
    void (async () => {
      for await (const e of p.subscribe()) got.push(e)
    })()
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    for (const e of ['E_FRD_WARNING', 'E_FRD_CRITICAL', 'E_TWAKEPHONE_LIMIT', 'E_TWAKEPHONE_RIGHTS', 'E_TWAKEPHONE_EMERGENCY', 'E_TWAKEPHONE_PIN', 'E_TWAKEPHONE_VMCAP']) expect(sips.subscriptions.map(s => s.event)).toContain(e)
    sips.push('E_FRD_CRITICAL', { param: 'total-calls', value: 500, threshold: 500, user: '101', called_number: '442079460123', rule_id: 2, profile_id: 1 })
    sips.push('E_TWAKEPHONE_LIMIT', { caller: '102', number: '+33639980001', param: 'dailyMinutes', scope: 'tenant', callid: 'x1' })
    // Review 6b, n°11: a number outside the caller's rights, and emergency calls in a row (the third raises it).
    sips.push('E_TWAKEPHONE_RIGHTS', { caller: '103', number: '+442079460123', param: 'international', callid: 'x2' })
    for (const id of ['e1', 'e2', 'e3']) sips.push('E_TWAKEPHONE_EMERGENCY', { caller: '104', number: '112', callid: id })
    await until('the alerts', () => got.filter(e => e.event.type === 'alert.raised').length === 4)
    expect(got.map(e => [e.extension, e.event.type === 'alert.raised' ? e.event.payload.alert : e.event.type])).toEqual([
      ['101', { kind: 'fraud-critical', param: 'dailyAttempts', scope: 'user', value: 500, threshold: 500, extension: '101', number: '+442079460123' }],
      ['102', { kind: 'limit', param: 'dailyMinutes', scope: 'tenant', extension: '102', number: '+33639980001' }],
      ['103', { kind: 'rights', param: 'international', scope: 'user', extension: '103', number: '+442079460123' }],
      ['104', { kind: 'emergency', param: 'burst', scope: 'user', value: 3, threshold: 3, extension: '104', number: '112' }]
    ])
  })

  it('says it is degraded while OpenSIPS\'s tables cannot count what the caps need, and why (review 6b)', () => {
    let problem: string | undefined = 'acc.external is missing'
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', schemaProblem: () => problem, logger: quiet })
    expect(p.getStatus()).toBe('DEGRADED')
    expect(p.getStatusReason()).toBe('acc.external is missing')
    problem = undefined
    expect(p.getStatus()).toBe('CONNECTED')
  })

  it('writes who can be woken where OpenSIPS reads it, only while it hears the events that say whom to wake', async () => {
    const written: string[] = []
    const pushTargets = {
      set: async (t: { extension: string; userId: string }[]) => void written.push(`set ${t.map(h => `${h.extension}=${h.userId}`).join(',')}`),
      reconcile: async (t: { extension: string; userId: string }[]) => void written.push(`reconcile ${t.map(h => `${h.extension}=${h.userId}`).join(',')}`),
      setOne: async (t: { extension: string; userId: string }, on: boolean) => void written.push(`one ${t.extension}=${t.userId} ${on}`),
      keepAlive: async (sec: number) => void written.push(`alive ${sec}`),
      release: async () => void written.push('release')
    } as unknown as PushTargets
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url }, pushTargets, logger: quiet })
    expect((await p.getCapabilities()).push).toBe(true)
    await p.setWakeable([{ extension: '102', userId: 'jean' }])
    await p.syncExtensions([{ extension: '102', userId: 'jean' }])
    // One person's browser, alone: their row only.
    await p.setWakeableOne({ extension: '103', userId: 'bob' }, true)
    await p.setWakeableOne({ extension: '103', userId: 'bob' }, false)
    expect(written.filter(w => !w.startsWith('alive'))).toEqual(['set 102=jean', 'reconcile 102=jean', 'one 103=bob true', 'one 103=bob false'])
    // The rows live as long as the subscription to the events (each renewal), and no longer once it stops.
    await vi.waitFor(() => expect(written).toContain('alive 120'))
    await p.close()
    expect(written.at(-1)).toBe('release')
    // Without the events, nobody would hear whom to wake: nobody can be (OpenSIPS would hold calls for nothing).
    const deaf = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', pushTargets })
    expect((await deaf.getCapabilities()).push).toBe(false)
    await deaf.setWakeable([{ extension: '102', userId: 'jean' }])
    expect(written.at(-1)).toBe('set ')
    await deaf.setWakeableOne({ extension: '103', userId: 'bob' }, true)
    expect(written.at(-1)).toBe('one 103=bob false')
    // Without the table, nothing to write.
    expect((await make().getCapabilities()).push).toBe(false)
    await make().setWakeable([{ extension: '102', userId: 'jean' }])
  })

  it('subscribes to the wake event and hands it to the person to wake', async () => {
    const sips = await fakeOpensips()
    cleanups.push(sips.close)
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', events: { miUrl: sips.url }, logger: quiet })
    cleanups.push(() => p.close())
    const got: RoutedEvent[] = []
    void (async () => {
      for await (const e of p.subscribe()) got.push(e)
    })()
    await until('the subscription', () => p.getStatus() === 'CONNECTED')
    expect(sips.subscriptions.map(s => s.event)).toContain('E_TWAKEPHONE_WAKE')
    sips.push('E_TWAKEPHONE_CALLING', { callid: 'w1', caller: '101', callee: '102', dialled: '102' })
    sips.push('E_TWAKEPHONE_WAKE', { callid: 'w1', caller: '101', callee: '102', dialled: '102', wait: 30 })
    await until('the wake', () => got.some(e => e.event.type === 'call.wake'))
    expect(got.find(e => e.event.type === 'call.wake')).toMatchObject({ extension: '102', event: { payload: { waitSec: 30, call: { id: 'w1', remoteNumber: '101', direction: 'inbound' } } } })
  })

  it('keeps the choice out of the tracker when the table refuses it', async () => {
    const rules = { setDnd: async () => Promise.reject(Object.assign(new Error('the message must be one line'), { statusCode: 400 })) } as unknown as CallRules
    const p = make(rules)
    await expect(p.setPresence(user, { status: 'dnd', source: 'user', message: 'x' })).rejects.toMatchObject({ statusCode: 400 })
    expect(p['tracker'].userPresences().size).toBe(0)
  })

  it('restores the choices the Gateway kept, and forgets every other one, here and in the table', async () => {
    const db = fakeRules()
    const p = make(db.rules)
    cleanups.push(() => p.close())
    // 103 chose "do not disturb" before the extension went to someone else; 104's was left in the table.
    await p.setPresence({ ...user, extension: '103' }, { status: 'dnd', source: 'user' })
    db.dnd.set('104', {})
    db.calls.splice(0)
    const bob = { ...user, id: 'bob', extension: '102' }
    const carol = { ...user, id: 'carol', extension: undefined }
    await p.restorePresences([
      { user, presence: { status: 'dnd', source: 'user', message: 'En congé' } },
      { user: bob, presence: { status: 'away', source: 'user' } },
      { user: carol, presence: { status: 'dnd', source: 'user' } }
    ])
    // Bob's absence is the Gateway's alone: nothing in the table for it.
    expect(db.calls).toEqual(['clear except 101', 'dnd 101 {"message":"En congé"}'])
    expect([...db.dnd.keys()]).toEqual(['101'])
    expect([...p['tracker'].userPresences().keys()].sort()).toEqual(['101', '102'])
    expect((await p.getPresence(carol)).status).toBe('dnd')
  })

  it('tells the end of a chosen presence when it comes, without anyone asking', async () => {
    const p = make()
    cleanups.push(() => p.close())
    const tracker = p['tracker']
    await p.setPresence(user, { status: 'dnd', source: 'user', until: new Date(Date.now() + 150).toISOString() })
    await p.setPresence({ ...user, extension: '102' }, { status: 'away', source: 'user', until: new Date(Date.now() + 300).toISOString() })
    expect(tracker['userPresence'].size).toBe(2)
    await until('the first end', () => tracker['userPresence'].size === 1)
    await until('the second end', () => tracker['userPresence'].size === 0)
    expect(p['expiryTimer']).toBeDefined()
    expect(tracker.nextUserPresenceEnd()).toBeUndefined()
    // One without extension: its end holds too.
    const noExtension = { ...user, extension: undefined }
    await p.setPresence(noExtension, { status: 'away', source: 'user', until: new Date(Date.now() - 1).toISOString() })
    expect((await p.getPresence(noExtension)).status).toBe('available')
  })
})

describe('AsyncQueue', () => {
  it('keeps at most its bound waiting, drops the rest and says so once per overflow', async () => {
    const drops: number[] = []
    const q = new AsyncQueue<number>(3, n => drops.push(n))
    for (let i = 0; i < 6; i++) q.push(i)
    expect(q.dropped).toBe(3)
    expect(drops).toEqual([1])
    const it = q[Symbol.asyncIterator]()
    expect([(await it.next()).value, (await it.next()).value, (await it.next()).value]).toEqual([0, 1, 2])
    // Drained: the next overflow is told again.
    for (let i = 0; i < 5; i++) q.push(i)
    expect(drops).toEqual([1, 4])
    q.close()
  })

  it('drops what can be dropped first: the oldest presence makes room for a call event, a new presence is dropped', async () => {
    const q = new AsyncQueue<string>(3, undefined, s => s.startsWith('presence'))
    for (const s of ['presence1', 'call1', 'presence2', 'call2', 'presence3', 'call3', 'call4']) q.push(s)
    // presence1 then presence2 made room for call2 and call3; presence3 was dropped; call4 had no room left.
    expect(q.dropped).toBe(4)
    const it = q[Symbol.asyncIterator]()
    expect([(await it.next()).value, (await it.next()).value, (await it.next()).value]).toEqual(['call1', 'call2', 'call3'])
    q.close()
  })

  it('a provider queue drops the presences before the call events when the Gateway does not keep up', () => {
    const p = new OpensipsProvider({ websocketUrl: 'wss://sip.example.test', domain: 'sip.example.test', sipSecretFor: async () => 's', logger: quiet })
    const q = p['queue']
    expect(q['droppable']({ extension: '101', event: { type: 'presence.changed', timestamp: '', payload: { userId: '', presence: { status: 'busy', source: 'telephony' } } } })).toBe(true)
    expect(q['droppable']({ extension: '101', event: { type: 'call.ended', timestamp: '', payload: { call: { id: 'c', direction: 'inbound', state: 'ended', remoteNumber: '102', startedAt: '' } } } })).toBe(false)
  })
})
