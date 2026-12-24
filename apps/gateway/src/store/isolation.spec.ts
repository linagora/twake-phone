import '../../test/own-database.mjs'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { A, B, BY_KEY, FOR_ONE, KEY_TAKEN, type Key, rowsOf, seed } from '../../test/tenant-isolation.js'
import { PgStore } from './pg.js'

const url = process.env.TEST_DATABASE_URL

/** What differs between two runs of the same calls: the times of the run, and the ids PostgreSQL draws. */
const comparable = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value ?? null), (name, v: unknown) => {
    if (name === 'id' && /^(dlv_.*|\d+)$/.test(String(v))) return 'drawn'
    const time = typeof v === 'number' ? v : typeof v === 'string' && /^\d{4}-\d\d-\d\dT/.test(v) ? Date.parse(v) : NaN
    return Math.abs(time - Date.now()) < 3_600_000 ? 'now' : v
  })

// The calls of A give the same results and leave A the same rows whether B is there or not, and never change B's rows.
describe.skipIf(!url)('PgStore, one organisation beside another', () => {
  const db = new pg.Client({ connectionString: url })
  let store: PgStore
  let tables: string[]

  beforeAll(async () => {
    const fast = new URL(url!)
    fast.searchParams.set('options', '-c synchronous_commit=off')
    store = new PgStore(fast.toString())
    await store.migrate()
    await db.connect()
    const { rows } = await db.query<{ name: string }>("SELECT table_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'tenant_id' ORDER BY 1")
    tables = rows.map(r => r.name)
  })
  afterAll(async () => {
    await Promise.all([store.close(),db.end()])
  })

  const start = async (...tenants: string[]) => {
    await db.query([...tables, 'webhook_leases'].map(t => `DELETE FROM ${t}`).join(';'))
    for (const t of tenants) await seed(store, t)
  }
  const rowsIn = async (tenantId: string) => {
    const kept: Record<string, unknown[]> = {}
    for (const t of tables) kept[t] = (await db.query<{ row: unknown }>(`SELECT to_jsonb(t) AS row FROM ${t} t WHERE tenant_id = $1 ORDER BY t::text`, [tenantId])).rows.map(r => r.row)
    kept.visio_people = (await db.query<{ row: unknown }>('SELECT to_jsonb(p) AS row FROM visio_people p JOIN visios v USING (old_room) WHERE v.tenant_id = $1 ORDER BY p::text', [tenantId])).rows.map(r => r.row)
    return kept
  }
  const sorted = (kept: Record<string, unknown[]>) => Object.fromEntries(Object.entries(kept).map(([t, rows]) => [t, rows.map(r => JSON.stringify(comparable(r))).sort()]))
  const make = (calls: typeof FOR_ONE, name: string, key: Key, of: string) =>
    calls[name]!({ s: store, r: rowsOf(A, 'shared'), of: rowsOf(of, key), sql: (text, values) => db.query(text, values) })

  it('starts from rows of both organisations in every table that holds some', async () => {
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
