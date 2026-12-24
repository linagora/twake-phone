import { LoginRequiredError, logOut, onSessionEndedElsewhere, relayCallback, resumeSession, signInWithPopup, startLogin, type SignInResult } from '@linagora/twake-oidc'
import type { Sdk } from '@linagora/twake-sdk'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { isFramed } from '../embedded.js'
import { CALLBACK_PATH, type Profile } from './oidc.js'
import { platformOf, retryPlatform } from './platform.js'
import { createSession, type Session } from './session.js'
import { askWorkplaceToSignIn, leaveFor, workplaceToReturnTo } from './workplace.js'

export type AuthState = { status: 'loading' } | { status: 'anonymous'; error?: string } | { status: 'signed-in'; user: Profile; platform: Sdk | null }

interface Auth extends Pick<Session, 'getToken' | 'setInCall'> {
  state: AuthState
  signIn: () => Promise<void>
  signOut: () => Promise<void>
}

const AuthContext = createContext<Auth | null>(null)

const describe = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * The person's session, through the identity provider's: reused without a click when there is one, else the page goes to
 * sign in there. Framed (ADR 0032), the identity provider refuses to be shown: the page around the app goes there and comes
 * back. When it stays, the person clicks, and signs in in a popup.
 */
export const AuthProvider = ({ platformOrigins, workplaceApps, children }: { platformOrigins?: string[] | undefined; workplaceApps?: string[] | undefined; children: ReactNode }) => {
  const [state, setState] = useState<AuthState>({ status: 'loading' })
  const session = useMemo(
    () =>
      createSession(() => {
        if (isFramed()) {
          setState({ status: 'anonymous' })
          askWorkplaceToSignIn()
        } else startLogin().catch((err: unknown) => setState({ status: 'anonymous', error: describe(err) }))
      }),
    []
  )
  const started = useRef(false)
  const enter = useCallback(
    (login: SignInResult) => {
      const platform = platformOf(login, platformOrigins)
      session.adopt(login, renewed => retryPlatform(platform, renewed))
      setState({ status: 'signed-in', user: login.userinfo, platform })
    },
    [session, platformOrigins]
  )

  useEffect(() => {
    // Once per page: the identity provider's answer is good for one use, and StrictMode runs effects twice.
    if (started.current) return
    started.current = true
    // This page is the hidden frame or the popup another page signs in with: that page takes the answer.
    if (relayCallback()) return
    resumeSession().then(
      login => {
        // Null: the page is on its way to the identity provider.
        if (!login) return
        const workplace = workplaceToReturnTo(platformOrigins, workplaceApps)
        if (workplace) leaveFor(workplace)
        else enter(login)
      },
      (err: unknown) => {
        const loginRequired = err instanceof LoginRequiredError
        if (window.location.pathname === CALLBACK_PATH) window.history.replaceState(null, '', loginRequired ? err.returnTo : '/')
        setState({ status: 'anonymous', ...(loginRequired ? {} : { error: describe(err) }) })
        if (loginRequired && isFramed()) askWorkplaceToSignIn()
      }
    )
  }, [enter, platformOrigins, workplaceApps])

  useEffect(() => onSessionEndedElsewhere(() => session.end(() => setState({ status: 'anonymous' }))), [session])

  const signIn = useCallback(async () => {
    if (!isFramed()) return startLogin()
    enter(await signInWithPopup())
  }, [enter])

  const value = useMemo(() => ({ state, signIn, signOut: logOut, getToken: session.getToken, setInCall: session.setInCall }), [state, signIn, session])
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export const useAuth = (): Auth => {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth outside AuthProvider')
  return ctx
}
