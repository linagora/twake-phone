// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { requestVersionCheck } from '@linagora/twake-react-new-version'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n/useT.js'
import { NewVersion } from './NewVersion.js'

const { phone } = vi.hoisted(() => ({ phone: { calls: [] as object[] } }))
vi.mock('../softphone.js', () => ({ usePhone: () => phone }))

describe('NewVersion', () => {
  let root: Root
  let host: HTMLDivElement
  const dialog = () => document.querySelector('[data-testid="new-version-dialog"]')
  const mount = () =>
    act(async () =>
      root.render(
        <TwakeMuiThemeProvider>
          <I18nProvider>
            <NewVersion running="old" />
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
})
