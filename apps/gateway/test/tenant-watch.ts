import { AsyncLocalStorage } from 'node:async_hooks'
import pg from 'pg'

type Query = (this: pg.Client, ...args: unknown[]) => unknown

/**
 * Names the methods of a store that reach a table holding `tenant_id` outside a transaction whose `app.org_id` is a
 * tenant they were given. The tables are read from the database: one added by a migration is watched too. With `role`,
 * the queries of that role only. `reached` names all the methods that reach such a table.
 */
export const watchTenants = (role?: string) => {
  const running = new AsyncLocalStorage<{ name: string; args: string }>()
  const tenantOf = new WeakMap<pg.Client, string>()
  const outside = new Set<string>()
  const reached = new Set<string>()
  let tables: RegExp | undefined
  const prototype = pg.Client.prototype as unknown as { query: Query }
  const query = prototype.query
  prototype.query = function (...args) {
    const text = args[0] as string
    const set = /set_config\('app\.org_id', '([^']*)', true\)/.exec(text)
    if (set) tenantOf.set(this, set[1]!)
    else if (/^(COMMIT|ROLLBACK)$/.test(text)) tenantOf.delete(this)
    const method = running.getStore()
    if (method && (role === undefined || this.user === role) && tables?.test(text)) {
      reached.add(method.name)
      const tenant = tenantOf.get(this)
      if (tenant === undefined || !method.args.includes(JSON.stringify(tenant))) outside.add(method.name)
    }
    return query.apply(this, args)
  }
  return {
    outside,
    reached,
    stop: () => void (prototype.query = query),
    async watch<S extends object>(store: S): Promise<S> {
      const { rows } = await (store as unknown as { systemPool: pg.Pool }).systemPool.query<{ table_name: string }>("SELECT table_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name = 'tenant_id'")
      tables = new RegExp(`\\b(${[...rows.map(r => r.table_name), 'visio_people'].join('|')})\\b`)
      return new Proxy(store, {
        get(target, name) {
          const value: unknown = Reflect.get(target, name, target)
          if (typeof value !== 'function') return value
          return (...args: unknown[]): unknown => running.run({ name: String(name), args: JSON.stringify(args) }, () => (value as (...a: unknown[]) => unknown).apply(target, args))
        }
      })
    }
  }
}
