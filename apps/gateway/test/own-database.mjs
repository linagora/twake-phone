// Imported first by every spec that uses TEST_DATABASE_URL: the file gets a database of its own, so the store contract
// (which empties its tables between tests) and the other files run side by side on one server without touching each other.
// The variable is rewritten for the file, and the database dropped once its tests are over.
import { createHash } from 'node:crypto'
import pg from 'pg'
import { afterAll, expect } from 'vitest'

const base = process.env.TEST_DATABASE_URL
if (base) {
  const url = new URL(base)
  const file = expect.getState().testPath ?? `${process.pid}`
  const name = `${decodeURIComponent(url.pathname.slice(1)) || 'postgres'}_f${createHash('sha1').update(file).digest('hex').slice(0, 12)}`
  const server = new pg.Client({ connectionString: base })
  await server.connect()
  await server.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`)
  await server.query(`CREATE DATABASE "${name}"`)
  const own = new URL(base)
  own.pathname = `/${name}`
  process.env.TEST_DATABASE_URL = own.toString()
  afterAll(async () => {
    process.env.TEST_DATABASE_URL = base
    await server.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => undefined)
    await server.end()
  })
}
