// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { LoginRequiredError, onSessionEndedElsewhere, resumeSession, type SignInResult } from '@linagora/twake-oidc'
import { AuthProvider, useAuth } from './AuthProvider.js'

vi.mock('@linagora/twake-oidc', async importOriginal => ({
  ...(await importOriginal<typeof import('@linagora/twake-oidc')>()),
  relayCallback: () => false,
  resumeSession: vi.fn(),
  onSessionEndedElsewhere: vi.fn()
}))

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
        <AuthProvider>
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
})
