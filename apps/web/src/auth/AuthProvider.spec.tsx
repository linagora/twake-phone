// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LoginRequiredError, onSessionEndedElsewhere, resumeSession, signInWithPopup, type SignInResult } from '@linagora/twake-oidc'
import { AuthProvider, useAuth } from './AuthProvider.js'

vi.mock('@linagora/twake-oidc', async importOriginal => ({
  ...(await importOriginal<typeof import('@linagora/twake-oidc')>()),
  relayCallback: () => false,
  resumeSession: vi.fn(),
  signInWithPopup: vi.fn(),
  onSessionEndedElsewhere: vi.fn()
}))

const { framed } = vi.hoisted(() => ({ framed: vi.fn(() => false) }))
vi.mock('../embedded.js', () => ({ isFramed: framed }))

const ORIGINS = ['https://*.example.org']

describe('AuthProvider', () => {
  let root: Root
  let auth: ReturnType<typeof useAuth>
  let signedOutElsewhere: () => void
  const Probe = () => {
    auth = useAuth()
    return null
  }
  const mount = () =>
    act(async () => {
      root.render(
        <AuthProvider platformOrigins={ORIGINS}>
          <Probe />
        </AuthProvider>
      )
    })

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    vi.mocked(onSessionEndedElsewhere).mockImplementation(onEnded => {
      signedOutElsewhere = onEnded
      return () => undefined
    })
    root = createRoot(document.createElement('div'))
  })
  afterEach(() => {
    act(() => root.unmount())
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    framed.mockReturnValue(false)
    window.history.replaceState(null, '', '/')
  })

  it('keeps the person signed in until their call ends when another window signs out', async () => {
    vi.mocked(resumeSession).mockResolvedValue({ tokenSet: { access_token: 'first' }, userinfo: { sub: 'alice' } } as unknown as SignInResult)
    await mount()
    act(() => auth.setInCall(true))
    act(() => signedOutElsewhere())
    expect(auth.state.status).toBe('signed-in')
    act(() => auth.setInCall(false))
    expect(auth.state.status).toBe('anonymous')
  })

  it('goes back to the link it was opened on when the identity provider needs the person', async () => {
    window.history.replaceState(null, '', '/callback?error=login_required')
    vi.mocked(resumeSession).mockRejectedValue(new LoginRequiredError('/?dial=101'))
    await mount()
    expect(auth.state).toEqual({ status: 'anonymous' })
    expect(window.location.pathname + window.location.search).toBe('/?dial=101')
  })

  it('says why when the identity provider cannot be reached', async () => {
    vi.mocked(resumeSession).mockRejectedValue(new Error('unreachable'))
    await mount()
    expect(auth.state).toEqual({ status: 'anonymous', error: 'unreachable' })
  })

  it('framed, waits for the click of the person and signs them in in a popup', async () => {
    framed.mockReturnValue(true)
    vi.mocked(resumeSession).mockRejectedValue(new LoginRequiredError('/'))
    vi.mocked(signInWithPopup).mockResolvedValue({ tokenSet: { access_token: 'first' }, userinfo: { sub: 'alice' } } as unknown as SignInResult)
    await mount()
    expect(auth.state).toEqual({ status: 'anonymous' })
    expect(signInWithPopup).not.toHaveBeenCalled()
    await act(() => auth.signIn())
    expect(signInWithPopup).toHaveBeenCalledOnce()
    expect(auth.state.status).toBe('signed-in')
  })
})
