// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SoftCall } from '@twake/softphone'
import type { Person } from '@twake/telephony-client'
import { CallPanel } from './CallPanel.js'

const PICTURE = 'https://paul.workplace.test/public/avatar?fallback=404'
const paul: Person = { name: 'Paul Dupont', email: 'paul@acme.test', extension: '201', avatarUrl: PICTURE }

const findColleague = vi.fn<(number: string) => Promise<Person | undefined>>()
const gateway = { client: { findColleague }, me: { extension: '101' } }
let phone: object
vi.mock('../gateway.js', () => ({ useGateway: () => gateway }))
vi.mock('../softphone.js', () => ({ usePhone: () => phone }))
const i18n = { t: (key: string, vars?: { who?: string; from?: string }) => [key, vars?.who, vars?.from].filter(Boolean).join(' ') }
vi.mock('../i18n/useT.js', () => ({ useT: () => i18n }))

const ringing = (from: Partial<SoftCall>): SoftCall => {
  const call: Partial<SoftCall> = { id: 'call', direction: 'inbound', state: 'ringing', remoteNumber: '201', remoteName: 'Paul Dupont', ...from }
  return call as SoftCall
}

describe('CallPanel, the picture of the other person', () => {
  let root: Root
  let host: HTMLDivElement
  const draw = () =>
    act(async () =>
      root.render(
        <TwakeMuiThemeProvider mode="light">
          <CallPanel />
        </TwakeMuiThemeProvider>
      )
    )
  const render = (...calls: SoftCall[]) => {
    phone = { calls, lastEnded: null, tones: {}, rooms: {}, parties: {}, inviting: {}, groups: {}, awaiting: {} }
    return draw()
  }
  const avatar = () => host.querySelector<HTMLElement>('.MuiAvatar-root')!
  const picture = () => avatar().querySelector('img')?.getAttribute('src')

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    findColleague.mockReset().mockImplementation(async number => (number === '201' ? paul : undefined))
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  })

  it('shows the picture of a colleague, asked once while the call goes on', async () => {
    await render(ringing({}))
    await render(ringing({}))
    expect(picture()).toBe(PICTURE)
    expect(avatar().getAttribute('aria-hidden')).toBe('true')
    expect(findColleague.mock.calls).toEqual([['201']])
  })

  it('names the colleague called, whose name the SIP server does not say', async () => {
    await render(ringing({ direction: 'outbound', remoteName: '' }))
    expect([picture(), host.textContent]).toEqual([PICTURE, expect.stringContaining('Paul Dupont')])
  })

  it('says how the call ended with the name its window had, at once', async () => {
    const call = ringing({ direction: 'outbound', remoteName: '' })
    await render(call)
    findColleague.mockReturnValue(new Promise(() => undefined))
    phone = { ...phone, calls: [], lastEnded: { ...call, state: 'ended', endReason: 'rejected' } }
    await draw()
    expect(host.querySelector('[data-testid="call-status"]')?.textContent).toBe('call.endedRejected Paul Dupont (201)')
  })

  it.each([
    ['cancelled', 'call.endedMissed'],
    ['answered-elsewhere', 'call.endedAnsweredElsewhere'],
    ['declined-elsewhere', 'call.endedDeclinedElsewhere'],
    ['rejected', 'call.endedDeclinedElsewhere']
  ] as const)('says of a ringing call that ended (%s): %s', async (endReason, said) => {
    phone = { calls: [], lastEnded: ringing({ state: 'ended', endReason }), tones: {} }
    await draw()
    expect(host.querySelector('[data-testid="call-status"]')?.textContent).toBe(`${said} Paul Dupont (201)`)
  })

  const OTHER_PHONE = 'call.endedRefusedEmergency 112'
  const NO_NAME = { direction: 'outbound', remoteName: '' } as const
  it.each<[string, Partial<SoftCall>, string]>([
    ['the organisation has lost the phone', { endReason: 'refused', endRefusal: 'not-served' }, OTHER_PHONE],
    ['its account is no longer accepted', { endReason: 'failed' }, OTHER_PHONE],
    ['a SIP server that does not say why', { endReason: 'rejected' }, OTHER_PHONE],
    ['cancelled by the person', { endReason: 'cancelled' }, 'call.endedCancelled 112'],
    ['cut once answered', { endReason: 'failed', connectedAt: new Date() }, 'call.endedFailed 112'],
    ['another number, the organisation has lost the phone', { endReason: 'refused', endRefusal: 'not-served', remoteNumber: '102' }, 'call.endedRefusedNotServed 102'],
    ['the SIP server takes no more calls', { endReason: 'refused', endRefusal: 'overloaded' }, OTHER_PHONE],
    ['another number, the SIP server takes no more calls', { endReason: 'refused', endRefusal: 'overloaded', remoteNumber: '102' }, 'call.endedRefusedOverloaded 102']
  ])('tells to call an emergency number from another phone when the call does not get through: %s', async (_what, end, said) => {
    phone = { calls: [], lastEnded: ringing({ ...NO_NAME, state: 'ended', remoteNumber: '112', ...end }), tones: {} }
    await draw()
    expect(host.querySelector('[data-testid="call-status"]')?.textContent).toBe(said)
  })

  it('keeps the call that waits for a consultation to one line, without controls, and names it in the transfer', async () => {
    const waiting = ringing({ id: 'first', direction: 'outbound', state: 'held', remoteName: '' })
    const consultation = ringing({ id: 'second', direction: 'outbound', state: 'connected', remoteNumber: '202', remoteName: 'Jean Petit', consultationOf: 'first' })
    await render(waiting, consultation)
    const [first, second] = host.querySelectorAll('section')
    expect(first!.textContent).toContain('call.held Paul Dupont (201)')
    expect(first!.querySelectorAll('button')).toHaveLength(0)
    expect(second!.textContent).toContain('call.transferComplete Paul Dupont (201)')
    expect(second!.querySelector('[aria-label="call.hangup"]')).not.toBeNull()
    await render(waiting)
    expect(host.querySelector('[aria-label="call.hangup"]')).not.toBeNull()
  })

  it('breaks a long name without a space wherever it shows, rather than letting it out of the window', async () => {
    const name = 'A'.repeat(60)
    const wraps = () => {
      const texts = [...host.querySelectorAll('p, button')].filter(el => !el.closest('.u-visuallyhidden') && el.textContent.includes(name))
      return texts.map(el => el.closest<HTMLElement>('[style*="overflow-wrap: anywhere"]') !== null)
    }
    await render(ringing({ remoteName: name }))
    expect(wraps()).toEqual([true])
    const waiting = ringing({ id: 'first', direction: 'outbound', state: 'held', remoteName: name })
    await render(waiting, ringing({ id: 'second', direction: 'outbound', state: 'connected', remoteNumber: '202', remoteName: name, consultationOf: 'first' }))
    expect(wraps()).toEqual([true, true, true])
    await render(ringing({ state: 'connected', room: 'conference', remoteName: name }))
    expect(wraps()).toEqual([true])
    phone = { ...phone, calls: [], lastEnded: ringing({ state: 'ended', endReason: 'rejected', remoteName: name }) }
    await draw()
    expect(wraps()).toEqual([true])
  })

  it('shows the initials when nobody has the number, or the Gateway does not answer', async () => {
    await render(ringing({ remoteNumber: '+33612345678', remoteName: 'Anne Roux' }))
    expect([picture(), avatar().textContent]).toEqual([undefined, 'AR'])
    findColleague.mockRejectedValue(new Error('429'))
    await render(ringing({ remoteNumber: '202', remoteName: 'Jean Petit' }))
    expect([picture(), avatar().textContent]).toEqual([undefined, 'JP'])
  })

  it.each([
    ['number', { remoteNumber: 'anonymous', remoteName: '' }],
    ['name', { remoteNumber: '201', remoteName: 'Anonymous' }]
  ])('asks nothing of a caller who hides their %s, and shows a phone', async (_what, from) => {
    await render(ringing(from))
    expect(findColleague).not.toHaveBeenCalled()
    expect([picture(), avatar().textContent]).toEqual([undefined, ''])
  })

  it('never keeps the picture of the person before, once the call is with someone else', async () => {
    await render(ringing({}))
    let answer: (person: undefined) => void = () => undefined
    findColleague.mockReturnValue(new Promise(resolve => (answer = resolve)))
    await render(ringing({ remoteNumber: '202', remoteName: 'Jean Petit' }))
    expect([picture(), avatar().textContent]).toEqual([undefined, 'JP'])
    await act(async () => answer(undefined))
    expect(picture()).toBeUndefined()
  })
})
