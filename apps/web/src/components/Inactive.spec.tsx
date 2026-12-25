// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { storeLang, type Lang } from '../i18n/index.js'
import { I18nProvider } from '../i18n/useT.js'
import { ActiveOnly } from './Inactive.js'

let inactive = false
let calls: object[] = []
const signOut = vi.fn(async () => undefined)
vi.mock('../gateway.js', () => ({ useGateway: () => ({ inactive }) }))
vi.mock('../softphone.js', () => ({ usePhone: () => ({ calls }) }))
vi.mock('../auth/AuthProvider.js', () => ({ useAuth: () => ({ signOut }) }))

let unmount = () => {}
const open = async (lang: Lang = 'en') => {
  storeLang(lang)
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
          <ActiveOnly>
            <p>the app</p>
          </ActiveOnly>
        </I18nProvider>
      </TwakeMuiThemeProvider>
    )
  )
  return host
}

beforeEach(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  inactive = false
  calls = []
  signOut.mockClear()
})
afterEach(() => unmount())

it('shows the app to an active member', async () => {
  expect((await open()).textContent).toBe('the app')
})

it('gives way to one screen for a member no longer active: a title, a sentence, a button to sign out', async () => {
  inactive = true
  const host = await open()
  expect(host.querySelector('h1')?.textContent).toBe('Your account is no longer active')
  expect(host.querySelector('main p')?.textContent).toBe("Contact your organisation's administrator.")
  expect(host.textContent).not.toMatch(/the app|MEMBER_INACTIVE|403|Gateway/)
  const buttons = host.querySelectorAll('button')
  expect([...buttons].map(b => b.textContent)).toEqual(['Sign out'])
  await act(async () => buttons[0]!.click())
  expect(signOut).toHaveBeenCalledTimes(1)
})

it('says it in French', async () => {
  inactive = true
  const host = await open('fr')
  expect(host.querySelector('h1')?.textContent).toBe("Votre compte n'est plus actif")
  expect(host.querySelector('main p')?.textContent).toBe("Contactez l'administrateur de votre organisation.")
  expect(host.querySelector('button')?.textContent).toBe('Se déconnecter')
})

it('waits for the end of a call under way', async () => {
  inactive = true
  calls = [{ id: 'c1' }]
  expect((await open()).textContent).toBe('the app')
})
