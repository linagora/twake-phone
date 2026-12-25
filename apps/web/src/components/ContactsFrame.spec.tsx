// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '../i18n/useT.js'
import { ContactsFrame, numberToCall } from './ContactsFrame.js'

const { call, fill, me, phone, showAlert, theme } = vi.hoisted(() => ({ call: vi.fn(), fill: vi.fn(), me: { value: {} }, phone: { soundBlocked: false, unblockAudio: vi.fn() }, showAlert: vi.fn(), theme: { value: 'dark' } }))
vi.mock('../theme.js', () => ({ useTheme: () => ({ theme: theme.value }) }))
vi.mock('../gateway.js', () => ({ useGateway: () => ({ me: me.value }) }))
vi.mock('../softphone.js', () => ({ usePhone: () => ({ ...phone }) }))
vi.mock('../useCallNumber.js', () => ({ useCallNumber: () => ({ call, fill, can: (n: string) => /^\+?\d+$/.test(n) && n !== '101' }) }))
vi.mock('@linagora/twake-mui', async importOriginal => ({ ...(await importOriginal<object>()), useAlert: () => ({ showAlert }) }))

const URL = 'https://contacts.test/embed/phone'
const ORIGIN = 'https://contacts.test'
const extension = { kind: 'extension', value: '102' } as const
const work = { kind: 'public', value: '+33123456789' } as const
const callMessage = { type: 'twake-embed:call', name: 'Alice', numbers: [work, extension] }

describe('numberToCall', () => {
  const can = (n: string) => n !== '101'
  it('takes the extension first, then the first number that can be called', () => {
    expect(numberToCall([work, extension], can)).toBe('102')
    expect(numberToCall([work], can)).toBe('+33123456789')
    expect(numberToCall([{ kind: 'extension', value: '101' }, work], can)).toBe('+33123456789')
    expect(numberToCall([{ kind: 'extension', value: '101' }], can)).toBeUndefined()
  })
  it('never dials a short public number, which would ring a colleague', () => {
    expect(numberToCall([{ kind: 'public', value: '112' }], can)).toBeUndefined()
    expect(numberToCall([{ kind: 'public', value: '3631' }, work], can)).toBe('+33123456789')
    expect(numberToCall([{ kind: 'public', value: '01 23 45 67 89' }], can)).toBe('01 23 45 67 89')
  })
})

describe('ContactsFrame', () => {
  let root: Root
  let host: HTMLElement
  const render = () =>
    act(async () =>
      root.render(
        <I18nProvider>
          <ContactsFrame url={URL} />
        </I18nProvider>
      )
    )
  const clicked = (userActivation?: { isActive: boolean }) => Object.defineProperty(navigator, 'userActivation', { value: userActivation, configurable: true })
  const frame = () => host.querySelector('iframe')!
  const receive = (data: unknown, { origin = ORIGIN, source = frame().contentWindow }: { origin?: string; source?: Window | null } = {}) =>
    act(async () => void window.dispatchEvent(new MessageEvent('message', { data, origin, source })))

  beforeEach(async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    vi.clearAllMocks()
    clicked({ isActive: true })
    me.value = { extension: '101' }
    phone.soundBlocked = false
    theme.value = 'dark'
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
    await render()
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    clicked(undefined)
  })

  it('gives the page the theme of the app, and does not load it again when the theme changes', async () => {
    expect(frame().src).toBe(`${URL}?theme=dark`)
    theme.value = 'light'
    await render()
    expect(frame().src).toBe(`${URL}?theme=dark`)
  })

  it('greets the page when it says it is ready, at its origin only', async () => {
    const post = vi.spyOn(frame().contentWindow!, 'postMessage').mockImplementation(() => undefined)
    await receive({ type: 'twake-embed:ready' })
    expect(post).toHaveBeenCalledExactlyOnceWith({ type: 'twake-embed:hello' }, ORIGIN)
  })

  it('calls the extension of the contact clicked in the frame', async () => {
    await receive(callMessage)
    expect(call).toHaveBeenCalledExactlyOnceWith('102')
  })

  it('only fills the keypad when nobody clicked, or when the browser does not say', async () => {
    for (const activation of [{ isActive: false }, undefined]) {
      clicked(activation)
      await receive(callMessage)
    }
    expect(call).not.toHaveBeenCalled()
    expect(fill).toHaveBeenCalledTimes(2)
    expect(fill).toHaveBeenCalledWith('102')
  })

  it('takes a call neither from another origin, nor from another window, nor from the page that frames Phone', async () => {
    await receive(callMessage, { origin: 'https://evil.test' })
    await receive(callMessage, { source: window })
    await receive(callMessage, { source: null })
    expect(call).not.toHaveBeenCalled()
  })

  it('ignores a message that is not a call', async () => {
    await receive({ type: 'twake-embed:call', name: 'Alice', numbers: [] })
    await receive({ type: 'twakephone.dial', number: '102', id: '1' })
    expect(call).not.toHaveBeenCalled()
  })

  it('says so when none of the numbers can be called', async () => {
    await receive({ ...callMessage, numbers: [{ kind: 'extension', value: '101' }] })
    expect(call).not.toHaveBeenCalled()
    expect(showAlert).toHaveBeenCalledWith(expect.objectContaining({ severity: 'error' }))
  })

  it('plays the blocked sound on a click in the frame', async () => {
    const enterFrame = () => {
      frame().focus()
      window.dispatchEvent(new Event('blur'))
    }
    enterFrame()
    expect(phone.unblockAudio).not.toHaveBeenCalled()
    phone.soundBlocked = true
    await render()
    window.dispatchEvent(new Event('blur'))
    expect(phone.unblockAudio).toHaveBeenCalledOnce()
    host.appendChild(document.createElement('button')).focus()
    window.dispatchEvent(new Event('blur'))
    expect(phone.unblockAudio).toHaveBeenCalledOnce()
  })

  it('shows a member without an extension that they have no phone, and no contact to call', async () => {
    me.value = {}
    await render()
    expect(host.querySelector('iframe')).toBeNull()
    expect(host.querySelector('[role=status]')?.textContent).toBeTruthy()
  })
})
