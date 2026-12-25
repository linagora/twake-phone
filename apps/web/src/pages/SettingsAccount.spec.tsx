// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AppConfig } from '../config.js'
import { Settings } from './Settings.js'

const PICTURE = 'https://alice.workplace.test/public/avatar?fallback=404'
const findColleague = vi.fn(async () => ({ name: 'Alice Martin', extension: '101', avatarUrl: PICTURE }))
let gateway: { client: { findColleague: typeof findColleague }; me: { name: string; extension: string } | null; meError?: string } = { client: { findColleague }, me: { name: 'Alice Martin', extension: '101' } }
vi.mock('../gateway.js', () => ({ useGateway: () => gateway }))
vi.mock('../softphone.js', () => ({ usePhone: () => ({ state: 'off', devices: {}, devicesVersion: 0 }) }))
vi.mock('../auth/AuthProvider.js', () => ({ useAuth: () => ({ state: { status: 'signed-in', user: { name: 'Alice Martin', email: 'alice@example.com' } } }) }))
vi.mock('./CallRulesSettings.js', () => ({ EmergencySiteSettings: () => null, ForwardingSettings: () => null, PresenceSettings: () => null }))
vi.mock('./NotificationSettings.js', () => ({ NotificationSettings: () => null }))
const i18n = { t: (key: string, vars?: Record<string, string>) => [key, ...Object.values(vars ?? {})].join(' '),lang: 'en', setLang: () => undefined }
vi.mock('../i18n/useT.js', () => ({ useT: () => i18n }))

let host: HTMLDivElement
let root: Root
const show = () =>
  act(async () =>
    root.render(
      <TwakeMuiThemeProvider mode="light">
        <Settings config={{} as AppConfig} />
      </TwakeMuiThemeProvider>
    )
  )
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

it('shows the picture of the person in their account', async () => {
  await show()
  expect(host.querySelector('.MuiAvatar-root img')?.getAttribute('src')).toBe(PICTURE)
  expect([...host.querySelectorAll('#account p, [aria-labelledby="account"] p')].map(p => p.textContent)).toEqual(expect.arrayContaining(['alice@example.com', 'auth.extension 101']))
  expect(findColleague).toHaveBeenCalledExactlyOnceWith('101')
})

it('never cuts their name, their address nor their extension', async () => {
  await show()
  expect(host.querySelectorAll('.MuiTypography-noWrap, .u-ellipsis')).toHaveLength(0)
})

it('says in the words of the person why their account could not be loaded', async () => {
  gateway = { ...gateway, me: null, meError: 'Gateway 503 on /me' }
  await show()
  expect(host.querySelector('[role="alert"]')?.textContent).toBe('settings.accountError error.gatewayStatus 503')
})
