// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SoftCall } from '@twake/softphone'
import { CALLS_MESSAGE, COMMAND_MESSAGE, DIAL_ACK, DIAL_MESSAGE, ParentCalls, ParentDial } from './embedded.js'

let calls: SoftCall[] = []
vi.mock('./softphone.js', () => ({ usePhone: () => ({ calls }) }))

const ORIGIN = 'https://wp.test'
// jsdom: the parent of the page is the page itself; framed once `self` is not `top`.
const from = (data: unknown) => window.dispatchEvent(new MessageEvent('message', { data, origin: ORIGIN, source: window }))

describe('ParentCalls, the orders of the Workplace widget (ADR 0034)', () => {
  afterEach(() => {
    Object.assign(window, { self: window })
    vi.restoreAllMocks()
    calls = []
  })

  it('answers a ringing call once, ignores an answer to a call no longer ringing, and says no call once gone', async () => {
    Object.assign(window, { self: {} })
    const post = vi.spyOn(window, 'postMessage').mockImplementation(message => message === 'requestParentOrigin' && setTimeout(() => from('answerParentOrigin')))
    // An answer that waits (the microphone asked in the background).
    const ringing = { id: 'r1', direction: 'inbound', state: 'ringing', remoteNumber: '102', answer: vi.fn(() => new Promise(() => undefined)), reject: vi.fn(async () => undefined) }
    const connected = { id: 'c1', direction: 'inbound', state: 'connected', remoteNumber: '103', answer: vi.fn(async () => undefined), reject: vi.fn(async () => undefined) }
    calls = [ringing, connected] as unknown as SoftCall[]
    const root = createRoot(document.createElement('div'))
    await act(async () => root.render(<ParentCalls workplaceApps={['https://*.test']} />))
    await act(() => new Promise(r => setTimeout(r, 20)))
    expect(post).toHaveBeenCalledWith({ type: CALLS_MESSAGE, calls: expect.arrayContaining([expect.objectContaining({ id: 'r1', state: 'ringing' })]) }, ORIGIN)
    from({ type: COMMAND_MESSAGE, callId: 'r1', action: 'answer' })
    from({ type: COMMAND_MESSAGE, callId: 'r1', action: 'answer' })
    from({ type: COMMAND_MESSAGE, callId: 'c1', action: 'answer' })
    from({ type: COMMAND_MESSAGE, callId: 'c1', action: 'reject' })
    expect(ringing.answer).toHaveBeenCalledTimes(1)
    // Declining while the answer waits still goes.
    from({ type: COMMAND_MESSAGE, callId: 'r1', action: 'reject' })
    expect(ringing.reject).toHaveBeenCalledTimes(1)
    expect(connected.answer).not.toHaveBeenCalled()
    expect(connected.reject).not.toHaveBeenCalled()
    act(() => root.unmount())
    expect(post).toHaveBeenLastCalledWith({ type: CALLS_MESSAGE, calls: [] }, ORIGIN)
  })

  it.each([
    ['is not the Workplace app', ['https://*-phone.test']],
    ['frames the app when the deployment names no Workplace app', undefined]
  ])('tells nothing to a page that %s, and takes no order from it', async (_, apps) => {
    Object.assign(window, { self: {} })
    const post = vi.spyOn(window, 'postMessage').mockImplementation(message => message === 'requestParentOrigin' && setTimeout(() => from('answerParentOrigin')))
    const ringing = { id: 'r1', direction: 'inbound', state: 'ringing', remoteNumber: '102', answer: vi.fn(async () => undefined) }
    calls = [ringing] as unknown as SoftCall[]
    const root = createRoot(document.createElement('div'))
    await act(async () => root.render(<ParentCalls workplaceApps={apps} />))
    await act(() => new Promise(r => setTimeout(r, 20)))
    from({ type: COMMAND_MESSAGE, callId: 'r1', action: 'answer' })
    expect(ringing.answer).not.toHaveBeenCalled()
    act(() => root.unmount())
    expect(post.mock.calls.map(([message]) => message)).toEqual(['requestParentOrigin'])
  })
})

describe('ParentDial, the numbers the Workplace app hands over', () => {
  afterEach(() => {
    Object.assign(window, { self: window })
    vi.restoreAllMocks()
  })

  it('takes a number from the Workplace app, and none from another page', async () => {
    Object.assign(window, { self: {} })
    const post = vi.spyOn(window, 'postMessage').mockImplementation(() => undefined)
    const host = document.createElement('div')
    const Where = () => <>{useLocation().search}</>
    const root = createRoot(host)
    const show = (workplaceApps: string[]) =>
      act(async () =>
        root.render(
          <MemoryRouter>
            <ParentDial workplaceApps={workplaceApps} />
            <Where />
          </MemoryRouter>
        )
      )
    const dial = () => act(async () => void from({ type: DIAL_MESSAGE, number: '102', id: 'd1' }))
    await show(['https://*-phone.test'])
    await dial()
    expect(host.textContent).toBe('')
    expect(post).not.toHaveBeenCalled()
    await show(['https://wp.test'])
    await dial()
    expect(host.textContent).toBe('?dial=102')
    expect(post).toHaveBeenCalledWith({ type: DIAL_ACK, id: 'd1' }, ORIGIN)
    act(() => root.unmount())
  })
})
