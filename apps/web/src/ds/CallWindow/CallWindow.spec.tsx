// @vitest-environment jsdom
import { TwakeMuiThemeProvider } from '@linagora/twake-mui'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CallWindow, CallWindowDockContext, type CallWindowDock } from './CallWindow.js'

const labels = { move: 'Move', expand: 'Expand', reduce: 'Reduce' }

describe('CallWindow', () => {
  let host: HTMLDivElement
  let root: Root
  const render = (quiet = false) =>
    act(() =>
      root.render(
        <TwakeMuiThemeProvider mode="light">
          <CallWindow title="Call" labels={labels} quiet={quiet}>
            in progress
          </CallWindow>
        </TwakeMuiThemeProvider>
      )
    )
  const frame = () => host.querySelector<HTMLElement>('[data-testid="call-window"]')!
  const button = (name: string) => host.querySelector<HTMLElement>(`[aria-label="${name}"]`)
  const key = (el: EventTarget, name: string) => act(() => void el.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })))
  const corner = () => [frame().style.right, frame().style.bottom]

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    localStorage.clear()
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.unstubAllGlobals()
  })

  it('moves with the arrow keys, and opens where it was left', () => {
    render()
    expect(corner()).toEqual(['24px', '24px'])
    key(button('Move')!, 'ArrowLeft')
    key(button('Move')!, 'ArrowUp')
    expect(corner()).toEqual(['48px', '48px'])
    act(() => root.unmount())
    root = createRoot(host)
    render()
    expect(corner()).toEqual(['48px', '48px'])
  })

  it('is brought back on screen while it is too tall, then returns to the place chosen', () => {
    let height = 300
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width: 360, height }) as DOMRect)
    const resize = (to: number) => {
      height = to
      act(() => void window.dispatchEvent(new Event('resize')))
    }
    localStorage.setItem('twakephone.callWindow', '{"right":24,"bottom":400}')
    vi.stubGlobal('innerHeight', 848)
    render()
    expect(corner()).toEqual(['24px', '400px'])
    resize(600)
    expect(corner()).toEqual(['24px', '200px'])
    resize(300)
    expect(corner()).toEqual(['24px', '400px'])
    expect(localStorage.getItem('twakephone.callWindow')).toBe('{"right":24,"bottom":400}')
    vi.restoreAllMocks()
  })

  it('once the calls are over, leaves the page to the person, even when it was as large as the page', () => {
    render()
    act(() => button('Expand')!.click())
    render(true)
    expect(host.querySelectorAll('button, [role="button"]')).toHaveLength(0)
    expect(getComputedStyle(frame()).pointerEvents).toBe('none')
    expect(corner()).toEqual(['24px', '24px'])
  })

  it('takes the whole page, without a handle to move it, until Escape', () => {
    render()
    act(() => button('Expand')!.click())
    expect(button('Move')).toBeNull()
    expect(corner()).toEqual(['', ''])
    key(window, 'Escape')
    expect(button('Move')).not.toBeNull()
    expect(corner()).toEqual(['24px', '24px'])
  })

  it('docked in a frame of its own, fills it, and tells its height and its moves rather than moving', () => {
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(() => ({ width: 360, height: 211.4 }) as DOMRect)
    HTMLElement.prototype.setPointerCapture = vi.fn()
    const onSize = vi.fn()
    const onMove = vi.fn()
    const dock: CallWindowDock = { onSize, onMove }
    act(() =>
      root.render(
        <TwakeMuiThemeProvider mode="light">
          <CallWindowDockContext.Provider value={dock}>
            <CallWindow title="Call" labels={labels}>
              in progress
            </CallWindow>
          </CallWindowDockContext.Provider>
        </TwakeMuiThemeProvider>
      )
    )
    expect(onSize).toHaveBeenLastCalledWith(212)
    expect(getComputedStyle(frame()).position).toBe('static')
    expect(corner()).toEqual(['', ''])
    expect(button('Expand')).toBeNull()

    key(button('Move')!, 'ArrowLeft')
    expect(onMove).toHaveBeenLastCalledWith(-24, expect.closeTo(0))
    expect(localStorage.getItem('twakephone.callWindow')).toBeNull()

    const pointer = (type: string, screenX: number, screenY: number) =>
      act(() => void button('Move')!.dispatchEvent(Object.assign(new MouseEvent(type, { bubbles: true, button: 0, screenX, screenY }), { pointerId: 1 })))
    pointer('pointerdown', 100, 100)
    pointer('pointermove', 130, 90)
    pointer('pointermove', 135, 90)
    expect(onMove.mock.calls.slice(1)).toEqual([[30, -10], [5, 0]])

    act(() => root.unmount())
    root = createRoot(host)
    expect(onSize).toHaveBeenLastCalledWith(0)
    vi.restoreAllMocks()
  })
})
