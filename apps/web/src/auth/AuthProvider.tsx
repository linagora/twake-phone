import { LoginRequiredError, logOut, onSessionEndedElsewhere, relayCallback, resumeSession, signInWithPopup, startLogin } from '@linagora/twake-oidc'
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { isFramed } from '../embedded.js'
import { CALLBACK_PATH, type Profile } from './oidc.js'
import { createSession, type Session } from './session.js'

export type AuthState = { status: 'loading' } | { status: 'anonymous'; error?: string } | { status: 'signed-in'; user: Profile }

interface Auth extends Pick<Session, 'getToken' | 'setInCall'> {
  state: AuthState
  signIn: () => Promise<void>
  signOut: () => Promise<void>
}

const AuthContext = createContext<Auth | null>(null)

const describe = (err: unknown) => (err instanceof Error ? err.message : String(err))

/**
 * The person's session, through the identity provider's: reused without a click when there is one, else the page goes to
 * sign in there. Framed (ADR 0032), the identity provider refuses to be shown: the person clicks, and signs in in a popup.
 */
export const AuthProvider = ({ children }: { children: ReactNode }) => {
  const [state, setState] = useState<AuthState>({ status: 'loading' })
  const session = useMemo(
    () =>
      createSession(() => {
        if (isFramed()) setState({ status: 'anonymous' })
        else startLogin().catch((err: unknown) => setState({ status: 'anonymous', error: describe(err) }))
      }),
    []
  )
  const started = useRef(false)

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
        session.adopt(login)
        setState({ status: 'signed-in', user: login.userinfo })
      },
      (err: unknown) => {
        const loginRequired = err instanceof LoginRequiredError
        if (window.location.pathname === CALLBACK_PATH) window.history.replaceState(null, '', loginRequired ? err.returnTo : '/')
        setState({ status: 'anonymous', ...(loginRequired ? {} : { error: describe(err) }) })
      }
    )
  }, [session])

  useEffect(() => onSessionEndedElsewhere(() => session.end(() => setState({ status: 'anonymous' }))), [session])

  const signIn = useCallback(async () => {
    if (!isFramed()) return startLogin()
    const login = await signInWithPopup()
    session.adopt(login)
    setState({ status: 'signed-in', user: login.userinfo })
  }, [session])

  const value = useMemo(() => ({ state, signIn, signOut: logOut, getToken: session.getToken, setInCall: session.setInCall }), [state, signIn, session])
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export const useAuth = (): Auth => {
  const ctx = useContext(AuthContext)
  if (!ctx) throw new Error('useAuth outside AuthProvider')
  return ctx
}
