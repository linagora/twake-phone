// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ForwardingSettings } from './CallRulesSettings.js'

const getCapabilities = vi.fn<() => Promise<{ forwarding?: boolean }>>()
const getForwarding = vi.fn<() => Promise<object>>()
let connected: () => void
const onConnected = (listener: () => void) => {
  connected = listener
  return () => undefined
}
const gateway: { client: object; me: { extension: string; phone?: 'suspended' }; onConnected: typeof onConnected } = { client: { getCapabilities, getForwarding }, me: { extension: '101' }, onConnected }
vi.mock('../gateway.js', () => ({ useGateway: () => gateway }))
const i18n = { t: (key: string) => key }
vi.mock('../i18n/useT.js', () => ({ useT: () => i18n }))

const failure = (status: number) => Object.assign(new Error(`Gateway ${status} on /me/forwarding`), { status })

describe('the forwarding of calls in the settings', () => {
  let root: Root
  let host: HTMLDivElement
  const field = () => host.querySelector<HTMLInputElement>('#forward-always')
  const alert = () => host.querySelector('[role="alert"]')?.textContent
  const typeAlways = (text: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field(), text)
      field()!.dispatchEvent(new Event('input', { bubbles: true }))
    })
  const render = async () => {
    await act(async () =>
      root.render(
        <TwakeMuiThemeProvider>
          <ForwardingSettings />
        </TwakeMuiThemeProvider>
      )
    )
    await act(() => vi.advanceTimersByTimeAsync(0))
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.useFakeTimers()
    gateway.me = { extension: '101' }
    getCapabilities.mockReset().mockResolvedValue({ forwarding: true })
    getForwarding.mockReset().mockResolvedValue({ always: '102' })
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  it('shows the form by itself once the Gateway answers after an outage, without the error', async () => {
    getForwarding.mockRejectedValueOnce(failure(503))
    await render()
    expect([field(), alert()]).toEqual([null, 'settings.forwardingLoadError'])
    await act(() => vi.advanceTimersByTimeAsync(60_000))
    expect([field()?.value, alert()]).toEqual(['102', undefined])
  })

  it('leaves what is being typed when the stream comes back', async () => {
    await render()
    await typeAlways('104')
    await act(async () => connected())
    await act(() => vi.advanceTimersByTimeAsync(0))
    expect(field()?.value).toBe('104')
    expect(getForwarding).toHaveBeenCalledTimes(1)
  })

  it('shows the form once the organisation is no longer suspended', async () => {
    getCapabilities.mockRejectedValueOnce(failure(404))
    gateway.me = { extension: '101', phone: 'suspended' }
    await render()
    expect(host.textContent).toBe('')
    gateway.me = { extension: '101' }
    await render()
    expect(field()?.value).toBe('102')
  })

  it('keeps the form and what is being typed through a suspension', async () => {
    await render()
    await typeAlways('104')
    gateway.me = { extension: '101', phone: 'suspended' }
    await render()
    expect([field()?.value, getForwarding.mock.calls.length]).toEqual(['104', 1])
    gateway.me = { extension: '101' }
    getForwarding.mockRejectedValueOnce(failure(503))
    await render()
    expect([field()?.value, alert()]).toEqual(['104', undefined])
  })

  it('shows nothing where calls are not forwarded, or without a telephony platform', async () => {
    getCapabilities.mockResolvedValue({})
    await render()
    expect(host.textContent).toBe('')
    getCapabilities.mockRejectedValue(failure(404))
    act(() => root.unmount())
    root = createRoot(host)
    await render()
    expect(host.textContent).toBe('')
  })
})
