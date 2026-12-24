import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MICROPHONE_WAIT_MS, tellIfWaiting } from './microphoneWait.js'

describe('a call that waits for the microphone', () => {
  beforeEach(() => void vi.useFakeTimers())
  afterEach(() => void vi.useRealTimers())

  it('says so once, while it waits, and still gives the call', async () => {
    const tell = vi.fn()
    let answer: (call: string) => void = () => undefined
    const placing = tellIfWaiting(new Promise<string>(resolve => (answer = resolve)), tell)
    await vi.advanceTimersByTimeAsync(MICROPHONE_WAIT_MS - 1)
    expect(tell).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(tell).toHaveBeenCalledOnce()
    answer('the call')
    await expect(placing).resolves.toBe('the call')
  })

  it('says nothing of a call placed or refused at once', async () => {
    const tell = vi.fn()
    await tellIfWaiting(Promise.resolve('the call'), tell)
    await expect(tellIfWaiting(Promise.reject(new Error('refused')), tell)).rejects.toThrow('refused')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(tell).not.toHaveBeenCalled()
  })
})
