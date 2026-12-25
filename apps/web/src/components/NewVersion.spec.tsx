// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { requestVersionCheck } from '@linagora/twake-react-new-version'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n/useT.js'
import { NewVersion } from './NewVersion.js'

const { phone, stream } = vi.hoisted(() => ({ phone: { calls: [] as object[], placing: false, lastEnded: null as object | null }, stream: { opens: (): void => undefined } }))
vi.mock('../softphone.js', () => ({ usePhone: () => phone }))
const renewNow = async () => true
vi.mock('../auth/AuthProvider.js', () => ({ useAuth: () => ({ renewNow }) }))
const onConnected = (listener: () => void) => {
  stream.opens = listener
  return () => undefined
}
vi.mock('../gateway.js', () => ({ useGateway: () => ({ onConnected }) }))

describe('NewVersion', () => {
  let root: Root
  let host: HTMLDivElement
  const reload = vi.fn()
  const dialog = () => document.querySelector('[data-testid="new-version-dialog"]')
  const mount = () =>
    act(async () =>
      root.render(
        <TwakeMuiThemeProvider>
          <I18nProvider>
            <NewVersion running="old" reload={reload} />
          </I18nProvider>
        </TwakeMuiThemeProvider>
      )
    )
  const check = () => act(async () => requestVersionCheck())

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ build: 'new' })))
    phone.calls = []
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    localStorage.clear()
    vi.unstubAllGlobals()
  })

  it('offers a reload when a newer build is served', async () => {
    await mount()
    expect(dialog()).toBeNull()
    await check()
    expect(dialog()?.textContent).toContain('TwakePhone')
  })

  it('says nothing during a call, not even what it offered before', async () => {
    await mount()
    await check()
    phone.calls = [{ id: '1' }]
    await mount()
    await check()
    expect(dialog()).toBeNull()
    phone.calls = []
    await mount()
    await check()
    expect(dialog()).not.toBeNull()
  })

  describe('a page nobody looks at', () => {
    const page = document.createElement('div')
    const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
    const show = (hidden: boolean) => {
      vi.spyOn(document, 'hidden', 'get').mockReturnValue(hidden)
      document.dispatchEvent(new Event('visibilitychange'))
    }
    const start = async (vendor = 'Google Inc.') => {
      vi.spyOn(navigator, 'vendor', 'get').mockReturnValue(vendor)
      await mount()
      stream.opens()
    }

    beforeEach(() => {
      vi.useFakeTimers()
      vi.spyOn(Math, 'random').mockReturnValue(0)
      reload.mockReset()
      Object.assign(phone, { placing: false, lastEnded: null })
      document.body.append(page)
    })
    afterEach(() => {
      page.replaceChildren()
      page.remove()
      history.replaceState(null, '', '/')
      sessionStorage.clear()
      vi.restoreAllMocks()
      vi.useRealTimers()
    })

    it('reloads by itself once hidden for a minute, and never while shown', async () => {
      await start()
      await pass(30 * 60_000)
      expect(reload).not.toHaveBeenCalled()
      show(true)
      await pass(59_000)
      expect(reload).not.toHaveBeenCalled()
      await pass(61_000)
      expect(reload).toHaveBeenCalledTimes(1)
    })

    it('reloads by itself with the offer open, and after "Not now"', async () => {
      await start()
      await check()
      expect(dialog()).not.toBeNull()
      show(true)
      await pass(2 * 60_000)
      expect(reload).toHaveBeenCalledTimes(1)
      sessionStorage.clear()
      const notNow = [...document.querySelectorAll<HTMLButtonElement>('[data-testid="new-version-dialog"] button')].find(b => b.dataset.testid !== 'new-version-reload')!
      await act(async () => notNow.click())
      stream.opens()
      await pass(2 * 60_000)
      expect(reload).toHaveBeenCalledTimes(2)
    })

    const typed = (tag: 'input' | 'textarea') => () => {
      const field = document.createElement(tag)
      field.value = '201'
      page.append(field)
      return () => (field.value = '')
    }
    const opened = (html: string, focus = false) => () => {
      page.innerHTML = html
      if (focus) page.querySelector<HTMLElement>('iframe')!.focus()
      return () => page.replaceChildren()
    }
    it.each<[string, () => () => unknown]>([
      ['a number is typed', typed('input')],
      ['a text is typed', typed('textarea')],
      ['a dialog is open', opened('<div role="dialog"></div>')],
      ['a menu is open', opened('<ul role="menu"></ul>')],
      ['the person was last in the contacts', opened('<iframe tabindex="0"></iframe>', true)],
      [
        'the person was last in the feedback form',
        () => {
          const form = page.appendChild(document.createElement('div'))
          form.attachShadow({ mode: 'open' })
          form.tabIndex = 0
          form.focus()
          return () => form.remove()
        }
      ],
      [
        'a message plays',
        () => {
          const audio = page.appendChild(document.createElement('audio'))
          const paused = vi.spyOn(audio, 'paused', 'get').mockReturnValue(false)
          return () => paused.mockReturnValue(true)
        }
      ],
      [
        'the settings are on screen',
        () => {
          history.replaceState(null, '', '/settings')
          return () => history.replaceState(null, '', '/recents')
        }
      ],
      ['a call is being placed', () => ((phone.placing = true), () => (phone.placing = false))],
      ['a call goes on', () => ((phone.calls = [{ id: '1' }]), () => (phone.calls = []))]
    ])('waits while %s', async (_, begin) => {
      const end = begin()
      await start()
      show(true)
      await pass(30 * 60_000)
      expect(reload).not.toHaveBeenCalled()
      end()
      await mount()
      await pass(60_000)
      expect(reload).toHaveBeenCalledTimes(1)
    })

    it('reloads with a message listened to the end, its player still there', async () => {
      page.innerHTML = '<audio></audio><input type="range" value="0">'
      await start()
      show(true)
      await pass(2 * 60_000)
      expect(reload).toHaveBeenCalledTimes(1)
    })

    it.each(['', 'Apple Computer, Inc.'])('only offers in another browser (vendor "%s")', async vendor => {
      await start(vendor)
      show(true)
      await pass(30 * 60_000)
      expect(reload).not.toHaveBeenCalled()
    })
  })
})
