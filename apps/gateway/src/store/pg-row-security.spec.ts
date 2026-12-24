import '../../test/own-database.mjs'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { twoRoles } from '../../test/two-roles.js'
import { PgStore, TENANT_TABLES } from './pg.js'

const serverUrl = process.env.TEST_DATABASE_URL

describe.skipIf(!serverUrl)('row level security', () => {
  const roles = twoRoles(serverUrl)
  const server = new pg.Client({ connectionString: serverUrl })
  const owner = new pg.Client({ connectionString: roles.owner.url })
  const tenant = new pg.Client({ connectionString: roles.tenant.url })

  const as = async <T extends pg.QueryResultRow>(client: pg.Client, org: string | null, text: string, values: unknown[] = []) => {
    await client.query('BEGIN')
    try {
      if (org !== null) await client.query("SELECT set_config('app.org_id', $1, true)", [org])
      const result = await client.query<T>(text, values)
      await client.query('COMMIT')
      return result
    } catch (err) {
      await client.query('ROLLBACK')
      throw err
    }
  }
  const tenantsSeen = async (client: pg.Client, org: string | null, table: string) => (await as<{ id: string }>(client, org, `SELECT DISTINCT tenant_id AS id FROM ${table} ORDER BY 1`)).rows.map(r => r.id)

  beforeAll(async () => {
    await server.connect()
    await roles.create(server)
    const store = new PgStore(roles.tenant.url, undefined, roles.owner.url)
    await store.migrate()
    await store.close()
    await owner.connect()
    await tenant.connect()
    for (const org of ['acme', 'globex']) {
      await owner.query("INSERT INTO user_mappings (tenant_id, user_id, extension) VALUES ($1, 'alice', '100')", [org])
      await owner.query("INSERT INTO visios (old_room, meet_room, tenant_id, owner_user_id, slug) VALUES ($1, $1, $1, 'alice', $1)", [org])
      await owner.query("INSERT INTO visio_people (old_room, key, position, number, kind) VALUES ($1, 'k', 0, '100', 'extension')", [org])
    }
  })
  afterAll(async () => {
    await owner.end()
    await tenant.end()
    await roles.drop(server)
    await server.end()
  })

  const secured = async () => (await owner.query<{ name: string }>('SELECT c.relname AS name FROM pg_class c JOIN pg_policy p ON p.polrelid = c.oid WHERE c.relrowsecurity ORDER BY 1')).rows.map(r => r.name)
  const expected = [...TENANT_TABLES].sort()

  it('holds on every table with rows of a tenant', async () => {
    expect(await secured()).toEqual(expected)
  })

  it('shows a tenant its own rows only', async () => {
    expect(await tenantsSeen(tenant, 'acme', 'user_mappings')).toEqual(['acme'])
    expect(await tenantsSeen(tenant, 'globex', 'user_mappings')).toEqual(['globex'])
    expect((await as(tenant, 'acme', 'SELECT old_room FROM visio_people')).rows).toEqual([{ old_room: 'acme' }])
  })

  it('shows nothing without a tenant, before the first one of a connection and after it', async () => {
    const fresh = new pg.Client({ connectionString: roles.tenant.url })
    await fresh.connect()
    try {
      expect(await tenantsSeen(fresh, null, 'user_mappings')).toEqual([])
      expect(await tenantsSeen(fresh, 'acme', 'user_mappings')).toEqual(['acme'])
      expect(await tenantsSeen(fresh, null, 'user_mappings')).toEqual([])
      expect((await fresh.query('SELECT 1 FROM visio_people')).rowCount).toBe(0)
    } finally {
      await fresh.end()
    }
  })

  it('refuses a row written for another tenant, and changes none of its rows', async () => {
    const refused = /row-level security/
    await expect(as(tenant, 'acme', "INSERT INTO user_mappings (tenant_id, user_id, extension) VALUES ('globex', 'mallory', '666')")).rejects.toThrow(refused)
    await expect(as(tenant, 'acme', "UPDATE user_mappings SET tenant_id = 'globex', user_id = 'mallory', extension = '666'")).rejects.toThrow(refused)
    await expect(as(tenant, 'acme', "INSERT INTO visio_people (old_room, key, position, number, kind) VALUES ('globex', 'm', 1, '666', 'extension')")).rejects.toThrow(refused)
    await expect(as(tenant, null, "INSERT INTO user_mappings (tenant_id, user_id, extension) VALUES ('', 'mallory', '666')")).rejects.toThrow(refused)
    expect((await as(tenant, 'acme', "UPDATE user_mappings SET extension = '666' WHERE tenant_id = 'globex'")).rowCount).toBe(0)
    expect((await as(tenant, 'acme', "DELETE FROM user_mappings WHERE tenant_id = 'globex'")).rowCount).toBe(0)
    expect((await as(tenant, 'acme', "DELETE FROM visio_people WHERE old_room = 'globex'")).rowCount).toBe(0)
  })

  it('lets the owner of the tables read and write every row, as a later migration does', async () => {
    expect(await tenantsSeen(owner, null, 'user_mappings')).toEqual(['acme', 'globex'])
    expect((await owner.query("UPDATE user_mappings SET display_name = 'moved'")).rowCount).toBe(2)
    expect((await owner.query('SELECT 1 FROM visio_people')).rowCount).toBe(2)
  })

  it('lets the owner dump the tables, and refuses it to the role of the tenants rather than dump a part', async () => {
    // What pg_dump sets: a query a policy would cut then fails.
    const dump = async (client: pg.Client) => {
      await client.query('BEGIN')
      try {
        await client.query('SET LOCAL row_security = off')
        return (await client.query('SELECT 1 FROM user_mappings')).rowCount
      } finally {
        await client.query('ROLLBACK')
      }
    }
    expect(await dump(owner)).toBe(2)
    await expect(dump(tenant)).rejects.toThrow(/row-level security/)
  })

  it('stops the start when a table stays locked, with nothing of the migration applied, and is applied by the next start', async () => {
    for (const name of expected) await owner.query(`DROP POLICY tenant_rows ON ${name}; ALTER TABLE ${name} DISABLE ROW LEVEL SECURITY`)
    await owner.query("DELETE FROM schema_migrations WHERE name = '031_row_security.sql'")
    const store = new PgStore(roles.tenant.url, undefined, roles.owner.url)
    try {
      await server.query('BEGIN')
      // The last table of the migration: the others are done by then.
      await server.query('LOCK TABLE ws_tickets IN ACCESS SHARE MODE')
      await expect(store.migrate()).rejects.toMatchObject({ code: '55P03', migration: '031_row_security.sql' })
      expect(await secured()).toEqual([])
      await server.query('ROLLBACK')
      await store.migrate()
      expect(await secured()).toEqual(expected)
    } finally {
      await server.query('ROLLBACK')
      await store.close()
    }
  })
})
