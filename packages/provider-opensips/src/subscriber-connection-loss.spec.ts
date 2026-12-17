import { randomUUID } from 'node:crypto'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { SubscriberProvisioner } from './subscriber.js'

const base = process.env.TEST_DATABASE_URL

describe.skipIf(!base)('a SubscriberProvisioner whose idle connections Postgres closes', () => {
  const name = `subscriber_loss_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  let admin: pg.Client
  let url: string

  beforeAll(async () => {
    admin = new pg.Client({ connectionString: base })
    await admin.connect()
    await admin.query(`CREATE DATABASE "${name}"`)
    const own = new URL(base!)
    own.pathname = `/${name}`
    url = own.toString()
  })
  afterAll(async () => {
    await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined)
    await admin.end()
  })

  it('does not crash the process, and serves the next call', async () => {
    const provisioner = new SubscriberProvisioner({ databaseUrl: url, realm: 'sip.example.test' })
    const caught: unknown[] = []
    const saved = { uncaughtException: process.listeners('uncaughtException'), unhandledRejection: process.listeners('unhandledRejection') }
    const record = (err: unknown) => void caught.push(err)
    try {
      await provisioner.ensureSchema()
      for (const [event, listeners] of Object.entries(saved)) for (const l of listeners) process.off(event as 'uncaughtException', l as () => void)
      process.on('uncaughtException', record)
      process.on('unhandledRejection', record)
      const killer = new pg.Client({ connectionString: url })
      await killer.connect()
      await killer.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()')
      await killer.end()
      await new Promise(resolve => setTimeout(resolve, 300))
    } finally {
      process.off('uncaughtException', record)
      process.off('unhandledRejection', record)
      for (const [event, listeners] of Object.entries(saved)) for (const l of listeners) process.on(event as 'uncaughtException', l as () => void)
    }
    try {
      expect(caught.map(e => (e as Error).message)).toEqual([])
      await expect(provisioner.setSipSecret('101', 'secret')).resolves.not.toThrow()
    } finally {
      await provisioner.close()
    }
  })
})
