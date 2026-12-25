// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import type { Person } from '@twake/telephony-client'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { usePhone } from '../softphone.js'
import { Dialer } from './Dialer.js'

const ALICE: Person = { name: 'Alice Martin', email: 'alice@example.com', extension: '201', avatarUrl: 'https://alice.example.com/public/avatar' }
const BOB: Person = { name: 'Bob Durand', email: 'bob@example.org' }

const { gateway } = vi.hoisted(() => {
  const features: { peopleSearch?: boolean } = {}
  return { gateway: { client: { searchPeople: vi.fn<(q: string) => Promise<Person[]>>(), getCapabilities: async () => ({}) }, me: { extension: '101', features }, onConnected: () => () => undefined } }
})
let phone: Pick<ReturnType<typeof usePhone>, 'state' | 'calls' | 'call'>
vi.mock('../gateway.js', () => ({ useGateway: () => gateway }))
vi.mock('../softphone.js', () => ({ usePhone: () => phone }))
const i18n = { lang: 'en', t: (key: string, vars?: Record<string, string>) => (vars ? `${key} ${Object.values(vars).join(' | ')}` : key) }
vi.mock('../i18n/useT.js', () => ({ useT: () => i18n }))

describe('the search of the dialer', () => {
  let root: Root
  let host: HTMLDivElement
  const placed = {} as Awaited<ReturnType<typeof phone.call>>
  const call = vi.fn<typeof phone.call>()
  const { searchPeople } = gateway.client
  const field = () => host.querySelector('input')!
  const rows = () => [...host.querySelectorAll('li')]
  const said = () => host.querySelector('form [role="status"]')?.textContent
  const person = () => host.querySelector<HTMLElement>('li [role="button"]')
  const keys = () => host.querySelector('[role="group"]')

  const render = (path = '/') =>
    act(async () =>
      root.render(
        <TwakeMuiThemeProvider>
          <MemoryRouter initialEntries={[path]}>
            <Dialer />
          </MemoryRouter>
        </TwakeMuiThemeProvider>
      )
    )
  const type = async (text: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), text)
      field().dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(() => vi.advanceTimersByTimeAsync(250))
  }
  const submit = () => act(async () => host.querySelector('form')!.requestSubmit())
  const enter = (init: KeyboardEventInit) => act(async () => person()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...init })))
  /** The browser asks for the microphone until the answer. */
  const slowCall = () => {
    let resolve = (_call: typeof placed) => {}
    call.mockReturnValue(new Promise(r => (resolve = r)))
    return () => act(async () => resolve(placed))
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    searchPeople.mockReset().mockResolvedValue([BOB, ALICE])
    call.mockReset().mockResolvedValue(placed)
    gateway.me.features.peopleSearch = true
    phone = { state: 'registered', calls: [], call }
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('stays a number field on a platform without the search', async () => {
    gateway.me.features.peopleSearch = undefined
    await render()
    await type('alice')
    expect(host.querySelector('label')?.textContent).toBe('dialer.number')
    expect([field().type, field().inputMode]).toEqual(['tel', 'tel'])
    expect(keys()).not.toBeNull()
    expect(searchPeople).not.toHaveBeenCalled()
  })

  it('tells a member without an extension to ask for one', async () => {
    phone.state = 'off'
    const alert = () => host.querySelector('.MuiAlert-message')?.textContent
    vi.spyOn(gateway.client, 'getCapabilities').mockRejectedValue(new Error('Gateway 404 no provider'))
    await render()
    expect(alert()).toBe('dialer.unavailable')
    vi.spyOn(gateway, 'me', 'get').mockReturnValue({ ...gateway.me, extension: '' })
    act(() => root.unmount())
    root = createRoot(host)
    await render()
    expect(alert()).toBe('dialer.noExtension')
    vi.restoreAllMocks()
  })

  it.each(['off', 'failed', 'unregistered'] as const)('tells to call an emergency number from another phone as soon as it is typed, when nothing can call (%s)', async state => {
    phone.state = state
    vi.spyOn(gateway.client, 'getCapabilities').mockRejectedValue(new Error('Gateway 404 no provider'))
    const alert = () => host.querySelector('[role="alert"]')?.textContent
    await render()
    await type('11')
    expect(alert()).toBeUndefined()
    await type('112')
    expect(alert()).toBe('call.endedRefusedEmergency 112')
    await type('0123456789')
    expect(alert()).toBeUndefined()
    vi.restoreAllMocks()
  })

  it.each(['registered', 'connecting'] as const)('says nothing of an emergency number while it can be called, or soon (%s)', async state => {
    phone.state = state
    await render()
    await type('112')
    expect(host.querySelector('[role="alert"]')).toBeNull()
  })

  it('says one thing at a time, the most serious', async () => {
    const alerts = () => [...host.querySelectorAll('.MuiAlert-message')].map(a => a.textContent)
    phone.state = 'unregistered'
    await render('/?dial=nobody')
    expect(alerts()).toEqual(['dialer.invalidDial'])
    await type('112')
    expect(alerts()).toEqual(['call.endedRefusedEmergency 112'])
    await type('201')
    expect(alerts()).toEqual(['dialer.notRegistered'])
    await submit()
    expect(alerts()).toEqual(['dialer.notRegistered'])
  })

  it('keeps telling to ask for an extension after a try to call', async () => {
    const alerts = () => [...host.querySelectorAll('.MuiAlert-message')].map(a => a.textContent)
    phone.state = 'off'
    vi.spyOn(gateway.client, 'getCapabilities').mockRejectedValue(new Error('Gateway 404 no provider'))
    vi.spyOn(gateway, 'me', 'get').mockReturnValue({ ...gateway.me, extension: '' })
    await render()
    await type('201')
    await submit()
    expect(alerts()).toEqual(['dialer.noExtension'])
    vi.restoreAllMocks()
  })

  it('says the phone of the organisation is suspended, with the call button off, and an emergency number first', async () => {
    const alerts = () => [...host.querySelectorAll('.MuiAlert-message')].map(a => a.textContent)
    const callButton = () => host.querySelector<HTMLButtonElement>('button[type="submit"]')!
    phone.state = 'off'
    // Even where the Gateway would place the call itself.
    vi.spyOn(gateway.client, 'getCapabilities').mockResolvedValue({ calling: { outbound: true } })
    vi.spyOn(gateway, 'me', 'get').mockReturnValue({ ...gateway.me, phone: 'suspended' } as typeof gateway.me)
    await render()
    expect(alerts()).toEqual(['dialer.suspended'])
    await type('201')
    expect(callButton().disabled).toBe(true)
    await submit()
    expect(call).not.toHaveBeenCalled()
    expect(alerts()).toEqual(['dialer.suspended'])
    await type('112')
    expect(alerts()).toEqual(['call.endedRefusedEmergency 112'])
    vi.restoreAllMocks()
  })

  it('says the Gateway does not answer, then calls through it once it does', async () => {
    const alerts = () => [...host.querySelectorAll('.MuiAlert-message')].map(a => a.textContent)
    phone.state = 'off'
    const down = Object.assign(new Error('Gateway 503 on /capabilities'), { status: 503 })
    vi.spyOn(gateway.client, 'getCapabilities').mockRejectedValueOnce(down).mockResolvedValue({ calling: { outbound: true } })
    await render('/?number=201')
    expect(alerts()).toEqual([expect.stringContaining('dialer.capabilitiesFailed')])
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect(alerts()).toEqual([])
    expect(host.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false)
    vi.restoreAllMocks()
  })

  it('shows the people found in place of the keys', async () => {
    await render()
    expect(host.querySelector('label')?.textContent).toBe('dialer.nameOrNumber')
    await type('a')
    expect(keys()).not.toBeNull()
    await type('al')
    expect(keys()).toBeNull()
    expect(rows().map(r => r.querySelector('.MuiListItemText-root')?.textContent)).toEqual(['Bob Durandbob@example.org', 'Alice Martinauth.extension 201'])
    expect(rows()[1]!.querySelector('img')?.src).toBe(ALICE.avatarUrl)
    expect(said()).toBe('people.found 2')
  })

  it('keeps dialling digits', async () => {
    await render()
    await type('201')
    expect(keys()).not.toBeNull()
    await submit()
    expect(call.mock.calls).toEqual([['201']])
    expect(searchPeople).not.toHaveBeenCalled()
  })

  it('calls the person picked, once, and brings the keys back', async () => {
    const answer = slowCall()
    await render()
    await type('al')
    await act(async () => person()!.click())
    expect(document.activeElement).toBe(host.querySelector('form'))
    await submit()
    expect(call.mock.calls).toEqual([['201']])
    await answer()
    expect(field().value).toBe('')
    expect(keys()).not.toBeNull()
  })

  it('takes no other person while a call is being placed, and keeps what is typed meanwhile', async () => {
    const answer = slowCall()
    await render()
    await type('al')
    await act(async () => person()!.click())
    await type('ali')
    expect(person()!.getAttribute('aria-disabled')).toBe('true')
    await answer()
    expect(field().value).toBe('ali')
    expect(person()!.getAttribute('aria-disabled')).toBeNull()
  })

  it('leaves the extension in the field during another call', async () => {
    phone = { state: 'registered', calls: [{}] as typeof phone.calls, call }
    await render()
    await type('al')
    await act(async () => person()!.click())
    expect(call).not.toHaveBeenCalled()
    expect(field().value).toBe('201')
  })

  it('goes to the first person who can be called with Enter, and calls them with another Enter, not the same one held down', async () => {
    await render()
    await type('al')
    await submit()
    expect(document.activeElement).toBe(person())
    await enter({ repeat: true })
    expect(call).not.toHaveBeenCalled()
    await enter({})
    expect(call.mock.calls).toEqual([['201']])
  })

  it('keeps the focus on the person when the next answer moves them', async () => {
    await render()
    await type('al')
    await submit()
    searchPeople.mockResolvedValue([ALICE])
    await type('ali')
    expect(rows()).toHaveLength(1)
    expect(document.activeElement).toBe(person())
  })

  it('says when nobody matches and when the search fails', async () => {
    searchPeople.mockResolvedValue([])
    await render()
    await type('zz')
    expect(said()).toBe('people.none')
    searchPeople.mockRejectedValue(new Error('Gateway 503'))
    await type('zzz')
    expect(said()).toBe('people.failed')
  })

  it('brings the keys back with Escape and with an empty field', async () => {
    await render()
    await type('al')
    await act(async () => person()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })))
    expect(field().value).toBe('')
    expect(keys()).not.toBeNull()
    expect(document.activeElement).toBe(field())
    await type('al')
    await type('')
    expect(keys()).not.toBeNull()
  })
})
