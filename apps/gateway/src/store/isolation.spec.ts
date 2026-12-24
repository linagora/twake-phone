import '../../test/own-database.mjs'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { A, B, BY_KEY, type Calls, FOR_ONE, KEY_TAKEN, type Key, rowsOf, seed } from '../../test/tenant-isolation.js'
import type { SharedStore } from './contract.js'
import { MemoryStore } from './memory.js'
import { PgStore } from './pg.js'

const url = process.env.TEST_DATABASE_URL

type Kept = Record<string, unknown[]>
interface Backend {
  open?: () => Promise<void>
  close?: () => Promise<void>
  /** A store without rows. */
  empty: () => Promise<SharedStore>
  /** The rows of an organisation, by table or by field. */
  rowsIn: (tenantId: string) => Promise<Kept>
  take: (deliveryId: string, claim: string) => Promise<unknown>
}

const postgres = (): Backend => {
  const db = new pg.Client({ connectionString: url })
  let store: PgStore
  let tables: string[]
  return {
    async open() {
      const fast = new URL(url!)
      fast.searchParams.set('options', '-c synchronous_commit=off')
      store = new PgStore(fast.toString())
      await store.migrate()
      await db.connect()
      const { rows } = await db.query<{ name: string }>("SELECT table_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'tenant_id' ORDER BY 1")
      tables = rows.map(r => r.name)
    },
    async close() {
      await Promise.all([store.close(), db.end()])
    },
    async empty() {
      await db.query([...tables, 'webhook_leases'].map(t => `DELETE FROM ${t}`).join(';'))
      return store
    },
    async rowsIn(tenantId) {
      const kept: Kept = {}
      for (const t of tables) kept[t] = (await db.query<{ row: unknown }>(`SELECT to_jsonb(t) AS row FROM ${t} t WHERE tenant_id = $1 ORDER BY t::text`, [tenantId])).rows.map(r => r.row)
      kept.visio_people = (await db.query<{ row: unknown }>('SELECT to_jsonb(p) AS row FROM visio_people p JOIN visios v USING (old_room) WHERE v.tenant_id = $1 ORDER BY p::text', [tenantId])).rows.map(r => r.row)
      return kept
    },
    take: (id, claim) => db.query('UPDATE webhook_deliveries SET claim = $2 WHERE id = $1', [id, claim])
  }
}

/** The fields of MemoryStore that hold rows of no organisation. Any other one is read as rows of organisations. */
const NOT_ROWS = ['now', 'vapid', 'numbersInUseConfirmed', 'alertId', 'transcriptChanged', 'transcriptSeq', 'leases', 'claimedAt', 'outboundTurns', 'jobs', 'rates', 'revokedSessions']

const memory = (): Backend => {
  let store: MemoryStore
  /** By the organisation the row names, else by the one its key starts with. */
  const isOf = (tenantId: string, key: unknown, row: unknown) => {
    const { tenantId: named, identity } = row as { tenantId?: string; identity?: { tenantId: string } }
    return (named ?? identity?.tenantId ?? String(key).split('\u0000')[0]) === tenantId
  }
  return {
    empty: async () => (store = new MemoryStore()),
    async rowsIn(tenantId) {
      const fields = Object.entries(store).filter(([name]) => !NOT_ROWS.includes(name)) as [string, Map<string, unknown> | unknown[]][]
      return Object.fromEntries(fields.map(([name, rows]) => [name, structuredClone([...rows.entries()].filter(([key, row]) => isOf(tenantId, key, row)).map(([key, row]) => (Array.isArray(rows) ? row : [key, row])))]))
    },
    async take(id, claim) {
      const { deliveries } = store as unknown as { deliveries: { id: string; claim?: string }[] }
      deliveries.find(d => d.id === id)!.claim = claim
    }
  }
}

/** What differs between two runs of the same calls: the times of the run, and the ids and ranks the store draws. */
const comparable = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value ?? null), (name, v: unknown) => {
    if ((name === 'id' && /^(dlv_.*|\d+)$/.test(String(v))) || (name === 'created' && typeof v === 'number')) return 'drawn'
    const time = typeof v === 'number' ? v : typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? Date.parse(v) : NaN
    return Math.abs(time - Date.now()) < 7_200_000 ? 'now' : v
  })

// The calls of A give the same results and leave A the same rows whether B is there or not, and never change B's rows.
describe.each([
  { name: 'PgStore', backend: postgres, skip: !url },
  { name: 'MemoryStore', backend: memory, skip: false }
])('$name, one organisation beside another', ({ backend, skip }) => {
  describe.skipIf(skip)('each method', () => {
    const { open, close, empty, rowsIn, take } = backend()
    let store: SharedStore

    beforeAll(async () => open?.())
    afterAll(async () => close?.())

    const start = async (...tenants: string[]) => {
      store = await empty()
      for (const t of tenants) await seed(store, t)
    }
    const sorted = (kept: Kept) => Object.fromEntries(Object.entries(kept).map(([t, rows]) => [t, rows.map(r => JSON.stringify(comparable(r))).sort()]))
    const make = (calls: Calls, name: string, key: Key, of: string) => calls[name]!({ s: store, r: rowsOf(A, 'shared'), of: rowsOf(of, key), take })

    it('starts from rows of both organisations wherever the store keeps some', async () => {
      await start(B, A)
      for (const tenantId of [A, B]) expect(Object.entries(await rowsIn(tenantId)).filter(([, rows]) => !rows.length)).toEqual([])
    })

    it.each(Object.keys(FOR_ONE))('%s', async name => {
      const run = async () => {
        const before = sorted(await rowsIn(A))
        const result = comparable(await make(FOR_ONE, name, 'shared', A))
        const after = sorted(await rowsIn(A))
        // A key B alone has is, for A, a key nobody has.
        const other = comparable(await make(FOR_ONE, name, B, B).catch((err: Error) => ({ refused: err.message })))
        return { before, result, after, other, end: sorted(await rowsIn(A)) }
      }
      await start(B, A)
      const kept = await rowsIn(B)
      const beside = await run()
      expect(await rowsIn(B)).toEqual(kept)
      await start(A)
      const alone = await run()
      expect(beside).toEqual(alone)
      // The call did something, or none of this says anything.
      const nothing = ['null', 'false', '0', '[]', '{"items":[]}'].includes(JSON.stringify(alone.result))
      expect(nothing && JSON.stringify(alone.before) === JSON.stringify(alone.after)).toBe(false)
    })

    it.each(Object.keys(BY_KEY))('%s, by a key of A', async name => {
      await start(B, A)
      const [kept, before] = [await rowsIn(B), await rowsIn(A)]
      const result = await make(BY_KEY, name, 'shared', A)
      expect(await rowsIn(B)).toEqual(kept)
      expect(result ?? (JSON.stringify(await rowsIn(A)) !== JSON.stringify(before))).toBeTruthy()
    })

    it.each(Object.keys(KEY_TAKEN))('%s, with a key B has', async name => {
      await start(B, A)
      const kept = await rowsIn(B)
      await make(KEY_TAKEN, name, B, B)
      expect(await rowsIn(B)).toEqual(kept)
    })
  })
})
