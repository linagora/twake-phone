import { MEMBER, type MemberRecord } from './member-events.js'
import { ORGANISATION } from './organisation-phones.js'
import type { Store } from './store/types.js'

/** When the first round of a tenant ran: no count starts before it, so that an upgrade erases nothing by itself. */
export const ERASURE_START = 'member-erasure'
const DAY_MS = 86_400_000

/** MEMBER_ERASURE_DAYS: 30 without it, 0 for the next round. Anything but a whole number is refused, never read as 0. */
export const memberErasureDaysOf = (env: Record<string, string | undefined>) => {
  const given = env.MEMBER_ERASURE_DAYS
  if (given === undefined || given === '') return 30
  if (!/^\d{1,5}$/.test(given)) throw new Error('MEMBER_ERASURE_DAYS must be a whole number of days (0: erased at the next round)')
  return Number(given)
}

export interface MemberErasureOptions {
  store: Store
  days: number
  /** The members a round erases at most, every tenant together. */
  batch?: number
  now?: () => number
  /** Which of these rooms of a tenant are under way: they are kept for a later round. */
  openRooms?: (tenantId: string, rooms: string[]) => Promise<Set<string>>
  /** What this process keeps of the person in memory goes too. */
  onErased?: (tenantId: string, userId: string) => void
  log?: { info(o: object, m: string): void; error(o: object, m: string): void }
}

/**
 * Erases what a member the platform deleted left (their history, status, rooms, site, SIP secret), `days` after their
 * deletion, or after the deletion of their organisation. A disabled member keeps everything, and so does one who came
 * back. The messages of their mailbox and the recordings of their calls follow their own settings.
 */
export class MemberErasure {
  constructor(private readonly opts: MemberErasureOptions) {}

  /** One round, to run on one Gateway at a time. Returns how many members it erased. */
  async round(): Promise<number> {
    const { store, log } = this.opts
    const now = (this.opts.now ?? Date.now)()
    let left = this.opts.batch ?? 20
    let erased = 0
    for (const tenantId of await store.tenantsWithState(MEMBER)) {
      if (left <= 0) break
      let start = ((await store.getOperatorState(tenantId, ERASURE_START)) as { at?: number } | undefined)?.at
      if (typeof start !== 'number') {
        start = now
        await store.putOperatorState(tenantId, ERASURE_START, { at: start })
      }
      const organisation = (await store.getOperatorState(tenantId, ORGANISATION)) as { at?: number; deleted?: boolean } | undefined
      const due: { key: string; record: MemberRecord; since: number; unchanged: { key: string; value: unknown }[] }[] = []
      for (const { key, value } of await store.listOperatorState(tenantId, MEMBER)) {
        const record = value as MemberRecord
        if (!record.deleted && !organisation?.deleted) continue
        const since = (record.deleted ? record.at?.account : organisation?.at) ?? 0
        if (record.erased === since || Math.max(since, start) + this.opts.days * DAY_MS > now) continue
        due.push({ key, record, since, unchanged: [{ key, value }, ...(record.deleted ? [] : [{ key: ORGANISATION, value: organisation }])] })
      }
      for (const { key, record, since, unchanged } of due.sort((a, b) => a.since - b.since).slice(0, left)) {
        left--
        const userId = key.slice(MEMBER.length)
        try {
          const rooms = [...(await store.listConferences(tenantId, userId)).map(c => c.meetingId), ...(await store.listVisios(tenantId, userId)).map(v => v.meetRoom)]
          const keep = rooms.length && this.opts.openRooms ? [...(await this.opts.openRooms(tenantId, rooms))] : []
          const done = await store.eraseLeft(tenantId, userId, { while: unchanged, keep, mark: { key, value: { ...record, erased: since } } })
          // They came back, or were told of again, meanwhile: nothing was erased.
          if (!done) continue
          this.opts.onErased?.(tenantId, userId)
          log?.info({ tenantId, ...done }, done.roomsKept ? 'member erasure: erased but the rooms under way, which wait for a later round' : 'member erasure: what a deleted member left is erased')
          erased++
        } catch (err) {
          log?.error({ err, tenantId }, 'member erasure: not erased, tried again at the next round')
        }
      }
    }
    return erased
  }
}
