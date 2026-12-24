// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import type { AppConfig } from '../config.js'
import { Settings } from './Settings.js'

const PICTURE = 'https://alice.workplace.test/public/avatar?fallback=404'
const findColleague = vi.fn(async () => ({ name: 'Alice Martin', extension: '101', avatarUrl: PICTURE }))
const gateway = { client: { findColleague }, me: { name: 'Alice Martin', extension: '101' } }
vi.mock('../gateway.js', () => ({ useGateway: () => gateway }))
vi.mock('../softphone.js', () => ({ usePhone: () => ({ state: 'off', devices: {}, devicesVersion: 0 }) }))
vi.mock('../auth/AuthProvider.js', () => ({ useAuth: () => ({ state: { status: 'signed-in', user: { name: 'Alice Martin', email: 'alice@example.com' } } }) }))
vi.mock('./CallRulesSettings.js', () => ({ EmergencySiteSettings: () => null, ForwardingSettings: () => null, PresenceSettings: () => null }))
vi.mock('./NotificationSettings.js', () => ({ NotificationSettings: () => null }))
const i18n = { t: (key: string) => key, lang: 'en', setLang: () => undefined }
vi.mock('../i18n/useT.js', () => ({ useT: () => i18n }))

it('shows the picture of the person in their account', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  await act(async () =>
    root.render(
      <TwakeMuiThemeProvider mode="light">
        <Settings config={{} as AppConfig} />
      </TwakeMuiThemeProvider>
    )
  )
  expect(host.querySelector('.MuiAvatar-root img')?.getAttribute('src')).toBe(PICTURE)
  expect([...host.querySelectorAll('#account p, [aria-labelledby="account"] p')].map(p => p.textContent)).toEqual(expect.arrayContaining(['alice@example.com', 'auth.extension']))
  expect(findColleague).toHaveBeenCalledExactlyOnceWith('101')
  act(() => root.unmount())
  host.remove()
  vi.unstubAllGlobals()
})
