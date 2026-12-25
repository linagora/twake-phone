// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SoftCall } from '@twake/softphone'
import type { Person } from '@twake/telephony-client'
import { CallPanel } from './CallPanel.js'

const PAUL: Person = { name: 'Paul Dupont', email: 'paul@example.com', extension: '203' }
const searchPeople = vi.fn<(q: string) => Promise<Person[]>>()
let gateway: object
let phone: object
vi.mock('../gateway.js', () => ({ useGateway: () => gateway }))
vi.mock('../softphone.js', () => ({ usePhone: () => phone }))
const i18n = { t: (key: string, vars?: { who?: string }) => (vars?.who ? `${key} ${vars.who}` : key) }
vi.mock('../i18n/useT.js', () => ({ useT: () => i18n }))

describe('CallPanel, a transfer', () => {
  let root: Root
  let host: HTMLDivElement
  const transfer = vi.fn<(to: string) => Promise<void>>()
  const consult = vi.fn<(to: string) => Promise<void>>()
  const scrolled = vi.fn()
  const button = (name: string) => [...host.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent) === name)!
  const form = () => host.querySelector('form')!
  const field = () => host.querySelector<HTMLInputElement>('#transfer-call')!
  const found = () => host.querySelector<HTMLElement>('li [role="button"]')!
  const said = () => form().querySelector('[role="status"]')?.textContent
  const click = (el: HTMLElement) => act(async () => el.click())
  const escape = (from: HTMLElement = field()) => act(async () => from.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })))
  // As a browser does: no submission from a form whose submit button is disabled.
  const enter = () =>
    act(async () => {
      const goesOn = field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      if (goesOn && !form().querySelector<HTMLButtonElement>('[type="submit"]')!.disabled) form().requestSubmit()
    })
  const type = (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), text)
      field().dispatchEvent(new Event('input', { bubbles: true }))
      await vi.advanceTimersByTimeAsync(300)
    })
  const render = () =>
    act(async () =>
      root.render(
        <TwakeMuiThemeProvider mode="light">
          <CallPanel />
        </TwakeMuiThemeProvider>
      )
    )
  const open = async (peopleSearch = true) => {
    const call: Partial<SoftCall> = { id: 'call', direction: 'outbound', state: 'connected', remoteNumber: '201', remoteName: 'Alice Martin', muted: false, transfer }
    gateway = { client: { findColleague: async () => undefined, searchPeople }, me: { extension: '101', features: { peopleSearch } } }
    phone = { calls: [call], lastEnded: null, tones: {}, rooms: {}, parties: {}, inviting: {}, groups: {}, awaiting: {}, call: consult }
    await render()
    await click(button('call.transfer'))
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    transfer.mockReset().mockResolvedValue(undefined)
    consult.mockReset().mockResolvedValue(undefined)
    scrolled.mockReset()
    searchPeople.mockReset().mockResolvedValue([PAUL])
    Element.prototype.scrollIntoView = scrolled
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it.each([
    ['call.transferBlind', transfer],
    ['call.transferConsult', consult]
  ])('goes to someone found by name (%s)', async (action, sent) => {
    await open()
    await type('paul')
    expect(button(action).disabled).toBe(true)
    await click(found())
    expect([field().value, form().textContent]).toEqual(['203', expect.stringContaining('Paul Dupont')])
    expect(sent).not.toHaveBeenCalled()
    await click(button(action))
    expect(sent.mock.calls).toEqual([['203']])
  })

  it('goes to the first person found on Enter, and transfers to nobody', async () => {
    await open()
    await type('paul')
    await enter()
    expect(document.activeElement).toBe(found())
    expect(transfer).not.toHaveBeenCalled()
  })

  it('says that someone found is chosen, not called', async () => {
    await open()
    await type('paul')
    expect(found().getAttribute('aria-label')).toBe('people.choose Paul Dupont')
    expect(scrolled.mock.contexts).toEqual([form()])
  })

  it('waits for the answer before Enter goes to someone, and transfers to nobody when no one is found', async () => {
    let answer = (_: Person[]) => {}
    await open()
    await type('paul')
    searchPeople.mockReturnValue(new Promise(resolve => (answer = resolve)))
    await type('paul d')
    expect(said()).toBe('people.searching')
    await enter()
    expect(document.activeElement).not.toBe(found())
    await act(async () => answer([]))
    expect(said()).toBe('people.none')
    await enter()
    expect(button('call.transferBlind').disabled).toBe(true)
    expect(transfer).not.toHaveBeenCalled()
  })

  it('empties the field on Escape, then closes the form, then makes the call screen smaller', async () => {
    await open()
    await click(button('call.windowExpand'))
    await type('paul')
    await escape()
    expect([field().value, document.activeElement === field(), found()]).toEqual(['', true, null])
    await escape()
    expect([host.querySelector('form'), document.activeElement === button('call.transfer')]).toEqual([null, true])
    expect(button('call.windowReduce')).toBeDefined()
    await escape(button('call.transfer'))
    expect(button('call.windowExpand')).toBeDefined()
  })

  it('is not shown any more once the call has ended, and people found afterwards do not bring it back', async () => {
    let answer = (_: Person[]) => {}
    searchPeople.mockReturnValue(new Promise(resolve => (answer = resolve)))
    await open()
    await type('paul')
    // As the softphone does: the call that ended stays, for what the window says of it.
    phone = { ...phone, calls: [], lastEnded: { id: 'call', direction: 'outbound', state: 'ended', remoteNumber: '201', endReason: 'hangup' } }
    await render()
    await act(async () => answer([PAUL]))
    expect([host.querySelector('form'), found()]).toEqual([null, null])
    expect(host.querySelector('[data-testid="call-status"]')?.textContent).toContain('call.ended')
    expect(transfer).not.toHaveBeenCalled()
  })

  it('brings into view how a call ended while another goes on', async () => {
    await open()
    scrolled.mockReset()
    phone = { ...phone, lastEnded: { id: 'before', direction: 'inbound', state: 'ended', remoteNumber: '203', endReason: 'transferred' } }
    await render()
    expect(scrolled.mock.contexts).toEqual([host.querySelector('[data-testid="call-status"]')])
  })

  it('forgets the name of the person chosen once another number is typed', async () => {
    await open()
    await type('paul')
    await click(found())
    await type('205')
    expect(form().textContent).not.toContain('Paul Dupont')
    await enter()
    expect(transfer.mock.calls).toEqual([['205']])
  })

  it('takes a number only where the platform has no search', async () => {
    await open(false)
    expect(field().type).toBe('tel')
    await type('paul')
    expect(searchPeople).not.toHaveBeenCalled()
    expect(button('call.transferBlind').disabled).toBe(true)
  })

  it('brings a refusal in sight', async () => {
    transfer.mockRejectedValue(new Error('404'))
    await open()
    await type('205')
    await enter()
    expect(scrolled.mock.contexts).toEqual([host.querySelector('[role="alert"]')])
  })
})
