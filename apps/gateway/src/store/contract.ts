import { describe, expect, it } from 'vitest'
import type { OperatorCdr } from '@twake/telephony-types'
import { EVERY_TENANT, WEBHOOK_STATE_ROLE, type FencedLease, type HistoryEntry, type HistoryNearQuery, type NewTranscript, type RecordingRecord, RecordingUnderWay, type Store, type TicketIdentity, type TrunkRecord, type WebhookDeliveryRecord, type WebhookSubscriptionRecord } from './types.js'
import { EMPTY_OUTBOUND, outboundVersion } from '../outbound.js'

const entry = (over: Partial<HistoryEntry>): HistoryEntry => ({
  tenantId: 'A', userId: 'alice', callId: 'c1', direction: 'outbound', remoteNumber: '+33612345678',
  startedAt: '2026-10-05T10:00:00.000Z', endedAt: '2026-10-05T10:01:00.000Z', durationSec: 60, state: 'ended', answered: true, ...over
})

/** Behaviour every Store must have, in particular the isolation between tenants. */
/**
 * What a Gateway replica needs of the Store to share its state with the others (HA). Not on `Store` yet: the contract
 * names it, the implementation gives it.
 */
export interface SharedStore extends Store {
  /** Keeps the identity a WebSocket ticket stands for, `ttlMs` from now on the store's clock. */
  putTicket(ticket: string, identity: TicketIdentity, ttlMs: number): Promise<void>
  /** The identity of the ticket, once: whichever Gateway asks, the ticket is burnt either way; null if unknown, used or late. */
  takeTicket(ticket: string): Promise<TicketIdentity | null>
  /** A session the SSO ended, refused by every Gateway until `expiresAt`. */
  revokeSession(sessionId: string, expiresAt: Date): Promise<void>
  isSessionRevoked(sessionId: string): Promise<boolean>
  /** Runs `work` unless another Gateway (or this one) runs the same `job` now; whether it ran. The hold ends with `work`, thrown or not. */
  runExclusive(job: string, work: () => Promise<void>): Promise<boolean>
  /** True when `count` events more fit in `limit` per `windowMs` for `key`, whichever Gateway counts them; then they count, otherwise none do. */
  allowRate(key: string, count: number, limit: number, windowMs: number): Promise<boolean>
}

const wait = (ms: number) => new Promise(r => setTimeout(r, ms))

