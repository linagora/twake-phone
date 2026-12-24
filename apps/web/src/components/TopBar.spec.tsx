// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n/useT.js'
import { TopBar } from './TopBar.js'

const { framed, phone } = vi.hoisted(() => ({
  framed: vi.fn(() => false),
  phone: { state: 'registered', detail: null, soundBlocked: false, unblockAudio: vi.fn() }
}))
vi.mock('../auth/AuthProvider.js', () => ({
  useAuth: () => ({ state: { status: 'signed-in', user: { sub: 'alice', name: 'Alice Martin', email: 'alice@example.org' } } })
}))
vi.mock('../embedded.js', () => ({ isFramed: framed }))
vi.mock('../gateway.js', () => ({ useGateway: () => ({ me: { id: 'alice', displayName: 'alice', extension: '101' } }) }))
vi.mock('../softphone.js', () => ({ usePhone: () => phone }))

describe('TopBar', () => {
  let root: Root
  let host: HTMLDivElement
  const onSignOut = vi.fn()
  const at = (testId: string) => document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
  const mount = () =>
    act(async () =>
      root.render(
        <TwakeMuiThemeProvider>
          <I18nProvider>
            <TopBar onSignOut={onSignOut} />
          </I18nProvider>
        </TwakeMuiThemeProvider>
      )
    )

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    localStorage.setItem('twakephone.lang', 'fr')
    framed.mockReturnValue(false)
    phone.soundBlocked = false
    onSignOut.mockClear()
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    localStorage.clear()
    vi.unstubAllGlobals()
  })

  it('is the bar of the Twake apps, with the extension and the state of the phone', async () => {
    await mount()
    expect(at('twake-bar')?.querySelector('img[alt="TwakePhone"]')).not.toBeNull()
    expect(at('who')?.textContent).toBe('Alice Martin · Poste 101')
    expect(at('phone-state')?.textContent).toBe('En ligne')
  })

  it('signs out from the account menu, which says who is signed in', async () => {
    await mount()
    act(() => at('twake-bar-user-button')!.click())
    expect(at('twake-bar-user-menu')?.textContent).toContain('Alice Martin')
    expect(at('twake-bar-user-menu')?.textContent).toContain('alice@example.org')
    act(() => at('twake-bar-logout')!.click())
    expect(onSignOut).toHaveBeenCalledOnce()
  })

  it('leaves the bar to the page that frames the app, and keeps the state of the phone and the sign-out', async () => {
    framed.mockReturnValue(true)
    await mount()
    expect(at('twake-bar')).toBeNull()
    expect(at('who')?.textContent).toBe('Alice Martin · Poste 101')
    expect(at('phone-state')?.textContent).toBe('En ligne')
    act(() => host.querySelector<HTMLElement>('[aria-label="Se déconnecter"]')!.click())
    expect(onSignOut).toHaveBeenCalledOnce()
  })

  it('offers the click the browser wants before any sound', async () => {
    phone.soundBlocked = true
    await mount()
    act(() => [...host.querySelectorAll('button')].find(b => b.textContent === 'Activer le son')!.click())
    expect(phone.unblockAudio).toHaveBeenCalledOnce()
  })
})
