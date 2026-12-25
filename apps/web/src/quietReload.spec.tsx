// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { BarNewVersion } from './components/NewVersion.js'
import { MINUTE, SPREAD_MS } from './quietReload.js'

const { phone, renewNow, stream } = vi.hoisted(() => ({
  phone: { calls: [] as object[], lastEnded: null as object | null },
  renewNow: vi.fn(async () => true),
  stream: { opens: (): void => undefined }
}))
vi.mock('./softphone.js', () => ({ usePhone: () => phone }))
vi.mock('./auth/AuthProvider.js', () => ({ useAuth: () => ({ renewNow }) }))
const onConnected = (listener: () => void) => {
  stream.opens = listener
  return () => undefined
}
vi.mock('./gateway.js', () => ({ useGateway: () => ({ onConnected }) }))

describe('BarNewVersion', () => {
  let root: Root
  let served: string
  const reload = vi.fn()
  const asked = vi.fn(async () => Response.json({ build: served }))
  const mount = () => act(async () => root.render(<BarNewVersion running="old" reload={reload} />))
  const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)))
  const longest = MINUTE + SPREAD_MS

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.stubGlobal('fetch', asked)
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    // jsdom says it is Safari.
    vi.spyOn(navigator, 'vendor', 'get').mockReturnValue('Google Inc.')
    Object.assign(phone, { calls: [], lastEnded: null })
    served = 'new'
    renewNow.mockReset().mockResolvedValue(true)
    reload.mockReset()
    asked.mockClear()
    root = createRoot(document.createElement('div'))
    await mount()
  })
  afterEach(() => {
    act(() => root.unmount())
    sessionStorage.clear()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
    vi.useRealTimers()
  })

  it('reloads for a newer build once the event stream is back, after its own wait', async () => {
    stream.opens()
    await pass(MINUTE + SPREAD_MS / 2 - 1)
    expect(asked).not.toHaveBeenCalled()
    await pass(1)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('looks when the page is shown or hidden, once however often that happens', async () => {
    for (let i = 0; i < 5; i++) document.dispatchEvent(new Event('visibilitychange'))
    served = 'old'
    await pass(longest)
    expect(asked).toHaveBeenCalledTimes(1)
    expect(reload).not.toHaveBeenCalled()
  })

  it('asks nothing by itself', async () => {
    await pass(24 * 60 * MINUTE)
    expect(asked).not.toHaveBeenCalled()
  })

  it('waits for the end of a call, and of what is said about it', async () => {
    phone.calls = [{ id: '1' }]
    await mount()
    stream.opens()
    await pass(longest)
    Object.assign(phone, { calls: [], lastEnded: { id: '1' } })
    await mount()
    await pass(MINUTE)
    expect(renewNow).not.toHaveBeenCalled()
    expect(reload).not.toHaveBeenCalled()
    phone.lastEnded = null
    await mount()
    await pass(MINUTE)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('stays when a call comes while the sign-in is renewed', async () => {
    let renewed = (_: boolean): void => undefined
    renewNow.mockReturnValue(new Promise(resolve => (renewed = resolve)))
    stream.opens()
    await pass(longest)
    expect(renewNow).toHaveBeenCalledTimes(1)
    phone.calls = [{ id: '1' }]
    await mount()
    await act(async () => renewed(true))
    expect(reload).not.toHaveBeenCalled()
  })

  it('stays when only the person could sign in again, and tries again at the next occasion only', async () => {
    renewNow.mockResolvedValue(false)
    stream.opens()
    await pass(60 * MINUTE)
    expect(renewNow).toHaveBeenCalledTimes(1)
    expect(reload).not.toHaveBeenCalled()
    renewNow.mockResolvedValue(true)
    stream.opens()
    await pass(longest)
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it('reloads once for a build, even when the page it gets is still the old one', async () => {
    stream.opens()
    await pass(longest)
    stream.opens()
    await pass(longest)
    expect(reload).toHaveBeenCalledTimes(1)
    served = 'newer'
    stream.opens()
    await pass(longest)
    expect(reload).toHaveBeenCalledTimes(2)
  })

  it('never reloads by itself in Safari', async () => {
    vi.spyOn(navigator, 'vendor', 'get').mockReturnValue('Apple Computer, Inc.')
    act(() => root.unmount())
    root = createRoot(document.createElement('div'))
    stream.opens = () => undefined
    await mount()
    stream.opens()
    await pass(longest)
    expect(asked).not.toHaveBeenCalled()
  })
})
