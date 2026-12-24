import { randomBytes } from 'node:crypto'
import type pg from 'pg'

/** An owner of the tables and a role of the tenants. Neither is a superuser, whom the policies do not hold. */
export const twoRoles = (serverUrl = 'postgres://localhost') => {
  const id = randomBytes(4).toString('hex')
  const role = (name: string) => {
    const url = new URL(serverUrl)
    url.username = `${name}_${id}`
    url.password = 'test'
    return { name: url.username, url: url.toString() }
  }
  const owner = role('owner')
  const tenant = role('tenant')
  return {
    owner,
    tenant,
    async create(server: pg.Client) {
      for (const { name } of [owner, tenant]) await server.query(`CREATE ROLE ${name} LOGIN PASSWORD 'test'`)
      await server.query(`ALTER SCHEMA public OWNER TO ${owner.name}`)
    },
    async drop(server: pg.Client) {
      for (const { name } of [tenant, owner]) {
        await server.query(`DROP OWNED BY ${name} CASCADE`)
        await server.query(`DROP ROLE ${name}`)
      }
    }
  }
}
