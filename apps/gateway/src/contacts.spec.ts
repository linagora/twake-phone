import { describe, expect, it } from 'vitest'
import { RateLimiter } from './contacts.js'
import { MemoryStore } from './store/memory.js'

describe('RateLimiter shared by Gateway replicas through the Store', () => {
  // Two Gateways of one deployment: two limiters, one store.
  const replicas = () => {
    const store = new MemoryStore()
    const make = () => new RateLimiter(3, 60_000, Date.now, store)
    return { a: make(), b: make() }
  }

  it('refuses the call after the limit, counting the calls of both replicas', async () => {
    const { a, b } = replicas()
    expect(await a.allow('dial:A:alice')).toBe(true)
    expect(await b.allow('dial:A:alice')).toBe(true)
    expect(await a.allow('dial:A:alice')).toBe(true)
    expect(await b.allow('dial:A:alice')).toBe(false)
    expect(await a.allow('dial:A:alice')).toBe(false)
  })

  it('counts a person apart from another', async () => {
    const { a, b } = replicas()
    for (let i = 0; i < 3; i++) await a.allow('dial:A:alice')
    expect(await b.allow('dial:A:alice')).toBe(false)
    expect(await b.allow('dial:A:bob')).toBe(true)
  })

  it('counts a batch whole or not at all', async () => {
    const { a, b } = replicas()
    expect(await a.allow('k', 2)).toBe(true)
    expect(await b.allow('k', 2)).toBe(false)
    expect(await b.allow('k', 1)).toBe(true)
  })

  it('lets exactly the limit through when both replicas are asked at once', async () => {
    const { a, b } = replicas()
    const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).allow('k')))
    expect(answers.filter(Boolean)).toHaveLength(3)
  })
})
