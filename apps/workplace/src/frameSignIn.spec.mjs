import { describe, expect, it } from 'vitest'

import { maySignIn, signInAddress } from './frameSignIn.js'

const storage = () => {
  const items = new Map()
  return { getItem: key => items.get(key) ?? null, setItem: (key, value) => items.set(key, value) }
}

describe('signInAddress', () => {
  it('opens TwakePhone with the page to come back to, route included', () => {
    const back = 'https://alice-phone.example.org/#/bridge/?dial=101'
    const url = new URL(signInAddress('https://phone.example.org/embed?x=1', back))
    expect(url.origin + url.pathname).toBe('https://phone.example.org/')
    expect(url.searchParams.get('workplace')).toBe(back)
  })
})

describe('maySignIn', () => {
  it('leaves once, then not before five minutes', () => {
    const tab = storage()
    const start = Date.now()
    expect(maySignIn(tab, start)).toBe(true)
    expect(maySignIn(tab, start + 60_000)).toBe(false)
    expect(maySignIn(tab, start + 5 * 60_000)).toBe(true)
  })

  it('stays when the browser refuses its storage', () => {
    const refused = () => {
      throw new Error('SecurityError')
    }
    expect(maySignIn({ getItem: refused, setItem: refused })).toBe(false)
  })
})
