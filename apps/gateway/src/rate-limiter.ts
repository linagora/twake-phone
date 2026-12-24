import { MemoryStore } from './store/memory.js'
import type { ReplicaStore } from './store/types.js'

/**
 * A sliding window per key: `limit` events per `windowMs`. Counted in `store`, so that every Gateway of the deployment
 * counts the same events (a store of its own by default); `scope` keeps apart the limiters that share a store and count
 * by the same keys (a person).
 */
export class RateLimiter {
  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    now: () => number = Date.now,
    private readonly store: Pick<ReplicaStore, 'allowRate'> = new MemoryStore(now),
    private readonly scope = ''
  ) {}

  /** True when these `count` events (one by default) are allowed; then all of them count, otherwise none. */
  allow(key: string, count = 1): Promise<boolean> {
    return this.store.allowRate(this.scope ? `${this.scope}|${key}` : key, count, this.limit, this.windowMs)
  }
}
