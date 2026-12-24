import '../../test/own-database.mjs'
import pg from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { PgStore } from './pg.js'

const url = process.env.TEST_DATABASE_URL

/** Errors that reach the process while `run` goes: vitest's own handlers are set aside so a leak is an assertion, not a crash. */
async function uncaughtDuring(run: () => Promise<void>) {
  const caught: unknown[] = []
  const saved = { uncaughtException: process.listeners('uncaughtException'), unhandledRejection: process.listeners('unhandledRejection') }
  for (const [event, listeners] of Object.entries(saved)) for (const l of listeners) process.off(event, l)
  const record = (err: unknown) => void caught.push(err)
  process.on('uncaughtException', record)
  process.on('unhandledRejection', record)
  try {
    await run()
    await new Promise(resolve => setTimeout(resolve, 300))
  } finally {
    process.off('uncaughtException', record)
    process.off('unhandledRejection', record)
    for (const [event, listeners] of Object.entries(saved)) for (const l of listeners) process.on(event as 'uncaughtException', l as () => void)
  }
  return caught
}

/** Postgres closes every other session of the database (a restart, a failover, an idle-connection kill). */
async function terminateOtherSessions() {
  const admin = new pg.Client({ connectionString: url })
  await admin.connect()
  try {
    await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()')
  } finally {
    await admin.end()
  }
}

describe.skipIf(!url)('a PgStore whose idle connections Postgres closes', () => {
  let store: PgStore | undefined
  afterEach(async () => {
    await store?.close()
    store = undefined
  })

  it('does not crash the process when the idle connection of its main pool is terminated, and serves the next call', async () => {
    store = new PgStore(url!)
    await store.migrate()
    await store.getMappingByUser('acme', 'alice')
    const caught = await uncaughtDuring(terminateOtherSessions)
    expect(caught.map(e => (e as Error).message)).toEqual([])
    await expect(store.getMappingByUser('acme', 'alice')).resolves.toBeNull()
  })

  it('does not crash the process when the connection of a transaction under way is terminated: the call fails, the next one is served', async () => {
    store = new PgStore(url!)
    await store.migrate()
    const internals = store as unknown as { inTransaction: <T>(tenantId: string | null, run: (client: pg.PoolClient) => Promise<T>) => Promise<T> }
    const caught = await uncaughtDuring(async () => {
      await expect(internals.inTransaction('acme', async client => {
        await terminateOtherSessions()
        await new Promise(resolve => setTimeout(resolve, 100))
        return client.query('SELECT 1')
      })).rejects.toThrow()
    })
    expect(caught.map(e => (e as Error).message)).toEqual([])
    await expect(store.getMappingByUser('acme', 'alice')).resolves.toBeNull()
  })

  it('does not crash the process when the idle connection of its lease pool is terminated, and still serves the clock and the lease', async () => {
    store = new PgStore(url!)
    await store.migrate()
    await store.takeWebhookLease('webhooks', 'gw-1', 10_000)
    await store.takeWebhookLease('webhooks', 'gw-1', 0)
    await store.clock()
    const caught = await uncaughtDuring(terminateOtherSessions)
    expect(caught.map(e => (e as Error).message)).toEqual([])
    await expect(store.clock()).resolves.toEqual(expect.any(String))
    await expect(store.takeWebhookLease('webhooks', 'gw-1', 10_000)).resolves.not.toBeNull()
  })
})
