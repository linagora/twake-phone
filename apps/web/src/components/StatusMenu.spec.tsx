// @vitest-environment jsdom
import { AlertProvider, TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n/useT.js'
import { PresenceSettings } from '../pages/CallRulesSettings.js'
import { PresenceProvider } from '../presence.js'
import { StatusMenu } from './StatusMenu.js'

const { gateway, phone, listeners } = vi.hoisted(() => {
  const listeners = new Set<(event: unknown) => void>()
  return {
    listeners,
    phone: { state: 'registered', detail: null as string | null },
    gateway: {
      client: { getPresence: vi.fn(), setPresence: vi.fn() },
      me: { id: 'alice', displayName: 'Alice Martin', extension: '101' },
      onEvent: (listener: (event: unknown) => void) => (listeners.add(listener), () => void listeners.delete(listener)),
      onConnected: (listener: () => void) => (listener(), () => {})
    }
  }
})
vi.mock('../gateway.js', () => ({ useGateway: () => gateway }))
vi.mock('../i18n/index.js', async original => (await import('../i18n/plainSpaces.fixture.js')).plainSpaces(original))
vi.mock('../softphone.js', () => ({ usePhone: () => phone }))

const NOW = new Date(2026, 11, 24, 15, 0)
const free = { status: 'available', source: 'registration', since: NOW.toISOString() }
const dnd = (until?: string, message?: string) => ({ ...free, status: 'dnd', choice: { status: 'dnd', since: NOW.toISOString(), ...(until ? { until } : {}), ...(message ? { message } : {}) } })

describe('the status menu', () => {
  let root: Root
  let host: HTMLDivElement
  const state = () => document.querySelector('[data-testid="phone-state"]')
  const items = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')]
  const open = () => act(async () => state()!.querySelector<HTMLElement>('button')!.click())
  const pick = async (text: string) => {
    await open()
    await act(async () => items().find(i => i.textContent === text)!.click())
  }
  const mount = () =>
    act(async () =>
      root.render(
        <TwakeMuiThemeProvider>
          <I18nProvider>
            <MemoryRouter>
              <AlertProvider>
                <PresenceProvider>
                  <StatusMenu />
                  <PresenceSettings />
                </PresenceProvider>
              </AlertProvider>
            </MemoryRouter>
          </I18nProvider>
        </TwakeMuiThemeProvider>
      )
    )

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    localStorage.setItem('twakephone.lang', 'fr')
    phone.state = 'registered'
    listeners.clear()
    gateway.client.getPresence.mockReset().mockResolvedValue(free)
    gateway.client.setPresence.mockReset().mockImplementation(async (status: string, o: { until?: string; message?: string }) => (status === 'dnd' ? dnd(o.until, o.message) : free))
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    localStorage.clear()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('stops the calls for an hour, and the settings follow', async () => {
    await mount()
    expect(state()?.textContent).toBe('En ligne')
    await pick('Ne pas déranger pendant 1 heure')
    expect(gateway.client.setPresence).toHaveBeenCalledWith('dnd', { until: new Date(2026, 11, 24, 16, 0).toISOString() })
    expect(state()?.textContent).toBe('Ne pas déranger')
    expect(host.querySelector('[data-testid="my-presence"]')?.textContent).toMatch(/^Votre statut : Ne pas déranger jusqu'au 24\/12\/2026/)
    expect(host.querySelector<HTMLSelectElement>('#presence-status')?.value).toBe('dnd')
  })

  it('stops them until tomorrow morning, and takes them again', async () => {
    await mount()
    await pick("Ne pas déranger jusqu'à demain, 08:00")
    expect(gateway.client.setPresence).toHaveBeenCalledWith('dnd', { until: new Date(2026, 11, 25, 8, 0).toISOString() })
    await pick('Disponible')
    expect(gateway.client.setPresence).toHaveBeenLastCalledWith('available', {})
    expect(state()?.textContent).toBe('En ligne')
  })

  it('keeps the message for the callers when only the end changes', async () => {
    gateway.client.getPresence.mockResolvedValue(dnd(undefined, 'En congé'))
    await mount()
    await pick('Ne pas déranger pendant 1 heure')
    expect(gateway.client.setPresence).toHaveBeenCalledWith('dnd', { until: new Date(2026, 11, 24, 16, 0).toISOString(), message: 'En congé' })
  })

  it('says why a status is refused, and keeps the one before', async () => {
    gateway.client.setPresence.mockRejectedValue(new Error('down'))
    await mount()
    await pick("Ne pas déranger jusqu'à nouvel ordre")
    expect(document.body.textContent).toContain("Le statut n'a pas pu être enregistré.")
    expect(state()?.textContent).toBe('En ligne')
  })

  it('shows the trouble of the phone before the status', async () => {
    gateway.client.getPresence.mockResolvedValue(dnd())
    phone.state = 'failed'
    await mount()
    expect(state()?.textContent).toBe('Téléphonie indisponible')
  })

  it('never ticks "until I turn it off" for a status that ends, the phone offline or not', async () => {
    gateway.client.getPresence.mockResolvedValue(dnd(new Date(NOW.getTime() + 3_600_000).toISOString()))
    phone.state = 'failed'
    await mount()
    await open()
    expect(items().filter(i => i.classList.contains('Mui-selected'))).toHaveLength(0)
  })

  it('lets a click through to the page as soon as Escape closes it', async () => {
    await mount()
    await open()
    const menu = document.querySelector<HTMLElement>('[data-testid="status-menu"]')!
    expect(getComputedStyle(menu).pointerEvents).not.toBe('none')
    await act(async () => void menu.querySelector('[role="menuitem"]')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    // Still there, fading out.
    expect(menu.isConnected).toBe(true)
    expect(getComputedStyle(menu).pointerEvents).toBe('none')
  })

  it('offers no choice where the organisation has no telephony', async () => {
    gateway.client.getPresence.mockRejectedValue(Object.assign(new Error('404'), { status: 404 }))
    await mount()
    expect(state()?.textContent).toBe('En ligne')
    expect(state()?.querySelector('button')).toBeNull()
    expect(host.querySelector('#availability')).toBeNull()
  })

  it('says the phone is suspended in place of its state, with nothing to choose', async () => {
    gateway.client.getPresence.mockResolvedValue(free)
    Object.assign(gateway.me, { phone: 'suspended' })
    for (const s of ['off', 'failed', 'registered']) {
      phone.state = s
      await mount()
      expect(state()?.textContent).toBe('Téléphone suspendu')
      expect(state()?.querySelector('button')).toBeNull()
    }
    delete (gateway.me as { phone?: string }).phone
    phone.state = 'registered'
  })
})
