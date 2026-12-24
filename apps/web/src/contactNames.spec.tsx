// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ContactNamesProvider, RELOAD_AFTER_MS, useContactNames } from './contactNames.js'

const URL = 'https://contacts.test/embed/phone'
const ORIGIN = 'https://contacts.test'
const MOBILE = '+33612345678'

const Names = ({ numbers }: { numbers: string[] }) => {
  const contactName = useContactNames(numbers)
  return <p>{numbers.map(n => contactName(n) ?? '-').join(' ')}</p>
}

describe('the names Twake Contacts gives', () => {
  let root: Root
  let host: HTMLElement
  let post: ReturnType<typeof vi.fn>
  const frame = () => host.querySelector('iframe')
  const text = () => host.querySelector('p')!.textContent
  const render = (numbers: string[], url: string | undefined = URL) =>
    act(async () => {
      root.render(
        <ContactNamesProvider url={url}>
          <Names numbers={numbers} />
        </ContactNamesProvider>
      )
    })
  const receive = (data: unknown, { origin = ORIGIN, source = frame()?.contentWindow ?? null }: { origin?: string; source?: Window | null } = {}) =>
    act(async () => void window.dispatchEvent(new MessageEvent('message', { data, origin, source })))
  const ready = async () => {
    vi.spyOn(frame()!.contentWindow!, 'postMessage').mockImplementation(post as never)
    await receive({ type: 'twake-embed:ready' })
  }
  const asked = () => post.mock.calls.map(([message]) => message as { type: string; id: string; number: string }).filter(m => m.type === 'twake-embed:lookup')
  const answer = (number: string, name: string | null, from?: Parameters<typeof receive>[1]) => {
    const { id } = asked().find(m => m.number === number)!
    return receive({ type: 'twake-embed:lookup-done', id, name }, from)
  }

  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    post = vi.fn()
    host = document.body.appendChild(document.createElement('div'))
    root = createRoot(host)
  })
  afterEach(() => {
    act(() => root.unmount())
    host.remove()
    vi.restoreAllMocks()
  })

  it('loads the page of Contacts out of sight, for the first outside number only', async () => {
    await render(['101', 'anonymous', ''])
    expect(frame()).toBeNull()
    await render([MOBILE])
    expect(frame()!.src).toBe(URL)
    expect(frame()!.hidden).toBe(true)
  })

  it('asks once the page is ready, at its origin, and gives the name when it comes', async () => {
    await render([MOBILE])
    expect(text()).toBe('-')
    await ready()
    expect(post.mock.calls).toEqual([
      [{ type: 'twake-embed:hello' }, ORIGIN],
      [expect.objectContaining({ type: 'twake-embed:lookup', number: MOBILE }), ORIGIN]
    ])
    await answer(MOBILE, 'Alice')
    expect(text()).toBe('Alice')
  })

  it('asks once for a number, however it is written, while its answer is on its way and once it has a name', async () => {
    await render([MOBILE, '0612345678', '+33123456789'])
    await ready()
    await answer(MOBILE, 'Alice')
    expect(text()).toBe('Alice Alice -')
    await render(['+33123456789', MOBILE])
    expect(asked().map(m => m.number)).toEqual([MOBILE, '+33123456789'])
  })

  it('asks again for a number left without a name the next time it shows, not before', async () => {
    await render([MOBILE])
    await ready()
    await answer(MOBILE, null)
    await render([MOBILE])
    expect(asked()).toHaveLength(1)
    await render([])
    await render([MOBILE])
    expect(asked()).toHaveLength(2)
    await answer(MOBILE, 'Alice')
    expect(text()).toBe('Alice')
  })

  it('loads again a page that never got ready, at a later question', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await render([MOBILE])
      const first = frame()
      await render([MOBILE, '+33123456789'])
      expect(frame()).toBe(first)
      vi.setSystemTime(Date.now() + RELOAD_AFTER_MS + 1)
      await render([])
      await render([MOBILE])
      expect(frame()).not.toBe(first)
      await ready()
      expect(asked().map(m => m.number)).toEqual([MOBILE, '+33123456789'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('loads again a ready page that left a question without an answer, at a later question', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await render([MOBILE])
      await ready()
      const first = frame()
      vi.setSystemTime(Date.now() + RELOAD_AFTER_MS + 1)
      await render([])
      await render([MOBILE])
      expect(frame()).not.toBe(first)
      const second = frame()
      await render([])
      await render([MOBILE])
      expect(frame()).toBe(second)
      await ready()
      await answer(MOBILE, 'Alice')
      expect(text()).toBe('Alice')
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps a page that answered everything, however long ago', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await render([MOBILE])
      await ready()
      await answer(MOBILE, 'Alice')
      const first = frame()
      vi.setSystemTime(Date.now() + RELOAD_AFTER_MS + 1)
      await render([MOBILE, '+33123456789', '+33123456780'])
      expect(frame()).toBe(first)
      expect(asked()).toHaveLength(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('asks at once for a number that comes later', async () => {
    await render([MOBILE])
    await ready()
    await render([MOBILE, '+33123456789'])
    expect(asked().map(m => m.number)).toEqual([MOBILE, '+33123456789'])
  })

  it('asks again what a page loaded again did not answer', async () => {
    await render([MOBILE, '+33123456789'])
    await ready()
    await answer(MOBILE, 'Alice')
    post.mockClear()
    await receive({ type: 'twake-embed:ready' })
    expect(asked().map(m => m.number)).toEqual(['+33123456789'])
  })

  it('takes a name from that page only, at its origin, and for a number it asked about', async () => {
    await render([MOBILE])
    await ready()
    await answer(MOBILE, 'Eve', { origin: 'https://evil.test' })
    await answer(MOBILE, 'Eve', { source: window })
    await receive({ type: 'twake-embed:lookup-done', id: 'unknown', name: 'Eve' })
    expect(text()).toBe('-')
  })

  it('shows the numbers alone without Twake Contacts', async () => {
    await act(async () =>
      root.render(
        <ContactNamesProvider url={undefined}>
          <Names numbers={[MOBILE]} />
        </ContactNamesProvider>
      )
    )
    expect(frame()).toBeNull()
    expect(text()).toBe('-')
  })
})
