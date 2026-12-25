// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import type { TelephonyEvent } from '@twake/telephony-types'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from './i18n/useT.js'
import { PresenceSettings } from './pages/CallRulesSettings.js'
import { PresenceProvider } from './presence.js'

const { gateway, listeners } = vi.hoisted(() => {
  const listeners = new Set<(event: unknown) => void>()
  const me: { id: string; displayName: string; extension: string; phone?: 'suspended' } = { id: 'alice', displayName: 'Alice Martin', extension: '101' }
  return {
    listeners,
    gateway: {
      client: { getPresence: vi.fn(), setPresence: vi.fn() },
      me,
      onEvent: (listener: (event: unknown) => void) => (listeners.add(listener), () => void listeners.delete(listener)),
      onConnected: vi.fn((listener: () => void) => (listener(), () => {}))
    }
  }
})
vi.mock('./gateway.js', () => ({ useGateway: () => gateway }))
vi.mock('./i18n/index.js', async original => (await import('./i18n/plainSpaces.fixture.js')).plainSpaces(original))

const NOW = new Date(2026, 11, 24, 15, 0)
const free = { status: 'available', source: 'registration', since: NOW.toISOString() }
const dnd = (until?: string, message?: string) => ({ ...free, status: 'dnd', choice: { status: 'dnd', since: NOW.toISOString(), ...(until ? { until } : {}), ...(message ? { message } : {}) } })

describe('the status shared by the app', () => {
  let root: Root
  let host: HTMLDivElement
  const shown = () => host.querySelector('[data-testid="my-presence"]')?.textContent
  const mount = () =>
    act(async () =>
      root.render(
        <TwakeMuiThemeProvider>
          <I18nProvider>
            <PresenceProvider>
              <PresenceSettings />
            </PresenceProvider>
          </I18nProvider>
        </TwakeMuiThemeProvider>
      )
    )

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers({ now: NOW, toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    localStorage.setItem('twakephone.lang', 'fr')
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

  it('follows a change made in another tab, and the end of the status', async () => {
    await mount()
    expect(shown()).toBe('Votre statut : Disponible')
    gateway.client.getPresence.mockResolvedValue(dnd(new Date(NOW.getTime() + 60_000).toISOString()))
    const changed = (userId: string) => ({ type: 'presence.changed', timestamp: NOW.toISOString(), payload: { userId, presence: { status: 'dnd' } } }) as TelephonyEvent
    await act(async () => listeners.forEach(l => l(changed('bob'))))
    expect(shown()).toBe('Votre statut : Disponible')
    await act(async () => listeners.forEach(l => l(changed('alice'))))
    expect(shown()).toMatch(/^Votre statut : Ne pas déranger jusqu'au/)
    expect(host.querySelector<HTMLSelectElement>('#presence-status')?.value).toBe('dnd')
    gateway.client.getPresence.mockResolvedValue(free)
    await act(async () => vi.advanceTimersByTimeAsync(62_000))
    expect(shown()).toBe('Votre statut : Disponible')
  })

  it('shows nothing to choose where the organisation has no telephony', async () => {
    gateway.client.getPresence.mockRejectedValue(Object.assign(new Error('404'), { status: 404 }))
    await mount()
    expect(host.querySelector('#availability')).toBeNull()
  })

  it('reads the status again once the organisation is no longer suspended', async () => {
    const { me } = gateway
    gateway.me = { ...me, phone: 'suspended' }
    gateway.client.getPresence.mockRejectedValueOnce(Object.assign(new Error('404'), { status: 404 }))
    // The live connection opened before: nothing but the end of the suspension asks again.
    gateway.onConnected.mockImplementation(() => () => {})
    await mount()
    expect(host.querySelector('#availability')).toBeNull()
    gateway.me = me
    await mount()
    expect(shown()).toBe('Votre statut : Disponible')
    gateway.onConnected.mockImplementation((listener: () => void) => (listener(), () => {}))
  })

  it('reads the status even when the live connection never opens', async () => {
    gateway.onConnected.mockImplementationOnce(() => () => {})
    await mount()
    expect(shown()).toBe('Votre statut : Disponible')
  })

  it('says when the status cannot be read', async () => {
    gateway.client.getPresence.mockRejectedValue(new Error('down'))
    await mount()
    expect(host.querySelector('#availability')).not.toBeNull()
    expect(shown()).toBeUndefined()
  })
})
