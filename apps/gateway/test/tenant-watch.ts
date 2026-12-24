import { AsyncLocalStorage } from 'node:async_hooks'
import pg from 'pg'

type Query = (this: pg.Client, ...args: unknown[]) => unknown

/**
 * Names the methods of a store that reach a table holding `tenant_id` (`reached`), and those that do with another role
 * than `role`, the one of the tenants (`outside`). The tables are read from the database: one added by a migration is
 * watched too.
 */
export const watchTenants = (role: string) => {
  const running = new AsyncLocalStorage<string>()
  const outside = new Set<string>()
  const reached = new Set<string>()
  let tables: RegExp | undefined
  const prototype = pg.Client.prototype as unknown as { query: Query }
  const query = prototype.query
  prototype.query = function (...args) {
    const method = running.getStore()
    if (method && tables?.test(args[0] as string)) {
      reached.add(method)
      if (this.user !== role) outside.add(method)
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
          return (...args: unknown[]): unknown => running.run(String(name), () => (value as (...a: unknown[]) => unknown).apply(target, args))
        }
      })
    }
  }
}
