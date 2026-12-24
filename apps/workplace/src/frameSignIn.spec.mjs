// @vitest-environment jsdom
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { act } from 'react-dom/test-utils'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { maySignIn, signInAddress, useFrameSignIn } from './frameSignIn.js'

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

describe('useFrameSignIn', () => {
  const asked = { type: 'twake-embed:login-required' }
  const phone = 'https://phone.example.org'
  let root

  const Shell = () => {
    useFrameSignIn({ enabled: true, url: `${phone}/embed` })
    return createElement('iframe', { id: 'embeddedApp' })
  }
  const send = (message = {}) =>
    window.dispatchEvent(new MessageEvent('message', { source: document.getElementById('embeddedApp').contentWindow, origin: phone, data: asked, ...message }))
  // jsdom goes nowhere: the time kept in the tab says that the page was about to leave.
  const left = () => window.sessionStorage.length > 0

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    window.sessionStorage.clear()
    root = createRoot(document.body.appendChild(document.createElement('div')))
    act(() => root.render(createElement(Shell)))
  })
  afterEach(() => act(() => root.unmount()))

  it('leaves when the frame of TwakePhone asks', () => {
    send()
    expect(left()).toBe(true)
  })

  it.each([
    ['another window', { source: window }],
    ['another origin', { origin: 'https://phone.example.com' }],
    ['another message', { data: { type: 'twake-embed:ready' } }],
    ['no message', { data: null }]
  ])('stays for %s', (_what, message) => {
    send(message)
    expect(left()).toBe(false)
  })
})
