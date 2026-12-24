import '../../test/own-database.mjs'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { watchTenants } from '../../test/tenant-watch.js'
import { storeContract } from './contract.js'
import { PgStore, TENANT_TABLES } from './pg.js'

const system = process.env.TEST_DATABASE_URL

describe.skipIf(!system)('a PgStore with a role for the tenants and one for the system', () => {
  const role = `tenant_${process.pid}`
  const owner = new pg.Client({ connectionString: system })
  const url = new URL(system ?? 'postgres://localhost')
  url.username = role
  url.password = 'tenant'
  const open = async () => {
    const store = new PgStore(url.toString(), undefined, system)
    await store.migrate()
    return store
  }
  const tenants = watchTenants(role)

  beforeAll(async () => {
    await owner.connect()
    await owner.query(`CREATE ROLE ${role} LOGIN PASSWORD 'tenant'`)
  })
  afterAll(async () => {
    tenants.stop()
    await owner.query(`DROP OWNED BY ${role}`)
    await owner.query(`DROP ROLE ${role}`)
    await owner.end()
  })

  storeContract('postgres, two roles', async () => {
    const store = await open()
    const { rows } = await owner.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'schema_migrations'")
    // Not TRUNCATE: it gives each table new files, thousands over the contract, which the next CREATE or DROP DATABASE of the server flushes to the disk.
    await owner.query(rows.map(r => `DELETE FROM ${r.name}`).join(';'))
    return tenants.watch(store)
  }, async () => tenants.watch(await open()))

  it('reaches the rows of a tenant with the role of the tenants in a transaction of that tenant only', () => {
    // The whole contract ran above, watched.
    expect([...tenants.outside]).toEqual([])
  })

  it('gives the role of the tenants the tables that hold rows of a tenant, and no other', async () => {
    const { rows } = await owner.query<{ name: string; given: string[] }>(
      `SELECT t.tablename AS name, array(SELECT p FROM unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) p WHERE has_table_privilege($1, t.tablename, p)) AS given
       FROM pg_tables t WHERE schemaname = 'public' ORDER BY 1`,
      [role]
    )
    const given = Object.fromEntries(rows.filter(r => r.given.length).map(r => [r.name, r.given]))
    expect(given).toEqual({ webhook_leases: ['SELECT'], ...Object.fromEntries(TENANT_TABLES.map(t => [t, ['SELECT', 'INSERT', 'UPDATE', 'DELETE']])) })
  })

  it('does not start when the role of the tenants cannot reach the tables', async () => {
    const store = new PgStore(url.toString(), undefined, system)
    await owner.query('REVOKE USAGE ON SCHEMA public FROM PUBLIC')
    try {
      await expect(store.migrate()).rejects.toThrow()
    } finally {
      await owner.query('GRANT USAGE ON SCHEMA public TO PUBLIC')
      await store.close()
    }
  })

  it('knows each table a migration gives a tenant', async () => {
    const { rows } = await owner.query<{ name: string }>("SELECT table_name AS name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'tenant_id'")
    // The tickets are found by their key alone; the people of a visio have the tenant of their visio.
    expect([...TENANT_TABLES, 'ws_tickets'].sort()).toEqual([...rows.map(r => r.name), 'visio_people'].sort())
  })
})
