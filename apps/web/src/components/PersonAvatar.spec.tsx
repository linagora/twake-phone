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
    vi.unstubAllGlobals()
  })

  it('shows the picture, and the initials when it does not load', () => {
    const images: { src?: string; onerror?: () => void }[] = []
    vi.stubGlobal('Image', function () {
      const image = {}
      images.push(image)
      return image
    })
    const avatar = show({ name: 'Alice Martin', email: 'alice@acme.test', avatarUrl: PICTURE })
    expect(avatar.querySelector('img')?.getAttribute('src')).toBe(PICTURE)
    act(() => images.at(-1)!.onerror!())
    expect(avatar.querySelector('img')).toBeNull()
    expect(avatar.textContent).toBe('AM')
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
  })
})
