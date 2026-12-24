// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AppConfig } from './config.js'
import { I18nProvider } from './i18n/useT.js'
import { Settings } from './pages/Settings.js'
import { PlatformLanguage } from './platformLanguage.js'

const gateway: { client: object; me: { id: string; language?: string } | null } = { client: {}, me: null }
vi.mock('./gateway.js', () => ({ useGateway: () => gateway }))
vi.mock('./softphone.js', () => ({ usePhone: () => ({ state: 'off', devices: {}, devicesVersion: 0 }) }))
vi.mock('./auth/AuthProvider.js', () => ({ useAuth: () => ({ state: { status: 'signed-in', user: { name: 'Alice Martin' } } }) }))
vi.mock('./pages/CallRulesSettings.js', () => ({ EmergencySiteSettings: () => null, ForwardingSettings: () => null, PresenceSettings: () => null }))
vi.mock('./pages/NotificationSettings.js', () => ({ NotificationSettings: () => null }))

let unmount = () => {}
const open = async (language?: string) => {
  gateway.me = { id: 'alice', ...(language ? { language } : {}) }
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  unmount = () => {
    act(() => root.unmount())
    host.remove()
  }
  await act(async () =>
    root.render(
      <TwakeMuiThemeProvider mode="light">
        <I18nProvider>
          <PlatformLanguage />
          <Settings config={{} as AppConfig} />
        </I18nProvider>
      </TwakeMuiThemeProvider>
    )
  )
  return { shown: document.documentElement.lang, picker: host.querySelector('#lang') }
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  localStorage.setItem('twakephone.lang', 'en')
})
afterEach(() => {
  unmount()
  localStorage.clear()
  vi.unstubAllGlobals()
})

it.each(['fr', 'fr-FR', 'fr_CA'])('shows the app in the language of the platform (%s), which is then changed there only', async language => {
  const { shown, picker } = await open(language)
  expect(shown).toBe('fr')
  expect(picker).toBeNull()
})

it.each([undefined, 'vi'])('keeps the choice of the person when the platform gives no language the app has (%s)', async language => {
  const { shown, picker } = await open(language)
  expect(shown).toBe('en')
  expect(picker).not.toBeNull()
})
