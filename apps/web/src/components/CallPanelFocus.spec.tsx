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
const i18n = { t: (key: string) => key }
vi.mock('../i18n/useT.js', () => ({ useT: () => i18n }))

describe('CallPanel, with the keyboard', () => {
  let root: Root
  let page: HTMLElement
  let link: HTMLElement
  let host: HTMLElement
  const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`)!
  const calls = () => host.querySelector<HTMLElement>('[data-testid="calls"]')
  const key = (name: string) => act(async () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })))
  // As a browser does: Enter on a button is a click without a pointer.
  const press = (name: string) =>
    act(async () => {
      button(name).focus()
      button(name).dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      button(name).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 0 }))
    })
  const tap = (name: string) =>
    act(async () => {
      button(name).dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      button(name).focus()
      button(name).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    })
  const show = (state: SoftCall['state'] | 'over', more: Partial<SoftCall> = {}) =>
    act(async () => {
      const call = { id: 'c1', direction: 'inbound', state, remoteNumber: '201', remoteName: 'Alice Martin', muted: false, ...more }
      const over = state === 'over'
      phone = { calls: over ? [] : [call], lastEnded: over ? { ...call, state: 'ended', endReason: 'hangup' } : null, tones: {}, rooms: {}, parties: {}, inviting: {}, groups: {}, awaiting: {}, conferenceAvailable: true }
      root.render(
        <TwakeMuiThemeProvider mode="light">
          <CallPanel />
        </TwakeMuiThemeProvider>
      )
    })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    page = document.body.appendChild(document.createElement('main'))
    page.id = 'main'
    page.tabIndex = -1
    link = page.appendChild(document.createElement('button'))
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    page.remove()
    vi.unstubAllGlobals()
  })

  it('leaves the focus where the person types when a call rings', async () => {
    link.focus()
    await show('ringing')
    expect(document.activeElement).toBe(link)
  })

  it('keeps the focus in the window once the call is answered, and gives it back when the call is over', async () => {
    link.focus()
    await show('ringing')
    await act(async () => button('call.answer').focus())
    await show('connected')
    expect(document.activeElement).toBe(calls())
    await act(async () => button('call.mute').focus())
    await show('over')
    expect(document.activeElement).toBe(link)
  })

  it('gives the focus to the page when what had it before is gone', async () => {
    link.focus()
    await show('connected')
    await act(async () => button('call.hangup').focus())
    link.remove()
    await show('over')
    expect(document.activeElement).toBe(page)
  })

  it('takes no focus from the page when the call ends while the person is there', async () => {
    await show('connected')
    await act(async () => button('call.mute').focus())
    await act(async () => link.focus())
    await show('over')
    expect(document.activeElement).toBe(link)
  })

  it('moves no focus for a pointer', async () => {
    link.focus()
    await show('connected')
    await tap('call.mute')
    await show('over')
    expect(document.activeElement).toBe(document.body)
  })

  it('gives the focus back to the button when answering fails', async () => {
    const answer = vi.fn().mockRejectedValue(new Error('gone'))
    await show('ringing', { answer })
    await press('call.answer')
    expect(answer).toHaveBeenCalled()
    expect(document.activeElement).toBe(button('call.answer'))
  })

  it.each([
    ['call.keypad', '[aria-label="call.sendTone"]'],
    ['call.transfer', '#transfer-c1'],
    ['call.addParticipant', '#add-c1-target']
  ])('opens on its first control with the keyboard, and Escape closes it (%s)', async (name, first) => {
    await show('connected')
    await press(name)
    expect(document.activeElement).toBe(host.querySelector(first))
    await key('Escape')
    expect(host.querySelector(first)).toBeNull()
    expect(document.activeElement).toBe(button(name))
  })

  it('takes the focus once: a form that comes back leaves it where the person went meanwhile', async () => {
    await show('connected')
    await press('call.addParticipant')
    await act(async () => link.focus())
    await show('connected', { remoteHold: true })
    expect(host.querySelector('#add-c1-target')).toBeNull()
    await show('connected')
    expect(host.querySelector('#add-c1-target')).not.toBeNull()
    expect(document.activeElement).toBe(link)
  })

  it('sends no tone for the key held down on the button that opened the keypad', async () => {
    await show('connected')
    await press('call.keypad')
    const down = (repeat: boolean) => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true })
      act(() => void document.activeElement!.dispatchEvent(event))
      return event.defaultPrevented
    }
    // A browser clicks the button on each Enter that nothing prevents.
    expect(down(true)).toBe(true)
    expect(down(false)).toBe(false)
  })

  it.each([['call.transfer'], ['call.addParticipant']])('leaves the focus on the button after a tap, which would open the keyboard of the phone (%s)', async name => {
    await show('connected')
    await tap(name)
    expect(document.activeElement).toBe(button(name))
  })
})
