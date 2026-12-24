import { describe, expect, it } from 'vitest'
import { isFramed } from './embedded.js'

describe('isFramed', () => {
  it('says whether the window is its own top, and framed when the top cannot be read', () => {
    const top = {} as Window
    expect(isFramed({ self: top, top } as unknown as Window)).toBe(false)
    expect(isFramed({ self: {}, top } as unknown as Window)).toBe(true)
    const guarded = Object.defineProperty({ self: {} }, 'top', { get: () => { throw new Error('cross-origin') } })
    expect(isFramed(guarded as unknown as Window)).toBe(true)
  })
})
