// @vitest-environment jsdom
import { AlertProvider, TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { HistoryItem } from '@twake/telephony-client'
import type { useGateway } from '../gateway.js'
import type { usePhone } from '../softphone.js'
import { byDay, dayLabel, Recents } from './Recents.js'

type Gateway = ReturnType<typeof useGateway>
let gateway: Pick<Gateway, 'client' | 'me' | 'onEvent' | 'onConnected'>
let phone: Pick<ReturnType<typeof usePhone>, 'state' | 'calls' | 'call'>
const navigate = vi.fn()
vi.mock('../gateway.js', () => ({ useGateway: () => gateway }))
vi.mock('../softphone.js', () => ({ usePhone: () => phone }))
vi.mock('react-router-dom', async () => ({ ...(await vi.importActual('react-router-dom')), useNavigate: () => navigate }))
const i18n = { lang: 'fr', t: (key: string, vars?: Record<string, string>) => (vars ? `${key} ${Object.values(vars).join(' | ')}` : key) }
vi.mock('../i18n/useT.js', () => ({ useT: () => i18n }))

const now = new Date('2026-10-26T15:00:00')
const item = (id: string, remoteNumber: string, extra: Partial<HistoryItem> = {}): HistoryItem =>
  ({ id, remoteNumber, direction: 'outbound', startedAt: '2026-10-26T14:12:07', ...extra }) as HistoryItem

describe('the days of the Récents', () => {
  const t = (k: string) => k
  it('says today, yesterday, then the date', () => {
    expect(dayLabel('2026-10-26T08:00:00', now, 'fr', t)).toBe('recents.today')
    expect(dayLabel('2026-10-25T23:59:00', now, 'fr', t)).toBe('recents.yesterday')
    expect(dayLabel('2026-10-20T10:00:00', now, 'fr', t)).toMatch(/20 octobre 2026/)
    // A call a few seconds ahead of this clock is today; a time in UTC is placed in the local day.
    expect(dayLabel('2026-10-26T15:00:30', now, 'fr', t)).toBe('recents.today')
    const lateUtc = new Date(Date.UTC(2026, 9, 25, 23, 30))
    expect(dayLabel(lateUtc.toISOString(), now, 'fr', t)).toBe(lateUtc.getDate() === 26 ? 'recents.today' : 'recents.yesterday')
  })
  it('keeps the order and puts the calls of a day together', () => {
    const items = [{ startedAt: 'a1' }, { startedAt: 'a2' }, { startedAt: 'b1' }]
    expect(byDay(items, iso => iso[0]!).map(g => [g.label, g.items.length])).toEqual([
      ['a', 2],
      ['b', 1]
    ])
  })
})

describe('the Récents page', () => {
  let root: Root
  let host: HTMLDivElement
  let actEnvironment: unknown
  const call = vi.fn(async (_target: string) => undefined)
  const rows = () => [...host.querySelectorAll('[data-testid="recents"] [role="button"]')] as HTMLElement[]
  const button = (name: RegExp) => [...host.querySelectorAll('button')].find(b => name.test(b.getAttribute('aria-label') ?? b.textContent ?? ''))

  let reconnect: () => void
  /** The stream comes back: the history is read again, and answers this. */
  const readAgain = async (answer: () => Promise<{ items: HistoryItem[] }>) => {
    gateway.client.getHistory = answer
    await act(async () => reconnect())
    await act(() => vi.advanceTimersByTimeAsync(0))
  }

  const render = async (items: HistoryItem[], getHistory: () => Promise<{ items: HistoryItem[] }> = async () => ({ items })) => {
    gateway = {
      client: { getHistory } as unknown as Gateway['client'],
      me: { extension: '101' } as Gateway['me'],
      onEvent: () => () => undefined,
      onConnected: listener => {
        reconnect = listener
        void Promise.resolve().then(listener)
        return () => undefined
      }
    }
    await act(async () =>
      root.render(
        <TwakeMuiThemeProvider>
          <MemoryRouter>
            <AlertProvider>
              <Recents />
            </AlertProvider>
          </MemoryRouter>
        </TwakeMuiThemeProvider>
      )
    )
    await act(() => vi.advanceTimersByTimeAsync(0))
  }

  beforeEach(() => {
    actEnvironment = (globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    vi.useFakeTimers({ now, toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    call.mockReset()
    navigate.mockReset()
    phone = { state: 'registered', calls: [], call } as unknown as typeof phone
    host = document.createElement('div')
    document.body.append(host)
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: unknown }).IS_REACT_ACT_ENVIRONMENT = actEnvironment
  })

  it('makes each row call back, but a hidden number and one\'s own conference, named by who, what and when', async () => {
    await render([item('a', '103'), item('b', 'anonymous', { direction: 'inbound' }), item('c', '101', { conference: true }), item('d', '104', { conference: true })])
    expect(rows().map(r => r.getAttribute('aria-label')?.split(' | ').slice(0, 2).join(' | '))).toEqual(['recents.callBack 103 | recents.outbound', 'recents.callBack 104 | recents.conference'])
    // Nothing to copy of a hidden number or of one's own conference.
    expect([...host.querySelectorAll('button')].filter(b => b.getAttribute('aria-label')?.startsWith('actions.copyNumberWhen')).map(b => b.getAttribute('aria-label')?.split(' | ')[0])).toEqual([
      'actions.copyNumberWhen 103',
      'actions.copyNumberWhen 104'
    ])
    // The phone of every row, after « copy »; none either for those two.
    const icons = [...host.querySelectorAll('li')].map(li => [...li.querySelectorAll('button')].map(b => b.getAttribute('aria-label')?.split(' ')[0]))
    expect(icons).toEqual([['actions.copyNumberWhen', 'actions.callNumberWhen'], [], [], ['actions.copyNumberWhen', 'actions.callNumberWhen']])
  })

  it('shows the name of a colleague with their number, and never on a hidden number or one\'s own conference', async () => {
    await render([item('a', '103', { remoteName: 'Bob Durand' }), item('b', '104'), item('c', 'anonymous', { remoteName: 'X', remoteEmail: 'x@example.com', remoteAvatarUrl: 'https://example.com/x.png' }), item('d', '101', { conference: true, remoteName: 'Alice Martin' })])
    expect([...host.querySelectorAll('[data-testid="recent-number"]')].map(n => n.textContent)).toEqual(['Bob Durand', '104', 'call.hiddenNumber', 'recents.conferenceMine'])
    expect([...host.querySelectorAll('[data-testid="recent-extension"]')].map(n => n.textContent)).toEqual(['103'])
    // Initials for a person with a name, a phone for a number alone; nothing tells who hides their number.
    expect([...host.querySelectorAll('.MuiAvatar-root')].map(n => n.textContent)).toEqual(['BD', '', '', ''])
    expect(host.querySelector('.MuiAvatar-root img')).toBeNull()
    expect(rows()[0]!.getAttribute('aria-label')).toMatch(/^recents\.callBack Bob Durand \(103\) \| /)
    await act(async () => rows()[0]!.click())
    expect(call).toHaveBeenCalledWith('103')
  })

  it('never cuts who called, their number nor what became of the call', async () => {
    await render([item('a', '103', { remoteName: 'Bob Durand', forwardedToFallback: true }), item('b', 'anonymous')])
    expect(host.querySelector('.MuiListItemText-secondary')!.textContent).toBe('recents.outbound · 103 · recents.forwardedToFallback')
    expect(host.querySelectorAll('.MuiListItemText-root .MuiTypography-noWrap')).toHaveLength(0)
  })

  it('calls by the phone of the row too', async () => {
    await render([item('a', '103')])
    await act(async () => button(/^actions\.callNumberWhen 103 /)!.click())
    expect(call).toHaveBeenCalledWith('103')
  })

  it('says which group a call came through, in the row and in its name', async () => {
    await render([item('a', '103', { remoteName: 'Bob Durand', direction: 'inbound', missed: true, group: { number: '200', name: 'Accueil' } }), item('b', '104', { direction: 'inbound', group: { number: '200' } })])
    expect([...host.querySelectorAll('.MuiListItemText-secondary')].map(n => n.textContent)).toEqual(['recents.missed · 103 · call.forGroup Accueil (200)', 'recents.inbound · call.forGroup 200'])
    expect(rows()[0]!.getAttribute('aria-label')).toMatch(/^recents\.callBack Bob Durand \(103\) \| recents\.missed, call\.forGroup Accueil \(200\) \| /)
  })

  it('calls from the browser when the softphone is registered and free, else fills the keypad in', async () => {
    await render([item('a', '103')])
    await act(async () => rows()[0]!.click())
    expect(call).toHaveBeenCalledWith('103')
    expect(navigate).not.toHaveBeenCalled()
    phone = { state: 'registered', calls: [{}], call } as unknown as typeof phone
    await render([item('a', '103')])
    await act(async () => rows()[0]!.click())
    expect(call).toHaveBeenCalledTimes(1)
    expect(navigate).toHaveBeenCalledWith('/?number=103')
  })

  it('groups the calls by day, and shows only the missed ones when asked', async () => {
    await render([item('a', '103'), item('b', '104', { missed: true, direction: 'inbound', startedAt: '2026-10-25T09:00:00' })])
    expect([...host.querySelectorAll('h2')].map(h => h.textContent)).toEqual(['recents.today', 'recents.yesterday'])
    await act(async () => button(/^recents\.missedFilter$/)!.click())
    expect([...host.querySelectorAll('[data-testid="recent-number"]')].map(n => n.textContent)).toEqual(['104'])
    expect([...host.querySelectorAll('h2')].map(h => h.textContent)).toEqual(['recents.yesterday'])
  })

  it('says it is loading once the answer takes a while, in a region that was there before', async () => {
    let answer = (_: { items: HistoryItem[] }) => {}
    await render([], () => new Promise(resolve => (answer = resolve)))
    const region = host.querySelector('[role="status"]')
    expect(region?.textContent).toBe('')
    await act(() => vi.advanceTimersByTimeAsync(500))
    expect(host.querySelector('[role="status"]')).toBe(region)
    expect(region?.textContent).toBe('app.loading')
    await act(async () => answer({ items: [item('a', '103')] }))
    expect(rows()).toHaveLength(1)
    expect(host.textContent).not.toContain('app.loading')
  })

  it('keeps the calls on screen through an outage, says they may be out of date, until the next good read', async () => {
    await render([item('a', '103')])
    await readAgain(() => Promise.reject(Object.assign(new Error('Gateway 503 on /history'), { status: 503 })))
    expect(rows()).toHaveLength(1)
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('error.outOfDate')
    await readAgain(async () => ({ items: [item('b', '104'), item('a', '103')] }))
    expect(rows()).toHaveLength(2)
    expect(host.querySelector('[role="alert"]')).toBeNull()
  })

  it('shows no calls any more once the history is refused', async () => {
    await render([item('a', '103')])
    await readAgain(() => Promise.reject(Object.assign(new Error('Gateway 403 on /history'), { status: 403 })))
    expect(rows()).toHaveLength(0)
    expect(host.querySelector('[role="alert"]')!.textContent).toContain('recents.error')
  })

  it('says when no call was missed', async () => {
    await render([item('a', '103')])
    await act(async () => button(/^recents\.missedFilter$/)!.click())
    expect(host.textContent).toContain('recents.noMissed')
  })
})
