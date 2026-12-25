// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { LoginRequiredError, clearTokenSet, setTokenSet, signInSilently, type SignInResult } from '@linagora/twake-oidc'
import { createSession } from './session.js'

vi.mock('@linagora/twake-oidc', async importOriginal => ({
  ...(await importOriginal<typeof import('@linagora/twake-oidc')>()),
  signInSilently: vi.fn()
}))

const silent = vi.mocked(signInSilently)
const login = (access_token: string, sub = 'alice', expires_in = 3600) => ({ tokenSet: { access_token, expires_in }, userinfo: { sub } }) as unknown as SignInResult
/** What the library does once the identity provider answered: it keeps the tokens, then hands them over. */
const answers = (result: SignInResult) => async () => {
  setTokenSet(result.tokenSet)
  return result
}

const start = (result = login('first')) => {
  const onLoginRequired = vi.fn()
  const session = createSession(onLoginRequired)
  setTokenSet(result.tokenSet)
  session.adopt(result)
  return { session, onLoginRequired }
}

describe('createSession', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    silent.mockReset()
    clearTokenSet()
  })

  it('gives the token as long as it is good', async () => {
    const { session } = start()
    await expect(session.getToken()).resolves.toBe('first')
    expect(silent).not.toHaveBeenCalled()
  })

  it('renews it silently shortly before it expires', async () => {
    const { session } = start()
    silent.mockImplementation(answers(login('second')))
    vi.advanceTimersByTime(3_550_000)
    await expect(session.getToken()).resolves.toBe('first')
    await vi.advanceTimersByTimeAsync(0)
    await expect(session.getToken()).resolves.toBe('second')
    expect(silent).toHaveBeenCalledTimes(1)
  })

  it('hands over the sign-in of a renewal, not the one of someone else', async () => {
    const onRenewed = vi.fn()
    const { session } = start()
    session.adopt(login('first'), onRenewed)
    const second = login('second')
    silent.mockImplementation(answers(second))
    await session.getToken('first')
    expect(onRenewed).toHaveBeenCalledExactlyOnceWith(second)
    silent.mockImplementation(answers(login('theirs', 'bob')))
    vi.advanceTimersByTime(60_000)
    await expect(session.getToken('second')).rejects.toThrow(LoginRequiredError)
    expect(onRenewed).toHaveBeenCalledTimes(1)
  })

  it('makes no request wait for a renewal while the token still works', async () => {
    const { session } = start()
    silent.mockReturnValue(new Promise(() => undefined))
    vi.advanceTimersByTime(3_550_000)
    await expect(session.getToken()).resolves.toBe('first')
  })

  it('does not renew again at once a renewed token the Gateway refuses too', async () => {
    const { session } = start()
    silent.mockImplementation(answers(login('second')))
    await expect(session.getToken('first')).resolves.toBe('second')
    await expect(session.getToken('second')).resolves.toBe('second')
    await expect(session.getToken()).resolves.toBe('second')
    expect(silent).toHaveBeenCalledTimes(1)
    silent.mockImplementation(answers(login('third')))
    vi.advanceTimersByTime(60_000)
    await expect(session.getToken('second')).resolves.toBe('third')
  })

  it('renews once a token the Gateway refused, however many requests it refused', async () => {
    const { session } = start()
    silent.mockImplementation(answers(login('second')))
    await expect(Promise.all([session.getToken('first'), session.getToken('first')])).resolves.toEqual(['second', 'second'])
    await expect(session.getToken('first')).resolves.toBe('second')
    expect(silent).toHaveBeenCalledTimes(1)
  })

  it('keeps a token that still works when its renewal fails, and asks nothing of the person', async () => {
    const { session, onLoginRequired } = start()
    silent.mockRejectedValue(new LoginRequiredError('/'))
    vi.advanceTimersByTime(3_550_000)
    await expect(session.getToken()).resolves.toBe('first')
    expect(onLoginRequired).not.toHaveBeenCalled()
  })

  it('tells whether it can renew now, and a failure changes nothing', async () => {
    const { session, onLoginRequired } = start()
    silent.mockRejectedValue(new LoginRequiredError('/'))
    await expect(session.renewNow()).resolves.toBe(false)
    expect(onLoginRequired).not.toHaveBeenCalled()
    await expect(session.getToken()).resolves.toBe('first')
    silent.mockImplementation(answers(login('second')))
    await expect(session.renewNow()).resolves.toBe(true)
    await expect(session.getToken()).resolves.toBe('second')
    session.end(vi.fn())
    await expect(session.renewNow()).resolves.toBe(false)
    expect(silent).toHaveBeenCalledTimes(2)
  })

  it('says when the identity provider needs the person, and not when it cannot be reached', async () => {
    const { session, onLoginRequired } = start()
    silent.mockRejectedValue(new Error('no answer from the SSO'))
    await expect(session.getToken('first')).rejects.toThrow('no answer')
    expect(onLoginRequired).not.toHaveBeenCalled()
    silent.mockRejectedValue(new LoginRequiredError('/'))
    await expect(session.getToken('first')).rejects.toThrow(LoginRequiredError)
    expect(onLoginRequired).toHaveBeenCalledTimes(1)
  })

  it('asks the person once, however many requests wait for the renewal or come after it', async () => {
    const { session, onLoginRequired } = start()
    silent.mockRejectedValue(new LoginRequiredError('/'))
    const results = await Promise.allSettled([session.getToken('first'), session.getToken('first')])
    expect(results.map(r => r.status)).toEqual(['rejected', 'rejected'])
    await expect(session.getToken()).rejects.toThrow(LoginRequiredError)
    expect(silent).toHaveBeenCalledTimes(1)
    expect(onLoginRequired).toHaveBeenCalledTimes(1)
  })

  it('waits for the end of a call before it asks the person to sign in again', async () => {
    const { session, onLoginRequired } = start()
    session.setInCall(true)
    silent.mockRejectedValue(new LoginRequiredError('/'))
    await expect(session.getToken('first')).rejects.toThrow(LoginRequiredError)
    expect(onLoginRequired).not.toHaveBeenCalled()
    session.setInCall(false)
    expect(onLoginRequired).toHaveBeenCalledTimes(1)
    session.setInCall(true)
    session.setInCall(false)
    expect(onLoginRequired).toHaveBeenCalledTimes(1)
  })

  it('waits for the end of a call before it ends with the session of another window, and renews nothing meanwhile', async () => {
    const { session, onLoginRequired } = start()
    const onEnded = vi.fn()
    session.setInCall(true)
    clearTokenSet()
    session.end(onEnded)
    await expect(session.getToken()).rejects.toThrow(LoginRequiredError)
    expect(silent).not.toHaveBeenCalled()
    expect(onEnded).not.toHaveBeenCalled()
    session.setInCall(false)
    expect(onEnded).toHaveBeenCalledTimes(1)
    expect(onLoginRequired).not.toHaveBeenCalled()
  })

  it('stays ended when a renewal under way comes back after the sign-out', async () => {
    const { session } = start()
    let answer = () => undefined as void
    silent.mockReturnValue(new Promise(resolve => (answer = () => resolve(login('second')))))
    const waiting = session.getToken('first')
    session.end(vi.fn())
    answer()
    await expect(waiting).rejects.toThrow(LoginRequiredError)
    await expect(session.getToken()).rejects.toThrow(LoginRequiredError)
  })

  it('never goes on as someone else who signed in meanwhile on this browser', async () => {
    const { session, onLoginRequired } = start()
    silent.mockImplementation(answers(login('theirs', 'bob')))
    await expect(session.getToken('first')).rejects.toThrow(LoginRequiredError)
    expect(onLoginRequired).toHaveBeenCalledTimes(1)
    await expect(session.getToken()).rejects.toThrow(LoginRequiredError)
  })
})
