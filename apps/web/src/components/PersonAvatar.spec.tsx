// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PersonAvatar, type PersonAvatarProps } from './PersonAvatar.js'

const PICTURE = 'https://alice.workplace.test/public/avatar?fallback=404'

describe('PersonAvatar', () => {
  let root: Root
  let host: HTMLDivElement
  const show = (props: PersonAvatarProps) => {
    act(() =>
      root.render(
        <TwakeMuiThemeProvider>
          <PersonAvatar {...props} />
        </TwakeMuiThemeProvider>
      )
    )
    return host.querySelector<HTMLElement>('.MuiAvatar-root')!
  }
  const colour = (props: PersonAvatarProps) => getComputedStyle(show(props)).background

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  const alice = { name: 'Alice Martin', email: 'alice@acme.test', avatarUrl: PICTURE }
  const picture = () => host.querySelector('img')!
  const happens = (type: 'load' | 'error') => act(() => void picture().dispatchEvent(new Event(type)))
  /** What the person sees: the picture's address, or the initials. */
  const seen = () => [getComputedStyle(picture()).visibility === 'visible' ? picture().getAttribute('src') : null, host.textContent]

  it('shows the initials until the picture has loaded, then the picture in their place', () => {
    show(alice)
    expect(picture().getAttribute('src')).toBe(PICTURE)
    expect(seen()).toEqual([null, 'AM'])
    // Out of the flow: the initials do not move, and the avatar keeps its size.
    expect(getComputedStyle(picture()).position).toBe('absolute')
    const loading = picture()
    happens('load')
    expect(seen()).toEqual([PICTURE, ''])
    // The same element: the picture is asked for once.
    expect(picture()).toBe(loading)
  })

  it('keeps the initials when there is no picture at the address', () => {
    show(alice)
    happens('error')
    expect(seen()).toEqual([null, 'AM'])
  })

  it('shows a picture the browser already has without waiting for its load event', () => {
    vi.spyOn(HTMLImageElement.prototype, 'complete', 'get').mockReturnValue(true)
    const width = vi.spyOn(HTMLImageElement.prototype, 'naturalWidth', 'get').mockReturnValue(64)
    show(alice)
    expect(seen()).toEqual([PICTURE, ''])
    // Complete without a size: known not to load.
    width.mockReturnValue(0)
    show({ ...alice, avatarUrl: `${PICTURE}&v=2` })
    expect(seen()).toEqual([null, 'AM'])
  })

  it("never shows one person's picture for another", () => {
    const bob = { name: 'Bob Durand', email: 'bob@acme.test', avatarUrl: 'https://bob.workplace.test/public/avatar?fallback=404' }
    show(alice)
    const old = picture()
    happens('load')
    show(bob)
    expect(seen()).toEqual([null, 'BD'])
    // The picture of the person before, late: nothing changes.
    act(() => void old.dispatchEvent(new Event('load')))
    expect(seen()).toEqual([null, 'BD'])
    happens('load')
    expect(seen()).toEqual([bob.avatarUrl, ''])
    show({ name: 'Jean Petit' })
    expect(host.querySelector('img')).toBeNull()
    expect(host.textContent).toBe('JP')
    // Back to the first: their picture is waited for again.
    show(alice)
    expect(seen()).toEqual([null, 'AM'])
  })

  it('shows the initials of the name, else of the email, else a phone', () => {
    expect(show({ name: 'Alice Martin' }).textContent).toBe('AM')
    expect(show({ email: 'info@shop.test' }).textContent).toBe('IN')
    const unknown = show({})
    expect(unknown.textContent).toBe('')
    expect(unknown.querySelector('svg')).not.toBeNull()
  })

  it('takes its colour from the name, as the top bar does, else from the email', () => {
    const alice = colour({ name: 'Alice Martin' })
    expect(colour({ name: 'Alice Martin', email: 'alice@acme.test' })).toBe(alice)
    expect(colour({ name: 'Bob Durand', email: 'alice@acme.test' })).not.toBe(alice)
    expect(colour({ email: 'Bob@acme.test' })).toBe(colour({ email: 'bob@acme.test' }))
  })

  it('is read aloud only with a label', () => {
    expect(show({ name: 'Alice Martin' }).getAttribute('aria-hidden')).toBe('true')
    const labelled = show({ name: 'Alice Martin', label: 'Alice Martin' })
    expect(labelled.getAttribute('aria-hidden')).toBeNull()
    expect([labelled.getAttribute('role'), labelled.getAttribute('aria-label')]).toEqual(['img', 'Alice Martin'])
    show({ ...alice, label: 'Alice Martin' })
    expect(picture().getAttribute('alt')).toBe('')
  })
})
