// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SoftCall } from '@twake/softphone'
import { CallPanel } from './CallPanel.js'

let phone: object
const gateway = { client: { findColleague: async () => undefined, searchPeople: async () => [] }, me: { extension: '101', features: {} } }
vi.mock('../gateway.js', () => ({ useGateway: () => gateway }))
vi.mock('../softphone.js', () => ({ usePhone: () => phone }))
const i18n = { t: (key: string, vars?: { who?: string }) => (vars?.who ? `${key} ${vars.who}` : key) }
vi.mock('../i18n/useT.js', () => ({ useT: () => i18n }))

describe('CallPanel, with a screen reader', () => {
  let root: Root
  let host: HTMLElement
  const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!
  const aloud = () => host.querySelector('[data-testid="ringing-aloud"]')!
  const show = (...calls: Partial<SoftCall>[]) =>
    act(async () => {
      phone = { calls: calls.map((c, i) => ({ id: `c${i}`, direction: 'inbound', state: 'connected', remoteNumber: '201', remoteName: 'Alice Martin', muted: false, ...c })), lastEnded: null, tones: {}, rooms: {}, parties: {}, inviting: {}, awaiting: {}, conferenceAvailable: true }
      root.render(
        <TwakeMuiThemeProvider mode="light">
          <CallPanel />
        </TwakeMuiThemeProvider>
      )
    })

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

  it('writes who rings in a region that was there before the call, and nowhere else live', async () => {
    await show()
    const region = aloud()
    expect(region.getAttribute('aria-live')).toBe('assertive')
    expect(region.textContent).toBe('')
    expect(host.querySelector('[data-testid="call-window"]')).toBeNull()
    await show({ state: 'ringing' })
    expect(aloud()).toBe(region)
    expect(region.textContent).toBe('call.incoming Alice Martin (201)')
    expect(host.querySelectorAll('[aria-live]')).toHaveLength(1)
    await show({ state: 'connected' })
    expect(region.textContent).toBe('')
  })

  it('says a second call that rings, not the one in progress', async () => {
    await show({})
    await show({}, { state: 'ringing', remoteNumber: '202', remoteName: 'Bob Durand' })
    expect(aloud().textContent).toBe('call.incoming Bob Durand (202)')
  })

  it('gives no pressed state to a button whose name says what it does next', async () => {
    await show({ muted: true })
    expect(button('call.unmute').hasAttribute('aria-pressed')).toBe(false)
    await show({ state: 'held' })
    expect(button('call.resume').hasAttribute('aria-pressed')).toBe(false)
  })

  it.each([['call.keypad'], ['call.transfer'], ['call.addParticipant']])('names what a button controls only while it is there (%s)', async name => {
    await show({})
    expect(button(name).hasAttribute('aria-controls')).toBe(false)
    await act(async () => button(name).click())
    expect(button(name).getAttribute('aria-pressed')).toBe('true')
    expect(document.getElementById(button(name).getAttribute('aria-controls')!)).not.toBeNull()
  })
})