/** `replica` is a second Store on the same data: another Gateway of the same deployment (the same store, in memory). */
export const storeContract = (name: string, make: () => Promise<Store>, replica: (of: Store) => Promise<Store> = async s => s) =>
  describe(`${name} store contract`, () => {
    it('keeps provider configs and upserts per tenant and site', async () => {
      const s = await make()
      await s.upsertProvider({ tenantId: 'A', type: 'opensips', config: { mi: { host: 'x' } } })
      await s.upsertProvider({ tenantId: 'A', type: 'opensips', config: { mi: { host: 'y' } } })
      await s.upsertProvider({ tenantId: 'B', type: 'opensips', config: { mi: { host: 'z' } } })
      const all = await s.listProviders()
      expect(all).toHaveLength(2)
      expect(all.find(p => p.tenantId === 'A')?.config).toEqual({ mi: { host: 'y' } })
      // Suspended and served again: the configuration is kept.
      await s.upsertProvider({ tenantId: 'B', type: 'opensips', config: { mi: { host: 'z' } }, suspended: true })
      expect((await s.listProviders()).map(p => [p.tenantId, p.suspended])).toEqual([['A', undefined], ['B', true]])
      await s.upsertProvider({ tenantId: 'B', type: 'opensips', config: { mi: { host: 'z' } } })
      expect((await s.listProviders()).find(p => p.tenantId === 'B')).toEqual({ tenantId: 'B', site: 'default', type: 'opensips', config: { mi: { host: 'z' } } })
      await s.close()
    })

    it('keeps the operator and voicemail configuration per tenant and per kind, replaced on upsert, deleted one at a time', async () => {
      const s = await make()
      const record = (tenantId: string, kind: 'operator' | 'voicemail', mark: string) => ({ tenantId, kind, type: kind === 'operator' ? 'ovh' : 'wazo', config: { mark }, secretsEnc: `enc-${mark}` })
      expect(await s.getTenantIntegration('A', 'operator')).toBeUndefined()
      await s.upsertTenantIntegration(record('A', 'operator', 'a1'))
      await s.upsertTenantIntegration(record('A', 'voicemail', 'a-vm'))
      await s.upsertTenantIntegration(record('B', 'operator', 'b1'))
      expect(await s.getTenantIntegration('A', 'operator')).toEqual(record('A', 'operator', 'a1'))
      expect(await s.getTenantIntegration('B', 'voicemail')).toBeUndefined()
      await s.upsertTenantIntegration(record('A', 'operator', 'a2'))
      expect(await s.getTenantIntegration('A', 'operator')).toEqual(record('A', 'operator', 'a2'))
      expect((await s.listTenantIntegrations('operator')).map(i => `${i.tenantId}:${(i.config as { mark: string }).mark}`).sort()).toEqual(['A:a2', 'B:b1'])
      expect((await s.listTenantIntegrations('voicemail')).map(i => i.tenantId)).toEqual(['A'])
      await s.deleteTenantIntegration('A', 'operator')
      expect(await s.getTenantIntegration('A', 'operator')).toBeUndefined()
      expect(await s.getTenantIntegration('A', 'voicemail')).toEqual(record('A', 'voicemail', 'a-vm'))
      expect(await s.getTenantIntegration('B', 'operator')).toEqual(record('B', 'operator', 'b1'))
      await s.close()
    })

    it('maps users and extensions inside a tenant only', async () => {
      const s = await make()
      await s.upsertMapping({ tenantId: 'A', userId: 'alice', extension: '101' })
      await s.upsertMapping({ tenantId: 'B', userId: 'alice', extension: '101' }) // same numbers are fine across tenants
      expect((await s.getMappingByUser('A', 'alice'))?.extension).toBe('101')
      expect((await s.getMappingByExtension('B', '101'))?.tenantId).toBe('B')
      expect(await s.getMappingByUser('C', 'alice')).toBeNull()
      await expect(s.upsertMapping({ tenantId: 'A', userId: 'bob', extension: '101' })).rejects.toThrow()
      await s.close()
    })

    it('lists and deletes mappings per tenant, keeping department, source and sync time', async () => {
      const s = await make()
      await s.upsertMapping({ tenantId: 'A', userId: 'alice', extension: '101' })
      await s.upsertMapping({ tenantId: 'A', userId: 'bob', extension: '102', displayName: 'Bob', department: 'Support', source: 'event', syncedAt: '2026-10-14T10:00:00.000Z' })
      await s.upsertMapping({ tenantId: 'B', userId: 'carol', extension: '101', source: 'event' })
      expect(await s.getMappingByUser('B', 'carol')).toMatchObject({ source: 'event' })
      const a = await s.listMappings('A')
      expect(a.map(m => m.userId)).toEqual(['alice', 'bob'])
      expect(a[0]?.source ?? 'manual').toBe('manual')
      expect(a[1]).toMatchObject({ extension: '102', displayName: 'Bob', department: 'Support', source: 'event', syncedAt: '2026-10-14T10:00:00.000Z' })
      await s.deleteMapping('A', 'alice')
      await s.deleteMapping('A', 'nobody')
      expect((await s.listMappings('A')).map(m => m.userId)).toEqual(['bob'])
      expect(await s.getMappingByUser('A', 'alice')).toBeNull()
      expect((await s.listMappings('B')).map(m => m.userId)).toEqual(['carol'])
      // The extension freed by the delete can be taken by someone else.
      await s.upsertMapping({ tenantId: 'A', userId: 'dave', extension: '101' })
      await s.close()
    })

    it('changes the mappings of a tenant at once: the removals first, then the writes, a write refused left out alone', async () => {
      const s = await make()
      await s.upsertMapping({ tenantId: 'A', userId: 'alice', extension: '101' })
      await s.upsertMapping({ tenantId: 'A', userId: 'bob', extension: '102' })
      await s.upsertMapping({ tenantId: 'A', userId: 'carol', extension: '103' })
      await s.upsertMapping({ tenantId: 'B', userId: 'alice', extension: '201' })
      await s.deleteHistory('A', 'bob', ['+33199000102'])
      await s.deleteHistory('A', 'carol', ['+33199000103'])
      // Alice and Bob swap (their rows let go first, which frees the extensions), Carol leaves; Dave and Erin both
      // want Carol's 103: the first written takes it, the other is refused, and nothing else is undone.
      const { failed } = await s.applyMappings('A', {
        remove: [{ userId: 'alice' }, { userId: 'bob' }, { userId: 'carol', left: true }],
        write: [
          { tenantId: 'A', userId: 'alice', extension: '102' },
          { tenantId: 'A', userId: 'bob', extension: '101' },
          { tenantId: 'A', userId: 'dave', extension: '103' },
          { tenantId: 'A', userId: 'erin', extension: '103' }
        ]
      })
      expect(failed.map(f => f.userId)).toEqual(['erin'])
      expect((await s.listMappings('A')).map(m => `${m.userId}:${m.extension}`)).toEqual(['alice:102', 'bob:101', 'dave:103'])
      expect((await s.listMappings('B')).map(m => `${m.userId}:${m.extension}`)).toEqual(['alice:201'])
      // As deleteMapping: the erasure of who was given another extension kept, of who left gone.
      expect(await s.historyErasedAt('A', 'bob')).toBeDefined()
      expect(await s.historyErasedAt('A', 'carol')).toBeUndefined()
      await expect(s.applyMappings('A', { remove: [], write: [{ tenantId: 'B', userId: 'x', extension: '209' }] })).rejects.toThrow(/another tenant/)
      await s.close()
    })

    it('never shows the history of another tenant or another user', async () => {
      const s = await make()
      await s.addHistory(entry({ callId: 'a1' }))
      await s.addHistory(entry({ tenantId: 'B', callId: 'b1' }))
      await s.addHistory(entry({ userId: 'bob', callId: 'a2' }))
      expect((await s.listHistory('A', 'alice')).items.map(e => e.callId)).toEqual(['a1'])
      expect((await s.listHistory('B', 'alice')).items.map(e => e.callId)).toEqual(['b1'])
      expect((await s.listHistory('C', 'alice')).items).toEqual([])
      await s.close()
    })

    it('keeps whether a call was a conference\'s (step 8b), and only then says so', async () => {
      const s = await make()
      await s.addHistory(entry({ callId: 'conf', conference: true, direction: 'inbound', remoteNumber: '101' }))
      await s.addHistory(entry({ callId: 'plain', startedAt: '2026-10-05T09:00:00.000Z' }))
      const { items } = await s.listHistory('A', 'alice')
      expect(items.map(e => [e.callId, e.conference])).toEqual([
        ['conf', true],
        ['plain', undefined]
      ])
      await s.close()
    })

    it('keeps whether a mailbox took a call (step 11a), and only then says so', async () => {
      const s = await make()
      await s.addHistory(entry({ callId: 'vm', voicemail: true, answered: true, durationSec: 12 }))
      await s.addHistory(entry({ callId: 'plain', startedAt: '2026-10-05T09:00:00.000Z' }))
      const { items } = await s.listHistory('A', 'alice')
      expect(items.map(e => [e.callId, e.voicemail, e.answered])).toEqual([
        ['vm', true, true],
        ['plain', undefined, expect.any(Boolean)]
      ])
      await s.close()
    })

    it('keeps the group a call came through, with its name when it was known, and only then says so', async () => {
      const s = await make()
      await s.addHistory(entry({ callId: 'named', direction: 'inbound', group: { number: '200', name: 'Accueil' } }))
      await s.addHistory(entry({ callId: 'unnamed', direction: 'inbound', startedAt: '2026-10-05T09:30:00.000Z', group: { number: '200' } }))
      await s.addHistory(entry({ callId: 'plain', startedAt: '2026-10-05T09:00:00.000Z' }))
      const { items } = await s.listHistory('A', 'alice')
      expect(items.map(e => [e.callId, e.group])).toEqual([
        ['named', { number: '200', name: 'Accueil' }],
        ['unnamed', { number: '200' }],
        ['plain', undefined]
      ])
      await s.close()
    })

    it('is idempotent on the call id', async () => {
      const s = await make()
      await s.addHistory(entry({}))
      await s.addHistory(entry({ durationSec: 999 }))
      const { items } = await s.listHistory('A', 'alice')
      expect(items).toHaveLength(1)
      expect(items[0]!.durationSec).toBe(60)
      await s.close()
    })

    it('does not count an inbound call the user declined as missed, and lists the declined ones apart', async () => {
      const s = await make()
      await s.addHistory(entry({ callId: 'declined', direction: 'inbound', answered: false, durationSec: 0, state: 'rejected', remoteNumber: '102' }))
      await s.addHistory(entry({ callId: 'missed', direction: 'inbound', answered: false, durationSec: 0, state: 'missed', remoteNumber: '103', startedAt: '2026-10-05T11:00:00.000Z' }))
      // Refused by the callee, seen from the caller: not one this user declined.
      await s.addHistory(entry({ callId: 'refused', direction: 'outbound', answered: false, durationSec: 0, state: 'rejected', remoteNumber: '104', startedAt: '2026-10-05T12:00:00.000Z' }))
      expect((await s.listHistory('A', 'alice', { status: 'missed' })).items.map(e => e.callId)).toEqual(['missed'])
      expect((await s.listHistory('A', 'alice', { status: 'declined' })).items.map(e => e.callId)).toEqual(['declined'])
      await s.close()
    })

    it('filters and paginates, newest first', async () => {
      const s = await make()
      await s.addHistory(entry({ callId: '1', startedAt: '2026-10-05T08:00:00.000Z' }))
      await s.addHistory(entry({ callId: '2', direction: 'inbound', answered: false, durationSec: 0, state: 'missed', startedAt: '2026-10-05T09:00:00.000Z', remoteNumber: '102' }))
      await s.addHistory(entry({ callId: '3', direction: 'inbound', startedAt: '2026-10-05T10:00:00.000Z', remoteNumber: '103' }))
      expect((await s.listHistory('A', 'alice')).items.map(e => e.callId)).toEqual(['3', '2', '1'])
      expect((await s.listHistory('A', 'alice', { status: 'missed' })).items.map(e => e.callId)).toEqual(['2'])
      expect((await s.listHistory('A', 'alice', { direction: 'inbound', status: 'answered' })).items.map(e => e.callId)).toEqual(['3'])
      expect((await s.listHistory('A', 'alice', { number: '102' })).items.map(e => e.callId)).toEqual(['2'])
      expect((await s.listHistory('A', 'alice', { number: '%' })).items).toEqual([]) // wildcard is not interpreted
      const first = await s.listHistory('A', 'alice', { limit: 2 })
      expect(first.items.map(e => e.callId)).toEqual(['3', '2'])
      const second = await s.listHistory('A', 'alice', { limit: 2, before: first.next })
      expect(second.items.map(e => e.callId)).toEqual(['1'])
      expect(second.next).toBeUndefined()
      await s.close()
    })

    it('deletes the history of one user only', async () => {
      const s = await make()
      await s.addHistory(entry({ callId: 'a1' }))
      await s.addHistory(entry({ tenantId: 'B', callId: 'b1' }))
      expect(await s.deleteHistory('A', 'alice')).toBe(1)
      expect((await s.listHistory('A', 'alice')).items).toEqual([])
      expect((await s.listHistory('B', 'alice')).items).toHaveLength(1)
      await s.close()
    })

    it('keeps each record of the operator once, and hands those to reconcile once read a while, oldest first (step 10b)', async () => {
      const s = await make()
      const cdr = (id: string, startedAt: string, over: Partial<OperatorCdr> = {}): OperatorCdr => ({ id, line: '0033972000001', direction: 'inbound', calling: '+33612345678', called: '+33972000001', startedAt, durationSec: 30, ...over })
      await s.addOperatorCdrs('A', 'ovh', [cdr('2', '2026-10-05T10:05:00.000Z'), cdr('1', '2026-10-05T10:00:00.000Z', { forwarded: true })])
      // Read again: kept as first read.
      await s.addOperatorCdrs('A', 'ovh', [cdr('1', '2026-10-05T11:00:00.000Z', { durationSec: 1 })])
      await s.addOperatorCdrs('B', 'ovh', [cdr('1', '2026-10-05T10:00:00.000Z')])
      expect((await s.knownOperatorCdrs('A', 'ovh', ['1', '3', '2'])).sort()).toEqual(['1', '2'])
      expect(await s.knownOperatorCdrs('A', 'other', ['1'])).toEqual([])
      expect(await s.knownOperatorCdrs('A', 'ovh', [])).toEqual([])
      expect(await s.pendingOperatorCdrs('A', 'ovh', '2000-01-01T00:00:00.000Z', 10)).toEqual([])
      const pending = await s.pendingOperatorCdrs('A', 'ovh', new Date(Date.now() + 60_000).toISOString(), 10)
      expect(pending).toEqual([
        { tenantId: 'A', operator: 'ovh', ...cdr('1', '2026-10-05T10:00:00.000Z', { forwarded: true }) },
        { tenantId: 'A', operator: 'ovh', ...cdr('2', '2026-10-05T10:05:00.000Z') }
      ])
      expect(await s.pendingOperatorCdrs('A', 'ovh', new Date(Date.now() + 60_000).toISOString(), 1)).toHaveLength(1)
      await s.close()
    })

    it('settles what became of each record of the operator once, links every entry of a call, adds an entry known from it alone, and counts them (step 10b)', async () => {
      const s = await make()
      const soon = new Date(Date.now() + 60_000).toISOString()
      const cdr = (id: string, over: Partial<OperatorCdr> = {}): OperatorCdr => ({ id, line: 'l1', direction: 'inbound', calling: '+33612345678', called: '+33972000001', startedAt: '2026-10-05T10:00:00.000Z', durationSec: 60, ...over })
      // A call that rang two people (a group), and another one.
      await s.addHistory(entry({ callId: 'g1', direction: 'inbound' }))
      await s.addHistory(entry({ userId: 'bob', callId: 'g1', direction: 'inbound' }))
      await s.addHistory(entry({ callId: 'c2', startedAt: '2026-10-05T11:00:00.000Z' }))
      await s.addHistory(entry({ tenantId: 'B', callId: 'g1' }))
      const near = (over: Partial<HistoryNearQuery> = {}) => s.historyNear('A', { direction: 'inbound', from: '2026-10-05T09:00:00.000Z', to: '2026-10-05T10:30:00.000Z', limit: 10, ...over })
      expect((await near()).map(e => `${e.userId} ${e.callId}`)).toEqual(['alice g1', 'bob g1'])
      await s.addOperatorCdrs('A', 'ovh', [cdr('m'), cdr('m2'), cdr('o'), cdr('u', { direction: 'outbound' }), cdr('f', { forwarded: true }), cdr('gone')])
      const orphan = entry({ userId: 'carol', callId: 'ovh:o', direction: 'inbound', state: 'missed', answered: false, durationSec: 0 })
      await s.settleOperatorCdrs('A', 'ovh', [
        { id: 'm', outcome: 'matched', callId: 'g1' },
        // Another record for the same call: it has one already.
        { id: 'm2', outcome: 'matched', callId: 'g1' },
        { id: 'o', outcome: 'orphan', entry: orphan },
        { id: 'u', outcome: 'unmatched' },
        { id: 'f', outcome: 'forwarded' }
      ])
      // Settled again (another Gateway, a round run twice): the first word stays.
      await s.settleOperatorCdrs('A', 'ovh', [{ id: 'm', outcome: 'unmatched' }, { id: 'o', outcome: 'orphan', entry: { ...orphan, callId: 'ovh:o2' } }])
      const alice = (await s.listHistory('A', 'alice')).items
      expect(alice.find(e => e.callId === 'g1')).toMatchObject({ operator: 'ovh', operatorCdr: 'm' })
      expect(alice.find(e => e.callId === 'c2')?.operatorCdr).toBeUndefined()
      expect((await s.listHistory('A', 'bob')).items[0]).toMatchObject({ callId: 'g1', operator: 'ovh', operatorCdr: 'm' })
      expect((await s.listHistory('A', 'carol')).items).toEqual([{ ...orphan, tenantId: 'A', operator: 'ovh', operatorCdr: 'o', operatorOnly: true }])
      expect((await s.listHistory('B', 'alice')).items[0]?.operatorCdr).toBeUndefined()
      // Reconciled: no longer near a record, unless asked; c2 is outbound.
      expect(await near({ to: '2026-10-05T12:00:00.000Z' })).toEqual([])
      expect((await near({ reconciled: true })).map(e => `${e.userId} ${e.callId}`)).toEqual(['alice g1', 'bob g1'])
      expect((await near({ direction: 'outbound', to: '2026-10-05T12:00:00.000Z' })).map(e => e.callId)).toEqual(['c2'])
      // Known from the operator alone: never near a record.
      expect((await near({ userId: 'carol', reconciled: true })).map(e => e.callId)).toEqual([])
      expect((await s.pendingOperatorCdrs('A', 'ovh', soon, 10)).map(r => r.id)).toEqual(['gone'])
      expect(await s.operatorCdrStats('A', 'ovh', '2026-10-05T00:00:00.000Z')).toEqual({ total: 6, matched: 1, orphan: 1, unmatchedInbound: 1, unmatchedOutbound: 1, forwarded: 1, pending: 1, invalid: 0, erased: 0 })
      expect(await s.operatorCdrStats('A', 'ovh', '2026-10-06T00:00:00.000Z')).toEqual({ total: 0, matched: 0, orphan: 0, unmatchedInbound: 0, unmatchedOutbound: 0, forwarded: 0, pending: 0, invalid: 0, erased: 0 })
      expect((await s.operatorCdrStats('B', 'ovh', '2026-10-05T00:00:00.000Z')).total).toBe(0)
      await s.close()
    })

    it('erases the numbers of the records of the operator with the history of the person whose calls they were, and purges the old ones (step 10b)', async () => {
      const s = await make()
      const soon = new Date(Date.now() + 60_000).toISOString()
      const cdr = (id: string, startedAt = '2026-10-05T10:00:00.000Z'): OperatorCdr => ({ id, line: 'l1', direction: 'inbound', calling: '+33612345678', called: '+33972000001', startedAt, durationSec: 60 })
      await s.addHistory(entry({ callId: 'c1', direction: 'inbound' }))
      await s.addHistory(entry({ userId: 'bob', callId: 'c2', direction: 'inbound' }))
      await s.addOperatorCdrs('A', 'ovh', [cdr('m'), cdr('o'), cdr('b'), cdr('old', '2026-01-01T00:00:00.000Z')])
      await s.settleOperatorCdrs('A', 'ovh', [
        { id: 'm', outcome: 'matched', callId: 'c1' },
        { id: 'o', outcome: 'orphan', entry: entry({ callId: 'ovh:o', direction: 'inbound' }) },
        { id: 'b', outcome: 'matched', callId: 'c2' }
      ])
      expect(await s.deleteHistory('A', 'alice')).toBe(2)
      // Still known (never read again), without the numbers; bob's untouched.
      expect((await s.knownOperatorCdrs('A', 'ovh', ['m', 'o', 'b'])).sort()).toEqual(['b', 'm', 'o'])
      await s.addOperatorCdrs('A', 'ovh', [cdr('fresh')])
      expect(await s.pendingOperatorCdrs('A', 'ovh', soon, 10)).toMatchObject([{ id: 'old', calling: '+33612345678' }, { id: 'fresh', calling: '+33612345678' }])
      expect(await s.purgeOperatorCdrs('2026-02-01T00:00:00.000Z')).toBe(1)
      expect((await s.knownOperatorCdrs('A', 'ovh', ['old', 'fresh'])).sort()).toEqual(['fresh'])
      expect((await s.operatorCdrStats('A', 'ovh', '2026-01-01T00:00:00.000Z')).total).toBe(4)
      await s.close()
    })

    it('reads the entries a record may be of by its number in E.164 or by person, by pages, however long the history (review 10b, n°3)', async () => {
      const s = await make()
      // The numbers as the SIP server wrote them; the same number in E.164.
      await s.addHistory(entry({ callId: 'a1', direction: 'inbound', remoteNumber: '06 12 34 56 78', startedAt: '2026-10-05T10:00:00.000Z' }))
      await s.addHistory(entry({ userId: 'bob', callId: 'a1', direction: 'inbound', remoteNumber: '06 12 34 56 78', startedAt: '2026-10-05T10:00:00.000Z' }))
      await s.addHistory(entry({ callId: 'a2', direction: 'inbound', remoteNumber: '0033612345678', startedAt: '2026-10-05T10:00:00.000Z' }))
      await s.addHistory(entry({ callId: 'a3', direction: 'inbound', remoteNumber: '+33612345678', startedAt: '2026-10-05T10:05:00.000Z' }))
      await s.addHistory(entry({ callId: 'x', direction: 'inbound', remoteNumber: '+33698765432', startedAt: '2026-10-05T10:01:00.000Z' }))
      await s.addHistory(entry({ callId: 'h', direction: 'inbound', remoteNumber: 'anonymous', startedAt: '2026-10-05T10:02:00.000Z' }))
      await s.addHistory(entry({ tenantId: 'B', callId: 'a1', direction: 'inbound', remoteNumber: '+33612345678' }))
      const q: HistoryNearQuery = { direction: 'inbound', remotes: ['+33612345678'], from: '2026-10-05T09:00:00.000Z', to: '2026-10-05T11:00:00.000Z', limit: 2 }
      const first = await s.historyNear('A', q)
      expect(first.map(e => `${e.userId} ${e.callId}`)).toEqual(['alice a1', 'bob a1'])
      const last = first.at(-1)!
      const second = await s.historyNear('A', { ...q, after: { startedAt: last.startedAt, callId: last.callId, userId: last.userId } })
      expect(second.map(e => `${e.userId} ${e.callId}`)).toEqual(['alice a2', 'alice a3'])
      const end = second.at(-1)!
      expect(await s.historyNear('A', { ...q, after: { startedAt: end.startedAt, callId: end.callId, userId: end.userId } })).toEqual([])
      expect((await s.historyNear('A', { ...q, remotes: ['anonymous', '+33698765432'], limit: 10 })).map(e => e.callId)).toEqual(['x', 'h'])
      expect((await s.historyNear('A', { ...q, remotes: undefined, userId: 'bob', limit: 10 })).map(e => e.callId)).toEqual(['a1'])
      expect((await s.historyNear('A', { ...q, to: '2026-10-05T10:04:59.000Z', limit: 10 })).map(e => e.callId)).toEqual(['a1', 'a1', 'a2'])
      expect(await s.historyNear('A', { ...q, direction: 'outbound', limit: 10 })).toEqual([])
      await s.close()
    })

    it('never brings back a call of a person who erased their history: kept when, with their numbers, an orphan of before settled without it, the records of their numbers erased (review 10b, n°1; second review n°2 and n°3)', async () => {
      const s = await make()
      const soon = new Date(Date.now() + 60_000).toISOString()
      const cdr = (id: string, over: Partial<OperatorCdr> = {}): OperatorCdr => ({ id, line: 'l1', direction: 'inbound', calling: '+33612345678', called: '+33972000001', startedAt: '2026-10-05T10:00:00.000Z', durationSec: 60, ...over })
      expect(await s.historyErasedAt('A', 'alice')).toBeUndefined()
      await s.addHistory(entry({ callId: 'c1', direction: 'inbound' }))
      // An outbound call presented with the trunk's number (no direct number tells it): only its entry does.
      await s.addHistory(entry({ callId: 'c3', direction: 'outbound', remoteNumber: '06 98 76 55 55', startedAt: '2026-10-05T11:00:00.000Z', endedAt: '2026-10-05T11:02:00.000Z', durationSec: 120 }))
      await s.addHistory(entry({ userId: 'bob', callId: 'b1', direction: 'outbound', remoteNumber: '+33698765555', startedAt: '2026-10-05T15:00:00.000Z' }))
      await s.addOperatorCdrs('A', 'ovh', [
        cdr('before'),
        cdr('pending'),
        cdr('other', { calling: '+33698765432', called: '+33972000002' }),
        cdr('out', { direction: 'outbound', calling: '+33972000001', called: '+33698765432' }),
        cdr('later', { startedAt: new Date(Date.now() + 3_600_000).toISOString() }),
        cdr('trunk', { direction: 'outbound', calling: '+33199000100', called: '+33698765555', startedAt: '2026-10-05T11:00:03.000Z', durationSec: 118 }),
        // To a group number, from whom called alice then: her entry would take it.
        cdr('group', { called: '+33972000099' }),
        // Bob's call: untouched.
        cdr('bob', { direction: 'outbound', calling: '+33199000100', called: '+33698765555', startedAt: '2026-10-05T15:00:02.000Z' })
      ])
      const t0 = Date.now()
      // The calls a record read later may be of only (third review 10b, n°3), each with the print of its number (n°5).
      expect(await s.deleteHistory('A', 'alice', ['+33972000001'], { since: '2026-10-05T10:30:00.000Z', keyOf: n => `key:${n}` })).toBe(2)
      const erased = await s.historyErasedAt('A', 'alice')
      expect(Math.abs(Date.parse(erased!) - t0)).toBeLessThan(60_000)
      expect(await s.historyErasedAt('A', 'bob')).toBeUndefined()
      expect(await s.historyErasedAt('B', 'alice')).toBeUndefined()
      expect(await s.numbersErasedAt('A', ['+33972000001', '+33972000002'])).toEqual(new Map([['+33972000001', erased]]))
      expect((await s.numbersErasedAt('B', ['+33972000001'])).size).toBe(0)
      // When the erased entries were, without a number but its print (of its E.164), from `since` on; another tenant has none.
      expect(await s.erasedCalls('A', '2026-10-05T09:00:00.000Z', '2026-10-05T12:00:00.000Z')).toEqual([{ direction: 'outbound', startedAt: '2026-10-05T11:00:00.000Z', endedAt: '2026-10-05T11:02:00.000Z', remoteKey: 'key:+33698765555' }])
      expect(await s.erasedCalls('A', '2026-10-05T11:30:00.000Z', '2026-10-05T12:00:00.000Z')).toEqual([])
      expect(await s.erasedCalls('B', '2026-10-05T09:00:00.000Z', '2026-10-05T12:00:00.000Z')).toEqual([])
      // An orphan of a call from before the erasure, whatever the caller says: in nobody's history, without its numbers.
      await s.settleOperatorCdrs('A', 'ovh', [{ id: 'before', outcome: 'orphan', entry: entry({ callId: 'ovh:before', direction: 'inbound', remoteNumber: '+33612345678' }) }])
      expect((await s.listHistory('A', 'alice')).items).toEqual([])
      // The records of their direct number that started before, and those one of their entries would take: their
      // numbers gone, settled `erased`; `later` started after, `other` and bob's are not theirs.
      expect((await s.pendingOperatorCdrs('A', 'ovh', soon, 10)).map(r => [r.id, r.calling ?? null])).toEqual([
        ['other', '+33698765432'],
        ['bob', '+33199000100'],
        ['later', '+33612345678']
      ])
      expect(await s.operatorCdrStats('A', 'ovh', '2026-10-01T00:00:00.000Z')).toMatchObject({ total: 8, erased: 5, unmatchedInbound: 0, unmatchedOutbound: 0, orphan: 0, pending: 3 })
      // Asked to erase them when settled, or settled erased: so.
      await s.settleOperatorCdrs('A', 'ovh', [
        { id: 'other', outcome: 'unmatched', erase: true },
        { id: 'bob', outcome: 'erased' }
      ])
      expect((await s.pendingOperatorCdrs('A', 'ovh', soon, 10)).map(r => r.id)).toEqual(['later'])
      expect(await s.operatorCdrStats('A', 'ovh', '2026-10-01T00:00:00.000Z')).toMatchObject({ erased: 7, pending: 1 })
      // Erased again later: the date moves, and the numbers they had then.
      await new Promise(r => setTimeout(r, 5))
      await s.deleteHistory('A', 'alice')
      expect((await s.historyErasedAt('A', 'alice'))! > erased!).toBe(true)
      expect((await s.numbersErasedAt('A', ['+33972000001'])).size).toBe(0)
      // Not asked to keep when its calls were (an organisation without an operator): nothing kept of them.
      await s.deleteHistory('A', 'bob')
      expect(await s.erasedCalls('A', '2026-10-05T14:00:00.000Z', '2026-10-05T16:00:00.000Z')).toEqual([])
      // Kept a few days only, whatever the operator (third review 10b, n°3): the times of the calls, then the erasures.
      await s.purgeErasures('2026-10-06T00:00:00.000Z')
      expect(await s.erasedCalls('A', '2026-10-05T09:00:00.000Z', '2026-10-05T12:00:00.000Z')).toEqual([])
      expect(await s.historyErasedAt('A', 'alice')).toBeDefined()
      expect(await s.purgeErasures(soon)).toBeGreaterThanOrEqual(2)
      expect([await s.historyErasedAt('A', 'alice'), await s.historyErasedAt('A', 'bob')]).toEqual([undefined, undefined])
      await s.close()
    })

    it('keeps the registration of a trunk for the tenant that wrote it first', async () => {
      const s = await make()
      const trunk = (tenantId: string, id: string, over: Partial<TrunkRecord['config']> = {}): TrunkRecord => ({
        tenantId,
        id,
        config: { auth: 'register', domain: 'operator.example', username: 'acme-line', codecs: ['PCMA'], numberFormat: 'e164', defaultNumber: tenantId === 'A' ? '+33199000100' : '+33199000200', ...over }
      })
      await s.upsertTrunks([trunk('A', 'main')])
      const taken = { statusCode: 409, code: 'REGISTRATION_OTHER_TENANT' }
      await expect(s.upsertTrunks([trunk('B', 'main')])).rejects.toMatchObject(taken)
      await expect(s.upsertTrunk(trunk('B', 'main', { username: 'ACME-Line', domain: 'Operator.Example' }))).rejects.toMatchObject(taken)
      // All of a write or none of it.
      await expect(s.upsertTrunks([trunk('B', 'other', { username: 'beta-line' }), trunk('B', 'main')])).rejects.toMatchObject(taken)
      expect(await s.listTrunks('B')).toEqual([])
      // Its own again, another user name, or a trunk that does not register: kept.
      await s.upsertTrunks([trunk('A', 'main', { name: 'Main' }), trunk('A', 'second')])
      await s.upsertTrunks([trunk('B', 'main', { username: 'beta-line' }), trunk('B', 'ip', { auth: 'ip' })])
      expect((await s.listTrunks('B')).map(t => t.id).sort()).toEqual(['ip', 'main'])
      // Free again once the one that had it is gone.
      await s.deleteTrunk('A', 'main')
      await expect(s.upsertTrunks([trunk('B', 'main')])).rejects.toMatchObject(taken)
      await s.deleteTrunk('A', 'second')
      await s.upsertTrunks([trunk('B', 'main')])
      // Free too once its trunk is freed, which stays kept. Freed or not, it cannot be taken back from the one that has it now.
      await s.upsertTrunks([trunk('B', 'main', { freed: true })])
      await s.upsertTrunks([trunk('A', 'main')])
      expect((await s.listTrunks('B')).find(t => t.id === 'main')?.config).toMatchObject({ username: 'acme-line', freed: true })
      await s.upsertTrunks([trunk('B', 'main', { freed: true, name: 'Kept' })])
      await expect(s.upsertTrunks([trunk('B', 'main')])).rejects.toMatchObject(taken)
      await s.close()
    })

    it('keeps the trunks that register saved by many tenants at the same moment', async () => {
      const s = await make()
      const tenants = Array.from({ length: 12 }, (_, n) => `T${n}`)
      const config = (n: number) => ({ auth: 'register' as const, domain: 'operator.example', username: `line-${n}`, codecs: ['PCMA' as const], numberFormat: 'e164' as const, defaultNumber: `+331990003${10 + n}` })
      await Promise.all(tenants.map((tenantId, n) => s.upsertTrunks([{ tenantId, id: 'main', config: config(n) }])))
      expect((await Promise.all(tenants.map(t => s.listTrunks(t)))).map(l => l.length)).toEqual(tenants.map(() => 1))
      await s.close()
    }, 15_000)

    it('says when an extension or a range of direct numbers changed hands, lately (second review 10b, n°3)', async () => {
      const s = await make()
      await s.upsertTrunks([{ tenantId: 'A', id: 'main', config: { auth: 'ip', domain: 'operator.example', codecs: ['PCMA'], numberFormat: 'e164', defaultNumber: '+33199000100' } }])
      await s.upsertMapping({ tenantId: 'A', userId: 'jean', extension: '102' })
      const desk = { tenantId: 'A', id: 'desk', trunkId: 'main', first: '+33199000101', last: '+33199000109', suffixDigits: 3 }
      await s.upsertDid(desk)
      // Given, kept as they are: nothing changed hands.
      await s.upsertMapping({ tenantId: 'A', userId: 'jean', extension: '102', displayName: 'Jean' })
      await s.upsertDid({ ...desk, fallbackTarget: '198' })
      expect(await s.numberChangedAt('A', '102', '+33199000102')).toBeUndefined()
      const t0 = Date.now()
      await s.deleteMapping('A', 'jean')
      const left = await s.numberChangedAt('A', '102', '+33199000102')
      expect(Math.abs(Date.parse(left!) - t0)).toBeLessThan(60_000)
      // Taken by Carol after: later still.
      await new Promise(r => setTimeout(r, 5))
      await s.upsertMapping({ tenantId: 'A', userId: 'carol', extension: '102' })
      expect((await s.numberChangedAt('A', '102', '+33199000102'))! > left!).toBe(true)
      expect(await s.numberChangedAt('A', '103', '+33199000203')).toBeUndefined()
      expect(await s.numberChangedAt('B', '102', '+33199000102')).toBeUndefined()
      // Carol given another extension: the one she had changes hands (third review 10b, n°6), the new one had no holder
      // lately.
      const held = await s.numberChangedAt('A', '102', '+33199000102')
      await new Promise(r => setTimeout(r, 5))
      await s.upsertMapping({ tenantId: 'A', userId: 'carol', extension: '104' })
      expect((await s.numberChangedAt('A', '102', '+33199000102'))! > held!).toBe(true)
      expect(await s.numberChangedAt('A', '104', '+33199000204')).toBeUndefined()
      // A range aimed elsewhere: its numbers changed hands, not the others.
      await s.upsertDid({ ...desk, suffixDigits: 0, target: '105' })
      expect(await s.numberChangedAt('A', '105', '+33199000105')).toBeDefined()
      expect(await s.numberChangedAt('A', '105', '+33199000205')).toBeUndefined()
      // A range deleted, with its trunk or alone: so.
      await s.upsertDid({ tenantId: 'A', id: 'other', trunkId: 'main', first: '+33199000301', last: '+33199000301', target: '106' })
      await s.deleteDid('A', 'other')
      expect(await s.numberChangedAt('A', '106', '+33199000301')).toBeDefined()
      await s.upsertDid({ tenantId: 'A', id: 'third', trunkId: 'main', first: '+33199000401', last: '+33199000401', target: '107' })
      await s.deleteTrunk('A', 'main')
      expect(await s.numberChangedAt('A', '107', '+33199000401')).toBeDefined()
      // The work number of a member, which no range keeps: that number alone.
      await s.numberChanged('A', '+33199000501')
      expect(await s.numberChangedAt('A', '108', '+33199000501')).toBeDefined()
      expect([await s.numberChangedAt('A', '108', '+33199000502'), await s.numberChangedAt('B', '108', '+33199000501')]).toEqual([undefined, undefined])
      // Kept a few days only, whatever the operator (third review 10b, n°3).
      await s.purgeErasures(new Date(Date.now() - 60_000).toISOString())
      expect(await s.numberChangedAt('A', '102', '+33199000102')).toBeDefined()
      await s.purgeErasures(new Date(Date.now() + 60_000).toISOString())
      expect(await s.numberChangedAt('A', '102', '+33199000102')).toBeUndefined()
      await s.close()
    })

    it('forgets the erasure of a person once they left, neither who nor their numbers; keeps it when given another extension (third review 10b, n°3; fourth n°2)', async () => {
      const s = await make()
      await s.upsertMapping({ tenantId: 'A', userId: 'jean', extension: '102' })
      await s.upsertMapping({ tenantId: 'A', userId: 'paul', extension: '103' })
      await s.deleteHistory('A', 'jean', ['+33199000102'])
      await s.deleteHistory('A', 'paul', ['+33199000103'])
      // Given another extension (the directory lets the old one go first): the erasure stays, its numbers too.
      await s.deleteMapping('A', 'jean')
      await s.upsertMapping({ tenantId: 'A', userId: 'jean', extension: '105' })
      expect(await s.historyErasedAt('A', 'jean')).toBeDefined()
      expect([...(await s.numbersErasedAt('A', ['+33199000102'])).keys()]).toEqual(['+33199000102'])
      // Left: gone with him.
      await s.deleteMapping('A', 'jean', { left: true })
      expect(await s.historyErasedAt('A', 'jean')).toBeUndefined()
      expect([...(await s.numbersErasedAt('A', ['+33199000102', '+33199000103'])).keys()]).toEqual(['+33199000103'])
      expect(await s.historyErasedAt('A', 'paul')).toBeDefined()
      await s.close()
    })

    it('finds the forwards the operator placed on a line near a call, and keeps an entry it forwarded (second review 10b, n°4)', async () => {
      const s = await make()
      const at = (sec: number) => new Date(Date.parse('2026-10-05T10:00:00.000Z') + sec * 1000).toISOString()
      await s.addOperatorCdrs('A', 'ovh', [
        { id: 'in', line: 'l1', direction: 'inbound', calling: '+33612345678', called: '+33972000001', startedAt: at(0), durationSec: 42 },
        { id: 'fw', line: 'l1', direction: 'inbound', calling: '+33972000001', called: '+33639980009', startedAt: at(1), durationSec: 41, forwarded: true },
        { id: 'fw2', line: 'l2', direction: 'inbound', calling: '+33972000001', called: '+33639980009', startedAt: at(1), durationSec: 41, forwarded: true },
        { id: 'late', line: 'l1', direction: 'inbound', calling: '+33972000001', called: '+33639980009', startedAt: at(900), durationSec: 41, forwarded: true }
      ])
      expect((await s.operatorForwardsNear('A', 'ovh', 'l1', at(-60), at(660))).map(r => r.id)).toEqual(['fw'])
      expect(await s.operatorForwardsNear('B', 'ovh', 'l1', at(-60), at(660))).toEqual([])
      const orphan = entry({ callId: 'ovh:in', direction: 'inbound', startedAt: at(0), endedAt: at(0), durationSec: 0, state: 'missed', answered: false, operatorForwarded: true })
      await s.settleOperatorCdrs('A', 'ovh', [{ id: 'in', outcome: 'orphan', entry: orphan }, { id: 'fw', outcome: 'forwarded' }])
      expect((await s.listHistory('A', 'alice')).items).toEqual([{ ...orphan, operator: 'ovh', operatorCdr: 'in', operatorOnly: true }])
      // Settled, still found.
      expect((await s.operatorForwardsNear('A', 'ovh', 'l1', at(-60), at(660))).map(r => r.id)).toEqual(['fw'])
      await s.close()
    })

    it('reads a number written with no-break spaces as e164Of does (second review 10b, n°12)', async () => {
      const s = await make()
      await s.addHistory(entry({ callId: 'nb', direction: 'inbound', remoteNumber: '06\u00a039\u00a098\u202f00\u202f01' }))
      await s.addHistory(entry({ callId: 'tab', direction: 'inbound', remoteNumber: '\t(06) 39-98.00.01 ' }))
      const got = await s.historyNear('A', { direction: 'inbound', remotes: ['+33639980001'], from: '2026-10-05T09:00:00.000Z', to: '2026-10-05T11:00:00.000Z', limit: 10 })
      expect(got.map(e => e.callId).sort()).toEqual(['nb', 'tab'])
      await s.close()
    })

    it('keeps a record that is no call as read, settled invalid, counted apart (review 10b, n°19 and n°20)', async () => {
      const s = await make()
      const soon = new Date(Date.now() + 60_000).toISOString()
      await s.addOperatorCdrs('A', 'ovh', [{ id: 'bad', line: 'l1', direction: 'inbound', calling: '', called: '', startedAt: '2026-10-05T10:00:00.000Z', durationSec: 0, invalid: 'wayType conference' }])
      expect(await s.pendingOperatorCdrs('A', 'ovh', soon, 10)).toEqual([{ tenantId: 'A', operator: 'ovh', id: 'bad', line: 'l1', direction: 'inbound', calling: '', called: '', startedAt: '2026-10-05T10:00:00.000Z', durationSec: 0, invalid: 'wayType conference' }])
      await s.settleOperatorCdrs('A', 'ovh', [{ id: 'bad', outcome: 'invalid' }])
      expect(await s.pendingOperatorCdrs('A', 'ovh', soon, 10)).toEqual([])
      expect(await s.operatorCdrStats('A', 'ovh', '2026-10-01T00:00:00.000Z')).toMatchObject({ total: 1, invalid: 1, unmatchedInbound: 0 })
      await s.close()
    })

    it('erases what a person left in one tenant only while the given states hold, and marks it last', async () => {
      const s = await make()
      const record = { deleted: true, at: { account: 1 } }
      for (const t of ['A', 'B']) {
        await s.putOperatorState(t, 'member:u1', record)
        await s.addHistory({ tenantId: t, userId: 'u1', callId: 'c1', direction: 'inbound', remoteNumber: '102', startedAt: '2026-10-05T10:00:00.000Z', durationSec: 3, state: 'ended', answered: true })
        await s.setSipSecret(t, 'u1', 'enc')
        await s.claimConference({ tenantId: t, meetingId: `left-${t}`, ownerUserId: 'u1', createdAt: '2026-10-05T10:00:00.000Z' })
      }
      expect(await s.tenantsWithState('member:')).toEqual(expect.arrayContaining(['A', 'B']))
      expect(await s.tenantsWithState('nothing:')).toEqual([])
      const mark = { key: 'member:u1', value: { ...record, erased: 1 } }
      expect(await s.eraseLeft('A', 'u1', { while: [{ key: 'member:u1', value: { at: { account: 2 } } }], keep: [], mark })).toBeNull()
      expect((await s.listHistory('A', 'u1')).items).toHaveLength(1)
      const unchanged = [{ key: 'member:u1', value: { at: { account: 1 }, deleted: true } }]
      expect(await s.eraseLeft('A', 'u1', { while: unchanged, keep: ['left-A'], mark })).toMatchObject({ history: 1, secrets: 1, rooms: 0, roomsKept: 1 })
      expect(await s.getOperatorState('A', 'member:u1')).toEqual(record)
      expect(await s.eraseLeft('A', 'u1', { while: unchanged, keep: [], mark })).toMatchObject({ history: 0, rooms: 1, roomsKept: 0 })
      expect(await s.getOperatorState('A', 'member:u1')).toEqual(mark.value)
      expect([(await s.listHistory('A', 'u1')).items.length, await s.getSipSecret('A', 'u1'), (await s.listConferences('A', 'u1')).length]).toEqual([0, null, 0])
      expect([(await s.listHistory('B', 'u1')).items.length, (await s.getSipSecret('B', 'u1'))?.secretEnc, (await s.listConferences('B', 'u1')).length]).toEqual([1, 'enc', 1])
      await s.close()
    })

    it('keeps what the platform knows of its operator for every Gateway, by tenant and key, and counts a quota whatever Gateway asks (review 10b, n°8)', async() => {
      const s = await make()
      expect(await s.getOperatorState('A', 'cdrs')).toBeUndefined()
      await s.putOperatorState('A', 'line:0033972000002', { readAt: '2026-10-05T10:00:00.000Z', forwards: {} })
      await s.putOperatorState('A', 'line:0033972000001', { inSync: true })
      await s.putOperatorState('A', 'cdrs', { read: 3 })
      await s.putOperatorState('B', 'line:0033972000001', { inSync: false })
      await s.putOperatorState('A', 'line:0033972000001', { inSync: false, error: 'refused' })
      expect(await s.getOperatorState('A', 'line:0033972000001')).toEqual({ inSync: false, error: 'refused' })
      expect(await s.listOperatorState('A', 'line:')).toEqual([
        { key: 'line:0033972000001', value: { inSync: false, error: 'refused' } },
        { key: 'line:0033972000002', value: { readAt: '2026-10-05T10:00:00.000Z', forwards: {} } }
      ])
      expect(await s.deleteOperatorState('A', 'line:0033972000002')).toBe(true)
      expect(await s.deleteOperatorState('A', 'line:0033972000002')).toBe(false)
      expect((await s.listOperatorState('A', 'line:')).map(x => x.key)).toEqual(['line:0033972000001'])
      // Removed only as it was read, when asked so (third review 10b, n°1), whatever the order of its keys.
      expect(await s.deleteOperatorState('A', 'line:0033972000001', { inSync: true })).toBe(false)
      expect(await s.getOperatorState('A', 'line:0033972000001')).toEqual({ inSync: false, error: 'refused' })
      expect(await s.deleteOperatorState('A', 'line:0033972000001', { error: 'refused', inSync: false })).toBe(true)
      expect(await s.listOperatorState('A', 'line:')).toEqual([])
      await s.putOperatorState('A', 'line:0033972000001', { inSync: false, error: 'refused' })
      expect(await s.getOperatorState('B', 'cdrs')).toBeUndefined()
      expect(await s.takeOperatorQuota('A', 'sync', 60_000, 2)).toBe(true)
      expect(await s.takeOperatorQuota('A', 'sync', 60_000, 2)).toBe(true)
      expect(await s.takeOperatorQuota('A', 'sync', 60_000, 2)).toBe(false)
      expect(await s.takeOperatorQuota('A', 'read', 60_000, 2)).toBe(true)
      expect(await s.takeOperatorQuota('B', 'sync', 60_000, 2)).toBe(true)
      // Past the window, counted again.
      await new Promise(r => setTimeout(r, 30))
      expect(await s.takeOperatorQuota('A', 'sync', 20, 2)).toBe(true)
      expect((await s.listOperatorState('A', 'line:')).map(x => x.key)).toEqual(['line:0033972000001'])
      // By the email of the value, whatever its case, in one tenant.
      await s.putOperatorState('A', 'member:2', { email: 'Alice@example.org' })
      await s.putOperatorState('A', 'member:1', { email: 'alice@example.org', extension: '101' })
      await s.putOperatorState('A', 'member:3', { username: 'alice@example.org' })
      await s.putOperatorState('B', 'member:4', { email: 'alice@example.org' })
      expect(await s.operatorStateWithEmail('A', 'ALICE@example.org')).toEqual(['member:1', 'member:2'])
      expect(await s.operatorStateWithEmail('A', 'alice@example')).toEqual([])
      await s.close()
    })

    it('keeps the presence each user chose, per tenant and user, and forgets one whose end has passed', async () => {
      const s = await make()
      const later = new Date(Date.now() + 3_600_000).toISOString()
      const past = new Date(Date.now() - 1_000).toISOString()
      await s.setUserPresence({ tenantId: 'A', userId: 'alice', status: 'dnd', since: '2026-10-15T09:00:00.000Z', until: later, message: 'En réunion' })
      await s.setUserPresence({ tenantId: 'A', userId: 'bob', status: 'away', since: '2026-10-15T09:00:00.000Z' })
      await s.setUserPresence({ tenantId: 'A', userId: 'carol', status: 'dnd', since: '2026-10-15T09:00:00.000Z', until: past })
      await s.setUserPresence({ tenantId: 'B', userId: 'alice', status: 'away', since: '2026-10-15T09:00:00.000Z' })
      expect(await s.getUserPresence('A', 'alice')).toEqual({ tenantId: 'A', userId: 'alice', status: 'dnd', since: '2026-10-15T09:00:00.000Z', until: later, message: 'En réunion' })
      expect(await s.getUserPresence('A', 'carol')).toBeNull()
      expect((await s.listUserPresences('A')).map(p => `${p.userId}:${p.status}`)).toEqual(['alice:dnd', 'bob:away'])
      // A new choice replaces the old one entirely (no end, no message left behind).
      await s.setUserPresence({ tenantId: 'A', userId: 'alice', status: 'away', since: '2026-10-15T10:00:00.000Z' })
      expect(await s.getUserPresence('A', 'alice')).toEqual({ tenantId: 'A', userId: 'alice', status: 'away', since: '2026-10-15T10:00:00.000Z' })
      await s.deleteUserPresence('A', 'alice')
      expect(await s.getUserPresence('A', 'alice')).toBeNull()
      expect((await s.getUserPresence('B', 'alice'))?.status).toBe('away')
      await s.close()
    })

    it('stores SIP secrets per tenant and user', async () => {
      const s = await make()
      await s.setSipSecret('A', 'alice', 'enc1')
      await s.setSipSecret('B', 'alice', 'enc2')
      expect((await s.getSipSecret('A', 'alice'))?.secretEnc).toBe('enc1')
      expect((await s.getSipSecret('B', 'alice'))?.secretEnc).toBe('enc2')
      expect(await s.getSipSecret('C', 'alice')).toBeNull()
      await s.close()
    })

    it('lets the first user claim a meeting and keeps the owner afterwards', async () => {
      const s = await make()
      const base = { meetingId: 'abc-defg', createdAt: '2026-10-05T10:00:00.000Z' }
      const a = await s.claimConference({ ...base, tenantId: 'A', ownerUserId: 'alice' })
      const b = await s.claimConference({ ...base, tenantId: 'B', ownerUserId: 'mallory' })
      expect(a.ownerUserId).toBe('alice')
      expect(b).toMatchObject({ tenantId: 'A', ownerUserId: 'alice' })
      expect(await s.getConference('abc-defg', 'A')).toEqual(a)
      expect(await s.getConference('abc-defg', 'B')).toBeNull()
      expect(await s.findConference('abc-defg')).toEqual(a)
      expect(await s.findConference('nope')).toBeNull()
      await s.setConferencePin('abc-defg', '123456')
      expect((await s.getConference('abc-defg', 'A'))?.pin).toBe('123456')
      await s.setConferencePin('abc-defg', null)
      expect((await s.getConference('abc-defg', 'A'))?.pin).toBeUndefined()
      // A PIN replaced only if it is still the one read (third review n°5).
      expect(await s.replaceConferencePin('abc-defg', null, '0123456789')).toBe(true)
      expect(await s.replaceConferencePin('abc-defg', null, '9876543210')).toBe(false)
      expect(await s.replaceConferencePin('abc-defg', '123456', '9876543210')).toBe(false)
      expect((await s.getConference('abc-defg', 'A'))?.pin).toBe('0123456789')
      expect(await s.replaceConferencePin('abc-defg', '0123456789', '1111111111')).toBe(true)
      expect((await s.getConference('abc-defg', 'A'))?.pin).toBe('1111111111')
      expect(await s.replaceConferencePin('nope', null, '1')).toBe(false)
      // A conference made of a call with the operator (step 8c): the call it is made of is kept, and the person's choice is
      // set once: the first asked wins, what comes back is the one that stands, nothing for a room that is not there.
      await s.claimConference({ meetingId: 'twake-call-0123456789abcdef', createdAt: base.createdAt, tenantId: 'A', ownerUserId: 'alice', originCall: 'op-call@192.0.2.1' })
      expect(await s.getConference('twake-call-0123456789abcdef', 'A')).toMatchObject({ originCall: 'op-call@192.0.2.1' })
      expect((await s.getConference('twake-call-0123456789abcdef', 'A'))?.decision).toBeUndefined()
      expect((await s.getConference('abc-defg', 'A'))?.originCall).toBeUndefined()
      expect(await s.decideConference('twake-call-0123456789abcdef', 'confirmed')).toBe('confirmed')
      expect(await s.decideConference('twake-call-0123456789abcdef', 'cancelled')).toBe('confirmed')
      expect(await s.decideConference('twake-call-0123456789abcdef', 'confirmed')).toBe('confirmed')
      expect((await s.getConference('twake-call-0123456789abcdef', 'A'))?.decision).toBe('confirmed')
      expect(await s.decideConference('nope', 'confirmed')).toBeNull()
      // Two at once: one only wins.
      await s.claimConference({ meetingId: 'twake-call-fedcba9876543210', createdAt: base.createdAt, tenantId: 'A', ownerUserId: 'alice', originCall: 'x' })
      const both = await Promise.all([s.decideConference('twake-call-fedcba9876543210', 'confirmed'), s.decideConference('twake-call-fedcba9876543210', 'cancelled')])
      expect(both[0]).toBe(both[1])
      await s.deleteConference('twake-call-0123456789abcdef')
      await s.deleteConference('twake-call-fedcba9876543210')
      // The passage of a call's room to Meet (step 8d): once per room, what comes back is the one that stands; each person moves
      // from a status to another only if it is still in the first.
      const visio = { oldRoom: 'twake-call-aaaaaaaaaaaaaaaa', meetRoom: 'fe15dd04-262c-48d6-83de-d82ab167deb3', tenantId: 'A', ownerUserId: 'alice', slug: 'abc-defg-hij', url: 'https://meet.example/abc', state: 'running' as const, createdAt: base.createdAt }
      const people = [{ key: 'p1', number: '102', kind: 'extension' as const }, { key: 'p2', number: '+33612345678', kind: 'number' as const }, { key: 'p3', number: '600', kind: 'other' as const }]
      const made = await s.claimVisio(visio, people)
      expect(made).toMatchObject({ ...visio, people: [{ key: 'p1', number: '102', kind: 'extension', status: 'pending' }, { key: 'p2', status: 'pending' }, { key: 'p3', kind: 'other' }] })
      // Another claim of the same room (or of the same room of Meet): the first stands, nothing is added.
      const again = await s.claimVisio({ ...visio, meetRoom: 'other-meet-room', slug: 'x' }, [{ key: 'p9', number: '1', kind: 'other' }])
      expect(again.meetRoom).toBe(visio.meetRoom)
      expect(again.people.map(p => p.key)).toEqual(['p1', 'p2', 'p3'])
      expect((await s.claimVisio({ ...visio, oldRoom: 'twake-call-bbbbbbbbbbbbbbbb' }, [])).oldRoom).toBe('twake-call-aaaaaaaaaaaaaaaa')
      expect(await s.getVisioByMeetRoom(visio.meetRoom, 'A')).toMatchObject({ oldRoom: visio.oldRoom })
      expect(await s.getVisioByMeetRoom(visio.meetRoom, 'B')).toBeNull()
      expect(await s.getVisio(visio.oldRoom, 'B')).toBeNull()
      expect(await s.claimVisio({ ...visio, tenantId: 'B', ownerUserId: 'mallory' }, [])).toMatchObject({ tenantId: 'A', ownerUserId: 'alice' })
      expect((await s.listVisios('A', 'alice')).map(v => v.oldRoom)).toEqual([visio.oldRoom])
      expect(await s.listVisios('B', 'alice')).toEqual([])
      expect(await s.moveVisioPerson(visio.oldRoom, 'p1', 'pending', 'calling')).toBe(true)
      expect(await s.moveVisioPerson(visio.oldRoom, 'p1', 'pending', 'calling')).toBe(false)
      expect(await s.moveVisioPerson(visio.oldRoom, 'p1', 'calling', 'swapped', { newId: 'meet:phone-1' })).toBe(true)
      expect(await s.moveVisioPerson(visio.oldRoom, 'p2', 'pending', 'failed', { reason: 'busy' })).toBe(true)
      expect(await s.moveVisioPerson(visio.oldRoom, 'nope', 'pending', 'failed')).toBe(false)
      const after = await s.getVisio(visio.oldRoom, 'A')
      expect(after?.people.map(p => [p.status, p.newId, p.reason])).toEqual([['swapped', 'meet:phone-1', undefined], ['failed', undefined, 'busy'], ['pending', undefined, undefined]])
      await s.setVisioState(visio.oldRoom, 'done')
      expect((await s.getVisio(visio.oldRoom, 'A'))?.state).toBe('done')
      await s.deleteVisio(visio.oldRoom)
      expect(await s.getVisio(visio.oldRoom, 'A')).toBeNull()
      expect(await s.getVisioByMeetRoom(visio.meetRoom, 'A')).toBeNull()
      // Counted per tenant, and per owner in it.
      await s.claimConference({ meetingId: 'second', createdAt: base.createdAt, tenantId: 'A', ownerUserId: 'bob' })
      await s.claimConference({ meetingId: 'third', createdAt: base.createdAt, tenantId: 'B', ownerUserId: 'alice' })
      expect([await s.countConferences('A'), await s.countConferences('A', 'alice'), await s.countConferences('A', 'carol'), await s.countConferences('B')]).toEqual([2, 1, 0, 1])
      // Listed per owner in their tenant, oldest first (step 8b: the Gateway closes the calls' rooms LiveKit ended).
      await s.claimConference({ meetingId: 'fourth', createdAt: '2026-01-01T00:00:00.000Z', tenantId: 'A', ownerUserId: 'alice' })
      expect((await s.listConferences('A', 'alice')).map(c => c.meetingId)).toEqual(['fourth', 'abc-defg'])
      expect(await s.listConferences('A', 'carol')).toEqual([])
      expect((await s.listConferences('B', 'alice')).map(c => c.meetingId)).toEqual(['third'])
      await s.deleteConference('fourth')
      await s.deleteConference('abc-defg')
      expect(await s.getConference('abc-defg', 'A')).toBeNull()
      await s.close()
    })

    it('keeps push subscriptions per tenant and user, one per endpoint: a browser given to someone else moves to them', async () => {
      const s = await make()
      const sub = (tenantId: string, userId: string, endpoint: string, createdAt: string) => ({ tenantId, userId, endpoint, p256dh: 'BKey', auth: 'secret', createdAt })
      expect(await s.savePushSubscription(sub('A', 'jean', 'https://push.example.test/1', '2026-10-15T10:00:00.000Z'))).toEqual({ outcome: 'added' })
      expect(await s.savePushSubscription(sub('A', 'jean', 'https://push.example.test/2', '2026-10-15T09:00:00.000Z'))).toEqual({ outcome: 'added' })
      expect(await s.savePushSubscription(sub('B', 'jean', 'https://push.example.test/3', '2026-10-15T10:00:00.000Z'))).toEqual({ outcome: 'added' })
      expect((await s.listPushSubscriptions('A', 'jean')).map(r => r.endpoint)).toEqual(['https://push.example.test/2', 'https://push.example.test/1'])
      expect(await s.listPushSubscriptions('A', 'jean')).toContainEqual(sub('A', 'jean', 'https://push.example.test/1', '2026-10-15T10:00:00.000Z'))
      expect(await s.listPushUsers('A')).toEqual(['jean'])
      // Known already: nothing written (its date stays).
      expect(await s.savePushSubscription(sub('A', 'jean', 'https://push.example.test/1', '2026-10-15T12:00:00.000Z'))).toEqual({ outcome: 'unchanged' })
      expect((await s.listPushSubscriptions('A', 'jean')).find(r => r.endpoint === 'https://push.example.test/1')?.createdAt).toBe('2026-10-15T10:00:00.000Z')
      // New keys for the same browser.
      expect(await s.savePushSubscription({ ...sub('A', 'jean', 'https://push.example.test/2', '2026-10-15T09:30:00.000Z'), auth: 'other' })).toEqual({ outcome: 'updated' })
      expect((await s.listPushSubscriptions('A', 'jean')).find(r => r.endpoint === 'https://push.example.test/2')?.auth).toBe('other')
      // Another tenant cannot take it: refused, nothing written.
      expect(await s.savePushSubscription(sub('B', 'mallory', 'https://push.example.test/1', '2026-10-15T11:00:00.000Z'))).toEqual({ outcome: 'refused' })
      expect((await s.listPushSubscriptions('A', 'jean')).map(r => r.endpoint)).toContain('https://push.example.test/1')
      expect(await s.listPushUsers('B')).toEqual(['jean'])
      // Another person of the tenant signs in on Jean's browser: it is theirs now.
      expect(await s.savePushSubscription(sub('A', 'paul', 'https://push.example.test/1', '2026-10-15T11:00:00.000Z'))).toEqual({ outcome: 'moved', previousUserId: 'jean' })
      expect((await s.listPushSubscriptions('A', 'jean')).map(r => r.endpoint)).toEqual(['https://push.example.test/2'])
      expect(await s.listPushUsers('A')).toEqual(['jean', 'paul'])
      // Only one's own, inside one's tenant.
      expect(await s.deletePushSubscription('A', 'jean', 'https://push.example.test/1')).toBe(false)
      expect(await s.deletePushSubscription('A', 'jean', 'https://push.example.test/3')).toBe(false)
      expect(await s.deletePushSubscription('A', 'jean', 'https://push.example.test/2')).toBe(true)
      expect(await s.listPushUsers('A')).toEqual(['paul'])
      // Gone at its push service: removed whoever had it.
      expect(await s.deletePushEndpoint('https://push.example.test/3')).toEqual({ tenantId: 'B', userId: 'jean' })
      expect(await s.deletePushEndpoint('https://push.example.test/3')).toBeNull()
      expect(await s.listPushUsers('B')).toEqual([])
      await s.close()
    })

    it('keeps the outbound rules of each tenant whole (step 6b)', async () => {
      const s = await make()
      expect(await s.getOutbound('A')).toBeNull()
      const rules = { tenantId: 'A', policy: { defaultProfile: 'internal', caps: { concurrent: 4 } }, profiles: [{ id: 'internal', allowed: [] }, { id: 'national', allowed: ['fixed' as const], caps: { dailyMinutes: 60 } }], assignments: [{ userId: 'alice', profileId: 'national' }] }
      await s.setOutbound(rules)
      await s.setOutbound({ tenantId: 'B', policy: {}, profiles: [], assignments: [] })
      expect(await s.getOutbound('A')).toEqual(rules)
      await s.setOutbound({ ...rules, assignments: [] })
      expect((await s.getOutbound('A'))?.assignments).toEqual([])
      expect((await s.getOutbound('B'))?.profiles).toEqual([])
      await s.close()
    })

    it('replaces the outbound rules only if they are still the version they were read at, two writers at once included (review 7 bis, n°2)', async () => {
      const s = await make()
      const empty = outboundVersion(EMPTY_OUTBOUND)
      const one = { tenantId: 'C', policy: { caps: { concurrent: 1 } }, profiles: [], assignments: [] }
      const two = { tenantId: 'C', policy: { caps: { concurrent: 2 } }, profiles: [], assignments: [] }
      // Two changes made from the same version (nothing kept yet), at once: one is kept, the other refused.
      const results = await Promise.allSettled([s.setOutbound(one, empty), s.setOutbound(two, empty)])
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
      expect(results.find(r => r.status === 'rejected')).toMatchObject({ reason: { statusCode: 409, code: 'OUTBOUND_STALE' } })
      const kept = (await s.getOutbound('C'))!
      const version = outboundVersion(kept)
      // Then from the version kept: twice at once again, one of them.
      const again = await Promise.allSettled([s.setOutbound({ ...one, policy: { caps: { concurrent: 4 } } }, version), s.setOutbound({ ...two, policy: { caps: { concurrent: 5 } } }, version)])
      expect(again.filter(r => r.status === 'fulfilled')).toHaveLength(1)
      expect(await s.setOutbound(one, 'not-the-version').catch((err: unknown) => err)).toMatchObject({ code: 'OUTBOUND_STALE' })
      // Without a version: replaced, whatever it is.
      await s.setOutbound(one)
      expect((await s.getOutbound('C'))?.policy).toEqual({ caps: { concurrent: 1 } })
      await s.close()
    })

    it('hands the SIP server a change only once checked, in the turn of the rules, and hands back what is kept when it fails (review 7 ter, n°5, 9)', async () => {
      const s = await make()
      const handed: [unknown, boolean][] = []
      const hand = (fail = false) => async (rules: { policy: unknown }, undo: boolean) => {
        handed.push([rules.policy, undo])
        if (fail && !undo) throw new Error('OpenSIPS did not reload')
      }
      const one = { tenantId: 'D', policy: { caps: { concurrent: 1 } }, profiles: [], assignments: [] }
      const two = { tenantId: 'D', policy: { caps: { concurrent: 2 } }, profiles: [], assignments: [] }
      const empty = outboundVersion(EMPTY_OUTBOUND)
      // Two at once from one version: the refused one is never handed.
      const results = await Promise.allSettled([s.setOutbound(one, empty, hand()), s.setOutbound(two, empty, hand())])
      expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1)
      expect(handed).toHaveLength(1)
      expect(handed[0]![0]).toEqual((await s.getOutbound('D'))!.policy)
      const kept = (await s.getOutbound('D'))!.policy
      // The SIP server refusing: nothing kept, it gets back what is.
      handed.length = 0
      const refused = await s.setOutbound({ ...one, policy: { caps: { concurrent: 9 } } }, undefined, hand(true)).catch((err: unknown) => err)
      expect(refused).toMatchObject({ message: 'OpenSIPS did not reload' })
      expect(handed).toEqual([
        [{ caps: { concurrent: 9 } }, false],
        [kept, true]
      ])
      expect((await s.getOutbound('D'))!.policy).toEqual(kept)
      // A script (no version) waits for the turn too: a change made meanwhile from what was read before is refused.
      const before = outboundVersion((await s.getOutbound('D'))!)
      let release: () => void = () => undefined
      const slow = async () => new Promise<void>(resolve => (release = resolve))
      const script = s.setOutbound({ ...one, policy: { caps: { concurrent: 7 } } }, undefined, slow)
      await new Promise(resolve => setTimeout(resolve, 50))
      const screen = s.setOutbound({ ...one, policy: { caps: { concurrent: 8 } } }, before)
      await new Promise(resolve => setTimeout(resolve, 50))
      release()
      await script
      expect(await screen.catch((err: unknown) => err)).toMatchObject({ code: 'OUTBOUND_STALE' })
      expect((await s.getOutbound('D'))!.policy).toEqual({ caps: { concurrent: 7 } })
      // What is kept, held: none written meanwhile.
      let seen: unknown
      let hold: () => void = () => undefined
      const held = s.holdOutbound('D', async rules => {
        seen = rules.policy
        await new Promise<void>(resolve => (hold = resolve))
      })
      await new Promise(resolve => setTimeout(resolve, 50))
      let written = false
      const writing = s.setOutbound(one).then(() => (written = true))
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(written).toBe(false)
      hold()
      await held
      await writing
      expect(seen).toEqual({ caps: { concurrent: 7 } })
      expect(written).toBe(true)
      await s.close()
    })

    it('keeps one alert while it repeats (count, last time, first and last words), a new one after an hour of silence, per tenant, the latest repeated first (review 6b, n°7; second review, n°8)', async () => {
      const s = await make()
      const alert = { kind: 'limit' as const, param: 'concurrent', scope: 'user' as const, extension: '101', number: '+33199000201' }
      await s.addAlert({ tenantId: 'A', at: '2026-10-15T10:00:00.000Z', alert })
      // The same one 30 and 80 minutes later (each within an hour of the one before): counted in it, its last words kept.
      await s.addAlert({ tenantId: 'A', at: '2026-10-15T10:30:00.000Z', alert: { ...alert, number: '+33199000202' } })
      await s.addAlert({ tenantId: 'A', at: '2026-10-15T11:20:00.000Z', alert })
      await s.addAlert({ tenantId: 'B', at: '2026-10-15T10:31:00.000Z', alert })
      // Another extension, another param, another kind: other alerts.
      await s.addAlert({ tenantId: 'A', at: '2026-10-15T10:40:00.000Z', alert: { ...alert, extension: '102' } })
      await s.addAlert({ tenantId: 'A', at: '2026-10-15T10:41:00.000Z', alert: { ...alert, param: 'dailyMinutes' } })
      await s.addAlert({ tenantId: 'A', at: '2026-10-15T10:42:00.000Z', alert: { kind: 'rights', param: 'international', scope: 'user', extension: '101' } })
      // Past an hour of silence: a new one.
      await s.addAlert({ tenantId: 'A', at: '2026-10-15T12:30:00.000Z', alert })
      const a = await s.listAlerts('A', { limit: 10 })
      // By their last repeat: the one opened first but repeated at 11:20 comes before those of 10:40 to 10:42.
      expect(a.map(r => [r.alert.kind, r.alert.param, r.alert.extension, r.count])).toEqual([
        ['limit', 'concurrent', '101', 1],
        ['limit', 'concurrent', '101', 3],
        ['rights', 'international', '101', 1],
        ['limit', 'dailyMinutes', '101', 1],
        ['limit', 'concurrent', '102', 1]
      ])
      expect(a[1]).toMatchObject({ tenantId: 'A', at: '2026-10-15T10:00:00.000Z', lastAt: '2026-10-15T11:20:00.000Z', count: 3, alert })
      // What the first said is kept (its number), what the last said too.
      const repeated = { ...alert }
      await s.addAlert({ tenantId: 'A', at: '2026-10-15T12:40:00.000Z', alert: { ...repeated, number: '+33199000203', value: 9 } })
      expect((await s.listAlerts('A', { limit: 1 }))[0]).toMatchObject({ count: 2, first: alert, alert: { number: '+33199000203', value: 9 } })
      expect((await s.listAlerts('B'))[0]).toMatchObject({ count: 1, first: alert })
      expect(await s.listAlerts('C')).toEqual([])
      // A page at a time (after the last of the page before: its last repeat and id), of one kind or param.
      const first = await s.listAlerts('A', { limit: 2 })
      expect(first).toHaveLength(2)
      const second = await s.listAlerts('A', { limit: 2, before: { lastAt: first[1]!.lastAt, id: first[1]!.id } })
      expect(second.map(r => r.id)).toEqual(a.slice(2, 4).map(r => r.id))
      expect((await s.listAlerts('A', { kind: 'rights' })).map(r => r.alert.param)).toEqual(['international'])
      expect((await s.listAlerts('A', { param: 'concurrent' })).map(r => r.alert.extension)).toEqual(['101', '101', '102'])
      // Purged from their last repeat on, every tenant's.
      expect(await s.purgeAlerts('2026-10-15T11:00:00.000Z')).toBe(4)
      expect((await s.listAlerts('A')).map(r => r.lastAt)).toEqual(['2026-10-15T12:40:00.000Z', '2026-10-15T11:20:00.000Z'])
      expect(await s.listAlerts('B')).toEqual([])
      await s.close()
    })

    it('acknowledges an alert of the tenant once, by whom and when; a repeat after that opens a new one (step 7)', async () => {
      const s = await make()
      const alert = { kind: 'rights' as const, param: 'international', scope: 'user' as const, extension: '101', number: '+442079460123' }
      await s.addAlert({ tenantId: 'A', at: '2026-10-16T10:00:00.000Z', alert })
      const [seen] = await s.listAlerts('A')
      expect(seen).not.toHaveProperty('acknowledgedAt')
      // Repeated after the administrator saw it: not acknowledged, the repeat stays in view (review 7, n°2).
      await s.addAlert({ tenantId: 'A', at: '2026-10-16T10:05:00.000Z', alert })
      const stale = await s.acknowledgeAlert('A', seen!.id, 'root', '2026-10-16T10:06:00.000Z', seen!.lastAt, seen!.count)
      expect(stale).toMatchObject({ id: seen!.id, count: 2, lastAt: '2026-10-16T10:05:00.000Z' })
      expect(stale).not.toHaveProperty('acknowledgedAt')
      const [open] = await s.listAlerts('A', { state: 'open' })
      // Another tenant, an id of none, an id that is no number: nothing.
      expect(await s.acknowledgeAlert('B', open!.id, 'root', '2026-10-16T10:06:00.000Z', open!.lastAt, open!.count)).toBeNull()
      expect(await s.acknowledgeAlert('A', '999999', 'root', '2026-10-16T10:06:00.000Z', open!.lastAt, open!.count)).toBeNull()
      expect(await s.acknowledgeAlert('A', 'x1', 'root', '2026-10-16T10:06:00.000Z', open!.lastAt, open!.count)).toBeNull()
      expect(await s.acknowledgeAlert('A', open!.id, 'root', '2026-10-16T10:06:00.000Z', open!.lastAt, open!.count)).toMatchObject({ id: open!.id, count: 2, acknowledgedAt: '2026-10-16T10:06:00.000Z', acknowledgedBy: 'root' })
      // Acknowledged again by someone else: the first acknowledgement stays.
      expect(await s.acknowledgeAlert('A', open!.id, 'other', '2026-10-16T10:07:00.000Z', open!.lastAt, open!.count)).toMatchObject({ acknowledgedAt: '2026-10-16T10:06:00.000Z', acknowledgedBy: 'root' })
      // Within the hour, the same alert again: a new one, not counted in the acknowledged one.
      await s.addAlert({ tenantId: 'A', at: '2026-10-16T10:10:00.000Z', alert })
      await s.addAlert({ tenantId: 'A', at: '2026-10-16T10:11:00.000Z', alert })
      const all = await s.listAlerts('A')
      expect(all.map(a => [a.count, a.acknowledgedBy ?? null])).toEqual([
        [2, null],
        [2, 'root']
      ])
      expect((await s.listAlerts('A', { state: 'open' })).map(a => a.id)).toEqual([all[0]!.id])
      expect((await s.listAlerts('A', { state: 'acknowledged' })).map(a => a.id)).toEqual([open!.id])
      expect(await s.listAlerts('B', { state: 'open' })).toEqual([])
      await s.close()
    })

    it('acknowledges an alert only as many times repeated as seen, its last time unchanged by a repeat (review 7 bis, n°3)', async () => {
      const s = await make()
      const alert = { kind: 'limit' as const, param: 'dailyCalls', scope: 'user' as const, extension: '101', number: '+33199000201' }
      await s.addAlert({ tenantId: 'A', at: '2026-10-16T10:00:00.000Z', alert })
      const [seen] = await s.listAlerts('A')
      // Two repeats the screen never showed: one at the same instant, one dated before (the last time stays).
      await s.addAlert({ tenantId: 'A', at: '2026-10-16T10:00:00.000Z', alert })
      await s.addAlert({ tenantId: 'A', at: '2026-10-16T09:59:59.000Z', alert })
      const [now] = await s.listAlerts('A')
      expect(now).toMatchObject({ id: seen!.id, count: 3, lastAt: seen!.lastAt })
      const refused = await s.acknowledgeAlert('A', seen!.id, 'root', '2026-10-16T10:06:00.000Z', seen!.lastAt, seen!.count)
      expect(refused).toMatchObject({ count: 3 })
      expect(refused).not.toHaveProperty('acknowledgedAt')
      expect(await s.acknowledgeAlert('A', now!.id, 'root', '2026-10-16T10:06:00.000Z', now!.lastAt, now!.count)).toMatchObject({ count: 3, acknowledgedBy: 'root' })
      await s.close()
    })

    it('keeps the fallback of a trunk and of a range of direct numbers (step 6b)', async () => {
      const s = await make()
      await s.upsertTrunk({ tenantId: 'A', id: 'main', config: { auth: 'ip', domain: 'operator.example', codecs: ['PCMA'], numberFormat: 'e164', defaultNumber: '+33199000100', fallbackTarget: '199' } })
      await s.upsertDid({ tenantId: 'A', id: 'desk', trunkId: 'main', first: '+33199000101', last: '+33199000101', target: '101', fallbackTarget: '198' })
      expect(await s.listDids('A')).toEqual([{ tenantId: 'A', id: 'desk', trunkId: 'main', first: '+33199000101', last: '+33199000101', target: '101', fallbackTarget: '198' }])
      expect((await s.listTrunks('A'))[0]!.config.fallbackTarget).toBe('199')
      await s.upsertDid({ tenantId: 'A', id: 'desk', trunkId: 'main', first: '+33199000101', last: '+33199000101', target: '101' })
      expect((await s.listDids('A'))[0]).not.toHaveProperty('fallbackTarget')
      await s.close()
    })

    it('keeps the trunks and direct numbers of each tenant, in order, and removes the numbers with their trunk', async () => {
      const s = await make()
      const config = { auth: 'register' as const, domain: 'operator.example', proxies: ['192.0.2.20'], username: '0033199000100', codecs: ['PCMA' as const, 'PCMU' as const], numberFormat: 'e164' as const, defaultNumber: '+33199000100' }
      await s.upsertTrunk({ tenantId: 'A', id: 'main', config, passwordEnc: 'enc1' })
      await s.upsertTrunk({ tenantId: 'A', id: 'backup', config: { ...config, auth: 'ip', sources: ['192.0.2.30'] } })
      await s.upsertTrunk({ tenantId: 'B', id: 'main', config: { ...config, domain: 'other.example' } })
      // Replaced, it keeps its place: the first one serves the callers no direct number names.
      await s.upsertTrunk({ tenantId: 'A', id: 'main', config: { ...config, registerExpires: 900 }, passwordEnc: 'enc2' })
      const a = await s.listTrunks('A')
      expect(a.map(t => t.id)).toEqual(['main', 'backup'])
      expect(a[0]).toEqual({ tenantId: 'A', id: 'main', config: { ...config, registerExpires: 900 }, passwordEnc: 'enc2' })
      expect(a[1]!.passwordEnc).toBeUndefined()
      expect((await s.listTrunks('B'))[0]!.config.domain).toBe('other.example')
      expect(await s.listTrunks('C')).toEqual([])
      // Several at once (the default mark moved from one to the other), each in its place.
      await s.upsertTrunks([
        { tenantId: 'A', id: 'backup', config: { ...config, auth: 'ip', sources: ['192.0.2.30'], default: true } },
        { tenantId: 'A', id: 'main', config: { ...config, registerExpires: 900 }, passwordEnc: 'enc2' }
      ])
      expect((await s.listTrunks('A')).map(t => `${t.id}:${t.config.default ?? false}`)).toEqual(['main:false', 'backup:true'])

      await s.upsertDid({ tenantId: 'A', id: 'sales', trunkId: 'main', first: '+33199000130', last: '+33199000139', suffixDigits: 3 })
      await s.upsertDid({ tenantId: 'A', id: 'reception', trunkId: 'main', first: '+33199000101', last: '+33199000101', target: '101' })
      await s.upsertDid({ tenantId: 'A', id: 'support', trunkId: 'backup', first: '+33199000200', last: '+33199000200', target: '600' })
      await s.upsertDid({ tenantId: 'B', id: 'reception', trunkId: 'main', first: '+33199000101', last: '+33199000101', target: '200' })
      // A trunk of another tenant, or none: refused.
      await expect(s.upsertDid({ tenantId: 'C', id: 'x', trunkId: 'main', first: '+33199000300', last: '+33199000300', target: '1' })).rejects.toThrow()
      await expect(s.upsertDid({ tenantId: 'A', id: 'x', trunkId: 'nope', first: '+33199000300', last: '+33199000300', target: '1' })).rejects.toThrow()
      expect(await s.listDids('A')).toEqual([
        { tenantId: 'A', id: 'reception', trunkId: 'main', first: '+33199000101', last: '+33199000101', target: '101' },
        { tenantId: 'A', id: 'sales', trunkId: 'main', first: '+33199000130', last: '+33199000139', suffixDigits: 3 },
        { tenantId: 'A', id: 'support', trunkId: 'backup', first: '+33199000200', last: '+33199000200', target: '600' }
      ])
      await s.upsertDid({ tenantId: 'A', id: 'reception', trunkId: 'main', first: '+33199000101', last: '+33199000101', target: '102' })
      expect((await s.listDids('A'))[0]!.target).toBe('102')
      expect(await s.deleteDid('A', 'sales')).toBe(true)
      expect(await s.deleteDid('A', 'sales')).toBe(false)
      expect(await s.deleteDid('B', 'support')).toBe(false)
      // A trunk goes with its numbers, in its tenant only.
      expect(await s.deleteTrunk('A', 'main')).toBe(true)
      expect(await s.deleteTrunk('A', 'main')).toBe(false)
      expect((await s.listTrunks('A')).map(t => t.id)).toEqual(['backup'])
      expect((await s.listDids('A')).map(d => d.id)).toEqual(['support'])
      expect((await s.listDids('B')).map(d => d.id)).toEqual(['reception'])
      await s.close()
    })

    it('keeps what the platform decided for the numbers of each tenant, one decision a number', async () => {
      const s = await make()
      const at = '2026-12-24T10:00:00.000Z'
      const later = '2026-12-24T11:00:00.000Z'
      const by = { decidedAt: at, decidedBy: 'platform' }
      expect(await s.decideNumbers({ tenantId: 'A', first: '+33199000100', last: '+33199000199', state: 'confirmed', ...by })).toEqual({})
      expect(await s.decideNumbers({ tenantId: 'B', first: '+33199000300', last: '+33199000300', state: 'refused', reason: 'proof_needed', ...by })).toEqual({})
      // A decision replaces what was decided for its numbers, and the rest keeps who decided it and when.
      expect(await s.decideNumbers({ tenantId: 'A', first: '+33199000110', last: '+33199000119', state: 'refused', reason: 'not_yours', decidedAt: later, decidedBy: 'someone' })).toEqual({})
      expect(await s.listNumberDecisions('A')).toEqual([
        { tenantId: 'A', first: '+33199000100', last: '+33199000109', state: 'confirmed', ...by },
        { tenantId: 'A', first: '+33199000110', last: '+33199000119', state: 'refused', reason: 'not_yours', decidedAt: later, decidedBy: 'someone' },
        { tenantId: 'A', first: '+33199000120', last: '+33199000199', state: 'confirmed', ...by }
      ])
      // Numbers another tenant is confirmed for are not confirmed twice, and nothing is written; refused ones can be.
      expect(await s.decideNumbers({ tenantId: 'B', first: '+33199000195', last: '+33199000205', state: 'confirmed', ...by })).toEqual({ takenBy: 'A' })
      expect(await s.decideNumbers({ tenantId: 'B', first: '+33199000110', last: '+33199000119', state: 'confirmed', ...by })).toEqual({})
      expect(await s.decideNumbers({ tenantId: 'B', first: '+33199000100', last: '+33199000100', state: 'refused', reason: 'not_yours', ...by })).toEqual({})
      // A number of another length is another number.
      expect(await s.decideNumbers({ tenantId: 'B', first: '+3319900010', last: '+3319900019', state: 'confirmed', ...by })).toEqual({})
      expect((await s.listNumberDecisions('B')).map(d => `${d.first} ${d.state}`)).toEqual(['+3319900010 confirmed', '+33199000100 refused', '+33199000110 confirmed', '+33199000300 refused'])
      expect((await s.listAllNumberDecisions()).map(d => `${d.tenantId} ${d.first}`)).toEqual([
        'A +33199000100',
        'A +33199000110',
        'A +33199000120',
        'B +3319900010',
        'B +33199000100',
        'B +33199000110',
        'B +33199000300'
      ])
      // The numbers a tenant no longer has lose their confirmation, in its tenant only, and never their refusal.
      await s.upsertTrunk({ tenantId: 'A', id: 'main', config: { auth: 'ip', domain: 'operator.example', codecs: ['PCMA'], numberFormat: 'e164', defaultNumber: '+33199000150', numbers: [{ first: '+33199000105', last: '+33199000109' }] } })
      await s.upsertDid({ tenantId: 'A', id: 'desk', trunkId: 'main', first: '+33199000110', last: '+33199000114', target: '101' })
      await s.upsertTrunk({ tenantId: 'B', id: 'main', config: { auth: 'ip', domain: 'operator.example', codecs: ['PCMA'], numberFormat: 'e164', defaultNumber: '+33199000199' } })
      await s.forgetUndeclaredNumbers('A')
      expect((await s.listNumberDecisions('A')).map(d => `${d.first} ${d.last} ${d.state}`)).toEqual(['+33199000105 +33199000109 confirmed', '+33199000110 +33199000119 refused', '+33199000150 +33199000150 confirmed'])
      expect(await s.listNumberDecisions('B')).toHaveLength(4)
      await s.deleteTrunk('A', 'main')
      await s.forgetUndeclaredNumbers('A')
      expect(await s.listNumberDecisions('A')).toEqual([{ tenantId: 'A', first: '+33199000110', last: '+33199000119', state: 'refused', reason: 'not_yours', decidedAt: later, decidedBy: 'someone' }])
      // And another tenant can then be confirmed for them.
      expect(await s.decideNumbers({ tenantId: 'B', first: '+33199000150', last: '+33199000150', state: 'confirmed', ...by })).toEqual({})
      // Two tenants confirmed for some of the numbers: the first by its id is the one named, whoever came last. A time
      // comes back in one form, and numbers that go backwards are no range.
      expect(await s.decideNumbers({ tenantId: 'a', first: '+33199000151', last: '+33199000151', state: 'confirmed', decidedAt: '2026-12-24T12:00:00+01:00', decidedBy: 'platform' })).toEqual({})
      expect(await s.decideNumbers({ tenantId: 'C', first: '+33199000150', last: '+33199000151', state: 'confirmed', ...by })).toEqual({ takenBy: 'B' })
      expect(await s.listNumberDecisions('a')).toEqual([{ tenantId: 'a', first: '+33199000151', last: '+33199000151', state: 'confirmed', decidedAt: '2026-12-24T11:00:00.000Z', decidedBy: 'platform' }])
      expect((await s.listAllNumberDecisions()).map(d => d.tenantId).filter((t, i, all) => all.indexOf(t) === i)).toEqual(['A', 'B', 'a'])
      await expect(s.decideNumbers({ tenantId: 'C', first: '+33199000199', last: '+33199000190', state: 'confirmed', ...by })).rejects.toThrow(RangeError)
      // Not even said to be taken, among numbers of B.
      await expect(s.decideNumbers({ tenantId: 'C', first: '+33199000118', last: '+33199000112', state: 'confirmed', ...by })).rejects.toThrow(RangeError)
      expect(await s.listNumberDecisions('C')).toEqual([])
      // Confirmed again for the tenant that has them: they are its own, not taken.
      expect(await s.decideNumbers({ tenantId: 'B', first: '+33199000110', last: '+33199000119', state: 'confirmed', decidedAt: later, decidedBy: 'someone' })).toEqual({})
      expect((await s.listNumberDecisions('B')).find(d => d.first === '+33199000110')).toMatchObject({ last: '+33199000119', decidedBy: 'someone' })
      await s.close()
    })

    it('confirms the numbers in use once: what two tenants declare to the one that uses it, then to the oldest trunk, and nothing at the second call', async () => {
      const s = await make()
      const by = { decidedAt: '2026-12-25T08:00:00.000Z', decidedBy: 'migration' }
      const trunk = (tenantId: string, defaultNumber: string, numbers?: { first: string; last: string }[]) =>
        s.upsertTrunk({ tenantId, id: 'main', config: { auth: 'ip', domain: 'operator.example', codecs: ['PCMA'], numberFormat: 'e164', defaultNumber, ...(numbers ? { numbers } : {}) } })
      // The oldest, of a deleted organisation: its numbers are free.
      await s.upsertTrunk({ tenantId: 'E', id: 'main', config: { auth: 'ip', domain: 'operator.example', codecs: ['PCMA'], numberFormat: 'e164', defaultNumber: '+33199000250', freed: true } })
      // B comes first in time, A first by its id: the time decides.
      await trunk('B', '+33199000100', [{ first: '+33199000100', last: '+33199000199' }])
      await trunk('A', '+33199000250', [{ first: '+33199000190', last: '+33199000209' }])
      await s.upsertDid({ tenantId: 'A', id: 'desk', trunkId: 'main', first: '+33199000300', last: '+33199000309', target: '101' })
      await s.decideNumbers({ tenantId: 'A', first: '+33199000305', last: '+33199000305', state: 'refused', reason: 'not_yours', decidedAt: by.decidedAt, decidedBy: 'platform' })
      // The newest trunk presents a number that B only lists in a block: it carries calls, so D has it.
      await trunk('D', '+33199000150')
      expect(await s.confirmNumbersInUse(by)).toEqual([
        { tenantId: 'B', takenBy: 'D', first: '+33199000150', last: '+33199000150' },
        { tenantId: 'A', takenBy: 'B', first: '+33199000190', last: '+33199000199' }
      ])
      const ranges = async (tenantId: string) => (await s.listNumberDecisions(tenantId)).map(d => `${d.first} ${d.last} ${d.state} ${d.decidedBy}`)
      expect(await ranges('D')).toEqual(['+33199000150 +33199000150 confirmed migration'])
      expect(await ranges('B')).toEqual(['+33199000100 +33199000149 confirmed migration', '+33199000151 +33199000199 confirmed migration'])
      expect(await ranges('A')).toEqual([
        '+33199000200 +33199000209 confirmed migration',
        '+33199000250 +33199000250 confirmed migration',
        '+33199000300 +33199000304 confirmed migration',
        '+33199000305 +33199000305 refused platform',
        '+33199000306 +33199000309 confirmed migration'
      ])
      // Declared afterwards: it waits for the platform, whatever the number of starts.
      await trunk('C', '+33199000400')
      expect(await s.confirmNumbersInUse(by)).toBeUndefined()
      expect(await s.listNumberDecisions('C')).toEqual([])
      expect(await ranges('B')).toHaveLength(2)
      await s.close()
    })

    it('counts the work number that rings a member among the numbers in use, though only a block of a trunk has it', async () => {
      const s = await make()
      const by = { decidedAt: '2026-12-25T08:00:00.000Z', decidedBy: 'migration' }
      const block = [{ first: '+33199000100', last: '+33199000109' }]
      const trunk = (tenantId: string, defaultNumber: string, numbers?: { first: string; last: string }[]) =>
        s.upsertTrunk({ tenantId, id: 'main', config: { auth: 'ip', domain: 'operator.example', codecs: ['PCMA'], numberFormat: 'e164', defaultNumber, ...(numbers ? { numbers } : {}) } })
      const member = async (tenantId: string, userId: string, extension: string, workPhone: string) => {
        await s.upsertMapping({ tenantId, userId, extension })
        await s.putOperatorState(tenantId, `member:${userId}`, { workPhone })
      }
      await trunk('A', '+33199000200', block)
      await trunk('B', '+33199000300', block)
      await trunk('C', '+33199000101')
      await trunk('D', '+33199000103')
      await member('A', 'alice', '101', '01 99 00 01 01')
      await member('B', 'bob', '201', '+33199000102')
      // No extension: it rings nobody.
      await s.putOperatorState('A', 'member:dave', { workPhone: '+33199000103' })
      await s.confirmNumbersInUse(by)
      const ranges = async (tenantId: string) => (await s.listNumberDecisions(tenantId)).map(d => `${d.first} ${d.last}`)
      expect(await ranges('C')).toEqual([])
      expect(await ranges('D')).toEqual(['+33199000103 +33199000103'])
      expect(await ranges('B')).toEqual(['+33199000102 +33199000102', '+33199000300 +33199000300'])
      expect(await ranges('A')).toEqual(['+33199000100 +33199000101', '+33199000104 +33199000109', '+33199000200 +33199000200'])
      await s.close()
    })

    it('keeps the call flows of each tenant by number, replaces one, and removes it in its tenant only (step 11c-2)', async () => {
      const s = await make()
      const queue = { tenantId: 'A', number: '801', name: 'Support', kind: 'queue' as const, members: ['102', '103'], ringSec: 12, waitSec: 90, choices: {} }
      const menu = { tenantId: 'A', number: '800', name: 'Standard', kind: 'menu' as const, members: [] as string[], choices: { '1': '801', '2': '104' }, greeting: 'custom/accueil' }
      await s.upsertCallFlow(queue)
      await s.upsertCallFlow(menu)
      await s.upsertCallFlow({ tenantId: 'B', number: '801', name: 'Other', kind: 'sequential', members: ['201'], ringSec: 20, choices: {} })
      // By number, the lists as they were given (the order of members is the order they ring in).
      expect(await s.listCallFlows('A')).toEqual([menu, queue])
      expect((await s.listCallFlows('B')).map(f => `${f.number}:${f.kind}:${f.name}`)).toEqual(['801:sequential:Other'])
      expect(await s.listCallFlows('C')).toEqual([])
      await s.upsertCallFlow({ ...queue, members: ['103', '102'], waitSec: 60 })
      expect((await s.listCallFlows('A')).find(f => f.number === '801')).toEqual({ ...queue, members: ['103', '102'], waitSec: 60 })
      // Replaced by a flow of another kind: what it no longer has is gone.
      await s.upsertCallFlow({ tenantId: 'A', number: '801', name: 'Support', kind: 'sequential', members: ['102'], choices: {} })
      expect((await s.listCallFlows('A')).find(f => f.number === '801')).toEqual({ tenantId: 'A', number: '801', name: 'Support', kind: 'sequential', members: ['102'], choices: {} })
      expect(await s.deleteCallFlow('B', '800')).toBe(false)
      expect(await s.deleteCallFlow('A', '800')).toBe(true)
      expect(await s.deleteCallFlow('A', '800')).toBe(false)
      expect((await s.listCallFlows('A')).map(f => f.number)).toEqual(['801'])
      expect((await s.listCallFlows('B')).map(f => f.number)).toEqual(['801'])
      await s.close()
    })

    it('keeps the sites of each tenant with their people, one site a person, and removes them with their trunk (step 6c)', async () => {
      const s = await make()
      const config = { auth: 'ip' as const, domain: 'operator.example', codecs: ['PCMA' as const], numberFormat: 'e164' as const, defaultNumber: '+33199000100' }
      await s.upsertTrunk({ tenantId: 'A', id: 'main', config })
      await s.upsertTrunk({ tenantId: 'A', id: 'backup', config })
      await s.upsertTrunk({ tenantId: 'B', id: 'main', config })
      const lyon0 = { tenantId: 'A', id: 'lyon', name: 'Lyon', address: '2 place Bellecour, 69002 Lyon', trunkId: 'backup', number: '+33199000351', members: [] as string[] }
      const paris = { tenantId: 'A', id: 'paris', name: 'Paris', address: '1 rue de Rivoli, 75001 Paris', trunkId: 'main', number: '+33199000350', members: ['u-2', 'u-1'] }
      await s.upsertSite(paris)
      await s.upsertSite(lyon0)
      await s.upsertSite({ tenantId: 'B', id: 'paris', name: 'Other Paris', address: 'x', trunkId: 'main', number: '+33199000360', members: ['u-1'] })
      // By id, the people sorted; each tenant has its own.
      expect(await s.listSites('A')).toEqual([lyon0, { ...paris, members: ['u-1', 'u-2'] }])
      expect((await s.listSites('B')).map(x => x.name)).toEqual(['Other Paris'])
      expect(await s.listSites('C')).toEqual([])
      // A person who is named by another site leaves the one she was in; a site replaced keeps no one it no longer names.
      await s.upsertSite({ ...lyon0, members: ['u-2', 'u-3'] })
      expect((await s.listSites('A')).map(x => `${x.id}:${x.members.join(',')}`)).toEqual(['lyon:u-2,u-3', 'paris:u-1'])
      await s.upsertSite({ ...paris, name: 'Paris 1er', members: [] })
      expect((await s.listSites('A')).map(x => `${x.id}:${x.name}:${x.members.join(',')}`)).toEqual(['lyon:Lyon:u-2,u-3', 'paris:Paris 1er:'])
      // A trunk of another tenant, or none: refused.
      await expect(s.upsertSite({ ...paris, tenantId: 'C' })).rejects.toThrow()
      await expect(s.upsertSite({ ...paris, trunkId: 'nope' })).rejects.toThrow()
      expect(await s.deleteSite('B', 'lyon')).toBe(false)
      expect(await s.deleteSite('A', 'paris')).toBe(true)
      expect(await s.deleteSite('A', 'paris')).toBe(false)
      // A trunk goes with its sites, in its tenant only, and the people with them.
      expect(await s.deleteTrunk('A', 'backup')).toBe(true)
      expect(await s.listSites('A')).toEqual([])
      expect((await s.listSites('B')).map(x => x.id)).toEqual(['paris'])
      await s.upsertSite({ ...paris, trunkId: 'main', members: ['u-3'] })
      expect((await s.listSites('A'))[0]!.members).toEqual(['u-3'])
      await s.close()
    })

    it('keeps the first VAPID keys it is given', async () => {
      const s = await make()
      expect(await s.getVapidKeys()).toBeNull()
      expect(await s.initVapidKeys({ publicKey: 'pub1', privateKeyEnc: 'enc1' })).toEqual({ publicKey: 'pub1', privateKeyEnc: 'enc1' })
      expect(await s.initVapidKeys({ publicKey: 'pub2', privateKeyEnc: 'enc2' })).toEqual({ publicKey: 'pub1', privateKeyEnc: 'enc1' })
      expect(await s.getVapidKeys()).toEqual({ publicKey: 'pub1', privateKeyEnc: 'enc1' })
      await s.close()
    })

    const subscription = (over: Partial<WebhookSubscriptionRecord>): WebhookSubscriptionRecord => ({
      tenantId: 'A',
      id: 'wh_0000000000000001',
      url: 'https://crm.example.org/in',
      events: ['call.missed'],
      enabled: true,
      secretEnc: 'enc',
      failures: 0,
      createdAt: '2026-10-16T10:00:00.000Z',
      updatedAt: '2026-10-16T10:00:00.000Z',
      ...over
    })
    /** Caps that leave everything to one claim (the tests of the queue itself). */
    const OPEN = { perSubscription: 100, perTenant: 100, maxAttempts: 9 }
    const t = (sec: number) => new Date(Date.parse('2026-10-16T10:00:00.000Z') + sec * 1000).toISOString()

    it('keeps the webhook subscriptions and allowed domains of each tenant apart, up to a number per tenant', async () => {
      const s = await make()
      expect(await s.addWebhookSubscription(subscription({ description: 'CRM', createdBy: 'alice' }), 2)).toBe(true)
      expect(await s.addWebhookSubscription(subscription({ id: 'wh_0000000000000002', events: ['call.ringing', 'trunk.degraded'], createdAt: '2026-10-16T10:01:00.000Z' }), 2)).toBe(true)
      expect(await s.addWebhookSubscription(subscription({ id: 'wh_0000000000000003' }), 2)).toBe(false)
      expect(await s.addWebhookSubscription(subscription({ tenantId: 'B', id: 'wh_0000000000000004' }), 2)).toBe(true)
      expect((await s.listWebhookSubscriptions('A')).map(w => w.id)).toEqual(['wh_0000000000000001', 'wh_0000000000000002'])
      expect(await s.getWebhookSubscription('A', 'wh_0000000000000001')).toEqual(subscription({ description: 'CRM', createdBy: 'alice' }))
      expect(await s.getWebhookSubscription('B', 'wh_0000000000000001')).toBeNull()
      // What an administrator sets: never the secret (a renewal is its own write).
      expect(await s.updateWebhookSubscription(subscription({ url: 'https://crm.example.org/v2', secretEnc: 'stale', updatedAt: '2026-10-16T11:00:00.000Z' }))).toBe(true)
      const updated = await s.getWebhookSubscription('A', 'wh_0000000000000001')
      expect([updated?.url, updated?.secretEnc, updated?.description, updated?.updatedAt]).toEqual(['https://crm.example.org/v2', 'enc', undefined, '2026-10-16T11:00:00.000Z'])
      expect(await s.updateWebhookSubscription(subscription({ tenantId: 'B' }))).toBe(false)
      expect(await s.deleteWebhookSubscription('B', 'wh_0000000000000001')).toBe(false)
      expect(await s.deleteWebhookSubscription('A', 'wh_0000000000000002')).toBe(true)
      expect((await s.listWebhookSubscriptions('A')).map(w => w.id)).toEqual(['wh_0000000000000001'])
      expect(await s.getWebhookDomains('A')).toEqual([])
      await s.setWebhookDomains('A', ['crm.example.org', '*.hooks.example.net'])
      await s.setWebhookDomains('B', ['b.example.org'])
      expect(await s.getWebhookDomains('A')).toEqual(['crm.example.org', '*.hooks.example.net'])
      await s.setWebhookDomains('A', ['*.hooks.example.net'])
      expect(await s.getWebhookDomains('A')).toEqual(['*.hooks.example.net'])
      expect(await s.getWebhookDomains('B')).toEqual(['b.example.org'])
      await s.close()
    })

    it('renews a secret in one write, the one before kept until a date, and hands both to the claimer meanwhile', async () => {
      const s = await make()
      await s.addWebhookSubscription(subscription({}), 20)
      expect(await s.renewWebhookSecret('B', 'wh_0000000000000001', 'enc2', t(3600), t(0))).toBe(false)
      // Two renewals at once: both written, the second keeps the first as the one before.
      await Promise.all([s.renewWebhookSecret('A', 'wh_0000000000000001', 'enc2', t(3600), t(0)), s.updateWebhookSubscription(subscription({ description: 'CRM', updatedAt: t(0) }))])
      expect(await s.renewWebhookSecret('A', 'wh_0000000000000001', 'enc3', t(3601), t(1))).toBe(true)
      const w = await s.getWebhookSubscription('A', 'wh_0000000000000001')
      expect([w?.secretEnc, w?.secretPrevEnc, w?.secretPrevUntil, w?.description]).toEqual(['enc3', 'enc2', t(3601), 'CRM'])
      await s.enqueueWebhookEvent('A', 'evt_1', 'call.missed', '{}', t(0))
      await s.enqueueWebhookEvent('A', 'evt_2', 'call.missed', '{}', t(0))
      const [first] = await s.claimWebhookDeliveries(1, OPEN, { now: t(10), leaseUntil: t(70) })
      expect([first?.secretEnc, first?.secretPrevEnc]).toEqual(['enc3', 'enc2'])
      // Past its date, the one before signs no more.
      const [later] = await s.claimWebhookDeliveries(1, OPEN, { now: t(3602), leaseUntil: t(3662) })
      expect([later?.secretEnc, later?.secretPrevEnc]).toEqual(['enc3', undefined])
      // Renewed without keeping the one before (a secret that leaked): it signs no more, at once.
      expect(await s.renewWebhookSecret('A', 'wh_0000000000000001', 'enc4', t(7200), t(3603))).toBe(true)
      expect(await s.renewWebhookSecret('A', 'wh_0000000000000001', 'enc5', null, t(3604))).toBe(true)
      const revoked = await s.getWebhookSubscription('A', 'wh_0000000000000001')
      expect([revoked?.secretEnc, revoked?.secretPrevEnc, revoked?.secretPrevUntil]).toEqual(['enc5', undefined, undefined])
      await s.close()
    })

    it('queues an event once per subscription that takes it, enabled, whoever queues it again; past the pending cap, recorded failed', async () => {
      const s = await make()
      await s.addWebhookSubscription(subscription({}), 20)
      await s.addWebhookSubscription(subscription({ id: 'wh_0000000000000002', events: ['call.missed', 'call.ended'] }), 20)
      await s.addWebhookSubscription(subscription({ id: 'wh_0000000000000003', events: ['call.ended'] }), 20)
      await s.addWebhookSubscription(subscription({ id: 'wh_0000000000000004', enabled: false }), 20)
      await s.addWebhookSubscription(subscription({ tenantId: 'B', id: 'wh_0000000000000005' }), 20)
      const at = '2026-10-16T10:00:00.000Z'
      expect(await s.enqueueWebhookEvent('A', 'evt_1', 'call.missed', '{"id":"evt_1"}', at)).toBe(2)
      // Heard again (another Gateway, the same event): nothing more.
      expect(await s.enqueueWebhookEvent('A', 'evt_1', 'call.missed', '{"id":"evt_1"}', at)).toBe(0)
      expect(await s.enqueueWebhookEvent('A', 'evt_2', 'presence.changed', '{}', at)).toBe(0)
      const log = await s.listWebhookDeliveries('A', 'wh_0000000000000002')
      expect(log.map(d => [d.eventId, d.eventType, d.status, d.attempts, d.body, d.createdAt, d.nextAttemptAt])).toEqual([['evt_1', 'call.missed', 'pending', 0, '{"id":"evt_1"}', at, at]])
      expect(log[0]!.id).toMatch(/^dlv_[0-9a-f]{32}$/)
      expect(await s.listWebhookDeliveries('A', 'wh_0000000000000003')).toEqual([])
      expect(await s.listWebhookDeliveries('B', 'wh_0000000000000005')).toEqual([])
      // One subscription, whatever it takes (a test); none of another tenant.
      const test = (await s.enqueueWebhookDelivery('A', 'wh_0000000000000003', 'evt_t', 'webhook.test', '{}', at)) as WebhookDeliveryRecord
      expect([test.subscriptionId, test.eventType, test.status]).toEqual(['wh_0000000000000003', 'webhook.test', 'pending'])
      expect(await s.enqueueWebhookDelivery('B', 'wh_0000000000000003', 'evt_u', 'webhook.test', '{}', at)).toBeNull()
      // Two pending at most: wh_1 and wh_2 have one; the second event fills them, the third is recorded failed, told
      // and counted for each.
      const told: string[][] = []
      expect(await s.enqueueWebhookEvent('A', 'evt_3', 'call.missed', '{}', at, { maxPending: 2, onBacklog: ids => told.push(ids) })).toBe(2)
      expect(told).toEqual([])
      expect(await s.enqueueWebhookEvent('A', 'evt_4', 'call.missed', '{}', at, { maxPending: 2, onBacklog: ids => told.push(ids) })).toBe(0)
      expect(told.map(ids => [...ids].sort())).toEqual([['wh_0000000000000001', 'wh_0000000000000002']])
      const [full] = await s.listWebhookDeliveries('A', 'wh_0000000000000001', { status: 'failed' })
      expect([full?.eventId, full?.lastError, full?.nextAttemptAt]).toEqual(['evt_4', 'backlog', undefined])
      await s.enqueueWebhookEvent('A', 'evt_5', 'call.missed', '{}', t(9), { maxPending: 2 })
      const counted = await s.getWebhookSubscription('A', 'wh_0000000000000001')
      expect([counted?.backlog, counted?.backlogAt]).toEqual([2, t(9)])
      // A test or a replay is held to the cap too: nothing queued.
      expect(await s.enqueueWebhookDelivery('A', 'wh_0000000000000001', 'evt_t2', 'webhook.test', '{}', at, 2)).toBe('full')
      expect(await s.replayWebhookDelivery('A', 'wh_0000000000000001', full!.id, at, 2)).toBe('full')
      expect((await s.listWebhookDeliveries('A', 'wh_0000000000000001', { status: 'pending' })).length).toBe(2)
      // Resumed (or enabled again): counted afresh.
      expect(await s.resumeWebhookSubscription('B', 'wh_0000000000000001')).toBe(false)
      expect(await s.resumeWebhookSubscription('A', 'wh_0000000000000001')).toBe(true)
      expect((await s.getWebhookSubscription('A', 'wh_0000000000000001'))?.backlog).toBeUndefined()
      await s.close()
    })

    it('hands each due delivery to one claimer at a time, until its lease ends, and keeps the outcome of the one that holds it', async () => {
      const s = await make()
      await s.addWebhookSubscription(subscription({}), 20)
      await s.enqueueWebhookEvent('A', 'evt_1', 'call.missed', '{"n":1}', t(0))
      await s.enqueueWebhookEvent('A', 'evt_2', 'call.missed', '{"n":2}', t(5))
      expect(await s.claimWebhookDeliveries(10, OPEN, { now: t(-1), leaseUntil: t(59) })).toEqual([])
      const [first, ...rest] = await s.claimWebhookDeliveries(10, OPEN, { now: t(1), leaseUntil: t(61) })
      expect(rest).toEqual([])
      expect([first?.eventId, first?.attempts, first?.url, first?.secretEnc, first?.secretPrevEnc, first?.lastAttemptAt]).toEqual(['evt_1', 1, 'https://crm.example.org/in', 'enc', undefined, t(1)])
      // Held: not handed again before its lease ends; the other one once due.
      expect((await s.claimWebhookDeliveries(10, OPEN, { now: t(10), leaseUntil: t(70) })).map(d => d.eventId)).toEqual(['evt_2'])
      // Failed, due again later, a failure counted for the subscription; an outcome with another claim is ignored.
      expect(await s.completeWebhookDelivery(first!.id, 'not-the-claim', { delivered: true, at: t(2), status: 204 })).toBeNull()
      expect(await s.completeWebhookDelivery(first!.id, first!.claim, { delivered: false, at: t(2), status: 500, error: 'http', retryAt: t(30) })).toEqual({ failures: 1, failingSince: t(2), at: t(2) })
      expect(await s.completeWebhookDelivery(first!.id, first!.claim, { delivered: true, at: t(3), status: 204 })).toBeNull()
      let d = (await s.listWebhookDeliveries('A', 'wh_0000000000000001', { status: 'pending' })).find(x => x.eventId === 'evt_1')
      expect([d?.status, d?.attempts, d?.lastStatus, d?.lastError, d?.nextAttemptAt]).toEqual(['pending', 1, 500, 'http', t(30)])
      const again = await s.claimWebhookDeliveries(10, OPEN, { now: t(30), leaseUntil: t(90) })
      expect(again.map(x => [x.eventId, x.attempts])).toEqual([['evt_1', 2]])
      // Delivered: the subscription's failures start afresh.
      expect(await s.completeWebhookDelivery(again[0]!.id, again[0]!.claim, { delivered: true, at: t(31), status: 204 })).toEqual({ failures: 0, at: t(31) })
      d = (await s.listWebhookDeliveries('A', 'wh_0000000000000001', { status: 'delivered' }))[0]
      expect([d?.eventId, d?.status, d?.lastStatus, d?.lastError, d?.deliveredAt, d?.nextAttemptAt]).toEqual(['evt_1', 'delivered', 204, undefined, t(31), undefined])
      // A lease that ended without an outcome (the Gateway stopped): handed again, counted as another attempt.
      const taken = await s.claimWebhookDeliveries(10, OPEN, { now: t(71), leaseUntil: t(131) })
      expect(taken.map(x => [x.eventId, x.attempts])).toEqual([['evt_2', 2]])
      // Failed for good: no retry.
      expect(await s.completeWebhookDelivery(taken[0]!.id, taken[0]!.claim, { delivered: false, at: t(72), error: 'timeout' })).toEqual({ failures: 1, failingSince: t(72), at: t(72) })
      d = (await s.listWebhookDeliveries('A', 'wh_0000000000000001', { status: 'failed' }))[0]
      expect([d?.eventId, d?.status, d?.lastError, d?.lastStatus, d?.nextAttemptAt]).toEqual(['evt_2', 'failed', 'timeout', undefined, undefined])
      expect(await s.claimWebhookDeliveries(10, OPEN, { now: t(1000), leaseUntil: t(1060) })).toEqual([])
      // One whose last attempt never came back (its lease lapsed, its attempts used): failed, never taken again.
      await s.enqueueWebhookEvent('A', 'evt_3', 'call.missed', '{}', t(1000))
      const [last] = await s.claimWebhookDeliveries(10, { ...OPEN, maxAttempts: 1 }, { now: t(1001), leaseUntil: t(1061) })
      expect(last?.eventId).toBe('evt_3')
      expect(await s.claimWebhookDeliveries(10, { ...OPEN, maxAttempts: 1 }, { now: t(1100), leaseUntil: t(1160) })).toEqual([])
      // The sweep fails it (once its lease lapsed), apart from the claims.
      expect(await s.sweepWebhookDeliveries(1, t(1050))).toBe(0)
      expect(await s.sweepWebhookDeliveries(1, t(1100))).toBe(1)
      d = (await s.listWebhookDeliveries('A', 'wh_0000000000000001')).find(x => x.eventId === 'evt_3')
      expect([d?.status, d?.lastError, d?.attempts, d?.nextAttemptAt]).toEqual(['failed', 'abandoned', 1, undefined])
      expect(await s.sweepWebhookDeliveries(1, t(1200))).toBe(0)
      await s.close()
    })

    it('shares what is sent at once between tenants and subscriptions: each within its cap, each tenant in turn, whatever the claimers', async () => {
      const s = await make()
      await s.addWebhookSubscription(subscription({}), 20)
      await s.addWebhookSubscription(subscription({ id: 'wh_0000000000000002', events: ['call.ended'] }), 20)
      await s.addWebhookSubscription(subscription({ tenantId: 'B', id: 'wh_0000000000000003' }), 20)
      // Tenant A queued 10 events (5 for each of its subscriptions, in turn) before tenant B queued 2.
      for (let i = 1; i <= 5; i++) {
        await s.enqueueWebhookEvent('A', `evt_m${i}`, 'call.missed', '{}', t(i))
        await s.enqueueWebhookEvent('A', `evt_e${i}`, 'call.ended', '{}', t(i + 0.5))
      }
      for (let i = 1; i <= 2; i++) await s.enqueueWebhookEvent('B', `evt_b${i}`, 'call.missed', '{}', t(10 + i))
      const caps = { perSubscription: 2, perTenant: 3, maxAttempts: 9 }
      const name = (d: { subscriptionId: string; eventId: string }) => `${d.subscriptionId.slice(-1)}:${d.eventId}`
      // Two at a time: A's earliest and B's earliest, not A's two earliest.
      const first = await s.claimWebhookDeliveries(2, caps, { now: t(20), leaseUntil: t(80) })
      expect(first.map(name).sort()).toEqual(['1:evt_m1', '3:evt_b1'])
      // Then what is left within the caps: A three at most in all, each of its subscriptions two; B the rest.
      const second = await s.claimWebhookDeliveries(10, caps, { now: t(20), leaseUntil: t(80) })
      expect(second.map(name).sort()).toEqual(['1:evt_m2', '2:evt_e1', '3:evt_b2'])
      expect(await s.claimWebhookDeliveries(10, caps, { now: t(20), leaseUntil: t(80) })).toEqual([])
      // One of A's done: one more of A (three at most), its earliest due within the caps.
      const done = first.find(d => d.tenantId === 'A')!
      await s.completeWebhookDelivery(done.id, done.claim, { delivered: true, at: t(21), status: 204 })
      expect((await s.claimWebhookDeliveries(10, caps, { now: t(22), leaseUntil: t(82) })).map(name)).toEqual(['2:evt_e2'])
      await s.close()
    })

    it('never lets two claimers at once take more than a cap', async () => {
      const s = await make()
      await s.addWebhookSubscription(subscription({}), 20)
      for (let i = 1; i <= 6; i++) await s.enqueueWebhookEvent('A', `evt_${i}`, 'call.missed', '{}', t(i))
      const caps = { perSubscription: 2, perTenant: 8, maxAttempts: 9 }
      const both = await Promise.all([s.claimWebhookDeliveries(10, caps, { now: t(10), leaseUntil: t(70) }), s.claimWebhookDeliveries(10, caps, { now: t(10), leaseUntil: t(70) }), s.claimWebhookDeliveries(10, caps, { now: t(10), leaseUntil: t(70) })])
      expect(both.flat().map(d => d.eventId).sort()).toEqual(['evt_1', 'evt_2'])
      await s.close()
    })

    it('serves a tenant with room before tenants at their cap, whatever their backlog, as many as there are (review 10a, third, n°2)', async () => {
      const s = await make()
      const caps = { perSubscription: 4, perTenant: 4, maxAttempts: 9 }
      // Two tenants, each holding its 4, with an older backlog; then a third with one delivery due.
      for (const [i, tenant] of ['A', 'B'].entries()) {
        await s.addWebhookSubscription(subscription({ tenantId: tenant, id: `wh_000000000000000${i + 1}` }), 20)
        for (let k = 0; k < 10; k++) await s.enqueueWebhookEvent(tenant, `evt_${tenant}${k}`, 'call.missed', '{}', t(k))
      }
      expect((await s.claimWebhookDeliveries(8, caps, { now: t(20), leaseUntil: t(80) })).length).toBe(8)
      await s.addWebhookSubscription(subscription({ tenantId: 'C', id: 'wh_0000000000000009' }), 20)
      await s.enqueueWebhookEvent('C', 'evt_C0', 'call.missed', '{}', t(19))
      const [one, ...none] = await s.claimWebhookDeliveries(1, caps, { now: t(21), leaseUntil: t(81) })
      expect([one?.tenantId, none]).toEqual(['C', []])
      // Many tenants at their cap ahead of it: the same.
      for (const tenant of ['D', 'E', 'F', 'G']) {
        await s.addWebhookSubscription(subscription({ tenantId: tenant, id: `wh_00000000000000${tenant.charCodeAt(0)}` }), 20)
        for (let k = 0; k < 6; k++) await s.enqueueWebhookEvent(tenant, `evt_${tenant}${k}`, 'call.missed', '{}', t(k))
      }
      expect((await s.claimWebhookDeliveries(16, caps, { now: t(22), leaseUntil: t(82) })).length).toBe(16)
      await s.addWebhookSubscription(subscription({ tenantId: 'H', id: 'wh_0000000000000072' }), 20)
      await s.enqueueWebhookEvent('H', 'evt_H0', 'call.missed', '{}', t(21))
      expect((await s.claimWebhookDeliveries(1, caps, { now: t(23), leaseUntil: t(83) })).map(d => d.tenantId)).toEqual(['H'])
      await s.close()
    })

    it('gives each place to the tenant holding fewest, then to the one served least recently, and keeps the reserve for a tenant holding none (review 10a, third, n°1)', async () => {
      const s = await make()
      const caps = { perSubscription: 8, perTenant: 8, maxAttempts: 9 }
      await s.addWebhookSubscription(subscription({ tenantId: 'A', id: 'wh_0000000000000001' }), 20)
      await s.addWebhookSubscription(subscription({ tenantId: 'B', id: 'wh_0000000000000002' }), 20)
      // A's backlog: t(0), then from t(5); B's from t(1), older than A's from its second on.
      await s.enqueueWebhookEvent('A', 'evt_A0', 'call.missed', '{}', t(0))
      for (let k = 1; k <= 6; k++) await s.enqueueWebhookEvent('A', `evt_A${k}`, 'call.missed', '{}', t(4 + k))
      for (let k = 1; k <= 6; k++) await s.enqueueWebhookEvent('B', `evt_B${k}`, 'call.missed', '{}', t(k))
      const one = async (sec: number, c: typeof caps = caps) => (await s.claimWebhookDeliveries(1, c, { now: t(sec), leaseUntil: t(sec + 60) })).map(d => d.eventId)
      // The earliest due first when nothing else tells them apart; then B, which holds none.
      expect(await one(20)).toEqual(['evt_A0'])
      expect(await one(21)).toEqual(['evt_B1'])
      // One each: A, served least recently, before B, whose backlog is older.
      expect(await one(22)).toEqual(['evt_A1'])
      // B holds fewest.
      expect(await one(23)).toEqual(['evt_B2'])
      // The reserve: of 3 places, 2 kept for a tenant holding none; there is none, so one only is taken.
      expect((await s.claimWebhookDeliveries(3, { ...caps, reserve: 2 }, { now: t(24), leaseUntil: t(84) })).length).toBe(1)
      await s.addWebhookSubscription(subscription({ tenantId: 'C', id: 'wh_0000000000000003' }), 20)
      await s.enqueueWebhookEvent('C', 'evt_C1', 'call.missed', '{}', t(23))
      const reserved = await s.claimWebhookDeliveries(2, { ...caps, reserve: 2 }, { now: t(25), leaseUntil: t(85) })
      expect(reserved.map(d => d.eventId)).toEqual(['evt_C1'])
      await s.close()
    })

    it('fills every place of a claim while as many are due, giving no subscription more places than it has due (review 10a, fourth, n°3)', async () => {
      const s = await make()
      const caps = { perSubscription: 2, perTenant: 4, maxAttempts: 9 }
      const id = (n: number) => `wh_${n.toString(16).padStart(16, '0')}`
      // Four tenants with one delivery due; four others with two subscriptions of 20 due each.
      for (let i = 0; i < 4; i++) {
        await s.addWebhookSubscription(subscription({ tenantId: `S${i}`, id: id(i + 1) }), 20)
        await s.enqueueWebhookEvent(`S${i}`, `evt_S${i}`, 'call.missed', '{}', t(i))
      }
      for (let i = 0; i < 4; i++) {
        await s.addWebhookSubscription(subscription({ tenantId: `L${i}`, id: id(100 + 2 * i) }), 20)
        await s.addWebhookSubscription(subscription({ tenantId: `L${i}`, id: id(101 + 2 * i) }), 20)
        for (let k = 0; k < 20; k++) await s.enqueueWebhookEvent(`L${i}`, `evt_L${i}_${k}`, 'call.missed', '{}', t(10 + k))
      }
      const claimed = await s.claimWebhookDeliveries(16, caps, { now: t(60), leaseUntil: t(120) })
      expect(claimed).toHaveLength(16)
      const of = (prefix: string) => claimed.filter(d => d.tenantId.startsWith(prefix)).length
      expect([of('S'), of('L')]).toEqual([4, 12])
      await s.close()
    })

    it('passes over the tenants whose every subscription holds its cap, however many come first (review 10a, third, n°2; fourth, n°7)', async () => {
      const s = await make()
      const caps = { perSubscription: 1, perTenant: 4, maxAttempts: 9 }
      // X and W: one subscription each, holding its one delivery, more due behind it.
      for (const [i, tenant] of ['X', 'W'].entries()) {
        await s.addWebhookSubscription(subscription({ tenantId: tenant, id: `wh_00000000000000a${i}` }), 20)
        for (let k = 0; k < 3; k++) await s.enqueueWebhookEvent(tenant, `evt_${tenant}${k}`, 'call.missed', '{}', t(k))
      }
      expect(await s.claimWebhookDeliveries(2, caps, { now: t(10), leaseUntil: t(70) })).toHaveLength(2)
      // Y: three subscriptions, two of them holding theirs (Y holds more than X or W: it comes after them)...
      await s.addWebhookSubscription(subscription({ tenantId: 'Y', id: 'wh_00000000000000b1' }), 20)
      await s.addWebhookSubscription(subscription({ tenantId: 'Y', id: 'wh_00000000000000b2' }), 20)
      await s.addWebhookSubscription(subscription({ tenantId: 'Y', id: 'wh_00000000000000b3', events: ['call.ended'] }), 20)
      await s.enqueueWebhookEvent('Y', 'evt_Y1', 'call.missed', '{}', t(11))
      expect((await s.claimWebhookDeliveries(2, caps, { now: t(12), leaseUntil: t(72) })).map(d => d.tenantId)).toEqual(['Y', 'Y'])
      // ...and its third has one due: taken, X and W passed over (nothing of theirs can be taken).
      await s.enqueueWebhookEvent('Y', 'evt_Y2', 'call.ended', '{}', t(13))
      expect((await s.claimWebhookDeliveries(2, caps, { now: t(14), leaseUntil: t(74) })).map(d => d.eventId)).toEqual(['evt_Y2'])
      await s.close()
    })

    it('never lets tests and replays asked at once pass the cap of pending deliveries (review 10a, third, n°14; fourth, n°7)', async () => {
      const s = await make()
      await s.addWebhookSubscription(subscription({}), 20)
      for (let k = 0; k < 5; k++) await s.enqueueWebhookEvent('A', `evt_${k}`, 'call.missed', '{}', t(k))
      const asked = await Promise.all(
        Array.from({ length: 10 }, (_, k) => s.enqueueWebhookDelivery('A', 'wh_0000000000000001', `evt_t${k}`, 'webhook.test', '{}', t(10), 10).then(r => (r === null || typeof r === 'string' ? r : 'queued')))
      )
      expect(asked.filter(r => r === 'queued')).toHaveLength(5)
      expect(asked.filter(r => r === 'full')).toHaveLength(5)
      expect(await s.listWebhookDeliveries('A', 'wh_0000000000000001', { status: 'pending', limit: 100 })).toHaveLength(10)
      await s.close()
    })

    it('leaves the deliveries of a paused subscription waiting, and disables one that kept failing', async () => {
      const s = await make()
      await s.addWebhookSubscription(subscription({}), 20)
      await s.addWebhookSubscription(subscription({ tenantId: 'B', id: 'wh_0000000000000002' }), 20)
      await s.enqueueWebhookEvent('A', 'evt_1', 'call.missed', '{}', t(0))
      await s.enqueueWebhookEvent('A', 'evt_2', 'call.missed', '{}', t(0))
      await s.pauseWebhookSubscription('B', 'wh_0000000000000001', t(100))
      expect(await s.getWebhookSubscription('A', 'wh_0000000000000001')).toEqual(subscription({}))
      await s.pauseWebhookSubscription('A', 'wh_0000000000000001', t(100))
      expect((await s.getWebhookSubscription('A', 'wh_0000000000000001'))?.pausedUntil).toBe(t(100))
      expect(await s.claimWebhookDeliveries(10, OPEN, { now: t(50), leaseUntil: t(110) })).toEqual([])
      // Lifted (a test, a replay), and paused again.
      await s.pauseWebhookSubscription('A', 'wh_0000000000000001', null)
      expect((await s.getWebhookSubscription('A', 'wh_0000000000000001'))?.pausedUntil).toBeUndefined()
      await s.pauseWebhookSubscription('A', 'wh_0000000000000001', t(100))
      const [one] = await s.claimWebhookDeliveries(1, OPEN, { now: t(100), leaseUntil: t(160) })
      // A failure keeps the pause written; a delivery lifts it.
      expect(await s.completeWebhookDelivery(one!.id, one!.claim, { delivered: false, at: t(101), error: 'timeout', retryAt: t(200) })).toEqual({ failures: 1, failingSince: t(101), at: t(101) })
      expect((await s.getWebhookSubscription('A', 'wh_0000000000000001'))?.pausedUntil).toBe(t(100))
      expect(await s.disableFailingWebhookSubscription('B', 'wh_0000000000000001', t(102))).toBe(false)
      expect(await s.disableFailingWebhookSubscription('A', 'wh_0000000000000001', t(102))).toBe(true)
      expect(await s.disableFailingWebhookSubscription('A', 'wh_0000000000000001', t(103))).toBe(false)
      const w = await s.getWebhookSubscription('A', 'wh_0000000000000001')
      expect([w?.enabled, w?.disabledReason, w?.failures, w?.updatedAt]).toEqual([false, 'failing', 1, t(102)])
      expect((await s.listWebhookDeliveries('A', 'wh_0000000000000001', { status: 'pending' })).length).toBe(0)
      expect(await s.claimWebhookDeliveries(10, OPEN, { now: t(300), leaseUntil: t(360) })).toEqual([])
      // Enabled again by an administrator: afresh.
      await s.updateWebhookSubscription(subscription({ enabled: true, updatedAt: t(400) }))
      const again = await s.getWebhookSubscription('A', 'wh_0000000000000001')
      expect([again?.enabled, again?.disabledReason, again?.failures, again?.failingSince, again?.pausedUntil]).toEqual([true, undefined, 0, undefined, undefined])
      await s.close()
    })

    it('counts the tests and replays asked of a subscription and of a tenant, once accepted only, a number per window', async () => {
      const s = await make()
      await s.addWebhookSubscription(subscription({}), 20)
      await s.addWebhookSubscription(subscription({ id: 'wh_0000000000000002' }), 20)
      const quota = { perSubscription: 2, windowMs: 60_000 }
      let n = 0
      const test = (tenant: string, sub: string, sec: number, q: { perSubscription: number; perTenant?: number; windowMs: number } = quota, max?: number) =>
        s.enqueueWebhookDelivery(tenant, sub, `evt_q${++n}`, 'webhook.test', '{}', t(sec), max, q).then(r => (r === null || typeof r === 'string' ? r : 'queued'))
      expect(await test('A', 'wh_0000000000000001', 0)).toBe('queued')
      expect(await test('A', 'wh_0000000000000001', 1)).toBe('queued')
      expect(await test('A', 'wh_0000000000000001', 2)).toBe('rate')
      expect(await test('A', 'wh_0000000000000002', 2)).toBe('queued')
      // Another tenant's id: none, and nothing counted.
      expect(await test('B', 'wh_0000000000000002', 2)).toBeNull()
      expect(await test('A', 'wh_0000000000000001', 60.5)).toBe('queued')
      // A subscription deleted and made again counts the same.
      expect(await test('A', 'wh_0000000000000001', 61)).toBe('queued')
      expect(await s.deleteWebhookSubscription('A', 'wh_0000000000000001')).toBe(true)
      await s.addWebhookSubscription(subscription({}), 20)
      expect(await test('A', 'wh_0000000000000001', 62)).toBe('rate')
      // And the tenant's all together: 3 within the minute (wh_1 at t(60.5) and t(61), and this one).
      await s.addWebhookSubscription(subscription({ id: 'wh_0000000000000003' }), 20)
      expect(await test('A', 'wh_0000000000000003', 62, { ...quota, perTenant: 3 })).toBe('queued')
      expect(await test('A', 'wh_0000000000000003', 62.5, { ...quota, perTenant: 3 })).toBe('rate')
      expect(await test('A', 'wh_0000000000000003', 62.5, { ...quota, perTenant: 4 })).toBe('queued')
      // One refused (a subscription full) costs no place: the next one accepted still finds it.
      await s.addWebhookSubscription(subscription({ id: 'wh_0000000000000004' }), 20)
      expect(await test('A', 'wh_0000000000000004', 63, { perSubscription: 1, windowMs: 60_000 }, 1)).toBe('queued')
      expect(await test('A', 'wh_0000000000000004', 63.5, { perSubscription: 2, windowMs: 60_000 }, 1)).toBe('full')
      const [pending] = await s.claimWebhookDeliveries(10, OPEN, { now: t(64), leaseUntil: t(124) }).then(c => c.filter(d => d.subscriptionId === 'wh_0000000000000004'))
      await s.completeWebhookDelivery(pending!.id, pending!.claim, { delivered: true, at: t(64.5), status: 204 })
      expect(await test('A', 'wh_0000000000000004', 65, { perSubscription: 2, windowMs: 60_000 }, 1)).toBe('queued')
      // A replay of one still pending, unknown or of a subscription full costs none either.
      const replay = (id: string, sec: number, q = { perSubscription: 3, windowMs: 60_000 }, max?: number) => s.replayWebhookDelivery('A', 'wh_0000000000000004', id, t(sec), max, q).then(r => (r === null || typeof r === 'string' ? r : 'replayed'))
      const [queued] = await s.listWebhookDeliveries('A', 'wh_0000000000000004', { status: 'pending' })
      expect(await replay(queued!.id, 66)).toBe('pending')
      expect(await replay('dlv_00000000000000000000000000000000', 66)).toBeNull()
      expect(await replay(pending!.id, 66, undefined, 1)).toBe('full')
      expect(await replay(pending!.id, 66)).toBe('replayed')
      expect(await test('A', 'wh_0000000000000004', 66.5, { perSubscription: 3, windowMs: 60_000 })).toBe('rate')
      await s.close()
    })

    it('replays a delivery that is over, lists the log a page at a time, and purges it once old', async () => {
      const s = await make()
      await s.addWebhookSubscription(subscription({}), 20)
      for (let i = 1; i <= 5; i++) await s.enqueueWebhookEvent('A', `evt_${i}`, 'call.missed', `{"n":${i}}`, t(i))
      const page1 = await s.listWebhookDeliveries('A', 'wh_0000000000000001', { limit: 2 })
      expect(page1.map(d => d.eventId)).toEqual(['evt_5', 'evt_4'])
      const page2 = await s.listWebhookDeliveries('A', 'wh_0000000000000001', { limit: 2, before: { createdAt: page1[1]!.createdAt, id: page1[1]!.id } })
      expect(page2.map(d => d.eventId)).toEqual(['evt_3', 'evt_2'])
      const target = page2[0]!
      expect(await s.replayWebhookDelivery('A', 'wh_0000000000000001', target.id, t(10))).toBe('pending')
      // The three due at t(3) delivered (evt_1 to evt_3); evt_3 replayed.
      const claimed = await s.claimWebhookDeliveries(10, OPEN, { now: t(3), leaseUntil: t(63) })
      expect(claimed.map(d => d.eventId).sort()).toEqual(['evt_1', 'evt_2', 'evt_3'])
      for (const c of claimed) await s.completeWebhookDelivery(c.id, c.claim, { delivered: true, at: t(4), status: 200 })
      const replayed = (await s.replayWebhookDelivery('A', 'wh_0000000000000001', target.id, t(100))) as WebhookDeliveryRecord
      expect([replayed.status, replayed.attempts, replayed.nextAttemptAt, replayed.eventId, replayed.lastStatus, replayed.deliveredAt]).toEqual(['pending', 0, t(100), 'evt_3', undefined, undefined])
      expect(await s.replayWebhookDelivery('B', 'wh_0000000000000001', target.id, t(100))).toBeNull()
      expect(await s.replayWebhookDelivery('A', 'wh_0000000000000001', 'dlv_00000000000000000000000000000000', t(100))).toBeNull()
      // Old ones go unless pending: evt_1 and evt_2 (delivered), not evt_3 (replayed) nor those queued since.
      expect(await s.purgeWebhookDeliveries(t(3.5))).toBe(2)
      expect((await s.listWebhookDeliveries('A', 'wh_0000000000000001')).map(d => d.eventId)).toEqual(['evt_5', 'evt_4', 'evt_3'])
      await s.close()
    })

    it('fails the pending deliveries of a subscription disabled, and drops them with a subscription deleted', async () => {
      const s = await make()
      await s.addWebhookSubscription(subscription({}), 20)
      await s.enqueueWebhookEvent('A', 'evt_1', 'call.missed', '{}', '2026-10-16T10:00:00.000Z')
      await s.updateWebhookSubscription(subscription({ enabled: false }))
      const [d] = await s.listWebhookDeliveries('A', 'wh_0000000000000001')
      expect([d?.status, d?.lastError]).toEqual(['failed', 'disabled'])
      expect(await s.claimWebhookDeliveries(10, OPEN, { now: '2026-10-16T11:00:00.000Z', leaseUntil: '2026-10-16T11:01:00.000Z' })).toEqual([])
      expect(await s.enqueueWebhookEvent('A', 'evt_2', 'call.missed', '{}', '2026-10-16T10:00:00.000Z')).toBe(0)
      // A delivery queued for it (a replay asked before) is not taken while it is disabled.
      expect(await s.replayWebhookDelivery('A', 'wh_0000000000000001', d!.id, '2026-10-16T10:30:00.000Z')).not.toBeNull()
      expect(await s.claimWebhookDeliveries(10, OPEN, { now: '2026-10-16T11:00:00.000Z', leaseUntil: '2026-10-16T11:01:00.000Z' })).toEqual([])
      await s.deleteWebhookSubscription('A', 'wh_0000000000000001')
      expect(await s.listWebhookDeliveries('A', 'wh_0000000000000001')).toEqual([])
      await s.close()
    })

    it('erases what was sent about a person and what was told of their presence, not what is still owed nor anyone else', async () => {
      const s = await make()
      await s.addWebhookSubscription(subscription({ events: ['call.missed', 'presence.changed'] }), 20)
      await s.enqueueWebhookEvent('A', 'evt_1', 'call.missed', '{"user":"jdupont"}', t(0), { subjectUser: 'jdupont' })
      await s.enqueueWebhookEvent('A', 'evt_2', 'call.missed', '{"user":"jdupont"}', t(1), { subjectUser: 'jdupont' })
      await s.enqueueWebhookEvent('A', 'evt_3', 'call.missed', '{"user":"amartin"}', t(2), { subjectUser: 'amartin' })
      const claimed = await s.claimWebhookDeliveries(10, OPEN, { now: t(0.5), leaseUntil: t(60) })
      expect(claimed.map(d => d.eventId)).toEqual(['evt_1'])
      await s.completeWebhookDelivery(claimed[0]!.id, claimed[0]!.claim, { delivered: true, at: t(1), status: 204 })
      expect(await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_1', 60_000)).toBeTruthy()
      for (const user of ['jdupont', 'amartin']) await s.setWebhookState({ tenantId: 'A', subject: `presence:${user}`, state: 'busy', at: t(3), holder: 'gw_1' }, () => null)
      expect(await s.eraseWebhookSubject('B', 'jdupont')).toBe(0)
      expect(await s.eraseWebhookSubject('A', 'jdupont')).toBe(1)
      expect((await s.listWebhookDeliveries('A', 'wh_0000000000000001')).map(d => d.eventId)).toEqual(['evt_3', 'evt_2'])
      // What was still owed about them is sent with its body, then kept without it; never replayed (its body gone).
      const owed = await s.claimWebhookDeliveries(10, OPEN, { now: t(5), leaseUntil: t(65) })
      expect(owed.map(d => [d.eventId, d.body])).toEqual([['evt_2', '{"user":"jdupont"}'], ['evt_3', '{"user":"amartin"}']])
      for (const d of owed) await s.completeWebhookDelivery(d.id, d.claim, { delivered: true, at: t(6), status: 204 })
      const after = await s.listWebhookDeliveries('A', 'wh_0000000000000001')
      expect(after.map(d => [d.eventId, d.status, d.body])).toEqual([['evt_3', 'delivered', '{"user":"amartin"}'], ['evt_2', 'delivered', '']])
      expect(await s.replayWebhookDelivery('A', 'wh_0000000000000001', after[1]!.id, t(7))).toBeNull()
      expect(await s.replayWebhookDelivery('A', 'wh_0000000000000001', after[0]!.id, t(7))).not.toBeNull()
      // Told nothing of jdupont any more: the same status is a change again; amartin's is not.
      expect(await s.setWebhookState({ tenantId: 'A', subject: 'presence:jdupont', state: 'busy', at: t(4), holder: 'gw_1' }, () => null)).toEqual({ previous: undefined, queued: 0 })
      expect(await s.setWebhookState({ tenantId: 'A', subject: 'presence:amartin', state: 'busy', at: t(4), holder: 'gw_1' }, () => null)).toBeNull()
      await s.close()
    })

    it('tells a change of state once, from the holder of the lease only, never one older than what was told, its event queued with it', async () => {
      const s = await make()
      await s.addWebhookSubscription(subscription({ events: ['trunk.degraded', 'presence.changed'] }), 20)
      const at = (sec: number) => new Date(Date.now() + sec * 1000).toISOString()
      const change = (subject: string, state: string, sec: number, holder = 'gw_1') => ({ tenantId: 'A', subject, state, at: at(sec), holder })
      const event = (id: string) => (previous: string | undefined) => ({ id, type: 'trunk.degraded' as const, body: JSON.stringify({ id, previous: previous ?? null }) })
      // Nobody holds the lease: nothing written.
      expect(await s.setWebhookState(change('trunk:main', 'up', 0), event('evt_0'))).toBeNull()
      expect(await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_1', 60_000)).toBeTruthy()
      expect(await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_2', 60_000)).toBeNull()
      expect(await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_1', 60_000)).toBeTruthy()
      expect(await s.setWebhookState(change('trunk:main', 'up', 1, 'gw_2'), event('evt_0'))).toBeNull()
      expect(await s.setWebhookState(change('trunk:main', 'up', 1), () => null)).toEqual({ previous: undefined, queued: 0 })
      expect(await s.setWebhookState(change('trunk:main', 'up', 2), event('evt_1'))).toBeNull()
      expect(await s.setWebhookState(change('trunk:main', 'down', 3), event('evt_2'))).toEqual({ previous: 'up', queued: 1 })
      // Older than what was told (a change heard late): refused, whatever it says.
      expect(await s.setWebhookState(change('trunk:main', 'degraded', 2.5), event('evt_3'))).toBeNull()
      expect(await s.setWebhookState(change('trunk:main', 'down', 4), event('evt_4'))).toBeNull()
      expect(await s.setWebhookState({ ...change('trunk:main', 'down', 3), tenantId: 'B' }, event('evt_5'))).toEqual({ previous: undefined, queued: 0 })
      expect(await s.setWebhookState(change('trunk:main', 'degraded', 5), event('evt_6'))).toEqual({ previous: 'down', queued: 1 })
      const log = await s.listWebhookDeliveries('A', 'wh_0000000000000001')
      expect(log.map(d => [d.eventId, d.body])).toEqual([
        ['evt_6', '{"id":"evt_6","previous":"down"}'],
        ['evt_2', '{"id":"evt_2","previous":"up"}']
      ])
      // Two writes of the same change at once: one only finds it new.
      const both = await Promise.all([s.setWebhookState(change('presence:jdupont', 'busy', 6), () => null), s.setWebhookState(change('presence:jdupont', 'busy', 6.02), () => null)])
      expect(both.filter(x => x !== null)).toHaveLength(1)
      // What was told is kept whatever its age (a trunk down for longer than the retention is told recovered),
      // unless it is a trunk removed since before the retention.
      await s.purgeWebhookDeliveries(at(5.5))
      expect(await s.setWebhookState(change('trunk:main', 'degraded', 7), () => null)).toBeNull()
      expect(await s.setWebhookState(change('trunk:main', 'up', 8), event('evt_7'))).toEqual({ previous: 'degraded', queued: 1 })
      expect(await s.setWebhookState(change('trunk:gone', 'down', 8), () => null)).toEqual({ previous: undefined, queued: 0 })
      expect(await s.setWebhookState(change('trunk:gone', 'removed', 9), () => null)).toEqual({ previous: 'down', queued: 0 })
      expect(await s.listWebhookStates('A', 'trunk:')).toEqual([
        { subject: 'trunk:gone', state: 'removed' },
        { subject: 'trunk:main', state: 'up' }
      ])
      expect(await s.listWebhookStates('B', 'presence:')).toEqual([])
      await s.purgeWebhookDeliveries(at(10))
      expect(await s.listWebhookStates('A', 'trunk:')).toEqual([{ subject: 'trunk:main', state: 'up' }])
      expect(Math.abs(Date.parse(await s.clock()) - Date.now())).toBeLessThan(60_000)
      await s.close()
    })

    it('dates what it writes on its own clock when it is given no time, the change told with that date', async () => {
      const s = await make()
      await s.addWebhookSubscription(subscription({ events: ['call.missed', 'presence.changed'] }), 20)
      const near = (iso: string | undefined) => Math.abs(Date.parse(iso ?? '') - Date.parse(new Date().toISOString())) < 60_000
      expect(await s.enqueueWebhookEvent('A', 'evt_1', 'call.missed', '{}', undefined)).toBe(1)
      const [queued] = await s.listWebhookDeliveries('A', 'wh_0000000000000001')
      expect(near(queued?.createdAt) && near(queued?.nextAttemptAt)).toBe(true)
      const [claimed] = await s.claimWebhookDeliveries(10, { ...OPEN, leaseMs: 30_000 })
      expect(claimed?.eventId).toBe('evt_1')
      expect(near(claimed?.lastAttemptAt)).toBe(true)
      expect(Date.parse(claimed!.nextAttemptAt!) - Date.parse(claimed!.lastAttemptAt!)).toBe(30_000)
      // A failure retried after a delay counted on the same clock.
      const health = await s.completeWebhookDelivery(claimed!.id, claimed!.claim, { delivered: false, error: 'unreachable', retryInMs: 45_000 })
      expect(near(health?.at) && health?.failingSince === health?.at).toBe(true)
      const [retried] = await s.listWebhookDeliveries('A', 'wh_0000000000000001')
      expect(Date.parse(retried!.nextAttemptAt!) - Date.parse(health!.at)).toBe(45_000)
      expect(await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_1', 60_000)).toBeTruthy()
      const dates: string[] = []
      expect(await s.setWebhookState({ tenantId: 'A', subject: 'presence:jdupont', state: 'busy', holder: 'gw_1' }, (_previous, at) => (dates.push(at), null))).toEqual({ previous: undefined, queued: 0 })
      expect(await s.setWebhookState({ tenantId: 'A', subject: 'presence:jdupont', state: 'away', holder: 'gw_1' }, (_previous, at) => (dates.push(at), null))).toEqual({ previous: 'busy', queued: 0 })
      expect(dates.every(near) && Date.parse(dates[1]!) >= Date.parse(dates[0]!)).toBe(true)
      const quota = { perSubscription: 1, windowMs: 60_000 }
      expect(await s.enqueueWebhookDelivery('A', 'wh_0000000000000001', 'evt_q1', 'webhook.test', '{}', undefined, undefined, quota)).toMatchObject({ eventId: 'evt_q1' })
      expect(await s.enqueueWebhookDelivery('A', 'wh_0000000000000001', 'evt_q2', 'webhook.test', '{}', undefined, undefined, quota)).toBe('rate')
      await s.close()
    })

    it('gives the lease to a holder that hears more tenants, never to one that hears fewer, and lets it write once the other could no longer', async () => {
      const s = await make()
      const write = (holder: string) => s.setWebhookState({ tenantId: 'A', subject: 'trunk:main', state: `up-${holder}`, holder }, () => null)
      expect(await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_one', 600, 1)).toBeTruthy()
      expect(await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_one', 600, 1)).toBeTruthy()
      expect(await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_other_one', 600, 1)).toBeNull()
      expect(await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_none', 600)).toBeNull()
      expect(await write('gw_one')).not.toBeNull()
      // One that hears two takes it at once, but writes only once what the first could still write is done (a third
      // of the lease later); the first writes no more meanwhile.
      const taken = await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_two', 600, 2)
      expect(taken).toBeTruthy()
      const wait = Date.parse(taken!.writeFrom) - Date.parse(await s.clock())
      expect(wait).toBeGreaterThan(100)
      expect(wait).toBeLessThanOrEqual(200)
      expect(await write('gw_one')).toBeNull()
      expect(await write('gw_two')).toBeNull()
      expect(await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_one', 600, 1)).toBeNull()
      await new Promise(r => setTimeout(r, wait + 20))
      expect(await write('gw_two')).not.toBeNull()
      // Its renewal keeps the time it writes from, and writes until a third of the lease before its end.
      const renewed = await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_two', 600, 2)
      expect(renewed!.writeFrom).toBe(taken!.writeFrom)
      // Its generation too: one more than the lease it took the role from, whatever the clocks.
      expect(renewed!.generation).toBe(taken!.generation)
      const left = Date.parse(renewed!.writeUntil) - Date.parse(await s.clock())
      expect(left).toBeGreaterThan(300)
      expect(left).toBeLessThanOrEqual(400)
      // Given back: another one takes it at once, and writes a third of its lease later (what was under way done).
      expect(await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_two', 0)).toBeNull()
      const next = await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_one', 600, 1)
      expect(next).toBeTruthy()
      expect(next!.generation).toBe(taken!.generation + 1)
      expect(Date.parse(next!.writeFrom) - Date.parse(await s.clock())).toBeGreaterThan(100)
      expect(await write('gw_two')).toBeNull()
      // A lease that lapsed: another one takes it and writes at once (its holder could not write for a third of it).
      await new Promise(r => setTimeout(r, 650))
      const lapsed = await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_none', 600)
      expect(Date.parse(lapsed!.writeFrom) - Date.parse(await s.clock())).toBeLessThanOrEqual(0)
      expect(await write('gw_none')).not.toBeNull()
      expect(lapsed!.generation).toBe(next!.generation + 1)
      // Given back and taken again by the same holder: a lease of its own, one more.
      expect(await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_none', 0)).toBeNull()
      expect((await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_none', 600))!.generation).toBe(lapsed!.generation + 1)
      await s.close()
    })

    it('writes back nothing told again from what a Gateway remembers of a subject the store keeps nothing of: erased since, or never told (review 10a, fourth, n°8)', async () => {
      const s = await make()
      await s.addWebhookSubscription(subscription({ events: ['presence.changed'] }), 20)
      expect(await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_1', 60_000)).toBeTruthy()
      const event = (id: string) => () => ({ id, type: 'presence.changed' as const, body: '{}' })
      const change = (user: string, state: string, known?: boolean) => ({ tenantId: 'A', subject: `presence:${user}`, state, holder: 'gw_1', ...(known ? { known } : {}) })
      await s.setWebhookState(change('jdupont', 'busy'), () => null)
      await s.setWebhookState(change('bmoreau', 'busy'), () => null)
      // Jean erased (on another Gateway, say): told again from memory, neither written nor told; Alice never told: the same.
      await s.eraseWebhookSubject('A', 'jdupont')
      expect(await s.setWebhookState(change('jdupont', 'available', true), event('evt_1'))).toBeNull()
      expect(await s.setWebhookState(change('amartin', 'dnd', true), event('evt_2'))).toBeNull()
      // Bernard, kept: told.
      expect(await s.setWebhookState(change('bmoreau', 'away', true), event('evt_3'))).toEqual({ previous: 'busy', queued: 1 })
      expect(await s.listWebhookStates('A', 'presence:')).toEqual([{ subject: 'presence:bmoreau', state: 'away' }])
      // A change heard (not told again from memory): written and told, whatever was kept.
      expect(await s.setWebhookState(change('amartin', 'dnd'), event('evt_4'))).toEqual({ previous: undefined, queued: 1 })
      await s.close()
    })

    // Step 11b (ADR 0023): the transcriptions of the messages, written under the lease of the mailboxes only.
    const leaseOf = async (s: Store, holder = 'gw_1'): Promise<FencedLease> => {
      const taken = await s.takeWebhookLease('voicemail:A', holder, 60_000)
      if (!taken) throw new Error('lease not taken')
      return { role: 'voicemail:A', holder, generation: taken.generation }
    }
    const transcript = (messageId: string, over: Partial<NewTranscript> = {}): NewTranscript => ({
      tenantId: 'A', holder: 'jdupont', messageId, extension: '102', receivedAt: '2026-10-18T10:00:00.000Z', status: 'pending', notice: 'pending', ...over
    })

    it('adds a message to transcribe once, under the lease of the mailboxes at its generation only, and keeps one past the pending ones allowed as busy (step 11b)', async () => {
      const s = await make()
      const lease = await leaseOf(s)
      expect(await s.addTranscript(transcript('m1'), lease, 2)).toBe('added')
      expect(await s.addTranscript(transcript('m1', { extension: '109' }), lease, 2)).toBe('exists')
      // Another tenant's pending ones count for it only.
      const leaseB = await s.takeWebhookLease('voicemail:B', 'gw_1', 60_000)
      expect(await s.addTranscript(transcript('m1', { tenantId: 'B' }), { role: 'voicemail:B', holder: 'gw_1', generation: leaseB!.generation }, 1)).toBe('added')
      expect(await s.addTranscript(transcript('m2', { holder: 'bdurand', extension: '103' }), lease, 2)).toBe('added')
      // A third pending one: kept, but not transcribed (busy), its notice still due.
      expect(await s.addTranscript(transcript('m3'), lease, 2)).toBe('busy')
      // One that is not to transcribe is no pending one.
      expect(await s.addTranscript(transcript('m4', { status: 'none', reason: 'too-long' }), lease, 2)).toBe('added')
      expect((await s.listTranscripts('A', 'jdupont')).map(t => [t.messageId, t.extension, t.status, t.reason ?? '', t.attempts, t.notice])).toEqual([
        ['m1', '102', 'pending', '', 0, 'pending'],
        ['m3', '102', 'none', 'busy', 0, 'pending'],
        ['m4', '102', 'none', 'too-long', 0, 'pending']
      ])
      expect((await s.listTranscripts('A', 'jdupont', ['m3', 'm9'])).map(t => t.messageId)).toEqual(['m3'])
      // Another holder, or the same once it gave the lease back (its generation passed): nothing written.
      expect(await s.addTranscript(transcript('m5'), { ...lease, holder: 'gw_2' }, 9)).toBe('fenced')
      await s.takeWebhookLease('voicemail:A', 'gw_1', 0)
      const again = await leaseOf(s)
      expect(again.generation).toBeGreaterThan(lease.generation)
      expect(await s.addTranscript(transcript('m5'), lease, 9)).toBe('fenced')
      expect(await s.addTranscript(transcript('m5'), again, 9)).toBe('added')
      await s.close()
    })

    it('takes no more pending ones than allowed however many are added at once, leaves one past them unwritten when asked to wait, and changes a notice from the state it was read in only (step 11b)', async () => {
      const s = await make()
      const lease = await leaseOf(s)
      const got = await Promise.all(['m1', 'm2', 'm3', 'm4', 'm5', 'm6'].map(id => s.addTranscript(transcript(id), lease, 1)))
      expect(got.filter(g => g === 'added')).toHaveLength(1)
      expect(got.filter(g => g === 'busy')).toHaveLength(5)
      // The reconciliation waits for room: nothing written, nothing said busy.
      expect(await s.addTranscript(transcript('m7'), lease, 1, 'wait')).toBe('full')
      expect(await s.listTranscripts('A', 'jdupont', ['m7'])).toEqual([])
      expect(await s.addTranscript(transcript('m7', { status: 'none', reason: 'too-long' }), lease, 1, 'wait')).toBe('added')
      const first = got.indexOf('added') + 1
      expect(await s.addTranscript(transcript(`m${first}`), lease, 1, 'wait')).toBe('exists')
      expect(await s.updateTranscript('A', 'jdupont', `m${first}`, { status: 'done', text: 'Bonjour' }, lease)).toBe(true)
      expect(await s.addTranscript(transcript('m8'), lease, 1, 'wait')).toBe('added')
      // A notice sent early, completed once: from `early` only, then from `edit` only.
      expect(await s.updateTranscript('A', 'jdupont', 'm8', { notice: 'early', noticeRoom: '!r:example.test', noticeEvent: '$e1' }, lease)).toBe(true)
      expect(await s.updateTranscript('A', 'jdupont', 'm8', { notice: 'edit' }, lease, 'sent')).toBe(false)
      expect(await s.updateTranscript('A', 'jdupont', 'm8', { notice: 'edit' }, lease, 'early')).toBe(true)
      expect((await s.dueTranscripts('A', 'notice', 10)).map(t => [t.messageId, t.notice])).toContainEqual(['m8', 'edit'])
      expect(await s.updateTranscript('A', 'jdupont', 'm8', { notice: 'sent', noticeEdit: '$e2' }, lease, 'edit')).toBe(true)
      expect(await s.updateTranscript('A', 'jdupont', 'm8', { notice: 'sent', noticeEdit: '$e3' }, lease, 'edit')).toBe(false)
      expect((await s.listTranscripts('A', 'jdupont', ['m8']))[0]).toMatchObject({ notice: 'sent', noticeEvent: '$e1', noticeEdit: '$e2' })
      await s.close()
    })

    it('changes a transcription under the lease only, dated later each time, and says what is due in each queue: a try due, a notice once transcribed or waited for, a withdrawal first', async () => {
      const s = await make()
      const lease = await leaseOf(s)
      await s.addTranscript(transcript('m1'), lease, 9)
      await s.addTranscript(transcript('m2'), lease, 9)
      await s.addTranscript(transcript('m3', { notice: 'none' }), lease, 9)
      // m1: pending, its try due; m2: tried, the next one later; m3: no notice, pending, due.
      expect(await s.updateTranscript('A', 'jdupont', 'm2', { attempts: 1, nextAt: new Date(Date.now() + 3_600_000).toISOString() }, lease)).toBe(true)
      expect((await s.dueTranscripts('A', 'transcribe', 10)).map(t => t.messageId)).toEqual(['m1', 'm3'])
      // No notice before its transcription, unless it waited longer than allowed (sent without its text then).
      expect((await s.dueTranscripts('A', 'notice', 10)).map(t => t.messageId)).toEqual([])
      expect((await s.dueTranscripts('A', 'notice', 10, 3_600_000)).map(t => t.messageId)).toEqual([])
      await new Promise(r => setTimeout(r, 30))
      expect((await s.dueTranscripts('A', 'notice', 10, 10)).map(t => t.messageId)).toEqual(['m1', 'm2'])
      // The rows of the holders left out (their mailboxes not read this round): none of theirs, all the others'.
      expect((await s.dueTranscripts('A', 'notice', 10, 10, ['jdupont'])).map(t => t.messageId)).toEqual([])
      expect((await s.dueTranscripts('A', 'transcribe', 10, undefined, ['jdupont'])).map(t => t.messageId)).toEqual([])
      expect((await s.dueTranscripts('A', 'notice', 10, 10, ['bmartin'])).map(t => t.messageId)).toEqual(['m1', 'm2'])
      expect((await s.dueTranscripts('A', 'transcribe', 10, undefined, ['bmartin'])).map(t => t.messageId)).toEqual(['m1', 'm3'])
      const [before] = await s.listTranscripts('A', 'jdupont', ['m1'])
      expect(await s.updateTranscript('A', 'jdupont', 'm1', { status: 'done', text: 'Bonjour Jean', attempts: 1 }, lease)).toBe(true)
      const [after] = await s.listTranscripts('A', 'jdupont', ['m1'])
      expect([after!.status, after!.text, after!.attempts, after!.notice, after!.noticeAttempts]).toEqual(['done', 'Bonjour Jean', 1, 'pending', 0])
      expect(Date.parse(after!.updatedAt)).toBeGreaterThan(Date.parse(before!.updatedAt))
      expect(after!.createdAt).toBe(before!.createdAt)
      // Transcribed: off the queue of the transcriptions, its notice due; m3's notice is none, its try due.
      expect((await s.dueTranscripts('A', 'transcribe', 10)).map(t => t.messageId)).toEqual(['m3'])
      expect((await s.dueTranscripts('A', 'notice', 10)).map(t => t.messageId)).toEqual(['m1'])
      // A notice tried: its next try its own, the transcription's left as it was.
      expect(await s.updateTranscript('A', 'jdupont', 'm1', { noticeAttempts: 1, noticeNextAt: new Date(Date.now() + 3_600_000).toISOString() }, lease)).toBe(true)
      expect((await s.dueTranscripts('A', 'notice', 10)).map(t => t.messageId)).toEqual([])
      expect((await s.listTranscripts('A', 'jdupont', ['m1']))[0]).toMatchObject({ attempts: 1, noticeAttempts: 1 })
      expect(await s.updateTranscript('A', 'jdupont', 'm1', { notice: 'sent', noticeRoom: '!room:example.test', noticeEvent: '$event1', noticeAttempts: 0 }, lease)).toBe(true)
      expect(await s.updateTranscript('A', 'jdupont', 'm3', { status: 'none', reason: 'failed' }, lease)).toBe(true)
      expect((await s.dueTranscripts('A', 'transcribe', 10)).map(t => t.messageId)).toEqual([])
      expect((await s.dueTranscripts('A', 'notice', 10)).map(t => t.messageId)).toEqual([])
      expect((await s.listTranscripts('A', 'jdupont', ['m1']))[0]).toMatchObject({ notice: 'sent', noticeRoom: '!room:example.test', noticeEvent: '$event1' })
      // A withdrawal comes before any notice to send.
      await s.addTranscript(transcript('m4', { status: 'none', reason: 'too-long' }), lease, 9)
      await s.eraseTranscripts('A', { holder: 'jdupont', messageId: 'm1' }, lease, true)
      expect((await s.dueTranscripts('A', 'notice', 10)).map(t => [t.messageId, t.notice])).toEqual([['m1', 'redact'], ['m4', 'pending']])
      expect((await s.dueTranscripts('A', 'notice', 1)).map(t => t.messageId)).toEqual(['m1'])
      // Not there, or under a lease no longer held: nothing written.
      expect(await s.updateTranscript('A', 'jdupont', 'm9', { attempts: 2 }, lease)).toBe(false)
      expect(await s.updateTranscript('B', 'jdupont', 'm3', { attempts: 2 }, lease)).toBe(false)
      expect(await s.updateTranscript('A', 'jdupont', 'm3', { attempts: 2 }, { ...lease, generation: lease.generation + 1 })).toBe(false)
      expect(await s.deleteTranscript('A', 'jdupont', 'm3', { ...lease, holder: 'gw_2' })).toBe(false)
      expect((await s.listTranscripts('A', 'jdupont', ['m3']))[0]!.attempts).toBe(0)
      expect(await s.deleteTranscript('A', 'jdupont', 'm3', lease)).toBe(true)
      expect(await s.deleteTranscript('A', 'jdupont', 'm3', lease)).toBe(false)
      expect((await s.listTranscripts('A', 'jdupont')).map(t => t.messageId)).toEqual(['m2', 'm4'])
      expect((await s.listTranscripts('A', 'jdupont', undefined, true)).map(t => t.messageId)).toEqual(['m1', 'm2', 'm4'])
      await s.close()
    })

    it("erases a holder's transcriptions, one message's or those received before a date: the text at once, the row kept while the bot's notice is to withdraw, or gone with it without a bot", async () => {
      const s = await make()
      const lease = await leaseOf(s)
      await s.addTranscript(transcript('m1', { receivedAt: '2026-09-01T10:00:00.000Z' }), lease, 9)
      await s.addTranscript(transcript('m2', { receivedAt: '2026-10-18T10:00:00.000Z' }), lease, 9)
      await s.addTranscript(transcript('m3', { holder: 'bdurand', receivedAt: '2026-09-01T10:00:00.000Z' }), lease, 9)
      await s.addTranscript(transcript('m4', { holder: 'bdurand', receivedAt: '2026-10-18T10:00:00.000Z' }), lease, 9)
      await s.updateTranscript('A', 'jdupont', 'm1', { status: 'done', text: 'Bonjour', notice: 'sent', noticeRoom: '!r:example.test', noticeEvent: '$e1' }, lease)
      await s.updateTranscript('A', 'bdurand', 'm3', { status: 'done', text: 'Salut' }, lease)
      // Under a lease no longer held: nothing.
      expect(await s.eraseTranscripts('A', { before: '2026-10-01T00:00:00.000Z' }, { ...lease, holder: 'gw_2' }, true)).toBeNull()
      expect(await s.listTranscripts('A', 'bdurand', ['m3'])).toHaveLength(1)
      // The retention period: m1 (its notice sent: kept to withdraw it, without its text) and m3 (gone).
      expect(await s.eraseTranscripts('A', { before: '2026-10-01T00:00:00.000Z' }, lease, true)).toEqual({ erased: 2, notices: 1 })
      expect((await s.listTranscripts('A', 'jdupont')).map(t => t.messageId)).toEqual(['m2'])
      expect((await s.listTranscripts('A', 'bdurand')).map(t => t.messageId)).toEqual(['m4'])
      const due = await s.dueTranscripts('A', 'notice', 10)
      const m1 = due.find(t => t.messageId === 'm1')!
      expect([m1.status, m1.text, m1.notice, m1.noticeRoom, m1.noticeEvent]).toEqual(['erased', undefined, 'redact', '!r:example.test', '$e1'])
      // Erased once: not counted again.
      expect(await s.eraseTranscripts('A', { before: '2026-10-01T00:00:00.000Z' }, lease, true)).toEqual({ erased: 0, notices: 0 })
      // One message of one holder only (another's of the same id left), then a holder's all.
      await s.addTranscript(transcript('m4', { holder: 'amartin', receivedAt: '2026-10-18T10:00:00.000Z' }), lease, 9)
      expect(await s.eraseTranscripts('A', { holder: 'bdurand', messageId: 'm4' }, lease, true)).toEqual({ erased: 1, notices: 0 })
      expect((await s.listTranscripts('A', 'amartin')).map(t => t.messageId)).toEqual(['m4'])
      expect(await s.eraseTranscripts('A', { holder: 'jdupont' }, lease, true)).toEqual({ erased: 1, notices: 0 })
      expect(await s.listTranscripts('A', 'jdupont')).toEqual([])
      expect(await s.listTranscripts('A', 'bdurand')).toEqual([])
      expect((await s.dueTranscripts('A', 'notice', 10)).map(t => t.messageId)).toEqual(['m1'])
      // Without a bot to withdraw them: every row goes, its notice counted as left in Chat.
      await s.updateTranscript('A', 'amartin', 'm4', { status: 'done', text: 'Coucou', notice: 'sent', noticeRoom: '!r:example.test', noticeEvent: '$e4' }, lease)
      await s.addTranscript(transcript('m5', { holder: 'amartin' }), lease, 9)
      expect(await s.eraseTranscripts('A', { holder: 'amartin' }, lease, false)).toEqual({ erased: 2, notices: 1 })
      expect(await s.listTranscripts('A', 'amartin', undefined, true)).toEqual([])
      await s.close()
    })

    it('keeps the holder of a person given an id someone had before them (its rank after a NUL) as it is, apart from the first one (step 11b)', async () => {
      const s = await make()
      const lease = await leaseOf(s)
      const second = 'jdupont\u00001'
      expect(await s.addTranscript(transcript('m1', { holder: second }), lease, 9)).toBe('added')
      expect(await s.addTranscript(transcript('m1'), lease, 9)).toBe('added')
      expect(await s.addTranscript(transcript('m1', { holder: 'jd%00' }), lease, 9)).toBe('added')
      expect(await s.updateTranscript('A', second, 'm1', { status: 'done', text: 'Bonjour' }, lease)).toBe(true)
      expect((await s.listTranscripts('A', second)).map(t => [t.holder, t.status])).toEqual([[second, 'done']])
      expect((await s.listTranscripts('A', 'jdupont')).map(t => [t.holder, t.status])).toEqual([['jdupont', 'pending']])
      expect((await s.listTranscripts('A', 'jd%00')).map(t => t.holder)).toEqual(['jd%00'])
      expect((await s.transcriptsChangedSince('A', '2026-01-01T00:00:00.000Z', 10)).map(t => t.holder)).toEqual([second])
      expect((await s.dueTranscripts('A', 'transcribe', 10)).map(t => t.holder).sort()).toEqual(['jd%00', 'jdupont'])
      expect(await s.eraseTranscripts('A', { holder: second }, lease, true)).toEqual({ erased: 1, notices: 0 })
      expect(await s.deleteTranscript('A', 'jd%00', 'm1', lease)).toBe(true)
      expect((await s.listTranscripts('A', 'jdupont')).map(t => t.holder)).toEqual(['jdupont'])
      await s.close()
    })

    it('counts the transcriptions that still wait, written down before a date', async () => {
      const s = await make()
      const lease = await leaseOf(s)
      await s.addTranscript(transcript('m1'), lease, 9)
      await s.addTranscript(transcript('m2', { status: 'none', reason: 'too-long', notice: 'none' }), lease, 9)
      await s.addTranscript(transcript('m3', { status: 'none', reason: 'too-long' }), lease, 9)
      const later = new Date(Date.now() + 60_000).toISOString()
      expect(await s.staleTranscripts('A', later)).toBe(2)
      expect(await s.staleTranscripts('A', '2026-01-01T00:00:00.000Z')).toBe(0)
      expect(await s.staleTranscripts('B', later)).toBe(0)
      await s.close()
    })

    it('lists the transcriptions done or none changed after a date, oldest change first, for the screens of their holder', async () => {
      const s = await make()
      const lease = await leaseOf(s)
      await s.addTranscript(transcript('m1'), lease, 9)
      await s.addTranscript(transcript('m2'), lease, 9)
      const start = (await s.listTranscripts('A', 'jdupont', ['m1']))[0]!.updatedAt
      expect(await s.transcriptsChangedSince('A', '2026-01-01T00:00:00.000Z', 10)).toEqual([])
      await s.updateTranscript('A', 'jdupont', 'm2', { status: 'none', reason: 'failed' }, lease)
      await s.updateTranscript('A', 'jdupont', 'm1', { status: 'done', text: 'Bonjour' }, lease)
      const changed = await s.transcriptsChangedSince('A', start, 10)
      expect(changed.map(t => [t.messageId, t.status])).toEqual([['m2', 'none'], ['m1', 'done']])
      expect(await s.transcriptsChangedSince('A', changed[1]!.updatedAt, 10)).toEqual([])
      expect((await s.transcriptsChangedSince('A', start, 1)).map(t => t.messageId)).toEqual(['m2'])
      expect(await s.transcriptsChangedSince('B', start, 10)).toEqual([])
      await s.close()
    })

    it('keeps the recordings of each tenant, one under way per call, and closes or erases each once (step 11d)', async () => {
      const s = await make()
      const rec = (id: string, over: Partial<RecordingRecord> = {}): RecordingRecord => ({
        id, tenantId: 'A', extension: '103', userId: 'bdurand', displayName: 'Bob Durand', callId: '1792479546.12', startedBy: 'alice', startedAt: '2026-10-20T10:00:00.000Z', state: 'recording', ...over
      })
      const R1 = '3f2b8c0e-4d1a-4b7e-9c55-0a1b2c3d4e51'
      const R2 = '3f2b8c0e-4d1a-4b7e-9c55-0a1b2c3d4e52'
      const R3 = '3f2b8c0e-4d1a-4b7e-9c55-0a1b2c3d4e53'
      const R4 = '3f2b8c0e-4d1a-4b7e-9c55-0a1b2c3d4e54'
      await s.addRecording(rec(R1))
      // One under way per call, in a tenant; the same call number of another tenant is another call.
      await expect(s.addRecording(rec(R2))).rejects.toBeInstanceOf(RecordingUnderWay)
      await s.addRecording(rec(R2, { tenantId: 'B', userId: 'carol', extension: '104' }))
      expect(await s.getRecordingUnderWay('A', '1792479546.12')).toMatchObject({ id: R1, userId: 'bdurand', displayName: 'Bob Durand' })
      expect(await s.getRecordingUnderWay('A', '1792479546.99')).toBeNull()
      expect((await s.listRecordingsUnderWay('A')).map(r => r.id)).toEqual([R1])
      expect((await s.listRecordingsUnderWay(EVERY_TENANT)).map(r => r.id).sort()).toEqual([R1, R2].sort())
      expect(await s.getRecording('B', R1)).toBeNull()
      // Closing: only from the state it is in; a second closing, or one of a recording erased meanwhile, changes nothing.
      expect(await s.updateRecording('B', R1, ['recording'], { state: 'ready' })).toBeNull()
      expect(await s.updateRecording('A', R1, ['recording'], { state: 'ready', endedAt: '2026-10-20T10:02:00.000Z', sizeBytes: 16044 })).toMatchObject({ state: 'ready', endedAt: '2026-10-20T10:02:00.000Z', sizeBytes: 16044 })
      expect(await s.updateRecording('A', R1, ['recording'], { state: 'failed' })).toBeNull()
      expect(await s.getRecordingUnderWay('A', '1792479546.12')).toBeNull()
      // The call may be recorded again once the first is closed; the list is newest first, of the tenant only.
      await s.addRecording(rec(R3, { startedAt: '2026-10-20T11:00:00.000Z', callId: '1792479546.12' }))
      await s.addRecording(rec(R4, { startedAt: '2026-10-01T09:00:00.000Z', callId: '1792479500.1', userId: 'jdupont', extension: '102', state: 'ready', endedAt: '2026-10-01T09:05:00.000Z' }))
      expect((await s.listRecordings('A')).map(r => r.id)).toEqual([R3, R1, R4])
      expect((await s.listRecordings('A', 2)).map(r => r.id)).toEqual([R3, R1])
      expect((await s.listRecordings('B')).map(r => r.id)).toEqual([R2])
      // What is to go: the erasing ones, and with a limit date the ready ones older than it; oldest first.
      expect(await s.listRecordingsToErase(null, 10, EVERY_TENANT)).toEqual([])
      expect((await s.listRecordingsToErase('2026-10-10T00:00:00.000Z', 10, 'A')).map(r => r.id)).toEqual([R4])
      expect((await s.listRecordingsToErase('2026-10-30T00:00:00.000Z', 10, EVERY_TENANT)).map(r => r.id)).toEqual([R4, R1])
      expect((await s.listRecordingsToErase('2026-10-30T00:00:00.000Z', 1, EVERY_TENANT)).map(r => r.id)).toEqual([R4])
      // The erasure of a person marks what is closed; what is under way (R3) is not, it is stopped first.
      expect(await s.eraseRecordingsOf('A', 'bdurand')).toBe(1)
      expect(await s.eraseRecordingsOf('A', 'bdurand')).toBe(0)
      expect(await s.eraseRecordingsOf('A', 'nobody')).toBe(0)
      expect((await s.listRecordingsToErase(null, 10, 'A')).map(r => r.id)).toEqual([R1])
      expect((await s.getRecording('A', R3))?.state).toBe('recording')
      expect((await s.getRecording('B', R2))?.state).toBe('recording')
      // Closed, it is marked at the next erasure. An erasure and a closing never overwrite each other.
      expect(await s.updateRecording('A', R3, ['recording'], { state: 'ready', endedAt: '2026-10-20T11:01:00.000Z' })).toMatchObject({ state: 'ready' })
      expect(await s.updateRecording('A', R3, ['recording'], { state: 'failed' })).toBeNull()
      expect(await s.eraseRecordingsOf('A', 'bdurand')).toBe(1)
      expect(await s.updateRecording('A', R3, ['recording'], { state: 'ready' })).toBeNull()
      // Purged: the person and their name go from the record, the line, the times and who started it stay.
      const purged = await s.updateRecording('A', R1, ['ready', 'failed', 'erasing'], { state: 'purged', forget: true })
      expect(purged).toMatchObject({ state: 'purged', extension: '103', startedBy: 'alice' })
      expect(purged?.userId).toBeUndefined()
      expect(purged?.displayName).toBeUndefined()
      expect((await s.getRecording('A', R1))?.userId).toBeUndefined()
      expect(await s.updateRecording('A', R1, ['ready', 'failed', 'erasing'], { state: 'purged' })).toBeNull()
      expect((await s.listRecordingsToErase(null, 10, 'A')).map(r => r.id)).toEqual([R3])
      // The records of what is purged go by age, those of what is not never.
      expect(await s.deletePurgedRecordings('2026-10-01T00:00:00.000Z')).toBe(0)
      expect(await s.deletePurgedRecordings('2026-10-30T00:00:00.000Z')).toBe(1)
      expect(await s.getRecording('A', R1)).toBeNull()
      expect((await s.listRecordings('A')).map(r => r.id)).toEqual([R3, R4])
      await s.close()
    })

    it('keeps the journal of the supervision by tenant, newest first, and purges the old lines (step 11d)', async () => {
      const s = await make()
      await s.addSupervisionLog('A', { at: '2026-10-20T10:00:00.000Z', actor: 'alice', action: 'record-start', extension: '103', recordingId: '3f2b8c0e-4d1a-4b7e-9c55-0a1b2c3d4e51' })
      await s.addSupervisionLog('A', { at: '2026-10-20T10:00:05.000Z', actor: 'alice', action: 'spy-listen', extension: '103' })
      await s.addSupervisionLog('A', { at: '2026-10-20T10:00:05.000Z', actor: 'alice', action: 'purge' })
      await s.addSupervisionLog('B', { at: '2026-10-20T10:00:06.000Z', actor: 'carol', action: 'record-stop' })
      expect(await s.listSupervisionLog('A')).toEqual([
        { at: '2026-10-20T10:00:05.000Z', actor: 'alice', action: 'purge' },
        { at: '2026-10-20T10:00:05.000Z', actor: 'alice', action: 'spy-listen', extension: '103' },
        { at: '2026-10-20T10:00:00.000Z', actor: 'alice', action: 'record-start', extension: '103', recordingId: '3f2b8c0e-4d1a-4b7e-9c55-0a1b2c3d4e51' }
      ])
      expect((await s.listSupervisionLog('A', 1)).map(e => e.action)).toEqual(['purge'])
      expect((await s.listSupervisionLog('B')).map(e => e.actor)).toEqual(['carol'])
      expect(await s.purgeSupervisionLog('2026-10-20T10:00:05.000Z')).toBe(1)
      expect(await s.purgeSupervisionLog('2026-10-21T00:00:00.000Z')).toBe(3)
      expect(await s.listSupervisionLog('A')).toEqual([])
      await s.close()
    })

    it('forgets what was told of a person whose mapping is removed', async () => {
      const s = await make()
      await s.upsertMapping({ tenantId: 'A', userId: 'jdupont', extension: '101' })
      expect(await s.takeWebhookLease(WEBHOOK_STATE_ROLE, 'gw_1', 60_000)).toBeTruthy()
      await s.setWebhookState({ tenantId: 'A', subject: 'presence:jdupont', state: 'busy', holder: 'gw_1' }, () => null)
      await s.setWebhookState({ tenantId: 'B', subject: 'presence:jdupont', state: 'busy', holder: 'gw_1' }, () => null)
      await s.deleteMapping('A', 'jdupont')
      expect(await s.listWebhookStates('A', 'presence:')).toEqual([])
      expect(await s.listWebhookStates('B', 'presence:')).toEqual([{ subject: 'presence:jdupont', state: 'busy' }])
      await s.close()
    })

    describe('shared between Gateway replicas', () => {
      const two = async () => {
        const a = (await make()) as SharedStore
        const b = (await replica(a)) as SharedStore
        return { a, b, close: async () => { await a.close(); if (b !== a) await b.close() } }
      }

      it('accepts a WebSocket ticket issued on one replica on another, once', async () => {
        const { a, b, close } = await two()
        await a.putTicket('t1', { tenantId: 'A', userId: 'alice' }, 30_000)
        expect(await b.takeTicket('t1')).toEqual({ tenantId: 'A', userId: 'alice' })
        expect(await a.takeTicket('t1')).toBeNull()
        expect(await b.takeTicket('t1')).toBeNull()
        expect(await b.takeTicket('never-issued')).toBeNull()
        await close()
      })

      it('lets only one of two replicas take the same ticket at the same time', async () => {
        const { a, b, close } = await two()
        await a.putTicket('race', { tenantId: 'A', userId: 'alice' }, 30_000)
        const taken = await Promise.all([a.takeTicket('race'), b.takeTicket('race'), a.takeTicket('race'), b.takeTicket('race')])
        expect(taken.filter(Boolean)).toEqual([{ tenantId: 'A', userId: 'alice' }])
        await close()
      })

      it('refuses a WebSocket ticket after its time, and burns it', async () => {
        const { a, b, close } = await two()
        await a.putTicket('late', { tenantId: 'A', userId: 'alice' }, 150)
        await a.putTicket('early', { tenantId: 'A', userId: 'bob' }, 30_000)
        await wait(400)
        expect(await b.takeTicket('late')).toBeNull()
        expect(await b.takeTicket('early')).toEqual({ tenantId: 'A', userId: 'bob' })
        await close()
      })

      it('refuses on every replica a session ended on one, until its time', async () => {
        const { a, b, close } = await two()
        expect(await b.isSessionRevoked('s1')).toBe(false)
        await a.revokeSession('s1', new Date(Date.now() + 60_000))
        await a.revokeSession('s1', new Date(Date.now() + 90_000))
        await a.revokeSession('past', new Date(Date.now() - 1_000))
        expect([await b.isSessionRevoked('s1'), await b.isSessionRevoked('s2'), await b.isSessionRevoked('past')]).toEqual([true, false, false])
        await close()
      })

      it('keeps the SSO session a ticket was asked in', async () => {
        const { a, b, close } = await two()
        const identity = { tenantId: 'A', userId: 'alice', session: { id: 's1', expiresAt: new Date('2027-01-01T00:00:00.000Z') } }
        await a.putTicket('ts', identity, 30_000)
        expect(await b.takeTicket('ts')).toEqual(identity)
        await close()
      })

      it('keeps the tenant of a ticket: the same user id of another tenant is another person', async () => {
        const { a, b, close } = await two()
        await a.putTicket('ta', { tenantId: 'A', userId: 'alice' }, 30_000)
        await a.putTicket('tb', { tenantId: 'B', userId: 'alice' }, 30_000)
        expect(await b.takeTicket('tb')).toEqual({ tenantId: 'B', userId: 'alice' })
        expect(await b.takeTicket('ta')).toEqual({ tenantId: 'A', userId: 'alice' })
        await close()
      })

      it('runs a periodic job on one replica only when two start it together', async () => {
        const { a, b, close } = await two()
        let runs = 0
        const work = async () => {
          runs++
          await wait(200)
        }
        const ran = await Promise.all([a.runExclusive('voicemail-sync', work), b.runExclusive('voicemail-sync', work)])
        expect(runs).toBe(1)
        expect(ran.filter(Boolean)).toHaveLength(1)
        await close()
      })

      it('runs the job again once it is done, whichever replica asks, and lets two other jobs run side by side', async () => {
        const { a, b, close } = await two()
        let runs = 0
        const work = async () => void runs++
        expect(await a.runExclusive('alert-purge', work)).toBe(true)
        expect(await b.runExclusive('alert-purge', work)).toBe(true)
        expect(runs).toBe(2)
        let both = 0
        const slow = async () => {
          both++
          await wait(150)
        }
        expect(await Promise.all([a.runExclusive('job-1', slow), b.runExclusive('job-2', slow)])).toEqual([true, true])
        expect(both).toBe(2)
        await close()
      })

      it('frees a job whose work failed, and tells the failure to the replica that ran it', async () => {
        const { a, b, close } = await two()
        await expect(a.runExclusive('voicemail-purge', async () => { throw new Error('boom') })).rejects.toThrow('boom')
        let runs = 0
        expect(await b.runExclusive('voicemail-purge', async () => void runs++)).toBe(true)
        expect(runs).toBe(1)
        await close()
      })

      it('counts a rate limit across replicas: the limit plus one, refused', async () => {
        const { a, b, close } = await two()
        const asks = [a, b, a, b, a].map(s => s.allowRate('dial:A:alice', 1, 5, 60_000))
        expect(await Promise.all(asks)).toEqual([true, true, true, true, true])
        expect(await a.allowRate('dial:A:alice', 1, 5, 60_000)).toBe(false)
        expect(await b.allowRate('dial:A:alice', 1, 5, 60_000)).toBe(false)
        await close()
      })

      it('lets exactly the limit through when both replicas ask at once', async () => {
        const { a, b, close } = await two()
        const answers = await Promise.all(Array.from({ length: 12 }, (_, i) => (i % 2 ? a : b).allowRate('race', 1, 5, 60_000)))
        expect(answers.filter(Boolean)).toHaveLength(5)
        await close()
      })

      it('counts a batch whole or not at all, and each key and tenant apart', async () => {
        const { a, b, close } = await two()
        expect(await a.allowRate('k', 3, 5, 60_000)).toBe(true)
        expect(await b.allowRate('k', 3, 5, 60_000)).toBe(false)
        expect(await b.allowRate('k', 2, 5, 60_000)).toBe(true)
        expect(await a.allowRate('k', 1, 5, 60_000)).toBe(false)
        expect(await a.allowRate('other-key', 5, 5, 60_000)).toBe(true)
        await close()
      })

      it("counts a key made of a tenant and a person's id joined by a NUL, as the Gateway builds them", async () => {
        const { a, b, close } = await two()
        const key = 'push-subscription\u0000A\u0000alice'
        expect(await a.allowRate(key, 2, 2, 60_000)).toBe(true)
        expect(await b.allowRate(key, 1, 2, 60_000)).toBe(false)
        await close()
      })

      it('forgets the events older than the window', async () => {
        const { a, b, close } = await two()
        expect(await a.allowRate('w', 2, 2, 200)).toBe(true)
        expect(await b.allowRate('w', 1, 2, 200)).toBe(false)
        await wait(400)
        expect(await b.allowRate('w', 2, 2, 200)).toBe(true)
        await close()
      })
    })
  })
