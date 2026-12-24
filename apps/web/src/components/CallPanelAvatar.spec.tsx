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
const i18n = { t: (key: string) => key }
vi.mock('../i18n/useT.js', () => ({ useT: () => i18n }))

const ringing = (from: Partial<SoftCall>): SoftCall => {
  const call: Partial<SoftCall> = { id: 'call', direction: 'inbound', state: 'ringing', remoteNumber: '201', remoteName: 'Paul Dupont', ...from }
  return call as SoftCall
}

describe('CallPanel, the picture of the other person', () => {
  let root: Root
  let host: HTMLDivElement
  const render = (...calls: SoftCall[]) =>
    act(async () => {
      phone = { calls, lastEnded: null, tones: {}, rooms: {}, parties: {}, inviting: {}, awaiting: {} }
      root.render(
        <TwakeMuiThemeProvider mode="light">
          <CallPanel />
        </TwakeMuiThemeProvider>
      )
    })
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
