// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SoftCall } from '@twake/softphone'
import { CallPanel } from './CallPanel.js'

let phone: object
let groups: Record<string, { number: string; name?: string }> = {}
const gateway = { client: { findColleague: async () => undefined, searchPeople: async () => [] }, me: { extension: '101', features: {} } }
vi.mock('../gateway.js', () => ({ useGateway: () => gateway }))
vi.mock('../softphone.js', () => ({ usePhone: () => phone }))
const i18n = { t: (key: string, vars?: { who?: string; group?: string }) => [key, vars?.who ?? vars?.group].filter(Boolean).join(' ') }
vi.mock('../i18n/useT.js', () => ({ useT: () => i18n }))

describe('CallPanel, with a screen reader', () => {
  let root: Root
  let host: HTMLElement
  const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!
  const aloud = () => host.querySelector('[data-testid="ringing-aloud"]')!
  const show = (...calls: Partial<SoftCall>[]) =>
    act(async () => {
      phone = { calls: calls.map((c, i) => ({ id: `c${i}`, direction: 'inbound', state: 'connected', remoteNumber: '201', remoteName: 'Alice Martin', muted: false, ...c })), lastEnded: null, tones: {}, rooms: {}, parties: {}, inviting: {}, awaiting: {}, groups, conferenceAvailable: true }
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

  it('says which group a call rings through, under the caller, while it rings and once answered', async () => {
    const detail = () => host.querySelector('[data-testid="call-party-detail"]')?.textContent
    const from = { sipCallId: 'g1@pbx' }
    groups = {}
    await show({ state: 'ringing', ...from })
    const caller = aloud().firstChild
    expect(detail()).toBe('201')
    // The Gateway tells it a moment after the phone rings: only the group is new to read.
    groups = { 'g1@pbx': { number: '200', name: 'Accueil' } }
    await show({ state: 'ringing', ...from })
    expect(aloud().firstChild).toBe(caller)
    expect([...aloud().children].map(p => p.textContent)).toEqual(['call.incoming Alice Martin (201)', 'call.forGroup Accueil (200)'])
    expect(detail()).toBe('201 · call.forGroup Accueil (200)')
    await show({ state: 'connected', ...from })
    expect(detail()).toBe('201 · call.forGroup Accueil (200)')
    // A caller without a name is a number already: the group alone under it. Another call is nobody's group.
    await show({ state: 'ringing', remoteName: '', ...from }, { state: 'ringing', sipCallId: 'd1@pbx' })
    expect([...host.querySelectorAll('[data-testid="call-party-detail"]')].map(p => p.textContent)).toEqual(['call.forGroup Accueil (200)', '201'])
    groups = { 'g1@pbx': { number: '200' } }
    await show({ state: 'ringing', ...from })
    expect(detail()).toBe('201 · call.forGroup 200')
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
