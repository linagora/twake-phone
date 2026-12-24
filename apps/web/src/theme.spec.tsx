// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AppConfig } from './config.js'
import { I18nProvider } from './i18n/useT.js'
import { Settings } from './pages/Settings.js'
import { PlatformTheme, type Theme } from './theme.js'

const gateway: { client: object; me: { id: string; theme?: Theme } | null } = { client: {}, me: null }
vi.mock('./gateway.js', () => ({ useGateway: () => gateway }))
vi.mock('./softphone.js', () => ({ usePhone: () => ({ state: 'off', devices: {}, devicesVersion: 0 }) }))
vi.mock('./auth/AuthProvider.js', () => ({ useAuth: () => ({ state: { status: 'signed-in', user: { name: 'Alice Martin' } } }) }))
vi.mock('./pages/CallRulesSettings.js', () => ({ EmergencySiteSettings: () => null, ForwardingSettings: () => null, PresenceSettings: () => null }))
vi.mock('./pages/NotificationSettings.js', () => ({ NotificationSettings: () => null }))

let unmount = () => {}
const open = async (theme?: Theme) => {
  gateway.me = { id: 'alice', ...(theme ? { theme } : {}) }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  unmount = () => {
    act(() => root.unmount())
    host.remove()
    unmount = () => {}
  }
  await act(async () =>
    root.render(
      <TwakeMuiThemeProvider mode="light">
        <I18nProvider>
          <PlatformTheme />
          <Settings config={{} as AppConfig} />
        </I18nProvider>
      </TwakeMuiThemeProvider>
    )
  )
  return host.querySelector<HTMLSelectElement>('#theme')
}
const shown = () => document.documentElement.getAttribute('data-theme')
const choose = (picker: HTMLSelectElement, theme: Theme) =>
  act(async () => {
    picker.value = theme
    picker.dispatchEvent(new Event('change', { bubbles: true }))
  })

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  // The system is dark.
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('dark'),
    media: query,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {}
  }))
})
afterEach(() => {
  unmount()
  localStorage.clear()
  vi.unstubAllGlobals()
})

it('is light at first, then what the person chooses, which stays for the next opening', async () => {
  const picker = await open()
  expect([shown(), picker?.value]).toEqual(['light', 'light'])
  await choose(picker!, 'dark')
  expect(shown()).toBe('dark')
  unmount()
  const again = await open()
  expect([shown(), again?.value]).toEqual(['dark', 'dark'])
  await choose(again!, 'light')
  expect(shown()).toBe('light')
  await choose(again!, 'auto')
  expect([shown(), again?.value]).toEqual(['dark', 'auto'])
})

it.each([
  ['light', 'light'],
  ['dark', 'dark'],
  ['auto', 'dark']
] as const)('is the one of the platform (%s), which is then changed there only', async (theme, expected) => {
  localStorage.setItem('mui-mode', theme === 'light' ? 'dark' : 'light')
  const picker = await open(theme)
  expect(shown()).toBe(expected)
  expect(picker).toBeNull()
})
