// @vitest-environment jsdom
import { AlertProvider, TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n/useT.js'
import { TopBar } from './TopBar.js'

const { auth, phone, feedback } = vi.hoisted(() => ({
  auth: { platform: null as object | null},
  phone: { state: 'registered', detail: null, soundBlocked: false, unblockAudio: vi.fn() },
  feedback: { open: null as (() => void) | null }
}))
vi.mock('../auth/AuthProvider.js', () => ({
  useAuth: () => ({ state: { status: 'signed-in', user: { sub: 'alice', name: 'Alice Martin', email: 'alice@example.org' }, ...auth } })
}))
vi.mock('../gateway.js', () => ({ useGateway: () => ({ me: { id: 'alice', displayName: 'alice', extension: '101' } }) }))
vi.mock('../feedback.js', () => ({ useFeedback: () => feedback.open }))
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
            <MemoryRouter>
              <AlertProvider>
                <TopBar onSignOut={onSignOut} />
              </AlertProvider>
            </MemoryRouter>
          </I18nProvider>
        </TwakeMuiThemeProvider>
      )
    )

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    localStorage.setItem('twakephone.lang', 'fr')
    phone.soundBlocked = false
    phone.state = 'registered'
    auth.platform = null
    feedback.open = null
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

  it('follows the platform of the person, and keeps the account menu when it refuses them', async () => {
    let tell = (_status: string) => {}
    const sdk = {
      platformURL: 'https://alice.example.org',
      status: 'waiting',
      onStatusChange: (listener: typeof tell) => {
        tell = status => {
          sdk.status = status
          listener(status)
        }
        return () => {}
      }
    }
    auth.platform = sdk
    await mount()
    expect(at('twake-bar')?.dataset.status).toBe('waiting')
    act(() => tell('public'))
    act(() => at('twake-bar-user-button')!.click())
    expect(at('twake-bar-user-menu')?.textContent).toContain('alice@example.org')
  })

  it('offers the feedback form when the deployment has one', async () => {
    await mount()
    expect(at('feedback')).toBeNull()
    feedback.open = vi.fn()
    await mount()
    act(() => at('feedback')!.click())
    expect(feedback.open).toHaveBeenCalledOnce()
  })

  it('says when the phone does not work', async () => {
    phone.state = 'failed'
    await mount()
    expect(at('phone-state')?.textContent).toBe('Téléphonie indisponible')
  })

  it('offers the click the browser wants before any sound', async () => {
    phone.soundBlocked = true
    await mount()
    act(() => [...host.querySelectorAll('button')].find(b => b.textContent === 'Activer le son')!.click())
    expect(phone.unblockAudio).toHaveBeenCalledOnce()
  })
})
